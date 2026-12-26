/**
 * Conversion-funnel report — a READ-ONLY view of lead → trial → member conversion.
 *
 *   GET /v1/reports/funnel?school=&from=&to=
 *
 * Staff/admin only, school-scoped (admin all; staff only their locations). It counts, in
 * an optional date window (by lead created_at): leads (prospects), how many booked a trial
 * (leads.trial_on), and how many converted to a member (leads.converted_member_id), with a
 * per-source breakdown and the stage rates. There is NOTHING to gate — it writes nothing,
 * charges nothing, calls no external service, and reads only data the staffer can already
 * see. Response is charged:false.
 */
import { CrmError } from './errors.ts';
import { rethrowDb, type Sql } from './query.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';

export function isFunnelPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'reports' && parts[2] === 'funnel' && parts.length === 3;
}

/** A finite percentage of a over b (0 when b is 0), rounded to one decimal. */
export function rate(a: number, b: number): number {
  if (!b) return 0;
  return Math.round((a / b) * 1000) / 10;
}

function parseDay(raw: string | null, label: string): string | null {
  const v = String(raw || '').trim();
  if (!v) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new CrmError(400, 'bad_date', `${label} must be yyyy-mm-dd.`);
  return v;
}

export async function handleFunnel(input: {
  actor: Actor | null;
  search: URLSearchParams;
  pool: Sql;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const { pool } = input;

  const isAdmin = input.actor.role === 'admin';
  const scope = isAdmin ? null : input.actor.locationIds.slice();
  if (!isAdmin && (!scope || scope.length === 0)) {
    return { status: 200, body: emptyFunnel() };
  }

  const schoolFilter = String(input.search.get('school') || '').trim();
  if (schoolFilter && !canSeeLocation(input.actor, schoolFilter)) throw new CrmError(404, 'not_found', 'Not found.');
  const from = parseDay(input.search.get('from'), 'from');
  const to = parseDay(input.search.get('to'), 'to');

  const where: string[] = [];
  const params: unknown[] = [];
  if (scope) { params.push(scope); where.push(`location_id = any($${params.length})`); }
  if (schoolFilter) { params.push(schoolFilter); where.push(`location_id = $${params.length}`); }
  if (from) { params.push(from); where.push(`created_at >= $${params.length}::date::timestamp at time zone 'America/Chicago'`); }
  if (to) { params.push(to); where.push(`created_at < ($${params.length}::date + 1)::timestamp at time zone 'America/Chicago'`); } // inclusive end day
  const whereSql = where.length ? 'where ' + where.join(' and ') : '';

  let rows: Array<{ source: string | null; leads: string | number; trials: string | number; converted: string | number }> = [];
  try {
    rows = (await pool.query(
      `select source,
              count(*) as leads,
              count(*) filter (where trial_on is not null or exists (
                select 1 from bookings b where b.lead_id = leads.id and b.kind = 'trial' and b.status not in ('cancelled', 'late_cancel'))) as trials,
              count(*) filter (where converted_member_id is not null) as converted
         from leads ${whereSql}
         group by source`,
      params,
    )).rows as typeof rows;
  } catch (err) {
    rethrowDb(err);
  }

  let leads = 0, trials = 0, converted = 0;
  const bySource = rows.map(r => {
    const l = Number(r.leads) || 0, t = Number(r.trials) || 0, c = Number(r.converted) || 0;
    leads += l; trials += t; converted += c;
    return { source: r.source || 'unknown', leads: l, trials: t, converted: c, trialRate: rate(t, l), conversionRate: rate(c, t), overallRate: rate(c, l) };
  }).sort((a, b) => b.leads - a.leads);

  return {
    status: 200,
    body: {
      leads, trials, converted,
      trialRate: rate(trials, leads),       // leads → trial
      conversionRate: rate(converted, trials), // trial → member
      overallRate: rate(converted, leads),  // leads → member
      bySource,
      window: { from, to },
      charged: false as const,
    },
  };
}

function emptyFunnel() {
  return {
    leads: 0, trials: 0, converted: 0, trialRate: 0, conversionRate: 0, overallRate: 0,
    bySource: [] as unknown[], window: { from: null, to: null }, charged: false as const,
  };
}
