/**
 * Live Staff CRM Pro Shop shows GymDesk catalog rows and product photos.
 * Sample register items stay on the preview desk only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

function bootPos(live: boolean) {
  const context: Record<string, unknown> = {
    CRM_LIVE_DESK: live,
    console,
  };
  context.globalThis = context;
  context.window = context;
  vm.createContext(context);
  for (const file of ['shop-groups.js', 'pos-desk.js']) vm.runInContext(read('../ui/' + file), context, { filename: file });
  return context as {
    CrmPosDesk: {
      reset: () => void;
      page: (ctx: Record<string, unknown>) => string;
    };
  };
}

test('live Pro Shop starts empty and never paints the sample register', () => {
  const page = bootPos(true);
  const html = page.CrmPosDesk.page({
    esc: (value: unknown) => String(value ?? ''),
    money: (cents: number) => '$' + (cents / 100).toFixed(2),
    people: () => [],
    schoolId: () => 'waunakee',
    live: true,
    token: () => 'staff-token',
    api: () => Promise.resolve({ ok: false, status: 0, body: null, offline: true }),
    render() {},
    toast() {},
  });
  assert.equal(html.includes('LVLUP Team Tee'), false);
  assert.equal(html.includes('Rank belt'), false);
  assert.equal(html.includes('Riley Sample'), false);
  assert.match(html, /Loading the GymDesk Pro Shop|GymDesk Pro Shop catalog could not be loaded|No GymDesk Pro Shop items/);
});

test('preview Pro Shop still uses the sample register', () => {
  const page = bootPos(false);
  const html = page.CrmPosDesk.page({
    esc: (value: unknown) => String(value ?? ''),
    money: (cents: number) => '$' + (cents / 100).toFixed(2),
    people: () => [],
    schoolId: () => 'waunakee',
    live: false,
    api: null,
    render() {},
    toast() {},
  });
  assert.match(html, /LVLUP Team Tee/);
});

test('live Pro Shop source keeps GymDesk photos and drops seed SKUs', () => {
  const pos = read('../ui/pos-desk.js');
  const api = read('../src/pro-shop.ts');
  const css = read('../ui/portal.css');
  const shop = read('../migrations/058_pro_shop_catalog.sql');
  assert.match(pos, /function gymdeskCatalog\(/);
  assert.match(pos, /gymdeskProductId/);
  assert.match(pos, /uniform-dobok/);
  assert.match(pos, /item\.photoUrl \|\| item\.photo_url/);
  assert.match(pos, /\/v1\/shop\/inventory/);
  assert.match(pos, /pos-thumb/);
  assert.match(api, /photoUrl: \(row\.photo_url as string \| null\) \?\? null/);
  assert.equal(api.includes('imageUrl:'), false);
  assert.equal(pos.includes('image_url'), false);
  assert.match(shop, /photo_url text/);
  assert.equal(shop.includes('image_url'), false);
  assert.match(css, /\.pos-thumb \{/);
  assert.match(css, /body\[data-app="staff"\] \.card \{ padding: 10px 12px/);
  assert.match(css, /min-height: 44px/);
  assert.equal(read('../index.html').includes('sample-roster.js'), false);
});
