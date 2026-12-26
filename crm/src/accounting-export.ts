/**
 * Accounting export hub + sales-tax liability report (accounting-export).
 *
 * ONE place for Richelle's accountant to pull the books for a DATE RANGE and a
 * brand/location:
 *
 *   * exportAccounting(pool, {actor, from, to, brand?, locationId?, format}) —
 *     the consolidated export. `format: 'csv'` builds a transaction-level revenue
 *     CSV (every sample payment in the window, carrying its revenue category and
 *     QuickBooks account). `format: 'qbo_journal'` builds ONE balanced,
 *     double-entry QuickBooks journal across the three LLCs (debits === credits).
 *     No format (or 'preview') returns the structured report the UI renders.
 *
 *   * salesTaxLiability(pool, {actor, from, to, locationId?}) — the sales tax
 *     COLLECTED by location and jurisdiction over the window, read from the tax
 *     engine's receipts (receipts + receipt_line_items, migration 044), split into
 *     taxable vs exempt sales. This is the figure an accountant files.
 *
 * REUSE, not reimplementation. The revenue and the balanced journal come straight
 * from the QBO export engine (src/qbo-export.ts — buildQuickbooksExport, the
 * sample ledger, the CSV/journal builders). The CSV helper is src/financials.ts
 * toCsv. The tax figures come from the ops-tax receipts tables via a read-only
 * aggregate; the labels come from src/tax.ts. Nothing here is new accounting math.
 *
 * READ-ONLY and OFFLINE. No table is created. Nothing is written, nothing is
 * charged, and QuickBooks stays offline — the journal is a DOWNLOAD, never a sync
 * (there is no submitter imported here). Finance/admin only (assertFinance), and
 * every school is scoped by canSeeLocation. No new feature flag: a read-only report
 * needs none.
 */
import { assertFinance, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { CrmError } from './errors.ts';
import { toCsv as finToCsv } from './financials.ts';
import {
  assertIsoDate,
  buildQuickbooksExport,
  defaultCatalog,
  formatDollars,
  parseCsv,
  processingFeeCents,
  QBO_JOURNAL_HEADER,
  toCsv as qboToCsv,
  type CategoryTotal,
  type MoneyTotals,
  type QboCatalog,
  type QboLedgerLine,
} from './qbo-export.ts';
import { readCatalog, type MapPool } from './qbo-export-routes.ts';
import { orderItemsSql, orderListedSql, shopRowCountsSql } from './gymdesk-orders.ts';
import { importedCentsSql, importedInLedgerSql, importedPaidSql, importedPriceSql, importedTotalSql, movedMoneySql } from './payments-ledger.ts';
import { paymentsCsv } from './payments-export.ts';
import type { SqlPool } from './query.ts';
import {
  brandForLocation,
  categoryTaxable,
  locationLabel,
  DEFAULT_SHOP_TAX_MILLI,
  resolveLocationTax,
  type TaxCategoryToggles,
} from './tax.ts';

export type AccountingBrand = 'lvlup' | 'goninja';
export type AccountingFormat = 'csv' | 'qbo_journal' | 'preview';

/** The response posture shared by every accounting export: read-only, offline, nothing charged. */
export const ACCOUNTING_OFF = {
  live: false as const,
  charged: false as const,
  submitted: false as const,
  synced: false as const,
  qboSyncEnabled: false as const,
  readOnly: true as const,
  qboOffline: true as const,
};

export type DispatchResult = { status: number; body: unknown; text?: string; contentType?: string };

/** Canonical schools by brand. LVLUP = the four dojang; Go Ninja = the two gyms. */
const LVLUP_SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest'];
const GONINJA_SCHOOLS = ['goninjaW', 'goninjaV'];

export function brandSchools(brand: AccountingBrand): string[] {
  return brand === 'goninja' ? [...GONINJA_SCHOOLS] : [...LVLUP_SCHOOLS];
}

function brandOf(locationId: string): AccountingBrand {
  return GONINJA_SCHOOLS.includes(locationId) ? 'goninja' : 'lvlup';
}

type Scope = {
  brand: AccountingBrand | 'all';
  locationId: string | null;
  /** The schools actually in scope, already filtered to what the actor may see. */
  locations: string[];
  label: string;
};

function normalizeBrand(raw: unknown): AccountingBrand | null {
  if (raw == null || raw === '' || raw === 'all') return null;
  const b = String(raw).trim().toLowerCase();
  if (b === 'lvlup' || b === 'goninja') return b;
  throw new CrmError(400, 'bad_brand', 'Brand must be lvlup, goninja, or all.');
}

/**
 * Work out which schools a request may read. A single location is validated and
 * scope-checked (404 if the actor cannot see it). A brand (or all) is the set of
 * that brand's schools the actor can see — the same "filter to canSeeLocation"
 * pattern the finance routes already use. Throws 403 if none are visible.
 */
export function resolveScope(actor: Actor, input: { brand?: unknown; locationId?: unknown }): Scope {
  const brand = normalizeBrand(input.brand);
  const rawLoc = input.locationId == null ? '' : String(input.locationId).trim();

  if (rawLoc && rawLoc !== 'all') {
    if (!isLocationId(rawLoc)) throw new CrmError(400, 'bad_location', 'Unknown school.');
    if (brand && brandOf(rawLoc) !== brand) {
      throw new CrmError(400, 'brand_location_mismatch', 'That school is not in the chosen brand.');
    }
    if (!canSeeLocation(actor, rawLoc)) throw new CrmError(404, 'not_found', 'Not found.');
    return { brand: brand ?? brandOf(rawLoc), locationId: rawLoc, locations: [rawLoc], label: locationLabel(rawLoc) };
  }

  const base = brand ? brandSchools(brand) : [...LOCATION_IDS];
  const locations = base.filter(id => canSeeLocation(actor, id));
  if (!locations.length) throw new CrmError(403, 'forbidden', 'That scope is outside your schools.');
  return {
    brand: brand ?? 'all',
    locationId: null,
    locations,
    label: brand === 'lvlup' ? 'LVLUP (all schools)' : brand === 'goninja' ? 'Go Ninja (all gyms)' : 'All brands',
  };
}

/** Validate the date window. YYYY-MM-DD, from on or before to. */
function assertWindow(from: string, to: string) {
  assertIsoDate(from);
  assertIsoDate(to);
  if (from > to) throw new CrmError(400, 'bad_range', 'The start date has to be on or before the end date.');
}

export type AccountingExportInput = {
  actor: Actor;
  from: string;
  to: string;
  brand?: unknown;
  locationId?: unknown;
  format?: string;
  /** Injectable for tests / a future gated-on build. Defaults to the QBO sample ledger. */
  lines?: QboLedgerLine[];
  /** Injectable catalog; otherwise read read-only from the stored QBO mappings. */
  catalog?: QboCatalog;
};

const TXN_CSV_HEADER = [
  'Date',
  'Brand',
  'School',
  'Financial Category',
  'QuickBooks Account',
  'Payment Count',
  'Gross',
  'Refunds',
  'Fees',
  'Family Credits',
  'Net',
  'Memo',
];

function normalizeFormat(raw: string | undefined): AccountingFormat {
  const f = (raw || 'preview').toLowerCase();
  if (f === 'csv' || f === 'qbo_journal' || f === 'preview') return f;
  throw new CrmError(400, 'bad_format', 'Format must be csv, qbo_journal, or preview.');
}

/** Build the consolidated transaction-level revenue CSV from the scoped lines. */
function transactionsCsv(lines: QboLedgerLine[], catalog: QboCatalog): string {
  const byCategory = new Map(catalog.categories.map(row => [row.id, row]));
  const ordered = [...lines].sort((a, b) => (a.on !== b.on ? (a.on < b.on ? -1 : 1) : a.locationId.localeCompare(b.locationId)));
  const rows: Array<Array<string | number>> = ordered.map(line => {
    const cat = byCategory.get(line.categoryId);
    const captured = line.grossCents - line.creditCents;
    const feeCents = processingFeeCents(captured, line.method);
    const netCents = line.grossCents - line.refundCents - feeCents;
    return [
      line.on,
      brandOf(line.locationId) === 'goninja' ? 'Go Ninja' : 'LVLUP',
      locationLabel(line.locationId),
      cat ? cat.name : line.categoryId,
      cat ? cat.accountName : '',
      line.count,
      formatDollars(line.grossCents),
      formatDollars(line.refundCents),
      formatDollars(feeCents),
      formatDollars(line.creditCents),
      formatDollars(netCents),
      line.memo,
    ];
  });
  return finToCsv(TXN_CSV_HEADER, rows);
}

/**
 * Combine the per-LLC journals the QBO engine produced into ONE balanced journal.
 * Each entity journal already carries its own JE numbers (JE-<company>-<date>), so
 * concatenating the data rows keeps them distinct. The debits and credits sum to
 * the engine's balanced totals, so the combined file balances too.
 */
function combinedJournalCsv(entities: Array<{ journalCsv: string }>): string {
  const rows: string[][] = [[...QBO_JOURNAL_HEADER]];
  for (const entity of entities) {
    const parsed = parseCsv(entity.journalCsv);
    // Drop each entity's header row; keep its data rows.
    for (const row of parsed.slice(1)) rows.push(row);
  }
  return qboToCsv(rows);
}

function fileStamp(from: string, to: string): string {
  if (from.slice(0, 7) === to.slice(0, 7) && from.endsWith('-01')) return from.slice(0, 7);
  return from + '_' + to;
}

function scopeTag(scope: Scope): string {
  if (scope.locationId) return scope.locationId;
  return scope.brand;
}

/**
 * The accounting export hub. Finance/admin only, read-only, offline. Honors the
 * date range + brand/location and the revenue categories. Returns a DispatchResult:
 * a downloadable CSV/journal (text/csv) or the preview report (JSON).
 */
export async function exportAccounting(pool: SqlPool, input: AccountingExportInput): Promise<DispatchResult> {
  assertFinance(input.actor);
  assertWindow(input.from, input.to);
  const scope = resolveScope(input.actor, { brand: input.brand, locationId: input.locationId });
  const format = normalizeFormat(input.format);

  const catalog = input.catalog ?? (await readCatalog(pool as unknown as MapPool));
  const source = input.lines ?? [];
  const inScope = new Set(scope.locations);
  const scoped = source.filter(line => inScope.has(line.locationId) && line.on >= input.from && line.on <= input.to);

  // The balanced double-entry journal + category revenue totals come from the QBO engine.
  const report = buildQuickbooksExport({ period: 'custom', from: input.from, through: input.to, catalog, lines: scoped });
  const window = { from: input.from, to: input.to };
  const tag = scopeTag(scope);
  const stamp = fileStamp(input.from, input.to);

  if (format === 'csv') {
    return {
      status: 200,
      body: { ...ACCOUNTING_OFF, format: 'csv', filename: `accounting-${tag}-${stamp}.csv` },
      text: transactionsCsv(scoped, catalog),
      contentType: 'text/csv; charset=utf-8',
    };
  }

  if (format === 'qbo_journal') {
    return {
      status: 200,
      body: {
        ...ACCOUNTING_OFF,
        format: 'qbo_journal',
        filename: `qbo-journal-${tag}-${stamp}.csv`,
        balanced: report.summary.balanced,
        debitCents: report.summary.debitCents,
        creditCents: report.summary.journalCreditCents,
      },
      text: combinedJournalCsv(report.entities),
      contentType: 'text/csv; charset=utf-8',
    };
  }

  // preview — the structured report the hub renders.
  const categories: CategoryTotal[] = report.summary.categories.filter(c => c.count || c.grossCents || c.refundCents);
  const totals: MoneyTotals = {
    count: report.summary.count,
    grossCents: report.summary.grossCents,
    refundCents: report.summary.refundCents,
    feeCents: report.summary.feeCents,
    creditCents: report.summary.creditCents,
    netCents: report.summary.netCents,
    depositCents: report.summary.depositCents,
    formulaOk: report.summary.formulaOk,
  };
  return {
    status: 200,
    body: {
      ...ACCOUNTING_OFF,
      scope: { brand: scope.brand, locationId: scope.locationId, label: scope.label, schools: scope.locations },
      window,
      categories,
      totals,
      journal: {
        balanced: report.summary.balanced,
        debitCents: report.summary.debitCents,
        creditCents: report.summary.journalCreditCents,
      },
      transactionCount: scoped.length,
    },
  };
}

// ===========================================================================
// salesTaxLiability — tax COLLECTED by location + jurisdiction (read-only).
// ===========================================================================

export type SalesTaxLiabilityInput = {
  actor: Actor;
  from: string;
  to: string;
  locationId?: unknown;
  format?: string;
};

export type TaxLiabilityRow = {
  locationId: string;
  locationLabel: string;
  brand: string;
  jurisdiction: string | null;
  receiptCount: number;
  taxableBaseCents: number;
  exemptBaseCents: number;
  salesBaseCents: number;
  taxCollectedCents: number;
};

export type TaxLiabilityTotals = {
  receiptCount: number;
  taxableBaseCents: number;
  exemptBaseCents: number;
  salesBaseCents: number;
  taxCollectedCents: number;
};

const TAX_LIABILITY_CSV_HEADER = [
  'Location',
  'Jurisdiction',
  'Receipts',
  'Taxable Sales',
  'Exempt Sales',
  'Total Sales',
  'Tax Collected',
];

/**
 * Read the sales tax collected over the window, grouped by location + jurisdiction.
 * Tax collected and the taxable/exempt split both come from the receipt LINE ITEMS
 * (their per-line tax sums to the receipt tax; their subtotal splits taxable vs
 * exempt), which is exactly what the ops-tax engine wrote. Read-only: one SELECT,
 * no write. `$3` restricts to the actor's visible schools.
 */
const TAX_LIABILITY_SQL = `
  select r.location_id as location_id,
         coalesce(r.jurisdiction, '') as jurisdiction,
         count(distinct r.id)::int as receipt_count,
         coalesce(sum(li.line_subtotal_cents) filter (where li.taxable), 0)::bigint as taxable_base_cents,
         coalesce(sum(li.line_subtotal_cents) filter (where not li.taxable), 0)::bigint as exempt_base_cents,
         coalesce(sum(li.line_subtotal_cents), 0)::bigint as sales_base_cents,
         coalesce(sum(li.tax_cents), 0)::bigint as tax_collected_cents
  from receipts r
  join receipt_line_items li on li.receipt_id = r.id
  where r.occurred_on >= $1::date and r.occurred_on <= $2::date
    and r.location_id = any($3::text[])
  group by r.location_id, coalesce(r.jurisdiction, '')
  order by r.location_id, jurisdiction`;

function dbMissing(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: string }).code;
  return code === 'database_unconfigured' || code === '42P01' || code === '42703';
}

function liabilityCsv(rows: TaxLiabilityRow[], totals: TaxLiabilityTotals): string {
  const body: Array<Array<string | number>> = rows.map(row => [
    row.locationLabel,
    row.jurisdiction ?? '',
    row.receiptCount,
    formatDollars(row.taxableBaseCents),
    formatDollars(row.exemptBaseCents),
    formatDollars(row.salesBaseCents),
    formatDollars(row.taxCollectedCents),
  ]);
  body.push([
    'TOTAL',
    '',
    totals.receiptCount,
    formatDollars(totals.taxableBaseCents),
    formatDollars(totals.exemptBaseCents),
    formatDollars(totals.salesBaseCents),
    formatDollars(totals.taxCollectedCents),
  ]);
  return finToCsv(TAX_LIABILITY_CSV_HEADER, body);
}

/**
 * The sales-tax liability report an accountant uses at filing time. Finance/admin
 * only, location-scoped, read-only. Sums tax collected by location + jurisdiction
 * with a taxable/exempt breakdown, as a report + a downloadable CSV.
 */
export async function salesTaxLiability(pool: SqlPool, input: SalesTaxLiabilityInput): Promise<DispatchResult> {
  assertFinance(input.actor);
  assertWindow(input.from, input.to);
  const scope = resolveScope(input.actor, { locationId: input.locationId });
  const format = (input.format || 'report').toLowerCase();
  if (format !== 'report' && format !== 'csv') {
    throw new CrmError(400, 'bad_format', 'Format must be report or csv.');
  }

  let dbRows: Array<Record<string, unknown>> = [];
  try {
    const res = await pool.query(TAX_LIABILITY_SQL, [input.from, input.to, scope.locations]);
    dbRows = res.rows || [];
  } catch (err) {
    if (!dbMissing(err)) throw err;
    dbRows = [];
  }

  const rows: TaxLiabilityRow[] = dbRows.map(r => {
    const locationId = String(r.location_id);
    const jurisdiction = r.jurisdiction == null || String(r.jurisdiction) === '' ? null : String(r.jurisdiction);
    return {
      locationId,
      locationLabel: locationLabel(locationId),
      brand: brandForLocation(locationId),
      jurisdiction,
      receiptCount: Number(r.receipt_count) || 0,
      taxableBaseCents: Number(r.taxable_base_cents) || 0,
      exemptBaseCents: Number(r.exempt_base_cents) || 0,
      salesBaseCents: Number(r.sales_base_cents) || 0,
      taxCollectedCents: Number(r.tax_collected_cents) || 0,
    };
  });

  const totals: TaxLiabilityTotals = rows.reduce<TaxLiabilityTotals>((acc, row) => ({
    receiptCount: acc.receiptCount + row.receiptCount,
    taxableBaseCents: acc.taxableBaseCents + row.taxableBaseCents,
    exemptBaseCents: acc.exemptBaseCents + row.exemptBaseCents,
    salesBaseCents: acc.salesBaseCents + row.salesBaseCents,
    taxCollectedCents: acc.taxCollectedCents + row.taxCollectedCents,
  }), { receiptCount: 0, taxableBaseCents: 0, exemptBaseCents: 0, salesBaseCents: 0, taxCollectedCents: 0 });

  const csv = liabilityCsv(rows, totals);
  const stamp = fileStamp(input.from, input.to);
  const tag = scope.locationId || 'all';

  if (format === 'csv') {
    return {
      status: 200,
      body: { ...ACCOUNTING_OFF, format: 'csv', filename: `sales-tax-liability-${tag}-${stamp}.csv` },
      text: csv,
      contentType: 'text/csv; charset=utf-8',
    };
  }

  return {
    status: 200,
    body: {
      ...ACCOUNTING_OFF,
      scope: { locationId: scope.locationId, label: scope.label, schools: scope.locations },
      window: { from: input.from, to: input.to },
      rows,
      totals,
      csv,
      filename: `sales-tax-liability-${tag}-${stamp}.csv`,
    },
  };
}

// ===========================================================================
// salesTaxReport — Billing filing summary from recorded payments (read-only).
// ===========================================================================

export type SalesTaxReportInput = {
  actor: Actor;
  from: string;
  to: string;
  locationId?: unknown;
  format?: string;
};

export type SalesTaxReportRow = {
  locationId: string;
  locationLabel: string;
  grossSalesCents: number;
  taxableSalesCents: number;
  exemptSalesCents: number;
  taxRatePercent: number;
  taxCollectedCents: number;
  recordedTaxCents: number;
  unrecordedTaxCount: number;
  paymentCount: number;
  taxSource: 'recorded' | 'none' | 'mixed';
};

const SALES_TAX_REPORT_CSV_HEADER = [
  'School',
  'Gross Sales',
  'Taxable Sales',
  'Exempt Sales',
  'Tax Rate (%)',
  'Sales Tax Collected',
  'Tax source',
];

/** Map a GymDesk payment kind / class onto a receipt category. Unknown stays other. */
export function paymentTaxCategory(kind: string | null | undefined): string {
  const key = String(kind || '').trim().toLowerCase();
  if (!key) return 'other';
  if (/(member|tuition|dues|enroll|recurring)/.test(key)) return 'tuition';
  if (/(retail|proshop|pro shop|shop|pos|merch|uniform|gear)/.test(key)) return 'proshop';
  if (/party/.test(key)) return 'party';
  if (/(event|clinic|camp|tournament|seminar)/.test(key)) return 'event';
  return key;
}

function emptyReportRow(locationId: string, taxRatePercent: number): SalesTaxReportRow {
  return {
    locationId,
    locationLabel: locationLabel(locationId),
    grossSalesCents: 0,
    taxableSalesCents: 0,
    exemptSalesCents: 0,
    taxRatePercent,
    taxCollectedCents: 0,
    recordedTaxCents: 0,
    unrecordedTaxCount: 0,
    paymentCount: 0,
    taxSource: 'none',
  };
}

function reportCsv(rows: SalesTaxReportRow[], totals: SalesTaxReportRow): string {
  const body: Array<Array<string | number>> = rows.map(row => [
    row.locationLabel,
    formatDollars(row.grossSalesCents),
    formatDollars(row.taxableSalesCents),
    formatDollars(row.exemptSalesCents),
    row.taxRatePercent.toFixed(3).replace(/\.?0+$/, ''),
    formatDollars(row.taxCollectedCents),
    row.taxSource === 'recorded' ? 'Recorded' : row.taxSource === 'mixed' ? 'Mixed' : 'No recorded tax',
  ]);
  body.push([
    'TOTAL',
    formatDollars(totals.grossSalesCents),
    formatDollars(totals.taxableSalesCents),
    formatDollars(totals.exemptSalesCents),
    '',
    formatDollars(totals.taxCollectedCents),
    totals.taxSource === 'recorded' ? 'Recorded' : totals.taxSource === 'mixed' ? 'Mixed' : 'No recorded tax',
  ]);
  return finToCsv(SALES_TAX_REPORT_CSV_HEADER, body);
}

/**
 * What the CRM collected itself. A shop sale paid in cash with no tax saved counts as
 * "not recorded", because before migration 170 the register did not say what the tax was.
 */
async function readLedgerPayments(pool: SqlPool, from: string, to: string, locations: string[]) {
  try {
    const res = await pool.query(
      `select location_id, kind, amount_cents, (entry_type = 'payment' and line_no = 1) as counts, paid_on::text as on_day, description, invoice_number as invoice, 'crm' as source,
              case when needs_details
                     or (tax_cents = 0 and method in ('cash', 'check') and kind in ('retail', 'gn_retail'))
                   then null else tax_cents end as tax_cents
         from manual_payments
        where status = 'paid'
          and paid_on >= $1::date and paid_on <= $2::date
          and location_id = any($3::text[])`,
      [from, to, locations],
    );
    return (res.rows || []) as Array<Record<string, unknown>>;
  } catch (err) {
    if (!dbMissing(err)) throw err;
    return [];
  }
}

async function readPaidPayments(pool: SqlPool, from: string, to: string, locations: string[]) {
  try {
    const res = await pool.query(
      `select location_id, kind, ${importedCentsSql('imported_payments')} as amount_cents, ${importedCentsSql('imported_payments', 'tax_cents')} as tax_cents,
              paid_on::text as on_day, description, invoice_ref as invoice, 'gymdesk' as source
         from imported_payments
        where ${importedPaidSql('imported_payments')} and ${movedMoneySql('kind')}
          and paid_on >= $1::date and paid_on <= $2::date
          and location_id = any($3::text[])
          and not ${importedInLedgerSql('imported_payments')}`,
      [from, to, locations],
    );
    return (res.rows || []) as Array<Record<string, unknown>>;
  } catch (err) {
    if (!dbMissing(err)) throw err;
    try {
      const res = await pool.query(
        `select location_id, kind, amount_cents, null::integer as tax_cents, paid_on::text as on_day
           from imported_payments
          where lower(coalesce(status, '')) = 'paid'
            and paid_on >= $1::date and paid_on <= $2::date
            and location_id = any($3::text[])`,
        [from, to, locations],
      );
      return (res.rows || []) as Array<Record<string, unknown>>;
    } catch (inner) {
      if (!dbMissing(inner)) throw inner;
      return [];
    }
  }
}

/** GymDesk shop orders, each one once: not one that is also a GymDesk payment or in the ledger. The same orders Transactions lists. */
async function readShopOrders(pool: SqlPool, from: string, to: string, locations: string[]) {
  try {
    const res = await pool.query(
      `select o.location_id, 'retail' as kind, ${importedCentsSql('o')} as amount_cents, ${importedCentsSql('o', 'tax_cents')} as tax_cents,
              o.sold_on::text as on_day, ${orderItemsSql('o')} as description, coalesce(nullif(o.invoice_ref, ''), o.order_number) as invoice, 'gymdesk' as source
         from imported_shop_orders o
        where ${importedPaidSql('o')} and o.sold_on >= $1::date and o.sold_on <= $2::date
          and o.location_id = any($3::text[]) and ${orderListedSql('o')}`,
      [from, to, locations],
    );
    return (res.rows || []) as Array<Record<string, unknown>>;
  } catch (err) {
    if (!dbMissing(err)) throw err;
    return [];
  }
}

/**
 * Older GymDesk shop rows with no order and no payment beside them. Revenue counts them. They have
 * no invoice, so Transactions and this report cannot list them, and the page says how many there are.
 */
export async function unlistedSales(pool: SqlPool, from: string, to: string, locations: string[]): Promise<Array<{ locationId: string; count: number; salesCents: number; taxCents: number; totalCents: number }>> {
  try {
    return (await pool.query(
      `select s.location_id, count(*)::int as n, coalesce(sum(greatest(${importedPriceSql('s')}, ${importedTotalSql('s')})), 0)::bigint as total, coalesce(sum(${importedPriceSql('s')}), 0)::bigint as cents, coalesce(sum(s.tax_cents), 0)::bigint as tax
         from imported_pro_shop_sales s
        where lower(s.status) = 'paid' and ${shopRowCountsSql('s')} and s.sold_on >= $1::date and s.sold_on <= $2::date and s.location_id = any($3::text[])
          and not exists (select 1 from imported_payments p where p.location_id = s.location_id and p.paid_on = s.sold_on and ${importedPaidSql('p')}
                            and ${importedTotalSql('p')} = ${importedTotalSql('s')} and coalesce(p.gymdesk_member_id, '') = coalesce(s.gymdesk_member_id, ''))
        group by s.location_id`,
      [from, to, locations],
    )).rows.map(row => ({ locationId: String(row.location_id), count: Number(row.n) || 0, salesCents: Number(row.cents) || 0, taxCents: Number(row.tax) || 0, totalCents: Number(row.total) || 0 }));
  } catch (err) {
    if (!dbMissing(err)) throw err;
    return [];
  }
}

/** How many sales the page lists. The totals always have all of them. */
const LISTED_SALES = 2000;

/**
 * Simple Billing sales-tax report. Gross sales come from paid imported payments, GymDesk shop
 * orders, and the CRM's payments ledger, before tax and fees. Refund rows subtract. The rows are
 * the ones Transactions lists, so its Sales tax column adds up to the same number, less the tax
 * of what GymDesk gave back.
 * Tax collected is the recorded tax_cents on those rows. A payment with no
 * recorded tax adds $0.00 collected — the report never estimates a tax amount.
 * Taxable vs exempt follows a recorded tax amount when present; otherwise the
 * payment kind and the school's saved category switches.
 */
export async function salesTaxReport(pool: SqlPool, input: SalesTaxReportInput): Promise<DispatchResult> {
  assertFinance(input.actor);
  assertWindow(input.from, input.to);
  const scope = resolveScope(input.actor, { locationId: input.locationId });
  const format = (input.format || 'report').toLowerCase();
  if (format !== 'report' && format !== 'csv') {
    throw new CrmError(400, 'bad_format', 'Format must be report or csv.');
  }

  const payments = [
    ...await readPaidPayments(pool, input.from, input.to, scope.locations),
    ...await readShopOrders(pool, input.from, input.to, scope.locations),
    ...await readLedgerPayments(pool, input.from, input.to, scope.locations),
  ];
  const unlisted = (await unlistedSales(pool, input.from, input.to, scope.locations))
    .reduce((sum, row) => ({ count: sum.count + row.count, salesCents: sum.salesCents + row.salesCents, taxCents: sum.taxCents + row.taxCents }), { count: 0, salesCents: 0, taxCents: 0 });
  const rates: Record<string, { ratePercent: number; categories: TaxCategoryToggles | null }> = {};
  for (const id of scope.locations) {
    try {
      const resolved = await resolveLocationTax(pool, id, input.to);
      rates[id] = {
        // Until a school saves its own rate, the register uses the default one.
        ratePercent: resolved.configured || resolved.active ? resolved.ratePercent : DEFAULT_SHOP_TAX_MILLI / 1000,
        categories: resolved.configured ? resolved.categories : null,
      };
    } catch (err) {
      if (!dbMissing(err)) throw err;
      rates[id] = { ratePercent: 0, categories: null };
    }
  }

  const byLoc: Record<string, SalesTaxReportRow> = {};
  for (const id of scope.locations) byLoc[id] = emptyReportRow(id, rates[id]?.ratePercent || 0);

  type Month = { month: string; locationId: string; taxableSalesCents: number; exemptSalesCents: number; taxCollectedCents: number };
  const months = new Map<string, Month>();
  const sales: Array<{ on: string; locationId: string; description: string; invoice: string; source: string; salesCents: number; taxCents: number | null }> = [];
  let noTaxSaved = { count: 0, salesCents: 0 };
  let zeroTax = { count: 0, salesCents: 0 };

  for (const raw of payments) {
    const locationId = String(raw.location_id || '');
    const row = byLoc[locationId];
    if (!row) continue;
    const amount = Number(raw.amount_cents) || 0;
    row.grossSalesCents += amount;
    // A ledger payment has one row per item, and a refund is not another payment.
    if (raw.counts !== false) row.paymentCount += 1;
    const recorded = raw.tax_cents != null && raw.tax_cents !== '';
    const tax = recorded ? Number(raw.tax_cents) || 0 : 0;
    const taxed = recorded ? tax !== 0 : categoryTaxable(paymentTaxCategory(String(raw.kind || '')), rates[locationId]?.categories);
    const on = String(raw.on_day || '').slice(0, 10);
    if (on) {
      const key = on.slice(0, 7) + ' ' + locationId;
      const month = months.get(key) || { month: on.slice(0, 7), locationId, taxableSalesCents: 0, exemptSalesCents: 0, taxCollectedCents: 0 };
      month[taxed ? 'taxableSalesCents' : 'exemptSalesCents'] += amount;
      month.taxCollectedCents += tax;
      months.set(key, month);
    }
    if (taxed && amount) sales.push({ on, locationId, description: String(raw.description || ''), invoice: String(raw.invoice || ''), source: String(raw.source || ''), salesCents: amount, taxCents: recorded ? tax : null });
    if (taxed && !recorded && amount) noTaxSaved = { count: noTaxSaved.count + 1, salesCents: noTaxSaved.salesCents + amount };
    if (recorded && !tax && amount > 0 && raw.source === 'gymdesk' && paymentTaxCategory(String(raw.kind || '')) === 'proshop') zeroTax = { count: zeroTax.count + 1, salesCents: zeroTax.salesCents + amount };
    row.taxCollectedCents += tax;
    row.recordedTaxCents += tax;
    if (!recorded && raw.counts !== false) row.unrecordedTaxCount += 1;
    if (taxed) row.taxableSalesCents += amount;
    else row.exemptSalesCents += amount;
  }
  sales.sort((a, b) => b.on.localeCompare(a.on) || a.locationId.localeCompare(b.locationId) || a.invoice.localeCompare(b.invoice));

  const rows = scope.locations.map(id => {
    const row = byLoc[id];
    if (row.paymentCount === 0) row.taxSource = 'none';
    else if (row.unrecordedTaxCount === 0) row.taxSource = 'recorded';
    else if (row.unrecordedTaxCount === row.paymentCount) row.taxSource = 'none';
    else row.taxSource = 'mixed';
    return row;
  });

  const totals = rows.reduce<SalesTaxReportRow>((acc, row) => {
    acc.grossSalesCents += row.grossSalesCents;
    acc.taxableSalesCents += row.taxableSalesCents;
    acc.exemptSalesCents += row.exemptSalesCents;
    acc.taxCollectedCents += row.taxCollectedCents;
    acc.recordedTaxCents += row.recordedTaxCents;
    acc.unrecordedTaxCount += row.unrecordedTaxCount;
    acc.paymentCount += row.paymentCount;
    return acc;
  }, emptyReportRow('all', 0));
  totals.locationLabel = 'All schools';
  if (totals.paymentCount === 0) totals.taxSource = 'none';
  else if (totals.unrecordedTaxCount === 0) totals.taxSource = 'recorded';
  else if (totals.unrecordedTaxCount === totals.paymentCount) totals.taxSource = 'none';
  else totals.taxSource = 'mixed';

  const csv = reportCsv(rows, totals);
  const stamp = fileStamp(input.from, input.to);
  const tag = scope.locationId || 'all';
  const note = totals.unrecordedTaxCount
    ? 'Tax collected is the recorded tax on paid payments. Payments with no recorded tax show $0.00 collected. Nothing is estimated.'
    : 'Tax collected is the recorded tax on paid payments. Nothing is estimated.';

  if (format === 'csv') {
    return {
      status: 200,
      body: { ...ACCOUNTING_OFF, format: 'csv', filename: `sales-tax-report-${tag}-${stamp}.csv` },
      text: csv,
      contentType: 'text/csv; charset=utf-8',
    };
  }

  return {
    status: 200,
    body: {
      ...ACCOUNTING_OFF,
      scope: { locationId: scope.locationId, label: scope.label, schools: scope.locations },
      window: { from: input.from, to: input.to },
      rows,
      totals: {
        grossSalesCents: totals.grossSalesCents,
        taxableSalesCents: totals.taxableSalesCents,
        exemptSalesCents: totals.exemptSalesCents,
        taxCollectedCents: totals.taxCollectedCents,
        paymentCount: totals.paymentCount,
        unrecordedTaxCount: totals.unrecordedTaxCount,
        taxSource: totals.taxSource,
      },
      /** One row for each school and month, oldest first. */
      months: [...months.values()].sort((a, b) => a.month.localeCompare(b.month) || scope.locations.indexOf(a.locationId) - scope.locations.indexOf(b.locationId)),
      /** The taxed sales behind the totals, newest first. A null tax was never saved. */
      sales: sales.slice(0, LISTED_SALES),
      salesCount: sales.length,
      /** Shop sales with no tax saved. They are in the taxed sales and add nothing to the tax. */
      noTaxSaved,
      /** GymDesk shop sales it saved with $0.00 tax. They are in the exempt sales, because the tax was saved, and somebody should know. */
      zeroTax,
      unlisted,
      note,
      csv,
      filename: `sales-tax-report-${tag}-${stamp}.csv`,
    },
  };
}

// ===========================================================================
// Route — GET /v1/accounting/export, tax-liability, sales-tax-report.
// ===========================================================================

export function isAccountingPath(method: string, parts: string[]): boolean {
  if (method !== 'GET') return false;
  if (parts[0] !== 'v1' || parts[1] !== 'accounting' || parts.length !== 3) return false;
  return parts[2] === 'export' || parts[2] === 'tax-liability' || parts[2] === 'sales-tax-report';
}

/** Env is accepted for symmetry with the sibling routes; QBO stays offline regardless. */
export type AccountingEnv = unknown;

export async function handleAccounting(ctx: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  pool: SqlPool;
  env?: AccountingEnv;
}): Promise<DispatchResult> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const search = ctx.search;
  const from = (search.get('from') || '').trim();
  const to = (search.get('to') || search.get('through') || '').trim();

  if (ctx.parts[2] === 'export') {
    // The QuickBooks journal has only ever run on made-up sales. Until it can book sales
    // tax and real processing fees, the accountant gets the list of payments instead.
    assertFinance(ctx.actor);
    if (search.get('format') !== 'csv') {
      throw new CrmError(409, 'not_ready', 'QuickBooks files are not ready yet. Download the payments file instead.');
    }
    assertWindow(from, to);
    const scope = resolveScope(ctx.actor, {
      brand: search.get('brand') ?? undefined,
      locationId: search.get('location') ?? search.get('locationId') ?? undefined,
    });
    return {
      status: 200,
      body: { ...ACCOUNTING_OFF, format: 'csv', filename: `payments-${scopeTag(scope)}-${fileStamp(from, to)}.csv` },
      text: await paymentsCsv(ctx.pool, { from, to, locations: scope.locations }),
      contentType: 'text/csv; charset=utf-8',
    };
  }
  if (ctx.parts[2] === 'sales-tax-report') {
    return salesTaxReport(ctx.pool, {
      actor: ctx.actor,
      from,
      to,
      locationId: search.get('location') ?? search.get('locationId') ?? undefined,
      format: search.get('format') ?? undefined,
    });
  }
  // tax-liability
  return salesTaxLiability(ctx.pool, {
    actor: ctx.actor,
    from,
    to,
    locationId: search.get('location') ?? search.get('locationId') ?? undefined,
    format: search.get('format') ?? undefined,
  });
}
