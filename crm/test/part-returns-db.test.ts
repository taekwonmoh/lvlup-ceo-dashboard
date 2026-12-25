/**
 * The bank, or a card dispute, can take one payment back in parts. Every part is owed again,
 * once, and what the family paid in between stays paid. A real local database, invented people.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { handleBillingActions } from '../src/billing-actions.ts';
import { reopenReturnedBill } from '../src/billing-items.ts';
import { loadPaidPayment, saveMoneyBack, saveOutsideMoneyBack } from '../src/money-back.ts';
import { withTx } from '../src/query.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_part_returns_test'); });
after(async () => { await w.pool.end(); });
beforeEach(() => w.reset());

const JAN = '2027-01-01';
let n = 0;
const db = () => w.pool as any;
const cardPayment = async (kid: Kid) => String((await w.one(`select payment_ref::text as ref from manual_payments where family_id = $1 and entry_type = 'payment' and source = 'recurring' limit 1`, [kid.family])).ref);
/** Money the bank took. Answers how much was saved. */
const takes = (ref: string, amountCents: number | null, type: 'return' | 'chargeback' = 'chargeback') => withTx(db(), async client =>
  saveOutsideMoneyBack(client, (await loadPaidPayment(client as any, { paymentRef: ref }))!, { claimKey: `part-${++n}`, type, transactionId: String(70000000000 + n), on: w.today(), reason: 'Test', amountCents }));
/** The bill, and the row the profile and reports read. */
const bill = async (kid: Kid, on = JAN) => {
  const item = await w.item(kid, on);
  const row = await w.one(`select status, amount_cents from billing_charge_ledger where membership_id = $1 and period_on = $2::date`, [kid.membership, on]);
  return [item.status, item.needs_staff, item.total_cents, row.status, row.status === 'failed' ? row.amount_cents : null];
};
const open = (cents: number) => ['declined', true, cents, 'failed', cents];
const owner = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9e9 } as any;
const ask = async (method: string, path: string, body: Record<string, unknown> = {}) => {
  const url = new URL('http://x' + path);
  return (await handleBillingActions({ method, parts: url.pathname.split('/').filter(Boolean), search: url.searchParams, actor: owner, body, pool: db(), env: ENV as any, deps: w.deps() })).body as any;
};
const waiting = async () => (await ask('GET', '/v1/admin/billing/attention')).items.map((row: any) => [row.reason, row.totalCents, row.chargeNow]);

test('a month disputed in two parts is owed whole, and a third notice adds nothing', async () => {
  const kid = await w.kid();
  await w.run();
  const ref = await cardPayment(kid);
  assert.equal(await takes(ref, 4000), 4000);
  assert.deepEqual(await bill(kid), open(4000));
  assert.equal(await takes(ref, 6000), 6000);
  assert.deepEqual(await bill(kid), open(10000));
  assert.equal(await takes(ref, 6000), 0);
  assert.deepEqual(await bill(kid), open(10000));
  assert.deepEqual(await waiting(), [['payment_disputed', 10000, null]]);
  await w.through('2027-01-02', '2027-01-12');
  assert.equal(w.charges.length, 1, 'no card is tried for it');
  await w.deskPaid(kid.family, '2027-01-13', 10000);
  await w.at('2027-01-13').run();
  assert.equal((await w.item(kid, JAN)).status, 'settled');
});

test('the same with a card fee on the payment: the parts add up to the tuition', async () => {
  await w.pool.query(`update merchant_accounts set pass_through = true where location_id = 'waunakee'`);
  const kid = await w.kid();
  await w.run();
  assert.deepEqual(w.charges.map(charge => charge.cents), [10300]);
  const ref = await cardPayment(kid);
  await takes(ref, 3333);
  await takes(ref, 3333);
  await takes(ref, null);
  assert.deepEqual(await bill(kid), open(10000));
});

test('the first part was paid at the desk, so only the second part is asked for', async () => {
  const kid = await w.kid();
  await w.run();
  const ref = await cardPayment(kid);
  await takes(ref, 4000);
  await w.deskPaid(kid.family, '2027-01-08', 4000);
  await w.at('2027-01-08').run();
  assert.equal((await w.item(kid, JAN)).status, 'settled');
  await w.at('2027-01-09');
  await takes(ref, 6000);
  assert.deepEqual(await bill(kid), open(6000));
  await w.run();
  assert.deepEqual(await bill(kid), open(6000), 'the first desk payment is not used twice');
  await w.deskPaid(kid.family, '2027-01-10', 6000);
  await w.at('2027-01-10').run();
  const item = await w.item(kid, JAN);
  assert.deepEqual([item.status, item.settled_with.map((part: any) => part.cents)], ['settled', [4000, 6000]]);
});

test('somebody let the first part go: the second part is still asked for', async () => {
  const kid = await w.kid();
  await w.run();
  const ref = await cardPayment(kid);
  await takes(ref, 4000);
  await ask('POST', `/v1/admin/billing/items/${(await w.item(kid, JAN)).id}/resolve`, { action: 'waive', note: 'Agreed with the family' });
  assert.equal((await w.item(kid, JAN)).status, 'waived');
  await takes(ref, 6000);
  assert.deepEqual(await bill(kid), open(6000));
});

test('a charge that was stopped, and is then listed as returned, is asked for once', async () => {
  const [kid, paid] = [await w.kid(), await w.kid()];
  await w.run();
  for (const one of [kid, paid]) await withTx(db(), async client => reopenReturnedBill(client, String((await w.item(one, JAN)).gateway_transaction_id)));
  assert.deepEqual([await bill(kid), await bill(paid)], [open(10000), open(10000)]);
  await w.deskPaid(paid.family, '2027-01-04', 10000);
  await w.at('2027-01-04').run();
  for (const one of [kid, paid]) await takes(await cardPayment(one), null, 'return');
  assert.deepEqual(await bill(kid), open(10000));
  assert.equal((await w.item(paid, JAN)).status, 'settled');
});

test('one register payment for two children, taken back in parts, opens both bills for what is gone', async () => {
  const first = await w.kid({ dueOn: '2027-01-05', started: '2026-12-20' });
  const second = await w.kid({ family: first.family, dueOn: '2027-01-06', started: '2026-12-20' });
  const paid = await w.deskPaid(first.family, '2027-01-04', 20000, { method: 'card', source: 'pos', transactionId: '60000000777' });
  await w.at('2027-01-06').run();
  const ref = String(paid.paymentRef);
  await takes(ref, 2500);
  assert.deepEqual(await bill(second, '2027-01-06'), open(2500));
  await takes(ref, 5000);
  assert.deepEqual([await bill(second, '2027-01-06'), (await w.item(first, '2027-01-05')).status], [open(7500), 'settled']);
  await takes(ref, null);
  assert.deepEqual([await bill(second, '2027-01-06'), await bill(first, '2027-01-05')], [open(10000), open(10000)]);
});

test('the desk money for a disputed part is given back: that part is owed again, at the register only', async () => {
  const kid = await w.kid();
  await w.run();
  const card = await cardPayment(kid);
  await takes(card, 4000);
  const desk = await w.deskPaid(kid.family, '2027-01-08', 4000, { memberId: kid.member, membershipId: kid.membership, periodOn: JAN });
  await w.at('2027-01-08').run();
  await takes(card, 3000);
  assert.deepEqual(await bill(kid), open(3000));
  await withTx(db(), async client => {
    const paid = (await loadPaidPayment(client as any, { paymentRef: String(desk.paymentRef) }))!;
    await saveMoneyBack(client, { claimKey: `part-${++n}`, type: 'refund', paid, lines: paid.lines, on: w.today(), transactionId: null, invoiceNumber: null, reason: 'Rung up wrong', actorEmail: 'desk@example.test' });
  });
  assert.deepEqual(await bill(kid), open(7000));
  // The card paid this bill once already, so it is not offered again.
  assert.deepEqual(await waiting(), [['payment_disputed', 7000, null]]);
});
