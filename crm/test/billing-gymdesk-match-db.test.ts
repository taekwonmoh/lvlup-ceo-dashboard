/**
 * Which bills a GymDesk payment closes. For a family it has to be the bills together to the cent,
 * and one for something else, like a down payment, closes nothing until a person has looked.
 * Invented families, a fake card network.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleBillingActions } from '../src/billing-actions.ts';
import { handleDailyRecurringBilling } from '../src/daily-recurring-billing.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_billing_match_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => { await w.reset(); });

const owner = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9e9 } as any;
const call = async (method: string, path: string, body: Record<string, unknown> = {}, actor: any = owner) => {
  const url = new URL('http://x' + path);
  const parts = url.pathname.split('/').filter(Boolean);
  const ctx = { method, parts, search: url.searchParams, actor, body, pool: w.pool as any, env: ENV as any, deps: w.deps(), now: w.deps().now };
  return (await (parts[3] === 'runs' ? handleDailyRecurringBilling : handleBillingActions)(ctx as any)).body as any;
};
const decide = (kid: Kid, body: Record<string, unknown>) => call('POST', `/v1/admin/billing/schedules/${kid.schedule}/decide`, { dueOn: '2027-01-01', ...body });
const lines = async (on = '2027-01-01') => (await call('GET', `/v1/admin/billing/preview?on=${on}`)).lines as any[];
const why = async (...kids: Kid[]) => { const all = await lines(); return kids.map(kid => { const line = all.find(row => row.scheduleId === kid.schedule); return line.action === 'charge' ? 'charge' : line.reason; }); };
const refuses = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (err: any) => { assert.equal(err.code, code, err.message); return true; });

/** Two children, $200 and $70 from January, and $185 and $65 before that. */
const pair = async () => {
  const one = await w.kid({ cents: 18500 });
  const two = await w.kid({ family: one.family, cents: 6500, card: false });
  for (const [kid, cents] of [[one, 20000], [two, 7000]] as const) await w.pool.query(`update imported_billing_schedules set rate_2027_cents = $2, rate_effective_on = '2027-01-01' where id = $1`, [kid.schedule, cents]);
  return [one, two];
};
const DOWN = { kind: 'other', words: 'Leadership program down payment' };

test('a down payment near the family total closes nothing, asks about every bill, and nobody is charged past it', async () => {
  for (const who of [0, 1]) {
    await w.reset();
    const kids = await pair();
    await w.gymdeskPaid(kids[who], '2026-12-23', 25500, DOWN);
    await w.run();
    assert.deepEqual([await why(...kids), w.charges.length], [['gymdesk_unclear', 'gymdesk_unclear'], 0], `filed under child ${who + 1}`);
    for (const kid of kids) assert.equal(await w.item(kid, '2027-01-01'), undefined);
    const { waiting } = await call('GET', '/v1/admin/billing/attention');
    for (const row of waiting) assert.match(row.reasonText, /GymDesk took \$255\.00 for Dec 23 \(Leadership program down payment\), a different amount than this bill\. Check whether it was for this bill\./);
    await refuses(decide(kids[0], { action: 'charge_now', confirm: true, expectedCents: 20000 }), 'gymdesk_pending');
  }
});

test('one payment that is the family\'s bills together closes them, at old, new, or mixed prices, with or without a fee', async () => {
  for (const [cents, name] of [
    [27000, 'new prices'], [25000, 'old prices'], [26500, 'one new and one old price'], [27000 + 783, 'the card fee'], [27000 + 216, 'the bank fee'], [25000 + 725, 'old prices and the card fee'], [27001, 'rounding'],
  ] as const) {
    await w.reset();
    const kids = await pair();
    await w.gymdeskPaid(kids[0], '2026-12-28', cents);
    assert.deepEqual(await why(...kids), ['gymdesk_payment', 'gymdesk_payment'], name);
    await w.run();
    const parts = await Promise.all(kids.map(async kid => (await w.item(kid, '2027-01-01')).settled_with[0].cents));
    assert.deepEqual([parts[0] + parts[1], w.charges.length], [cents, 0], name);
  }
  // GymDesk's own fee column is taken off first.
  await w.reset();
  const kids = await pair();
  await w.gymdeskPaid(kids[1], '2027-01-01', 27000, { total: 27783, fee: 783, kind: 'recurring' });
  assert.deepEqual(await why(...kids), ['gymdesk_payment', 'gymdesk_payment']);
});

test('a payment only near the family total is a question for every child, whatever GymDesk calls it', async () => {
  for (const [cents, over] of [[26000, {}], [28500, {}], [24500, { kind: 'recurring' }], [29500, { kind: 'other' }]] as Array<[number, Record<string, unknown>]>) {
    await w.reset();
    const kids = await pair();
    await w.gymdeskPaid(kids[1], '2026-12-30', cents, over);
    await w.run();
    assert.deepEqual([await why(...kids), w.charges.length], [['gymdesk_unclear', 'gymdesk_unclear'], 0], String(cents));
  }
});

test('the regular payment of a brother who is on hold is not the two others together', async () => {
  const kids = await pair();
  const brother = await w.kid({ family: kids[0].family, card: false, cents: 27000, dueOn: '2027-01-20' });
  await w.gymdeskPaid(brother, '2026-12-28', 27000);
  assert.deepEqual(await why(...kids), ['gymdesk_unclear', 'gymdesk_unclear']);
});

test('a payment for something else near one student\'s price is a question, and a month taken at the desk still counts', async () => {
  const asked: Array<[string, number, Record<string, unknown>]> = [
    ['a down payment', 10000, { kind: 'other', words: 'Down payment' }], ['a down payment filed as membership', 10000, { kind: 'membership', words: 'Down-payment, upgrade' }],
    ['a booking', 10000, { kind: 'booking', words: 'Booking: Sample Day - 1/9/2027 1:00pm' }], ['a uniform', 9900, { kind: 'other', words: 'Uniform' }], ['no words, near the price', 9500, { kind: 'other' }],
  ];
  const counts: Array<[string, number, Record<string, unknown>]> = [
    ['recurring', 10000, { kind: 'recurring', words: 'Standard' }], ['recurring under an old plan name', 10000, { kind: 'recurring', words: 'Upgrade Camp Team' }], ['another discount', 9500, { kind: 'recurring' }],
    ['taken at the desk', 10000, { kind: 'other', words: 'January tuition' }], ['at the desk with the card fee', 10290, { kind: 'other' }], ['no category', 10000, { kind: '' }], ['its own plan', 10000, { kind: 'other', words: ' standard ' }],
  ];
  const kids: Kid[] = [];
  for (const [, cents, over] of [...asked, ...counts]) {
    const kid = await w.kid();
    await w.gymdeskPaid(kid, '2026-12-30', cents, over);
    kids.push(kid);
  }
  const got = await why(...kids);
  [...asked, ...counts].forEach(([name], index) => assert.equal(got[index], index < asked.length ? 'gymdesk_unclear' : 'gymdesk_payment', name));
});

test('a down payment does not stand in the way of the real payment', async () => {
  const kids = await pair();
  await w.gymdeskPaid(kids[0], '2026-12-31', 26900, DOWN);
  await w.gymdeskPaid(kids[0], '2026-12-29', 27000);
  await w.run();
  assert.deepEqual([(await w.item(kids[0], '2027-01-01')).status, (await w.item(kids[1], '2027-01-01')).status, w.charges.length], ['settled', 'settled', 0]);
});

test('staff say a payment was for something else before the run: the bills are charged like any other, once', async () => {
  const kids = await pair();
  // Nothing in the words gives it away, and it is the price to the cent.
  await w.gymdeskPaid(kids[0], '2026-12-23', 27000, { kind: 'other', words: 'Front desk' });
  await w.at('2026-12-28');
  const shown = (await lines('2027-01-01')).find(row => row.scheduleId === kids[1].schedule);
  assert.deepEqual([shown.reason, shown.gymdeskTook], ['gymdesk_payment', { cents: 27000, on: '2026-12-23', words: 'Front desk' }]);
  await refuses(call('POST', `/v1/admin/billing/schedules/${kids[1].schedule}/decide`, { action: 'not_tuition', dueOn: '2027-01-01' }, { ...owner, role: 'staff', locationIds: ['waunakee'] }), 'forbidden');
  assert.deepEqual(await decide(kids[1], { action: 'not_tuition', note: 'Upgrade' }), { status: 'not_tuition', reopened: false, others: [], charged: false });
  await refuses(decide(kids[1], { action: 'not_tuition' }), 'no_gymdesk_payment');
  assert.equal(w.charges.length, 0);
  await w.through('2027-01-01', '2027-02-01');
  // The card is the first child's, and the family's.
  assert.deepEqual(w.charges.map(charge => [charge.at, charge.cents]).sort(), [['2027-01-01', 20000], ['2027-01-01', 7000], ['2027-02-01', 20000], ['2027-02-01', 7000]].sort());
  assert.equal((await call('GET', '/v1/admin/billing/attention')).paidTwice.length, 0, 'it is not called paid twice');
});

test('staff say it after the run closed the bills: both are open again, wait for a person, and are charged once', async () => {
  const kids = await pair();
  await w.gymdeskPaid(kids[0], '2026-12-30', 27000);
  await w.run();
  assert.deepEqual([await w.ledger(kids[0], '2027-01-01'), await w.ledger(kids[1], '2027-01-01')], ['settled', 'settled']);
  await w.at('2027-01-02');
  assert.deepEqual(await decide(kids[0], { action: 'not_tuition' }), { status: 'not_tuition', reopened: true, others: [{ memberNames: `${kids[1].name} Sample`, dueOn: '2027-01-01' }], charged: false });
  assert.equal(w.charges.length, 0);
  for (const kid of kids) assert.deepEqual([(await w.item(kid, '2027-01-01')).reason, await w.ledger(kid, '2027-01-01'), await w.nextBill(kid)], ['older_period', 'failed', '2027-02-01']);
  await w.through('2027-01-02', '2027-01-05');
  assert.equal(w.charges.length, 0, 'never by itself');
  const { items } = await call('GET', '/v1/admin/billing/attention');
  assert.deepEqual(items.map((row: any) => row.chargeNow.totalCents).sort(), [20000, 7000]);
  for (const row of items) assert.equal((await call('POST', `/v1/admin/billing/items/${row.id}/retry`, { confirm: true, expectedCents: row.chargeNow.totalCents })).status, 'charged');
  for (const row of items) await refuses(call('POST', `/v1/admin/billing/items/${row.id}/retry`, { confirm: true, expectedCents: 1 }), 'not_chargeable');
  await w.through('2027-01-06', '2027-02-01');
  assert.deepEqual(w.charges.map(charge => charge.at), ['2027-01-05', '2027-01-05', '2027-02-01', '2027-02-01']);
});

test('a question answered "for something else" goes away, and of two payments staff pick which', async () => {
  const kid = await w.kid();
  await w.gymdeskPaid(kid, '2026-12-28', 25000, DOWN);
  await w.gymdeskPaid(kid, '2026-12-29', 4000, { kind: 'other', words: 'Weapon' });
  const { waiting: [row] } = await call('GET', '/v1/admin/billing/attention');
  await refuses(decide(kid, { action: 'not_tuition' }), 'pick_payment');
  await refuses(decide(kid, { action: 'not_tuition', payment: 'gymdesk:made-up' }), 'no_gymdesk_payment');
  await decide(kid, { action: 'not_tuition', payment: `gymdesk:${row.gymdeskPaid[0].ref}` });
  assert.deepEqual(await why(kid), ['gymdesk_unclear']);
  await decide(kid, { action: 'not_tuition' });
  assert.deepEqual(await why(kid), ['charge']);
  await w.run();
  assert.equal(w.charges.length, 1);
});

/** Children of one family, all due on January 1 unless said, with one card. */
const family = async (...bills: Array<number | { cents: number; dueOn: string }>) => {
  const kids: Kid[] = [];
  for (const bill of bills) kids.push(await w.kid({ family: kids[0]?.family, card: !kids.length, ...(typeof bill === 'number' ? { cents: bill } : bill) }));
  return kids;
};
const waitingFor = async (kid: Kid) => (await call('GET', '/v1/admin/billing/attention')).waiting.find((row: any) => row.scheduleId === kid.schedule);
const paidWith = async (kid: Kid) => { const row = await waitingFor(kid); return decide(kid, { action: 'paid', note: 'In GymDesk', payment: `gymdesk:${row.gymdeskPaid[0].ref}` }); };

test('an answer about one child\'s bill leaves the question on the others, in any order, and nobody is charged past it', async () => {
  for (const [bills, cents, first] of [
    [[20000, 7000], 26000, 0], [[20000, 7000], 26000, 1], [[20000, 18000], 36100, 0], [[20000, 18000], 36100, 1],
    // Three children, and one payment that is far more than the first bill and near nothing.
    [[20000, 15000, 7000], 40000, 0], [[20000, 15000, 7000], 40000, 2], [[20000, 7000], 35000, 0],
  ] as Array<[number[], number, number]>) {
    await w.reset();
    const kids = await family(...bills);
    await w.gymdeskPaid(kids[0], '2026-12-30', cents, { kind: 'recurring' });
    const name = `${bills} paid ${cents}, bill ${first + 1} first`;
    assert.deepEqual(await why(...kids), kids.map(() => 'gymdesk_unclear'), name);
    const order = [kids[first], ...kids.filter(kid => kid !== kids[first])];
    for (const kid of order) {
      await w.run();
      assert.equal((await waitingFor(kid))?.reason, 'gymdesk_unclear', name);
      assert.equal((await paidWith(kid)).status, 'settled', name);
    }
    await w.through('2027-01-01', '2027-01-08');
    assert.equal(w.charges.length, 0, name);
    const used = (await w.rows(`select sum((x->>'cents')::int)::int as cents from recurring_billing_items, jsonb_array_elements(settled_with) x`))[0].cents;
    assert.ok(used <= cents, `${name}: no more than the payment is used`);
  }
});

test('the question stays on the second bill whatever was said about the first, also when it is due some days later', async () => {
  const answers: Array<[string, (kid: Kid) => Promise<any>]> = [
    ['not collected', kid => decide(kid, { action: 'waive', note: 'Sample' })],
    ['paid another way', kid => decide(kid, { action: 'paid', note: 'Sample', payment: null })],
    ['charged here', async kid => decide(kid, { action: 'charge_now', confirm: true, expectedCents: 20000, gymdeskSeen: (await waitingFor(kid)).gymdeskPaid.map((paid: any) => ({ ref: paid.ref, status: 'paid' })) })],
    ['paid with it', paidWith],
  ];
  for (const dueOn of ['2027-01-01', '2027-01-06']) for (const [name, answer] of answers) {
    await w.reset();
    const kids = await family(20000, { cents: 7000, dueOn });
    await w.gymdeskPaid(kids[0], '2026-12-30', 26000);
    await answer(kids[0]);
    const before = w.charges.length;
    await w.through('2027-01-01', '2027-01-06');
    assert.deepEqual([(await waitingFor(kids[1]))?.reason, w.charges.length - before], ['gymdesk_unclear', 0], `${name}, due ${dueOn}`);
  }
});

test('a payment GymDesk has not finished with keeps its question on the second bill too', async () => {
  for (const [bills, cents] of [[[20000, 7000], 26000], [[20000, 18000], 36100]]) for (const first of [0, 1]) {
    await w.reset();
    const kids = await family(...bills as number[]);
    await w.gymdeskPaid(kids[0], '2026-12-30', cents as number, { status: 'pending' });
    const shown = (await waitingFor(kids[first])).gymdeskShows.rows[0];
    await decide(kids[first], { action: 'paid', note: 'In GymDesk', payment: `gymdesk:${shown.ref}` });
    await w.run();
    assert.deepEqual([(await waitingFor(kids[1 - first]))?.reason, w.charges.length], ['gymdesk_pending', 0], `${bills}, bill ${first + 1} first`);
  }
});

test('what is left of a payment asks nothing when it was one child\'s own, and an owner can still charge the other bill', async () => {
  // GymDesk's card fee is left over, and says nothing about the brother's bill.
  let kids = await family(20000, 7000);
  await w.gymdeskPaid(kids[0], '2026-12-30', 20580, { kind: 'other', words: 'Down payment' });
  await paidWith(kids[0]);
  assert.deepEqual(await why(kids[1]), ['charge']);
  // A bill closed with a payment of its own is no part of the question.
  await w.reset();
  kids = await family(20000, { cents: 7000, dueOn: '2027-01-02' });
  await w.gymdeskPaid(kids[0], '2026-12-30', 20000);
  await w.run();
  await w.gymdeskPaid(kids[0], '2026-12-30', 26500, DOWN);
  await w.at('2027-01-02').run();
  assert.deepEqual(w.charges.map(charge => charge.cents), [7000]);
  // The page's own button.
  await w.reset();
  kids = await family(20000, 7000);
  await w.gymdeskPaid(kids[0], '2026-12-30', 26000);
  await paidWith(kids[0]);
  const row = await waitingFor(kids[1]);
  assert.equal((await decide(kids[1], { action: 'charge_now', confirm: true, expectedCents: 7000, gymdeskSeen: [{ ref: row.gymdeskPaid[0].ref, status: 'paid' }] })).status, 'charged');
  await w.through('2027-01-01', '2027-01-08');
  assert.deepEqual(w.charges.map(charge => charge.cents), [7000]);
});

test('"for something else" opens every bill the payment closed, also from before billing started here, and names the others', async () => {
  for (const said of [0, 1]) {
    await w.reset();
    const kids = await family({ cents: 20000, dueOn: '2026-12-29' }, 7000);
    await w.gymdeskPaid(kids[0], '2026-12-30', 27000, { kind: 'other', words: 'Front desk' });
    await w.run();
    const days = ['2026-12-29', '2027-01-01'];
    for (const index of [0, 1]) assert.equal((await w.item(kids[index], days[index])).status, 'settled');
    await w.at('2027-01-02');
    assert.deepEqual(await decide(kids[said], { action: 'not_tuition', dueOn: days[said] }),
      { status: 'not_tuition', reopened: true, others: [{ memberNames: `${kids[1 - said].name} Sample`, dueOn: days[1 - said] }], charged: false });
    const { items } = await call('GET', '/v1/admin/billing/attention');
    assert.deepEqual(items.map((row: any) => [row.scheduleId, row.reason]), [[kids[0].schedule, 'before_start'], [kids[1].schedule, 'older_period']]);
    // As for any bill from before the start, nobody says the family owes it, and no card is charged for it here.
    assert.deepEqual([await w.ledger(kids[0], days[0]), await w.ledger(kids[1], days[1]), items[0].chargeNow], [undefined, 'failed', null]);
    await w.through('2027-01-02', '2027-01-06');
    assert.equal(w.charges.length, 0);
    // An owner can close it.
    assert.equal((await call('POST', `/v1/admin/billing/items/${items[0].id}/resolve`, { action: 'waive', note: 'Sample' })).item.status, 'waived');
  }
});

test('"for something else" opens a brother\'s bill of more than 90 days ago, and a bill another payment covers too stays paid', async () => {
  const kids = await family(20000, 7000);
  await w.gymdeskPaid(kids[0], '2026-12-30', 27000);
  await w.run();
  await w.pool.query(`update recurring_billing_items set bill_date = '2026-09-01' where schedule_id = $1`, [kids[0].schedule]);
  await w.pool.query(`update merchant_accounts set billing_start_on = '2026-08-01' where location_id = 'waunakee'`);
  await w.at('2027-01-02');
  assert.deepEqual((await decide(kids[1], { action: 'not_tuition' })).others, [{ memberNames: `${kids[0].name} Sample`, dueOn: '2026-09-01' }]);
  assert.equal((await w.item(kids[0], '2026-09-01')).status, 'skipped');

  await w.reset();
  const kid = await w.kid();
  await w.gymdeskPaid(kid, '2026-12-30');
  await w.gymdeskPaid(kid, '2026-12-31');
  await w.run();
  const refs = (await w.rows(`select gymdesk_ref as ref from imported_payments where gymdesk_member_id = $1`, [kid.gymdesk])).map(row => row.ref);
  await w.pool.query(`update recurring_billing_items set settled_with = (select jsonb_agg(jsonb_build_object('source', 'gymdesk', 'ref', r, 'cents', 10000)) from unnest($1::text[]) r)`, [refs]);
  await assert.rejects(decide(kid, { action: 'not_tuition', payment: `gymdesk:${refs[0]}` }), (err: any) => { assert.equal(err.message, 'Another payment covers this bill too, so it is still paid. Nothing was changed.'); return true; });
  assert.equal((await w.rows(`select 1 from audit_log where action = 'gymdesk_payment_not_tuition'`)).length, 0);
});

test('after "for something else" the next morning charges a bill on its normal day, and any other waits for an owner', async () => {
  const mark = (kid: Kid, dueOn: string) => decide(kid, { action: 'not_tuition', dueOn });
  const pay = (kid: Kid, on: string) => w.gymdeskPaid(kid, on, 9500, DOWN);
  const normal = await w.kid();
  const before = await w.kid({ dueOn: '2026-12-29' });
  const declined = await w.kid();
  await pay(normal, '2026-12-30'); await pay(before, '2026-12-30');
  w.answers.set(declined.profile, ['decline']);
  await w.run();
  await pay(declined, '2027-01-02');
  await w.through('2027-01-02', '2027-01-04');
  await mark(normal, '2027-01-01');
  await w.at('2027-01-05');
  await mark(before, '2026-12-29'); await mark(declined, '2027-01-01');
  await w.through('2027-01-05', '2027-01-09');
  assert.deepEqual(w.charges.map(charge => [charge.profile, charge.at]), [[declined.profile, '2027-01-01'], [normal.profile, '2027-01-05']]);
  const { items, waiting } = await call('GET', '/v1/admin/billing/attention');
  const left = [...items, ...waiting].map((row: any) => row.scheduleId);
  for (const kid of [before, declined]) assert.ok(left.includes(kid.schedule));
});
