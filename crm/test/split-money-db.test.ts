import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { reconcileWebhookEvent } from '../src/authnet-webhook.ts';
import { shareInvoiceNumber } from '../src/billing-plan.ts';
import { paidTwice } from '../src/billing-gymdesk-check.ts';
import { endMembership } from '../src/billing-schedule.ts';
import { closeStaleShares, placePayment, recordShareByHand, stopShare, waiveShare, type HandPayment } from '../src/split-shares.ts';
import { paidWords } from '../src/split-unpaid.ts';
import { loadPaidPayment, saveMoneyBack, saveOutsideMoneyBack, splitRefund } from '../src/money-back.ts';
import { sweepUnrecordedPayments } from '../src/payments-ledger.ts';
import { withTx } from '../src/query.ts';
import { makeWorld, type World } from './billing-world.ts';
import { paymentsOf, sharesOf, splitKid, type SplitKid } from './split-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_split_money_test'); });
after(async () => { await w.pool.end(); });

const pool = () => w.pool as any;
const tx = <T>(work: (client: any) => Promise<T>) => withTx(pool(), work);
const brief = async (kid: SplitKid, dueOn = '2027-01-01') => (await sharesOf(w, kid, dueOn)).map(share => [share.status, share.paid_cents, share.reason]);
const ledger = (kid: SplitKid) => w.one(`select status, amount_cents from billing_charge_ledger where membership_id = $1 and period_on = '2027-01-01'`, [kid.membership]);
const hand = (over: Partial<HandPayment> = {}): HandPayment => ({ method: 'cash', methodLabel: 'Cash', cents: 10450, paidOn: '2027-01-03', checkNumber: null, note: '', by: 'desk@example.test', requestKey: 'a', ...over });
const paid = async (kid: SplitKid, slot: 1 | 2) => (await loadPaidPayment(pool(), { paymentRef: (await paymentsOf(w, kid)).find(row => row.claim_key.endsWith(':' + slot) && row.entry_type === 'payment')!.ref }))!;

test('by hand: part, then the rest, and never more than is owed', async () => {
  await w.reset();
  const kid = await splitKid(w, { hand: [2] });
  await w.run();
  const [, lee] = await sharesOf(w, kid, '2027-01-01');
  assert.deepEqual(await tx(client => recordShareByHand(client, lee.id, hand({ cents: 4000 }))).then(({ leftCents, duplicate }) => [leftCents, duplicate]), [6450, false]);
  assert.deepEqual(await tx(client => recordShareByHand(client, lee.id, hand({ cents: 4000 }))).then(({ leftCents, duplicate }) => [leftCents, duplicate]), [6450, true]);
  assert.deepEqual(await ledger(kid), { status: 'failed', amount_cents: 6450 });
  await assert.rejects(tx(client => recordShareByHand(client, lee.id, hand({ cents: 6451, requestKey: 'b' }))), { code: 'more_than_due' });
  await tx(client => recordShareByHand(client, lee.id, hand({ cents: 6450, requestKey: 'c', method: 'check', methodLabel: 'Check #12', checkNumber: '12' })));
  assert.deepEqual(await brief(kid), [['paid', 10450, null], ['paid', 10450, null]]);
  const item = await w.item(kid, '2027-01-01');
  assert.deepEqual([item.status, item.settled_with.reduce((sum: number, part: any) => sum + part.cents, 0)], ['settled', 20900]);
  const rows = await paymentsOf(w, kid);
  assert.equal(rows.reduce((sum, row) => sum + row.amount_cents, 0), 20900);
  assert.deepEqual(rows.slice(1).map(row => [row.source, row.payer_guardian_id, row.fee_cents]), [['split_hand', kid.lee.id, 0], ['split_hand', kid.lee.id, 0]]);
  await assert.rejects(tx(client => recordShareByHand(client, lee.id, hand({ requestKey: 'd' }))), { code: 'already_closed' });
  // It does not pay February as well.
  await w.at('2027-02-01').run();
  assert.deepEqual((await brief(kid, '2027-02-01'))[1], ['due', 0, 'pays_by_hand']);
});

test('not owed: one share, then both', async () => {
  await w.reset();
  const [one, both] = [await splitKid(w, { hand: [2] }), await splitKid(w, { hand: [1, 2] })];
  await w.run();
  const note = { by: 'desk@example.test', note: 'Scholarship' };
  await tx(async client => waiveShare(client, (await sharesOf(w, one, '2027-01-01'))[1].id, note));
  assert.equal((await w.item(one, '2027-01-01')).status, 'settled');
  for (const share of await sharesOf(w, both, '2027-01-01')) await tx(client => waiveShare(client, share.id, note));
  assert.equal((await w.item(both, '2027-01-01')).status, 'waived');
  assert.equal((await ledger(both)).status, 'waived');
  assert.equal(await w.nextBill(both), '2027-02-01');
});

test('a register payment is put on the payer staff choose', async () => {
  await w.reset();
  const kid = await splitKid(w, { hand: [2] });
  await w.run();
  const saved = await w.deskPaid(kid.family, '2027-01-04', 10450);
  const [pat, lee] = await sharesOf(w, kid, '2027-01-01');
  await assert.rejects(tx(client => placePayment(client, pat.id, { paymentRef: saved.paymentRef!, by: 'x' })), { code: 'already_closed' });
  assert.equal(await tx(client => placePayment(client, lee.id, { paymentRef: saved.paymentRef!, by: 'x' })), 10450);
  assert.equal((await w.item(kid, '2027-01-01')).status, 'settled');
  assert.equal((await w.one(`select payer_guardian_id from manual_payments where payment_ref = $1`, [saved.paymentRef])).payer_guardian_id, kid.lee.id);
  const other = await splitKid(w, { hand: [1, 2] });
  await w.run();
  await assert.rejects(tx(async client => placePayment(client, (await sharesOf(w, other, '2027-01-01'))[0].id, { paymentRef: saved.paymentRef!, by: 'x' })), { code: 'payment_not_found' });
});

test('a returned payment reopens only that share', async () => {
  await w.reset();
  const kid = await splitKid(w);
  await w.run();
  const patBefore = (await sharesOf(w, kid, '2027-01-01'))[0];
  const back = await tx(async client => saveOutsideMoneyBack(client, await paid(kid, 2), { claimKey: 'return:1', type: 'return', transactionId: '70000000001', on: '2027-01-05', reason: 'Returned' }));
  assert.equal(back, 10450);
  assert.deepEqual(await brief(kid), [['paid', 10450, null], ['declined', 0, 'payment_returned']]);
  assert.deepEqual((await sharesOf(w, kid, '2027-01-01'))[0], patBefore);
  const item = await w.item(kid, '2027-01-01');
  assert.deepEqual([item.status, item.live_claim, item.amount_cents, item.settled_with.length], ['split', true, 20900, 1]);
  assert.deepEqual(await ledger(kid), { status: 'failed', amount_cents: 10450 });
  const rows = (await paymentsOf(w, kid)).filter(row => row.entry_type === 'return');
  assert.deepEqual([rows[0].payer_guardian_id, rows[0].amount_cents], [kid.lee.id, -10450]);
  // Nobody is charged again by itself, and the returned payment does not count again.
  const before = w.charges.length;
  await w.through('2027-01-06', '2027-01-20');
  assert.equal(w.charges.length, before);
  assert.deepEqual((await brief(kid))[1], ['declined', 0, 'payment_returned']);
  const lee = (await sharesOf(w, kid, '2027-01-01'))[1];
  await tx(client => recordShareByHand(client, lee.id, hand({ requestKey: 'r' })));
  assert.equal((await w.item(kid, '2027-01-01')).status, 'settled');
});

test('a return on a bill that is still half open touches one share', async () => {
  await w.reset();
  const kid = await splitKid(w, { hand: [2] });
  await w.run();
  await tx(async client => saveOutsideMoneyBack(client, await paid(kid, 1), { claimKey: 'return:2', type: 'chargeback', transactionId: '70000000002', on: '2027-01-05', reason: 'Dispute' }));
  assert.deepEqual(await brief(kid), [['declined', 0, 'payment_returned'], ['due', 0, 'pays_by_hand']]);
  assert.deepEqual(await ledger(kid), { status: 'failed', amount_cents: 20900 });
});

test('a refund closes nothing and reopens nothing, and the credit goes back only when both are refunded', async () => {
  await w.reset();
  const kid = await splitKid(w);
  await w.pool.query(`insert into tuition_credits (location_id, family_id, member_id, amount_cents, remaining_cents, reason) values ('waunakee', $1, $2, 900, 900, 'manual_staff')`, [kid.family, kid.member]);
  await w.run();
  assert.deepEqual(w.charges.map(charge => charge.cents), [10000, 10000]);
  const left = async () => (await w.one(`select remaining_cents from tuition_credits where family_id = $1`, [kid.family])).remaining_cents;
  const refund = (slot: 1 | 2, cents: number, key: string) => tx(async client => {
    const payment = await paid(kid, slot);
    return saveMoneyBack(client, { claimKey: key, type: 'refund', paid: payment, lines: splitRefund(payment.lines, [], cents), on: '2027-01-04', transactionId: '7100000000' + slot, invoiceNumber: null, reason: 'Moved', actorEmail: 'x' });
  });
  await refund(1, 10000, 'refund-1');
  assert.equal(await left(), 0);
  assert.deepEqual((await brief(kid)).map(row => row[0]), ['paid', 'paid']);
  assert.equal((await w.item(kid, '2027-01-01')).status, 'settled');
  await refund(2, 10000, 'refund-2');
  assert.equal(await left(), 900);
  assert.equal((await paymentsOf(w, kid)).reduce((sum, row) => sum + row.amount_cents, 0), 0);
});

const notice = (over: Record<string, unknown>, eventType = 'net.authorize.payment.authcapture.created', transId = '61234567890') => ({
  notificationId: 'n', eventType, transId, payload: { responseCode: '1', id: transId, ...over },
}) as any;

test('Authorize.net says later that a share went through', async () => {
  await w.reset();
  await w.pool.query(`update merchant_accounts set pass_through = true`);
  const kid = await splitKid(w);
  w.answers.set(kid.lee.profile, ['drop']);
  await w.run();
  const invoiceNumber = shareInvoiceNumber(kid.schedule, '2027-01-01', 2);
  // A notice about payer 1's number, or for another amount, is not this share.
  assert.equal(await tx(client => reconcileWebhookEvent(client, notice({ invoiceNumber: shareInvoiceNumber(kid.schedule, '2027-01-01', 1), authAmount: 107.64 }), '2027-01-01')), 'unmatched');
  assert.equal(await tx(client => reconcileWebhookEvent(client, notice({ invoiceNumber, authAmount: 104.5 }), '2027-01-01')), 'unmatched');
  const cents = w.charges.at(-1)!.cents;
  assert.equal(await tx(client => reconcileWebhookEvent(client, notice({ invoiceNumber, authAmount: cents / 100 }), '2027-01-01')), 'settled');
  assert.equal(await tx(client => reconcileWebhookEvent(client, notice({ invoiceNumber, authAmount: cents / 100 }), '2027-01-01')), 'confirmed');
  assert.deepEqual((await brief(kid)).map(row => row[0]), ['paid', 'paid']);
  assert.equal((await w.item(kid, '2027-01-01')).status, 'settled');
  const row = (await paymentsOf(w, kid)).find(payment => payment.claim_key.endsWith(':2'))!;
  assert.deepEqual([row.amount_cents, row.amount_cents + row.fee_cents, row.payer_guardian_id, row.gateway_trans_id], [10450, cents, kid.lee.id, '61234567890']);
  // Then it was stopped: only this share is open again, and the next run does not count it again.
  assert.equal(await tx(client => reconcileWebhookEvent(client, notice({}, 'net.authorize.payment.fraud.declined'), '2027-01-02')), 'staff_note');
  assert.deepEqual(await brief(kid), [['paid', 10450, null], ['declined', 0, 'payment_returned']]);
  await w.at('2027-01-02').run();
  assert.deepEqual((await brief(kid))[1][0], 'declined');
});

test('staff look an unclear share up', async () => {
  await w.reset();
  const [yes, no] = [await splitKid(w), await splitKid(w)];
  for (const kid of [yes, no]) w.answers.set(kid.lee.profile, ['drop']);
  await w.run();
  await w.pool.query(`update recurring_billing_shares set updated_at = now() - interval '1 hour'`);
  const owner = w.login();
  const { charges } = (await w.call(owner, 'GET', '/v1/billing/charges-to-check')).body;
  assert.equal(charges.length, 2);
  const mine = charges.find((row: any) => row.key === `recurring:${yes.schedule}:2027-01-01:2`);
  assert.deepEqual([mine.amountCents, mine.invoiceNumber, mine.description], [10450, shareInvoiceNumber(yes.schedule, '2027-01-01', 2), `Tuition due 2027-01-01, Lee Sample's share`]);
  const answer = (kid: SplitKid, body: unknown, who = owner) => w.call(who, 'POST', `/v1/billing/charges-to-check/${encodeURIComponent(`recurring:${kid.schedule}:2027-01-01:2`)}`, body);
  const used = (await sharesOf(w, yes, '2027-01-01'))[0].gateway_transaction_id;
  assert.deepEqual([(await answer(yes, { outcome: 'charged', transactionId: used })).status], [409]);
  assert.equal((await answer(yes, { outcome: 'charged', transactionId: '65555555555' })).status, 200);
  assert.equal((await answer(no, { outcome: 'not_charged' })).status, 200);
  assert.equal((await answer(no, { outcome: 'not_charged' })).status, 404);
  assert.equal((await w.item(yes, '2027-01-01')).status, 'settled');
  assert.deepEqual((await brief(no))[1], ['declined', 0, 'answered_not_charged']);
});

test('a payment that was not saved is added by the sweep, and put on its share', async () => {
  await w.reset();
  const kid = await splitKid(w);
  await w.run();
  await w.pool.query(`delete from manual_payments where claim_key like '%:2'`);
  await w.pool.query(`update recurring_billing_items set settled_with = (select jsonb_agg(part) from jsonb_array_elements(settled_with) part where (part->>'share') <> $1)`, [(await sharesOf(w, kid, '2027-01-01'))[1].id]);
  await w.pool.query(`update recurring_billing_shares set updated_at = now() - interval '1 hour'`);
  assert.deepEqual(await sweepUnrecordedPayments(pool()), { found: 1, recorded: 1 });
  await closeStaleShares(pool(), new Date(0));
  assert.deepEqual(await sweepUnrecordedPayments(pool()), { found: 0, recorded: 0 });
  assert.equal((await w.item(kid, '2027-01-01')).settled_with.length, 2);
  assert.deepEqual((await paymentsOf(w, kid)).map(row => [row.amount_cents, row.payer_guardian_id, row.description]), [[10450, kid.pat.id, 'Standard (split payment)'], [10450, kid.lee.id, 'Standard (split payment)']]);
  // A share paid by hand is not something a card was charged for.
  const byHand = await splitKid(w, { hand: [2] });
  await w.run();
  await tx(async client => recordShareByHand(client, (await sharesOf(w, byHand, '2027-01-01'))[1].id, hand()));
  await w.pool.query(`update recurring_billing_shares set updated_at = now() - interval '1 hour'`);
  assert.deepEqual(await sweepUnrecordedPayments(pool()), { found: 0, recorded: 0 });
});

test('GymDesk also collected: a split bill counts once, until the money is given back', async () => {
  await w.reset();
  const kid = await splitKid(w);
  await w.run();
  await w.gymdeskPaid(kid, '2027-01-03', 20900);
  const found = () => paidTwice(pool(), { locationIds: ['waunakee'], on: '2027-01-05' });
  assert.deepEqual((await found()).map(row => [row.chargedCents, row.gymdeskCents]), [[20900, 20900]]);
  // The next bill waits for a person, and nobody is charged.
  await w.at('2027-02-01').run();
  assert.equal(w.charges.length, 2);
  for (const slot of [1, 2] as const) await tx(async client => { const payment = await paid(kid, slot); await saveMoneyBack(client, { claimKey: 'rf' + slot, type: 'refund', paid: payment, lines: payment.lines, on: '2027-02-01', transactionId: null, invoiceNumber: null, reason: 'Twice', actorEmail: 'x' }); });
  assert.deepEqual(await found(), []);
});

test('the lists show one row for each unpaid share, with whose it is', async () => {
  await w.reset();
  const kid = await splitKid(w, { hand: [1] });
  w.answers.set(kid.lee.profile, ['decline', 'decline', 'decline']);
  await w.run();
  const attention = async () => (await w.call(w.login(), 'GET', '/v1/admin/billing/attention')).body;
  // The clock of the routes is today's, so the day of the bill is long ago or ahead. The rows are the same.
  const { items, shares } = await attention();
  assert.deepEqual(items, []);
  assert.deepEqual(shares.map((row: any) => [row.payerName, row.leftCents, row.billState, row.status, row.canQueue]), [['Pat Sample', 10450, 'Not paid', 'due', false], ['Lee Sample', 10450, 'Not paid', 'declined', false]]);
  assert.ok(!JSON.stringify(shares).includes(kid.lee.profile));
  const failed = (await w.call(w.login(), 'GET', '/v1/billing/failed-payments')).body.payments;
  assert.deepEqual(failed.map((row: any) => [row.kind, row.payerName, row.amountCents]), [['share', 'Lee Sample', 10450]]);
  const item = await w.item(kid, '2027-01-01');
  for (const [path, body] of [['retry', { confirm: true, expectedCents: 1 }], ['resolve', { action: 'waive', note: 'x' }]] as const) {
    assert.deepEqual((await w.call(w.login(), 'POST', `/v1/admin/billing/items/${item.id}/${path}`, body)).body.error.code, 'bill_is_split');
  }
});

test('cancelling flags the open shares, and stopping one makes it by hand', async () => {
  await w.reset();
  const [gone, stopped] = [await splitKid(w), await splitKid(w)];
  for (const kid of [gone, stopped]) w.answers.set(kid.lee.profile, ['decline']);
  await w.run();
  await tx(client => endMembership(client, { membershipId: gone.membership, endsOn: '2027-01-02', today: '2027-01-02' }));
  assert.deepEqual((await sharesOf(w, gone, '2027-01-01')).map(share => [share.status, share.needs_staff, share.retry_on]), [['paid', false, null], ['declined', true, null]]);
  await tx(async client => stopShare(client, (await sharesOf(w, stopped, '2027-01-01'))[1].id));
  await w.through('2027-01-02', '2027-01-08');
  assert.equal(w.charges.length, 4);
});

test('the words for how much of a bill is paid', () => {
  assert.deepEqual([paidWords(0, 20900), paidWords(10450, 20900), paidWords(10451, 20901), paidWords(6270, 20900), paidWords(20900, 20900)],
    ['Not paid', 'Half paid', 'Half paid', 'Part paid: $62.70 of $209.00', 'Paid']);
});
