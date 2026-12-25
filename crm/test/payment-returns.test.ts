/** The daily check for returned bank payments, card disputes, and refunds made outside the CRM. */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { sweepUnrecordedRefunds } from '../src/money-back.ts';
import { checkReturnsForSchools } from '../src/payment-returns.ts';
import { allowRefunds, call, clearMoney, closeDesk, ENV, gateway, MEMBER, openDesk, owner, paidByCard, pool, type FakeTransaction } from './money-desk.ts';

before(() => openDesk('crm_payment_returns_test'));
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  await pool.query(`update payment_controls set check_returns = true`);
});

const NOW = new Date('2027-01-20T12:00:00Z');
const check = (now = NOW) => checkReturnsForSchools(pool as any, ENV as any, { now });
const batch = (login: string, batchId: string, settledAt = '2027-01-19T04:00:00Z') => gateway.batches.push({ batchId, login, settledAt });
const settled = (id: string, txn: Partial<FakeTransaction>) =>
  gateway.transactions.set(id, { status: 'settledSuccessfully', amount: '21.10', login: 'login-waunakee', batchId: 'b1', ...txn });
const back = async (ref: string) => (await pool.query(`select entry_type, sum(total_cents)::int as cents, max(note) as note, max(to_char(paid_on, 'YYYY-MM-DD')) as day
  from manual_payments where refund_of = $1 group by claim_key, entry_type order by 2`, [ref])).rows;
const tasks = async () => (await pool.query(`select * from billing_staff_tasks order by created_at`)).rows;

test('nothing is read while the switch is off', async () => {
  await pool.query(`update payment_controls set check_returns = false`);
  assert.deepEqual(await check(), { on: false, schools: [] });
  assert.equal(gateway.sent.length, 0);
});

test('a returned bank payment is saved as its own negative entry with a staff note, once', async () => {
  const sale = await paidByCard({ method: 'bank', methodLabel: 'Bank ending 6789', brand: null, last4: null });
  batch('login-waunakee', 'b1');
  settled('500001', { status: 'returnedItem', refTransId: sale.transactionId, returnedItems: [{ id: '500001', code: 'R01', description: 'Insufficient funds.', dateUTC: '2027-01-19T04:00:00Z' }] });
  // The payment is in the batch too, and it lists the same return under another number.
  Object.assign(gateway.transactions.get(sale.transactionId)!, { batchId: 'b1', hasReturnedItems: true, returnedItems: { returnedItem: { id: '777', code: 'R01', description: 'Insufficient funds.', dateUTC: '2027-01-19T04:00:00Z' } } });
  const first = await check();
  assert.deepEqual(first.schools.find(school => school.merchantLocationId === 'waunakee'), { merchantLocationId: 'waunakee', returned: 1, refunds: 0, problem: null });
  assert.deepEqual(await back(sale.ref), [{ entry_type: 'return', cents: -2110, note: 'Returned by the bank. Insufficient funds.', day: '2027-01-18' }]);
  const [task] = await tasks();
  assert.deepEqual([task.title, task.member_id, task.payment_ref], ['A bank payment was returned', MEMBER, sale.ref]);
  assert.match(task.body, /\$21\.10.*Insufficient funds/);
  // Nobody writes to the family about a one-time bank payment, so the task says so.
  assert.match(task.body, /The family was not emailed about this, so please call them\.$/);
  await check(new Date('2027-01-21T12:00:00Z'));
  assert.equal((await back(sale.ref)).length + (await tasks()).length, 2);
  // It charged nobody and wrote to nobody.
  assert.equal(gateway.moneySent().length + gateway.emails.length, 0);
  assert.equal((await pool.query('select count(*)::int as n from billing_dunning')).rows[0].n, 0);
  // It cannot also be refunded.
  await allowRefunds();
  assert.equal((await call(owner, 'POST', `/v1/billing/payments/${sale.ref}/refund`, { amountCents: 1, reason: 'x', confirm: true, idempotencyKey: 'after-return-000001' })).status, 409);
});

test('a return is dated when the bank took the money back, not when the payment settled', async () => {
  const days: string[] = [];
  for (const [index, item] of [
    // 2:00 in the morning UTC on the 4th is still the 3rd in Chicago.
    { dateUTC: '2027-02-04T02:00:00Z', dateLocal: '2027-02-03T20:00:00' }, { dateUTC: '2027-02-04T02:00:00' }, { dateLocal: '2027-02-02T09:00:00' }, {},
  ].entries()) {
    const sale = await paidByCard({ method: 'bank', methodLabel: 'Bank ending 6789', brand: null, last4: null });
    Object.assign(gateway.transactions.get(sale.transactionId)!, { batchId: 'jan', hasReturnedItems: true, returnedItems: [{ id: `70000${index}`, code: 'R01', ...item }] });
    days.push(sale.ref);
  }
  // Listed as the payment itself: the batch is still the payment's own.
  const itself = await paidByCard({ method: 'bank', methodLabel: 'Bank ending 6789', brand: null, last4: null });
  Object.assign(gateway.transactions.get(itself.transactionId)!, { batchId: 'jan', status: 'returnedItem' });
  batch('login-waunakee', 'jan', '2027-01-31T20:00:00Z');
  await check(new Date('2027-02-05T12:00:00Z'));
  assert.deepEqual(await Promise.all([...days, itself.ref].map(async ref => (await back(ref))[0].day)), ['2027-02-03', '2027-02-03', '2027-02-02', '2027-02-05', '2027-02-05']);
});

test('a card dispute takes only what was still counted as paid', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  assert.equal((await call(owner, 'POST', `/v1/billing/payments/${sale.ref}/refund`, { amountCents: 610, reason: 'x', confirm: true, idempotencyKey: 'before-dispute-0001' })).status, 201);
  batch('login-waunakee', 'b1');
  settled('500002', { status: 'chargeback', refTransId: sale.transactionId });
  await check();
  assert.deepEqual((await back(sale.ref)).map(row => [row.entry_type, row.cents]), [['chargeback', -1500], ['refund', -610]]);
  assert.match((await tasks())[0].body, /Only \$15\.00/);
  // Winning it is a note. Nobody guesses at the ledger.
  settled('500003', { status: 'chargebackReversal', refTransId: sale.transactionId });
  await check();
  assert.equal((await back(sale.ref)).length, 2);
  assert.equal((await tasks())[1].title, 'A card dispute was decided for the school');
});

test('a refund made in Authorize.net is added, and our own is not added twice', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  const ours = await call(owner, 'POST', `/v1/billing/payments/${sale.ref}/refund`, { amountCents: 610, reason: 'x', confirm: true, idempotencyKey: 'our-own-refund-0001' });
  batch('login-waunakee', 'b1');
  Object.assign(gateway.transactions.get(ours.body.transactionId)!, { status: 'refundSettledSuccessfully', batchId: 'b1' });
  settled('500004', { status: 'refundSettledSuccessfully', refTransId: sale.transactionId, amount: '5.00' });
  settled('500005', { status: 'refundSettledSuccessfully', refTransId: '999999', amount: '5.00' });
  assert.equal((await check()).schools.find(school => school.merchantLocationId === 'waunakee')!.refunds, 1);
  await check();
  assert.deepEqual((await back(sale.ref)).map(row => row.cents), [-610, -500]);
});

test('our own approved refund that is missing from the ledger is saved once, as ours', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  const ours = await call(owner, 'POST', `/v1/billing/payments/${sale.ref}/refund`, { amountCents: 500, reason: 'x', confirm: true, idempotencyKey: 'missing-refund-0001' });
  await pool.query(`delete from manual_payments where refund_of = $1`, [sale.ref]);
  await pool.query(`update billing_gateway_claims set updated_at = '2027-01-18T18:00:00Z'`);
  batch('login-waunakee', 'b1');
  Object.assign(gateway.transactions.get(ours.body.transactionId)!, { status: 'refundSettledSuccessfully', batchId: 'b1' });
  await check();
  await pool.query(`update billing_gateway_claims set updated_at = now() - interval '1 day'`);
  assert.deepEqual(await sweepUnrecordedRefunds(pool as any), { found: 0, recorded: 0 });
  const rows = (await pool.query(`select claim_key, total_cents, to_char(paid_on, 'YYYY-MM-DD') as day from manual_payments where refund_of = $1`, [sale.ref])).rows;
  assert.deepEqual(rows, [{ claim_key: 'refund:missing-refund-0001', total_cents: -500, day: '2027-01-18' }]);
});

test('a refund whose answer was lost is settled by the check', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  gateway.answer = 'drop';
  assert.equal((await call(owner, 'POST', `/v1/billing/payments/${sale.ref}/refund`, { amountCents: 610, reason: 'x', confirm: true, idempotencyKey: 'lost-refund-000001' })).status, 502);
  const invoice = (await pool.query(`select invoice_number from billing_gateway_claims`)).rows[0].invoice_number;
  batch('login-waunakee', 'b1');
  settled('500006', { status: 'refundSettledSuccessfully', refTransId: sale.transactionId, amount: '6.10', invoice });
  await check();
  const [row] = (await pool.query(`select status, gateway_trans_id from billing_gateway_claims`)).rows;
  assert.deepEqual(row, { status: 'approved', gateway_trans_id: '500006' });
  assert.deepEqual((await back(sale.ref)).map(entry => entry.cents), [-610]);
});

test('the check and a person settling the same lost refund at once: both finish, and it is saved once', async () => {
  await allowRefunds();
  const sale = await paidByCard();
  gateway.answer = 'drop';
  assert.equal((await call(owner, 'POST', `/v1/billing/payments/${sale.ref}/refund`, { amountCents: 610, reason: 'x', confirm: true, idempotencyKey: 'lost-refund-000002' })).status, 502);
  const invoice = (await pool.query(`select invoice_number from billing_gateway_claims`)).rows[0].invoice_number;
  await pool.query(`update billing_gateway_claims set updated_at = now() - interval '10 minutes'`);
  batch('login-waunakee', 'b1');
  settled('500007', { status: 'refundSettledSuccessfully', refTransId: sale.transactionId, amount: '6.10', invoice });
  /** Holds one side just after the query that matches, for a moment, so the two overlap. */
  const slow = (match: RegExp) => {
    let arrived!: () => void; let used = false;
    const reached = new Promise<void>(resolve => { arrived = resolve; });
    const wrap = (db: any) => async (text: any, params?: any) => {
      const answer = await db.query(text, params);
      if (!used && match.test(String(text))) { used = true; arrived(); await new Promise(resolve => setTimeout(resolve, 400)); }
      return answer;
    };
    return { reached, pool: { query: wrap(pool), connect: async () => { const client = await pool.connect(); return { query: wrap(client), release: () => client.release() }; } } };
  };
  // The person has the refund open. The check starts and takes the payment's turn, if it is free.
  const person = slow(/for update$/);
  const settling = call(owner, 'POST', '/v1/billing/charges-to-check/' + encodeURIComponent('refund:lost-refund-000002'), { outcome: 'charged', transactionId: '500007' }, { pool: person.pool });
  const answered = settling.then(res => res.status, err => err.code);
  await person.reached;
  const job = await checkReturnsForSchools(pool as any, ENV as any, { now: NOW });
  assert.equal(await answered, 200);
  assert.deepEqual(job.schools.map(school => school.problem).filter(Boolean), []);
  assert.deepEqual((await back(sale.ref)).map(entry => entry.cents), [-610]);
});

test('a return on a GymDesk payment, or on one nobody knows, is only a note', async () => {
  await pool.query(
    `insert into imported_payments (location_id, gymdesk_member_id, member_id, gymdesk_ref, paid_on, amount_cents, status, kind, gateway_txn_ref)
     values ('waunakee', 'gd-1', $1, 'gd-returned', '2027-01-10', 17900, 'paid', 'membership', '600001')`, [MEMBER]);
  batch('login-waunakee', 'b1');
  batch('login-goninja-waunakee', 'b2');
  settled('500007', { status: 'returnedItem', refTransId: '600001', amount: '179.00' });
  settled('500008', { status: 'returnedItem', refTransId: '600002', login: 'login-goninja-waunakee', batchId: 'b2' });
  await check();
  assert.equal((await pool.query('select count(*)::int as n from manual_payments')).rows[0].n, 0);
  assert.deepEqual((await tasks()).map(row => [row.location_id, row.member_id]).sort(), [['goninjaW', null], ['waunakee', MEMBER]]);
});

test('one school that cannot be read is named, is read again from the same place, and does not stop the others', async () => {
  await pool.query(`insert into payment_return_checks (merchant_location_id, checked_through) values ('verona', '2027-01-10T00:00:00Z')`);
  const sale = await paidByCard();
  batch('login-waunakee', 'b1');
  batch('login-verona', 'v1');
  settled('500009', { status: 'returnedItem', refTransId: sale.transactionId });
  // Its details cannot be found, so Verona's check stops.
  settled('500010', { status: 'returnedItem', login: 'login-verona', batchId: 'v1' });
  const realFetch = globalThis.fetch;
  const failing = { fetch: (async (url: any, init: any) => String(init.body).includes('500010') ? new Response('busy', { status: 503 }) : realFetch(url, init)) as typeof fetch };
  const { schools } = await checkReturnsForSchools(pool as any, ENV as any, { now: NOW, deps: failing });
  assert.deepEqual(schools.map(school => [school.merchantLocationId, school.returned, !!school.problem]), [['goninja_waunakee', 0, false], ['verona', 0, true], ['waunakee', 1, false]]);
  const saved = (await pool.query(`select merchant_location_id, checked_through from payment_return_checks order by 1`)).rows;
  assert.equal(saved.find(row => row.merchant_location_id === 'verona').checked_through.toISOString(), '2027-01-10T00:00:00.000Z');
  assert.equal(saved.find(row => row.merchant_location_id === 'waunakee').checked_through.toISOString(), NOW.toISOString());
  assert.equal((await call(owner, 'GET', '/v1/billing/controls')).body.returnProblems[0].account, 'verona');
  gateway.reports = 'off';
  assert.match((await check()).schools[0].problem!, /Transaction Details API/);
});

test('the first check looks back two weeks and later ones read three days again', async () => {
  await check();
  await check(new Date('2027-01-21T12:00:00Z'));
  await check(new Date('2027-03-21T12:00:00Z'));
  const from = gateway.sent.filter(sent => sent.name === 'getSettledBatchListRequest' && sent.login === 'login-waunakee').map(sent => sent.body.firstSettlementDate);
  assert.deepEqual(from, ['2027-01-06T12:00:00Z', '2027-01-17T12:00:00Z', '2027-02-19T12:00:00Z']);
});
