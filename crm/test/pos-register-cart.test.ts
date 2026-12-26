/** Item tiles, sizes with what is left, and the bar that keeps the total in reach. Invented people. Nothing is charged. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CAP, PAT, SAM, TEE, register } from './pos-register-harness.ts';

const start = async (over = {}) => { const desk = register(over); desk.desk.openTab('register'); await desk.draw(); return desk; };
const bar = (html: string) => (html.match(/<div class="pos-bar">.*?<\/div>/s) || [''])[0].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const size = (html: string, name: string) => (html.match(new RegExp(`<button type="button" class="pos-size[^>]*>(?:(?!</button>).)*<strong>${name}</strong>.*?</button>`, 's')) || [''])[0];

test('one tap adds an item with no sizes, and the total and Review are there from the first item', async () => {
  const desk = await start();
  assert.equal(bar(await desk.draw()), '', 'nothing to pay yet');
  desk.tap('pos-add', { 'data-id': CAP });
  assert.equal(bar(await desk.draw()), '1 item, $10.55 Added Review');
  assert.equal(desk.toasts.length, 0, 'the word is on the bar, not in a message over the page');
  desk.tap('pos-add', { 'data-id': CAP });
  assert.match(bar(await desk.draw()), /^2 items, \$21\.10/);
  desk.tap('pos-cart-open');
  assert.match(await desk.draw(), /class="pos-side open"/);
  desk.tap('pos-cart-close');
  assert.doesNotMatch(await desk.draw(), /class="pos-side open"/);
});

test('a shirt goes in with its size in two taps, and each size says what is left', async () => {
  const desk = await start();
  desk.tap('pos-sizes', { 'data-id': TEE });
  const sizes = await desk.draw();
  assert.match(size(sizes, 'M'), /<strong>M<\/strong><span>4<\/span>/);
  assert.match(size(sizes, 'M'), /aria-label="M, 4 left"/);
  assert.match(size(sizes, 'L'), /class="pos-size none".*<strong>L<\/strong><span>0<\/span>/);
  const key = (size(sizes, 'M').match(/data-key="([^"]+)"/) || [])[1];
  desk.tap('pos-add', { 'data-id': TEE, 'data-key': key });
  const html = await desk.draw();
  assert.match(html, /Team Shirt<\/strong><div class="meta">M · ×1/);
  assert.match(bar(html), /^1 item, \$37\.98/);
  desk.tap('pos-sizes', { 'data-id': TEE });
  assert.match(size(await desk.draw(), 'M'), /<span>3<\/span>/, 'the one in the cart is not still on the shelf');
});

test('a size with none left is not added by a tap, only by saying it will be ordered', async () => {
  const desk = await start();
  desk.tap('pos-sizes', { 'data-id': TEE });
  const key = (size(await desk.draw(), 'L').match(/data-key="([^"]+)"/) || [])[1];
  desk.tap('pos-add', { 'data-id': TEE, 'data-key': key });
  const none = await desk.draw();
  assert.equal(bar(none), '');
  assert.match(none, /None left in L at Waunakee\. You can sell it now and order one for them\./);
  desk.tap('pos-add', { 'data-id': TEE, 'data-key': key, 'data-order': '1' });
  assert.match(await desk.draw(), /1 not here\. It goes on Orders to be ordered\./);
});

test('the last one can be sold once, then the item asks too', async () => {
  const one = [{ id: CAP, sku: 'cap', name: 'Cap', brand: 'lvlup', category: 'Apparel', priceCents: 1000, active: true, variants: [], gymdeskProductId: '1', stockQty: 1, locations: [{ locationId: 'waunakee', qty: 1 }] }];
  const desk = await start({ items: one });
  desk.tap('pos-add', { 'data-id': CAP });
  desk.tap('pos-add', { 'data-id': CAP });
  const html = await desk.draw();
  assert.match(bar(html), /^1 item/);
  assert.match(html, /None left at Waunakee\..*Sell it and order one/);
});

test('an Other charge taken with items waiting keeps those items for the same buyer', async () => {
  const desk = await start();
  desk.tap('pos-add', { 'data-id': CAP });
  desk.tap('pos-member', { 'data-id': SAM });
  desk.tap('pos-misc');
  Object.assign(desk.fields, { 'pos-misc-desc': { value: 'Replacement card' }, 'pos-misc-amt': { value: '15.00' }, 'pos-misc-cat': { value: '' }, 'pos-misc-note': { value: '' } });
  assert.match(bar(await desk.draw()), /^Other charge/);
  desk.tap('pos-misc-save');
  await desk.draw();
  desk.tap('pos-misc-save');
  const html = await desk.draw();
  assert.match(html, /\$15\.00 charged to Visa ending 1111/);
  assert.match(html, /Paying: <strong>Sam Sample[\s\S]*pos-remove/);
});

test('a payment opened from a student has its own form up, with the cart sheet open on a phone', async () => {
  const desk = await start();
  desk.desk.startCharge(PAT, 'waunakee');
  desk.desk.openTab('register');
  const html = await desk.draw();
  assert.match(html, /class="pos-side open"[\s\S]*Paying: <strong>Pat Sample<\/strong>, Mastercard ending 2222[\s\S]*pos-misc-desc/);
});

test('below 1000 pixels the cart is a sheet with a fixed bar, and above it the cart stays in view', () => {
  const css = readFileSync(new URL('../ui/pos-card.css', import.meta.url), 'utf8');
  const [, wide, narrow] = css.match(/@media \(min-width: 1000px\) \{([\s\S]*?)\n\}\n[\s\S]*?@media \(max-width: 999px\) \{([\s\S]*?)\n\}/) || [];
  assert.match(wide, /\.pos-side \{ position: sticky/);
  assert.match(wide, /\.pos-bar[^{]*\{ display: none/);
  assert.match(narrow, /\.pos-bar \{ position: fixed/);
  assert.match(narrow, /\.pos-side \{ display: none/);
});
