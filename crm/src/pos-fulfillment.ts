/**
 * POS fulfillment lines. A line is one item still to order, receive, or hand over.
 * Received puts the pieces on the school's shelf and Picked up takes them off again.
 * Picked up and canceled close the line. Does not charge. Buyer is a name only.
 *
 * A line of an order a family paid in the members app is marked `fromApp`. It starts in Received
 * when the school has the piece, with the piece held for the family, and it cannot be canceled
 * until somebody says what happens to the money.
 */
import { isAppSale } from './app-sale.ts';
import { CrmError } from './errors.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { findCardPayload, holdsCardNumber } from './card-guard.ts';
import { canSeeLocation, type Actor } from './auth.ts';
import { chicagoToday } from './dates.ts';
import { CARD_MAY_HAVE_PAID } from './earlier-charge.ts';
import { featureOn } from './feature-flags.ts';
import { loadMoneyTaken } from './money-back.ts';
import { assertUuid, FRESH, isUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { applyStockMove, sellableQty } from './pos-stock.ts';
import { canRefund } from './refund-access.ts';
import { customMoney, loadCustoms, type Detail } from './shop-custom.ts';
import { tellReady, type ReadyMail } from './shop-ready-email.ts';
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
  /** A family ordered and paid this in the members app. Only set when true. */
  fromApp?: boolean;
  /**
   * The app order this line belongs to. `leftCents` is the money still on its payment: above 0, a
   * cancel has to say what happens to it. `lineNo` is this item's line of that payment, from 1.
   * `canRefund` is this login, so the page can ask the right way.
   *
   * Only once money went back on the payment: `lineLeftCents` is what the school still has for this
   * piece after refunds by item (0: a cancel needs no answer), and `backCents` is money that went back
   * by amount, for no named piece, and is not used for a canceled piece yet. A cancel may name that money
   * when it covers the piece. `unpaid`: nobody knows yet if the card was charged. Only set when true.
   */
  appOrder?: { number: number; leftCents: number; paymentRef: string | null; lineNo: number; canRefund: boolean; lineLeftCents?: number; backCents?: number; unpaid?: boolean };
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

/** Paid in the app and on the shelf: staff still have to set it aside for the family. Never one whose card nobody has an answer for. */
export const needsFulfilling = (line: Pick<DeskLine, 'fromApp' | 'status' | 'appOrder'>): boolean =>
  line.fromApp === true && line.status === 'received' && line.appOrder?.unpaid !== true;

/** `needs_fulfilling` is only in the answer when there is such a line, so a school with no app orders reads what it always did. */
export function deskCounts(lines: DeskLine[]): Record<string, number> {
  const counts: Record<string, number> = { open: 0 };
  for (const status of DESK_STATUSES) counts[status] = 0;
  let toSetAside = 0;
  for (const line of lines) {
    counts[line.status] = (counts[line.status] || 0) + 1;
    if (isDeskOpen(line.status)) counts.open += 1;
    if (needsFulfilling(line)) toSetAside += 1;
  }
  if (toSetAside) counts.needs_fulfilling = toSetAside;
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
const APP_LINE = /^sale:(app:[a-z0-9-]{16,64}):(\d+)$/;

/** The app order and the place in it that an Orders line stands for. Null for every other line. */
export function appLineOf(requestKey: string | null | undefined): { saleKey: string; lineNo: number } | null {
  const hit = APP_LINE.exec(String(requestKey || ''));
  return hit ? { saleKey: hit[1], lineNo: Number(hit[2]) } : null;
}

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
    ...(appLineOf(row.request_key) ? { fromApp: true } : {}),
  };
}

export type AppOrderMoney = {
  /** The order number the family and the desk read. */
  number: number;
  paymentRef: string | null;
  /** The card went through, or staff wrote down that it did. */
  paid: boolean;
  /** What is still on the payment. A charge nobody has an answer for counts in full. */
  leftCents: number;
  /** Money that went back on it, or may have. */
  backCents: number;
  /**
   * What the school still has for each piece, by its place in the order from 0, after refunds by item.
   * A piece the ledger does not name has all that is left on the payment.
   */
  lineLeft: (lineNo: number) => number;
  /** Money that went back by amount, for no named piece, less what canceled pieces already used of it. */
  looseCents: number;
};

/**
 * The money on app orders, by sale key. A sale that is not an app order is left out, and so is every
 * sale while migration 272 is missing. Asks the table list first, so it is safe inside a transaction.
 */
export async function appOrderMoney(db: Sql, saleKeys: string[]): Promise<Map<string, AppOrderMoney>> {
  const out = new Map<string, AppOrderMoney>();
  const keys = [...new Set(saleKeys)].filter(isAppSale);
  if (!keys.length) return out;
  if ((await db.query(`select to_regclass('public.shop_app_orders') is not null as ready`)).rows[0]?.ready !== true) return out;
  const rows = (await db.query(
    `select o.sale_key, o.order_no, c.status as claim_status, c.amount_cents as claim_cents, (c.idempotency_key is not null and ${CARD_MAY_HAVE_PAID}) as may_have_paid,
            p.payment_ref, p.cents
       from shop_app_orders o
       left join billing_gateway_claims c on c.idempotency_key = o.sale_key
       left join lateral (
         select m.payment_ref::text as payment_ref, sum(m.total_cents)::int as cents from manual_payments m
          where m.claim_key = o.sale_key and m.entry_type = 'payment' group by m.payment_ref order by m.payment_ref limit 1) p on true
      where o.sale_key = any($1::text[]) ${FRESH}`,
    [keys],
  )).rows;
  const back = await loadMoneyTaken(db, rows.flatMap(row => (row.payment_ref ? [String(row.payment_ref)] : [])));
  const refunded = rows.flatMap(row => (row.payment_ref && (back.get(String(row.payment_ref))?.cents ?? 0) > 0 ? [String(row.payment_ref)] : []));
  const pieces = await pieceMoney(db, refunded);
  for (const row of rows) {
    const paymentRef = row.payment_ref == null ? null : String(row.payment_ref);
    const backCents = paymentRef ? back.get(paymentRef)?.cents ?? 0 : 0;
    // Not in the ledger yet: what was sent to the card is on it for as long as nobody knows better.
    const leftCents = paymentRef ? Math.max(0, Number(row.cents) - backCents) : row.may_have_paid === true ? Number(row.claim_cents) || 0 : 0;
    const own = paymentRef ? pieces.get(paymentRef) : undefined;
    // Nothing left on the payment: nothing left on any piece. Otherwise the piece's own money, whatever went back for others.
    const lineLeft = (lineNo: number) => (leftCents <= 0 ? 0 : own?.left.get(lineNo + 1) ?? leftCents);
    out.set(String(row.sale_key), {
      number: Number(row.order_no), paymentRef, paid: paymentRef != null || row.claim_status === 'approved', leftCents, backCents, lineLeft,
      looseCents: own ? Math.max(0, own.loose - own.used) : 0,
    });
  }
  return out;
}

/**
 * For payments that had money go back: what is left on each paid line after refunds by item (the
 * ledger counts lines from 1), the money that went back by amount, and how much of that canceled
 * pieces already named. A refund by item is one made with Refund items (pro_shop_returns). Only
 * refunds the ledger has count: one with no answer yet is nobody's money to name.
 */
async function pieceMoney(db: Sql, paymentRefs: string[]): Promise<Map<string, { left: Map<number, number>; loose: number; used: number }>> {
  const out = new Map<string, { left: Map<number, number>; loose: number; used: number }>();
  if (!paymentRefs.length) return out;
  const rows = (await db.query(
    `select p.payment_ref::text as payment_ref, p.claim_key, p.line_no, p.entry_type = 'payment' as paid, (p.amount_cents + p.tax_cents + p.fee_cents)::int as cents,
            exists (select 1 from pro_shop_returns r where 'refund:' || r.return_key = p.claim_key) as by_item
       from (select coalesce(m.refund_of, m.payment_ref) as payment_ref, m.claim_key, m.line_no, m.entry_type, m.amount_cents, m.tax_cents, m.fee_cents
               from manual_payments m
              where (m.payment_ref = any($1::uuid[]) and m.entry_type = 'payment') or (m.refund_of = any($1::uuid[]) and m.entry_type <> 'payment' and m.status = 'paid')) p`,
    [paymentRefs],
  )).rows;
  const saleKeys = new Map<string, string>();
  for (const row of rows) {
    const ref = String(row.payment_ref);
    if (!out.has(ref)) out.set(ref, { left: new Map(), loose: 0, used: 0 });
    const at = out.get(ref)!;
    const lineNo = Number(row.line_no);
    if (row.paid === true) {
      at.left.set(lineNo, (at.left.get(lineNo) ?? 0) + Number(row.cents));
      saleKeys.set(String(row.claim_key), ref);
    } else if (row.by_item === true) at.left.set(lineNo, (at.left.get(lineNo) ?? 0) + Number(row.cents));
    else at.loose -= Number(row.cents);
  }
  for (const at of out.values()) for (const [lineNo, cents] of at.left) at.left.set(lineNo, Math.max(0, cents));
  const named = saleKeys.size ? (await db.query(
    `select sale_key, sum(cancel_used_cents)::int as cents from shop_app_order_lines where sale_key = any($1::text[]) group by sale_key`, [[...saleKeys.keys()]])).rows : [];
  for (const row of named) {
    const at = out.get(saleKeys.get(String(row.sale_key)) || '');
    if (at) at.used = Number(row.cents) || 0;
  }
  return out;
}

/**
 * The one rule for what a family can still be promised, as SQL over `pro_shop_items i`. `$2` is the
 * school and `$3` a sale whose own hold is left out (or null). The quote, the claim before a charge
 * (shop-app-orders.ts) and the Orders step (shop-sales.ts) all read it here, so they cannot disagree.
 *
 * `counted`: somebody counts this item. One nobody counts is not sold in the app.
 * `free`: the school's own count, less what is already spoken for: pieces an open Orders line holds
 * in Received or Ready for pickup, and pieces of app orders whose card took the money, or may have,
 * while the sale is still open. A school with no count of its own has none: pieces not placed at a
 * school yet are not on its shelf. It can be below 0; callers read that as 0.
 *
 * A function, so it is put together when it is asked for: earlier-charge.ts and this file load each other.
 */
export const freeSql = () => ({
  counted: `(i.stock_qty is not null or exists (select 1 from pro_shop_location_stock s where s.item_id = i.id))`,
  free: `(coalesce((select s.qty from pro_shop_location_stock s where s.item_id = i.id and s.location_id = $2), 0)
          - coalesce((select sum(l.stock_added_qty - l.stock_removed_qty) from pro_shop_desk_lines l
                       where l.item_id = i.id and l.location_id = $2 and l.status in ('received', 'ready_for_pickup')), 0)
          - coalesce((select sum(a.hold_qty) from shop_app_order_lines a
                        join shop_app_orders o on o.sale_key = a.sale_key
                        join pro_shop_sale_stock s on s.sale_key = a.sale_key and s.status = 'open'
                        join billing_gateway_claims c on c.idempotency_key = a.sale_key and ${CARD_MAY_HAVE_PAID}
                       where a.item_id = i.id and a.hold_qty > 0 and o.location_id = $2 and a.sale_key <> coalesce($3::text, '')), 0))::int`,
});

/**
 * Pieces of an item a family can still be promised at one school, or null for an item nobody counts
 * (those are not sold in the app). The rule is freeSql(). `exceptSaleKey` leaves out that sale's own
 * hold. A plain read. Lock the items first (lockStock) when the answer decides a charge.
 */
export async function freeAt(db: Sql, itemId: string, school: string, exceptSaleKey?: string | null): Promise<number | null> {
  const row = (await db.query(
    `select ${freeSql().counted} as counted, ${freeSql().free} as free from pro_shop_items i where i.id = $1::uuid ${FRESH}`,
    [itemId, school, exceptSaleKey || null],
  )).rows[0];
  if (!row || row.counted !== true) return null;
  return Math.max(0, Number(row.free) || 0);
}

// sold_on goes out as text. A driver Date turned into a string is not a calendar day.
const LINE_COLS = `id, location_id, item_id, buyer_name, item_name, variant, kind, status, note,
  to_char(sold_on, 'YYYY-MM-DD') as sold_on, qty, actor_email, status_at, request_key, stock_added_qty, stock_removed_qty`;

const LIST_LIMIT = 500;

/** Every open line at these schools, and lines closed in the last 30 days. */
async function readLines(pool: Sql, schools: string[], actor: Actor): Promise<{ lines: DeskLine[]; more: boolean }> {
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
  // Orders a family paid in the app. No such line, no extra read.
  const apps = new Map(rows.flatMap(row => { const app = appLineOf(row.request_key); return app ? [[row.id, app] as const] : []; }));
  const appMoney = apps.size ? await appOrderMoney(pool, [...apps.values()].map(app => app.saleKey)) : new Map<string, AppOrderMoney>();
  const mayRefund = apps.size ? canRefund(actor) : false;
  return {
    lines: lines.map(line => {
      const app = apps.get(line.id);
      const paid = app && appMoney.get(app.saleKey);
      if (app && paid) {
        return {
          ...line,
          appOrder: {
            number: paid.number, leftCents: paid.leftCents, paymentRef: paid.paymentRef, lineNo: app.lineNo + 1, canRefund: mayRefund,
            ...(paid.backCents > 0 ? { lineLeftCents: paid.lineLeft(app.lineNo), backCents: paid.looseCents } : {}),
            ...(paid.paid ? {} : { unpaid: true }),
          },
        };
      }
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
  /** Where the line starts. Needs ordering when left out. */
  status?: DeskStatus;
  /**
   * Pieces already on the school's shelf that this line holds for the buyer. 0 when left out.
   * Nothing is added to the count: Picked up takes these off, and Cancel leaves them to sell.
   */
  stockAddedQty?: number;
};

export async function insertDeskLine(db: Sql, line: NewDeskLine, actorEmail: string | null): Promise<DeskLine> {
  const inserted = (await db.query(
    `insert into pro_shop_desk_lines
       (location_id, item_id, buyer_name, item_name, variant, kind, status, note, sold_on, qty, actor_email, request_key, stock_added_qty)
     values ($1,$2,$3,$4,$5,$6,$12,$7,$8,$9,$10,$11,$13)
     on conflict (request_key) where request_key is not null do nothing
     returning ${LINE_COLS}`,
    [line.locationId, line.itemId, line.buyerName, line.itemName, line.variant || null, line.kind, line.note || null, line.soldOn, line.qty, actorEmail, line.requestKey,
      line.status ?? 'needs_ordering', line.stockAddedQty ?? 0],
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

/** What staff said about the money of a paid app order they are canceling. */
export type MoneyAnswer = {
  /** The family gets nothing back. Owner or manager only, with the reason as the note. */
  noRefund?: boolean;
  /** The payment that money already went back on. */
  afterRefund?: string | null;
};

/**
 * A paid app order is never canceled with the money left open. The question is asked for each piece:
 * one whose own money went back by item needs no answer. Every other one needs one: an owner or a
 * manager says there is no refund and why, or money went back by amount on that payment and it covers
 * every piece that is being canceled with it. Money that went back for another piece is never an answer.
 * A refund by item cancels its own pieces (sale-returns.ts) and does not come through here.
 */
async function assertMoneyAnswered(client: Sql, actor: Actor, apps: Array<{ saleKey: string; lineNo: number }>, said: MoneyAnswer, note: string): Promise<Array<{ saleKey: string; lineNo: number; cents: number }>> {
  if (!apps.length) return [];
  const money = await appOrderMoney(client, apps.map(app => app.saleKey));
  const owing = apps.flatMap(app => {
    const paid = money.get(app.saleKey);
    const cents = paid ? paid.lineLeft(app.lineNo) : 0;
    return paid && cents > 0 ? [{ ...app, paid, cents }] : [];
  });
  if (!owing.length) return [];
  if (said.noRefund === true) {
    if (!canRefund(actor)) throw new CrmError(403, 'forbidden', 'Only an owner or a manager can cancel a paid order. Ask one of them.');
    if (!note) throw new CrmError(400, 'reason_required', 'Say why there is no refund.');
    return [];
  }
  const ref = String(said.afterRefund || '').toLowerCase();
  const asked = owing.reduce((sum, piece) => sum + piece.cents, 0);
  // The money named is written on each piece, so it is never named for another one.
  if (ref && owing.every(piece => piece.paid.paymentRef === ref) && asked <= owing[0].paid.looseCents) return owing.map(({ saleKey, lineNo, cents }) => ({ saleKey, lineNo, cents }));
  // Some money did go back on this payment, and it is less than these pieces cost: say that, so nobody looks for a missing refund.
  if (ref && owing.every(piece => piece.paid.paymentRef === ref) && owing[0].paid.looseCents > 0) {
    throw new CrmError(409, 'refund_or_say_no', 'The money that went back does not cover this. Cancel it on Pro Shop, Orders, and say what happens to the rest. Nothing was changed.');
  }
  throw new CrmError(409, 'refund_or_say_no', 'Choose what happens to the money first. Nothing was changed.');
}

/**
 * An open line of a register sale that is a free item on record is not canceled here. The record would
 * go on counting it as given, so the student would have no item and would not be owed one either.
 * Take back on the Sales tab takes it off Orders and off the record together.
 *
 * Asked only while crm_feature_flags.shop_discounts is on, and only for a line that came from a sale.
 * Off: no discount table is read and a cancel is what it was before.
 */
async function assertNoFreeItem(client: Sql, open: DbLine[]): Promise<void> {
  const places = open.flatMap((row) => {
    const key = String(row.request_key || '');
    const cut = key.lastIndexOf(':');
    if (!key.startsWith(SALE_KEY_PREFIX) || appLineOf(key) || cut <= SALE_KEY_PREFIX.length || !/^\d{1,3}$/.test(key.slice(cut + 1))) return [];
    return [{ saleKey: key.slice(SALE_KEY_PREFIX.length, cut), stockLine: Number(key.slice(cut + 1)) }];
  });
  if (!places.length || !await featureOn(client, 'shop_discounts')) return;
  const free = (await client.query(
    `select 1 from shop_discount_uses u
       join unnest($1::text[], $2::int[]) as want(sale_key, stock_line) on want.sale_key = u.sale_key and want.stock_line = u.stock_line
      where u.status = 'applied' and u.paid_cents = 0 limit 1`,
    [places.map(place => place.saleKey), places.map(place => place.stockLine)])).rows.length;
  if (free) {
    throw new CrmError(409, 'free_item_on_record', 'This is a free item on record. Canceling it here would leave it counted as given. Use Take back on the Sales tab. Nothing was changed.');
  }
}

/** Move the chosen lines, their stock, and their history together, or not at all. */
async function changeStatus(
  client: Sql,
  actor: Actor,
  ids: string[],
  change: { to: DeskStatus; undo: false } | { to: null; undo: true },
  note: string,
  money: MoneyAnswer = {},
): Promise<{ lines: DeskLine[]; moved: number; short: ShortCount[]; ready: Array<{ saleKey: string; lineNo: number }> }> {
  const rows = (await client.query(
    `select ${LINE_COLS} from pro_shop_desk_lines where id = any($1::uuid[]) order by id for update`,
    [ids],
  )).rows as DbLine[];
  const lines = rows.map(present);
  if (lines.length !== ids.length || lines.some(line => !canSeeLocation(actor, line.locationId))) {
    throw new CrmError(404, 'not_found', 'That order was not found. Refresh the page.');
  }
  const apps = new Map(rows.flatMap(row => { const app = appLineOf(row.request_key); return app ? [[row.id, app] as const] : []; }));
  if (change.to === 'canceled') await assertNoFreeItem(client, rows.filter(row => isDeskOpen(String(row.status))));
  const named = change.to === 'canceled'
    ? await assertMoneyAnswered(client, actor, lines.flatMap(line => (isDeskOpen(line.status) && apps.has(line.id) ? [apps.get(line.id)!] : [])), money, note)
    : [];
  const ready: Array<{ saleKey: string; lineNo: number }> = [];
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
    const app = apps.get(line.id);
    // `named` is empty before SQL 272, and so is every order: the table is asked for only when it is there.
    if (app && (to === 'canceled' || line.status === 'canceled') && (named.length || (await appOrderMoney(client, [app.saleKey])).has(app.saleKey))) {
      const cents = to === 'canceled' ? named.find(piece => piece.saleKey === app.saleKey && piece.lineNo === app.lineNo)?.cents ?? 0 : 0;
      await client.query(`update shop_app_order_lines set cancel_used_cents = $3 where sale_key = $1 and line_no = $2`, [app.saleKey, app.lineNo, cents]);
    }
    if (to === 'ready_for_pickup' && apps.has(line.id)) ready.push(apps.get(line.id)!);
    out.push({ ...line, status: to, actor: actor.email || '', statusAt: at, stockAddedQty: step.stockAddedQty, stockRemovedQty: step.stockRemovedQty });
  }
  return { lines: out, moved, short, ready };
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
  /** The Worker's mail service, for the email that an app order is ready. Without it nothing is sent. */
  followUp?: ReadyMail;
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
      const { lines, more } = await readLines(pool, schools, actor);
      const status = search.get('status') || '';
      const shown = status === 'open' ? lines.filter(line => isDeskOpen(line.status))
        // Only a filter while an app order waits. With none, the list is what any unknown filter always gave.
        : status === 'needs_fulfilling' && lines.some(needsFulfilling) ? lines.filter(needsFulfilling)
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
    const afterRefund = body.afterRefund == null || body.afterRefund === '' ? null : String(body.afterRefund);
    if (afterRefund && !isUuid(afterRefund)) throw new CrmError(400, 'bad_id', 'That payment was not found. Nothing was changed.');
    // The reason for no refund is kept in the history, so it never holds a card number.
    if (body.noRefund === true && holdsCardNumber(note)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
    try {
      const { ready, ...changed } = await withTx(pool, client => changeStatus(
        client, actor, ids, undo ? { to: null, undo: true } : { to: status as DeskStatus, undo: false }, note,
        { noRefund: body.noRefund === true, afterRefund },
      ));
      // After the change is saved. The email never undoes it, and tellReady never throws.
      const told = ready.length ? await tellReady(pool, input.followUp, ready) : null;
      // readyNotSent: the family should have been emailed and was not. Only there when it happened.
      return { status: 200, body: { ...changed, charges: false, ...(told ? { readyEmailed: told.emailed, ...(told.notSent ? { readyNotSent: told.notSent } : {}) } : {}) } };
    } catch (err) {
      if (missingTable(err)) throw notSetUp();
      throw err;
    }
  }

  return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
}
