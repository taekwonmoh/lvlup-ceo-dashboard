/**
 * Idempotent CIM charge for a one-off or a POS cart.
 *
 * The claim is written before Authorize.net is called. Replaying the same key
 * does not call the gateway again. A decline is retried once only when
 * BILLING_DECLINE_RETRY_DELAY is set. Then the claim is flagged for staff.
 *
 * Flags default off: with charging disabled this returns a priced preview and
 * does not touch the network.
 */
import type { Actor } from './auth.ts';
import { assertSwitch } from './staff-access.ts';
import { isLocationId } from './automations.ts';
import { attemptCharge, type ChargeEnv } from './charge-gate.ts';
import { CrmError } from './errors.ts';
import { findCardPayload } from './card-guard.ts';
import {
  declinePlan,
  legacyDelayFromEnv,
  paymentDunningEnabled,
  retryScheduleFromEnv,
} from './dunning-config.ts';
import {
  priceCharge,
  type FeeConfig,
  type HouseholdChargeContext,
  type PayMethod,
  type PricedCharge,
} from './billing-rules.ts';
import type { FamilyMember } from './billing.ts';
import { claimKeyOk, decideClaim, type ClaimStore } from './gateway-claim.ts';
import type { SubmitChargeDeps } from './authorize.ts';
import { followUpCollectResult, type FollowUpDeps } from './payment-followup.ts';

export type CollectEnv = ChargeEnv & {
  BILLING_DECLINE_RETRY_DELAY?: string;
  PAYMENT_DUNNING_ENABLED?: string;
  BILLING_RETRY_DAYS?: string;
  BILLING_NOTICE_ON?: string;
};

export type CollectInput = {
  idempotencyKey?: string;
  customerProfileId?: string;
  paymentProfileId?: string;
  listCents: number;
  invoiceNumber: string;
  locationId: string;
  method: PayMethod;
  membershipId?: string;
  family?: FamilyMember[];
  household?: HouseholdChargeContext | null;
  fee?: FeeConfig | null;
  runOn?: string;
  merchantLocationId?: string;
};

export type CollectResult = {
  priced: PricedCharge;
  charged: boolean;
  submitted: boolean;
  duplicate: boolean;
  inFlight: boolean;
  needsStaff: boolean;
  staffReason: string | null;
  transactionId: string | null;
  outcome: 'preview' | 'charged' | 'replay' | 'in_flight' | 'failed' | 'awaiting_retry';
  retryOn: string | null;
  /** The processor's words when the charge failed. */
  failureMessage?: string | null;
  /** True when no clear answer came back, so the card may have been charged. */
  unconfirmed?: boolean;
};

/** No answer, an unreadable answer, or held for review: the money may still move. */
export function chargeUnconfirmed(err: unknown): boolean {
  if (!(err instanceof CrmError)) return true;
  if (err.code === 'gateway_unreachable' || err.code === 'gateway_http_error' || err.code === 'gateway_bad_response') return true;
  return String(err.details?.responseCode ?? '') === '4';
}

function isDecline(err: unknown): boolean {
  if (!(err instanceof CrmError)) return false;
  if (err.code === 'charge_declined' || err.code === 'declined') return true;
  return String(err.details?.responseCode ?? '') === '2' || String(err.details?.gatewayCode ?? '') === '2';
}

/**
 * Price, then charge when the flag is on. `store` is required once charging is
 * on so a retry cannot create a second gateway call.
 */
export async function chargeStoredProfile(
  env: CollectEnv,
  input: CollectInput,
  deps: SubmitChargeDeps & { store?: ClaimStore; attemptCharge?: typeof attemptCharge } = {},
): Promise<CollectResult> {
  if (findCardPayload(input as unknown as Record<string, unknown>)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. Charge a saved payment profile.');
  }
  const priced = await priceCharge({
    listCents: input.listCents,
    method: input.method,
    locationId: input.locationId,
    membershipId: input.membershipId,
    family: input.family,
    household: input.household,
    fee: input.fee,
  });
  const preview: CollectResult = {
    priced,
    charged: false,
    submitted: false,
    duplicate: false,
    inFlight: false,
    needsStaff: false,
    staffReason: null,
    transactionId: null,
    outcome: 'preview',
    retryOn: null,
  };
  if (env.BILLING_CHARGES_ENABLED !== '1') return preview;
  if (priced.totalCents <= 0) {
    throw new CrmError(400, 'bad_amount', 'The priced charge is not a positive amount.');
  }
  const key = String(input.idempotencyKey || '').trim();
  if (!claimKeyOk(key)) {
    throw new CrmError(400, 'idempotency_required', 'An idempotency key of 8 to 80 letters, digits, colon, underscore, or dash is required.');
  }
  if (!/^[A-Za-z0-9:_-]{1,20}$/.test(String(input.invoiceNumber || ''))) {
    throw new CrmError(400, 'bad_invoice', 'invoiceNumber must be 1 to 20 letters, digits, colon, underscore, or dash.');
  }
  const customerProfileId = String(input.customerProfileId || '');
  const paymentProfileId = String(input.paymentProfileId || '');
  if (!/^\d{1,20}$/.test(customerProfileId) || !/^\d{1,20}$/.test(paymentProfileId)) {
    throw new CrmError(400, 'profile_required', 'An existing CIM profile id is required.');
  }
  if (!deps.store) {
    throw new CrmError(500, 'idempotency_store_required', 'A charge claim store is required before calling the gateway.');
  }
  const runOn = input.runOn || '1970-01-01';
  const dunningOn = paymentDunningEnabled(env);
  const retrySchedule = retryScheduleFromEnv(env);
  const decision = await decideClaim(deps.store, {
    key,
    kind: 'charge',
    locationId: input.locationId,
    amountCents: priced.totalCents,
    invoiceNumber: input.invoiceNumber,
    asOf: input.runOn || null,
    maxAutomaticRetries: dunningOn ? retrySchedule.days.length : 1,
  });
  if (decision.action === 'replay') {
    return {
      ...preview,
      charged: true,
      duplicate: true,
      transactionId: decision.record.transactionId,
      outcome: 'replay',
    };
  }
  if (decision.action === 'in_flight') {
    return { ...preview, inFlight: true, outcome: 'in_flight' };
  }
  if (decision.action === 'stop') {
    const waiting = decision.reason === 'retry_not_due';
    return {
      ...preview,
      needsStaff: !waiting,
      staffReason: decision.reason,
      outcome: waiting ? 'awaiting_retry' : 'failed',
      retryOn: decision.record.retryOn,
    };
  }

  const charge = deps.attemptCharge || attemptCharge;
  const body = {
    customerProfileId,
    paymentProfileId,
    amountCents: priced.totalCents,
    invoiceNumber: input.invoiceNumber,
    locationId: input.locationId,
    merchantLocationId: input.merchantLocationId,
    paymentProfileType: input.method,
  };
  const claimedAsRetry = decision.record.automaticRetries >= 1;
  let failure: unknown = null;
  try {
    const result = await charge(env, body, { fetch: deps.fetch });
    await deps.store.update(key, {
      status: 'approved',
      transactionId: result.transactionId,
      needsStaff: false,
      staffReason: null,
    });
    return { ...preview, charged: true, submitted: true, transactionId: result.transactionId, outcome: 'charged' };
  } catch (err) {
    failure = err;
  }

  const decline = isDecline(failure);
  const failureMessage = failure instanceof Error ? failure.message : 'Charge was not approved.';
  const unconfirmed = !decline && chargeUnconfirmed(failure);
  const retriesDone = claimedAsRetry ? decision.record.automaticRetries : 0;
  const plan = declinePlan({
    dunningEnabled: dunningOn,
    retriesDone,
    declinedOn: runOn,
    firstFailedOn: decision.record.firstFailedOn,
    legacyDelay: legacyDelayFromEnv(env),
    schedule: retrySchedule,
  });
  if (decline && plan.action === 'flag_staff') {
    await deps.store.update(key, {
      status: 'declined',
      needsStaff: true,
      staffReason: plan.reason,
      automaticRetries: retriesDone,
      firstFailedOn: plan.anchor,
      transactionId: null,
    });
    return { ...preview, submitted: true, needsStaff: true, staffReason: plan.reason, outcome: 'failed', failureMessage };
  }
  if (decline && plan.action !== 'flag_staff') {
    const follow = plan;
    if (follow.action === 'retry_now') {
      try {
        const second = await charge(env, body, { fetch: deps.fetch });
        await deps.store.update(key, {
          status: 'approved',
          transactionId: second.transactionId,
          automaticRetries: 1,
          attemptCount: 2,
          needsStaff: false,
        });
        return { ...preview, charged: true, submitted: true, transactionId: second.transactionId, outcome: 'charged' };
      } catch (err2) {
        const reason = err2 instanceof Error ? err2.message : String(err2);
        await deps.store.update(key, {
          status: 'declined',
          automaticRetries: 1,
          attemptCount: 2,
          needsStaff: true,
          staffReason: 'retry_exhausted',
          transactionId: null,
        });
        return { ...preview, submitted: true, needsStaff: true, staffReason: reason, outcome: 'failed' };
      }
    }
    if (follow.action === 'retry_later') {
      await deps.store.update(key, {
        status: 'declined',
        automaticRetries: retriesDone,
        needsStaff: false,
        staffReason: null,
        retryOn: follow.retryOn,
        firstFailedOn: follow.anchor,
        transactionId: null,
      });
      return { ...preview, submitted: true, outcome: 'awaiting_retry', retryOn: follow.retryOn };
    }
    await deps.store.update(key, {
      status: 'declined',
      needsStaff: true,
      staffReason: follow.reason,
      firstFailedOn: follow.anchor,
      transactionId: null,
    });
    return { ...preview, submitted: true, needsStaff: true, staffReason: follow.reason, outcome: 'failed' };
  }

  const reason = failure instanceof Error ? failure.message : 'Charge was not approved.';
  await deps.store.update(key, {
    status: 'declined',
    needsStaff: true,
    staffReason: unconfirmed ? 'unconfirmed' : claimedAsRetry ? 'retry_exhausted' : 'charge_error',
    automaticRetries: claimedAsRetry ? 1 : 0,
    transactionId: null,
  });
  return { ...preview, submitted: true, needsStaff: true, staffReason: reason, outcome: 'failed', failureMessage, unconfirmed };
}

/** `POST /v1/billing/charges` — one misc / one-off CIM charge. Off until the charge flag is on. */
export function isOneOffChargePath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'billing' && parts[2] === 'charges' && parts.length === 3;
}

export async function handleOneOffCharge(input: {
  actor: Actor | null;
  body: Record<string, unknown>;
  env: CollectEnv;
  store?: ClaimStore;
  fetch?: typeof fetch;
  followUp?: FollowUpDeps;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertSwitch(input.actor, 'billing');
  const body = input.body;
  const locationId = String(body.locationId || '').trim();
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  const listCents = Number(body.amountCents ?? body.listCents);
  if (!Number.isInteger(listCents) || listCents <= 0) {
    throw new CrmError(400, 'bad_amount', 'amountCents must be a positive integer.');
  }
  const method: PayMethod = body.method === 'bank' ? 'bank' : 'card';
  const result = await chargeStoredProfile(input.env, {
    idempotencyKey: body.idempotencyKey == null ? undefined : String(body.idempotencyKey),
    customerProfileId: body.customerProfileId == null ? undefined : String(body.customerProfileId),
    paymentProfileId: body.paymentProfileId == null ? undefined : String(body.paymentProfileId),
    listCents,
    invoiceNumber: String(body.invoiceNumber || 'oneoff'),
    locationId,
    method,
    membershipId: body.membershipId == null ? undefined : String(body.membershipId),
    family: Array.isArray(body.family) ? body.family as CollectInput['family'] : undefined,
    household: body.household && typeof body.household === 'object' ? body.household as HouseholdChargeContext : null,
    fee: body.fee && typeof body.fee === 'object' ? body.fee as FeeConfig : null,
    runOn: body.runOn == null ? undefined : String(body.runOn),
    merchantLocationId: body.merchantLocationId == null ? undefined : String(body.merchantLocationId),
  }, { store: input.store, fetch: input.fetch });
  if (input.followUp) {
    await followUpCollectResult(input.followUp, result, {
      source: 'one_off',
      locationId,
      on: body.runOn == null ? new Date().toISOString().slice(0, 10) : String(body.runOn).slice(0, 10),
      invoiceNumber: String(body.invoiceNumber || 'oneoff'),
      purpose: body.purpose == null ? 'Payment' : String(body.purpose).slice(0, 120),
      email: body.email == null ? null : String(body.email),
      memberId: body.memberId == null ? null : String(body.memberId),
      cardBrand: body.cardBrand == null ? null : String(body.cardBrand),
      last4: body.last4 == null ? null : String(body.last4),
      hardSuppressed: body.hardSuppressed === true,
    });
  }
  return {
    status: input.env.BILLING_CHARGES_ENABLED === '1' && result.outcome === 'failed' ? 402 : 200,
    body: {
      enabled: input.env.BILLING_CHARGES_ENABLED === '1',
      charged: result.charged,
      submitted: result.submitted,
      duplicate: result.duplicate,
      inFlight: result.inFlight,
      needsStaff: result.needsStaff,
      staffReason: result.staffReason,
      transactionId: result.transactionId,
      outcome: result.outcome,
      retryOn: result.retryOn,
      priced: result.priced,
    },
  };
}
