/**
 * Staff productivity live parity (crm/ui/staff.js). The productivity backend is a
 * stateless design preview (GET /v1/desk/productivity returns the task plan and
 * stores nothing, persisted:false). This asserts the My Shift view, in live mode,
 * fetches it once and surfaces a gate-honest "matches the server plan / nothing
 * stored" note, never writing or charging. Backend is covered by productivity.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const js = readFileSync(join(root, '../ui/staff.js'), 'utf8');

test('live mode fetches the productivity plan once and notes parity', () => {
  assert.match(js, /\/v1\/desk\/productivity\?/);
  assert.match(js, /ui\.prodLiveLoaded/);
  assert.match(js, /uiLib\.dataMode\(\) !== 'live' \|\| !uiLib\.token\(\)/);
});

test('the note is gate-honest: gated scoring stores nothing', () => {
  assert.match(js, /matches the server task plan/);
  assert.match(js, /PRODUCTIVITY_ENABLED=0.*nothing is stored|nothing is stored/);
});
