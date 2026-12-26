/**
 * What a family paid in GymDesk, for the payment history on the family site.
 *
 * Two lists came over from GymDesk: payments and shop orders. The rules that say what was really
 * paid, what came back, and which rows are the same money are the shared ones in payments-ledger.ts
 * and gymdesk-orders.ts, so a payment is listed once, the same as staff see it.
 *
 * A row is shown only when it is this family's for certain:
 *   - a payment by GymDesk's own number for the student, never by a name;
 *   - a shop order by that number, by the card charge of such a payment, or by an email that only
 *     this family has. The loaders also match some orders by the buyer's name and the item. Those
 *     are left out here;
 *   - nothing from before a student changed households, or from that same day. GymDesk gives a day and
 *     no hour, and does not say which household paid;
 *   - nothing where two parents share the bill, because GymDesk does not say which of them paid.
 * When something was left out for one of the last two reasons, `askSchool` is true and the page
 * says so. A total that is short must never look complete.
 *
 * Two households that were merged are one family: what either of them paid belongs to it. A login
 * that is still on the one that was merged away keeps what was paid there, and is told to ask.
 */
import type { BillingHistoryItem } from './member-billing.ts';
import { orderItemsSql, orderListedSql } from './gymdesk-orders.ts';
import type { Queryable } from './payment-link.ts';
import { importedCentsSql, importedInLedgerSql, importedPaidSql, importedTotalSql } from './payments-ledger.ts';

export type OldPayments = { items: BillingHistoryItem[]; askSchool: boolean };

/** Given back in full. GymDesk leaves the amount out on some of them. */
const allBackSql = (a: string) => `(lower(coalesce(${a}.status, '')) = 'refunded' and not coalesce(${importedPaidSql(a)}, false))`;

/** What came back, out of the total. */
const backSql = (a: string) => `case when ${allBackSql(a)} then ${importedTotalSql(a)} else greatest(0, coalesce(${a}.refunded_cents, 0)) end`;
/** The same for the tax and the card fee, in proportion, like every other page. */
const partBackSql = (a: string, column: 'tax_cents' | 'fee_cents') =>
  `case when ${allBackSql(a)} then coalesce(${a}.${column}, 0) else coalesce(${a}.${column}, 0) - coalesce(${importedCentsSql(a, column)}, 0) end`;

/** GymDesk lists a free referral month and a skipped month as payments. No money moved. */
const moneySql = `lower(coalesce(ip.kind, '')) not like '%referral%' and lower(coalesce(ip.kind, '')) not like '%skip%'`;

const COLUMNS = (a: string, day: string) => `${a}.id::text as id, ${a}.location_id, to_char(${day}, 'YYYY-MM-DD') as paid_on, coalesce(${a}.method_label, '') as method_label,
  ${importedTotalSql(a)}::int as total_cents, coalesce(${a}.tax_cents, 0)::int as tax_cents, coalesce(${a}.fee_cents, 0)::int as fee_cents,
  (${backSql(a)})::int as back_cents, (${partBackSql(a, 'tax_cents')})::int as back_tax_cents, (${partBackSql(a, 'fee_cents')})::int as back_fee_cents`;

const FOR: Record<string, string> = {
  tuition: 'Tuition', membership: 'Tuition', memberships: 'Tuition', events: 'Event', event: 'Event', testing: 'Testing', retail: 'Shop order', proshop: 'Shop order',
  shop: 'Shop order', tournaments: 'Tournament', camp: 'Camp', camps: 'Camp',
};

/** Never more of a card number than its last four digits, whatever the old system had in the words. */
export const shortNumbers = (text: string) => text.replace(/\d(?:[ -]?\d){11,}|\d{8,}/g, run => (/^\d{4}-\d{2}-\d{2}/.test(run) ? run : run.replace(/\D/g, '').slice(-4)));

/** "Payment Card" is GymDesk's word for a card it knows nothing else about. */
export function methodWords(label: string): string {
  const words = shortNumbers(label).replace(/[*•x.]{2,}\s*/gi, 'ending ').replace(/(ending\s*(in\s*)?)+/i, 'ending ').replace(/\s+/g, ' ').trim();
  return /^(payment|credit|debit)\s*card$/i.test(words) ? 'Card' : words;
}

type Row = Record<string, any>;

function itemsOf(row: Row, what: string): BillingHistoryItem[] {
  const total = Number(row.total_cents);
  if (!(total > 0)) return [];
  const back = Math.min(total, Number(row.back_cents) || 0);
  const method = methodWords(String(row.method_label));
  const common = {
    date: String(row.paid_on), locationId: String(row.location_id), what, method,
    ...(row.who ? { who: String(row.who) } : {}),
  };
  const words = [what, method].filter(Boolean).join(' · ');
  const paid: BillingHistoryItem = {
    ...common, id: String(row.id), kind: 'charge', amountCents: total, status: 'paid', label: `Payment: ${words}`,
    taxCents: Number(row.tax_cents), feeCents: Number(row.fee_cents), moneyCents: total,
  };
  if (!back) return [paid];
  // GymDesk keeps the day of the payment and not the day it was given back.
  return [paid, {
    ...common, id: `${row.id}-back`, kind: 'refund', amountCents: back, status: 'returned', label: `Money returned: ${words}`,
    taxCents: -Number(row.back_tax_cents), feeCents: -Number(row.back_fee_cents), moneyCents: -back,
  }];
}

/** SQL: each of these families with every household that was merged into it, however many steps ago. */
const HOUSE = `with recursive house as (
  select f.id as root, f.id from families f where f.id = any($1::uuid[])
  union select house.root, f.id from families f join house on f.merged_into = house.id)`;

/** These families, and every household that was merged into one of them. */
export async function householdIds(db: Queryable, familyIds: string[]): Promise<string[]> {
  const rows = (await db.query(`/* households */ ${HOUSE} select distinct id::text as id from house`, [familyIds])).rows;
  return [...new Set([...familyIds, ...rows.map((row: Row) => String(row.id))])];
}

/** One of these was merged into a household this login is not on, and its students went there. */
export async function mergedAway(db: Queryable, familyIds: string[]): Promise<boolean> {
  return (await db.query(
    `/* households */ ${HOUSE} select 1 from families f where f.id = any($1::uuid[]) and f.merged_into is not null and f.merged_into not in (select id from house) limit 1`, [familyIds],
  )).rows.length > 0;
}

/**
 * Families where two parents each pay a part. Neither may see the other's money, so what cannot be
 * put to one of them is left out. Read only when that table is here.
 */
export async function sharedBills(db: Queryable, familyIds: string[]): Promise<string[]> {
  const known = (await db.query(`/* old-payments */ select to_regclass('payment_splits') is not null as known`)).rows[0];
  if (known?.known !== true) return [];
  return (await db.query(`${HOUSE} select distinct root::text as id from house where exists (select 1 from payment_splits p where p.family_id = house.id)`, [familyIds])).rows.map((row: Row) => String(row.id));
}

/**
 * SQL: the day this student last came from a household that is not one of `mine`. Null for nearly
 * everybody. A move between two families of the same parent changes nothing about who paid.
 */
const movedOnSql = (member: string, mine: string) => `(select max((pa.at at time zone 'America/Chicago')::date) from profile_audit pa
  where pa.entity_id = ${member} and pa.entity_type = 'member' and pa.action = 'household.move' and pa.field = 'householdId' and coalesce(pa.old_value, '') <> all(${mine}))`;

/** Every GymDesk payment and shop order these families paid, and each refund as its own line. */
export async function oldPayments(db: Queryable, familyIds: string[]): Promise<OldPayments> {
  const split = await sharedBills(db, familyIds);
  const mine = await householdIds(db, familyIds);
  const open = split.length ? await householdIds(db, familyIds.filter(id => !split.includes(id))) : mine;
  const payments = (await db.query(
    `/* old-payments */
     select ${COLUMNS('ip', 'ip.paid_on')}, coalesce(ip.description, '') as description, lower(coalesce(ip.kind, '')) as kind, m.first_name as who, m.family_id::text as family_id,
            coalesce(ip.paid_on <= ${movedOnSql('m.id', '$1::text[]')}, false) as before_move
       from members m join imported_payments ip on ip.member_id = m.id
      where m.family_id = any($1::uuid[]) and (${importedPaidSql('ip')} or ${allBackSql('ip')}) and ${importedTotalSql('ip')} > 0
        and ${moneySql} and not ${importedInLedgerSql('ip')}
      order by ip.paid_on desc, ip.id`,
    [mine],
  )).rows;
  const orders = (await db.query(
    `/* old-payments */
     select ${COLUMNS('o', 'o.sold_on')}, ${orderItemsSql('o')} as description, m.first_name as who,
            coalesce(o.sold_on <= ${movedOnSql('m.id', '$2::text[]')}, false) as before_move
       from imported_shop_orders o left join members m on m.id = o.member_id
      where (m.family_id = any($1::uuid[]) or (o.member_id is null and o.family_id = any($1::uuid[])))
        and (${importedPaidSql('o')} or ${allBackSql('o')}) and o.total_cents > 0 and ${orderListedSql('o')}
        and ((o.member_id is not null and o.gymdesk_member_id <> '')
          or (o.gateway_txn_ref <> '' and exists (select 1 from imported_payments op join members om on om.id = op.member_id
                where op.gateway_txn_ref = o.gateway_txn_ref and op.location_id = o.location_id and om.family_id = any($1::uuid[]))
            and not exists (select 1 from imported_payments op left join members om on om.id = op.member_id
                where op.gateway_txn_ref = o.gateway_txn_ref and op.location_id = o.location_id and (om.id is null or om.family_id <> all($1::uuid[]))))
          or (o.customer_email <> '' and exists (select 1 from guardians g join guardian_families gf on gf.guardian_id = g.id
                where gf.family_id = any($1::uuid[]) and lower(btrim(o.customer_email)) in (lower(btrim(g.email)), lower(btrim(g.secondary_email)), lower(btrim(g.email_2))))
            and not exists (select 1 from guardians g join guardian_families gf on gf.guardian_id = g.id
                where gf.family_id <> all($1::uuid[]) and lower(btrim(o.customer_email)) in (lower(btrim(g.email)), lower(btrim(g.secondary_email)), lower(btrim(g.email_2))))))
      order by o.sold_on desc, o.id`,
    [open, mine],
  )).rows;
  // The household the student left has none of these either, so its page has to say so too.
  const left = (await db.query(
    `/* old-payments */
     select 1 from profile_audit pa
      where pa.entity_type = 'member' and pa.action = 'household.move' and pa.field = 'householdId' and pa.old_value = any($1::text[]) and coalesce(pa.new_value, '') <> all($1::text[])
        and (exists (select 1 from imported_payments ip where ip.member_id = pa.entity_id and ip.paid_on <= (pa.at at time zone 'America/Chicago')::date
                       and ${importedPaidSql('ip')} and ${importedTotalSql('ip')} > 0 and ${moneySql})
          or exists (select 1 from imported_shop_orders o where o.member_id = pa.entity_id and o.sold_on <= (pa.at at time zone 'America/Chicago')::date
                       and ${importedPaidSql('o')} and o.total_cents > 0)) limit 1`,
    [mine],
  )).rows.length > 0;
  const theirs = payments.filter((row: Row) => open.includes(String(row.family_id)) && row.before_move !== true);
  return {
    items: [
      ...theirs.flatMap((row: Row) => itemsOf(row, shortNumbers(String(row.description).trim()) || FOR[row.kind] || 'Payment')),
      ...orders.filter((row: Row) => row.before_move !== true).flatMap((row: Row) => itemsOf(row, shortNumbers(String(row.description)) || 'Shop order')),
    ],
    askSchool: left || split.length > 0 || await mergedAway(db, familyIds) || theirs.length < payments.length || orders.some((row: Row) => row.before_move === true),
  };
}
