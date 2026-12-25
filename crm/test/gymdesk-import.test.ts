/**
 * GymDesk roster migration importer (src/gymdesk-import.ts). The normalizer is pure; the
 * handler is DB-free via a stateful mock pool (with external_ids so idempotency works).
 * Proves: the normalizer validates + rejects malformed rosters and card payloads; dryRun
 * previews create-vs-update without writing and ungated; the GYMDESK_IMPORT_ENABLED gate
 * (off ⇒ disabled, nothing written); a real import creates families + members + external_
 * ids and a RE-RUN updates instead of duplicating; admin-only; charged:false throughout.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import { normalizeGymdeskRoster, handleGymdeskImport, isGymdeskImportPath, gymdeskImportEnabled } from '../src/gymdesk-import.ts';

function actor(role: Actor['role']): Actor {
  return { role, email: role + '@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

function pool() {
  const families: Record<string, any>[] = [];
  const members: Record<string, any>[] = [];
  const ext: Record<string, any>[] = []; // {entity_type, entity_id, system, value}
  let seq = 0;
  const uid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const run = async (sql: string, params: unknown[] = []) => {
    if (/begin|commit|rollback/i.test(sql)) return { rows: [], rowCount: 0 };
    if (/select entity_id from external_ids/i.test(sql)) {
      const [type, value] = params as any[];
      const r = ext.find(e => e.entity_type === type && e.system === 'gymdesk' && e.value === value);
      return { rows: r ? [{ entity_id: r.entity_id }] : [], rowCount: r ? 1 : 0 };
    }
    if (/^\s*insert into families/i.test(sql)) { const id = uid(); families.push({ id, display_name: params[0] }); return { rows: [{ id }], rowCount: 1 }; }
    if (/^\s*update families/i.test(sql)) { const f = families.find(x => x.id === params[0]); if (f && params[1] != null) f.display_name = params[1]; return { rows: [], rowCount: 1 }; }
    if (/^\s*insert into members/i.test(sql)) { const id = uid(); members.push({ id, family_id: params[0], location_id: params[1], first_name: params[2], last_name: params[3], status: params[6] }); return { rows: [{ id }], rowCount: 1 }; }
    if (/^\s*update members/i.test(sql)) { const m = members.find(x => x.id === params[0]); if (m) { m.first_name = params[1]; m.location_id = params[5]; } return { rows: [], rowCount: 1 }; }
    if (/^\s*insert into external_ids/i.test(sql)) { const et = (sql.match(/values \('(family|member)'/) || [])[1] || '?'; ext.push({ entity_type: et, entity_id: params[0], system: 'gymdesk', value: params[1] }); return { rows: [], rowCount: 1 }; }
    return { rows: [], rowCount: 0 };
  };
  const api: any = { _families: families, _members: members, _ext: ext, query: run, connect: async () => ({ query: run, release() {} }) };
  return api as SqlPool & { _families: any[]; _members: any[]; _ext: any[] };
}

const ROSTER = {
  families: [{ gymdeskId: 'g-fam-1', name: 'Nguyen' }],
  members: [
    { gymdeskId: 'g-mem-1', familyGymdeskId: 'g-fam-1', firstName: 'Riley', lastName: 'Nguyen', locationId: 'waunakee', status: 'active', birthDate: '2016-05-01' },
    { gymdeskId: 'g-mem-2', firstName: 'Solo', lastName: 'Member', locationId: 'verona' },
  ],
};

test('path + flag helpers', () => {
  assert.equal(isGymdeskImportPath('POST', ['v1', 'import', 'gymdesk']), true);
  assert.equal(gymdeskImportEnabled({ GYMDESK_IMPORT_ENABLED: '1' }), true);
});

test('normalizer validates and maps a roster', () => {
  const r = normalizeGymdeskRoster(ROSTER);
  assert.equal(r.families.length, 1);
  assert.equal(r.members.length, 2);
  assert.equal(r.members[0].birthDate, '2016-05-01');
  assert.equal(r.members[0].status, 'active');
});

test('normalizer rejects malformed rosters + a card payload', () => {
  assert.throws(() => normalizeGymdeskRoster({ members: [{ gymdeskId: 'a', firstName: 'X', locationId: 'nope' }] }), (e: unknown) => e instanceof CrmError && e.code === 'bad_location');
  assert.throws(() => normalizeGymdeskRoster({ members: [{ gymdeskId: 'a', locationId: 'waunakee' }] }), (e: unknown) => e instanceof CrmError && e.code === 'no_name');
  assert.throws(() => normalizeGymdeskRoster({ members: [{ gymdeskId: 'a', firstName: 'X', locationId: 'waunakee', familyGymdeskId: 'ghost' }] }), (e: unknown) => e instanceof CrmError && e.code === 'missing_family');
  const testCard = '4111' + '1111' + '1111' + '1111';
  assert.throws(() => normalizeGymdeskRoster({ families: [{ gymdeskId: 'a', name: testCard }] }), (e: unknown) => e instanceof CrmError && e.status === 400);
});

test('non-admin refused', async () => {
  await assert.rejects(
    () => handleGymdeskImport({ actor: actor('staff'), body: ROSTER, pool: pool(), env: { GYMDESK_IMPORT_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('dryRun previews create/update without writing, ungated', async () => {
  const p = pool() as any;
  const res = await handleGymdeskImport({ actor: actor('admin'), body: { ...ROSTER, dryRun: true }, pool: p, env: { GYMDESK_IMPORT_ENABLED: '0' } });
  const b = res.body as any;
  assert.equal(b.dryRun, true);
  assert.equal(b.preview.families.create, 1);
  assert.equal(b.preview.members.create, 2);
  assert.equal(b.charged, false);
  assert.equal(p._families.length, 0);
});

test('gated off: disabled, nothing written', async () => {
  const p = pool() as any;
  const res = await handleGymdeskImport({ actor: actor('admin'), body: ROSTER, pool: p, env: { GYMDESK_IMPORT_ENABLED: '0' } });
  assert.equal((res.body as any).disabled, true);
  assert.equal(p._members.length, 0);
});

test('enabled: imports families + members + mappings; a re-run updates, not duplicates', async () => {
  const p = pool() as any;
  const first = await handleGymdeskImport({ actor: actor('admin'), body: ROSTER, pool: p, env: { GYMDESK_IMPORT_ENABLED: '1' } });
  const b1 = first.body as any;
  assert.equal(b1.families.created, 1);
  assert.equal(b1.members.created, 2);
  assert.equal(b1.charged, false);
  assert.equal(p._members.length, 2);
  assert.equal(p._ext.filter((e: any) => e.entity_type === 'member').length, 2);
  // Member 1 got the imported family.
  assert.ok(p._members[0].family_id);

  // Re-run the SAME roster → updates, no new rows.
  const second = await handleGymdeskImport({ actor: actor('admin'), body: ROSTER, pool: p, env: { GYMDESK_IMPORT_ENABLED: '1' } });
  const b2 = second.body as any;
  assert.equal(b2.families.created, 0);
  assert.equal(b2.families.updated, 1);
  assert.equal(b2.members.created, 0);
  assert.equal(b2.members.updated, 2);
  assert.equal(p._members.length, 2); // no duplicates
});

test('admin UI exposes a GymDesk import tab with a dry-run preview', async () => {
  const { readFileSync } = await import('node:fs');
  const { dirname, join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = dirname(fileURLToPath(import.meta.url));
  const js = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  assert.match(js, /adminImportTab\(\)/);
  assert.match(js, /\/v1\/import\/gymdesk/);
  assert.match(js, /parsed\.dryRun = true/);
  assert.match(js, /act === 'gd-preview'/);
  assert.match(js, /The import itself is not run from this page/);
});
