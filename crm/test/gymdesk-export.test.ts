import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseGuardiansCsv,
  parseEmergencyContactsCsv,
  parseBillingSchedulesCsv,
  parseBalancesCsv,
  parseCheckinsCsv,
  parseRankHistoryCsv,
  parseExportDate,
  parseMoneyCents,
  GYMDESK_EXPORT_ENTITIES,
} from '../src/gymdesk-export.ts';
import { parseTable, parseMembersCsv } from '../src/gymdesk.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = (name: string) => readFileSync(join(root, 'fixtures', name), 'utf8');

// --- shared helpers --------------------------------------------------------

test('parseTable auto-detects TSV and strips a BOM', () => {
  const tsv = '﻿member_id\tfirst_name\n10000001\tAvery\n';
  const rows = parseTable(tsv);
  assert.deepEqual(rows[0], ['member_id', 'first_name']);
  assert.deepEqual(rows[1], ['10000001', 'Avery']);
});

test('parseMoneyCents handles $, commas, negatives, and accounting parens', () => {
  assert.equal(parseMoneyCents('224.00'), 22400);
  assert.equal(parseMoneyCents('$1,250.50'), 125050);
  assert.equal(parseMoneyCents('-25.00'), -2500);
  assert.equal(parseMoneyCents('(25.00)'), -2500);
  assert.equal(parseMoneyCents(''), null);
  assert.equal(parseMoneyCents('n/a'), null);
});

test('parseExportDate reads US and ISO, rejects junk', () => {
  assert.equal(parseExportDate('3/2/2024'), '2024-03-02');
  assert.equal(parseExportDate('2026-11-30'), '2026-11-30');
  assert.equal(parseExportDate('soon'), null);
  assert.equal(parseExportDate(''), null);
});

test('the export manifest lists every entity the cutover needs', () => {
  assert.deepEqual([...GYMDESK_EXPORT_ENTITIES], [
    'members', 'guardians', 'emergencyContacts', 'billingSchedules', 'balances', 'checkins', 'rankHistory',
    'payments', 'bookings', 'leads', 'notes', 'proShop', 'waiverDocuments', 'optOuts',
  ]);
});

// --- households / guardians ------------------------------------------------

test('guardians: well-formed export parses, maps locations, splits member ids', () => {
  const { rows, rejected } = parseGuardiansCsv(fixture('gymdesk-guardians.csv'));
  assert.equal(rejected.length, 0);
  assert.equal(rows.length, 4);
  const jordan = rows[0];
  assert.equal(jordan.householdId, 'H-70001');
  assert.equal(jordan.locationId, 'waunakee');
  assert.equal(jordan.isPrimary, true);
  assert.deepEqual(jordan.memberIds, ['10000001', '10000003']);
  // East Madison must map to eastmad, never eastmadison.
  assert.equal(rows[3].locationId, 'eastmad');
  // One household, two guardians.
  assert.equal(rows.filter(r => r.householdId === 'H-70002').length, 2);
});

test('guardians: tolerates missing optional columns (no phone/relationship/member_ids)', () => {
  const text = 'household_id,guardian_name,email,location\nH-1,Pat Sample,pat.sample@example.test,Verona\n';
  const { rows, rejected } = parseGuardiansCsv(text);
  assert.equal(rejected.length, 0);
  assert.equal(rows[0].firstName, 'Pat');
  assert.equal(rows[0].lastName, 'Sample');
  assert.equal(rows[0].phone, '');
  assert.deepEqual(rows[0].memberIds, []);
  assert.equal(rows[0].locationId, 'verona');
});

test('guardians: flags a row with no id, no name, or no contact', () => {
  const text = [
    'household_id,first_name,last_name,email,phone,location',
    ',Pat,Sample,pat.sample@example.test,6085550100,Verona', // no id
    'H-2,,,,6085550101,Verona',                               // no name
    'H-3,Sam,Sample,,,Verona',                                // no contact
  ].join('\n');
  const { rows, rejected } = parseGuardiansCsv(text);
  assert.equal(rows.length, 0);
  assert.deepEqual(rejected.map(r => r.reason), ['missing_id', 'missing_name', 'missing_contact']);
  assert.equal(rejected[0].row, 2);
});

// --- emergency contacts ----------------------------------------------------

test('emergency contacts: parses, keeps priority and optional email', () => {
  const { rows, rejected } = parseEmergencyContactsCsv(fixture('gymdesk-emergency-contacts.csv'));
  assert.equal(rejected.length, 0);
  assert.equal(rows.length, 4);
  const first = rows[0];
  assert.equal(first.memberId, '10000001');
  assert.equal(first.name, 'Jamie Sample');
  assert.equal(first.priority, 1);
  assert.equal(rows[1].email, ''); // optional, blank in fixture
  assert.equal(rows.filter(r => r.memberId === '10000001').length, 2);
});

test('emergency contacts: flags missing member id and missing phone', () => {
  const text = [
    'member_id,contact_name,phone,relationship',
    ',Jamie Sample,6085550110,aunt',    // no member id
    '10000002,Morgan Sample,,parent',   // no phone
  ].join('\n');
  const { rows, rejected } = parseEmergencyContactsCsv(text);
  assert.equal(rows.length, 0);
  assert.deepEqual(rejected.map(r => r.reason), ['missing_id', 'missing_contact']);
});

// --- recurring billing schedules -------------------------------------------

test('billing schedules: parse amount to cents, dates, keep raw payment method', () => {
  const { rows, rejected } = parseBillingSchedulesCsv(fixture('gymdesk-billing-schedules.csv'));
  assert.equal(rejected.length, 0);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].amountCents, 22400);
  assert.equal(rows[0].nextBillOn, '2026-12-02');
  assert.equal(rows[0].paymentMethodType, 'Payment Card');
  assert.equal(rows[1].nextBillOn, '2026-12-15'); // US date in fixture
  assert.equal(rows[2].status, 'paused');
  assert.equal(rows[2].discountBps, 1000);
  assert.equal(rows[1].discountBps, null); // optional, blank
  assert.equal(rows[3].locationId, 'eastmad');
});

test('billing schedules: flag missing id, missing frequency, and bad amount', () => {
  const text = [
    'member_id,plan,amount,frequency,location',
    ',Standard,224.00,monthly,Waunakee',       // no id
    '10000002,Standard,209.00,,Verona',        // no frequency
    '10000003,Standard,lots,monthly,Waunakee', // bad amount
  ].join('\n');
  const { rows, rejected } = parseBillingSchedulesCsv(text);
  assert.equal(rows.length, 0);
  assert.deepEqual(rejected.map(r => r.reason), ['missing_id', 'missing_amount', 'bad_amount']);
});

// --- account balances & prepaid credits ------------------------------------

test('balances: positive owed, parenthesized credit, prepaid credits', () => {
  const { rows, rejected } = parseBalancesCsv(fixture('gymdesk-balances.csv'));
  assert.equal(rejected.length, 0);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].balanceCents, 0);
  assert.equal(rows[1].balanceCents, 4500);           // owes $45
  assert.equal(rows[2].balanceCents, -2500);          // $25 credit
  assert.equal(rows[2].prepaidCreditsCents, 12000);   // $120 prepaid, stored >= 0
  assert.equal(rows[0].asOf, '2026-11-30');
  assert.equal(rows[3].locationId, 'eastmad');
});

test('balances: a missing balance is zero, but a non-numeric balance is flagged', () => {
  const ok = parseBalancesCsv('member_id,location\n10000001,Waunakee\n');
  assert.equal(ok.rejected.length, 0);
  assert.equal(ok.rows[0].balanceCents, 0);
  assert.equal(ok.rows[0].prepaidCreditsCents, 0);

  const bad = parseBalancesCsv('member_id,balance,location\n10000001,owes a lot,Waunakee\n');
  assert.equal(bad.rows.length, 0);
  assert.equal(bad.rejected[0].reason, 'bad_amount');

  const noId = parseBalancesCsv('member_id,household_id,balance\n,,45.00\n');
  assert.equal(noId.rejected[0].reason, 'missing_id');
});

// --- attendance / check-ins ------------------------------------------------

test('check-ins: rich parser keeps class/program/instructor and maps location', () => {
  const { rows, rejected } = parseCheckinsCsv(fixture('gymdesk-checkins.csv'));
  assert.equal(rejected.length, 0);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].className, 'Little Tigers 5pm');
  assert.equal(rows[0].program, 'tkd');
  assert.equal(rows[0].locationId, 'waunakee');
  assert.equal(rows[3].date, '2026-11-12'); // US date normalized
});

test('check-ins: tolerate a minimal attendance export (member_id + date only)', () => {
  // The same shape as fixtures/gymdesk-attendance.csv — no class/program columns.
  const { rows, rejected } = parseCheckinsCsv(fixture('gymdesk-attendance.csv'));
  assert.equal(rejected.length, 0);
  assert.equal(rows.length, 7);
  assert.equal(rows[0].className, '');
  assert.equal(rows[0].program, '');
  assert.equal(rows[0].locationId, '');
});

test('check-ins: flag missing member id and unreadable date', () => {
  const text = [
    'member_id,date',
    ',2026-11-03',        // no id
    '10000001,someday',   // bad date
  ].join('\n');
  const { rows, rejected } = parseCheckinsCsv(text);
  assert.equal(rows.length, 0);
  assert.deepEqual(rejected.map(r => r.reason), ['missing_id', 'bad_date']);
});

// --- belt / rank history ---------------------------------------------------

test('rank history: parses award dates, keeps raw belt label and program', () => {
  const { rows, rejected } = parseRankHistoryCsv(fixture('gymdesk-rank-history.csv'));
  assert.equal(rejected.length, 0);
  assert.equal(rows.length, 5);
  const avery = rows.filter(r => r.memberId === '10000001');
  assert.equal(avery.length, 3);
  assert.deepEqual(avery.map(r => r.rank), ['White', 'Orange', 'Yellow']);
  assert.equal(avery[0].awardedOn, '2024-03-02');
  assert.equal(rows[3].awardedOn, '2025-06-15'); // US date normalized
  assert.equal(rows[0].type, 'promotion');
});

test('rank history: tolerate missing optional columns and flag bad rows', () => {
  const minimal = parseRankHistoryCsv('member_id,rank\n10000001,Blue\n');
  assert.equal(minimal.rejected.length, 0);
  assert.equal(minimal.rows[0].awardedOn, null);
  assert.equal(minimal.rows[0].program, '');
  assert.equal(minimal.rows[0].type, 'promotion');

  const bad = parseRankHistoryCsv('member_id,rank\n,White\n10000002,\n');
  assert.equal(bad.rows.length, 0);
  assert.deepEqual(bad.rejected.map(r => r.reason), ['missing_id', 'missing_rank']);
});

// --- cross-entity: the member export already lives in gymdesk.ts -----------

test('members export is still read by gymdesk.ts (not duplicated here)', () => {
  const members = parseMembersCsv(fixture('gymdesk-members.csv'));
  assert.equal(members.length, 4);
  // The export set is keyed by the same numeric GymDesk member id the other
  // entity parsers reference, so downstream can join them.
  const ids = new Set(members.map(m => m.memberId));
  const checkins = parseCheckinsCsv(fixture('gymdesk-checkins.csv')).rows;
  assert.equal(checkins.every(c => ids.has(c.memberId)), true);
});
