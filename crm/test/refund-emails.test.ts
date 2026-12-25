/**
 * Every way money goes back emails the family once: from the desk, in parts, canceled before it
 * settled, finished later by the notice or the daily check, or made by hand in Authorize.net.
 * Real database, pretend Authorize.net and mail.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { sweepUnrecordedRefunds } from '../src/money-back.ts';
import { followUpDepsFromEnv } from '../src/payment-followup.ts';
import { checkReturnsForSchools } from '../src/payment-returns.ts';
import { sendLateSaleReceipts } from '../src/sale-receipt.ts';
import { recordBounce } from './receipt-help.ts';
import { allowRefunds, call, clearMoney, closeDesk, ENV, FAMILY, gateway, openDesk, owner, paidByCard, pool } from './money-desk.ts';

before(() => openDesk('crm_refund_emails'));
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  await pool.query('truncate message_suppressions, transactional_messages, tuition_receipt_choices');
  await allowRefunds();
  await pool.query('update payment_controls set check_returns = true');
});

const OFF = { PAYMENT_RECEIPTS_ENABLED: '0' };
let requests = 0;
const refund = (ref: string, amountCents: number, env: Record<string, string> = {}) => call(owner, 'POST', `/v1/billing/payments/${ref}/refund`,
  { amountCents, reason: 'Wrong size', idempotencyKey: `refund-emails-${String(++requests).padStart(6, '0')}`, confirm: true }, { env });
/** The sale's own receipt went out at the desk, so these tests see only what is about the money going back. */
const sold = async (over: Parameters<typeof paidByCard>[0] = {}) => {
  const sale = await paidByCard(over);
  await pool.query(`update manual_payments set receipt_status = 'sent' where payment_ref = $1`, [sale.ref]);
  return sale;
};
const morning = async (env: Record<string, string> = {}) => {
  await pool.query(`update manual_payments set recorded_at = now() - interval '20 minutes'`);
  await pool.query(`update billing_gateway_claims set created_at = now() - interval '20 minutes', updated_at = now() - interval '20 minutes'`);
  await sweepUnrecordedRefunds(pool as any);
  return sendLateSaleReceipts(pool as any, followUpDepsFromEnv({ ...ENV, ...env } as any, pool as any));
};
const subjects = () => gateway.emails.map(mail => mail.subject);
const REFUND = 'Your refund from LVLUP Waunakee';
const CANCELED = 'Your charge from LVLUP Waunakee was canceled';

test('two parts of one payment are two emails, each with its own amount, and the morning job adds none', async () => {
  const sale = await sold();
  for (const cents of [500, 1610]) assert.equal((await refund(sale.ref, cents)).body.receipt, 'sent');
  await morning();
  await morning();
  assert.deepEqual(gateway.emails.map(mail => [mail.subject, mail.text.match(/Refund: (\S+)/)[1]]), [[REFUND, '$5.00'], [REFUND, '$16.10']]);
});

test('a payment canceled before it settled says it was canceled, once', async () => {
  const sale = await sold({ status: 'capturedPendingSettlement' });
  assert.equal((await refund(sale.ref, sale.total)).body.receipt, 'sent');
  await morning();
  assert.deepEqual(subjects(), [CANCELED]);
});

test('a refund whose answer was lost is emailed when the daily check finds it, not before, and once', async () => {
  const sale = await sold();
  gateway.answer = 'drop';
  assert.equal((await refund(sale.ref, 2110)).status, 502);
  await morning();
  assert.deepEqual(subjects(), [], 'nobody knows yet whether the money went back');
  const claim = (await pool.query(`select invoice_number from billing_gateway_claims where kind = 'refund'`)).rows[0];
  gateway.transactions.set('40099000001', { status: 'refundSettledSuccessfully', amount: '21.10', login: 'login-waunakee', refTransId: sale.transactionId, invoice: claim.invoice_number, batchId: 'b1' });
  gateway.batches.push({ batchId: 'b1', login: 'login-waunakee', settledAt: '2027-01-19T04:00:00Z' });
  const check = () => checkReturnsForSchools(pool as any, ENV as any, { now: new Date('2027-01-20T12:00:00Z') });
  await check();
  await morning();
  await check();
  await morning();
  assert.deepEqual(subjects(), [REFUND]);
});

test('a refund and a cancel made by hand in Authorize.net are emailed once too', async () => {
  const [back, canceled] = [await sold(), await sold({ status: 'voided' })];
  gateway.transactions.set('40099000002', { status: 'refundSettledSuccessfully', amount: '5.00', login: 'login-waunakee', refTransId: back.transactionId, batchId: 'b2' });
  gateway.batches.push({ batchId: 'b2', login: 'login-waunakee', settledAt: '2027-01-19T04:00:00Z' });
  for (let i = 0; i < 2; i += 1) {
    await checkReturnsForSchools(pool as any, ENV as any, { now: new Date('2027-01-20T12:00:00Z') });
    await refund(canceled.ref, 100);
    await morning();
  }
  assert.deepEqual(subjects().sort(), [CANCELED, REFUND].sort());
  assert.match(gateway.emails.find(mail => mail.subject === REFUND)!.text, /Refund: \$5\.00/);
});

test('a refund of tuition reaches the paying parent though nobody turned receipts on', async () => {
  const bill = await sold({ source: 'recurring', lines: [{ category: 'tuition', description: 'Tuition', amountCents: 10000 }] } as any);
  assert.equal((await refund(bill.ref, 10000)).body.receipt, 'sent');
  await morning();
  assert.deepEqual(gateway.emails.map(mail => [mail.subject, [mail.to].flat()[0]]), [[REFUND, 'parent@example.test']]);
});

const people = () => gateway.emails.map(mail => String([mail.to].flat()[0])).sort();
/** A second parent, who has tuition receipts on. The paying parent does not. */
const alexAsked = async () => {
  await pool.query(`with g as (insert into guardians (email, first_name, last_name)
      select 'alex@example.test', 'Alex', 'Sample' where not exists (select 1 from guardians where email = 'alex@example.test') returning id)
    insert into guardian_families (family_id, guardian_id, role) select $1, id, 'contact' from g`, [FAMILY]);
  await pool.query(`insert into tuition_receipt_choices (email, wants, updated_by) values ('alex@example.test', true, 'test')`);
};

test('a refund or a cancel goes to the paying parent and to every parent with tuition receipts on, and to no address twice', async () => {
  await alexAsked();
  const tuition = { source: 'recurring', lines: [{ category: 'tuition', description: 'Tuition', amountCents: 10000 }] } as any;
  for (const [sale, subject] of [[await sold(tuition), REFUND], [await sold({ ...tuition, status: 'capturedPendingSettlement' }), CANCELED], [await sold(), REFUND]] as const) {
    gateway.emails.length = 0;
    assert.equal((await refund(sale.ref, sale.total)).body.receipt, 'sent');
    await morning();
    assert.deepEqual([people(), [...new Set(subjects())]], [['alex@example.test', 'parent@example.test'], [subject]]);
  }
  // The paying parent has them on too, typed another way.
  await pool.query(`insert into tuition_receipt_choices (email, wants, updated_by) values ('parent@example.test', true, 'test')`);
  await pool.query(`update guardians set email = 'Parent@Example.test' where email = 'parent@example.test'`);
  try {
    gateway.emails.length = 0;
    const again = await sold(tuition);
    await refund(again.ref, 2500);
    await morning();
    assert.deepEqual(people().map(email => email.toLowerCase()), ['alex@example.test', 'parent@example.test']);
  } finally { await pool.query(`update guardians set email = 'parent@example.test' where email = 'Parent@Example.test'`); }
});

test('the paying parent cannot be reached: the other parent has the refund email, and the desk gets one task that names who does not', async () => {
  await alexAsked();
  await recordBounce(pool, 'parent@example.test');
  const sale = await sold();
  assert.equal((await refund(sale.ref, 500)).body.receipt, 'part_sent');
  await morning();
  await morning();
  assert.deepEqual(people(), ['alex@example.test']);
  const rows = (await pool.query(`select title, body from billing_staff_tasks where idempotency_key like 'receipt-not-sent:%'`)).rows;
  assert.equal(rows.length, 1);
  assert.match(rows[0].title, /^A refund receipt could not be emailed to /);
  assert.match(rows[0].body, /^\$5\.00 on [\d-]+\. parent@example\.test should hear that this money went back\. That address does not work\./);
});

test('a receipt that did not go out before the money went back: none after all of it did, and one that shows the part that did', async () => {
  const waits = async (over: Parameters<typeof paidByCard>[0] = {}) => paidByCard(over);
  const [canceled, whole, part, none] = [await waits({ status: 'capturedPendingSettlement' }), await waits(), await waits(), await waits()];
  await refund(canceled.ref, canceled.total);
  for (const cents of [1000, whole.total - 1000]) await refund(whole.ref, cents);
  await refund(part.ref, 500);
  gateway.emails.length = 0;
  await morning();
  await morning();
  const thanks = gateway.emails.filter(mail => /Thank you\. We received/.test(mail.text));
  assert.equal(gateway.emails.length, 2);
  assert.deepEqual(thanks.map(mail => /Given back since then: \$5\.00/.test(mail.text)).sort(), [false, true]);
  const statuses = async (ref: string) => (await pool.query(`select receipt_status from manual_payments where payment_ref = $1 and entry_type = 'payment'`, [ref])).rows[0].receipt_status;
  assert.deepEqual(await Promise.all([canceled, whole, part, none].map(sale => statuses(sale.ref))), ['not_asked', 'not_asked', 'sent', 'sent']);
  assert.equal((await pool.query(`select count(*)::int as n from billing_staff_tasks where idempotency_key like 'receipt-not-sent:%'`)).rows[0].n, 0);
});

test('with receipt emails off no refund or cancel is emailed, then or after they are turned on', async () => {
  const [one, two, lost] = [await sold(), await sold({ status: 'capturedPendingSettlement' }), await sold()];
  assert.equal((await refund(one.ref, 500, OFF)).body.receipt, 'off');
  assert.equal((await refund(two.ref, two.total, OFF)).body.receipt, 'off');
  gateway.transactions.set('40099000003', { status: 'refundSettledSuccessfully', amount: '5.00', login: 'login-waunakee', refTransId: lost.transactionId, batchId: 'b3' });
  gateway.batches.push({ batchId: 'b3', login: 'login-waunakee', settledAt: '2027-01-19T04:00:00Z' });
  await checkReturnsForSchools(pool as any, { ...ENV, ...OFF } as any, { now: new Date('2027-01-20T12:00:00Z') });
  await morning(OFF);
  await morning();
  assert.deepEqual(subjects(), []);
});
