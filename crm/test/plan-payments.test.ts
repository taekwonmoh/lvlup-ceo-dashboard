/** Payment plans: nothing collects one by itself, and each payment is taken once. */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { chicagoToday } from '../src/dates.ts';
import { call, clearMoney, closeDesk, coach, desk, ENV, FAMILY, gateway, manager, MEMBER, openDesk, owner, pool, saveCard } from './money-desk.ts';

before(() => openDesk('crm_plan_payments_test'));
after(closeDesk);
beforeEach(async () => { await clearMoney(); await pool.query('delete from installment_plans'); });

const env = { ...ENV, INSTALLMENTS_ENABLED: '1' };
const plans = async () => (await call(owner, 'GET', `/v1/installment-plans?memberId=${MEMBER}`, undefined, { env })).body.plans;
const makePlan = async () => {
  const made = await call(owner, 'POST', '/v1/installment-plans', { memberId: MEMBER, totalCents: 30000, count: 3, cadence: 'monthly' }, { env });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return (await plans())[0].payments;
};
const take = (who: string, id: string, card: string, more: object = {}) =>
  call(who, 'POST', `/v1/installment-plans/payments/${id}/take`, { paymentMethodId: card, category: 'events', ...more }, { env });

test('a plan payment is priced, charged once, saved in the ledger, and marked paid', async () => {
  const card = await saveCard(FAMILY, 'waunakee', '1');
  const [first, second] = await makePlan();
  assert.equal(first.dueDate, chicagoToday());
  const quote = await take(owner, first.id, card, { quote: true });
  assert.deepEqual([quote.status, quote.body.charged, gateway.moneySent().length], [200, false, 0]);
  const expectedTotalCents = quote.body.priced.totalCents;
  assert.equal((await take(owner, first.id, card, { expectedTotalCents: 1 })).status, 409);
  const [a, b] = await Promise.all([1, 2].map(() => take(owner, first.id, card, { expectedTotalCents })));
  assert.ok(a.body.charged || b.body.charged);
  assert.equal(gateway.moneySent().length, 1);
  assert.equal((await take(owner, first.id, card, { expectedTotalCents })).body.error.code, 'already_closed');
  const [paid] = (await pool.query(`select source, kind, description, amount_cents, member_id from manual_payments`)).rows;
  assert.deepEqual(paid, { source: 'plan', kind: 'events', description: 'Plan payment 1 of 3', amount_cents: 10000, member_id: MEMBER });
  const after = (await plans())[0].payments;
  assert.deepEqual(after.map((row: any) => [row.status, row.paidOn]), [['paid', chicagoToday()], ['scheduled', null], ['scheduled', null]]);
  assert.equal(after[1].id, second.id);
});

test('a decline can be tried again, and an unclear answer is not sent again', async () => {
  const card = await saveCard(FAMILY, 'waunakee', '1');
  const [first] = await makePlan();
  const expectedTotalCents = (await take(owner, first.id, card, { quote: true })).body.priced.totalCents;
  gateway.answer = 'decline';
  assert.equal((await take(owner, first.id, card, { expectedTotalCents })).status, 402);
  gateway.answer = 'drop';
  assert.equal((await take(owner, first.id, card, { expectedTotalCents })).status, 502);
  gateway.answer = 'approve';
  assert.equal((await take(owner, first.id, card, { expectedTotalCents })).body.error.code, 'charge_unconfirmed');
  assert.equal(gateway.moneySent().length, 2);
  assert.equal((await call(owner, 'POST', `/v1/installment-plans/payments/${first.id}/close`, { outcome: 'paid' }, { env })).status, 409);
  assert.equal((await plans())[0].payments[0].status, 'scheduled');
  // Staff find it in Authorize.net. The plan then shows it paid.
  await pool.query(`update billing_gateway_claims set updated_at = now() - interval '10 minutes'`);
  const key = (await pool.query(`select idempotency_key from billing_gateway_claims where staff_reason = 'unconfirmed'`)).rows[0].idempotency_key;
  assert.equal((await call(owner, 'POST', '/v1/billing/charges-to-check/' + encodeURIComponent(key), { outcome: 'charged', transactionId: '40055500001' })).status, 200);
  assert.equal((await plans())[0].payments[0].status, 'paid');
});

test('the next plan payment waits while an earlier one for the same card and total has no answer', async () => {
  const card = await saveCard(FAMILY, 'waunakee', '1');
  const [first, second] = await makePlan();
  const expectedTotalCents = (await take(owner, first.id, card, { quote: true })).body.priced.totalCents;
  gateway.answer = 'drop';
  assert.equal((await take(owner, first.id, card, { expectedTotalCents })).status, 502);
  gateway.answer = 'approve';
  const asked = await take(owner, second.id, card, { expectedTotalCents });
  assert.deepEqual([asked.status, asked.body.error.code, gateway.moneySent().length], [409, 'earlier_charge_unclear', 1]);
  const again = await take(owner, second.id, card, { expectedTotalCents, checkedInvoice: asked.body.earlierInvoice });
  assert.deepEqual([again.body.charged, gateway.moneySent().length], [true, 2]);
});

test('due payments are listed, and one paid another way is closed without money moving', async () => {
  const [first] = await makePlan();
  await pool.query(`update installment_payments set due_date = due_date - 3 where id = $1`, [first.id]);
  const due = await call(desk, 'GET', '/v1/installment-plans/due', undefined, { env });
  assert.deepEqual(due.body.payments.map((row: any) => [row.memberName, row.amountCents, row.late, row.seq, row.payments]), [['Riley Sample', 10000, true, 1, 3]]);
  const path = `/v1/installment-plans/payments/${first.id}/close`;
  assert.equal((await call(coach, 'POST', path, { outcome: 'paid' }, { env })).status, 403);
  assert.equal((await call(manager, 'POST', path, { outcome: 'x' }, { env })).status, 400);
  assert.equal((await call(manager, 'POST', path, { outcome: 'paid' }, { env })).body.error.code, 'owner_only_cash');
  assert.equal((await call(owner, 'POST', path, { outcome: 'paid' }, { env })).status, 200);
  assert.deepEqual((await call(owner, 'GET', '/v1/installment-plans/due', undefined, { env })).body.payments, []);
  assert.equal((await pool.query('select count(*)::int as n from manual_payments')).rows[0].n + gateway.moneySent().length, 0);
  assert.equal((await pool.query(`select actor_email from audit_log where action = 'plan_payment_closed'`)).rows[0].actor_email, 'owner@example.test');
});

test('only an owner or a lead can say a payment is not owed, and a close can be undone until a payment is taken', async () => {
  const card = await saveCard(FAMILY, 'waunakee', '1');
  const [first, second] = await makePlan();
  const act = (who: string, id: string, what: string, body: object = {}) => call(who, 'POST', `/v1/installment-plans/payments/${id}/${what}`, body, { env });
  const status = async (id: string) => (await pool.query('select status from installment_payments where id = $1', [id])).rows[0].status;
  assert.equal((await act(desk, first.id, 'close', { outcome: 'not_owed' })).status, 403);
  assert.equal(await status(first.id), 'scheduled');
  assert.equal((await act(owner, first.id, 'reopen')).body.error.code, 'already_open');
  assert.equal((await act(manager, first.id, 'close', { outcome: 'not_owed' })).status, 200);
  assert.equal((await plans())[0].payments[0].closedByHand, true);
  assert.equal((await act(desk, first.id, 'reopen')).status, 403);
  assert.equal((await act(manager, first.id, 'reopen')).status, 200);
  assert.equal(await status(first.id), 'scheduled');
  // Marked paid by hand means cash or a check, so only an owner does it, or undoes it.
  for (const who of [desk, manager]) assert.equal((await act(who, first.id, 'close', { outcome: 'paid' })).status, 403);
  assert.equal((await act(owner, first.id, 'close', { outcome: 'paid' })).status, 200);
  for (const who of [desk, manager]) assert.equal((await act(who, first.id, 'reopen')).status, 403);
  assert.equal((await act(owner, first.id, 'reopen')).status, 200);
  assert.deepEqual((await plans())[0].payments.map((row: any) => [row.status, row.paidOn, row.closedByHand])[0], ['scheduled', null, false]);
  const log = (await pool.query(`select actor_email, detail from audit_log where action = 'plan_payment_reopened' order by at`)).rows;
  assert.deepEqual(log.map(row => [row.actor_email, row.detail.was, row.detail.amountCents]), [['manager@example.test', 'skipped', 10000], ['owner@example.test', 'paid', 10000]]);
  // One that was charged stays paid.
  const expectedTotalCents = (await take(owner, second.id, card, { quote: true })).body.priced.totalCents;
  assert.equal((await take(owner, second.id, card, { expectedTotalCents })).status, 200);
  assert.equal((await act(owner, second.id, 'reopen')).body.error.code, 'already_paid');
  assert.equal(await status(second.id), 'paid');
  assert.equal((await plans())[0].payments[1].closedByHand, false);
});

test('the front desk may not take a plan payment, and another school may not see it', async () => {
  const card = await saveCard(FAMILY, 'waunakee', '1');
  const [first] = await makePlan();
  assert.equal((await take(desk, first.id, card, { quote: true })).status, 403);
  const seen = (who: string) => call(who, 'GET', `/v1/installment-plans?memberId=${MEMBER}`, undefined, { env });
  assert.deepEqual([(await seen(desk)).body.canTake, (await seen(manager)).body.canTake], [false, true]);
  await pool.query(`update members set location_id = 'verona' where id = $1`, [MEMBER]);
  try { assert.equal((await take(manager, first.id, card, { quote: true })).status, 404); }
  finally { await pool.query(`update members set location_id = 'waunakee' where id = $1`, [MEMBER]); }
});
