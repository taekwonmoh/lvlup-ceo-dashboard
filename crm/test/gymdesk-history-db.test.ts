/**
 * Loading GymDesk's payment history on a real local database: matching, adding, attaching,
 * counting once, and comparing. The SQL is the same text the dry run writes for the SQL
 * editor. Invented people and numbers only. No network.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectedRevenue } from '../src/collected-revenue.ts';
import { deskToday } from '../src/desk-live.ts';
import { readHistoryFile, type HistoryFile, type HistorySource } from '../src/gymdesk-history-files.ts';
import { historyReport, historySchools } from '../src/gymdesk-history-report.ts';
import { readOptions, runHistory } from '../src/gymdesk-history-run.ts';
import { historySqlFiles } from '../src/gymdesk-history-sql.ts';
import { applyHistoryRemovals, planSchoolRefresh, readHistorySnapshot } from '../src/gymdesk-refresh.ts';
import { planGymdeskArchive, importGymdeskArchive } from '../src/mig-capture.ts';
import { parsePaymentHistoryCsv } from '../src/gymdesk-export.ts';
import { findPossibleDuplicates } from '../src/manual-payment-duplicates.ts';
import { paymentsCsv } from '../src/payments-export.ts';
import { call, clearMoney, closeDesk, coach, desk, FAMILY, login, manager, MEMBER, openDesk, owner, paidByCard, parent, plainLead, pool, VERONA_MEMBER } from './money-desk.ts';

const EXPORTED = '2026-12-20';
const PAY = 'Scheduled,"Charge Date","Member ID",Name,Description,"Invoice #",Status,Type,Amount,Tax,"Processing Fee",Total,Refunded,"Billed to","Transaction ID","Income Category","GL Code","Department Code","Venue Code"';
const SALE = 'Order #,Customer,Member ID,Email,Date,Staff,Discount Code,Payment Method,Transaction Number,Invoice #,Items,Tax,Processing Fee,Total,Refunded,Status';
/** scheduled, charged, member, name, description, invoice, status, method, amount, tax, fee, total, refunded, billed to, transaction, category */
const pay = (...cells: Array<string | number>) => cells.map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(',') + ',,,';
const sale = (...cells: Array<string | number>) => cells.map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(',');
const file = (rows: string[], source: HistorySource = 'payments', exportedOn = EXPORTED, locationId = 'waunakee') =>
  readHistoryFile({ text: [source === 'payments' ? PAY : SALE, ...rows].join('\n'), source, locationId, exportedOn });
const TUITION = (over: Partial<Record<'invoice' | 'txn' | 'day' | 'status' | 'refunded' | 'member' | 'name' | 'total', string>> = {}) =>
  pay(over.day || '12/01/2026', over.day || '12/01/2026', over.member ?? '501', over.name || 'Riley Sample', 'December tuition', over.invoice ?? '9001', over.status || 'Paid', 'Visa', '100.00', '0', '3.00', over.total || '103.00', over.refunded || '', 'Jordan Sample', over.txn ?? '40011', 'Membership');

/** Exactly what a person would run in the SQL editor, one file at a time. */
async function load(...files: HistoryFile[]) {
  for (const sql of historySqlFiles(files)) await pool.query(sql.body);
}
const all = async (table: string) => (await pool.query(`select to_jsonb(t) - 'imported_at' as row from ${table} t order by to_jsonb(t)::text`)).rows.map(row => row.row);
const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];
let refs = 0;
async function insert(table: string, row: Record<string, unknown>): Promise<string> {
  const names = Object.keys(row);
  return (await pool.query(`insert into ${table} (${names.join(', ')}) values (${names.map((_, i) => '$' + (i + 1)).join(', ')}) returning id::text as id`, Object.values(row))).rows[0].id;
}
const held = (over: Record<string, unknown> = {}) => insert('imported_payments', {
  location_id: 'waunakee', gymdesk_member_id: '501', member_id: MEMBER, gymdesk_ref: `pay:waunakee:9001:${++refs}`, paid_on: '2026-12-01', scheduled_on: '2026-12-01',
  amount_cents: 10000, status: 'paid', kind: 'membership', payment_class: 'Recurring', method_label: '', invoice_ref: '9001',
  // Read from GymDesk before the files these tests load.
  imported_at: '2026-12-08T18:00:00Z', ...over,
});
const oldShopRow = (over: Record<string, unknown> = {}) => insert('imported_pro_shop_sales', {
  location_id: 'waunakee', gymdesk_member_id: '501', member_id: MEMBER, gymdesk_ref: `shop:501:2026-12-01:belt:${++refs}`, sold_on: '2026-12-01', sku: '', item_name: 'Belt', qty: 1, amount_cents: 2000, status: 'paid', ...over,
});
const ledger = async () => (await call(owner, 'GET', '/v1/billing/transactions?limit=200')).body;
const revenue = async () => (await collectedRevenue(pool as any, null, '2026-12-01', '2027-01-01')).reduce((sum, cell) => sum + cell.cents, 0);
const OWNER = { role: 'admin', email: 'o@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9e9 } as any;
/** The home page: the total for the month, and the same month in the chart. */
const home = async () => {
  const body = (await deskToday(pool as any, OWNER, new URLSearchParams('asOf=2026-12-19'))).body as any;
  return [body.revenueCents, body.months.find((row: any) => row.key === '2026-12').revenueCents];
};

before(async () => {
  await openDesk('crm_gymdesk_history_test');
  await pool.query(`update members set firebase_student_key = case when id = $1 then 'gymdesk_501' else 'gymdesk_601' end`, [MEMBER]);
});
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  for (const table of ['imported_pro_shop_sales', 'gymdesk_history_rows', 'gymdesk_history_loads', 'imported_shop_order_lines', 'imported_shop_orders', 'imported_former_members']) await pool.query(`delete from ${table}`);
});

test('a payment already here is filled in, a new one is added, and running it all again changes nothing', async () => {
  const id = await held();
  const files = file([TUITION(), TUITION({ invoice: '9002', txn: '40012', day: '12/05/2026' })]);
  await load(files);
  const row = await one('select * from imported_payments where id = $1', [id]);
  assert.deepEqual([row.gateway_txn_ref, row.method_label, row.fee_cents, row.total_cents, row.billed_to], ['40011', 'Visa', 300, 10300, 'Jordan Sample']);
  // What other pages match on is not touched.
  assert.deepEqual([row.gymdesk_ref.startsWith('pay:waunakee:9001:'), row.kind, row.payment_class, row.member_id], [true, 'membership', 'Recurring', MEMBER]);
  const added = await one(`select member_id::text, kind from imported_payments where invoice_ref = '9002'`);
  assert.deepEqual(added, { member_id: MEMBER, kind: 'membership' });
  const tables = ['imported_payments', 'gymdesk_history_loads', 'gymdesk_history_rows'];
  const first = await Promise.all(tables.map(all));
  const stamps = await one('select max(imported_at)::text as at from imported_payments');
  await load(files);
  assert.deepEqual(await Promise.all(tables.map(all)), first);
  assert.deepEqual(await one('select max(imported_at)::text as at from imported_payments'), stamps);
});

test('one invoice with several rows, and an invoice number used twice, pair one to one', async () => {
  await held({ status: 'declined' });
  await held({ status: 'paid' });
  // Another person, another day, the same invoice number.
  await held({ gymdesk_member_id: '777', member_id: null, paid_on: '2024-03-01', scheduled_on: '2024-03-01' });
  await load(file([TUITION({ status: 'Declined', txn: '40010' }), TUITION(), TUITION({ member: '777', name: 'Lee Gone', day: '3/1/2024', txn: '39000' })]));
  const rows = (await pool.query(`select status, gymdesk_member_id, gateway_txn_ref from imported_payments order by gateway_txn_ref`)).rows;
  assert.deepEqual(rows.map(row => [row.gateway_txn_ref, row.status, row.gymdesk_member_id]), [['39000', 'paid', '777'], ['40010', 'declined', '501'], ['40011', 'paid', '501']]);
});

test('one card charge that paid two invoices is two payments', async () => {
  await load(file([TUITION({ invoice: '9001' }), TUITION({ invoice: '9002' })]));
  assert.equal((await one('select count(*)::int as n from imported_payments')).n, 2);
  assert.equal((await ledger()).count, 2);
});

test('a blank in the file never clears a filled value', async () => {
  const id = await held({ gateway_txn_ref: '40011', method_label: 'Visa ending 1111', billed_to: 'Jordan Sample', refunded_cents: 0, description: 'Tuition' });
  await load(file([pay('12/01/2026', '12/01/2026', '501', 'Riley Sample', '', '9001', 'Paid', '', '100.00', '', '', '100.00', '', '', '', '')]));
  const row = await one('select method_label, billed_to, description, gateway_txn_ref, refunded_cents from imported_payments where id = $1', [id]);
  assert.deepEqual(row, { method_label: 'Visa ending 1111', billed_to: 'Jordan Sample', description: 'Tuition', gateway_txn_ref: '40011', refunded_cents: 0 });
});

test('an export older than the one already loaded is refused and changes nothing', async () => {
  await load(file([TUITION({ status: 'Refunded', refunded: '103.00' })]));
  const before = await all('imported_payments');
  const files = historySqlFiles([file([TUITION()], 'payments', '2026-12-10')]);
  await pool.query(files[0].body);
  await assert.rejects(pool.query(files[1].body), /later export for this school is already loaded/);
  await pool.query('rollback');
  assert.deepEqual(await all('imported_payments'), before);
});

test('the finishing file refuses to run until every earlier file has', async () => {
  const files = historySqlFiles([file(Array.from({ length: 40 }, (_, i) => TUITION({ invoice: String(i), txn: 'T' + i })))], 5000);
  assert.ok(files.length > 3);
  const client = await pool.connect();
  try {
    await client.query(files[0].body);
    await assert.rejects(client.query(files.at(-2)!.body), /Run every earlier file/);
    await client.query('rollback');
  } finally { client.release(); }
  assert.equal((await one('select count(*)::int as n from imported_payments')).n, 0);
  for (const sql of files) await pool.query(sql.body);
  assert.equal((await one('select count(*)::int as n from imported_payments')).n, 40);
});

test('odd names are stored exactly, and nothing outside the payment history changes', async () => {
  await insert('imported_billing_schedules', { location_id: 'waunakee', merchant_location_id: 'waunakee', gymdesk_member_id: '501', plan_name: 'Plan', amount_cents: 10000, billing_cadence: 'monthly', schedule_status: 'active', payment_method_type: 'card', gymdesk_next_bill_on: '2027-01-01', crm_next_bill_on: '2027-01-01' });
  const others = ['members', 'families', 'guardians', 'memberships', 'imported_billing_schedules', 'merchant_accounts', 'recurring_billing_config', 'manual_payments', 'message_suppressions'];
  const first = await Promise.all(others.map(all));
  const name = `O'Neil "Bo" \\ '); drop table members; -- 日本 😀`;
  await load(file([TUITION({ member: '', name, txn: `T'1` })]), file([sale('77', name, '', '', '12/01/2026', `D'Arcy`, '', 'Cash', '', '', `Kid's Belt`, '', '', '20.00', '', 'Paid')], 'sales'));
  assert.deepEqual((await pool.query('select distinct person_name from gymdesk_history_rows')).rows, [{ person_name: name }]);
  assert.equal((await one('select customer_name from imported_shop_orders')).customer_name, name);
  assert.equal((await one('select item_name from imported_shop_order_lines')).item_name, `Kid's Belt`);
  assert.deepEqual(await Promise.all(others.map(all)), first);
});

test('two of the same item on one day stay two orders, and the older joined row stops counting', async () => {
  // GymDesk's old export joined both belts into one row of two.
  await oldShopRow({ qty: 2, amount_cents: 4000 });
  await oldShopRow({ item_name: 'Poster', amount_cents: 900 });
  assert.equal(await revenue(), 4900);
  assert.deepEqual(await home(), [4900, 4900]);
  await load(file([]), file([
    sale('77', 'Riley Sample', '501', '', '12/01/2026 4:05 PM', 'Sam Staff', 'SAVE5', 'Visa', '50001', '', 'Belt', '1.10', '0.60', '21.70', '', 'Paid'),
    sale('78', 'Riley Sample', '501', '', '12/01/2026 4:06 PM', 'Sam Staff', '', 'Cash', '', '', 'Belt', '', '', '20.00', '', 'Paid'),
  ], 'sales'));
  assert.equal((await one('select count(*)::int as n from imported_shop_orders')).n, 2);
  // Before tax and the card fee, and the poster no order stands for still counts.
  assert.equal(await revenue(), 2000 + 2000 + 900);
  assert.deepEqual(await home(), [4900, 4900]);
  const rows = (await ledger()).transactions;
  assert.equal(rows.length, 2);
  const first = rows.find((row: any) => row.transactionId === '50001');
  assert.deepEqual([first.description, first.amountCents, first.taxCents, first.feeCents, first.recordedBy, first.note, first.memberId, first.canRefund], ['Belt', 2170, 110, 60, 'Sam Staff', 'Code SAVE5', MEMBER, false]);
  const sales = (await call(owner, 'GET', '/v1/pro-shop/sales?from=2026-12-01&to=2026-12-31')).body.sales;
  assert.equal(sales.filter((row: any) => /Belt/.test(JSON.stringify(row))).length, 2);
  assert.equal(sales.length, 3);
  assert.equal((await one('select count(*)::int as n from imported_pro_shop_sales')).n, 2);
  const report = await historyReport(pool as any, ['waunakee']);
  assert.deepEqual(report.differences.map(row => [row.problem, row.invoice]), [['old_shop_row', 'Poster']]);
});

test('an order that is also a payment, or in the CRM ledger, counts once everywhere', async () => {
  const card = await paidByCard();
  // The CRM's own sale is dated today, after the days looked at here.
  await load(
    file([pay('12/02/2026', '12/02/2026', '501', 'Riley Sample', 'Pro shop', '9100', 'Paid', 'Visa', '20.00', '0', '0', '20.00', '', '', '50002', 'Retail'),
      pay('12/03/2026', '12/03/2026', '501', 'Riley Sample', 'Gear', '9101', 'Paid', 'Visa', '30.00', '0', '0', '30.00', '', '', '50003', 'Other')]),
    file([
      sale('80', 'Riley Sample', '501', '', '12/02/2026', 'Sam', '', 'Visa', '50002', '', 'Belt', '', '', '20.00', '', 'Paid'),
      sale('81', 'Riley Sample', '501', '', '12/03/2026', 'Sam', '', 'Visa', '', '9101', 'Tee', '', '', '30.00', '', 'Paid'),
      sale('82', 'Riley Sample', '501', '', '12/04/2026', 'Sam', '', 'Visa', card.transactionId, '', 'Gloves', '', '', '21.10', '', 'Paid'),
      sale('83', 'Riley Sample', '501', '', '12/05/2026', 'Sam', '', 'Cash', '', '', 'Bow', '', '', '5.00', '', 'Paid'),
    ], 'sales'));
  const inDecember = (await ledger()).transactions.filter((row: any) => row.source === 'gymdesk');
  assert.deepEqual(inDecember.map((row: any) => row.amountCents).sort((a: number, b: number) => a - b), [500, 2000, 3000]);
  const cells = await collectedRevenue(pool as any, null, '2026-12-01', '2026-12-20');
  const crm = (await pool.query(`select coalesce(sum(amount_cents - tax_cents), 0)::int as cents from manual_payments where paid_on < '2026-12-20'`)).rows[0].cents;
  assert.equal(cells.reduce((sum, cell) => sum + cell.cents, 0) - crm, 500 + 2000 + 3000);
  assert.deepEqual(await home(), [500 + 2000 + 3000, 500 + 2000 + 3000]);
  const csv = await paymentsCsv(pool as any, { from: '2026-12-01', to: '2026-12-19', locations: ['waunakee'] });
  assert.equal(csv.split(/\r?\n/).filter(line => /GymDesk/.test(line) && !/^"?Date/i.test(line)).length, 3);
  const same = await findPossibleDuplicates(pool as any, OWNER, {
    memberId: MEMBER, familyId: FAMILY, locationId: 'waunakee', paidOn: '2026-12-05', totalCents: 500, priceCents: 500, lines: [{ category: 'retail' }],
  } as any);
  assert.equal(same.filter(row => row.amountCents === 500).length, 1);
});

test('orders are attached by number, transaction, email, or matching evidence, and never by name alone', async () => {
  await oldShopRow({ item_name: 'Team Tee', sold_on: '2026-12-06' });
  await load(file([TUITION({ txn: '40050' })]), file([
    sale('1', 'Riley Sample', '501', '', '12/01/2026', 'Sam', '', 'Cash', '', '', 'A', '', '', '1.00', '', 'Paid'),
    sale('2', 'Somebody Else', '', '', '12/02/2026', 'Sam', '', 'Visa', '40050', '', 'B', '', '', '2.00', '', 'Paid'),
    sale('3', 'Jordan S', '', 'Parent@Example.test', '12/03/2026', 'Sam', '', 'Visa', '60001', '', 'C', '', '', '3.00', '', 'Paid'),
    sale('4', 'Jordan Sample', '', '', '12/06/2026', 'Sam', '', 'Visa', '60002', '', 'Team Tee', '', '', '20.00', '', 'Paid'),
    sale('5', 'Riley Sample', '', '', '12/09/2026', 'Sam', '', 'Visa', '60003', '', 'E', '', '', '5.00', '', 'Paid'),
  ], 'sales'));
  const rows = (await pool.query('select order_number, member_id::text, family_id::text from imported_shop_orders order by order_number')).rows;
  assert.deepEqual(rows.map(row => [row.order_number, row.member_id, row.family_id]), [
    ['1', MEMBER, FAMILY], ['2', MEMBER, FAMILY], ['3', null, FAMILY], ['4', null, FAMILY], ['5', null, null],
  ]);
  // The parent's orders show on the student's page. The one with only a name does not.
  const mine = (await call(owner, 'GET', `/v1/billing/transactions?memberId=${MEMBER}&limit=200`)).body.transactions;
  // B was on the same charge as the tuition, and it is still a sale of its own.
  assert.deepEqual(mine.map((row: any) => row.description).filter((d: string) => d !== 'December tuition').sort(), ['A', 'B', 'C', 'Team Tee']);
  assert.equal((await call(owner, 'GET', `/v1/billing/transactions?memberId=${VERONA_MEMBER}`)).body.count, 0);
  const report = await historyReport(pool as any, ['waunakee']);
  assert.deepEqual(report.unattached.map(row => [row.name, row.invoice]), [['Riley Sample', '5']]);
});

test('an email two families share attaches nothing', async () => {
  const other = await one(`insert into guardians (email, first_name, last_name, secondary_email) values ('other@example.test', 'Kit', 'Other', 'parent@example.test') returning id`);
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) select family_id, $1, 'payer' from members where id = $2`, [other.id, VERONA_MEMBER]);
  try {
    await load(file([]), file([sale('3', 'Jordan S', '', 'parent@example.test', '12/03/2026', 'Sam', '', 'Visa', '60001', '', 'C', '', '', '3.00', '', 'Paid')], 'sales'));
    assert.equal((await one('select family_id from imported_shop_orders')).family_id, null);
  } finally {
    await pool.query('delete from guardian_families where guardian_id = $1', [other.id]);
    await pool.query('delete from guardians where id = $1', [other.id]);
  }
});

test('a school refresh afterwards removes no payment or sale, adds no copy, and clears no value', async () => {
  const early = `${PAY}\n${pay('12/01/2026', '12/01/2026', '501', 'Riley Sample', 'December tuition', '9001', 'Paid', '', '100.00', '0', '3.00', '103.00', '', '', '', 'Membership')}\n${pay('12/28/2026', '', '501', 'Riley Sample', 'Later', '9009', 'Scheduled', '', '100.00', '0', '3.00', '103.00', '', '', '', 'Membership')}`;
  const plan = (csv: string) => {
    const rows = parsePaymentHistoryCsv(csv).rows.map(row => ({ ...row, locationId: 'waunakee', ref: row.ref.replace(/^pay:(txn:)?school:/, 'pay:$1waunakee:') }));
    return { rows, input: { members: [{ memberId: '501', locationId: 'waunakee', status: 'active' }], payments: rows } as any };
  };
  const first = plan(early);
  await importGymdeskArchive(pool as any, first.input);
  assert.equal((await one('select count(*)::int as n from imported_payments')).n, 2);
  await load(file([TUITION(), TUITION({ invoice: '9002', txn: '40012', day: '12/05/2026' })]), file([sale('77', 'Riley Sample', '501', '', '12/01/2026', 'Sam', '', 'Visa', '50001', '', 'Belt', '', '', '20.00', '', 'Paid')], 'sales'));
  // The next refresh has no transaction number, no 9002, and no longer lists the December 28 bill.
  const next = plan(early.split('\n').slice(0, 2).join('\n'));
  const snapshot = await readHistorySnapshot(pool as any, 'waunakee');
  const incoming = { payments: next.rows.map(row => ({ key: row.ref, status: row.status, payment: { key: row.ref, locationId: 'waunakee', invoiceRef: row.invoiceRef, txnRef: row.gatewayTxnRef, scheduledOn: row.scheduledOn, paidOn: row.paidOn, amountCents: row.amountCents } })), bookings: [], checkins: [], formerCheckins: [], leads: [], proShop: [] };
  const changes = planSchoolRefresh(snapshot, incoming as any);
  assert.deepEqual([changes.payments.inserted, changes.payments.removed, changes.payments.kept, changes.payments.cancelKeys.length], [0, 0, 1, 1]);
  await importGymdeskArchive(pool as any, next.input);
  await applyHistoryRemovals(pool as any, 'waunakee', changes);
  const rows = (await pool.query('select invoice_ref, gateway_txn_ref, method_label, status from imported_payments order by invoice_ref')).rows;
  assert.deepEqual(rows.map(row => [row.invoice_ref, row.gateway_txn_ref, row.method_label, row.status]), [
    ['9001', '40011', 'Visa', 'paid'], ['9002', '40012', 'Visa', 'paid'], ['9009', null, '', 'canceled'],
  ]);
  assert.equal((await one('select count(*)::int as n from imported_shop_orders')).n, 1);
});

test('an older-style shop row that a refresh adds after the full order does not count twice', async () => {
  await load(file([]), file([sale('77', 'Riley Sample', '501', '', '12/01/2026', 'Sam', '', 'Visa', '50001', '', 'Belt', '', '', '20.00', '', 'Paid')], 'sales'));
  await importGymdeskArchive(pool as any, { members: [{ memberId: '501', locationId: 'waunakee', status: 'active' }], proShop: [{ ref: 'shop:501:2026-12-01:belt:9', locationId: 'waunakee', memberId: '501', soldOn: '2026-12-01', sku: '', itemName: 'Belt', qty: 1, amountCents: 2000, status: 'paid' }] } as any);
  assert.equal((await one('select count(*)::int as n from imported_pro_shop_sales')).n, 1);
  assert.equal(await revenue(), 2000);
  assert.deepEqual(await home(), [2000, 2000]);
});

test('the report counts both sides by month, lists what is on one side only, and says how far the history goes', async () => {
  await load(file([TUITION(), TUITION({ invoice: '9002', txn: '40012', day: '11/05/2026', status: 'Refunded', refunded: '103.00' }), TUITION({ invoice: '9003', txn: '', day: '12/15/2026', status: 'Scheduled' })]));
  await held({ invoice_ref: '8000', gateway_txn_ref: '30000', paid_on: '2026-12-03', scheduled_on: '2026-12-03', total_cents: 10000 });
  await pool.query(`delete from imported_payments where invoice_ref = '9001'`);
  const report = await historyReport(pool as any, ['waunakee']);
  assert.deepEqual(report.months.map(row => [row.month, row.kind, row.gymdeskCount, row.gymdeskCents, row.gymdeskRefundedCents, row.crmCount, row.crmCents, row.same]), [
    ['2026-12', 'paid', 1, 10300, 0, 1, 10000, false], ['2026-12', 'pending', 1, 10300, 0, 1, 10300, true], ['2026-11', 'refunded', 1, 10300, 10300, 1, 10300, true],
  ]);
  assert.deepEqual(report.differences.map(row => [row.problem, row.invoice]).sort(), [['crm_only', '8000'], ['gymdesk_only', '9001']]);
  let [school] = await historySchools(pool as any, ['waunakee']);
  assert.deepEqual([school.completeThrough, school.payments!.through, school.shop], [null, '2026-12-19', null]);
  await load(file([sale('1', 'A', '501', '', '12/01/2026', 'S', '', 'Cash', '', '', 'A', '', '', '1.00', '', 'Paid')], 'sales_direct', '2026-12-18'));
  [school] = await historySchools(pool as any, ['waunakee']);
  assert.deepEqual([school.completeThrough, school.shop!.missingList], [null, 'online']);
  await load(file([], 'sales_online'));
  [school] = await historySchools(pool as any, ['waunakee']);
  assert.deepEqual([school.completeThrough, school.shop!.missingList], ['2026-12-17', null]);
});

/** A payments or Sales line under GymDesk's own columns. Both exports share all of these but the discount code. */
const REAL_SALE = 'Scheduled,"Charge Date","Member ID",Name,Description,"Invoice #",Status,Type,Amount,Tax,"Processing Fee",Total,Refunded,"Billed to","Transaction ID","Discount Code","Income Category","GL Code","Department Code","Venue Code"';
type Shop = { member?: string; name?: string; invoice?: string; txn?: string; item?: string; total?: string; status?: string; day?: string; refunded?: string; billed?: string };
const shop = (o: Shop) => ['', o.day ?? '12/01/2026', o.member ?? '501', o.name ?? 'Riley Sample', `1 x ${o.item ?? 'Belt'}`, o.invoice ?? 'S1', o.status ?? 'Paid', o.txn ? 'Payment Card' : 'Manual Payment', o.total ?? '20.00', '', '', o.total ?? '20.00', o.refunded ?? '', o.billed ?? '', o.txn ?? '', '', 'Retail', '', '', '']
  .map(cell => `"${cell}"`).join(',');
const shopFile = (rows: Shop[], exportedOn = EXPORTED, source: HistorySource = 'sales') => readHistoryFile({ text: [REAL_SALE, ...rows.map(shop)].join('\n'), source, locationId: 'waunakee', exportedOn });
const orders = async () => (await pool.query(`select o.gymdesk_member_id as who, o.member_id::text as member, o.invoice_ref as invoice, o.gateway_txn_ref as txn, o.total_cents as cents, o.status,
    (select string_agg(l.item_name, ', ' order by l.line_no) from imported_shop_order_lines l where l.order_id = o.id) as items from imported_shop_orders o order by 3, 1, 7`)).rows;
const LATER = '2026-12-22';
/** The same export through the older school refresh. */
const refresh = async (rows: string[]) => {
  const payments = parsePaymentHistoryCsv([PAY, ...rows].join('\n')).rows.map(row => ({ ...row, locationId: 'waunakee', ref: row.ref.replace(/^pay:(txn:)?school:/, 'pay:$1waunakee:') }));
  await importGymdeskArchive(pool as any, { members: ['501', '601'].map(memberId => ({ memberId, locationId: 'waunakee', status: 'active' })), payments } as any);
};
const facts = async () => (await pool.query(`select id::text, gymdesk_member_id, member_id::text, invoice_ref, gateway_txn_ref, status, amount_cents, total_cents, refunded_cents, description from imported_payments order by id`)).rows;

test('a later export keeps siblings on one invoice and one charge apart, so a refund stays with its own child', async () => {
  const family = (n: number, avery: object = {}) => [
    TUITION({ invoice: `F${n}`, txn: `T${n}` }), TUITION({ invoice: `F${n}`, txn: `T${n}`, member: '601', name: 'Avery Sample', ...avery })];
  const twelve = Array.from({ length: 12 }, (_, n) => n);
  await load(file(twelve.flatMap(n => family(n))));
  const before = (await pool.query('select id::text, gymdesk_member_id from imported_payments order by id')).rows;
  await load(file(twelve.flatMap(n => family(n, { status: 'Refunded', refunded: '103.00' })), 'payments', LATER));
  assert.deepEqual((await pool.query('select id::text, gymdesk_member_id from imported_payments order by id')).rows, before);
  const rows = (await pool.query(`select p.gymdesk_member_id as who, p.member_id::text as member, r.gymdesk_member_id as file_who, p.status, coalesce(p.refunded_cents, 0) as back, count(*)::int as n
    from imported_payments p join gymdesk_history_rows r on r.payment_id = p.id join gymdesk_history_loads l on l.id = r.load_id and l.exported_on = $1 group by 1, 2, 3, 4, 5 order by 1`, [LATER])).rows;
  assert.deepEqual(rows, [{ who: '501', member: MEMBER, file_who: '501', status: 'paid', back: 0, n: 12 }, { who: '601', member: VERONA_MEMBER, file_who: '601', status: 'refunded', back: 10300, n: 12 }]);
});

test('a payment under another member number on the same bill is not touched, and the pair is listed', async () => {
  const other = await held({ gymdesk_member_id: '777', member_id: null, total_cents: 10300 });
  await load(file([TUITION()]));
  assert.deepEqual((await pool.query('select gymdesk_member_id as who, gateway_txn_ref as txn from imported_payments order by 1')).rows, [{ who: '501', txn: '40011' }, { who: '777', txn: null }]);
  const report = await historyReport(pool as any, ['waunakee']);
  assert.deepEqual(report.differences.map(row => [row.problem, row.invoice, row.name]), [['other_person', '9001', 'Riley Sample']]);
  assert.deepEqual([(await one('select status from imported_payments where id = $1', [other])).status, report.noPayment.some(row => row.memberId === MEMBER)], ['paid', false]);
  // The two sides name different people for one row.
  await pool.query(`update imported_payments set gymdesk_member_id = '601' where gateway_txn_ref = '40011'`);
  assert.ok((await historyReport(pool as any, ['waunakee'])).differences.some(row => row.problem === 'different' && row.transactionId === '40011'));
});

test('a payment with no member number gets it from the file, and then its student', async () => {
  const id = await held({ gymdesk_member_id: 'no-number', member_id: null });
  await load(file([TUITION()]));
  assert.deepEqual(await one('select gymdesk_member_id as who, member_id::text as member from imported_payments where id = $1', [id]), { who: '501', member: MEMBER });
});

test('a school refresh with the same export changes nothing', async () => {
  const cases: Array<[string, string[]]> = [
    ['paid and declined, no transaction number', [TUITION({ txn: '' }), TUITION({ txn: '', status: 'Declined' })]],
    ['declined with none and paid with one', [TUITION({ txn: '', status: 'Declined' }), TUITION()]],
    ['siblings on one invoice, one refunded', [TUITION({ txn: '', status: 'Refunded', refunded: '103.00' }), TUITION({ txn: '', member: '601', name: 'Avery Sample' })]],
    ['siblings on one charge', [TUITION({ status: 'Refunded', refunded: '103.00' }), TUITION({ member: '601', name: 'Avery Sample' })]],
    ['neither number', [TUITION({ invoice: '', txn: '' }), TUITION({ invoice: '', txn: '' }), TUITION({ invoice: '', txn: '', member: '601', name: 'Avery Sample' })]],
    ['one charge for two invoices', [TUITION(), TUITION({ invoice: '9002' })]],
  ];
  for (const [name, rows] of cases) {
    for (const table of ['gymdesk_history_rows', 'gymdesk_history_loads', 'imported_payments']) await pool.query(`delete from ${table}`);
    await load(file(rows));
    const [first, money] = [await facts(), await revenue()];
    assert.equal(first.length, rows.length, name);
    await refresh(rows);
    assert.deepEqual(await facts(), first, name);
    await refresh([...rows].reverse());
    assert.deepEqual(await facts(), first, `${name}, the other way round`);
    assert.equal(await revenue(), money, name);
  }
});

test('an export from before the last school refresh fills in blanks and never takes back a refund', async () => {
  const id = await held({ status: 'refunded', refunded_cents: 10300, total_cents: 10300, imported_at: '2026-12-18T18:00:00Z' });
  assert.equal(await revenue(), 0);
  await load(file([TUITION({ refunded: '0.00' })], 'payments', '2026-12-10'));
  const now = () => one('select status, refunded_cents as back, gateway_txn_ref as txn, method_label as method from imported_payments where id = $1', [id]);
  assert.deepEqual(await now(), { status: 'refunded', back: 10300, txn: '40011', method: 'Visa' });
  assert.equal(await revenue(), 0);
  // A later export is believed, whatever day its files are run. So is one after that.
  await load(file([TUITION({ status: 'Refunded', refunded: '50.00' })], 'payments', '2026-12-20'));
  assert.equal((await now()).back, 5000);
  await load(file([TUITION({ status: 'Refunded', refunded: '103.00' })], 'payments', '2026-12-21'));
  assert.equal((await now()).back, 10300);
});

test('a file downloaded with a date filter never says complete, and what it leaves out is counted', async () => {
  await held({ invoice_ref: '100', paid_on: '2024-01-01', scheduled_on: '2024-01-01' });
  await load(file([TUITION()]), shopFile([{}]));
  let [school] = await historySchools(pool as any, ['waunakee']);
  assert.deepEqual([school.completeThrough, school.payments!.from, school.payments!.earlier, school.shop!.earlier], [null, '2026-12-01', 1, 0]);
  const check = (await pool.query(historySqlFiles([file([TUITION()])]).at(-1)!.body)).rows;
  assert.deepEqual(check.filter(row => row.part === '1 not covered').map(row => [row.list, row.day, row.crm, row.same]), [['payments', '2026-12-01', '1', 'NO']]);
  await load(file([TUITION(), TUITION({ invoice: '100', txn: '1', day: '1/1/2024' })], 'payments', LATER));
  [school] = await historySchools(pool as any, ['waunakee']);
  assert.deepEqual([school.completeThrough, school.payments!.from, school.payments!.earlier], ['2026-12-19', '2024-01-01', 0]);
});

test('a later Sales export in another order keeps each order with its own buyer', async () => {
  const riley = { txn: '7' }, avery = { txn: '7', member: '601', name: 'Avery Sample', invoice: 'S2', item: 'Tee', total: '25.00' };
  await load(shopFile([riley, avery]));
  const first = await orders();
  assert.deepEqual(first.map(row => [row.who, row.member, row.invoice, row.items]), [['501', MEMBER, 'S1', 'Belt'], ['601', VERONA_MEMBER, 'S2', 'Tee']]);
  await load(shopFile([avery, riley], LATER));
  assert.deepEqual(await orders(), first);
  assert.equal(await revenue(), 4500);
});

test('one charge in the Direct file and the Online file, for two people, is two orders', async () => {
  await load(shopFile([{ txn: '7', invoice: '' }], EXPORTED, 'sales_direct'), shopFile([{ txn: '7', invoice: '', member: '601', name: 'Avery Sample', item: 'Tee', total: '25.00' }], EXPORTED, 'sales_online'));
  assert.deepEqual((await orders()).map(row => [row.who, row.cents]), [['501', 2000], ['601', 2500]]);
  assert.equal(await revenue(), 4500);
});

test('a cash order counts once after its name is fixed, or a transaction number appears', async () => {
  for (const member of ['501', '']) {
    for (const [before, after] of [[{ name: 'Rily Sample' }, { name: 'Riley Sample' }], [{}, { txn: '50009' }]] as Array<[Shop, Shop]>) {
      for (const table of ['gymdesk_history_rows', 'gymdesk_history_loads', 'imported_shop_order_lines', 'imported_shop_orders']) await pool.query(`delete from ${table}`);
      await load(shopFile([{ member, ...before }]));
      await load(shopFile([{ member, ...after }], LATER));
      const rows = await orders();
      assert.deepEqual([rows.length, rows[0].txn, await revenue()], [1, after.txn ?? '', 2000]);
      assert.equal((await one('select customer_name from imported_shop_orders')).customer_name, 'Riley Sample');
    }
  }
});

test('an order GymDesk moves to another student moves here too', async () => {
  const row = (member: string, name: string) => sale('77', name, member, '', '12/01/2026', 'Sam', '', 'Cash', '', '', 'Belt', '', '', '20.00', '', 'Paid');
  await oldShopRow();
  await load(file([row('501', 'Riley Sample')], 'sales'));
  assert.equal(await revenue(), 2000);
  await load(file([row('601', 'Avery Sample')], 'sales', LATER));
  assert.deepEqual((await orders()).map(order => [order.who, order.member]), [['601', VERONA_MEMBER]]);
  const family = await one('select o.family_id = m.family_id as same from imported_shop_orders o join members m on m.id = o.member_id');
  assert.equal(family.same, true);
  // Riley's older row is not explained by it any more.
  assert.equal((await one('select replaced_by_order_id as by from imported_pro_shop_sales')).by, null);
});

test('tuition and a shop order on one charge are two, and a shop order that is the payment is one', async () => {
  await load(file([TUITION({ txn: '7' })]), shopFile([{ txn: '7' }]));
  assert.deepEqual((await collectedRevenue(pool as any, null, '2026-12-01', '2027-01-01')).map(cell => [cell.category, cell.cents]).sort(), [['membership', 10000], ['retail', 2000]]);
  assert.deepEqual((await ledger()).transactions.map((row: any) => row.amountCents).sort((a: number, b: number) => a - b), [2000, 10300]);
  await load(file([TUITION({ txn: '7' }), pay('12/01/2026', '12/01/2026', '501', 'Riley Sample', '1 x Belt', 'S1', 'Paid', 'Visa', '20.00', '', '', '20.00', '', '', '7', 'Other')], 'payments', LATER));
  assert.equal(await revenue(), 12000);
  assert.equal((await ledger()).count, 2);
});

test('an older sale that says whose it was is only replaced by that student\'s order for the same item', async () => {
  await oldShopRow({ item_name: '1 x Belt' });
  await oldShopRow({ item_name: '1 x Mouthguard' });
  await oldShopRow({ item_name: '1 x Bow', gymdesk_member_id: null, member_id: null, amount_cents: 500 });
  await load(shopFile([{ member: '', name: 'Pat Walkin' }, { member: '', name: 'Pat Walkin', invoice: 'S2', item: 'Bow', total: '5.00' }]));
  assert.equal(await revenue(), 2000 + 2000 + 2000 + 500);
  const left = async () => (await historyReport(pool as any, ['waunakee'])).differences.filter(row => row.problem === 'old_shop_row').map(row => row.invoice).sort();
  assert.deepEqual(await left(), ['1 x Belt', '1 x Mouthguard']);
  await load(shopFile([{ member: '', name: 'Pat Walkin' }, { invoice: 'S3' }], LATER));
  assert.deepEqual(await left(), ['1 x Mouthguard']);
});

test('who an order was billed to is kept and can be searched', async () => {
  await load(shopFile([{ billed: 'Morgan Payer', txn: '7' }]));
  assert.equal((await one('select billed_to from imported_shop_orders')).billed_to, 'Morgan Payer');
  const found = (await call(owner, 'GET', '/v1/billing/transactions?q=morgan')).body.transactions;
  assert.deepEqual(found.map((row: any) => [row.invoiceNumber, row.note]), [['S1', 'Billed to Morgan Payer']]);
});

test('current students with no payment are listed, and a family payment is noted', async () => {
  assert.deepEqual((await historyReport(pool as any, ['waunakee', 'verona'])).noPayment.map(row => [row.memberId, row.familyPaid]).sort(), [[MEMBER, false], [VERONA_MEMBER, false]].sort());
  await load(file([]), file([sale('3', 'Jordan S', '', 'parent@example.test', '12/03/2026', 'Sam', '', 'Visa', '60001', '', 'C', '', '', '3.00', '', 'Paid')], 'sales'));
  assert.deepEqual((await historyReport(pool as any, ['waunakee'])).noPayment.map(row => [row.memberId, row.familyPaid]), [[MEMBER, true]]);
  await load(file([TUITION()]));
  assert.equal((await historyReport(pool as any, ['waunakee'])).noPaymentCount, 0);
});

test('only an owner or a manager can read the history check, and only for their own schools', async () => {
  await load(file([TUITION()]));
  const get = (who: string, query = '') => call(who, 'GET', '/v1/billing/gymdesk-history' + query);
  const mine = await get(manager, '?detail=1');
  assert.equal(mine.status, 200);
  assert.deepEqual(mine.body.schools.map((row: any) => row.locationId), ['waunakee']);
  assert.equal(mine.body.report.months.length, 1);
  assert.equal((await get(owner)).body.schools.length, 6);
  assert.equal('report' in (await get(owner)).body, false);
  assert.equal((await get(manager, '?locationId=verona')).status, 403);
  assert.equal((await get(owner, '?locationId=nowhere')).status, 400);
  // Seeing revenue does not make a front desk or coach login a manager.
  const richDesk = login({ email: 'desk2@example.test', platformRole: 'front_desk', canFinance: true });
  for (const who of [desk, coach, parent, plainLead, richDesk, '']) {
    const res = await get(who);
    assert.ok([401, 403].includes(res.status), `${res.status}`);
    assert.equal(res.body.schools, undefined);
  }
});

test('a payment can be looked up by transaction number, invoice number, amount, or person', async () => {
  await load(file([TUITION(), TUITION({ invoice: '9002', txn: '40012', day: '12/05/2026', total: '88.88' })]), file([sale('77', 'Jordan Sample', '', 'parent@example.test', '12/01/2026', 'Sam', '', 'Visa', '50001', '', 'Belt', '', '', '1045.50', '', 'Paid')], 'sales'));
  const find = async (q: string) => (await call(owner, 'GET', '/v1/billing/transactions?q=' + encodeURIComponent(q))).body.transactions.map((row: any) => row.invoiceNumber);
  assert.deepEqual(await find('40012'), ['9002']);
  assert.deepEqual(await find('9001'), ['9001']);
  assert.deepEqual(await find('$88.88'), ['9002']);
  assert.deepEqual(await find('1,045.50'), ['77']);
  // Jordan bought the belt and is who the tuition was billed to.
  assert.deepEqual((await find('jordan')).sort(), ['77', '9001', '9002']);
  assert.deepEqual((await find('riley')).sort(), ['9001', '9002']);
});

test('an old payment with no student in the CRM is found by the student\'s name, and says who it was billed to', async () => {
  await load(file([
    pay('07/01/2019', '07/01/2019', '999', 'Zed Gone', 'July tuition', '0007777', 'Paid', 'Visa', '100.00', '0', '3.00', '103.00', '', 'Zoe Gone', '70001', 'Membership'),
    pay('08/01/2019', '08/01/2019', '998', 'Zoe Gone', 'August tuition', '0007778', 'Paid', 'Visa', '100.00', '0', '3.00', '103.00', '', 'zoe gone', '70002', 'Membership'),
    TUITION(),
  ]));
  assert.equal((await one(`select member_id from imported_payments where invoice_ref = '0007777'`)).member_id, null);
  const find = async (q: string) => (await call(owner, 'GET', '/v1/billing/transactions?q=' + encodeURIComponent(q))).body.transactions.map((row: any) => [row.invoiceNumber, row.memberName, row.note]);
  const zed = ['0007777', 'Zed Gone', 'Billed to Zoe Gone'];
  for (const q of ['zed', 'Zed Gone', '0007777']) assert.deepEqual(await find(q), [zed], q);
  assert.deepEqual(await find('zoe'), [['0007778', 'Zoe Gone', ''], zed]);
  // A payment with its student attached reads as before.
  assert.deepEqual(await find('9001'), [['9001', 'Riley Sample', '']]);
});

test('the check query is one read-only statement and shows what does not match', async () => {
  const files = historySqlFiles([file([TUITION(), TUITION({ invoice: '9002', txn: '40012' })])]);
  for (const sql of files.slice(0, -1)) await pool.query(sql.body);
  await pool.query(`delete from imported_payments where invoice_ref = '9002'`);
  const client = await pool.connect();
  try {
    await client.query('begin read only');
    const rows = (await client.query(files.at(-1)!.body)).rows;
    assert.deepEqual(rows.filter(row => row.part === '2 months').map(row => [row.gymdesk, row.crm, row.same]), [['2 / 206.00 / back 0.00', '1 / 103.00 / back 0.00', 'NO']]);
    assert.equal(rows.filter(row => row.part === '3 gymdesk_only').length, 1);
    assert.equal(rows.filter(row => row.part === '1 loaded').length, 1);
    await client.query('rollback');
  } finally { client.release(); }
});

test('the command writes private SQL files, prints no names, and undoes a comparison', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gd-history-'));
  await writeFile(join(root, 'waunakee-payments.csv'), `${PAY}\n${TUITION()}\n`);
  await writeFile(join(root, 'waunakee-sales.csv'), `${SALE}\n${sale('77', 'Riley Sample', '501', '', '12/01/2026', 'Sam', '', 'Visa', '50001', '', 'Belt', '', '', '20.00', '', 'Paid')}\n`);
  const out = await mkdtemp(join(tmpdir(), 'gd-history-sql-'));
  const options = readOptions(['--dir', root, '--exported-on', EXPORTED, '--sql-out', join(out, 'sql'), '--compare', '--report-out', join(out, 'lists.txt')]);
  const text = await runHistory(options, pool as any);
  assert.match(text, /Waunakee[^\n]*complete through 2026-12-19/);
  assert.match(text, /Undone/);
  assert.doesNotMatch(text, /Riley|Jordan/);
  assert.equal((await one('select count(*)::int as n from imported_payments')).n, 0);
  const names = (await readdir(join(out, 'sql'))).sort();
  assert.deepEqual(names, ['01-waunakee-payments-rows-1-of-1.sql', '02-waunakee-payments-finish.sql', '03-waunakee-sales-rows-1-of-1.sql', '04-waunakee-sales-finish.sql', '05-check.sql']);
  assert.equal((await stat(join(out, 'sql', names[0]))).mode & 0o777, 0o600);
  for (const name of names) await pool.query(await readFile(join(out, 'sql', name), 'utf8'));
  assert.equal((await one('select count(*)::int as n from imported_payments')).n, 1);
  await assert.rejects(runHistory(options, pool as any), /is not empty/);
  assert.throws(() => readOptions(['--dir', join(import.meta.dirname, '..'), '--exported-on', EXPORTED]), /inside the code folder/);
  await writeFile(join(root, 'waunakee-payments.csv'), `${PAY}\n${TUITION({ day: 'soon' })}\n`);
  await assert.rejects(runHistory(readOptions(['--dir', root, '--exported-on', EXPORTED, '--sql-out', join(out, 'sql2')]), null), /1 rows cannot be read[\s\S]*Nothing was written/);
});
