/**
 * The Sales tab: what the register sold, what GymDesk sold before, and one sale up close.
 *
 *   GET  /v1/pro-shop/sales?locationId=&from=&to=&method=cash|check|card|bank|free|gymdesk&q=&limit=&offset=
 *   GET  /v1/pro-shop/sales/till?locationId=&day=
 *   GET  /v1/pro-shop/sales/:paymentRef
 *   POST /v1/pro-shop/sales/:paymentRef/receipt   { sendKey, email? }
 *   POST /v1/pro-shop/sales/:paymentRef/refund    see sale-returns.ts
 *   POST /v1/pro-shop/sales/:paymentRef/exchange  see sale-returns.ts
 *
 * Money is read from the payments ledger, so the Sales tab and Billing always agree.
 */
import { isAppSale } from './app-sale.ts';
import { assertFinance, canSeeLocation, type Actor } from './auth.ts';
import type { ReportEnv } from './authnet-reports.ts';
import { isLocationId } from './automations.ts';
import { asDay, chicagoToday } from './dates.ts';
import { cashKey } from './earlier-charge.ts';
import { CrmError } from './errors.ts';
import { buyerEmail } from './family-payer.ts';
import { loadMoneyTaken, waitingText, type PaidPayment } from './money-back.ts';
import { orderItemsSql, shopRowCountsSql } from './gymdesk-orders.ts';
import { receiptEmailsSending, type FollowUpDeps } from './payment-followup.ts';
import { importedInLedgerSql, importedPriceSql } from './payments-ledger.ts';
import { actorSchools } from './pos-fulfillment.ts';
import type { Sql, SqlPool } from './query.ts';
import { canTakeCash } from './owner-rules.ts';
import { canRefund, cardRefundsOffText, cardRefundsOn, type RefundEnv } from './refund-access.ts';
import { receiptNumber, sendAskedReceipt } from './sale-receipt.ts';
import {
  assertShopStaff, buyerName, exchangeItem, loadRegisterSale, loadSaleState, refundItems, refundedUnits, REGISTER_SALE, savedWithoutItems, settleReturns,
} from './sale-returns.ts';
import { featureOn } from './feature-flags.ts';
import { matchPaidUses } from './shop-discounts.ts';
import { walkInNameSql } from './walk-in.ts';

const ACTIONS = ['receipt', 'refund', 'exchange'];
const METHODS = ['cash', 'check', 'card', 'bank', 'free', 'gymdesk'];

export function isSalesPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'pro-shop' || parts[2] !== 'sales') return false;
  if (method === 'GET') return parts.length === 3 || (parts.length === 4 && parts[3] !== 'unfinished');
  return method === 'POST' && parts.length === 5 && ACTIONS.includes(parts[4]);
}

/** Which of a family's two payers paid, by payment. A family without a split has no entry. */
async function payerNames(pool: Input['pool'], refs: string[]): Promise<Map<string, string>> {
  if (!refs.length) return new Map();
  return new Map((await pool.query(
    `select distinct p.payment_ref::text as ref, btrim(concat_ws(' ', g.first_name, g.last_name)) as name
       from manual_payments p join guardians g on g.id = p.payer_guardian_id where p.payment_ref::text = any($1::text[]) and p.entry_type = 'payment'`, [refs],
  )).rows.map(row => [String(row.ref), String(row.name || 'Payer')]));
}

// Older cash and check sales have no items on their rows, only a note, and their sales tax may be one of the rows.
const ROWS = `
  select mp.payment_ref::text as id, 'crm' as source, mp.paid_on as sold_on, max(mp.recorded_at) as at, mp.location_id,
         coalesce(max(s.buyer_name), nullif(btrim(concat_ws(' ', max(m.first_name), max(m.last_name))), ''), ${walkInNameSql('max(mp.note)')}, 'Guest') as buyer,
         coalesce(string_agg(nullif(mp.description, '') || case when mp.qty > 1 then ' × ' || mp.qty else '' end, ', ' order by mp.line_no), max(mp.note), '') as items,
         max(mp.ref_id) as sku, sum(mp.qty)::int as qty, sum(mp.amount_cents)::int as price_cents,
         case when bool_or(mp.needs_details) or count(mp.description) = 0 then null else sum(mp.tax_cents)::int end as tax_cents, sum(mp.total_cents)::int as total_cents,
         max(mp.method) as method, max(mp.method_label) as method_label, max(mp.last4) as last4, 'paid' as status,
         coalesce(max(mp.invoice_number), '') as invoice, max(mp.recorded_by) as sold_by
    from manual_payments mp
    left join members m on m.id = mp.member_id
    left join pro_shop_sale_stock s on s.sale_key = regexp_replace(mp.claim_key, '^${cashKey('')}', '')
   where mp.entry_type = 'payment' and mp.status = 'paid' and ${REGISTER_SALE}
     and mp.location_id = any($1::text[]) and mp.paid_on between $2::date and $3::date
   group by mp.payment_ref, mp.paid_on, mp.location_id
  union all
  select 'free:' || s.sale_key, 'crm', (s.created_at at time zone 'America/Chicago')::date, s.created_at, s.location_id, s.buyer_name,
         (select string_agg((l->>'name') || coalesce(' · ' || nullif(l->>'variant', ''), '') || case when (l->>'qty')::int > 1 then ' × ' || (l->>'qty') else '' end, ', ')
            from jsonb_array_elements(s.lines) l),
         '', (select sum((l->>'qty')::int)::int from jsonb_array_elements(s.lines) l), 0, 0, 0, 'free', 'No charge', null, 'paid', '', s.actor_email
    from pro_shop_sale_stock s
   where s.method = 'none' and s.status = 'done' and s.location_id = any($1::text[])
     and (s.created_at at time zone 'America/Chicago')::date between $2::date and $3::date
  union all
  select 'gymdesk:' || i.id, 'gymdesk', i.sold_on, i.imported_at, i.location_id, coalesce(btrim(concat_ws(' ', m.first_name, m.last_name)), ''),
         i.item_name || case when i.qty > 1 then ' × ' || i.qty else '' end, i.sku, i.qty, i.amount_cents, i.tax_cents,
         coalesce(i.total_cents, i.amount_cents + coalesce(i.tax_cents, 0) + coalesce(i.fee_cents, 0)), 'gymdesk', 'GymDesk', null, lower(i.status), '', null
    from imported_pro_shop_sales i left join members m on m.id = i.member_id
   where i.location_id = any($1::text[]) and i.sold_on between $2::date and $3::date and ${shopRowCountsSql('i')}
  union all
  select 'gymdesk-order:' || o.id, 'gymdesk', o.sold_on, coalesce(o.sold_at, o.imported_at), o.location_id, coalesce(nullif(btrim(concat_ws(' ', m.first_name, m.last_name)), ''), o.customer_name),
         ${orderItemsSql('o')}, '', coalesce((select sum(ol.qty)::int from imported_shop_order_lines ol where ol.order_id = o.id), 0), ${importedPriceSql('o')}, o.tax_cents,
         o.total_cents, 'gymdesk', case when o.method_label = '' then 'GymDesk' else 'GymDesk · ' || o.method_label end, null, lower(o.status),
         coalesce(nullif(o.order_number, ''), nullif(o.invoice_ref, ''), o.gateway_txn_ref), nullif(o.sold_by, '')
    from imported_shop_orders o left join members m on m.id = o.member_id
   where o.location_id = any($1::text[]) and o.sold_on between $2::date and $3::date and not ${importedInLedgerSql('o')}`;

const FOUND = `select * from (${ROWS}) r
  where ($4::text is null or r.method = $4)
    and ($5::text is null or concat_ws(' ', r.buyer, r.items, r.sku, r.invoice, r.last4) ilike '%' || $5 || '%')`;

type Input = { actor: Actor; search: URLSearchParams; pool: SqlPool };

function schoolsAsked(actor: Actor, search: URLSearchParams): string[] {
  const asked = search.get('locationId') || '';
  if (!asked || asked === 'all') return actorSchools(actor);
  if (!isLocationId(asked)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (!canSeeLocation(actor, asked)) throw new CrmError(404, 'not_found', 'Not found.');
  return [asked];
}

function readDay(search: URLSearchParams, name: string): string | null {
  const value = search.get(name) || '';
  if (value && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value)))) {
    throw new CrmError(400, 'bad_date', 'Choose a date.');
  }
  return value || null;
}

async function staffNames(db: Sql, emails: Array<string | null>): Promise<(email: string | null) => string> {
  const asked = [...new Set(emails.filter(Boolean).map(email => email!.toLowerCase()))];
  const rows = asked.length ? (await db.query(`select lower(email) as email, name from staff_users where lower(email) = any($1::text[])`, [asked])).rows : [];
  const names = new Map(rows.map(row => [String(row.email), String(row.name || '')]));
  return email => (email ? names.get(email.toLowerCase()) || email : '');
}

// The switch, asked the way shop-discount-store.ts asks it. That file imports pro-shop.ts, which imports this one.
const discountsOn = (db: Pick<Sql, 'query'>) => featureOn(db as Sql, 'shop_discounts');

export const NO_REASON = 'No charge. No reason on file.';

type RowDiscount = {
  saleKey: string;
  /** What the items cost at retail, and how much of that came off. */
  retailCents: number; discountCents: number;
  /** The rules used, as they were named that day, and the reasons staff typed. */
  discountNames: string[]; discountReasons: string[];
  /** Every free item of this sale was taken back. */
  takenBack: boolean;
};

/**
 * The discount record of each listed sale, by the row's id. Only asked while shop_discounts is on.
 * A paid sale is found by the sale number on its payment. A free sale by its own sale number.
 */
async function rowDiscounts(pool: SqlPool, rows: Array<Record<string, any>>): Promise<Map<string, RowDiscount>> {
  const out = new Map<string, RowDiscount>();
  const keyOf = new Map<string, string>();
  for (const row of rows) if (row.source === 'crm' && row.method === 'free') keyOf.set(String(row.id), String(row.id).slice('free:'.length));
  const refs = rows.filter(row => row.source === 'crm' && row.method !== 'free').map(row => String(row.id));
  if (refs.length) {
    for (const row of (await pool.query(
      `select payment_ref::text as ref, max(regexp_replace(claim_key, '^${cashKey('')}', '')) as sale_key from manual_payments
        where payment_ref::text = any($1::text[]) and entry_type = 'payment' and claim_key is not null group by payment_ref`, [refs])).rows) keyOf.set(String(row.ref), String(row.sale_key));
  }
  // An order from the members app never has a register discount, so its number is not looked up.
  for (const [id, saleKey] of keyOf) if (isAppSale(saleKey)) keyOf.delete(id);
  const keys = [...new Set(keyOf.values())];
  if (!keys.length) return out;
  const sales = new Map((await pool.query(`select sale_key, list_cents, status from shop_discount_sales where sale_key = any($1::text[])`, [keys])).rows.map(row => [String(row.sale_key), row]));
  const uses = (await pool.query(
    `select sale_key, rule_name, reason, off_cents, list_cents, status from shop_discount_uses where sale_key = any($1::text[]) order by sale_key, stock_line`, [keys])).rows;
  for (const [id, saleKey] of keyOf) {
    const sale = sales.get(saleKey);
    if (!sale) continue;
    const mine = uses.filter(use => use.sale_key === saleKey);
    const live = mine.filter(use => use.status !== 'void');
    const shown = live.length ? live : mine;
    out.set(id, {
      saleKey, retailCents: Number(sale.list_cents), discountCents: live.reduce((sum, use) => sum + Number(use.off_cents), 0),
      discountNames: [...new Set(shown.map(use => String(use.rule_name)))], discountReasons: [...new Set(shown.flatMap(use => (use.reason ? [String(use.reason)] : [])))],
      takenBack: mine.length > 0 && !live.length,
    });
  }
  return out;
}

async function listSales({ actor, search, pool }: Input) {
  const method = search.get('method') || null;
  if (method && !METHODS.includes(method)) throw new CrmError(400, 'bad_filter', 'Unknown payment type.');
  const whole = (name: string, fallback: number, max: number) => {
    const value = Number(search.get(name) ?? fallback);
    return Number.isInteger(value) && value >= 0 ? Math.min(value, max) : fallback;
  };
  const q = (search.get('q') || '').trim().slice(0, 80);
  const values = [
    schoolsAsked(actor, search), readDay(search, 'from') || '1990-01-01', readDay(search, 'to') || '2999-12-31', method, q ? q.replace(/[\\%_]/g, '\\$&') : null,
  ];
  const limit = Math.max(1, whole('limit', 50, 200));
  const rows = (await pool.query(`select * from (${FOUND}) f order by sold_on desc, at desc, id limit $6 offset $7`, [...values, limit, whole('offset', 0, 1_000_000)])).rows;
  const sums = (await pool.query(
    `select count(*)::int as n, coalesce(sum(total_cents) filter (where status not in ('refunded', 'void', 'voided', 'canceled', 'cancelled')), 0)::bigint as cents from (${FOUND}) f`,
    values)).rows[0];
  const open = (await pool.query(
    `select r.payment_ref, r.location_id, r.amount_cents, r.lines,
            c.status is not distinct from 'approved'
              or exists (select 1 from manual_payments p where p.claim_key = 'refund:' || r.return_key and p.entry_type <> 'payment') as gave_back,
            coalesce(c.status = 'pending' or c.staff_reason = 'unconfirmed', false) as unclear
       from pro_shop_returns r left join billing_gateway_claims c on c.idempotency_key = 'refund:' || r.return_key
      where r.status = 'open' and r.location_id = any($1::text[]) and r.created_at < now() - interval '1 minute' order by r.created_at desc limit 50`,
    [actorSchools(actor)])).rows;
  const paidRef = (row: Record<string, any>) => (row.source === 'crm' && row.method !== 'free' ? String(row.id) : null);
  const taken = await loadMoneyTaken(pool, rows.flatMap(row => paidRef(row) ?? []));
  const paidBy = await payerNames(pool, rows.flatMap(row => paidRef(row) ?? []));
  const name = await staffNames(pool, rows.map(row => row.sold_by));
  // Off: nothing is read and the rows are as they were.
  const discounting = await discountsOn(pool);
  const discounts = discounting ? await rowDiscounts(pool, rows) : new Map<string, RowDiscount>();
  let finance = true;
  try { assertFinance(actor); } catch { finance = false; }
  return {
    status: 200,
    body: {
      sales: rows.map(row => {
        const ref = paidRef(row);
        const back = ref ? taken.get(ref) : undefined;
        return {
          id: String(row.id), paymentRef: ref, source: row.source, soldOn: asDay(row.sold_on), locationId: row.location_id, buyerName: row.buyer,
          sku: String(row.sku || ''), itemName: String(row.items || ''), qty: Number(row.qty) || 0,
          amountCents: Number(row.price_cents), taxCents: row.tax_cents == null ? null : Number(row.tax_cents), totalCents: Number(row.total_cents),
          method: row.method, methodLabel: row.method_label, last4: row.last4 == null ? null : String(row.last4), status: String(row.status || ''),
          invoiceNumber: row.invoice, soldBy: name(row.sold_by), ...(ref && paidBy.has(ref) ? { payerName: paidBy.get(ref) } : {}),
          refundedCents: back ? back.cents - back.waitingCents : 0, waitingCents: back?.waitingCents ?? 0, waitingNote: waitingText(back),
          // A free sale from before the rules has no record of why.
          ...(discounts.has(String(row.id)) ? { discount: discounts.get(String(row.id)) } : discounting && row.source === 'crm' && row.method === 'free' ? { discountNote: NO_REASON } : {}),
        };
      }),
      total: Number(sums.n),
      // How much a school took is for people who may see revenue.
      totalCents: finance ? Number(sums.cents) : null,
      /** Returns that stopped halfway. Opening the sale finishes the ones that can be. */
      openReturns: open.map(row => ({
        paymentRef: String(row.payment_ref), locationId: String(row.location_id), amountCents: Number(row.amount_cents),
        gaveBack: row.gave_back === true,
        /** Sent to Authorize.net with no clear answer, so it is listed under Charges to check. */
        unclear: row.unclear === true,
        items: (row.lines as Array<{ name: string }>).map(line => line.name).join(', '),
      })),
    },
  };
}

/**
 * One day's money by payment type, to count against the drawer. A refund counts on the day
 * it was given and in the way the sale was paid. Cash and checks taken outside the register
 * go in the same drawer, so they are shown beside it. A payment entered late was not in today's
 * drawer, but handing it back takes from today's.
 */
async function readTill({ actor, search, pool }: Input) {
  const day = readDay(search, 'day') || chicagoToday();
  const rows = (await pool.query(
    `with day as (
       select mp.payment_ref, mp.method, mp.entry_type, mp.total_cents,
              exists (select 1 from manual_payments o where o.payment_ref = coalesce(mp.refund_of, mp.payment_ref) and o.entry_type = 'payment'
                        and ${REGISTER_SALE.replaceAll('mp.', 'o.')}) as register
         from manual_payments mp
        where mp.location_id = any($1::text[]) and mp.paid_on = $2::date and mp.status = 'paid'
          and (mp.entry_type <> 'payment' or mp.source <> 'backfill'))
     select method, count(distinct payment_ref) filter (where register and entry_type = 'payment')::int as sales,
            coalesce(sum(total_cents) filter (where register and entry_type = 'payment'), 0)::int as sold,
            coalesce(-sum(total_cents) filter (where register and entry_type <> 'payment'), 0)::int as refunded,
            coalesce(sum(total_cents) filter (where not register), 0)::int as other
       from day group by method`, [schoolsAsked(actor, search), day])).rows;
  const types = ['cash', 'check', 'card', 'bank'].map(method => {
    const row = rows.find(entry => entry.method === method);
    const byHand = method === 'cash' || method === 'check';
    const soldCents = Number(row?.sold) || 0;
    const refundedCents = Number(row?.refunded) || 0;
    const otherCents = byHand ? Number(row?.other) || 0 : 0;
    return { method, sales: Number(row?.sales) || 0, soldCents, refundedCents, otherCents, netCents: soldCents - refundedCents + otherCents };
  });
  return { status: 200, body: { day, types: types.filter(row => row.method !== 'bank' || row.sales || row.refundedCents) } };
}

/** What the payment says about itself, besides its lines. */
async function saleHead(pool: SqlPool, paymentRef: string) {
  return (await pool.query(
    `select paid_on, max(recorded_at) as at, max(recorded_by) as sold_by, coalesce(max(note), '') as note, bool_or(needs_details) as needs_details
       from manual_payments where payment_ref = $1 and entry_type = 'payment' group by paid_on`, [paymentRef])).rows[0];
}

/** The lines to show on a receipt. A sale saved without its items is one line: its note and everything paid. */
function receiptLines(paid: PaidPayment, note: string) {
  if (savedWithoutItems(paid)) return [{ lineNo: 1, description: note || 'Shop sale', qty: 1, amountCents: paid.totalCents, taxCents: 0, feeCents: 0 }];
  return paid.lines.map(line => ({ ...line, description: line.description || 'Item' }));
}

async function readSale(pool: SqlPool, actor: Actor, paymentRef: string, env: RefundEnv, followUp?: FollowUpDeps) {
  const paid = await loadRegisterSale(pool, actor, paymentRef);
  await settleReturns(pool, paid.paymentRef);
  const state = await loadSaleState(pool, paid);
  const head = await saleHead(pool, paid.paymentRef);
  const itemsSaved = !savedWithoutItems(paid);
  const lines = receiptLines(paid, String(head.note));
  const moneyBack = (await pool.query(
    `select claim_key, entry_type, paid_on, -sum(total_cents)::int as cents, max(recorded_by) as by from manual_payments
      where refund_of = $1 and entry_type <> 'payment' group by payment_ref, claim_key, entry_type, paid_on order by min(recorded_at)`, [paid.paymentRef])).rows;
  const keys = state.held.flatMap(piece => piece.orderKey ?? []);
  const orders = keys.length ? (await pool.query(
    `select request_key, qty, status from pro_shop_desk_lines where request_key = any($1::text[]) and status not in ('picked_up', 'canceled')`, [keys])).rows : [];
  const items = (await pool.query(`select id::text as id, price_cents from pro_shop_items where id::text = any($1::text[])`, [state.held.flatMap(piece => piece.itemId ?? [])])).rows;
  const name = await staffNames(pool, [head.sold_by, ...state.returns.map(row => row.actor_email), ...moneyBack.map(row => row.by)]);
  const paidBy = paid.payerGuardianId ? (await payerNames(pool, [paid.paymentRef])).get(paid.paymentRef) : undefined;
  // What a discount took off each line, and what it made free. Only read while discounts are on, and never for an order from the app.
  const uses = state.sale && !isAppSale(state.sale.sale_key) && await discountsOn(pool) ? (await pool.query(
    `select stock_line, ref_id, description, item_name, variant, qty, list_cents, off_cents, paid_cents, rule_name, reason, status, void_reason
       from shop_discount_uses where sale_key = $1 order by stock_line`, [state.sale.sale_key])).rows : null;
  const usedOn = new Map<number, Record<string, any>>();
  // By item, count and the amount paid. The ledger drops $0 lines and renumbers, so never by line number,
  // and the amount keeps the discount off a full price line of the same item.
  const paidUses = (uses || []).filter(one => one.status !== 'void' && Number(one.paid_cents) > 0);
  const lineOf = matchPaidUses(paid.lines, paidUses.map(use => ({ refId: String(use.ref_id || ''), description: String(use.description || ''), qty: Number(use.qty), paidCents: Number(use.paid_cents) })));
  for (const [index, use] of paidUses.entries()) if (lineOf[index] >= 0) usedOn.set(paid.lines[lineOf[index]].lineNo, use);
  const byHand = paid.method === 'cash' || paid.method === 'check';
  let refundNote = '';
  if (!canRefund(actor)) refundNote = 'Only an owner or a manager can refund.';
  else if (byHand && !canTakeCash(actor) && state.leftCents > 0) refundNote = 'Only an owner can give back cash or a check.';
  else if (!itemsSaved) refundNote = 'This sale was saved without its items. Refund it by amount in Billing.';
  else if (!byHand && !(await cardRefundsOn(pool, env))) refundNote = await cardRefundsOffText(pool);
  else if (!byHand && !paid.transactionId) refundNote = 'This sale has no Authorize.net transaction ID, so refund it there.';
  else if (state.waitingCents) refundNote = state.waitingNote;
  const itemReturns = state.returns.filter(row => row.status !== 'failed').map(row => ({
    kind: row.kind as string, on: chicagoToday(new Date(row.created_at)), by: name(row.actor_email), amountCents: row.amount_cents, status: row.status as string,
    items: row.lines.map(line => line.name + (line.variant ? ' · ' + line.variant : '') + (line.qty > 1 ? ' × ' + line.qty : '')).join(', '),
    newItem: row.new_item ? row.new_item.name + (row.new_item.variant ? ' · ' + row.new_item.variant : '') : null, restock: row.restock,
    // The family never had these, so they came off Orders and nothing went on the shelf.
    offOrders: row.status === 'done' && row.lines.every(line => (line.notGiven || 0) >= line.qty),
    // An order from the members app whose money went back while the family still picks it up. Only set when true.
    ...(row.lines.length && row.lines.every(line => line.order === 'keep') ? { keptPickup: true } : {}),
  }));
  const known = new Set(state.returns.map(row => 'refund:' + row.return_key));
  const otherReturns = moneyBack.filter(row => !known.has(String(row.claim_key))).map(row => ({
    kind: String(row.entry_type), on: asDay(row.paid_on)!, by: name(row.by), amountCents: Number(row.cents), status: 'done', items: '', newItem: null, restock: false, offOrders: false,
  }));
  return {
    status: 200,
    body: {
      sale: {
        paymentRef: paid.paymentRef, soldOn: asDay(head.paid_on), soldAt: new Date(head.at).toISOString(), locationId: paid.locationId,
        buyerName: await buyerName(pool, state), memberId: paid.memberId, method: paid.method, methodLabel: paid.methodLabel, last4: paid.last4, ...(paidBy ? { payerName: paidBy } : {}),
        receiptNumber: receiptNumber(paid), soldBy: name(head.sold_by), note: String(head.note), itemsSaved,
        lines: lines.map(line => ({
          lineNo: line.lineNo, description: line.description, qty: line.qty, amountCents: line.amountCents,
          totalCents: line.amountCents + line.taxCents + line.feeCents, refundedQty: refundedUnits(state.returns, line.lineNo),
          ...(usedOn.has(line.lineNo) ? { wasCents: Number(usedOn.get(line.lineNo)!.list_cents), discountCents: Number(usedOn.get(line.lineNo)!.off_cents), discountName: String(usedOn.get(line.lineNo)!.rule_name) } : {}),
        })),
        ...(uses?.length ? {
          discounts: uses.map(use => ({
            stockLine: Number(use.stock_line), itemName: String(use.item_name), variant: String(use.variant || ''), qty: Number(use.qty),
            listCents: Number(use.list_cents), offCents: Number(use.off_cents), paidCents: Number(use.paid_cents), free: Number(use.paid_cents) === 0,
            ruleName: String(use.rule_name), reason: use.reason || null, status: String(use.status), voidReason: use.void_reason || null,
          })),
        } : {}),
        taxCents: head.needs_details || !itemsSaved ? null : lines.reduce((sum, line) => sum + line.taxCents, 0),
        feeCents: lines.reduce((sum, line) => sum + line.feeCents, 0), totalCents: paid.totalCents,
        leftCents: state.leftCents, waitingCents: state.waitingCents, waitingNote: state.waitingNote,
        held: state.held.map(piece => ({
          id: piece.id, lineNo: piece.lineNo, itemId: piece.itemId, name: piece.name, variant: piece.variant, qty: piece.qty,
          priceCents: items.find(row => row.id === piece.itemId)?.price_cents ?? null,
          owed: Number(orders.find(row => row.request_key === piece.orderKey)?.qty) || 0,
        })),
        returns: [...itemReturns, ...otherReturns],
        saleKey: state.sale?.sale_key ?? null,
        stockWaiting: state.sale?.status === 'open',
        /** False for a sale with no stock record, so nothing says its pieces ever came off the shelf count. */
        stockSaved: !!state.sale,
        canRefund: !refundNote, refundNote, canEmail: receiptEmailsSending(followUp),
        email: await buyerEmail(pool, paid),
      },
    },
  };
}

export async function handleSales(input: {
  method: string; parts: string[]; search: URLSearchParams; actor: Actor | null; body: Record<string, unknown>; pool: SqlPool;
  env: RefundEnv & ReportEnv; followUp?: FollowUpDeps;
}): Promise<{ status: number; body: unknown }> {
  const actor = assertShopStaff(input.actor);
  const { parts, search, body, pool, env, followUp } = input;
  if (parts.length === 3) return listSales({ actor, search, pool });
  if (parts[3] === 'till') return readTill({ actor, search, pool });
  const paymentRef = parts[3];
  if (parts[4] === 'receipt') return sendAskedReceipt(pool, followUp, (await loadRegisterSale(pool, actor, paymentRef)).paymentRef, body);
  if (parts[4] === 'refund') return { status: 200, body: await refundItems({ actor, paymentRef, body, pool, env, followUp }) };
  if (parts[4] === 'exchange') return { status: 200, body: await exchangeItem({ actor, paymentRef, body, pool }) };
  return readSale(pool, actor, paymentRef, env, followUp);
}
