/**
 * Today / Vital Stats from CRM invoices and memberships.
 *
 * Revenue is the same total the HQ summary uses: non-shadow invoices in open or
 * paid status, plus payments collected (src/collected-revenue.ts), America/Chicago
 * month, before sales tax and card fees. `collected` has what families paid. Headcount is distinct members on an active or past-due
 * membership. Pending bills are not added on top of an open invoice.
 *
 * CRM_VITALS_ENABLED defaults off. While off, the route returns enabled:false
 * and the desk keeps its sample chart. Nothing here charges.
 */
import { assertStaff, moneyPart, platformRoleOf, type Actor } from './auth.ts';
import { addSums, collectedOf, collectedRevenue, readSums, type MoneySums } from './collected-revenue.ts';
import { CrmError } from './errors.ts';
import { chicagoToday } from './dates.ts';
import type { SqlPool } from './query.ts';

export type VitalsEnv = { CRM_VITALS_ENABLED?: string };

export function deskVitalsEnabled(env: VitalsEnv | undefined): boolean {
  return env?.CRM_VITALS_ENABLED === '1';
}

/** The Revenue switch decides. An instructor login without switches does not see it. */
export function canSeeRevenue(actor: Actor): boolean {
  return actor.access ? actor.access.revenue === true : platformRoleOf(actor) !== 'coach';
}

function monthWindow(asOf: string): { start: string; nextStart: string; priorStart: string } {
  const [y, m] = asOf.split('-').map(Number);
  const start = `${y}-${String(m).padStart(2, '0')}-01`;
  const priorMonth = m === 1 ? 12 : m - 1;
  const priorYear = m === 1 ? y - 1 : y;
  const priorStart = `${priorYear}-${String(priorMonth).padStart(2, '0')}-01`;
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  const nextStart = `${ny}-${String(nm).padStart(2, '0')}-01`;
  return { start, nextStart, priorStart };
}

function schoolScope(actor: Actor): string[] | null {
  if (actor.role === 'admin' && actor.locationIds.length === 0) return null;
  return actor.locationIds;
}

async function monthMoney(pool: SqlPool, scope: string[] | null, start: string, end: string): Promise<MoneySums> {
  const r = await pool.query(
    `select coalesce(sum(il.amount_cents), 0)::bigint as cents
       from invoice_lines il
       join invoices i on i.id = il.invoice_id
      where i.shadow = false
        and i.status in ('open', 'paid')
        and ($1::text[] is null or i.location_id = any ($1::text[]))
        and (i.created_at at time zone 'America/Chicago')::date >= $2::date
        and (i.created_at at time zone 'America/Chicago')::date < $3::date`,
    [scope, start, end],
  );
  const collected = await collectedRevenue(pool, scope, start, end);
  return collected.reduce(addSums, readSums({ cents: r.rows[0]?.cents }));
}

async function headcount(pool: SqlPool, scope: string[] | null): Promise<number> {
  const r = await pool.query(
    `select count(distinct mm.member_id)::int as headcount
       from memberships m
       join membership_members mm on mm.membership_id = m.id
      where m.status in ('active', 'past_due')
        and ($1::text[] is null or m.location_id = any ($1::text[]))`,
    [scope],
  );
  return Number(r.rows[0]?.headcount) || 0;
}

export async function deskVitals(pool: SqlPool, actor: Actor | null, env: VitalsEnv | undefined, asOf?: string): Promise<{ status: number; body: unknown }> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (!deskVitalsEnabled(env)) {
    return { status: 200, body: { enabled: false, source: 'sample', charges: false } };
  }
  const day = asOf && /^\d{4}-\d{2}-\d{2}$/.test(asOf) ? asOf : chicagoToday();
  const window = monthWindow(day);
  const scope = schoolScope(actor);
  const money = moneyPart(actor, scope);
  const showRevenue = canSeeRevenue(actor) && money?.length !== 0;
  const [current, prior, members] = await Promise.all([
    showRevenue ? monthMoney(pool, money, window.start, window.nextStart) : Promise.resolve(null),
    showRevenue ? monthMoney(pool, money, window.priorStart, window.start) : Promise.resolve(null),
    headcount(pool, scope),
  ]);
  return {
    status: 200,
    body: {
      enabled: true,
      source: 'crm',
      month: window.start.slice(0, 7),
      revenueCents: current && current.cents,
      priorRevenueCents: prior && prior.cents,
      collected: current && collectedOf(current),
      headcount: members,
      ...(actor.moneySchools ? { revenueSchools: money } : {}),
      charges: false,
    },
  };
}

export function isDeskVitalsPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts.length === 3 && parts[0] === 'v1' && parts[1] === 'desk' && parts[2] === 'vitals';
}
