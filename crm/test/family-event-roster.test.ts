/**
 * Privacy-safe family event roster.
 * DB-free: an in-memory mock stands in for members, events, and registrations.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '../src/auth.ts';
import { signToken } from '../src/auth.ts';
import type { Sql, SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import {
  getFamilyEventRoster,
  handleFamilyBooking,
  isFamilyBookingPath,
} from '../src/family-booking.ts';
import { dispatchCrm } from '../worker/src/routes.ts';

const FAM = '00000000-0000-4000-9000-0000000000f1';
const OTHER_FAM = '00000000-0000-4000-9000-0000000000f2';
const VERONA_FAM = '00000000-0000-4000-9000-0000000000f3';
const OWN_KID = '00000000-0000-4000-9000-000000000011';
const CLASSMATE = '00000000-0000-4000-9000-000000000013';
const NO_LAST = '00000000-0000-4000-9000-000000000014';
const WAITING = '00000000-0000-4000-9000-000000000015';
const CANCELLED = '00000000-0000-4000-9000-000000000016';
const VERONA_KID = '00000000-0000-4000-9000-000000000018';
const LOCAL_EVENT = '00000000-0000-4000-9000-000000000041';
const ALL_EVENT = '00000000-0000-4000-9000-000000000042';
const PORTAL_EVENT = '00000000-0000-4000-9000-000000000043';
const OTHER_SCHOOL = '00000000-0000-4000-9000-000000000044';
const UNPUBLISHED = '00000000-0000-4000-9000-000000000045';
const MISSING = '00000000-0000-4000-9000-000000000099';
const SECRET = 'event-roster-test-secret';
const LEAD_GUEST = 'lead-guest-1';
const LEAD_SIGNUP = 'lead-signup-1';

type Member = {
  id: string;
  family_id: string;
  first_name: string;
  last_name: string;
  location_id: string;
  status: string;
  rank_label: string | null;
  email: string;
  phone: string;
  ata_number: string;
  gymdesk_member_id: string;
};
type EventRow = Record<string, unknown> & { id: string };
type Registration = {
  id: string;
  event_id: string;
  status: string;
  member_id: string | null;
  lead_id: string | null;
  family_id: string | null;
  registered_at: string | null;
  lead_name: string | null;
};

function guardian(familyId = FAM): Actor {
  return {
    role: 'guardian', email: 'parent@example.test', locationIds: [], familyIds: [familyId],
    memberId: null, canFinance: false, exp: Math.floor(Date.now() / 1000) + 3600,
  };
}

function staff(): Actor {
  return {
    role: 'staff', email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [],
    memberId: null, canFinance: false, exp: Math.floor(Date.now() / 1000) + 3600,
  };
}

function makeMock() {
  const members = new Map<string, Member>();
  const events = new Map<string, EventRow>();
  const registrations: Registration[] = [];
  const empty = { rows: [] as Record<string, unknown>[], rowCount: 0 };

  const query = async (text: string, params: unknown[] = []) => {
    const q = text.replace(/\s+/g, ' ').trim().toLowerCase();
    if (q.includes('from members where family_id = any')) {
      const fams = (params[0] as string[]) || [];
      const rows = [...members.values()].filter(m => fams.includes(m.family_id));
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from members where id =')) {
      const m = members.get(String(params[0]));
      return m ? { rows: [m], rowCount: 1 } : empty;
    }
    if (q.includes('from events where id')) {
      const event = events.get(String(params[0]));
      return event ? { rows: [{ ...event }], rowCount: 1 } : empty;
    }
    if (q.includes('from event_registrations er')) {
      const eventId = String(params[0]);
      const rows = registrations
        .filter(row => row.event_id === eventId)
        .map(row => {
          const member = row.member_id ? members.get(row.member_id) : null;
          return {
            id: row.id,
            status: row.status,
            member_id: row.member_id,
            lead_id: row.lead_id,
            family_id: row.family_id,
            registered_at: row.registered_at,
            m_first: member ? member.first_name : null,
            m_last: member ? member.last_name : null,
            m_rank: member ? member.rank_label : null,
            m_location: member ? member.location_id : null,
            l_name: row.lead_name,
          };
        });
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from camp_registration_items')) {
      return empty;
    }
    if (q.includes('from school_settings')) return empty;
    throw new Error('unexpected SQL: ' + text);
  };

  const client: Sql = { query };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return {
    pool,
    addMember(m: Member) { members.set(m.id, m); },
    addEvent(e: EventRow) { events.set(e.id, e); },
    addRegistration(r: Registration) { registrations.push(r); },
  };
}

function baseEvent(id: string, extra: Record<string, unknown> = {}): EventRow {
  return {
    id,
    name: 'Winter clinic',
    brand: 'lvlup',
    location_id: 'waunakee',
    event_type: 'clinic',
    starts_on: '2027-06-20',
    ends_on: '2027-06-21',
    capacity: 8,
    registered: 3,
    published: true,
    all_schools: false,
    show_in_lvlup_member_portal: false,
    hidden_from_students: false,
    cancelled_at: null,
    ...extra,
  };
}

function seed(mock: ReturnType<typeof makeMock>) {
  mock.addMember({
    id: OWN_KID, family_id: FAM, first_name: 'Riley', last_name: 'Sample', location_id: 'waunakee',
    status: 'active', rank_label: 'Green', email: 'riley.secret@example.test', phone: '6085550101',
    ata_number: 'ATA-OWN', gymdesk_member_id: 'gd-own',
  });
  mock.addMember({
    id: CLASSMATE, family_id: OTHER_FAM, first_name: 'Maya', last_name: 'Moh', location_id: 'waunakee',
    status: 'active', rank_label: 'Orange', email: 'maya.secret@example.test', phone: '6085550199',
    ata_number: 'ATA-MAYA', gymdesk_member_id: 'gd-maya',
  });
  mock.addMember({
    id: NO_LAST, family_id: OTHER_FAM, first_name: 'Jordan', last_name: '', location_id: 'waunakee',
    status: 'active', rank_label: null, email: 'jordan.secret@example.test', phone: '6085550188',
    ata_number: 'ATA-JORDAN', gymdesk_member_id: 'gd-jordan',
  });
  mock.addMember({
    id: WAITING, family_id: OTHER_FAM, first_name: 'Quinn', last_name: 'Lee', location_id: 'waunakee',
    status: 'active', rank_label: 'White', email: 'quinn.secret@example.test', phone: '6085550177',
    ata_number: 'ATA-QUINN', gymdesk_member_id: 'gd-quinn',
  });
  mock.addMember({
    id: CANCELLED, family_id: OTHER_FAM, first_name: 'Casey', last_name: 'Gone', location_id: 'waunakee',
    status: 'active', rank_label: 'White', email: 'casey.secret@example.test', phone: '6085550166',
    ata_number: 'ATA-CASEY', gymdesk_member_id: 'gd-casey',
  });
  mock.addMember({
    id: VERONA_KID, family_id: VERONA_FAM, first_name: 'Blake', last_name: 'West', location_id: 'verona',
    status: 'active', rank_label: 'Blue', email: 'blake.secret@example.test', phone: '6085550144',
    ata_number: 'ATA-BLAKE', gymdesk_member_id: 'gd-blake',
  });
  mock.addEvent(baseEvent(LOCAL_EVENT));
  mock.addEvent(baseEvent(ALL_EVENT, { name: 'All schools night', all_schools: true }));
  mock.addEvent(baseEvent(PORTAL_EVENT, {
    name: 'Go Ninja parents night',
    brand: 'goninja',
    location_id: 'goninjaW',
    show_in_lvlup_member_portal: true,
  }));
  mock.addEvent(baseEvent(OTHER_SCHOOL, { name: 'Verona clinic', location_id: 'verona' }));
  mock.addEvent(baseEvent(UNPUBLISHED, { name: 'Draft clinic', published: false }));
  mock.addRegistration({
    id: 'reg-own', event_id: LOCAL_EVENT, status: 'registered', member_id: OWN_KID, lead_id: null,
    family_id: FAM, registered_at: '2027-06-01T11:00:00.000Z', lead_name: null,
  });
  mock.addRegistration({
    id: 'reg-maya', event_id: LOCAL_EVENT, status: 'registered', member_id: CLASSMATE, lead_id: null,
    family_id: OTHER_FAM, registered_at: '2027-06-01T10:00:00.000Z', lead_name: null,
  });
  mock.addRegistration({
    id: 'reg-jordan', event_id: LOCAL_EVENT, status: 'registered', member_id: NO_LAST, lead_id: null,
    family_id: OTHER_FAM, registered_at: '2027-06-01T12:00:00.000Z', lead_name: null,
  });
  mock.addRegistration({
    id: 'reg-wait', event_id: LOCAL_EVENT, status: 'waitlisted', member_id: WAITING, lead_id: null,
    family_id: OTHER_FAM, registered_at: '2027-06-02T09:00:00.000Z', lead_name: null,
  });
  mock.addRegistration({
    id: 'reg-cancel', event_id: LOCAL_EVENT, status: 'cancelled', member_id: CANCELLED, lead_id: null,
    family_id: OTHER_FAM, registered_at: '2027-06-01T08:00:00.000Z', lead_name: null,
  });
  mock.addRegistration({
    id: 'reg-guest', event_id: LOCAL_EVENT, status: 'registered', member_id: null, lead_id: LEAD_GUEST,
    family_id: null, registered_at: '2027-06-01T13:00:00.000Z', lead_name: 'Pat Walkin',
  });
  mock.addRegistration({
    id: 'reg-signup', event_id: LOCAL_EVENT, status: 'registered', member_id: null, lead_id: LEAD_SIGNUP,
    family_id: null, registered_at: '2027-06-01T14:00:00.000Z', lead_name: 'Website signup',
  });
}

function rosterPath(eventId = LOCAL_EVENT) {
  return ['v1', 'family', 'events', eventId, 'roster'];
}

async function callRoster(mock: ReturnType<typeof makeMock>, actor: Actor | null, eventId = LOCAL_EVENT) {
  return handleFamilyBooking({
    method: 'GET',
    parts: rosterPath(eventId),
    body: {},
    actor,
    pool: mock.pool,
    env: {},
  });
}

const PII_NEEDLES = [
  'riley.secret@example.test', 'maya.secret@example.test', 'jordan.secret@example.test',
  '6085550101', '6085550199',
  'ATA-OWN', 'ATA-MAYA',
  'gd-own', 'gd-maya',
  OWN_KID, CLASSMATE, NO_LAST, WAITING, CANCELLED, OTHER_FAM, FAM,
  'reg-own', 'reg-maya', LEAD_GUEST, LEAD_SIGNUP,
];

test('GET /v1/family/events/:eventId/roster is a family booking path', () => {
  assert.equal(isFamilyBookingPath('GET', rosterPath()), true);
  assert.equal(isFamilyBookingPath('GET', ['v1', 'family', 'events']), true);
  assert.equal(isFamilyBookingPath('GET', ['v1', 'family', 'events', LOCAL_EVENT]), false);
});

test('same-school family gets First L. names, own-family flags, ranks, and no PII', async () => {
  const mock = makeMock();
  seed(mock);
  const res = await callRoster(mock, guardian());
  assert.equal(res.status, 200);
  const body = res.body as {
    eventId: string;
    capacity: number;
    registered: number;
    spots_left: number;
    location_id: string;
    all_schools: boolean;
    attendees: Array<{ displayName: string; status: string; own_family: boolean; rank_label: string | null }>;
  };
  assert.equal(body.eventId, LOCAL_EVENT);
  assert.equal(body.capacity, 8);
  assert.equal(body.registered, 3);
  assert.equal(body.spots_left, 5);
  assert.equal(body.location_id, 'waunakee');
  assert.equal(body.all_schools, false);
  const names = body.attendees.map(row => row.displayName);
  assert.equal(names.includes('Riley S.'), true);
  assert.equal(names.includes('Maya M.'), true);
  assert.equal(names.includes('Jordan'), true);
  assert.equal(names.includes('Quinn L.'), true);
  assert.equal(names.includes('Pat W.'), true);
  assert.equal(names.includes('Guest'), true);
  assert.equal(names.some(name => name.includes('Casey') || name.includes('Website')), false);
  assert.equal(body.attendees.find(row => row.displayName === 'Riley S.')!.own_family, true);
  assert.equal(body.attendees.find(row => row.displayName === 'Maya M.')!.own_family, false);
  assert.equal(body.attendees.find(row => row.displayName === 'Riley S.')!.rank_label, 'Green');
  assert.equal(body.attendees.find(row => row.displayName === 'Jordan')!.rank_label, null);
  assert.equal(body.attendees.find(row => row.displayName === 'Guest')!.rank_label, null);
  assert.equal(body.attendees.some(row => row.status === 'cancelled'), false);
  for (const row of body.attendees) {
    assert.deepEqual(Object.keys(row).sort(), ['displayName', 'own_family', 'rank_label', 'status']);
  }
  const raw = JSON.stringify(body);
  for (const needle of PII_NEEDLES) {
    assert.equal(raw.includes(needle), false, 'roster leaked ' + needle);
  }
});

test('family can open all-schools and Go Ninja portal event rosters', async () => {
  const mock = makeMock();
  seed(mock);
  const all = await callRoster(mock, guardian(VERONA_FAM), ALL_EVENT);
  assert.equal(all.status, 200);
  const portal = await callRoster(mock, guardian(), PORTAL_EVENT);
  assert.equal(portal.status, 200);
});

test('other-school family gets 403 for a school-only event', async () => {
  const mock = makeMock();
  seed(mock);
  await assert.rejects(
    () => callRoster(mock, guardian(VERONA_FAM), LOCAL_EVENT),
    (err: unknown) => err instanceof CrmError && err.status === 403 && err.code === 'wrong_school',
  );
});

test('unpublished event is hidden from families', async () => {
  const mock = makeMock();
  seed(mock);
  await assert.rejects(
    () => callRoster(mock, guardian(), UNPUBLISHED),
    (err: unknown) => err instanceof CrmError && err.status === 404,
  );
});

test('unauthenticated event roster request gets 401', async () => {
  const mock = makeMock();
  seed(mock);
  await assert.rejects(
    () => callRoster(mock, null),
    (err: unknown) => err instanceof CrmError && err.status === 401,
  );
  const http = await dispatchCrm({
    method: 'GET',
    url: new URL('https://crm.test/v1/family/events/' + LOCAL_EVENT + '/roster'),
    authorization: '',
    readBody: async () => '',
    pool: mock.pool as never,
    env: {},
    tokenSecret: SECRET,
    allowLocalTokens: true,
  });
  assert.equal(http.status, 401);
});

test('missing event gets 404', async () => {
  const mock = makeMock();
  seed(mock);
  await assert.rejects(
    () => callRoster(mock, guardian(), MISSING),
    (err: unknown) => err instanceof CrmError && err.status === 404,
  );
});

test('staff read the roster of their own school, and of an event open to every school, with full names, kind, and cancelled rows', async () => {
  const mock = makeMock();
  seed(mock);
  const body = await getFamilyEventRoster(mock.pool, staff(), LOCAL_EVENT) as {
    attendees: Array<{ displayName: string; kind: string; status: string; home_location_id: string | null; rank_label: string | null }>;
  };
  assert.equal(body.attendees.some(row => row.displayName === 'Maya Moh' && row.kind === 'member' && row.home_location_id === 'waunakee'), true);
  assert.equal(body.attendees.some(row => row.displayName === 'Casey Gone' && row.status === 'cancelled'), true);
  assert.equal(body.attendees.some(row => row.displayName === 'Guest (name not imported)' && row.kind === 'lead'), true);
  const every = { ...staff(), role: 'admin' as const, locationIds: [] };
  await assert.rejects(() => getFamilyEventRoster(mock.pool, staff(), OTHER_SCHOOL), (err: unknown) => err instanceof CrmError && err.status === 404);
  assert.equal((await getFamilyEventRoster(mock.pool, every, OTHER_SCHOOL) as { eventId: string }).eventId, OTHER_SCHOOL);
  assert.equal((await getFamilyEventRoster(mock.pool, { ...staff(), locationIds: ['verona'] }, ALL_EVENT) as { eventId: string }).eventId, ALL_EVENT);
  const draft = await getFamilyEventRoster(mock.pool, staff(), UNPUBLISHED);
  assert.equal((draft as { eventId: string }).eventId, UNPUBLISHED);
});

test('HTTP family event roster returns 200 for a same-school guardian token', async () => {
  const mock = makeMock();
  seed(mock);
  const token = signToken(guardian(), SECRET);
  const http = await dispatchCrm({
    method: 'GET',
    url: new URL('https://crm.test/v1/family/events/' + LOCAL_EVENT + '/roster'),
    authorization: 'Bearer ' + token,
    readBody: async () => '',
    pool: mock.pool as never,
    env: {},
    tokenSecret: SECRET,
    allowLocalTokens: true,
  });
  assert.equal(http.status, 200);
  const body = http.body as { attendees: Array<{ displayName: string }> };
  assert.equal(body.attendees.some(row => row.displayName === 'Maya M.'), true);
});
