/**
 * What a family is emailed about automatic tuition, on a real database: a receipt only for a
 * parent who asked, and a declined notice for every try whatever the family chose. The card
 * network and the mail are fakes, and everyone here is invented.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { recordBounce } from './receipt-help.ts';
import { checkReturnsForSchools } from '../src/payment-returns.ts';
import { CrmError } from '../src/errors.ts';
import { emailRefundReceipt, emailSaleReceipt } from '../src/sale-receipt.ts';
import { handleMyReceipts } from '../src/tuition-receipts.ts';
import { loadPaidPayment, saveOutsideMoneyBack } from '../src/money-back.ts';
import { runDailyJobs } from '../src/daily-jobs.ts';
import { addDays } from '../src/billing.ts';
import { queueRetry } from '../src/billing-items.ts';
import { defaultForNew } from '../src/payment-method-service.ts';
import { handleBillingActions } from '../src/billing-actions.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

const MAIL = { PAYMENT_RECEIPTS_ENABLED: '1', EMAIL_DELIVERY_ENABLED: '1', PAYMENT_DECLINE_NOTICES_ENABLED: '1', OUTBOUND_MODE: 'live', RESEND_FROM_LVLUP: 'LVLUP <desk@example.test>', CRM_PUBLIC_BASE_URL: 'https://example.test' };
let w: World;
let sent: any[] = [];
const followUp = (env = {}) => ({ env: { ...MAIL, ...env }, emailSender: async (mail: any) => { sent.push(mail); return { id: 'x' }; } }) as any;
const to = () => sent.map(mail => String([mail.to].flat()[0])).sort();
const payer = async (kid: Kid) => String((await w.one('select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1 order by g.email', [kid.family])).email);
const family = (kid: Kid, email: string, over: Record<string, unknown> = {}) => w.login({ role: 'guardian', email, familyIds: [kid.family], canFinance: false, platformRole: 'family', ...over });
const desk = (over = {}) => w.login({ role: 'staff', email: 'desk@example.test', locationIds: ['waunakee'], canFinance: false, platformRole: 'front_desk', ...over });
const secondParent = async (kid: Kid, email: string) => {
  const id = (await w.one(`insert into guardians (email, first_name, last_name) values ($1, 'Alex', 'Sample') returning id::text as id`, [email])).id;
  await w.pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'contact')`, [kid.family, id]);
  return id as string;
};
const notices = () => w.pool.query(`update recurring_billing_config set decline_notices = true`);
const history = (kid: Kid) => w.rows(`select actor_kind, old_value, new_value from profile_audit where family_id = $1 and action = 'guardian.receipts' order by at`, [kid.family]);

/** The one bank payment in the ledger was sent back on January 5. Answers one morning's check. */
async function bankReturns() {
  const paid = await w.one(`select payment_ref::text as ref, gateway_trans_id as id from manual_payments`);
  await w.pool.query(`update payment_controls set check_returns = true`);
  await w.pool.query(`delete from payment_return_checks`);
  const ok = { resultCode: 'Ok', message: [] };
  const fetch = (async (_url: string, init: any) => {
    const [name, body] = Object.entries(JSON.parse(init.body))[0] as [string, any];
    const at = '2027-01-06T04:00:00Z';
    const answer = name === 'getSettledBatchListRequest' ? { batchList: body.firstSettlementDate <= at && at <= body.lastSettlementDate ? [{ batchId: 'b1', settlementTimeUTC: at, settlementState: 'settledSuccessfully' }] : [] }
      : name === 'getTransactionListRequest' ? { totalNumInResultSet: 1, transactions: [{ transId: '900', transactionStatus: 'returnedItem', settleAmount: 100 }] }
        : { transaction: { transId: '900', refTransId: paid.id, transactionStatus: 'returnedItem', authAmount: 100, settleAmount: 100, payment: {}, returnedItems: [{ id: '900', code: 'R02', description: 'Account closed.', dateLocal: '2027-01-05T09:00:00' }] } };
    return new Response(JSON.stringify({ messages: ok, ...answer }), { status: 200 });
  }) as any;
  const env = { AUTHORIZENET_MODE: 'sandbox', AUTHORIZENET_API_LOGIN_ID__WAUNAKEE: 'a', AUTHORIZENET_TRANSACTION_KEY__WAUNAKEE: 'b' } as any;
  return (day: string, mail: any, time = '12:00') => checkReturnsForSchools(w.pool as any, env, { now: at(day, time), deps: { fetch }, followUp: mail });
}
const at = (day: string, time: string) => new Date(`${day}T${time.length === 5 ? `${time}:00` : time}Z`);
/** The run one morning, a little after or before the hour. */
const runAt = (day: string, time: string, mail: any = followUp()) => w.at(day).run({}, { now: at(day, time), followUp: mail });
/** A mail service that knows a key for 24 hours, on the test's own clock. `lose`: how many answers never arrive. */
function forgetfulMail() {
  const keys = new Map<string, number>();
  const box = { now: at('2027-01-01', '12:00'), lose: 0, stop: false };
  const service = async (mail: any) => {
    const known = keys.get(mail.idempotencyKey);
    if (known == null || box.now.getTime() - known >= 86400000) { sent.push(mail); keys.set(mail.idempotencyKey, box.now.getTime()); }
    if (box.lose-- > 0) throw new TypeError('connection reset');
    return { providerMessageId: 'm' + keys.size };
  };
  const run = (day: string, time: string, sender = service) => { box.now = at(day, time); return runAt(day, time, { ...followUp(), emailSender: sender, retryWaits: [1, 1] }); };
  /** The mail service takes the email, and the run is gone before it hears so. */
  const runAndStop = (day: string, time: string) => new Promise<void>((resolve, reject) => {
    run(day, time, async mail => { await service(mail); resolve(); return new Promise(() => {}); }).then(() => reject(new Error('no email was tried')), reject);
  });
  return Object.assign(box, { run, runAndStop });
}
const busy = async () => { throw new CrmError(502, 'email_provider_error', 'No.', { providerStatus: 429, providerCode: 'daily_quota_exceeded' }); };
/** Runs `work` until it hands over an email, and then it is gone, like a Worker that was stopped. */
async function stoppedWhileSending(work: (mail: any) => Promise<unknown>) {
  await new Promise<void>((resolve, reject) => {
    work({ ...followUp(), emailSender: () => { resolve(); return new Promise(() => {}); } }).then(() => reject(new Error('no email was tried')), reject);
  });
}

before(async () => { w = await makeWorld('crm_tuition_notices_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => {
  await w.reset();
  await w.pool.query('truncate tuition_receipt_choices, message_suppressions, transactional_messages, billing_staff_tasks');
  sent = [];
});

test('off for everyone until a parent turns it on, and then only that parent is emailed, once for each payment', async () => {
  const kid = await w.kid({ name: 'Riley' });
  const mine = await payer(kid);
  await secondParent(kid, 'alex@example.test');
  const quiet = await w.kid();
  await w.run({}, { followUp: followUp() });
  assert.equal(sent.length, 0);
  assert.equal((await w.item(quiet, '2027-01-01')).notification_status, 'not_asked');

  assert.deepEqual((await w.call(family(kid, mine), 'GET', '/v1/me/receipts')).body, { email: mine, on: false, sending: false });
  assert.deepEqual((await w.call(family(kid, mine), 'PUT', '/v1/me/receipts', { on: true })).body, { email: mine, on: true, sending: false });
  assert.equal((await w.call(family(kid, 'alex@example.test'), 'GET', '/v1/me/receipts')).body.on, false, 'the other parent chooses alone');
  await w.at('2027-02-01').run({}, { followUp: followUp() });
  await w.run({}, { followUp: followUp() });
  assert.deepEqual(to(), [mine]);
  assert.equal(sent[0].text, [
    'Hi Pat,', '', "Thank you. We received Riley's tuition payment.", '', 'Standard: $100.00', 'Total: $100.00', '', 'Date: February 1, 2027', 'School: LVLUP Waunakee',
    `Paid with: Visa ending in ${kid.profile.slice(-4)}`, `Receipt number: ${sent[0].text.match(/Receipt number: (\S+)/)[1]}`, '',
    'Questions? Call LVLUP Waunakee at (608) 850-7094. We are happy to help.', '',
    `You asked for an email each time tuition is paid. To turn it off, sign in and open your profile: ${sent[0].text.split('profile: ')[1]}`,
  ].join('\n'));
  assert.equal(sent[0].subject, 'Tuition receipt from LVLUP Waunakee');

  await w.call(family(kid, mine), 'PUT', '/v1/me/receipts', { on: false });
  await w.at('2027-03-01').run({}, { followUp: followUp() });
  assert.equal(sent.length, 1);
  assert.deepEqual((await history(kid)).map(row => [row.actor_kind, row.old_value, row.new_value]), [['parent', 'off', 'on'], ['parent', 'on', 'off']]);
});

test('a child’s own login and a staff "view as family" cannot change it, and staff can for a family who asks', async () => {
  const kid = await w.kid();
  const mine = await payer(kid);
  const child = w.login({ role: 'member', email: 'kid@example.test', familyIds: [kid.family], memberId: kid.member, canFinance: false, platformRole: 'family' });
  assert.equal((await w.call(child, 'PUT', '/v1/me/receipts', { on: true }).catch((err: any) => ({ status: err.status }))).status, 403);
  const seen = { role: 'guardian', email: mine, familyIds: [kid.family], locationIds: [], memberId: null, viewAs: 'owner@example.test' } as any;
  assert.equal((await handleMyReceipts({ method: 'GET', actor: seen, body: {}, pool: w.pool as any }) as any).body.on, false);
  const sending = async (env: any) => (await handleMyReceipts({ method: 'GET', actor: seen, body: {}, pool: w.pool as any, env }) as any).body.sending;
  const on = { PAYMENT_RECEIPTS_ENABLED: '1', PAYMENT_DECLINE_NOTICES_ENABLED: '1', EMAIL_DELIVERY_ENABLED: '1' };
  assert.equal(await sending(on), true);
  for (const key of Object.keys(on)) assert.equal(await sending({ ...on, [key]: '0' }), false, `the page does not promise emails while ${key} is off`);
  await assert.rejects(handleMyReceipts({ method: 'PUT', actor: seen, body: { on: true }, pool: w.pool as any }), (err: any) => err.code === 'view_only');
  const guardian = (await w.one('select guardian_id::text as id from guardian_families where family_id = $1', [kid.family])).id;
  const path = `/v1/desk/members/${kid.member}/guardians/${guardian}/receipts`;
  const change = (who: string, body: unknown) => w.call(who, 'PUT', path, body).catch((err: any) => ({ status: err.status, body: null as any }));
  assert.equal((await change(desk({ locationIds: ['verona'] }), { email: mine, on: true })).status, 404);
  assert.equal((await change(family(kid, mine), { email: mine, on: true })).status, 403);
  assert.equal((await change(desk(), { email: 'someone@example.test', on: true })).status, 409);
  assert.deepEqual((await change(desk(), { email: mine, on: true })).body, { email: mine, on: true });
  const profile = (await w.call(desk(), 'GET', `/v1/desk/members/${kid.member}`)).body;
  assert.match(JSON.stringify(profile), new RegExp(`"tuitionReceipts":\\[\\{"email":"${mine}","on":true\\}\\]`));
  assert.deepEqual((await history(kid)).map(row => [row.actor_kind, row.new_value]), [['staff', 'on']]);
});

test('every declined try is emailed once, to a family that turned nothing on and unsubscribed from marketing', async () => {
  await notices();
  const kid = await w.kid({ name: 'Riley' });
  const mine = await payer(kid);
  await w.pool.query(`insert into message_suppressions (channel, address, reason) values ('email', $1, 'email_unsubscribe')`, [mine]);
  w.answers.set(kid.profile, ['decline', 'decline', 'decline']);
  for (const day of ['2027-01-01', '2027-01-01', '2027-01-02', '2027-01-04', '2027-01-05', '2027-01-08', '2027-01-09', '2027-01-20']) await w.at(day).run({}, { followUp: followUp() });
  assert.equal(w.charges.length, 3);
  assert.deepEqual(to(), [mine, mine, mine]);
  const next = sent.map(mail => mail.text.match(/What happens next: (.*?\.)/)[1]);
  assert.deepEqual(next, ['We will try again on Monday, January 4.', 'We will try again on Friday, January 8.', 'We will not try this payment again by ourselves.']);
  for (const part of ['Hi Pat,', "Riley's tuition payment of $100.00 to LVLUP Waunakee did not go through on January 1.", `We tried the Visa ending in ${kid.profile.slice(-4)}.`, 'https://', '(608) 850-7094']) {
    assert.ok(sent[0].text.includes(part), `${part} in ${sent[0].text}`);
  }
  for (const mail of sent) assert.doesNotMatch(mail.text, /overdue|suspend|collections|failure to|must pay|penalt/i);
  assert.equal((await w.rows('select 1 from billing_staff_tasks')).length, 0);
});

test('an address that bounced holds the notice back, and staff see the family was not reached', async () => {
  await notices();
  const [bounced, none] = [await w.kid(), await w.kid()];
  await recordBounce(w.pool, await payer(bounced));
  await w.pool.query(`update guardians set email = 'none-' || id || '@placeholder.invalid' where id in (select guardian_id from guardian_families where family_id = $1)`, [none.family]);
  for (const kid of [bounced, none]) w.answers.set(kid.profile, ['decline']);
  await w.run({}, { followUp: followUp() });
  assert.equal(sent.length, 0);
  const tasks = await w.rows('select member_id::text as member, title, body from billing_staff_tasks');
  assert.deepEqual(tasks.map(row => [row.member, row.title]).sort(), [bounced, none].map(kid => [kid.member, 'A family was not told their tuition payment failed']).sort());
  assert.match(tasks.find(row => row.member === bounced.member)!.body, /does not work.*Please call them/);

  // With a second parent, that parent is told instead.
  await secondParent(bounced, 'second@example.test');
  w.answers.set(bounced.profile, ['decline']);
  await w.at('2027-01-04').run({}, { followUp: followUp() });
  assert.ok(to().includes('second@example.test'));
});

test('nothing goes out while the master switches are off, for a school the CRM does not bill, or for an old GymDesk failure', async () => {
  const kid = await w.kid();
  await w.call(family(kid, await payer(kid)), 'PUT', '/v1/me/receipts', { on: true });
  await w.run({}, { followUp: followUp({ PAYMENT_RECEIPTS_ENABLED: '0' }) });
  assert.equal(sent.length, 0);
  await notices();
  w.answers.set(kid.profile, ['decline']);
  await w.at('2027-02-01').run({}, { followUp: followUp({ PAYMENT_DECLINE_NOTICES_ENABLED: '0' }) });
  assert.equal(sent.length, 0);
  assert.match((await w.one('select body from billing_staff_tasks')).body, /turned off for the whole CRM/);

  await w.pool.query('truncate billing_staff_tasks');
  const verona = await w.kid({ location: 'verona', dueOn: '2027-02-02' });
  await w.gymdeskPaid(verona, '2027-01-28', 10000, { status: 'failed', location: 'verona' });
  await w.at('2027-02-02').run({}, { followUp: followUp() });
  assert.equal(sent.length, 0);
});

test('a bank payment sent back days later is told once, and a refund of tuition is always emailed, once', async () => {
  await notices();
  const kid = await w.kid({ name: 'Riley', bank: true });
  await w.run({}, { followUp: followUp() });
  const check = await bankReturns();
  for (const day of ['2027-01-07', '2027-01-08']) await check(day, followUp());
  await w.pool.query(`update payment_controls set check_returns = false`);
  assert.equal(sent.length, 1, JSON.stringify(await w.rows('select title, body from billing_staff_tasks')));
  assert.equal(sent[0].subject, 'The bank returned a payment to LVLUP Waunakee');
  assert.match(sent[0].text, /The bank sent back Riley's tuition payment of \$100\.00 to LVLUP Waunakee\. We took it from the bank account ending in \d{4} on January 1, and the bank returned it on January 5\./);
  assert.match(sent[0].text, /Often a bank account was changed or closed/);
  assert.doesNotMatch((await w.one(`select body from billing_staff_tasks where title = 'A bank payment was returned'`)).body, /not emailed/);

  sent = [];
  const other = await w.at('2027-02-01').kid({ dueOn: '2027-02-01' });
  await w.run({}, { followUp: followUp() });
  const bill = (await loadPaidPayment(w.pool as any, { paymentRef: (await w.one(`select payment_ref::text as ref from manual_payments where family_id = $1`, [other.family])).ref }))!;
  const back = (claimKey: string) => emailRefundReceipt(w.pool as any, followUp(), bill, { kind: 'refund', amountCents: 2500, on: '2027-02-03', invoiceNumber: null, claimKey });
  sent = [];
  assert.equal(await back('refund:one'), 'sent', 'nobody asked for tuition receipts, and a refund is still told');
  assert.equal(await back('refund:one'), 'sent');
  assert.deepEqual(to(), [await payer(other)]);
  sent = [];
  await w.call(family(other, await payer(other)), 'PUT', '/v1/me/receipts', { on: true });
  assert.equal(await back('refund:two'), 'sent');
  assert.equal(await back('refund:two'), 'sent');
  assert.equal(sent.length, 1);
});

test('a run that stopped while it told a family: the next run tells them, once, for the first and the last try', async () => {
  await notices();
  const kid = await w.kid({ name: 'Riley' });
  w.answers.set(kid.profile, ['decline', 'decline', 'decline']);
  await stoppedWhileSending(mail => w.run({}, { now: at('2027-01-01', '12:20'), followUp: mail }));
  for (const day of ['2027-01-02', '2027-01-03']) await w.at(day).run({}, { followUp: followUp() });
  assert.deepEqual(to(), [await payer(kid)]);
  for (const part of ["Riley's tuition payment of $100.00 to LVLUP Waunakee did not go through on January 1.", `We tried the Visa ending in ${kid.profile.slice(-4)}.`, 'We will try again on Monday, January 4.']) {
    assert.ok(sent[0].text.includes(part), `${part} in ${sent[0].text}`);
  }
  await w.at('2027-01-04').run({}, { followUp: followUp() });
  assert.equal(sent.length, 2);
  await stoppedWhileSending(mail => w.at('2027-01-08').run({}, { now: at('2027-01-08', '12:20'), followUp: mail }));
  for (const day of ['2027-01-09', '2027-01-10']) await w.at(day).run({}, { followUp: followUp() });
  assert.equal(sent.length, 3);
  assert.match(sent[2].text, /did not go through on January 8\.[\s\S]*We will not try this payment again by ourselves/);
  assert.equal((await w.rows('select 1 from billing_staff_tasks')).length, 0);
});

test('when the day of the next try has passed, staff are asked to call, and a bill that was closed is left alone', async () => {
  await notices();
  const [late, closed] = [await w.kid(), await w.kid()];
  // Either family can come first, so both decline from the start, and each run stops at one of them.
  for (const kid of [late, closed]) w.answers.set(kid.profile, ['decline']);
  for (const _ of [late, closed]) await stoppedWhileSending(mail => w.run({}, { now: at('2027-01-01', '12:20'), followUp: mail }));
  await w.pool.query(`update recurring_billing_items set status = 'settled', retry_on = null where schedule_id = $1`, [closed.schedule]);
  // The school was paused, so the second try never ran.
  await w.pool.query(`update merchant_accounts set billing_paused = true`);
  for (const day of ['2027-01-05', '2027-01-06']) await w.at(day).run({}, { followUp: followUp() });
  assert.equal(sent.length, 0);
  const tasks = await w.rows('select member_id::text as member, body from billing_staff_tasks');
  assert.deepEqual(tasks.map(row => row.member), [late.member]);
  assert.match(tasks[0].body, /^\$100\.00 on 2027-01-01\. .*Please call them\.$/);
});

test('a check of returned payments that stopped while it told a family: the next one tells them, once', async () => {
  await notices();
  const kid = await w.kid({ name: 'Riley', bank: true });
  await w.run({}, { followUp: followUp() });
  const check = await bankReturns();
  await stoppedWhileSending(mail => check('2027-01-07', mail, '12:20'));
  // The bill is open again, and the billing run does not call it a declined try.
  await w.at('2027-01-08').run({}, { followUp: followUp() });
  assert.equal(sent.length, 0);
  for (const day of ['2027-01-08', '2027-01-09']) await check(day, followUp());
  await w.pool.query(`update payment_controls set check_returns = false`);
  assert.deepEqual([to(), sent[0].subject], [[await payer(kid)], 'The bank returned a payment to LVLUP Waunakee']);
});

test('a receipt the mail service did not take is sent by the next run, to the parent who missed it', async () => {
  const kid = await w.kid();
  const mine = await payer(kid);
  await secondParent(kid, 'alex@example.test');
  for (const email of [mine, 'alex@example.test']) await w.call(family(kid, email), 'PUT', '/v1/me/receipts', { on: true });
  const broken = { ...followUp(), emailSender: async (mail: any) => { if ([mail.to].flat()[0] === mine) return busy(); sent.push(mail); return { id: 'x' }; } };
  await w.run({}, { followUp: broken });
  assert.deepEqual([to(), (await w.item(kid, '2027-01-01')).notification_status], [['alex@example.test'], 'failed']);
  for (const day of ['2027-01-02', '2027-01-03']) await w.at(day).run({}, { followUp: followUp() });
  assert.deepEqual([to(), (await w.item(kid, '2027-01-01')).notification_status], [['alex@example.test', mine].sort(), 'sent']);
});

const expire = (kid: Kid) => w.pool.query(`update payment_profiles set exp_month = 12, exp_year = 2026 where payment_profile_id = $1`, [kid.profile]);
const NEW_CARD = "Once it's added, we'll collect the payment. You don't need to call.";
const tasks = () => w.rows('select member_id::text as member, title, body from billing_staff_tasks order by title');
const everyDay = async (from: number, to: number, mail = followUp()) => { for (let day = from; day <= to; day += 1) await w.at(`2027-01-${String(day).padStart(2, '0')}`).run({}, { followUp: mail }); };

test('a card the CRM knows is expired: nothing is charged, and the family is told once for the bill, kindly, with no promise of another try', async () => {
  await notices();
  const kid = await w.kid({ name: 'Riley' });
  const mine = await payer(kid);
  await w.pool.query(`insert into message_suppressions (channel, address, reason) values ('email', $1, 'email_unsubscribe')`, [mine]);
  await expire(kid);
  await Promise.all([1, 2, 3].map(() => w.run({}, { followUp: followUp() })));
  await everyDay(2, 9);
  assert.equal(w.charges.length, 0);
  assert.deepEqual(to(), [mine]);
  // The owner's own words, Dec 25 2026. The whole email, nothing more.
  assert.equal(sent[0].subject, "Riley's tuition: new card needed");
  assert.equal(sent[0].text, [
    'Hi Pat,', '', `We couldn't collect Riley's $100.00 tuition due January 1 because your Visa ending in ${kid.profile.slice(-4)} has expired.`, '',
    'Please add a new card here: https://example.test/members', '',
    "Once it's added, we'll collect the payment. You don't need to call.", '',
    'Questions? Call (608) 850-7094.', '',
    'Thanks for your continued support of LVLUP Waunakee!', '', '- Team LVLUP',
  ].join('\n'));
  assert.doesNotMatch(sent[0].text, /try again|overdue|suspend|must/i);
  assert.deepEqual((await openTasks()).map(row => row.title), ['A tuition bill waits, and the saved card is still expired'], 'they never answered, and the bill is late now');
  // The next month is another bill.
  await w.at('2027-02-01').run({}, { followUp: followUp() });
  assert.equal(sent.length, 2);
});

test('a declined bill whose card has expired by the next try is told that, once, and a new card is charged with no more notices', async () => {
  await notices();
  const [stays, fixed] = [await w.kid({ name: 'Riley' }), await w.kid({ name: 'Sam' })];
  w.answers.set(stays.profile, ['decline']);
  await expire(fixed);
  await w.run({}, { followUp: followUp() });
  assert.equal(sent.length, 2);
  await expire(stays);
  await w.card(fixed.family, 'waunakee', '89990001');
  await everyDay(2, 12);
  assert.deepEqual(w.charges.map(row => row.profile), [stays.profile, '89990001']);
  const riley = sent.filter(mail => /Riley/.test(mail.text));
  assert.deepEqual(riley.map(mail => mail.subject), ["Riley's tuition payment did not go through", "Riley's tuition: new card needed"]);
  assert.ok(riley[1].text.includes(NEW_CARD));
  assert.equal(sent.length, 3);
  // Its last try is over, so an owner approves the new card's charge, and the promise is kept.
  await w.card(stays.family, 'waunakee', '89990011');
  await approve(stays, '2027-01-12');
  assert.equal(w.charges.at(-1)!.profile, '89990011');
});

test('an expired card and nobody to email is one staff task, no saved card at all is one staff task a bill and no email', async () => {
  await notices();
  const [expired, none] = [await w.kid(), await w.kid({ card: false })];
  await expire(expired);
  await w.pool.query(`update guardians set email = 'none-' || id || '@placeholder.invalid' where id in (select guardian_id from guardian_families where family_id = $1)`, [expired.family]);
  await everyDay(1, 9);
  assert.equal(sent.length, 0);
  assert.deepEqual(await tasks(), [
    { member: expired.member, title: 'A family was not told their saved card expired',
      body: `$100.00 due 2027-01-01. It was not charged, because the Visa ending in ${expired.profile.slice(-4)} has expired. Nobody in this family has an email on file. Please call them.` },
    { member: none.member, title: 'A tuition bill has no saved card',
      body: '$100.00 due 2027-01-01. It was not charged, because this family has no saved card or bank account that works at this school. Please call them to add one.' },
  ]);
});

test('a family with two good cards and no single default waits for staff, and is not asked for a card', async () => {
  await notices();
  const kid = await w.kid();
  await w.card(kid.family, 'waunakee', '83000001');
  await w.pool.query('update payment_profiles set is_default = true');
  assert.equal((await w.at('2027-01-01').run({}, { followUp: followUp() })).lines[0].reason, 'no_default_method');
  await everyDay(2, 9);
  assert.deepEqual([sent.length, await tasks(), w.charges.length], [0, [], 0]);
});

test('no word about a card for a school the CRM does not bill, a plan on hold or canceled, a free or covered bill, a family that pays in person, or a dry run', async () => {
  await notices();
  const kids = [
    await w.kid({ location: 'verona', card: false }), await w.kid({ status: 'hold', card: false }), await w.kid({ status: 'cancelled', card: false }),
    await w.kid({ cents: 0, card: false }), await w.kid({ cash: true }), await w.kid({ memberStatus: 'cancelled', card: false }),
  ];
  for (const over of [{ location: 'verona' }, { status: 'hold' }, { status: 'cancelled' }, { cents: 0 }]) {
    const kid = await w.kid(over);
    kids.push(kid);
    await expire(kid);
  }
  const paid = await w.kid({ card: false });
  await w.deskPaid(paid.family, '2027-01-01', 10000);
  await everyDay(1, 9);
  assert.deepEqual([sent.length, await tasks()], [0, []]);
  const due = await w.kid({ dueOn: '2027-01-10' });
  await expire(due);
  await w.kid({ dueOn: '2027-01-10', card: false });
  await w.at('2027-01-10').run({ triggeredBy: 'manual', dryRun: true }, { followUp: followUp() });
  await w.pool.query(`update merchant_accounts set billing_paused = true`);
  await w.run({}, { followUp: followUp() });
  assert.deepEqual([sent.length, await tasks()], [0, []]);
});

test('a run that stopped while it told a family their card expired: the next one tells them, once', async () => {
  await notices();
  const kid = await w.kid({ name: 'Riley' });
  await expire(kid);
  await stoppedWhileSending(mail => w.run({}, { now: at('2027-01-01', '12:20'), followUp: mail }));
  await everyDay(2, 5);
  assert.deepEqual([to(), sent[0].subject, (await tasks()).length], [[await payer(kid)], "Riley's tuition: new card needed", 0]);
});

/** One family that is told something on January 1: a declined payment, a receipt, or an expired card. */
async function toTell(what: 'declined' | 'receipt' | 'expired'): Promise<Kid> {
  const kid = await w.kid({ name: 'Riley' });
  if (what === 'declined') w.answers.set(kid.profile, ['decline']);
  if (what === 'receipt') await w.call(family(kid, await payer(kid)), 'PUT', '/v1/me/receipts', { on: true });
  if (what === 'expired') await expire(kid);
  return kid;
}

for (const what of ['declined', 'receipt', 'expired'] as const) {
  test(`a run that stopped right after the mail service took an email (${what}): never two, whenever the next run starts, and staff are asked when nobody can tell`, async () => {
    for (const [next, told] of [['12:15:00', true], ['12:23:00', false], ['12:25:01', false], ['12:29:00', false], ['12:39:00', false], ['12:45:00', false]] as const) {
      await w.reset();
      await notices();
      await w.pool.query('truncate transactional_messages, billing_staff_tasks');
      sent = [];
      await toTell(what);
      const mail = forgetfulMail();
      await mail.runAndStop('2027-01-01', '12:25');
      await mail.run('2027-01-02', next);
      await mail.run('2027-01-03', '12:00');
      assert.deepEqual([sent.length, (await tasks()).length], [1, told ? 0 : 1], `${next}: ${JSON.stringify(await tasks())}`);
    }
  });

  test(`the mail service took an email and its answer was lost (${what}): asked again at once, one email, and one task when it stays unclear`, async () => {
    for (const [lose, asked] of [[1, 0], [9, 1]] as const) {
      await w.reset();
      await notices();
      await w.pool.query('truncate transactional_messages, billing_staff_tasks');
      sent = [];
      await toTell(what);
      const mail = forgetfulMail();
      mail.lose = lose;
      await mail.run('2027-01-01', '12:00');
      mail.lose = 0;
      for (const [day, time] of [['2027-01-02', '12:01'], ['2027-01-03', '12:02']]) await mail.run(day, time);
      const found = await tasks();
      assert.deepEqual([sent.length, found.length], [1, asked], JSON.stringify(found));
      if (asked && what !== 'receipt') assert.match(`${found[0].title}. ${found[0].body}`, /^A family may not know their .* The CRM could not tell if the email went out, so they may not have it\. Please call them\.$/);
    }
  });
}

test('two lost answers a day apart: a clear no in between does not make the email look new', async () => {
  await notices();
  await expire(await w.kid());
  const mail = forgetfulMail();
  mail.lose = 9;
  await mail.run('2027-01-01', '12:00');
  await mail.run('2027-01-01', '20:00', busy);
  mail.lose = 0;
  for (const day of ['2027-01-02', '2027-01-03']) await mail.run(day, '12:01');
  assert.deepEqual([sent.length, (await tasks()).length], [1, 1]);
});

test('a run that stopped is made good before the charges, and only for a bill that stays as it is', async () => {
  await notices();
  const [waits, retried, paidSince, receipt] = [await w.kid({ name: 'Ana' }), await w.kid({ name: 'Ben' }), await w.kid({ name: 'Cam' }), await w.kid({ name: 'Dee' })];
  await w.call(family(receipt, await payer(receipt)), 'PUT', '/v1/me/receipts', { on: true });
  for (const kid of [waits, retried, paidSince]) w.answers.set(kid.profile, ['decline']);
  await runAt('2027-01-01', '12:00');
  // As if the run had stopped before each email.
  await w.pool.query(`truncate transactional_messages`);
  await w.pool.query(`update recurring_billing_items set notification_status = null`);
  await w.pool.query(`update recurring_billing_items set retry_on = '2027-01-02' where schedule_id = $1`, [retried.schedule]);
  await w.deskPaid(paidSince.family, '2027-01-01', 10000);
  const later = await w.kid({ name: 'Eli', dueOn: '2027-01-02' });
  sent = [];
  const before: number[] = [];
  const charged = w.charges.length;
  await runAt('2027-01-02', '12:00', { ...followUp(), emailSender: async (mail: any) => { sent.push(mail); before.push(w.charges.length - charged); return { providerMessageId: 'x' }; } });
  assert.deepEqual(w.charges.slice(charged).map(row => row.profile).sort(), [retried.profile, later.profile].sort());
  assert.deepEqual(sent.map(mail => mail.subject).sort(), ["Ana's tuition payment did not go through", 'Tuition receipt from LVLUP Waunakee']);
  assert.deepEqual([before, await tasks()], [[0, 0], []]);
});

test('an email the mail service refused goes out the next day, and the task to call closes, and opens again when a later try is not told', async () => {
  await notices();
  const kid = await w.kid({ name: 'Riley' });
  await expire(kid);
  await runAt('2027-01-01', '12:00', { ...followUp(), emailSender: busy });
  const open = () => w.rows(`select title, body from billing_staff_tasks where status = 'open'`);
  assert.match((await open())[0].body, /The email could not be sent\. Please call them\.$/);
  await runAt('2027-01-02', '12:01');
  assert.deepEqual([sent.length, await open()], [1, []]);
  await w.card(kid.family, 'waunakee', '89990002');
  w.answers.set('89990002', ['decline']);
  await runAt('2027-01-03', '12:00', { ...followUp(), emailSender: busy });
  assert.deepEqual((await open()).map(row => row.title), ['A family was not told their tuition payment failed']);
});

test('at a school that adds a card fee, the expired card email and the tasks say the amount is before it', async () => {
  await notices();
  await w.pool.query(`update merchant_accounts set pass_through = true`);
  const [kid, unreachable] = [await w.kid({ name: 'Riley' }), await w.kid({ name: 'Sam' })];
  await w.kid({ card: false });
  w.answers.set(kid.profile, ['decline']);
  await expire(unreachable);
  await recordBounce(w.pool, await payer(unreachable));
  await everyDay(1, 1);
  await expire(kid);
  await everyDay(2, 5);
  assert.equal(sent.length, 2);
  assert.match(sent[0].text, /payment of \$103\.00 to/);
  assert.match(sent[1].text, /We couldn't collect Riley's \$100\.00 tuition, plus the card fee, due January 1 because your Visa ending in \d{4} has expired\.\n/);
  assert.deepEqual((await tasks()).map(row => row.body.split('. It')[0]), Array(2).fill('$100.00 before the card fee, due 2027-01-01'));
});

test('three runs at once send a parent one tuition receipt', async () => {
  const kid = await w.kid();
  const mine = await payer(kid);
  await w.call(family(kid, mine), 'PUT', '/v1/me/receipts', { on: true });
  const slow = { ...followUp(), emailSender: async (mail: any) => { await new Promise(resolve => setTimeout(resolve, 80)); sent.push(mail); return { id: 'x' }; } };
  await Promise.all([1, 2, 3].map(() => w.run({}, { followUp: slow })));
  await w.pool.query(`update recurring_billing_items set notification_status = null`);
  await Promise.all([1, 2, 3].map(() => w.at('2027-01-02').run({}, { followUp: slow })));
  assert.deepEqual([to(), (await w.item(kid, '2027-01-01')).notification_status], [[mine], 'sent']);
});

test('one school’s own From address is enough for a receipt and a declined notice', async () => {
  await notices();
  const [paid, declined] = [await w.kid(), await w.kid()];
  await w.call(family(paid, await payer(paid)), 'PUT', '/v1/me/receipts', { on: true });
  w.answers.set(declined.profile, ['decline']);
  await w.run({}, { followUp: followUp({ RESEND_FROM_LVLUP: '', RESEND_FROM_WAUNAKEE: 'LVLUP Waunakee <waunakee@example.test>' }) });
  assert.deepEqual(sent.map(mail => mail.from), ['LVLUP Waunakee <waunakee@example.test>', 'LVLUP Waunakee <waunakee@example.test>']);
});

test('turning billing on turns the notices on, and they cannot be turned off while it bills', async () => {
  await w.pool.query(`update recurring_billing_config set decline_notices = false`);
  const patch = (body: unknown) => w.call(w.login(), 'PATCH', '/v1/admin/billing/config', body).catch((err: any) => ({ status: err.status, body: { error: err } as any }));
  const refused = await patch({ declineNotices: false });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, 'notices_stay_on');
  await patch({ retryDays: [3, 7] });
  assert.equal((await w.one('select decline_notices as on from recurring_billing_config')).on, true);
});

test('the morning job lists its receipt step, and runs it once a day', async () => {
  const jobs = await runDailyJobs(w.pool as any, {} as any, { now: new Date('2027-01-01T12:00:00Z'), followUp: followUp() });
  assert.deepEqual(jobs.filter(job => job.job === 'sale_receipts').map(job => [job.status, job.detail]), [['done', { found: 0, sent: 0 }]]);
});

const wants = async (kid: Kid, email?: string) => { const mine = email || await payer(kid); await w.call(family(kid, mine), 'PUT', '/v1/me/receipts', { on: true }); return mine; };

/** Every bill the owner sees under Needs attention, and what saying yes to it would charge. */
const attention = async () => (await owner('GET', ['attention'])).body as { items: any[]; waiting: any[] };
/** The owner's own screen, on the test's day. */
const owner = (method: string, parts: string[], body: Record<string, unknown> = {}) => handleBillingActions({
  method, parts: ['v1', 'admin', 'billing', ...parts], search: new URLSearchParams(), body,
  actor: { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner' }, pool: w.pool, env: ENV, deps: w.deps(),
} as any) as Promise<{ status: number; body: any }>;
/** An owner finds this bill under Needs attention and says yes. */
async function approve(kid: Kid, day: string, dueOn = '2027-01-01') {
  w.at(day);
  const list = await attention();
  const row = [...list.items, ...list.waiting].find(bill => bill.scheduleId === kid.schedule && bill.dueOn === dueOn);
  assert.ok(row, `not under Needs attention on ${day}`);
  assert.ok(row.chargeNow, `shown, and nobody can approve it: ${JSON.stringify(row)}`);
  const answer = await owner('POST', row.id ? ['items', row.id, 'retry'] : ['schedules', kid.schedule, 'decide'], { action: 'charge', dueOn, confirm: true, expectedCents: row.chargeNow.totalCents });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return row;
}

for (const [name, days, over] of [
  ['the usual five days', 5, {}], ['a school that waits two days', 2, {}], ['a school that never charges late', 0, {}], ['a weekly plan, where the next bill ends it', 10, { cadence: 'weekly' }],
] as const) {
  test(`"we'll collect the payment" is true whenever the new card is added: ${name}`, async () => {
    await notices();
    await w.pool.query('update recurring_billing_config set max_days_late = $1', [days]);
    // One family for each day a card could be added, long after the last automatic try included.
    const adds = ['2027-01-01', '2027-01-02', '2027-01-03', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-09'];
    const kids = [] as Kid[];
    for (const _ of adds) { kids.push(await w.kid(over as any)); await expire(kids.at(-1)!); }
    const waits = new Set<number>();
    for (let day = '2027-01-01'; day <= '2027-01-10'; day = addDays(day, 1)) {
      await w.at(day).run({}, { followUp: followUp() });
      for (const [n, add] of adds.entries()) if (add === day) await w.card(kids[n].family, 'waunakee', `8999004${n}`);
    }
    const first = sent.filter(mail => /due January 1 /.test(mail.text));
    assert.equal(first.length, kids.length);
    for (const mail of first) { assert.ok(mail.text.includes(NEW_CARD)); assert.doesNotMatch(mail.text, /January [2-9]|days/); }
    for (const [n, day] of adds.entries()) {
      if ((await w.item(kids[n], '2027-01-01'))?.status === 'charged') continue;
      waits.add(n);
      const row = await approve(kids[n], '2027-01-10');
      assert.match(row.note, /saved payment method that works now/, day);
      const item = await w.item(kids[n], '2027-01-01');
      assert.deepEqual([item.status, w.charges.at(-1)!.profile], ['charged', `8999004${n}`], day);
    }
    assert.equal(waits.has(adds.length - 1), true, 'the last one was too late for the morning run');
    if (days) assert.equal(waits.has(0), false, 'one added the same day is charged by itself');
  });
}

test('a new card and a school at its daily limit: the bill is taken another morning, or an owner sees it, and none is forgotten', async () => {
  await notices();
  const kids = [] as Kid[];
  for (let n = 0; n < 9; n += 1) { kids.push(await w.kid({ name: `Kid${n}` })); await expire(kids[n]); }
  const large = await w.kid({ name: 'Large', cents: 25000 });
  await expire(large);
  await w.pool.query(`update merchant_accounts set billing_day_cap_cents = 10000 where location_id = 'waunakee'`);
  await everyDay(1, 1);
  for (const [n, kid] of [...kids, large].entries()) await w.card(kid.family, 'waunakee', `8999005${n}`);
  await everyDay(2, 2);
  // Tomorrow's run takes the next one, so nobody is asked about it. One that is more than the whole limit is never taken.
  const now = await attention();
  assert.deepEqual([...now.items, ...now.waiting].map(row => [row.scheduleId, /more than the school's daily limit.*raise the limit on this page, under Turn billing on or off\./.test(row.reasonText)]), [[large.schedule, true]]);
  await everyDay(3, 8);
  const taken = w.charges.length;
  assert.ok(taken >= 4 && taken < 9, `one a morning until they are late: ${taken}`);
  for (const kid of [...kids, large]) if ((await w.item(kid, '2027-01-01'))?.status !== 'charged') await approve(kid, '2027-01-08');
  assert.equal(w.charges.length, 10);
  assert.equal(new Set(w.charges.map(row => row.profile)).size, 10, 'each family once');
  const after = await attention();
  assert.deepEqual([after.items, after.waiting], [[], []]);
});

test('a bill more than 90 days old stays under Needs attention, and says it is taken at the register', async () => {
  await notices();
  const kid = await w.kid();
  await expire(kid);
  for (const day of ['2027-01-01', '2027-01-08']) await w.at(day).run({}, { followUp: followUp() });
  await w.card(kid.family, 'waunakee', '89990061');
  w.at('2027-04-20');
  const row = (await attention()).items.find(bill => bill.dueOn === '2027-01-01');
  assert.deepEqual([row.chargeNow, /register/.test(row.note)], [null, true]);
});

test('"your" card only for the parent whose card it is, both names for two students, and each school\'s own name and number', async () => {
  await notices();
  const added = (kid: Kid, email: string) => w.pool.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) select $2, 'payment_method_added', 'payment_profile', id, 'waunakee', '{"by":"family"}' from payment_profiles where payment_profile_id = $1`, [kid.profile, email]);
  const [mine, theirs, unknown] = [await w.kid({ name: 'Ann' }), await w.kid({ name: 'Ben' }), await w.kid({ name: 'Cal' })];
  await added(mine, await payer(mine));
  for (const [n, kid] of [mine, theirs, unknown].entries()) { await expire(kid); await secondParent(kid, `alex${n}@example.test`); }
  await added(theirs, 'alex1@example.test');
  const two = await w.kid({ name: 'Riley', location: 'eastmad' });
  await expire(two);
  const sam = (await w.one(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'eastmad', 'Sam', 'Sample', 'active') returning id`, [two.family])).id;
  await w.pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [two.membership, sam]);
  await w.run({}, { followUp: followUp() });
  const about = (name: string) => sent.filter(mail => mail.subject.includes(name)).map(mail => mail.text).join('\n');
  assert.match(about('Ann'), /because your Visa ending in/);
  assert.match(about('Ben'), /because the Visa ending in/);
  assert.match(about('Cal'), /because the Visa ending in/);
  assert.match(about('Riley'), /collect Riley and Sam's \$100\.00 tuition due January 1 because your Visa/);
  assert.match(about('Riley'), /Questions\? Call \(\d{3}\) \d{3}-\d{4}\.\n\nThanks for your continued support of LVLUP East Madison!\n\n- Team LVLUP$/);
});

test('an expired default next to another saved method: the new card becomes the one to charge, and is charged the next morning', async () => {
  await notices();
  const kid = await w.kid({ name: 'Riley' });
  await expire(kid);
  await w.card(kid.family, 'waunakee', '89990021');
  await w.pool.query('update payment_profiles set is_default = payment_profile_id = $1', [kid.profile]);
  await everyDay(1, 2);
  assert.deepEqual([w.charges.length, sent.length], [0, 1], 'the other card is not charged in its place');
  assert.ok(sent[0].text.includes(NEW_CARD));
  // What the family's page and the desk do with a new card when nobody says which one to use.
  assert.equal(defaultForNew([{ isDefault: true, expired: true }, { isDefault: false, expired: false }] as any, null).setAsDefault, true);
  await w.card(kid.family, 'waunakee', '89990022');
  await everyDay(3, 3);
  assert.deepEqual(w.charges.map(row => row.profile), ['89990022']);
});

/** A bill from January 1 that stays open until the middle of February: declined three times, then queued again after a new card. */
async function oldBill(kid: Kid, day = '2027-02-15') {
  w.answers.set(kid.profile, ['decline', 'decline', 'decline']);
  await everyDay(1, 1);
  await everyDay(4, 4);
  await everyDay(8, 8);
  assert.equal(await queueRetry(w.pool as any, (await w.item(kid, '2027-01-01')).id, day), true);
  // February is somebody else's worry.
  await w.pool.query(`update imported_billing_schedules set crm_next_bill_on = '2027-03-01'`);
}

/** Staff looked an unclear charge up in Authorize.net, and it went through. */
async function foundPaid(kid: Kid, transactionId: string) {
  // That list leaves out one that may still be on its way.
  await w.pool.query(`update recurring_billing_items set updated_at = now() - interval '1 day' where schedule_id = $1`, [kid.schedule]);
  const answer = await w.call(w.login(), 'POST', `/v1/billing/charges-to-check/${encodeURIComponent(`recurring:${kid.schedule}:2027-01-01`)}`, { outcome: 'charged', transactionId });
  assert.deepEqual([answer.status, answer.body.charged], [200, true], JSON.stringify(answer.body));
}

test('a bill paid 45 days late still emails its receipt, when the mail service was busy and when staff found out later that it was paid', async () => {
  const [busyMail, foundLater] = [await w.kid({ name: 'Riley' }), await w.kid({ name: 'Sam' })];
  const both = [await wants(busyMail), await wants(foundLater)].sort();
  w.answers.set(foundLater.profile, ['drop']);
  await oldBill(busyMail);
  assert.equal(sent.length, 0);
  await w.at('2027-02-15').run({}, { followUp: { ...followUp(), emailSender: busy, retryWaits: [1, 1] } as any });
  assert.deepEqual([(await w.item(busyMail, '2027-01-01')).status, (await w.item(busyMail, '2027-01-01')).notification_status, sent.length], ['charged', 'failed', 0]);
  await foundPaid(foundLater, '61000000001');
  for (const day of ['2027-02-16', '2027-02-17']) await w.at(day).run({}, { followUp: followUp() });
  assert.deepEqual([to(), (await w.item(busyMail, '2027-01-01')).notification_status, (await w.item(foundLater, '2027-01-01')).notification_status], [both, 'sent', 'sent']);
});

test('a bill declined again 45 days late: the family is told, also when that run stopped first', async () => {
  await notices();
  const kid = await w.kid({ name: 'Riley' });
  await oldBill(kid);
  w.answers.set(kid.profile, ['decline']);
  sent = [];
  await stoppedWhileSending(mail => w.at('2027-02-15').run({}, { now: at('2027-02-15', '12:20'), followUp: mail }));
  for (const day of ['2027-02-16', '2027-02-17']) await w.at(day).run({}, { followUp: followUp() });
  assert.deepEqual([to(), sent[0]?.subject], [[await payer(kid)], "Riley's tuition payment did not go through"]);
});

test('a payment from before receipts, or saved more than 30 days ago, never gets one by itself', async () => {
  const [before, old, today] = [await w.kid(), await w.kid(), await w.kid()];
  await w.run({}, { followUp: followUp({ PAYMENT_RECEIPTS_ENABLED: '0' }) });
  await w.pool.query('update recurring_billing_items set notification_status = null');
  await wants(before); await wants(old);
  const mine = await wants(today);
  await w.pool.query(`update manual_payments set receipt_status = 'before' where family_id = $1`, [before.family]);
  await w.pool.query(`update manual_payments set recorded_at = now() - interval '31 days' where family_id = $1`, [old.family]);
  await everyDay(2, 3);
  assert.deepEqual(to(), [mine]);
});

test('a tuition receipt that is late: none when all of the month went back first, and a part of it is named', async () => {
  const [whole, part] = [await w.kid({ name: 'Riley' }), await w.kid({ name: 'Sam' })];
  await wants(whole);
  const mine = await wants(part);
  await w.run({}, { followUp: { ...followUp(), emailSender: busy, retryWaits: [1, 1] } as any });
  const back = async (kid: Kid, amountCents: number) => {
    const { ref } = await w.one(`select payment_ref::text as ref from manual_payments where family_id = $1`, [kid.family]);
    const paid = (await loadPaidPayment(w.pool as any, { paymentRef: ref }))!;
    await saveOutsideMoneyBack(w.pool as any, paid, { claimKey: `refund:${ref}`, type: 'refund', transactionId: null as any, on: '2027-01-01', amountCents, reason: 'Paid twice' });
    await w.pool.query(`update manual_payments set receipt_status = 'sent' where claim_key = $1`, [`refund:${ref}`]);
  };
  await back(whole, 10000);
  await back(part, 2500);
  await everyDay(2, 3);
  assert.deepEqual(to(), [mine]);
  assert.match(sent[0].text, /Total: \$100\.00\nGiven back since then: \$25\.00\n\nDate: January 1, 2027/);
  assert.deepEqual(await tasks(), []);
});

test('a task to ask for a card or to call closes when that bill is charged, paid, waived, or gone, and stays while it is owed', async () => {
  await notices();
  const names = ['charged', 'called', 'desk', 'waived', 'answered', 'held', 'owed'] as const;
  const kids = {} as Record<typeof names[number], Kid>;
  for (const name of names) kids[name] = await w.kid({ name, card: name === 'called' || name === 'answered' ? undefined : false });
  await expire(kids.called);
  await w.pool.query(`update guardians set email = 'none-' || id || '@placeholder.invalid'`);
  await w.pool.query(`update payment_profiles set exp_year = 2026 where payment_profile_id = $1`, [kids.answered.profile]);
  await everyDay(1, 1);
  const open = async () => (await w.rows(`select m.first_name as name from billing_staff_tasks t join members m on m.id = t.member_id where t.status = 'open' order by 1`)).map(row => row.name);
  assert.deepEqual(await open(), [...names].sort());
  await w.card(kids.charged.family, 'waunakee', '89990031');
  await w.card(kids.called.family, 'waunakee', '89990032');
  await w.card(kids.answered.family, 'waunakee', '89990033');
  w.answers.set('89990033', ['drop']);
  await w.deskPaid(kids.desk.family, '2027-01-01', 10000);
  await everyDay(2, 2);
  assert.deepEqual(await open(), ['answered', 'held', 'owed', 'waived']);
  await foundPaid(kids.answered, '61000000002');
  assert.deepEqual(await open(), ['held', 'owed', 'waived']);
  const waived = await owner('POST', ['schedules', kids.waived.schedule, 'decide'], { action: 'waive', dueOn: '2027-01-01', note: 'Kindness' });
  assert.equal(waived.status, 200, JSON.stringify(waived.body));
  assert.deepEqual(await open(), ['held', 'owed']);
  // A hold, or a skipped month, moves the bill date on.
  await w.pool.query(`update imported_billing_schedules set crm_next_bill_on = '2027-02-01' where id = $1`, [kids.held.schedule]);
  await everyDay(3, 9);
  assert.deepEqual(await open(), ['owed'], 'still owed, so somebody still has to call');
  const by = (await w.rows(`select distinct done_by from billing_staff_tasks where status = 'done'`)).map(row => row.done_by);
  assert.deepEqual(by, ['system:solved']);
});

test('a monthly receipt nobody can tell about: the task names that parent, and closes when the desk emails them', async () => {
  const kid = await w.kid();
  const mine = await wants(kid);
  await secondParent(kid, 'alex@example.test');
  await wants(kid, 'alex@example.test');
  const mail = forgetfulMail();
  const half = async (message: any) => { if ([message.to].flat()[0] === 'alex@example.test') throw new TypeError('no answer'); sent.push(message); return { providerMessageId: 'x' }; };
  for (const day of ['2027-01-01', '2027-01-02', '2027-01-03']) await mail.run(day, '12:0' + day.slice(-1), half);
  assert.deepEqual(to(), [mine]);
  const [task, ...more] = await tasks();
  assert.equal(more.length, 0);
  assert.equal(task.title, 'A receipt could not be emailed to Alex');
  assert.match(task.body, /^\$100\.00 on 2027-01-01\. Alex \(alex@example\.test\) asked for tuition receipts\. The CRM could not tell .* use this parent's email\.$/);
  const ref = (await w.one('select payment_ref::text as ref from manual_payments')).ref;
  const press = (email: string, sendKey: string) => emailSaleReceipt(w.pool as any, followUp(), ref, { sendKey, email });
  const open = async () => (await w.rows(`select 1 from billing_staff_tasks where status = 'open'`)).length;
  assert.deepEqual([await press(mine, 'press-0001'), await open()], ['sent', 1], 'that was the other parent');
  assert.deepEqual([await press('Alex@example.test', 'press-0002'), await open()], ['sent', 0]);
});

const openTasks = () => w.rows(`select title, body from billing_staff_tasks where status = 'open' order by title`);

test('one parent whose address bounced: no receipt, and one task that says what to do, not one a month', async () => {
  const kid = await w.kid();
  const mine = await wants(kid);
  await recordBounce(w.pool, mine);
  await everyDay(1, 5);
  await w.at('2027-02-01').run({}, { followUp: followUp() });
  assert.deepEqual([w.charges.length, sent.length, (await w.item(kid, '2027-02-01')).notification_status], [2, 0, 'suppressed']);
  assert.deepEqual(await openTasks(), [{
    title: 'A receipt could not be emailed to Pat',
    body: `$100.00 on 2027-01-01. Pat (${mine}) asked for tuition receipts. That address does not work. Ask this parent for an email that works, and change it on the profile, so the next receipts arrive. To send this one, find the payment in Billing, Transactions, press Email receipt, and type the new email. Then press Done here.`,
  }]);
  // One that staff closed stays closed.
  await w.pool.query(`update billing_staff_tasks set status = 'done', done_by = 'desk@example.test'`);
  await w.at('2027-03-01').run({}, { followUp: followUp() });
  assert.equal((await openTasks()).length, 0);
});

test('two parents and one bounced address: the other gets every receipt, and one task names the one who does not', async () => {
  const kid = await w.kid();
  const mine = await wants(kid);
  await secondParent(kid, 'alex@example.test');
  await wants(kid, 'alex@example.test');
  await recordBounce(w.pool, 'alex@example.test');
  await everyDay(1, 5);
  await w.at('2027-02-01').run({}, { followUp: followUp() });
  assert.deepEqual([to(), (await w.item(kid, '2027-01-01')).notification_status], [[mine, mine], 'sent']);
  assert.deepEqual((await openTasks()).map(row => row.title), ['A receipt could not be emailed to Alex']);
});

test('a monthly receipt the mail service refuses every day: the desk is told on the third day, once, and the task closes when it goes out after all', async () => {
  const kid = await w.kid();
  const mine = await wants(kid);
  const no = { ...followUp(), emailSender: busy, retryWaits: [1, 1] };
  await everyDay(1, 3, no);
  assert.deepEqual(await openTasks(), [], 'it may still go out by itself');
  await everyDay(4, 6, no);
  const [task, ...more] = await openTasks();
  assert.equal(more.length, 0);
  assert.match(task.body, /asked for tuition receipts\. The CRM tried for 3 days and could not send it\. To send this one, .* use this parent's email\.$/);
  await everyDay(7, 8);
  assert.deepEqual([to(), await openTasks()], [[mine], []]);
});

test('a bill found paid days after it was tried: a busy mail service the first day is not a task yet', async () => {
  const kid = await w.kid();
  await wants(kid);
  await everyDay(1, 1, { ...followUp(), emailSender: busy, retryWaits: [1, 1] });
  // Saved on January 9 for a charge from January 1.
  await w.pool.query(`update manual_payments set recorded_at = '2027-01-09T12:00:00Z'`);
  await everyDay(9, 10, { ...followUp(), emailSender: busy, retryWaits: [1, 1] });
  assert.deepEqual(await openTasks(), []);
  await everyDay(12, 12, { ...followUp(), emailSender: busy, retryWaits: [1, 1] });
  assert.equal((await openTasks()).length, 1);
});

test('staff press Email receipt before the next morning: the monthly run does not send that parent a second one, and still sends the other', async () => {
  const kid = await w.kid();
  const mine = await wants(kid);
  await secondParent(kid, 'alex@example.test');
  await wants(kid, 'alex@example.test');
  await everyDay(1, 1, { ...followUp(), emailSender: busy, retryWaits: [1, 1] });
  const ref = (await w.one('select payment_ref::text as ref from manual_payments')).ref;
  assert.equal(await emailSaleReceipt(w.pool as any, followUp(), ref, { sendKey: 'press-0001', email: mine.toUpperCase() }), 'sent');
  await everyDay(2, 5);
  assert.deepEqual(sent.map(mail => String([mail.to].flat()[0]).toLowerCase()), [mine, 'alex@example.test']);
  assert.deepEqual([(await w.item(kid, '2027-01-01')).notification_status, await openTasks()], ['sent', []]);
  // February is a new bill.
  await w.at('2027-02-01').run({}, { followUp: followUp() });
  assert.equal(sent.length, 4);
});

test('a new card added in time, and the school reached its limit that day: the desk is asked to charge it, once, until it is paid', async () => {
  await notices();
  const [kid, noCard, never] = [await w.kid({ name: 'Riley' }), await w.kid({ name: 'Sam' }), await w.kid({ name: 'Lee', dueOn: '2027-01-02' })];
  await expire(kid); await expire(noCard);
  await w.pool.query(`update merchant_accounts set billing_day_cap_cents = 5000`);
  await everyDay(1, 5);
  assert.match(sent[0].text, /Once it's added, we'll collect the payment\. You don't need to call\./);
  await w.card(kid.family, 'waunakee', '89990051');
  await everyDay(6, 6);
  assert.deepEqual([w.charges.length, await openTasks()], [0, []]);
  await everyDay(7, 10);
  assert.equal((await w.item(kid, '2027-01-01')).reason, 'late');
  assert.equal((await w.item(never, '2027-01-02')).reason, 'late', 'late as well, but nobody was told anything');
  assert.deepEqual((await openTasks()).filter(row => !/still expired/.test(row.title)), [{
    title: 'A family added a new card, and their tuition was not charged',
    body: '$100.00 due 2027-01-01. We emailed this family that their card had expired, and they have a card or bank account that works now. The bill will not be charged by itself any more. Please charge it in Billing.',
  }]);
  await w.pool.query(`update merchant_accounts set billing_day_cap_cents = null`);
  const charged = await handleBillingActions({
    method: 'POST', parts: ['v1', 'admin', 'billing', 'items', (await w.item(kid, '2027-01-01')).id, 'retry'], search: new URLSearchParams(), body: { confirm: true, expectedCents: 10000 },
    actor: { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner' }, pool: w.pool, env: ENV, deps: w.deps(),
  } as any) as any;
  assert.equal(charged.body.status, 'charged', JSON.stringify(charged.body));
  assert.deepEqual([w.charges.map(row => row.profile), (await openTasks()).map(row => row.title)], [['89990051'], ['A tuition bill waits, and the saved card is still expired']], 'that one is the family with no new card');
});

test('a missing mail key or From address is never silent: the school has a task the first day, the receipt is tried again, becomes a task after three days, and goes out when it is fixed', async () => {
  for (const [broken, words] of [
    [{ env: MAIL }, 'the key of the mail service is missing'],
    [{ ...followUp({ RESEND_FROM_LVLUP: 'not an address' }) }, 'the From address of this school is not a real address'],
  ] as const) {
    await w.reset();
    await w.pool.query('truncate tuition_receipt_choices, transactional_messages, billing_staff_tasks');
    sent = [];
    const [kid, quiet] = [await w.kid(), await w.kid()];
    const mine = await wants(kid);
    await everyDay(1, 2, broken as any);
    assert.deepEqual([(await w.item(kid, '2027-01-01')).notification_status, (await w.item(quiet, '2027-01-01')).notification_status], ['failed', 'not_asked']);
    assert.deepEqual(await openTasks(), [{ title: 'Tuition receipts cannot be emailed', body: `Email is on, but ${words}. Parents who asked for tuition receipts are not getting them. Please tell the owner. The CRM tries again each morning, for 30 days.` }]);
    await everyDay(3, 5, broken as any);
    assert.deepEqual((await openTasks()).map(row => row.title), ['A receipt could not be emailed to Pat', 'Tuition receipts cannot be emailed']);
    await everyDay(6, 7);
    assert.deepEqual([to(), await openTasks()], [[mine], []]);
  }
});

test('email switched off on purpose is off, also while texts are on: no task, and no old receipts when it comes on', async () => {
  const kid = await w.kid();
  await wants(kid);
  await everyDay(1, 5, followUp({ EMAIL_DELIVERY_ENABLED: '0', SMS_DELIVERY_ENABLED: '1' }));
  await everyDay(6, 7);
  assert.deepEqual([sent.length, await openTasks(), (await w.item(kid, '2027-01-01')).notification_status], [0, [], 'disabled']);
});
