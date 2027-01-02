/**
 * Home-school class scoping and event all_schools visibility.
 * DB-free: an in-memory mock stands in for members, class_sessions, and events.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '../src/auth.ts';
import type { Sql, SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import {
  eventIsAllSchools,
  memberCanSeeEvent,
  memberAtHomeSchool,
} from '../src/home-school.ts';
import {
  bookFamilyForClass,
  handleFamilyBooking,
  listFamilyEvents,
  listFamilySchedule,
  registerFamilyForEvent,
} from '../src/family-booking.ts';
import { bookClassSeat } from '../src/booking-capacity.ts';
import { handleEventsAdmin, normalizeAdminEvent } from '../src/events-admin.ts';

const FAM = '00000000-0000-4000-9000-0000000000f1';
const WAUNAKEE_KID = '00000000-0000-4000-9000-000000000011';
const VERONA_KID = '00000000-0000-4000-9000-000000000012';
const EAST_KID = '00000000-0000-4000-9000-000000000013';
const DEFOREST_KID = '00000000-0000-4000-9000-000000000014';
const OUTSIDER = '00000000-0000-4000-9000-0000000000aa';
const WAUNAKEE_SESSION = '00000000-0000-4000-9000-000000000021';
const VERONA_SESSION = '00000000-0000-4000-9000-000000000022';
const LOCAL_EVENT = '00000000-0000-4000-9000-000000000031';
const ALL_EVENT = '00000000-0000-4000-9000-000000000032';
const LEGACY_EVENT = '00000000-0000-4000-9000-000000000033';
const PORTAL_EVENT = '00000000-0000-4000-9000-000000000034';

type Member = { id: string; family_id: string | null; first_name: string; last_name: string; location_id: string };
type Session = { id: string; location_id: string; title: string; capacity: number; waitlist_capacity: number; status: string; starts_at: string; program: string };
type EventRow = Record<string, unknown> & { id: string };

function guardian(): Actor {
  return { role: 'guardian', email: 'parent@example.test', locationIds: [], familyIds: [FAM], memberId: null, canFinance: false, exp: Math.floor(Date.now() / 1000) + 3600 };
}

function staff(): Actor {
  return { role: 'admin', email: 'mike@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}

function makeMock() {
  const members = new Map<string, Member>();
  const sessions = new Map<string, Session>();
  const events = new Map<string, EventRow>();
  const access = new Map<string, Set<string>>();
  const bookings: Array<{ id: string; session_id: string; member_id: string; status: string }> = [];
  const empty = { rows: [] as Record<string, unknown>[], rowCount: 0 };
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');

  const query = async (text: string, params: unknown[] = []) => {
    const q = text.replace(/\s+/g, ' ').trim().toLowerCase();
    if (q.includes('/* class-access */')) return { rows: [], rowCount: 0 }; // classes are not limited here
    if (q === 'begin' || q === 'commit' || q === 'rollback') return empty;
    if (q.includes('registration-eligibility')) {
      const member = members.get(String(params[0]));
      return {
        rows: [{
          member_id: String(params[0]),
          family_id: member?.family_id || FAM,
          location_id: member?.location_id || 'waunakee',
          member_status: 'active',
          memberships: [],
          profiles: [],
          obligations: [],
        }],
        rowCount: 1,
      };
    }
    if (q.includes('from members where family_id = any')) {
      const fams = (params[0] as string[]) || [];
      const rows = [...members.values()].filter(m => m.family_id && fams.includes(m.family_id));
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from members where id =')) {
      const m = members.get(String(params[0]));
      return m ? { rows: [{ ...m, family_id: m.family_id, location_id: m.location_id }], rowCount: 1 } : empty;
    }
    if (q.includes('from class_sessions s') && q.includes('location_id = any')) {
      const schools = (params[0] as string[]) || [];
      const rows = [...sessions.values()]
        .filter(s => schools.includes(s.location_id) && s.status === 'scheduled')
        .map(s => ({
          ...s,
          booked_count: bookings.filter(b => b.session_id === s.id && b.status === 'booked').length,
          waitlist_count: bookings.filter(b => b.session_id === s.id && b.status === 'waitlist').length,
        }));
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from class_sessions where id =')) {
      const s = sessions.get(String(params[0]));
      return s
        ? { rows: [{ id: s.id, location_id: s.location_id, capacity: s.capacity, waitlist_capacity: s.waitlist_capacity, status: s.status, starts_at: s.starts_at, cancel_cutoff_min: 120 }], rowCount: 1 }
        : empty;
    }
    if (q.includes('/* location-grant')) return empty;
    if (q.includes('membership_location_access') && q.includes('as ok')) {
      const schools = access.get(String(params[0])) || new Set<string>();
      return { rows: [{ ok: schools.has(String(params[1])) }], rowCount: 1 };
    }
    if (q.includes('select member_id, status from bookings') && q.includes('member_id = any')) {
      const ids = (params[1] as string[]) || [];
      const rows = bookings.filter(b => b.session_id === String(params[0]) && ids.includes(b.member_id)).map(b => ({ member_id: b.member_id }));
      return { rows, rowCount: rows.length };
    }
    // Staff marked nobody here "Did not come".
    if (q.includes("status = 'no_show' or (")) return { rows: [], rowCount: 0 };
    if (q.includes('from bookings where session_id') && q.includes('and member_id =')) {
      const held = bookings.find(b => b.session_id === String(params[0]) && b.member_id === String(params[1]));
      return held ? { rows: [{ id: held.id, status: held.status }], rowCount: 1 } : empty;
    }
    if (q.includes('from bookings where session_id') && q.includes("status = 'booked'")) {
      return { rows: [{ n: bookings.filter(b => b.session_id === String(params[0]) && b.status === 'booked').length }], rowCount: 1 };
    }
    if (q.includes('from bookings where session_id') && q.includes("status = 'waitlist'")) {
      return { rows: [{ n: bookings.filter(b => b.session_id === String(params[0]) && b.status === 'waitlist').length }], rowCount: 1 };
    }
    if (q.includes('insert into bookings')) {
      const row = { id: uuid(), session_id: String(params[0]), member_id: String(params[1]), status: String(params[2]) };
      bookings.push(row);
      return { rows: [{ id: row.id, status: row.status }], rowCount: 1 };
    }
    if (q.includes('from events where published')) {
      const rows = [...events.values()].filter(e => e.published === true);
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from events where id =')) {
      const e = events.get(String(params[0]));
      return e ? { rows: [{ ...e }], rowCount: 1 } : empty;
    }
    if (q.includes('from event_price_tiers')) return empty;
    if (q.includes('hold-window')) return { rows: [{ n: 0, checkin_override: false }], rowCount: 1 };
    if (q.includes('from recurring_billing_config')) return { rows: [{ enabled: false, dry_run: true }], rowCount: 1 };
    if (q.includes('from gymdesk_settings') || q.includes('from gn_settings')) return empty;
    if (q.includes('from event_registrations')) return empty;
    if (/payment_splits|payer_payment_methods/.test(text)) return { rows: [], rowCount: 0 }; // no split payments here
    throw new Error('unexpected SQL: ' + text);
  };

  const client: Sql = { query };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return {
    pool,
    bookings,
    addMember(m: Member) {
      members.set(m.id, m);
      access.set(m.id, new Set([m.location_id]));
    },
    grant(memberId: string, school: string) {
      const set = access.get(memberId) || new Set<string>();
      set.add(school);
      access.set(memberId, set);
    },
    addSession(s: Session) { sessions.set(s.id, s); },
    addEvent(e: EventRow) { events.set(e.id, e); },
  };
}

function seedHousehold(mock: ReturnType<typeof makeMock>) {
  mock.addMember({ id: WAUNAKEE_KID, family_id: FAM, first_name: 'Riley', last_name: 'Sample', location_id: 'waunakee' });
  mock.addMember({ id: VERONA_KID, family_id: FAM, first_name: 'Blake', last_name: 'Sample', location_id: 'verona' });
  mock.addMember({ id: EAST_KID, family_id: FAM, first_name: 'Parker', last_name: 'Sample', location_id: 'eastmad' });
  mock.addMember({ id: DEFOREST_KID, family_id: FAM, first_name: 'Quinn', last_name: 'Sample', location_id: 'deforest' });
  mock.addMember({ id: OUTSIDER, family_id: '00000000-0000-4000-9000-0000000000ff', first_name: 'Nope', last_name: 'Else', location_id: 'verona' });
  mock.addSession({
    id: WAUNAKEE_SESSION, location_id: 'waunakee', title: 'Waunakee Tigers', capacity: 10, waitlist_capacity: 4,
    status: 'scheduled', starts_at: '2027-06-15T18:00:00.000Z', program: 'taekwondo',
  });
  mock.addSession({
    id: VERONA_SESSION, location_id: 'verona', title: 'Verona Beginner', capacity: 10, waitlist_capacity: 4,
    status: 'scheduled', starts_at: '2027-06-15T19:00:00.000Z', program: 'taekwondo',
  });
}

function seedEvents(mock: ReturnType<typeof makeMock>) {
  mock.addEvent({
    id: LOCAL_EVENT, slug: 'waunakee-clinic', name: 'Waunakee clinic', brand: 'lvlup', location_id: 'waunakee',
    event_type: 'clinic', starts_on: '2027-06-20', ends_on: '2027-06-20', start_time: '10:00', end_time: '12:00',
    description: 'Host school only.', capacity: 20, registered: 0, member_price_cents: 0, non_member_price_cents: 0,
    published: true, spots_display: 'precise', all_schools: false, show_in_lvlup_member_portal: false,
  });
  mock.addEvent({
    id: ALL_EVENT, slug: 'all-lvlup-night', name: 'All LVLUP night', brand: 'lvlup', location_id: 'waunakee',
    event_type: 'clinic', starts_on: '2027-06-21', ends_on: '2027-06-21', start_time: '18:00', end_time: '20:00',
    description: 'Hosted at Waunakee, open to every LVLUP school.', capacity: 40, registered: 0,
    member_price_cents: 0, non_member_price_cents: 0, published: true, spots_display: 'precise',
    all_schools: true, show_in_lvlup_member_portal: false,
  });
  mock.addEvent({
    id: LEGACY_EVENT, slug: 'legacy-all', name: 'Legacy company event', brand: 'lvlup', location_id: null,
    event_type: 'other', starts_on: '2027-06-22', ends_on: '2027-06-22', start_time: '09:00', end_time: '10:00',
    description: 'Null location is all-schools.', capacity: 10, registered: 0, member_price_cents: 0,
    non_member_price_cents: 0, published: true, spots_display: 'precise', all_schools: false,
    show_in_lvlup_member_portal: false,
  });
  mock.addEvent({
    id: PORTAL_EVENT, slug: 'gnw-camp', name: 'Go Ninja camp', brand: 'goninja', location_id: 'goninjaW',
    event_type: 'camp', starts_on: '2027-06-23', ends_on: '2027-06-23', start_time: '09:00', end_time: '15:00',
    description: 'Shown in the LVLUP portal.', capacity: 16, registered: 0, member_price_cents: 0,
    non_member_price_cents: 0, published: true, spots_display: 'precise', all_schools: false,
    show_in_lvlup_member_portal: true,
  });
}

test('home-school helpers treat a matching location as eligible and all_schools as brand-wide', () => {
  assert.equal(memberAtHomeSchool('waunakee', 'waunakee'), true);
  assert.equal(memberAtHomeSchool('verona', 'waunakee'), false);
  assert.equal(eventIsAllSchools({ all_schools: true, location_id: 'waunakee' }), true);
  assert.equal(eventIsAllSchools({ all_schools: false, location_id: null }), true);
  assert.equal(eventIsAllSchools({ all_schools: false, location_id: 'waunakee' }), false);
  assert.equal(memberCanSeeEvent({ locationId: 'verona' }, { location_id: 'waunakee', all_schools: false, brand: 'lvlup' }), false);
  assert.equal(memberCanSeeEvent({ locationId: 'verona' }, { location_id: 'waunakee', all_schools: true, brand: 'lvlup' }), true);
  assert.equal(memberCanSeeEvent({ locationId: 'waunakee' }, { location_id: 'goninjaW', all_schools: false, brand: 'goninja', show_in_lvlup_member_portal: true }), true);
});

test('GET /v1/family/schedule without memberId returns household schools and eligibleMemberIds', async () => {
  const mock = makeMock();
  seedHousehold(mock);
  const body = await listFamilySchedule(mock.pool, guardian(), new URLSearchParams('from=2027-06-01&to=2027-06-30')) as {
    sessions: Array<{ id: string; locationId: string; eligibleMemberIds: string[] }>;
  };
  const waunakee = body.sessions.find(row => row.id === WAUNAKEE_SESSION);
  const verona = body.sessions.find(row => row.id === VERONA_SESSION);
  assert.ok(waunakee);
  assert.ok(verona);
  assert.equal(waunakee!.locationId, 'waunakee');
  assert.deepEqual(waunakee!.eligibleMemberIds, [WAUNAKEE_KID]);
  assert.deepEqual(verona!.eligibleMemberIds, [VERONA_KID]);
});

test('GET /v1/family/schedule?memberId= scopes to that member home school', async () => {
  const mock = makeMock();
  seedHousehold(mock);
  const body = await listFamilySchedule(
    mock.pool,
    guardian(),
    new URLSearchParams('from=2027-06-01&to=2027-06-30&memberId=' + WAUNAKEE_KID),
  ) as { sessions: Array<{ id: string; locationId: string; eligibleMemberIds: string[] }> };
  assert.equal(body.sessions.some(row => row.id === WAUNAKEE_SESSION), true);
  assert.equal(body.sessions.some(row => row.id === VERONA_SESSION), false);
  assert.deepEqual(body.sessions.find(row => row.id === WAUNAKEE_SESSION)!.eligibleMemberIds, [WAUNAKEE_KID]);
});

test('GET /v1/family/schedule rejects a memberId outside the household', async () => {
  const mock = makeMock();
  seedHousehold(mock);
  await assert.rejects(
    () => listFamilySchedule(mock.pool, guardian(), new URLSearchParams('memberId=' + OUTSIDER)),
    (err: unknown) => err instanceof CrmError && err.status === 404,
  );
});

test('mixed household cannot book a sibling school class', async () => {
  const mock = makeMock();
  seedHousehold(mock);
  mock.grant(VERONA_KID, 'waunakee'); // a family grant must not open the sibling school
  await assert.rejects(
    () => bookFamilyForClass(mock.pool, { BOOKING_ENABLED: '0' }, { actor: guardian(), sessionId: WAUNAKEE_SESSION, memberIds: [VERONA_KID] }),
    (err: unknown) => err instanceof CrmError && err.status === 403 && err.code === 'wrong_school',
  );
  await assert.rejects(
    () => bookClassSeat(mock.pool, guardian(), { sessionId: WAUNAKEE_SESSION, memberId: VERONA_KID }, { BOOKING_ENABLED: '1' }),
    (err: unknown) => err instanceof CrmError && err.status === 403 && err.code === 'wrong_school',
  );
  const ok = await bookFamilyForClass(mock.pool, { BOOKING_ENABLED: '0' }, { actor: guardian(), sessionId: WAUNAKEE_SESSION, memberIds: [WAUNAKEE_KID] });
  assert.equal(ok.results[0].result, 'booked');
});

test('location-only events stay hidden and unbookable at other schools', async () => {
  const mock = makeMock();
  seedHousehold(mock);
  seedEvents(mock);
  const listed = await listFamilyEvents(mock.pool, guardian(), new URLSearchParams('memberId=' + VERONA_KID)) as {
    events: Array<{ id: string; allSchools: boolean; locationId: string | null }>;
  };
  assert.equal(listed.events.some(row => row.id === LOCAL_EVENT), false);
  await assert.rejects(
    () => registerFamilyForEvent(mock.pool, {}, { actor: guardian(), eventId: LOCAL_EVENT, memberIds: [VERONA_KID] }),
    (err: unknown) => err instanceof CrmError && err.status === 403 && err.code === 'wrong_school',
  );
  const home = await registerFamilyForEvent(mock.pool, {}, { actor: guardian(), eventId: LOCAL_EVENT, memberIds: [WAUNAKEE_KID] });
  assert.equal(home.results[0].result, 'registered');
});

test('all_schools events stay hosted at one venue and open to all four LVLUP schools', async () => {
  const mock = makeMock();
  seedHousehold(mock);
  seedEvents(mock);
  for (const memberId of [WAUNAKEE_KID, VERONA_KID, EAST_KID, DEFOREST_KID]) {
    const listed = await listFamilyEvents(mock.pool, guardian(), new URLSearchParams('memberId=' + memberId)) as {
      events: Array<{ id: string; allSchools: boolean; locationId: string | null }>;
    };
    const row = listed.events.find(event => event.id === ALL_EVENT);
    assert.ok(row, memberId + ' should see the all-schools event');
    assert.equal(row!.allSchools, true);
    assert.equal(row!.locationId, 'waunakee');
    const booked = await registerFamilyForEvent(mock.pool, {}, { actor: guardian(), eventId: ALL_EVENT, memberIds: [memberId] });
    assert.equal(booked.results[0].result, 'registered');
  }
  const legacy = await listFamilyEvents(mock.pool, guardian(), new URLSearchParams('memberId=' + EAST_KID)) as {
    events: Array<{ id: string; allSchools: boolean }>;
  };
  assert.equal(legacy.events.some(row => row.id === LEGACY_EVENT && row.allSchools), true);
});

test('GET /v1/family/events includes portal-flagged Go Ninja camps for LVLUP members', async () => {
  const mock = makeMock();
  seedHousehold(mock);
  seedEvents(mock);
  const listed = await handleFamilyBooking({
    method: 'GET',
    parts: ['v1', 'family', 'events'],
    search: new URLSearchParams('memberId=' + WAUNAKEE_KID),
    body: {},
    actor: guardian(),
    pool: mock.pool,
    env: {},
  });
  const events = (listed.body as { events: Array<{ id: string }> }).events;
  assert.equal(events.some(row => row.id === PORTAL_EVENT), true);
  assert.equal(events.some(row => row.id === LOCAL_EVENT), true);
});

test('staff events-admin create and update persist allSchools true and false', async () => {
  assert.equal(normalizeAdminEvent({
    name: 'Open mat', eventType: 'Clinic', locationId: 'waunakee', startsOn: '2027-03-01',
  }).allSchools, false);
  assert.equal(normalizeAdminEvent({
    name: 'Open mat', eventType: 'Clinic', locationId: 'waunakee', startsOn: '2027-03-01', allSchools: true,
  }).allSchools, true);

  const events = new Map<string, Record<string, unknown>>();
  let seq = 0;
  const query = async (text: string, params: unknown[] = []) => {
      const sql = text.replace(/\s+/g, ' ').trim().toLowerCase();
      if (['begin', 'commit', 'rollback'].includes(sql)) return { rows: [], rowCount: 0 };
      if (sql.startsWith('select id, slug from events')) return { rows: [], rowCount: 0 };
      if (sql.startsWith('select all_schools, location_id, name')) {
        const row = events.get(String(params[0]));
        return row ? { rows: [{ all_schools: row.all_schools, location_id: row.location_id }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      if (sql.startsWith('insert into events')) {
        const id = '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
        events.set(id, { id, all_schools: params[params.length - 3], location_id: params[0], slug: params[params.length - 1] });
        return { rows: [{ id }], rowCount: 1 };
      }
      if (sql.startsWith('update events set')) {
        const id = String(params[0]);
        if (!events.has(id)) return { rows: [], rowCount: 0 };
        events.set(id, { id, all_schools: params[params.length - 3], location_id: params[1], slug: params[params.length - 1] });
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('select id, name from event_price_tiers') || sql.startsWith('insert into event_price_tiers')) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('select id, location_id, name, event_type')) {
        return { rows: [...events.values()], rowCount: events.size };
      }
      if (/payment_splits|payer_payment_methods/.test(sql)) return { rows: [], rowCount: 0 }; // no split payments here
      throw new Error('unexpected SQL: ' + sql);
  };
  const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as SqlPool;

  const created = await handleEventsAdmin({
    method: 'POST',
    parts: ['v1', 'events', 'admin'],
    actor: staff(),
    body: { name: 'All school clinic', eventType: 'Clinic', locationId: 'waunakee', startsOn: '2027-03-01', allSchools: true },
    pool,
    env: { EVENTS_WRITE_ENABLED: '1' },
  });
  assert.equal(created.status, 201);
  assert.equal((created.body as { event: { allSchools: boolean; locationId: string } }).event.allSchools, true);
  assert.equal((created.body as { event: { locationId: string } }).event.locationId, 'waunakee');
  const id = (created.body as { event: { id: string } }).event.id;

  const updated = await handleEventsAdmin({
    method: 'PATCH',
    parts: ['v1', 'events', 'admin', id],
    actor: staff(),
    body: { name: 'All school clinic', eventType: 'Clinic', locationId: 'waunakee', startsOn: '2027-03-01', allSchools: false },
    pool,
    env: { EVENTS_WRITE_ENABLED: '1' },
  });
  assert.equal((updated.body as { event: { allSchools: boolean } }).event.allSchools, false);

  const kept = await handleEventsAdmin({
    method: 'PATCH',
    parts: ['v1', 'events', 'admin', id],
    actor: staff(),
    body: { name: 'All school clinic', eventType: 'Clinic', locationId: 'waunakee', startsOn: '2027-03-01', allSchools: true },
    pool,
    env: { EVENTS_WRITE_ENABLED: '1' },
  });
  assert.equal((kept.body as { event: { allSchools: boolean } }).event.allSchools, true);

  const omitted = await handleEventsAdmin({
    method: 'PATCH',
    parts: ['v1', 'events', 'admin', id],
    actor: staff(),
    body: { name: 'All school clinic', eventType: 'Clinic', locationId: 'waunakee', startsOn: '2027-03-01' },
    pool,
    env: { EVENTS_WRITE_ENABLED: '1' },
  });
  assert.equal((omitted.body as { event: { allSchools: boolean } }).event.allSchools, true);
});
