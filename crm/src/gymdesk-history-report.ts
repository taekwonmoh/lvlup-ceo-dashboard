/**
 * How the GymDesk payment history in the CRM compares with GymDesk's own files. Read-only.
 *
 *   GET /v1/billing/gymdesk-history?locationId=            how far the history goes, per school
 *   GET /v1/billing/gymdesk-history?locationId=&detail=1   and what does not agree
 *
 * For an owner, or a manager who can see revenue, and only for schools they can see. Looking
 * up one payment is the search on /v1/billing/transactions.
 */
import { assertFinance, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { asDay } from './dates.ts';
import { CrmError } from './errors.ts';
import { differencesSql, latestLoads, monthsSql, noPaymentSql, notCoveredSql, unattachedSql } from './gymdesk-history-sql.ts';
import type { Queryable } from './payment-link.ts';
import { platformRoleOf } from './scope.ts';
import { assertSwitch } from './staff-access.ts';

export type HistoryMonth = {
  locationId: string; list: 'payments' | 'shop'; month: string; kind: 'paid' | 'refunded' | 'pending' | 'other';
  gymdeskCount: number; gymdeskCents: number; gymdeskRefundedCents: number; crmCount: number; crmCents: number; crmRefundedCents: number; same: boolean;
};

/** `earlier`: paid or refunded rows the CRM has from before `from`, so the file does not go back far enough. */
export type HistoryPart = { from: string | null; through: string; rows: number; notLoaded: number; earlier: number };

export type HistorySchool = {
  locationId: string;
  /** The last whole day everything GymDesk had is here. Null when part of it was never loaded. */
  completeThrough: string | null;
  payments: HistoryPart | null;
  shop: (HistoryPart & { missingList: 'direct' | 'online' | null }) | null;
};

export type HistoryReport = {
  months: HistoryMonth[];
  differences: Array<{ problem: 'gymdesk_only' | 'crm_only' | 'other_person' | 'different' | 'old_shop_row'; list: string; locationId: string; day: string; name: string; invoice: string; transactionId: string; status: string; cents: number; crmStatus: string | null; crmCents: number | null }>;
  differenceCount: number;
  unattached: Array<{ list: string; locationId: string; day: string; name: string; invoice: string; transactionId: string; status: string; cents: number }>;
  unattachedCount: number;
  noPayment: Array<{ memberId: string; locationId: string; name: string; status: string; familyPaid: boolean }>;
  noPaymentCount: number;
};

/** The most of one list a page shows. The counts are always whole. */
const MOST = 200;

export async function historySchools(db: Queryable, schools: string[]): Promise<HistorySchool[]> {
  const loads = (await db.query(`${latestLoads('$1::text[]')}`, [schools])).rows;
  const before = (await db.query(notCoveredSql('$1::text[]'), [schools])).rows;
  return schools.map(locationId => {
    const earlier = (list: 'payments' | 'shop') => Number(before.find(row => row.location_id === locationId && row.list === list)?.earlier || 0);
    const mine = loads.filter(row => row.location_id === locationId);
    const part = (rows: typeof mine) => ({
      from: rows.map(row => asDay(row.first_on)).filter((day): day is string => !!day).sort()[0] ?? null,
      through: rows.map(row => asDay(row.complete_through)!).sort()[0],
      rows: rows.reduce((sum, row) => sum + Number(row.row_count), 0),
      notLoaded: rows.reduce((sum, row) => sum + (row.not_loaded as unknown[]).length, 0),
    });
    const payments = mine.filter(row => row.source === 'payments');
    const whole = mine.filter(row => row.source === 'sales');
    const [direct, online] = ['sales_direct', 'sales_online'].map(source => mine.filter(row => row.source === source));
    const both = direct.length && online.length;
    // One file with every sale, or the two lists GymDesk keeps. Whichever reaches further.
    const pair = both ? part([...direct, ...online]) : null;
    const one = whole.length ? part(whole) : null;
    const shopRows = one && (!pair || one.through >= pair.through) ? one : pair ?? (direct.length || online.length ? part([...direct, ...online]) : null);
    const shop = shopRows ? { ...shopRows, earlier: earlier('shop'), missingList: one || both ? null : direct.length ? 'online' as const : 'direct' as const } : null;
    const paid = payments.length ? { ...part(payments), earlier: earlier('payments') } : null;
    const complete = paid && shop && !shop.missingList && !paid.notLoaded && !shop.notLoaded && !paid.earlier && !shop.earlier;
    return { locationId, completeThrough: complete ? [paid.through, shop.through].sort()[0] : null, payments: paid, shop };
  });
}

export async function historyReport(db: Queryable, schools: string[]): Promise<HistoryReport> {
  const list = '$1::text[]';
  const read = async (sql: string, order: string) => {
    const rows = (await db.query(`select q.*, count(*) over ()::int as every_one from (${sql}) q order by ${order} limit ${MOST}`, [schools])).rows;
    return { rows, count: rows.length ? Number(rows[0].every_one) : 0 };
  };
  const months = (await db.query(`${monthsSql(list)} order by location_id, list, month desc, kind`, [schools])).rows.map((row): HistoryMonth => {
    const n = (name: string) => Number(row[name]);
    return {
      locationId: String(row.location_id), list: row.list as HistoryMonth['list'], month: String(row.month), kind: row.kind as HistoryMonth['kind'],
      gymdeskCount: n('file_count'), gymdeskCents: n('file_cents'), gymdeskRefundedCents: n('file_refunded_cents'),
      crmCount: n('crm_count'), crmCents: n('crm_cents'), crmRefundedCents: n('crm_refunded_cents'),
      same: n('file_count') === n('crm_count') && n('file_cents') === n('crm_cents') && n('file_refunded_cents') === n('crm_refunded_cents'),
    };
  });
  const differences = await read(differencesSql(list), 'paid_on desc, person_name, invoice_ref');
  const unattached = await read(unattachedSql(list), 'paid_on desc, person_name, ref');
  const noPayment = await read(noPaymentSql(list), 'location_id, name, member_id');
  return {
    months,
    differences: differences.rows.map(row => ({
      problem: row.problem as HistoryReport['differences'][number]['problem'], list: String(row.list), locationId: String(row.location_id), day: asDay(row.paid_on)!, name: String(row.person_name || ''),
      invoice: String(row.invoice_ref || ''), transactionId: String(row.gateway_txn_ref || ''), status: String(row.status || ''), cents: Number(row.total_cents),
      crmStatus: row.crm_status == null ? null : String(row.crm_status), crmCents: row.crm_total_cents == null ? null : Number(row.crm_total_cents),
    })),
    differenceCount: differences.count,
    unattached: unattached.rows.map(row => ({
      list: String(row.list), locationId: String(row.location_id), day: asDay(row.paid_on)!, name: String(row.person_name || ''), invoice: String(row.ref || ''),
      transactionId: String(row.gateway_txn_ref || ''), status: String(row.status || ''), cents: Number(row.total_cents),
    })),
    unattachedCount: unattached.count,
    noPayment: noPayment.rows.map(row => ({
      memberId: String(row.member_id), locationId: String(row.location_id), name: String(row.name), status: String(row.status), familyPaid: row.family_paid === true,
    })),
    noPaymentCount: noPayment.count,
  };
}

export function isGymdeskHistoryPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'billing' && parts[2] === 'gymdesk-history' && parts.length === 3;
}

export async function handleGymdeskHistory(input: { actor: Actor | null; search: URLSearchParams; db: Queryable }): Promise<{ status: number; body: unknown }> {
  const { actor, search, db } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertFinance(actor);
  assertSwitch(actor, 'billing');
  if (['front_desk', 'coach', 'family'].includes(platformRoleOf(actor))) throw new CrmError(403, 'forbidden', 'Only an owner or a manager can check the GymDesk history.');
  const asked = search.get('locationId') || '';
  if (asked && !isLocationId(asked)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (asked && !canSeeLocation(actor, asked)) throw new CrmError(403, 'forbidden', 'That school is outside your schools.');
  const schools = asked ? [asked] : LOCATION_IDS.filter(id => canSeeLocation(actor, id));
  const body = { schools: await historySchools(db, schools), ...(search.get('detail') === '1' ? { report: await historyReport(db, schools) } : {}) };
  return { status: 200, body };
}
