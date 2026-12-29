/**
 * One test for "this student is on this membership", used wherever a discount or a free item is
 * only for some memberships.
 *
 *   A student is on a group when they have a live plan in that group (not ended, no end day or an
 *   end day today or later), or a saved change that is not applied yet to a plan in that group.
 *
 * The second half matters. A new ADP upgrade keeps the old plan for two more months and is saved as
 * a later change. Those students come for their free weapon in exactly those two months, and a look
 * at today's plan alone would miss them.
 *
 * The plan names of a membership come from loadStudents, so this agrees with class access. TIER_SQL
 * is the same test as SQL text for the prepared SQL files. A test holds that the two agree.
 */
import { LVLUP_SQL, loadStudents, PLAN_NAMES_SQL, type PlanGroup } from './class-access.ts';
import { chicagoToday } from './dates.ts';
import type { Sql } from './query.ts';

/** The students of `memberIds` who are on one of `groups` today. */
export async function onTier(db: Sql, memberIds: string[], groups: string[], today = chicagoToday()): Promise<Set<string>> {
  const on = new Set<string>();
  const ids = [...new Set(memberIds.filter(Boolean))];
  if (!ids.length || !groups.length) return on;
  const students = await loadStudents(db, ids, today, today);
  for (const [id, student] of students) {
    const fits = student.memberships.some(row => {
      if (row.ended) return false;
      const live = !row.endsOn || row.endsOn >= today;
      return (live && row.plans.some(plan => !!plan.group && groups.includes(plan.group)))
        || (!!row.nextPlan?.group && groups.includes(row.nextPlan.group));
    });
    if (fits) on.add(id);
  }
  return on;
}

/** The groups each student is on today, for a page that shows several rules at once. */
export async function tiersOf(db: Sql, memberIds: string[], today = chicagoToday()): Promise<Map<string, Set<PlanGroup>>> {
  const out = new Map<string, Set<PlanGroup>>();
  const ids = [...new Set(memberIds.filter(Boolean))];
  if (!ids.length) return out;
  const students = await loadStudents(db, ids, today, today);
  for (const [id, student] of students) {
    const groups = new Set<PlanGroup>();
    for (const row of student.memberships) {
      if (row.ended) continue;
      if (!row.endsOn || row.endsOn >= today) for (const plan of row.plans) if (plan.group) groups.add(plan.group);
      if (row.nextPlan?.group) groups.add(row.nextPlan.group);
    }
    out.set(id, groups);
  }
  return out;
}

/**
 * The same test as SQL text: one row for each student and each group they are on today, as
 * (member_id uuid, plan_group text). It takes no parameter, so a prepared file can use it as it is:
 *
 *   select member_id from (<TIER_SQL>) tier where plan_group = 'adp'
 *
 * Today is the day in Chicago. A membership that was ended or replaced counts for nothing. Like
 * loadStudents, only the next saved change of a membership is read.
 */
export const TIER_SQL = `
select distinct mm.member_id, grp.plan_group
  from membership_members mm
  join memberships ms on ms.id = mm.membership_id
  cross join lateral ${PLAN_NAMES_SQL} has
  cross join lateral (
    select c.plan_group
      from unnest(has.names) as n(name)
      join class_access_plans c on c.name_key = public.class_name_key(n.name)
     where ms.ends_on is null or ms.ends_on >= (now() at time zone 'America/Chicago')::date
    union
    select c.plan_group
      from (select t.to_plan_id from membership_transfers t
             where t.membership_id = ms.id and t.applied_at is null
             order by t.effective_on limit 1) tr
      join plans p on p.id = tr.to_plan_id
      join class_access_plans c on c.name_key = public.class_name_key(p.name)
  ) grp
 where ms.status::text not in ('superseded', 'cancelled')
   and ms.location_id in ${LVLUP_SQL}`;
