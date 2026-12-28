/** Migration 270 and its undo, and the switch as staff get it. A local database, invented data. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { FEATURE_KEYS } from '../src/feature-flags.ts';
import { migrate } from '../src/migrate.ts';
import { handleWorkerRequest } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_staff_schedule_switch';
const SECRET = 'test-only-secret';
const UP = readFileSync(new URL('../migrations/270_staff_schedule.sql', import.meta.url), 'utf8');
const DOWN = readFileSync(new URL('../migrations/undo/270_staff_schedule.sql', import.meta.url), 'utf8');
let pool: pg.Pool;

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:${process.env.PGPORT || '5432'}/${NAME}` });
  await migrate(pool);
});
after(async () => { await pool.end(); });

const rows = async () => (await pool.query('select key, enabled from crm_feature_flags order by key')).rows;
const allowed = async () => String((await pool.query(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'crm_feature_flags_key_check'`)).rows[0].def).match(/'[a-z0-9_]+'/g)!.map(one => one.slice(1, -1)).sort();
async function flags(role: string, platformRole: string) {
  const token = await signToken({ role, platformRole, email: platformRole + '@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false } as never, SECRET);
  const res = await handleWorkerRequest(new Request('https://crm.test/v1/crm-flags', { headers: { authorization: 'Bearer ' + token } }),
    { AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1' } as never, undefined, { pool });
  assert.equal(res.status, 200);
  return (await res.json() as { flags: Record<string, boolean> }).flags;
}

test('the switch starts off, and every staff login is told so', async () => {
  assert.ok((FEATURE_KEYS as readonly string[]).includes('staff_schedule'));
  assert.equal((await rows()).find(row => row.key === 'staff_schedule').enabled, false);
  assert.equal((await flags('admin', 'owner')).staff_schedule, false);
  await pool.query(`update crm_feature_flags set enabled = true where key = 'staff_schedule'`);
  for (const [role, platform] of [['admin', 'owner'], ['staff', 'school_lead'], ['staff', 'front_desk']]) assert.equal((await flags(role, platform)).staff_schedule, true, platform);
});

test('270 again changes nothing, and keeps a name another file added', async () => {
  await pool.query(`alter table crm_feature_flags drop constraint crm_feature_flags_key_check`);
  await pool.query(`alter table crm_feature_flags add constraint crm_feature_flags_key_check check (key in (${[...await rows().then(all => all.map(row => row.key)), 'some_other_switch'].map(key => `'${key}'`).join(', ')}))`);
  const before = await rows();
  await pool.query(UP);
  await pool.query(UP);
  assert.deepEqual(await rows(), before, 'it stays on when it was on');
  assert.ok((await allowed()).includes('some_other_switch'));
  await assert.rejects(pool.query(`insert into crm_feature_flags (key, enabled, note) values ('not_a_switch', false, 'x')`), /crm_feature_flags_key_check/);
});

test('undo takes only this switch away, twice is fine, and 270 can come back', async () => {
  const names = await allowed();
  const before = await rows();
  await pool.query(DOWN);
  await pool.query(DOWN);
  assert.deepEqual(await rows(), before.filter(row => row.key !== 'staff_schedule'));
  assert.deepEqual(await allowed(), names.filter(name => name !== 'staff_schedule'));
  assert.equal((await flags('admin', 'owner')).staff_schedule, false, 'the Worker answers off when the row is gone');
  await pool.query(UP);
  assert.equal((await rows()).find(row => row.key === 'staff_schedule').enabled, false);
});
