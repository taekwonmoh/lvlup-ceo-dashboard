/**
 * Money collected, by school and category: GymDesk payments, GymDesk shop sales, and the
 * CRM's payments ledger. What was really paid, before sales tax and card fees. A payment that
 * is in more than one of them counts once. Read-only.
 */
import { paymentTaxCategory } from './accounting-export.ts';
import { orderRevenueSql, shopRowCountsSql } from './gymdesk-orders.ts';
import { importedCentsSql, importedInLedgerSql, importedPaidSql } from './payments-ledger.ts';
import type { SqlPool } from './query.ts';

export type CollectedCell = { locationId: string; category: string; cents: number };

/** Dates run from `start` up to, and not including, `end`. A null scope is every school. */
export async function collectedRevenue(pool: SqlPool, scope: string[] | null, start: string, end: string): Promise<CollectedCell[]> {
  // Shop-kind GymDesk payments are left out because the same sale is in the shop export.
  const res = await pool.query(
    `select location_id, kind, sum(cents)::bigint as cents from (
       select ip.location_id, coalesce(ip.kind, '') as kind, ${importedCentsSql('ip')} as cents
         from imported_payments ip
        where ${importedPaidSql('ip')} and ip.paid_on >= $2::date and ip.paid_on < $3::date
          and lower(coalesce(ip.kind, '')) not like '%referral%'
          and lower(coalesce(ip.kind, '')) not like '%skip%'
          and lower(coalesce(ip.kind, '')) not in ('retail', 'proshop', 'pro shop', 'pro_shop', 'shop')
          and not ${importedInLedgerSql('ip')}
       union all
       select s.location_id, 'retail', s.amount_cents
         from imported_pro_shop_sales s
        where lower(coalesce(s.status, '')) = 'paid' and s.sold_on >= $2::date and s.sold_on < $3::date
          and ${shopRowCountsSql('s')}
       union all
       select o.location_id, 'retail', ${importedCentsSql('o')}
         from imported_shop_orders o
        where ${importedPaidSql('o')} and o.sold_on >= $2::date and o.sold_on < $3::date and ${orderRevenueSql('o')}
       union all
       select mp.location_id, mp.kind, mp.amount_cents
         from manual_payments mp
        where mp.status = 'paid' and mp.paid_on >= $2::date and mp.paid_on < $3::date
     ) collected
     where $1::text[] is null or location_id = any ($1::text[])
     group by location_id, kind`,
    [scope, start, end],
  );
  return (res.rows || []).map(row => ({
    locationId: String(row.location_id || ''),
    category: String(row.kind || ''),
    cents: Number(row.cents) || 0,
  }));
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
