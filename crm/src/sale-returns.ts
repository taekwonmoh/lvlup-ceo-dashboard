/**
 * Items that come back on a register sale, and swaps for another size.
 *
 *   POST /v1/pro-shop/sales/:paymentRef/refund
 *     { returnKey, lines: [{ from, qty }], restock, reason, expectedCents, confirm: true }
 *   POST /v1/pro-shop/sales/:paymentRef/exchange
 *     { returnKey, from, qty, toItemId, toVariant, restock }
 *
 * The money side is payment-refund.ts, with its own checks, permissions, and claim. This
 * file works out what the chosen items cost, asks for that refund, and moves the stock once
 * it is approved. The row in pro_shop_returns is saved first, so a refund that stops in
 * between is finished later under the same number and never sent or restocked twice.
 *
 * An exchange is for an item at the same price. No money moves, so any register login may
 * do it. A different price is a refund and a new sale. A piece of an app order is swapped
 * only after it was picked up.
 *
 * An order a family paid in the members app (its sale number starts `app:`) waits on Orders
 * until it is picked up. A refund of a piece that still waits there has to say what happens
 * to the pickup: lines: [{ from, qty, order: 'cancel' | 'keep' }]. Cancel takes it off Orders
 * and the piece stays on the shelf to sell. Keep leaves it on Orders for the family.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import type { ReportEnv } from './authnet-reports.ts';
import { isAppSale } from './app-sale.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { assertCanTakeCash, isCashMethod } from './owner-rules.ts';
import { CARD_MAY_HAVE_PAID } from './earlier-charge.ts';
import { loadMoneyTaken, loadPaidPayment, lockPayment, waitingText, type MoneyLine, type PaidPayment } from './money-back.ts';
import { handlePaymentRefund, type RefundAnswer } from './payment-refund.ts';
import type { FollowUpDeps } from './payment-followup.ts';
import { insertDeskLine, RETURN_NOTES } from './pos-fulfillment.ts';
import { applyStockMove, sellableQty } from './pos-stock.ts';
import { assertUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { assertCanRefund, type RefundEnv } from './refund-access.ts';
import { platformRoleOf } from './scope.ts';
import { finishPaidSale, loadSale, saleOrderKey, type SaleRow } from './shop-sales.ts';
import { lockStock, saveStock } from './shop-stock.ts';
import { walkInNameSql } from './walk-in.ts';

type Piece = { itemId: string | null; name: string; variant: string };

/** Pieces a family has from one sale: a line of the sale, or what an exchange gave them for it. */
export type Held = Piece & {
  /** The sale's line number, or the number of the exchange. */
  id: string;
  lineNo: number;
  qty: number;
  /** Its line on Orders, when the shelf ran out. */
  orderKey: string | null;
};

/** What staff said happens to a paid app order that was not picked up yet. */
export type PickupAnswer = 'cancel' | 'keep';

type ReturnedLine = Piece & {
  from: string;
  lineNo: number;
  qty: number;
  /** Pieces the family never got, because the shop still owed them. */
  notGiven?: number;
  /** An app order that still waited on Orders: the answer staff gave. */
  order?: PickupAnswer;
  /** Pieces of it that were not picked up when staff answered. Whatever happens later, these never go back on the shelf count. */
  waiting?: number;
};

/** The history note on an Orders line whose money went back while the family still gets it. */
export const KEPT_PICKUP_NOTE = 'Refunded. The family still picks it up.';

/** A sale a family paid in the members app. Its pieces wait on Orders until they are picked up. */
export { isAppSale };

export type ReturnRow = {
  return_key: string;
  payment_ref: string;
  location_id: string;
  kind: 'refund' | 'exchange';
  lines: ReturnedLine[];
  new_item: Piece | null;
  restock: boolean;
  amount_cents: number;
  reason: string;
  status: 'open' | 'done' | 'failed';
  actor_email: string | null;
  created_at: string | Date;
};

const lineTotal = (line: MoneyLine) => line.amountCents + line.taxCents + line.feeCents;

/** What the first `units` pieces of a line cost, so every piece of it adds up to the whole. */
export const unitsCents = (line: { totalCents: number; qty: number }, units: number) => Math.floor((line.totalCents * units) / line.qty);

export async function loadReturns(db: Sql, paymentRef: string): Promise<ReturnRow[]> {
  return (await db.query(`select * from pro_shop_returns where payment_ref = $1 order by created_at, return_key`, [paymentRef])).rows as ReturnRow[];
}

/** The sale number the register used. A payment from before sale numbers has none. */
export async function saleKeyOf(db: Sql, paymentRef: string): Promise<string | null> {
  const row = (await db.query(
    `select claim_key from manual_payments where payment_ref = $1 and entry_type = 'payment' and claim_key is not null limit 1`, [paymentRef])).rows[0];
  return row ? String(row.claim_key).replace(/^cash:/, '') : null;
}

/**
 * A sale saved without its items, as the register did before the ledger kept them. Its rows
 * are only prices, and one may be the sales tax, so nothing here can come back by item.
 */
export const savedWithoutItems = (paid: PaidPayment) => paid.lines.every(line => !line.description);

const words = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Which shop item each paid line was, from the items saved with the sale, then from the SKU on the payment. */
/** True once migration 276 is applied. Asked this way so a missing table never breaks the caller's transaction. */
const hasDiscountRecords = async (db: Sql) => (await db.query(`select to_regclass('public.shop_discount_uses') is not null as there`)).rows[0]?.there === true;

async function soldPieces(db: Sql, paid: PaidPayment, sale: SaleRow | null): Promise<Held[]> {
  if (savedWithoutItems(paid)) return [];
  const refs = paid.lines.map(line => line.refId).filter(Boolean);
  const items = refs.length ? (await db.query(
    `select id::text as id, sku from pro_shop_items where sku = any($1::text[]) or id::text = any($1::text[])`, [refs])).rows : [];
  // A piece that was free in this sale has no paid line. Its place in the sale, and its line on Orders,
  // must never be taken for a paid piece of the same item. Read whenever the table is there, not only
  // while the switch is on: a sale made while it was on is refunded the same way after it is turned off.
  // Sales from before the rules have no rows, so nothing changes for them. An order from the members
  // app never has a register discount, so nothing is looked up for it.
  // A row marked "replaced" is from an earlier cart under this sale number that was never paid. The sale
  // went on without it, so its place in the stock list belongs to a piece of the cart that was paid.
  const free = sale && !isAppSale(sale.sale_key) && await hasDiscountRecords(db) ? new Set((await db.query(
    `select stock_line from shop_discount_uses where sale_key = $1 and paid_cents = 0 and not (status = 'void' and void_by is not distinct from 'system:replaced')`,
    [sale.sale_key])).rows.map(row => Number(row.stock_line))) : new Set<number>();
  const open = (sale?.lines || []).map((line, index) => ({ ...line, index })).filter(row => !free.has(row.index));
  return paid.lines.map((line): Held => {
    const item = items.find(row => row.sku === line.refId || row.id === line.refId);
    const text = words(line.description || '');
    const same = open.filter(row => row.qty === line.qty);
    const match = same.find(row => words(row.name + (row.variant ? ' · ' + row.variant : '')) === text)
      || same.find(row => !!item && row.itemId === item.id);
    if (match) open.splice(open.indexOf(match), 1);
    return {
      id: String(line.lineNo),
      lineNo: line.lineNo,
      qty: line.qty,
      itemId: match?.itemId ?? (item ? String(item.id) : null),
      name: match?.name ?? (text || 'Item'),
      variant: match?.variant ?? '',
      orderKey: sale && match ? saleOrderKey(sale.sale_key, match.index) : null,
    };
  });
}

const live = (returns: ReturnRow[]) => returns.filter(row => row.status !== 'failed');

/** What the family still has, after every refund and exchange. */
export function heldAfter(sold: Held[], returns: ReturnRow[]): Held[] {
  const held = sold.map(row => ({ ...row }));
  for (const row of live(returns)) {
    for (const line of row.lines) {
      const at = held.find(piece => piece.id === line.from);
      if (at) at.qty -= line.qty;
      if (row.new_item) held.push({ ...row.new_item, id: row.return_key, lineNo: line.lineNo, qty: line.qty, orderKey: saleOrderKey(row.return_key, 0) });
    }
  }
  return held.filter(row => row.qty > 0);
}

/** Pieces of each line already refunded. An exchange gives no money back. */
export function refundedUnits(returns: ReturnRow[], lineNo: number): number {
  return live(returns).filter(row => row.kind === 'refund').flatMap(row => row.lines)
    .filter(line => line.lineNo === lineNo).reduce((sum, line) => sum + line.qty, 0);
}

export type SaleState = { paid: PaidPayment; sale: SaleRow | null; held: Held[]; returns: ReturnRow[]; leftCents: number; waitingCents: number; waitingNote: string };

export async function loadSaleState(db: Sql, paid: PaidPayment): Promise<SaleState> {
  const saleKey = await saleKeyOf(db, paid.paymentRef);
  const sale = saleKey ? await loadSale(db, saleKey) : null;
  const returns = await loadReturns(db, paid.paymentRef);
  const taken = (await loadMoneyTaken(db, [paid.paymentRef])).get(paid.paymentRef);
  return {
    paid, sale, returns, held: heldAfter(await soldPieces(db, paid, sale), returns),
    leftCents: Math.max(0, paid.totalCents - (taken?.cents ?? 0)), waitingCents: taken?.waitingCents ?? 0, waitingNote: waitingText(taken),
  };
}

/** What giving back these items comes to. Never more than is left, unless an earlier refund has no answer yet. */
function itemsCents(state: SaleState, lines: ReturnedLine[]): number {
  const units = new Map<number, number>();
  for (const line of lines) units.set(line.lineNo, (units.get(line.lineNo) || 0) + line.qty);
  let cents = 0;
  for (const [lineNo, qty] of units) {
    const line = state.paid.lines.find(row => row.lineNo === lineNo)!;
    const whole = { totalCents: lineTotal(line), qty: line.qty };
    const before = refundedUnits(state.returns, lineNo);
    cents += unitsCents(whole, before + qty) - unitsCents(whole, before);
  }
  return state.waitingCents ? cents : Math.min(cents, state.leftCents);
}

function pick(held: Held[], from: unknown, rawQty: unknown): ReturnedLine {
  const piece = held.find(row => row.id === from);
  if (!piece) throw new CrmError(409, 'already_returned', 'That item was already returned or swapped. Open the sale again.');
  const qty = Number(rawQty);
  if (!Number.isInteger(qty) || qty < 1 || qty > piece.qty) {
    throw new CrmError(400, 'bad_qty', `Choose 1 to ${piece.qty} of ${piece.name}.`);
  }
  return { from: piece.id, lineNo: piece.lineNo, itemId: piece.itemId, name: piece.name, variant: piece.variant, qty };
}

/**
 * Every refund of an app order asks what happens to the pickup. A chosen piece that still waits on
 * Orders needs the answer, or nothing is saved and no money moves. A register sale is never asked.
 */
async function askPickups(db: Sql, state: SaleState, lines: ReturnedLine[], asked: Array<Record<string, unknown>>): Promise<ReturnedLine[]> {
  if (!isAppSale(state.sale?.sale_key)) return lines;
  const keys = lines.map(line => state.held.find(piece => piece.id === line.from)?.orderKey ?? null);
  const open = keys.some(Boolean) ? (await db.query(
    `select request_key, qty from pro_shop_desk_lines where request_key = any($1::text[]) and status not in ('picked_up', 'canceled')`, [keys.filter(Boolean)])).rows : [];
  return lines.map((line, index) => {
    const order = open.find(row => row.request_key === keys[index]);
    if (!order) return line;
    const answer = asked[index]?.order;
    if (answer !== 'cancel' && answer !== 'keep') throw new CrmError(400, 'ask_order', 'Choose what happens to the pickup first. Nothing was given back.');
    return { ...line, order: answer, waiting: Math.min(line.qty, Number(order.qty)) };
  });
}

export type Shelf = { locationId: string; actorEmail: string | null; note: string };

/** The money went back and the family still picks it up: the line stays as it is, with a note in its history. */
async function keepOwed(client: Sql, orderKey: string | null | undefined, shelf: Shelf): Promise<void> {
  if (!orderKey) return;
  const order = (await client.query(`select id, status from pro_shop_desk_lines where request_key = $1 for update`, [orderKey])).rows[0];
  if (!order || order.status === 'canceled') return;
  await client.query(
    `insert into pro_shop_desk_events (line_id, from_status, to_status, note, actor_email) values ($1, $2, $2, $3, $4)`,
    [order.id, order.status, KEPT_PICKUP_NOTE, shelf.actorEmail]);
}

/** Take pieces the shop still owed off Orders. Answers how many of `qty` the family never got. */
export async function dropOwed(client: Sql, orderKey: string | null | undefined, qty: number, shelf: Shelf): Promise<number> {
  if (!orderKey) return 0;
  const order = (await client.query(
    `select id, qty, status, exists (select 1 from pro_shop_desk_events e where e.line_id = l.id and e.note = any($2::text[])) as all_returned
       from pro_shop_desk_lines l where request_key = $1 for update`, [orderKey, Object.values(RETURN_NOTES)])).rows[0];
  if (!order || (order.status === 'canceled' && order.all_returned)) return 0;
  if (order.status === 'picked_up') {
    // The family had it, so the return moves the stock. The note keeps Orders from moving it again.
    await client.query(
      `insert into pro_shop_desk_events (line_id, from_status, to_status, note, actor_email) values ($1, 'picked_up', 'picked_up', $2, $3)`,
      [order.id, shelf.note, shelf.actorEmail]);
    return 0;
  }
  const owed = Math.min(qty, Number(order.qty));
  if (owed < Number(order.qty)) {
    // Pieces that already arrived stay on the shelf to sell.
    await client.query(
      `update pro_shop_desk_lines set qty = qty - $2, stock_added_qty = greatest(stock_added_qty - $2, 0), actor_email = $3 where id = $1`,
      [order.id, owed, shelf.actorEmail]);
    return owed;
  }
  await client.query(`update pro_shop_desk_lines set status = 'canceled', actor_email = $2, status_at = now() where id = $1`, [order.id, shelf.actorEmail]);
  await client.query(
    `insert into pro_shop_desk_events (line_id, from_status, to_status, note, actor_email) values ($1, $2, 'canceled', $3, $4)`,
    [order.id, order.status, shelf.note, shelf.actorEmail]);
  return owed;
}

/**
 * The stock side of a return, in the caller's transaction: owed pieces come off Orders, the
 * rest go back on the shelf when staff said so, and an exchange takes the new item.
 */
async function moveReturned(client: Sql, state: SaleState, row: ReturnRow): Promise<ReturnedLine[]> {
  const shelf: Shelf = { locationId: row.location_id, actorEmail: row.actor_email, note: RETURN_NOTES[row.kind] };
  // The line this came from may be used up by now, so it is looked up as it was sold.
  const known = await everHeld(client, state);
  const lines: ReturnedLine[] = [];
  for (const line of row.lines) {
    const orderKey = known.find(piece => piece.id === line.from)?.orderKey;
    if (line.order === 'keep') {
      await keepOwed(client, orderKey, shelf);
      lines.push(line);
      continue;
    }
    const notGiven = await dropOwed(client, orderKey, line.qty, shelf);
    lines.push(notGiven ? { ...line, notGiven } : line);
  }
  const books = await lockStock(client, [...lines, ...(row.new_item ? [row.new_item] : [])].flatMap(piece => (piece.itemId ? [piece.itemId] : [])));
  // A sale staff took off the list never took anything from the shelf.
  if (row.restock && state.sale?.status !== 'dropped') {
    for (const line of lines) {
      const book = line.itemId ? books.get(line.itemId) : undefined;
      // A piece that waited on Orders was never in the family's hands, so it cannot come back to the shelf.
      const back = line.qty - Math.max(line.notGiven || 0, line.waiting || 0);
      // An item nobody counts, such as a gift card, stays uncounted.
      if (!book || back < 1 || sellableQty(book, row.location_id) == null) continue;
      const applied = applyStockMove(book, { reason: 'returned', locationId: row.location_id, qty: back });
      await saveStock(client, line.itemId!, book, applied, { ...shelf, variant: line.variant });
      books.set(line.itemId!, applied);
    }
  }
  const book = row.new_item?.itemId ? books.get(row.new_item.itemId) : undefined;
  const have = book ? sellableQty(book, row.location_id) : null;
  if (row.new_item && book && have != null) {
    const qty = lines[0].qty;
    const take = Math.min(have, qty);
    if (take) await saveStock(client, row.new_item.itemId!, book, applyStockMove(book, { reason: 'sold', locationId: row.location_id, qty: take }), { ...shelf, variant: row.new_item.variant });
    if (qty > take) {
      await insertDeskLine(client, {
        locationId: row.location_id, itemId: row.new_item.itemId, buyerName: await buyerName(client, state), itemName: row.new_item.name.slice(0, 80),
        variant: row.new_item.variant, kind: 'size', note: 'Exchange. None left at this school.', soldOn: chicagoToday(), qty: qty - take,
        requestKey: saleOrderKey(row.return_key, 0),
      }, row.actor_email);
    }
  }
  return lines;
}

async function everHeld(client: Sql, state: SaleState): Promise<Held[]> {
  const sold = await soldPieces(client, state.paid, state.sale);
  const swapped = state.returns.filter(row => row.new_item).map((row): Held => ({
    ...row.new_item!, id: row.return_key, lineNo: row.lines[0].lineNo, qty: row.lines[0].qty, orderKey: saleOrderKey(row.return_key, 0),
  }));
  return [...sold, ...swapped];
}

export async function buyerName(db: Sql, state: Pick<SaleState, 'paid' | 'sale'>): Promise<string> {
  if (state.sale) return state.sale.buyer_name;
  const member = state.paid.memberId
    ? (await db.query(`select btrim(concat_ws(' ', first_name, last_name)) as name from members where id = $1`, [state.paid.memberId])).rows[0]
    : (await db.query(`select ${walkInNameSql('max(note)')} as name from manual_payments where payment_ref = $1 and entry_type = 'payment'`, [state.paid.paymentRef])).rows[0];
  return String(member?.name || 'Guest').slice(0, 80);
}

/** Close one return after its refund was approved. Safe to repeat: the stock moves once. */
async function closeReturn(pool: SqlPool, returnKey: string): Promise<void> {
  await withTx(pool, async client => {
    const row = (await client.query(`select * from pro_shop_returns where return_key = $1 for update`, [returnKey])).rows[0] as ReturnRow | undefined;
    if (!row || row.status === 'done') return;
    const paid = await loadPaidPayment(client, { paymentRef: row.payment_ref });
    if (!paid) throw new Error('returned payment is missing from the ledger');
    const lines = await moveReturned(client, await loadSaleState(client, paid), row);
    await client.query(`update pro_shop_returns set status = 'done', lines = $2::jsonb, closed_at = now() where return_key = $1`, [returnKey, JSON.stringify(lines)]);
  });
}

/**
 * Returns that stopped halfway: the page closed, or a refund had no clear answer and a
 * person has settled it since. Reads what the ledger says. It never refunds.
 */
export async function settleReturns(pool: SqlPool, paymentRef: string | null = null): Promise<number> {
  const open = (await pool.query(
    `select r.return_key, r.amount_cents, r.created_at < now() - interval '5 minutes' as old, c.status, c.staff_reason,
            exists (select 1 from manual_payments p where p.claim_key = 'refund:' || r.return_key and p.entry_type <> 'payment') as saved
       from pro_shop_returns r left join billing_gateway_claims c on c.idempotency_key = 'refund:' || r.return_key
      where r.status = 'open' and ($1::uuid is null or r.payment_ref = $1::uuid) order by r.created_at limit 200`, [paymentRef])).rows;
  let settled = 0;
  for (const row of open) {
    const gaveBack = row.saved || row.status === 'approved' || !Number(row.amount_cents);
    const refused = row.status ? row.status === 'declined' && row.staff_reason !== 'unconfirmed' : row.old;
    if (!gaveBack && !refused) continue;
    try {
      if (gaveBack) await closeReturn(pool, String(row.return_key));
      else await failReturn(pool, String(row.return_key));
      settled += 1;
    } catch (err) {
      console.error(JSON.stringify({ event: 'return_stock_failed', returnKey: row.return_key, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    }
  }
  return settled;
}

/** No money went back and nothing moved. Left alone when a second request with this number did send it. */
function failReturn(pool: SqlPool, returnKey: string) {
  return pool.query(
    `update pro_shop_returns r set status = 'failed', closed_at = now()
      where return_key = $1 and status = 'open'
        and not exists (select 1 from manual_payments p where p.claim_key = 'refund:' || r.return_key)
        and not exists (select 1 from billing_gateway_claims c where c.idempotency_key = 'refund:' || r.return_key
                          and ${CARD_MAY_HAVE_PAID})`, [returnKey]);
}

/** Instructor logins do not work the register. With staff access saved, its Pro Shop switch was already checked. */
export function assertShopStaff(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (!actor.access && platformRoleOf(actor) === 'coach') throw new CrmError(403, 'forbidden', 'An instructor login cannot open sales.');
  return actor;
}

/** SQL: this payment came from the register, or is for shop items. */
export const REGISTER_SALE = `mp.source = 'pos' and (mp.claim_key is not null or mp.kind in ('retail', 'gn_retail'))`;

export async function loadRegisterSale(db: Sql, actor: Actor, paymentRef: string): Promise<PaidPayment> {
  const paid = await loadPaidPayment(db, { paymentRef: assertUuid(paymentRef) });
  const ok = paid && canSeeLocation(actor, paid.locationId)
    && (await db.query(`select 1 from manual_payments mp where mp.payment_ref = $1 and mp.entry_type = 'payment' and ${REGISTER_SALE} limit 1`, [paymentRef])).rowCount;
  if (!paid || !ok) throw new CrmError(404, 'not_found', 'That sale was not found.');
  return paid;
}

type Request = { actor: Actor; paymentRef: string; body: Record<string, unknown>; pool: SqlPool };

async function openPayment(input: Request): Promise<PaidPayment> {
  const paid = await loadRegisterSale(input.pool, input.actor, input.paymentRef);
  if (savedWithoutItems(paid)) throw new CrmError(409, 'items_not_saved', 'This sale was saved without its items. Refund it by amount in Billing.');
  // The pieces have to come off the shelf before they can go back on it.
  const saleKey = await saleKeyOf(input.pool, paid.paymentRef);
  if (saleKey) await finishPaidSale(input.pool, saleKey, input.actor.email || null);
  await settleReturns(input.pool, paid.paymentRef);
  return paid;
}

function readKey(raw: unknown): string {
  const key = String(raw ?? '');
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(key)) throw new CrmError(400, 'idempotency_required', 'This return needs a new request number. Close it and start again.');
  return key;
}

function readReason(raw: unknown): string {
  const reason = String(raw ?? '').trim();
  if (!reason) throw new CrmError(400, 'reason_required', 'Choose a reason.');
  if (reason.length > 300) throw new CrmError(400, 'reason_too_long', 'The reason must be 300 letters or fewer.');
  return reason;
}

async function insertReturn(client: Sql, row: Omit<ReturnRow, 'created_at' | 'status'>): Promise<ReturnRow> {
  return (await client.query(
    `insert into pro_shop_returns (return_key, payment_ref, location_id, kind, lines, new_item, restock, amount_cents, reason, actor_email)
     values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10) returning *`,
    [row.return_key, row.payment_ref, row.location_id, row.kind, JSON.stringify(row.lines), row.new_item ? JSON.stringify(row.new_item) : null,
      row.restock, row.amount_cents, row.reason, row.actor_email])).rows[0] as ReturnRow;
}

/** The row for this request number, or null for a new one. Two requests with one number take turns. */
async function sameRequest(client: Sql, paid: PaidPayment, key: string, kind: ReturnRow['kind']): Promise<ReturnRow | null> {
  await lockPayment(client, paid.paymentRef);
  const row = (await client.query(`select * from pro_shop_returns where return_key = $1`, [key])).rows[0] as ReturnRow | undefined;
  if (row && (row.payment_ref !== paid.paymentRef || row.kind !== kind)) throw new CrmError(409, 'request_reused', 'That request was already used. Close it and start again.');
  return row || null;
}

export type ItemRefundAnswer = { refund: RefundAnswer | null; amountCents: number; stockDone: boolean };

export async function refundItems(input: Request & { env: RefundEnv & ReportEnv; followUp?: FollowUpDeps }): Promise<ItemRefundAnswer> {
  const { actor, body, pool } = input;
  assertCanRefund(actor);
  if (body.confirm !== true) throw new CrmError(400, 'confirm_required', 'Confirm the refund first.');
  const key = readKey(body.returnKey);
  const reason = readReason(body.reason);
  const paid = await openPayment(input);
  const row = await withTx(pool, async client => {
    const saved = await sameRequest(client, paid, key, 'refund');
    if (saved) return saved;
    const state = await loadSaleState(client, paid);
    const asked = Array.isArray(body.lines) ? body.lines as Array<Record<string, unknown>> : [];
    if (!asked.length) throw new CrmError(400, 'no_items', 'Choose what came back.');
    if (new Set(asked.map(line => line?.from)).size !== asked.length) throw new CrmError(400, 'bad_lines', 'Choose each item once.');
    const lines = await askPickups(client, state, asked.map(line => pick(state.held, line?.from, line?.qty)), asked);
    const amountCents = itemsCents(state, lines);
    if (Number(body.expectedCents) !== amountCents) {
      throw new CrmError(409, 'amount_changed', `The amount to give back is now $${(amountCents / 100).toFixed(2)}. Nothing was given back. Open the sale again.`);
    }
    if (amountCents && isCashMethod(paid.method)) assertCanTakeCash(actor, 'Only an owner can give back cash or a check. Nothing was given back.');
    return insertReturn(client, {
      return_key: key, payment_ref: paid.paymentRef, location_id: paid.locationId, kind: 'refund', lines, new_item: null,
      // Nothing comes back to the shelf when every piece still waited on Orders.
      restock: body.restock === true && lines.some(line => line.qty > (line.waiting || 0)), amount_cents: amountCents, reason, actor_email: actor.email || null,
    });
  });
  if (row.status === 'failed') throw new CrmError(409, 'refund_refused', 'That refund did not go through. Close it and start again.');
  let refund: RefundAnswer | null = null;
  if (row.amount_cents) {
    try {
      refund = (await handlePaymentRefund({
        paymentRef: paid.paymentRef, actor, pool, env: input.env, followUp: input.followUp, lineNos: row.lines.map(line => line.lineNo),
        body: { amountCents: row.amount_cents, reason: row.reason, idempotencyKey: key, confirm: true },
      })).body;
    } catch (err) {
      // A clear no. The items can be returned again. Anything else stays open until it is settled.
      if (err instanceof CrmError && err.status < 500) await failReturn(pool, key);
      throw err;
    }
  }
  // The money has moved. A stock problem from here on is told apart, never as a failed refund.
  let stockDone = true;
  try {
    await closeReturn(pool, key);
  } catch (err) {
    stockDone = false;
    console.error(JSON.stringify({ event: 'return_stock_failed', returnKey: key, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
  }
  return { refund, amountCents: row.amount_cents, stockDone };
}

/** A size or color by the same name the register shows. */
function variantLabel(variant: unknown): string {
  if (typeof variant === 'string') return variant.trim();
  const row = (variant || {}) as Record<string, unknown>;
  return String(row.label || [row.size, row.colorName, row.rank].filter(Boolean).join(' / ')).trim();
}

export async function exchangeItem(input: Request): Promise<{ exchanged: true; toOrder: number }> {
  const { actor, body, pool } = input;
  const key = readKey(body.returnKey);
  const toItemId = assertUuid(String(body.toItemId || ''));
  const paid = await openPayment(input);
  await withTx(pool, async client => {
    const saved = await sameRequest(client, paid, key, 'exchange');
    if (saved) return;
    const state = await loadSaleState(client, paid);
    const line = pick(state.held, body.from, body.qty);
    if (!state.leftCents) throw new CrmError(409, 'already_refunded', 'The money for this sale was already given back, so there is nothing to swap.');
    // A register swap is for a piece the buyer holds. A piece of an app order that still waits on Orders would be
    // canceled there, and the new one taken off the count with no pickup: paid for, and on no list.
    if (isAppSale(state.sale?.sale_key)) {
      const orderKey = state.held.find(piece => piece.id === line.from)?.orderKey;
      const waits = orderKey && (await client.query(`select 1 from pro_shop_desk_lines where request_key = $1 and status not in ('picked_up', 'canceled')`, [orderKey])).rowCount;
      if (waits) throw new CrmError(409, 'not_picked_up', 'This has not been picked up yet. Hand it over first, or refund it and cancel the pickup. Nothing was changed.');
    }
    const items = (await client.query(
      `select id::text as id, name, price_cents, active, variants from pro_shop_items where id::text = any($1::text[])`, [[toItemId, line.itemId].filter(Boolean)])).rows;
    const item = items.find(row => row.id === toItemId.toLowerCase());
    if (!item || item.active === false) throw new CrmError(409, 'item_not_found', 'That item is no longer in the shop. Refresh the page and choose another.');
    const variant = words(String(body.toVariant ?? ''));
    const labels = ((item.variants || []) as unknown[]).map(variantLabel).filter(Boolean);
    if (labels.length ? !labels.some(label => words(label) === variant) : variant) throw new CrmError(400, 'bad_variant', 'Choose the new size again.');
    if (item.id === line.itemId && variant === line.variant) throw new CrmError(400, 'same_item', 'That is the item they already have. Choose another size or item.');
    const sold = paid.lines.find(row => row.lineNo === line.lineNo)!;
    const oldPrice = items.find(row => row.id === line.itemId)?.price_cents ?? Math.round(sold.amountCents / sold.qty);
    if (Number(item.price_cents) !== Number(oldPrice)) {
      throw new CrmError(409, 'price_differs', 'The new item has a different price. Refund the old one, then ring up the new one. Nothing was changed.');
    }
    const row = await insertReturn(client, {
      return_key: key, payment_ref: paid.paymentRef, location_id: paid.locationId, kind: 'exchange', lines: [line],
      new_item: { itemId: item.id, name: String(item.name), variant }, restock: body.restock === true, amount_cents: 0,
      reason: 'Exchange', actor_email: actor.email || null,
    });
    const lines = await moveReturned(client, state, row);
    await client.query(`update pro_shop_returns set status = 'done', lines = $2::jsonb, closed_at = now() where return_key = $1`, [key, JSON.stringify(lines)]);
  });
  const owed = (await pool.query(`select qty from pro_shop_desk_lines where request_key = $1`, [saleOrderKey(key, 0)])).rows[0];
  return { exchanged: true, toOrder: Number(owed?.qty) || 0 };
}
