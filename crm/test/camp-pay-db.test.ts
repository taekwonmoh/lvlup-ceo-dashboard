/** Paying for camp weeks, no-school days, and nights on goninja.net: once, for all of it or none of it. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { collectedRevenue } from '../src/collected-revenue.ts';
import { handleCampBook } from '../src/gn-book.ts';
import { allowRefunds, gateway, pool, TODAY } from './money-desk.ts';
import {
  addWeek, afterSchoolStudent, ask, attention, BASE, buyer, clearCamps, closeCamps, code, dailyJobs, day, EARLY, family, familyCode, kid, ledger, newKey, notice, openCamps, orderRow, owner, PARTY_ENV, pay, quote, roster, settle, spots, STAFF,
  taken, token,
} from './camps-desk.ts';

before(() => openCamps('crm_camp_pay'));
after(closeCamps);
beforeEach(clearCamps);

const NOTHING = 'Nothing was charged.';
const switches = async () => (await ask('', 'GET', `${BASE}/switches`)).body.programs;
const open = async (locationId = 'goninjaW', more = '') => (await ask('', 'GET', `${BASE}/open?locationId=${locationId}${more}`)).body;

test('a program is on the website only when its switch, camps, the card account, and one open date are all there', async () => {
  assert.deepEqual((await switches()).goninjaW, { summer_week: false, no_school_day: false, parent_night_out: false, movement_academy: false });
  const id = await addWeek({ open: false });
  assert.equal((await switches()).goninjaW.summer_week, false);
  await pool.query(`update gn_sessions set book_open = true where id = $1`, [id]);
  assert.deepEqual(await switches(), { goninjaW: { summer_week: true, no_school_day: false, parent_night_out: false, movement_academy: false }, goninjaV: { summer_week: false, no_school_day: false, parent_night_out: false, movement_academy: false } });
  for (const [off, on] of [[`update gn_settings set book_weeks_on = false`, `update gn_settings set book_weeks_on = true`], [`update gn_settings set camps_on = false`, `update gn_settings set camps_on = true`],
    [`update crm_sides set open_to = 'off'`, `update crm_sides set open_to = 'staff'`], [`update merchant_accounts set billing_paused = true`, `update merchant_accounts set billing_paused = false`],
    [`update gn_sessions set status = 'canceled'`, `update gn_sessions set status = 'on'`]]) {
    await pool.query(off);
    assert.equal((await switches()).goninjaW.summer_week, false, off);
    const answer = await open();
    assert.deepEqual([answer.on, answer.sessions], [false, []]);
    const refused = await pay({ children: [kid([id])], expectedTotalCents: 30767 });
    assert.ok([409].includes(refused.status) && refused.body.error.message.includes('charged'), `${off} ${JSON.stringify(refused.body)}`);
    await pool.query(on);
  }
  assert.equal((await ask('', 'GET', `${BASE}/switches`, undefined, { BILLING_CHARGES_ENABLED: '0' })).body.programs.goninjaW.summer_week, false);
  assert.equal(gateway.sent.length, 0);
});

test('what can be booked: dates, spots left, and prices, and never who is coming', async () => {
  const id = await addWeek({ spots: 3, name: 'Summer Camp Week 1' }), full = await addWeek({ spots: 0, from: 70 });
  await addWeek({ open: false });
  await addWeek({ from: 0 });
  await addWeek({ locationId: 'goninjaV' });
  await addWeek({ kind: 'no_school_day', name: 'No School Day Camp', from: 20 });
  assert.equal((await pay({ children: [kid([id])] })).status, 200);
  const answer = await open('goninjaW', '&kind=summer_week');
  assert.deepEqual(answer.sessions.map((one: any) => [one.sessionId, one.left, one.full, one.priceCents, one.listCents]), [[id, 2, false, 29900, 29900], [full, 0, true, 29900, 29900]]);
  assert.deepEqual([answer.sessions[0].start, answer.sessions[0].end, answer.sessions[0].days.length, answer.sessions[0].minAge], ['07:45', '16:30', 5, 6]);
  assert.deepEqual(answer.programs.map((one: any) => [one.kind, one.minAge, one.displayMinAge]), [['summer_week', 6, 7]]);
  const all = await open();
  assert.deepEqual(all.programs.map((one: any) => [one.kind, one.minAge, one.displayMinAge]), [['summer_week', 6, 7], ['no_school_day', 7, 7], ['parent_night_out', 7, 7], ['movement_academy', 4, 4]]);
  assert.ok(!/Riley|Sample|jordan|Peanuts/i.test(JSON.stringify(await open())));
  assert.deepEqual((await open()).sessions.map((one: any) => [one.kind, one.afterSchoolCents]), [['no_school_day', 3500], ['summer_week', null], ['summer_week', null]]);
  assert.equal(answer.refund.words, 'Take your child off 14 or more days before the first day and you get everything back. After that there is no refund, but you can move to another date.');
  assert.deepEqual([answer.waiver, answer.phone, answer.text], [null, '(608) 602-4300', '(608) 200-5253']);
  assert.ok(!/LVLUP|hold|belt|membership/i.test(JSON.stringify(answer)));
  assert.deepEqual(code(await ask('', 'GET', `${BASE}/open?locationId=waunakee`)), [400, 'bad_location']);
});

test('three weeks and two children in one payment: one charge, a ledger line for each, and every child on every list', async () => {
  const [one, two, three] = [await addWeek(), await addWeek({ from: 67 }), await addWeek({ from: 74 })];
  const cart = { children: [kid([one, two]), kid([one, three], { ref: 'b', first: 'Avery', birthDate: '2018-01-01', care: { ...kid([]).care, allergies: '', noAllergies: true } })] };
  const price = await quote(cart);
  assert.deepEqual([price.body.subtotalCents, price.body.cardFeeCents, price.body.taxCents, price.body.totalCents, price.body.lines.length], [119600, 3468, 0, 123068, 4]);
  const done = await pay(cart);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const { confirmation } = done.body;
  assert.deepEqual([confirmation.totalCents, confirmation.methodLabel, confirmation.school, confirmation.children.map((child: any) => [child.first, child.places.length])], [123068, 'Visa ending 1111', 'Waunakee', [['Riley', 2], ['Avery', 2]]]);
  assert.equal(confirmation.lines.reduce((sum: number, line: any) => sum + line.amountCents, 0), 123068);
  const [sent] = gateway.moneySent();
  assert.deepEqual([gateway.moneySent().length, sent.amount, gateway.sent.at(-1)!.login], [1, '1230.68', 'login-goninja-waunakee']);
  const lines = await ledger();
  assert.deepEqual(lines.map(line => [line.kind, line.amount_cents, line.source, line.location_id]), Array(4).fill(['gn_summer_camp', 29900, 'camp', 'goninjaW']));
  assert.equal(lines.reduce((sum, line) => sum + line.amount_cents + line.fee_cents, 0), 123068);
  assert.match(lines[0].description, /^Summer Camp Week \d+, .+, Riley Sample$/);
  const rows = await spots();
  assert.deepEqual(rows.map(row => row.paid_how), ['card', 'card', 'card', 'card']);
  assert.equal(rows.reduce((sum, row) => sum + row.paid_cents, 0), 123068);
  assert.deepEqual([await taken(one), await taken(two), await taken(three)], [2, 1, 1]);
  assert.equal((await pool.query(`select 1 from gn_kids`)).rowCount, 2);
  const row = (await roster(one)).kids.find((line: any) => line.kid.first === 'Riley');
  assert.deepEqual([row.paid.how, row.payment.cents, row.payment.buyerName, row.payment.refund.daysAhead, row.payment.refund.cents, row.kid.allergies[0].text], ['card', 30767, 'Jordan Sample', 60, 30767, 'Peanuts']);
  assert.deepEqual([row.kid.parents[0].name, row.kid.emergency[0].name], ['Jordan Sample', 'Pat Sample']);
});

test('one press that arrives five times at once charges once', async () => {
  const id = await addWeek(), key = newKey(), cart = { key, children: [kid([id])], expectedTotalCents: 30767 };
  const answers = await Promise.all([1, 2, 3, 4, 5].map(() => pay(cart)));
  assert.ok(answers.every(answer => [200, 202].includes(answer.status)), JSON.stringify(answers.map(answer => answer.body)));
  assert.equal((await pay(cart)).body.status, 'paid');
  assert.deepEqual([gateway.moneySent().length, (await spots()).length, (await ledger()).length], [1, 1, 1]);
  assert.deepEqual(code(await pay({ ...cart, children: [kid([id], { first: 'Somebody' })] })), [409, 'key_in_use']);
  assert.deepEqual(code(await pay({ ...cart, buyer: { ...buyer, email: 'other@example.test' } })), [409, 'key_in_use']);
});

test('two families want the last spot: one is charged, and the other hears that it is full and nothing was charged', async () => {
  const id = await addWeek({ spots: 1 });
  const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => pay({ children: [kid([id], { first: `Riley${String.fromCharCode(65 + i)}` })], buyer: { ...buyer, email: `family${i}@example.test`, phone: `608-555-01${40 + i}` }, expectedTotalCents: 30767 })));
  assert.deepEqual(answers.map(answer => answer.status).sort(), [200, 409, 409, 409, 409, 409, 409, 409]);
  for (const no of answers.filter(answer => answer.status !== 200)) {
    assert.deepEqual([no.body.error.code, no.body.sessionIds], ['full', [id]]);
    assert.match(no.body.error.message, /is full\. Nothing was booked and nothing was charged\./);
  }
  assert.deepEqual([gateway.moneySent().length, await taken(id)], [1, 1]);
});

test('three weeks with one full: nothing is booked, nothing is charged, and the answer says which', async () => {
  const [one, two, three] = [await addWeek(), await addWeek({ from: 67, spots: 0 }), await addWeek({ from: 74 })];
  const no = await pay({ children: [kid([one, two, three])], expectedTotalCents: 92301 });
  assert.deepEqual([...code(no), no.body.sessionIds], [409, 'full', [two]]);
  assert.deepEqual([gateway.sent.length, (await spots()).length, await taken(one)], [0, 0, 0]);
  // Two brothers and one spot left.
  await pool.query(`update gn_sessions set spots = 1 where id = $1`, [two]);
  const brothers = [kid([two]), kid([two], { ref: 'b', first: 'Avery' })];
  assert.match((await quote({ children: brothers })).body.error.message, /has only 1 spot left/);
  assert.equal((await pay({ children: [kid([one, two, three])] })).status, 200);
});

test('families who want the same weeks in another order never wait for each other', async () => {
  const ids = [await addWeek({ spots: 5 }), await addWeek({ from: 67, spots: 5 }), await addWeek({ from: 74, spots: 5 })];
  const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => pay({ children: [kid(i % 2 ? ids : [...ids].reverse(), { first: `Kid${String.fromCharCode(65 + i)}` })], buyer: { ...buyer, email: `f${i}@example.test`, phone: `608-555-01${60 + i}` }, expectedTotalCents: 92301 })));
  assert.deepEqual([answers.filter(answer => answer.status === 200).length, answers.filter(answer => answer.body.error?.code === 'full').length], [5, 3]);
  assert.deepEqual([await taken(ids[0]), await taken(ids[1]), await taken(ids[2]), gateway.moneySent().length], [5, 5, 5, 5]);
});

test('a declined card frees every spot, and the next press with a new key is charged', async () => {
  const id = await addWeek({ spots: 1 });
  gateway.answer = 'decline';
  const no = await pay({ children: [kid([id])] });
  assert.deepEqual([no.status, no.body.status, no.body.error.code], [402, 'declined', 'charge_declined']);
  assert.deepEqual([await taken(id), (await ledger()).length, (await pool.query('select 1 from gn_kids')).rowCount], [0, 0, 0]);
  gateway.answer = 'approve';
  assert.equal((await pay({ key: no.key, children: [kid([id])], expectedTotalCents: 30767 })).status, 402, 'the same key is the same press');
  assert.equal((await pay({ children: [kid([id])] })).status, 200);
  assert.equal(await taken(id), 1);
});

test('a lost answer keeps the spots, is never charged again, and staff say that it was paid', async () => {
  const [one, two] = [await addWeek({ spots: 1 }), await addWeek({ from: 67 })];
  gateway.answer = 'drop';
  const lost = await pay({ children: [kid([one, two])] });
  assert.deepEqual([lost.status, lost.body.status], [202, 'checking']);
  assert.match(lost.body.message, /Do not pay again/);
  gateway.answer = 'approve';
  assert.deepEqual([await taken(one), (await open()).sessions.find((row: any) => row.sessionId === one).full], [1, true]);
  // The same family presses Pay again on a fresh page, and another family wants the kept spot.
  const again = await pay({ children: [kid([two], { first: 'Avery' })], expectedTotalCents: 30767 });
  assert.deepEqual(code(again), [409, 'payment_being_checked']);
  assert.deepEqual(code(await pay({ children: [kid([one])], buyer: { ...buyer, email: 'other@example.test', phone: '608-555-0199' }, expectedTotalCents: 30767 })), [409, 'full']);
  assert.equal(gateway.moneySent().length, 1);
  assert.equal((await ask('', 'GET', `${BASE}/orders/${lost.key}`)).status, 202);
  const waiting = (await attention()).beingChecked;
  assert.deepEqual([waiting.length, waiting[0].totalCents, waiting[0].places.length], [1, 61534, 2]);
  assert.deepEqual(code(await ask(owner, 'POST', `${STAFF}/sessions/${one}/cancel`, { reason: 'Not enough children' })), [409, 'being_checked']);

  assert.equal((await settle(lost.key, '40011112222')).status, 200);
  const paid = await ask('', 'GET', `${BASE}/orders/${lost.key}`);
  assert.deepEqual([paid.status, paid.body.confirmation.children[0].places.map((place: any) => place.status)], [200, ['on', 'on']]);
  assert.deepEqual([(await ledger()).length, (await spots()).length, await taken(one), gateway.moneySent().length], [2, 2, 1, 1]);
  assert.deepEqual((await attention()).beingChecked, []);
});

test('a lost answer that was not charged frees the spots', async () => {
  const id = await addWeek({ spots: 1 });
  gateway.answer = 'drop';
  const lost = await pay({ children: [kid([id])] });
  gateway.answer = 'approve';
  await settle(lost.key, false);
  assert.deepEqual([await taken(id), (await orderRow(lost.key)).status, (await ledger()).length], [0, 'declined', 0]);
  assert.equal((await pay({ children: [kid([id])] })).status, 200);
});

test('a late notice from the bank finishes the payment once. After a saved no and a full date, the child has no spot and nobody forgets', async () => {
  const [one, two] = [await addWeek({ spots: 1 }), await addWeek({ from: 67 })];
  gateway.answer = 'drop';
  const first = await pay({ children: [kid([one])] });
  assert.deepEqual([await notice(first.key), await notice(first.key)].length, 2);
  assert.deepEqual([(await orderRow(first.key)).status, await taken(one), (await ledger()).length], ['paid', 1, 1]);

  // Staff said "not charged", another family took the last spot, and the bank says it was charged after all.
  const late = await pay({ children: [kid([two])], buyer: { ...buyer, email: 'late@example.test', phone: '608-555-0150' } });
  await pool.query(`update gn_sessions set spots = 1 where id = $1`, [two]);
  await settle(late.key, false);
  gateway.answer = 'approve';
  assert.equal((await pay({ children: [kid([two])], buyer: { ...buyer, email: 'quick@example.test', phone: '608-555-0151' } })).status, 200);
  await notice(late.key, '40099990078');
  assert.equal(await taken(two), 1, 'never more children than spots');
  const answer = (await ask('', 'GET', `${BASE}/orders/${late.key}`)).body.confirmation;
  assert.deepEqual([answer.needsCall, answer.children[0].places[0].status], [true, 'call']);
  assert.match(answer.message, /Your payment went through, but there is no spot left for Riley/);
  const [need] = (await attention()).withoutPlace;
  assert.deepEqual([need.child, need.why, need.paidCents, need.buyerPhone, !!need.paymentRef], ['Riley Sample', 'This date is full.', 30767, need.buyerPhone, true]);
  const tasks = async () => (await pool.query(`select status from billing_staff_tasks where title like 'A camp payment%'`)).rows;
  assert.equal((await tasks()).length, 1);
  assert.equal((await ledger()).filter(line => line.claim_key === `camp:${late.key}`).length, 1);

  // Staff give the child another week. The price is the same, so nothing is said about money.
  const three = await addWeek({ from: 74, open: false });
  const given = await ask(owner, 'POST', `${STAFF}/orders/${need.orderId}/place`, { itemId: need.itemId, sessionId: three });
  assert.deepEqual([given.status, given.body.difference, given.body.attention.withoutPlace, await taken(three)], [200, null, [], 1], JSON.stringify(given.body));
  assert.deepEqual(code(await ask(owner, 'POST', `${STAFF}/orders/${need.orderId}/place`, { itemId: need.itemId, sessionId: three })), [409, 'has_place']);
});

test('a child without a spot whose money went back leaves the list and closes the task', async () => {
  const id = await addWeek({ spots: 1 });
  gateway.answer = 'drop';
  const late = await pay({ children: [kid([id])] });
  await settle(late.key, false);
  await pool.query(`update gn_sessions set spots = 0 where id = $1`, [id]);
  await notice(late.key);
  const [need] = (await attention()).withoutPlace;
  assert.ok(need);
  gateway.answer = 'approve';
  gateway.transactions.set('40099990077', { status: 'settledSuccessfully', amount: '307.67', login: 'login-goninja-waunakee', invoice: need.invoiceNumber, payment: { creditCard: { cardNumber: 'XXXX1111', expirationDate: 'XXXX', cardType: 'Visa' } } });
  await allowRefunds();
  const back = await ask(owner, 'POST', `/v1/billing/payments/${need.paymentRef}/refund`, { confirm: true, amountCents: 30767, reason: 'No spot left', idempotencyKey: 'refund-press-0001' });
  assert.equal(back.status, 201, JSON.stringify(back.body));
  assert.deepEqual((await attention()).withoutPlace, []);
  assert.equal((await pool.query(`select 1 from billing_staff_tasks where title like 'A camp payment%' and status = 'open'`)).rowCount, 0);
  assert.equal((await pool.query(`select needs_place from gn_order_items`)).rows[0].needs_place, false);
});

test('the database fails after the bank said yes: being checked, then the next look or the daily job finishes it', async () => {
  for (const [broken, over] of [['update gn_orders', {}], ['insert into gn_spots', { email: 'b@example.test', phone: '608-555-0161' }], ['insert into manual_payments', { email: 'c@example.test', phone: '608-555-0162' }]] as const) {
    const id = await addWeek();
    let on = true;
    const fail = (target: any): any => new Proxy(target, {
      get(from, name) {
        if (name === 'query') return (sql: any, ...rest: any[]) => (on && String(sql?.text ?? sql).includes(broken) ? Promise.reject(new Error('connection lost')) : from.query(sql, ...rest));
        if (name === 'connect') return async () => fail(await from.connect());
        const value = from[name];
        return typeof value === 'function' ? value.bind(from) : value;
      },
    });
    const quiet = console.error;
    console.error = () => {};
    const paid = await pay({ children: [kid([id])], buyer: { ...buyer, ...over }, expectedTotalCents: 30767 }, {}, fail(pool)).finally(() => { console.error = quiet; });
    on = false;
    assert.deepEqual([paid.status, paid.body.status], broken === 'insert into manual_payments' ? [200, 'paid'] : [202, 'checking'], `${broken} ${JSON.stringify(paid.body)}`);
    await pool.query(`update billing_gateway_claims set created_at = now() - interval '20 minutes', updated_at = now() - interval '20 minutes'`);
    if (broken === 'update gn_orders') assert.equal((await ask('', 'GET', `${BASE}/orders/${paid.key}`)).body.status, 'paid');
    else await dailyJobs();
    assert.equal((await orderRow(paid.key)).status, 'paid', broken);
    assert.equal((await pool.query(`select 1 from manual_payments where claim_key = $1`, [`camp:${paid.key}`])).rowCount, 1, broken);
    assert.equal(await taken(id), 1, broken);
  }
  assert.equal(gateway.moneySent().length, 3);
});

test('a total that is one cent off is not charged, and the new one comes back', async () => {
  const id = await addWeek();
  for (const expectedTotalCents of [30766, 30768, '30767', null]) {
    const { status, body } = await pay({ children: [kid([id])], expectedTotalCents });
    assert.deepEqual([status, body.error.code, body.quote.totalCents], [409, 'total_changed', 30767]);
  }
  await pool.query(`update gn_prices set cents = 31900 where location_id = 'goninjaW' and kind = 'summer_week'`);
  const no = await pay({ children: [kid([id])], expectedTotalCents: 30767 });
  assert.deepEqual([no.body.error.code, no.body.quote.totalCents, gateway.sent.length], ['total_changed', 32825, 0]);
  assert.equal((await pay({ key: no.key, children: [kid([id])], expectedTotalCents: 32825 })).status, 200, 'the same key can be used, because nothing was charged');
});

test('the early price of the migration: 10% through Feb 28, 2027, at both locations, and no other step', () => {
  const seed = readFileSync(new URL('../migrations/224_gn_booking.sql', import.meta.url), 'utf8').split('insert into gn_price_steps')[1].split(';')[0];
  assert.deepEqual([...seed.matchAll(/\('(goninja[WV])', '(\d{4}-\d\d-\d\d)', (\d+)\)/g)].map(found => found.slice(1)), [['goninjaW', '2027-02-28', '10'], ['goninjaV', '2027-02-28', '10']]);
});

test('midnight in Wisconsin, with two early steps: one ends with Dec 31, the next with Feb 28, and the price is never old', async () => {
  await pool.query(EARLY);
  const id = await addWeek({ on: '2027-06-14' });
  const at = async (now: string, path: string, body?: Record<string, unknown>) => {
    const url = new URL(`http://127.0.0.1${BASE}/${path}`);
    return handleCampBook({ method: body ? 'POST' : 'GET', parts: url.pathname.split('/').filter(Boolean), search: url.searchParams, body: body ?? {}, pool: pool as any, env: PARTY_ENV as any }, new Date(now));
  };
  const total = async (now: string) => ((await at(now, 'quote', { locationId: 'goninjaW', children: [kid([id])] })).body as any);
  // Central is six hours behind in winter.
  assert.deepEqual([(await total('2027-01-01T05:59:59Z')).lines[0].cents, (await total('2027-01-01T05:59:59Z')).lines[0].offWords], [26910, '10% off through Dec 31, 2026']);
  assert.deepEqual([(await total('2027-01-01T06:00:00Z')).lines[0].cents, (await total('2027-01-01T06:00:00Z')).lines[0].offWords], [28405, '5% off through Feb 28, 2027']);
  assert.equal((await total('2027-03-01T05:59:59Z')).lines[0].cents, 28405);
  assert.deepEqual([(await total('2027-03-01T06:00:00Z')).lines[0].cents, (await total('2027-03-01T06:00:00Z')).lines[0].offWords], [29900, null]);
  const shown = (await at('2027-01-01T06:00:00Z', 'open?locationId=goninjaW')).body as any;
  assert.deepEqual([shown.programs[0].early.map((step: any) => step.percentOff), shown.sessions[0].priceCents, shown.sessions[0].listCents], [[5], 28405, 29900]);

  // The page showed the December price, and Pay was pressed one second after midnight.
  const cart = { key: newKey(), locationId: 'goninjaW', buyer, children: [kid([id])], agreed: true, opaqueData: token, expectedTotalCents: (await total('2027-01-01T05:59:59Z')).totalCents };
  const late = await at('2027-01-01T06:00:01Z', 'pay', cart) as any;
  assert.deepEqual([late.status, late.body.error.code, late.body.quote.lines[0].cents, gateway.sent.length], [409, 'total_changed', 28405, 0]);
  const paid = await at('2027-01-01T05:59:59Z', 'pay', cart) as any;
  assert.deepEqual([paid.status, paid.body.confirmation.totalCents], [200, 27690]);
});

test('one payment is for one location, and each location has its own bank account and price', async () => {
  const [w, v] = [await addWeek(), await addWeek({ locationId: 'goninjaV' })];
  const both = await pay({ children: [kid([w, v])], expectedTotalCents: 60000 });
  assert.deepEqual(code(both), [409, 'other_location']);
  assert.equal(gateway.sent.length, 0);
  const verona = await pay({ locationId: 'goninjaV', children: [kid([v])] });
  assert.deepEqual([verona.status, verona.body.confirmation.totalCents, verona.body.confirmation.school, gateway.sent.at(-1)!.login], [200, 29738, 'Verona', 'login-goninja-verona']);
});

test('After School price: only with the child’s name, birth date, and a parent’s email or phone, and never a hint about who is a member', async () => {
  await afterSchoolStudent();
  const id = await addWeek({ kind: 'no_school_day', name: 'No School Day Camp', from: 30 });
  const casey = (over = {}) => kid([id], { first: 'Casey', last: 'Student', birthDate: '2017-09-01', afterSchool: true, ...over });
  const cents = async (child: any, who: any) => { const { body } = await quote({ children: [child], buyer: who }); return [body.lines[0].cents, body.lines[0].offWords, body.afterSchoolNotFound]; };
  assert.deepEqual(await cents(casey(), { email: 'morgan@example.test', phone: '' }), [3500, 'After School price', []]);
  assert.deepEqual(await cents(casey({ first: 'casey ' }), { email: '', phone: '608 555 0177' }), [3500, 'After School price', []]);
  assert.deepEqual(await cents(casey({ afterSchool: false }), { email: 'Morgan@example.test', phone: '' }), [3500, 'After School price', []], 'found by itself');
  const right = [7000, null, ['a']];
  for (const [child, who] of [[casey(), buyer], [casey({ first: 'Nobody' }), { email: 'morgan@example.test', phone: '' }], [casey({ first: 'Nobody' }), buyer], [casey(), undefined], [casey(), { email: 'contact@letsgoninja.com', phone: '' }],
    [casey({ birthDate: '2017-09-02' }), { email: 'morgan@example.test', phone: '' }], [casey({ birthDate: null }), { email: 'morgan@example.test', phone: '608 555 0177' }]]) {
    assert.deepEqual(await cents(child, who), right, JSON.stringify([child, who]));
  }
  // What a stranger gets is word for word what somebody who made a child up gets.
  const strip = (body: any) => JSON.stringify(body).replaceAll('Casey', 'X').replaceAll('Nobody', 'X');
  assert.equal(strip((await quote({ children: [casey()], buyer })).body), strip((await quote({ children: [casey({ first: 'Nobody' })], buyer })).body));

  // The page cannot say the price: 35 dollars for a child who is not in After School is refused.
  assert.deepEqual(code(await pay({ children: [casey()], expectedTotalCents: 3602 })), [409, 'total_changed']);
  const paid = await pay({ children: [casey()], buyer: { ...buyer, email: 'morgan@example.test' } });
  assert.deepEqual([paid.status, paid.body.confirmation.totalCents], [200, 3602]);
  const [line] = await ledger(), [spot] = await spots();
  assert.equal(line.kind, 'gn_events');
  assert.ok((await pool.query(`select member_id from gn_kids where id = $1`, [spot.kid_id])).rows[0].member_id, 'the student’s own line, not a second one');
  assert.equal((await pool.query('select 1 from gn_kids')).rowCount, 1);
  assert.ok(!JSON.stringify(paid.body).includes('member'));
});

test('the same child is not sold the same date twice, and online it looks like a card that was refused', async () => {
  const [one, two] = [await addWeek(), await addWeek({ from: 67 })];
  assert.equal((await pay({ children: [kid([one])] })).status, 200);
  const twice = await pay({ children: [kid([one, two])], expectedTotalCents: 61534 });
  assert.deepEqual([...code(twice), Object.keys(twice.body)], [402, 'charge_declined', ['status', 'error']]);
  assert.match(twice.body.error.message, /^We could not book this online\. Nothing was charged\. .*text us at \(608\) 200-5253\.$/);
  assert.equal(gateway.moneySent().length, 1);
  await pool.query('delete from gn_book_stops'); // staff opened it again
  assert.equal((await pay({ children: [kid([two])] })).status, 200);
  assert.equal((await pool.query('select 1 from gn_kids')).rowCount, 1, 'the same family and name is the same child');
  assert.equal((await pay({ children: [kid([one], { birthDate: '2016-04-04' })], buyer: { name: 'Lee Other', email: 'lee@example.test', phone: '608-555-0188' } })).status, 200);
  assert.deepEqual([(await pool.query('select 1 from gn_kids')).rowCount, await taken(one)], [2, 2]);
});

test('what is typed is checked before any card is charged', async () => {
  const id = await addWeek(), good = kid([id]), soon = await addWeek({ from: 0 }), closed = await addWeek({ open: false });
  const cases: Array<[string, any]> = [
    ['bad_key', { key: 'short' }], ['bad_location', { locationId: 'waunakee' }], ['bad_name', { buyer: { ...buyer, name: '' } }], ['bad_email', { buyer: { ...buyer, email: 'x' } }], ['bad_phone', { buyer: { ...buyer, phone: '555' } }],
    ['no_places', { children: [] }], ['no_places', { children: [kid([])] }], ['bad_child', { children: [{ ...good, last: '' }] }], ['bad_birth_date', { children: [{ ...good, birthDate: null }] }], ['bad_birth_date', { children: [{ ...good, birthDate: day(3) }] }],
    ['bad_age', { children: [{ ...good, birthDate: '2024-01-01' }] }], ['same_twice', { children: [kid([id, id])] }], ['same_twice', { children: [good, { ...good, ref: 'b' }] }],
    ['same_twice', { children: [kid([id], { first: 'Zoe' }), kid([id], { ref: 'b', first: 'Zoë' })] }], ['same_twice', { children: [kid([id], { last: 'O’Sample' }), kid([soon], { ref: 'b', last: 'O Sample' })] }],
    ['full_name_needed', { children: [{ ...good, care: { ...good.care, mayNot: [{ name: 'Dad' }] } }] }],
    ['too_many', { children: Array.from({ length: 7 }, (_, i) => kid([id], { ref: `r${i}`, first: `Kid${String.fromCharCode(65 + i)}` })) }],
    ['allergies_needed', { children: [{ ...good, care: { ...good.care, allergies: '' } }] }], ['say_no_allergies', { children: [{ ...good, care: { ...good.care, allergies: 'None' } }] }], ['emergency_needed', { children: [{ ...good, care: { ...good.care, emergencyPhone: '' } }] }],
    ['bad_people', { children: [{ ...good, care: { ...good.care, mayNot: [{ name: 'pat sample' }] } }] }], ['must_agree', { agreed: false }], ['not_open', { children: [kid([soon])] }], ['not_open', { children: [kid([closed])] }], ['not_open', { children: [kid(['nope'])] }],
    ['bad_token', { opaqueData: { dataDescriptor: 'x' } }], ['card_not_allowed', { cardNumber: '4111' + '1111'.repeat(3) }], ['card_not_allowed', { children: [{ ...good, care: { ...good.care, allergies: 'Milk. Card ' + '4111' + '1111'.repeat(3) } }] }],
  ];
  for (const [want, over] of cases) {
    const no = await pay({ children: [good], expectedTotalCents: 30767, ...over });
    assert.equal(no.body.error?.code, want, JSON.stringify(no.body));
    assert.ok(no.status === 400 || no.status === 409);
    assert.match(no.body.error.message, /charged/, want);
  }
  assert.equal((await pay({ children: [kid([id], { care: { ...good.care, allergies: '' } })], expectedTotalCents: 30767 })).body.ref, 'a');
  assert.deepEqual([gateway.sent.length, (await pool.query('select 1 from gn_orders')).rowCount], [0, 0]);
});

test('no card number or card token is kept, sent back, or logged', async () => {
  const said: string[] = [], real = { log: console.log, error: console.error, warn: console.warn };
  for (const name of ['log', 'error', 'warn'] as const) console[name] = (...args: unknown[]) => { said.push(args.map(String).join(' ')); };
  const answers = [];
  try {
    const id = await addWeek();
    answers.push(await pay({ children: [kid([id])] }));
    gateway.answer = 'decline';
    answers.push(await pay({ children: [kid([await addWeek()])] }));
  } finally { Object.assign(console, real); }
  const tables = ['gn_orders', 'gn_order_kids', 'gn_order_items', 'gn_spots', 'gn_kids', 'billing_gateway_claims', 'manual_payments', 'audit_log', 'billing_staff_tasks'];
  const saved = JSON.stringify(await Promise.all(tables.map(async table => (await pool.query(`select * from ${table}`)).rows)));
  for (const text of [saved, said.join('\n'), JSON.stringify(answers)]) assert.ok(!text.includes(token.dataValue) && !text.includes(token.dataDescriptor));
});

test('the switch is turned off after a family paid: the child stays, the private page works, and the bank’s late yes still counts', async () => {
  const [one, two] = [await addWeek(), await addWeek({ from: 67 })];
  const paid = await pay({ children: [kid([one])] });
  gateway.answer = 'drop';
  const lost = await pay({ children: [kid([two])], buyer: { ...buyer, email: 'other@example.test', phone: '608-555-0190' } });
  await pool.query(`update gn_settings set book_weeks_on = false, book_days_on = false, book_nights_on = false`);
  assert.equal((await switches()).goninjaW.summer_week, false);
  assert.deepEqual(code(await quote({ children: [kid([one])] })), [409, 'booking_off']);
  assert.equal((await ask('', 'GET', `${BASE}/orders/${paid.key}`)).body.status, 'paid');
  assert.equal((await family(familyCode(paid))).status, 200);
  assert.equal((await roster(one)).kids.length, 1);
  await notice(lost.key);
  assert.deepEqual([(await orderRow(lost.key)).status, await taken(two)], ['paid', 1]);
});

test('a refund of one week out of three comes off that week’s line, and the reports agree', async () => {
  const [one, two, three] = [await addWeek(), await addWeek({ from: 67 }), await addWeek({ from: 74, kind: 'parent_night_out', name: 'Parent Night Out' })];
  await allowRefunds();
  await pay({ children: [kid([one, two, three])] });
  const row = (await roster(two)).kids[0];
  const off = await ask(owner, 'POST', `${STAFF}/spots/${row.spotId}/remove`, { version: row.version, reason: 'Family vacation' });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.deepEqual([off.body.refund.cents, off.body.refund.canRefund, gateway.moneySent().length], [30767, true, 1], 'nothing goes back by itself');
  assert.match(off.body.refund.words, /still has to be refunded\. No money has moved yet\./);
  assert.equal(await taken(two), 0);
  const [owed] = (await attention()).refundsOwed;
  assert.deepEqual([owed.child, owed.refundCents, owed.canRefund], ['Riley Sample', 30767, true]);

  for (const sent of gateway.transactions.values()) sent.status = 'settledSuccessfully';
  const back = await ask(owner, 'POST', `/v1/billing/payments/${owed.paymentRef}/refund`, { confirm: true, amountCents: owed.refundCents, reason: 'Family vacation', idempotencyKey: 'refund-press-0002' });
  assert.equal(back.status, 201, JSON.stringify(back.body));
  assert.deepEqual((await attention()).refundsOwed, []);
  const lines = await ledger(), gone = lines.filter(line => line.entry_type !== 'payment');
  const item = lines.find(line => line.entry_type === 'payment' && line.description.includes(row.kid.first) && line.ref_id === row.payment.itemId)!;
  assert.deepEqual([gone.length, gone[0].ref_id, -(gone[0].amount_cents + gone[0].fee_cents), gone[0].kind], [1, item.ref_id, 30767, 'gn_summer_camp']);
  assert.equal((await roster(two)).off[0].refund.wentBackCents, 30767);
  assert.equal((await roster(one)).kids[0].payment.wentBackCents, 0);
  assert.equal((await family((await orderRowFamily()))).body.children[0].places.filter((place: any) => place.wentBackCents).length, 1);
  // Two weeks were earned and one went back; the night is under Go Ninja events.
  const money = (await collectedRevenue(pool as any, ['goninjaW'], TODAY, day(1))).map(row => [row.category, row.cents]);
  assert.deepEqual(money.sort(), [['gn_events', 3500], ['gn_summer_camp', 29900]]);
});
const orderRowFamily = async () => (await pool.query(`select family_code from gn_orders`)).rows[0].family_code;

test('ten declined cards in an hour stop paying online at that location only', async () => {
  const [w, v] = [await addWeek(), await addWeek({ locationId: 'goninjaV' })];
  gateway.answer = 'decline';
  for (let i = 0; i < 10; i += 1) assert.equal((await pay({ children: [kid([w], { first: `Kid${String.fromCharCode(65 + i)}` })], buyer: { ...buyer, email: `d${i}@example.test` }, expectedTotalCents: 30767 })).status, 402);
  gateway.answer = 'approve';
  const stop = await pay({ children: [kid([w])], buyer: { ...buyer, email: 'last@example.test' }, expectedTotalCents: 30767 });
  assert.deepEqual(code(stop), [429, 'rate_limited']);
  assert.match(stop.body.error.message, new RegExp(NOTHING));
  assert.equal((await pay({ locationId: 'goninjaV', children: [kid([v])], buyer: { ...buyer, email: 'last@example.test' } })).status, 200);
});

test('the money pages know a camp payment: the list, the payments file, the sales tax report, and one receipt', async () => {
  const [week, night] = [await addWeek({ name: 'Summer Camp Week 1' }), await addWeek({ kind: 'parent_night_out', name: 'Parent Night Out' })];
  const paid = await pay({ children: [kid([week, night])] });
  assert.equal(paid.body.confirmation.receiptEmail, 'jordan@example.test');
  await pay({ key: paid.key, children: [kid([week, night])], expectedTotalCents: paid.body.confirmation.totalCents });
  assert.deepEqual(gateway.emails.map(mail => mail.to).flat(), ['jordan@example.test']);
  const mail = gateway.emails[0] as any;
  assert.equal(mail.subject, 'Your receipt from Go Ninja Waunakee');
  assert.match(mail.text, /Summer Camp Week 1/);
  assert.doesNotMatch(`${mail.from} ${mail.subject} ${mail.text} ${mail.html.replace(/src="[^"]*"/g, '')}`, /lvlup|\bheld\b|membership/i);
  const span = `from=${TODAY}&to=${TODAY}&locationId=goninjaW`;
  const list = JSON.stringify((await ask(owner, 'GET', `/v1/billing/transactions?${span}`)).body);
  assert.ok(list.includes(paid.body.confirmation.invoiceNumber), list.slice(0, 400));
  const tax = (await ask(owner, 'GET', `/v1/accounting/sales-tax-report?${span}`)).body;
  assert.equal(tax.totals?.taxCollectedCents ?? tax.taxCollectedCents ?? -1, 0, JSON.stringify(tax).slice(0, 700));
  assert.equal((await pool.query(`select count(*)::int as n from leads`)).rows[0].n, 0);
});
