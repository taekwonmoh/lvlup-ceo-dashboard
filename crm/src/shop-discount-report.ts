/**
 * The report "Discounts and free items".
 *
 *   GET /v1/pro-shop/discounts/report?from=&to=&locationId=&ruleId=&staff=&freeOnly=1&groupBy=&memberId=&format=csv
 *
 * Reads only shop_discount_sales and shop_discount_uses, and only uses that are applied. The money
 * tables are not read: what a family paid is in the payments reports, as before. This one answers
 * what was given away, at retail value, by which rule, by whom, and why.
 *
 * Owners and discount managers see every school on their login. A school lead sees their own
 * schools. The front desk and instructors do not see it.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { tiersOf } from './plan-tier.ts';
import { LOCATION_NAMES } from './pro-shop.ts';
import type { Sql, SqlPool } from './query.ts';
import { isBoss, loadRules, usedBy, type DiscountRole } from './shop-discount-store.ts';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const GROUPS = ['rule', 'staff', 'school', 'month'] as const;
type GroupBy = (typeof GROUPS)[number];

const GROUP_SQL: Record<GroupBy, { key: string; label: string }> = {
  rule: { key: `coalesce(u.rule_id::text, 'hand')`, label: `case when u.rule_id is null then 'Given by hand' else max(u.rule_name) end` },
  staff: { key: `coalesce(lower(u.actor_email), '')`, label: `coalesce(nullif(max(lower(u.actor_email)), ''), 'Not on record')` },
  school: { key: `u.location_id`, label: `u.location_id` },
  month: { key: `to_char(u.created_at at time zone 'America/Chicago', 'YYYY-MM')`, label: `to_char(u.created_at at time zone 'America/Chicago', 'YYYY-MM')` },
};

const cell = (value: unknown) => {
  const text = String(value ?? '');
  // A cell that starts with a formula sign is text to a spreadsheet, never a formula.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
const money = (cents: number) => (cents / 100).toFixed(2);

type UseRow = {
  id: string; saleKey: string; stockLine: number; ruleId: string | null; ruleName: string; code: string | null; kind: string; locationId: string; school: string;
  memberId: string | null; studentName: string | null; buyerName: string; itemName: string; variant: string; qty: number;
  listUnitCents: number; listCents: number; offCents: number; paidCents: number; free: boolean; reason: string | null; overLimit: boolean;
  actorEmail: string | null; source: string; on: string; at: string; orderKey: string; orderStatus: string | null;
};

const USE_SQL = `
  select u.id::text as id, u.sale_key, u.stock_line, u.rule_id::text as rule_id, u.rule_name, u.code, u.kind, u.location_id, u.member_id::text as member_id,
         m.first_name, m.last_name, s.buyer_name, u.item_name, u.variant, u.qty, u.list_unit_cents, u.list_cents, u.off_cents, u.paid_cents, u.reason, u.over_limit,
         u.actor_email, u.source, u.created_at, to_char(u.created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as on_day, l.status as order_status
    from shop_discount_uses u
    join shop_discount_sales s on s.sale_key = u.sale_key
    left join members m on m.id = u.member_id
    left join pro_shop_desk_lines l on l.request_key = 'sale:' || u.sale_key || ':' || u.stock_line`;

function useFrom(row: Record<string, any>): UseRow {
  return {
    id: String(row.id), saleKey: String(row.sale_key), stockLine: Number(row.stock_line), ruleId: row.rule_id || null, ruleName: String(row.rule_name), code: row.code || null,
    kind: String(row.kind), locationId: String(row.location_id), school: LOCATION_NAMES[String(row.location_id)] || String(row.location_id),
    memberId: row.member_id || null, studentName: `${row.first_name || ''} ${row.last_name || ''}`.trim() || null, buyerName: String(row.buyer_name || ''),
    itemName: String(row.item_name), variant: String(row.variant || ''), qty: Number(row.qty), listUnitCents: Number(row.list_unit_cents), listCents: Number(row.list_cents),
    offCents: Number(row.off_cents), paidCents: Number(row.paid_cents), free: Number(row.paid_cents) === 0, reason: row.reason || null, overLimit: row.over_limit === true,
    actorEmail: row.actor_email || null, source: String(row.source), on: String(row.on_day), at: new Date(row.created_at).toISOString(),
    orderKey: `sale:${row.sale_key}:${row.stock_line}`, orderStatus: row.order_status || null,
  };
}

function csvOf(rows: UseRow[]): string {
  const head = ['Date', 'School', 'Student', 'Buyer', 'Item', 'Size', 'Count', 'Retail price', 'Amount off', 'Paid before tax', 'Free item', 'Discount', 'Code', 'Reason', 'Staff', 'Sale number'];
  const body = rows.map(row => [row.on, row.school, row.studentName || '', row.buyerName, row.itemName, row.variant, row.qty, money(row.listCents), money(row.offCents), money(row.paidCents),
    row.free ? 'Yes' : 'No', row.ruleName, row.code || '', row.reason || '', row.actorEmail || '', row.saleKey]);
  return [head, ...body].map(line => line.map(cell).join(',')).join('\r\n') + '\r\n';
}

/** What one student was given, and where they stand on every once-per-student rule. */
async function studentLookup(pool: SqlPool, actor: Actor, schools: string[], memberId: string, today: string) {
  const row = UUID.test(memberId) ? (await pool.query(`select id::text as id, first_name, last_name, location_id from members where id = $1`, [memberId])).rows[0] : null;
  if (!row || !canSeeLocation(actor, String(row.location_id || ''))) throw new CrmError(404, 'member_not_found', 'That member is not in this CRM.');
  const given = (await pool.query(`${USE_SQL} where u.status = 'applied' and u.member_id = $1 and u.location_id = any($2::text[]) order by u.created_at desc, u.stock_line limit 200`, [memberId, schools])).rows.map(useFrom);
  const groups = (await tiersOf(pool as Sql, [memberId], today)).get(memberId) || new Set();
  const rules = [];
  for (const rule of (await loadRules(pool)).filter(one => one.active && one.perMemberLimit != null)) {
    const fits = rule.audience === 'tiers' ? rule.planGroups.some(group => groups.has(group as never)) : rule.audience === 'one_member' ? rule.memberId === memberId : true;
    const had = await usedBy(pool, rule.id, memberId);
    if (!fits && !had.count) continue;
    rules.push({
      ruleId: rule.id, name: rule.name, kind: rule.kind, limit: rule.perMemberLimit, used: had.count, last: had.last,
      // owed: a free item the student still has coming. open: a discount they have not used.
      state: had.count >= rule.perMemberLimit! ? (had.last?.how === 'sale' ? 'given' : 'marked') : !fits ? 'not_for' : rule.kind === 'comp' ? 'owed' : 'open',
    });
  }
  return { id: String(row.id), name: `${row.first_name || ''} ${row.last_name || ''}`.trim(), given, rules };
}

export async function handleDiscountReport(input: { pool: SqlPool; actor: Actor; role: DiscountRole; search: URLSearchParams }): Promise<{ status: number; body: unknown }> {
  const { pool, actor, role, search } = input;
  if (!isBoss(role) && role !== 'school_lead') throw new CrmError(403, 'forbidden', 'This report is for school leads, discount managers and owners.');
  const today = chicagoToday();
  const from = search.get('from') || `${today.slice(0, 8)}01`;
  const to = search.get('to') || today;
  if (!DAY.test(from) || !DAY.test(to) || Number.isNaN(Date.parse(`${from}T12:00:00Z`)) || Number.isNaN(Date.parse(`${to}T12:00:00Z`)) || from > to) {
    throw new CrmError(400, 'bad_dates', 'Choose a first day and a last day.');
  }
  const mine = Object.keys(LOCATION_NAMES).filter(id => canSeeLocation(actor, id));
  const locationId = search.get('locationId') || '';
  if (locationId && (!isLocationId(locationId) || !mine.includes(locationId))) throw new CrmError(403, 'forbidden', 'That school is outside your access.');
  const schools = locationId ? [locationId] : mine;
  const groupBy = (GROUPS as readonly string[]).includes(search.get('groupBy') || '') ? search.get('groupBy') as GroupBy : 'rule';

  const params: unknown[] = [schools, from, to];
  const where = [`u.status = 'applied'`, `u.location_id = any($1::text[])`, `(u.created_at at time zone 'America/Chicago')::date between $2::date and $3::date`];
  const ruleId = (search.get('ruleId') || '').toLowerCase();
  if (ruleId === 'hand') where.push('u.rule_id is null');
  else if (ruleId) {
    if (!UUID.test(ruleId)) throw new CrmError(400, 'bad_rule', 'Choose a discount from the list.');
    params.push(ruleId);
    where.push(`u.rule_id = $${params.length}::uuid`);
  }
  const staff = (search.get('staff') || '').trim().toLowerCase().slice(0, 200);
  if (staff) { params.push(staff); where.push(`lower(u.actor_email) = $${params.length}`); }
  const freeOnly = search.get('freeOnly') === '1' || search.get('freeOnly') === 'true';
  if (freeOnly) where.push('u.paid_cents = 0');
  const cond = where.join(' and ');

  const csv = (search.get('format') || '').toLowerCase() === 'csv';
  const rows = (await pool.query(`${USE_SQL} where ${cond} order by u.created_at desc, u.sale_key, u.stock_line limit ${csv ? 5000 : 500}`, params)).rows.map(useFrom);
  if (csv) return { status: 200, body: { on: true, filename: `discounts-and-free-items-${from}-to-${to}.csv`, csv: csvOf(rows), rowCount: rows.length } };

  const sums = `count(*)::int as lines, coalesce(sum(u.qty), 0)::int as pieces, count(distinct u.sale_key || ':' || coalesce(u.rule_id::text, u.id::text))::int as uses,
    coalesce(sum(u.off_cents), 0)::int as off_cents, coalesce(sum(u.list_cents), 0)::int as list_cents,
    count(*) filter (where u.paid_cents = 0)::int as free_lines, coalesce(sum(u.qty) filter (where u.paid_cents = 0), 0)::int as free_pieces,
    coalesce(sum(u.off_cents) filter (where u.paid_cents = 0), 0)::int as free_cents,
    count(*) filter (where u.paid_cents > 0)::int as partial_lines, coalesce(sum(u.off_cents) filter (where u.paid_cents > 0), 0)::int as partial_cents`;
  const shape = (row: Record<string, any>) => ({
    uses: Number(row.uses), lines: Number(row.lines), pieces: Number(row.pieces), retailCents: Number(row.list_cents), offCents: Number(row.off_cents),
    freeLines: Number(row.free_lines), freePieces: Number(row.free_pieces), freeCents: Number(row.free_cents), partialLines: Number(row.partial_lines), partialCents: Number(row.partial_cents),
  });
  const total = (await pool.query(`select ${sums} from shop_discount_uses u where ${cond}`, params)).rows[0];
  const by = GROUP_SQL[groupBy];
  const groups = (await pool.query(
    `select ${by.key} as key, ${by.label} as label, ${sums} from shop_discount_uses u where ${cond} group by ${by.key}${groupBy === 'rule' ? ', u.rule_id is null' : ''} order by sum(u.off_cents) desc, 1`, params)).rows;
  const memberId = (search.get('memberId') || '').toLowerCase();
  return {
    status: 200,
    body: {
      on: true, from, to, locationId: locationId || null, groupBy, freeOnly,
      schools: mine.map(id => ({ id, name: LOCATION_NAMES[id] })),
      totals: shape(total),
      groups: groups.map(row => ({ key: String(row.key), label: groupBy === 'school' ? LOCATION_NAMES[String(row.key)] || String(row.key) : String(row.label), ...shape(row) })),
      rows, more: rows.length === 500,
      ...(memberId ? { student: await studentLookup(pool, actor, mine, memberId, today) } : {}),
    },
  };
}
