/**
 * Past due, Still to come, and the sales tax report on a real local database: one rule each, and the
 * same number on every page. Invented families only. No network.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { salesTaxReport } from '../src/accounting-export.ts';
import { liveFinancialsSummary } from '../src/financials-live.ts';
import { listFailedPayments, handleFailedPayments } from '../src/failed-payments.ts';
import { stillToCome } from '../src/still-to-come.ts';
import { unpaidGymdeskFailures } from '../src/gymdesk-unpaid.ts';
import { chicagoToday } from '../src/dates.ts';
import { makeWorld, type World } from './billing-world.ts';

let w: World;
let ref = 0;
const TODAY = chicagoToday();
const person = (over: Record<string, unknown> = {}) => ({ role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9e9, ...over }) as any;
const owner = person();
const ALL = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];

before(async () => { w = await makeWorld('crm_owner_money_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => {
  await w.reset();
  await w.pool.query('truncate billing_dunning, scheduled_payment_overrides, imported_shop_orders, imported_pro_shop_sales, holds cascade');
});

const add = async (table: string, row: Record<string, unknown>) => {
  const names = Object.keys(row);
  await w.pool.query(`insert into ${table} (${names.join(', ')}) values (${names.map((_, i) => '$' + (i + 1)).join(', ')})`, Object.values(row));
};
const order = (over: Record<string, unknown>) => add('imported_shop_orders', { location_id: 'waunakee', gymdesk_ref: `or:${++ref}`, sold_on: '2026-11-12', amount_cents: 2000, tax_cents: 110, total_cents: 2110, status: 'paid', ...over });
const payment = (over: Record<string, unknown>) => add('imported_payments', { location_id: 'waunakee', gymdesk_member_id: '501', gymdesk_ref: `pay:${++ref}`, paid_on: '2026-11-10', status: 'paid', kind: 'membership', amount_cents: 10000, ...over });
const NOW = () => new Date(w.today() + 'T18:00:00Z');
const failed = () => listFailedPayments(w.pool as any, {} as any, ALL, NOW());

test('a declined bill is past due once, and paying it two days later takes it off', async () => {
  const kid = await w.kid({ name: 'Late' });
  w.answers.set(kid.profile, ['decline', 'decline']);
  await w.run();
  const one = await failed();
  assert.deepEqual([one.pastDue.cents, one.pastDue.count, one.pastDue.families, one.pastDue.bySchool.waunakee.cents], [10000, 1, 1, 10000]);
  // The second try is about the same bill.
  await w.at('2027-01-04').run();
  assert.deepEqual([(await failed()).pastDue.cents, (await failed()).pastDue.count], [10000, 1]);
  // The page and the number are the same list.
  const page = await failed();
  assert.equal(page.payments.reduce((sum, row) => sum + row.owedCents, 0), page.pastDue.cents);
  assert.equal(page.cards.reduce((sum, card) => sum + card.owedCents, 0), page.pastDue.cents);
  await w.at('2027-01-06').deskPaid(kid.family, '2027-01-06', 10000);
  assert.equal((await failed()).pastDue.cents, 0);
  await w.at('2027-01-07').run();
  assert.deepEqual([(await failed()).pastDue.cents, (await failed()).families], [0, 0]);
});

test('an old GymDesk follow-up that was paid since stays on the list and is not owed', async () => {
  const kid = await w.kid({ name: 'Old', dueOn: '2027-01-20' });
  await add('billing_dunning', { location_id: 'waunakee', member_id: kid.member, membership_id: kid.membership, invoice_number: 'inv-old', attempt: 1, last_attempt_on: '2026-12-20', membership_status: 'active', amount_cents: 5000, status: 'open', first_failed_on: '2026-12-20', decline_reason: 'Declined.' });
  assert.equal((await failed()).pastDue.cents, 5000);
  await w.gymdeskPaid(kid, '2026-12-22', 5000);
  const after = await failed();
  assert.deepEqual([after.pastDue.cents, after.payments.length], [0, 1]);
  assert.match(after.payments[0].note || '', /came in since/);
});

test('a GymDesk failure is on its own line, and is gone when a later payment covers it', async () => {
  const kid = await w.kid({ name: 'Gym', dueOn: '2027-01-20' });
  await w.gymdeskPaid(kid, '2026-12-10', 10000, { status: 'failed' });
  await w.gymdeskPaid(kid, '2026-12-12', 10000, { status: 'failed' });
  // Two people with no GymDesk number are two people.
  await payment({ gymdesk_member_id: '', billed_to: 'First Person', status: 'failed', paid_on: '2026-12-11', amount_cents: 3000 });
  await payment({ gymdesk_member_id: '', billed_to: 'Second Person', status: 'failed', paid_on: '2026-12-11', amount_cents: 3000 });
  const list = await unpaidGymdeskFailures(w.pool as any, ALL, '2027-01-01');
  assert.deepEqual(list.map(row => [row.memberName, row.amountCents]).sort(), [['First Person', 3000], ['Gym Sample', 10000], ['Second Person', 3000]]);
  await w.gymdeskPaid(kid, '2026-12-14', 10000);
  assert.deepEqual((await unpaidGymdeskFailures(w.pool as any, ALL, '2027-01-01')).map(row => row.memberName), ['First Person', 'Second Person']);
  assert.equal((await failed()).pastDue.cents, 0);
});

test('still to come is what the daily run will bill by the end of the month, and a hold adds nothing', async () => {
  await w.kid({ name: 'Soon', dueOn: '2027-01-15' });
  await w.kid({ name: 'Next', dueOn: '2027-02-02' });
  await w.kid({ name: 'Cash', dueOn: '2027-01-20', cents: 8000, cash: true });
  const held = await w.kid({ name: 'Away', dueOn: '2027-01-18' });
  await w.kid({ name: 'Far', dueOn: '2027-01-25', location: 'eastmad', cents: 9000 });
  const ask = () => stillToCome(w.pool as any, ALL, '2027-01-02');
  assert.deepEqual([(await ask()).cents, (await ask()).count], [37000, 4]);
  await add('holds', { membership_id: held.membership, start_on: '2027-01-02', end_on: '2027-02-28', reason: 'travel', status: 'active' });
  const now = await ask();
  assert.deepEqual([now.cents, now.count, now.unsureCount, now.bySchool.waunakee.cents, now.bySchool.eastmad.cents, now.from, now.through], [27000, 3, 0, 18000, 9000, '2027-01-02', '2027-01-31']);
});

test('Billing leaves nothing out and adds no past due or bills to a day that is over', async () => {
  await order({ sold_on: TODAY });
  const summary = await liveFinancialsSummary(w.pool as any, owner, { scope: 'all' }, {}) as any;
  assert.equal(summary.tiles.collected.cents, 2000);
  assert.equal(summary.tiles.projected.cents, 2000 + summary.tiles.stillExpected.cents);
  const past = await liveFinancialsSummary(w.pool as any, owner, { scope: 'all', asOf: '2026-11-30' }, {}) as any;
  assert.deepEqual([past.tiles.pastDue.cents, past.tiles.stillExpected.cents], [0, 0]);
});

const report = async (over: Record<string, unknown> = {}) => (await salesTaxReport(w.pool as any, { actor: owner, from: '2026-11-01', to: '2026-11-30', ...over } as any)).body as any;
/** The Sales tax column of Transactions, which shows what each payment had before a refund. */
const column = async () => {
  const body = (await w.call(w.login(), 'GET', '/v1/billing/transactions?from=2026-11-01&to=2026-11-30&limit=100')).body as any;
  return body.transactions.filter((row: any) => ['paid', 'refunded', 'partly_refunded'].includes(row.status) || row.type === 'refund').reduce((sum: number, row: any) => sum + (row.taxCents || 0), 0);
};

test('the tax report has GymDesk shop orders, and its tax is the Sales tax column of Transactions', async () => {
  await payment({ tax_cents: 0 });
  await order({});
  await order({ amount_cents: 10000, tax_cents: 550, total_cents: 10550, sold_on: '2026-11-20' });
  await order({ location_id: 'verona', amount_cents: 4000, tax_cents: 220, total_cents: 4220 });
  // Not paid, so it is no sale.
  await order({ status: 'pending', tax_cents: 9999 });
  // A shop order GymDesk also sent as a payment is one sale.
  await payment({ kind: 'retail', amount_cents: 3000, tax_cents: 165, total_cents: 3165, invoice_ref: 'INV-9', gateway_txn_ref: '90009' });
  await order({ amount_cents: 3000, tax_cents: 165, total_cents: 3165, invoice_ref: 'INV-9', gateway_txn_ref: '90009', sold_on: '2026-11-10' });
  await add('manual_payments', { payment_ref: crypto.randomUUID(), location_id: 'waunakee', paid_on: '2026-11-13', amount_cents: 2000, tax_cents: 110, status: 'paid', kind: 'retail', method: 'cash', method_label: 'Cash' });
  const body = await report();
  assert.equal(body.totals.taxCollectedCents, 110 + 550 + 220 + 165 + 110);
  assert.equal(body.totals.taxCollectedCents, await column());
  assert.deepEqual([body.totals.taxableSalesCents, body.totals.exemptSalesCents], [2000 + 10000 + 4000 + 3000 + 2000, 10000]);
  // The list and the months are the same money.
  const sum = (rows: any[], field: string) => rows.reduce((n, row) => n + (row[field] || 0), 0);
  assert.deepEqual([sum(body.sales, 'taxCents'), sum(body.sales, 'salesCents'), body.salesCount], [body.totals.taxCollectedCents, body.totals.taxableSalesCents, 5]);
  assert.deepEqual(body.months.map((row: any) => [row.month, row.locationId, row.taxCollectedCents]), [['2026-11', 'waunakee', 935], ['2026-11', 'verona', 220]]);
  assert.equal((await report({ locationId: 'verona' })).totals.taxCollectedCents, 220);
});

test('half of a sale given back takes half of its tax back, and all of it takes all', async () => {
  await order({ refunded_cents: 1055, status: 'refunded' });
  assert.deepEqual([(await report()).totals.taxCollectedCents, (await report()).totals.taxableSalesCents], [55, 1000]);
  await order({ refunded_cents: 2110, status: 'refunded' });
  assert.equal((await report()).totals.taxCollectedCents, 55);
});

test('the report says which sales it cannot answer for', async () => {
  await payment({ kind: 'retail', amount_cents: 3000, tax_cents: null });
  await add('imported_pro_shop_sales', { location_id: 'waunakee', gymdesk_member_id: '9', gymdesk_ref: 'shop-1', sold_on: '2026-11-11', item_name: 'Belt', qty: 1, amount_cents: 2000, tax_cents: 110, status: 'paid' });
  const body = await report();
  assert.deepEqual(body.noTaxSaved, { count: 1, salesCents: 3000 });
  assert.equal(body.unlisted.count, 1);
  assert.equal(body.totals.taxCollectedCents, 0);
});

test('one card for a family: two bills, two students, one phone number, and Today counts the same', async () => {
  const first = await w.kid({ name: 'Ada' });
  const second = await w.kid({ name: 'Ben', family: first.family });
  const other = await w.kid({ name: 'Cal', location: 'eastmad' });
  await w.pool.query(`update guardians set phone = '(608) 555-0101' where id in (select guardian_id from guardian_families where family_id = $1)`, [first.family]);
  for (const kid of [first, second, other]) w.answers.set(kid.profile, ['decline', 'decline']);
  await w.run();
  const list = await failed();
  assert.equal(list.families, 2);
  const card = list.cards.find(row => row.familyId === first.family)!;
  assert.deepEqual([card.names, card.group, card.owedCents, card.paymentIds.length], ['Ada Sample, Ben Sample', 'declined', 20000, 2]);
  assert.equal(list.payments.filter(row => row.rescueId).length, list.payments.length);
  const get = async (actor: any) => (await handleFailedPayments({ method: 'GET', parts: ['v1', 'billing', 'failed-payments'], search: new URLSearchParams(), actor, body: {}, pool: w.pool as any, env: {} as any, now: NOW() } as any)).body as any;
  const page = await get(owner);
  assert.deepEqual(page.cards.find((row: any) => row.familyId === first.family).contact, { name: 'Pat Sample', phone: '(608) 555-0101', email: page.cards.find((row: any) => row.familyId === first.family).contact.email, noTexts: false });
  // One school's login sees that school's families and nobody else's phone.
  const mine = await get(person({ role: 'staff', platformRole: 'school_lead', locationIds: ['eastmad'] }));
  assert.deepEqual(mine.cards.map((row: any) => row.names), ['Cal Sample']);
  await assert.rejects(get(person({ role: 'staff', platformRole: 'coach', canFinance: false, locationIds: ['eastmad'] })), (err: any) => err.status === 403);
});

test('the days in Transactions add up to its total, whatever is chosen, and only a revenue login gets them', async () => {
  await order({});
  await order({ refunded_cents: 1055, status: 'refunded', sold_on: '2026-11-13' });
  await payment({ paid_on: '2026-11-13' });
  await payment({ paid_on: '2026-11-13', kind: 'Referral credit' });
  await add('manual_payments', { payment_ref: crypto.randomUUID(), location_id: 'verona', paid_on: '2026-11-14', amount_cents: 2000, status: 'paid', kind: 'retail', method: 'cash', method_label: 'Cash' });
  await add('manual_payments', { payment_ref: crypto.randomUUID(), entry_type: 'refund', location_id: 'verona', paid_on: '2026-11-15', amount_cents: -500, status: 'paid', kind: 'retail', method: 'cash', method_label: 'Cash' });
  const get = async (more: string, who = w.login()) => (await w.call(who, 'GET', '/v1/billing/transactions?from=2026-11-01&to=2026-11-30' + more)).body as any;
  for (const more of ['', '&type=payment', '&type=returned', '&method=cash', '&locationId=verona', '&brand=lvlup', '&limit=1&offset=2', '&q=Belt']) {
    const body = await get(more);
    for (const field of ['paidCents', 'returnedCents', 'netCents']) assert.equal(body.days.reduce((sum: number, row: any) => sum + row[field], 0), body.totals[field], more + ' ' + field);
    assert.equal(body.days.reduce((sum: number, row: any) => sum + row.count, 0), body.count, more);
  }
  const all = await get('');
  assert.deepEqual(all.days.map((row: any) => [row.on, row.count, row.netCents]), [['2026-11-15', 1, -500], ['2026-11-14', 1, 2000], ['2026-11-13', 3, 11055], ['2026-11-12', 1, 2110]]);
  const plain = await get('', w.login({ role: 'staff', email: 'desk@example.test', locationIds: ['waunakee'], canFinance: false, platformRole: 'front_desk' }));
  assert.deepEqual([plain.days, plain.totals, plain.count], [null, null, 4]);
});
