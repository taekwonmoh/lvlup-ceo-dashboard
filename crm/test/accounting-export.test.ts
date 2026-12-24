/**
 * Accounting export hub + sales-tax liability report (accounting-export).
 *
 * DB-free. The export path runs on an injected catalog + sample ledger (no DB
 * touched); the tax-liability path runs on an in-memory query mock. Proves:
 * date-range + brand/location filtering, CSV columns, a BALANCED journal
 * (debits === credits), tax collected summed by jurisdiction with a taxable/exempt
 * split, finance/admin-only (non-finance 403, 401 unauth), and read-only/offline
 * (no write SQL, nothing charged, no live QBO).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { defaultCatalog, parseCsv, type QboLedgerLine } from '../src/qbo-export.ts';
import {
  ACCOUNTING_OFF,
  brandSchools,
  exportAccounting,
  handleAccounting,
  isAccountingPath,
  resolveScope,
  salesTaxLiability,
} from '../src/accounting-export.ts';

// --- Actors -----------------------------------------------------------------

function admin(): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function financeStaff(locs: string[] = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV']): Actor {
  return { role: 'staff', email: 'fin@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function plainStaff(locs: string[] = ['waunakee']): Actor {
  return { role: 'staff', email: 'desk@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
function member(): Actor {
  return { role: 'member', email: 'kid@example.com', locationIds: [], familyIds: ['f1'], memberId: 'm1', canFinance: false, exp: 9999999999 };
}

// --- Sample ledger (two brands, inside + outside the window) ----------------

function line(id: string, on: string, locationId: string, categoryId: string, grossCents: number, extra: Partial<QboLedgerLine> = {}): QboLedgerLine {
  return {
    id, on, locationId, categoryId,
    count: extra.count ?? 1,
    grossCents,
    refundCents: extra.refundCents ?? 0,
    creditCents: extra.creditCents ?? 0,
    method: extra.method ?? 'card',
    memo: extra.memo ?? id,
  };
}

const LINES: QboLedgerLine[] = [
  line('wk-tuition', '2026-11-03', 'waunakee', 'tuition', 22400),
  line('wk-retail', '2026-11-12', 'waunakee', 'retail', 4500, { method: 'cash' }),
  line('em-tuition', '2026-11-04', 'eastmad', 'tuition', 29900),
  line('gnw-class', '2026-11-05', 'goninjaW', 'gn_classes', 8900),
  line('gnv-party', '2026-11-06', 'goninjaV', 'gn_parties', 18900),
  line('wk-oct', '2026-10-06', 'waunakee', 'tuition', 22400), // before window
  line('em-dec', '2026-12-02', 'eastmad', 'tuition', 1000),   // after window
];

const CATALOG = defaultCatalog();
const WINDOW = { from: '2026-11-01', to: '2026-11-30' };

/** A pool that fails loudly if any SQL is issued — the export path must not touch the DB. */
function noDbPool(): SqlPool {
  return { query: async () => { throw new Error('export must not query the database'); }, connect: async () => { throw new Error('no tx'); } } as unknown as SqlPool;
}

function base(actor: Actor, extra: Record<string, unknown> = {}) {
  return { actor, from: WINDOW.from, to: WINDOW.to, catalog: CATALOG, lines: LINES, ...extra };
}

// --- exportAccounting: filtering + CSV --------------------------------------

test('export CSV filters by date range and emits the transaction columns', async () => {
  const res = await exportAccounting(noDbPool(), base(admin(), { format: 'csv' }));
  assert.equal(res.status, 200);
  assert.equal(res.contentType, 'text/csv; charset=utf-8');
  const rows = parseCsv(res.text!);
  assert.deepEqual(rows[0], ['Date', 'Brand', 'School', 'Financial Category', 'QuickBooks Account', 'Payment Count', 'Gross', 'Refunds', 'Fees', 'Family Credits', 'Net', 'Memo']);
  const dataDates = rows.slice(1).map(r => r[0]);
  // Only November lines; the Oct and Dec lines are out of the window.
  assert.ok(dataDates.every(d => d >= '2026-11-01' && d <= '2026-11-30'));
  assert.equal(rows.slice(1).length, 5);
});

test('export honors brand = lvlup (drops Go Ninja)', async () => {
  const res = await exportAccounting(noDbPool(), base(admin(), { format: 'csv', brand: 'lvlup' }));
  const rows = parseCsv(res.text!).slice(1);
  assert.ok(rows.length > 0);
  assert.ok(rows.every(r => r[1] === 'LVLUP'));
});

test('export honors brand = goninja (drops LVLUP)', async () => {
  const res = await exportAccounting(noDbPool(), base(admin(), { format: 'csv', brand: 'goninja' }));
  const rows = parseCsv(res.text!).slice(1);
  assert.equal(rows.length, 2);
  assert.ok(rows.every(r => r[1] === 'Go Ninja'));
});

test('export honors a single location', async () => {
  const res = await exportAccounting(noDbPool(), base(admin(), { format: 'csv', locationId: 'waunakee' }));
  const rows = parseCsv(res.text!).slice(1);
  assert.equal(rows.length, 2); // wk-tuition + wk-retail
  assert.ok(rows.every(r => r[2] === 'LVLUP Waunakee'));
});

test('export rejects a brand/location mismatch', async () => {
  await assert.rejects(
    exportAccounting(noDbPool(), base(admin(), { format: 'csv', brand: 'goninja', locationId: 'waunakee' })),
    (e: unknown) => e instanceof CrmError && e.status === 400 && e.code === 'brand_location_mismatch',
  );
});

// --- exportAccounting: balanced journal -------------------------------------

test('export qbo_journal is a BALANCED double-entry journal (debits === credits)', async () => {
  const res = await exportAccounting(noDbPool(), base(admin(), { format: 'qbo_journal' }));
  assert.equal(res.status, 200);
  const body = res.body as { balanced: boolean; debitCents: number; creditCents: number; synced: boolean };
  assert.equal(body.balanced, true);
  assert.ok(body.debitCents > 0);
  assert.equal(body.debitCents, body.creditCents);
  assert.equal(body.synced, false);

  // The CSV itself balances: sum(Debits) === sum(Credits).
  const rows = parseCsv(res.text!);
  assert.deepEqual(rows[0], ['Journal No', 'Journal Date', 'Account Name', 'Debits', 'Credits', 'Description', 'Class', 'Location']);
  const cents = (s: string) => (s ? Math.round(parseFloat(s) * 100) : 0);
  let debit = 0, credit = 0;
  for (const r of rows.slice(1)) { debit += cents(r[3]); credit += cents(r[4]); }
  assert.ok(debit > 0);
  assert.equal(debit, credit);
});

test('export preview returns revenue categories, reconciled totals, and a balanced journal', async () => {
  const res = await exportAccounting(noDbPool(), base(admin()));
  const body = res.body as {
    categories: Array<{ id: string; grossCents: number }>;
    totals: { grossCents: number; netCents: number; formulaOk: boolean };
    journal: { balanced: boolean; debitCents: number; creditCents: number };
    transactionCount: number;
    charged: boolean;
  };
  // Gross across the 5 in-window lines.
  const grossSum = body.categories.reduce((s, c) => s + c.grossCents, 0);
  assert.equal(grossSum, 22400 + 4500 + 29900 + 8900 + 18900);
  assert.equal(body.totals.grossCents, grossSum);
  assert.equal(body.totals.formulaOk, true);
  assert.equal(body.journal.balanced, true);
  assert.equal(body.journal.debitCents, body.journal.creditCents);
  assert.equal(body.transactionCount, 5);
  assert.equal(body.charged, false);
});

test('admin all-brands scope aggregates LVLUP and Go Ninja', async () => {
  const res = await exportAccounting(noDbPool(), base(admin()));
  const body = res.body as { scope: { brand: string; schools: string[] } };
  assert.equal(body.scope.brand, 'all');
  assert.equal(body.scope.schools.length, 6);
});

// --- scope + auth ------------------------------------------------------------

test('finance scope: non-finance staff is refused (403)', async () => {
  await assert.rejects(
    exportAccounting(noDbPool(), base(plainStaff(), { format: 'csv' })),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('finance scope: a member is refused (403)', async () => {
  await assert.rejects(
    exportAccounting(noDbPool(), base(member(), { format: 'csv' })),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('a finance staffer who cannot see a school gets 404 for it', async () => {
  await assert.rejects(
    exportAccounting(noDbPool(), base(financeStaff(['waunakee']), { format: 'csv', locationId: 'verona' })),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('a brand scope narrows to the schools a staffer can see', () => {
  const scope = resolveScope(financeStaff(['waunakee']), { brand: 'lvlup' });
  assert.deepEqual(scope.locations, ['waunakee']);
});

test('brandSchools splits the two brands', () => {
  assert.deepEqual(brandSchools('lvlup'), ['waunakee', 'eastmad', 'verona', 'deforest']);
  assert.deepEqual(brandSchools('goninja'), ['goninjaW', 'goninjaV']);
});

// --- bad input ---------------------------------------------------------------

test('export rejects a bad date and a reversed range', async () => {
  await assert.rejects(
    exportAccounting(noDbPool(), { actor: admin(), from: 'nope', to: WINDOW.to, catalog: CATALOG, lines: LINES, format: 'csv' }),
    (e: unknown) => e instanceof CrmError && e.status === 400,
  );
  await assert.rejects(
    exportAccounting(noDbPool(), { actor: admin(), from: '2026-11-30', to: '2026-11-01', catalog: CATALOG, lines: LINES, format: 'csv' }),
    (e: unknown) => e instanceof CrmError && e.status === 400 && e.code === 'bad_range',
  );
});

test('export rejects an unknown brand and an unknown format', async () => {
  await assert.rejects(
    exportAccounting(noDbPool(), base(admin(), { format: 'csv', brand: 'karate' })),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_brand',
  );
  await assert.rejects(
    exportAccounting(noDbPool(), base(admin(), { format: 'pdf' })),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_format',
  );
});

// --- salesTaxLiability -------------------------------------------------------

type Call = { sql: string; params: unknown[] };

function taxPool(rows: Array<Record<string, unknown>>, calls: Call[]): SqlPool {
  return {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params: params || [] });
      return { rows, rowCount: rows.length };
    },
    connect: async () => { throw new Error('tax liability must not open a transaction'); },
  } as unknown as SqlPool;
}

const TAX_ROWS = [
  { location_id: 'waunakee', jurisdiction: 'Dane County, WI', receipt_count: 3, taxable_base_cents: 10000, exempt_base_cents: 40000, sales_base_cents: 50000, tax_collected_cents: 550 },
  { location_id: 'eastmad', jurisdiction: 'Dane County, WI', receipt_count: 2, taxable_base_cents: 20000, exempt_base_cents: 10000, sales_base_cents: 30000, tax_collected_cents: 1100 },
];

test('tax liability sums collected tax by jurisdiction with a taxable/exempt split', async () => {
  const calls: Call[] = [];
  const res = await salesTaxLiability(taxPool(TAX_ROWS, calls), { actor: admin(), from: WINDOW.from, to: WINDOW.to });
  const body = res.body as {
    rows: Array<{ locationId: string; jurisdiction: string | null; taxCollectedCents: number; taxableBaseCents: number; exemptBaseCents: number; salesBaseCents: number }>;
    totals: { taxCollectedCents: number; taxableBaseCents: number; exemptBaseCents: number; salesBaseCents: number; receiptCount: number };
    csv: string;
  };
  assert.equal(body.rows.length, 2);
  // Each row reconciles: taxable + exempt === total sales.
  for (const r of body.rows) assert.equal(r.taxableBaseCents + r.exemptBaseCents, r.salesBaseCents);
  assert.equal(body.totals.taxCollectedCents, 550 + 1100);
  assert.equal(body.totals.taxableBaseCents, 30000);
  assert.equal(body.totals.exemptBaseCents, 50000);
  assert.equal(body.totals.salesBaseCents, 80000);
  assert.equal(body.totals.receiptCount, 5);
  // CSV header + TOTAL line.
  const csv = parseCsv(body.csv);
  assert.deepEqual(csv[0], ['Location', 'Jurisdiction', 'Receipts', 'Taxable Sales', 'Exempt Sales', 'Total Sales', 'Tax Collected']);
  assert.equal(csv[csv.length - 1][0], 'TOTAL');
});

test('tax liability is read-only: one SELECT, scoped to the actor schools, no write', async () => {
  const calls: Call[] = [];
  await salesTaxLiability(taxPool(TAX_ROWS, calls), { actor: admin(), from: WINDOW.from, to: WINDOW.to });
  assert.equal(calls.length, 1);
  const sql = calls[0].sql.trim().toLowerCase();
  assert.ok(sql.startsWith('select'));
  assert.ok(!/\b(insert|update|delete|drop|create|alter)\b/.test(sql));
  // $3 is the visible-schools array; admin sees all six.
  assert.deepEqual(calls[0].params[2], ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV']);
});

test('tax liability CSV format returns a download', async () => {
  const calls: Call[] = [];
  const res = await salesTaxLiability(taxPool(TAX_ROWS, calls), { actor: admin(), from: WINDOW.from, to: WINDOW.to, format: 'csv' });
  assert.equal(res.contentType, 'text/csv; charset=utf-8');
  assert.ok((res.body as { filename: string }).filename.startsWith('sales-tax-liability-'));
  assert.ok(res.text!.includes('Tax Collected'));
});

test('tax liability survives a missing receipts table (empty report)', async () => {
  const calls: Call[] = [];
  const pool = {
    query: async () => { const e = new Error('relation "receipts" does not exist') as Error & { code: string }; e.code = '42P01'; throw e; },
    connect: async () => { throw new Error('no tx'); },
  } as unknown as SqlPool;
  const res = await salesTaxLiability(pool, { actor: admin(), from: WINDOW.from, to: WINDOW.to });
  const body = res.body as { rows: unknown[]; totals: { taxCollectedCents: number } };
  assert.equal(body.rows.length, 0);
  assert.equal(body.totals.taxCollectedCents, 0);
  calls.length; // unused
});

test('tax liability location scope refuses a school the staffer cannot see (404)', async () => {
  await assert.rejects(
    salesTaxLiability(taxPool(TAX_ROWS, []), { actor: financeStaff(['waunakee']), from: WINDOW.from, to: WINDOW.to, locationId: 'verona' }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('tax liability is finance-only (plain staff 403)', async () => {
  await assert.rejects(
    salesTaxLiability(taxPool(TAX_ROWS, []), { actor: plainStaff(), from: WINDOW.from, to: WINDOW.to }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

// --- dispatcher --------------------------------------------------------------

test('isAccountingPath matches only the two GET routes', () => {
  assert.equal(isAccountingPath('GET', ['v1', 'accounting', 'export']), true);
  assert.equal(isAccountingPath('GET', ['v1', 'accounting', 'tax-liability']), true);
  assert.equal(isAccountingPath('GET', ['v1', 'accounting', 'sales-tax-report']), true);
  assert.equal(isAccountingPath('POST', ['v1', 'accounting', 'export']), false);
  assert.equal(isAccountingPath('GET', ['v1', 'accounting']), false);
  assert.equal(isAccountingPath('GET', ['v1', 'accounting', 'other']), false);
});

test('handleAccounting rejects an unauthenticated caller (401)', async () => {
  await assert.rejects(
    handleAccounting({
      method: 'GET',
      parts: ['v1', 'accounting', 'export'],
      search: new URLSearchParams('from=2026-11-01&to=2026-11-30&format=csv'),
      actor: null,
      pool: noDbPool(),
    }),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
});

test('handleAccounting export runs end to end for an admin', async () => {
  const res = await handleAccounting({
    method: 'GET',
    parts: ['v1', 'accounting', 'export'],
    search: new URLSearchParams('from=2026-11-01&to=2026-11-30&format=qbo_journal'),
    actor: admin(),
    // No catalog/lines injected → it reads the catalog; an unconfigured pool falls back
    // to the default catalog, then builds from the real sample ledger.
    pool: { query: async () => { const e = new Error('unconfigured') as Error & { code: string }; e.code = 'database_unconfigured'; throw e; }, connect: async () => { throw new Error('no'); } } as unknown as SqlPool,
  });
  const body = res.body as { balanced: boolean; debitCents: number; creditCents: number };
  assert.equal(body.balanced, true);
  assert.equal(body.debitCents, body.creditCents);
});

test('the OFF posture marks the export read-only, offline, and not charged', () => {
  assert.equal(ACCOUNTING_OFF.charged, false);
  assert.equal(ACCOUNTING_OFF.synced, false);
  assert.equal(ACCOUNTING_OFF.qboSyncEnabled, false);
  assert.equal(ACCOUNTING_OFF.readOnly, true);
  assert.equal(ACCOUNTING_OFF.qboOffline, true);
});
