/**
 * Recurring / scheduled tuition charge run.
 *
 * Ties the two halves of the Authorize.net sandbox arc together: the charge path
 * (#132 `attemptCharge`) and the stored CIM vault (#133 `payment_profiles`). For
 * each membership the preview says is due, pick its stored CIM profile with
 * `selectCimProfile`, then — when the charge flag is on and the mode is sandbox —
 * actually submit that charge and record the outcome. One declined member never
 * aborts the batch, a membership with no stored profile is skipped without ever
 * touching the gateway, and a period already charged is not charged twice.
 *
 * When `deps.db` is set, the run also writes billing_charge_ledger: one row per
 * membership and draft date, inserted `pending` before the gateway call and
 * updated after. That unique key is what stops a second charge. The daily
 * `billing_charge_runs` summary is not that key — it is overwritten on rerun.
 * The same db read pauses a school whose merchant environment does not match
 * the process (`billing_paused`, `live_billing_enabled` still false, or a
 * sandbox school during a live run). Live Authorize.net is used only when
 * BILLING_CHARGES_ENABLED, AUTHORIZENET_MODE=live, and AUTHORIZENET_LIVE=1
 * are all set, and only for schools whose environment is live.
 *
 * Gated OFF by default, sandbox only, mirroring #132 / #133:
 *   - `BILLING_CHARGES_ENABLED !== '1'` → a pure dry-run: no network, nothing
 *     charged, every due item marked `dry_run`. `attemptCharge` is never called,
 *     so its gate never even has to throw.
 *   - Flag on + sandbox → each due item with a usable stored profile is submitted
 *     through the gated `attemptCharge`, which still refuses live mode and a card
 *     payload and only ever POSTs to the sandbox endpoint.
 *
 * This module never re-prices anything: `amountCents` and `invoiceNumber` are
 * derived upstream by the preview builder (`previewBillingRun`) and passed in.
 * It never accepts a card number — only stored CIM profile ids cross into the
 * charge body, and the card guard inside `attemptCharge` is the backstop.
 */
import { attemptCharge, type ChargeEnv } from './charge-gate.ts';
import { paymentMethodMissing } from './billing-run.ts';
import { resolveChargeGateway, selectCimProfile, type CimMethodType } from './authorize.ts';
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
} from './billing-rules.ts';
import { merchantAccountKey, type FamilyMember } from './billing.ts';
import {
  claimChargePeriod,
  finishChargePeriod,
  loadSchoolChargeGates,
  schoolBlockReason,
  schoolChargeAllowed,
  type SchoolGate,
} from './charge-ledger.ts';
import { CrmError } from './errors.ts';
import { reportChargeRun, type AlertLog } from './monitoring.ts';
import type { Queryable } from './payment-link.ts';
import { isUuid } from './query.ts';
import { applyChargeRunFollowUp, type FollowUpDeps } from './payment-followup.ts';
import { openRescuesFromChargeRun, type CardRescueEnv } from './card-rescue.ts';
import type { Sql } from './query.ts';

/** A stored CIM profile row for the member's family + school. No card data. */
export type DueChargeProfile = {
  customerProfileId: string;
  paymentProfileId: string | null;
  methodType?: CimMethodType | null;
};

/**
 * One membership period the preview says is due. Amount and invoice/period key
 * are derived upstream (`previewBillingRun`); this module does not re-price.
 */
export type DueCharge = {
  /** Membership id. */
  id: string;
  memberId: string | null;
  /** The school's merchant account id — what `payment_profiles.location_id` stores. */
  locationId: string;
  /** Draft date = the period being billed. */
  on: string;
  /** Period/invoice key. Used for `order.invoiceNumber` AND run idempotency. */
  invoiceNumber: string;
  /** Net tuition in cents, already derived upstream. Never re-priced here. */
  amountCents: number;
  /** GymDesk auto-draft type; steers which stored profile is chosen. */
  autopayMethod: CimMethodType | null;
  /** Stored CIM profiles for this family + school (confirmed rows). */
  profiles: DueChargeProfile[];
  /**
   * Optional method-availability flags. When present, the billing-run gate
   * (`paymentMethodMissing`) is applied first, exactly as the preview/shadow
   * path applies it. Omit them and the stored-profile row is the only check.
   */
  hasCard?: boolean;
  hasBankProfile?: boolean;
  paymentMethodOnFile?: boolean;
  noPaymentMethod?: boolean;
  /** Cash, check, or ACH manual. Never charged. Staff see the flag. */
  manualPayment?: boolean;
  /** Paying household at this school. When set, the family discount is applied. */
  family?: FamilyMember[];
  /** Go Ninja program line. When set, the household discount is applied. */
  household?: HouseholdChargeContext | null;
  /**
   * Card vs bank fee config from merchant_accounts. Omit when it has not been
   * set: the fee is then 0, not a guessed rate.
   */
  fee?: FeeConfig | null;
};

export type ChargeRunOutcome =
  | 'charged'
  | 'failed'
  | 'payment_method_missing'
  | 'manual_payment'
  | 'skipped_zero'
  | 'skipped_already_charged'
  | 'skipped_school_paused'
  | 'dry_run'
  | 'awaiting_retry';

export type ChargeRunItem = {
  id: string;
  memberId: string | null;
  locationId: string;
  on: string;
  invoiceNumber: string;
  amountCents: number;
  outcome: ChargeRunOutcome;
  paymentProfileType: CimMethodType | null;
  /** Set on `charged`. */
  transactionId: string | null;
  /** Set on `failed` — the gateway decline/error code. */
  gatewayCode: string | null;
  /** A short human reason for a skip/missing/failure. */
  reason: string | null;
  /** True when staff have to follow up and the run will not retry again. */
  needsStaff?: boolean;
  discountCents?: number;
  feeCents?: number;
  retryOn?: string | null;
};

export type ChargeRunResult = {
  mode: 'sandbox' | 'live';
  /** True only when the charge flag was on (the real sandbox submit path ran). */
  submitted: boolean;
  /** True only when at least one charge was approved. */
  charged: boolean;
  items: ChargeRunItem[];
  chargedCount: number;
  chargedCents: number;
  failedCount: number;
  paymentMethodMissingCount: number;
  /** Cash, check, or ACH manual. Staff see the flag. The gateway is not called. */
  manualCount: number;
  skippedCount: number;
  /** Schools the per-school gate held back. They were not charged. */
  schoolPausedCount: number;
  dryRunCount: number;
};

export type RunChargesDeps = {
  /** Injected in tests. Defaults to the gated `attemptCharge`. */
  attemptCharge?: typeof attemptCharge;
  /** Injected fetch, threaded through to `attemptCharge` → `submitCharge`. */
  fetch?: typeof fetch;
  /**
   * When set, the run writes the per-charge ledger and applies the per-school
   * gate before any gateway call. Omit it only in tests that exercise the
   * gateway body without a database. A real charge run passes the same client
   * `storeChargeRun` uses.
   */
  db?: Queryable;
  /**
   * Sink for the alertable `billing_run_failures` event (`monitoring.ts`).
   * Defaults to `console.error` (single-line JSON, same channel as the Worker's
   * `db_probe_failed`). A clean run emits nothing. Injected in tests to capture.
   */
  log?: AlertLog;
  /** Receipts and decline notices. Omitted, the run still follows up when a flag is on. */
  followUp?: FollowUpDeps;
};

/**
 * No charge-able method on file. Reuses the billing-run gate
 * (`paymentMethodMissing`) when the caller supplied the method flags, then falls
 * back to the authoritative check: is there actually a stored CIM profile row
 * this autopay method can charge?
 */
function methodMissing(due: DueCharge): boolean {
  const hasFlags = due.hasCard !== undefined
    || due.hasBankProfile !== undefined
    || due.paymentMethodOnFile !== undefined
    || due.noPaymentMethod !== undefined;
  if (hasFlags && paymentMethodMissing({
    hasCard: due.hasCard ?? false,
    autopayMethod: due.autopayMethod,
    hasBankProfile: due.hasBankProfile,
    paymentMethodOnFile: due.paymentMethodOnFile,
    noPaymentMethod: due.noPaymentMethod,
  })) {
    return true;
  }
  const picked = selectCimProfile(due.profiles, due.autopayMethod);
  return !picked || !picked.paymentProfileId;
}

/**
 * Run the recurring tuition charges for a set of due memberships.
 *
 * Flag off (default) → pure dry-run, no network, nothing charged. Flag on +
 * sandbox → each due item with a usable stored profile is submitted through the
 * gated `attemptCharge`; a decline/error is recorded and the batch continues.
 */
function isDecline(err: unknown): boolean {
  if (!(err instanceof CrmError)) return false;
  if (err.code === 'charge_declined' || err.code === 'declined') return true;
  const response = String(err.details?.responseCode ?? '');
  const gateway = String(err.details?.gatewayCode ?? '');
  return response === '2' || gateway === '2';
}

export async function runScheduledCharges(
  env: ChargeEnv & {
    BILLING_DECLINE_RETRY_DELAY?: string;
    PAYMENT_DUNNING_ENABLED?: string;
    BILLING_RETRY_DAYS?: string;
    BILLING_NOTICE_ON?: string;
    PAYMENT_RECEIPTS_ENABLED?: string;
    PAYMENT_DECLINE_NOTICES_ENABLED?: string;
  },
  input: { due: DueCharge[]; alreadyChargedInvoices?: Iterable<string>; runOn?: string },
  deps: RunChargesDeps = {},
): Promise<ChargeRunResult> {
  const charge = deps.attemptCharge || attemptCharge;
  const enabled = env.BILLING_CHARGES_ENABLED === '1';
  const dunningOn = paymentDunningEnabled(env);
  const retrySchedule = retryScheduleFromEnv(env);
  const legacyDelay = legacyDelayFromEnv(env);
  const charged = new Set<string>();
  for (const key of input.alreadyChargedInvoices || []) charged.add(key);
  const items: ChargeRunItem[] = [];
  // School flags matter only when a charge would otherwise be submitted.
  const gates: Map<string, SchoolGate> | null = enabled && deps.db
    ? await loadSchoolChargeGates(deps.db)
    : null;
  let gatewayMode: 'sandbox' | 'live' = 'sandbox';
  let gatewayBlocked: CrmError | null = null;
  if (enabled) {
    try {
      gatewayMode = resolveChargeGateway(env).mode;
    } catch (err) {
      if (err instanceof CrmError && (err.code === 'live_disabled' || err.code === 'live_network_disabled' || err.code === 'bad_mode')) {
        gatewayBlocked = err;
      } else {
        throw err;
      }
    }
  }

  for (const due of input.due) {
    const base = {
      id: due.id,
      memberId: due.memberId,
      locationId: due.locationId,
      on: due.on,
      invoiceNumber: due.invoiceNumber,
      amountCents: due.amountCents,
      transactionId: null as string | null,
      gatewayCode: null as string | null,
      reason: null as string | null,
    };

    // Idempotency: never charge a period already charged (passed in from a prior
    // run, or already charged earlier in THIS run via a duplicate due row).
    if (charged.has(due.invoiceNumber)) {
      items.push({ ...base, outcome: 'skipped_already_charged', paymentProfileType: null, reason: 'already_charged' });
      continue;
    }

    if (due.manualPayment) {
      items.push({
        ...base,
        outcome: 'manual_payment',
        paymentProfileType: null,
        reason: 'manual_payment',
        needsStaff: true,
      });
      continue;
    }

    if (!(due.amountCents > 0)) {
      items.push({ ...base, outcome: 'skipped_zero', paymentProfileType: null, reason: 'zero_amount' });
      continue;
    }

    // No usable stored profile → never touch the gateway. Staff see the flag.
    if (methodMissing(due)) {
      items.push({
        ...base,
        outcome: 'payment_method_missing',
        paymentProfileType: null,
        reason: 'no_stored_profile',
        needsStaff: true,
      });
      continue;
    }

    const picked = selectCimProfile(due.profiles, due.autopayMethod)!;
    const paymentProfileType = picked.methodType ?? null;
    const method: PayMethod = paymentProfileType === 'bank' || due.autopayMethod === 'bank' ? 'bank' : 'card';
    let priced;
    try {
      priced = await priceCharge({
        listCents: due.amountCents,
        method,
        locationId: due.locationId,
        membershipId: due.id,
        family: due.family,
        household: due.household,
        fee: due.fee,
      });
    } catch (err) {
      items.push({
        ...base,
        outcome: 'failed',
        paymentProfileType,
        gatewayCode: 'bad_price',
        reason: err instanceof Error ? err.message : 'Could not price this charge.',
      });
      continue;
    }
    const row = {
      ...base,
      amountCents: priced.totalCents,
      discountCents: priced.discountCents,
      feeCents: priced.feeCents,
    };
    if (priced.totalCents <= 0) {
      items.push({ ...row, outcome: 'skipped_zero', paymentProfileType: null, reason: 'zero_amount' });
      continue;
    }

    // Flag OFF (default): dry-run. No network, nothing charged, gateway untouched.
    // No ledger row either, so turning the flag on later can still charge.
    if (!enabled) {
      items.push({ ...row, outcome: 'dry_run', paymentProfileType });
      continue;
    }

    if (gates) {
      let accountId = due.locationId;
      try {
        accountId = merchantAccountKey(due.locationId);
      } catch {
        accountId = due.locationId;
      }
      const gate = gates.get(accountId);
      if (!schoolChargeAllowed(gate, gatewayMode)) {
        items.push({
          ...row,
          outcome: 'skipped_school_paused',
          paymentProfileType: null,
          reason: schoolBlockReason(gate, gatewayMode),
        });
        continue;
      }
    }

    // Live is refused until both the mode and the acknowledgement are set.
    // That throw happens before a ledger row and before any network call.
    if (gatewayBlocked) {
      items.push({
        ...row,
        outcome: 'failed',
        paymentProfileType: null,
        gatewayCode: gatewayBlocked.code,
        reason: gatewayBlocked.message,
      });
      continue;
    }

    const runOn = input.runOn || due.on;
    let claimedAsRetry = false;
    let claimRetries = 0;
    let claimAnchor: string | null = null;
    if (deps.db) {
      if (!isUuid(due.id)) {
        items.push({
          ...base,
          outcome: 'failed',
          paymentProfileType: null,
          gatewayCode: 'bad_membership',
          reason: 'A charge ledger row needs a membership uuid.',
        });
        continue;
      }
      let claim;
      try {
        claim = await claimChargePeriod(deps.db, {
          membershipId: due.id,
          locationId: due.locationId,
          periodOn: due.on,
          invoiceNumber: due.invoiceNumber,
          amountCents: priced.totalCents,
          asOf: runOn,
          maxAutomaticRetries: dunningOn ? retrySchedule.days.length : 1,
        });
      } catch (err) {
        if (err instanceof CrmError && (err.code === 'bad_amount' || err.code === 'bad_period' || err.code === 'bad_membership')) {
          items.push({
            ...row,
            outcome: 'failed',
            paymentProfileType: null,
            gatewayCode: err.code,
            reason: err.message,
          });
          continue;
        }
        items.push({
          ...row,
          outcome: 'failed',
          paymentProfileType: null,
          gatewayCode: 'ledger_error',
          reason: 'Charge ledger unavailable.',
        });
        continue;
      }
      if (!claim.claimed) {
        const waiting = claim.reason === 'retry_not_due';
        items.push({
          ...row,
          outcome: waiting ? 'awaiting_retry' : 'skipped_already_charged',
          paymentProfileType: null,
          reason: claim.reason,
          needsStaff: claim.reason === 'retry_exhausted' || claim.reason === 'retry_unscheduled',
        });
        continue;
      }
      claimedAsRetry = claim.reason === 'retried';
      claimRetries = claim.automaticRetries ?? (claimedAsRetry ? 1 : 0);
      claimAnchor = claim.firstFailedOn ?? null;
    }

    const chargeBody = {
      customerProfileId: picked.customerProfileId,
      paymentProfileId: picked.paymentProfileId!,
      amountCents: priced.totalCents,
      invoiceNumber: due.invoiceNumber,
      // Routes the draft through merchantAccountFor. Go Ninja Waunakee uses
      // goninja_waunakee and Go Ninja Verona uses goninja_verona.
      locationId: due.locationId,
      paymentProfileType: paymentProfileType ?? undefined,
    };

    const note = async (outcome: {
      status: 'charged' | 'failed';
      gatewayTransId?: string | null;
      gatewayCode?: string | null;
      failureReason?: string | null;
      automaticRetries?: number | null;
      needsStaff?: boolean | null;
      retryOn?: string | null;
      firstFailedOn?: string | null;
    }) => {
      if (!deps.db) return;
      try {
        await finishChargePeriod(deps.db, { membershipId: due.id, periodOn: due.on }, {
          ...outcome,
          discountCents: priced.discountCents,
          feeCents: priced.feeCents,
        });
      } catch {
        // Leave the row as it is. A pending row blocks a second charge.
      }
    };

    let approved: { transactionId?: string | null; paymentProfileType?: 'card' | 'bank' | null } | null = null;
    let failure: unknown = null;
    try {
      approved = await charge(env, chargeBody, { fetch: deps.fetch });
    } catch (err) {
      failure = err;
    }

    if (approved) {
      await note({
        status: 'charged',
        gatewayTransId: approved.transactionId ?? null,
        automaticRetries: claimedAsRetry ? 1 : 0,
        needsStaff: false,
        retryOn: null,
      });
      charged.add(due.invoiceNumber);
      items.push({
        ...row,
        outcome: 'charged',
        paymentProfileType: approved.paymentProfileType ?? paymentProfileType,
        transactionId: approved.transactionId ?? null,
      });
      continue;
    }

    const gatewayCode = failure instanceof CrmError
      ? String(failure.details?.gatewayCode ?? failure.code)
      : 'charge_error';
    const reason = failure instanceof Error ? failure.message : String(failure);
    const decline = isDecline(failure);

    const retriesDone = claimedAsRetry ? claimRetries : 0;
    const plan = declinePlan({
      dunningEnabled: dunningOn,
      retriesDone,
      declinedOn: runOn,
      firstFailedOn: claimAnchor,
      legacyDelay,
      schedule: retrySchedule,
    });
    if (!decline || plan.action === 'flag_staff') {
      await note({
        status: 'failed',
        gatewayCode,
        failureReason: decline ? (plan.reason || reason) : reason,
        automaticRetries: retriesDone,
        needsStaff: true,
        retryOn: null,
        firstFailedOn: plan.anchor,
      });
      items.push({
        ...row,
        outcome: 'failed',
        paymentProfileType,
        gatewayCode,
        reason: decline ? (plan.reason || reason) : reason,
        needsStaff: true,
      });
      continue;
    }

    const follow = plan;
    if (follow.action === 'retry_now') {
      try {
        const second = await charge(env, chargeBody, { fetch: deps.fetch });
        await note({
          status: 'charged',
          gatewayTransId: second.transactionId ?? null,
          automaticRetries: 1,
          needsStaff: false,
          retryOn: null,
        });
        charged.add(due.invoiceNumber);
        items.push({
          ...row,
          outcome: 'charged',
          paymentProfileType: second.paymentProfileType ?? paymentProfileType,
          transactionId: second.transactionId ?? null,
        });
      } catch (err2) {
        const code2 = err2 instanceof CrmError ? String(err2.details?.gatewayCode ?? err2.code) : 'charge_error';
        const reason2 = err2 instanceof Error ? err2.message : String(err2);
        await note({
          status: 'failed',
          gatewayCode: code2,
          failureReason: reason2,
          automaticRetries: 1,
          needsStaff: true,
          retryOn: null,
        });
        items.push({
          ...row,
          outcome: 'failed',
          paymentProfileType,
          gatewayCode: code2,
          reason: reason2,
          needsStaff: true,
          retryOn: null,
        });
      }
      continue;
    }

    if (follow.action === 'retry_later') {
      await note({
        status: 'failed',
        gatewayCode,
        failureReason: reason,
        automaticRetries: retriesDone,
        needsStaff: false,
        retryOn: follow.retryOn,
        firstFailedOn: follow.anchor,
      });
      items.push({
        ...row,
        outcome: 'awaiting_retry',
        paymentProfileType,
        gatewayCode,
        reason,
        needsStaff: false,
        retryOn: follow.retryOn,
      });
      continue;
    }
  }

  const chargedItems = items.filter(i => i.outcome === 'charged');
  const result: ChargeRunResult = {
    mode: enabled && !gatewayBlocked ? gatewayMode : 'sandbox',
    submitted: enabled,
    charged: chargedItems.length > 0,
    items,
    chargedCount: chargedItems.length,
    chargedCents: chargedItems.reduce((sum, i) => sum + i.amountCents, 0),
    failedCount: items.filter(i => i.outcome === 'failed').length,
    paymentMethodMissingCount: items.filter(i => i.outcome === 'payment_method_missing').length,
    manualCount: items.filter(i => i.outcome === 'manual_payment').length,
    skippedCount: items.filter(i => i.outcome === 'skipped_already_charged' || i.outcome === 'skipped_zero').length,
    schoolPausedCount: items.filter(i => i.outcome === 'skipped_school_paused').length,
    dryRunCount: items.filter(i => i.outcome === 'dry_run').length,
  };

  // Observability only, never changes the run: raise the alertable event when the
  // run finished with hard failures. A clean run stays silent. Leak-safe by
  // construction (see `monitoring.ts`).
  reportChargeRun(result, { log: deps.log });

  try {
    await applyChargeRunFollowUp(deps.followUp || { env }, result);
  } catch {
    // A receipt or a notice must not change the charge result.
  }

  if (deps.db) {
    try {
      await openRescuesFromChargeRun(deps.db as unknown as Sql, env as CardRescueEnv, result.items);
    } catch {
      // A rescue case must not change the charge result.
    }
  }

  return result;
}

/**
 * Persist a charge-run summary, the same jsonb-per-merchant-per-date shape the
 * shadow run uses for `billing_shadow_runs`. Writes to `billing_charge_runs`
 * (migration 028). A second run the same day overwrites this summary. It is not
 * the double-charge key — that is `billing_charge_ledger`, written per period
 * before the gateway call. Clients never write this table through the API; the
 * run is the only writer, and only when the charge flag is on.
 */
export async function storeChargeRun(
  client: Queryable,
  input: { merchantLocationId: string; runOn: string; summary: unknown },
): Promise<void> {
  await client.query(
    `insert into billing_charge_runs (merchant_location_id, run_on, summary)
     values ($1, $2, $3::jsonb)
     on conflict (merchant_location_id, run_on) do update set summary = excluded.summary`,
    [input.merchantLocationId, input.runOn, JSON.stringify(input.summary)],
  );
}
