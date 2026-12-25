/**
 * Money collected, by school and category: GymDesk payments, GymDesk shop sales, and the
 * CRM's payments ledger. A payment that is in more than one of them counts once. Read-only.
 *
 * Revenue is what was sold, before sales tax and card fees, after refunds. Total collected is
 * what families paid, after refunds: revenue + sales tax + card fees. Both are added up from
 * the same rows in one pass, here and on the Today page, so they cannot disagree.
 */
import { paymentTaxCategory } from './accounting-export.ts';
import { orderRevenueSql, shopRowCountsSql } from './gymdesk-orders.ts';
import { importedInLedgerSql, importedPaidOrBackSql, importedPartsSql, importedPriceSql, importedTotalSql } from './payments-ledger.ts';
import type { SqlPool } from './query.ts';

/** What sits between Revenue and what families paid. Revenue + taxCents + feeCents = totalCents, to the cent. */
export type Collected = {
  taxCents: number;
  feeCents: number;
  totalCents: number;
  /** Money that went back. It is already out of revenue and out of totalCents. */
  refundedCents: number;
};

/** Sums of the four columns every row below has. */
export type MoneySums = { cents: number; taxCents: number; totalCents: number; refundedCents: number };
export type CollectedCell = { locationId: string; category: string } & MoneySums;

export const NO_MONEY: MoneySums = { cents: 0, taxCents: 0, totalCents: 0, refundedCents: 0 };

/** SQL: the sums readSums reads. */
export const MONEY_SUMS = `coalesce(sum(cents), 0)::bigint as cents, coalesce(sum(tax_cents), 0)::bigint as tax_cents,
       coalesce(sum(total_cents), 0)::bigint as total_cents, coalesce(sum(refunded_cents), 0)::bigint as refunded_cents`;

export function readSums(row: Record<string, unknown> | undefined): MoneySums {
  const cents = Number(row?.cents) || 0;
  return {
    cents,
    taxCents: Number(row?.tax_cents) || 0,
    // An invoice line has no tax or card fee of its own, so it was all revenue.
    totalCents: row?.total_cents == null ? cents : Number(row.total_cents) || 0,
    refundedCents: Number(row?.refunded_cents) || 0,
  };
}

export function addSums(a: MoneySums, b: MoneySums): MoneySums {
  return {
    cents: a.cents + b.cents, taxCents: a.taxCents + b.taxCents,
    totalCents: a.totalCents + b.totalCents, refundedCents: a.refundedCents + b.refundedCents,
  };
}

export function collectedOf(sums: MoneySums): Collected {
  return { taxCents: sums.taxCents, feeCents: sums.totalCents - sums.cents - sums.taxCents, totalCents: sums.totalCents, refundedCents: sums.refundedCents };
}

/**
 * SQL: GymDesk payments that count, one row each. Memberships, bookings, events, and casual
 * payments are in. Referral rewards and skipped invoices are not money. Shop payments are left
 * out because the same sale is in GYMDESK_SHOP_ROWS, and a charge the ledger has is in LEDGER_ROWS.
 */
export const GYMDESK_PAYMENT_ROWS = `select ip.location_id, ip.paid_on as on_day, coalesce(ip.kind, '') as kind, ${importedPartsSql('ip')}
     from imported_payments ip
    where ${importedPaidOrBackSql('ip')}
      and lower(coalesce(ip.kind, '')) not like '%referral%'
      and lower(coalesce(ip.kind, '')) not like '%skip%'
      and lower(coalesce(ip.kind, '')) not in ('retail', 'proshop', 'pro shop', 'pro_shop', 'shop')
      and not ${importedInLedgerSql('ip')}`;

/**
 * SQL: GymDesk shop sales, each one once. An older row's amount is the list price before a
 * discount, so its price comes from the total when it has one, like a payment's. Older rows
 * never say how much was given back: one marked refunded was given back in full.
 */
export const GYMDESK_SHOP_ROWS = `select s.location_id, s.sold_on as on_day, 'retail' as kind,
          case when lower(s.status) = 'paid' then ${importedPriceSql('s')} else 0 end as cents,
          case when lower(s.status) = 'paid' then least(greatest(0, coalesce(s.tax_cents, 0)), greatest(0, ${importedTotalSql('s')} - ${importedPriceSql('s')})) else 0 end as tax_cents,
          case when lower(s.status) = 'paid' then greatest(${importedPriceSql('s')}, ${importedTotalSql('s')}) else 0 end as total_cents,
          case when lower(s.status) = 'refunded' then ${importedTotalSql('s')} else 0 end as refunded_cents
     from imported_pro_shop_sales s
    where ${importedPaidOrBackSql('s')} and ${shopRowCountsSql('s')}
   union all
   select o.location_id, o.sold_on, 'retail', ${importedPartsSql('o')}
     from imported_shop_orders o
    where ${importedPaidOrBackSql('o')} and ${orderRevenueSql('o')}`;

/** SQL: payments the CRM took. A refund, void, return, or dispute is a negative row on the day it happened. */
export const LEDGER_ROWS = `select mp.location_id, mp.paid_on as on_day, mp.kind, mp.amount_cents as cents, mp.tax_cents, mp.total_cents,
          case when mp.entry_type = 'payment' then 0 else -mp.total_cents end as refunded_cents
     from manual_payments mp
    where lower(mp.status) = 'paid'`;

/** Dates run from `start` up to, and not including, `end`. A null scope is every school. */
export async function collectedRevenue(pool: SqlPool, scope: string[] | null, start: string, end: string): Promise<CollectedCell[]> {
  const res = await pool.query(
    `select location_id, kind, ${MONEY_SUMS}
       from (${GYMDESK_PAYMENT_ROWS} union all ${GYMDESK_SHOP_ROWS} union all ${LEDGER_ROWS}) collected
      where ($1::text[] is null or location_id = any ($1::text[]))
        and on_day >= $2::date and on_day < $3::date
      group by location_id, kind`,
    [scope, start, end],
  );
  return (res.rows || []).map(row => ({ locationId: String(row.location_id || ''), category: String(row.kind || ''), ...readSums(row) }));
}

/** The invoice line kind an imported or ledger category lines up with on the HQ summary. */
export function summaryKind(category: string): string {
  if (LEDGER_KINDS.has(category)) return category;
  const known = paymentTaxCategory(category);
  return known === 'proshop' ? 'retail' : known;
}

const LEDGER_KINDS = new Set([
  'tuition', 'events', 'tournaments', 'retail', 'private_lessons', 'lvlup_parties',
  'gn_classes', 'gn_after_school', 'gn_summer_camp', 'gn_events', 'gn_parties', 'gn_retail',
]);
