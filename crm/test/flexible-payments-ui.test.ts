/**
 * Flexible-payments UI wiring (source assertions — staff.js is a DOM IIFE). Proves the
 * member drawer surfaces cards-on-file + an installment-plan builder wired to the
 * backend, surfaces the gated-off state, and never collects a card number.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const js = readFileSync(join(root, '../ui/staff.js'), 'utf8');

test('staff.js wires cards-on-file + payment plans to the backend', () => {
  assert.match(js, /paymentToolsPanel\(who\)/);
  assert.match(js, /\/v1\/payment-methods\?memberId=/);
  assert.match(js, /\/v1\/installment-plans/);
  assert.match(js, /act === 'pm-add'/);
  assert.match(js, /act === 'plan-save'/);
  assert.match(js, /CARD_ON_FILE_ENABLED=0/);
  assert.match(js, /INSTALLMENTS_ENABLED=0/);
});

test('the UI collects no card number (processor holds the card)', () => {
  // Only an opaque placeholder ref is ever sent for a card on file.
  assert.match(js, /processorRef: 'pending-hosted-form'/);
  assert.equal(/cardNumber|card_number|pan:|cvv|cvc/i.test(js), false);
});
