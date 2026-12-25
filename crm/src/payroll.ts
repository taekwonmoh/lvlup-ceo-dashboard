/**
 * CRM payroll (payroll).
 *
 * Turns the CRM time clock (067_time_punches → staff_time_punches, read through
 * src/timeclock.ts) into what to PAY: a per-staff effective-dated hourly rate,
 * worked hours summed from the punch rows over a pay period, hours × rate =
 * gross, and a CSV export of the run.
 *
 * RECORD + CALCULATION + EXPORT ONLY. This module NEVER moves money. There is no
 * payout rail, no gateway, no bank/routing field, nothing that drafts, charges,
 * or settles. `payrollForPeriod` COMPUTES what to pay; `exportPayrollCsv` writes
 * it to a CSV a human reads. Paying a person is a human action elsewhere — every
 * response carries `paid: false` / `charged: false` to make that explicit.
 *
 * Scope: admin / finance only (same check as the GymDesk finance page and the
 * accounting export — `assertFinance`). A finance staffer sees only the schools
 * they can see; an admin sees all six. There is no member/guardian/plain-staff
 * path into payroll.
 *
 * Gating: the READS (rate history, computing a run, the CSV preview) are always
 * available to finance. The WRITES — editing a rate, persisting a computed run —
 * are gated OFF behind PAYROLL_ENABLED (default '0'). With the flag off a write
 * returns a disabled response and persists NOTHING; the computed preview is
 * still returned so the numbers can be checked before the flag is ever flipped.
 *
 * Timekeeping is NOT reimplemented here. The Chicago-calendar-day bucketing is
 * the same convention src/timeclock.ts uses (a punch is attributed to its
 * clock-IN day; open punches run to `asOf`/now), and `chicagoDayOf` is imported
 * from it. Overtime: straight time only — gross is hours × the rate effective on
 * each worked day, with no FLSA weekly-overtime multiplier (noted on every run).
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { assertSwitch, isOwnerActor } from './staff-access.ts';
import { isLocationId } from './automations.ts';
import { findCardPayload } from './card-guard.ts';
import { FIN_SCHOOLS, toCsv } from './financials.ts';
import { chicagoDayOf } from './timeclock.ts';
import { CrmError } from './errors.ts';
import { assertUuid, type SqlPool } from './query.ts';

// ===========================================================================
// Flag — WRITES gated OFF by default. READS / compute need no flag.
// ===========================================================================

export type PayrollEnv = { PAYROLL_ENABLED?: string };

/** Writes (rate edits, persisting a run) are on only for the exact string '1'. */
export function payrollWriteEnabled(env: PayrollEnv | undefined): boolean {
  return env?.PAYROLL_ENABLED === '1';
}

export type DispatchResult = { status: number; body: unknown; text?: string; contentType?: string };

/** When writes are gated off, a write endpoint returns this 503 and touches nothing. */
function disabledResult(extra: Record<string, unknown> = {}): DispatchResult {
  return {
    status: 503,
    body: { error: { code: 'payroll_disabled', message: 'Payroll writes are not enabled.' }, ...extra },
  };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// A sane upper bound on an hourly rate ($10,000/hr). Keeps a typo (or a pasted
// card/account number) out of the rate column. Payroll never collects a card.
const MAX_RATE_CENTS = 1_000_000;

// ===========================================================================
// Guards + scope.
// ===========================================================================

function requireFinance(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertSwitch(actor, 'payroll');
  return actor;
}

/** The six schools a finance actor may see: all for an admin, else their grants. */
export function visibleSchools(actor: Actor): string[] {
  return FIN_SCHOOLS.filter(id => canSeeLocation(actor, id));
}

/**
 * SQL that is true for the staff members (alias `s`) this login may see pay for. A person with no
 * school, such as an owner, is seen by an owner only. To change a rate, the login must cover every
 * school the person works at, because the rate is paid at all of them.
 */
function staffInScope(actor: Actor, param: string, how: 'read' | 'change'): string {
  if (isOwnerActor(actor)) return `(${param}::text[] is not null)`;
  const shared = `exists (select 1 from staff_location_grants g where g.staff_id = s.id and g.location_id = any(${param}::text[]))`;
  if (how === 'read') return shared;
  return `(${shared} and s.firebase_role <> 'admin'
    and not exists (select 1 from staff_location_grants g where g.staff_id = s.id and g.location_id <> all(${param}::text[])))`;
}

/** Reject a card or phone field anywhere in a write body — payroll collects neither. */
function assertCleanPayload(body: Record<string, unknown>): void {
  if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
  for (const key of Object.keys(body || {})) {
    if (/phone|sms|^tel$|account_number|routing/i.test(key)) {
      throw new CrmError(400, 'field_not_accepted', 'Payroll does not collect that field.');
    }
  }
}

function assertDate(value: unknown, field: string): string {
  const text = String(value ?? '').trim();
  if (!DATE_RE.test(text)) throw new CrmError(400, 'bad_date', `${field} must be a YYYY-MM-DD date.`);
  return text;
}

function nowMsOf(asOf: string | Date | undefined): number {
  if (!asOf) return Date.now();
  const ms = asOf instanceof Date ? asOf.getTime() : Date.parse(String(asOf));
  return Number.isNaN(ms) ? Date.now() : ms;
}

// ===========================================================================
// Pure worked-time + rate math (DB-free, testable).
// ===========================================================================

export type PunchRow = {
  staff_id: string | number;
  location_id: string;
  clock_in_at: string | Date;
  clock_out_at: string | Date | null;
};

export type RateRow = {
  staff_id: string | number;
  hourly_rate_cents: number;
  effective_on: string;
};

/** Worked seconds for one punch; open punches run to `nowMs`; never negative. */
export function punchWorkedSeconds(row: PunchRow, nowMs: number): number {
  const start = row.clock_in_at instanceof Date ? row.clock_in_at.getTime() : Date.parse(String(row.clock_in_at));
  const endMs = row.clock_out_at == null
    ? nowMs
    : (row.clock_out_at instanceof Date ? row.clock_out_at.getTime() : Date.parse(String(row.clock_out_at)));
  if (Number.isNaN(start) || Number.isNaN(endMs)) return 0;
  return Math.max(0, Math.round((endMs - start) / 1000));
}

/**
 * The hourly rate (cents) in force for a staff member on a Chicago day: the
 * latest rate whose effective_on is on or before that day. Null when the staff
 * member has no rate effective by then (that day contributes 0 gross).
 */
export function rateOnDay(rates: RateRow[], day: string): number | null {
  let best: RateRow | null = null;
  for (const r of rates) {
    if (r.effective_on <= day && (!best || r.effective_on > best.effective_on)) best = r;
  }
  return best ? best.hourly_rate_cents : null;
}

type StaffAccum = {
  staffId: string;
  workedSeconds: number;
  grossCents: number;
  byDay: Map<string, number>;
  anyRateMissing: boolean;
};

/**
 * Core computation, DB-free: bucket punches to (staff, Chicago day), apply the
 * rate effective on each day, sum per staff. Day gross is rounded to whole cents
 * per day, then summed (so the total never drifts by sub-cent rounding).
 */
export function computePayroll(
  punches: PunchRow[],
  ratesByStaff: Map<string, RateRow[]>,
  window: { from: string; to: string },
  nowMs: number,
): StaffAccum[] {
  const byStaff = new Map<string, StaffAccum>();
  for (const p of punches) {
    const day = chicagoDayOf(p.clock_in_at);
    if (!day || day < window.from || day > window.to) continue;
    const staffId = String(p.staff_id);
    const acc = byStaff.get(staffId) ?? { staffId, workedSeconds: 0, grossCents: 0, byDay: new Map(), anyRateMissing: false };
    acc.byDay.set(day, (acc.byDay.get(day) ?? 0) + punchWorkedSeconds(p, nowMs));
    byStaff.set(staffId, acc);
  }
  for (const acc of byStaff.values()) {
    const rates = ratesByStaff.get(acc.staffId) ?? [];
    for (const [day, secs] of acc.byDay) {
      acc.workedSeconds += secs;
      const rate = rateOnDay(rates, day);
      if (rate == null) { acc.anyRateMissing = true; continue; }
      acc.grossCents += Math.round((secs / 3600) * rate);
    }
  }
  return [...byStaff.values()].sort((a, b) => (a.staffId < b.staffId ? -1 : a.staffId > b.staffId ? 1 : 0));
}

function hours2(seconds: number): number {
  return Math.round((seconds / 3600) * 100) / 100;
}

// ===========================================================================
// Rates — get (read) + set (gated write).
// ===========================================================================

/** Rate history for one staff member, or every rate in scope. Finance read. */
export async function getRates(
  pool: SqlPool,
  input: { actor: Actor | null; staffId?: string },
): Promise<DispatchResult> {
  const actor = requireFinance(input.actor);
  const staffId = String(input.staffId || '').trim();
  if (staffId) assertUuid(staffId);

  const r = await pool.query(
    `select r.id, r.staff_id, r.hourly_rate_cents, to_char(r.effective_on, 'YYYY-MM-DD') as effective_on,
            r.note, s.name as staff_name, s.email as staff_email
       from staff_pay_rates r
       join staff_users s on s.id = r.staff_id
      where ($1::uuid is null or r.staff_id = $1::uuid) and ${staffInScope(actor, '$2', 'read')}
      order by s.name nulls last, r.staff_id, r.effective_on`,
    [staffId || null, visibleSchools(actor)],
  );
  const rates = r.rows.map(row => ({
    id: String(row.id),
    staffId: String(row.staff_id),
    staffName: row.staff_name ?? null,
    hourlyRateCents: Number(row.hourly_rate_cents),
    effectiveOn: String(row.effective_on),
    note: row.note ?? null,
  }));
  return { status: 200, body: { rates, readOnly: true, enabled: false } };
}

/** Set/replace a staff member's rate on an effective day. Finance; GATED. */
export async function setRate(
  pool: SqlPool,
  env: PayrollEnv,
  input: { actor: Actor | null; staffId?: unknown; hourlyRateCents?: unknown; effectiveOn?: unknown; note?: unknown },
): Promise<DispatchResult> {
  const actor = requireFinance(input.actor);
  assertCleanPayload({ staffId: input.staffId, hourlyRateCents: input.hourlyRateCents, effectiveOn: input.effectiveOn, note: input.note });

  const staffId = assertUuid(String(input.staffId || '').trim());
  const effectiveOn = assertDate(input.effectiveOn, 'effectiveOn');
  const rateCents = Number(input.hourlyRateCents);
  if (!Number.isInteger(rateCents) || rateCents < 0 || rateCents > MAX_RATE_CENTS) {
    throw new CrmError(400, 'bad_rate', 'hourlyRateCents must be a whole number of cents from 0 to 1,000,000.');
  }
  const note = input.note == null ? null : String(input.note).slice(0, 500);
  const preview = { staffId, hourlyRateCents: rateCents, effectiveOn, note, paid: false, charged: false };

  if (!payrollWriteEnabled(env)) return disabledResult({ preview, persisted: false });

  const found = await pool.query(
    `select s.id, s.email from staff_users s where s.id = $1 and ${staffInScope(actor, '$2', 'change')}`,
    [staffId, visibleSchools(actor)],
  );
  if (!found.rowCount) throw new CrmError(404, 'staff_not_found', 'No staff record for that id.');
  if (!isOwnerActor(actor) && String(found.rows[0].email || '').toLowerCase() === String(actor.email || '').toLowerCase()) {
    throw new CrmError(403, 'own_rate', 'An owner has to change your own pay rate.');
  }

  const ins = await pool.query(
    `insert into staff_pay_rates (staff_id, hourly_rate_cents, effective_on, note)
     values ($1, $2, $3, $4)
     on conflict (staff_id, effective_on)
       do update set hourly_rate_cents = excluded.hourly_rate_cents, note = excluded.note
     returning id, to_char(effective_on, 'YYYY-MM-DD') as effective_on`,
    [staffId, rateCents, effectiveOn, note],
  );
  return {
    status: 200,
    body: {
      id: String(ins.rows[0].id),
      staffId, hourlyRateCents: rateCents,
      effectiveOn: String(ins.rows[0].effective_on),
      note, persisted: true, paid: false, charged: false,
    },
  };
}

// ===========================================================================
// payrollForPeriod — timesheets → gross for each staff member. Finance read.
// ===========================================================================

type PeriodInput = {
  actor: Actor | null;
  from?: unknown;
  to?: unknown;
  locationId?: unknown;
  asOf?: string | Date;
  // DB-free injection (same pattern as the accounting export). When provided,
  // the DB is not queried for that data.
  punches?: PunchRow[];
  rates?: RateRow[];
  staffNames?: Map<string, string | null>;
};

type PeriodComputation = {
  from: string;
  to: string;
  locationId: string | null;
  schools: string[];
  lines: Array<{
    staffId: string;
    staffName: string | null;
    workedSeconds: number;
    workedHours: number;
    hourlyRateCents: number | null;
    grossCents: number;
    rateMissing: boolean;
  }>;
  totals: { staffCount: number; workedSeconds: number; workedHours: number; grossCents: number };
};

const OVERTIME_NOTE = {
  applied: false,
  rule: 'straight-time',
  note: 'Gross is worked hours × the rate effective on each day. No FLSA weekly-overtime multiplier is applied.',
} as const;

/**
 * Compute a period's payroll. Sums worked hours from staff_time_punches in the
 * window (optionally one location) and multiplies by each staff member's
 * effective-dated rate. Read-only: issues only SELECTs, writes nothing, pays
 * no one.
 */
export async function payrollForPeriod(pool: SqlPool, input: PeriodInput): Promise<PeriodComputation & {
  overtime: typeof OVERTIME_NOTE; readOnly: true; persisted: false; paid: false; charged: false; enabled: boolean;
}> {
  const actor = requireFinance(input.actor);
  const from = assertDate(input.from, 'from');
  const to = assertDate(input.to, 'to');
  if (to < from) throw new CrmError(400, 'bad_range', 'to must not be before from.');

  const requestedLoc = String(input.locationId || '').trim();
  let locFilter: string | null = null;
  let schools = visibleSchools(actor);
  if (requestedLoc) {
    if (!isLocationId(requestedLoc)) throw new CrmError(400, 'bad_location', 'Unknown school.');
    if (!canSeeLocation(actor, requestedLoc)) throw new CrmError(404, 'not_found', 'That school is outside your access.');
    locFilter = requestedLoc;
    schools = [requestedLoc];
  }
  if (schools.length === 0) {
    // A finance staffer with no school grants sees an empty, valid run.
    return {
      from, to, locationId: locFilter, schools: [],
      lines: [], totals: { staffCount: 0, workedSeconds: 0, workedHours: 0, grossCents: 0 },
      overtime: OVERTIME_NOTE, readOnly: true, persisted: false, paid: false, charged: false,
      enabled: false,
    };
  }

  const nowMs = nowMsOf(input.asOf);

  // --- Punches in the window (one generous SQL fetch; JS buckets by Chicago day).
  let punches: PunchRow[];
  if (input.punches) {
    punches = input.punches.filter(p => (locFilter ? p.location_id === locFilter : schools.includes(p.location_id)));
  } else {
    const r = await pool.query(
      `select staff_id, location_id, clock_in_at, clock_out_at
         from staff_time_punches
        where location_id = any($1::text[])
          and clock_in_at >= ($2::date - interval '1 day')
          and clock_in_at <  ($3::date + interval '2 days')
        order by clock_in_at`,
      [schools, from, to],
    );
    punches = r.rows as PunchRow[];
  }

  const staffIds = [...new Set(punches.map(p => String(p.staff_id)))];

  // --- Rates for every staff member who worked.
  const ratesByStaff = new Map<string, RateRow[]>();
  const pushRate = (row: RateRow) => {
    const key = String(row.staff_id);
    const list = ratesByStaff.get(key) ?? [];
    list.push({ staff_id: key, hourly_rate_cents: Number(row.hourly_rate_cents), effective_on: String(row.effective_on) });
    ratesByStaff.set(key, list);
  };
  if (input.rates) {
    for (const row of input.rates) if (staffIds.includes(String(row.staff_id))) pushRate(row);
  } else if (staffIds.length) {
    const r = await pool.query(
      `select staff_id, hourly_rate_cents, to_char(effective_on, 'YYYY-MM-DD') as effective_on
         from staff_pay_rates where staff_id = any($1::uuid[]) order by effective_on`,
      [staffIds],
    );
    for (const row of r.rows) pushRate(row as RateRow);
  }

  // --- Display names.
  const names = input.staffNames ?? new Map<string, string | null>();
  if (!input.staffNames && staffIds.length) {
    const r = await pool.query(`select id, name from staff_users where id = any($1::uuid[])`, [staffIds]);
    for (const row of r.rows) names.set(String(row.id), row.name ?? null);
  }

  const accum = computePayroll(punches, ratesByStaff, { from, to }, nowMs);
  const lines = accum.map(a => {
    const rates = ratesByStaff.get(a.staffId) ?? [];
    return {
      staffId: a.staffId,
      staffName: names.get(a.staffId) ?? null,
      workedSeconds: a.workedSeconds,
      workedHours: hours2(a.workedSeconds),
      // The rate effective on the period's last day — the current rate for display.
      hourlyRateCents: rateOnDay(rates, to),
      grossCents: a.grossCents,
      rateMissing: a.anyRateMissing,
    };
  });
  const totals = {
    staffCount: lines.length,
    workedSeconds: lines.reduce((s, l) => s + l.workedSeconds, 0),
    workedHours: hours2(lines.reduce((s, l) => s + l.workedSeconds, 0)),
    grossCents: lines.reduce((s, l) => s + l.grossCents, 0),
  };

  return {
    from, to, locationId: locFilter, schools,
    lines, totals,
    overtime: OVERTIME_NOTE, readOnly: true, persisted: false, paid: false, charged: false,
    enabled: false,
  };
}

// ===========================================================================
// exportPayrollCsv — the computed run as a CSV download. Finance read.
// ===========================================================================

function dollars(cents: number | null): string {
  if (cents == null) return '';
  return (cents / 100).toFixed(2);
}

export async function exportPayrollCsv(pool: SqlPool, input: PeriodInput): Promise<DispatchResult> {
  const run = await payrollForPeriod(pool, input);
  const columns = ['Staff', 'Staff ID', 'Worked Hours', 'Hourly Rate', 'Gross Pay', 'Rate On File'];
  const rows: Array<Array<string | number>> = run.lines.map(l => [
    l.staffName ?? '',
    l.staffId,
    l.workedHours.toFixed(2),
    dollars(l.hourlyRateCents),
    dollars(l.grossCents),
    l.rateMissing ? 'missing' : 'yes',
  ]);
  // A TOTAL line that balances: sum of the gross column.
  rows.push(['TOTAL', '', run.totals.workedHours.toFixed(2), '', dollars(run.totals.grossCents), '']);
  const text = toCsv(columns, rows);
  return {
    status: 200,
    body: { filename: `payroll-${run.from}-to-${run.to}.csv`, paid: false, charged: false, readOnly: true },
    text,
    contentType: 'text/csv; charset=utf-8',
  };
}

// ===========================================================================
// persistRun — snapshot a computed run into payroll_runs. Finance; GATED.
// ===========================================================================

export async function persistRun(
  pool: SqlPool,
  env: PayrollEnv,
  input: PeriodInput,
): Promise<DispatchResult> {
  const actor = requireFinance(input.actor);
  const run = await payrollForPeriod(pool, input);

  if (!payrollWriteEnabled(env)) {
    return disabledResult({ preview: run, persisted: false });
  }

  // Resolve the computing staffer's id (tolerant — the run still persists if the
  // session has no staff_users row).
  const email = String(actor.email || '').trim().toLowerCase();
  let computedBy: string | null = null;
  if (email) {
    const s = await pool.query(`select id from staff_users where lower(email) = $1`, [email]);
    computedBy = s.rowCount ? String(s.rows[0].id) : null;
  }

  const ins = await pool.query(
    `insert into payroll_runs (period_start, period_end, location_id, computed_by, gross_cents, total_seconds, staff_count, lines)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
     returning id`,
    [run.from, run.to, run.locationId, computedBy, run.totals.grossCents, run.totals.workedSeconds, run.totals.staffCount, JSON.stringify(run.lines)],
  );
  return {
    status: 201,
    body: { id: String(ins.rows[0].id), ...run, persisted: true, paid: false, charged: false },
  };
}

// ===========================================================================
// Route — /v1/payroll/*.
// ===========================================================================

export function isPayrollPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'payroll') return false;
  if (parts.length !== 3) return false;
  const tail = parts[2];
  if (tail === 'rates') return method === 'GET' || method === 'PUT';
  if (tail === 'run') return method === 'GET' || method === 'POST';
  if (tail === 'run.csv') return method === 'GET';
  return false;
}

export async function handlePayroll(ctx: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: PayrollEnv;
}): Promise<DispatchResult> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const { method, parts, search, actor, body, pool, env } = ctx;
  const tail = parts[2];

  if (tail === 'rates') {
    if (method === 'GET') return getRates(pool, { actor, staffId: search.get('staffId') || search.get('staff_id') || undefined });
    return setRate(pool, env, {
      actor,
      staffId: body.staffId ?? body.staff_id,
      hourlyRateCents: body.hourlyRateCents ?? body.hourly_rate_cents,
      effectiveOn: body.effectiveOn ?? body.effective_on,
      note: body.note,
    });
  }

  const periodInput: PeriodInput = {
    actor,
    from: search.get('from') || undefined,
    to: search.get('to') || undefined,
    locationId: search.get('location') || search.get('locationId') || undefined,
  };

  if (tail === 'run.csv') return exportPayrollCsv(pool, periodInput);
  if (tail === 'run') {
    if (method === 'POST') return persistRun(pool, env, periodInput);
    const run = await payrollForPeriod(pool, periodInput);
    return { status: 200, body: run };
  }
  throw new CrmError(404, 'not_found', 'Not found.');
}
