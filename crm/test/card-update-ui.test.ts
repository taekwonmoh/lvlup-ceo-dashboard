/**
 * Card-update link UI wiring (source assertions — the staff + member pages are DOM
 * IIFEs). Proves the staff drawer issues/copies links through the live backend and the
 * member page resolves a token and never collects a card number.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(join(root, p), 'utf8');

test('staff.js wires the card-update link control to the backend', () => {
  const js = read('../ui/staff.js');
  assert.match(js, /cardUpdateLinkPanel\(who\)/);
  assert.match(js, /\/v1\/card-update-links\?memberId=/);
  assert.match(js, /uiLib\.api\('\/v1\/card-update-links', \{ method: 'POST'/);
  // Gated-off copy is surfaced and the preview path is used under /preview/.
  assert.match(js, /CARD_UPDATE_LINKS_ENABLED=0/);
  assert.match(js, /\/preview\/card-update\.html\?t=/);
  // The two drawer actions are dispatched.
  assert.match(js, /act === 'cardlink-create'/);
  assert.match(js, /act === 'cardlink-copy'/);
});

test('member page resolves a token and collects no card data', () => {
  const js = read('../ui/card-update.js');
  assert.match(js, /\/v1\/public\/card-update\//);
  assert.match(js, /\/complete/);
  assert.match(js, /processorRef/);
  // No card-number input on the member page — the processor hosts that.
  assert.equal(/type=["']?(tel|number)["']?[^>]*card/i.test(js), false);
  assert.equal(/cardNumber|card_number|cvv|cvc/i.test(js), false);
});

test('member page host loads the module', () => {
  const html = read('../preview/card-update.html');
  assert.match(html, /ui\/card-update\.js/);
  assert.match(html, /CrmCardUpdate && window\.CrmCardUpdate\.mount/);
});
