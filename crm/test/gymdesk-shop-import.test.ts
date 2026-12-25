/**
 * GymDesk storefront importer (net-new). DB-free and network-free.
 *
 *   - parseShopCategory: a pure parse of the trimmed real category pages in
 *     crm/fixtures/gymdesk-shop-*.html — name, price (cents), GymDesk product id,
 *     and photo URL, with the images/blank.gif placeholder read as "no photo".
 *   - category reconciliation: GymDesk's 6 store categories map to the 7
 *     member-facing categories (gift cards + gear bags split out by name).
 *   - importShopCatalog: UPSERTs parsed HTML into pro_shop_items keyed on the
 *     GymDesk product id over an in-memory query mock — a re-run adds no duplicate.
 *   - the importer never writes charged=true and never touches a card or phone.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseShopCategory,
  refineMemberCategory,
  importShopCatalog,
  importSku,
  GYMDESK_CATEGORY_MAP,
  MEMBER_CATEGORIES,
  type ShopImportCategoryInput,
} from '../src/gymdesk-shop-import.ts';
import type { SqlPool } from '../src/query.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = (name: string) => readFileSync(join(root, 'fixtures', name), 'utf8');

const UNIFORMS = fixture('gymdesk-shop-uniforms.html');
const APPAREL = fixture('gymdesk-shop-apparel.html');
const WEAPONS = fixture('gymdesk-shop-weapons.html');
const TRAINING = fixture('gymdesk-shop-training.html');
const SAFETY = fixture('gymdesk-shop-safety.html');
const ACCESSORIES = fixture('gymdesk-shop-accessories.html');

// ===========================================================================
// parseShopCategory — pure
// ===========================================================================

test('parseShopCategory pulls name, price (cents), id, and photo from a real card', () => {
  const { products, rejected } = parseShopCategory(UNIFORMS, { category: 'Uniforms' });
  assert.equal(rejected.length, 0);
  assert.equal(products.length, 1);
  const p = products[0];
  assert.equal(p.gymdeskId, '101350');
  assert.equal(p.name, 'Uniform-LVLUP Aero');
  assert.equal(p.priceCents, 2950);
  assert.equal(p.category, 'Uniforms');
  // The image file's product number differs from the link id — we keep the img URL verbatim.
  assert.match(p.photoUrl || '', /files\.gymdesk\.com\/.+product101337-.+-large\.jpg$/);
});

test('a $60 whole-dollar price parses to 6000 cents; $24.99 to 2499', () => {
  assert.equal(parseShopCategory(APPAREL, { category: 'Apparel' }).products[0].priceCents, 6000);
  assert.equal(parseShopCategory(SAFETY, { category: 'Training & Sparring' }).products[0].priceCents, 2499);
});

test('the blank.gif placeholder is read as no photo', () => {
  const { products } = parseShopCategory(ACCESSORIES, { category: 'Accessories & Gifts' });
  assert.equal(products.length, 1);
  assert.equal(products[0].gymdeskId, '150447');
  assert.equal(products[0].name, '1-Month Holiday Gift Certificate');
  assert.equal(products[0].priceCents, 9900);
  assert.equal(products[0].photoUrl, null);
});

test('a card missing a name or price is rejected, not thrown', () => {
  const broken = '<a href="product/mystery/999"><div class="product-image"></div></a>';
  const { products, rejected } = parseShopCategory(broken, { category: 'Apparel' });
  assert.equal(products.length, 0);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason, 'no_name');
});

test('category nav links (shop?category=…) are ignored — only product/ links parse', () => {
  // The uniforms fixture has a <nav> of shop?category links plus one product card.
  assert.equal(parseShopCategory(UNIFORMS, { category: 'Uniforms' }).products.length, 1);
});

// ===========================================================================
// Category reconciliation — the 7 member categories
// ===========================================================================

test('GymDesk category ids map to member categories', () => {
  assert.equal(GYMDESK_CATEGORY_MAP['41170'], 'Uniforms');
  assert.equal(GYMDESK_CATEGORY_MAP['104075'], 'Apparel');
  assert.equal(GYMDESK_CATEGORY_MAP['41171'], 'Weapons');
  assert.equal(GYMDESK_CATEGORY_MAP['104088'], 'Training & Sparring');
  assert.equal(GYMDESK_CATEGORY_MAP['41169'], 'Training & Sparring');
  assert.equal(GYMDESK_CATEGORY_MAP['104062'], 'Accessories & Gifts');
});

test('name overrides: gift certificates => Gift Cards, bags => Gear Bags', () => {
  // The gift certificate sits in GymDesk Accessories & Gifts but belongs in Gift Cards.
  assert.equal(parseShopCategory(ACCESSORIES, { category: 'Accessories & Gifts' }).products[0].category, 'Gift Cards');
  // The belt bag sits in GymDesk "Safety Gear And Gear Bags" but belongs in Gear Bags.
  assert.equal(parseShopCategory(SAFETY, { category: 'Training & Sparring' }).products[0].category, 'Gear Bags');
  // Non-bag safety gear keeps the base (Training & Sparring).
  assert.equal(refineMemberCategory('Training & Sparring', 'Foam Chest Guard'), 'Training & Sparring');
  assert.equal(refineMemberCategory('Accessories & Gifts', 'Holiday Gift Card'), 'Gift Cards');
  // Every member category the mapping can produce is one of the 7 nav categories.
  for (const c of Object.values(GYMDESK_CATEGORY_MAP)) assert.ok(MEMBER_CATEGORIES.includes(c));
});

// ===========================================================================
// importShopCatalog — UPSERT over an in-memory mock, idempotent on gymdesk id
// ===========================================================================

type CatalogRow = {
  id: string;
  sku: string;
  name: string;
  brand: string;
  category: string;
  price_cents: number;
  photo_url: string | null;
  gymdesk_product_id: string;
  sort_order: number;
  active: boolean;
};

function makeCatalogMock() {
  const byGymdesk = new Map<string, CatalogRow>();
  const seenSql: string[] = [];
  let seq = 0;

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase();
    if (q.includes('insert into pro_shop_items') && q.includes('on conflict (gymdesk_product_id)')) {
      const [sku, name, brand, category, , priceCents, , photoUrl, gymdeskId, sortOrder] = params as [
        string, string, string, string, string, number, string[], string | null, string, number,
      ];
      const existing = byGymdesk.get(gymdeskId);
      if (existing && q.includes('do nothing')) return { rows: [], rowCount: 0 };
      const inserted = !existing;
      const row: CatalogRow = {
        id: existing?.id ?? '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0'),
        sku, name, brand, category,
        price_cents: priceCents,
        photo_url: photoUrl,
        gymdesk_product_id: gymdeskId,
        sort_order: sortOrder,
        active: true,
      };
      byGymdesk.set(gymdeskId, row);
      return { rows: [{ inserted }], rowCount: 1 };
    }
    if (q.includes('update pro_shop_items') && q.includes('set active = false')) {
      const keep = new Set((params[0] as string[]) || []);
      let n = 0;
      for (const row of byGymdesk.values()) {
        if (row.gymdesk_product_id && !keep.has(row.gymdesk_product_id) && row.active) {
          row.active = false;
          n++;
        }
      }
      return { rows: [], rowCount: n };
    }
    throw new Error('unexpected sql: ' + sql);
  };

  const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as SqlPool;
  return { pool, byGymdesk, seenSql };
}

function categoriesInput(): ShopImportCategoryInput[] {
  return [
    { gymdeskCategoryId: '41170', html: UNIFORMS },
    { gymdeskCategoryId: '104075', html: APPAREL },
    { gymdeskCategoryId: '41171', html: WEAPONS },
    { gymdeskCategoryId: '104088', html: TRAINING },
    { gymdeskCategoryId: '41169', html: SAFETY },
    { gymdeskCategoryId: '104062', html: ACCESSORIES },
  ];
}

test('importShopCatalog upserts every parsed product keyed on the GymDesk id', async () => {
  const mock = makeCatalogMock();
  const summary = await importShopCatalog(mock.pool, { categories: categoriesInput() });
  assert.equal(summary.upserted, 6);
  assert.equal(summary.inserted, 6);
  assert.equal(summary.updated, 0);
  assert.equal(summary.rejected, 0);
  assert.equal(mock.byGymdesk.size, 6);
  // SKU is the stable gd-<id>; category reconciled to the member categories.
  assert.equal(mock.byGymdesk.get('101350')!.sku, importSku('101350'));
  assert.equal(mock.byGymdesk.get('101350')!.category, 'Uniforms');
  assert.equal(mock.byGymdesk.get('149239')!.category, 'Apparel');
  assert.equal(mock.byGymdesk.get('113522')!.category, 'Weapons');
  assert.equal(mock.byGymdesk.get('105700')!.category, 'Training & Sparring');
  assert.equal(mock.byGymdesk.get('101345')!.category, 'Gear Bags');
  assert.equal(mock.byGymdesk.get('150447')!.category, 'Gift Cards');
  // The gift certificate has no photo.
  assert.equal(mock.byGymdesk.get('150447')!.photo_url, null);
  // Brand guessed from the name.
  assert.equal(mock.byGymdesk.get('149239')!.brand, 'lvlup');
  assert.equal(mock.byGymdesk.get('113522')!.brand, 'shared');
});

test('re-running the import is idempotent — same ids update in place, no duplicate', async () => {
  const mock = makeCatalogMock();
  await importShopCatalog(mock.pool, { categories: categoriesInput() });
  const row = mock.byGymdesk.get('101350')!;
  Object.assign(row, { price_cents: 1, active: false }); // staff changed the price and hid it
  const kept = await importShopCatalog(mock.pool, { categories: categoriesInput() });
  assert.deepEqual([kept.upserted, kept.kept], [0, 6]);
  assert.deepEqual([mock.byGymdesk.get('101350')!.price_cents, mock.byGymdesk.get('101350')!.active], [1, false]);
  const again = await importShopCatalog(mock.pool, { categories: categoriesInput(), overwrite: true });
  assert.equal(again.upserted, 6);
  assert.equal(again.inserted, 0); // all updates on the second pass
  assert.equal(again.updated, 6);
  assert.equal(mock.byGymdesk.size, 6); // still 6 — no dupes
});

test('markMissingInactive deactivates imported items absent from a later run; never deletes', async () => {
  const mock = makeCatalogMock();
  await importShopCatalog(mock.pool, { categories: categoriesInput() });
  // A later run with only Uniforms should flag the other five inactive, not delete them.
  const summary = await importShopCatalog(mock.pool, {
    categories: [{ gymdeskCategoryId: '41170', html: UNIFORMS }],
    markMissingInactive: true,
  });
  assert.equal(summary.deactivated, 5);
  assert.equal(mock.byGymdesk.size, 6); // nothing deleted
  assert.equal(mock.byGymdesk.get('101350')!.active, true);
  assert.equal(mock.byGymdesk.get('149239')!.active, false);
});

test('the importer never writes charged=true and issues only catalog upserts', async () => {
  const mock = makeCatalogMock();
  await importShopCatalog(mock.pool, { categories: categoriesInput() });
  assert.equal(mock.seenSql.some(s => /charged\s*=\s*true/i.test(s)), false);
  assert.equal(mock.seenSql.some(s => /pro_shop_orders/i.test(s)), false);
  assert.ok(mock.seenSql.every(s => /pro_shop_items/i.test(s)));
});
