/**
 * GymDesk roster migration importer — the cutover tool that brings a GymDesk export
 * (families + members) into the CRM, idempotently, so the switch is a day-one, accurate
 * move instead of a cold start.
 *
 *   POST /v1/import/gymdesk   — admin only.
 *     { dryRun: true }  → PREVIEW: what would be created/updated. Runs ungated, writes
 *                          nothing. Use it to review a GymDesk export before importing.
 *     (gated import)    → with GYMDESK_IMPORT_ENABLED on, upserts families + members and
 *                          records a GymDesk→CRM mapping in external_ids so a re-run
 *                          UPDATES rather than duplicates. Gated OFF ⇒ { disabled }.
 *
 * Idempotency: each family/member carries its GymDesk id; a row already mapped in
 * external_ids (system 'gymdesk') is updated, a new one is created. Nothing here charges,
 * sends, or touches billing — it only migrates roster records. Response is charged:false.
 * (Ranks, attendance, notes and products are a later import; this is the roster core.)
 */
import { CrmError } from './errors.ts';
import { rethrowDb, type SqlPool } from './query.ts';
import { type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { findCardPayload } from './card-guard.ts';

export type GymdeskImportEnv = { GYMDESK_IMPORT_ENABLED?: string };

export function gymdeskImportEnabled(env: GymdeskImportEnv | undefined): boolean {
  return env?.GYMDESK_IMPORT_ENABLED === '1';
}

export function isGymdeskImportPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'import' && parts[2] === 'gymdesk' && parts.length === 3;
}

export type NormFamily = { gymdeskId: string; name: string | null };
export type NormMember = {
  gymdeskId: string; familyGymdeskId: string | null;
  firstName: string; lastName: string; preferredName: string | null;
  birthDate: string | null; locationId: string; status: string;
};
export type NormalizedRoster = { families: NormFamily[]; members: NormMember[] };

const MEMBER_STATUSES = new Set(['trial', 'active', 'hold', 'cancelled', 'inactive']);
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function str(v: unknown, max: number): string {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}
function cleanId(v: unknown, label: string): string {
  const s = str(v, 64);
  if (!ID_RE.test(s)) throw new CrmError(400, 'bad_id', `${label} is not a valid GymDesk id.`);
  return s;
}
function cleanDate(v: unknown): string | null {
  const s = str(v, 10);
  if (!s) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(new Date(s + 'T00:00:00Z').getTime())) {
    throw new CrmError(400, 'bad_date', 'A birth date must be yyyy-mm-dd.');
  }
  return s;
}

/** Validate + normalize a GymDesk roster export. Pure — no DB. */
export function normalizeGymdeskRoster(payload: unknown): NormalizedRoster {
  if (findCardPayload(payload)) throw new CrmError(400, 'card_not_allowed', 'A roster import carries no card data.');
  const p = (payload && typeof payload === 'object') ? payload as Record<string, unknown> : {};
  const famIn = Array.isArray(p.families) ? p.families : [];
  const memIn = Array.isArray(p.members) ? p.members : [];
  if (famIn.length > 20000 || memIn.length > 20000) throw new CrmError(400, 'too_large', 'Import batch is too large; split it.');

  const families: NormFamily[] = [];
  const famIds = new Set<string>();
  for (const raw of famIn) {
    const r = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
    const id = cleanId(r.gymdeskId ?? r.id, 'A family id');
    if (famIds.has(id)) throw new CrmError(400, 'dup_family', `Duplicate family id ${id}.`);
    famIds.add(id);
    families.push({ gymdeskId: id, name: str(r.name ?? r.displayName, 120) || null });
  }

  const members: NormMember[] = [];
  const memIds = new Set<string>();
  for (const raw of memIn) {
    const r = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
    const id = cleanId(r.gymdeskId ?? r.id, 'A member id');
    if (memIds.has(id)) throw new CrmError(400, 'dup_member', `Duplicate member id ${id}.`);
    memIds.add(id);
    const firstName = str(r.firstName ?? r.first_name, 80);
    const lastName = str(r.lastName ?? r.last_name, 80);
    if (!firstName && !lastName) throw new CrmError(400, 'no_name', `Member ${id} has no name.`);
    const locationId = str(r.locationId ?? r.location ?? r.school, 40);
    if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', `Member ${id} has an unknown school.`);
    const statusRaw = str(r.status, 20).toLowerCase();
    const status = MEMBER_STATUSES.has(statusRaw) ? statusRaw : 'active';
    const famRef = r.familyGymdeskId ?? r.familyId ?? r.family_id;
    const familyGymdeskId = famRef == null || str(famRef, 64) === '' ? null : cleanId(famRef, 'A member family id');
    members.push({
      gymdeskId: id, familyGymdeskId,
      firstName: firstName || lastName, lastName: lastName || firstName,
      preferredName: str(r.preferredName ?? r.preferred_name, 80) || null,
      birthDate: cleanDate(r.birthDate ?? r.birth_date ?? r.dob),
      locationId, status,
    });
  }
  // Every referenced family must be present in the families list.
  for (const m of members) {
    if (m.familyGymdeskId && !famIds.has(m.familyGymdeskId)) {
      throw new CrmError(400, 'missing_family', `Member ${m.gymdeskId} references family ${m.familyGymdeskId}, which is not in the import.`);
    }
  }
  return { families, members };
}

async function mappedId(pool: SqlPool, entityType: string, gymdeskId: string): Promise<string | null> {
  const row = (await pool.query(
    `select entity_id from external_ids where system = 'gymdesk' and entity_type = $1 and value = $2`,
    [entityType, gymdeskId],
  )).rows[0];
  return row ? String(row.entity_id) : null;
}

export async function handleGymdeskImport(input: {
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: GymdeskImportEnv;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  // Roster migration is an admin, whole-org operation.
  if (input.actor.role !== 'admin') throw new CrmError(403, 'forbidden', 'Admin only.');
  const enabled = gymdeskImportEnabled(input.env);
  const dryRun = input.body.dryRun === true || input.body.dryRun === 'true';

  const roster = normalizeGymdeskRoster(input.body);

  // PREVIEW: figure out which rows already exist (so we report create vs update). This is a
  // read; it writes nothing and runs whether or not the gate is on.
  let famExisting = 0, memExisting = 0;
  try {
    for (const f of roster.families) if (await mappedId(input.pool, 'family', f.gymdeskId)) famExisting += 1;
    for (const m of roster.members) if (await mappedId(input.pool, 'member', m.gymdeskId)) memExisting += 1;
  } catch (err) {
    rethrowDb(err);
  }
  const preview = {
    families: { total: roster.families.length, create: roster.families.length - famExisting, update: famExisting },
    members: { total: roster.members.length, create: roster.members.length - memExisting, update: memExisting },
  };

  if (dryRun) {
    return { status: 200, body: { dryRun: true as const, preview, enabled, persisted: false as const, charged: false as const } };
  }
  if (!enabled) {
    return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, preview, charged: false as const } };
  }

  // Real import, in one transaction. Families first (members reference them). Idempotent via
  // external_ids: an already-mapped row is updated; a new one is inserted + mapped.
  const client = await input.pool.connect();
  const famCrmId = new Map<string, string>();
  let famCreated = 0, famUpdated = 0, memCreated = 0, memUpdated = 0;
  try {
    await client.query('begin');
    for (const f of roster.families) {
      const existing = await mappedId(client as unknown as SqlPool, 'family', f.gymdeskId);
      if (existing) {
        await client.query(`update families set display_name = coalesce($2, display_name) where id = $1`, [existing, f.name]);
        famCrmId.set(f.gymdeskId, existing); famUpdated += 1;
      } else {
        const id = String((await client.query(`insert into families (display_name) values ($1) returning id`, [f.name])).rows[0].id);
        await client.query(`insert into external_ids (entity_type, entity_id, system, value) values ('family', $1, 'gymdesk', $2)`, [id, f.gymdeskId]);
        famCrmId.set(f.gymdeskId, id); famCreated += 1;
      }
    }
    for (const m of roster.members) {
      const familyId = m.familyGymdeskId ? (famCrmId.get(m.familyGymdeskId) ?? null) : null;
      const existing = await mappedId(client as unknown as SqlPool, 'member', m.gymdeskId);
      if (existing) {
        await client.query(
          `update members set first_name = $2, last_name = $3, preferred_name = $4, birth_date = $5,
                 location_id = $6, status = case when status = 'cancelled' then status else $7::member_status end, family_id = coalesce($8, family_id)
             where id = $1`,
          [existing, m.firstName, m.lastName, m.preferredName, m.birthDate, m.locationId, m.status, familyId],
        );
        memUpdated += 1;
      } else {
        const id = String((await client.query(
          `insert into members (family_id, location_id, first_name, last_name, preferred_name, birth_date, status)
           values ($1, $2, $3, $4, $5, $6, $7::member_status) returning id`,
          [familyId, m.locationId, m.firstName, m.lastName, m.preferredName, m.birthDate, m.status],
        )).rows[0].id);
        await client.query(`insert into external_ids (entity_type, entity_id, system, value) values ('member', $1, 'gymdesk', $2)`, [id, m.gymdeskId]);
        memCreated += 1;
      }
    }
    await client.query('commit');
  } catch (err) {
    try { await client.query('rollback'); } catch { /* keep original */ }
    rethrowDb(err);
  } finally {
    client.release?.();
  }

  return {
    status: 201,
    body: {
      enabled: true as const, persisted: true as const,
      families: { created: famCreated, updated: famUpdated },
      members: { created: memCreated, updated: memUpdated },
      charged: false as const,
    },
  };
}
