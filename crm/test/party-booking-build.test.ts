/**
 * Party booking build: the real catalog read + staff bookings list.
 *
 * DB-free via a mock pool. Covers the timestamptz normalization (a Date from
 * node-pg vs an ISO string, both shown in America/Chicago) that the empty-catalog
 * path never exercised, and the staff list's gate + school scope. Never charges.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Sql, SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import { listPartyBookingCatalog, listStaffPartyBookings } from '../src/parties.ts';

// 2026-12-06 17:00Z === 11:00 America/Chicago (CST, UTC-6).
const START = new Date('2026-12-06T17:00:00.000Z');
const END = new Date('2026-12-06T19:00:00.000Z');

function pool(handler: (sql: string) => { rows: unknown[] }): SqlPool {
  const run = async (sql: string) => { const r = handler(sql); return { rows: r.rows, rowCount: r.rows.length }; };
  return { query: (s: string) => run(s), connect: async () => ({ query: (s: string) => run(s), release() {} } as unknown as Sql) } as unknown as SqlPool;
}

const admin = { role: 'admin', locationIds: [] };
const ninjaStaff = { role: 'staff', locationIds: ['goninjaW'] };

test('catalog normalizes a Date slot to America/Chicago and a UTC instant', async () => {
  const p = pool((sql) => {
    if (/from party_packages/i.test(sql)) return { rows: [{ id: 'pk1', name: 'Ninja Warrior Party', duration_min: 120, price_cents: 29900, deposit_cents: 5000, guest_capacity: 15 }] };
    if (/from party_slots/i.test(sql)) return { rows: [{ id: 'sl1', location_id: 'goninjaW', starts_at: START, ends_at: END }] };
    return { rows: [] }; // addons
  });
  const catalog = await listPartyBookingCatalog(p as unknown as Sql, { locationId: 'goninjaW', asOf: '2026-12-01' });
  assert.equal(catalog.slots.length, 1);
  assert.equal(catalog.slots[0].date, '2026-12-06');
  assert.equal(catalog.slots[0].time, '11:00');              // Chicago wall clock, not 17:00 UTC
  assert.ok(catalog.slots[0].startsAt.endsWith('Z'));         // stored instant stays UTC
  assert.match(catalog.slots[0].when, /11:00 AM/);
  assert.equal(catalog.packages[0].packageId, 'pk1');
});

test('staff list: a non-staff actor is refused', async () => {
  const p = pool(() => ({ rows: [] }));
  await assert.rejects(
    () => listStaffPartyBookings(p, { role: 'member', locationIds: [] }, ''),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('staff list maps rows, shows Chicago time, and never reports a charge', async () => {
  const p = pool((sql) => /from party_bookings/i.test(sql)
    ? { rows: [{ booking_key: 'party_abc', location_id: 'goninjaW', package_name: 'Ninja Warrior Party', child_name: 'Sam Sample', guest_count: 10, party_starts_at: START, status: 'booked', payment_status: 'full_intent', charged: false }] }
    : { rows: [] });
  const res = await listStaffPartyBookings(p, admin, '');
  const body = res.body as { bookings: Array<Record<string, unknown>>; charges: boolean };
  assert.equal(body.charges, false);
  assert.equal(body.bookings.length, 1);
  assert.equal(body.bookings[0].childName, 'Sam Sample');
  assert.match(String(body.bookings[0].when), /Dec 6 · 11:00 AM/);
});

test('staff list is scoped: a booking outside the actor schools is filtered out', async () => {
  const p = pool((sql) => /from party_bookings/i.test(sql)
    ? { rows: [{ booking_key: 'party_v', location_id: 'goninjaV', package_name: 'P', child_name: 'Verona Kid', guest_count: 8, party_starts_at: START, status: 'booked', payment_status: 'unpaid', charged: false }] }
    : { rows: [] });
  const res = await listStaffPartyBookings(p, ninjaStaff, ''); // staff can see only goninjaW
  assert.equal((res.body as { bookings: unknown[] }).bookings.length, 0);
});
