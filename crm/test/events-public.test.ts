/**
 * Public, no-login event booking for persisted events (events-public). DB-free.
 *
 * Proves, through an in-memory pg mock:
 *   - A persisted event resolves by its public slug, with its price tiers.
 *   - Member vs guest pricing (member_price_cents vs non_member_price_cents), and a
 *     member-only tier is hidden from / refused to a guest.
 *   - Capacity: full → waitlisted; spots-left on the page.
 *   - A promo code prices through the ONE unified discount engine (applyDiscounts).
 *   - Guest needs name + email; member books by memberId. Nothing persists or
 *     charges (persisted:false, charges:false), no booking/charge SQL is issued.
 *   - handleEventsPublic returns null for an unknown slug so the route falls back
 *     to the sample path.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  loadPublicEvent,
  publicEventView,
  basePriceCents,
  tiersForBuyer,
  quotePublicBooking,
  previewPublicBooking,
  handleEventsPublic,
  availabilityDisplay,
  isFull,
  spotsLeft,
  type PublicEvent,
} from '../src/events-public.ts';
import type { SqlPool, Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

type Row = Record<string, unknown>;

type Seed = {
  event?: Row;
  tiers?: Row[];
  discounts?: Row[];
};

function makePool(seed: Seed = {}): { pool: SqlPool; forbidden: () => number } {
  let forbidden = 0;
  const run = async (text: string, _params: unknown[] = []) => {
    const sql = text.replace(/\s+/g, ' ').trim().toLowerCase();
    if (/\b(bookings|event_registrations|registrations|charges?|payment|authorize|invoice|billing|insert|update|delete)\b/.test(sql)) {
      forbidden++;
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith('select id, slug, name, brand')) {
      return { rows: seed.event ? [seed.event] : [], rowCount: seed.event ? 1 : 0 };
    }
    if (sql.includes('from event_price_tiers')) {
      return { rows: seed.tiers || [], rowCount: (seed.tiers || []).length };
    }
    if (sql.includes('from discount_definitions')) {
      return { rows: seed.discounts || [], rowCount: (seed.discounts || []).length };
    }
    throw new Error('unexpected SQL: ' + sql);
  };
  const pool: SqlPool = { query: run as SqlPool['query'], connect: async () => ({ query: run as SqlPool['query'], release() {} }) };
  return { pool, forbidden: () => forbidden };
}

const eventRow: Row = {
  id: '00000000-0000-4000-8000-000000000001',
  slug: 'summer-clinic-2027-06-14',
  // Not a camp: for those this page looks up if goninja.net sells them.
  name: 'Summer Clinic',
  brand: 'goninja',
  location_id: 'goninjaW',
  event_type: 'clinic',
  starts_on: '2027-06-14',
  ends_on: '2027-06-18',
  start_time: '09:00',
  end_time: '15:00',
  description: 'Sample week.',
  capacity: 3,
  registered: 1,
  member_price_cents: 14900,
  non_member_price_cents: 17900,
  published: true,
};

const tierRows: Row[] = [
  { id: 'tier-early', name: 'Early bird', amount_cents: 12900, member_only: false, capacity: null, sort: 0 },
  { id: 'tier-comp', name: 'Competitor (members)', amount_cents: 9900, member_only: true, capacity: 10, sort: 1 },
];

const eventCode: Row = {
  id: 'disc-event10', code: 'EVENT10', label: 'Event 10% off', value_kind: 'percent', value_percent: 10,
  applies_to: 'event', applies_scope: 'all', applies_ref: null, trigger: 'code', rule_key: null,
  stackable: false, deferred: false, deferred_cycle: null, active: true, starts_on: null, ends_on: null,
  usage_limit_total: null, usage_limit_per_customer: null, min_purchase_cents: null, eligibility: 'any',
  location_id: null, brand: null,
};

async function sampleEvent(): Promise<PublicEvent> {
  const { pool } = makePool({ event: eventRow, tiers: tierRows });
  const event = await loadPublicEvent(pool as Sql, 'summer-clinic-2027-06-14');
  assert.ok(event);
  return event!;
}

test('loadPublicEvent maps a persisted event and its tiers; null for an unknown slug', async () => {
  const event = await sampleEvent();
  assert.equal(event.name, 'Summer Clinic');
  assert.equal(event.brand, 'goninja');
  assert.equal(event.memberPriceCents, 14900);
  assert.equal(event.nonMemberPriceCents, 17900);
  assert.equal(event.tiers.length, 2);
  assert.equal(event.tiers[0].name, 'Early bird');

  const { pool } = makePool({});
  assert.equal(await loadPublicEvent(pool as Sql, 'nope'), null);
  assert.equal(await loadPublicEvent(pool as Sql, ''), null);
});

test('publicEventView shows spots-left, member/guest prices, and tiers', async () => {
  const event = await sampleEvent();
  const view = publicEventView(event);
  assert.equal(view.spotsLeft, 2); // capacity 3 - registered 1
  assert.equal(view.full, false);
  assert.equal(view.memberPriceCents, 14900);
  assert.equal(view.nonMemberPriceCents, 17900);
  assert.equal(view.tiers.length, 2);
  assert.equal(view.publicUrl, 'https://lvlupma.com/events/summer-clinic-2027-06-14');
  assert.equal(view.photoUrl, null);
  assert.equal(publicEventView({ ...event, photoUrl: 'https://example.test/camp.jpg' }).photoUrl, 'https://example.test/camp.jpg');
});

test('spots_display is display-only: the label changes, enforcement does not', async () => {
  const base = await sampleEvent(); // capacity 3, registered 1 → true spotsLeft 2
  // precise shows the real number.
  assert.deepEqual(availabilityDisplay({ ...base, spotsDisplay: 'precise' }), { spotsLeftDisplay: 2, label: '2 spots left' });
  // half of 2 is 1, but 1-2 real falls back to "Limited".
  assert.deepEqual(availabilityDisplay({ ...base, spotsDisplay: 'half' }), { spotsLeftDisplay: null, label: 'Limited space available' });
  // half of 7 is 3 (never more than reality).
  assert.deepEqual(availabilityDisplay({ ...base, capacity: 10, registered: 3, spotsDisplay: 'half' }), { spotsLeftDisplay: 3, label: '3 spots left' });
  // limited: text only; none: nothing.
  assert.deepEqual(availabilityDisplay({ ...base, spotsDisplay: 'limited' }), { spotsLeftDisplay: null, label: 'Limited space available' });
  assert.deepEqual(availabilityDisplay({ ...base, spotsDisplay: 'none' }), { spotsLeftDisplay: null, label: null });
  // Sold out at 0 for every mode except none.
  assert.equal(availabilityDisplay({ ...base, registered: 3, spotsDisplay: 'precise' }).label, 'Sold out');
  assert.equal(availabilityDisplay({ ...base, registered: 3, spotsDisplay: 'half' }).label, 'Sold out');
  assert.equal(availabilityDisplay({ ...base, registered: 3, spotsDisplay: 'none' }).label, null);

  // Enforcement is unchanged by the mode: a full 'none' event still waitlists.
  const fullPool = makePool({ event: { ...eventRow, registered: 3, spots_display: 'none' }, tiers: tierRows });
  const ev = (await loadPublicEvent(fullPool.pool as Sql, 'summer-clinic-2027-06-14'))!;
  assert.equal(isFull(ev), true, 'true capacity still governs');
  const booking = await previewPublicBooking(fullPool.pool as Sql, ev, { guestName: 'Pat Sample', email: 'pat@example.test' }, {});
  assert.equal(booking.status, 'waitlisted');
});

test('capacity: full when registered >= capacity → waitlisted', async () => {
  const event = await sampleEvent();
  assert.equal(isFull(event), false);
  const fullEvent = { ...event, registered: 3 };
  assert.equal(isFull(fullEvent), true);
  assert.equal(spotsLeft(fullEvent), 0);
  assert.equal(spotsLeft({ ...event, capacity: null }), null);
});

test('member vs guest pricing and member-only tier access', async () => {
  const event = await sampleEvent();
  assert.equal(basePriceCents(event, 'member'), 14900);
  assert.equal(basePriceCents(event, 'guest'), 17900);
  assert.equal(basePriceCents(event, 'guest', 'tier-early'), 12900);
  assert.equal(basePriceCents(event, 'member', 'tier-comp'), 9900);
  // A member-only tier is hidden from a guest and refused.
  assert.equal(tiersForBuyer(event, 'guest').length, 1);
  assert.equal(tiersForBuyer(event, 'member').length, 2);
  assert.throws(() => basePriceCents(event, 'guest', 'tier-comp'),
    (err: unknown) => err instanceof CrmError && err.status === 403);
  assert.throws(() => basePriceCents(event, 'guest', 'tier-missing'),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_tier');
});

test('quote with no code is just the base price; a valid code discounts via the engine', async () => {
  const noCode = makePool({ event: eventRow, tiers: tierRows });
  const event = (await loadPublicEvent(noCode.pool as Sql, 'summer-clinic-2027-06-14'))!;
  const plain = await quotePublicBooking(noCode.pool as Sql, event, { buyer: 'guest', on: '2027-05-01' });
  assert.equal(plain.subtotalCents, 17900);
  assert.equal(plain.discountCents, 0);
  assert.equal(plain.totalCents, 17900);

  const withCode = makePool({ event: eventRow, tiers: tierRows, discounts: [eventCode] });
  const ev2 = (await loadPublicEvent(withCode.pool as Sql, 'summer-clinic-2027-06-14'))!;
  const quoted = await quotePublicBooking(withCode.pool as Sql, ev2, { buyer: 'guest', code: 'EVENT10', on: '2027-05-01' });
  assert.equal(quoted.subtotalCents, 17900);
  assert.equal(quoted.discountCents, 1790, '10% off 17900');
  assert.equal(quoted.totalCents, 16110);
  assert.equal(quoted.applied.length, 1);
  assert.equal(quoted.applied[0].code, 'EVENT10');
  assert.equal(quoted.charges, false);
});

test('previewPublicBooking: guest needs name+email; member books by id; nothing persists', async () => {
  const { pool, forbidden } = makePool({ event: eventRow, tiers: tierRows });
  const event = (await loadPublicEvent(pool as Sql, 'summer-clinic-2027-06-14'))!;

  const guest = await previewPublicBooking(pool as Sql, event, { guestName: 'Jordan Sample', email: 'jordan@example.test' }, { on: '2027-05-01' });
  assert.equal(guest.buyer, 'guest');
  assert.equal(guest.status, 'registered');
  assert.equal(guest.quote.subtotalCents, 17900);
  assert.equal(guest.persisted, false);
  assert.equal(guest.charges, false);

  await assert.rejects(
    previewPublicBooking(pool as Sql, event, { guestName: 'Jordan Sample' }, { on: '2027-05-01' }),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_email',
  );

  const member = await previewPublicBooking(pool as Sql, event, {}, { memberId: 'mem-1', on: '2027-05-01' });
  assert.equal(member.buyer, 'member');
  assert.equal(member.quote.subtotalCents, 14900, 'member price');

  // A full event waitlists.
  const fullPool = makePool({ event: { ...eventRow, registered: 3 }, tiers: tierRows });
  const fullEvent = (await loadPublicEvent(fullPool.pool as Sql, 'summer-clinic-2027-06-14'))!;
  const waitlisted = await previewPublicBooking(fullPool.pool as Sql, fullEvent, { guestName: 'Pat Sample', email: 'pat@example.test' }, {});
  assert.equal(waitlisted.status, 'waitlisted');

  assert.equal(forbidden(), 0, 'no booking/charge/write SQL issued');
});

test('handleEventsPublic: GET returns the page; unknown slug returns null (fallback)', async () => {
  const { pool } = makePool({ event: eventRow, tiers: tierRows });
  const res = await handleEventsPublic({
    method: 'GET', parts: ['v1', 'public', 'events', 'summer-clinic-2027-06-14'],
    search: new URLSearchParams(), body: {}, actor: null, pool,
  });
  assert.ok(res);
  assert.equal((res!.body as any).event.name, 'Summer Clinic');
  assert.equal((res!.body as any).persisted, false);

  const miss = makePool({});
  const none = await handleEventsPublic({
    method: 'GET', parts: ['v1', 'public', 'events', 'ghost'],
    search: new URLSearchParams(), body: {}, actor: null, pool: miss.pool,
  });
  assert.equal(none, null, 'unknown slug → fall back to the sample path');
});

test('handleEventsPublic: a signed-in member quotes at member price', async () => {
  const { pool } = makePool({ event: eventRow, tiers: tierRows });
  const res = await handleEventsPublic({
    method: 'POST', parts: ['v1', 'public', 'events', 'summer-clinic-2027-06-14', 'quote'],
    search: new URLSearchParams(), body: { on: '2027-05-01' },
    actor: { role: 'member', memberId: 'mem-9' }, pool,
  });
  assert.equal((res!.body as any).quote.subtotalCents, 14900);
  assert.equal((res!.body as any).charges, false);
});

test('handleEventsPublic: a draft event is not public', async () => {
  const { pool } = makePool({ event: { ...eventRow, published: false }, tiers: tierRows });
  await assert.rejects(
    handleEventsPublic({ method: 'GET', parts: ['v1', 'public', 'events', 'summer-clinic-2027-06-14'], search: new URLSearchParams(), body: {}, actor: null, pool }),
    (err: unknown) => err instanceof CrmError && err.status === 404,
  );
});

test('handleEventsPublic: POST book previews a guest booking; bad method is 405', async () => {
  const { pool } = makePool({ event: eventRow, tiers: tierRows });
  const res = await handleEventsPublic({
    method: 'POST', parts: ['v1', 'public', 'events', 'summer-clinic-2027-06-14', 'book'],
    search: new URLSearchParams(), body: { guestName: 'Jordan Sample', email: 'jordan@example.test', on: '2027-05-01' },
    actor: null, pool,
  });
  assert.equal((res!.body as any).booking.status, 'registered');
  assert.equal((res!.body as any).booking.persisted, false);

  await assert.rejects(
    handleEventsPublic({
      method: 'DELETE', parts: ['v1', 'public', 'events', 'summer-clinic-2027-06-14'],
      search: new URLSearchParams(), body: {}, actor: null, pool,
    }),
    (err: unknown) => err instanceof CrmError && err.status === 405,
  );
});

// A write-aware pool for the gated persist path: it answers the event/tier reads and
// returns ids for the lead / registration inserts, recording every statement.
function makeWritePool(seed: Seed = {}): { pool: SqlPool; calls: string[] } {
  const calls: string[] = [];
  const run = async (text: string, _params: unknown[] = []) => {
    const sql = text.replace(/\s+/g, ' ').trim().toLowerCase();
    calls.push(sql);
    if (sql.startsWith('select id, slug, name, brand')) return { rows: seed.event ? [seed.event] : [], rowCount: 1 };
    if (sql.includes('from event_price_tiers')) return { rows: seed.tiers || [], rowCount: (seed.tiers || []).length };
    if (sql.includes('from discount_definitions')) return { rows: seed.discounts || [], rowCount: 0 };
    if (sql === 'begin' || sql === 'commit' || sql === 'rollback' || sql.includes('public_rate_events')) return { rows: [], rowCount: 0 };
    if (sql.includes('from event_orders')) return { rows: [{ taken: 0 }], rowCount: 1 };
    if (sql.startsWith('select capacity')) return { rows: [{ capacity: 20, registered: 0, published: true, cancelled_at: null, last_day: null }], rowCount: 1 };
    if (sql.startsWith('select family_id from members')) return { rows: [{ family_id: 'fam-1' }], rowCount: 1 };
    if (sql.startsWith('select r.id::text as id, r.status, ')) return { rows: [], rowCount: 0 };
    if (sql.startsWith('insert into leads')) return { rows: [{ id: 'lead-1' }], rowCount: 1 };
    if (sql.startsWith('insert into event_registrations')) return { rows: [{ id: 'reg-1' }], rowCount: 1 };
    if (sql.startsWith('update events set registered')) return { rows: [], rowCount: 1 };
    throw new Error('unexpected SQL: ' + sql);
  };
  const pool: SqlPool = { query: run as SqlPool['query'], connect: async () => ({ query: run as SqlPool['query'], release() {} }) };
  return { pool, calls };
}

test('book persists a guest registration only when EVENT_PUBLIC_BOOKING_ENABLED is on', async () => {
  const { pool, calls } = makeWritePool({ event: { ...eventRow, non_member_price_cents: 0 }, tiers: [] });
  const request = {
    method: 'POST', parts: ['v1', 'public', 'events', 'summer-clinic-2027-06-14', 'book'],
    search: new URLSearchParams(),
    body: { name: 'Jordan Guardian', child: 'Sam', age: 8, email: 'jordan@example.test', on: '2027-05-01' },
    actor: null, env: { EVENT_PUBLIC_BOOKING_ENABLED: '1' },
  };
  const paid = makeWritePool({ event: eventRow, tiers: tierRows });
  await assert.rejects(handleEventsPublic({ ...request, pool: paid.pool }), (err: unknown) => err instanceof CrmError && err.code === 'call_school' && /text \(608\) 200-5253 and say it is for Go Ninja Waunakee/.test(err.message) && !/call/i.test(err.message));
  assert.equal(paid.calls.some(s => s.startsWith('insert')), false, 'an unpaid fee saves nothing');
  const res = await handleEventsPublic({ ...request, pool });
  assert.equal(res!.status, 201);
  const b = res!.body as any;
  assert.equal(b.persisted, true);
  assert.equal(b.booking.persisted, true);
  assert.equal(b.booking.status, 'registered');
  assert.equal(b.booking.registrationId, 'reg-1');
  assert.equal(b.charges, false);
  // A guest becomes a lead tied to an event_registrations row; a seat is counted.
  assert.ok(calls.some(s => s.startsWith('insert into leads')));
  assert.ok(calls.some(s => s.startsWith('insert into event_registrations')));
  assert.ok(calls.some(s => s.startsWith('update events set registered')));
});

test('book stays a preview when the flag is off even with a write-aware pool', async () => {
  const { pool, calls } = makeWritePool({ event: eventRow, tiers: tierRows });
  const res = await handleEventsPublic({
    method: 'POST', parts: ['v1', 'public', 'events', 'summer-clinic-2027-06-14', 'book'],
    search: new URLSearchParams(),
    body: { name: 'Jordan Guardian', email: 'jordan@example.test', on: '2027-05-01' },
    actor: null, pool, env: { EVENT_PUBLIC_BOOKING_ENABLED: '0' },
  });
  assert.equal((res!.body as any).persisted, false);
  assert.equal(calls.some(s => s.startsWith('insert')), false, 'nothing is written while the gate is off');
});

test('book refuses a card payload in the body', async () => {
  const { pool } = makeWritePool({ event: eventRow, tiers: tierRows });
  await assert.rejects(
    handleEventsPublic({
      method: 'POST', parts: ['v1', 'public', 'events', 'summer-clinic-2027-06-14', 'book'],
      search: new URLSearchParams(),
      body: { name: 'Jordan Guardian', email: 'jordan@example.test', cardNumber: ['4111', '1111', '1111', '1111'].join('') },
      actor: null, pool, env: { EVENT_PUBLIC_BOOKING_ENABLED: '1' },
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'card_not_accepted',
  );
});
