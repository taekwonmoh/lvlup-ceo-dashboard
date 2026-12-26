/**
 * Live staff desk reads. Today, Vital Stats, class sessions, events, and leads
 * come from CRM PROD tables. Missing history is 0, never a sample figure.
 * Read-only. Nothing here charges, sends, or writes.
 */
import { ATTENDANCE_VISITS, ORDINARY_CLASS } from './attendance-days.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { canMarkCame } from './auto-checkin.ts';
import { canSeeRevenue } from './desk-vitals.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { chicagoToday } from './dates.ts';
import { upcomingBill } from './billing-price.ts';
import { CrmError } from './errors.ts';
import { isMadeUpEmail } from './email-send.ts';
import { schoolsTakingPayment, type CheckoutEnv } from './event-checkout.ts';
import { listFailedPayments } from './failed-payments.ts';
import { contactView, loadFamilyContacts } from './family-contacts.ts';
import { wantingReceipts } from './tuition-receipts.ts';
import { familyHoldsNowSql } from './family-hold-now.ts';
import { canSeeStatements } from './family-scope.ts';
import { attachPortalRanks } from './member-portal-rank.ts';
import { profileTop } from './profile-alerts.ts';
import { orderRevenueSql, shopRowCountsSql } from './gymdesk-orders.ts';
import { importedCentsSql, importedInLedgerSql, importedPaidSql } from './payments-ledger.ts';
import { maySetPrice, membershipLifecycleEnabled, type MembershipLifecycleEnv } from './membership-lifecycle.ts';
import type { RecurringBillingEnv } from './daily-recurring-billing.ts';
import type { SqlPool } from './query.ts';
import type { RefundEnv } from './refund-access.ts';
import { canEnroll, canSeeFamilyHolds, platformRoleOf } from './scope.ts';
import { BILLED_FIRST } from './store.ts';
import { listTransactions } from './transactions.ts';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PAID_ONLY = `lower(coalesce(status, '')) = 'paid'`;
// Vital Stats Revenue is what was really paid, before tax and the card fee. For
// imported_payments that comes from total_cents, because amount_cents there is the
// list price before discounts. The shop export's amount_cents is already the sale.
// Paid imported_payments stay in: memberships, bookings/events, casual/misc.
// Skipped invoices, referral rewards, unpaid, canceled, fully refunded, declined,
// void, pending, scheduled, and overdue rows stay out (status is not paid, or
// kind names a skip / referral). Shop-kind payment rows stay out here because
// the same sale is counted from imported_pro_shop_sales, or from the full order that
// replaced it.
const PAYMENT_REVENUE = `${importedPaidSql('imported_payments')}
        and lower(coalesce(kind, '')) not like '%referral%'
        and lower(coalesce(kind, '')) not like '%skip%'
        and lower(coalesce(kind, '')) not in ('retail', 'proshop', 'pro shop', 'pro_shop', 'shop')`;

/** GymDesk shop sales, each one once, at what was paid before tax and the card fee. */
const SHOP_SALES = `
  select s.location_id, s.sold_on, s.amount_cents, s.status from imported_pro_shop_sales s where ${shopRowCountsSql('s')}
  union all
  select o.location_id, o.sold_on, ${importedCentsSql('o')}, 'paid' from imported_shop_orders o where ${importedPaidSql('o')} and ${orderRevenueSql('o')}`;

export function isDeskLivePath(method: string, parts: string[]): boolean {
  if (method !== 'GET' || parts[0] !== 'v1') return false;
  if (parts[1] === 'desk' && parts.length === 3 && (parts[2] === 'today' || parts[2] === 'events' || parts[2] === 'leads')) return true;
  if (parts[1] === 'desk' && parts[2] === 'members' && parts.length === 4) return true;
  if (parts[1] === 'schedule' && parts[2] === 'sessions' && (parts.length === 3 || (parts.length === 5 && parts[4] === 'roster'))) return true;
  return false;
}

function missingSchema(err: unknown): boolean {
  const pg = err as { code?: string };
  return pg.code === '42P01' || pg.code === '42703';
}

function schoolScope(actor: Actor, locationId?: string | null): string[] | null {
  const requested = String(locationId || '').trim();
  if (requested && requested !== 'all') {
    if (!isLocationId(requested) || !canSeeLocation(actor, requested)) {
      throw new CrmError(404, 'not_found', 'Not found.');
    }
    return [requested];
  }
  if (actor.role === 'admin' && actor.locationIds.length === 0) return null;
  return actor.locationIds;
}

function monthWindow(asOf: string): { start: string; nextStart: string } {
  const [y, m] = asOf.split('-').map(Number);
  const start = `${y}-${String(m).padStart(2, '0')}-01`;
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  const nextStart = `${ny}-${String(nm).padStart(2, '0')}-01`;
  return { start, nextStart };
}

function addMonths(isoMonthStart: string, delta: number): string {
  const [y, m] = isoMonthStart.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

function monthKeys(asOf: string, count: number): string[] {
  const start = monthWindow(asOf).start;
  const keys: string[] = [];
  for (let i = count - 1; i >= 0; i--) keys.push(addMonths(start, -i).slice(0, 7));
  return keys;
}

function monthEnd(ym: string): string {
  const [y, m] = ym.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m, 0));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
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

function distinct(values: unknown[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    const text = String(value ?? '').trim();
    if (text && !out.some(seen => seen.toLowerCase() === text.toLowerCase())) out.push(text);
  }
  return out;
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function dayOf(value: unknown): string {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  return String(value || '').slice(0, 10);
}

function stamp(value: unknown): string | null {
  if (!value) return null;
  const at = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

function addMaps(into: Map<string, number>, rows: Record<string, unknown>[], key = 'month', value = 'n') {
  for (const row of rows) {
    const month = String(row[key] || '');
    if (!month) continue;
    into.set(month, (into.get(month) || 0) + num(row[value]));
  }
}

/** Reconstruct month-end active counts from today's headcount. */
export function reconstructActiveMonths(
  currentActive: number,
  months: string[],
  enrolledByMonth: Map<string, number>,
  canceledByMonth: Map<string, number>,
): number[] {
  const active = new Array<number>(months.length).fill(0);
  if (!months.length) return active;
  active[months.length - 1] = Math.max(0, currentActive);
  for (let i = months.length - 2; i >= 0; i--) {
    const next = months[i + 1];
    const nextActive = active[i + 1];
    const enrolled = enrolledByMonth.get(next) || 0;
    const cancels = canceledByMonth.get(next) || 0;
    active[i] = Math.max(0, nextActive + cancels - enrolled);
  }
  return active;
}

export function attritionPct(cancels: number, activeStudents: number): number {
  const base = activeStudents + cancels;
  return base > 0 ? Math.round((cancels / base) * 1000) / 10 : 0;
}

async function revenueCents(pool: SqlPool, scope: string[] | null, start: string, end: string, asOf: string): Promise<number> {
  const imported = await safeQuery(
    pool,
    `select coalesce(sum(${importedCentsSql('imported_payments')}), 0)::bigint as cents
       from imported_payments
      where ($1::text[] is null or location_id = any ($1::text[]))
        and paid_on >= $2::date and paid_on < $3::date
        and paid_on <= $4::date
        and ${PAYMENT_REVENUE}
        and not ${importedInLedgerSql('imported_payments')}`,
    [scope, start, end, asOf],
  );
  // GymDesk pro shop sales are a separate export from payment history. A full order
  // stands for the older rows it replaced.
  // Native pro_shop_orders stay out: they are preview rows with charged=false.
  const shop = await safeQuery(
    pool,
    `select coalesce(sum(amount_cents), 0)::bigint as cents
       from (${SHOP_SALES}) shop_sales
      where ($1::text[] is null or location_id = any ($1::text[]))
        and sold_on >= $2::date and sold_on < $3::date
        and sold_on <= $4::date
        and ${PAID_ONLY}`,
    [scope, start, end, asOf],
  );
  // Live CRM charges stay in. They are native collections, not a mirror of
  // imported_payments, and shadow invoices are already excluded.
  const live = await safeQuery(
    pool,
    `select coalesce(sum(c.amount_cents), 0)::bigint as cents
       from charges c
       join invoices i on i.id = c.invoice_id
      where c.status = 'approved'
        and i.shadow = false
        and ($1::text[] is null or i.location_id = any ($1::text[]))
        and (c.created_at at time zone 'America/Chicago')::date >= $2::date
        and (c.created_at at time zone 'America/Chicago')::date < $3::date
        and (c.created_at at time zone 'America/Chicago')::date <= $4::date`,
    [scope, start, end, asOf],
  );
  // Payments the CRM took: cash, checks, and card charges. Refund rows are negative.
  // Same base as above, before tax and fees.
  const manual = await safeQuery(
    pool,
    `select coalesce(sum(amount_cents), 0)::bigint as cents
       from manual_payments
      where ($1::text[] is null or location_id = any ($1::text[]))
        and paid_on >= $2::date and paid_on < $3::date
        and paid_on <= $4::date
        and ${PAID_ONLY}`,
    [scope, start, end, asOf],
  );
  return num(imported[0]?.cents) + num(shop[0]?.cents) + num(live[0]?.cents) + num(manual[0]?.cents);
}

async function headcount(pool: SqlPool, scope: string[] | null): Promise<number> {
  const rows = await safeQuery(
    pool,
    `select count(distinct mm.member_id)::int as headcount
       from memberships m
       join membership_members mm on mm.membership_id = m.id
      where m.status in ('active', 'past_due')
        and ($1::text[] is null or m.location_id = any ($1::text[]))`,
    [scope],
  );
  return num(rows[0]?.headcount);
}

async function countWhere(pool: SqlPool, sql: string, params: unknown[]): Promise<number> {
  const rows = await safeQuery(pool, sql, params);
  return num(rows[0]?.n);
}

export async function deskToday(pool: SqlPool, actor: Actor | null, search: URLSearchParams): Promise<{ status: number; body: unknown }> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const asOf = DATE_RE.test(search.get('asOf') || '') ? String(search.get('asOf')) : chicagoToday();
  const scope = schoolScope(actor, search.get('locationId'));
  const window = monthWindow(asOf);
  const showRevenue = canSeeRevenue(actor);
  const showBilling = !actor.access || actor.access.billing === true;
  const weekStart = asOf;

  const [
    members,
    revenue,
    classesToday,
    attendanceToday,
    recentCheckins,
    leadCount,
    importedLeadCount,
    trialsThisWeek,
    importedTrialsThisWeek,
    failedPayments,
  ] = await Promise.all([
    headcount(pool, scope),
    showRevenue ? revenueCents(pool, scope, window.start, window.nextStart, asOf) : Promise.resolve(null),
    countWhere(
      pool,
      `select count(*)::int as n from class_sessions
        where status = 'scheduled'
          and ($1::text[] is null or location_id = any ($1::text[]))
          and (starts_at at time zone 'America/Chicago')::date = $2::date`,
      [scope, asOf],
    ),
    countWhere(
      pool,
      `select count(distinct v.member_id)::int as n from ${ATTENDANCE_VISITS} v
        where v.on_day = $2::date
          and ($1::text[] is null or v.location_id = any ($1::text[]))`,
      [scope, asOf],
    ),
    safeQuery(
      pool,
      `select * from (
         select distinct on (v.member_id, v.on_day)
                v.member_id, v.on_day as checkin_on, v.class_name, v.location_id, v.at, v.source, m.first_name, m.last_name
           from ${ATTENDANCE_VISITS} v
           join members m on m.id = v.member_id
          where v.on_day = $2::date
            and ($1::text[] is null or v.location_id = any ($1::text[]))
          order by v.member_id, v.on_day, v.at desc nulls last
       ) visits
        order by at desc nulls last, first_name`,
      [scope, asOf],
    ),
    countWhere(
      pool,
      `select count(*)::int as n from leads
        where pipeline_status = 'new'
          and ($1::text[] is null or location_id = any ($1::text[]))`,
      [scope],
    ),
    countWhere(
      pool,
      `select count(*)::int as n from imported_leads
        where ($1::text[] is null or location_id = any ($1::text[]))`,
      [scope],
    ),
    countWhere(
      pool,
      `select count(*)::int as n from leads
        where pipeline_status in ('trial_booked', 'trial_attended')
          and ($1::text[] is null or location_id = any ($1::text[]))
          and coalesce(trial_on, (created_at at time zone 'America/Chicago')::date) >= ($2::date - 6)
          and coalesce(trial_on, (created_at at time zone 'America/Chicago')::date) <= $2::date`,
      [scope, weekStart],
    ),
    countWhere(
      pool,
      `select count(*)::int as n from imported_leads
        where trial_on is not null
          and ($1::text[] is null or location_id = any ($1::text[]))
          and trial_on >= ($2::date - 6)
          and trial_on <= $2::date`,
      [scope, weekStart],
    ),
    // How many families, never how much. Null, drawn as a dash, when this cannot be read. Left out for a login without billing.
    showBilling
      ? listFailedPayments(pool, {}, scope || [...LOCATION_IDS], new Date()).then(list => ({ families: list.families, declined: list.declinedFamilies, expired: list.expiredFamilies }), () => null)
      : undefined,
  ]);

  const months = monthKeys(asOf, 12);
  const trendStart = months[0] + '-01';
  const trendEnd = window.nextStart;
  const revenueByMonth = showRevenue
    ? await safeQuery(
      pool,
      `select to_char(paid_on, 'YYYY-MM') as month, coalesce(sum(${importedCentsSql('imported_payments')}), 0)::bigint as cents
         from imported_payments
        where ($1::text[] is null or location_id = any ($1::text[]))
          and paid_on >= $2::date and paid_on < $3::date
          and paid_on <= $4::date
          and ${PAYMENT_REVENUE}
        and not ${importedInLedgerSql('imported_payments')}
        group by 1`,
      [scope, trendStart, trendEnd, asOf],
    )
    : [];
  const shopByMonth = showRevenue
    ? await safeQuery(
      pool,
      `select to_char(sold_on, 'YYYY-MM') as month, coalesce(sum(amount_cents), 0)::bigint as cents
         from (${SHOP_SALES}) shop_sales
        where ($1::text[] is null or location_id = any ($1::text[]))
          and sold_on >= $2::date and sold_on < $3::date
          and sold_on <= $4::date
          and ${PAID_ONLY}
        group by 1`,
      [scope, trendStart, trendEnd, asOf],
    )
    : [];
  const ledgerByMonth = showRevenue
    ? await safeQuery(
      pool,
      `select to_char(paid_on, 'YYYY-MM') as month, coalesce(sum(amount_cents), 0)::bigint as cents
         from manual_payments
        where ($1::text[] is null or location_id = any ($1::text[]))
          and paid_on >= $2::date and paid_on < $3::date
          and paid_on <= $4::date
          and ${PAID_ONLY}
        group by 1`,
      [scope, trendStart, trendEnd, asOf],
    )
    : [];
  const liveByMonth = showRevenue
    ? await safeQuery(
      pool,
      `select to_char((c.created_at at time zone 'America/Chicago'), 'YYYY-MM') as month,
              coalesce(sum(c.amount_cents), 0)::bigint as cents
         from charges c
         join invoices i on i.id = c.invoice_id
        where c.status = 'approved'
          and i.shadow = false
          and ($1::text[] is null or i.location_id = any ($1::text[]))
          and (c.created_at at time zone 'America/Chicago')::date >= $2::date
          and (c.created_at at time zone 'America/Chicago')::date < $3::date
          and (c.created_at at time zone 'America/Chicago')::date <= $4::date
        group by 1`,
      [scope, trendStart, trendEnd, asOf],
    )
    : [];
  const enrolledByMonth = await safeQuery(
    pool,
    `select to_char(ms.started_on, 'YYYY-MM') as month, count(distinct mm.member_id)::int as n
       from memberships ms
       join membership_members mm on mm.membership_id = ms.id
      where ($1::text[] is null or ms.location_id = any ($1::text[]))
        and ms.started_on >= $2::date and ms.started_on < $3::date
        and ms.started_on <= $4::date
      group by 1`,
    [scope, trendStart, trendEnd, asOf],
  );
  const canceledMembers = await safeQuery(
    pool,
    `select to_char(canceled_on, 'YYYY-MM') as month, count(*)::int as n
       from members
      where canceled_on is not null
        and ($1::text[] is null or location_id = any ($1::text[]))
        and canceled_on >= $2::date and canceled_on < $3::date
        and canceled_on <= $4::date
      group by 1`,
    [scope, trendStart, trendEnd, asOf],
  );
  const canceledFormer = await safeQuery(
    pool,
    `select to_char(f.canceled_on, 'YYYY-MM') as month, count(*)::int as n
       from imported_former_members f
      where f.canceled_on is not null
        and ($1::text[] is null or f.location_id = any ($1::text[]))
        and f.canceled_on >= $2::date and f.canceled_on < $3::date
        and f.canceled_on <= $4::date
        and not exists (
          select 1
            from members m
            join membership_members mm on mm.member_id = m.id
            join memberships ms on ms.id = mm.membership_id
           where ms.gymdesk_member_id = f.gymdesk_member_id
             and m.location_id = f.location_id
             and m.canceled_on is not null
        )
      group by 1`,
    [scope, trendStart, trendEnd, asOf],
  );
  const trialsLive = await safeQuery(
    pool,
    `select to_char(coalesce(trial_on, (created_at at time zone 'America/Chicago')::date), 'YYYY-MM') as month, count(*)::int as n,
            count(*) filter (where pipeline_status = 'converted')::int as joined
       from leads
      where pipeline_status in ('trial_booked', 'trial_attended', 'converted')
        and ($1::text[] is null or location_id = any ($1::text[]))
        and coalesce(trial_on, (created_at at time zone 'America/Chicago')::date) >= $2::date
        and coalesce(trial_on, (created_at at time zone 'America/Chicago')::date) < $3::date
        and coalesce(trial_on, (created_at at time zone 'America/Chicago')::date) <= $4::date
      group by 1`,
    [scope, trendStart, trendEnd, asOf],
  );
  const trialsImported = await safeQuery(
    pool,
    `select to_char(coalesce(trial_on, joined_on), 'YYYY-MM') as month, count(*)::int as n,
            count(*) filter (where status = 'converted')::int as joined
       from imported_leads
      where coalesce(trial_on, joined_on) is not null
        and ($1::text[] is null or location_id = any ($1::text[]))
        and coalesce(trial_on, joined_on) >= $2::date
        and coalesce(trial_on, joined_on) < $3::date
        and coalesce(trial_on, joined_on) <= $4::date
      group by 1`,
    [scope, trendStart, trendEnd, asOf],
  );
  const leadsLiveByMonth = await safeQuery(
    pool,
    `select to_char((created_at at time zone 'America/Chicago')::date, 'YYYY-MM') as month, count(*)::int as n
       from leads
      where ($1::text[] is null or location_id = any ($1::text[]))
        and (created_at at time zone 'America/Chicago')::date >= $2::date and (created_at at time zone 'America/Chicago')::date < $3::date
        and (created_at at time zone 'America/Chicago')::date <= $4::date
      group by 1`,
    [scope, trendStart, trendEnd, asOf],
  );
  const leadsImportedByMonth = await safeQuery(
    pool,
    `select to_char(coalesce(joined_on, trial_on), 'YYYY-MM') as month, count(*)::int as n
       from imported_leads
      where coalesce(joined_on, trial_on) is not null
        and ($1::text[] is null or location_id = any ($1::text[]))
        and coalesce(joined_on, trial_on) >= $2::date
        and coalesce(joined_on, trial_on) < $3::date
        and coalesce(joined_on, trial_on) <= $4::date
      group by 1`,
    [scope, trendStart, trendEnd, asOf],
  );

  const revenueMap = new Map<string, number>();
  for (const row of revenueByMonth) revenueMap.set(String(row.month), num(row.cents));
  for (const row of shopByMonth) revenueMap.set(String(row.month), (revenueMap.get(String(row.month)) || 0) + num(row.cents));
  for (const row of ledgerByMonth) revenueMap.set(String(row.month), (revenueMap.get(String(row.month)) || 0) + num(row.cents));
  for (const row of liveByMonth) revenueMap.set(String(row.month), (revenueMap.get(String(row.month)) || 0) + num(row.cents));
  const enrolledMap = new Map<string, number>();
  addMaps(enrolledMap, enrolledByMonth);
  const canceledMap = new Map<string, number>();
  addMaps(canceledMap, canceledMembers);
  addMaps(canceledMap, canceledFormer);
  const trialsMap = new Map<string, number>();
  addMaps(trialsMap, trialsLive);
  addMaps(trialsMap, trialsImported);
  /** Of the month's trials, the ones who joined. New members include brothers, sisters, and people who never had a trial. */
  const joinedMap = new Map<string, number>();
  for (const row of [...trialsLive, ...trialsImported]) joinedMap.set(String(row.month), (joinedMap.get(String(row.month)) || 0) + num(row.joined));
  const leadsMap = new Map<string, number>();
  addMaps(leadsMap, leadsLiveByMonth);
  addMaps(leadsMap, leadsImportedByMonth);

  const activeSeries = reconstructActiveMonths(members, months, enrolledMap, canceledMap);
  const series = months.map((key, index) => {
    const newEnrollments = enrolledMap.get(key) || 0;
    const cancels = canceledMap.get(key) || 0;
    const trials = trialsMap.get(key) || 0;
    const leads = leadsMap.get(key) || 0;
    const activeStudents = activeSeries[index] || 0;
    return {
      key,
      label: key.slice(5),
      activeStudents,
      revenueCents: revenueMap.get(key) || 0,
      newEnrollments,
      cancels,
      trials,
      leads,
      attritionPct: attritionPct(cancels, activeStudents),
      conversionPct: trials > 0 ? Math.round(((joinedMap.get(key) || 0) / trials) * 1000) / 10 : 0,
    };
  });

  const schools = await safeQuery(
    pool,
    `select m.location_id, count(distinct mm.member_id)::int as members
       from memberships m
       join membership_members mm on mm.membership_id = m.id
      where m.status in ('active', 'past_due')
        and ($1::text[] is null or m.location_id = any ($1::text[]))
      group by m.location_id
      order by m.location_id`,
    [scope],
  );

  return {
    status: 200,
    body: {
      enabled: true,
      source: 'crm',
      sample: false,
      live: true,
      asOf,
      month: window.start.slice(0, 7),
      revenueCents: revenue,
      headcount: members,
      classesToday,
      attendanceToday,
      trialsThisWeek: trialsThisWeek + importedTrialsThisWeek,
      leads: leadCount + importedLeadCount,
      failedPayments: failedPayments && failedPayments.families,
      /** Of those, whose card or bank account was tried and said no, and who has only expired cards. */
      failedDeclined: failedPayments?.declined,
      failedExpired: failedPayments?.expired,
      recentCheckins: recentCheckins.map(row => ({
        memberId: String(row.member_id || ''),
        date: dayOf(row.checkin_on),
        at: stamp(row.at),
        bySystem: row.source === 'system',
        className: row.class_name ? String(row.class_name) : '',
        locationId: String(row.location_id || ''),
        firstName: String(row.first_name || ''),
        lastName: String(row.last_name || ''),
      })),
      schools: schools.map(row => ({
        locationId: String(row.location_id),
        members: num(row.members),
      })),
      months: series,
      charges: false,
    },
  };
}

function sessionRange(search: URLSearchParams, asOf: string): { from: string; through: string } {
  const from = DATE_RE.test(search.get('from') || '') ? String(search.get('from')) : asOf;
  const throughRaw = search.get('through') || search.get('to') || '';
  const through = DATE_RE.test(throughRaw) ? throughRaw : from;
  return { from, through };
}

export async function deskSessions(pool: SqlPool, actor: Actor | null, search: URLSearchParams): Promise<{ status: number; body: unknown }> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const asOf = DATE_RE.test(search.get('asOf') || '') ? String(search.get('asOf')) : chicagoToday();
  const range = sessionRange(search, asOf);
  const scope = schoolScope(actor, search.get('locationId'));
  const rows = await safeQuery(
    pool,
    `select cs.id, cs.location_id, cs.title, cs.starts_at, cs.ends_at, cs.capacity, cs.status,
            cs.template_id, cs.cancel_reason, cs.substitute_instructor, cs.age_min, cs.age_max,
            coalesce(cs.substitute_instructor, ct.instructor) as instructor,
            (select count(*)::int from bookings b
              where b.session_id = cs.id and coalesce(b.status, 'booked') = 'booked') as booked,
            (select count(*)::int from bookings b
              where b.session_id = cs.id and b.status = 'waitlist') as waitlisted,
            -- Who is in, for today only. The same rule as the class list: in this class, or in today with no class named.
            case when (cs.starts_at at time zone 'America/Chicago')::date = $4::date then
              (select count(*)::int from bookings b where b.session_id = cs.id and coalesce(b.status, 'booked') = 'booked' and (
                exists (select 1 from checkins c where c.member_id = b.member_id and (c.class_session_id = cs.id
                  or (c.class_session_id is null and c.checkin_on = (cs.starts_at at time zone 'America/Chicago')::date)))
                or exists (select 1 from attendance a where a.member_id = b.member_id and a.session_id = cs.id and a.status in ('present', 'late')))) end as checked_in
       from class_sessions cs
       left join class_templates ct on ct.id = cs.template_id
      where ($1::text[] is null or cs.location_id = any ($1::text[]))
        and (cs.starts_at at time zone 'America/Chicago')::date >= $2::date
        and (cs.starts_at at time zone 'America/Chicago')::date <= $3::date
      order by cs.starts_at, cs.title`,
    [scope, range.from, range.through, chicagoToday()],
  );
  const sessions = rows.map(row => {
    const starts = row.starts_at instanceof Date ? row.starts_at : new Date(String(row.starts_at));
    const ends = row.ends_at instanceof Date ? row.ends_at : new Date(String(row.ends_at));
    const chicago = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Chicago',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(starts);
    const part = (type: string) => chicago.find(item => item.type === type)?.value || '';
    const date = `${part('year')}-${part('month')}-${part('day')}`;
    const time = `${part('hour')}:${part('minute')}`;
    const dur = Number.isNaN(starts.getTime()) || Number.isNaN(ends.getTime())
      ? 50
      : Math.max(1, Math.round((ends.getTime() - starts.getTime()) / 60000));
    return {
      id: String(row.id),
      locationId: String(row.location_id),
      title: String(row.title || ''),
      date,
      time,
      dur,
      capacity: num(row.capacity),
      booked: num(row.booked),
      waitlisted: num(row.waitlisted),
      ...(row.checked_in == null ? {} : { checkedIn: num(row.checked_in) }),
      status: String(row.status || 'scheduled'),
      instructor: row.instructor ? String(row.instructor) : '',
      substitute: row.substitute_instructor ? String(row.substitute_instructor) : '',
      cancelReason: row.cancel_reason ? String(row.cancel_reason) : '',
      templateId: row.template_id ? String(row.template_id) : '',
      ageMin: row.age_min == null ? null : num(row.age_min),
      ageMax: row.age_max == null ? null : num(row.age_max),
      program: String(row.location_id).startsWith('goninja') ? 'Go Ninja' : 'Taekwondo',
    };
  });
  return { status: 200, body: { sessions, from: range.from, through: range.through, charges: false, sample: false } };
}

export async function deskSessionRoster(pool: SqlPool, actor: Actor | null, sessionId: string): Promise<{ status: number; body: unknown }> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const session = await safeQuery(pool, `select s.id, s.location_id, s.title, (s.starts_at at time zone 'America/Chicago')::date::text as on_day,
            s.starts_at <= now() and s.status = 'scheduled' and ${ORDINARY_CLASS} as can_mark
       from class_sessions s where s.id = $1`, [sessionId]);
  if (!session[0]) throw new CrmError(404, 'not_found', 'Not found.');
  const locationId = String(session[0].location_id);
  if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  const rows = await safeQuery(
    pool,
    `select b.id, b.status, b.kind, b.member_id,
            coalesce(
              (select max(c.checked_in_at) from checkins c where c.member_id = b.member_id and c.class_session_id = b.session_id),
              (select max(c.checked_in_at) from checkins c where c.member_id = b.member_id and c.class_session_id is null
                 and c.checkin_on = (cs.starts_at at time zone 'America/Chicago')::date)) as checked_in_at,
            (select a.status from attendance a where a.member_id = b.member_id and a.session_id = b.session_id limit 1) as attendance,
            (select c.source from checkins c where c.member_id = b.member_id and c.class_session_id = b.session_id limit 1) as class_checkin,
            b.auto_checkin_note,
            coalesce(m.first_name, l.child_name, l.first_name, '') as first_name,
            coalesce(m.last_name, l.last_name, '') as last_name
       from bookings b
       join class_sessions cs on cs.id = b.session_id
       left join members m on m.id = b.member_id
       left join leads l on l.id = b.lead_id
      where b.session_id = $1
        and coalesce(b.status, 'booked') <> 'cancelled'
        -- Marked "Did not come", then booked in again: only the newer reservation is shown.
        and not (b.status = 'no_show' and exists (
          select 1 from bookings o where o.session_id = b.session_id and o.member_id = b.member_id and o.id <> b.id and o.status in ('booked', 'waitlist')))
      order by first_name, last_name`,
    [sessionId],
  );
  return {
    status: 200,
    body: {
      sessionId,
      locationId,
      title: String(session[0].title || ''),
      // Class has started and this person may still say who came.
      canMark: session[0].can_mark === true && canMarkCame(actor, String(session[0].on_day)),
      roster: rows.map(row => ({
        id: String(row.id),
        status: String(row.status || 'booked'),
        kind: String(row.kind || 'member'),
        memberId: row.member_id ? String(row.member_id) : '',
        checkedInAt: stamp(row.checked_in_at),
        attendance: row.attendance ? String(row.attendance) : '',
        bySystem: row.class_checkin === 'system',
        inThisClass: Boolean(row.class_checkin) || ['present', 'late'].includes(String(row.attendance)),
        notInBecause: row.auto_checkin_note ? String(row.auto_checkin_note) : '',
        firstName: String(row.first_name || ''),
        lastName: String(row.last_name || ''),
      })),
      charges: false,
    },
  };
}

export async function deskEvents(pool: SqlPool, actor: Actor | null, search: URLSearchParams, env?: CheckoutEnv): Promise<{ status: number; body: unknown }> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const scope = schoolScope(actor, search.get('locationId'));
  const eventSelect = `id, location_id, name, event_type, starts_on, ends_on, start_time, end_time,
            description, brand, capacity, price_cents, member_price_cents, non_member_price_cents,
            photo_url, featured, hidden_from_students, spots_display, rank_advancement, tournament,
            slug, published, registered, all_schools, show_in_lvlup_member_portal,
            (select json_agg(json_build_object('id', t.id, 'name', t.name, 'amountCents', t.amount_cents, 'memberOnly', t.member_only, 'capacity', t.capacity) order by t.sort, t.name)
               from event_price_tiers t where t.event_id = events.id and t.active) as tiers`;
  const eventWhere = `from events
      where ($1::text[] is null or location_id = any ($1::text[]) or all_schools = true or location_id is null)
      order by featured desc, starts_on nulls last, name`;
  let rows: Record<string, unknown>[] = [];
  try {
    const found = await pool.query(`select ${eventSelect}, instructor_id ${eventWhere}`, [scope]);
    rows = found.rows;
  } catch (err) {
    if (!missingSchema(err)) throw err;
    rows = await safeQuery(pool, `select ${eventSelect} ${eventWhere}`, [scope]);
  }
  const events = rows
    .filter(row => {
      if (!scope) return true;
      if (row.all_schools === true || row.location_id == null) return true;
      return scope.includes(String(row.location_id));
    })
    .map(row => ({
      id: String(row.id),
      title: String(row.name || ''),
      name: String(row.name || ''),
      type: String(row.event_type || 'other'),
      eventType: String(row.event_type || 'other'),
      date: dayOf(row.starts_on),
      endDate: dayOf(row.ends_on) || dayOf(row.starts_on),
      time: row.start_time ? String(row.start_time).slice(0, 5) : '',
      endTime: row.end_time ? String(row.end_time).slice(0, 5) : '',
      locationId: row.location_id ? String(row.location_id) : '',
      brand: row.brand ? String(row.brand) : '',
      blurb: row.description ? String(row.description) : '',
      capacity: row.capacity == null ? null : num(row.capacity),
      registered: num(row.registered),
      memberPriceCents: num(row.member_price_cents ?? row.price_cents),
      nonMemberPriceCents: num(row.non_member_price_cents ?? row.price_cents),
      photo: row.photo_url ? String(row.photo_url) : '',
      photoUrl: row.photo_url ? String(row.photo_url) : '',
      featured: row.featured === true,
      hiddenFromStudents: row.hidden_from_students === true,
      rankAdvancement: row.rank_advancement === true,
      tournament: row.tournament === true,
      slug: row.slug ? String(row.slug) : '',
      published: row.published === true,
      showInLvlupMemberPortal: row.show_in_lvlup_member_portal === true,
      tiers: Array.isArray(row.tiers) ? row.tiers : [],
      allSchools: row.all_schools === true || row.location_id == null,
      instructorId: row.instructor_id == null || row.instructor_id === '' ? null : String(row.instructor_id),
    }));
  // So the event editor says how families pay at that school.
  const paying = await schoolsTakingPayment(pool, env).catch(err => {
    if (missingSchema(err)) return new Set<string>();
    throw err;
  });
  return { status: 200, body: { events, payOnlineSchools: [...paying].filter(school => !scope || scope.includes(school)), persisted: true, charges: false, sample: false } };
}

function pageInt(raw: string | null, fallback: number, max: number): number {
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(max, Math.floor(n));
}

export async function deskLeads(pool: SqlPool, actor: Actor | null, search: URLSearchParams): Promise<{ status: number; body: unknown }> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const scope = schoolScope(actor, search.get('locationId'));
  const q = String(search.get('q') || '').trim().toLowerCase();
  const limit = Math.max(1, pageInt(search.get('limit'), 50, 200));
  const offset = pageInt(search.get('offset'), 0, 20000);
  const like = q ? '%' + q.replace(/[%_]/g, '') + '%' : null;

  const liveCount = await countWhere(
    pool,
    `select count(*)::int as n from leads
      where ($1::text[] is null or location_id = any ($1::text[]))
        and ($2::text is null or lower(coalesce(child_name, '') || ' ' || coalesce(first_name, '') || ' ' || coalesce(last_name, '')) like $2)`,
    [scope, like],
  );
  const importedCount = await countWhere(
    pool,
    `select count(*)::int as n from imported_leads
      where ($1::text[] is null or location_id = any ($1::text[]))
        and ($2::text is null or lower(coalesce(child_name, '')) like $2)`,
    [scope, like],
  );

  const fetchCount = Math.min(400, limit + offset);
  const live = await safeQuery(
    pool,
    `select id, location_id, pipeline_status, child_name, first_name, last_name, source, trial_on, created_at,
            coalesce(trial_on, (created_at at time zone 'America/Chicago')::date) as sort_on
       from leads
      where ($1::text[] is null or location_id = any ($1::text[]))
        and ($2::text is null or lower(coalesce(child_name, '') || ' ' || coalesce(first_name, '') || ' ' || coalesce(last_name, '')) like $2)
      order by coalesce(trial_on, (created_at at time zone 'America/Chicago')::date) desc nulls last, created_at desc
      limit $3`,
    [scope, like, fetchCount],
  );
  const imported = await safeQuery(
    pool,
    `select gymdesk_lead_id, location_id, child_name, source, status, trial_on, joined_on, imported_at,
            coalesce(joined_on, trial_on, (imported_at at time zone 'America/Chicago')::date) as sort_on
       from imported_leads
      where ($1::text[] is null or location_id = any ($1::text[]))
        and ($2::text is null or lower(coalesce(child_name, '')) like $2)
      order by coalesce(joined_on, trial_on, (imported_at at time zone 'America/Chicago')::date) desc nulls last
      limit $3`,
    [scope, like, fetchCount],
  );

  const merged = [
    ...live.map(row => ({
      id: String(row.id),
      sourceKind: 'lead',
      locationId: String(row.location_id),
      status: String(row.pipeline_status || 'new'),
      first: String(row.child_name || row.first_name || 'Lead'),
      last: String(row.last_name || ''),
      source: String(row.source || ''),
      trialOn: row.trial_on ? dayOf(row.trial_on) : null,
      joinedOn: null as string | null,
      sortOn: dayOf(row.sort_on),
    })),
    ...imported.map(row => ({
      id: 'imported-' + String(row.location_id) + '-' + String(row.gymdesk_lead_id),
      sourceKind: 'imported',
      locationId: String(row.location_id),
      status: String(row.status || 'new'),
      first: String(row.child_name || 'Lead'),
      last: '',
      source: String(row.source || ''),
      trialOn: row.trial_on ? dayOf(row.trial_on) : null,
      joinedOn: row.joined_on ? dayOf(row.joined_on) : null,
      sortOn: dayOf(row.sort_on),
    })),
  ].sort((a, b) => String(b.sortOn || '').localeCompare(String(a.sortOn || '')));

  const page = merged.slice(offset, offset + limit).map(({ sortOn, ...row }) => row);
  return {
    status: 200,
    body: {
      leads: page,
      total: liveCount + importedCount,
      limit,
      offset,
      charges: false,
      sample: false,
    },
  };
}

export async function deskMemberProfile(pool: SqlPool, actor: Actor | null, memberId: string, env: RefundEnv & MembershipLifecycleEnv = {}): Promise<{ status: number; body: unknown }> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const members = await safeQuery(
    pool,
    `select m.id, m.family_id, m.location_id, m.first_name, m.last_name, m.status,
            m.preferred_name, m.birth_date::text as birth_date, m.gender, m.email, m.rank_label, m.program_label,
            m.belt_size, m.uniform_size, m.medical_notes, m.restrictions, m.ata_membership_number,
            m.address_line1, m.address_city, m.address_region, m.address_postal,
            m.started_on::text as started_on, m.hold_reason, m.hold_resume_on::text as hold_resume_on,
            m.cancel_reason, m.canceled_on::text as canceled_on
       from members m
      where m.id = $1`,
    [memberId],
  );
  if (!members[0]) throw new CrmError(404, 'not_found', 'Not found.');
  const locationId = String(members[0].location_id);
  if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  const familyId = String(members[0].family_id || '');

  const membership = await safeQuery(
    pool,
    `select ms.id, ms.next_bill_on, ms.status, p.amount_cents, p.name as plan_name
       from membership_members mm
       join memberships ms on ms.id = mm.membership_id
       left join plans p on p.id = ms.plan_id
      where mm.member_id = $1
      order by case ms.status when 'active' then 0 when 'past_due' then 1 when 'hold' then 2 else 3 end,
               ms.started_on desc nulls last, ${BILLED_FIRST}
      limit 1`,
    [memberId],
  );
  // An instructor login cannot open billing, so the profile leaves the money out.
  const money = canSeeStatements(actor);
  const bill = money && membership[0] ? await upcomingBill(pool, actor, String(membership[0].id)) : null;
  // Each membership this student is on now, so staff can move one of them to another price.
  const current = await safeQuery(
    pool,
    `/* current-memberships */ select ms.id::text as id, ms.location_id, ms.status::text as status, ms.plan_id::text as plan_id, p.name as plan_name,
            (select string_agg(btrim(concat_ws(' ', o.first_name, o.last_name)), ', ' order by o.first_name, o.id)
               from membership_members x join members o on o.id = x.member_id
              where x.membership_id = ms.id and o.id <> $1 and o.status::text not in ('cancelled', 'inactive')) as with_names,
            (select t.effective_on::text from membership_transfers t where t.membership_id = ms.id and t.applied_at is null limit 1) as change_on,
            (select q.name from membership_transfers t join plans q on q.id = t.to_plan_id where t.membership_id = ms.id and t.applied_at is null limit 1) as change_to
       from membership_members mm
       join memberships ms on ms.id = mm.membership_id
       left join plans p on p.id = ms.plan_id
      where mm.member_id = $1 and ms.status::text in ('active', 'past_due', 'hold', 'pending_cancel')
      order by ms.started_on desc nulls last, ms.id`,
    [memberId],
  );
  const mayMove = membershipLifecycleEnabled(env) && canEnroll(platformRoleOf(actor));
  // The same rows as Billing, Transactions.
  const { transactions: payments } = !money ? { transactions: [] } : await listTransactions(pool, actor, env, { locations: [...LOCATION_IDS], memberId, limit: 24 });
  const checkins = await safeQuery(
    pool,
    `select distinct on (v.on_day, v.session_id) v.on_day as checkin_on, v.class_name, v.location_id, v.session_id
       from ${ATTENDANCE_VISITS} v
      where v.member_id = $1
      order by v.on_day desc, v.session_id, v.at desc nulls last
      limit 24`,
    [memberId],
  );
  const bookings = await safeQuery(
    pool,
    `select b.status, b.session_id, b.auto_checkin_note, cs.starts_at, cs.title, cs.location_id
       from bookings b
       join class_sessions cs on cs.id = b.session_id
      where b.member_id = $1
      order by cs.starts_at desc
      limit 24`,
    [memberId],
  );
  const familyMembers = familyId
    ? await safeQuery(
      pool,
      `select id, first_name, last_name, status, location_id
         from members
        where family_id = $1
        order by first_name, last_name`,
      [familyId],
    )
    : [];
  // Payer first, then oldest: the same order staff messages use.
  const guardians = familyId
    ? await safeQuery(
      pool,
      `select g.id, g.first_name, g.last_name, gf.role, g.relationship, g.phone, g.phone_2,
              g.email, g.secondary_email, g.email_2
         from guardian_families gf
         join guardians g on g.id = gf.guardian_id
        where gf.family_id = $1
        order by case gf.role when 'payer' then 0 else 1 end, g.created_at`,
      [familyId],
    )
    : [];
  const wanting = await wantingReceipts(pool, guardians.flatMap(row => [row.email, row.secondary_email]));
  const contacts = familyId ? await loadFamilyContacts(pool, familyId, memberId) : [];
  const facts = (await safeQuery(
    pool,
    `select (select min(ms.started_on)::text from membership_members mm join memberships ms on ms.id = mm.membership_id
              where mm.member_id = $1) as member_since,
            (select ms.gymdesk_member_id from membership_members mm join memberships ms on ms.id = mm.membership_id
              where mm.member_id = $1 and ms.gymdesk_member_id is not null order by ms.started_on desc nulls last limit 1) as gymdesk_member_id,
            (select max(e.awarded_on)::text from member_rank_events e where e.member_id = $1) as last_promoted_on,
            visits.last_class_on, visits.total_classes, visits.classes_last_30, visits.since_rank
       from (select max(v.on_day)::text as last_class_on,
                    count(distinct v.on_day)::int as total_classes,
                    count(distinct v.on_day) filter (where v.on_day > $2::date - 30)::int as classes_last_30,
                    count(distinct v.on_day) filter (where v.on_day > (select max(e.awarded_on) from member_rank_events e where e.member_id = $1))::int as since_rank
               from ${ATTENDANCE_VISITS} v where v.member_id = $1) visits`,
    [memberId, chicagoToday()],
  ))[0] || {};
  const [ranked] = await attachPortalRanks(pool, [{ id: memberId }]);
  // A hold the family placed leaves the student's status on Active, so the profile says it from the hold.
  const away = String(members[0].status) !== 'active' ? undefined : (await safeQuery(
    pool,
    `/* family-hold-now */
     select away.back_on from ${familyHoldsNowSql('$2::date')} away where away.member_id = $1`,
    [memberId, chicagoToday()],
  ))[0];
  const person = away ? { ...members[0], status: 'hold', hold_reason: null, hold_resume_on: away.back_on } : members[0];

  // One row per class. A door check-in or a GymDesk row names no class, so on a day with a class it is that class.
  const inClass = new Set(checkins.filter(row => row.session_id).map(row => String(row.session_id)));
  const atSchool = new Set(checkins.map(row => dayOf(row.checkin_on)));
  const bookedDay = (row: Record<string, unknown>) => chicagoToday(new Date(row.starts_at as string));
  const other = bookings.filter(row => !row.session_id || !inClass.has(String(row.session_id)));
  const cameToo = (row: Record<string, unknown>) => row.status === 'booked' && !row.auto_checkin_note && new Date(row.starts_at as string) <= new Date() && atSchool.has(bookedDay(row));
  const classDays = new Set([...checkins.filter(row => row.session_id).map(row => dayOf(row.checkin_on)), ...other.filter(cameToo).map(bookedDay)]);
  const attendance = [
    ...checkins.filter(row => row.session_id || !classDays.has(dayOf(row.checkin_on))).map(row => ({
      date: dayOf(row.checkin_on),
      className: row.class_name ? String(row.class_name) : 'Class',
      locationId: String(row.location_id || locationId),
      source: 'checkin',
    })),
    ...other.map(row => ({
      date: bookedDay(row),
      className: row.title ? String(row.title) : 'Class',
      locationId: String(row.location_id || locationId),
      source: cameToo(row) ? 'checkin' : 'booking',
      status: String(row.status || 'booked'),
      notCheckedIn: row.status === 'booked' && Boolean(row.auto_checkin_note),
    })),
  ].sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 24);

  return {
    status: 200,
    body: {
      memberId,
      familyId,
      locationId,
      canSeeMoney: money,
      canSeeFamilyHolds: canSeeFamilyHolds(platformRoleOf(actor)),
      upcoming: membership[0]
        ? {
          amountCents: money ? num(membership[0].amount_cents) : null,
          nextBillOn: money && membership[0].next_bill_on ? dayOf(membership[0].next_bill_on) : null,
          planName: membership[0].plan_name ? String(membership[0].plan_name) : '',
          membershipStatus: String(membership[0].status || ''),
          ...bill,
        }
        : { amountCents: 0, nextBillOn: null, planName: '', membershipStatus: '' },
      memberships: current.map(row => ({
        id: String(row.id), locationId: String(row.location_id), status: String(row.status), planId: String(row.plan_id || ''),
        planName: String(row.plan_name || ''), withNames: String(row.with_names || ''),
        changeOn: row.change_on ? dayOf(row.change_on) : null, changeTo: String(row.change_to || ''),
        canChange: mayMove && canSeeLocation(actor, String(row.location_id)),
      })),
      canSetPrice: maySetPrice(actor),
      payments,
      attendance,
      family: {
        members: familyMembers.map(row => ({
          id: String(row.id),
          firstName: String(row.first_name || ''),
          lastName: String(row.last_name || ''),
          status: String(row.status || ''),
          locationId: String(row.location_id || ''),
        })),
        guardians: guardians.map((row, index) => ({
          id: String(row.id || ''),
          phone: String(row.phone || ''),
          phone2: String(row.phone_2 || ''),
          email: String(row.email || ''),
          secondaryEmail: String(row.secondary_email || ''),
          firstName: String(row.first_name || ''),
          lastName: String(row.last_name || ''),
          role: String(row.role || ''),
          relationship: String(row.relationship || ''),
          phones: distinct([row.phone, row.phone_2]),
          emails: distinct([row.email, row.secondary_email, row.email_2]),
          /** Each email this parent signs in with, and whether it asked for tuition receipts. */
          tuitionReceipts: distinct([row.email, row.secondary_email]).filter(email => !isMadeUpEmail(email)).map(email => ({ email, on: wanting.has(email.trim().toLowerCase()) })),
          gets: index === 0 ? distinct([row.phone, row.email, row.secondary_email]) : [],
        })),
      },
      profile: profileView(person, facts, ranked),
      top: await profileTop(pool, actor, env as RecurringBillingEnv, { person, lastClassOn: String(facts.last_class_on || ''), money }),
      contacts: contacts.map(contactView),
      charges: false,
      sample: false,
    },
  };
}

function ageOn(birthDate: string, today: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(birthDate)) return null;
  const years = Number(today.slice(0, 4)) - Number(birthDate.slice(0, 4)) - (today.slice(5) < birthDate.slice(5) ? 1 : 0);
  return years >= 0 && years < 130 ? years : null;
}

/** The student details GymDesk showed, plus the ATA number. Staff only. */
function profileView(
  row: Record<string, unknown>,
  facts: Record<string, unknown>,
  ranked: { rankName?: string | null; legacyLevel?: string | null; collarLevel?: string | null },
) {
  const str = (value: unknown) => String(value ?? '').trim();
  const birthDate = str(row.birth_date);
  const today = chicagoToday();
  const cityLine = [str(row.address_city), [str(row.address_region), str(row.address_postal)].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  return {
    status: str(row.status),
    preferredName: str(row.preferred_name),
    birthDate,
    age: ageOn(birthDate, today),
    gender: str(row.gender),
    rank: [ranked.rankName || str(row.rank_label), ranked.legacyLevel, ranked.collarLevel].filter(Boolean).join(' · '),
    program: str(row.program_label),
    lastPromotedOn: str(facts.last_promoted_on),
    ataMembershipNumber: str(row.ata_membership_number),
    gymdeskMemberId: str(facts.gymdesk_member_id),
    beltSize: str(row.belt_size),
    uniformSize: str(row.uniform_size),
    email: str(row.email),
    address: [str(row.address_line1), cityLine].filter(Boolean).join(', '),
    addressLine1: str(row.address_line1),
    addressCity: str(row.address_city),
    addressRegion: str(row.address_region),
    addressPostal: str(row.address_postal),
    memberSince: str(row.started_on) || str(facts.member_since),
    lastClassOn: str(facts.last_class_on),
    totalClasses: num(facts.total_classes),
    classesLast30: num(facts.classes_last_30),
    classesSinceRank: str(facts.last_promoted_on) ? num(facts.since_rank) : null,
    medicalNotes: str(row.medical_notes),
    restrictions: str(row.restrictions),
    holdReason: str(row.hold_reason),
    holdResumeOn: str(row.hold_resume_on),
    cancelReason: str(row.cancel_reason),
    canceledOn: str(row.canceled_on),
  };
}

export async function handleDeskLive(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  pool: SqlPool;
  env?: RefundEnv & CheckoutEnv;
}): Promise<{ status: number; body: unknown }> {
  const { parts, search, actor, pool } = input;
  if (parts[1] === 'desk' && parts[2] === 'today') return deskToday(pool, actor, search);
  if (parts[1] === 'desk' && parts[2] === 'events') return deskEvents(pool, actor, search, input.env);
  if (parts[1] === 'desk' && parts[2] === 'leads') return deskLeads(pool, actor, search);
  if (parts[1] === 'desk' && parts[2] === 'members' && parts[3]) return deskMemberProfile(pool, actor, parts[3], input.env);
  if (parts[1] === 'schedule' && parts[2] === 'sessions' && parts.length === 3) return deskSessions(pool, actor, search);
  if (parts[1] === 'schedule' && parts[2] === 'sessions' && parts[4] === 'roster') {
    return deskSessionRoster(pool, actor, parts[3] || '');
  }
  throw new CrmError(404, 'not_found', 'Not found.');
}

export { monthEnd };
