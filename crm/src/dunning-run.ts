/**
 * Dunning / retry ladder for failed recurring tuition charges.
 *
 * A stateful runner that sits ON TOP of the already-gated recurring charge run
 * (#134 `runScheduledCharges`). It never charges anything itself and adds no new
 * gateway call: dunning only reads the OUTCOMES of a charge run, keeps a per-
 * membership-per-period retry record, schedules the next attempt from the cadence
 * already defined in `dunning.ts`, and flips the membership's billing status to
 * `past_due` on the schedule. No comms are sent — `dunningSchedule`'s `send:false`
 * stays untouched; messaging on `past_due` is a later item.
 *
 * The ladder, straight out of `dunningSchedule(firstFailedOn)`:
 *   attempt 1 -> day 0,  membership active
 *   attempt 2 -> day +3, membership active
 *   attempt 3 -> day +7, membership past_due
 *   attempt 4 -> day +14, membership past_due (final scheduled attempt)
 *
 * One `failed` charge OPENS a record at attempt 1; each further `failed` charge
 * for the SAME period (same invoice number) ADVANCES it, taking the membership
 * status from the schedule and the next retry date from the next scheduled
 * attempt. A `failed` charge on the final scheduled attempt (no success) marks the
 * record `exhausted` and the membership `past_due` — terminal for this cycle. A
 * `charged` outcome on a retry RESOLVES the record (sets `resolvedAt`) so it stops
 * re-entering runs. `dry_run`, `skipped_already_charged`, and
 * `payment_method_missing` outcomes never move the ladder.
 *
 * The due selector picks the open (non-resolved, non-exhausted) records whose
 * `nextRetryOn <= D`; those membership/periods feed the next `runScheduledCharges`
 * call. A resolved, exhausted, or not-yet-due record is never retried.
 *
 * Pure and DB-free: `advanceDunning` takes a charge-run result + the open records
 * and returns the updated records. Persistence (`storeDunning` / `loadOpenDunning`)
 * takes the same `Queryable` the vault/charge-run helpers use, so the tests need
 * no Postgres. The table (`billing_dunning`, migration 029) mirrors the
 * `billing_charge_runs` posture: service-role-only RLS, the run is the only writer.
 */
import { dunningSchedule } from './dunning.ts';
import type { ChargeRunItem, ChargeRunResult } from './recurring-billing.ts';
import type { Queryable } from './payment-link.ts';

/** Where a period sits on the retry ladder. `open` still has attempts left. */
export type DunningStatus = 'open' | 'resolved' | 'exhausted';

/** The two membership billing states the dunning schedule moves between. */
export type MembershipDunningStatus = 'active' | 'past_due';

/**
 * One period's dunning state, keyed on (membershipId, invoiceNumber). `attempt`
 * is the count of failed tries so far; `firstFailedOn` anchors the whole ladder,
 * so `nextRetryOn` and the status transitions stay stable across runs regardless
 * of which day a later retry actually fires.
 */
export type DunningRecord = {
  membershipId: string;
  locationId: string;
  invoiceNumber: string;
  /** Number of failed attempts so far (1..schedule length). */
  attempt: number;
  /** Date of the first failed attempt — the ladder is computed from this. */
  firstFailedOn: string;
  /** Date of the most recent failed/charged attempt that touched this record. */
  lastAttemptOn: string;
  /** Next scheduled retry date; null once resolved or exhausted. */
  nextRetryOn: string | null;
  status: DunningStatus;
  /** Membership billing status implied by the current attempt. */
  membershipStatus: MembershipDunningStatus;
  /** Gateway decline/error code from the last failed attempt. */
  lastGatewayCode: string | null;
  /** Set when a retry finally succeeds. */
  resolvedAt: string | null;
};

/** A record key is the membership + the period/invoice it is dunning. */
export function dunningKey(membershipId: string, invoiceNumber: string): string {
  return `${membershipId}\u0000${invoiceNumber}`;
}

export type AdvanceDunningInput = {
  /** The charge run whose item outcomes drive the ladder. */
  result: Pick<ChargeRunResult, 'items'>;
  /** Open dunning records carried in from prior runs (keyed membership+invoice). */
  open?: DunningRecord[];
  /** The date this charge run executed on — `firstFailedOn` for brand-new records. */
  runOn: string;
};

export type AdvanceDunningResult = {
  /** Every record after this run: untouched carried-in ones plus any changed. */
  records: DunningRecord[];
  /** Records newly opened at attempt 1 by a first failure. */
  opened: DunningRecord[];
  /** Open records advanced to a later attempt by a repeat failure. */
  advanced: DunningRecord[];
  /** Records resolved by a successful retry. */
  resolved: DunningRecord[];
  /** Records that hit the final scheduled attempt with no success. */
  exhausted: DunningRecord[];
};

/** Open a fresh ladder at attempt 1 for a first-time failure on `runOn`. */
function openRecord(item: ChargeRunItem, runOn: string): DunningRecord {
  const schedule = dunningSchedule(runOn);
  const step = schedule[0]; // attempt 1
  const next = schedule[1]; // attempt 2 (the next scheduled retry)
  return {
    membershipId: item.id,
    locationId: item.locationId,
    invoiceNumber: item.invoiceNumber,
    attempt: 1,
    firstFailedOn: runOn,
    lastAttemptOn: runOn,
    nextRetryOn: next ? next.on : null,
    status: next ? 'open' : 'exhausted',
    membershipStatus: step.membershipStatus as MembershipDunningStatus,
    lastGatewayCode: item.gatewayCode,
    resolvedAt: null,
  };
}

/**
 * Advance an open ladder by one failed attempt (mutates `rec` in place).
 * Returns the status after the advance. Callers must branch on this return
 * value: a prior `status === 'open'` narrow stays in effect for TypeScript
 * even though this function writes `exhausted` onto the same object.
 */
function advanceRecord(rec: DunningRecord, item: ChargeRunItem, runOn: string): DunningStatus {
  const schedule = dunningSchedule(rec.firstFailedOn);
  const attempt = Math.min(rec.attempt + 1, schedule.length);
  const step = schedule[attempt - 1];
  const next = schedule[attempt]; // undefined once we are on the final scheduled attempt
  rec.attempt = attempt;
  rec.lastAttemptOn = runOn;
  rec.lastGatewayCode = item.gatewayCode;
  rec.membershipStatus = step.membershipStatus as MembershipDunningStatus;
  if (next) {
    rec.nextRetryOn = next.on;
    rec.status = 'open';
  } else {
    // Final scheduled attempt failed: terminal for this cycle.
    rec.nextRetryOn = null;
    rec.status = 'exhausted';
    rec.membershipStatus = 'past_due';
  }
  return rec.status;
}

/**
 * Consume a charge run's outcomes into the dunning ladder.
 *
 * Each `failed` item opens or advances its period's record; each `charged` item
 * resolves an open record for that period. Non-terminal outcomes (`dry_run`,
 * `skipped_already_charged`, `payment_method_missing`) leave the ladder alone, so
 * a flag-off dry run still lets you SEE which periods would be dunning without
 * moving any state. Records that are already resolved or exhausted are terminal
 * and never reopened here.
 */
export function advanceDunning(input: AdvanceDunningInput): AdvanceDunningResult {
  const runOn = input.runOn;
  const byKey = new Map<string, DunningRecord>();
  for (const rec of input.open ?? []) {
    byKey.set(dunningKey(rec.membershipId, rec.invoiceNumber), { ...rec });
  }

  const opened: DunningRecord[] = [];
  const advanced: DunningRecord[] = [];
  const resolved: DunningRecord[] = [];
  const exhausted: DunningRecord[] = [];

  for (const item of input.result.items) {
    const key = dunningKey(item.id, item.invoiceNumber);
    const existing = byKey.get(key);

    if (item.outcome === 'charged') {
      // A successful (re)charge clears an open ladder for this period.
      if (existing && existing.status === 'open') {
        existing.status = 'resolved';
        existing.resolvedAt = runOn;
        existing.lastAttemptOn = runOn;
        existing.nextRetryOn = null;
        resolved.push(existing);
      }
      continue;
    }

    if (item.outcome !== 'failed') continue; // dry_run / skipped / missing never move the ladder

    if (!existing) {
      const rec = openRecord(item, runOn);
      byKey.set(key, rec);
      opened.push(rec);
    } else if (existing.status === 'open') {
      const status = advanceRecord(existing, item, runOn);
      if (status === 'exhausted') exhausted.push(existing);
      else advanced.push(existing);
    }
    // existing resolved/exhausted -> terminal for this cycle; a stray failure is ignored.
  }

  return { records: [...byKey.values()], opened, advanced, resolved, exhausted };
}

/**
 * Which records are due for a retry on run date `onDate`: open (non-resolved,
 * non-exhausted) records whose next scheduled retry is on or before `onDate`.
 * These membership/periods re-enter the next `runScheduledCharges` call. A
 * resolved, exhausted, or not-yet-due record is never returned.
 */
export function dunningDueOn(records: DunningRecord[], onDate: string): DunningRecord[] {
  return records.filter(r =>
    r.status === 'open' && r.nextRetryOn !== null && r.nextRetryOn <= onDate,
  );
}

/**
 * Persist / upsert a dunning record. Mirrors `storeChargeRun` / `storeVaultedProfile`:
 * one row per (membership_id, invoice_number), the run is the only writer (RLS
 * locks clients out), writes to `billing_dunning` (migration 029). An existing
 * period's record is advanced in place on conflict.
 */
export async function storeDunning(client: Queryable, rec: DunningRecord): Promise<void> {
  await client.query(
    `insert into billing_dunning
       (membership_id, location_id, invoice_number, attempt, first_failed_on,
        last_attempt_on, next_retry_on, status, membership_status, last_gateway_code, resolved_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     on conflict (membership_id, invoice_number) do update set
       attempt = excluded.attempt,
       last_attempt_on = excluded.last_attempt_on,
       next_retry_on = excluded.next_retry_on,
       status = excluded.status,
       membership_status = excluded.membership_status,
       last_gateway_code = excluded.last_gateway_code,
       resolved_at = excluded.resolved_at,
       updated_at = now()`,
    [
      rec.membershipId,
      rec.locationId,
      rec.invoiceNumber,
      rec.attempt,
      rec.firstFailedOn,
      rec.lastAttemptOn,
      rec.nextRetryOn,
      rec.status,
      rec.membershipStatus,
      rec.lastGatewayCode,
      rec.resolvedAt,
    ],
  );
}

/** Persist a batch of dunning records (opened, advanced, resolved, exhausted). */
export async function storeDunningRecords(client: Queryable, records: DunningRecord[]): Promise<void> {
  for (const rec of records) await storeDunning(client, rec);
}

/** Map a raw `billing_dunning` row to a `DunningRecord`. */
function rowToRecord(row: Record<string, unknown>): DunningRecord {
  const dateStr = (v: unknown): string | null => {
    if (v == null) return null;
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    return String(v).slice(0, 10);
  };
  return {
    membershipId: String(row.membership_id),
    locationId: String(row.location_id),
    invoiceNumber: String(row.invoice_number),
    attempt: Number(row.attempt),
    firstFailedOn: dateStr(row.first_failed_on)!,
    lastAttemptOn: dateStr(row.last_attempt_on)!,
    nextRetryOn: dateStr(row.next_retry_on),
    status: String(row.status) as DunningStatus,
    membershipStatus: String(row.membership_status) as MembershipDunningStatus,
    lastGatewayCode: row.last_gateway_code == null ? null : String(row.last_gateway_code),
    resolvedAt: dateStr(row.resolved_at),
  };
}

/**
 * Load the open (still-retrying) dunning records. These are the candidates the
 * due selector (`dunningDueOn`) filters to the ones due on a given run date.
 * Resolved and exhausted records are left behind.
 */
export async function loadOpenDunning(client: Queryable): Promise<DunningRecord[]> {
  const { rows } = await client.query(
    `select membership_id, location_id, invoice_number, attempt, first_failed_on,
            last_attempt_on, next_retry_on, status, membership_status, last_gateway_code, resolved_at
       from billing_dunning
      where status = 'open'
      order by next_retry_on asc nulls last`,
  );
  return rows.map(rowToRecord);
}
