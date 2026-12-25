/**
 * Credits on tuition, on a real database with a fake card network. Invented people only.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { handleBillingActions } from '../src/billing-actions.ts';
import { paidTwice } from '../src/billing-gymdesk-check.ts';
import { planBillingRun } from '../src/billing-plan.ts';
import { CHECKS } from '../src/billing-preflight.ts';
import { collectedRevenue } from '../src/collected-revenue.ts';
import { closeStaleClaims, runDailyRecurringBilling } from '../src/daily-recurring-billing.ts';
import { billingHistory, currentBalance } from '../src/member-billing.ts';
import { loadPaidPayment, saveMoneyBack, saveOutsideMoneyBack, splitRefund } from '../src/money-back.ts';
import { paymentsCsv } from '../src/payments-export.ts';
import { sweepUnrecordedPayments } from '../src/payments-ledger.ts';
import { withTx } from '../src/query.ts';
import { presetAccess } from '../src/staff-access.ts';
import { listTransactions } from '../src/transactions.ts';
import { handleTuitionCredits } from '../src/tuition-credit-routes.ts';
import { returnCredits } from '../src/tuition-credits.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_tuition_credits_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => {
  await w.reset();
  await w.pool.query('truncate scheduled_payment_overrides, tuition_credits, tuition_credit_events, ledger_entries, holds, membership_freezes cascade');
});

const person = (over: Record<string, unknown>) => ({ role: 'staff', email: 'lead@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: true, platformRole: 'school_lead', exp: 9e9, ...over }) as any;
const owner = person({ role: 'admin', email: 'owner@example.test', locationIds: [], platformRole: 'owner' });
const lead = person({});
const desk = person({ email: 'desk@example.test', canFinance: false, platformRole: 'front_desk', access: presetAccess('front_desk') });

const api = async (method: string, path: string, body: Record<string, unknown> = {}, actor: any = owner) => {
  const url = new URL('http://x' + path);
  return (await handleTuitionCredits({ method, parts: url.pathname.split('/').filter(Boolean), search: url.searchParams, actor, body, pool: w.pool as any, now: w.deps().now })).body as any;
};
const billing = async (path: string, body: Record<string, unknown>) => {
  const url = new URL('http://x' + path);
  return (await handleBillingActions({ method: 'POST', parts: url.pathname.split('/').filter(Boolean), search: url.searchParams, actor: owner, body, pool: w.pool as any, env: ENV as any, deps: w.deps() })).body as any;
};
const look = (kid: Kid, actor: any = owner) => api('GET', `/v1/tuition-credits?memberId=${kid.member}`, {}, actor);
const refuses = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (err: any) => err.code === code || assert.fail(`${err.code}: ${err.message}`));
/** Look at what it does, then add it, like the screen. */
async function credit(kid: Kid, cents: number, over: Record<string, unknown> = {}, actor: any = owner) {
  const body = { memberId: kid.member, appliesTo: 'student', locationId: 'waunakee', amountCents: cents, reason: 'Cleans the studio', ...over };
  const seen = await api('POST', '/v1/tuition-credits', body, actor);
  const done = await api('POST', '/v1/tuition-credits', { ...body, confirm: true, expectedCents: seen.lowered[0]?.totalCents, requestKey: randomUUID() }, actor);
  return { ...done, seen };
}
const forPayment = (kid: Kid, dueOn: string) => ({ appliesTo: 'payment', scheduleId: kid.schedule, dueOn });
const left = async () => (await w.one(`select coalesce(sum(remaining_cents), 0)::int as n from tuition_credits where not voided`)).n as number;
const cents = () => w.charges.map(charge => charge.cents);
const collected = async () => (await w.one(`select coalesce(sum(total_cents), 0)::int as n from manual_payments`)).n as number;
const price = async (kid: Kid) => (await w.one(`select amount_cents from imported_billing_schedules where id = $1`, [kid.schedule])).amount_cents;
/** What every lot has left must be what was added, less what bills used, plus what came back. */
async function balanced() {
  const off = await w.rows(`select c.id, c.remaining_cents, (select sum(case e.action when 'issued' then e.amount_cents when 'returned' then e.amount_cents when 'adjusted' then e.amount_cents when 'voided' then e.amount_cents else -e.amount_cents end)::int
      from tuition_credit_events e where e.credit_id = c.id) as sum from tuition_credits c`);
  for (const row of off) assert.equal(row.sum, row.remaining_cents, `credit ${row.id}`);
  const bills = await w.rows(`select i.credit_cents, coalesce((select sum(case e.action when 'applied' then e.amount_cents else -e.amount_cents end)::int from tuition_credit_events e
      where e.schedule_id = i.schedule_id and e.bill_date = i.bill_date), 0) as held from recurring_billing_items i where i.status not in ('charged')`);
  for (const row of bills) assert.equal(row.held, row.credit_cents);
}

test('the studio cleaner: $239 tuition, $79 in January, $239 every month after', async () => {
  const kid = await w.kid({ cents: 23900 });
  const { seen, payments, credits } = await credit(kid, 16000, forPayment(kid, '2027-01-01'));
  assert.deepEqual([seen.added, seen.lowered[0].priceCents, seen.lowered[0].addedCents, seen.lowered[0].totalCents, seen.lowered.length, seen.laterCents], [false, 23900, 16000, 7900, 1, 0]);
  assert.deepEqual(payments.slice(0, 3).map((row: any) => [row.dueOn, row.priceCents, row.creditCents, row.totalCents]),
    [['2027-01-01', 23900, 16000, 7900], ['2027-02-01', 23900, 0, 23900], ['2027-03-01', 23900, 0, 23900]]);
  assert.deepEqual([credits[0].owner, credits[0].status, credits[0].note], ['payment', 'unused', 'Cleans the studio']);
  // The dry run says the same and uses nothing.
  const dry = await w.run({ dryRun: true, triggeredBy: 'manual' });
  assert.deepEqual([dry.lines[0].totalCents, dry.lines[0].creditCents, await left()], [7900, 16000, 16000]);

  await w.through('2027-01-01', '2027-03-01');
  assert.deepEqual(cents(), [7900, 23900, 23900]);
  assert.deepEqual([await price(kid), await left(), await collected()], [23900, 0, 7900 + 23900 * 2]);
  const item = await w.item(kid, '2027-01-01');
  assert.deepEqual([item.amount_cents, item.credit_cents, item.total_cents, item.status], [7900, 16000, 7900, 'charged']);
  assert.match((await w.one(`select description from manual_payments order by paid_on limit 1`)).description, /after \$160\.00 credit/);

  // The family, the payment history, and the accountant's file agree.
  const history = (await billingHistory(w.pool as any, { actor: person({ role: 'guardian', familyIds: [kid.family] }) })).items;
  assert.deepEqual(history.filter(row => row.kind === 'credit').map(row => [row.amountCents, row.label]), [[16000, 'Credit used on the Jan 1 tuition payment']]);
  assert.ok(!JSON.stringify(history).includes('Cleans'), 'the staff note stays with staff');
  const page = await listTransactions(w.pool as any, owner, {} as any, { locations: ['waunakee'], from: '2020-01-01', memberId: kid.member, limit: 50 });
  assert.equal(page.totals.netCents, await collected());
  assert.deepEqual(page.transactions.filter(row => row.type === 'credit').map(row => [row.amountCents, row.creditCents, row.canRefund]), [[0, 16000, false]]);
  const csv = (await paymentsCsv(w.pool as any, { from: '2020-01-01', to: '2099-12-31', locations: ['waunakee'] })).split(/\r?\n/).filter(line => /credit,/i.test(line.split(',').slice(2, 3).join() + ','));
  assert.equal(csv.length, 1);
  assert.match(csv[0], /,0\.00,,?0?\.?0?0?.*160\.00$/);
  await balanced();
});

test('a credit kept on the account is used on the next payments until it is gone', async () => {
  const kid = await w.kid({ cents: 10000 });
  const { seen } = await credit(kid, 25000);
  assert.deepEqual(seen.lowered.map((row: any) => [row.dueOn, row.addedCents, row.totalCents]), [['2027-01-01', 10000, 0], ['2027-02-01', 10000, 0], ['2027-03-01', 5000, 5000]]);
  await w.through('2027-01-01', '2027-02-02');
  // Two whole payments covered: no card charge, the bills are closed, and the date moved on.
  assert.deepEqual([cents(), await w.nextBill(kid), await left(), await collected()], [[], '2027-03-01', 5000, 0]);
  const item = await w.item(kid, '2027-01-01');
  assert.deepEqual([item.status, item.amount_cents, item.credit_cents, item.reason], ['settled', 0, 10000, 'account_credit']);
  await w.through('2027-02-03', '2027-04-01');
  assert.deepEqual([cents(), await left()], [[5000, 10000], 0]);
  await balanced();
});

test('running twice, at the same time, or after a crash uses the credit once', async () => {
  const kid = await w.kid({ cents: 23900 });
  await credit(kid, 16000);
  const runs = await Promise.all([1, 2, 3].map(() => w.run()));
  assert.deepEqual([cents(), await left(), runs.reduce((sum, run) => sum + run.chargedCount, 0)], [[7900], 0, 1]);
  await w.run();
  assert.equal((await w.rows(`select 1 from tuition_credit_events where action = 'applied'`)).length, 1);
  await balanced();
});

test('two children at once cannot both spend the family credit', async () => {
  const one = await w.kid({ name: 'Ana', cents: 10000 });
  const two = await w.kid({ name: 'Ben', cents: 10000, family: one.family, card: false });
  const { choices } = await look(one);
  assert.deepEqual(choices.filter((row: any) => row.appliesTo === 'family').map((row: any) => row.names), [['Ana', 'Ben']]);
  await credit(one, 12000, { appliesTo: 'family' });
  const plan = await planBillingRun(w.pool as any, { on: '2027-01-01', locationIds: ['waunakee'] });
  assert.equal(plan.lines.reduce((sum, line) => sum + line.creditCents, 0), 12000);
  // Both charged by hand at the same moment, each from its own plan.
  const totals = plan.lines.map(line => [line.scheduleId, line.totalCents, line.action] as const);
  await Promise.all([w.run(), ...totals.filter(row => row[2] === 'charge').map(([id, expectedCents]) => billing(`/v1/admin/billing/schedules/${id}/decide`, { action: 'charge_now', confirm: true, expectedCents }).catch(() => null))]);
  await w.run();
  assert.deepEqual([cents().reduce((sum, n) => sum + n, 0), await left()], [8000, 0]);
  assert.ok(await w.item(two, '2027-01-01'));
  await balanced();
});

test("one child's credit never lowers a brother's or sister's payment", async () => {
  const one = await w.kid({ name: 'Ana', cents: 10000 });
  const two = await w.kid({ name: 'Ben', cents: 20000, family: one.family, card: false });
  await credit(one, 25000);
  await w.run();
  assert.deepEqual([cents(), (await w.item(two, '2027-01-01')).credit_cents, await left()], [[20000], 0, 15000]);
  assert.equal((await look(two)).credits.length, 0);
});

test('a declined payment keeps its credit for the next tries, and the credit is not used twice', async () => {
  const kid = await w.kid({ cents: 23900 });
  await credit(kid, 16000, forPayment(kid, '2027-01-01'));
  w.answers.set(kid.profile, ['decline', 'approve']);
  await w.run();
  assert.deepEqual([(await w.item(kid, '2027-01-01')).status, await left()], ['declined', 0]);
  await w.through('2027-01-02', '2027-02-01');
  assert.deepEqual(cents(), [7900, 7900, 23900]);
  assert.equal(await collected(), 7900 + 23900);
  await balanced();
});

test('a credit added after a decline lowers the bill that is still owed', async () => {
  const kid = await w.kid({ cents: 23900 });
  w.answers.set(kid.profile, ['decline']);
  await w.run();
  await w.at('2027-01-02');
  const { seen } = await credit(kid, 16000, forPayment(kid, '2027-01-01'));
  assert.deepEqual([seen.lowered[0].waiting, seen.lowered[0].totalCents], [true, 7900]);
  // The message that asks the family to fix the card names what is owed now.
  assert.equal((await w.one(`select amount_cents from declined_card_rescues`)).amount_cents, 7900);
  await w.through('2027-01-02', '2027-01-04');
  assert.deepEqual(cents(), [23900, 7900]);
  await balanced();
});

test('a credit for all of a declined bill closes it without another charge', async () => {
  const kid = await w.kid({ cents: 10000 });
  w.answers.set(kid.profile, ['decline']);
  await w.run();
  await w.at('2027-01-02');
  await credit(kid, 10000, forPayment(kid, '2027-01-01'));
  await w.run();
  assert.deepEqual([cents(), (await w.item(kid, '2027-01-01')).status, await w.ledger(kid, '2027-01-01'), await left()], [[10000], 'settled', 'settled', 0]);
  assert.equal((await currentBalance(w.pool as any, { actor: person({ role: 'guardian', familyIds: [kid.family] }) })).pastDueCents, 0);
  await balanced();
});

test('no clear answer: the credit stays with the bill until somebody looks', async () => {
  const kid = await w.kid({ cents: 23900 });
  await credit(kid, 16000);
  w.answers.set(kid.profile, ['drop']);
  await w.run();
  const item = await w.item(kid, '2027-01-01');
  assert.deepEqual([item.status, await left()], ['unconfirmed', 0]);
  await billing(`/v1/admin/billing/items/${item.id}/resolve`, { action: 'went_through', transactionId: '60012345678' });
  assert.deepEqual([(await w.item(kid, '2027-01-01')).status, await collected()], ['charged', 7900]);
  assert.match((await w.one(`select description from manual_payments`)).description, /\$160\.00 credit/);
});

test('a charge the ledger missed is saved at what was collected', async () => {
  const kid = await w.kid({ cents: 23900 });
  await credit(kid, 16000);
  await w.run();
  await w.pool.query('delete from manual_payments');
  await w.pool.query(`update recurring_billing_items set updated_at = now() - interval '1 hour'`);
  assert.equal((await sweepUnrecordedPayments(w.pool as any)).recorded, 1);
  const saved = await w.one(`select amount_cents, description from manual_payments`);
  assert.deepEqual([saved.amount_cents, /\$160\.00 credit/.test(saved.description)], [7900, true]);
  assert.equal(await closeStaleClaims(w.pool as any, w.deps().now!), 0);
});

const paidFor = async () => (await loadPaidPayment(w.pool as any, { paymentRef: (await w.one(`select payment_ref::text as ref from manual_payments where entry_type = 'payment' order by recorded_at desc limit 1`)).ref }))!;
const refund = async (amount: number, key: string, type: 'refund' | 'void' = 'refund') => {
  const paid = await paidFor();
  return withTx(w.pool as any, client => saveMoneyBack(client, {
    claimKey: key, type, paid, lines: splitRefund(paid.lines, [], amount), on: '2027-01-02', transactionId: '70000000001', invoiceNumber: null, reason: 'Test', actorEmail: 'owner@example.test',
  }));
};

test('a full refund or a void gives the credit back once; part of a refund does not', async () => {
  const kid = await w.kid({ cents: 23900 });
  await credit(kid, 16000);
  await w.run();
  await refund(3000, 'part');
  assert.equal(await left(), 0);
  await refund(4900, 'rest');
  await refund(4900, 'rest');
  assert.equal(await left(), 16000);
  assert.equal(await collected(), 0);
  const { credits } = await look(kid);
  assert.deepEqual(credits[0].events.map((row: any) => row.action), ['issued', 'applied', 'returned']);
  // It is on the account again and lowers the next payment.
  await w.through('2027-01-02', '2027-02-01');
  assert.deepEqual([cents(), await left()], [[7900, 7900], 0]);

  const other = await w.kid({ cents: 10000, dueOn: '2027-02-02' });
  await w.at('2027-02-02');
  await credit(other, 4000);
  await w.run();
  await refund(6000, 'void-1', 'void');
  assert.equal(await left(), 4000);
  await balanced();
});

test('a returned bank draft is still owed, so the credit stays on it', async () => {
  const kid = await w.kid({ cents: 23900, bank: true });
  await credit(kid, 16000);
  await w.run();
  const paid = await paidFor();
  await withTx(w.pool as any, client => saveOutsideMoneyBack(client, paid, { claimKey: 'return-1', type: 'return', transactionId: '70000000002', on: '2027-01-05', reason: 'R01' }));
  const item = await w.item(kid, '2027-01-01');
  assert.deepEqual([item.status, item.amount_cents, item.credit_cents, await left()], ['declined', 7900, 16000, 0]);
  // Not owed after all: the credit is free again, once.
  await billing(`/v1/admin/billing/items/${item.id}/resolve`, { action: 'waive', note: 'Moved away' });
  assert.deepEqual([await left(), (await w.item(kid, '2027-01-01')).credit_cents], [16000, 0]);
  await withTx(w.pool as any, client => returnCredits(client, { scheduleId: kid.schedule, dueOn: '2027-01-01', locationId: 'waunakee' }, { by: 'x', note: 'again' }));
  assert.equal(await left(), 16000);
  await balanced();
});

test('cash or a check for what is left pays the bill; the whole price leaves the credit alone', async () => {
  const kid = await w.kid({ cents: 23900, cash: true });
  await credit(kid, 16000);
  await w.run();
  assert.deepEqual([(await w.item(kid, '2027-01-01')) ?? null, await left()], [null, 16000]);
  await w.deskPaid(kid.family, '2027-01-02', 7900);
  await w.at('2027-01-02').run();
  assert.deepEqual([(await w.item(kid, '2027-01-01')).status, await left(), await w.nextBill(kid)], ['settled', 0, '2027-02-01']);
  assert.equal((await w.item(kid, '2027-01-01')).credit_cents, 16000);

  const other = await w.kid({ cents: 23900, cash: true });
  await credit(other, 16000);
  await w.deskPaid(other.family, '2027-01-02', 23900);
  await w.run();
  const item = await w.item(other, '2027-01-01');
  assert.deepEqual([item.status, item.credit_cents, item.amount_cents, await left()], ['settled', 0, 23900, 16000]);
  assert.equal(item.settled_with[0].cents, 23900);
  await balanced();
});

test('staff take a payment by card at the register for what is left, then refund it', async () => {
  const kid = await w.kid({ cents: 23900 });
  await credit(kid, 16000);
  const paid = await w.deskPaid(kid.family, '2027-01-01', 7900, { method: 'card', transactionId: '61000000001', source: 'pos' });
  assert.ok(paid);
  await w.run();
  assert.deepEqual([cents(), (await w.item(kid, '2027-01-01')).status, await left()], [[], 'settled', 0]);
  await refund(7900, 'register');
  assert.equal(await left(), 16000);
});

test('a register payment for a credited bill comes back from the bank: what was paid is owed, and the credit stays', async () => {
  const kid = await w.kid({ cents: 23900 });
  await credit(kid, 16000);
  await w.deskPaid(kid.family, '2027-01-01', 7900, { method: 'card', transactionId: '61000000002', source: 'pos' });
  await w.run();
  assert.equal((await w.item(kid, '2027-01-01')).status, 'settled');
  const paid = await paidFor();
  await withTx(w.pool as any, client => saveOutsideMoneyBack(client, paid, { claimKey: 'desk-return', type: 'return', transactionId: '70000000009', on: '2027-01-05', reason: 'R01' }));
  const item = await w.item(kid, '2027-01-01');
  assert.deepEqual([item.status, item.amount_cents, item.credit_cents, await left()], ['declined', 7900, 16000, 0]);
  await billing(`/v1/admin/billing/items/${item.id}/resolve`, { action: 'waive', note: 'Free month' });
  assert.equal(await left(), 16000);
  await balanced();
});

test('GymDesk took the whole price: the credit is kept', async () => {
  const kid = await w.kid({ cents: 23900 });
  await credit(kid, 16000);
  await w.gymdeskPaid(kid, '2027-01-01', 23900);
  await w.run();
  assert.deepEqual([cents(), (await w.item(kid, '2027-01-01')).credit_cents, await left()], [[], 0, 16000]);
});

test('GymDesk collects a month a credit already covered: it is on the paid twice list, and the next bill waits', async () => {
  const kid = await w.kid({ cents: 23900 });
  await credit(kid, 23900);
  await w.run();
  assert.deepEqual([cents(), (await w.item(kid, '2027-01-01')).status, await left()], [[], 'settled', 0]);
  const twice = () => paidTwice(w.pool as any, { locationIds: ['waunakee'], on: w.today() });
  assert.deepEqual(await twice(), []);
  // Cash typed into GymDesk counts too: no payment was taken here that it could be a copy of.
  await w.gymdeskPaid(kid, '2027-01-02', 23900);
  await w.pool.query(`update imported_payments set method_label = 'Cash'`);
  assert.deepEqual((await twice()).map(row => [row.dueOn, row.chargedCents, row.creditCents, row.paidAtDesk, row.gymdeskCents]), [['2027-01-01', 0, 23900, false, 23900]]);
  const check = CHECKS.find(row => row.id === 'gymdesk_also_paid')!;
  const [found] = (await w.pool.query(check.sql, [['waunakee'], '2027-01-05'])).rows;
  assert.match(found.detail, /^A credit of \$239\.00 covered 2027-01-01, and GymDesk took \$239\.00 on 2027-01-02\. .*give the payment or the credit back\.$/);
  await w.at('2027-02-01').run();
  assert.deepEqual(cents(), [], 'February waits for a person');
  const plan = await planBillingRun(w.pool as any, { on: '2027-02-01', locationIds: ['waunakee'] });
  assert.equal(plan.lines.find(line => line.dueOn === '2027-02-01')!.reason, 'gymdesk_also_paid');
});

test('GymDesk collected a discounted month: the credit pays only the rest, and every page shows what the family paid', async () => {
  const kid = await w.kid({ cents: 23900 });
  await credit(kid, 16000);
  // The list price is $239. The family paid $79 and a $3 card fee.
  await w.gymdeskPaid(kid, '2027-01-01', 23900, { total: 8200, fee: 300 });
  await w.run();
  const item = await w.item(kid, '2027-01-01');
  assert.deepEqual([cents(), item.status, item.amount_cents, item.credit_cents, item.settled_with[0].cents, await left()], [[], 'settled', 7900, 16000, 7900, 0]);
  const revenue = await collectedRevenue(w.pool as any, null, '2027-01-01', '2027-02-01');
  assert.equal(revenue.reduce((sum, row) => sum + row.cents, 0), 7900);
  const rows = (await paymentsCsv(w.pool as any, { from: '2020-01-01', to: '2099-12-31', locations: ['waunakee'] })).trim().split(/\r?\n/).slice(1);
  assert.match(rows.find(row => row.includes('GymDesk') && row.startsWith('2027-01-01'))!, /,79\.00,.*,3\.00,82\.00,/);
  assert.match(rows.find(row => /,credit,/i.test(row))!, /,0\.00,.*160\.00$/);
  assert.deepEqual(await paidTwice(w.pool as any, { locationIds: ['waunakee'], on: '2027-01-10' }), []);
});

test('a disputed payment does not use up a credit by itself, but a credit chosen for it closes it', async () => {
  const kid = await w.kid({ cents: 23900 });
  await w.run();
  const paid = await paidFor();
  await withTx(w.pool as any, client => saveOutsideMoneyBack(client, paid, { claimKey: 'dispute-1', type: 'chargeback', transactionId: '70000000011', on: '2027-01-05', reason: 'Dispute' }));
  await credit(kid, 23900);
  await w.at('2027-01-06').run();
  const open = await w.item(kid, '2027-01-01');
  assert.deepEqual([open.status, open.reason, open.credit_cents, await left()], ['declined', 'payment_disputed', 0, 23900], 'the bank may still side with the studio');
  await w.pool.query(`update tuition_credits set schedule_id = $1, due_on = '2027-01-01'`, [kid.schedule]);
  await w.at('2027-01-07').run();
  assert.deepEqual([(await w.item(kid, '2027-01-01')).status, await left(), cents()], ['settled', 0, [23900]]);
  await balanced();
});

test('works with a one-time price, a skipped payment, a moved payment, and a hold', async () => {
  const override = (kid: Kid, due: string, over: { cents?: number; to?: string; skip?: boolean }) => w.pool.query(
    `insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_amount_cents, new_due_on, skip, created_by) values ($1, $2::date, 23900, $3, $4::date, $5, 'lead@example.test')`,
    [kid.membership, due, over.cents ?? null, over.to ?? null, over.skip === true]);
  const once = await w.kid({ cents: 23900 });
  await override(once, '2027-01-01', { cents: 10000 });
  await refuses(credit(once, 16000, forPayment(once, '2027-01-01')), 'too_much');
  const { seen } = await credit(once, 4000, forPayment(once, '2027-01-01'));
  assert.deepEqual([seen.lowered[0].priceCents, seen.lowered[0].oncePriceCents, seen.lowered[0].totalCents], [23900, 10000, 6000]);

  const skipped = await w.kid({ cents: 20000 });
  await credit(skipped, 5000, forPayment(skipped, '2027-01-01'));
  await override(skipped, '2027-01-01', { skip: true });

  const moved = await w.kid({ cents: 30000 });
  await credit(moved, 7000, forPayment(moved, '2027-01-01'));
  await override(moved, '2027-01-01', { to: '2027-01-08' });

  const held = await w.kid({ cents: 40000 });
  await credit(held, 9000, forPayment(held, '2027-01-01'));
  await w.pool.query(`insert into holds (membership_id, start_on, end_on, reason, status) values ($1, '2026-12-20', '2027-01-20', 'travel', 'active')`, [held.membership]);

  await w.through('2027-01-01', '2027-02-01');
  const by = (kid: Kid) => w.charges.filter(charge => charge.profile === kid.profile).map(charge => [charge.at, charge.cents]);
  assert.deepEqual(by(once), [['2027-01-01', 6000], ['2027-02-01', 23900]]);
  assert.deepEqual(by(skipped), [['2027-02-01', 15000]]);
  assert.deepEqual(by(moved), [['2027-01-08', 23000], ['2027-02-01', 30000]]);
  assert.deepEqual(by(held), [['2027-02-01', 31000]]);
  assert.equal(await left(), 0);
  await balanced();
});

test('staff move the billing day earlier: a credit chosen for that payment goes along', async () => {
  const kid = await w.kid({ cents: 20000, dueOn: '2027-01-28' });
  await credit(kid, 5000, forPayment(kid, '2027-01-28'));
  await billing(`/v1/admin/billing/schedules/${kid.schedule}/decide`, { action: 'move_to', on: '2027-01-04' });
  await w.through('2027-01-01', '2027-02-04');
  assert.deepEqual(cents(), [15000, 20000]);
});

test('a credit chosen for March is not used in January or February', async () => {
  const kid = await w.kid({ cents: 10000 });
  await credit(kid, 3000, forPayment(kid, '2027-03-01'));
  await w.through('2027-01-01', '2027-03-01');
  assert.deepEqual(cents(), [10000, 10000, 7000]);
});

test('the card fee is worked out on what is charged', async () => {
  await w.pool.query(`update merchant_accounts set pass_through = true`);
  const kid = await w.kid({ cents: 23900 });
  const { seen } = await credit(kid, 16000);
  assert.deepEqual([seen.lowered[0].feeCents, seen.lowered[0].totalCents], [237, 8137]);
  const all = await w.kid({ cents: 5000 });
  await credit(all, 5000);
  await w.run();
  assert.deepEqual([cents(), (await w.item(all, '2027-01-01')).total_cents], [[8137], 0]);
});

test('a credit canceled or added between the plan and the charge is planned again, never guessed', async () => {
  const kid = await w.kid({ cents: 23900 });
  const { creditId } = await credit(kid, 16000);
  // Canceled while the card is about to be charged.
  const real = w.pool.query.bind(w.pool);
  let done = false;
  const racing = new Proxy(w.pool, { get(target, key) {
    if (key === 'connect') return async () => {
      if (!done) { done = true; await api('POST', `/v1/tuition-credits/${creditId}/cancel`, { reason: 'Mistake' }); }
      return target.connect();
    };
    const value = (target as any)[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const first = await runDailyRecurringBilling(racing as any, ENV as any, { triggeredBy: 'cron' }, w.deps());
  assert.deepEqual([first.lines[0].status, first.lines[0].reason, cents()], ['leftover', 'credit_changed', []]);
  await w.at('2027-01-02').run();
  assert.deepEqual(cents(), [23900]);

  const other = await w.kid({ cents: 10000, dueOn: '2027-01-02' });
  done = false;
  const adding = new Proxy(w.pool, { get(target, key) {
    if (key === 'connect') return async () => {
      if (!done) { done = true; await real(`insert into tuition_credits (family_id, member_id, location_id, amount_cents, remaining_cents, reason) values ($1, $2, 'waunakee', 100, 100, 'manual_staff')`, [other.family, other.member]); }
      return target.connect();
    };
    const value = (target as any)[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const second = await runDailyRecurringBilling(adding as any, ENV as any, { triggeredBy: 'cron' }, w.deps());
  assert.equal(second.lines.find(line => line.scheduleId === other.schedule)!.reason, 'credit_changed');
  await w.at('2027-01-03').run();
  assert.deepEqual(cents(), [23900, 9900]);
});

test('pressing the button twice adds one credit, and an old screen is refused', async () => {
  const kid = await w.kid({ cents: 23900 });
  const body = { memberId: kid.member, appliesTo: 'student', locationId: 'waunakee', amountCents: 16000, reason: 'Cleans the studio', confirm: true, expectedCents: 7900, requestKey: randomUUID() };
  const both = await Promise.all([1, 2].map(() => api('POST', '/v1/tuition-credits', body)));
  assert.equal(both[0].creditId, both[1].creditId);
  assert.equal(await left(), 16000);
  await refuses(api('POST', '/v1/tuition-credits', { ...body, requestKey: randomUUID() }), 'changed');
  await refuses(api('POST', '/v1/tuition-credits', { ...body, requestKey: '' }), 'confirm_required');
  await refuses(api('POST', '/v1/tuition-credits', { ...body, reason: ' ' }), 'note_required');
  await refuses(api('POST', '/v1/tuition-credits', { ...body, reason: 'card ' + ['4111', '1111', '1111', '1111'].join(' ') }), 'card_not_allowed');
  for (const amountCents of [0, -5, 1.5, 600000]) await refuses(api('POST', '/v1/tuition-credits', { ...body, amountCents }), 'bad_amount');
  assert.equal(await left(), 16000);
});

test('an unused credit can be canceled with a reason; a used one cannot; both are in the audit log', async () => {
  const kid = await w.kid({ cents: 10000 });
  const { creditId } = await credit(kid, 15000);
  await w.run();
  await refuses(api('POST', `/v1/tuition-credits/${creditId}/cancel`, {}), 'note_required');
  const done = await api('POST', `/v1/tuition-credits/${creditId}/cancel`, { reason: 'Stopped cleaning' });
  assert.equal(done.canceledCents, 5000);
  await refuses(api('POST', `/v1/tuition-credits/${creditId}/cancel`, { reason: 'again' }), 'already_canceled');
  await w.at('2027-02-01').run();
  assert.deepEqual(cents(), [10000]);
  const { credits } = await look(kid);
  assert.deepEqual([credits[0].status, credits[0].events.map((row: any) => [row.action, row.cents, row.by])],
    ['canceled', [['issued', 15000, 'owner@example.test'], ['applied', 10000, 'billing run'], ['voided', 5000, 'owner@example.test']]]);
  const log = (await w.rows(`select action from audit_log where entity_type = 'tuition_credit' order by id`)).map(row => row.action).sort();
  assert.deepEqual(log, ['tuition_credit_canceled', 'tuition_credit_issued', 'tuition_credit_used']);
  const used = await w.kid({ cents: 10000, dueOn: '2027-02-01' });
  const again = await credit(used, 10000);
  await w.run();
  await refuses(api('POST', `/v1/tuition-credits/${again.creditId}/cancel`, { reason: 'late' }), 'already_used');
  await balanced();
});

test('every school works, and a login only reaches its own', async () => {
  await w.pool.query(`update merchant_accounts set tuition_billing_on = true, billing_start_on = '2027-01-01'`);
  for (const location of ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV']) {
    const kid = await w.kid({ location, cents: 23900 });
    const done = await credit(kid, 16000, { locationId: location, ...forPayment(kid, '2027-01-01') });
    assert.equal(done.payments[0].totalCents, 7900, location);
  }
  const here = await w.kid({ cents: 10000 });
  const there = await w.kid({ location: 'eastmad', cents: 10000 });
  for (const actor of [lead, desk]) {
    assert.equal((await credit(here, 100, {}, actor)).added, true);
    await refuses(look(there, actor), 'not_found');
    await refuses(credit(there, 100, { locationId: 'eastmad' }, actor), 'not_found');
  }
  const { creditId } = await credit(there, 100, { locationId: 'eastmad' });
  await refuses(api('POST', `/v1/tuition-credits/${creditId}/cancel`, { reason: 'x' }, lead), 'not_found');
  await refuses(look(here, person({ platformRole: 'coach' })), 'forbidden');
  await refuses(look(here, person({ role: 'guardian', platformRole: 'family', familyIds: [here.family] })), 'forbidden');
});

test("a family credit from one school never lowers another school's payment", async () => {
  const one = await w.kid({ name: 'Ana', cents: 10000 });
  await w.kid({ name: 'Ben', cents: 10000, family: one.family, card: false });
  const far = await w.kid({ name: 'Cy', cents: 10000, family: one.family, location: 'eastmad' });
  await credit(one, 50000, { appliesTo: 'family' });
  await w.run();
  assert.deepEqual([w.charges.map(charge => [charge.merchant, charge.cents]), await left()], [[['eastmad', 10000]], 30000]);
  assert.equal((await w.item(far, '2027-01-01')).credit_cents, 0);
});

test('a student with nothing billed yet can hold a credit, and it waits', async () => {
  const kid = await w.kid({ schedule: false });
  const { seen, credits } = await credit(kid, 5000);
  assert.deepEqual([seen.lowered, seen.laterCents, credits[0].status], [[], 5000, 'unused']);
});

test('a payment GymDesk still collects cannot take a credit here', async () => {
  await w.startOn('waunakee', '2027-02-01');
  const kid = await w.kid({ cents: 10000 });
  await refuses(credit(kid, 5000, forPayment(kid, '2027-01-01')), 'gymdesk_collects');
  const seen = await look(kid);
  assert.deepEqual([seen.gymdeskCollects, seen.payments[0].dueOn], [['waunakee'], '2027-02-01']);
  await credit(kid, 5000);
  await w.through('2027-02-01', '2027-02-01');
  assert.deepEqual([cents(), await left()], [[5000], 0]);
});

test('with no start date, or billing off at the school, no payment here can take a credit, and it waits', async () => {
  const kid = await w.kid({ cents: 9450, dueOn: '2027-01-12' });
  for (const off of ['billing_start_on = null', `billing_start_on = '2027-01-01', tuition_billing_on = false`]) {
    await w.pool.query(`update merchant_accounts set ${off} where location_id = 'waunakee'`);
    await refuses(credit(kid, 5000, forPayment(kid, '2027-01-12')), 'gymdesk_collects');
    const seen = await look(kid);
    assert.deepEqual([seen.gymdeskCollects, seen.payments[0].chargedHere, seen.choices.map((row: any) => row.appliesTo)], [['waunakee'], false, ['student']], off);
  }
  const { seen } = await credit(kid, 15000);
  assert.deepEqual([seen.lowered, seen.laterCents], [[], 15000]);
  await w.pool.query(`update merchant_accounts set tuition_billing_on = true where location_id = 'waunakee'`);
  assert.deepEqual([(await look(kid)).payments[0].chargedHere, (await look(kid)).payments[0].totalCents], [true, 0]);
});

test('a payment that is over the daily limit, late, or waiting for a person keeps the credit safe', async () => {
  const kid = await w.kid({ cents: 23900, dueOn: '2027-01-01' });
  await credit(kid, 16000);
  await w.at('2027-01-10').run();
  const item = await w.item(kid, '2027-01-01');
  assert.deepEqual([item.status, item.needs_staff, item.amount_cents, item.credit_cents, cents()], ['skipped', true, 7900, 16000, []]);
  await billing(`/v1/admin/billing/items/${item.id}/retry`, { confirm: true, expectedCents: 7900 });
  assert.deepEqual([cents(), await left()], [[7900], 0]);
  await balanced();
});

test('staff say a bill was paid or is not owed before the run got to it', async () => {
  const waived = await w.kid({ cents: 23900 });
  await credit(waived, 16000);
  await billing(`/v1/admin/billing/schedules/${waived.schedule}/decide`, { action: 'waive', note: 'Free month' });
  assert.deepEqual([await left(), (await w.item(waived, '2027-01-01')).credit_cents], [16000, 0]);
  const paid = await w.kid({ cents: 23900 });
  await credit(paid, 10000);
  await billing(`/v1/admin/billing/schedules/${paid.schedule}/decide`, { action: 'paid', note: 'Paid by Venmo', payment: null });
  assert.deepEqual([await left(), (await w.item(paid, '2027-01-01')).amount_cents], [16000, 13900]);
  await balanced();
});

test('a price change keeps the credit, and the credit keeps the price', async () => {
  const kid = await w.kid({ cents: 23900 });
  await credit(kid, 16000);
  await billing(`/v1/admin/billing/schedules/${kid.schedule}/price`, { amountCents: 25000, expectedCents: 23900, reason: 'New rate', confirm: true });
  await w.run();
  assert.deepEqual([cents(), await price(kid)], [[9000], 25000]);
});
