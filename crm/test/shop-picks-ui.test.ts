/** What a family is shown for each student's belt, and that nothing shows with the switch off. Invented people. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from './pos-register-harness.ts';
import '../ui/shop-picks.js';

const ui = (globalThis as any).CrmShopPicks;
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const thing = (n: number) => ({ kind: 'item', itemId: 'i' + n, sku: 'sku-' + n, name: 'Item ' + n, priceCents: 3500, photoUrl: null, why: 'Why ' + n + '.', size: n === 1 ? 'M' : null });
const KIDS = [
  { id: 'a', firstName: '<b>Riley', belt: 'Yellow', items: [thing(1), thing(2), thing(3)] },
  { id: 'b', firstName: 'Morgan', belt: 'Green', items: [{ kind: 'custom', product: 'uniform', style: 'ata-mid', name: 'Custom uniform', priceCents: 19900, why: 'Why.', size: '3' }] },
];

test('one row for each student, named by first name and belt, safe to print', () => {
  const html = ui.family(KIDS, 'shop');
  assert.match(html, /For &lt;b>Riley, Yellow|For &lt;b&gt;Riley, Yellow/);
  assert.match(html, /For Morgan, Green/);
  assert.match(html, /data-act="product-open" data-sku="sku-1" data-size="M"/);
  assert.match(html, /data-act="custom-open" data-id="uniform" data-child="b" data-style="ata-mid" data-size="3"/);
  assert.match(html, /From \$199/);
  assert.equal(html.match(/class="sp-item"/g).length, 4);
  // The home page stays small.
  const home = ui.family(KIDS, 'home');
  assert.equal(home.match(/class="sp-item"/g).length, 3);
  assert.match(home, /See more in the Pro Shop/);
  for (const none of [null, undefined, []]) assert.equal(ui.family(none, 'shop'), '');
});

test('while the switch is off the inventory page is drawn exactly as it was', async () => {
  const draw = async (withPicks: boolean, on: boolean) => {
    const desk = register({ answer: call => (call.path === '/v1/pro-shop/picks' ? { ok: true, status: 200, body: { on } } : call.path === '/v1/pro-shop/custom' ? { ok: true, status: 200, body: { on: false } } : null) });
    if (withPicks) { desk.context.CrmShopCustom = { isOpen: () => false, keep: () => {}, drop: () => {} }; desk.context.CrmShopPicks = { desk: () => ({}) }; }
    desk.desk.openTab('inventory');
    await desk.draw();
    return await desk.draw();
  };
  assert.equal(await draw(true, false), await draw(false, false));
  assert.match(await draw(true, true), /Suggestions by belt/);
});

test('the pages load the suggestions before what shows them', () => {
  assert.match(read('../index.html'), /shop-picks\.js[\s\S]*pos-desk\.js/);
  assert.match(read('../preview/staff.html'), /shop-picks\.js[\s\S]*pos-desk\.js/);
  assert.match(read('../preview/member.html'), /shop-picks\.js[\s\S]*ui\/member\.js/);
  assert.doesNotMatch(read('../ui/shop-picks.js'), /(tel|sms):|\(608\)/);
});
