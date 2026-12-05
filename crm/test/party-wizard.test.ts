/**
 * Member party-booking wizard rework (crm/ui/member.js).
 *
 * The member wizard is a DOM IIFE, so — like member-tabs.test.ts — this asserts
 * the wiring at the source level: that live mode + a Go Ninja school books against
 * the REAL catalog (GET options → POST book → gated POST complete) with the exact
 * request shape the backend accepts, that it stays charge-free and honest while the
 * completion gate is off, and that demo mode / LVLUP keep the sample flow. The
 * backend contract itself is covered by party-booking-build.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const repo = join(root, '../..');
const js = readFileSync(join(repo, 'crm/ui/member.js'), 'utf8');

test('wizard reads the real catalog only for a live Go Ninja school', () => {
  // partyLiveActive gates on live mode AND a Go Ninja school AND a loaded catalog.
  assert.match(js, /function partyLiveActive\(\)/);
  assert.match(js, /uiLib\.dataMode\(\) === 'live'/);
  assert.match(js, /partyBrand === 'goninja'/);
  // The catalog read hits the public options endpoint with the chosen location.
  assert.match(js, /\/v1\/public\/party-booking\/options\?locationId=/);
  // LVLUP / non-Go-Ninja schools never load a live catalog.
  assert.match(js, /school\.partyBrand !== 'goninja'/);
});

test('book POST carries the exact backend shape and an idempotency key', () => {
  assert.match(js, /uiLib\.api\('\/v1\/public\/party-booking\/book'/);
  for (const field of ['locationId:', 'slotId:', 'packageId:', 'guestCount:', 'childName:', 'childAge:', 'addons:', 'waiver:', 'clientKey:']) {
    assert.match(js, new RegExp(field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  // Host contact goes in a nested contact object (name + email), per the dispatcher.
  assert.match(js, /contact:\s*\{\s*name:/);
  // A signed host waiver is required by the backend before a booking records.
  assert.match(js, /waiver:\s*\{\s*signerName:[^}]*accepted:\s*true/);
  // Idempotency: a client key is generated so a double-tap cannot double-book.
  assert.match(js, /function partyClientKey\(\)/);
  assert.match(js, /ui\.party\.clientKey/);
});

test('completion is called but treated as a gated preview, never a charge', () => {
  assert.match(js, /\/v1\/public\/party-booking\/book\/'[^]*?\/complete'/);
  // disabled === false is the only "completed" signal; otherwise it is a held hold.
  assert.match(js, /disabled === false/);
  assert.match(js, /Nothing was charged/);
  // The confirm card states plainly that it never charges a card.
  assert.match(js, /never charges a card/);
});

test('the live book body sends no card or charge field', () => {
  // The wizard must not invent a card/payment field in the public booking body.
  const bookCall = js.slice(js.indexOf("party-booking/book'"), js.indexOf('party-booking/book/'));
  assert.ok(bookCall.length > 0, 'book call block found');
  assert.doesNotMatch(bookCall, /cardNumber|card_number|cvv|chargeNow|amountCents|payment:/i);
});

test('a stale/taken slot is handled by refreshing, not a false success', () => {
  // On a non-ok book response the wizard clears the slot, reloads the catalog,
  // and steps back — it never reports a booking it did not get.
  assert.match(js, /ui\.party\.slotId = ''/);
  assert.match(js, /loadPartyCatalog\(ui\.party\.locationId\)/);
});

test('guest count is clamped to the chosen package capacity', () => {
  assert.match(js, /function setPartyGuestCount\(/);
  assert.match(js, /guestCapacity != null && g > gp\.guestCapacity/);
});
