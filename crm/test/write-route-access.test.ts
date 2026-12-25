/**
 * Who can reach every money and settings write, through the real router and a real database
 * (never :5432): each job, with and without its switches. Then a "view as family" link on the
 * same list. A refused call must change no row and reach no card network.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { presetAccess, type AccessPreset } from '../src/staff-access.ts';
import { call, closeDesk, gateway, login, MEMBER, openDesk, owner, parent, pool } from './money-desk.ts';
import { WRITES, type Least } from './write-routes.ts';

before(() => openDesk('crm_write_route_access'));
after(closeDesk);

const JOBS: Array<[name: string, preset: AccessPreset, claims: Record<string, unknown>, may: Least[]]> = [
  ['owner', 'owner', { role: 'admin', locationIds: [], canFinance: true, platformRole: 'owner' }, ['owner', 'manager', 'desk', 'desk with switches']],
  ['manager', 'manager', { canFinance: true, platformRole: 'school_lead' }, ['manager', 'desk', 'desk with switches']],
  ['front desk', 'front_desk', { platformRole: 'front_desk' }, ['desk']],
  ['instructor', 'instructor', { platformRole: 'coach' }, []],
];

async function rows() {
  const tables = (await pool.query(`select quote_ident(tablename) as t from pg_tables where schemaname = 'public' and tablename <> 'view_as_sessions' order by 1`)).rows;
  const counts = await pool.query(tables.map(({ t }) => `select '${t}' as t, md5(coalesce(string_agg(x::text, '|' order by x::text), '')) as v from ${t} x`).join(' union all '));
  return Object.fromEntries(counts.rows.map(row => [row.t, row.v]));
}

test('each job reaches the same money and settings routes with switches and without', async () => {
  const start = await rows();
  const wrong: string[] = [];
  const check = async (name: string, token: string, may: (least: Least) => boolean) => {
    for (const [least, method, path, body] of WRITES) {
      // Only the refusals run against the untouched database. What gets in is checked below.
      if (may(least)) continue;
      const res = await call(token, method, path, body || {});
      if (res.status !== 403 && res.status !== 404) wrong.push(`${name} got ${res.status} from ${method} ${path}`);
      if (res.status === 404 && !(name === 'parent' && path.endsWith('/credits'))) wrong.push(`${name} got past the door of ${method} ${path}`);
    }
  };
  for (const [name, preset, claims, may] of JOBS) {
    await check(name, login({ email: 'job@example.test', ...claims }), least => may.includes(least));
    await check(`${name} with switches`, login({ email: 'job@example.test', ...claims, access: presetAccess(preset) }), least => may.includes(least) || (least === 'desk with switches' && preset === 'front_desk'));
  }
  await check('parent', parent, () => false);
  assert.deepEqual(wrong, []);
  assert.deepEqual(await rows(), start, 'a refused call writes nothing');
  assert.equal(gateway.sent.length, 0);
});

test('nobody is refused what their job covers', async () => {
  const wrong: string[] = [];
  for (const [name, preset, claims, may] of JOBS) {
    for (const switches of [false, true]) {
      const token = login({ email: 'job@example.test', ...claims, ...(switches ? { access: presetAccess(preset) } : {}) });
      for (const [least, method, path, body] of WRITES) {
        if (!may.includes(least) && !(switches && least === 'desk with switches' && preset === 'front_desk')) continue;
        const res = await call(token, method, path, body || {});
        // The test sends too little to do anything, so most answer 400 or 404. 401, 403, and 500 are the wrong answers.
        if ([401, 403, 500].includes(res.status)) wrong.push(`${name}${switches ? ' with switches' : ''} got ${res.status} from ${method} ${path}`);
      }
    }
  }
  assert.deepEqual(wrong, []);
  assert.equal(gateway.sent.length, 0);
});

test('a view-as-family link is refused on every one of them', async () => {
  const link = await call(owner, 'POST', '/v1/desk/view-as', { memberId: MEMBER });
  const token = 'Bearer ' + String((link.body as any).url).split('#viewas=')[1];
  const start = await rows();
  for (const [, method, path, body] of WRITES) {
    const res = await call(token, method, path, body || {});
    assert.deepEqual([res.status, (res.body as any).error.code], [403, 'view_only'], `${method} ${path}`);
  }
  assert.deepEqual(await rows(), start);
});
