import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BillingFrequencyError,
  cadenceForPlan,
  membershipCadence,
  merchantAccountFor,
  nextBillOnAfterCutover,
  parseBillingFrequency,
  prepaidPaymentCount,
} from '../src/billing.ts';
import { billingRunGates, previewBillingRun, reconcileSchools } from '../src/billing-run.ts';
import { netTuitionCents } from '../src/shadow-billing.ts';
import { isManualPayment, parseStagingImport, parseStagingMembers } from '../src/import-job.ts';
import { CUTOVER_ON, draftDates } from '../src/billing.ts';

const fixture = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'platform', 'cutover-shadow.csv');

test('gymdesk frequencies map, and unknown values are rejected', () => {
  assert.equal(parseBillingFrequency('monthly'), 'monthly');
  assert.equal(parseBillingFrequency('every 4 weeks'), 'every_4_weeks');
  assert.equal(parseBillingFrequency('weekly'), 'weekly');
  assert.equal(parseBillingFrequency('every 2 weeks'), 'every_2_weeks');
  assert.equal(parseBillingFrequency('every 6 months'), 'every_6_months');
  assert.equal(parseBillingFrequency('yearly'), 'yearly');
  assert.equal(parseBillingFrequency('every_4_weeks'), 'every_4_weeks');
  assert.throws(() => parseBillingFrequency('quarterly'), BillingFrequencyError);
  assert.throws(() => parseBillingFrequency(''), /blank/);
  assert.throws(() => parseBillingFrequency('every 8 weeks'), /Unknown billing frequency/);
  assert.equal(cadenceForPlan({ name: 'Standard' }), 'every_4_weeks');
  assert.equal(cadenceForPlan({ name: 'Mini-Tigers' }), 'monthly');
  assert.equal(cadenceForPlan({ name: 'Standard', interval: 'weekly' }), 'weekly');
  assert.equal(membershipCadence({
    billingCadence: 'monthly',
    plan: { name: 'Standard' },
  }), 'monthly');
  assert.equal(prepaidPaymentCount('weekly'), 52);
  assert.equal(prepaidPaymentCount('every_2_weeks'), 26);
  assert.equal(prepaidPaymentCount('every_6_months'), 2);
  assert.equal(prepaidPaymentCount('yearly'), 1);
});

test('the first draft is on or after cutover and does not replay a paid period', () => {
  assert.equal(nextBillOnAfterCutover({
    cadence: 'monthly',
    anchor: '2024-03-03',
    lastPaidOn: '2026-12-03',
    cutover: CUTOVER_ON,
  }), '2027-01-03');
  assert.equal(nextBillOnAfterCutover({
    cadence: 'weekly',
    anchor: '2025-01-06',
    lastPaidOn: '2026-12-28',
  }), '2027-01-04');
  assert.equal(nextBillOnAfterCutover({
    cadence: 'every_2_weeks',
    anchor: '2025-05-21',
    lastPaidOn: '2026-12-21',
  }), '2027-01-04');
  assert.equal(nextBillOnAfterCutover({
    cadence: 'every_6_months',
    anchor: '2024-08-01',
    lastPaidOn: '2026-08-01',
  }), '2027-02-01');
  assert.equal(nextBillOnAfterCutover({
    cadence: 'yearly',
    anchor: '2023-06-15',
    lastPaidOn: '2026-06-15',
  }), '2027-06-15');
  assert.equal(nextBillOnAfterCutover({
    cadence: 'monthly',
    anchor: '2024-01-15',
    lastPaidOn: null,
  }), '2027-01-15');
  const caughtUp = draftDates({
    anchor: '2024-01-15',
    cadence: 'monthly',
    from: '2024-01-15',
    through: '2027-01-31',
  });
  assert.ok(caughtUp.length > 30);
  const cutoverOnly = draftDates({
    anchor: '2027-01-15',
    cadence: 'monthly',
    from: CUTOVER_ON,
    through: '2027-01-31',
  });
  assert.deepEqual(cutoverOnly, ['2027-01-15']);
});

test('the shadow fixture keeps frequencies, both plans, cutover dates, and blocks unsafe rows', async () => {
  const text = await readFile(fixture, 'utf8');
  const parsed = parseStagingImport(text);
  assert.equal(parsed.rejected.length, 2);
  assert.equal(parsed.rejected.find(row => row.reason === 'blank_member_id')?.memberId, '');
  assert.match(parsed.rejected.find(row => row.reason === 'unknown_frequency')?.message || '', /quarterly/);
  assert.throws(() => parseStagingMembers(text), /blank GymDesk member id|Unknown billing frequency/);
  assert.equal(parsed.members.filter(row => row.memberId === '90001007').length, 2);
  assert.equal(parsed.members.some(row => row.memberId === '90001010'), false);
  const monthly = parsed.members.find(row => row.memberId === '90001001');
  assert.equal(monthly?.billingCadence, 'monthly');
  assert.equal(monthly?.plan, 'Standard');
  assert.equal(monthly?.discountBlank, true);
  assert.equal(monthly?.discountBps, 0);
  assert.equal(netTuitionCents(monthly?.amountCents || 0, monthly?.discountBps || 0), 20900);
  const discounted = parsed.members.find(row => row.memberId === '90001004');
  assert.equal(discounted?.billingCadence, 'every_2_weeks');
  assert.equal(netTuitionCents(discounted?.amountCents || 0, discounted?.discountBps || 0), 3600);
  assert.equal(isManualPayment('cash'), true);
  assert.equal(isManualPayment('card'), false);
  assert.equal(parsed.members.find(row => row.memberId === '90001009')?.manualPayment, true);

  const preview = previewBillingRun({
    from: '2027-01-01',
    through: '2027-01-31',
    memberships: parsed.members.map(row => ({
      id: row.locationId + ':' + row.memberId + ':' + row.plan,
      memberId: row.memberId,
      locationId: row.locationId,
      plan: row.plan,
      email: row.email,
      lastName: row.lastName,
      amountCents: row.amountCents,
      discountBps: row.discountBlank ? null : row.discountBps,
      cadence: row.billingCadence || (() => { throw new Error('missing frequency for ' + row.memberId); })(),
      nextBillOn: row.billingCadence
        ? nextBillOnAfterCutover({
          cadence: row.billingCadence,
          anchor: row.joined || '2026-01-01',
          lastPaidOn: row.lastPaidOn,
        })
        : null,
      manualPayment: row.manualPayment,
      hasCard: row.cardOnFile,
      imported: true,
      status: row.status,
    })),
  });
  assert.equal(preview.submitted, false);
  assert.equal(preview.charged, false);
  assert.ok(preview.drafts.every(row => row.on >= '2027-01-01' && row.on <= '2027-01-31'));
  const byMember = (id: string) => preview.drafts.filter(row => row.memberId === id);
  assert.deepEqual(byMember('90001001').map(row => row.on), ['2027-01-03']);
  assert.equal(byMember('90001001')[0].cadence, 'monthly');
  assert.equal(byMember('90001001')[0].amountCents, 20900);
  assert.deepEqual(byMember('90001002').map(row => row.on), ['2027-01-04']);
  assert.equal(byMember('90001002')[0].amountCents, 22400);
  assert.deepEqual(byMember('90001003').map(row => row.on), ['2027-01-04', '2027-01-11', '2027-01-18', '2027-01-25']);
  assert.equal(byMember('90001003').reduce((sum, row) => sum + row.amountCents, 0), 10000);
  assert.deepEqual(byMember('90001004').map(row => [row.on, row.amountCents]), [
    ['2027-01-04', 3600],
    ['2027-01-18', 3600],
  ]);
  assert.equal(byMember('90001005').length, 0);
  assert.equal(byMember('90001006').length, 0);
  assert.equal(byMember('90001007').length, 5);
  assert.equal(byMember('90001007').filter(row => row.plan === 'Standard').length, 1);
  assert.equal(byMember('90001007').filter(row => row.plan === 'After School').length, 4);
  assert.equal(byMember('90001008').length, 0);
  assert.equal(byMember('90001009').length, 0);
  assert.equal(preview.draftCount, 13);
  assert.equal(preview.draftCents, 92400);
  assert.ok(preview.blocked.some(row => row.memberId === '90001008' && row.reasons.includes('no_card')));
  assert.ok(preview.blocked.some(row => row.memberId === '90001009' && row.reasons.includes('manual_payment')));
  assert.equal(preview.manual.length, 1);
  assert.equal(preview.manual[0].memberId, '90001009');
});

test('reconcile stays on each school merchant and does not require a member id', () => {
  assert.equal(merchantAccountFor('deforest').merchantLocationId, 'deforest');
  assert.equal(merchantAccountFor('goninjaW').merchantLocationId, 'goninjaW');
  assert.equal(merchantAccountFor('goninjaV').merchantLocationId, 'goninjaV');
  assert.equal(merchantAccountFor('waunakee').shared, false);
  assert.equal(merchantAccountFor('deforest').shared, false);
  const report = reconcileSchools({
    crm: [
      { memberId: '90001005', locationId: 'deforest', plan: 'Leadership', amountCents: 30000 },
      { memberId: '90001001', locationId: 'waunakee', plan: 'Standard', amountCents: 20900 },
      { memberId: '', email: 'west.sample@example.test', lastName: 'Sample', plan: 'Standard', locationId: 'eastmad', amountCents: 18900 },
    ],
    gymdesk: [
      { memberId: '90001005', locationId: 'waunakee', plan: 'Leadership', amountCents: 30000 },
      { memberId: '90001005', locationId: 'deforest', plan: 'Leadership', amountCents: 30000 },
      { memberId: '', email: 'west.sample@example.test', lastName: 'Sample', plan: 'Standard', locationId: 'eastmad', amountCents: 18900 },
      { memberId: '', email: 'west.sample@example.test', lastName: 'Sample', plan: 'Standard', locationId: 'waunakee', amountCents: 18900 },
    ],
  });
  assert.equal(report.submitted, false);
  const forest = report.schools.find(row => row.locationId === 'deforest');
  const waunakee = report.schools.find(row => row.locationId === 'waunakee');
  const east = report.schools.find(row => row.locationId === 'eastmad');
  assert.equal(forest?.matched.length, 1);
  assert.equal(forest?.gymdeskOnly.length, 0);
  assert.equal(waunakee?.matched.length, 0);
  assert.equal(waunakee?.gymdeskOnly.length, 2);
  assert.equal(east?.matched.length, 1);
  assert.equal(east?.matched[0].idMissing, true);
  const gates = billingRunGates([{
    id: 'blank',
    memberId: ' ',
    locationId: 'eastmad',
    plan: 'Standard',
    amountCents: 10000,
    cadence: 'monthly',
    nextBillOn: '2027-01-01',
    manualPayment: false,
    hasCard: true,
    imported: true,
  }]);
  assert.deepEqual(gates.blocked[0].reasons, ['blank_member_id']);
  assert.equal(gates.ready.length, 0);
});
