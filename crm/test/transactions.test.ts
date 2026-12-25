/** The payment history that Billing and the member's page share. */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  allowRefunds, call, clearMoney, closeDesk, coach, desk, FAMILY, gateway, manager, MEMBER, openDesk, owner, paidByCard, parent, pool,
  TODAY, VERONA_FAMILY, VERONA_MEMBER,
} from './money-desk.ts';

before(() => openDesk('crm_transactions_test'));
after(closeDesk);
beforeEach(clearMoney);

const list = async (who: string, query = '', opts = {}) => (await call(who, 'GET', '/v1/billing/transactions' + query, undefined, opts)).body;
let refs = 0;
const imported = (over: Record<string, unknown> = {}) => {
  const row = {
    location_id: 'waunakee', gymdesk_member_id: 'gd-1', member_id: MEMBER, gymdesk_ref: `gd-pay-${++refs}`, paid_on: '2026-12-01', amount_cents: 17900,
    status: 'paid', kind: 'membership', method_label: 'Payment Card', total_cents: 18437, fee_cents: 537, ...over,
  };
  return pool.query(`insert into imported_payments (${Object.keys(row).join(', ')}) values (${Object.keys(row).map((_, i) => '$' + (i + 1)).join(', ')})`, Object.values(row));
};
const refund = (ref: string, amountCents: number) => call(owner, 'POST', `/v1/billing/payments/${ref}/refund`, {
  amountCents, reason: 'Wrong size', confirm: true, idempotencyKey: `refund-request-${++refs}-000000`,
});

test('one row per payment, one per refund, and no sample rows when there are none', async () => {
  assert.deepEqual((await list(owner)).transactions, []);
  await allowRefunds();
  const sale = await paidByCard({
    lines: [{ category: 'retail', description: 'Gloves', amountCents: 3000, taxCents: 165 }, { category: 'retail', description: 'Shirt', amountCents: 2000, taxCents: 110 }],
  });
  await refund(sale.ref, 275);
  const body = await list(owner);
  assert.equal(body.count, 2);
  const payment = body.transactions.find((row: any) => row.type === 'payment');
  assert.deepEqual(
    [payment.paymentRef, payment.memberName, payment.description, payment.priceCents, payment.taxCents, payment.amountCents, payment.status, payment.refundedCents, payment.refundableCents, payment.canRefund],
    [sale.ref, 'Riley Sample', 'Gloves, Shirt', 5000, 275, 5275, 'partly_refunded', 275, 5000, true]);
  const back = body.transactions.find((row: any) => row.type === 'refund');
  assert.deepEqual([back.amountCents, back.paymentRef, back.canRefund, back.note], [-275, null, false, 'Wrong size']);
  assert.deepEqual(body.totals, { paidCents: 5275, returnedCents: 275, netCents: 5000 });
});

test('GymDesk rows are listed once, are never refundable here, and leave out what has not happened', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  await imported({ gateway_txn_ref: sale.transactionId, total_cents: 2110 });
  await imported({ description: 'December tuition' });
  await imported({ status: 'refunded', refunded_cents: 5000, paid_on: '2026-12-02' });
  await imported({ status: 'declined', paid_on: '2026-12-03' });
  for (const status of ['Scheduled', 'pending', 'overdue']) await imported({ status });
  const body = await list(owner);
  assert.equal(body.count, 4);
  assert.deepEqual(body.transactions.map((row: any) => [row.source, row.status, row.canRefund]),
    [['crm', 'paid', true], ['gymdesk', 'declined', false], ['gymdesk', 'refunded', false], ['gymdesk', 'paid', false]]);
  // The declined one is listed and is not money.
  assert.deepEqual(body.totals, { paidCents: 2110 + 18437 * 2, returnedCents: 5000, netCents: 2110 + 18437 * 2 - 5000 });
});

test('the refund button appears only where a refund can really happen', async () => {
  const sale = await paidByCard();
  const cash = `insert into manual_payments (payment_ref, location_id, member_id, family_id, paid_on, amount_cents, status, kind, method, method_label, source, recorded_by)
    values (gen_random_uuid(), 'waunakee', $1, $2, $3, 500, 'paid', 'retail', 'cash', 'Cash', 'pos', 'desk@example.test')`;
  await pool.query(cash, [MEMBER, FAMILY, TODAY]);
  const buttons = async (who: string, opts = {}) =>
    Object.fromEntries((await list(who, '', opts)).transactions.map((row: any) => [row.method, row.canRefund]));
  assert.deepEqual(await buttons(owner), { 'Visa ending 1111': false, Cash: true });
  await allowRefunds();
  assert.deepEqual(await buttons(owner), { 'Visa ending 1111': true, Cash: true });
  assert.deepEqual(await buttons(owner, { env: { STAFF_REFUNDS_ENABLED: '0' } }), { 'Visa ending 1111': false, Cash: true });
  assert.deepEqual(await buttons(desk), { 'Visa ending 1111': false, Cash: false });
  // While part of it has no clear answer, no more of it can go back.
  gateway.answer = 'drop';
  assert.equal((await refund(sale.ref, 100)).status, 502);
  const held = (await list(owner)).transactions.find((row: any) => row.paymentRef === sale.ref);
  assert.deepEqual([held.status, held.waitingCents, held.refundedCents, held.refundableCents, held.canRefund], ['paid', 100, 0, 2010, false]);
  assert.match(held.waitingNote, /\$1\.00 has no clear answer yet.*Billing, Charges to check/);
});

test('a tuition payment says what giving it back does to its month', async () => {
  const lines = [{ category: 'tuition', description: 'Tuition', amountCents: 9000 }];
  await paidByCard({ lines, source: 'recurring' });
  await paidByCard({ lines, source: 'pos', methodLabel: 'Visa ending 2222' });
  await paidByCard({ methodLabel: 'Visa ending 3333' });
  const notes = Object.fromEntries((await list(owner)).transactions.map((row: any) => [row.method, row.monthNote]));
  assert.match(notes['Visa ending 1111'], /month stays closed/);
  assert.match(notes['Visa ending 2222'], /owed again/);
  assert.equal(notes['Visa ending 3333'], '');
});

test('filters, search, and pages', async () => {
  await paidByCard({ paidOn: '2026-11-30', lines: [{ category: 'tuition', description: 'Tuition 100%', amountCents: 9000 }] });
  await paidByCard({ paidOn: '2026-12-05', method: 'bank', methodLabel: 'Bank ending 6789' });
  const third = await paidByCard({ paidOn: '2026-12-06', locationId: 'verona', merchantLocationId: 'verona', memberId: VERONA_MEMBER, familyId: VERONA_FAMILY });
  const days = async (query: string) => (await list(owner, query)).transactions.map((row: any) => row.paidOn);
  assert.deepEqual(await days('?from=2026-12-01&to=2026-12-05'), ['2026-12-05']);
  assert.deepEqual(await days('?locationId=verona'), ['2026-12-06']);
  assert.deepEqual(await days('?method=bank'), ['2026-12-05']);
  assert.deepEqual(await days('?q=avery'), ['2026-12-06']);
  assert.deepEqual(await days('?q=100%25'), ['2026-11-30']);
  assert.deepEqual(await days(`?q=${third.transactionId}`), ['2026-12-06']);
  assert.deepEqual(await days(`?memberId=${MEMBER}`), ['2026-12-05', '2026-11-30']);
  assert.deepEqual(await days('?type=returned'), []);
  assert.deepEqual([await days('?limit=2'), await days('?limit=2&offset=2')], [['2026-12-06', '2026-12-05'], ['2026-11-30']]);
  for (const bad of ['?from=soon', '?method=gold', '?locationId=eastmadison', '?memberId=x']) {
    assert.equal((await call(owner, 'GET', '/v1/billing/transactions' + bad)).status, 400, bad);
  }
});

test('staff see their own schools, and totals and the file need revenue', async () => {
  await paidByCard();
  await paidByCard({ locationId: 'verona', merchantLocationId: 'verona', memberId: VERONA_MEMBER, familyId: VERONA_FAMILY });
  assert.equal((await list(owner)).count, 2);
  assert.equal((await list(manager)).count, 1);
  const front = await list(desk);
  assert.deepEqual([front.count, front.totals, front.canExport], [1, null, false]);
  assert.equal((await call(manager, 'GET', '/v1/billing/transactions?locationId=verona')).status, 403);
  for (const who of [coach, parent]) assert.equal((await call(who, 'GET', '/v1/billing/transactions')).status, 403);
  assert.equal((await call('', 'GET', '/v1/billing/transactions')).status, 401);
  assert.equal((await call(desk, 'GET', '/v1/billing/transactions?format=csv')).status, 403);
});

test('the file has every filtered row and cannot run a formula', async () => {
  await paidByCard({ paidOn: '2026-12-05', lines: [{ category: 'retail', description: '=HYPERLINK("x")', amountCents: 2000, taxCents: 110 }] });
  await paidByCard({ paidOn: '2026-10-05' });
  const file = await call(manager, 'GET', '/v1/billing/transactions?format=csv&from=2026-12-01&to=2026-12-31&limit=1');
  assert.equal(file.status, 200);
  const lines = file.text!.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[1], /^2026-12-05,.*,Payment,Riley Sample,"'=HYPERLINK\(""x""\)",20\.00,1\.10,0\.00,21\.10,/);
});

test('the member page shows the same rows', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  await imported();
  const profile = await call(owner, 'GET', '/v1/desk/members/' + MEMBER);
  assert.equal(profile.status, 200);
  assert.deepEqual(profile.body.payments, (await list(owner, `?memberId=${MEMBER}`)).transactions);
  assert.equal(profile.body.payments[0].paymentRef, sale.ref);
});
