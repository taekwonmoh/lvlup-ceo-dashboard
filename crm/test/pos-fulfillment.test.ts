/**
 * POS fulfillment lines. Status changes record who and when.
 * Received is the stock add. Nothing is charged.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deskCounts, deskStockStep, handleDesk, isDeskPath } from '../src/pos-fulfillment.ts';
import { isProShopPath } from '../src/pro-shop.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const LINE = '22222222-2222-4222-8222-222222222222';
const ITEM = '11111111-1111-4111-8111-111111111111';

function staff(): Actor {
  return { role: 'staff', email: 'desk@lvlupma.com', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

test('the desk route sits on the existing pro-shop path', () => {
  assert.equal(isDeskPath('GET', ['v1', 'pro-shop', 'desk']), true);
  assert.equal(isDeskPath('POST', ['v1', 'pro-shop', 'desk', 'status']), true);
  assert.equal(isProShopPath('GET', ['v1', 'pro-shop', 'desk']), true);
  assert.equal(isDeskPath('DELETE', ['v1', 'pro-shop', 'desk']), false);
});

test('counts only the lines still open', () => {
  const line = { id: 'a', locationId: 'waunakee', itemId: ITEM, buyerName: 'Riley Sample', itemName: 'Tee', variant: 'YM', kind: 'sold_short' as const, status: 'needs_ordering' as const, note: '', soldOn: '2026-12-11', qty: 2, actor: '', statusAt: '', fromSale: false, stockAddedQty: 0, stockRemovedQty: 0 };
  const counts = deskCounts([line, { ...line, id: 'b', status: 'picked_up' }]);
  assert.equal(counts.open, 1);
  assert.equal(counts.picked_up, 1);
});

test('received adds the pieces once, and picked up takes off only what this line added', () => {
  const open = { itemId: ITEM, qty: 2, status: 'ordered' as const, stockAddedQty: 0, stockRemovedQty: 0 };
  assert.deepEqual(deskStockStep(open, 'received', 5), { delta: 2, stockAddedQty: 2, stockRemovedQty: 0 });
  const here = { ...open, status: 'received' as const, stockAddedQty: 2 };
  assert.equal(deskStockStep({ ...here, status: 'ready_for_pickup' }, 'received', 5).delta, 0, 'never added twice');
  assert.equal(deskStockStep(here, 'canceled', 5).delta, 0, 'a canceled piece stays on the shelf to sell');
  assert.deepEqual(deskStockStep(here, 'picked_up', 5), { delta: -2, stockAddedQty: 2, stockRemovedQty: 2 });
  assert.deepEqual(deskStockStep(here, 'picked_up', 1), { delta: -1, stockAddedQty: 2, stockRemovedQty: 1 }, 'a short shelf does not block the family');
  assert.equal(deskStockStep(open, 'picked_up', 5).delta, 0, 'nothing was added, so nothing comes off');
  const gone = { ...here, status: 'picked_up' as const, stockRemovedQty: 1 };
  assert.deepEqual(deskStockStep(gone, 'ready_for_pickup', 0), { delta: 1, stockAddedQty: 2, stockRemovedQty: 0 });
  assert.deepEqual(deskStockStep(here, 'ordered', 5), { delta: -2, stockAddedQty: 0, stockRemovedQty: 0 });
  assert.equal(deskStockStep({ ...open, itemId: null }, 'received', 5).delta, 0);
});

type Row = {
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
};

function poolFor(seed: Row[]) {
  const lines = seed.map(row => ({ ...row }));
  const events: unknown[][] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    const q = sql.toLowerCase();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };
    if (q.includes('from pro_shop_desk_lines')) {
      return { rows: lines.map(row => ({ ...row })), rowCount: lines.length };
    }
    if (q.includes('update pro_shop_desk_lines set status')) {
      const row = lines.find(line => line.id === params[0]);
      if (row) {
        row.status = String(params[1]);
        row.actor_email = params[2] as string | null;
        row.status_at = String(params[3]);
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('insert into pro_shop_desk_events')) {
      events.push(params);
      return { rows: [], rowCount: 1 };
    }
    if (q.includes('insert into pro_shop_desk_lines')) {
      const row: Row = {
        id: LINE,
        location_id: String(params[0]),
        item_id: (params[1] as string | null) || null,
        buyer_name: String(params[2]),
        item_name: String(params[3]),
        variant: (params[4] as string | null) || null,
        kind: String(params[5]),
        status: 'needs_ordering',
        note: (params[6] as string | null) || null,
        sold_on: String(params[7]),
        qty: Number(params[8]),
        actor_email: (params[9] as string | null) || null,
        status_at: '2026-12-12T00:00:00.000Z',
      };
      lines.push(row);
      return { rows: [row], rowCount: 1 };
    }
    throw new Error('unexpected sql: ' + sql);
  };
  const client = { query, release() {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, lines, events };
}

test('POST status records the actor and does not charge', async () => {
  const store = poolFor([{
    id: LINE, location_id: 'waunakee', item_id: null, buyer_name: 'Riley Sample', item_name: 'Tee',
    variant: 'YM', kind: 'sold_short', status: 'needs_ordering', note: 'Short', sold_on: '2026-12-11',
    qty: 1, actor_email: null, status_at: '2026-12-11T00:00:00.000Z',
  }]);
  const res = await handleDesk({
    method: 'POST', parts: ['v1', 'pro-shop', 'desk', 'status'], search: new URLSearchParams(),
    actor: staff(), body: { ids: [LINE], status: 'ordered' }, pool: store.pool,
  });
  assert.equal(res.status, 200);
  const body = res.body as { charges: boolean; lines: Array<{ status: string; actor: string }> };
  assert.equal(body.charges, false);
  assert.equal(body.lines[0].status, 'ordered');
  assert.equal(body.lines[0].actor, 'desk@lvlupma.com');
  assert.equal(store.events.length, 1);
  assert.equal(store.lines[0].status, 'ordered');
});

test('a phone field is refused before a line is saved', async () => {
  const store = poolFor([]);
  await assert.rejects(
    handleDesk({
      method: 'POST', parts: ['v1', 'pro-shop', 'desk'], search: new URLSearchParams(),
      actor: staff(),
      body: { locationId: 'waunakee', buyerName: 'Guest', itemName: 'Tee', kind: 'special', soldOn: '2026-12-12', qty: 1, phone: 'nope' },
      pool: store.pool,
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'contact_not_allowed',
  );
  assert.equal(store.lines.length, 0);
});
