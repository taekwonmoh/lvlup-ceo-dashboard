/**
 * How we are doing: every school on one page, beside the month before and last year.
 *
 * GET /v1/financials/summary?view=doing&range=today|yesterday|week|month|last|year
 *   &list=students|coming   the names behind those two numbers, asked for when somebody taps one
 *
 * Money is collected-revenue.ts, tuition to come is still-to-come.ts, and students are counted the
 * way Today counts them, so a number here is the same number on the page it opens. Days that are
 * not over are never compared with ones that are: this month so far is beside the same days of the
 * month before. A comparison the data does not reach is null, never zero. Reads only.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { addDays, addMonths } from './billing.ts';
import { collectedOf, collectedRevenue, GYMDESK_PAYMENT_ROWS, GYMDESK_SHOP_ROWS, LEDGER_ROWS } from './collected-revenue.ts';
import { asDay, chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { FIN_SCHOOLS, SCHOOL_META, schoolsInScope } from './financials.ts';
import type { SqlPool } from './query.ts';
import { lastOfMonth, stillToCome } from './still-to-come.ts';

export const RANGES = ['today', 'yesterday', 'week', 'month', 'last', 'year'] as const;
export type Range = typeof RANGES[number];
/** Both days are included. */
export type Days = { from: string; through: string };

const lastDay = (first: string, days: number) => {
  const end = addDays(first, days - 1);
  return end < lastOfMonth(first) ? end : lastOfMonth(first);
};
const yearBefore = (day: string) => {
  const first = `${Number(day.slice(0, 4)) - 1}${day.slice(4, 7)}-01`;
  // February 29 has February 28 beside it.
  return lastDay(first, Number(day.slice(8, 10)));
};

/** The days asked for, and the same number of days before them and last year. */
export function spansOf(range: Range, today: string): { now: Days; before: Days | null; lastYear: Days } {
  if (range === 'today' || range === 'yesterday') {
    const day = range === 'today' ? today : addDays(today, -1);
    return { now: { from: day, through: day }, before: { from: addDays(day, -1), through: addDays(day, -1) }, lastYear: { from: yearBefore(day), through: yearBefore(day) } };
  }
  if (range === 'week') {
    const from = addDays(today, -((new Date(today + 'T00:00:00Z').getUTCDay() + 6) % 7));
    // 52 weeks back, so a Tuesday is beside a Tuesday.
    return { now: { from, through: today }, before: { from: addDays(from, -7), through: addDays(today, -7) }, lastYear: { from: addDays(from, -364), through: addDays(today, -364) } };
  }
  const month = today.slice(0, 7) + '-01';
  if (range === 'month') {
    const before = addMonths(month, -1);
    return { now: { from: month, through: today }, before: { from: before, through: lastDay(before, Number(today.slice(8, 10))) }, lastYear: { from: yearBefore(month), through: yearBefore(today) } };
  }
  if (range === 'last') {
    const full = (first: string) => ({ from: first, through: lastOfMonth(first) });
    return { now: full(addMonths(month, -1)), before: full(addMonths(month, -2)), lastYear: full(addMonths(month, -13)) };
  }
  const january = today.slice(0, 4) + '-01-01';
  return { now: { from: january, through: today }, before: null, lastYear: { from: yearBefore(january), through: yearBefore(today) } };
}

/**
 * SQL: this membership is somebody joining. A trial is not, and neither is a new plan for a student
 * who already had one that was billed. Somebody who canceled and came back did join.
 */
export const joinedSql = (ms: string, mm: string) => `(${ms}.status::text <> 'trial'
        and (${ms}.status::text <> 'superseded' or exists (select 1 from imported_billing_schedules js where js.membership_id = ${ms}.id))
        and not exists (select 1 from membership_members jm join memberships jo on jo.id = jm.membership_id
                         where jm.member_id = ${mm}.member_id and jo.id <> ${ms}.id and jo.location_id = ${ms}.location_id
                           and jo.started_on < ${ms}.started_on and jo.status::text not in ('trial', 'cancelled')
                           and (jo.status::text <> 'superseded' or exists (select 1 from imported_billing_schedules jp where jp.membership_id = jo.id))))`;

export type Person = { memberId: string | null; name: string; locationId: string; on: string; plan: string };

async function joinedPeople(pool: SqlPool, ids: string[], days: Days): Promise<Person[]> {
  return people((await pool.query(
    `select distinct on (ms.location_id, mm.member_id) mm.member_id::text as member_id, btrim(concat_ws(' ', m.first_name, m.last_name)) as name, ms.location_id, ms.started_on::text as on_day, coalesce(p.name, '') as plan
       from memberships ms join membership_members mm on mm.membership_id = ms.id join members m on m.id = mm.member_id left join plans p on p.id = ms.plan_id
      where ms.location_id = any($1::text[]) and ms.started_on between $2::date and $3::date and ${joinedSql('ms', 'mm')}
      order by ms.location_id, mm.member_id, ms.started_on, ms.id`,
    [ids, days.from, days.through],
  )).rows);
}

/** The ones who canceled here, and the ones who left while GymDesk kept the list. The same people Today counts. */
async function leftPeople(pool: SqlPool, ids: string[], days: Days): Promise<Person[]> {
  return people((await pool.query(
    `select m.id::text as member_id, btrim(concat_ws(' ', m.first_name, m.last_name)) as name, m.location_id, m.canceled_on::text as on_day, '' as plan
       from members m where m.location_id = any($1::text[]) and m.canceled_on between $2::date and $3::date
      union all
     select null, btrim(concat_ws(' ', f.first_name, f.last_name)), f.location_id, f.canceled_on::text, coalesce(f.plan_name, '')
       from imported_former_members f
      where f.location_id = any($1::text[]) and f.canceled_on between $2::date and $3::date
        and not exists (select 1 from members m join membership_members mm on mm.member_id = m.id join memberships ms on ms.id = mm.membership_id
                         where ms.gymdesk_member_id = f.gymdesk_member_id and m.location_id = f.location_id and m.canceled_on is not null)`,
    [ids, days.from, days.through],
  )).rows);
}

const people = (rows: Array<Record<string, unknown>>): Person[] => rows.map(row => ({
  memberId: row.member_id == null ? null : String(row.member_id), name: String(row.name || '') || 'No name', locationId: String(row.location_id), on: String(row.on_day).slice(0, 10), plan: String(row.plan || ''),
})).sort((a, b) => b.on.localeCompare(a.on) || a.name.localeCompare(b.name));

const PAYS = `coalesce((select max(s.amount_cents) from imported_billing_schedules s where s.membership_id = ms.id and s.schedule_status = 'active'), p.amount_cents, 0) > 0`;

/** The names behind Students now. */
async function studentList(pool: SqlPool, ids: string[]) {
  return (await pool.query(
    `select ms.location_id, mm.member_id::text as member_id, min(btrim(concat_ws(' ', m.first_name, m.last_name))) as name, coalesce(string_agg(distinct p.name, ', '), '') as plan, bool_or(${PAYS}) as pays
       from memberships ms join membership_members mm on mm.membership_id = ms.id join members m on m.id = mm.member_id left join plans p on p.id = ms.plan_id
      where ms.status in ('active', 'past_due') and ms.location_id = any($1::text[])
      group by ms.location_id, mm.member_id order by 3, 2`, [ids],
  )).rows.map(row => ({ memberId: String(row.member_id), name: String(row.name || '') || 'No name', locationId: String(row.location_id), plan: String(row.plan), pays: row.pays === true }));
}

/** Students now, and how many of them pay: their plan has a price today. Holds and people who train for free are not in the second number. */
async function studentsNow(pool: SqlPool, ids: string[]): Promise<Map<string, { students: number; paying: number }>> {
  return new Map((await pool.query(
    `select ms.location_id, count(distinct mm.member_id)::int as students,
            count(distinct mm.member_id) filter (where ${PAYS})::int as paying
       from memberships ms join membership_members mm on mm.membership_id = ms.id left join plans p on p.id = ms.plan_id
      where ms.status in ('active', 'past_due') and ms.location_id = any($1::text[])
      group by ms.location_id`, [ids],
  )).rows.map(row => [String(row.location_id), { students: Number(row.students) || 0, paying: Number(row.paying) || 0 }]));
}

/** The first day each school has money for. Before it there is nothing to compare with. */
async function firstDays(pool: SqlPool, ids: string[]): Promise<Map<string, string>> {
  return new Map((await pool.query(
    `select location_id, min(on_day)::text as first_on from (${GYMDESK_PAYMENT_ROWS} union all ${GYMDESK_SHOP_ROWS} union all ${LEDGER_ROWS}) collected where location_id = any($1::text[]) group by 1`, [ids],
  )).rows.map(row => [String(row.location_id), asDay(row.first_on) || '']));
}

/** A month whose first payment came a few days in is still a whole month. A day or a week has to be all there. */
const reaches = (first: string | undefined, days: Days) => !!first && first <= (addDays(days.from, 27) <= days.through ? addDays(days.from, 6) : days.from);

type Money = { revenueCents: number; totalCents: number };
export type Compared = Money & {
  /** The group's own money for the same schools, when some of them have no data that far back. */
  againstCents: number;
  /** The schools left out of both sides. */
  missing: string[];
};
export type DoingRow = Money & {
  id: string;
  kind: 'school' | 'brand' | 'all';
  name: string;
  locationIds: string[];
  before: Compared | null;
  lastYear: Compared | null;
  students: number;
  paying: number;
  joined: number;
  left: number;
  /** All revenue of the month over the students who pay now. Null for days that are not a month, and with nobody paying. */
  revenuePerMemberCents: number | null;
  /** Tuition due from today to the end of this month. */
  toComeCents: number;
  toComeCount: number;
  /** The CRM keeps no goals yet, so this is null and the page says so. */
  goalCents: number | null;
};

const GROUPS = [
  { id: 'lvlup', kind: 'brand' as const, name: 'LVLUP' },
  { id: 'goninja', kind: 'brand' as const, name: 'Go Ninja' },
  { id: 'all', kind: 'all' as const, name: 'All schools' },
];

export async function howWeAreDoing(pool: SqlPool, actor: Actor, query: { range?: string | null; scope?: string | null; list?: string | null }, today = chicagoToday()): Promise<Record<string, unknown>> {
  const range = (query.range || 'month') as Range;
  if (!RANGES.includes(range)) throw new CrmError(400, 'bad_range', 'Choose which days to show.');
  // Without a school, every school this login may see. The route refuses one it may not.
  const ids = (query.scope && query.scope !== 'all' ? schoolsInScope(query.scope) : [...FIN_SCHOOLS]).filter(id => canSeeLocation(actor, id)) as string[];
  if (query.scope && !ids.length) throw new CrmError(403, 'forbidden', 'That scope is outside your schools.');
  if (query.list === 'students') return { view: 'doing', list: 'students', rows: await studentList(pool, ids) };
  if (query.list === 'coming') return { view: 'doing', list: 'coming', rows: (await stillToCome(pool, ids, today)).bills };
  if (query.list) throw new CrmError(400, 'bad_list', 'Unknown list.');
  const spans = spansOf(range, today);
  const money = async (days: Days | null) => {
    const by = new Map<string, Money>();
    if (!days) return by;
    for (const cell of await collectedRevenue(pool, ids, days.from, addDays(days.through, 1))) {
      const row = by.get(cell.locationId) || { revenueCents: 0, totalCents: 0 };
      by.set(cell.locationId, { revenueCents: row.revenueCents + cell.cents, totalCents: row.totalCents + collectedOf(cell).totalCents });
    }
    return by;
  };
  const [now, before, lastYear, first, students, coming, joined, left] = await Promise.all([
    money(spans.now), money(spans.before), money(spans.lastYear), firstDays(pool, ids), studentsNow(pool, ids), stillToCome(pool, ids, today), joinedPeople(pool, ids, spans.now), leftPeople(pool, ids, spans.now),
  ]);
  const add = (from: Map<string, Money>, list: string[]): Money => list.reduce((sum, id) => ({
    revenueCents: sum.revenueCents + (from.get(id)?.revenueCents || 0), totalCents: sum.totalCents + (from.get(id)?.totalCents || 0),
  }), { revenueCents: 0, totalCents: 0 });
  const compare = (from: Map<string, Money>, days: Days | null, list: string[]): Compared | null => {
    if (!days) return null;
    const have = list.filter(id => reaches(first.get(id), days));
    return have.length ? { ...add(from, have), againstCents: add(now, have).totalCents, missing: list.filter(id => !have.includes(id)) } : null;
  };
  const row = (id: string, kind: DoingRow['kind'], name: string, list: string[]): DoingRow => {
    const took = add(now, list);
    const sum = (read: (school: string) => number) => list.reduce((n, school) => n + read(school), 0);
    const paying = sum(school => students.get(school)?.paying || 0);
    return {
      id, kind, name, locationIds: list, ...took,
      before: compare(before, spans.before, list), lastYear: compare(lastYear, spans.lastYear, list),
      students: sum(school => students.get(school)?.students || 0), paying,
      joined: joined.filter(person => list.includes(person.locationId)).length, left: left.filter(person => list.includes(person.locationId)).length,
      revenuePerMemberCents: (range === 'month' || range === 'last') && paying ? Math.round(took.revenueCents / paying) : null,
      toComeCents: sum(school => coming.bySchool[school]?.cents || 0), toComeCount: sum(school => coming.bySchool[school]?.count || 0),
      goalCents: null,
    };
  };
  const brandOf = (id: string) => SCHOOL_META[id as keyof typeof SCHOOL_META].brand as string;
  return {
    view: 'doing', range, today, ...spans,
    schools: ids.map(id => row(id, 'school', SCHOOL_META[id as keyof typeof SCHOOL_META].name, [id])),
    // One school needs no total under it, and a brand with one school here is that school.
    groups: ids.length < 2 ? [] : GROUPS.map(group => ({ ...group, list: group.kind === 'all' ? ids : ids.filter(id => brandOf(id) === group.id) }))
      .filter(group => group.kind === 'all' || (group.list.length > 1 && group.list.length < ids.length)).map(group => row(group.id, group.kind, group.name, group.list)),
    people: { joined, left },
    toCome: { from: coming.from, through: coming.through, unsureCount: coming.unsureCount },
    firstDays: Object.fromEntries(ids.map(id => [id, first.get(id) || null])),
    goalsSet: false,
    charges: false,
  };
}
