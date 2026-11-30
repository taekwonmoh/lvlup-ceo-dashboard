import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BillingFrequencyError,
  cadenceForPlan,
  importedNextBillOn,
  membershipCadence,
  merchantAccountFor,
  nextBillOnAfterCutover,
  parseBillingFrequency,
  prepaidPaymentCount,
} from '../src/billing.ts';
import { billingRunGates, previewBillingRun, reconcileSchools } from '../src/billing-run.ts';
import { netTuitionCents } from '../src/shadow-billing.ts';
import { blankMemberIdReport, classifyPaymentMethod, isManualPayment, parseStagingImport, parseStagingMembers, scheduleImportedMember } from '../src/import-job.ts';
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

  const blanks = blankMemberIdReport({ rejected: parsed.rejected, members: parsed.members });
  assert.equal(blanks.count, 1);
  assert.equal(blanks.rows[0].row, 12);
  assert.equal(blanks.rows[0].email, 'blank.sample@example.test');
  assert.equal(blanks.rows[0].locationId, 'eastmad');
  const preview = previewBillingRun({
    from: '2027-01-01',
    through: '2027-01-31',
    blankMemberIdRows: blanks.rows,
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
      nextBillOn: scheduleImportedMember(row),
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
  assert.equal(preview.blankMemberIds, 1);
  assert.equal(preview.blankMemberIdRows[0].row, 12);
  assert.ok(preview.blocked.some(row => row.row === 12 && row.reasons.includes('blank_member_id')));
  assert.equal(preview.drafts.some(row => row.memberId == null || row.memberId === ''), false);
  assert.equal(preview.manual.length, 1);
  assert.equal(preview.manual[0].memberId, '90001009');
  const north = parsed.members.find(row => row.memberId === '90001001');
  assert.equal(north?.lastPaidOn, '2026-12-03');
  assert.equal(north?.nextBillOn, '2024-06-01');
  assert.equal(scheduleImportedMember(north!), '2027-01-03');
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
  assert.equal(gates.blankMemberIds, 1);
  assert.equal(gates.blankMemberIdRows[0].memberId, '');
  assert.match(gates.blankMemberIdRows[0].message, /blank/);
});

test('next payment date anchors every cadence, and last_paid_on wins', () => {
  const before = [
    { cadence: 'weekly' as const, next: '2026-12-18', expect: '2027-01-01' },
    { cadence: 'every_2_weeks' as const, next: '2026-12-11', expect: '2027-01-08' },
    { cadence: 'every_4_weeks' as const, next: '2026-12-04', expect: '2027-01-01' },
    { cadence: 'monthly' as const, next: '2026-11-20', expect: '2027-01-20' },
    { cadence: 'every_6_months' as const, next: '2026-08-01', expect: '2027-02-01' },
    { cadence: 'yearly' as const, next: '2026-06-15', expect: '2027-06-15' },
  ];
  for (const row of before) {
    assert.equal(importedNextBillOn({ cadence: row.cadence, nextPaymentOn: row.next }), row.expect, row.cadence);
    const joined = nextBillOnAfterCutover({ cadence: row.cadence, anchor: '2024-01-15' });
    assert.notEqual(row.expect, joined, row.cadence + ' must not follow the join date');
  }
  const kept = [
    { cadence: 'weekly' as const, next: '2027-01-08' },
    { cadence: 'every_2_weeks' as const, next: '2027-01-15' },
    { cadence: 'every_4_weeks' as const, next: '2027-01-29' },
    { cadence: 'monthly' as const, next: '2027-02-01' },
    { cadence: 'every_6_months' as const, next: '2027-03-01' },
    { cadence: 'yearly' as const, next: '2027-01-01' },
  ];
  for (const row of kept) {
    assert.equal(importedNextBillOn({ cadence: row.cadence, nextPaymentOn: row.next }), row.next, row.cadence);
  }
  assert.equal(importedNextBillOn({
    cadence: 'monthly',
    lastPaidOn: '2026-12-10',
    nextPaymentOn: '2027-01-20',
  }), '2027-01-10');
  assert.equal(importedNextBillOn({
    cadence: 'every_6_months',
    lastPaidOn: '2026-01-01',
    nextPaymentOn: '2027-03-01',
  }), '2027-01-01');
  assert.equal(importedNextBillOn({
    cadence: 'weekly',
    lastPaidOn: '2027-01-05',
    nextPaymentOn: '2027-01-05',
  }), '2027-01-12');
  assert.equal(importedNextBillOn({ cadence: 'monthly' }), null);

  const text = [
    'member_id,first_name,last_name,status,joined,email,location,plan,amount,frequency,last_paid_on,next_payment_date,payment_method',
    '90002001,Robin,Sample,active,2024-01-15,robin.sample@example.test,Waunakee,Weekly,25.00,weekly,,2026-12-18,card',
    '90002002,Reed,Sample,active,2024-01-15,reed.sample@example.test,Waunakee,Two Week,40.00,every 2 weeks,,2026-12-11,card',
    '90002003,Remy,Sample,active,2024-01-15,remy.sample@example.test,East Madison,Four Week,209.00,every 4 weeks,,2026-12-04,card',
    '90002004,Riley,Sample,active,2024-01-15,riley.sample@example.test,Verona,Standard,199.00,monthly,,2026-11-20,card',
    '90002005,Rowan,Sample,active,2024-01-15,rowan.sample@example.test,DeForest,Leadership,300.00,every 6 months,,2026-08-01,card',
    '90002006,Ryan,Sample,active,2024-01-15,ryan.sample@example.test,DeForest,Legacy Year,500.00,yearly,,2026-06-15,card',
    '90002007,Rue,Sample,active,2024-01-15,rue.sample@example.test,Waunakee,Standard,209.00,monthly,,03/01/2027,card',
    '90002008,Wren,Sample,active,2020-01-01,wren.sample@example.test,Waunakee,Standard,209.00,monthly,2026-12-10,2027-01-20,card',
    '90002009,Noa,Sample,active,2024-06-01,noa.sample@example.test,Verona,Standard,150.00,weekly,,,card',
    '90002010,Nico,Sample,active,2023-04-04,nico.sample@example.test,DeForest,Standard,150.00,monthly,yesterday,,card',
  ].join('\n');
  const parsed = parseStagingImport(text);
  assert.equal(parsed.rejected.length, 2);
  const missing = parsed.rejected.find(row => row.memberId === '90002009');
  assert.equal(missing?.reason, 'missing_bill_date');
  assert.equal(missing?.row, 10);
  assert.match(missing?.message || '', /scheduled date of the last tuition draft/);
  assert.match(missing?.message || '', /next_payment_date/);
  assert.match(missing?.message || '', /join date is not used/);
  const unreadable = parsed.rejected.find(row => row.memberId === '90002010');
  assert.equal(unreadable?.reason, 'missing_bill_date');
  assert.match(unreadable?.message || '', /yesterday/);
  assert.equal(parsed.members.some(row => row.memberId === '90002009'), false);
  assert.throws(() => parseStagingMembers(text), /no scheduled last-paid date/);
  const scheduled = Object.fromEntries(parsed.members.map(row => [row.memberId, scheduleImportedMember(row)]));
  assert.equal(scheduled['90002001'], '2027-01-01');
  assert.equal(scheduled['90002002'], '2027-01-08');
  assert.equal(scheduled['90002003'], '2027-01-01');
  assert.equal(scheduled['90002004'], '2027-01-20');
  assert.equal(scheduled['90002005'], '2027-02-01');
  assert.equal(scheduled['90002006'], '2027-06-15');
  assert.equal(parsed.members.find(row => row.memberId === '90002007')?.nextBillOn, '2027-03-01');
  assert.equal(scheduled['90002007'], '2027-03-01');
  assert.equal(parsed.members.find(row => row.memberId === '90002008')?.lastPaidOn, '2026-12-10');
  assert.equal(scheduled['90002008'], '2027-01-10');

  const billOn = parseStagingImport([
    'member_id,first_name,last_name,email,location,plan,amount,frequency,next_bill_on,payment_method',
    '90002016,Lane,Sample,lane.sample@example.test,Verona,Standard,150.00,yearly,2027-04-01,card',
  ].join('\n'));
  assert.equal(billOn.rejected.length, 0);
  assert.equal(billOn.members[0].nextBillOn, '2027-04-01');
  assert.equal(scheduleImportedMember(billOn.members[0]), '2027-04-01');
});

test('a dropped blank member id is still on the billing-run gate report', () => {
  const text = [
    'member_id,first_name,last_name,status,joined,email,location,plan,amount,frequency,next_payment_date,payment_method',
    ',Blank,Sample,active,2025-04-01,blank.sample@example.test,East Madison,Standard,100.00,monthly,2027-01-04,card',
    '90002015,Sky,Sample,active,2024-01-15,sky.sample@example.test,East Madison,Standard,100.00,monthly,2027-01-04,card',
  ].join('\n');
  const parsed = parseStagingImport(text);
  assert.equal(parsed.members.length, 1);
  assert.equal(parsed.rejected[0].reason, 'blank_member_id');
  assert.equal(parsed.rejected[0].row, 2);
  const blanks = blankMemberIdReport({ rejected: parsed.rejected, members: parsed.members });
  assert.equal(blanks.count, 1);
  assert.equal(blanks.rows[0].row, 2);
  assert.equal(blanks.rows[0].email, 'blank.sample@example.test');
  assert.equal(blanks.rows[0].plan, 'Standard');
  assert.equal(blanks.rows[0].locationId, 'eastmad');
  const hidden = billingRunGates(parsed.members.map(row => ({
    id: row.memberId,
    memberId: row.memberId,
    locationId: row.locationId,
    plan: row.plan,
    email: row.email,
    amountCents: row.amountCents,
    cadence: row.billingCadence || 'monthly',
    nextBillOn: scheduleImportedMember(row),
    manualPayment: false,
    hasCard: true,
    imported: true,
  })));
  assert.equal(hidden.blankMemberIds, 0);
  const gates = billingRunGates(hidden.ready, blanks.rows);
  assert.equal(gates.blankMemberIds, 1);
  assert.equal(gates.blankMemberIdRows[0].row, 2);
  assert.ok(gates.blocked.some(row => row.row === 2 && row.reasons.includes('blank_member_id') && row.memberId == null));
  const preview = previewBillingRun({
    from: '2027-01-01',
    through: '2027-01-31',
    blankMemberIdRows: blanks.rows,
    memberships: hidden.ready,
  });
  assert.equal(preview.blankMemberIds, 1);
  assert.equal(preview.blankMemberIdRows[0].row, 2);
  assert.deepEqual(preview.drafts.map(row => row.memberId), ['90002015']);
  assert.deepEqual(preview.drafts.map(row => row.on), ['2027-01-04']);
  const passedIn = blankMemberIdReport({
    members: [{ memberId: ' ', locationId: 'verona', plan: 'Standard', email: 'blank.sample@example.test' }],
  });
  assert.equal(passedIn.count, 1);
  assert.equal(passedIn.rows[0].row, null);
  assert.equal(passedIn.rows[0].locationId, 'verona');
});

test('gymdesk payment_method_type keeps manual payers off the card draft', () => {
  assert.equal(classifyPaymentMethod('Manual'), 'manual');
  assert.equal(classifyPaymentMethod('MANUAL'), 'manual');
  assert.equal(classifyPaymentMethod('ACH-manual'), 'manual');
  assert.equal(classifyPaymentMethod('Credit Card'), 'card');
  assert.equal(classifyPaymentMethod('credit_card'), 'card');
  assert.equal(classifyPaymentMethod('venmo'), 'unknown');
  assert.equal(classifyPaymentMethod(''), 'blank');
  assert.equal(isManualPayment('Manual'), true);
  assert.equal(isManualPayment('cash'), true);
  assert.equal(isManualPayment('check'), true);
  assert.equal(isManualPayment('ACH-manual'), true);
  assert.equal(isManualPayment('card'), false);
  assert.equal(isManualPayment('Credit Card'), false);

  const text = [
    'member_id,first_name,last_name,email,location,plan,amount,frequency,next_payment_date,payment_method_type,card_on_file',
    '90003001,Mina,Sample,mina.sample@example.test,Waunakee,Standard,209.00,monthly,2027-01-15,Manual,yes',
    '90003002,Cara,Sample,cara.sample@example.test,Waunakee,Standard,209.00,monthly,2027-01-15,Credit Card,yes',
    '90003003,Cal,Sample,cal.sample@example.test,Verona,Standard,179.00,monthly,2027-01-15,cash,yes',
    '90003004,Chet,Sample,chet.sample@example.test,Verona,Standard,179.00,monthly,2027-01-15,check,yes',
    '90003005,Asha,Sample,asha.sample@example.test,East Madison,Standard,189.00,monthly,2027-01-15,ACH-manual,yes',
  ].join('\n');
  const parsed = parseStagingImport(text);
  assert.equal(parsed.rejected.length, 0);
  assert.equal(parsed.members.find(row => row.memberId === '90003001')?.manualPayment, true);
  assert.equal(parsed.members.find(row => row.memberId === '90003002')?.manualPayment, false);
  assert.equal(parsed.members.find(row => row.memberId === '90003003')?.manualPayment, true);
  assert.equal(parsed.members.find(row => row.memberId === '90003004')?.manualPayment, true);
  assert.equal(parsed.members.find(row => row.memberId === '90003005')?.manualPayment, true);

  const gates = billingRunGates(parsed.members.map(row => ({
    id: row.memberId,
    memberId: row.memberId,
    locationId: row.locationId,
    plan: row.plan,
    email: row.email,
    amountCents: row.amountCents,
    cadence: row.billingCadence || 'monthly',
    nextBillOn: scheduleImportedMember(row),
    manualPayment: row.manualPayment,
    hasCard: row.cardOnFile,
    imported: true,
  })));
  for (const memberId of ['90003001', '90003003', '90003004', '90003005']) {
    assert.equal(gates.ready.some(row => row.memberId === memberId), false, memberId);
    assert.ok(gates.blocked.some(row => row.memberId === memberId && row.reasons.includes('manual_payment')), memberId);
  }
  assert.deepEqual(gates.blocked.find(row => row.memberId === '90003001')?.reasons, ['manual_payment']);
  assert.ok(gates.ready.some(row => row.memberId === '90003002'));
  assert.equal(gates.blocked.some(row => row.memberId === '90003002'), false);

  const spaced = parseStagingImport([
    'member_id,first_name,last_name,email,location,plan,amount,billing frequency,next payment date,Payment Method Type,card_on_file',
    '90003031,Moe,Sample,moe.sample@example.test,Waunakee,Standard,209.00,monthly,2027-01-15,MANUAL,yes',
  ].join('\n'));
  assert.equal(spaced.rejected.length, 0);
  assert.equal(spaced.members[0].manualPayment, true);
  assert.equal(spaced.members[0].billingCadence, 'monthly');
  assert.ok(billingRunGates([{
    id: '90003031',
    memberId: '90003031',
    locationId: spaced.members[0].locationId,
    plan: spaced.members[0].plan,
    amountCents: spaced.members[0].amountCents,
    cadence: 'monthly',
    nextBillOn: scheduleImportedMember(spaced.members[0]),
    manualPayment: spaced.members[0].manualPayment,
    hasCard: true,
    imported: true,
  }]).blocked.some(row => row.reasons.includes('manual_payment')));

  const missing = parseStagingImport([
    'member_id,first_name,last_name,email,location,plan,amount,frequency,next_payment_date,card_on_file',
    '90003011,Nell,Sample,nell.sample@example.test,Waunakee,Standard,209.00,monthly,2027-01-15,yes',
    '90003012,Ned,Sample,ned.sample@example.test,Verona,Standard,179.00,weekly,2027-01-08,yes',
  ].join('\n'));
  assert.equal(missing.members.length, 0);
  assert.equal(missing.rejected.length, 2);
  assert.ok(missing.rejected.every(row => row.reason === 'missing_payment_method'));
  assert.match(missing.rejected[0].message, /payment_method_type/);
  assert.match(missing.rejected[0].message, /not defaulted to a card/);
  assert.throws(() => parseStagingMembers([
    'member_id,first_name,last_name,email,location,plan,amount,frequency,next_payment_date',
    '90003011,Nell,Sample,nell.sample@example.test,Waunakee,Standard,209.00,monthly,2027-01-15',
  ].join('\n')), /payment_method_type/);

  const membership = parseStagingImport([
    'member_id,first_name,last_name,email,location,plan,amount,membership',
    '90003013,Morgan,Sample,morgan.sample@example.test,DeForest,Standard,189.00,Leadership',
  ].join('\n'));
  assert.equal(membership.members.length, 0);
  assert.equal(membership.rejected[0].reason, 'missing_payment_method');

  const unknown = parseStagingImport([
    'member_id,first_name,last_name,email,location,plan,amount,frequency,next_payment_date,payment_method_type,card_on_file',
    '90003021,Uma,Sample,uma.sample@example.test,Waunakee,Standard,209.00,monthly,2027-01-15,venmo,yes',
  ].join('\n'));
  assert.equal(unknown.members.length, 0);
  assert.equal(unknown.rejected[0].reason, 'unknown_payment_method');
  assert.equal(unknown.rejected[0].row, 2);
  assert.match(unknown.rejected[0].message, /venmo/);
  assert.match(unknown.rejected[0].message, /not defaulted to a card/);

  const blankPay = parseStagingImport([
    'member_id,first_name,last_name,email,location,plan,amount,frequency,next_payment_date,payment_method_type',
    '90003022,Blair,Sample,blair.sample@example.test,East Madison,Standard,189.00,monthly,2027-01-15,',
  ].join('\n'));
  assert.equal(blankPay.members.length, 0);
  assert.equal(blankPay.rejected[0].reason, 'missing_payment_method');
  assert.match(blankPay.rejected[0].message, /blank/);
  assert.match(blankPay.rejected[0].message, /not defaulted to a card/);

  const roster = parseStagingImport([
    'member_id,first_name,last_name,email,location,plan,amount',
    '90003051,Pat,Sample,pat.sample@example.test,Waunakee,Standard,209.00',
  ].join('\n'));
  assert.equal(roster.rejected.length, 0);
  assert.equal(roster.members.length, 1);
  assert.equal(roster.members[0].billingCadence, null);
  assert.equal(roster.members[0].manualPayment, false);
});
