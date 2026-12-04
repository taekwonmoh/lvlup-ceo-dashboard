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
 * The same db read pauses a school whose merchant row is not sandbox-chargeable
 * (`billing_paused`, or `live_billing_enabled` still false). Live Authorize.net
 * mode is still refused before any ledger row and before any network call.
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
import { selectCimProfile, type CimMethodType } from './authorize.ts';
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
};

export type ChargeRunOutcome =
  | 'charged'
  | 'failed'
  | 'payment_method_missing'
  | 'skipped_already_charged'
  | 'skipped_school_paused'
  | 'dry_run';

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
};

export type ChargeRunResult = {
  mode: 'sandbox';
  /** True only when the charge flag was on (the real sandbox submit path ran). */
  submitted: boolean;
  /** True only when at least one charge was approved. */
  charged: boolean;
  items: ChargeRunItem[];
  chargedCount: number;
  chargedCents: number;
  failedCount: number;
  paymentMethodMissingCount: number;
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
export async function runScheduledCharges(
  env: ChargeEnv,
  input: { due: DueCharge[]; alreadyChargedInvoices?: Iterable<string> },
  deps: RunChargesDeps = {},
): Promise<ChargeRunResult> {
  const charge = deps.attemptCharge || attemptCharge;
  const enabled = env.BILLING_CHARGES_ENABLED === '1';
  const charged = new Set<string>();
  for (const key of input.alreadyChargedInvoices || []) charged.add(key);
  const items: ChargeRunItem[] = [];
  // School flags matter only when a charge would otherwise be submitted.
  const gates: Map<string, SchoolGate> | null = enabled && deps.db
    ? await loadSchoolChargeGates(deps.db)
    : null;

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

    // No usable stored profile → never touch the gateway.
    if (methodMissing(due)) {
      items.push({ ...base, outcome: 'payment_method_missing', paymentProfileType: null, reason: 'no_stored_profile' });
      continue;
    }

    const picked = selectCimProfile(due.profiles, due.autopayMethod)!;
    const paymentProfileType = picked.methodType ?? null;

    // Flag OFF (default): dry-run. No network, nothing charged, gateway untouched.
    // No ledger row either, so turning the flag on later can still charge.
    if (!enabled) {
      items.push({ ...base, outcome: 'dry_run', paymentProfileType });
      continue;
    }

    if (gates) {
      const gate = gates.get(due.locationId);
      if (!schoolChargeAllowed(gate)) {
        items.push({
          ...base,
          outcome: 'skipped_school_paused',
          paymentProfileType: null,
          reason: schoolBlockReason(gate),
        });
        continue;
      }
    }

    // Live mode is refused before a ledger row and before any network call.
    const mode = (env.AUTHORIZENET_MODE || 'sandbox').toLowerCase();
    if (env.AUTHORIZENET_LIVE === '1' || mode === 'live') {
      items.push({
        ...base,
        outcome: 'failed',
        paymentProfileType: null,
        gatewayCode: 'live_disabled',
        reason: 'Live Authorize.net is off.',
      });
      continue;
    }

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
          amountCents: due.amountCents,
        });
      } catch (err) {
        if (err instanceof CrmError && (err.code === 'bad_amount' || err.code === 'bad_period' || err.code === 'bad_membership')) {
          items.push({
            ...base,
            outcome: 'failed',
            paymentProfileType: null,
            gatewayCode: err.code,
            reason: err.message,
          });
          continue;
        }
        items.push({
          ...base,
          outcome: 'failed',
          paymentProfileType: null,
          gatewayCode: 'ledger_error',
          reason: 'Charge ledger unavailable.',
        });
        continue;
      }
      if (!claim.claimed) {
        items.push({
          ...base,
          outcome: 'skipped_already_charged',
          paymentProfileType: null,
          reason: claim.reason,
        });
        continue;
      }
    }

    try {
      const result = await charge(
        env,
        {
          customerProfileId: picked.customerProfileId,
          paymentProfileId: picked.paymentProfileId!,
          amountCents: due.amountCents,
          invoiceNumber: due.invoiceNumber,
          // Routes the draft to the member's own merchant account (goninjaW→waunakee,
          // goninjaV→verona, each other school→itself) via merchantAccountFor.
          locationId: due.locationId,
          paymentProfileType: paymentProfileType ?? undefined,
        },
        { fetch: deps.fetch },
      );
      if (deps.db) {
        try {
          await finishChargePeriod(deps.db, { membershipId: due.id, periodOn: due.on }, {
            status: 'charged',
            gatewayTransId: result.transactionId ?? null,
          });
        } catch {
          // The gateway approved. Leave the row pending so a rerun does not charge again.
        }
      }
      charged.add(due.invoiceNumber);
      items.push({
        ...base,
        outcome: 'charged',
        paymentProfileType: result.paymentProfileType ?? paymentProfileType,
        transactionId: result.transactionId ?? null,
      });
    } catch (err) {
      // One decline / gateway error must not abort the rest of the batch.
      const gatewayCode = err instanceof CrmError
        ? String(err.details?.gatewayCode ?? err.code)
        : 'charge_error';
      const reason = err instanceof Error ? err.message : String(err);
      if (deps.db) {
        try {
          await finishChargePeriod(deps.db, { membershipId: due.id, periodOn: due.on }, {
            status: 'failed',
            gatewayCode,
            failureReason: reason,
          });
        } catch {
          // Leave pending. A pending row blocks a second charge of this period.
        }
      }
      items.push({ ...base, outcome: 'failed', paymentProfileType, gatewayCode, reason });
    }
  }

  const chargedItems = items.filter(i => i.outcome === 'charged');
  const result: ChargeRunResult = {
    mode: 'sandbox',
    submitted: enabled,
    charged: chargedItems.length > 0,
    items,
    chargedCount: chargedItems.length,
    chargedCents: chargedItems.reduce((sum, i) => sum + i.amountCents, 0),
    failedCount: items.filter(i => i.outcome === 'failed').length,
    paymentMethodMissingCount: items.filter(i => i.outcome === 'payment_method_missing').length,
    skippedCount: items.filter(i => i.outcome === 'skipped_already_charged').length,
    schoolPausedCount: items.filter(i => i.outcome === 'skipped_school_paused').length,
    dryRunCount: items.filter(i => i.outcome === 'dry_run').length,
  };

  // Observability only, never changes the run: raise the alertable event when the
  // run finished with hard failures. A clean run stays silent. Leak-safe by
  // construction (see `monitoring.ts`).
  reportChargeRun(result, { log: deps.log });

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
