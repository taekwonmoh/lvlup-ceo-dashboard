/**
 * Class booking card-on-file gate vs the daily billing switch in the database.
 * DB-free: the mock returns an active member with a billable membership and
 * zero payment_profiles rows.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '../src/auth.ts';
import type { Sql, SqlPool } from '../src/query.ts';
import { bookClassSeat } from '../src/booking-capacity.ts';
import { bookFamilyForClass } from '../src/family-booking.ts';

const SESSION = '00000000-0000-4000-9000-000000000001';
const MEMBER = '00000000-0000-4000-9000-000000000002';
const FAM = '00000000-0000-4000-9000-0000000000f0';

type Booking = { id: string; sessionId: string; memberId: string; status: string };

function family(): Actor {
  return {
    role: 'guardian',
    email: 'parent@example.test',
    locationIds: [],
    familyIds: [FAM],
    memberId: null,
    canFinance: false,
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
}

const ENV = { BOOKING_ENABLED: '1', BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'live', AUTHORIZENET_LIVE: '1' };

function makeMock(billing = false) {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const bookings: Booking[] = [];
  const empty = { rows: [] as Record<string, unknown>[], rowCount: 0 };

  const query = async (sql: string, params: unknown[] = []) => {
    const q = sql.replace(/\s+/g, ' ').trim().toLowerCase();
    if (q.includes('/* class-access */')) return { rows: [], rowCount: 0 }; // classes are not limited here
    if (q === 'begin' || q === 'commit' || q === 'rollback') return empty;
    if (q.includes('registration-eligibility')) {
      return {
        rows: [{
          member_id: String(params[0]),
          family_id: FAM,
          location_id: 'waunakee',
          member_status: 'active',
          memberships: [{ status: 'active', manualPayment: false, locationId: 'waunakee', linked: true }],
          profiles: [],
          obligations: [],
        }],
        rowCount: 1,
      };
    }
    if (q.includes('from class_sessions where id =')) {
      return {
        rows: [{
          id: SESSION,
          location_id: 'waunakee',
          capacity: 8,
          waitlist_capacity: 2,
          status: 'scheduled',
          starts_at: '2027-06-15T18:00:00.000Z',
          cancel_cutoff_min: 120,
        }],
        rowCount: 1,
      };
    }
    if (q.includes('from members where family_id = any')) {
      return {
        rows: [{ id: MEMBER, family_id: FAM, first_name: 'Riley', last_name: 'Sample', location_id: 'waunakee' }],
        rowCount: 1,
      };
    }
    if (q.includes('from members where id =')) {
      return { rows: [{ id: MEMBER, family_id: FAM, location_id: 'waunakee', first_name: 'Riley', last_name: 'Sample' }], rowCount: 1 };
    }
    if (q.includes('/* location-grant')) return empty;
    if (q.includes('membership_location_access') && q.includes('as ok')) {
      return { rows: [{ ok: true }], rowCount: 1 };
    }
    if (q.includes('select member_id, status from bookings') && q.includes('member_id = any')) {
      return empty;
    }
    // Staff marked nobody here "Did not come".
    if (q.includes("status = 'no_show' or (")) return { rows: [], rowCount: 0 };
    if (q.includes('from bookings where session_id') && q.includes('and member_id =') && q.includes("'booked', 'waitlist'")) {
      const held = bookings.find(b => b.sessionId === String(params[0]) && b.memberId === String(params[1]) && (b.status === 'booked' || b.status === 'waitlist'));
      return held ? { rows: [{ id: held.id, status: held.status }], rowCount: 1 } : empty;
    }
    if (q.includes('from bookings where session_id') && q.includes("status = 'booked'")) {
      return { rows: [{ n: bookings.filter(b => b.sessionId === String(params[0]) && b.status === 'booked').length }], rowCount: 1 };
    }
    if (q.includes('from bookings where session_id') && q.includes("status = 'waitlist'")) {
      return { rows: [{ n: bookings.filter(b => b.sessionId === String(params[0]) && b.status === 'waitlist').length }], rowCount: 1 };
    }
    if (q.includes('insert into bookings')) {
      const row: Booking = { id: uuid(), sessionId: String(params[0]), memberId: String(params[1]), status: String(params[2]) };
      bookings.push(row);
      return { rows: [{ id: row.id, status: row.status }], rowCount: 1 };
    }
    if (q.includes('hold-window')) return { rows: [{ n: 0, checkin_override: false }], rowCount: 1 };
    if (q.includes('from recurring_billing_config')) return { rows: [{ enabled: billing, dry_run: !billing }], rowCount: 1 };
    if (q.includes('from merchant_accounts')) {
      return { rows: [{ location_id: 'waunakee', environment: 'live', tuition_billing_on: true, billing_paused: false, start_on: '2026-01-01' }], rowCount: 1 };
    }
    if (q.includes('from gymdesk_settings')) return empty;
    if (/payment_splits|payer_payment_methods/.test(sql)) return { rows: [], rowCount: 0 }; // no split payments here
    throw new Error('unexpected SQL: ' + sql);
  };

  const client: Sql = { query };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, bookings };
}

test('an active member with no card books a class seat before this CRM bills tuition, even with card charges on', async () => {
  const mock = makeMock();
  const res = await bookClassSeat(
    mock.pool,
    family(),
    { sessionId: SESSION, memberId: MEMBER },
    ENV,
  );
  assert.equal(res.status, 201);
  assert.equal((res.body as { result?: string }).result, 'booked');
  assert.equal(mock.bookings.length, 1);
});

test('the same member is blocked with the card-on-file error once this CRM bills tuition', async () => {
  const mock = makeMock(true);
  await assert.rejects(
    () => bookClassSeat(
      mock.pool,
      family(),
      { sessionId: SESSION, memberId: MEMBER },
      ENV,
    ),
    (err: { status?: number; code?: string; message?: string }) => {
      assert.equal(err.status, 409);
      assert.equal(err.code, 'no_payment_method');
      assert.equal(err.message, 'Please update your payment method');
      return true;
    },
  );
  assert.equal(mock.bookings.length, 0);
});

test('family class booking follows the same card-on-file billing gate', async () => {
  const off = makeMock();
  const booked = await bookFamilyForClass(off.pool, ENV, {
    actor: family(),
    sessionId: SESSION,
    memberIds: [MEMBER],
  });
  assert.equal(booked.results[0].result, 'booked');

  const on = makeMock(true);
  const blocked = await bookFamilyForClass(on.pool, ENV, {
    actor: family(),
    sessionId: SESSION,
    memberIds: [MEMBER],
  });
  assert.equal(blocked.results[0].result, 'unavailable');
  assert.equal(blocked.results[0].message, 'Please update your payment method');
  assert.equal(on.bookings.length, 0);
});
