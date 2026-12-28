import assert from 'node:assert/strict';
import test from 'node:test';
import { recurringInvoiceNumber, shareInvoiceNumber } from '../src/billing-plan.ts';
import { recurringClaimKey, shareClaimKey } from '../src/payments-ledger.ts';
import { agreementGap, shareCents, splitFor, type FamilySplit, type SplitAgreement, type SplitTerms } from '../src/split-terms.ts';

const percent = (firstPercent: number) => ({ shareKind: 'percent' as const, firstPercent, fixedSlot: null, fixedCents: null });
const fixed = (fixedSlot: 1 | 2, fixedCents: number) => ({ shareKind: 'fixed' as const, firstPercent: null, fixedSlot, fixedCents });

test('two shares always add up to the bill, and payer 1 has the odd cent', () => {
  for (let cents = 1; cents <= 30000; cents += cents < 300 ? 1 : 37) {
    for (let first = 0; first <= 100; first += 1) {
      const [one, two] = shareCents(percent(first), cents);
      assert.equal(one + two, cents);
      assert.ok(one >= 0 && two >= 0 && Number.isInteger(one) && Number.isInteger(two));
      if (first === 50) assert.ok(one - two === cents % 2);
    }
  }
  assert.deepEqual(shareCents(percent(50), 20900), [10450, 10450]);
  assert.deepEqual(shareCents(percent(50), 20901), [10451, 10450]);
  assert.deepEqual(shareCents(percent(100), 20900), [20900, 0]);
  assert.deepEqual(shareCents(percent(0), 20900), [0, 20900]);
});

test('a fixed amount is paid first, and never more than the bill', () => {
  assert.deepEqual(shareCents(fixed(1, 10000), 20900), [10000, 10900]);
  assert.deepEqual(shareCents(fixed(2, 10000), 20900), [10900, 10000]);
  assert.deepEqual(shareCents(fixed(2, 10000), 8000), [0, 8000]);
});

test('each share has its own invoice number and key', () => {
  const id = '11111111-2222-4333-8444-abcdef123456';
  const [one, two] = [shareInvoiceNumber(id, '2027-02-01', 1), shareInvoiceNumber(id, '2027-02-01', 2)];
  assert.equal(one, 's' + recurringInvoiceNumber(id, '2027-02-01').slice(1));
  assert.equal(two[0], 't');
  assert.ok(one.length <= 19);
  assert.equal(shareClaimKey(id, '2027-02-01', 2), recurringClaimKey(id, '2027-02-01') + ':2');
});

const terms = (over: Partial<SplitTerms>): SplitTerms => ({
  id: 'a', familyId: 'f', memberId: null, locationId: 'waunakee', ...percent(50), startOn: '2027-02-01', chargeBy: null, endsOn: null, afterEnd: null, afterEndAt: null, otherBillsGuardianId: null, wholeBill: null, createdAt: '', moved: {}, payers: [], ...over,
});
const family = (...rows: SplitTerms[]): FamilySplit => ({ terms: rows, separate: true, otherBillsGuardianId: null, otherBillsTermsId: rows[0].id, owners: new Map(), methods: new Map(), unownedAt: new Set() });

test('which terms a bill is under', () => {
  const all = family(terms({}));
  assert.equal(splitFor(undefined, ['m1'], '2027-02-01'), undefined);
  assert.equal(splitFor(all, ['m1'], '2027-01-31'), undefined);
  assert.equal(splitFor(all, ['m1'], '2027-02-01')?.state, 'on');
  assert.equal(splitFor(family(terms({ memberId: 'm2' })), ['m1'], '2027-02-01'), undefined);
  // On one membership, one student is split and the other is not.
  assert.equal(splitFor(family(terms({ memberId: 'm2' })), ['m1', 'm2'], '2027-02-01')?.state, 'unclear');
  const ended = { endsOn: '2027-04-01' };
  assert.equal(splitFor(family(terms(ended)), ['m1'], '2027-03-31')?.state, 'on');
  assert.equal(splitFor(family(terms(ended)), ['m1'], '2027-04-01')?.state, 'choose');
  assert.equal(splitFor(family(terms({ ...ended, afterEnd: 'one_family_bill' })), ['m1'], '2027-04-01'), undefined);
  // The newest terms count. The student left out still waits for somebody to choose.
  const changed = family(terms({ id: 'b', memberId: 'm1', startOn: '2027-04-01' }), terms(ended));
  assert.equal(splitFor(changed, ['m1'], '2027-05-01')?.terms.id, 'b');
  assert.equal(splitFor(changed, ['m2'], '2027-05-01')?.state, 'choose');
  assert.equal(splitFor(changed, ['m1'], '2027-03-01')?.terms.id, 'a');
});

test('an agreement covers a bill only at the same price, rhythm, and date', () => {
  const agreed: SplitAgreement = {
    id: 'x', profileId: null, how: 'portal', agreedOn: '2027-01-10', createdAt: '', firstChargeOn: '2027-02-01',
    terms: [{ membershipId: 'ms', cadence: 'monthly', from: '2027-02-01', priceCents: 20900, shareCents: 10450 }, { membershipId: 'ms', cadence: 'monthly', from: '2027-05-01', priceCents: 21900, shareCents: 10950 }],
  };
  const bill = { membershipId: 'ms', cadence: 'monthly', dueOn: '2027-02-01', cents: 10450 };
  assert.equal(agreementGap(agreed, bill), null);
  assert.equal(agreementGap(agreed, { ...bill, cents: 9000 }), null);
  assert.equal(agreementGap(agreed, { ...bill, cents: 10451 }), 'share_over_agreed');
  assert.equal(agreementGap(agreed, { ...bill, cents: 10950 }), 'share_over_agreed');
  assert.equal(agreementGap(agreed, { ...bill, dueOn: '2027-05-01', cents: 10950 }), null);
  assert.equal(agreementGap(agreed, { ...bill, cadence: 'every_4_weeks' }), 'share_not_agreed');
  assert.equal(agreementGap(agreed, { ...bill, membershipId: 'other' }), 'share_not_agreed');
  assert.equal(agreementGap(null, bill), 'share_not_agreed');
  assert.equal(agreementGap({ ...agreed, firstChargeOn: null }, bill), 'share_date_not_told');
  assert.equal(agreementGap({ ...agreed, firstChargeOn: '2027-03-01' }, bill), 'share_date_not_told');
});
