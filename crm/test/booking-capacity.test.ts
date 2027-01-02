/**
 * ops-booking: live booking & capacity enforcement.
 *
 * The booking engine already exists (shipped `bookings` / `class_sessions`
 * tables, the staff path, promoteEarliestWaitlist). This covers the NEW hardened
 * self-service path built on it: capacity + waitlist + double-book + ownership,
 * with an atomic last-seat guard. DB-free and network-free: the path writes
 * through an injected in-memory Postgres mock that enforces the same partial
 * unique index migration 042 adds (one active seat per member per session), so
 * every rule is asserted without a real database.
 *
 * Safety properties under test:
 *   * Flag off (BOOKING_ENABLED != '1') is inert: no query is issued, no seat is
 *     taken. Booking never charges — every result carries charged:false.
 *   * The last-seat race is handled by the guard: the booking takes a row lock
 *     (`select ... for update`) on the session before it counts seats, and the
 *     insert carries `on conflict ... do nothing` so the database admits only one
 *     active seat for a member — the losing concurrent booker is told so.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '../src/auth.ts';
import type { Sql, SqlPool } from '../src/query.ts';
import {
  bookClassSeat,
  cancelClassSeat,
  bookingEnabled,
  isBookingPath,
  seatDecision,
} from '../src/booking-capacity.ts';

// ---------------------------------------------------------------------------
// In-memory Postgres mock. It keeps sessions, members, per-member school access,
// and bookings. The bookings store enforces the partial unique index migration
// 042 adds: an insert for a member who already holds an active (booked/waitlist)
// seat in the session returns no row (on conflict do nothing). Every SQL string
// is recorded so a test can assert the row lock is taken and nothing charges.
// ---------------------------------------------------------------------------
type Session = { id: string; locationId: string; capacity: number; waitlistCapacity: number; status: string };
type Member = { id: string; familyId: string | null; locationId: string };
type Booking = { id: string; sessionId: string; memberId: string | null; status: string; seq: number };

type Mock = {
  pool: SqlPool;
  seenSql: string[];
  bookings: Booking[];
  addSession: (s: Session) => void;
  addMember: (m: Member) => void;
  grantAccess: (memberId: string, schools: string[]) => void;
  addBooking: (b: Omit<Booking, 'seq'>) => void;
  /** Force the double-book pre-check to read empty, to isolate the insert backstop. */
  blindHeldCheck: boolean;
  /** Seed the waiver-coverage inputs the enforcement gate reads (default: none → allow). */
  setWaiver: (c: { rules?: Record<string, unknown>[]; versions?: Record<string, unknown>[]; signatures?: Record<string, unknown>[] }) => void;
};

function makeMock(): Mock {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const sessions = new Map<string, Session>();
  const members = new Map<string, Member>();
  const access = new Map<string, Set<string>>();
  const bookings: Booking[] = [];
  const seenSql: string[] = [];
  const state = { blindHeldCheck: false };
  const waiver = { rules: [] as Record<string, unknown>[], versions: [] as Record<string, unknown>[], signatures: [] as Record<string, unknown>[] };
  const empty = { rows: [] as Record<string, unknown>[], rowCount: 0 };

  const activeInSession = (sessionId: string, memberId: string) =>
    bookings.find(b => b.sessionId === sessionId && b.memberId === memberId && (b.status === 'booked' || b.status === 'waitlist'));

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase();

    if (q === 'begin' || q === 'commit' || q === 'rollback') return empty;
    // Existing seats in this mock are sample members with no billable membership.
    if (q.includes('registration-eligibility')) {
      return {
        rows: [{
          member_id: String(params[0]),
          family_id: 'fam',
          location_id: 'waunakee',
          member_status: 'trial',
          memberships: [],
          profiles: [],
          obligations: [],
        }],
        rowCount: 1,
      };
    }

    // Cancel: the booking select with its joins and row lock.
    if (q.includes('from bookings b') && q.includes('for update of b')) {
      const b = bookings.find(x => x.id === String(params[0]));
      if (!b) return empty;
      const session = sessions.get(b.sessionId);
      const member = b.memberId ? members.get(b.memberId) : null;
      return {
        rows: [{
          id: b.id, status: b.status, session_id: b.sessionId, member_id: b.memberId, kind: 'member',
          family_id: member ? member.familyId : null, location_id: session ? session.locationId : null,
          starts_at: '2027-06-15T18:00:00.000Z', cancel_cutoff_min: 120,
        }],
        rowCount: 1,
      };
    }
    // Promote the head of the waitlist.
    if (q.includes("update bookings set status = 'booked'") && q.includes("status = 'waitlist'")) {
      const head = bookings
        .filter(b => b.sessionId === String(params[0]) && b.status === 'waitlist')
        .sort((a, b) => a.seq - b.seq)[0];
      if (!head) return empty;
      head.status = 'booked';
      return { rows: [{ id: head.id, member_id: head.memberId, lead_id: null }], rowCount: 1 };
    }
    // Cancel: mark the row cancelled.
    if (q.includes("update bookings set status = 'cancelled'")) {
      const b = bookings.find(x => x.id === String(params[0]) && (x.status === 'booked' || x.status === 'waitlist'));
      if (b) b.status = 'cancelled';
      return { rows: [], rowCount: b ? 1 : 0 };
    }
    // The session row lock.
    if (q.includes('from class_sessions where id =') && q.includes('for update')) {
      const s = sessions.get(String(params[0]));
      return s
        ? { rows: [{ id: s.id, location_id: s.locationId, capacity: s.capacity, waitlist_capacity: s.waitlistCapacity, status: s.status, starts_at: '2027-06-15T18:00:00.000Z', cancel_cutoff_min: 120 }], rowCount: 1 }
        : empty;
    }
    if (q.includes('from members where id =')) {
      const m = members.get(String(params[0]));
      return m ? { rows: [{ id: m.id, family_id: m.familyId, location_id: m.locationId }], rowCount: 1 } : empty;
    }
    // familyHasLocationAccess.
    if (q.includes('/* location-grant')) return empty;
    if (q.includes('membership_location_access') && q.includes('as ok')) {
      const schools = access.get(String(params[0])) || new Set<string>();
      return { rows: [{ ok: schools.has(String(params[1])) }], rowCount: 1 };
    }
    // Staff marked nobody here "Did not come".
    if (q.includes("status = 'no_show' or (")) return { rows: [], rowCount: 0 };
    // Double-book pre-check.
    if (q.includes('from bookings where session_id') && q.includes('and member_id =') && q.includes("'booked', 'waitlist'")) {
      if (state.blindHeldCheck) return empty;
      const held = activeInSession(String(params[0]), String(params[1]));
      return held ? { rows: [{ id: held.id, status: held.status }], rowCount: 1 } : empty;
    }
    if (q.includes('from bookings where session_id') && q.includes("status = 'booked'")) {
      const n = bookings.filter(b => b.sessionId === String(params[0]) && b.status === 'booked').length;
      return { rows: [{ n }], rowCount: 1 };
    }
    if (q.includes('from bookings where session_id') && q.includes("status = 'waitlist'")) {
      const n = bookings.filter(b => b.sessionId === String(params[0]) && b.status === 'waitlist').length;
      return { rows: [{ n }], rowCount: 1 };
    }
    // Waiver-enforcement gate reads (only issued when WAIVER_ENFORCEMENT_ENABLED is on).
    if (q.includes('from waiver_settings')) return empty;
    if (q.includes('from members m') && q.includes('join locations l')) {
      const m = members.get(String(params[2]));
      return m ? { rows: [{ id: m.id, location_id: m.locationId, brand: 'lvlup', program: null }], rowCount: 1 } : empty;
    }
    if (q.includes('from waiver_rules')) return { rows: waiver.rules, rowCount: waiver.rules.length };
    if (q.includes('from waiver_template_versions')) return { rows: waiver.versions, rowCount: waiver.versions.length };
    if (q.includes('from waiver_signatures')) return { rows: waiver.signatures, rowCount: waiver.signatures.length };
    if (q.includes('from waiver_item_overrides')) return empty;
    // Insert — honors the partial unique index (one active seat per member/session).
    if (q.includes('insert into bookings')) {
      const [sessionId, memberId, status] = params as string[];
      if (activeInSession(String(sessionId), String(memberId))) return empty; // on conflict do nothing
      const row: Booking = { id: uuid(), sessionId: String(sessionId), memberId: String(memberId), status: String(status), seq: ++seq };
      bookings.push(row);
      return { rows: [{ id: row.id, status: row.status }], rowCount: 1 };
    }
    if (q.includes('session_credit_ledger')) return empty; // this member has no class credits
    if (q.includes('hold-window')) return { rows: [{ n: 0, checkin_override: false }], rowCount: 1 };
    if (q.includes('from recurring_billing_config')) return { rows: [{ enabled: false, dry_run: true }], rowCount: 1 };
    if (q.includes('from gymdesk_settings')) return empty;
    if (q.includes('/* class-access */') || q.includes("status = 'waitlist' and member_id is not null")) return empty; // classes are not limited here
    if (/payment_splits|payer_payment_methods/.test(sql)) return { rows: [], rowCount: 0 }; // no split payments here
    throw new Error('unexpected SQL: ' + sql);
  };

  const client: Sql = { query };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return {
    pool,
    seenSql,
    bookings,
    addSession: s => sessions.set(s.id, s),
    addMember: m => { members.set(m.id, m); if (m.familyId) grant(m.id, [m.locationId]); },
    grantAccess: (memberId, schools) => grant(memberId, schools),
    addBooking: b => bookings.push({ ...b, seq: ++seq }),
    get blindHeldCheck() { return state.blindHeldCheck; },
    set blindHeldCheck(v: boolean) { state.blindHeldCheck = v; },
    setWaiver: c => { if (c.rules) waiver.rules = c.rules; if (c.versions) waiver.versions = c.versions; if (c.signatures) waiver.signatures = c.signatures; },
  } as Mock;

  function grant(memberId: string, schools: string[]) {
    const set = access.get(memberId) || new Set<string>();
    for (const s of schools) set.add(s);
    access.set(memberId, set);
  }
}

const SESSION = '00000000-0000-4000-9000-000000000001';
const MEMBER = '00000000-0000-4000-9000-000000000002';
const MEMBER_B = '00000000-0000-4000-9000-000000000003';
const BOOKING = '00000000-0000-4000-9000-000000000009';
const ON = { BOOKING_ENABLED: '1' };

function family(familyIds: string[]): Actor {
  return { role: 'guardian', email: 'parent@example.test', locationIds: [], familyIds, memberId: null, canFinance: false, exp: Math.floor(Date.now() / 1000) + 3600 };
}
function staff(locationIds: string[], role: 'admin' | 'staff' = 'staff'): Actor {
  return { role, email: role + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: Math.floor(Date.now() / 1000) + 3600 };
}

function openSession(mock: Mock, capacity = 1, waitlistCapacity = 2) {
  mock.addSession({ id: SESSION, locationId: 'waunakee', capacity, waitlistCapacity, status: 'scheduled' });
}

// --- pure helpers ----------------------------------------------------------

test('seatDecision: open seat books, full class waitlists, full waitlist is full', () => {
  assert.equal(seatDecision({ bookedCount: 0, capacity: 1, waitlistCount: 0, waitlistCapacity: 2 }), 'booked');
  assert.equal(seatDecision({ bookedCount: 1, capacity: 1, waitlistCount: 0, waitlistCapacity: 2 }), 'waitlist');
  assert.equal(seatDecision({ bookedCount: 1, capacity: 1, waitlistCount: 2, waitlistCapacity: 2 }), 'full');
  // The boundary: the seat at capacity-1 books, the next waitlists.
  assert.equal(seatDecision({ bookedCount: 4, capacity: 5, waitlistCount: 0, waitlistCapacity: 1 }), 'booked');
  assert.equal(seatDecision({ bookedCount: 5, capacity: 5, waitlistCount: 0, waitlistCapacity: 1 }), 'waitlist');
  // No capacity and no waitlist: the first booker is full.
  assert.equal(seatDecision({ bookedCount: 0, capacity: 0, waitlistCount: 0, waitlistCapacity: 0 }), 'full');
});

test('isBookingPath matches book and cancel only', () => {
  assert.equal(isBookingPath('POST', ['v1', 'class-bookings']), true);
  assert.equal(isBookingPath('POST', ['v1', 'class-bookings', BOOKING, 'cancel']), true);
  assert.equal(isBookingPath('GET', ['v1', 'class-bookings']), false);
  assert.equal(isBookingPath('POST', ['v1', 'class-bookings', BOOKING]), false);
  assert.equal(isBookingPath('POST', ['v1', 'bookings']), false);
});

test('bookingEnabled is true only for the exact string "1"', () => {
  assert.equal(bookingEnabled({ BOOKING_ENABLED: '1' }), true);
  assert.equal(bookingEnabled({ BOOKING_ENABLED: '0' }), false);
  assert.equal(bookingEnabled({ BOOKING_ENABLED: 'true' }), false);
  assert.equal(bookingEnabled({}), false);
  assert.equal(bookingEnabled(undefined), false);
});

// --- flag gate -------------------------------------------------------------

test('flag off is inert: book and cancel issue no query and take no seat', async () => {
  const mock = makeMock();
  openSession(mock);
  mock.addMember({ id: MEMBER, familyId: 'fam', locationId: 'waunakee' });
  const booked = await bookClassSeat(mock.pool, family(['fam']), { sessionId: SESSION, memberId: MEMBER }, { BOOKING_ENABLED: '0' });
  assert.equal(booked.status, 503);
  assert.equal((booked.body as any).error.code, 'booking_disabled');
  const cancelled = await cancelClassSeat(mock.pool, family(['fam']), { bookingId: BOOKING }, { BOOKING_ENABLED: '0' });
  assert.equal(cancelled.status, 503);
  assert.equal(mock.seenSql.length, 0, 'the flag-off path must touch the database zero times');
  assert.equal(mock.bookings.length, 0);
});

// --- happy path ------------------------------------------------------------

test('a booking into an open session confirms (and never charges)', async () => {
  const mock = makeMock();
  openSession(mock);
  mock.addMember({ id: MEMBER, familyId: 'fam', locationId: 'waunakee' });
  const res = await bookClassSeat(mock.pool, family(['fam']), { sessionId: SESSION, memberId: MEMBER }, ON);
  assert.equal(res.status, 201);
  const body = res.body as any;
  assert.equal(body.result, 'booked');
  assert.equal(body.memberId, MEMBER);
  assert.equal(body.locationId, 'waunakee');
  assert.equal(body.charged, false);
  assert.equal(mock.bookings.filter(b => b.status === 'booked').length, 1);
  // The atomic guard: the session row is locked before seats are counted, and
  // nothing charges.
  assert.ok(mock.seenSql.some(s => /from class_sessions where id = \$1\s+for update/i.test(s)), 'the session row must be locked for update');
  assert.ok(!mock.seenSql.some(s => !/registration-eligibility|from payment_splits/i.test(s) && /charge|authorize|payment|insert into charges/i.test(s)));
});

// --- waiver enforcement gate ----------------------------------------------

test('waiver enforcement is inert while off: booking succeeds and reads no waiver table', async () => {
  const mock = makeMock();
  openSession(mock);
  mock.addMember({ id: MEMBER, familyId: 'fam', locationId: 'waunakee' });
  // Even with a blocking rule seeded, the gate is query-free while the flag is off,
  // so none of it is consulted and the booking confirms.
  mock.setWaiver({ rules: [{ subject_kind: 'membership', subject_type: 'tkd', template_code: 'liability', location_id: null, brand: null, required: true }], versions: [{ template_code: 'liability', version_id: 'v1', version_number: 1, require_resign: false, published: true }] });
  const res = await bookClassSeat(mock.pool, family(['fam']), { sessionId: SESSION, memberId: MEMBER }, ON);
  assert.equal(res.status, 201);
  assert.equal((res.body as any).result, 'booked');
  assert.ok(!mock.seenSql.some(s => /from waiver_/i.test(s)), 'the gate must not read any waiver table while off');
});

test('with enforcement on, a member missing a required waiver is refused at booking', async () => {
  const mock = makeMock();
  openSession(mock, 5, 5);
  mock.addMember({ id: MEMBER, familyId: 'fam', locationId: 'waunakee' });
  mock.setWaiver({
    rules: [{ subject_kind: 'membership', subject_type: 'tkd', template_code: 'liability', location_id: null, brand: null, required: true }],
    versions: [{ template_code: 'liability', version_id: 'v1', version_number: 1, require_resign: false, published: true }],
    signatures: [], // nothing signed → missing
  });
  await assert.rejects(
    bookClassSeat(mock.pool, family(['fam']), { sessionId: SESSION, memberId: MEMBER }, { BOOKING_ENABLED: '1', WAIVER_ENFORCEMENT_ENABLED: '1' }),
    (err: any) => err.status === 409 && err.code === 'waiver_required',
  );
  assert.equal(mock.bookings.length, 0, 'no seat is taken when the waiver gate blocks');
});

test('with enforcement on, a covered member books normally', async () => {
  const mock = makeMock();
  openSession(mock, 5, 5);
  mock.addMember({ id: MEMBER, familyId: 'fam', locationId: 'waunakee' });
  mock.setWaiver({
    rules: [{ subject_kind: 'membership', subject_type: 'tkd', template_code: 'liability', location_id: null, brand: null, required: true }],
    versions: [{ template_code: 'liability', version_id: 'v1', version_number: 1, require_resign: false, published: true }],
    signatures: [{ subject_id: MEMBER, template_code: 'liability', version_id: 'v1', version_number: 1 }], // signed current → covered
  });
  const res = await bookClassSeat(mock.pool, family(['fam']), { sessionId: SESSION, memberId: MEMBER }, { BOOKING_ENABLED: '1', WAIVER_ENFORCEMENT_ENABLED: '1' });
  assert.equal(res.status, 201);
  assert.equal((res.body as any).result, 'booked');
});

// --- capacity -> waitlist --------------------------------------------------

test('the booking that would exceed capacity goes to the waitlist, not rejected', async () => {
  const mock = makeMock();
  openSession(mock, 1, 2); // one seat, waitlist of two
  mock.addMember({ id: MEMBER, familyId: 'famA', locationId: 'waunakee' });
  mock.addMember({ id: MEMBER_B, familyId: 'famB', locationId: 'waunakee' });
  const first = await bookClassSeat(mock.pool, family(['famA']), { sessionId: SESSION, memberId: MEMBER }, ON);
  const second = await bookClassSeat(mock.pool, family(['famB']), { sessionId: SESSION, memberId: MEMBER_B }, ON);
  assert.equal((first.body as any).result, 'booked');
  assert.equal(second.status, 201);
  assert.equal((second.body as any).result, 'waitlist', 'a full class waitlists instead of confirming or rejecting');
  assert.equal(mock.bookings.filter(b => b.status === 'booked').length, 1);
  assert.equal(mock.bookings.filter(b => b.status === 'waitlist').length, 1);
});

test('a class and waitlist that are both full refuse the booking', async () => {
  const mock = makeMock();
  openSession(mock, 1, 1);
  mock.addBooking({ id: 'b1', sessionId: SESSION, memberId: 'm-booked', status: 'booked' });
  mock.addBooking({ id: 'b2', sessionId: SESSION, memberId: 'm-wait', status: 'waitlist' });
  mock.addMember({ id: MEMBER, familyId: 'fam', locationId: 'waunakee' });
  await assert.rejects(
    bookClassSeat(mock.pool, family(['fam']), { sessionId: SESSION, memberId: MEMBER }, ON),
    (err: any) => err.status === 409 && err.code === 'full',
  );
});

// --- double-book -----------------------------------------------------------

test('the same member cannot double-book a session (pre-check)', async () => {
  const mock = makeMock();
  openSession(mock, 5, 5);
  mock.addMember({ id: MEMBER, familyId: 'fam', locationId: 'waunakee' });
  const first = await bookClassSeat(mock.pool, family(['fam']), { sessionId: SESSION, memberId: MEMBER }, ON);
  assert.equal((first.body as any).result, 'booked');
  await assert.rejects(
    bookClassSeat(mock.pool, family(['fam']), { sessionId: SESSION, memberId: MEMBER }, ON),
    (err: any) => err.status === 409 && err.code === 'already_booked',
  );
  assert.equal(mock.bookings.filter(b => b.memberId === MEMBER && (b.status === 'booked' || b.status === 'waitlist')).length, 1);
});

test('the last-seat race is handled by the insert guard (on conflict backstop)', async () => {
  const mock = makeMock();
  openSession(mock, 5, 5);
  mock.addMember({ id: MEMBER, familyId: 'fam', locationId: 'waunakee' });
  // A concurrent booker already won the seat for this member. Simulate the race
  // window: the pre-check reads empty (stale snapshot), so execution reaches the
  // insert. The database (partial unique index) admits only one active seat, so
  // the insert returns no row and the loser is told it already exists.
  mock.addBooking({ id: 'race', sessionId: SESSION, memberId: MEMBER, status: 'booked' });
  mock.blindHeldCheck = true;
  await assert.rejects(
    bookClassSeat(mock.pool, family(['fam']), { sessionId: SESSION, memberId: MEMBER }, ON),
    (err: any) => err.status === 409 && err.code === 'already_booked',
  );
  assert.equal(mock.bookings.filter(b => b.memberId === MEMBER && b.status === 'booked').length, 1, 'only one seat exists after the race');
});

// --- ownership -------------------------------------------------------------

test("a family cannot book a member that isn't theirs", async () => {
  const mock = makeMock();
  openSession(mock, 5, 5);
  mock.addMember({ id: MEMBER, familyId: 'someone-else', locationId: 'waunakee' });
  await assert.rejects(
    bookClassSeat(mock.pool, family(['my-family']), { sessionId: SESSION, memberId: MEMBER }, ON),
    (err: any) => err.status === 404,
  );
  assert.equal(mock.bookings.length, 0);
});

test('a member-role actor can book only itself', async () => {
  const mock = makeMock();
  openSession(mock, 5, 5);
  mock.addMember({ id: MEMBER, familyId: 'fam', locationId: 'waunakee' });
  const self: Actor = { role: 'member', email: 'kid@example.test', locationIds: [], familyIds: ['fam'], memberId: MEMBER_B, canFinance: false, exp: Math.floor(Date.now() / 1000) + 3600 };
  await assert.rejects(
    bookClassSeat(mock.pool, self, { sessionId: SESSION, memberId: MEMBER }, ON),
    (err: any) => err.status === 404,
  );
});

test('a membership that does not reach the school is refused', async () => {
  const mock = makeMock();
  openSession(mock, 5, 5);
  mock.addMember({ id: MEMBER, familyId: 'fam', locationId: 'verona' });
  mock.grantAccess(MEMBER, ['verona']); // not waunakee (the session's school)
  await assert.rejects(
    bookClassSeat(mock.pool, family(['fam']), { sessionId: SESSION, memberId: MEMBER }, ON),
    (err: any) => err.status === 403 && err.code === 'wrong_school',
  );
});

test('a session that is not scheduled is closed to booking', async () => {
  const mock = makeMock();
  mock.addSession({ id: SESSION, locationId: 'waunakee', capacity: 5, waitlistCapacity: 5, status: 'cancelled' });
  mock.addMember({ id: MEMBER, familyId: 'fam', locationId: 'waunakee' });
  await assert.rejects(
    bookClassSeat(mock.pool, family(['fam']), { sessionId: SESSION, memberId: MEMBER }, ON),
    (err: any) => err.status === 409 && err.code === 'session_closed',
  );
});

test('staff can book a member at their school but not outside their scope', async () => {
  const mock = makeMock();
  openSession(mock, 5, 5);
  mock.addMember({ id: MEMBER, familyId: 'fam', locationId: 'waunakee' });
  const ok = await bookClassSeat(mock.pool, staff(['waunakee']), { sessionId: SESSION, memberId: MEMBER }, ON);
  assert.equal(ok.status, 201);
  // A new member and a fresh mock for the out-of-scope case.
  const mock2 = makeMock();
  mock2.addSession({ id: SESSION, locationId: 'waunakee', capacity: 5, waitlistCapacity: 5, status: 'scheduled' });
  mock2.addMember({ id: MEMBER, familyId: 'fam', locationId: 'waunakee' });
  await assert.rejects(
    bookClassSeat(mock2.pool, staff(['verona']), { sessionId: SESSION, memberId: MEMBER }, ON),
    (err: any) => err.status === 404,
  );
  assert.equal(mock2.bookings.length, 0);
});

// --- cancel ----------------------------------------------------------------

test('a cancel frees the seat and promotes the head of the waitlist', async () => {
  const mock = makeMock();
  openSession(mock, 1, 2);
  mock.addMember({ id: MEMBER, familyId: 'fam', locationId: 'waunakee' });
  mock.addBooking({ id: BOOKING, sessionId: SESSION, memberId: MEMBER, status: 'booked' });
  mock.addBooking({ id: 'wait-1', sessionId: SESSION, memberId: 'm-first', status: 'waitlist' });
  mock.addBooking({ id: 'wait-2', sessionId: SESSION, memberId: 'm-second', status: 'waitlist' });
  const res = await cancelClassSeat(mock.pool, family(['fam']), { bookingId: BOOKING }, ON);
  assert.equal(res.status, 200);
  const body = res.body as any;
  assert.equal(body.cancelled, true);
  assert.equal(body.wasActive, true);
  assert.equal(body.promotedBookingId, 'wait-1', 'the first waitlisted member is promoted');
  assert.equal(body.charged, false);
  assert.equal(mock.bookings.find(b => b.id === BOOKING)!.status, 'cancelled');
  assert.equal(mock.bookings.find(b => b.id === 'wait-1')!.status, 'booked');
  assert.equal(mock.bookings.find(b => b.id === 'wait-2')!.status, 'waitlist');
});

test('cancelling a waitlisted booking frees no confirmed seat, so no promotion', async () => {
  const mock = makeMock();
  openSession(mock, 1, 2);
  mock.addMember({ id: MEMBER, familyId: 'fam', locationId: 'waunakee' });
  mock.addBooking({ id: 'b-booked', sessionId: SESSION, memberId: 'm-booked', status: 'booked' });
  mock.addBooking({ id: BOOKING, sessionId: SESSION, memberId: MEMBER, status: 'waitlist' });
  mock.addBooking({ id: 'wait-2', sessionId: SESSION, memberId: 'm-second', status: 'waitlist' });
  const res = await cancelClassSeat(mock.pool, family(['fam']), { bookingId: BOOKING }, ON);
  assert.equal((res.body as any).promotedBookingId, null);
  assert.equal(mock.bookings.find(b => b.id === 'wait-2')!.status, 'waitlist', 'the other waitlister is not promoted');
});

test("a family cannot cancel another family's booking", async () => {
  const mock = makeMock();
  openSession(mock, 1, 2);
  mock.addMember({ id: MEMBER, familyId: 'someone-else', locationId: 'waunakee' });
  mock.addBooking({ id: BOOKING, sessionId: SESSION, memberId: MEMBER, status: 'booked' });
  await assert.rejects(
    cancelClassSeat(mock.pool, family(['my-family']), { bookingId: BOOKING }, ON),
    (err: any) => err.status === 404,
  );
  assert.equal(mock.bookings.find(b => b.id === BOOKING)!.status, 'booked', 'the booking is untouched');
});

test('cancelling an already-cancelled booking is an idempotent no-op', async () => {
  const mock = makeMock();
  openSession(mock, 1, 2);
  mock.addMember({ id: MEMBER, familyId: 'fam', locationId: 'waunakee' });
  mock.addBooking({ id: BOOKING, sessionId: SESSION, memberId: MEMBER, status: 'cancelled' });
  const res = await cancelClassSeat(mock.pool, family(['fam']), { bookingId: BOOKING }, ON);
  assert.equal(res.status, 200);
  assert.equal((res.body as any).wasActive, false);
  assert.equal((res.body as any).promotedBookingId, null);
});
