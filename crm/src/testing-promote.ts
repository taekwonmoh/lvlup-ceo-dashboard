/**
 * Promote testers: review every booked tester, save exceptions, confirm once.
 *
 *   GET  /v1/testing-events/:id/promotions
 *   PUT  /v1/testing-events/:id/promotions
 *   POST /v1/testing-events/:id/promotions/confirm
 *   POST /v1/testing-events/:id/promotions/undo
 *   GET  /v1/testing-sessions/:sessionId/promotions
 *   PUT  /v1/testing-sessions/:sessionId/promotions
 *   POST /v1/testing-sessions/:sessionId/promotions/confirm
 *   POST /v1/testing-sessions/:sessionId/promotions/undo
 *
 * Booked means the testing roster, a belt-test class booking that day, or a
 * belt-test calendar signup. Rank changes go through promoteMember. A second
 * confirm returns the same batch. Writes stay behind BELT_TESTING_ENABLED.
 */
import { CrmError } from './errors.ts';
import { rethrowDb, assertUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { currentBelt, promoteMember, undoPromotion } from './promote.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { chicagoToday } from './dates.ts';
import { currentRankOrder } from './current-rank.ts';
import { beltTestingEnabled, requireEventInScope, type BeltTestingEnv } from './belt-testing.ts';
import { dayOf, placeRank, programCodeFromLabel } from './testing-sheet.ts';
import { rankById } from './ranks.ts';
import {
  applyException,
  isPromoteOutcome,
  isPromoteTestType,
  proposePromotion,
  rankChoicesFor,
  tigerSessionFromEvent,
  type PromoteOutcome,
  type PromoteTestType,
} from './testing-promote-rules.ts';

export function isTestingPromotionsPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1') return false;
  if (parts[1] === 'testing-events' && parts.length === 4 && parts[3] === 'promotions') {
    return method === 'GET' || method === 'PUT';
  }
  if (parts[1] === 'testing-events' && parts.length === 5 && parts[3] === 'promotions' && (parts[4] === 'confirm' || parts[4] === 'undo')) {
    return method === 'POST';
  }
  if (parts[1] === 'testing-sessions' && parts.length === 4 && parts[3] === 'promotions') {
    return method === 'GET' || method === 'PUT';
  }
  if (parts[1] === 'testing-sessions' && parts.length === 5 && parts[3] === 'promotions' && (parts[4] === 'confirm' || parts[4] === 'undo')) {
    return method === 'POST';
  }
  return false;
}

type EventRow = { id: string; name: string; held_on: string; location_id: string; price_cents: number; status: string; program_code: string | null };

type TesterSeed = {
  memberId: string;
  registrationId: string | null;
  firstName: string;
  lastName: string;
  programLabel: string | null;
  programCode: string | null;
  rankLabel: string | null;
  canonicalId: string | null;
  status: string;
  promoted: boolean;
  source: 'roster' | 'booking' | 'event';
};

type DraftRow = {
  member_id: string;
  outcome: string;
  test_type: string;
  new_rank_id: string | null;
};

function clean(v: unknown, max: number): string {
  return String(v == null ? '' : v).trim().slice(0, max);
}

async function loadEventFull(pool: Sql, id: string): Promise<EventRow | null> {
  try {
    return ((await pool.query(
      `select id, name, held_on::text as held_on, location_id, price_cents, status, program_code from testing_events where id = $1`,
      [id],
    )).rows[0] as EventRow) || null;
  } catch (err) { rethrowDb(err); return null; }
}

async function resolveTestingEvent(pool: SqlPool, actor: Actor, parts: string[], enabled: boolean): Promise<EventRow> {
  if (parts[1] === 'testing-events') {
    const ev = await requireEventInScope(pool, actor, assertUuid(parts[2]));
    const full = await loadEventFull(pool, ev.id);
    return full || { ...ev, held_on: String(ev.held_on), program_code: null };
  }
  const sessionId = assertUuid(parts[2]);
  const session = (await pool.query(
    `select s.id, s.location_id, s.title,
            coalesce(s.occurrence_on, (s.starts_at at time zone 'America/Chicago')::date)::text as day,
            coalesce(s.session_kind, t.session_kind, 'class') as kind
       from class_sessions s
       left join class_templates t on t.id = s.template_id
      where s.id = $1`,
    [sessionId],
  )).rows[0];
  if (!session || !canSeeLocation(actor, String(session.location_id))) throw new CrmError(404, 'not_found', 'Not found.');
  if (String(session.kind) !== 'belt_test') throw new CrmError(409, 'not_testing', 'This class is not a belt test.');
  const existing = (await pool.query(
    `select id, name, held_on::text as held_on, location_id, price_cents, status, program_code
       from testing_events where location_id = $1 and held_on = $2::date
       order by created_at desc nulls last limit 1`,
    [session.location_id, session.day],
  )).rows[0] as EventRow | undefined;
  if (existing) return existing;
  if (!enabled) {
    return {
      id: sessionId,
      name: String(session.title || 'Belt test'),
      held_on: String(session.day),
      location_id: String(session.location_id),
      price_cents: 0,
      status: 'planned',
      program_code: null,
    };
  }
  const created = (await pool.query(
    `insert into testing_events (name, held_on, location_id, price_cents, created_by)
     values ($1,$2::date,$3,0,$4)
     returning id, name, held_on::text as held_on, location_id, price_cents, status, program_code`,
    [String(session.title || 'Belt test'), session.day, session.location_id, actor.email || null],
  )).rows[0] as EventRow;
  return created;
}

async function loadBookedTesters(pool: Sql, ev: EventRow): Promise<TesterSeed[]> {
  const day = dayOf(ev.held_on) || String(ev.held_on).slice(0, 10);
  const byMember = new Map<string, TesterSeed>();
  const add = (row: Record<string, unknown>, source: TesterSeed['source']) => {
    const memberId = String(row.member_id || '');
    if (!memberId) return;
    const prev = byMember.get(memberId);
    if (prev && prev.source === 'roster') return;
    byMember.set(memberId, {
      memberId,
      registrationId: row.registration_id ? String(row.registration_id) : prev?.registrationId || null,
      firstName: String(row.first_name || ''),
      lastName: String(row.last_name || ''),
      programLabel: row.program_label == null ? null : String(row.program_label),
      programCode: row.program_code == null ? programCodeFromLabel(row.program_label == null ? null : String(row.program_label), null) : String(row.program_code),
      rankLabel: row.rank_label == null ? null : String(row.rank_label),
      canonicalId: row.canonical_id == null ? null : String(row.canonical_id),
      status: String(row.status || 'registered'),
      promoted: row.promoted === true,
      source: prev?.source === 'roster' ? 'roster' : source,
    });
  };

  const roster = (await pool.query(
    `select r.id as registration_id, r.member_id, r.status, r.promoted,
            m.first_name, m.last_name, m.program_label, m.rank_label,
            e.canonical_id
       from testing_registrations r
       join members m on m.id = r.member_id
       left join lateral (
         select rk.canonical_id
           from member_rank_events ev join ranks rk on rk.id = ev.rank_id
          where ev.member_id = m.id and rk.program_code not in ('legacy', 'ata_instructor')
          order by ${currentRankOrder('ev', 'rk')} limit 1
       ) e on true
      where r.testing_event_id = $1 and r.status <> 'withdrawn'`,
    [ev.id],
  )).rows;
  for (const row of roster) add(row, 'roster');

  try {
    const booked = (await pool.query(
      `select b.member_id, m.first_name, m.last_name, m.program_label, m.rank_label, e.canonical_id,
              r.id as registration_id, r.status, r.promoted
         from bookings b
         join class_sessions s on s.id = b.session_id
         left join class_templates t on t.id = s.template_id
         join members m on m.id = b.member_id
         left join testing_registrations r on r.testing_event_id = $1 and r.member_id = b.member_id
         left join lateral (
           select rk.canonical_id
             from member_rank_events ev join ranks rk on rk.id = ev.rank_id
            where ev.member_id = m.id and rk.program_code not in ('legacy', 'ata_instructor')
            order by ${currentRankOrder('ev', 'rk')} limit 1
         ) e on true
        where s.location_id = $2
          and coalesce(s.occurrence_on, (s.starts_at at time zone 'America/Chicago')::date) = $3::date
          and coalesce(s.session_kind, t.session_kind, 'class') = 'belt_test'
          and s.status = 'scheduled'
          and b.status = 'booked'
          and b.member_id is not null`,
      [ev.id, ev.location_id, day],
    )).rows;
    for (const row of booked) add(row, 'booking');
  } catch (err) { rethrowDb(err); }

  try {
    const signed = (await pool.query(
      `select er.member_id, m.first_name, m.last_name, m.program_label, m.rank_label, e.canonical_id,
              r.id as registration_id, coalesce(r.status, 'registered') as status, coalesce(r.promoted, false) as promoted
         from event_registrations er
         join events ev on ev.id = er.event_id
         join members m on m.id = er.member_id
         left join testing_registrations r on r.testing_event_id = $1 and r.member_id = er.member_id
         left join lateral (
           select rk.canonical_id
             from member_rank_events evn join ranks rk on rk.id = evn.rank_id
            where evn.member_id = m.id and rk.program_code not in ('legacy', 'ata_instructor')
            order by ${currentRankOrder('evn', 'rk')} limit 1
         ) e on true
        where ev.location_id = $2
          and ev.starts_on = $3::date
          and ev.event_type = 'belt_test'
          and er.member_id is not null
          and coalesce(er.status, 'registered') <> 'cancelled'`,
      [ev.id, ev.location_id, day],
    )).rows;
    for (const row of signed) add(row, 'event');
  } catch (err) { rethrowDb(err); }

  return [...byMember.values()].sort((a, b) => a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName) || a.memberId.localeCompare(b.memberId));
}

async function loadDrafts(pool: Sql, eventId: string): Promise<Map<string, DraftRow>> {
  try {
    const rows = (await pool.query(
      `select member_id::text as member_id, outcome, test_type, new_rank_id from testing_promotion_drafts where testing_event_id = $1`,
      [eventId],
    )).rows as DraftRow[];
    return new Map(rows.map(row => [String(row.member_id), row]));
  } catch (err) { rethrowDb(err); return new Map(); }
}

async function openBatch(pool: Sql, eventId: string) {
  try {
    return (await pool.query(
      `select id, status, confirmed_by, confirmed_at, undone_by, undone_at, tiger_session
         from testing_promotion_batches
        where testing_event_id = $1 and status = 'confirmed'
        order by confirmed_at desc limit 1`,
      [eventId],
    )).rows[0] || null;
  } catch (err) { rethrowDb(err); return null; }
}

async function loadResults(pool: Sql, batchId: string) {
  return (await pool.query(
    `select member_id::text as member_id, registration_id, current_rank_id, current_rank_name,
            new_rank_id, new_rank_name, test_type, outcome, promoted, promoted_by, promoted_at
       from testing_promotion_results where batch_id = $1`,
    [batchId],
  )).rows;
}

function publicEvent(e: EventRow) {
  return { id: e.id, name: e.name, testOn: dayOf(e.held_on) || String(e.held_on).slice(0, 10), locationId: e.location_id, status: e.status, programCode: e.program_code };
}

async function reviewBody(pool: Sql, actor: Actor, ev: EventRow, enabled: boolean, tigerOverride: boolean | null) {
  const tigerSession = tigerOverride == null ? tigerSessionFromEvent({ programCode: ev.program_code, name: ev.name }) : tigerOverride;
  const testers = await loadBookedTesters(pool, ev);
  const drafts = await loadDrafts(pool, ev.id);
  const batch = await openBatch(pool, ev.id);
  const results = batch ? await loadResults(pool, String(batch.id)) : [];
  const resultByMember = new Map(results.map(row => [String(row.member_id), row]));

  const rows = testers.map(tester => {
    const placed = placeRank({
      programLabel: tester.programLabel,
      programCode: tester.programCode,
      rankLabel: tester.rankLabel,
      canonicalId: tester.canonicalId,
    });
    const proposal = proposePromotion({
      canonicalId: placed.canonicalId || tester.canonicalId,
      rankLabel: placed.rankName || tester.rankLabel,
      tigerSession,
      registrationStatus: tester.status,
      eventName: ev.name,
    });
    const draft = drafts.get(tester.memberId);
    const applied = applyException({
      proposal,
      outcome: draft?.outcome,
      testType: draft?.test_type,
      newRankId: draft?.new_rank_id,
      tigerSession,
    });
    const saved = resultByMember.get(tester.memberId);
    const done = Boolean(saved) || tester.promoted;
    return {
      memberId: tester.memberId,
      registrationId: tester.registrationId,
      name: `${tester.firstName} ${tester.lastName}`.trim() || 'Student',
      source: tester.source,
      currentRankId: proposal.currentRankId,
      currentRankName: proposal.currentRankName,
      proposedRankId: applied.newRankId,
      proposedRankName: applied.newRankName,
      testType: (saved?.test_type as PromoteTestType) || applied.testType,
      outcome: (saved?.outcome as PromoteOutcome) || applied.outcome,
      promotes: saved ? saved.promoted === true : applied.promotes,
      blackBelt: proposal.blackBelt || placed.blackBelt,
      beltColor: placed.beltColor,
      done,
      alreadyPromoted: tester.promoted || saved?.promoted === true,
      rankChoices: rankChoicesFor(proposal.currentRankId, tigerSession),
    };
  });

  return {
    event: publicEvent(ev),
    tigerSession,
    testers: rows,
    batch: batch ? {
      id: String(batch.id),
      status: String(batch.status),
      confirmedBy: String(batch.confirmed_by),
      confirmedAt: new Date(batch.confirmed_at).toISOString(),
    } : null,
    enabled,
    charged: false as const,
    exportReady: Boolean(batch),
  };
}

function parseTigerFlag(body: Record<string, unknown>, search?: URLSearchParams): boolean | null {
  if (body.tigerSession === true || body.tigerSession === 'true') return true;
  if (body.tigerSession === false || body.tigerSession === 'false') return false;
  const q = search?.get('tigerSession');
  if (q === '1' || q === 'true') return true;
  if (q === '0' || q === 'false') return false;
  return null;
}

async function saveDrafts(pool: Sql, actor: Actor, ev: EventRow, body: Record<string, unknown>) {
  const tigerSession = parseTigerFlag(body) ?? tigerSessionFromEvent({ programCode: ev.program_code, name: ev.name });
  const list = Array.isArray(body.testers) ? body.testers : [];
  if (list.length > 400) throw new CrmError(400, 'too_many', 'Save 400 testers or fewer.');
  for (const raw of list) {
    const row = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const memberId = assertUuid(clean(row.memberId, 64));
    const outcome = isPromoteOutcome(row.outcome) ? row.outcome : 'pass';
    const testType = isPromoteTestType(row.testType) ? row.testType : 'color';
    const newRankId = clean(row.newRankId ?? row.proposedRankId, 80) || null;
    if (newRankId && !rankById(newRankId)) throw new CrmError(400, 'bad_rank', 'That belt is not on file.');
    await pool.query(
      `insert into testing_promotion_drafts (testing_event_id, member_id, outcome, test_type, new_rank_id, updated_by, updated_at)
       values ($1,$2,$3,$4,$5,$6, now())
       on conflict (testing_event_id, member_id) do update set
         outcome = excluded.outcome,
         test_type = excluded.test_type,
         new_rank_id = excluded.new_rank_id,
         updated_by = excluded.updated_by,
         updated_at = now()`,
      [ev.id, memberId, outcome, testType, newRankId, actor.email || null],
    );
  }
  return tigerSession;
}

async function confirmBatch(pool: SqlPool, actor: Actor, ev: EventRow, body: Record<string, unknown>) {
  const day = dayOf(ev.held_on) || String(ev.held_on).slice(0, 10);
  if (day > chicagoToday()) throw new CrmError(409, 'too_early', 'That test has not happened yet. Nobody was promoted.');
  const existing = await openBatch(pool, ev.id);
  if (existing) {
    return { ...(await reviewBody(pool, actor, ev, true, existing.tiger_session === true)), persisted: true as const, alreadyConfirmed: true as const };
  }

  if (Array.isArray(body.testers) && body.testers.length) await saveDrafts(pool, actor, ev, body);
  const tigerSession = parseTigerFlag(body) ?? tigerSessionFromEvent({ programCode: ev.program_code, name: ev.name });
  const review = await reviewBody(pool, actor, ev, true, tigerSession);

  await withTx(pool, async client => {
    const locked = (await client.query(`select id from testing_events where id = $1 for update`, [ev.id])).rows[0];
    if (!locked) throw new CrmError(404, 'not_found', 'No such testing event.');
    const again = await openBatch(client, ev.id);
    if (again) return;

    let batch: { id: string } | undefined;
    try {
      batch = (await client.query(
        `insert into testing_promotion_batches (testing_event_id, location_id, test_on, status, tiger_session, confirmed_by)
         values ($1,$2,$3::date,'confirmed',$4,$5) returning id`,
        [ev.id, ev.location_id, day, tigerSession, actor.email || 'staff'],
      )).rows[0] as { id: string };
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === '23505') return;
      throw err;
    }

    for (const tester of review.testers) {
      let registrationId = tester.registrationId;
      if (!registrationId) {
        const saved = (await client.query(
          `insert into testing_registrations (testing_event_id, member_id, status)
           values ($1,$2,'registered')
           on conflict (testing_event_id, member_id) do update set status = testing_registrations.status
           returning id`,
          [ev.id, tester.memberId],
        )).rows[0];
        registrationId = saved ? String(saved.id) : null;
      }

      const sourceRef = `testing:${ev.id}:${tester.memberId}`;
      let promoted = false;
      if (tester.promotes && tester.proposedRankId && tester.outcome === 'pass') {
        const award = await promoteMember(client, actor, {
          memberId: tester.memberId,
          canonicalId: tester.proposedRankId,
          awardedOn: day,
          source: 'testing',
          sourceRef,
          awardedBy: actor.email || null,
          testingEventId: ev.id,
        });
        promoted = award.changed || award.already || award.current;
        if (registrationId) {
          await client.query(
            `update testing_registrations
                set status = 'passed', promoted = true, promoted_at = coalesce(promoted_at, now()), next_rank = $2
              where id = $1`,
            [registrationId, tester.proposedRankName],
          );
        }
      } else if (registrationId) {
        const status = tester.outcome === 'no_show' ? 'no_show' : tester.outcome === 'not_passed' ? 'not_passed' : tester.outcome === 'midterm' ? 'passed' : 'registered';
        await client.query(`update testing_registrations set status = $2 where id = $1 and promoted = false`, [registrationId, status]);
      }

      const belt = await currentBelt(client, tester.memberId);
      await client.query(
        `insert into testing_promotion_results (
           batch_id, testing_event_id, member_id, registration_id, location_id, test_on,
           current_rank_id, current_rank_name, new_rank_id, new_rank_name,
           test_type, outcome, promoted, source_ref, promoted_by
         ) values ($1,$2,$3,$4,$5,$6::date,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         on conflict (batch_id, member_id) do nothing`,
        [
          batch.id, ev.id, tester.memberId, registrationId, ev.location_id, day,
          tester.currentRankId, tester.currentRankName,
          promoted ? (belt.canonicalId || tester.proposedRankId) : tester.currentRankId,
          promoted ? (belt.name || tester.proposedRankName) : tester.currentRankName,
          tester.testType, tester.outcome, promoted, promoted ? sourceRef : null, actor.email || 'staff',
        ],
      );
    }
  });

  return { ...(await reviewBody(pool, actor, ev, true, tigerSession)), persisted: true as const, alreadyConfirmed: false as const };
}

async function undoBatch(pool: SqlPool, actor: Actor, ev: EventRow) {
  const batch = await openBatch(pool, ev.id);
  if (!batch) throw new CrmError(409, 'nothing_to_undo', 'This testing event has no confirmed promotion batch.');
  const results = await loadResults(pool, String(batch.id));
  await withTx(pool, async client => {
    for (const row of results) {
      if (row.promoted !== true) continue;
      const memberId = String(row.member_id);
      const sourceRef = `testing:${ev.id}:${memberId}`;
      await undoPromotion(client, actor, memberId, sourceRef);
      if (row.registration_id) {
        await client.query(
          `update testing_registrations set promoted = false, promoted_at = null where id = $1`,
          [row.registration_id],
        );
      }
    }
    await client.query(
      `update testing_promotion_batches set status = 'undone', undone_by = $2, undone_at = now() where id = $1 and status = 'confirmed'`,
      [batch.id, actor.email || 'staff'],
    );
  });
  return { ...(await reviewBody(pool, actor, ev, true, null)), persisted: true as const, undone: true as const };
}

export async function handleTestingPromotions(input: {
  method: string; parts: string[]; search?: URLSearchParams;
  actor: Actor | null; body: Record<string, unknown>; pool: SqlPool; env: BeltTestingEnv;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const enabled = beltTestingEnabled(input.env);
  const { method, parts, pool, actor } = input;
  const disabled = { enabled: false as const, persisted: false as const, disabled: true as const, charged: false as const };

  const write = method !== 'GET';
  const ev = await resolveTestingEvent(pool, actor, parts, enabled && write);
  if (!canSeeLocation(actor, ev.location_id)) throw new CrmError(404, 'not_found', 'Not found.');

  if (method === 'GET') {
    const tiger = parseTigerFlag({}, input.search);
    return { status: 200, body: await reviewBody(pool, actor, ev, enabled, tiger) };
  }

  if (!enabled) return { status: 200, body: disabled };

  if (method === 'PUT' && parts[3] === 'promotions' && parts.length === 4) {
    await saveDrafts(pool, actor, ev, input.body);
    const tiger = parseTigerFlag(input.body, input.search);
    return { status: 200, body: { ...(await reviewBody(pool, actor, ev, true, tiger)), persisted: true as const } };
  }

  if (method === 'POST' && parts[4] === 'confirm') {
    return { status: 200, body: await confirmBatch(pool, actor, ev, input.body) };
  }

  if (method === 'POST' && parts[4] === 'undo') {
    return { status: 200, body: await undoBatch(pool, actor, ev) };
  }

  throw new CrmError(404, 'not_found', 'Unknown promotions route.');
}
