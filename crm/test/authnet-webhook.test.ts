/**
 * Authorize.net notices: the signature, the envelope, and what each notice does on a real
 * database. Nothing is ever charged and the family is never written to.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { classifyEvent, handleAuthnetWebhook, parseWebhookEvent, verifyWebhookSignature } from '../src/authnet-webhook.ts';
import { recurringInvoiceNumber } from '../src/daily-recurring-billing.ts';
import { checkReturnsForSchools } from '../src/payment-returns.ts';
import { allowRefunds, call, clearMoney, closeDesk, dailyBill, desk, ENV, gateway, MEMBER, openDesk, owner, paidByCard, pool, TODAY } from './money-desk.ts';

before(() => openDesk('crm_authnet_webhook_test'));
after(closeDesk);
beforeEach(clearMoney);

const KEY = 'Simon7xWebhookSignatureKeySANDBOX';

/** Authorize.net signs the EXACT raw body: uppercase HMAC-SHA512 hex, `sha512=` prefix. */
function sign(rawBody: string, key = KEY): string {
  return 'sha512=' + createHmac('sha512', key).update(rawBody, 'utf8').digest('hex').toUpperCase();
}

/** A minimal Authorize.net transaction-event envelope. */
function envelope(partial: {
  notificationId?: string;
  eventType: string;
  transId?: string | null;
  more?: Record<string, unknown>;
}): string {
  const payload: Record<string, unknown> = { entityName: 'transaction', ...partial.more };
  if (partial.transId !== null) payload.id = partial.transId ?? '40000012345';
  return JSON.stringify({
    notificationId: partial.notificationId ?? 'ntf-1',
    eventType: partial.eventType,
    eventDate: '2026-12-02T10:00:00.000Z',
    webhookId: 'wh-1',
    payload,
  });
}

// --- signature verification -------------------------------------------------

test('a valid signature over the raw body passes', () => {
  const body = envelope({ eventType: 'net.authorize.payment.authcapture.created' });
  assert.equal(verifyWebhookSignature(body, sign(body), KEY), true);
});

test('an altered body fails verification (signature is over the exact bytes)', () => {
  const body = envelope({ eventType: 'net.authorize.payment.authcapture.created' });
  const sig = sign(body);
  const tampered = body.replace('40000012345', '40000099999');
  assert.notEqual(tampered, body);
  assert.equal(verifyWebhookSignature(tampered, sig, KEY), false);
});

test('a wrong signature key fails verification', () => {
  const body = envelope({ eventType: 'net.authorize.payment.refund.created' });
  assert.equal(verifyWebhookSignature(body, sign(body, 'the-wrong-key'), KEY), false);
});

test('a missing key or missing header never verifies (no throw)', () => {
  const body = envelope({ eventType: 'net.authorize.payment.authcapture.created' });
  assert.equal(verifyWebhookSignature(body, sign(body), ''), false);
  assert.equal(verifyWebhookSignature(body, sign(body), undefined), false);
  assert.equal(verifyWebhookSignature(body, '', KEY), false);
  assert.equal(verifyWebhookSignature(body, null, KEY), false);
});

test('the sha512= prefix is optional and hex case is tolerated', () => {
  const body = envelope({ eventType: 'net.authorize.payment.authcapture.created' });
  const upperWithPrefix = sign(body); // sha512=<UPPER>
  const bareUpper = upperWithPrefix.replace(/^sha512=/, '');
  const bareLower = bareUpper.toLowerCase();
  const prefixLower = 'SHA512=' + bareLower;
  assert.equal(verifyWebhookSignature(body, upperWithPrefix, KEY), true);
  assert.equal(verifyWebhookSignature(body, bareUpper, KEY), true);
  assert.equal(verifyWebhookSignature(body, bareLower, KEY), true);
  assert.equal(verifyWebhookSignature(body, prefixLower, KEY), true);
});

// --- envelope parsing -------------------------------------------------------

test('parseWebhookEvent pulls notificationId, eventType, and the transaction id', () => {
  const ev = parseWebhookEvent(envelope({
    notificationId: 'ntf-abc',
    eventType: 'net.authorize.payment.refund.created',
    transId: '40000012345',
  }));
  assert.equal(ev.notificationId, 'ntf-abc');
  assert.equal(ev.eventType, 'net.authorize.payment.refund.created');
  assert.equal(ev.transId, '40000012345');
});

test('parseWebhookEvent leaves transId null when the payload has no transaction id', () => {
  const ev = parseWebhookEvent(envelope({ eventType: 'net.authorize.customer.created', transId: null }));
  assert.equal(ev.transId, null);
});

test('parseWebhookEvent rejects non-JSON and envelopes missing the required fields', () => {
  const isBadWebhook = (err: unknown) => (err as { code?: string }).code === 'bad_webhook';
  assert.throws(() => parseWebhookEvent('not json'), isBadWebhook);
  assert.throws(() => parseWebhookEvent(JSON.stringify({ eventType: 'x' })), isBadWebhook);
  assert.throws(() => parseWebhookEvent(JSON.stringify({ notificationId: 'n' })), isBadWebhook);
});

test('classifyEvent maps the event families', () => {
  assert.equal(classifyEvent('net.authorize.payment.authcapture.created'), 'settle');
  assert.equal(classifyEvent('net.authorize.payment.refund.created'), 'reversal');
  assert.equal(classifyEvent('net.authorize.payment.void.created'), 'reversal');
  assert.equal(classifyEvent('net.authorize.payment.returned'), 'after_fail');
  assert.equal(classifyEvent('net.authorize.payment.fraud.held'), 'after_fail');
  assert.equal(classifyEvent('net.authorize.customer.created'), 'unknown');
});

// --- the route --------------------------------------------------------------

let notices = 0;
const send = async (event: string, transId: string, more: Record<string, unknown> = {}, opts: { id?: string; db?: unknown; env?: Record<string, string>; signature?: string } = {}) => {
  const body = envelope({ notificationId: opts.id ?? `ntf-${++notices}`, eventType: `net.authorize.payment.${event}`, transId, more });
  return handleAuthnetWebhook({
    method: 'POST', parts: ['v1', 'webhooks', 'authnet'], rawBody: body, signature: opts.signature ?? sign(body),
    env: (opts.env ?? { AUTHORIZENET_WEBHOOK_SIGNATURE_KEY: KEY }) as any, pool: (opts.db ?? pool) as any,
  }) as Promise<{ status: number; body: any }>;
};
const effect = async (...args: Parameters<typeof send>) => (await send(...args)).body.effect;
const tasks = async () => (await pool.query(`select * from billing_staff_tasks order by created_at`)).rows;
const count = async (table: string) => (await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n;
const refund = (ref: string, amountCents: number) => call(owner, 'POST', `/v1/billing/payments/${ref}/refund`, {
  amountCents, reason: 'Wrong size', confirm: true, idempotencyKey: `refund-notice-${++notices}-000000`,
});

test('no key means no route, and a bad signature stores nothing', async () => {
  assert.equal((await send('refund.created', '1', {}, { env: {} })).status, 404);
  assert.equal((await send('refund.created', '1', {}, { signature: 'sha512=00' })).status, 401);
  assert.equal(await count('billing_webhook_events'), 0);
  assert.equal(await handleAuthnetWebhook({ method: 'POST', parts: ['v1', 'charges'], rawBody: '{}', signature: '', env: { AUTHORIZENET_WEBHOOK_SIGNATURE_KEY: KEY }, pool: pool as any }), null);
});

test('a notice is matched to the ledger, then a daily billing item, then a claim', async () => {
  const sale = await paidByCard();
  assert.equal(await effect('authcapture.created', sale.transactionId), 'confirmed');
  await pool.query(
    `insert into billing_gateway_claims (idempotency_key, kind, location_id, amount_cents, invoice_number, status, gateway_trans_id, attempt_count, automatic_retries, needs_staff)
     values ('claim-only-000001', 'charge', 'waunakee', 500, 'claimonly', 'approved', '40099900001', 1, 0, false)`);
  assert.equal(await effect('authcapture.created', '40099900001'), 'confirmed');
  await dailyBill({ status: 'charged', transactionId: '40099900002' });
  assert.equal(await effect('authcapture.created', '40099900002'), 'confirmed');
  assert.equal(await effect('authcapture.created', '40099999999'), 'unmatched');
  assert.equal((await tasks()).length, 0);
});

test('a notice settles a register charge whose answer was lost, once', async () => {
  await pool.query(
    `insert into billing_gateway_claims (idempotency_key, kind, location_id, amount_cents, invoice_number, status, attempt_count, automatic_retries, needs_staff, staff_reason, detail)
     values ('lost-sale-000001', 'charge', 'waunakee', 2110, 'lostsale1', 'error', 1, 0, true, 'unconfirmed', $1)`,
    [JSON.stringify({ locationId: 'waunakee', memberId: MEMBER, method: 'card', source: 'pos', lines: [{ category: 'retail', description: 'Hair Bow', amountCents: 2000, taxCents: 110 }] })]);
  // A different amount, or a charge that was not approved, settles nothing.
  assert.equal(await effect('authcapture.created', '40077700001', { invoiceNumber: 'lostsale1', authAmount: 99, responseCode: 1 }), 'unmatched');
  assert.equal(await effect('authcapture.created', '40077700001', { invoiceNumber: 'lostsale1', authAmount: 21.1, responseCode: 2 }), 'unmatched');
  assert.equal(await effect('authcapture.created', '40077700001', { invoiceNumber: 'lostsale1', authAmount: 21.1, responseCode: 1 }), 'settled');
  assert.equal(await effect('authcapture.created', '40077700001', { invoiceNumber: 'lostsale1', authAmount: 21.1, responseCode: 1 }), 'confirmed');
  const [row] = (await pool.query('select * from manual_payments')).rows;
  assert.deepEqual([row.claim_key, row.gateway_trans_id, row.amount_cents, row.tax_cents], ['lost-sale-000001', '40077700001', 2000, 110]);
  assert.equal(await count('manual_payments'), 1);
});

test('a notice settles a daily tuition charge whose answer was lost, or that the run is still waiting for, once', async () => {
  for (const [index, status] of ['error', 'planned'].entries()) {
    const bill = await dailyBill({ status });
    const invoiceNumber = recurringInvoiceNumber(bill.schedule, '2027-01-15');
    const id = `4006660000${index}`;
    assert.equal(await effect('authcapture.created', id, { invoiceNumber, authAmount: 99, responseCode: 1 }), 'unmatched');
    assert.equal(await effect('authcapture.created', id, { invoiceNumber, authAmount: 103, responseCode: 2 }), 'unmatched');
    assert.equal(await effect('authcapture.created', id, { invoiceNumber, authAmount: 103, responseCode: 1 }), 'settled');
    assert.equal(await effect('authcapture.created', id, { invoiceNumber, authAmount: 103, responseCode: 1 }), 'confirmed');
    const [item] = (await pool.query(`select status, gateway_transaction_id, reason from recurring_billing_items where schedule_id = $1`, [bill.schedule])).rows;
    assert.deepEqual(item, { status: 'charged', gateway_transaction_id: id, reason: null });
    const paid = (await pool.query(`select amount_cents, fee_cents, gateway_trans_id, member_id, source from manual_payments where claim_key = $1`, [bill.key])).rows;
    assert.deepEqual(paid, [{ amount_cents: 10000, fee_cents: 300, gateway_trans_id: id, member_id: MEMBER, source: 'recurring' }]);
    const next = (await pool.query(`select to_char(crm_next_bill_on, 'YYYY-MM-DD') as day from imported_billing_schedules where id = $1`, [bill.schedule])).rows[0].day;
    assert.equal(next, '2027-02-15');
  }
  // One that was declined is not turned into a payment.
  const declined = await dailyBill({ status: 'declined' });
  assert.equal(await effect('authcapture.created', '40066600009', { invoiceNumber: recurringInvoiceNumber(declined.schedule, '2027-01-15'), authAmount: 103, responseCode: 1 }), 'unmatched');
  assert.equal(await count('manual_payments'), 2);
});

test('our own refunds and voids are expected: no note, no retry, no second entry', async () => {
  await allowRefunds();
  const settled = await paidByCard();
  const back = await refund(settled.ref, 1000);
  assert.equal(await effect('refund.created', back.body.transactionId, { authAmount: 10 }), 'our_own');
  const fresh = await paidByCard({ status: 'capturedPendingSettlement' });
  assert.equal((await refund(fresh.ref, 2110)).body.type, 'void');
  assert.equal(await effect('void.created', fresh.transactionId), 'our_own');
  assert.equal(await count(`manual_payments where entry_type <> 'payment'`), 2);
  assert.equal((await tasks()).length + await count('billing_dunning'), 0);
});

test('a notice settles our own refund or void whose answer was lost', async () => {
  await allowRefunds();
  const settled = await paidByCard();
  const fresh = await paidByCard({ status: 'capturedPendingSettlement' });
  gateway.answer = 'drop';
  assert.equal((await refund(settled.ref, 1000)).status, 502);
  assert.equal((await refund(fresh.ref, 2110)).status, 502);
  const invoice = (await pool.query(`select invoice_number from billing_gateway_claims where kind = 'refund'`)).rows[0].invoice_number;
  assert.equal(await effect('refund.created', '40088800001', { merchantReferenceId: invoice, authAmount: 10, responseCode: 1 }), 'settled');
  assert.equal(await effect('refund.created', '40088800001', { invoiceNumber: invoice, authAmount: 10 }), 'our_own');
  assert.equal(await effect('void.created', fresh.transactionId), 'settled');
  const rows = (await pool.query(`select entry_type, sum(total_cents)::int as cents from manual_payments where entry_type <> 'payment' group by 1 order by 1`)).rows;
  assert.deepEqual(rows, [{ entry_type: 'refund', cents: -1000 }, { entry_type: 'void', cents: -2110 }]);
  assert.equal(await count(`billing_gateway_claims where status <> 'approved'`), 0);
});

test('a refund held for review is finished when it is approved there, and given up when it is declined or canceled', async () => {
  await allowRefunds();
  gateway.answer = 'hold';
  const heldId = async (ref: string) => (await pool.query(`select gateway_trans_id from billing_gateway_claims where detail->>'refundOf' = $1`, [ref])).rows[0].gateway_trans_id;
  const approved = await paidByCard();
  assert.equal((await refund(approved.ref, 100)).status, 502);
  const id = await heldId(approved.ref);
  assert.equal(await effect('fraud.held', id, { authAmount: 1, responseCode: 4 }), 'our_own');
  assert.equal(await effect('refund.created', id, { authAmount: 1, responseCode: 4 }), 'our_own');
  assert.equal(await count(`manual_payments where entry_type <> 'payment'`), 0);
  assert.equal(await effect('fraud.approved', id, { authAmount: 1, responseCode: 1 }), 'settled');
  assert.deepEqual((await pool.query(`select total_cents, gateway_trans_id from manual_payments where refund_of = $1`, [approved.ref])).rows, [{ total_cents: -100, gateway_trans_id: id }]);
  assert.equal(await effect('fraud.approved', id, { authAmount: 1, responseCode: 1 }), 'ignored_unknown');

  for (const [index, event] of ['fraud.declined', 'void.created'].entries()) {
    const sale = await paidByCard();
    assert.equal((await refund(sale.ref, 100)).status, 502);
    assert.equal(await effect(event, await heldId(sale.ref), { authAmount: 1 }), 'staff_note');
    const notes = await tasks();
    assert.deepEqual([notes.length, notes[index].title, notes[index].payment_ref], [index + 1, 'A refund was declined in Authorize.net', sale.ref]);
    assert.match(notes[index].body, /\$1\.00 refund .*did not get the money\. It can be refunded again/);
    gateway.answer = 'approve';
    assert.equal((await refund(sale.ref, 100)).status, 201);
    gateway.answer = 'hold';
  }
  assert.equal(await count(`manual_payments where entry_type <> 'payment'`), 3);
});

test('a notice about a lost refund that is on hold, or a bank refund, keeps its number and saves nothing as given back', async () => {
  await allowRefunds();
  const card = await paidByCard();
  const bank = await paidByCard({ method: 'bank', methodLabel: 'Bank ending 6789', brand: null, last4: null });
  gateway.transactions.get(bank.transactionId)!.payment = { bankAccount: { accountType: 'checking', routingNumber: 'XXXX0021', accountNumber: 'XXXX6789', nameOnAccount: 'Jordan Sample' } };
  gateway.answer = 'drop';
  for (const [ref, id, responseCode] of [[card.ref, '40088800011', 4], [bank.ref, '40088800012', 1]] as const) {
    assert.equal((await refund(ref, 100)).status, 502);
    const invoice = (await pool.query(`select invoice_number from billing_gateway_claims where detail->>'refundOf' = $1`, [ref])).rows[0].invoice_number;
    assert.equal(await effect('refund.created', id, { invoiceNumber: invoice, authAmount: 1, responseCode }), 'our_own');
    assert.equal((await pool.query(`select gateway_trans_id from billing_gateway_claims where detail->>'refundOf' = $1`, [ref])).rows[0].gateway_trans_id, id);
  }
  assert.equal(await count(`manual_payments where entry_type <> 'payment'`), 0);
});

const refundClaim = async (ref: string) => (await pool.query(`select * from billing_gateway_claims where detail->>'refundOf' = $1 order by created_at limit 1`, [ref])).rows[0];
const toCheck = async () => (await call(owner, 'GET', '/v1/billing/charges-to-check')).body.charges;
const wentBack = async (ref: string) => (await pool.query(`select total_cents, gateway_trans_id, claim_key from manual_payments where refund_of = $1 order by recorded_at`, [ref])).rows;
/** A refund whose answer was lost and that staff then marked as not sent. */
async function deniedRefund(ref: string, amountCents: number) {
  gateway.answer = 'drop';
  assert.equal((await refund(ref, amountCents)).status, 502);
  gateway.answer = 'approve';
  await pool.query(`update billing_gateway_claims set updated_at = now() - interval '10 minutes' where status = 'error'`);
  const claim = await refundClaim(ref);
  assert.equal((await call(owner, 'POST', '/v1/billing/charges-to-check/' + encodeURIComponent(claim.idempotency_key), { outcome: 'not_charged' })).status, 200);
  return claim;
}

test('a held notice keeps the number of a refund whose answer was lost, and it is listed as held at once', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  gateway.answer = 'drop';
  assert.equal((await refund(sale.ref, 100)).status, 502);
  gateway.answer = 'approve';
  const { invoice_number: merchantReferenceId } = await refundClaim(sale.ref);
  assert.equal(await effect('fraud.held', '40088800020', { merchantReferenceId, authAmount: 2, responseCode: 4 }), 'unmatched');
  assert.equal(await effect('fraud.held', '40088800020', { merchantReferenceId, authAmount: 1, responseCode: 4 }), 'our_own');
  assert.equal(await effect('fraud.held', '40088800020', { merchantReferenceId, authAmount: 1, responseCode: 4 }), 'our_own');
  assert.deepEqual((await toCheck()).map((row: any) => row.heldId), ['40088800020']);
  // Neither answer is taken while it is held, and no second refund goes out.
  gateway.transactions.set('40088800020', { status: 'FDSPendingReview', amount: '1.00', login: 'login-waunakee', refTransId: sale.transactionId, invoice: merchantReferenceId });
  const { idempotency_key: key } = await refundClaim(sale.ref);
  assert.equal((await call(owner, 'POST', '/v1/billing/charges-to-check/' + encodeURIComponent(key), { outcome: 'not_charged' })).status, 409);
  assert.equal((await refund(sale.ref, 100)).body.error.code, 'refund_waiting');
  assert.deepEqual(await wentBack(sale.ref), []);
  assert.equal(await effect('fraud.approved', '40088800020', { merchantReferenceId, authAmount: 1, responseCode: 1 }), 'settled');
  assert.deepEqual(await wentBack(sale.ref), [{ total_cents: -100, gateway_trans_id: '40088800020', claim_key: key }]);
  assert.equal((await tasks()).length, 0);
});

test('a refund staff marked as not sent is saved once when its notice comes, with a note, beside a second refund', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  const claim = await deniedRefund(sale.ref, 2110);
  const second = await refund(sale.ref, 2110);
  assert.equal(second.status, 201);
  const notice = { merchantReferenceId: claim.invoice_number, responseCode: 1 };
  assert.equal(await effect('refund.created', '40088800030', { ...notice, authAmount: 5 }), 'unmatched');
  assert.equal(await effect('refund.created', '40088800030', { ...notice, authAmount: 21.1, responseCode: 3 }), 'our_own');
  assert.equal((await wentBack(sale.ref)).length, 1);
  assert.equal(await effect('refund.created', '40088800030', { ...notice, authAmount: 21.1 }), 'settled');
  assert.equal(await effect('refund.created', '40088800030', { ...notice, authAmount: 21.1 }), 'our_own');
  assert.deepEqual((await wentBack(sale.ref)).map(row => [row.total_cents, row.gateway_trans_id]), [[-2110, second.body.transactionId], [-2110, '40088800030']]);
  const notes = await tasks();
  assert.deepEqual(notes.map(note => [note.title, note.payment_ref]), [['A refund marked as not sent is in Authorize.net', sale.ref]]);
  assert.match(notes[0].body, /\$21\.10 refund \(transaction 40088800030\).*payment history shows it now.*got the money twice/);
  // The pages still open with more given back than was paid.
  assert.equal((await call(owner, 'GET', '/v1/billing/transactions')).status, 200);
  assert.equal((await call(owner, 'GET', `/v1/pro-shop/sales/${sale.ref}`)).body.sale.leftCents, 0);
  assert.equal((await refund(sale.ref, 100)).body.error.code, 'refund_exceeds_original');
});

test('a refund staff marked as not sent and that the daily check saved first is not saved again by its notice', async () => {
  await allowRefunds();
  for (const [index, namesOurs] of [true, false].entries()) {
    const sale = await paidByCard();
    const claim = await deniedRefund(sale.ref, 610);
    const id = `4008880004${index}`;
    await pool.query('update payment_controls set check_returns = true');
    await pool.query('delete from payment_return_checks');
    gateway.batches = [{ batchId: `b${index}`, login: 'login-waunakee', settledAt: new Date(Date.now() - 1000).toISOString().slice(0, 19) + 'Z' }];
    gateway.transactions.set(id, {
      status: 'refundSettledSuccessfully', amount: '6.10', login: 'login-waunakee', refTransId: sale.transactionId, batchId: `b${index}`, invoice: namesOurs ? claim.invoice_number : undefined,
    });
    await checkReturnsForSchools(pool as any, ENV as any);
    assert.deepEqual((await wentBack(sale.ref)).map(row => [row.total_cents, row.gateway_trans_id]), [[-610, id]]);
    await effect('refund.created', id, { merchantReferenceId: claim.invoice_number, authAmount: 6.1, responseCode: 1 });
    await checkReturnsForSchools(pool as any, ENV as any);
    assert.deepEqual((await wentBack(sale.ref)).map(row => [row.total_cents, row.gateway_trans_id]), [[-610, id]]);
    assert.equal((await tasks()).filter(note => note.payment_ref === sale.ref && /marked as not sent/.test(note.title)).length, 1);
  }
});

test('a refund staff marked as not sent and that is held after all waits again, and is saved once it is approved', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  const claim = await deniedRefund(sale.ref, 610);
  const more = { merchantReferenceId: claim.invoice_number, authAmount: 6.1 };
  assert.equal(await effect('fraud.held', '40088800050', { ...more, responseCode: 4 }), 'our_own');
  assert.deepEqual((await toCheck()).map((row: any) => row.heldId), ['40088800050']);
  assert.match((await tasks())[0].body, /has not been sent to the family yet. Do not refund it again/);
  assert.equal((await refund(sale.ref, 610)).body.error.code, 'refund_waiting');
  assert.equal(await effect('fraud.approved', '40088800050', { ...more, responseCode: 1 }), 'settled');
  assert.deepEqual((await wentBack(sale.ref)).map(row => row.total_cents), [-610]);
});

test('a saved refund that is declined in Authorize.net becomes a staff note', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  const saved = await refund(sale.ref, 2110);
  assert.equal(await effect('fraud.declined', saved.body.transactionId), 'staff_note');
  assert.deepEqual((await tasks()).map(row => [row.title, row.payment_ref]), [['A refund was declined in Authorize.net', sale.ref]]);
});

test('a void made in Authorize.net is saved in the ledger once', async () => {
  const sale = await paidByCard();
  assert.equal(await effect('void.created', sale.transactionId), 'void_saved');
  assert.equal(await effect('void.created', sale.transactionId), 'confirmed');
  const back = (await pool.query(`select * from manual_payments where refund_of = $1`, [sale.ref])).rows;
  assert.deepEqual(back.map(row => [row.entry_type, row.total_cents, row.recorded_by]), [['void', -2110, 'authorize.net']]);
  // Somebody has to decide whether it is still owed.
  const [note, ...more] = await tasks();
  assert.deepEqual([note.title, note.member_id, note.payment_ref, more.length], ['A payment was voided in Authorize.net', MEMBER, sale.ref, 0]);
  assert.match(note.body, /\$21\.10.*Check whether it is still owed/);
});

test('a refund that is canceled in Authorize.net becomes a staff note, and the ledger is left alone', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  const saved = await refund(sale.ref, 2110);
  assert.equal(await effect('void.created', saved.body.transactionId), 'staff_note');
  assert.equal(await effect('void.created', saved.body.transactionId), 'staff_note');
  // Approved, but its ledger row is not saved yet.
  const other = await paidByCard();
  const unsaved = await refund(other.ref, 500);
  await pool.query('delete from manual_payments where refund_of = $1', [other.ref]);
  assert.equal(await effect('void.created', unsaved.body.transactionId), 'staff_note');
  const notes = await tasks();
  assert.deepEqual(notes.map(row => [row.title, row.payment_ref]), [['A refund was canceled in Authorize.net', sale.ref], ['A refund was canceled in Authorize.net', other.ref]]);
  assert.match(notes[0].body, /\$21\.10 refund.*did not get the money/);
  assert.match(notes[1].body, /\$5\.00 refund/);
  assert.equal(await count(`manual_payments where entry_type <> 'payment'`), 1);
});

test('an outside refund and a held payment become one staff note each, never a retry or a message', async () => {
  const sale = await paidByCard({ invoiceNumber: 'outside1' });
  assert.equal(await effect('refund.created', '40088800009', { invoiceNumber: 'outside1', authAmount: 5, responseCode: 1 }), 'staff_note');
  assert.equal(await effect('fraud.held', sale.transactionId), 'staff_note');
  assert.equal(await effect('fraud.held', sale.transactionId), 'staff_note');
  const open = await tasks();
  assert.deepEqual(open.map(row => [row.title, row.member_id, row.payment_ref]), [
    ['A refund was made in Authorize.net', MEMBER, sale.ref], ['A payment is on hold in Authorize.net', MEMBER, sale.ref]]);
  assert.equal(await count('billing_dunning') + gateway.emails.length + gateway.sent.length, 0);
  // Staff see the notes and close them. Who closed one is kept.
  const list = await call(desk, 'GET', '/v1/billing/payment-tasks');
  assert.deepEqual([list.body.tasks.length, list.body.tasks[0].memberName], [2, 'Riley Sample']);
  assert.equal((await call(desk, 'POST', `/v1/billing/payment-tasks/${open[0].id}/done`)).status, 200);
  assert.equal((await call(owner, 'POST', `/v1/billing/payment-tasks/${open[0].id}/done`)).status, 200);
  assert.equal((await call(desk, 'GET', '/v1/billing/payment-tasks')).body.tasks.length, 1);
  assert.equal((await tasks())[0].done_by, 'desk@example.test');
  assert.equal(await count(`audit_log where action = 'payment_task_done'`), 1);
});

test('a notice that failed halfway is done when it comes again, and a finished one is not', async () => {
  const sale = await paidByCard();
  let fail = true;
  const flaky = {
    query: (text: any, params?: any) => pool.query(text, params),
    connect: async () => {
      const client = await pool.connect();
      return {
        query: (text: string, params?: unknown[]) => fail && /set processed_at/.test(text) ? Promise.reject(new Error('connection reset')) : client.query(text, params as any[]),
        release: () => client.release(),
      };
    },
  };
  await assert.rejects(send('void.created', sale.transactionId, {}, { id: 'ntf-crash', db: flaky }), /connection reset/);
  // The ledger row and the stamp are saved together or not at all.
  assert.equal(await count(`manual_payments where entry_type = 'void'`), 0);
  fail = false;
  assert.equal((await send('void.created', sale.transactionId, {}, { id: 'ntf-crash', db: flaky })).body.effect, 'void_saved');
  assert.equal((await send('void.created', sale.transactionId, {}, { id: 'ntf-crash', db: flaky })).body.duplicate, true);
  const both = await Promise.all([1, 2].map(() => send('authcapture.created', sale.transactionId, {}, { id: 'ntf-twice' })));
  assert.deepEqual(both.map(answer => answer.body.duplicate).sort(), [false, true]);
  assert.equal(await count(`manual_payments where entry_type = 'void'`), 1);
  assert.equal((await pool.query(`select to_char(paid_on, 'YYYY-MM-DD') as day from manual_payments where entry_type = 'void'`)).rows[0].day, TODAY);
});

test('an unknown notice is kept and does nothing', async () => {
  const sale = await paidByCard();
  assert.equal(await effect('something.new', sale.transactionId), 'ignored_unknown');
  assert.equal(await count('billing_webhook_events where processed_at is not null'), 1);
});
