/**
 * Per-location GymDesk-style operations settings (the staff HQ "Settings" console).
 * Persists the edited per-school settings object; reads it back so every admin sees
 * the same saved settings. Operational config — nothing here charges, credits, or sends.
 *
 *   - GET /v1/gymdesk-settings?locationId=waunakee → { settings, updatedAt, updatedBy, ... }
 *   - PUT /v1/gymdesk-settings { locationId, settings } → upsert; GATED by
 *     GYMDESK_SETTINGS_ENABLED: while off returns { disabled: true } and writes nothing.
 *   - GET /v1/gymdesk-settings/history?locationId=waunakee → recent saves (who + when)
 *
 * Staff/admin only. `settings` is the canonical object the client builds
 * (crm/ui/gymdesk-settings.js canonical()): the seven category keys only. A save records
 * who made it (updated_by) and appends an append-only change-history row for accountability.
 */
import { CrmError } from './errors.ts';
import type { Sql } from './query.ts';
import { rethrowDb } from './query.ts';
import { assertStaff, type Actor } from './auth.ts';
import { findCardPayload } from './card-guard.ts';

export type GymdeskSettingsEnv = { GYMDESK_SETTINGS_ENABLED?: string };

export function gymdeskSettingsEnabled(env: GymdeskSettingsEnv | undefined): boolean {
  return env?.GYMDESK_SETTINGS_ENABLED === '1';
}

const LOCATIONS = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];
const CATEGORIES = ['booking', 'membership', 'attendance', 'billing', 'leads', 'shop', 'email'];
const MAX_SETTINGS_BYTES = 40000;

function assertLocation(id: unknown): string {
  const loc = String(id || '').trim();
  if (LOCATIONS.indexOf(loc) < 0) throw new CrmError(400, 'bad_location', 'Pick a known school.');
  return loc;
}

/**
 * Validate the settings object: a plain object whose top-level keys are a subset of
 * the seven known categories, each an object, within a size bound. The client lib
 * owns the per-field shape; this guards structure + size, not every leaf.
 */
function cleanSettings(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CrmError(400, 'bad_settings', 'Settings must be an object.');
  }
  const obj = raw as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (!keys.length) throw new CrmError(400, 'bad_settings', 'Settings cannot be empty.');
  for (const key of keys) {
    if (CATEGORIES.indexOf(key) < 0) throw new CrmError(400, 'bad_settings', `Unknown settings category ${key}.`);
    const section = obj[key];
    if (!section || typeof section !== 'object' || Array.isArray(section)) {
      throw new CrmError(400, 'bad_settings', `Settings.${key} must be an object.`);
    }
  }
  const json = JSON.stringify(obj);
  if (json.length > MAX_SETTINGS_BYTES) throw new CrmError(400, 'settings_too_large', 'Settings object is too large.');
  return obj;
}

export function isGymdeskSettingsPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'gymdesk-settings') return false;
  if (parts.length === 2) return method === 'GET' || method === 'PUT';
  if (parts.length === 3 && parts[2] === 'history') return method === 'GET';
  return false;
}

export async function handleGymdeskSettings(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: Sql;
  env: GymdeskSettingsEnv;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const enabled = gymdeskSettingsEnabled(input.env);

  // GET /v1/gymdesk-settings/history — recent saves for this location (who + when).
  if (input.method === 'GET' && input.parts.length === 3 && input.parts[2] === 'history') {
    const locationId = assertLocation(input.search.get('locationId'));
    let rows: Array<Record<string, any>> = [];
    try {
      rows = (await input.pool.query(
        `select changed_by, changed_at from gymdesk_settings_changes where location_id = $1 order by changed_at desc limit 50`,
        [locationId],
      )).rows;
    } catch (err) {
      rethrowDb(err);
    }
    const history = rows.map(r => ({ changedBy: r.changed_by || null, changedAt: r.changed_at }));
    return { status: 200, body: { locationId, history, enabled, charged: false as const } };
  }

  if (input.method === 'GET') {
    const locationId = assertLocation(input.search.get('locationId'));
    let row: Record<string, any> | undefined;
    try {
      row = (await input.pool.query(
        `select settings, updated_at, updated_by from gymdesk_settings where location_id = $1`,
        [locationId],
      )).rows[0];
    } catch (err) {
      rethrowDb(err);
    }
    return {
      status: 200,
      body: {
        locationId,
        settings: row ? row.settings : null,
        updatedAt: row ? row.updated_at : null,
        updatedBy: row ? (row.updated_by || null) : null,
        enabled, persisted: !!row, charged: false as const,
      },
    };
  }

  // PUT
  if (findCardPayload(input.body as unknown)) {
    throw new CrmError(400, 'card_not_allowed', 'Settings store no payment data.');
  }
  const locationId = assertLocation(input.body.locationId);
  const settings = cleanSettings(input.body.settings);

  if (!enabled) {
    return { status: 200, body: { locationId, settings, enabled: false as const, persisted: false as const, disabled: true as const, charged: false as const } };
  }

  const updatedBy = input.actor.email || null;
  const settingsJson = JSON.stringify(settings);
  try {
    await input.pool.query(
      `insert into gymdesk_settings (location_id, settings, updated_at, updated_by)
       values ($1, $2::jsonb, now(), $3)
       on conflict (location_id) do update set settings = excluded.settings, updated_at = now(), updated_by = excluded.updated_by`,
      [locationId, settingsJson, updatedBy],
    );
    // Append-only accountability trail: who saved what, when.
    await input.pool.query(
      `insert into gymdesk_settings_changes (location_id, changed_by, settings) values ($1, $2, $3::jsonb)`,
      [locationId, updatedBy, settingsJson],
    );
  } catch (err) {
    rethrowDb(err);
  }
  return { status: 200, body: { locationId, settings, updatedBy, enabled: true as const, persisted: true as const, charged: false as const } };
}
