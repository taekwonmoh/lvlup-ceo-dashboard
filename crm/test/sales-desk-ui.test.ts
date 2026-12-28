/**
 * Pro Shop → Sales in live mode, against a stand-in server: the list, the till, and one sale's
 * receipt, refund, exchange, and email. The page may only say what the server said.
 * Invented people only. Nothing here reaches a network or a card.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const MEMBER = uid(901);
const REF = uid(700);
type Row = Record<string, any>;

const shopItem = (n: number, name: string, over: Row = {}): Row => ({
  id: uid(n), sku: 'sku-' + n, name, brand: 'lvlup', category: 'Apparel', description: name, priceCents: 2000, lowStockAt: 1, active: true,
  variants: [], stockQty: 3, locations: [{ locationId: 'waunakee', qty: 3 }], gymdeskProductId: String(n), ...over,
});
const sale = (over: Row = {}): Row => ({
  paymentRef: REF, soldOn: '2026-12-24', soldAt: '2026-12-24T21:05:00Z', locationId: 'waunakee', buyerName: 'Riley <b>Sample', memberId: MEMBER, method: 'cash', methodLabel: 'Cash',
  last4: null, receiptNumber: 'ABCD1234', soldBy: 'Dee Desk', note: '', taxCents: 385, feeCents: 0, totalCents: 7385, leftCents: 7385, waitingCents: 0,
  lines: [{ lineNo: 1, description: 'Team Tee · YM', qty: 3, amountCents: 6000, totalCents: 6330, refundedQty: 0 }, { lineNo: 2, description: 'Hair Bow', qty: 1, amountCents: 1000, totalCents: 1055, refundedQty: 0 }],
  held: [{ id: '1', lineNo: 1, itemId: uid(1), name: 'Team Tee', variant: 'YM', qty: 3, priceCents: 2000, owed: 1 }, { id: '2', lineNo: 2, itemId: uid(2), name: 'Hair Bow', variant: '', qty: 1, priceCents: 1000, owed: 0 }],
  returns: [], saleKey: 'pos-1', stockWaiting: false, canRefund: true, refundNote: '', canEmail: true, email: 'pat@example.test', ...over,
});
const listed = (over: Row = {}): Row => ({
  id: REF, paymentRef: REF, source: 'crm', soldOn: '2026-12-24', locationId: 'waunakee', buyerName: 'Riley <b>Sample', itemName: 'Team Tee · YM × 3', qty: 3, amountCents: 6000, taxCents: 330,
  totalCents: 6330, method: 'card', methodLabel: 'Visa ending 1111', last4: '1111', status: 'paid', invoiceNumber: 'pos1', soldBy: 'Dee Desk', refundedCents: 0, waitingCents: 0, ...over,
});

function boot(over: { answer?: (path: string, body: any) => any; sale?: Row; open?: Row[]; openReturns?: Row[] } = {}) {
  const fields: Record<string, any> = {};
  const context: Record<string, any> = {
    CRM_LIVE_DESK: true, console, crypto: globalThis.crypto, Intl, Date, Promise, URLSearchParams,
    document: { getElementById: (id: string) => fields[id] || null },
  };
  context.globalThis = context;
  vm.createContext(context);
  const calls: Array<{ path: string; body: any }> = [];
  const gets: string[] = [];
  const toasts: string[] = [];
  const state = { sale: over.sale || sale(), answer: over.answer, school: 'waunakee' };
  const ok = (body: Row) => ({ ok: true, status: 200, body });
  const ctx = {
    esc: (value: unknown) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    money: (cents: number) => (cents < 0 ? '-' : '') + '$' + (Math.abs(cents) / 100).toFixed(2),
    school: (id: string) => ({ name: id }), people: () => [{ id: MEMBER, first: 'Riley', last: 'Sample' }], schoolId: () => state.school, live: true, token: () => 'token', render() {},
    toast: (_tone: string, text: string) => { toasts.push(text); },
    api(path: string, opts?: { method?: string; body?: any }) {
      const body = opts?.body && JSON.parse(JSON.stringify(opts.body));
      if (body) calls.push({ path, body }); else gets.push(path);
      const said = state.answer?.(path, body);
      if (said) return Promise.resolve(said);
      if (path === '/v1/shop/inventory') return Promise.resolve(ok({ items: [
        shopItem(1, 'Team Tee', { variants: [{ label: 'YM' }, { label: 'YL' }] }), shopItem(2, 'Hair Bow', { priceCents: 1000 }), shopItem(3, 'Cap'), shopItem(4, 'Dear Hoodie', { priceCents: 5000 }),
      ], schools: ['waunakee', 'verona'] }));
      if (path === '/v1/shop/promos') return Promise.resolve(ok({ promos: [] }));
      if (path.startsWith('/v1/pos/categories')) return Promise.resolve(ok({ taxRateMilli: 5500 }));
      if (path === '/v1/pro-shop/desk') return Promise.resolve(ok({ lines: [], more: false }));
      if (path === '/v1/pro-shop/sales/unfinished') return Promise.resolve(ok({ sales: over.open || [] }));
      if (path === '/v1/pro-shop/sales/stock') return Promise.resolve(ok(body.action === 'finish' ? { done: true, already: false, items: [], queued: [] } : { saved: true }));
      if (path.startsWith('/v1/pro-shop/sales/till')) return Promise.resolve(ok({ day: '2026-12-24', types: [
        { method: 'cash', sales: 2, soldCents: 6330, refundedCents: 2110, otherCents: 5000, netCents: 9220 }, { method: 'check', sales: 0, soldCents: 0, refundedCents: 0, otherCents: 0, netCents: 0 },
        { method: 'card', sales: 1, soldCents: 2110, refundedCents: 0, otherCents: 0, netCents: 2110 }] }));
      if (path.startsWith('/v1/pro-shop/sales?')) return Promise.resolve(ok({ total: 60, totalCents: null, openReturns: over.openReturns || [], sales: [
        listed(), listed({ id: 'gymdesk:1', paymentRef: null, source: 'gymdesk', soldOn: '2026-02-03', buyerName: '', itemName: 'Old <i>Tee', methodLabel: 'GymDesk', method: 'gymdesk', last4: null, soldBy: '', status: 'refunded', taxCents: null, totalCents: 1500 })] }));
      if (path === '/v1/pro-shop/sales/' + REF) return Promise.resolve(ok({ sale: state.sale }));
      return Promise.resolve({ ok: false, status: 404, body: {} });
    },
  };
  for (const file of ['shop-groups.js', 'sales-desk.js', 'pos-desk.js']) vm.runInContext(read('../ui/' + file), context, { filename: file });
  const desk = context.CrmPosDesk;
  const tap = (act: string, attrs: Row = {}) => desk.handle(act, { getAttribute: (name: string) => attrs[name] ?? null }, ctx);
  const settle = async (): Promise<string> => { for (let i = 0; i < 80; i += 1) await Promise.resolve(); return desk.page(ctx); };
  const show = async (tab = 'sales') => { await settle(); tap('pos-tab', { 'data-tab': tab }); await settle(); return settle(); };
  const fill = (values: Row) => { for (const key of Object.keys(fields)) delete fields[key]; for (const [id, value] of Object.entries(values)) fields[id] = typeof value === 'boolean' ? { checked: value } : { value }; };
  const openSale = async () => { await show(); tap('pos-sales-open', { 'data-ref': REF }); await settle(); return settle(); };
  const input = (id: string, value: string) => desk.onInput({ target: { id, value, getAttribute: () => null } });
  return { desk, calls, gets, toasts, state, tap, settle, show, fill, openSale, input };
}
const problem = (status: number, code: string, message: string) => ({ ok: false, status, body: { error: { code, message } } });
const dropped = { ok: false, status: 0, offline: true, body: null };
const sent = (desk: ReturnType<typeof boot>, end: string) => desk.calls.filter(call => call.path.endsWith(end)).map(call => call.body);

test('the Sales tab lists register and GymDesk sales, with the till above them', async () => {
  const desk = boot({ openReturns: [{ paymentRef: REF, locationId: 'waunakee', amountCents: 2110, gaveBack: false, unclear: true, items: 'Cap' }] });
  const html = await desk.show();
  assert.match(html, /Riley &lt;b>Sample · Team Tee · YM × 3/);
  assert.match(html, /Dec 24, 2026 · Waunakee · Visa ending 1111 · Sold by Dee Desk/);
  assert.match(html, /Sales tax \$3\.30/);
  assert.match(html, /Old &lt;i>Tee[\s\S]*Feb 3, 2026 · Waunakee · GymDesk[\s\S]*Refunded/);
  assert.equal((html.match(/data-act="pos-sales-open"/g) || []).length, 2, 'the register sale and the refund to finish, not the GymDesk one');
  assert.match(html, /\$21\.10 may or may not have gone back/);
  assert.match(html, /Cash<\/span><strong class="tabular">\$92\.20<\/strong>[\s\S]*2 sales \$63\.30[\s\S]*Given back \$21\.10[\s\S]*Other payments \$50\.00/);
  assert.doesNotMatch(html, /before refunds/, 'no school total unless the server sends one');
  desk.fill({ 'pos-sales-q': ' tee ', 'pos-sales-method': 'cash', 'pos-sales-from': '2026-12-01', 'pos-sales-to': '' });
  desk.tap('pos-sales-filter');
  await desk.settle();
  assert.match(desk.gets.at(-1)!, /sales\?from=2026-12-01&method=cash&q=tee&locationId=waunakee&limit=25&offset=0/);
  desk.tap('pos-sales-page', { 'data-offset': '25' });
  await desk.settle();
  assert.match(desk.gets.at(-1)!, /offset=25/);
  assert.equal(desk.input('pos-till-day', '2026-12-20'), true);
  await desk.settle();
  assert.match(desk.gets.at(-1)!, /till\?day=2026-12-20&locationId=waunakee/);
});

test('changing the school starts its list at the first page', async () => {
  const desk = boot();
  await desk.show();
  desk.tap('pos-sales-page', { 'data-offset': '25' });
  await desk.settle();
  assert.match(desk.gets.at(-1)!, /offset=25/);
  desk.state.school = 'verona';
  await desk.settle();
  assert.match(desk.gets.filter(path => path.startsWith('/v1/pro-shop/sales?')).at(-1)!, /locationId=verona&limit=25&offset=0/);
});

test('a refund to finish says what is known about the money', async () => {
  const row = { paymentRef: REF, locationId: 'waunakee', amountCents: 2110, gaveBack: true, unclear: false, items: 'Cap' };
  assert.match(await boot({ openReturns: [row] }).show(), /The money went back, but the stock did not update\./);
  const none = await boot({ openReturns: [{ ...row, gaveBack: false }] }).show();
  assert.match(none, /No money is recorded as given back yet/);
  assert.doesNotMatch(none, /Charges to check/, 'nothing waits there');
});

test('a sale saved without its items points to Billing', async () => {
  const note = 'Old Way Tee × 2';
  const desk = boot({ sale: sale({
    note, taxCents: null, totalCents: 4220, leftCents: 4220, held: [], itemsSaved: false, canRefund: false, refundNote: 'This sale was saved without its items. Refund it by amount in Billing.',
    lines: [{ lineNo: 1, description: note, qty: 1, amountCents: 4220, totalCents: 4220, refundedQty: 0 }] }) });
  const html = await desk.openSale();
  assert.match(html, /Refund it by amount in Billing\./);
  assert.match(html, /The sales tax on this sale was not saved apart from the price\./);
  assert.equal(html.split(note).length, 2, 'the note is not repeated');
  assert.doesNotMatch(html, /Refund items|Exchange an item|Return items/);
});

test('a list that does not load says so and never shows an empty day', async () => {
  const html = await boot({ answer: path => (/sales(\/till)?\?/.test(path) ? problem(500, 'x', 'The server is busy.') : null) }).show();
  assert.equal((html.match(/The server is busy\./g) || []).length, 2);
  assert.doesNotMatch(html, /No sales match|\$0\.00/);
});

test('an opened sale is its receipt, and says why it cannot be refunded', async () => {
  const desk = boot({ sale: sale({ canRefund: false, refundNote: 'Only an owner or a manager can refund.', canEmail: false }) });
  const html = await desk.openSale();
  assert.match(html, /Receipt ABCD1234/);
  assert.match(html, /Riley &lt;b>Sample · Waunakee · Cash/);
  assert.match(html, /Team Tee · YM × 3<\/span><span class="tabular">\$60\.00/);
  assert.match(html, /Sales tax<\/span><span class="tabular">\$3\.85[\s\S]*Total<\/strong><strong class="tabular">\$73\.85/);
  assert.match(html, /Only an owner or a manager can refund\./);
  assert.match(html, /Still on Orders: Team Tee · YM\./);
  assert.doesNotMatch(html, /Refund items|Email receipt/);
  assert.match(html, /Exchange an item/);
  desk.tap('pos-sales-list');
  assert.match(await desk.settle(), /Close the till/);
});

test('refunding an item shows the amount first, then says only what the server said', async () => {
  const desk = boot();
  await desk.openSale();
  desk.tap('pos-sales-form', { 'data-kind': 'refund' });
  assert.match(await desk.settle(), /Came back/);
  desk.tap('pos-sales-review');
  assert.match(await desk.settle(), /Choose what came back\./);
  desk.fill({ 'pos-back-qty-0': '2', 'pos-back-qty-1': '0', 'pos-back-reason': 'Too small', 'pos-back-stock': false });
  desk.tap('pos-sales-review');
  desk.fill({});
  const confirm = await desk.settle();
  assert.match(confirm, /Record \$42\.20 given back\?/);
  assert.match(confirm, /They do not go back on the shelf/);
  assert.equal(desk.calls.length, 0);
  desk.state.answer = path => (path.endsWith('/refund') ? { ok: true, status: 200, body: { refund: { type: 'recorded', receipt: 'off', recorded: true }, amountCents: 4220, stockDone: true } } : null);
  desk.tap('pos-sales-refund');
  desk.tap('pos-sales-refund');
  const done = await desk.settle();
  const [body, ...more] = sent(desk, '/refund');
  assert.equal(more.length, 0, 'a double tap sends one');
  assert.deepEqual({ ...body, returnKey: '' }, { returnKey: '', expectedCents: 4220, restock: false, reason: 'Too small', confirm: true, lines: [{ from: '1', qty: 2 }] });
  assert.match(body.returnKey, /^[0-9a-f]{32}$/);
  assert.match(done, /\$42\.20 is recorded as given back\. Hand it over now\./);
  assert.doesNotMatch(done, /receipt was emailed/);
  assert.match(done, /Ring up another item/);
  desk.tap('pos-sales-again');
  assert.match(await desk.settle(), /data-pos="register"/);
});

test('a sale with no stock record is not put back on the shelf unless staff say so', async () => {
  const one = { held: [sale().held[1]], lines: [sale().lines[1]] };
  for (const [stockSaved, ticked] of [[true, true], [false, false], [undefined, true]] as const) {
    const desk = boot({ sale: sale({ ...one, stockSaved }) });
    await desk.openSale();
    desk.tap('pos-sales-form', { 'data-kind': 'refund' });
    const html = await desk.show();
    assert.equal(/id="pos-back-stock" checked/.test(html), ticked, String(stockSaved));
    assert.equal(/no stock record for this sale/.test(html), !ticked);
  }
});

test('a dropped refund keeps its number, a clear no gets a new one, and an unclear one stops', async () => {
  const replies: any[] = [dropped, problem(401, 'unauthorized', 'Sign in required.'), problem(402, 'refund_refused', 'No money went back.'), problem(502, 'refund_unconfirmed', 'The money may have gone back.')];
  const desk = boot({ sale: sale({ method: 'card', methodLabel: 'Visa ending 1111', last4: '1111' }), answer: path => (path.endsWith('/refund') ? replies.shift() : null) });
  await desk.openSale();
  desk.tap('pos-sales-form', { 'data-kind': 'refund' });
  desk.fill({ 'pos-back-qty-0': '0', 'pos-back-qty-1': '1', 'pos-back-reason': 'Broken' });
  desk.tap('pos-sales-review');
  desk.fill({});
  assert.match(await desk.settle(), /Give back \$10\.55 to Visa ending 1111\?/);
  desk.tap('pos-sales-refund');
  const first = await desk.settle();
  assert.match(first, /may or may not have gone through/);
  assert.doesNotMatch(first, /data-act="pos-sales-back"/, 'it cannot be changed into a second refund');
  desk.tap('pos-sales-refund');
  assert.match(await desk.settle(), /Sign in required\. The first try may still have gone through/);
  desk.tap('pos-sales-refund');
  assert.match(await desk.settle(), /No money went back\./);
  desk.tap('pos-sales-review');
  desk.tap('pos-sales-refund');
  const unclear = await desk.settle();
  assert.match(unclear, /The money may have gone back\./);
  assert.doesNotMatch(unclear, /data-act="pos-sales-refund"/);
  const keys = sent(desk, '/refund').map(body => body.returnKey);
  assert.deepEqual([keys[0] === keys[1], keys[1] === keys[2], keys[2] === keys[3]], [true, true, false]);
});

test('a refund whose stock did not move is not called finished', async () => {
  const desk = boot({ answer: path => (path.endsWith('/refund') ? { ok: true, status: 200, body: { refund: { type: 'refund', receipt: 'sent' }, amountCents: 1055, stockDone: false } } : null) });
  await desk.openSale();
  desk.tap('pos-sales-form', { 'data-kind': 'refund' });
  desk.fill({ 'pos-back-qty-0': '0', 'pos-back-qty-1': '1', 'pos-back-reason': 'Broken' });
  desk.tap('pos-sales-review');
  desk.tap('pos-sales-refund');
  assert.match(await desk.settle(), /\$10\.55 was refunded[\s\S]*A receipt was emailed\. The stock did not update/);
});

test('an exchange offers items at the same price and sends the choice once', async () => {
  const desk = boot({ answer: path => (path.endsWith('/exchange') ? { ok: true, status: 200, body: { exchanged: true, toOrder: 1 } } : null) });
  await desk.openSale();
  desk.tap('pos-sales-form', { 'data-kind': 'exchange' });
  const html = await desk.settle();
  assert.match(html, /Team Tee · YL \(3 here\)/);
  assert.match(html, /Cap \(3 here\)/);
  assert.doesNotMatch(html, /Dear Hoodie|Hair Bow \(/, 'another price is a refund and a new sale');
  desk.tap('pos-sales-exchange');
  assert.match(await desk.settle(), /Choose what they take\./);
  desk.fill({ 'pos-swap-from': '1', 'pos-swap-qty': '2', 'pos-swap-to': uid(1) + '|YL', 'pos-back-stock': true });
  desk.tap('pos-sales-exchange');
  const done = await desk.settle();
  const { returnKey, ...body } = sent(desk, '/exchange')[0];
  assert.match(returnKey, /^[0-9a-f]{32}$/);
  assert.deepEqual(body, { from: '1', qty: 2, toItemId: uid(1), toVariant: 'YL', restock: true });
  assert.match(done, /Exchanged\. The stock is updated\. The shelf was out, so 1 went on Orders\./);
});

test('emailing a receipt says it was sent only when it was', async () => {
  let reply: any = { ok: true, status: 200, body: { receipt: 'off' } };
  const desk = boot({ answer: path => (path.endsWith('/receipt') ? reply : null) });
  await desk.openSale();
  desk.tap('pos-sales-form', { 'data-kind': 'email' });
  assert.match(await desk.settle(), /value="pat@example\.test"/);
  for (const [next, text] of [[reply, /turned off\. Nothing was sent/], [{ ok: true, status: 200, body: { receipt: 'not_sent' } }, /did not go out/], [dropped, /may or may not have gone out/]] as Array<[any, RegExp]>) {
    reply = next;
    desk.tap('pos-sales-email');
    const html = await desk.settle();
    assert.match(html, text);
    assert.doesNotMatch(html, /was emailed/);
  }
  reply = { ok: true, status: 200, body: { receipt: 'sent' } };
  desk.tap('pos-sales-email');
  assert.match(await desk.settle(), /The receipt was emailed to pat@example\.test\./);
  assert.equal(new Set(sent(desk, '/receipt').map(body => body.sendKey)).size, 1, 'the same number, so a repeat is one email');
});

test('cash keeps its sale number until the answer is clear', async () => {
  const replies: any[] = [dropped, problem(409, 'earlier_sale_recorded', 'The first try was recorded: $21.10 cash for Cap. This different total was not recorded.')];
  const desk = boot({ answer: path => (path === '/v1/pos/manual-payment' ? replies.shift() : null) });
  await desk.settle();
  desk.tap('pos-add', { 'data-id': uid(3) });
  desk.tap('pos-guest');
  desk.tap('pos-pay', { 'data-id': 'cash' });
  await desk.settle();
  desk.tap('pos-checkout');
  assert.match(await desk.settle(), /may or may not be recorded/);
  desk.tap('pos-add', { 'data-id': uid(3) });
  desk.tap('pos-checkout');
  const html = await desk.settle();
  const [first, second] = desk.calls.filter(call => call.path === '/v1/pos/manual-payment').map(call => call.body);
  assert.match(first.saleKey, /^pos-/);
  assert.equal(second.saleKey, first.saleKey);
  assert.match(html, /\$21\.10 cash for Cap[\s\S]*Ring up only what was not in the first try\. Stock is updated for the first try\./);
  assert.match(html, /Cart is empty/);
  assert.deepEqual(desk.calls.at(-1)!.body, { action: 'finish', saleKey: first.saleKey }, 'the first try keeps its own items');
});

test('a cash sale with no payment saved cannot take stock', async () => {
  const waiting = { saleKey: 'pos-never-01', locationId: 'waunakee', buyerName: 'Avery', method: 'cash', paid: false, checkInvoice: null, lines: [{ name: 'Cap', variant: '', qty: 1 }], startedAt: '2026-12-24T21:05:00Z' };
  const html = await boot({ open: [waiting] }).show();
  assert.match(html, /No cash payment was saved for this sale/);
  assert.doesNotMatch(html, /Update stock<\/button>/);
  assert.match(await boot({ open: [{ ...waiting, paid: true }] }).show(), /The cash was recorded\.[\s\S]*Update stock<\/button>/);
});

test('a sale whose money went back says so, and can be removed or have its stock updated', async () => {
  const waiting = { saleKey: 'pos-gone-01', locationId: 'waunakee', buyerName: 'Avery', method: 'cash', paid: true, moneyBack: 'returned', checkInvoice: null, lines: [{ name: 'Cap', variant: '', qty: 1 }], startedAt: '2026-12-24T21:05:00Z' };
  assert.match(await boot({ open: [waiting] }).show(), /The money for this sale was given back\.[\s\S]*Update stock<\/button>[\s\S]*>Remove<\/button>/);
  assert.match(await boot({ open: [{ ...waiting, moneyBack: 'unclear' }] }).show(), /may have gone back\. Settle it under Billing, Charges to check, first\./);
});

test('another sale to a buyer the student list does not have keeps the name on the receipt', async () => {
  const desk = boot({ sale: sale({ memberId: uid(902), buyerName: 'Uma Stone' }) });
  await desk.openSale();
  desk.tap('pos-sales-form', { 'data-kind': 'refund' });
  await desk.settle();
  desk.fill({ 'pos-back-qty-0': '2', 'pos-back-qty-1': '0', 'pos-back-reason': 'Too small', 'pos-back-stock': false });
  desk.tap('pos-sales-review');
  desk.fill({});
  await desk.settle();
  desk.state.answer = path => (path.endsWith('/refund') ? { ok: true, status: 200, body: { refund: { type: 'recorded', receipt: 'off', recorded: true }, amountCents: 4220, stockDone: true } } : null);
  desk.tap('pos-sales-refund');
  assert.match(await desk.settle(), /Ring up another item/);
  desk.tap('pos-sales-again');
  assert.match(await desk.settle(), /Paying: <strong>Uma Stone<\/strong>/);
});
