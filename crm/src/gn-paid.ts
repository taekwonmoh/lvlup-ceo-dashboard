/**
 * What was paid for one place on a camp list, and what of it went back: the SQL, and how the parts are
 * counted. The payment code asks this file under its lock (gn-owed.ts), so it imports no page, no
 * price and no list. An import of those from here makes a circle, and then the Worker does not start.
 */
import type { Queryable } from './payment-link.ts';

/** SQL: join the ledger payment of order `o` as `pay`. */
export const CAMP_PAY = `left join lateral (select p.payment_ref from manual_payments p where p.claim_key = o.claim_key and p.entry_type = 'payment' limit 1) pay on true`;
const itemBack = (payment: string, item: string, more = '') => `coalesce((select -sum(b.amount_cents + b.tax_cents + b.fee_cents) from manual_payments b
   where b.entry_type in ('refund', 'void', 'return', 'chargeback') and b.status = 'paid' and b.refund_of = ${payment} and b.ref_id = ${item}${more}), 0)::int`;
/** Of that, what an owner or a manager gave back while the child stays on the list. Nobody has to say again that the child comes. */
const KEPT = ` and exists (select 1 from billing_gateway_claims g where g.idempotency_key = b.claim_key and g.detail->>'keepsSpot' = 'true')`;
/** Of that, what evened out a cheaper date after a move (gn-owed.ts). Every other part made the price lower, such as an early price given later. */
const EVENED = ` and exists (select 1 from billing_gateway_claims g where g.idempotency_key = b.claim_key and g.detail->>'keepsSpot' = 'true' and g.detail->>'keptFor' = 'difference')`;
/** SQL: what already went back for item `i`: refunded, voided, returned by the bank, or disputed. */
export const ITEM_WENT_BACK = itemBack('pay.payment_ref', 'i.id::text');

/** The item of a card payment with everything needed to say what goes back. */
export const PAID_ITEM = `select i.id::text as item_id, i.cents, i.fee_cents, i.list_cents, i.price_kind, i.percent_off, i.price_reason, i.needs_place_why, i.move_asked_at, i.move_asked_note, i.move_asked_session::text as asked_session, i.session_id::text as bought,
    o.id::text as order_id, o.location_id, o.invoice_number, o.method_label, o.buyer_name, o.buyer_phone, o.buyer_email, o.family_code, to_char(o.created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as paid_on,
    pay.payment_ref::text as payment_ref, ${ITEM_WENT_BACK} as went_back, ${itemBack('pay.payment_ref', 'i.id::text', KEPT)} as given_back, ${itemBack('pay.payment_ref', 'i.id::text', EVENED)} as evened
  from gn_order_items i join gn_orders o on o.id = i.order_id ${CAMP_PAY}`;

/** SQL: the item of each place in $1, with what went back before its last move. */
export const SPOT_ITEMS = `select x.*, p.id::text as spot_id, p.session_id::text as session_now, p.used_move, p.moved_difference_cents, p.kept_back_cents, p.kept_price_cents, ${itemBack('x.payment_ref::uuid', 'x.item_id', `${EVENED} and b.recorded_at < p.created_at`)} as evened_before,
            (select greatest(0, coalesce(m.kept_back_cents, 0) - coalesce(m.kept_price_cents, 0)) from gn_spots m where m.id = p.moved_from) as kept_before from gn_spots p join lateral (${PAID_ITEM} where i.id = p.order_item_id) x on true where p.id = any($1::uuid[])`;

export type Kept = { kept_back_cents?: unknown; kept_price_cents?: unknown };
/** Of what went back outside the CRM and staff said the child comes: what evened out a cheaper date. The rest made the price lower. */
const keptEvened = (spot: Kept) => Math.max(0, Number(spot.kept_back_cents ?? 0) - Number(spot.kept_price_cents ?? 0));
/** What went back to even out a cheaper date while the child kept the spot: given back here, or in Authorize.net and staff said the child comes. */
export const evenedOf = (item: Record<string, any>, spot: Kept) => Number(item.evened) + Math.min(keptEvened(spot), Math.max(0, Number(item.went_back) - Number(item.given_back)));

/** Of a row of SPOT_ITEMS: what evened out a cheaper date before the last move, and since. A lower price is the family's price, and is in neither. */
export function evenedParts(row: Record<string, any>): { before: number; since: number } {
  const evened = evenedOf(row, row), before = Math.min(evened, Number(row.evened_before) + Number(row.kept_before ?? 0));
  return { before, since: evened - before };
}
/** What of a lower price nobody gave back yet. `cents`: the new date less the old one. */
export const openCents = (cents: number, since: number): number => Math.max(0, -cents - since);
/** The same for the child who has this place now. */
export async function openDifference(db: Queryable, spotId: string | null | undefined): Promise<number> {
  const row = spotId ? (await db.query(SPOT_ITEMS, [[spotId]])).rows[0] : null;
  return row?.moved_difference_cents ? openCents(Number(row.moved_difference_cents), evenedParts(row).since) : 0;
}
