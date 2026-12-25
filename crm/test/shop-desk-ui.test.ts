/**
 * The Pro Shop desk in live mode, against a stand-in server: one card per product, no size
 * chosen for staff, orders that survive a reload, and a sale whose stock step can be
 * finished later. Invented people only. Nothing here reaches a network or a card.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const MEMBER = uid(901);
const OTHER = uid(902);

type Row = Record<string, any>;
function row(n: number, name: string, label: string, over: Row = {}): Row {
  return {
    id: uid(n), sku: 'sku-' + n, name, brand: 'lvlup', category: 'Uniforms', description: name, priceCents: 5500, costCents: null, lowStockAt: 1,
    active: true, productGroup: null, variants: label ? [{ label }] : [], stockQty: 3, locations: [{ locationId: 'waunakee', qty: 3 }], gymdeskProductId: String(n), ...over,
  };
}

function boot(items: Row[], over: { answer?: (path: string, body: any) => any; schools?: string[]; school?: string | (() => string); promos?: Row[]; lines?: Row[] } = {}) {
  const fields: Record<string, { value: string }> = {};
  const context: Record<string, any> = {
    CRM_LIVE_DESK: true, console, crypto: globalThis.crypto, Intl, Date, Promise,
    document: { getElementById: (id: string) => fields[id] || null },
  };
  context.globalThis = context;
  vm.createContext(context);
  const calls: Array<{ path: string; body: any }> = [];
  const toasts: string[] = [];
  const server = { items, lines: over.lines || [] as Row[], open: [] as Row[] };
  const ok = (body: Row, status = 200) => ({ ok: true, status, body });
  const ctx = {
    esc: (value: unknown) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    money: (cents: number) => '$' + (cents / 100).toFixed(2),
    school: (id: string) => ({ name: id }),
    people: () => [{ id: MEMBER, first: 'Riley', last: 'Sample' }, { id: OTHER, first: 'Avery', last: 'Sample' }],
    schoolId: () => (typeof over.school === 'function' ? over.school() : over.school) || 'waunakee', live: true, token: () => 'token', render() {},
    toast: (_tone: string, text: string) => { toasts.push(text); },
    api(path: string, opts?: { method?: string; body?: any }) {
      const body = opts?.body;
      if (opts?.method === 'POST') calls.push({ path, body });
      const said = over.answer?.(path, body);
      if (said) return Promise.resolve(said);
      if (path === '/v1/shop/inventory' && !body) return Promise.resolve(ok({ items: server.items, schools: over.schools || ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'] }));
      if (path === '/v1/shop/promos') return Promise.resolve(ok({ promos: over.promos || [] }));
      if (path.startsWith('/v1/pos/categories')) return Promise.resolve(ok({ taxRateMilli: 5500 }));
      if (path === '/v1/pro-shop/desk' && !body) return Promise.resolve(ok({ lines: server.lines, more: false }));
      if (path === '/v1/pro-shop/sales/unfinished') return Promise.resolve(ok({ sales: server.open }));
      if (path === '/v1/pos/manual-payment') return Promise.resolve(ok({ persisted: true, paymentRef: 'abcdef12-0000', taxCents: body.expectedTotalCents - body.lineItems.reduce((sum: number, line: Row) => sum + line.amountCents * line.qty, 0), totalCents: body.expectedTotalCents }));
      if (path === '/v1/pro-shop/sales/stock') return Promise.resolve(ok(body.action === 'finish' ? { done: true, already: false, items: [], queued: [] } : { saved: true }));
      return Promise.resolve({ ok: false, status: 404, body: {} });
    },
  };
  for (const file of ['shop-groups.js', 'pos-desk.js']) vm.runInContext(read('../ui/' + file), context, { filename: file });
  const desk = context.CrmPosDesk;
  const tap = (act: string, attrs: Row = {}) => desk.handle(act, { getAttribute: (name: string) => attrs[name] ?? null }, ctx);
  const change = (act: string, id: string, value: string) => desk.onInput({ target: { value, getAttribute: (name: string) => (name === 'data-act' ? act : id) } });
  const type = (id: string, value: string) => desk.onInput({ target: { id, value, getAttribute: () => null } });
  const settle = async (): Promise<string> => { for (let i = 0; i < 60; i += 1) await Promise.resolve(); return desk.page(ctx); };
  const fill = (values: Record<string, string>) => { for (const [id, value] of Object.entries(values)) fields[id] = { value }; };
  const open = async (tab: string) => { await settle(); tap('pos-tab', { 'data-tab': tab }); await settle(); return settle(); };
  return { desk, groups: context.CrmShopGroups, calls, toasts, server, tap, change, type, settle, fill, fields, open };
}
const count = (html: string, find: RegExp) => (html.match(find) || []).length;

const dobok = [
  row(1, 'Dobok', 'AS'), row(2, '2. Dobok', 'YM', { stockQty: 0, locations: [{ locationId: 'waunakee', qty: 0 }] }), row(3, 'Dobok', 'YL'),
  row(4, 'Dobok', '000'), row(5, 'Dobok', '1'),
];

test('rows of one product make one card, sorted by size, and staff can move a row', () => {
  const { groups } = boot([]);
  const shape = (rows: Row[]) => groups.groupItems(rows).map((card: Row) => card.name + ': ' + card.options.map((o: Row) => o.label).join(' | '));
  assert.deepEqual([...shape(dobok)], ['Dobok: 000 | 1 | YM | YL | AS']);
  assert.deepEqual([...shape([row(1, 'Tee', 'Red, YL'), row(2, 'Tee', 'Black, AS'), row(3, 'Tee', 'Red, YM'), row(4, 'Tee', 'S', { category: 'Apparel' })])],
    ['Tee: Black, AS | Red, YM | Red, YL', 'Tee: S'], 'the same name in another category is another product');
  assert.deepEqual([...shape([row(1, 'Tee Red', 'YM', { productGroup: 'Tee' }), row(2, 'Tee', 'YL'), row(3, 'Tee', 'AS', { productGroup: 'Coach tee' })])],
    ['Tee: YM | YL', 'Coach tee: AS']);
});

test('two rows of the same size are one choice from the row this school has, and both stay in Inventory', async () => {
  const twins = [row(1, 'Dobok', 'YM', { stockQty: 4, locations: [{ locationId: 'verona', qty: 4 }, { locationId: 'waunakee', qty: 0 }] }), row(2, 'Dobok', 'ym', { stockQty: 1, locations: [{ locationId: 'waunakee', qty: 1 }] })];
  const desk = boot(twins);
  desk.tap('pos-add', { 'data-id': uid(1) });
  await desk.settle();
  desk.tap('pos-add', { 'data-id': uid(1) });
  desk.tap('pos-pay', { 'data-id': 'cash' });
  await desk.settle();
  desk.tap('pos-checkout');
  await desk.settle();
  assert.equal(desk.calls.find(call => call.body.action === 'start')?.body.lines[0].itemId, uid(2));
  const html = await desk.open('inventory');
  assert.equal(count(html, /class="pos-inv-row"/g), 2);
  const priced = boot([]).groups.groupItems([row(1, 'Belt', 'Blue', { priceCents: 1000 }), row(2, 'Belt', 'Blue', { priceCents: 1500 })]);
  assert.equal(priced[0].options.length, 2, 'different prices are never merged');
});

test('a size must be chosen before Add, and a hidden item is not on the register', async () => {
  const desk = boot([...dobok, row(9, 'Old gloves', 'S', { active: false })]);
  await desk.settle();
  const before = await desk.settle();
  assert.equal(count(before, /class="card pos-product"/g), 1);
  assert.doesNotMatch(before, /Old gloves| selected>/);
  assert.match(before, /<option value="">Choose one<\/option>/);
  assert.match(before, /YM · 0 here/);
  assert.match(before, /data-act="pos-add" data-id="[^"]+" disabled>Choose a size first/);
  desk.tap('pos-add', { 'data-id': uid(1) });
  assert.match(desk.toasts.join(), /Choose a size or color first/);
  assert.match(await desk.settle(), /Cart is empty/);
  desk.change('pos-variant', uid(1), uid(2) + '\tYM');
  desk.tap('pos-add', { 'data-id': uid(1) });
  const after = await desk.settle();
  assert.match(after, /YM · ×1/);
  assert.match(after, /1 not here\. It goes on Orders/);
  assert.match(await desk.open('inventory'), /Dobok/);
  desk.tap('pos-inv-filter', { 'data-id': 'hidden' });
  const hidden = await desk.settle();
  assert.match(hidden, /Old gloves/);
  assert.doesNotMatch(hidden, /Dobok/);
});

test('an item hidden after it went in the cart stops the sale before money', async () => {
  const items = [row(1, 'Bow', '')];
  const desk = boot(items);
  await desk.settle();
  desk.tap('pos-add', { 'data-id': uid(1) });
  desk.server.items = [{ ...items[0], active: false }];
  desk.tap('pos-hide', { 'data-id': uid(1), 'data-on': '' });
  await desk.settle();
  assert.match(desk.toasts.join(), /Not saved/, 'the stand-in server refuses the hide');
  const gone = boot([row(2, 'Bow', '', { active: true })], { answer: path => (/group/.test(path) ? { ok: true, status: 200, body: { items: [row(2, 'Bow', '', { active: false })] } } : null) });
  await gone.settle();
  gone.tap('pos-add', { 'data-id': uid(2) });
  gone.tap('pos-hide', { 'data-id': uid(2), 'data-on': '' });
  assert.match(await gone.settle(), /No longer in the shop/);
  gone.tap('pos-checkout');
  await gone.settle();
  assert.equal(gone.calls.some(call => /pos\/|sales/.test(call.path)), false);
});

test('a sale is noted before the money and finished after it, and short pieces are named', async () => {
  const desk = boot([row(1, 'Bow', '')], {
    answer: (_path, body) => (body?.action === 'finish' ? { ok: true, status: 200, body: { done: true, items: [{ itemId: uid(1), stockQty: 0, locations: [{ locationId: 'waunakee', qty: 0 }] }], queued: [{ itemName: 'Bow', variant: '', qty: 2 }] } } : null),
  });
  await desk.settle();
  desk.tap('pos-add', { 'data-id': uid(1) });
  desk.tap('pos-checkout');
  const html = await desk.settle();
  assert.deepEqual(desk.calls.map(call => call.path + (call.body.action ? ' ' + call.body.action : '')), ['/v1/pro-shop/sales/stock start', '/v1/pos/manual-payment', '/v1/pro-shop/sales/stock finish']);
  assert.equal(desk.calls[0].body.saleKey, desk.calls[2].body.saleKey);
  assert.match(html, /cash recorded\. Still to order: Bow × 2\. See Orders\./);
  assert.match(html, /0 at this school/);
});

/** A stand-in answer that waits until the test lets it go. */
function gate(value: any) {
  let open = (_value?: any) => {};
  const wait = new Promise(resolve => { open = () => resolve(value); });
  return { wait, open };
}
const methodsFor = (path: string) => (path.startsWith('/v1/payment-methods') ? {
  ok: true, status: 200, body: { methods: [{ id: path.includes(OTHER) ? 'card-other' : 'card-riley', label: path.includes(OTHER) ? 'Visa ending 2222' : 'Visa ending 1111', methodType: 'card', expMonth: 8, expYear: 2099, isDefault: true }] },
} : null);

test('Charge on another member while a sale is starting changes nothing about that sale', async () => {
  for (const method of ['cash', 'card']) {
    const start = gate({ ok: true, status: 200, body: { saved: true } });
    const desk = boot([row(1, 'Bow', '')], {
      answer: (path, body) => methodsFor(path) || (body?.action === 'start' ? start.wait : path === '/v1/pos/charge' ? { ok: true, status: 200, body: { charged: true, invoiceNumber: 'pos1', methodLabel: 'Visa ending 1111' } } : null),
    });
    await desk.settle();
    desk.tap('pos-add', { 'data-id': uid(1) });
    if (method === 'card') desk.tap('pos-member', { 'data-id': MEMBER });
    desk.tap('pos-pay', { 'data-id': method });
    await desk.settle();
    desk.tap('pos-checkout');
    await desk.settle();
    desk.desk.startCharge(OTHER, 'waunakee');
    assert.match(desk.toasts.at(-1) || '', /still being saved/);
    desk.tap('pos-new-sale');
    desk.tap('pos-member', { 'data-id': OTHER });
    await desk.settle();
    start.open();
    const html = await desk.settle();
    const money = desk.calls.filter(call => /\/v1\/pos\//.test(call.path));
    assert.equal(money.length, 1);
    assert.equal(money[0].path, method === 'card' ? '/v1/pos/charge' : '/v1/pos/manual-payment');
    if (method === 'card') assert.deepEqual([money[0].body.memberId, money[0].body.paymentMethodId], [MEMBER, 'card-riley']);
    else assert.deepEqual([money[0].body.method, money[0].body.memberId], ['cash', undefined]);
    assert.match(html, method === 'card' ? /Riley Sample · Waunakee · Visa ending 1111/ : /Guest · Waunakee · Cash/);
    assert.equal(desk.calls.at(-1)?.body.buyerName, method === 'card' ? 'Riley Sample' : 'Guest');
    desk.desk.startCharge(OTHER, 'waunakee');
    await desk.settle();
    assert.match(await desk.settle(), /Visa ending 2222/, 'the next charge can start once the sale is done');
  }
});

test('Charge waits while the last payment is unclear, and a page error frees the register', async () => {
  const lost = boot([row(1, 'Bow', '')], { answer: path => (/manual/.test(path) ? { ok: false, status: 0, offline: true, body: null } : null) });
  await lost.settle();
  lost.tap('pos-add', { 'data-id': uid(1) });
  lost.tap('pos-checkout');
  await lost.settle();
  lost.desk.startCharge(OTHER, 'waunakee');
  assert.match(lost.toasts.at(-1) || '', /not settled/);
  assert.match(await lost.settle(), /Sale for Guest/);

  const broken = boot([row(1, 'Bow', '')], { answer: path => (/manual/.test(path) ? Promise.reject(new Error('broken')) : null) });
  await broken.settle();
  broken.tap('pos-add', { 'data-id': uid(1) });
  broken.tap('pos-checkout');
  const html = await broken.settle();
  assert.match(html, /may or may not be saved/);
  assert.doesNotMatch(html, /Working…/);
  const after = boot([row(1, 'Bow', '')], { answer: (_path, body) => (body?.action === 'finish' ? Promise.reject(new Error('broken')) : null) });
  await after.settle();
  after.tap('pos-add', { 'data-id': uid(1) });
  after.tap('pos-checkout');
  assert.match(await after.settle(), /The sale went through[\s\S]*Do not ring it up again/);
  assert.match(await after.settle(), /Cart is empty/);
});

test('a sale that comes to nothing is saved as no charge, even with Card on file chosen', async () => {
  const desk = boot([row(1, 'Bow', '')], { promos: [{ code: 'FREE', kind: 'percent', percent: 100, amountCents: null, active: true, brand: 'shared', startsAt: null, endsAt: null }] });
  await desk.settle();
  desk.tap('pos-add', { 'data-id': uid(1) });
  desk.tap('pos-pay', { 'data-id': 'card' });
  desk.type('pos-promo', 'free');
  await desk.settle();
  desk.tap('pos-checkout');
  assert.match(await desk.settle(), /Sale completed with no charge/);
  assert.deepEqual(desk.calls.map(call => call.body.method), ['none', 'none']);
});

test('a refused start takes no payment, and a refused payment drops the sale', async () => {
  const refused = boot([row(1, 'Bow', '')], { answer: (_path, body) => (body?.action === 'start' ? { ok: false, status: 403, body: { error: { message: 'That school is outside your access.' } } } : null) });
  await refused.settle();
  refused.tap('pos-add', { 'data-id': uid(1) });
  refused.tap('pos-checkout');
  assert.match(await refused.settle(), /outside your access\. No payment was taken/);
  assert.equal(refused.calls.length, 1);

  const declined = boot([row(1, 'Bow', '')], { answer: path => (/manual/.test(path) ? { ok: false, status: 400, body: { error: { message: 'Not recorded.' } } } : null) });
  await declined.settle();
  declined.tap('pos-add', { 'data-id': uid(1) });
  declined.tap('pos-checkout');
  const html = await declined.settle();
  assert.equal(declined.calls.at(-1)?.body.action, 'drop');
  assert.match(html, /×1/, 'the cart is kept');
});

test('when the stock step never answers, staff are sent to Orders to finish it, not to sell it again', async () => {
  const desk = boot([row(1, 'Bow', '')], { answer: (_path, body) => (body?.action === 'finish' && body.lines ? { ok: false, status: 0, offline: true, body: null } : null) });
  await desk.settle();
  desk.tap('pos-add', { 'data-id': uid(1) });
  desk.tap('pos-checkout');
  const html = await desk.settle();
  assert.equal(desk.calls.filter(call => call.body.action === 'finish').length, 2, 'one more try by itself');
  assert.equal(desk.calls.some(call => /adjust/.test(call.path)), false, 'never a second way of taking the same stock');
  assert.match(html, /cash recorded\. Stock did not update\. Open Orders and press Update stock/);
  assert.match(html, /Cart is empty/);

  const saleKey = desk.calls[0].body.saleKey;
  desk.server.open = [{ saleKey, locationId: 'waunakee', buyerName: 'Riley <b>', method: 'cash', lines: [{ name: 'Bow', variant: '', qty: 1 }], startedAt: '2026-12-24T21:05:00Z' }];
  const orders = await desk.open('fulfillment');
  assert.match(orders, /Sales to finish/);
  assert.match(orders, /Riley &lt;b>/);
  assert.match(orders, /Dec 24, 3:05\sPM/);
  desk.tap('pos-sale-drop', { 'data-id': saleKey });
  assert.match(await desk.settle(), /Remove without changing stock\?/, 'removing asks first');
  desk.server.open = [];
  desk.tap('pos-sale-finish', { 'data-id': saleKey });
  assert.doesNotMatch(await desk.settle(), /Sales to finish/);
  assert.deepEqual({ ...desk.calls.at(-1)?.body }, { action: 'finish', saleKey });
});

test('a card that may have been charged says what to look for, not that it was charged', async () => {
  const desk = boot([row(1, 'Bow', '')]);
  const sale = { locationId: 'waunakee', buyerName: 'Riley Sample', method: 'card', lines: [{ name: 'Bow', variant: '', qty: 1 }], startedAt: '2026-12-24T21:05:00Z' };
  desk.server.open = [{ ...sale, saleKey: 'pos-unsure-01', checkInvoice: 'posabc<1' }];
  const unsure = await desk.open('fulfillment');
  assert.match(unsure, /may or may not have been charged\. Look for posabc&lt;1 in Authorize\.net first/);
  assert.doesNotMatch(unsure, /The card was charged/);
  desk.server.open = [{ ...sale, saleKey: 'pos-paid-0001', checkInvoice: null }];
  assert.match(await desk.open('fulfillment'), /The card was charged\./);
});

const line = (over: Row = {}): Row => ({
  id: uid(50), buyerName: 'Avery Sample', itemName: 'Dobok', variant: 'YM', locationId: 'waunakee', soldOn: '2026-12-24', status: 'needs_ordering', note: '', kind: 'sold_short', qty: 1,
  itemId: uid(1), actor: 'desk@example.test', statusAt: '2026-12-24T21:05:00Z', fromSale: true, ...over,
});

test('orders come from the server after a reload, and a failed save is never shown as saved', async () => {
  let reply: any = { ok: false, status: 500, body: {} };
  const answer = (path: string) => (path === '/v1/pro-shop/desk/status' ? reply : null);
  const first = boot(dobok, { lines: [line(), line({ id: uid(51), locationId: 'verona', buyerName: 'Verona Sample' })], answer });
  const html = await first.open('fulfillment');
  assert.match(html, /Avery Sample/);
  assert.match(html, /Dec 24, 2026/);
  assert.doesNotMatch(html, /Verona Sample/, 'the school at the top of the page is the one shown');
  first.change('pos-desk-one', uid(50), 'ordered');
  const failed = await first.settle();
  assert.match(first.toasts.join(), /Not saved/);
  assert.match(failed, /<option value="needs_ordering" selected>/);
  reply = { ok: true, status: 200, body: { lines: [line({ status: 'canceled' })], moved: 1, short: [] } };
  first.change('pos-desk-one', uid(50), 'canceled');
  await first.settle();
  assert.match(first.toasts.at(-1) || '', /Refund the family separately/);
  first.tap('pos-desk-filter', { 'data-id': 'all' });
  assert.match(await first.settle(), /Undo last step/);
  first.tap('pos-desk-undo', { 'data-id': uid(50) });
  await first.settle();
  assert.deepEqual({ ids: [...first.calls.at(-1)!.body.ids], undo: first.calls.at(-1)!.body.undo }, { ids: [uid(50)], undo: true });

  const down = boot([], { answer: path => (path === '/v1/pro-shop/desk' ? { ok: false, status: 0, offline: true, body: null } : null) });
  assert.match(await down.open('fulfillment'), /Orders did not load[\s\S]*Try again/);
  const two = boot(dobok, { schools: ['waunakee'], lines: [line()] });
  assert.doesNotMatch(await two.open('fulfillment'), /data-act="pos-desk-school" data-id="verona"/);
});

test('a bulk change sends only the ticked orders on screen', async () => {
  let school = 'verona';
  const desk = boot(dobok, {
    school: () => school,
    lines: [line({ id: uid(51), locationId: 'verona', buyerName: 'Verona Sample' }), line()],
    answer: (path, body) => (path === '/v1/pro-shop/desk/status' ? { ok: true, status: 200, body: { lines: [], moved: 0, short: [] } } : null),
  });
  await desk.open('fulfillment');
  desk.tap('pos-desk-check', { 'data-id': uid(51) });
  assert.match(await desk.settle(), /Move 1 selected to/);
  school = 'waunakee';
  desk.tap('pos-desk-check', { 'data-id': uid(50) });
  await desk.settle();
  desk.tap('pos-desk-check', { 'data-id': uid(50) });
  assert.match(await desk.settle(), /Move 1 selected to/);
  desk.fill({ 'pos-desk-bulk': 'canceled' });
  desk.tap('pos-desk-bulk');
  await desk.settle();
  assert.deepEqual([...desk.calls.at(-1)!.body.ids], [uid(50)]);
  desk.tap('pos-desk-check', { 'data-id': uid(50) });
  assert.match(await desk.settle(), /Move 1 selected to/);
  assert.doesNotMatch(await desk.open('fulfillment'), /selected to/, 'opening the tab starts with nothing ticked');
});

test('a special order links to the size picked, and a retry keeps the same number', async () => {
  let reply: any = { ok: false, status: 0, offline: true, body: null };
  const desk = boot(dobok, { answer: (path, body) => (path === '/v1/pro-shop/desk' && body ? reply : null) });
  await desk.open('fulfillment');
  desk.tap('pos-order');
  assert.match(await desk.settle(), /<option value="Dobok · YM"><\/option>/);
  desk.fill({ 'pos-order-who': 'Riley Sample', 'pos-order-item': 'Dobok · YM', 'pos-order-size': '', 'pos-order-qty': '2', 'pos-order-school': 'waunakee', 'pos-order-note': '' });
  desk.tap('pos-order-save');
  desk.tap('pos-order-save');
  assert.match(await desk.settle(), /value="Riley Sample"/, 'what was typed is still there');
  reply = { ok: true, status: 201, body: { line: line({ id: uid(60), buyerName: 'Riley Sample', fromSale: false }) } };
  desk.tap('pos-order-save');
  const html = await desk.settle();
  assert.equal(desk.calls.length, 2, 'a second tap while saving does nothing');
  assert.equal(desk.calls[0].body.requestKey, desk.calls[1].body.requestKey);
  assert.deepEqual([desk.calls[1].body.itemId, desk.calls[1].body.variant, desk.calls[1].body.qty], [uid(2), 'YM', 2]);
  assert.match(html, /Riley Sample/);
});

test('stock changes send what was counted, only for the staff member’s schools', async () => {
  const desk = boot([row(1, 'Bow', '', { stockQty: 12 })], {
    schools: ['waunakee', 'verona'],
    answer: (path, body) => (/adjust/.test(path) ? { ok: true, status: 200, body: { persisted: true, stockQty: 9, locations: [{ locationId: 'waunakee', qty: body.counted ?? 0 }] } } : null),
  });
  await desk.open('inventory');
  desk.tap('pos-adjust', { 'data-id': uid(1) });
  const form = await desk.settle();
  assert.match(form, /Waunakee has 3\. 9 not assigned to a school/);
  assert.match(form, /<option value="waunakee" selected>/);
  assert.doesNotMatch(form, /<option value="deforest"/);
  const save = async (values: Record<string, string>) => {
    desk.fill({ 'pos-adj-school': 'waunakee', 'pos-adj-note': '', ...values });
    desk.tap('pos-adj-save');
    await desk.settle();
    const body = { ...desk.calls.at(-1)?.body };
    for (const id of Object.keys(desk.fields)) delete desk.fields[id];
    desk.tap('pos-adjust', { 'data-id': uid(1) });
    return body;
  };
  assert.equal((await save({ 'pos-adj-reason': 'count', 'pos-adj-qty': '0' })).counted, 0);
  assert.equal((await save({ 'pos-adj-reason': 'adjust', 'pos-adj-qty': '-2' })).delta, -2);
  assert.equal((await save({ 'pos-adj-reason': 'assigned', 'pos-adj-qty': '4' })).qty, 4);
  const sent = desk.calls.length;
  await save({ 'pos-adj-reason': 'transfer', 'pos-adj-qty': '1', 'pos-adj-to': '' });
  await save({ 'pos-adj-reason': 'received', 'pos-adj-qty': 'two' });
  assert.equal(desk.calls.length, sent);
  assert.match(desk.toasts.join(), /Choose the school it is moving to.*Enter a whole number/);
});

test('a product is saved once with all its sizes, and an edit sends only what changed', async () => {
  const desk = boot([row(1, 'Tee', 'YM', { costCents: 900 }), row(2, 'Tee', 'YL', { priceCents: 6000 })], {
    answer: (path, body) => (/inventory/.test(path) && body ? { ok: true, status: 200, body: { items: [row(body.ids?.length ? 1 : 9, body.shared.name, 'YM')] } } : null),
  });
  const base = { 'pos-item-brand': 'lvlup', 'pos-item-description': 'Tee', 'pos-item-photo': '', 'pos-item-cost': '', 'pos-item-low': '1', 'pos-item-colors': '', 'pos-item-sku': '' };
  await desk.open('inventory');
  desk.tap('pos-new');
  desk.fill({ ...base, 'pos-item-name': 'Hoodie', 'pos-item-category': 'Apparel', 'pos-item-price': '45', 'pos-item-sizes': 'YM, YL, ym', 'pos-item-colors': 'Red, Black' });
  desk.tap('pos-item-save');
  await desk.settle();
  assert.equal(desk.calls[0].path, '/v1/shop/inventory/group');
  assert.deepEqual([...desk.calls[0].body.sizes.map((size: Row) => size.label)], ['Red, YM', 'Red, YL', 'Black, YM', 'Black, YL']);
  assert.equal(desk.calls[0].body.shared.priceCents, 4500);

  desk.tap('pos-edit-card', { 'data-id': uid(1) });
  desk.fill({ ...base, 'pos-item-name': 'Team tee', 'pos-item-category': '__keep__', 'pos-item-price': '', 'pos-item-sizes': 'AS' });
  assert.match(await desk.settle(), /Price for the new sizes/);
  desk.tap('pos-item-save');
  await desk.settle();
  assert.equal(desk.calls.length, 1, 'which of the two prices is never guessed');
  assert.match(desk.toasts.at(-1) || '', /Enter the price for the new sizes/);
  desk.fill({ 'pos-item-new-price': '62' });
  desk.tap('pos-item-save');
  await desk.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(desk.calls[1].body)), { ids: [uid(1), uid(2)], shared: { name: 'Team tee', category: 'Uniforms' }, sizes: [{ label: 'AS', size: 'AS', priceCents: 6200 }] }, 'the two prices are left alone');
});

test('a color typed on a size is part of what staff choose', async () => {
  const items = [row(1, 'Tee', 'YM', { variants: [{ label: 'YM', size: 'YM' }] }), row(2, 'Tee', 'YM', { variants: [{ label: 'YM', size: 'YM' }] })];
  const desk = boot(items, {
    answer: (path, body) => (path === '/v1/shop/inventory' && body ? { ok: true, status: 200, body: { item: { ...items[0], id: body.id, variants: body.variants } } } : null),
  });
  const form = { 'pos-item-name': 'Tee', 'pos-item-brand': 'lvlup', 'pos-item-category': '__keep__', 'pos-item-description': 'Tee', 'pos-item-photo': '', 'pos-item-cost': '', 'pos-item-low': '1', 'pos-item-price': '55', 'pos-item-size': 'YM', 'pos-item-rank': '', 'pos-item-group': '' };
  await desk.open('inventory');
  for (const [id, color] of [[uid(1), 'Navy'], [uid(2), 'Red']]) {
    desk.tap('pos-edit', { 'data-id': id });
    desk.fill({ ...form, 'pos-item-color': color });
    desk.tap('pos-item-save');
    await desk.settle();
  }
  assert.deepEqual([desk.calls[0].body.variants[0].label, desk.calls[1].body.variants[0].label], ['Navy, YM', 'Red, YM']);
  const register = await desk.open('register');
  assert.match(register, />Navy, YM · 3 here</);
  assert.match(register, />Red, YM · 3 here</);
  for (const id of Object.keys(desk.fields)) delete desk.fields[id];
  desk.tap('pos-edit', { 'data-id': uid(1) });
  const again = await desk.settle();
  assert.match(again, /id="pos-item-size" value="YM"/);
  assert.match(again, /id="pos-item-color" value="Navy"/);
  desk.fill({ ...form, 'pos-item-color': 'Black' });
  desk.tap('pos-item-save');
  await desk.settle();
  assert.equal(desk.calls[2].body.variants[0].label, 'Black, YM', 'a new color replaces the old one');
});

test('changing the price of a size sends no sizes, no count, and no card name', async () => {
  const desk = boot([row(1, 'Tee', 'YM / Navy', { variants: [{ label: 'YM / Navy', size: 'YM', color: '#1e3a8a' }] })], {
    answer: (path, body) => (path === '/v1/shop/inventory' && body ? { ok: true, status: 200, body: { item: row(1, 'Tee', 'YM / Navy') } } : null),
  });
  await desk.open('inventory');
  desk.tap('pos-edit', { 'data-id': uid(1) });
  await desk.settle();
  const form = { 'pos-item-name': 'Tee', 'pos-item-brand': 'lvlup', 'pos-item-category': '__keep__', 'pos-item-description': 'Tee', 'pos-item-photo': '', 'pos-item-cost': '', 'pos-item-low': '1', 'pos-item-price': '20', 'pos-item-size': 'YM / Navy', 'pos-item-color': '#1e3a8a', 'pos-item-rank': '', 'pos-item-group': '' };
  desk.fill(form);
  desk.tap('pos-item-save');
  await desk.settle();
  assert.deepEqual(['variants', 'stockQty', 'productGroup', 'sku'].filter(key => key in desk.calls[0].body), []);
  assert.equal(desk.calls[0].body.priceCents, 2000);
  desk.tap('pos-edit', { 'data-id': uid(1) });
  desk.fill({ ...form, 'pos-item-size': 'YL / Navy', 'pos-item-group': 'Navy gear' });
  desk.tap('pos-item-save');
  await desk.settle();
  assert.equal(desk.calls[1].body.productGroup, 'Navy gear');
  assert.equal(desk.calls[1].body.variants[0].label, 'YL / Navy');
});

test('a promo code that does not count here says why and takes nothing off', async () => {
  const promo = (code: string, over: Row) => ({ code, kind: 'percent', percent: 50, amountCents: null, active: true, brand: 'shared', startsAt: null, endsAt: null, ...over });
  const desk = boot([row(1, 'Bow', '', { priceCents: 1000 })], {
    promos: [promo('OLD', { endsAt: '2025-01-15T18:00:00Z' }), promo('SOON', { startsAt: '2099-01-15T18:00:00Z' }), promo('NINJA', { brand: 'goninja' }), promo('OFF', { active: false }), promo('GOOD', { brand: 'lvlup' })],
  });
  await desk.settle();
  desk.tap('pos-add', { 'data-id': uid(1) });
  const say = (code: string) => { desk.type('pos-promo', code); return desk.settle(); };
  assert.match(await say('old'), /ended January 15\. No discount is applied[\s\S]*\$10\.55/);
  assert.match(await say('SOON'), /starts January 15/);
  assert.match(await say('NINJA'), /only for Go Ninja schools/);
  assert.match(await say('OFF'), /turned off/);
  assert.match(await say('WHAT'), /not found/);
  const good = await say('good');
  assert.doesNotMatch(good, /No discount is applied/);
  assert.match(good, /−\$5\.00/);
});

test('the register shows a page of products at a time', async () => {
  const desk = boot(Array.from({ length: 30 }, (_, n) => row(100 + n, 'Product ' + n, '')));
  await desk.settle();
  assert.equal(count(await desk.settle(), /class="card pos-product"/g), 24);
  desk.tap('pos-more');
  assert.equal(count(await desk.settle(), /class="card pos-product"/g), 30);
});

test('the old Floor Desk shop editor is gone, so it cannot blank sizes or counts', () => {
  const floor = read('../ui/floor-desk.js');
  assert.doesNotMatch(floor, /\/v1\/shop\/inventory|variants: \[\]|shop-inv-save/);
  for (const page of ['../index.html', '../preview/staff.html']) {
    const html = read(page);
    assert.ok(html.indexOf('ui/shop-groups.js') > 0 && html.indexOf('ui/shop-groups.js') < html.indexOf('ui/pos-desk.js'), page);
  }
});

test('a first tuition payment opens filled in, is booked as tuition, and beats boxes left on the screen', async () => {
  const desk = boot([row(1, 'Bow', '')]);
  await desk.settle();
  desk.fill({ 'pos-misc-desc': 'Old text', 'pos-misc-amt': '5', 'pos-misc-cat': '' });
  desk.desk.startCharge(OTHER, 'waunakee', { cat: 'tuition', amount: '109.00', desc: 'LVLUP Monthly $209.00. Same-day intro credit -$100.00.' });
  const html = desk.desk.page({ esc: String, money: String, school: (id: string) => ({ name: id }), people: () => [{ id: OTHER, first: 'Avery', last: 'Sample' }], schoolId: () => 'waunakee', live: true, token: () => 'token', render() {}, toast() {}, api: () => new Promise(() => {}) });
  assert.match(html, /id="pos-misc-amt" value="109\.00"/);
  assert.match(html, /<option value="tuition" selected>Tuition/);
  desk.fill({ 'pos-misc-desc': 'LVLUP Monthly $209.00. Same-day intro credit -$100.00.', 'pos-misc-amt': '109.00', 'pos-misc-cat': 'tuition', 'pos-misc-note': '' });
  desk.tap('pos-pay', { 'data-id': 'cash' });
  desk.tap('pos-misc-save');
  await desk.settle();
  const paid = desk.calls.find(call => call.path === '/v1/pos/manual-payment')!.body;
  assert.deepEqual([paid.memberId, paid.expectedTotalCents, paid.lineItems[0].category, paid.lineItems[0].description, paid.lineItems[0].amountCents],
    [OTHER, 10900, 'tuition', 'LVLUP Monthly $209.00. Same-day intro credit -$100.00.', 10900]);
});

for (const how of ['as it opened', 'with another amount', 'for something else', 'by card'] as const) {
  test('a first payment for two children names each membership, unless staff change what it is for: ' + how, async () => {
    const desk = boot([row(1, 'Bow', '')]);
    await desk.settle();
    const parts = [{ membershipId: 'ms-1', cents: 10000, desc: 'Avery. 2027 Standard $200.00.' }, { membershipId: 'ms-2', cents: 10000, desc: 'Ben. 2027 Standard $200.00.' }];
    desk.desk.startCharge(OTHER, 'waunakee', { cat: 'tuition', amount: '200.00', desc: 'First payments', parts });
    desk.fill({ 'pos-misc-desc': 'First payments', 'pos-misc-amt': how === 'with another amount' ? '150.00' : '200.00', 'pos-misc-cat': how === 'for something else' ? '' : 'tuition', 'pos-misc-note': '' });
    if (how === 'by card') {
      desk.tap('pos-misc-save');
      await desk.settle();
      assert.equal(desk.calls.some(call => call.path === '/v1/pos/manual-payment'), false, 'no card is chosen, so nothing is taken');
      desk.fill({ 'pos-misc-desc': 'First payments', 'pos-misc-amt': '200.00', 'pos-misc-cat': 'tuition', 'pos-misc-note': '' });
    }
    desk.tap('pos-pay', { 'data-id': 'cash' });
    desk.tap('pos-misc-save');
    await desk.settle();
    const paid = desk.calls.find(call => call.path === '/v1/pos/manual-payment')!.body;
    const lines = JSON.parse(JSON.stringify(paid.lineItems)).map((line: any) => [line.membershipId, line.amountCents, line.description]);
    assert.deepEqual(lines, how === 'with another amount' ? [[undefined, 15000, 'First payments']] : how === 'for something else' ? [[undefined, 20000, 'First payments']]
      : [['ms-1', 10000, 'Avery. 2027 Standard $200.00.'], ['ms-2', 10000, 'Ben. 2027 Standard $200.00.']]);
    assert.equal(paid.expectedTotalCents, how === 'with another amount' ? 15000 : 20000);
  });
}
