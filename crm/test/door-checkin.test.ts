/**
 * ops-checkin: live door check-in capture.
 *
 * Records a MEMBER's (student's) arrival at the door in real time. This is
 * student attendance, NOT the #clock staff timeclock and NOT the shipped session
 * `attendance` table. DB-free and network-free: the recorder writes through an
 * injected in-memory Postgres mock, so a valid punch, an idempotent duplicate, an
 * unknown member, an inactive membership, the flag-off inert path, and location
 * mapping are all asserted without a real database.
 *
 * The safety property under test: the recorder writes ONLY the new `checkins`
 * table. It never writes memberships, never sets first_checkin_at, never writes
 * the shipped attendance table, and never charges — attendance is captured, and
 * nothing about billing changes in this step. With CHECKIN_ENABLED off the path
 * is inert: it issues no query at all.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import {
  checkinEnabled,
  isCheckinPath,
  recordCheckin,
  resolveCheckinMember,
  hasActiveMembershipAt,
} from '../src/door-checkin.ts';

// ---------------------------------------------------------------------------
// In-memory Postgres mock. It keeps just enough state for the recorder:
// members by id and by firebase_student_key, memberships per member (status +
// which schools they reach), class_sessions by id, and the checkins rows by
// their deterministic dedupe_key. Every SQL string is also recorded so a test
// can assert the recorder never writes the billing/attendance tables.
// ---------------------------------------------------------------------------
type Member = { id: string; familyId: string | null; locationId: string; key: string };
type Membership = { status: string; locationId: string; access: string[] };

type Mock = {
  pool: SqlPool;
  seenSql: string[];
  checkins: Map<string, { id: string; checkedInAt: string }>;
  addMember: (m: Member) => void;
  addMembership: (memberId: string, ms: Membership) => void;
  addSession: (id: string, locationId: string) => void;
};

function makeMock(): Mock {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const membersById = new Map<string, Member>();
  const membersByKey = new Map<string, Member>();
  const membershipsByMember = new Map<string, Membership[]>();
  const sessions = new Map<string, string>();
  const checkins = new Map<string, { id: string; checkedInAt: string }>();
  const seenSql: string[] = [];
  const empty = { rows: [] as Record<string, unknown>[], rowCount: 0 };

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase();
    if (q.includes('/* class-access */')) return { rows: [], rowCount: 0 }; // classes are not limited here

    if (q.includes('hold-window')) return { rows: [{ n: 0, checkin_override: false }], rowCount: 1 };
    if (q.includes('from members where id =')) {
      const m = membersById.get(String(params[0]));
      return m ? { rows: [{ id: m.id, family_id: m.familyId, location_id: m.locationId }], rowCount: 1 } : empty;
    }
    if (q.includes('from members where firebase_student_key =')) {
      const m = membersByKey.get(String(params[0]));
      return m ? { rows: [{ id: m.id, family_id: m.familyId, location_id: m.locationId }], rowCount: 1 } : empty;
    }
    if (q.includes('from membership_members mm') && q.includes('exists')) {
      const memberId = String(params[0]);
      const loc = String(params[1]);
      const list = membershipsByMember.get(memberId) || [];
      const ok = list.some(ms =>
        ['active', 'trial', 'past_due'].includes(ms.status) && (ms.locationId === loc || ms.access.includes(loc)),
      );
      return { rows: [{ ok }], rowCount: 1 };
    }
    if (q.includes('from class_sessions where id =')) {
      const loc = sessions.get(String(params[0]));
      return loc ? { rows: [{ location_id: loc }], rowCount: 1 } : empty;
    }
    if (q.includes('insert into checkins')) {
      // params: [member_id, family_id, location_id, checkin_on, source, class_session_id, program, dedupe_key]
      const dedupeKey = String(params[7]);
      if (checkins.has(dedupeKey)) return empty; // on conflict do nothing
      const row = { id: uuid(), checkedInAt: '2026-12-02T18:00:00.000Z' };
      checkins.set(dedupeKey, row);
      return { rows: [{ id: row.id, checked_in_at: row.checkedInAt }], rowCount: 1 };
    }
    if (q.includes('from checkins where dedupe_key =')) {
      const row = checkins.get(String(params[0]));
      return row ? { rows: [{ id: row.id, checked_in_at: row.checkedInAt }], rowCount: 1 } : empty;
    }
    throw new Error('unexpected SQL: ' + sql);
  };

  const pool = { query, connect: async () => ({ query }) } as unknown as SqlPool;
  return {
    pool,
    seenSql,
    checkins,
    addMember: m => { membersById.set(m.id, m); membersByKey.set(m.key, m); },
    addMembership: (memberId, ms) => {
      const list = membershipsByMember.get(memberId) || [];
      list.push(ms);
      membershipsByMember.set(memberId, list);
    },
    addSession: (id, loc) => sessions.set(id, loc),
  };
}

const MEMBER_ID = '00000000-0000-4000-9000-000000000001';
const SESSION_ID = '00000000-0000-4000-9000-000000000002';

function staff(locationIds: string[], role: 'admin' | 'staff' = 'staff'): Actor {
  return {
    role,
    email: role + '@example.test',
    locationIds,
    familyIds: [],
    memberId: null,
    canFinance: false,
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
}

const ON = { CHECKIN_ENABLED: '1' };

// --- pure helpers ----------------------------------------------------------

test('isCheckinPath matches only POST /v1/checkins', () => {
  assert.equal(isCheckinPath('POST', ['v1', 'checkins']), true);
  assert.equal(isCheckinPath('GET', ['v1', 'checkins']), false);
  assert.equal(isCheckinPath('POST', ['v1', 'checkins', 'x']), false);
  assert.equal(isCheckinPath('POST', ['v1', 'attendance']), false);
});

test('checkinEnabled is true only for the exact string "1"', () => {
  assert.equal(checkinEnabled({ CHECKIN_ENABLED: '1' }), true);
  assert.equal(checkinEnabled({ CHECKIN_ENABLED: '0' }), false);
  assert.equal(checkinEnabled({ CHECKIN_ENABLED: 'true' }), false);
  assert.equal(checkinEnabled({}), false);
  assert.equal(checkinEnabled(undefined), false);
});

// --- flag gate -------------------------------------------------------------

test('flag off is inert: no query is issued and nothing is written', async () => {
  const mock = makeMock();
  mock.addMember({ id: MEMBER_ID, familyId: 'fam', locationId: 'waunakee', key: 'gymdesk_1' });
  mock.addMembership(MEMBER_ID, { status: 'active', locationId: 'waunakee', access: [] });
  const res = await recordCheckin(mock.pool, staff(['waunakee']), { memberId: MEMBER_ID, locationId: 'waunakee' }, { CHECKIN_ENABLED: '0' });
  assert.equal(res.status, 503);
  assert.equal((res.body as any).error.code, 'checkin_disabled');
  assert.equal(mock.seenSql.length, 0, 'the flag-off path must touch the database zero times');
  assert.equal(mock.checkins.size, 0);
});

// --- happy path ------------------------------------------------------------

test('a valid member check-in is recorded', async () => {
  const mock = makeMock();
  mock.addMember({ id: MEMBER_ID, familyId: 'fam', locationId: 'waunakee', key: 'gymdesk_1' });
  mock.addMembership(MEMBER_ID, { status: 'active', locationId: 'waunakee', access: [] });
  const res = await recordCheckin(mock.pool, staff(['waunakee']), { memberId: MEMBER_ID, locationId: 'waunakee' }, ON);
  assert.equal(res.status, 201);
  const body = res.body as any;
  assert.equal(body.result, 'recorded');
  assert.equal(body.memberId, MEMBER_ID);
  assert.equal(body.locationId, 'waunakee');
  assert.equal(body.charged, false);
  assert.ok(body.id);
  assert.equal(mock.checkins.size, 1);
  // Attendance only: never the billing or shipped attendance tables.
  assert.ok(!mock.seenSql.some(s => /update\s+memberships|first_checkin_at|insert into attendance/i.test(s)));
});

test('member resolves from a QR token / member code (firebase_student_key)', async () => {
  const mock = makeMock();
  mock.addMember({ id: MEMBER_ID, familyId: 'fam', locationId: 'verona', key: 'gymdesk_42' });
  mock.addMembership(MEMBER_ID, { status: 'active', locationId: 'verona', access: [] });
  const res = await recordCheckin(mock.pool, staff(['verona']), { memberToken: 'gymdesk_42', locationId: 'verona', source: 'qr' }, ON);
  assert.equal(res.status, 201);
  const body = res.body as any;
  assert.equal(body.result, 'recorded');
  assert.equal(body.memberId, MEMBER_ID);
  assert.equal(body.source, 'qr');
});

// --- idempotency -----------------------------------------------------------

test('a duplicate same-day punch is deduped, not doubled', async () => {
  const mock = makeMock();
  mock.addMember({ id: MEMBER_ID, familyId: 'fam', locationId: 'waunakee', key: 'gymdesk_1' });
  mock.addMembership(MEMBER_ID, { status: 'active', locationId: 'waunakee', access: [] });
  const first = await recordCheckin(mock.pool, staff(['waunakee']), { memberId: MEMBER_ID, locationId: 'waunakee' }, ON);
  const second = await recordCheckin(mock.pool, staff(['waunakee']), { memberId: MEMBER_ID, locationId: 'waunakee' }, ON);
  assert.equal(first.status, 201);
  assert.equal((first.body as any).result, 'recorded');
  assert.equal(second.status, 200);
  assert.equal((second.body as any).result, 'duplicate');
  assert.equal((second.body as any).id, (first.body as any).id, 'duplicate surfaces the same row');
  assert.equal(mock.checkins.size, 1, 'only one row exists');
});

test('a duplicate same-session punch is deduped', async () => {
  const mock = makeMock();
  mock.addMember({ id: MEMBER_ID, familyId: 'fam', locationId: 'waunakee', key: 'gymdesk_1' });
  mock.addMembership(MEMBER_ID, { status: 'active', locationId: 'waunakee', access: [] });
  mock.addSession(SESSION_ID, 'waunakee');
  const body = { memberId: MEMBER_ID, locationId: 'waunakee', sessionId: SESSION_ID };
  const first = await recordCheckin(mock.pool, staff(['waunakee']), body, ON);
  const second = await recordCheckin(mock.pool, staff(['waunakee']), body, ON);
  assert.equal((first.body as any).result, 'recorded');
  assert.equal((second.body as any).result, 'duplicate');
  assert.equal(mock.checkins.size, 1);
});

// --- rejections ------------------------------------------------------------

test('an unknown member is rejected', async () => {
  const mock = makeMock();
  await assert.rejects(
    recordCheckin(mock.pool, staff(['waunakee']), { memberId: MEMBER_ID, locationId: 'waunakee' }, ON),
    (err: any) => err.status === 404 && err.code === 'unknown_member',
  );
  assert.equal(mock.checkins.size, 0);
});

test('a known member with no active membership at the school is rejected (documented rule)', async () => {
  const mock = makeMock();
  mock.addMember({ id: MEMBER_ID, familyId: 'fam', locationId: 'waunakee', key: 'gymdesk_1' });
  mock.addMembership(MEMBER_ID, { status: 'cancelled', locationId: 'waunakee', access: [] });
  await assert.rejects(
    recordCheckin(mock.pool, staff(['waunakee']), { memberId: MEMBER_ID, locationId: 'waunakee' }, ON),
    (err: any) => err.status === 409 && err.code === 'inactive_membership',
  );
  assert.equal(mock.checkins.size, 0, 'a rejected check-in writes nothing');
});

test('an unknown school id is rejected before any member lookup', async () => {
  const mock = makeMock();
  await assert.rejects(
    recordCheckin(mock.pool, staff(['waunakee'], 'admin'), { memberId: MEMBER_ID, locationId: 'eastmadison' }, ON),
    (err: any) => err.status === 400 && err.code === 'bad_location',
  );
  assert.equal(mock.seenSql.length, 0);
});

test('a bad source is rejected', async () => {
  const mock = makeMock();
  await assert.rejects(
    recordCheckin(mock.pool, staff(['waunakee']), { memberId: MEMBER_ID, locationId: 'waunakee', source: 'web' }, ON),
    (err: any) => err.status === 400 && err.code === 'bad_source',
  );
});

test('staff cannot check in a member at a school outside their scope', async () => {
  const mock = makeMock();
  await assert.rejects(
    recordCheckin(mock.pool, staff(['waunakee']), { memberId: MEMBER_ID, locationId: 'verona' }, ON),
    (err: any) => err.status === 404,
  );
  assert.equal(mock.seenSql.length, 0);
});

// --- location mapping / cross-location access ------------------------------

test('canonical location ids map; a cross-location grant lets a member in', async () => {
  const mock = makeMock();
  // Home school eastmad, but an explicit grant reaches goninjaW.
  mock.addMember({ id: MEMBER_ID, familyId: 'fam', locationId: 'eastmad', key: 'gymdesk_7' });
  mock.addMembership(MEMBER_ID, { status: 'active', locationId: 'eastmad', access: ['goninjaW'] });
  const res = await recordCheckin(mock.pool, staff(['goninjaW'], 'admin'), { memberId: MEMBER_ID, locationId: 'goninjaW' }, ON);
  assert.equal(res.status, 201);
  assert.equal((res.body as any).locationId, 'goninjaW');
});

// --- unit: membership predicate --------------------------------------------

test('hasActiveMembershipAt honors status and location', async () => {
  const mock = makeMock();
  mock.addMembership(MEMBER_ID, { status: 'trial', locationId: 'verona', access: [] });
  assert.equal(await hasActiveMembershipAt(mock.pool, MEMBER_ID, 'verona'), true);
  assert.equal(await hasActiveMembershipAt(mock.pool, MEMBER_ID, 'waunakee'), false);
});

test('resolveCheckinMember returns null for an unknown identifier', async () => {
  const mock = makeMock();
  assert.equal(await resolveCheckinMember(mock.pool, { memberId: MEMBER_ID }), null);
  assert.equal(await resolveCheckinMember(mock.pool, { memberToken: 'nope' }), null);
});
