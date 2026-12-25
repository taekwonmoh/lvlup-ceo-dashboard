/**
 * Declined Card Rescue UI wiring. Source assertions for the parent page,
 * staff queue, and preview pages. No phone links, no live sends.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(join(root, p), 'utf8');

test('parent rescue page uses Accept.js and posts only an opaque token', () => {
  const js = read('../ui/card-rescue.js');
  assert.match(js, /\/v1\/public\/card-rescue\//);
  assert.match(js, /Accept\.js/);
  assert.match(js, /opaqueData/);
  assert.match(js, /jstest\.authorize\.net/);
  assert.equal(new RegExp(['t', 'e', 'l'].join('') + ':|' + ['s', 'm', 's'].join('') + ':', 'i').test(js), false);
  assert.match(js, /lvlup-logo\.png/);
  assert.match(js, /goninja-logo\.png/);
  assert.equal(js.includes('lvlup-logo-white'), false);
});

test('staff queue is in the floor desk with all-schools filters and preview links', () => {
  const js = read('../ui/floor-desk.js');
  assert.match(js, /Declined card rescue/);
  assert.match(js, /All Schools/);
  assert.match(js, /Copy Update Link/);
  assert.match(js, /Send Rescue Link/);
  assert.match(js, /Log Follow-Up Note/);
  assert.match(js, /Retry Draft/);
  assert.match(read('../ui/failed-desk.js'), /\/v1\/billing\/card-rescue/);
  assert.match(js, /card-rescue-staff\.html/);
  assert.equal(new RegExp(['t', 'e', 'l'].join('') + ':|' + ['s', 'm', 's'].join('') + ':', 'i').test(js), false);
});

test('preview pages load and staff nav includes card rescue', () => {
  assert.match(read('../preview/card-rescue.html'), /ui\/card-rescue\.js/);
  assert.match(read('../preview/card-rescue-staff.html'), /All Schools/);
  assert.match(read('../ui/staff.js'), /#card-rescue/);
  const link = new RegExp(['t', 'e', 'l'].join('') + ':|' + ['s', 'm', 's'].join('') + ':', 'i');
  assert.equal(link.test(read('../preview/card-rescue.html')), false);
  assert.equal(link.test(read('../preview/card-rescue-staff.html')), false);
});

/** Opens the parent page, with a pretend server and a pretend Accept.js, and presses its button. */
async function openLink(over: { vaultEnabled?: boolean; search?: string; answer?: unknown; pan?: string } = {}) {
  const fields: Record<string, any> = {
    'cr-pan': { value: over.pan ?? '4'.repeat(16) }, 'cr-exp': { value: '05/31' }, 'cr-cvv': { value: '123' },
    'cr-go': { addEventListener(_: string, fn: () => void) { fields.press = fn; } },
  };
  const app = { innerHTML: '' };
  const sent: Array<{ url: string; body: string }> = [];
  const context: Record<string, any> = {
    URLSearchParams, Promise, setTimeout, location: { search: over.search ?? '?t=aaa.bbb&api=https://api.example.test' }, CrmStaffEnv: { permitted: () => true },
    document: { body: { setAttribute() {} }, getElementById: (id: string) => (id === 'app' ? app : app.innerHTML.includes(`id="${id}"`) ? fields[id] : null) },
    Accept: { dispatchData: (_: unknown, reply: (value: unknown) => void) => reply({ messages: { resultCode: 'Ok' }, opaqueData: { dataDescriptor: 'd', dataValue: 'opaque-value' } }) },
    fetch: async (url: string, init?: { body: string }) => {
      sent.push({ url, body: init?.body || '' });
      const done = url.endsWith('/complete');
      return { json: async () => (done ? over.answer ?? { completed: true, stored: true }
        : { valid: true, school: 'waunakee', schoolName: 'Waunakee', brand: 'lvlup', amountCents: 10000, declinedOn: '2027-01-02', last4: '1111', vaultEnabled: over.vaultEnabled !== false, environment: 'live', apiLoginId: 'login', clientKey: 'key' }) };
    },
  };
  context.globalThis = context;
  vm.runInNewContext(read('../ui/card-rescue.js'), context);
  const settle = async () => { for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
  context.CrmCardRescue.mount('app');
  await settle();
  return { html: () => app.innerHTML, sent, press: async () => { fields.press(); await settle(); } };
}

test('the parent page asks for a card only when it can save one', async () => {
  assert.match((await openLink()).html(), /id="cr-pan"/);
  const off = (await openLink({ vaultEnabled: false })).html();
  assert.doesNotMatch(off, /<input|<button|sandbox/i);
  assert.match(off, /contact the front desk at Waunakee/);
});

test('the parent page says a card was saved only after the server says so', async () => {
  const good = await openLink();
  await good.press();
  assert.match(good.html(), /The new card is saved\. Nothing was charged/);
  assert.deepEqual(JSON.parse(good.sent.at(-1)!.body), { opaqueData: { dataDescriptor: 'd', dataValue: 'opaque-value' }, expMonth: 5, expYear: 2031 }, 'the date goes with the token, for a new card with the old number');
  assert.doesNotMatch(good.sent.map(call => call.body).join(), /4{12}/, 'the number never leaves the page');

  const refused = await openLink({ answer: { error: { code: 'card_refused', message: 'That card was not accepted.' } } });
  await refused.press();
  assert.match(refused.html(), /That card was not accepted\./);
  assert.match(refused.html(), /id="cr-pan"/, 'the parent can try another card');
  assert.doesNotMatch(refused.html(), /is saved/);

  const blank = await openLink({ pan: '' });
  await blank.press();
  assert.match(blank.html(), /Nothing was saved/);
  assert.equal(blank.sent.some(call => call.url.endsWith('/complete')), false);
});

test('a link with no code never shows an invented payment, and the sample says it is one', async () => {
  const none = await openLink({ search: '' });
  assert.match(none.html(), /Link not available/);
  assert.doesNotMatch(none.html(), /\$|4242/);
  const sample = await openLink({ search: '?sample=1' });
  assert.match(sample.html(), /Sample preview/);
  await sample.press();
  assert.match(sample.html(), /This is a sample, so no card was saved/);
  assert.equal(sample.sent.length, 0);
});
