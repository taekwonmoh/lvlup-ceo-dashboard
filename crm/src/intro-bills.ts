/**
 * Which bills the same-day intro credit is for, and what staff take off each one by hand.
 *
 * The credit follows the student's own membership. Its school, price, and dates are read from
 * the billing schedule each time, so a hold, a new date, or another school never leaves it behind.
 * Reads only. intro-credit.ts decides who gets the credit and saves it.
 */
import { cadenceOf, stepCadence, type Cadence } from './billing.ts';
import type { Queryable } from './payment-link.ts';

/** SQL: the schedule that bills the student of intro credit `i` now, in the credit's own brand. The membership it was given for comes first. */
export const INTRO_BILL = `lateral (
  select s.membership_id::text as membership_id, s.location_id, s.billing_cadence as cadence, s.amount_cents, coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text as due_on
    from membership_members mm join imported_billing_schedules s on s.membership_id = mm.membership_id join locations l on l.id = s.location_id
   where mm.member_id = i.member_id and s.schedule_status in ('active', 'paused') and l.brand::text = i.brand
   order by s.membership_id = i.membership_id desc, s.id limit 1)`;

/** The payments before `until` that the credit lowers, and what is left of it on that day. */
export function introDates(firstOn: string, cadence: Cadence, priceCents: number, creditCents: number, until: string): { dates: Array<{ on: string; cents: number }>; left: number } {
  const dates = [];
  let left = creditCents;
  for (let on = firstOn; left > 0 && on < until; on = stepCadence(on, cadence, Number(firstOn.slice(8, 10)))) {
    const cents = Math.min(left, priceCents);
    dates.push({ on, cents });
    left -= cents;
  }
  return { dates, left };
}

export type IntroBill = {
  membershipId: string;
  /** The day they enrolled. Money the desk took from them since then can only be for this membership. */
  since: string;
  firstOn: string;
  /** What staff take off by hand, by bill date. Empty when the credit is in the ledger. */
  byHand: Array<{ on: string; cents: number }>;
};

/** The intro credits of these students that were not canceled. */
export async function loadIntroBills(db: Queryable, memberIds: string[]): Promise<IntroBill[]> {
  if (!memberIds.length) return [];
  return (await db.query(
    `select b.membership_id, b.cadence, i.taken_by, i.amount_cents, i.first_price_cents, i.first_payment_on::text as first_on,
            to_char(i.created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as since
       from intro_credits i join ${INTRO_BILL} b on true
      where i.member_id = any($1::uuid[]) and i.undone_at is null order by i.id`,
    [memberIds],
  )).rows.map((row): IntroBill => {
    const cadence = cadenceOf(row.cadence == null ? null : String(row.cadence));
    const firstOn = String(row.first_on);
    return {
      membershipId: String(row.membership_id), since: String(row.since), firstOn,
      byHand: cadence && row.taken_by === 'desk' ? introDates(firstOn, cadence, Number(row.first_price_cents), Number(row.amount_cents), '9999-12-31').dates : [],
    };
  });
}

/** What staff take off one bill themselves. Nothing once the CRM collects, because the credit is in the ledger then. */
export function introByHand(intros: IntroBill[], bill: { membershipId: string | null; dueOn: string; startOn: string | null }): number {
  if (bill.startOn && bill.dueOn >= bill.startOn) return 0;
  return intros.filter(row => row.membershipId === bill.membershipId)
    .reduce((sum, row) => sum + (row.byHand.find(date => date.on === bill.dueOn)?.cents || 0), 0);
}

/** The day they enrolled, when this is the first bill of a membership that got the credit. */
export const introSince = (intros: IntroBill[], bill: { membershipId: string | null; dueOn: string }): string | null =>
  intros.find(row => row.membershipId === bill.membershipId && row.firstOn === bill.dueOn)?.since || null;
