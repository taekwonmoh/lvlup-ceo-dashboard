/**
 * Pro-shop polish UI wiring (source assertions — member.js is a DOM IIFE). Proves the
 * storefront renders color-accurate variant swatches and sends an optional promo code at
 * checkout.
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

test('checkout sends an optional promo code', () => {
  assert.match(js, /id="shop-promo"/);
  assert.match(js, /ui\.shopPromo = event\.target\.value/);
  assert.match(js, /payload\.promoCode = String\(ui\.shopPromo\)/);
});
