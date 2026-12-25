/**
 * Staff POS page. Preview register math and the nav wiring.
 * No live member, no card, no phone.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

await import('../ui/shop-groups.js');
await import('../ui/pos-desk.js');

const root = dirname(fileURLToPath(import.meta.url));
const staffJs = readFileSync(join(root, '../ui/staff.js'), 'utf8');
const staffHtml = readFileSync(join(root, '../preview/staff.html'), 'utf8');
const floorJs = readFileSync(join(root, '../ui/floor-desk.js'), 'utf8');
const profileJs = readFileSync(join(root, '../ui/profile-edit.js'), 'utf8');

const desk = (globalThis as typeof globalThis & {
  CrmPosDesk: {
    reset: () => void;
    page: (ctx: Record<string, unknown>) => string;
    handle: (act: string, el: { getAttribute: (name: string) => string | null }, ctx: Record<string, unknown>) => boolean;
    quoteCart: (lines: Array<{ priceCents: number; qty: number }>, promo: { kind: string; percent?: number; amountCents?: number | null } | null) => { subtotalCents: number; discountCents: number; totalCents: number; charged: boolean };
    applySaleToStock: (items: Array<Record<string, unknown>>, locationId: string, lines: Array<{ itemId: string; qty: number }>) => { ok: boolean; items: Array<Record<string, unknown>>; error: string };
    sampleItems: () => Array<{ id: string; stockQty: number | null; locations: Array<{ locationId: string; qty: number }> }>;
    onInput: (event: { target: { id?: string; value: string; getAttribute: (name: string) => string | null } }) => boolean;
    ownsHash: (hash: string) => boolean;
    openHash: (hash: string) => boolean;
    planSale: (items: Array<Record<string, unknown>>, locationId: string, lines: Array<{ itemId: string; qty: number; variant?: string }>) => { ok: boolean; items: Array<Record<string, unknown>>; short: Array<{ qty: number }>; error: string };
    applyDeskStatuses: (lines: Array<{ id: string; status: string; itemId: string; locationId: string; qty: number }>, ids: string[], status: string, actor: string, at: string) => { lines: Array<{ id: string; status: string }>; received: Array<{ itemId: string; qty: number }> };
    deskCounts: (lines: Array<{ status: string }>) => Record<string, number>;
    miscRevenue: (cat: string, locationId: string) => string;
  };
}).CrmPosDesk;

function ctx() {
  return {
    esc: (value: unknown) => String(value ?? ''),
    money: (cents: number) => '$' + (cents / 100).toFixed(2),
    people: () => [{ id: 'riley', first: 'Riley', last: 'Sample', school: 'waunakee' }],
    schoolId: () => 'waunakee',
    live: false,
    api: null as null,
    render() {},
    toast(_tone?: string, _text?: string) {},
  };
}

test('TEAM10 discounts the cart and the quote is never a charge', () => {
  const quote = desk.quoteCart(
    [{ priceCents: 2200, qty: 1 }, { priceCents: 1500, qty: 1 }],
    { kind: 'percent', percent: 10 },
  );
  assert.equal(quote.subtotalCents, 3700);
  assert.equal(quote.discountCents, 370);
  assert.equal(quote.totalCents, 3330);
  assert.equal(quote.charged, false);
});

test('a sale decrements only the selling school', () => {
  const before = desk.sampleItems();
  const sold = desk.applySaleToStock(before, 'waunakee', [{ itemId: 'pos-tee', qty: 2 }]);
  assert.equal(sold.ok, true);
  const tee = sold.items.find(row => row.id === 'pos-tee') as { stockQty: number; locations: Array<{ locationId: string; qty: number }> };
  assert.equal(tee.stockQty, 16);
  assert.equal(tee.locations.find(row => row.locationId === 'waunakee')?.qty, 4);
  assert.equal(tee.locations.find(row => row.locationId === 'eastmad')?.qty, 4);
  const belt = sold.items.find(row => row.id === 'pos-belt') as { stockQty: number };
  assert.equal(belt.stockQty, 14);
});

test('an empty school cannot sell, and a gift card sale does not invent stock', () => {
  const before = desk.sampleItems();
  const refused = desk.applySaleToStock(before, 'verona', [{ itemId: 'pos-spar', qty: 1 }]);
  assert.equal(refused.ok, false);
  assert.equal(refused.items, before);
  const gift = desk.applySaleToStock(before, 'waunakee', [{ itemId: 'pos-gift', qty: 1 }]);
  assert.equal(gift.ok, true);
  const card = gift.items.find(row => row.id === 'pos-gift') as { stockQty: number | null };
  assert.equal(card.stockQty, null);
});

test('the POS page shows a dry-run banner, the register, and inventory', () => {
  desk.reset();
  const html = desk.page(ctx());
  assert.match(html, /Practice register/);
  assert.match(html, /does not charge a card/);
  assert.match(html, /Register/);
  assert.match(html, /Inventory/);
  assert.match(html, /data-pos="register"/);
  const linkScheme = ['te', 'l:'].join('');
  assert.equal(html.includes(linkScheme), false);
  assert.equal(desk.handle('pos-tab', { getAttribute: (name) => (name === 'data-tab' ? 'inventory' : '') }, ctx()), true);
  const inventory = desk.page(ctx());
  assert.match(inventory, /data-pos="inventory"/);
  assert.match(inventory, /Waunakee/);
  assert.match(inventory, /Rank belt/);
  assert.match(inventory, /Cost n\/a/);
  assert.equal(inventory.includes(linkScheme), false);
});

test('completing a preview sale updates stock and states that nothing was charged', () => {
  desk.reset();
  const notes: string[] = [];
  const local = ctx();
  local.toast = (_tone: string, text: string) => { notes.push(text); };
  desk.onInput({ target: { value: 'pos-tee\tYM / Navy', getAttribute: (name) => (name === 'data-act' ? 'pos-variant' : 'pos-tee') } });
  assert.equal(desk.handle('pos-add', { getAttribute: (name) => (name === 'data-id' ? 'pos-tee' : '') }, local), true);
  assert.equal(desk.handle('pos-checkout', { getAttribute: () => '' }, local), true);
  const html = desk.page(local);
  assert.match(html, /Nothing was charged/);
  assert.match(html, /5 at this school/);
  assert.match(notes.join(' '), /Nothing was charged/);
});

test('the staff nav has a top-level POS item and the old spots link to it', () => {
  assert.match(staffJs, /\['pos', 'Pro Shop', 'bag', 'Shop'/);
  assert.match(staffJs, /act === 'open-pos'/);
  assert.match(staffHtml, /pos-desk\.js/);
  assert.match(floorJs, /Open Pro Shop inventory/);
  assert.match(floorJs, /Open Pro Shop orders/);
  assert.match(profileJs, /Open the Pro Shop register/);
  assert.equal(desk.ownsHash('#inventory'), true);
  assert.equal(desk.ownsHash('#fulfillment'), true);
  assert.equal(desk.ownsHash('#pos'), true);
  assert.equal(desk.ownsHash('#proshop'), false);
  assert.equal(desk.openHash('#inventory'), true);
});

test('a short sale keeps the pieces on hand and queues the rest to order', () => {
  const before = desk.sampleItems();
  const planned = desk.planSale(before, 'waunakee', [{ itemId: 'pos-tee', qty: 8, variant: 'YM / Navy' }]);
  assert.equal(planned.ok, true);
  assert.equal(planned.short.length, 1);
  assert.equal(planned.short[0].qty, 2);
  const tee = planned.items.find(row => row.id === 'pos-tee') as { stockQty: number; locations: Array<{ locationId: string; qty: number }> };
  assert.equal(tee.locations.find(row => row.locationId === 'waunakee')?.qty, 0);
  assert.equal(tee.stockQty, 12);
});

test('received adds stock once, and picked up closes the line', () => {
  const lines = [
    { id: 'desk-tee', status: 'needs_ordering', itemId: 'pos-tee', locationId: 'waunakee', qty: 2 },
    { id: 'desk-uni', status: 'ready_for_pickup', itemId: '', locationId: 'deforest', qty: 1 },
  ];
  const received = desk.applyDeskStatuses(lines, ['desk-tee'], 'received', 'Front desk', '2026-12-12');
  assert.equal(received.lines.find(row => row.id === 'desk-tee')?.status, 'received');
  assert.equal(received.received.length, 1);
  assert.equal(received.received[0].qty, 2);
  const again = desk.applyDeskStatuses(received.lines as typeof lines, ['desk-tee'], 'received', 'Front desk', '2026-12-12');
  assert.equal(again.received.length, 0);
  const closed = desk.applyDeskStatuses(lines, ['desk-uni'], 'picked_up', 'Front desk', '2026-12-12');
  assert.equal(closed.lines.find(row => row.id === 'desk-uni')?.status, 'picked_up');
  assert.equal(desk.deskCounts(closed.lines).picked_up, 1);
  assert.equal(desk.deskCounts(closed.lines).open, 1);
});

test('the fulfillment tab lists open lines and a misc charge stays a dry run', () => {
  desk.reset();
  assert.equal(desk.handle('pos-tab', { getAttribute: (name) => (name === 'data-tab' ? 'fulfillment' : '') }, ctx()), true);
  const html = desk.page(ctx());
  assert.match(html, /data-pos="fulfillment"/);
  assert.match(html, /Needs ordering/);
  assert.match(html, /Riley Sample/);
  assert.match(html, /Ready for pickup/);
  assert.equal(html.includes(['te', 'l:'].join('')), false);
  desk.reset();
  assert.equal(desk.handle('pos-misc', { getAttribute: () => '' }, ctx()), true);
  const misc = desk.page(ctx());
  assert.match(misc, /Other charge/);
  assert.match(misc, /Replacement card/);
  assert.match(misc, /does not charge a card/);
  assert.match(staffJs, /billingFlag === '1'/);
  assert.match(profileJs, /res\.body\.charged/);
  assert.equal(desk.miscRevenue('event', 'goninjaW'), 'gn_events');
  assert.equal(desk.miscRevenue('private_lesson', 'waunakee'), 'private_lessons');
  assert.equal(desk.miscRevenue('replacement_card', 'verona'), 'retail');
});
