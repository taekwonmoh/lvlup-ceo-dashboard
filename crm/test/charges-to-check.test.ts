/** Settling a tuition charge or a refund whose answer never came. Register charges are in payments-ledger.test.ts. */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { sweepUnrecordedPayments } from '../src/payments-ledger.ts';
import { allowRefunds, call, clearMoney, closeDesk, dailyBill, desk, gateway, manager, openDesk, owner, paidByCard, plainLead, pool } from './money-desk.ts';

before(() => openDesk('crm_charges_to_check_test'));
after(closeDesk);
beforeEach(clearMoney);

const list = async (who = owner) => (await call(who, 'GET', '/v1/billing/charges-to-check')).body.charges;
const settle = (who: string, key: string, body: object) => call(who, 'POST', '/v1/billing/charges-to-check/' + encodeURIComponent(key), body);
const refund = (ref: string, amountCents: number, idempotencyKey: string) =>
  call(owner, 'POST', `/v1/billing/payments/${ref}/refund`, { amountCents, reason: 'Wrong size', confirm: true, idempotencyKey });
const minutesPass = () => pool.query(`update billing_gateway_claims set updated_at = now() - interval '10 minutes'`);
const audits = async () => (await pool.query(`select action, actor_email from audit_log where entity_type = 'gateway_claim' order by at`)).rows;

test('a tuition charge that went through is saved once and the next bill date moves on', async () => {
  const bill = await dailyBill();
  const [row] = await list();
  assert.deepEqual([row.key, row.kind, row.amountCents, row.canSettle], [bill.key, 'tuition', 10300, true]);
  assert.equal((await settle(desk, bill.key, { outcome: 'charged', transactionId: '40061000001' })).status, 403);
  assert.equal((await settle(manager, bill.key, { outcome: 'charged' })).status, 400);
  assert.deepEqual((await settle(manager, bill.key, { outcome: 'charged', transactionId: '40061000001' })).body, { settled: true, charged: true, recorded: true });
  const [paid] = (await pool.query(`select claim_key, amount_cents, fee_cents, gateway_trans_id, to_char(period_on, 'YYYY-MM-DD') as period from manual_payments`)).rows;
  assert.deepEqual(paid, { claim_key: bill.key, amount_cents: 10000, fee_cents: 300, gateway_trans_id: '40061000001', period: '2027-01-15' });
  const next = (await pool.query(`select to_char(crm_next_bill_on, 'YYYY-MM-DD') as day from imported_billing_schedules where id = $1`, [bill.schedule])).rows[0].day;
  assert.equal(next, '2027-02-15');
  assert.deepEqual(await list(), []);
  assert.equal((await settle(manager, bill.key, { outcome: 'not_charged' })).status, 404);
  await pool.query(`update recurring_billing_items set updated_at = now() - interval '10 minutes'`);
  assert.equal((await sweepUnrecordedPayments(pool as any)).found, 0);
  assert.deepEqual(await audits(), [{ action: 'charge_checked_charged', actor_email: 'manager@example.test' }]);
});

test('a tuition charge that did not go through is closed, saves no payment, and stays claimed', async () => {
  const bill = await dailyBill();
  assert.deepEqual((await settle(owner, bill.key, { outcome: 'not_charged' })).body, { settled: true, charged: false, recorded: false });
  const [item] = (await pool.query(`select status, live_claim from recurring_billing_items`)).rows;
  assert.deepEqual(item, { status: 'declined', live_claim: true });
  assert.equal((await pool.query('select count(*)::int as n from manual_payments')).rows[0].n, 0);
  assert.equal((await pool.query(`select crm_next_bill_on from imported_billing_schedules`)).rows[0].crm_next_bill_on, null);
  assert.deepEqual(await list(), []);
});

test('a refund that went through is saved, and one that did not gives the amount back to try again', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  gateway.answer = 'drop';
  await refund(sale.ref, 610, 'unclear-refund-00001');
  await refund(sale.ref, 1500, 'unclear-refund-00002');
  assert.deepEqual(await list(), []);
  await minutesPass();
  const rows = await list();
  assert.deepEqual(rows.map((row: any) => [row.kind, row.amountCents, row.transactionId, row.canSettle, row.memberName]).sort(),
    [['refund', 1500, sale.transactionId, true, 'Riley Sample'], ['refund', 610, sale.transactionId, true, 'Riley Sample']]);
  // A lead without revenue may not refund, so may not say one happened.
  assert.equal((await list(plainLead))[0].canSettle, false);
  assert.equal((await settle(plainLead, 'refund:unclear-refund-00001', { outcome: 'charged', transactionId: '40061000002' })).status, 403);
  assert.equal((await settle(owner, 'refund:unclear-refund-00001', { outcome: 'charged', transactionId: sale.transactionId })).status, 409);
  assert.equal((await settle(owner, 'refund:unclear-refund-00001', { outcome: 'charged', transactionId: '40061000002' })).status, 200);
  assert.equal((await settle(owner, 'refund:unclear-refund-00002', { outcome: 'not_charged' })).status, 200);
  const back = (await pool.query(`select total_cents, gateway_trans_id from manual_payments where refund_of = $1`, [sale.ref])).rows;
  assert.deepEqual(back, [{ total_cents: -610, gateway_trans_id: '40061000002' }]);
  assert.deepEqual((await audits()).map(row => row.action), ['refund_checked_sent', 'refund_checked_not_sent']);
  gateway.answer = 'approve';
  assert.equal((await refund(sale.ref, 1501, 'after-settling-000001')).status, 409);
  assert.equal((await refund(sale.ref, 1500, 'after-settling-000002')).status, 201);
});

test('a void that went through needs no second transaction ID', async () => {
  await allowRefunds();
  const sale = await paidByCard({ status: 'capturedPendingSettlement' });
  gateway.answer = 'drop';
  await refund(sale.ref, 2110, 'unclear-void-0000001');
  await minutesPass();
  assert.equal((await list())[0].kind, 'void');
  assert.equal((await settle(owner, 'refund:unclear-void-0000001', { outcome: 'charged' })).status, 200);
  assert.equal((await pool.query(`select entry_type from manual_payments where refund_of = $1`, [sale.ref])).rows[0].entry_type, 'void');
});
