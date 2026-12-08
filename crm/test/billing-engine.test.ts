/**
 * Go-live billing rules and idempotent charges. Mock fetch only.
 * A caller-supplied fee is a fixture. An omitted fee uses the school's confirmed rate.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { priceCharge, declineFollowUp, parseRetryDelay, DEFAULT_PROCESSING_FEE, DEFOREST_PROCESSING_FEE, processingFeeForLocation } from '../src/billing-rules.ts';
import { chargeStoredProfile, handleOneOffCharge } from '../src/billing-collect.ts';
import { memoryClaimStore } from '../src/gateway-claim.ts';
import { handlePosCharge } from '../src/pos-charge.ts';
import { postVoid } from '../src/refunds.ts';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import type { FamilyMember } from '../src/billing.ts';
import type { SqlPool } from '../src/query.ts';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'authnet');
const APPROVED = readFileSync(join(fixtures, 'approved.json'), 'utf8');
const DECLINED = readFileSync(join(fixtures, 'declined.json'), 'utf8');

const SANDBOX = {
  BILLING_CHARGES_ENABLED: '1',
  AUTHORIZENET_MODE: 'sandbox',
  AUTHORIZENET_API_LOGIN_ID: 'sandbox-login',
  AUTHORIZENET_TRANSACTION_KEY: 'sandbox-transaction-key-123',
};

function mockFetch(body: string) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function family(): FamilyMember[] {
  return [
    { id: 'a', locationId: 'waunakee', startedOn: '2026-01-01', status: 'active', currentAmountCents: 10000 },
    { id: 'b', locationId: 'waunakee', startedOn: '2026-02-01', status: 'active', currentAmountCents: 10000 },
    { id: 'c', locationId: 'waunakee', startedOn: '2026-03-01', status: 'active', currentAmountCents: 10000 },
  ];
}

test('the 3rd paying member is 30% off at Waunakee and 50% off at the other LVLUP schools', async () => {
  const priced = await priceCharge({
    listCents: 10000, method: 'card', locationId: 'waunakee', membershipId: 'c', family: family(),
  });
  assert.equal(priced.tuitionCents, 7000);
  assert.equal(priced.discountCents, 3000);
  assert.equal(priced.percentOff, 30);
  assert.equal(priced.discountRule, 'family');
  assert.equal(priced.storedPriceUnchanged, true);
  assert.equal(priced.feeCents, 203);

  for (const locationId of ['verona', 'eastmad', 'deforest'] as const) {
    const members = family().map(member => ({ ...member, locationId }));
    const row = await priceCharge({
      listCents: 10000, method: 'card', locationId, membershipId: 'c', family: members,
    });
    assert.equal(row.tuitionCents, 5000, locationId);
    assert.equal(row.percentOff, 50, locationId);
  }
});

test('a hold drops that person out of the count and the discount moves', async () => {
  const members = family();
  members[0].status = 'hold';
  const third = await priceCharge({
    listCents: 10000, method: 'card', locationId: 'waunakee', membershipId: 'c', family: members,
  });
  assert.equal(third.percentOff, 0);
  assert.equal(third.tuitionCents, 10000);
  const second = await priceCharge({
    listCents: 10000, method: 'card', locationId: 'waunakee', membershipId: 'b', family: family(),
  });
  assert.equal(second.percentOff, 0);
});

test('Go Ninja uses the household rules, not the LVLUP family percent', async () => {
  const second = await priceCharge({
    listCents: 10000,
    method: 'card',
    locationId: 'goninjaW',
    household: { program: 'afterschool', childKey: 'younger', enrolledChildKeys: ['older'] },
  });
  assert.equal(second.discountRule, 'household');
  assert.equal(second.tuitionCents, 9000);
  const third = await priceCharge({
    listCents: 10000,
    method: 'card',
    locationId: 'goninjaV',
    household: { program: 'afterschool', childKey: 'youngest', enrolledChildKeys: ['older', 'middle'] },
  });
  assert.equal(third.tuitionCents, 8000);
  const camp = await priceCharge({
    listCents: 10000,
    method: 'card',
    locationId: 'goninjaW',
    household: { program: 'summer_camp', childKey: 'younger', enrolledChildKeys: ['older'], weeks: 3 },
  });
  assert.equal(camp.discountCents, 1500);
  assert.equal(camp.tuitionCents, 8500);
  const notFamily = await priceCharge({
    listCents: 10000,
    method: 'card',
    locationId: 'goninjaW',
    membershipId: 'c',
    family: family().map(member => ({ ...member, locationId: 'goninjaW' })),
  });
  assert.equal(notFamily.discountRule, 'none');
  assert.equal(notFamily.tuitionCents, 10000);
});

test('card and bank fees differ when a school sets its own schedule', async () => {
  const fee = { passThrough: true, cardFeeBps: 250, cardFeeFixedCents: 30, achFeeBps: 0, achFeeCents: 80 };
  const card = await priceCharge({ listCents: 10000, method: 'card', locationId: 'waunakee', fee });
  const bank = await priceCharge({ listCents: 10000, method: 'bank', locationId: 'waunakee', fee });
  assert.equal(card.feeCents, 280);
  assert.equal(bank.feeCents, 80);
  assert.notEqual(card.feeCents, bank.feeCents);
  const off = await priceCharge({
    listCents: 10000, method: 'card', locationId: 'waunakee', fee: { ...fee, passThrough: false },
  });
  assert.equal(off.feeCents, 0);
  const combined = await priceCharge({
    listCents: 10000,
    method: 'card',
    locationId: 'verona',
    membershipId: 'c',
    family: family().map(member => ({ ...member, locationId: 'verona' })),
    fee,
  });
  assert.equal(combined.tuitionCents, 5000);
  assert.equal(combined.feeCents, 155);
  assert.equal(combined.totalCents, 5155);
});

test('a $249 charge uses the confirmed card and bank percents, and a decline retries once after 3 days', async () => {
  const card = await priceCharge({ listCents: 24900, method: 'card', locationId: 'waunakee' });
  const bank = await priceCharge({ listCents: 24900, method: 'bank', locationId: 'eastmad' });
  assert.equal(card.feeCents, 722);
  assert.equal(card.totalCents, 25622);
  assert.equal(bank.feeCents, 199);
  assert.equal(bank.totalCents, 25099);
  assert.equal(card.feeCents, Math.round(24900 * DEFAULT_PROCESSING_FEE.cardFeeBps / 10000));
  assert.equal(bank.feeCents, Math.round(24900 * DEFAULT_PROCESSING_FEE.achFeeBps / 10000));
  assert.equal(DEFAULT_PROCESSING_FEE.cardFeeFixedCents, 0);
  assert.equal(DEFAULT_PROCESSING_FEE.achFeeCents, 0);
  assert.equal(DEFAULT_PROCESSING_FEE.cardFeeBps, 290);
  assert.equal(DEFAULT_PROCESSING_FEE.achFeeBps, 80);

  const deforestCard = await priceCharge({ listCents: 24900, method: 'card', locationId: 'deforest' });
  const deforestBank = await priceCharge({ listCents: 24900, method: 'bank', locationId: 'deforest' });
  assert.equal(deforestCard.feeCents, 722);
  assert.equal(deforestCard.totalCents, 25622);
  assert.equal(deforestBank.feeCents, 0);
  assert.equal(deforestBank.totalCents, 24900);
  assert.equal(DEFOREST_PROCESSING_FEE.achFeeBps, 0);
  assert.equal(DEFOREST_PROCESSING_FEE.cardFeeBps, 290);
  assert.equal(processingFeeForLocation('deforest'), DEFOREST_PROCESSING_FEE);
  for (const locationId of ['waunakee', 'verona', 'goninjaW', 'goninjaV']) {
    const otherBank = await priceCharge({ listCents: 24900, method: 'bank', locationId });
    assert.equal(otherBank.feeCents, 199, locationId);
  }

  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  for (const name of ['worker/wrangler.jsonc', 'worker/wrangler.production.jsonc.example']) {
    const text = readFileSync(join(root, name), 'utf8');
    assert.match(text, /"BILLING_CHARGES_ENABLED": "0"/);
    assert.match(text, /"AUTHORIZENET_MODE": "sandbox"/);
    assert.match(text, /"BILLING_DECLINE_RETRY_DELAY": "3d"/);
    assert.equal(text.includes('"AUTHORIZENET_LIVE"'), false);
  }
  const prior = readFileSync(join(root, 'migrations/113_processing_fee_defaults.sql'), 'utf8');
  assert.match(prior, /card_fee_bps = 290/);
  assert.match(prior, /ach_fee_bps = 80/);
  const migration = readFileSync(join(root, 'migrations/114_deforest_bank_fee.sql'), 'utf8');
  assert.match(migration, /confirmed against GymDesk Dec 8, 2026/i);
  assert.match(migration, /location_id = 'deforest'/);
  assert.match(migration, /card_fee_bps = 290/);
  assert.match(migration, /ach_fee_bps = 0/);
  assert.equal(/ach_fee_bps = 80/.test(migration), false);
  assert.equal(/live_billing_enabled\s*=\s*true/i.test(migration), false);
  assert.equal(/until confirmed|NOT YET CONFIRMED|pending confirmation/i.test(migration), false);
  const rules = readFileSync(join(root, 'src/billing-rules.ts'), 'utf8');
  const billingDoc = readFileSync(join(root, '../docs/crm/BILLING.md'), 'utf8');
  for (const text of [rules, billingDoc]) {
    assert.match(text, /confirmed against GymDesk Dec 8, 2026/i);
    assert.equal(/until each|NOT YET CONFIRMED|pending confirmation/i.test(text), false);
  }

  const { fetchImpl, calls } = mockFetch(DECLINED);
  const store = memoryClaimStore();
  const env = { ...SANDBOX, BILLING_DECLINE_RETRY_DELAY: '3d' };
  const input = {
    idempotencyKey: 'tuition-249-01',
    customerProfileId: '910000020',
    paymentProfileId: '810000012',
    listCents: 24900,
    invoiceNumber: 't249',
    locationId: 'waunakee',
    method: 'card' as const,
    runOn: '2027-01-15',
  };
  const first = await chargeStoredProfile(env, input, { store, fetch: fetchImpl });
  assert.equal(first.priced.feeCents, 722);
  assert.equal(first.priced.totalCents, 25622);
  assert.equal(first.outcome, 'awaiting_retry');
  assert.equal(first.retryOn, '2027-01-18');
  assert.equal(first.needsStaff, false);
  assert.equal(calls.length, 1);
  const early = await chargeStoredProfile(env, { ...input, runOn: '2027-01-17' }, { store, fetch: fetchImpl });
  assert.equal(early.outcome, 'awaiting_retry');
  assert.equal(calls.length, 1);
  const retried = await chargeStoredProfile(env, { ...input, runOn: '2027-01-18' }, { store, fetch: fetchImpl });
  assert.equal(retried.outcome, 'failed');
  assert.equal(retried.needsStaff, true);
  assert.equal(calls.length, 2);
  const stopped = await chargeStoredProfile(env, { ...input, runOn: '2027-01-21' }, { store, fetch: fetchImpl });
  assert.equal(stopped.needsStaff, true);
  assert.equal(stopped.charged, false);
  assert.equal(calls.length, 2);
});

test('an unset retry delay does not schedule a retry', () => {
  assert.deepEqual(parseRetryDelay(undefined), { days: null, invalid: false });
  assert.deepEqual(parseRetryDelay('soon'), { days: null, invalid: true });
  const none = declineFollowUp({ automaticRetries: 0, delay: parseRetryDelay(''), declinedOn: '2027-01-15' });
  assert.equal(none.action, 'flag_staff');
  if (none.action === 'flag_staff') assert.equal(none.reason, 'retry_delay_unconfigured');
  const later = declineFollowUp({ automaticRetries: 0, delay: parseRetryDelay('3d'), declinedOn: '2027-01-15' });
  assert.deepEqual(later, { action: 'retry_later', retryOn: '2027-01-18' });
  const now = declineFollowUp({ automaticRetries: 0, delay: parseRetryDelay('0d'), declinedOn: '2027-01-15' });
  assert.equal(now.action, 'retry_now');
  const done = declineFollowUp({ automaticRetries: 1, delay: parseRetryDelay('0d'), declinedOn: '2027-01-15' });
  assert.equal(done.action, 'flag_staff');
});

test('a retried charge key does not call the gateway twice', async () => {
  const { fetchImpl, calls } = mockFetch(APPROVED);
  const store = memoryClaimStore();
  const input = {
    idempotencyKey: 'oneoff-key-001',
    customerProfileId: '910000020',
    paymentProfileId: '810000012',
    listCents: 10000,
    invoiceNumber: 'one-1',
    locationId: 'waunakee',
    method: 'card' as const,
    runOn: '2027-01-15',
  };
  const first = await chargeStoredProfile(SANDBOX, input, { store, fetch: fetchImpl });
  const second = await chargeStoredProfile(SANDBOX, input, { store, fetch: fetchImpl });
  assert.equal(first.charged, true);
  assert.equal(first.transactionId, '40056789012');
  assert.equal(second.duplicate, true);
  assert.equal(second.transactionId, '40056789012');
  assert.equal(calls.length, 1);
  const sent = JSON.parse(String(calls[0].init?.body));
  assert.equal(sent.createTransactionRequest.transactionRequest.amount, '102.90');
  assert.equal(JSON.stringify(sent).includes('cardNumber'), false);
});

test('a pending claim is not submitted again', async () => {
  const { fetchImpl, calls } = mockFetch(APPROVED);
  const store = memoryClaimStore();
  await store.insertPending({
    key: 'oneoff-key-002',
    kind: 'charge',
    locationId: 'waunakee',
    amountCents: 10000,
    invoiceNumber: 'one-2',
    status: 'pending',
    transactionId: null,
    refTransId: null,
    attemptCount: 1,
    automaticRetries: 0,
    needsStaff: false,
    staffReason: null,
    retryOn: null,
  });
  const result = await chargeStoredProfile(SANDBOX, {
    idempotencyKey: 'oneoff-key-002',
    customerProfileId: '910000020',
    paymentProfileId: '810000012',
    listCents: 10000,
    invoiceNumber: 'one-2',
    locationId: 'waunakee',
    method: 'card',
  }, { store, fetch: fetchImpl });
  assert.equal(result.inFlight, true);
  assert.equal(result.charged, false);
  assert.equal(calls.length, 0);
});

test('one same-run retry then a second decline flags staff and stops', async () => {
  const { fetchImpl, calls } = mockFetch(DECLINED);
  const store = memoryClaimStore();
  const env = { ...SANDBOX, BILLING_DECLINE_RETRY_DELAY: '0d' };
  const input = {
    idempotencyKey: 'oneoff-key-003',
    customerProfileId: '910000020',
    paymentProfileId: '810000012',
    listCents: 5000,
    invoiceNumber: 'one-3',
    locationId: 'eastmad',
    method: 'bank' as const,
    runOn: '2027-01-15',
  };
  const first = await chargeStoredProfile(env, input, { store, fetch: fetchImpl });
  assert.equal(first.outcome, 'failed');
  assert.equal(first.needsStaff, true);
  assert.equal(calls.length, 2);
  const again = await chargeStoredProfile(env, input, { store, fetch: fetchImpl });
  assert.equal(again.needsStaff, true);
  assert.equal(again.charged, false);
  assert.equal(calls.length, 2);
});

test('a delayed retry fires once on its date and not before', async () => {
  let n = 0;
  const fetchImpl = (async () => {
    n += 1;
    const body = n === 1 ? DECLINED : APPROVED;
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const store = memoryClaimStore();
  const env = { ...SANDBOX, BILLING_DECLINE_RETRY_DELAY: '3d' };
  const input = {
    idempotencyKey: 'oneoff-key-004',
    customerProfileId: '910000020',
    paymentProfileId: '810000012',
    listCents: 4000,
    invoiceNumber: 'one-4',
    locationId: 'verona',
    method: 'card' as const,
    runOn: '2027-01-15',
  };
  const first = await chargeStoredProfile(env, input, { store, fetch: fetchImpl });
  assert.equal(first.outcome, 'awaiting_retry');
  assert.equal(first.retryOn, '2027-01-18');
  const early = await chargeStoredProfile(env, { ...input, runOn: '2027-01-16' }, { store, fetch: fetchImpl });
  assert.equal(early.outcome, 'awaiting_retry');
  assert.equal(n, 1);
  const paid = await chargeStoredProfile(env, { ...input, runOn: '2027-01-18' }, { store, fetch: fetchImpl });
  assert.equal(paid.charged, true);
  assert.equal(n, 2);
  const replay = await chargeStoredProfile(env, { ...input, runOn: '2027-01-18' }, { store, fetch: fetchImpl });
  assert.equal(replay.duplicate, true);
  assert.equal(n, 2);
});

test('charging stays off until the flag is on, including POS and a one-off preview', async () => {
  const store = memoryClaimStore();
  const { fetchImpl, calls } = mockFetch(APPROVED);
  const actor: Actor = {
    role: 'admin', email: 'finance@example.test', locationIds: ['waunakee'],
    familyIds: [], memberId: null, canFinance: true, exp: 9999999999,
  };
  const preview = await handleOneOffCharge({
    actor,
    env: { AUTHORIZENET_MODE: 'sandbox' },
    store,
    fetch: fetchImpl,
    body: {
      locationId: 'waunakee',
      amountCents: 10000,
      membershipId: 'c',
      family: family(),
      method: 'card',
    },
  });
  assert.equal((preview.body as { charged: boolean }).charged, false);
  assert.equal((preview.body as { priced: { tuitionCents: number } }).priced.tuitionCents, 7000);
  assert.equal(calls.length, 0);

  const pos = await handlePosCharge({
    method: 'POST',
    parts: ['v1', 'pos', 'charge'],
    actor,
    env: { POS_CHARGES_ENABLED: '1', BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'sandbox', AUTHORIZENET_API_LOGIN_ID: 'sandbox-login', AUTHORIZENET_TRANSACTION_KEY: 'sandbox-transaction-key-123' },
    store,
    fetch: fetchImpl,
    body: {
      memberId: 'sample-waunakee-0001',
      locationId: 'waunakee',
      paymentMethodId: 'pm_saved',
      customerProfileId: '910000020',
      paymentProfileId: '810000012',
      idempotencyKey: 'pos-key-0001',
      invoiceNumber: 'pos-1',
      method: 'card',
      lineItems: [{ kind: 'misc', category: 'retail', description: 'Socks', amountCents: 2000 }],
    },
  });
  assert.equal((pos.body as { charged: boolean }).charged, true);
  assert.equal(calls.length, 1);
  const again = await handlePosCharge({
    method: 'POST',
    parts: ['v1', 'pos', 'charge'],
    actor,
    env: { POS_CHARGES_ENABLED: '1', BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'sandbox', AUTHORIZENET_API_LOGIN_ID: 'sandbox-login', AUTHORIZENET_TRANSACTION_KEY: 'sandbox-transaction-key-123' },
    store,
    fetch: fetchImpl,
    body: {
      memberId: 'sample-waunakee-0001',
      locationId: 'waunakee',
      paymentMethodId: 'pm_saved',
      customerProfileId: '910000020',
      paymentProfileId: '810000012',
      idempotencyKey: 'pos-key-0001',
      invoiceNumber: 'pos-1',
      method: 'card',
      lineItems: [{ kind: 'misc', category: 'retail', description: 'Socks', amountCents: 2000 }],
    },
  });
  assert.equal((again.body as { duplicate: boolean }).duplicate, true);
  assert.equal(calls.length, 1);
});

test('a full void is recorded on the ledger and a replay does not void again', async () => {
  const rows: Record<string, unknown>[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    const q = sql.toLowerCase().replace(/\s+/g, ' ').trim();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };
    if (q.includes('from members where id')) {
      return { rows: [{ id: params[0], family_id: '00000000-0000-4000-8000-0000000000f1' }], rowCount: 1 };
    }
    if (q.startsWith('insert into account_adjustments')) {
      const row = {
        id: '00000000-0000-4000-8000-0000000000aa',
        occurred_on: params[0],
        location_id: params[1],
        family_id: params[2],
        member_id: params[3],
        kind: 'void',
        amount_cents: params[4],
        reason: params[5],
        original_trans_id: params[6],
        original_amount_cents: params[8],
        gateway_status: 'none',
        gateway_trans_id: null,
        idempotency_key: params[11],
      };
      rows.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (q.includes('where idempotency_key')) {
      const hit = rows.find(row => row.idempotency_key === params[0]);
      return hit ? { rows: [hit], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (q.startsWith('select') && q.includes('original_trans_id')) {
      const hits = rows.filter(row => row.location_id === params[0] && row.original_trans_id === params[1]);
      return { rows: hits, rowCount: hits.length };
    }
    if (q.startsWith('update account_adjustments')) {
      const row = rows.find(item => item.id === params[0]);
      if (row) {
        row.gateway_status = q.includes("'submitted'") ? 'submitted' : 'failed';
        if (params.length > 1) row.gateway_trans_id = params[1];
      }
      return { rows: [], rowCount: 1 };
    }
    throw new Error('unexpected sql: ' + sql);
  };
  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  const actor: Actor = {
    role: 'admin', email: 'finance@example.test', locationIds: ['waunakee'],
    familyIds: [], memberId: null, canFinance: true, exp: 9999999999,
  };
  const { fetchImpl, calls } = mockFetch(APPROVED);
  const body = {
    locationId: 'waunakee',
    memberId: '00000000-0000-4000-8000-0000000000b1',
    originalTransId: '40056789012',
    originalAmountCents: 20900,
    reason: 'same day reversal',
    idempotencyKey: 'void-key-001',
    originalInvoiceNumber: 'inv-1',
  };
  await assert.rejects(
    () => postVoid(pool, actor, { ...body, amountCents: 1000 }, SANDBOX, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'partial_void',
  );
  assert.equal(calls.length, 0);
  const posted = await postVoid(pool, actor, body, SANDBOX, { fetch: fetchImpl });
  assert.equal(posted.status, 201);
  assert.equal((posted.body as { kind: string }).kind, 'void');
  assert.equal((posted.body as { gatewayStatus: string }).gatewayStatus, 'submitted');
  assert.equal(rows.length, 1);
  assert.equal(calls.length, 1);
  const sent = JSON.parse(String(calls[0].init?.body));
  assert.equal(sent.createTransactionRequest.transactionRequest.transactionType, 'voidTransaction');
  const replay = await postVoid(pool, actor, body, SANDBOX, { fetch: fetchImpl });
  assert.equal(replay.status, 200);
  assert.equal((replay.body as unknown as { idempotent: boolean }).idempotent, true);
  assert.equal(calls.length, 1);
  assert.equal(rows.length, 1);
});
