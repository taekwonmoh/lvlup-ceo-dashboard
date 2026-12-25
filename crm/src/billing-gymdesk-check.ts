/**
 * Families GymDesk still drafts after the CRM started billing them. Reads only.
 *
 * Before a bill is charged, a GymDesk payment for it settles it. A payment loaded after the
 * charge means the family paid twice for that month, and will again until somebody stops
 * GymDesk. The student's next bill waits for a person.
 */
import type { Sql } from './query.ts';
import type { Queryable } from './payment-link.ts';
import { importedCentsSql, importedInLedgerSql, importedPriceSql } from './payments-ledger.ts';

/** GymDesk's words for a payment that went through. */
export const GYMDESK_PAID = `('paid', 'settled', 'approved', 'captured', 'success', 'succeeded', 'charged')`;
/** SQL: a GymDesk payment that is for tuition, as far as its category says. */
export const gymdeskTuitionSql = (alias: string) =>
  `coalesce(${alias}.payment_class, ${alias}.kind) !~* '(retail|merch|product|shop|point of sale|event|camp|party|testing|tournament)'`;

/** How far from a bill date a payment can be and still clearly be for it. */
export function matchDays(cadence: string | null): number {
  return cadence === 'weekly' ? 3 : cadence === 'every_2_weeks' ? 6 : 10;
}

/** One month both systems collected. itemId is the bill the CRM charged. */
export type PaidTwice = {
  itemId: string; scheduleId: string; membershipId: string | null; familyId: string | null; memberId: string | null; memberNames: string;
  locationId: string; gymdeskMemberId: string; dueOn: string; chargedCents: number; gymdeskRef: string; gymdeskCents: number; gymdeskOn: string;
};

/**
 * SQL, one row per bill the CRM charged that GymDesk was also paid for. A payment that is
 * used on a bill, or a charge or payment that was given back, is explained. $1: schools.
 */
export const PAID_TWICE_SQL = `
  select i.id::text as item_id, i.schedule_id::text as schedule_id, i.membership_id::text as membership_id, ms.family_id::text as family_id,
         i.location_id, s.gymdesk_member_id, i.bill_date::text as due_on, coalesce(shared.cents, i.total_cents) as total_cents, p.gymdesk_ref, p.cents, p.on_day::text as on_day,
         (select min(mm.member_id::text) from membership_members mm where mm.membership_id = ms.id) as member_id,
         (select string_agg(btrim(concat_ws(' ', m.first_name, m.last_name)), ', ' order by m.first_name, m.id)
            from membership_members mm join members m on m.id = mm.member_id where mm.membership_id = ms.id) as names
    from recurring_billing_items i
    join imported_billing_schedules s on s.id = i.schedule_id and s.gymdesk_member_id <> ''
    left join memberships ms on ms.id = i.membership_id
    join lateral (
      select ip.gymdesk_ref, ${importedCentsSql('ip')} as cents, coalesce(ip.scheduled_on, ip.paid_on) as on_day
        from imported_payments ip
       where ip.location_id = i.location_id and ip.gymdesk_member_id = s.gymdesk_member_id and lower(ip.status) in ${GYMDESK_PAID}
         and ip.paid_on between i.bill_date - 45 and i.bill_date + 45
         and abs(coalesce(ip.scheduled_on, ip.paid_on) - i.bill_date) <= case s.billing_cadence when 'weekly' then ${matchDays('weekly')} when 'every_2_weeks' then ${matchDays('every_2_weeks')} else ${matchDays('monthly')} end
         and ${gymdeskTuitionSql('ip')} and ${importedCentsSql('ip')} * 10 >= i.amount_cents
         and not ${importedInLedgerSql('ip')}
         and not exists (select 1 from recurring_billing_items u
                          where u.settled_with @> jsonb_build_array(jsonb_build_object('source', 'gymdesk', 'ref', ip.gymdesk_ref)))
         -- The regular payment for another plan of the same student.
         and not exists (select 1 from imported_billing_schedules o
                          where o.location_id = ip.location_id and o.gymdesk_member_id = ip.gymdesk_member_id and o.id <> s.id and o.schedule_status = 'active'
                            and abs(${importedPriceSql('ip')} - o.amount_cents) * 10 <= o.amount_cents and abs(${importedPriceSql('ip')} - i.amount_cents - i.credit_cents) * 10 > i.amount_cents + i.credit_cents)
    ) p on true
    -- A split bill counts once a card was charged for a share, until that money is given back.
    left join lateral (
      select sum(x.total_cents)::int as cents from recurring_billing_shares x
       where x.item_id = i.id and x.status = 'paid' and x.gateway_transaction_id is not null
         and coalesce((select -sum(r.amount_cents) from manual_payments r where r.billing_share_id = x.id and r.entry_type <> 'payment'), 0) * 10 < x.amount_cents * 9) shared on true
   where i.location_id = any($1::text[]) and (i.status = 'charged' or (i.status in ('split', 'settled') and shared.cents > 0)) and i.amount_cents > 0
     and not exists (select 1 from billing_charge_ledger l where l.membership_id = i.membership_id and l.period_on = i.bill_date
                      and l.refunded_cents * 10 >= l.amount_cents * 9)`;

export async function paidTwice(db: Queryable, input: { locationIds: string[]; on: string; gymdeskIds?: string[] }): Promise<PaidTwice[]> {
  return (await db.query(
    `select * from (${PAID_TWICE_SQL}) q where q.due_on::date between $2::date - 120 and $2::date and ($3::text[] is null or q.gymdesk_member_id = any($3::text[]))
      order by q.due_on, q.item_id, q.gymdesk_ref`,
    [input.locationIds, input.on, input.gymdeskIds ?? null],
  )).rows.map(row => ({
    itemId: String(row.item_id), scheduleId: String(row.schedule_id), membershipId: row.membership_id == null ? null : String(row.membership_id),
    familyId: row.family_id == null ? null : String(row.family_id), memberId: row.member_id == null ? null : String(row.member_id), memberNames: String(row.names || ''),
    locationId: String(row.location_id), gymdeskMemberId: String(row.gymdesk_member_id), dueOn: String(row.due_on), chargedCents: Number(row.total_cents),
    gymdeskRef: String(row.gymdesk_ref), gymdeskCents: Number(row.cents), gymdeskOn: String(row.on_day),
  }));
}

/**
 * A person looked at these double payments and answered the student's next bill, so they stop
 * holding it. Each payment is put on the bill it doubled, and never pays another one.
 */
export async function markPaidTwiceSeen(db: Sql, found: PaidTwice[]): Promise<void> {
  for (const row of found) {
    await db.query(
      `update recurring_billing_items set settled_with = settled_with || $2::jsonb, updated_at = now()
        where id = $1 and not exists (select 1 from recurring_billing_items u where u.settled_with @> $3::jsonb)`,
      [row.itemId, JSON.stringify([{ source: 'gymdesk', ref: row.gymdeskRef, cents: row.gymdeskCents }]), JSON.stringify([{ source: 'gymdesk', ref: row.gymdeskRef }])],
    );
  }
}
