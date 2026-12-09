import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { executeGymdeskLoad } from '../src/gymdesk-load-run.ts';
import { parseStagingImport } from '../src/import-job.ts';
import { matchOverrideLine, parseBillingOverrides } from '../src/billing-overrides.ts';

const ACTIVE = [
  'Member ID,First Name,Last Name,Email,Phone,Status,Type,Joined,Guardian First Name,Ranks,Contacts,Notes,Membership,Address',
  '9000001,Test,Student,test.student@example.test,(608) 555-0101,Active,Member,1/2/2024,Jordan Sample,"Songahm - Yellow (7-9) [3/1/2025]',
  'Songahm - Camo (7-9) [6/1/2025]",Jordan (Parent) - (608) 555-0102,Keep this note,"Alpha, 1/2/2024 (1 / 12)","&#039;Main Street&#039;"',
  '9000003,Test,Frozen,frozen.student@example.test,(608) 555-0104,Frozen,Member,3/2/2024,Pat Sample,,,,',
].join('\n') + '\n';

const VISITORS = [
  'Member ID,First Name,Last Name,Email,Status,Type,Joined,Guardian First Name',
  '9000002,Test,Visitor,visitor.student@example.test,Active,Visitor,2/2/2024,Pat Sample',
].join('\n') + '\n';

const CANCELED = [
  'Member ID,First Name,Last Name,Email,Status,Type,Joined,Canceled',
  '9000004,Test,Former,former.student@example.test,Canceled,Member,4/2/2020,1/1/2026',
].join('\n') + '\n';

const RECURRING = [
  'member_name,gymdesk_member_id,plan,amount,frequency,next_payment_date,discount,payment_method_type,card_on_file',
  'Test Student,9000001,Alpha,100.00,Every Month,2/1/2027,,Payment Card,yes',
  'Test Student,9000001,Beta,80.00,Every Month,2/1/2027,,Payment Card,yes',
  'Test Frozen,9000003,Alpha,0.00,Every Month,2/1/2027,,Payment Card,yes',
].join('\n') + '\n';

const PAYMENTS = [
  'Scheduled,Charge Date,Member ID,Name,Description,Invoice #,Status,Type,Payment Class,Amount,Tax,Processing Fee,Total,Refunded,Transaction ID',
  '2/1/2026,2/1/2026,9000001,Test Student,Alpha,1001,Paid,Payment Card,Recurring,"$1,200.00",0,34.80,1234.80,0,txn1',
  '3/1/2026,3/1/2026,9000002,Test Visitor,Drop in,1002,Paid,Payment Card,Other,20.00,0,0.58,20.58,0,txn2',
  '4/1/2026,4/1/2026,9000999,Missing,Other,1003,Paid,Payment Card,Other,10.00,0,0.29,10.29,0,txn3',
].join('\n') + '\n';

const LEADS = [
  'ID,First Name,Last Name,Phone,Email,Status,Guardian First Name,Guardian Last Name',
  '9000100,Test,Child,(608) 555-0199,lead.student@example.test,Booked,Jordan Sample,Sample',
].join('\n') + '\n';

const BOOKINGS = [
  'Session,Instructor,Date,Time,Member ID,Name,Checked in,Source',
  'Tigers,Coach,1/5/2026,9:05am,9000001,Test Student,1,Member app',
  'Tigers,Coach,1/5/2026,9:05am,9000100,Test Child,0,Website',
].join('\n') + '\n';

const OVERRIDE = [
  'school,gymdesk_id,member_name,plan,amount_usd,frequency,first_charge_date,ignore_gymdesk_next_draft,source,recorded_at',
  'lvlup-waunakee,9000001,Test Student,Alpha,129.50,monthly on the 1st,2027-01-01,yes (keep Jan 1),mike,2026-12-08',
].join('\n') + '\n';

async function writeExport(dir: string) {
  await writeFile(join(dir, 'members-active.csv'), ACTIVE);
  await writeFile(join(dir, 'members-visitors.csv'), VISITORS);
  await writeFile(join(dir, 'members-canceled-former.csv'), CANCELED);
  await writeFile(join(dir, 'recurring.csv'), RECURRING);
  await writeFile(join(dir, 'payments-all.csv'), PAYMENTS);
  await writeFile(join(dir, 'payments-scheduled.csv'), 'Scheduled,Amount\n1/1/2026,1\n');
  await writeFile(join(dir, 'leads-all.csv'), LEADS);
  await writeFile(join(dir, 'bookings-history.csv'), BOOKINGS);
  await writeFile(join(dir, 'checkins-2026-01.csv'), '');
  await writeFile(join(dir, 'checkins-2026-02.csv'), [
    'Checked In,Member ID,Name,Session,Type',
    '2/2/2026 9:05am,9000001,Test Student,Tigers,Member',
  ].join('\n') + '\n');
  await writeFile(join(dir, 'balances.csv'), [
    'Member ID,Open Balance,As Of',
    '9000001,12.50,1/15/2027',
  ].join('\n') + '\n');
  await writeFile(join(dir, 'rank-history.csv'), [
    'Member ID,Rank,Awarded On,Program',
    '9000001,Sample Unmapped Belt,3/2/2024,Songahm',
  ].join('\n') + '\n');
}

test('a visitor stays a visitor and a frozen member is a hold', () => {
  const parsed = parseStagingImport([
    'member id,first name,last name,email,location,status,type',
    '9000002,Test,Visitor,visitor.student@example.test,Waunakee,Active,Visitor',
    '9000003,Test,Frozen,frozen.student@example.test,Waunakee,Frozen,Member',
    '9000004,Test,Former,former.student@example.test,Waunakee,Canceled,Member',
  ].join('\n'));
  assert.equal(parsed.visitors.length, 1);
  assert.equal(parsed.members.some(member => member.memberId === '9000002'), false);
  assert.equal(parsed.members.find(member => member.memberId === '9000003')?.status, 'hold');
  assert.equal(parsed.members.find(member => member.memberId === '9000003')?.frozenOpen, true);
  assert.equal(parsed.members.find(member => member.memberId === '9000004')?.status, 'former');
});

test('an override that matches two lines is ambiguous and one that matches a plan applies', () => {
  const lines = [
    { memberId: '9000001', plan: 'Alpha' },
    { memberId: '9000001', plan: 'Beta' },
  ];
  const ambiguous = parseBillingOverrides(OVERRIDE.replace(',Alpha,', ',Gamma,'));
  assert.equal(ambiguous.failures.length, 0);
  assert.equal(matchOverrideLine(ambiguous.rows[0], lines).failure?.reason, 'override_ambiguous');
  const matched = parseBillingOverrides(OVERRIDE);
  assert.equal(matchOverrideLine(matched.rows[0], lines).line?.plan, 'Alpha');
  assert.equal(matched.rows[0].amountCents, 12950);
  assert.equal(matched.rows[0].anchorDay, 1);
  assert.equal(matched.rows[0].ignoreGymdeskNextDraft, true);
});

test('full-export dry-run counts visitors, holds, and the override without a database', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gymdesk-full-'));
  const manifest = join(dir, 'manifest.json');
  const reject = join(tmpdir(), `gymdesk-reject-${Date.now()}.csv`);
  const overrides = join(tmpdir(), `gymdesk-overrides-${Date.now()}.csv`);
  await writeExport(dir);
  await writeFile(overrides, OVERRIDE, { mode: 0o600 });
  await chmod(overrides, 0o600);
  const original = pg.Pool;
  let pools = 0;
  (pg as { Pool: typeof pg.Pool }).Pool = class extends original {
    constructor(...args: ConstructorParameters<typeof pg.Pool>) {
      pools += 1;
      super(...args);
    }
  };
  try {
    const result = await executeGymdeskLoad({
      dir,
      manifestPath: manifest,
      tier: 'full',
      commit: false,
      expectHost: '',
      databaseUrl: '',
      layout: 'full-export',
      school: 'waunakee',
      overridesPath: overrides,
      rejectPath: reject,
    });
    assert.equal(result.code, 0, result.text);
    assert.match(result.text, /dryRun: true/);
    assert.match(result.text, /visitors: 1/);
    assert.match(result.text, /members: 2/);
    assert.match(result.text, /former: 1/);
    assert.match(result.text, /overrideRows: 1/);
    assert.match(result.text, /zeroAmountLines: 1/);
    assert.match(result.text, /summary waunakee payments read=3 import=2 skip=1/);
    assert.match(result.text, /person_not_in_export=1/);
    assert.match(result.text, /summary waunakee balances read=1 import=1 skip=0/);
    assert.match(result.text, /summary waunakee attendance read=1 import=1 skip=0/);
    assert.match(result.text, /rankUnmapped: 1/);
    assert.match(result.text, /heldNoLinkedProfile: /);
    assert.equal(result.text.includes('test.student@example.test'), false);
    assert.equal(result.text.includes('Test Student'), false);
    assert.equal(result.text.includes('9000001'), false);
    assert.equal(pools, 0);
    const saved = JSON.parse(await readFile(manifest, 'utf8')) as {
      sha256: string;
      school: string;
      counts: { visitors: number };
      rankUnmapped: { label: string }[];
    };
    assert.equal(saved.school, 'waunakee');
    assert.equal(saved.sha256.length, 64);
    assert.equal(saved.counts.visitors, 1);
    assert.equal(saved.rankUnmapped.some(row => row.label === 'Sample Unmapped Belt'), true);
    assert.equal(JSON.stringify(saved).includes('test.student@example.test'), false);
    assert.equal(JSON.stringify(saved).includes('9000001'), false);
    const rejected = await readFile(reject, 'utf8');
    assert.match(rejected, /person_not_in_export/);
    assert.match(rejected, /override_applies/);
  } finally {
    (pg as { Pool: typeof pg.Pool }).Pool = original;
    await rm(dir, { recursive: true, force: true });
    await rm(reject, { force: true });
    await rm(overrides, { force: true });
  }
});

test('a long phone does not abort the school, and recurring can come from outside the folder', async () => {
  const bad = '9'.repeat(14);
  const dir = await mkdtemp(join(tmpdir(), 'gymdesk-phone-'));
  const manifest = join(dir, 'manifest.json');
  const reject = join(tmpdir(), `gymdesk-phone-reject-${Date.now()}.csv`);
  const recurring = join(tmpdir(), `gymdesk-recurring-${Date.now()}.csv`);
  await writeFile(join(dir, 'members-active.csv'), [
    'Member ID,First Name,Last Name,Email,Phone,Status,Type,Joined',
    '9000001,Test,Student,test.student@example.test,(608) 555-0101,Active,Member,1/2/2024',
  ].join('\n') + '\n');
  await writeFile(join(dir, 'leads-all.csv'), [
    'ID,First Name,Last Name,Phone,Email,Status,Guardian First Name',
    `9000101,Test,Lead,${bad},bad.phone@example.test,New,Jordan Sample`,
  ].join('\n') + '\n');
  await writeFile(recurring, [
    'member_name,gymdesk_member_id,plan,amount,frequency,next_payment_date,discount,payment_method_type,card_on_file',
    'Test Student,9000001,Alpha,100.00,Every Month,2/1/2027,,Payment Card,yes',
  ].join('\n') + '\n');
  try {
    const result = await executeGymdeskLoad({
      dir,
      manifestPath: manifest,
      tier: 'full',
      commit: false,
      expectHost: '',
      databaseUrl: '',
      layout: 'full-export',
      school: 'waunakee',
      rejectPath: reject,
      recurringPath: recurring,
    });
    assert.equal(result.code, 0, result.text);
    assert.match(result.text, /billingLoaded: 1/);
    assert.match(result.text, /skip_phone_invalid: 1/);
    assert.equal(result.text.includes(bad), false);
    const saved = await readFile(manifest, 'utf8');
    assert.equal(saved.includes(bad), false);
    const rejected = await readFile(reject, 'utf8');
    assert.match(rejected, /phone_invalid/);
    assert.match(rejected, /9000101/);
    assert.equal(rejected.includes(bad), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(reject, { force: true });
    await rm(recurring, { force: true });
  }
});

test('an ambiguous override fails the dry-run', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gymdesk-full-'));
  const manifest = join(dir, 'manifest.json');
  const overrides = join(tmpdir(), `gymdesk-overrides-bad-${Date.now()}.csv`);
  await writeExport(dir);
  await writeFile(overrides, OVERRIDE.replace(',Alpha,', ',Gamma,'), { mode: 0o600 });
  await chmod(overrides, 0o600);
  try {
    const result = await executeGymdeskLoad({
      dir,
      manifestPath: manifest,
      tier: 'full',
      commit: false,
      expectHost: '',
      databaseUrl: '',
      layout: 'full-export',
      school: 'waunakee',
      overridesPath: overrides,
    });
    assert.equal(result.code, 1);
    assert.match(result.text, /override_ambiguous/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(overrides, { force: true });
  }
});
