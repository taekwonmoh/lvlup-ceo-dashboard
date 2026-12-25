/**
 * CRM time clock (timeclock).
 *
 * The CRM's OWN staff time clock — the real backend for the staff-desk clock UI
 * and the Home quick-punch. A staff member clocks IN (opens a punch at a
 * location) and later clocks OUT (closes it). From the punch rows the API
 * derives:
 *   - status   : clocked in since when / clocked out, today's & this-week's
 *                worked seconds, and today's punch list (the actor's own only).
 *   - timesheet: punches aggregated to hours by day for one staff member or one
 *                location over a date range (the Timesheets / Payroll view).
 *
 * This is SEPARATE from the dashboard's Firebase `ceo/timeclock` system. That
 * system is untouched; nothing here reads it, writes it, or depends on it.
 *
 * READS (status, timesheet) are always available. The WRITE endpoints (clock-in,
 * clock-out, and the admin/ops punch correction) are gated OFF behind
 * TIMECLOCK_ENABLED (default '0'): with the flag off they return a disabled
 * response and write NOTHING.
 *
 * Scope: a staff member clocks THEMSELVES in/out and reads only their own status
 * and timesheet. Admin/ops (owner / ops platform roles) may read a timesheet for
 * any staff member or location and may correct a punch.
 *
 * A punch is a worked-time RECORD. NOTHING here charges a card, calls a gateway,
 * or touches billing — there is no money column anywhere in this feature.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { platformRoleOf } from './scope.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { isOwnerActor } from './staff-access.ts';
import { findCardPayload } from './card-guard.ts';
import { CrmError } from './errors.ts';
import { assertUuid, type SqlPool } from './query.ts';

// ===========================================================================
// Flag — WRITES gated OFF by default. READS need no flag.
// ===========================================================================

export type TimeclockEnv = { TIMECLOCK_ENABLED?: string };

/** The write flag is on only for the exact string '1'. Any other value stays off. */
export function timeclockWriteEnabled(env: TimeclockEnv | undefined): boolean {
  return env?.TIMECLOCK_ENABLED === '1';
}

type DispatchResult = { status: number; body: unknown };

/** When writes are gated off, a punch endpoint returns this 503 and touches nothing. */
function disabledResult(): DispatchResult {
  return { status: 503, body: { error: { code: 'timeclock_disabled', message: 'Time clock punches are not enabled.' } } };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ===========================================================================
// Guards + scope.
// ===========================================================================

function requireStaff(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  return actor;
}

/** Owner / ops may read across staff + locations and may correct a punch. */
export function canManageTimeclock(actor: Actor): boolean {
  const role = platformRoleOf(actor);
  return role === 'owner' || role === 'ops';
}

/** Reject a card or phone field anywhere in a write body — a clock never collects either. */
function assertCleanPayload(body: Record<string, unknown>): void {
  if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
  for (const key of Object.keys(body || {})) {
    if (/phone|sms|^tel$/i.test(key)) {
      throw new CrmError(400, 'phone_not_accepted', 'This endpoint does not collect phone numbers.');
    }
  }
}

/**
 * The actor's own staff id, by email (same lookup comms-routes uses). Returns
 * null when the account has no staff_users row. Writes require one (they throw);
 * status tolerates null and returns an empty, clocked-out view.
 */
async function resolveStaffId(pool: SqlPool, actor: Actor): Promise<string | null> {
  const email = String(actor.email || '').trim().toLowerCase();
  if (!email) return null;
  const r = await pool.query(`select id from staff_users where lower(email) = $1`, [email]);
  return r.rowCount ? String(r.rows[0].id) : null;
}

async function requireOwnStaffId(pool: SqlPool, actor: Actor): Promise<string> {
  const id = await resolveStaffId(pool, actor);
  if (!id) throw new CrmError(404, 'staff_not_found', 'No staff record for this account.');
  return id;
}

function assertDate(value: unknown, field: string): string {
  const text = String(value ?? '').trim();
  if (!DATE_RE.test(text)) throw new CrmError(400, 'bad_date', `${field} must be a YYYY-MM-DD date.`);
  return text;
}

function assertTimestamp(value: unknown, field: string): string {
  const text = String(value ?? '').trim();
  const ms = Date.parse(text);
  if (!text || Number.isNaN(ms)) throw new CrmError(400, 'bad_timestamp', `${field} must be an ISO timestamp.`);
  return new Date(ms).toISOString();
}

// ===========================================================================
// Date math — all bucketing by America/Chicago calendar day (pure, testable).
// ===========================================================================

const CHICAGO_DAY = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
});

/** The Chicago calendar day (YYYY-MM-DD) an instant falls on. */
export function chicagoDayOf(value: string | Date | null): string | null {
  if (value == null) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  if (Number.isNaN(ms)) return null;
  return CHICAGO_DAY.format(new Date(ms));
}

/** The Monday that begins the week containing `day` (YYYY-MM-DD), as a day string. */
export function weekStartOf(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun..6=Sat
  const backToMonday = (dow + 6) % 7;
  const monday = new Date(Date.UTC(y, m - 1, d - backToMonday));
  return monday.toISOString().slice(0, 10);
}

/** Add `n` whole days to a YYYY-MM-DD string. */
function addDays(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

type PunchRow = {
  id: string;
  staff_id?: string;
  location_id: string;
  clock_in_at: string | Date;
  clock_out_at: string | Date | null;
  location_verified: boolean | null;
};

function iso(value: string | Date | null): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : new Date(Date.parse(String(value))).toISOString();
}

/** Worked seconds for a punch: open punches run to `nowMs`; never negative. */
function workedSeconds(row: PunchRow, nowMs: number): number {
  const start = row.clock_in_at instanceof Date ? row.clock_in_at.getTime() : Date.parse(String(row.clock_in_at));
  const endMs = row.clock_out_at == null
    ? nowMs
    : (row.clock_out_at instanceof Date ? row.clock_out_at.getTime() : Date.parse(String(row.clock_out_at)));
  if (Number.isNaN(start) || Number.isNaN(endMs)) return 0;
  return Math.max(0, Math.round((endMs - start) / 1000));
}

function punchView(row: PunchRow, nowMs: number) {
  return {
    id: String(row.id),
    locationId: String(row.location_id),
    clockInAt: iso(row.clock_in_at),
    clockOutAt: iso(row.clock_out_at),
    open: row.clock_out_at == null,
    locationVerified: !!row.location_verified,
    workedSeconds: workedSeconds(row, nowMs),
  };
}

// ===========================================================================
// clockIn — open the actor's own punch at a location. GATED.
// ===========================================================================

export async function clockIn(
  pool: SqlPool,
  env: TimeclockEnv,
  input: { actor: Actor | null; locationId?: unknown; locationVerified?: unknown; source?: unknown },
): Promise<DispatchResult> {
  const actor = requireStaff(input.actor);
  assertCleanPayload({ locationId: input.locationId, locationVerified: input.locationVerified, source: input.source });
  if (!timeclockWriteEnabled(env)) return disabledResult();

  const locationId = String(input.locationId ?? '').trim();
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (!canSeeLocation(actor, locationId)) throw new CrmError(403, 'forbidden', 'Not your school.');

  const staffId = await requireOwnStaffId(pool, actor);
  const locationVerified = input.locationVerified === true || input.locationVerified === 'true';
  const source = String(input.source ?? 'crm').trim().slice(0, 40) || 'crm';

  // Refuse a second clock-in while one is still open (also enforced by the DB's
  // partial unique index).
  const open = await pool.query(
    `select id, location_id, clock_in_at from staff_time_punches where staff_id = $1 and clock_out_at is null order by clock_in_at desc limit 1`,
    [staffId],
  );
  if (open.rowCount) {
    const row = open.rows[0];
    throw new CrmError(409, 'already_clocked_in', 'You are already clocked in. Clock out first.', {
      punchId: String(row.id), locationId: String(row.location_id), clockInAt: iso(row.clock_in_at),
    });
  }

  const ins = await pool.query(
    `insert into staff_time_punches (staff_id, location_id, source, location_verified)
     values ($1, $2, $3, $4)
     returning id, clock_in_at`,
    [staffId, locationId, source, locationVerified],
  );
  const row = ins.rows[0];
  return {
    status: 201,
    body: {
      punchId: String(row.id), staffId, locationId, source,
      clockInAt: iso(row.clock_in_at), locationVerified, open: true, charged: false,
    },
  };
}

// ===========================================================================
// clockOut — close the actor's own open punch. GATED.
// ===========================================================================

export async function clockOut(
  pool: SqlPool,
  env: TimeclockEnv,
  input: { actor: Actor | null },
): Promise<DispatchResult> {
  const actor = requireStaff(input.actor);
  if (!timeclockWriteEnabled(env)) return disabledResult();

  const staffId = await requireOwnStaffId(pool, actor);
  const open = await pool.query(
    `select id, location_id, clock_in_at from staff_time_punches where staff_id = $1 and clock_out_at is null order by clock_in_at desc limit 1`,
    [staffId],
  );
  if (!open.rowCount) throw new CrmError(409, 'not_clocked_in', 'You are not clocked in.');

  const punchId = String(open.rows[0].id);
  const upd = await pool.query(
    `update staff_time_punches set clock_out_at = now() where id = $1 and clock_out_at is null returning clock_in_at, clock_out_at`,
    [punchId],
  );
  // A concurrent clock-out already closed it — treat the already-closed row as done.
  const row = upd.rowCount ? upd.rows[0] : open.rows[0];
  const nowMs = Date.now();
  return {
    status: 200,
    body: {
      punchId, staffId,
      clockInAt: iso(row.clock_in_at),
      clockOutAt: iso((row as PunchRow).clock_out_at) ?? new Date(nowMs).toISOString(),
      open: false,
      workedSeconds: workedSeconds({ ...(row as PunchRow), id: punchId, location_id: String(open.rows[0].location_id), location_verified: false }, nowMs),
      charged: false,
    },
  };
}

// ===========================================================================
// status — the actor's own clock state + today's / this-week's totals. READ.
// ===========================================================================

export async function status(
  pool: SqlPool,
  input: { actor: Actor | null; asOf?: string | Date },
): Promise<DispatchResult> {
  const actor = requireStaff(input.actor);
  const nowMs = input.asOf ? (input.asOf instanceof Date ? input.asOf.getTime() : Date.parse(String(input.asOf))) : Date.now();
  const asOfIso = new Date(nowMs).toISOString();
  const today = chicagoDayOf(asOfIso)!;
  const weekStart = weekStartOf(today);

  const staffId = await resolveStaffId(pool, actor);
  if (!staffId) {
    return {
      status: 200,
      body: {
        staffId: null, clockedIn: false, since: null, locationId: null,
        todayWorkedSeconds: 0, weekWorkedSeconds: 0, today, weekStart, todayPunches: [], asOf: asOfIso,
      },
    };
  }

  // The current open punch (no lower bound — it may have started before the window).
  const openQ = await pool.query(
    `select id, location_id, clock_in_at, clock_out_at, location_verified
     from staff_time_punches where staff_id = $1 and clock_out_at is null
     order by clock_in_at desc limit 1`,
    [staffId],
  );
  const openRow = openQ.rowCount ? (openQ.rows[0] as PunchRow) : null;

  // Recent punches — a window wide enough to cover this week (+ a day's margin).
  const windowStart = addDays(weekStart, -1);
  const recentQ = await pool.query(
    `select id, location_id, clock_in_at, clock_out_at, location_verified
     from staff_time_punches where staff_id = $1 and clock_in_at >= $2::date
     order by clock_in_at`,
    [staffId, windowStart],
  );
  const recent = recentQ.rows as PunchRow[];

  let todayWorkedSeconds = 0;
  let weekWorkedSeconds = 0;
  const todayPunches: ReturnType<typeof punchView>[] = [];
  for (const row of recent) {
    const day = chicagoDayOf(row.clock_in_at);
    if (!day) continue;
    const secs = workedSeconds(row, nowMs);
    if (day === today) {
      todayWorkedSeconds += secs;
      todayPunches.push(punchView(row, nowMs));
    }
    if (day >= weekStart && day <= today) weekWorkedSeconds += secs;
  }

  return {
    status: 200,
    body: {
      staffId,
      clockedIn: !!openRow,
      since: openRow ? iso(openRow.clock_in_at) : null,
      locationId: openRow ? String(openRow.location_id) : null,
      todayWorkedSeconds,
      weekWorkedSeconds,
      today,
      weekStart,
      todayPunches,
      asOf: asOfIso,
    },
  };
}

// ===========================================================================
// timesheet — hours by day for one staff member or one location. READ, scoped.
// ===========================================================================

export async function timesheet(
  pool: SqlPool,
  input: { actor: Actor | null; staffId?: string; locationId?: string; from?: unknown; to?: unknown; asOf?: string | Date },
): Promise<DispatchResult> {
  const actor = requireStaff(input.actor);
  const from = assertDate(input.from, 'from');
  const to = assertDate(input.to, 'to');
  if (to < from) throw new CrmError(400, 'bad_range', 'to must not be before from.');

  const requestedStaff = String(input.staffId || '').trim();
  const requestedLoc = String(input.locationId || '').trim();
  if (requestedStaff) assertUuid(requestedStaff);
  if (requestedLoc && !isLocationId(requestedLoc)) throw new CrmError(400, 'bad_location', 'Unknown school.');

  const ownStaffId = await resolveStaffId(pool, actor);
  const manager = canManageTimeclock(actor);

  // Decide the scope. A manager may query any staff member or any location. A
  // plain staff member may read only their OWN punches.
  let staffFilter: string | null = null;
  let locFilter: string | null = null;
  let schools: string[] | null = null;
  if (requestedLoc) {
    if (!manager) throw new CrmError(403, 'forbidden', 'Timesheets by location are admin/ops only.');
    if (!canSeeLocation(actor, requestedLoc)) throw new CrmError(404, 'not_found', 'That school is outside your access.');
    locFilter = requestedLoc;
    if (requestedStaff) staffFilter = requestedStaff;
  } else if (requestedStaff) {
    if (!manager && requestedStaff !== ownStaffId) {
      throw new CrmError(403, 'forbidden', 'You can only read your own timesheet.');
    }
    staffFilter = requestedStaff;
    // Somebody else's hours, only at the schools this login can see.
    if (requestedStaff !== ownStaffId && !isOwnerActor(actor)) schools = LOCATION_IDS.filter(id => canSeeLocation(actor, id));
  } else {
    // No target → the actor's own timesheet.
    if (!ownStaffId) throw new CrmError(404, 'staff_not_found', 'No staff record for this account.');
    staffFilter = ownStaffId;
  }

  const nowMs = input.asOf ? (input.asOf instanceof Date ? input.asOf.getTime() : Date.parse(String(input.asOf))) : Date.now();

  // Fetch a window generous enough to absorb the Chicago/UTC offset at the
  // edges, then bucket precisely by Chicago day in JS.
  const r = await pool.query(
    `select id, staff_id, location_id, clock_in_at, clock_out_at, location_verified
     from staff_time_punches
     where ($1::uuid is null or staff_id = $1::uuid)
       and ($2::text is null or location_id = $2::text)
       and ($5::text[] is null or location_id = any($5::text[]))
       and clock_in_at >= ($3::date - interval '1 day')
       and clock_in_at <  ($4::date + interval '2 days')
     order by clock_in_at`,
    [staffFilter, locFilter, from, to, schools],
  );
  const rows = r.rows as PunchRow[];

  const byDay = new Map<string, { workedSeconds: number; punchCount: number }>();
  for (const row of rows) {
    const day = chicagoDayOf(row.clock_in_at);
    if (!day || day < from || day > to) continue;
    const bucket = byDay.get(day) ?? { workedSeconds: 0, punchCount: 0 };
    bucket.workedSeconds += workedSeconds(row, nowMs);
    bucket.punchCount += 1;
    byDay.set(day, bucket);
  }

  const days = [...byDay.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([date, b]) => ({
      date,
      workedSeconds: b.workedSeconds,
      workedHours: Math.round((b.workedSeconds / 3600) * 100) / 100,
      punchCount: b.punchCount,
    }));
  const totalSeconds = days.reduce((sum, d) => sum + d.workedSeconds, 0);

  return {
    status: 200,
    body: {
      from, to,
      staffId: staffFilter,
      locationId: locFilter,
      days,
      totalSeconds,
      totalHours: Math.round((totalSeconds / 3600) * 100) / 100,
      readOnly: true,
    },
  };
}

// ===========================================================================
// correctPunch — admin/ops payroll correction of a punch's times. GATED.
// ===========================================================================

export async function correctPunch(
  pool: SqlPool,
  env: TimeclockEnv,
  input: { actor: Actor | null; punchId?: string; clockInAt?: unknown; clockOutAt?: unknown },
): Promise<DispatchResult> {
  const actor = requireStaff(input.actor);
  assertCleanPayload({ punchId: input.punchId, clockInAt: input.clockInAt, clockOutAt: input.clockOutAt });
  if (!canManageTimeclock(actor)) throw new CrmError(403, 'forbidden', 'Correcting a punch is admin/ops only.');
  if (!timeclockWriteEnabled(env)) return disabledResult();

  const punchId = assertUuid(String(input.punchId || '').trim());
  const hasIn = input.clockInAt != null && String(input.clockInAt).trim() !== '';
  const hasOut = input.clockOutAt != null && String(input.clockOutAt).trim() !== '';
  if (!hasIn && !hasOut) throw new CrmError(400, 'nothing_to_correct', 'Provide clockInAt and/or clockOutAt.');

  const newIn = hasIn ? assertTimestamp(input.clockInAt, 'clockInAt') : null;
  const newOut = hasOut ? assertTimestamp(input.clockOutAt, 'clockOutAt') : null;

  const existing = await pool.query(
    `select id, staff_id, location_id, clock_in_at, clock_out_at, location_verified from staff_time_punches where id = $1`,
    [punchId],
  );
  if (!existing.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const row = existing.rows[0] as PunchRow;

  const effectiveIn = newIn ?? iso(row.clock_in_at)!;
  const effectiveOut = newOut ?? iso(row.clock_out_at);
  if (effectiveOut && Date.parse(effectiveOut) < Date.parse(effectiveIn)) {
    throw new CrmError(400, 'bad_range', 'clockOutAt must not be before clockInAt.');
  }

  const upd = await pool.query(
    `update staff_time_punches
     set clock_in_at = coalesce($2::timestamptz, clock_in_at),
         clock_out_at = case when $3::boolean then $4::timestamptz else clock_out_at end
     where id = $1
     returning id, staff_id, location_id, clock_in_at, clock_out_at, location_verified`,
    [punchId, newIn, hasOut, newOut],
  );
  const saved = upd.rows[0] as PunchRow;
  return {
    status: 200,
    body: {
      punchId: String(saved.id),
      staffId: String(saved.staff_id),
      locationId: String(saved.location_id),
      clockInAt: iso(saved.clock_in_at),
      clockOutAt: iso(saved.clock_out_at),
      open: saved.clock_out_at == null,
      charged: false,
    },
  };
}

// ===========================================================================
// Route — /v1/timeclock/*.
// ===========================================================================

export function isTimeclockPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'timeclock') return false;
  if (parts.length === 3) {
    if (method === 'POST') return parts[2] === 'clock-in' || parts[2] === 'clock-out';
    if (method === 'GET') return parts[2] === 'status' || parts[2] === 'timesheet';
    return false;
  }
  // POST /v1/timeclock/punches/:id/correct
  if (parts.length === 5) return method === 'POST' && parts[2] === 'punches' && parts[4] === 'correct';
  return false;
}

export async function handleTimeclock(ctx: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: TimeclockEnv;
}): Promise<DispatchResult> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const { method, parts, search, actor, body, pool, env } = ctx;

  if (parts.length === 5 && parts[2] === 'punches' && parts[4] === 'correct') {
    return correctPunch(pool, env, {
      actor,
      punchId: parts[3],
      clockInAt: body.clockInAt ?? body.clock_in_at,
      clockOutAt: body.clockOutAt ?? body.clock_out_at,
    });
  }

  const action = parts[2];
  if (method === 'POST' && action === 'clock-in') {
    return clockIn(pool, env, {
      actor,
      locationId: body.locationId ?? body.location_id,
      locationVerified: body.locationVerified ?? body.location_verified,
      source: body.source,
    });
  }
  if (method === 'POST' && action === 'clock-out') {
    return clockOut(pool, env, { actor });
  }
  if (method === 'GET' && action === 'status') {
    return status(pool, { actor });
  }
  if (method === 'GET' && action === 'timesheet') {
    return timesheet(pool, {
      actor,
      staffId: search.get('staffId') || search.get('staff_id') || undefined,
      locationId: search.get('locationId') || search.get('location') || undefined,
      from: search.get('from') || undefined,
      to: search.get('to') || undefined,
    });
  }
  throw new CrmError(404, 'not_found', 'Not found.');
}
