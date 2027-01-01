/**
 * Flex and monthly cancel dates. No database.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cancelNote, isFlexOrMonthly, paidThroughLastDay, CANCEL_ANYTIME_NOTE } from '../src/cancel-policy.ts';

test('flex and monthly are the cancel-anytime plans', () => {
  assert.equal(isFlexOrMonthly('monthly'), true);
  assert.equal(isFlexOrMonthly('every_4_weeks'), true);
  assert.equal(isFlexOrMonthly('yearly'), false);
  assert.equal(isFlexOrMonthly('prepaid_term'), false);
  assert.equal(isFlexOrMonthly(null, 'monthly'), true);
});

test('the last day is the paid-through day, or the day before the next bill', () => {
  assert.equal(paidThroughLastDay({ today: '2027-01-10', paidThroughOn: '2027-01-31', nextBillOn: '2027-02-01' }), '2027-01-31');
  assert.equal(paidThroughLastDay({ today: '2027-01-10', paidThroughOn: null, nextBillOn: '2027-02-01' }), '2027-01-31');
  assert.equal(paidThroughLastDay({ today: '2027-01-10', paidThroughOn: '2027-01-09', nextBillOn: '2027-01-10' }), '2027-01-10');
});

test('the cancel note names the last day and the current rate', () => {
  assert.match(CANCEL_ANYTIME_NOTE, /You can cancel anytime/);
  assert.equal(
    cancelNote('2027-01-31'),
    "You can cancel anytime. Your membership stays active through January 31, 2027. If you rejoin later, you'll join at the current rate.",
  );
});
