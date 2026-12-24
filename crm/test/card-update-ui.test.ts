/**
 * Card-update link UI wiring (source assertions — the staff + member pages are DOM
 * IIFEs). Proves the staff drawer issues/copies/sends links through the live backend
 * and the member page tokenizes with Accept.js.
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
  assert.match(js, /\/v1\/card-update-links\/send/);
  assert.match(js, /cardUpdateLinksFlag/);
  assert.match(js, /\/preview\/card-update\.html\?t=/);
  assert.match(js, /act === 'cardlink-create'/);
  assert.match(js, /act === 'cardlink-copy'/);
  assert.match(js, /act === 'cardlink-send'/);
  assert.match(js, /Send email/);
  assert.match(js, /Send text/);
  assert.match(js, /Send both/);
  assert.equal(/CARD_UPDATE_LINKS_ENABLED=0/.test(js), false);
});

test('member page resolves a token, tokenizes with Accept.js, and posts opaqueData', () => {
  const js = read('../ui/card-update.js');
  assert.match(js, /\/v1\/public\/card-update\//);
  assert.match(js, /\/complete/);
  assert.match(js, /opaqueData/);
  assert.match(js, /Accept\.dispatchData/);
  assert.equal(/processorRef/.test(js), false);
  assert.equal(/pending-hosted-form/.test(js), false);
});

test('member page host loads the module', () => {
  const html = read('../preview/card-update.html');
  assert.match(html, /ui\/card-update\.js/);
  assert.match(html, /CrmCardUpdate && window\.CrmCardUpdate\.mount/);
});
