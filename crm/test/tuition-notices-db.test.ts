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
import { emailRefundReceipt } from '../src/sale-receipt.ts';
import { handleMyReceipts } from '../src/tuition-receipts.ts';
import { loadPaidPayment } from '../src/money-back.ts';
import { runDailyJobs } from '../src/daily-jobs.ts';
import { makeWorld, type Kid, type World } from './billing-world.ts';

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
  assert.equal(sent[0].subject, "Riley's tuition payment needs a new card");
  assert.equal(sent[0].text, [
    'Hi Pat,', '', `Riley's tuition payment of $100.00 to LVLUP Waunakee was due on January 1. It is not paid yet, because the Visa ending in ${kid.profile.slice(-4)} has expired.`, '',
    'This happens to many families. Cards expire every few years, and the bank sends a new one.', '',
    'What happens next: Please add your new card, then call us. We will finish this payment together.', '',
    'To add a card, sign in and open Payments: https://example.test/members', 'Please do not send card numbers by email.', '',
    'Questions? Call LVLUP Waunakee at (608) 850-7094. We are happy to help.', '', 'Thank you,', 'LVLUP Waunakee',
  ].join('\n'));
  assert.doesNotMatch(sent[0].text, /try again|overdue|suspend|must/i);
  assert.equal((await tasks()).length, 0);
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
  assert.deepEqual(riley.map(mail => mail.subject), ["Riley's tuition payment did not go through", "Riley's tuition payment needs a new card"]);
  assert.equal(sent.length, 3);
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
  assert.deepEqual([to(), sent[0].subject, (await tasks()).length], [[await payer(kid)], "Riley's tuition payment needs a new card", 0]);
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
  assert.match(sent[1].text, /payment of \$100\.00 to LVLUP Waunakee was due on January 1\. It is not paid yet, because the Visa ending in \d{4} has expired\. This amount is before the card fee, which is added when a card is charged\.\n/);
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
