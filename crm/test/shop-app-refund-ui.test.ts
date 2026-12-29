/**
 * The two refund windows and an order a family paid in the members app: Refund items on Pro Shop, Sales
 * (sales-desk.js) and the refund by amount in Billing (refund-booking.js inside transactions-desk.js).
 * Both ask what happens to a piece that was not picked up yet: cancel the pickup, or keep it.
 * A sale at the register reads and sends what it always did. A stand-in server answers; invented people only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const read = (name: string) => readFileSync(fileURLToPath(new URL(`../ui/${name}`, import.meta.url)), 'utf8');
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const REF = uid(700);
const SALE_KEY = 'app:0123456789abcdef0123456789abcdef0123';
type Row = Record<string, any>;
const ok = (body: Row) => ({ ok: true, status: 200, body });
const no = (status: number, code: string, message: string) => ({ ok: false, status, body: { error: { code, message } } });
const esc = (value: unknown) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const words = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/’/g, "'").replace(/\s+/g, ' ');

/* ---- Pro Shop, Sales: Refund items ---- */

const GLOVES = { id: '1', lineNo: 1, itemId: uid(1), name: 'Sparring Gloves', variant: 'M', qty: 1, priceCents: 4000, owed: 1 };
const BELT = { id: '2', lineNo: 2, itemId: uid(2), name: 'Sparring Belt', variant: '', qty: 1, priceCents: 1000, owed: 0 };
const appSale = (over: Row = {}): Row => ({
  paymentRef: REF, soldOn: '2026-12-28', soldAt: '2026-12-28T21:05:00Z', locationId: 'waunakee', buyerName: 'Ana Alder', memberId: uid(901), method: 'card', methodLabel: 'Visa ending 1111',
  last4: '1111', receiptNumber: 'ABCD1234', soldBy: '', note: 'Ordered in the app by the family', itemsSaved: true, taxCents: 220, feeCents: 0, totalCents: 4220, leftCents: 4220, waitingCents: 0,
  lines: [{ lineNo: 1, description: 'Sparring Gloves · M', qty: 1, amountCents: 4000, totalCents: 4220, refundedQty: 0 }],
  held: [GLOVES], returns: [], saleKey: SALE_KEY, stockWaiting: false, stockSaved: true, canRefund: true, refundNote: '', canEmail: true, email: 'ana@example.test', ...over,
});
const twoLines = (over: Row = {}): Row => appSale({
  taxCents: 275, totalCents: 5275, leftCents: 5275, held: [GLOVES, BELT],
  lines: [{ lineNo: 1, description: 'Sparring Gloves · M', qty: 1, amountCents: 4000, totalCents: 4220, refundedQty: 0 }, { lineNo: 2, description: 'Sparring Belt', qty: 1, amountCents: 1000, totalCents: 1055, refundedQty: 0 }], ...over,
});
const REFUNDED = ok({ refund: { type: 'refund', receipt: 'off', recorded: true }, amountCents: 4220, stockDone: true });

/** The Sales page by itself. What the Pro Shop page lends it is stood in for here. */
function sales(over: { sale?: Row; refund?: any[] } = {}) {
  const fields: Record<string, any> = {};
  const root: any = { crypto: globalThis.crypto, scrollTo() {} };
  const context = vm.createContext({ globalThis: root, document: { getElementById: (id: string) => fields[id] || null }, console, Intl, Date, Promise, URLSearchParams, Uint8Array, encodeURIComponent });
  vm.runInContext(read('sales-desk.js'), context, { filename: 'sales-desk.js' });
  const sent: Array<{ path: string; body: any }> = [];
  const gets: string[] = [];
  const state = { sale: over.sale || appSale(), refund: over.refund || [REFUNDED], stock: 0 };
  const ctx: any = {
    esc, money: (cents: number) => (cents < 0 ? '-' : '') + '$' + (Math.abs(cents) / 100).toFixed(2), schoolId: () => 'waunakee', live: true, token: () => 'token', render() {}, toast() {},
    api(path: string, opts?: { method?: string; body?: any }) {
      if (!opts?.body) { gets.push(path); return Promise.resolve(path === '/v1/pro-shop/sales/' + REF ? ok({ sale: state.sale }) : ok({ sales: [], types: [], total: 0 })); }
      sent.push({ path, body: JSON.parse(JSON.stringify(opts.body)) });
      return Promise.resolve(state.refund.length > 1 ? state.refund.shift() : state.refund[0]);
    },
  };
  const shop = { schoolName: (id: string) => id, showWhen: (day: string) => day, unfinishedHtml: () => '', choices: () => [], stockChanged: () => { state.stock += 1; }, sellTo() {} };
  const desk = root.CrmSalesDesk;
  const settle = async (): Promise<string> => { for (let i = 0; i < 40; i += 1) await Promise.resolve(); return desk.page(ctx, shop); };
  const touch = (act: string, attrs: Row = {}) => { desk.handle(act, { getAttribute: (name: string) => attrs[name] ?? null }, ctx, shop); };
  const tap = async (act: string, attrs: Row = {}) => { touch(act, attrs); return settle(); };
  const fill = (values: Row) => { for (const key of Object.keys(fields)) delete fields[key]; for (const [id, value] of Object.entries(values)) fields[id] = typeof value === 'boolean' ? { checked: value } : { value }; };
  return {
    desk, ctx, sent, gets, state, settle, tap, touch, fill,
    refundForm: async () => { await tap('pos-sales-open', { 'data-ref': REF }); return tap('pos-sales-form', { 'data-kind': 'refund' }); },
    body: () => sent.filter(call => call.path.endsWith('/refund')).map(call => ({ ...call.body, returnKey: '' })),
  };
}

test('Refund items on an app order asks what happens to the pickup, and sends nothing without an answer', async () => {
  const page = sales();
  const html = await page.refundForm();
  assert.match(words(html), /Sparring Gloves · M 1 not picked up yet/);
  assert.match(html, /<strong>Ana has not picked this up yet\. What happens to the pickup\?<\/strong>/);
  assert.match(words(html), /Cancel the pickup\. It stays on the shelf to sell\. Keep the pickup\. The family still gets it\./);
  assert.equal((html.match(/type="radio"/g) || []).length, 2);
  assert.doesNotMatch(html, / checked/, 'nothing is picked in advance');
  assert.doesNotMatch(html, /pos-back-stock|Put what came back on the shelf/, 'nothing came back, so there is no shelf tick');
  page.fill({ 'pos-back-qty-0': '1', 'pos-back-reason': 'Changed their mind' });
  const stopped = await page.tap('pos-sales-review');
  assert.match(stopped, /role="alert">Choose what happens to the pickup first\. Nothing was given back\.</);
  assert.equal(page.sent.length, 0);
});

test('cancel the pickup: the last step says so, and the answer goes with the refund', async () => {
  const page = sales();
  await page.refundForm();
  page.fill({ 'pos-back-qty-0': '1', 'pos-back-reason': 'Changed their mind', 'pos-back-order-0-cancel': true, 'pos-back-order-0-keep': false });
  const confirm = await page.tap('pos-sales-review');
  page.fill({});
  assert.match(words(confirm), /Give back \$42\.20 to Visa ending 1111\? Sparring Gloves · M\. The pickup is canceled\. It stays on the shelf to sell\. Changed their mind/);
  assert.equal(page.sent.length, 0, 'the amount is shown first');
  page.touch('pos-sales-refund');
  const done = await page.tap('pos-sales-refund');
  assert.deepEqual(page.body(), [{ returnKey: '', expectedCents: 4220, reason: 'Changed their mind', confirm: true, restock: false, lines: [{ from: '1', qty: 1, order: 'cancel' }] }], 'a double tap sends one');
  assert.match(words(done), /\$42\.20 was refunded\. It can take a few days to reach the card or bank account\. The pickup is canceled\./);
  assert.equal(page.state.stock, 1, 'Orders is read again');
});

test('keep the pickup: the family still gets it, and that is what is sent and said', async () => {
  const page = sales();
  await page.refundForm();
  page.fill({ 'pos-back-qty-0': '1', 'pos-back-reason': 'Our mistake', 'pos-back-order-0-cancel': false, 'pos-back-order-0-keep': true });
  const confirm = await page.tap('pos-sales-review');
  page.fill({});
  assert.match(words(confirm), /The pickup is kept\. The family still gets it\. Our mistake/);
  // Going back shows the answer that was given.
  assert.match(await page.tap('pos-sales-back'), /id="pos-back-order-0-keep" value="keep" checked/);
  await page.tap('pos-sales-review');
  const done = await page.tap('pos-sales-refund');
  assert.deepEqual(page.body()[0].lines, [{ from: '1', qty: 1, order: 'keep' }]);
  assert.equal(page.body()[0].restock, false);
  assert.match(words(done), /was refunded\. .*The family still picks it up\./);
});

test('one piece picked up and one not: only the one that waits is asked about, and only the other can go back on the shelf', async () => {
  const page = sales({ sale: twoLines() });
  const first = await page.refundForm();
  assert.doesNotMatch(first, /What happens to the pickup/, 'nothing is chosen yet');
  assert.match(words(first), /Put what came back on the shelf .*This is only for pieces the family already picked up\./);
  assert.equal(page.desk.onInput({ id: 'pos-back-qty-0', value: '1' }), true, 'choosing a piece draws its question');
  page.fill({ 'pos-back-qty-0': '1', 'pos-back-qty-1': '1', 'pos-back-reason': 'Wrong size', 'pos-back-stock': true });
  const asked = await page.settle();
  assert.equal((asked.match(/What happens to the pickup/g) || []).length, 1);
  assert.match(asked, /id="pos-back-order-0-cancel"/);
  assert.doesNotMatch(asked, /pos-back-order-1/);
  page.fill({ 'pos-back-qty-0': '1', 'pos-back-qty-1': '1', 'pos-back-reason': 'Wrong size', 'pos-back-stock': true, 'pos-back-order-0-cancel': false, 'pos-back-order-0-keep': true });
  const confirm = await page.tap('pos-sales-review');
  page.fill({});
  assert.match(words(confirm), /Give back \$52\.75 .*The pickup is kept\. The family still gets it\. What came back goes on the shelf\. Wrong size/);
  await page.tap('pos-sales-refund');
  assert.deepEqual([page.body()[0].lines, page.body()[0].restock], [[{ from: '1', qty: 1, order: 'keep' }, { from: '2', qty: 1 }], true]);

  // Only the piece that waits goes back: the tick is on, and still nothing is put on the shelf.
  const other = sales({ sale: twoLines() });
  await other.refundForm();
  other.fill({ 'pos-back-qty-0': '1', 'pos-back-qty-1': '0', 'pos-back-reason': 'Wrong size', 'pos-back-stock': true, 'pos-back-order-0-cancel': true });
  await other.tap('pos-sales-review');
  other.fill({});
  await other.tap('pos-sales-refund');
  assert.deepEqual([other.body()[0].lines, other.body()[0].restock], [[{ from: '1', qty: 1, order: 'cancel' }], false]);
});

test('the server asks after all: the sale is read again, the question shows, and the next try is a new request', async () => {
  const page = sales({ sale: appSale({ held: [{ ...GLOVES, owed: 0 }] }), refund: [no(400, 'ask_order', 'Choose what happens to the pickup first. Nothing was given back.'), REFUNDED] });
  const before = await page.refundForm();
  assert.doesNotMatch(before, /What happens to the pickup/, 'this page thought it was picked up');
  page.fill({ 'pos-back-qty-0': '1', 'pos-back-reason': 'Changed their mind', 'pos-back-stock': false });
  await page.tap('pos-sales-review');
  page.fill({});
  page.state.sale = appSale();
  const reads = page.gets.length;
  const asked = await page.tap('pos-sales-refund');
  assert.match(asked, /role="alert">Choose what happens to the pickup first\. Nothing was given back\.</);
  assert.match(asked, /What happens to the pickup/);
  assert.equal(page.gets.length, reads + 1);
  page.fill({ 'pos-back-qty-0': '1', 'pos-back-reason': 'Changed their mind', 'pos-back-order-0-cancel': true });
  await page.tap('pos-sales-review');
  page.fill({});
  await page.tap('pos-sales-refund');
  const keys = page.sent.map(call => call.body.returnKey);
  assert.equal(keys.length, 2);
  assert.notEqual(keys[0], keys[1]);
  assert.deepEqual(page.body()[1].lines, [{ from: '1', qty: 1, order: 'cancel' }]);
});

test('Orders can open Refund items with the piece chosen and Cancel the pickup set, and nothing is sent by that', async () => {
  const page = sales({ sale: twoLines({ buyerName: 'Ana <b>Alder' }) });
  page.desk.openRefund(page.ctx, REF, { orderKey: `sale:${SALE_KEY}:0`, order: 'cancel' });
  const html = await page.settle();
  assert.match(html, /<h2>Refund items<\/h2>/);
  assert.match(html, /<select id="pos-back-qty-0"><option value="0">0<\/option><option value="1" selected>1<\/option>/);
  assert.match(html, /<select id="pos-back-qty-1"><option value="0" selected>0<\/option>/);
  assert.match(html, /id="pos-back-order-0-cancel" value="cancel" checked/);
  assert.match(html, /<strong>Ana has not picked this up yet/);
  assert.equal(page.sent.length, 0);
  // Staff still give a reason and see the amount before anything goes.
  assert.match(await page.tap('pos-sales-review'), /Enter a reason\./);

  const byLine = sales();
  byLine.desk.openRefund(byLine.ctx, REF, { lineNo: 1, order: 'keep' });
  assert.match(await byLine.settle(), /id="pos-back-order-0-keep" value="keep" checked/);

  const front = sales({ sale: appSale({ canRefund: false, refundNote: 'Only an owner or a manager can refund.' }) });
  front.desk.openRefund(front.ctx, REF, { lineNo: 1, order: 'cancel' });
  const shown = await front.settle();
  assert.doesNotMatch(shown, /Refund items/);
  assert.match(shown, /Only an owner or a manager can refund\./);
});

test('a sale at the register reads and sends what it always did', async () => {
  const register = appSale({ saleKey: 'pos-0123456789abcdef', method: 'cash', methodLabel: 'Cash', last4: null, note: '' });
  const page = sales({ sale: register, refund: [ok({ refund: { type: 'recorded', receipt: 'off', recorded: true }, amountCents: 4220, stockDone: true })] });
  const html = await page.refundForm();
  assert.match(words(html), /Sparring Gloves · M 1 still on Orders Came back/);
  assert.doesNotMatch(html, /pickup|type="radio"/);
  assert.match(words(html), /Put what came back on the shelf Leave this off if it is worn or damaged\. Pieces still on Orders come off Orders instead\./);
  assert.equal(page.desk.onInput({ id: 'pos-back-qty-0', value: '1' }), false, 'the page is not drawn again while staff choose');
  page.fill({ 'pos-back-qty-0': '1', 'pos-back-reason': 'Too small', 'pos-back-stock': true });
  const confirm = await page.tap('pos-sales-review');
  page.fill({});
  assert.match(words(confirm), /Record \$42\.20 given back\? Sparring Gloves · M\. It comes off Orders\. Nothing goes back on the shelf\. Too small/);
  const done = await page.tap('pos-sales-refund');
  assert.deepEqual(page.body(), [{ returnKey: '', expectedCents: 4220, reason: 'Too small', confirm: true, restock: true, lines: [{ from: '1', qty: 1 }] }]);
  assert.match(words(done), /\$42\.20 is recorded as given back\. Hand it over now\. Ring up another item/);
  assert.doesNotMatch(done, /pickup/i);
});

/* ---- Billing: a refund by amount ---- */

const ROW = {
  paymentRef: REF, source: 'crm', type: 'payment', status: 'paid', paidOn: '2026-12-28', locationId: 'waunakee', memberId: 'm-1', memberName: 'Ana Alder', description: 'Sparring Gloves · M',
  kind: 'retail', method: 'Visa ending 1111', priceCents: 4000, taxCents: 220, feeCents: 0, amountCents: 4220, invoiceNumber: 'app0123456789abcdef', transactionId: '400', note: 'Ordered in the app by the family',
  recordedBy: '', refundedCents: 0, waitingCents: 0, wentBackFor: [], refundableCents: 4220, canRefund: true, partyBooked: false,
};
const PICKUP = { kind: 'shop', id: 'line-1', name: 'Ana <Alder>', what: 'Sparring Gloves · M', when: '', locationId: 'waunakee', partCents: 4220, onShelf: true, mayCancel: true, why: '' };
const back = (amountCents: number, remainingCents = 0) => ok({ refunded: true, type: 'refund', amountCents, remainingCents, recorded: true, receipt: 'off' });
const canceled = (moved = 1) => ok({ lines: [{ id: 'line-1', status: 'canceled' }], moved, short: [], charges: false });
const LOST = { ok: false, status: 0, offline: true, body: null };

let clock = 0;
class FakeDate extends Date { static now() { return Date.now() + clock; } }

type Answers = { row?: object; bookings?: any[]; refund?: any[]; cancel?: any[] };
/** The refund window of Billing. Each list answers its requests in order, and the last answer again and again. */
function billing(answers: Answers) {
  const root: any = { scrollTo() {}, crypto: globalThis.crypto };
  const fields: Record<string, any> = {};
  const calls: Array<{ path: string; method: string; body?: any }> = [];
  const next = (list: any[] | undefined, what: string) => { assert.ok(list?.length, 'nothing answers ' + what); return list.length > 1 ? list.shift() : list[0]; };
  const context = vm.createContext({ globalThis: root, document: { getElementById: (id: string) => fields[id] || null }, URLSearchParams, Intl, Date: FakeDate, Uint8Array, encodeURIComponent });
  for (const file of ['refund-booking.js', 'transactions-desk.js']) vm.runInContext(read(file), context);
  const ctx: any = {
    live: true, token: () => 'token-1', render() {}, toast() {}, memberChanged() {}, bookingChanged() {}, school: (id: string) => ({ name: id }), schoolId: () => 'waunakee', icon: () => '',
    esc, money: (cents: number) => '$' + (cents / 100).toFixed(2),
    api: async (path: string, options: any = {}) => {
      calls.push({ path, method: options.method || 'GET', body: options.body && JSON.parse(JSON.stringify(options.body)) });
      if (path.startsWith('/v1/billing/transactions?')) return ok({ transactions: [answers.row ?? ROW], count: 1, limit: 50, offset: 0, totals: null, canExport: false });
      if (path.startsWith('/v1/billing/gymdesk-history')) return no(404, 'not_found', 'Not found.');
      if (path.endsWith('/bookings')) { const said = next(answers.bookings, path); return Array.isArray(said) ? ok({ bookings: said }) : said; }
      return next(path.endsWith('/refund') ? answers.refund : answers.cancel, path);
    },
  };
  const tx = root.CrmTransactions;
  const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise(resolve => setImmediate(resolve)); };
  const html = () => String(tx.dialog(ctx));
  const press = async (act: string, attrs: Record<string, string> = {}) => { clock += 1000; tx.handle(act, { getAttribute: (key: string) => attrs[key] ?? null }, ctx); await settle(); return html(); };
  return {
    press, html, calls, text: () => words(html()),
    posts: () => calls.filter(call => call.method === 'POST').map(call => call.path.split('/').slice(-1)[0]),
    sent: (end: string) => calls.filter(call => call.method === 'POST' && call.path.endsWith(end)),
    looked: () => calls.filter(call => call.path.endsWith('/bookings')).length,
    choose: (to: string, id = 'line-1') => press('rb-choice', { 'data-id': id, 'data-to': to }),
    open: async (amount: string, reason = 'Changed their mind') => {
      tx.page(ctx); await settle(); tx.page(ctx);
      await press('tx-refund', { 'data-where': 'list', 'data-index': '0', 'data-ref': REF });
      fields['tx-refund-amount'] = { value: amount };
      fields['tx-refund-reason'] = { value: reason };
      return press('tx-refund-review');
    },
  };
}
const picked = (html: string) => [...html.matchAll(/role="radio" aria-checked="true" data-act="rb-choice" data-id="([^"]+)" data-to="([^"]+)"/g)].map(found => found[1] + ' ' + found[2]);

test('a refund by amount of an app order asks about the pickup, and the cancel goes after the money', async () => {
  const page = billing({ bookings: [[PICKUP]], refund: [back(4220)], cancel: [canceled()] });
  const html = await page.open('42.20');
  assert.match(html, /<h3>After the refund<\/h3><p>Ana has not picked this up yet\. What happens to the pickup\?<\/p>/);
  assert.match(html, /<strong>Ana &lt;Alder><\/strong><span>Sparring Gloves · M<\/span>/, 'names are escaped');
  assert.match(page.text(), /Cancel the pickup It stays on the shelf to sell\. Keep the pickup The family still gets it\./);
  assert.doesNotMatch(page.text(), /booking|This is only about this family/);
  assert.deepEqual(picked(html), []);
  await page.press('tx-refund-send');
  assert.match(page.text(), /Choose what happens to the pickup first\. Nothing was given back\./);
  assert.deepEqual(page.posts(), []);
  assert.deepEqual(picked(await page.choose('cancel')), ['line-1 cancel']);
  await page.press('tx-refund-send');
  assert.deepEqual(page.posts(), ['refund', 'status'], 'the money first');
  const refund = page.sent('/refund')[0].body;
  assert.deepEqual(['takesOff' in refund, 'cancelsParty' in refund], [false, false], 'the refund itself is the one it always was');
  assert.deepEqual(page.sent('/status')[0], { path: '/v1/pro-shop/desk/status', method: 'POST', body: { ids: ['line-1'], status: 'canceled', afterRefund: REF, note: 'Refunded: Changed their mind' } });
  assert.match(page.text(), /\$42\.20 was refunded\. .*The pickup of Sparring Gloves · M is canceled\. It stays on the shelf to sell\. Close/);
});

test('keep the pickup: the money goes back and nothing is canceled', async () => {
  const page = billing({ bookings: [[PICKUP]], refund: [back(4220)] });
  await page.open('42.20');
  await page.choose('keep');
  await page.press('tx-refund-send');
  assert.deepEqual(page.posts(), ['refund']);
  assert.match(page.text(), /was refunded\. .*Ana still picks up Sparring Gloves · M\./);
});

test('a part of the money: still nothing is picked in advance, and each piece of two is asked', async () => {
  const belt = { ...PICKUP, id: 'line-2', what: 'Sparring Belt', onShelf: false };
  const page = billing({ bookings: [[PICKUP, belt]], refund: [back(1000, 3220)], cancel: [canceled()] });
  const html = await page.open('10');
  assert.deepEqual(picked(html), []);
  assert.match(html, /<p>Ana has not picked these up yet\. Choose for each one\.<\/p>/);
  assert.doesNotMatch(page.text(), /Only a part of the money goes back/);
  assert.match(page.text(), /Sparring Belt Cancel the pickup The family does not get it\. Keep the pickup The family still gets it\./, 'nothing of it is on the shelf yet');
  await page.choose('cancel');
  await page.press('tx-refund-send');
  assert.match(page.text(), /Choose what happens to the pickup first\. Nothing was given back\./);
  assert.deepEqual(page.posts(), []);
  await page.choose('keep', 'line-2');
  await page.press('tx-refund-send');
  assert.deepEqual(page.posts(), ['refund', 'status']);
  assert.deepEqual(page.sent('/status')[0].body.ids, ['line-1']);
  assert.match(page.text(), /The pickup of Sparring Gloves · M is canceled\. It stays on the shelf to sell\. Ana still picks up Sparring Belt\./);
});

test('the money went back and the cancel was refused: only the cancel is tried again', async () => {
  const page = billing({ bookings: [[PICKUP]], refund: [back(4220)], cancel: [no(409, 'refund_or_say_no', 'Choose what happens to the money first. Nothing was changed.'), LOST, canceled()] });
  await page.open('42.20');
  await page.choose('cancel');
  await page.press('tx-refund-send');
  assert.match(page.html(), /<strong>The money went back\. The pickup is still on Orders\.<\/strong>/);
  assert.match(page.text(), /Sparring Gloves · M for Ana was not canceled\. Choose what happens to the money first\. Nothing was changed\. Try only the cancel again\. It does not send any money\. If you close this, cancel it on Pro Shop, Orders\. Cancel the pickup Close/);
  assert.doesNotMatch(page.html(), /tx-refund-send/);
  await page.press('tx-refund-cancel');
  assert.match(page.text(), /The CRM did not answer\./);
  await page.press('tx-refund-cancel');
  assert.match(page.text(), /The pickup of Sparring Gloves · M is canceled\./);
  assert.deepEqual(page.posts(), ['refund', 'status', 'status', 'status'], 'one refund');
});

test('handed over while the window was open: nothing is canceled, and the window says so', async () => {
  const page = billing({ bookings: [[PICKUP], []], refund: [back(4220)] });
  await page.open('42.20');
  await page.choose('cancel');
  await page.press('tx-refund-send');
  assert.deepEqual(page.posts(), ['refund']);
  assert.match(page.text(), /Sparring Gloves · M was picked up or canceled already\./);

  const late = billing({ bookings: [[PICKUP]], refund: [back(4220)], cancel: [ok({ lines: [{ id: 'line-1', status: 'picked_up' }], moved: 0, short: [], charges: false })] });
  await late.open('42.20');
  await late.choose('cancel');
  await late.press('tx-refund-send');
  assert.match(late.text(), /Sparring Gloves · M was picked up or canceled already\./);
});

test('a refund with no clear answer leaves the pickup, and says where to cancel it', async () => {
  const page = billing({ bookings: [[PICKUP]], refund: [no(502, 'refund_unconfirmed', 'Authorize.net did not give a clear answer.')] });
  await page.open('42.20');
  await page.choose('cancel');
  await page.press('tx-refund-send');
  assert.match(page.text(), /Nothing about the pickup changed\. Your choice waits: The pickup of Sparring Gloves · M is canceled\. If the money went back, cancel the pickup on Pro Shop, Orders\./);
  assert.deepEqual(page.posts(), ['refund']);

  const lost = billing({ bookings: [[PICKUP]], refund: [LOST] });
  await lost.open('42.20');
  await lost.choose('keep');
  await lost.press('tx-refund-send');
  assert.match(lost.text(), /Nothing about the pickup has changed yet\. Ana still picks up Sparring Gloves · M\./);
});

test('a pickup at a school that is not on this login stays, and the window says why', async () => {
  const away = { ...PICKUP, mayCancel: false, why: 'This order is at a school that is not on your login. Ask that school to cancel the pickup.' };
  const page = billing({ bookings: [[away]], refund: [back(4220)] });
  const html = await page.open('42.20');
  assert.match(page.text(), /It stays on Orders\. This order is at a school that is not on your login\. Ask that school to cancel the pickup\./);
  assert.doesNotMatch(html, /data-act="rb-choice"/);
  await page.press('tx-refund-send');
  assert.deepEqual(page.posts(), ['refund']);
});

test('a sale at the register is not looked up and not asked about, as before', async () => {
  for (const row of [{ ...ROW, invoiceNumber: 'pos0123456789abcdefg', note: '' }, { ...ROW, kind: 'tuition', description: 'Tuition' }, { ...ROW, kind: 'gn_retail', invoiceNumber: 'pos0123456789abcdefg', note: 'Riley Sample' }]) {
    const page = billing({ row, refund: [back(4220)] });
    const html = await page.open('42.20');
    assert.equal(page.looked(), 0, row.kind);
    assert.doesNotMatch(html, /After the refund/);
    await page.press('tx-refund-send');
    assert.deepEqual(page.posts(), ['refund']);
    assert.doesNotMatch(page.text(), /pickup/i);
  }
  // An app order by its note alone, or by its invoice number alone.
  for (const row of [{ ...ROW, invoiceNumber: '' }, { ...ROW, note: '' }, { ...ROW, kind: 'gn_retail' }]) {
    const page = billing({ row, bookings: [[PICKUP]], refund: [back(4220)] });
    await page.open('42.20');
    assert.equal(page.looked(), 1);
  }
});
