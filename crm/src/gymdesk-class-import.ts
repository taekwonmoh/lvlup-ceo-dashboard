/**
 * GymDesk class-schedule importer — bring the weekly class schedule over so the member app
 * has classes to book. Each row becomes a class_template (location, program, day, time,
 * length, capacity); the booking/attendance stack already runs off those. Idempotent via
 * external_ids (system 'gymdesk', entity_type 'class'): a re-run UPDATES, never duplicates.
 *
 *   POST /v1/import/gymdesk/classes   — admin only.
 *     { dryRun: true } → PREVIEW (reads, writes nothing).
 *     (gated import)   → with GYMDESK_IMPORT_ENABLED on, upserts class_templates.
 *
 * Reuses the roster importer's gate (GYMDESK_IMPORT_ENABLED). Nothing here charges, sends,
 * or books anyone — it migrates the schedule only. Response is charged:false.
 */
import { CrmError } from './errors.ts';
import { rethrowDb, type SqlPool } from './query.ts';
import { type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { findCardPayload } from './card-guard.ts';
import { gymdeskImportEnabled, type GymdeskImportEnv } from './gymdesk-import.ts';

export function isGymdeskClassImportPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'import' && parts[2] === 'gymdesk' && parts[3] === 'classes' && parts.length === 4;
}

const PROGRAMS = new Set(['taekwondo', 'mini_tigers', 'tigers', 'leadership', 'goninja']);
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const WEEKDAYS: Record<string, number> = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6, sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

export type NormClass = {
  gymdeskId: string; locationId: string; program: string; title: string;
  weekday: number; startLocal: string; durationMin: number; capacity: number; active: boolean;
};

function str(v: unknown, max: number): string {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}
function cleanId(v: unknown): string {
  const s = str(v, 64);
  if (!ID_RE.test(s)) throw new CrmError(400, 'bad_id', 'A class id is not a valid GymDesk id.');
  return s;
}
function cleanWeekday(v: unknown): number {
  const s = str(v, 12).toLowerCase();
  if (s in WEEKDAYS) return WEEKDAYS[s];
  const n = Math.round(Number(s));
  if (Number.isInteger(n) && n >= 0 && n <= 6) return n;
  throw new CrmError(400, 'bad_weekday', 'A class weekday must be 0–6 or a day name.');
}
function cleanTime(v: unknown): string {
  const s = str(v, 8);
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new CrmError(400, 'bad_time', 'A class time must be HH:MM.');
  return `${m[1].padStart(2, '0')}:${m[2]}:${m[3] || '00'}`;
}

/** Validate + normalize a GymDesk class-schedule export. Pure — no DB. */
export function normalizeClassSchedule(payload: unknown): NormClass[] {
  if (findCardPayload(payload)) throw new CrmError(400, 'card_not_allowed', 'A schedule import carries no card data.');
  const p = (payload && typeof payload === 'object') ? payload as Record<string, unknown> : {};
  const list = Array.isArray(p.classes) ? p.classes : [];
  if (list.length > 5000) throw new CrmError(400, 'too_large', 'Import batch is too large; split it.');
  const out: NormClass[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const r = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
    const id = cleanId(r.gymdeskId ?? r.id);
    if (seen.has(id)) throw new CrmError(400, 'dup_class', `Duplicate class id ${id}.`);
    seen.add(id);
    const locationId = str(r.locationId ?? r.location ?? r.school, 40);
    if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', `Class ${id} has an unknown school.`);
    const program = str(r.program ?? r.programCode, 40).toLowerCase();
    if (!PROGRAMS.has(program)) throw new CrmError(400, 'bad_program', `Class ${id} has an unknown program.`);
    const title = str(r.title ?? r.name, 120);
    if (!title) throw new CrmError(400, 'no_title', `Class ${id} has no title.`);
    const durationMin = Math.round(Number(r.durationMin ?? r.duration_min ?? r.duration));
    if (!Number.isInteger(durationMin) || durationMin < 1 || durationMin > 480) throw new CrmError(400, 'bad_duration', `Class ${id} has an invalid length.`);
    const capacity = Math.round(Number(r.capacity ?? 20));
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 500) throw new CrmError(400, 'bad_capacity', `Class ${id} has an invalid capacity.`);
    out.push({
      gymdeskId: id, locationId, program, title,
      weekday: cleanWeekday(r.weekday ?? r.day),
      startLocal: cleanTime(r.startLocal ?? r.start_local ?? r.start ?? r.time),
      durationMin, capacity, active: r.active !== false,
    });
  }
  return out;
}

async function mappedId(pool: SqlPool, gymdeskId: string): Promise<string | null> {
  const row = (await pool.query(`select entity_id from external_ids where system = 'gymdesk' and entity_type = 'class' and value = $1`, [gymdeskId])).rows[0];
  return row ? String(row.entity_id) : null;
}

export async function handleGymdeskClassImport(input: {
  actor: Actor | null; body: Record<string, unknown>; pool: SqlPool; env: GymdeskImportEnv;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (input.actor.role !== 'admin') throw new CrmError(403, 'forbidden', 'Admin only.');
  const enabled = gymdeskImportEnabled(input.env);
  const dryRun = input.body.dryRun === true || input.body.dryRun === 'true';
  const classes = normalizeClassSchedule(input.body);

  let existing = 0;
  try { for (const c of classes) if (await mappedId(input.pool, c.gymdeskId)) existing += 1; } catch (err) { rethrowDb(err); }
  const preview = { classes: { total: classes.length, create: classes.length - existing, update: existing } };

  if (dryRun) return { status: 200, body: { dryRun: true as const, preview, enabled, persisted: false as const, charged: false as const } };
  if (!enabled) return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, preview, charged: false as const } };

  const client = await input.pool.connect();
  let created = 0, updated = 0;
  try {
    await client.query('begin');
    for (const c of classes) {
      const found = await mappedId(client as unknown as SqlPool, c.gymdeskId);
      if (found) {
        // A class staff changed here keeps their version.
        const saved = await client.query(
          `update class_templates set location_id=$2, program=$3::program_code, title=$4, weekday=$5, start_local=$6::time, duration_min=$7, capacity=$8, active=$9 where id=$1 and desk_edited_at is null`,
          [found, c.locationId, c.program, c.title, c.weekday, c.startLocal, c.durationMin, c.capacity, c.active],
        );
        updated += saved.rowCount || 0;
      } else {
        const id = String((await client.query(
          `insert into class_templates (location_id, program, title, weekday, start_local, duration_min, capacity, active)
           values ($1, $2::program_code, $3, $4, $5::time, $6, $7, $8) returning id`,
          [c.locationId, c.program, c.title, c.weekday, c.startLocal, c.durationMin, c.capacity, c.active],
        )).rows[0].id);
        await client.query(`insert into external_ids (entity_type, entity_id, system, value) values ('class', $1, 'gymdesk', $2)`, [id, c.gymdeskId]);
        created += 1;
      }
    }
    await client.query('commit');
  } catch (err) {
    try { await client.query('rollback'); } catch { /* keep original */ }
    rethrowDb(err);
  } finally {
    client.release?.();
  }
  return { status: 201, body: { enabled: true as const, persisted: true as const, classes: { created, updated }, charged: false as const } };
}
