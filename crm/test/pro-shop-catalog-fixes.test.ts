/**
 * Staff CRM Pro Shop catalog fixes: new items stay visible, edits keep photo /
 * stock / description / variants / GymDesk category, public catalog hides x-
 * names, and SKUs slug instead of failing.
 * Mocked store only. No live GymDesk, Firebase, or Supabase.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  handleShop,
  isStaffOnlyCatalogItem,
  sanitizeShopSku,
  type ProShopEnv,
} from '../src/pro-shop.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';

const GATE_OFF: ProShopEnv = { BILLING_CHARGES_ENABLED: '0' };
const root = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

function staffActor(): Actor {
  return { role: 'staff', email: 'desk@lvlupma.com', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

function uuid(n: number) {
  return '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
}

type ItemRow = {
  id: string;
  sku: string;
  name: string;
  brand: string;
  category: string;
  description: string;
  price_cents: number;
  fulfillment_modes: string[];
  variants: unknown[];
  photo_url: string | null;
  stock_qty: number | null;
  low_stock_at: number;
  active: boolean;
  gymdesk_product_id: string | null;
  sort_order: number;
};

function makeItemStore(seed: Partial<ItemRow>[] = []) {
  const items: ItemRow[] = [];
  let seq = 0;
  for (const s of seed) {
    seq += 1;
    items.push({
      id: s.id ?? uuid(seq),
      sku: s.sku ?? 'sku-' + seq,
      name: s.name ?? 'Item ' + seq,
      brand: s.brand ?? 'shared',
      category: s.category ?? 'Apparel',
      description: s.description ?? 'A thing.',
      price_cents: s.price_cents ?? 1000,
      fulfillment_modes: s.fulfillment_modes ?? ['studio_pickup'],
      variants: s.variants ?? [],
      photo_url: s.photo_url ?? null,
      stock_qty: s.stock_qty ?? null,
      low_stock_at: s.low_stock_at ?? 5,
      active: s.active ?? true,
      gymdesk_product_id: s.gymdesk_product_id ?? null,
      sort_order: s.sort_order ?? seq,
    });
  }
  const query = async (sql: string, params: unknown[] = []) => {
    const q = sql.toLowerCase();
    if (q.includes('select') && q.includes('from pro_shop_items') && q.includes('where active = true')) {
      return { rows: items.filter(i => i.active).sort((a, b) => a.sort_order - b.sort_order), rowCount: 0 };
    }
    if (q.includes('select') && q.includes('from pro_shop_items') && q.includes('where id = $1')) {
      const row = items.find(i => i.id === String(params[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('select') && q.includes('from pro_shop_items') && q.includes('order by active desc')) {
      return { rows: [...items], rowCount: items.length };
    }
    if (q.includes('update pro_shop_items set') && q.includes('where id = $1')) {
      const row = items.find(i => i.id === String(params[0]));
      if (!row) return { rows: [], rowCount: 0 };
      row.name = String(params[1]);
      row.brand = String(params[2]);
      row.category = String(params[3]);
      row.description = String(params[4]);
      row.price_cents = Number(params[5]);
      row.fulfillment_modes = params[6] as string[];
      row.variants = JSON.parse(String(params[7]));
      row.photo_url = params[8] as string | null;
      row.stock_qty = params[9] as number | null;
      row.low_stock_at = Number(params[10]);
      row.active = params[11] !== false;
      return { rows: [row], rowCount: 1 };
    }
    if (q.includes('from pro_shop_location_stock')) return { rows: [], rowCount: 0 };
    if (q.includes('cost_cents') && q.includes('from pro_shop_items')) {
      return { rows: items.map(row => ({ id: row.id, cost_cents: null })), rowCount: items.length };
    }
    if (q.includes('insert into pro_shop_items')) {
      const row: ItemRow = {
        id: uuid(++seq + 500),
        sku: String(params[0]),
        name: String(params[1]),
        brand: String(params[2]),
        category: String(params[3]),
        description: String(params[4]),
        price_cents: Number(params[5]),
        fulfillment_modes: params[6] as string[],
        variants: JSON.parse(String(params[7])),
        photo_url: params[8] as string | null,
        stock_qty: params[9] as number | null,
        low_stock_at: Number(params[10]),
        active: true,
        gymdesk_product_id: null,
        sort_order: items.length,
      };
      items.push(row);
      return { rows: [row], rowCount: 1 };
    }
    throw new Error('unexpected sql: ' + sql);
  };
  const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as SqlPool;
  return { pool, items };
}

function catalog(pool: SqlPool) {
  return handleShop({ method: 'GET', parts: ['v1', 'shop', 'catalog'], search: new URLSearchParams(), actor: null, body: {}, pool, env: GATE_OFF });
}
function inventory(pool: SqlPool) {
  return handleShop({ method: 'GET', parts: ['v1', 'shop', 'inventory'], search: new URLSearchParams(), actor: staffActor(), body: {}, pool, env: GATE_OFF });
}
function saveItem(pool: SqlPool, body: Record<string, unknown>) {
  return handleShop({ method: 'POST', parts: ['v1', 'shop', 'inventory'], search: new URLSearchParams(), actor: staffActor(), body, pool, env: GATE_OFF });
}

function bootPos(live: boolean, extras: Record<string, unknown> = {}) {
  const context: Record<string, unknown> = {
    CRM_LIVE_DESK: live,
    console,
    ...extras,
  };
  context.globalThis = context;
  context.window = context;
  vm.createContext(context);
  vm.runInContext(read('../ui/pos-desk.js'), context, { filename: 'pos-desk.js' });
  return context as {
    CrmPosDesk: {
      reset: () => void;
      page: (ctx: Record<string, unknown>) => string;
      handle: (act: string, el: { getAttribute: (name: string) => string | null }, ctx: Record<string, unknown>) => boolean;
      gymdeskCatalog: (rows: Array<Record<string, unknown>>) => Array<Record<string, unknown>>;
      sanitizeSku: (raw: string, name?: string) => string;
      categoryChoices: (current?: string) => string[];
    };
    document?: { getElementById: (id: string) => { value: string } | null };
  };
}

function pageCtx(extra: Record<string, unknown> = {}) {
  return {
    esc: (value: unknown) => String(value ?? ''),
    money: (cents: number) => '$' + (cents / 100).toFixed(2),
    people: () => [],
    schoolId: () => 'waunakee',
    live: false,
    api: null,
    render() {},
    toast() {},
    ...extra,
  };
}

test('staff-only helper flags x- names and categories, and SKU sanitizer slugs blanks and caps', () => {
  assert.equal(isStaffOnlyCatalogItem('x-STAFF USE ONLY Custom Uniform', 'Uniforms'), true);
  assert.equal(isStaffOnlyCatalogItem('X-ATA Custom Uniform', 'Apparel'), true);
  assert.equal(isStaffOnlyCatalogItem('Student Uniform', 'x-Internal'), true);
  assert.equal(isStaffOnlyCatalogItem('Student Uniform', 'Uniforms'), false);
  assert.equal(sanitizeShopSku('', 'LVLUP Team Tee'), 'lvlup-team-tee');
  assert.equal(sanitizeShopSku('  Foam Pad  ', 'Pad'), 'foam-pad');
  assert.equal(sanitizeShopSku('BAD SKU', 'X'), 'bad-sku');
});

test('public catalog hides x- names and x- categories; staff inventory still lists them', async () => {
  const store = makeItemStore([
    { name: 'Student Uniform', category: 'Uniforms', sku: 'uniform-1' },
    { name: 'x-STAFF USE ONLY Custom Uniform', category: 'Uniforms', sku: 'staff-uniform' },
    { name: 'x-ATA Custom Uniform', category: 'Apparel', sku: 'ata-uniform' },
    { name: 'Internal bag', category: 'x-Staff Gear', sku: 'staff-bag' },
  ]);
  const pub = await catalog(store.pool);
  const body = pub.body as { itemCount: number; groups: Array<{ items: Array<{ name: string }> }> };
  const names = body.groups.flatMap(g => g.items.map(i => i.name));
  assert.equal(body.itemCount, 1);
  assert.deepEqual(names, ['Student Uniform']);
  const staff = await inventory(store.pool);
  const staffNames = ((staff.body as { items: Array<{ name: string }> }).items).map(i => i.name);
  assert.equal(staffNames.includes('x-STAFF USE ONLY Custom Uniform'), true);
  assert.equal(staffNames.includes('Internal bag'), true);
});

test('inventory edit keeps photo, stock, description, variants, and the exact GymDesk category when those fields are omitted', async () => {
  const id = uuid(77);
  const store = makeItemStore([{
    id,
    sku: 'gd-100',
    name: 'Sparring Gloves',
    category: 'Safety Gear And Gear Bags',
    description: 'Youth sparring gloves from GymDesk.',
    photo_url: 'https://files.gymdesk.com/18793/products/gloves-large.jpg',
    stock_qty: 18,
    variants: [{ label: 'Youth', size: 'Youth' }, { label: 'Adult', size: 'Adult' }],
    gymdesk_product_id: '100',
    fulfillment_modes: ['studio_pickup', 'ship_to_home'],
  }]);
  const edited = await saveItem(store.pool, {
    id,
    name: 'Sparring Gloves',
    brand: 'shared',
    priceCents: 4500,
  });
  assert.equal(edited.status, 200);
  const item = (edited.body as { item: Record<string, unknown> }).item;
  assert.equal(item.category, 'Safety Gear And Gear Bags');
  assert.equal(item.description, 'Youth sparring gloves from GymDesk.');
  assert.equal(item.photoUrl, 'https://files.gymdesk.com/18793/products/gloves-large.jpg');
  assert.equal(item.stockQty, 18);
  assert.deepEqual(item.variants, [{ label: 'Youth', size: 'Youth' }, { label: 'Adult', size: 'Adult' }]);
  assert.equal(store.items[0].category, 'Safety Gear And Gear Bags');
  assert.equal(store.items[0].photo_url, 'https://files.gymdesk.com/18793/products/gloves-large.jpg');
  assert.equal(store.items[0].stock_qty, 18);
});

test('inventory add slugs a blank or spaced SKU and keeps a GymDesk category', async () => {
  const store = makeItemStore();
  const created = await saveItem(store.pool, {
    name: 'Wave Master Pad',
    brand: 'lvlup',
    category: 'Training Equipment',
    description: 'A kicking pad.',
    priceCents: 3200,
    fulfillmentModes: ['studio_pickup'],
    sku: 'Wave Pad',
    photoUrl: 'https://files.gymdesk.com/18793/products/pad-large.jpg',
  });
  assert.equal(created.status, 201);
  assert.equal((created.body as { item: { sku: string; category: string } }).item.sku, 'wave-pad');
  assert.equal((created.body as { item: { category: string } }).item.category, 'Training Equipment');
  const blank = await saveItem(store.pool, {
    name: 'Chest Guard',
    brand: 'shared',
    category: 'Training Equipment',
    priceCents: 2800,
    fulfillmentModes: ['studio_pickup'],
  });
  assert.equal((blank.body as { item: { sku: string } }).item.sku, 'chest-guard');
});

test('live catalog keeps newly created items beside imported GymDesk rows', () => {
  const desk = bootPos(true);
  const rows = desk.CrmPosDesk.gymdeskCatalog([
    { sku: 'gd-1', name: 'Imported Dobok', gymdeskProductId: '11' },
    { sku: 'wave-pad', name: 'Wave Master Pad', gymdeskProductId: '' },
    { sku: 'uniform-dobok', name: 'Seed Dobok' },
    { sku: 'lvlup-hoodie', name: 'Seed Hoodie', gymdeskProductId: '22' },
  ]);
  assert.deepEqual(rows.map(row => row.sku), ['gd-1', 'wave-pad', 'lvlup-hoodie']);
  assert.equal(desk.CrmPosDesk.sanitizeSku('', 'Wave Master Pad'), 'wave-master-pad');
  assert.equal(desk.CrmPosDesk.sanitizeSku('Foam Pad'), 'foam-pad');
});

test('live inventory shows a newly added item after the catalog loads', async () => {
  const pending: Promise<unknown>[] = [];
  const items = [
    { id: uuid(1), sku: 'gd-11', name: 'Imported Dobok', brand: 'lvlup', category: 'Uniforms', description: 'Imported', priceCents: 5500, variants: [], stockQty: 4, photoUrl: 'https://files.gymdesk.com/a.jpg', gymdeskProductId: '11', locations: [] },
    { id: uuid(2), sku: 'wave-pad', name: 'Wave Master Pad', brand: 'lvlup', category: 'Training Equipment', description: 'New pad', priceCents: 3200, variants: [], stockQty: 0, photoUrl: '', gymdeskProductId: '', locations: [] },
  ];
  const desk = bootPos(true);
  const ctx = pageCtx({
    live: true,
    api: (path: string) => {
      const body = path.indexOf('/v1/shop/inventory') === 0
        ? { items }
        : path.indexOf('/v1/shop/promos') === 0
          ? { promos: [] }
          : { sales: [], total: 0 };
      const p = Promise.resolve({ ok: true, status: 200, body });
      pending.push(p);
      return p;
    },
  });
  desk.CrmPosDesk.page(ctx);
  await Promise.all(pending);
  desk.CrmPosDesk.handle('pos-tab', { getAttribute: (name) => (name === 'data-tab' ? 'inventory' : '') }, ctx);
  const html = desk.CrmPosDesk.page(ctx);
  assert.match(html, /Imported Dobok/);
  assert.match(html, /Wave Master Pad/);
  assert.match(html, /Training Equipment/);
});

test('edit form keeps the GymDesk category, photo URL, description, and extra variants', async () => {
  const pending: Promise<unknown>[] = [];
  const item = {
    id: uuid(9), sku: 'gd-90', name: 'Sparring Gloves', brand: 'shared',
    category: 'Safety Gear And Gear Bags', description: 'Youth sparring gloves from GymDesk.',
    priceCents: 4500, costCents: 1800, lowStockAt: 3, stockQty: 18,
    photoUrl: 'https://files.gymdesk.com/18793/products/gloves-large.jpg',
    gymdeskProductId: '90', locations: [],
    variants: [{ label: 'Youth', size: 'Youth' }, { label: 'Adult', size: 'Adult' }],
    fulfillmentModes: ['studio_pickup', 'ship_to_home'],
  };
  const fields: Record<string, { value: string }> = {};
  const desk = bootPos(true, {
    document: {
      getElementById: (id: string) => fields[id] || null,
    },
  });
  const ctx = pageCtx({
    live: true,
    api: (path: string) => {
      const body = path.indexOf('/v1/shop/inventory') === 0 ? { items: [item] } : path.indexOf('promos') >= 0 ? { promos: [] } : { sales: [], total: 0 };
      const p = Promise.resolve({ ok: true, status: 200, body });
      pending.push(p);
      return p;
    },
  });
  desk.CrmPosDesk.page(ctx);
  await Promise.all(pending);
  desk.CrmPosDesk.handle('pos-edit', { getAttribute: (name) => (name === 'data-id' ? item.id : '') }, ctx);
  const html = desk.CrmPosDesk.page(ctx);
  assert.match(html, /Safety Gear And Gear Bags/);
  assert.match(html, /Keep current category/);
  assert.match(html, /id="pos-item-photo"/);
  assert.match(html, /gloves-large\.jpg/);
  assert.match(html, /Youth sparring gloves from GymDesk/);
  assert.match(html, /Other sizes stay on this item: Adult/);
  assert.match(html, /pos-photo-preview/);
  assert.equal(html.includes(['te', 'l:'].join('')), false);
});

test('saving an edited live item posts photo, description, stock, variants, and the GymDesk category', async () => {
  const pending: Promise<unknown>[] = [];
  const posts: Array<Record<string, unknown>> = [];
  const item = {
    id: uuid(9), sku: 'gd-90', name: 'Sparring Gloves', brand: 'shared',
    category: 'Safety Gear And Gear Bags', description: 'Youth sparring gloves from GymDesk.',
    priceCents: 4500, costCents: 1800, lowStockAt: 3, stockQty: 18,
    photoUrl: 'https://files.gymdesk.com/18793/products/gloves-large.jpg',
    gymdeskProductId: '90', locations: [],
    variants: [{ label: 'Youth', size: 'Youth' }, { label: 'Adult', size: 'Adult' }],
    fulfillmentModes: ['studio_pickup', 'ship_to_home'],
  };
  const fields: Record<string, { value: string }> = {
    'pos-item-name': { value: 'Sparring Gloves' },
    'pos-item-brand': { value: 'shared' },
    'pos-item-category': { value: 'Safety Gear And Gear Bags' },
    'pos-item-description': { value: 'Youth sparring gloves from GymDesk.' },
    'pos-item-photo': { value: 'https://files.gymdesk.com/18793/products/gloves-large.jpg' },
    'pos-item-price': { value: '45.00' },
    'pos-item-cost': { value: '18.00' },
    'pos-item-low': { value: '3' },
    'pos-item-size': { value: 'Youth' },
    'pos-item-color': { value: '' },
    'pos-item-rank': { value: '' },
  };
  const desk = bootPos(true, {
    document: { getElementById: (id: string) => fields[id] || null },
  });
  const ctx = pageCtx({
    live: true,
    api: (path: string, opts?: { method?: string; body?: Record<string, unknown> }) => {
      if (opts && opts.method === 'POST') {
        posts.push(opts.body || {});
        const p = Promise.resolve({ ok: true, status: 200, body: { item } });
        pending.push(p);
        return p;
      }
      const body = path.indexOf('/v1/shop/inventory') === 0 ? { items: [item] } : path.indexOf('promos') >= 0 ? { promos: [] } : { sales: [], total: 0 };
      const p = Promise.resolve({ ok: true, status: 200, body });
      pending.push(p);
      return p;
    },
  });
  desk.CrmPosDesk.page(ctx);
  await Promise.all(pending.splice(0));
  desk.CrmPosDesk.handle('pos-edit', { getAttribute: (name) => (name === 'data-id' ? item.id : '') }, ctx);
  desk.CrmPosDesk.handle('pos-item-save', { getAttribute: () => '' }, ctx);
  await Promise.all(pending);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].category, 'Safety Gear And Gear Bags');
  assert.equal(posts[0].description, 'Youth sparring gloves from GymDesk.');
  assert.equal(posts[0].photoUrl, 'https://files.gymdesk.com/18793/products/gloves-large.jpg');
  assert.equal(posts[0].stockQty, 18);
  assert.equal(JSON.stringify(posts[0].variants), JSON.stringify([{ label: 'Youth', size: 'Youth' }, { label: 'Adult', size: 'Adult' }]));
  assert.equal(JSON.stringify(posts[0].fulfillmentModes), JSON.stringify(['studio_pickup', 'ship_to_home']));
});

test('blank SKU on add becomes a slug from the item name', async () => {
  const pending: Promise<unknown>[] = [];
  const posts: Array<Record<string, unknown>> = [];
  const fields: Record<string, { value: string }> = {
    'pos-item-name': { value: 'Wave Master Pad' },
    'pos-item-sku': { value: '' },
    'pos-item-brand': { value: 'lvlup' },
    'pos-item-category': { value: 'Apparel' },
    'pos-item-description': { value: '' },
    'pos-item-photo': { value: '' },
    'pos-item-price': { value: '32.00' },
    'pos-item-cost': { value: '' },
    'pos-item-low': { value: '5' },
    'pos-item-size': { value: '' },
    'pos-item-color': { value: '' },
    'pos-item-rank': { value: '' },
  };
  const desk = bootPos(true, {
    document: { getElementById: (id: string) => fields[id] || null },
  });
  const ctx = pageCtx({
    live: true,
    api: (path: string, opts?: { method?: string; body?: Record<string, unknown> }) => {
      if (opts && opts.method === 'POST') {
        posts.push(opts.body || {});
        const created = { id: uuid(3), sku: 'wave-master-pad', name: 'Wave Master Pad', brand: 'lvlup', category: 'Apparel', description: 'Wave Master Pad', priceCents: 3200, variants: [], stockQty: null, photoUrl: null, gymdeskProductId: null, locations: [] };
        const p = Promise.resolve({ ok: true, status: 201, body: { item: created } });
        pending.push(p);
        return p;
      }
      const body = path.indexOf('/v1/shop/inventory') === 0 ? { items: [] } : path.indexOf('promos') >= 0 ? { promos: [] } : { sales: [], total: 0 };
      const p = Promise.resolve({ ok: true, status: 200, body });
      pending.push(p);
      return p;
    },
  });
  desk.CrmPosDesk.page(ctx);
  await Promise.all(pending.splice(0));
  desk.CrmPosDesk.handle('pos-new', { getAttribute: () => '' }, ctx);
  desk.CrmPosDesk.handle('pos-item-save', { getAttribute: () => '' }, ctx);
  await Promise.all(pending);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].sku, 'wave-master-pad');
});
