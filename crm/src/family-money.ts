/**
 * What stands in the way of moving a student to another household. Read only.
 *
 * One household pays each school with one saved card. So a live bill that moves would be charged to
 * the other household's card, and nothing here can stop that. That is why anything about money that is
 * still open `blocks`: nobody can press Join until it is settled. The rest only needs a person to
 * look, so it keeps a join from happening by itself and does not stop staff.
 */
import { SIDE_LOCATIONS } from './brand-side.ts';
import { chicagoToday } from './dates.ts';
import { sharedBills } from './family-payment-history.ts';
import type { Queryable } from './payment-link.ts';
import type { Sql } from './query.ts';

export type InTheWay = { code: string; words: string; blocks: boolean };
type Row = Record<string, any>;

const MONEY: Array<{ code: string; words: string; blocks: boolean; sql: string }> = [
  {
    code: 'bill', blocks: true, words: 'There is a membership with tuition on it. Moving it would charge the other family’s card.',
    // A free membership with no bill on it goes along and costs nobody anything.
    sql: `select 1 from memberships ms join plans p on p.id = ms.plan_id
           where (ms.family_id = $1 and $2::uuid is null or ms.id in (select mm.membership_id from membership_members mm join members m on m.id = mm.member_id where m.family_id = $1 and ($2::uuid is null or m.id = $2::uuid)))
             and ms.status::text in ('trial', 'active', 'hold', 'pending_cancel', 'past_due')
             and (p.amount_cents > 0 or coalesce(p.prepaid_amount_cents, 0) > 0 or ms.prepaid or ms.next_bill_on is not null or ms.paid_through_on >= $3::date
               or exists (select 1 from billing_schedules b where b.membership_id = ms.id and not b.cancelled and b.amount_cents > 0)
               or exists (select 1 from imported_billing_schedules b where b.membership_id = ms.id and b.schedule_status = 'active' and b.amount_cents > 0))`,
  },
  {
    code: 'late', blocks: true, words: 'A payment did not go through and is still open.',
    sql: `select 1 from recurring_billing_items i join memberships ms on ms.id = i.membership_id join membership_members mm on mm.membership_id = ms.id join members m on m.id = mm.member_id
           where m.family_id = $1 and ($2::uuid is null or m.id = $2::uuid) and i.needs_staff and i.resolved_at is null and $3::date is not null
          union all select 1 from declined_card_rescues d where d.status = 'open' and (case when $2::uuid is null then d.family_id = $1 else d.member_id = $2::uuid end)
          union all select 1 from invoices v where v.family_id = $1 and v.status::text = 'open' and not v.shadow`,
  },
  {
    code: 'credit', blocks: true, words: 'There is a credit or a balance on the account.',
    sql: `select 1 from tuition_credits c where c.family_id = $1 and ($2::uuid is null or c.member_id = $2::uuid or c.member_id is null) and not c.voided and c.remaining_cents > 0 and (c.expires_on is null or c.expires_on >= $3::date)
          union all select 1 from imported_account_balances b where (case when $2::uuid is null then b.family_id = $1 or b.member_id in (select id from members where family_id = $1) else b.member_id = $2::uuid end)
             and (b.owed_cents > 0 or b.account_credit_cents > 0 or b.prepaid_credit_cents > 0)
          union all select 1 from referral_rewards r where r.status = 'pending' and (case when $2::uuid is null then r.referrer_family_id = $1 else r.referrer_member_id = $2::uuid end)`,
  },
  {
    code: 'hold', blocks: true, words: 'A membership is on hold, or has a hold planned.',
    sql: `select 1 from holds h join membership_members mm on mm.membership_id = h.membership_id join members m on m.id = mm.member_id
           where m.family_id = $1 and ($2::uuid is null or m.id = $2::uuid) and h.status::text in ('requested', 'approved', 'active') and (h.end_on is null or h.end_on >= $3::date)
          union all select 1 from membership_freezes z join membership_members mm on mm.membership_id = z.membership_id join members m on m.id = mm.member_id
           where m.family_id = $1 and ($2::uuid is null or m.id = $2::uuid) and z.status = 'active' and (z.end_on is null or z.end_on >= $3::date)
          union all select 1 from family_holds h where h.family_id = $1 and ($2::uuid is null or h.member_id = $2::uuid) and h.withdrawn_at is null and h.end_on >= $3::date`,
  },
  {
    code: 'order', blocks: true, words: 'An order, a payment plan, or lessons that were paid for are still open.',
    sql: `select 1 from event_orders o where o.family_id = $1 and o.status = 'checking' and $3::date is not null
          union all select 1 from pro_shop_orders o where o.family_id = $1 and ($2::uuid is null or o.member_id = $2::uuid) and o.fulfillment_status not in ('picked_up', 'delivered', 'cancelled', 'canceled')
          union all select 1 from lesson_packages l where l.family_id = $1 and ($2::uuid is null or l.member_id = $2::uuid) and l.credits_remaining > 0
          union all select 1 from installment_plans i join members m on m.id = i.member_id where m.family_id = $1 and ($2::uuid is null or m.id = $2::uuid) and i.status = 'scheduled'`,
  },
];

const CARD_SQL = `select 1 from payment_profiles pp where pp.link_status is distinct from 'removed' and pp.removed_at is null
    and (pp.family_id = $1 or exists (select 1 from payment_profile_links l where l.profile_id = pp.id and l.family_id = $1))`;

/** Money on a whole household, or on one student of it. */
export async function moneyInTheWay(db: Sql, familyId: string, memberId: string | null = null, on = chicagoToday()): Promise<InTheWay[]> {
  const found: InTheWay[] = [];
  if ((await sharedBills(db as unknown as Queryable, [familyId])).length) {
    found.push({ code: 'split', blocks: true, words: 'Two parents each pay a part on this account.' });
  }
  for (const check of MONEY) {
    if ((await db.query(`select exists (${check.sql}) as yes`, [familyId, memberId, on])).rows[0]?.yes === true) found.push({ code: check.code, words: check.words, blocks: check.blocks });
  }
  // The card itself stays behind on the account that closes. With no bill left, nothing charges it.
  if (!memberId && (await db.query(`select exists (${CARD_SQL}) as yes`, [familyId])).rows[0]?.yes === true) {
    found.push({ code: 'card', blocks: false, words: 'A card is saved on that account. It stays behind and is not used again.' });
  }
  return found;
}

/** Schools on each side of the two brands that this household trains at. */
export async function brandsOf(db: Sql, familyId: string): Promise<{ lvlup: boolean; goninja: boolean }> {
  const schools = ((await db.query(`select distinct location_id from members where family_id = $1`, [familyId])).rows as Row[]).map(row => String(row.location_id));
  return { lvlup: schools.some(id => SIDE_LOCATIONS.lvlup.includes(id)), goninja: schools.some(id => SIDE_LOCATIONS.goninja.includes(id)) };
}
