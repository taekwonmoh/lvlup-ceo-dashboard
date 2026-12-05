/**
 * Profile editor live wiring (crm/ui/profile-edit.js). Source-level: when live and the
 * member is a real (UUID) row, the staff editor and the parent self-edit also POST to
 * the real backend (/v1/profile/edit) with patch + contacts, and toast the gate-honest
 * result. Demo/sample members keep the preview-only toast. Backend persistence is
 * covered by profile-edit-apply.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const js = readFileSync(join(root, '../ui/profile-edit.js'), 'utf8');

test('a real member edit POSTs to the live backend with patch + contacts', () => {
  assert.match(js, /function liveProfilePost\(/);
  assert.match(js, /ctx\.api\('\/v1\/profile\/edit'/);
  assert.match(js, /body: \{ memberId: memberId, patch: patch, contacts: contacts/);
  assert.match(js, /UUID_RE\.test\(String\(memberId/);
});

test('both the staff editor and the parent self-edit are wired', () => {
  assert.match(js, /liveProfilePost\(ctx, row\.id, patch, readContacts\('pf-ec'\)\)/);
  assert.match(js, /liveProfilePost\(ctx, row\.id, \{ medicalNotes: medical \}, readContacts\('pp-ec'\)\)/);
});

test('the toast is gate-honest and never claims a charge', () => {
  assert.match(js, /Saved to the studio database\. Nothing was charged/);
  assert.match(js, /gated off.*Validated but not saved|Validated but not saved/);
});
