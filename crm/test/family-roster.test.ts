/**
 * Privacy-safe family class roster.
 * DB-free: an in-memory mock stands in for members, class_sessions, bookings, and attendance.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '../src/auth.ts';
import { signToken } from '../src/auth.ts';
import type { Sql, SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import {
  familyRosterDisplayName,
  getFamilySessionRoster,
  handleFamilyBooking,
  isFamilyBookingPath,
  staffRosterDisplayName,
} from '../src/family-booking.ts';
import { dispatchCrm } from '../worker/src/routes.ts';

const FAM = '00000000-0000-4000-9000-0000000000f1';
const OTHER_FAM = '00000000-0000-4000-9000-0000000000f2';
const VERONA_FAM = '00000000-0000-4000-9000-0000000000f3';
const OWN_KID = '00000000-0000-4000-9000-000000000011';
const OWN_SIBLING = '00000000-0000-4000-9000-000000000012';
const CLASSMATE = '00000000-0000-4000-9000-000000000013';
const NO_LAST = '00000000-0000-4000-9000-000000000014';
const WAITING = '00000000-0000-4000-9000-000000000015';
const CANCELLED = '00000000-0000-4000-9000-000000000016';
const CHECKED = '00000000-0000-4000-9000-000000000017';
const VERONA_KID = '00000000-0000-4000-9000-000000000018';
const WAUNAKEE_SESSION = '00000000-0000-4000-9000-000000000021';
const MISSING_SESSION = '00000000-0000-4000-9000-000000000099';
const SECRET = 'roster-test-secret';

type Member = {
  id: string;
  family_id: string;
  first_name: string;
  last_name: string;
  location_id: string;
  status: string;
  email: string;
  phone: string;
  ata_number: string;
  gymdesk_member_id: string;
};
type Session = {
  id: string;
  location_id: string;
  title: string;
  starts_at: string;
  ends_at: string;
  capacity: number;
};
type Booking = {
  id: string;
  session_id: string;
  member_id: string;
  status: string;
  created_at: string;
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
  const sessions = new Map<string, Session>();
  const bookings: Booking[] = [];
  const attendance = new Set<string>();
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
    if (q.includes('from class_sessions where id =')) {
      const s = sessions.get(String(params[0]));
      return s ? { rows: [{ ...s }], rowCount: 1 } : empty;
    }
    if (q.includes('from bookings b') && q.includes('join members m')) {
      const sessionId = String(params[0]);
      const allowed = new Set(['booked', 'checked_in', 'waitlist', 'waitlisted']);
      const rows = bookings
        .filter(b => b.session_id === sessionId && allowed.has(b.status) && members.has(b.member_id))
        .map(b => {
          const m = members.get(b.member_id)!;
          return {
            member_id: b.member_id,
            status: b.status,
            created_at: b.created_at,
            first_name: m.first_name,
            last_name: m.last_name,
            checked_in: attendance.has(sessionId + ':' + b.member_id)
              || ((b.status === 'booked' || b.status === 'checked_in')
                && sessions.get(sessionId)
                && Date.parse(sessions.get(sessionId)!.starts_at) <= Date.now()),
          };
        });
      return { rows, rowCount: rows.length };
    }
    if (text.includes('from school_settings')) return { rows: [], rowCount: 0 };
    if (text.includes('/* location-grant')) return { rows: [], rowCount: 0 };

    throw new Error('unexpected SQL: ' + text);
  };

  const client: Sql = { query };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return {
    pool,
    addMember(m: Member) { members.set(m.id, m); },
    addSession(s: Session) { sessions.set(s.id, s); },
    addBooking(b: Booking) { bookings.push(b); },
    checkIn(sessionId: string, memberId: string) { attendance.add(sessionId + ':' + memberId); },
  };
}

function seed(mock: ReturnType<typeof makeMock>) {
  mock.addMember({
    id: OWN_KID, family_id: FAM, first_name: 'Riley', last_name: 'Sample', location_id: 'waunakee',
    status: 'active', email: 'riley.secret@example.test', phone: '6085550101',
    ata_number: 'ATA-OWN', gymdesk_member_id: 'gd-own',
  });
  mock.addMember({
    id: OWN_SIBLING, family_id: FAM, first_name: 'Avery', last_name: 'Sample', location_id: 'waunakee',
    status: 'active', email: 'avery.secret@example.test', phone: '6085550102',
    ata_number: 'ATA-SIB', gymdesk_member_id: 'gd-sib',
  });
  mock.addMember({
    id: CLASSMATE, family_id: OTHER_FAM, first_name: 'Maya', last_name: 'Moh', location_id: 'waunakee',
    status: 'active', email: 'maya.secret@example.test', phone: '6085550199',
    ata_number: 'ATA-MAYA', gymdesk_member_id: 'gd-maya',
  });
  mock.addMember({
    id: NO_LAST, family_id: OTHER_FAM, first_name: 'Jordan', last_name: '', location_id: 'waunakee',
    status: 'active', email: 'jordan.secret@example.test', phone: '6085550188',
    ata_number: 'ATA-JORDAN', gymdesk_member_id: 'gd-jordan',
  });
  mock.addMember({
    id: WAITING, family_id: OTHER_FAM, first_name: 'Quinn', last_name: 'Lee', location_id: 'waunakee',
    status: 'active', email: 'quinn.secret@example.test', phone: '6085550177',
    ata_number: 'ATA-QUINN', gymdesk_member_id: 'gd-quinn',
  });
  mock.addMember({
    id: CANCELLED, family_id: OTHER_FAM, first_name: 'Casey', last_name: 'Gone', location_id: 'waunakee',
    status: 'active', email: 'casey.secret@example.test', phone: '6085550166',
    ata_number: 'ATA-CASEY', gymdesk_member_id: 'gd-casey',
  });
  mock.addMember({
    id: CHECKED, family_id: OTHER_FAM, first_name: 'Parker', last_name: 'Ng', location_id: 'waunakee',
    status: 'active', email: 'parker.secret@example.test', phone: '6085550155',
    ata_number: 'ATA-PARKER', gymdesk_member_id: 'gd-parker',
  });
  mock.addMember({
    id: VERONA_KID, family_id: VERONA_FAM, first_name: 'Blake', last_name: 'West', location_id: 'verona',
    status: 'active', email: 'blake.secret@example.test', phone: '6085550144',
    ata_number: 'ATA-BLAKE', gymdesk_member_id: 'gd-blake',
  });
  mock.addSession({
    id: WAUNAKEE_SESSION, location_id: 'waunakee', title: 'Waunakee Tigers',
    starts_at: '2027-06-15T18:00:00.000Z', ends_at: '2027-06-15T18:45:00.000Z', capacity: 8,
  });
  mock.addBooking({ id: 'b1', session_id: WAUNAKEE_SESSION, member_id: CLASSMATE, status: 'booked', created_at: '2027-06-01T10:00:00.000Z' });
  mock.addBooking({ id: 'b2', session_id: WAUNAKEE_SESSION, member_id: OWN_KID, status: 'booked', created_at: '2027-06-01T11:00:00.000Z' });
  mock.addBooking({ id: 'b3', session_id: WAUNAKEE_SESSION, member_id: NO_LAST, status: 'booked', created_at: '2027-06-01T12:00:00.000Z' });
  mock.addBooking({ id: 'b4', session_id: WAUNAKEE_SESSION, member_id: CHECKED, status: 'booked', created_at: '2027-06-01T13:00:00.000Z' });
  mock.addBooking({ id: 'b5', session_id: WAUNAKEE_SESSION, member_id: WAITING, status: 'waitlist', created_at: '2027-06-02T09:00:00.000Z' });
  mock.addBooking({ id: 'b6', session_id: WAUNAKEE_SESSION, member_id: CANCELLED, status: 'cancelled', created_at: '2027-06-01T08:00:00.000Z' });
  mock.addBooking({ id: 'b7', session_id: WAUNAKEE_SESSION, member_id: OWN_SIBLING, status: 'no_show', created_at: '2027-06-01T08:30:00.000Z' });
  mock.checkIn(WAUNAKEE_SESSION, CHECKED);
}

function rosterPath(sessionId = WAUNAKEE_SESSION) {
  return ['v1', 'family', 'schedule', sessionId, 'roster'];
}

async function callRoster(mock: ReturnType<typeof makeMock>, actor: Actor | null, sessionId = WAUNAKEE_SESSION) {
  return handleFamilyBooking({
    method: 'GET',
    parts: rosterPath(sessionId),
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
  OWN_KID, CLASSMATE, NO_LAST, WAITING, CANCELLED, CHECKED, OTHER_FAM, FAM,
  'guardian', 'membership',
];

test('family roster display names hide the last name and keep a missing last name clean', () => {
  assert.equal(familyRosterDisplayName('Maya', 'Moh'), 'Maya M.');
  assert.equal(familyRosterDisplayName('Maya', ''), 'Maya');
  assert.equal(familyRosterDisplayName('Maya', null), 'Maya');
  assert.equal(staffRosterDisplayName('Maya', 'Moh'), 'Maya Moh');
});

test('GET /v1/family/schedule/:sessionId/roster is a family booking path', () => {
  assert.equal(isFamilyBookingPath('GET', rosterPath()), true);
  assert.equal(isFamilyBookingPath('GET', ['v1', 'family', 'schedule', WAUNAKEE_SESSION]), false);
});

test('same-school family gets First L. names, own-family flags, and no PII', async () => {
  const mock = makeMock();
  seed(mock);
  const res = await callRoster(mock, guardian());
  assert.equal(res.status, 200);
  const body = res.body as {
    sessionId: string;
    title: string;
    startsAt: string;
    endsAt: string;
    locationId: string;
    capacity: number;
    bookedCount: number;
    spotsLeft: number;
    waitlistCount: number;
    attendees: Array<{ displayName: string; status: string; isOwnFamily: boolean }>;
  };
  assert.equal(body.sessionId, WAUNAKEE_SESSION);
  assert.equal(body.title, 'Waunakee Tigers');
  assert.equal(body.locationId, 'waunakee');
  assert.equal(body.capacity, 8);
  assert.equal(body.bookedCount, 4);
  assert.equal(body.spotsLeft, 4);
  assert.equal(body.waitlistCount, 1);
  assert.deepEqual(body.attendees.map(row => row.displayName), [
    'Jordan', 'Maya M.', 'Parker N.', 'Riley S.', 'Quinn L.',
  ]);
  assert.deepEqual(body.attendees.map(row => row.status), [
    'booked', 'booked', 'checked_in', 'booked', 'waitlisted',
  ]);
  assert.equal(body.attendees.find(row => row.displayName === 'Riley S.')!.isOwnFamily, true);
  assert.equal(body.attendees.find(row => row.displayName === 'Maya M.')!.isOwnFamily, false);
  assert.equal(body.attendees.some(row => row.displayName.includes('Casey') || row.displayName.includes('Avery')), false);
  for (const row of body.attendees) {
    assert.deepEqual(Object.keys(row).sort(), ['displayName', 'isOwnFamily', 'status']);
  }
  const raw = JSON.stringify(body);
  for (const needle of PII_NEEDLES) {
    assert.equal(raw.includes(needle), false, 'roster leaked ' + needle);
  }
});

test('other-school family gets 403', async () => {
  const mock = makeMock();
  seed(mock);
  await assert.rejects(
    () => callRoster(mock, guardian(VERONA_FAM)),
    (err: unknown) => err instanceof CrmError && err.status === 403 && err.code === 'wrong_school',
  );
});

test('unauthenticated roster request gets 401', async () => {
  const mock = makeMock();
  seed(mock);
  await assert.rejects(
    () => callRoster(mock, null),
    (err: unknown) => err instanceof CrmError && err.status === 401,
  );
  const http = await dispatchCrm({
    method: 'GET',
    url: new URL('https://crm.test/v1/family/schedule/' + WAUNAKEE_SESSION + '/roster'),
    authorization: '',
    readBody: async () => '',
    pool: mock.pool as never,
    env: {},
    tokenSecret: SECRET,
    allowLocalTokens: true,
  });
  assert.equal(http.status, 401);
});

test('missing session gets 404', async () => {
  const mock = makeMock();
  seed(mock);
  await assert.rejects(
    () => callRoster(mock, guardian(), MISSING_SESSION),
    (err: unknown) => err instanceof CrmError && err.status === 404,
  );
});

test('staff session reads the same roster with full names', async () => {
  const mock = makeMock();
  seed(mock);
  const body = await getFamilySessionRoster(mock.pool, staff(), WAUNAKEE_SESSION) as {
    attendees: Array<{ displayName: string; isOwnFamily: boolean }>;
  };
  assert.equal(body.attendees.some(row => row.displayName === 'Maya Moh'), true);
  assert.equal(body.attendees.every(row => row.isOwnFamily === false), true);
});

test('staff at another school get 404 for a class roster, and never a name', async () => {
  const mock = makeMock();
  seed(mock);
  await assert.rejects(() => getFamilySessionRoster(mock.pool, { ...staff(), locationIds: ['verona'] }, WAUNAKEE_SESSION),
    (err: unknown) => err instanceof CrmError && err.status === 404);
});

test('HTTP family roster returns 200 for a same-school guardian token', async () => {
  const mock = makeMock();
  seed(mock);
  const token = signToken(guardian(), SECRET);
  const http = await dispatchCrm({
    method: 'GET',
    url: new URL('https://crm.test/v1/family/schedule/' + WAUNAKEE_SESSION + '/roster'),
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
