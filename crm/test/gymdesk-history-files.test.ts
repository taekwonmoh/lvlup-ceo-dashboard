/** Reading GymDesk's payments and Sales exports. Invented people and numbers only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HeaderProblem, looksLikeCard, readHistoryFile, readItems, readWhen, type HeaderChoices, type HistorySource } from '../src/gymdesk-history-files.ts';
import { historySqlFiles, quote, stageSql } from '../src/gymdesk-history-sql.ts';
import { pairPayments, pairShopRows } from '../src/gymdesk-payment-pairs.ts';

const PAY = 'Scheduled,"Charge Date","Member ID",Name,Description,"Invoice #",Status,Type,Amount,Tax,"Processing Fee",Total,Refunded,"Billed to","Transaction ID","Income Category","GL Code","Department Code","Venue Code"';
const SALE = 'Order #,Customer,Date,Staff,Discount Code,Payment Method,Transaction Number,Items,Tax,Total,Status';
const read = (text: string, source: HistorySource = 'payments', choices: HeaderChoices = {}) => readHistoryFile({ text, source, locationId: 'waunakee', exportedOn: '2026-12-20', ...choices });

test('a payments row keeps every number, and blanks stay unknown instead of zero', () => {
  const file = read(`\uFEFF${PAY}\n12/01/2026,12/02/2026,501,Riley Sample,"Tuition, December",9001,Paid,Visa,$179.00,$0.00,$5.37,"$1,184.37",,Pat Sample,40011,Membership,,,\n12/09/2026,,501,Riley Sample,Tuition,9002,Scheduled,,179.00,,,,,,,Membership,,,`);
  const [paid, waiting] = file.rows;
  assert.deepEqual([paid.paidOn, paid.scheduledOn, paid.memberId, paid.invoiceRef, paid.txnRef, paid.methodLabel, paid.billedTo, paid.category], ['2026-12-02', '2026-12-01', '501', '9001', '40011', 'Visa', 'Pat Sample', 'Membership']);
  assert.deepEqual([paid.amountCents, paid.taxCents, paid.feeCents, paid.totalCents, paid.refundedCents], [17900, 0, 537, 118437, null]);
  assert.deepEqual([waiting.status, waiting.paidOn, waiting.totalCents, waiting.taxCents], ['scheduled', '2026-12-09', 17900, null]);
  assert.deepEqual([file.completeThrough, file.firstOn, file.rows.length, file.notLoaded], ['2026-12-19', '2026-12-02', 2, []]);
});

test('a bill that is not due yet is left out, and a payment from after the download is not believed', () => {
  const row = (day: string, status: string) => `${day},,501,A,x,1,${status},Visa,1.00,,,1.00,,,,Membership,,,`;
  const file = read([PAY, row('12/20/2026', 'Pending'), row('01/01/2027', 'Scheduled'), row('12/21/2026', 'Paid')].join('\n'));
  assert.deepEqual([file.rows.map(r => r.paidOn), file.notDue, file.notLoaded], [['2026-12-20'], 1, [{ row: 4, reason: 'it is dated after the day the file was downloaded' }]]);
});

test('columns that are not known stop the read, and every one is listed at once', () => {
  assert.throws(() => read('Order #,Buyer,When,Till,Total\n1,A,2026-12-01,x,$1.00', 'sales'), (err: Error) => {
    assert.ok(err instanceof HeaderProblem);
    assert.match(err.message, /Columns this does not know: "When", "Till"/);
    for (const field of ['date', 'staff', 'discount_code', 'method', 'transaction', 'items', 'status']) assert.match(err.message, new RegExp(`${field} \\(looked for`));
    return true;
  });
  assert.throws(() => read(`${SALE},Subtotal,Amount\n`, 'sales'), /Two columns look like amount: "Subtotal" and "Amount"/);
  const file = read('Order #,Buyer,When,Till,Item,Total\n1,Ari Example,2026-12-01 4:05 PM,Drawer 1,Belt,$1.00', 'sales', { map: { When: 'date' }, ignore: ['Till'], without: ['staff', 'discount_code', 'method', 'transaction', 'status'] }).notLoaded;
  // Saying the file has no status does not make a blank status readable.
  assert.deepEqual(file, [{ row: 2, reason: 'the status is blank' }]);
  assert.throws(() => read(PAY, 'payments', { map: { Name: 'colour' } }), /"colour" is not a field/);
});

test('an order keeps its time, staff, code, and items, and two of the same item stay two', () => {
  const file = read(`${SALE}\n77,Ari Example,12/01/2026 4:05 PM,Sam Staff,SAVE5,Visa,50001,"2 x Belt; Team Tee",$2.75,$52.75,Paid\n78,Ari Example,12/01/2026 4:09 PM,Sam Staff,,Cash,,Hair Bow,,$5.00,Paid\n79,Ari Example,12/01/2026 4:09 PM,Sam Staff,,Cash,,Hair Bow,,$5.00,Paid`, 'sales_direct');
  assert.deepEqual(file.rows.map(row => row.ref), ['sale:waunakee:o:77', 'sale:waunakee:o:78', 'sale:waunakee:o:79']);
  assert.deepEqual(file.rows[0].sale, {
    orderNumber: '77', soldAt: '2026-12-01 16:05', soldBy: 'Sam Staff', channel: 'Direct', discountCode: 'SAVE5', discountCents: null, email: '',
    items: [{ name: 'Belt', sku: '', qty: 2, amountCents: null }, { name: 'Team Tee', sku: '', qty: 1, amountCents: null }],
  });
  assert.equal(file.rows[0].amountCents, 5000);
});

test('with no order or transaction number, two sales that look the same are still two, and a second reading gives the same ids', () => {
  const text = `Customer,Date,Staff,Discount Code,Method,Transaction Number,Item,Total,Status\nAri Example,12/01/2026,Sam,,Cash,,Hair Bow,$5.00,Paid\nAri Example,12/01/2026,Sam,,Cash,,Hair Bow,$5.00,Paid`;
  const refs = read(text, 'sales').rows.map(row => row.ref);
  assert.equal(new Set(refs).size, 2);
  assert.deepEqual(read(text, 'sales').rows.map(row => row.ref), refs);
});

test('a file with a row for each item becomes one order, and rows that do not add up are listed', () => {
  const head = 'Order #,Customer,Date,Staff,Discount Code,Method,Transaction Number,Item,Qty,Item Price,Total,Status\n';
  const row = (order: number, item: string, price: string, total: string) => `${order},Ari Example,12/01/2026,Sam,,Visa,5${order},${item},1,${price},${total},Paid\n`;
  const repeated = read(head + row(1, 'Belt', '$10.00', '$25.00') + row(1, 'Tee', '$15.00', '$25.00'), 'sales').rows;
  assert.deepEqual(repeated.map(o => [o.totalCents, o.sale!.items.length]), [[2500, 2]]);
  const own = read(head + row(2, 'Belt', '$10.00', '$10.00') + row(2, 'Tee', '$15.00', '$15.00'), 'sales').rows;
  assert.deepEqual(own.map(o => [o.totalCents, o.sale!.items.length]), [[2500, 2]]);
  const wrong = read(head + row(3, 'Belt', '$10.00', '$40.00') + row(3, 'Tee', '$15.00', '$40.00'), 'sales');
  assert.deepEqual([wrong.rows.length, wrong.notLoaded.map(bad => bad.row)], [0, [2, 3]]);
});

test('a row that cannot be read is listed by number and never holds the value', () => {
  const file = read(`${PAY}\nsoon,,1,A,x,1,Paid,Visa,1.00,,,1.00,,,1,Other,,,\n,12/01/2026,1,A,x,1,Paid,Visa,ten,,,1.00,,,1,Other,,,\n,12/01/2026,1,A,${['4111', '1111', '1111', '1111'].join(' ')},1,Paid,Visa,1.00,,,1.00,,,1,Other,,,\n,12/01/2026,1,A,x,1,Paid,Visa,1.00,,,1.00,,,1,Other,,,`);
  assert.equal(file.rows.length, 1);
  assert.deepEqual(file.notLoaded.map(bad => bad.row), [2, 3, 4]);
  assert.doesNotMatch(JSON.stringify(file.notLoaded), /4111|ten|soon/);
  assert.equal(looksLikeCard('40056780001234567'), false);
});

test('dates and items are read the ways people write them', () => {
  assert.deepEqual(readWhen('Dec 1, 2026 at 4:05 pm'), { day: '2026-12-01', time: '16:05' });
  assert.deepEqual(readWhen('2026-12-01T09:30:00'), { day: '2026-12-01', time: '09:30' });
  for (const wrong of ['02/30/2026', '13:00', 'soon', '12/01/2026 25:00']) assert.equal(readWhen(wrong), null);
  assert.deepEqual(readItems('1 x Belt, 2 x Tee, blue').map(item => [item.name, item.qty]), [['Belt', 1], ['Tee, blue', 2]]);
});

test('values are quoted, and every SQL file is under the limit and is all or nothing', () => {
  assert.equal(quote(`O'Neil '); drop table members; --\\`), `'O''Neil ''); drop table members; --\\'`);
  const rows = Array.from({ length: 400 }, (_, i) => `,12/01/2026,${i},"O'Neil ${i} é",x,${i},Paid,Visa,1.00,,,1.00,,,T${i},Other,,,`).join('\n');
  const file = read(`${PAY}\n${rows}`);
  const parts = stageSql(file, 20_000);
  assert.ok(parts.length > 3);
  const files = historySqlFiles([file], 20_000);
  for (const sql of files.filter(f => !f.readOnly && !f.name.endsWith('finish.sql'))) {
    assert.ok(Buffer.byteLength(sql.body) <= 20_000, sql.name);
    assert.match(sql.body, /^begin;\nset local standard_conforming_strings = on;/);
    assert.match(sql.body, /commit;\n$/);
  }
  const all = files.map(f => f.body).join('\n');
  assert.doesNotMatch(all, /\bdelete\s+from\b|\btruncate\b|\bdrop\b/i);
  // Only the history's own tables are written.
  const written = new Set([...all.matchAll(/(?:^|\s)(?:insert into|update)\s+([a-z_]+)/gi)].map(m => m[1]).filter(name => name !== 'set'));
  assert.deepEqual([...written].sort(), ['gymdesk_history_loads', 'gymdesk_history_rows', 'imported_payments']);
  assert.doesNotMatch(files.at(-1)!.body, /\b(insert|update|delete|begin|commit)\b/i);
});

test('a later export finds the same payment under its other id, and never two different ones', () => {
  const held = { key: 'pay:old', locationId: 'waunakee', invoiceRef: '9001', txnRef: null as string | null, scheduledOn: '2026-12-01', paidOn: '2026-12-02', amountCents: 17900 };
  const next = { ...held, key: 'pay:new', txnRef: '40011' };
  assert.deepEqual([...pairPayments([held], [next])], [['pay:new', 'pay:old']]);
  assert.deepEqual([...pairPayments([{ ...held, txnRef: '40010' }], [next])], []);
  assert.deepEqual([...pairPayments([held], [next, { ...next, key: 'pay:two', txnRef: '40012' }])], [['pay:new', 'pay:old']]);
  assert.deepEqual([...pairPayments([held], [{ ...next, locationId: 'verona' }])], []);
  assert.deepEqual([...pairShopRows(['shop:1:2026-12-01:belt:4', 'shop:1:2026-12-01:belt:9'], ['shop:1:2026-12-01:belt:7', 'shop:1:2026-12-01:belt:8', 'shop:1:2026-12-01:belt:11'])],
    [['shop:1:2026-12-01:belt:7', 'shop:1:2026-12-01:belt:4'], ['shop:1:2026-12-01:belt:8', 'shop:1:2026-12-01:belt:9']]);
});
