/**
 * The sibling discount card on the live desk (crm/ui/household-panel.js): hidden while the
 * server will not save, and never says saved unless it did.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
type Reply = { ok?: boolean; offline?: boolean; body?: Record<string, unknown> };

async function open(get: Reply, put: Reply = {}) {
  const says: string[][] = [];
  const box: Record<string, any> = { localStorage: { getItem: () => null }, document: { getElementById: (id: string) => box.fields[id] || null }, fields: {} };
  box.window = box;
  vm.runInNewContext(read('../lib/household-discounts.js'), box);
  vm.runInNewContext(read('../ui/household-panel.js'), box);
  const ctx = { live: true, render() {}, toast: (tone: string, text: string) => says.push([tone, text]), api: async (_: string, init?: object) => (init ? put : get) };
  box.CrmHousehold.panel(ctx);
  await new Promise((resolve) => setImmediate(resolve));
  const field = (value: string) => ({ value, getAttribute: () => 'true' });
  box.fields = { 'hh-loc': field('goninjaW'), 'hh-program': field('afterschool'), 'hh-mode': field('best'), 'hh-active': field(''), 'hh-second-kind': field('percent'), 'hh-second': field('10'), 'hh-third-kind': field('percent'), 'hh-third': field('20') };
  return {
    html: () => box.CrmHousehold.panel(ctx) as string,
    save: async () => { box.CrmHousehold.handle('hh-save', null, ctx); await new Promise((resolve) => setImmediate(resolve)); return says.at(-1); },
  };
}

test('the card is hidden while sibling discounts are off, and offers a retry when they did not load', async () => {
  assert.equal((await open({ ok: true, body: { rules: [], enabled: false } })).html(), '');
  assert.match((await open({ ok: false })).html(), /did not load[\s\S]*hh-retry/);
});

test('when they are on, the card has no sample words and says saved only when it was', async () => {
  const on = { ok: true, body: { rules: [], enabled: true } };
  const page = await open(on, { ok: true, body: { persisted: true } });
  assert.match(page.html(), /Save discount rules/);
  assert.doesNotMatch(page.html(), /sample|preview|_ENABLED/i);
  assert.deepEqual(await page.save(), ['ok', 'Discount rules saved. Nothing was charged.']);
  assert.deepEqual(await (await open(on, { ok: true, body: { persisted: false } })).save(), ['bad', 'Sibling discounts are turned off, so nothing was saved.']);
  assert.match((await (await open(on, { offline: true })).save())![1], /No answer came back/);
});
