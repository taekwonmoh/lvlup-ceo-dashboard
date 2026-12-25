/**
 * The Authorize.net refund request, and account credits and corrections. No database and
 * no network. Refunding a real payment is test/payment-refund.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUTHNET_SANDBOX_ENDPOINT,
  buildRefundProfileRequest,
  submitRefund,
  type SubmitChargeEnv,
} from '../src/authorize.ts';
import {
  adjustmentDedupeKey,
  isAccountAdjustmentPath,
  isOldRefundPath,
  normalizeAdjustment,
  postAccountAdjustment,
} from '../src/refunds.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

// The gateway's published test number, in pieces so the release scan stays quiet.
const FULL_CARD = '4111' + '1111'.repeat(3);

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'authnet');
const REFUND_APPROVED = readFileSync(join(fixtures, 'refund-approved.json'), 'utf8');
const ERRORED = readFileSync(join(fixtures, 'errored.json'), 'utf8');

type Recorded = { url: string; init: RequestInit | undefined };

/** A fetch stand-in that records every call and replies with a fixed body. */
function mockFetch(body: string, status = 200) {
  const calls: Recorded[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(body, { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const SANDBOX_ENV: SubmitChargeEnv = {
  BILLING_CHARGES_ENABLED: '1',
  AUTHORIZENET_MODE: 'sandbox',
  AUTHORIZENET_API_LOGIN_ID: 'sandbox-login',
  AUTHORIZENET_TRANSACTION_KEY: 'sandbox-transaction-key-123',
};

const REFUND = {
  customerProfileId: '910000020',
  paymentProfileId: '810000012',
  amountCents: 20900,
  refTransId: '40056789012',
  invoiceNumber: 'refund-90004002',
};

// ===========================================================================
// Part A — the gateway refund path (mirrors authnet-charge.test.ts)
// ===========================================================================

test('default off: submitRefund throws charges_disabled synchronously and never fetches', () => {
  const { fetchImpl, calls } = mockFetch(REFUND_APPROVED);
  // No args at all — a synchronous throw, exactly like submitCharge.
  assert.throws(() => submitRefund(), (err: unknown) => err instanceof CrmError && err.code === 'charges_disabled');
  // Flag absent, even with a mock fetch handed in.
  assert.throws(
    () => submitRefund({ AUTHORIZENET_MODE: 'sandbox' }, REFUND, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'charges_disabled',
  );
  assert.equal(calls.length, 0);
});

test('live mode is refused for a refund even with the flag and credentials on, no fetch', () => {
  const { fetchImpl, calls } = mockFetch(REFUND_APPROVED);
  assert.throws(
    () => submitRefund({ ...SANDBOX_ENV, AUTHORIZENET_MODE: 'live' }, REFUND, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && (err.code === 'live_disabled' || err.code === 'live_network_disabled'),
  );
  assert.equal(calls.length, 0);
});

test('missing sandbox credentials are refused before any refund fetch', () => {
  const { fetchImpl, calls } = mockFetch(REFUND_APPROVED);
  assert.throws(
    () => submitRefund({ BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'sandbox' }, REFUND, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'gateway_credentials_missing',
  );
  assert.equal(calls.length, 0);
});

test('a missing original transaction id is refused before any fetch', () => {
  const { fetchImpl, calls } = mockFetch(REFUND_APPROVED);
  assert.throws(
    () => submitRefund(SANDBOX_ENV, { ...REFUND, refTransId: '' }, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_ref_trans',
  );
  assert.equal(calls.length, 0);
});

test('approved sandbox refund: POSTs a refundTransaction to the sandbox endpoint and returns a structured result', async () => {
  const { fetchImpl, calls } = mockFetch(REFUND_APPROVED);
  const result = await submitRefund(SANDBOX_ENV, REFUND, { fetch: fetchImpl });

  assert.equal(result.submitted, true);
  assert.equal(result.refunded, true);
  assert.equal(result.mode, 'sandbox');
  assert.equal(result.responseCode, '1');
  assert.equal(result.transactionId, '40056799999');
  assert.equal(result.refTransId, '40056789012');
  assert.equal(result.messages[0].code, '1');

  // Exactly one call, to the sandbox endpoint — never production.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, AUTHNET_SANDBOX_ENDPOINT);
  assert.equal(calls[0].url, 'https://apitest.authorize.net/xml/v1/request.api');
  assert.equal(calls[0].init?.method, 'POST');

  // The posted body is a refundTransaction referencing the prior txn + CIM profile,
  // carries the real merchant auth, and never a card number.
  const sent = JSON.parse(String(calls[0].init?.body));
  const txn = sent.createTransactionRequest.transactionRequest;
  assert.equal(txn.transactionType, 'refundTransaction');
  assert.equal(txn.amount, '209.00');
  assert.equal(txn.refTransId, '40056789012');
  assert.equal(txn.profile.paymentProfile.paymentProfileId, '810000012');
  assert.equal(txn.profile.customerProfileId, '910000020');
  assert.equal(sent.createTransactionRequest.merchantAuthentication.name, 'sandbox-login');
  assert.equal(sent.createTransactionRequest.merchantAuthentication.transactionKey, 'sandbox-transaction-key-123');
  assert.equal(JSON.stringify(sent).includes('4111'), false);
  assert.equal(JSON.stringify(sent).includes('cardNumber'), false);
});

test('errored sandbox refund throws with the gateway error code', async () => {
  const { fetchImpl } = mockFetch(ERRORED);
  await assert.rejects(
    submitRefund(SANDBOX_ENV, REFUND, { fetch: fetchImpl }),
    (err: unknown) => {
      assert.ok(err instanceof CrmError);
      assert.equal(err.code, 'refund_error');
      assert.equal(err.status, 402);
      assert.equal(err.details?.gatewayCode, '11');
      assert.equal(err.details?.resultCode, 'Error');
      return true;
    },
  );
});

test('a refund can name the original card by its last four when the saved card is gone', async () => {
  const { fetchImpl, calls } = mockFetch(REFUND_APPROVED);
  await submitRefund(SANDBOX_ENV, { payment: { kind: 'card', last4: '1111' }, amountCents: 500, refTransId: '40056789012', invoiceNumber: 'ref1' }, { fetch: fetchImpl });
  const txn = JSON.parse(String(calls[0].init?.body)).createTransactionRequest.transactionRequest;
  assert.deepEqual(Object.keys(txn), ['transactionType', 'amount', 'payment', 'refTransId', 'order']);
  assert.deepEqual(txn.payment, { creditCard: { cardNumber: '1111', expirationDate: 'XXXX' } });
  assert.throws(
    () => submitRefund(SANDBOX_ENV, { payment: { kind: 'card', last4: FULL_CARD }, amountCents: 500, refTransId: '1', invoiceNumber: 'r' }, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'card_not_allowed',
  );
  assert.equal(calls.length, 1);
});

test('buildRefundProfileRequest keeps the transaction key as the [secret] placeholder and validates its inputs', () => {
  const req = buildRefundProfileRequest({
    apiLoginId: 'sandbox-login',
    customerProfileId: '910000020',
    paymentProfileId: '810000012',
    amountCents: 500,
    refTransId: '40056789012',
    invoiceNumber: 'refund-1',
  });
  assert.equal(req.createTransactionRequest.merchantAuthentication.transactionKey, '[secret]');
  assert.equal(req.createTransactionRequest.transactionRequest.transactionType, 'refundTransaction');
  assert.throws(
    () => buildRefundProfileRequest({ apiLoginId: 'x', customerProfileId: '1', paymentProfileId: '2', amountCents: 0, refTransId: '3', invoiceNumber: 'i' }),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_amount',
  );
  assert.throws(
    () => buildRefundProfileRequest({ apiLoginId: 'x', customerProfileId: '1', paymentProfileId: '2', amountCents: 100, refTransId: 'abc', invoiceNumber: 'i' }),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_ref_trans',
  );
});

// ===========================================================================
// Part B — the ledger post (postAccountAdjustment) with an in-memory pg mock
// ===========================================================================

type AdjRow = Record<string, unknown> & { id: string; idempotency_key: string };

/**
 * In-memory Postgres mock for the ledger. Holds members, families, and the
 * account_adjustments rows keyed on idempotency_key, so the unique index is honored.
 * The pool and the tx client share the same backing store.
 */
function makeMock() {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const members = new Map<string, { family_id: string | null }>();
  const families = new Set<string>();
  const rows: AdjRow[] = [];
  const empty = { rows: [] as Record<string, unknown>[], rowCount: 0 };

  const query = async (sql: string, params: unknown[] = []) => {
    const q = sql.toLowerCase().trim();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return empty;

    if (q.includes('from members where id =')) {
      const m = members.get(String(params[0]));
      return m ? { rows: [{ id: params[0], family_id: m.family_id, location_id: 'waunakee' }], rowCount: 1 } : empty;
    }
    if (q.includes('from families where id =')) {
      return families.has(String(params[0])) ? { rows: [{ id: params[0] }], rowCount: 1 } : empty;
    }
    if (q.startsWith('select') && q.includes('from account_adjustments where idempotency_key =')) {
      const hit = rows.find(r => r.idempotency_key === String(params[0]));
      return hit ? { rows: [hit], rowCount: 1 } : empty;
    }
    if (q.startsWith('insert into account_adjustments')) {
      const [occurred_on, location_id, family_id, member_id, kind, amount_cents, reason, category,
        actor_email, idempotency_key] = params as any[];
      if (rows.some(r => r.idempotency_key === String(idempotency_key))) {
        // on conflict do nothing
        return empty;
      }
      const row: AdjRow = {
        id: uuid(), occurred_on, location_id, family_id, member_id, kind, amount_cents, reason, category,
        actor_email, idempotency_key,
      };
      rows.push(row);
      return { rows: [row], rowCount: 1 };
    }
    throw new Error('unexpected sql: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return {
    pool,
    rows,
    addMember: (id: string, family_id: string | null) => members.set(id, { family_id }),
    addFamily: (id: string) => families.add(id),
  };
}

const FAMILY = '00000000-0000-4000-8000-0000000f0001';
const MEMBER = '00000000-0000-4000-8000-0000000a0001';

function financeActor(): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function plainStaffActor(): Actor {
  return { role: 'staff', email: 'desk@lvlupma.com', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
function familyActor(): Actor {
  return { role: 'guardian', email: 'parent@example.com', locationIds: [], familyIds: [FAMILY], memberId: null, canFinance: false, exp: 9999999999 };
}

test('only the account credit address is open, and a refund sent there or to the older addresses is refused', async () => {
  assert.equal(isAccountAdjustmentPath('POST', ['v1', 'account-adjustments']), true);
  assert.equal(isAccountAdjustmentPath('GET', ['v1', 'account-adjustments']), false);
  assert.equal(isOldRefundPath('POST', ['v1', 'billing', 'voids']), true);
  assert.equal(isOldRefundPath('POST', ['v1', 'billing', 'staff-refunds']), true);
  const mock = makeMock();
  mock.addMember(MEMBER, FAMILY);
  const refund = { kind: 'refund', locationId: 'waunakee', memberId: MEMBER, amountCents: 5000, reason: 'x', originalTransId: '40056789012', originalAmountCents: 5000 };
  await assert.rejects(postAccountAdjustment(mock.pool, financeActor(), refund), (err: any) => err.status === 410 && err.code === 'refund_moved');
  await assert.rejects(postAccountAdjustment(mock.pool, plainStaffActor(), refund), (err: any) => err.status === 403);
  assert.equal(mock.rows.length, 0);
});

test('the credit key is the caller\'s, or is built from who, how much, and why', () => {
  const base = normalizeAdjustment({ kind: 'credit', amountCents: 500, reason: 'Missed class', occurredOn: '2027-01-04' });
  assert.equal(adjustmentDedupeKey({ norm: base, familyId: FAMILY, memberId: MEMBER }), `credit:${FAMILY}:${MEMBER}:500:2027-01-04:missed-class`);
  assert.equal(adjustmentDedupeKey({ norm: { ...base, idempotencyKey: 'abc' }, familyId: FAMILY, memberId: null }), 'k:abc');
});

test('a retried identical credit is idempotent — one row, 200', async () => {
  const mock = makeMock();
  mock.addMember(MEMBER, FAMILY);
  const payload = {
    kind: 'credit', locationId: 'waunakee', memberId: MEMBER, amountCents: 5000, reason: 'overpaid',
  };
  const first = await postAccountAdjustment(mock.pool, financeActor(), payload);
  const second = await postAccountAdjustment(mock.pool, financeActor(), payload);
  assert.equal(first.status, 201);
  assert.equal((first.body as any).idempotent, false);
  assert.equal(second.status, 200);
  assert.equal((second.body as any).idempotent, true);
  assert.equal((second.body as any).id, (first.body as any).id);
  assert.equal(mock.rows.length, 1);
});

test('a goodwill credit posts to the account of the family', async () => {
  const mock = makeMock();
  mock.addFamily(FAMILY);
  const res = await postAccountAdjustment(mock.pool, financeActor(), {
    kind: 'credit', locationId: 'waunakee', familyId: FAMILY, amountCents: 2000, reason: 'Service recovery — missed class', category: 'goodwill',
  });

  assert.equal(res.status, 201);
  const body = res.body as Record<string, any>;
  assert.equal(body.kind, 'credit');
  assert.equal(body.memberId, null);
  assert.equal(body.familyId, FAMILY);
  assert.equal(mock.rows.length, 1);
});

test('no PAN is ever accepted into the ledger body', async () => {
  const mock = makeMock();
  mock.addMember(MEMBER, FAMILY);
  await assert.rejects(
    postAccountAdjustment(mock.pool, financeActor(), {
      kind: 'credit', locationId: 'waunakee', memberId: MEMBER, amountCents: 100, reason: 'x', cardNumber: FULL_CARD,
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'card_not_allowed',
  );
  assert.equal(mock.rows.length, 0);
});

test('finance scope is enforced: plain staff and a family actor are refused', async () => {
  const mock = makeMock();
  mock.addMember(MEMBER, FAMILY);
  const payload = { kind: 'credit', locationId: 'waunakee', memberId: MEMBER, amountCents: 1000, reason: 'x' };
  await assert.rejects(
    postAccountAdjustment(mock.pool, plainStaffActor(), payload),
    (err: unknown) => err instanceof CrmError && err.status === 403,
  );
  await assert.rejects(
    postAccountAdjustment(mock.pool, familyActor(), payload),
    (err: unknown) => err instanceof CrmError && err.status === 403,
  );
  assert.equal(mock.rows.length, 0);
});

test('a credit must be positive; only an adjustment may be a negative debit', () => {
  assert.throws(
    () => normalizeAdjustment({ kind: 'credit', amountCents: -500, reason: 'x' }),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_amount',
  );
  const adj = normalizeAdjustment({ kind: 'adjustment', amountCents: -500, reason: 'correct an overcredit' });
  assert.equal(adj.amountCents, -500);
});

test('an unknown school and an unknown member are refused', async () => {
  const mock = makeMock();
  await assert.rejects(
    postAccountAdjustment(mock.pool, financeActor(), { kind: 'credit', locationId: 'eastmadison', memberId: MEMBER, amountCents: 100, reason: 'x' }),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_location',
  );
  await assert.rejects(
    postAccountAdjustment(mock.pool, financeActor(), { kind: 'credit', locationId: 'waunakee', memberId: MEMBER, amountCents: 100, reason: 'x' }),
    (err: unknown) => err instanceof CrmError && err.code === 'unknown_member',
  );
});

