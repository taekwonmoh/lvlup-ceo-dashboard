/**
 * Jan 1 2027 draft gaps from the shadow run.
 * Synthetic members only. No gateway, no live database.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BillingFrequencyError,
  cadenceForPlan,
  isGoNinjaAfterschool,
  merchantAccountFor,
  snapToWeekday,
} from '../src/billing.ts';
import { previewBillingRun, reconcileSchools } from '../src/billing-run.ts';
import { applyGymdeskSchedules, parseStagingImport, scheduleImportedMember } from '../src/import-job.ts';
import { parseBillingSchedulesCsv } from '../src/gymdesk-export.ts';
import { parseMembersExport } from '../src/gymdesk.ts';
import { executeGymdeskLoad } from '../src/gymdesk-load-run.ts';
import { priceCharge } from '../src/billing-rules.ts';
import { runScheduledCharges } from '../src/recurring-billing.ts';
import { compareShadowDay } from '../src/shadow-billing.ts';

test('a stored monthly frequency is not rewritten to every 4 weeks by plan name', () => {
  assert.equal(cadenceForPlan({ name: 'Standard', interval: 'monthly' }), 'monthly');
  assert.equal(cadenceForPlan({ name: 'Leadership', interval: 'weekly' }), 'weekly');
  assert.equal(cadenceForPlan({ name: 'Standard', interval: 'every 2 weeks' }), 'every_2_weeks');
  assert.equal(cadenceForPlan({ name: 'Standard', interval: 'every 6 months' }), 'every_6_months');
  assert.equal(cadenceForPlan({ name: 'Mini-Tigers' }), 'monthly');
  assert.equal(cadenceForPlan({ name: 'Standard' }), 'every_4_weeks');
  assert.throws(() => cadenceForPlan({ name: 'Standard', interval: 'quarterly' }), BillingFrequencyError);
  assert.throws(() => cadenceForPlan({ name: 'Standard', interval: 'every 8 weeks' }), BillingFrequencyError);
});

test('the loader carries schedule frequency and a second plan, and reports blank ids', async () => {
  const members = [
    'member_id,first_name,last_name,status,email,location,plan,amount',
    '90007001,North,Sample,active,north.sample@example.test,Waunakee,Standard,209.00',
    '90007001,North,Sample,active,north.sample@example.test,Waunakee,Standard,209.00',
    ',Blank,Sample,active,blank.sample@example.test,Waunakee,Standard,100.00',
  ].join('\n') + '\n';
  const schedules = [
    'member_id,plan,amount,frequency,next_bill_on,location',
    '90007001,Standard,209.00,monthly,2026-12-03,Waunakee',
    '90007001,After School,30.00,weekly,2026-12-29,Waunakee',
    ',After School,30.00,weekly,2026-12-29,Waunakee',
    '90007002,Leadership,300.00,whenever,2026-12-01,DeForest',
  ].join('\n') + '\n';
  const parsed = parseMembersExport(members);
  assert.equal(parsed.blankMemberIds.length, 1);
  assert.equal(parsed.blankMemberIds[0].row, 4);
  assert.equal(parsed.rows[0].billingFrequency, null);

  const staged = parseStagingImport(members);
  const scheduleParse = parseBillingSchedulesCsv(schedules);
  const applied = applyGymdeskSchedules({
    members: staged.members,
    schedules: scheduleParse.rows,
    scheduleRejected: scheduleParse.rejected,
  });
  const standard = applied.members.find(row => row.memberId === '90007001' && row.plan === 'Standard');
  const extra = applied.members.find(row => row.memberId === '90007001' && row.plan === 'After School');
  assert.equal(standard?.billingCadence, 'monthly');
  assert.equal(extra?.billingCadence, 'weekly');
  assert.equal(applied.secondPlans, 1);
  assert.equal(applied.rejected.some(row => row.reason === 'unknown_frequency'), true);
  assert.ok(applied.blankMemberIds >= 1);

  const dir = await mkdtemp(join(tmpdir(), 'gymdesk-freq-'));
  try {
    await writeFile(join(dir, 'gymdesk-members.csv'), members);
    await writeFile(join(dir, 'gymdesk-billing-schedules.csv'), schedules);
    const loaded = await executeGymdeskLoad({
      dir,
      manifestPath: join(dir, 'manifest.json'),
      tier: 'full',
      commit: false,
      expectHost: '',
      databaseUrl: '',
    });
    assert.equal(loaded.code, 0, loaded.text);
    assert.match(loaded.text, /frequenciesApplied: [1-9]/);
    assert.match(loaded.text, /secondPlans: [1-9]/);
    assert.match(loaded.text, /blankMemberIds: [1-9]/);
    assert.match(loaded.text, /blankMemberIdRows: /);
    assert.equal(loaded.text.includes('North'), false);
    assert.equal(loaded.text.includes('blank.sample'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('stale next bill dates do not catch up, and a zero draft is skipped', () => {
  const preview = previewBillingRun({
    from: '2024-01-01',
    through: '2027-01-31',
    memberships: [
      {
        id: 'stale',
        memberId: '90007011',
        locationId: 'waunakee',
        plan: 'Standard',
        amountCents: 20900,
        cadence: 'monthly',
        nextBillOn: '2024-06-01',
        lastPaidOn: '2026-12-01',
        manualPayment: false,
        hasCard: true,
        imported: true,
        status: 'active',
      },
      {
        id: 'zero',
        memberId: '90007012',
        locationId: 'waunakee',
        plan: 'Comp',
        amountCents: 0,
        cadence: 'monthly',
        nextBillOn: '2027-01-01',
        manualPayment: false,
        hasCard: true,
        imported: true,
        status: 'active',
      },
      {
        id: 'free',
        memberId: '90007013',
        locationId: 'waunakee',
        plan: 'Standard',
        amountCents: 10000,
        discountBps: 10000,
        cadence: 'monthly',
        nextBillOn: '2027-01-01',
        manualPayment: false,
        hasCard: true,
        imported: true,
        status: 'active',
      },
    ],
  });
  assert.deepEqual(preview.drafts.map(row => [row.memberId, row.on]), [['90007011', '2027-01-01']]);
  assert.equal(preview.drafts.some(row => row.on < '2027-01-01'), false);
  assert.equal(preview.drafts.some(row => row.amountCents === 0), false);
});

test('Go Ninja after-school cards land on Tuesday and bank accounts on Wednesday', () => {
  assert.equal(isGoNinjaAfterschool('goninjaW', 'After School'), true);
  assert.equal(isGoNinjaAfterschool('waunakee', 'After School'), false);
  assert.equal(snapToWeekday('2027-01-01', 2), '2027-01-05');
  assert.equal(snapToWeekday('2027-01-01', 3), '2027-01-06');
  const card = previewBillingRun({
    from: '2027-01-01',
    through: '2027-01-31',
    memberships: [{
      id: 'as-card',
      memberId: '90007021',
      locationId: 'goninjaW',
      plan: 'After School',
      amountCents: 8900,
      cadence: 'weekly',
      nextBillOn: '2026-12-30',
      lastPaidOn: '2026-12-30',
      manualPayment: false,
      hasCard: true,
      autopayMethod: 'card',
      paymentMethodOnFile: true,
      imported: true,
      status: 'active',
    }],
  });
  assert.ok(card.drafts.length > 0);
  assert.ok(card.drafts.every(row => new Date(row.on + 'T00:00:00Z').getUTCDay() === 2));
  const bank = previewBillingRun({
    from: '2027-01-01',
    through: '2027-01-31',
    memberships: [{
      id: 'as-bank',
      memberId: '90007022',
      locationId: 'goninjaV',
      plan: 'After-school',
      amountCents: 8900,
      cadence: 'weekly',
      nextBillOn: '2026-12-30',
      lastPaidOn: '2026-12-30',
      manualPayment: false,
      hasCard: false,
      hasBankProfile: true,
      autopayMethod: 'bank',
      paymentMethodOnFile: true,
      imported: true,
      status: 'active',
    }],
  });
  assert.ok(bank.drafts.every(row => new Date(row.on + 'T00:00:00Z').getUTCDay() === 3));
});

test('Go Ninja household discounts price the second and third child', async () => {
  const second = await priceCharge({
    listCents: 10000,
    method: 'card',
    locationId: 'goninjaW',
    household: { program: 'afterschool', childKey: 'younger', enrolledChildKeys: ['older'] },
  });
  assert.equal(second.discountRule, 'household');
  assert.equal(second.tuitionCents, 9000);
  assert.equal(second.discountCents, 1000);
  const third = await priceCharge({
    listCents: 8000,
    method: 'bank',
    locationId: 'goninjaV',
    household: { program: 'afterschool', childKey: 'youngest', enrolledChildKeys: ['older', 'middle'] },
  });
  assert.equal(third.tuitionCents, 6400);
  assert.equal(third.feeCents, Math.round(6400 * 80 / 10000));
});

test('manual pay and a missing profile are flagged and never charged', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    calls.push(String(url));
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  const result = await runScheduledCharges(
    {
      BILLING_CHARGES_ENABLED: '1',
      AUTHORIZENET_MODE: 'sandbox',
      AUTHORIZENET_API_LOGIN_ID: 'sandbox-login',
      AUTHORIZENET_TRANSACTION_KEY: 'sandbox-transaction-key-123',
    },
    {
      due: [
        {
          id: 'manual',
          memberId: '90007031',
          locationId: 'waunakee',
          on: '2027-01-03',
          invoiceNumber: 'manual-1',
          amountCents: 20900,
          autopayMethod: 'card',
          manualPayment: true,
          profiles: [{ customerProfileId: '910000031', paymentProfileId: '810000031', methodType: 'card' }],
        },
        {
          id: 'nocard',
          memberId: '90007032',
          locationId: 'verona',
          on: '2027-01-03',
          invoiceNumber: 'nocard-1',
          amountCents: 18900,
          autopayMethod: 'card',
          profiles: [],
          hasCard: false,
          paymentMethodOnFile: false,
        },
        {
          id: 'zero',
          memberId: '90007033',
          locationId: 'eastmad',
          on: '2027-01-03',
          invoiceNumber: 'zero-1',
          amountCents: 0,
          autopayMethod: 'card',
          profiles: [{ customerProfileId: '910000033', paymentProfileId: '810000033', methodType: 'card' }],
        },
      ],
    },
    { fetch: fetchImpl },
  );
  assert.equal(calls.length, 0);
  assert.equal(result.charged, false);
  assert.equal(result.manualCount, 1);
  assert.equal(result.items.find(row => row.id === 'manual')?.needsStaff, true);
  assert.equal(result.items.find(row => row.id === 'nocard')?.outcome, 'payment_method_missing');
  assert.equal(result.items.find(row => row.id === 'nocard')?.needsStaff, true);
  assert.equal(result.items.find(row => row.id === 'zero')?.outcome, 'skipped_zero');
});

test('reconciliation is per merchant and keeps two plans apart', () => {
  assert.equal(merchantAccountFor('deforest').merchantLocationId, 'deforest');
  assert.equal(merchantAccountFor('goninjaW').merchantLocationId, 'goninja_waunakee');
  assert.equal(merchantAccountFor('goninjaV').merchantLocationId, 'goninja_verona');
  assert.notEqual(merchantAccountFor('goninjaW').merchantLocationId, 'waunakee');
  assert.notEqual(
    merchantAccountFor('goninjaW').merchantLocationId,
    merchantAccountFor('goninjaV').merchantLocationId,
  );
  const report = reconcileSchools({
    crm: [
      { memberId: '90007041', locationId: 'goninjaW', plan: 'Academy', amountCents: 8900 },
      { memberId: '90007041', locationId: 'goninjaW', plan: 'After School', amountCents: 3000 },
      { memberId: '90007042', locationId: 'deforest', plan: 'Standard', amountCents: 19900 },
    ],
    gymdesk: [
      { memberId: '90007041', locationId: 'goninjaW', plan: 'Academy', amountCents: 8900 },
      { memberId: '90007041', locationId: 'goninjaV', plan: 'Academy', amountCents: 8900 },
      { memberId: '90007041', locationId: 'waunakee', plan: 'Academy', amountCents: 8900 },
      { memberId: '90007042', locationId: 'waunakee', plan: 'Standard', amountCents: 19900 },
      { memberId: '90007042', locationId: 'deforest', plan: 'Standard', amountCents: 19900 },
    ],
  });
  const north = report.schools.find(row => row.locationId === 'goninja_waunakee');
  const south = report.schools.find(row => row.locationId === 'goninja_verona');
  const forest = report.schools.find(row => row.locationId === 'deforest');
  const waunakee = report.schools.find(row => row.locationId === 'waunakee');
  assert.equal(north?.matched.length, 1);
  assert.equal(north?.crmOnly.length, 1);
  assert.equal(south?.matched.length, 0);
  assert.equal(south?.gymdeskOnly.length, 1);
  assert.equal(forest?.matched.length, 1);
  assert.equal(forest?.gymdeskOnly.length, 0);
  assert.equal(waunakee?.matched.length, 0);
  assert.equal(waunakee?.gymdeskOnly.length, 2);
});

test('a shadow day matches two plans for one member instead of keeping the last id', () => {
  const report = compareShadowDay({
    on: '2027-01-05',
    merchantLocationId: 'goninja_waunakee',
    members: [
      {
        memberId: '90007051',
        locationId: 'goninjaW',
        plan: 'Academy',
        status: 'active',
        biller: 'lvlup',
        nextBillOn: '2027-01-05',
        paidThroughOn: null,
        amountCents: 8900,
        discountBps: 0,
        prepaid: false,
        hold: null,
      },
      {
        memberId: '90007051',
        locationId: 'goninjaW',
        plan: 'After School',
        status: 'active',
        biller: 'lvlup',
        nextBillOn: '2027-01-05',
        paidThroughOn: null,
        amountCents: 3000,
        discountBps: 0,
        prepaid: false,
        hold: null,
      },
    ],
    payments: [
      { memberId: '90007051', on: '2027-01-05', amountCents: 8900, status: 'approved', locationId: 'goninjaW' },
      { memberId: '90007051', on: '2027-01-05', amountCents: 3000, status: 'approved', locationId: 'goninjaW' },
    ],
  });
  assert.equal(report.matched.length, 2);
  assert.equal(report.amountMismatch.length, 0);
  assert.equal(report.wouldOnly.length, 0);
});

test('scheduleImportedMember still steps a monthly plan from the last paid date', () => {
  assert.equal(scheduleImportedMember({
    billingCadence: 'monthly',
    lastPaidOn: '2026-12-03',
    nextBillOn: '2024-06-01',
  }), '2027-01-03');
});
