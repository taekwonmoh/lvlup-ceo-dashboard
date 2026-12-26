/**
 * Payments GymDesk could not collect and nothing later paid. GymDesk stopped charging on
 * December 25, 2026, so nobody tries these again, and the CRM bills nobody for them.
 *
 * They are shown beside Past due and never added to it: the CRM cannot tell a payment that is
 * owed from one somebody waived in GymDesk. Reads only.
 */
import { addDays } from './billing.ts';
import { asDay } from './dates.ts';
import { NO_MEMBER } from './gymdesk-payment-pairs.ts';
import { importedCentsSql, importedCoversSql, importedPriceSql, movedMoneySql } from './payments-ledger.ts';
import type { Queryable } from './payment-link.ts';

export type UnpaidGymdeskFailure = {
  locationId: string; memberId: string | null; familyId: string | null; memberName: string; description: string; failedOn: string; amountCents: number;
};

/** How far back is still worth a phone call. */
export const LOOK_BACK_DAYS = 60;

/** SQL: which bill a GymDesk row is about. */
const BILL = `coalesce(nullif(ip.invoice_ref, ''), ip.scheduled_on::text, to_char(ip.paid_on, 'YYYY-MM') || ':' || ${importedPriceSql('ip')})`;

/** SQL: the member number says who this is. GymDesk gives everybody it has no number for the same words. */
const NUMBERED = (a: string) => `coalesce(${a}.gymdesk_member_id, '') not in ('', '${NO_MEMBER}')`;

/** SQL: `p` was paid by the person `f` is about: the same number, or without one the same student or the same name. */
const SAME_PERSON = `(case when ${NUMBERED('f')} then p.gymdesk_member_id = f.gymdesk_member_id
        else p.member_id = f.member_id or (btrim(coalesce(f.billed_to, '')) <> '' and lower(btrim(p.billed_to)) = lower(btrim(f.billed_to))) end)`;

/** With no invoice and no day to compare, a payment later than this is probably the next month's. */
const SOON_DAYS = 20;

/** SQL: `p` paid the bill in `f`, and not another month: the same invoice, or else the same scheduled day. */
const SAME_BILL = `(case when coalesce(p.invoice_ref, '') <> '' and coalesce(f.invoice_ref, '') <> '' then p.invoice_ref = f.invoice_ref
        when p.scheduled_on is not null and f.scheduled_on is not null then p.scheduled_on = f.scheduled_on
        else p.paid_on <= f.paid_on + ${SOON_DAYS} end)`;

export async function unpaidGymdeskFailures(db: Queryable, locationIds: string[], today: string): Promise<UnpaidGymdeskFailure[]> {
  return (await db.query(
    `select f.*, m.family_id::text as family_id, coalesce(nullif(btrim(concat_ws(' ', m.first_name, m.last_name)), ''), f.billed_to, '') as name
       from (
         -- GymDesk writes a row for each try. The newest one of a bill stands for all of them.
         select distinct on (ip.location_id, ip.gymdesk_member_id, coalesce(ip.member_id::text, ip.billed_to, ''), ${BILL})
                ip.id, ip.location_id, ip.gymdesk_member_id, ip.member_id, ip.paid_on, ip.scheduled_on, ip.invoice_ref, ip.billed_to, coalesce(ip.description, '') as description, ${importedPriceSql('ip')} as cents
           from imported_payments ip
          where ip.location_id = any($1::text[]) and ip.paid_on between $2::date and $3::date
            and lower(btrim(coalesce(ip.status, ''))) in ('failed', 'declined', 'overdue', 'past_due', 'error')
            and ${movedMoneySql('ip.kind')} and ${importedPriceSql('ip')} > 0
          order by ip.location_id, ip.gymdesk_member_id, coalesce(ip.member_id::text, ip.billed_to, ''), ${BILL}, ip.paid_on desc, ip.id
       ) f left join members m on m.id = f.member_id
      -- Paid later, in GymDesk or here, for about as much. A few days before counts too: GymDesk can list a try after the payment.
      where not exists (select 1 from imported_payments p where p.location_id = f.location_id and ${SAME_PERSON} and ${SAME_BILL}
                          and p.paid_on >= f.paid_on - 3 and ${importedCoversSql('p')} and ${importedCentsSql('p')} * 10 >= f.cents * 9)
        and not exists (select 1 from manual_payments mp where f.member_id is not null and mp.status = 'paid' and mp.entry_type = 'payment' and mp.paid_on >= f.paid_on - 3
                          and (mp.member_id = f.member_id or mp.family_id = m.family_id) and mp.amount_cents * 10 >= f.cents * 9
                          -- What the CRM took for a month of its own is not for this one.
                          and (mp.period_on is null or abs(mp.period_on - coalesce(f.scheduled_on, f.paid_on)) <= 14))
        -- The CRM has this month as a bill of its own, open or closed, so it is counted there.
        and not exists (select 1 from recurring_billing_items i join imported_billing_schedules s on s.id = i.schedule_id
                         where s.location_id = f.location_id and s.gymdesk_member_id = f.gymdesk_member_id and ${NUMBERED('s')} and abs(i.bill_date - f.paid_on) <= 14)
      order by f.paid_on desc, name, f.id`,
    [locationIds, addDays(today, -LOOK_BACK_DAYS), today],
  )).rows.map(row => ({
    locationId: String(row.location_id), memberId: row.member_id == null ? null : String(row.member_id), familyId: row.family_id == null ? null : String(row.family_id),
    memberName: String(row.name || '') || 'Member not known', description: String(row.description), failedOn: asDay(row.paid_on) || '', amountCents: Number(row.cents) || 0,
  }));
}
