/**
 * Belt-testing event management. Create a testing event, build a roster of who's testing,
 * mark each student's next rank / score / paid / promoted, and pull a belt-order report.
 *
 *   GET    /v1/testing-events                         — list (school-scoped)
 *   POST   /v1/testing-events                         — create; GATED
 *   GET    /v1/testing-events/:id                     — event + roster
 *   POST   /v1/testing-events/:id/registrations       — add a student; GATED
 *   PATCH  /v1/testing-events/:id/registrations/:rid  — score / paid / nominate / promote; GATED
 *   GET    /v1/testing-events/:id/belt-order          — belt-order counts by next rank
 *
 * Staff/admin, school-scoped. Writes gated by BELT_TESTING_ENABLED (default '0') — off ⇒
 * { disabled }, nothing persists. Reads work ungated. NOTHING here charges: price_cents is
 * a planning figure, paid is a manual checkbox, and promotion is recorded only (the actual
 * rank advance still goes through the rank-event engine). A student is promoted at most
 * once per event. Response is charged:false.
 */
import { CrmError } from './errors.ts';
import { rethrowDb, assertUuid, type Sql } from './query.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { platformRoleOf } from './scope.ts';
import { testingRegistrationGate } from './eligibility.ts';

/**
 * Count a member's classes since their last promotion (member_rank_events), across
 * both attendance (roster + imported history, status 'present') and door check-ins,
 * de-duplicated by (date, session) so a class recorded in both sources counts once.
 * No promotion on file ⇒ lifetime. This is the input to the testing class gate.
 */
async function classesSinceLastPromotion(pool: Sql, memberId: string): Promise<number> {
  const since = (await pool.query(`select max(awarded_on)::text as d from member_rank_events where member_id = $1`, [memberId])).rows[0];
  const sinceDay = since && since.d ? String(since.d) : '1900-01-01';
  const row = (await pool.query(
    `select count(*)::int as n from (
       select distinct attended_on as d, session_id as s
         from attendance where member_id = $1 and status = 'present' and attended_on >= $2::date
       union
       select distinct checkin_on as d, class_session_id as s
         from checkins where member_id = $1 and checkin_on >= $2::date
     ) x`,
    [memberId, sinceDay],
  )).rows[0];
  return Number(row?.n) || 0;
}

/** Admin or a school lead / owner may override the testing class minimum. */
function canOverrideTestingGate(actor: Actor): boolean {
  if (actor.role === 'admin') return true;
  const pr = platformRoleOf(actor);
  return pr === 'owner' || pr === 'school_lead';
}

export type BeltTestingEnv = { BELT_TESTING_ENABLED?: string };

export function beltTestingEnabled(env: BeltTestingEnv | undefined): boolean {
  return env?.BELT_TESTING_ENABLED === '1';
}

export function isTestingEventsPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'testing-events') return false;
  if (parts.length === 2) return method === 'GET' || method === 'POST';
  if (parts.length === 3) return method === 'GET';
  if (parts.length === 4 && parts[3] === 'registrations') return method === 'POST';
  if (parts.length === 4 && parts[3] === 'belt-order') return method === 'GET';
  if (parts.length === 5 && parts[3] === 'registrations') return method === 'PATCH';
  return false;
}

export type Registration = { nextRank: string | null; status: string };

/** Belt-order counts: how many students are testing INTO each next rank (registered only).
 *  Pure — no DB. */
export function beltOrderReport(regs: Registration[]): Array<{ nextRank: string; count: number }> {
  const by = new Map<string, number>();
  for (const r of regs) {
    if (r.status !== 'registered') continue;
    const rank = (r.nextRank || 'Unassigned').trim() || 'Unassigned';
    by.set(rank, (by.get(rank) || 0) + 1);
  }
  return Array.from(by.entries()).map(([nextRank, count]) => ({ nextRank, count })).sort((a, b) => b.count - a.count || a.nextRank.localeCompare(b.nextRank));
}

function clean(v: unknown, max: number): string { return String(v == null ? '' : v).trim().slice(0, max); }
function cleanDay(v: unknown): string {
  const s = clean(v, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(new Date(s + 'T00:00:00Z').getTime())) throw new CrmError(400, 'bad_date', 'A test date must be yyyy-mm-dd.');
  return s;
}

type EventRow = { id: string; name: string; held_on: string; location_id: string; price_cents: number; status: string };

async function loadEvent(pool: Sql, id: string): Promise<EventRow | null> {
  try {
    return ((await pool.query(`select id, name, held_on, location_id, price_cents, status from testing_events where id = $1`, [id])).rows[0] as EventRow) || null;
  } catch (err) { rethrowDb(err); return null; }
}
async function requireEventInScope(pool: Sql, actor: Actor, id: string): Promise<EventRow> {
  const ev = await loadEvent(pool, id);
  if (!ev) throw new CrmError(404, 'not_found', 'No such testing event.');
  if (!canSeeLocation(actor, ev.location_id)) throw new CrmError(404, 'not_found', 'Not found.');
  return ev;
}

function publicEvent(e: EventRow) {
  return { id: e.id, name: e.name, testOn: e.held_on, locationId: e.location_id, priceCents: Number(e.price_cents) || 0, status: e.status };
}

async function loadRoster(pool: Sql, eventId: string): Promise<Array<Record<string, unknown>>> {
  try {
    return (await pool.query(
      `select r.id, r.member_id, r.next_rank, r.score, r.paid, r.nominated, r.promoted, r.status,
              r.classes_at_registration, r.under_min_override,
              m.first_name, m.last_name
         from testing_registrations r join members m on m.id = r.member_id
        where r.testing_event_id = $1 order by m.last_name, m.first_name`,
      [eventId],
    )).rows;
  } catch (err) { rethrowDb(err); return []; }
}

function publicReg(r: Record<string, unknown>) {
  return {
    id: String(r.id), memberId: String(r.member_id),
    name: `${r.first_name || ''} ${r.last_name || ''}`.trim(),
    nextRank: r.next_rank == null ? null : String(r.next_rank),
    score: r.score == null ? null : Number(r.score),
    paid: r.paid === true, nominated: r.nominated === true, promoted: r.promoted === true,
    status: String(r.status),
    classesAtRegistration: r.classes_at_registration == null ? null : Number(r.classes_at_registration),
    underMinOverride: r.under_min_override === true,
  };
}

export async function handleTestingEvents(input: {
  method: string; parts: string[]; search?: URLSearchParams;
  actor: Actor | null; body: Record<string, unknown>; pool: Sql; env: BeltTestingEnv;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const enabled = beltTestingEnabled(input.env);
  const { method, parts, pool, actor } = input;
  const disabled = { enabled: false as const, persisted: false as const, disabled: true as const, charged: false as const };

  // GET /v1/testing-events — list in scope
  if (method === 'GET' && parts.length === 2) {
    const isAdmin = actor.role === 'admin';
    const scope = isAdmin ? null : actor.locationIds.slice();
    const school = clean(input.search?.get('school'), 40);
    if (school && !canSeeLocation(actor, school)) throw new CrmError(404, 'not_found', 'Not found.');
    const where: string[] = []; const params: unknown[] = [];
    if (scope) { if (!scope.length) return { status: 200, body: { events: [], charged: false as const } }; params.push(scope); where.push(`location_id = any($${params.length})`); }
    if (school) { params.push(school); where.push(`location_id = $${params.length}`); }
    let rows: EventRow[] = [];
    try { rows = (await pool.query(`select id, name, held_on, location_id, price_cents, status from testing_events ${where.length ? 'where ' + where.join(' and ') : ''} order by held_on desc limit 200`, params)).rows as EventRow[]; } catch (err) { rethrowDb(err); }
    return { status: 200, body: { events: rows.map(publicEvent), enabled, charged: false as const } };
  }

  // POST /v1/testing-events — create
  if (method === 'POST' && parts.length === 2) {
    const name = clean(input.body.name, 120);
    if (!name) throw new CrmError(400, 'no_name', 'Give the testing event a name.');
    const testOn = cleanDay(input.body.testOn ?? input.body.held_on ?? input.body.date);
    const locationId = clean(input.body.locationId ?? input.body.location, 40);
    if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Pick a valid school.');
    if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
    const priceCents = Math.max(0, Math.min(1000000, Math.round(Number(input.body.priceCents) || 0)));
    if (!enabled) return { status: 200, body: disabled };
    let ev: EventRow | null = null;
    try { ev = (await pool.query(`insert into testing_events (name, held_on, location_id, price_cents, created_by) values ($1,$2::date,$3,$4,$5) returning id, name, held_on, location_id, price_cents, status`, [name, testOn, locationId, priceCents, actor.email || null])).rows[0] as EventRow; } catch (err) { rethrowDb(err); }
    return { status: 201, body: { event: ev ? publicEvent(ev) : null, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  // GET /v1/testing-events/:id — event + roster
  if (method === 'GET' && parts.length === 3) {
    const ev = await requireEventInScope(pool, actor, assertUuid(parts[2]));
    const roster = (await loadRoster(pool, ev.id)).map(publicReg);
    return { status: 200, body: { event: publicEvent(ev), roster, enabled, charged: false as const } };
  }

  // GET /v1/testing-events/:id/belt-order
  if (method === 'GET' && parts.length === 4 && parts[3] === 'belt-order') {
    const ev = await requireEventInScope(pool, actor, assertUuid(parts[2]));
    const roster = (await loadRoster(pool, ev.id)).map(publicReg);
    return { status: 200, body: { beltOrder: beltOrderReport(roster.map(r => ({ nextRank: r.nextRank, status: r.status }))), total: roster.filter(r => r.status === 'registered').length, charged: false as const } };
  }

  // POST /v1/testing-events/:id/registrations — add a student
  if (method === 'POST' && parts.length === 4 && parts[3] === 'registrations') {
    const ev = await requireEventInScope(pool, actor, assertUuid(parts[2]));
    const memberId = assertUuid(clean(input.body.memberId, 64));
    const member = (await pool.query(`select id, location_id from members where id = $1`, [memberId])).rows[0];
    if (!member) throw new CrmError(404, 'not_found', 'No such member.');
    if (!canSeeLocation(actor, String(member.location_id))) throw new CrmError(404, 'not_found', 'Not found.');
    const nextRank = clean(input.body.nextRank, 80) || null;

    // Class gate: a student needs at least TESTING_MIN_CLASSES classes since their last
    // promotion to register (attendance replaced the testing fee as the readiness floor).
    // Admins / leads may override for an under-threshold student; the override is logged.
    // This runs before the enabled gate so a dry-run preview shows the block too.
    const classesAttended = await classesSinceLastPromotion(pool, memberId);
    const gate = testingRegistrationGate({
      classesAttended,
      override: input.body.override === true || input.body.override === 'true',
      canOverride: canOverrideTestingGate(actor),
    });
    if (!gate.allowed) {
      throw new CrmError(409, 'not_enough_classes', gate.reason || 'This student has not attended enough classes to register for testing.', {
        classesAttended: gate.classesAttended, classesRequired: gate.classesRequired,
      });
    }

    if (!enabled) return { status: 200, body: { ...disabled, classesAttended: gate.classesAttended, classesRequired: gate.classesRequired, overrideRequired: gate.overridden } };
    let reg: Record<string, unknown> | null = null;
    try {
      reg = (await pool.query(
        `insert into testing_registrations (testing_event_id, member_id, next_rank, classes_at_registration, under_min_override) values ($1,$2,$3,$4,$5)
         on conflict (testing_event_id, member_id) do update set next_rank = coalesce(excluded.next_rank, testing_registrations.next_rank), status = 'registered', classes_at_registration = excluded.classes_at_registration, under_min_override = excluded.under_min_override
         returning id, member_id, next_rank, score, paid, nominated, promoted, status`,
        [ev.id, memberId, nextRank, gate.classesAttended, gate.overridden],
      )).rows[0];
    } catch (err) { rethrowDb(err); }
    // Fill in the name for the response.
    const full = reg ? (await loadRoster(pool, ev.id)).find(r => String(r.id) === String(reg!.id)) : null;
    return { status: 201, body: { registration: full ? publicReg(full) : null, classesAttended: gate.classesAttended, classesRequired: gate.classesRequired, overridden: gate.overridden, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  // PATCH /v1/testing-events/:id/registrations/:rid — score / paid / nominate / promote
  if (method === 'PATCH' && parts.length === 5 && parts[3] === 'registrations') {
    const ev = await requireEventInScope(pool, actor, assertUuid(parts[2]));
    const rid = assertUuid(parts[4]);
    const existing = (await pool.query(`select id, promoted from testing_registrations where id = $1 and testing_event_id = $2`, [rid, ev.id])).rows[0];
    if (!existing) throw new CrmError(404, 'not_found', 'No such registration.');
    if (!enabled) return { status: 200, body: disabled };

    const sets: string[] = []; const params: unknown[] = [rid];
    const add = (col: string, val: unknown) => { params.push(val); sets.push(`${col} = $${params.length}`); };
    if (input.body.nextRank !== undefined) add('next_rank', clean(input.body.nextRank, 80) || null);
    if (input.body.score !== undefined) {
      const s = input.body.score === null ? null : Math.round(Number(input.body.score));
      if (s !== null && (!Number.isFinite(s) || s < 0 || s > 100)) throw new CrmError(400, 'bad_score', 'Score is 0–100.');
      add('score', s);
    }
    if (input.body.paid !== undefined) add('paid', input.body.paid === true);
    if (input.body.nominated !== undefined) add('nominated', input.body.nominated === true);
    if (input.body.status !== undefined) add('status', input.body.status === 'withdrawn' ? 'withdrawn' : 'registered');
    if (input.body.promoted === true) {
      // Anti-double-promotion: only flip to promoted once.
      if (existing.promoted === true) throw new CrmError(409, 'already_promoted', 'This student was already promoted at this event.');
      add('promoted', true);
      params.push(new Date().toISOString()); sets.push(`promoted_at = $${params.length}`);
    } else if (input.body.promoted === false) {
      add('promoted', false);
    }
    if (!sets.length) throw new CrmError(400, 'no_fields', 'Nothing to update.');
    let updated: Record<string, unknown> | null = null;
    try { await pool.query(`update testing_registrations set ${sets.join(', ')} where id = $1`, params); } catch (err) { rethrowDb(err); }
    updated = (await loadRoster(pool, ev.id)).find(r => String(r.id) === rid) || null;
    return { status: 200, body: { registration: updated ? publicReg(updated) : null, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  throw new CrmError(404, 'not_found', 'Unknown testing-events route.');
}
