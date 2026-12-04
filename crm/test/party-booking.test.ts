/**
 * Go Ninja public birthday-party booking with add-ons (parties). DB-free and
 * network-free. Proves the one public, preview / no-charge flow end to end:
 *   - listPartyBookingCatalog surfaces packages, OPEN FUTURE slots, and the add-on
 *     menu for a Go Ninja location only (never an lvlup location).
 *   - priceParty is pure: package + add-ons, and a PER-GUEST add-on (headbands)
 *     scales its line total with the guest count. Total = subtotal, no discount.
 *   - startPartyBooking prices from the catalog (not client numbers), requires a
 *     signed host waiver, records one party_booking_addons row per add-on with the
 *     per-guest quantity, and is idempotent on the client key.
 *   - completePartyBooking is GATED: OFF ⇒ {disabled:true}, writes nothing, cannot
 *     charge; ON ⇒ a PREVIEW payment INTENT only (never a settled charge), and no
 *     live-charge / gateway SQL is ever issued.
 *   - a booking is reachable only by its opaque booking key.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  listPartyBookingCatalog,
  priceParty,
  startPartyBooking,
  completePartyBooking,
  loadPartyBooking,
  partyBookingCalendar,
  partyBookingReceipt,
  partyBookingEnabled,
  newBookingKey,
  isPartyBookingPath,
  handlePartyBooking,
  type PartyAddonOption,
  type PartyPackageOption,
} from '../src/parties.ts';
import type { SqlPool, Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const ASOF = '2026-12-04';

// ===========================================================================
// In-memory pg mock. Seeds a Go Ninja catalog (read-only) and backs the party
// tables. A forbidden-SQL guard trips on any live-charge / gateway path.
// ===========================================================================

type PkgRow = { id: string; location_id: string; name: string; duration_min: number; price_cents: number; deposit_cents: number; guest_capacity: number | null; active: boolean };
type SlotRow = { id: string; location_id: string; starts_at: string; ends_at: string; status: string };
type AddRow = { id: string; location_id: string; code: string; name: string; description: string; price_cents: number; per_guest: boolean; active: boolean };
type BookRow = Record<string, any>;
type BookAddonRow = { booking_id: string; addon_id: string; quantity: number; unit_price_cents: number; addon_name: string; per_guest: boolean };
type WaiverRow = { booking_id: string; role: string; signer_name: string; waiver_version: string | null; signed_on: string | null };

function seedCatalog(): { packages: PkgRow[]; slots: SlotRow[]; addons: AddRow[] } {
  const packages: PkgRow[] = [];
  const slots: SlotRow[] = [];
  const addons: AddRow[] = [];
  for (const loc of ['goninjaW', 'goninjaV']) {
    packages.push(
      { id: `${loc}-pkg-ninja`, location_id: loc, name: 'Ninja Party', duration_min: 90, price_cents: 29900, deposit_cents: 7500, guest_capacity: 15, active: true },
      { id: `${loc}-pkg-plus`, location_id: loc, name: 'Ninja Party Plus', duration_min: 120, price_cents: 39900, deposit_cents: 10000, guest_capacity: 20, active: true },
    );
    slots.push(
      { id: `${loc}-slot-a`, location_id: loc, starts_at: '2027-05-15T11:00:00-05', ends_at: '2027-05-15T13:00:00-05', status: 'open' },
      { id: `${loc}-slot-b`, location_id: loc, starts_at: '2027-05-15T14:00:00-05', ends_at: '2027-05-15T16:00:00-05', status: 'open' },
      // A past slot that must never surface.
      { id: `${loc}-slot-old`, location_id: loc, starts_at: '2026-01-10T11:00:00-06', ends_at: '2026-01-10T13:00:00-06', status: 'open' },
    );
    addons.push(
      { id: `${loc}-add-laser`, location_id: loc, code: 'laser_tag', name: 'Laser Tag Arena', description: 'Laser tag battle.', price_cents: 12000, per_guest: false, active: true },
      { id: `${loc}-add-gaga`, location_id: loc, code: 'gaga_ball', name: 'Gaga Ball Pit', description: 'Gaga ball.', price_cents: 7500, per_guest: false, active: true },
      { id: `${loc}-add-bands`, location_id: loc, code: 'headbands', name: 'Ninja Headbands for the Guest List', description: 'A headband per guest.', price_cents: 600, per_guest: true, active: true },
    );
  }
  return { packages, slots, addons };
}

type MockState = {
  bookings: BookRow[];
  bookingAddons: BookAddonRow[];
  waivers: WaiverRow[];
  forbiddenSql: number;
  insertedChargedTrue: boolean;
};

function makePool(): { pool: SqlPool; state: MockState } {
  const cat = seedCatalog();
  let seq = 0;
  const state: MockState = { bookings: [], bookingAddons: [], waivers: [], forbiddenSql: 0, insertedChargedTrue: false };
  const id = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');

  const run = async (text: string, params: unknown[] = []) => {
    const sql = text.replace(/\s+/g, ' ').trim().toLowerCase();

    // Guard: no live charge / gateway SQL may ever run.
    if (/\bauthorize\b|submitcharge|gateway|charged\s*=\s*true|\bbilling\b|opaquedata|transactionkey|refundtransaction/.test(sql)) {
      state.forbiddenSql++;
      return { rows: [], rowCount: 0 };
    }

    if (sql.startsWith('select id, name, duration_min, price_cents, deposit_cents, guest_capacity from party_packages')) {
      const [loc] = params as [string];
      const rows = cat.packages.filter(p => p.location_id === loc && p.active);
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('select id, location_id, starts_at, ends_at from party_slots')) {
      const [loc, asOf] = params as [string, string];
      const rows = cat.slots.filter(s => s.location_id === loc && s.status === 'open' && String(s.starts_at) >= String(asOf))
        .sort((a, b) => a.starts_at.localeCompare(b.starts_at));
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('select id, code, name, description, price_cents, per_guest from party_addons')) {
      const [loc] = params as [string];
      const rows = cat.addons.filter(a => a.location_id === loc && a.active);
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('select id, booking_key, client_key') && sql.includes('where booking_key =')) {
      const [key] = params as [string];
      const row = state.bookings.find(b => b.booking_key === key);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('select id, booking_key, client_key') && sql.includes('where client_key =')) {
      const [key] = params as [string];
      const row = state.bookings.find(b => b.client_key === key);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('insert into party_bookings')) {
      const [slot_id, package_id, location_id, host_name, host_email, child_name, child_age, guest_count,
        access_key_hash, booking_key, client_key, package_name, party_starts_at, party_ends_at, subtotal_cents, total_cents] = params as any[];
      if (/,\s*true\s*\)/.test(sql) && sql.includes('charged')) state.insertedChargedTrue = true;
      const bid = id();
      state.bookings.push({
        id: bid, slot_id, package_id, location_id, host_name, host_email, child_name, child_age,
        guest_count, status: 'booked', payment_status: 'unpaid', charged: false,
        access_key_hash, booking_key, client_key: client_key ?? null, package_name,
        party_starts_at, party_ends_at, subtotal_cents, total_cents, created_at: null,
      });
      return { rows: [{ id: bid }], rowCount: 1 };
    }
    if (sql.startsWith('insert into party_booking_addons')) {
      const [booking_id, addon_id, quantity, unit_price_cents, addon_name, per_guest] = params as any[];
      if (!state.bookingAddons.some(a => a.booking_id === booking_id && a.addon_id === addon_id)) {
        state.bookingAddons.push({ booking_id, addon_id, quantity, unit_price_cents, addon_name, per_guest });
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('insert into party_waivers')) {
      const [booking_id, , signer_name, waiver_version, signed_on] = params as any[];
      state.waivers.push({ booking_id, role: 'host', signer_name, waiver_version, signed_on });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('select addon_id, addon_name, quantity, unit_price_cents, per_guest from party_booking_addons')) {
      const [bid] = params as [string];
      const rows = state.bookingAddons.filter(a => a.booking_id === bid);
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('select role, signer_name, waiver_version from party_waivers')) {
      const [bid] = params as [string];
      const rows = state.waivers.filter(w => w.booking_id === bid);
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith("update party_bookings set payment_status = 'full_intent'")) {
      const [bid] = params as [string];
      const row = state.bookings.find(b => b.id === bid && b.payment_status === 'unpaid' && b.charged === false);
      if (row) row.payment_status = 'full_intent';
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    throw new Error('unexpected SQL in mock: ' + sql.slice(0, 80));
  };

  const pool = { query: run } as unknown as SqlPool;
  return { pool, state };
}

const db = (pool: SqlPool) => pool as unknown as Sql;

function validBookingBody(extra: Record<string, unknown> = {}) {
  return {
    locationId: 'goninjaW',
    slotId: 'goninjaW-slot-a',
    packageId: 'goninjaW-pkg-ninja',
    guestCount: 10,
    childName: 'Robin Sample',
    childAge: '7',
    hostName: 'Jordan Sample',
    hostEmail: 'jordan.sample@example.test',
    addons: ['laser_tag', 'headbands'],
    waiver: { accepted: true, signerName: 'Jordan Sample' },
    ...extra,
  };
}

// ===========================================================================

test('catalog: Go Ninja packages, future open slots, add-on menu; lvlup rejected', async () => {
  const { pool } = makePool();
  const cat = await listPartyBookingCatalog(db(pool), { locationId: 'goninjaW', asOf: ASOF });
  assert.equal(cat.brand, 'goninja');
  assert.equal(cat.locationId, 'goninjaW');
  assert.ok(cat.packages.length >= 2);
  // Only the two future slots, never the past one.
  assert.equal(cat.slots.length, 2);
  assert.ok(cat.slots.every(s => s.date >= ASOF));
  const bands = cat.addons.find(a => a.code === 'headbands');
  assert.ok(bands && bands.perGuest === true);
  const laser = cat.addons.find(a => a.code === 'laser_tag');
  assert.ok(laser && laser.perGuest === false);
  await assert.rejects(() => listPartyBookingCatalog(db(pool), { locationId: 'waunakee', asOf: ASOF }), (e: unknown) => e instanceof CrmError && e.code === 'not_goninja');
});

test('priceParty: per-guest add-on scales with guest count; total = subtotal', () => {
  const pkg: PartyPackageOption = { packageId: 'p', name: 'Ninja Party', durationMin: 90, priceCents: 29900, priceLabel: '$299', depositCents: 7500, guestCapacity: 15 };
  const laser: PartyAddonOption = { addonId: 'a1', code: 'laser_tag', name: 'Laser Tag', description: '', priceCents: 12000, priceLabel: '$120', perGuest: false };
  const bands: PartyAddonOption = { addonId: 'a2', code: 'headbands', name: 'Headbands', description: '', priceCents: 600, priceLabel: '$6 / guest', perGuest: true };
  const q = priceParty({ pkg, guestCount: 10, addons: [laser, bands] });
  const bandsLine = q.addons.find(a => a.code === 'headbands')!;
  assert.equal(bandsLine.quantity, 10);
  assert.equal(bandsLine.lineCents, 6000); // 600 * 10 guests
  const laserLine = q.addons.find(a => a.code === 'laser_tag')!;
  assert.equal(laserLine.quantity, 1);
  assert.equal(laserLine.lineCents, 12000);
  assert.equal(q.addonsCents, 18000);
  assert.equal(q.subtotalCents, 29900 + 18000);
  assert.equal(q.totalCents, q.subtotalCents);
  assert.equal(q.discountCents, 0);
  // More guests → a larger per-guest line.
  const q2 = priceParty({ pkg, guestCount: 20, addons: [bands] });
  assert.equal(q2.addons[0].lineCents, 12000);
});

test('startPartyBooking: records booking + add-ons (per-guest qty) + host waiver; idempotent', async () => {
  const { pool, state } = makePool();
  const r1 = await startPartyBooking(db(pool), validBookingBody({ clientKey: 'abc' }) as any, { asOf: ASOF });
  assert.equal(r1.status, 'booked');
  assert.equal(r1.charged, false);
  assert.equal(r1.persisted, true);
  assert.equal(r1.reused, false);
  assert.equal(r1.guestCount, 10);
  assert.equal(r1.quote.totalCents, 29900 + 12000 + 600 * 10);
  // One booking, two add-on rows, one host waiver.
  assert.equal(state.bookings.length, 1);
  assert.equal(state.bookingAddons.length, 2);
  const bandRow = state.bookingAddons.find(a => a.addon_name.toLowerCase().includes('headband'))!;
  assert.equal(bandRow.quantity, 10);
  assert.equal(bandRow.per_guest, true);
  assert.equal(state.waivers.length, 1);
  assert.equal(state.waivers[0].role, 'host');
  assert.equal(state.bookings[0].charged, false);
  assert.equal(state.insertedChargedTrue, false);
  // Idempotent on client key: a re-submit adds nothing and returns the same booking.
  const r2 = await startPartyBooking(db(pool), validBookingBody({ clientKey: 'abc' }) as any, { asOf: ASOF });
  assert.equal(r2.reused, true);
  assert.equal(r2.bookingKey, r1.bookingKey);
  assert.equal(state.bookings.length, 1);
});

test('startPartyBooking: a waiver is required', async () => {
  const { pool } = makePool();
  await assert.rejects(
    () => startPartyBooking(db(pool), validBookingBody({ waiver: { accepted: false } }) as any, { asOf: ASOF }),
    (e: unknown) => e instanceof CrmError && e.code === 'waiver_required',
  );
});

test('startPartyBooking: rejects a card payload, a bad slot, and over-capacity', async () => {
  const { pool } = makePool();
  await assert.rejects(
    () => startPartyBooking(db(pool), validBookingBody({ cardNumber: 'xxxx' }) as any, { asOf: ASOF }),
    (e: unknown) => e instanceof CrmError && (e.code === 'card_not_accepted' || e.code === 'phone_not_accepted'),
  );
  await assert.rejects(
    () => startPartyBooking(db(pool), validBookingBody({ slotId: 'nope' }) as any, { asOf: ASOF }),
    (e: unknown) => e instanceof CrmError && e.code === 'slot_not_found',
  );
  await assert.rejects(
    () => startPartyBooking(db(pool), validBookingBody({ guestCount: 18 }) as any, { asOf: ASOF }),
    (e: unknown) => e instanceof CrmError && e.code === 'over_capacity',
  );
});

test('completePartyBooking: GATED off → preview disabled, nothing charged', async () => {
  const { pool, state } = makePool();
  const booked = await startPartyBooking(db(pool), validBookingBody() as any, { asOf: ASOF });
  assert.equal(partyBookingEnabled({ PARTY_BOOKING_ENABLED: '0' }), false);
  const res = await completePartyBooking(db(pool), { PARTY_BOOKING_ENABLED: '0' }, booked.bookingKey, { on: ASOF });
  assert.equal(res.disabled, true);
  assert.equal(res.charged, false);
  assert.equal(res.persisted, false);
  // Still unpaid; no charge; no forbidden SQL.
  assert.equal(state.bookings[0].payment_status, 'unpaid');
  assert.equal(state.forbiddenSql, 0);
  assert.equal(state.insertedChargedTrue, false);
});

test('completePartyBooking: GATED on → preview payment intent only, never a charge', async () => {
  const { pool, state } = makePool();
  const booked = await startPartyBooking(db(pool), validBookingBody() as any, { asOf: ASOF });
  const res = await completePartyBooking(db(pool), { PARTY_BOOKING_ENABLED: '1' }, booked.bookingKey, { on: ASOF });
  assert.equal(res.disabled, false);
  if (res.disabled) return;
  assert.equal(res.charged, false);
  assert.equal(res.paymentIntent.status, 'full_intent');
  assert.equal(res.paymentIntent.settled, false);
  assert.equal(res.paymentIntent.charged, false);
  assert.equal(state.bookings[0].payment_status, 'full_intent');
  assert.equal(state.bookings[0].charged, false);
  assert.equal(state.insertedChargedTrue, false);
  assert.equal(state.forbiddenSql, 0);
  // Receipt lists the package + each add-on; calendar has one VEVENT.
  assert.ok(res.receipt.lines.length >= 2);
  assert.equal(res.receipt.charged, false);
  assert.ok(res.calendar.includes('BEGIN:VEVENT'));
  assert.equal((res.calendar.match(/BEGIN:VEVENT/g) || []).length, 1);
  // Idempotent re-complete.
  const again = await completePartyBooking(db(pool), { PARTY_BOOKING_ENABLED: '1' }, booked.bookingKey, { on: ASOF });
  assert.equal(again.disabled, false);
});

test('a booking is reachable only by its opaque key', async () => {
  const { pool } = makePool();
  const booked = await startPartyBooking(db(pool), validBookingBody() as any, { asOf: ASOF });
  const found = await loadPartyBooking(db(pool), booked.bookingKey);
  assert.ok(found && found.booking.booking_key === booked.bookingKey);
  assert.equal(await loadPartyBooking(db(pool), 'party_wrongkey'), null);
  // The public complete endpoint on an unknown key (gate on) is a 404, not a leak.
  await assert.rejects(
    () => completePartyBooking(db(pool), { PARTY_BOOKING_ENABLED: '1' }, 'party_wrongkey', { on: ASOF }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
  assert.ok(newBookingKey().startsWith('party_'));
});

test('receipt + calendar builders are no-charge and well formed', async () => {
  const { pool } = makePool();
  const booked = await startPartyBooking(db(pool), validBookingBody() as any, { asOf: ASOF });
  const loaded = await loadPartyBooking(db(pool), booked.bookingKey);
  assert.ok(loaded);
  const receipt = partyBookingReceipt(loaded!, ASOF);
  assert.equal(receipt.charged, false);
  assert.equal(receipt.amountCents, 29900 + 12000 + 600 * 10);
  const ics = partyBookingCalendar(loaded!);
  assert.ok(ics.startsWith('BEGIN:VCALENDAR'));
  assert.ok(ics.includes('Nothing was charged'));
});

test('dispatcher: path match, catalog GET, book POST, gated complete', async () => {
  const { pool } = makePool();
  assert.equal(isPartyBookingPath(['v1', 'public', 'party-booking', 'options']), true);
  assert.equal(isPartyBookingPath(['v1', 'public', 'parties']), false);

  const opts = await handlePartyBooking({
    method: 'GET', parts: ['v1', 'public', 'party-booking', 'options'],
    search: new URLSearchParams('locationId=goninjaW'), body: {},
    env: { PARTY_BOOKING_ENABLED: '0' }, pool, asOf: ASOF,
  });
  assert.equal(opts.status, 200);
  assert.equal((opts.body as any).enabled, false);
  assert.equal((opts.body as any).charges, false);

  const book = await handlePartyBooking({
    method: 'POST', parts: ['v1', 'public', 'party-booking', 'book'],
    search: new URLSearchParams(), body: validBookingBody() as any,
    env: { PARTY_BOOKING_ENABLED: '0' }, pool, asOf: ASOF,
  });
  assert.equal(book.status, 201);
  const key = (book.body as any).booking.bookingKey as string;

  const complete = await handlePartyBooking({
    method: 'POST', parts: ['v1', 'public', 'party-booking', 'book', key, 'complete'],
    search: new URLSearchParams(), body: {},
    env: { PARTY_BOOKING_ENABLED: '0' }, pool, asOf: ASOF,
  });
  assert.equal(complete.status, 200);
  assert.equal((complete.body as any).disabled, true);

  const ics = await handlePartyBooking({
    method: 'GET', parts: ['v1', 'public', 'party-booking', 'book', key, 'calendar.ics'],
    search: new URLSearchParams(), body: {},
    env: { PARTY_BOOKING_ENABLED: '0' }, pool, asOf: ASOF,
  });
  assert.equal(ics.contentType, 'text/calendar; charset=utf-8');
  assert.ok(String(ics.text).includes('BEGIN:VCALENDAR'));
});
