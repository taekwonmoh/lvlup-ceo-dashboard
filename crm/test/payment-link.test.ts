import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CrmError } from '../src/errors.ts';
import { billingRunGates, previewBillingRun } from '../src/billing-run.ts';
import {
  householdsForLink,
  importPaymentCrosswalk,
  parsePaymentCrosswalk,
  proposeUnlinkedProfiles,
  resolveLinkedChargeProfile,
  saveProfileProposals,
  type Queryable,
} from '../src/payment-link.ts';

const root = dirname(fileURLToPath(import.meta.url));

type Call = { sql: string; params: unknown[] };

function clientFor(homes: Record<string, string>) {
  const calls: Call[] = [];
  const client: Queryable = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      if (/from memberships/i.test(sql)) {
        const locationId = homes[String(params[0])];
        if (!locationId) return { rows: [], rowCount: 0 };
        return { rows: [{ family_id: 'fam-' + params[0], location_id: locationId }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
  };
  return { calls, client };
}

function profileInserts(calls: Call[]) {
  return calls.filter(call => /insert into payment_profiles/i.test(call.sql));
}

const sample = {
  id: 'ms-ada',
  memberId: '90006041',
  locationId: 'waunakee',
  plan: 'Standard',
  email: 'ada.sample@example.test',
  lastName: 'Sample',
  amountCents: 20900,
  cadence: 'monthly' as const,
  nextBillOn: '2027-01-15',
  manualPayment: false,
  hasCard: true,
  autopayMethod: 'card' as const,
  paymentMethodOnFile: true,
  imported: true,
};

test('a crosswalk links the sibling CIM profile and does not store a last4', async () => {
  const { calls, client } = clientFor({ '90006011': 'waunakee' });
  const csv = [
    'location,gymdesk_member_id,customer_profile_id,payment_profile_id,method_type,exp_month,exp_year',
    'waunakee,90006011,910000622,810000622,card,8,2028',
  ].join('\n');
  const result = await importPaymentCrosswalk(client, csv);
  assert.equal(result.charged, false);
  assert.equal(result.submitted, false);
  assert.equal(result.rejected.length, 0);
  assert.equal(result.linked.length, 1);
  assert.equal(result.linked[0].customerProfileId, '910000622');
  assert.equal(result.linked[0].paymentProfileId, '810000622');
  assert.equal(result.linked[0].methodType, 'card');
  assert.equal(result.linked[0].linkStatus, 'confirmed');
  assert.equal(result.linked[0].locationId, 'waunakee');
  const insert = profileInserts(calls);
  assert.equal(insert.length, 1);
  assert.equal(insert[0].params[0], 'waunakee');
  assert.equal(insert[0].params[2], '910000622');
  assert.equal(insert[0].params[3], '810000622');
  assert.equal(insert[0].params[4], 'card');
  assert.equal(insert[0].params[5], 8);
  assert.equal(insert[0].params[6], 2028);
  assert.equal(insert[0].params.includes('90006011'), false);
  assert.match(insert[0].sql, /'confirmed'/);
  assert.equal(/last4/i.test(insert[0].sql), false);
  const dumped = JSON.stringify(calls);
  assert.equal(dumped.includes('last4'), false);
  assert.equal(dumped.includes('4242'), false);
  assert.equal(dumped.includes('@'), false);
  assert.equal(dumped.toLowerCase().includes('sample'), false);
});

test('a missing crosswalk proposes the sibling profile and holds the January draft', () => {
  const households = householdsForLink([
    { familyId: 'fam-ada', locationId: 'waunakee', memberId: '90006041' },
    { familyId: 'fam-ada', locationId: 'waunakee', memberId: '90006042' },
  ]);
  assert.equal(households.length, 1);
  assert.deepEqual(households[0].memberIds.sort(), ['90006041', '90006042']);
  const proposals = proposeUnlinkedProfiles({
    env: { AUTHORIZENET_MODE: 'sandbox' },
    households,
    crosswalkMemberIds: [],
    profiles: [
      {
        locationId: 'waunakee',
        customerProfileId: '910000642',
        merchantCustomerId: '90006042',
        paymentProfiles: [{ customerPaymentProfileId: '810000642', brand: 'Visa', methodType: 'card' }],
      },
      {
        locationId: 'waunakee',
        customerProfileId: '910000640',
        merchantCustomerId: '90006040',
        paymentProfiles: [{ customerPaymentProfileId: '810000640', brand: 'Visa', methodType: 'card' }],
      },
      {
        locationId: 'verona',
        customerProfileId: '910000641',
        merchantCustomerId: '90006041',
        paymentProfiles: [{ customerPaymentProfileId: '810000641', brand: 'Visa', methodType: 'card' }],
      },
    ],
  });
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].linkStatus, 'needs_staff_confirm');
  assert.equal(proposals[0].matchedMemberId, '90006042');
  assert.equal(proposals[0].customerProfileId, '910000642');
  assert.equal(proposals[0].merchantLocationId, 'waunakee');
  assert.equal(proposals[0].methodType, 'card');
  const unresolved = resolveLinkedChargeProfile({
    merchantLocationId: 'waunakee',
    autopayMethod: 'card',
    profiles: [{
      locationId: proposals[0].merchantLocationId,
      customerProfileId: proposals[0].customerProfileId,
      paymentProfileId: proposals[0].paymentProfileId,
      methodType: proposals[0].methodType,
      linkStatus: proposals[0].linkStatus,
    }, {
      locationId: 'waunakee',
      customerProfileId: '90006041',
      paymentProfileId: '810000641',
      methodType: 'card',
      linkStatus: null,
    }],
  });
  assert.equal(unresolved.linked, false);
  if (!unresolved.linked) assert.equal(unresolved.reason, 'no_linked_profile');
  const preview = previewBillingRun({
    from: '2027-01-01',
    through: '2027-01-31',
    memberships: [{ ...sample, profileLink: 'needs_staff_confirm' }],
  });
  assert.equal(preview.charged, false);
  assert.equal(preview.submitted, false);
  assert.equal(preview.drafts.length, 0);
  assert.ok(preview.blocked.some(row => row.memberId === '90006041' && row.reasons.includes('no_linked_profile')));
  assert.equal(preview.blocked.some(row => row.email === 'ada.sample@example.test' && row.lastName === 'Sample'), true);

  const missing = previewBillingRun({
    from: '2027-01-01',
    through: '2027-01-31',
    memberships: [{ ...sample, profileLink: 'missing' }],
  });
  assert.equal(missing.drafts.some(row => row.memberId === '90006041'), false);
  assert.ok(missing.blocked.some(row => row.reasons.includes('no_linked_profile')));

  const confirmed = previewBillingRun({
    from: '2027-01-01',
    through: '2027-01-31',
    memberships: [{ ...sample, profileLink: 'confirmed' }],
  });
  assert.equal(confirmed.drafts.length, 1);
  assert.equal(confirmed.drafts[0].on, '2027-01-15');
  assert.equal(confirmed.blocked.length, 0);

  const legacy = billingRunGates([{ ...sample }]);
  assert.equal(legacy.ready.length, 1);
  assert.equal(legacy.blocked.some(row => row.reasons.includes('no_linked_profile')), false);

  assert.throws(
    () => proposeUnlinkedProfiles({
      env: { AUTHORIZENET_MODE: 'live', AUTHORIZENET_LIVE: '1' },
      households,
      profiles: [],
      crosswalkMemberIds: [],
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'live_network_disabled',
  );
});

test('a proposal is stored as needs_staff_confirm and is not a charge profile', async () => {
  const { calls, client } = clientFor({});
  const saved = await saveProfileProposals(client, [{
    familyId: 'fam-ada',
    locationId: 'waunakee',
    merchantLocationId: 'waunakee',
    matchedMemberId: '90006042',
    customerProfileId: '910000642',
    paymentProfileId: '810000642',
    methodType: 'bank',
    linkStatus: 'needs_staff_confirm',
  }]);
  assert.equal(saved.charged, false);
  const insert = profileInserts(calls);
  assert.equal(insert.length, 1);
  assert.equal(insert[0].params.includes('needs_staff_confirm'), true);
  assert.equal(insert[0].params.includes('confirmed'), false);
  assert.equal(insert[0].params[4], 'bank');
  assert.equal(/last4/i.test(insert[0].sql), false);
});

test('a cross-merchant link is rejected and the January draft is held', async () => {
  const { calls, client } = clientFor({ '90006031': 'verona' });
  const csv = [
    'merchant,gymdesk_member_id,customer_profile_id,payment_profile_id,method_type',
    'waunakee,90006031,910000631,810000631,card',
  ].join('\n');
  const result = await importPaymentCrosswalk(client, csv);
  assert.equal(result.linked.length, 0);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].reason, 'cross_merchant');
  assert.equal(profileInserts(calls).length, 0);
  const resolved = resolveLinkedChargeProfile({
    merchantLocationId: 'verona',
    autopayMethod: 'card',
    profiles: [{
      locationId: 'waunakee',
      customerProfileId: '910000631',
      paymentProfileId: '810000631',
      methodType: 'card',
      linkStatus: 'confirmed',
    }],
  });
  assert.equal(resolved.linked, false);
  if (!resolved.linked) assert.equal(resolved.reason, 'cross_merchant');
  const preview = previewBillingRun({
    from: '2027-01-01',
    through: '2027-01-31',
    memberships: [{ ...sample, memberId: '90006031', locationId: 'verona', email: 'bo.sample@example.test', profileLink: 'cross_merchant' }],
  });
  assert.equal(preview.drafts.length, 0);
  assert.ok(preview.blocked.some(row => row.memberId === '90006031' && row.reasons.includes('cross_merchant')));
  assert.equal(preview.charged, false);
});

test('crosswalk rows keep their method; Go Ninja Waunakee routes onto the Waunakee account', async () => {
  const { calls, client } = clientFor({
    '90006051': 'deforest',
    '90006052': 'goninjaW',
  });
  const csv = [
    'location,gymdesk_member_id,customer_profile_id,payment_profile_id,method_type',
    'DeForest,90006051,910000651,810000651,bank',
    'Go Ninja Waunakee,90006052,910000652,810000652,card',
  ].join('\n');
  const result = await importPaymentCrosswalk(client, csv);
  assert.equal(result.rejected.length, 0, result.rejected.map(row => row.message).join(' '));
  // A Go Ninja Waunakee card belongs to the shared WAUNAKEE merchant account, not a
  // goninjaW account (there are four accounts; goninjaW→waunakee). The method is kept.
  assert.deepEqual(result.linked.map(row => [row.locationId, row.methodType]), [
    ['deforest', 'bank'],
    ['waunakee', 'card'],
  ]);
  const inserts = profileInserts(calls);
  assert.deepEqual(inserts.map(call => call.params[0]), ['deforest', 'waunakee']);
  // Nothing is ever stored under a bare 'goninjaW' merchant — it collapses to waunakee.
  assert.equal(inserts.some(call => call.params[0] === 'goninjaW'), false);
  const parsed = parsePaymentCrosswalk(csv);
  const profiles = parsed.rows.map(row => ({
    locationId: row.merchantLocationId,
    customerProfileId: row.customerProfileId,
    paymentProfileId: row.paymentProfileId,
    methodType: row.methodType,
    linkStatus: 'confirmed' as const,
  }));
  const bank = resolveLinkedChargeProfile({
    merchantLocationId: 'deforest',
    autopayMethod: 'bank',
    profiles,
  });
  assert.equal(bank.linked, true);
  if (bank.linked) {
    assert.equal(bank.paymentProfileId, '810000651');
    assert.equal(bank.methodType, 'bank');
  }
  const cardOnBankSchool = resolveLinkedChargeProfile({
    merchantLocationId: 'deforest',
    autopayMethod: 'card',
    profiles,
  });
  assert.equal(cardOnBankSchool.linked, false);
  // The Go Ninja Waunakee card is found by querying its WAUNAKEE merchant account.
  const card = resolveLinkedChargeProfile({
    merchantLocationId: 'waunakee',
    autopayMethod: 'card',
    profiles,
  });
  assert.equal(card.linked, true);
  if (card.linked) assert.equal(card.paymentProfileId, '810000652');
  // Querying the old per-school 'goninjaW' merchant finds nothing now (cross_merchant).
  const staleGoninja = resolveLinkedChargeProfile({
    merchantLocationId: 'goninjaW',
    autopayMethod: 'card',
    profiles,
  });
  assert.equal(staleGoninja.linked, false);
  if (!staleGoninja.linked) assert.equal(staleGoninja.reason, 'cross_merchant');
});

test('a last4 column and a card number are refused and nothing is written', async () => {
  const { calls, client } = clientFor({ '90006011': 'waunakee' });
  const withLast4 = [
    'location,gymdesk_member_id,customer_profile_id,payment_profile_id,method_type,last4',
    'waunakee,90006011,910000622,810000622,card,4242',
  ].join('\n');
  await assert.rejects(
    () => importPaymentCrosswalk(client, withLast4),
    (err: unknown) => err instanceof CrmError && err.code === 'card_not_allowed',
  );
  const withPan = [
    'location,gymdesk_member_id,customer_profile_id,payment_profile_id,method_type,note',
    'waunakee,90006011,910000622,810000622,card,4111111111111111',
  ].join('\n');
  const refused = await importPaymentCrosswalk(client, withPan);
  assert.equal(refused.linked.length, 0);
  assert.equal(refused.rejected[0].reason, 'card_not_allowed');
  assert.equal(profileInserts(calls).length, 0);
  const dumped = JSON.stringify(calls);
  assert.equal(dumped.includes('4242'), false);
  assert.equal(dumped.includes('4111111111111111'), false);
  assert.equal(dumped.includes('last4'), false);
});

test('the link migration is not applied to a live database by this file', () => {
  const sql = readFileSync(join(root, '../migrations/027_payment_profile_link.sql'), 'utf8');
  const ordered = readFileSync(join(root, '../supabase/migrations/20261201000027_payment_profile_link.sql'), 'utf8');
  assert.equal(ordered, sql);
  assert.match(sql, /link_status/);
  assert.match(sql, /needs_staff_confirm/);
  assert.match(sql, /Do not apply this file to Supabase project xxyndswrierztzdbjvrd/);
  assert.match(sql, /or any other live database\. Do not deploy it\./);
  assert.equal(/live_billing_enabled\s*=\s*true/i.test(sql), false);
});
