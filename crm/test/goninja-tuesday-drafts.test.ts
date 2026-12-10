/**
 * Go Ninja after-school cards and bank accounts both draft on Tuesday
 * when merchant_draft_weekdays says so. Synthetic ids only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyDraftWeekday } from '../src/billing.ts';
import { buildDueDrafts, type DueMembership, type LinkedSavedProfile } from '../src/due-billing.ts';
import { DEFAULT_PROCESSING_FEE } from '../src/billing-rules.ts';
import { importStaging, type Db, type StagingMember } from '../src/import-job.ts';

const TUESDAY = '2027-01-05';

function member(autopayMethod: 'card' | 'bank'): StagingMember {
  return {
    memberId: autopayMethod === 'bank' ? '90008402' : '90008401',
    firstName: 'A',
    lastName: 'One',
    status: 'active',
    joined: '2026-06-01',
    rank: '',
    email: '',
    locationId: 'goninjaW',
    plan: 'After School',
    amountCents: 8900,
    nextBillOn: TUESDAY,
    explicitNextBillOn: TUESDAY,
    paidThroughOn: null,
    prepaid: false,
    discountBps: 0,
    discountBlank: true,
    billingCadence: 'weekly',
    lastPaidOn: null,
    manualPayment: false,
    cardOnFile: autopayMethod === 'card',
    autopayMethod,
    paymentMethodOnFile: true,
    noPaymentMethod: false,
    firebaseFamilyId: null,
    firebaseFamilyScheme: '',
    firebaseStudentKey: `gymdesk_${autopayMethod === 'bank' ? '90008402' : '90008401'}`,
  };
}

function loader(weekdays: { method_type: string; weekday: number }[]) {
  const dates: string[] = [];
  const db: Db = {
    async query(sql: string, params: unknown[] = []) {
      const q = sql.toLowerCase();
      if (q.includes('merchant_draft_weekdays')) return { rows: weekdays, rowCount: weekdays.length };
      if (q.includes('insert into memberships')) {
        dates.push(String(params[5]));
        return { rows: [{ id: '00000000-0000-4000-8000-0000000000bb' }], rowCount: 1 };
      }
      if (q.includes('insert into families') || q.includes('insert into members') || q.includes('insert into plans')) {
        return { rows: [{ id: '00000000-0000-4000-8000-0000000000aa' }], rowCount: 1 };
      }
      return { rows: [], rowCount: params.length ? 0 : 0 };
    },
  };
  return { db, dates };
}

test('a Tuesday bank draft stays on Tuesday when the merchant table says Tuesday', () => {
  const bothTuesday = { card: 2, bank: 2 };
  assert.equal(applyDraftWeekday({
    nextBill: TUESDAY,
    locationId: 'goninjaW',
    plan: 'After School',
    method: 'bank',
    weekdays: bothTuesday,
  }), TUESDAY);
  assert.equal(applyDraftWeekday({
    nextBill: TUESDAY,
    locationId: 'goninjaV',
    plan: 'After-school',
    method: 'card',
    weekdays: bothTuesday,
  }), TUESDAY);
  assert.equal(applyDraftWeekday({
    nextBill: TUESDAY,
    locationId: 'goninjaW',
    plan: 'After School',
    method: 'bank',
    weekdays: { card: null, bank: null },
  }), TUESDAY);
});

test('the loader does not move a Go Ninja bank date off Tuesday', async () => {
  const configured = loader([
    { method_type: 'card', weekday: 2 },
    { method_type: 'bank', weekday: 2 },
  ]);
  await importStaging(configured.db, { members: [member('bank'), member('card')], profiles: [], holds: [], waivers: [] });
  assert.deepEqual(configured.dates, [TUESDAY, TUESDAY]);

  const empty = loader([]);
  await importStaging(empty.db, { members: [member('bank')], profiles: [], holds: [], waivers: [] });
  assert.deepEqual(empty.dates, [TUESDAY]);
});

test('runDueBilling keeps a Tuesday bank membership on Tuesday', () => {
  const row: DueMembership = {
    membershipId: '00000000-0000-4000-8000-000000000101',
    familyId: '00000000-0000-4000-8000-0000000000a1',
    memberRef: '90008402',
    locationId: 'goninjaW',
    status: 'active',
    startedOn: '2026-06-01',
    nextBillOn: TUESDAY,
    billingCadence: 'weekly',
    planInterval: 'weekly',
    planName: 'After School',
    program: 'goninja',
    amountCents: 8900,
    discountBps: 0,
    manualPayment: false,
    autopayMethod: 'bank',
    overrideAmountCents: null,
    overridePlan: null,
    overrideCadence: null,
    overrideFirstChargeOn: null,
    ignoreGymdeskNext: false,
    ledgerStatus: null,
    automaticRetries: 0,
    ledgerPeriodOn: null,
    ledgerRetryOn: null,
  };
  const profile: LinkedSavedProfile = {
    ownerFamilyId: row.familyId,
    merchantLocationId: 'goninja_waunakee',
    customerProfileId: '91000041',
    paymentProfileId: '81000041',
    methodType: 'bank',
    expMonth: null,
    expYear: null,
    linkStatus: 'confirmed',
    linkFamilyId: row.familyId,
    linkSchoolId: 'goninjaW',
    linkMerchantId: 'goninja_waunakee',
  };
  const onTuesday = buildDueDrafts({
    billingOn: TUESDAY,
    merchantLocationId: 'goninja_waunakee',
    memberships: [row],
    profiles: [profile],
    weekdays: { card: 2, bank: 2 },
    familyRules: null,
    householdRules: [],
    fee: DEFAULT_PROCESSING_FEE,
  });
  assert.equal(onTuesday[0].disposition, 'draft');
  assert.equal(onTuesday[0].method, 'bank');
  const onWednesday = buildDueDrafts({
    billingOn: '2027-01-06',
    merchantLocationId: 'goninja_waunakee',
    memberships: [row],
    profiles: [profile],
    weekdays: { card: 2, bank: 2 },
    familyRules: null,
    householdRules: [],
    fee: DEFAULT_PROCESSING_FEE,
  });
  assert.equal(onWednesday.length, 0);
  const noRow = buildDueDrafts({
    billingOn: TUESDAY,
    merchantLocationId: 'goninja_waunakee',
    memberships: [row],
    profiles: [profile],
    weekdays: { card: null, bank: null },
    familyRules: null,
    householdRules: [],
    fee: DEFAULT_PROCESSING_FEE,
  });
  assert.equal(noRow[0].disposition, 'draft');
});
