/**
 * Staff Add/Edit/Delete Event (events-admin). DB-free and network-free.
 *
 * Proves the three claims the feature makes:
 *   - The dashboard form maps 1:1 onto the events columns (type folds to the base
 *     check-set, location '' / 'all' = company-wide null, times, featured,
 *     hidden-from-students, GymDesk link), and bad fields are rejected.
 *   - EVENTS_WRITE_ENABLED off ⇒ create/edit/delete PREVIEW (persisted:false) and
 *     issue NO insert/update/delete SQL; on ⇒ they persist to the events table.
 *   - Staff/admin only; a guardian is refused. No registration/charge SQL is ever
 *     issued, and every response carries charges:false.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeAdminEvent,
  eventsWriteEnabled,
  handleEventsAdmin,
  isEventsAdminPath,
} from '../src/events-admin.ts';
import type { SqlPool } from '../src/query.ts';
import type { Actor } from '../src/auth.ts';
import { CrmError } from '../src/errors.ts';

const admin: Actor = {
  role: 'admin', email: 'mike@example.com', locationIds: [], familyIds: [],
  memberId: null, canFinance: true, exp: 9999999999,
};
const staff: Actor = {
  role: 'staff', email: 'lead@example.com', locationIds: ['waunakee'], familyIds: [],
  memberId: null, canFinance: false, exp: 9999999999,
};
const guardian: Actor = {
  role: 'guardian', email: 'parent@example.com', locationIds: [], familyIds: ['fam1'],
  memberId: null, canFinance: false, exp: 9999999999,
};

const UUID = '00000000-0000-4000-8000-000000000abc';

function baseForm(extra: Record<string, unknown> = {}) {
  return {
    name: 'Summer Camp',
    eventType: 'Summer Camp',
    locationId: 'goninjaW',
    startsOn: '2027-06-14',
    endsOn: '2027-06-18',
    startTime: '09:00',
    endTime: '15:00',
    description: 'A sample week. Nothing is charged.',
    featured: true,
    hiddenFromStudents: false,
    photoUrl: 'https://example.com/banner.jpg',
    capacity: 24,
    ...extra,
  };
}

// ===========================================================================
// Part A — pure validation + mapping
// ===========================================================================

test('normalizeAdminEvent maps the dashboard form onto the events columns', () => {
  const e = normalizeAdminEvent(baseForm());
  assert.equal(e.name, 'Summer Camp');
  assert.equal(e.eventType, 'camp'); // summer_camp folds to the base camp kind
  assert.equal(e.portalKind, 'summer_camp');
  assert.equal(e.locationId, 'goninjaW');
  assert.equal(e.brand, 'goninja');
  assert.equal(e.startsOn, '2027-06-14');
  assert.equal(e.endsOn, '2027-06-18');
  assert.equal(e.startTime, '09:00');
  assert.equal(e.endTime, '15:00');
  assert.equal(e.featured, true);
  assert.equal(e.hiddenFromStudents, false);
  assert.equal(e.photoUrl, 'https://example.com/banner.jpg');
  assert.equal(e.capacity, 24);
});

test('Other is a real event type and lands in the base check-constraint set', () => {
  const e = normalizeAdminEvent(baseForm({ name: 'Open gym night', eventType: 'Other', locationId: 'waunakee' }));
  assert.equal(e.portalKind, 'other');
  assert.equal(e.eventType, 'other');
  assert.equal(e.brand, 'lvlup');
});

test('event_type always lands in the base check-constraint set', () => {
  const base = ['camp', 'tournament', 'clinic', 'seminar', 'party', 'belt_test', 'pno', 'other'];
  for (const type of ['Belt test', "Parents' Night Out", 'anything weird', 'Tournament', 'Clinic']) {
    const e = normalizeAdminEvent(baseForm({ eventType: type }));
    assert.ok(base.includes(e.eventType), `${type} -> ${e.eventType}`);
  }
  assert.equal(normalizeAdminEvent(baseForm({ eventType: 'Belt test' })).eventType, 'belt_test');
  assert.equal(normalizeAdminEvent(baseForm({ eventType: "Parents' Night Out" })).eventType, 'pno');
});

test('location "" / "all" is company-wide (null location, null brand)', () => {
  for (const loc of ['', 'all', 'All', null, undefined]) {
    const e = normalizeAdminEvent(baseForm({ locationId: loc }));
    assert.equal(e.locationId, null);
    assert.equal(e.brand, null);
  }
});

test('a LVLUP school derives the lvlup brand', () => {
  assert.equal(normalizeAdminEvent(baseForm({ locationId: 'verona' })).brand, 'lvlup');
  assert.equal(normalizeAdminEvent(baseForm({ locationId: 'eastmad' })).locationId, 'eastmad');
});

test('allSchools defaults to this location only and accepts true or false', () => {
  assert.equal(normalizeAdminEvent(baseForm()).allSchools, false);
  assert.equal(normalizeAdminEvent(baseForm({ allSchools: true })).allSchools, true);
  assert.equal(normalizeAdminEvent(baseForm({ all_schools: false })).allSchools, false);
  assert.equal(normalizeAdminEvent(baseForm({ locationId: 'all' })).allSchools, true);
});

test('end date defaults to the start date and may not precede it', () => {
  const same = normalizeAdminEvent(baseForm({ endsOn: '' }));
  assert.equal(same.endsOn, same.startsOn);
  assert.throws(() => normalizeAdminEvent(baseForm({ startsOn: '2027-06-14', endsOn: '2027-06-10' })),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_end_date');
});

test('optional times validate; blanks become null', () => {
  const e = normalizeAdminEvent(baseForm({ startTime: '', endTime: '', photoUrl: '' }));
  assert.equal(e.startTime, null);
  assert.equal(e.endTime, null);
  assert.equal(e.photoUrl, null);
  assert.throws(() => normalizeAdminEvent(baseForm({ startTime: '25:00' })),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_time');
});

test('bad name, bad date, and bad location are rejected', () => {
  assert.throws(() => normalizeAdminEvent(baseForm({ name: 'x' })),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_name');
  assert.throws(() => normalizeAdminEvent(baseForm({ name: 'Call 608-555-0100 now' })),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_name');
  assert.throws(() => normalizeAdminEvent(baseForm({ startsOn: 'June 1' })),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_date');
  assert.throws(() => normalizeAdminEvent(baseForm({ locationId: 'nowhere' })),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_location');
});

test('a non-boolean featured / hidden flag is rejected', () => {
  assert.throws(() => normalizeAdminEvent(baseForm({ featured: 'yes' })),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_featured');
  assert.throws(() => normalizeAdminEvent(baseForm({ hiddenFromStudents: 1 })),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_hidden');
});

test('eventsWriteEnabled is true only for the string "1"', () => {
  assert.equal(eventsWriteEnabled({ EVENTS_WRITE_ENABLED: '1' }), true);
  assert.equal(eventsWriteEnabled({ EVENTS_WRITE_ENABLED: '0' }), false);
  assert.equal(eventsWriteEnabled({}), false);
  assert.equal(eventsWriteEnabled(undefined), false);
});

test('isEventsAdminPath matches only the admin event path', () => {
  assert.equal(isEventsAdminPath(['v1', 'events', 'admin']), true);
  assert.equal(isEventsAdminPath(['v1', 'events', 'admin', UUID]), true);
  assert.equal(isEventsAdminPath(['v1', 'events']), false);
  assert.equal(isEventsAdminPath(['v1', 'events', 'gnw-summer-camp']), false);
});

// ===========================================================================
// Part B — the handler, through an in-memory pg mock
// ===========================================================================

type EventRow = Record<string, unknown> & { id: string };
type MockState = {
  events: Map<string, EventRow>;
  inserts: number;
  updates: number;
  deletes: number;
  tierInserts: number;
  forbiddenSql: number; // any registration/charge statement would bump this
};

function makePool(seed: EventRow[] = [], goNinjaSells: EventRow[] = []): { pool: SqlPool; state: MockState } {
  let seq = 0;
  const state: MockState = { events: new Map(), inserts: 0, updates: 0, deletes: 0, tierInserts: 0, forbiddenSql: 0 };
  for (const row of seed) state.events.set(row.id, row);

  const run = async (text: string, params: unknown[] = []) => {
    const sql = text.replace(/\s+/g, ' ').trim().toLowerCase();

    // Guard: nothing here may touch a registration or charge path.
    if (/\b(bookings|event_registrations|registrations|charges?|payment|authorize|invoice|billing)\b/.test(sql)) {
      state.forbiddenSql++;
      return { rows: [], rowCount: 0 };
    }

    if (sql.startsWith('select id, location_id, name, event_type')) {
      return { rows: [...state.events.values()], rowCount: state.events.size };
    }

    if (sql === 'begin' || sql === 'commit' || sql === 'rollback') return { rows: [], rowCount: 0 };

    if (sql.startsWith('select all_schools, location_id, name')) {
      const row = state.events.get(String(params[0]));
      return row ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (sql.startsWith('select location_id, book_weeks_on')) return { rows: goNinjaSells, rowCount: goNinjaSells.length };

    // Slug uniqueness probe (resolveUniqueSlug).
    if (sql.startsWith('select id, slug from events where slug')) {
      const base = params[0] as string;
      const rows = [...state.events.values()]
        .filter(r => typeof r.slug === 'string' && (r.slug === base || String(r.slug).startsWith(base + '-')))
        .map(r => ({ id: r.id, slug: r.slug }));
      return { rows, rowCount: rows.length };
    }

    if (sql.startsWith('insert into events')) {
      state.inserts++;
      const id = '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
      // slug is the last param before the literal published/registered.
      state.events.set(id, { id, params, slug: params[params.length - 1] });
      return { rows: [{ id }], rowCount: 1 };
    }

    if (sql.startsWith('update events set')) {
      state.updates++;
      const id = params[0] as string;
      const exists = state.events.has(id);
      if (exists) state.events.set(id, { id, params, slug: params[params.length - 1] });
      return { rows: [], rowCount: exists ? 1 : 0 };
    }

    if (sql.startsWith('select id, name from event_price_tiers')) return { rows: [], rowCount: 0 };

    if (sql.startsWith('insert into event_price_tiers')) {
      state.tierInserts++;
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith('delete from events')) {
      state.deletes++;
      const id = params[0] as string;
      const existed = state.events.delete(id);
      return { rows: [], rowCount: existed ? 1 : 0 };
    }

    throw new Error('unexpected SQL: ' + sql);
  };

  const pool: SqlPool = {
    query: run as SqlPool['query'],
    connect: async () => ({ query: run as SqlPool['query'], release() {} }),
  };
  return { pool, state };
}

const OFF = { EVENTS_WRITE_ENABLED: '0' };
const ON = { EVENTS_WRITE_ENABLED: '1' };

test('a guardian is refused (403) regardless of the flag', async () => {
  const { pool, state } = makePool();
  await assert.rejects(
    handleEventsAdmin({ method: 'POST', parts: ['v1', 'events', 'admin'], actor: guardian, body: baseForm(), pool, env: ON }),
    (err: unknown) => err instanceof CrmError && err.status === 403,
  );
  assert.equal(state.inserts, 0, 'no write for a non-staff actor');
});

test('missing actor is unauthorized (401)', async () => {
  const { pool } = makePool();
  await assert.rejects(
    handleEventsAdmin({ method: 'POST', parts: ['v1', 'events', 'admin'], actor: null, body: baseForm(), pool, env: ON }),
    (err: unknown) => err instanceof CrmError && err.status === 401,
  );
});

test('POST with the flag OFF previews (persisted:false) and inserts nothing', async () => {
  const { pool, state } = makePool();
  const res = await handleEventsAdmin({ method: 'POST', parts: ['v1', 'events', 'admin'], actor: staff, body: baseForm(), pool, env: OFF });
  assert.equal(res.status, 200);
  const body = res.body as any;
  assert.equal(body.persisted, false);
  assert.equal(body.charges, false);
  assert.equal(body.event.eventType, 'camp');
  assert.equal(body.event.id, null);
  assert.equal(state.inserts, 0, 'preview persists nothing');
  assert.equal(state.forbiddenSql, 0);
});

test('POST with the flag ON inserts into events and returns the id', async () => {
  const { pool, state } = makePool();
  const res = await handleEventsAdmin({ method: 'POST', parts: ['v1', 'events', 'admin'], actor: admin, body: baseForm({ locationId: 'waunakee' }), pool, env: ON });
  assert.equal(res.status, 201);
  const body = res.body as any;
  assert.equal(body.persisted, true);
  assert.equal(body.charges, false);
  assert.ok(body.event.id, 'an id is returned');
  assert.equal(body.event.published, false, 'a staff-created event is never auto-published');
  assert.equal(body.event.slug, 'summer-camp-2027-06-14', 'a public slug is minted');
  assert.equal(body.event.publicUrl, 'https://lvlupma.com/events/summer-camp-2027-06-14');
  assert.equal(state.inserts, 1);
  assert.equal(state.events.size, 1);
  assert.equal(state.forbiddenSql, 0, 'no registration/charge SQL issued');
});

test('a second event with the same name+date gets a unique slug (-2)', async () => {
  const { pool } = makePool();
  const first = await handleEventsAdmin({ method: 'POST', parts: ['v1', 'events', 'admin'], actor: admin, body: baseForm({ name: 'Open Mat', locationId: 'waunakee', startsOn: '2027-02-01', endsOn: '2027-02-01' }), pool, env: ON });
  const second = await handleEventsAdmin({ method: 'POST', parts: ['v1', 'events', 'admin'], actor: admin, body: baseForm({ name: 'Open Mat', locationId: 'waunakee', startsOn: '2027-02-01', endsOn: '2027-02-01' }), pool, env: ON });
  assert.equal((first.body as any).event.slug, 'open-mat-2027-02-01');
  assert.equal((second.body as any).event.slug, 'open-mat-2027-02-01-2');
});

test('a Go Ninja camp gets no slug and no link while goninja.net sells it, and one like any event until then', async () => {
  const slug = 'summer-camp-2027-06-14';
  for (const [sells, want] of [[true, [null, '']], [false, [slug, `https://lvlupma.com/events/${slug}`]]] as const) {
    const { pool, state } = makePool([], sells ? [{ id: 'goninjaW', location_id: 'goninjaW', book_weeks_on: true }] : []);
    const { event } = (await handleEventsAdmin({ method: 'POST', parts: ['v1', 'events', 'admin'], actor: admin, body: baseForm(), pool, env: ON })).body as any;
    assert.deepEqual([event.slug, event.publicUrl], want);
    for (const row of state.events.values()) assert.equal(row.slug, want[0]);
  }
});

test('price tiers: validate, map, and persist', async () => {
  const tiers = [
    { name: 'Early bird', amountCents: 9000, sort: 0 },
    { name: 'Regular', amountCents: 12000, sort: 1 },
    { name: 'Spectator', amountCents: 0, memberOnly: false, capacity: 50, sort: 2 },
  ];
  // Preview maps them without persisting.
  const prev = normalizeAdminEvent(baseForm({ tiers }));
  assert.equal(prev.tiers.length, 3);
  assert.equal(prev.tiers[0].name, 'Early bird');
  assert.equal(prev.tiers[0].amountCents, 9000);
  assert.equal(prev.tiers[2].capacity, 50);

  const { pool, state } = makePool();
  const res = await handleEventsAdmin({ method: 'POST', parts: ['v1', 'events', 'admin'], actor: admin, body: baseForm({ tiers }), pool, env: ON });
  assert.deepEqual((res.body as any).event.tiers.map((t: any) => t.name), ['Early bird', 'Regular', 'Spectator']);

  assert.equal(state.tierInserts, 3, 'one insert per tier');
  assert.equal(state.forbiddenSql, 0);
});

test('a tier with a negative price is rejected', () => {
  assert.throws(() => normalizeAdminEvent(baseForm({ tiers: [{ name: 'Bad', amountCents: -1 }] })),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_tier_amount');
  assert.throws(() => normalizeAdminEvent(baseForm({ tiers: [{ name: '', amountCents: 100 }] })),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_tier_name');
});

test('spotsDisplay defaults to precise and accepts the four modes; anything else is rejected', () => {
  assert.equal(normalizeAdminEvent(baseForm()).spotsDisplay, 'precise');
  for (const mode of ['precise', 'half', 'limited', 'none']) {
    assert.equal(normalizeAdminEvent(baseForm({ spotsDisplay: mode })).spotsDisplay, mode);
  }
  assert.throws(() => normalizeAdminEvent(baseForm({ spotsDisplay: 'invisible' })),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_spots_display');
});

test('PATCH with the flag ON updates the row; OFF previews only', async () => {
  const seeded: EventRow = { id: UUID };
  const on = makePool([seeded]);
  const resOn = await handleEventsAdmin({
    method: 'PATCH', parts: ['v1', 'events', 'admin', UUID], actor: admin,
    body: baseForm({ name: 'Summer Camp (Week 1)' }), pool: on.pool, env: ON,
  });
  assert.equal(resOn.status, 200);
  assert.equal((resOn.body as any).persisted, true);
  assert.equal(on.state.updates, 1);

  const off = makePool([seeded]);
  const resOff = await handleEventsAdmin({
    method: 'PATCH', parts: ['v1', 'events', 'admin', UUID], actor: admin,
    body: baseForm({ name: 'Summer Camp (Week 1)' }), pool: off.pool, env: OFF,
  });
  assert.equal((resOff.body as any).persisted, false);
  assert.equal(off.state.updates, 0, 'preview updates nothing');
});

test('PATCH an unknown id with the flag ON is 404', async () => {
  const { pool } = makePool();
  await assert.rejects(
    handleEventsAdmin({ method: 'PATCH', parts: ['v1', 'events', 'admin', UUID], actor: admin, body: baseForm(), pool, env: ON }),
    (err: unknown) => err instanceof CrmError && err.status === 404,
  );
});

test('DELETE is staff-scoped: ON removes the row, OFF previews only', async () => {
  const seeded: EventRow = { id: UUID };
  const on = makePool([seeded]);
  const resOn = await handleEventsAdmin({ method: 'DELETE', parts: ['v1', 'events', 'admin', UUID], actor: admin, body: {}, pool: on.pool, env: ON });
  assert.equal((resOn.body as any).deleted, true);
  assert.equal((resOn.body as any).charges, false);
  assert.equal(on.state.deletes, 1);
  assert.equal(on.state.events.size, 0);

  const off = makePool([seeded]);
  const resOff = await handleEventsAdmin({ method: 'DELETE', parts: ['v1', 'events', 'admin', UUID], actor: admin, body: {}, pool: off.pool, env: OFF });
  assert.equal((resOff.body as any).deleted, false);
  assert.equal(off.state.deletes, 0, 'preview deletes nothing');

  await assert.rejects(
    handleEventsAdmin({ method: 'DELETE', parts: ['v1', 'events', 'admin', UUID], actor: guardian, body: {}, pool: off.pool, env: ON }),
    (err: unknown) => err instanceof CrmError && err.status === 403,
  );
});

test('GET list: OFF returns the sample preview, ON reads the events table', async () => {
  const off = makePool();
  const resOff = await handleEventsAdmin({ method: 'GET', parts: ['v1', 'events', 'admin'], actor: staff, body: {}, pool: off.pool, env: OFF });
  const offBody = resOff.body as any;
  assert.equal(offBody.persisted, false);
  assert.ok(Array.isArray(offBody.events) && offBody.events.length > 0, 'sample events listed');

  const on = makePool([{ id: UUID, name: 'Persisted camp', location_id: 'goninjaW', starts_on: '2027-06-14' }]);
  const resOn = await handleEventsAdmin({ method: 'GET', parts: ['v1', 'events', 'admin'], actor: staff, body: {}, pool: on.pool, env: ON });
  const onBody = resOn.body as any;
  assert.equal(onBody.persisted, true);
  assert.equal(onBody.events.length, 1);
  assert.equal(onBody.events[0].id, UUID);
});

test('an unsupported method is 405', async () => {
  const { pool } = makePool();
  await assert.rejects(
    handleEventsAdmin({ method: 'PUT', parts: ['v1', 'events', 'admin'], actor: admin, body: {}, pool, env: ON }),
    (err: unknown) => err instanceof CrmError && err.status === 405,
  );
});
