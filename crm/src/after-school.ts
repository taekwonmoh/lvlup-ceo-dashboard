/**
 * After School, Go Ninja Waunakee only.
 *
 *   GET /v1/goninja/after-school?locationId=goninjaW&on=YYYY-MM-DD
 *
 * The list is every student on a live After School membership, with what is on file for safety
 * and who is here. The weekly price and the next bill show only on a login that may see
 * billing. Nothing here charges or changes a bill.
 * `camp` is the camp in Waunakee that day. There is no After School then, so nobody "comes today",
 * and a child who was checked in anyway stays on the list.
 */
import { listExtras } from './after-school-spots.ts';
import { canSeeStatements } from './family-scope.ts';
import { isGoNinjaAfterschool } from './billing.ts';
import { dueDateOf, scheduledCents } from './billing-plan.ts';
import { isDesk, isManager, needAfterSchool, refuse, type Answer, type Ctx, type Db } from './gn-access.ts';
import { atLocation, loadKids, type KidView } from './gn-kids.ts';
import { loadVisits } from './gn-visits.ts';
import { AFTER_SCHOOL_AT, isDay, plusDays, WEEKDAYS, weekdayOf } from './gn-words.ts';

export type Tuition = { weeklyCents: number | null; nextBillOn: string | null; declined: boolean; sharedWith: string[] };
export type AfterSchoolStay = { memberId: string; membershipId: string; startsOn: string | null; lastDay: string | null; tuition: Tuition };
/** `backOn`: they have a last day, and this is the first day they are back after it. */
export type AfterSchoolStudent = AfterSchoolStay & { backOn: string | null };

/**
 * Every live After School membership whose last day has not passed on `on`, the earliest first. A child who
 * leaves and comes back has two. A GymDesk billing line says which membership it is; without one, its plan does.
 */
export async function afterSchoolStays(db: Db, on: string, memberId: string | null = null): Promise<AfterSchoolStay[]> {
  const rows = (await db.query(
    `select mm.member_id::text as member_id, ms.id::text as membership_id, ms.started_on::text as started_on, ms.ends_on::text as ends_on, p.name as plan_name, p.amount_cents as plan_cents,
            (select min(c.effective_on)::text from scheduled_cancellations c where c.membership_id = ms.id and c.status = 'scheduled') as cancel_on,
            (select jsonb_agg(jsonb_build_object('plan', s.plan_name, 'amount', s.amount_cents, 'discount', s.discount_bps, 'rate', s.rate_2027_cents, 'rateOn', s.rate_effective_on::text,
                       'crm', s.crm_next_bill_on::text, 'gymdesk', s.gymdesk_next_bill_on::text,
                       'declined', exists (select 1 from recurring_billing_items i where i.schedule_id = s.id and i.live_claim and ((i.status = 'declined' and i.reason is distinct from 'payment_disputed')
                         or (i.status = 'split' and exists (select 1 from recurring_billing_shares x where x.item_id = i.id and x.status = 'declined' and x.reason is distinct from 'payment_disputed')))))
                     order by (s.gymdesk_missing_at is null) desc, s.imported_at desc, s.id)
               from imported_billing_schedules s where s.membership_id = ms.id and s.location_id = ms.location_id and s.schedule_status in ('active', 'paused')) as lines,
            (select jsonb_agg(btrim(o.first_name) order by o.first_name, o.id) from membership_members x join members o on o.id = x.member_id
              where x.membership_id = ms.id and o.id <> m.id and o.status::text not in ('cancelled', 'inactive')) as shared
       from memberships ms join membership_members mm on mm.membership_id = ms.id join members m on m.id = mm.member_id left join plans p on p.id = ms.plan_id
      where ms.location_id = $1 and ms.status::text in ('active', 'past_due', 'hold', 'pending_cancel') and m.status::text not in ('cancelled', 'inactive')
        and (ms.ends_on is null or ms.ends_on >= $2::date) and ($3::uuid is null or mm.member_id = $3)
      order by ms.started_on nulls first, ms.id`, [AFTER_SCHOOL_AT, on, memberId])).rows;
  const stays: AfterSchoolStay[] = [];
  for (const row of rows) {
    const lines = (row.lines || []) as Record<string, any>[];
    const line = lines.find(one => isGoNinjaAfterschool(AFTER_SCHOOL_AT, one.plan));
    if (!line && (lines.length || !isGoNinjaAfterschool(AFTER_SCHOOL_AT, String(row.plan_name || '')))) continue;
    const due = line ? dueDateOf({ crm_next_bill_on: line.crm, gymdesk_next_bill_on: line.gymdesk }) : null;
    const billed = due && !(row.ends_on && due > row.ends_on) && !(row.cancel_on && due >= row.cancel_on) ? due : null;
    stays.push({
      memberId: row.member_id, membershipId: row.membership_id, startsOn: row.started_on, lastDay: row.ends_on,
      tuition: {
        weeklyCents: line ? scheduledCents({ amountCents: Number(line.amount), discountBps: Number(line.discount), rate2027Cents: line.rate, rateEffectiveOn: line.rateOn }, due || on).amountCents : row.plan_cents ?? null,
        nextBillOn: billed, declined: line?.declined === true, sharedWith: row.shared || [],
      },
    });
  }
  return stays;
}

/** One row for each child: the membership they are on, or the one that starts next. */
export function oneForEach(stays: AfterSchoolStay[]): AfterSchoolStudent[] {
  const students = new Map<string, AfterSchoolStudent>();
  for (const stay of stays) {
    const first = students.get(stay.memberId);
    if (!first) students.set(stay.memberId, { ...stay, backOn: null });
    else if (!first.backOn && first.lastDay && stay.startsOn && stay.startsOn > first.lastDay) first.backOn = stay.startsOn;
  }
  return [...students.values()];
}
export const afterSchoolStudents = async (db: Db, on: string, memberId: string | null = null): Promise<AfterSchoolStudent[]> => oneForEach(await afterSchoolStays(db, on, memberId));

/** The Go Ninja camp in Waunakee on `on`: a no-school day or a camp week. Then there is no After School. */
async function campOn(db: Db, on: string): Promise<{ id: string; name: string } | null> {
  return (await db.query(
    `select s.id::text as id, s.name from gn_sessions s join gn_session_days d on d.session_id = s.id
      where s.location_id = $1 and s.kind in ('no_school_day', 'summer_week') and s.status = 'on' and d.on_day = $2 order by s.kind, s.created_at, s.id limit 1`, [AFTER_SCHOOL_AT, on])).rows[0] as { id: string; name: string } ?? null;
}

/** Every camp day in Waunakee between two days, with the name of the camp. */
export async function campDays(db: Db, from: string, to: string): Promise<Map<string, string>> {
  return new Map((await db.query(
    `select d.on_day::text as day, min(s.name) as name from gn_sessions s join gn_session_days d on d.session_id = s.id
      where s.location_id = $1 and s.kind in ('no_school_day', 'summer_week') and s.status = 'on' and d.on_day between $2::date and $3::date group by 1`, [AFTER_SCHOOL_AT, from, to])).rows.map(row => [String(row.day), String(row.name)]));
}

type Row = KidView & { comesToday: boolean; startsOn: string | null; startsLater: boolean; lastDay: string | null; backOn: string | null; tuition: Tuition | null };

export async function afterSchool(ctx: Ctx): Promise<Answer> {
  const { pool, actor, sides, search, today } = ctx;
  needAfterSchool(ctx, search.get('locationId') || AFTER_SCHOOL_AT);
  const on = search.get('on') || today;
  if (!isDay(on) || on > today || on < plusDays(today, -60)) throw refuse(400, 'bad_date', 'Choose today or one of the last 60 days.');
  const students = await afterSchoolStudents(pool, on);
  const visits = await loadVisits(pool, { on, sessionId: null });
  // A child who was here stays on that day's list, also when the membership ended since.
  const { byKid, byMember } = await loadKids(pool, actor, today, { memberIds: students.map(student => student.memberId), kidIds: [...visits.keys()], twins: true });
  const camp = sides.camps.includes(AFTER_SCHOOL_AT) ? await campOn(pool, on) : null;
  // Nothing on file about days is every school day, Monday to Friday.
  const money = canSeeStatements(actor, AFTER_SCHOOL_AT), weekday = camp ? undefined : WEEKDAYS[weekdayOf(on) - 1];
  const kids: Row[] = students.map(student => {
    const kid = atLocation(byMember.get(student.memberId)!, AFTER_SCHOOL_AT);
    const startsLater = !!student.startsOn && student.startsOn > on;
    return {
      ...kid, visit: kid.kidId ? visits.get(kid.kidId) ?? null : null, comesToday: !startsLater && !!weekday && (!kid.days || kid.days.includes(weekday)),
      startsOn: student.startsOn, startsLater, lastDay: student.lastDay, backOn: student.backOn, tuition: money ? student.tuition : null,
    };
  });
  for (const [kidId, visit] of visits) {
    if (!kids.some(kid => kid.kidId === kidId)) kids.push({ ...atLocation(byKid.get(kidId)!, AFTER_SCHOOL_AT), visit, comesToday: true, startsOn: null, startsLater: false, lastDay: null, backOn: null, tuition: null });
  }
  kids.sort((a, b) => a.first.localeCompare(b.first, 'en') || a.last.localeCompare(b.last, 'en') || String(a.memberId).localeCompare(String(b.memberId)));
  const lines = [...visits.values()];
  // Spots, the waitlist, and settings: nothing is added while that part is off.
  const { may, ...extras } = on === today ? await listExtras(ctx) : {};
  return {
    status: 200,
    body: {
      locationId: AFTER_SCHOOL_AT, on, camp, canCheckIn: on === today, count: kids.filter(kid => !kid.startsLater).length,
      here: lines.filter(visit => !visit.leftAt).length, pickedUp: lines.filter(visit => visit.leftAt).length,
      may: { facts: true, same: isDesk(actor), takeOffMayNot: isManager(actor), pickupNames: isDesk(actor), money, ...may }, ...extras, kids,
    },
  };
}
