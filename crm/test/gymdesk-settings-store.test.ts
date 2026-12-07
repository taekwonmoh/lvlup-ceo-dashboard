/**
 * Per-location GymDesk settings store backend. DB-free via a mock pool. Proves:
 * staff guard; GET reads a saved blob; PUT validates (known location, known category
 * keys, size) and respects the GYMDESK_SETTINGS_ENABLED write gate (off ⇒ disabled,
 * nothing written). Operational config — nothing charges.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import { handleGymdeskSettings, isGymdeskSettingsPath, gymdeskSettingsEnabled } from '../src/gymdesk-settings-store.ts';
import type { Actor } from '../src/auth.ts';

const root = dirname(fileURLToPath(import.meta.url));

function actor(role: Actor['role']): Actor {
  return { role, email: role + '@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

function pool(opts: { saved?: unknown; updatedBy?: string; onWrite?: () => void; onHistory?: (p: unknown[]) => void; history?: unknown[] } = {}): Sql {
  return {
    query: async (sql: string, params: unknown[] = []) => {
      if (/^\s*insert into gymdesk_settings_changes/i.test(sql)) { if (opts.onHistory) opts.onHistory(params); return { rows: [], rowCount: 1 }; }
      if (/^\s*insert into gymdesk_settings\b/i.test(sql)) { if (opts.onWrite) opts.onWrite(); return { rows: [], rowCount: 1 }; }
      if (/from gymdesk_settings_changes/i.test(sql)) return { rows: (opts.history as Record<string, unknown>[]) || [], rowCount: (opts.history || []).length };
      if (/from gymdesk_settings/i.test(sql)) return { rows: opts.saved === undefined ? [] : [{ settings: opts.saved, updated_at: '2026-12-07T00:00:00Z', updated_by: opts.updatedBy || null }], rowCount: opts.saved === undefined ? 0 : 1 };
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Sql;
}

const SETTINGS = { booking: { onlineBooking: true }, email: { welcome: false } };
function search(q: Record<string, string>) { return new URLSearchParams(q); }

test('path + flag helpers', () => {
  assert.equal(isGymdeskSettingsPath('GET', ['v1', 'gymdesk-settings']), true);
  assert.equal(isGymdeskSettingsPath('PUT', ['v1', 'gymdesk-settings']), true);
  assert.equal(isGymdeskSettingsPath('POST', ['v1', 'gymdesk-settings']), false);
  assert.equal(gymdeskSettingsEnabled({ GYMDESK_SETTINGS_ENABLED: '1' }), true);
});

test('non-staff refused', async () => {
  await assert.rejects(
    () => handleGymdeskSettings({ method: 'GET', parts: ['v1', 'gymdesk-settings'], search: search({ locationId: 'waunakee' }), actor: actor('member'), body: {}, pool: pool(), env: {} }),
    (e: unknown) => e instanceof CrmError && (e.status === 401 || e.status === 403),
  );
});

test('GET returns the saved blob (or null)', async () => {
  const none = await handleGymdeskSettings({ method: 'GET', parts: ['v1', 'gymdesk-settings'], search: search({ locationId: 'waunakee' }), actor: actor('admin'), body: {}, pool: pool(), env: {} });
  assert.equal((none.body as { settings: unknown }).settings, null);
  const some = await handleGymdeskSettings({ method: 'GET', parts: ['v1', 'gymdesk-settings'], search: search({ locationId: 'waunakee' }), actor: actor('admin'), body: {}, pool: pool({ saved: SETTINGS }), env: {} });
  assert.deepEqual((some.body as { settings: unknown }).settings, SETTINGS);
});

test('PUT gated off ⇒ disabled, nothing written', async () => {
  let wrote = false;
  const res = await handleGymdeskSettings({ method: 'PUT', parts: ['v1', 'gymdesk-settings'], search: search({}), actor: actor('admin'), body: { locationId: 'waunakee', settings: SETTINGS }, pool: pool({ onWrite: () => { wrote = true; } }), env: { GYMDESK_SETTINGS_ENABLED: '0' } });
  const body = res.body as { disabled: boolean; persisted: boolean; charged: boolean };
  assert.equal(body.disabled, true);
  assert.equal(body.persisted, false);
  assert.equal(body.charged, false);
  assert.equal(wrote, false);
});

test('PUT persists when enabled, records who saved it, and appends a history row', async () => {
  let wrote = false; let historyParams: unknown[] | null = null;
  const res = await handleGymdeskSettings({ method: 'PUT', parts: ['v1', 'gymdesk-settings'], search: search({}), actor: actor('admin'), body: { locationId: 'waunakee', settings: SETTINGS }, pool: pool({ onWrite: () => { wrote = true; }, onHistory: (p) => { historyParams = p; } }), env: { GYMDESK_SETTINGS_ENABLED: '1' } });
  const body = res.body as { persisted: boolean; updatedBy: string };
  assert.equal(body.persisted, true);
  assert.equal(body.updatedBy, 'admin@example.test');
  assert.equal(wrote, true);
  // The change-history row carries the location + who changed it.
  assert.ok(historyParams, 'a gymdesk_settings_changes row must be written');
  assert.equal((historyParams as unknown[])[0], 'waunakee');
  assert.equal((historyParams as unknown[])[1], 'admin@example.test');
});

test('PUT gated off writes no history row', async () => {
  let history = false;
  await handleGymdeskSettings({ method: 'PUT', parts: ['v1', 'gymdesk-settings'], search: search({}), actor: actor('admin'), body: { locationId: 'waunakee', settings: SETTINGS }, pool: pool({ onHistory: () => { history = true; } }), env: { GYMDESK_SETTINGS_ENABLED: '0' } });
  assert.equal(history, false);
});

test('GET returns updatedAt + updatedBy', async () => {
  const res = await handleGymdeskSettings({ method: 'GET', parts: ['v1', 'gymdesk-settings'], search: search({ locationId: 'waunakee' }), actor: actor('admin'), body: {}, pool: pool({ saved: SETTINGS, updatedBy: 'joey@lvlupma.com' }), env: {} });
  const body = res.body as { updatedBy: string; updatedAt: string };
  assert.equal(body.updatedBy, 'joey@lvlupma.com');
  assert.ok(body.updatedAt);
});

test('history endpoint lists recent saves (who + when)', async () => {
  assert.equal(isGymdeskSettingsPath('GET', ['v1', 'gymdesk-settings', 'history']), true);
  assert.equal(isGymdeskSettingsPath('PUT', ['v1', 'gymdesk-settings', 'history']), false);
  const res = await handleGymdeskSettings({
    method: 'GET', parts: ['v1', 'gymdesk-settings', 'history'], search: search({ locationId: 'waunakee' }), actor: actor('admin'), body: {},
    pool: pool({ history: [{ changed_by: 'joey@lvlupma.com', changed_at: '2026-12-07T00:00:00Z' }] }), env: {},
  });
  const body = res.body as { history: Array<{ changedBy: string; changedAt: string }> };
  assert.equal(body.history.length, 1);
  assert.equal(body.history[0].changedBy, 'joey@lvlupma.com');
});

test('the staff console shows who last saved', () => {
  const js = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  assert.match(js, /Last saved by/);
  assert.match(js, /policyMeta/);
});

test('validation: unknown location, unknown category, empty are refused', async () => {
  await assert.rejects(() => handleGymdeskSettings({ method: 'PUT', parts: ['v1', 'gymdesk-settings'], search: search({}), actor: actor('admin'), body: { locationId: 'nowhere', settings: SETTINGS }, pool: pool(), env: { GYMDESK_SETTINGS_ENABLED: '0' } }), /known school/);
  await assert.rejects(() => handleGymdeskSettings({ method: 'PUT', parts: ['v1', 'gymdesk-settings'], search: search({}), actor: actor('admin'), body: { locationId: 'waunakee', settings: { bogus: {} } }, pool: pool(), env: { GYMDESK_SETTINGS_ENABLED: '0' } }), /Unknown settings category/);
  await assert.rejects(() => handleGymdeskSettings({ method: 'PUT', parts: ['v1', 'gymdesk-settings'], search: search({}), actor: actor('admin'), body: { locationId: 'waunakee', settings: {} }, pool: pool(), env: { GYMDESK_SETTINGS_ENABLED: '1' } }), /cannot be empty/);
});

test('migration 095 is additive, dev-only, never deploys / never charges', () => {
  const sql = readFileSync(join(root, '../migrations/095_gymdesk_settings.sql'), 'utf8');
  assert.match(sql, /create table if not exists gymdesk_settings/i);
  assert.match(sql, /do NOT apply to the live DB/i);
  assert.match(sql, /do NOT deploy/i);
  assert.match(sql, /enable row level security/i);
  assert.equal(/drop table/i.test(sql), false);
  assert.equal(/\bdelete from\b/i.test(sql), false);
});
