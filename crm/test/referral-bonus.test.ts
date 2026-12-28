import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isSelfReferral,
  referralCodeFrom,
  referralNotice,
  referralStats,
  shareLink,
  withinReversalWindow,
} from '../src/referral-bonus.ts';

test('a share link keeps the code in ref, and a family cannot send itself', () => {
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
});

test('an old bonus month can still be taken back inside its window', () => {
  assert.equal(withinReversalWindow('2026-12-01', '2026-12-01'), true);
  assert.equal(withinReversalWindow('2026-12-02', '2026-12-01'), false);
  assert.equal(withinReversalWindow('2026-12-08', '2026-12-08'), true);
});

test('the old numbers can be read, and notices stay off', () => {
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
