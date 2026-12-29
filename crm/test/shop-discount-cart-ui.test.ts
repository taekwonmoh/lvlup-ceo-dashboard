/**
 * Pro Shop discounts at the register (ui/shop-discount-cart.js with ui/pos-desk.js), against a
 * stand-in server. With the switch off the register is the page it was and a sale sends what it
 * sent before. With it on: a discount on a line, what a student is owed, a line that is split,
 * a sale that comes to $0.00, and the server's own words when it says no.
 * Invented people only. Nothing here reaches a network, a card, or a database.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register, SAM, type Call } from './pos-register-harness.ts';

type Row = Record<string, any>;
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const at = (qty: number) => ({ stockQty: qty, locations: [{ locationId: 'waunakee', qty }] });
const item = (n: number, name: string, label: string, priceCents: number, over: Row = {}): Row => ({
  id: uid(n), sku: 'sku-' + n, name, brand: 'lvlup', category: 'Apparel', priceCents, lowStockAt: 1, active: true, productGroup: null,
  variants: label ? [{ label }] : [], gymdeskProductId: String(n), ...at(5), ...over,
});
const CAP = uid(1);
const STICKER = uid(2);
const WEAPON_1 = uid(5);
const WEAPON_2 = uid(6);
const CARD = uid(9);
/** A cap, a sticker that costs nothing, a weapon in two sizes with none left in the second, and a gift card. */
const ITEMS = [
  item(1, 'Cap', '', 1000), item(2, 'Sticker', '', 0),
  item(5, 'Dragon combat weapon', 'Size 1', 4500, { category: 'Weapons' }), item(6, 'Dragon combat weapon', 'Size 2', 4500, { category: 'Weapons', ...at(0) }),
  item(9, 'Gift card', '', 2500, { category: 'Gift Cards' }),
];
/** A custom uniform as the uniform form hands it to the register. It is not in the catalog. */
const MADE = { id: uid(777), name: 'Custom uniform', variant: 'Size 3', priceCents: 12000, details: [{ label: 'Uniform', value: 'Custom uniform', cents: 12000 }] };
const PRICES: Record<string, number> = { 'sku-1': 1000, 'sku-2': 0, 'sku-5': 4500, 'sku-6': 4500, 'sku-9': 2500, [MADE.id]: 12000 };

const rule = (n: number, name: string, over: Row = {}): Row => ({
  id: uid(n), name, kind: 'percent', words: '10% off.', hasCode: false, appliesTo: 'all', targets: [], audience: 'everyone', planGroups: [],
  needsStudent: false, perMemberLimit: null, piecesPerUse: null, reasonRequired: false, systemKey: null, ...over,
});
const target = (itemId: string) => ({ target: 'item', category: null, productGroup: null, itemId, variant: null, customProduct: null, customStyle: null });
const TEN = rule(501, 'Team ten');
const WEAPON = rule(502, 'ADP free combat weapon', {
  kind: 'comp', words: 'Free. Once per student.', appliesTo: 'some', targets: [target(WEAPON_1), target(WEAPON_2)], needsStudent: true, perMemberLimit: 1, piecesPerUse: 1, systemKey: 'adp_weapon',
});
const PRIZE = rule(503, 'Prize', { kind: 'comp', words: 'Free.', appliesTo: 'some', targets: [target(CAP)], reasonRequired: true });
const UNIFORM = rule(504, 'ADP free uniform', {
  kind: 'comp', words: 'Free. Once per student.', appliesTo: 'some', needsStudent: true, perMemberLimit: 1, piecesPerUse: 1, systemKey: 'adp_uniform',
  targets: [{ target: 'custom', category: null, productGroup: null, itemId: null, variant: null, customProduct: 'uniform', customStyle: null }],
});
const RULES = [TEN, WEAPON, PRIZE, UNIFORM];

const ok = (body: Row) => ({ ok: true, status: 200, body });
const no = (status: number, code: string, message: string) => ({ ok: false, status, body: { error: { code, message } } });

/** The discount routes of the server, as the contract has them. It prices from its own list and reads no price. */
function server(over: { on?: boolean; mayManual?: boolean; quote?: (body: Row) => unknown; freeSale?: (body: Row) => unknown; code?: string; owed?: Row[]; usedUp?: (memberId: string | null) => string[]; age?: number | null } = {}) {
  const gets: string[] = [];
  const state = { owedLeft: 1, taxCents: 0 };
  function priced(body: Row) {
    const lines = (body.lines as Row[]).map((line, index) => {
      const ask = ((body.discounts || []) as Row[]).filter(one => one.line === index)[0];
      const unitCents = PRICES[line.refId];
      const listCents = unitCents * line.qty;
      const found = ask && ask.ruleId ? RULES.filter(one => one.id === ask.ruleId)[0] : null;
      const coded = !ask && over.code && body.promoCode === over.code && listCents && line.refId !== 'sku-9' ? TEN : null;
      const used = found || coded;
      const offCents = ask?.manual ? (ask.manual.kind === 'free' ? listCents : ask.manual.kind === 'percent' ? Math.floor(listCents * ask.manual.percent / 100) : Math.min(listCents, ask.manual.amountCents))
        : used ? (used.kind === 'comp' ? listCents : Math.floor(listCents / 10)) : 0;
      const name = ask?.manual ? (ask.manual.kind === 'free' ? 'Free item' : 'Discount') : used ? used.name : '';
      return {
        line: index, refId: line.refId, description: line.description, variant: line.variant, stockLine: line.stockLine, qty: line.qty, unitCents, listCents, offCents, paidCents: listCents - offCents, taxCents: 0,
        discount: offCents ? { ruleId: used ? used.id : null, name, code: coded ? body.promoCode : null, kind: 'percent', offCents, reason: ask?.reason || null } : null,
      };
    });
    const subtotalCents = lines.reduce((sum, line) => sum + line.listCents, 0);
    const discountCents = lines.reduce((sum, line) => sum + line.offCents, 0);
    const priceCents = subtotalCents - discountCents;
    const taxCents = Math.round(priceCents * 0.055);
    return { on: true, lines, subtotalCents, discountCents, priceCents, taxRateMilli: 5500, taxCents, totalCents: priceCents + taxCents, promoCode: body.promoCode || null };
  }
  function answer(call: Call): unknown {
    const [path, query = ''] = call.path.split('?');
    if (path === '/v1/pro-shop/discounts') {
      gets.push(call.path);
      if (over.on === false) return ok({ on: false });
      const memberId = new URLSearchParams(query).get('memberId');
      return ok({
        // mayManual is the short list of who may give by hand. Being an owner or a discount manager does not set it.
        on: true, locationId: 'waunakee', role: 'front_desk', mayManage: false, mayManual: !!over.mayManual, mayHand: !!over.mayManual, freeEmailOn: true, rules: RULES,
        usedUp: over.usedUp ? over.usedUp(memberId) : [],
        ...(memberId ? { member: { id: memberId, name: 'Sam Sample', firstName: 'Sam', age: over.age ?? null }, owed: memberId !== SAM || !state.owedLeft ? [] : over.owed || [{ ruleId: WEAPON.id, name: 'Free Dragon combat weapon', kind: 'comp', words: 'Free. Only students on ADP and Tiger Leaders. Once per student.', left: 1, targets: WEAPON.targets, systemKey: 'adp_weapon' }] } : {}),
      });
    }
    if (path === '/v1/pro-shop/discounts/quote') {
      if (over.on === false) return no(409, 'discounts_off', 'Discounts are not on yet. Nothing was changed.');
      if (body(call).promoCode && body(call).promoCode !== over.code) return no(400, 'bad_discount', 'That code was not found. Check the letters and try again. Nothing was charged.');
      const said = over.quote?.(call.body);
      if (said) return said;
      const sale = priced(call.body);
      state.taxCents = sale.taxCents;
      return ok(sale);
    }
    // Cash for a sale with a discount: the server answers the tax and the total after the discount.
    if (path === '/v1/pos/manual-payment' && call.body.discounts) {
      return ok({ persisted: true, paymentRef: 'abcdef12-0', taxCents: state.taxCents, totalCents: call.body.expectedTotalCents });
    }
    if (path === '/v1/pro-shop/discounts/free-sale') {
      const said = over.freeSale?.(call.body);
      if (said) return said;
      const sale = priced(call.body);
      if (sale.totalCents) return no(409, 'not_free', 'This sale comes to more than nothing. Take the payment at the register. Nothing was taken off the shelf.');
      state.owedLeft = 0;
      return ok({ ...sale, done: true, already: false, saleKey: call.body.saleKey, priceCents: 0, taxCents: 0, totalCents: 0, email: 'sent' });
    }
    return null;
  }
  const body = (call: Call) => call.body || {};
  return { answer, gets, state };
}

const FILES = ['shop-groups.js', 'shop-discount-cart.js', 'pos-desk.js'];
const shop = (over: Parameters<typeof server>[0] = {}, more: Row = {}) => {
  const back = server(over);
  const desk = register({ items: ITEMS, files: FILES, answer: back.answer, ...more });
  return { ...desk, back };
};
/** What the page sent is made inside the page's own script, so it is compared as it goes over the wire. */
const wire = (value: unknown) => JSON.parse(JSON.stringify(value));
const same = (actual: unknown, expected: unknown, message?: string) => assert.deepEqual(wire(actual), wire(expected), message);
const words = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
const posts = (calls: Call[]) => calls.map(call => call.path + (call.body?.action ? ' ' + call.body.action : ''));
/** Every key anywhere in what was sent. */
function keysOf(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach(one => keysOf(one, out));
  else if (value && typeof value === 'object') for (const [key, inner] of Object.entries(value)) { out.add(key); keysOf(inner, out); }
  return out;
}

test('with the switch off the register is the page it was, asks once, and a sale sends what it sent before', async () => {
  const plain = register({ items: ITEMS });
  const off = shop({ on: false });
  const steps: Array<(desk: typeof plain) => void> = [
    () => {},
    desk => { desk.tap('pos-add', { 'data-id': CAP }); },
    desk => { desk.tap('pos-add', { 'data-id': WEAPON_1, 'data-key': WEAPON_1 + '\tSize 1' }); desk.tap('pos-add', { 'data-id': CAP }); },
    desk => { desk.tap('pos-guest'); },
    desk => { desk.type('pos-promo', 'TEAM10'); },
    desk => { desk.type('pos-promo', ''); desk.tap('pos-pay', { 'data-id': 'cash' }); },
    desk => { desk.tap('pos-checkout'); },
    desk => { desk.tap('pos-add', { 'data-id': STICKER }); },
    desk => { desk.tap('pos-pay', { 'data-id': 'preview' }); desk.tap('pos-checkout'); },
    desk => { desk.tap('pos-tab', { 'data-tab': 'fulfillment' }); },
    desk => { desk.tap('pos-tab', { 'data-tab': 'inventory' }); },
  ];
  for (const [index, step] of steps.entries()) {
    step(plain);
    step(off);
    assert.equal(await off.draw(), await plain.draw(), 'step ' + index);
  }
  // The same calls with the same bodies. Only the sale number differs, and it is made up on the page.
  const sameKeys = (calls: Call[]) => JSON.parse(JSON.stringify(calls).replace(/pos-[0-9a-f-]{36}/g, 'pos-key'));
  assert.deepEqual(sameKeys(off.calls), sameKeys(plain.calls));
  same(posts(off.calls), ['/v1/pro-shop/sales/stock start', '/v1/pos/manual-payment', '/v1/pro-shop/sales/stock finish', '/v1/pro-shop/sales/stock start', '/v1/pro-shop/sales/stock finish']);
  // A free sale is still the plain "no charge" one: no free flag, and nothing about discounts is sent.
  assert.equal(off.calls[3].body.method, 'none');
  assert.equal('free' in off.calls[3].body, false);
  for (const call of off.calls) for (const key of ['discounts', 'promoCode', 'free']) assert.equal(keysOf(call.body).has(key), false, key);
  assert.equal(off.calls.some(call => call.path.includes('/discounts')), false);
  // One question, once. No tap and no draw asks again.
  same(off.back.gets, ['/v1/pro-shop/discounts?locationId=waunakee']);
  // A tap meant for the discount page does nothing while it is off.
  off.tap('pos-tab', { 'data-tab': 'register' });
  off.tap('pos-add', { 'data-id': CAP });
  const before = await off.draw();
  assert.equal(off.tap('pos-dc-open', { 'data-index': '0' }), true);
  assert.equal(await off.draw(), before);
  assert.doesNotMatch(before, /pos-dc-|sdc-/);
});

test('with the switch off the page is not drawn again for the answer', async () => {
  const back = server({ on: false });
  const desk = register({ items: ITEMS, files: FILES, answer: back.answer });
  await desk.draw();
  let draws = 0;
  desk.ctx.render = () => { draws += 1; };
  desk.tap('pos-add', { 'data-id': CAP });
  const afterTap = draws;
  await desk.draw();
  await desk.draw();
  assert.equal(draws, afterTap);
  assert.equal(back.gets.length, 1);
});

test('a discount is picked on a line, the server prices it, and the sale sends no price for it', async () => {
  const desk = shop();
  await desk.draw();
  desk.tap('pos-add', { 'data-id': CAP });
  desk.tap('pos-add', { 'data-id': CARD });
  let html = await desk.draw();
  // One button per line that can take a discount. Never on a gift card.
  assert.equal((html.match(/data-act="pos-dc-open"/g) || []).length, 1);
  assert.match(html, /data-act="pos-dc-open" data-index="0" aria-label="Discount for Cap"/);
  // No discount yet, so nothing was asked and the page added it up itself, as before.
  same(desk.calls, []);
  assert.match(words(html), /Sales tax \(5\.5%\) \$1\.93 Total \$36\.93/);
  // The plain way to finish without a charge is gone. A free item needs a discount.
  assert.doesNotMatch(html, /data-act="pos-pay" data-id="preview"/);
  assert.match(words(html), /A free item needs a discount, and it goes on record\./);

  desk.tap('pos-dc-open', { 'data-index': '0' });
  html = await desk.draw();
  assert.match(html, /role="dialog" aria-modal="true" aria-label="Discount"/);
  // The panel can take the cursor, so a keyboard and a screen reader land inside the sheet.
  assert.match(html, /<div class="sdc-panel" tabindex="-1">/);
  assert.match(words(html), /Team ten 10% off\./);
  // The free weapon does not cover a cap, and this login cannot type its own discount.
  assert.doesNotMatch(html, /ADP free combat weapon|Other discount/);
  desk.tap('pos-dc-rule', { 'data-id': TEN.id });
  html = await desk.draw();
  assert.doesNotMatch(html, /role="dialog"/);
  assert.equal(desk.calls.length, 1);
  assert.equal(desk.calls[0].path, '/v1/pro-shop/discounts/quote');
  same(desk.calls[0].body, {
    locationId: 'waunakee',
    lines: [{ refId: 'sku-1', description: 'Cap', qty: 1, variant: '', stockLine: 0 }, { refId: 'sku-9', description: 'Gift card', qty: 1, variant: '', stockLine: 1 }],
    discounts: [{ line: 0, ruleId: TEN.id }],
  });
  assert.match(words(html), /Team ten −\$1\.00\. Now \$9\.00\./);
  assert.match(words(html), /Subtotal \$35\.00 Discounts −\$1\.00 Sales tax \(5\.5%\) \$1\.87 Total \$35\.87/);
  // Drawing again asks nothing more.
  await desk.draw();
  assert.equal(desk.calls.length, 1);

  desk.tap('pos-guest');
  desk.tap('pos-pay', { 'data-id': 'cash' });
  assert.match(words(await desk.draw()), /Record \$35\.87 cash/);
  desk.tap('pos-checkout');
  html = await desk.draw();
  // The price was asked once. The sale sends back the total the server gave.
  same(posts(desk.calls), ['/v1/pro-shop/discounts/quote', '/v1/pro-shop/sales/stock start', '/v1/pos/manual-payment', '/v1/pro-shop/sales/stock finish']);
  const [, start, pay] = desk.calls;
  assert.equal('free' in start.body, false);
  assert.equal(start.body.method, 'cash');
  // The total is the server's. The price of each line is the shop price, as always. The discount is a name, never an amount.
  assert.equal(pay.body.expectedTotalCents, 3587);
  same(pay.body.discounts, [{ line: 0, ruleId: TEN.id }]);
  same(pay.body.lineItems.map((line: Row) => [line.refId, line.amountCents, line.qty, line.variant, line.stockLine]), [['sku-1', 1000, 1, '', 0], ['sku-9', 2500, 1, '', 1]]);
  assert.equal(pay.body.saleKey, start.body.saleKey);
  assert.equal('promoCode' in pay.body, false);
  // The lines that are paid and the stock list are the same items in the same order.
  same(start.body.lines.map((line: Row) => line.itemId), [CAP, CARD]);
  same(pay.body.lineItems.map((line: Row) => start.body.lines[line.stockLine].name), ['Cap', 'Gift card']);
  // Nothing about a discount carries a price, a percent, or an amount.
  for (const call of desk.calls.filter(one => one.path.includes('/discounts/'))) {
    for (const key of keysOf(call.body)) assert.doesNotMatch(key, /cents|amount|percent|price|total/i, key);
  }
  for (const key of keysOf(pay.body.discounts)) assert.doesNotMatch(key, /cents|amount|percent|price|total/i, key);
  // The receipt says what came off.
  assert.match(words(html), /Cap × 1 · \$10\.00 Team ten −\$1\.00\. Now \$9\.00\./);
  assert.match(words(html), /Discounts −\$1\.00 Sales tax \$1\.87 \$35\.87/);
});

test('an item priced nothing is not a paid line, and each discount still points at its own line', async () => {
  const desk = shop();
  await desk.draw();
  desk.tap('pos-add', { 'data-id': STICKER });
  desk.tap('pos-add', { 'data-id': CAP });
  const html = await desk.draw();
  // Nothing to take off a free sticker.
  assert.doesNotMatch(html, /data-act="pos-dc-open" data-index="0"/);
  desk.tap('pos-dc-open', { 'data-index': '1' });
  desk.tap('pos-dc-rule', { 'data-id': TEN.id });
  await desk.draw();
  desk.tap('pos-guest');
  desk.tap('pos-pay', { 'data-id': 'cash' });
  await desk.draw();
  desk.tap('pos-checkout');
  await desk.draw();
  const start = desk.calls.filter(call => call.body.action === 'start')[0];
  const pay = desk.calls.filter(call => call.path === '/v1/pos/manual-payment')[0];
  same(start.body.lines.map((line: Row) => line.name), ['Sticker', 'Cap']);
  // The quote names the cart line. The money route names the line that is sent, and that line names its stock line.
  same(desk.calls[0].body.discounts, [{ line: 1, ruleId: TEN.id }]);
  same(pay.body.lineItems.map((line: Row) => [line.refId, line.stockLine]), [['sku-1', 1]]);
  same(pay.body.discounts, [{ line: 0, ruleId: TEN.id }]);
  assert.equal(pay.body.expectedTotalCents, 950);
});

test('what a student is owed is a chip, the size is picked, and the sale that comes to nothing goes on record with no card call', async () => {
  const desk = shop();
  await desk.draw();
  assert.doesNotMatch(await desk.draw(), /sdc-owed/);
  desk.tap('pos-member', { 'data-id': SAM });
  let html = await desk.draw();
  same(desk.back.gets, ['/v1/pro-shop/discounts?locationId=waunakee', '/v1/pro-shop/discounts?locationId=waunakee&memberId=' + SAM]);
  assert.match(html, /<div class="sdc-owed" role="group" aria-label="Owed to this student"><strong>Owed<\/strong><button type="button" class="chip" data-act="pos-dc-owed"[^>]*>Free Dragon combat weapon<\/button>/);
  desk.tap('pos-dc-owed', { 'data-id': WEAPON.id });
  html = await desk.draw();
  assert.match(html, /aria-label="Pick the size"/);
  // Under the name are the words that say who the free item covers. With no age on file there is no size hint.
  assert.match(html, /<p class="meta">Free Dragon combat weapon\. Free\. Only students on ADP and Tiger Leaders\. Once per student\.<\/p><div class="sdc-rules">/);
  assert.doesNotMatch(html, /sdc-hint/);
  assert.match(words(html), /Dragon combat weapon · Size 1 Dragon combat weapon · Size 2 None here\. It goes on Orders to be ordered\./);
  desk.tap('pos-dc-pick', { 'data-id': WEAPON.id, 'data-at': '0' });
  html = await desk.draw();
  // The item and its discount are in the cart together, and the chip is used up for this sale.
  assert.doesNotMatch(html, /sdc-owed|role="dialog"/);
  assert.match(words(html), /Dragon combat weapon Size 1 · ×1 ADP free combat weapon −\$45\.00\. Now \$0\.00\./);
  assert.match(words(html), /Subtotal \$45\.00 Discounts −\$45\.00 Total \$0\.00/);
  assert.match(html, /data-act="pos-checkout">Finish\. Nothing to pay\.<\/button>/);
  // A sale that comes to nothing has its own small print, right under its button. It does not say a card is charged.
  assert.match(html, /data-act="pos-checkout">Finish\. Nothing to pay\.<\/button><p class="meta">Nothing is charged\. This free sale goes on record with its discount\.<\/p><\/div><\/div>/);
  assert.equal(html.match(/Nothing is charged\. This free sale goes on record/g)?.length, 1);
  assert.doesNotMatch(html, /A card is charged right away|Cash and checks are recorded/);
  same(desk.calls[0].body, {
    locationId: 'waunakee', memberId: SAM,
    lines: [{ refId: 'sku-5', description: 'Dragon combat weapon · Size 1', qty: 1, variant: 'Size 1', stockLine: 0 }],
    discounts: [{ line: 0, ruleId: WEAPON.id }],
  });

  desk.tap('pos-checkout');
  html = await desk.draw();
  same(posts(desk.calls), ['/v1/pro-shop/discounts/quote', '/v1/pro-shop/sales/stock start', '/v1/pro-shop/discounts/free-sale', '/v1/pro-shop/sales/stock finish']);
  const [, start, free, finish] = desk.calls;
  // Saved as a free sale before anything else, with the same items in the same order.
  assert.equal(start.body.method, 'none');
  assert.equal(start.body.free, true);
  same(start.body.lines, [{ itemId: WEAPON_1, name: 'Dragon combat weapon', variant: 'Size 1', qty: 1 }]);
  same(free.body, {
    saleKey: start.body.saleKey, locationId: 'waunakee', memberId: SAM,
    lines: [{ refId: 'sku-5', description: 'Dragon combat weapon · Size 1', qty: 1, variant: 'Size 1', stockLine: 0 }],
    discounts: [{ line: 0, ruleId: WEAPON.id }],
  });
  assert.equal(finish.body.saleKey, start.body.saleKey);
  assert.doesNotMatch(start.body.saleKey, /:/);
  // No card, no cash, no check.
  assert.equal(desk.calls.some(call => call.path === '/v1/pos/charge' || call.path === '/v1/pos/manual-payment'), false);
  // The heading reads as words. A free sale has no receipt number to put after "Receipt".
  assert.match(html, /<article class="card pos-receipt" aria-label="Receipt"><h2>Free sale receipt<\/h2>/);
  assert.doesNotMatch(words(html), /Receipt Free sale/);
  assert.match(words(html), /Done\. Nothing to pay\. The free sale is on record\. The family was emailed\./);
  assert.match(words(html), /ADP free combat weapon −\$45\.00\. Now \$0\.00\./);
  // The student is asked about again, and has nothing more coming.
  desk.tap('pos-member', { 'data-id': SAM });
  assert.doesNotMatch(await desk.draw(), /sdc-owed/);
  assert.equal(desk.back.gets.filter(path => path.includes(SAM)).length, 2);
});

test('an owed custom uniform opens the uniform form, and what is built there comes with its discount', async () => {
  const back = server({ owed: [{ ruleId: UNIFORM.id, name: 'Free custom uniform', kind: 'comp', left: 1, targets: UNIFORM.targets, systemKey: 'adp_uniform' }] });
  const desk = register({ items: ITEMS, files: FILES, answer: call => (call.path === '/v1/pro-shop/custom' ? ok({ on: true, mayPrice: false, parts: [], wait: {}, noReturns: '' }) : back.answer(call)) });
  // The form itself draws on a real page. Here it only remembers what the register gave it.
  const forms: Record<string, any> = {};
  desk.context.CrmShopCustom = { isOpen: (name: string) => !!forms[name], drop: (name: string) => { delete forms[name]; }, open: (name: string, ctx: any) => { forms[name] = ctx; }, prices: () => {} };
  await desk.draw();
  desk.tap('pos-member', { 'data-id': SAM });
  let html = await desk.draw();
  assert.match(html, /data-act="pos-dc-owed"[^>]*>Free custom uniform<\/button>/);
  // Closed without building anything: the next custom item is an ordinary one.
  desk.tap('pos-dc-owed', { 'data-id': UNIFORM.id });
  assert.equal(forms.desk.product, 'uniform');
  forms.desk.close();
  delete forms.desk;
  desk.tap('pos-custom');
  forms.desk.add({ ...MADE, id: uid(778) });
  html = await desk.draw();
  assert.doesNotMatch(html, /sdc-on"/);
  same(desk.calls, []);
  desk.tap('pos-remove', { 'data-index': '0' });
  // From the chip: the built uniform is in the cart with the free uniform on it.
  desk.tap('pos-dc-owed', { 'data-id': UNIFORM.id });
  forms.desk.add(MADE);
  html = await desk.draw();
  same(desk.calls[0].body, {
    locationId: 'waunakee', memberId: SAM,
    lines: [{ refId: MADE.id, description: 'Custom uniform · Size 3', qty: 1, variant: 'Size 3', stockLine: 0 }],
    discounts: [{ line: 0, ruleId: UNIFORM.id }],
  });
  assert.match(words(html), /ADP free uniform −\$120\.00\. Now \$0\.00\./);
  assert.match(html, /data-act="pos-checkout">Finish\. Nothing to pay\.<\/button>/);
  assert.doesNotMatch(html, /sdc-owed/);
});

test('a discount for one piece splits a line of two, and a second piece cannot have it', async () => {
  const desk = shop();
  await desk.draw();
  desk.tap('pos-member', { 'data-id': SAM });
  desk.tap('pos-add', { 'data-id': WEAPON_1, 'data-key': WEAPON_1 + '\tSize 1' });
  desk.tap('pos-add', { 'data-id': WEAPON_1, 'data-key': WEAPON_1 + '\tSize 1' });
  let html = await desk.draw();
  assert.match(words(html), /Dragon combat weapon Size 1 · ×2/);
  desk.tap('pos-dc-open', { 'data-index': '0' });
  html = await desk.draw();
  assert.match(words(html), /Dragon combat weapon · Size 1 × 2 · \$90\.00/);
  desk.tap('pos-dc-rule', { 'data-id': WEAPON.id });
  html = await desk.draw();
  // One free, one at full price, each on its own line.
  assert.equal((html.match(/class="pos-line"/g) || []).length, 2);
  same(desk.calls[0].body.lines.map((line: Row) => [line.refId, line.qty, line.stockLine]), [['sku-5', 1, 0], ['sku-5', 1, 1]]);
  same(desk.calls[0].body.discounts, [{ line: 0, ruleId: WEAPON.id }]);
  assert.match(words(html), /Subtotal \$90\.00 Discounts −\$45\.00 Sales tax \(5\.5%\) \$2\.48 Total \$47\.48/);
  // The other piece cannot have the same free item.
  desk.tap('pos-dc-open', { 'data-index': '1' });
  desk.tap('pos-dc-rule', { 'data-id': WEAPON.id });
  html = await desk.draw();
  assert.match(words(html), /ADP free combat weapon covers 1 item in a sale\. Remove it from the other line\./);
  assert.equal(desk.calls.length, 1);
  desk.tap('pos-dc-close');
  // One more of the same item does not join the free line.
  desk.tap('pos-add', { 'data-id': WEAPON_1, 'data-key': WEAPON_1 + '\tSize 1' });
  html = await desk.draw();
  assert.equal((html.match(/class="pos-line"/g) || []).length, 2);
  assert.match(words(html), /Dragon combat weapon Size 1 · ×2/);
  // Remove discount puts the full price back, and nothing more is asked of the server.
  const asked = desk.calls.length;
  desk.tap('pos-dc-remove', { 'data-index': '0' });
  html = await desk.draw();
  assert.doesNotMatch(html, /sdc-on"/);
  assert.equal(desk.calls.length, asked);
  assert.match(words(html), /Total \$142\.43/);
});

test('a discount that needs a student or a reason says so before anything is sent', async () => {
  const desk = shop();
  await desk.draw();
  desk.tap('pos-guest');
  desk.tap('pos-add', { 'data-id': WEAPON_1, 'data-key': WEAPON_1 + '\tSize 1' });
  desk.tap('pos-add', { 'data-id': CAP });
  desk.tap('pos-dc-open', { 'data-index': '0' });
  let html = await desk.draw();
  // No student yet, so the free weapon cannot be tapped.
  assert.match(html, /data-act="pos-dc-rule" data-id="[^"]*" disabled><strong>ADP free combat weapon<\/strong><span class="meta">Pick the student first\./);
  desk.tap('pos-dc-close');
  desk.tap('pos-dc-open', { 'data-index': '1' });
  html = await desk.draw();
  assert.match(words(html), /Prize Free\. Needs a reason\./);
  assert.match(html, /id="pos-dc-reason"/);
  desk.tap('pos-dc-rule', { 'data-id': PRIZE.id });
  html = await desk.draw();
  assert.match(words(html), /Type a reason of 3 to 200 letters for Prize\./);
  same(desk.calls, []);
  desk.type('pos-dc-reason', '  Won the  board break ');
  desk.tap('pos-dc-rule', { 'data-id': PRIZE.id });
  await desk.draw();
  same(desk.calls[0].body.discounts, [{ line: 1, ruleId: PRIZE.id, reason: 'Won the board break' }]);
});

test('a login on the short list types a discount by hand with a reason, and what was typed is all that is sent', async () => {
  const desk = shop({ mayManual: true });
  await desk.draw();
  desk.tap('pos-add', { 'data-id': CAP });
  desk.tap('pos-dc-open', { 'data-index': '0' });
  let html = await desk.draw();
  assert.match(words(html), /Other discount Percent Dollars Free/);
  for (const quick of ['Damaged item', 'Staff uniform', 'Make it right', 'Prize']) assert.match(html, new RegExp('data-act="pos-dc-quick" data-id="' + quick + '"'));
  desk.tap('pos-dc-kind', { 'data-id': 'percent' });
  desk.type('pos-dc-percent', '150');
  desk.tap('pos-dc-manual');
  assert.match(words(await desk.draw()), /Type a percent from 1 to 99, or choose Free\./);
  desk.type('pos-dc-percent', '25');
  desk.tap('pos-dc-manual');
  assert.match(words(await desk.draw()), /Type a reason of 3 to 200 letters\./);
  same(desk.calls, []);
  desk.tap('pos-dc-quick', { 'data-id': 'Damaged item' });
  // The picked reason says so to a screen reader too.
  html = await desk.draw();
  assert.match(html, /data-act="pos-dc-quick" data-id="Damaged item" aria-pressed="true"/);
  assert.match(html, /data-act="pos-dc-quick" data-id="Prize" aria-pressed="false"/);
  desk.tap('pos-dc-manual');
  html = await desk.draw();
  same(desk.calls[0].body.discounts, [{ line: 0, manual: { kind: 'percent', percent: 25 }, reason: 'Damaged item' }]);
  assert.match(words(html), /Discount −\$2\.50\. Now \$7\.50\./);
  // Dollars go as whole cents, and Free sends no number at all.
  desk.tap('pos-dc-remove', { 'data-index': '0' });
  desk.tap('pos-dc-open', { 'data-index': '0' });
  desk.tap('pos-dc-kind', { 'data-id': 'amount' });
  desk.type('pos-dc-amount', '2.5');
  desk.type('pos-dc-reason', 'Make it right');
  desk.tap('pos-dc-manual');
  await desk.draw();
  same(desk.calls[1].body.discounts, [{ line: 0, manual: { kind: 'amount', amountCents: 250 }, reason: 'Make it right' }]);
  desk.tap('pos-dc-remove', { 'data-index': '0' });
  desk.tap('pos-dc-open', { 'data-index': '0' });
  desk.tap('pos-dc-kind', { 'data-id': 'free' });
  desk.type('pos-dc-reason', 'Prize');
  desk.tap('pos-dc-manual');
  html = await desk.draw();
  same(desk.calls[2].body.discounts, [{ line: 0, manual: { kind: 'free' }, reason: 'Prize' }]);
  assert.match(html, /data-act="pos-checkout">Finish\. Nothing to pay\.<\/button>/);
  // A login that is not on the short list cannot send one, whatever it taps.
  const front = shop();
  await front.draw();
  front.tap('pos-add', { 'data-id': CAP });
  front.tap('pos-dc-open', { 'data-index': '0' });
  front.tap('pos-dc-kind', { 'data-id': 'free' });
  front.type('pos-dc-reason', 'Prize');
  front.tap('pos-dc-manual');
  html = await front.draw();
  assert.doesNotMatch(html, /Other discount|pos-dc-manual|pos-dc-over/);
  assert.match(words(html), /Only a person on the list &quot;Who may give by hand and take back&quot; can do this\. An owner changes that list on Inventory\. Nothing was changed\./);
  same(front.calls, []);
});

test('giving one more after a limit is offered only for a rule whose limit is used up, and only to a login on the short list', async () => {
  const TICK = /id="pos-dc-over"/;
  /** The box is ticked the way the browser tells the page: as a change on that input. */
  const tick = (page: ReturnType<typeof shop>) => page.desk.onInput({ target: { id: 'pos-dc-over', checked: true, value: 'on', getAttribute: () => null } });
  const spent = (memberId: string | null) => (memberId === SAM ? [WEAPON.id] : []);
  // On the list, and no limit is used up: the box is not there. A rule with no limit never shows it.
  const fresh = shop({ mayManual: true });
  await fresh.draw();
  fresh.tap('pos-add', { 'data-id': CAP });
  fresh.tap('pos-dc-open', { 'data-index': '0' });
  let html = await fresh.draw();
  assert.match(words(html), /Team ten 10% off\. Prize Free\. Needs a reason\./);
  assert.match(words(html), /Other discount Percent Dollars Free/);
  assert.doesNotMatch(html, TICK);
  assert.doesNotMatch(html, /The limit is used up/);
  // A tick sent from an old page is not believed either.
  tick(fresh);
  fresh.tap('pos-dc-rule', { 'data-id': TEN.id });
  await fresh.draw();
  same(fresh.calls[0].body.discounts, [{ line: 0, ruleId: TEN.id }]);

  // On the list, and this student already had the weapon: the box is there, under the rules of this item.
  const desk = shop({ mayManual: true, usedUp: spent });
  await desk.draw();
  desk.tap('pos-member', { 'data-id': SAM });
  desk.tap('pos-add', { 'data-id': WEAPON_1, 'data-key': WEAPON_1 + '\tSize 1' });
  desk.tap('pos-add', { 'data-id': CAP });
  await desk.draw();
  desk.tap('pos-dc-open', { 'data-index': '0' });
  html = await desk.draw();
  assert.match(html, /<strong>ADP free combat weapon<\/strong><span class="meta">Free\. Once per student\. The limit is used up\.<\/span><\/button>/);
  assert.match(html, /<label class="sdc-check"><input type="checkbox" id="pos-dc-over"> Give it even when the limit is used up\. This needs a reason\.<\/label>/);
  // Without the tick nothing is sent, and the sheet says what to do.
  desk.tap('pos-dc-rule', { 'data-id': WEAPON.id });
  html = await desk.draw();
  assert.match(words(html), /The limit of ADP free combat weapon is used up\. To give one more, tick the box under the list and type a reason\./);
  same(desk.calls, []);
  tick(desk);
  html = await desk.draw();
  assert.match(html, /id="pos-dc-over" checked>/);
  desk.tap('pos-dc-rule', { 'data-id': WEAPON.id });
  assert.match(words(await desk.draw()), /Type a reason of 3 to 200 letters to give another one\./);
  same(desk.calls, []);
  desk.type('pos-dc-reason', 'Lost the first one');
  desk.tap('pos-dc-rule', { 'data-id': WEAPON.id });
  await desk.draw();
  same(desk.calls[0].body.discounts, [{ line: 0, ruleId: WEAPON.id, overLimit: true, reason: 'Lost the first one' }]);
  // The cap in the same cart has no used-up rule, so its sheet has no such box.
  desk.tap('pos-dc-open', { 'data-index': '1' });
  html = await desk.draw();
  assert.match(words(html), /Team ten 10% off\./);
  assert.doesNotMatch(html, TICK);

  // Not on the list: the used-up rule cannot be tapped, there is no box, and nothing is sent whatever is tapped.
  const front = shop({ usedUp: spent });
  await front.draw();
  front.tap('pos-member', { 'data-id': SAM });
  front.tap('pos-add', { 'data-id': WEAPON_1, 'data-key': WEAPON_1 + '\tSize 1' });
  await front.draw();
  front.tap('pos-dc-open', { 'data-index': '0' });
  html = await front.draw();
  assert.match(html, /data-act="pos-dc-rule" data-id="[^"]+" disabled><strong>ADP free combat weapon<\/strong><span class="meta">Free\. Once per student\. The limit is used up\.<\/span>/);
  assert.doesNotMatch(html, TICK);
  tick(front);
  front.type('pos-dc-reason', 'Lost the first one');
  front.tap('pos-dc-rule', { 'data-id': WEAPON.id });
  html = await front.draw();
  assert.match(words(html), /The limit of ADP free combat weapon is used up\. Only a person on the list &quot;Who may give by hand and take back&quot; can do this\. An owner changes that list on Inventory\. Nothing was changed\./);
  same(front.calls, []);
});

test('the size sheet of the free weapon says which size fits, when the age of the student is known', async () => {
  const hint = async (age: number | null) => {
    const desk = shop({ age });
    await desk.draw();
    desk.tap('pos-member', { 'data-id': SAM });
    await desk.draw();
    desk.tap('pos-dc-owed', { 'data-id': WEAPON.id });
    const html = await desk.draw();
    assert.match(html, /aria-label="Pick the size"/);
    // Staff still choose. Both sizes stay on the sheet whatever the age.
    assert.equal(html.match(/data-act="pos-dc-pick"/g)?.length, 2);
    return (/<p class="sdc-hint" role="note">([^<]*)<\/p>/.exec(html) || [])[1] || '';
  };
  assert.equal(await hint(11), 'Sam is 11. Age 12 or under gets the Youth size.');
  assert.equal(await hint(12), 'Sam is 12. Age 12 or under gets the Youth size.');
  assert.equal(await hint(13), 'Sam is 13. Age 13 and over gets the Adult size.');
  assert.equal(await hint(null), '');
  // The same line is on the Discount sheet of a weapon that is already in the cart, where its rule is picked.
  const cart = shop({ age: 14 });
  await cart.draw();
  cart.tap('pos-member', { 'data-id': SAM });
  cart.tap('pos-add', { 'data-id': WEAPON_1, 'data-key': WEAPON_1 + '\tSize 1' });
  cart.tap('pos-add', { 'data-id': CAP });
  await cart.draw();
  cart.tap('pos-dc-open', { 'data-index': '0' });
  assert.match(await cart.draw(), /aria-label="Discount"[\s\S]*<p class="sdc-hint" role="note">Sam is 14\. Age 13 and over gets the Adult size\.<\/p>/);
  cart.tap('pos-dc-close');
  cart.tap('pos-dc-open', { 'data-index': '1' });
  assert.doesNotMatch(await cart.draw(), /sdc-hint/);
  // The hint is for the weapon only. The free uniform is sized on the uniform form.
  const other = shop({ age: 11, owed: [{ ruleId: PRIZE.id, name: 'Prize', kind: 'comp', words: 'Free.', left: 1, targets: [target(WEAPON_1), target(WEAPON_2)], systemKey: null }] });
  await other.draw();
  other.tap('pos-member', { 'data-id': SAM });
  await other.draw();
  other.tap('pos-dc-owed', { 'data-id': PRIZE.id });
  const html = await other.draw();
  assert.match(html, /aria-label="Pick the size"/);
  assert.doesNotMatch(html, /sdc-hint/);
});

test('with discounts on the cart keeps its totals and the charge button under the part that scrolls', async () => {
  const desk = shop();
  await desk.draw();
  // An empty cart is the plain one.
  assert.doesNotMatch(await desk.draw(), /sdc-fit|sdc-scroll|sdc-foot/);
  desk.tap('pos-add', { 'data-id': CAP });
  desk.tap('pos-add', { 'data-id': WEAPON_1, 'data-key': WEAPON_1 + '\tSize 1' });
  desk.tap('pos-add', { 'data-id': CARD });
  desk.tap('pos-guest');
  desk.tap('pos-pay', { 'data-id': 'cash' });
  desk.tap('pos-dc-open', { 'data-index': '0' });
  desk.tap('pos-dc-rule', { 'data-id': TEN.id });
  const html = await desk.draw();
  const cart = /<div class="card pos-cart sdc-fit" id="pos-cart">([\s\S]*?)<\/div><\/div><div class="pos-bar/.exec(html) || /<div class="card pos-cart sdc-fit" id="pos-cart">([\s\S]*)/.exec(html);
  assert.ok(cart, 'the cart has the class the layout hangs on');
  const scrollAt = cart![1].indexOf('<div class="sdc-scroll" id="pos-cart-scroll">');
  const footAt = cart![1].indexOf('<div class="sdc-foot">');
  assert.ok(scrollAt > 0 && footAt > scrollAt);
  const scroll = cart![1].slice(scrollAt, footAt);
  const foot = cart![1].slice(footAt);
  // Every line, the code box, the ways to pay and the small print scroll.
  assert.equal(scroll.match(/class="pos-line/g)?.length, 3);
  assert.match(scroll, /sdc-on/);
  assert.match(scroll, /id="pos-promo"/);
  assert.match(scroll, /data-act="pos-pay" data-id="cash"/);
  assert.match(scroll, /<p class="meta">A card is charged right away\. Cash and checks are recorded as income\. A free item needs a discount, and it goes on record\.<\/p><\/div>$/);
  assert.doesNotMatch(scroll, /pos-total|data-act="pos-checkout"/);
  // The totals and the one button that charges are in the foot, in this order, and nowhere else.
  assert.doesNotMatch(foot, /class="pos-line|id="pos-promo"|data-act="pos-pay"/);
  const order = ['Subtotal', 'Discounts', 'Sales tax (5.5%)', 'pos-total', 'data-act="pos-checkout"'].map(part => foot.indexOf(part));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(order.every(at => at > 0), JSON.stringify(order));
  assert.equal(html.match(/data-act="pos-checkout"/g)?.length, 1);
  assert.match(words(foot), /Subtotal \$80\.00 Discounts −\$1\.00 Sales tax \(5\.5%\) \$4\.35 Total \$83\.35 Record \$83\.35 cash/);
  // The school in use is said in words over the row of schools, which now stays on one line.
  assert.match(scroll, /<p class="meta">Selling at <strong>Waunakee<\/strong><\/p>/);
  // The style sheet makes the middle scroll and never lets the button float over a line.
  const css = readFileSync(new URL('../ui/shop-discount-cart.css', import.meta.url), 'utf8');
  assert.match(css, /\.pos-side \.pos-cart\.sdc-fit \{ display: flex; flex-direction: column; overflow: hidden; \}/);
  assert.match(css, /\.pos-cart\.sdc-fit > \.sdc-scroll \{[^}]*overflow-y: auto/);
  // Neither box floats over the other. Only the charge button may stay at the bottom of its own foot, for the rare
  // foot that is taller than the cart, and it is the items that give way first.
  assert.doesNotMatch(css, /\.sdc-(foot|scroll) \{[^}]*position:/);
  assert.match(css, /\.pos-cart\.sdc-fit > \.sdc-scroll \{ flex: 0 100000 auto; min-height: 96px;/);
  assert.match(css, /\.pos-cart\.sdc-fit > \.sdc-foot \{ flex: 0 1 auto; min-height: 0;[^}]*overflow-y: auto/);
  assert.match(css, /\.pos-cart \.sdc-foot > \.big\.primary \{ position: sticky; bottom: 0;/);
  // Every rule of the new layout hangs on sdc-fit or its two boxes, so the cart with the switch off cannot change.
  for (const rule of css.split('}').filter(text => /sdc-fit|sdc-scroll|sdc-foot/.test(text))) assert.match(rule.split('{')[0], /\.sdc-(fit|scroll|foot)/, rule);
});

test('a promo code counts once Apply is tapped, the server says what it takes off, and a wrong one is said in its words', async () => {
  const desk = shop({ code: 'SPRING' });
  await desk.draw();
  desk.tap('pos-add', { 'data-id': CAP });
  desk.tap('pos-guest');
  desk.tap('pos-pay', { 'data-id': 'cash' });
  let html = await desk.draw();
  assert.match(html, /<input id="pos-promo"[^>]*><\/label><button type="button" class="big" data-act="pos-dc-code">Apply<\/button>/);
  // Typed and not applied: the sale waits, and nothing is sent.
  desk.type('pos-promo', 'nope1');
  await desk.draw();
  same(desk.calls, []);
  desk.tap('pos-checkout');
  assert.match(words(await desk.draw()), /Tap Apply to use the promo code, or clear the box\. Nothing was charged\./);
  same(desk.calls, []);
  desk.tap('pos-dc-code');
  html = await desk.draw();
  assert.equal(desk.calls[0].body.promoCode, 'NOPE1');
  assert.match(words(html), /That code was not found\. Check the letters and try again\. Nothing was charged\./);
  assert.match(html, /Promo code NOPE1\. <button type="button" class="textbtn" data-act="pos-dc-code-off">Remove code<\/button>/);
  // No total and no way to charge while the code is refused.
  assert.doesNotMatch(html, /data-act="pos-checkout"/);
  assert.match(html, /<button type="button" class="big primary" disabled>Cannot charge yet<\/button>/);
  desk.tap('pos-checkout');
  await desk.draw();
  assert.equal(desk.calls.every(call => call.path === '/v1/pro-shop/discounts/quote'), true);
  desk.type('pos-promo', 'spring');
  desk.tap('pos-dc-code');
  html = await desk.draw();
  assert.match(words(html), /Promo code SPRING is on\./);
  assert.match(words(html), /Team ten −\$1\.00\. Now \$9\.00\./);
  desk.tap('pos-checkout');
  await desk.draw();
  const pay = desk.calls.filter(call => call.path === '/v1/pos/manual-payment')[0];
  assert.equal(pay.body.promoCode, 'SPRING');
  same(pay.body.discounts, []);
  assert.equal(pay.body.expectedTotalCents, 950);
  // A code with a sign in it never leaves the page.
  const odd = shop();
  await odd.draw();
  odd.tap('pos-add', { 'data-id': CAP });
  odd.type('pos-promo', 'TEN%');
  odd.tap('pos-dc-code');
  assert.match(words(await odd.draw()), /A promo code is 3 to 24 letters and numbers\. Nothing was changed\./);
  same(odd.calls, []);
});

test('the server’s no is shown in its own words, and nothing is charged', async () => {
  const used = () => no(409, 'discount_used', 'This student already had the ADP free combat weapon on Jan 5. Nothing was charged.');
  const desk = shop({ quote: used });
  await desk.draw();
  desk.tap('pos-member', { 'data-id': SAM });
  desk.tap('pos-add', { 'data-id': WEAPON_1, 'data-key': WEAPON_1 + '\tSize 1' });
  desk.tap('pos-dc-open', { 'data-index': '0' });
  desk.tap('pos-dc-rule', { 'data-id': WEAPON.id });
  let html = await desk.draw();
  assert.match(words(html), /This student already had the ADP free combat weapon on Jan 5\. Nothing was charged\./);
  assert.doesNotMatch(html, /data-act="pos-checkout"|data-act="pos-dc-again"/);
  // The limit was used up after the list was read, so the list is read once more for this student.
  assert.equal(desk.back.gets.filter(path => path.includes('memberId=' + SAM)).length, 2);
  await desk.draw();
  assert.equal(desk.back.gets.filter(path => path.includes('memberId=' + SAM)).length, 2);
  desk.tap('pos-checkout');
  await desk.draw();
  same(posts(desk.calls), ['/v1/pro-shop/discounts/quote']);
  // Taking the discount off is the way on.
  desk.tap('pos-dc-remove', { 'data-index': '0' });
  html = await desk.draw();
  assert.match(html, /data-act="pos-checkout"/);

  // A price that did not load can be asked for again.
  let down = true;
  const flaky = shop({ quote: () => (down ? { ok: false, status: 0, offline: true, body: {} } : null) });
  await flaky.draw();
  flaky.tap('pos-add', { 'data-id': CAP });
  flaky.tap('pos-dc-open', { 'data-index': '0' });
  flaky.tap('pos-dc-rule', { 'data-id': TEN.id });
  html = await flaky.draw();
  assert.match(words(html), /The price with the discount did not load\. Check the connection\. Nothing was charged\./);
  assert.match(html, /data-act="pos-dc-again">Try again<\/button>/);
  // The discount is fine. The button says what is wrong, and never "fix the discount".
  assert.match(html, /<button type="button" class="big primary" disabled>Price did not load\. Tap Try again\.<\/button>/);
  assert.doesNotMatch(html, /Fix the discount/);
  down = false;
  flaky.tap('pos-dc-again');
  assert.match(words(await flaky.draw()), /Team ten −\$1\.00\. Now \$9\.00\./);

  // The price changed between the quote and the payment: the server says so, and the page asks for the price again.
  let cents = 0;
  const moved = register({ items: ITEMS, files: FILES, answer: (call) => {
    if (call.path === '/v1/pos/manual-payment') return no(409, 'total_changed', 'The total is now $8.44. Nothing was recorded. Refresh the page and try again.');
    if (call.path === '/v1/pro-shop/discounts/quote') {
      cents += 100;
      return ok({ on: true, subtotalCents: 1000, discountCents: 100 + cents, priceCents: 900 - cents, taxRateMilli: 5500, taxCents: 44, totalCents: 944 - cents, promoCode: null,
        lines: [{ line: 0, refId: 'sku-1', description: 'Cap', variant: '', stockLine: 0, qty: 1, unitCents: 1000, listCents: 1000, offCents: 100 + cents, paidCents: 900 - cents, taxCents: 44, discount: { ruleId: TEN.id, name: 'Team ten', code: null, kind: 'percent', offCents: 100 + cents, reason: null } }] });
    }
    return server().answer(call);
  } });
  await moved.draw();
  moved.tap('pos-add', { 'data-id': CAP });
  moved.tap('pos-dc-open', { 'data-index': '0' });
  moved.tap('pos-dc-rule', { 'data-id': TEN.id });
  moved.tap('pos-guest');
  moved.tap('pos-pay', { 'data-id': 'cash' });
  assert.match(words(await moved.draw()), /Record \$8\.44 cash/);
  moved.tap('pos-checkout');
  html = await moved.draw();
  assert.match(words(html), /The total is now \$8\.44\. Nothing was recorded\./);
  same(posts(moved.calls), ['/v1/pro-shop/discounts/quote', '/v1/pro-shop/sales/stock start', '/v1/pos/manual-payment', '/v1/pro-shop/sales/stock drop', '/v1/pro-shop/discounts/quote']);
  assert.match(words(html), /Record \$7\.44 cash/);

  // The free sale route says no: the sale is dropped and its words are shown.
  const refused = shop({ freeSale: () => no(409, 'sale_changed', 'The items in this sale changed. Refresh the page and try again. Nothing was taken off the shelf.') });
  await refused.draw();
  refused.tap('pos-member', { 'data-id': SAM });
  await refused.draw();
  refused.tap('pos-dc-owed', { 'data-id': WEAPON.id });
  refused.tap('pos-dc-pick', { 'data-id': WEAPON.id, 'data-at': '0' });
  await refused.draw();
  refused.tap('pos-checkout');
  html = await refused.draw();
  assert.match(words(html), /The items in this sale changed\. Refresh the page and try again\. Nothing was taken off the shelf\./);
  same(posts(refused.calls).slice(-4), ['/v1/pro-shop/sales/stock start', '/v1/pro-shop/discounts/free-sale', '/v1/pro-shop/sales/stock drop', '/v1/pro-shop/discounts/quote']);
  // The cart is still there for another try.
  assert.match(html, /data-act="pos-checkout">Finish\. Nothing to pay\.<\/button>/);
});

test('a free sale with no answer is locked, sent again as the same sale, and never doubled', async () => {
  let down = true;
  const desk = shop({ freeSale: () => (down ? { ok: false, status: 0, offline: true, body: {} } : null) });
  await desk.draw();
  desk.tap('pos-member', { 'data-id': SAM });
  await desk.draw();
  desk.tap('pos-dc-owed', { 'data-id': WEAPON.id });
  desk.tap('pos-dc-pick', { 'data-id': WEAPON.id, 'data-at': '0' });
  await desk.draw();
  desk.tap('pos-checkout');
  let html = await desk.draw();
  assert.match(words(html), /The connection dropped, so we do not know yet if this free sale was saved\. Tap Finish again\. It will not be saved twice\./);
  // The sale was not dropped, and the cart cannot be changed.
  assert.equal(desk.calls.some(call => call.body.action === 'drop'), false);
  desk.tap('pos-dc-remove', { 'data-index': '0' });
  desk.tap('pos-add', { 'data-id': CAP });
  html = await desk.draw();
  assert.equal((html.match(/class="pos-line"/g) || []).length, 1);
  assert.doesNotMatch(html, /data-act="pos-dc-remove"|data-act="pos-dc-open"/);
  // A free sale has no payment, and the note says so.
  assert.match(words(html), /The free sale has no answer yet, so nothing can be added or changed\. Tap Finish again, or start a new sale\./);
  assert.doesNotMatch(words(html), /The last payment has no answer yet/);
  const first = desk.calls.filter(call => call.path === '/v1/pro-shop/discounts/free-sale')[0];
  down = false;
  desk.tap('pos-checkout');
  html = await desk.draw();
  const tries = desk.calls.filter(call => call.path === '/v1/pro-shop/discounts/free-sale');
  assert.equal(tries.length, 2);
  same(tries[1].body, first.body);
  assert.match(words(html), /Done\. Nothing to pay\. The free sale is on record\./);
});

test('leaving a free sale with no answer first looks it up, and one that was never saved is taken off the list', async () => {
  const seen: string[] = [];
  const back = server({ freeSale: () => ({ ok: false, status: 0, offline: true, body: {} }) });
  const desk = register({ items: ITEMS, files: FILES, answer: (call) => {
    if (call.path.startsWith('/v1/pro-shop/discounts/sales/')) { seen.push(call.path); return no(404, 'not_found', 'That sale was not found.'); }
    return back.answer(call);
  } });
  await desk.draw();
  desk.tap('pos-add', { 'data-id': STICKER });
  let html = await desk.draw();
  // Only a sticker that costs nothing: still a free sale on record, with no discount on it.
  assert.match(html, /data-act="pos-checkout">Finish\. Nothing to pay\.<\/button>/);
  desk.tap('pos-checkout');
  html = await desk.draw();
  const start = desk.calls.filter(call => call.body.action === 'start')[0];
  assert.equal(start.body.free, true);
  same(desk.calls.filter(call => call.path === '/v1/pro-shop/discounts/free-sale')[0].body, {
    saleKey: start.body.saleKey, locationId: 'waunakee', lines: [{ refId: 'sku-2', description: 'Sticker', qty: 1, variant: '', stockLine: 0 }], discounts: [],
  });
  assert.match(html, /data-act="pos-new-sale"[^>]*>Start a new sale<\/button>/);
  desk.tap('pos-new-sale');
  html = await desk.draw();
  same(seen, ['/v1/pro-shop/discounts/sales/' + start.body.saleKey]);
  assert.match(words(html), /The first free sale was not saved\. This is a new one\./);
  same(desk.calls[desk.calls.length - 1].body, { action: 'drop', saleKey: start.body.saleKey });
  assert.equal(desk.calls.some(call => call.path === '/v1/pos/charge'), false);
});

/* ---- the Sales tab: a free sale, the discounts of a paid sale, and Take back ---- */

const KEY = 'pos-11111111-2222-4333-8444-555555555555';
const REF = uid(700);
const listRow = (over: Row = {}): Row => ({
  id: REF, paymentRef: REF, source: 'crm', soldOn: '2027-01-05', locationId: 'waunakee', buyerName: 'Sam Sample', itemName: 'Cap', qty: 1, amountCents: 900, taxCents: 50,
  totalCents: 950, method: 'cash', methodLabel: 'Cash', last4: null, status: 'paid', soldBy: 'Dee Desk', refundedCents: 0, waitingCents: 0, ...over,
});
const use = (over: Row = {}): Row => ({
  id: uid(601), stockLine: 0, ruleId: WEAPON.id, ruleName: 'ADP free combat weapon', kind: 'comp', itemName: 'Dragon combat weapon', variant: 'Size 1', qty: 1, listCents: 4500, offCents: 4500, paidCents: 0,
  reason: null, overLimit: false, actorEmail: 'desk@example.test', status: 'applied', voidBy: null, voidAt: null, voidReason: null, orderKey: 'sale:' + KEY + ':0', orderLineId: null, orderStatus: null, ...over,
});
const record = (over: Row = {}, uses: Row[] = [use()], mayTakeBack = true): Row => ({
  on: true, mayTakeBack,
  sale: { saleKey: KEY, locationId: 'waunakee', memberId: SAM, studentName: 'Sam Sample', buyerName: 'Sam Sample', source: 'desk', listCents: 4500, offCents: 4500, paidCents: 0, taxCents: 0, totalCents: 0,
    status: 'done', actorEmail: 'desk@example.test', emailStatus: 'sent', createdAt: '2027-01-05T21:05:00Z', settledAt: '2027-01-05T21:05:00Z', ...over },
  uses,
});

/** The Sales tab of the real Pro Shop page, with a stand-in server for the list and the discount record. */
function salesTab(over: { rows?: Row[]; record?: () => Row; sale?: Row; answer?: (call: Call) => unknown } = {}) {
  const gets: string[] = [];
  const desk = register({ items: ITEMS, files: ['shop-groups.js', 'sales-desk.js', 'shop-discount-cart.js', 'pos-desk.js'], answer: (call) => {
    if (!call.body) gets.push(call.path);
    const said = over.answer?.(call);
    if (said) return said;
    if (call.path.startsWith('/v1/pro-shop/discounts?')) return ok({ on: true, locationId: 'waunakee', role: 'owner', mayManage: true, mayManual: true, freeEmailOn: true, rules: RULES });
    if (call.path === '/v1/pro-shop/desk') return ok({ lines: [], more: false });
    if (call.path === '/v1/pro-shop/sales/unfinished') return ok({ sales: [] });
    if (call.path.startsWith('/v1/pro-shop/sales/till')) return ok({ day: '2027-01-05', types: [] });
    if (call.path.startsWith('/v1/pro-shop/sales?')) return ok({ total: (over.rows || []).length, totalCents: null, openReturns: [], sales: over.rows || [] });
    if (call.path === '/v1/pro-shop/discounts/sales/' + KEY) return over.record ? ok(over.record()) : no(404, 'not_found', 'That sale was not found.');
    if (call.path === '/v1/pro-shop/sales/' + REF && over.sale) return ok({ sale: over.sale });
    return null;
  } });
  desk.context.URLSearchParams = URLSearchParams;
  desk.tap('pos-tab', { 'data-tab': 'sales' });
  return { ...desk, gets };
}
const FREE_ROW = listRow({
  id: 'free:' + KEY, paymentRef: null, itemName: 'Dragon combat weapon · Size 1', amountCents: 0, taxCents: 0, totalCents: 0, method: 'free', methodLabel: 'No charge',
  discount: { saleKey: KEY, retailCents: 4500, discountCents: 4500, discountNames: ['ADP free combat weapon'], discountReasons: ['Won the board break'], takenBack: false },
});

test('a free sale in the Sales list opens its record, and a login on the short list takes it back with the shelf tick', async () => {
  let taken = false;
  const page = salesTab({
    rows: [FREE_ROW, listRow({ id: 'free:pos-old', paymentRef: null, itemName: 'Cap', amountCents: 0, taxCents: 0, totalCents: 0, method: 'free', methodLabel: 'No charge', discountNote: 'No charge. No reason on file.' }), listRow()],
    record: () => record({}, [use(taken ? { status: 'void', voidReason: 'Wrong size' } : {})]),
    answer: (call) => (call.path.endsWith('/void') ? (taken = true, ok({ on: true, voided: 1, already: false, lines: [], message: 'Taken back. 1 went back on the shelf count.' })) : null),
  });
  let html = await page.draw();
  assert.match(words(html), /ADP free combat weapon −\$45\.00\. Retail \$45\.00\. Reason: Won the board break\./);
  assert.match(words(html), /No charge\. No reason on file\./);
  // The free sale with a record can be opened. The old one with no record has nothing to open. A paid one opens as before.
  assert.equal((html.match(/data-act="pos-sales-free"/g) || []).length, 1);
  assert.match(html, new RegExp('data-act="pos-sales-free" data-key="' + KEY + '">Open sale</button>'));
  assert.equal((html.match(/data-act="pos-sales-open"/g) || []).length, 1);

  page.tap('pos-sales-free', { 'data-key': KEY });
  html = await page.draw();
  assert.equal(page.gets.filter(path => path === '/v1/pro-shop/discounts/sales/' + KEY).length, 1);
  assert.match(words(html), /Back to sales Free sale Sam Sample · Waunakee/);
  assert.match(words(html), /Dragon combat weapon · Size 1 ADP free combat weapon −\$45\.00\. Now \$0\.00\. \$45\.00 Retail \$45\.00 Discounts −\$45\.00 Total \$0\.00 The family was emailed about it\./);
  assert.match(html, /data-act="pos-sales-free-take">Take back<\/button>/);
  assert.match(html, /data-act="pos-sales-free-mail">Email the family again<\/button>/);

  page.tap('pos-sales-free-take');
  html = await page.draw();
  // The shelf tick is off until staff say the item is back.
  assert.match(html, /<input type="checkbox" id="pos-free-stock"> Put it back on the shelf/);
  page.tap('pos-sales-free-send');
  assert.match(words(await page.draw()), /Type a reason of 3 to 200 letters\./);
  assert.equal(page.calls.length, 0);
  page.fields['pos-free-reason'] = { value: ' Wrong  size ' };
  page.fields['pos-free-stock'] = { checked: true };
  page.tap('pos-sales-free-send');
  html = await page.draw();
  same(page.calls, [{ path: '/v1/pro-shop/discounts/sales/' + KEY + '/void', body: { reason: 'Wrong size', restock: true, stockLines: [0] } }]);
  // What happened is the server's sentence, and the record is read again.
  assert.match(words(html), /Taken back\. 1 went back on the shelf count\./);
  assert.match(words(html), /Taken back\. Wrong size\./);
  assert.doesNotMatch(html, /pos-sales-free-take|pos-sales-free-send/);
  assert.equal(page.gets.filter(path => path === '/v1/pro-shop/discounts/sales/' + KEY).length, 2);
  // Back at the list, the list is asked for again.
  const lists = page.gets.filter(path => path.startsWith('/v1/pro-shop/sales?')).length;
  page.tap('pos-sales-free-back');
  html = await page.draw();
  assert.match(html, /aria-label="Sales"/);
  assert.equal(page.gets.filter(path => path.startsWith('/v1/pro-shop/sales?')).length, lists + 1);
});

test('a take back with no answer can be sent again, and a login that is not on the short list only reads', async () => {
  let down = true;
  const page = salesTab({
    rows: [FREE_ROW], record: () => record({}, [use(), use({ id: uid(602), stockLine: 1, ruleName: 'Prize', itemName: 'Cap', variant: '', listCents: 1000, offCents: 1000 })]),
    answer: (call) => (call.path.endsWith('/void') ? (down ? { ok: false, status: 0, offline: true, body: {} } : ok({ on: true, voided: 1, already: false, lines: [], message: 'Taken back. The shelf count was not changed.' })) : null),
  });
  await page.draw();
  page.tap('pos-sales-free', { 'data-key': KEY });
  await page.draw();
  page.tap('pos-sales-free-take');
  let html = await page.draw();
  // Two free items: staff tick which ones.
  assert.match(html, /id="pos-free-line-0" checked> Dragon combat weapon · Size 1/);
  assert.match(html, /id="pos-free-line-1" checked> Cap/);
  page.fields['pos-free-line-0'] = { checked: false };
  page.fields['pos-free-line-1'] = { checked: true };
  page.fields['pos-free-reason'] = { value: 'Given by mistake' };
  page.tap('pos-sales-free-send');
  html = await page.draw();
  assert.match(words(html), /The connection dropped, so this may or may not be taken back\. Tap the button again\. It will not happen twice\./);
  down = false;
  page.tap('pos-sales-free-send');
  html = await page.draw();
  same(page.calls.map(call => call.body), [{ reason: 'Given by mistake', restock: false, stockLines: [1] }, { reason: 'Given by mistake', restock: false, stockLines: [1] }]);
  assert.match(words(html), /Taken back\. The shelf count was not changed\./);

  const front = salesTab({
    rows: [FREE_ROW], record: () => record({}, [use()], false),
    answer: (call) => (call.path.endsWith('/email') ? ok({ on: true, email: 'sent', message: 'The email was sent.' }) : null),
  });
  await front.draw();
  front.tap('pos-sales-free', { 'data-key': KEY });
  html = await front.draw();
  assert.doesNotMatch(html, /pos-sales-free-take/);
  assert.match(words(html), /Only a person on the list "Who may give by hand and take back" can take this back\. An owner changes that list on Inventory\./);
  front.tap('pos-sales-free-take');
  front.tap('pos-sales-free-send');
  assert.doesNotMatch(await front.draw(), /aria-label="Take back"/);
  assert.equal(front.calls.length, 0);
  // Sending the email again says what the server said.
  front.tap('pos-sales-free-mail');
  html = await front.draw();
  assert.equal(front.calls.length, 1);
  assert.equal(front.calls[0].path, '/v1/pro-shop/discounts/sales/' + KEY + '/email');
  assert.match(String(front.calls[0].body.sendKey), /^[A-Za-z0-9_-]{4,40}$/);
  assert.match(words(html), /The email was sent\./);
});

test('a login taken off the short list while the page is open is told why, and the page stops offering what it may not do', async () => {
  // At the register. The server refuses the price of a cart with a discount by hand.
  const HAND = 'Only a person on the list "Who may give by hand and take back" can do this. An owner changes that list on Inventory. Nothing was charged.';
  const over: Row = { mayManual: true, quote: () => (over.mayManual ? null : no(403, 'forbidden', HAND)) };
  const desk = shop(over);
  await desk.draw();
  desk.tap('pos-add', { 'data-id': CAP });
  desk.tap('pos-dc-open', { 'data-index': '0' });
  assert.match(words(await desk.draw()), /Other discount Percent Dollars Free/);
  assert.equal(desk.back.gets.length, 1);
  // An owner takes this login off the list now.
  over.mayManual = false;
  desk.tap('pos-dc-kind', { 'data-id': 'free' });
  desk.type('pos-dc-reason', 'Damaged item');
  desk.tap('pos-dc-manual');
  let html = await desk.draw();
  assert.match(words(html), /Only a person on the list &quot;Who may give by hand and take back&quot; can do this\. An owner changes that list on Inventory\. Nothing was charged\./);
  assert.doesNotMatch(html, /data-act="pos-checkout"/);
  // The list is read once more, so the sheet offers only what the server will take.
  assert.equal(desk.back.gets.length, 2);
  desk.tap('pos-dc-remove', { 'data-index': '0' });
  desk.tap('pos-dc-open', { 'data-index': '0' });
  html = await desk.draw();
  assert.doesNotMatch(html, /Other discount|pos-dc-manual|pos-dc-over/);
  assert.match(html, /data-act="pos-checkout"/);
  assert.equal(desk.back.gets.length, 2);

  // On the Sales tab. Take back is refused, the words are shown, and the record is read again so the button goes.
  let listed = true;
  const page = salesTab({
    rows: [FREE_ROW], record: () => record({}, [use()], listed),
    answer: (call) => {
      if (!call.path.endsWith('/void')) return null;
      listed = false;
      return no(403, 'forbidden', 'Only a person on the list "Who may give by hand and take back" can do this. An owner changes that list on Inventory. Nothing was changed.');
    },
  });
  await page.draw();
  page.tap('pos-sales-free', { 'data-key': KEY });
  await page.draw();
  page.tap('pos-sales-free-take');
  await page.draw();
  page.fields['pos-free-reason'] = { value: 'Given by mistake' };
  page.tap('pos-sales-free-send');
  html = await page.draw();
  assert.match(words(html), /Only a person on the list &quot;Who may give by hand and take back&quot; can do this\. An owner changes that list on Inventory\. Nothing was changed\./);
  assert.doesNotMatch(html, /pos-sales-free-take|pos-sales-free-send/);
  assert.match(words(html), /Only a person on the list "Who may give by hand and take back" can take this back\. An owner changes that list on Inventory\./);
  assert.equal(page.gets.filter(path => path === '/v1/pro-shop/discounts/sales/' + KEY).length, 2);
});

test('a paid sale shows what came off each line, and opens the same record', async () => {
  const sale = {
    paymentRef: REF, soldOn: '2027-01-05', soldAt: '2027-01-05T21:05:00Z', locationId: 'waunakee', buyerName: 'Sam Sample', memberId: SAM, method: 'cash', methodLabel: 'Cash', last4: null,
    receiptNumber: 'ABCD1234', soldBy: 'Dee Desk', note: '', taxCents: 50, feeCents: 0, totalCents: 950, leftCents: 950, waitingCents: 0,
    lines: [{ lineNo: 1, description: 'Cap', qty: 1, amountCents: 900, totalCents: 950, refundedQty: 0, wasCents: 1000, discountCents: 100, discountName: 'Team ten' }],
    discounts: [{ stockLine: 0, itemName: 'Cap', variant: '', qty: 1, listCents: 1000, offCents: 100, paidCents: 900, free: false, ruleName: 'Team ten', reason: null, status: 'applied', voidReason: null }],
    held: [{ id: '1', lineNo: 1, itemId: CAP, name: 'Cap', variant: '', qty: 1, priceCents: 900, owed: 0 }], returns: [], saleKey: KEY, stockWaiting: false, canRefund: true, refundNote: '', canEmail: false,
  };
  const page = salesTab({
    rows: [listRow({ discount: { saleKey: KEY, retailCents: 1000, discountCents: 100, discountNames: ['Team ten'], discountReasons: [], takenBack: false } })], sale,
    record: () => record({ listCents: 1000, offCents: 100, paidCents: 900, taxCents: 50, totalCents: 950, emailStatus: null }, [use({ ruleId: TEN.id, ruleName: 'Team ten', kind: 'percent', itemName: 'Cap', variant: '', listCents: 1000, offCents: 100, paidCents: 900 })]),
  });
  let html = await page.draw();
  assert.match(words(html), /Team ten −\$1\.00\. /);
  // A paid sale opens as before, by its payment.
  assert.doesNotMatch(html, /data-act="pos-sales-free"/);
  page.tap('pos-sales-open', { 'data-ref': REF });
  html = await page.draw();
  assert.match(words(html), /Cap \$9\.00 Team ten −\$1\.00\. Was \$10\.00\./);
  assert.match(html, new RegExp('data-act="pos-sales-free" data-key="' + KEY + '" data-ref="' + REF + '">Discounts on this sale</button>'));
  page.tap('pos-sales-free', { 'data-key': KEY, 'data-ref': REF });
  html = await page.draw();
  assert.match(words(html), /Back to the sale Discounts on this sale Sam Sample · Waunakee/);
  assert.match(words(html), /Retail \$10\.00 Discounts −\$1\.00 Sales tax \$0\.50 Total \$9\.50/);
  // Not a free sale, so there is no email about it to send again.
  assert.doesNotMatch(html, /pos-sales-free-mail/);
  page.tap('pos-sales-free-take');
  assert.match(words(await page.draw()), /On an item that was paid for, this only takes the discount off the record\. No money moves\. To return the item, use Refund\./);
  page.tap('pos-sales-free-cancel');
  page.tap('pos-sales-free-back');
  assert.match(await page.draw(), /aria-label="Sale"/);
});

test('the discount cards get the schools of this login, a way to a sale, and word of every discount used', async () => {
  const told: string[] = [];
  let lent: Row = {};
  const page = salesTab({ rows: [FREE_ROW], record: () => record(), answer: server({ mayManual: true }).answer });
  page.context.CrmShopDiscountAdmin = {
    card: (ctx: Row) => { lent = ctx; return '<p id="pos-da-card">Discounts and free items</p>'; }, report: () => '<p id="pos-da-report">Report</p>',
    handle: (act: string) => { told.push(act); return true; }, onInput: (target: Row) => { told.push('typed ' + target.id); return false; },
    changed: () => { told.push('changed'); }, reset: () => { told.push('reset'); },
  };
  assert.match(await page.draw(), /<p id="pos-da-report">Report<\/p><section class="pos-sales"/);
  page.tap('pos-tab', { 'data-tab': 'inventory' });
  assert.match(await page.draw(), /<p id="pos-da-card">/);
  same(lent.schools(), ['waunakee', 'eastmad', 'verona']);
  page.tap('pos-da-new');
  page.type('pos-da-name', 'Spring');
  same(told, ['pos-da-new', 'typed pos-da-name']);
  // "Open the sale record" from the report.
  lent.openDiscountSale(KEY);
  const opened = await page.draw();
  assert.match(words(opened), /Back to sales Free sale Sam Sample · Waunakee/);
  // The record is the page while it is open. The report card is not drawn above it, so it is on the screen.
  assert.doesNotMatch(opened, /pos-da-report/);
  assert.match(opened, /<section class="pos-sales" aria-label="Discount record">/);
  // A sale with a discount tells the cards, so the report and what a student is owed are read again.
  page.tap('pos-sales-free-back');
  page.tap('pos-tab', { 'data-tab': 'register' });
  await page.draw();
  page.tap('pos-add', { 'data-id': CAP });
  page.tap('pos-dc-open', { 'data-index': '0' });
  page.tap('pos-dc-kind', { 'data-id': 'free' });
  page.type('pos-dc-reason', 'Prize');
  page.tap('pos-dc-manual');
  await page.draw();
  page.tap('pos-checkout');
  await page.draw();
  same(told.slice(2), ['changed']);
  page.desk.reset();
  same(told.slice(3), ['reset']);
});

test('on Orders a free ADP weapon that has not come in cannot be marked picked up, and the ADP list has its place', async () => {
  const line = (n: number, over: Row = {}): Row => ({
    id: uid(n), locationId: 'waunakee', buyerName: 'Sam Sample', itemId: WEAPON_1, itemName: 'Dragon combat weapon', variant: 'Size 1', qty: 1, kind: 'special', status: 'needs_ordering',
    note: '', soldOn: '2027-01-05', statusAt: '2027-01-05T12:00:00Z', actor: 'Dee Desk', fromSale: false, ...over,
  });
  const seen: string[] = [];
  const page = salesTab({ answer: call => (call.path === '/v1/pro-shop/desk' ? ok({ lines: [line(51, { freeAdp: true }), line(52, { freeAdp: true, status: 'received' }), line(53)], more: false }) : null) });
  page.tap('pos-tab', { 'data-tab': 'fulfillment' });
  let html = await page.draw();
  const steps = (id: string) => [...(html.split('data-act="pos-desk-one" data-id="' + id + '"')[1] || '').split('</select>')[0].matchAll(/value="([a-z_]+)"/g)].map(match => match[1]);
  // Not ready for pickup either: the line holds no piece until it is received.
  same(steps(uid(51)), ['needs_ordering', 'ordered', 'received', 'canceled']);
  // Once it is received it can be handed over, and any other line is as before.
  same(steps(uid(52)), ['needs_ordering', 'ordered', 'received', 'ready_for_pickup', 'picked_up', 'canceled']);
  same(steps(uid(53)), ['needs_ordering', 'ordered', 'received', 'ready_for_pickup', 'picked_up', 'canceled']);
  assert.doesNotMatch(html, /pos-adp-/);
  // The list of the ADP piece, when its file is there.
  page.context.CrmAdpOrders = { card: () => '<p id="pos-adp-card">ADP</p>', handle: (act: string) => { seen.push(act); return true; }, onInput: (target: Row) => { seen.push('typed ' + target.id); return false; } };
  html = await page.draw();
  assert.match(html, /<p id="pos-adp-card">ADP<\/p>/);
  page.tap('pos-adp-open');
  page.type('pos-adp-note', 'x');
  same(seen, ['pos-adp-open', 'typed pos-adp-note']);
});

test('the sheet stays where it was scrolled, keeps the cursor, closes on Escape, and keeps Tab inside', async () => {
  const desk = shop({ mayManual: true });
  const doc = desk.context.document;
  const keys: Array<(event: Row) => void> = [];
  doc.addEventListener = (type: string, fn: (event: Row) => void) => { if (type === 'keydown') keys.push(fn); };
  const press = (key: string, more: Row = {}) => { const event = { key, prevented: false, preventDefault() { this.prevented = true; }, ...more }; for (const fn of keys) fn(event); return event; };
  const seen: string[] = [];
  const el = (name: string, attrs: Row = {}): Row => ({
    name, id: attrs.id || '', disabled: false, getAttribute: (key: string) => attrs[key] ?? null,
    focus() { seen.push('cursor ' + name); doc.activeElement = this; }, scrollIntoView() { seen.push('shown ' + name); }, click() { seen.push('click ' + name); },
  });
  /** A stand-in for the sheet as the browser holds it after one drawing of the page. */
  const drawn = (parts: Row[]) => {
    const panel: Row = el('panel', { tabindex: '-1' });
    panel.scrollTop = 0;
    panel.contains = (node: Row) => node === panel || parts.includes(node);
    panel.querySelectorAll = (selector: string) => (selector === '[data-act]' ? parts.filter(part => part.getAttribute('data-act')) : parts.filter(part => part.name !== 'note'));
    panel.querySelector = (selector: string) => parts.find(part => (selector === '[role="alert"]' ? part.name === 'note'
      : selector === '#pos-dc-percent, #pos-dc-amount' ? part.id === 'pos-dc-percent' || part.id === 'pos-dc-amount'
        : selector.startsWith('[data-act="') ? part.getAttribute('data-act') === selector.slice(11, -2) : false)) || null;
    return panel;
  };
  const lineButton = el('line button');
  const apply = el('apply', { 'data-act': 'pos-dc-code' });
  let onPage: Row | null = null;
  doc.querySelector = (selector: string) => (selector === '.sdc-panel' ? onPage : selector.startsWith('[data-act="pos-dc-open"][data-index="0"]') ? lineButton : selector === '[data-act="pos-dc-code"]' ? apply : null);
  /** One tap as the browser sees it: the page is drawn again, and the new sheet is there when the page's own follow-up runs. */
  const redraw = async (next: Row | null) => { desk.desk.page(desk.ctx); onPage = next; doc.activeElement = null; for (let i = 0; i < 5; i += 1) await Promise.resolve(); };

  await desk.draw();
  desk.tap('pos-add', { 'data-id': CAP });
  await desk.draw();
  // Nothing listens for keys until the server said discounts are on. Then one listener, once.
  assert.equal(keys.length, 1);

  // Open: the cursor goes into the sheet, at its top.
  const close = el('close', { 'data-act': 'pos-dc-close' });
  const percent = el('percent chip', { 'data-act': 'pos-dc-kind', 'data-id': 'percent' });
  const first = drawn([close, percent]);
  desk.tap('pos-dc-open', { 'data-index': '0' });
  await redraw(first);
  same(seen.splice(0), ['cursor panel']);

  // Percent, tapped far down the sheet: the sheet stays there, and the new box and its button come into view.
  first.scrollTop = 212;
  doc.activeElement = percent;
  const box = el('percent box', { id: 'pos-dc-percent' });
  const use = el('use', { 'data-act': 'pos-dc-manual' });
  const second = drawn([close, el('percent chip', { 'data-act': 'pos-dc-kind', 'data-id': 'percent' }), box, use]);
  desk.tap('pos-dc-kind', { 'data-id': 'percent' });
  await redraw(second);
  assert.equal(second.scrollTop, 212);
  same(seen.splice(0), ['shown use', 'cursor percent box']);

  // A quick reason: the sheet stays where it is and the cursor stays on the chip that was tapped.
  const chip = el('quick chip', { 'data-act': 'pos-dc-quick', 'data-id': 'Prize' });
  second.scrollTop = 150;
  second.contains = (node: Row) => node === chip;
  doc.activeElement = chip;
  const again = el('quick chip again', { 'data-act': 'pos-dc-quick', 'data-id': 'Prize' });
  const third = drawn([close, again, box, use]);
  desk.tap('pos-dc-quick', { 'data-id': 'Prize' });
  await redraw(third);
  assert.equal(third.scrollTop, 150);
  same(seen.splice(0), ['cursor quick chip again']);

  // A refusal is brought into view.
  const note = el('note');
  const fourth = drawn([close, note, box, use]);
  third.scrollTop = 300;
  desk.tap('pos-dc-manual');
  await redraw(fourth);
  assert.match(words(desk.desk.page(desk.ctx)), /Type a percent from 1 to 99, or choose Free\./);
  assert.ok(seen.includes('shown note'), seen.join(', '));
  seen.splice(0);

  // Tab stays inside the sheet, both ways.
  doc.activeElement = use;
  assert.equal(press('Tab').prevented, true);
  same(seen.splice(0), ['cursor close']);
  doc.activeElement = close;
  assert.equal(press('Tab', { shiftKey: true }).prevented, true);
  same(seen.splice(0), ['cursor use']);
  doc.activeElement = box;
  assert.equal(press('Tab').prevented, false);
  // From the page behind, Tab comes back in.
  doc.activeElement = lineButton;
  assert.equal(press('Tab').prevented, true);
  same(seen.splice(0), ['cursor close']);

  // Escape is the Close button.
  assert.equal(press('Escape').prevented, true);
  same(seen.splice(0), ['click close']);
  // Closed: the cursor goes back to the line the sheet came from.
  desk.tap('pos-dc-close');
  await redraw(null);
  same(seen.splice(0), ['cursor line button']);
  // With no sheet open, Escape and Tab are left alone.
  assert.equal(press('Escape').prevented, false);
  assert.equal(press('Tab').prevented, false);

  // Enter in the promo code box is Apply.
  assert.equal(press('Enter', { target: { id: 'pos-promo' } }).prevented, true);
  same(seen.splice(0), ['click apply']);
  assert.equal(press('Enter', { target: { id: 'pos-q' } }).prevented, false);

  // The page is drawn again, for the server's price or after a tap, while the cursor is on a cart button. It stays there.
  doc.activeElement = el('take off', { 'data-act': 'pos-dc-remove', 'data-index': '0' });
  desk.desk.page(desk.ctx);
  doc.activeElement = null;
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  same(seen.splice(0), ['cursor line button']);
  doc.activeElement = apply;
  desk.desk.page(desk.ctx);
  doc.activeElement = null;
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  same(seen.splice(0), ['cursor apply']);
  // A box to type in is left alone, so the keyboard of an iPad does not come up by itself.
  doc.activeElement = el('code box', { id: 'pos-promo' });
  desk.desk.page(desk.ctx);
  doc.activeElement = null;
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  same(seen.splice(0), []);
  // The person moved the cursor before the page was done: it is left where they put it.
  const search = el('search box', { id: 'pos-q' });
  doc.activeElement = apply;
  desk.desk.page(desk.ctx);
  doc.activeElement = search;
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  same(seen.splice(0), []);
});

test('with the switch off nothing listens for keys', async () => {
  const desk = shop({ on: false });
  const keys: unknown[] = [];
  const before = desk.context.document.addEventListener;
  desk.context.document.addEventListener = (type: string, fn: unknown) => { if (type === 'keydown') keys.push(fn); else before(type, fn); };
  await desk.draw();
  desk.tap('pos-add', { 'data-id': CAP });
  await desk.draw();
  same(keys, []);
});

test('the words staff read are plain, and every button is the page’s own', () => {
  const source = readFileSync(new URL('../ui/shop-discount-cart.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\b(confirm|alert|prompt)\s*\(/);
  assert.doesNotMatch(source, /PROMO_CODES_ENABLED/);
  // Sentences staff read: no dash as punctuation and no semicolon inside them.
  const said = [...source.matchAll(/'([A-Z][^'\n]{12,})'/g)].map(match => match[1]).filter(text => /[a-z] [a-z]/.test(text));
  assert.ok(said.length > 20);
  for (const text of said) assert.doesNotMatch(text, /[—–;]| - /, text);
  for (const act of source.matchAll(/data-act="([^"]+)"/g)) assert.match(act[1], /^pos-dc-/, act[1]);
  const css = readFileSync(new URL('../ui/shop-discount-cart.css', import.meta.url), 'utf8');
  assert.match(css, /\.sdc-panel \{[^}]*background: #fff/);
  // Both files are on the staff page, before the register script.
  const page = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const order = ['shop-discount-admin.js', 'shop-discount-cart.js', 'pos-desk.js'].map(file => page.indexOf('./ui/' + file + '?v='));
  assert.ok(order[0] > 0 && order[0] < order[1] && order[1] < order[2]);
  assert.match(page, /href="\.\/ui\/shop-discount-cart\.css\?v=/);
  assert.match(page, /href="\.\/ui\/shop-discount-admin\.css\?v=/);
});
