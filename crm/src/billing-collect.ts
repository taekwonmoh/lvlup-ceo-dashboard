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
import { claimKeyOk, decideClaim, type ClaimRecord, type ClaimStore } from './gateway-claim.ts';
import type { AcceptOpaqueData, SubmitChargeDeps } from './authorize.ts';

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
  /** An Accept.js token to charge once, instead of a saved profile. Never stored. */
  opaqueData?: AcceptOpaqueData;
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
  /** Saved with the claim, so an approved charge can be written to the ledger later. */
  detail?: object | null;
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
  /** The processor's code for a clear decline, such as "8" for an expired card. */
  failureCode?: string | null;
  /** The card that was charged, as Authorize.net names it. */
  brand?: string | null;
  last4?: string | null;
  /** True when no clear answer came back, so the card may have been charged. */
  unconfirmed?: boolean;
};

/**
 * No answer, an unreadable answer, an answer with no result in it, held for review (4),
 * "duplicate" (11, so an earlier try may have gone through), or a fault on their side
 * (E00001): the money may still move. The daily run, the register, one-off charges, and
 * refunds all ask this.
 */
export function chargeUnconfirmed(err: unknown): boolean {
  if (!(err instanceof CrmError)) return true;
  if (err.code === 'gateway_unreachable' || err.code === 'gateway_http_error' || err.code === 'gateway_bad_response') return true;
  const code = String(err.details?.responseCode ?? '');
  // They answered, and named neither an error nor a declined or failed transaction.
  if (err.details && 'resultCode' in err.details && err.details.resultCode !== 'Error' && code !== '2' && code !== '3') return true;
  return code === '4' || ['11', 'E00001'].includes(String(err.details?.gatewayCode ?? ''));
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
  if (!input.opaqueData && (!/^\d{1,20}$/.test(customerProfileId) || !/^\d{1,20}$/.test(paymentProfileId))) {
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
    detail: input.detail ?? null,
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
    ...(input.opaqueData ? { opaqueData: input.opaqueData } : { customerProfileId, paymentProfileId }),
    amountCents: priced.totalCents,
    invoiceNumber: input.invoiceNumber,
    locationId: input.locationId,
    merchantLocationId: input.merchantLocationId,
    paymentProfileType: input.method,
  };
  const claimedAsRetry = decision.record.automaticRetries >= 1;
  const store = deps.store;
  // The money has moved. A database problem here must not report it as a failed charge.
  const saveApproval = async (transactionId: string | null, patch: Partial<ClaimRecord>): Promise<CollectResult> => {
    try {
      await store.update(key, { status: 'approved', transactionId, needsStaff: false, staffReason: null, ...patch });
    } catch {
      console.error(JSON.stringify({ event: 'charge_claim_update_failed', claimKey: key, locationId: input.locationId }));
    }
    return { ...preview, charged: true, submitted: true, transactionId, outcome: 'charged' };
  };
  let failure: unknown = null;
  let approved: { transactionId: string | null; brand?: string | null; last4?: string | null } | null = null;
  try {
    approved = await charge(env, body, { fetch: deps.fetch });
  } catch (err) {
    failure = err;
  }
  if (approved) return { ...await saveApproval(approved.transactionId, {}), brand: approved.brand ?? null, last4: approved.last4 ?? null };

  const decline = isDecline(failure);
  const failureMessage = failure instanceof Error ? failure.message : 'Charge was not approved.';
  const failureCode = failure instanceof CrmError && failure.details?.gatewayCode != null ? String(failure.details.gatewayCode) : null;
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
    return { ...preview, submitted: true, needsStaff: true, staffReason: plan.reason, outcome: 'failed', failureMessage, failureCode };
  }
  if (decline && plan.action !== 'flag_staff') {
    const follow = plan;
    if (follow.action === 'retry_now') {
      let second: { transactionId: string | null } | null = null;
      try {
        second = await charge(env, body, { fetch: deps.fetch });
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
      return saveApproval(second.transactionId, { automaticRetries: 1, attemptCount: 2 });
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
  return { ...preview, submitted: true, needsStaff: true, staffReason: reason, outcome: 'failed', failureMessage, failureCode, unconfirmed };
}
