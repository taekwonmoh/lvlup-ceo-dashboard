/**
 * What GymDesk really took. Its amount column is the list price before discounts, so a
 * student who trains for free has a full price there and a total of 0. Invented people on a
 * real local database.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { salesTaxReport } from '../src/accounting-export.ts';
import { planBillingRun } from '../src/billing-plan.ts';
import { collectedRevenue } from '../src/collected-revenue.ts';
import { findPossibleDuplicates } from '../src/manual-payment-duplicates.ts';
import { paymentsCsv } from '../src/payments-export.ts';
import { makeWorld, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_gymdesk_collected_test'); });
after(async () => { await w.pool.end(); });
beforeEach(() => w.reset());

const owner = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9e9 } as any;
const answers = async () => (await planBillingRun(w.pool as any, { on: w.today(), locationIds: ['waunakee'] })).lines.map(line => [line.memberNames, line.action, line.reason]).sort();

test('a free student\'s GymDesk row does not pay a brother\'s bill', async () => {
  const paying = await w.kid({ name: 'Ann', cents: 9900 });
  const free = await w.kid({ family: paying.family, name: 'Ben', cents: 0, card: false });
  await w.gymdeskPaid(free, '2027-01-01', 9900, { total: 0, fee: 0 });
  await w.at('2027-01-01').run();
  assert.deepEqual(w.charges.map(charge => [charge.profile, charge.cents]), [[paying.profile, 9900]]);
  assert.equal(await w.nextBill(paying), '2027-02-01');
});

test('a discounted payment is matched by what was paid, with or without a card fee', async () => {
  const kid = await w.kid({ name: 'Ann', cents: 7900 });
  await w.gymdeskPaid(kid, '2027-01-01', 23900, { total: 8137, fee: 237 });
  assert.deepEqual(await answers(), [['Ann Sample', 'settle', 'gymdesk_payment']]);
  // The list price alone does not make it this bill.
  const other = await w.kid({ name: 'Bea', cents: 23900 });
  await w.gymdeskPaid(other, '2027-01-01', 23900, { total: 8137, fee: 237 });
  assert.deepEqual((await answers())[1], ['Bea Sample', 'decide', 'gymdesk_unclear']);
});

test('a row with no total still counts by its amount, and one given back in full does not count', async () => {
  const plain = await w.kid({ name: 'Ann' });
  await w.gymdeskPaid(plain, '2027-01-01', 10000);
  const back = await w.kid({ name: 'Bea' });
  await w.gymdeskPaid(back, '2027-01-01', 12000, { total: 10300, fee: 300, refunded: 10300 });
  assert.deepEqual(await answers(), [['Ann Sample', 'settle', 'gymdesk_payment'], ['Bea Sample', 'charge', null]]);
});

test('revenue, the sales tax report, the export, and the duplicate check use what was paid', async () => {
  await w.pool.query('delete from imported_payments');
  const kid = await w.kid({ name: 'Ann' });
  await w.gymdeskPaid(kid, '2027-01-05', 23900, { total: 0, fee: 0 });
  await w.gymdeskPaid(kid, '2027-01-06', 23900, { total: 8137, fee: 237 });
  await w.gymdeskPaid(kid, '2027-01-07', 5000, { total: 5275, fee: 0, tax: 275 });
  await w.gymdeskPaid(kid, '2027-01-08', 4000);
  const cells = await collectedRevenue(w.pool as any, null, '2027-01-01', '2027-02-01');
  assert.equal(cells.reduce((sum, cell) => sum + cell.cents, 0), 7900 + 5000 + 4000);

  const report = (await salesTaxReport(w.pool as any, { actor: owner, from: '2027-01-01', to: '2027-01-31', locationId: 'waunakee' } as any)).body as any;
  assert.equal(JSON.stringify(report).includes('23900'), false);
  assert.match(JSON.stringify(report), /16900/);

  const csv = (await paymentsCsv(w.pool as any, { from: '2027-01-01', to: '2027-01-31', locations: ['waunakee'] })).split(/\r?\n/).slice(1, 5).map(line => line.split(',').slice(5, 9).join(' '));
  assert.deepEqual(csv, ['0.00  0.00 0.00', '79.00  2.37 81.37', '50.00 2.75 0.00 52.75', '40.00  0.00 40.00']);

  const same = (cents: number) => findPossibleDuplicates(w.pool as any, owner, {
    memberId: kid.member, familyId: kid.family, locationId: 'waunakee', paidOn: '2027-01-06', totalCents: cents, priceCents: cents, lines: [],
  } as any);
  assert.deepEqual((await same(7900)).map(row => row.amountCents), [7900]);
  assert.deepEqual(await same(23900), [], 'nobody paid the list price');
});

test('part of a discounted payment given back comes off what was paid, not off the list price', async () => {
  await w.pool.query('delete from imported_payments');
  const kid = await w.kid({ name: 'Ann' });
  await w.gymdeskPaid(kid, '2027-01-06', 23900, { total: 8000, fee: 0, refunded: 2000 });
  await w.pool.query(`update imported_payments set status = 'refunded'`);
  const cells = await collectedRevenue(w.pool as any, null, '2027-01-01', '2027-02-01');
  assert.equal(cells.reduce((sum, cell) => sum + cell.cents, 0), 6000);
  const csv = (await paymentsCsv(w.pool as any, { from: '2027-01-01', to: '2027-01-31', locations: ['waunakee'] })).split(/\r?\n/).slice(1, 3).map(line => line.split(',')[8]);
  assert.deepEqual(csv.map(Number).sort((a, b) => a - b), [-20, 80]);
});
