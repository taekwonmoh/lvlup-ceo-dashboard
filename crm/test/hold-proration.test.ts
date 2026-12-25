/**
 * Pure hold proration. Synthetic amounts only. No names, no cards, no gateway.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extendedThrough,
  monthlyHoldFeeDue,
  previewEarlyResume,
  previewHold,
} from '../src/hold-proration.ts';

test('4-week keep-day skips the in-window bill and prorates the gap to the next bill day', () => {
  const preview = previewHold({
    startOn: '2026-03-02',
    endOn: '2026-03-15',
    cycle: 'every_4_weeks',
    amountCents: 2800,
    nextBillOn: '2026-03-02',
    billingMode: 'keep_day_prorate',
  });
  assert.equal(preview.billingMode, 'keep_day_prorate');
  assert.equal(preview.cycle, 'every_4_weeks');
  assert.equal(preview.holdDays, 14);
  assert.deepEqual(preview.skippedCharges, [{ on: '2026-03-02', amountCents: 2800 }]);
  assert.equal(preview.nextBillBefore, '2026-03-02');
  assert.equal(preview.nextBillAfter, '2026-03-30');
  assert.equal(preview.resumeOn, '2026-03-16');
  assert.equal(preview.resumeProrationCents, 1400);
  assert.equal(preview.prorationCreditCents, 0);
  assert.equal(preview.holdFeeCents, 0);
});

test('4-week keep-day credits frozen days already paid in the cycle', () => {
  const preview = previewHold({
    startOn: '2026-03-16',
    endOn: '2026-03-29',
    cycle: '4-week',
    amountCents: 2800,
    nextBillOn: '2026-03-30',
    paidThroughOn: '2026-03-29',
    applyCredit: true,
  });
  assert.equal(preview.prorationCreditCents, 1400);
  assert.equal(preview.skippedCharges.length, 0);
  assert.equal(preview.nextBillAfter, '2026-03-30');
  assert.equal(preview.resumeProrationCents, 0);
});

test('2-week keep-day prorates a half cycle and a half-cycle credit', () => {
  const charge = previewHold({
    startOn: '2026-03-02',
    endOn: '2026-03-08',
    cycle: 'every_2_weeks',
    amountCents: 1400,
    nextBillOn: '2026-03-02',
  });
  assert.equal(charge.holdDays, 7);
  assert.deepEqual(charge.skippedCharges, [{ on: '2026-03-02', amountCents: 1400 }]);
  assert.equal(charge.nextBillAfter, '2026-03-16');
  assert.equal(charge.resumeProrationCents, 700);

  const credit = previewHold({
    startOn: '2026-03-09',
    endOn: '2026-03-15',
    cycle: '2-week',
    amountCents: 1400,
    nextBillOn: '2026-03-16',
    paidThroughOn: '2026-03-15',
  });
  assert.equal(credit.prorationCreditCents, 700);
  assert.equal(credit.skippedCharges.length, 0);
});

test('monthly keep-day credits paid days and charges the gap through the next bill day', () => {
  const preview = previewHold({
    startOn: '2026-03-01',
    endOn: '2026-03-10',
    cycle: 'monthly',
    amountCents: 3100,
    nextBillOn: '2026-04-01',
    paidThroughOn: '2026-03-31',
  });
  assert.equal(preview.prorationCreditCents, 1000);
  assert.equal(preview.resumeOn, '2026-03-11');
  assert.equal(preview.resumeProrationCents, 2100);
  assert.equal(preview.nextBillAfter, '2026-04-01');
  assert.equal(preview.skippedCharges.length, 0);
});

test('a member discount is applied before the prorated credit', () => {
  const preview = previewHold({
    startOn: '2026-03-16',
    endOn: '2026-03-29',
    cycle: 'every_4_weeks',
    amountCents: 2800,
    discountBps: 1000,
    nextBillOn: '2026-03-30',
    paidThroughOn: '2026-03-29',
  });
  assert.equal(preview.netCycleCents, 2520);
  assert.equal(preview.prorationCreditCents, 1260);
});

test('shift moves the next bill by the exact hold length and does not prorate', () => {
  const preview = previewHold({
    startOn: '2026-03-02',
    endOn: '2026-03-11',
    cycle: 'every_4_weeks',
    amountCents: 2800,
    nextBillOn: '2026-03-02',
    billingMode: 'shift',
    paidThroughOn: '2026-03-29',
    applyCredit: true,
  });
  assert.equal(preview.holdDays, 10);
  assert.equal(preview.nextBillAfter, '2026-03-12');
  assert.equal(preview.prorationCreditCents, 0);
  assert.equal(preview.resumeProrationCents, 0);
  assert.deepEqual(preview.skippedCharges, []);
});

test('prepaid extension follows the hold length only when extend membership is on', () => {
  const extended = previewHold({
    startOn: '2026-07-01',
    endOn: '2026-07-10',
    cycle: 'prepaid_term',
    amountCents: 60000,
    endsOn: '2026-06-30',
    extendMembership: true,
  });
  assert.equal(extended.prepaidExtensionDays, 10);
  assert.equal(extendedThrough('2026-06-30', extended.prepaidExtensionDays), '2026-07-10');
  assert.equal(extended.skippedCharges.length, 0);

  const kept = previewHold({
    startOn: '2026-07-01',
    endOn: '2026-07-10',
    cycle: 'fixed_term',
    amountCents: 60000,
    extendMembership: false,
  });
  assert.equal(kept.prepaidExtensionDays, 0);
});

test('an indefinite hold does not invent a next bill or a prepaid extension', () => {
  const preview = previewHold({
    startOn: '2026-04-01',
    indefinite: true,
    cycle: 'monthly',
    amountCents: 20900,
    nextBillOn: '2026-04-15',
    holdFeeCents: 1500,
  });
  assert.equal(preview.indefinite, true);
  assert.equal(preview.nextBillAfter, null);
  assert.equal(preview.prepaidExtensionDays, 0);
  assert.equal(preview.holdDays, 0);
  assert.equal(preview.holdFeeCents, 1500);
  assert.deepEqual(preview.skippedCharges, [{ on: '2026-04-15', amountCents: 20900 }]);
});

test('apply credit off leaves a paid overlap uncredited', () => {
  const preview = previewHold({
    startOn: '2026-03-16',
    endOn: '2026-03-29',
    cycle: 'every_4_weeks',
    amountCents: 2800,
    nextBillOn: '2026-03-30',
    paidThroughOn: '2026-03-29',
    applyCredit: false,
  });
  assert.equal(preview.prorationCreditCents, 0);
});

test('early resume shortens the frozen window and recalculates the gap', () => {
  const full = previewHold({
    startOn: '2026-03-02',
    endOn: '2026-03-15',
    cycle: 'every_4_weeks',
    amountCents: 2800,
    nextBillOn: '2026-03-02',
  });
  const early = previewEarlyResume({
    startOn: '2026-03-02',
    endOn: '2026-03-15',
    cycle: 'every_4_weeks',
    amountCents: 2800,
    nextBillOn: '2026-03-02',
    resumeOn: '2026-03-09',
  });
  assert.equal(full.resumeProrationCents, 1400);
  assert.equal(early.holdDays, 7);
  assert.equal(early.resumeOn, '2026-03-09');
  assert.equal(early.resumeProrationCents, 2100);
  assert.equal(early.nextBillAfter, '2026-03-30');
});

test('freezing one sibling clears that charge and leaves the primary active', () => {
  const primary = '00000000-0000-4000-8000-0000000000a1';
  const frozen = '00000000-0000-4000-8000-0000000000b2';
  const preview = previewHold({
    startOn: '2026-04-01',
    endOn: '2026-04-30',
    cycle: 'monthly',
    amountCents: 8000,
    nextBillOn: '2026-04-01',
    membershipId: frozen,
    familyRule: { percentOff: 10, startsAtMember: 2 },
    siblings: [
      { membershipId: primary, amountCents: 10000 },
      { membershipId: frozen, amountCents: 8000 },
    ],
  });
  const impact = preview.familyDiscountImpact;
  assert.equal(impact.payerStillActive, true);
  assert.equal(impact.frozenChargeCleared, true);
  assert.equal(impact.placesBefore.find(row => row.membershipId === frozen)?.discountCents, 800);
  assert.equal(impact.placesAfter.length, 1);
  assert.equal(impact.placesAfter[0].membershipId, primary);
  assert.equal(impact.placesAfter[0].discountCents, 0);
  assert.equal(preview.netCycleCents, 7200);
  assert.equal(preview.skippedCharges[0].amountCents, 7200);
});

test('the monthly hold fee lands on the anchor day inside the window', () => {
  assert.equal(monthlyHoldFeeDue({
    billingOn: '2026-04-15',
    startOn: '2026-04-02',
    endOn: '2026-05-20',
    anchorOn: '2026-03-15',
  }), true);
  assert.equal(monthlyHoldFeeDue({
    billingOn: '2026-04-14',
    startOn: '2026-04-02',
    endOn: '2026-05-20',
    anchorOn: '2026-03-15',
  }), false);
  assert.equal(monthlyHoldFeeDue({
    billingOn: '2026-05-21',
    startOn: '2026-04-02',
    endOn: '2026-05-20',
    anchorOn: '2026-03-15',
  }), false);
});

test('a price paid 6 or 12 months at a time moves by the days on hold, whatever way was asked for', async () => {
  const context: any = {};
  context.window = context;
  const { readFileSync } = await import('node:fs');
  const vm = await import('node:vm');
  vm.runInNewContext(readFileSync(new URL('../ui/hold-sheet.js', import.meta.url), 'utf8'), context);
  for (const cycle of ['every_6_months', 'yearly']) {
    for (const [startOn, endOn, after] of [['2027-06-22', '2027-07-22', '2027-07-28'], ['2027-02-01', '2027-04-02', '2027-08-27'], ['2027-07-01', '2027-07-10', '2027-06-27']]) {
      const ask = { startOn, endOn, cycle, amountCents: 110000, nextBillOn: '2027-06-27', paidThroughOn: '2027-06-26', billingMode: 'keep_day_prorate', applyCredit: true };
      const server = previewHold(ask as any);
      assert.deepEqual([server.billingMode, server.nextBillAfter, server.resumeProrationCents, server.prorationCreditCents, server.skippedCharges.length], ['shift', after, 0, 0, 0]);
      const screen = context.CrmHoldSheet.preview(ask);
      assert.deepEqual([screen.nextBillAfter, screen.resumeProrationCents, screen.prorationCreditCents], [after, 0, 0], 'the screen shows the same');
    }
  }
});
