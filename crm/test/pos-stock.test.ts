/**
 * Per-school Pro Shop stock. Pure moves, plus POST /v1/shop/inventory/adjust
 * over an in-memory store. Nothing here charges or calls a gateway.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyStockMove, unassignedQty } from '../src/pos-stock.ts';
import { handleShop, isShopPath } from '../src/pro-shop.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const ITEM = '11111111-1111-4111-8111-111111111111';

function staff(): Actor {
  return { role: 'staff', email: 'desk@lvlupma.com', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

test('isShopPath admits the stock adjust route and still refuses a delete', () => {
  assert.equal(isShopPath('POST', ['v1', 'shop', 'inventory', 'adjust']), true);
  assert.equal(isShopPath('GET', ['v1', 'shop', 'inventory', 'adjust']), false);
  assert.equal(isShopPath('POST', ['v1', 'shop', 'inventory']), true);
});

test('a sale decrements only the selected school and the company total', () => {
  const applied = applyStockMove({
    stockQty: 18,
    locations: [
      { locationId: 'waunakee', qty: 6 },
      { locationId: 'eastmad', qty: 4 },
    ],
  }, { reason: 'sold', locationId: 'waunakee', qty: 2 });
  assert.equal(applied.skipped, false);
  assert.equal(applied.stockQty, 16);
  assert.equal(applied.locations.find(row => row.locationId === 'waunakee')?.qty, 4);
  assert.equal(applied.locations.find(row => row.locationId === 'eastmad')?.qty, 4);
  assert.equal(applied.ledger[0].reason, 'sold');
  assert.equal(applied.ledger[0].delta, -2);
});

test('a transfer moves pieces and leaves the company total alone', () => {
  const book = {
    stockQty: 14,
    locations: [
      { locationId: 'waunakee', qty: 4 },
      { locationId: 'verona', qty: 3 },
    ],
  };
  const applied = applyStockMove(book, { reason: 'transfer', locationId: 'waunakee', toLocationId: 'verona', qty: 2 });
  assert.equal(applied.stockQty, 14);
  assert.equal(applied.locations.find(row => row.locationId === 'waunakee')?.qty, 2);
  assert.equal(applied.locations.find(row => row.locationId === 'verona')?.qty, 5);
  assert.equal(unassignedQty(applied), 14 - 7);
});

test('selling more than a school has on hand is refused', () => {
  assert.throws(
    () => applyStockMove({
      stockQty: 7,
      locations: [{ locationId: 'verona', qty: 0 }, { locationId: 'waunakee', qty: 7 }],
    }, { reason: 'sold', locationId: 'verona', qty: 1 }),
    (err: unknown) => err instanceof CrmError && err.code === 'stock_short',
  );
});

test('an untracked item skips a sale and does not invent a count', () => {
  const applied = applyStockMove({ stockQty: null, locations: [] }, { reason: 'sold', locationId: 'waunakee', qty: 1 });
  assert.equal(applied.skipped, true);
  assert.equal(applied.stockQty, null);
  assert.deepEqual(applied.ledger, []);
});

test('a receive starts a school row without charging', () => {
  const applied = applyStockMove({ stockQty: null, locations: [] }, { reason: 'received', locationId: 'eastmad', qty: 5 });
  assert.equal(applied.stockQty, 5);
  assert.equal(applied.locations[0].locationId, 'eastmad');
  assert.equal(applied.locations[0].qty, 5);
});

type Loc = { locationId: string; qty: number };

function stockPool(seed: { stockQty: number | null; locations: Loc[] }) {
  const item = { id: ITEM, stock_qty: seed.stockQty, locations: seed.locations.map(row => ({ ...row })) };
  const moves: unknown[][] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    const q = sql.toLowerCase();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };
    if (q.includes('select id, stock_qty from pro_shop_items')) {
      return { rows: item.stock_qty === undefined ? [] : [{ id: item.id, stock_qty: item.stock_qty }], rowCount: 1 };
    }
    if (q.includes('from pro_shop_location_stock where item_id')) {
      return {
        rows: item.locations.map(row => ({ item_id: item.id, location_id: row.locationId, qty: row.qty })),
        rowCount: item.locations.length,
      };
    }
    if (q.includes('update pro_shop_items set stock_qty')) {
      item.stock_qty = params[1] as number | null;
      return { rows: [], rowCount: 1 };
    }
    if (q.includes('insert into pro_shop_location_stock')) {
      const locationId = String(params[1]);
      const qty = Number(params[2]);
      const existing = item.locations.find(row => row.locationId === locationId);
      if (existing) existing.qty = qty;
      else item.locations.push({ locationId, qty });
      return { rows: [], rowCount: 1 };
    }
    if (q.includes('insert into pro_shop_stock_moves')) {
      moves.push(params);
      return { rows: [], rowCount: 1 };
    }
    throw new Error('unexpected sql: ' + sql);
  };
  const client = { query, release() {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, item, moves };
}

function adjust(pool: SqlPool, body: Record<string, unknown>, actor: Actor = staff()) {
  return handleShop({
    method: 'POST',
    parts: ['v1', 'shop', 'inventory', 'adjust'],
    search: new URLSearchParams(),
    actor,
    body,
    pool,
    env: { BILLING_CHARGES_ENABLED: '0' },
  });
}

test('POST adjust sells from one school, writes a ledger row, and does not charge', async () => {
  const store = stockPool({
    stockQty: 10,
    locations: [{ locationId: 'waunakee', qty: 6 }, { locationId: 'verona', qty: 4 }],
  });
  const res = await adjust(store.pool, { itemId: ITEM, locationId: 'waunakee', reason: 'sold', qty: 2, note: 'POS register' });
  assert.equal(res.status, 200);
  const body = res.body as { charged: boolean; persisted: boolean; stockQty: number; locations: Loc[] };
  assert.equal(body.charged, false);
  assert.equal(body.persisted, true);
  assert.equal(body.stockQty, 8);
  assert.equal(body.locations.find(row => row.locationId === 'waunakee')?.qty, 4);
  assert.equal(body.locations.find(row => row.locationId === 'verona')?.qty, 4);
  assert.equal(store.item.stock_qty, 8);
  assert.equal(store.moves.length, 1);
  assert.equal(store.moves[0][4], 'sold');
});

test('POST adjust refuses a phone field before any stock write', async () => {
  const store = stockPool({ stockQty: 4, locations: [{ locationId: 'waunakee', qty: 4 }] });
  await assert.rejects(
    adjust(store.pool, { itemId: ITEM, locationId: 'waunakee', reason: 'sold', qty: 1, phone: 'not-a-number' }),
    (err: unknown) => err instanceof CrmError && err.code === 'contact_not_allowed',
  );
  assert.equal(store.item.stock_qty, 4);
  assert.equal(store.moves.length, 0);
});

test('POST adjust is staff-only', async () => {
  const store = stockPool({ stockQty: 4, locations: [{ locationId: 'waunakee', qty: 4 }] });
  const family: Actor = { role: 'guardian', email: 'parent@example.com', locationIds: [], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
  await assert.rejects(
    adjust(store.pool, { itemId: ITEM, locationId: 'waunakee', reason: 'damaged', qty: 1 }, family),
    (err: unknown) => err instanceof CrmError && err.status === 403,
  );
  assert.equal(store.moves.length, 0);
});
