/**
 * A Pro Shop sale that comes to $0.00, and taking a free item back.
 *
 *   POST /v1/pro-shop/discounts/free-sale               write the record of a free sale
 *   POST /v1/pro-shop/discounts/sales/:saleKey/void     Take back, from the Sales tab
 *   POST /v1/pro-shop/discounts/sales/:saleKey/email    send the free order email again
 *
 * A free sale never reaches a card, a gateway claim, or the ledger (manual_payments refuses a $0
 * payment, and every revenue page reads that table). What it writes is the record in
 * shop_discount_sales and shop_discount_uses: the retail price, the rule, the reason and the person.
 * The stock step is the register's own (`finish` in shop-sales.ts), which now asks for this record.
 *
 * The server prices the cart. The page sends items, counts, and which discount goes on which line.
 * It never sends a price. Everything here is refused while crm_feature_flags.shop_discounts is off.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { sendFreeOrderEmail, type FreeOrderEmail } from './comp-receipt.ts';
import { chicagoToday } from './dates.ts';
import { CARD_MAY_HAVE_PAID } from './earlier-charge.ts';
import { CrmError } from './errors.ts';
import { claimKeyOk } from './gateway-claim.ts';
import type { FollowUpDeps } from './payment-followup.ts';
import { RETURN_NOTES } from './pos-fulfillment.ts';
import { applyStockMove, sellableQty } from './pos-stock.ts';
import { isUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { discountRecord, priceSale } from './sale-pricing.ts';
import { adpAfterVoid } from './adp-orders.ts';
import { assertShopStaff, dropOwed } from './sale-returns.ts';
import { cartThings, discountsOff, discountsOn, HAND_ONLY, isHandGiver, recordFreeSale, roleOf, type StockEntry } from './shop-discount-store.ts';
import { cleanReason, dollars, sameText } from './shop-discounts.ts';
import { finishSaleIn, saleOrderKey } from './shop-sales.ts';
import { lockStock, saveStock } from './shop-stock.ts';

type Answer = { status: number; body: unknown };

export function isFreeSalePath(method: string, parts: string[]): boolean {
  if (method !== 'POST' || parts[0] !== 'v1' || parts[1] !== 'pro-shop' || parts[2] !== 'discounts') return false;
  if (parts.length === 4) return parts[3] === 'free-sale';
  return parts.length === 6 && parts[3] === 'sales' && (parts[5] === 'void' || parts[5] === 'email');
}

const NOT_MOVED = 'Nothing was taken off the shelf.';
const clip = (raw: unknown, max: number) => String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const changed = () => new CrmError(409, 'sale_changed', `The items in this sale changed. Refresh the page and try again. ${NOT_MOVED}`);

type FreeLine = {
  kind: 'item'; category: 'retail'; description: string; amountCents: number; qty: number; refId: string; taxable: true; lineTotalCents: number;
  variant: string; stockLine: number | null;
};

/** The lines of a free sale. Any price the page sent is not read: the catalog price replaces the 0. */
function readLines(raw: unknown): FreeLine[] {
  const bad = (message: string) => new CrmError(400, 'bad_lines', `${message} ${NOT_MOVED}`);
  if (!Array.isArray(raw) || !raw.length || raw.length > 100) throw bad('Add an item first.');
  return raw.map((entry) => {
    const line = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    const refId = String(line.refId || '').slice(0, 64);
    // A line with no item behind it keeps a typed price, so it cannot be free here.
    if (!refId) throw bad('This item cannot take a discount.');
    const qty = Number(line.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw bad('Sell 1 to 99 of an item at a time.');
    const stockLine = line.stockLine == null || line.stockLine === '' ? null : Number(line.stockLine);
    return { kind: 'item', category: 'retail', description: clip(line.description, 200), amountCents: 0, qty, refId, taxable: true, lineTotalCents: 0, variant: clip(line.variant, 80), stockLine };
  });
}

/**
 * The stock list and the lines are the same set, both ways: every line names one entry of the stock
 * list with the same item, size and count, no entry is named twice, and none is left over. So
 * nothing that was not priced here can leave the shelf with this sale.
 */
async function assertSameItems(db: Pick<Sql, 'query'>, lines: FreeLine[], stock: StockEntry[]): Promise<void> {
  if (lines.length !== stock.length) throw changed();
  const things = await cartThings(db, lines);
  const named = new Set<number>();
  for (const [index, line] of lines.entries()) {
    const thing = things[index];
    const at = Number(line.stockLine);
    if (!thing || line.stockLine == null || !Number.isInteger(at) || named.has(at)) throw changed();
    const entry = stock[at];
    if (!entry || String(entry.itemId).toLowerCase() !== thing.id.toLowerCase() || Number(entry.qty) !== line.qty || !sameText(entry.variant, line.variant)) throw changed();
    named.add(at);
  }
}

async function freeSale(pool: SqlPool, actor: Actor, body: Record<string, unknown>, followUp?: FollowUpDeps): Promise<Answer> {
  const saleKey = String(body.saleKey || '');
  // A register sale. Keys with a colon belong to other paths (cash:, refund:, sale:, app:, adp:).
  if (!claimKeyOk(saleKey) || saleKey.includes(':')) throw new CrmError(400, 'bad_key', `This sale has no sale number. Refresh the page and try again. ${NOT_MOVED}`);
  const locationId = String(body.locationId || '');
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Choose the school making the sale.');
  if (!canSeeLocation(actor, locationId)) throw new CrmError(403, 'forbidden', 'That school is outside your access.');
  const lines = readLines(body.lines);
  const memberId = body.memberId ? String(body.memberId).toLowerCase() : null;
  let familyId: string | null = null;
  if (memberId) {
    const member = isUuid(memberId) ? (await pool.query(`select location_id, family_id::text as family_id from members where id = $1`, [memberId])).rows[0] : null;
    if (!member || !canSeeLocation(actor, String(member.location_id || ''))) throw new CrmError(404, 'member_not_found', 'That member is not in this CRM.');
    familyId = member.family_id ? String(member.family_id) : null;
  }
  const on = chicagoToday();

  const out = await withTx(pool, async (client) => {
    const stock = (await client.query(
      `select location_id, buyer_name, method, lines, status from pro_shop_sale_stock where sale_key = $1 for update`, [saleKey])).rows[0];
    // The register saves the items first. What is free is what leaves the shelf.
    if (!stock || stock.location_id !== locationId) throw new CrmError(409, 'discount_needs_sale', `A discount needs a sale at the register. ${NOT_MOVED}`);
    if (stock.status === 'dropped') throw new CrmError(409, 'sale_removed', `This sale was removed from the list. Start a new sale. ${NOT_MOVED}`);
    const money = (await client.query(
      `select exists (select 1 from billing_gateway_claims c where c.idempotency_key = $1 and ${CARD_MAY_HAVE_PAID}) as card,
              exists (select 1 from manual_payments p where p.entry_type = 'payment' and p.claim_key in ($1, 'cash:' || $1)) as paid,
              (select status from shop_discount_sales where sale_key = $1) as record`, [saleKey])).rows[0];
    if (money.paid) throw new CrmError(409, 'sale_paid', 'This sale already has a payment. Start a new sale. Nothing was changed.');
    if (money.card) throw new CrmError(409, 'sale_unclear', 'A card may already have been charged for this sale. Look it up before you try again. Nothing was changed.');
    // The stock step already ran with no free sale on record: an older No charge sale. It is not rewritten.
    if (stock.status === 'done' && money.record !== 'done') throw new CrmError(409, 'sale_finished', 'This sale is already finished.');

    const sale = await priceSale(client, {
      lines, locationId, promoCode: body.promoCode, on,
      discounts: { actor, memberId, asks: body.discounts, saleKey, stock: stock.lines as StockEntry[], rawLines: body.lines },
    });
    if (sale.totalCents !== 0) {
      throw new CrmError(409, 'not_free', `This sale comes to ${dollars(sale.totalCents)}. Take the payment at the register. ${NOT_MOVED}`);
    }
    await assertSameItems(client, lines, stock.lines as StockEntry[]);
    const { already } = await recordFreeSale(client, discountRecord(sale, {
      saleKey, locationId, memberId, familyId, buyerName: String(stock.buyer_name || ''), source: 'desk', actorEmail: actor.email || null,
    }));
    // The page may have started this sale as a card sale before the discounts made it free.
    if (stock.status === 'open' && stock.method !== 'none') await client.query(`update pro_shop_sale_stock set method = 'none' where sale_key = $1`, [saleKey]);
    return { sale, already };
  });

  // After the record is saved. An email that fails never undoes a free sale.
  const email: FreeOrderEmail = out.already ? await savedEmail(pool, saleKey) : await sendFreeOrderEmail(pool, followUp, [saleKey]);
  const { sale } = out;
  return {
    status: 200,
    body: {
      on: true, done: true, already: out.already, saleKey,
      lines: sale.lines.map((line, index) => ({
        line: index, refId: line.refId, description: line.description, variant: line.variant, stockLine: line.stockLine, qty: line.qty,
        unitCents: line.amountCents, listCents: line.amountCents * line.qty, offCents: line.offCents || 0, paidCents: line.lineTotalCents, taxCents: line.taxCents,
        discount: line.discount || null,
      })),
      subtotalCents: sale.subtotalCents, discountCents: sale.discountCents, priceCents: sale.priceCents, taxCents: sale.taxCents, totalCents: sale.totalCents,
      email,
    },
  };
}

async function savedEmail(pool: SqlPool, saleKey: string): Promise<FreeOrderEmail> {
  const status = (await pool.query(`select email_status from shop_discount_sales where sale_key = $1`, [saleKey])).rows[0]?.email_status;
  return status === 'sent' || status === 'no_address' || status === 'failed' ? status : 'off';
}

// ---------------------------------------------------------------------------------------------
// Take back
// ---------------------------------------------------------------------------------------------

export type TakenBack = {
  stockLine: number; itemName: string; variant: string; qty: number;
  /** Something was paid for this line. Only the discount came off the record. */
  paid: boolean;
  /** Pieces the shop still owed, taken off Orders. */
  offOrders: number;
  /** Pieces put back on the shelf count. */
  backOnShelf: number;
  /** A custom item that is already ordered. Nothing was canceled. Staff decide. */
  decide: boolean;
};

/**
 * Take discount uses back, inside the caller's transaction. Only a use that is `applied` is touched,
 * so a second call moves nothing and answers `already`.
 *
 * A free line (nothing was paid for it): pieces the shop still owed come off Orders, and pieces the
 * family had go back on the shelf count only when `restock` is true. If the stock step of a free sale
 * never ran and all of it is taken back, the sale is closed as removed and nothing leaves the shelf.
 * A custom item that is already ordered is left on Orders for staff to decide.
 *
 * A line with money paid: only the use is voided, which frees its limit. No stock and no money move.
 * The item itself is returned with Refund on the Sales tab.
 *
 * `stockLines` picks the lines. Without it every applied use of the sale is taken back.
 */
export async function voidUses(client: Sql, input: { saleKey: string; stockLines?: number[]; reason: string; actorEmail: string | null; restock: boolean }): Promise<{ voided: number; already: boolean; lines: TakenBack[] }> {
  const { saleKey, actorEmail } = input;
  const reason = String(input.reason || '').slice(0, 200);
  // The stock step's row is locked first, then the record: the same order as the free sale route, so the
  // two never wait on each other.
  let stock = (await client.query(`select status, lines from pro_shop_sale_stock where sale_key = $1 for update`, [saleKey])).rows[0] as { status: string; lines: StockEntry[] } | undefined;
  // An automatic ADP order has no stock step. A stock list somebody saved under its number is not part of it.
  if (saleKey.startsWith('adp:')) stock = undefined;
  const sale = (await client.query(`select location_id, total_cents, status from shop_discount_sales where sale_key = $1 for update`, [saleKey])).rows[0];
  if (!sale) throw new CrmError(404, 'not_found', 'That sale was not found.');
  const all = (await client.query(`select * from shop_discount_uses where sale_key = $1 order by stock_line for update`, [saleKey])).rows;
  const asked = input.stockLines?.length ? all.filter(use => input.stockLines!.includes(Number(use.stock_line))) : all;
  if (!asked.length) throw new CrmError(404, 'not_found', 'That item was not found on this sale. Refresh the page.');
  const targets = asked.filter(use => use.status === 'applied');
  if (!targets.length) {
    // A card is still being charged for it, or was. Nobody takes back what is not given yet.
    if (asked.some(use => use.status === 'held')) {
      // Held for more than an hour means the card never gave a clear answer. Waiting will not finish it.
      const stuck = asked.some(use => use.status === 'held' && Date.now() - new Date(use.created_at).getTime() > 60 * 60 * 1000);
      throw new CrmError(409, 'sale_unclear', stuck
        ? 'We do not know if this card was charged. Settle it under Billing, Charges to check, first. Nothing was changed.'
        : 'This sale is not finished yet. Try again in a few minutes. Nothing was changed.');
    }
    return { voided: 0, already: true, lines: [] };
  }
  const locationId = String(sale.location_id);
  const taking = new Set(targets.map(use => Number(use.stock_line)));
  const staying = all.filter(use => use.status !== 'void' && !taking.has(Number(use.stock_line)));

  // The stock step of this sale. A free sale that is taken back whole before it ran never leaves the shelf.
  const everyLine = !stock || stock.lines.length === all.length;
  const whole = Number(sale.total_cents) === 0 && !staying.length && everyLine;
  if (stock?.status === 'open') {
    if (whole) {
      await client.query(`update pro_shop_sale_stock set status = 'dropped', closed_at = now() where sale_key = $1`, [saleKey]);
      stock = { ...stock, status: 'dropped' };
    } else {
      // Other items of this sale still go out, so the stock step runs now. Then this line is taken back from it.
      await finishSaleIn(client, saleKey, actorEmail);
      stock = { ...stock, status: 'done' };
    }
  }

  const shelf = { locationId, actorEmail, note: RETURN_NOTES.refund };
  const lines: TakenBack[] = [];
  for (const use of targets) {
    const qty = Number(use.qty);
    const out: TakenBack = { stockLine: Number(use.stock_line), itemName: String(use.item_name), variant: String(use.variant || ''), qty, paid: Number(use.paid_cents) > 0, offOrders: 0, backOnShelf: 0, decide: false };
    if (!out.paid && stock?.status !== 'dropped') {
      const orderKey = saleOrderKey(saleKey, out.stockLine);
      const order = (await client.query(`select id, status from pro_shop_desk_lines where request_key = $1 for update`, [orderKey])).rows[0];
      if (use.custom_order_id && order && ['ordered', 'received', 'ready_for_pickup'].includes(String(order.status))) {
        // Made for this student and already on its way. The system does not cancel it.
        out.decide = true;
        await client.query(
          `insert into pro_shop_desk_events (line_id, from_status, to_status, note, actor_email) values ($1, $2, $2, 'Free item taken back. Decide what to do with this order.', $3)`,
          [order.id, order.status, actorEmail]);
      } else {
        out.offOrders = await dropOwed(client, orderKey, qty, shelf);
        if (order) {
          const now = (await client.query(`select status from pro_shop_desk_lines where id = $1`, [order.id])).rows[0];
          await client.query(
            `insert into pro_shop_desk_events (line_id, from_status, to_status, note, actor_email) values ($1, $2, $2, 'Free item taken back', $3)`,
            [order.id, now.status, actorEmail]);
        }
        // Pieces the family had. They came off the shelf count in the stock step, or at Picked up.
        const had = stock?.status === 'done' ? qty - out.offOrders : order?.status === 'picked_up' ? qty : 0;
        if (input.restock && had > 0 && use.item_id) {
          const book = (await lockStock(client, [String(use.item_id)])).get(String(use.item_id));
          // An item nobody counts stays uncounted.
          if (book && sellableQty(book, locationId) != null) {
            await saveStock(client, String(use.item_id), book, applyStockMove(book, { reason: 'returned', locationId, qty: had }), { actorEmail, note: 'Free item taken back', variant: out.variant });
            out.backOnShelf = had;
          }
        }
      }
    }
    await client.query(
      `update shop_discount_uses set status = 'void', void_by = $2, void_at = now(), void_reason = $3 where id = $1`,
      [use.id, actorEmail || 'staff', reason]);
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, location_id, detail) values ($1, 'shop_discount_void', 'shop_discount_sale', $2, $3::jsonb)`,
      [actorEmail, locationId, JSON.stringify({
        saleKey, stockLine: out.stockLine, item: out.itemName, variant: out.variant, qty, ruleName: use.rule_name, listCents: Number(use.list_cents), offCents: Number(use.off_cents),
        paidCents: Number(use.paid_cents), reason, restock: input.restock === true, offOrders: out.offOrders, backOnShelf: out.backOnShelf, decide: out.decide,
      })]);
    lines.push(out);
  }
  // A free sale with nothing left on it is no longer a sale on record.
  if (whole) await client.query(`update shop_discount_sales set status = 'void', settled_at = now() where sale_key = $1`, [saleKey]);
  return { voided: lines.length, already: false, lines };
}

/** What staff read after Take back. */
export function takeBackWords(out: { already: boolean; lines: TakenBack[] }): string {
  if (out.already) return 'Already taken back.';
  const said = ['Taken back.'];
  const back = out.lines.reduce((sum, line) => sum + line.backOnShelf, 0);
  const off = out.lines.reduce((sum, line) => sum + line.offOrders, 0);
  if (back) said.push(`${back} went back on the shelf count.`);
  if (off) said.push(`${off} came off Orders.`);
  if (out.lines.some(line => line.decide)) said.push('A custom order is already placed. It was not canceled. Decide what to do with it on Orders.');
  if (out.lines.some(line => line.paid)) said.push('The discount came off the record. No money moved. To return the item, use Refund.');
  if (!back && out.lines.some(line => !line.paid && !line.decide)) said.push('The shelf count was not changed.');
  return said.join(' ');
}

async function takeBack(pool: SqlPool, actor: Actor, saleKey: string, body: Record<string, unknown>): Promise<Answer> {
  // Take back is for the people on the short list only. An owner or a discount manager who is not on it is refused.
  if (!await isHandGiver(pool, actor)) throw new CrmError(403, 'forbidden', `${HAND_ONLY} Nothing was changed.`);
  const notFound = new CrmError(404, 'not_found', 'That sale was not found.');
  if (!claimKeyOk(saleKey)) throw notFound;
  const reason = cleanReason(body.reason);
  if (!reason) throw new CrmError(400, 'bad_reason', 'Type a reason of 3 to 200 letters. Nothing was changed.');
  const stockLines = Array.isArray(body.stockLines) ? body.stockLines.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 999) : [];
  const seen = (await pool.query(`select location_id from shop_discount_sales where sale_key = $1`, [saleKey])).rows[0];
  if (!seen || !canSeeLocation(actor, String(seen.location_id))) throw notFound;
  const out = await withTx(pool, async (client) => {
    const done = await voidUses(client, { saleKey, stockLines, reason, actorEmail: actor.email || null, restock: body.restock === true });
    // In this transaction, so the Free ADP items card and the use never disagree.
    if (saleKey.startsWith('adp:')) await adpAfterVoid(client, saleKey);
    return done;
  });
  return { status: 200, body: { on: true, ...out, message: takeBackWords(out) } };
}

const EMAIL_WORDS: Record<FreeOrderEmail, string> = {
  sent: 'The email was sent.',
  off: 'Free order emails are off, or this discount does not send one. Nothing was sent.',
  no_address: 'This family has no email address on file. Nothing was sent.',
  failed: 'The email did not go out. Try again in a few minutes.',
};

async function emailAgain(pool: SqlPool, actor: Actor, saleKey: string, body: Record<string, unknown>, followUp?: FollowUpDeps): Promise<Answer> {
  if (!await roleOf(pool, actor)) throw new CrmError(403, 'forbidden', 'Staff only.');
  const notFound = new CrmError(404, 'not_found', 'That sale was not found.');
  if (!claimKeyOk(saleKey)) throw notFound;
  const sale = (await pool.query(`select location_id, status, total_cents from shop_discount_sales where sale_key = $1`, [saleKey])).rows[0];
  if (!sale || !canSeeLocation(actor, String(sale.location_id))) throw notFound;
  if (sale.status !== 'done' || Number(sale.total_cents) !== 0) throw new CrmError(409, 'not_free', 'This is not a free sale on record. Nothing was sent.');
  const sendKey = String(body.sendKey || '');
  if (!/^[A-Za-z0-9_-]{4,40}$/.test(sendKey)) throw new CrmError(400, 'bad_key', 'Refresh the page and try again. Nothing was sent.');
  const email = await sendFreeOrderEmail(pool, followUp, [saleKey], { again: sendKey });
  return { status: 200, body: { on: true, email, message: EMAIL_WORDS[email] } };
}

/** The caller already knows the path is one of ours. */
export async function handleFreeSale(input: { method: string; parts: string[]; actor: Actor | null; body: Record<string, unknown>; pool: SqlPool; followUp?: FollowUpDeps }): Promise<Answer> {
  const { parts, body, pool } = input;
  const actor = assertShopStaff(input.actor);
  if (!await discountsOn(pool)) throw discountsOff(parts[3] === 'free-sale' ? NOT_MOVED : 'Nothing was changed.');
  if (parts[3] === 'free-sale') return freeSale(pool, actor, body, input.followUp);
  const saleKey = String(parts[4] || '');
  return parts[5] === 'void' ? takeBack(pool, actor, saleKey, body) : emailAgain(pool, actor, saleKey, body, input.followUp);
}
