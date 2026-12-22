import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyBonusMonth,
  draftConfirmsReferral,
  isSelfReferral,
  monthsToGrant,
  paintReferralSchedule,
  referralBonusApplies,
  referralCodeFrom,
  referralNotice,
  referralStats,
  reversibleUntil,
  shareLink,
  withinReversalWindow,
} from '../src/referral-bonus.ts';

test('a share link keeps the code in ref and bonus months skip tuition only', () => {
  assert.equal(shareLink('ab12cd34').shareUrl, 'https://lvlupma.com/book?ref=AB12CD34');
  assert.equal(referralCodeFrom({ ref: 'ab12cd34' }), 'AB12CD34');
  assert.equal(referralCodeFrom({}, { get: () => 'zx98' }), 'ZX98');
  assert.equal(isSelfReferral({ referrerFamilyId: 'a', referredFamilyId: 'a' }), true);
  assert.equal(isSelfReferral({
    referrerFamilyId: 'a',
    referredEmail: 'Jordan.Sample@example.test',
    referrerEmails: ['jordan.sample@example.test'],
  }), true);
  assert.equal(isSelfReferral({
    referrerFamilyId: 'a',
    referredFamilyId: 'b',
    referredEmail: 'parker.sample@example.test',
    referrerEmails: ['jordan.sample@example.test'],
  }), false);
  assert.equal(referralBonusApplies({ kind: 'tuition' }), true);
  assert.equal(referralBonusApplies({ kind: 'retail' }), false);
  assert.equal(referralBonusApplies({ kind: 'tuition', category: 'Pro Shop' }), false);
  assert.deepEqual(applyBonusMonth({ chargeCents: 6000, pending: true, kind: 'tuition' }), {
    chargeCents: 0,
    waivedCents: 6000,
    description: 'Referral bonus month',
  });
  assert.equal(applyBonusMonth({ chargeCents: 6000, pending: true, kind: 'retail' }).waivedCents, 0);
  assert.equal(applyBonusMonth({ chargeCents: 0, pending: true, kind: 'tuition' }).waivedCents, 0);
});

test('confirmation waits for an active paying member and the first tuition draft', () => {
  assert.equal(draftConfirmsReferral({
    membershipStatus: 'active',
    grossCents: 6000,
    kind: 'tuition',
    firstTuitionDraft: true,
  }), true);
  assert.equal(draftConfirmsReferral({
    membershipStatus: 'trial',
    grossCents: 6000,
    kind: 'tuition',
    firstTuitionDraft: true,
  }), false);
  assert.equal(draftConfirmsReferral({
    membershipStatus: 'active',
    grossCents: 6000,
    kind: 'retail',
    firstTuitionDraft: true,
  }), false);
  assert.equal(draftConfirmsReferral({
    membershipStatus: 'active',
    grossCents: 6000,
    kind: 'tuition',
    firstTuitionDraft: false,
  }), false);
  assert.equal(monthsToGrant({ active: true, bonusMonths: 1, yearlyCap: null }, 4), 1);
  assert.equal(monthsToGrant({ active: true, bonusMonths: 2, yearlyCap: 1 }, 1), 0);
  assert.equal(monthsToGrant({ active: false, bonusMonths: 1, yearlyCap: null }, 0), 0);
  assert.equal(reversibleUntil('2026-12-01', 0), '2026-12-01');
  assert.equal(reversibleUntil('2026-12-01', 7), '2026-12-08');
  assert.equal(withinReversalWindow('2026-12-01', '2026-12-01'), true);
  assert.equal(withinReversalWindow('2026-12-02', '2026-12-01'), false);
  assert.equal(withinReversalWindow('2026-12-08', '2026-12-08'), true);
});

test('the billing schedule labels the next tuition drafts and notices stay off', () => {
  const painted = paintReferralSchedule([
    { dueOn: '2026-12-08', amountCents: 6000, skip: false },
    { dueOn: '2027-01-05', amountCents: 6000, skip: false },
  ], 1);
  assert.equal(painted[0].label, 'Referral bonus month');
  assert.equal(painted[0].amountCents, 0);
  assert.equal(painted[1].label, 'Tuition');
  assert.equal(painted[1].amountCents, 6000);
  assert.equal(paintReferralSchedule([{ dueOn: '2026-12-08', amountCents: 4500, skip: false }], 1)[0].label, 'Referral bonus month');
  const shop = applyBonusMonth({ chargeCents: 4500, pending: true, category: 'pro shop' });
  assert.equal(shop.waivedCents, 0);
  assert.equal(shop.description, null);
  const stats = referralStats([
    { school: 'waunakee', status: 'rewarded', createdOn: '2026-11-02' },
    { school: 'waunakee', status: 'lead', createdOn: '2026-11-03' },
    { school: 'verona', status: 'rewarded', createdOn: '2026-11-04' },
    { school: 'waunakee', status: 'lead', createdOn: '2026-10-01' },
  ], '2026-11', 'waunakee');
  assert.equal(stats.referralsThisMonth, 2);
  assert.equal(stats.confirmedThisMonth, 1);
  assert.equal(stats.conversionPct, 50);
  const notice = referralNotice({ AUTOMATION_DELIVERY_ENABLED: '1', PUSH_DELIVERY_ENABLED: '1' }, 'bonus_earned');
  assert.equal(notice.sent, false);
  assert.equal(notice.dryRun, true);
  assert.equal(notice.delivered, false);
});
