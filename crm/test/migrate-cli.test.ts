import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diffMigrations } from '../src/migrate.ts';
import { formatStatus, parseArgs, resolveTarget } from '../src/migrate-cli.ts';

// These tests cover the DB-free logic of the migration CLI: the applied/pending diff,
// status rendering, argument parsing, and target resolution. No Postgres required.

test('diffMigrations splits applied/pending in disk order and flags unknown', () => {
  const all = ['001_a.sql', '002_b.sql', '003_c.sql'];
  const d = diffMigrations(all, ['002_b.sql', '001_a.sql', '099_gone.sql']);
  assert.deepEqual(d.applied, ['001_a.sql', '002_b.sql']); // disk order, not applied order
  assert.deepEqual(d.pending, ['003_c.sql']);
  assert.deepEqual(d.unknownApplied, ['099_gone.sql']); // in DB, not on disk
});

test('diffMigrations: empty applied → everything pending', () => {
  const all = ['001_a.sql', '002_b.sql'];
  const d = diffMigrations(all, []);
  assert.deepEqual(d.applied, []);
  assert.deepEqual(d.pending, all);
  assert.deepEqual(d.unknownApplied, []);
});

test('formatStatus reports up to date when nothing pending', () => {
  const lines = formatStatus(diffMigrations(['001_a.sql'], ['001_a.sql']));
  assert.ok(lines.some(l => l.includes('Applied 1/1')));
  assert.ok(lines.some(l => l.includes('up to date')));
  assert.ok(!lines.some(l => l.includes('pending')));
});

test('formatStatus surfaces pending and unknown rows', () => {
  const lines = formatStatus(diffMigrations(['001_a.sql', '002_b.sql'], ['002_b.sql', '099_x.sql']));
  const text = lines.join('\n');
  assert.ok(text.includes('[x] 002_b.sql'));
  assert.ok(text.includes('[ ] 001_a.sql'));
  assert.ok(text.includes('1 migration(s) pending'));
  assert.ok(text.includes('MISSING from migrations/'));
  assert.ok(text.includes('[?] 099_x.sql'));
});

test('parseArgs defaults to up and reads --url', () => {
  assert.deepEqual(parseArgs([]), { command: 'up', url: undefined });
  assert.deepEqual(parseArgs(['status']), { command: 'status', url: undefined });
  assert.deepEqual(parseArgs(['verify']), { command: 'status', url: undefined }); // alias
  assert.deepEqual(parseArgs(['up', '--url', 'postgres://x/y']), { command: 'up', url: 'postgres://x/y' });
  assert.deepEqual(parseArgs(['--url=postgres://x/y', 'status']), { command: 'status', url: 'postgres://x/y' });
});

test('parseArgs accepts a bare positional connection string', () => {
  assert.deepEqual(parseArgs(['postgres://u:p@h/db']), { command: 'up', url: 'postgres://u:p@h/db' });
});

test('parseArgs rejects unknown flags by name but never echoes a secret token', () => {
  assert.throws(() => parseArgs(['--bogus']), /unknown flag: --bogus/);
  // a bare non-URL token is reported generically, without echoing it
  assert.throws(() => parseArgs(['s3cr3t-value']), (e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    assert.ok(/unexpected argument/.test(msg));
    assert.ok(!msg.includes('s3cr3t-value'));
    return true;
  });
});

test('resolveTarget prefers --url, then CRM_DATABASE_URL, then DATABASE_URL', () => {
  assert.equal(resolveTarget({ url: 'u://a', env: { CRM_DATABASE_URL: 'u://b', DATABASE_URL: 'u://c' } }), 'u://a');
  assert.equal(resolveTarget({ env: { CRM_DATABASE_URL: 'u://b', DATABASE_URL: 'u://c' } }), 'u://b');
  assert.equal(resolveTarget({ env: { DATABASE_URL: 'u://c' } }), 'u://c');
});

test('resolveTarget refuses with no target and never fabricates a default', () => {
  assert.throws(() => resolveTarget({ env: {} }), /never defaults to a production URL/);
  assert.throws(() => resolveTarget({ url: '   ', env: {} }), /No database target/);
});
