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

/** Opens the parent page with what the server says about the link. */
async function openLink(vaultEnabled: boolean) {
  const app = { innerHTML: '' };
  const context: Record<string, any> = {
    URLSearchParams, Promise, location: { search: '?t=aaa.bbb&api=https://api.example.test' }, CrmStaffEnv: { permitted: () => true },
    document: { body: { setAttribute() {} }, getElementById: (id: string) => (id === 'app' ? app : null) },
    fetch: async () => ({ json: async () => ({ valid: true, school: 'waunakee', schoolName: 'Waunakee', brand: 'lvlup', amountCents: 10000, declinedOn: '2027-01-02', last4: '1111', vaultEnabled }) }),
  };
  context.globalThis = context;
  vm.runInNewContext(read('../ui/card-rescue.js'), context);
  context.CrmCardRescue.mount('app');
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  return app.innerHTML;
}

test('the parent page asks for a card only when it can save one', async () => {
  assert.match(await openLink(true), /id="cr-pan"/);
  const off = await openLink(false);
  assert.doesNotMatch(off, /<input|<button|sandbox/i);
  assert.match(off, /contact the front desk at Waunakee/);
});
