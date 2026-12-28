/**
 * Before a cash/check payment is recorded, look for one that is probably the
 * same money. Revenue sums imported_payments and manual_payments, so a check
 * entered in both GymDesk and the CRM would count twice.
 *
 * Read-only. This warns; it never blocks. The caller records anyway when staff
 * confirm. Imported stored-card and bank-draft rows are left out: those are not cash
 * or a check, and a family on autopay would otherwise match on every tuition amount. A
 * card the CRM charged the same day for the same amount does warn.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { LOCATION_IDS } from './automations.ts';
import { STORED_METHOD_LABELS } from './import-job.ts';
import { orderItemsSql, orderListedSql, shopRowCountsSql } from './gymdesk-orders.ts';
import { importedPriceSql } from './payments-ledger.ts';
import type { Sql } from './query.ts';

/** GymDesk may date a check when it was written, received, or deposited. */
export const IMPORT_WINDOW_DAYS = 7;
/** The same check number and amount is the same check well beyond a week. */
export const CHECK_WINDOW_DAYS = 60;
const MAX_MATCHES = 5;

export type PossibleDuplicate = {
  source: 'gymdesk' | 'gymdesk_shop' | 'crm';
  paidOn: string;
  amountCents: number;
  name: string;
  method: string;
  detail: string;
};

export type DuplicateQuery = {
  method: 'cash' | 'check';
  /** Null for a walk-in. */
  memberId: string | null;
  familyId: string | null;
  locationId: string;
  paidOn: string;
  /** Before sales tax. */
  priceCents: number;
  /** Sales tax included. */
  totalCents: number;
  lines: Array<{ category: string; lineTotalCents: number }>;
  checkNumber: string;
  note: string;
  /** Which of two payers paid. The other one paying the same amount on the same day is not a duplicate. */
  payerGuardianId?: string | null;
};

async function rowsOrNone(pool: Sql, sql: string, params: unknown[]): Promise<Record<string, unknown>[]> {
  try {
    return (await pool.query(sql, params)).rows;
  } catch (err) {
    // The table is not migrated here yet, so there is nothing to match.
    if ((err as { code?: string }).code === '42P01') return [];
    throw err;
  }
}

/**
 * A member payment matches the whole household (GymDesk often books it under a
 * sibling or parent) plus unlinked rows at that school. A walk-in has no person
 * to match, so it matches the school. $1 member, $2 family, $3 school,
 * $4 the schools this actor can see.
 */
function whoClause(alias: string): string {
  return `${alias}.location_id = any ($4::text[])
        and (
          ($1::uuid is null and ${alias}.location_id = $3)
          or ${alias}.member_id = $1::uuid
          or ${alias}.member_id in (select f.id from members f where f.family_id = $2::uuid)
          or ($1::uuid is not null and ${alias}.member_id is null and ${alias}.location_id = $3)
        )`;
}

const NAME = `coalesce(nullif(btrim(concat_ws(' ', m.first_name, m.last_name)), ''), '')`;

export async function findPossibleDuplicates(pool: Sql, actor: Actor, q: DuplicateQuery): Promise<PossibleDuplicate[]> {
  const visible = LOCATION_IDS.filter(id => canSeeLocation(actor, id));
  const who = [q.memberId, q.familyId, q.locationId, visible];
  // GymDesk may hold one row per line or one row for the whole payment.
  const amounts = [...new Set([q.totalCents, q.priceCents, ...q.lines.map(line => line.lineTotalCents)])];

  const imported = await rowsOrNone(
    pool,
    `select to_char(p.paid_on, 'YYYY-MM-DD') as paid_on, ${importedPriceSql('p')} as amount_cents, p.method_label,
            coalesce(p.description, '') as detail, coalesce(nullif(${NAME}, ''), p.billed_to, '') as name
       from imported_payments p
       left join members m on m.id = p.member_id
      where ${whoClause('p')}
        and lower(coalesce(p.status, '')) = 'paid'
        and (${importedPriceSql('p')} = any ($5::int[]) or p.total_cents = any ($5::int[]))
        and p.paid_on between $6::date - $7::int and $6::date + $7::int
        and regexp_replace(lower(btrim(p.method_label)), '[ _-]+', ' ', 'g') <> all ($8::text[])
      order by abs(p.paid_on - $6::date), p.paid_on desc
      limit ${MAX_MATCHES}`,
    [...who, amounts, q.paidOn, IMPORT_WINDOW_DAYS, STORED_METHOD_LABELS],
  );

  // GymDesk exports pro shop sales separately. The older rows have no payment method.
  const isRetail = q.lines.some(line => line.category === 'retail' || line.category === 'gn_retail');
  const shop = isRetail
    ? await rowsOrNone(
      pool,
      `select to_char(s.sold_on, 'YYYY-MM-DD') as paid_on, s.amount_cents, s.item_name as detail, ${NAME} as name
         from imported_pro_shop_sales s
         left join members m on m.id = s.member_id
        where ${whoClause('s')}
          and lower(coalesce(s.status, '')) = 'paid' and ${shopRowCountsSql('s')}
          and (s.amount_cents = any ($5::int[]) or s.total_cents = any ($5::int[]))
          and s.sold_on between $6::date - $7::int and $6::date + $7::int
        order by abs(s.sold_on - $6::date), s.sold_on desc
        limit ${MAX_MATCHES}`,
      [...who, amounts, q.paidOn, IMPORT_WINDOW_DAYS],
    )
    : [];

  const orders = isRetail
    ? await rowsOrNone(
      pool,
      `select to_char(o.sold_on, 'YYYY-MM-DD') as paid_on, ${importedPriceSql('o')} as amount_cents, o.method_label, ${orderItemsSql('o')} as detail,
              coalesce(nullif(${NAME}, ''), o.customer_name) as name
         from imported_shop_orders o
         left join members m on m.id = o.member_id
        where (${whoClause('o')} or (o.location_id = any ($4::text[]) and o.family_id = $2::uuid))
          and lower(o.status) = 'paid' and ${orderListedSql('o')}
          and (${importedPriceSql('o')} = any ($5::int[]) or o.total_cents = any ($5::int[]))
          and o.sold_on between $6::date - $7::int and $6::date + $7::int
          and regexp_replace(lower(btrim(o.method_label)), '[ _-]+', ' ', 'g') <> all ($8::text[])
        order by abs(o.sold_on - $6::date), o.sold_on desc
        limit ${MAX_MATCHES}`,
      [...who, amounts, q.paidOn, IMPORT_WINDOW_DAYS, STORED_METHOD_LABELS],
    )
    : [];

  // Already recorded here: the same check, or the same day, method, and amount.
  // Walk-ins paying the same cash price on one day are normal (open gym), so an
  // unnamed walk-in only matches on a check number or an identical note.
  const recorded = await rowsOrNone(
    pool,
    `select to_char(max(p.paid_on), 'YYYY-MM-DD') as paid_on, sum(p.total_cents)::int as amount_cents,
            max(p.method_label) as method_label, coalesce(max(p.check_number), '') as check_number,
            coalesce(max(p.note), '') as detail, max(${NAME}) as name
       from manual_payments p
       left join members m on m.id = p.member_id
      where ${whoClause('p')}
        and p.status = 'paid'
        and p.entry_type = 'payment'
        and ($11::uuid is null or p.payer_guardian_id is null or p.payer_guardian_id = $11::uuid)
        and (p.method = $5 or (p.method in ('card', 'bank') and p.paid_on = $6::date))
        and (
          ($7 <> '' and p.check_number = $7 and p.paid_on between $6::date - $8::int and $6::date + $8::int)
          or (p.paid_on = $6::date
              and ($7 = '' or p.check_number is null)
              and (($1::uuid is not null and p.member_id is not null)
                   or ($9 <> '' and lower(coalesce(p.note, '')) = lower($9))))
        )
      group by p.payment_ref
     having sum(p.total_cents) = $10::int
      order by max(p.recorded_at) desc
      limit ${MAX_MATCHES}`,
    [...who, q.method, q.paidOn, q.checkNumber, CHECK_WINDOW_DAYS, q.note, q.totalCents, q.payerGuardianId || null],
  );

  const row = (source: PossibleDuplicate['source'], r: Record<string, unknown>, method: string): PossibleDuplicate => ({
    source,
    paidOn: String(r.paid_on || ''),
    amountCents: Number(r.amount_cents) || 0,
    name: String(r.name || ''),
    method,
    detail: String(r.detail || ''),
  });
  return [
    ...recorded.map(r => row('crm', r, String(r.method_label || '') + (r.check_number ? ' #' + String(r.check_number) : ''))),
    ...imported.map(r => row('gymdesk', r, String(r.method_label || ''))),
    ...orders.map(r => row('gymdesk_shop', r, String(r.method_label || ''))),
    ...shop.map(r => row('gymdesk_shop', r, '')),
  ].slice(0, MAX_MATCHES);
}
