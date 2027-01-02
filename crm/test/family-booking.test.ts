/**
 * Family multi-member booking & event registration (family-booking). DB-free and
 * network-free. It proves the convenience layer over the shipped per-member paths:
 *
 *   - resolveFamilySelection accepts ONLY the signed-in parent's own household
 *     members; any id outside the family is a 404.
 *   - bookFamilyForClass gated OFF (BOOKING_ENABLED != '1') is a read-only PREVIEW:
 *     it writes no booking, and it walks the members so capacity rolls the overflow
 *     to the waitlist per member. Gated ON it books each member live through
 *     `bookClassSeat` (one booking row per member) with the same capacity → waitlist.
 *   - registerFamilyForEvent prices EACH member at the MEMBER price (or a chosen
 *     tier), persists nothing, charges nothing, and waitlists the members past
 *     capacity. A tier that is not on the event is rejected.
 *   - every result carries charged:false, and no live-charge / gateway SQL is ever
 *     issued (a forbidden-SQL guard asserts zero).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '../src/auth.ts';
import type { Sql, SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import {
  bookFamilyForClass,
  registerFamilyForEvent,
  resolveFamilySelection,
  loadHouseholdMembers,
  loadPublicEventById,
  eventRegistrationEnabled,
  isFamilyBookingPath,
  handleFamilyBooking,
} from '../src/family-booking.ts';

// ===========================================================================
// In-memory pg mock: members (with a family), class_sessions, bookings, events +
// price tiers, and membership_location_access. Enforces the partial unique index
// (one active seat per member per session) on insert. A forbidden-SQL guard trips
// on any live-charge / gateway path.
// ===========================================================================

type Member = { id: string; family_id: string | null; first_name: string; last_name: string; location_id: string };
type Session = { id: string; location_id: string; capacity: number; waitlist_capacity: number; status: string };
type Booking = { id: string; session_id: string; member_id: string | null; status: string; seq: number };
type EventRow = Record<string, any>;
type Tier = { id: string; event_id: string; name: string; amount_cents: number; member_only: boolean; capacity: number | null; sort: number; active: boolean };

type Mock = {
  pool: SqlPool;
  bookings: Booking[];
  forbidden: number;
  addMember: (m: Member) => void;
  addSession: (s: Session) => void;
  addBooking: (b: Omit<Booking, 'seq'>) => void;
  grant: (memberId: string, schools: string[]) => void;
  addEvent: (e: EventRow) => void;
  addTier: (t: Omit<Tier, 'active'> & { active?: boolean }) => void;
};

function makeMock(): Mock {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const members = new Map<string, Member>();
  const sessions = new Map<string, Session>();
  const events = new Map<string, EventRow>();
  const tiers: Tier[] = [];
  const access = new Map<string, Set<string>>();
  const bookings: Booking[] = [];
  const state = { forbidden: 0 };
  const empty = { rows: [] as Record<string, unknown>[], rowCount: 0 };

  const active = (sessionId: string, memberId: string) =>
    bookings.find(b => b.session_id === sessionId && b.member_id === memberId && (b.status === 'booked' || b.status === 'waitlist'));

  const query = async (text: string, params: unknown[] = []) => {
    const q = text.replace(/\s+/g, ' ').trim().toLowerCase();
    if (q.includes('/* class-access */')) return { rows: [], rowCount: 0 }; // classes are not limited here
    if (q === 'begin' || q === 'commit' || q === 'rollback') return empty;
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

    // Guard: no live-charge / gateway SQL may ever run from this flow.
    if (/\bauthorize\b|submitcharge|gateway|charged\s*=\s*true|\bbilling\b|opaquedata|transactionkey|\brefund\b/.test(q)) {
      state.forbidden++;
      return empty;
    }

    // --- members ---
    if (q.includes('from members where family_id = any')) {
      const fams = (params[0] as string[]) || [];
      const rows = [...members.values()].filter(m => m.family_id && fams.includes(m.family_id))
        .sort((a, b) => (a.first_name + a.last_name + a.id).localeCompare(b.first_name + b.last_name + b.id));
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from members where id =')) {
      const m = members.get(String(params[0]));
      return m ? { rows: [{ ...m }], rowCount: 1 } : empty;
    }

    // --- class_sessions ---
    if (q.includes('from class_sessions where id =')) {
      const s = sessions.get(String(params[0]));
      return s
        ? { rows: [{ id: s.id, location_id: s.location_id, capacity: s.capacity, waitlist_capacity: s.waitlist_capacity, status: s.status, starts_at: '2027-06-15T18:00:00.000Z' }], rowCount: 1 }
        : empty;
    }

    // --- familyHasLocationAccess ---
    if (q.includes('/* location-grant')) return empty;
    if (q.includes('membership_location_access') && q.includes('as ok')) {
      const schools = access.get(String(params[0])) || new Set<string>();
      return { rows: [{ ok: schools.has(String(params[1])) }], rowCount: 1 };
    }

    // --- bookings: preview held (array), double-book pre-check (single) ---
    if (q.includes('select member_id, status from bookings') && q.includes('member_id = any')) {
      const ids = (params[1] as string[]) || [];
      const rows = bookings
        .filter(b => b.session_id === String(params[0]) && b.member_id && ids.includes(b.member_id) && (b.status === 'booked' || b.status === 'waitlist'))
        .map(b => ({ member_id: b.member_id }));
      return { rows, rowCount: rows.length };
    }
    // Staff marked nobody here "Did not come".
    if (q.includes("status = 'no_show' or (")) return { rows: [], rowCount: 0 };
    if (q.includes('from bookings where session_id') && q.includes('and member_id =') && q.includes("'booked', 'waitlist'")) {
      const held = active(String(params[0]), String(params[1]));
      return held ? { rows: [{ id: held.id, status: held.status }], rowCount: 1 } : empty;
    }
    if (q.includes('from bookings where session_id') && q.includes("status = 'booked'")) {
      const n = bookings.filter(b => b.session_id === String(params[0]) && b.status === 'booked').length;
      return { rows: [{ n }], rowCount: 1 };
    }
    if (q.includes('from bookings where session_id') && q.includes("status = 'waitlist'")) {
      const n = bookings.filter(b => b.session_id === String(params[0]) && b.status === 'waitlist').length;
      return { rows: [{ n }], rowCount: 1 };
    }
    if (q.includes('insert into bookings')) {
      const [sessionId, memberId, status] = params as string[];
      if (active(String(sessionId), String(memberId))) return empty; // on conflict do nothing
      const row: Booking = { id: uuid(), session_id: String(sessionId), member_id: String(memberId), status: String(status), seq: ++seq };
      bookings.push(row);
      return { rows: [{ id: row.id, status: row.status }], rowCount: 1 };
    }

    // --- events + tiers ---
    if (q.includes('from events where id =')) {
      const e = events.get(String(params[0]));
      return e ? { rows: [{ ...e }], rowCount: 1 } : empty;
    }
    if (q.includes('from event_price_tiers where event_id =')) {
      const rows = tiers.filter(t => t.event_id === String(params[0]) && t.active)
        .sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name))
        .map(t => ({ id: t.id, name: t.name, amount_cents: t.amount_cents, member_only: t.member_only, capacity: t.capacity, sort: t.sort }));
      return { rows, rowCount: rows.length };
    }

    if (q.includes('hold-window')) return { rows: [{ n: 0, checkin_override: false }], rowCount: 1 };
    if (q.includes('from recurring_billing_config')) return { rows: [{ enabled: false, dry_run: true }], rowCount: 1 };
    if (q.includes('from gymdesk_settings')) return empty;
    if (q.includes('from gn_settings')) return empty;
    if (/payment_splits|payer_payment_methods/.test(text)) return { rows: [], rowCount: 0 }; // no split payments here
    throw new Error('unexpected SQL: ' + text);
  };

  const client: Sql = { query };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return {
    pool,
    bookings,
    get forbidden() { return state.forbidden; },
    addMember: m => members.set(m.id, m),
    addSession: s => sessions.set(s.id, s),
    addBooking: b => bookings.push({ ...b, seq: ++seq }),
    grant: (memberId, schools) => {
      const set = access.get(memberId) || new Set<string>();
      for (const s of schools) set.add(s);
      access.set(memberId, set);
    },
    addEvent: e => events.set(String(e.id), e),
    addTier: t => tiers.push({ active: true, ...t }),
  } as Mock;
}

// Fixed ids (valid v4-shaped uuids).
const FAM = '00000000-0000-4000-9000-0000000000f0';
const RILEY = '00000000-0000-4000-9000-000000000001';
const AVERY = '00000000-0000-4000-9000-000000000002';
const PARKER = '00000000-0000-4000-9000-000000000003';
const OUTSIDER = '00000000-0000-4000-9000-0000000000aa';
const SESSION = '00000000-0000-4000-9000-000000000010';
const EVENT = '00000000-0000-4000-9000-000000000020';
const ON = { BOOKING_ENABLED: '1' };
const OFF = { BOOKING_ENABLED: '0' };

function guardian(familyIds = [FAM]): Actor {
  return { role: 'guardian', email: 'parent@example.test', locationIds: [], familyIds, memberId: null, canFinance: false, exp: Math.floor(Date.now() / 1000) + 3600 };
}
function memberActor(memberId: string, familyIds = [FAM]): Actor {
  return { role: 'member', email: 'kid@example.test', locationIds: [], familyIds, memberId, canFinance: false, exp: Math.floor(Date.now() / 1000) + 3600 };
}
function staff(): Actor {
  return { role: 'staff', email: 'staff@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: Math.floor(Date.now() / 1000) + 3600 };
}

function seedFamily(mock: Mock) {
  mock.addMember({ id: RILEY, family_id: FAM, first_name: 'Riley', last_name: 'Sample', location_id: 'waunakee' });
  mock.addMember({ id: AVERY, family_id: FAM, first_name: 'Avery', last_name: 'Sample', location_id: 'waunakee' });
  mock.addMember({ id: PARKER, family_id: FAM, first_name: 'Parker', last_name: 'Sample', location_id: 'waunakee' });
  mock.addMember({ id: OUTSIDER, family_id: '00000000-0000-4000-9000-0000000000ff', first_name: 'Nope', last_name: 'Else', location_id: 'verona' });
  mock.grant(RILEY, ['waunakee']);
  mock.grant(AVERY, ['waunakee']);
  mock.grant(PARKER, ['waunakee']);
}

// ---------------------------------------------------------------------------
// Dispatcher + flags.
// ---------------------------------------------------------------------------

test('isFamilyBookingPath matches the family booking and reservation routes', () => {
  assert.equal(isFamilyBookingPath('POST', ['v1', 'family', 'class-bookings']), true);
  assert.equal(isFamilyBookingPath('POST', ['v1', 'family', 'event-registrations']), true);
  assert.equal(isFamilyBookingPath('GET', ['v1', 'family', 'reservations']), true);
  assert.equal(isFamilyBookingPath('GET', ['v1', 'family', 'schedule']), true);
  assert.equal(isFamilyBookingPath('GET', ['v1', 'family', 'schedule', '00000000-0000-4000-9000-000000000021', 'roster']), true);
  assert.equal(isFamilyBookingPath('GET', ['v1', 'family', 'events']), true);
  assert.equal(isFamilyBookingPath('GET', ['v1', 'family', 'private-lessons']), true);
  assert.equal(isFamilyBookingPath('GET', ['v1', 'family', 'events', '00000000-0000-4000-9000-000000000041', 'roster']), true);
  assert.equal(isFamilyBookingPath('GET', ['v1', 'family', 'class-bookings']), false);
  assert.equal(isFamilyBookingPath('POST', ['v1', 'family']), false);
  assert.equal(isFamilyBookingPath('POST', ['v1', 'family', 'other']), false);
});

test('eventRegistrationEnabled is true only for "1"', () => {
  assert.equal(eventRegistrationEnabled({ EVENT_PUBLIC_BOOKING_ENABLED: '1' }), true);
  assert.equal(eventRegistrationEnabled({ EVENT_REGISTRATION_ENABLED: '1' }), true);
  assert.equal(eventRegistrationEnabled({ EVENT_PUBLIC_BOOKING_ENABLED: '0' }), false);
  assert.equal(eventRegistrationEnabled({}), false);
  assert.equal(eventRegistrationEnabled(null), false);
});

// ---------------------------------------------------------------------------
// Household resolution.
// ---------------------------------------------------------------------------

test('loadHouseholdMembers: guardian gets the whole family; member gets only itself', async () => {
  const mock = makeMock();
  seedFamily(mock);
  const all = await loadHouseholdMembers(mock.pool, guardian());
  assert.deepEqual(all.map(m => m.id).sort(), [RILEY, AVERY, PARKER].sort());
  const solo = await loadHouseholdMembers(mock.pool, memberActor(RILEY));
  assert.deepEqual(solo.map(m => m.id), [RILEY]);
});

test('resolveFamilySelection rejects a member outside the household with a 404', async () => {
  const mock = makeMock();
  seedFamily(mock);
  await assert.rejects(
    () => resolveFamilySelection(mock.pool, guardian(), [RILEY, OUTSIDER]),
    (err: unknown) => err instanceof CrmError && err.status === 404,
  );
});

test('resolveFamilySelection: empty selection is a 400; dupes collapse; order preserved', async () => {
  const mock = makeMock();
  seedFamily(mock);
  await assert.rejects(() => resolveFamilySelection(mock.pool, guardian(), []), (e: unknown) => e instanceof CrmError && e.status === 400);
  const picked = await resolveFamilySelection(mock.pool, guardian(), [AVERY, RILEY, AVERY]);
  assert.deepEqual(picked.map(m => m.id), [AVERY, RILEY]);
});

test('a member-role actor cannot book a sibling (only itself resolves)', async () => {
  const mock = makeMock();
  seedFamily(mock);
  await assert.rejects(
    () => resolveFamilySelection(mock.pool, memberActor(RILEY), [RILEY, AVERY]),
    (err: unknown) => err instanceof CrmError && err.status === 404,
  );
});

test('staff/anonymous cannot use the family flow', async () => {
  const mock = makeMock();
  seedFamily(mock);
  mock.addSession({ id: SESSION, location_id: 'waunakee', capacity: 10, waitlist_capacity: 5, status: 'scheduled' });
  await assert.rejects(
    () => bookFamilyForClass(mock.pool, ON, { actor: staff(), sessionId: SESSION, memberIds: [RILEY] }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  await assert.rejects(
    () => bookFamilyForClass(mock.pool, ON, { actor: null, sessionId: SESSION, memberIds: [RILEY] }),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
});

// ---------------------------------------------------------------------------
// Class booking — preview (gate off) and live (gate on).
// ---------------------------------------------------------------------------

test('bookFamilyForClass gate OFF previews each member and writes nothing', async () => {
  const mock = makeMock();
  seedFamily(mock);
  mock.addSession({ id: SESSION, location_id: 'waunakee', capacity: 10, waitlist_capacity: 5, status: 'scheduled' });
  const res = await bookFamilyForClass(mock.pool, OFF, { actor: guardian(), sessionId: SESSION, memberIds: [RILEY, AVERY, PARKER] });
  assert.equal(res.mode, 'preview');
  assert.equal(res.enabled, false);
  assert.equal(res.persisted, false);
  assert.equal(res.charged, false);
  assert.equal(res.booked, 3);
  assert.equal(res.results.every(r => r.result === 'booked' && r.bookingId === null), true);
  assert.equal(mock.bookings.length, 0); // nothing written
});

test('class gate OFF: capacity rolls the overflow members to the waitlist, in order', async () => {
  const mock = makeMock();
  seedFamily(mock);
  mock.addSession({ id: SESSION, location_id: 'waunakee', capacity: 2, waitlist_capacity: 5, status: 'scheduled' });
  const res = await bookFamilyForClass(mock.pool, OFF, { actor: guardian(), sessionId: SESSION, memberIds: [RILEY, AVERY, PARKER] });
  assert.deepEqual(res.results.map(r => r.result), ['booked', 'booked', 'waitlisted']);
  assert.equal(res.booked, 2);
  assert.equal(res.waitlisted, 1);
  assert.equal(mock.bookings.length, 0);
});

test('bookFamilyForClass gate ON books each member live, capacity → waitlist per member', async () => {
  const mock = makeMock();
  seedFamily(mock);
  mock.addSession({ id: SESSION, location_id: 'waunakee', capacity: 2, waitlist_capacity: 5, status: 'scheduled' });
  const res = await bookFamilyForClass(mock.pool, ON, { actor: guardian(), sessionId: SESSION, memberIds: [RILEY, AVERY, PARKER] });
  assert.equal(res.mode, 'live');
  assert.equal(res.persisted, true);
  assert.deepEqual(res.results.map(r => r.result), ['booked', 'booked', 'waitlisted']);
  // One real booking row per member, each with an id, none charged.
  assert.equal(mock.bookings.length, 3);
  assert.equal(res.results.every(r => r.bookingId && r.charged === false), true);
  const statuses = mock.bookings.map(b => b.status).sort();
  assert.deepEqual(statuses, ['booked', 'booked', 'waitlist']);
});

test('class gate ON: a member already on the class comes back "already", the rest still book', async () => {
  const mock = makeMock();
  seedFamily(mock);
  mock.addSession({ id: SESSION, location_id: 'waunakee', capacity: 10, waitlist_capacity: 5, status: 'scheduled' });
  mock.addBooking({ id: '00000000-0000-4000-9000-0000000000b1', session_id: SESSION, member_id: RILEY, status: 'booked' });
  const res = await bookFamilyForClass(mock.pool, ON, { actor: guardian(), sessionId: SESSION, memberIds: [RILEY, AVERY] });
  const byId = Object.fromEntries(res.results.map(r => [r.memberId, r.result]));
  assert.equal(byId[RILEY], 'already');
  assert.equal(byId[AVERY], 'booked');
  // Riley's pre-existing booking + Avery's new one.
  assert.equal(mock.bookings.length, 2);
});

test('class: a member whose home school is not the class school is refused with 403', async () => {
  const mock = makeMock();
  seedFamily(mock); // every child is at waunakee
  mock.addSession({ id: SESSION, location_id: 'eastmad', capacity: 10, waitlist_capacity: 5, status: 'scheduled' });
  await assert.rejects(
    () => bookFamilyForClass(mock.pool, OFF, { actor: guardian(), sessionId: SESSION, memberIds: [RILEY, AVERY] }),
    (e: unknown) => e instanceof CrmError && e.status === 403 && e.code === 'wrong_school',
  );
});

// ---------------------------------------------------------------------------
// Event registration — preview, member pricing, capacity → waitlist.
// ---------------------------------------------------------------------------

function seedEvent(mock: Mock, over: Record<string, any> = {}) {
  mock.addEvent({
    id: EVENT, slug: 'pno-2026', name: "Parents' Night Out", brand: 'goninja', location_id: 'goninjaW',
    event_type: 'pno', starts_on: '2026-12-18', ends_on: null, start_time: '18:00', end_time: '21:00',
    description: 'Sample night.', capacity: 10, registered: 2,
    member_price_cents: 2500, non_member_price_cents: 3500, published: true, spots_display: 'precise',
    show_in_lvlup_member_portal: true, all_schools: false,
    ...over,
  });
}

test('loadPublicEventById builds a PublicEvent with its tiers', async () => {
  const mock = makeMock();
  seedEvent(mock);
  mock.addTier({ id: '00000000-0000-4000-9000-0000000000c1', event_id: EVENT, name: 'Member comp', amount_cents: 2000, member_only: true, capacity: null, sort: 1 });
  const ev = await loadPublicEventById(mock.pool, EVENT);
  assert.ok(ev);
  assert.equal(ev!.memberPriceCents, 2500);
  assert.equal(ev!.tiers.length, 1);
  assert.equal(await loadPublicEventById(mock.pool, '00000000-0000-4000-9000-0000000000d9'), null);
});

test('registerFamilyForEvent: one member-priced registration per child, nothing charged', async () => {
  const mock = makeMock();
  seedFamily(mock);
  seedEvent(mock);
  const res = await registerFamilyForEvent(mock.pool, OFF, { actor: guardian(), eventId: EVENT, memberIds: [RILEY, AVERY, PARKER] });
  assert.equal(res.mode, 'preview');
  assert.equal(res.persisted, false);
  assert.equal(res.charged, false);
  assert.equal(res.registered, 3);
  assert.equal(res.results.every(r => r.result === 'registered' && r.priceCents === 2500), true);
  assert.equal(res.subtotalCents, 7500); // 3 × member price
});

test('event: members past capacity are waitlisted, in order', async () => {
  const mock = makeMock();
  seedFamily(mock);
  seedEvent(mock, { capacity: 3, registered: 2 }); // one seat left
  const res = await registerFamilyForEvent(mock.pool, OFF, { actor: guardian(), eventId: EVENT, memberIds: [RILEY, AVERY, PARKER] });
  assert.deepEqual(res.results.map(r => r.result), ['registered', 'waitlisted', 'waitlisted']);
  assert.equal(res.registered, 1);
  assert.equal(res.waitlisted, 2);
});

test('event: a chosen member tier prices every child at that tier', async () => {
  const mock = makeMock();
  seedFamily(mock);
  seedEvent(mock);
  const TIER = '00000000-0000-4000-9000-0000000000c2';
  mock.addTier({ id: TIER, event_id: EVENT, name: 'Member comp', amount_cents: 2000, member_only: true, capacity: null, sort: 1 });
  const res = await registerFamilyForEvent(mock.pool, OFF, { actor: guardian(), eventId: EVENT, memberIds: [RILEY, AVERY], tier: TIER });
  assert.equal(res.results.every(r => r.priceCents === 2000 && r.tierId === TIER), true);
  assert.equal(res.subtotalCents, 4000);
});

test('event: a tier that is not on the event is rejected', async () => {
  const mock = makeMock();
  seedFamily(mock);
  seedEvent(mock);
  await assert.rejects(
    () => registerFamilyForEvent(mock.pool, OFF, { actor: guardian(), eventId: EVENT, memberIds: [RILEY], tier: '00000000-0000-4000-9000-0000000000c9' }),
    (e: unknown) => e instanceof CrmError && e.status === 400,
  );
});

test('event: a member outside the household is rejected before any registration', async () => {
  const mock = makeMock();
  seedFamily(mock);
  seedEvent(mock);
  await assert.rejects(
    () => registerFamilyForEvent(mock.pool, OFF, { actor: guardian(), eventId: EVENT, memberIds: [RILEY, OUTSIDER] }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

// ---------------------------------------------------------------------------
// Dispatcher end to end + the no-charge invariant.
// ---------------------------------------------------------------------------

test('handleFamilyBooking wires both routes and never issues a charge', async () => {
  const mock = makeMock();
  seedFamily(mock);
  mock.addSession({ id: SESSION, location_id: 'waunakee', capacity: 10, waitlist_capacity: 5, status: 'scheduled' });
  seedEvent(mock);

  const cls = await handleFamilyBooking({
    method: 'POST', parts: ['v1', 'family', 'class-bookings'],
    body: { sessionId: SESSION, memberIds: [RILEY, AVERY] },
    actor: guardian(), pool: mock.pool, env: ON,
  });
  assert.equal(cls.status, 200);
  assert.equal((cls.body as any).charges, false);
  assert.equal((cls.body as any).booking.booked, 2);

  const ev = await handleFamilyBooking({
    method: 'POST', parts: ['v1', 'family', 'event-registrations'],
    body: { eventId: EVENT, memberIds: [RILEY, AVERY, PARKER] },
    actor: guardian(), pool: mock.pool, env: ON,
  });
  assert.equal(ev.status, 200);
  assert.equal((ev.body as any).registration.registered, 3);
  assert.equal((ev.body as any).registration.charged, false);

  assert.equal(mock.forbidden, 0); // no live-charge / gateway SQL ever ran
});
