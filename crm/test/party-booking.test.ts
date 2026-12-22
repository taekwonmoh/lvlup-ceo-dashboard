/**
 * Public party-booking page (ui/party-booking.js). No backend in the test: the module is
 * DOM-driven, so this confirms it parses + registers CrmPartyBooking.mount, and asserts the
 * public API contract it drives and the no-charge guarantees in source. The booking backend
 * itself is covered by the parties tests; this is the page that calls it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(root, '../ui/party-booking.js'), 'utf8');

// Make the IIFE's `window` resolve to globalThis so it registers there on import, and give
// mount a minimal `document` so the missing-element path can run without a real DOM.
(globalThis as { window?: unknown }).window = globalThis;
(globalThis as { document?: unknown }).document = { getElementById: () => null };
await import('../ui/party-booking.js');
const PB = (globalThis as typeof globalThis & { CrmPartyBooking?: { mount: (id: string) => void } }).CrmPartyBooking;

test('the module parses and registers CrmPartyBooking.mount', () => {
  assert.ok(PB, 'CrmPartyBooking should be registered');
  assert.equal(typeof PB!.mount, 'function');
});

test('mount is a no-op when the host element is missing (no throw)', () => {
  // No DOM element with this id exists; mount should return quietly.
  assert.doesNotThrow(() => PB!.mount('does-not-exist'));
});

test('it drives the public party-booking catalog + hold, details, and pay endpoints', () => {
  assert.match(src, /\/v1\/public\/party-booking\/options\?locationId=/);
  assert.match(src, /\/v1\/public\/party-booking\/hold/);
  assert.match(src, /\/details/);
  assert.match(src, /\/pay/);
  assert.equal(src.includes("/v1/public/party-booking/book',"), false);
});

test('it collects host phone and does not fall back to sample data on a live API error', () => {
  assert.match(src, /hostPhone/);
  assert.match(src, /testApi/);
  assert.match(src, /if \(!r\.ok\)/);
  assert.equal(src.includes('state.catalog = sampleCatalog(school); state.sample = true'), false);
});

test('it is Go Ninja only and takes sandbox payment without a card number', () => {
  assert.match(src, /goninjaW/);
  assert.match(src, /goninjaV/);
  assert.match(src, /Authorize\.net sandbox/);
  assert.match(src, /goninja\.live/);
  assert.match(src, /Tipping is appreciated but never expected/);
  assert.ok(!/card number|cardNumber|cvv|card_number/i.test(src), 'the page must not collect card data');
});

test('it degrades to a sample catalog without a permitted api', () => {
  assert.match(src, /function sampleCatalog/);
  assert.match(src, /permittedApi/);
});
