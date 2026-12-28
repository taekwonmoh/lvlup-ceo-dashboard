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
 *   GET    /v1/testing-events/:id/score-sheet        — rank-then-age roster + judge taps
 *   PUT    /v1/testing-events/:id/registrations/:rid/judge — one judge's taps; GATED
 *   POST   /v1/testing-events/:id/registrations/:rid/official — head judge final; GATED
 *   PUT    /v1/testing-events/:id/awards             — head judge award winners; GATED
 *
 * Staff/admin, school-scoped. Writes gated by BELT_TESTING_ENABLED (default '0') — off ⇒
 * { disabled }, nothing persists. Reads work ungated. NOTHING here charges: price_cents is
 * a planning figure, paid is a manual checkbox, and promotion is recorded only (the actual
 * rank advance still goes through the rank-event engine). A passed outcome does not promote.
 * A student is promoted at most once per event. Response is charged:false.
 */
import { CrmError } from './errors.ts';
import { rethrowDb, assertUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { promoteMember, testingBelt, undoPromotion, type AwardResult } from './promote.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { featureOn } from './feature-flags.ts';
import { platformRoleOf } from './scope.ts';
import { countClassCredits } from './class-credit.ts';
import { testingRegistrationGate } from './eligibility.ts';
import {
  ageYears,
  assertHeadJudge,
  averageRubric,
  buildScoreSheet,
  cleanJudgeNote,
  dayOf,
  isAwardKey,
  isHeadJudge,
  judgeKeyOf,
  loadJudgeBundle,
  normalizeTestingStatus,
  orderRoster,
  placeRank,
  replaceAwardWinners,
  rosterInputFromRow,
  scorePart,
  upsertJudgeMark,
  upsertOfficialMidterm,
  type AwardKey,
} from './testing-sheet.ts';

/**
 * Count a member's classes since their last promotion (member_rank_events).
 * Historical attendance and check-ins still count. A non-cancelled booking on a
 * scheduled class that has already started also counts, and a session that has
 * both a booking and a check-in counts once. No promotion on file ⇒ lifetime.
 */
async function classesSinceLastPromotion(pool: Sql, memberId: string): Promise<number> {
  const since = (await pool.query(`select max(awarded_on)::text as d from member_rank_events where member_id = $1`, [memberId])).rows[0];
  const sinceDay = since && since.d ? String(since.d) : '1900-01-01';
  return countClassCredits(pool, memberId, sinceDay);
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
  if (parts.length === 4 && parts[3] === 'score-sheet') return method === 'GET';
  if (parts.length === 4 && parts[3] === 'awards') return method === 'PUT';
  if (parts.length === 5 && parts[3] === 'registrations') return method === 'PATCH';
  if (parts.length === 6 && parts[3] === 'registrations' && parts[5] === 'judge') return method === 'PUT';
  if (parts.length === 6 && parts[3] === 'registrations' && parts[5] === 'official') return method === 'POST';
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
export async function requireEventInScope(pool: Sql, actor: Actor, id: string): Promise<EventRow> {
  const ev = await loadEvent(pool, id);
  if (!ev) throw new CrmError(404, 'not_found', 'No such testing event.');
  if (!canSeeLocation(actor, ev.location_id)) throw new CrmError(404, 'not_found', 'Not found.');
  return ev;
}

function publicEvent(e: EventRow) {
  return { id: e.id, name: e.name, testOn: e.held_on, locationId: e.location_id, priceCents: Number(e.price_cents) || 0, status: e.status };
}

export async function loadRoster(pool: Sql, eventId: string): Promise<Array<Record<string, unknown>>> {
  try {
    const rows = (await pool.query(
      `select r.id, r.member_id, r.next_rank, r.score, r.paid, r.nominated, r.promoted, r.status,
              r.classes_at_registration, r.under_min_override,
              m.first_name, m.last_name, m.birth_date::text as birth_date, m.rank_label, m.program_label
         from testing_registrations r join members m on m.id = r.member_id
        where r.testing_event_id = $1`,
      [eventId],
    )).rows as Array<Record<string, unknown>>;
    const order = new Map(orderRoster(rows.map(rosterInputFromRow)).map((row, index) => [row.id, index]));
    rows.sort((a, b) => (order.get(String(a.id)) ?? 0) - (order.get(String(b.id)) ?? 0));
    return rows;
  } catch (err) { rethrowDb(err); return []; }
}

function publicReg(r: Record<string, unknown>, asOf = '') {
  const input = rosterInputFromRow(r);
  const placed = placeRank(input);
  const age = ageYears(input.birthDate, asOf);
  return {
    id: String(r.id), memberId: String(r.member_id),
    name: `${r.first_name || ''} ${r.last_name || ''}`.trim(),
    nextRank: r.next_rank == null ? null : String(r.next_rank),
    score: r.score == null ? null : Number(r.score),
    paid: r.paid === true, nominated: r.nominated === true, promoted: r.promoted === true,
    status: String(r.status),
    classesAtRegistration: r.classes_at_registration == null ? null : Number(r.classes_at_registration),
    underMinOverride: r.under_min_override === true,
    rankName: placed.rankName,
    rankGroup: placed.rankGroup,
    age,
    missingDob: age == null,
    blackBelt: placed.blackBelt,
    sheet: placed.sheet,
    passMark: placed.passMark,
  };
}

async function scoreSheetFor(pool: Sql, actor: Actor, ev: EventRow, enabled: boolean) {
  const asOf = dayOf(ev.held_on) || String(ev.held_on || '').slice(0, 10);
  const roster = (await loadRoster(pool, ev.id)).map(rosterInputFromRow);
  const bundle = await loadJudgeBundle(pool, ev.id);
  const event = publicEvent(ev);
  return buildScoreSheet({
    event: { ...event, testOn: asOf || String(event.testOn || '') },
    roster,
    asOf,
    marks: bundle.marks,
    official: bundle.official,
    winners: bundle.winners,
    judgeKey: judgeKeyOf(actor.email),
    headJudge: isHeadJudge(actor),
    enabled,
  });
}

export async function handleTestingEvents(input: {
  method: string; parts: string[]; search?: URLSearchParams;
  actor: Actor | null; body: Record<string, unknown>; pool: SqlPool; env: BeltTestingEnv;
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
    const asOf = dayOf(ev.held_on) || '';
    const roster = (await loadRoster(pool, ev.id)).map(row => publicReg(row, asOf));
    const canMessage = await featureOn(pool, 'event_roster_messages');
    return { status: 200, body: { event: publicEvent(ev), roster, enabled, charged: false as const, ...(canMessage ? { canMessage } : {}) } };
  }

  // GET /v1/testing-events/:id/belt-order
  if (method === 'GET' && parts.length === 4 && parts[3] === 'belt-order') {
    const ev = await requireEventInScope(pool, actor, assertUuid(parts[2]));
    const asOf = dayOf(ev.held_on) || '';
    const roster = (await loadRoster(pool, ev.id)).map(row => publicReg(row, asOf));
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
    const asOf = dayOf(ev.held_on) || '';
    return { status: 201, body: { registration: full ? publicReg(full, asOf) : null, classesAttended: gate.classesAttended, classesRequired: gate.classesRequired, overridden: gate.overridden, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  // PATCH /v1/testing-events/:id/registrations/:rid — score / paid / nominate / promote
  if (method === 'PATCH' && parts.length === 5 && parts[3] === 'registrations') {
    const ev = await requireEventInScope(pool, actor, assertUuid(parts[2]));
    const rid = assertUuid(parts[4]);
    const existing = (await pool.query(`select id, member_id, next_rank, status, promoted from testing_registrations where id = $1 and testing_event_id = $2`, [rid, ev.id])).rows[0];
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
    if (input.body.status !== undefined) {
      const status = normalizeTestingStatus(input.body.status);
      if (!status) throw new CrmError(400, 'bad_status', 'Outcome is registered, passed, not passed, no show, or withdrawn.');
      add('status', status);
    }
    if (input.body.promoted === true) {
      // Anti-double-promotion: only flip to promoted once.
      if (existing.promoted === true) throw new CrmError(409, 'already_promoted', 'This student was already promoted at this event.');
      add('promoted', true);
      params.push(new Date().toISOString()); sets.push(`promoted_at = $${params.length}`);
    } else if (input.body.promoted === false) {
      add('promoted', false);
      sets.push('promoted_at = null');
    }
    if (!sets.length) throw new CrmError(400, 'no_fields', 'Nothing to update.');
    let updated: Record<string, unknown> | null = null;
    const memberId = String(existing.member_id);
    const awardRef = `testing:${ev.id}:${memberId}`;
    let award: AwardResult | null = null;
    let beltKept = false;
    try {
      await withTx(pool, async client => {
        if (input.body.promoted === true) {
          const result = normalizeTestingStatus(input.body.status ?? existing.status) || '';
          if (['not_passed', 'no_show', 'withdrawn'].includes(result)) {
            throw new CrmError(409, 'not_passed', 'This student did not pass. Change the result first. Nobody was promoted.');
          }
          const canonicalId = await testingBelt(client, memberId, input.body.nextRank ?? existing.next_rank, dayOf(ev.held_on) || '');
          award = await promoteMember(client, actor, { memberId, canonicalId, awardedOn: dayOf(ev.held_on) || '', source: 'testing', sourceRef: awardRef });
        } else if (input.body.promoted === false && existing.promoted === true) {
          beltKept = !await undoPromotion(client, actor, memberId, awardRef);
        }
        const saved = await client.query(
          `update testing_registrations set ${sets.join(', ')} where id = $1${input.body.promoted === true ? ' and promoted = false' : ''}`, params,
        );
        if (!saved.rowCount) throw new CrmError(409, 'already_promoted', 'This student was already promoted at this event.');
      });
    } catch (err) { rethrowDb(err); }
    updated = (await loadRoster(pool, ev.id)).find(r => String(r.id) === rid) || null;
    const asOf = dayOf(ev.held_on) || '';
    return { status: 200, body: { registration: updated ? publicReg(updated, asOf) : null, award, beltKept, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  if (method === 'GET' && parts.length === 4 && parts[3] === 'score-sheet') {
    const ev = await requireEventInScope(pool, actor, assertUuid(parts[2]));
    const sheet = await scoreSheetFor(pool, actor, ev, enabled);
    return { status: 200, body: { sheet, enabled, charged: false as const } };
  }

  if (method === 'PUT' && parts.length === 6 && parts[3] === 'registrations' && parts[5] === 'judge') {
    const ev = await requireEventInScope(pool, actor, assertUuid(parts[2]));
    const rid = assertUuid(parts[4]);
    const roster = (await loadRoster(pool, ev.id)).map(rosterInputFromRow);
    const student = roster.find(row => row.id === rid);
    if (!student) throw new CrmError(404, 'not_found', 'No such registration.');
    const placed = placeRank(student);
    const form = scorePart(input.body.form, 4, 'Form');
    const weapons = scorePart(input.body.weapons, 2, 'Weapons');
    const spar = scorePart(input.body.spar, 4, 'Sparring');
    const note = cleanJudgeNote(input.body.note);
    if (placed.sheet === 'color' && (form != null || weapons != null || spar != null)) {
      throw new CrmError(400, 'color_belt', 'Color belts take recognition picks, not numeric scores.');
    }
    if (!enabled) return { status: 200, body: disabled };
    await upsertJudgeMark(pool, {
      eventId: ev.id,
      registrationId: rid,
      judgeKey: judgeKeyOf(actor.email),
      sheet: placed.sheet,
      form, weapons, spar, note,
      topForm: input.body.topForm === true,
      topWeapons: input.body.topWeapons === true,
      topSparring: input.body.topSparring === true,
      topAttitude: input.body.topAttitude === true,
    });
    const sheet = await scoreSheetFor(pool, actor, ev, enabled);
    return { status: 200, body: { sheet, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  if (method === 'POST' && parts.length === 6 && parts[3] === 'registrations' && parts[5] === 'official') {
    assertHeadJudge(actor);
    const ev = await requireEventInScope(pool, actor, assertUuid(parts[2]));
    const rid = assertUuid(parts[4]);
    const roster = (await loadRoster(pool, ev.id)).map(rosterInputFromRow);
    const student = roster.find(row => row.id === rid);
    if (!student) throw new CrmError(404, 'not_found', 'No such registration.');
    const placed = placeRank(student);
    if (placed.sheet !== 'rubric') throw new CrmError(400, 'color_belt', 'Color belts do not take a numeric official score.');
    const mode = input.body.mode === 'override' ? 'override' : input.body.mode === 'average' ? 'average' : '';
    if (!mode) throw new CrmError(400, 'bad_mode', 'Choose average or an override.');
    const bundle = await loadJudgeBundle(pool, ev.id);
    let score = null as { form: number; weapons: number; spar: number; total: number } | null;
    if (mode === 'average') {
      score = averageRubric(bundle.marks.filter(mark => mark.registrationId === rid));
      if (!score) throw new CrmError(400, 'incomplete_average', 'Use average needs a form, weapons, and sparring score from the judges.');
    } else {
      const form = scorePart(input.body.form, 4, 'Form');
      const weapons = scorePart(input.body.weapons, 2, 'Weapons');
      const spar = scorePart(input.body.spar, 4, 'Sparring');
      if (form == null || weapons == null || spar == null) throw new CrmError(400, 'incomplete_score', 'An override needs form, weapons, and sparring.');
      score = { form, weapons, spar, total: form + weapons + spar };
    }
    if (!enabled) return { status: 200, body: disabled };
    const note = input.body.note == null || input.body.note === '' ? null : cleanJudgeNote(input.body.note);
    const saved = await upsertOfficialMidterm(pool, {
      eventId: ev.id,
      registrationId: rid,
      memberId: student.memberId,
      midtermOn: dayOf(ev.held_on) || String(ev.held_on).slice(0, 10),
      score,
      mode,
      judgeKey: judgeKeyOf(actor.email),
      note,
    });
    const sheet = await scoreSheetFor(pool, actor, ev, enabled);
    return { status: 200, body: { sheet, midtermId: saved.midtermId, entryHash: saved.entryHash, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  if (method === 'PUT' && parts.length === 4 && parts[3] === 'awards') {
    assertHeadJudge(actor);
    const ev = await requireEventInScope(pool, actor, assertUuid(parts[2]));
    if (!isAwardKey(input.body.award)) throw new CrmError(400, 'bad_award', 'Pick one of the four Top awards.');
    const award = input.body.award as AwardKey;
    const rankGroup = String(input.body.rankGroup == null ? '' : input.body.rankGroup).trim().slice(0, 80);
    if (/[^\w.:-]/.test(rankGroup)) throw new CrmError(400, 'bad_group', 'That rank group was rejected.');
    if (!Array.isArray(input.body.registrationIds)) throw new CrmError(400, 'bad_winners', 'Send the winner registration ids.');
    const ids = [...new Set(input.body.registrationIds.map(id => assertUuid(String(id))))];
    const roster = (await loadRoster(pool, ev.id)).map(rosterInputFromRow);
    for (const id of ids) {
      const student = roster.find(row => row.id === id);
      if (!student) throw new CrmError(404, 'not_found', 'No such registration.');
      if (rankGroup && placeRank(student).rankGroup !== rankGroup) {
        throw new CrmError(400, 'wrong_group', 'That student is not in this rank group.');
      }
    }
    if (!enabled) return { status: 200, body: disabled };
    await replaceAwardWinners(pool, {
      eventId: ev.id,
      award,
      rankGroup,
      registrationIds: ids,
      judgeKey: judgeKeyOf(actor.email),
    });
    const sheet = await scoreSheetFor(pool, actor, ev, enabled);
    return { status: 200, body: { sheet, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  throw new CrmError(404, 'not_found', 'Unknown testing-events route.');
}
