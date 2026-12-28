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

/** A child whose price goes up on January 1. */
type Bill = { cents: number; next: number; dueOn?: string };
const rising = async (...bills: Bill[]) => {
  const kids = await family(...bills.map(({ cents, dueOn }) => ({ cents, dueOn: dueOn || '2027-01-01' })));
  for (const [index, kid] of kids.entries()) await w.pool.query(`update imported_billing_schedules set rate_2027_cents = $2, rate_effective_on = '2027-01-01' where id = $1`, [kid.schedule, bills[index].next]);
  return kids;
};
const allWait = async (kids: Kid[], reason: string, name: string) => {
  for (const kid of kids) assert.equal((await waitingFor(kid))?.reason, reason, name);
  assert.equal(w.charges.length, 0, name);
};

test('one payment filed under a brother or sister who is due later is a question on the bill that is due first, and stays one on the later bill', async () => {
  const early = (cents: number, next: number): Bill => ({ cents, next });
  const late = (cents: number, next: number, dueOn = '2027-01-04'): Bill => ({ cents, next, dueOn });
  for (const [bills, cents, over] of [
    [[early(9950, 10950), late(19900, 20900)], 29850, {}],
    // Eleven days after the payment.
    [[early(9950, 10950), late(19900, 20900, '2027-01-05')], 29850, {}],
    [[early(8900, 9900), late(19900, 20900)], 30800, {}],
    [[early(11145, 12145), late(25900, 26900)], 39045, { kind: 'recurring' }],
    [[early(5000, 5900), early(5900, 6900), late(24900, 26900, '2027-01-03')], 35800, {}],
    // With GymDesk's card fee, and not finished yet.
    [[early(9950, 10950), late(19900, 20900)], 29850 + 866, {}],
    [[early(8900, 9900), late(18900, 19900)], 27800, { status: 'pending' }],
    [[early(8900, 9900), late(18900, 19900, '2027-01-05')], 27800, { status: 'pending' }],
  ] as Array<[Bill[], number, Record<string, unknown>]>) {
    await w.reset();
    const kids = await rising(...bills);
    const name = `${bills.map(bill => bill.cents)} paid ${cents} ${over.status || ''}`;
    await w.gymdeskPaid(kids[kids.length - 1], '2026-12-25', cents, over);
    const reason = over.status ? 'gymdesk_pending' : 'gymdesk_unclear';
    await w.run();
    await allWait(kids.slice(0, -1), reason, name);
    // Nobody answers until the later bill is due. Then it closes them all when it is near every one of them, and is a question on each when it is not.
    await w.through('2027-01-02', '2027-01-05');
    const closes = !over.status && bills[bills.length - 1].dueOn !== '2027-01-05';
    if (closes) for (const [index, kid] of kids.entries()) assert.equal((await w.item(kid, bills[index].dueOn || '2027-01-01'))?.status, 'settled', name);
    else await allWait(kids, reason, name);
    // An answer about the others leaves the question there.
    for (const kid of closes ? [] : kids) {
      await w.run();
      const row = await waitingFor(kid);
      assert.equal(row?.reason, reason, name);
      assert.doesNotMatch(row.reasonText, /moved/);
      await decide(kid, { action: 'paid', dueOn: row.dueOn, note: 'In GymDesk', payment: `gymdesk:${(row.gymdeskShows?.rows || row.gymdeskPaid)[0].ref}` });
    }
    await w.through('2027-01-05', '2027-01-08');
    assert.equal(w.charges.length, 0, name);
  }
});

test('answered on the first morning, before the brother or sister is due, the later bill is still a question', async () => {
  for (const dueOn of ['2027-01-04', '2027-01-05']) for (const status of ['paid', 'pending']) {
    await w.reset();
    const kids = await rising({ cents: 9950, next: 10950 }, { cents: 19900, next: 20900, dueOn });
    await w.gymdeskPaid(kids[1], '2026-12-25', 29850, { status });
    await w.run();
    const row = await waitingFor(kids[0]);
    await decide(kids[0], { action: 'paid', note: 'In GymDesk', payment: `gymdesk:${(row.gymdeskShows?.rows || row.gymdeskPaid)[0].ref}` });
    await w.through('2027-01-01', '2027-01-06');
    await allWait([kids[1]], status === 'paid' ? 'gymdesk_unclear' : 'gymdesk_pending', `${dueOn} ${status}`);
  }
});

test('the first child\'s answer keeps the question on the second bill when December was paid at the old prices', async () => {
  const answers: Array<[string, (kid: Kid, cents: number) => Promise<any>]> = [
    ['paid with it', paidWith],
    ['not collected', kid => decide(kid, { action: 'waive', note: 'Sample' })],
    ['charged here', async (kid, cents) => decide(kid, { action: 'charge_now', confirm: true, expectedCents: cents, gymdeskSeen: (await waitingFor(kid)).gymdeskPaid.map((paid: any) => ({ ref: paid.ref, status: 'paid' })) })],
  ];
  for (const [first, second, cents] of [
    [{ cents: 12900, next: 14900 }, { cents: 6450, next: 8450, dueOn: '2027-01-04' }, 19350],
    [{ cents: 18900, next: 20900 }, { cents: 7500, next: 9500, dueOn: '2027-01-04' }, 26400],
  ] as Array<[Bill, Bill, number]>) for (const [name, answer] of answers) {
    await w.reset();
    const kids = await rising(first, second);
    await w.gymdeskPaid(kids[0], '2026-12-25', cents);
    await w.run();
    await answer(kids[0], first.next);
    const before = w.charges.length;
    await w.through('2027-01-02', '2027-01-06');
    assert.deepEqual([(await waitingFor(kids[1]))?.reason, w.charges.length - before], ['gymdesk_unclear', 0], `${cents} ${name}`);
  }
});

test('a payment that is one child\'s own, or was for December, holds nobody else\'s bill', async () => {
  // Filed under the later child, at the old price, at the new one, and with the card fee.
  for (const cents of [19900, 20900, 19900 + 577]) {
    await w.reset();
    const kids = await rising({ cents: 9950, next: 10950 }, { cents: 19900, next: 20900, dueOn: '2027-01-04' });
    await w.gymdeskPaid(kids[1], '2026-12-25', cents);
    await w.through('2027-01-01', '2027-01-04');
    assert.deepEqual(w.charges.map(charge => charge.cents), [10950], String(cents));
  }
  // Both bills together on December 10. The later child's bill of December 5 was near it.
  await w.reset();
  const kids = await rising({ cents: 9950, next: 10950 }, { cents: 19900, next: 20900, dueOn: '2027-01-05' });
  await w.gymdeskPaid(kids[1], '2026-12-10', 29850);
  await w.through('2027-01-01', '2027-01-05');
  assert.deepEqual(w.charges.map(charge => charge.cents), [10950, 20900]);
});

test('the regular payment of a third child does not hold a bill after a brother\'s was charged', async () => {
  for (const [own, charged, open] of [[24900, 14900, 10000], [22900, 12900, 10430], [28900, 16900, 11830]]) {
    await w.reset();
    await w.startOn('waunakee', '2026-12-28');
    const kids = await family({ cents: own, dueOn: '2027-01-25' }, { cents: charged, dueOn: '2026-12-28' }, open);
    await w.gymdeskPaid(kids[0], '2026-12-25', own, { kind: 'recurring', words: 'Standard' });
    await w.through('2026-12-28', '2027-01-08');
    assert.deepEqual(w.charges.map(charge => [charge.at, charge.cents]), [['2026-12-28', charged], ['2027-01-01', open]], String(own));
  }
});

test('no card is charged for a bill from before billing started here, whatever else it waits for', async () => {
  const kid = await w.kid({ dueOn: '2026-12-29' });
  await w.gymdeskPaid(kid, '2026-12-29');
  await w.run();
  await decide(kid, { action: 'not_tuition', dueOn: '2026-12-29' });
  await w.gymdeskPaid(kid, '2026-12-30', 9700, { kind: 'other', words: 'Uniform' });
  const { items: [item] } = await call('GET', '/v1/admin/billing/attention');
  assert.deepEqual([item.reason, item.chargeNow, item.gymdeskPaid.length], ['before_start', null, 1]);
  await refuses(call('POST', `/v1/admin/billing/items/${item.id}/retry`, { confirm: true, expectedCents: 10000, gymdeskSeen: [{ ref: item.gymdeskPaid[0].ref, status: 'paid' }] }), 'not_chargeable');
  assert.equal(w.charges.length, 0);
});

test('"for something else" stays on the page with who said it, and can be taken back, before a charge and after one', async () => {
  const other = async () => (await call('GET', '/v1/admin/billing/attention')).notTuition as any[];
  const takeBack = (kid: Kid, ref: string) => decide(kid, { action: 'tuition_after_all', payment: `gymdesk:${ref}` });
  for (const late of [false, true]) {
    await w.reset();
    const kid = await w.kid();
    const stranger = await w.kid();
    await w.gymdeskPaid(kid, '2026-12-25', 9800, { kind: 'other', words: 'Front desk' });
    await decide(kid, { action: 'not_tuition', note: 'Uniform' });
    const [row, ...more] = await other();
    assert.deepEqual([row.memberNames, row.cents, row.on, row.words, row.by, row.note, more.length], [`${kid.name} Sample`, 9800, '2026-12-25', 'Front desk', 'owner@example.test', 'Uniform', 0]);
    if (late) await w.run();
    await refuses(takeBack(stranger, row.ref), 'nothing_to_answer');
    await refuses(call('POST', `/v1/admin/billing/schedules/${kid.schedule}/decide`, { action: 'tuition_after_all', dueOn: '2027-01-01', payment: `gymdesk:${row.ref}` }, { ...owner, role: 'staff', locationIds: ['waunakee'] }), 'forbidden');
    assert.deepEqual(await takeBack(kid, row.ref), { status: 'tuition_after_all', charged: false });
    await refuses(takeBack(kid, row.ref), 'nothing_to_answer');
    assert.equal((await other()).length, 0);
    const twice = (await call('GET', '/v1/admin/billing/attention')).paidTwice;
    if (late) assert.deepEqual(twice.map((one: any) => [one.scheduleId, one.gymdeskCents]), [[kid.schedule, 9800]]);
    else assert.deepEqual([await why(kid), twice.length], [['gymdesk_unclear'], 0]);
    // Said once more, it counts for nothing again.
    if (!late) {
      await decide(kid, { action: 'not_tuition' });
      assert.deepEqual([await why(kid), (await other()).length], [['charge'], 1]);
    }
  }
  // Bills it had closed are closed again by the next run.
  await w.reset();
  const kids = await pair();
  await w.gymdeskPaid(kids[0], '2026-12-30', 27000);
  await w.run();
  await decide(kids[0], { action: 'not_tuition' });
  await takeBack(kids[0], (await other())[0].ref);
  await w.at('2027-01-02').run();
  for (const kid of kids) assert.deepEqual([(await w.item(kid, '2027-01-01')).status, await w.ledger(kid, '2027-01-01')], ['settled', 'settled']);
  assert.equal(w.charges.length, 0);
});

test('a gala, a booking, or a down payment for one child does not hold a brother\'s or sister\'s later bill', async () => {
  for (const [dueOn, words, status] of [
    ['2027-01-11', 'Booking: Gala Dinner', 'paid'], ['2027-01-05', 'Booking: Gala Dinner', 'paid'], ['2027-01-05', 'Down payment', 'paid'], ['2027-01-05', 'Booking: Gala Dinner', 'pending'],
  ]) for (const cents of [37500, 36800]) {
    await w.reset();
    const kids = await family(19900, { cents: 16900, dueOn });
    await w.gymdeskPaid(kids[0], '2026-12-23', cents, { kind: words === 'Down payment' ? 'other' : 'booking', words, status });
    await w.run();
    // The child it names still has the question.
    assert.equal((await waitingFor(kids[0]))?.reason, status === 'paid' ? 'gymdesk_unclear' : 'gymdesk_pending');
    await w.through('2027-01-02', '2027-01-12');
    assert.deepEqual(w.charges.map(charge => [charge.at, charge.cents]), [[dueOn, 16900]], `${cents} ${words} ${status}, due ${dueOn}`);
  }
});

test('a sign-up fee or an upgrade is a question in any category, and the student\'s own plan and an old plan name are not', async () => {
  const cases: Array<[string, string, string]> = [
    ['Membership', 'Athlete Development sign-up fee', 'gymdesk_unclear'], ['Membership', 'ADP upgrade', 'gymdesk_unclear'], ['Membership', 'Registration fee', 'gymdesk_unclear'],
    ['Recurring', 'Athlete Development sign-up fee', 'gymdesk_unclear'], ['Recurring', 'Upgrade fee', 'gymdesk_unclear'], ['Membership', 'Enrollment Fee', 'gymdesk_unclear'],
    ['Membership', 'Athlete Development upgrade fee', 'gymdesk_payment'], ['Recurring', 'ADP Upgrade', 'gymdesk_payment'], ['Membership', 'Athlete Development', 'gymdesk_payment'], ['Membership', '', 'gymdesk_payment'],
  ];
  const kids: Kid[] = [];
  for (const [kind, words] of cases) {
    const kid = await w.kid({ cents: 29900, planName: 'Athlete Development upgrade fee' });
    await w.gymdeskPaid(kid, '2026-12-23', 29900, { kind, words });
    kids.push(kid);
  }
  assert.deepEqual(await why(...kids), cases.map(([, , reason]) => reason));
  // One fee that is two children's bills together.
  await w.reset();
  const two = await family(19900, 9900);
  await w.gymdeskPaid(two[0], '2026-12-23', 29800, { kind: 'Membership', words: 'Sign-up fee' });
  await w.run();
  assert.deepEqual([await why(...two), w.charges.length], [['gymdesk_unclear', 'gymdesk_unclear'], 0]);
});

test('a booking or a uniform bought after the charge does not hold the next bill, and a second tuition payment still does', async () => {
  const kids: Kid[] = [];
  for (const [cents, over] of [
    [4500, { kind: 'booking', words: 'Booking: Saturday Clinic' }], [4500, { kind: 'other', words: 'Uniform' }], [12500, { kind: 'booking', words: 'Booking: Gala Dinner' }], [16900, { kind: 'recurring', words: 'Standard' }],
  ] as Array<[number, Record<string, unknown>]>) {
    const kid = await w.kid({ cents: 16900 });
    await w.gymdeskPaid(kid, '2027-01-04', cents, over);
    kids.push(kid);
  }
  await w.through('2027-01-01', '2027-01-01');
  const { paidTwice } = await call('GET', '/v1/admin/billing/attention');
  assert.deepEqual(paidTwice.map((row: any) => row.scheduleId), [kids[3].schedule]);
  await w.at('2027-02-01').run();
  assert.deepEqual(w.charges.filter(charge => charge.at === '2027-02-01').map(charge => charge.profile).sort(), kids.slice(0, 3).map(kid => kid.profile).sort());
  assert.equal((await waitingFor(kids[3]))?.reason, 'gymdesk_also_paid');
});

test('a payment not called tuition that an owner was shown and charged past does not hold the next bill, and a tuition payment does', async () => {
  for (const [kind, later] of [['other', false], ['other', true], ['recurring', false]] as Array<[string, boolean]>) {
    const twice = later || kind === 'recurring';
    await w.reset();
    const kid = await w.kid({ cents: 18900 });
    // Nothing in the words says what it was for.
    await w.gymdeskPaid(kid, '2026-12-23', 12500, { kind, words: 'Front desk' });
    await w.run();
    const row = await waitingFor(kid);
    assert.equal((await decide(kid, { action: 'charge_now', confirm: true, expectedCents: 18900, gymdeskSeen: [{ ref: row.gymdeskPaid[0].ref, status: 'paid' }] })).status, 'charged');
    if (later) await w.gymdeskPaid(kid, '2027-01-04', 18900);
    assert.equal((await call('GET', '/v1/admin/billing/attention')).paidTwice.length, twice ? 1 : 0);
    await w.through('2027-01-02', '2027-02-01');
    assert.deepEqual(w.charges.map(charge => charge.at), twice ? ['2027-01-01'] : ['2027-01-01', '2027-02-01']);
  }
});

test('the exact price with the month in its words is a question also some days too early, and one for another month is not', async () => {
  const early: Array<[string, string, string, string, number, boolean]> = [
    ['every_2_weeks', '2027-01-01', '2026-12-22', 'January tuition', 12900, true], ['monthly', '2027-01-01', '2026-12-20', 'Jan. tuition', 12900, true], ['weekly', '2027-01-05', '2027-01-01', 'January tuition', 12900, true],
    // Another month, no month, another amount, the bill before it, something else, and long before.
    ['monthly', '2027-01-01', '2026-12-20', 'December tuition', 12900, false], ['monthly', '2027-01-01', '2026-12-20', 'Tuition', 12900, false], ['monthly', '2027-01-01', '2026-12-20', 'January tuition', 5000, false],
    ['every_2_weeks', '2027-01-15', '2027-01-04', 'January tuition', 12900, false], ['monthly', '2027-01-01', '2026-12-20', 'January camp deposit', 12900, false], ['monthly', '2027-01-01', '2026-12-10', 'January tuition', 12900, false],
  ];
  for (const [cadence, dueOn, on, words, cents, asked] of early) {
    await w.reset();
    const kid = await w.kid({ cents: 12900, cadence, dueOn });
    await w.kid({ family: kid.family, card: false, cents: 9900, dueOn });
    await w.gymdeskPaid(kid, on, cents, { kind: 'other', words });
    await w.at(dueOn).run();
    assert.deepEqual([(await waitingFor(kid))?.reason, w.charges.map(charge => charge.cents).sort()], asked ? ['gymdesk_unclear', [9900]] : [undefined, [12900, 9900]], `${cadence} due ${dueOn}, ${words} on ${on}`);
    if (!asked) continue;
    const row = await waitingFor(kid);
    assert.match(row.reasonText, /^GymDesk took \$129\.00 for \w+ \d+ \(Jan.* tuition\) for this family\. Check whether it was for this bill\.$/);
    assert.equal((await decide(kid, { dueOn, action: 'paid', note: 'In GymDesk', payment: `gymdesk:${row.gymdeskPaid[0].ref}` })).status, 'settled');
  }
});
