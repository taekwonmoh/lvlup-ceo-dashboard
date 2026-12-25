/**
 * Pro-shop polish UI wiring (source assertions — member.js is a DOM IIFE). Proves the
 * storefront renders color-accurate variant swatches, and that a live family cannot place an
 * order the school never sees.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const js = readFileSync(join(root, '../ui/member.js'), 'utf8');
const css = readFileSync(join(root, '../ui/member.css'), 'utf8');

test('storefront renders a color swatch for object variants and matches by label', () => {
  assert.match(js, /swatch-dot/);
  // Object variants resolve to a { label, color }; the chip uses the label.
  assert.match(js, /variant\.label/);
  assert.match(js, /variant\.color/);
  assert.match(css, /\.swatch-dot/);
});

test('a signed-in family is sent to the front desk instead of an order nobody sees', () => {
  assert.match(js, /function shopAtDesk\(\) \{\s+return uiLib\.dataMode\(\) === 'live';/);
  assert.match(js, /function cartBlock\(who\) \{\s+if \(shopAtDesk\(\)\) return '';/);
  assert.match(js, /function placeOrder\(who\) \{\s+if \(shopAtDesk\(\)\)/);
  assert.match(js, /shopAtDesk\(\) \? '<p class="note" role="note"><strong>Ask at the front desk<\/strong>/);
  assert.equal(/api\('\/v1\/pro-shop\/orders', \{ method: 'POST'/.test(js), false);
});
