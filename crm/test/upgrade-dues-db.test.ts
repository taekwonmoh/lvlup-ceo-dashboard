/**
 * Upgrade payments on a real database, with a pretend card network. Nothing leaves this machine.
 *
 *   - nothing is charged until a school lead or an owner presses, and each press is one charge
 *   - the fee carries the card fee, and every upgrade payment is booked as a membership fee, so none
 *     of them ever touches a tuition bill
 *   - a year in full: no bill inside the year is charged, and the first bill after it is a normal
 *     charge at the new price
 *   - a declined year charge puts the paid time back. No clear answer leaves it, and the next press
 *     asks about the same charge number
 *   - two presses at once make one charge
 *   - prepaid payments, closing a payment, the promotion on an open fee, and a year for a student
 *     who is already in ADP
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { planBillingRun } from '../src/billing-plan.ts';
import { chicagoToday } from '../src/dates.ts';
import { isMoneyPath } from '../src/money-schools.ts';
import { makeWorld, type Kid, type World } from './billing-world.ts';

// A pretend card network, put in place before anything can call out. It never passes a call on.
const realFetch = globalThis.fetch;
const gateway = {
  answer: 'approve' as 'approve' | 'decline' | 'drop',
  slowMs: 0,
  sent: [] as Array<{ amount: string; invoice: string; profile: string }>,
  next: 70000000000,
};
globalThis.fetch = (async (url: any, init: any) => {
  assert.match(String(url), /authorize\.net/, 'only the pretend card network is called');
  const request = JSON.parse(String(init?.body || '{}'));
  const [name, body] = Object.entries(request)[0] as [string, Record<string, any>];
  assert.equal(name, 'createTransactionRequest');
  const txn = body.transactionRequest;
  gateway.sent.push({ amount: String(txn.amount), invoice: String(txn.order?.invoiceNumber || ''), profile: String(txn.profile?.paymentProfile?.paymentProfileId || '') });
  if (gateway.slowMs) await new Promise(resolve => setTimeout(resolve, gateway.slowMs));
  if (gateway.answer === 'drop') throw new TypeError('network down');
  const messages = { resultCode: 'Ok', message: [{ code: 'I00001', text: 'Successful.' }] };
  if (gateway.answer === 'decline') {
    return new Response(JSON.stringify({ messages, transactionResponse: { responseCode: '2', transId: '0', errors: [{ errorCode: '2', errorText: 'This transaction has been declined.' }] } }), { status: 200 });
  }
  return new Response(JSON.stringify({ messages, transactionResponse: { responseCode: '1', transId: String(++gateway.next), accountNumber: 'XXXX1111', accountType: 'Visa', messages: [{ code: '1', description: 'Approved.' }] } }), { status: 200 });
}) as typeof fetch;

const TODAY = chicagoToday();
const plus = (days: number, from = TODAY) => new Date(Date.parse(from) + days * 86400000).toISOString().slice(0, 10);
const words = (iso: string) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
const DUE = plus(7) > '2027-01-05' ? plus(7) : '2027-01-05';

let w: World;
let owner = '';
let manager = '';
let desk = '';
let adp = '';

const flag = (key: string, on: boolean) => w.pool.query(`update crm_feature_flags set enabled = $2 where key = $1`, [key, on]);
const group = (name: string, planGroup: string) => w.pool.query(
  `insert into class_access_plans (name_key, name, plan_group) values (public.class_name_key($1), $1, $2) on conflict (name_key) do update set plan_group = excluded.plan_group`, [name, planGroup]);

before(async () => { w = await makeWorld('crm_upgrade_dues_test'); });
after(async () => { globalThis.fetch = realFetch; await w.pool.end(); });
beforeEach(async () => {
  await w.reset();
  await w.pool.query('truncate membership_transfers, scheduled_cancellations, membership_upgrades, membership_step_downs, scheduled_payment_overrides, billing_gateway_claims cascade');
  await w.pool.query(`update crm_feature_flags set enabled = (key in ('upgrade_flow', 'upgrade_paid_in_full')) where key like 'upgrade_%'`);
  // The school adds 3% on a card.
  await w.pool.query(`update merchant_accounts set pass_through = true where location_id = 'waunakee'`);
  Object.assign(gateway, { answer: 'approve', slowMs: 0, sent: [] });
  const login = (role: string, access: Record<string, boolean>) => w.login({
    role: 'staff', platformRole: role, email: `${role}@example.test`, locationIds: ['waunakee', 'eastmad'], canFinance: access.revenue === true, access,
  });
  owner = w.login();
  manager = login('school_lead', { revenue: true, billing: true });
  desk = login('front_desk', { pos: true });
  adp = await w.plan('waunakee', 'Athlete Development Program', 25900);
  await group('Standard', 'standard');
  await group('Athlete Development Program', 'adp');
  await group('Tiger Leaders', 'tigers');
});

const change = (who: string, kid: Kid, body: Record<string, unknown>) => w.call(who, 'POST', `/v1/memberships/${kid.membership}/transfer`, body);
const ok = (out: { status: number; body: any }) => { assert.equal(out.status, 200, JSON.stringify(out.body)); return out.body; };
const refused = (out: { status: number; body: any }, status: number, code: string, message?: string) => {
  assert.equal(out.status, status, JSON.stringify(out.body));
  assert.equal(out.body.error.code, code, JSON.stringify(out.body));
  if (message != null) assert.equal(out.body.error.message, message);
};
const methodOf = async (kid: Kid) => (await w.one(`select id::text as id from payment_profiles where family_id = $1 order by created_at desc limit 1`, [kid.family])).id as string;
const dueRow = (id: string) => w.one(
  `select state, attempts, amount_cents, payment_ref, invoice_number, paid_on::text as paid_on, prev_paid_through, closed_by, closed_note from membership_upgrade_dues where id = $1`, [id]);
const paidThrough = async (kid: Kid) => {
  const bill = await w.one(`select paid_through_on::text as on, coalesce(crm_next_bill_on, gymdesk_next_bill_on)::text as next from imported_billing_schedules where id = $1`, [kid.schedule]);
  const membership = await w.one(`select paid_through_on::text as on, next_bill_on::text as next from memberships where id = $1`, [kid.membership]);
  return { bill: bill.on, billNext: bill.next, membership: membership.on, membershipNext: membership.next };
};
const ledger = () => w.rows(`select kind, amount_cents, fee_cents, total_cents, claim_key, description, source, member_id::text as member_id from manual_payments where entry_type = 'payment' order by recorded_at, line_no`);
const take = (who: string, due: { upgradeId: string; dueId: string }, body: Record<string, unknown>, env: Record<string, string> = {}) =>
  w.call(who, 'POST', `/v1/upgrades/${due.upgradeId}/dues/${due.dueId}/take`, body, env);
const close = (who: string, due: { upgradeId: string; dueId: string }, body: Record<string, unknown>) => w.call(who, 'POST', `/v1/upgrades/${due.upgradeId}/dues/${due.dueId}/close`, body);
const billOf = async (kid: Kid, on: string) => (await planBillingRun(w.pool as any, { on, locationIds: ['waunakee'] })).lines.filter(one => one.membershipId === kid.membership);

/** An ADP upgrade saved by the front desk, made today. Returns what is still to pay. */
async function upgraded(over: { cadence?: string; upgrade?: Record<string, unknown>; effectiveOn?: string } = {}) {
  const kid = await w.kid({ cents: 19900, cadence: over.cadence || 'monthly', dueOn: DUE, anchor: Number(DUE.slice(8, 10)) });
  const saved = ok(await change(desk, kid, { toPlanId: adp, effectiveOn: over.effectiveOn, upgrade: { agreed: true, ...over.upgrade } }));
  const dues = saved.upgrade.dues as Array<{ upgradeId: string; dueId: string; kind: string; amountCents: number }>;
  return { kid, method: await methodOf(kid), upgrade: saved.upgrade, fee: dues.find(due => due.kind === 'fee')!, year: dues.find(due => due.kind === 'year')!, dues };
}

// ---------------------------------------------------------------------------
// The fee
// ---------------------------------------------------------------------------

test('the fee: a quote charges nothing, the press is one charge with the card fee, and it is a membership fee, never tuition', async () => {
  const { kid, method, fee } = await upgraded();
  assert.equal(gateway.sent.length, 0);
  // The front desk does not charge a card outside the register.
  refused(await take(desk, fee, { paymentMethodId: method, expectedTotalCents: 35947 }), 403, 'forbidden');
  assert.equal((await dueRow(fee.dueId)).state, 'due');

  const quote = ok(await take(manager, fee, { quote: true, paymentMethodId: method }));
  assert.deepEqual([quote.enabled, quote.charged, quote.priced.listCents, quote.priced.feeCents, quote.priced.totalCents], [false, false, 34900, 1047, 35947]);
  assert.match(quote.methodLabel, /Visa/);
  assert.deepEqual([quote.due.state, quote.due.canTake], ['due', true]);
  // With card charging turned off the press is a quote too.
  const off = ok(await take(manager, fee, { paymentMethodId: method, expectedTotalCents: 35947 }, { BILLING_CHARGES_ENABLED: '0' }));
  assert.deepEqual([off.enabled, off.charged], [false, false]);
  assert.equal(gateway.sent.length, 0);
  assert.deepEqual([(await dueRow(fee.dueId)).state, (await dueRow(fee.dueId)).attempts], ['due', 0]);

  // A total the screen did not show is refused before the card network, and the payment is open again.
  refused(await take(manager, fee, { paymentMethodId: method, expectedTotalCents: 34900 }), 409, 'total_changed');
  assert.equal(gateway.sent.length, 0);
  assert.equal((await dueRow(fee.dueId)).state, 'due');

  const paid = ok(await take(manager, fee, { paymentMethodId: method, expectedTotalCents: 35947 }));
  assert.deepEqual([paid.charged, paid.due.state, paid.due.paidOn, paid.due.canTake], [true, 'paid', TODAY, false]);
  assert.equal(gateway.sent.length, 1);
  assert.equal(gateway.sent[0].amount, '359.47');
  const row = await dueRow(fee.dueId);
  assert.equal(row.state, 'paid');
  assert.ok(row.payment_ref && row.invoice_number);
  const book = await ledger();
  assert.equal(book.length, 1);
  assert.deepEqual([book[0].kind, book[0].amount_cents, book[0].fee_cents, book[0].total_cents, book[0].description, book[0].member_id], ['membership_fee', 34900, 1047, 35947, 'Upgrade fee', kid.member]);
  assert.match(book[0].claim_key, new RegExp(`^upg:${fee.dueId}:\\d+$`));

  // Pressing again charges nothing.
  refused(await take(manager, fee, { paymentMethodId: method, expectedTotalCents: 35947 }), 409, 'already_closed', 'This upgrade payment is already closed. Nothing was charged.');
  assert.equal(gateway.sent.length, 1);

  // The fee payment never touches a tuition bill: the next bill is a normal charge at the new price.
  const bills = await billOf(kid, DUE);
  assert.deepEqual(bills.map(one => [one.dueOn, one.action, one.reason, one.priceCents, one.tuitionCents, one.creditCents, one.deskPaidCents, one.settledWith.length]), [[DUE, 'charge', null, 25900, 25900, 0, 0, 0]]);
});

test('the route for a charge outside the register still refuses a membership fee, with every upgrade switch on', async () => {
  await w.pool.query(`update crm_feature_flags set enabled = true where key like 'upgrade_%'`);
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  const out = await w.call(owner, 'POST', '/v1/billing/charges', {
    locationId: 'waunakee', memberId: kid.member, category: 'membership_fee', amountCents: 34900, paymentMethodId: await methodOf(kid), expectedTotalCents: 35947,
    idempotencyKey: 'upgrade-fee-by-hand-1', internal: { membershipFee: true },
  });
  refused(out, 400, 'bad_category', 'Choose what this charge is for.');
  assert.equal(gateway.sent.length, 0);
  assert.deepEqual(await ledger(), []);
});

test('a declined fee is open again, and the next press is a new charge number', async () => {
  const { method, fee } = await upgraded();
  gateway.answer = 'decline';
  const out = await take(manager, fee, { paymentMethodId: method, expectedTotalCents: 35947 });
  refused(out, 402, 'charge_declined');
  assert.deepEqual([out.body.charged, out.body.due.state, out.body.due.canTake], [false, 'due', true]);
  assert.deepEqual([(await dueRow(fee.dueId)).state, (await dueRow(fee.dueId)).attempts], ['due', 1]);
  gateway.answer = 'approve';
  ok(await take(manager, fee, { paymentMethodId: method, expectedTotalCents: 35947 }));
  assert.deepEqual([(await dueRow(fee.dueId)).state, (await dueRow(fee.dueId)).attempts], ['paid', 2]);
  assert.equal(gateway.sent.length, 2);
  assert.notEqual(gateway.sent[0].invoice, gateway.sent[1].invoice);
  assert.deepEqual((await ledger()).map(row => row.claim_key), [`upg:${fee.dueId}:2`]);
});

test('no clear answer: the payment stays "charging", the next press asks about the same number, and nothing is sent twice', async () => {
  const { kid, method, fee } = await upgraded();
  gateway.answer = 'drop';
  const out = await take(manager, fee, { paymentMethodId: method, expectedTotalCents: 35947 });
  refused(out, 502, 'charge_unconfirmed');
  assert.deepEqual([out.body.due.state, out.body.due.canTake], ['charging', true]);
  assert.equal(gateway.sent.length, 1);
  gateway.answer = 'approve';
  // Check again: the same charge number, and the card network is not asked to charge again.
  const again = await take(manager, fee, { paymentMethodId: method, expectedTotalCents: 35947 });
  refused(again, 502, 'charge_unconfirmed');
  assert.equal(gateway.sent.length, 1);
  assert.deepEqual([(await dueRow(fee.dueId)).state, (await dueRow(fee.dueId)).attempts], ['charging', 1]);
  assert.deepEqual((await w.rows(`select idempotency_key from billing_gateway_claims`)).map(row => row.idempotency_key), [`upg:${fee.dueId}:1`]);
  // It cannot be closed while nobody knows.
  refused(await close(owner, fee, { outcome: 'not_owed', note: 'Waived' }), 409, 'charge_unconfirmed', 'Authorize.net has not confirmed a charge for this payment. Look it up under Charges to check first.');
  // It is on the list of payments to take, to be checked again.
  const list = ok(await w.call(manager, 'GET', '/v1/upgrades/due?locationId=waunakee'));
  assert.deepEqual(list.dues.map((due: any) => [due.dueId, due.state, due.memberId, due.programName]), [[fee.dueId, 'charging', kid.member, 'Athlete Development Program']]);

  // Staff looked it up: it went through. The next press says so and charges nothing more.
  await w.pool.query(`update billing_gateway_claims set status = 'approved', staff_reason = null, needs_staff = false, gateway_trans_id = '70000000999' where idempotency_key = $1`, [`upg:${fee.dueId}:1`]);
  const done = ok(await take(manager, fee, { paymentMethodId: method, expectedTotalCents: 35947 }));
  assert.deepEqual([done.charged, done.duplicate, done.due.state], [true, true, 'paid']);
  assert.equal(gateway.sent.length, 1);
  assert.deepEqual((await ledger()).map(row => [row.kind, row.amount_cents, row.claim_key]), [['membership_fee', 34900, `upg:${fee.dueId}:1`]]);
});

test('no clear answer, then staff find it was declined: the payment is open again without another call', async () => {
  const { method, fee } = await upgraded();
  gateway.answer = 'drop';
  refused(await take(manager, fee, { paymentMethodId: method, expectedTotalCents: 35947 }), 502, 'charge_unconfirmed');
  await w.pool.query(`update billing_gateway_claims set status = 'declined', staff_reason = 'declined', needs_staff = false where idempotency_key = $1`, [`upg:${fee.dueId}:1`]);
  gateway.answer = 'approve';
  const out = await take(manager, fee, { paymentMethodId: method, expectedTotalCents: 35947 });
  refused(out, 402, 'charge_declined', 'The payment did not go through. Nothing was charged. Press the button to try again.');
  assert.equal(gateway.sent.length, 1);
  assert.deepEqual([(await dueRow(fee.dueId)).state, (await dueRow(fee.dueId)).attempts], ['due', 1]);
  ok(await take(manager, fee, { paymentMethodId: method, expectedTotalCents: 35947 }));
  assert.equal(gateway.sent.length, 2);
  assert.equal((await dueRow(fee.dueId)).state, 'paid');
});

test('two presses at once make one charge', async () => {
  const { method, fee } = await upgraded();
  gateway.slowMs = 150;
  const both = await Promise.all([
    take(manager, fee, { paymentMethodId: method, expectedTotalCents: 35947 }),
    take(owner, fee, { paymentMethodId: method, expectedTotalCents: 35947 }),
  ]);
  assert.equal(gateway.sent.length, 1, JSON.stringify(both.map(one => one.body)));
  assert.equal(both.filter(one => one.status === 200 && one.body.charged === true && one.body.duplicate !== true).length, 1, JSON.stringify(both.map(one => [one.status, one.body.error?.code])));
  gateway.slowMs = 0;
  // Whatever the second one was told, the payment is paid once.
  ok(await w.call(manager, 'GET', '/v1/upgrades/due?locationId=waunakee'));
  assert.deepEqual([(await dueRow(fee.dueId)).state, (await dueRow(fee.dueId)).attempts], ['paid', 1]);
  assert.equal((await ledger()).length, 1);
});

// ---------------------------------------------------------------------------
// A year in full
// ---------------------------------------------------------------------------

test('a year in full: no bill inside the year is charged, and the first bill after it is a normal charge at the new price', async () => {
  const { kid, method, year, fee } = await upgraded({ cadence: 'every_4_weeks', upgrade: { payInFull: true } });
  const through = plus(363, DUE);
  const after = plus(364, DUE);
  // 13 x $254.00 less 15 percent is $2,806.70. On a card the school adds 3%: $84.20.
  assert.equal(year.amountCents, 280670);
  assert.deepEqual((await billOf(kid, DUE)).map(one => [one.action, one.priceCents]), [['charge', 25400]]);
  const quote = ok(await take(manager, year, { quote: true, paymentMethodId: method }));
  assert.deepEqual([quote.priced.listCents, quote.priced.feeCents, quote.priced.totalCents], [280670, 8420, 289090]);
  assert.deepEqual(await paidThrough(kid), { bill: null, billNext: DUE, membership: null, membershipNext: DUE });

  const paid = ok(await take(manager, year, { paymentMethodId: method, expectedTotalCents: 289090 }));
  assert.deepEqual([paid.charged, paid.due.state, paid.due.coversFrom, paid.due.coversThrough], [true, 'paid', DUE, through]);
  assert.deepEqual(gateway.sent.map(one => one.amount), ['2890.90']);
  assert.deepEqual(await paidThrough(kid), { bill: through, billNext: DUE, membership: through, membershipNext: after });
  const book = await ledger();
  assert.deepEqual(book.map(row => [row.kind, row.amount_cents, row.fee_cents, row.description]), [['membership_fee', 280670, 8420, `Year paid in full, ${words(DUE)} through ${words(through)}`]]);
  assert.deepEqual((await dueRow(year.dueId)).prev_paid_through, { membership: { paidThroughOn: null, nextBillOn: DUE }, bills: { [kid.schedule]: null } });

  // (i) The morning job on every bill day of the year, with a pretend card network: nobody is charged.
  const days = Array.from({ length: 13 }, (_, k) => plus(28 * k, DUE));
  for (const day of days) {
    assert.deepEqual((await billOf(kid, day)).filter(one => one.action === 'charge'), [], day);
    await w.at(day).run();
  }
  assert.deepEqual(w.charges, []);
  // (ii) The first bill after the year: a normal charge at the new price. The year payment covers, parts and holds none of it.
  assert.equal(await w.nextBill(kid), after);
  const next = await billOf(kid, after);
  assert.deepEqual(next.map(one => [one.dueOn, one.action, one.reason, one.priceCents, one.tuitionCents, one.creditCents, one.deskPaidCents, one.deskSeenCents, one.settledWith.length, one.openPayments.length]),
    [[after, 'charge', null, 25400, 25400, 0, 0, 0, 0, 0]]);
  await w.at(after).run();
  assert.deepEqual((w.charges as Array<{ at: string; cents: number }>).map(charge => [charge.at, charge.cents]), [[after, 25400 + 762]]);
  // (iii) The fee is its own payment, still open, and no tuition bill was closed with it.
  assert.equal((await dueRow(fee.dueId)).state, 'due');
});

test('a year payment taken close to the first bill of the year does not pay any bill outside the year', async () => {
  // The lump is paid a week before the first bill. It must not count for the bill after the year.
  const { kid, method, year } = await upgraded({ cadence: 'monthly', upgrade: { payInFull: true } });
  ok(await take(manager, year, { paymentMethodId: method, expectedTotalCents: Math.floor((264180 * 103 + 50) / 100) }));
  const covers = (await dueRow(year.dueId));
  assert.equal(covers.state, 'paid');
  const through = (await paidThrough(kid)).bill as string;
  const after = plus(1, through);
  // Walk the bill day to the end of the year without charging anybody.
  for (let on = DUE; on <= through;) {
    await w.at(on).run();
    const next = await w.nextBill(kid);
    if (next === on) break;
    on = next;
  }
  assert.deepEqual(w.charges, []);
  assert.equal(await w.nextBill(kid), after);
  assert.deepEqual((await billOf(kid, after)).map(one => [one.action, one.reason, one.tuitionCents, one.deskPaidCents, one.settledWith.length]), [['charge', null, 25900, 0, 0]]);
});

test('a declined year charge puts the paid time back as it was', async () => {
  const { kid, method, year } = await upgraded({ cadence: 'every_4_weeks', upgrade: { payInFull: true } });
  const before = await paidThrough(kid);
  gateway.answer = 'decline';
  const out = await take(manager, year, { paymentMethodId: method, expectedTotalCents: 289090 });
  refused(out, 402, 'charge_declined');
  assert.equal(out.body.due.state, 'due');
  assert.deepEqual(await paidThrough(kid), before);
  assert.deepEqual((await billOf(kid, DUE)).map(one => [one.action, one.priceCents]), [['charge', 25400]]);
  assert.deepEqual(await ledger(), []);
  const audit = await w.rows(`select action from audit_log where entity_id = $1 and action like 'upgrade_year%' order by at`, [kid.membership]);
  assert.deepEqual(audit.map(row => row.action), ['upgrade_year_dates_set', 'upgrade_year_dates_put_back']);
  // A total the screen did not show: refused before the card network, and the dates are back too.
  gateway.answer = 'approve';
  refused(await take(manager, year, { paymentMethodId: method, expectedTotalCents: 1 }), 409, 'total_changed');
  assert.deepEqual(await paidThrough(kid), before);
  assert.equal((await dueRow(year.dueId)).state, 'due');
  assert.equal(gateway.sent.length, 1);
});

test('a year charge with no clear answer leaves the paid time in place, so the family is not billed while nobody knows', async () => {
  const { kid, method, year } = await upgraded({ cadence: 'every_4_weeks', upgrade: { payInFull: true } });
  const through = plus(363, DUE);
  gateway.answer = 'drop';
  refused(await take(manager, year, { paymentMethodId: method, expectedTotalCents: 289090 }), 502, 'charge_unconfirmed');
  assert.equal((await dueRow(year.dueId)).state, 'charging');
  assert.deepEqual([(await paidThrough(kid)).bill, (await paidThrough(kid)).membership], [through, through]);
  // The morning job does not bill the family.
  assert.deepEqual((await billOf(kid, DUE)).filter(one => one.action === 'charge'), []);
  // The second press reuses the key and sends nothing.
  gateway.answer = 'approve';
  refused(await take(manager, year, { paymentMethodId: method, expectedTotalCents: 289090 }), 502, 'charge_unconfirmed');
  assert.equal(gateway.sent.length, 1);
  assert.deepEqual((await w.rows(`select idempotency_key from billing_gateway_claims`)).map(row => row.idempotency_key), [`upg:${year.dueId}:1`]);
  assert.deepEqual([(await paidThrough(kid)).bill, (await dueRow(year.dueId)).attempts], [through, 1]);
  // Staff find it was declined: the dates go back and it is open again.
  await w.pool.query(`update billing_gateway_claims set status = 'declined', staff_reason = 'declined', needs_staff = false where idempotency_key = $1`, [`upg:${year.dueId}:1`]);
  ok(await w.call(manager, 'GET', `/v1/upgrades?memberId=${kid.member}`));
  assert.equal((await dueRow(year.dueId)).state, 'due');
  assert.deepEqual(await paidThrough(kid), { bill: null, billNext: DUE, membership: null, membershipNext: DUE });
});

test('a year payment waits for an old price bill, and is out of date once the first new bill was charged', async () => {
  // The change starts after the next bill, so that bill is still at the old price.
  const start = plus(3, DUE);
  const { kid, method, year, upgrade } = await upgraded({ cadence: 'every_4_weeks', effectiveOn: start, upgrade: { payInFull: true } });
  const first = plus(28, DUE);
  assert.deepEqual([year.amountCents, upgrade.dues.find((due: any) => due.kind === 'year').coversFrom], [280670, first]);
  const view = ok(await w.call(manager, 'GET', `/v1/upgrades?memberId=${kid.member}`)).upgrades[0].dues.find((due: any) => due.kind === 'year');
  assert.deepEqual([view.canTake, view.why], [false, 'year_too_early']);
  refused(await take(manager, year, { paymentMethodId: method, expectedTotalCents: 289090 }), 409, 'year_too_early', `A bill at the old price is due on ${words(DUE)}. Take the year payment after that bill.`);
  assert.deepEqual([(await dueRow(year.dueId)).state, (await paidThrough(kid)).bill], ['due', null]);
  // The first new bill was already charged: the year would cover a bill that is paid.
  await w.pool.query(`update imported_billing_schedules set crm_next_bill_on = $2::date, gymdesk_next_bill_on = $2::date where id = $1`, [kid.schedule, plus(56, DUE)]);
  refused(await take(manager, year, { paymentMethodId: method, expectedTotalCents: 289090 }), 409, 'year_out_of_date', `The bill for ${words(first)} was already charged. This year payment is out of date. Ask an owner.`);
  assert.equal(gateway.sent.length, 0);
  assert.equal((await paidThrough(kid)).bill, null);
});

test('a year payment does not pay an older bill that was declined and is still being tried', async () => {
  // The change starts after the next bill, so that bill is at the old price. Its card is declined.
  const start = plus(3, DUE);
  const { kid, method, year } = await upgraded({ cadence: 'every_4_weeks', effectiveOn: start, upgrade: { payInFull: true } });
  w.answers.set(kid.profile, ['decline']);
  await w.at(DUE).run();
  assert.equal((w.charges as unknown[]).length, 1);
  const first = plus(28, DUE);
  assert.equal(await w.nextBill(kid), first);
  const open = await w.item(kid, DUE);
  assert.ok(open.retry_on, JSON.stringify(open));
  // The year is paid now, a few days from the old bill. Booked as tuition it closed that bill, so it is booked as a membership fee.
  ok(await take(manager, year, { paymentMethodId: method, expectedTotalCents: 289090 }));
  const retry = (await planBillingRun(w.pool as any, { on: new Date(open.retry_on).toISOString().slice(0, 10), locationIds: ['waunakee'] })).lines.filter(one => one.membershipId === kid.membership);
  assert.deepEqual(retry.map(one => [one.kind, one.dueOn, one.action, one.reason, one.deskPaidCents, one.settledWith.length]), [['retry', DUE, 'charge', null, 0, 0]]);
});

test('year and prepaid payments are not taken while paid in full is off', async () => {
  const { kid, method, year } = await upgraded({ cadence: 'every_4_weeks', upgrade: { payInFull: true } });
  await flag('upgrade_paid_in_full', false);
  refused(await take(manager, year, { paymentMethodId: method, expectedTotalCents: 289090 }), 404, 'not_found');
  const view = ok(await w.call(manager, 'GET', `/v1/upgrades?memberId=${kid.member}`)).upgrades[0].dues.find((due: any) => due.kind === 'year');
  assert.deepEqual([view.canTake, view.why], [false, 'switch']);
  refused(await w.call(manager, 'POST', `/v1/memberships/${kid.membership}/upgrade-year`, { preview: true }), 404, 'not_found');
  assert.equal(gateway.sent.length, 0);
});

// ---------------------------------------------------------------------------
// Prepaid payments
// ---------------------------------------------------------------------------

async function prepaid(choice: 'extra' | 'lump', periods: number, through = plus(200)) {
  const kid = await w.kid({ cents: 19900, dueOn: plus(1, through) });
  await w.pool.query(`update memberships set prepaid = true, paid_through_on = $2::date where id = $1`, [kid.membership, through]);
  await w.pool.query(`update imported_billing_schedules set paid_through_on = $2::date where id = $1`, [kid.schedule, through]);
  const saved = ok(await change(manager, kid, { toPlanId: adp, amountCents: 25900, upgrade: { agreed: true, prepaid: { rhythm: 'monthly', periodsLeft: periods, choice } } }));
  return { kid, method: await methodOf(kid), dues: saved.upgrade.dues as Array<{ upgradeId: string; dueId: string; kind: string; amountCents: number; seq: number; dueOn: string; canTake: boolean; why: string }>, through };
}

test('prepaid extras are taken one by one, each on or after its day, and the paid time never moves', async () => {
  const { kid, method, dues, through } = await prepaid('extra', 3);
  const extras = dues.filter(due => due.kind === 'prepaid_extra');
  assert.deepEqual(extras.map(due => [due.seq, due.amountCents, due.canTake, due.why]), [[1, 6000, true, ''], [2, 6000, false, 'not_yet'], [3, 6000, false, 'not_yet']]);
  refused(await take(manager, extras[1], { paymentMethodId: method, expectedTotalCents: 6180 }), 409, 'not_yet', `This is due on ${words(extras[1].dueOn)}.`);
  const paid = ok(await take(manager, extras[0], { paymentMethodId: method, expectedTotalCents: 6180 }));
  assert.equal(paid.due.state, 'paid');
  assert.deepEqual(gateway.sent.map(one => one.amount), ['61.80']);
  assert.deepEqual((await ledger()).map(row => [row.kind, row.amount_cents, row.fee_cents, row.description]), [['membership_fee', 6000, 180, 'Upgrade extra 1 of 3']]);
  assert.deepEqual([(await paidThrough(kid)).bill, (await paidThrough(kid)).membership], [through, through]);
  // Only what is due today is on the list. Nothing is charged by itself.
  const list = ok(await w.call(manager, 'GET', '/v1/upgrades/due?locationId=waunakee'));
  assert.deepEqual(list.dues.map((due: any) => due.kind), ['fee']);
});

test('the rest of a prepaid year at once is one charge, and it does not pay the first bill after the prepaid time', async () => {
  // Prepaid through a day one week away, so the lump is paid close to the first bill. Booked as tuition it closed that bill.
  // No more periods are sold than fit before the paid through day, so the upgrade is saved with time left and the prepaid time then runs down.
  const { kid, method, dues } = await prepaid('lump', 6);
  const through = plus(6);
  await w.pool.query(`update memberships set paid_through_on = $2::date, next_bill_on = $3::date where id = $1`, [kid.membership, through, plus(1, through)]);
  await w.pool.query(`update imported_billing_schedules set paid_through_on = $2::date, crm_next_bill_on = $3::date, gymdesk_next_bill_on = $3::date where id = $1`, [kid.schedule, through, plus(1, through)]);
  const lump = dues.find(due => due.kind === 'prepaid_lump')!;
  // 6 x $60.00 less 15 percent is $306.00. The card fee is $9.18.
  assert.equal(lump.amountCents, 30600);
  ok(await take(manager, lump, { paymentMethodId: method, expectedTotalCents: 31518 }));
  assert.deepEqual((await ledger()).map(row => [row.kind, row.amount_cents, row.description]), [['membership_fee', 30600, 'Upgrade for the rest of the prepaid year']]);
  const first = plus(1, through);
  assert.deepEqual((await billOf(kid, first)).map(one => [one.dueOn, one.action, one.reason, one.priceCents, one.tuitionCents, one.deskPaidCents, one.settledWith.length, one.openPayments.length]),
    [[first, 'charge', null, 25900, 25900, 0, 0, 0]]);
});

// ---------------------------------------------------------------------------
// Closing a payment, and the promotion on an open fee
// ---------------------------------------------------------------------------

test('only an owner says a payment was paid another way or is not owed, with a note, and it moves no money', async () => {
  const { fee } = await upgraded();
  refused(await close(manager, fee, { outcome: 'paid_elsewhere', note: 'Check 1042' }), 403, 'forbidden', 'Only an owner can say this was paid another way or is not owed.');
  refused(await close(owner, fee, { outcome: 'paid_elsewhere', note: ' ' }), 400, 'note_required', 'Say how it was paid.');
  refused(await close(owner, fee, { outcome: 'not_owed' }), 400, 'note_required', 'Say why it is not owed.');
  refused(await close(owner, fee, { outcome: 'done', note: 'x' }), 400, 'bad_outcome', 'Only the background check is marked done here.');
  refused(await close(owner, fee, { outcome: 'gone', note: 'x' }), 400, 'bad_outcome');
  const out = ok(await close(owner, fee, { outcome: 'paid_elsewhere', note: 'Check 1042' }));
  assert.deepEqual([out.closed, out.charged, out.due.state, out.due.paidOn, out.due.canTake], [true, false, 'paid_elsewhere', TODAY, false]);
  const row = await dueRow(fee.dueId);
  assert.deepEqual([row.state, row.closed_by, row.closed_note], ['paid_elsewhere', 'owner@example.test', 'Check 1042']);
  refused(await close(owner, fee, { outcome: 'not_owed', note: 'Again' }), 409, 'already_closed');
  assert.equal(gateway.sent.length, 0);
  assert.deepEqual(await ledger(), []);
});

test('a year that was paid another way is still a paid year', async () => {
  const { kid, year } = await upgraded({ cadence: 'every_4_weeks', upgrade: { payInFull: true } });
  const through = plus(363, DUE);
  ok(await close(owner, year, { outcome: 'paid_elsewhere', note: 'Check 2001 for the year' }));
  assert.deepEqual([(await paidThrough(kid)).bill, (await paidThrough(kid)).membership], [through, through]);
  assert.deepEqual((await billOf(kid, DUE)).filter(one => one.action === 'charge'), []);
  // Not owed changes no dates: the family pays each bill as before.
  const other = await upgraded({ cadence: 'every_4_weeks', upgrade: { payInFull: true } });
  ok(await close(owner, other.year, { outcome: 'not_owed', note: 'Family changed their mind' }));
  assert.equal((await paidThrough(other.kid)).bill, null);
});

test('the promotion on an open fee can be changed inside the same limits, and a fee that is paid cannot', async () => {
  const { fee, upgrade, method } = await upgraded();
  const path = `/v1/upgrades/${upgrade.upgradeId}/fee-discount`;
  refused(await w.call(desk, 'POST', path, { discountCents: 10001, note: 'Spring' }), 409, 'discount_too_big', 'You can take up to $100.00 off the fee. Only an owner can take off more.');
  refused(await w.call(desk, 'POST', path, { discountCents: 5000 }), 409, 'discount_note_required', 'Name the promotion for the money off.');
  const less = ok(await w.call(desk, 'POST', path, { discountCents: 7500, note: 'Spring open house' }));
  assert.deepEqual(less.upgrade.fee, { listCents: 34900, discountCents: 7500, dueCents: 27400, discountNote: 'Spring open house', canChangeDiscount: true });
  assert.equal((await dueRow(fee.dueId)).amount_cents, 27400);
  const audit = (await w.rows(`select detail from audit_log where action = 'upgrade_fee_discount_changed'`))[0].detail;
  assert.deepEqual([audit.wasDiscountCents, audit.discountCents, audit.wasDueCents, audit.dueCents, audit.charged], [0, 7500, 34900, 27400, false]);
  // Back to no promotion.
  assert.equal(ok(await w.call(desk, 'POST', path, { discountCents: 0 })).upgrade.fee.dueCents, 34900);
  // The charge is for what the fee is now.
  ok(await w.call(manager, 'POST', path, { discountCents: 10000, note: 'Spring open house' }));
  ok(await take(manager, fee, { paymentMethodId: method, expectedTotalCents: 25647 }));
  assert.deepEqual(gateway.sent.map(one => one.amount), ['256.47']);
  refused(await w.call(owner, 'POST', path, { discountCents: 0 }), 409, 'already_closed', 'The fee is not open any more. The promotion cannot be changed.');

  // An owner takes the whole fee off: it is closed as not owed, and the amount stays for the record.
  const other = await upgraded();
  const all = ok(await w.call(owner, 'POST', `/v1/upgrades/${other.upgrade.upgradeId}/fee-discount`, { discountCents: 34900, note: 'Staff family' }));
  assert.deepEqual([all.upgrade.fee.dueCents, all.upgrade.dues[0].state], [0, 'not_owed']);
});

test('the background check is a reminder: nobody charges it here, and a manager marks it done', async () => {
  const legacy = await w.plan('waunakee', 'Legacy Training Team', 29900, 'every_4_weeks');
  await group('Legacy Training Team', 'legacy');
  const kid = await w.kid({ cents: 19900, cadence: 'every_4_weeks', dueOn: DUE });
  const saved = ok(await change(manager, kid, { toPlanId: legacy, upgrade: { agreed: true, backgroundCheck: true } }));
  const check = saved.upgrade.dues.find((due: any) => due.kind === 'background_check');
  refused(await take(owner, check, { paymentMethodId: await methodOf(kid), expectedTotalCents: 5150 }), 409, 'not_charged_here', 'It is not charged here.');
  refused(await close(desk, check, { outcome: 'done', note: 'Seen' }), 403, 'forbidden', 'A manager marks the background check done.');
  const done = ok(await close(manager, check, { outcome: 'done', note: 'Cleared on file' }));
  assert.equal(done.due.state, 'paid_elsewhere');
  assert.equal(gateway.sent.length, 0);
});

// ---------------------------------------------------------------------------
// A year for a student who is already in ADP
// ---------------------------------------------------------------------------

test('a manager adds a year in full for a student who is already in ADP: no change of plan and no fee', async () => {
  const kid = await w.kid({ cents: 25900, dueOn: DUE, planName: 'Athlete Development Program', anchor: Number(DUE.slice(8, 10)) });
  const path = `/v1/memberships/${kid.membership}/upgrade-year`;
  refused(await w.call(desk, 'POST', path, { preview: true }), 403, 'forbidden', 'A manager adds a year in full.');
  const seen = ok(await w.call(manager, 'POST', path, { preview: true }));
  assert.deepEqual([seen.year.offered, seen.year.payments, seen.year.eachCents, seen.year.fullCents, seen.year.lumpCents, seen.year.savesCents, seen.year.from], [true, 12, 25900, 310800, 264180, 46620, DUE]);
  refused(await w.call(manager, 'POST', path, { expectedLumpCents: 264181 }), 409, 'changed');
  const made = ok(await w.call(manager, 'POST', path, { expectedLumpCents: 264180 }));
  assert.deepEqual([made.upgrade.kind, made.upgrade.state, made.upgrade.transferId, made.upgrade.fee.listCents], ['year_only', 'active', null, 0]);
  assert.deepEqual(made.upgrade.dues.map((due: any) => [due.kind, due.amountCents, due.coversFrom, due.canTake]), [['year', 264180, DUE, true]]);
  refused(await w.call(manager, 'POST', path, { expectedLumpCents: 264180 }), 409, 'year_not_offered', 'A year in full is already set for this student.');
  assert.equal(gateway.sent.length, 0);
  // The same press, with the same order.
  const year = made.upgrade.dues[0];
  ok(await take(manager, year, { paymentMethodId: await methodOf(kid), expectedTotalCents: Math.floor((264180 * 103 + 50) / 100) }));
  assert.equal((await paidThrough(kid)).bill, year.coversThrough);
  // A standard student is not offered it here.
  const standard = await w.kid({ cents: 19900, dueOn: DUE });
  const no = ok(await w.call(manager, 'POST', `/v1/memberships/${standard.membership}/upgrade-year`, { preview: true }));
  assert.deepEqual([no.year.offered, no.year.whyNot, no.message], [false, 'group', 'A year in full here is for a student who is already in the Athlete Development Program.']);
  refused(await w.call(manager, 'POST', `/v1/memberships/${standard.membership}/upgrade-year`, { expectedLumpCents: 1 }), 409, 'year_not_offered');
});

test('a login without payments at a school does not see its upgrade payments', async () => {
  const { kid, fee, method } = await upgraded();
  const elsewhere = w.login({ role: 'staff', platformRole: 'school_lead', email: 'east@example.test', locationIds: ['eastmad'], canFinance: true, access: { revenue: true, billing: true } });
  refused(await take(elsewhere, fee, { paymentMethodId: method, expectedTotalCents: 35947 }), 404, 'not_found');
  assert.deepEqual(ok(await w.call(elsewhere, 'GET', `/v1/upgrades?memberId=${kid.member}`)).upgrades, []);
  assert.deepEqual(ok(await w.call(elsewhere, 'GET', '/v1/upgrades/due')).dues, []);
  refused(await w.call('', 'GET', '/v1/upgrades/due'), 401, 'unauthorized');
  // Every upgrade address is a money address: a login with payments at only one of its schools sees only that school.
  for (const path of [['v1', 'upgrades'], ['v1', 'upgrades', 'due'], ['v1', 'upgrades', fee.upgradeId, 'dues', fee.dueId, 'take'], ['v1', 'memberships', kid.membership, 'upgrade-year']]) {
    assert.equal(isMoneyPath('POST', path), true, path.join('/'));
  }
  const partly = w.login({
    role: 'staff', platformRole: 'school_lead', email: 'partly@example.test', locationIds: ['waunakee', 'eastmad'], moneySchools: ['eastmad'], canFinance: true, access: { revenue: true, billing: true },
  });
  refused(await take(partly, fee, { paymentMethodId: method, expectedTotalCents: 35947 }), 404, 'not_found');
  assert.deepEqual(ok(await w.call(partly, 'GET', '/v1/upgrades/due')).dues, []);
  assert.deepEqual(ok(await w.call(partly, 'GET', `/v1/upgrades?memberId=${kid.member}`)).upgrades, []);
  assert.equal(gateway.sent.length, 0);
});

// ---------------------------------------------------------------------------
// Round 2 review
// ---------------------------------------------------------------------------

const ENDED = 'This student is not in this program now. This is not charged here. An owner closes it.';
const listed = async (who = manager) => ok(await w.call(who, 'GET', '/v1/upgrades/due?locationId=waunakee')).dues as Array<Record<string, any>>;

test('a payment of an upgrade whose membership ended is not charged, and an owner can still close it', async () => {
  // The upgrade still waited when the membership was cancelled.
  const { kid, method, fee } = await upgraded({ effectiveOn: plus(5) });
  assert.deepEqual((await listed()).map(due => [due.kind, due.canTake, due.why]), [['fee', true, '']]);
  await w.pool.query(`update memberships set status = 'cancelled' where id = $1`, [kid.membership]);
  assert.deepEqual((await listed()).map(due => [due.kind, due.canTake, due.why]), [['fee', false, 'ended']]);
  for (const body of [{ quote: true, paymentMethodId: method }, { paymentMethodId: method, expectedTotalCents: 35947 }]) {
    refused(await take(manager, fee, body), 409, 'upgrade_ended', ENDED);
    refused(await take(owner, fee, body), 409, 'upgrade_ended', ENDED);
  }
  assert.equal(gateway.sent.length, 0);
  assert.deepEqual([(await dueRow(fee.dueId)).state, (await dueRow(fee.dueId)).attempts, (await ledger()).length], ['due', 0, 0]);
  // The owner closes it with a note. No money moves.
  ok(await close(owner, fee, { outcome: 'not_owed', note: 'Left before the upgrade' }));
  assert.equal((await dueRow(fee.dueId)).state, 'not_owed');
  assert.equal(gateway.sent.length, 0);
});

test('a waiting upgrade whose change was taken away, and an upgrade whose student is back on standard, are not charged', async () => {
  // The waiting change is gone and the upgrade row was left behind.
  const waits = await upgraded({ effectiveOn: plus(5) });
  await w.pool.query(`delete from membership_transfers where membership_id = $1`, [waits.kid.membership]);
  refused(await take(manager, waits.fee, { paymentMethodId: waits.method, expectedTotalCents: 35947 }), 409, 'upgrade_ended', ENDED);
  // The upgrade was made, then the student was moved back to standard before the fee was taken.
  // A manager cannot do that by themselves: an owner decides about the fee, and here leaves it open.
  const { kid, method, fee } = await upgraded();
  const standard = await w.plan('waunakee', 'Standard', 19900);
  refused(await change(manager, kid, { toPlanId: standard, amountCents: 19900 }), 409, 'fee_unpaid');
  ok(await change(owner, kid, { toPlanId: standard, amountCents: 19900, unpaidFee: { dueId: fee.dueId, decision: 'stays_open' } }));
  const view = ok(await w.call(manager, 'GET', `/v1/upgrades?memberId=${kid.member}`)).upgrades[0].dues[0];
  assert.deepEqual([view.kind, view.canTake, view.why], ['fee', false, 'ended']);
  refused(await take(manager, fee, { paymentMethodId: method, expectedTotalCents: 35947 }), 409, 'upgrade_ended', ENDED);
  assert.equal(gateway.sent.length, 0);
  // Upgraded again: no second fee is made, and the one fee is taken once.
  const again = ok(await change(desk, kid, { toPlanId: adp, upgrade: { agreed: true } }));
  assert.deepEqual(again.upgrade.dues, []);
  assert.deepEqual((await listed()).filter(due => due.memberId === kid.member).map(due => [due.kind, due.amountCents, due.canTake]), [['fee', 34900, true]]);
  ok(await take(manager, fee, { paymentMethodId: method, expectedTotalCents: 35947 }));
  assert.deepEqual(gateway.sent.map(one => one.amount), ['359.47']);
  assert.deepEqual((await listed()).filter(due => due.memberId === kid.member), []);
  const fees = await w.rows(`select d.state from membership_upgrade_dues d join membership_upgrades u on u.id = d.upgrade_id where u.member_id = $1 and d.kind = 'fee'`, [kid.member]);
  assert.deepEqual(fees, [{ state: 'paid' }]);
});

test('a try with no clear answer can still be checked after the membership ended', async () => {
  const { kid, method, fee } = await upgraded();
  gateway.answer = 'drop';
  const lost = await take(manager, fee, { paymentMethodId: method, expectedTotalCents: 35947 });
  assert.equal((await dueRow(fee.dueId)).state, 'charging', JSON.stringify(lost.body));
  await w.pool.query(`update memberships set status = 'cancelled' where id = $1`, [kid.membership]);
  const view = ok(await w.call(manager, 'GET', `/v1/upgrades?memberId=${kid.member}`)).upgrades[0].dues[0];
  assert.deepEqual([view.state, view.why], ['charging', '']);
  const next = await take(manager, fee, { paymentMethodId: method, expectedTotalCents: 35947 });
  assert.notEqual(next.body.error?.code, 'upgrade_ended');
  assert.equal(gateway.sent.length, 1, 'nothing new was sent');
});

test('before the fee is charged, staff read about a fee taken at the register and about approval', async () => {
  const { kid, method, fee } = await upgraded();
  const plain = ok(await take(manager, fee, { quote: true, paymentMethodId: method }));
  assert.equal('notes' in plain, false);
  await w.pool.query(
    `insert into manual_payments (payment_ref, location_id, member_id, family_id, paid_on, amount_cents, kind, method, method_label)
     values (gen_random_uuid(), 'waunakee', $1, $2, $3::date, 34900, 'membership_fee', 'card', 'Card')`, [kid.member, kid.family, plus(-1)]);
  const told = `A membership fee of $349.00 was paid at the register on ${words(plus(-1))}. If that was this upgrade fee, do not charge it again. Ask an owner to mark the fee as paid another way.`;
  assert.deepEqual(ok(await take(manager, fee, { quote: true, paymentMethodId: method })).notes, [told]);
  await flag('upgrade_lead_approval', true);
  assert.deepEqual(ok(await take(manager, fee, { quote: true, paymentMethodId: method })).notes, [told, 'Check that a school lead approved the application before you charge.']);
  // It is told, never decided: the press still charges once, and the upgrade payment itself is never read as a register fee.
  ok(await take(manager, fee, { paymentMethodId: method, expectedTotalCents: 35947 }));
  assert.equal(gateway.sent.length, 1);
  await w.pool.query(`delete from manual_payments where coalesce(claim_key, '') not like 'upg:%'`);
  const next = await upgraded({ cadence: 'every_4_weeks', upgrade: { payInFull: true } });
  assert.equal('notes' in ok(await take(manager, next.year, { quote: true, paymentMethodId: next.method })), false, 'a year payment has no such note');
});

test('the amount charged is the amount on the payment when the press holds it', async () => {
  const { method, fee, upgrade } = await upgraded();
  ok(await w.call(manager, 'POST', `/v1/upgrades/${upgrade.upgradeId}/fee-discount`, { discountCents: 10000, note: 'Spring open house' }));
  // A press with the total from before the promotion is refused before the card network.
  refused(await take(manager, fee, { paymentMethodId: method, expectedTotalCents: 35947 }), 409, 'total_changed');
  assert.equal(gateway.sent.length, 0);
  ok(await take(manager, fee, { paymentMethodId: method, expectedTotalCents: 25647 }));
  assert.deepEqual([gateway.sent.map(one => one.amount), (await dueRow(fee.dueId)).amount_cents, (await ledger()).map(row => row.amount_cents)], [['256.47'], 24900, [24900]]);
});

test('a year in full for a student already in ADP stops when a new price starts inside the year', async () => {
  const kid = await w.kid({ cents: 25900, dueOn: DUE, planName: 'Athlete Development Program', anchor: Number(DUE.slice(8, 10)) });
  const later = plus(70, DUE);
  await w.pool.query(`update imported_billing_schedules set rate_2027_cents = 27900, rate_effective_on = $2::date where id = $1`, [kid.schedule, later]);
  const path = `/v1/memberships/${kid.membership}/upgrade-year`;
  const seen = ok(await w.call(manager, 'POST', path, { preview: true }));
  const say = `A new price of $279.00 starts on ${words(later)}. A year in full cannot be worked out here. Ask an owner.`;
  assert.deepEqual([seen.year.offered, seen.year.whyNot, seen.message], [false, 'later_price', say]);
  refused(await w.call(manager, 'POST', path, { expectedLumpCents: 264180 }), 409, 'year_not_offered', say);
  assert.equal(Number((await w.one(`select count(*)::int as n from membership_upgrades`)).n), 0);
  // A price that has already begun by the first bill of the year is the price of the year.
  await w.pool.query(`update imported_billing_schedules set rate_effective_on = $2::date where id = $1`, [kid.schedule, plus(-1, DUE)]);
  const now = ok(await w.call(manager, 'POST', path, { preview: true }));
  assert.deepEqual([now.year.offered, now.year.eachCents], [true, 27900]);
});

test('a change to the promotion on a Tiger Leaders fee is offered as on an ADP fee, and staff keep the $100.00 limit', async () => {
  const tigers = await w.plan('waunakee', 'Tiger Leaders', 22900);
  const adpKid = await upgraded();
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  ok(await change(desk, kid, { toPlanId: tigers, upgrade: { agreed: true } }));
  const can = async (who: string, member: string) => ok(await w.call(who, 'GET', `/v1/upgrades?memberId=${member}`)).upgrades[0].fee.canChangeDiscount;
  assert.deepEqual([await can(desk, adpKid.kid.member), await can(manager, adpKid.kid.member), await can(owner, adpKid.kid.member)], [true, true, true]);
  assert.deepEqual([await can(desk, kid.member), await can(manager, kid.member), await can(owner, kid.member)], [true, true, true]);
  const upgrade = ok(await w.call(owner, 'GET', `/v1/upgrades?memberId=${kid.member}`)).upgrades[0];
  const path = `/v1/upgrades/${upgrade.upgradeId}/fee-discount`;
  for (const who of [desk, manager]) {
    refused(await w.call(who, 'POST', path, { discountCents: 10001, note: 'Spring' }), 409, 'discount_too_big', 'You can take up to $100.00 off the fee. Only an owner can take off more.');
  }
  assert.equal(ok(await w.call(desk, 'POST', path, { discountCents: 10000, note: 'Spring open house' })).upgrade.fee.dueCents, 24900);
  assert.equal(ok(await w.call(owner, 'POST', path, { discountCents: 15000, note: 'Founders' })).upgrade.fee.dueCents, 19900);
});

test('a year payment that waits for an old price bill says which day that bill is due', async () => {
  const { kid, year } = await upgraded({ upgrade: { payInFull: true }, effectiveOn: plus(1, DUE) });
  const view = ok(await w.call(manager, 'GET', `/v1/upgrades?memberId=${kid.member}`)).upgrades[0].dues.find((due: any) => due.kind === 'year');
  assert.deepEqual([view.dueId, view.why, view.nextBillOn], [year.dueId, 'year_too_early', DUE]);
});

// ---------------------------------------------------------------------------
// Money review of release 8
// ---------------------------------------------------------------------------

test('a year payment is not taken while the morning job is charging the first bill of that year', async () => {
  const { kid, method, year } = await upgraded({ cadence: 'every_4_weeks', upgrade: { payInFull: true } });
  const run = await w.one(`insert into recurring_billing_runs (run_date, mode, triggered_by) values ($1, 'live', 'cron') returning id`, [DUE]);
  // The morning job claimed the bill and has not saved an answer yet. The bill day has not moved.
  await w.pool.query(
    `insert into recurring_billing_items (run_id, schedule_id, bill_date, location_id, membership_id, amount_cents, fee_cents, total_cents, rate_source, status, live_claim, reason)
     values ($1, $2, $3, 'waunakee', $4, 25400, 762, 26162, 'amount_cents', 'planned', true, null)`, [run.id, kid.schedule, DUE, kid.membership]);
  for (const status of ['planned', 'unconfirmed']) {
    await w.pool.query(`update recurring_billing_items set status = $2 where schedule_id = $1`, [kid.schedule, status]);
    refused(await take(manager, year, { paymentMethodId: method, expectedTotalCents: 289090 }), 409, 'bill_in_progress',
      `The bill for ${words(DUE)} is being charged now, or its answer is not known yet. Check it on the Billing run page first. Nothing was charged.`);
  }
  assert.equal(gateway.sent.length, 0);
  assert.deepEqual([(await dueRow(year.dueId)).state, (await dueRow(year.dueId)).attempts], ['due', 0]);
  assert.deepEqual(await paidThrough(kid), { bill: null, billNext: DUE, membership: null, membershipNext: DUE });
  // A plan that was only looked at (no live claim) stops nothing.
  await w.pool.query(`update recurring_billing_items set status = 'planned', live_claim = false where schedule_id = $1`, [kid.schedule]);
  const paid = ok(await take(manager, year, { paymentMethodId: method, expectedTotalCents: 289090 }));
  assert.deepEqual([paid.charged, paid.due.state], [true, 'paid']);
  assert.deepEqual(gateway.sent.map(one => one.amount), ['2890.90']);
});
