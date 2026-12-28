/**
 * Payments can be on a login at one Go Ninja location and not at the other. Every camp path that shows
 * or moves money asks for them at the location it is about. Invented families, a pretend payment company.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { allowRefunds, gateway, login, pool } from './money-desk.ts';
import {
  addWeek, afterSchoolStudent, ask, clearCamps, closeCamps, code, kid, later, ledger, newKey, night, openCamps, orderRow, owner, pay, roster, rowOf, spots, STAFF, taken, takeOff, token,
} from './camps-desk.ts';

before(() => openCamps('crm_camp_money_wall'));
after(closeCamps);
beforeEach(async () => { await clearCamps(); await allowRefunds(); });

const both = { locationIds: ['goninjaW', 'goninjaV'] };
/** Two managers and a desk login at both locations. Payments are on them only in Verona, or nowhere. */
const manager = login({ ...both, email: 'wall-lead@example.test', platformRole: 'school_lead', canFinance: true, moneySchools: ['goninjaV'] });
const desk = login({ ...both, email: 'wall-front@example.test', platformRole: 'front_desk', moneySchools: ['goninjaV'] });
const nowhere = login({ ...both, email: 'wall-none@example.test', platformRole: 'school_lead', moneySchools: [] });
const NO = [403, 'no_money_here'];
const booking = (who: string, at: string) => ask(who, 'GET', `${STAFF}/booking?locationId=${at}`);
/** Every key in the answer, at any depth, that has a value. */
function keysOf(value: any, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach(one => keysOf(one, out));
  else if (value && typeof value === 'object') for (const [key, one] of Object.entries(value)) { if (one !== null && one !== undefined && !(Array.isArray(one) && !one.length)) out.add(key); keysOf(one, out); }
  return out;
}
const MONEY = ['listCents', 'priceCents', 'ownPriceCents', 'ownAfterSchoolCents', 'paidCents', 'cents', 'refundCents', 'totalCents', 'payment', 'paid', 'refund', 'rule', 'familyLink', 'invoiceNumber', 'paymentRef', 'prices', 'early', 'cardFee', 'creditId'];
const noMoney = (body: any, what: string) => assert.deepEqual(MONEY.filter(key => keysOf(body).has(key)), [], what);

test('the Prices and booking part: the switches and what was typed about pickup stay, prices and payments do not', async () => {
  const at = await addWeek(), there = await addWeek({ locationId: 'goninjaV' });
  await pay({ children: [kid([at])] });
  for (const who of [manager, nowhere, desk]) {
    const seen = await booking(who, 'goninjaW');
    assert.equal(seen.status, 200);
    noMoney({ ...seen.body, may: null }, 'booking');
    assert.deepEqual([seen.body.may.paid, seen.body.may.prices, seen.body.may.book, seen.body.may.special, seen.body.may.switches], [false, false, false, false, false]);
    assert.deepEqual(['beingChecked', 'withoutPlace', 'movesAsked', 'refundsOwed', 'moneyBack', 'canceled'].flatMap(key => seen.body.attention[key]), []);
    assert.equal(seen.body.programs.find((one: any) => one.kind === 'summer_week').on, true);
  }
  const verona = (await booking(manager, 'goninjaV')).body;
  assert.deepEqual([verona.may.paid, verona.may.prices, verona.programs[0].prices.length > 0, !!verona.cardFee], [true, true, true, true], 'at the location where the login has payments nothing is missing');
  assert.equal((await ask(manager, 'POST', `${STAFF}/sessions/${there}/price`, { cents: 25000, afterSchoolCents: null, was: { cents: null, afterSchoolCents: null } })).status, 200);
});

test('the list of dates and the list of children: no price, no payment, and no family link', async () => {
  const at = await addWeek(), there = await addWeek({ locationId: 'goninjaV' });
  await pay({ children: [kid([at])] });
  const all = (await ask(manager, 'GET', `${STAFF}/sessions`)).body.sessions;
  noMoney(all.filter((one: any) => one.locationId === 'goninjaW'), 'the dates of Waunakee');
  assert.equal(all.find((one: any) => one.id === there).listCents, 28900);
  for (const who of [manager, desk]) {
    const list = await roster(at, who);
    assert.equal(list.kids.length, 1);
    noMoney({ session: list.session, kids: list.kids, off: list.off }, 'the list');
    assert.deepEqual([list.kids[0].kid.first, list.kids[0].kid.allergies.length > 0], ['Riley', true], 'safety facts are for everybody');
  }
  assert.equal((await roster(at)).kids[0].paid.how, 'card', 'an owner sees it');
});

test('nothing about money can be pressed at that location, and nothing is written', async () => {
  const at = await addWeek({ kind: 'no_school_day' }), next = await addWeek({ kind: 'no_school_day', from: 61 });
  const paid = await pay({ children: [kid([at])] });
  const order = await orderRow(paid.key), row = await rowOf(at), itemId = row.payment.itemId;
  const cart = { locationId: 'goninjaW', key: newKey(), buyer: { name: 'Lee Sample', email: 'lee@example.test', phone: '608-555-0188' }, children: [kid([next], { first: 'Sam' })], agreed: true, opaqueData: token, expectedTotalCents: 7203 };
  const before = JSON.stringify([await spots(), await ledger()]), charged = gateway.moneySent().length;
  const presses: [string, string, unknown?][] = [
    ['PUT', 'prices', { locationId: 'goninjaW', kind: 'no_school_day', prices: [{ from: null, cents: 100, afterSchoolCents: null }], early: [], was: '' }],
    ['POST', `sessions/${at}/price`, { cents: 100, afterSchoolCents: null, was: { cents: null, afterSchoolCents: null } }],
    ['GET', 'pay-config?locationId=goninjaW'],
    ['POST', 'orders/quote', cart], ['POST', 'orders', cart],
    ['GET', `orders/${paid.key}`],
    ['POST', `orders/${order.id}/place`, { itemId, sessionId: next }],
    ['POST', `moves/${itemId}/done`, { note: '' }],
    ['POST', `spots/${row.spotId}/move`, { version: row.version, sessionId: next, note: '' }],
    ['POST', `spots/${row.spotId}/keep`, {}],
    ['POST', `spots/${row.spotId}/canceled`, { giveBack: true }],
    ['POST', `spots/${row.spotId}/back`, { sessionId: at }],
    ['POST', `spots/${row.spotId}/remove`, { version: row.version, reason: 'Family trip', giveBack: 'all' }],
    ['POST', `spots/${row.spotId}/remove`, { version: row.version, reason: 'Family trip', giveBack: 'credit' }],
    ['PATCH', `spots/${row.spotId}`, { version: row.version, paidHow: 'gymdesk', paidCents: 100, paidNote: '' }],
    ['POST', 'credits', { spotId: row.spotId, reason: 'Was sick' }],
  ];
  for (const who of [manager, nowhere]) for (const [method, path, body] of presses) assert.deepEqual(code(await ask(who, method, `${STAFF}/${path}`, body)), NO, `${method} ${path}`);
  assert.equal(JSON.stringify([await spots(), await ledger()]), before);
  assert.equal(gateway.moneySent().length, charged);
});

test('only an owner changes the switches, and an owner always has payments', async () => {
  assert.equal((await ask(manager, 'PUT', `${STAFF}/booking`, { locationId: 'goninjaW', on: { summer_week: false } })).status, 403);
  assert.deepEqual((await booking(owner, 'goninjaW')).body.may.paid, true);
});

test('a login without payments still takes a child off, by the usual rule, and hears nothing about money', async () => {
  const at = await addWeek(), paid = await pay({ children: [kid([at])] });
  assert.equal(paid.body.status, 'paid');
  const row = (await roster(at, desk)).kids[0];
  const off = await ask(desk, 'POST', `${STAFF}/spots/${row.spotId}/remove`, { version: row.version, reason: 'Family trip' });
  assert.deepEqual([off.status, off.body.refund, off.body.credit, await taken(at)], [200, null, null, 0]);
  noMoney(off.body, 'the answer');
  const owed = (await booking(owner, 'goninjaW')).body.attention.refundsOwed;
  assert.deepEqual(owed.map((one: any) => [one.child, one.refundCents]), [['Riley Sample', 30767]], 'the owner still sees what is owed');
});

test('free credits: only those of a location with payments, and only onto a date there', async () => {
  const from = await night(200), to = await night(400, { name: 'Next' }), verona = await night(400, { locationId: 'goninjaV', name: 'Verona night' });
  await pay({ children: [kid([from])] });
  await later(from, 20);
  await takeOff(from);
  const id = (await ask(owner, 'GET', `${STAFF}/credits`)).body.credits[0].id;
  for (const who of [manager, nowhere]) {
    assert.deepEqual((await ask(who, 'GET', `${STAFF}/credits`)).body.credits, []);
    for (const sessionId of [to, verona]) assert.deepEqual(code(await ask(who, 'POST', `${STAFF}/credits/${id}/use`, { sessionId })), NO);
    assert.deepEqual(code(await ask(who, 'POST', `${STAFF}/credits/${id}/end`, { reason: 'Family trip', money: false })), NO);
  }
  // A Verona credit is theirs, and a Waunakee date is not a place to use it.
  await pool.query(`update gn_credits set location_id = 'goninjaV' where id = $1`, [id]);
  const mine = (await ask(manager, 'GET', `${STAFF}/credits`)).body;
  assert.deepEqual([mine.credits.length, mine.dates.map((one: any) => one.locationId)], [1, ['goninjaV']]);
  assert.deepEqual(code(await ask(manager, 'POST', `${STAFF}/credits/${id}/use`, { sessionId: to })), NO);
  assert.equal((await ask(manager, 'POST', `${STAFF}/credits/${id}/use`, { sessionId: verona })).status, 201);
});

test('the page of a student: the date is there, and how it was paid is not', async () => {
  const memberId = await afterSchoolStudent(), at = await addWeek(), there = await addWeek({ locationId: 'goninjaV' });
  for (const id of [at, there]) assert.equal((await ask(owner, 'POST', `${STAFF}/sessions/${id}/kids`, { key: newKey(), memberId, paidHow: 'gymdesk', paidCents: 29900, paidNote: '' })).status, 201);
  const seen = (await ask(manager, 'GET', `${STAFF}/kids/spots?memberId=${memberId}`)).body;
  assert.deepEqual(seen.spots.map((one: any) => [one.sessionId, one.paid?.how ?? null]).sort(), [[at, null], [there, 'gymdesk']].sort());
});

test('canceling a date: a manager without payments may, and the answer has no money', async () => {
  const at = await addWeek({ kind: 'no_school_day' });
  await pay({ children: [kid([at])] });
  const row = (await roster(at, manager)).kids[0];
  assert.equal((await ask(manager, 'POST', `${STAFF}/spots/${row.spotId}/remove`, { version: row.version, reason: 'Family trip' })).status, 200);
  const done = await ask(manager, 'POST', `${STAFF}/sessions/${at}/cancel`, { reason: 'Snow' });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual([done.body.creditsBack, done.body.toLookAt], [0, 0]);
  noMoney(done.body, 'the answer');
});

test('one child on a list twice: the line that was closed gives no free credit', async () => {
  const at = await night(200);
  await pay({ children: [kid([at])] });
  const { kid: one } = await rowOf(at);
  const again = (await pool.query(`insert into gn_kids (location_id, first_name, last_name) values ('goninjaW', 'Riley', 'Sample') returning id::text as id`)).rows[0].id;
  await pool.query(`insert into gn_spots (session_id, kid_id, paid_how, paid_cents) values ($1, $2, 'gymdesk', 3500)`, [at, again]);
  const joined = await ask(owner, 'POST', `${STAFF}/kids/same`, { one: { kidId: one.kidId }, other: { kidId: again }, same: true });
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  const { kids, off } = await roster(at);
  assert.deepEqual([kids.length, off.map((line: any) => [line.reason, line.canGiveCredit])], [1, [['The same child was on this list twice.', false]]]);
  assert.deepEqual(code(await ask(owner, 'POST', `${STAFF}/credits`, { spotId: off[0].spotId, version: off[0].version, reason: 'Was sick' })), [409, 'same_child_twice']);
  assert.equal((await pool.query('select count(*)::int as n from gn_credits')).rows[0].n, 0);
});
