/**
 * Billing sales tax report. Reads paid imported payments. Recorded tax_cents
 * is collected tax. A payment with no recorded tax contributes $0.00 collected.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { paymentTaxCategory, salesTaxReport } from '../src/accounting-export.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const root = dirname(fileURLToPath(import.meta.url));

function admin(): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}

function reportPool(payments: Array<Record<string, unknown>>, ledger: Array<Record<string, unknown>> = []): SqlPool {
  const query = async (sql: string) => {
    const q = sql.toLowerCase();
    if (q.includes('from imported_shop_orders') || q.includes('from imported_pro_shop_sales')) return { rows: [], rowCount: 0 };
    if (q.includes('from imported_payments')) return { rows: payments, rowCount: payments.length };
    if (q.includes('from manual_payments')) return { rows: ledger, rowCount: ledger.length };
    if (q.includes('from sales_tax_settings') || q.includes('from tax_rates')) return { rows: [], rowCount: 0 };
    throw new Error('unexpected sql: ' + sql);
  };
  return { query, connect: async () => ({ query, release: () => {} }) } as unknown as SqlPool;
}

test('Billing page and Sales tax nav include the filing report', () => {
  const staff = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  const growth = readFileSync(join(root, '../ui/growth-desk.js'), 'utf8');
  assert.match(staff, /\['tax', 'Sales tax'\]/);
  assert.match(staff, /taxReportHtml/);
  assert.match(growth, /<h2>Sales tax report<\/h2>/);
  assert.match(growth, /This month/);
  assert.match(growth, /Last month/);
  assert.match(growth, /This quarter/);
  assert.match(growth, /Last quarter/);
  assert.match(growth, /This year/);
  assert.match(growth, /Custom range/);
  assert.match(growth, /Export CSV/);
  assert.match(growth, /Total Sales/);
  assert.match(growth, /Taxable Sales/);
  assert.match(growth, /Exempt \/ Non-taxable Sales/);
  assert.match(growth, /Sales Tax Collected/);
  assert.match(growth, /\/v1\/accounting\/sales-tax-report/);
});

test('paymentTaxCategory maps recorded payment kinds without inventing a category', () => {
  assert.equal(paymentTaxCategory('membership'), 'tuition');
  assert.equal(paymentTaxCategory('Retail'), 'proshop');
  assert.equal(paymentTaxCategory('birthday party'), 'party');
  assert.equal(paymentTaxCategory('clinic'), 'event');
  assert.equal(paymentTaxCategory('mystery'), 'mystery');
});

test('salesTaxReport uses recorded tax and shows $0.00 when tax was not recorded', async () => {
  const pool = reportPool([
    { location_id: 'waunakee', kind: 'retail', amount_cents: 4500, tax_cents: 248 },
    { location_id: 'waunakee', kind: 'membership', amount_cents: 20900, tax_cents: 0 },
    { location_id: 'verona', kind: 'retail', amount_cents: 4500, tax_cents: null },
  ]);
  const res = await salesTaxReport(pool, { actor: admin(), from: '2026-12-01', to: '2026-12-24' });
  const body = res.body as {
    rows: Array<{ locationId: string; grossSalesCents: number; taxableSalesCents: number; exemptSalesCents: number; taxCollectedCents: number; taxSource: string }>;
    totals: { grossSalesCents: number; taxCollectedCents: number; unrecordedTaxCount: number };
    note: string;
  };
  const waunakee = body.rows.find(row => row.locationId === 'waunakee')!;
  const verona = body.rows.find(row => row.locationId === 'verona')!;
  assert.equal(waunakee.grossSalesCents, 25400);
  assert.equal(waunakee.taxableSalesCents, 4500);
  assert.equal(waunakee.exemptSalesCents, 20900);
  assert.equal(waunakee.taxCollectedCents, 248);
  assert.equal(waunakee.taxSource, 'recorded');
  assert.equal(verona.grossSalesCents, 4500);
  assert.equal(verona.taxableSalesCents, 4500);
  assert.equal(verona.taxCollectedCents, 0);
  assert.equal(verona.taxSource, 'none');
  assert.equal(body.totals.grossSalesCents, 29900);
  assert.equal(body.totals.taxCollectedCents, 248);
  assert.equal(body.totals.unrecordedTaxCount, 1);
  assert.match(body.note, /Nothing is estimated/);
});

test('salesTaxReport refuses a non-finance staffer and a reversed window', async () => {
  const pool = reportPool([]);
  await assert.rejects(
    () => salesTaxReport(pool, {
      actor: { role: 'staff', email: 'desk@lvlupma.com', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 },
      from: '2026-12-01',
      to: '2026-12-24',
    }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  await assert.rejects(
    () => salesTaxReport(pool, { actor: admin(), from: '2026-12-24', to: '2026-12-01' }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_range',
  );
});
