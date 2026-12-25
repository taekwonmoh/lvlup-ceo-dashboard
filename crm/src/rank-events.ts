/**
 * Staff preview for rank-advancement events and tournament credits.
 *
 * The math lives in crm/ui/rank-events.js so the staff desk and these routes
 * share one ladder. `preview` never writes. `results` records who came to a saved
 * event and promotes them, only when RANK_EVENT_APPLY_ENABLED is exactly '1'.
 * Nothing here charges a card or calls GymDesk, Firebase, or a payment gateway.
 */
import '../ui/cycles.js';
import '../ui/rank-events.js';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { staffBlackBeltCard } from './black-belt-progression.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { currentBelt, lockMember, nextBelt, promoteMember, testedOn } from './promote.ts';
import { assertUuid, withTx, type Sql, type SqlPool } from './query.ts';

export type RankEventEnv = { RANK_EVENT_APPLY_ENABLED?: string };

type Engine = {
  applyEvent: (input: { event: Record<string, unknown>; students: unknown[]; prior?: { ranks: unknown[]; tournaments: unknown[] } }) => {
    ranks: Array<Record<string, unknown>>;
    tournaments: Array<Record<string, unknown>>;
    results: unknown[];
  };
  countsTournamentCredit: (canonicalId: string | null) => boolean;
  testingCycleSchedule: () => Record<string, unknown>;
  privateLessonClasses: (setting: unknown) => { ok: boolean; value: number; placeholder: boolean };
};

function engine(): Engine {
  const root = globalThis as typeof globalThis & { CrmRankEvents?: Engine };
  if (!root.CrmRankEvents) throw new CrmError(500, 'rank_events_missing', 'Rank events did not load.');
  return root.CrmRankEvents;
}

export function rankEventApplyEnabled(env: RankEventEnv | undefined): boolean {
  return env?.RANK_EVENT_APPLY_ENABLED === '1';
}

function requireStaff(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  return actor;
}

export function isRankEventPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'rank-events') return false;
  if (parts.length !== 3) return false;
  if (parts[2] === 'preview') return method === 'POST';
  if (parts[2] === 'results') return method === 'GET' || method === 'POST';
  if (parts[2] === 'testing-cycles') return method === 'GET';
  if (parts[2] === 'private-lesson') return method === 'GET' || method === 'PATCH';
  return false;
}

function disabled(code: string, message: string) {
  return { status: 503, body: { error: { code, message }, persisted: false, charges: false } };
}

type SavedResult = { memberId: string; name: string; kind: string; from: string | null; to: string | null; counted: boolean; note: string | null };

async function savedResults(pool: Sql, eventId: string): Promise<SavedResult[]> {
  const rows = (await pool.query(
    `select a.member_id::text as member_id, m.first_name, m.last_name, a.kind, f.name as from_name, t.name as to_name, a.counted, a.note
       from rank_event_applications a
       join members m on m.id = a.member_id
       left join ranks f on f.canonical_id = a.from_canonical_id
       left join ranks t on t.canonical_id = a.to_canonical_id
      where a.event_id = $1 order by m.last_name, m.first_name, a.kind`,
    [eventId],
  )).rows;
  return rows.map(row => ({
    memberId: String(row.member_id), name: `${row.first_name || ''} ${row.last_name || ''}`.trim(), kind: String(row.kind),
    from: row.from_name ?? null, to: row.to_name ?? null, counted: row.counted === true, note: row.note ?? null,
  }));
}

/**
 * Staff mark who came. The server, not the screen, decides the current belt, the next one, and
 * whether a black belt has met the requirements. Saving again adds only who is new.
 */
async function saveResults(pool: SqlPool, actor: Actor, eventId: string, attended: unknown) {
  if (!Array.isArray(attended) || !attended.length) throw new CrmError(400, 'nobody', 'Check who came first. Nothing was saved.');
  if (attended.length > 200) throw new CrmError(400, 'too_many', 'Save 200 people or fewer at a time.');
  const api = engine();
  const skipped: Array<{ memberId: string; name: string; reason: string }> = [];
  const already: Array<{ memberId: string; name: string; to: string }> = [];
  await withTx(pool, async client => {
    const event = (await client.query(
      `select id, name, location_id, starts_on::text as day, rank_advancement, tournament, cancelled_at from events where id = $1 for update`, [eventId],
    )).rows[0];
    if (!event || (event.location_id && !canSeeLocation(actor, String(event.location_id)))) throw new CrmError(404, 'not_found', 'Event not found.');
    if (!event.rank_advancement && !event.tournament) throw new CrmError(409, 'no_results', 'This event is not a rank or tournament event. Edit it to turn that on.');
    if (event.cancelled_at) throw new CrmError(409, 'cancelled', 'This event was canceled.');
    if (!event.day || String(event.day) > chicagoToday()) throw new CrmError(409, 'too_early', 'This event has not happened yet. Nothing was saved.');
    for (const raw of attended) {
      const row = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      const memberId = assertUuid(String(row.memberId || ''));
      const signup = (await client.query(
        `select m.first_name, m.last_name, m.location_id
           from event_registrations e join members m on m.id = e.member_id
          where e.event_id = $1 and e.member_id = $2 and e.status <> 'cancelled' limit 1`,
        [eventId, memberId],
      )).rows[0];
      if (!signup || !canSeeLocation(actor, String(signup.location_id))) throw new CrmError(409, 'not_signed_up', 'Add this student to the event roster first. Nothing was saved.');
      const name = `${signup.first_name || ''} ${signup.last_name || ''}`.trim();
      await lockMember(client, actor, memberId);
      const belt = await currentBelt(client, memberId);
      const applied = api.applyEvent({
        event: { id: eventId, date: event.day, rankAdvancement: false, tournament: event.tournament === true },
        students: [{
          memberId, canonicalId: belt.canonicalId, rankStartedOn: belt.awardedOn, attendance: 'attended',
          tournamentReq: String(row.requirement || ''), tournamentDivision: String(row.division || ''),
        }],
      });
      for (const credit of applied.tournaments) {
        await client.query(
          `insert into rank_event_applications (event_id, member_id, kind, from_canonical_id, attended_on, counted, note)
           values ($1, $2, 'tournament', $3, $4, $5, $6) on conflict (event_id, member_id, kind) do nothing`,
          [eventId, memberId, credit.canonicalId, credit.attendedOn, credit.counted === true, credit.note || null],
        );
      }
      if (!event.rank_advancement) continue;
      const done = await client.query(`select 1 from rank_event_applications where event_id = $1 and member_id = $2 and kind = 'rank_advancement'`, [eventId, memberId]);
      if (done.rowCount) continue;
      const save = (from: string | null, to: string) => client.query(
        `insert into rank_event_applications (event_id, member_id, kind, from_canonical_id, to_canonical_id, progress_since, attended_on, counted)
         values ($1, $2, 'rank_advancement', $3, $4, $5, $5, true) on conflict (event_id, member_id, kind) do nothing`,
        [eventId, memberId, from, to, event.day],
      );
      const tested = await testedOn(client, memberId, belt.canonicalId, String(event.day));
      if (tested) {
        await save(tested.from, tested.to);
        already.push({ memberId, name, to: tested.name });
        continue;
      }
      const to = nextBelt(belt.canonicalId);
      if (!to) { skipped.push({ memberId, name, reason: belt.canonicalId ? 'Already at the top belt.' : 'No belt on file. Set the belt on the profile first.' }); continue; }
      if (api.countsTournamentCredit(belt.canonicalId)) {
        const card = await staffBlackBeltCard(client, memberId, belt.canonicalId);
        if (!card?.progression.eligible) { skipped.push({ memberId, name, reason: 'Black belt requirements are not met yet.' }); continue; }
      }
      await promoteMember(client, actor, { memberId, canonicalId: to, awardedOn: String(event.day), source: 'testing', sourceRef: `event:${eventId}:${memberId}` });
      await save(belt.canonicalId, to);
    }
  });
  return { results: await savedResults(pool, eventId), skipped, already, persisted: true, charges: false };
}

export async function handleRankEvents(input: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: RankEventEnv | undefined;
  search?: URLSearchParams;
}): Promise<{ status: number; body: unknown }> {
  requireStaff(input.actor);
  const api = engine();
  const head = input.parts[2];

  // Confirmed 2027 testing cycles. Read only.
  if (input.method === 'GET' && head === 'testing-cycles') {
    return {
      status: 200,
      body: { schedule: api.testingCycleSchedule(), persisted: false, charges: false, writeEnabled: false },
    };
  }

  if (head === 'private-lesson' && input.method === 'GET') {
    const setting = api.privateLessonClasses(null);
    return {
      status: 200,
      body: {
        classesPerLesson: setting.value,
        placeholder: setting.placeholder,
        persisted: false,
        charges: false,
        writeEnabled: false,
      },
    };
  }

  if (head === 'private-lesson' && input.method === 'PATCH') {
    if (!rankEventApplyEnabled(input.env)) {
      return disabled('rank_event_apply_disabled', 'Private-lesson credit editing is not enabled.');
    }
    const setting = api.privateLessonClasses(input.body.classesPerLesson);
    if (!setting.ok) throw new CrmError(400, 'bad_credit', 'Use a class credit from 0 to 20.');
    return {
      status: 200,
      body: {
        classesPerLesson: setting.value,
        placeholder: false,
        persisted: false,
        charges: false,
        writeEnabled: true,
      },
    };
  }

  if (input.method === 'POST' && head === 'preview') {
    const event = (input.body.event && typeof input.body.event === 'object' ? input.body.event : {}) as Record<string, unknown>;
    const students = Array.isArray(input.body.students) ? input.body.students : [];
    const prior = (input.body.prior && typeof input.body.prior === 'object'
      ? input.body.prior
      : { ranks: [], tournaments: [] }) as { ranks: unknown[]; tournaments: unknown[] };
    const applied = api.applyEvent({ event, students, prior });
    return { status: 200, body: { ...applied, persisted: false, charges: false, enabled: rankEventApplyEnabled(input.env) } };
  }

  if (head === 'results') {
    const eventId = assertUuid(String((input.method === 'GET' ? input.search?.get('eventId') : input.body.eventId) || ''));
    if (input.method === 'GET') return { status: 200, body: { results: await savedResults(input.pool, eventId), charges: false } };
    if (!rankEventApplyEnabled(input.env)) return disabled('rank_event_apply_disabled', 'Event results are not turned on. Nothing was saved.');
    return { status: 200, body: await saveResults(input.pool, input.actor as Actor, eventId, input.body.attended) };
  }

  throw new CrmError(404, 'not_found', 'Not found.');
}
