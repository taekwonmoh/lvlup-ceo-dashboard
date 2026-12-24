/**
 * Due-billing selection. Synthetic ids only. No names, phones, or contact
 * addresses. No gateway.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PROCESSING_FEE } from '../src/billing-rules.ts';
import {
  billingScope,
  buildDueDrafts,
  draftWeekday,
  dueChargeBlock,
  runDueBilling,
  scheduledRetryDate,
  type DueMembership,
  type LinkedSavedProfile,
} from '../src/due-billing.ts';
import { cardIsExpired, pickPaymentWithFallback, pickSavedPayment, type Queryable } from '../src/payment-link.ts';
import { ALLOWED_DIRECT_HOST } from '../src/test-copy-guard.ts';

const root = dirname(fileURLToPath(import.meta.url));
const FAM_A = '00000000-0000-4000-8000-0000000000a1';
const FAM_B = '00000000-0000-4000-8000-0000000000b2';
const MS_1 = '00000000-0000-4000-8000-000000000101';
const MS_2 = '00000000-0000-4000-8000-000000000102';
const MS_3 = '00000000-0000-4000-8000-000000000103';
const MS_4 = '00000000-0000-4000-8000-000000000104';

function membership(over: Partial<DueMembership> = {}): DueMembership {
  return {
    membershipId: MS_1,
    familyId: FAM_A,
    memberRef: '90008101',
    locationId: 'waunakee',
    status: 'active',
    startedOn: '2026-01-01',
    nextBillOn: '2027-01-01',
    billingCadence: 'monthly',
    planInterval: 'monthly',
    planName: 'Standard',
    program: 'taekwondo',
    amountCents: 10000,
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

function saved(over: Partial<LinkedSavedProfile> = {}): LinkedSavedProfile {
  return {
    ownerFamilyId: FAM_A,
    merchantLocationId: 'waunakee',
    customerProfileId: '91000021',
    paymentProfileId: '81000012',
    methodType: 'card',
    expMonth: 12,
    expYear: 2028,
    linkStatus: 'confirmed',
    linkFamilyId: FAM_A,
    linkSchoolId: 'waunakee',
    linkMerchantId: 'waunakee',
    ...over,
  };
}

const fee = DEFAULT_PROCESSING_FEE;

function draftsFor(memberships: DueMembership[], profiles: LinkedSavedProfile[], extra: Partial<Parameters<typeof buildDueDrafts>[0]> = {}) {
  return buildDueDrafts({
    billingOn: '2027-01-01',
    merchantLocationId: 'waunakee',
    memberships,
    profiles,
    weekdays: { card: null, bank: null },
    familyRules: null,
    householdRules: [],
    fee,
    ...extra,
  });
}

test('merchant scope stays on that account', () => {
  assert.deepEqual(billingScope('waunakee'), { merchantLocationId: 'waunakee', schools: ['waunakee'] });
  assert.deepEqual(billingScope('eastmad'), { merchantLocationId: 'eastmad', schools: ['eastmad'] });
  assert.deepEqual(billingScope('verona'), { merchantLocationId: 'verona', schools: ['verona'] });
  assert.deepEqual(billingScope('deforest'), { merchantLocationId: 'deforest', schools: ['deforest'] });
  assert.deepEqual(billingScope('goninjaW'), { merchantLocationId: 'goninja_waunakee', schools: ['goninjaW'] });
  assert.deepEqual(billingScope('goninja_verona'), { merchantLocationId: 'goninja_verona', schools: ['goninjaV'] });
  assert.throws(() => billingScope('goninja'), /No merchant route/);
});

test('weekday config defaults to one day and can split card and bank', () => {
  assert.equal(draftWeekday({ card: null, bank: null }, 'card'), null);
  assert.equal(draftWeekday({ card: null, bank: null }, 'bank'), null);
  assert.equal(draftWeekday({ card: 2, bank: null }, 'card'), 2);
  assert.equal(draftWeekday({ card: 2, bank: null }, 'bank'), 2);
  assert.equal(draftWeekday({ card: 2, bank: 3 }, 'card'), 2);
  assert.equal(draftWeekday({ card: 2, bank: 3 }, 'bank'), 3);
});

test('a decline gets one retry three days later unless the date is already stored', () => {
  assert.equal(scheduledRetryDate({ retryOn: null, declinedOn: '2026-12-29', automaticRetries: 0 }), '2027-01-01');
  assert.equal(scheduledRetryDate({ retryOn: '2027-01-04', declinedOn: '2026-12-29', automaticRetries: 0 }), '2027-01-04');
  assert.equal(scheduledRetryDate({ retryOn: '2027-01-04', declinedOn: '2026-12-29', automaticRetries: 1 }), null);
});

test('the highest live payment profile id is used and an expired card is not', () => {
  assert.equal(cardIsExpired(11, 2026, '2027-01-01'), true);
  assert.equal(cardIsExpired(1, 2027, '2027-01-01'), false);
  const picked = pickSavedPayment([
    { locationId: 'waunakee', paymentProfileId: '81000030', methodType: 'card' as const, expMonth: 11, expYear: 2026 },
    { locationId: 'waunakee', paymentProfileId: '81000012', methodType: 'card' as const, expMonth: 1, expYear: 2027 },
    { locationId: 'verona', paymentProfileId: '81000099', methodType: 'card' as const, expMonth: 12, expYear: 2028 },
  ], { merchantLocationId: 'waunakee', autopayMethod: 'card', on: '2027-01-01' });
  assert.equal(picked && picked.paymentProfileId, '81000012');
  const bank = pickSavedPayment([
    { locationId: 'waunakee', paymentProfileId: '81000040', methodType: 'bank' as const, expMonth: 1, expYear: 2020 },
  ], { merchantLocationId: 'waunakee', autopayMethod: 'bank', on: '2027-01-01' });
  assert.equal(bank && bank.paymentProfileId, '81000040');
});

test('the method marked Default is charged, and never another one in its place', () => {
  const at = { locationId: 'waunakee' };
  const oldCard = { ...at, paymentProfileId: '81000010', methodType: 'card' as const, expMonth: 6, expYear: 2028, isDefault: false };
  const newCard = { ...at, paymentProfileId: '81000050', methodType: 'card' as const, expMonth: 6, expYear: 2029, isDefault: false };
  const bank = { ...at, paymentProfileId: '81000030', methodType: 'bank' as const, expMonth: null, expYear: null, isDefault: false };
  const pick = (rows: Parameters<typeof pickPaymentWithFallback>[0], autopayMethod: 'card' | 'bank' | null) => {
    const got = pickPaymentWithFallback(rows, { merchantLocationId: 'waunakee', autopayMethod, on: '2027-01-01' });
    return [got.profile?.paymentProfileId ?? null, got.method, got.fallbackFrom];
  };
  const on = <T extends object>(row: T) => ({ ...row, isDefault: true });

  assert.deepEqual(pick([on(oldCard), newCard, bank], 'card'), ['81000010', 'card', null], 'an older default beats a newer card');
  assert.deepEqual(pick([on(newCard), bank], 'bank'), ['81000050', 'card', 'bank'], 'a default card beats a bank membership setting');
  assert.deepEqual(pick([newCard, on(bank)], 'card'), ['81000030', 'bank', 'card']);
  assert.deepEqual(pick([on({ ...oldCard, expYear: 2026 }), newCard, bank], 'card'), [null, 'card', null], 'an expired default charges nothing');

  // The import marked everything, or nothing is marked: the earlier rule still decides.
  assert.deepEqual(pick([on(oldCard), on(newCard), on(bank)], 'card'), ['81000050', 'card', null]);
  assert.deepEqual(pick([on(oldCard), on(bank)], 'bank'), ['81000030', 'bank', null]);
  assert.deepEqual(pick([oldCard, newCard], 'card'), ['81000050', 'card', null]);

  // A shared card is used until the family has a default of its own. Another school never counts.
  const shared = { ...on(newCard), shared: true };
  assert.deepEqual(pick([shared, oldCard], 'card'), ['81000050', 'card', null]);
  assert.deepEqual(pick([shared, on(oldCard)], 'card'), ['81000010', 'card', null]);
  assert.deepEqual(pick([{ ...on(newCard), locationId: 'verona' }, oldCard], 'card'), ['81000010', 'card', null]);
});

test('a shared profile bills the sibling family and not another merchant', () => {
  const lines = draftsFor(
    [
      membership(),
      membership({
        membershipId: MS_2,
        familyId: FAM_B,
        memberRef: '90008102',
      }),
    ],
    [
      saved(),
      saved({ linkFamilyId: FAM_B, linkSchoolId: 'waunakee', linkMerchantId: 'waunakee' }),
    ],
  );
  assert.equal(lines.filter(line => line.disposition === 'draft').length, 2);
  assert.ok(lines.every(line => line.paymentProfileId === '81000012'));
  assert.ok(lines.every(line => line.merchantLocationId === 'waunakee'));
  assert.equal(lines[0].feeCents, 290);
  assert.equal(lines[0].totalCents, 10290);

  const crossed = draftsFor(
    [membership()],
    [saved({ merchantLocationId: 'verona', linkMerchantId: 'verona', ownerFamilyId: FAM_A })],
  );
  assert.equal(crossed[0].disposition, 'held');
  assert.equal(crossed[0].reason, 'no_saved_payment');
});

test('zero, manual, missing payment, and a duplicate line are not drafted', () => {
  const lines = draftsFor(
    [
      membership({ membershipId: MS_1, amountCents: 0, memberRef: '90008111' }),
      membership({ membershipId: MS_2, manualPayment: true, memberRef: '90008112' }),
      membership({ membershipId: MS_3, familyId: FAM_B, memberRef: '90008113' }),
      membership({ membershipId: MS_1, memberRef: '90008114', amountCents: 5000 }),
      membership({ membershipId: MS_4, memberRef: '90008114', amountCents: 5000, planName: 'Standard' }),
    ],
    [saved(), saved({ linkFamilyId: FAM_A })],
  );
  const byId = new Map(lines.map(line => [line.membershipId + line.memberRef, line]));
  assert.equal(byId.get(MS_1 + '90008111')?.reason, 'zero_amount');
  assert.equal(byId.get(MS_2 + '90008112')?.reason, 'manual_pay');
  assert.equal(byId.get(MS_3 + '90008113')?.reason, 'no_saved_payment');
  const dupes = lines.filter(line => line.memberRef === '90008114');
  assert.equal(dupes.filter(line => line.disposition === 'draft').length, 1);
  assert.equal(dupes.filter(line => line.reason === 'duplicate_line').length, 1);
  assert.equal(lines.some(line => line.disposition === 'draft' && line.totalCents === 0), false);
});

test('the third paying membership takes the family rule, then the card fee', () => {
  const lines = draftsFor(
    [
      membership({ membershipId: MS_1, startedOn: '2026-01-01', nextBillOn: '2027-02-01', memberRef: '90008121' }),
      membership({ membershipId: MS_2, startedOn: '2026-02-01', nextBillOn: '2027-02-01', memberRef: '90008122' }),
      membership({ membershipId: MS_3, startedOn: '2026-03-01', nextBillOn: '2027-01-01', memberRef: '90008123' }),
    ],
    [saved()],
    { familyRules: new Map([['waunakee', { percentOff: 30, startsAtMember: 3 }]]) },
  );
  assert.equal(lines.length, 1);
  assert.equal(lines[0].membershipId, MS_3);
  assert.equal(lines[0].discountCents, 3000);
  assert.equal(lines[0].tuitionCents, 7000);
  assert.equal(lines[0].feeCents, 203);
  assert.equal(lines[0].totalCents, 7203);
});

test('same-day siblings: highest base price pays full, then earliest start, then membership id', () => {
  const rules = new Map([['waunakee', { percentOff: 30, startsAtMember: 3 }]]);
  const byPrice = draftsFor(
    [
      membership({ membershipId: MS_1, startedOn: '2026-01-01', amountCents: 5000, memberRef: '90008201' }),
      membership({ membershipId: MS_2, startedOn: '2026-06-01', amountCents: 15000, memberRef: '90008202' }),
      membership({ membershipId: MS_3, startedOn: '2026-03-01', amountCents: 10000, memberRef: '90008203' }),
    ],
    [saved()],
    { familyRules: rules },
  );
  const priceOf = new Map(byPrice.map(line => [line.membershipId, line]));
  assert.equal(priceOf.get(MS_2)?.discountCents, 0);
  assert.equal(priceOf.get(MS_3)?.discountCents, 0);
  assert.equal(priceOf.get(MS_1)?.discountCents, 1500);
  assert.equal(priceOf.get(MS_1)?.tuitionCents, 3500);

  const overridden = draftsFor(
    [
      membership({ membershipId: MS_1, startedOn: '2026-01-01', amountCents: 20000, overrideAmountCents: 4000, memberRef: '90008211' }),
      membership({ membershipId: MS_2, startedOn: '2026-02-01', amountCents: 9000, memberRef: '90008212' }),
      membership({ membershipId: MS_3, startedOn: '2026-03-01', amountCents: 8000, memberRef: '90008213' }),
    ],
    [saved()],
    { familyRules: rules },
  );
  const overOf = new Map(overridden.map(line => [line.membershipId, line]));
  assert.equal(overOf.get(MS_2)?.discountCents, 0);
  assert.equal(overOf.get(MS_1)?.discountCents, 1200);

  const tiedPrice = draftsFor(
    [
      membership({ membershipId: MS_3, startedOn: '2026-01-01', amountCents: 10000, memberRef: '90008221' }),
      membership({ membershipId: MS_1, startedOn: '2026-01-01', amountCents: 10000, memberRef: '90008222' }),
      membership({ membershipId: MS_2, startedOn: '2026-03-01', amountCents: 10000, memberRef: '90008223' }),
    ],
    [saved()],
    { familyRules: rules },
  );
  const tieOf = new Map(tiedPrice.map(line => [line.membershipId, line]));
  assert.equal(tieOf.get(MS_1)?.discountCents, 0);
  assert.equal(tieOf.get(MS_3)?.discountCents, 0);
  assert.equal(tieOf.get(MS_2)?.discountCents, 3000);

  const sameMoment = draftsFor(
    [
      membership({ membershipId: MS_3, startedOn: '2026-01-01', amountCents: 10000, memberRef: '90008231' }),
      membership({ membershipId: MS_2, startedOn: '2026-01-01', amountCents: 10000, memberRef: '90008232' }),
      membership({ membershipId: MS_1, startedOn: '2026-01-01', amountCents: 10000, memberRef: '90008233' }),
    ],
    [saved()],
    { familyRules: rules },
  );
  const momentOf = new Map(sameMoment.map(line => [line.membershipId, line]));
  assert.equal(momentOf.get(MS_1)?.discountCents, 0);
  assert.equal(momentOf.get(MS_2)?.discountCents, 0);
  assert.equal(momentOf.get(MS_3)?.discountCents, 3000);
});

test('after-school weekly rate follows this child\'s LVLUP membership, not a sibling', () => {
  const base = {
    locationId: 'goninjaW',
    planName: 'After School',
    program: 'goninja',
    billingCadence: 'weekly',
    nextBillOn: '2027-01-05',
    amountCents: 12900,
    autopayMethod: 'card' as const,
  };
  const profiles = [saved({
    merchantLocationId: 'goninja_waunakee',
    linkSchoolId: 'goninjaW',
    linkMerchantId: 'goninja_waunakee',
  })];
  const input = {
    billingOn: '2027-01-05',
    merchantLocationId: 'goninja_waunakee',
    weekdays: { card: null, bank: null },
    familyRules: null,
    householdRules: [],
    fee,
    profiles,
  };
  const memberRate = buildDueDrafts({
    ...input,
    memberships: [membership({ ...base, lvlupMartialArts: true, memberRef: '90009001' })],
  });
  assert.equal(memberRate[0].listCents, 11900);
  assert.equal(memberRate[0].tuitionCents, 11900);
  assert.equal(memberRate[0].rateCode, 'lvlup_member');
  assert.match(memberRate[0].rateNote || '', /this child/);
  const standard = buildDueDrafts({
    ...input,
    memberships: [membership({ ...base, lvlupMartialArts: false, memberRef: '90009002' })],
  });
  assert.equal(standard[0].listCents, 12900);
  assert.equal(standard[0].rateCode, 'standard');
  const legacy = buildDueDrafts({
    ...input,
    memberships: [membership({ ...base, amountCents: 9900, lvlupMartialArts: false, memberRef: '90009003' })],
  });
  assert.equal(legacy[0].listCents, 9900);
  assert.equal(legacy[0].rateCode, null);
  const held = buildDueDrafts({
    ...input,
    memberships: [membership({ ...base, amountCents: 11900, lvlupMartialArts: true, memberRef: '90009004' })],
  });
  assert.equal(held[0].listCents, 11900);
});

test('same-day Go Ninja siblings use the same price, start, and id order', () => {
  const householdRules = [{
    locationId: 'goninjaW',
    program: 'afterschool',
    secondKind: 'percent' as const,
    secondPercent: 10,
    secondAmountCents: 0,
    thirdKind: 'percent' as const,
    thirdPercent: 20,
    thirdAmountCents: 0,
  }];
  const profiles = [saved({
    merchantLocationId: 'goninja_waunakee',
    linkSchoolId: 'goninjaW',
    linkMerchantId: 'goninja_waunakee',
  })];
  const base = {
    locationId: 'goninjaW',
    planName: 'After School',
    program: 'goninja',
    billingCadence: 'monthly',
    nextBillOn: '2027-01-01',
  };
  const byPrice = buildDueDrafts({
    billingOn: '2027-01-01',
    merchantLocationId: 'goninja_waunakee',
    weekdays: { card: null, bank: null },
    familyRules: null,
    householdRules,
    fee,
    profiles,
    memberships: [
      membership({ ...base, membershipId: MS_1, startedOn: '2026-01-01', amountCents: 8000, memberRef: '90008301' }),
      membership({ ...base, membershipId: MS_2, startedOn: '2026-08-01', amountCents: 12000, memberRef: '90008302' }),
    ],
  });
  const priceOf = new Map(byPrice.map(line => [line.membershipId, line]));
  assert.equal(priceOf.get(MS_2)?.discountCents, 0);
  assert.equal(priceOf.get(MS_1)?.discountCents, 800);
  assert.equal(priceOf.get(MS_1)?.tuitionCents, 7200);

  const tied = buildDueDrafts({
    billingOn: '2027-01-01',
    merchantLocationId: 'goninja_waunakee',
    weekdays: { card: null, bank: null },
    familyRules: null,
    householdRules,
    fee,
    profiles,
    memberships: [
      membership({ ...base, membershipId: MS_2, startedOn: '2026-01-01', amountCents: 10000, memberRef: '90008311' }),
      membership({ ...base, membershipId: MS_1, startedOn: '2026-01-01', amountCents: 10000, memberRef: '90008312' }),
    ],
  });
  const tieOf = new Map(tied.map(line => [line.membershipId, line]));
  assert.equal(tieOf.get(MS_1)?.discountCents, 0);
  assert.equal(tieOf.get(MS_2)?.discountCents, 1000);
});

test('a Go Ninja household rule discounts the second child on that merchant', () => {
  const lines = buildDueDrafts({
    billingOn: '2027-01-05',
    merchantLocationId: 'goninja_waunakee',
    weekdays: { card: 2, bank: 2 },
    familyRules: null,
    householdRules: [{
      locationId: 'goninjaW',
      program: 'afterschool',
      secondKind: 'percent',
      secondPercent: 10,
      secondAmountCents: 0,
      thirdKind: 'percent',
      thirdPercent: 20,
      thirdAmountCents: 0,
    }],
    fee,
    profiles: [saved({
      merchantLocationId: 'goninja_waunakee',
      linkSchoolId: 'goninjaW',
      linkMerchantId: 'goninja_waunakee',
    })],
    memberships: [
      membership({
        membershipId: MS_1,
        locationId: 'goninjaW',
        planName: 'After School',
        program: 'goninja',
        billingCadence: 'weekly',
        startedOn: '2026-01-01',
        nextBillOn: '2027-02-01',
        memberRef: '90008131',
      }),
      membership({
        membershipId: MS_2,
        locationId: 'goninjaW',
        planName: 'After School',
        program: 'goninja',
        billingCadence: 'weekly',
        startedOn: '2026-02-01',
        nextBillOn: '2027-01-01',
        memberRef: '90008132',
      }),
    ],
  });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].merchantLocationId, 'goninja_waunakee');
  assert.equal(lines[0].discountCents, 1000);
  assert.equal(lines[0].tuitionCents, 9000);
  assert.equal(lines[0].billingOn, '2027-01-05');
});

test('after-school without a weekday row keeps both payment types on the membership date', () => {
  const card = draftsFor([
    membership({
      locationId: 'goninjaW',
      planName: 'After School',
      billingCadence: 'weekly',
      autopayMethod: 'card',
    }),
  ], [saved({ merchantLocationId: 'goninja_waunakee', linkSchoolId: 'goninjaW', linkMerchantId: 'goninja_waunakee' })], {
    merchantLocationId: 'goninja_waunakee',
    weekdays: { card: null, bank: null },
  });
  assert.equal(card[0].disposition, 'draft');
  const bank = draftsFor([
    membership({
      locationId: 'goninjaV',
      planName: 'After-school',
      billingCadence: 'weekly',
      autopayMethod: 'bank',
    }),
  ], [saved({
    merchantLocationId: 'goninja_verona',
    methodType: 'bank',
    linkSchoolId: 'goninjaV',
    linkMerchantId: 'goninja_verona',
  })], {
    merchantLocationId: 'goninja_verona',
    weekdays: { card: null, bank: null },
  });
  assert.equal(bank[0].disposition, 'draft');
  assert.equal(bank[0].method, 'bank');
  assert.equal(bank[0].feeCents, 80);
});

test('an override replaces the amount and the draft date, and a superseded row is ignored', () => {
  const lines = draftsFor([
    membership({
      nextBillOn: '2027-01-01',
      ignoreGymdeskNext: true,
      overrideFirstChargeOn: '2027-01-15',
      overrideAmountCents: 4000,
      overridePlan: 'Leadership',
    }),
    membership({ membershipId: MS_2, status: 'superseded', memberRef: '90008141' }),
  ], [saved()], { billingOn: '2027-01-15' });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].planName, 'Leadership');
  assert.equal(lines[0].listCents, 4000);
  assert.equal(lines[0].disposition, 'draft');
});

test('a failed charge is due again on the retry date', () => {
  const lines = draftsFor([
    membership({ nextBillOn: '2027-02-01', ledgerStatus: 'failed', ledgerPeriodOn: '2026-12-29', automaticRetries: 0 }),
  ], [saved()]);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].retry, true);
  assert.equal(lines[0].disposition, 'draft');
  const done = draftsFor([
    membership({ nextBillOn: '2027-02-01', ledgerStatus: 'failed', ledgerPeriodOn: '2026-12-29', automaticRetries: 1 }),
  ], [saved()]);
  assert.equal(done.length, 0);
});

test('charging stays behind the flag and the test host, and this job does not submit', () => {
  assert.equal(dueChargeBlock({ dryRun: true, env: { BILLING_CHARGES_ENABLED: '1' } }), null);
  assert.equal(dueChargeBlock({ dryRun: false }), 'billing_flag');
  assert.equal(dueChargeBlock({
    dryRun: false,
    env: { BILLING_CHARGES_ENABLED: '1', databaseUrl: 'postgres://crm:crm@localhost/crm', expectHost: 'localhost' },
  }), 'test_host');
  const host = ALLOWED_DIRECT_HOST;
  assert.equal(dueChargeBlock({
    dryRun: false,
    env: {
      BILLING_CHARGES_ENABLED: '1',
      databaseUrl: `postgres://crm:crm@${host}/crm`,
      expectHost: host,
    },
  }), 'not_submitted');
});

test('the due job writes a run report and does not call a gateway', async () => {
  const seen: string[] = [];
  const db: Queryable = {
    async query(sql: string) {
      seen.push(sql);
      const q = sql.toLowerCase();
      if (q.includes('from memberships')) {
        return {
          rows: [{
            membership_id: MS_1,
            family_id: FAM_A,
            member_ref: '90008101',
            location_id: 'waunakee',
            status: 'active',
            started_on: '2026-01-01',
            next_bill_on: '2027-01-01',
            billing_cadence: 'monthly',
            manual_payment: false,
            autopay_method: 'card',
            discount_bps: 0,
            plan_name: 'Standard',
            program: 'taekwondo',
            amount_cents: 10000,
            plan_interval: 'monthly',
            override_amount_cents: null,
            override_plan: null,
            override_cadence: null,
            override_first_charge_on: null,
            ignore_gymdesk_next_draft: false,
            ledger_status: null,
            automatic_retries: 0,
            ledger_period_on: null,
            ledger_retry_on: null,
          }],
          rowCount: 1,
        };
      }
      if (q.includes('from merchant_accounts')) {
        return { rows: [{ pass_through: true, card_fee_bps: 290, card_fee_fixed_cents: 0, ach_fee_bps: 80, ach_fee_cents: 0 }], rowCount: 1 };
      }
      if (q.includes('from merchant_draft_weekdays')) return { rows: [], rowCount: 0 };
      if (q.includes('from family_discount_rules')) return { rows: [], rowCount: 0 };
      if (q.includes('from household_discount_rules')) return { rows: [], rowCount: 0 };
      if (q.includes('from payment_profiles')) {
        return {
          rows: [{
            owner_family_id: FAM_A,
            merchant_location_id: 'waunakee',
            customer_profile_id: '91000021',
            payment_profile_id: '81000012',
            method_type: 'card',
            exp_month: 12,
            exp_year: 2028,
            link_status: 'confirmed',
            link_family_id: FAM_B,
            link_school_id: 'waunakee',
            link_merchant_id: 'waunakee',
          }],
          rowCount: 1,
        };
      }
      if (q.includes('insert into due_billing_runs')) {
        return { rows: [{ id: '00000000-0000-4000-8000-0000000000aa' }], rowCount: 1 };
      }
      if (q.includes('insert into due_billing_lines')) return { rows: [], rowCount: 1 };
      if (q.includes('from membership_freezes') || q.includes('from holds h')) return { rows: [], rowCount: 0 };
      throw new Error('unexpected sql');
    },
  };
  const report = await runDueBilling(db, { merchantOrSchool: 'waunakee', billingOn: '2027-01-01' });
  assert.equal(report.dryRun, true);
  assert.equal(report.submitted, false);
  assert.equal(report.charged, false);
  assert.equal(report.gatewayCalls, 0);
  assert.equal(report.chargeBlock, null);
  assert.equal(report.draftCount, 1);
  assert.equal(seen.some(sql => /insert into due_billing_runs/i.test(sql)), true);
  assert.equal(seen.some(sql => /insert into due_billing_lines/i.test(sql)), true);
  assert.equal(seen.some(sql => /insert into charges/i.test(sql)), false);
  const source = await readFile(join(root, '../src/due-billing.ts'), 'utf8');
  assert.equal(source.includes('attemptCharge'), false);
  assert.equal(source.includes('authorize.net'), false);
});

test('a missing bank profile falls back to a card, and a missing card falls back to a bank', () => {
  const cardOnly = draftsFor(
    [membership({ autopayMethod: 'bank', memberRef: '90008501' })],
    [saved({ methodType: 'card', paymentProfileId: '81000051', linkFamilyId: FAM_B, ownerFamilyId: FAM_B, linkSchoolId: 'waunakee' })],
  );
  assert.equal(cardOnly.length, 1);
  assert.equal(cardOnly[0].reason, 'no_saved_payment');

  const linkedCard = draftsFor(
    [membership({ autopayMethod: 'bank', memberRef: '90008502' })],
    [saved({
      methodType: 'card',
      paymentProfileId: '81000052',
      expMonth: 12,
      expYear: 2028,
      ownerFamilyId: FAM_B,
      linkFamilyId: FAM_A,
      linkSchoolId: 'waunakee',
      linkMerchantId: 'waunakee',
    })],
  );
  assert.equal(linkedCard[0].disposition, 'draft');
  assert.equal(linkedCard[0].method, 'card');
  assert.equal(linkedCard[0].fallbackFrom, 'bank');
  assert.equal(linkedCard[0].paymentProfileId, '81000052');
  assert.equal(linkedCard[0].feeCents, 290);

  const bankFallback = draftsFor(
    [membership({ autopayMethod: 'card', memberRef: '90008503' })],
    [saved({ methodType: 'bank', paymentProfileId: '81000053', expMonth: null, expYear: null })],
  );
  assert.equal(bankFallback[0].disposition, 'draft');
  assert.equal(bankFallback[0].method, 'bank');
  assert.equal(bankFallback[0].fallbackFrom, 'card');
  assert.equal(bankFallback[0].feeCents, 80);

  const expired = draftsFor(
    [membership({ autopayMethod: 'bank', memberRef: '90008504' })],
    [saved({ methodType: 'card', paymentProfileId: '81000054', expMonth: 11, expYear: 2026 })],
  );
  assert.equal(expired[0].disposition, 'held');
  assert.equal(expired[0].reason, 'no_saved_payment');
  assert.equal(expired[0].fallbackFrom, null);
});

test('a Go Ninja fallback uses the weekday of the method that is actually drafted', () => {
  const row = membership({
    locationId: 'goninjaW',
    planName: 'After School',
    billingCadence: 'weekly',
    autopayMethod: 'bank',
    nextBillOn: '2027-01-05',
    memberRef: '90008511',
    amountCents: 8900,
  });
  const card = saved({
    merchantLocationId: 'goninja_waunakee',
    methodType: 'card',
    paymentProfileId: '81000061',
    expMonth: 6,
    expYear: 2028,
    linkSchoolId: 'goninjaW',
    linkMerchantId: 'goninja_waunakee',
  });
  const weekdays = { card: 2, bank: 3 };
  const tuesday = buildDueDrafts({
    billingOn: '2027-01-05',
    merchantLocationId: 'goninja_waunakee',
    memberships: [row],
    profiles: [card],
    weekdays,
    familyRules: null,
    householdRules: [],
    fee,
  });
  assert.equal(tuesday.length, 1);
  assert.equal(tuesday[0].disposition, 'draft');
  assert.equal(tuesday[0].method, 'card');
  assert.equal(tuesday[0].fallbackFrom, 'bank');
  const wednesday = buildDueDrafts({
    billingOn: '2027-01-06',
    merchantLocationId: 'goninja_waunakee',
    memberships: [row],
    profiles: [card],
    weekdays,
    familyRules: null,
    householdRules: [],
    fee,
  });
  assert.equal(wednesday.length, 0);
});

test('migration 127 enables rls and does not add a client policy', async () => {
  const sql = await readFile(join(root, '../migrations/127_shared_payment_profiles.sql'), 'utf8');
  assert.match(sql, /payment_profile_links enable row level security/i);
  assert.match(sql, /merchant_draft_weekdays enable row level security/i);
  assert.match(sql, /due_billing_runs enable row level security/i);
  assert.match(sql, /due_billing_lines enable row level security/i);
  assert.equal(/create policy/i.test(sql), false);
  assert.match(sql, /payment profile link crosses merchants/);
  assert.match(sql, /gateway_calls = 0/);
});
