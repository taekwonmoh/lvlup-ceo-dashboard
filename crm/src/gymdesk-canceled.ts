/**
 * Students canceled in the CRM whom GymDesk still lists on a plan the CRM does not know, most
 * often because the plan was renamed there. A load never starts them again: it saves the billing
 * line as stopped, with no membership, and staff are asked. Reactivating the student is the way
 * back, and the next load then brings the plan in.
 */
import type { Queryable } from './payment-link.ts';
import { schoolsTakenOver } from './billing-next-run.ts';
import { asDay, chicagoToday } from './dates.ts';

/** SQL: the student behind a GymDesk member number. */
const studentSql = (gymdeskId: string) => `coalesce((select x.id from members x where x.firebase_student_key = 'gymdesk_' || ${gymdeskId}),
  (select e.entity_id from external_ids e where e.system = 'gymdesk' and e.entity_type = 'member' and e.value = ${gymdeskId} limit 1))`;

/** Somebody canceled this student in the CRM. The load itself only ever writes active or hold. */
export async function canceledStudent(db: Queryable, gymdeskId: string): Promise<boolean> {
  const row = (await db.query(`select m.status::text as status from members m where m.id = ${studentSql('$1::text')}`, [gymdeskId])).rows[0];
  return row?.status === 'cancelled';
}

export type StillListed = {
  scheduleId: string; memberId: string; familyId: string | null; memberNames: string; locationId: string;
  planName: string; amountCents: number;
  /** GymDesk's own next bill. */
  nextBillOn: string | null;
  canceledOn: string | null;
  /** False where the CRM bills the school: GymDesk charges nobody there any more. */
  gymdeskCharges: boolean;
};

/** Canceled here, listed on a plan in the newest load, and nobody has answered yet. */
export async function canceledButListed(db: Queryable, locationIds: string[], today = chicagoToday()): Promise<StillListed[]> {
  const takenOver = await schoolsTakenOver(db, today);
  return (await db.query(
    `select s.id::text as id, m.id::text as member_id, m.family_id::text as family_id, btrim(concat_ws(' ', m.first_name, m.last_name)) as names, s.location_id,
            s.plan_name, s.amount_cents, s.gymdesk_next_bill_on::text as next_on, m.canceled_on::text as canceled_on
       from imported_billing_schedules s join members m on m.id = ${studentSql('s.gymdesk_member_id')}
      where s.source = 'gymdesk' and s.membership_id is null and s.schedule_status = 'cancelled' and not s.crm_date_owned and s.gymdesk_missing_at is null
        and s.location_id = any($1::text[]) and m.status = 'cancelled'
      order by names, s.id`,
    [locationIds],
  )).rows.map(row => ({
    scheduleId: String(row.id), memberId: String(row.member_id), familyId: row.family_id ? String(row.family_id) : null, memberNames: String(row.names), locationId: String(row.location_id),
    planName: String(row.plan_name), amountCents: Number(row.amount_cents), nextBillOn: asDay(row.next_on), canceledOn: asDay(row.canceled_on),
    gymdeskCharges: !takenOver(String(row.location_id)),
  }));
}

/** "Leave canceled": the same line is not asked about again. False when there is nothing to answer any more. */
export async function leaveCanceled(db: Queryable, scheduleId: string): Promise<boolean> {
  return ((await db.query(
    `update imported_billing_schedules set crm_date_owned = true
      where id = $1 and source = 'gymdesk' and membership_id is null and schedule_status = 'cancelled' and not crm_date_owned returning id`, [scheduleId],
  )).rows.length) > 0;
}
