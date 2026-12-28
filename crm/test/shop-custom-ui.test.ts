/** Custom uniforms and belts on the register, and the pages with the switch off. Invented people. Nothing is charged. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { SAM, register } from './pos-register-harness.ts';

const MADE = {
  id: '00000000-0000-4000-8000-000000000777', name: 'Custom belt', variant: 'Size 4, gold thread', priceCents: 5000,
  details: [{ label: 'Belt', value: 'Custom belt', cents: 5000 }, { label: 'Motto', value: 'Never <b>give up' }],
};
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

/** The form itself draws on a real page. Here it only remembers what the register gave it. */
async function start(list: unknown, school?: () => string) {
  const desk = register({ school, answer: call => (call.path === '/v1/pro-shop/custom' ? { ok: true, status: 200, body: list } : null) });
  const forms: Record<string, any> = {};
  desk.context.CrmShopCustom = {
    isOpen: (name: string) => !!forms[name], drop: (name: string) => { delete forms[name]; }, open: (name: string, ctx: any) => { forms[name] = ctx; }, prices: (name: string, ctx: any) => { forms[name] = ctx; },
  };
  desk.desk.openTab('register');
  await desk.draw();
  return { ...desk, forms };
}
const ON = { on: true, mayPrice: false, parts: [], wait: {}, noReturns: '' };

test('while the switch is off the register is drawn exactly as it was', async () => {
  const plain = register();
  plain.desk.openTab('register');
  await plain.draw();
  const off = await start({ on: false });
  assert.equal(await off.draw(), await plain.draw());
  assert.doesNotMatch(await off.draw(), /custom/i);
});

test('a custom belt goes in the cart with its choices, is charged by its own number, and needs no stock', async () => {
  const desk = await start(ON);
  desk.tap('pos-custom');
  assert.match(await desk.draw(), /data-shop-custom="desk"/);
  assert.equal(desk.forms.desk.locationId, 'waunakee');
  desk.forms.desk.add(MADE);
  const html = await desk.draw();
  assert.match(html, /Custom belt<\/strong>/);
  assert.match(html, /cannot be returned/);
  assert.match(html, /Motto: <b>Never &lt;b>give up/);
  assert.match(html, /\$52\.75/);
  assert.doesNotMatch(html, /data-shop-custom="desk"/);
  desk.tap('pos-member', { 'data-id': SAM });
  await desk.draw();
  desk.tap('pos-checkout');
  await desk.draw();
  const charge = desk.calls.find(call => call.path === '/v1/pos/charge')!;
  assert.deepEqual([charge.body.expectedTotalCents, charge.body.lineItems[0].refId, charge.body.lineItems[0].qty], [5275, MADE.id, 1]);
  const sale = desk.calls.find(call => call.path === '/v1/pro-shop/sales/stock')!;
  assert.deepEqual(JSON.parse(JSON.stringify(sale.body.lines)), [{ itemId: MADE.id, name: 'Custom belt', variant: 'Size 4, gold thread', qty: 1 }]);
});

test('Orders says what was given back, keeps the choices after a new status, and does not ask to refund twice', async () => {
  const line = (id: string, over: object) => ({ id, locationId: 'waunakee', itemId: null, buyerName: 'Riley Sample', itemName: 'Custom belt', variant: 'Size 4', kind: 'uniform', status: 'needs_ordering', note: 'Made to order', soldOn: '2026-12-01', qty: 1, actor: '', statusAt: '2026-12-01T15:00:00Z', fromSale: true, ...over });
  const rows = [line('one', { details: MADE.details, moneyBack: { cents: 2000, all: false } }), line('two', { details: MADE.details, moneyBack: { cents: 5275, all: true } })];
  const desk = register({ answer: call => (call.path === '/v1/pro-shop/desk' ? { ok: true, status: 200, body: { lines: rows } }
    : call.path === '/v1/pro-shop/desk/status' ? { ok: true, status: 200, body: { moved: 1, short: [], lines: call.body.ids.map((id: string) => line(id, { status: call.body.status })) } } : null) });
  desk.desk.openTab('fulfillment');
  await desk.draw();
  const html = await desk.draw();
  assert.match(html, /\$20\.00 was given back\. The rest is paid\./);
  assert.match(html, /All the money went back \(\$52\.75\)\. Do not order it\./);
  for (const [id, status] of [['two', 'canceled'], ['one', 'ordered']]) { desk.desk.onInput({ target: { value: status, getAttribute: (name: string) => (name === 'data-act' ? 'pos-desk-one' : name === 'data-id' ? id : null) } }, desk.ctx); await desk.draw(); }
  assert.doesNotMatch(desk.toasts.join(' '), /Refund the family/);
  assert.match(await desk.draw(), /was given back[\s\S]*Motto/);
});

test('a form left open for a sale that ended adds nothing to the next one, and Go Ninja has no form', async () => {
  const desk = await start(ON);
  desk.tap('pos-custom');
  const form = desk.forms.desk;
  desk.tap('pos-new-sale');
  form.add(MADE);
  assert.doesNotMatch(await desk.draw(), /Custom belt/);
  assert.match(desk.toasts.join(' '), /was not added/);
  const ninja = await start(ON, () => 'goninjaW');
  assert.doesNotMatch(await ninja.draw(), /pos-custom/);
});

test('the way back is blue, and only the words about money that went back are in the warning color', async () => {
  const css = read('../ui/shop-custom.css');
  const rules = (name: string) => [...css.matchAll(/^([^{}@\n]+)\{([^}]*)\}/gm)].filter(rule => rule[1].split(',').some(one => one.trim() === '.' + name)).map(rule => rule[2]);
  const back = rules('sc-back').join(';');
  assert.match(back, /color: var\(--accent\)/);
  assert.doesNotMatch(back, /warn/);
  assert.match(rules('sc-money-back').join(';'), /color: var\(--warn-ink\)/);
  const line = { id: 'one', locationId: 'waunakee', itemId: null, buyerName: 'Riley Sample', itemName: 'Custom belt', variant: 'Size 4', kind: 'uniform', status: 'needs_ordering', note: '', soldOn: '2026-12-01', qty: 1, actor: '', statusAt: '2026-12-01T15:00:00Z', fromSale: true, details: MADE.details, moneyBack: { cents: 5275, all: true } };
  const desk = register({ answer: call => (call.path === '/v1/pro-shop/desk' ? { ok: true, status: 200, body: { lines: [line] } } : null) });
  desk.desk.openTab('fulfillment');
  await desk.draw();
  const html = await desk.draw();
  assert.match(html, /<p class="sc-money-back">All the money went back/);
  assert.doesNotMatch(html, /"sc-back"/);
});

test('a family that can only follow an order sees the order and no way to start one', () => {
  const page: Record<string, any> = {};
  vm.runInNewContext(read('../ui/shop-custom.js'), page);
  const parts = [{ product: 'uniform', part: 'style', code: 'a', label: 'A', priceCents: 19900 }, { product: 'belt', part: 'base', code: 'belt', label: 'Custom belt', priceCents: 5000 }];
  const paid = { id: 'o', memberId: 'gone', firstName: '<b>Riley', name: 'Custom belt', variant: 'Size 4', details: MADE.details, orderedOn: '2026-12-01', statusText: 'We have your order' };
  const left = page.CrmShopCustom.shopCard({ on: true, parts, children: [], orders: [paid] });
  assert.match(left, /Your custom orders[\s\S]*Custom belt for &lt;b&gt;Riley[\s\S]*We have your order/);
  assert.doesNotMatch(left, /custom-open/);
  assert.doesNotMatch(page.CrmShopCustom.shopCard({ on: true, parts, children: [], orders: [{ ...paid, firstName: '' }] }), / for </);
  const here = page.CrmShopCustom.shopCard({ on: true, parts, children: [{ id: 'a', firstName: 'Riley' }], orders: [] });
  assert.equal(here.match(/data-act="custom-open"/g).length, 2);
  // The rest of the shop offers a custom one only to a family that can order.
  assert.match(read('../ui/member.js'), /function customOn\(\) \{[^}]*children[^}]*length/);
});

test('a payment being checked is said above the shop, with no price when the server sent none', () => {
  const page: Record<string, any> = {};
  vm.runInNewContext(read('../ui/shop-custom.js'), page);
  const { checkingCard } = page.CrmShopCustom;
  const row = { id: 'o', firstName: '<b>Riley', name: 'Custom belt', variant: 'Size 4', totalCents: 5275, orderedOn: '2026-12-01' };
  assert.match(checkingCard({ checking: [row] }), /Your payment is being checked\. Do not pay again\.<\/strong><span>Custom belt for &lt;b&gt;Riley · \$52\.75 · Dec 1, 2026</);
  assert.match(checkingCard({ checking: [{ ...row, totalCents: null }] }), /Riley · Dec 1, 2026</);
  // The server of today sends no list.
  assert.equal(checkingCard({}), '');
  // The CRM's own family page has the same two rules: say it first, and never put a new form over one that is paying.
  const member = read('../ui/member.js');
  assert.match(member, /<h1>Pro Shop<\/h1>'[^;]*?checkingCard\(ui\.custom\)[^;]*?picksHtml\('shop'\)/);
  assert.match(member, /function openCustom\([\s\S]{0,250}?paying\('family'\)\) return;\s*window\.CrmShopCustom\.open\(/);
});

test('the pages load the form before what opens it', () => {
  assert.match(read('../index.html'), /shop-custom\.js[\s\S]*pos-desk\.js/);
  assert.match(read('../preview/staff.html'), /shop-custom\.js[\s\S]*pos-desk\.js/);
  assert.match(read('../preview/member.html'), /event-pay\.js[\s\S]*shop-custom\.js[\s\S]*ui\/member\.js/);
  assert.doesNotMatch(read('../ui/shop-custom.js'), /(tel|sms):|\(608\)/);
});
