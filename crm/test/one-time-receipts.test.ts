/**
 * One-time purchases always email one receipt, by card, cash, or check, at every school, and so
 * does a refund. Nothing a family or a school sets turns it off. The card network and the
 * mail are fakes, and everyone here is invented.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sweepUnrecordedPayments } from '../src/payments-ledger.ts';
import { followUpDepsFromEnv } from '../src/payment-followup.ts';
import { loadPaidPayment } from '../src/money-back.ts';
import { emailRefundReceipt, emailSaleReceipt, sendLateSaleReceipts } from '../src/sale-receipt.ts';
import { chicagoToday } from '../src/dates.ts';
import { CrmError } from '../src/errors.ts';
import { addPaymentTask, closePaymentTask } from '../src/payment-tasks.ts';
import { allowRefunds, call, clearMoney, closeDesk, coach, desk, ENV, FAMILY, gateway, MEMBER, openDesk, owner, paidByCard, parent, pool, saveCard, TODAY, VERONA_MEMBER } from './money-desk.ts';
import { recordBounce } from './receipt-help.ts';

const BOW = { kind: 'item', category: 'retail', description: 'Hair Bow', amountCents: 2000, qty: 2, refId: 'hair-bow', taxable: true };
const deps = () => followUpDepsFromEnv({ ...ENV, RESEND_FROM_GONINJA: 'Go Ninja <desk@example.test>' } as any, pool as any);
const late = () => sendLateSaleReceipts(pool as any, deps());
const older = (minutes = 20) => pool.query(`update manual_payments set recorded_at = now() - make_interval(mins => $1)`, [minutes]);
const to = () => gateway.emails.map(mail => String([mail.to].flat()[0]));
const status = async (ref: string) => (await pool.query(`select receipt_status from manual_payments where payment_ref = $1 limit 1`, [ref])).rows[0].receipt_status;
const ask = (who: string, method: string, path: string, body?: unknown, opts = {}) =>
  call(who, method, path, body, opts).catch((err: any) => { if (!err.status) throw err; return { status: err.status as number, body: { error: { code: err.code } } as any }; });
const cash = (over: Record<string, unknown> = {}) => ask(owner, 'POST', '/v1/pos/manual-payment', {
  method: 'cash', register: true, memberId: MEMBER, locationId: 'waunakee', confirmDuplicate: true, expectedTotalCents: 4220, lineItems: [BOW], ...over,
});
let card = '';
let n = 0;
const charge = (over: Record<string, unknown> = {}, opts = {}) => ask(desk, 'POST', '/v1/pos/charge', {
  memberId: MEMBER, locationId: 'waunakee', paymentMethodId: card, idempotencyKey: `one-time-${String(++n).padStart(6, '0')}`, expectedTotalCents: 4220, lineItems: [BOW], ...over,
}, opts);
const emailIt = (who: string, ref: string, email = '', sendKey = `send-key-${++n}`) => ask(who, 'POST', `/v1/billing/payments/${ref}/receipt`, { sendKey, email });
const tasks = async () => (await pool.query(`select title, body from billing_staff_tasks order by created_at`)).rows;

before(async () => {
  await openDesk('crm_one_time_receipts');
  card = await saveCard(FAMILY, 'waunakee', '1');
  await pool.query(`insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes) values ('hair-bow', 'Hair Bow', 'lvlup', 'Apparel', 'Hair Bow', 2000, '{studio_pickup}')`);
});
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  await pool.query('truncate message_suppressions, transactional_messages, tuition_receipt_choices');
});

test('migration 195 runs twice, and a payment from before it is never emailed by itself', async () => {
  const sql = readFileSync(new URL('../migrations/195_tuition_receipt_choices.sql', import.meta.url), 'utf8');
  await pool.query(sql);
  const old = await paidByCard();
  await pool.query(`update manual_payments set receipt_status = 'before'`);
  await pool.query(sql);
  await older();
  assert.deepEqual([await status(old.ref), await late(), gateway.emails.length], ['before', { found: 0, sent: 0 }, 0]);
  // The desk can still send it.
  assert.deepEqual([(await emailIt(desk, old.ref)).body, to()], [{ receipt: 'sent' }, ['parent@example.test']]);
});

test('a card sale emails one itemized receipt to the paying parent, whatever the family or the school had set', async () => {
  await pool.query(`insert into payment_receipt_settings (location_id, email_receipts) values ('waunakee', false) on conflict (location_id) do update set email_receipts = false`);
  await pool.query(`insert into tuition_receipt_choices (email, wants, updated_by) values ('parent@example.test', false, 'test')`);
  await pool.query(`insert into message_suppressions (channel, address, reason) values ('email', 'parent@example.test', 'email_unsubscribe')`);
  const key = `one-time-retry-1`;
  const first = await charge({ idempotencyKey: key });
  assert.deepEqual([first.body.charged, first.body.receiptEmail], [true, 'sent'], JSON.stringify(first.body));
  const again = await charge({ idempotencyKey: key });
  assert.deepEqual([again.body.charged, again.body.receiptEmail, again.body.paymentRef], [true, 'sent', first.body.paymentRef]);
  await older();
  await late();
  assert.deepEqual(to(), ['parent@example.test']);
  assert.equal(gateway.emails[0].subject, 'Your receipt from LVLUP Waunakee');
  assert.equal(gateway.emails[0].text, [
    'Hi,', '', 'Thank you. We received your payment to LVLUP Waunakee.', '', 'Hair Bow x 2: $40.00', '', 'Subtotal: $40.00', 'Sales tax: $2.20', 'Total: $42.20', '',
    `Date: ${new Date(TODAY + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' })}`,
    'School: LVLUP Waunakee', 'Paid with: Visa ending in 1111', `Receipt number: ${first.body.invoiceNumber}`, '',
    'Questions? Call LVLUP Waunakee at (608) 850-7094. We are happy to help.',
  ].join('\n'));
});

test('cash and checks email too, a retry does not send a second, and a past-dated entry waits for the button', async () => {
  const saleKey = 'pos-11111111-1111-4111-8111-111111111111';
  const first = await cash({ saleKey });
  const again = await cash({ saleKey });
  assert.deepEqual([first.body.receiptEmail, again.body.receiptEmail, gateway.emails.length], ['sent', 'sent', 1], JSON.stringify([first.body, again.body]));
  assert.match(gateway.emails[0].text, /Paid with: Cash/);
  const check = await cash({ method: 'check', checkNumber: '1201', register: undefined });
  assert.deepEqual([check.body.receiptEmail, gateway.emails.length], ['sent', 2]);
  assert.match(gateway.emails[1].text, /Paid with: Check/);

  const past = await ask(owner, 'POST', '/v1/pos/manual-payment', {
    method: 'cash', memberId: MEMBER, locationId: 'waunakee', confirmDuplicate: true, paidOn: chicagoToday(new Date(Date.now() - 5 * 86400000)), lineItems: [{ category: 'retail', amountCents: 1500, description: 'Old belt' }],
  });
  assert.equal(past.status, 201, JSON.stringify(past.body));
  await older();
  await late();
  assert.equal(gateway.emails.length, 2);
  assert.equal((await emailIt(owner, past.body.paymentRef)).body.receipt, 'sent');
  assert.match(gateway.emails[2].text, /Old belt/);
});

test('all six schools send, each in its own name, and tuition paid once counts as a one-time purchase', async () => {
  const seen: string[] = [];
  for (const [locationId, merchantLocationId] of [['waunakee', 'waunakee'], ['eastmad', 'eastmad'], ['verona', 'verona'], ['deforest', 'deforest'], ['goninjaW', 'goninja_waunakee'], ['goninjaV', 'goninja_verona']]) {
    const sale = await paidByCard({ locationId, merchantLocationId, lines: [{ category: 'tuition', description: 'One year, paid once', amountCents: 120000, taxCents: 0 }] });
    assert.equal(await emailSaleReceipt(pool as any, deps(), sale.ref), 'sent', locationId);
    seen.push(gateway.emails.at(-1)!.text.match(/\n(?:School|Location): (.*)/)![1]);
  }
  assert.equal(new Set(seen).size, 6, seen.join());
  assert.match(gateway.emails.at(-1)!.text, /\nLocation: Go Ninja Verona\n[\s\S]*Questions\? Call Go Ninja Verona at \(608\) 602-4300\./);
  // A month of tuition taken at the desk is tuition, so it follows each parent's own choice.
  const month = await paidByCard({ lines: [{ category: 'tuition', description: 'January tuition', amountCents: 10000, taxCents: 0 }], periodOn: '2027-01-01' } as any);
  assert.equal(await emailSaleReceipt(pool as any, deps(), month.ref), 'not_asked');
  await pool.query(`insert into tuition_receipt_choices (email, wants, updated_by) values ('parent@example.test', true, 'test')`);
  assert.equal(await emailSaleReceipt(pool as any, deps(), month.ref), 'sent');
  assert.equal(gateway.emails.length, 7);
});

test('a guest or a family with no email: the desk is told, can type an address, and nothing is guessed', async () => {
  const guest = await cash({ memberId: undefined });
  assert.deepEqual([guest.body.receiptEmail, gateway.emails.length], ['no_email', 0]);
  assert.equal((await emailIt(desk, guest.body.paymentRef)).body.receipt, 'no_email');
  assert.equal((await emailIt(desk, guest.body.paymentRef, 'not an address')).status, 400);
  const key = 'send-key-same-1';
  for (const _ of [1, 2]) assert.equal((await emailIt(desk, guest.body.paymentRef, 'kim@example.test', key)).body.receipt, 'sent');
  assert.deepEqual([to(), await status(guest.body.paymentRef)], [['kim@example.test'], 'sent']);

  // Another parent is on file, but only the paying parent gets a bill or a receipt.
  await pool.query(`with g as (insert into guardians (email, first_name, last_name) values ('other-parent@example.test', 'Alex', 'Sample') returning id)
    insert into guardian_families (family_id, guardian_id, role) select $1, id, 'contact' from g on conflict do nothing`, [FAMILY]);
  await recordBounce(pool as any, 'parent@example.test');
  const sale = await charge();
  assert.deepEqual([sale.body.receiptEmail, gateway.emails.length], ['bounced', 1]);

  assert.equal((await emailIt(coach, sale.body.paymentRef)).status, 403);
  assert.equal((await emailIt(parent, sale.body.paymentRef)).status, 403);
  const verona = await paidByCard({ locationId: 'verona', merchantLocationId: 'verona', memberId: VERONA_MEMBER });
  assert.equal((await emailIt(desk, verona.ref)).status, 404);
});

test('a made-up address from the GymDesk load is never written to: the real payer is, or the desk is told', async () => {
  await allowRefunds();
  const payer = (await pool.query(`select g.id from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1 and g.email = 'parent@example.test'`, [FAMILY])).rows[0].id;
  // It sorts before the real one.
  const madeUp = (await pool.query(`with g as (insert into guardians (email, first_name, last_name) values ('gymdesk+hh-77-jordan-sample@placeholder.invalid', 'Jordan', 'Sample') returning id)
    insert into guardian_families (family_id, guardian_id, role) select $1, id, 'payer' from g returning guardian_id as id`, [FAMILY])).rows[0].id;
  try {
    const sale = await charge();
    assert.equal(sale.body.receiptEmail, 'sent');
    assert.equal((await ask(desk, 'GET', `/v1/pro-shop/sales/${sale.body.paymentRef}?locationId=waunakee`)).body.sale.email, 'parent@example.test');
    assert.equal((await emailIt(desk, sale.body.paymentRef)).body.receipt, 'sent');
    const back = { amountCents: 4220, reason: 'Wrong size', confirm: true };
    assert.equal((await ask(owner, 'POST', `/v1/billing/payments/${sale.body.paymentRef}/refund`, { ...back, idempotencyKey: 'refund-made-up-0001' })).body.receipt, 'sent');
    assert.deepEqual(to(), ['parent@example.test', 'parent@example.test', 'parent@example.test']);

    // Now it is the only paying parent. The other parent is not asked instead.
    await pool.query(`update guardian_families set role = 'contact' where guardian_id = $1`, [payer]);
    const only = await charge();
    assert.equal(only.body.receiptEmail, 'no_email');
    assert.equal((await ask(desk, 'GET', `/v1/pro-shop/sales/${only.body.paymentRef}?locationId=waunakee`)).body.sale.email, null);
    assert.equal((await emailIt(desk, only.body.paymentRef)).body.receipt, 'no_email');
    assert.equal((await ask(owner, 'POST', `/v1/billing/payments/${only.body.paymentRef}/refund`, { ...back, idempotencyKey: 'refund-made-up-0002' })).body.receipt, 'no_email');
    assert.equal(gateway.emails.length, 3);
  } finally {
    await pool.query(`delete from guardian_families where guardian_id = $1`, [madeUp]);
    await pool.query(`delete from guardians where id = $1`, [madeUp]);
    await pool.query(`update guardian_families set role = 'payer' where guardian_id = $1`, [payer]);
  }
});

test('the school’s own From address is enough to send', async () => {
  const env = { RESEND_FROM_LVLUP: '', RESEND_FROM_WAUNAKEE: 'LVLUP Waunakee <waunakee@example.test>' };
  const sale = await charge({}, { env });
  assert.equal(sale.body.receiptEmail, 'sent');
  assert.equal((await ask(desk, 'POST', `/v1/billing/payments/${sale.body.paymentRef}/receipt`, { sendKey: 'send-key-from-1' }, { env })).body.receipt, 'sent');
  assert.deepEqual(gateway.emails.map(mail => mail.from), [env.RESEND_FROM_WAUNAKEE, env.RESEND_FROM_WAUNAKEE]);
});

test('tuition paid by cash or check from the profile: paid once always emails, one month follows the parent’s choice', async () => {
  await allowRefunds();
  const profile = (over: Record<string, unknown>) => ask(owner, 'POST', '/v1/pos/manual-payment', {
    method: 'check', memberId: MEMBER, confirmDuplicate: true, lineItems: [{ category: 'tuition', description: 'One year', amountCents: 120000 }], ...over,
  });
  const once = await profile({ tuitionPaidOnce: true });
  assert.equal(once.body.receiptEmail, 'sent');
  assert.equal((await ask(owner, 'POST', `/v1/billing/payments/${once.body.paymentRef}/refund`, { amountCents: 120000, reason: 'Moved', confirm: true, idempotencyKey: 'refund-year-000001' })).body.receipt, 'sent');
  assert.equal((await profile({ method: 'cash', tuitionPaidOnce: false, lineItems: [{ category: 'tuition', description: 'January', amountCents: 10000 }] })).body.receiptEmail, 'not_asked');
  assert.equal(gateway.emails.length, 2);
});

test('a refund emails its own receipt, once, and says so when there was nobody to email', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  const body = { amountCents: 2110, reason: 'Wrong size', idempotencyKey: 'refund-one-time-0001', confirm: true };
  assert.equal((await ask(owner, 'POST', `/v1/billing/payments/${sale.ref}/refund`, body)).body.receipt, 'sent');
  await ask(owner, 'POST', `/v1/billing/payments/${sale.ref}/refund`, body);
  await older();
  await late();
  const mail = gateway.emails.filter(row => /refund/.test(row.subject));
  assert.equal(mail.length, 1);
  assert.equal(mail[0].subject, 'Your refund from LVLUP Waunakee');
  assert.equal(mail[0].text, [
    'Hi,', '', 'We gave back $21.10 from a payment to LVLUP Waunakee.', '', 'Refund: $21.10', 'For: Hair Bow', '', mail[0].text.match(/Date: .*/)![0], 'School: LVLUP Waunakee',
    'Refunded to: Visa ending in 1111', mail[0].text.match(/Refund number: .*/)![0], '', 'It can take a few days for the money to show on your card or bank account.', '',
    'Questions? Call LVLUP Waunakee at (608) 850-7094. We are happy to help.',
  ].join('\n'));
  // A copy of the first receipt, sent later, says what went back since.
  await emailIt(desk, sale.ref);
  assert.match(gateway.emails.at(-1)!.text, /Total: \$21\.10\nGiven back since then: \$21\.10/);

  const guest = await cash({ memberId: undefined });
  const back = await ask(owner, 'POST', `/v1/billing/payments/${guest.body.paymentRef}/refund`, { ...body, amountCents: 4220, idempotencyKey: 'refund-one-time-0002' });
  assert.deepEqual([back.status, back.body.receipt], [201, 'no_email']);
});

test('a payment saved with nobody at the desk gets its receipt from the morning job, and the desk is told when it cannot', async () => {
  const [known, unknown] = [await paidByCard(), await paidByCard({ memberId: null, familyId: null } as any)];
  assert.deepEqual(await late(), { found: 0, sent: 0 }, 'the desk may still be sending it');
  await older();
  assert.deepEqual(await late(), { found: 2, sent: 1 });
  assert.deepEqual(await late(), { found: 0, sent: 0 });
  assert.deepEqual([await status(known.ref), await status(unknown.ref), to()], ['sent', 'no_email', ['parent@example.test']]);
  const [task] = await tasks();
  assert.equal(task.title, 'A receipt could not be emailed');
  assert.match(task.body, /^\$21\.10 on .* There is no email on file\. Ask the family for an email that works\. Then find the payment in Billing, Transactions, press Email receipt, and type the new email\.$/);
});

/** Three requests that arrive together, while the mail service takes its time. */
const threeAtOnce = async <T>(request: () => Promise<T>) => { gateway.mailMs = 80; return Promise.all([1, 2, 3].map(request)); };

const all = ['sent', 'sent', 'sent'];

test('three at once: a cash sale at the register', async () => {
  const rows = await threeAtOnce(() => cash({ saleKey: 'pos-33333333-3333-4333-8333-333333333333' }));
  assert.equal(new Set(rows.map(row => row.body.paymentRef)).size, 1);
  assert.equal(gateway.emails.length, 1);
});

test('three at once: a one-off charge', async () => {
  const oneOff = { memberId: MEMBER, locationId: 'waunakee', paymentMethodId: card, category: 'private_lessons', description: 'Private lesson', amountCents: 5000, expectedTotalCents: 5145, idempotencyKey: 'one-charge-one-000001' };
  const rows = await threeAtOnce(() => ask(owner, 'POST', '/v1/billing/charges', oneOff));
  assert.ok(rows.some(row => row.body.charged), JSON.stringify(rows.map(row => row.body)));
  assert.deepEqual([gateway.moneySent().length, gateway.emails.length], [1, 1]);
});

test('three at once: tuition paid once', async () => {
  const year = await paidByCard({ lines: [{ category: 'tuition', description: 'One year, paid once', amountCents: 120000, taxCents: 0 }] });
  assert.deepEqual([await threeAtOnce(() => emailSaleReceipt(pool as any, deps(), year.ref)), gateway.emails.length], [all, 1]);
});

test('three at once: a refund', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  const paid = (await loadPaidPayment(pool as any, { paymentRef: sale.ref }))!;
  const back = { kind: 'refund' as const, amountCents: 2110, on: TODAY, invoiceNumber: null, claimKey: 'refund:at-once' };
  assert.deepEqual([await threeAtOnce(() => emailRefundReceipt(pool as any, deps(), paid, back)), gateway.emails.length], [all, 1]);
  const body = { amountCents: 2110, reason: 'Wrong size', idempotencyKey: 'refund-at-once-000001', confirm: true };
  await threeAtOnce(() => ask(owner, 'POST', `/v1/billing/payments/${sale.ref}/refund`, body));
  assert.equal(gateway.emails.length, 2);
});

for (const [where, path] of [['the sale at the register', 'pro-shop/sales'], ['Transactions', 'billing/payments']]) {
  test(`three at once: one press of Email receipt in ${where}, and a new press sends a new copy`, async () => {
    const sale = await paidByCard();
    const press = (sendKey: string) => ask(desk, 'POST', `/v1/${path}/${sale.ref}/receipt`, { sendKey, email: 'kim@example.test' });
    const rows = await threeAtOnce(() => press('button-key-0001'));
    assert.deepEqual([rows.map(row => row.body.receipt), gateway.emails.length], [all, 1]);
    assert.equal((await press('button-key-0002')).body.receipt, 'sent');
    assert.equal(gateway.emails.length, 2);
    assert.equal((await pool.query(`select 1 from transactional_messages where status = 'sending'`)).rowCount, 0);
  });
}

test('a request that stopped while it sent a receipt: the morning job sends it once, with the same key, and asks the desk when it is too old to tell', async () => {
  const [fresh, waiting, old] = [await paidByCard(), await paidByCard(), await paidByCard()];
  const stopped = () => new Promise<void>(resolve => { void emailSaleReceipt(pool as any, { ...deps(), emailSender: () => { resolve(); return new Promise(() => {}); } } as any, current); });
  let current = '';
  for (const sale of [fresh, waiting, old]) { current = sale.ref; await stopped(); }
  const claimed = (sale: { transactionId: string }, ago: string) => pool.query(
    `update transactional_messages set created_at = now() - $2::interval, taken_at = now() - $2::interval where status = 'sending' and idempotency_key = $1`, [`sale:${sale.transactionId}`, ago]);
  await older();
  await claimed(waiting, '16 hours');
  await claimed(old, '23 hours 56 minutes');
  await pool.query(`update manual_payments set recorded_at = now() where payment_ref = $1`, [fresh.ref]);
  assert.deepEqual(await late(), { found: 2, sent: 1 });
  assert.deepEqual([await status(fresh.ref), await status(waiting.ref), await status(old.ref)], [null, 'sent', 'not_sent']);
  assert.match(gateway.mailKeys[0], new RegExp(`^receipt:sale-${waiting.transactionId}:email-`), 'the mail service would refuse a second copy');
  const [task] = await tasks();
  assert.match(task.body, /The email may not have gone out\. To send the receipt/);
  assert.deepEqual([(await late()).sent, gateway.emails.length, (await tasks()).length], [0, 1, 1]);
});

test('a receipt the mail service was too busy for is tried again at once, and a lost answer never makes two', async () => {
  gateway.mail = ['busy', 'lost'];
  const sale = await charge();
  assert.deepEqual([sale.body.receiptEmail, gateway.emails.length], ['sent', 1]);
  // It says no to every try. The desk sees that.
  gateway.mail = ['busy', 'busy', 'busy'];
  const second = await cash();
  assert.deepEqual([second.body.receiptEmail, gateway.emails.length, (await tasks()).length], ['not_sent', 1, 0]);
  assert.equal((await pool.query(`select 1 from transactional_messages where status = 'sending'`)).rowCount, 0);
});

test('a task about a receipt closes when the desk emails it, and one that somebody closed stays closed', async () => {
  const guest = await paidByCard({ memberId: null, familyId: null } as any);
  await older();
  await late();
  const open = async () => (await pool.query(`select 1 from billing_staff_tasks where status = 'open'`)).rowCount;
  assert.equal(await open(), 1);
  await emailIt(desk, guest.ref, 'kim@example.test');
  assert.equal(await open(), 0);
  const task = { key: 'family-not-told:one', locationId: 'waunakee', memberId: null, title: 'Call', body: 'Please call.' };
  await addPaymentTask(pool as any, task);
  await closePaymentTask(pool as any, task.key);
  assert.equal(await addPaymentTask(pool as any, task), true, 'it closed by itself, and there is something new to tell');
  await pool.query(`update billing_staff_tasks set status = 'done', done_by = 'desk@example.test'`);
  assert.equal(await addPaymentTask(pool as any, task), false);
});

test('nothing is sent while receipt emails are off, and nothing is sent for it later', async () => {
  const off = { env: { PAYMENT_RECEIPTS_ENABLED: '0' } };
  const sale = await charge({}, off);
  assert.deepEqual([sale.body.charged, sale.body.receiptEmail, await status(sale.body.paymentRef)], [true, 'off', 'off']);
  await sweepUnrecordedPayments(pool as any);
  await older();
  await late();
  assert.equal(gateway.emails.length + (await tasks()).length, 0);
  const list = async (opts = {}) => (await ask(desk, 'GET', `/v1/billing/transactions?memberId=${MEMBER}`, undefined, opts)).body.transactions.map((row: any) => row.canEmail);
  assert.deepEqual([await list(), await list(off)], [[true], [false]]);
});

/** Two parents of one family, and both asked for tuition receipts. */
async function twoParents() {
  await pool.query(`with g as (insert into guardians (email, first_name, last_name)
      select 'alex@example.test', 'Alex', 'Sample' where not exists (select 1 from guardians where email = 'alex@example.test') returning id)
    insert into guardian_families (family_id, guardian_id, role) select $1, id, 'contact' from g`, [FAMILY]);
  await pool.query(`insert into tuition_receipt_choices (email, wants, updated_by) values ('parent@example.test', true, 'test'), ('alex@example.test', true, 'test')`);
}
const month = (over = {}) => paidByCard({ lines: [{ category: 'tuition', description: 'January tuition', amountCents: 10000, taxCents: 0 }], periodOn: '2027-01-01', ...over } as any);
const openTasks = async () => (await pool.query(`select title, body from billing_staff_tasks where status = 'open' order by title`)).rows;
const refundStatus = async () => (await pool.query(`select receipt_status from manual_payments where entry_type in ('refund', 'void')`)).rows[0].receipt_status;
/** The mail service says no to every try for these addresses. */
const noTo = (...addresses: string[]) => {
  const real = deps();
  const tried: string[] = [];
  return Object.assign({
    ...real, retryWaits: [1, 1],
    emailSender: async (mail: any) => {
      const address = String([mail.to].flat()[0]);
      tried.push(`${address} ${mail.idempotencyKey}`);
      if (addresses.includes(address)) throw new CrmError(502, 'email_provider_error', 'No.', { providerStatus: 429, providerCode: 'daily_quota_exceeded' });
      return real.emailSender!(mail);
    },
  }, { tried }) as any;
};

test('a month of tuition at the desk, two parents asked, one send fails: that parent gets it from the next morning job, with the same key, and nobody gets two', async () => {
  await twoParents();
  const sale = await month();
  const mail = noTo('alex@example.test');
  assert.equal(await emailSaleReceipt(pool as any, mail, sale.ref), 'part_sent');
  assert.deepEqual([to(), await status(sale.ref)], [['parent@example.test'], null]);
  await older();
  assert.deepEqual(await late(), { found: 1, sent: 1 });
  assert.deepEqual(to(), ['parent@example.test', 'alex@example.test']);
  assert.equal(mail.tried.find((line: string) => line.startsWith('alex')), `alex@example.test ${gateway.mailKeys[1]}`);
  assert.deepEqual([await late(), await status(sale.ref), await tasks()], [{ found: 0, sent: 0 }, 'sent', []]);
});

test('a parent the morning job cannot reach either: one task names that parent, and it closes when the desk emails them', async () => {
  await twoParents();
  const sale = await month();
  await recordBounce(pool, 'alex@example.test');
  assert.equal(await emailSaleReceipt(pool as any, deps(), sale.ref), 'part_sent');
  await older();
  await late();
  await late();
  assert.deepEqual([to(), await status(sale.ref)], [['parent@example.test'], 'part_sent']);
  const [task, ...more] = await openTasks();
  assert.equal(more.length, 0);
  assert.equal(task.title, 'A receipt could not be emailed to Alex');
  assert.match(task.body, /^\$100\.00 on [\d-]+\. Alex \(alex@example\.test\) asked for tuition receipts\. That address does not work\. Ask this parent for an email that works, and change it on the profile, so the next receipts arrive\. To send this one, find the payment in Billing, Transactions, press Email receipt, and type the new email\. Then press Done here\.$/);
  await emailIt(desk, sale.ref);
  assert.equal((await openTasks()).length, 1, 'a copy to the other parent does not solve it');
  await pool.query('truncate message_suppressions');
  await emailIt(desk, sale.ref, 'alex@example.test');
  assert.equal((await openTasks()).length, 0);
});

test('both parents missed it: the desk is told, and the morning job sends both, or names both', async () => {
  await twoParents();
  const [first, second] = [await month(), await month()];
  const none = noTo('alex@example.test', 'parent@example.test');
  for (const sale of [first, second]) assert.equal(await emailSaleReceipt(pool as any, none, sale.ref), 'not_sent');
  await older();
  await pool.query(`update manual_payments set recorded_at = now() where payment_ref = $1`, [second.ref]);
  assert.deepEqual(await late(), { found: 1, sent: 1 });
  assert.deepEqual([to().sort(), await tasks()], [['alex@example.test', 'parent@example.test'], []]);
  await older();
  await sendLateSaleReceipts(pool as any, none);
  assert.deepEqual((await openTasks()).map(row => row.title), ['A receipt could not be emailed to Alex', 'A receipt could not be emailed to Jordan']);
  assert.equal(await status(second.ref), 'not_sent');
});

test('the desk emails the parent who missed it before morning: the morning job does not send that parent a second one, and still looks after the other', async () => {
  await twoParents();
  const sale = await month();
  assert.equal(await emailSaleReceipt(pool as any, noTo('alex@example.test', 'parent@example.test'), sale.ref), 'not_sent');
  assert.equal((await emailIt(desk, sale.ref, 'alex@example.test')).body.receipt, 'sent');
  await older();
  await late();
  assert.deepEqual([to(), await status(sale.ref)], [['alex@example.test', 'parent@example.test'], 'sent']);
  // The message list shows what went out, and nothing else.
  const shown = (await ask(owner, 'GET', '/v1/messages/history')).body.items;
  assert.equal(shown.filter((row: any) => row.id.startsWith('tx:') && row.status === 'sent').length, 2);
});

test('a tuition refund, two parents asked, one send fails: the same, and a repeated request says what really happened', async () => {
  await allowRefunds();
  await twoParents();
  const sale = await month();
  await pool.query(`update manual_payments set receipt_status = 'sent'`);
  const paid = (await loadPaidPayment(pool as any, { paymentRef: sale.ref }))!;
  const body = { amountCents: 10000, reason: 'Moved away', idempotencyKey: 'refund-two-parents-01', confirm: true };
  gateway.mail = ['busy', 'busy', 'busy'];
  const first = await ask(owner, 'POST', `/v1/billing/payments/${sale.ref}/refund`, body);
  assert.deepEqual([first.status, first.body.receipt, to(), await refundStatus()], [201, 'part_sent', ['parent@example.test'], null], JSON.stringify(first.body));
  const again = await ask(owner, 'POST', `/v1/billing/payments/${sale.ref}/refund`, body);
  assert.deepEqual([again.body.duplicate, again.body.receipt], [true, 'sending'], 'the morning job still has one to send');
  await older();
  await pool.query(`update billing_gateway_claims set created_at = now() - interval '20 minutes'`);
  await late();
  assert.deepEqual([to(), await refundStatus(), await tasks()], [['parent@example.test', 'alex@example.test'], 'sent', []]);
  assert.equal((await ask(owner, 'POST', `/v1/billing/payments/${sale.ref}/refund`, body)).body.receipt, 'sent');

  // The morning job cannot either.
  const back = { kind: 'refund' as const, amountCents: 10000, on: TODAY, invoiceNumber: null, claimKey: 'refund:two-parents-two' };
  await pool.query(`update manual_payments set claim_key = $1, receipt_status = null where entry_type in ('refund', 'void')`, [back.claimKey]);
  const no = noTo('alex@example.test');
  assert.equal(await emailRefundReceipt(pool as any, no, paid, back), 'part_sent');
  await sendLateSaleReceipts(pool as any, no);
  assert.deepEqual([(await openTasks()).map(row => row.title), await refundStatus()], [['A refund receipt could not be emailed to Alex'], 'part_sent']);
});

test('a repeated refund request returns the saved receipt status, whatever it was', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  const refund = (key: string) => ask(owner, 'POST', `/v1/billing/payments/${sale.ref}/refund`, { amountCents: 500, reason: 'Wrong size', idempotencyKey: key, confirm: true });
  const saved = async (key: string) => { const [first, again] = [await refund(key), await refund(key)]; return [first.body.receipt, again.body.receipt, again.body.duplicate]; };
  assert.deepEqual(await saved('refund-again-sent-01'), ['sent', 'sent', true]);
  gateway.mail = ['busy', 'busy', 'busy'];
  assert.deepEqual(await saved('refund-again-busy-01'), ['not_sent', 'not_sent', true]);
  await recordBounce(pool, 'parent@example.test');
  assert.deepEqual(await saved('refund-again-back-01'), ['bounced', 'bounced', true]);
});

/** The same database, gone at the n-th thing the morning job asks of it. */
const stopsAt = (n: number) => { let asked = 0; return { get asked() { return asked; }, query: (...args: any[]) => { if (++asked >= n) throw new Error('stopped'); return (pool as any).query(...args); } }; };

test('the morning job stops at any step: the next morning still leaves one task for each receipt nobody got, and sends none twice', async () => {
  await twoParents();
  for (const refund of [false, true]) {
    for (let step = 1, over = false; !over; step += 1) {
      await clearMoney();
      await allowRefunds();
      await pool.query('truncate transactional_messages, message_suppressions');
      await recordBounce(pool, 'alex@example.test');
      const sale = await month();
      if (refund) {
        await pool.query(`update manual_payments set receipt_status = 'sent'`);
        const back = await ask(owner, 'POST', `/v1/billing/payments/${sale.ref}/refund`, { amountCents: 10000, reason: 'Moved away', idempotencyKey: `refund-stopped-${String(step).padStart(4, '0')}`, confirm: true });
        assert.equal(back.body.receipt, 'part_sent', JSON.stringify(back.body));
        await pool.query(`update billing_gateway_claims set created_at = now() - interval '20 minutes'`);
      }
      await older();
      over = await sendLateSaleReceipts(stopsAt(step) as any, deps()).then(() => true, () => false);
      // The next two mornings. A send that was cut off is let go after some minutes.
      for (const _ of [1, 2]) {
        await pool.query(`update transactional_messages set created_at = created_at - interval '10 minutes', taken_at = taken_at - interval '10 minutes' where status = 'sending'`);
        await late();
      }
      assert.deepEqual([to(), (await openTasks()).map(row => row.title)], [['parent@example.test'], [`A ${refund ? 'refund ' : ''}receipt could not be emailed to Alex`]], `stopped at step ${step}`);
      if (over) assert.ok(step > 8, 'it really was stopped on the way');
    }
  }
});
