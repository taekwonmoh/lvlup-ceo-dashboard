/**
 * What staff see of the websites (web-leads.ts, order-source.ts).
 *
 *   GET  /v1/web-requests?locationId=&side=         families somebody has to call
 *   POST /v1/web-requests/:id/called | not-called   it is done, or that was a mistake
 *   GET  /v1/web-requests/sources?locationId=&side=&days=   Go Ninja requests, bookings and money by source
 *
 * Only the locations of the login. An instructor sees none of it. Money needs the money side.
 */
import { assertStaff, canSeeLocation, moneyReaches, type Actor } from './auth.ts';
import { readSide, sideSchools } from './brand-side.ts';
import { CrmError } from './errors.ts';
import { notMigrated } from './first-class.ts';
import { worksTheDesk } from './first-class-desk.ts';
import { CAMP_PAY } from './gn-paid.ts';
import { GN_LOCATIONS } from './gn-words.ts';
import { orderTags, sourceOf } from './order-source.ts';
import { LEDGER, WENT_BACK } from './party-orders.ts';
import { isUuid, type SqlPool } from './query.ts';
import { SCHOOL_LIST } from './school-scope.ts';
import { REQUEST_COLUMNS, requestView, type RequestView } from './web-leads.ts';
import { webSwitch } from './web-switch.ts';

type Answer = { status: number; body: Record<string, unknown> };
type Input = { method: string; parts: string[]; search: URLSearchParams; actor: Actor | null; pool: SqlPool };

export const isWebRequestPath = (parts: string[]): boolean => parts[0] === 'v1' && parts[1] === 'web-requests';

const notFound = () => new CrmError(404, 'not_found', 'Not found.');

/** The locations asked for that this login has. A side is only a view (brand-side.ts). */
function places(actor: Actor, search: URLSearchParams): string[] {
  const asked = search.get('locationId'), side = readSide(search);
  if (side) return sideSchools(actor, side, asked);
  const all = SCHOOL_LIST.map(row => String(row.id)).filter(id => id !== 'all' && canSeeLocation(actor, id));
  if (!asked || asked === 'all') return all;
  if (!all.includes(asked)) throw notFound();
  return [asked];
}

async function calls(pool: SqlPool, actor: Actor, search: URLSearchParams): Promise<RequestView[]> {
  const here = places(actor, search);
  try {
    return (await pool.query(
      `select ${REQUEST_COLUMNS} from web_requests w join leads l on l.id = w.lead_id
        where w.location_id = any($1::text[]) and w.needs_call and w.handled_at is null and l.pipeline_status not in ('lost', 'converted') and l.converted_member_id is null
          and not exists (select 1 from bookings b where b.lead_id = w.lead_id and b.status = 'booked' and b.created_at > w.created_at)
        order by w.created_at limit 100`, [here])).rows.map(requestView);
  } catch (err) {
    if (notMigrated(err)) return [];
    throw err;
  }
}

async function markCalled(pool: SqlPool, actor: Actor, id: string, called: boolean): Promise<void> {
  const row = isUuid(id) ? (await pool.query(`select location_id from web_requests where id = $1`, [id])).rows[0] : null;
  if (!row || !canSeeLocation(actor, String(row.location_id))) throw notFound();
  await pool.query(called ? `update web_requests set handled_at = now(), handled_by = $2 where id = $1 and handled_at is null` : `update web_requests set handled_at = null, handled_by = null where id = $1 and $2 <> ''`, [id, actor.email]);
}

const LABELS: Record<string, string> = { google: 'Google', meta: 'Facebook and Instagram', website: 'Website, no ad', desk: 'Front desk', unknown: 'Not saved' };
const LAST = ['website', 'desk', 'unknown'];

async function sources(pool: SqlPool, actor: Actor, search: URLSearchParams, days: number): Promise<Answer> {
  const here = places(actor, search).filter(id => (GN_LOCATIONS as readonly string[]).includes(id));
  if (!here.length || !await webSwitch(pool, 'order_sources')) return { status: 200, body: { on: false } };
  const money = (actor.role === 'admin' || actor.canFinance) && here.every(id => moneyReaches(actor, id));
  type Line = { source: string; label: string; requests: number; parties: number; camps: number; moneyCents: number };
  const lines = new Map<string, Line>();
  const line = (source: string) => {
    if (!lines.has(source)) lines.set(source, { source, label: Object.hasOwn(LABELS, source) ? LABELS[source] : source, requests: 0, parties: 0, camps: 0, moneyCents: 0 });
    return lines.get(source)!;
  };
  const since = `> now() - make_interval(days => $2)`;
  for (const row of (await pool.query(`select attr from web_requests where location_id = any($1::text[]) and source = 'goninja.net' and created_at ${since}`, [here, days])).rows) line(sourceOf(orderTags(row.attr))).requests += 1;
  for (const [table, pay, what] of [['party_orders', LEDGER, 'parties'], ['gn_orders', CAMP_PAY, 'camps']] as const) {
    const rows = (await pool.query(
      `select case when o.channel = 'desk' then 'desk' else coalesce(o.source, 'unknown') end as source, count(*)::int as n, sum(o.total_cents - ${WENT_BACK})::bigint as cents
         from ${table} o ${pay} where o.location_id = any($1::text[]) and o.status = 'paid' and o.created_at ${since} group by 1`, [here, days])).rows;
    for (const row of rows) { line(String(row.source))[what] += Number(row.n); line(String(row.source)).moneyCents += Number(row.cents); }
  }
  const order = (one: Line) => LAST.indexOf(one.source);
  const rows = [...lines.values()].sort((a, b) => order(a) - order(b) || b.moneyCents - a.moneyCents || b.requests - a.requests || a.label.localeCompare(b.label));
  return { status: 200, body: { on: true, days, rows: rows.map(({ moneyCents, ...row }) => (money ? { ...row, moneyCents } : row)) } };
}

export async function handleWebRequests({ method, parts, search, actor, pool }: Input): Promise<Answer> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (!worksTheDesk(actor)) throw new CrmError(403, 'forbidden', 'The front desk or a school lead does this.');
  const [, , id, what] = parts;
  if (method === 'GET' && parts.length === 2) return { status: 200, body: { on: await webSwitch(pool, 'goninja_ask') || await webSwitch(pool, 'website_names'), calls: await calls(pool, actor, search) } };
  if (method === 'GET' && parts.length === 3 && id === 'sources') return sources(pool, actor, search, [30, 90, 365].find(n => String(n) === search.get('days')) ?? 90);
  if (method === 'POST' && parts.length === 4 && (what === 'called' || what === 'not-called')) {
    await markCalled(pool, actor, id, what === 'called');
    return { status: 200, body: { ok: true } };
  }
  throw notFound();
}
