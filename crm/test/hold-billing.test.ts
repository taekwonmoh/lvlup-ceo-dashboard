/**
 * Due billing honors holds. Synthetic ids only. No gateway.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_PROCESSING_FEE } from '../src/billing-rules.ts';
import { buildDueDrafts, type DueHold, type DueMembership, type LinkedSavedProfile } from '../src/due-billing.ts';

const FAM = '00000000-0000-4000-8000-0000000000c1';
const PRIMARY = '00000000-0000-4000-8000-000000000201';
const SIBLING = '00000000-0000-4000-8000-000000000202';

function membership(over: Partial<DueMembership> = {}): DueMembership {
  return {
    membershipId: PRIMARY,
    familyId: FAM,
    memberRef: '90009101',
    locationId: 'waunakee',
    status: 'active',
    startedOn: '2026-01-01',
    nextBillOn: '2026-04-15',
    billingCadence: 'monthly',
    planInterval: 'monthly',
    planName: 'Core',
    program: 'taekwondo',
    amountCents: 20000,
    discountBps: 0,
    manualPayment: false,
    autopayMethod: 'card',
    overrideAmountCents: null,
    overridePlan: null,
    overrideCadence: null,
    overrideFirstChargeOn: null,
    ignoreGymdeskNext: false,
    ledgerStatus: null,
    automaticRetries: 0,
    ledgerPeriodOn: null,
    ledgerRetryOn: null,
    ...over,
  };
}

function saved(): LinkedSavedProfile {
  return {
    ownerFamilyId: FAM,
    merchantLocationId: 'waunakee',
    customerProfileId: '91000031',
    paymentProfileId: '81000031',
    methodType: 'card',
    expMonth: 12,
    expYear: 2028,
    linkStatus: 'confirmed',
    linkFamilyId: FAM,
    linkSchoolId: 'waunakee',
    linkMerchantId: 'waunakee',
  };
}

function hold(over: Partial<DueHold> = {}): DueHold {
  return {
    membershipId: SIBLING,
    startOn: '2026-04-01',
    endOn: '2026-04-30',
    status: 'active',
    holdFeeCents: 0,
    billingMode: 'keep_day_prorate',
    resumeProrationCents: 0,
    prorationCreditCents: 0,
    nextBillAfter: '2026-05-15',
    resumeChargeOn: '2026-05-01',
    ...over,
  };
}

function drafts(rows: DueMembership[], holds: DueHold[], billingOn = '2026-04-15') {
  return buildDueDrafts({
    billingOn,
    merchantLocationId: 'waunakee',
    memberships: rows,
    profiles: [saved()],
    weekdays: { card: null, bank: null },
    familyRules: { percentOff: 10, startsAtMember: 2 },
    householdRules: [],
    fee: DEFAULT_PROCESSING_FEE,
    holds,
  });
}

test('a hold skips tuition and can draft only the optional monthly hold fee', () => {
  const lines = drafts(
    [membership({ membershipId: SIBLING, memberRef: '90009102', startedOn: '2026-02-01', amountCents: 16000 })],
    [hold({ holdFeeCents: 1500 })],
  );
  assert.equal(lines.some(line => line.kind === 'tuition'), false);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, 'hold_fee');
  assert.equal(lines[0].tuitionCents, 1500);
  assert.equal(lines[0].disposition, 'draft');
});

test('a zero hold fee drafts nothing for the frozen membership', () => {
  const lines = drafts(
    [membership({ membershipId: SIBLING, memberRef: '90009102', amountCents: 16000 })],
    [hold()],
  );
  assert.equal(lines.length, 0);
});

test('one frozen sibling is not billed on the primary payer schedule', () => {
  const lines = drafts(
    [
      membership({ amountCents: 20000, startedOn: '2025-01-01' }),
      membership({ membershipId: SIBLING, memberRef: '90009102', amountCents: 16000, startedOn: '2026-02-01' }),
    ],
    [hold()],
  );
  const frozen = lines.filter(line => line.membershipId === SIBLING);
  const primary = lines.filter(line => line.membershipId === PRIMARY && line.kind === 'tuition');
  assert.equal(frozen.length, 0);
  assert.equal(primary.length, 1);
  assert.equal(primary[0].tuitionCents, 20000);
  assert.equal(primary[0].discountCents, 0);
  assert.equal(lines.reduce((sum, line) => sum + (line.kind === 'tuition' ? line.tuitionCents : 0), 0), 20000);
});

test('resume proration replaces the full tuition draft on the resume day', () => {
  const lines = drafts(
    [membership({ membershipId: SIBLING, memberRef: '90009102', nextBillOn: '2026-05-01', amountCents: 16000 })],
    [hold({
      status: 'ended',
      endOn: '2026-04-30',
      resumeChargeOn: '2026-05-01',
      resumeProrationCents: 4500,
      prorationCreditCents: 0,
      nextBillAfter: '2026-05-15',
    })],
    '2026-05-01',
  );
  assert.equal(lines.some(line => line.kind === 'tuition'), false);
  const proration = lines.filter(line => line.kind === 'proration');
  assert.equal(proration.length, 1);
  assert.equal(proration[0].tuitionCents, 4500);
  assert.equal(proration[0].membershipId, SIBLING);
});

test('an indefinite hold keeps skipping tuition with no end date', () => {
  const lines = drafts(
    [membership()],
    [hold({ membershipId: PRIMARY, endOn: null, holdFeeCents: 0 })],
  );
  assert.equal(lines.length, 0);
});
