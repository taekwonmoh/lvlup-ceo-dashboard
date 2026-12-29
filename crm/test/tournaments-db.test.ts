/**
 * Tournament sign-up end to end: the CRM's own facts decide the price, one card charge, both dates of a
 * package, staff changes with a difference, and nothing at all while it is off. A pretend Authorize.net.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { presetRules, type Preset, type TournamentRules } from '../src/tournament-rules.ts';
import {
  allowRefunds, call, clearMoney, closeDesk, coach, desk, FAMILY, gateway, login, manager, MEMBER, openDesk, owner, parent, pool, saveCard, TODAY, VERONA_MEMBER,
} from './money-desk.ts';

const FLAGS = { EVENT_REGISTRATION_ENABLED: '1', EVENT_PUBLIC_BOOKING_ENABLED: '1', CARD_ON_FILE_ENABLED: '1', EVENTS_WRITE_ENABLED: '1' };
const SIBLING = '00000000-0000-4000-8000-0000000000c3';
const NINJA = '00000000-0000-4000-8000-0000000000c5';
const veronaLead = login({ email: 'verona@example.test', platformRole: 'school_lead', locationIds: ['verona'] });
const token = { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'eyJ0b2tlbiI6Im9uY2UifQ==' };
const inDays = (days: number) => new Date(Date.parse(TODAY + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);

type Reply = { status: number; body: any };
async function ask(who: string, method: string, path: string, body?: unknown, env: Record<string, string> = {}): Promise<Reply> {
  try { return await call(who, method, path, body, { env: { ...FLAGS, ...env } }); }
  catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}
let n = 0;
const newKey = () => `tournament-press-${String(++n).padStart(6, '0')}`;
async function addEvent(over: Record<string, unknown> = {}): Promise<{ id: string; slug: string; name: string }> {
  const row: Record<string, unknown> = {
    slug: `winter-warrior-${++n}`, name: 'Winter Warrior', brand: 'lvlup', location_id: 'waunakee', event_type: 'tournament', starts_on: inDays(30),
    capacity: 50, registered: 0, price_cents: 0, member_price_cents: 0, non_member_price_cents: 0, published: true, ...over,
  };
  const keys = Object.keys(row);
  return (await pool.query(`insert into events (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')}) returning id::text as id, slug, name`, Object.values(row))).rows[0];
}
const flip = (on: boolean) => ask(owner, 'POST', '/v1/tournaments/switch', { on });
async function setRules(event: { id: string }, preset: Preset, over: { change?: (rules: TournamentRules) => void; partner?: string; active?: boolean; who?: string } = {}): Promise<Reply> {
  const who = over.who || manager;
  const now = (await ask(who, 'GET', `/v1/events/${event.id}/tournament`)).body;
  const rules = presetRules(preset);
  over.change?.(rules);
  return ask(who, 'PUT', `/v1/events/${event.id}/tournament`, { version: now.saved?.version ?? 0, active: over.active !== false, rules, partnerEventId: over.partner ?? null });
}
const belt = (memberId: string, key: string, system = 'taekwondo') => pool.query(
  `insert into member_belt_status (member_id, belt_system, verified_rank_key) values ($1, $2, $3) on conflict (member_id) do update set belt_system = excluded.belt_system, verified_rank_key = excluded.verified_rank_key`, [memberId, system, key]);
const plan = (memberId: string, category: string) => pool.query(
  `insert into member_categories (member_id, category, location_id, picked_by) values ($1, $2, 'waunakee', 'test') on conflict (member_id) do update set category = excluded.category`, [memberId, category]);
const quote = (event: { id: string }, entries: unknown, memberIds = [MEMBER], more: Record<string, unknown> = {}) =>
  ask(parent, 'POST', '/v1/family/event-checkout/quote', { eventId: event.id, memberIds, entries, ...more });
const pay = (event: { id: string }, entries: unknown, more: Record<string, unknown> = {}, memberIds = [MEMBER]) =>
  ask(parent, 'POST', '/v1/family/event-checkout/pay', { eventId: event.id, memberIds, key: newKey(), entries, ...more });
const visitor = { name: 'Kim Sample', email: 'kim@example.test', child: 'Casey Sample', birthDate: '2015-06-01', school: 'Sample Martial Arts', rank: 'red', opaqueData: token };
const visit = (event: { slug: string }, path: string, body: Record<string, unknown>) => ask('', 'POST', `/v1/public/events/${event.slug}/${path}`, body);
const roster = async (event: { id: string }) => (await ask(manager, 'GET', `/v1/events/${event.id}/tournament/roster`)).body;
const seats = async (id: string) => Number((await pool.query(`select registered from events where id = $1`, [id])).rows[0].registered);
const lines = async () => (await pool.query(`select description, amount_cents, fee_cents from manual_payments where entry_type = 'payment' order by recorded_at, line_no`)).rows;
const EXTRA_MEMBERS = [SIBLING, NINJA];
const person = async (event: { id: string }) => (await roster(event)).people[0];
const ordinary = async (event: { id: string }) => (await ask(manager, 'GET', `/v1/events/${event.id}/roster`)).body;
const change = (event: { id: string }, id: string, entry: unknown, more: Record<string, unknown> = {}) =>
  ask(manager, 'POST', `/v1/events/${event.id}/tournament/entries/${id}`, { entry, reason: 'Parent asked for it', ...more });
const cancel = (event: { id: string }, id: string, who = manager) => ask(who, 'POST', `/v1/events/${event.id}/registrations/${id}/cancel`, {});
const tasks = async () => (await pool.query(`select title, body from billing_staff_tasks order by created_at`)).rows;
const takeCash = (registrationId: string, cents: number) => ask(owner, 'POST', '/v1/pos/manual-payment', {
  method: 'cash', memberId: MEMBER, locationId: 'waunakee', register: true, saleKey: newKey(), expectedTotalCents: cents, due: { registrationId },
  lineItems: [{ kind: 'misc', category: 'events', description: 'Tournament', amountCents: cents, qty: 1 }],
});
async function refund(cents: number) {
  await allowRefunds();
  const [row] = (await pool.query(`select payment_ref, gateway_trans_id from manual_payments where entry_type = 'payment' order by recorded_at desc limit 1`)).rows;
  const txn = gateway.transactions.get(String(row.gateway_trans_id));
  if (txn) { txn.status = 'settledSuccessfully'; txn.batchId = 'batch-1'; }
  const res = await ask(owner, 'POST', `/v1/billing/payments/${row.payment_ref}/refund`, { confirm: true, amountCents: cents, reason: 'Cannot come', idempotencyKey: newKey() });
  assert.equal(res.status < 300, true, JSON.stringify(res.body));
}
async function promo(code: string, percent: number) {
  await pool.query(`insert into discount_definitions (code, label, value_kind, value_percent, applies_to, trigger) values ($1, $1, 'percent', $2, 'any', 'code')`, [code, percent]);
}

before(async () => {
  await openDesk('crm_tournaments');
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status, birth_date) values ($1, $2, 'waunakee', 'Morgan', 'Sample', 'active', '2014-03-02'), ($3, $2, 'goninjaW', 'Taylor', 'Sample', 'active', null)`, [SIBLING, FAMILY, NINJA]);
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

test('the migration runs twice, everything starts off, and nobody outside can read it', async () => {
  const sql = readFileSync(new URL('../migrations/267_tournaments.sql', import.meta.url), 'utf8');
  await pool.query(sql);
  await pool.query(sql);
  assert.equal((await ask(manager, 'GET', '/v1/tournaments')).body.on, false);
  const tables = (await pool.query(`select relname, relrowsecurity from pg_class where relname like 'tournament%' and relkind = 'r'`)).rows;
  assert.deepEqual([tables.length, tables.every(row => row.relrowsecurity)], [7, true]);
  assert.ok(EXTRA_MEMBERS.length);
});

test('off: rules can be saved but not turned on, only an owner turns it on, and an ordinary event is as it was', async () => {
  const event = await addEvent({ member_price_cents: 5000, price_cents: 5000 });
  const card = await saveCard(FAMILY, 'waunakee', '01');
  assert.equal((await setRules(event, 'intra_school', { active: false })).status, 200);
  const off = (await setRules(event, 'intra_school')).body.error;
  assert.equal(off.code, 'switched_off');
  assert.match(off.message, /uncheck “Use these events and prices for this tournament” and save again/);
  for (const who of [manager, desk, coach]) assert.equal((await ask(who, 'POST', '/v1/tournaments/switch', { on: true })).body.error.code, 'forbidden');
  const seen = (await quote(event, { [MEMBER]: { group: 'adp', events: ['forms'] } })).body;
  assert.deepEqual([seen.quote.totalCents, seen.tournament, 'entry' in seen.quote.people[0]], [5150, undefined, false], 'the saved rules change nothing yet');
  const res = await pay(event, null, { methodId: card, expectedTotalCents: 5150 });
  assert.deepEqual([res.body.status, (await pool.query('select 1 from tournament_entries')).rowCount], ['paid', 0]);
  const listed = (await ask(parent, 'GET', '/v1/family/events')).body.events[0];
  assert.deepEqual([listed.memberPriceCents, listed.payOnline, listed.tournament], [5000, true, undefined]);
});

test('a family signs up: the right group from the belt, the price from the events, one charge, and it is all on the roster', async () => {
  await flip(true);
  const event = await addEvent();
  assert.equal((await setRules(event, 'invitational')).status, 200);
  await belt(MEMBER, 'camo_decided');
  await belt(SIBLING, 'yellow');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const both = [MEMBER, SIBLING];
  const listed = (await ask(parent, 'GET', '/v1/family/events')).body.events[0];
  assert.deepEqual([listed.payOnline, listed.memberPriceCents, listed.tournament], [true, 4000, { open: true, payHost: false }], 'from $40, not the old $0');

  const blank = (await quote(event, undefined, both)).body;
  assert.equal(blank.quote, null);
  assert.deepEqual(blank.tournament.people.map((p: any) => [p.name, p.suggested, p.levelName, p.groups.map((g: any) => g.key), p.extraCents, p.package]), [
    ['Riley Sample', 'traditional', 'Intermediate', ['traditional'], 2000, null], ['Morgan Sample', 'tigers_beginners', 'Beginner', ['tigers_beginners'], 2000, null]]);

  const entries = { [MEMBER]: { group: 'traditional', events: ['forms', 'sparring', 'combat'] }, [SIBLING]: { group: 'tigers_beginners', events: ['forms'] } };
  const seen = (await quote(event, entries, both)).body;
  assert.deepEqual(seen.quote.people.map((p: any) => [p.name, p.listCents, p.entry.lines.map((line: any) => [line.label, line.cents])]), [
    ['Riley Sample', 8000, [['Traditional', 6000], ['Extra event: Combat Weapons', 2000]]], ['Morgan Sample', 4000, [['Tigers & Beginners', 4000]]]], 'LVLUP runs the Invitational: no fee, with an extra event or without');
  assert.deepEqual(blank.tournament.people.map((p: any) => p.fee), [null, null], 'and the form says nothing about a fee');
  assert.deepEqual([seen.quote.subtotalCents, seen.quote.feeCents, seen.quote.totalCents, seen.bankQuote.totalCents], [12000, 360, 12360, 12120]);
  assert.ok(!JSON.stringify(seen).includes('"rules"'), 'the saved rules never go to a page');

  const key = newKey();
  const press = () => pay(event, entries, { methodId: card, expectedTotalCents: 12360, key }, both);
  const answers = await Promise.all([press(), press(), press()]);
  assert.ok(answers.some(res => res.body.status === 'paid'), JSON.stringify(answers));
  assert.deepEqual([gateway.moneySent().length, gateway.moneySent()[0].amount, await seats(event.id)], [1, '123.60', 2]);
  assert.deepEqual(await lines(), [
    { description: 'Winter Warrior, Riley Sample', amount_cents: 8000, fee_cents: 240 }, { description: 'Winter Warrior, Morgan Sample', amount_cents: 4000, fee_cents: 120 }]);
  const receipt = (await press()).body.receipt;
  assert.deepEqual(receipt.people.map((p: any) => p.entry.eventNames), [['Traditional Forms', 'Traditional Sparring', 'Combat Weapons'], ['Traditional Forms']]);
  const seenBy = await roster(event);
  assert.deepEqual(seenBy.people.map((p: any) => [p.name, p.entry.groupName, p.beltName, p.age, p.state, p.entry.totalCents]), [
    ['Morgan Sample', 'Tigers & Beginners', 'Yellow', p14(event), 'paid', 4000], ['Riley Sample', 'Traditional', 'Camo', null, 'paid', 8000]]);
  const by = Object.fromEntries(seenBy.counts.byEvent.map((row: any) => [row.key, row.people]));
  assert.deepEqual([by.forms, by.sparring, by.combat, by.weapons, seenBy.counts.people, seenBy.counts.noEvents], [2, 1, 1, 0, 2, 0]);
  assert.deepEqual(seenBy.counts.byGroup.map((row: any) => row.people), [1, 0, 1]);
});
const p14 = (_: unknown) => { const day = inDays(30); return Number(day.slice(0, 4)) - 2014 - (day.slice(5) < '03-02' ? 1 : 0); };

test('a page that lies about the group, the plan, the events, or the price pays nothing and books nothing', async () => {
  await flip(true);
  const event = await addEvent();
  await setRules(event, 'intra_school');
  await belt(MEMBER, 'red_black');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const lie = (entry: unknown, expectedTotalCents: number, more: Record<string, unknown> = {}) => pay(event, { [MEMBER]: entry }, { methodId: card, expectedTotalCents, ...more });
  const code = async (res: Promise<Reply>) => (await res).body.error?.code;
  assert.equal(await code(lie({ group: 'tigers_beginners', events: ['forms'] }, 3090)), 'wrong_group');
  assert.equal(await code(lie({ group: 'adp', events: ['forms'], who: 'adp' }, 6180, { who: 'adp', plan: 'adp' })), 'wrong_group');
  assert.equal(await code(lie({ group: 'intermediate_advanced', events: ['forms', 'xtreme_forms'] }, 5150)), 'wrong_event');
  assert.equal(await code(lie({ group: 'intermediate_advanced', events: ['forms'], totalCents: 100, price: 100 }, 103)), 'total_changed');
  assert.equal(await code(lie({ group: 'intermediate_advanced', events: ['forms'], package: true }, 5150)), 'no_package');
  assert.equal(await code(lie({ group: 'intermediate_advanced', events: [] }, 0)), 'pick_events');
  assert.equal(await code(pay(event, null, { methodId: card, expectedTotalCents: 0 })), 'pick_events');
  // The old ways in, from an old page or an old app.
  assert.equal(await code(ask(parent, 'POST', '/v1/family/event-registrations', { eventId: event.id, memberIds: [MEMBER] })), 'pick_events');
  assert.equal(await code(ask(desk, 'POST', `/v1/events/${event.id}/register`, { memberId: MEMBER })), 'pick_events');
  assert.equal(await code(visit(event, 'book', { guestName: 'Kim Sample', email: 'kim@example.test' })), 'pick_events');
  assert.equal(await code(visit(event, 'pay', { ...visitor, key: newKey(), entry: { group: 'intermediate_advanced', events: ['forms'] }, expectedTotalCents: 5150 })), 'sign_in');
  assert.deepEqual([gateway.sent.length, await seats(event.id), (await pool.query('select 1 from event_registrations')).rowCount], [0, 0, 0]);
  // On an Athlete Development plan the same student has the other group, and only that one.
  await plan(MEMBER, 'adp');
  assert.deepEqual((await quote(event, null)).body.tournament.people[0].groups.map((g: any) => g.key), ['adp']);
  assert.equal(await code(lie({ group: 'intermediate_advanced', events: ['forms'] }, 5150)), 'wrong_group');
  assert.equal((await lie({ group: 'adp', events: ['forms'] }, 6180)).body.error.code, 'total_changed', 'one event is $30 for them')
  assert.equal((await lie({ group: 'adp', events: ['forms', 'combat'] }, 6180)).body.status, 'paid');
});

test('Athlete Development comes from the plan the family pays for today, and an ended plan does not count', async () => {
  await flip(true);
  const event = await addEvent();
  await setRules(event, 'invitational');
  await belt(MEMBER, 'blue_decided');
  await saveCard(FAMILY, 'waunakee', '01');
  const extra = async () => { const { body } = await quote(event, null); return body.tournament?.people[0].extraCents ?? body; };
  assert.equal(await extra(), 2000);
  const planId = (await pool.query(`insert into plans (location_id, name, program, amount_cents, interval) values ('waunakee', 'Leadership (ADP)', 'taekwondo', 20000, 'monthly') returning id`)).rows[0].id;
  const membership = (await pool.query(
    `insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on) values ($1, 'waunakee', $2, 'active', '2026-01-15', '2026-01-15') returning id`, [FAMILY, planId])).rows[0].id;
  await pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [membership, MEMBER]);
  try {
    assert.equal(await extra(), 1500);
    await plan(MEMBER, 'standard');
    assert.equal(await extra(), 2000, 'what staff picked for the student wins');
    await plan(MEMBER, 'legacy');
    assert.equal(await extra(), 1500, 'Legacy has Athlete Development in it');
    await pool.query('delete from member_categories');
    await pool.query(`update memberships set status = 'cancelled', ends_on = '2026-03-01' where id = $1`, [membership]);
    assert.equal(await extra(), 2000);
  } finally {
    await pool.query('delete from membership_members');
    await pool.query('delete from memberships');
    await pool.query('delete from plans where id = $1', [planId]);
  }
});

test('no belt on file: the family picks a group, and staff see that somebody should look', async () => {
  await flip(true);
  const event = await addEvent();
  await setRules(event, 'intra_school');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const person = (await quote(event, null)).body.tournament.people[0];
  assert.deepEqual([person.suggested, person.unsure, person.groups.length], [null, true, 3]);
  assert.equal((await pay(event, { [MEMBER]: { group: 'tigers_beginners', events: ['forms'] } }, { methodId: card, expectedTotalCents: 3090 })).body.status, 'paid');
  assert.equal((await roster(event)).counts.checkGroup, 1);
  await belt(SIBLING, 'cobra', 'tigers');
  assert.equal((await quote(event, null, [SIBLING])).body.tournament.people[0].suggested, 'tigers_beginners');
});

/**
 * A fee only next to extra events, as the Invitational had until Dec 28, 2026. LVLUP's own tournaments have no fee
 * now, and staff can still give a tournament this kind by hand. The tests about what happens to a fee use it.
 */
const feeWithExtras = (rules: TournamentRules) => { rules.fee = { name: 'Processing fee', cents: 500, who: ['member', 'visiting'], when: 'extras', per: 'sign_up', keep: false }; };
/** The same fee, kept when the rest is given back. */
const keepFee = (rules: TournamentRules) => { feeWithExtras(rules); rules.fee!.keep = true; };

async function pair(capacity: { first?: number; second?: number; change?: (rules: TournamentRules) => void } = {}) {
  await flip(true);
  const second = await addEvent({ name: 'Spring Invitational', starts_on: inDays(150), capacity: capacity.second ?? 50 });
  const first = await addEvent({ name: 'Fall Invitational', capacity: capacity.first ?? 50 });
  await setRules(second, 'invitational', { change: capacity.change });
  assert.equal((await setRules(first, 'invitational', { partner: second.id, change: capacity.change })).status, 200);
  await belt(MEMBER, 'red_decided');
  return { first, second };
}

test('the package: one payment, a spot on both dates, the jersey size, and no second price on the other date', async () => {
  const { first, second } = await pair();
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const shown = (await quote(first, null)).body.tournament.people[0];
  assert.deepEqual([shown.package.otherDate.name, shown.package.jersey, shown.groups[0].packageCents, shown.extraPackageCents], ['Spring Invitational', true, 12000, 4000]);
  const entry = { group: 'traditional', events: ['forms', 'weapons', 'sparring', 'xtreme_forms'], package: true };
  assert.equal((await quote(first, { [MEMBER]: entry })).body.error.code, 'pick_size');
  assert.equal((await quote(first, { [MEMBER]: { ...entry, jerseySize: 'Huge' } })).body.error.code, 'pick_size');
  const sized = { [MEMBER]: { ...entry, jerseySize: 'Youth L' } };
  const seen = (await quote(first, sized)).body.quote;
  assert.deepEqual([seen.totalCents, seen.secondDate.name], [16000 + 480, 'Spring Invitational'], '$120 and $40 for the extra event on both dates, and no fee');
  const res = await pay(first, sized, { methodId: card, expectedTotalCents: 16480 });
  assert.deepEqual([res.body.status, res.body.receipt.secondDate.name, gateway.moneySent().length, await seats(first.id), await seats(second.id)], ['paid', 'Spring Invitational', 1, 1, 1]);
  assert.equal((await lines()).length, 1);
  const [here, there] = [await roster(first), await roster(second)];
  assert.deepEqual([here.people[0].state, here.people[0].entry.totalCents, here.counts.jerseys], ['paid', 16000, [{ size: 'Youth L', people: 1 }]]);
  assert.deepEqual([there.people[0].state, there.people[0].entry.totalCents, there.people[0].entry.otherDate, there.counts.jerseys], ['package', 0, 'Fall Invitational', []], 'one jersey for the two dates');
  const plain = (await ask(manager, 'GET', `/v1/events/${second.id}/roster`)).body.attendees[0];
  assert.deepEqual([plain.payment, plain.unpaid], [null, null], 'the register has nothing to take for the second date');
  assert.equal((await pay(second, { [MEMBER]: { group: 'traditional', events: ['forms'] } }, { methodId: card, expectedTotalCents: 6180 })).body.error.code, 'already_registered');

  // The family gives up one date: staff are told that it was half of a package, on either side.
  const spot = async (event: { id: string }) => (await pool.query(`select id from event_registrations where event_id = $1`, [event.id])).rows[0].id;
  assert.equal((await ask(parent, 'POST', `/v1/family/event-registrations/${await spot(second)}/cancel`)).status, 200);
  assert.equal((await ask(parent, 'POST', `/v1/family/event-registrations/${await spot(first)}/cancel`)).status, 200);
  const tasks = (await pool.query(`select body from billing_staff_tasks where title = 'A family canceled a paid event' order by created_at`)).rows.map(row => row.body);
  assert.match(tasks[0], /one date of a 2-tournament package\. The other date, Fall Invitational, is still on/);
  assert.match(tasks[1], /\$164\.80 was paid.*Spring Invitational, is canceled too/);
  assert.doesNotMatch(tasks[1], /not refundable/, 'there is no fee, so nothing is kept');
});

test('the package needs a spot on both dates, and a payment that fails gives both back', async () => {
  const { first, second } = await pair({ second: 1 });
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const pack = { [MEMBER]: { group: 'traditional', events: ['forms'], package: true, jerseySize: 'Adult S' } };
  gateway.answer = 'decline';
  assert.equal((await pay(first, pack, { methodId: card, expectedTotalCents: 12360 })).body.status, 'declined');
  assert.deepEqual([await seats(first.id), await seats(second.id)], [0, 0]);
  gateway.answer = 'drop';
  assert.equal((await pay(first, pack, { methodId: card, expectedTotalCents: 12360 })).body.status, 'checking');
  assert.deepEqual([await seats(first.id), await seats(second.id)], [1, 1], 'both are held while nobody knows');
  gateway.answer = 'approve';
  await belt(SIBLING, 'red_decided');
  assert.equal((await pay(second, { [SIBLING]: { group: 'traditional', events: ['forms'] } }, { methodId: card, expectedTotalCents: 6180 }, [SIBLING])).body.error.code, 'event_full', 'the held spot is not sold again');
  assert.equal((await pay(second, { [MEMBER]: { group: 'traditional', events: ['forms'] } }, { methodId: card, expectedTotalCents: 6180 })).body.error.code, 'payment_being_checked');
  assert.deepEqual((await ask(manager, 'GET', `/v1/events/${second.id}/roster`)).body.checking.map((row: any) => row.names), [['Riley Sample']]);
  // Full on the second date only: nothing is charged, and one tournament can still be bought.
  await pool.query('delete from event_orders');
  await pool.query('delete from billing_gateway_claims');
  await pool.query('update events set capacity = 1, registered = 1 where id = $1', [second.id]);
  await pool.query('update events set registered = 0 where id = $1', [first.id]);
  gateway.sent.length = 0;
  const res = await pay(first, pack, { methodId: card, expectedTotalCents: 12360 });
  assert.match(res.body.error.message, /^The package needs a spot at both tournaments, and Spring Invitational is full\. Nothing was charged\./);
  assert.deepEqual([gateway.moneySent().length, await seats(first.id)], [0, 0]);
  assert.equal((await pay(first, { [MEMBER]: { group: 'traditional', events: ['forms'] } }, { methodId: card, expectedTotalCents: 6180 })).body.status, 'paid');
});

test('a visiting competitor on the public link: name, birth date, school, and belt, at the visiting price', async () => {
  const { first, second } = await pair();
  const view = (await ask('', 'GET', `/v1/public/events/${first.slug}`)).body.event;
  assert.deepEqual([view.payment.online, view.tournament.visitors, view.tournament.belts[0].key, view.nonMemberPriceCents], [true, true, 'tigers', 4000]);
  assert.deepEqual([(await visit(first, 'pay-quote', {})).body.quote, (await visit(first, 'pay-quote', {})).body.tournament], [null, null]);
  const shown = (await visit(first, 'pay-quote', { rank: 'red' })).body;
  assert.deepEqual([shown.quote, shown.tournament.suggested, shown.tournament.extraCents, shown.tournament.fee], [null, 'traditional', 2000, null], 'a visiting school pays no fee at the Invitational');
  const entry = { group: 'traditional', events: ['forms', 'creative_forms', 'creative_weapons'], who: 'adp' };
  const priced = (await visit(first, 'pay-quote', { rank: 'red', entry })).body.quote;
  assert.equal(priced.subtotalCents, 10000, 'never the Athlete Development price, and $60 and two extra events at $20 are all of it');
  assert.deepEqual(priced.people[0].entry.lines.map((line: any) => line.label), ['Traditional', 'Extra event: Creative Forms', 'Extra event: Creative Weapons']);
  assert.equal((await visit(first, 'pay-quote', { rank: 'red', entry: { group: 'tigers_beginners', events: ['forms'] } })).body.error.code, 'wrong_group');
  const send = (over: Record<string, unknown>) => visit(first, 'pay', { ...visitor, entry, key: newKey(), expectedTotalCents: 10300, ...over });
  for (const [over, code] of [[{ birthDate: '' }, 'bad_birth_date'], [{ birthDate: '2015-02-30' }, 'bad_birth_date'], [{ school: '' }, 'bad_name'], [{ rank: 'gold' }, 'pick_rank'], [{ entry: null }, 'pick_events'], [{ expectedTotalCents: 9270 }, 'total_changed']] as const) {
    assert.equal((await send(over)).body.error.code, code, JSON.stringify(over));
  }
  assert.equal(gateway.moneySent().length, 0);
  assert.equal((await send({ entry: { ...entry, package: true, jerseySize: 'Youth M' }, expectedTotalCents: Math.round(20000 * 1.03) })).body.status, 'paid');
  for (const event of [first, second]) {
    const person = (await roster(event)).people[0];
    assert.deepEqual([person.name, person.school, person.visiting, person.beltName, person.entry.birthDate], ['Casey Sample', 'Sample Martial Arts', true, 'Red', '2015-06-01']);
  }
  assert.equal((await visit(second, 'pay', { ...visitor, entry: { group: 'traditional', events: ['forms'] }, key: newKey(), expectedTotalCents: 6180 })).body.error.code, 'already_registered');
});

test('a tournament for every school takes a visitor at the school the rules name, and at none when they name none', async () => {
  await flip(true);
  const event = await addEvent({ location_id: null, all_schools: true });
  await setRules(event, 'invitational', { who: owner });
  assert.equal((await visit(event, 'pay-quote', { rank: 'red' })).body.error.code, 'call_school');
  await setRules(event, 'invitational', { who: owner, change: rules => { rules.visitorSchool = 'waunakee'; } });
  const res = await visit(event, 'pay', { ...visitor, entry: { group: 'traditional', events: ['forms'] }, key: newKey(), expectedTotalCents: 6180 });
  assert.deepEqual([res.body.status, gateway.sent.at(-1)!.login], ['paid', 'login-waunakee']);
});

test('the host takes the money: the price is shown, nothing is charged, and the register takes nothing', async () => {
  await flip(true);
  await pool.query('delete from event_payment_settings');
  const event = await addEvent({ name: 'Sample Regional' });
  assert.equal((await setRules(event, 'regional', { change: rules => { rules.paidTo = null; } })).body.error.code, 'paid_to', 'not before staff say who gets the money');
  assert.equal((await setRules(event, 'regional', { change: rules => { rules.paidTo = 'host'; } })).status, 200);
  await belt(MEMBER, 'white');
  const entries = { [MEMBER]: { group: 'base', events: ['forms', 'sparring', 'weapons', 'combat', 'creative_forms', 'creative_weapons', 'xtreme_forms', 'xtreme_weapons'] } };
  const seen = (await quote(event, entries)).body;
  assert.deepEqual([seen.quote.totalCents, seen.quote.people[0].entry.totalCents, seen.tournament.people[0].payHost], [0, 17500, true], '$55 and six extra events at $20: the $175 of the fee sheet');
  // The owner, Dec 28, 2026: LVLUP collects the $5 only where LVLUP collects the sign-up. A family that pays the
  // host is told the host's price. No fee from LVLUP is in it, on the form, in the price, or on the list of events.
  assert.deepEqual([seen.tournament.people[0].fee, seen.quote.people[0].entry.keepCents, labels(seen.quote.people[0].entry).filter(([label]: [string]) => /fee/i.test(label))], [null, 0, []]);
  assert.equal((await ask(parent, 'GET', '/v1/family/events')).body.events[0].memberPriceCents, 5500, 'from $55, not $60');
  assert.equal(JSON.stringify((await quote(event, undefined)).body.tournament).includes('sign-up fee'), false);
  // The price they saw is checked too, because what is charged here is $0 before and after a change.
  await setRules(event, 'regional', { change: rules => { rules.paidTo = 'host'; rules.groups[2].oneCents = 9900; } });
  const moved = await pay(event, entries, { expectedTotalCents: 0, expectedHostCents: 17500 });
  assert.deepEqual([moved.body.error.code, moved.body.quote.people[0].entry.totalCents, (await roster(event)).people.length], ['total_changed', 21900, 0]);
  assert.match(moved.body.error.message, /It is now \$219\.00, and you pay it to the host\. Nothing was booked\./);
  assert.equal((await pay(event, entries, { expectedTotalCents: 0 })).body.error.code, 'total_changed', 'a page that does not say what it showed');
  await setRules(event, 'regional', { change: rules => { rules.paidTo = 'host'; } });
  assert.equal((await pay(event, entries, { expectedTotalCents: 0, expectedHostCents: 18000 })).body.error.code, 'total_changed', 'a page that still shows the price with the $5');
  assert.equal((await pay(event, entries, { expectedTotalCents: 0, expectedHostCents: 17500 })).body.status, 'paid');
  const person = (await roster(event)).people[0];
  assert.deepEqual([person.state, person.entry.totalCents, gateway.sent.length], ['host', 17500, 0]);
  const saved = (await pool.query(`select t.total_cents, t.keep_cents, t.paid_to, t.lines, t.rules->'fee'->>'name' as fee from tournament_entries t join event_registrations r on r.id = t.registration_id where r.event_id = $1`, [event.id])).rows[0];
  assert.deepEqual([Number(saved.total_cents), Number(saved.keep_cents), saved.paid_to, saved.lines.length, saved.fee], [17500, 0, 'host', 7, 'ATA sign-up fee'], 'the saved rules still name the fee, and no line of the price is one');
  // Staff sign somebody up there, and change the events later: the same price, and still no fee.
  await belt(SIBLING, 'white');
  const desk = (await ask(manager, 'POST', `/v1/events/${event.id}/tournament/quote`, { memberId: SIBLING, entry: { group: 'base', events: ['forms'] } })).body;
  assert.deepEqual([desk.price.totalCents, desk.price.paidTo, desk.price.lines.map((line: any) => [line.label, line.cents])], [5500, 'host', [['Base entry', 5500]]]);
  const fewer = (await change(event, person.id, { group: 'base', events: ['forms', 'combat'] })).body;
  assert.deepEqual([fewer.after.totalCents, labels(fewer.after)], [7500, [['Base entry', 5500], ['Extra event: Combat Weapons', 2000]]]);
  assert.equal((await ask(manager, 'GET', `/v1/events/${event.id}/roster`)).body.attendees[0].unpaid, null);
});

test('a price change later leaves everybody who signed up alone', async () => {
  await flip(true);
  const event = await addEvent();
  await setRules(event, 'intra_school');
  await belt(MEMBER, 'green_decided');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const entry = { group: 'intermediate_advanced', events: ['forms'] };
  await pay(event, { [MEMBER]: entry }, { methodId: card, expectedTotalCents: 5150 });
  await setRules(event, 'intra_school', { change: rules => { rules.groups[2].oneCents = 7500; rules.groups[2].name = 'Color Belts'; } });
  assert.deepEqual((await roster(event)).people.map((p: any) => [p.entry.groupName, p.entry.totalCents]), [['Intermediate & Advanced', 5000]]);
  await belt(SIBLING, 'green_decided');
  assert.equal((await pay(event, { [SIBLING]: entry }, { methodId: card, expectedTotalCents: 5150 }, [SIBLING])).body.error.code, 'total_changed', 'a page from before the change shows the new price and charges nothing');
  assert.equal((await quote(event, { [SIBLING]: entry }, [SIBLING])).body.quote.subtotalCents, 7500);
  // Adding an event to the first one is priced with their own rules: still $50, so no difference.
  const id = (await roster(event)).people[0].id;
  const res = await ask(manager, 'POST', `/v1/events/${event.id}/tournament/entries/${id}`, { entry: { group: 'intermediate_advanced', events: ['forms', 'sparring'] }, reason: 'Parent asked to add sparring' });
  assert.deepEqual([res.body.saved, res.body.owedCents, res.body.after.totalCents], [true, 0, 5000]);
});

test('staff sign up a student, take the money at the register, and change it with a reason and a difference', async () => {
  await flip(true);
  const event = await addEvent();
  await setRules(event, 'invitational');
  await belt(MEMBER, 'brown_decided');
  const path = `/v1/events/${event.id}/tournament`;
  const seen = (await ask(desk, 'POST', `${path}/quote`, { memberId: MEMBER, entry: { group: 'traditional', events: ['forms'] } })).body;
  assert.deepEqual([seen.person.suggested, seen.price.totalCents, seen.person.groups.length], ['traditional', 6000, 3]);
  assert.equal((await ask(desk, 'POST', `${path}/sign-up`, { memberId: MEMBER, entry: { group: 'tigers_beginners', events: ['forms'] } })).body.error.code, 'reason_required', 'another group needs a reason');
  assert.equal((await ask(desk, 'POST', `${path}/sign-up`, { memberId: MEMBER, plan: 'adp', entry: { group: 'traditional', events: ['forms'] } })).body.error.code, 'reason_required', 'another plan too');
  const added = await ask(desk, 'POST', `${path}/sign-up`, { memberId: MEMBER, entry: { group: 'traditional', events: ['forms', 'combat'] } });
  assert.deepEqual([added.status, added.body.entry.totalCents, added.body.charged, gateway.sent.length], [201, 8000, false, 0]);
  assert.equal((await ask(desk, 'POST', `${path}/sign-up`, { memberId: MEMBER, entry: { group: 'traditional', events: ['forms'] } })).body.error.code, 'already_registered');
  const id = added.body.registrationId;
  const other = await addEvent({ event_type: 'clinic', name: 'Sample Clinic' });
  assert.equal((await ask(manager, 'POST', `/v1/events/registrations/${id}/move`, { eventId: other.id, targetEventId: other.id })).body.error.code, 'tournament_move');
  assert.deepEqual((await ask(manager, 'GET', `/v1/events/registrations/${id}/targets`)).body.targets, []);
  assert.deepEqual((await ask(manager, 'GET', `/v1/events/${event.id}/roster`)).body.attendees[0].unpaid, { amountCents: 8000 });

  const edit = (body: Record<string, unknown>, who = manager) => ask(who, 'POST', `${path}/entries/${id}`, body);
  // Before anything is paid, a change just changes what is due.
  assert.deepEqual((await edit({ entry: { group: 'traditional', events: ['forms'] }, reason: 'No combat weapons' })).body.owedCents, 0);
  assert.deepEqual((await ask(manager, 'GET', `/v1/events/${event.id}/roster`)).body.attendees[0].unpaid, { amountCents: 6000 });
  const taken = await ask(owner, 'POST', '/v1/pos/manual-payment', {
    method: 'cash', memberId: MEMBER, locationId: 'waunakee', register: true, saleKey: newKey(), expectedTotalCents: 6000, due: { registrationId: id },
    lineItems: [{ kind: 'misc', category: 'events', description: 'Winter Warrior', amountCents: 6000, qty: 1 }],
  });
  assert.equal(taken.status, 201, JSON.stringify(taken.body));

  const more = { group: 'traditional', events: ['forms', 'combat', 'xtreme_forms'] };
  assert.equal((await edit({ entry: more })).body.error.code, 'reason_required');
  const look = (await edit({ entry: more, preview: true })).body;
  assert.deepEqual([look.saved, look.owedCents, look.before.totalCents, look.after.totalCents, look.paid], [false, 4000, 6000, 10000, true]);
  assert.equal((await roster(event)).people[0].entry.totalCents, 6000, 'looking changes nothing');
  assert.equal((await edit({ entry: more, reason: 'Two more events' })).body.owedCents, 4000, '$20 for each extra event, and no fee at the Invitational');
  let person = (await roster(event)).people[0];
  assert.deepEqual([person.owedCents, person.changes.length, person.changes[0].reason, person.entry.eventNames.length], [4000, 2, 'Two more events', 3]);
  // Back down again: what is open adds up.
  await edit({ entry: { group: 'traditional', events: ['forms'] }, reason: 'Changed their mind' });
  assert.equal((await roster(event)).people[0].owedCents, 0);
  assert.equal((await edit({ entry: { group: 'tigers_beginners', events: ['forms'] }, reason: 'New belt was a mistake' })).body.owedCents, -2000, 'to give back');
  // Only the amount on the screen is marked. Somebody else may have changed it a moment ago.
  for (const body of [{ owedCents: 4000 }, {}]) assert.equal((await ask(manager, 'POST', `${path}/entries/${id}/handled`, body)).body.error.code, 'stale');
  assert.equal((await roster(event)).people[0].owedCents, -2000);
  assert.equal((await ask(manager, 'POST', `${path}/entries/${id}/handled`, { owedCents: -2000 })).body.handled, true);
  person = (await roster(event)).people[0];
  assert.deepEqual([person.owedCents, person.entry.checkGroup, person.entry.groupName], [0, true, 'Tigers & Beginners']);
  assert.equal((await ask(manager, 'POST', `${path}/entries/${id}/handled`, { owedCents: -2000 })).body.error.code, 'nothing_open');
  assert.deepEqual([gateway.sent.length, (await lines()).length], [0, 1], 'a change never charges or refunds');
});

test('staff sell the package at the desk, both dates or neither, and a change reaches both dates', async () => {
  const { first, second } = await pair({ second: 1 });
  const path = `/v1/events/${first.id}/tournament`;
  const entry = { group: 'traditional', events: ['forms', 'weapons'], package: true };
  const added = await ask(manager, 'POST', `${path}/sign-up`, { memberId: MEMBER, entry });
  assert.deepEqual([added.status, added.body.alsoSignedUpFor, added.body.entry.totalCents, await seats(first.id), await seats(second.id)], [201, 'Spring Invitational', 12000, 1, 1]);
  assert.deepEqual((await roster(first)).counts.jerseys, [{ size: 'Not picked yet', people: 1 }]);
  const res = await ask(manager, 'POST', `${path}/sign-up`, { memberId: SIBLING, reason: 'No belt yet', entry });
  assert.match(res.body.error.message, /Spring Invitational is full\. Nobody was added\./);
  assert.deepEqual([(await roster(first)).people.length, await seats(first.id)], [1, 1]);
  // Changed from the second date: the price is worked out on the first, and both dates show it.
  const there = (await roster(second)).people[0];
  const changed = (await ask(manager, 'POST', `/v1/events/${second.id}/tournament/entries/${there.id}`, { entry: { group: 'traditional', events: ['forms', 'combat'], jerseySize: 'Adult M' }, reason: 'Combat instead of weapons' })).body;
  assert.deepEqual([changed.bothDates, changed.after.totalCents], [true, 12000 + 4000]);
  for (const event of [first, second]) assert.deepEqual((await roster(event)).people[0].entry.eventNames, ['Traditional Forms', 'Combat Weapons']);
  assert.deepEqual([(await roster(first)).people[0].entry.totalCents, (await roster(second)).people[0].entry.totalCents], [16000, 0]);
});

test('an event that already has people becomes a tournament, and nobody is lost', async () => {
  await flip(true);
  const event = await addEvent({ event_type: 'other', published: false, member_price_cents: 4500, hidden_from_students: true });
  await pool.query(`insert into event_registrations (event_id, member_id, family_id, status, source, payment_status, amount_paid_cents) values ($1, $2, $3, 'registered', 'gymdesk_import', 'paid', 4500)`, [event.id, MEMBER, FAMILY]);
  await pool.query(`insert into event_registrations (event_id, member_id, family_id, status) values ($1, $2, $3, 'registered')`, [event.id, SIBLING, FAMILY]);
  await pool.query('update events set registered = 2 where id = $1', [event.id]);
  await belt(MEMBER, 'blue_decided');
  await belt(SIBLING, 'white');
  assert.equal((await setRules(event, 'intra_school')).status, 200);
  assert.deepEqual((await pool.query('select event_type, published, member_price_cents, registered from events where id = $1', [event.id])).rows[0], { event_type: 'tournament', published: false, member_price_cents: 4500, registered: 2 });
  let seen = await roster(event);
  assert.deepEqual([seen.counts.people, seen.counts.noEvents, seen.people.map((p: any) => p.state)], [2, 2, ['unpaid', 'gymdesk']]);
  const [morgan, riley] = seen.people;
  const pick = (id: string, group: string) => ask(manager, 'POST', `/v1/events/${event.id}/tournament/entries/${id}`, { entry: { group, events: ['forms'] }, reason: 'Picked with the parent' });
  assert.deepEqual([(await pick(riley.id, 'intermediate_advanced')).body.owedCents, (await pick(morgan.id, 'tigers_beginners')).body.owedCents], [500, 0], '$45 was paid before, and it is $50');
  seen = await roster(event);
  assert.deepEqual([seen.counts.noEvents, seen.people.map((p: any) => p.owedCents)], [0, [0, 500]]);
  // Turning it off again puts the event back as it was, with its people.
  assert.equal((await setRules(event, 'intra_school', { active: false })).status, 200);
  assert.deepEqual([(await ask(manager, 'GET', `/v1/events/${event.id}/roster`)).body.attendees.length, (await ask(manager, 'GET', `/v1/events/${event.id}/roster`)).body.memberPriceCents], [2, 4500]);
});

test('the owner turns it off with a tournament running: no sign-up online at any price, and the roster still opens', async () => {
  await flip(true);
  const event = await addEvent();
  await setRules(event, 'invitational');
  await belt(MEMBER, 'red_decided');
  await flip(false);
  assert.equal((await quote(event, null)).body.error.code, 'call_school');
  assert.equal((await visit(event, 'pay-quote', { rank: 'red' })).body.error.code, 'call_school');
  assert.equal((await ask(parent, 'POST', '/v1/family/event-registrations', { eventId: event.id, memberIds: [MEMBER] })).body.error.code, 'call_school', 'never the old $0 price');
  assert.equal((await ask(parent, 'GET', '/v1/family/events')).body.events[0].payOnline, false);
  assert.equal((await roster(event)).people.length, 0);
});

test('LVLUP only, the right people only, and two editors do not write over each other', async () => {
  await flip(true);
  const ninja = await addEvent({ brand: 'goninja', location_id: 'goninjaW' });
  assert.equal((await ask(owner, 'GET', `/v1/events/${ninja.id}/tournament`)).body.error.code, 'lvlup_only');
  assert.equal((await ask(owner, 'PUT', `/v1/events/${ninja.id}/tournament`, { version: 0, active: true, rules: presetRules('intra_school') })).body.error.code, 'lvlup_only');
  const event = await addEvent();
  for (const who of [desk, coach]) assert.equal((await setRules(event, 'intra_school', { who })).body.error.code, 'forbidden');
  assert.equal((await ask(veronaLead, 'GET', `/v1/events/${event.id}/tournament`)).status, 404);
  assert.equal((await ask(parent, 'GET', `/v1/events/${event.id}/tournament/roster`)).status, 403);
  assert.equal((await ask(manager, 'PUT', `/v1/events/${event.id}/tournament`, { version: 0, active: true, rules: presetRules('intra_school'), partnerEventId: ninja.id })).status, 404, 'a school the login cannot see');
  assert.equal((await ask(owner, 'PUT', `/v1/events/${event.id}/tournament`, { version: 0, active: true, rules: presetRules('intra_school'), partnerEventId: ninja.id })).body.error.code, 'lvlup_only');
  await setRules(event, 'intra_school');
  assert.equal((await ask(manager, 'PUT', `/v1/events/${event.id}/tournament`, { version: 0, active: true, rules: presetRules('regional') })).body.error.code, 'stale');
  assert.equal((await ask(owner, 'POST', `/v1/events/${event.id}/tournament/sign-up`, { memberId: NINJA, entry: { group: 'adp', events: ['forms'] } })).body.error.code, 'lvlup_only');
  assert.equal((await ask(manager, 'POST', `/v1/events/${event.id}/tournament/sign-up`, { memberId: VERONA_MEMBER, entry: { group: 'adp', events: ['forms'] } })).status, 404);
  const next = await addEvent({ name: 'Warrior Within' });
  const copy = (await ask(manager, 'GET', `/v1/events/${next.id}/tournament`)).body.copyFrom;
  assert.deepEqual([copy.length, copy[0].name, copy[0].rules.groups.length], [1, 'Winter Warrior', 4], "last time's rules can be copied");
});

test('a full tournament: a free place in line, and the family picks events when there is a spot', async () => {
  await flip(true);
  const event = await addEvent({ capacity: 1, registered: 1 });
  await setRules(event, 'intra_school');
  await belt(MEMBER, 'white');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  assert.equal((await quote(event, null)).body.full, true);
  assert.equal((await ask(parent, 'POST', '/v1/family/event-registrations', { eventId: event.id, memberIds: [MEMBER], waitlist: true })).body.registration.waitlisted, 1);
  assert.deepEqual([(await roster(event)).people[0].waitlisted, (await roster(event)).counts.people], [true, 0]);
  await pool.query('update events set capacity = 5 where id = $1', [event.id]);
  assert.equal((await pay(event, { [MEMBER]: { group: 'tigers_beginners', events: ['weapons'] } }, { methodId: card, expectedTotalCents: 3090 })).body.status, 'paid');
  const seen = await roster(event);
  assert.deepEqual([seen.people.length, seen.people[0].waitlisted, seen.people[0].entry.eventNames], [1, false, ['Traditional Weapons']]);
});

// ---------------------------------------------------------------------------
// What the roster says about money, and what a change gives back.
// ---------------------------------------------------------------------------

const PACK = { group: 'traditional', events: ['forms', 'weapons'], package: true, jerseySize: 'Youth L' };

test('a package nobody paid for is not "paid" on the second date, and one that was refunded says so', async () => {
  const { first, second } = await pair();
  const added = (await ask(manager, 'POST', `/v1/events/${first.id}/tournament/sign-up`, { memberId: MEMBER, entry: PACK })).body;
  let [here, there] = [await person(first), await person(second)];
  assert.deepEqual([here.state, there.state, there.packageDueCents], ['unpaid', 'package_unpaid', 12000]);
  assert.equal((await takeCash(added.registrationId, 12000)).status, 201);
  [here, there] = [await person(first), await person(second)];
  assert.deepEqual([here.state, here.paidCents, there.state, there.packageDueCents, there.paidCents], ['paid', 12000, 'package', null, null]);

  await clearMoney();
  await pool.query('delete from event_registrations');
  await pool.query('update events set registered = 0');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  assert.equal((await pay(first, { [MEMBER]: PACK }, { methodId: card, expectedTotalCents: 12360 })).body.status, 'paid');
  assert.deepEqual([(await person(first)).state, (await person(second)).state], ['paid', 'package']);
  await refund(12360);
  assert.deepEqual([(await person(first)).state, (await person(second)).state, (await person(first)).paidCents], ['refunded', 'package_refunded', null], 'never GymDesk, and never paid');
});

test('one date of a package that nobody paid for is given up: the other date is due at the price of one tournament', async () => {
  const { first, second } = await pair();
  const added = (await ask(manager, 'POST', `/v1/events/${first.id}/tournament/sign-up`, { memberId: MEMBER, entry: PACK })).body;
  const res = await ask(parent, 'POST', `/v1/family/event-registrations/${added.registrationId}/cancel`);
  assert.equal(res.body.message, 'Canceled. This was one date of your 2-tournament package. Spring Invitational is still on, and now costs $60.');
  const there = await person(second);
  assert.deepEqual([there.state, there.entry.totalCents, there.entry.package, there.changes[0].reason], ['unpaid', 6000, false, 'The other date of the package was canceled before anything was paid']);
  assert.deepEqual((await ordinary(second)).attendees[0].unpaid, { amountCents: 6000 }, 'the register can take it there');
  assert.match((await tasks())[0].body, /Nothing was paid yet\. The other date, Spring Invitational, is still on, and now costs \$60, the price of one tournament\. Tell the family\.$/);
  assert.equal((await takeCash(there.id, 6000)).status, 201);
  assert.equal((await person(second)).state, 'paid');
});

test('staff take somebody off one date of a paid package: the roster, the jersey, and the people who handle money all know', async () => {
  const { first, second } = await pair({ change: keepFee });
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const extra = { ...PACK, events: ['forms', 'combat'] };
  await pay(first, { [MEMBER]: extra }, { methodId: card, expectedTotalCents: 16995 });
  const res = await cancel(first, (await person(first)).id);
  assert.match(res.body.tournament.text, /This was one date of a 2-tournament package\. The other date, Spring Invitational, is still on\. The \$5 processing fee is not refundable\./);
  const told = await tasks();
  assert.deepEqual(told.map((row: any) => row.title), ['Staff removed someone who paid for an event'], 'one note, with the money and the other date in it');
  assert.match(told[0].body, /^Riley Sample was taken off Fall Invitational\. The payment was not refunded\. Decide about the money and tell the family\. This was one date of a 2-tournament package\. The other date, Spring Invitational, is still on\./);
  const seen = await roster(second);
  assert.deepEqual([seen.people[0].state, seen.people[0].entry.otherDateOff, seen.counts.jerseys], ['package', true, [{ size: 'Youth L', people: 1 }]], 'the jersey is still counted once');

  // The other way round: the date without the money.
  await clearMoney();
  await pool.query('delete from billing_staff_tasks');
  await pool.query('delete from event_registrations');
  await pay(first, { [MEMBER]: PACK }, { methodId: card, expectedTotalCents: 12360 });
  await cancel(second, (await person(second)).id);
  assert.match((await tasks())[0].body, /taken off Spring Invitational\. .*Fall Invitational, is still on\. Decide/);
  assert.deepEqual([(await person(first)).entry.otherDateOff, (await roster(first)).counts.jerseys.length], [true, 1]);
});

test('a family gives up a date of a paid package: they read what stays on, and staff are asked to decide once', async () => {
  const { first, second } = await pair({ change: keepFee });
  const card = await saveCard(FAMILY, 'waunakee', '01');
  await pay(first, { [MEMBER]: { ...PACK, events: ['forms', 'combat'] } }, { methodId: card, expectedTotalCents: 16995 });
  const mine = (await ask(parent, 'GET', '/v1/family/reservations')).body.upcoming.events;
  assert.deepEqual(mine.map((row: any) => [row.title, row.tournament.eventNames, row.tournament.package, row.tournament.paidWithPackage, row.tournament.otherDate.name, row.tournament.otherDate.canceled, row.tournament.keepCents]), [
    ['Fall Invitational', ['Traditional Forms', 'Combat Weapons'], true, false, 'Spring Invitational', false, 500], ['Spring Invitational', ['Traditional Forms', 'Combat Weapons'], true, true, 'Fall Invitational', false, 500]]);
  assert.ok(!JSON.stringify(mine).includes('"rules"'));
  const res = await ask(parent, 'POST', `/v1/family/event-registrations/${mine[1].id}/cancel`);
  assert.equal(res.body.message, 'Canceled. This was one date of your 2-tournament package. Fall Invitational is still on. The $5 processing fee is not refundable. The school will be in touch about the money.');
  await ask(parent, 'POST', `/v1/family/event-registrations/${mine[0].id}/cancel`);
  for (const { body } of await tasks()) assert.equal(body.match(/Decide about the money and tell the family/g).length, 1, body);
});

test('the $5 that is not refundable stays with a change once it was paid, and is not charged a second time', async () => {
  await flip(true);
  const event = await addEvent();
  await setRules(event, 'invitational', { change: keepFee });
  await belt(MEMBER, 'red_decided');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  await pay(event, { [MEMBER]: { group: 'traditional', events: ['forms', 'combat'] } }, { methodId: card, expectedTotalCents: 8755 });
  const { id } = await person(event);
  const less = (await change(event, id, { group: 'traditional', events: ['forms'] })).body;
  assert.deepEqual([less.owedCents, less.after.totalCents, less.after.lines.at(-1)], [-2000, 6500, { label: 'Processing fee (not refundable)', cents: 500 }]);
  assert.deepEqual([(await person(event)).paidCents, (await person(event)).entry.totalCents], [8500, 6500], 'what was paid and what it costs now are two numbers');
  assert.equal((await change(event, id, { group: 'traditional', events: ['forms', 'xtreme_forms'] })).body.owedCents, 2000, 'the fee was paid already');
  assert.equal((await person(event)).owedCents, 0);
});

test('after a promo code a change never gives back more than was paid, and the code still counts', async () => {
  await flip(true);
  const event = await addEvent();
  await setRules(event, 'invitational', { change: keepFee });
  await belt(MEMBER, 'red_decided');
  await promo('NINETY', 90);
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const events = ['forms', 'combat', 'creative_forms', 'xtreme_forms'];
  // $120 of events and the $5 fee. The code takes 90% off the events and nothing off the fee: $12 and $5, and 3% for the card.
  const res = await pay(event, { [MEMBER]: { group: 'traditional', events } }, { methodId: card, promoCode: 'NINETY', expectedTotalCents: 1751 });
  assert.equal(res.body.status, 'paid', JSON.stringify(res.body));
  const { id, paidCents } = await person(event);
  assert.equal(paidCents, 1700);
  // $120 of events became $60. A tenth of that was paid for, so a tenth goes back. The fee stays.
  assert.equal((await change(event, id, { group: 'traditional', events: ['forms'] })).body.owedCents, -600);
  assert.equal((await change(event, id, { group: 'traditional', events })).body.owedCents, 600, 'and back again is even');
  assert.equal((await person(event)).owedCents, 0);
  await change(event, id, { group: 'traditional', events: ['forms'] });
  // The school gave most of it back already.
  await refund(1000);
  assert.ok((await change(event, id, { group: 'tigers_beginners', events: ['forms'] }, { preview: true })).body.owedCents > -300);
});

test('one of two children on a payment was refunded: only that one is "refunded"', async () => {
  await flip(true);
  const event = await addEvent();
  await setRules(event, 'intra_school');
  await belt(MEMBER, 'red_decided');
  await belt(SIBLING, 'white');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  await pay(event, { [MEMBER]: { group: 'intermediate_advanced', events: ['forms'] }, [SIBLING]: { group: 'tigers_beginners', events: ['forms'] } }, { methodId: card, expectedTotalCents: 8240 }, [MEMBER, SIBLING]);
  await cancel(event, (await roster(event)).people.find((row: any) => row.name === 'Riley Sample').id);
  await refund(5150);
  assert.deepEqual((await roster(event)).people.map((row: any) => [row.name, row.state, row.paidCents]), [['Morgan Sample', 'paid', 3000]]);
});

test('an event that was added to the rules later costs only itself: the rest keeps the price of the day they signed up', async () => {
  await flip(true);
  const event = await addEvent();
  const without = (rules: TournamentRules) => { rules.events = rules.events.filter(one => one.key !== 'xtreme_forms'); rules.groups[2].extras = ['combat']; rules.groups[1].extras = []; rules.groups[1].addOn = null; };
  // Staff gave this tournament a fee next to extra events.
  await setRules(event, 'invitational', { change: rules => { without(rules); feeWithExtras(rules); } });
  await belt(MEMBER, 'red_decided');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  await pay(event, { [MEMBER]: { group: 'traditional', events: ['forms'] } }, { methodId: card, expectedTotalCents: 6180 });
  await setRules(event, 'invitational', { change: rules => { rules.groups[2].oneCents = 7500; feeWithExtras(rules); } });
  const { id } = await person(event);
  const res = (await change(event, id, { group: 'traditional', events: ['forms', 'xtreme_forms'] })).body;
  assert.deepEqual([res.owedCents, res.after.totalCents, res.after.eventNames], [2500, 8500, ['Traditional Forms', 'Xtreme Forms']], '$20 and the $5 fee, not $15 more');
  assert.equal((await change(event, id, { group: 'traditional', events: ['forms', 'made_up'] })).body.error.code, 'wrong_event');

  // The Invitational as it is ready-made, with no fee: the event that came later is $20 and nothing more.
  await clearMoney();
  await pool.query('delete from event_registrations');
  await setRules(event, 'invitational', { change: without });
  assert.equal((await pay(event, { [MEMBER]: { group: 'traditional', events: ['forms'] } }, { methodId: card, expectedTotalCents: 6180 })).body.status, 'paid');
  await setRules(event, 'invitational', { change: rules => { rules.groups[2].oneCents = 7500; } });
  const later = (await change(event, (await person(event)).id, { group: 'traditional', events: ['forms', 'xtreme_forms'] })).body;
  assert.deepEqual([later.owedCents, later.before.totalCents, later.after.totalCents, later.after.lines.map((line: any) => line.label)], [2000, 6000, 8000, ['Traditional', 'Extra event: Xtreme Forms']]);
});

// ---------------------------------------------------------------------------
// The ATA sign-up fee, by the owner's rule of Dec 28, 2026. ATA's sign-up site charges the school for each person,
// and the school passes that on. Only an ATA Regional has it: one for each person, with the first event.
// ---------------------------------------------------------------------------

const ATA_FEE = { name: 'ATA sign-up fee', cents: 500, when: 'always', per: 'sign_up', keep: true };
/** The line of the fee in a price, as a family reads it. */
const FEE_LINE = 'ATA sign-up fee (not refundable)';
const labels = (entry: any) => entry.lines.map((line: any) => [line.label, line.cents]);
const regional = async (change?: (rules: TournamentRules) => void) => {
  await flip(true);
  const event = await addEvent({ name: 'Sample Regional' });
  assert.equal((await setRules(event, 'regional', { change })).status, 200);
  await pool.query('update merchant_accounts set pass_through = false');
  return event;
};

test('an ATA Regional: one $5 ATA sign-up fee for each person with the first event, also on Athlete Development, and never a second time', async () => {
  const event = await regional();
  await belt(MEMBER, 'camo_decided');
  await belt(SIBLING, 'yellow');
  await plan(SIBLING, 'adp');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const both = [MEMBER, SIBLING];
  assert.equal((await ask(parent, 'GET', '/v1/family/events')).body.events[0].memberPriceCents, 6000, 'from $60: $55 and the fee');
  const blank = (await quote(event, undefined, both)).body;
  assert.deepEqual(blank.tournament.people.map((p: any) => [p.name, p.who, p.fee]), [['Riley Sample', 'member', ATA_FEE], ['Morgan Sample', 'adp', ATA_FEE]]);

  // Two children together: one event in the price for one, an extra event for the other. One fee each.
  const entries = { [MEMBER]: { group: 'base', events: ['forms'] }, [SIBLING]: { group: 'base', events: ['forms', 'sparring', 'weapons'] } };
  const seen = (await quote(event, entries, both)).body.quote;
  assert.deepEqual(seen.people.map((p: any) => [p.name, p.listCents, labels(p.entry)]), [
    ['Riley Sample', 6000, [['Base entry', 5500], [FEE_LINE, 500]]],
    ['Morgan Sample', 8000, [['Base entry', 5500], ['Extra event: Traditional Weapons', 2000], [FEE_LINE, 500]]]]);
  assert.equal(seen.totalCents, 14000);
  assert.equal((await pay(event, entries, { methodId: card, expectedTotalCents: 14000 }, both)).body.status, 'paid');

  // Later, staff add an extra event, swap it, add one more, and take them off again. The fee stays one line of $5.
  const riley = (await roster(event)).people.find((p: any) => p.name === 'Riley Sample');
  const edit = async (events: string[]) => (await change(event, riley.id, { group: 'base', events })).body;
  const more = await edit(['forms', 'combat']);
  assert.deepEqual([more.owedCents, more.before.totalCents, more.after.totalCents, labels(more.after)], [2000, 6000, 8000, [['Base entry', 5500], ['Extra event: Combat Weapons', 2000], [FEE_LINE, 500]]], '$20 for the event, and no second $5');
  const swapped = await edit(['forms', 'creative_forms']);
  assert.deepEqual([swapped.owedCents, swapped.after.totalCents, labels(swapped.after).filter(([label]: [string]) => label === FEE_LINE)], [0, 8000, [[FEE_LINE, 500]]]);
  const two = await edit(['forms', 'creative_forms', 'combat']);
  assert.deepEqual([two.owedCents, two.after.totalCents], [2000, 10000]);
  const one = await edit(['forms']);
  assert.deepEqual([one.after.totalCents, labels(one.after)], [6000, [['Base entry', 5500], [FEE_LINE, 500]]]);
  assert.equal((await roster(event)).people.find((p: any) => p.name === 'Riley Sample').owedCents, 0, 'back where it was: nothing is open');
});

test('an ATA Regional, canceled: the $5 is not given back, the family and staff are told so, and a refund from the roster leaves it', async () => {
  const event = await regional();
  await belt(MEMBER, 'red_decided');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const entries = { [MEMBER]: { group: 'base', events: ['forms', 'combat'] } };
  const mine = async () => (await ask(parent, 'GET', '/v1/family/reservations')).body.upcoming.events[0];
  const look = async (id: string) => (await ask(manager, 'GET', `/v1/events/${event.id}/registrations/${id}/cancel`)).body;
  const back = async () => Number((await pool.query(`select coalesce(-sum(total_cents), 0)::int as cents from manual_payments where entry_type <> 'payment'`)).rows[0].cents);
  const payment = async () => (await pool.query(`select payment_ref, gateway_trans_id from manual_payments where entry_type = 'payment' order by recorded_at desc limit 1`)).rows[0];
  const settle = async () => { const txn = gateway.transactions.get(String((await payment()).gateway_trans_id)); if (txn) { txn.status = 'settledSuccessfully'; txn.batchId = 'batch-1'; } };
  const send = async (who: string, body: Record<string, unknown>) => ask(who, 'POST', `/v1/billing/payments/${(await payment()).payment_ref}/refund`, { confirm: true, reason: 'Cannot come', idempotencyKey: newKey(), ...body });

  assert.equal((await pay(event, entries, { methodId: card, expectedTotalCents: 8000 })).body.status, 'paid');
  assert.deepEqual([(await mine()).tournament.totalCents, (await mine()).tournament.keepCents, (await mine()).tournament.keepName], [8000, 500, 'ATA sign-up fee'], 'the family is told which part stays, by its name');
  // An extra event comes off: $20 can go back, and the fee stays on the sign-up.
  const { id } = await person(event);
  const less = (await change(event, id, { group: 'base', events: ['forms'] })).body;
  assert.deepEqual([less.owedCents, less.after.totalCents, less.after.lines.at(-1)], [-2000, 6000, { label: FEE_LINE, cents: 500 }]);
  assert.deepEqual([less.before.totalCents, labels(less.before).at(-1)], [8000, [FEE_LINE, 500]]);

  // Staff open "Take off": the refund on the button is everything but the $5, and the window says why.
  await allowRefunds();
  await settle();
  const seen = await look(id);
  assert.deepEqual([seen.payment.leftCents, seen.refund, seen.feeStays], [8000, { amountCents: 7500 }, 'The $5 ATA sign-up fee is not refundable.']);
  // The route decides again. A page that asks for all $80 for this sign-up is refused, and nothing moves.
  const all = await send(owner, { amountCents: 8000, registrationId: id, eventId: event.id });
  assert.deepEqual([all.status, all.body.error.code, all.body.error.message], [409, 'fee_stays', 'The $5 ATA sign-up fee is not refundable. Only $75.00 can go back here. Nothing was sent.']);
  assert.equal(await back(), 0);
  const most = await send(owner, { amountCents: 7500, registrationId: id, eventId: event.id });
  assert.equal(most.status < 300, true, JSON.stringify(most.body));
  assert.equal(await back(), 7500, '$75 went back and the $5 is still at the school');
  const after = await look(id);
  assert.deepEqual([after.payment.leftCents, after.refund, after.why], [500, null, 'The $5 ATA sign-up fee is not refundable. Nothing else is left to give back.']);
  assert.equal((await send(owner, { amountCents: 500, registrationId: id, eventId: event.id })).body.error.code, 'fee_stays', 'not from the roster, not even the last $5');
  // Taken off the roster: nothing is open about the money, so nobody is asked to refund the rest.
  const off = await cancel(event, id);
  assert.equal(off.status, 200);
  assert.match(off.body.tournament.text, /^The \$5 ATA sign-up fee is not refundable\.$/);
  assert.deepEqual((await pool.query(`select title, body from billing_staff_tasks where status = 'open'`)).rows, [], 'no note is left open about the $5');

  // The family cancels by themselves: they read that the fee stays, and so does the note for staff.
  await clearMoney();
  await pool.query('delete from event_registrations');
  await pool.query('update events set registered = 0');
  await pool.query('update merchant_accounts set pass_through = false');
  assert.equal((await pay(event, entries, { methodId: card, expectedTotalCents: 8000 })).body.status, 'paid');
  const kept = await ask(parent, 'POST', `/v1/family/event-registrations/${(await mine()).id}/cancel`);
  assert.match(kept.body.message, /The \$5 ATA sign-up fee is not refundable\. The school will be in touch about the money\./);
  assert.doesNotMatch(kept.body.message, /processing fee/i);
  const note = (await tasks())[0];
  assert.match(note.body, /\$80\.00 was paid with Visa ending 1111\. Nothing was refunded\. Decide about the money and tell the family\. The \$5 ATA sign-up fee is not refundable\.$/);
  // Staff give back the $75 in Billing. Their part is done, so the note closes by itself and never says to refund the rest.
  await allowRefunds();
  await settle();
  assert.equal((await send(owner, { amountCents: 7500 })).status < 300, true);
  assert.deepEqual((await pool.query(`select status from billing_staff_tasks where idempotency_key like 'event-cancel:%'`)).rows.map(row => row.status === 'open'), [false]);
  // Known, and said to staff under Fee: a new sign-up after that is priced from the start, so the kept fee is
  // asked a second time. Staff give one of them back by hand. Billing, under Transactions, still can: nothing there stops the $5.
  const again = (await quote(event, { [MEMBER]: { group: 'base', events: ['forms'] } })).body.quote;
  assert.deepEqual([again.totalCents, labels(again.people[0].entry)], [6000, [['Base entry', 5500], [FEE_LINE, 500]]]);
  assert.equal((await send(owner, { amountCents: 500 })).status < 300, true, 'by hand, in Billing');
  assert.equal(await back(), 8000);
});

test('an ATA Regional where staff turned off keeping the fee: all of it goes back, and nobody is told that a part stays', async () => {
  const event = await regional(rules => { rules.fee!.keep = false; });
  await belt(MEMBER, 'red_decided');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const entries = { [MEMBER]: { group: 'base', events: ['forms', 'combat'] } };
  const mine = async () => (await ask(parent, 'GET', '/v1/family/reservations')).body.upcoming.events[0];
  assert.equal((await pay(event, entries, { methodId: card, expectedTotalCents: 8000 })).body.status, 'paid');
  assert.deepEqual([(await mine()).tournament.totalCents, (await mine()).tournament.keepCents, (await mine()).tournament.keepName], [8000, 0, null]);
  const { id } = await person(event);
  await allowRefunds();
  const txn = gateway.transactions.get(String((await pool.query(`select gateway_trans_id from manual_payments where entry_type = 'payment'`)).rows[0].gateway_trans_id));
  if (txn) { txn.status = 'settledSuccessfully'; txn.batchId = 'batch-1'; }
  const seen = (await ask(manager, 'GET', `/v1/events/${event.id}/registrations/${id}/cancel`)).body;
  assert.deepEqual([seen.refund, 'feeStays' in seen], [{ amountCents: 8000 }, false]);
  const off = await ask(parent, 'POST', `/v1/family/event-registrations/${(await mine()).id}/cancel`);
  assert.doesNotMatch(off.body.message, /not refundable/);
  await refund(8000);
  assert.equal(Number((await pool.query(`select -sum(total_cents)::int as cents from manual_payments where entry_type <> 'payment'`)).rows[0].cents), 8000, 'all $80 went back, the $5 with it');
});

test('a promo code never lowers the ATA sign-up fee: in percent, in dollars, and bigger than the events', async () => {
  const event = await regional();
  await belt(MEMBER, 'red_decided');
  await belt(SIBLING, 'yellow');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  await promo('TEN', 10);
  const dollars = (code: string, cents: number) => pool.query(`insert into discount_definitions (code, label, value_kind, value_amount_cents, applies_to, trigger) values ($1, $1, 'fixed', $2, 'any', 'code')`, [code, cents]);
  await dollars('TWENTY', 2000);
  await dollars('BIG', 50000);
  const one = { [MEMBER]: { group: 'base', events: ['forms', 'combat'] } };
  const priced = async (entries: unknown, promoCode: string, ids = [MEMBER]) => (await quote(event, entries, ids, { promoCode })).body.quote;
  const line = (q: any) => q.people.map((p: any) => [p.listCents, p.discountCents, p.totalCents, p.fixedCents]);

  // $75 of events and the $5 fee. 10% is $7.50 off the events. Before this rule it was $8, a part of it off the fee.
  const ten = await priced(one, 'TEN');
  assert.deepEqual([ten.subtotalCents, ten.discountCents, ten.totalCents, ten.promoError, line(ten)], [8000, 750, 7250, null, [[8000, 750, 7250, 500]]]);
  assert.deepEqual(labels(ten.people[0].entry).at(-1), [FEE_LINE, 500], 'the fee line is the whole $5');
  // $20 off: all of it comes off the events.
  const twenty = await priced(one, 'TWENTY');
  assert.deepEqual([twenty.discountCents, twenty.totalCents, line(twenty)], [2000, 6000, [[8000, 2000, 6000, 500]]]);
  // A code worth more than the events: the events are free, and the $5 is still owed.
  const big = await priced(one, 'BIG');
  assert.deepEqual([big.discountCents, big.totalCents, big.promoError, line(big)], [7500, 500, null, [[8000, 7500, 500, 500]]]);
  // Two children: one fee each stays whole. $20 is shared over the events of both, and never over a fee.
  const two = { [MEMBER]: { group: 'base', events: ['forms', 'combat'] }, [SIBLING]: { group: 'base', events: ['forms'] } };
  const both = await priced(two, 'BIG', [MEMBER, SIBLING]);
  assert.deepEqual([both.subtotalCents, both.discountCents, both.totalCents, line(both)], [14000, 13000, 1000, [[8000, 7500, 500, 500], [6000, 5500, 500, 500]]]);
  const share = await priced(two, 'TEN', [MEMBER, SIBLING]);
  assert.deepEqual([share.discountCents, share.totalCents, line(share)], [1300, 12700, [[8000, 750, 7250, 500], [6000, 550, 5450, 500]]]);
  // Without a code nothing about the price or what is saved changes.
  const plain = (await quote(event, one)).body.quote;
  assert.deepEqual([plain.totalCents, plain.discountCents, 'fixedCents' in plain.people[0]], [8000, 0, false]);

  // Paid with the big code: the card is charged the $5. The roster says paid, and what stays on a refund is that $5.
  const paid = await pay(event, one, { methodId: card, promoCode: 'BIG', expectedTotalCents: 500 });
  assert.equal(paid.body.status, 'paid', JSON.stringify(paid.body));
  assert.deepEqual((await lines()).map((row: any) => Number(row.amount_cents)), [500]);
  const riley = await person(event);
  assert.deepEqual([riley.state, riley.paidCents, riley.entry.totalCents, riley.owedCents], ['paid', 500, 8000, 0]);
  // An event comes off: nothing of the $5 can go back. One is added: it costs its price.
  assert.equal((await change(event, riley.id, { group: 'base', events: ['forms'] }, { preview: true })).body.owedCents, 0);
  assert.equal((await change(event, riley.id, { group: 'base', events: ['forms', 'combat', 'creative_forms'] }, { preview: true })).body.owedCents, 2000);

  // Paid with 10% off, then an event comes off: 90% of that event goes back, and the fee is not in the sum.
  await clearMoney();
  await pool.query('delete from event_registrations');
  await pool.query('update events set registered = 0');
  await pool.query('update merchant_accounts set pass_through = false');
  assert.equal((await pay(event, one, { methodId: card, promoCode: 'TEN', expectedTotalCents: 7250 })).body.status, 'paid');
  const again = await person(event);
  assert.deepEqual([again.paidCents, (await change(event, again.id, { group: 'base', events: ['forms'] }, { preview: true })).body.owedCents], [7250, -1800]);
});

test('an ATA Regional: a guest from another school that staff sign up pays the $5 too', async () => {
  const event = await regional();
  const guest = { name: 'Casey Sample', email: 'kim@example.test', rank: 'red', school: 'Sample Martial Arts', birthDate: '2015-06-01' };
  const entry = { group: 'base', events: ['forms'] };
  const seen = (await ask(manager, 'POST', `/v1/events/${event.id}/tournament/quote`, { guest, entry, reason: 'Trains with us this month' })).body;
  assert.deepEqual([seen.person.who, seen.price.totalCents, seen.price.lines.map((line: any) => [line.label, line.cents])], ['visiting', 6000, [['Base entry', 5500], [FEE_LINE, 500]]]);
  const added = await ask(manager, 'POST', `/v1/events/${event.id}/tournament/sign-up`, { guest, entry, reason: 'Trains with us this month' });
  assert.equal(added.status, 201);
  const row = (await pool.query(`select t.who, t.total_cents, t.lines from tournament_entries t join event_registrations r on r.id = t.registration_id where r.event_id = $1`, [event.id])).rows[0];
  assert.deepEqual([row.who, Number(row.total_cents), row.lines.map((line: any) => [line.label, line.cents])], ['visiting', 6000, [['Base entry', 5500], [FEE_LINE, 500]]]);
  // One more event later is the event only. Still one fee.
  const { id } = await person(event);
  const more = (await change(event, id, { group: 'base', events: ['forms', 'combat'] }, { guest })).body;
  assert.deepEqual([more.after.totalCents, labels(more.after).filter(([label]: [string]) => label === FEE_LINE)], [8000, [[FEE_LINE, 500]]]);
});

test('an ATA Regional that already has people: a sign-up that was paid before gets no fee when staff pick its events', async () => {
  await flip(true);
  const event = await addEvent({ name: 'Sample Regional', member_price_cents: 5500, price_cents: 5500 });
  // Riley paid $55 in the old system. Morgan is signed up and has not paid.
  await pool.query(`insert into event_registrations (event_id, member_id, family_id, status, source, payment_status, amount_paid_cents) values ($1, $2, $3, 'registered', 'gymdesk_import', 'paid', 5500)`, [event.id, MEMBER, FAMILY]);
  await pool.query(`insert into event_registrations (event_id, member_id, family_id, status) values ($1, $2, $3, 'registered')`, [event.id, SIBLING, FAMILY]);
  await pool.query('update events set registered = 2 where id = $1', [event.id]);
  await belt(MEMBER, 'blue_decided');
  await belt(SIBLING, 'white');
  assert.equal((await setRules(event, 'regional')).status, 200);
  const [morgan, riley] = (await roster(event)).people;
  assert.deepEqual([morgan.name, morgan.state, riley.name, riley.state], ['Morgan Sample', 'unpaid', 'Riley Sample', 'gymdesk']);
  const pick = async (id: string, events: string[]) => (await ask(manager, 'POST', `/v1/events/${event.id}/tournament/entries/${id}`, { entry: { group: 'base', events }, reason: 'Picked with the parent' })).body;
  const paidBefore = await pick(riley.id, ['forms', 'sparring']);
  assert.deepEqual([paidBefore.owedCents, paidBefore.after.totalCents, labels(paidBefore.after)], [0, 5500, [['Base entry', 5500]]], '$55 was paid before the fee. No $5 shows up, and nothing is owed');
  const notPaid = await pick(morgan.id, ['forms']);
  assert.deepEqual([notPaid.after.totalCents, labels(notPaid.after)], [6000, [['Base entry', 5500], [FEE_LINE, 500]]], 'nothing was paid yet: the price of today, with the fee');
  // An extra event for Riley later is $20, and still no fee.
  const more = await pick(riley.id, ['forms', 'sparring', 'combat']);
  assert.deepEqual([more.owedCents, more.after.totalCents, labels(more.after)], [2000, 7500, [['Base entry', 5500], ['Extra event: Combat Weapons', 2000]]]);
  assert.deepEqual((await roster(event)).people.map((p: any) => [p.name, p.owedCents]), [['Morgan Sample', 0], ['Riley Sample', 2000]], 'and what Morgan owes is taken at the register, as for any sign-up that is not paid');
  assert.deepEqual((await ordinary(event)).attendees.find((row: any) => row.name === 'Morgan Sample').unpaid, { amountCents: 6000 });
});

test('a tournament whose fee changed after people signed up: nobody who signed up before gets a new balance, and new sign-ups follow the rules of today', async () => {
  // An ATA Regional that had no fee when Riley paid. Then it gets the fee, which is what the prepared SQL does.
  const event = await regional(rules => { rules.fee = null; });
  await belt(MEMBER, 'red_decided');
  await belt(SIBLING, 'red_decided');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const base = { group: 'base', events: ['forms', 'sparring'] };
  assert.equal((await pay(event, { [MEMBER]: base }, { methodId: card, expectedTotalCents: 5500 })).body.status, 'paid', 'no fee then');
  assert.equal((await setRules(event, 'regional')).status, 200);
  let riley = await person(event);
  assert.deepEqual([riley.state, riley.owedCents, riley.entry.totalCents], ['paid', 0, 5500], 'the change of the rules alone moves nothing');
  const more = (await change(event, riley.id, { ...base, events: ['forms', 'sparring', 'combat'] })).body;
  assert.deepEqual([more.owedCents, more.after.totalCents, labels(more.after)], [2000, 7500, [['Base entry', 5500], ['Extra event: Combat Weapons', 2000]]], '$20 for the event, and no $5 shows up later');
  assert.equal((await change(event, riley.id, { ...base, events: ['forms', 'sparring', 'combat', 'creative_forms'] })).body.after.totalCents, 9500, 'nor with the next change');
  const sibling = (await quote(event, { [SIBLING]: { group: 'base', events: ['forms'] } }, [SIBLING])).body.quote;
  assert.deepEqual([sibling.subtotalCents, labels(sibling.people[0].entry)], [6000, [['Base entry', 5500], [FEE_LINE, 500]]], 'a sibling who signs up now pays the fee with the first event');

  // An Invitational that had the fee next to extra events when Riley paid, with no extra event and so no fee.
  // Then it is the ready-made Invitational, with no fee at all.
  await clearMoney();
  await pool.query('delete from event_registrations');
  const own = await addEvent({ name: 'Fall Invitational' });
  await setRules(own, 'invitational', { change: feeWithExtras });
  const three = { group: 'traditional', events: ['forms', 'sparring'] };
  assert.equal((await pay(own, { [MEMBER]: three }, { methodId: card, expectedTotalCents: 6000 })).body.status, 'paid');
  assert.equal((await setRules(own, 'invitational')).status, 200);
  riley = await person(own);
  assert.deepEqual([riley.state, riley.owedCents, riley.entry.totalCents], ['paid', 0, 6000]);
  const extra = (await change(own, riley.id, { ...three, events: ['forms', 'sparring', 'combat'] })).body;
  assert.deepEqual([extra.owedCents, extra.after.totalCents, labels(extra.after)], [2000, 8000, [['Traditional', 6000], ['Extra event: Combat Weapons', 2000]]], 'the fee is gone: $20 and nothing more');
  const now = (await quote(own, { [SIBLING]: { group: 'traditional', events: ['forms', 'combat'] } }, [SIBLING])).body.quote;
  assert.deepEqual([now.subtotalCents, labels(now.people[0].entry)], [8000, [['Traditional', 6000], ['Extra event: Combat Weapons', 2000]]]);

  // Somebody who paid the $5 at that Invitational keeps the sign-up they agreed to: no balance, and no credit by itself.
  await clearMoney();
  await pool.query('delete from event_registrations');
  await pool.query('update events set registered = 0');
  await setRules(own, 'invitational', { change: feeWithExtras });
  const withFee = { group: 'traditional', events: ['forms', 'combat'] };
  assert.equal((await pay(own, { [MEMBER]: withFee }, { methodId: card, expectedTotalCents: 8500 })).body.status, 'paid');
  assert.equal((await setRules(own, 'invitational')).status, 200);
  riley = await person(own);
  assert.deepEqual([riley.state, riley.owedCents, riley.paidCents, riley.entry.totalCents], ['paid', 0, 8500, 8500]);
  const same = (await change(own, riley.id, withFee, { preview: true })).body;
  assert.deepEqual([same.owedCents, same.after.totalCents], [0, 8500], 'saved again as it is: nothing is owed and nothing goes back');
});

test('LVLUP runs it: no fee at an Intra-School tournament', async () => {
  await flip(true);
  const event = await addEvent();
  await setRules(event, 'intra_school');
  await belt(MEMBER, 'red_decided');
  const shown = (await quote(event, undefined)).body.tournament.people[0];
  assert.equal(shown.fee, null);
  const seen = (await quote(event, { [MEMBER]: { group: 'intermediate_advanced', events: ['forms', 'weapons', 'sparring'] } })).body.quote;
  assert.deepEqual([seen.subtotalCents, labels(seen.people[0].entry)], [5000, [['Intermediate & Advanced', 5000]]]);
});

test('turned back into an ordinary event, everybody still owes the price they agreed to', async () => {
  await flip(true);
  const event = await addEvent({ member_price_cents: 4500, price_cents: 4500 });
  const free = await addEvent({ name: 'Warrior Within' });
  await belt(MEMBER, 'red_decided');
  for (const one of [event, free]) {
    await setRules(one, 'invitational');
    await ask(manager, 'POST', `/v1/events/${one.id}/tournament/sign-up`, { memberId: MEMBER, entry: { group: 'traditional', events: ['forms', 'combat'] } });
    await setRules(one, 'invitational', { active: false });
  }
  await pool.query(`insert into event_registrations (event_id, member_id, family_id, status) values ($1, $2, $3, 'registered')`, [event.id, SIBLING, FAMILY]);
  assert.deepEqual((await ordinary(event)).attendees.map((row: any) => [row.name, row.unpaid]), [['Morgan Sample', { amountCents: 4500 }], ['Riley Sample', { amountCents: 8000 }]], 'and somebody new pays the price of the event');
  assert.deepEqual((await ordinary(free)).attendees.map((row: any) => row.unpaid).filter(Boolean), [{ amountCents: 8000 }], 'not free');
});

test('a tournament that was moved to a Go Ninja school sells nothing, and can be turned off', async () => {
  await flip(true);
  const event = await addEvent();
  await setRules(event, 'invitational');
  await pool.query(`insert into event_payment_settings (location_id, take_payment_online) values ('goninjaW', true) on conflict (location_id) do update set take_payment_online = true`);
  await pool.query(`update events set location_id = 'goninjaW', brand = 'goninja' where id = $1`, [event.id]);
  assert.equal((await ask('', 'GET', `/v1/public/events/${event.slug}`)).body.event.payment.online, false);
  assert.equal((await visit(event, 'pay-quote', { rank: 'red' })).body.error.code, 'call_school');
  const now = (await ask(owner, 'GET', `/v1/events/${event.id}/tournament`)).body;
  assert.deepEqual([now.event.outside, now.saved.active], [true, true]);
  const put = (active: boolean) => ask(owner, 'PUT', `/v1/events/${event.id}/tournament`, { version: now.saved.version, active, rules: now.saved.rules, partnerEventId: null });
  assert.equal((await put(true)).body.error.code, 'lvlup_only');
  assert.equal((await put(false)).body.saved.active, false);
});

test('the second date of a package has to be another tournament that is still to come', async () => {
  await flip(true);
  const first = await addEvent({ name: 'Fall Invitational' });
  const camp = await addEvent({ name: 'Summer Camp', event_type: 'camp', member_price_cents: 30000 });
  const old = await addEvent({ name: 'Last Invitational', starts_on: inDays(-3) });
  const winter = await addEvent({ name: 'Winter Warrior' });
  await setRules(winter, 'intra_school');
  assert.match((await setRules(first, 'invitational', { partner: camp.id })).body.error.message, /^Summer Camp is not a tournament\./);
  assert.match((await setRules(first, 'invitational', { partner: old.id })).body.error.message, /^Last Invitational has no date that is still to come\./);
  const { partners } = (await ask(manager, 'GET', `/v1/events/${first.id}/tournament`)).body;
  assert.deepEqual(partners.map((row: any) => [row.name, row.preset, row.isSet]), [['Winter Warrior', 'intra_school', true]], 'the page can say why one is not in the list');
});

test('a visitor with a package has the name of the child on both dates, also in Payments and cancellations', async () => {
  const { first, second } = await pair();
  const entry = { group: 'traditional', events: ['forms'], package: true, jerseySize: 'Youth M' };
  assert.equal((await visit(first, 'pay', { ...visitor, entry, key: newKey(), expectedTotalCents: 12360 })).body.status, 'paid');
  for (const event of [first, second]) assert.deepEqual([(await person(event)).name, (await ordinary(event)).attendees[0].name], ['Casey Sample', 'Casey Sample']);
  // An ordinary event still shows who booked.
  const clinic = await addEvent({ event_type: 'clinic', name: 'Sample Clinic' });
  const lead = (await pool.query(`insert into leads (location_id, guardian_name, child_name, source, status) values ('waunakee', 'Pat Sample', 'Kim Sample', 'event', 'new') returning id`)).rows[0].id;
  await pool.query(`insert into event_registrations (event_id, lead_id, status) values ($1, $2, 'registered')`, [clinic.id, lead]);
  assert.equal((await ordinary(clinic)).attendees[0].name, 'Pat Sample');
});

test('the owner\'s rules: a fee goes back, Tiger Leaders, a tournament on the ATA site, and no refund of a package after the first date', async () => {
  const { first, second } = await pair({ change: feeWithExtras });
  const card = await saveCard(FAMILY, 'waunakee', '01');
  // Tiger Leaders is a plan. The belt alone is only a Tiger.
  await belt(SIBLING, 'cobra', 'tigers');
  const keys = async () => (await quote(first, null, [SIBLING])).body.tournament.people[0].groups.map((g: any) => g.key);
  assert.deepEqual(await keys(), ['tigers_beginners']);
  await plan(SIBLING, 'tiger_leaders');
  assert.deepEqual(await keys(), ['tiger_leaders']);
  const leader = { [SIBLING]: { group: 'tiger_leaders', events: ['forms', 'sparring', 'creative_forms', 'xtreme_forms'] } };
  assert.equal((await pay(first, leader, { methodId: card, expectedTotalCents: 5150 }, [SIBLING])).body.status, 'paid');
  assert.deepEqual((await roster(first)).people.map((p: any) => [p.beltName, p.entry.groupName]), [['Tiger Leaders', 'Tiger Leaders']]);
  // A single event for Athlete Development, and the visiting link cannot say "Tiger Leader".
  assert.equal((await ask('', 'POST', `/v1/public/events/${first.slug}/pay-quote`, { rank: 'tiger_leaders' })).body.tournament ?? null, null);

  // The package: before the first date it can be refunded with the fee in it, after it no more.
  await clearMoney();
  await pool.query('delete from event_registrations');
  assert.equal((await pay(first, { [MEMBER]: { ...PACK, events: ['forms', 'combat'] } }, { methodId: card, expectedTotalCents: 16995 })).body.status, 'paid');
  await pool.query(`update events set starts_on = $2 where id = $1`, [first.id, inDays(-20)]);
  await allowRefunds();
  const [row] = (await pool.query(`select payment_ref, gateway_trans_id from manual_payments where entry_type = 'payment' order by recorded_at desc limit 1`)).rows;
  Object.assign(gateway.transactions.get(String(row.gateway_trans_id))!, { status: 'settledSuccessfully', batchId: 'batch-1' });
  const back = () => ask(owner, 'POST', `/v1/billing/payments/${row.payment_ref}/refund`, { confirm: true, amountCents: 16995, reason: 'Cannot come', idempotencyKey: newKey() });
  const sent = gateway.moneySent().length;
  assert.deepEqual([(await back()).body.error.code, gateway.moneySent().length], ['package_held', sent]);
  const res = await ask(parent, 'POST', `/v1/family/event-registrations/${(await person(second)).id}/cancel`);
  assert.equal(res.body.message, 'Canceled. This was one date of your 2-tournament package. A 2-tournament package cannot be refunded after the first tournament.');
  assert.match((await tasks()).at(-1).body, /cannot be refunded after the first tournament\. Tell the family\.$/);
  await pool.query(`update events set starts_on = $2 where id = $1`, [first.id, inDays(20)]);
  assert.equal((await back()).status < 300, true, 'before the first date all of it can go back, with the $5');
});

test('out of our region: nobody signs up or pays here, and the page says where to go', async () => {
  await flip(true);
  const event = await addEvent({ name: 'Sample District' });
  assert.equal((await setRules(event, 'regional', { change: rules => { rules.paidTo = 'ata'; } })).status, 200);
  await belt(MEMBER, 'red_decided');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const listed = (await ask(parent, 'GET', '/v1/family/events')).body.events[0];
  assert.deepEqual([listed.payOnline, listed.memberPriceCents, listed.signupNote, listed.tournament.ataSite], [false, null, 'Register on the ATA site', true]);
  for (const res of [await quote(event, null), await pay(event, { [MEMBER]: { group: 'base', events: ['forms'] } }, { methodId: card, expectedTotalCents: 5665 }),
    await ask(parent, 'POST', '/v1/family/event-registrations', { eventId: event.id, memberIds: [MEMBER] }), await ask(manager, 'POST', `/v1/events/${event.id}/tournament/sign-up`, { memberId: MEMBER, entry: { group: 'base', events: ['forms'] } })]) {
    assert.equal(res.body.error.code, 'ata_site');
  }
  assert.deepEqual([gateway.sent.length, (await roster(event)).people.length], [0, 0]);
  assert.equal((await ask('', 'GET', `/v1/public/events/${event.slug}`)).body.tournament?.ataSite ?? (await ask('', 'GET', `/v1/public/events/${event.slug}`)).body.event?.tournament?.ataSite, true);
});

test('after the first date a sibling on the same payment can be refunded, and never one cent of the package', async () => {
  const { first } = await pair();
  await belt(SIBLING, 'red_decided');
  await pool.query('update merchant_accounts set pass_through = false');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const entries = { [MEMBER]: PACK, [SIBLING]: { group: 'traditional', events: ['forms'] } };
  assert.equal((await pay(first, entries, { methodId: card, expectedTotalCents: 18000 }, [MEMBER, SIBLING])).body.status, 'paid');
  await pool.query(`update events set starts_on = $2 where id = $1`, [first.id, inDays(-1)]);
  await allowRefunds();
  const [row] = (await pool.query(`select payment_ref::text as ref, gateway_trans_id from manual_payments where entry_type = 'payment' order by recorded_at desc limit 1`)).rows;
  Object.assign(gateway.transactions.get(String(row.gateway_trans_id))!, { status: 'settledSuccessfully', batchId: 'batch-1' });
  const back = (amountCents: number, more = {}) => ask(owner, 'POST', `/v1/billing/payments/${row.ref}/refund`, { confirm: true, amountCents, reason: 'Cannot come', idempotencyKey: newKey(), ...more });
  const people = async () => (await ask(owner, 'GET', '/v1/billing/transactions?locationId=waunakee')).body.transactions.find((one: any) => one.paymentRef === row.ref).people;
  assert.equal((await back(18000)).body.error.code, 'package_held');
  assert.equal((await back(1000, { lineNo: 1 })).body.error.code, 'package_held', 'the person with the package');
  assert.equal((await back(2000)).status, 201);
  assert.equal((await back(4000)).status, 201);
  for (const cents of [4000, 2667, 1778, 1]) assert.equal((await back(cents)).body.error.code, 'package_held', String(cents));
  assert.deepEqual((await people()).map((one: any) => [one.name, one.paidCents, one.wentBackCents, one.held]), [['Riley Sample', 12000, 0, true], ['Morgan Sample', 6000, 6000, false]]);
  assert.deepEqual((await pool.query(`select line_no, -sum(total_cents)::int as cents from manual_payments where entry_type <> 'payment' group by line_no`)).rows, [{ line_no: 2, cents: 6000 }]);
});

test('the email of a sign-up says which events it is for', async () => {
  const { first } = await pair();
  gateway.emails.length = 0;
  const entry = { group: 'traditional', events: ['forms', 'sparring', 'combat', 'creative_forms'] };
  const total = (await visit(first, 'pay-quote', { rank: 'red', entry })).body.quote.totalCents;
  assert.equal((await visit(first, 'pay', { ...visitor, entry, key: newKey(), expectedTotalCents: total })).body.status, 'paid');
  assert.match(gateway.emails[0].text, /\nEvents: Traditional Forms, Traditional Sparring, Combat Weapons, Creative Forms\.\n/);
  // Two students: a line for each of them.
  await belt(SIBLING, 'white');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const both = { [MEMBER]: { group: 'traditional', events: ['weapons'] }, [SIBLING]: { group: 'tigers_beginners', events: ['forms'] } };
  const seen = (await quote(first, both, [MEMBER, SIBLING])).body.quote.totalCents;
  gateway.emails.length = 0;
  assert.equal((await pay(first, both, { methodId: card, expectedTotalCents: seen }, [MEMBER, SIBLING])).body.status, 'paid');
  assert.match(gateway.emails[0].text, /Events for Riley: Traditional Weapons\.\nEvents for Morgan: Traditional Forms\./);
});

test('the staff list of events says whether tournament sign-up is open and for whom', async () => {
  const event = await addEvent();
  const plain = await addEvent({ event_type: 'clinic', name: 'Sample Clinic' });
  await flip(true);
  await setRules(event, 'invitational', { change: rules => { rules.visitors = false; } });
  await flip(false);
  const rows = async () => (await ask(manager, 'GET', '/v1/desk/events')).body.events;
  const mine = (await rows()).find((one: any) => one.id === event.id);
  assert.deepEqual([mine.tournamentOn, mine.tournamentOpen, mine.tournamentVisitors, mine.tournamentAta], [true, false, false, false]);
  assert.equal('tournamentOpen' in (await rows()).find((one: any) => one.id === plain.id), false);
  await flip(true);
  assert.equal((await rows()).find((one: any) => one.id === event.id).tournamentOpen, true);
});

test('money that Billing gave back is not counted again when an event is added again', async () => {
  await flip(true);
  const event = await addEvent();
  await setRules(event, 'invitational', { change: feeWithExtras });
  await belt(MEMBER, 'red_decided');
  await pool.query('update merchant_accounts set pass_through = false');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const [three, one] = [{ group: 'traditional', events: ['forms', 'combat'] }, { group: 'traditional', events: ['forms'] }];
  await pay(event, { [MEMBER]: three }, { methodId: card, expectedTotalCents: 8500 });
  const { id } = await person(event);
  const handled = (owedCents: number) => ask(manager, 'POST', `/v1/events/${event.id}/tournament/entries/${id}/handled`, { owedCents });
  assert.equal((await change(event, id, one)).body.owedCents, -2500);
  await refund(2500);
  let now = await person(event);
  assert.deepEqual([now.owedCents, now.paidCents, now.entry.totalCents], [0, 6000, 6000], 'it went back, so nothing is open');
  assert.equal((await handled(-2500)).body.error.code, 'nothing_open');
  assert.equal((await change(event, id, three)).body.owedCents, 2500);
  now = await person(event);
  assert.deepEqual([now.owedCents, now.paidCents, now.entry.totalCents], [2500, 6000, 8500], '$60 is here and it costs $85');
  assert.equal(JSON.stringify(now.changes).includes('leftCents'), false);
  // Collected at the desk, and taken off again: now $25 can go back again.
  assert.equal((await handled(2500)).body.handled, true);
  assert.equal((await person(event)).owedCents, 0);
  assert.equal((await change(event, id, one)).body.owedCents, -2500);
  assert.equal((await person(event)).owedCents, -2500);
  assert.equal((await handled(-2500)).body.handled, true);
  assert.equal((await change(event, id, three)).body.owedCents, 2500);
  assert.equal((await person(event)).owedCents, 2500);
});

test('a part went back and the rest did not: only the rest is still open', async () => {
  await flip(true);
  const event = await addEvent();
  await setRules(event, 'invitational', { change: feeWithExtras });
  await belt(MEMBER, 'red_decided');
  await pool.query('update merchant_accounts set pass_through = false');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  await pay(event, { [MEMBER]: { group: 'traditional', events: ['forms', 'combat'] } }, { methodId: card, expectedTotalCents: 8500 });
  const { id } = await person(event);
  await change(event, id, { group: 'traditional', events: ['forms'] });
  await refund(1000);
  assert.equal((await person(event)).owedCents, -1500);
});

test('after the first date of a package nothing goes back: the change says so, and what stayed here pays for a later one', async () => {
  const { first, second } = await pair();
  await pool.query('update merchant_accounts set pass_through = false');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const more = { group: 'traditional', events: ['forms', 'combat'], package: true, jerseySize: 'Youth L' };
  const seen = (await quote(first, { [MEMBER]: more })).body.quote.totalCents;
  assert.equal((await pay(first, { [MEMBER]: more }, { methodId: card, expectedTotalCents: seen })).body.status, 'paid');
  await pool.query(`update events set starts_on = $2 where id = $1`, [first.id, inDays(-1)]);
  const { id } = await person(second);
  const { package: _, ...less } = { ...more, events: ['forms'] };
  const look = (await change(second, id, less, { preview: true })).body;
  assert.deepEqual([look.owedCents, look.noRefund], [0, 'A 2-tournament package cannot be refunded after the first tournament.'], JSON.stringify(look));
  assert.equal((await change(second, id, less)).body.owedCents, 0);
  assert.equal((await person(second)).owedCents, 0);
  // The same event again was paid all the time. One more is not.
  assert.equal((await change(second, id, more)).body.owedCents, 0);
  assert.equal((await change(second, id, { ...more, events: ['forms', 'combat', 'xtreme_forms'] })).body.owedCents, 4000);
  assert.equal((await change(second, id, more)).body.owedCents, -4000, 'what nobody collected yet can still go');
  assert.equal((await person(second)).owedCents, 0);
});

test('a tournament for every school: what a family paid is shown to whoever has the money of that school', async () => {
  await flip(true);
  const event = await addEvent({ location_id: null, all_schools: true });
  const rules = await setRules(event, 'invitational', { who: owner, change: one => { one.visitorSchool = 'waunakee'; } });
  assert.equal(rules.status, 200, JSON.stringify(rules.body));
  await belt(MEMBER, 'red_decided');
  await pool.query('update merchant_accounts set pass_through = false');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  assert.equal((await pay(event, { [MEMBER]: { group: 'traditional', events: ['forms'] } }, { methodId: card, expectedTotalCents: 6000 })).body.status, 'paid');
  const see = async (moneySchools: string[]) => (await ask(login({ email: 'lead@example.test', platformRole: 'school_lead', locationIds: ['waunakee', 'verona'], moneySchools }), 'GET', `/v1/events/${event.id}/tournament/roster`)).body.people[0];
  const [out, into] = [await see(['verona']), await see(['waunakee'])];
  assert.deepEqual([out.paidCents, out.owedCents, into.paidCents, into.owedCents], [null, null, 6000, 0]);
});
