/**
 * Tournaments next to the rules of releases 6 and 7: two parents who pay separately, and a refund that
 * asks what happens to the booking. Invented people and a pretend Authorize.net.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { presetRules } from '../src/tournament-rules.ts';
import { allowRefunds, call, clearMoney, closeDesk, FAMILY, gateway, manager, MEMBER, openDesk, owner, parent, pool, TODAY } from './money-desk.ts';
import { lee, onePayer, twoPayers } from './split-desk.ts';

const FLAGS = { EVENT_REGISTRATION_ENABLED: '1', EVENT_PUBLIC_BOOKING_ENABLED: '1', CARD_ON_FILE_ENABLED: '1', EVENTS_WRITE_ENABLED: '1' };
const SIBLING = '00000000-0000-4000-8000-0000000000c3';
// The package is $120, and one $5 processing fee for the sign-up: $125, and $128.75 with the card fee.
const PACK = { group: 'traditional', events: ['forms'], package: true, jerseySize: 'Youth L' };
const inDays = (days: number) => new Date(Date.parse(TODAY + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);
const one = async (sql: string, values: unknown[] = []) => (await pool.query(sql, values)).rows[0];

async function ask(who: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  try { return await call(who, method, path, body, { env: FLAGS }); } catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}
let n = 0;
const newKey = () => `split-tournament-${String(++n).padStart(6, '0')}`;
let first = '', second = '';

const pay = (who: string, entries: Record<string, unknown>, more: Record<string, unknown>) =>
  ask(who, 'POST', '/v1/family/event-checkout/pay', { eventId: first, memberIds: Object.keys(entries), key: newKey(), entries, ...more });
const mine = async (who: string) => (await ask(who, 'GET', '/v1/family/reservations')).body.upcoming.events;
const person = async (event: string, name = 'Riley') => (await ask(manager, 'GET', `/v1/events/${event}/tournament/roster`)).body.people.find((row: any) => row.name.startsWith(name));
const settled = async () => {
  await allowRefunds();
  for (const txn of gateway.transactions.values()) Object.assign(txn, { status: 'settledSuccessfully', batchId: 'batch-1' });
  return (await one(`select payment_ref::text as ref from manual_payments where entry_type = 'payment' limit 1`)).ref as string;
};
const refund = (ref: string, amountCents: number, more: Record<string, unknown> = {}) =>
  ask(owner, 'POST', `/v1/billing/payments/${ref}/refund`, { confirm: true, amountCents, reason: 'Cannot come', idempotencyKey: newKey(), ...more });

before(async () => {
  await openDesk('crm_split_tournaments');
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status, birth_date) values ($1, $2, 'waunakee', 'Morgan', 'Sample', 'active', '2014-03-02')`, [SIBLING, FAMILY]);
  await pool.query(`update merchant_accounts set client_key = 'public-client-key', api_login_id = 'login-' || replace(location_id, '_', '-'), pass_through = true, card_fee_bps = 300, card_fee_fixed_cents = 0`);
  await pool.query(`insert into event_payment_settings (location_id, take_payment_online) values ('waunakee', true)`);
  await pool.query(`insert into member_belt_status (member_id, belt_system, verified_rank_key) values ($1, 'taekwondo', 'camo_decided'), ($2, 'taekwondo', 'camo_decided')`, [MEMBER, SIBLING]);
});
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  for (const table of ['event_registrations', 'event_orders', 'events']) await pool.query(`delete from ${table}`);
  await onePayer();
  await ask(owner, 'POST', '/v1/tournaments/switch', { on: true });
  const add = async (name: string, on: string) => (await one(
    `insert into events (slug, name, brand, location_id, event_type, starts_on, capacity, registered, price_cents, member_price_cents, published) values ($1, $2, 'lvlup', 'waunakee', 'tournament', $3, 50, 0, 0, 0, true) returning id::text as id`, [`t-${++n}`, name, on])).id;
  [first, second] = [await add('Fall Invitational', inDays(30)), await add('Spring Invitational', inDays(120))];
  for (const [event, partnerEventId] of [[first, second], [second, first]]) {
    const saved = await ask(manager, 'PUT', `/v1/events/${event}/tournament`, { version: 0, active: true, rules: presetRules('invitational'), partnerEventId });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
  }
});

test('one of two parents who pay separately pays for a package: once, with their own card, and the other one sees the spot and no money', async () => {
  const { jordanCard, leeCard } = await twoPayers();
  const entries = { [MEMBER]: PACK };
  const quote = async (who: string) => (await ask(who, 'POST', '/v1/family/event-checkout/quote', { eventId: first, memberIds: [MEMBER], entries })).body;
  assert.deepEqual([(await quote(lee)).methods.map((row: any) => row.id), (await quote(parent)).methods.map((row: any) => row.id)], [[leeCard], [jordanCard]]);
  assert.equal((await pay(lee, entries, { methodId: jordanCard, expectedTotalCents: 12875 })).body.error.code, 'method_not_found');
  const paid = await pay(lee, entries, { methodId: leeCard, expectedTotalCents: 12875 });
  assert.equal(paid.body.status, 'paid', JSON.stringify(paid.body));
  assert.equal((await pay(parent, entries, { methodId: jordanCard, expectedTotalCents: 12875 })).body.error.code, 'already_registered');
  assert.equal(gateway.moneySent().length, 1, 'the card company was asked once');

  const [own, other] = [await mine(lee), await mine(parent)];
  assert.deepEqual(own.map((row: any) => [row.paid?.amountCents ?? null, row.tournament.totalCents]), [[12875, 12500], [null, null]]);
  assert.deepEqual(other.map((row: any) => [row.title, row.paid, row.tournament.totalCents, row.tournament.eventNames.length]), [['Fall Invitational', null, null, 1], ['Spring Invitational', null, null, 1]]);
  assert.deepEqual([own.map((row: any) => row.tournament.paidWithPackage), other.map((row: any) => row.tournament.paidWithPackage)], [[false, true], [false, false]]);
  assert.doesNotMatch(JSON.stringify(other), /12875|12500|4422|lee@/);

  const off = await ask(parent, 'POST', `/v1/family/event-registrations/${other[0].id}/cancel`);
  assert.equal(off.body.message, 'Canceled. This was one date of your 2-tournament package. Spring Invitational is still on.');
  assert.doesNotMatch(JSON.stringify(off.body), /12875|12500/);
  const notes = (await pool.query(`select body from billing_staff_tasks`)).rows;
  assert.equal(notes.length, 1);
  assert.match(notes[0].body, /Talk about the money only with the one who paid\./);
});

test('a refund for one of two people asks only about that one, on both dates, and the money comes off that one', async () => {
  const card = (await one(
    `insert into payment_profiles (location_id, family_id, customer_profile_id, payment_profile_id, brand, last4, exp_month, exp_year, environment, method_type, link_status) values ('waunakee', $1, '92000001', '82000001', 'Visa', '1111', 12, 2099, 'sandbox', 'card', 'confirmed') returning id::text as id`, [FAMILY])).id;
  const single = { group: 'traditional', events: ['forms'] };
  const quote = (await ask(parent, 'POST', '/v1/family/event-checkout/quote', { eventId: first, memberIds: [MEMBER, SIBLING], entries: { [MEMBER]: PACK, [SIBLING]: single } })).body;
  const done = await pay(parent, { [MEMBER]: PACK, [SIBLING]: single }, { methodId: card, expectedTotalCents: quote.quote.totalCents });
  assert.equal(done.body.status, 'paid', JSON.stringify(done.body));
  const ref = await settled();
  const list = (await ask(owner, 'GET', `/v1/billing/payments/${ref}/bookings`)).body.bookings;
  assert.deepEqual(list.map((row: any) => [row.name, row.what, row.lineNo]), [['Riley Sample', 'Fall Invitational', 1], ['Riley Sample', 'Spring Invitational', 1], ['Morgan Sample', 'Fall Invitational', 2]]);

  assert.equal((await refund(ref, 1000)).body.error.code, 'pick_person');
  const riley = list.filter((row: any) => row.lineNo === 1);
  const cents = quote.quote.people[0].totalCents;
  const back = await refund(ref, cents, { lineNo: 1, takesOff: riley.map((row: any) => row.id) });
  assert.equal(back.status, 201, JSON.stringify(back.body));
  assert.deepEqual((await pool.query(`select line_no, total_cents from manual_payments where entry_type = 'refund'`)).rows, [{ line_no: 1, total_cents: -cents }]);
  // The window closed before the bookings were canceled: both of them are on the list of open tasks.
  const open = async () => (await pool.query(`select body from billing_staff_tasks where status = 'open' order by body`)).rows.map(row => String(row.body).slice(0, 60));
  assert.equal((await open()).length, 2);
  for (const row of riley) assert.equal((await ask(owner, 'POST', `/v1/events/${row.eventId}/registrations/${row.id}/cancel`, {})).status, 200);
  assert.deepEqual(await open(), []);
  assert.equal((await person(first, 'Morgan')).paidCents > 0, true, 'a sister keeps the spot and the payment');
});

test('after the first date nobody is offered a refund of the package, from the roster either, and one window is enough to say it', async () => {
  const card = (await one(
    `insert into payment_profiles (location_id, family_id, customer_profile_id, payment_profile_id, brand, last4, exp_month, exp_year, environment, method_type, link_status) values ('waunakee', $1, '92000001', '82000001', 'Visa', '1111', 12, 2099, 'sandbox', 'card', 'confirmed') returning id::text as id`, [FAMILY])).id;
  assert.equal((await pay(parent, { [MEMBER]: PACK }, { methodId: card, expectedTotalCents: 12875 })).body.status, 'paid');
  const ref = await settled();
  const spot = (await person(first)).id;
  const look = async () => (await ask(owner, 'GET', `/v1/events/${first}/registrations/${spot}/cancel`)).body;
  assert.deepEqual((await look()).refund, { amountCents: 12875 }, 'before the first date all of it can go back');
  await pool.query(`update events set starts_on = $2::date where id = $1`, [first, inDays(-2)]);
  const now = await look();
  assert.deepEqual([now.refund, now.why, now.tells], [null, 'A 2-tournament package cannot be refunded after the first tournament.', false]);
  assert.equal((await refund(ref, 12875, { registrationId: spot, eventId: first })).body.error.code, 'package_held');
  const off = (await ask(owner, 'POST', `/v1/events/${first}/registrations/${spot}/cancel`, {})).body;
  assert.ok(off.cancelled);
  assert.equal((await pool.query(`select 1 from manual_payments where entry_type = 'refund'`)).rowCount, 0);
});
