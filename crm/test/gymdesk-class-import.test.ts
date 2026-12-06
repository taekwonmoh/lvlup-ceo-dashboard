/**
 * GymDesk class-schedule importer (src/gymdesk-class-import.ts). The normalizer is pure;
 * the handler is DB-free via a stateful mock pool (with external_ids for idempotency).
 * Proves: validation (program/weekday/time/duration/capacity, card-guard); admin-only;
 * dryRun previews create-vs-update ungated; the GYMDESK_IMPORT_ENABLED gate; a real import
 * creates class_templates + external_ids and a re-run UPDATES; charged:false.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import { normalizeClassSchedule, handleGymdeskClassImport, isGymdeskClassImportPath } from '../src/gymdesk-class-import.ts';

const root = dirname(fileURLToPath(import.meta.url));

function actor(role: Actor['role']): Actor {
  return { role, email: role + '@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

const PAYLOAD = {
  classes: [
    { gymdeskId: 'cls-1', locationId: 'waunakee', program: 'taekwondo', title: 'Little Tigers', weekday: 'monday', startLocal: '16:30', durationMin: 45, capacity: 20 },
    { gymdeskId: 'cls-2', locationId: 'verona', program: 'tigers', title: 'Tigers AM', weekday: 6, startLocal: '9:00', durationMin: 30, capacity: 12 },
  ],
};

function pool() {
  const classes: Record<string, any>[] = [];
  const ext: Record<string, any>[] = [];
  let seq = 0;
  const uid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const run = async (sql: string, params: unknown[] = []) => {
    if (/begin|commit|rollback/i.test(sql)) return { rows: [], rowCount: 0 };
    if (/select entity_id from external_ids/i.test(sql)) { const r = ext.find(e => e.value === params[0]); return { rows: r ? [{ entity_id: r.entity_id }] : [], rowCount: r ? 1 : 0 }; }
    if (/^\s*insert into class_templates/i.test(sql)) { const id = uid(); classes.push({ id, title: params[2] }); return { rows: [{ id }], rowCount: 1 }; }
    if (/^\s*update class_templates/i.test(sql)) { return { rows: [], rowCount: 1 }; }
    if (/^\s*insert into external_ids/i.test(sql)) { ext.push({ entity_type: 'class', entity_id: params[0], value: params[1] }); return { rows: [], rowCount: 1 }; }
    return { rows: [], rowCount: 0 };
  };
  const api: any = { _classes: classes, _ext: ext, query: run, connect: async () => ({ query: run, release() {} }) };
  return api as SqlPool & { _classes: any[]; _ext: any[] };
}

test('path helper', () => {
  assert.equal(isGymdeskClassImportPath('POST', ['v1', 'import', 'gymdesk', 'classes']), true);
  assert.equal(isGymdeskClassImportPath('POST', ['v1', 'import', 'gymdesk']), false);
});

test('normalizer validates + maps weekday names and times', () => {
  const c = normalizeClassSchedule(PAYLOAD);
  assert.equal(c.length, 2);
  assert.equal(c[0].weekday, 1);        // monday
  assert.equal(c[0].startLocal, '16:30:00');
  assert.equal(c[1].weekday, 6);        // numeric Saturday
  assert.equal(c[1].startLocal, '09:00:00');
});

test('normalizer rejects bad program/weekday/time/duration + a card payload', () => {
  assert.throws(() => normalizeClassSchedule({ classes: [{ gymdeskId: 'a', locationId: 'waunakee', program: 'karate', title: 'X', weekday: 1, startLocal: '10:00', durationMin: 30 }] }), (e: unknown) => e instanceof CrmError && e.code === 'bad_program');
  assert.throws(() => normalizeClassSchedule({ classes: [{ gymdeskId: 'a', locationId: 'waunakee', program: 'tigers', title: 'X', weekday: 9, startLocal: '10:00', durationMin: 30 }] }), (e: unknown) => e instanceof CrmError && e.code === 'bad_weekday');
  assert.throws(() => normalizeClassSchedule({ classes: [{ gymdeskId: 'a', locationId: 'waunakee', program: 'tigers', title: 'X', weekday: 1, startLocal: '99:00', durationMin: 30 }] }), (e: unknown) => e instanceof CrmError && e.code === 'bad_time');
  assert.throws(() => normalizeClassSchedule({ classes: [{ gymdeskId: 'a', locationId: 'waunakee', program: 'tigers', title: 'X', weekday: 1, startLocal: '10:00', durationMin: 0 }] }), (e: unknown) => e instanceof CrmError && e.code === 'bad_duration');
  const testCard = '4111' + '1111' + '1111' + '1111';
  assert.throws(() => normalizeClassSchedule({ classes: [{ gymdeskId: 'a', locationId: 'waunakee', program: 'tigers', title: testCard, weekday: 1, startLocal: '10:00', durationMin: 30 }] }), (e: unknown) => e instanceof CrmError && e.status === 400);
});

test('non-admin refused', async () => {
  await assert.rejects(
    () => handleGymdeskClassImport({ actor: actor('staff'), body: PAYLOAD, pool: pool(), env: { GYMDESK_IMPORT_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('dryRun previews without writing; gated off disabled; enabled imports + re-run updates', async () => {
  const p = pool() as any;
  const dry = await handleGymdeskClassImport({ actor: actor('admin'), body: { ...PAYLOAD, dryRun: true }, pool: p, env: { GYMDESK_IMPORT_ENABLED: '0' } });
  assert.equal((dry.body as any).preview.classes.create, 2);
  assert.equal(p._classes.length, 0);

  const off = await handleGymdeskClassImport({ actor: actor('admin'), body: PAYLOAD, pool: p, env: { GYMDESK_IMPORT_ENABLED: '0' } });
  assert.equal((off.body as any).disabled, true);
  assert.equal(p._classes.length, 0);

  const on = await handleGymdeskClassImport({ actor: actor('admin'), body: PAYLOAD, pool: p, env: { GYMDESK_IMPORT_ENABLED: '1' } });
  assert.equal((on.body as any).classes.created, 2);
  assert.equal((on.body as any).charged, false);
  assert.equal(p._classes.length, 2);

  const rerun = await handleGymdeskClassImport({ actor: actor('admin'), body: PAYLOAD, pool: p, env: { GYMDESK_IMPORT_ENABLED: '1' } });
  assert.equal((rerun.body as any).classes.created, 0);
  assert.equal((rerun.body as any).classes.updated, 2);
  assert.equal(p._classes.length, 2); // no duplicates
});

test('admin UI previews class imports', () => {
  const js = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  assert.match(js, /\/v1\/import\/gymdesk\/classes/);
  assert.match(js, /act === 'gd-preview-classes'/);
});
