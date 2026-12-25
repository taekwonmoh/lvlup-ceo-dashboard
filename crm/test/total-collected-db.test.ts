/**
 * Revenue and Total collected on a real local database: revenue + sales tax + card fees is what
 * families paid after refunds, to the cent, on every page. Invented people. No network.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { collectedOf, collectedRevenue, type Collected } from '../src/collected-revenue.ts';
import { deskVitals } from '../src/desk-vitals.ts';
import { call, clearMoney, closeDesk, coach, login, MEMBER, openDesk, owner, plainLead, pool } from './money-desk.ts';

const AS_OF = '2026-11-28';
const VITALS = { env: { CRM_VITALS_ENABLED: '1' } };
const OWNER = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9e9 } as any;
let n = 0;
async function insert(table: string, row: Record<string, unknown>) {
  const names = Object.keys(row);
  await pool.query(`insert into ${table} (${names.join(', ')}) values (${names.map((_, i) => '$' + (i + 1)).join(', ')})`, Object.values(row));
}
const gymdesk = (over: Record<string, unknown>) => insert('imported_payments', {
  location_id: 'waunakee', gymdesk_member_id: '501', member_id: MEMBER, gymdesk_ref: `tc-pay:${++n}`, paid_on: '2026-11-10', status: 'paid', kind: 'membership', amount_cents: 10000, ...over,
});
const oldSale = (over: Record<string, unknown>) => insert('imported_pro_shop_sales', {
  location_id: 'waunakee', gymdesk_member_id: '501', gymdesk_ref: `tc-shop:${++n}`, sold_on: '2026-11-11', item_name: 'Belt', qty: 1, amount_cents: 2000, status: 'paid', ...over,
});
const order = (over: Record<string, unknown>) => insert('imported_shop_orders', {
  location_id: 'waunakee', gymdesk_ref: `tc-order:${++n}`, sold_on: '2026-11-12', amount_cents: 2000, total_cents: 2000, status: 'paid', ...over,
});
/** One line in the CRM's own ledger. A refund is negative, on its own day. */
const ledger = (over: Record<string, unknown>) => insert('manual_payments', {
  payment_ref: crypto.randomUUID(), location_id: 'waunakee', paid_on: '2026-11-13', amount_cents: 2000, status: 'paid', kind: 'retail', method: 'cash', method_label: 'Cash', ...over,
});

type Money = { revenue: number } & Collected;
const sum = (rows: Money[]): Money => rows.reduce((a, b) => ({
  revenue: a.revenue + b.revenue, taxCents: a.taxCents + b.taxCents, feeCents: a.feeCents + b.feeCents, totalCents: a.totalCents + b.totalCents, refundedCents: a.refundedCents + b.refundedCents,
}), { revenue: 0, taxCents: 0, feeCents: 0, totalCents: 0, refundedCents: 0 });
const money = (revenue: number, taxCents: number, feeCents: number, refundedCents = 0): Money => ({ revenue, taxCents, feeCents, totalCents: revenue + taxCents + feeCents, refundedCents });

async function inNovember(scope: string[] | null = null): Promise<Money> {
  return sum((await collectedRevenue(pool as any, scope, '2026-11-01', '2026-12-01')).map(cell => ({ revenue: cell.cents, ...collectedOf(cell) })));
}
/** The month on every page that shows it. They have to be the same. */
async function everywhere(who = owner): Promise<Money> {
  const today = (await call(who, 'GET', `/v1/desk/today?asOf=${AS_OF}`)).body;
  const hq = Object.values((await call(who, 'GET', `/v1/hq/summary?asOf=${AS_OF}`)).body.revenue) as any[];
  const shown = { revenue: today.revenueCents, ...today.collected };
  const month = today.months.find((row: any) => row.key === '2026-11');
  assert.deepEqual({ revenue: month.revenueCents, ...month.collected }, shown);
  assert.deepEqual(sum(hq.map(brand => ({ revenue: brand.totalCents, ...brand.collected }))), shown);
  if (who === owner) {
    const vitals = (await deskVitals(pool as any, OWNER, VITALS.env, AS_OF)).body as any;
    assert.deepEqual({ revenue: vitals.revenueCents, ...vitals.collected }, shown);
  }
  assert.equal(shown.revenue + shown.taxCents + shown.feeCents, shown.totalCents);
  return shown;
}

before(() => openDesk('crm_total_collected_test'));
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  await pool.query('delete from imported_pro_shop_sales');
  await pool.query('delete from imported_shop_orders');
});

test('each kind of payment splits into revenue, sales tax, and card fee that add up to what was paid', async () => {
  const cases: Array<[string, () => Promise<unknown>, Money]> = [
    ['tuition with a card fee', () => gymdesk({ total_cents: 10300, fee_cents: 300 }), money(10000, 0, 300)],
    ['a discount: GymDesk keeps the list price', () => gymdesk({ amount_cents: 23900, total_cents: 8137, fee_cents: 237 }), money(7900, 0, 237)],
    ['somebody who trains for free', () => gymdesk({ amount_cents: 23900, total_cents: 0, fee_cents: 0 }), money(0, 0, 0)],
    ['a row with no tax, fee, or total', () => gymdesk({ amount_cents: 4000 }), money(4000, 0, 0)],
    ['a row with a fee and no total', () => gymdesk({ amount_cents: 4000, fee_cents: 120 }), money(4000, 0, 120)],
    ['a part refund that does not divide evenly', () => gymdesk({ amount_cents: 3333, tax_cents: 183, fee_cents: 105, total_cents: 3621, refunded_cents: 1000, status: 'refunded' }), money(2413, 132, 76, 1000)],
    ['a part refund on a row still called paid', () => gymdesk({ total_cents: 10300, fee_cents: 300, refunded_cents: 5150 }), money(5000, 0, 150, 5150)],
    ['given back in full', () => gymdesk({ total_cents: 10300, fee_cents: 300, refunded_cents: 10300, status: 'refunded' }), money(0, 0, 0, 10300)],
    ['given back, and GymDesk does not say how much', () => gymdesk({ amount_cents: 1200, status: 'refunded' }), money(0, 0, 0, 1200)],
    ['voided', () => gymdesk({ status: 'voided' }), money(0, 0, 0)],
    ['not taken yet', () => gymdesk({ status: 'scheduled' }), money(0, 0, 0)],
    ['a referral reward and a shop payment', async () => { await gymdesk({ kind: 'Referral credit' }); await gymdesk({ kind: 'retail' }); }, money(0, 0, 0)],
    ['an old shop row with a discount', () => oldSale({ amount_cents: 5000, tax_cents: 248, fee_cents: 0, total_cents: 4748 }), money(4500, 248, 0)],
    ['an old shop row with no tax, fee, or total', () => oldSale({}), money(2000, 0, 0)],
    ['an old shop row with only a total', () => oldSale({ total_cents: 1800 }), money(1800, 0, 0)],
    ['an old shop row that was voided, and one given back', async () => { await oldSale({ status: 'voided' }); await oldSale({ status: 'refunded', total_cents: 2110, tax_cents: 110 }); }, money(0, 0, 0, 2110)],
    ['a shop order with part given back', () => order({ tax_cents: 110, fee_cents: 60, total_cents: 2170, refunded_cents: 1085, status: 'refunded' }), money(1000, 55, 30, 1085)],
    ['a register sale with sales tax', () => ledger({ tax_cents: 110 }), money(2000, 110, 0)],
    ['tuition the CRM charged, with a card fee', () => ledger({ amount_cents: 10000, fee_cents: 290, kind: 'tuition', method: 'card', method_label: 'Visa' }), money(10000, 0, 290)],
  ];
  for (const [name, add, expected] of cases) {
    await clearMoney();
    await pool.query('delete from imported_pro_shop_sales');
    await pool.query('delete from imported_shop_orders');
    await add();
    assert.deepEqual(await inNovember(), expected, name);
    assert.deepEqual(await everywhere(), expected, name + ', on the pages');
  }
});

test('every page shows the same month, and Transactions comes to the same total', async () => {
  await gymdesk({ total_cents: 10300, fee_cents: 300 });
  await gymdesk({ amount_cents: 3333, tax_cents: 183, fee_cents: 105, total_cents: 3621, refunded_cents: 1000, status: 'refunded' });
  await gymdesk({ total_cents: 5150, fee_cents: 150, refunded_cents: 5150, status: 'refunded' });
  await gymdesk({ location_id: 'goninjaW', amount_cents: 9900, total_cents: 10197, fee_cents: 297 });
  await order({ tax_cents: 110, fee_cents: 60, total_cents: 2170 });
  await ledger({ tax_cents: 110 });
  // A charge that is in the ledger and in GymDesk's list counts once.
  await ledger({ amount_cents: 6000, fee_cents: 180, kind: 'tuition', method: 'card', method_label: 'Visa', gateway_trans_id: '7001' });
  await gymdesk({ amount_cents: 6000, total_cents: 6180, fee_cents: 180, gateway_txn_ref: '7001' });
  // Not money on either page, paid or given back.
  await gymdesk({ kind: 'Referral credit', amount_cents: 2500, total_cents: 2500 });
  await gymdesk({ kind: 'Skipped invoice', amount_cents: 5000, total_cents: 5000 });
  await gymdesk({ kind: 'referral', amount_cents: 2500, total_cents: 2500, refunded_cents: 2500, status: 'refunded' });
  const shown = await everywhere();
  assert.deepEqual(shown, money(10000 + 2413 + 9900 + 2000 + 2000 + 6000, 132 + 110 + 110, 300 + 76 + 297 + 60 + 180, 6150));
  const { totals, count, transactions } = (await call(owner, 'GET', '/v1/billing/transactions?from=2026-11-01&to=2026-11-28')).body;
  assert.deepEqual([totals.netCents, totals.returnedCents], [shown.totalCents, shown.refundedCents]);
  // The rewards are still listed.
  assert.deepEqual([count, transactions.filter((row: any) => /referral|skip/i.test(row.kind)).length], [10, 3]);
});

test('a refund or a void made here comes off both numbers on the day it happened', async () => {
  const sale = crypto.randomUUID();
  await ledger({ payment_ref: sale, amount_cents: 2000, tax_cents: 110, paid_on: '2026-10-30' });
  await ledger({ amount_cents: -1000, tax_cents: -55, entry_type: 'refund', refund_of: sale, paid_on: '2026-11-02' });
  const voided = crypto.randomUUID();
  await ledger({ payment_ref: voided, amount_cents: 5000, fee_cents: 150, kind: 'tuition' });
  await ledger({ amount_cents: -5000, fee_cents: -150, kind: 'tuition', entry_type: 'void', refund_of: voided });
  await ledger({ amount_cents: 3000 });
  const { months } = (await call(owner, 'GET', `/v1/desk/today?asOf=${AS_OF}`)).body;
  const month = (key: string) => { const row = months.find((one: any) => one.key === key); return { revenue: row.revenueCents, ...row.collected }; };
  assert.deepEqual(month('2026-10'), money(2000, 110, 0));
  assert.deepEqual(month('2026-11'), money(2000, -55, 0, 1055 + 5150));
  assert.deepEqual(await everywhere(), month('2026-11'));
});

test('an invoice is all revenue, so it is in both numbers for the same amount', async () => {
  const family = (await pool.query(`select family_id from members where id = $1`, [MEMBER])).rows[0].family_id;
  const invoice = (await pool.query(`insert into invoices (location_id, family_id, status, total_cents, created_at) values ('waunakee', $1, 'open', 7000, '2026-11-15T18:00:00Z') returning id`, [family])).rows[0].id;
  await pool.query(`insert into invoice_lines (invoice_id, kind, description, amount_cents) values ($1, 'tuition', 'Tuition', 7000)`, [invoice]);
  await ledger({ tax_cents: 110 });
  const hq = (await call(owner, 'GET', `/v1/hq/summary?asOf=${AS_OF}`)).body.revenue.lvlup;
  assert.deepEqual({ revenue: hq.totalCents, ...hq.collected }, money(9000, 110, 0));
  await pool.query('delete from invoice_lines');
  await pool.query('delete from invoices');
});

test('a login without Revenue is sent neither number, and a school login only its own school', async () => {
  await ledger({ tax_cents: 110 });
  await ledger({ location_id: 'verona', amount_cents: 7700, tax_cents: 423 });
  const access = { revenue: false, billing: true, payroll: false, reports: false, pos: true, events: true, messaging: true, settings: false };
  for (const who of [login({ email: 'noswitch@example.test', access }), coach]) {
    const answers = [
      (await call(who, 'GET', `/v1/desk/today?asOf=${AS_OF}`)).body,
      (await call(who, 'GET', '/v1/desk/vitals', undefined, VITALS)).body,
      (await call(who, 'GET', `/v1/hq/summary?asOf=${AS_OF}`)).body,
    ];
    assert.doesNotMatch(JSON.stringify(answers), /totalCents|taxCents|feeCents|refundedCents|2110|2000|8123/);
    assert.deepEqual([answers[0].revenueCents, answers[0].collected, answers[1].revenueCents, answers[1].collected, answers[2].revenue], [null, null, null, null, {}]);
  }
  assert.deepEqual(await everywhere(plainLead), money(2000, 110, 0));
  assert.deepEqual(await inNovember(['verona']), money(7700, 423, 0));
  assert.equal((await call(plainLead, 'GET', `/v1/desk/today?asOf=${AS_OF}&locationId=verona`)).status, 404);
  const verona = (await call(owner, 'GET', `/v1/desk/today?asOf=${AS_OF}&locationId=verona`)).body;
  assert.deepEqual([verona.revenueCents, verona.collected.totalCents], [7700, 8123]);
});
