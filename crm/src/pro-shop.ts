/**
 * Pro Shop catalog and fulfillment.
 * Orders are sandbox previews. This module never charges a card.
 */
import type { Actor } from './auth.ts';
import { assertStaff, canSeeLocation } from './auth.ts';
import { findCardPayload } from './charge-gate.ts';
import { normalizePromoCode, promoDiscountCents, requirePromo } from './shop-promos.ts';
import { CrmError } from './errors.ts';
import { cycleWeaponForCatalog } from './cycle-weapon.ts';
import { mayShowBought, payerOf, payersOf } from './payer-scope.ts';
import { assertUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { featureOn } from './feature-flags.ts';
import { applyStockCount, applyStockMove } from './pos-stock.ts';
import { actorSchools, handleDesk, isDeskPath } from './pos-fulfillment.ts';
import { handleAdpOrders, isAdpOrderPath } from './adp-order-routes.ts';
import { adpDeskGuard, adpDeskMarks } from './adp-orders.ts';
import { handleSales, isSalesPath } from './shop-sales-history.ts';
import { assertShopStaff } from './sale-returns.ts';
import { handleCustom, isCustomPath } from './shop-custom.ts';
import { handlePicks, isPicksPath } from './shop-picks.ts';
import { handleDiscounts, isDiscountPath } from './shop-discount-routes.ts';
import { handleFreeSale, isFreeSalePath } from './shop-free-sale.ts';
import { handleSaleStock, isSaleStockPath } from './shop-sales.ts';
import type { ReportEnv } from './authnet-reports.ts';
import type { FollowUpDeps } from './payment-followup.ts';
import type { RefundEnv } from './refund-access.ts';
import { lockStock, missingSchema, saveStock } from './shop-stock.ts';
import {
  importShopCatalog,
  fetchShopCatalog,
  MEMBER_CATEGORIES,
  type MemberCategory,
  type ShopImportCategoryInput,
} from './gymdesk-shop-import.ts';

export const PRO_SHOP_SHIPPING_CENTS = 800;

export const LOCATION_NAMES: Record<string, string> = {
  waunakee: 'Waunakee',
  eastmad: 'East Madison',
  verona: 'Verona',
  deforest: 'DeForest',
  goninjaW: 'Go Ninja Waunakee',
  goninjaV: 'Go Ninja Verona',
};

const PICKUP_FLOW = ['ordered', 'ready_for_pickup', 'picked_up'] as const;
const SHIP_FLOW = ['ordered', 'packed', 'shipped', 'delivered'] as const;

/**
 * The studio-pickup transition graph the board drives. 'ordered' is the stored
 * value of the "Needs fulfilling" state (never renamed). 'partially_ready' is
 * DERIVED from per-line backorder flags (see deriveOrderStatus), so it is a valid
 * source here but the board never targets it directly.
 */
const PICKUP_EDGES: Record<string, string[]> = {
  ordered: ['ready_for_pickup', 'backorder'],
  backorder: ['ready_for_pickup', 'ordered'],
  partially_ready: ['ready_for_pickup', 'ordered', 'backorder'],
  ready_for_pickup: ['picked_up', 'ordered'],
  picked_up: ['ready_for_pickup'],
};

/** The pickup order statuses the fulfillment board buckets by, in display order. */
export const PICKUP_BOARD_STATUSES = ['ordered', 'backorder', 'partially_ready', 'ready_for_pickup', 'picked_up'] as const;

type BoardAction = { action: string; target: string; label: string };

/** Named board moves per pickup state (what each button does + its label). */
const PICKUP_ACTIONS: Record<string, BoardAction[]> = {
  ordered: [
    { action: 'mark_ready', target: 'ready_for_pickup', label: 'Mark ready for pickup' },
    { action: 'move_to_backorder', target: 'backorder', label: 'Move to backorder' },
  ],
  backorder: [
    { action: 'back_in_stock', target: 'ready_for_pickup', label: 'Back in stock → ready' },
    { action: 'back_to_queue', target: 'ordered', label: 'Back to queue' },
  ],
  partially_ready: [
    { action: 'mark_ready', target: 'ready_for_pickup', label: 'Mark ready for pickup' },
    { action: 'move_to_backorder', target: 'backorder', label: 'Move to backorder' },
    { action: 'back_to_queue', target: 'ordered', label: 'Back to queue' },
  ],
  ready_for_pickup: [
    { action: 'mark_picked_up', target: 'picked_up', label: 'Mark picked up' },
    { action: 'undo', target: 'ordered', label: 'Undo' },
  ],
  picked_up: [
    { action: 'undo', target: 'ready_for_pickup', label: 'Undo' },
  ],
};

const ACTION_STATUS: Record<string, string> = {
  mark_ready: 'ready_for_pickup',
  ready_for_pickup: 'ready_for_pickup',
  back_in_stock: 'ready_for_pickup',
  mark_picked_up: 'picked_up',
  handed_to_family: 'picked_up',
  picked_up: 'picked_up',
  move_to_backorder: 'backorder',
  backorder: 'backorder',
  back_to_queue: 'ordered',
  ordered: 'ordered',
  mark_packed: 'packed',
  packed: 'packed',
  mark_shipped: 'shipped',
  shipped: 'shipped',
  mark_delivered: 'delivered',
  delivered: 'delivered',
};

export const FULFILLMENT_ACTION_LABEL: Record<string, string> = {
  ready_for_pickup: 'Mark ready for pickup',
  backorder: 'Move to backorder',
  back_in_stock: 'Back in stock → ready',
  ordered: 'Back to queue',
  undo: 'Undo',
  picked_up: 'Mark picked up',
  packed: 'Mark packed',
  shipped: 'Mark shipped',
  delivered: 'Mark delivered',
};

export type ProShopEnv = { BILLING_CHARGES_ENABLED?: string; SHOP_IMPORT_LIVE_FETCH?: string };

/** The member storefront's 7 categories, in nav order. */
const STOREFRONT_CATEGORIES = MEMBER_CATEGORIES;
const STOREFRONT_FALLBACK: MemberCategory = 'Accessories & Gifts';
const FULFILLMENT_MODES = ['studio_pickup', 'ship_to_home'] as const;

export type StockStatus = 'in' | 'low' | 'out' | null;

/**
 * Stock status for the inventory badges. NULL stock_qty means the item is not
 * stock-tracked (print-on-demand, gift cards) and has no badge. 0 is Out, at or
 * below the low threshold (but > 0) is Low, otherwise In stock.
 */
export function stockStatus(stockQty: number | null | undefined, lowStockAt?: number | null): StockStatus {
  if (stockQty == null) return null;
  const low = lowStockAt == null ? 5 : Number(lowStockAt);
  if (stockQty <= 0) return 'out';
  if (stockQty <= low) return 'low';
  return 'in';
}

type OrderRow = {
  id: string;
  /** Set where two payers share the family. */
  payer_guardian_id?: string | null;
  family_id: string;
  member_id: string;
  location_id: string;
  fulfillment_method: 'studio_pickup' | 'ship_to_home';
  pickup_location_id: string | null;
  shipping_address: Record<string, string> | null;
  shipping_cents: number;
  tracking_number: string | null;
  fulfillment_status: string;
  subtotal_cents: number;
  discount_cents?: number | null;
  promo_code?: string | null;
  total_cents: number;
  charged: boolean;
  preview: boolean;
  created_at: string;
  lines: Array<Record<string, unknown>>;
  latest_note?: string | null;
};

export function isPublicProShopPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'pro-shop' && parts[2] === 'items' && parts.length === 3;
}

export function isProShopPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'pro-shop') return false;
  if (parts[2] === 'items' && method === 'GET' && parts.length === 3) return true;
  if (parts[2] === 'orders' && method === 'GET' && parts.length === 3) return true;
  if (parts[2] === 'orders' && method === 'POST' && parts.length === 3) return true;
  if (parts[2] === 'board' && method === 'GET' && parts.length === 3) return true;
  if (isDeskPath(method, parts) || isSaleStockPath(method, parts) || isSalesPath(method, parts) || isCustomPath(method, parts) || isPicksPath(method, parts) || isDiscountPath(method, parts) || isFreeSalePath(method, parts) || isAdpOrderPath(method, parts)) return true;
  if (parts[2] === 'orders' && method === 'PATCH' && parts[4] === 'fulfillment' && parts.length === 5) return true;
  if (parts[2] === 'orders' && method === 'PATCH' && parts[4] === 'lines' && parts[6] === 'backorder' && parts.length === 7) return true;
  return false;
}

/** Public member storefront read: GET /v1/shop/catalog (no auth needed). */
export function isPublicShopPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'shop' && parts[2] === 'catalog' && parts.length === 3;
}

/**
 * Shop catalog + inventory + importer routes:
 *   GET  /v1/shop/catalog           (public member storefront read)
 *   GET  /v1/shop/inventory         (staff)
 *   POST /v1/shop/inventory         (staff add/edit)
 *   POST /v1/shop/inventory/adjust  (staff stock move or shelf count)
 *   POST /v1/shop/inventory/group   (staff — one save for every size of a product)
 *   POST /v1/platform/shop/import   (admin — GymDesk catalog import)
 */
export function isShopPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1') return false;
  if (parts[1] === 'shop' && parts[2] === 'catalog' && method === 'GET' && parts.length === 3) return true;
  if (parts[1] === 'shop' && parts[2] === 'inventory' && (method === 'GET' || method === 'POST') && parts.length === 3) return true;
  if (parts[1] === 'shop' && parts[2] === 'inventory' && (parts[3] === 'adjust' || parts[3] === 'group') && method === 'POST' && parts.length === 4) return true;
  if (parts[1] === 'platform' && parts[2] === 'shop' && parts[3] === 'import' && method === 'POST' && parts.length === 4) return true;
  return false;
}

export function nextFulfillmentStatus(method: string, status: string): string | null {
  const flow = method === 'studio_pickup' ? PICKUP_FLOW : SHIP_FLOW;
  const index = flow.indexOf(status as never);
  if (index < 0 || index >= flow.length - 1) return null;
  return flow[index + 1];
}

/**
 * Is `to` a legal manual transition from `from`? Ship-to-home stays strictly one
 * linear step forward (as in migration 014). Studio pickup uses the explicit
 * board graph in PICKUP_EDGES. The board never hand-sets 'partially_ready' — that
 * status is only ever written by the derive path when a line flag changes.
 */
export function canTransition(method: string, from: string, to: string): boolean {
  if (method === 'ship_to_home') return to === nextFulfillmentStatus('ship_to_home', from);
  if (method !== 'studio_pickup') return false;
  return (PICKUP_EDGES[from] || []).includes(to);
}

/** Where "Undo" lands from the current pickup state; null when there is nothing to undo. */
export function undoTarget(method: string, status: string): string | null {
  if (method !== 'studio_pickup') return null;
  if (status === 'picked_up') return 'ready_for_pickup';
  if (status === 'ready_for_pickup') return 'ordered';
  return null;
}

/** The board buttons available from the current state, in display order. */
export function availableActions(method: string, status: string): BoardAction[] {
  if (method === 'ship_to_home') {
    const next = nextFulfillmentStatus('ship_to_home', status);
    if (!next) return [];
    const action = 'mark_' + next;
    return [{ action, target: next, label: FULFILLMENT_ACTION_LABEL[next] || 'Next' }];
  }
  return PICKUP_ACTIONS[status] || [];
}

/**
 * Pure derivation of an order's pickup status from its lines. Leaves a
 * ready/picked-up order alone (fulfillment has moved past the stock stage).
 * Otherwise: every line on backorder => 'backorder'; a mix of ready and
 * backordered lines => 'partially_ready'; nothing on backorder => 'ordered'
 * ("Needs fulfilling"), so clearing the last hold returns the order to the queue.
 */
export function deriveOrderStatus(lines: Array<{ backordered?: boolean }>, currentStatus: string): string {
  if (currentStatus === 'ready_for_pickup' || currentStatus === 'picked_up') return currentStatus;
  if (!lines.length) return currentStatus;
  const back = lines.filter(line => !!line.backordered).length;
  if (back === 0) return 'ordered';
  if (back === lines.length) return 'backorder';
  return 'partially_ready';
}

export function orderStatusLabel(order: {
  fulfillmentMethod: string;
  fulfillmentStatus: string;
  pickupLocationId?: string | null;
  trackingNumber?: string | null;
}): string {
  if (order.fulfillmentMethod === 'studio_pickup') {
    const place = LOCATION_NAMES[order.pickupLocationId || ''] || 'the studio';
    if (order.fulfillmentStatus === 'ready_for_pickup') return `Ready for pickup at ${place}`;
    if (order.fulfillmentStatus === 'picked_up') return `Picked up at ${place}`;
    if (order.fulfillmentStatus === 'backorder') return `Backorder · ${place}`;
    if (order.fulfillmentStatus === 'partially_ready') return `Partially ready · ${place}`;
    return `Needs fulfilling · ${place}`;
  }
  if (order.fulfillmentStatus === 'packed') return 'Packed';
  if (order.fulfillmentStatus === 'shipped') {
    return order.trackingNumber ? `Shipped · ${order.trackingNumber}` : 'Shipped';
  }
  if (order.fulfillmentStatus === 'delivered') return 'Delivered';
  return 'Ordered';
}

function chargesEnabled(env: ProShopEnv) {
  return env.BILLING_CHARGES_ENABLED === '1';
}

function rejectUnsafe(body: Record<string, unknown>) {
  if (findCardPayload(body)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. Use Accept.js.');
  }
  const banned = findKey(body, key => /phone|sms|^tel$/i.test(key));
  if (banned) throw new CrmError(400, 'contact_not_allowed', 'This form does not take a phone number.');
  if (body.charge === true || body.charged === true) {
    throw new CrmError(403, 'charges_disabled', 'Charging is off.');
  }
}

function findKey(value: unknown, test: (key: string) => boolean): string | null {
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const child of value) {
      const hit = findKey(child, test);
      if (hit) return hit;
    }
    return null;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (test(key)) return key;
    const hit = findKey(child, test);
    if (hit) return hit;
  }
  return null;
}

function locationName(id: string | null) {
  return id ? LOCATION_NAMES[id] || null : null;
}

function presentOrder(row: OrderRow) {
  const view = {
    id: row.id,
    familyId: row.family_id,
    memberId: row.member_id,
    locationId: row.location_id,
    locationName: locationName(row.location_id),
    fulfillmentMethod: row.fulfillment_method,
    pickupLocationId: row.pickup_location_id,
    pickupLocationName: locationName(row.pickup_location_id),
    shippingAddress: row.shipping_address,
    shippingCents: row.shipping_cents,
    trackingNumber: row.tracking_number,
    fulfillmentStatus: row.fulfillment_status,
    statusLabel: orderStatusLabel({
      fulfillmentMethod: row.fulfillment_method,
      fulfillmentStatus: row.fulfillment_status,
      pickupLocationId: row.pickup_location_id,
      trackingNumber: row.tracking_number,
    }),
    subtotalCents: row.subtotal_cents,
    discountCents: row.discount_cents ?? 0,
    promoCode: row.promo_code ?? null,
    totalCents: row.total_cents,
    charged: false,
    preview: true,
    submitted: false,
    createdAt: row.created_at,
    lines: row.lines || [],
    backorderedLines: (row.lines || []).filter(line => !!(line as Record<string, unknown>).backordered).length,
    nextStatus: nextFulfillmentStatus(row.fulfillment_method, row.fulfillment_status),
    actions: availableActions(row.fulfillment_method, row.fulfillment_status),
    latestNote: row.latest_note ?? null,
  };
  return {
    ...view,
    actionLabel: view.nextStatus ? FULFILLMENT_ACTION_LABEL[view.nextStatus] || null : null,
  };
}

function presentItem(row: Record<string, unknown>) {
  const modes = Array.isArray(row.fulfillment_modes) ? row.fulfillment_modes : [];
  const variants = Array.isArray(row.variants) ? row.variants : [];
  return {
    id: row.id,
    sku: row.sku,
    name: row.name,
    brand: row.brand,
    category: row.category,
    description: row.description,
    priceCents: row.price_cents,
    fulfillmentModes: modes,
    pickup: modes.includes('studio_pickup'),
    shipToHome: modes.includes('ship_to_home'),
    variants,
    active: row.active,
  };
}

const ORDER_SQL = `
  select o.id, o.family_id, o.member_id, o.location_id, o.fulfillment_method,
         o.pickup_location_id, o.shipping_address, o.shipping_cents, o.tracking_number,
         o.fulfillment_status, o.subtotal_cents, o.discount_cents, o.promo_code, o.total_cents, o.charged, o.preview, o.created_at, o.payer_guardian_id,
         (select e.note from pro_shop_order_events e
            where e.order_id = o.id and e.note is not null
            order by e.created_at desc limit 1) as latest_note,
         coalesce(json_agg(json_build_object(
           'id', l.id,
           'sku', i.sku,
           'name', i.name,
           'variant', l.variant,
           'qty', l.qty,
           'unitPriceCents', l.unit_price_cents,
           'lineCents', l.line_cents,
           'backordered', coalesce(l.backordered, false)
         ) order by l.id) filter (where l.id is not null), '[]'::json) as lines
  from pro_shop_orders o
  left join pro_shop_order_lines l on l.order_id = o.id
  left join pro_shop_items i on i.id = l.item_id
`;

async function listItems(pool: SqlPool) {
  const rows = await pool.query(
    `select id, sku, name, brand, category, description, price_cents, fulfillment_modes, variants, active
     from pro_shop_items
     where active = true
     order by sort_order, name`,
  );
  return {
    status: 200,
    body: {
      items: rows.rows.filter(row => !isStaffOnlyCatalogItem(row.name, row.category)).map(presentItem),
      shippingCents: PRO_SHOP_SHIPPING_CENTS,
      charges: false,
      preview: true,
    },
  };
}

function cleanAddress(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CrmError(400, 'bad_address', 'Add a street, city, state, and ZIP.');
  }
  const src = raw as Record<string, unknown>;
  const line1 = String(src.line1 || '').trim();
  const city = String(src.city || '').trim();
  const region = String(src.region || '').trim().toUpperCase();
  const postal = String(src.postal || '').trim();
  if (line1.length < 1 || line1.length > 120 || city.length < 1 || city.length > 80) {
    throw new CrmError(400, 'bad_address', 'Add a street, city, state, and ZIP.');
  }
  if (!/^[A-Z]{2}$/.test(region) || !/^[0-9]{5}$/.test(postal)) {
    throw new CrmError(400, 'bad_address', 'Use a 2-letter state and a 5-digit ZIP.');
  }
  if (/tel:|sms:/i.test(line1 + city)) {
    throw new CrmError(400, 'bad_address', 'Add a street, city, state, and ZIP.');
  }
  return { line1, city, region, postal };
}

function assertSchool(id: string) {
  if (!LOCATION_NAMES[id]) throw new CrmError(400, 'bad_location', 'Pick a school.');
  return id;
}

/** Optional staff fulfillment note: trimmed, <= 1000 chars, no tel:/sms:. */
function cleanNote(raw: unknown): string | null {
  if (raw == null || raw === '') return null;
  const note = String(raw).trim();
  if (!note) return null;
  if (note.length > 1000) throw new CrmError(400, 'bad_note', 'Keep the note under 1000 characters.');
  if (/tel:|sms:/i.test(note)) throw new CrmError(400, 'bad_note', 'The note cannot contain a tel: or sms: link.');
  return note;
}

/** Record one append-only fulfillment-board event on a sandbox-preview order. */
async function logOrderEvent(
  client: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  event: {
    orderId: string;
    lineId?: string | null;
    eventType: 'status_change' | 'backorder_set' | 'backorder_clear' | 'note';
    fromStatus?: string | null;
    toStatus?: string | null;
    note?: string | null;
    actorEmail?: string | null;
  },
) {
  await client.query(
    `insert into pro_shop_order_events (order_id, line_id, event_type, from_status, to_status, note, actor_email)
     values ($1,$2,$3,$4,$5,$6,$7)`,
    [
      event.orderId,
      event.lineId ?? null,
      event.eventType,
      event.fromStatus ?? null,
      event.toStatus ?? null,
      event.note ?? null,
      event.actorEmail ?? null,
    ],
  );
}

async function createOrder(pool: SqlPool, actor: Actor, body: Record<string, unknown>, env: ProShopEnv) {
  rejectUnsafe(body);
  // This order has no sales tax and staff do not watch its board, so a family cannot place one.
  if (chargesEnabled(env) && actor.role !== 'admin' && actor.role !== 'staff') {
    throw new CrmError(403, 'ask_front_desk', 'Ask at the front desk to buy this item. Nothing was ordered.');
  }
  const memberId = assertUuid(String(body.memberId || ''));
  const method = String(body.fulfillmentMethod || '');
  if (method !== 'studio_pickup' && method !== 'ship_to_home') {
    throw new CrmError(400, 'bad_method', 'Choose studio pickup or ship to home.');
  }
  const lines = Array.isArray(body.lines) ? body.lines : [];
  if (!lines.length) throw new CrmError(400, 'empty_order', 'Add an item first.');

  const member = await pool.query(
    `select id, family_id, location_id, first_name, status from members where id = $1`,
    [memberId],
  );
  const who = member.rows[0];
  if (!who) throw new CrmError(404, 'not_found', 'Not found.');
  if (actor.role === 'guardian' && !actor.familyIds.includes(who.family_id)) {
    throw new CrmError(404, 'not_found', 'Not found.');
  }
  if (actor.role === 'member' && (actor.memberId !== who.id || !actor.familyIds.includes(who.family_id))) {
    throw new CrmError(404, 'not_found', 'Not found.');
  }
  if (actor.role === 'staff' && !canSeeLocation(actor, who.location_id)) {
    throw new CrmError(403, 'forbidden', 'That school is outside your access.');
  }
  if (actor.role !== 'admin' && actor.role !== 'staff' && actor.role !== 'guardian' && actor.role !== 'member') {
    throw new CrmError(403, 'forbidden', 'Sign in required.');
  }

  let pickupLocationId: string | null = null;
  let shippingAddress: ReturnType<typeof cleanAddress> | null = null;
  let shippingCents = 0;
  if (method === 'studio_pickup') {
    if (body.shippingAddress) throw new CrmError(400, 'bad_method', 'Pickup does not use a shipping address.');
    pickupLocationId = assertSchool(String(body.pickupLocationId || ''));
    if (actor.role === 'staff' && !canSeeLocation(actor, pickupLocationId) && !canSeeLocation(actor, who.location_id)) {
      throw new CrmError(403, 'forbidden', 'That school is outside your access.');
    }
  } else {
    if (body.pickupLocationId) throw new CrmError(400, 'bad_method', 'Shipping does not use a pickup school.');
    shippingAddress = cleanAddress(body.shippingAddress);
    shippingCents = PRO_SHOP_SHIPPING_CENTS;
  }

  const skus = lines.map(line => String((line as Record<string, unknown>).sku || ''));
  const items = await pool.query(
    `select id, sku, name, price_cents, fulfillment_modes, variants, active
     from pro_shop_items where sku = any($1::text[])`,
    [skus],
  );
  const bySku = new Map(items.rows.map(row => [row.sku as string, row]));
  const priced: Array<{ itemId: string; variant: string | null; qty: number; unit: number; line: number }> = [];
  for (const raw of lines) {
    const line = raw as Record<string, unknown>;
    const item = bySku.get(String(line.sku || ''));
    if (!item || item.active === false) throw new CrmError(400, 'unknown_item', 'That item is not in the catalog.');
    const modes: string[] = item.fulfillment_modes || [];
    if (!modes.includes(method)) throw new CrmError(422, 'fulfillment_not_allowed', 'That item cannot use this fulfillment choice.');
    const qty = Number(line.qty ?? 1);
    if (!Number.isInteger(qty) || qty < 1 || qty > 20) throw new CrmError(400, 'bad_qty', 'Quantity must be from 1 to 20.');
    const labels = variantLabels(item.variants);
    const variant = line.variant == null || line.variant === '' ? null : String(line.variant);
    if (labels.length && (variant == null || !labels.includes(variant))) {
      throw new CrmError(400, 'bad_variant', 'Pick a size.');
    }
    const unit = Number(item.price_cents);
    priced.push({ itemId: item.id, variant, qty, unit, line: unit * qty });
  }
  const subtotal = priced.reduce((sum, line) => sum + line.line, 0);

  // Optional discounts. A promo code (any active, in-window code) plus an optional staff
  // "desk" override (percent or fixed), both capped so the total never goes negative.
  // This changes the preview total only — the order still charges nothing.
  let discount = 0;
  let appliedPromo: string | null = null;
  const promoCodeRaw = body.promoCode == null ? '' : normalizePromoCode(body.promoCode);
  if (promoCodeRaw) {
    const promo = await requirePromo(pool, promoCodeRaw, pickupLocationId || String(who.location_id));
    discount += promoDiscountCents(promo, subtotal);
    appliedPromo = promo.code;
  }
  if (body.deskDiscount && (actor.role === 'admin' || actor.role === 'staff')) {
    const dd = body.deskDiscount as Record<string, unknown>;
    const remaining = Math.max(0, subtotal - discount);
    if (dd.kind === 'percent') {
      const pct = Math.max(0, Math.min(100, Math.round(Number(dd.value))));
      discount += Math.floor((remaining * pct) / 100);
    } else if (dd.kind === 'fixed') {
      discount += Math.min(remaining, Math.max(0, Math.round(Number(dd.value))));
    }
  }
  discount = Math.max(0, Math.min(subtotal, discount));
  const total = Math.max(0, subtotal - discount) + shippingCents;

  // Where two payers share the family, the order is the one who placed it.
  const payer = actor.role === 'guardian' || actor.role === 'member' ? await payerOf(pool, actor, String(who.family_id)) : null;

  const client = await pool.connect();
  try {
    await client.query('begin');
    const inserted = await client.query(
      `insert into pro_shop_orders (
         family_id, member_id, location_id, fulfillment_method, pickup_location_id,
         shipping_address, shipping_cents, fulfillment_status, subtotal_cents, discount_cents,
         promo_code, total_cents, charged, preview, payer_guardian_id
       ) values ($1,$2,$3,$4,$5,$6::jsonb,$7,'ordered',$8,$9,$10,$11,false,true,$12)
       returning id`,
      [
        who.family_id,
        who.id,
        who.location_id,
        method,
        pickupLocationId,
        shippingAddress ? JSON.stringify(shippingAddress) : null,
        shippingCents,
        subtotal,
        discount,
        appliedPromo,
        total,
        payer?.separate ? payer.selfId : null,
      ],
    );
    const orderId = inserted.rows[0].id as string;
    for (const line of priced) {
      await client.query(
        `insert into pro_shop_order_lines (order_id, item_id, variant, qty, unit_price_cents, line_cents)
         values ($1,$2,$3,$4,$5,$6)`,
        [orderId, line.itemId, line.variant, line.qty, line.unit, line.line],
      );
    }
    await client.query('commit');
    const full = await loadOrder(pool, orderId);
    return { status: 201, body: { ...presentOrder(full), chargesEnabled: false } };
  } catch (err) {
    try { await client.query('rollback'); } catch { /* keep the original error */ }
    throw err;
  } finally {
    client.release?.();
  }
}

async function loadOrder(pool: SqlPool, id: string): Promise<OrderRow> {
  const rows = await pool.query(ORDER_SQL + ' where o.id = $1 group by o.id', [id]);
  if (!rows.rows[0]) throw new CrmError(404, 'not_found', 'Not found.');
  return rows.rows[0] as OrderRow;
}

function canSeeOrder(actor: Actor, row: OrderRow) {
  if (actor.role === 'admin') return true;
  if (actor.role === 'staff') {
    return canSeeLocation(actor, row.location_id) || (!!row.pickup_location_id && canSeeLocation(actor, row.pickup_location_id));
  }
  if (!actor.familyIds.includes(row.family_id)) return false;
  if (actor.role === 'member' && actor.memberId && actor.memberId !== row.member_id) return false;
  return actor.role === 'guardian' || actor.role === 'member';
}

async function listOrders(pool: SqlPool, actor: Actor, search: URLSearchParams) {
  const params: unknown[] = [];
  const where: string[] = [];
  if (actor.role === 'staff') {
    params.push(actor.locationIds);
    where.push(`(o.location_id = any($${params.length}::text[]) or o.pickup_location_id = any($${params.length}::text[]))`);
  } else if (actor.role === 'guardian' || actor.role === 'member') {
    params.push(actor.familyIds);
    where.push(`o.family_id = any($${params.length}::uuid[])`);
    if (actor.role === 'member' && actor.memberId) {
      params.push(actor.memberId);
      where.push(`o.member_id = $${params.length}::uuid`);
    }
  } else if (actor.role !== 'admin') {
    throw new CrmError(403, 'forbidden', 'Sign in required.');
  }
  const locationId = search.get('locationId');
  if (locationId) {
    assertSchool(locationId);
    params.push(locationId);
    where.push(`(o.pickup_location_id = $${params.length} or (o.fulfillment_method = 'ship_to_home' and o.location_id = $${params.length}))`);
  }
  const method = search.get('method');
  if (method) {
    if (method !== 'studio_pickup' && method !== 'ship_to_home') {
      throw new CrmError(400, 'bad_method', 'Choose studio pickup or ship to home.');
    }
    params.push(method);
    where.push(`o.fulfillment_method = $${params.length}`);
  }
  const status = search.get('status');
  if (status) {
    params.push(status);
    where.push(`o.fulfillment_status = $${params.length}`);
  }
  const sql = ORDER_SQL + (where.length ? ' where ' + where.join(' and ') : '') + ' group by o.id order by o.created_at desc limit 100';
  const rows = await pool.query(sql, params);
  // Where two payers share the family, an order and its address are shown to the parent who placed it.
  const scopes = actor.role === 'guardian' || actor.role === 'member' ? await payersOf(pool, actor, actor.familyIds) : null;
  const mine = (row: OrderRow) => {
    const scope = scopes?.get(String(row.family_id));
    return !scope || mayShowBought(scope, row.payer_guardian_id == null ? null : String(row.payer_guardian_id));
  };
  return {
    status: 200,
    body: {
      orders: (rows.rows as OrderRow[]).filter(mine).map(presentOrder),
      charges: false,
      preview: true,
    },
  };
}

async function patchFulfillment(pool: SqlPool, actor: Actor, id: string, body: Record<string, unknown>) {
  rejectUnsafe(body);
  if (actor.role !== 'admin' && actor.role !== 'staff') {
    throw new CrmError(403, 'forbidden', 'Staff only.');
  }
  assertUuid(id);
  const current = await loadOrder(pool, id);
  if (!canSeeOrder(actor, current)) throw new CrmError(404, 'not_found', 'Not found.');
  const note = cleanNote(body.note);
  const requested = String(body.status || body.action || '');
  let next: string | null;
  if (requested === 'undo') {
    next = undoTarget(current.fulfillment_method, current.fulfillment_status);
    if (!next) throw new CrmError(409, 'bad_status', 'There is nothing to undo.');
  } else {
    next = ACTION_STATUS[requested] ?? null;
    if (!next) throw new CrmError(400, 'bad_status', 'Pick the next step.');
  }
  if (!canTransition(current.fulfillment_method, current.fulfillment_status, next)) {
    throw new CrmError(409, 'bad_status', 'That step is not available.');
  }
  let tracking: string | null = null;
  if (body.trackingNumber != null && String(body.trackingNumber).trim()) {
    tracking = String(body.trackingNumber).trim();
    if (!/^[A-Za-z0-9-]{4,40}$/.test(tracking) || current.fulfillment_method !== 'ship_to_home' || next === 'packed') {
      throw new CrmError(400, 'bad_tracking', 'Tracking can be added when the order ships.');
    }
  }
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(
      `update pro_shop_orders
       set fulfillment_status = $2,
           tracking_number = case when $3::text is null then tracking_number else $3 end
       where id = $1`,
      [id, next, tracking],
    );
    await logOrderEvent(client, {
      orderId: id,
      eventType: 'status_change',
      fromStatus: current.fulfillment_status,
      toStatus: next,
      note,
      actorEmail: actor.email,
    });
    await client.query('commit');
  } catch (err) {
    try { await client.query('rollback'); } catch { /* keep the original error */ }
    throw err;
  } finally {
    client.release?.();
  }
  const full = await loadOrder(pool, id);
  return { status: 200, body: { ...presentOrder(full), chargesEnabled: false } };
}

const BACKORDER_ELIGIBLE = ['ordered', 'backorder', 'partially_ready'];

async function patchLineBackorder(
  pool: SqlPool,
  actor: Actor,
  orderId: string,
  lineId: string,
  body: Record<string, unknown>,
) {
  rejectUnsafe(body);
  if (actor.role !== 'admin' && actor.role !== 'staff') {
    throw new CrmError(403, 'forbidden', 'Staff only.');
  }
  assertUuid(orderId);
  assertUuid(lineId);
  if (typeof body.backordered !== 'boolean') {
    throw new CrmError(400, 'bad_flag', 'Set backordered to true or false.');
  }
  const backordered = body.backordered;
  const note = cleanNote(body.note);
  const current = await loadOrder(pool, orderId);
  if (!canSeeOrder(actor, current)) throw new CrmError(404, 'not_found', 'Not found.');
  if (current.fulfillment_method !== 'studio_pickup') {
    throw new CrmError(422, 'ship_no_backorder', 'Backorder applies to studio-pickup orders.');
  }
  if (!BACKORDER_ELIGIBLE.includes(current.fulfillment_status)) {
    throw new CrmError(409, 'too_late', 'This order has already moved to pickup.');
  }
  const lines = (current.lines || []) as Array<Record<string, unknown>>;
  const line = lines.find(l => String(l.id) === lineId);
  if (!line) throw new CrmError(404, 'not_found', 'Not found.');
  const after = lines.map(l => (String(l.id) === lineId ? { ...l, backordered } : l));
  const derived = deriveOrderStatus(after, current.fulfillment_status);
  const statusChanged = derived !== current.fulfillment_status;

  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(
      `update pro_shop_order_lines set backordered = $2 where id = $1 and order_id = $3`,
      [lineId, backordered, orderId],
    );
    if (statusChanged) {
      await client.query(
        `update pro_shop_orders set fulfillment_status = $2 where id = $1`,
        [orderId, derived],
      );
    }
    await logOrderEvent(client, {
      orderId,
      lineId,
      eventType: backordered ? 'backorder_set' : 'backorder_clear',
      fromStatus: current.fulfillment_status,
      toStatus: derived,
      note,
      actorEmail: actor.email,
    });
    await client.query('commit');
  } catch (err) {
    try { await client.query('rollback'); } catch { /* keep the original error */ }
    throw err;
  } finally {
    client.release?.();
  }
  const full = await loadOrder(pool, orderId);
  return { status: 200, body: { ...presentOrder(full), chargesEnabled: false } };
}

/**
 * Staff fulfillment board. Pickup-focused by default (method=studio_pickup). The
 * per-status counts ignore any ?status filter (badges show totals); the order
 * list applies it. Scoped by canSeeLocation — staff see only their schools.
 */
async function readBoard(pool: SqlPool, actor: Actor, search: URLSearchParams) {
  if (actor.role !== 'admin' && actor.role !== 'staff') {
    throw new CrmError(403, 'forbidden', 'Staff only.');
  }
  const scopeParams: unknown[] = [];
  const scope: string[] = [];
  if (actor.role === 'staff') {
    scopeParams.push(actor.locationIds);
    scope.push(`(o.location_id = any($${scopeParams.length}::text[]) or o.pickup_location_id = any($${scopeParams.length}::text[]))`);
  }
  const locationId = search.get('locationId');
  if (locationId) {
    assertSchool(locationId);
    if (actor.role === 'staff' && !canSeeLocation(actor, locationId)) {
      throw new CrmError(403, 'forbidden', 'That school is outside your access.');
    }
    scopeParams.push(locationId);
    scope.push(`(o.pickup_location_id = $${scopeParams.length} or (o.fulfillment_method = 'ship_to_home' and o.location_id = $${scopeParams.length}))`);
  }
  const methodParam = search.get('method') || 'studio_pickup';
  if (methodParam !== 'all') {
    if (methodParam !== 'studio_pickup' && methodParam !== 'ship_to_home') {
      throw new CrmError(400, 'bad_method', 'Choose studio pickup or ship to home.');
    }
    scopeParams.push(methodParam);
    scope.push(`o.fulfillment_method = $${scopeParams.length}`);
  }
  const scopeWhere = scope.length ? ' where ' + scope.join(' and ') : '';

  const countRows = await pool.query(
    `select o.fulfillment_status as status, count(*)::int as n from pro_shop_orders o${scopeWhere} group by o.fulfillment_status`,
    scopeParams,
  );
  const byStatus: Record<string, number> = {};
  for (const row of countRows.rows as Array<{ status: string; n: number }>) {
    byStatus[row.status] = Number(row.n) || 0;
  }
  const counts = {
    needs_fulfilling: byStatus.ordered || 0,
    backorder: byStatus.backorder || 0,
    partially_ready: byStatus.partially_ready || 0,
    ready_for_pickup: byStatus.ready_for_pickup || 0,
    picked_up: byStatus.picked_up || 0,
    total: Object.values(byStatus).reduce((sum, n) => sum + n, 0),
  };

  const listParams = scopeParams.slice();
  const listWhere = scope.slice();
  const status = search.get('status');
  if (status) {
    const normalized = status === 'needs_fulfilling' ? 'ordered' : status;
    listParams.push(normalized);
    listWhere.push(`o.fulfillment_status = $${listParams.length}`);
  }
  const listSql = ORDER_SQL
    + (listWhere.length ? ' where ' + listWhere.join(' and ') : '')
    + ' group by o.id order by o.created_at desc limit 100';
  const rows = await pool.query(listSql, listParams);
  return {
    status: 200,
    body: {
      counts,
      orders: (rows.rows as OrderRow[]).map(presentOrder),
      charges: false,
      preview: true,
    },
  };
}

// ===========================================================================
// Member storefront catalog + staff inventory + GymDesk importer (gated, preview).
// ===========================================================================

const CATALOG_COLS =
  'id, sku, name, brand, category, description, price_cents, fulfillment_modes, variants, photo_url, stock_qty, low_stock_at, active, gymdesk_product_id, product_group';

function presentCatalogItem(row: Record<string, unknown>) {
  const modes = Array.isArray(row.fulfillment_modes) ? (row.fulfillment_modes as string[]) : [];
  const variants = Array.isArray(row.variants) ? row.variants : [];
  const status = stockStatus(row.stock_qty as number | null, row.low_stock_at as number | null);
  return {
    id: row.id,
    sku: row.sku,
    name: row.name,
    brand: row.brand,
    category: row.category,
    description: row.description,
    priceCents: row.price_cents,
    photoUrl: (row.photo_url as string | null) ?? null,
    fulfillmentModes: modes,
    pickup: modes.includes('studio_pickup'),
    shipToHome: modes.includes('ship_to_home'),
    variants,
    productGroup: (row.product_group as string | null) ?? null,
    stockStatus: status,
    available: status !== 'out',
  };
}

/** The five sample items every new database starts with, as migration 014 wrote them. */
const SAMPLE_ITEMS: Record<string, [name: string, priceCents: number]> = {
  'uniform-dobok': ['Uniform (Dobok)', 5500], 'sparring-kit': ['Sparring Gear Kit', 8900], 'bo-staff': ['Bo Staff', 3500],
  'lvlup-hoodie': ['LVLUP Hoodie', 4500], 'goninja-grip-socks': ['Go Ninja Grip Socks', 1200],
};

/** Still an untouched sample. One with a GymDesk id, a new name, or a new price is a real item somebody made from it. */
export function isSampleItem(row: Record<string, unknown>): boolean {
  const sample = SAMPLE_ITEMS[String(row.sku)];
  return !!sample && !row.gymdesk_product_id && row.name === sample[0] && Number(row.price_cents) === sample[1];
}

function presentInventoryItem(row: Record<string, unknown>) {
  return {
    ...presentCatalogItem(row),
    sample: isSampleItem(row),
    active: row.active,
    stockQty: (row.stock_qty as number | null) ?? null,
    lowStockAt: row.low_stock_at ?? 5,
    gymdeskProductId: (row.gymdesk_product_id as string | null) ?? null,
    costCents: row.cost_cents == null || row.cost_cents === '' ? null : Number(row.cost_cents),
    locations: [] as Array<{ locationId: string; qty: number }>,
  };
}

/** School rows. Empty when migration 138 is not applied yet. */
async function readLocationStock(pool: Sql, ids: string[] | null = null): Promise<Map<string, Array<{ locationId: string; qty: number }>>> {
  const map = new Map<string, Array<{ locationId: string; qty: number }>>();
  try {
    const rows = await pool.query(
      `select item_id, location_id, qty from pro_shop_location_stock where ($1::uuid[] is null or item_id = any($1::uuid[]))`,
      [ids],
    );
    for (const row of rows.rows) {
      const id = String(row.item_id);
      const list = map.get(id) || [];
      list.push({ locationId: String(row.location_id), qty: Number(row.qty) });
      map.set(id, list);
    }
  } catch (err) {
    if (missingSchema(err, 'pro_shop_location_stock')) return map;
    throw err;
  }
  return map;
}

/** Optional unit cost. Empty when the cost column is not applied yet. */
async function readItemCosts(pool: Sql, ids: string[] | null = null): Promise<Map<string, number | null>> {
  const map = new Map<string, number | null>();
  try {
    const rows = await pool.query(
      `select id, cost_cents from pro_shop_items where ($1::uuid[] is null or id = any($1::uuid[]))`,
      [ids],
    );
    for (const row of rows.rows) {
      map.set(String(row.id), row.cost_cents == null ? null : Number(row.cost_cents));
    }
  } catch (err) {
    if (missingSchema(err, 'cost_cents')) return map;
    throw err;
  }
  return map;
}

/** Staff-only catalog rows: a name or category that starts with `x-` stays off the member shop. */
export function isStaffOnlyCatalogItem(name: unknown, category: unknown): boolean {
  return /^x-/i.test(String(name ?? '').trim()) || /^x-/i.test(String(category ?? '').trim());
}

/** Lowercase slug SKU. Blank input uses the product name. Spaces and caps become a valid SKU. */
export function sanitizeShopSku(raw: unknown, fallbackName = ''): string {
  const source = String(raw ?? '').trim() || String(fallbackName || '').trim();
  let sku = source.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (sku.length > 40) sku = sku.slice(0, 40).replace(/-+$/g, '');
  if (sku.length < 3) sku = ('item-' + sku).replace(/-+$/g, '').slice(0, 40);
  if (!/^[a-z0-9-]{3,40}$/.test(sku)) {
    throw new CrmError(400, 'bad_sku', 'SKU must be 3–40 chars of a–z, 0–9, and dashes.');
  }
  return sku;
}

function hasOwn(body: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(body, key);
}

function cleanCategory(raw: unknown): string {
  const category = String(raw ?? '').trim();
  if (!category || /(tel|sms):/i.test(category)) throw new CrmError(400, 'bad_category', 'Pick a category.');
  if (category.length > 40) throw new CrmError(400, 'bad_category', 'Keep the category to 40 characters.');
  return category;
}

/** Public member storefront: active items grouped by the stored category, GymDesk names kept. */
async function readCatalog(pool: SqlPool) {
  const rows = await pool.query(
    `select ${CATALOG_COLS} from pro_shop_items where active = true order by sort_order, name`,
  );
  const byCat = new Map<string, ReturnType<typeof presentCatalogItem>[]>();
  for (const row of rows.rows) {
    if (isStaffOnlyCatalogItem(row.name, row.category)) continue;
    if (isSampleItem(row)) continue;
    const item = presentCatalogItem(row);
    const bucket = String(item.category || STOREFRONT_FALLBACK);
    if (!byCat.has(bucket)) byCat.set(bucket, []);
    byCat.get(bucket)!.push(item);
  }
  const extras = [...byCat.keys()].filter(cat => !(STOREFRONT_CATEGORIES as readonly string[]).includes(cat));
  const order = [...STOREFRONT_CATEGORIES, ...extras];
  const groups = order
    .filter(cat => byCat.has(cat))
    .map(cat => ({ category: cat, items: byCat.get(cat)! }));
  const itemCount = groups.reduce((sum, g) => sum + g.items.length, 0);
  return {
    status: 200,
    body: {
      categories: [...STOREFRONT_CATEGORIES, ...extras],
      groups,
      itemCount,
      shippingCents: PRO_SHOP_SHIPPING_CENTS,
      charges: false,
      preview: true,
      // The weapon of the cycle, { category, startsOn }, or null. Read after the items, on the
      // connection they were read on. It never throws, and it never keeps the items back for long.
      cycleWeapon: await cycleWeaponForCatalog(pool),
    },
  };
}

/** Staff inventory list with stock badges and an optional low/out filter. */
async function listInventory(pool: SqlPool, actor: Actor, search: URLSearchParams) {
  if (actor.role !== 'admin' && actor.role !== 'staff') {
    throw new CrmError(403, 'forbidden', 'Staff only.');
  }
  const rows = await pool.query(
    `select ${CATALOG_COLS} from pro_shop_items order by active desc, sort_order, name`,
  );
  const items = rows.rows.map(presentInventoryItem);
  const locationStock = await readLocationStock(pool);
  const costs = await readItemCosts(pool);
  for (const item of items) {
    const id = String(item.id);
    const found = locationStock.get(id);
    if (found) item.locations = found;
    if (costs.has(id)) item.costCents = costs.get(id) ?? null;
  }
  const counts = {
    total: items.length,
    tracked: items.filter(i => i.stockStatus !== null).length,
    low: items.filter(i => i.stockStatus === 'low').length,
    out: items.filter(i => i.stockStatus === 'out').length,
  };
  let filtered = items;
  const filter = search.get('status');
  if (filter === 'low') filtered = items.filter(i => i.stockStatus === 'low');
  else if (filter === 'out') filtered = items.filter(i => i.stockStatus === 'out');
  else if (filter === 'attention') filtered = items.filter(i => i.stockStatus === 'low' || i.stockStatus === 'out');
  return { status: 200, body: { items: filtered, counts, schools: actorSchools(actor), charges: false, preview: true } };
}

function cleanPhotoUrl(raw: unknown): string | null {
  if (raw == null || raw === '') return null;
  const url = String(raw).trim();
  if (!url) return null;
  if (url.length > 500 || !/^https?:\/\//i.test(url) || /(tel|sms):/i.test(url)) {
    throw new CrmError(400, 'bad_photo', 'Photo must be an http(s) URL.');
  }
  return url;
}

function cleanStock(raw: unknown): number | null {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new CrmError(400, 'bad_stock', 'Stock must be a whole number, 0 or more.');
  return n;
}

function cleanCost(raw: unknown): number | null {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new CrmError(400, 'bad_cost', 'Cost (in cents) must be a whole number, or blank.');
  return n;
}

function cleanModes(raw: unknown): string[] {
  const modes = Array.isArray(raw) ? raw.map(m => String(m)) : ['studio_pickup'];
  const unique = [...new Set(modes)];
  if (!unique.length || unique.length > 2 || !unique.every(m => (FULFILLMENT_MODES as readonly string[]).includes(m))) {
    throw new CrmError(400, 'bad_modes', 'Fulfillment must be studio pickup, ship to home, or both.');
  }
  return unique;
}

// A variant is a size string, or { label, color?, size?, rank? } for a swatch / belt.
type Variant = string | { label: string; color?: string; colorName?: string; size?: string; rank?: string };

function cleanShortLabel(raw: unknown, field: string): string | undefined {
  const text = String(raw ?? '').trim();
  if (!text) return undefined;
  if (text.length > 40 || /(tel|sms):/i.test(text)) {
    throw new CrmError(400, 'bad_variants', `A ${field} is too long or has a bad link.`);
  }
  return text;
}

function cleanVariants(raw: unknown): Variant[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new CrmError(400, 'bad_variants', 'Variants must be a list.');
  const out: Variant[] = [];
  for (const v of raw) {
    // Object form. color is a hex swatch for the UI only, so a color typed as a word is its name.
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const label = String((v as Record<string, unknown>).label ?? '').trim();
      if (!label) continue;
      if (label.length > 40 || /(tel|sms):/i.test(label)) throw new CrmError(400, 'bad_variants', 'A variant is too long or has a bad link.');
      const colorRaw = String((v as Record<string, unknown>).color ?? '').trim();
      const color = /^#[0-9a-fA-F]{3,8}$/.test(colorRaw) ? colorRaw : undefined;
      const colorName = cleanShortLabel((v as Record<string, unknown>).colorName, 'color') || (color ? undefined : cleanShortLabel(colorRaw, 'color'));
      const size = cleanShortLabel((v as Record<string, unknown>).size, 'size');
      const rank = cleanShortLabel((v as Record<string, unknown>).rank, 'rank');
      const shaped: { label: string; color?: string; colorName?: string; size?: string; rank?: string } = { label };
      if (color) shaped.color = color;
      if (colorName) shaped.colorName = colorName;
      if (size) shaped.size = size;
      if (rank) shaped.rank = rank;
      out.push(shaped);
      continue;
    }
    const s = String(v).trim();
    if (!s) continue;
    if (s.length > 40 || /(tel|sms):/i.test(s)) throw new CrmError(400, 'bad_variants', 'A variant is too long or has a bad link.');
    out.push(s);
  }
  return out;
}

/** The selectable labels of a variants array (strings pass through; objects give label). */
export function variantLabels(variants: unknown): string[] {
  if (!Array.isArray(variants)) return [];
  return variants.map(v => (v && typeof v === 'object' ? String((v as Record<string, unknown>).label ?? '') : String(v))).filter(Boolean);
}

/**
 * A price that was more than $0.00 and is typed down to $0.00 goes in the log: who, which item, and the
 * old price (owner, December 29, 2026). The register never takes a typed price for a shop item. It
 * reads the price here, so this form is the one place a sale can be made free without a discount rule.
 * The row is written in the transaction of the price change, and only while the discounts switch is on,
 * like every other record of a free sale. It changes nothing about the save itself.
 */
const logsPriceToZero = (pool: Sql, newCents: unknown) => (newCents === 0 ? featureOn(pool, 'shop_discounts') : Promise.resolve(false));
async function logPriceToZero(db: Sql, actor: Actor, before: Array<Record<string, unknown>>, via: 'item' | 'product'): Promise<void> {
  for (const row of before.filter(one => Number(one.price_cents) > 0)) {
    await db.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, detail) values ($1, 'shop_price_zero', 'pro_shop_item', $2, $3::jsonb)`,
      [actor.email, row.id, JSON.stringify({
        sku: row.sku, name: row.name, sizes: variantLabels(row.variants), oldPriceCents: Number(row.price_cents), newPriceCents: 0, via,
      })]);
  }
}

/** Staff add/edit of a catalog item. Validates; never charges; rejects card/phone. */
async function upsertInventoryItem(pool: SqlPool, actor: Actor, body: Record<string, unknown>) {
  rejectUnsafe(body);
  if (actor.role !== 'admin' && actor.role !== 'staff') throw new CrmError(403, 'forbidden', 'Staff only.');

  const name = String(body.name || '').trim();
  if (name.length < 1 || name.length > 80 || /(tel|sms):/i.test(name)) {
    throw new CrmError(400, 'bad_name', 'Add a product name (1–80 characters).');
  }
  const brand = String(body.brand || 'shared').trim().toLowerCase();
  if (!['lvlup', 'goninja', 'shared'].includes(brand)) throw new CrmError(400, 'bad_brand', 'Brand must be lvlup, goninja, or shared.');
  const priceRaw = Number(body.priceCents);
  if (!Number.isInteger(priceRaw) || priceRaw < 0) throw new CrmError(400, 'bad_price', 'Price (in cents) must be a whole number, 0 or more.');
  const hasCost = Object.prototype.hasOwnProperty.call(body, 'costCents');
  const costCents = hasCost ? cleanCost(body.costCents) : null;

  const idRaw = body.id == null || body.id === '' ? null : String(body.id);
  if (idRaw) {
    assertUuid(idRaw);
    const found = await pool.query(`select ${CATALOG_COLS} from pro_shop_items where id = $1`, [idRaw]);
    if (!found.rows[0]) throw new CrmError(404, 'not_found', 'Not found.');
    const prior = found.rows[0] as Record<string, unknown>;
    const category = hasOwn(body, 'category') && String(body.category ?? '').trim()
      ? cleanCategory(body.category)
      : String(prior.category || '');
    if (!category) throw new CrmError(400, 'bad_category', 'Pick a category.');
    const description = hasOwn(body, 'description')
      ? String(body.description || name).trim()
      : String(prior.description || name).trim();
    if (description.length < 1 || description.length > 400 || /(tel|sms):/i.test(description)) {
      throw new CrmError(400, 'bad_description', 'Add a short description (1–400 characters).');
    }
    const modes = hasOwn(body, 'fulfillmentModes') || hasOwn(body, 'fulfillment_modes')
      ? cleanModes(body.fulfillmentModes ?? body.fulfillment_modes)
      : (Array.isArray(prior.fulfillment_modes) ? (prior.fulfillment_modes as string[]) : ['studio_pickup']);
    const variants = hasOwn(body, 'variants')
      ? cleanVariants(body.variants)
      : (Array.isArray(prior.variants) ? prior.variants : []);
    const photoUrl = hasOwn(body, 'photoUrl') || hasOwn(body, 'photo_url')
      ? cleanPhotoUrl(body.photoUrl ?? body.photo_url)
      : ((prior.photo_url as string | null) ?? null);
    const lowStockAt = hasOwn(body, 'lowStockAt')
      ? (body.lowStockAt == null || body.lowStockAt === '' ? 5 : cleanStock(body.lowStockAt))
      : (prior.low_stock_at == null ? 5 : Number(prior.low_stock_at));
    const active = hasOwn(body, 'active') ? body.active !== false : prior.active !== false;
    const productGroup = hasOwn(body, 'productGroup') ? cleanGroup(body.productGroup) : ((prior.product_group as string | null) ?? null);
    // Stock is left alone. An open form holds an old count, and saving it would undo sales made since.
    const params: unknown[] = [idRaw, name, brand, category, description, priceRaw, modes, JSON.stringify(variants), photoUrl, lowStockAt, active, productGroup];
    if (hasCost) params.push(costCents);
    const change = (db: Sql) => db.query(
      `update pro_shop_items set
         name = $2, brand = $3, category = $4, description = $5, price_cents = $6,
         fulfillment_modes = $7::text[], variants = $8::jsonb, photo_url = $9,
         low_stock_at = $10, active = $11, product_group = $12${hasCost ? ', cost_cents = $13' : ''}
       where id = $1
       returning ${CATALOG_COLS}`,
      params,
    );
    // The switch is read before the transaction, so a failed read can never spoil the save.
    const logZero = await logsPriceToZero(pool, priceRaw);
    let updated;
    try {
      // A price that goes to $0.00 is saved together with its line in the log. Any other save is the one statement it was.
      updated = logZero
        ? await withTx(pool, async (client) => {
          const before = (await client.query(`select id, sku, name, variants, price_cents from pro_shop_items where id = $1 for update`, [idRaw])).rows;
          const saved = await change(client);
          if (saved.rows[0]) await logPriceToZero(client, actor, before, 'item');
          return saved;
        })
        : await change(pool);
    } catch (err) {
      if (hasCost && missingSchema(err, 'cost_cents')) {
        throw new CrmError(503, 'migration_required', 'Saving a cost is not set up yet. Nothing was changed.');
      }
      throw err;
    }
    if (!updated.rows[0]) throw new CrmError(404, 'not_found', 'Not found.');
    const item = presentInventoryItem(updated.rows[0]);
    item.locations = (await readLocationStock(pool, [idRaw])).get(idRaw) || [];
    item.costCents = hasCost ? costCents : (await readItemCosts(pool, [idRaw])).get(idRaw) ?? null;
    return { status: 200, body: { item, charges: false, preview: true } };
  }

  const created = await insertItem(pool, {
    sku: String(body.sku ?? '').trim(),
    name,
    brand,
    category: cleanCategory(body.category),
    description: cleanDescription(body.description, name),
    priceCents: priceRaw,
    modes: cleanModes(body.fulfillmentModes),
    variants: cleanVariants(body.variants),
    photoUrl: cleanPhotoUrl(body.photoUrl ?? body.photo_url),
    stockQty: cleanStock(body.stockQty ?? body.stock_qty),
    lowStockAt: body.lowStockAt == null || body.lowStockAt === '' ? 5 : cleanStock(body.lowStockAt),
    productGroup: cleanGroup(body.productGroup),
    costCents,
  });
  return { status: 201, body: { item: created, charges: false, preview: true } };
}

type NewItem = {
  /** What staff typed. Blank makes one from the name. */
  sku: string;
  name: string;
  brand: string;
  category: string;
  description: string;
  priceCents: number;
  modes: string[];
  variants: Variant[];
  photoUrl: string | null;
  stockQty: number | null;
  lowStockAt: number | null;
  productGroup: string | null;
  costCents: number | null;
};

const SKU_TRIES = 200;

/** Add one catalog row. A made-up SKU that is taken gets a number. A typed one is refused. */
async function insertItem(db: Sql, item: NewItem) {
  const first = sanitizeShopSku(item.sku, item.name);
  for (let n = 1; n <= SKU_TRIES; n += 1) {
    const sku = n === 1 ? first : first.slice(0, 39 - String(n).length).replace(/-+$/g, '') + '-' + n;
    const params: unknown[] = [sku, item.name, item.brand, item.category, item.description, item.priceCents, item.modes,
      JSON.stringify(item.variants), item.photoUrl, item.stockQty, item.lowStockAt, item.productGroup];
    if (item.costCents != null) params.push(item.costCents);
    let inserted;
    try {
      inserted = await db.query(
        `insert into pro_shop_items
           (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, photo_url, stock_qty, low_stock_at, product_group${item.costCents != null ? ', cost_cents' : ''}, active, sort_order)
         values ($1,$2,$3,$4,$5,$6,$7::text[],$8::jsonb,$9,$10,$11,$12${item.costCents != null ? ',$13' : ''},true,
                 coalesce((select max(sort_order) + 1 from pro_shop_items), 0))
         on conflict (sku) do nothing
         returning ${CATALOG_COLS}`,
        params,
      );
    } catch (err) {
      if (missingSchema(err, 'cost_cents')) {
        throw new CrmError(503, 'migration_required', 'Saving a cost is not set up yet. Nothing was changed.');
      }
      throw err;
    }
    if (inserted.rows[0]) {
      const created = presentInventoryItem(inserted.rows[0]);
      created.costCents = item.costCents;
      return created;
    }
    if (item.sku) throw new CrmError(409, 'sku_taken', `Another item already uses the SKU ${sku}. Type a different one, or leave it blank.`);
  }
  throw new CrmError(409, 'sku_taken', 'Type a SKU for this item.');
}

function cleanDescription(raw: unknown, name: string): string {
  const description = String(raw || name).trim();
  if (description.length < 1 || description.length > 400 || /(tel|sms):/i.test(description)) {
    throw new CrmError(400, 'bad_description', 'Add a short description (1–400 characters).');
  }
  return description;
}

/** The card a row belongs to. Blank groups it by its name. */
function cleanGroup(raw: unknown): string | null {
  const group = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!group) return null;
  if (group.length > 80 || /(tel|sms):/i.test(group)) throw new CrmError(400, 'bad_group', 'Keep the card name to 80 characters.');
  return group;
}

/**
 * One save for a whole product: change what its sizes share, and add new sizes, all or
 * nothing. Each size stays its own row with its own stock. Stock is not changed here.
 */
async function saveGroup(pool: SqlPool, actor: Actor, body: Record<string, unknown>) {
  rejectUnsafe(body);
  assertStaff(actor);
  const ids = [...new Set(Array.isArray(body.ids) ? body.ids.map(id => String(id).toLowerCase()) : [])];
  ids.forEach(id => assertUuid(id));
  const shared = (body.shared && typeof body.shared === 'object' ? body.shared : {}) as Record<string, unknown>;
  const sizes = Array.isArray(body.sizes) ? body.sizes as Array<Record<string, unknown>> : [];
  if (ids.length > 200 || sizes.length > 60) throw new CrmError(400, 'too_many', 'That is too many sizes for one save.');

  const set: Array<[string, unknown]> = [];
  if (hasOwn(shared, 'name')) {
    const name = String(shared.name || '').trim();
    if (!name || name.length > 80 || /(tel|sms):/i.test(name)) throw new CrmError(400, 'bad_name', 'Add a product name (1–80 characters).');
    set.push(['name', name]);
  }
  if (hasOwn(shared, 'brand')) {
    const brand = String(shared.brand || '').trim().toLowerCase();
    if (!['lvlup', 'goninja', 'shared'].includes(brand)) throw new CrmError(400, 'bad_brand', 'Brand must be lvlup, goninja, or shared.');
    set.push(['brand', brand]);
  }
  if (hasOwn(shared, 'category')) set.push(['category', cleanCategory(shared.category)]);
  if (hasOwn(shared, 'description')) set.push(['description', cleanDescription(shared.description, String(shared.name || 'Item'))]);
  if (hasOwn(shared, 'photoUrl')) set.push(['photo_url', cleanPhotoUrl(shared.photoUrl)]);
  if (hasOwn(shared, 'priceCents')) {
    const price = Number(shared.priceCents);
    if (!Number.isInteger(price) || price < 0) throw new CrmError(400, 'bad_price', 'Price (in cents) must be a whole number, 0 or more.');
    set.push(['price_cents', price]);
  }
  if (hasOwn(shared, 'costCents')) set.push(['cost_cents', cleanCost(shared.costCents)]);
  if (hasOwn(shared, 'lowStockAt')) set.push(['low_stock_at', cleanStock(shared.lowStockAt) ?? 5]);
  if (hasOwn(shared, 'active')) set.push(['active', shared.active !== false]);
  if (!set.length && !sizes.length) throw new CrmError(400, 'nothing_to_save', 'Nothing was changed.');
  // Read before the transaction, so a failed read can never spoil the save.
  const logZero = await logsPriceToZero(pool, set.find(([column]) => column === 'price_cents')?.[1]);

  return withTx(pool, async (client) => {
    let first: Record<string, unknown> | undefined;
    if (ids.length) {
      const found = (await client.query(
        `select ${CATALOG_COLS} from pro_shop_items where id = any($1::uuid[]) order by id for update`,
        [ids],
      )).rows;
      if (found.length !== ids.length) throw new CrmError(404, 'not_found', 'One of those sizes was not found. Refresh the page.');
      const prices = new Set(found.map(row => Number(row.price_cents)));
      if (prices.size > 1 && !hasOwn(shared, 'priceCents') && sizes.some(size => size.priceCents == null)) {
        throw new CrmError(400, 'price_needed', 'The sizes of this product have different prices. Type a price for the new sizes. Nothing was saved.');
      }
      if (set.length) {
        const renamed = set.some(([column]) => column === 'name');
        await client.query(
          `update pro_shop_items set ${set.map(([column], index) => `${column} = $${index + 2}`).join(', ')}
             ${renamed ? ', product_group = null' : ''}
           where id = any($1::uuid[])`,
          [ids, ...set.map(([, value]) => value)],
        );
        // `found` holds the prices from before the change, read under the lock of this transaction.
        if (logZero) await logPriceToZero(client, actor, found, 'product');
      }
      first = (await client.query(`select ${CATALOG_COLS} from pro_shop_items where id = $1`, [ids[0]])).rows[0];
    }
    const value = (column: string) => set.find(([name]) => name === column)?.[1] ?? first?.[column];
    const name = String(value('name') || '');
    const added: string[] = [];
    for (const size of sizes) {
      const label = String(size.label ?? '').trim();
      if (!label) throw new CrmError(400, 'bad_variants', 'Type a size or color for each one.');
      if (!name) throw new CrmError(400, 'bad_name', 'Add a product name (1–80 characters).');
      const price = Number(size.priceCents ?? value('price_cents') ?? NaN);
      if (!Number.isInteger(price) || price < 0) throw new CrmError(400, 'bad_price', 'Price (in cents) must be a whole number, 0 or more.');
      const item = await insertItem(client, {
        sku: '',
        name,
        brand: String(value('brand') || 'shared'),
        category: cleanCategory(value('category')),
        description: cleanDescription(value('description'), name),
        priceCents: price,
        modes: Array.isArray(first?.fulfillment_modes) ? first.fulfillment_modes as string[] : ['studio_pickup'],
        variants: cleanVariants([size]),
        photoUrl: cleanPhotoUrl(value('photo_url')),
        // Starts at none, so a sale before the first count goes on Orders. Gift cards are not counted.
        stockQty: value('category') === 'Gift Cards' ? null : 0,
        lowStockAt: Number(value('low_stock_at') ?? 5),
        productGroup: (first && !set.some(([column]) => column === 'name') ? first.product_group as string | null : null) ?? null,
        costCents: (set.find(([column]) => column === 'cost_cents')?.[1] as number | null | undefined) ?? null,
      });
      added.push(String(item.id));
    }
    const all = [...ids, ...added];
    const rows = (await client.query(
      `select ${CATALOG_COLS}, cost_cents from pro_shop_items where id = any($1::uuid[]) order by sort_order, name`,
      [all],
    )).rows;
    const stock = await readLocationStock(client, all);
    return {
      status: 200,
      body: { items: rows.map(row => ({ ...presentInventoryItem(row), locations: stock.get(String(row.id)) || [] })), charges: false },
    };
  });
}

/**
 * GymDesk catalog import, for admins. Adds products that are not here yet, keyed on the
 * GymDesk product id. Items already here keep their edits unless `overwrite` is true. Pass `categories` (already-fetched
 * HTML). A live fetch of the public store is dev-only and gated by
 * SHOP_IMPORT_LIVE_FETCH='1' (default off). It never charges and never takes a card.
 */
async function runShopImport(pool: SqlPool, actor: Actor, body: Record<string, unknown>, env: ProShopEnv) {
  rejectUnsafe(body);
  if (actor.role !== 'admin') throw new CrmError(403, 'forbidden', 'Only an admin can import the catalog.');
  const markMissingInactive = body.markMissingInactive === true;
  const overwrite = body.overwrite === true;

  if (Array.isArray(body.categories) && body.categories.length) {
    const categories: ShopImportCategoryInput[] = [];
    for (const raw of body.categories) {
      const c = raw as Record<string, unknown>;
      const gymdeskCategoryId = String(c.gymdeskCategoryId || '').trim();
      const html = typeof c.html === 'string' ? c.html : '';
      if (!/^[0-9]{1,18}$/.test(gymdeskCategoryId) || !html) {
        throw new CrmError(400, 'bad_category_input', 'Each category needs a numeric GymDesk id and its page HTML.');
      }
      const category = c.category == null || c.category === '' ? undefined : String(c.category) as MemberCategory;
      categories.push({ gymdeskCategoryId, html, category });
    }
    const summary = await importShopCatalog(pool, { categories, markMissingInactive, overwrite });
    return { status: 200, body: { ...summary, charges: false, preview: true } };
  }

  if (body.fetchLive === true) {
    if (env.SHOP_IMPORT_LIVE_FETCH !== '1') {
      throw new CrmError(409, 'live_fetch_disabled', 'Live store fetch is off. Send the category HTML, or enable SHOP_IMPORT_LIVE_FETCH for a dev run.');
    }
    const ids = Array.isArray(body.gymdeskCategoryIds)
      ? body.gymdeskCategoryIds.map(id => String(id)).filter(id => /^[0-9]{1,18}$/.test(id))
      : undefined;
    const summary = await fetchShopCatalog(pool, { gymdeskCategoryIds: ids, markMissingInactive, overwrite });
    return { status: 200, body: { ...summary, charges: false, preview: true } };
  }

  throw new CrmError(400, 'no_input', 'Send category HTML to import, or fetchLive for a gated dev run.');
}

function cleanMoveNote(raw: unknown): string | null {
  if (raw == null || String(raw).trim() === '') return null;
  const note = String(raw).trim();
  if (note.length > 200 || /(tel|sms):/i.test(note)) {
    throw new CrmError(400, 'bad_note', 'The note is too long or has a bad link.');
  }
  return note;
}

function cleanMoveVariant(raw: unknown): string | null {
  if (raw == null || String(raw).trim() === '') return null;
  const variant = String(raw).trim();
  if (variant.length > 80 || /(tel|sms):/i.test(variant)) {
    throw new CrmError(400, 'bad_variant', 'That variant is too long or has a bad link.');
  }
  return variant;
}

/**
 * Staff stock move, or a shelf count with reason 'count'. The item is locked before its
 * count is read, so a sale at another register is never written over. A transfer needs
 * access to both schools. Never charges.
 */
async function adjustInventory(pool: SqlPool, actor: Actor, body: Record<string, unknown>) {
  rejectUnsafe(body);
  assertStaff(actor);
  const itemId = String(body.itemId || '').toLowerCase();
  assertUuid(itemId);
  const note = cleanMoveNote(body.note);
  const variant = cleanMoveVariant(body.variant);
  const reason = String(body.reason || '');
  const locationId = String(body.locationId || '');
  const toLocationId = body.toLocationId == null || body.toLocationId === '' ? undefined : String(body.toLocationId);
  for (const school of toLocationId && reason === 'transfer' ? [locationId, toLocationId] : [locationId]) {
    if (LOCATION_NAMES[school] && !canSeeLocation(actor, school)) {
      throw new CrmError(403, 'forbidden', `You can change stock at your own schools only, not ${LOCATION_NAMES[school]}.`);
    }
  }

  try {
    return await withTx(pool, async (client) => {
      const book = (await lockStock(client, [itemId])).get(itemId);
      if (!book) throw new CrmError(404, 'not_found', 'Not found.');
      const applied = reason === 'count'
        ? applyStockCount(book, locationId, body.counted == null || body.counted === '' ? NaN : Number(body.counted))
        : applyStockMove(book, {
          reason,
          locationId,
          toLocationId,
          qty: body.qty == null || body.qty === '' ? undefined : Number(body.qty),
          delta: body.delta == null || body.delta === '' ? undefined : Number(body.delta),
        });
      if (applied.skipped) {
        return {
          status: 200,
          body: { skipped: true as const, charged: false as const, persisted: false as const, reason: 'untracked' },
        };
      }
      await saveStock(client, itemId, book, applied, { actorEmail: actor.email, note, variant });
      return {
        status: 200,
        body: {
          charged: false as const,
          persisted: true as const,
          stockQty: applied.stockQty,
          locations: applied.locations,
          moves: applied.ledger,
        },
      };
    });
  } catch (err) {
    if (missingSchema(err, 'pro_shop_stock_moves')) {
      throw new CrmError(503, 'migration_required', 'Stock at each school is not set up yet. Nothing was changed.');
    }
    throw err;
  }
}

export async function handleShop(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: ProShopEnv;
}): Promise<{ status: number; body: unknown }> {
  const { method, parts, search, actor, body, pool, env } = input;
  // Public member storefront read.
  if (method === 'GET' && parts[1] === 'shop' && parts[2] === 'catalog') return readCatalog(pool);
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (parts[1] === 'shop' && parts[2] === 'inventory') {
    if (method === 'GET') return listInventory(pool, actor, search);
    if (method === 'POST' && parts[3] === 'adjust') return adjustInventory(pool, actor, body);
    if (method === 'POST' && parts[3] === 'group') return saveGroup(pool, actor, body);
    if (method === 'POST') return upsertInventoryItem(pool, actor, body);
  }
  if (parts[1] === 'platform' && parts[2] === 'shop' && parts[3] === 'import' && method === 'POST') {
    return runShopImport(pool, actor, body, env);
  }
  return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
}

export async function handleProShop(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: ProShopEnv & RefundEnv & ReportEnv;
  followUp?: FollowUpDeps;
}): Promise<{ status: number; body: unknown }> {
  const { method, parts, search, actor, body, pool, env } = input;
  if (method === 'GET' && parts[2] === 'items') return listItems(pool);
  // followUp is the mail service: an order from the members app that staff mark ready emails the family.
  if (isAdpOrderPath(method, parts)) return handleAdpOrders({ method, parts, search, actor, body, pool });
  if (isDeskPath(method, parts)) { await adpDeskGuard(pool, method, parts, body, actor); return adpDeskMarks(pool, await handleDesk({ method, parts, search, actor, body, pool, followUp: input.followUp })); }
  if (isSaleStockPath(method, parts)) return handleSaleStock({ method, actor, body, pool, search, env });
  if (isSalesPath(method, parts)) return handleSales({ method, parts, search, actor, body, pool, env, followUp: input.followUp });
  if (isCustomPath(method, parts)) return handleCustom({ method, parts, actor: assertShopStaff(actor), body, pool });
  if (isPicksPath(method, parts)) return handlePicks({ method, actor: assertShopStaff(actor), body, pool });
  if (isFreeSalePath(method, parts)) return handleFreeSale({ method, parts, actor, body, pool, followUp: input.followUp });
  if (isDiscountPath(method, parts)) return handleDiscounts({ method, parts, search, actor, body, pool });
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (method === 'GET' && parts[2] === 'board' && parts.length === 3) return readBoard(pool, actor, search);
  if (method === 'GET' && parts[2] === 'orders' && parts.length === 3) return listOrders(pool, actor, search);
  if (method === 'POST' && parts[2] === 'orders' && parts.length === 3) return createOrder(pool, actor, body, env);
  if (method === 'PATCH' && parts[2] === 'orders' && parts[4] === 'lines' && parts[6] === 'backorder') {
    return patchLineBackorder(pool, actor, parts[3], parts[5], body);
  }
  if (method === 'PATCH' && parts[2] === 'orders' && parts[4] === 'fulfillment') {
    return patchFulfillment(pool, actor, parts[3], body);
  }
  return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
}
