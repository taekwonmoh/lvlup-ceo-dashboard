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

test('a date typed on a phone number pad, with no slash, is read, and a wrong date says why', async () => {
  for (const file of ['card-update', 'card-rescue']) {
    const pre = file === 'card-update' ? 'cu' : 'cr';
    let typing: (() => void) | undefined;
    const exp = { value: '', addEventListener(_: string, fn: () => void) { typing = fn; } };
    const fields: Record<string, any> = { [pre + '-go']: { addEventListener(_: string, fn: () => void) { fields.press = fn; } }, [pre + '-exp']: exp, [pre + '-pan']: { value: '' }, [pre + '-cvv']: { value: '' } };
    const app = { innerHTML: '' };
    const sent: Array<Record<string, unknown>> = [];
    const cards: Array<Record<string, unknown>> = [];
    const context: Record<string, any> = {
      URLSearchParams, Promise, setTimeout, location: { search: '?t=' + (file === 'card-update' ? 'a'.repeat(32) : 'aaa.bbb') + '&api=https://api.example.test' }, CrmStaffEnv: { permitted: () => true },
      document: { getElementById: (id: string) => (id === 'app' ? app : app.innerHTML.includes(`id="${id}"`) ? fields[id] : null) },
      Accept: { dispatchData: (data: { cardData: Record<string, unknown> }, reply: (value: unknown) => void) => { cards.push(data.cardData); reply({ messages: { resultCode: 'Ok' }, opaqueData: { dataDescriptor: 'd', dataValue: 'opaque-value' } }); } },
      fetch: async (url: string, init?: { body: string }) => {
        if (init && init.body && init.body !== '{}') sent.push(JSON.parse(init.body));
        return { ok: true, json: async () => (init && init.body ? { completed: true, stored: true } : { valid: true, firstName: 'Riley', school: 'waunakee', schoolName: 'Waunakee', brand: 'lvlup', amountCents: 10000, declinedOn: '2027-01-02', last4: '1111', enabled: true, vaultEnabled: true, clientKeyConfigured: true, environment: 'live', apiLoginId: 'login', clientKey: 'key' }) };
      },
    };
    context.globalThis = context;
    vm.runInNewContext(read(`../ui/${file}.js`), context);
    const settle = async () => { for (let i = 0; i < 30; i += 1) await new Promise(resolve => setImmediate(resolve)); };
    const page = context.CrmCardUpdate || context.CrmCardRescue;
    page.mount('app');
    await settle();
    assert.match(app.innerHTML, new RegExp(`id="${pre}-exp"`), file + ' shows the form');
    assert.ok(typing, file + ' listens while the date is typed');
    // The slash goes in by itself.
    exp.value = '082'; typing!(); assert.equal(exp.value, '08/2');
    exp.value = '8'; typing!(); assert.equal(exp.value, '08/');
    exp.value = '1'; typing!(); assert.equal(exp.value, '1', 'one could still be 10, 11 or 12');
    exp.value = '08/29'; typing!(); assert.equal(exp.value, '08/29');
    // A month that does not exist is not sent anywhere.
    Object.assign(fields[pre + '-pan'], { value: '4'.repeat(16) }); Object.assign(fields[pre + '-cvv'], { value: '123' }); exp.value = '1329';
    fields.press(); await settle();
    assert.equal(cards.length, 0, file + ' sends no card with month 13');
    assert.match(app.innerHTML, /role="alert">Enter the card number, the expiry date as month and year, like 0829, and the code\. Nothing was saved\./);
    // Four digits and no slash is a date.
    Object.assign(fields[pre + '-pan'], { value: '4'.repeat(16) }); Object.assign(fields[pre + '-cvv'], { value: '123' }); exp.value = '0829';
    fields.press(); await settle();
    assert.equal(cards.length, 1, file + ' reads 0829');
    assert.equal(cards[0].month, '08'); assert.equal(cards[0].year, '2029');
    if (file === 'card-update') assert.deepEqual([sent[0].expMonth, sent[0].expYear], [8, 2029]);
  }
});
