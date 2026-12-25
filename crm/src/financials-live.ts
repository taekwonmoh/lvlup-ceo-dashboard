/**
 * Live billing summary: imported GymDesk payments plus the CRM's own payments ledger.
 * Paid rows only. Scheduled, pending, and overdue rows stay out of collected, and so do
 * sales tax and card fees. Refunds and returned payments subtract. Read-only.
 */
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import {
  FIN_SCHOOLS,
  SCHOOL_META,
  schoolsInScope,
  scopeAllowed,
  type FinQuery,
  type FinSchool,
} from './financials.ts';
import { listFailedPayments } from './failed-payments.ts';
import { importedCentsSql, importedInLedgerSql, importedPaidSql, importedPriceSql } from './payments-ledger.ts';
import type { SqlPool } from './query.ts';
import type { Actor } from './auth.ts';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PAID = `lower(coalesce(status, '')) = 'paid'`;
const FAILED = `lower(coalesce(status, '')) in ('failed', 'declined', 'overdue', 'past_due', 'error')`;
const SCHEDULED = `lower(coalesce(status, '')) in ('scheduled', 'pending', 'open')`;

function missingSchema(err: unknown): boolean {
  const pg = err as { code?: string };
  return pg.code === '42P01' || pg.code === '42703';
}

async function safeQuery(pool: SqlPool, sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  try {
    const res = await pool.query(sql, params);
    return res.rows;
  } catch (err) {
    if (missingSchema(err)) return [];
    throw err;
  }
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Sum two keyed cent lists into one, adding where keys match. */
function mergeCents(a: Array<{ key: string; cents: number }>, b: Array<{ key: string; cents: number }>): Array<{ key: string; cents: number }> {
  const map = new Map<string, number>();
  for (const row of [...a, ...b]) map.set(row.key, (map.get(row.key) || 0) + row.cents);
  return [...map.entries()].map(([key, cents]) => ({ key, cents }));
}

function monthWindow(asOf: string): { start: string; nextStart: string; prevStart: string } {
  const [y, m] = asOf.split('-').map(Number);
  const start = `${y}-${String(m).padStart(2, '0')}-01`;
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  const py = m === 1 ? y - 1 : y;
  const pm = m === 1 ? 12 : m - 1;
  return {
    start,
    nextStart: `${ny}-${String(nm).padStart(2, '0')}-01`,
    prevStart: `${py}-${String(pm).padStart(2, '0')}-01`,
  };
}

function periodBounds(period: string, asOf: string, from?: string, through?: string): { from: string; through: string; id: string } {
  const window = monthWindow(asOf);
  if (period === 'last') {
    const lastEnd = new Date(window.start + 'T00:00:00Z');
    lastEnd.setUTCDate(0);
    const throughLast = lastEnd.toISOString().slice(0, 10);
    return { from: window.prevStart, through: throughLast, id: 'last' };
  }
  if (period === 'ytd') return { from: asOf.slice(0, 4) + '-01-01', through: asOf, id: 'ytd' };
  if (period === 'custom' && from && through && DATE_RE.test(from) && DATE_RE.test(through)) {
    return { from, through, id: 'custom' };
  }
  return { from: window.start, through: asOf, id: 'month' };
}

export async function liveFinancialsSummary(
  pool: SqlPool,
  actor: Actor | null,
  query: FinQuery = {},
): Promise<Record<string, unknown>> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const asOf = DATE_RE.test(String(query.asOf || '')) ? String(query.asOf) : chicagoToday();
  const scope = String(query.scope || 'all');
  const ids = schoolsInScope(scope);
  if (!scopeAllowed(actor, scope)) throw new CrmError(403, 'forbidden', 'That scope is outside your schools.');
  const period = periodBounds(String(query.period || 'month'), asOf, query.from, query.through);
  const locFilter = ids.length === FIN_SCHOOLS.length ? null : ids;

  const collectedRows = await safeQuery(
    pool,
    `select location_id, coalesce(sum(${importedCentsSql('imported_payments')}), 0)::bigint as cents
       from imported_payments
      where ${importedPaidSql('imported_payments')}
        and not ${importedInLedgerSql('imported_payments')}
        and paid_on >= $1::date and paid_on <= $2::date
        and paid_on <= $3::date
        and ($4::text[] is null or location_id = any ($4::text[]))
      group by location_id`,
    [period.from, period.through, asOf, locFilter],
  );
  const todayRows = await safeQuery(
    pool,
    `select coalesce(sum(${importedCentsSql('imported_payments')}), 0)::bigint as cents
       from imported_payments
      where ${importedPaidSql('imported_payments')}
        and not ${importedInLedgerSql('imported_payments')}
        and paid_on = $1::date
        and ($2::text[] is null or location_id = any ($2::text[]))`,
    [asOf, locFilter],
  );
  const failedRows = await safeQuery(
    pool,
    `select location_id, coalesce(sum(${importedPriceSql('imported_payments')}), 0)::bigint as cents, count(*)::int as n
       from imported_payments
      where ${FAILED}
        and paid_on <= $1::date
        and ($2::text[] is null or location_id = any ($2::text[]))
      group by location_id`,
    [asOf, locFilter],
  );
  // Tuition the CRM's own billing could not collect: the same list as the Failed payments page.
  // It is a list of what is open now, so an earlier day's summary leaves it out.
  let failedNow: Awaited<ReturnType<typeof listFailedPayments>>['payments'] = [];
  if (asOf >= chicagoToday()) {
    try {
      failedNow = (await listFailedPayments(pool, {}, ids, new Date())).payments;
    } catch (err) {
      if (!missingSchema(err)) throw err;
    }
  }
  const scheduledRows = await safeQuery(
    pool,
    `select coalesce(sum(${importedPriceSql('imported_payments')}), 0)::bigint as cents
       from imported_payments
      where ${SCHEDULED}
        and paid_on >= $1::date
        and ($2::text[] is null or location_id = any ($2::text[]))`,
    [asOf, locFilter],
  );
  const monthRows = await safeQuery(
    pool,
    `select to_char(paid_on, 'YYYY-MM') as month, coalesce(sum(${importedCentsSql('imported_payments')}), 0)::bigint as cents
       from imported_payments
      where ${importedPaidSql('imported_payments')}
        and not ${importedInLedgerSql('imported_payments')}
        and paid_on >= ($1::date - interval '11 months')
        and paid_on <= $1::date
        and ($2::text[] is null or location_id = any ($2::text[]))
      group by 1
      order by 1`,
    [asOf, locFilter],
  );
  const kindRows = await safeQuery(
    pool,
    `select coalesce(nullif(kind, ''), 'other') as kind, coalesce(sum(${importedCentsSql('imported_payments')}), 0)::bigint as cents
       from imported_payments
      where ${importedPaidSql('imported_payments')}
        and not ${importedInLedgerSql('imported_payments')}
        and paid_on >= $1::date and paid_on <= $2::date
        and paid_on <= $3::date
        and ($4::text[] is null or location_id = any ($4::text[]))
      group by 1
      order by 2 desc`,
    [period.from, period.through, asOf, locFilter],
  );

  // Payments the CRM took: cash, checks, and card charges (migrations 165 and 170).
  // An imported row for the same card transaction is left out of the queries above, so
  // each payment counts once. Missing table (not yet migrated) → safeQuery returns [].
  const manualCollectedRows = await safeQuery(
    pool,
    `select location_id, coalesce(sum(amount_cents), 0)::bigint as cents
       from manual_payments
      where ${PAID}
        and paid_on >= $1::date and paid_on <= $2::date
        and paid_on <= $3::date
        and ($4::text[] is null or location_id = any ($4::text[]))
      group by location_id`,
    [period.from, period.through, asOf, locFilter],
  );
  const manualTodayRows = await safeQuery(
    pool,
    `select coalesce(sum(amount_cents), 0)::bigint as cents
       from manual_payments
      where ${PAID}
        and paid_on = $1::date
        and ($2::text[] is null or location_id = any ($2::text[]))`,
    [asOf, locFilter],
  );
  const manualMonthRows = await safeQuery(
    pool,
    `select to_char(paid_on, 'YYYY-MM') as month, coalesce(sum(amount_cents), 0)::bigint as cents
       from manual_payments
      where ${PAID}
        and paid_on >= ($1::date - interval '11 months')
        and paid_on <= $1::date
        and ($2::text[] is null or location_id = any ($2::text[]))
      group by 1`,
    [asOf, locFilter],
  );
  const manualKindRows = await safeQuery(
    pool,
    `select coalesce(nullif(kind, ''), 'other') as kind, coalesce(sum(amount_cents), 0)::bigint as cents
       from manual_payments
      where ${PAID}
        and paid_on >= $1::date and paid_on <= $2::date
        and paid_on <= $3::date
        and ($4::text[] is null or location_id = any ($4::text[]))
      group by 1`,
    [period.from, period.through, asOf, locFilter],
  );

  // Collected with the sales above, but not income: tax is owed to the state.
  const extraRows = await safeQuery(
    pool,
    `select coalesce(sum(tax_cents), 0)::bigint as tax, coalesce(sum(fee_cents), 0)::bigint as fee
       from manual_payments
      where ${PAID}
        and paid_on >= $1::date and paid_on <= $2::date
        and paid_on <= $3::date
        and ($4::text[] is null or location_id = any ($4::text[]))`,
    [period.from, period.through, asOf, locFilter],
  );

  const collectedBySchool = new Map(collectedRows.map(row => [String(row.location_id), num(row.cents)]));
  for (const row of manualCollectedRows) {
    const id = String(row.location_id);
    collectedBySchool.set(id, (collectedBySchool.get(id) || 0) + num(row.cents));
  }
  const failedBySchool = new Map(failedRows.map(row => [String(row.location_id), { cents: num(row.cents), n: num(row.n) }]));
  for (const row of failedNow) {
    const school = failedBySchool.get(row.locationId) || { cents: 0, n: 0 };
    failedBySchool.set(row.locationId, { cents: school.cents + (row.amountCents || 0), n: school.n + 1 });
  }
  const collectedCents = ids.reduce((sum, id) => sum + (collectedBySchool.get(id) || 0), 0);
  const pastDueCents = ids.reduce((sum, id) => sum + (failedBySchool.get(id)?.cents || 0), 0);
  const pastDueCount = ids.reduce((sum, id) => sum + (failedBySchool.get(id)?.n || 0), 0);
  const scheduledCents = num(scheduledRows[0]?.cents);
  const todayCents = num(todayRows[0]?.cents) + num(manualTodayRows[0]?.cents);

  const schools = ids.map(id => ({
    locationId: id,
    name: SCHOOL_META[id as FinSchool].name,
    brand: SCHOOL_META[id as FinSchool].brand,
    merchant: SCHOOL_META[id as FinSchool].merchant,
    collectedCents: collectedBySchool.get(id) || 0,
    goalCents: 0,
    goalPct: null,
    tone: 'none' as const,
    stillExpectedCents: 0,
    pastDueCents: failedBySchool.get(id)?.cents || 0,
    mrrCents: 0,
    paying: 0,
    armCents: null,
    netBillingCents: 0,
    attritionPct: null,
  }));

  return {
    fixture: false,
    live: true,
    sample: false,
    source: 'imported_payments+manual_payments',
    scope,
    asOf,
    period: { id: period.id, from: period.from, through: period.through },
    tiles: {
      collected: { cents: collectedCents, todayCents, goalCents: 0, goalPct: null, tone: 'none' },
      salesTax: { cents: num(extraRows[0]?.tax) },
      cardFees: { cents: num(extraRows[0]?.fee) },
      stillExpected: { cents: scheduledCents, pastDueMembershipCents: 0, pastDueOtherCents: 0, rows: [] },
      pastDue: {
        cents: pastDueCents,
        membershipCents: pastDueCents,
        otherCents: 0,
        families: pastDueCount,
        retryScheduled: 0,
        cardExpiring: 0,
        oldestDays: 0,
        rows: [],
        otherRows: [],
      },
      projected: {
        cents: collectedCents,
        collectedCents,
        expectedCents: scheduledCents,
        allowanceCents: 0,
        failureRate: 0,
        goalCents: 0,
      },
      netBilling: { gainCents: 0, lossCents: 0, netCents: 0, holdCents: 0 },
      mrr: { cents: 0 },
      arm: { cents: null },
      paying: { count: 0 },
      stay: { months: 0, ltvCents: 0, cohort: 0 },
    },
    schools,
    categories: mergeCents(
      kindRows.map(row => ({ key: String(row.kind), cents: num(row.cents) })),
      manualKindRows.map(row => ({ key: String(row.kind), cents: num(row.cents) })),
    ).map(row => ({ id: row.key, label: row.key, cents: row.cents }))
      .sort((a, b) => b.cents - a.cents),
    months: mergeCents(
      monthRows.map(row => ({ key: String(row.month), cents: num(row.cents) })),
      manualMonthRows.map(row => ({ key: String(row.month), cents: num(row.cents) })),
    ).sort((a, b) => a.key.localeCompare(b.key))
      .map(row => ({ key: row.key, collectedCents: row.cents })),
    charges: false,
    note: 'Collected is paid GymDesk payments plus payments taken in the CRM, before sales tax and card fees.',
  };
}
