/**
 * Referral feature with the owner's refined reward (referrals). DB-free: pure
 * decisions plus a query-mock for the invite / enrollment / payment-success
 * hooks. Proves:
 *   - a member submits friends' phone/email -> invite rows; delivery is a gated
 *     dry run (nothing sent); contacts are masked in the response;
 *   - the referred friend pays the FULL first installment (no free first month);
 *   - the FREE 2ND INSTALLMENT is scheduled as a deferred_discounts row at cycle
 *     2 at enrollment, applied by the gated billing run, never at order time;
 *   - the referrer's bonus is NOT released at enrollment, and IS released on the
 *     friend's first payment-success — a later payment does not re-release it;
 *   - everything resolves/previews while gated; nothing charges, credits, or sends.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createInvites,
  friendFirstInstallment,
  handleReferrals,
  inviteDelivery,
  isReferralPath,
  maskContact,
  normalizeInviteContact,
  onFriendEnroll,
  recordFriendEnrollment,
  referralEnabled,
  referrerBonusReleases,
  releaseReferrerBonus,
  FREE_SECOND_INSTALLMENT_CYCLE,
} from '../src/referrals.ts';
import type { Actor } from '../src/auth.ts';

const root = dirname(fileURLToPath(import.meta.url));

// --- pure decisions --------------------------------------------------------

test('a contact is normalized and masked; a bad one is refused', () => {
  assert.equal(normalizeInviteContact('Friend@Example.TEST', 'email'), 'friend@example.test');
  assert.equal(normalizeInviteContact('(608) 555-0000', 'sms'), '6085550000');
  assert.equal(maskContact('friend@example.test', 'email'), 'f***@example.test');
  assert.equal(maskContact('6085550000', 'sms'), '***0000');
  assert.throws(() => normalizeInviteContact('nope', 'email'), /valid email/);
  assert.throws(() => normalizeInviteContact('123', 'sms'), /valid mobile/);
});

test('the friend pays the full first installment — no free first month', () => {
  const first = friendFirstInstallment({ installmentCents: 6000 });
  assert.equal(first.dueCents, 6000);
  assert.equal(first.freeFirstMonth, false);
  const enroll = onFriendEnroll({ installmentCents: 6000 });
  assert.equal(enroll.chargedNow, false);
  assert.equal(enroll.friendFirstInstallmentCents, 6000);
  assert.equal(enroll.freeFirstMonth, false);
  assert.equal(enroll.deferredCredit.cycleIndex, FREE_SECOND_INSTALLMENT_CYCLE);
  assert.equal(enroll.deferredCredit.cycleIndex, 2);
  assert.equal(enroll.deferredCredit.value.kind, 'free_period');
  assert.equal(enroll.referrerBonusState, 'pending');
});

test('the referrer bonus releases ONLY on first payment success, and only once', () => {
  assert.equal(referrerBonusReleases({ event: 'enrolled', alreadyReleased: false }), false);
  assert.equal(referrerBonusReleases({ event: 'first_payment_success', alreadyReleased: false }), true);
  assert.equal(referrerBonusReleases({ event: 'first_payment_success', alreadyReleased: true }), false);
  assert.equal(referrerBonusReleases({ event: 'later_payment', alreadyReleased: false }), false);
});

test('invite delivery is always a gated dry run — nothing is sent', () => {
  const d = inviteDelivery({ REFERRAL_ENABLED: '0', AUTOMATION_DELIVERY_ENABLED: '0' }, 'sms');
  assert.equal(d.sent, false);
  assert.equal(d.dryRun, true);
  assert.equal(d.delivered, false);
  assert.equal(d.reason, 'delivery_disabled_in_this_build');
  assert.equal(referralEnabled({ REFERRAL_ENABLED: '0' }), false);
  assert.equal(referralEnabled({ REFERRAL_ENABLED: '1' }), true);
});

// --- query-mock for the hooks ---------------------------------------------

type Row = Record<string, any>;

function mock(seed: { invites?: Row[] } = {}) {
  const invites: Row[] = (seed.invites ?? []).map(r => ({ ...r }));
  const deferred: Row[] = [];
  const rewards: Row[] = [];
  const seen: string[] = [];
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const query = async (sql: string, params: unknown[] = []) => {
    seen.push(sql);
    const q = sql.toLowerCase();
    if (q.startsWith('select set_config')) return { rows: [], rowCount: 0 };
    if (q.includes('insert into referral_invites')) {
      const row = { id: uuid(), referrer_family_id: params[0], location_id: params[2], channel: params[3], contact: params[4], status: 'sent', referrer_reward_state: 'pending', referral_id: null, referrer_reward_id: null };
      invites.push(row);
      return { rows: [{ id: row.id, status: row.status }], rowCount: 1 };
    }
    if (q.includes('select * from referral_invites where id')) {
      const row = invites.find(r => r.id === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('insert into deferred_discounts')) {
      const row = { id: uuid(), family_id: params[1], membership_id: params[3], cycle_index: params[5], value_kind: params[6], source: params[10], source_ref: params[11], status: 'scheduled' };
      deferred.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (q.includes('update referral_invites')) {
      const row = invites.find(r => r.id === params[0]);
      if (row) {
        if (q.includes("status = 'enrolled'")) { row.status = 'enrolled'; row.referred_membership_id = params[1]; row.deferred_discount_id = params[2]; }
        if (q.includes("status = 'first_payment_cleared'")) { row.status = 'first_payment_cleared'; row.referrer_reward_state = 'released'; row.referrer_reward_id = params[1] ?? row.referrer_reward_id; }
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('insert into referral_rewards')) {
      const row = { id: uuid() };
      rewards.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  return { query, invites, deferred, rewards, seen };
}

/** No marker that would mean a charge, a gateway call, a live credit, or a send. */
function sideEffectMarkers(seen: string[]): boolean {
  return seen.some(s => /into charges|authorize|gateway|into ledger_entries|into invoices|into messages|into communication_log/i.test(s));
}

test('createInvites records one row per contact, masks them, and sends nothing', async () => {
  const db = mock();
  const res = await createInvites(db, { REFERRAL_ENABLED: '0', AUTOMATION_DELIVERY_ENABLED: '0' }, {
    referrerFamilyId: 'fam-1', locationId: 'waunakee',
    contacts: [{ channel: 'email', contact: 'pat@example.test' }, { channel: 'sms', contact: '608-555-0001' }],
    actorEmail: 'parent@example.test',
  });
  assert.equal(res.invites.length, 2);
  assert.equal(res.sent, false);
  assert.equal(res.charged, false);
  assert.equal(res.invites[0].contact, 'p***@example.test');
  assert.equal(res.invites[1].contact, '***0001');
  assert.equal(res.invites[0].delivery.dryRun, true);
  assert.equal(sideEffectMarkers(db.seen), false);
});

test('enrollment schedules the free 2nd installment at cycle 2 and leaves the referrer pending', async () => {
  const db = mock({ invites: [{ id: 'inv-1', referrer_family_id: 'fam-1', location_id: 'waunakee', status: 'sent', referrer_reward_state: 'pending', referral_id: null, referrer_reward_id: null }] });
  const res = await recordFriendEnrollment(db, {
    inviteId: 'inv-1', referredMembershipId: 'ms-1', referredFamilyId: 'fam-2',
    locationId: 'waunakee', installmentCents: 6000, actorEmail: 'lead@example.test',
  });
  assert.equal(res.status, 'enrolled');
  assert.equal(res.friendFirstInstallmentCents, 6000); // full first installment
  assert.equal(res.freeFirstMonth, false);
  assert.equal(res.deferredCycle, 2);
  assert.equal(res.referrerRewardState, 'pending'); // NOT released at enrollment
  assert.equal(res.charged, false);
  assert.equal(db.deferred.length, 1);
  assert.equal(db.deferred[0].cycle_index, 2);
  assert.equal(db.deferred[0].source, 'referral');
  assert.equal(db.deferred[0].value_kind, 'free_period');
  assert.equal(db.rewards.length, 0); // no referrer reward created at enrollment
  assert.equal(sideEffectMarkers(db.seen), false);
});

test('payment-success releases the referrer bonus; enrollment alone never did', async () => {
  const db = mock({ invites: [{ id: 'inv-1', referrer_family_id: 'fam-1', location_id: 'waunakee', status: 'enrolled', referrer_reward_state: 'pending', referral_id: 'ref-1', referrer_reward_id: null }] });
  const res = await releaseReferrerBonus(db, { REFERRAL_ENABLED: '0' }, { inviteId: 'inv-1', on: '2027-01-03', actorEmail: 'lead@example.test' });
  assert.equal(res.released, true);
  assert.equal(res.referrerRewardState, 'released');
  assert.equal(res.credited, false);
  assert.equal(res.charged, false);
  assert.equal(db.invites[0].status, 'first_payment_cleared');
  assert.equal(db.rewards.length, 1); // the referrer's pending bonus month, consumed later at billing
  assert.equal(sideEffectMarkers(db.seen), false);
});

test('releasing twice is idempotent — a later payment does not re-release', async () => {
  const db = mock({ invites: [{ id: 'inv-1', referrer_family_id: 'fam-1', location_id: 'waunakee', status: 'first_payment_cleared', referrer_reward_state: 'released', referral_id: 'ref-1', referrer_reward_id: 'rw-1' }] });
  const res = await releaseReferrerBonus(db, { REFERRAL_ENABLED: '0' }, { inviteId: 'inv-1', on: '2027-02-03', actorEmail: 'lead@example.test' });
  assert.equal(res.released, false);
  assert.equal(res.referrerRewardState, 'released');
  assert.equal(db.rewards.length, 0); // no new reward
});

// --- routes + scope --------------------------------------------------------

function actor(role: Actor['role'], extra: Partial<Actor> = {}): Actor {
  return { role, email: role + '@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999, ...extra };
}

test('isReferralPath matches invite, invites, and the two hooks only', () => {
  assert.equal(isReferralPath('POST', ['v1', 'referrals', 'invite']), true);
  assert.equal(isReferralPath('GET', ['v1', 'referrals', 'invites']), true);
  assert.equal(isReferralPath('POST', ['v1', 'referrals', 'hooks', 'enrolled']), true);
  assert.equal(isReferralPath('POST', ['v1', 'referrals', 'hooks', 'payment-success']), true);
  assert.equal(isReferralPath('POST', ['v1', 'referrals', 'hooks', 'other']), false);
  assert.equal(isReferralPath('GET', ['v1', 'discounts']), false);
});

test('a family may invite only its own family; another family is refused', async () => {
  const db = mock();
  const fam = actor('member', { familyIds: ['fam-1'] });
  await assert.rejects(() => handleReferrals({
    method: 'POST', parts: ['v1', 'referrals', 'invite'], search: new URLSearchParams(), actor: fam,
    body: { referrerFamilyId: 'fam-OTHER', locationId: 'waunakee', contacts: [{ channel: 'email', contact: 'x@example.test' }] },
    pool: db, env: { REFERRAL_ENABLED: '0' },
  }), /own family/);
});

test('a guardian can invite for their own family and the hooks are staff-only', async () => {
  const db = mock();
  const fam = actor('guardian', { familyIds: ['fam-1'] });
  const ok = await handleReferrals({
    method: 'POST', parts: ['v1', 'referrals', 'invite'], search: new URLSearchParams(), actor: fam,
    body: { referrerFamilyId: 'fam-1', locationId: 'waunakee', contacts: [{ channel: 'email', contact: 'friend@example.test' }] },
    pool: db, env: { REFERRAL_ENABLED: '0' },
  });
  assert.equal(ok.status, 201);
  // a family actor cannot fire the internal payment-success hook
  await assert.rejects(() => handleReferrals({
    method: 'POST', parts: ['v1', 'referrals', 'hooks', 'payment-success'], search: new URLSearchParams(), actor: fam,
    body: { inviteId: 'inv-1' }, pool: db, env: { REFERRAL_ENABLED: '0' },
  }), /Staff only/);
});

test('a member app may omit the family: it defaults to the actor\'s own', async () => {
  const db = mock();
  const fam = actor('guardian', { familyIds: ['fam-1'] });
  const ok = await handleReferrals({
    method: 'POST', parts: ['v1', 'referrals', 'invite'], search: new URLSearchParams(), actor: fam,
    body: { locationId: 'waunakee', contacts: [{ channel: 'email', contact: 'friend@example.test' }] }, // no referrerFamilyId
    pool: db, env: { REFERRAL_ENABLED: '0' },
  });
  assert.equal(ok.status, 201);
  // Staff still must name a family (no implicit family to default to).
  await assert.rejects(() => handleReferrals({
    method: 'POST', parts: ['v1', 'referrals', 'invite'], search: new URLSearchParams(), actor: actor('staff'),
    body: { locationId: 'waunakee', contacts: [{ channel: 'email', contact: 'friend@example.test' }] },
    pool: db, env: { REFERRAL_ENABLED: '0' },
  }), /referrerFamilyId is required/);
});

test('migration 071 adds only referral_invites, is additive/gated, and never deploys / never charges', () => {
  const sql = readFileSync(join(root, '../migrations/071_referrals.sql'), 'utf8');
  assert.match(sql, /create table if not exists referral_invites/i);
  assert.match(sql, /referrer_reward_state/);
  assert.match(sql, /enable row level security/i);
  assert.match(sql, /Do not apply to live DB/);
  assert.match(sql, /Do not deploy/);
  assert.match(sql, /Performs no deletion/);
  assert.match(sql, /Does not enable charging, deletion, delivery, QBO, or webhooks/);
  // reuses existing tables rather than forking them
  assert.match(sql, /deferred_discounts/);
  assert.match(sql, /referral_rewards/);
  // additive: no new copy of referrals / referral_rewards, no drops/deletes
  assert.equal(/create table if not exists referral_rewards/i.test(sql), false);
  assert.equal(/drop table/i.test(sql), false);
  assert.equal(/\bdelete from\b/i.test(sql), false);
  assert.equal(sql.includes(('tel'+':')), false);
  assert.equal(sql.includes(('sms'+':')), false);
});
