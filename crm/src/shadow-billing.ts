/**
 * Shadow billing. Builds the invoices a date would charge and compares
 * them to a GymDesk payments export. Never submits a charge.
 *
 * NEVER-CHARGE INVARIANT: this module has no gateway/charge code path at all.
 * It imports no submitter, builds no processor body, and the persistence /
 * route helpers below record ONLY their own two tables (shadow_billing_runs,
 * shadow_billing_discrepancies, migration 046). A shadow run computes what the
 * new (gated-off) engine WOULD charge and compares it to what GymDesk actually
 * charged — it is an observability record, not a money movement.
 */
import { billingDecision, type HoldFeePolicy } from './holds.ts';
import { merchantAccountFor } from './billing.ts';
import { applyTuitionCredits, isRolloverDraftDate, normalizeRolloverCadence, type CreditLot } from './rollover.ts';
import { assertFinance, canSeeLocation, platformRoleOf, seesAllSchools, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { findCardPayload } from './charge-gate.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';

export const HOLD_FEE_OFF: HoldFeePolicy = { enabled: false, monthlyAmountCents: null };

export function netTuitionCents(amountCents: number, discountBps: number) {
  const bps = Math.min(10000, Math.max(0, discountBps || 0));
  return Math.round(amountCents * (10000 - bps) / 10000);
}

export type ShadowMember = {
  memberId: string;
  locationId: string;
  /** Keeps a second plan from collapsing into the first when the member id matches. */
  plan?: string;
  membershipId?: string;
  /** Cash, check, or ACH manual. Listed for staff. Not drafted. */
  manualPayment?: boolean;
  status: 'active' | 'hold' | 'pending_cancel' | 'cancelled' | 'past_due' | 'trial';
  biller: 'gymdesk' | 'lvlup';
  nextBillOn: string | null;
  paidThroughOn: string | null;
  amountCents: number;
  discountBps: number;
  prepaid: boolean;
  hold: { status: string; startOn: string; endOn: string } | null;
  rolloverEnabled?: boolean;
  rolloverCancelled?: boolean;
  rolloverCadence?: string | null;
  rolloverAmountCents?: number | null;
  rolloverAnchorOn?: string | null;
  rolloverAnchorDay?: number | null;
  credits?: CreditLot[];
};

export type ShadowLine = {
  memberId: string;
  locationId: string;
  merchantLocationId: string;
  amountCents: number;
  grossCents?: number;
  creditAppliedCents?: number;
  chargeAmountCents?: number;
  reason: string;
  action: 'charge' | 'skip';
};

function lineBase(member: ShadowMember, merchantLocationId: string, amountCents: number, reason: string, action: 'charge' | 'skip', extra: Partial<ShadowLine> = {}): ShadowLine {
  return { memberId: member.memberId, locationId: member.locationId, merchantLocationId, amountCents, reason, action, ...extra };
}

export function classifyMember(member: ShadowMember, on: string): ShadowLine {
  const merchantLocationId = merchantAccountFor(member.locationId).merchantLocationId;
  const amountCents = netTuitionCents(member.amountCents, member.discountBps);
  if (member.manualPayment) {
    return lineBase(member, merchantLocationId, amountCents, 'manual_payment', 'skip');
  }
  const credits = member.credits || [];
  if (member.prepaid) {
    const cadence = normalizeRolloverCadence(member.rolloverCadence);
    if (!member.rolloverEnabled || !cadence || !member.paidThroughOn || on < member.paidThroughOn) {
      return lineBase(member, merchantLocationId, amountCents, 'skipped_prepaid', 'skip');
    }
    if (member.rolloverCancelled) {
      return lineBase(member, merchantLocationId, amountCents, 'skipped_rollover_cancelled', 'skip');
    }
    if (!isRolloverDraftDate({
      on,
      paidThroughOn: member.paidThroughOn,
      cadence,
      anchorOn: member.rolloverAnchorOn,
      anchorDay: member.rolloverAnchorDay,
    })) {
      return lineBase(member, merchantLocationId, amountCents, 'skipped_not_due', 'skip');
    }
    const gross = netTuitionCents(member.rolloverAmountCents ?? member.amountCents, member.discountBps);
    const applied = applyTuitionCredits(gross, on, credits);
    if (!(applied.chargeAmountCents > 0)) {
      return lineBase(member, merchantLocationId, 0, 'skipped_zero', 'skip');
    }
    return lineBase(member, merchantLocationId, applied.chargeAmountCents, 'would_charge', 'charge', {
      grossCents: applied.grossCents,
      creditAppliedCents: applied.creditAppliedCents,
      chargeAmountCents: applied.chargeAmountCents,
    });
  }
  const decision = billingDecision({
    on,
    status: member.status,
    biller: 'lvlup',
    nextBillOn: member.nextBillOn,
    paidThroughOn: member.paidThroughOn,
    hold: member.hold,
    cancelReceivedOn: null,
    holdFee: HOLD_FEE_OFF,
  });
  if (!decision.bill) {
    const reason = decision.reason === 'on_hold'
      ? 'skipped_hold'
      : decision.reason === 'already_paid'
        ? 'skipped_paid_through'
        : decision.reason === 'not_due'
          ? 'skipped_not_due'
          : `skipped_${decision.reason}`;
    return lineBase(member, merchantLocationId, amountCents, reason, 'skip');
  }
  const applied = applyTuitionCredits(amountCents, on, credits);
  if (!(applied.chargeAmountCents > 0)) {
    return lineBase(member, merchantLocationId, 0, 'skipped_zero', 'skip');
  }
  return lineBase(member, merchantLocationId, applied.chargeAmountCents, 'would_charge', 'charge', {
    grossCents: applied.grossCents,
    creditAppliedCents: applied.creditAppliedCents,
    chargeAmountCents: applied.chargeAmountCents,
  });
}

export type GymdeskPayment = {
  memberId: string;
  on: string;
  amountCents: number;
  status: string;
  locationId: string;
};

export type ShadowReport = {
  on: string;
  merchantLocationId: string;
  assumedBiller: 'lvlup';
  matched: { memberId: string; amountCents: number }[];
  amountMismatch: { memberId: string; ourCents: number; gymdeskCents: number }[];
  wouldOnly: { memberId: string; amountCents: number }[];
  gymdeskOnly: { memberId: string; amountCents: number; ourReason: string | null }[];
  skipped: { memberId: string; reason: string; amountCents: number }[];
  doubleChargeRisk: { memberId: string; amountCents: number; ourReason: string | null }[];
};

export function compareShadowDay(input: {
  on: string;
  merchantLocationId: string;
  members: ShadowMember[];
  payments: GymdeskPayment[];
}): ShadowReport {
  const lines = input.members
    .map(m => classifyMember(m, input.on))
    .filter(line => line.merchantLocationId === input.merchantLocationId);
  const chargeLines = lines.filter(l => l.action === 'charge');
  const skipLines = lines.filter(l => l.action === 'skip');
  const usedCharges = new Set<ShadowLine>();
  const payments = input.payments.filter(p =>
    p.on === input.on
    && p.status === 'approved'
    && merchantAccountFor(p.locationId).merchantLocationId === input.merchantLocationId);
  const matched: ShadowReport['matched'] = [];
  const amountMismatch: ShadowReport['amountMismatch'] = [];
  const wouldOnly: ShadowReport['wouldOnly'] = [];
  const gymdeskOnly: ShadowReport['gymdeskOnly'] = [];
  for (const pay of payments) {
    const open = chargeLines.filter(line => line.memberId === pay.memberId && !usedCharges.has(line));
    const charge = open.find(line => line.amountCents === pay.amountCents) || open[0];
    const skip = skipLines.find(line => line.memberId === pay.memberId);
    if (charge && charge.amountCents === pay.amountCents) {
      usedCharges.add(charge);
      matched.push({ memberId: pay.memberId, amountCents: pay.amountCents });
    } else if (charge) {
      usedCharges.add(charge);
      amountMismatch.push({ memberId: pay.memberId, ourCents: charge.amountCents, gymdeskCents: pay.amountCents });
    } else {
      gymdeskOnly.push({
        memberId: pay.memberId,
        amountCents: pay.amountCents,
        ourReason: skip ? skip.reason : 'not_in_roster',
      });
    }
  }
  for (const charge of chargeLines) {
    if (!usedCharges.has(charge)) wouldOnly.push({ memberId: charge.memberId, amountCents: charge.amountCents });
  }
  return {
    on: input.on,
    merchantLocationId: input.merchantLocationId,
    assumedBiller: 'lvlup',
    matched,
    amountMismatch,
    wouldOnly,
    gymdeskOnly,
    skipped: lines.filter(l => l.action === 'skip').map(l => ({
      memberId: l.memberId,
      reason: l.reason,
      amountCents: l.amountCents,
    })),
    doubleChargeRisk: gymdeskOnly,
  };
}

// ===========================================================================
// Persisted shadow runs (par-shadow). Everything below RECORDS a comparison —
// nothing here charges, calls the gateway, or writes a billing/membership table.
// It touches only shadow_billing_runs / shadow_billing_discrepancies (046).
// ===========================================================================

/** The rolled-up numbers a shadow_billing_runs row stores. Integer cents. */
export type ShadowRunSummary = {
  matchedCount: number;
  amountMismatchCount: number;
  wouldOnlyCount: number;
  gymdeskOnlyCount: number;
  /** Sum of what the new engine WOULD charge: matched + mismatched-ours + would-only. */
  ourChargeCents: number;
  /** Sum of what GymDesk ACTUALLY charged: matched + mismatched-gymdesk + gymdesk-only. */
  gymdeskChargeCents: number;
  /** |ourChargeCents - gymdeskChargeCents|. */
  driftCents: number;
};

/** One member-level disagreement, as stored in shadow_billing_discrepancies. */
export type ShadowDiscrepancy = {
  memberId: string;
  gymdeskRef: string | null;
  kind: 'amount_mismatch' | 'would_only' | 'gymdesk_only';
  ourCents: number | null;
  gymdeskCents: number | null;
  ourReason: string | null;
};

function sumBy<T>(rows: T[], f: (row: T) => number): number {
  return rows.reduce((acc, row) => acc + f(row), 0);
}

/**
 * The counts + rolled-up dollar totals + drift a single-day shadow report stores.
 * Pure. The drift is recomputed from the totals (never a sum of per-row drifts).
 */
export function summarizeShadowReport(report: ShadowReport): ShadowRunSummary {
  const ourChargeCents =
    sumBy(report.matched, m => m.amountCents) +
    sumBy(report.amountMismatch, m => m.ourCents) +
    sumBy(report.wouldOnly, m => m.amountCents);
  const gymdeskChargeCents =
    sumBy(report.matched, m => m.amountCents) +
    sumBy(report.amountMismatch, m => m.gymdeskCents) +
    sumBy(report.gymdeskOnly, m => m.amountCents);
  return {
    matchedCount: report.matched.length,
    amountMismatchCount: report.amountMismatch.length,
    wouldOnlyCount: report.wouldOnly.length,
    gymdeskOnlyCount: report.gymdeskOnly.length,
    ourChargeCents,
    gymdeskChargeCents,
    driftCents: Math.abs(ourChargeCents - gymdeskChargeCents),
  };
}

function emptySummary(): ShadowRunSummary {
  return {
    matchedCount: 0,
    amountMismatchCount: 0,
    wouldOnlyCount: 0,
    gymdeskOnlyCount: 0,
    ourChargeCents: 0,
    gymdeskChargeCents: 0,
    driftCents: 0,
  };
}

/** Fold several single-report summaries into one (drift recomputed from totals). */
export function combineSummaries(summaries: ShadowRunSummary[]): ShadowRunSummary {
  const out = summaries.reduce((acc, s) => {
    acc.matchedCount += s.matchedCount;
    acc.amountMismatchCount += s.amountMismatchCount;
    acc.wouldOnlyCount += s.wouldOnlyCount;
    acc.gymdeskOnlyCount += s.gymdeskOnlyCount;
    acc.ourChargeCents += s.ourChargeCents;
    acc.gymdeskChargeCents += s.gymdeskChargeCents;
    return acc;
  }, emptySummary());
  out.driftCents = Math.abs(out.ourChargeCents - out.gymdeskChargeCents);
  return out;
}

/** The member-level discrepancy rows implied by a single-day shadow report. */
export function discrepanciesFromReport(report: ShadowReport): ShadowDiscrepancy[] {
  const out: ShadowDiscrepancy[] = [];
  for (const m of report.amountMismatch) {
    out.push({
      memberId: m.memberId,
      gymdeskRef: m.memberId,
      kind: 'amount_mismatch',
      ourCents: m.ourCents,
      gymdeskCents: m.gymdeskCents,
      ourReason: 'would_charge',
    });
  }
  for (const m of report.wouldOnly) {
    out.push({
      memberId: m.memberId,
      gymdeskRef: null,
      kind: 'would_only',
      ourCents: m.amountCents,
      gymdeskCents: null,
      ourReason: 'would_charge',
    });
  }
  for (const m of report.gymdeskOnly) {
    out.push({
      memberId: m.memberId,
      gymdeskRef: m.memberId,
      kind: 'gymdesk_only',
      ourCents: null,
      gymdeskCents: m.amountCents,
      ourReason: m.ourReason,
    });
  }
  return out;
}

/**
 * Compare a day across a scope. For a specific location, members/payments are
 * pre-filtered to it and compared within its merchant account. For an all-schools
 * run (locationId null), every distinct merchant present is compared and the
 * per-merchant reports are returned together — their union is every row, with no
 * double counting (compareShadowDay filters each to its own merchant). Pure.
 */
export function shadowReportsForScope(input: {
  on: string;
  locationId: string | null;
  members: ShadowMember[];
  payments: GymdeskPayment[];
}): ShadowReport[] {
  const members = input.locationId
    ? input.members.filter(m => m.locationId === input.locationId)
    : input.members;
  const payments = input.locationId
    ? input.payments.filter(p => p.locationId === input.locationId)
    : input.payments;
  const merchantIds = new Set<string>();
  for (const m of members) merchantIds.add(merchantAccountFor(m.locationId).merchantLocationId);
  for (const p of payments) merchantIds.add(merchantAccountFor(p.locationId).merchantLocationId);
  return [...merchantIds].sort().map(merchantLocationId =>
    compareShadowDay({ on: input.on, merchantLocationId, members, payments }));
}

type ShadowMemberLike = { locationId?: unknown };

/** Coerce + validate the ShadowMember / GymdeskPayment arrays from a request body. */
function readRows<T extends ShadowMemberLike>(value: unknown, what: string): T[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new CrmError(400, 'bad_input', `${what} must be an array.`);
  for (const row of value) {
    const loc = row && typeof row === 'object' ? String((row as ShadowMemberLike).locationId ?? '') : '';
    if (!isLocationId(loc)) throw new CrmError(400, 'bad_location', `${what} has an unknown school.`);
  }
  return value as T[];
}

export type ShadowRunResponse = {
  id: string;
  runOn: string;
  locationId: string | null;
  sourceLabel: string;
  summary: ShadowRunSummary;
  discrepancyCount: number;
  idempotent: boolean;
};

type DispatchResult = { status: number; body: unknown };

type ShadowRunRow = {
  id: string;
  run_on: string;
  location_id: string | null;
  matched_count: number;
  amount_mismatch_count: number;
  would_only_count: number;
  gymdesk_only_count: number;
  our_charge_cents: number | string;
  gymdesk_charge_cents: number | string;
  drift_cents: number | string;
  source_label: string;
  actor_email: string | null;
  created_at?: string;
};

function runRowToResponse(row: ShadowRunRow, discrepancyCount: number, idempotent: boolean): ShadowRunResponse {
  return {
    id: String(row.id),
    runOn: String(row.run_on),
    locationId: row.location_id ? String(row.location_id) : null,
    sourceLabel: String(row.source_label),
    summary: {
      matchedCount: Number(row.matched_count),
      amountMismatchCount: Number(row.amount_mismatch_count),
      wouldOnlyCount: Number(row.would_only_count),
      gymdeskOnlyCount: Number(row.gymdesk_only_count),
      ourChargeCents: Number(row.our_charge_cents),
      gymdeskChargeCents: Number(row.gymdesk_charge_cents),
      driftCents: Number(row.drift_cents),
    },
    discrepancyCount,
    idempotent,
  };
}

/**
 * Build a day's shadow comparison from the provided members + GymDesk payments and
 * PERSIST it: upsert the shadow_billing_runs row and replace its discrepancy
 * children in one transaction. Finance-scoped. NEVER charges, never calls the
 * gateway, never writes a billing/membership table — only its own two tables.
 */
export async function persistShadowRun(
  pool: SqlPool,
  actor: Actor,
  body: Record<string, unknown>,
): Promise<DispatchResult> {
  assertFinance(actor);
  // Never-charge, defense in depth: refuse any card/phone payload outright.
  if (findCardPayload(body)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. Shadow billing never charges.');
  }

  const runOn = body.runOn ? String(body.runOn).trim() : chicagoToday();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(runOn)) throw new CrmError(400, 'bad_date', 'runOn must be YYYY-MM-DD.');

  const rawLoc = body.locationId == null || String(body.locationId).trim() === ''
    ? null
    : String(body.locationId).trim();
  if (rawLoc !== null) {
    if (!isLocationId(rawLoc)) throw new CrmError(400, 'bad_location', 'Unknown school.');
    if (!canSeeLocation(actor, rawLoc)) throw new CrmError(404, 'not_found', 'Not found.');
  } else if (!seesAllSchools(platformRoleOf(actor))) {
    throw new CrmError(403, 'forbidden', 'An all-schools shadow run needs full-school access.');
  }

  const sourceLabel = String(body.sourceLabel ?? '').trim();
  if (!sourceLabel) throw new CrmError(400, 'source_required', 'A sourceLabel naming the GymDesk export is required.');
  if (sourceLabel.length > 200) throw new CrmError(400, 'source_too_long', 'sourceLabel is too long.');

  const members = readRows<ShadowMember>(body.members, 'members');
  const payments = readRows<GymdeskPayment>(body.payments, 'payments');

  const reports = shadowReportsForScope({ on: runOn, locationId: rawLoc, members, payments });
  const summary = combineSummaries(reports.map(summarizeShadowReport));
  const discrepancies = reports.flatMap(discrepanciesFromReport);

  let row: ShadowRunRow | null = null;
  let idempotent = false;
  try {
    const result = await withTx(pool, async (client: Sql) => {
      const up = await client.query(
        `insert into shadow_billing_runs
           (run_on, location_id, matched_count, amount_mismatch_count, would_only_count,
            gymdesk_only_count, our_charge_cents, gymdesk_charge_cents, drift_cents,
            source_label, actor_email)
         values ($1::date, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         on conflict (run_on, coalesce(location_id, '__all__'), source_label)
           do update set matched_count = excluded.matched_count,
                         amount_mismatch_count = excluded.amount_mismatch_count,
                         would_only_count = excluded.would_only_count,
                         gymdesk_only_count = excluded.gymdesk_only_count,
                         our_charge_cents = excluded.our_charge_cents,
                         gymdesk_charge_cents = excluded.gymdesk_charge_cents,
                         drift_cents = excluded.drift_cents,
                         actor_email = excluded.actor_email,
                         created_at = now()
         returning id, run_on, location_id, matched_count, amount_mismatch_count,
                   would_only_count, gymdesk_only_count, our_charge_cents,
                   gymdesk_charge_cents, drift_cents, source_label, actor_email,
                   (xmax <> 0) as updated`,
        [
          runOn, rawLoc, summary.matchedCount, summary.amountMismatchCount, summary.wouldOnlyCount,
          summary.gymdeskOnlyCount, summary.ourChargeCents, summary.gymdeskChargeCents, summary.driftCents,
          sourceLabel, actor.email,
        ],
      );
      const created = up.rows[0] as ShadowRunRow & { updated?: boolean };
      // Replace the children so a re-run reflects only the latest comparison.
      await client.query(`delete from shadow_billing_discrepancies where run_id = $1`, [created.id]);
      for (const d of discrepancies) {
        await client.query(
          `insert into shadow_billing_discrepancies
             (run_id, member_id, gymdesk_ref, kind, our_cents, gymdesk_cents, our_reason)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [created.id, d.memberId, d.gymdeskRef, d.kind, d.ourCents, d.gymdeskCents, d.ourReason],
        );
      }
      return { row: created, updated: Boolean(created.updated) };
    });
    row = result.row;
    idempotent = result.updated;
  } catch (err) {
    rethrowDb(err);
  }

  return {
    status: idempotent ? 200 : 201,
    body: runRowToResponse(row!, discrepancies.length, idempotent),
  };
}

/** Whether an actor may see a persisted run of the given scope. */
function canSeeRun(actor: Actor, locationId: string | null): boolean {
  if (locationId === null) return seesAllSchools(platformRoleOf(actor));
  return canSeeLocation(actor, locationId);
}

/** GET /v1/parallel/shadow-runs — list recent runs the actor may see. Finance-scoped. */
async function listShadowRuns(pool: SqlPool, actor: Actor, search: URLSearchParams): Promise<DispatchResult> {
  assertFinance(actor);
  const locFilter = (search.get('locationId') || '').trim();
  if (locFilter && !isLocationId(locFilter)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (locFilter && !canSeeLocation(actor, locFilter)) throw new CrmError(404, 'not_found', 'Not found.');
  const limitRaw = Number(search.get('limit'));
  const limit = Number.isInteger(limitRaw) && limitRaw > 0 && limitRaw <= 200 ? limitRaw : 50;

  const r = await pool.query(
    `select id, run_on, location_id, matched_count, amount_mismatch_count, would_only_count,
            gymdesk_only_count, our_charge_cents, gymdesk_charge_cents, drift_cents,
            source_label, actor_email, created_at
     from shadow_billing_runs
     ${locFilter ? 'where location_id = $1' : ''}
     order by run_on desc, created_at desc
     limit ${limit}`,
    locFilter ? [locFilter] : [],
  );
  const runs = (r.rows as ShadowRunRow[])
    .filter(row => canSeeRun(actor, row.location_id ? String(row.location_id) : null))
    .map(row => ({
      ...runRowToResponse(row, 0, false),
      createdAt: row.created_at ? String(row.created_at) : null,
    }));
  return { status: 200, body: { runs } };
}

/** GET /v1/parallel/shadow-runs/:id — one run + its member-level discrepancies. */
async function getShadowRun(pool: SqlPool, actor: Actor, id: string): Promise<DispatchResult> {
  assertFinance(actor);
  const runId = assertUuid(id);
  const r = await pool.query(
    `select id, run_on, location_id, matched_count, amount_mismatch_count, would_only_count,
            gymdesk_only_count, our_charge_cents, gymdesk_charge_cents, drift_cents,
            source_label, actor_email, created_at
     from shadow_billing_runs where id = $1`,
    [runId],
  );
  if (!r.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const row = r.rows[0] as ShadowRunRow;
  const locationId = row.location_id ? String(row.location_id) : null;
  if (!canSeeRun(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');

  const d = await pool.query(
    `select member_id, gymdesk_ref, kind, our_cents, gymdesk_cents, our_reason
     from shadow_billing_discrepancies where run_id = $1
     order by kind, member_id`,
    [runId],
  );
  const discrepancies = d.rows.map(x => ({
    memberId: String(x.member_id),
    gymdeskRef: x.gymdesk_ref == null ? null : String(x.gymdesk_ref),
    kind: String(x.kind),
    ourCents: x.our_cents == null ? null : Number(x.our_cents),
    gymdeskCents: x.gymdesk_cents == null ? null : Number(x.gymdesk_cents),
    ourReason: x.our_reason == null ? null : String(x.our_reason),
  }));
  return {
    status: 200,
    body: {
      ...runRowToResponse(row, discrepancies.length, false),
      createdAt: row.created_at ? String(row.created_at) : null,
      discrepancies,
    },
  };
}

/**
 * Matches the persisted-shadow-run routes:
 *   POST /v1/parallel/shadow-runs       — compute + persist a day's comparison (finance)
 *   GET  /v1/parallel/shadow-runs       — list recent runs            (finance)
 *   GET  /v1/parallel/shadow-runs/:id   — one run + its discrepancies (finance)
 * This route computes and RECORDS only — it never charges.
 */
export function isShadowBillingPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'parallel' || parts[2] !== 'shadow-runs') return false;
  if (parts.length === 3) return method === 'POST' || method === 'GET';
  if (parts.length === 4) return method === 'GET';
  return false;
}

/** Dispatch the par-shadow routes. Returns a `{ status, body }` DispatchResult. */
export async function handleShadowRuns(ctx: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
}): Promise<DispatchResult> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (ctx.parts.length === 4) return getShadowRun(ctx.pool, ctx.actor, ctx.parts[3]);
  if (ctx.method === 'POST') return persistShadowRun(ctx.pool, ctx.actor, ctx.body);
  return listShadowRuns(ctx.pool, ctx.actor, ctx.search);
}
