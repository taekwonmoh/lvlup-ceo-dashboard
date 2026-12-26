/**
 * Live billing summary, all of it from rules other pages use too. Read-only.
 *
 * Collected: collected-revenue.ts, so Billing, Today, and Transactions say the same.
 * Past due: what the Payments to fix page lists as owed (failed-payments.ts).
 * Still to come: the bills the daily run will come to this month (still-to-come.ts).
 */
import { addDays, addMonths } from './billing.ts';
import {
  addSums, collectedOf, collectedRevenue, GYMDESK_PAYMENT_ROWS, GYMDESK_SHOP_ROWS, LEDGER_ROWS, MONEY_SUMS, NO_MONEY, readSums,
} from './collected-revenue.ts';
import type { RecurringBillingEnv } from './daily-recurring-billing.ts';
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
import { listFailedPayments, type PastDueSchool } from './failed-payments.ts';
import { unpaidGymdeskFailures } from './gymdesk-unpaid.ts';
import { stillToCome } from './still-to-come.ts';
import type { SqlPool } from './query.ts';
import type { Actor } from './auth.ts';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function missingSchema(err: unknown): boolean {
  const pg = err as { code?: string };
  return pg.code === '42P01' || pg.code === '42703';
}

/** A table that is not there yet has nothing in it. Any other problem is an error, never a zero. */
async function orNothing<T>(read: () => Promise<T[]>): Promise<T[]> {
  try {
    return await read();
  } catch (err) {
    if (missingSchema(err)) return [];
    throw err;
  }
}

/** Collected month by month, from the same rows as collectedRevenue. `end` is not included. */
async function collectedByMonth(pool: SqlPool, scope: string[] | null, start: string, end: string): Promise<Array<{ month: string; cents: number }>> {
  return (await orNothing(async () => (await pool.query(
    `select to_char(on_day, 'YYYY-MM') as month, ${MONEY_SUMS}
       from (${GYMDESK_PAYMENT_ROWS} union all ${GYMDESK_SHOP_ROWS} union all ${LEDGER_ROWS}) collected
      where ($1::text[] is null or location_id = any ($1::text[])) and on_day >= $2::date and on_day < $3::date
      group by 1 order by 1`,
    [scope, start, end],
  )).rows)).map(row => ({ month: String(row.month), cents: readSums(row).cents }));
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
  env: RecurringBillingEnv = {},
): Promise<Record<string, unknown>> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const asOf = DATE_RE.test(String(query.asOf || '')) ? String(query.asOf) : chicagoToday();
  const scope = String(query.scope || 'all');
  const ids = schoolsInScope(scope);
  if (!scopeAllowed(actor, scope)) throw new CrmError(403, 'forbidden', 'That scope is outside your schools.');
  const period = periodBounds(String(query.period || 'month'), asOf, query.from, query.through);
  const locFilter = ids.length === FIN_SCHOOLS.length ? null : ids;

  // The days asked for, up to and including asOf. Never a day that has not come.
  const through = period.through < asOf ? period.through : asOf;
  // Every payment once, with the one rule every page uses (collected-revenue.ts): GymDesk payments,
  // GymDesk shop orders, and what the CRM took. Before sales tax and card fees, after refunds.
  const collectedRows = await orNothing(() => collectedRevenue(pool, locFilter, period.from, addDays(through, 1)));
  const todayRows = await orNothing(() => collectedRevenue(pool, locFilter, asOf, addDays(asOf, 1)));
  const monthRows = await collectedByMonth(pool, locFilter, addMonths(monthWindow(asOf).start, -11), addDays(asOf, 1));

  // Both are about now, so an earlier day's summary has neither.
  const now = asOf >= chicagoToday();
  const failed = now ? await orNothing(async () => [await listFailedPayments(pool, env, ids, new Date())]) : [];
  const pastDue = failed[0]?.pastDue || { cents: 0, count: 0, families: 0, bySchool: {} as Record<string, PastDueSchool> };
  const gymdesk = now ? await orNothing(() => unpaidGymdeskFailures(pool, ids, asOf)) : [];
  const coming = now ? await stillToCome(pool, ids, asOf, asOf === chicagoToday() ? failed[0]?.payments ?? [] : undefined) : null;

  const total = collectedRows.reduce((sum, row) => addSums(sum, row), NO_MONEY);
  const parts = collectedOf(total);
  const collectedBySchool = new Map<string, number>();
  const byKind = new Map<string, number>();
  for (const row of collectedRows) {
    collectedBySchool.set(row.locationId, (collectedBySchool.get(row.locationId) || 0) + row.cents);
    byKind.set(row.category || 'other', (byKind.get(row.category || 'other') || 0) + row.cents);
  }
  const collectedCents = total.cents;
  const todayCents = todayRows.reduce((sum, row) => sum + row.cents, 0);
  const comingCents = coming?.cents || 0;

  const schools = ids.map(id => ({
    locationId: id,
    name: SCHOOL_META[id as FinSchool].name,
    brand: SCHOOL_META[id as FinSchool].brand,
    merchant: SCHOOL_META[id as FinSchool].merchant,
    collectedCents: collectedBySchool.get(id) || 0,
    goalCents: 0,
    goalPct: null,
    tone: 'none' as const,
    stillExpectedCents: coming?.bySchool[id]?.cents || 0,
    pastDueCents: pastDue.bySchool[id]?.cents || 0,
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
    source: 'imported_payments+imported_shop_orders+manual_payments',
    scope,
    asOf,
    period: { id: period.id, from: period.from, through: period.through },
    tiles: {
      collected: { cents: collectedCents, todayCents, goalCents: 0, goalPct: null, tone: 'none' },
      salesTax: { cents: parts.taxCents },
      cardFees: { cents: parts.feeCents },
      stillExpected: {
        cents: comingCents, pastDueMembershipCents: 0, pastDueOtherCents: 0, rows: [],
        /** The bills behind it, the days they are due, and how many more wait for a person. Null for a day that is over. */
        count: coming ? coming.count : null, from: coming?.from ?? null, through: coming?.through ?? null, unsureCount: coming?.unsureCount ?? 0,
        /** Of the bills in count, the ones that were due before today and are not under Past due yet. */
        beforeCount: coming?.beforeCount ?? 0, beforeCents: coming?.beforeCents ?? 0,
      },
      pastDue: {
        cents: pastDue.cents,
        membershipCents: pastDue.cents,
        otherCents: 0,
        families: pastDue.families,
        count: pastDue.count,
        retryScheduled: 0,
        cardExpiring: 0,
        oldestDays: 0,
        rows: [],
        otherRows: [],
        /** Payments GymDesk could not collect and nothing later paid. Not in cents above: GymDesk is closed and nobody here is billed for them. */
        gymdesk: { cents: gymdesk.reduce((sum, row) => sum + row.amountCents, 0), count: gymdesk.length },
      },
      projected: {
        cents: collectedCents + comingCents,
        collectedCents,
        expectedCents: comingCents,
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
    categories: [...byKind].map(([key, cents]) => ({ id: key, label: key, cents })).sort((a, b) => b.cents - a.cents),
    months: monthRows.map(row => ({ key: row.month, collectedCents: row.cents })),
    charges: false,
    note: 'Collected is every payment once, GymDesk\u2019s and the CRM\u2019s, before sales tax and card fees and after refunds.',
  };
}
