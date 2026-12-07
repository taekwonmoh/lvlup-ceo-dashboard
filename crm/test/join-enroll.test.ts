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
