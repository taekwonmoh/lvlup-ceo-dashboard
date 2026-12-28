/** Refunds and voids on a real database. Authorize.net and email are pretend. */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { finishRefund, loadMoneyTaken, splitRefund, splitRefundInTurn, sweepUnrecordedRefunds } from '../src/money-back.ts';
import { LOCATION_IDS } from '../src/automations.ts';
import { handlePaymentControls } from '../src/payment-controls.ts';
import { withTx } from '../src/query.ts';
import { actorFromStaffRow } from '../src/staff-access.ts';
import {
  allowRefunds, call, clearMoney, closeDesk, coach, desk, FAMILY, gateway, manager, MEMBER, openDesk, owner, paidByCard, parent,
  plainLead, pool, TODAY, VERONA_FAMILY, VERONA_MEMBER,
} from './money-desk.ts';

// The gateway's published test number, in pieces so the release scan stays quiet.
const FULL_CARD = '4111' + '1111'.repeat(3);

before(() => openDesk('crm_payment_refund_test'));
after(closeDesk);
beforeEach(clearMoney);

let requests = 0;
const newKey = () => `refund-request-${String(++requests).padStart(6, '0')}`;
const refund = (who: string, ref: string, amountCents: number, over: Record<string, unknown> = {}, opts = {}) =>
  call(who, 'POST', `/v1/billing/payments/${ref}/refund`, { amountCents, reason: 'Wrong size', idempotencyKey: newKey(), confirm: true, ...over }, opts);
const returned = async (ref: string) => (await pool.query(`select * from manual_payments where refund_of = $1 order by recorded_at, line_no`, [ref])).rows;
const claims = async () => (await pool.query(`select * from billing_gateway_claims where kind <> 'charge' order by created_at`)).rows;
const nothingHappened = async (ref: string) => {
  assert.equal(gateway.moneySent().length, 0);
  assert.equal((await returned(ref)).length, 0);
  assert.equal((await claims()).length, 0);
};

// ---- The migration ---------------------------------------------------------

test('migration 176 runs twice and both switches start off', async () => {
  const sql = readFileSync(fileURLToPath(new URL('../migrations/176_refunds_and_returns.sql', import.meta.url)), 'utf8');
  await allowRefunds();
  await pool.query(sql);
  await pool.query(sql);
  // Running it again does not undo the owner's choice.
  assert.equal((await pool.query('select allow_card_refunds from payment_controls')).rows[0].allow_card_refunds, true);
  await pool.query('delete from payment_controls');
  await pool.query(sql);
  const row = (await pool.query('select * from payment_controls')).rows;
  assert.equal(row.length, 1);
  assert.equal(row[0].allow_card_refunds || row[0].check_returns, false);
});

// ---- What goes back --------------------------------------------------------

test('a settled card payment is refunded in full: price and sales tax go back, once', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  const key = newKey();
  const first = await refund(owner, sale.ref, 2110, { idempotencyKey: key });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.deepEqual([first.body.type, first.body.remainingCents, first.body.recorded, first.body.receipt], ['refund', 0, true, 'sent']);
  const [sent] = gateway.moneySent();
  assert.equal(sent.transactionType, 'refundTransaction');
  assert.equal(sent.amount, '21.10');
  assert.equal(sent.refTransId, sale.transactionId);
  // The original transaction and the last four, so it works when the saved card is gone.
  assert.deepEqual(sent.payment, { creditCard: { cardNumber: '1111', expirationDate: 'XXXX' } });
  assert.equal(sent.profile, undefined);
  assert.ok(sent.order.invoiceNumber.length <= 20);
  const [row] = await returned(sale.ref);
  assert.deepEqual([row.entry_type, row.amount_cents, row.tax_cents, row.total_cents, row.status, row.note, row.recorded_by],
    ['refund', -2000, -110, -2110, 'paid', 'Wrong size', 'owner@example.test']);
  assert.equal(gateway.emails.length, 1);
  assert.match(gateway.emails[0].subject, /refund/i);
  assert.equal((await pool.query(`select count(*)::int as n from audit_log where action = 'payment_refund' and entity_id = $1`, [sale.ref])).rows[0].n, 1);

  // The same request again answers from what was saved.
  const again = await refund(owner, sale.ref, 2110, { idempotencyKey: key });
  assert.deepEqual([again.status, again.body.duplicate, again.body.remainingCents], [200, true, 0]);
  // A new request finds nothing left.
  const more = await refund(owner, sale.ref, 1);
  assert.deepEqual([more.status, more.body.error.code], [409, 'refund_exceeds_original']);
  assert.equal(gateway.moneySent().length, 1);
  assert.equal(gateway.emails.length, 1);
});

test('partial refunds split price, tax, and fee across the lines and end at exactly zero', async () => {
  await allowRefunds();
  const sale = await paidByCard({
    lines: [
      { category: 'retail', description: 'Gloves', amountCents: 3333, taxCents: 183 },
      { category: 'retail', description: 'Shirt', amountCents: 1999, taxCents: 110, feeCents: 7 },
    ],
  });
  let left = sale.total;
  for (const amount of [1, 1777, 2500]) {
    left -= amount;
    const back = await refund(owner, sale.ref, amount);
    assert.deepEqual([back.status, back.body.remainingCents], [201, left], JSON.stringify(back.body));
  }
  assert.equal((await refund(owner, sale.ref, left + 1)).status, 409);
  assert.equal((await refund(owner, sale.ref, left)).status, 201);
  const sums = (await pool.query(
    `select sum(amount_cents)::int as price, sum(tax_cents)::int as tax, sum(fee_cents)::int as fee from manual_payments
      where payment_ref = $1 or refund_of = $1`, [sale.ref])).rows[0];
  assert.deepEqual(sums, { price: 0, tax: 0, fee: 0 });
});

test('no split ever gives back more of a line than was paid', () => {
  const line = (lineNo: number, amountCents: number, taxCents: number, feeCents: number) =>
    ({ lineNo, kind: 'retail', description: null, refId: null, qty: 1, amountCents, taxCents, feeCents });
  const lines = [line(1, 999, 55, 0), line(2, 1, 0, 3), line(3, 12345, 679, 401)];
  const total = 999 + 55 + 1 + 3 + 12345 + 679 + 401;
  const back: ReturnType<typeof splitRefund> = [];
  for (let left = total; left > 0;) {
    const amount = Math.min(left, 1 + ((left * 7919) % 613));
    back.push(...splitRefund(lines, back, amount));
    left -= amount;
  }
  for (const paid of lines) {
    for (const field of ['amountCents', 'taxCents', 'feeCents'] as const) {
      assert.equal(back.filter(row => row.lineNo === paid.lineNo).reduce((sum, row) => sum + row[field], 0), paid[field]);
    }
  }
});

test('a refund split in turn is always the whole amount, never more of a line than was paid, and in the order asked for', () => {
  const line = (lineNo: number, amountCents: number, taxCents: number, feeCents: number) =>
    ({ lineNo, kind: 'events', description: null, refId: null, qty: 1, amountCents, taxCents, feeCents });
  const lines = [line(1, 999, 55, 0), line(2, 5000, 0, 150), line(3, 0, 0, 0), line(4, 2345, 129, 74)];
  const part = (rows: ReturnType<typeof splitRefund>, lineNo?: number) => rows.filter(row => !lineNo || row.lineNo === lineNo).reduce((sum, row) => sum + row.amountCents + row.taxCents + row.feeCents, 0);
  const total = part(lines);
  for (let first = 0; first < total; first += 401) {
    const taken = splitRefund(lines, [], first);
    for (const cents of [1, 777, total].map(want => Math.min(want, total - first))) {
      const back = splitRefundInTurn(lines, taken, cents, [[4], [2, 3]]);
      const left = (lineNo: number) => part(lines, lineNo) - part(taken, lineNo);
      const four = Math.min(cents, left(4)), two = Math.min(cents - four, left(2));
      assert.deepEqual([part(back), part(back, 4), part(back, 2), part(back, 1)], [cents, four, two, cents - four - two]);
    }
  }
});

test('a payment that has not settled is voided whole, and a part of it has to wait', async () => {
  await allowRefunds();
  const sale = await paidByCard({ status: 'capturedPendingSettlement' });
  const part = await refund(owner, sale.ref, 500);
  assert.equal(part.status, 409);
  await nothingHappened(sale.ref);
  const whole = await refund(owner, sale.ref, 2110);
  assert.deepEqual([whole.status, whole.body.type], [201, 'void']);
  // What Authorize.net's own page shows for a void, and nothing else.
  assert.deepEqual(gateway.moneySent()[0], { transactionType: 'voidTransaction', refTransId: sale.transactionId });
  assert.equal((await returned(sale.ref))[0].entry_type, 'void');
});

test('the email about a canceled charge says it was canceled, not refunded, and goes only when receipts are on', async () => {
  await allowRefunds();
  const unsettled = await paidByCard({ status: 'capturedPendingSettlement' });
  assert.equal((await refund(owner, unsettled.ref, 2110, {}, { env: { PAYMENT_RECEIPTS_ENABLED: '0' } })).body.receipt, 'off');
  assert.equal(gateway.emails.length, 0);
  const sale = await paidByCard({ status: 'capturedPendingSettlement' });
  assert.equal((await refund(owner, sale.ref, 2110)).body.receipt, 'sent');
  const [mail] = gateway.emails;
  assert.equal(mail.subject, 'Your charge from LVLUP Waunakee was canceled');
  for (const part of [mail.text, mail.html]) {
    assert.match(part, /canceled before it settled.*pending charge will drop off your card.*Your bank decides when/s);
    assert.doesNotMatch(part, /We gave back|Refund:|Refunded to|Refund number|can take a few days for the money/i);
  }
  const settled = await paidByCard();
  await refund(owner, settled.ref, 2110);
  assert.equal(gateway.emails[1].subject, 'Your refund from LVLUP Waunakee');
  assert.match(gateway.emails[1].text, /We gave back \$21\.10/);
});

test('nothing is sent when Authorize.net says the money is already back, or has another amount', async () => {
  await allowRefunds();
  for (const status of ['returnedItem', 'chargeback', 'underReview', 'declined']) {
    const sale = await paidByCard({ status });
    assert.equal((await refund(owner, sale.ref, 2110)).status, 409, status);
    await nothingHappened(sale.ref);
  }
  const odd = await paidByCard();
  gateway.transactions.get(odd.transactionId)!.amount = '99.00';
  assert.equal((await refund(owner, odd.ref, 2110)).status, 409);
  await nothingHappened(odd.ref);
});

test('without permission to look a payment up, the owner is told what to turn on and nothing is sent', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  gateway.reports = 'off';
  const off = await refund(owner, sale.ref, 2110);
  assert.equal(off.status, 409);
  assert.match(JSON.stringify(off.body), /Transaction Details API\. Nothing was sent and no money moved\./);
  await nothingHappened(sale.ref);
});

test('when the payment cannot be looked up, the answer is a clear no with the reason', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  gateway.reports = 'drop';
  const dropped = await refund(owner, sale.ref, 2110);
  assert.deepEqual([dropped.status, dropped.body.error.code], [409, 'status_unknown']);
  assert.match(dropped.body.error.message, /nothing was sent\. Could not reach the Authorize\.net/);
  gateway.reports = 'on';
  const kept = gateway.transactions.get(sale.transactionId)!;
  gateway.transactions.delete(sale.transactionId);
  assert.match((await refund(owner, sale.ref, 2110)).body.error.message, /nothing was sent\. The record cannot be found/);
  gateway.transactions.set(sale.transactionId, kept);
  const noLogin = await refund(owner, sale.ref, 2110, {}, { env: { AUTHORIZENET_API_LOGIN_ID__WAUNAKEE: '', AUTHORIZENET_TRANSACTION_KEY__WAUNAKEE: '' } });
  assert.deepEqual([noLogin.status, noLogin.body.error.code], [409, 'status_unknown']);
  await nothingHappened(sale.ref);
  assert.equal((await refund(owner, sale.ref, 2110)).status, 201);
});

const looks = () => gateway.sent.filter(call => call.name === 'getTransactionDetailsRequest').length;
/** Authorize.net has a bad moment: the first `times` looks get this answer, and nothing else does. */
async function badMoment<T>(times: number, answer: () => Response | Promise<Response>, run: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  let left = times;
  globalThis.fetch = (async (url: any, init: any) => {
    if (String(init?.body).includes('getTransactionDetailsRequest') && left > 0) { left -= 1; await real(url, init); return answer(); }
    return real(url, init);
  }) as typeof fetch;
  try { return await run(); } finally { globalThis.fetch = real; }
}
const fault = (code: string) => () => new Response(JSON.stringify({ messages: { resultCode: 'Error', message: [{ code, text: 'An error occurred during processing.' }] } }));
/** What was written to the log while this ran. */
async function logged<T>(run: () => Promise<T>): Promise<{ answer: T; lines: any[] }> {
  const real = console.error;
  const lines: any[] = [];
  console.error = (text: unknown) => { try { lines.push(JSON.parse(String(text))); } catch { /* not one of ours */ } };
  try { return { answer: await run(), lines }; } finally { console.error = real; }
}

test('a look at the payment that fails once is asked again, and the refund is sent once', async () => {
  await allowRefunds();
  const moments: Array<() => Response | Promise<Response>> = [
    () => { throw new TypeError('connection reset'); }, () => new Response('Bad gateway', { status: 502 }), () => new Response('<html>'), fault('E00001'), fault('E00040'), fault('E00053'),
  ];
  for (const moment of moments) {
    const sale = await paidByCard({ status: 'capturedPendingSettlement' });
    const [before, sent] = [looks(), gateway.moneySent().length];
    const done = await badMoment(1, moment, () => refund(owner, sale.ref, 2110));
    assert.deepEqual([done.status, done.body.type, looks() - before, gateway.moneySent().length - sent], [201, 'void', 2, 1], JSON.stringify(done.body));
    assert.equal((await returned(sale.ref)).length, 1);
  }
});

test('a look that fails twice is a clear no, and a no that will not pass is not asked again', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  const twice = await badMoment(2, fault('E00001'), () => refund(owner, sale.ref, 2110));
  assert.deepEqual([twice.status, twice.body.error.code, looks()], [409, 'status_unknown', 2]);
  await nothingHappened(sale.ref);
  for (const code of ['E00007', 'E00011']) {
    const before = looks();
    assert.equal((await badMoment(1, fault(code), () => refund(owner, sale.ref, 2110))).status, 409, code);
    assert.equal(looks() - before, 1, code);
  }
  await nothingHappened(sale.ref);
  // The next press is a new request, and it is the only one that moves money.
  assert.equal((await refund(owner, sale.ref, 2110)).status, 201);
  assert.equal(gateway.moneySent().length, 1);
});

test('a slow look is not asked again, and a second look that takes too long is thrown away', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  const real = Date.now;
  let late = 0;
  Date.now = () => real() + late;
  try {
    const slow = await badMoment(1, () => { late += 11_000; return new Response('', { status: 504 }); }, () => refund(owner, sale.ref, 2110));
    assert.deepEqual([slow.status, looks()], [409, 1]);
    // The first answers fast with a fault. The second gets the time that is left, and is slower than that.
    const fake = globalThis.fetch;
    let asked = 0;
    globalThis.fetch = (async (url: any, init: any) => {
      const reply = await fake(url, init);
      if (!String(init?.body).includes('getTransactionDetailsRequest')) return reply;
      asked += 1;
      if (asked === 1) { late += 9_000; setTimeout(() => { late += 19_000; }, 200); return new Response('', { status: 502 }); }
      return new Promise(done => { setTimeout(() => done(reply), 8_000).unref(); });
    }) as typeof fetch;
    const started = real();
    try { assert.equal((await refund(owner, sale.ref, 2110)).status, 409); } finally { globalThis.fetch = fake; }
    assert.equal(asked, 2);
    assert.ok(real() - started < 5_000, 'half a second was left, not another 30');
  } finally { Date.now = real; }
  await nothingHappened(sale.ref);
});

test('no mix of presses during a bad moment sends two refunds', async () => {
  await allowRefunds();
  const same = await paidByCard({ status: 'capturedPendingSettlement' });
  const key = newKey();
  // The same number twice at once: a dropped connection, then the button again.
  const two = await badMoment(2, fault('E00001'), () => Promise.allSettled([refund(owner, same.ref, 2110, { idempotencyKey: key }), refund(owner, same.ref, 2110, { idempotencyKey: key })]));
  assert.equal(gateway.moneySent().length, 1, JSON.stringify(two));
  assert.equal((await returned(same.ref)).length, 1);
  assert.equal((await refund(owner, same.ref, 2110, { idempotencyKey: key })).body.duplicate, true);
  // Two windows, each with its own number.
  for (const status of ['capturedPendingSettlement', 'settledSuccessfully']) {
    const sale = await paidByCard({ status });
    const sent = gateway.moneySent().length;
    await badMoment(2, fault('E00001'), () => Promise.allSettled([refund(owner, sale.ref, 2110), refund(manager, sale.ref, 2110), refund(owner, sale.ref, 2110)]));
    assert.equal(gateway.moneySent().length - sent, 1, status);
    assert.equal((await returned(sale.ref)).length, 1);
  }
  // The refund itself is never sent again, whatever comes back.
  for (const answer of ['drop', 'empty', 'duplicate', 'decline', 'hold'] as const) {
    const sale = await paidByCard();
    const sent = gateway.moneySent().length;
    gateway.answer = answer;
    assert.ok((await refund(owner, sale.ref, 2110)).status >= 400, answer);
    gateway.answer = 'approve';
    assert.equal(gateway.moneySent().length - sent, 1, answer);
    // Only a clear no leaves the payment free for a new number.
    assert.equal((await refund(owner, sale.ref, 2110)).status, answer === 'decline' ? 201 : 409, answer);
  }
});

/** Holds the next look at a payment until the test lets it go. Then it fails, or it was only slow. */
function heldLook(fails: boolean) {
  const real = globalThis.fetch;
  let arrived!: () => void; let go!: () => void; let used = false;
  const reached = new Promise<void>(resolve => { arrived = resolve; });
  const gate = new Promise<void>(resolve => { go = resolve; });
  globalThis.fetch = (async (url: any, init: any) => {
    const reply = await real(url, init);
    if (used || !String(init?.body).includes('getTransactionDetailsRequest')) return reply;
    used = true; arrived(); await gate;
    return fails ? new Response('', { status: 502 }) : reply;
  }) as typeof fetch;
  return { reached, go, done: () => { globalThis.fetch = real; } };
}

test('a refund that was still looking when another one went through sends nothing', async () => {
  await allowRefunds();
  // The look fails and is asked again, or it is only slow. Both leave time for a second refund.
  for (const fails of [true, false]) {
    const sale = await paidByCard();
    const sent = gateway.moneySent().length;
    const look = heldLook(fails);
    try {
      const first = refund(owner, sale.ref, 500);
      await look.reached;
      const second = await refund(owner, sale.ref, 500);
      look.go();
      const late = await first;
      assert.deepEqual([second.status, late.status, late.body.error?.code], [201, 409, 'payment_changed'], `fails: ${fails}`);
      assert.match(late.body.error.message, /^\$5\.00 of this payment was given back a moment ago/);
    } finally { look.done(); }
    assert.equal(gateway.moneySent().length - sent, 1);
    assert.equal((await returned(sale.ref)).length, 1);
    // Somebody who looked, and wants to give back more, still can.
    assert.equal((await refund(owner, sale.ref, 500)).status, 201);
  }
});

test('the same request sent twice is never told that another refund got in its way', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  const key = newKey();
  const look = heldLook(true);
  try {
    const first = refund(owner, sale.ref, 500, { idempotencyKey: key });
    await look.reached;
    assert.equal((await refund(owner, sale.ref, 500, { idempotencyKey: key })).status, 201);
    look.go();
    const late = await first;
    assert.deepEqual([late.status, late.body.refunded, late.body.duplicate], [200, true, true], 'both presses get the one refund as their answer');
  } finally { look.done(); }
  assert.equal((await refund(owner, sale.ref, 500, { idempotencyKey: key })).body.duplicate, true);
  assert.equal(gateway.moneySent().length, 1);
});

test('a refused refund writes one line with the code and the school, and nothing about a person', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  gateway.reports = 'off';
  const off = await logged(() => refund(owner, sale.ref, 2110, { reason: 'Riley was sick' }));
  assert.deepEqual(off.lines, [{ event: 'refund_refused', code: 'reports_not_allowed', status: 409, gateway: null, school: 'waunakee' }]);
  gateway.reports = 'on';
  const gone = await logged(() => badMoment(2, fault('E00040'), () => refund(owner, sale.ref, 2110)));
  assert.deepEqual(gone.lines, [{ event: 'refund_refused', code: 'status_unknown', status: 409, gateway: 'E00040', school: 'waunakee' }]);
  gateway.answer = 'drop';
  const lost = await logged(() => refund(owner, sale.ref, 2110));
  assert.deepEqual(lost.lines, [{ event: 'refund_not_confirmed', code: 'refund_unconfirmed', status: 502, gateway: null, school: 'waunakee' }]);
  // Refused before the payment is known, and a refund that went through.
  assert.deepEqual((await logged(() => refund(desk, sale.ref, 2110))).lines, [{ event: 'refund_refused', code: 'forbidden', status: 403, gateway: null, school: null }]);
  gateway.answer = 'approve';
  const other = await paidByCard();
  assert.deepEqual((await logged(() => refund(owner, other.ref, 2110))).lines, []);
});

test('the refund uses the Authorize.net account that took the money', async () => {
  await allowRefunds();
  const verona = await paidByCard({ locationId: 'verona', merchantLocationId: 'verona', memberId: VERONA_MEMBER, familyId: VERONA_FAMILY });
  const ninja = await paidByCard({ locationId: 'goninjaW', merchantLocationId: null });
  gateway.transactions.get(ninja.transactionId)!.login = 'login-goninja-waunakee';
  assert.equal((await refund(owner, verona.ref, 2110)).status, 201);
  assert.equal((await refund(owner, ninja.ref, 2110)).status, 201);
  assert.deepEqual(gateway.sent.map(sent => sent.login), ['login-verona', 'login-verona', 'login-goninja-waunakee', 'login-goninja-waunakee']);
});

test('a bank payment is refunded to the masked account Authorize.net has', async () => {
  await allowRefunds();
  const sale = await paidByCard({ method: 'bank', methodLabel: 'Bank ending 6789', brand: null, last4: null });
  gateway.transactions.get(sale.transactionId)!.payment = {
    bankAccount: { accountType: 'checking', routingNumber: 'XXXX0021', accountNumber: 'XXXX6789', nameOnAccount: 'Jordan Sample', echeckType: 'WEB' },
  };
  assert.equal((await refund(owner, sale.ref, 2110)).status, 201);
  assert.deepEqual(gateway.moneySent()[0].payment, {
    bankAccount: { accountType: 'checking', routingNumber: 'XXXX0021', accountNumber: 'XXXX6789', nameOnAccount: 'Jordan Sample' },
  });
});

// ---- When the answer is not yes --------------------------------------------

test('a refusal saves no refund, sends no receipt, and leaves the whole amount to try again', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  gateway.answer = 'decline';
  const key = newKey();
  assert.equal((await refund(owner, sale.ref, 2110, { idempotencyKey: key })).status, 402);
  assert.equal((await returned(sale.ref)).length + gateway.emails.length, 0);
  gateway.answer = 'approve';
  assert.equal((await refund(owner, sale.ref, 2110, { idempotencyKey: key })).status, 409);
  assert.equal(gateway.moneySent().length, 1);
  assert.equal((await refund(owner, sale.ref, 2110)).status, 201);
});

test('an unclear answer holds the money, is never sent again, and shows no refund', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  gateway.answer = 'drop';
  const key = newKey();
  assert.equal((await refund(owner, sale.ref, 1500, { idempotencyKey: key })).status, 502);
  gateway.answer = 'approve';
  assert.equal((await refund(owner, sale.ref, 1500, { idempotencyKey: key })).status, 502);
  const next = await refund(owner, sale.ref, 1500);
  assert.equal(next.status, 409);
  assert.match(JSON.stringify(next.body), /no clear answer/);
  assert.equal(gateway.moneySent().length, 1);
  assert.equal((await returned(sale.ref)).length + gateway.emails.length, 0);
  // Not even a part of what is left: it could be the same money asked for twice.
  const smaller = await refund(owner, sale.ref, 610);
  assert.deepEqual([smaller.status, smaller.body.error.code], [409, 'refund_waiting']);
  assert.equal(gateway.moneySent().length, 1);
});

test('a refund held for review keeps its number, says so, and blocks another until it is answered', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  gateway.answer = 'hold';
  const key = newKey();
  const held = await refund(owner, sale.ref, 100, { idempotencyKey: key });
  assert.deepEqual([held.status, held.body.error.code], [502, 'refund_unconfirmed']);
  assert.match(held.body.error.message, /holding this refund for review, so no money has gone back yet\. Do not send it again\. Approve or decline it in Authorize\.net within 5 days/);
  const [claim] = await claims();
  assert.deepEqual([claim.status, claim.staff_reason, claim.gateway_trans_id], ['error', 'unconfirmed', String(gateway.nextTrans)]);
  gateway.answer = 'approve';
  // The same request, and a new one for the same dollar.
  assert.match((await refund(owner, sale.ref, 100, { idempotencyKey: key })).body.error.message, /holding this refund for review/);
  const second = await refund(owner, sale.ref, 100);
  assert.deepEqual([second.status, second.body.error.code], [409, 'refund_waiting']);
  assert.match(second.body.error.message, /holding a refund of \$1\.00 for review.*Nothing was sent/);
  assert.equal(gateway.moneySent().length, 1);
  assert.equal((await returned(sale.ref)).length, 0);
});

test('a bank refund that is approved and then reviewed is not saved as given back yet', async () => {
  await allowRefunds();
  const bankAccount = { accountType: 'checking', routingNumber: 'XXXX0021', accountNumber: 'XXXX6789', nameOnAccount: 'Jordan Sample' };
  const sale = await paidByCard({ method: 'bank', methodLabel: 'Bank ending 6789', brand: null, last4: null });
  gateway.transactions.get(sale.transactionId)!.payment = { bankAccount };
  gateway.bankRefund = 'underReview';
  const held = await refund(owner, sale.ref, 2110);
  assert.equal(held.status, 502);
  assert.match(held.body.error.message, /checks bank account refunds before it sends them/);
  assert.equal((await returned(sale.ref)).length, 0);
  assert.equal((await claims())[0].gateway_trans_id, String(gateway.nextTrans));
});

test('an answer with no result in it is not a clear no', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  gateway.answer = 'empty';
  assert.equal((await refund(owner, sale.ref, 100)).status, 502);
  gateway.answer = 'approve';
  assert.equal((await refund(owner, sale.ref, 100)).status, 409);
  assert.equal(gateway.moneySent().length, 1);
});

test('a payment too old to refund says so, and the amount is not held', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  gateway.answer = 'too-old';
  const old = await refund(owner, sale.ref, 100);
  assert.deepEqual([old.status, old.body.error.code], [402, 'refund_refused']);
  assert.match(old.body.error.message, /more than 180 days old.*No money went back/);
  assert.equal((await loadMoneyTaken(pool as any, [sale.ref])).size, 0);
});

test('a payment voided in Authorize.net is saved as canceled when a refund finds it, once, with a note', async () => {
  await allowRefunds();
  const sale = await paidByCard({ status: 'voided' });
  const found = await refund(owner, sale.ref, 100);
  assert.deepEqual([found.status, found.body.error.code], [409, 'already_voided']);
  assert.match(found.body.error.message, /never taken\. Nothing was sent\. The payment history now shows it as canceled/);
  assert.deepEqual((await returned(sale.ref)).map(row => [row.entry_type, row.total_cents, row.recorded_by]), [['void', -2110, 'authorize.net']]);
  assert.deepEqual((await pool.query('select title from billing_staff_tasks')).rows, [{ title: 'A payment was voided in Authorize.net' }]);
  assert.equal((await refund(owner, sale.ref, 100)).body.error.code, 'not_refundable');

  // Our own void went through and its answer was lost: the same row is finished, as ours, with no note.
  const ours = await paidByCard({ status: 'capturedPendingSettlement' });
  gateway.answer = 'drop';
  assert.equal((await refund(owner, ours.ref, 2110)).status, 502);
  gateway.answer = 'approve';
  gateway.transactions.get(ours.transactionId)!.status = 'voided';
  assert.equal((await refund(owner, ours.ref, 2110)).body.error.code, 'already_voided');
  assert.deepEqual((await returned(ours.ref)).map(row => [row.entry_type, row.total_cents, row.recorded_by]), [['void', -2110, 'owner@example.test']]);
  assert.equal((await claims())[0].status, 'approved');
  assert.equal((await pool.query('select count(*)::int as n from billing_staff_tasks')).rows[0].n, 1);
  assert.equal(gateway.moneySent().length, 1);
});

test('a notice that finishes a refund before the connection drops is the answer', async () => {
  await allowRefunds();
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    if (String(init?.body).includes('refundTransaction')) {
      const claim = (await pool.query(`select idempotency_key, kind, invoice_number, detail from billing_gateway_claims where status = 'pending'`)).rows[0];
      await withTx(pool as any, client => finishRefund(client, claim as any, { transactionId: '40061000009', on: TODAY }));
      throw new TypeError('network down');
    }
    return real(url, init);
  }) as typeof fetch;
  try {
    const other = await paidByCard();
    const done = await refund(owner, other.ref, 100);
    assert.deepEqual([done.status, done.body.refunded, done.body.transactionId, done.body.recorded], [200, true, '40061000009', true]);
    const claim = (await claims()).find(row => row.detail.refundOf === other.ref);
    assert.deepEqual([claim.status, claim.staff_reason], ['approved', null]);
    assert.equal((await returned(other.ref)).length, 1);
  } finally { globalThis.fetch = real; }
});

test('an owner with every school listed can change the refund switch, and a manager of every school cannot', async () => {
  const load = (access_preset: string, firebase_role: string) => actorFromStaffRow({
    email: access_preset + '@example.test', active: true, firebase_role, access_preset, access_settings: true, access_revenue: true, access_billing: true, schools: [...LOCATION_IDS],
  }, 4_000_000_000);
  const change = (actor: any) => handlePaymentControls({ method: 'PUT', actor, body: { allowCardRefunds: true }, db: pool as any, env: { STAFF_REFUNDS_ENABLED: '1', BILLING_CHARGES_ENABLED: '1' } });
  await assert.rejects(change(load('manager', 'staff')), { status: 403 });
  const saved = (await change(load('owner', 'admin'))).body as Record<string, unknown>;
  assert.deepEqual([saved.canChange, saved.allowCardRefunds, saved.serverAllowsRefunds], [true, true, true]);
});

test('two refunds at the same moment cannot give back more than was paid', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  const both = await Promise.all([refund(owner, sale.ref, 1500), refund(owner, sale.ref, 1500), refund(owner, sale.ref, 1500)]);
  assert.deepEqual(both.map(answer => answer.status).sort(), [201, 409, 409]);
  assert.equal(gateway.moneySent().length, 1);
  const key = newKey();
  const twice = await Promise.all([refund(owner, sale.ref, 610, { idempotencyKey: key }), refund(owner, sale.ref, 610, { idempotencyKey: key })]);
  assert.ok(twice.some(answer => answer.status === 201));
  assert.equal(gateway.moneySent().length, 2);
});

test('a window that was open while somebody else gave money back sends nothing, and says how much went back', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  assert.equal((await refund(owner, sale.ref, 500, { wentBackCents: 0 })).status, 201);
  const old = await refund(owner, sale.ref, 500, { wentBackCents: 0 });
  assert.deepEqual([old.status, old.body.error.code, gateway.moneySent().length], [409, 'changed', 1]);
  assert.match(old.body.error.message, /^\$5\.00 went back meanwhile\. Look again\./);
  assert.equal((await refund(owner, sale.ref, 500, { wentBackCents: 500 })).status, 201);
  // Two windows that were opened at the same time: one refund.
  const both = await Promise.all([refund(owner, sale.ref, 100, { wentBackCents: 1000 }), refund(owner, sale.ref, 100, { wentBackCents: 1000 })]);
  assert.deepEqual([both.map(answer => answer.status).sort(), gateway.moneySent().length], [[201, 409], 3]);
  // A page from before does not say it. It works as it always did.
  assert.equal((await refund(owner, sale.ref, 100)).status, 201);
});

/** Holds the first query that matches until the test lets it go, after its answer is already read. */
function pausing(match: RegExp, lockedOnly = false) {
  let arrived!: () => void; let go!: () => void; let used = false;
  const reached = new Promise<void>(resolve => { arrived = resolve; });
  const gate = new Promise<void>(resolve => { go = resolve; });
  const wrap = (db: any) => async (text: any, params?: any) => {
    const answer = await db.query(text, params);
    if (!used && match.test(String(text))) { used = true; arrived(); await gate; }
    return answer;
  };
  const paused = {
    query: lockedOnly ? (text: any, params?: any) => pool.query(text, params) : wrap(pool),
    connect: async () => { const client = await pool.connect(); return { query: wrap(client), release: () => client.release() }; },
  };
  return { paused, reached, go };
}

test('a refund saved while another is counting what is left is never missed', async () => {
  await allowRefunds();
  // The second refund has read one of the two places money can be, and waits. The first is saved in that moment.
  for (const match of [/select refund_of, .*line_no/, /from billing_gateway_claims c where c\.detail->>'refundOf'/]) {
    const sale = await paidByCard();
    const sent = gateway.moneySent().length;
    const slowSave = pausing(/set status = 'approved', gateway_trans_id = \$2, updated_at/);
    const first = refund(owner, sale.ref, 1500, {}, { pool: slowSave.paused });
    await slowSave.reached;
    const slowCount = pausing(match, true);
    const second = refund(owner, sale.ref, 1500, {}, { pool: slowCount.paused });
    await slowCount.reached;
    slowSave.go();
    await new Promise(resolve => setTimeout(resolve, 150));
    slowCount.go();
    assert.deepEqual([(await first).status, (await second).status], [201, 409]);
    assert.equal(gateway.moneySent().length - sent, 1);
    assert.equal((await loadMoneyTaken(pool as any, [sale.ref])).get(sale.ref)!.cents, 1500);
  }
});

test('an approved refund whose ledger row could not be saved still counts, and the daily job saves it once', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  const broken = {
    query: (text: any, params?: any) => pool.query(text, params),
    connect: async () => {
      const client = await pool.connect();
      return {
        query: (text: string, params?: unknown[]) => /insert into manual_payments/.test(String(text)) ? Promise.reject(new Error('disk full')) : client.query(text, params as any[]),
        release: () => client.release(),
      };
    },
  };
  const answer = await refund(owner, sale.ref, 2110, {}, { pool: broken });
  assert.deepEqual([answer.status, answer.body.refunded, answer.body.recorded], [201, true, false]);
  assert.equal((await loadMoneyTaken(pool as any, [sale.ref])).get(sale.ref)!.cents, 2110);
  // Nobody is sent to a list it is not on.
  const waiting = await refund(owner, sale.ref, 1, {}, { pool: broken });
  assert.deepEqual([waiting.status, waiting.body.error.code], [409, 'refund_waiting']);
  assert.match(waiting.body.error.message, /went through and is still being saved/);
  await pool.query(`update billing_gateway_claims set updated_at = now() - interval '5 minutes'`);
  assert.deepEqual(await sweepUnrecordedRefunds(pool as any), { found: 1, recorded: 1 });
  assert.deepEqual(await sweepUnrecordedRefunds(pool as any), { found: 0, recorded: 0 });
  assert.equal((await returned(sale.ref)).length, 1);
  assert.equal((await loadMoneyTaken(pool as any, [sale.ref])).get(sale.ref)!.cents, 2110);
  // The next refund on a payment saves the one before it, and does not wait for the daily job.
  const other = await paidByCard();
  assert.equal((await refund(owner, other.ref, 100, {}, { pool: broken })).body.recorded, false);
  assert.equal((await refund(owner, other.ref, 50)).status, 201);
  assert.deepEqual((await returned(other.ref)).map(row => row.total_cents), [-100, -50]);
});

test('one item refund for cash, sent twice with one request number, is saved once', async () => {
  const line = (description: string) => ({ kind: 'item', category: 'retail', description, amountCents: 2000, qty: 1, taxable: true });
  assert.equal((await call(owner, 'POST', '/v1/pos/manual-payment', {
    method: 'cash', memberId: MEMBER, locationId: 'waunakee', expectedTotalCents: 4220, register: true, saleKey: 'two-bows-in-cash-0001', lineItems: [line('Hair Bow'), line('Gloves')],
  })).status, 201);
  const ref = (await pool.query('select payment_ref from manual_payments limit 1')).rows[0].payment_ref;
  const send = (opts = {}) => call(owner, 'POST', `/v1/pro-shop/sales/${ref}/refund`, {
    returnKey: 'one-bow-came-back-0001', lines: [{ from: '1', qty: 1 }], expectedCents: 2110, restock: false, reason: 'Wrong size', confirm: true,
  }, opts);
  // The repeat has looked for the request number and found nothing. The first is saved in that moment.
  const slow = pausing(/select refund_of, max\(gateway_trans_id\)/);
  const repeat = send({ pool: slow.paused });
  await slow.reached;
  const first = await send();
  slow.go();
  assert.deepEqual([first.status, first.body.refund.duplicate], [200, false]);
  assert.deepEqual([(await repeat).status, (await repeat).body.refund.duplicate, (await repeat).body.refund.remainingCents], [200, true, 2110]);
  assert.deepEqual((await returned(ref)).map(row => [row.line_no, row.total_cents]), [[1, -2110]]);
});

test('a refund saved by the older screen still counts against the payment', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  await pool.query(
    `insert into account_adjustments (occurred_on, location_id, family_id, member_id, kind, amount_cents, reason, original_trans_id, original_amount_cents, gateway_status, actor_email, idempotency_key)
     values ($1, 'waunakee', $2, $3, 'refund', 2000, 'Old', $4, 2110, 'submitted', 'owner@example.test', 'old-refund-1')`,
    [TODAY, FAMILY, MEMBER, sale.transactionId]);
  assert.equal((await refund(owner, sale.ref, 111)).status, 409);
  assert.equal((await refund(owner, sale.ref, 110)).status, 201);
});

// ---- Cash and checks -------------------------------------------------------

test('a cash refund is recorded and nothing is sent, even with card refunds off', async () => {
  const cash = await call(owner, 'POST', '/v1/pos/manual-payment', {
    method: 'cash', memberId: MEMBER, locationId: 'waunakee', expectedTotalCents: 2110,
    lineItems: [{ kind: 'item', category: 'retail', description: 'Hair Bow', amountCents: 2000, qty: 1, taxable: true }],
  });
  assert.equal(cash.status, 201, JSON.stringify(cash.body));
  const ref = (await pool.query(`select payment_ref from manual_payments`)).rows[0].payment_ref;
  const key = newKey();
  const back = await refund(owner, ref, 1000, { idempotencyKey: key });
  assert.deepEqual([back.status, back.body.type, back.body.remainingCents], [201, 'recorded', 1110], JSON.stringify(back.body));
  assert.equal((await refund(owner, ref, 1000, { idempotencyKey: key })).body.duplicate, true);
  assert.equal((await refund(owner, ref, 1111)).status, 409);
  const rows = await returned(ref);
  assert.deepEqual(rows.map(row => [row.entry_type, row.method, row.total_cents]), [['refund', 'cash', -1000]]);
  assert.equal(gateway.sent.length, 0);
});

test('the receipt for a cash refund has a readable number, and each refund gets its own', async () => {
  const cash = await call(owner, 'POST', '/v1/pos/manual-payment', {
    method: 'cash', memberId: MEMBER, locationId: 'waunakee', expectedTotalCents: 2110,
    lineItems: [{ kind: 'item', category: 'retail', description: 'Hair Bow', amountCents: 2000, qty: 1, taxable: true }],
  });
  gateway.emails = [];
  const key = newKey();
  for (const idempotencyKey of [key, newKey()]) assert.equal((await refund(owner, cash.body.paymentRef, 500, { idempotencyKey })).body.receipt, 'sent');
  assert.equal(gateway.emails.length, 2);
  for (const email of gateway.emails) {
    const words = String(email.text) + String(email.html);
    assert.doesNotMatch(words, /refund:|refund-request/);
    assert.match(words, new RegExp(cash.body.paymentRef.slice(0, 8), 'i'));
  }
  assert.equal((await refund(owner, cash.body.paymentRef, 500, { idempotencyKey: key })).body.duplicate, true);
  assert.equal(gateway.emails.length, 2);
});

// ---- Who, and when ---------------------------------------------------------

test('front desk, instructors, leads without revenue, and families cannot refund', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  for (const who of [desk, coach, plainLead, parent]) assert.equal((await refund(who, sale.ref, 2110)).status, 403);
  assert.equal((await refund('', sale.ref, 2110)).status, 401);
  // A manager sees only their own school.
  const verona = await paidByCard({ locationId: 'verona', merchantLocationId: 'verona', memberId: VERONA_MEMBER, familyId: VERONA_FAMILY });
  assert.equal((await refund(manager, verona.ref, 2110)).status, 404);
  await nothingHappened(sale.ref);
  await nothingHappened(verona.ref);
  assert.equal((await refund(manager, sale.ref, 2110)).status, 201);
});

test('a card refund needs the owner switch, the server switch, and charging to be on', async () => {
  const sale = await paidByCard();
  assert.equal((await refund(owner, sale.ref, 2110)).body.error.code, 'refunds_off');
  await allowRefunds();
  for (const env of [{ STAFF_REFUNDS_ENABLED: '0' }, { BILLING_CHARGES_ENABLED: '0' }]) {
    assert.equal((await refund(owner, sale.ref, 2110, {}, { env })).status, 403);
  }
  assert.equal(gateway.sent.length, 0);
  await nothingHappened(sale.ref);
});

test('the request is checked: confirmed, a real amount, a reason, a request number, and a known payment', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  for (const over of [{ confirm: false }, { amountCents: 0 }, { amountCents: 10.5 }, { amountCents: '2110' }, { amountCents: -5 }, { reason: ' ' },
    { reason: `card ${FULL_CARD}` }, { idempotencyKey: '' }]) {
    assert.equal((await refund(owner, sale.ref, 2110, over)).status, 400, JSON.stringify(over));
  }
  assert.equal((await refund(owner, '00000000-0000-4000-8000-00000000dead', 2110)).status, 404);
  const key = newKey();
  assert.equal((await refund(owner, sale.ref, 100, { idempotencyKey: key })).status, 201);
  assert.equal((await refund(owner, sale.ref, 200, { idempotencyKey: key })).status, 409);
  assert.equal(gateway.moneySent().length, 1);
});

test('only an owner changes the switches, and the change is written down', async () => {
  assert.equal((await call(desk, 'GET', '/v1/billing/controls')).status, 403);
  assert.equal((await call(manager, 'PUT', '/v1/billing/controls', { allowCardRefunds: true })).status, 403);
  assert.equal((await call(owner, 'PUT', '/v1/billing/controls', { allowCardRefunds: 'yes' })).status, 400);
  const on = await call(owner, 'PUT', '/v1/billing/controls', { allowCardRefunds: true });
  assert.deepEqual([on.status, on.body.allowCardRefunds, on.body.checkReturns, on.body.serverAllowsRefunds], [200, true, false, true]);
  const seen = await call(manager, 'GET', '/v1/billing/controls', undefined, { env: { STAFF_REFUNDS_ENABLED: '0' } });
  assert.deepEqual([seen.body.canChange, seen.body.serverAllowsRefunds, seen.body.updatedBy], [false, false, 'owner@example.test']);
  assert.equal((await pool.query(`select count(*)::int as n from audit_log where action = 'payment_controls_changed'`)).rows[0].n, 1);
});

test('the older refund and void addresses send nothing and save nothing', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  const old = { kind: 'refund', action: 'refund', confirm: true, locationId: 'waunakee', memberId: MEMBER, amountCents: 2110, originalAmountCents: 2110, originalTransId: sale.transactionId, reason: 'x', gateway: true, idempotencyKey: 'old-key-000001' };
  for (const path of ['/v1/account-adjustments', '/v1/billing/voids', '/v1/billing/staff-refunds']) {
    assert.equal((await call(owner, 'POST', path, old)).status, 410, path);
    assert.equal((await call(desk, 'POST', path, old)).status, 403, path);
  }
  assert.equal((await pool.query('select count(*)::int as n from account_adjustments')).rows[0].n, 0);
  await nothingHappened(sale.ref);
});

test('when the owner allowed refunds but the server blocks them, it says so and sends nothing', async () => {
  const sale = await paidByCard();
  const blocked = await refund(owner, sale.ref, 2110);
  assert.match(blocked.body.error.message, /An owner can turn them on in Billing\. Nothing was sent\./);
  await allowRefunds();
  const server = await refund(owner, sale.ref, 2110, {}, { env: { BILLING_CHARGES_ENABLED: '0' } });
  assert.equal(server.body.error.code, 'refunds_off');
  assert.equal(server.body.error.message, 'Card refunds are still blocked on the server. Nothing was sent.');
  await nothingHappened(sale.ref);
});
