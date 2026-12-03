/**
 * Pro Shop backorder & fulfillment board (net-new). DB-free and network-free.
 *
 * Two halves:
 *   - PURE cores: the studio-pickup transition graph (canTransition / undoTarget /
 *     availableActions), the DERIVED order status (deriveOrderStatus: all-ready,
 *     all-backordered, mixed => partially_ready), and the status labels. No DB.
 *   - The HANDLER (handleProShop) over an in-memory Postgres mock: every legal
 *     board transition and a rejected illegal one, per-line backorder set/clear
 *     driving the derived status, the board read (per-status counts + status
 *     filter + location scope), a card/phone payload refused, and the
 *     preview/charged invariants never touched. The charge gate stays OFF, so no
 *     write ever carries charged=true and nothing here ever reaches a gateway.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  handleProShop,
  canTransition,
  undoTarget,
  availableActions,
  deriveOrderStatus,
  orderStatusLabel,
  nextFulfillmentStatus,
  isProShopPath,
  type ProShopEnv,
} from '../src/pro-shop.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const GATE_OFF: ProShopEnv = { BILLING_CHARGES_ENABLED: '0' };

function adminActor(): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function staffActor(locationIds: string[]): Actor {
  return { role: 'staff', email: 'desk@lvlupma.com', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
function familyActor(familyId: string): Actor {
  return { role: 'guardian', email: 'parent@example.com', locationIds: [], familyIds: [familyId], memberId: null, canFinance: false, exp: 9999999999 };
}

// ===========================================================================
// Part A — pure cores (no DB)
// ===========================================================================

test('pickup transition graph: board moves and undo edges, illegal ones rejected', () => {
  // Needs fulfilling (ordered) ⇄ backorder ⇄ ready_for_pickup → picked_up, with undo.
  assert.equal(canTransition('studio_pickup', 'ordered', 'ready_for_pickup'), true);
  assert.equal(canTransition('studio_pickup', 'ordered', 'backorder'), true);
  assert.equal(canTransition('studio_pickup', 'backorder', 'ordered'), true);
  assert.equal(canTransition('studio_pickup', 'backorder', 'ready_for_pickup'), true);
  assert.equal(canTransition('studio_pickup', 'ready_for_pickup', 'picked_up'), true);
  assert.equal(canTransition('studio_pickup', 'ready_for_pickup', 'ordered'), true); // undo
  assert.equal(canTransition('studio_pickup', 'picked_up', 'ready_for_pickup'), true); // undo
  // partially_ready is a valid SOURCE (derived) but the board never hand-sets it.
  assert.equal(canTransition('studio_pickup', 'partially_ready', 'ready_for_pickup'), true);
  assert.equal(canTransition('studio_pickup', 'ordered', 'partially_ready'), false);
  // Skips and nonsense are rejected.
  assert.equal(canTransition('studio_pickup', 'ordered', 'picked_up'), false);
  assert.equal(canTransition('studio_pickup', 'picked_up', 'ordered'), false);
  assert.equal(canTransition('studio_pickup', 'backorder', 'picked_up'), false);
});

test('ship-to-home stays strictly linear, one step forward, no undo', () => {
  assert.equal(canTransition('ship_to_home', 'ordered', 'packed'), true);
  assert.equal(canTransition('ship_to_home', 'packed', 'shipped'), true);
  assert.equal(canTransition('ship_to_home', 'shipped', 'delivered'), true);
  assert.equal(canTransition('ship_to_home', 'ordered', 'shipped'), false); // skip
  assert.equal(canTransition('ship_to_home', 'shipped', 'packed'), false);  // backward
  assert.equal(canTransition('ship_to_home', 'ordered', 'backorder'), false); // pickup-only status
  assert.equal(undoTarget('ship_to_home', 'shipped'), null);
});

test('undoTarget walks the pickup ladder back one step, else null', () => {
  assert.equal(undoTarget('studio_pickup', 'picked_up'), 'ready_for_pickup');
  assert.equal(undoTarget('studio_pickup', 'ready_for_pickup'), 'ordered');
  assert.equal(undoTarget('studio_pickup', 'ordered'), null);
  assert.equal(undoTarget('studio_pickup', 'backorder'), null);
});

test('availableActions surfaces the right board buttons with labels', () => {
  assert.deepEqual(availableActions('studio_pickup', 'ordered').map(a => a.action), ['mark_ready', 'move_to_backorder']);
  assert.deepEqual(availableActions('studio_pickup', 'backorder').map(a => a.label), ['Back in stock → ready', 'Back to queue']);
  assert.deepEqual(availableActions('studio_pickup', 'partially_ready').map(a => a.action), ['mark_ready', 'move_to_backorder', 'back_to_queue']);
  assert.deepEqual(availableActions('studio_pickup', 'ready_for_pickup').map(a => a.label), ['Mark picked up', 'Undo']);
  assert.deepEqual(availableActions('studio_pickup', 'picked_up').map(a => a.label), ['Undo']);
  assert.deepEqual(availableActions('ship_to_home', 'ordered').map(a => a.target), ['packed']);
});

test('deriveOrderStatus: all-ready, all-backordered, and mixed', () => {
  assert.equal(deriveOrderStatus([{ backordered: false }, { backordered: false }], 'ordered'), 'ordered');
  assert.equal(deriveOrderStatus([{ backordered: true }, { backordered: true }], 'ordered'), 'backorder');
  assert.equal(deriveOrderStatus([{ backordered: true }, { backordered: false }], 'ordered'), 'partially_ready');
  // Clearing the last hold returns a held order to the queue (Needs fulfilling).
  assert.equal(deriveOrderStatus([{ backordered: false }], 'backorder'), 'ordered');
  assert.equal(deriveOrderStatus([{ backordered: true }], 'partially_ready'), 'backorder');
  // A ready / picked-up order is past the stock stage — left alone.
  assert.equal(deriveOrderStatus([{ backordered: true }], 'ready_for_pickup'), 'ready_for_pickup');
  assert.equal(deriveOrderStatus([{ backordered: true }], 'picked_up'), 'picked_up');
  assert.equal(deriveOrderStatus([], 'ordered'), 'ordered');
});

test('status labels: Needs fulfilling / Backorder / Partially ready; ship Ordered unchanged', () => {
  const pickup = (fulfillmentStatus: string) =>
    orderStatusLabel({ fulfillmentMethod: 'studio_pickup', fulfillmentStatus, pickupLocationId: 'waunakee' });
  assert.equal(pickup('ordered'), 'Needs fulfilling · Waunakee');
  assert.equal(pickup('backorder'), 'Backorder · Waunakee');
  assert.equal(pickup('partially_ready'), 'Partially ready · Waunakee');
  assert.equal(pickup('ready_for_pickup'), 'Ready for pickup at Waunakee');
  assert.equal(pickup('picked_up'), 'Picked up at Waunakee');
  assert.equal(orderStatusLabel({ fulfillmentMethod: 'ship_to_home', fulfillmentStatus: 'ordered' }), 'Ordered');
  // The happy-path linear next stays sensible for the primary button.
  assert.equal(nextFulfillmentStatus('studio_pickup', 'ordered'), 'ready_for_pickup');
});

test('isProShopPath admits the board and the line-backorder routes', () => {
  assert.equal(isProShopPath('GET', ['v1', 'pro-shop', 'board']), true);
  assert.equal(isProShopPath('PATCH', ['v1', 'pro-shop', 'orders', 'o1', 'lines', 'l1', 'backorder']), true);
  assert.equal(isProShopPath('PATCH', ['v1', 'pro-shop', 'orders', 'o1', 'fulfillment']), true);
  assert.equal(isProShopPath('GET', ['v1', 'pro-shop', 'orders']), true);
  assert.equal(isProShopPath('PATCH', ['v1', 'pro-shop', 'orders', 'o1', 'lines', 'l1']), false);
});

// ===========================================================================
// Part B — handler over an in-memory Postgres mock
// ===========================================================================

type MockLine = { id: string; backordered: boolean; sku?: string; qty?: number };
type MockOrder = {
  id: string;
  family_id: string;
  member_id: string;
  location_id: string;
  fulfillment_method: 'studio_pickup' | 'ship_to_home';
  pickup_location_id: string | null;
  fulfillment_status: string;
  tracking_number: string | null;
  charged: boolean;
  preview: boolean;
  seq: number;
  lines: MockLine[];
  events: Array<Record<string, unknown>>;
};

const UUID = '00000000-0000-4000-8000-000000000000';
function uuid(n: number) {
  return '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
}

/**
 * In-memory Postgres mock for the pro-shop orders/lines/events. Records every SQL
 * string. The DB trigger is NOT simulated — the handler guards illegal manual
 * transitions in code before any write, and the mock asserts nothing was written.
 */
function makeMock() {
  const orders = new Map<string, MockOrder>();
  const seenSql: string[] = [];
  let seq = 0;
  const empty = { rows: [] as Record<string, unknown>[], rowCount: 0 };

  function addOrder(o: Partial<MockOrder> & { id: string; location_id: string }) {
    const order: MockOrder = {
      family_id: UUID,
      member_id: UUID,
      pickup_location_id: o.location_id,
      fulfillment_method: 'studio_pickup',
      fulfillment_status: 'ordered',
      tracking_number: null,
      charged: false,
      preview: true,
      seq: ++seq,
      lines: [],
      events: [],
      ...o,
    } as MockOrder;
    orders.set(order.id, order);
    return order;
  }

  function orderRow(o: MockOrder) {
    const latest = [...o.events].reverse().find(e => e.note != null);
    return {
      id: o.id,
      family_id: o.family_id,
      member_id: o.member_id,
      location_id: o.location_id,
      fulfillment_method: o.fulfillment_method,
      pickup_location_id: o.pickup_location_id,
      shipping_address: null,
      shipping_cents: 0,
      tracking_number: o.tracking_number,
      fulfillment_status: o.fulfillment_status,
      subtotal_cents: 5500,
      total_cents: 5500,
      charged: false,
      preview: true,
      created_at: '2026-12-02T00:00:00Z',
      latest_note: latest ? latest.note : null,
      lines: o.lines.map(l => ({
        id: l.id,
        sku: l.sku ?? 'uniform-dobok',
        name: 'Uniform',
        variant: null,
        qty: l.qty ?? 1,
        unitPriceCents: 5500,
        lineCents: 5500,
        backordered: !!l.backordered,
      })),
    };
  }

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase();
    if (q.trim() === 'begin' || q.trim() === 'commit' || q.trim() === 'rollback') return empty;

    // loadOrder: single order by id.
    if (q.includes('from pro_shop_orders o') && q.includes('where o.id = $1') && q.includes('group by o.id')) {
      const o = orders.get(String(params[0]));
      return o ? { rows: [orderRow(o)], rowCount: 1 } : empty;
    }
    // Board counts (ignores status filter).
    if (q.includes('count(*)::int as n') && q.includes('group by o.fulfillment_status')) {
      const filtered = applyScope([...orders.values()], params);
      const byStatus = new Map<string, number>();
      for (const o of filtered) byStatus.set(o.fulfillment_status, (byStatus.get(o.fulfillment_status) || 0) + 1);
      return { rows: [...byStatus].map(([status, n]) => ({ status, n })), rowCount: byStatus.size };
    }
    // Board / list: multi-row ORDER_SQL with scope (+ optional status) and order-by.
    if (q.includes('from pro_shop_orders o') && q.includes('order by o.created_at desc')) {
      let filtered = applyScope([...orders.values()], params);
      const statusParam = params.find(p => typeof p === 'string' && ['ordered', 'backorder', 'partially_ready', 'ready_for_pickup', 'picked_up', 'packed', 'shipped', 'delivered'].includes(p));
      if (statusParam) filtered = filtered.filter(o => o.fulfillment_status === statusParam);
      filtered.sort((a, b) => b.seq - a.seq);
      return { rows: filtered.map(orderRow), rowCount: filtered.length };
    }
    // Status / tracking update (fulfillment patch).
    if (q.includes('update pro_shop_orders') && q.includes('tracking_number = case')) {
      const o = orders.get(String(params[0]));
      if (o) {
        o.fulfillment_status = String(params[1]);
        if (params[2] != null) o.tracking_number = String(params[2]);
      }
      return empty;
    }
    // Derived order-status update (line-backorder path).
    if (q.includes('update pro_shop_orders set fulfillment_status = $2 where id = $1')) {
      const o = orders.get(String(params[0]));
      if (o) o.fulfillment_status = String(params[1]);
      return empty;
    }
    // Per-line backorder flag.
    if (q.includes('update pro_shop_order_lines set backordered')) {
      const o = orders.get(String(params[2]));
      const line = o?.lines.find(l => l.id === String(params[0]));
      if (line) line.backordered = Boolean(params[1]);
      return empty;
    }
    // Event log.
    if (q.includes('insert into pro_shop_order_events')) {
      const o = orders.get(String(params[0]));
      if (o) {
        o.events.push({
          order_id: params[0], line_id: params[1], event_type: params[2],
          from_status: params[3], to_status: params[4], note: params[5], actor_email: params[6],
        });
      }
      return empty;
    }
    throw new Error('unexpected sql: ' + sql);
  };

  // Decode the scope params the handler builds (location array, a single school, a method).
  function applyScope(list: MockOrder[], params: unknown[]) {
    let out = list;
    for (const p of params) {
      if (Array.isArray(p)) {
        const arr = p as string[];
        out = out.filter(o => arr.includes(o.location_id) || (o.pickup_location_id != null && arr.includes(o.pickup_location_id)));
      } else if (p === 'studio_pickup' || p === 'ship_to_home') {
        out = out.filter(o => o.fulfillment_method === p);
      } else if (typeof p === 'string' && ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'].includes(p)) {
        out = out.filter(o => o.pickup_location_id === p || (o.fulfillment_method === 'ship_to_home' && o.location_id === p));
      }
    }
    return out;
  }

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, orders, seenSql, addOrder };
}

function patch(pool: SqlPool, actor: Actor, id: string, body: Record<string, unknown>) {
  return handleProShop({
    method: 'PATCH', parts: ['v1', 'pro-shop', 'orders', id, 'fulfillment'],
    search: new URLSearchParams(), actor, body, pool, env: GATE_OFF,
  });
}
function patchLine(pool: SqlPool, actor: Actor, id: string, lineId: string, body: Record<string, unknown>) {
  return handleProShop({
    method: 'PATCH', parts: ['v1', 'pro-shop', 'orders', id, 'lines', lineId, 'backorder'],
    search: new URLSearchParams(), actor, body, pool, env: GATE_OFF,
  });
}
function board(pool: SqlPool, actor: Actor, qs = '') {
  return handleProShop({
    method: 'GET', parts: ['v1', 'pro-shop', 'board'],
    search: new URLSearchParams(qs), actor, body: {}, pool, env: GATE_OFF,
  });
}

test('every legal pickup transition walks ordered → ready → picked_up with undo', async () => {
  const mock = makeMock();
  const id = uuid(1);
  mock.addOrder({ id, location_id: 'waunakee', lines: [{ id: uuid(100), backordered: false }] });
  const staff = staffActor(['waunakee']);

  const ready = await patch(mock.pool, staff, id, { action: 'mark_ready' });
  assert.equal(ready.status, 200);
  assert.equal((ready.body as any).fulfillmentStatus, 'ready_for_pickup');
  assert.equal((ready.body as any).charged, false);
  assert.equal((ready.body as any).preview, true);

  const pickedUp = await patch(mock.pool, staff, id, { action: 'mark_picked_up' });
  assert.equal((pickedUp.body as any).fulfillmentStatus, 'picked_up');

  const undo1 = await patch(mock.pool, staff, id, { action: 'undo' });
  assert.equal((undo1.body as any).fulfillmentStatus, 'ready_for_pickup');
  const undo2 = await patch(mock.pool, staff, id, { action: 'undo' });
  assert.equal((undo2.body as any).fulfillmentStatus, 'ordered');
});

test('backorder round-trip: ordered → backorder → back in stock → ready', async () => {
  const mock = makeMock();
  const id = uuid(2);
  mock.addOrder({ id, location_id: 'verona', lines: [{ id: uuid(200), backordered: false }] });
  const staff = staffActor(['verona']);

  const held = await patch(mock.pool, staff, id, { action: 'move_to_backorder', note: 'Waiting on size AM' });
  assert.equal((held.body as any).fulfillmentStatus, 'backorder');
  assert.equal((held.body as any).latestNote, 'Waiting on size AM');

  const back = await patch(mock.pool, staff, id, { action: 'back_to_queue' });
  assert.equal((back.body as any).fulfillmentStatus, 'ordered');

  await patch(mock.pool, staff, id, { action: 'move_to_backorder' });
  const ready = await patch(mock.pool, staff, id, { action: 'back_in_stock' });
  assert.equal((ready.body as any).fulfillmentStatus, 'ready_for_pickup');
});

test('an illegal transition is refused with 409 and writes nothing', async () => {
  const mock = makeMock();
  const id = uuid(3);
  mock.addOrder({ id, location_id: 'waunakee', lines: [{ id: uuid(300), backordered: false }] });
  const staff = staffActor(['waunakee']);
  await assert.rejects(
    patch(mock.pool, staff, id, { action: 'handed_to_family' }), // ordered → picked_up skips a step
    (err: unknown) => err instanceof CrmError && err.status === 409,
  );
  assert.equal(mock.orders.get(id)!.fulfillment_status, 'ordered');
  assert.equal(mock.seenSql.some(s => s.toLowerCase().startsWith('update pro_shop_orders')), false);
  assert.equal(mock.seenSql.some(s => s.toLowerCase().includes('insert into pro_shop_order_events')), false);
});

test('an unknown action is 400; nothing to undo from ordered is 409', async () => {
  const mock = makeMock();
  const id = uuid(4);
  mock.addOrder({ id, location_id: 'waunakee', lines: [{ id: uuid(400), backordered: false }] });
  const staff = staffActor(['waunakee']);
  await assert.rejects(patch(mock.pool, staff, id, { action: 'teleport' }), (e: unknown) => e instanceof CrmError && e.status === 400);
  await assert.rejects(patch(mock.pool, staff, id, { action: 'undo' }), (e: unknown) => e instanceof CrmError && e.status === 409);
});

test('line backorder set/clear drives the derived order status', async () => {
  const mock = makeMock();
  const id = uuid(5);
  const a = uuid(500);
  const b = uuid(501);
  mock.addOrder({ id, location_id: 'waunakee', lines: [{ id: a, backordered: false }, { id: b, backordered: false }] });
  const staff = staffActor(['waunakee']);

  // One of two lines on hold → partially_ready.
  const mixed = await patchLine(mock.pool, staff, id, a, { backordered: true });
  assert.equal((mixed.body as any).fulfillmentStatus, 'partially_ready');
  assert.equal((mixed.body as any).backorderedLines, 1);

  // Both on hold → backorder.
  const all = await patchLine(mock.pool, staff, id, b, { backordered: true });
  assert.equal((all.body as any).fulfillmentStatus, 'backorder');

  // Clear one → partially_ready again.
  const partial = await patchLine(mock.pool, staff, id, a, { backordered: false });
  assert.equal((partial.body as any).fulfillmentStatus, 'partially_ready');

  // Clear the last → back to the queue (Needs fulfilling).
  const clear = await patchLine(mock.pool, staff, id, b, { backordered: false });
  assert.equal((clear.body as any).fulfillmentStatus, 'ordered');
  assert.equal((clear.body as any).backorderedLines, 0);
});

test('line backorder is refused on a ship order and after the order is ready', async () => {
  const mock = makeMock();
  const ship = uuid(6);
  mock.addOrder({ id: ship, location_id: 'waunakee', fulfillment_method: 'ship_to_home', pickup_location_id: null, lines: [{ id: uuid(600), backordered: false }] });
  const ready = uuid(7);
  mock.addOrder({ id: ready, location_id: 'waunakee', fulfillment_status: 'ready_for_pickup', lines: [{ id: uuid(700), backordered: false }] });
  const staff = staffActor(['waunakee']);
  await assert.rejects(patchLine(mock.pool, staff, ship, uuid(600), { backordered: true }), (e: unknown) => e instanceof CrmError && e.status === 422);
  await assert.rejects(patchLine(mock.pool, staff, ready, uuid(700), { backordered: true }), (e: unknown) => e instanceof CrmError && e.status === 409);
  // A non-boolean flag is rejected.
  await assert.rejects(patchLine(mock.pool, staff, uuid(6), uuid(600), { backordered: 'yes' }), (e: unknown) => e instanceof CrmError && e.status === 400);
});

test('board returns per-status counts and a status filter, scoped to the staff schools', async () => {
  const mock = makeMock();
  mock.addOrder({ id: uuid(10), location_id: 'waunakee', fulfillment_status: 'ordered', lines: [{ id: uuid(1000), backordered: false }] });
  mock.addOrder({ id: uuid(11), location_id: 'waunakee', fulfillment_status: 'backorder', lines: [{ id: uuid(1100), backordered: true }] });
  mock.addOrder({ id: uuid(12), location_id: 'waunakee', fulfillment_status: 'partially_ready', lines: [{ id: uuid(1200), backordered: true }, { id: uuid(1201), backordered: false }] });
  mock.addOrder({ id: uuid(13), location_id: 'waunakee', fulfillment_status: 'ready_for_pickup', lines: [{ id: uuid(1300), backordered: false }] });
  // A Verona order and a ship order must NOT appear for a Waunakee-only staffer / the default pickup board.
  mock.addOrder({ id: uuid(14), location_id: 'verona', fulfillment_status: 'ordered', lines: [{ id: uuid(1400), backordered: false }] });
  mock.addOrder({ id: uuid(15), location_id: 'waunakee', fulfillment_method: 'ship_to_home', pickup_location_id: null, fulfillment_status: 'ordered', lines: [{ id: uuid(1500), backordered: false }] });

  const staff = staffActor(['waunakee']);
  const res = await board(mock.pool, staff);
  assert.equal(res.status, 200);
  const body = res.body as any;
  assert.equal(body.charges, false);
  assert.equal(body.preview, true);
  assert.deepEqual(body.counts, { needs_fulfilling: 1, backorder: 1, partially_ready: 1, ready_for_pickup: 1, picked_up: 0, total: 4 });
  assert.equal(body.orders.length, 4);
  assert.equal(body.orders.some((o: any) => o.locationId === 'verona'), false);

  // Status filter narrows the list but not the counts.
  const held = await board(mock.pool, staff, 'status=backorder');
  assert.equal(held.body && (held.body as any).orders.length, 1);
  assert.equal((held.body as any).orders[0].fulfillmentStatus, 'backorder');
  assert.deepEqual((held.body as any).counts.total, 4);

  // The needs_fulfilling alias maps to the stored 'ordered'.
  const needs = await board(mock.pool, staff, 'status=needs_fulfilling');
  assert.equal((needs.body as any).orders.length, 1);
  assert.equal((needs.body as any).orders[0].fulfillmentStatus, 'ordered');
});

test('a Verona staffer sees only Verona orders on the board', async () => {
  const mock = makeMock();
  mock.addOrder({ id: uuid(20), location_id: 'waunakee', lines: [{ id: uuid(2000), backordered: false }] });
  mock.addOrder({ id: uuid(21), location_id: 'verona', lines: [{ id: uuid(2100), backordered: false }] });
  const res = await board(mock.pool, staffActor(['verona']));
  const body = res.body as any;
  assert.equal(body.counts.total, 1);
  assert.equal(body.orders.length, 1);
  assert.equal(body.orders[0].locationId, 'verona');
});

test('the board and the patch paths are staff-only; a family actor is refused', async () => {
  const mock = makeMock();
  const id = uuid(30);
  mock.addOrder({ id, location_id: 'waunakee', family_id: uuid(9001), pickup_location_id: 'waunakee', lines: [{ id: uuid(3000), backordered: false }] });
  await assert.rejects(board(mock.pool, familyActor(uuid(9001))), (e: unknown) => e instanceof CrmError && e.status === 403);
  await assert.rejects(patch(mock.pool, familyActor(uuid(9001)), id, { action: 'mark_ready' }), (e: unknown) => e instanceof CrmError && e.status === 403);
  await assert.rejects(patchLine(mock.pool, familyActor(uuid(9001)), id, uuid(3000), { backordered: true }), (e: unknown) => e instanceof CrmError && e.status === 403);
});

test('a staffer cannot touch an order at a school outside their grant', async () => {
  const mock = makeMock();
  const id = uuid(31);
  mock.addOrder({ id, location_id: 'verona', pickup_location_id: 'verona', lines: [{ id: uuid(3100), backordered: false }] });
  const waunakee = staffActor(['waunakee']);
  await assert.rejects(patch(mock.pool, waunakee, id, { action: 'mark_ready' }), (e: unknown) => e instanceof CrmError && e.status === 404);
  await assert.rejects(patchLine(mock.pool, waunakee, id, uuid(3100), { backordered: true }), (e: unknown) => e instanceof CrmError && e.status === 404);
  // Admin may act anywhere.
  const ok = await patch(mock.pool, adminActor(), id, { action: 'mark_ready' });
  assert.equal((ok.body as any).fulfillmentStatus, 'ready_for_pickup');
});

test('a card or phone payload is refused on both write paths before any DB write', async () => {
  const mock = makeMock();
  const id = uuid(40);
  mock.addOrder({ id, location_id: 'waunakee', lines: [{ id: uuid(4000), backordered: false }] });
  const staff = staffActor(['waunakee']);
  await assert.rejects(
    patch(mock.pool, staff, id, { action: 'mark_ready', cardNumber: '4111111111111111' }),
    (e: unknown) => e instanceof CrmError && e.code === 'card_not_allowed',
  );
  await assert.rejects(
    patchLine(mock.pool, staff, id, uuid(4000), { backordered: true, phone: '608-555-0100' }),
    (e: unknown) => e instanceof CrmError && e.code === 'contact_not_allowed',
  );
  // A tel:/sms: note is refused.
  await assert.rejects(
    patch(mock.pool, staff, id, { action: 'mark_ready', note: 'call tel:6085550100' }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_note',
  );
  assert.equal(mock.orders.get(id)!.fulfillment_status, 'ordered');
  assert.equal(mock.seenSql.some(s => s.toLowerCase().startsWith('update')), false);
});

test('the charge gate stays shut: no write carries charged=true and charges_disabled stops a charge attempt', async () => {
  const mock = makeMock();
  const id = uuid(50);
  mock.addOrder({ id, location_id: 'waunakee', lines: [{ id: uuid(5000), backordered: false }] });
  const staff = staffActor(['waunakee']);
  // A body trying to flip charged is refused outright.
  await assert.rejects(
    patch(mock.pool, staff, id, { action: 'mark_ready', charged: true }),
    (e: unknown) => e instanceof CrmError && e.code === 'charges_disabled',
  );
  // With the flag ON, every write path still refuses (this build never charges).
  await assert.rejects(
    handleProShop({ method: 'PATCH', parts: ['v1', 'pro-shop', 'orders', id, 'fulfillment'], search: new URLSearchParams(), actor: staff, body: { action: 'mark_ready' }, pool: mock.pool, env: { BILLING_CHARGES_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.code === 'charges_disabled',
  );
  // A successful transition presents charged=false / preview=true and never sends charged=true.
  const ok = await patch(mock.pool, staff, id, { action: 'mark_ready' });
  assert.equal((ok.body as any).charged, false);
  assert.equal((ok.body as any).preview, true);
  assert.equal(mock.seenSql.some(s => s.toLowerCase().includes('charged = true') || s.toLowerCase().includes("charged = 't'")), false);
});
