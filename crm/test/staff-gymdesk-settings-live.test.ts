/**
 * Staff HQ Settings console wiring (crm/ui/staff.js). Source-level: in live mode the
 * console loads saved settings (GET /v1/gymdesk-settings) and Save PUTs them, gate-
 * honest. Replaces the former no-op "writes are off" Save. Backend covered by
 * gymdesk-settings-store.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const js = readFileSync(join(root, '../ui/staff.js'), 'utf8');

test('live mode loads saved settings and Save PUTs them', () => {
  assert.match(js, /\/v1\/gymdesk-settings\?locationId=/);
  assert.match(js, /function loadGymdeskSettingsLive\(/);
  assert.match(js, /uiLib\.api\('\/v1\/gymdesk-settings', \{ method: 'PUT'/);
});

test('Save is gate-honest and never claims a charge', () => {
  assert.match(js, /GYMDESK_SETTINGS_ENABLED=0/);
  assert.match(js, /Settings saved\. Nothing was charged|Validated but not saved/);
});
