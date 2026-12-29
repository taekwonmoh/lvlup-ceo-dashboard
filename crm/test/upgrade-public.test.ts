/**
 * GET /v1/public/upgrade-terms: three yes or no answers and nothing else. No database is needed:
 * the reader gets a pretend one. Invented data only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handleUpgradePublic, isUpgradePublicPath } from '../src/upgrade-public.ts';

const OFF = { publicTerms: false, leadApproval: false, stepDown: false };
const SOURCE = readFileSync(new URL('../src/upgrade-public.ts', import.meta.url), 'utf8');

/** A pretend crm_feature_flags table. It answers only the keys that were asked for, as the real one does. */
function flags(rows: Array<{ key: string; enabled: unknown }>) {
  const asked: Array<{ sql: string; params: unknown[] }> = [];
  return {
    asked,
    query: async (sql: string, params: unknown[] = []) => {
      asked.push({ sql, params });
      const keys = (params[0] as string[]) || [];
      const found = rows.filter(row => keys.includes(row.key));
      return { rows: found as Array<Record<string, unknown>>, rowCount: found.length };
    },
  };
}

test('only GET /v1/public/upgrade-terms is this route', () => {
  assert.equal(isUpgradePublicPath('GET', ['v1', 'public', 'upgrade-terms']), true);
  for (const [method, parts] of [
    ['POST', ['v1', 'public', 'upgrade-terms']], ['PUT', ['v1', 'public', 'upgrade-terms']], ['DELETE', ['v1', 'public', 'upgrade-terms']], ['get', ['v1', 'public', 'upgrade-terms']],
    ['GET', ['v1', 'public', 'upgrade-terms', 'x']], ['GET', ['v1', 'public']], ['GET', ['v1', 'upgrade-terms']], ['GET', ['v2', 'public', 'upgrade-terms']],
    ['GET', ['v1', 'public', 'upgrade_terms']], ['GET', ['v1', 'me', 'upgrade']], ['GET', []],
  ] as Array<[string, string[]]>) assert.equal(isUpgradePublicPath(method, parts), false, method + ' /' + parts.join('/'));
});

test('every switch off, or no row at all, answers three times no', async () => {
  for (const rows of [
    [],
    [{ key: 'upgrade_public_terms', enabled: false }, { key: 'upgrade_lead_approval', enabled: false }, { key: 'upgrade_step_down', enabled: false }],
  ]) {
    const db = flags(rows);
    assert.deepEqual(await handleUpgradePublic(db), { status: 200, body: OFF });
    assert.equal(db.asked.length, 1, 'one question');
  }
});

test('each answer follows its own switch, and no other switch is told', async () => {
  const names: Array<[string, keyof typeof OFF]> = [['upgrade_public_terms', 'publicTerms'], ['upgrade_lead_approval', 'leadApproval'], ['upgrade_step_down', 'stepDown']];
  for (const [key, field] of names) {
    const db = flags([{ key, enabled: true }, { key: 'upgrade_flow', enabled: true }, { key: 'upgrade_paid_in_full', enabled: true }, { key: 'upgrade_welcome_email', enabled: true }, { key: 'split_payments', enabled: true }]);
    const out = await handleUpgradePublic(db);
    assert.deepEqual(out, { status: 200, body: { ...OFF, [field]: true } }, key);
    assert.deepEqual(Object.keys(out.body).sort(), ['leadApproval', 'publicTerms', 'stepDown']);
    assert.deepEqual([...(db.asked[0].params[0] as string[])].sort(), ['upgrade_lead_approval', 'upgrade_public_terms', 'upgrade_step_down'], 'only these three are read');
  }
  const all = flags(names.map(([key]) => ({ key, enabled: true })));
  assert.deepEqual((await handleUpgradePublic(all)).body, { publicTerms: true, leadApproval: true, stepDown: true });
  // The other three switches being on changes nothing here.
  const others = flags([{ key: 'upgrade_flow', enabled: true }, { key: 'upgrade_paid_in_full', enabled: true }, { key: 'upgrade_welcome_email', enabled: true }]);
  assert.deepEqual((await handleUpgradePublic(others)).body, OFF);
});

test('only a real true is a yes', async () => {
  for (const enabled of ['true', 't', 1, 'on', null, undefined, {}]) {
    const db = flags([{ key: 'upgrade_public_terms', enabled }, { key: 'upgrade_lead_approval', enabled }, { key: 'upgrade_step_down', enabled }]);
    assert.deepEqual((await handleUpgradePublic(db)).body, OFF, String(enabled));
  }
});

test('a database error answers three times no, and still 200', async () => {
  for (const fail of [
    async () => { throw new Error('relation "crm_feature_flags" does not exist'); },
    async () => { throw new Error('connection terminated'); },
    async () => ({ rows: null as any, rowCount: 0 }),
    async () => ({ rows: [null, { key: 'upgrade_public_terms', enabled: true }] as any, rowCount: 2 }),
  ]) assert.deepEqual(await handleUpgradePublic({ query: fail }), { status: 200, body: OFF });
});

test('it takes no input, reads one table and writes nothing', () => {
  const code = SOURCE.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(code, /select key, enabled from crm_feature_flags where key = any\(\$1::text\[\]\)/);
  assert.equal((code.match(/\.query\(/g) || []).length, 1);
  assert.doesNotMatch(code, /insert |update |delete |members|families|guardians|amount|cents|email/i);
  assert.equal(handleUpgradePublic.length, 1, 'the database is all it is given');
});
