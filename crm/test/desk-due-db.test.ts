/**
 * Payments taken at the register for a tuition bill or an event spot: the fee the family is
 * told, the bill settled, the roster marked paid, and never the same thing twice.
 * A real local database and a pretend Authorize.net.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { upcomingBill } from '../src/billing-price.ts';
import { freezeMembership } from '../src/membership-lifecycle.ts';
import { assertNotPaid } from '../src/desk-due.ts';
import {
  allowRefunds, call as rawCall, clearMoney, closeDesk, desk, FAMILY, gateway, login, MEMBER, openDesk, owner, parent, pool, saveCard, TODAY, VERONA_MEMBER,
} from './money-desk.ts';

const ownerActor = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner' } as any;
const inDays = (days: number) => new Date(Date.parse(TODAY + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);
let n = 0;
let membership = '';
let schedule = '';
let card = '';

async function ask(who: string, path: string, body?: unknown, method = 'POST'): Promise<{ status: number; body: any }> {
  try { return await rawCall(who, method, path, body, { env: { EVENT_REGISTRATION_ENABLED: '1' } }); }
  catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}
const line = (amountCents: number, category = 'tuition', kind = 'misc') => [{ kind, category, description: 'Standard, due soon', amountCents, qty: 1 }];
const bill = (dueOn = inDays(3)) => ({ scheduleId: schedule, dueOn });
const charge = (over: Record<string, unknown> = {}) => ask(desk, '/v1/pos/charge', {
  memberId: MEMBER, locationId: 'waunakee', paymentMethodId: card, idempotencyKey: `desk-due-key-${++n}00000000`, expectedTotalCents: 15450, lineItems: line(15000), due: bill(), ...over,
});
const cash = (over: Record<string, unknown> = {}) => ask(owner, '/v1/pos/manual-payment', {
  method: 'cash', memberId: MEMBER, locationId: 'waunakee', register: true, saleKey: `desk-due-key-${++n}00000000`, confirmDuplicate: true, expectedTotalCents: 15000, lineItems: line(15000), due: bill(), ...over,
});
const next = () => upcomingBill(pool as any, ownerActor, membership) as Promise<any>;
const saved = async () => (await pool.query('select * from manual_payments order by recorded_at, line_no')).rows;

before(async () => {
  await openDesk('crm_desk_due_test');
  const plan = (await pool.query(`insert into plans (location_id, name, program, amount_cents, interval, public_sale) values ('waunakee', 'Standard', 'taekwondo', 15000, 'monthly', true) returning id`)).rows[0].id;
  membership = (await pool.query(`insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on, autopay_method)
    values ($1, 'waunakee', $2, 'active', 'gymdesk', $3::date, $3::date, $3::date, 'card') returning id::text as id`, [FAMILY, plan, inDays(3)])).rows[0].id;
  await pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [membership, MEMBER]);
});
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  for (const table of ['scheduled_payment_overrides', 'event_registrations', 'events', 'leads', 'payment_profile_links', 'payment_profiles']) await pool.query(`delete from ${table}`);
  await pool.query(`update merchant_accounts set billing_start_on = null, pass_through = true, card_fee_bps = 300, card_fee_fixed_cents = 0, ach_fee_bps = 100, ach_fee_cents = 0`);
  schedule = (await pool.query(`insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, payment_method_type, crm_next_bill_on, source)
    values ('waunakee', 'waunakee', 'crm-1', $1, 'Standard', 15000, 'monthly', 'active', 'card', $2::date, 'crm') returning id::text as id`, [membership, inDays(3)])).rows[0].id;
  card = await saveCard(FAMILY, 'waunakee', '01');
});

test('tuition taken by card at the desk adds the card fee, is filed as tuition, and settles that bill once', async () => {
  const before = await next();
  assert.deepEqual([before.deskCollects, before.paidAtDesk, before.deskBill], [true, false, { amountCents: 15000, locationId: 'waunakee', cardFeeCents: 450, bankFeeCents: 150 }]);
  assert.equal((await charge({ expectedTotalCents: 15000 })).body.error.code, 'total_changed', 'the fee is agreed first');
  const paid = await charge();
  assert.deepEqual([paid.status, paid.body.charged, paid.body.feeCents, paid.body.totalCents], [200, true, 450, 15450]);
  assert.equal(gateway.moneySent()[0].amount, '154.50');
  const rows = await saved();
  assert.deepEqual([rows.length, rows[0].kind, rows[0].amount_cents, rows[0].fee_cents, rows[0].total_cents, rows[0].membership_id], [1, 'tuition', 15000, 450, 15450, membership]);
  const now = await next();
  assert.deepEqual([now.paidAtDesk, now.deskBill], [true, null]);
  // A second try, by card or in cash, takes nothing.
  for (const again of [await charge(), await cash()]) assert.deepEqual([again.status, again.body.error.code], [409, 'already_paid']);
  assert.deepEqual([gateway.moneySent().length, (await saved()).length], [1, 1]);
});

for (const billingMode of [undefined, 'shift']) {
  test(`cash taken for a bill that a staff hold then moves is not taken again (${billingMode || 'the form as it opens'})`, async () => {
    assert.equal((await cash()).status, 201);
    const held = await freezeMembership(pool as any, { MEMBERSHIP_LIFECYCLE_ENABLED: '1' } as any, { actor: ownerActor, membershipId: membership, startOn: inDays(1), endOn: inDays(20), reason: 'travel', billingMode } as any);
    try {
      assert.equal(held.status, 201);
      const now = await next();
      assert.ok(now.nextBillOn > inDays(20));
      assert.deepEqual([now.paidAtDesk, now.deskBill], [true, null]);
      const again = await cash({ due: bill(now.nextBillOn) });
      assert.deepEqual([again.status, again.body.error.code], [409, 'already_paid']);
      assert.equal((await saved()).length, 1);
    } finally {
      for (const table of ['membership_freezes', 'holds']) await pool.query(`delete from ${table} where membership_id = $1`, [membership]);
    }
  });
}

test('tuition in cash has no fee, and two people taking it at once save it once', async () => {
  const both = await Promise.all([cash(), cash()]);
  assert.deepEqual(both.map(res => res.status).sort(), [201, 409]);
  const rows = await saved();
  assert.deepEqual([rows.length, rows[0].total_cents, rows[0].membership_id], [1, 15000, membership]);
  assert.equal((await next()).paidAtDesk, true);
});

test('a card with no answer stops a second payment for the same bill until somebody looks', async () => {
  gateway.answer = 'drop';
  assert.equal((await charge()).status, 502);
  gateway.answer = 'approve';
  const second = await cash();
  assert.deepEqual([second.status, second.body.error.code], [409, 'charge_unanswered']);
  assert.match(second.body.error.message, /Look for pos\w+ in Authorize\.net/);
  assert.equal((await saved()).length, 0);
});

/** Holds the first query that matches until the test lets it go, after its answer is already read. */
function pausing(match: RegExp) {
  let arrived!: () => void; let go!: () => void; let used = false;
  const reached = new Promise<void>(resolve => { arrived = resolve; });
  const gate = new Promise<void>(resolve => { go = resolve; });
  const wrap = (db: any) => async (text: any, params?: any) => {
    const answer = await db.query(text, params);
    if (!used && match.test(String(text))) { used = true; arrived(); await gate; }
    return answer;
  };
  const paused = { query: wrap(pool), connect: async () => { const client = await pool.connect(); return { query: wrap(client), release: () => client.release() }; } };
  return { paused, reached, go };
}

test('a card payment saved while the register is checking the same bill is never missed', async () => {
  // The check looks in two places. The first payment is charged and saved after the first look and before the second.
  const slow = pausing(/as cents from manual_payments\s+where membership_id|c\.detail->'due'->>'key' = \$1/);
  const second = assertNotPaid(slow.paused as any, {
    key: `bill:${schedule}:${inDays(3)}`, category: 'tuition', addsFee: true, membershipId: membership, periodOn: inDays(3), refId: null,
  }, 'Nothing was recorded.').then(() => 'free to take', err => err.code);
  await slow.reached;
  assert.equal((await charge()).status, 200);
  slow.go();
  assert.equal(await second, 'already_paid');
});

test('the wrong price, month, kind, member, or school is refused, and so is a bill GymDesk collects', async () => {
  const code = async (over: Record<string, unknown>) => (await cash(over)).body.error.code;
  assert.equal(await code({ lineItems: line(14000), expectedTotalCents: 14000 }), 'total_changed');
  assert.equal(await code({ due: bill(inDays(33)) }), 'bill_changed');
  assert.equal(await code({ lineItems: line(15000, 'retail') }), 'bad_due');
  assert.equal(await code({ lineItems: [...line(15000), ...line(15000)], expectedTotalCents: 30000 }), 'bad_due');
  assert.equal((await ask(owner, '/v1/pos/manual-payment', { method: 'cash', memberId: VERONA_MEMBER, locationId: 'verona', register: true, saleKey: 'desk-due-verona-1', expectedTotalCents: 15000, lineItems: line(15000), due: bill() })).body.error.code, 'bill_changed');
  await pool.query(`update imported_billing_schedules set source = 'gymdesk' where id = $1`, [schedule]);
  assert.equal(await code({}), 'not_at_desk');
  assert.equal((await next()).deskBill, null);
  assert.equal((await saved()).length, 0);
});

test('a price set for one payment only is what the desk takes', async () => {
  await pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_amount_cents, reason, created_by) values ($1, $2::date, 15000, 5000, 'Helped at camp', 'owner@example.test')`, [membership, inDays(3)]);
  assert.equal((await next()).deskBill.amountCents, 5000);
  assert.equal((await cash({ lineItems: line(5000), expectedTotalCents: 5000 })).status, 201);
  assert.equal((await next()).paidAtDesk, true);
});

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

async function clinic(over: Record<string, unknown> = {}): Promise<string> {
  const row: Record<string, unknown> = { slug: `clinic-${++n}`, name: 'Board Breaking Clinic', brand: 'lvlup', location_id: 'waunakee', event_type: 'clinic', starts_on: inDays(20), capacity: 10, registered: 0, price_cents: 3500, member_price_cents: 3500, non_member_price_cents: 4000, published: true, ...over };
  const keys = Object.keys(row);
  return (await pool.query(`insert into events (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')}) returning id::text as id`, Object.values(row))).rows[0].id;
}
const sign = async (event: string, body: Record<string, unknown> = { memberId: MEMBER }) => (await ask(desk, `/v1/events/${event}/register`, body)).body.registrationId as string;
const roster = async (event: string, who = desk) => (await ask(who, `/v1/events/${event}/roster`, undefined, 'GET')).body.attendees as any[];
const spot = (registrationId: string, over: Record<string, unknown> = {}) => ({ due: { registrationId }, lineItems: line(3500, 'events'), expectedTotalCents: 3500, ...over });

test('an event spot taken at the desk shows as paid on the roster, for a member and for a guest', async () => {
  const event = await clinic();
  const mine = await sign(event);
  const guest = await sign(event, { guest: { name: 'Kim Sample' } });
  assert.deepEqual((await roster(event)).map(row => [row.name, row.unpaid, row.payment]).sort(), [['Kim Sample', { amountCents: 4000 }, null], ['Riley Sample', { amountCents: 3500 }, null]]);
  const paid = await charge(spot(mine));
  assert.deepEqual([paid.status, paid.body.feeCents, paid.body.totalCents], [200, 0, 3500], 'no card fee on an event at the desk');
  assert.equal((await cash({ ...spot(guest, { lineItems: line(4000, 'events'), expectedTotalCents: 4000 }), memberId: undefined })).status, 201);
  const now = await roster(event);
  assert.deepEqual(now.map(row => [row.name, row.unpaid, row.payment.amountCents, row.payment.methodLabel]).sort(), [['Kim Sample', null, 4000, 'Cash'], ['Riley Sample', null, 3500, 'Visa ending 1111']]);
  assert.equal((await cash(spot(mine))).body.error.code, 'already_paid');
  assert.equal((await saved()).length, 2);
  // The family sees what they paid, and the school is told about the money when they cancel.
  const listed = (await ask(parent, '/v1/family/reservations', undefined, 'GET')).body.upcoming.events[0];
  assert.deepEqual([listed.paid.amountCents, listed.paid.methodLabel], [3500, 'Visa ending 1111']);
  const cancelled = await ask(parent, `/v1/family/event-registrations/${mine}/cancel`, {});
  assert.match(cancelled.body.message, /\$35\.00 was paid and has not been refunded\. The school will be in touch/);
  assert.match((await pool.query('select body from billing_staff_tasks')).rows[0].body, /\$35\.00 was paid with Visa ending 1111\. Nothing was refunded/);
});

test('a spot canceled while its payment is being taken: staff are told the money was not refunded', async () => {
  const event = await clinic();
  const mine = await sign(event);
  const cancel = () => ask(desk, `/v1/events/${event}/registrations/${mine}/cancel`, {});
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    const answer = await real(url, init);
    if (String(init?.body).includes('createTransactionRequest')) assert.equal((await cancel()).body.paid, false);
    return answer;
  }) as typeof fetch;
  try { assert.equal((await charge(spot(mine))).body.charged, true); } finally { globalThis.fetch = real; }
  const told = (await pool.query('select title, body, payment_ref, member_id from billing_staff_tasks')).rows;
  assert.deepEqual(told.map(row => [row.title, row.payment_ref, row.member_id]), [['Paid for an event spot that was canceled', (await saved())[0].payment_ref, MEMBER]]);
  assert.match(told[0].body, /\$35\.00 .*Nothing was refunded/);
});

test('a spot paid and refunded is unpaid again, and a login without billing is told only that it is not unpaid', async () => {
  const event = await clinic();
  const mine = await sign(event);
  await charge(spot(mine));
  const coach = login({ email: 'coach@example.test', platformRole: 'coach' });
  assert.deepEqual((await roster(event, coach)).map(row => [row.unpaid, row.payment]), [[null, null]]);
  await allowRefunds();
  const paymentRef = (await saved())[0].payment_ref;
  const back = await ask(owner, `/v1/billing/payments/${paymentRef}/refund`, { confirm: true, amountCents: 3500, reason: 'Changed plans', idempotencyKey: 'refund-key-000001' });
  assert.equal(back.status < 300, true, JSON.stringify(back.body));
  const row = (await roster(event, owner))[0];
  assert.deepEqual([row.unpaid, row.payment.refundedCents], [{ amountCents: 3500 }, 3500]);
  assert.equal((await cash(spot(mine))).status, 201);
  assert.deepEqual([(await roster(event, owner))[0].unpaid, (await roster(event, owner))[0].payment.methodLabel], [null, 'Cash']);
});

test('free, online-paid, GymDesk, and canceled sign-ups are not called unpaid, and two prices are left to the desk', async () => {
  const free = await clinic({ member_price_cents: 0, non_member_price_cents: 0, price_cents: 0 });
  await sign(free);
  assert.equal((await roster(free))[0].unpaid, null);
  const event = await clinic();
  const mine = await sign(event);
  await pool.query(`update event_registrations set source = 'gymdesk_import' where id = $1`, [mine]);
  assert.equal((await roster(event))[0].unpaid, null);
  await pool.query(`update event_registrations set source = null where id = $1`, [mine]);
  await pool.query(`insert into event_price_tiers (event_id, name, amount_cents) values ($1, 'Half day', 2000), ($1, 'Full day', 3500)`, [event]);
  assert.deepEqual((await roster(event))[0].unpaid, { amountCents: null });
  await ask(desk, `/v1/events/${event}/registrations/${mine}/cancel`, {});
  assert.equal((await roster(event))[0].unpaid, null);
  assert.equal((await cash(spot(mine))).body.error.code, 'not_registered');
});
