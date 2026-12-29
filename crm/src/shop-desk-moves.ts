/**
 * Two moves on an Orders line that are not a step on the Orders board: canceling a line that is
 * still open, and handing a piece over straight from the shelf.
 *
 * Both run inside the caller's transaction and write the line and its history the way the board
 * does (pos-fulfillment.ts), which is not changed. Nothing here charges, refunds, or sends anything.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { appLineOf } from './pos-fulfillment.ts';
import { applyStockMove, sellableQty } from './pos-stock.ts';
import { assertUuid, type Sql } from './query.ts';
import { lockStock, saveStock } from './shop-stock.ts';

const CLOSED = ['picked_up', 'canceled'];

/**
 * A line of an order that was paid in the members app is never moved here. Canceling one has to
 * answer what happens to the money, and handing one over has to count the piece that is held for it.
 * Both are done on Pro Shop, Orders (pos-fulfillment.ts).
 */
const notAnAppOrder = (requestKey: unknown) => {
  if (appLineOf(String(requestKey || ''))) throw new CrmError(409, 'paid_in_app', 'This order was paid in the app. Change it on Pro Shop, Orders. Nothing was changed.');
};

/**
 * Cancel the Orders line with this key while it is still open. Pieces that already arrived stay on
 * the shelf to sell, as with any canceled line.
 *   canceled   the line was open and is canceled now, with the note in its history
 *   not_open   the line was already picked up or canceled. Nothing was changed.
 *   none       there is no line with this key
 */
export async function cancelOpenDeskLine(client: Sql, requestKey: string, note: string, actorEmail: string | null): Promise<'canceled' | 'not_open' | 'none'> {
  notAnAppOrder(requestKey);
  const line = (await client.query(`select id, status from pro_shop_desk_lines where request_key = $1 for update`, [requestKey])).rows[0];
  if (!line) return 'none';
  if (CLOSED.includes(String(line.status))) return 'not_open';
  await client.query(`update pro_shop_desk_lines set status = 'canceled', actor_email = $2, status_at = now() where id = $1`, [line.id, actorEmail]);
  await client.query(
    `insert into pro_shop_desk_events (line_id, from_status, to_status, note, actor_email) values ($1, $2, 'canceled', $3, $4)`,
    [line.id, line.status, String(note || '').slice(0, 200) || null, actorEmail]);
  return 'canceled';
}

/**
 * The piece is on the shelf, so staff hand it over now and the line closes as picked up. The
 * school's count goes down once, by what the shelf really has. A line that already put its pieces on
 * the shelf (Received) takes those same pieces off, as Picked up on the board does.
 *
 * `taken` is how many pieces came off the count. A line that is closed already answers 0 and changes
 * nothing. Going back a step on the Orders board puts back only pieces the line itself received: a
 * piece taken straight from the shelf is not put back by that, and staff fix the count in Inventory.
 */
export async function handOverFromShelf(client: Sql, lineId: string, actor: Actor): Promise<{ taken: number }> {
  const line = (await client.query(
    `select id, location_id, item_id::text as item_id, variant, qty, status, stock_added_qty, stock_removed_qty, request_key from pro_shop_desk_lines where id = $1 for update`,
    [assertUuid(lineId)])).rows[0];
  if (!line || !canSeeLocation(actor, String(line.location_id))) throw new CrmError(404, 'not_found', 'That order was not found. Refresh the page.');
  notAnAppOrder(line.request_key);
  if (CLOSED.includes(String(line.status))) return { taken: 0 };
  const qty = Number(line.qty);
  const added = Number(line.stock_added_qty) || 0;
  let taken = 0;
  if (line.item_id) {
    const book = (await lockStock(client, [String(line.item_id)])).get(String(line.item_id));
    // An item nobody counts, such as a gift card, stays uncounted.
    const onShelf = book ? sellableQty(book, String(line.location_id)) : null;
    if (book && onShelf != null) {
      taken = Math.min(added || qty, Math.max(0, onShelf));
      if (taken > 0) {
        const applied = applyStockMove(book, { reason: 'sold', locationId: String(line.location_id), qty: taken });
        await saveStock(client, String(line.item_id), book, applied, { actorEmail: actor.email || null, note: 'Handed over from the shelf, shop order', variant: line.variant });
      }
    }
  }
  // The line remembers only pieces it put on the shelf itself, as the board's own Picked up does.
  await client.query(
    `update pro_shop_desk_lines set status = 'picked_up', actor_email = $2, status_at = now(), stock_removed_qty = $3 where id = $1`,
    [line.id, actor.email || null, added ? taken : 0]);
  await client.query(
    `insert into pro_shop_desk_events (line_id, from_status, to_status, note, actor_email) values ($1, $2, 'picked_up', 'Handed over from the shelf', $3)`,
    [line.id, line.status, actor.email || null]);
  return { taken };
}
