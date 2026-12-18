/**
 * Staff preview for rank-advancement events and tournament credits.
 *
 * The math lives in crm/ui/rank-events.js so the staff desk and these routes
 * share one ladder. Writes are off unless RANK_EVENT_APPLY_ENABLED is exactly
 * '1'. Even then, only uuid members are inserted, and nothing here charges a
 * card or calls GymDesk, Firebase, or a payment gateway.
 *
 * Sample ids such as "riley" are preview-only and are never written.
 */
import '../ui/rank-events.js';
import { assertStaff, type Actor } from './auth.ts';
import { syncBlackBeltClock } from './black-belt-progression.ts';
import { CrmError } from './errors.ts';
import type { SqlPool } from './query.ts';

export type RankEventEnv = { RANK_EVENT_APPLY_ENABLED?: string };

type Engine = {
  applyEvent: (input: { event: Record<string, unknown>; students: unknown[]; prior?: { ranks: unknown[]; tournaments: unknown[] } }) => {
    ranks: Array<Record<string, unknown>>;
    tournaments: Array<Record<string, unknown>>;
    results: unknown[];
  };
  testingCycleSchedule: () => Record<string, unknown>;
  privateLessonClasses: (setting: unknown) => { ok: boolean; value: number; placeholder: boolean };
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  if (parts[2] === 'testing-cycles') return method === 'GET';
  if (parts[2] === 'private-lesson') return method === 'GET' || method === 'PATCH';
  return false;
}

function disabled(code: string, message: string) {
  return { status: 503, body: { error: { code, message }, persisted: false, charges: false } };
}

export async function handleRankEvents(input: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: RankEventEnv | undefined;
}): Promise<{ status: number; body: unknown }> {
  requireStaff(input.actor);
  const api = engine();
  const head = input.parts[2];

  // Confirmed 2027 testing cycles for the staff preview. Read only.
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
    if (!rankEventApplyEnabled(input.env)) {
      return { status: 200, body: { ...applied, persisted: false, charges: false, enabled: false } };
    }
    const eventId = String(event.id || '');
    if (!UUID.test(eventId)) {
      return { status: 200, body: { ...applied, persisted: false, charges: false, enabled: true, reason: 'sample_preview' } };
    }
    for (const row of applied.ranks) {
      const memberId = String(row.memberId || '');
      if (!UUID.test(memberId)) continue;
      await input.pool.query(
        `insert into rank_event_applications (
           event_id, member_id, kind, from_canonical_id, to_canonical_id, progress_since, attended_on, counted
         ) values ($1, $2, 'rank_advancement', $3, $4, $5, $5, true)
         on conflict (event_id, member_id, kind) do nothing`,
        [eventId, memberId, row.fromCanonicalId, row.toCanonicalId, row.progressSince],
      );
      await syncBlackBeltClock(input.pool, memberId, String(row.toCanonicalId || ''), String(row.progressSince || ''));
    }
    for (const row of applied.tournaments) {
      const memberId = String(row.memberId || '');
      if (!UUID.test(memberId)) continue;
      await input.pool.query(
        `insert into rank_event_applications (
           event_id, member_id, kind, from_canonical_id, to_canonical_id, progress_since, attended_on, counted, note
         ) values ($1, $2, 'tournament', $3, null, null, $4, $5, $6)
         on conflict (event_id, member_id, kind) do nothing`,
        [eventId, memberId, row.canonicalId, row.attendedOn, row.counted === true, row.note || null],
      );
    }
    return { status: 200, body: { ...applied, persisted: true, charges: false, enabled: true } };
  }

  throw new CrmError(404, 'not_found', 'Not found.');
}
