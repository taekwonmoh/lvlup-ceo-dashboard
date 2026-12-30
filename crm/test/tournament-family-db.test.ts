/**
 * The family price of a tournament, end to end: who is the third, one payment for three, two payments at the
 * same moment, a brother who cancels or is refunded later, a change afterwards, and staff. A pretend Authorize.net.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { familyOthers, familyPricesHold } from '../src/tournament-family.ts';
import { presetRules, withFamilyPrice, type Preset, type TournamentRules } from '../src/tournament-rules.ts';
import { allowRefunds, call, clearMoney, closeDesk, desk, FAMILY, gateway, manager, MEMBER, openDesk, owner, parent, pool, saveCard, TODAY } from './money-desk.ts';

const FLAGS = { EVENT_REGISTRATION_ENABLED: '1', EVENT_PUBLIC_BOOKING_ENABLED: '1', CARD_ON_FILE_ENABLED: '1', EVENTS_WRITE_ENABLED: '1' };
// One family account with four children, and a child of another family at the same school.
const [RILEY, MORGAN, CASEY, DEVON] = [MEMBER, '00000000-0000-4000-8000-0000000000d1', '00000000-0000-4000-8000-0000000000d2', '00000000-0000-4000-8000-0000000000d3'];
const OTHER_FAMILY = '00000000-0000-4000-8000-0000000000a9';
const NEIGHBOR = '00000000-0000-4000-8000-0000000000d9';
const inDays = (days: number) => new Date(Date.parse(TODAY + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);

type Reply = { status: number; body: any };
async function ask(who: string, method: string, path: string, body?: unknown): Promise<Reply> {
  try { return await call(who, method, path, body, { env: FLAGS }); }
  catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}
let n = 0;
const newKey = () => `family-price-press-${String(++n).padStart(6, '0')}`;
async function addEvent(over: Record<string, unknown> = {}): Promise<{ id: string; slug: string; name: string }> {
  const row: Record<string, unknown> = {
    slug: `sample-invitational-${++n}`, name: 'Sample Invitational', brand: 'lvlup', location_id: 'waunakee', event_type: 'tournament', starts_on: inDays(30),
    capacity: 50, registered: 0, price_cents: 0, member_price_cents: 0, non_member_price_cents: 0, published: true, ...over,
  };
  const keys = Object.keys(row);
  return (await pool.query(`insert into events (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')}) returning id::text as id, slug, name`, Object.values(row))).rows[0];
}
async function setRules(event: { id: string }, preset: Preset, over: { change?: (rules: TournamentRules) => void; partner?: string } = {}): Promise<Reply> {
  const now = (await ask(manager, 'GET', `/v1/events/${event.id}/tournament`)).body;
  const rules = presetRules(preset);
  over.change?.(rules);
  return ask(manager, 'PUT', `/v1/events/${event.id}/tournament`, { version: now.saved?.version ?? 0, active: true, rules, partnerEventId: over.partner ?? null });
}
const belt = (memberId: string, key: string) => pool.query(
  `insert into member_belt_status (member_id, belt_system, verified_rank_key) values ($1, 'taekwondo', $2) on conflict (member_id) do update set belt_system = excluded.belt_system, verified_rank_key = excluded.verified_rank_key`, [memberId, key]);
const plan = (memberId: string, category: string) => pool.query(
  `insert into member_categories (member_id, category, location_id, picked_by) values ($1, $2, 'waunakee', 'test') on conflict (member_id) do update set category = excluded.category`, [memberId, category]);
const quote = (event: { id: string }, entries: unknown, memberIds: string[]) => ask(parent, 'POST', '/v1/family/event-checkout/quote', { eventId: event.id, memberIds, entries });
const pay = (event: { id: string }, entries: unknown, memberIds: string[], more: Record<string, unknown>) =>
  ask(parent, 'POST', '/v1/family/event-checkout/pay', { eventId: event.id, memberIds, key: newKey(), entries, ...more });
const roster = async (event: { id: string }) => (await ask(manager, 'GET', `/v1/events/${event.id}/tournament/roster`)).body;
const onRoster = async (event: { id: string }) => Object.fromEntries((await roster(event)).people.map((one: any) => [one.name.split(' ')[0], one]));
const staff = (event: { id: string }, path: string, body: unknown, who = desk) => ask(who, 'POST', `/v1/events/${event.id}/tournament/${path}`, body);
const spot = async (event: { id: string }, memberId: string) => String((await pool.query(`select id from event_registrations where event_id = $1 and member_id = $2 and status <> 'cancelled'`, [event.id, memberId])).rows[0].id);
const T_B = { group: 'tigers_beginners', events: ['forms'] };
const TRAD = { group: 'traditional', events: ['forms', 'sparring'] };
/** With the 3% card fee the pretend school passes on. */
const withFee = (cents: number) => cents + Math.round(cents * 0.03);
const prices = (res: Reply) => res.body.quote.people.map((one: any) => [one.name.split(' ')[0], one.listCents, one.entry.familyPrice === true]);
/** One child signed up alone, online, and what the card paid. */
async function payFor(event: { id: string }, memberId: string, entry: unknown, card: string): Promise<Reply> {
  const seen = await quote(event, { [memberId]: entry }, [memberId]);
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  return pay(event, { [memberId]: entry }, [memberId], { methodId: card, expectedTotalCents: seen.body.quote.totalCents });
}
async function open(preset: Preset = 'invitational', over: Parameters<typeof setRules>[2] = {}) {
  assert.equal((await ask(owner, 'POST', '/v1/tournaments/switch', { on: true })).status, 200);
  const event = await addEvent();
  assert.equal((await setRules(event, preset, over)).status, 200);
  for (const id of [RILEY, MORGAN, CASEY, NEIGHBOR]) await belt(id, 'yellow');
  await belt(DEVON, 'camo_decided');
  return { event, card: await saveCard(FAMILY, 'waunakee', '01') };
}

before(async () => {
  await openDesk('crm_tournament_family_price');
  await pool.query(`insert into families (id) values ($1)`, [OTHER_FAMILY]);
  await pool.query(
    `insert into members (id, family_id, location_id, first_name, last_name, status, birth_date) values
       ($1, $5, 'waunakee', 'Morgan', 'Sample', 'active', '2014-03-02'), ($2, $5, 'waunakee', 'Casey', 'Sample', 'active', '2016-05-09'),
       ($3, $5, 'waunakee', 'Devon', 'Sample', 'active', '2012-08-21'), ($4, $6, 'waunakee', 'Harper', 'Neighbor', 'active', '2013-01-15')`,
    [MORGAN, CASEY, DEVON, NEIGHBOR, FAMILY, OTHER_FAMILY]);
  await pool.query(`update merchant_accounts set client_key = 'public-client-key', api_login_id = 'login-' || replace(location_id, '_', '-')`);
});
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  for (const table of ['tournament_settings', 'event_registrations', 'discount_redemptions', 'event_orders', 'discount_definitions', 'event_price_tiers', 'events', 'leads', 'payment_profile_links', 'payment_profiles', 'public_rate_events',
    'event_payment_settings', 'member_categories', 'member_belt_status']) await pool.query(`delete from ${table}`);
  await pool.query(`update merchant_accounts set pass_through = true, card_fee_bps = 300, card_fee_fixed_cents = 0, ach_fee_bps = 100, ach_fee_cents = 0`);
  await pool.query(`insert into event_payment_settings (location_id, take_payment_online) values ('waunakee', true)`);
});

test('one payment for three children: the third one pays $25, the family sees that before paying, and the card is charged exactly that', async () => {
  const { event, card } = await open();
  const three = [RILEY, MORGAN, CASEY];
  // Before anything is picked, the form of the third child already has the lower prices.
  const blank = (await quote(event, undefined, three)).body.tournament.people;
  assert.deepEqual(blank.map((one: any) => [one.name, one.groups[0].oneCents, one.groups[0].fullCents ?? null, one.familyPrice?.name ?? null]), [
    ['Riley Sample', 4000, null, null], ['Morgan Sample', 4000, null, null], ['Casey Sample', 2500, 4000, '3rd family member price']]);
  const entries = { [RILEY]: T_B, [MORGAN]: T_B, [CASEY]: T_B };
  const seen = await quote(event, entries, three);
  assert.deepEqual(prices(seen), [['Riley', 4000, false], ['Morgan', 4000, false], ['Casey', 2500, true]]);
  assert.deepEqual(seen.body.quote.people[2].entry.lines, [{ label: 'Tigers & Beginners, 3rd family member price', cents: 2500 }]);
  // The card fee is worked out on what is due, as for every other event payment.
  assert.deepEqual([seen.body.quote.subtotalCents, seen.body.quote.feeCents, seen.body.quote.totalCents, seen.body.bankQuote.totalCents], [10500, 315, 10815, 10605]);
  assert.ok(!JSON.stringify(seen.body).includes('"rules"'), 'the saved rules never go to a page');
  // A page that asks for three family prices is told the real total and pays nothing.
  const lie = await pay(event, entries, three, { methodId: card, expectedTotalCents: withFee(7500) });
  assert.deepEqual([lie.body.error.code, gateway.moneySent().length], ['total_changed', 0]);
  const paid = await pay(event, entries, three, { methodId: card, expectedTotalCents: 10815 });
  assert.equal(paid.body.status, 'paid', JSON.stringify(paid.body));
  assert.deepEqual([gateway.moneySent().length, gateway.moneySent()[0].amount], [1, '108.15']);
  assert.deepEqual((await pool.query(`select description, amount_cents, fee_cents from manual_payments where entry_type = 'payment' order by line_no`)).rows, [
    { description: 'Sample Invitational, Riley Sample', amount_cents: 4000, fee_cents: 120 }, { description: 'Sample Invitational, Morgan Sample', amount_cents: 4000, fee_cents: 120 },
    { description: 'Sample Invitational, Casey Sample', amount_cents: 2500, fee_cents: 75 }]);
  assert.deepEqual(paid.body.receipt.people.map((one: any) => [one.name, one.amountCents, one.entry.lines[0].label]), [
    ['Riley Sample', 4000, 'Tigers & Beginners'], ['Morgan Sample', 4000, 'Tigers & Beginners'], ['Casey Sample', 2500, 'Tigers & Beginners, 3rd family member price']]);
  const list = await onRoster(event);
  assert.deepEqual(['Riley', 'Morgan', 'Casey'].map(name => [list[name].entry.totalCents, list[name].entry.familyPrice === true, list[name].state, list[name].paidCents]), [
    [4000, false, 'paid', 4000], [4000, false, 'paid', 4000], [2500, true, 'paid', 2500]]);
  // The fourth child, a week later, alone: the family price too. Somebody of another family, never.
  await plan(DEVON, 'adp');
  assert.deepEqual(prices(await quote(event, { [DEVON]: { group: 'traditional', events: ['forms', 'weapons', 'combat'] } }, [DEVON])), [['Devon', 4500, true]]);
  assert.equal((await staff(event, 'quote', { memberId: NEIGHBOR, entry: T_B })).body.price.totalCents, 4000);
});

test('one after the other: the first two pay the usual price, the third pays less, with the package and extra events too', async () => {
  const spring = await addEvent({ name: 'Spring Sample Invitational', starts_on: inDays(90) });
  const { event, card } = await open('invitational', { partner: spring.id });
  await ask(manager, 'PUT', `/v1/events/${spring.id}/tournament`, { version: 0, active: true, rules: presetRules('invitational'), partnerEventId: null });
  assert.deepEqual(prices(await quote(event, { [RILEY]: T_B }, [RILEY])), [['Riley', 4000, false]]);
  assert.equal((await payFor(event, RILEY, T_B, card)).body.status, 'paid');
  assert.deepEqual(prices(await quote(event, { [MORGAN]: T_B }, [MORGAN])), [['Morgan', 4000, false]], 'the second one still pays the usual price');
  assert.equal((await payFor(event, MORGAN, T_B, card)).body.status, 'paid');
  // The third: Athlete Development, the package for both dates, and one extra event. $70 and $20 in place of $120 and $30.
  await plan(DEVON, 'adp');
  const entry = { group: 'traditional', events: ['forms', 'weapons', 'combat'], package: true, jerseySize: 'Youth L' };
  const seen = await quote(event, { [DEVON]: entry }, [DEVON]);
  assert.deepEqual(seen.body.quote.people[0].entry.lines, [
    { label: 'Traditional, 2-Invitational Package (free jersey), 3rd family member price', cents: 7000 }, { label: 'Extra event: Combat Weapons, both dates, 3rd family member price', cents: 2000 }]);
  assert.equal(seen.body.quote.totalCents, withFee(9000));
  assert.equal((await pay(event, { [DEVON]: entry }, [DEVON], { methodId: card, expectedTotalCents: withFee(9000) })).body.status, 'paid');
  // On the second date Devon is on the list with the same family price, and is not counted as one of the two there.
  const there = (await onRoster(spring)).Devon;
  assert.deepEqual([there.entry.familyPrice, there.state], [true, 'package']);
  assert.deepEqual(prices(await quote(spring, { [CASEY]: T_B }, [CASEY])), [['Casey', 4000, false]], 'on the second date nobody else of the family is signed up');
  // Athlete Development with one event only: $35, less than their own $40 for one event.
  const { event: other } = { event: await addEvent({ name: 'Fall Sample Invitational' }) };
  await setRules(other, 'invitational');
  for (const id of [RILEY, MORGAN]) assert.equal((await staff(other, 'sign-up', { memberId: id, entry: T_B })).status, 201);
  assert.deepEqual((await quote(other, { [DEVON]: { group: 'traditional', events: ['combat'] } }, [DEVON])).body.quote.people[0].entry.lines, [{ label: 'Traditional, one event, 3rd family member price', cents: 3500 }]);
});

test('two children of the same family pay at the same moment: one of them is the third, never both and never neither', async () => {
  const { event, card } = await open();
  assert.equal((await payFor(event, RILEY, T_B, card)).body.status, 'paid');
  // Both pages were opened while one child was signed up, so both show the usual $40.
  for (const id of [MORGAN, CASEY]) assert.deepEqual(prices(await quote(event, { [id]: T_B }, [id])), [[id === MORGAN ? 'Morgan' : 'Casey', 4000, false]]);
  gateway.slowMs = 60;
  const sent = gateway.moneySent().length;
  const press = (id: string) => pay(event, { [id]: T_B }, [id], { methodId: card, expectedTotalCents: withFee(4000) });
  const answers = await Promise.all([press(MORGAN), press(CASEY)]);
  gateway.slowMs = 0;
  const paid = answers.filter(res => res.body.status === 'paid');
  const moved = answers.filter(res => res.body.error?.code === 'total_changed');
  assert.deepEqual([paid.length, moved.length, gateway.moneySent().length - sent], [1, 1, 1], JSON.stringify(answers.map(res => res.body)));
  assert.match(moved[0].body.error.message, /Nothing was charged/);
  // The one who was told so looks again, sees $25, and pays that.
  const late = answers[0] === paid[0] ? CASEY : MORGAN;
  assert.deepEqual(prices(await quote(event, { [late]: T_B }, [late])).map((one: any[]) => one.slice(1)), [[2500, true]]);
  assert.equal((await pay(event, { [late]: T_B }, [late], { methodId: card, expectedTotalCents: withFee(2500) })).body.status, 'paid');
  const list = Object.values(await onRoster(event)) as any[];
  assert.deepEqual(list.map(one => one.entry.totalCents).sort(), [2500, 4000, 4000]);
  assert.equal(list.filter(one => one.entry.familyPrice).length, 1);
  assert.deepEqual(gateway.moneySent().map((sent: any) => sent.amount).sort(), ['25.75', '41.20', '41.20']);
});

test('a payment nobody has an answer to yet counts, and the check under the lock refuses a price that is no longer theirs', async () => {
  const { event, card } = await open();
  assert.equal((await payFor(event, RILEY, T_B, card)).body.status, 'paid');
  // The bank does not answer for Morgan: the spot is held, and Morgan is the second one for whoever comes next.
  gateway.answer = 'drop';
  const held = await payFor(event, MORGAN, T_B, card);
  gateway.answer = 'approve';
  assert.deepEqual([held.status, held.body.status], [202, 'checking']);
  assert.equal(await familyOthers(pool, event.id, FAMILY, [CASEY]), 2);
  assert.deepEqual(prices(await quote(event, { [CASEY]: T_B }, [CASEY])), [['Casey', 2500, true]]);
  // What familyPricesHold() is given right before a charge: the people, and the rules their price came from.
  const rules = presetRules('invitational');
  const order = (people: Array<[string, boolean]>) => ({ eventId: event.id, familyId: FAMILY, attendees: people.map(([memberId, family]) => ({ memberId, entry: { who: 'member' as const, rules: withFamilyPrice(rules, family) } })) });
  await familyPricesHold(pool, order([[CASEY, true]]));
  await assert.rejects(familyPricesHold(pool, order([[CASEY, false]])), { code: 'total_changed' }, 'shown the usual price, and is the third now');
  await familyPricesHold(pool, order([[CASEY, true], [DEVON, true]]));
  await assert.rejects(familyPricesHold(pool, order([[CASEY, false], [DEVON, true]])), { code: 'total_changed' });
  // Morgan's payment turns out to be declined: the spot is given back, and Casey is the second again.
  await pool.query(`update event_orders set status = 'declined' where status = 'checking'`);
  assert.equal(await familyOthers(pool, event.id, FAMILY, [CASEY]), 1);
  await assert.rejects(familyPricesHold(pool, order([[CASEY, true]])), { code: 'total_changed' }, 'shown $25, and is not the third any more');
  await familyPricesHold(pool, order([[CASEY, false], [DEVON, true]]));
  // Another family, and a tournament with no family price, are never stopped.
  assert.equal(await familyOthers(pool, event.id, OTHER_FAMILY, [NEIGHBOR]), 0);
  assert.equal(await familyOthers(pool, event.id, null, [NEIGHBOR]), 0);
  await familyPricesHold(pool, { eventId: event.id, familyId: FAMILY, attendees: [{ memberId: CASEY, entry: { who: 'member', rules: presetRules('regional') } }] });
});

test('the price moved while the page was open: a brother canceled, so the $25 on the page is not charged', async () => {
  const { event, card } = await open();
  for (const id of [RILEY, MORGAN]) assert.equal((await payFor(event, id, T_B, card)).body.status, 'paid');
  assert.deepEqual(prices(await quote(event, { [CASEY]: T_B }, [CASEY])), [['Casey', 2500, true]]);
  assert.equal((await ask(parent, 'POST', `/v1/family/event-registrations/${await spot(event, RILEY)}/cancel`)).status, 200);
  const sent = gateway.moneySent().length;
  const stale = await pay(event, { [CASEY]: T_B }, [CASEY], { methodId: card, expectedTotalCents: withFee(2500) });
  assert.deepEqual([stale.body.error.code, stale.body.quote.totalCents, gateway.moneySent().length - sent], ['total_changed', withFee(4000), 0]);
  assert.equal((await pool.query(`select 1 from event_registrations where event_id = $1 and member_id = $2`, [event.id, CASEY])).rowCount, 0, 'and nothing was booked');
});

test('a brother cancels or is refunded later: nobody is billed again, nobody is credited, and a later change keeps the family price', async () => {
  const { event, card } = await open();
  for (const id of [RILEY, MORGAN]) assert.equal((await payFor(event, id, T_B, card)).body.status, 'paid');
  assert.equal((await payFor(event, DEVON, TRAD, card)).body.status, 'paid');
  const before = (await onRoster(event)).Devon;
  assert.deepEqual([before.entry.totalCents, before.entry.familyPrice, before.paidCents, before.owedCents], [3500, true, 3500, 0]);
  const moneyRows = async () => Number((await pool.query(`select count(*)::int as n from manual_payments`)).rows[0].n);
  const rows = await moneyRows();

  // Riley, the first one, cancels. Devon is now one of two, and keeps the $35.
  assert.equal((await ask(parent, 'POST', `/v1/family/event-registrations/${await spot(event, RILEY)}/cancel`)).status, 200);
  const list = await onRoster(event);
  assert.deepEqual([list.Devon.entry.totalCents, list.Devon.entry.familyPrice, list.Devon.paidCents, list.Devon.owedCents, list.Devon.changes.length], [3500, true, 3500, 0, 0]);
  assert.deepEqual([list.Morgan.entry.totalCents, list.Morgan.owedCents, list.Morgan.changes.length], [4000, 0, 0]);
  assert.deepEqual([await moneyRows(), gateway.moneySent().length], [rows, 3], 'no charge, no credit, no refund');
  assert.equal((await pool.query(`select count(*)::int as n from billing_staff_tasks where body ilike '%Devon%' or body ilike '%Morgan%'`)).rows[0].n, 0, 'and nobody is asked to bill the others');

  // Devon adds an extra event afterwards: $10, the family price they signed up with, not $20.
  const devon = await spot(event, DEVON);
  const more = { group: 'traditional', events: ['forms', 'sparring', 'combat'] };
  const look = (await staff(event, `entries/${devon}`, { entry: more, preview: true }, manager)).body;
  assert.deepEqual([look.before.totalCents, look.after.totalCents, look.owedCents, look.family], [3500, 4500, 1000, { name: '3rd family member price', from: 3, counted: true, used: true }]);
  const saved = (await staff(event, `entries/${devon}`, { entry: more, reason: 'Wants combat weapons too' }, manager)).body;
  assert.deepEqual([saved.saved, saved.owedCents, saved.after.lines], [true, 1000, [
    { label: 'Traditional, 3rd family member price', cents: 3500 }, { label: 'Extra event: Combat Weapons, 3rd family member price', cents: 1000 }]]);
  // And takes it off again: $10 back, never $20.
  assert.equal((await staff(event, `entries/${devon}`, { entry: TRAD, preview: true }, manager)).body.after.totalCents, 3500);

  // The next new sign-up is counted again. One other at the usual price is left, so Casey pays the usual $40.
  assert.deepEqual(prices(await quote(event, { [CASEY]: T_B }, [CASEY])), [['Casey', 4000, false]]);
  assert.equal((await payFor(event, CASEY, T_B, card)).body.status, 'paid');
  // Riley comes back: Morgan and Casey are two at the usual price, so Riley is a third one now.
  assert.deepEqual(prices(await quote(event, { [RILEY]: T_B }, [RILEY])), [['Riley', 2500, true]]);

  // A full refund of Morgan, who stays on the list: not counted as one of the two any more.
  await allowRefunds();
  const [row] = (await pool.query(
    `select p.payment_ref, p.gateway_trans_id from manual_payments p where p.entry_type = 'payment' and p.description like '%Morgan%'`)).rows;
  const txn = gateway.transactions.get(String(row.gateway_trans_id));
  if (txn) { txn.status = 'settledSuccessfully'; txn.batchId = 'batch-1'; }
  const back = await ask(owner, 'POST', `/v1/billing/payments/${row.payment_ref}/refund`, { confirm: true, amountCents: withFee(4000), reason: 'Cannot come', idempotencyKey: newKey(), keepSpot: true });
  assert.ok(back.status < 300, JSON.stringify(back.body));
  const after = await onRoster(event);
  assert.equal(after.Morgan.state, 'refunded', 'still on the list, with nothing paid');
  assert.deepEqual(prices(await quote(event, { [RILEY]: T_B }, [RILEY])), [['Riley', 4000, false]], 'only Casey is left at the usual price');
  assert.deepEqual([after.Devon.entry.totalCents, after.Devon.entry.familyPrice, after.Casey.entry.totalCents], [4500, true, 4000], 'and everybody who is signed up keeps their price');
});

test('staff: the price preview counts the family, a sign-up saves it, and saying otherwise needs a reason', async () => {
  const { event } = await open();
  const path = (id: string) => ({ memberId: id, entry: T_B });
  assert.deepEqual((await staff(event, 'quote', path(RILEY))).body.family, { name: '3rd family member price', from: 3, counted: false, used: false });
  for (const id of [RILEY, MORGAN]) {
    const added = await staff(event, 'sign-up', path(id));
    assert.deepEqual([added.status, added.body.entry.totalCents, 'familyPrice' in added.body.entry], [201, 4000, false]);
  }
  // The third: the preview and the sign-up agree, and nothing is charged.
  const seen = (await staff(event, 'quote', path(CASEY))).body;
  assert.deepEqual([seen.price.totalCents, seen.price.lines[0].label, seen.family.counted, seen.family.used, seen.person.groups[0].oneCents], [2500, 'Tigers & Beginners, 3rd family member price', true, true, 2500]);
  // Staff untick it to look: the usual price. To save that they need a reason.
  assert.equal((await staff(event, 'quote', { ...path(CASEY), familyPrice: false })).body.price.totalCents, 4000);
  assert.equal((await staff(event, 'sign-up', { ...path(CASEY), familyPrice: false })).body.error.code, 'reason_required');
  const added = await staff(event, 'sign-up', path(CASEY));
  assert.deepEqual([added.status, added.body.entry.totalCents, added.body.entry.familyPrice, added.body.charged, gateway.sent.length], [201, 2500, true, false, 0]);
  assert.deepEqual((await ask(manager, 'GET', `/v1/events/${event.id}/roster`)).body.attendees.map((one: any) => one.unpaid?.amountCents).sort(), [2500, 4000, 4000]);
  // A cousin on another family account: the CRM does not count them, staff can, with a reason.
  assert.deepEqual((await staff(event, 'quote', path(NEIGHBOR))).body.family, { name: '3rd family member price', from: 3, counted: false, used: false });
  assert.equal((await staff(event, 'sign-up', { ...path(NEIGHBOR), familyPrice: true })).body.error.code, 'reason_required');
  const cousin = await staff(event, 'sign-up', { ...path(NEIGHBOR), familyPrice: true, reason: 'Same household, second account' });
  assert.deepEqual([cousin.status, cousin.body.entry.totalCents, cousin.body.entry.reason], [201, 2500, 'Same household, second account']);
  // A change keeps what each one has. Staff can take the family price away with the reason of the change.
  const casey = await spot(event, CASEY);
  const kept = (await staff(event, `entries/${casey}`, { entry: { group: 'tigers_beginners', events: ['forms', 'weapons'] }, reason: 'Weapons too' }, manager)).body;
  assert.deepEqual([kept.after.totalCents, kept.after.familyPrice, kept.family.used], [2500, true, true]);
  const off = (await staff(event, `entries/${casey}`, { entry: T_B, reason: 'Not the same family after all', familyPrice: false }, manager)).body;
  assert.deepEqual([off.after.totalCents, 'familyPrice' in off.after, off.family.used, off.owedCents], [4000, false, false, 0]);
  const list = await onRoster(event);
  assert.deepEqual([list.Casey.entry.totalCents, list.Casey.changes[0].after.totalCents, list.Casey.changes[0].before.familyPrice], [4000, 4000, true]);
  // A guest from another school never has it, whatever staff send.
  const guest = await staff(event, 'quote', { guest: { name: 'Sky Visitor', rank: 'yellow', school: 'Sample Martial Arts' }, entry: T_B, familyPrice: true });
  assert.deepEqual([guest.body.price.totalCents, guest.body.family], [4000, null]);
});

test('two staff sign up two children of one family at the same moment: never three at the usual price', async () => {
  const { event } = await open();
  assert.equal((await staff(event, 'sign-up', { memberId: RILEY, entry: T_B })).status, 201);
  const answers = await Promise.all([MORGAN, CASEY].map(id => staff(event, 'sign-up', { memberId: id, entry: T_B })));
  const saved = answers.filter(res => res.status === 201);
  const moved = answers.filter(res => res.body.error?.code === 'total_changed');
  assert.equal(saved.length + moved.length, 2, JSON.stringify(answers.map(res => res.body)));
  // Either the second one was told that the price changed and nobody was added, or it was already counted as the third.
  assert.equal(saved.filter(res => res.body.entry.totalCents === 4000).length, 1);
  if (moved.length) assert.match(moved[0].body.error.message, /Nobody was added/);
  const list = await roster(event);
  assert.equal(list.people.length, 3 - moved.length);
  if (moved.length) {
    const missing = [MORGAN, CASEY].find(id => !list.people.some((one: any) => one.memberId === id))!;
    const again = await staff(event, 'sign-up', { memberId: missing, entry: T_B });
    assert.deepEqual([again.status, again.body.entry.totalCents, again.body.entry.familyPrice], [201, 2500, true]);
  }
  assert.deepEqual((await roster(event)).people.map((one: any) => one.entry.totalCents).sort(), [2500, 4000, 4000]);
});

test('a sign-up from the old system with no events yet: the first pick counts the family too, and staff can say otherwise', async () => {
  const { event } = await open();
  for (const id of [RILEY, MORGAN]) assert.equal((await staff(event, 'sign-up', { memberId: id, entry: T_B })).status, 201);
  const old = String((await pool.query(
    `insert into event_registrations (event_id, member_id, family_id, status, source, payment_status, amount_paid_cents) values ($1, $2, $3, 'registered', 'gymdesk_import', 'paid', 2500) returning id`, [event.id, CASEY, FAMILY])).rows[0].id);
  // They paid the old system's $25 for the third one. Counted as the third here, nothing is owed.
  const look = (await staff(event, `entries/${old}`, { entry: T_B, preview: true }, manager)).body;
  assert.deepEqual([look.after.totalCents, look.owedCents, look.family.counted, look.family.used], [2500, 0, true, true]);
  const usual = (await staff(event, `entries/${old}`, { entry: T_B, preview: true, familyPrice: false }, manager)).body;
  assert.deepEqual([usual.after.totalCents, usual.owedCents, usual.family.used], [4000, 1500, false]);
  const saved = (await staff(event, `entries/${old}`, { entry: T_B, reason: 'Picked their events' }, manager)).body;
  assert.deepEqual([saved.saved, saved.after.totalCents, saved.after.familyPrice, saved.owedCents], [true, 2500, true, 0]);
  // The other way round: a brother from the old system with no events yet is one of the two at the usual price.
  await pool.query(`delete from event_registrations where member_id = $1`, [MORGAN]);
  await pool.query(`insert into event_registrations (event_id, member_id, family_id, status, source, payment_status, amount_paid_cents) values ($1, $2, $3, 'registered', 'gymdesk_import', 'paid', 4000)`, [event.id, MORGAN, FAMILY]);
  assert.equal((await staff(event, 'quote', { memberId: DEVON, entry: TRAD })).body.price.totalCents, 3500, 'Riley, and Morgan from the old system, are two at the usual price');
  await pool.query(`delete from event_registrations where member_id = $1`, [RILEY]);
  assert.deepEqual((await staff(event, 'quote', { memberId: DEVON, entry: TRAD })).body.family, { name: '3rd family member price', from: 3, counted: false, used: false }, 'Casey has the family price and is not counted again, so only Morgan is left');
});

test('a tournament whose rules were saved before the family price: three children all pay the usual price, as before', async () => {
  const { event, card } = await open('invitational', { change: rules => { delete rules.family; for (const group of rules.groups) delete group.family; } });
  const saved = (await pool.query(`select rules from tournament_rules where event_id = $1`, [event.id])).rows[0].rules;
  // Written straight to the table, as a row from before this change would be.
  delete saved.family;
  for (const group of saved.groups) delete group.family;
  await pool.query(`update tournament_rules set rules = $2::jsonb where event_id = $1`, [event.id, JSON.stringify(saved)]);
  const three = [RILEY, MORGAN, CASEY];
  const entries = { [RILEY]: T_B, [MORGAN]: T_B, [CASEY]: T_B };
  const seen = await quote(event, entries, three);
  assert.deepEqual(prices(seen), [['Riley', 4000, false], ['Morgan', 4000, false], ['Casey', 4000, false]]);
  assert.ok(seen.body.tournament.people.every((one: any) => !('familyPrice' in one) && one.groups[0].oneCents === 4000));
  assert.equal((await pay(event, entries, three, { methodId: card, expectedTotalCents: withFee(12000) })).body.status, 'paid');
  assert.equal((await staff(event, 'quote', { memberId: DEVON, entry: TRAD, familyPrice: true })).body.price.totalCents, 6000, 'and staff cannot give what the tournament does not have');
  assert.equal((await staff(event, 'quote', { memberId: DEVON, entry: TRAD })).body.family, null);
  // Opened and saved again on the staff page, it still has none.
  const now = (await ask(manager, 'GET', `/v1/events/${event.id}/tournament`)).body;
  assert.equal((await ask(manager, 'PUT', `/v1/events/${event.id}/tournament`, { version: now.saved.version, active: true, rules: now.saved.rules, partnerEventId: null })).body.saved.rules.family, null);
});

test('the Intra-School and the ATA Regional have no family price, and staff can change the amounts of an Invitational', async () => {
  for (const [preset, entry, cents] of [['intra_school', { group: 'tigers_beginners', events: ['forms'] }, 3000], ['regional', { group: 'base', events: ['forms'] }, 6000]] as const) {
    const { event } = await open(preset);
    for (const id of [RILEY, MORGAN, CASEY]) {
      const added = await staff(event, 'sign-up', { memberId: id, entry });
      assert.deepEqual([added.status, added.body.entry.totalCents, preset], [201, cents, preset]);
    }
    assert.equal((await staff(event, 'quote', { memberId: NEIGHBOR, entry })).body.family, null);
    await pool.query(`delete from event_registrations`);
  }
  // $20 for the third Tiger or Beginner, and from the second person of a family on.
  const { event } = await open('invitational', { change: rules => { rules.family!.from = 2; rules.groups[0].family = { oneCents: 2000, packageCents: 4000 }; } });
  assert.deepEqual((await staff(event, 'sign-up', { memberId: RILEY, entry: T_B })).body.entry.totalCents, 4000);
  assert.deepEqual((await staff(event, 'sign-up', { memberId: MORGAN, entry: T_B })).body.entry.lines, [{ label: 'Tigers & Beginners, 2nd family member price', cents: 2000 }]);
  // Morgan has the family price, so Casey still needs one other at the usual price: Riley. The family price again.
  assert.deepEqual((await staff(event, 'sign-up', { memberId: CASEY, entry: T_B })).body.entry.totalCents, 2000);
  const high = await setRules(event, 'invitational', { change: rules => { rules.groups[0].family = { oneCents: 4500, packageCents: 5000 }; } });
  assert.deepEqual([high.status, high.body.error.code], [400, 'bad_rules']);
});
