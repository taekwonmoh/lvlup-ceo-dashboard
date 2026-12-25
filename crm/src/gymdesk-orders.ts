/**
 * SQL every page uses to count GymDesk shop orders once.
 *
 * The same sale can be in four places: an older imported_pro_shop_sales row, the full order,
 * a GymDesk payment, and the CRM's own ledger. An older row an order stands for is not
 * counted. An order that is also a payment or in the ledger is not counted a second time.
 */
import { importedInLedgerSql } from './payments-ledger.ts';

/** SQL: this older shop row still stands for itself. */
export const shopRowCountsSql = (alias: string) => `${alias}.replaced_by_order_id is null`;

const SHOP_KINDS = `('retail', 'proshop', 'pro shop', 'pro_shop', 'shop')`;

/**
 * SQL: this order is listed as a GymDesk payment too: the same transaction and the same
 * invoice, or the same total when one of them has no invoice. One charge can pay for tuition
 * and a shop order, and those are two. Revenue pages leave shop payments out and count the
 * order, so for them only a payment under another category counts as listed.
 */
const inPaymentsSql = (a: string, revenue: boolean) => {
  const counted = `op.location_id = ${a}.location_id and lower(coalesce(op.status, '')) in ('paid', 'approved', 'refunded')${revenue
    ? ` and lower(coalesce(op.kind, '')) not in ${SHOP_KINDS} and lower(coalesce(op.kind, '')) not like '%referral%' and lower(coalesce(op.kind, '')) not like '%skip%'` : ''}`;
  const sameTotal = `coalesce(op.total_cents, op.amount_cents) = ${a}.total_cents`;
  // Two lookups and not one with "or", so each can use its index.
  return `(exists (select 1 from imported_payments op where ${a}.gateway_txn_ref <> '' and op.gateway_txn_ref = ${a}.gateway_txn_ref
      and (op.invoice_ref = nullif(${a}.invoice_ref, '') or ((${a}.invoice_ref = '' or coalesce(op.invoice_ref, '') = '') and ${sameTotal})) and ${counted})
    or exists (select 1 from imported_payments op where ${a}.invoice_ref <> '' and op.invoice_ref = ${a}.invoice_ref and ${sameTotal}
      and (${a}.gateway_txn_ref = '' or coalesce(op.gateway_txn_ref, '') in ('', ${a}.gateway_txn_ref)) and ${counted}))`;
};

/** SQL: count this order in a list that already has every GymDesk payment and the ledger. */
export const orderListedSql = (alias: string) => `not ${importedInLedgerSql(alias)} and not ${inPaymentsSql(alias, false)}`;

/** SQL: count this order in revenue that already has the ledger and every GymDesk payment that is not for the shop. */
export const orderRevenueSql = (alias: string) => `not ${importedInLedgerSql(alias)} and not ${inPaymentsSql(alias, true)}`;

/** SQL: "Team Tee × 2, Hair Bow". */
export const orderItemsSql = (alias: string) => `coalesce((select string_agg(ol.item_name || case when ol.qty > 1 then ' × ' || ol.qty else '' end, ', ' order by ol.line_no)
  from imported_shop_order_lines ol where ol.order_id = ${alias}.id), '')`;
