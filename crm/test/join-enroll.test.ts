/**
 * Post-trial enroll page (ui/join-enroll.js). DOM-driven, so this confirms it parses +
 * registers CrmJoinEnroll.mount, and asserts the public API contract it drives and the
 * no-charge / no-card guarantees in source. The enroll backend is covered by the
 * public-enroll tests; this is the page that lists plans and runs the flow.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(root, '../ui/join-enroll.js'), 'utf8');

(globalThis as { window?: unknown }).window = globalThis;
(globalThis as { document?: unknown }).document = { getElementById: () => null };
await import('../ui/join-enroll.js');
const JE = (globalThis as typeof globalThis & { CrmJoinEnroll?: { mount: (id: string) => void } }).CrmJoinEnroll;

test('module parses and registers CrmJoinEnroll.mount; missing host is a no-op', () => {
  assert.ok(JE, 'CrmJoinEnroll should be registered');
  assert.equal(typeof JE!.mount, 'function');
  assert.doesNotThrow(() => JE!.mount('does-not-exist'));
});

test('it reads the public plan catalog and posts to the public enroll endpoint', () => {
  assert.match(src, /\/v1\/public\/enroll\/plans\?school=/);
  assert.match(src, /\/v1\/public\/enroll\/member/);
});

test('plans are data-driven (no hardcoded tier names/prices in the live path)', () => {
  // The live render iterates whatever the catalog returns; the only literal plan data is the
  // clearly-labeled sample fallback.
  assert.match(src, /function samplePlans/);
  assert.match(src, /catalog\.plans/);
  assert.match(src, /term === 'prepaid_12mo'/); // term math reads the catalog's terms
});

test('the page never collects a card and states nothing is charged', () => {
  assert.ok(!/card number|cardNumber|cvv|card_number/i.test(src), 'the enroll page must not collect card data');
  assert.match(src, /No card is collected/i);
  assert.match(src, /nothing is charged/i);
});

test('it is school-aware via ?school and resolves the join<school> slugs', () => {
  assert.match(src, /SLUGS/);
  assert.match(src, /eastmadison/);
});

/** The page on its own, against a stubbed school. */
async function openPage(catalog: Record<string, unknown>, answer: Record<string, unknown> = {}) {
  const nodes: Array<{ attrs: Record<string, string>; on: Record<string, (event?: unknown) => void>; value: string }> = [];
  const sent: any[] = [];
  const el: any = {
    html: '', set innerHTML(html: string) {
      el.html = html; nodes.length = 0;
      for (const [tag] of html.matchAll(/<[^>]*data-je="[^>]*>/g)) nodes.push({ attrs: Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(row => [row[1], row[2]])), on: {}, value: '' });
    },
    querySelectorAll: () => nodes.map(node => ({ getAttribute: (name: string) => node.attrs[name] ?? null, addEventListener: (type: string, fn: () => void) => { node.on[type] = fn; }, get value() { return node.value; } })),
  };
  const context: any = {
    URLSearchParams, Promise, Math, location: { search: '?api=https://crm.test&school=waunakee' }, CrmStaffEnv: { permitted: () => true }, document: { getElementById: () => el, body: { setAttribute() {} } },
    fetch: async (_url: string, init?: { body: string }) => ({ json: async () => { if (init) sent.push(JSON.parse(init.body)); return init ? answer : catalog; } }),
  };
  context.window = context;
  vm.runInNewContext(src, context);
  context.CrmJoinEnroll.mount('x');
  const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve)); };
  await settle();
  const find = (act: string) => nodes.find(node => node.attrs['data-je'] === act)!;
  return { sent, settle, text: () => String(el.html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '), press: async (act: string) => { find(act).on.click(); await settle(); }, type: (act: string, value: string) => { find(act).value = value; find(act).on.input(); } };
}

test('the same-day offer is on the page only when the school has it on, at the school’s amount', async () => {
  const plans = [{ planId: 'p1', name: 'Standard', amountCents: 20900, pays: 'a month' }];
  assert.doesNotMatch((await openPage({ plans })).text(), /intro class/);
  const page = await openPage({ plans, introCredit: { amountCents: 7500 } }, { persisted: true, quote: { planName: 'Standard', dueTodayCents: 20900, pays: 'a month' }, introWords: 'If your intro class was today, we will take $75 off when we confirm it.' });
  assert.match(page.text(), /Enroll the same day as your intro class and get \$75 off your tuition\./);
  assert.match(page.text(), /\$209 a month/, 'the price is not changed');
  await page.press('plan');
  page.type('name', 'Pat Vale'); page.type('childName', 'Avery Vale'); page.type('email', 'pat@example.test');
  await page.press('submit');
  assert.equal(JSON.stringify(page.sent[0]).includes('intro'), false, 'the parent claims nothing');
  assert.match(page.text(), /We got your sign-up .*Due \$209 If your intro class was today, we will take \$75 off when we confirm it\./);
});
