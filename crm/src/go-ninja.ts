/**
 * Go Ninja classes are sold by the session. So a Go Ninja membership has no family hold, whatever
 * is saved in Settings. A student who is in both programs has one for the LVLUP membership only,
 * and Go Ninja goes on as it was. Staff keep their own hold tools for Go Ninja.
 */
import { CrmError } from './errors.ts';

const IDS: readonly string[] = ['goninjaW', 'goninjaV'];
export const isGoNinja = (locationId: string) => IDS.includes(locationId);

/** SQL: the Go Ninja locations. */
export const GO_NINJA_SQL = `('goninjaW', 'goninjaV')`;
const LIVE = `('trial', 'active', 'hold', 'past_due', 'pending_cancel')`;

/** SQL: this student has a Go Ninja membership. */
export const inGoNinjaSql = (memberId: string) =>
  `exists (select 1 from membership_members gn_m join memberships gn on gn.id = gn_m.membership_id
            where gn_m.member_id = ${memberId} and gn.status::text in ${LIVE} and gn.location_id in ${GO_NINJA_SQL})`;

/** SQL: something at this location comes with the student's Go Ninja membership, so an LVLUP hold does not touch it. */
export const goNinjaVisitSql = (memberId: string, locationId: string) =>
  `(coalesce(${locationId} in ${GO_NINJA_SQL}, false) and ${inGoNinjaSql(memberId)})`;

/**
 * SQL: the LVLUP school whose rules a student follows. Their own school, or the school of their
 * LVLUP membership when their own is Go Ninja. Null for a student who is only in Go Ninja.
 */
export const lvlupSchoolSql = (member: string) => {
  const plan = (where: string) => `from membership_members lv_m join memberships lv on lv.id = lv_m.membership_id
    where lv_m.member_id = ${member}.id and lv.status::text not in ('cancelled', 'superseded')${where}`;
  const lvlup = ` and lv.location_id not in ${GO_NINJA_SQL}`;
  return `coalesce(
    case when ${member}.location_id not in ${GO_NINJA_SQL} and (exists (select 1 ${plan(lvlup)}) or not exists (select 1 ${plan('')})) then ${member}.location_id end,
    (select lv.location_id ${plan(lvlup)} order by lv.started_on desc nulls last, lv.id limit 1))`;
};

/** What a family is told when they ask for a hold at Go Ninja. */
export const refuseGoNinja = () => new CrmError(409, 'go_ninja', 'Go Ninja classes are sold by the session, so there is no hold. Ask the front desk if you have a question.');
