/** Where a sale came from, party payments that did not go through, and party guests who want news. Real Postgres, a pretend Authorize.net. */
import { actorForRoute } from '../src/money-schools.ts';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { orderTags, sourceOf } from '../src/order-source.ts';
import { forgetUnfinished } from '../src/party-unfinished.ts';
import { handleWebRequests } from '../src/web-requests.ts';
import { addWeek, clearCamps, closeCamps, kid, openCamps, orderRow as campRow, pay as payCamp } from './camps-desk.ts';
import { gateway, pool } from './money-desk.ts';
import { addSlot, ask, BASE, clearParties, code, front, host, instructor, lead, lvlupLead, newKey, ops, orderRow, otherLead, owner, pay, TOTAL } from './party-desk.ts';

/** A test card number, put together here so that no file holds one. */
const DIGITS = '4' + '1'.repeat(15), SPACED = DIGITS.replace(/(\d{4})(?=\d)/g, '$1 ');
const turn = (name: string, on = true) => pool.query(`update crm_feature_flags set enabled = $2 where key = $1`, [name, on]);
before(() => openCamps('crm_order_source'));
after(closeCamps);
beforeEach(async () => {
  for (const table of ['web_requests', 'party_unfinished', 'lead_ad_attribution', 'leads']) await pool.query(`delete from ${table}`);
  await clearCamps(); await clearParties();
  gateway.answer = 'approve';
  for (const name of ['order_sources', 'party_unfinished', 'party_news']) await turn(name);
});

const sources = async (who = owner, more = '') => (await ask(who, 'GET', `/v1/web-requests/sources${more}`)).body;
const board = async (who = front) => (await ask(who, 'GET', `/v1/parties/board?locationId=goninjaW&from=2027-01-01&to=2027-01-31`)).body;

test('the source is read from the tags', () => {
  for (const [tags, source] of [[{}, 'website'], [{ gclid: 'a' }, 'google'], [{ fbclid: 'a' }, 'meta'], [{ utm_source: 'IG', gclid: 'x' }, 'meta'], [{ utm_source: 'Google' }, 'google'], [{ utm_source: 'spring-newsletter' }, 'spring-newsletter'], [{ utm_source: '<b>x</b>' }, 'b x b'], [{ utm_source: 'constructor' }, 'constructor'], [{ utm_campaign: 'c' }, 'website']] as const) {
    assert.equal(sourceOf(orderTags(tags)), source, JSON.stringify(tags));
  }
  assert.deepEqual(orderTags({ utm_source: ' a\u0000b ', utm_term: 'pat@example.test', utm_content: SPACED, utm_medium: { a: 1 }, fbp: 'fb.1', other: 'x' }), { utm_source: 'a b' });
  assert.equal(orderTags({ utm_campaign: 'x'.repeat(5000) }).utm_campaign.length, 200);
  for (const odd of [null, 'x', 5, ['a'], undefined]) assert.deepEqual(orderTags(odd), {});
});

test('a party payment with tags, without, and with a very long tag: the same price and the same answer', async () => {
  const answers = [];
  for (const [days, utm] of [[30, { utm_source: 'facebook', fbclid: 'abc' }], [31, undefined], [32, { utm_source: 'google', utm_campaign: 'y'.repeat(9000) }], [33, 'junk'], [34, { utm_content: DIGITS, cardNumber: DIGITS }]] as const) {
    const key = newKey(), done = await pay(await addSlot(days), { key, ...(utm === undefined ? {} : { utm }) });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const row = await orderRow(key);
    answers.push([Object.keys(done.body.confirmation).sort().join(), row.total_cents, row.source, Object.keys(row.utm).sort().join(), row.utm.utm_campaign?.length]);
  }
  const shape = answers[0][0], web = [shape, TOTAL.goninjaW, 'website', '', undefined];
  assert.deepEqual(answers, [[shape, TOTAL.goninjaW, 'meta', 'fbclid,utm_source', undefined], web, [shape, TOTAL.goninjaW, 'google', 'utm_campaign,utm_source', 200], web, web]);
  assert.deepEqual(gateway.moneySent().map(row => row.amount), Array(5).fill('307.67'));
  // The first press decides. The same press with other tags changes nothing.
  const key = newKey(), slotId = await addSlot(40);
  for (const utm_source of ['first', 'second']) await pay(slotId, { key, host: { ...host, email: 'twice@example.test' }, utm: { utm_source } });
  assert.equal((await orderRow(key)).source, 'first');
});

test('a problem while saving the tag never reaches the payment, and off saves nothing', async () => {
  const off = newKey();
  await turn('order_sources', false);
  assert.equal((await pay(await addSlot(30), { key: off, utm: { utm_source: 'facebook' } })).status, 200);
  assert.deepEqual([(await orderRow(off)).source, await sources()], [null, { on: false }]);
  await turn('order_sources');
  const real = pool as any, key = newKey();
  const broken = { connect: () => real.connect(), query: (sql: any, values: any) => (/set source =/.test(String(sql)) ? Promise.reject(new Error('gone')) : real.query(sql, values)) };
  assert.equal((await pay(await addSlot(31), { key, utm: { utm_source: 'facebook' } }, {}, broken)).status, 200);
  assert.deepEqual([(await orderRow(key)).source, (await orderRow(key)).status], [null, 'paid']);
});

test('a camp payment has its source too, also when the tag looks like a card number', async () => {
  const week = await addWeek();
  const done = await payCamp({ children: [kid([week])], utm: { gclid: DIGITS, utm_campaign: 'camp' } } as any);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const row = await campRow(done.key);
  assert.deepEqual([row.source, row.utm], ['google', { utm_campaign: 'camp', gclid: DIGITS }]);
});

test('one table: requests, bookings and money by source, for the locations and the money side of the login', async () => {
  await pay(await addSlot(30), { utm: { utm_source: 'facebook' } });
  await pay(await addSlot(31), {});
  await payCamp({ children: [kid([await addWeek()])], utm: { utm_source: 'fb' } } as any);
  gateway.answer = 'decline';
  await pay(await addSlot(32), { utm: { utm_source: 'facebook' } });
  const lead1 = (await pool.query(`insert into leads (location_id, guardian_name, source) values ('goninjaW', 'Jordan Sample', 'goninja.net') returning id`)).rows[0].id;
  for (const [n, attr] of [[1, { fbclid: 'x' }], [2, {}]] as const) await pool.query(`insert into web_requests (request_key, location_id, source, lead_id, name, attr, needs_call) values ($1, 'goninjaW', 'goninja.net', $2, 'Jordan Sample', $3, true)`, [`request-for-table-${n}`, lead1, attr]);
  const table = await sources();
  assert.deepEqual([table.on, table.days, table.rows], [true, 90, [
    { source: 'meta', label: 'Facebook and Instagram', requests: 1, parties: 1, camps: 1, moneyCents: 30767 * 2 }, { source: 'website', label: 'Website, no ad', requests: 1, parties: 1, camps: 0, moneyCents: 30767 }]]);
  // What went back is not counted as money.
  const paid = (await pool.query(`select p.* from manual_payments p join party_orders o on o.claim_key = p.claim_key where o.source = 'website'`)).rows[0];
  await pool.query(`insert into manual_payments (payment_ref, location_id, entry_type, status, method, method_label, amount_cents, refund_of, kind, paid_on, recorded_by) values (gen_random_uuid(), 'goninjaW', 'refund', 'paid', 'card', 'Visa', -10000, $1, $2, $3, 'owner@example.test')`, [paid.payment_ref, paid.kind, paid.paid_on]);
  assert.equal((await sources()).rows[1].moneyCents, 20767);
  assert.equal((await sources(owner, '?days=30&locationId=goninjaV')).rows.length, 0);
  assert.ok((await sources(lead)).rows.every((row: any) => row.moneyCents > 0));
  for (const who of [front, ops]) assert.ok((await sources(who)).rows.length === 2 && (await sources(who)).rows.every((row: any) => !('moneyCents' in row)));
  // Payments off at the location: the front of the site lets the list through, and the table has no money.
  const noMoney = { email: 'desk@example.test', role: 'staff', dashRole: 'lead', canFinance: true, locationIds: ['goninjaW', 'goninjaV'], moneySchools: ['goninjaV'] } as any;
  const at = ['v1', 'web-requests', 'sources'], here = new URLSearchParams('locationId=goninjaW');
  assert.equal(actorForRoute('GET', at, noMoney, here), noMoney);
  const { rows } = (await handleWebRequests({ method: 'GET', parts: at, search: here, actor: noMoney, pool: pool as any })).body as any;
  assert.deepEqual([rows.length, rows.some((row: any) => 'moneyCents' in row)], [2, false]);
  assert.deepEqual([(await sources(lvlupLead)), (await sources(otherLead)).rows, code(await ask(instructor, 'GET', '/v1/web-requests/sources'))], [{ on: false }, [], [403, 'forbidden']]);
});

// --- not finished --------------------------------------------------------------------------------------

const kept = async () => (await pool.query(`select * from party_unfinished order by created_at`)).rows;

test('a declined card is one row for the desk, a second try is the same row, and paying clears it', async () => {
  const slotId = await addSlot(30);
  gateway.answer = 'decline';
  const no = await pay(slotId);
  assert.deepEqual([no.status, no.body.error.code], [402, 'charge_declined']);
  await pay(slotId, { host: { ...host, email: 'Jordan@Example.test' } });
  const list = (await board()).notFinished;
  assert.deepEqual(list.map((row: any) => [row.name, row.phone, row.email, row.wanted.time, row.why, row.tries]), [['Jordan Sample', '(608) 555-0123', 'jordan@example.test', '13:00', 'declined', 2]]);
  assert.ok(!/card|visa|1111|4\d{15}/i.test(JSON.stringify(await kept())));
  gateway.answer = 'approve';
  assert.equal((await pay(slotId)).status, 200);
  assert.deepEqual([(await board()).notFinished, (await kept()).length], [[], 0]);
});

test('somebody else took the time: the family is on the list. A page problem is not', async () => {
  const slotId = await addSlot(30);
  await pay(slotId, { host: { ...host, email: 'first@example.test', phone: '608-555-0100' } });
  const late = await pay(slotId, { host: { ...host, email: 'late@example.test', phone: '608-555-0101' } });
  assert.deepEqual(code(late), [409, 'slot_taken']);
  assert.deepEqual((await kept()).map(row => [row.email, row.why]), [['late@example.test', 'time_taken']]);
  const free = await addSlot(31);
  for (const [over, why] of [[{ expectedTotalCents: 1 }, 'total_changed'], [{ agreed: false }, 'must_agree'], [{ host: { ...host, phone: '1' } }, 'bad_phone'], [{ notes: SPACED }, 'card_not_allowed']] as const) assert.equal(code(await pay(free, over))[1], why);
  assert.equal((await kept()).length, 1);
});

test('off saves nothing and the board says nothing about it; an instructor never sees it', async () => {
  gateway.answer = 'decline';
  await turn('party_unfinished', false);
  await pay(await addSlot(30));
  assert.deepEqual([(await kept()).length, 'notFinished' in await board()], [0, false]);
  await turn('party_unfinished');
  await pay(await addSlot(31));
  assert.deepEqual([(await board()).notFinished.length, 'notFinished' in await board(instructor)], [1, false]);
});

test('booked at the desk takes it off, Called takes it off, and after 30 days it is deleted', async () => {
  gateway.answer = 'decline';
  const slotId = await addSlot(30);
  await pay(slotId);
  const [{ id }] = (await board()).notFinished;
  assert.deepEqual([(await ask(otherLead, 'POST', `/v1/parties/unfinished/${id}/called`)).status, (await ask(lvlupLead, 'POST', `/v1/parties/unfinished/${id}/called`)).status, (await ask(instructor, 'POST', `/v1/parties/unfinished/${id}/called`)).status], [404, 404, 403]);
  assert.equal((await ask(front, 'POST', `/v1/parties/unfinished/${id}/called`)).status, 200);
  assert.equal((await board()).notFinished.length, 0);
  await pay(slotId); // they try again
  assert.equal((await board()).notFinished.length, 1);
  await pool.query(`insert into party_bookings (slot_id, location_id, host_name, host_email, host_phone, child_name, child_age, guest_count, access_key_hash, status) values ($1, 'goninjaW', 'Jordan Sample', 'work@example.test', '6085550123', 'Riley', '7', 10, 'x', 'booked')`, [slotId]);
  assert.equal((await board()).notFinished.length, 0);
  await pool.query(`update party_unfinished set tried_at = now() - interval '29 days'`);
  assert.deepEqual([await forgetUnfinished(pool as any), (await kept()).length], [{}, 1]);
  await pool.query(`update party_unfinished set tried_at = now() - interval '31 days'`);
  assert.deepEqual([await forgetUnfinished(pool as any), (await kept()).length], [{ unfinishedForgotten: 1 }, 0]);
});

// --- party guests ----------------------------------------------------------------------------------------

test('a party guest is a lead only with the tick, once, and the page has the box only while it is on', async () => {
  const { confirmation } = (await pay(await addSlot(30))).body;
  const path = `${BASE}/party/${confirmation.guestLink.match(/\/p\/([a-z0-9]+)$/)[1]}`;
  const say = (body: Record<string, unknown>, to = '/rsvp') => ask('', 'POST', path + to, { parentName: 'Pat Guest', email: 'pat@example.test', phone: '608-555-0177', submitKey: newKey(), children: [{ first: 'Casey', last: 'Guest', age: 7 }], waiver: null, ...body });
  const all = async () => (await pool.query(`select location_id, source, guardian_name, email, phone, text_consent_at from leads`)).rows;
  assert.deepEqual((await ask('', 'GET', path)).body.news, { words: 'Send me Go Ninja news about camps and parties.' });
  for (const news of [undefined, false, 'true', 1]) assert.equal((await say({ news, children: [{ first: `Kid ${'abcd'[[undefined, false, 'true', 1].indexOf(news as any)]}`, last: 'Guest', age: 7 }] })).status, 200);
  assert.deepEqual(await all(), []);
  await turn('party_news', false);
  assert.ok(!('news' in (await ask('', 'GET', path)).body));
  await say({ news: true, email: 'off@example.test' });
  assert.deepEqual(await all(), []);
  await turn('party_news');
  const submitKey = newKey(), casey = { news: true, submitKey, email: 'sam@example.test', parentName: 'Sam Guest', phone: '608-555-0178', children: [{ first: 'Drew', last: 'Guest', age: 8 }] };
  for (const _ of [1, 2]) assert.equal((await say(casey)).status, 200);
  await say(casey, `/rsvp/${submitKey}`);
  assert.deepEqual(await all(), [{ location_id: 'goninjaW', source: 'party guest', guardian_name: 'Sam Guest', email: 'sam@example.test', phone: '(608) 555-0178', text_consent_at: null }]);
  assert.deepEqual((await pool.query(`select needs_call, texts from web_requests`)).rows, [{ needs_call: false, texts: false }]);
  assert.equal((await ask(owner, 'GET', '/v1/web-requests')).body.calls.length, 0);
});
