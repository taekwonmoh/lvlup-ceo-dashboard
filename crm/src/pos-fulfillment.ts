/**
 * POS fulfillment lines. A line is one item still to order, receive, or hand over.
 * Received puts the pieces on the school's shelf and Picked up takes them off again.
 * Picked up and canceled close the line. Does not charge. Buyer is a name only.
 */
import { CrmError } from './errors.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { findCardPayload, holdsCardNumber } from './card-guard.ts';
import { canSeeLocation, type Actor } from './auth.ts';
import { chicagoToday } from './dates.ts';
import { assertUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { applyStockMove, sellableQty } from './pos-stock.ts';
import { customMoney, loadCustoms, type Detail } from './shop-custom.ts';
import { lockStock, missingSchema, saveStock } from './shop-stock.ts';

export const DESK_STATUSES = [
  'needs_ordering',
  'ordered',
  'received',
  'ready_for_pickup',
  'picked_up',
  'canceled',
] as const;

export type DeskStatus = (typeof DESK_STATUSES)[number];

export const DESK_KINDS = ['sold_short', 'special', 'size', 'event', 'uniform'] as const;
export type DeskKind = (typeof DESK_KINDS)[number];

const CLOSED: DeskStatus[] = ['picked_up', 'canceled'];

export function deskStatusOk(value: string): value is DeskStatus {
  return (DESK_STATUSES as readonly string[]).includes(value);
}

export function deskKindOk(value: string): value is DeskKind {
  return (DESK_KINDS as readonly string[]).includes(value);
}

export function deskStatusLabel(status: string): string {
  if (status === 'needs_ordering') return 'Needs ordering';
  if (status === 'ordered') return 'Ordered';
  if (status === 'received') return 'Received';
  if (status === 'ready_for_pickup') return 'Ready for pickup';
  if (status === 'picked_up') return 'Picked up';
  if (status === 'canceled') return 'Canceled';
  return status;
}

export function isDeskOpen(status: string): boolean {
  return !CLOSED.includes(status as DeskStatus);
}

export type DeskLine = {
  id: string;
  locationId: string;
  itemId: string | null;
  buyerName: string;
  itemName: string;
  variant: string;
  kind: DeskKind;
  status: DeskStatus;
  note: string;
  soldOn: string;
  qty: number;
  actor: string;
  statusAt: string;
  /** The register put this line here because the shelf ran out during a sale. */
  fromSale: boolean;
  stockAddedQty: number;
  stockRemovedQty: number;
  /** Every choice of a custom uniform or belt, in words. */
  details?: Detail[];
  /** Money that went back for it. `all`: nothing is left, so it must not be ordered. */
  moneyBack?: { cents: number; all: boolean };
};

export type StockStep = {
  /** Pieces to put on the shelf, or take off when negative. */
  delta: number;
  stockAddedQty: number;
  stockRemovedQty: number;
};

/**
 * What a status change does to the shelf. Received adds the pieces once. Picked up takes
 * the same pieces off once, and only if this line put them there. Going back to an
 * earlier step reverses it. A canceled line leaves its pieces on the shelf to sell.
 * `onShelf` is what the school has now: a hand-over is never blocked by a short count.
 */
export function deskStockStep(
  line: Pick<DeskLine, 'itemId' | 'qty' | 'status' | 'stockAddedQty' | 'stockRemovedQty'>,
  to: DeskStatus,
  onShelf: number,
): StockStep {
  let { stockAddedQty, stockRemovedQty } = line;
  let delta = 0;
  if (!line.itemId) return { delta, stockAddedQty, stockRemovedQty };
  if (line.status === 'picked_up') {
    delta += stockRemovedQty;
    stockRemovedQty = 0;
  }
  if (to === 'received' && stockAddedQty === 0) {
    delta += line.qty;
    stockAddedQty = line.qty;
  } else if (to === 'picked_up') {
    stockRemovedQty = Math.min(stockAddedQty, Math.max(0, onShelf + delta));
    delta -= stockRemovedQty;
  } else if (to === 'needs_ordering' || to === 'ordered') {
    delta -= Math.min(stockAddedQty, Math.max(0, onShelf + delta));
    stockAddedQty = 0;
  }
  return { delta, stockAddedQty, stockRemovedQty };
}

export function deskCounts(lines: DeskLine[]): Record<string, number> {
  const counts: Record<string, number> = { open: 0 };
  for (const status of DESK_STATUSES) counts[status] = 0;
  for (const line of lines) {
    counts[line.status] = (counts[line.status] || 0) + 1;
    if (isDeskOpen(line.status)) counts.open += 1;
  }
  return counts;
}

const LINK = /(tel|sms):/i;

function cleanText(raw: unknown, field: string, max: number, required: boolean): string {
  const text = String(raw ?? '').trim();
  if (!text && !required) return '';
  if (!text || text.length > max || LINK.test(text)) {
    throw new CrmError(400, 'bad_' + field, 'Check that field. It is missing, too long, or has a bad link.');
  }
  return text;
}

function rejectUnsafe(body: Record<string, unknown>) {
  if (findCardPayload(body) || [body.buyerName, body.itemName, body.note].some(holdsCardNumber)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
  const banned = findPhoneKey(body);
  if (banned) throw new CrmError(400, 'contact_not_allowed', 'This form does not take a phone number.');
}

function findPhoneKey(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const child of value) {
      const hit = findPhoneKey(child);
      if (hit) return hit;
    }
    return null;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (/phone|sms|^tel$/i.test(key)) return key;
    const hit = findPhoneKey(child);
    if (hit) return hit;
  }
  return null;
}

function assertStaff(actor: Actor | null) {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (actor.role !== 'admin' && actor.role !== 'staff') throw new CrmError(403, 'forbidden', 'Staff only.');
  return actor;
}

function missingTable(err: unknown): boolean {
  return missingSchema(err, 'pro_shop_desk_');
}

function notSetUp(): CrmError {
  return new CrmError(503, 'migration_required', 'Shop orders are not set up yet. Nothing was saved.');
}

type DbLine = {
  id: string;
  location_id: string;
  item_id: string | null;
  buyer_name: string;
  item_name: string;
  variant: string | null;
  kind: string;
  status: string;
  note: string | null;
  sold_on: string;
  qty: number;
  actor_email: string | null;
  status_at: string;
  request_key?: string | null;
  stock_added_qty?: number;
  stock_removed_qty?: number;
};

const SALE_KEY_PREFIX = 'sale:';

function present(row: DbLine): DeskLine {
  return {
    id: row.id,
    locationId: row.location_id,
    itemId: row.item_id,
    buyerName: row.buyer_name,
    itemName: row.item_name,
    variant: row.variant || '',
    kind: row.kind as DeskKind,
    status: row.status as DeskStatus,
    note: row.note || '',
    soldOn: row.sold_on,
    qty: Number(row.qty),
    actor: row.actor_email || '',
    statusAt: row.status_at,
    fromSale: String(row.request_key || '').startsWith(SALE_KEY_PREFIX),
    stockAddedQty: Number(row.stock_added_qty) || 0,
    stockRemovedQty: Number(row.stock_removed_qty) || 0,
  };
}

// sold_on goes out as text. A driver Date turned into a string is not a calendar day.
const LINE_COLS = `id, location_id, item_id, buyer_name, item_name, variant, kind, status, note,
  to_char(sold_on, 'YYYY-MM-DD') as sold_on, qty, actor_email, status_at, request_key, stock_added_qty, stock_removed_qty`;

const LIST_LIMIT = 500;

/** Every open line at these schools, and lines closed in the last 30 days. */
async function readLines(pool: Sql, schools: string[]): Promise<{ lines: DeskLine[]; more: boolean }> {
  const rows = (await pool.query(
    `select ${LINE_COLS} from pro_shop_desk_lines l
      where l.location_id = any($1::text[])
        and (l.status not in ('picked_up', 'canceled') or l.status_at > now() - interval '30 days')
      order by (l.status in ('picked_up', 'canceled')), l.sold_on desc, l.created_at desc
      limit ${LIST_LIMIT + 1}`,
    [schools],
  )).rows as DbLine[];
  const lines = rows.slice(0, LIST_LIMIT).map(present);
  const customs = await loadCustoms(pool, lines.filter(line => line.kind === 'uniform' && !line.itemId).map(line => line.id), 'desk_line_id');
  const money = await customMoney(pool, [...customs.values()].map(order => order.id));
  return {
    lines: lines.map(line => {
      const order = customs.get(line.id);
      if (!order) return line;
      const back = money.get(order.id);
      return { ...line, details: order.details, ...(back?.backCents ? { moneyBack: { cents: back.backCents, all: back.all } } : {}) };
    }),
    more: rows.length > LIST_LIMIT,
  };
}

/** The schools this staff member works with. */
export function actorSchools(actor: Actor): string[] {
  return LOCATION_IDS.filter(id => canSeeLocation(actor, id));
}

export type NewDeskLine = {
  locationId: string;
  itemId: string | null;
  buyerName: string;
  itemName: string;
  variant: string;
  kind: DeskKind;
  note: string;
  soldOn: string;
  qty: number;
  /** The same key saves one line, however many times it is sent. */
  requestKey: string | null;
};

export async function insertDeskLine(db: Sql, line: NewDeskLine, actorEmail: string | null): Promise<DeskLine> {
  const inserted = (await db.query(
    `insert into pro_shop_desk_lines
       (location_id, item_id, buyer_name, item_name, variant, kind, status, note, sold_on, qty, actor_email, request_key)
     values ($1,$2,$3,$4,$5,$6,'needs_ordering',$7,$8,$9,$10,$11)
     on conflict (request_key) where request_key is not null do nothing
     returning ${LINE_COLS}`,
    [line.locationId, line.itemId, line.buyerName, line.itemName, line.variant || null, line.kind, line.note || null, line.soldOn, line.qty, actorEmail, line.requestKey],
  )).rows[0] as DbLine | undefined;
  if (inserted) return present(inserted);
  const saved = (await db.query(
    `select ${LINE_COLS} from pro_shop_desk_lines where request_key = $1`,
    [line.requestKey],
  )).rows[0] as DbLine;
  return present(saved);
}

/** The history note on an order whose sale was refunded or swapped. That step cannot be undone. */
export const RETURN_NOTES = { refund: 'Refunded on a sale', exchange: 'Exchanged on a sale' };

/**
 * A refund by amount that left nothing on a custom uniform or belt takes it off Orders, as a refund
 * by item does. It is made for one person, so nobody may buy it after that. An order staff canceled
 * or handed over first gets the note alone, so it cannot be put back either. Runs with the refund
 * being saved, and never stops it: Orders also reads the money and says so.
 */
export async function cancelRefundedCustoms(client: Sql, back: { paymentRef: string; claimKey: string; actorEmail: string }): Promise<void> {
  await client.query('savepoint refunded_customs');
  try {
    // A refund by item takes off its own pieces right after this.
    const byItem = (await client.query(`select 1 from pro_shop_returns where 'refund:' || return_key = $1 and status = 'open'`, [back.claimKey])).rowCount;
    const refs = byItem ? [] : (await client.query(
      `select distinct ref_id from manual_payments where payment_ref = $1 and entry_type = 'payment' and kind = 'retail' and ref_id is not null`, [back.paymentRef])).rows.map(row => String(row.ref_id));
    const customs = [...(await loadCustoms(client, refs)).keys()];
    const money = await customMoney(client, customs);
    const done = customs.filter(id => money.get(id)?.all);
    if (done.length) {
      await client.query(
        `with mine as (
           select l.id, l.status from pro_shop_desk_lines l join shop_custom_orders c on c.desk_line_id = l.id
            where c.id = any($1::uuid[]) for update of l
         ), moved as (
           update pro_shop_desk_lines l set status = 'canceled', actor_email = $2, status_at = now() from mine where l.id = mine.id and mine.status not in ('picked_up', 'canceled')
         )
         insert into pro_shop_desk_events (line_id, from_status, to_status, note, actor_email)
         select id, status, case when status = 'picked_up' then 'picked_up' else 'canceled' end, $3, $2 from mine
          where not exists (select 1 from pro_shop_desk_events e where e.line_id = mine.id and e.to_status = mine.status and e.note = $3)`,
        [done, back.actorEmail || null, RETURN_NOTES.refund]);
    }
    await client.query('release savepoint refunded_customs');
  } catch (err) {
    await client.query('rollback to savepoint refunded_customs');
    console.error(JSON.stringify({ event: 'refunded_custom_not_canceled', paymentRef: back.paymentRef, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
  }
}

type ShortCount = { itemName: string; qty: number };

/** Move the chosen lines, their stock, and their history together, or not at all. */
async function changeStatus(
  client: Sql,
  actor: Actor,
  ids: string[],
  change: { to: DeskStatus; undo: false } | { to: null; undo: true },
  note: string,
): Promise<{ lines: DeskLine[]; moved: number; short: ShortCount[] }> {
  const rows = (await client.query(
    `select ${LINE_COLS} from pro_shop_desk_lines where id = any($1::uuid[]) order by id for update`,
    [ids],
  )).rows as DbLine[];
  const lines = rows.map(present);
  if (lines.length !== ids.length || lines.some(line => !canSeeLocation(actor, line.locationId))) {
    throw new CrmError(404, 'not_found', 'That order was not found. Refresh the page.');
  }
  const books = await lockStock(client, lines.flatMap(line => (line.itemId ? [line.itemId] : [])));
  const at = new Date().toISOString();
  const short: ShortCount[] = [];
  const out: DeskLine[] = [];
  let moved = 0;
  for (const line of lines) {
    let to = change.to;
    if (change.undo) {
      const last = (await client.query(
        `select from_status from pro_shop_desk_events
          where line_id = $1 and to_status = $2 and not is_undo
            and array_position($3::text[], from_status) < array_position($3::text[], to_status)
          order by created_at desc limit 1`,
        [line.id, line.status, DESK_STATUSES],
      )).rows[0];
      // The return already moved these pieces. Going back a step would move them again.
      const returned = !isDeskOpen(line.status) && (await client.query(
        `select note from pro_shop_desk_events where line_id = $1 and to_status = $2 and note = any($3::text[]) limit 1`,
        [line.id, line.status, Object.values(RETURN_NOTES)],
      )).rows[0];
      if (returned) {
        throw new CrmError(409, 'already_returned', `This was ${returned.note === RETURN_NOTES.refund ? 'refunded' : 'exchanged'}, so it cannot be reopened.`);
      }
      if (!last) throw new CrmError(409, 'nothing_to_undo', 'There is no earlier step to go back to.');
      to = String(last.from_status) as DeskStatus;
    }
    if (!to || line.status === to || (!change.undo && !isDeskOpen(line.status))) {
      out.push(line);
      continue;
    }
    const book = line.itemId ? books.get(line.itemId) : undefined;
    // An item nobody counts (gift cards, print on demand) stays uncounted.
    const onShelf = book ? sellableQty(book, line.locationId) : null;
    const step = deskStockStep(onShelf == null ? { ...line, itemId: null } : line, to, onShelf ?? 0);
    if (line.itemId && book && step.delta) {
      const reason = to === 'picked_up' ? 'sold' : to === 'received' && !line.stockAddedQty ? 'received' : 'adjust';
      const applied = applyStockMove(book, { reason, locationId: line.locationId, qty: Math.abs(step.delta), delta: step.delta });
      await saveStock(client, line.itemId, book, applied, { actorEmail: actor.email, note: deskStatusLabel(to) + ', shop order', variant: line.variant });
      books.set(line.itemId, applied);
    }
    const off = to === 'picked_up' ? line.stockAddedQty - step.stockRemovedQty
      : to === 'needs_ordering' || to === 'ordered' ? line.stockAddedQty + Math.min(0, step.delta) : 0;
    if (off > 0) short.push({ itemName: line.itemName, qty: off });
    await client.query(
      `update pro_shop_desk_lines set status = $2, actor_email = $3, status_at = $4, stock_added_qty = $5, stock_removed_qty = $6 where id = $1`,
      [line.id, to, actor.email || null, at, step.stockAddedQty, step.stockRemovedQty],
    );
    await client.query(
      `insert into pro_shop_desk_events (line_id, from_status, to_status, note, actor_email, created_at, is_undo)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [line.id, line.status, to, note || null, actor.email || null, at, change.undo],
    );
    moved += 1;
    out.push({ ...line, status: to, actor: actor.email || '', statusAt: at, stockAddedQty: step.stockAddedQty, stockRemovedQty: step.stockRemovedQty });
  }
  return { lines: out, moved, short };
}

export function isDeskPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'pro-shop' || parts[2] !== 'desk') return false;
  if (parts.length === 3) return method === 'GET' || method === 'POST';
  if (parts.length === 4 && parts[3] === 'status') return method === 'POST';
  return false;
}

export async function handleDesk(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
}): Promise<{ status: number; body: unknown }> {
  const actor = assertStaff(input.actor);
  rejectUnsafe(input.body || {});
  const { method, parts, pool, body, search } = input;

  if (method === 'GET' && parts.length === 3) {
    const school = search.get('locationId') || '';
    let schools = actorSchools(actor);
    if (school && school !== 'all') {
      if (!isLocationId(school)) throw new CrmError(400, 'bad_location', 'Unknown school.');
      if (!schools.includes(school)) throw new CrmError(403, 'forbidden', 'That school is outside your access.');
      schools = [school];
    }
    try {
      const { lines, more } = await readLines(pool, schools);
      const status = search.get('status') || '';
      const shown = status === 'open' ? lines.filter(line => isDeskOpen(line.status))
        : deskStatusOk(status) ? lines.filter(line => line.status === status) : lines;
      return { status: 200, body: { lines: shown, counts: deskCounts(lines), more, charges: false, migrationRequired: false } };
    } catch (err) {
      if (missingTable(err)) {
        return { status: 200, body: { lines: [], counts: deskCounts([]), more: false, charges: false, migrationRequired: true } };
      }
      throw err;
    }
  }

  if (method === 'POST' && parts.length === 3) {
    const locationId = String(body.locationId || '');
    if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
    if (!canSeeLocation(actor, locationId)) throw new CrmError(403, 'forbidden', 'That school is outside your access.');
    const kind = String(body.kind || 'special');
    if (!deskKindOk(kind)) throw new CrmError(400, 'bad_kind', 'Unknown line kind.');
    const buyerName = cleanText(body.buyerName, 'name', 80, true);
    const itemName = cleanText(body.itemName, 'item', 80, true);
    const variant = cleanText(body.variant, 'variant', 80, false);
    const note = cleanText(body.note, 'note', 200, false);
    const qty = Number(body.qty == null ? 1 : body.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw new CrmError(400, 'bad_qty', 'Quantity must be 1 to 99.');
    const soldOn = body.soldOn ? String(body.soldOn).slice(0, 10) : chicagoToday();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(soldOn)) throw new CrmError(400, 'bad_date', 'Sale date must be YYYY-MM-DD.');
    const itemId = body.itemId ? String(body.itemId) : null;
    if (itemId) assertUuid(itemId);
    const requestKey = body.requestKey ? String(body.requestKey) : null;
    if (requestKey && (!/^[A-Za-z0-9:_-]{8,80}$/.test(requestKey) || requestKey.startsWith(SALE_KEY_PREFIX))) {
      throw new CrmError(400, 'bad_key', 'Refresh the page and try again. Nothing was saved.');
    }
    try {
      if (itemId && !(await pool.query(`select 1 from pro_shop_items where id = $1`, [itemId])).rows.length) {
        throw new CrmError(400, 'unknown_item', 'That item is not in the catalog.');
      }
      const line = await insertDeskLine(pool, { locationId, itemId, buyerName, itemName, variant, kind, note, soldOn, qty, requestKey }, actor.email || null);
      if (!canSeeLocation(actor, line.locationId)) throw new CrmError(409, 'bad_key', 'Refresh the page and try again. Nothing was saved.');
      return { status: 201, body: { line, charges: false } };
    } catch (err) {
      if (missingTable(err)) throw notSetUp();
      throw err;
    }
  }

  if (method === 'POST' && parts[3] === 'status') {
    const undo = body.undo === true;
    const status = String(body.status || '');
    if (!undo && !deskStatusOk(status)) throw new CrmError(400, 'bad_status', 'Unknown order status.');
    const ids = [...new Set(Array.isArray(body.ids) ? body.ids.map(id => String(id).toLowerCase()) : [])];
    if (!ids.length || ids.length > 100) throw new CrmError(400, 'bad_ids', 'Choose one or more lines.');
    ids.forEach(id => assertUuid(id));
    const note = cleanText(body.note, 'note', 200, false);
    try {
      const changed = await withTx(pool, client => changeStatus(
        client, actor, ids, undo ? { to: null, undo: true } : { to: status as DeskStatus, undo: false }, note,
      ));
      return { status: 200, body: { ...changed, charges: false } };
    } catch (err) {
      if (missingTable(err)) throw notSetUp();
      throw err;
    }
  }

  return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
}
