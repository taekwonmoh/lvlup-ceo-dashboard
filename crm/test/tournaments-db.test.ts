/**
 * Tournament sign-up end to end: the CRM's own facts decide the price, one card charge, both dates of a
 * package, staff changes with a difference, and nothing at all while it is off. A pretend Authorize.net.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { presetRules, type Preset, type TournamentRules } from '../src/tournament-rules.ts';
import {
  call, clearMoney, closeDesk, coach, desk, FAMILY, gateway, login, manager, MEMBER, openDesk, owner, parent, pool, saveCard, TODAY, VERONA_MEMBER,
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

before(async () => {
  await openDesk('crm_tournaments');
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status, birth_date) values ($1, $2, 'waunakee', 'Morgan', 'Sample', 'active', '2014-03-02'), ($3, $2, 'goninjaW', 'Taylor', 'Sample', 'active', null)`, [SIBLING, FAMILY, NINJA]);
  await pool.query(`update merchant_accounts set client_key = 'public-client-key', api_login_id = 'login-' || replace(location_id, '_', '-')`);
});
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  for (const table of ['tournament_settings', 'event_registrations', 'event_orders', 'event_price_tiers', 'events', 'leads', 'payment_profile_links', 'payment_profiles', 'public_rate_events',
    'event_payment_settings', 'member_categories', 'member_belt_status']) await pool.query(`delete from ${table}`);
  await pool.query(`update merchant_accounts set pass_through = true, card_fee_bps = 300, card_fee_fixed_cents = 0, ach_fee_bps = 100, ach_fee_cents = 0`);
  await pool.query(`insert into event_payment_settings (location_id, take_payment_online) values ('waunakee', true)`);
});

test('the migration runs twice, everything starts off, and nobody outside can read it', async () => {
  const sql = readFileSync(new URL('../migrations/229_tournaments.sql', import.meta.url), 'utf8');
  await pool.query(sql);
  await pool.query(sql);
  assert.equal((await ask(manager, 'GET', '/v1/tournaments')).body.on, false);
  const tables = (await pool.query(`select relname, relrowsecurity from pg_class where relname like 'tournament%' and relkind = 'r'`)).rows;
  assert.deepEqual([tables.length, tables.every(row => row.relrowsecurity)], [4, true]);
  assert.ok(EXTRA_MEMBERS.length);
});

test('off: rules can be saved but not turned on, only an owner turns it on, and an ordinary event is as it was', async () => {
  const event = await addEvent({ member_price_cents: 5000, price_cents: 5000 });
  const card = await saveCard(FAMILY, 'waunakee', '01');
  assert.equal((await setRules(event, 'intra_school', { active: false })).status, 200);
  assert.equal((await setRules(event, 'intra_school')).body.error.code, 'switched_off');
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
    ['Riley Sample', 8500, [['Traditional', 6000], ['Extra event: Combat Weapons', 2000], ['Processing fee (not refundable)', 500]]], ['Morgan Sample', 4000, [['Tigers & Beginners', 4000]]]]);
  assert.deepEqual([seen.quote.subtotalCents, seen.quote.feeCents, seen.quote.totalCents, seen.bankQuote.totalCents], [12500, 375, 12875, 12625]);
  assert.ok(!JSON.stringify(seen).includes('"rules"'), 'the saved rules never go to a page');

  const key = newKey();
  const press = () => pay(event, entries, { methodId: card, expectedTotalCents: 12875, key }, both);
  const answers = await Promise.all([press(), press(), press()]);
  assert.ok(answers.some(res => res.body.status === 'paid'), JSON.stringify(answers));
  assert.deepEqual([gateway.moneySent().length, gateway.moneySent()[0].amount, await seats(event.id)], [1, '128.75', 2]);
  assert.deepEqual(await lines(), [
    { description: 'Winter Warrior, Riley Sample', amount_cents: 8500, fee_cents: 255 }, { description: 'Winter Warrior, Morgan Sample', amount_cents: 4000, fee_cents: 120 }]);
  const receipt = (await press()).body.receipt;
  assert.deepEqual(receipt.people.map((p: any) => p.entry.eventNames), [['Traditional Forms', 'Traditional Sparring', 'Combat Weapons'], ['Traditional Forms']]);
  const seenBy = await roster(event);
  assert.deepEqual(seenBy.people.map((p: any) => [p.name, p.entry.groupName, p.beltName, p.age, p.state, p.entry.totalCents]), [
    ['Morgan Sample', 'Tigers & Beginners', 'Yellow', p14(event), 'paid', 4000], ['Riley Sample', 'Traditional', 'Camo', null, 'paid', 8500]]);
  const by = Object.fromEntries(seenBy.counts.byEvent.map((row: any) => [row.key, row.people]));
  assert.deepEqual([by.forms, by.sparring, by.combat, by.weapons, seenBy.counts.people, seenBy.counts.noEvents], [2, 1, 1, 0, 2, 0]);
  assert.deepEqual(seenBy.counts.byGroup.map((row: any) => row.people), [1, 1]);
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
  assert.equal((await lie({ group: 'adp', events: ['forms'] }, 6180)).body.status, 'paid');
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
  assert.deepEqual([person.suggested, person.unsure, person.groups.length], [null, true, 2]);
  assert.equal((await pay(event, { [MEMBER]: { group: 'tigers_beginners', events: ['forms'] } }, { methodId: card, expectedTotalCents: 3090 })).body.status, 'paid');
  assert.equal((await roster(event)).counts.checkGroup, 1);
  await belt(SIBLING, 'cobra', 'tigers');
  assert.equal((await quote(event, null, [SIBLING])).body.tournament.people[0].suggested, 'tigers_beginners');
});

async function pair(capacity: { first?: number; second?: number } = {}) {
  await flip(true);
  const second = await addEvent({ name: 'Spring Invitational', starts_on: inDays(150), capacity: capacity.second ?? 50 });
  const first = await addEvent({ name: 'Fall Invitational', capacity: capacity.first ?? 50 });
  await setRules(second, 'invitational');
  assert.equal((await setRules(first, 'invitational', { partner: second.id })).status, 200);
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
  assert.deepEqual([seen.totalCents, seen.secondDate.name], [16500 + 495, 'Spring Invitational']);
  const res = await pay(first, sized, { methodId: card, expectedTotalCents: 16995 });
  assert.deepEqual([res.body.status, res.body.receipt.secondDate.name, gateway.moneySent().length, await seats(first.id), await seats(second.id)], ['paid', 'Spring Invitational', 1, 1, 1]);
  assert.equal((await lines()).length, 1);
  const [here, there] = [await roster(first), await roster(second)];
  assert.deepEqual([here.people[0].state, here.people[0].entry.totalCents, here.counts.jerseys], ['paid', 16500, [{ size: 'Youth L', people: 1 }]]);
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
  assert.match(tasks[1], /\$169\.95 was paid.*Spring Invitational, is canceled too.*The \$5 processing fee is not refundable\./);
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
  assert.deepEqual([shown.quote, shown.tournament.suggested, shown.tournament.extraCents, shown.tournament.fee.cents], [null, 'traditional', 2000, 500]);
  const entry = { group: 'traditional', events: ['forms', 'creative_forms', 'creative_weapons'], who: 'adp' };
  assert.equal((await visit(first, 'pay-quote', { rank: 'red', entry })).body.quote.subtotalCents, 10500, 'never the Athlete Development price');
  assert.equal((await visit(first, 'pay-quote', { rank: 'red', entry: { group: 'tigers_beginners', events: ['forms'] } })).body.error.code, 'wrong_group');
  const send = (over: Record<string, unknown>) => visit(first, 'pay', { ...visitor, entry, key: newKey(), expectedTotalCents: 10815, ...over });
  for (const [over, code] of [[{ birthDate: '' }, 'bad_birth_date'], [{ birthDate: '2015-02-30' }, 'bad_birth_date'], [{ school: '' }, 'bad_name'], [{ rank: 'gold' }, 'pick_rank'], [{ entry: null }, 'pick_events'], [{ expectedTotalCents: 9270 }, 'total_changed']] as const) {
    assert.equal((await send(over)).body.error.code, code, JSON.stringify(over));
  }
  assert.equal(gateway.moneySent().length, 0);
  assert.equal((await send({ entry: { ...entry, package: true, jerseySize: 'Youth M' }, expectedTotalCents: Math.round(20500 * 1.03) })).body.status, 'paid');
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
  assert.equal((await setRules(event, 'regional')).body.error.code, 'paid_to', 'not before staff say who gets the money');
  assert.equal((await setRules(event, 'regional', { change: rules => { rules.paidTo = 'host'; } })).status, 200);
  await belt(MEMBER, 'white');
  const entries = { [MEMBER]: { group: 'base', events: ['forms', 'sparring', 'weapons', 'combat', 'creative_forms', 'creative_weapons', 'xtreme_forms', 'xtreme_weapons'] } };
  const seen = (await quote(event, entries)).body;
  assert.deepEqual([seen.quote.totalCents, seen.quote.people[0].entry.totalCents, seen.tournament.people[0].payHost], [0, 17500, true]);
  assert.equal((await pay(event, entries, { expectedTotalCents: 0 })).body.status, 'paid');
  const person = (await roster(event)).people[0];
  assert.deepEqual([person.state, person.entry.totalCents, gateway.sent.length], ['host', 17500, 0]);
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
  await setRules(event, 'intra_school', { change: rules => { rules.groups[1].oneCents = 7500; rules.groups[1].name = 'Color Belts'; } });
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
  assert.deepEqual([seen.person.suggested, seen.price.totalCents, seen.person.groups.length], ['traditional', 6000, 2]);
  assert.equal((await ask(desk, 'POST', `${path}/sign-up`, { memberId: MEMBER, entry: { group: 'tigers_beginners', events: ['forms'] } })).body.error.code, 'reason_required', 'another group needs a reason');
  assert.equal((await ask(desk, 'POST', `${path}/sign-up`, { memberId: MEMBER, plan: 'adp', entry: { group: 'traditional', events: ['forms'] } })).body.error.code, 'reason_required', 'another plan too');
  const added = await ask(desk, 'POST', `${path}/sign-up`, { memberId: MEMBER, entry: { group: 'traditional', events: ['forms', 'combat'] } });
  assert.deepEqual([added.status, added.body.entry.totalCents, added.body.charged, gateway.sent.length], [201, 8500, false, 0]);
  assert.equal((await ask(desk, 'POST', `${path}/sign-up`, { memberId: MEMBER, entry: { group: 'traditional', events: ['forms'] } })).body.error.code, 'already_registered');
  const id = added.body.registrationId;
  const other = await addEvent({ event_type: 'clinic', name: 'Sample Clinic' });
  assert.equal((await ask(manager, 'POST', `/v1/events/registrations/${id}/move`, { eventId: other.id, targetEventId: other.id })).body.error.code, 'tournament_move');
  assert.deepEqual((await ask(manager, 'GET', `/v1/events/registrations/${id}/targets`)).body.targets, []);
  assert.deepEqual((await ask(manager, 'GET', `/v1/events/${event.id}/roster`)).body.attendees[0].unpaid, { amountCents: 8500 });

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
  assert.deepEqual([look.saved, look.owedCents, look.before.totalCents, look.after.totalCents, look.paid], [false, 4500, 6000, 10500, true]);
  assert.equal((await roster(event)).people[0].entry.totalCents, 6000, 'looking changes nothing');
  assert.equal((await edit({ entry: more, reason: 'Two more events' })).body.owedCents, 4500);
  let person = (await roster(event)).people[0];
  assert.deepEqual([person.owedCents, person.changes.length, person.changes[0].reason, person.entry.eventNames.length], [4500, 2, 'Two more events', 3]);
  // Back down again: what is open adds up.
  await edit({ entry: { group: 'traditional', events: ['forms'] }, reason: 'Changed their mind' });
  assert.equal((await roster(event)).people[0].owedCents, 0);
  assert.equal((await edit({ entry: { group: 'tigers_beginners', events: ['forms'] }, reason: 'New belt was a mistake' })).body.owedCents, -2000, 'to give back');
  assert.equal((await ask(manager, 'POST', `${path}/entries/${id}/handled`)).body.handled, true);
  person = (await roster(event)).people[0];
  assert.deepEqual([person.owedCents, person.entry.checkGroup, person.entry.groupName], [0, true, 'Tigers & Beginners']);
  assert.equal((await ask(manager, 'POST', `${path}/entries/${id}/handled`)).body.error.code, 'nothing_open');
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
  assert.deepEqual([changed.bothDates, changed.after.totalCents], [true, 12000 + 4000 + 500]);
  for (const event of [first, second]) assert.deepEqual((await roster(event)).people[0].entry.eventNames, ['Traditional Forms', 'Combat Weapons']);
  assert.deepEqual([(await roster(first)).people[0].entry.totalCents, (await roster(second)).people[0].entry.totalCents], [16500, 0]);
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
  assert.deepEqual([copy.length, copy[0].name, copy[0].rules.groups.length], [1, 'Winter Warrior', 3], "last time's rules can be copied");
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
