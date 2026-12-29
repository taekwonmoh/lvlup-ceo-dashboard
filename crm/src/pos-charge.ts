/**
 * Point-of-sale charge DRAFT (staff "Create a charge" on a member profile, like
 * GymDesk). A charge is assembled from line items — each one a MISC charge, an
 * EVENT registration, or a CATALOG/pro-shop ITEM — and every line carries one of
 * the canonical revenue categories so the money lands in the right financial
 * bucket (the same category ids QBO export maps to income accounts).
 *
 *   - GET  /v1/pos/categories  → the revenue categories a line can use (ungated read)
 *   - GET  /v1/pos/charge?saleKey=  → what became of one sale. Only reads.
 *   - POST /v1/pos/charge      → validate the cart, return the priced draft + the
 *                                per-category breakdown. GATED by POS_CHARGES_ENABLED.
 *
 * Default (POS_CHARGES_ENABLED !== '1') it returns a priced draft and does not
 * charge. With only that flag on, the cart is still not charged. A charge runs
 * only when BILLING_CHARGES_ENABLED is also on, with an idempotency key, against a
 * saved method of that member at the school making the sale. The method, its type, shop
 * prices, the promo, and the sales tax are read here and never taken from the request. A
 * register sale carries sales tax on shop items and no card or bank processing fee. The
 * exception is a tuition bill taken from a profile (`due`, see desk-due.ts): it adds the
 * same fee the billing run would, and settles that bill. An approved sale is saved to the payments ledger. Staff/admin only. No card number is
 * accepted. A card typed in at the desk arrives as a token (`opaqueData`) in place of the saved
 * method, and may be for someone who is not a student. See pos-new-card.ts.
 */
import { askAboutTwin, CARD_MAY_HAVE_PAID, earlierCharge, saleState } from './earlier-charge.ts';
import { CrmError } from './errors.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { findCardPayload, holdsCardNumber } from './card-guard.ts';
import { isLocationId } from './automations.ts';
import { chargeStoredProfile, type CollectEnv } from './billing-collect.ts';
import { DEFAULT_PROCESSING_FEE, priceCharge } from './billing-rules.ts';
import { chicagoToday } from './dates.ts';
import { resolveDue } from './desk-due.ts';
import { settleAfterDeskPayment } from './desk-settle.ts';
import { assertCanCharge, loadMerchantFee, resolveSavedMethod, savedMethodLabel } from './pos-method.ts';
import { canRetype, declineWords, newCardForm, newCardForPage, newCardMethod, readNewCard } from './pos-new-card.ts';
import type { Queryable } from './payment-link.ts';
import { recordGatewayPayment, spreadTaxAndFee, type GatewayPayment } from './payments-ledger.ts';
import type { Sql, SqlPool } from './query.ts';
import { assertAgreedTotal, assertStockOnBill, asksForDiscount, discountRecord, holdSaleDiscounts, priceSale, saleDiscountsOn, savedSale, settleSaleDiscounts } from './sale-pricing.ts';
import { emailSaleReceipt, type ReceiptStatus } from './sale-receipt.ts';
import { shopTaxMilli } from './tax.ts';
import { followUpCollectResult, type FollowUpDeps } from './payment-followup.ts';
import { claimKeyOk, type ClaimStore } from './gateway-claim.ts';
import { walkInNote } from './walk-in.ts';

export type PosChargeEnv = {
  /** Gates persistence of a POS charge. Default off. While off, draft-only. */
  POS_CHARGES_ENABLED?: string;
  /** The processor gate. A real charge additionally requires this (and sandbox). */
  BILLING_CHARGES_ENABLED?: string;
  AUTHORIZENET_LIVE?: string;
};

export function posChargesEnabled(env: PosChargeEnv | undefined): boolean {
  return env?.POS_CHARGES_ENABLED === '1';
}

/**
 * The canonical revenue categories. Ids match qbo-export's SEED category rows, so a
 * POS line booked to `retail` posts to the same income account the QBO export uses.
 * Do not invent new ids here without adding the matching QBO account there.
 */
export const POS_REVENUE_CATEGORIES = [
  { id: 'tuition', label: 'Tuition', brand: 'LVLUP' },
  { id: 'events', label: 'Events', brand: 'LVLUP' },
  { id: 'tournaments', label: 'Tournaments', brand: 'LVLUP' },
  { id: 'retail', label: 'Retail / Pro Shop', brand: 'LVLUP' },
  { id: 'private_lessons', label: 'Private Lessons', brand: 'LVLUP' },
  { id: 'lvlup_parties', label: 'Birthday Parties', brand: 'LVLUP' },
  { id: 'gn_classes', label: 'Classes', brand: 'GO NINJA' },
  { id: 'gn_after_school', label: 'After School', brand: 'GO NINJA' },
  { id: 'gn_summer_camp', label: 'Summer Camp', brand: 'GO NINJA' },
  { id: 'gn_events', label: 'Events', brand: 'GO NINJA' },
  { id: 'gn_parties', label: 'Birthday Parties', brand: 'GO NINJA' },
  { id: 'gn_retail', label: 'Retail', brand: 'GO NINJA' },
] as const;

export type PosCategoryId = (typeof POS_REVENUE_CATEGORIES)[number]['id'];

const CATEGORY_IDS = new Set<string>(POS_REVENUE_CATEGORIES.map(c => c.id));

export function posCategoryOk(id: unknown): id is PosCategoryId {
  return typeof id === 'string' && CATEGORY_IDS.has(id);
}

export function posCategoryLabel(id: string): string {
  const row = POS_REVENUE_CATEGORIES.find(c => c.id === id);
  return row ? row.label : id;
}

export type PosLineKind = 'misc' | 'event' | 'item';
const LINE_KINDS = new Set<PosLineKind>(['misc', 'event', 'item']);

export type PosLineItem = {
  kind?: string;
  category?: string;
  description?: string;
  amountCents?: number;
  qty?: number;
  /** Event id or catalog item id, for event/item lines. */
  refId?: string;
  /** Sales tax applies to a misc line. Shop items are always taxed and events never are. */
  taxable?: boolean;
};

export type NormalizedLine = {
  kind: PosLineKind;
  category: PosCategoryId;
  categoryLabel: string;
  description: string;
  /** Price of one, before any promo. */
  amountCents: number;
  qty: number;
  /** Price of the line, after any promo, before tax. */
  lineTotalCents: number;
  refId: string;
  taxable: boolean;
};

export type PosChargeBody = {
  memberId?: string;
  locationId?: string;
  paymentMethodId?: string;
  lineItems?: PosLineItem[];
};

const MAX_LINES = 50;
const MAX_CENTS = 5_000_00; // a single line over $5,000 is almost surely a typo

function normalizeLine(raw: PosLineItem, index: number): NormalizedLine {
  const where = `Line ${index + 1}`;
  const kind = (raw.kind || 'misc') as PosLineKind;
  if (!LINE_KINDS.has(kind)) {
    throw new CrmError(400, 'bad_line_kind', `${where}: kind must be misc, event, or item.`);
  }
  if (!posCategoryOk(raw.category)) {
    throw new CrmError(400, 'bad_category', `${where}: an unknown revenue category.`);
  }
  const amountCents = Number(raw.amountCents);
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new CrmError(400, 'bad_amount', `${where}: amount must be a positive whole number of cents.`);
  }
  if (amountCents > MAX_CENTS) {
    throw new CrmError(400, 'amount_too_large', `${where}: amount over $5,000 — check the figure.`);
  }
  const qty = raw.qty == null ? 1 : Number(raw.qty);
  if (!Number.isInteger(qty) || qty <= 0 || qty > 999) {
    throw new CrmError(400, 'bad_qty', `${where}: quantity must be a whole number from 1 to 999.`);
  }
  const description = String(raw.description || '').slice(0, 200);
  return {
    kind,
    category: raw.category as PosCategoryId,
    categoryLabel: posCategoryLabel(raw.category as string),
    description,
    amountCents,
    qty,
    lineTotalCents: amountCents * qty,
    refId: String(raw.refId || '').slice(0, 64),
    taxable: kind === 'item' || (kind === 'misc' && raw.taxable === true),
  };
}

export type PosChargeDraft = {
  memberId: string;
  locationId: string;
  paymentMethodId: string;
  lines: NormalizedLine[];
  totalCents: number;
  byCategory: Array<{ category: PosCategoryId; label: string; amountCents: number }>;
};

/** Validate and price a cart. Throws CrmError on any bad input. No side effects. */
export function buildPosChargeDraft(body: PosChargeBody): PosChargeDraft {
  // A card number must never reach this endpoint — saved methods are opaque ids.
  if (findCardPayload(body as Record<string, unknown>)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. Charge a saved payment method.');
  }
  const newCard = readNewCard(body as Record<string, unknown>);
  if ((Array.isArray(body.lineItems) ? body.lineItems : []).some(line => holdsCardNumber(line?.description))) {
    throw new CrmError(400, 'card_not_allowed', 'Take the card number out of the description. Nothing was charged.');
  }
  const memberId = String(body.memberId || '').trim();
  if (!memberId && !newCard) throw new CrmError(400, 'member_required', 'A member is required.');
  const paymentMethodId = String(body.paymentMethodId || '').trim();
  if (!paymentMethodId && !newCard) throw new CrmError(400, 'method_required', 'Choose a payment method.');
  const rawLines = Array.isArray(body.lineItems) ? body.lineItems : [];
  if (rawLines.length === 0) throw new CrmError(400, 'no_lines', 'Add at least one charge line.');
  if (rawLines.length > MAX_LINES) throw new CrmError(400, 'too_many_lines', `A charge holds at most ${MAX_LINES} lines.`);
  const lines = rawLines.map((line, index) => normalizeLine(line, index));
  const totalCents = lines.reduce((sum, line) => sum + line.lineTotalCents, 0);

  const byCategoryMap = new Map<string, number>();
  for (const line of lines) {
    byCategoryMap.set(line.category, (byCategoryMap.get(line.category) || 0) + line.lineTotalCents);
  }
  const byCategory = [...byCategoryMap.entries()].map(([category, amountCents]) => ({
    category: category as PosCategoryId,
    label: posCategoryLabel(category),
    amountCents,
  }));

  return {
    memberId,
    locationId: String(body.locationId || '').trim(),
    paymentMethodId,
    lines,
    totalCents,
    byCategory,
  };
}

/**
 * The card did not pay, or the charge never started. Let go of the discounts held for this sale,
 * unless a card may have been charged for it: then nobody knows yet, and they stay held.
 */
async function letGoIfNotPaid(db: Queryable, saleKey: string, why: string): Promise<void> {
  try {
    const row = (await db.query(
      `select exists (select 1 from billing_gateway_claims c where c.idempotency_key = $1 and ${CARD_MAY_HAVE_PAID})
           or exists (select 1 from manual_payments p where p.claim_key = $1 and p.entry_type = 'payment') as maybe`, [saleKey])).rows[0];
    if (!row?.maybe) await settleSaleDiscounts(db, saleKey, 'void', why);
  } catch (err) {
    // The daily step settles what is left held. The answer about the card matters more than this.
    console.error(JSON.stringify({ event: 'discount_hold_not_released', saleKey, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
  }
}

export function isPosChargePath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'pos') return false;
  if (method === 'GET' && parts[2] === 'categories' && parts.length === 3) return true;
  if ((method === 'POST' || method === 'GET') && parts[2] === 'charge' && parts.length === 3) return true;
  return false;
}

export async function handlePosCharge(input: {
  method: string;
  parts: string[];
  search?: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  env: PosChargeEnv & CollectEnv;
  /** Needed to charge: the saved method and the school's sales tax are read from here. */
  db?: Queryable;
  store?: ClaimStore;
  fetch?: typeof fetch;
  followUp?: FollowUpDeps;
}): Promise<{ status: number; body: unknown }> {
  const { method, parts, actor, body, env } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);

  if (method === 'GET' && parts[2] === 'categories') {
    // With a school, the register also gets the sales tax to show before anyone pays.
    const locationId = String(input.search?.get('locationId') || '').trim();
    if (!locationId) return { status: 200, body: { categories: POS_REVENUE_CATEGORIES } };
    if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
    if (!canSeeLocation(actor, locationId)) throw new CrmError(403, 'forbidden', 'That school is outside your schools.');
    if (!input.db) throw new CrmError(500, 'db_required', 'The sales tax rate could not be read.');
    const taxRateMilli = await shopTaxMilli(input.db as unknown as Sql, locationId, chicagoToday());
    const newCard = await newCardForPage(input.db, env, actor, locationId);
    const cardForm = newCard && input.search?.get('cardForm') === '1' ? await newCardForm(input.db, env, locationId, { fetch: input.fetch }) : null;
    return { status: 200, body: { categories: POS_REVENUE_CATEGORIES, locationId, taxRateMilli, ...(newCard ? { newCard } : {}), ...(cardForm ? { cardForm } : {}) } };
  }

  if (method === 'GET') {
    const key = String(input.search?.get('saleKey') || '');
    if (!claimKeyOk(key)) throw new CrmError(400, 'bad_key', 'This sale has no sale number.');
    if (!input.db) throw new CrmError(500, 'db_required', 'The sale could not be read.');
    return { status: 200, body: await saleState(input.db, input.store, actor, key) };
  }

  // POST /v1/pos/charge — validate + price the cart. Throws CrmError on bad input
  // (surfaced as the gateway's standard error envelope by the dispatcher).
  const draft = buildPosChargeDraft(body as PosChargeBody);
  const newCard = readNewCard(body);
  const enabled = posChargesEnabled(env);
  if (!enabled) {
    return {
      status: 200,
      body: {
        enabled: false as const,
        disabled: true as const,
        persisted: false as const,
        charged: false as const,
        draft,
      },
    };
  }
  // POS on, billing still off: the cart is accepted and nothing is charged.
  if (env.BILLING_CHARGES_ENABLED !== '1') {
    return {
      status: 200,
      body: {
        enabled: true as const,
        persisted: false as const,
        charged: false as const,
        pending: true as const,
        draft,
      },
    };
  }
  if (!isLocationId(draft.locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  const key = String(body.idempotencyKey ?? '').trim();
  if (!claimKeyOk(key)) {
    throw new CrmError(400, 'idempotency_required', 'This sale has no sale number. Refresh the page and try again. Nothing was charged.');
  }
  if (!input.db) throw new CrmError(500, 'db_required', 'The saved payment method could not be read. Nothing was charged.');
  // Discount rules, only while their switch is on. Off: everything below is as it was.
  const discounting = await saleDiscountsOn(input.db);
  const earlier = await earlierCharge({
    db: input.db, store: input.store, actor, key, locationId: draft.locationId, memberId: draft.memberId,
    expectedTotalCents: body.expectedTotalCents,
  });
  if (earlier) {
    // The first try went through and its answer was lost. Its discounts are no longer only held.
    if (discounting && earlier.body.charged === true) await settleSaleDiscounts(input.db, key, 'done');
    return earlier;
  }
  const on = chicagoToday();
  const saved = newCard
    ? await newCardMethod(input.db, env, actor, newCard, draft)
    : await resolveSavedMethod(input.db, actor, {
      memberId: draft.memberId, locationId: draft.locationId, paymentMethodId: draft.paymentMethodId, on,
    });
  await assertCanCharge(input.db, env, saved);
  // What is discounted is what leaves the shelf, so a discount needs the items the register saved for this sale.
  const stock = discounting && asksForDiscount(body) ? await savedSale(input.db, key) : null;
  if (discounting && asksForDiscount(body) && (!stock || stock.locationId !== draft.locationId)) {
    throw new CrmError(409, 'discount_needs_sale', 'A discount needs a sale at the register. Nothing was charged.');
  }
  const sale = await priceSale(input.db, {
    lines: draft.lines, locationId: draft.locationId, promoCode: body.promoCode, on,
    ...(discounting ? { discounts: { actor, memberId: draft.memberId || null, asks: body.discounts, saleKey: key, stock: stock?.lines ?? null, rawLines: body.lineItems } } : {}),
  });
  // A sale the discounts made free takes no card. The register finishes it as a free sale.
  if (discounting && sale.totalCents === 0) throw new CrmError(409, 'nothing_to_pay', 'Nothing to pay. Press Finish. Nothing was charged.');
  const due = await resolveDue(input.db, actor, body.due, { memberId: draft.memberId || null, locationId: draft.locationId, lines: draft.lines, nothing: 'Nothing was charged.' });
  // The register absorbs the processing cost, except on tuition. Only sales tax is added to a sale.
  const fee = due?.addsFee ? await loadMerchantFee(input.db, saved.schoolAccount) : { ...DEFAULT_PROCESSING_FEE, passThrough: false };
  const { taxCents, taxRateMilli } = sale;
  const { feeCents } = await priceCharge({ listCents: sale.totalCents, method: saved.method, locationId: draft.locationId, fee });
  const totalCents = sale.totalCents + feeCents;
  const priced = spreadTaxAndFee(sale.lines.map(line => ({ ...line, amountCents: line.lineTotalCents })), 0, feeCents);
  assertAgreedTotal(body.expectedTotalCents, totalCents, 'Nothing was charged.');
  const twin = await askAboutTwin(input.db, {
    alsoPaid: !due, key, memberId: draft.memberId, paymentProfileId: saved.paymentProfileId, last4: saved.last4, locationId: draft.locationId, amountCents: totalCents, methodLabel: saved.label, checkedInvoice: body.checkedInvoice,
  });
  if (twin) return twin;
  // Unique per sale, so a second sale of the same item is not refused as a duplicate.
  const invoiceNumber = `pos${key.replace(/[^A-Za-z0-9]/g, '').slice(-17)}`;
  const payment: GatewayPayment = {
    claimKey: key,
    locationId: draft.locationId,
    merchantLocationId: saved.merchantLocationId,
    memberId: draft.memberId || null,
    familyId: saved.familyId,
    payerGuardianId: saved.payerId,
    paidOn: on,
    method: saved.method,
    methodLabel: saved.label,
    invoiceNumber,
    customerProfileId: saved.customerProfileId || null,
    paymentProfileId: saved.paymentProfileId || null,
    brand: saved.brand,
    last4: saved.last4,
    source: 'pos',
    note: [newCard?.walkIn ? walkInNote(newCard.walkIn) : '', sale.promoCode ? `Promo ${sale.promoCode}` : ''].filter(Boolean).join('. ') || null,
    recordedBy: actor.email,
    lines: sale.lines.map((line, index) => ({
      category: line.category, description: line.description, amountCents: line.lineTotalCents,
      taxCents: line.taxCents, feeCents: priced[index].feeCents, qty: line.qty, refId: due?.refId || line.refId,
    })),
    ...(due ? { membershipId: due.membershipId, periodOn: due.periodOn, due } : {}),
  };
  // The family is at the counter, so a decline is final. Nothing retries it days later.
  const saleEnv: CollectEnv = { ...env, PAYMENT_DUNNING_ENABLED: '0', BILLING_DECLINE_RETRY_DELAY: '' };
  // Held right before the charge, so two registers cannot give the last use of a discount twice.
  // A sale with no discount lets go of what an earlier try under this number held.
  if (discounting) {
    await holdSaleDiscounts(input.db, discountRecord(sale, {
      saleKey: key, locationId: draft.locationId, memberId: draft.memberId || null, familyId: saved.familyId || null,
      buyerName: stock?.buyerName || newCard?.walkIn?.name || '', source: 'desk', actorEmail: actor.email || null,
    }));
    // With a discount, every piece that will leave the shelf has to be on this bill. Asked after the
    // hold, which keeps the stock list as it is from here on.
    if (asksForDiscount(body)) {
      await assertStockOnBill(input.db, key, sale.lines, body.lineItems, 'Nothing was charged.').catch(async (err) => {
        await letGoIfNotPaid(input.db!, key, 'Not paid');
        throw err;
      });
    }
  }
  const result = await chargeStoredProfile(saleEnv, {
    idempotencyKey: key,
    customerProfileId: saved.customerProfileId,
    paymentProfileId: saved.paymentProfileId,
    // Only to Authorize.net. The claim saves `detail`, which does not hold it.
    ...(newCard ? { opaqueData: newCard.opaqueData } : {}),
    listCents: sale.totalCents,
    invoiceNumber,
    locationId: draft.locationId,
    merchantLocationId: saved.merchantLocationId,
    method: saved.method,
    fee,
    runOn: on,
    detail: payment,
  }, { store: input.store, fetch: input.fetch }).catch(async (err) => {
    // The charge never started, so nothing holds these discounts any more.
    if (discounting) await letGoIfNotPaid(input.db!, key, 'Not paid');
    throw err;
  });
  // A replay of an unclear charge is still unclear.
  const unconfirmed = !result.charged
    && (result.unconfirmed === true || result.inFlight || result.staffReason === 'unconfirmed');
  const source = draft.lines.some(line => line.kind === 'event') ? 'event' as const : 'pos' as const;
  let receiptEmail: ReceiptStatus | null = null;
  let paymentRef: string | null = null;
  if (result.charged) {
    if (newCard && result.last4) {
      // What was really charged, not what the page said it was.
      const brand = result.brand || saved.brand;
      Object.assign(payment, { brand, last4: result.last4, methodLabel: savedMethodLabel(brand, result.last4, 'card') });
    }
    const row = await recordGatewayPayment(input.db, { ...payment, transactionId: result.transactionId });
    // Only the discounts this try held. A sale that went on with none never brings an earlier try's back.
    if (discounting && sale.uses?.length) await settleSaleDiscounts(input.db, key, 'done');
    await settleAfterDeskPayment(input.db as unknown as SqlPool, { familyId: saved.familyId, memberId: draft.memberId, kinds: sale.lines.map(line => line.category) });
    receiptEmail = await emailSaleReceipt(input.db, input.followUp, row.paymentRef);
    paymentRef = row.paymentRef;
  } else if (discounting && !unconfirmed) {
    // A clear decline. An unclear answer leaves them held, however long it takes.
    await letGoIfNotPaid(input.db, key, 'The card was declined');
  }
  if (!result.charged && input.followUp && !unconfirmed && draft.memberId) {
    await followUpCollectResult(input.followUp, result, {
      source,
      locationId: draft.locationId,
      on,
      invoiceNumber,
      purpose: draft.lines.map(line => line.description).filter(Boolean).join(', ').slice(0, 120) || 'Sale',
      email: null,
      memberId: draft.memberId,
      cardBrand: saved.brand,
      last4: saved.last4,
    });
  }
  const error = result.charged ? null : unconfirmed
    ? { code: 'charge_unconfirmed', message: `Authorize.net did not confirm this charge to ${saved.label}. Look for ${invoiceNumber} in Authorize.net before trying again.` }
    : { code: 'charge_declined', message: declineWords(saved.label, saved.method, result) };
  return {
    status: result.charged ? 200 : unconfirmed ? 502 : 402,
    body: {
      ...(error ? { error } : {}),
      ...(error?.code === 'charge_declined' && canRetype(result.failureCode) ? { retype: true as const } : {}),
      enabled: true as const,
      persisted: result.submitted || result.duplicate || result.inFlight,
      charged: result.charged,
      unconfirmed,
      pending: !result.charged,
      duplicate: result.duplicate,
      inFlight: result.inFlight,
      needsStaff: result.needsStaff,
      staffReason: result.staffReason,
      transactionId: result.transactionId,
      invoiceNumber,
      methodLabel: payment.methodLabel,
      outcome: result.outcome,
      priced: result.priced,
      subtotalCents: sale.subtotalCents,
      discountCents: sale.discountCents,
      taxCents,
      taxRateMilli,
      feeCents,
      totalCents,
      receiptEmail,
      paymentRef,
      draft: { ...draft, lines: sale.lines, totalCents: sale.priceCents },
    },
  };
}
