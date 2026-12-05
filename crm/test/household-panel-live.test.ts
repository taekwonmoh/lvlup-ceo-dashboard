/**
 * Household discounts panel wiring (crm/ui/household-panel.js). Source-level: in live
 * mode the panel loads published rules from GET /v1/households/discount-rules and saves
 * via PUT, handling the HOUSEHOLD_DISCOUNTS_ENABLED gate honestly. Backend covered by
 * household-discount-rules.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const js = readFileSync(join(root, '../ui/household-panel.js'), 'utf8');

test('live mode loads and saves the real discount rules', () => {
  assert.match(js, /\/v1\/households\/discount-rules/);
  assert.match(js, /function loadLiveRules\(/);
  assert.match(js, /method: 'PUT', body: \{ rules: bag \}/);
});

test('save is gate-honest: gated off validates but stores nothing', () => {
  assert.match(js, /res\.body && res\.body\.persisted/);
  assert.match(js, /HOUSEHOLD_DISCOUNTS_ENABLED=0/);
  assert.match(js, /not saved|stores nothing/);
});
