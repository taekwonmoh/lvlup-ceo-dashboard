/**
 * Every payment in a date range as one CSV for the accountant: GymDesk payments and shop
 * orders, and the CRM's own ledger, one row per item (one per order for a GymDesk order), with price, sales tax, and card fee in their own
 * columns. A payment that is in both is listed once. A credit used on tuition is its own row:
 * no money moved, so its price and total are 0 and the credit is in the last column. Read-only.
 */
import { asDay } from './dates.ts';
import { toCsv } from './financials.ts';
import { orderItemsSql, orderListedSql } from './gymdesk-orders.ts';
import { importedCentsSql, importedInLedgerSql, importedPaidSql, importedPriceSql } from './payments-ledger.ts';
import type { SqlPool } from './query.ts';
import { locationLabel } from './tax.ts';
import { CREDITS_USED } from './tuition-credits.ts';

const HEADER = [
  'Date', 'School', 'Type', 'Category', 'Item', 'Price', 'Sales tax', 'Card fee', 'Total', 'Paid with', 'Invoice', 'Transaction', 'From', 'Credit',
];

/** A spreadsheet runs a cell that starts with one of these. Item names are typed by people. */
export function plain(value: unknown): string {
  const text = String(value ?? '');
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

const dollars = (value: unknown) => ((Number(value) || 0) / 100).toFixed(2);

export async function paymentsCsv(pool: SqlPool, input: { from: string; to: string; locations: string[] }): Promise<string> {
  const res = await pool.query(
    `select * from (
       select ip.paid_on, ip.location_id, 'payment' as type, coalesce(ip.kind, '') as kind, '' as item,
              ${importedPriceSql('ip')} as amount_cents, ip.tax_cents, coalesce(ip.fee_cents, 0) as fee_cents,
              coalesce(ip.method_label, '') as method, '' as invoice, coalesce(ip.gateway_txn_ref, '') as txn, 'GymDesk' as source,
              ip.id::text as ref, 1 as line_no, 0 as credit_cents, '' as payer
         from imported_payments ip
        where ${importedPaidSql('ip')} and not ${importedInLedgerSql('ip')}
       union all
       -- What GymDesk gave back. Its list does not say which day, so it sits on the day of the payment.
       select ip.paid_on, ip.location_id, 'refund', coalesce(ip.kind, ''), '',
              ${importedCentsSql('ip')} - ${importedPriceSql('ip')}, ${importedCentsSql('ip', 'tax_cents')} - ip.tax_cents,
              coalesce(${importedCentsSql('ip', 'fee_cents')} - ip.fee_cents, 0),
              coalesce(ip.method_label, ''), '', coalesce(ip.gateway_txn_ref, ''), 'GymDesk', ip.id::text, 2, 0, ''
         from imported_payments ip
        where ${importedPaidSql('ip')} and ip.refunded_cents > 0 and not ${importedInLedgerSql('ip')}
       union all
       select o.sold_on, o.location_id, 'payment', 'retail', ${orderItemsSql('o')}, ${importedPriceSql('o')}, o.tax_cents, coalesce(o.fee_cents, 0),
              o.method_label, o.invoice_ref, o.gateway_txn_ref, 'GymDesk', o.id::text, 1, 0, ''
         from imported_shop_orders o where ${importedPaidSql('o')} and ${orderListedSql('o')}
       union all
       select o.sold_on, o.location_id, 'refund', 'retail', ${orderItemsSql('o')},
              ${importedCentsSql('o')} - ${importedPriceSql('o')}, ${importedCentsSql('o', 'tax_cents')} - o.tax_cents, coalesce(${importedCentsSql('o', 'fee_cents')} - o.fee_cents, 0),
              o.method_label, o.invoice_ref, o.gateway_txn_ref, 'GymDesk', o.id::text, 2, 0, ''
         from imported_shop_orders o where ${importedPaidSql('o')} and o.refunded_cents > 0 and ${orderListedSql('o')}
       union all
       select mp.paid_on, mp.location_id, mp.entry_type, mp.kind, coalesce(mp.description, ''),
              mp.amount_cents, case when mp.needs_details then null else mp.tax_cents end, mp.fee_cents,
              mp.method_label, coalesce(mp.invoice_number, ''), coalesce(mp.gateway_trans_id, ''), 'CRM',
              mp.payment_ref::text, mp.line_no, 0,
              coalesce((select btrim(concat_ws(' ', g.first_name, g.last_name)) from guardians g where g.id = mp.payer_guardian_id), '')
         from manual_payments mp
        where mp.status = 'paid'
       union all
       select c.used_on, c.location_id, 'credit', c.kind, c.description, 0, 0, 0, '', '', '', 'CRM', c.id::text, 1, c.credit_cents, ''
         from (${CREDITS_USED}) c
     ) p
     where p.paid_on >= $1::date and p.paid_on <= $2::date and p.location_id = any($3::text[])
     order by p.paid_on, p.location_id, p.ref, p.line_no`,
    [input.from, input.to, input.locations],
  );
  // Only where two parents each pay a part is there a column for who paid.
  const payers = res.rows.some(row => row.payer);
  return toCsv(payers ? [...HEADER, 'Payer'] : HEADER, res.rows.map(row => [
    asDay(row.paid_on) || '',
    locationLabel(String(row.location_id)),
    String(row.type),
    plain(row.kind),
    plain(row.item),
    dollars(row.amount_cents),
    row.tax_cents == null ? '' : dollars(row.tax_cents),
    dollars(row.fee_cents),
    dollars(Number(row.amount_cents) + Number(row.tax_cents || 0) + Number(row.fee_cents || 0)),
    plain(row.method),
    plain(row.invoice),
    plain(row.txn),
    String(row.source),
    Number(row.credit_cents) ? dollars(row.credit_cents) : '',
    ...(payers ? [plain(row.payer)] : []),
  ]));
}
