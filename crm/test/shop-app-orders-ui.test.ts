/**
 * Pro Shop, Orders and the register, for orders a family paid in the members app: the Needs fulfilling
 * chip, the tag and the order number, the three buttons, the question a cancel has to answer, the sale
 * that cannot be removed, and the note at the register. Against a stand-in server.
 * Invented people only. Nothing here reaches a network or a card.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SAM = uid(901);
const AVA = uid(902);
const PAYMENT = uid(700);

type Row = Record<string, any>;
const item = (n: number, name: string): Row => ({
  id: uid(n), sku: 'sku-' + n, name, brand: 'lvlup', category: 'Gear', description: name, priceCents: 4000, costCents: null, lowStockAt: 1,
  active: true, productGroup: null, variants: [{ label: 'M' }], stockQty: 3, locations: [{ locationId: 'waunakee', qty: 3 }], gymdeskProductId: String(n),
});

/** An Orders line as the server sends it. */
const line = (n: number, over: Row = {}): Row => ({
  id: uid(n), buyerName: 'Avery Alder', itemName: 'Bo staff', variant: '', locationId: 'waunakee', soldOn: '2026-12-28', status: 'needs_ordering', note: '', kind: 'special', qty: 1,
  itemId: uid(1), actor: 'desk@example.test', statusAt: '2026-12-28T21:05:00Z', fromSale: false, stockAddedQty: 0, stockRemovedQty: 0, ...over,
});
/** A line of an order paid in the app. `place` is its place in the order, from 0. */
const appLine = (n: number, order: number, place: number, over: Row = {}): Row => line(n, {
  buyerName: 'Sam Alder', itemName: 'Sparring Gloves', variant: 'M', status: 'received', kind: 'sold_short', fromSale: true, fromApp: true, stockAddedQty: 1,
  note: 'Paid in the app. Set it aside for pickup.', appOrder: { number: order, leftCents: 4220, paymentRef: PAYMENT, lineNo: place + 1, canRefund: true }, ...over,
});

/** A line in the answer to a status change: the server sends no order and no money with it. */
const answered = ({ appOrder: _left, ...rest }: Row): Row => rest;

function boot(over: { lines?: Row[]; open?: Row[]; owed?: Record<string, Row[] | null>; status?: (body: Row) => Row; sales?: Row | null } = {}) {
  const fields: Record<string, { value: string }> = {};
  const context: Record<string, any> = {
    CRM_LIVE_DESK: true, console, crypto: globalThis.crypto, Intl, Date, Promise,
    document: { getElementById: (id: string) => fields[id] || null },
  };
  context.globalThis = context;
  vm.createContext(context);
  const posts: Array<{ path: string; body: Row }> = [];
  const gets: string[] = [];
  const toasts: string[] = [];
  const server = { lines: over.lines || [] as Row[], open: over.open || [] as Row[] };
  const ok = (body: Row, status = 200) => ({ ok: true, status, body });
  const ctx = {
    esc: (value: unknown) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    money: (cents: number) => '$' + (cents / 100).toFixed(2),
    school: (id: string) => ({ name: id }),
    people: () => [{ id: SAM, first: 'Sam', last: 'Alder' }, { id: AVA, first: 'Ava', last: 'Alder' }],
    schoolId: () => 'waunakee', live: true, token: () => 'token', render() {},
    toast: (_tone: string, text: string) => { toasts.push(text); },
    api(path: string, opts?: { method?: string; body?: any }) {
      const body = opts?.body;
      if (opts?.method === 'POST') posts.push({ path, body });
      else gets.push(path);
      if (path === '/v1/shop/inventory' && !body) return Promise.resolve(ok({ items: [item(1, 'Sparring Gloves')], schools: ['waunakee', 'verona'] }));
      if (path === '/v1/shop/promos') return Promise.resolve(ok({ promos: [] }));
      if (path.startsWith('/v1/pos/categories')) return Promise.resolve(ok({ taxRateMilli: 5500 }));
      if (path === '/v1/pro-shop/desk' && !body) return Promise.resolve(ok({ lines: server.lines, more: false }));
      if (path === '/v1/pro-shop/desk/status') return Promise.resolve(over.status ? over.status(body) : ok({ lines: [], moved: 0, short: [] }));
      if (path === '/v1/pro-shop/sales/unfinished') return Promise.resolve(ok({ sales: server.open }));
      if (path.startsWith('/v1/pro-shop/app-orders?memberId=')) {
        const lines = over.owed?.[decodeURIComponent(path.split('=')[1])];
        return Promise.resolve(lines ? ok({ lines }) : { ok: false, status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } });
      }
      return Promise.resolve({ ok: false, status: 404, body: {} });
    },
  };
  for (const file of ['shop-groups.js', 'pos-desk.js']) vm.runInContext(read('../ui/' + file), context, { filename: file });
  if (over.sales !== undefined) context.CrmSalesDesk = over.sales;
  const desk = context.CrmPosDesk;
  const tap = (act: string, attrs: Row = {}) => desk.handle(act, { getAttribute: (name: string) => attrs[name] ?? null }, ctx);
  const change = (act: string, id: string, value: string) => desk.onInput({ target: { value, getAttribute: (name: string) => (name === 'data-act' ? act : id) } });
  const settle = async (): Promise<string> => { for (let i = 0; i < 60; i += 1) await Promise.resolve(); return desk.page(ctx); };
  const fill = (values: Record<string, string>) => { for (const [id, value] of Object.entries(values)) fields[id] = { value }; };
  const open = async (tab: string) => { await settle(); tap('pos-tab', { 'data-tab': tab }); await settle(); return settle(); };
  const sent = () => posts.filter(post => post.path === '/v1/pro-shop/desk/status').map(post => ({ ...post.body, ids: [...post.body.ids] }));
  return { desk, posts, gets, toasts, server, tap, change, settle, fill, open, sent };
}
const count = (html: string, find: RegExp) => (html.match(find) || []).length;
/** The part of the page for one Orders line. */
const rowOf = (html: string, id: string) => html.split('<div class="pos-desk-row">').find(part => part.includes(`data-act="pos-desk-check" data-id="${id}"`) || part.includes(`data-act="pos-desk-one" data-id="${id}"`)) || '';

const NEW_WORDS = /Needs fulfilling|Paid in the app|Ordered in the app|pos-desk-step|pos-desk-refund|pos-desk-norefund|pos-app-owed|What about the money/;

test('with no order from the app, Orders and the register show nothing new and ask the status route as before', async () => {
  const page = boot({ lines: [line(50), line(51, { status: 'received', fromSale: true })], open: [{ saleKey: 'pos-paid-0001', locationId: 'waunakee', buyerName: 'Avery Alder', method: 'card', lines: [{ name: 'Bo staff', variant: '', qty: 1 }], startedAt: '2026-12-28T21:05:00Z', totalCents: 4220, paid: true, checkInvoice: null }] });
  const orders = await page.open('fulfillment');
  assert.doesNotMatch(orders, NEW_WORDS);
  assert.match(orders, /data-act="pos-sale-drop" data-id="pos-paid-0001"/, 'a register sale can still be removed');
  assert.equal(count(orders, /data-act="pos-desk-filter"/g), 8, 'Open, the six statuses and All');
  page.change('pos-desk-one', uid(50), 'canceled');
  await page.settle();
  assert.deepEqual(page.sent(), [{ ids: [uid(50)], status: 'canceled' }], 'a plain cancel is sent at once, with nothing added');
  page.tap('pos-desk-check', { 'data-id': uid(50) });
  page.tap('pos-desk-check', { 'data-id': uid(51) });
  await page.settle();
  page.fill({ 'pos-desk-bulk': 'canceled' });
  page.tap('pos-desk-bulk');
  await page.settle();
  assert.deepEqual(page.sent()[1], { ids: [uid(50), uid(51)], status: 'canceled' });
  assert.deepEqual([...page.desk.deskCounts([line(50), line(51, { status: 'picked_up' })]).open ? ['open'] : [], 'needs_fulfilling' in page.desk.deskCounts([line(50)])], ['open', false]);
  // The register, with a student picked and a server that has no such list.
  const register = await page.open('register');
  page.tap('pos-member', { 'data-id': SAM });
  const picked = await page.settle();
  assert.doesNotMatch(register + picked, NEW_WORDS);
  assert.doesNotMatch(picked, /has an order from the app/);
});

test('Needs fulfilling: the first chip, the tag, the order number, and the pieces of one order together', async () => {
  const page = boot({ lines: [
    appLine(60, 1043, 0), line(50), appLine(61, 1042, 0), appLine(62, 1043, 1, { itemName: 'Mouth Guard', variant: '' }),
    appLine(63, 1042, 1, { itemName: 'Tee', variant: 'YL', status: 'needs_ordering', stockAddedQty: 0, note: 'Paid in the app. Not at this school.' }),
    appLine(64, 1041, 0, { locationId: 'verona' }),
  ] });
  const html = await page.open('fulfillment');
  const chips = html.match(/data-act="pos-desk-filter" data-id="[a-z_]+"[^>]*>[^<]+</g)!.map(chip => chip.replace(/^.*>/, '').replace('<', ''));
  assert.deepEqual(chips.slice(0, 3), ['Needs fulfilling (3)', 'Open (5)', 'Needs ordering (2)'], 'the school on screen: three pieces to set aside, and the one to order is not one of them');
  assert.equal(count(html, /<span class="badge">Paid in the app<\/span>/g), 4);
  assert.match(rowOf(html, uid(61)), /<span class="badge">Paid in the app<\/span> Order 1042/);
  assert.match(rowOf(html, uid(61)), /Paid in the app\. Set it aside for pickup\./);
  assert.match(rowOf(html, uid(63)), /Paid in the app\. Not at this school\./);
  assert.doesNotMatch(rowOf(html, uid(50)), /Paid in the app|pos-desk-step/);

  page.tap('pos-desk-filter', { 'data-id': 'needs_fulfilling' });
  const mine = await page.settle();
  assert.match(mine, /data-id="needs_fulfilling" aria-pressed="true"/);
  assert.deepEqual(mine.match(/Order \d+/g), ['Order 1042', 'Order 1043', 'Order 1043'], 'oldest order first, and one order is never split up');
  assert.doesNotMatch(mine, /Bo staff|Tee/);
  // On the shelf: three buttons. Set aside: one. To order: none, the list of statuses does it.
  assert.deepEqual(rowOf(mine, uid(60)).match(/data-to="[a-z_]+"[^>]*>[^<]+/g)!.map(button => button.replace(/^.*>/, '')), ['Ready for pickup', 'Picked up', 'Needs ordering']);
  page.server.lines = page.server.lines.map(row => (row.id === uid(60) ? { ...row, status: 'ready_for_pickup' } : row));
  page.tap('pos-desk-filter', { 'data-id': 'open' });
  const all = await page.open('fulfillment');
  assert.deepEqual(rowOf(all, uid(60)).match(/data-to="[a-z_]+"[^>]*>[^<]+/g)!.map(button => button.replace(/^.*>/, '')), ['Picked up']);
  assert.doesNotMatch(rowOf(all, uid(63)), /pos-desk-step/);
  assert.match(all, /Needs fulfilling \(2\)/);
});

test('Ready for pickup, Picked up and Needs ordering: one tap each, and the words say what happened', async () => {
  let emailed = 1;
  const page = boot({
    lines: [appLine(60, 1042, 0), appLine(61, 1042, 1), appLine(62, 1043, 0)],
    status: body => ({ ok: true, status: 200, body: {
      lines: body.ids.map((id: string) => answered(appLine(Number(id.slice(-2)), 1042, 0, { status: body.status, stockAddedQty: body.status === 'needs_ordering' ? 0 : 1 }))),
      moved: body.ids.length, short: [], ...(body.status === 'ready_for_pickup' ? { readyEmailed: emailed } : {}),
    } }),
  });
  await page.open('fulfillment');
  page.tap('pos-desk-step', { 'data-id': uid(60), 'data-to': 'ready_for_pickup' });
  let html = await page.settle();
  assert.deepEqual(page.sent().at(-1), { ids: [uid(60)], status: 'ready_for_pickup' });
  assert.equal(page.toasts.at(-1), 'Marked ready. We emailed the family.');
  assert.match(rowOf(html, uid(60)), /Order 1042/, 'the order number stays after the answer');
  emailed = 0;
  page.tap('pos-desk-step', { 'data-id': uid(61), 'data-to': 'ready_for_pickup' });
  await page.settle();
  assert.equal(page.toasts.at(-1), 'Marked ready.');
  page.tap('pos-desk-step', { 'data-id': uid(60), 'data-to': 'picked_up' });
  html = await page.settle();
  assert.deepEqual([page.sent().at(-1), page.toasts.at(-1)], [{ ids: [uid(60)], status: 'picked_up' }, 'Saved.']);
  page.tap('pos-desk-step', { 'data-id': uid(62), 'data-to': 'needs_ordering' });
  html = await page.settle();
  assert.equal(page.toasts.at(-1), 'Moved to Needs ordering. Count the shelf for this item.');
  assert.doesNotMatch(html, /Needs fulfilling/, 'nothing is left to set aside, so the chip is gone');
});

test('Canceled on a paid app order asks about the money first, and sends nothing until there is an answer', async () => {
  const opened: Row[] = [];
  const sales = { page: () => '<section>Sales</section>', handle: () => true, changed() {}, reset() {}, openRefund: (_ctx: unknown, ref: string, pick: Row) => { opened.push({ ref, ...pick }); } };
  const page = boot({
    lines: [appLine(60, 1042, 0), appLine(61, 1042, 1, { itemName: 'Tee' }), line(50)],
    sales,
    status: body => ({ ok: true, status: 200, body: { lines: body.ids.map((id: string) => answered(appLine(Number(id.slice(-2)), 1042, 0, { status: 'canceled' }))), moved: 1, short: [] } }),
  });
  await page.open('fulfillment');
  page.change('pos-desk-one', uid(60), 'canceled');
  let html = await page.settle();
  assert.equal(page.sent().length, 0);
  const ask = rowOf(html, uid(60));
  assert.match(ask, /This was paid in the app\. What about the money\?/);
  assert.deepEqual(ask.match(/data-act="pos-desk-(refund|norefund|ask-close)"[^>]*>[^<]+/g)!.map(button => button.replace(/^.*>/, '')), ['Refund and cancel', 'Cancel with no refund', 'Go back']);
  assert.match(ask, /<option value="received" selected>/, 'the line has not moved');
  assert.doesNotMatch(ask, /pos-desk-step/, 'one question at a time');
  assert.doesNotMatch(rowOf(html, uid(61)), /What about the money/);

  page.tap('pos-desk-ask-close');
  assert.doesNotMatch(await page.settle(), /What about the money/);

  // Cancel with no refund needs the reason.
  page.change('pos-desk-one', uid(60), 'canceled');
  await page.settle();
  page.tap('pos-desk-norefund', { 'data-id': uid(60) });
  html = await page.settle();
  assert.match(rowOf(html, uid(60)), /<label>Say why there is no refund\.<input id="pos-desk-why"/);
  assert.doesNotMatch(rowOf(html, uid(60)), /Refund and cancel/);
  page.fill({ 'pos-desk-why': '  ' });
  page.tap('pos-desk-norefund', { 'data-id': uid(60) });
  await page.settle();
  assert.deepEqual([page.sent().length, page.toasts.at(-1)], [0, 'Say why there is no refund.']);
  page.fill({ 'pos-desk-why': 'Swapped for store credit.' });
  page.tap('pos-desk-norefund', { 'data-id': uid(60) });
  html = await page.settle();
  assert.deepEqual(page.sent(), [{ ids: [uid(60)], status: 'canceled', noRefund: true, note: 'Swapped for store credit.' }]);
  assert.doesNotMatch(html, /What about the money/);
  assert.doesNotMatch(page.toasts.join(' '), /Refund the family separately/, 'that note is for a sale at the register');

  // Refund and cancel opens the sale on the Sales tab with this piece chosen. Nothing is sent from here.
  page.change('pos-desk-one', uid(61), 'canceled');
  await page.settle();
  page.tap('pos-desk-refund', { 'data-id': uid(61) });
  html = await page.settle();
  assert.deepEqual(opened, [{ ref: PAYMENT, lineNo: 2, order: 'cancel' }]);
  assert.match(html, /data-pos="sales"/);
  assert.equal(page.sent().length, 1);
});

test('a login that cannot refund is told who can, and a bulk cancel with a paid app order moves nothing', async () => {
  const page = boot({ lines: [appLine(60, 1042, 0, { appOrder: { number: 1042, leftCents: 4220, paymentRef: PAYMENT, lineNo: 1, canRefund: false } }), line(50), appLine(61, 1040, 0, { appOrder: { number: 1040, leftCents: 0, paymentRef: PAYMENT, lineNo: 1, canRefund: false } })] });
  await page.open('fulfillment');
  page.change('pos-desk-one', uid(60), 'canceled');
  const html = await page.settle();
  const ask = rowOf(html, uid(60));
  assert.match(ask, /This was paid in the app\. What about the money\?[\s\S]*Only an owner or a manager can cancel a paid order\. Ask one of them\./);
  assert.deepEqual(ask.match(/data-act="pos-desk-(refund|norefund|ask-close)"/g), ['data-act="pos-desk-ask-close"']);
  page.tap('pos-desk-ask-close');

  page.tap('pos-desk-check', { 'data-id': uid(60) });
  page.tap('pos-desk-check', { 'data-id': uid(50) });
  await page.settle();
  page.fill({ 'pos-desk-bulk': 'canceled' });
  page.tap('pos-desk-bulk');
  assert.match(await page.settle(), /Move 2 selected to/, 'the ticks stay, so staff can pick another status');
  assert.deepEqual([page.sent().length, page.toasts.at(-1)], [0, 'Choose what happens to the money first. Nothing was changed.']);
  page.fill({ 'pos-desk-bulk': 'ordered' });
  page.tap('pos-desk-bulk');
  await page.settle();
  assert.deepEqual(page.sent().at(-1), { ids: [uid(60), uid(50)], status: 'ordered' }, 'any other status is sent as before');

  // All the money went back already: nothing to ask.
  page.change('pos-desk-one', uid(61), 'canceled');
  await page.settle();
  assert.deepEqual(page.sent().at(-1), { ids: [uid(61)], status: 'canceled' });
});

test('what the server refuses is shown in its own words, and the question stays open', async () => {
  const page = boot({
    lines: [appLine(60, 1042, 0)],
    status: () => ({ ok: false, status: 403, body: { error: { code: 'forbidden', message: 'Only an owner or a manager can cancel a paid order. Ask one of them.' } } }),
  });
  await page.open('fulfillment');
  page.change('pos-desk-one', uid(60), 'canceled');
  await page.settle();
  page.tap('pos-desk-norefund', { 'data-id': uid(60) });
  await page.settle();
  page.fill({ 'pos-desk-why': 'They moved away.' });
  page.tap('pos-desk-norefund', { 'data-id': uid(60) });
  const html = await page.settle();
  assert.equal(page.toasts.at(-1), 'Only an owner or a manager can cancel a paid order. Ask one of them.');
  assert.match(rowOf(html, uid(60)), /value="They moved away\."/, 'the reason is still there');
});

test('without the Sales page hook, Refund and cancel opens the sale and says what to press', async () => {
  const acts: Row[] = [];
  const sales = { page: () => '<section>Sales</section>', handle: (act: string, el: any) => { acts.push({ act, ref: el.getAttribute('data-ref') }); return true; }, changed() {}, reset() {} };
  const page = boot({ lines: [appLine(60, 1042, 0), appLine(61, 1043, 0, { appOrder: { number: 1043, leftCents: 4220, paymentRef: null, lineNo: 1, canRefund: true } })], sales });
  await page.open('fulfillment');
  page.change('pos-desk-one', uid(60), 'canceled');
  await page.settle();
  page.tap('pos-desk-refund', { 'data-id': uid(60) });
  assert.match(await page.settle(), /data-pos="sales"/);
  assert.deepEqual(acts, [{ act: 'pos-sales-open', ref: PAYMENT }]);
  assert.equal(page.toasts.at(-1), 'Press Refund items, choose this item, and choose Cancel the pickup. Nothing was changed yet.');
  // A payment that is not in the sales list yet has no sale to open.
  await page.open('fulfillment');
  page.change('pos-desk-one', uid(61), 'canceled');
  await page.settle();
  page.tap('pos-desk-refund', { 'data-id': uid(61) });
  assert.match(await page.settle(), /data-pos="fulfillment"/);
  assert.match(page.toasts.at(-1)!, /not on the Sales tab yet[\s\S]*Nothing was changed\./);
  assert.equal(page.sent().length, 0);
});

test('Sales to finish: an app order is tagged, a paid one has no Remove button, an unclear one can be removed', async () => {
  const sale = { locationId: 'waunakee', buyerName: 'Sam Alder', method: 'card', lines: [{ name: 'Sparring Gloves', variant: 'M', qty: 1 }], startedAt: '2026-12-28T21:05:00Z', totalCents: 4220 };
  const page = boot({ open: [
    { ...sale, saleKey: 'app:0001abcdef0123456789', paid: true, checkInvoice: null, moneyBack: null, fromApp: true },
    { ...sale, saleKey: 'app:0002abcdef0123456789', paid: false, checkInvoice: 'app0002abcdef012345', moneyBack: null, fromApp: true, canSettle: true },
    { ...sale, saleKey: 'app:0004abcdef0123456789', paid: false, checkInvoice: 'app0004abcdef012345', moneyBack: null, fromApp: true },
    { ...sale, saleKey: 'app:0003abcdef0123456789', paid: true, checkInvoice: null, moneyBack: 'returned', fromApp: true },
    { ...sale, saleKey: 'pos-register-0001', buyerName: 'Avery Alder', paid: true, checkInvoice: null, moneyBack: null },
  ] });
  const html = await page.open('fulfillment');
  const part = (key: string) => html.split('<div class="pos-open-sale">').find(one => one.includes(`data-id="${key}"`)) || '';
  assert.equal(count(html, /<span class="badge">Ordered in the app<\/span>/g), 4);
  assert.match(part('app:0001abcdef0123456789'), /Update stock<\/button><p class="meta">This was paid in the app\. Press Update stock, or refund it on Sales\.<\/p>/);
  assert.doesNotMatch(part('app:0001abcdef0123456789'), /pos-sale-drop/);
  assert.match(part('app:0002abcdef0123456789'), /Look for app0002abcdef012345 in Authorize\.net first[\s\S]*data-act="pos-sale-drop"[^>]*>This sale did not happen</);
  // Nobody knows if it was charged: it cannot go on Orders as paid, and only an owner or a manager is offered "it did not happen".
  assert.match(part('app:0002abcdef0123456789'), /This card may or may not have been charged\. Look for app0002abcdef012345 in Authorize\.net first\. Then say what you found under Billing, Charges to check\. Do not hand anything over yet\./);
  assert.doesNotMatch(part('app:0002abcdef0123456789'), /pos-sale-finish|press Update stock/);
  const frontDesk = html.split('<div class="pos-open-sale">').find(one => one.includes('app0004abcdef012345')) || '';
  assert.match(frontDesk, /Do not hand anything over yet\.<\/p><\/div><div class="event-actions"><p class="meta">Ask an owner or a manager to look this payment up\.<\/p><\/div>/);
  assert.doesNotMatch(frontDesk, /pos-sale-finish|pos-sale-drop/);
  page.tap('pos-sale-drop', { 'data-id': 'app:0002abcdef0123456789' });
  assert.match(await page.settle(), /data-id="app:0002abcdef0123456789"[^>]*>Remove it\? The family is told it was not charged\.</);
  assert.equal(page.posts.length, 0, 'the first press only asks');
  assert.match(part('app:0003abcdef0123456789'), /data-act="pos-sale-drop"[^>]*>Remove</, 'with all the money back there is nothing to hand over');
  assert.match(part('pos-register-0001'), /data-act="pos-sale-drop"[^>]*>Remove</);
  assert.doesNotMatch(part('pos-register-0001'), /Ordered in the app/);
});

test('at the register, a student with a paid app order is named before anything is rung up', async () => {
  const page = boot({ owed: {
    [SAM]: [{ number: 1042, name: 'Sparring Gloves', variant: 'M', qty: 1, status: 'received', orderedOn: '2026-12-28' }, { number: 1042, name: 'Belt', variant: '', qty: 2, status: 'needs_ordering', orderedOn: '2026-12-28' }],
    [AVA]: [],
  } });
  await page.open('register');
  const asked = () => page.gets.filter(path => path.startsWith('/v1/pro-shop/app-orders'));
  assert.equal(asked().length, 0, 'nobody is picked, so nothing is asked');
  page.tap('pos-member', { 'data-id': SAM });
  await page.settle();
  const html = await page.settle();
  assert.match(html, /<p class="note pos-app-owed" role="status">Sam has an order from the app that is already paid: Sparring Gloves · M, Belt × 2\. Do not ring it up again\.<\/p>/);
  await page.settle();
  assert.deepEqual(asked(), ['/v1/pro-shop/app-orders?memberId=' + SAM], 'asked once for the student picked');
  page.tap('pos-member', { 'data-id': AVA });
  await page.settle();
  assert.doesNotMatch(await page.settle(), /has an order from the app/);
  page.tap('pos-guest');
  assert.doesNotMatch(await page.settle(), /has an order from the app/);
  page.tap('pos-member', { 'data-id': SAM });
  await page.settle();
  assert.match(await page.settle(), /Sam has an order from the app/);
  assert.equal(asked().length, 3, 'picked again, asked again: an order handed over a minute ago is not still named');
});

test('the cancel question is asked for each piece: money that went back by amount can be named, a piece with its money back asks nothing', async () => {
  // Order 1042: the gloves' money went back by amount, the bag's did not, and the belt was refunded by item.
  const gloves = appLine(80, 1042, 0, { appOrder: { number: 1042, leftCents: 3165, paymentRef: PAYMENT, lineNo: 1, canRefund: false, lineLeftCents: 4220, backCents: 4220 } });
  const bag = appLine(81, 1042, 1, { itemName: 'Gear Bag', appOrder: { number: 1042, leftCents: 3165, paymentRef: PAYMENT, lineNo: 2, canRefund: false, lineLeftCents: 9000, backCents: 4220 } });
  const belt = appLine(82, 1042, 2, { itemName: 'Belt', appOrder: { number: 1042, leftCents: 3165, paymentRef: PAYMENT, lineNo: 3, canRefund: false, lineLeftCents: 0, backCents: 4220 } });
  const page = boot({ lines: [gloves, bag, belt], status: body => ({ ok: true, status: 200, body: { lines: body.ids.map((id: string) => answered({ ...[gloves, bag, belt].find(one => one.id === id)!, status: 'canceled' })), moved: 1, short: [] } }) });
  await page.open('fulfillment');

  // The gloves: the front desk reads that the money is back, and one press cancels the pickup, naming that payment.
  page.change('pos-desk-one', gloves.id, 'canceled');
  let html = await page.settle();
  assert.equal(page.sent().length, 0);
  assert.match(rowOf(html, gloves.id), /What about the money\?<\/strong><\/p><p>\$42\.20 for this already went back to the family\.<\/p><div class="event-actions"><button type="button" class="big primary" data-act="pos-desk-moneyback"[^>]*>Cancel the pickup<\/button><button type="button" class="big" data-act="pos-desk-ask-close">Go back<\/button>/);
  assert.doesNotMatch(rowOf(html, gloves.id), /pos-desk-refund|pos-desk-norefund|Ask one of them/);
  page.tap('pos-desk-moneyback', { 'data-id': gloves.id });
  await page.settle();
  assert.deepEqual(page.sent(), [{ ids: [gloves.id], status: 'canceled', afterRefund: PAYMENT }]);
  assert.equal(page.toasts.at(-1), 'Saved.');

  // The bag: that money does not cover it, so the question is the usual one.
  page.change('pos-desk-one', bag.id, 'canceled');
  html = await page.settle();
  assert.match(rowOf(html, bag.id), /Only an owner or a manager can cancel a paid order\. Ask one of them\./);
  assert.doesNotMatch(rowOf(html, bag.id), /pos-desk-moneyback|already went back/);
  page.tap('pos-desk-moneyback', { 'data-id': bag.id });
  await page.settle();
  assert.equal(page.sent().length, 1, 'a press that was never offered sends nothing');
  page.tap('pos-desk-ask-close');

  // The belt: its own money went back by item, so Canceled asks nothing.
  page.change('pos-desk-one', belt.id, 'canceled');
  await page.settle();
  assert.deepEqual(page.sent().at(-1), { ids: [belt.id], status: 'canceled' });
});

test('an app order nobody knows was charged is not "Paid in the app": no chip, no quick buttons, and a plain warning', async () => {
  const unsure = appLine(85, 1050, 0, { appOrder: { number: 1050, leftCents: 4220, paymentRef: null, lineNo: 1, canRefund: false, unpaid: true } });
  const paid = appLine(86, 1051, 0, { buyerName: 'Ana Alder' });
  const page = boot({ lines: [unsure, paid] });
  const html = await page.open('fulfillment');
  assert.match(html, />Needs fulfilling \(1\)</);
  assert.match(rowOf(html, unsure.id), /<span class="badge">Payment being checked<\/span> Order 1050<\/div><div class="meta">Nobody knows yet if this card was charged\. Do not hand it over\. Look it up under Billing, Charges to check\.<\/div>/);
  assert.doesNotMatch(rowOf(html, unsure.id), /Paid in the app<\/span>|pos-desk-step/);
  assert.match(rowOf(html, paid.id), /<span class="badge">Paid in the app<\/span> Order 1051[\s\S]*pos-desk-step/);
  page.tap('pos-desk-filter', { 'data-id': 'needs_fulfilling' });
  const only = await page.settle();
  assert.deepEqual([rowOf(only, unsure.id), rowOf(only, paid.id) !== ''], ['', true]);
});

test('Ready for pickup says so when the email to the family did not go out', async () => {
  const one = appLine(88, 1060, 0);
  const page = boot({ lines: [one], status: body => ({ ok: true, status: 200, body: { lines: [answered({ ...one, status: body.status })], moved: 1, short: [], readyEmailed: 0, readyNotSent: 1 } }) });
  await page.open('fulfillment');
  page.tap('pos-desk-step', { 'data-id': one.id, 'data-to': 'ready_for_pickup' });
  await page.settle();
  assert.equal(page.toasts.at(-1), 'Marked ready. The email did not go out. Tell the family.');
});
