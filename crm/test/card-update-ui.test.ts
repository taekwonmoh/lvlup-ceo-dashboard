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
import vm from 'node:vm';

const root = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(join(root, p), 'utf8');

test('staff.js wires the card-update link control to the backend', () => {
  const js = read('../ui/staff.js');
  assert.match(js, /cardUpdateLinkPanel\(who\)/);
  assert.match(js, /\/v1\/card-update-links\?memberId=/);
  assert.match(js, /uiLib\.api\('\/v1\/card-update-links', \{ method: 'POST'/);
  assert.match(js, /\/v1\/card-update-links\/send/);
  assert.match(js, /cardUpdateLinksFlag/);
  assert.match(js, /card-update\.html\?t=/);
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

test('the page sends the typed date with the token, never the number, and shows why a card was not saved', async () => {
  const fields: Record<string, any> = { 'cu-go': { addEventListener(_: string, fn: () => void) { fields.press = fn; } } };
  const fill = () => Object.assign(fields, { 'cu-pan': { value: '4'.repeat(16) }, 'cu-exp': { value: '5/31' }, 'cu-cvv': { value: '123' } });
  const app = { innerHTML: '' };
  const sent: string[] = [];
  let answer: unknown = { error: { code: 'card_expired', message: 'That card was already saved with its <old> date.' } };
  const context: Record<string, any> = {
    URLSearchParams, Promise, setTimeout, location: { search: '?t=' + 'a'.repeat(32) + '&api=https://api.example.test' }, CrmStaffEnv: { permitted: () => true },
    document: { getElementById: (id: string) => (id === 'app' ? app : app.innerHTML.includes(`id="${id}"`) ? fields[id] : null) },
    Accept: { dispatchData: (_: unknown, reply: (value: unknown) => void) => reply({ messages: { resultCode: 'Ok' }, opaqueData: { dataDescriptor: 'd', dataValue: 'opaque-value' } }) },
    fetch: async (url: string, init?: { body: string }) => {
      if (init) sent.push(init.body);
      return { json: async () => (url.endsWith('/complete') ? answer : { valid: true, firstName: 'Riley', school: 'waunakee', enabled: true, clientKeyConfigured: true, environment: 'live', apiLoginId: 'login', clientKey: 'key' }) };
    },
  };
  context.globalThis = context;
  vm.runInNewContext(read('../ui/card-update.js'), context);
  const settle = async () => { for (let i = 0; i < 30; i += 1) await new Promise(resolve => setImmediate(resolve)); };
  context.CrmCardUpdate.mount('app');
  await settle();
  fill(); fields.press(); await settle();
  assert.deepEqual(JSON.parse(sent[0]), { opaqueData: { dataDescriptor: 'd', dataValue: 'opaque-value' }, methodType: 'card', expMonth: 5, expYear: 2031 });
  assert.match(app.innerHTML, /role="alert">That card was already saved with its &lt;old&gt; date\./);
  assert.match(app.innerHTML, /id="cu-pan"/, 'the parent can try again');
  answer = { completed: true };
  fill(); fields.press(); await settle();
  assert.match(app.innerHTML, /Payment method updated/);
  assert.doesNotMatch(app.innerHTML, /already saved/);
});
