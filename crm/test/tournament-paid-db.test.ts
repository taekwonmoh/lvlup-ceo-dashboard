/**
 * Students who paid for a 2-tournament package before the CRM: the owner's list, the family's events at $0,
 * an extra event that is not covered, and the message "Choose your events". A pretend Authorize.net and a
 * pretend mail service. Invented people.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { presetRules, type TournamentRules } from '../src/tournament-rules.ts';
import { eventDates, noticeWords } from '../src/tournament-notice.ts';
import { readList } from '../src/tournament-paid.ts';
import { allowRefunds, call, clearMoney, closeDesk, coach, desk, FAMILY, gateway, login, manager, MEMBER, openDesk, owner, parent, pool, saveCard, TODAY, VERONA_FAMILY, VERONA_MEMBER } from './money-desk.ts';

const FLAGS = { EVENT_REGISTRATION_ENABLED: '1', EVENT_PUBLIC_BOOKING_ENABLED: '1', CARD_ON_FILE_ENABLED: '1', EVENTS_WRITE_ENABLED: '1' };
const SIBLING = '00000000-0000-4000-8000-0000000000c3';
const TWIN = '00000000-0000-4000-8000-0000000000c6';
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
const newKey = () => `paid-list-press-${String(++n).padStart(6, '0')}`;
const flag = (key: string, on: boolean) => pool.query('update crm_feature_flags set enabled = $2 where key = $1', [key, on]);
const belt = (memberId: string, key: string) => pool.query(
  `insert into member_belt_status (member_id, belt_system, verified_rank_key) values ($1, 'taekwondo', $2) on conflict (member_id) do update set verified_rank_key = excluded.verified_rank_key`, [memberId, key]);
const plan = (memberId: string, category: string) => pool.query(
  `insert into member_categories (member_id, category, location_id, picked_by) values ($1, $2, 'waunakee', 'test') on conflict (member_id) do update set category = excluded.category`, [memberId, category]);
let event = '';
const path = (rest: string) => `/v1/events/${event}/tournament/${rest}`;
const post = (rest: string, body: unknown = {}, who = owner, env = {}) => ask(who, 'POST', path(rest), body, env);
const roster = async () => (await ask(owner, 'GET', path('roster'))).body;
const person = async (name: string) => (await roster()).people.find((one: any) => one.name === name);
const quote = (entries: unknown, memberIds = [MEMBER]) => ask(parent, 'POST', '/v1/family/event-checkout/quote', { eventId: event, memberIds, entries });
const pay = (entries: unknown, more: Record<string, unknown> = {}, memberIds = [MEMBER]) => ask(parent, 'POST', '/v1/family/event-checkout/pay', { eventId: event, memberIds, key: newKey(), entries, ...more });
const count = async (table: string) => Number((await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n);
const seats = async () => Number((await pool.query('select registered from events where id = $1', [event])).rows[0].registered);
const HEAD = 'Student,School,Amount paid,Paid as,Extra events,Note';
const RILEY = 'Riley Sample,Waunakee,$120.00,Traditional,0,Package bought in November';
const list = (...rows: string[]) => [HEAD, ...rows].join('\n');

async function tournament(over: Record<string, unknown> = {}, change?: (rules: TournamentRules) => void) {
  const row: Record<string, unknown> = {
    slug: `spring-open-${++n}`, name: 'LVLUP Invitational', brand: 'lvlup', location_id: null, all_schools: true, event_type: 'tournament', starts_on: inDays(60), ends_on: inDays(61),
    capacity: 50, registered: 0, published: true, ...over,
  };
  const keys = Object.keys(row);
  event = (await pool.query(`insert into events (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')}) returning id::text as id`, Object.values(row))).rows[0].id;
  const rules = presetRules('invitational');
  rules.visitorSchool = 'waunakee';
  // These students bought their package while the Invitational had a fee next to extra events. The Invitational has
  // no fee now, so these tournaments have that older fee as staff would set it by hand. It is the only kind of
  // fee that somebody who already paid can still owe.
  rules.fee = { name: 'Processing fee', cents: 500, who: ['member', 'visiting'], when: 'extras', per: 'sign_up', keep: false };
  change?.(rules);
  const saved = await ask(owner, 'PUT', `/v1/events/${event}/tournament`, { version: 0, active: true, rules });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
}
const addRiley = (extras = 0) => post('paid/student', { memberId: MEMBER, amount: '120', paidAs: 'traditional', extras, note: '' });

before(async () => {
  await openDesk('crm_tournament_paid');
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status, birth_date) values
    ($1, $2, 'waunakee', 'Morgan', 'Sample', 'active', '2014-03-02'), ($3, $4, 'verona', 'Riley', 'Sample', 'active', '2013-03-02')`, [SIBLING, FAMILY, TWIN, VERONA_FAMILY]);
  await pool.query(`update members set email = 'verona-family@example.test' where id = $1`, [VERONA_MEMBER]);
  await pool.query(`update merchant_accounts set client_key = 'public-client-key', api_login_id = 'login-' || replace(location_id, '_', '-')`);
});
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  gateway.emails.length = 0;
  for (const table of ['tournament_notices', 'messages', 'message_threads', 'tournament_settings', 'event_registrations', 'event_orders', 'events', 'payment_profile_links', 'payment_profiles', 'event_payment_settings', 'member_categories', 'member_belt_status', 'message_suppressions', 'public_rate_events']) await pool.query(`delete from ${table}`);
  await pool.query(`update merchant_accounts set pass_through = false`);
  await pool.query(`insert into event_payment_settings (location_id, take_payment_online) values ('waunakee', true)`);
  await flag('tournament_paid_list', true);
  await flag('tournament_notice', true);
  await belt(MEMBER, 'camo_decided');
  await belt(SIBLING, 'yellow');
  await tournament();
});

test('both switches start off, and the switch names of every other file stay', async () => {
  const sql = readFileSync(new URL('../migrations/267_tournaments.sql', import.meta.url), 'utf8');
  const names = async () => String((await pool.query(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'crm_feature_flags_key_check'`)).rows[0].def);
  // The names, whatever order the check lists them in. Running the file again writes the same names in another order.
  const keysOf = (def: string) => [...def.matchAll(/'([a-z0-9_]+)'::text/g)].map(row => row[1]).sort();
  const before = await names();
  await pool.query(sql);
  assert.deepEqual(keysOf(await names()), keysOf(before));
  assert.ok(keysOf(before).length >= 50);
  for (const key of ['tournament_paid_list', 'tournament_notice', 'participant_email', 'newsletter_studio', 'first_class_followups', 'waiver_easy_sign']) assert.match(before, new RegExp(`'${key}'`));
  assert.match(sql, /'tournament_paid_list', false/);
  assert.match(sql, /'tournament_notice', false/);
});

test('off: nobody is put on a list, families see nothing, and the roster page has nothing new', async () => {
  assert.equal((await addRiley()).status, 200);
  await flag('tournament_paid_list', false);
  await flag('tournament_notice', false);
  assert.equal((await post('paid/check', { list: list(RILEY) })).body.error.code, 'switched_off');
  assert.equal((await post('paid/save', { list: list(RILEY), adding: 1 })).body.error.code, 'switched_off');
  assert.equal((await addRiley()).body.error.code, 'switched_off');
  assert.equal((await roster()).paidList, null);
  const row = (await ask(parent, 'GET', '/v1/family/events')).body.events[0];
  assert.equal(row.tournament.prepaid, undefined);
  assert.ok((await quote({ [MEMBER]: { events: ['forms'] } })).body.error, 'sign-up is not open, and they are like everybody else');
  const send = await post('notice/send', { sendId: randomUUID(), token: 'x', confirm: true });
  assert.match(send.body.error.message, /switched off.*Nothing was sent/);
  assert.equal(gateway.emails.length, 0);
});

test('only an owner uses the list, and a list with a wrong first line or a card number is refused', async () => {
  for (const who of [manager, desk, coach]) {
    assert.equal((await post('paid/check', { list: list(RILEY) }, who)).body.error.code, 'forbidden');
    assert.equal((await post('paid/student', { memberId: MEMBER, amount: '120', paidAs: 'traditional', extras: 0 }, who)).body.error.code, 'forbidden');
  }
  assert.equal((await post('paid/check', { list: 'Riley Sample,120' })).body.error.code, 'bad_columns');
  assert.equal((await post('paid/check', { list: '' })).body.error.code, 'empty_list');
  assert.equal((await post('paid/check', { list: list('Riley Sample,Waunakee,120,Traditional,0,' + ['4111', '1111', '1111', '1111'].join(' ')) })).body.error.code, 'card_not_allowed');
  assert.deepEqual(readList('Name\tAmount\tGroup\tExtras\nRiley Sample\t80\tTraditional\t1'), [{ row: 2, name: 'Riley Sample', school: '', amount: '80', paidAs: 'Traditional', extras: '1', note: '' }]);
  assert.equal(readList(list('"Sample, Riley",Verona,"1,20",Traditional,0,"said ""yes"""'))[0].note, 'said "yes"');
});

test('the list: every line says what it would do, only the matched ones are added, and running it twice changes nothing', async () => {
  const text = list(
    RILEY, 'morgan  sample,,80,Tigers & Beginners,0,', 'Riley Sample,,120,Traditional,0,', 'Nobody Here,Waunakee,120,Traditional,0,',
    'Riley Sample,DeForest,120,Traditional,0,', 'Morgan Sample,Waunakee,80,Tigers & Beginners,0,', 'Riley Sample,Verona,free,Traditional,0,', 'Riley Sample,Mars,120,Traditional,0,');
  const seen = (await post('paid/check', { list: text })).body;
  assert.deepEqual(seen.rows.map((row: any) => [row.row, row.state]), [[2, 'add'], [3, 'add'], [4, 'more_than_one'], [5, 'no_match'], [6, 'no_match'], [7, 'twice'], [8, 'fix'], [9, 'fix']]);
  assert.deepEqual([seen.adding, seen.saved, seen.rows[0].student, seen.rows[0].school, seen.rows[0].amountPaidCents], [2, false, 'Riley Sample', 'Waunakee', 12000]);
  assert.match(seen.rows[4].message, /Not at DeForest/);
  assert.deepEqual([await count('event_registrations'), await count('tournament_prepaid')], [0, 0], 'looking writes nothing');

  assert.equal((await post('paid/save', { list: text, adding: 3 })).body.error.code, 'list_changed');
  assert.equal(await count('tournament_prepaid'), 0);
  const [one, two] = await Promise.all([post('paid/save', { list: text, adding: 2 }), post('paid/save', { list: text, adding: 2 })]);
  assert.deepEqual([one.status, two.status].sort(), [200, 409], 'a double press saves once');
  assert.deepEqual([await count('event_registrations'), await seats(), await count('event_orders'), await count('manual_payments')], [2, 2, 0, 0], 'on the roster, with no order and no payment');

  const again = (await post('paid/check', { list: text })).body;
  assert.deepEqual([again.adding, again.rows[0].state, again.rows[1].state], [0, 'on_list', 'on_list']);
  assert.equal((await post('paid/save', { list: text, adding: 0 })).body.added, 0);
  const other = (await post('paid/check', { list: list('Riley Sample,Waunakee,135,Traditional,1,') })).body;
  assert.deepEqual([other.adding, other.rows[0].state], [0, 'other_numbers']);
  assert.deepEqual([await count('event_registrations'), await seats()], [2, 2]);

  const seenRoster = await roster();
  assert.deepEqual(seenRoster.counts.alreadyPaid, { people: 2, chosen: 0, notChosen: 2 });
  assert.deepEqual([seenRoster.people[0].state, seenRoster.people[0].prepaid.covers, seenRoster.people[1].prepaid.amountPaidCents, seenRoster.people[1].prepaid.note], ['prepaid', 'Tigers & Beginners', 12000, 'Package bought in November']);
  const ordinary = (await ask(manager, 'GET', `/v1/events/${event}/roster`)).body;
  assert.deepEqual(ordinary.attendees.map((row: any) => row.unpaid), [null, null], 'nobody asks them for money');
});

test('an old sign-up keeps what it is, somebody who paid here is not added, and a full event does not stop the list', async () => {
  await pool.query('update events set capacity = 1, registered = 1 where id = $1', [event]);
  await pool.query(`insert into event_registrations (event_id, member_id, family_id, status, source, gymdesk_ref, amount_paid_cents, payment_status) values ($1, $2, $3, 'registered', 'gymdesk_import', repeat('a', 64), 12000, 'paid')`, [event, MEMBER, FAMILY]);
  assert.match((await post('paid/check', { list: list(RILEY) })).body.rows[0].message, /On the roster already/);
  assert.equal((await post('paid/save', { list: list(RILEY, 'Morgan Sample,,80,Tigers & Beginners,0,'), adding: 2 })).status, 200);
  const rows = (await pool.query('select source, amount_paid_cents, payment_status from event_registrations where event_id = $1 order by source nulls last', [event])).rows;
  assert.deepEqual(rows, [{ source: 'gymdesk_import', amount_paid_cents: 12000, payment_status: 'paid' }, { source: null, amount_paid_cents: 0, payment_status: 'free' }]);
  assert.equal(await seats(), 2);

  await tournament();
  await flip(true);
  const card = await saveCard(FAMILY, 'waunakee', '01');
  assert.equal((await pay({ [MEMBER]: { group: 'traditional', events: ['forms'] } }, { methodId: card, expectedTotalCents: 6000 })).body.status, 'paid');
  assert.equal((await post('paid/check', { list: list(RILEY) })).body.rows[0].state, 'paid_here');
  assert.equal((await addRiley()).body.error.code, 'paid_here');
});
const flip = (on: boolean) => ask(owner, 'POST', '/v1/tournaments/switch', { on });

test('the family: already paid, picks what is covered for $0, changes it until the day staff set, and nothing is charged', async () => {
  await addRiley();
  await post('choose-by', { day: inDays(20) });
  const listed = (await ask(parent, 'GET', '/v1/family/events')).body.events[0];
  assert.deepEqual([listed.tournament.open, listed.tournament.prepaid], [false, [{ memberId: MEMBER, name: 'Riley Sample', chosen: false, eventNames: [], chooseBy: inDays(20), open: true }]], 'also before sign-up opens for everybody');

  const blank = (await quote({})).body;
  const mine = blank.tournament.people[0];
  assert.deepEqual([blank.quote, blank.already, mine.groups.map((group: any) => group.key), mine.package, mine.prepaid.chosen, mine.prepaid.covers], [null, [], ['traditional'], null, false, 0]);
  const entries = { [MEMBER]: { group: 'traditional', events: ['forms', 'weapons'] } };
  const seen = (await quote(entries)).body;
  assert.deepEqual([seen.quote.totalCents, seen.quote.people[0].entry.lines], [0, [{ label: 'Traditional, already paid with your package', cents: 0 }]]);
  assert.equal((await pay(entries, { expectedTotalCents: 500 })).body.error.code, 'total_changed');
  const saved = (await pay(entries, { expectedTotalCents: 0 })).body;
  assert.deepEqual([saved.status, saved.charged, saved.receipt.totalCents], ['saved', false, 0]);
  assert.deepEqual([gateway.moneySent().length, await count('event_orders'), await count('manual_payments'), await seats(), await count('event_registrations')], [0, 0, 0, 1, 1]);
  const row = await person('Riley Sample');
  assert.deepEqual([row.state, row.prepaid.chosen, row.entry.eventNames, row.changes.length], ['prepaid', true, ['Traditional Forms', 'Traditional Weapons'], 0]);

  assert.equal((await pay({ [MEMBER]: { events: ['sparring'] } }, { expectedTotalCents: 0 })).body.status, 'saved', 'one event only is still $0');
  assert.deepEqual([(await person('Riley Sample')).entry.eventNames, (await person('Riley Sample')).changes.length], [['Traditional Sparring'], 1]);
  assert.equal((await roster()).counts.byEvent.find((one: any) => one.key === 'sparring').people, 1);

  await post('choose-by', { day: inDays(-1) });
  assert.equal((await pay(entries, { expectedTotalCents: 0 })).body.error.code, 'picks_closed');
  assert.equal((await quote({})).body.tournament.people[0].prepaid.open, false);
  assert.equal((await ask(manager, 'POST', path(`entries/${row.id}`), { entry: { events: ['forms'] }, reason: 'Parent asked' })).body.saved, true, 'staff still can');
});

test('an extra event that is not covered: the price first, one charge for only that, no second seat, and what is covered later', async () => {
  await addRiley();
  await belt(MEMBER, 'camo_decided');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const entries = { [MEMBER]: { events: ['forms', 'creative_forms'] } };
  const first = await quote(entries);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const seen = first.body.quote;
  assert.deepEqual([seen.totalCents, seen.people[0].entry.lines], [2500, [
    { label: 'Traditional, already paid with your package', cents: 0 }, { label: 'Extra event: Creative Forms', cents: 2000 }, { label: 'Processing fee', cents: 500 }]]);
  gateway.answer = 'decline';
  assert.notEqual((await pay(entries, { methodId: card, expectedTotalCents: 2500 })).body.status, 'paid');
  assert.deepEqual([await seats(), (await person('Riley Sample')).prepaid.chosen], [1, false], 'a card that fails changes nothing');
  gateway.answer = 'approve';
  const done = await pay(entries, { methodId: card, expectedTotalCents: 2500 });
  assert.equal(done.body.status, 'paid', JSON.stringify(done.body));
  assert.deepEqual([gateway.moneySent().at(-1).amount, await seats(), await count('event_registrations')], ['25.00', 1, 1]);
  const row = await person('Riley Sample');
  assert.deepEqual([row.state, row.prepaid.boughtExtras, row.prepaid.boughtCents, row.prepaid.notPaidCents, row.entry.eventNames], ['prepaid', 1, 2500, 0, ['Traditional Forms', 'Creative Forms']]);
  assert.equal((await pool.query('select amount_paid_cents, order_id from event_registrations')).rows[0].order_id, null, 'the spot is still the one of the package');

  assert.equal((await quote({ [MEMBER]: { events: ['forms', 'xtreme_forms'] } })).body.quote.totalCents, 0, 'another extra event instead of that one');
  assert.equal((await quote({ [MEMBER]: { events: ['forms', 'creative_forms', 'xtreme_forms'] } })).body.quote.totalCents, 2000, 'the fee is asked once');
  await plan(MEMBER, 'adp');
  assert.equal((await quote({ [MEMBER]: { events: ['forms', 'creative_forms', 'xtreme_forms'] } })).body.quote.totalCents, 1500, 'Athlete Development pays less for it');
  await pool.query('delete from member_categories');
  assert.equal((await ask(manager, 'POST', path(`entries/${row.id}`), { entry: { events: ['creative_forms', 'xtreme_forms'] }, reason: 'Parent asked' })).body.error.code, 'not_covered');
  assert.equal((await post(`paid/${MEMBER}/off`)).body.error.code, 'paid_here');

  // The extra payment goes back: the event they picked is not paid any more, and the roster says so.
  await allowRefunds();
  const [paid] = (await pool.query(`select payment_ref, gateway_trans_id from manual_payments where entry_type = 'payment' order by recorded_at desc limit 1`)).rows;
  Object.assign(gateway.transactions.get(String(paid.gateway_trans_id))!, { status: 'settledSuccessfully', batchId: 'batch-1' });
  const refund = await ask(owner, 'POST', `/v1/billing/payments/${paid.payment_ref}/refund`, { confirm: true, amountCents: 2500, reason: 'Cannot come', idempotencyKey: newKey() });
  assert.equal(refund.status < 300, true, JSON.stringify(refund.body));
  assert.deepEqual([(await person('Riley Sample')).prepaid.notPaidCents, (await person('Riley Sample')).prepaid.boughtExtras], [2500, 0]);
});

test('the Invitational as it is ready-made, with no fee: a student who already paid adds an extra event and pays only the event', async () => {
  await tournament({ name: 'LVLUP Invitational, no fee' }, rules => { rules.fee = null; });
  await addRiley();
  const seen = (await quote({ [MEMBER]: { events: ['forms', 'creative_forms'] } })).body;
  assert.deepEqual([seen.quote.totalCents, seen.quote.people[0].entry.lines], [2000, [
    { label: 'Traditional, already paid with your package', cents: 0 }, { label: 'Extra event: Creative Forms', cents: 2000 }]]);
  assert.equal(seen.tournament.people[0].fee, null, 'and the page says nothing about a fee');
});

test('a fee that is one for each person, with the first event: a student who already paid adds an extra event and no fee comes with it', async () => {
  await tournament({ name: 'LVLUP Invitational, a fee for each person' }, rules => { rules.fee = { ...rules.fee!, when: 'always' }; });
  await addRiley();
  const seen = (await quote({ [MEMBER]: { events: ['forms', 'creative_forms'] } })).body;
  assert.deepEqual([seen.quote.totalCents, seen.quote.people[0].entry.lines], [2000, [
    { label: 'Traditional, already paid with your package', cents: 0 }, { label: 'Extra event: Creative Forms', cents: 2000 }]], 'the fee belongs to the sign-up they made before the CRM');
  assert.equal(seen.tournament.people[0].fee, null, 'and the page says nothing about a fee');
});

test('two parents press at the same time: one extra event is paid once', async () => {
  await addRiley(1);
  const card = await saveCard(FAMILY, 'waunakee', '01');
  assert.equal((await quote({ [MEMBER]: { events: ['forms', 'combat'] } })).body.quote.totalCents, 0, 'one extra event is in the package');
  const entries = { [MEMBER]: { events: ['forms', 'combat', 'xtreme_forms'] } };
  assert.equal((await quote(entries)).body.quote.totalCents, 2000, 'no fee: it was in the package');
  const answers = await Promise.all([pay(entries, { methodId: card, expectedTotalCents: 2000 }), pay(entries, { methodId: card, expectedTotalCents: 2000 })]);
  assert.ok(answers.some(one => one.body.status === 'paid'), JSON.stringify(answers.map(one => one.body)));
  assert.equal(gateway.moneySent().length, 1);
  assert.equal((await person('Riley Sample')).prepaid.boughtExtras, 1);
});

test('one child already paid and one who signs up now: one order, and only the new one pays and takes a seat', async () => {
  await addRiley();
  await flip(true);
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const both = [MEMBER, SIBLING];
  const entries = { [MEMBER]: { events: ['forms'] }, [SIBLING]: { group: 'tigers_beginners', events: ['forms'] } };
  const seen = (await quote(entries, both)).body;
  assert.deepEqual([seen.quote.people.map((one: any) => one.amountCents ?? one.listCents), seen.quote.totalCents], [[0, 4000], 4000]);
  assert.equal((await pay(entries, { methodId: card, expectedTotalCents: 4000 }, both)).body.status, 'paid');
  assert.deepEqual([await seats(), await count('event_registrations'), (await person('Riley Sample')).state, (await person('Morgan Sample')).state], [2, 2, 'prepaid', 'paid']);
});

test('a new belt, a canceled spot, and off the list', async () => {
  await post('paid/student', { memberId: SIBLING, amount: '80', paidAs: 'tigers_beginners', extras: 0 });
  await belt(SIBLING, 'camo_decided');
  const row = await person('Morgan Sample');
  assert.equal(row.prepaid.checkGroup, true, 'moved up since they paid');
  const seen = (await quote({ [SIBLING]: { events: ['sparring', 'forms'] } }, [SIBLING])).body;
  assert.deepEqual([seen.quote.totalCents, seen.quote.people[0].entry.group ?? seen.quote.people[0].entry.groupName], [0, 'Traditional']);

  const off = await ask(manager, 'POST', `/v1/events/${event}/registrations/${row.id}/cancel`, {});
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.match(JSON.stringify(off.body), /cannot be refunded|not refunded|No refund/i);
  assert.equal((await ask(parent, 'GET', '/v1/family/events')).body.events[0].tournament.prepaid, undefined);
  assert.equal((await post('paid/check', { list: list('Morgan Sample,,80,Tigers & Beginners,0,') })).body.rows[0].state, 'canceled');
  assert.equal((await post('paid/student', { memberId: SIBLING, amount: '80', paidAs: 'tigers_beginners', extras: 0 })).body.added, true, 'by hand they come back');
  assert.equal(await seats(), 1);

  assert.equal((await post(`paid/${SIBLING}/off`)).status, 200);
  assert.deepEqual([(await person('Morgan Sample')).prepaid, (await person('Morgan Sample')).state, await seats()], [null, 'unpaid', 1]);
  assert.equal((await post(`paid/${SIBLING}/off`)).body.error.code, 'not_on_list');
});

test('the words of the message', () => {
  assert.equal(eventDates('2027-04-23', '2027-04-24'), 'April 23 and 24, 2027');
  assert.equal(eventDates('2027-04-30', '2027-05-01'), 'April 30 and May 1, 2027');
  assert.equal(eventDates('2027-04-23', null), 'April 23, 2027');
  const facts = { name: 'LVLUP Invitational', startsOn: '2027-04-23', endsOn: '2027-04-24', chooseBy: '2027-04-09' };
  const two = noticeWords(facts, { students: ['Riley', 'Morgan'], reminder: false });
  assert.equal(two.subject, 'Choose your events for the LVLUP Invitational');
  assert.match(two.body, /^Hi Riley and Morgan,\n\nYou are already paid for the LVLUP Invitational on April 23 and 24, 2027\./);
  assert.match(two.body, /Please choose the events you will each compete in by Friday, April 9:\nhttps:\/\/lvlupma\.com\/members/);
  assert.doesNotMatch(two.body, /\b(tel|sms):|\d{3}-\d{4}/);
  assert.match(noticeWords(facts, { students: ['Lee'], reminder: true }).body, /^Hi Lee,\n\nYou are already paid[^]*events you will compete in by Friday, April 9:/);
  assert.doesNotMatch(two.body, /make it/);
});

test('the message: exactly those who have not chosen, one for each family, in the app and by email, and never twice', async () => {
  await addRiley();
  await post('paid/student', { memberId: SIBLING, amount: '80', paidAs: 'tigers_beginners', extras: 0 });
  await post('paid/student', { memberId: VERONA_MEMBER, amount: '120', paidAs: 'traditional', extras: 0 });
  assert.match((await post('notice/check')).body.blockers.join(' '), /Set the last day to choose first/);
  await post('choose-by', { day: inDays(20) });
  for (const who of [desk, coach]) assert.equal((await post('notice/check', {}, who)).body.error.code, 'forbidden');

  const seen = (await post('notice/check')).body;
  assert.deepEqual([seen.blockers, seen.counts, seen.families.length], [[], { families: 2, students: 3, emails: 2, reminders: 0 }, 2]);
  const mine = seen.families.find((one: any) => one.students.length === 2);
  assert.match(mine.body, /^Hi Morgan and Riley,\n\nYou are already paid/);
  assert.deepEqual([gateway.emails.length, await count('messages')], [0, 0], 'looking sends nothing');

  const sendId = randomUUID();
  assert.equal((await post('notice/send', { sendId, token: seen.token })).body.error.code, 'confirm');
  assert.equal((await post('notice/send', { sendId, token: 'old', confirm: true })).body.error.code, 'list_changed');
  assert.equal(gateway.emails.length, 0);
  const presses = await Promise.all([post('notice/send', { sendId, token: seen.token, confirm: true }), post('notice/send', { sendId, token: seen.token, confirm: true })]);
  assert.ok(presses.every(one => one.status === 200), JSON.stringify(presses));
  const done = (await post('notice/send', { sendId, token: seen.token, confirm: true })).body;
  assert.deepEqual([done.families, done.emailed, done.left, gateway.emails.length], [2, 2, 0, 2]);
  assert.deepEqual([await count('message_threads'), await count('messages'), await count('tournament_notices')], [2, 2, 2]);
  assert.deepEqual(gateway.emails.map(one => one.text).sort(), seen.families.map((one: any) => one.body).sort(), 'word for word what was shown');
  const inbox = (await ask(parent, 'GET', '/v1/messages/threads')).body.threads;
  assert.deepEqual([inbox.length, inbox[0].subject, inbox[0].family_unread_count], [1, 'Choose your events for the LVLUP Invitational', 1]);
  assert.equal((await person('Riley Sample')).prepaid.told, TODAY);

  const again = (await post('notice/check')).body;
  assert.deepEqual([again.counts.families, again.toldToday.length], [0, 2]);
  assert.equal((await post('notice/send', { sendId: randomUUID(), token: again.token, confirm: true })).body.error.code, 'nobody', 'another press on the same day');

  // Two days later Riley has chosen, so the reminder names Morgan only, in the same conversation.
  await pay({ [MEMBER]: { events: ['forms'] } }, { expectedTotalCents: 0 });
  await pool.query(`update tournament_notices set created_at = created_at - interval '2 days', email_at = email_at - interval '2 days'`);
  const later = (await post('notice/check')).body;
  assert.deepEqual([later.counts.families, later.counts.students, later.counts.reminders], [2, 2, 2]);
  const own = later.families.find((one: any) => one.students[0] === 'Morgan Sample');
  assert.deepEqual([own.students, own.subject], [['Morgan Sample'], 'Reminder: choose your events for the LVLUP Invitational']);
  await post('notice/send', { sendId: randomUUID(), token: later.token, confirm: true });
  assert.deepEqual([await count('message_threads'), await count('messages'), gateway.emails.length], [2, 4, 4]);
});

test('an event families cannot see, email that is off, and an address that is blocked', async () => {
  await addRiley();
  await post('choose-by', { day: inDays(20) });
  await pool.query('update events set hidden_from_students = true where id = $1', [event]);
  assert.match((await post('notice/check')).body.blockers[0], /Hide from students/);
  await pool.query('update events set hidden_from_students = false where id = $1', [event]);
  assert.match((await post('notice/check', {}, owner, { EMAIL_DELIVERY_ENABLED: '0' })).body.blockers[0], /Email delivery is off/);
  const seen = (await post('notice/check')).body;
  await pool.query(`insert into message_suppressions (channel, address, reason) values ('email', $1, 'manual')`, [seen.families[0].emails[0].toLowerCase()]);
  const blocked = (await post('notice/check')).body;
  assert.deepEqual([blocked.counts.families, blocked.counts.emails, blocked.families[0].noEmail], [1, 0, 'This email is blocked']);
  const done = (await post('notice/send', { sendId: randomUUID(), token: blocked.token, confirm: true })).body;
  assert.deepEqual([done.families, done.emailed, done.noEmail, done.left, gateway.emails.length, await count('messages')], [1, 0, 1, 0, 0, 1], 'still in the app');
});

/** Give money back on the last payment, or on `ref`, as an owner does in Billing. */
const lastPayment = async () => (await pool.query(`select payment_ref::text as ref, gateway_trans_id from manual_payments where entry_type = 'payment' order by recorded_at desc limit 1`)).rows[0];
async function giveBack(cents: number, more: Record<string, unknown> = {}) {
  await allowRefunds();
  const paid = await lastPayment();
  Object.assign(gateway.transactions.get(String(paid.gateway_trans_id))!, { status: 'settledSuccessfully', batchId: 'batch-1' });
  return ask(owner, 'POST', `/v1/billing/payments/${paid.ref}/refund`, { confirm: true, amountCents: cents, reason: 'Cannot come', idempotencyKey: newKey(), ...more });
}
const lineOf = async (name: string) => (await ask(owner, 'GET', '/v1/billing/transactions?locationId=waunakee')).body.transactions.find((one: any) => one.people)?.people.find((one: any) => one.name === name);
const back = async () => (await pool.query(`select line_no, -sum(amount_cents)::int as cents from manual_payments where entry_type <> 'payment' group by line_no order by line_no`)).rows.map(row => [row.line_no, row.cents]);

test('an added event is refunded, and a sibling who signed up is on the same payment: the money comes off the right child', async () => {
  await addRiley();
  await flip(true);
  await belt(SIBLING, 'camo_decided');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const both = [MEMBER, SIBLING];
  const entries = { [MEMBER]: { events: ['forms', 'combat'] }, [SIBLING]: { group: 'traditional', events: ['forms'] } };
  assert.equal((await pay(entries, { methodId: card, expectedTotalCents: 8500 }, both)).body.status, 'paid');
  assert.equal((await pay({ [MEMBER]: { events: ['forms'] } }, { expectedTotalCents: 0 })).body.status, 'saved');

  const vague = await giveBack(2500);
  assert.equal(vague.body.error?.code, 'pick_person', JSON.stringify(vague.body));
  assert.match(vague.body.error.message, /Riley Sample and Morgan Sample\. Choose who the money is for\. Nothing was sent/);
  assert.deepEqual(await back(), []);
  const riley = await lineOf('Riley Sample');
  assert.deepEqual([riley.paidCents, riley.leftCents, riley.held, (await lineOf('Morgan Sample')).paidCents], [2500, 2500, false, 6000]);
  assert.equal((await giveBack(2600, { lineNo: riley.lineNo })).body.error.code, 'refund_exceeds_person');
  assert.equal((await giveBack(2500, { lineNo: riley.lineNo })).status, 201);
  assert.deepEqual(await back(), [[riley.lineNo, 2500]]);
  const now = (await person('Riley Sample')).prepaid;
  assert.deepEqual([now.boughtExtras, now.boughtCents, (await person('Morgan Sample')).paidCents], [0, 0, 6000]);
  assert.equal((await quote({ [MEMBER]: { events: ['forms', 'combat'] } })).body.quote.totalCents, 2500, 'the event costs money again');
  assert.equal((await giveBack(6000)).status, 201, 'all that is left needs no name');
});

test('two students who already paid each added one event, and one of them is refunded: the other one keeps the event', async () => {
  await addRiley();
  await belt(SIBLING, 'camo_decided');
  await post('paid/student', { memberId: SIBLING, amount: '120', paidAs: 'traditional', extras: 0, note: '' });
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const entries = { [MEMBER]: { events: ['forms', 'combat'] }, [SIBLING]: { events: ['forms', 'creative_forms'] } };
  assert.equal((await pay(entries, { methodId: card, expectedTotalCents: 5000 }, [MEMBER, SIBLING])).body.status, 'paid');
  const refund = await giveBack(2500, { lineNo: (await lineOf('Morgan Sample'))?.lineNo ?? 2 });
  assert.equal(refund.status, 201, JSON.stringify(refund.body));
  const [riley, morgan] = [(await person('Riley Sample')).prepaid, (await person('Morgan Sample')).prepaid];
  assert.deepEqual([riley.boughtExtras, riley.boughtCents, riley.notPaidCents], [1, 2500, 0]);
  assert.deepEqual([morgan.boughtExtras, morgan.boughtCents, morgan.notPaidCents], [0, 0, 2500]);
  assert.equal((await quote({ [SIBLING]: { events: ['forms', 'creative_forms'] } }, [SIBLING])).body.quote.totalCents, 2500);
  assert.equal((await quote({ [MEMBER]: { events: ['forms', 'combat'] } })).body.quote.totalCents, 0);
});

test('a part of an added event goes back: it does not count as paid, and the roster says to look', async () => {
  await addRiley();
  const card = await saveCard(FAMILY, 'waunakee', '01');
  await pay({ [MEMBER]: { events: ['forms', 'combat'] } }, { methodId: card, expectedTotalCents: 2500 });
  assert.equal((await giveBack(2000)).status, 201);
  const now = (await person('Riley Sample')).prepaid;
  assert.deepEqual([now.boughtExtras, now.boughtCents, now.backCents, now.notPaidCents], [0, 500, 2000, 2000]);
  assert.equal((await quote({ [MEMBER]: { events: ['forms', 'combat'] } })).body.quote.totalCents, 2000, 'the fee is still paid');
  assert.match((await post(`paid/${MEMBER}/off`)).body.error.message, /^\$5 of what they paid here for extra events is still here\./);
  assert.equal((await giveBack(500)).status, 201);
  assert.equal((await post(`paid/${MEMBER}/off`)).status, 200);
});

test('only the $5 fee goes back: the event stays paid', async () => {
  await addRiley();
  const card = await saveCard(FAMILY, 'waunakee', '01');
  await pay({ [MEMBER]: { events: ['forms', 'combat'] } }, { methodId: card, expectedTotalCents: 2500 });
  await giveBack(500);
  const now = (await person('Riley Sample')).prepaid;
  assert.deepEqual([now.boughtExtras, now.boughtCents, now.backCents, now.notPaidCents], [1, 2000, 500, 0]);
});

test('a promo code on an added event leaves the fee whole, and money that goes back is counted that way', async () => {
  await addRiley();
  const card = await saveCard(FAMILY, 'waunakee', '01');
  // No other test here uses a code. The row stays, because the order points at it.
  await pool.query(`insert into discount_definitions (code, label, value_kind, value_percent, applies_to, trigger) values ('HALF', 'HALF', 'percent', 50, 'any', 'code')`);
  const entries = { [MEMBER]: { events: ['forms', 'combat'] } };
  // $20 for the event and the $5 fee. Half off the event is $10. The fee is not made smaller.
  const seen = (await ask(parent, 'POST', '/v1/family/event-checkout/quote', { eventId: event, memberIds: [MEMBER], entries, promoCode: 'HALF' })).body.quote;
  assert.deepEqual([seen.subtotalCents, seen.discountCents, seen.totalCents, seen.people[0].fixedCents], [2500, 1000, 1500, 500]);
  assert.equal((await pay(entries, { methodId: card, promoCode: 'HALF', expectedTotalCents: 1500 })).body.status, 'paid');
  let now = (await person('Riley Sample')).prepaid;
  assert.deepEqual([now.boughtExtras, now.boughtCents, now.backCents], [1, 1500, 0]);
  // $5 goes back: that is the fee, as without a code. The event stays paid, because its $10 is still here.
  assert.equal((await giveBack(500)).status, 201);
  now = (await person('Riley Sample')).prepaid;
  assert.deepEqual([now.boughtExtras, now.boughtCents, now.backCents, now.notPaidCents], [1, 1000, 500, 0]);
});

test('Athlete Development paid the price for one event: the list can say so, a second event is refused, and without it the roster says to look', async () => {
  await plan(MEMBER, 'adp');
  const line = (paidAs: string) => list(`Riley Sample,Waunakee,80,${paidAs},0,`);
  const seen = (await post('paid/check', { list: line('Traditional') })).body.rows[0];
  assert.deepEqual([seen.state, /\$80 is the price for one event\. If they paid for one event, write Traditional \(one event\)\./.test(seen.message)], ['add', true], seen.message);
  assert.equal((await post('paid/student', { memberId: MEMBER, amount: '80', paidAs: 'traditional', extras: 0 })).status, 200);
  assert.equal((await pay({ [MEMBER]: { events: ['forms'] } }, { expectedTotalCents: 0 })).body.status, 'saved');
  assert.equal((await person('Riley Sample')).prepaid.overOne, false);
  assert.equal((await pay({ [MEMBER]: { events: ['forms', 'weapons', 'sparring'] } }, { expectedTotalCents: 0 })).body.status, 'saved');
  assert.equal((await person('Riley Sample')).prepaid.overOne, true, 'three events for the price of one');

  assert.equal((await post('paid/check', { list: line('Traditional one event').replace(',0,', ',1,') })).body.rows[0].state, 'fix', 'one event has no extra event');
  assert.equal((await post('paid/student', { memberId: MEMBER, amount: '80', paidAs: 'traditional:one', extras: 0 })).status, 200);
  assert.equal((await post('paid/check', { list: line('Traditional (one event)') })).body.rows[0].state, 'on_list');
  const row = await person('Riley Sample');
  assert.deepEqual([row.prepaid.covers, row.prepaid.coversGroup, row.prepaid.overOne, row.prepaid.checkGroup], ['Traditional (one event)', 'traditional:one', true, false]);
  const two = await quote({ [MEMBER]: { events: ['forms', 'weapons'] } });
  assert.deepEqual([two.status, two.body.error.code], [409, 'one_event']);
  assert.match(two.body.error.message, /^Only one event is paid for this student\. Nothing was saved\. Pick one event/);
  assert.equal((await pay({ [MEMBER]: { events: ['combat'] } }, { expectedTotalCents: 0 })).body.status, 'saved', 'any one event');
  assert.deepEqual([(await person('Riley Sample')).prepaid.overOne, gateway.moneySent().length], [false, 0]);
  // Everybody else pays one price for one event or three.
  await pool.query('delete from member_categories');
  await post('paid/student', { memberId: SIBLING, amount: '80', paidAs: 'tigers_beginners', extras: 0 });
  await pay({ [SIBLING]: { events: ['forms', 'weapons'] } }, { expectedTotalCents: 0 }, [SIBLING]);
  assert.equal((await person('Morgan Sample')).prepaid.overOne, false);
});

test('off the list, signed up again, and paid here: adding by hand says so and changes nothing', async () => {
  await addRiley();
  await ask(manager, 'POST', `/v1/events/${event}/registrations/${(await person('Riley Sample')).id}/cancel`, {});
  await flip(true);
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const again = await pay({ [MEMBER]: { group: 'traditional', events: ['forms'] } }, { methodId: card, expectedTotalCents: 6000 });
  assert.equal(again.body.status, 'paid', JSON.stringify(again.body));
  assert.equal((await post('paid/check', { list: list(RILEY) })).body.rows[0].state, 'paid_here');
  const added = await addRiley();
  assert.equal(added.body.error?.code, 'paid_here', JSON.stringify(added.body));
  assert.match(added.body.error.message, /^Was on the list, and signed up again\. Paid \$60 for this tournament here in the CRM already\. Not added\.$/);
  const row = await person('Riley Sample');
  assert.deepEqual([row.state, row.paidCents, row.prepaid], ['paid', 6000, null]);
});

/** Everybody was told in the app, and this press stopped before its emails. */
const waitingEmails = () => pool.query(`update tournament_notices set id = gen_random_uuid(), email_status = 'waiting', email_at = null`);

test('an email that is left names only who still has to choose, and none goes to a family that is done', async () => {
  await addRiley();
  await post('paid/student', { memberId: SIBLING, amount: '80', paidAs: 'tigers_beginners', extras: 0 });
  await post('choose-by', { day: inDays(20) });
  const sendId = randomUUID();
  await post('notice/send', { sendId, token: (await post('notice/check')).body.token, confirm: true });
  await waitingEmails();
  gateway.emails.length = 0;
  await pay({ [MEMBER]: { events: ['forms'] } }, { expectedTotalCents: 0 });
  assert.equal((await post('notice/send', { sendId, token: '', confirm: true })).body.emailed, 1);
  assert.equal(gateway.emails.length, 1);
  assert.match(gateway.emails[0].text, /^Hi Morgan,\n\nYou are already paid/);
  assert.doesNotMatch(gateway.emails[0].text, /Riley/);
  await waitingEmails();
  await pay({ [SIBLING]: { events: ['forms'] } }, { expectedTotalCents: 0 }, [SIBLING]);
  assert.deepEqual([(await post('notice/send', { sendId, token: '', confirm: true })).body.noEmail, gateway.emails.length], [1, 1]);
});

test('after a reminder the first message does not go out any more, and an email of today counts for the 24 hours', async () => {
  await addRiley();
  await post('choose-by', { day: inDays(20) });
  const first = randomUUID();
  await post('notice/send', { sendId: first, token: (await post('notice/check')).body.token, confirm: true });
  await waitingEmails();
  await pool.query('update message_threads set family_unread_count = 0');
  await pool.query(`update tournament_notices set created_at = created_at - interval '2 days'`);
  gateway.emails.length = 0;
  const later = (await post('notice/check')).body;
  assert.equal(later.unfinished.sendId, first);
  await post('notice/send', { sendId: randomUUID(), token: later.token, confirm: true });
  assert.deepEqual(gateway.emails.map(one => one.subject), ['Reminder: choose your events for the LVLUP Invitational']);
  assert.equal((await post('notice/check')).body.unfinished, null, 'nothing is offered');
  // An old page can still press it.
  await pool.query(`update tournament_notices set email_status = 'waiting' where press_id = $1`, [first]);
  assert.equal((await post('notice/send', { sendId: first, token: '', confirm: true })).body.emailed, 0);
  assert.equal(gateway.emails.length, 1);

  // A message from two days ago whose email goes out now: no second message on the same day.
  await pool.query('delete from tournament_notices where press_id <> $1', [first]);
  await waitingEmails();
  assert.equal((await post('notice/send', { sendId: first, token: '', confirm: true })).body.emailed, 1);
  assert.equal((await post('notice/check')).body.counts.families, 0);
});

test('a tournament for one school and a student from another one: the list says so, and nothing is sent', async () => {
  await tournament({ location_id: 'waunakee', all_schools: false });
  await pool.query(`update members set first_name = 'Quinn' where id = $1`, [TWIN]);
  try {
    const rows = (await post('paid/check', { list: list('Quinn Sample,Verona,120,Traditional,0,', RILEY) })).body.rows;
    assert.match(rows[0].message, /Their family cannot see this tournament.*pick All LVLUP schools under Visibility/);
    assert.doesNotMatch(rows[1].message, /cannot see/);
    const added = await post('paid/student', { memberId: TWIN, amount: '120', paidAs: 'traditional', extras: 0 });
    assert.match(added.body.warning, /cannot see this tournament/);
    assert.equal((await addRiley()).body.warning, null);
    await post('choose-by', { day: inDays(20) });
    const seen = (await post('notice/check')).body;
    assert.match(seen.blockers.join(' '), /these families cannot see it: Quinn Sample \(Verona\)\. .*All LVLUP schools under Visibility/);
    assert.match((await post('notice/send', { sendId: randomUUID(), token: seen.token, confirm: true })).body.error.message, /one school only.*Nothing was sent/);
    await pool.query('update events set all_schools = true where id = $1', [event]);
    assert.deepEqual((await post('notice/check')).body.blockers, []);
  } finally { await pool.query(`update members set first_name = 'Riley' where id = $1`, [TWIN]); }
});

test('operations at one school: a sentence says who sends the message', async () => {
  const ops = login({ email: 'ops@example.test', platformRole: 'ops', locationIds: ['waunakee'] });
  await addRiley();
  await post('choose-by', { day: inDays(20) });
  assert.equal((await post('notice/check', {}, ops)).status, 200);
  await post('paid/student', { memberId: TWIN, amount: '120', paidAs: 'traditional', extras: 0 });
  for (const step of ['notice/check', 'notice/send']) {
    const answer = await post(step, { sendId: randomUUID(), token: 'x', confirm: true }, ops);
    assert.deepEqual([answer.status, answer.body.error.message], [403, 'Some students are at another school. A person with all schools sends this message.']);
  }
  assert.equal(gateway.emails.length, 0);
});

// ---------------------------------------------------------------------------
// Found in the review of December 28.
// ---------------------------------------------------------------------------

const settle = async (outcome: string) => {
  const [claim] = (await pool.query(`select key from (select claim_key as key, status, created_at from event_orders) o where status = 'checking' order by created_at desc limit 1`)).rows;
  await pool.query(`update billing_gateway_claims set updated_at = now() - interval '1 hour'`);
  return ask(owner, 'POST', `/v1/billing/charges-to-check/${encodeURIComponent(claim.key)}`, outcome === 'charged' ? { outcome, transactionId: '40056789999' } : { outcome });
};

test('a payment that is being checked stops the list, and one that settles on a paid spot is told to the owner', async () => {
  await flip(true);
  const card = await saveCard(FAMILY, 'waunakee', '01');
  gateway.answer = 'drop';
  assert.equal((await pay({ [MEMBER]: { group: 'traditional', events: ['forms'] } }, { methodId: card, expectedTotalCents: 6000 })).body.status, 'checking');
  const seen = (await post('paid/check', { list: list(RILEY) })).body;
  assert.deepEqual([seen.rows[0].state, seen.rows[0].message, seen.adding], ['checking', 'A payment is still being checked. Not added.', 0]);
  assert.equal((await post('paid/save', { list: list(RILEY), adding: 1 })).body.error.code, 'list_changed');
  const alone = await addRiley();
  assert.deepEqual([alone.status, alone.body.error.code, alone.body.error.message], [409, 'checking', 'A payment is still being checked. Not added.']);
  assert.equal(await count('tournament_prepaid'), 0);

  // It got on the list anyway, for example before the payment was sent.
  await pool.query(`update event_orders set status = 'declined'`);
  await addRiley();
  await pool.query(`update event_orders set status = 'checking'`);
  const done = await settle('charged');
  assert.equal(done.status < 300, true, JSON.stringify(done.body));
  const [task] = (await pool.query(`select body from billing_staff_tasks where title = 'Paid for a tournament that was already paid'`)).rows;
  assert.match(task.body, /^Riley Sample is on the already paid list for LVLUP Invitational, and \$60 was paid here .*Nothing was refunded\. Decide about the money/);
});

test('on the public link: the name and the email of a student who already paid are not charged, and only the name is a note on the roster', async () => {
  await flip(true);
  await pool.query(`insert into guardians (id, email, first_name, last_name) values ('00000000-0000-4000-8000-0000000000d9', 'second@example.test', 'Jamie', 'Sample') on conflict do nothing`);
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, '00000000-0000-4000-8000-0000000000d9', 'contact') on conflict do nothing`, [FAMILY]);
  await addRiley();
  const slug = (await pool.query('select slug from events where id = $1', [event])).rows[0].slug;
  const visit = (over: Record<string, unknown>) => ask('', 'POST', `/v1/public/events/${slug}/pay`, {
    name: 'Jordan Sample', email: 'parent@example.test', child: 'riley  SAMPLE', birthDate: '2013-06-01', school: 'Sample Martial Arts', rank: 'camo', entry: { group: 'traditional', events: ['forms'] },
    opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'eyJ0b2tlbiI6Im9uY2UifQ==' }, key: newKey(), expectedTotalCents: 6000, ...over,
  });
  for (const email of ['parent@example.test', 'Second@Example.test']) {
    const refused = await visit({ email });
    assert.deepEqual([refused.status, refused.body.error?.code], [409, 'already_paid'], JSON.stringify(refused.body));
    assert.match(refused.body.error.message, /already paid for this tournament with a package\. Nothing was charged\. Sign in at lvlupma\.com\/members and press Choose events\.$/);
  }
  assert.deepEqual([gateway.sent.length, await seats()], [0, 1]);
  // Somebody else with the same name. It may be the same person, so the roster says to look.
  assert.equal((await visit({ email: 'other@example.test' })).body.status, 'paid');
  const people = (await roster()).people;
  assert.deepEqual(people.map((one: any) => [!!one.prepaid, one.maybeTwice]).sort(), [[false, true], [true, true]]);

  // The other way round: the guest first, and then the list.
  await post(`paid/${MEMBER}/off`);
  await ask(owner, 'POST', `/v1/events/${event}/registrations/${people.find((one: any) => one.prepaid).id}/cancel`, {});
  assert.match((await post('paid/check', { list: list(RILEY) })).body.rows[0].message, /A guest with this name signed up on the public link already\./);
  assert.match((await addRiley()).body.warning, /A guest with this name signed up on the public link already\./);
});

test('while an added event is being checked, nothing else is saved over it', async () => {
  await addRiley();
  const card = await saveCard(FAMILY, 'waunakee', '01');
  gateway.answer = 'drop';
  assert.equal((await pay({ [MEMBER]: { events: ['forms', 'combat'] } }, { methodId: card, expectedTotalCents: 2500 })).body.status, 'checking');
  assert.deepEqual((await quote({ [MEMBER]: { events: ['weapons'] } })).body.already, [{ memberId: MEMBER, status: 'checking' }], 'the page can say it');
  const other = await pay({ [MEMBER]: { events: ['weapons'] } }, { expectedTotalCents: 0 });
  assert.deepEqual([other.status, other.body.error?.code], [409, 'payment_being_checked']);
  const id = (await person('Riley Sample')).id;
  assert.equal((await ask(manager, 'POST', path(`entries/${id}`), { entry: { events: ['weapons'] }, reason: 'Parent asked' })).body.error?.code, 'payment_being_checked');
  assert.equal((await settle('charged')).status < 300, true);
  assert.deepEqual((await person('Riley Sample')).entry.eventNames, ['Traditional Forms', 'Combat Weapons']);
  assert.equal((await pay({ [MEMBER]: { events: ['weapons', 'combat'] } }, { expectedTotalCents: 0 })).body.status, 'saved', 'and then they can change it');
});

test('a student with a login of their own chooses what is paid, sees no card of the family, and does not pay', async () => {
  const student = login({ role: 'member', email: 'riley@example.test', locationIds: [], familyIds: [FAMILY], memberId: MEMBER, platformRole: 'family' });
  await addRiley();
  await post('paid/student', { memberId: SIBLING, amount: '80', paidAs: 'tigers_beginners', extras: 0 });
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const mine = (step: string, entries: unknown, more = {}, who = student, memberIds = [MEMBER]) => ask(who, 'POST', `/v1/family/event-checkout/${step}`, { eventId: event, memberIds, key: newKey(), entries, ...more });
  const listed = (await ask(student, 'GET', '/v1/family/events')).body.events[0].tournament.prepaid;
  assert.deepEqual(listed.map((one: any) => [one.memberId, one.open, one.guardianOnly]), [[MEMBER, true, undefined]]);
  const seen = (await mine('quote', { [MEMBER]: { events: ['forms', 'weapons'] } })).body;
  assert.deepEqual([seen.quote?.totalCents, seen.methods, seen.canSaveCard], [0, [], false], JSON.stringify(seen));
  assert.equal((await mine('pay', { [MEMBER]: { events: ['forms', 'weapons'] } }, { expectedTotalCents: 0 })).body.status, 'saved');
  assert.deepEqual((await person('Riley Sample')).entry.eventNames, ['Traditional Forms', 'Traditional Weapons']);
  const extra = await mine('pay', { [MEMBER]: { events: ['forms', 'combat'] } }, { methodId: card, expectedTotalCents: 2500 });
  assert.deepEqual([extra.status, extra.body.error?.code, gateway.sent.length], [403, 'guardian_only', 0]);
  assert.match(extra.body.error.message, /A parent or guardian on the account can sign in and pay\. Or take the extra event off and save the rest\./);

  // The same family login, and another student of the family: that is for a parent.
  const both = login({ role: 'member', email: 'riley@example.test', locationIds: [], familyIds: [FAMILY], memberId: SIBLING, platformRole: 'family' });
  assert.notEqual((await mine('pay', { [MEMBER]: { events: ['forms'] } }, { expectedTotalCents: 0 }, both)).body.status, 'saved');
  assert.deepEqual((await ask(parent, 'GET', '/v1/family/events')).body.events[0].tournament.prepaid.map((one: any) => one.open), [true, true]);
});

test('a late bill does not stop somebody from choosing what is paid, only from buying more', async () => {
  await addRiley();
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const membership = (await pool.query(
    `with p as (insert into plans (location_id, name, program, amount_cents, interval) values ('waunakee', 'Standard', 'taekwondo', 10000, 'monthly') returning id)
     insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on) select $1, 'waunakee', id, 'active', 'lvlup', '2026-01-01', '2026-01-01' from p returning id`, [FAMILY])).rows[0].id;
  await pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [membership, MEMBER]);
  await pool.query(
    `insert into billing_charge_ledger (membership_id, location_id, period_on, invoice_number, amount_cents, status, automatic_retries, needs_staff, retry_on)
     values ($1, 'waunakee', '2026-11-01', 'inv-sample-late', 10000, 'failed', 1, true, '2026-11-04')`, [membership]);
  try {
    const more = await quote({ [MEMBER]: { events: ['forms', 'combat'] } });
    assert.deepEqual([more.status, more.body.error?.code], [409, 'past_due'], 'an extra event waits for the late bill');
    assert.equal((await pay({ [MEMBER]: { events: ['forms', 'combat'] } }, { methodId: card, expectedTotalCents: 2500 })).status, 409);
    assert.equal((await quote({ [MEMBER]: { events: ['forms'] } })).body.quote?.totalCents, 0);
    assert.equal((await pay({ [MEMBER]: { events: ['forms'] } }, { expectedTotalCents: 0 })).body.status, 'saved');
    assert.equal(gateway.sent.length, 0);
  } finally {
    await pool.query('delete from billing_charge_ledger where membership_id = $1', [membership]);
    await pool.query('delete from membership_members where membership_id = $1', [membership]);
    await pool.query('delete from memberships where id = $1', [membership]);
  }
});

test('one family at two schools: what is paid is saved together, an extra event one student at a time', async () => {
  await pool.query(`update members set location_id = 'verona' where id = $1`, [SIBLING]);
  try {
    await addRiley();
    await post('paid/student', { memberId: SIBLING, amount: '80', paidAs: 'tigers_beginners', extras: 0 });
    const both = [MEMBER, SIBLING];
    assert.equal((await quote({}, both)).status, 200, 'the page opens for both');
    const extra = await quote({ [MEMBER]: { events: ['forms', 'combat'] }, [SIBLING]: { events: ['forms'] } }, both);
    assert.deepEqual([extra.status, extra.body.error?.message], [409, 'These students are at different schools. Choose for one student at a time. Nothing was charged.']);
    assert.equal((await pay({ [MEMBER]: { events: ['forms'] }, [SIBLING]: { events: ['forms'] } }, { expectedTotalCents: 0 }, both)).body.status, 'saved');
    assert.deepEqual([(await person('Riley Sample')).prepaid.chosen, (await person('Morgan Sample')).prepaid.chosen], [true, true]);
  } finally { await pool.query(`update members set location_id = 'waunakee' where id = $1`, [SIBLING]); }
});

const sendAll = async (sendId = randomUUID()) => ({ sendId, answer: (await post('notice/send', { sendId, token: (await post('notice/check')).body.token, confirm: true })).body });

test('the message goes to the contacts of every student, and a contact of only one reads only about that one', async () => {
  // Two half brothers. Each has another parent of their own, and the parent of the family is on both.
  for (const [id, email] of [[SIBLING, 'momtwo@example.test'], [MEMBER, 'dad@example.test']]) {
    await pool.query(`insert into member_contacts (family_id, member_id, kind, first_name, last_name, email, gets_emails) values ($1, $2, 'other', 'Other', 'Parent', $3, true)`, [FAMILY, id, email]);
  }
  try {
    await addRiley();
    await post('paid/student', { memberId: SIBLING, amount: '80', paidAs: 'tigers_beginners', extras: 0 });
    await post('choose-by', { day: inDays(20) });
    const [family] = (await post('notice/check')).body.families;
    assert.ok(['parent@example.test', 'momtwo@example.test', 'dad@example.test'].every(address => family.emails.includes(address)), JSON.stringify(family.emails));
    assert.deepEqual(family.only.map((part: any) => [part.emails, part.students]).sort(), [[['dad@example.test'], ['Riley Sample']], [['momtwo@example.test'], ['Morgan Sample']]]);
    const { answer } = await sendAll();
    assert.deepEqual([answer.emailed, answer.left], [1, 0]);
    const text = (to: string) => gateway.emails.find(one => JSON.stringify(one.to).includes(to))!.text as string;
    assert.match(text('parent@example.test'), /Riley/);
    assert.match(text('parent@example.test'), /Morgan/);
    assert.match(text('momtwo@example.test'), /^Hi Morgan,\n\nYou are already paid/);
    assert.doesNotMatch(text('momtwo@example.test'), /Riley|Jordan/);
    assert.match(text('dad@example.test'), /^Hi Riley,\n\nYou are already paid/);
    assert.doesNotMatch(text('dad@example.test'), /Morgan|Jordan/);
  } finally { await pool.query('delete from member_contacts where family_id = $1', [FAMILY]); }
});

test('an email that the mail service turns away waits for the next press, and an unclear one does not', async () => {
  await addRiley();
  await post('choose-by', { day: inDays(20) });
  gateway.mail = ['busy'];
  const { sendId, answer } = await sendAll();
  assert.deepEqual([answer.emailed, answer.left, answer.refused, answer.problems, gateway.emails.length], [0, 1, 1, [], 0]);
  assert.equal((await post('notice/check')).body.unfinished.sendId, sendId, 'the page offers it again');
  const again = (await post('notice/send', { sendId, token: '', confirm: true })).body;
  assert.deepEqual([again.emailed, again.left, again.refused, gateway.emails.length], [1, 0, 0, 1]);

  // Nobody can tell. Never a second time by itself, and staff read a sentence, not a code.
  await pool.query('delete from tournament_notices');
  gateway.mail = ['lost'];
  const lost = (await sendAll()).answer;
  assert.deepEqual([lost.left, lost.refused, lost.problems.length], [0, 0, 1]);
  assert.match(lost.problems[0].note, /may have gone out\. Look in Messages\.$/);
  assert.doesNotMatch(JSON.stringify(lost.problems), /email_provider|_/);
});

test('it is a reminder only for a student that an earlier message was about, and that message has to have reached them', async () => {
  await addRiley();
  await post('choose-by', { day: inDays(20) });
  gateway.mail = ['busy'];
  const { sendId } = await sendAll();
  const older = () => pool.query(`update tournament_notices set created_at = created_at - interval '2 days', email_at = email_at - interval '2 days'`);
  await older();
  assert.equal((await post('notice/check')).body.families[0].subject, 'Choose your events for the LVLUP Invitational', 'nobody got the first one');
  await post('notice/send', { sendId, token: '', confirm: true });
  await older();
  assert.match((await post('notice/check')).body.families[0].subject, /^Reminder: /);
  // Riley is done. A sibling who is on the list since today was never told.
  await pay({ [MEMBER]: { events: ['forms'] } }, { expectedTotalCents: 0 });
  await post('paid/student', { memberId: SIBLING, amount: '80', paidAs: 'tigers_beginners', extras: 0 });
  const [one] = (await post('notice/check')).body.families;
  assert.deepEqual([one.students, one.lastTold, one.subject], [['Morgan Sample'], null, 'Choose your events for the LVLUP Invitational']);
});

test('a student who left is marked on the roster and in the message', async () => {
  await addRiley();
  await post('paid/student', { memberId: SIBLING, amount: '80', paidAs: 'tigers_beginners', extras: 0 });
  await post('choose-by', { day: inDays(20) });
  await pool.query(`update members set status = 'cancelled' where id = $1`, [MEMBER]);
  try {
    assert.deepEqual((await roster()).people.map((one: any) => [one.name, one.notActive]).sort(), [['Morgan Sample', undefined], ['Riley Sample', true]]);
    assert.deepEqual((await post('notice/check')).body.families[0].notActive, ['Riley Sample']);
  } finally { await pool.query(`update members set status = 'active' where id = $1`, [MEMBER]); }
});

test('the email for an added event names all events of that student', async () => {
  await addRiley();
  const card = await saveCard(FAMILY, 'waunakee', '01');
  gateway.emails.length = 0;
  assert.equal((await pay({ [MEMBER]: { events: ['forms', 'combat'] } }, { methodId: card, expectedTotalCents: 2500 })).body.status, 'paid');
  assert.match(gateway.emails.map(one => one.text).join('\n'), /\nEvents: Traditional Forms, Combat Weapons\.\n/);
});

test('a tournament for every school: a login without the money of a school does not see what its families paid', async () => {
  const lead = login({ email: 'lead@example.test', platformRole: 'school_lead', locationIds: ['waunakee', 'verona'], moneySchools: ['verona'] });
  await pool.query(`update members set first_name = 'Quinn' where id = $1`, [TWIN]);
  try {
    await addRiley();
    await post('paid/student', { memberId: TWIN, amount: '120', paidAs: 'traditional', extras: 0, note: 'Paid by check' });
    const people = (await ask(lead, 'GET', path('roster'))).body.people;
    const of = (name: string) => people.find((one: any) => one.name === name);
    const [riley, quinn] = [of('Riley Sample'), of('Quinn Sample')];
    assert.deepEqual([riley.owedCents, riley.prepaid.amountPaidCents ?? null, riley.prepaid.note ?? null], [null, null, null], JSON.stringify(riley.prepaid));
    assert.deepEqual([quinn.owedCents, quinn.prepaid.amountPaidCents, quinn.prepaid.note], [0, 12000, 'Paid by check'], JSON.stringify(quinn.prepaid));
  } finally { await pool.query(`update members set first_name = 'Riley' where id = $1`, [TWIN]); }
});

test('a family gives up a spot that was already paid: the note says to tell the family about the package', async () => {
  await addRiley();
  assert.equal((await ask(parent, 'POST', `/v1/family/event-registrations/${(await person('Riley Sample')).id}/cancel`)).status, 200);
  const text = (await pool.query('select body from billing_staff_tasks')).rows.map(row => row.body).join(' ');
  assert.match(text, /Tell the family about the package\./);
  assert.doesNotMatch(text, /if they ask/);
});
