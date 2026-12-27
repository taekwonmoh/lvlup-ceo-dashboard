/**
 * One invented day at one school: a register card sale, a cash sale, a one-off charge, a
 * tuition charge, a partial refund, and a same-price exchange, each made through the real
 * routes and the real daily run. Then every page that shows money has to give the same
 * answer, and every page that shows failed payments has to count the same family.
 * Real Postgres (never :5432), a pretend Authorize.net, no network.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { signToken } from '../src/auth.ts';
import { ensureBillingSchedule } from '../src/billing-schedule.ts';
import { runDailyRecurringBilling } from '../src/daily-recurring-billing.ts';
import { CrmError } from '../src/errors.ts';
import { storeVaultedProfile } from '../src/payment-link.ts';
import {
  allowRefunds, call, clearMoney, closeDesk, desk, ENV, FAMILY, gateway, manager, MEMBER, openDesk, owner, parent, pool, TODAY,
} from './money-desk.ts';

const SHY_FAMILY = '00000000-0000-4000-8000-0000000000b9';
const SHY_MEMBER = '00000000-0000-4000-8000-0000000000c9';
const yesterday = new Date(Date.parse(TODAY) - 86400000).toISOString().slice(0, 10);
let tee = '';
let spare = '';
let card = '';
let seq = 0;
const key = (name: string) => `${name}-${String(++seq).padStart(16, '0')}`;

const ok = async (who: string, method: string, path: string, body?: unknown, env: Record<string, string> = {}) => {
  const res = await call(who, method, path, body, { env });
  assert.ok(res.status < 300, `${method} ${path} ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};

async function item(name: string) {
  const id = String((await pool.query(
    `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
     values ($1, $2, 'lvlup', 'Apparel', 'Sample', 2000, array['studio_pickup'], '[]'::jsonb, 1, 10) returning id`, [key('sku'), name])).rows[0].id);
  await pool.query(`insert into pro_shop_location_stock (item_id, location_id, qty) values ($1, 'waunakee', 10)`, [id]);
  return id;
}

async function sell(method: 'card' | 'cash', qty: number) {
  const saleKey = key('pos');
  const lineItems = [{ kind: 'item', category: 'retail', description: 'Day Tee', amountCents: 2000, qty, refId: tee }];
  const total = 2110 * qty;
  await ok(method === 'cash' ? owner : desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'start', saleKey, method, locationId: 'waunakee', buyerName: 'Riley Sample', lines: [{ itemId: tee, name: 'Day Tee', variant: '', qty }] });
  if (method === 'card') assert.equal((await ok(desk, 'POST', '/v1/pos/charge', { memberId: MEMBER, locationId: 'waunakee', paymentMethodId: card, lineItems, idempotencyKey: saleKey, expectedTotalCents: total })).charged, true);
  else assert.equal((await ok(owner, 'POST', '/v1/pos/manual-payment', { register: true, saleKey, memberId: MEMBER, locationId: 'waunakee', method, paidOn: TODAY, lineItems, expectedTotalCents: total })).persisted, true);
  await ok(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'finish', saleKey });
  return String((await pool.query(`select payment_ref from manual_payments where claim_key in ($1, 'cash:' || $1) limit 1`, [saleKey])).rows[0].payment_ref);
}

async function membership(family: string, member: string, cents: number) {
  const plan = (await pool.query(
    `insert into plans (location_id, name, program, amount_cents, interval) values ('waunakee', $1, 'taekwondo', $2, 'monthly') returning id`, [key('plan'), cents])).rows[0].id;
  const id = String((await pool.query(
    `insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on, autopay_method)
     values ($1, 'waunakee', $2, 'active', 'lvlup', '2026-01-15', '2026-01-15', $3, 'card') returning id`, [family, plan, TODAY])).rows[0].id);
  await pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [id, member]);
  await ensureBillingSchedule(pool as any, { membershipId: id, amountCents: cents, cadence: 'monthly', firstBillOn: TODAY });
}

before(async () => {
  await openDesk('crm_one_day_of_money');
  await clearMoney();
  await allowRefunds();
  await pool.query(`insert into families (id, display_name) values ($1, 'Sky Shy')`, [SHY_FAMILY]);
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status) values ($1, $2, 'waunakee', 'Sky', 'Shy', 'active')`, [SHY_MEMBER, SHY_FAMILY]);
  await pool.query(`with g as (insert into guardians (email, first_name, last_name) values ('sky@example.test', 'Pat', 'Shy') returning id)
    insert into guardian_families (family_id, guardian_id, role) select $1, id, 'payer' from g`, [SHY_FAMILY]);
  for (const [family, digits] of [[FAMILY, '0001'], [SHY_FAMILY, '0002']]) {
    await storeVaultedProfile(pool as any, {
      merchantLocationId: 'waunakee', familyId: family, customerProfileId: '9100000' + digits, paymentProfileId: '8100000' + digits,
      methodType: 'card', brand: 'Visa', last4: '1111', expMonth: 12, expYear: 2099, environment: 'live',
    } as any);
  }
  card = String((await pool.query('select id from payment_profiles where family_id = $1', [FAMILY])).rows[0].id);
  tee = await item('Day Tee');
  spare = await item('Spare Tee');
  await pool.query(`update merchant_accounts set environment = 'live', tuition_billing_on = true, billing_start_on = $1::date where location_id = 'waunakee'`, [TODAY]);
  await pool.query(`update recurring_billing_config set enabled = true, dry_run = false`);
  // A payment GymDesk could not collect the day before, from the import.
  await pool.query(`insert into imported_payments (location_id, gymdesk_member_id, gymdesk_ref, paid_on, amount_cents, status, kind) values ('waunakee', 'gd-1', 'ref-1', $1, 4200, 'failed', 'tuition')`, [yesterday]);
  // The files were downloaded this morning, so everything GymDesk took before today is here.
  await pool.query(`insert into import_runs (source, status, summary, finished_at) values ('gymdesk-full-export', 'ok', $1, now())`, [JSON.stringify({ school: 'waunakee', paymentsSkipped: 0, exportedOn: TODAY, firstPaymentOn: '2024-01-01' })]);

  const cardSale = await sell('card', 2);
  const cashSale = await sell('cash', 1);
  const offer = await ok(owner, 'POST', '/v1/billing/charges', { memberId: MEMBER, locationId: 'waunakee', category: 'private_lessons', amountCents: 5000, paymentMethodId: card, idempotencyKey: key('one') }, { BILLING_CHARGES_ENABLED: '0' });
  assert.equal(offer.charged, false);
  assert.equal((await ok(owner, 'POST', '/v1/billing/charges', {
    memberId: MEMBER, locationId: 'waunakee', category: 'private_lessons', amountCents: 5000, paymentMethodId: card, idempotencyKey: key('one'), expectedTotalCents: offer.priced.totalCents,
  })).charged, true);

  await membership(FAMILY, MEMBER, 10000);
  await membership(SHY_FAMILY, SHY_MEMBER, 9000);
  const run = await runDailyRecurringBilling(pool as any, { ...ENV, AUTHORIZENET_MODE: 'live', AUTHORIZENET_LIVE: '1' } as any, { triggeredBy: 'cron' }, {
    attemptCharge: (async (_env: unknown, body: any) => {
      if (body.paymentProfileId === '81000000002') throw new CrmError(402, 'charge_declined', 'This transaction has been declined.', { responseCode: '2', gatewayCode: '2' });
      return { transactionId: '60000000001' };
    }) as any,
    followUp: { env: {} } as any,
  });
  assert.deepEqual([run.chargedCount, run.declinedCount], [1, 1]);

  gateway.transactions.get([...gateway.transactions.keys()][0])!.status = 'settledSuccessfully';
  await ok(manager, 'POST', `/v1/pro-shop/sales/${cardSale}/refund`, {
    returnKey: key('return'), lines: [{ from: '1', qty: 1 }], expectedCents: 2110, restock: true, reason: 'Wrong size', confirm: true,
  });
  assert.equal((await ok(desk, 'POST', `/v1/pro-shop/sales/${cashSale}/exchange`, { returnKey: key('swap'), from: '1', qty: 1, toItemId: spare, toVariant: '', restock: true })).exchanged, true);
});
after(closeDesk);

const day = `from=${TODAY}&to=${TODAY}`;
const read = (path: string, env: Record<string, string> = {}, who = owner) => ok(who, 'GET', path, undefined, env);
const file = async (path: string) => String((await call(owner, 'GET', path)).text);
const byMethod = (rows: any[]) => Object.fromEntries(rows.map(row => [row.method, row]));

// Before tax and fees: tees $60.00, lesson $50.00, tuition $100.00, one tee back. Tax is 5.5% on tees only, the fee is on the rest.
const REVENUE = 19000;
const TAX = 220;
const FEES = 435;

test('Transactions, the Sales tab, and the till add up to the same money', async () => {
  const book = await read('/v1/billing/transactions?' + day);
  assert.deepEqual(book.totals, { paidCents: 21765, returnedCents: 2110, netCents: REVENUE + TAX + FEES });
  assert.deepEqual(book.transactions.map((row: any) => [row.type, row.kind, row.amountCents]).sort(), [
    ['payment', 'private_lessons', 5145], ['payment', 'retail', 2110], ['payment', 'retail', 4220], ['payment', 'tuition', 10290], ['refund', 'retail', -2110],
  ]);

  const sales = await read('/v1/pro-shop/sales?' + day);
  assert.deepEqual(sales.sales.map((row: any) => [row.method, row.totalCents, row.refundedCents]).sort(), [['card', 4220, 2110], ['cash', 2110, 0]]);
  const shop = book.transactions.filter((row: any) => row.kind === 'retail');
  const sum = (rows: any[], field: string) => rows.reduce((total, row) => total + row[field], 0);
  assert.equal(sales.totalCents, sum(shop.filter((row: any) => row.type === 'payment'), 'amountCents'));
  assert.equal(sum(sales.sales, 'refundedCents'), -sum(shop.filter((row: any) => row.type === 'refund'), 'amountCents'));

  const till = byMethod((await read('/v1/pro-shop/sales/till?day=' + TODAY)).types);
  assert.deepEqual([till.card.netCents, till.cash.netCents, till.cash.sales], [2110, 2110, 1], 'a same-price exchange moves no money');
});

test('every revenue number is the same, before tax and card fees', async () => {
  const billing = await read(`/v1/financials/summary?scope=all&period=month&asOf=${TODAY}`);
  const { collected, salesTax, cardFees } = billing.tiles;
  assert.deepEqual([collected.cents, collected.todayCents, salesTax.cents, cardFees.cents, billing.months.at(-1).collectedCents], [REVENUE, REVENUE, TAX, FEES, REVENUE]);
  const today = await read(`/v1/desk/today?asOf=${TODAY}`);
  assert.deepEqual([today.revenueCents, today.months.at(-1).revenueCents], [REVENUE, REVENUE]);
  // The Total collected line is what Transactions says the families paid.
  const book = (await read('/v1/billing/transactions?' + day)).totals;
  assert.deepEqual(today.collected, { taxCents: TAX, feeCents: FEES, totalCents: book.netCents, refundedCents: book.returnedCents });
  assert.equal((await read('/v1/desk/vitals', { CRM_VITALS_ENABLED: '1' })).revenueCents, REVENUE);
  const { totalCents, byCategory, collected: hqCollected } = (await read(`/v1/hq/summary?asOf=${TODAY}`)).revenue.lvlup;
  assert.deepEqual([totalCents, byCategory.tuition, byCategory.merchandise, byCategory.private_lessons], [REVENUE, 10000, 4000, 5000]);
  assert.deepEqual(hqCollected, today.collected);
  const tax = (await read('/v1/accounting/sales-tax-report?' + day)).totals;
  assert.deepEqual([tax.grossSalesCents, tax.taxableSalesCents, tax.taxCollectedCents, tax.paymentCount], [REVENUE, 4000, TAX, 4]);
});

test('the files for the accountant add up to the same money', async () => {
  const total = (csv: string, column: string) => {
    const [head, ...rows] = csv.trim().split('\n').map(line => line.split(','));
    return Math.round(rows.reduce((sum, row) => sum + Number(row[head.indexOf(column)]) * 100, 0));
  };
  const book = await file('/v1/accounting/export?format=csv&' + day);
  assert.deepEqual([total(book, 'Price'), total(book, 'Sales tax'), total(book, 'Card fee'), total(book, 'Total')], [REVENUE, TAX, FEES, REVENUE + TAX + FEES]);
  assert.equal(total(await file('/v1/billing/transactions?format=csv&' + day), 'Total'), REVENUE + TAX + FEES);
  assert.equal(total(await file('/v1/reports/income.csv'), 'amount'), REVENUE);
});

test('the profile and the family see the same payments as Transactions', async () => {
  const book = (await read('/v1/billing/transactions?' + day)).transactions.map((row: any) => [row.type, Math.abs(row.amountCents), row.invoiceNumber]).sort();
  const profile = (await read('/v1/desk/members/' + MEMBER)).payments;
  assert.deepEqual(profile.map((row: any) => [row.type, Math.abs(row.amountCents), row.invoiceNumber]).sort(), book);
  const mine = await read('/v1/me/billing', {}, parent);
  assert.deepEqual(mine.items.map((row: any) => [row.kind === 'charge' ? 'payment' : row.kind, row.amountCents, row.invoiceNumber || '']).sort(), book);
  assert.equal(mine.balance.outstandingCents, 0);
});

test('the declined tuition is one family, for one amount, on every page that counts it', async () => {
  const failed = await read('/v1/billing/failed-payments');
  assert.deepEqual([failed.families, failed.payments.map((row: any) => [row.memberName, row.amountCents])], [1, [['Sky Shy', 9261]]]);
  assert.deepEqual((await read('/v1/billing/card-rescue')).cases.map((row: any) => [row.memberName, row.amountCents, row.status]), [['Sky Shy', 9261, 'open']]);
  assert.deepEqual((await read('/v1/admin/billing/attention')).items.map((row: any) => [row.memberNames, row.totalCents]), [['Sky Shy', 9261]]);
  assert.equal((await read('/v1/desk/today')).failedPayments, 1);
  // GymDesk's own failed payment from yesterday is shown beside it, not in it.
  const billing = await read('/v1/financials/summary?scope=waunakee&period=month');
  assert.deepEqual([billing.tiles.pastDue.cents, billing.schools[0].pastDueCents], [9261, 9261]);
  assert.deepEqual(billing.tiles.pastDue.gymdesk, { cents: 4200, count: 1 });
  const family = 'Bearer ' + signToken({ role: 'guardian', email: 'sky@example.test', locationIds: [], familyIds: [SHY_FAMILY], memberId: null, platformRole: 'family' } as any, 'local-secret');
  const theirs = await read('/v1/me/billing', {}, family);
  assert.deepEqual([theirs.balance.pastDueCents, theirs.balance.pastDueCount, theirs.items.map((row: any) => row.status)], [9261, 1, ['failed']]);
});
