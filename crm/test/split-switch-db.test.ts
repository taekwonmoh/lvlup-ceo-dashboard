/** The switch split_payments, and who hears about a share. Invented families, no network, no card network, no mail. */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';
import { loadPaidPayment, saveMoneyBack } from '../src/money-back.ts';
import { planBillingRun } from '../src/billing-plan.ts';
import { withTx } from '../src/query.ts';
import { recordShareByHand } from '../src/split-shares.ts';
import { makeWorld, type Kid, type World } from './billing-world.ts';
import { splitCalls } from './split-calls.ts';
import { paymentsOf, sharesOf, splitKid, splitsOn } from './split-world.ts';

const MAIL = { PAYMENT_RECEIPTS_ENABLED: '1', EMAIL_DELIVERY_ENABLED: '1', PAYMENT_DECLINE_NOTICES_ENABLED: '1', OUTBOUND_MODE: 'live', RESEND_FROM_LVLUP: 'LVLUP <desk@example.test>', CRM_PUBLIC_BASE_URL: 'https://example.test' };
let w: World;
let mail: Array<{ to: unknown; subject: string; text: string; html: string }> = [];
before(async () => { w = await makeWorld('crm_split_switch_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => { await w.reset(); await splitsOn(w, false); mail = []; });

const followUp = { env: MAIL, emailSender: async (row: any) => { mail.push(row); return { id: 'x' }; } } as any;
const run = (day: string) => w.at(day).run({}, { followUp });
const to = () => mail.map(row => String([row.to].flat()[0])).sort();
const brief = async (kid: Kid, on = '2027-01-01') => (await sharesOf(w, kid, on)).map(row => [row.status, row.paid_cents, row.reason]);
const off = { status: 409, code: 'split_off' };

test('off is how it starts, and off means nobody sees it and nothing can be saved', async () => {
  assert.equal((await w.one(`select enabled from crm_feature_flags where key = 'split_payments'`)).enabled, false);
  const s = splitCalls(w);
  await s.december();
  await splitsOn(w, false);
  const { kid, pat, lee } = await s.family();
  assert.deepEqual(await s.staff('GET', `splits?memberId=${kid.member}`), { off: true, saved: false, splits: [] });
  assert.deepEqual((await s.staff('GET', 'splits/unpaid')).shares, []);
  assert.deepEqual((await s.staff('GET', 'splits/tasks')).tasks, []);
  await assert.rejects(s.save(s.halves(kid, pat, lee)), off);
  await assert.rejects(s.staff('POST', 'splits', { ...s.halves(kid, pat, lee), previewKey: 'x' }), off);
  await assert.rejects(s.staff('POST', 'splits/payer', { memberId: kid.member, firstName: 'Lee', lastName: 'Sample' }), off);
  assert.deepEqual(await s.portal(pat, kid), { readOnly: false, separate: false, you: null, shares: [], open: [], contactEmail: null, note: null });
  await assert.rejects(s.portal(pat, kid, { id: 'x', agreeKey: 'x', agree: true }), off);
  assert.equal((await w.rows('select id from payment_splits')).length, 0);
  assert.equal((await w.rows(`select 1 from guardians where first_name = 'Lee'`)).length, 1);
});

test('turned off after a split was saved: nobody is charged and nothing is lost, and it goes on when it is on again', async () => {
  const s = splitCalls(w);
  const kid = await splitKid(w);
  const [email] = await s.emails(kid.split);
  await s.staff('POST', `splits/${kid.split}/emails/send`, { requestKey: 'send-switch-000001', send: [{ slot: 1, emailKey: email.emailKey }] }).catch(() => null);
  const url = (await s.staff('POST', `splits/${kid.split}/payers/2/link`)).url as string;
  const token = s.tokenIn(url);
  await splitsOn(w, false);
  const before = JSON.stringify(await w.rows('select * from payment_splits'));

  const [line] = (await planBillingRun(w.pool as never, { on: '2027-01-01', locationIds: ['waunakee'] })).lines.filter(row => row.scheduleId === kid.schedule);
  assert.deepEqual([line.action === 'charge' || line.action === 'split', line.reason, line.method], [false, 'split_off', null]);
  await run('2027-01-01');
  assert.equal(w.charges.length, 0, 'not by share and not as a whole bill');
  assert.equal((await w.rows('select 1 from recurring_billing_items where schedule_id = $1', [kid.schedule])).length, 0);

  assert.deepEqual(await s.staff('GET', `splits?memberId=${kid.member}`), { off: true, saved: true, splits: [] });
  assert.equal((await s.link('open', token)).state, 'ended');
  await assert.rejects(s.link('complete', token), off);
  for (const path of ['end', 'emails/send', 'payers/1/agreed', 'payers/2/link']) await assert.rejects(s.staff('POST', `splits/${kid.split}/${path}`, {}), off, path);
  // One parent still never sees the other one's card.
  const login = w.login({ role: 'guardian', email: kid.lee.email, familyIds: [kid.family], platformRole: undefined, canFinance: undefined });
  const wallet = JSON.stringify((await w.call(login, 'GET', '/v1/me/payment-methods')).body);
  assert.ok(wallet.includes(kid.lee.profile.slice(-4)) && !wallet.includes(`ending ${kid.pat.profile.slice(-4)}`), wallet);
  assert.equal(JSON.stringify(await w.rows('select * from payment_splits')), before);

  await splitsOn(w);
  assert.equal((await s.link('open', token)).state === 'ended', false, 'the link works again');
  await run('2027-01-02');
  assert.deepEqual(w.charges.map(charge => charge.cents), [10450, 10450]);
  assert.equal((await w.item(kid, '2027-01-01')).status, 'settled');
});

test('turned off with a share still owed: it is not tried again, and staff can still write down that it was paid', async () => {
  const s = splitCalls(w);
  const kid = await splitKid(w);
  w.answers.set(kid.lee.profile, ['decline']);
  await run('2027-01-01');
  await splitsOn(w, false);
  await w.through('2027-01-02', '2027-01-12');
  assert.equal(w.charges.length, 2, 'only the first morning');
  w.at('2027-01-12');
  const [share] = (await s.staff('GET', 'splits/unpaid')).shares;
  assert.deepEqual([share.leftCents, share.chargeNow, share.canQueue], [10450, null, false]);
  for (const act of ['charge', 'retry']) await assert.rejects(s.staff('POST', `shares/${share.id}/${act}`, { expectedCents: 10450 }), off);
  await s.staff('POST', `shares/${share.id}/record`, { method: 'check', checkNumber: '10', amountCents: 10450, paidOn: '2027-01-11', requestKey: 'share-hand-switch-01' });
  assert.equal((await w.item(kid, '2027-01-01')).status, 'settled');
});

test('a declined share is told to the parent it belongs to, and to nobody else', async () => {
  await w.pool.query('update recurring_billing_config set decline_notices = true');
  const kid = await splitKid(w);
  w.answers.set(kid.lee.profile, ['decline']);
  await run('2027-01-01');
  assert.deepEqual(to(), [kid.lee.email]);
  const words = mail[0].subject + mail[0].text + mail[0].html;
  assert.match(words, /\$104\.50/);
  assert.doesNotMatch(words, /Pat|\$209/);
});

test('a receipt for a share goes only to the parent who paid it, and only when they asked for receipts', async () => {
  const kid = await splitKid(w);
  await run('2027-01-01');
  assert.deepEqual(to(), []);
  for (const payer of [kid.pat, kid.lee]) {
    const login = w.login({ role: 'guardian', email: payer.email, familyIds: [kid.family], platformRole: undefined, canFinance: undefined });
    if (payer === kid.lee) assert.equal((await w.call(login, 'PUT', '/v1/me/receipts', { on: true })).status, 200);
  }
  await run('2027-02-01');
  assert.equal(w.charges.length, 4);
  assert.deepEqual(to(), [kid.lee.email]);
  assert.doesNotMatch(mail[0].text + mail[0].html, /Pat|\$209/);
});

test('a card the card network does not know was not a try, and the other parent is still charged', async () => {
  const kid = await splitKid(w);
  w.answers.set(kid.pat.profile, ['gone']);
  await run('2027-01-01');
  const [pat, lee] = await sharesOf(w, kid, '2027-01-01');
  assert.deepEqual([pat.status, pat.attempt_count, pat.needs_staff, pat.reason], ['error', 0, true, 'record_not_found']);
  assert.deepEqual([lee.status, lee.paid_cents], ['paid', 10450]);
  await w.through('2027-01-02', '2027-01-10');
  assert.equal(w.charges.length, 2, 'staff look at it first');
});

test('cash for a share is given back: that share is owed again, and the other one stays paid', async () => {
  const kid = await splitKid(w, { hand: [2] });
  await run('2027-01-01');
  const lee = (await sharesOf(w, kid, '2027-01-01'))[1];
  await withTx(w.pool as any, client => recordShareByHand(client, lee.id, { method: 'cash', methodLabel: 'Cash', cents: 10450, paidOn: '2027-01-01', checkNumber: null, note: '', requestKey: 'cash-back-1', by: 'owner@example.test' }));
  assert.equal((await w.item(kid, '2027-01-01')).status, 'settled');
  const ref = String((await paymentsOf(w, kid)).find(row => row.payer_guardian_id === kid.lee.id)!.ref);
  await withTx(w.pool as any, async client => {
    const paid = (await loadPaidPayment(client as any, { paymentRef: ref }))!;
    await saveMoneyBack(client as any, { claimKey: 'cash-back', type: 'refund', paid, lines: paid.lines, on: '2027-01-03', transactionId: null, invoiceNumber: null, reason: 'Gave it back', actorEmail: 'owner@example.test' } as any);
  });
  assert.deepEqual(await brief(kid), [['paid', 10450, null], ['declined', 0, 'payment_refunded']]);
  const item = await w.item(kid, '2027-01-01');
  assert.deepEqual([item.status, item.live_claim], ['split', true]);
  await w.through('2027-01-04', '2027-01-10');
  assert.equal(w.charges.length, 1, 'nobody is charged for it by itself');
});

test('a bill with shares can never become a whole bill that one parent is charged for', async () => {
  const kid = await splitKid(w);
  w.answers.set(kid.lee.profile, ['decline']);
  await run('2027-01-01');
  for (const status of ['planned', 'charged', 'declined', 'skipped']) await assert.rejects(w.pool.query('update recurring_billing_items set status = $1 where schedule_id = $2', [status, kid.schedule]), /unpaid share|has shares|split between/);
});

test('the setup email says it is new and that cards are private, and never names the other parent', async () => {
  const s = splitCalls(w);
  await s.december();
  await splitsOn(w);
  const { kid, pat, lee } = await s.family({ name: 'Ana' });
  const { split } = await s.save(s.halves(kid, pat, lee));
  const emails = await s.emails(split.id);
  for (const [email, other] of [[emails[0], 'Lee'], [emails[1], 'Pat']] as const) {
    assert.match(email.text, /We have something new\. Two parents can now split Ana's tuition, and each parent adds their own card or bank account\./);
    assert.match(email.text, /Your card stays private\. You cannot see the other parent's card, and they cannot see yours\./);
    assert.match(email.text, /\$209\.00 each month[\s\S]*your share is 50%, \$104\.50 each month/);
    assert.doesNotMatch(email.text + email.subject + email.html, new RegExp(`${other}|divorc|separat`, 'i'));
  }
});
