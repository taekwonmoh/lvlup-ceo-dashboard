import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import pg from 'pg';
import { migrate } from '../src/migrate.ts';
import { DENIED_PROJECT_REFS, executeParkedVerify, targetRefusal } from '../src/parked-verify-run.ts';
import { main } from '../scripts/parked-verify.ts';
import { bootstrapDatabase } from './bootstrap.ts';

function listen(body: unknown) {
  return new Promise<{ url: string; close: () => Promise<void> }>(resolve => {
    const server = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/v1/health`,
        close: () => new Promise((done, reject) => server.close(err => err ? reject(err) : done())),
      });
    });
  });
}

async function enableRls(pool: pg.Pool) {
  await pool.query(`
    do $$
    declare rel record;
    begin
      for rel in
        select c.relname
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r', 'p')
      loop
        execute format('alter table public.%I enable row level security', rel.relname);
      end loop;
    end $$;
  `);
}

test('the verifier refuses a known live project and a mismatched host', () => {
  for (const ref of DENIED_PROJECT_REFS) {
    assert.equal(targetRefusal(`postgres://crm:crm@db.${ref}.example.test:5432/postgres`, '127.0.0.1'), 'known live project');
  }
  assert.equal(targetRefusal('postgres://crm:crm@127.0.0.1:5432/postgres', 'db.example.test'), 'host does not match --expect-host');
});

test('the cli rejects a connection string passed as a flag', async () => {
  const code = await main(['--database-url', 'postgres://crm:crm@127.0.0.1:5432/postgres']);
  assert.equal(code, 1);
});

test('the verifier fails while a table lacks RLS, then passes, and a card-like value fails', async (t) => {
  const name = 'crm_verify_check';
  bootstrapDatabase(name);
  const url = `postgres://crm:crm@127.0.0.1:5432/${name}`;
  const pool = new pg.Pool({ connectionString: url });
  let health: { url: string; close: () => Promise<void> } | undefined;
  let badHealth: { url: string; close: () => Promise<void> } | undefined;
  // Close even when an assertion throws. An open pool or a listening server
  // keeps the test process alive, and CI waits until the job times out.
  t.after(async () => {
    if (health) await health.close();
    if (badHealth) await badHealth.close();
    await pool.end();
  });

  await migrate(pool);
  health = await listen({ parked: true, billingFlag: '0' });
  const options = { databaseUrl: url, expectHost: '127.0.0.1', healthUrl: health.url };

  // Migration 093 already enables RLS. Turn it off on one table so the check has something to catch.
  await pool.query('alter table public.locations disable row level security');
  const before = await executeParkedVerify(options);
  assert.equal(before.code, 1);
  assert.match(before.text, /rlsMissing: [1-9]/);
  assert.equal(before.text.includes(url), false);

  await enableRls(pool);
  const ok = await executeParkedVerify(options);
  assert.equal(ok.code, 0, ok.text);
  assert.match(ok.text, /healthParked: 1/);
  assert.match(ok.text, /billingFlagOff: 1/);
  assert.match(ok.text, /paymentRows: 0/);
  assert.match(ok.text, /cardLike: 0/);

  badHealth = await listen({ parked: false, billingFlag: '1' });
  const unhealthy = await executeParkedVerify({ ...options, healthUrl: badHealth.url });
  assert.equal(unhealthy.code, 1);
  assert.match(unhealthy.text, /healthParked: 0/);
  assert.match(unhealthy.text, /billingFlagOff: 0/);

  const card = '4'.repeat(16);
  await pool.query('update locations set finance_note = $1 where id = $2', [card, 'waunakee']);
  const flagged = await executeParkedVerify(options);
  assert.equal(flagged.code, 1);
  assert.match(flagged.text, /cardLike: [1-9]/);
  assert.equal(flagged.text.includes(card), false);
  await pool.query('update locations set finance_note = null where id = $1', ['waunakee']);
});
