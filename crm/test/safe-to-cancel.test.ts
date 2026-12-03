/**
 * The safe-to-cancel report is a recommendation. It does not delete rows and
 * it does not cancel GymDesk.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CAPTURE_CATEGORIES,
  CIM_MERCHANT_ACCOUNTS,
  buildSafeToCancelReport,
  parseArchiveManifest,
  readSafeToCancelInputs,
  type ArchiveManifest,
  type CategoryLoad,
  type SafeToCancelInput,
} from '../src/safe-to-cancel.ts';

function loaded(rows: number): CategoryLoad {
  return { loaded: true, rows };
}

function greenInput(): SafeToCancelInput {
  const categories = {} as SafeToCancelInput['categories'];
  const counts: ArchiveManifest['counts'] = {};
  const screenCounts: ArchiveManifest['screenCounts'] = {};
  CAPTURE_CATEGORIES.forEach((category, index) => {
    const rows = index === 0 ? 4 : index;
    categories[category] = loaded(rows);
    counts[category] = rows;
    screenCounts[category] = rows;
  });
  const cimByAccount: Record<string, number> = {};
  for (const account of CIM_MERCHANT_ACCOUNTS) cimByAccount[account] = account === 'goninjaV' ? 0 : 3;
  const manifest: ArchiveManifest = {
    generatedAt: '2027-01-18T15:00:00.000Z',
    location: 'box',
    counts,
    screenCounts,
    cimByAccount: { ...cimByAccount },
    formerMembers: 2,
    formerCheckins: 1,
    formerRanks: 1,
    billingWindow: { from: '2027-01-01', to: '2027-01-15', skipped: 0, doubleCharges: 0 },
    messagingRepointed: true,
    zapierRepointed: true,
  };
  return {
    generatedAt: '2027-01-18T16:00:00.000Z',
    categories,
    migValidatePass: true,
    manifest,
    cimByAccount,
    formerMembersLoaded: loaded(2),
    formerCheckinsLoaded: loaded(1),
    formerRanksLoaded: loaded(1),
  };
}

test('a complete manifest is a recommendation and does not cancel or delete', () => {
  const report = buildSafeToCancelReport(greenInput());
  assert.equal(report.safeToCancel, true);
  assert.equal(report.readOnly, true);
  assert.equal(report.deletes, false);
  assert.equal(report.cancels, false);
  assert.equal(report.live, false);
  assert.equal(report.categories.length, 16);
  assert.equal(report.checks.every(check => check.pass), true);
  const cim = report.checks.find(check => check.id === 'cimAccountCounts');
  assert.match(cim?.detail || '', /Go Ninja Verona/);
});

test('missing manifest, screen mismatch, CIM mismatch, and billing problems stay red', () => {
  const missing = buildSafeToCancelReport({ ...greenInput(), manifest: null });
  assert.equal(missing.safeToCancel, false);
  assert.equal(missing.deletes, false);
  assert.equal(missing.cancels, false);
  assert.equal(missing.checks.find(check => check.id === 'archiveManifest')?.pass, false);

  const screen = greenInput();
  screen.manifest!.screenCounts.payments = 999;
  const screenReport = buildSafeToCancelReport(screen);
  assert.equal(screenReport.safeToCancel, false);
  assert.equal(screenReport.checks.find(check => check.id === 'screenCounts')?.pass, false);

  const cim = greenInput();
  cim.cimByAccount.waunakee = 1;
  const cimReport = buildSafeToCancelReport(cim);
  assert.equal(cimReport.checks.find(check => check.id === 'cimAccountCounts')?.pass, false);

  const skipped = greenInput();
  skipped.manifest!.billingWindow = { from: '2027-01-01', to: '2027-01-15', skipped: 2, doubleCharges: 0 };
  assert.equal(buildSafeToCancelReport(skipped).checks.find(check => check.id === 'billingWindow')?.pass, false);

  const doubled = greenInput();
  doubled.manifest!.billingWindow = { from: '2027-01-01', to: '2027-01-15', skipped: 0, doubleCharges: 1 };
  assert.equal(buildSafeToCancelReport(doubled).checks.find(check => check.id === 'billingWindow')?.pass, false);

  const messaging = greenInput();
  messaging.manifest!.messagingRepointed = false;
  assert.equal(buildSafeToCancelReport(messaging).checks.find(check => check.id === 'messagingRepointed')?.pass, false);

  const zapier = greenInput();
  zapier.manifest!.zapierRepointed = false;
  assert.equal(buildSafeToCancelReport(zapier).checks.find(check => check.id === 'zapierRepointed')?.pass, false);

  const unloaded = greenInput();
  unloaded.categories.payments = { loaded: false, rows: 0 };
  assert.equal(buildSafeToCancelReport(unloaded).categories.find(line => line.category === 'payments')?.pass, false);

  const git = greenInput();
  git.manifest!.location = 'crm/fixtures/archive.json';
  assert.equal(buildSafeToCancelReport(git).checks.find(check => check.id === 'archiveManifest')?.pass, false);
});

test('a confirmed zero still counts as loaded', () => {
  const input = greenInput();
  input.categories.leads = loaded(0);
  input.manifest!.counts.leads = 0;
  input.manifest!.screenCounts.leads = 0;
  const report = buildSafeToCancelReport(input);
  assert.equal(report.categories.find(line => line.category === 'leads')?.pass, true);
  assert.equal(report.safeToCancel, true);
});

test('the reader only issues selects and treats a missing table as not loaded', async () => {
  const seen: string[] = [];
  const client = {
    async query(sql: string) {
      const q = sql.toLowerCase().replace(/\s+/g, ' ').trim();
      seen.push(q);
      assert.ok(q.startsWith('select'), q);
      if (q.includes('imported_payments')) throw new Error('relation "imported_payments" does not exist');
      if (q.includes('from imported_cim_links group')) return { rows: [{ location_id: 'waunakee', n: 2 }], rowCount: 1 };
      return { rows: [{ n: 1 }], rowCount: 1 };
    },
  };
  const input = await readSafeToCancelInputs(client, {
    migValidatePass: false,
    manifest: parseArchiveManifest('{"location":"box","generatedAt":"2027-01-18","counts":{},"screenCounts":{},"cimByAccount":{},"formerMembers":0,"formerCheckins":0,"formerRanks":0}'),
    generatedAt: 'T',
  });
  assert.equal(input.categories.payments?.loaded, false);
  assert.equal(input.categories.members?.loaded, true);
  assert.equal(input.cimByAccount.waunakee, 2);
  assert.equal(input.cimByAccount.goninjaV, 0);
  assert.equal(seen.every(sql => sql.startsWith('select')), true);
  assert.equal(parseArchiveManifest('not json'), null);
});
