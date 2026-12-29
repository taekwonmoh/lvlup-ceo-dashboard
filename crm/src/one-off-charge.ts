/**
 * `POST /v1/billing/charges`: one charge to a member's saved card outside the register,
 * such as a missed month. Off until the charge flag is on.
 *
 * The request names a member, a school, a saved method, a category, and an amount. The
 * card ids, the school's card fee, and who gets the receipt are read here. Tuition keeps
 * the school's own setting for passing on the card fee. Shop items carry sales tax, so
 * they are sold at the register.
 */
import { assertStaff, type Actor } from './auth.ts';
import { chargeStoredProfile, type CollectEnv } from './billing-collect.ts';
import { priceCharge } from './billing-rules.ts';
import { findCardPayload } from './card-guard.ts';
import { chicagoToday } from './dates.ts';
import { askAboutTwin, earlierCharge } from './earlier-charge.ts';
import { CrmError } from './errors.ts';
import { claimKeyOk, type ClaimStore } from './gateway-claim.ts';
import { followUpCollectResult, type FollowUpDeps } from './payment-followup.ts';
import type { Queryable } from './payment-link.ts';
import { MEMBERSHIP_FEE, MEMBERSHIP_FEE_LABEL, recordGatewayPayment, spreadTaxAndFee, type GatewayPayment } from './payments-ledger.ts';
import { posCategoryLabel, posCategoryOk } from './pos-charge.ts';
import { assertCanCharge, loadMerchantFee, resolveSavedMethod } from './pos-method.ts';
import { assertAgreedTotal } from './sale-pricing.ts';
import { emailSaleReceipt, type ReceiptStatus } from './sale-receipt.ts';
import { platformRoleOf } from './scope.ts';
import { assertSwitch } from './staff-access.ts';

/** Same cap as one register line. More than this is almost surely a typo. */
const MAX_CENTS = 5_000_00;

export function isOneOffChargePath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'billing' && parts[2] === 'charges' && parts.length === 3;
}

export async function handleOneOffCharge(input: {
  actor: Actor | null;
  body: Record<string, unknown>;
  env: CollectEnv;
  db: Queryable;
  store?: ClaimStore;
  fetch?: typeof fetch;
  followUp?: FollowUpDeps;
  source?: 'one_off' | 'plan';
  /**
   * Set only by the server's own upgrade payments (upgrade-dues.ts), never from a request. It lets the
   * category membership_fee through, so an upgrade fee is never booked as tuition. The route
   * POST /v1/billing/charges does not set it and still refuses that category.
   */
  internal?: { membershipFee?: true };
}): Promise<{ status: number; body: unknown }> {
  const { actor, body, db } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  assertSwitch(actor, 'billing');
  const role = platformRoleOf(actor);
  if (role !== 'owner' && role !== 'school_lead') {
    throw new CrmError(403, 'forbidden', 'Only an owner or a school lead can charge a card outside the register.');
  }
  if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. Charge a saved payment method.');
  const locationId = String(body.locationId || '').trim();
  const memberId = String(body.memberId || '').trim();
  const category = String(body.category || '').trim();
  const isFee = category === MEMBERSHIP_FEE && input.internal?.membershipFee === true;
  if (!isFee && !posCategoryOk(category)) throw new CrmError(400, 'bad_category', 'Choose what this charge is for.');
  if (category === 'retail' || category === 'gn_retail') {
    throw new CrmError(400, 'use_register', 'Sell shop items at the register, so sales tax is added.');
  }
  const amountCents = Number(body.amountCents);
  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new CrmError(400, 'bad_amount', 'Enter an amount.');
  if (amountCents > MAX_CENTS) throw new CrmError(400, 'amount_too_large', 'That is over $5,000. Check the amount.');
  const description = String(body.description || '').trim().slice(0, 200) || (isFee ? MEMBERSHIP_FEE_LABEL : posCategoryLabel(category));
  const charging = input.env.BILLING_CHARGES_ENABLED === '1';
  const key = String(body.idempotencyKey ?? '').trim();
  if (charging) {
    if (!claimKeyOk(key)) throw new CrmError(400, 'idempotency_required', 'This charge has no number. Refresh the page and try again. Nothing was charged.');
    const earlier = await earlierCharge({
      db, store: input.store, actor, key, locationId, memberId, expectedTotalCents: body.expectedTotalCents,
    });
    if (earlier) return earlier;
  }
  const on = chicagoToday();
  const saved = await resolveSavedMethod(db, actor, {
    memberId, locationId, paymentMethodId: String(body.paymentMethodId || ''), on,
  });
  const fee = await loadMerchantFee(db, saved.schoolAccount);
  const priced = await priceCharge({ listCents: amountCents, method: saved.method, locationId, fee });
  if (!charging) {
    return { status: 200, body: { enabled: false, charged: false, methodLabel: saved.label, priced } };
  }
  await assertCanCharge(db, input.env, saved);
  assertAgreedTotal(body.expectedTotalCents, priced.totalCents, 'Nothing was charged.');
  const twin = await askAboutTwin(db, {
    // A plan payment is closed once it is paid, so two of the same size in a row are two payments.
    alsoPaid: input.source !== 'plan', key, memberId, paymentProfileId: saved.paymentProfileId, last4: saved.last4, locationId, amountCents: priced.totalCents, methodLabel: saved.label, checkedInvoice: body.checkedInvoice,
  });
  if (twin) return twin;
  const invoiceNumber = `one${key.replace(/[^A-Za-z0-9]/g, '').slice(-17)}`;
  const lines = spreadTaxAndFee([{ category, description, amountCents }], 0, priced.feeCents);
  const payment: GatewayPayment = {
    claimKey: key,
    locationId,
    merchantLocationId: saved.merchantLocationId,
    memberId,
    familyId: saved.familyId,
    payerGuardianId: saved.payerId,
    paidOn: on,
    method: saved.method,
    methodLabel: saved.label,
    invoiceNumber,
    customerProfileId: saved.customerProfileId,
    paymentProfileId: saved.paymentProfileId,
    brand: saved.brand,
    last4: saved.last4,
    source: input.source || 'one_off',
    recordedBy: actor.email,
    lines,
  };
  // A person pressed the button and sees the answer, so a decline is final.
  const chargeEnv: CollectEnv = { ...input.env, PAYMENT_DUNNING_ENABLED: '0', BILLING_DECLINE_RETRY_DELAY: '' };
  const result = await chargeStoredProfile(chargeEnv, {
    idempotencyKey: key,
    customerProfileId: saved.customerProfileId,
    paymentProfileId: saved.paymentProfileId,
    listCents: amountCents,
    invoiceNumber,
    locationId,
    merchantLocationId: saved.merchantLocationId,
    method: saved.method,
    fee,
    runOn: on,
    detail: payment,
  }, { store: input.store, fetch: input.fetch });
  const unconfirmed = !result.charged
    && (result.unconfirmed === true || result.inFlight || result.staffReason === 'unconfirmed');
  let receiptEmail: ReceiptStatus | null = null;
  if (result.charged) {
    const saved = await recordGatewayPayment(db, { ...payment, transactionId: result.transactionId });
    receiptEmail = await emailSaleReceipt(db, input.followUp, saved.paymentRef);
  } else if (input.followUp && !unconfirmed) {
    await followUpCollectResult(input.followUp, result, {
      source: 'one_off', locationId, on, invoiceNumber, purpose: description, email: null, memberId,
      cardBrand: saved.brand, last4: saved.last4,
    });
  }
  const error = result.charged ? null : unconfirmed
    ? { code: 'charge_unconfirmed', message: `Authorize.net did not confirm this charge to ${saved.label}. Look for ${invoiceNumber} in Authorize.net before trying again.` }
    : { code: 'charge_declined', message: `${saved.label} was not charged. ${result.failureMessage || 'The payment did not go through.'}` };
  return {
    status: result.charged ? 200 : unconfirmed ? 502 : 402,
    body: {
      ...(error ? { error } : {}),
      enabled: true,
      charged: result.charged,
      unconfirmed,
      duplicate: result.duplicate,
      transactionId: result.transactionId,
      invoiceNumber,
      methodLabel: saved.label,
      priced: result.priced,
      receiptEmail,
    },
  };
}
