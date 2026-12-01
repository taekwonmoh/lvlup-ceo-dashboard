/**
 * Dry-run class scheduler routes.
 * They compute recurrence, gates, and credits. They do not write a database,
 * charge a card, or send a message. CLASS_SCHEDULER_ENABLED stays off.
 */
import '../ui/class-scheduler.js';
import type { Actor } from './auth.ts';
import { assertStaff } from './auth.ts';
import { CrmError } from './errors.ts';

type Series = {
  id: string;
  locationId: string;
  title: string;
  programCode: string;
  gateLabel: string;
  kind: string;
  creditWeight: number;
  capacity: number;
  visibility: string;
};

type Engine = {
  sampleSeries: () => Series[];
  generate: (series: Series[], oneOffs: unknown[], closures: unknown[], from: string, through: string) => unknown[];
  evaluateBooking: (input: Record<string, unknown>) => Record<string, unknown>;
  rankCredits: (visits: unknown[], program: string) => number;
  rankProgress: (input: Record<string, unknown>) => Record<string, unknown>;
  readyPeople: (people: unknown[], asOf: string) => Array<{ person: { id: string; first: string; last: string; belt: string }; progress: { credits: number; minCredits: number } }>;
  sampleRoster: () => unknown[];
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function engine(): Engine {
  const root = globalThis as typeof globalThis & { CrmScheduler?: Engine };
  if (!root.CrmScheduler) throw new CrmError(500, 'scheduler_missing', 'Class scheduler did not load.');
  return root.CrmScheduler;
}

function requireStaff(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  return actor;
}

function daySpan(from: string, through: string) {
  if (!DAY.test(from) || !DAY.test(through) || through < from) {
    throw new CrmError(400, 'bad_range', 'Use a from and through date.');
  }
  const start = Date.parse(from + 'T00:00:00Z');
  const end = Date.parse(through + 'T00:00:00Z');
  const days = Math.round((end - start) / 86400000);
  if (days > 62) throw new CrmError(400, 'bad_range', 'Ask for 62 days or fewer.');
}

export function isClassSchedulerPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'class-scheduler') return false;
  if (method === 'GET' && parts.length === 3 && (parts[2] === 'templates' || parts[2] === 'ready')) return true;
  if (method === 'POST' && parts.length === 3 && (parts[2] === 'occurrences' || parts[2] === 'bookings' || parts[2] === 'credits')) return true;
  return false;
}

function offline<T>(body: T) {
  return { ...body, enabled: false, persisted: false, charges: false, sends: false };
}

export function handleClassScheduler(input: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  search?: URLSearchParams;
}): { status: number; body: unknown } {
  requireStaff(input.actor);
  const api = engine();
  const head = input.parts[2];
  if (input.method === 'GET' && head === 'templates') {
    const templates = api.sampleSeries().map(row => ({
      id: row.id,
      locationId: row.locationId,
      title: row.title,
      programCode: row.programCode,
      gateLabel: row.gateLabel,
      kind: row.kind,
      creditWeight: row.creditWeight,
      capacity: row.capacity,
      visibility: row.visibility,
    }));
    return { status: 200, body: offline({ templates }) };
  }
  if (input.method === 'POST' && head === 'occurrences') {
    const from = String(input.body.from || '');
    const through = String(input.body.through || '');
    daySpan(from, through);
    const sessions = api.generate(api.sampleSeries(), [], Array.isArray(input.body.closures) ? input.body.closures : [], from, through);
    return { status: 200, body: offline({ sessions }) };
  }
  if (input.method === 'POST' && head === 'bookings') {
    const person = input.body.person;
    const session = input.body.session;
    if (!person || typeof person !== 'object' || !session || typeof session !== 'object') {
      throw new CrmError(400, 'bad_booking', 'Send a person and a session.');
    }
    const decision = api.evaluateBooking({
      person,
      session,
      bookings: Array.isArray(input.body.bookings) ? input.body.bookings : [],
      sessions: Array.isArray(input.body.sessions) ? input.body.sessions : [session],
      now: String(input.body.now || ''),
      staff: input.body.staff && typeof input.body.staff === 'object' ? input.body.staff : null,
      waitlist: input.body.waitlist === true,
    });
    return { status: decision.ok ? 200 : 409, body: offline({ decision }) };
  }
  if (input.method === 'POST' && head === 'credits') {
    const program = String(input.body.program || '');
    if (!program) throw new CrmError(400, 'bad_program', 'Send a program.');
    const visits = Array.isArray(input.body.visits) ? input.body.visits : [];
    const credits = api.rankCredits(visits, program);
    const requirement = input.body.requirement;
    const progress = requirement && typeof requirement === 'object'
      ? api.rankProgress({
        credits,
        minCredits: Number((requirement as { minCredits?: unknown }).minCredits),
        minDays: Number((requirement as { minDays?: unknown }).minDays),
        lastPromotionOn: String((requirement as { lastPromotionOn?: unknown }).lastPromotionOn || ''),
        asOf: String(input.body.asOf || ''),
      })
      : null;
    return { status: 200, body: offline({ credits, progress }) };
  }
  if (input.method === 'GET' && head === 'ready') {
    const asOf = input.search?.get('asOf') || '2026-12-01';
    if (!DAY.test(asOf)) throw new CrmError(400, 'bad_date', 'Use a date.');
    const people = api.readyPeople(api.sampleRoster(), asOf).map(row => ({
      id: row.person.id,
      name: row.person.first + ' ' + row.person.last,
      belt: row.person.belt,
      credits: row.progress.credits,
      minCredits: row.progress.minCredits,
    }));
    return { status: 200, body: offline({ people, asOf }) };
  }
  throw new CrmError(404, 'not_found', 'Not found.');
}
