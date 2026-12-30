/** Movement Academy on the camp booking engine: the switch, what is open, paying, ages, limits, refunds and the staff side. Invented people only. No network. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { plusDays, weekdayOf } from '../src/gn-words.ts';
import { chicagoInstant, chicagoToday } from '../src/dates.ts';
import { openDates } from '../src/gn-prices.ts';
import { allowRefunds, gateway, pool, TODAY } from './money-desk.ts';
import {
  addWeek, ask, attention, BASE, buyer, clearCamps, closeCamps, code, day, family, familyCode, front, kid, lead, ledger, newKey, night, openCamps, owner, pay, quote, roster, rowOf, settleAll, spots, STAFF, takeOff, taken, token,
} from './camps-desk.ts';

before(() => openCamps('crm_movement_academy'));
after(closeCamps);
beforeEach(async () => {
  await clearCamps();
  await allowRefunds();
  await pool.query(`update gn_settings set book_academy_on = true`);
});

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
type ClassOver = { from?: number; weeks?: number; spots?: number; cents?: number | null; minAge?: number | null; maxAge?: number | null; open?: boolean; locationId?: string; name?: string; start?: string; end?: string };
/** A class that starts three weeks from now and meets 8 times, for ages 5 to 6, at $139. */
async function addClass(over: ClassOver = {}): Promise<string> {
  const { from = 21, weeks = 8, spots = 10, cents = 13900, minAge = 5, maxAge = 6, open = true, locationId = 'goninjaW', name = 'Ages 5 to 6, early class', start = '18:00', end = '18:30' } = over;
  const id = (await pool.query(
    `insert into gn_sessions (location_id, kind, name, spots, book_open, price_cents, min_age, max_age) values ($1, 'movement_academy', $2, $3, $4, $5, $6, $7) returning id`, [locationId, name, spots, open, cents, minAge, maxAge])).rows[0].id;
  for (let i = 0; i < weeks; i += 1) await pool.query(`insert into gn_session_days (session_id, on_day, start_time, end_time) values ($1, $2, $3, $4)`, [id, plusDays(day(from), i * 7), start, end]);
  return id;
}
/** Now the first class starts in this many hours, and the others follow week by week. */
async function startsIn(id: string, hours: number): Promise<void> {
  const other = await night(hours);
  await pool.query(
    `update gn_session_days d set on_day = o.on_day + (d.on_day - f.first_day), start_time = o.start_time, end_time = null
       from gn_session_days o, (select min(on_day) as first_day from gn_session_days where session_id = $1) f where d.session_id = $1 and o.session_id = $2`, [id, other]);
  await pool.query(`delete from gn_session_days where session_id = $1`, [other]);
  await pool.query(`delete from gn_sessions where id = $1`, [other]);
}
/** A child who signed up in GymDesk and was carried over: on the list, counted, and the CRM holds no money for it. */
async function carriedOver(sessionId: string, first = 'Quinn'): Promise<void> {
  const kidId = (await pool.query(
    `insert into gn_kids (location_id, first_name, last_name, birth_date, parent_name, parent_phone, parent_email, source) values ('goninjaW', $1, 'Example', '2021-03-04', 'Dana Example', '608-555-0150', 'dana@example.test', 'gymdesk') returning id`, [first])).rows[0].id;
  await pool.query(`insert into gn_spots (session_id, kid_id, paid_how, paid_cents, source, created_by) values ($1, $2, 'gymdesk', 13900, 'gymdesk', 'carry-over')`, [sessionId, kidId]);
}
const five = (sessionIds: string[], over: Record<string, unknown> = {}) => kid(sessionIds, { birthDate: `${Number(day(21).slice(0, 4)) - 6}-06-15`, ...over });
const switches = async () => (await ask('', 'GET', `${BASE}/switches`)).body.programs;
const open = async (more = '&kind=movement_academy', locationId = 'goninjaW') => (await ask('', 'GET', `${BASE}/open?locationId=${locationId}${more}`)).body;
const add = (who: string, body: Record<string, unknown>) => ask(who, 'POST', `${STAFF}/sessions`, { key: newKey(), locationId: 'goninjaW', kind: 'movement_academy', name: 'Ages 5 to 6, early class', ...body });
const weekly = (from: number, n: number, start = '18:00', end = '18:30') => Array.from({ length: n }, (_, i) => ({ on: plusDays(day(from), i * 7), start, end }));
const deskCart = (children: unknown[], over: Record<string, unknown> = {}) => ({ locationId: 'goninjaW', buyer, children, agreed: true, opaqueData: token, key: newKey(), ...over });
const deskPay = async (who: string, children: unknown[], over: Record<string, unknown> = {}) => {
  const body = deskCart(children, over);
  const total = (await ask(who, 'POST', `${STAFF}/orders/quote`, body)).body.totalCents;
  return ask(who, 'POST', `${STAFF}/orders`, { expectedTotalCents: total, ...body });
};

test('migration 305: off to start, one more kind for dates and prices but not for credits, and an undo that keeps records', async () => {
  const sql = (name: string) => readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8');
  assert.equal((await pool.query(`select column_default from information_schema.columns where table_name = 'gn_settings' and column_name = 'book_academy_on'`)).rows[0].column_default, 'false');
  const id = await addClass();
  const kinds = async (name: string) => String((await pool.query(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = $1`, [name])).rows[0].def);
  for (const name of ['gn_sessions_kind_check', 'gn_prices_kind_check', 'gn_price_steps_kind_check']) assert.match(await kinds(name), /movement_academy/, name);
  assert.ok(!/movement_academy|summer_week/.test(await kinds('gn_credits_kind_check')), 'a class never has a free credit');
  await assert.rejects(pool.query(`update gn_sessions set min_age = 9, max_age = 8 where id = $1`, [id]), (err: any) => err.constraint === 'gn_sessions_ages_chk');
  await assert.rejects(pool.query(`update gn_sessions set max_age = 18 where id = $1`, [id]), (err: any) => err.constraint === 'gn_sessions_ages_chk');
  await assert.rejects(pool.query(`insert into gn_sessions (location_id, kind, name) values ('goninjaW', 'open_gym', 'No')`), (err: any) => err.constraint === 'gn_sessions_kind_check');
  // A second run changes nothing.
  await pool.query(sql('305_gn_movement_academy.sql'));
  assert.equal((await pool.query(`select book_academy_on from gn_settings where location_id = 'goninjaW'`)).rows[0].book_academy_on, true);
  // The undo stops while the switch is on, and while a class is there.
  const undo = async () => { try { await pool.query(sql('undo/305_gn_movement_academy.sql')); } catch (err) { await pool.query('rollback'); throw err; } };
  await assert.rejects(undo(), /STOP: booking for Movement Academy is on/);
  await pool.query(`update gn_settings set book_academy_on = false`);
  await assert.rejects(undo(), /STOP: there are Movement Academy classes/);
  assert.equal((await pool.query(`select count(*)::int as n from gn_sessions where kind = 'movement_academy'`)).rows[0].n, 1);
});

test('the switch: off to start, and on only with its own switch, camps, and one open class', async () => {
  await pool.query(`update gn_settings set book_academy_on = false`);
  const id = await addClass();
  assert.deepEqual((await switches()).goninjaW, { summer_week: false, no_school_day: false, parent_night_out: false, movement_academy: false });
  assert.deepEqual([(await open()).on, (await open()).sessions], [false, []]);
  const refused = await pay({ children: [five([id])], expectedTotalCents: 14303 });
  assert.ok(refused.status === 409 && /charged/.test(refused.body.error.message), JSON.stringify(refused.body));
  // Turning on the camp switches does not turn this one on, and the other way around.
  await pool.query(`update gn_settings set book_academy_on = true, book_weeks_on = false, book_days_on = false, book_nights_on = false`);
  assert.deepEqual(await switches(), { goninjaW: { summer_week: false, no_school_day: false, parent_night_out: false, movement_academy: true }, goninjaV: { summer_week: false, no_school_day: false, parent_night_out: false, movement_academy: false } });
  await pool.query(`update gn_sessions set book_open = false`);
  assert.equal((await switches()).goninjaW.movement_academy, false, 'a class that is closed for the website does not count');
  assert.equal(gateway.sent.length, 0);
});

test('what is open: the weekday, every class day, the ages, the price, and spots left or Full', async () => {
  const id = await addClass({ spots: 3 }), late = await addClass({ name: 'Ages 8 to 12', start: '19:15', end: '20:00', minAge: 8, maxAge: 12, cents: 15900, spots: 1 });
  await addClass({ open: false, name: 'Closed' });
  await addClass({ cents: null, name: 'No price yet' });
  await addClass({ from: 0, name: 'Began today', start: '00:00', end: '00:30' });
  await addClass({ locationId: 'goninjaV', name: 'Verona' });
  await carriedOver(late);
  const answer = await open(), [one, two] = answer.sessions;
  assert.deepEqual(answer.sessions.map((row: any) => [row.sessionId, row.left, row.full, row.priceCents, row.listCents, row.minAge, row.maxAge]), [[id, 3, false, 13900, 13900, 5, 6], [late, 0, true, 15900, 15900, 8, 12]]);
  const weekday = WEEKDAYS[weekdayOf(day(21))];
  assert.deepEqual([one.weekly, one.weekday, one.classCount, one.classDates.length, one.classDates[0], one.classDates[7]], [true, weekday, 8, 8, day(21), plusDays(day(21), 49)]);
  assert.ok(one.when.startsWith(`${weekday}s, `) && one.when.endsWith('(8 classes)'), one.when);
  assert.deepEqual([one.start, one.end, one.days.length, one.from, one.to], ['18:00', '18:30', 8, day(21), plusDays(day(21), 49)]);
  assert.deepEqual([one.offWords, one.afterSchoolCents, two.words], [null, null, 'Full.']);
  assert.equal(answer.refund.words, 'Cancel 24 hours or more before the first class and you get everything back. After that there is no refund and no credit. If we cancel the class, you get everything back.');
  assert.deepEqual(answer.programs.filter((row: any) => row.kind === 'movement_academy').map((row: any) => [row.name, row.minAge, row.displayMinAge]), [['Movement Academy', 4, 4]]);
  assert.ok(!/Quinn|Example|dana|LVLUP|sibling/i.test(JSON.stringify(answer)), 'never who is coming');
  // A camp answer is as before: its own ages and no class fields.
  const week = await addWeek();
  const camp = (await open('&kind=summer_week')).sessions.find((row: any) => row.sessionId === week);
  assert.deepEqual([camp.minAge, camp.maxAge, camp.weekly, camp.classDates], [6, null, undefined, undefined]);
});

test('paying: the class’s own price, the card fee on top, no tax, nothing off for two children, and income in classes', async () => {
  const early = await addClass(), late = await addClass({ name: 'Ages 8 to 12', start: '19:15', end: '20:00', minAge: 8, maxAge: 12, cents: 15900 });
  // An early price that somebody put in the table for this program is not used.
  await pool.query(`insert into gn_price_steps (location_id, kind, until_day, percent_off) values ('goninjaW', 'movement_academy', '2099-12-31', 10)`);
  const one = await quote({ children: [five([early])] });
  assert.deepEqual([one.body.subtotalCents, one.body.cardFeeCents, one.body.taxCents, one.body.totalCents], [13900, 403, 0, 14303]);
  assert.ok(one.body.lines[0].when.endsWith('(8 classes)') && one.body.lines[0].offCents === 0 && one.body.lines[0].offWords === null);
  const cart = { children: [five([early]), kid([late], { ref: 'b', first: 'Avery', birthDate: `${Number(day(21).slice(0, 4)) - 10}-02-03` })] };
  const two = await quote(cart);
  assert.deepEqual([two.body.subtotalCents, two.body.cardFeeCents, two.body.totalCents, two.body.lines.map((line: any) => [line.listCents, line.cents, line.offCents])], [29800, 864, 30664, [[13900, 13900, 0], [15900, 15900, 0]]]);
  assert.ok(!/sibling/i.test(JSON.stringify(two.body)));
  const paid = await pay(cart);
  assert.deepEqual([paid.status, paid.body.status, gateway.sent.length], [200, 'paid', 1], JSON.stringify(paid.body));
  assert.deepEqual([await taken(early), await taken(late)], [1, 1]);
  assert.deepEqual((await spots()).map(row => [row.first_name, row.paid_how, row.status]), [['Avery', 'card', 'on'], ['Riley', 'card', 'on']].sort());
  const lines = (await ledger()).filter(line => line.entry_type === 'payment');
  assert.deepEqual(lines.map(line => [line.kind, Number(line.amount_cents)]).sort(), [['gn_classes', 13900], ['gn_classes', 15900]]);
  assert.ok(lines.every(line => /\(8 classes\)/.test(line.description)), lines[0].description);
  assert.match(paid.body.confirmation.refundText ?? JSON.stringify(paid.body.confirmation), /24 hours or more before the first class/);
  // Every class day goes along, so the calendar of the family gets one event for each class.
  const booked = paid.body.confirmation.children.flatMap((child: any) => child.places);
  assert.deepEqual(booked.map((place: any) => [place.kind, place.classDates.length, place.classDates[0] === place.from, place.classDates.at(-1) === place.to]), [['movement_academy', 8, true, true], ['movement_academy', 8, true, true]]);
  // The private page of the family reads the class.
  const page = await family(familyCode(paid));
  assert.equal(page.status, 200);
  assert.ok(/\(8 classes\)/.test(JSON.stringify(page.body)) && !/free credit for a future date/.test(JSON.stringify(page.body.children ?? page.body)));
});

test('ages: the website keeps to the ages of the class, a 4-year-old fits a class for 4 to 5, and the desk can add anybody', async () => {
  const little = await addClass({ name: 'Ages 4 to 5', minAge: 4, maxAge: 5 }), big = await addClass({ name: 'Ages 8 to 12', start: '19:15', end: '20:00', minAge: 8, maxAge: 12 });
  const year = Number(day(21).slice(0, 4));
  const four = kid([little], { first: 'Uma', birthDate: `${year - 5}-12-30` });
  assert.equal((await quote({ children: [four] })).status, 200);
  assert.equal((await pay({ children: [four] })).body.status, 'paid');
  const old = await pay({ children: [kid([little], { first: 'Kai', birthDate: `${year - 7}-01-02` })], expectedTotalCents: 14303 });
  assert.deepEqual(code(old), [400, 'bad_age']);
  assert.match(old.body.error.message, /Ages 4 to 5 is for ages 4 to 5\. Kai is \d on the day of the first class\./);
  assert.deepEqual(code(await pay({ children: [kid([big], { first: 'Kai', birthDate: `${year - 7}-01-02` })], expectedTotalCents: 14303 })), [400, 'bad_age']);
  assert.equal(gateway.sent.length, 1);
  // At the desk the ages are only said, never refused.
  const desk = await deskPay(front, [kid([big], { first: 'Kai', birthDate: `${year - 7}-01-02` })]);
  assert.deepEqual([desk.status, desk.body.status], [200, 'paid'], JSON.stringify(desk.body));
  assert.equal(await taken(big), 1);
});

test('online booking closes at the first class, and the desk still adds a child until the last class, at the full price', async () => {
  // Its first class was at midnight today, so it runs whatever the time is now.
  const running = await addClass({ from: 0, start: '00:00', end: '00:30' }), over = await addClass({ from: -70, name: 'Last term' }), next = await addClass({ from: 1, name: 'Starts tomorrow', start: '19:15', end: '20:00' });
  assert.deepEqual((await open()).sessions.map((row: any) => row.sessionId), [next]);
  assert.deepEqual(code(await pay({ children: [five([running])], expectedTotalCents: 14303 })), [409, 'not_open']);
  const quoted = await ask(front, 'POST', `${STAFF}/orders/quote`, deskCart([five([running])]));
  assert.deepEqual([quoted.status, quoted.body.subtotalCents, quoted.body.totalCents], [200, 13900, 14303], JSON.stringify(quoted.body));
  const paid = await deskPay(front, [five([running])]);
  assert.deepEqual([paid.status, paid.body.status, await taken(running)], [200, 'paid', 1], JSON.stringify(paid.body));
  // In its fourth week it is the same.
  await pool.query(`update gn_session_days set on_day = on_day - 21 where session_id = $1`, [running]);
  assert.equal((await deskPay(front, [five([running], { first: 'Sam' })])).body.status, 'paid');
  assert.deepEqual(code(await ask(front, 'POST', `${STAFF}/orders/quote`, deskCart([five([over])]))), [409, 'not_open']);
});

test('online booking is open until the first class starts, then closed, and the camps and nights keep the day before', async () => {
  await pool.query(`update gn_settings set book_weeks_on = false, book_days_on = false`);
  const id = await addClass();
  await startsIn(id, 2);
  assert.deepEqual((await open()).sessions.map((row: any) => row.sessionId), [id], 'two hours before the first class it is still on the website');
  assert.equal((await switches()).goninjaW.movement_academy, true);
  assert.equal((await roster(id)).session.notBegun, true);
  assert.equal((await pay({ children: [five([id])] })).body.status, 'paid');
  // A manager can still close it for the website and open it again on that day.
  const site = (to: boolean) => ask(owner, 'POST', `${STAFF}/sessions/${id}/booking`, { open: to });
  assert.deepEqual([(await site(false)).body.session.bookOpen, (await site(true)).body.session.bookOpen], [false, true]);
  // The first class began a few minutes ago.
  await startsIn(id, -0.1);
  assert.deepEqual([(await open()).on, (await open()).sessions], [false, []]);
  assert.equal((await switches()).goninjaW.movement_academy, false);
  assert.equal((await roster(id)).session.notBegun, false);
  assert.deepEqual(code(await quote({ children: [five([id], { first: 'Sam' })] })), [409, 'booking_off']);
  assert.deepEqual(code(await pay({ children: [five([id], { first: 'Sam' })], expectedTotalCents: 14303 })), [409, 'booking_off']);
  // With another class still open the program is on, and the one that began is refused by itself.
  const next = await addClass({ name: 'Starts later', start: '19:15', end: '20:00' });
  assert.deepEqual((await open()).sessions.map((row: any) => row.sessionId), [next]);
  assert.deepEqual(code(await pay({ children: [five([id], { first: 'Sam' })], expectedTotalCents: 14303 })), [409, 'not_open']);
  assert.equal(gateway.sent.length, 1, 'no card was asked after the start');
  await site(false);
  assert.deepEqual(code(await site(true)), [409, 'over']);
  // The desk still books a child into the running class.
  assert.equal((await deskPay(front, [five([id], { first: 'Sam' })])).body.status, 'paid');
  assert.equal(await taken(id), 2);
});

test('what counts as open, minute by minute: a class until its start time in Wisconsin, a camp week or a night until the day before', async () => {
  await pool.query(`update gn_settings set book_weeks_on = true, book_nights_on = true`);
  const first = day(21);
  await addClass({ from: 21 });                                       // 6:00 PM
  await addClass({ from: 21, name: 'No time yet', start: null as never, end: null as never });
  await addWeek({ on: first });                                       // 7:45 AM
  await addWeek({ kind: 'parent_night_out', name: 'Parent Night Out', on: first });
  const count = async (dayOf: string, time: string) => { const now = chicagoInstant(dayOf, time), n = await openDates(pool, 'goninjaW', chicagoToday(now), now); return [n.movement_academy, n.summer_week, n.parent_night_out]; };
  assert.deepEqual(await count(plusDays(first, -1), '23:59'), [2, 1, 1]);
  assert.deepEqual(await count(first, '00:00'), [1, 0, 0], 'the camp and the night closed with the day before, and so did the class without a time');
  assert.deepEqual(await count(first, '17:59'), [1, 0, 0]);
  assert.deepEqual(await count(first, '18:00'), [0, 0, 0]);
  assert.deepEqual(await count(plusDays(first, 1), '09:00'), [0, 0, 0]);
});

test('a child carried over from GymDesk is on the list and counts toward the limit', async () => {
  const id = await addClass({ spots: 2 });
  await carriedOver(id);
  assert.deepEqual([await taken(id), (await open()).sessions[0].left, (await open()).sessions[0].full], [1, 1, false]);
  const row = await rowOf(id, 'Quinn');
  assert.deepEqual([row.paid.how, row.paid.cents, row.rule.cents, row.rule.credit], ['gymdesk', 13900, 0, false]);
  assert.equal(row.paid.note, '', 'the list says "Paid in GymDesk" once: the note does not repeat it');
  assert.equal((await pay({ children: [five([id])] })).body.status, 'paid');
  assert.deepEqual([await taken(id), (await open()).sessions[0].full, (await open()).sessions[0].words], [2, true, 'Full.']);
  const full = await pay({ children: [five([id], { first: 'Sam' })], expectedTotalCents: 14303 });
  assert.ok(full.status === 409 && /charged/.test(full.body.error.message), JSON.stringify(full.body));
  assert.equal(gateway.sent.length, 1);
});

test('the last spot is sold once: two families press Pay at the same moment, one is booked and one card is asked', async () => {
  const id = await addClass({ spots: 10 });
  for (let i = 0; i < 9; i += 1) await carriedOver(id, `Carried${i}`);
  assert.deepEqual([(await open()).sessions[0].left, (await open()).sessions[0].full], [1, false]);
  const other = { name: 'Casey Sample', email: 'casey@example.test', phone: '608-555-0177' };
  const both = await Promise.all([
    pay({ children: [five([id])], expectedTotalCents: 14303 }),
    pay({ children: [five([id], { first: 'Sam', last: 'Other' })], buyer: other, expectedTotalCents: 14303 }),
  ]);
  settleAll();
  assert.deepEqual(both.map(reply => reply.body.status === 'paid').sort(), [false, true], JSON.stringify(both.map(reply => reply.body)));
  const lost = both.find(reply => reply.body.status !== 'paid')!;
  assert.ok(lost.status === 409 && lost.body.error.code === 'full' && /nothing was charged/i.test(lost.body.error.message), JSON.stringify(lost.body));
  assert.ok(!/Carried|Example|dana/i.test(JSON.stringify(lost.body)), 'and it does not say who has the spots');
  assert.equal(gateway.sent.length, 1);
  assert.deepEqual([await taken(id), (await open()).sessions[0].full], [10, true]);
  // The desk cannot go over the limit either, with a card or by hand.
  assert.deepEqual(code(await ask(front, 'POST', `${STAFF}/orders/quote`, deskCart([five([id], { first: 'Lee' })]))), [409, 'full']);
  const byHand = await ask(front, 'POST', `${STAFF}/sessions/${id}/kids`, { key: newKey(), new: { first: 'Lee', last: 'Sample', birthDate: '2021-02-03', parentName: 'Pat Sample', parentPhone: '608-555-0188' } });
  assert.deepEqual(code(byHand), [409, 'full'], JSON.stringify(byHand.body));
});

test('a child carried over from GymDesk: no staff action writes a card refund, whatever the clock says', async () => {
  const id = await addClass(), other = await addClass({ name: 'Another class', start: '19:15', end: '20:00' });
  await carriedOver(id);
  const owed = async () => (await pool.query(`select count(*)::int as n from gn_spots where refund_due_cents is not null`)).rows[0].n;
  // Moved to another class: the note goes along, and nothing is owed.
  const row = await rowOf(id, 'Quinn');
  const moved = await ask(owner, 'POST', `${STAFF}/spots/${row.spotId}/move`, { version: row.version, sessionId: other });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual([moved.body.row.paid.how, moved.body.row.paid.cents, moved.body.difference], ['gymdesk', 13900, null]);
  assert.deepEqual([await taken(id), await taken(other)], [0, 1]);
  // Taken off in time, with "give everything back": the words say where, and no refund is written down.
  const there = await rowOf(other, 'Quinn');
  assert.match(there.rule.words, /It was not paid here, so give it back where it was paid/);
  const off = await ask(owner, 'POST', `${STAFF}/spots/${there.spotId}/remove`, { version: there.version, reason: 'Family moved away', giveBack: 'all' });
  assert.deepEqual([off.status, off.body.refund, off.body.credit], [200, null, null], JSON.stringify(off.body));
  assert.equal(await owed(), 0);
  // It cannot be put back as a card payment, and there is no credit for it.
  const gone = (await roster(other)).off[0];
  assert.deepEqual([gone.canPutBack, gone.canGiveCredit, gone.refund], [false, false, null]);
  assert.deepEqual(code(await ask(owner, 'POST', `${STAFF}/spots/${gone.spotId}/back`, { version: gone.version })), [409, 'not_paid']);
  // We cancel the class after a late take-off: the page asks, and "give the money back" is refused for it.
  const late = await addClass({ name: 'Late class', start: '17:00', end: '17:30' });
  await carriedOver(late, 'Robin');
  await startsIn(late, 3);
  const robin = await rowOf(late, 'Robin');
  assert.deepEqual([robin.rule.cents, robin.rule.credit], [0, false]);
  assert.equal((await ask(owner, 'POST', `${STAFF}/spots/${robin.spotId}/remove`, { version: robin.version, reason: 'Sick' })).status, 200);
  assert.equal((await ask(owner, 'POST', `${STAFF}/sessions/${late}/cancel`, { reason: 'Coach is away' })).status, 200);
  const asked = (await attention()).canceled;
  assert.deepEqual(asked.map((one: any) => [one.child, one.paidHow, one.leftCents]), [['Robin Example', 'gymdesk', 0]]);
  assert.match(asked[0].words, /paid in GymDesk, so money goes back there/);
  assert.deepEqual(code(await ask(owner, 'POST', `${STAFF}/spots/${asked[0].spotId}/canceled`, { version: asked[0].version, giveBack: true })), [409, 'not_paid']);
  assert.equal((await ask(owner, 'POST', `${STAFF}/spots/${asked[0].spotId}/canceled`, { version: asked[0].version, giveBack: false })).status, 200);
  assert.equal(await owed(), 0);
  assert.equal(gateway.sent.length, 0);
  assert.equal((await ledger()).length, 0, 'and nothing of it is CRM income');
});

test('migration 305 and its undo on a database that already has camps, prices and sign-ups', async () => {
  const sql = (name: string) => readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8');
  const week = await addWeek();
  assert.equal((await pay({ children: [kid([week])] })).body.status, 'paid');
  settleAll();
  const counts = async () => (await pool.query(`select (select count(*) from gn_sessions)::int as dates, (select count(*) from gn_spots where status = 'on')::int as spots, (select count(*) from gn_prices)::int as prices, (select count(*) from gn_price_steps)::int as steps, (select count(*) from gn_orders)::int as orders`)).rows[0];
  const before = await counts();
  await pool.query(`update gn_settings set book_academy_on = false`);
  try {
    await pool.query(sql('undo/305_gn_movement_academy.sql'));
    const columns = (await pool.query(`select count(*)::int as n from information_schema.columns where (table_name = 'gn_settings' and column_name = 'book_academy_on') or (table_name = 'gn_sessions' and column_name in ('min_age', 'max_age'))`)).rows[0].n;
    assert.equal(columns, 0);
    assert.equal((await pool.query(`select count(*)::int as n from schema_migrations where name = '305_gn_movement_academy.sql'`)).rows[0].n, 0);
    await assert.rejects(pool.query(`insert into gn_sessions (location_id, kind, name) values ('goninjaW', 'movement_academy', 'No')`), (err: any) => err.constraint === 'gn_sessions_kind_check');
    assert.deepEqual(await counts(), before, 'no record was touched');
    // This Worker on the database from before: camps answer as ever, and Movement Academy is simply off.
    assert.deepEqual((await switches()).goninjaW, { summer_week: true, no_school_day: false, parent_night_out: false, movement_academy: false });
    assert.deepEqual((await open('')).sessions.map((row: any) => [row.sessionId, row.minAge, row.maxAge]), [[week, 6, null]]);
    assert.equal((await roster(week)).kids.length, 1);
    // A second undo changes nothing.
    await pool.query(sql('undo/305_gn_movement_academy.sql'));
  } finally {
    await pool.query('rollback').catch(() => {});
    await pool.query(sql('305_gn_movement_academy.sql'));
    await pool.query(`insert into schema_migrations (name) values ('305_gn_movement_academy.sql') on conflict do nothing`);
  }
  assert.deepEqual(await counts(), before);
  assert.deepEqual((await pool.query(`select book_academy_on, book_weeks_on from gn_settings where location_id = 'goninjaW'`)).rows[0], { book_academy_on: false, book_weeks_on: true }, 'off again after it is applied anew');
  assert.deepEqual((await pool.query(`select min_age, max_age from gn_sessions where id = $1`, [week])).rows[0], { min_age: null, max_age: null });
});

test('taking a child off: everything back until 24 hours before the first class, then nothing, and never a free credit', async () => {
  const id = await addClass();
  assert.equal((await pay({ children: [five([id])] })).body.status, 'paid');
  settleAll();
  await startsIn(id, 26);
  const early = (await rowOf(id)).rule;
  assert.deepEqual([early.cents, early.credit], [14303, false]);
  await startsIn(id, 22);
  const row = await rowOf(id);
  assert.deepEqual([row.rule.cents, row.rule.credit], [0, false]);
  assert.match(row.rule.words, /less than 24 hours, so there is no refund and no credit/);
  const off = (giveBack?: string) => ask(owner, 'POST', `${STAFF}/spots/${row.spotId}/remove`, { version: row.version, reason: 'Family trip', giveBack });
  const credit = await off('credit');
  assert.deepEqual(code(credit), [400, 'bad_refund']);
  assert.equal(credit.body.error.message, 'Movement Academy has no credits. Nothing was saved.');
  const plain = await takeOff(id);
  assert.deepEqual([plain.status, plain.body.credit, plain.body.refund.cents], [200, null, 0], JSON.stringify(plain.body));
  const gone = (await roster(id)).off[0];
  assert.equal(gone.canGiveCredit, false);
  const give = await ask(owner, 'POST', `${STAFF}/credits`, { spotId: gone.spotId, version: gone.version, reason: 'Was sick' });
  assert.ok(give.status >= 400 && /no credits/.test(give.body.error.message), JSON.stringify(give.body));
  assert.equal((await pool.query(`select count(*)::int as n from gn_credits`)).rows[0].n, 0);
  // Early, the whole payment goes back with the rule.
  const next = await addClass({ name: 'Another class', start: '19:15', end: '20:00' });
  assert.equal((await pay({ children: [five([next], { first: 'Sam' })] })).body.status, 'paid');
  const back = await takeOff(next, 'Sam');
  assert.deepEqual([back.status, back.body.refund.cents, back.body.credit], [200, 14303, null], JSON.stringify(back.body));
});

test('staff add a class: weekly for N weeks, its ages, limit and price, two on one day at other times, and the limits of a camp stay', async () => {
  assert.deepEqual(code(await add(front, { days: weekly(21, 8) })), [403, 'forbidden']);
  const made = await add(owner, { days: weekly(21, 8), minAge: 5, maxAge: 6, spots: 10, priceCents: 13900 });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const s = made.body.session;
  assert.deepEqual([s.kind, s.days.length, s.minAge, s.maxAge, s.spots, s.ownPriceCents, s.priceCents, s.bookOpen, s.from, s.to], ['movement_academy', 8, 5, 6, 10, 13900, 13900, false, day(21), plusDays(day(21), 49)]);
  // The same first day at another time is another class. The same time is the same class.
  const second = await add(owner, { name: 'Ages 6 to 7, later class', days: weekly(21, 8, '18:30', '19:00'), minAge: 6, maxAge: 7, spots: 10, priceCents: 13900 });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  const twice = await add(owner, { name: 'Again', days: weekly(21, 8), spots: 10 });
  assert.deepEqual(code(twice), [409, 'date_exists']);
  assert.match(twice.body.error.message, /starts on that day at that time/);
  // Up to 16 classes within 20 weeks.
  assert.deepEqual(code(await add(owner, { name: 'No number', days: weekly(22, 16) })), [400, 'bad_spots'], 'a class never takes the 40 spots of a camp by itself');
  assert.equal((await add(owner, { name: 'Long', days: weekly(22, 16), spots: 12 })).status, 201);
  assert.deepEqual(code(await add(owner, { name: 'Too many', days: weekly(23, 17) })), [400, 'bad_date']);
  assert.deepEqual(code(await add(owner, { name: 'Too far apart', days: [{ on: day(24), start: '18:00', end: '18:30' }, { on: plusDays(day(24), 147), start: '18:00', end: '18:30' }] })), [400, 'bad_date']);
  assert.deepEqual(code(await add(owner, { name: 'Bad ages', days: weekly(25, 8), minAge: 9, maxAge: 8 })), [400, 'bad_age']);
  assert.deepEqual(code(await add(owner, { name: 'Bad price', days: weekly(25, 8), priceCents: 50 })), [400, 'bad_price']);
  // A camp is still 10 days within two weeks, one for a day, and takes no ages or price here.
  const camp = (body: Record<string, unknown>) => ask(owner, 'POST', `${STAFF}/sessions`, { key: newKey(), locationId: 'goninjaW', kind: 'no_school_day', name: 'No School Day Camp', ...body });
  assert.deepEqual(code(await camp({ days: weekly(30, 3, '08:00', '16:00') })), [400, 'bad_date']);
  const dayCamp = await camp({ days: [{ on: day(30), start: '08:00', end: '16:00' }], minAge: 4, maxAge: 5, spots: 3, priceCents: 100 });
  assert.deepEqual([dayCamp.status, dayCamp.body.session.minAge, dayCamp.body.session.spots, dayCamp.body.session.ownPriceCents], [201, null, 40, null]);
  assert.deepEqual(code(await camp({ days: [{ on: day(30), start: '09:00', end: '16:00' }] })), [409, 'date_exists']);
  // The list says where this login may set a price, and the ages can be changed later.
  const list = await ask(owner, 'GET', `${STAFF}/sessions?kind=movement_academy`);
  assert.deepEqual([list.body.sessions.length, list.body.may.price.includes('goninjaW'), (await ask(front, 'GET', `${STAFF}/sessions`)).body.may.price], [3, true, []]);
  const edit = await ask(owner, 'PATCH', `${STAFF}/sessions/${s.id}`, { was: { name: s.name, days: s.days }, name: s.name, start: '18:00', end: '18:30', minAge: 4, maxAge: 6 });
  assert.deepEqual([edit.status, edit.body.session.minAge, edit.body.session.maxAge, edit.body.session.days.length], [200, 4, 6, 8], JSON.stringify(edit.body));
  const kept = await ask(owner, 'PATCH', `${STAFF}/sessions/${s.id}`, { was: { name: s.name, days: s.days }, name: 'Ages 4 to 6', start: '18:00', end: '18:30' });
  assert.deepEqual([kept.body.session.name, kept.body.session.minAge, kept.body.session.maxAge], ['Ages 4 to 6', 4, 6], 'a page that sends no ages changes none');
});

test('the staff side of booking: each class has its own price, only an owner turns it on, and a class needs a price to open', async () => {
  await pool.query(`update gn_settings set book_academy_on = false`);
  const id = await addClass({ cents: null, open: false });
  const booking = async (who = owner) => (await ask(who, 'GET', `${STAFF}/booking?locationId=goninjaW`)).body;
  const program = async () => (await booking()).programs.find((row: any) => row.kind === 'movement_academy');
  assert.deepEqual([(await program()).name, (await program()).ownPrices, (await program()).on, (await program()).canTurnOn], ['Movement Academy', true, false, false]);
  assert.match((await program()).refundWords, /24 hours or more before the first class/);
  assert.equal((await booking()).programs.find((row: any) => row.kind === 'summer_week').ownPrices, false);
  assert.deepEqual(code(await ask(owner, 'PUT', `${STAFF}/prices`, { locationId: 'goninjaW', kind: 'movement_academy', prices: [{ from: null, cents: 13900 }], early: [] })), [400, 'bad_kind']);
  assert.deepEqual(code(await ask(owner, 'POST', `${STAFF}/sessions/${id}/booking`, { open: true })), [409, 'no_price']);
  const turn = (who: string, on = true) => ask(who, 'PUT', `${STAFF}/booking`, { locationId: 'goninjaW', on: { movement_academy: on } });
  assert.deepEqual(code(await turn(owner)), [409, 'no_dates']);
  assert.deepEqual(code(await ask(owner, 'POST', `${STAFF}/sessions/${id}/price`, { cents: 13900, afterSchoolCents: 5000, was: { cents: null, afterSchoolCents: null } })), [400, 'bad_price']);
  const priced = await ask(owner, 'POST', `${STAFF}/sessions/${id}/price`, { cents: 13900, afterSchoolCents: null, was: { cents: null, afterSchoolCents: null } });
  assert.deepEqual([priced.status, priced.body.session.ownPriceCents], [200, 13900], JSON.stringify(priced.body));
  assert.equal((await ask(lead, 'POST', `${STAFF}/sessions/${id}/booking`, { open: true })).body.session.bookOpen, true);
  assert.deepEqual(code(await turn(lead)), [403, 'forbidden']);
  const on = await turn(owner);
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.deepEqual([(await program()).on, (await program()).live, (await switches()).goninjaW.movement_academy, (await switches()).goninjaW.summer_week], [true, true, true, false]);
  assert.equal((await turn(owner, false)).status, 200);
  assert.equal((await switches()).goninjaW.movement_academy, false);
  assert.equal(TODAY.length, 10);
});
