/**
 * Gift card desk wiring (crm/ui/giftcards.js). Source-level: in live mode (configure
 * with an api fn) issue/redeem go to the real backend and the list reads from the
 * server, gate-honest while GIFT_CARDS_ENABLED is off. Demo mode keeps localStorage.
 * Backend covered by giftcards-store.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const js = readFileSync(join(root, '../ui/giftcards.js'), 'utf8');
const staff = readFileSync(join(root, '../ui/staff.js'), 'utf8');

test('live mode issues/redeems/lists against the real backend', () => {
  assert.match(js, /function configure\(/);
  assert.match(js, /apiFn\('\/v1\/giftcards'/);
  assert.match(js, /\/v1\/giftcards\/'\s*\+\s*encodeURIComponent\(normalizeCode\(code\)\)\s*\+\s*'\/redeem'/);
  assert.match(js, /if \(isLive && serverCards\) return serverCards/);
});

test('gate-honest: gated off issues/applies nothing', () => {
  assert.match(js, /GIFT_CARDS_ENABLED=0/);
  assert.match(js, /Nothing was issued|Nothing was applied/);
});

test('staff desk configures the module with live + api before opening', () => {
  assert.match(staff, /CrmGiftCards\.configure\(\{ api: uiLib\.api, live:/);
});
