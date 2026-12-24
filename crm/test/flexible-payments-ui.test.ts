/**
 * Flexible-payments UI wiring (source assertions — staff.js is a DOM IIFE). Proves the
 * member drawer surfaces payment methods + an installment-plan builder wired to the
 * backend, uses Accept.js opaqueData, and never posts a raw card number to the API.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const js = readFileSync(join(root, '../ui/staff.js'), 'utf8');

test('staff.js wires payment methods + payment plans to the backend', () => {
  assert.match(js, /paymentToolsPanel\(who\)/);
  assert.match(js, /\/v1\/payment-methods\?memberId=/);
  assert.match(js, /\/v1\/payment-methods\/accept-config/);
  assert.match(js, /\/v1\/installment-plans/);
  assert.match(js, /act === 'pm-add'/);
  assert.match(js, /act === 'plan-save'/);
  assert.match(js, /cardOnFileFlag/);
  assert.match(js, /opaqueData/);
  assert.match(js, /ACH bank account/);
});

test('the UI tokenizes in the browser and does not post a raw card to the API', () => {
  assert.match(js, /Accept\.dispatchData/);
  assert.equal(/processorRef: 'pending-hosted-form'/.test(js), false);
  assert.equal(/CARD_ON_FILE_ENABLED=0/.test(js), false);
  assert.equal(/uiLib\.api\('\/v1\/payment-methods'[\s\S]{0,200}cardNumber/.test(js), false);
});
