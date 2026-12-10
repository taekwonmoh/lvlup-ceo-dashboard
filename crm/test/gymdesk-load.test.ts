import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { executeGymdeskLoad } from '../src/gymdesk-load-run.ts';
import { main } from '../scripts/gymdesk-load.ts';
import { normHeader, scrubDelimited } from '../src/gymdesk-scrub.ts';
import { DENIED_PROJECT_REFS, targetRefusal } from '../src/test-copy-guard.ts';

const MEMBERS = [
  'member_id,first_name,last_name,status,email,location,plan,card_number,ata_number',
  '10000001,Avery,Sample,active,avery.sample@example.test,Waunakee,Standard, ,12345678',
].join('\n') + '\n';

function cardCell(): string {
  return '4'.repeat(16);
}

test('the cli rejects an unknown flag without reading a database', async () => {
  const code = await main(['--url', 'postgres://crm:crm@127.0.0.1:5432/postgres']);
  assert.equal(code, 1);
});

test('dry-run is the default and cannot be combined with commit', async () => {
  const both = await main(['--dry-run', '--commit', '--tier', 'parked', '--dir', '/tmp', '--manifest', '/tmp/m.json']);
  assert.equal(both, 1);
});

test('ATA Member Number normalizes to ata_member_number and is scrubbed', () => {
  assert.equal(normHeader('ATA Member Number'), 'ata_member_number');
  const header = ['member_id', 'first_name', 'ATA Member Number'].join(',');
  const row = ['10000001', 'Avery', '22222222'].join(',');
  const clean = scrubDelimited(header + '\n' + row + '\n');
  assert.equal(clean.text.includes('22222222'), false);
  assert.ok(clean.scrubbedCells >= 1);
  assert.equal(clean.cardLike, 0);
});

test('a phone column keeps 10 or 11 digits and does not treat a longer run as a card', () => {
  const bad = '9'.repeat(14);
  const clean = scrubDelimited([
    'ID,First Name,Phone,Mobile',
    `9000101,Test,${bad},(608) 555-0101`,
    '9000102,Test,16085550102,6085550103',
  ].join('\n') + '\n');
  assert.equal(clean.cardLike, 0);
  assert.equal(clean.text.includes(bad), false);
  assert.equal(clean.phoneInvalid.length, 1);
  assert.equal(clean.phoneInvalid[0].row, 2);
  assert.equal(clean.phoneInvalid[0].gymdeskId, '9000101');
  assert.equal(JSON.stringify(clean.phoneInvalid).includes(bad), false);
  assert.match(clean.text, /6085550101/);
  assert.match(clean.text, /16085550102/);
  assert.match(clean.text, /6085550103/);
  const notes = scrubDelimited(`member_id,notes\n9000101,${bad}\n`);
  assert.equal(notes.cardLike, 1);
  assert.equal(notes.phoneInvalid.length, 0);
});

test('payment and ATA columns are scrubbed and a leftover card-like value fails', () => {
  const clean = scrubDelimited(MEMBERS);
  assert.equal(clean.cardLike, 0);
  assert.equal(clean.text.includes('12345678'), false);
  assert.ok(clean.scrubbedCells >= 1);
  const dirty = scrubDelimited(
    'member_id,first_name,notes\n10000001,Avery,see ' + cardCell() + '\n',
  );
  assert.equal(dirty.cardLike, 1);
  assert.equal(dirty.text.includes(cardCell()), true);
});

test('dry run writes counts and a hash and does not require a database', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gymdesk-load-'));
  const manifest = join(dir, 'manifest.json');
  await writeFile(join(dir, 'gymdesk-members.csv'), MEMBERS);
  await writeFile(join(dir, 'gymdesk-payments.csv'), 'member_id,date,amount,status,location\n10000001,2026-01-02,10.00,approved,Waunakee\n');
  const result = await executeGymdeskLoad({
    dir,
    manifestPath: manifest,
    tier: 'parked',
    commit: false,
    expectHost: '',
    databaseUrl: `postgres://crm:crm@db.${DENIED_PROJECT_REFS[0]}.example.test:5432/postgres`,
  });
  assert.equal(result.code, 0, result.text);
  assert.match(result.text, /dryRun: true/);
  assert.match(result.text, /tier: parked/);
  assert.match(result.text, /members: 1/);
  assert.match(result.text, /payments: 0/);
  assert.match(result.text, /paymentsParsed: 1/);
  assert.match(result.text, /summary waunakee payments read=1 import=0 skip=1 \(parked_tier=1\)/);
  assert.match(result.text, /summary waunakee balances read=0 import=0 skip=0/);
  assert.match(result.text, /summary waunakee attendance read=0 import=0 skip=0/);
  assert.match(result.text, /summary waunakee ranks read=0 import=0 skip=0/);
  assert.equal(result.text.includes('example.test'), false);
  assert.equal(result.text.includes('Avery'), false);
  assert.equal(result.text.includes('12345678'), false);
  const saved = JSON.parse(await readFile(manifest, 'utf8')) as { sha256: string; counts: { members: number } };
  assert.equal(saved.sha256.length, 64);
  assert.equal(saved.counts.members, 1);
  await rm(dir, { recursive: true, force: true });
});

test('a card-like value aborts before a manifest is written', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gymdesk-load-'));
  const manifest = join(dir, 'manifest.json');
  await writeFile(join(dir, 'gymdesk-members.csv'), 'member_id,first_name,notes\n10000001,Avery,' + cardCell() + '\n');
  const result = await executeGymdeskLoad({
    dir, manifestPath: manifest, tier: 'parked', commit: false, expectHost: '127.0.0.1', databaseUrl: '',
  });
  assert.equal(result.code, 1);
  assert.match(result.text, /cardLike: 1/);
  await assert.rejects(() => readFile(manifest, 'utf8'));
  await rm(dir, { recursive: true, force: true });
});

test('commit refuses the known project refs and any other host', () => {
  for (const ref of DENIED_PROJECT_REFS) {
    const url = `postgres://crm:crm@db.${ref}.example.test:5432/postgres`;
    assert.equal(targetRefusal(url, `db.${ref}.example.test`), 'known live project');
  }
  assert.equal(
    targetRefusal('postgres://crm:crm@127.0.0.1:5432/postgres', '127.0.0.1'),
    'host is not the test project',
  );
  assert.equal(
    targetRefusal('postgres://crm:crm@db.fzsnmkcayqhwsvicwppb.supabase.co:5432/postgres', 'db.example.test'),
    'host does not match --expect-host',
  );
  assert.equal(
    targetRefusal('postgres://crm:crm@db.fzsnmkcayqhwsvicwppb.supabase.co:5432/postgres', 'db.fzsnmkcayqhwsvicwppb.supabase.co'),
    null,
  );
});

test('commit refuses any host other than the test project and does not connect', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gymdesk-load-'));
  const manifest = join(dir, 'manifest.json');
  await writeFile(join(dir, 'gymdesk-members.csv'), MEMBERS);
  const original = pg.Pool;
  let pools = 0;
  (pg as { Pool: typeof pg.Pool }).Pool = class extends original {
    constructor(...args: ConstructorParameters<typeof pg.Pool>) {
      pools += 1;
      super(...args);
    }
  };
  try {
    const missing = await executeGymdeskLoad({
      dir, manifestPath: manifest, tier: 'parked', commit: true, expectHost: 'db.example.test', databaseUrl: '',
    });
    assert.equal(missing.code, 1);
    assert.match(missing.text, /refused/);
    const local = await executeGymdeskLoad({
      dir,
      manifestPath: manifest,
      tier: 'parked',
      commit: true,
      expectHost: '127.0.0.1',
      databaseUrl: 'postgres://crm:crm@127.0.0.1:5432/postgres',
    });
    assert.equal(local.code, 1);
    assert.match(local.text, /not the test project/);
    assert.equal(pools, 0);
  } finally {
    (pg as { Pool: typeof pg.Pool }).Pool = original;
    await rm(dir, { recursive: true, force: true });
  }
});
