/**
 * Flex and monthly memberships: cancel anytime, no 30-day notice.
 * Last day is the end of the period already paid for. No further bill, no refund.
 * A cancel gives up the current rate. Prepaid and other non-monthly plans keep
 * the date staff already chose.
 */
import { addDays } from './holds.ts';
import type { Sql } from './query.ts';

export const CANCEL_ANYTIME_NOTE =
  "You can cancel anytime. Your membership stays active through {date}. If you rejoin later, you'll join at the current rate.";

export const MEMBERSHIP_TERMS_LEAD = 'No contracts. No strings. Cancel anytime.';

export const BELT_TEST_NOTE = '2027 tuition includes all belt tests.';

const FLEX_OR_MONTHLY = new Set(['monthly', 'every_4_weeks']);

export function isFlexOrMonthly(cadence: string | null | undefined, interval?: string | null): boolean {
  const raw = String(cadence || interval || '').trim();
  return FLEX_OR_MONTHLY.has(raw);
}

/** Inclusive last day of access: paid-through, or the day before the next bill. */
export function paidThroughLastDay(input: {
  today: string;
  paidThroughOn?: string | null;
  nextBillOn?: string | null;
}): string {
  const paid = input.paidThroughOn || (input.nextBillOn ? addDays(input.nextBillOn, -1) : null);
  if (paid && paid >= input.today) return paid;
  return input.today;
}

export function cancelNote(lastDay: string): string {
  const pretty = new Date(lastDay + 'T12:00:00Z').toLocaleDateString('en-US', {
    timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric',
  });
  return CANCEL_ANYTIME_NOTE.replace('{date}', pretty);
}

export type CancelDates = {
  flexOrMonthly: boolean;
  lastDay: string;
  /** First day billing stops. The daily job ends the membership on this day. */
  effectiveOn: string;
  paidThroughOn: string | null;
  nextBillOn: string | null;
};

export async function membershipCancelDates(db: Sql, membershipId: string, today: string): Promise<CancelDates> {
  const row = (await db.query(
    `select ms.paid_through_on::text as paid_through_on, ms.next_bill_on::text as next_bill_on,
            ms.billing_cadence, p.interval::text as interval,
            (select coalesce(s.paid_through_on, ms.paid_through_on)::text
               from imported_billing_schedules s
              where s.membership_id = ms.id and s.schedule_status in ('active', 'paused')
              order by s.paid_through_on desc nulls last limit 1) as schedule_paid,
            (select coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text
               from imported_billing_schedules s
              where s.membership_id = ms.id and s.schedule_status in ('active', 'paused')
              order by coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on) desc nulls last limit 1) as schedule_next
       from memberships ms
       left join plans p on p.id = ms.plan_id
      where ms.id = $1`,
    [membershipId],
  )).rows[0] as Record<string, unknown> | undefined;
  const paidThroughOn = (row?.schedule_paid || row?.paid_through_on || null) as string | null;
  const nextBillOn = (row?.schedule_next || row?.next_bill_on || null) as string | null;
  const flexOrMonthly = isFlexOrMonthly(row?.billing_cadence as string | null, row?.interval as string | null);
  const lastDay = flexOrMonthly
    ? paidThroughLastDay({ today, paidThroughOn, nextBillOn })
    : today;
  return {
    flexOrMonthly,
    lastDay,
    effectiveOn: addDays(lastDay, 1),
    paidThroughOn,
    nextBillOn,
  };
}

/** Stop the next draft. Access stays through the paid-through day. Returns the dates that were cleared. */
export async function clearNextBill(db: Sql, membershipId: string): Promise<{ nextBillOn: string | null; scheduleNextBillOn: string | null }> {
  const before = (await db.query(
    `select ms.next_bill_on::text as next_bill_on,
            (select coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text
               from imported_billing_schedules s
              where s.membership_id = ms.id and s.schedule_status in ('active', 'paused')
              order by s.id limit 1) as schedule_next
       from memberships ms where ms.id = $1`,
    [membershipId],
  )).rows[0];
  await db.query(`update memberships set next_bill_on = null where id = $1`, [membershipId]);
  await db.query(
    `update imported_billing_schedules
        set crm_next_bill_on = null, crm_date_owned = true
      where membership_id = $1 and schedule_status in ('active', 'paused')`,
    [membershipId],
  );
  return {
    nextBillOn: before?.next_bill_on ? String(before.next_bill_on) : null,
    scheduleNextBillOn: before?.schedule_next ? String(before.schedule_next) : null,
  };
}

export async function restoreNextBill(db: Sql, membershipId: string, nextBillOn: string | null, scheduleNextBillOn: string | null): Promise<void> {
  if (nextBillOn) await db.query(`update memberships set next_bill_on = $2::date where id = $1 and next_bill_on is null`, [membershipId, nextBillOn]);
  if (scheduleNextBillOn) {
    await db.query(
      `update imported_billing_schedules
          set crm_next_bill_on = $2::date, crm_date_owned = true
        where membership_id = $1 and schedule_status in ('active', 'paused') and crm_next_bill_on is null`,
      [membershipId, scheduleNextBillOn],
    );
  }
}

export async function markRateNotKept(db: Sql, membershipId: string): Promise<void> {
  await db.query(`update memberships set rate_kept = false where id = $1`, [membershipId]);
}

export async function restoreRateKept(db: Sql, membershipId: string): Promise<void> {
  await db.query(`update memberships set rate_kept = true where id = $1`, [membershipId]);
}

/**
 * Current published price for a rejoin. A grandfathered or unlisted plan uses
 * the public plan of the same school and program when one exists.
 */
export async function currentPublishedCents(db: Sql, membershipId: string): Promise<number | null> {
  const row = (await db.query(
    `select p.location_id, p.program::text as program, p.amount_cents, p.public_sale, p.grandfathered, p.interval::text as interval
       from memberships ms join plans p on p.id = ms.plan_id
      where ms.id = $1`,
    [membershipId],
  )).rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  if (row.public_sale === true && row.grandfathered !== true) return Number(row.amount_cents);
  const published = (await db.query(
    `select amount_cents from plans
      where location_id = $1 and program::text = $2 and public_sale and not grandfathered and amount_cents > 0
        and interval::text = $3
      order by amount_cents, id limit 1`,
    [row.location_id, row.program, row.interval],
  )).rows[0];
  return published ? Number(published.amount_cents) : Number(row.amount_cents);
}

export async function applyCurrentRateOnRejoin(db: Sql, membershipId: string): Promise<void> {
  const kept = (await db.query(`select rate_kept from memberships where id = $1`, [membershipId])).rows[0];
  if (!kept || kept.rate_kept !== false) return;
  const cents = await currentPublishedCents(db, membershipId);
  if (cents == null) return;
  await db.query(
    `update imported_billing_schedules
        set amount_cents = $2, discount_bps = 0, rate_2027_cents = null, rate_source = null,
            rate_effective_on = null, crm_amount_owned = true
      where membership_id = $1`,
    [membershipId, cents],
  );
  await db.query(`update memberships set rate_kept = true where id = $1`, [membershipId]);
}
