/**
 * HTTP for the QuickBooks export. Files only. No Intuit call.
 * QBO_SYNC_ENABLED and QBO_ENABLED stay off. charged stays false.
 */
import { assertFinance, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { LOCATION_IDS } from './automations.ts';
import { DEFAULT_PROCESSING_FEE, type FeeConfig } from './billing-rules.ts';
import { processingFeeCents } from './billing-wave2.ts';
import { merchantAccountKey } from './billing.ts';
import { feeGroup } from './growth-desk.ts';
import { loadMerchantFee } from './pos-method.ts';
import type { Queryable } from './payment-link.ts';
import {
  SELECT_QBO_MAPPINGS,
  UPSERT_QBO_MAPPING,
  applyMappingEdits,
  buildQuickbooksExport,
  catalogFromRows,
  catalogRows,
  defaultCatalog,
  journalFiles,
  type QboCatalog,
  type QboExport,
  type QboLedgerLine,
  type StoredMapRow,
} from './qbo-export.ts';

export type MapPool = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: StoredMapRow[] }>;
};

export type QboHttpEnv = { QBO_ENABLED?: string; QBO_SYNC_ENABLED?: string };

const OFF = {
  charged: false as const,
  submitted: false as const,
  synced: false as const,
  qboSyncEnabled: false as const,
  live: false as const,
};

function dbMissing(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: string }).code;
  return code === 'database_unconfigured' || code === '42P01' || code === '42703';
}

export async function readCatalog(pool: MapPool): Promise<QboCatalog> {
  try {
    const result = await pool.query(SELECT_QBO_MAPPINGS);
    if (!result.rows?.length) return defaultCatalog();
    return catalogFromRows(result.rows);
  } catch (err) {
    if (dbMissing(err)) return defaultCatalog();
    throw err;
  }
}

export async function saveCatalog(pool: MapPool, edits: Array<{ id?: string; accountName?: string; className?: string }>): Promise<QboCatalog> {
  let current: QboCatalog;
  try {
    const result = await pool.query(SELECT_QBO_MAPPINGS);
    current = result.rows?.length ? catalogFromRows(result.rows) : defaultCatalog();
  } catch (err) {
    if (dbMissing(err)) throw new CrmError(503, 'database_unavailable', 'Database is unavailable.');
    throw err;
  }
  const next = applyMappingEdits(current, edits.map(edit => ({
    id: String(edit.id || ''),
    accountName: edit.accountName == null ? undefined : String(edit.accountName),
    className: edit.className == null ? undefined : String(edit.className),
  })));
  try {
    for (const row of catalogRows(next)) {
      await pool.query(UPSERT_QBO_MAPPING, [row.id, row.kind, row.brand, row.name, row.accountName, row.className, row.sortOrder]);
    }
  } catch (err) {
    if (dbMissing(err)) throw new CrmError(503, 'database_unavailable', 'Database is unavailable.');
    throw err;
  }
  return next;
}

function publicCatalog(catalog: QboCatalog) {
  return {
    ...OFF,
    categories: catalog.categories,
    accounts: catalog.accounts,
    schools: catalog.schools,
  };
}

function publicExport(report: QboExport) {
  return {
    ...OFF,
    fixture: report.fixture,
    entity: report.entity,
    period: report.period,
    entities: report.entities.map(entity => ({
      id: entity.id,
      legalName: entity.legalName,
      schools: entity.schools,
      categories: entity.categories,
      totals: entity.totals,
      journal: entity.journal,
      csv: entity.csv,
      journalCsv: entity.journalCsv,
      files: entity.files,
    })),
    summary: report.summary,
    summaryCsv: report.summaryCsv,
    files: report.files,
    journalFiles: journalFiles(report),
  };
}

/** Each school's own pass-on fee, from the same row its tuition charges use. Tuition only. */
async function tuitionFees(pool: MapPool): Promise<(line: QboLedgerLine) => number> {
  const fees = new Map<string, FeeConfig>();
  for (const id of LOCATION_IDS) {
    fees.set(id, await loadMerchantFee(pool as unknown as Queryable, merchantAccountKey(id)).catch(err => {
      if (dbMissing(err)) return DEFAULT_PROCESSING_FEE;
      throw err;
    }));
  }
  return line => {
    const fee = fees.get(line.locationId);
    if (!fee || line.method !== 'card' || feeGroup(line.categoryId) !== 'tuition') return 0;
    return processingFeeCents({
      amountCents: Math.max(0, line.grossCents - line.creditCents),
      method: 'card',
      cardFeeBps: fee.cardFeeBps,
      cardFeeFixedCents: fee.cardFeeFixedCents,
      achFeeCents: fee.achFeeCents,
      passThrough: fee.passThrough,
    });
  };
}

export async function handleQuickbooksHttp(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor;
  body: Record<string, unknown>;
  pool: MapPool;
  env: QboHttpEnv;
}): Promise<{ status: number; body: unknown; text?: string; contentType?: string } | null> {
  const { method, parts, search, actor, body, pool } = input;
  if (parts[0] !== 'v1' || parts[1] !== 'financials') return null;
  if (parts[2] !== 'quickbooks-export' && parts[2] !== 'quickbooks-categories') return null;
  assertFinance(actor);
  if (input.env.QBO_ENABLED === '1' || input.env.QBO_SYNC_ENABLED === '1') {
    throw new CrmError(403, 'qbo_network_disabled', 'QuickBooks stays offline in this build. Download the file instead.');
  }

  if (parts[2] === 'quickbooks-categories' && method === 'GET') {
    return { status: 200, body: publicCatalog(await readCatalog(pool)) };
  }
  if (parts[2] === 'quickbooks-categories' && method === 'PUT') {
    const rows = Array.isArray(body.rows) ? body.rows as Array<Record<string, unknown>> : null;
    if (!rows || !rows.length) throw new CrmError(400, 'bad_account', 'Send the QuickBooks account names to save.');
    const saved = await saveCatalog(pool, rows.map(row => ({
      id: String(row.id || ''),
      accountName: row.accountName == null ? undefined : String(row.accountName),
      className: row.className == null ? undefined : String(row.className),
    })));
    return { status: 200, body: publicCatalog(saved) };
  }
  if (parts[2] === 'quickbooks-export' && method === 'GET') {
    const catalog = await readCatalog(pool);
    const report = buildQuickbooksExport({
      entity: search.get('entity') || 'all',
      period: search.get('period') || 'month',
      from: search.get('from') || undefined,
      through: search.get('through') || undefined,
      asOf: search.get('asOf') || undefined,
      catalog,
      feeSchedule: search.get('passThrough') === '1' ? await tuitionFees(pool) : undefined,
    });
    const format = search.get('format') || 'preview';
    if (format === 'csv') {
      if (report.entities.length === 1) {
        return { status: 200, body: { ...OFF, filename: report.files[0].filename }, text: report.entities[0].csv, contentType: 'text/csv; charset=utf-8' };
      }
      return { status: 200, body: { ...OFF, format: 'bundle', files: report.files, summary: report.summary } };
    }
    if (format === 'journal') {
      const journals = journalFiles(report);
      if (journals.length === 1) {
        return { status: 200, body: { ...OFF, filename: journals[0].filename }, text: journals[0].body, contentType: 'text/csv; charset=utf-8' };
      }
      return { status: 200, body: { ...OFF, format: 'bundle', files: journals, summary: report.summary } };
    }
    if (format !== 'preview') throw new CrmError(400, 'bad_format', 'Format must be preview, csv, or journal.');
    return { status: 200, body: publicExport(report) };
  }
  return null;
}
