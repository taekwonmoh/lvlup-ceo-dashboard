/**
 * Staff incidents wiring (crm/ui/staff.js). Source-level, like member-tabs.test.ts:
 * proves the member-record incidents panel, for a real (UUID) member in live mode,
 * lists real incidents (GET /v1/incidents?member=), logs via POST, and updates via
 * PATCH, handling the INCIDENTS_ENABLED gate honestly (disabled ⇒ nothing saved) and
 * never firing live calls for a non-UUID preview id. Backend contract is covered by
 * incidents.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const js = readFileSync(join(root, '../ui/staff.js'), 'utf8');

test('a live member loads real incidents; a preview id does not', () => {
  assert.match(js, /\/v1\/incidents\?member=/);
  assert.match(js, /function incidentLive\(/);
  assert.match(js, /\[0-9a-f\]\{8\}-\[0-9a-f\]\{4\}/); // uuid guard
  assert.match(js, /uiLib\.dataMode\(\) === 'live' && uiLib\.token\(\) && incidentUuid/);
});

test('create POSTs and handles the gate: saved vs disabled', () => {
  assert.match(js, /uiLib\.api\('\/v1\/incidents', \{\s*\n?\s*method: 'POST'/);
  assert.match(js, /res\.body\.saved && res\.body\.incident/);
  assert.match(js, /res\.body\.disabled/);
  assert.match(js, /Incident reports are turned off, so nothing was saved/);
});

test('status and follow-up updates PATCH the real incident when live', () => {
  assert.match(js, /\/v1\/incidents\/'\s*\+\s*encodeURIComponent\(id\)/);
  assert.match(js, /method: 'PATCH'/);
  assert.match(js, /followUpStatus: next/);
});
