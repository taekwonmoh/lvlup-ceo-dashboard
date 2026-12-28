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
  assert.deepEqual(await decide(kids[1], { action: 'not_tuition', note: 'Upgrade' }), { status: 'not_tuition', reopened: false, charged: false });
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
  assert.deepEqual(await decide(kids[0], { action: 'not_tuition' }), { status: 'not_tuition', reopened: true, charged: false });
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
