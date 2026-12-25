/**
 * Refunds, credits & account adjustments (ops-refunds). DB-free and network-free.
 *
 * Two halves, both proven inert/safe by default:
 *   - The GATEWAY refund (submitRefund / attemptRefund / buildRefundProfileRequest)
 *     mirrors the charge path EXACTLY: a fixture + a mocked fetch, no real network
 *     and no live credentials. The gate stays shut by default (a synchronous throw
 *     with NO fetch), live is refused, a card number is refused, and an approved /
 *     errored sandbox refund is handled. The request references the PRIOR
 *     transaction id and a stored CIM profile, carries the `[secret]` placeholder
 *     in any previewed body and the real key only in the actual POST, and never a
 *     card number — and it only ever POSTs to the sandbox endpoint.
 *   - The LEDGER post (postAccountAdjustment) writes through an injected in-memory
 *     Postgres mock: a refund/credit/adjustment posts once and is idempotent on
 *     retry, a goodwill credit posts with NO gateway call, a refund can't exceed
 *     the original (per-request and cumulative), a PAN is refused, and the finance
 *     scope is enforced. With the charge gate off the gateway is never touched.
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
import { attemptRefund } from '../src/charge-gate.ts';
import {
  adjustmentDedupeKey,
  isRefundPath,
  normalizeAdjustment,
  postAccountAdjustment,
  type RefundEnv,
} from '../src/refunds.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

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

const SANDBOX_ENV: SubmitChargeEnv & RefundEnv = {
  BILLING_CHARGES_ENABLED: '1',
  AUTHORIZENET_MODE: 'sandbox',
  AUTHORIZENET_API_LOGIN_ID: 'sandbox-login',
  AUTHORIZENET_TRANSACTION_KEY: 'sandbox-transaction-key-123',
  STAFF_REFUNDS_ENABLED: '1',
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

test('default off: attemptRefund rejects with charges_disabled and never fetches', async () => {
  const { fetchImpl, calls } = mockFetch(REFUND_APPROVED);
  await assert.rejects(
    attemptRefund({}, REFUND, { fetch: fetchImpl }),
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

test('a card number in the refund attempt body is refused before any fetch', async () => {
  const { fetchImpl, calls } = mockFetch(REFUND_APPROVED);
  await assert.rejects(
    attemptRefund(SANDBOX_ENV, { ...REFUND, cardNumber: '4111111111111111' }, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'card_not_allowed',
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

test('attemptRefund threads the gate, the submit, and the declared profile type (off the body)', async () => {
  const { fetchImpl, calls } = mockFetch(REFUND_APPROVED);
  const result = await attemptRefund(
    SANDBOX_ENV,
    { ...REFUND, paymentProfileType: 'bank' },
    { fetch: fetchImpl },
  );
  assert.equal(result.refunded, true);
  assert.equal(result.paymentProfileType, 'bank');
  assert.equal(result.transactionId, '40056799999');
  assert.equal(calls.length, 1);
  assert.equal(JSON.stringify(JSON.parse(String(calls[0].init?.body))).includes('paymentProfileType'), false);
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
 * account_adjustments rows keyed on idempotency_key (so the unique index and the
 * refund cumulative-sum are both honored). Every SQL string is recorded so a test
 * can assert what was and was not written. The pool and the tx client share the
 * same backing store.
 */
function makeMock() {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const members = new Map<string, { family_id: string | null }>();
  const families = new Set<string>();
  const rows: AdjRow[] = [];
  const payments = new Map<string, Record<string, unknown>>();
  const seenSql: string[] = [];
  const empty = { rows: [] as Record<string, unknown>[], rowCount: 0 };

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return empty;

    if (q.includes('from members where id =')) {
      const m = members.get(String(params[0]));
      return m ? { rows: [{ id: params[0], family_id: m.family_id, location_id: 'waunakee' }], rowCount: 1 } : empty;
    }
    if (q.includes('from families where id =')) {
      return families.has(String(params[0])) ? { rows: [{ id: params[0] }], rowCount: 1 } : empty;
    }
    if (q.includes('pg_advisory_xact_lock')) return empty;
    if (q.includes('from manual_payments')) {
      const paid = payments.get(String(params[0]));
      return paid ? { rows: [paid], rowCount: 1 } : empty;
    }
    if (q.includes("kind = 'void'")) {
      const [loc, orig] = params as [string, string];
      const hit = rows.find(r => r.kind === 'void' && r.location_id === loc && r.original_trans_id === orig);
      return hit ? { rows: [hit], rowCount: 1 } : empty;
    }
    if (q.includes('select coalesce(sum(amount_cents)')) {
      const [loc, orig] = params as [string, string];
      const matching = rows.filter(r => r.kind === 'refund' && r.location_id === loc && r.original_trans_id === orig);
      const refunded = matching.reduce((s, r) => s + Number(r.amount_cents), 0);
      const originals = matching
        .map(r => Number(r.original_amount_cents))
        .filter(n => Number.isInteger(n) && n > 0);
      const original_amount = originals.length ? Math.min(...originals) : null;
      return { rows: [{ refunded, original_amount }], rowCount: 1 };
    }
    if (q.startsWith('select') && q.includes('from account_adjustments where idempotency_key =')) {
      const hit = rows.find(r => r.idempotency_key === String(params[0]));
      return hit ? { rows: [hit], rowCount: 1 } : empty;
    }
    if (q.startsWith('insert into account_adjustments')) {
      const [occurred_on, location_id, family_id, member_id, kind, amount_cents, reason, category,
        original_trans_id, original_invoice_number, original_amount_cents, , actor_email, idempotency_key] = params as any[];
      if (rows.some(r => r.idempotency_key === String(idempotency_key))) {
        // on conflict do nothing
        return empty;
      }
      const row: AdjRow = {
        id: uuid(), occurred_on, location_id, family_id, member_id, kind, amount_cents, reason, category,
        original_trans_id, original_invoice_number, original_amount_cents,
        gateway_status: 'none', gateway_trans_id: null, actor_email, idempotency_key,
      };
      rows.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (q.startsWith('update account_adjustments set gateway_status')) {
      const row = rows.find(r => r.id === String(params[0]));
      if (row) {
        row.gateway_status = q.includes("'submitted'") ? 'submitted' : 'failed';
        if (params.length > 1) row.gateway_trans_id = params[1];
      }
      return empty;
    }
    throw new Error('unexpected sql: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return {
    pool,
    rows,
    seenSql,
    addMember: (id: string, family_id: string | null) => members.set(id, { family_id }),
    addFamily: (id: string) => families.add(id),
    /** A card payment in the ledger, which is what a gateway refund looks up. */
    addPayment: (transId: string, total_cents: number) => payments.set(transId, {
      payment_ref: '00000000-0000-4000-8000-0000000e0001', location_id: 'waunakee', merchant_location_id: 'waunakee',
      member_id: MEMBER, family_id: FAMILY, method: 'card', invoice_number: 'inv-1',
      customer_profile_id: '910000020', payment_profile_id: '810000012', last4: '1111', total_cents,
    }),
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

const GATE_OFF: RefundEnv = { BILLING_CHARGES_ENABLED: '0', AUTHORIZENET_MODE: 'sandbox', STAFF_REFUNDS_ENABLED: '1' };

test('isRefundPath matches only POST /v1/account-adjustments', () => {
  assert.equal(isRefundPath('POST', ['v1', 'account-adjustments']), true);
  assert.equal(isRefundPath('GET', ['v1', 'account-adjustments']), false);
  assert.equal(isRefundPath('POST', ['v1', 'account-adjustments', 'x']), false);
  assert.equal(isRefundPath('POST', ['v1', 'refunds']), false);
});

test('adjustmentDedupeKey is deterministic and separates refund amounts, caller key wins', () => {
  const base = normalizeAdjustment({ kind: 'refund', amountCents: 500, reason: 'dup charge', originalTransId: '40056789012', originalAmountCents: 1000 });
  const k1 = adjustmentDedupeKey({ norm: base, locationId: 'waunakee', familyId: FAMILY, memberId: MEMBER });
  const k2 = adjustmentDedupeKey({ norm: { ...base, amountCents: 600 }, locationId: 'waunakee', familyId: FAMILY, memberId: MEMBER });
  assert.equal(k1, 'refund:waunakee:40056789012:500');
  assert.notEqual(k1, k2);
  const withKey = normalizeAdjustment({ kind: 'credit', amountCents: 500, reason: 'goodwill', idempotencyKey: 'abc' });
  assert.equal(adjustmentDedupeKey({ norm: withKey, locationId: 'waunakee', familyId: FAMILY, memberId: null }), 'k:abc');
});

test('a ledger refund posts once with the gateway untouched (gate off)', async () => {
  const mock = makeMock();
  mock.addMember(MEMBER, FAMILY);
  const res = await postAccountAdjustment(mock.pool, financeActor(), {
    kind: 'refund', locationId: 'waunakee', memberId: MEMBER, amountCents: 20900, reason: 'Duplicate June tuition charge',
    originalTransId: '40056789012', originalAmountCents: 20900, category: 'refund',
  }, GATE_OFF);

  assert.equal(res.status, 201);
  const body = res.body as Record<string, any>;
  assert.equal(body.kind, 'refund');
  assert.equal(body.amountCents, 20900);
  assert.equal(body.memberId, MEMBER);
  assert.equal(body.familyId, FAMILY);
  assert.equal(body.ledger, 'posted');
  assert.equal(body.idempotent, false);
  assert.equal(body.gatewayStatus, 'none');
  assert.equal(body.gateway.attempted, false);
  assert.equal(body.gateway.reason, 'charges_disabled');
  assert.equal(mock.rows.length, 1);
  // No gateway/charge SQL and nothing that looks like a gateway update ran.
  assert.equal(mock.seenSql.some(s => s.toLowerCase().includes('gateway_status =')), false);
});

test('a retried identical refund is idempotent — one row, 200', async () => {
  const mock = makeMock();
  mock.addMember(MEMBER, FAMILY);
  const payload = {
    kind: 'refund', locationId: 'waunakee', memberId: MEMBER, amountCents: 5000, reason: 'overpaid',
    originalTransId: '40056789012', originalAmountCents: 10000,
  };
  const first = await postAccountAdjustment(mock.pool, financeActor(), payload, GATE_OFF);
  const second = await postAccountAdjustment(mock.pool, financeActor(), payload, GATE_OFF);
  assert.equal(first.status, 201);
  assert.equal((first.body as any).idempotent, false);
  assert.equal(second.status, 200);
  assert.equal((second.body as any).idempotent, true);
  assert.equal((second.body as any).id, (first.body as any).id);
  assert.equal(mock.rows.length, 1);
});

test('a goodwill credit posts to the ledger with no gateway reference at all', async () => {
  const mock = makeMock();
  mock.addFamily(FAMILY);
  let refundCalled = false;
  const res = await postAccountAdjustment(mock.pool, financeActor(), {
    kind: 'credit', locationId: 'waunakee', familyId: FAMILY, amountCents: 2000, reason: 'Service recovery — missed class', category: 'goodwill',
  }, GATE_OFF, { attemptRefund: (async () => { refundCalled = true; return {} as any; }) as any });

  assert.equal(res.status, 201);
  const body = res.body as Record<string, any>;
  assert.equal(body.kind, 'credit');
  assert.equal(body.memberId, null);
  assert.equal(body.familyId, FAMILY);
  assert.equal(body.gateway.attempted, false);
  assert.equal(body.gateway.reason, 'not_applicable');
  assert.equal(refundCalled, false);
  assert.equal(mock.rows[0].original_trans_id, null);
});

test('a refund can never exceed the original — per request', () => {
  assert.throws(
    () => normalizeAdjustment({ kind: 'refund', amountCents: 12000, reason: 'x', originalTransId: '40056789012', originalAmountCents: 10000 }),
    (err: unknown) => err instanceof CrmError && err.code === 'refund_exceeds_original',
  );
});

test('cumulative refunds against one original can never exceed it', async () => {
  const mock = makeMock();
  mock.addMember(MEMBER, FAMILY);
  const base = { kind: 'refund', locationId: 'waunakee', memberId: MEMBER, originalTransId: '40056789012', originalAmountCents: 10000 };
  const a = await postAccountAdjustment(mock.pool, financeActor(), { ...base, amountCents: 7000, reason: 'partial one' }, GATE_OFF);
  assert.equal(a.status, 201);
  // A second partial of 4000 would push the total to 11000 > 10000 — refused.
  await assert.rejects(
    postAccountAdjustment(mock.pool, financeActor(), { ...base, amountCents: 4000, reason: 'partial two' }, GATE_OFF),
    (err: unknown) => err instanceof CrmError && err.code === 'refund_exceeds_original',
  );
  // A second partial of 3000 fits exactly.
  const c = await postAccountAdjustment(mock.pool, financeActor(), { ...base, amountCents: 3000, reason: 'partial two ok' }, GATE_OFF);
  assert.equal(c.status, 201);
  assert.equal(mock.rows.length, 2);
});

test('no PAN is ever accepted into the ledger body', async () => {
  const mock = makeMock();
  mock.addMember(MEMBER, FAMILY);
  await assert.rejects(
    postAccountAdjustment(mock.pool, financeActor(), {
      kind: 'refund', locationId: 'waunakee', memberId: MEMBER, amountCents: 100, reason: 'x',
      originalTransId: '40056789012', originalAmountCents: 1000, cardNumber: '4111111111111111',
    }, GATE_OFF),
    (err: unknown) => err instanceof CrmError && err.code === 'card_not_allowed',
  );
  assert.equal(mock.rows.length, 0);
});

test('finance scope is enforced: plain staff and a family actor are refused', async () => {
  const mock = makeMock();
  mock.addMember(MEMBER, FAMILY);
  const payload = { kind: 'credit', locationId: 'waunakee', memberId: MEMBER, amountCents: 1000, reason: 'x' };
  await assert.rejects(
    postAccountAdjustment(mock.pool, plainStaffActor(), payload, GATE_OFF),
    (err: unknown) => err instanceof CrmError && err.status === 403,
  );
  await assert.rejects(
    postAccountAdjustment(mock.pool, familyActor(), payload, GATE_OFF),
    (err: unknown) => err instanceof CrmError && err.status === 403,
  );
  assert.equal(mock.rows.length, 0);
});

test('refund and credit must be positive; only an adjustment may be a negative debit', () => {
  assert.throws(
    () => normalizeAdjustment({ kind: 'refund', amountCents: -500, reason: 'x', originalTransId: '1', originalAmountCents: 1000 }),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_amount',
  );
  assert.throws(
    () => normalizeAdjustment({ kind: 'credit', amountCents: -500, reason: 'x' }),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_amount',
  );
  const adj = normalizeAdjustment({ kind: 'adjustment', amountCents: -500, reason: 'correct an overcredit' });
  assert.equal(adj.amountCents, -500);
});

test('with the charge gate ON, a requested gateway refund is submitted and recorded — via the injected submitter only', async () => {
  const mock = makeMock();
  mock.addMember(MEMBER, FAMILY);
  mock.addPayment('40056789012', 5000);
  const calls: unknown[] = [];
  const stubRefund = (async (_env: unknown, body: unknown) => {
    calls.push(body);
    return { submitted: true, refunded: true, mode: 'sandbox', transactionId: '40056799999', responseCode: '1', refTransId: '40056789012', messages: [], raw: {}, paymentProfileType: 'card' };
  }) as any;
  const res = await postAccountAdjustment(mock.pool, financeActor(), {
    kind: 'refund', locationId: 'waunakee', memberId: MEMBER, amountCents: 5000, reason: 'card refund',
    originalTransId: '40056789012', originalInvoiceNumber: 'inv-1', originalAmountCents: 5000,
    gateway: true, customerProfileId: '910000020', paymentProfileId: '810000012', paymentProfileType: 'card',
  }, { ...SANDBOX_ENV }, { attemptRefund: stubRefund });

  const body = res.body as Record<string, any>;
  assert.equal(res.status, 201);
  assert.equal(body.gateway.attempted, true);
  assert.equal(body.gateway.status, 'submitted');
  assert.equal(body.gateway.transactionId, '40056799999');
  assert.equal(body.gatewayStatus, 'submitted');
  assert.equal(body.gatewayTransId, '40056799999');
  assert.equal(calls.length, 1);
  assert.equal(mock.rows[0].gateway_status, 'submitted');
});

test('with the charge gate OFF, the gateway submitter is never called even when a gateway refund is requested', async () => {
  const mock = makeMock();
  mock.addMember(MEMBER, FAMILY);
  let called = false;
  const res = await postAccountAdjustment(mock.pool, financeActor(), {
    kind: 'refund', locationId: 'waunakee', memberId: MEMBER, amountCents: 5000, reason: 'card refund',
    originalTransId: '40056789012', originalAmountCents: 5000,
    gateway: true, customerProfileId: '910000020', paymentProfileId: '810000012',
  }, GATE_OFF, { attemptRefund: (async () => { called = true; return {} as any; }) as any });

  assert.equal(called, false);
  assert.equal((res.body as any).gateway.attempted, false);
  assert.equal((res.body as any).gatewayStatus, 'none');
});

test('several partial refunds post to the ledger and a further one that would pass the original is refused', async () => {
  const mock = makeMock();
  mock.addMember(MEMBER, FAMILY);
  const base = {
    kind: 'refund', locationId: 'waunakee', memberId: MEMBER,
    originalTransId: '40056789012', originalAmountCents: 10000,
  };
  const first = await postAccountAdjustment(mock.pool, financeActor(), { ...base, amountCents: 4000, reason: 'partial one' }, GATE_OFF);
  const second = await postAccountAdjustment(mock.pool, financeActor(), { ...base, amountCents: 3500, reason: 'partial two' }, GATE_OFF);
  const third = await postAccountAdjustment(mock.pool, financeActor(), { ...base, amountCents: 2500, reason: 'partial three' }, GATE_OFF);
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.equal(third.status, 201);
  assert.equal((first.body as any).ledger, 'posted');
  assert.equal((third.body as any).amountCents, 2500);
  assert.equal(mock.rows.reduce((sum, row) => sum + Number(row.amount_cents), 0), 10000);
  await assert.rejects(
    postAccountAdjustment(mock.pool, financeActor(), { ...base, amountCents: 1, reason: 'one cent over' }, GATE_OFF),
    (err: unknown) => err instanceof CrmError && err.code === 'refund_exceeds_original',
  );
  assert.equal(mock.rows.length, 3);
  assert.equal(mock.rows.every(row => row.gateway_status === 'none'), true);
});

test('a later partial cannot raise the original amount to slip past the cap', async () => {
  const mock = makeMock();
  mock.addMember(MEMBER, FAMILY);
  const base = { kind: 'refund', locationId: 'waunakee', memberId: MEMBER, originalTransId: '40056789012' };
  await postAccountAdjustment(mock.pool, financeActor(), {
    ...base, amountCents: 6000, originalAmountCents: 10000, reason: 'first partial',
  }, GATE_OFF);
  await assert.rejects(
    postAccountAdjustment(mock.pool, financeActor(), {
      ...base, amountCents: 5000, originalAmountCents: 20000, reason: 'raised original',
    }, GATE_OFF),
    (err: unknown) => err instanceof CrmError && err.code === 'original_amount_mismatch',
  );
  assert.equal(mock.rows.length, 1);
});

test('a partial gateway refund submits the partial amount, and the gate off path never calls it', async () => {
  const mock = makeMock();
  mock.addMember(MEMBER, FAMILY);
  mock.addPayment('40056789012', 10000);
  const calls: Record<string, unknown>[] = [];
  const stubRefund = (async (_env: unknown, body: Record<string, unknown>) => {
    calls.push(body);
    return { submitted: true, refunded: true, mode: 'sandbox', transactionId: '40056799999', responseCode: '1', refTransId: '40056789012', messages: [], raw: {}, paymentProfileType: 'card' };
  }) as any;
  const payload = {
    kind: 'refund', locationId: 'waunakee', memberId: MEMBER, amountCents: 2500, reason: 'partial card refund',
    originalTransId: '40056789012', originalAmountCents: 10000,
    gateway: true, customerProfileId: '910000020', paymentProfileId: '810000012', paymentProfileType: 'card',
  };
  const off = await postAccountAdjustment(mock.pool, financeActor(), payload, GATE_OFF, { attemptRefund: stubRefund });
  assert.equal((off.body as any).gateway.attempted, false);
  assert.equal(calls.length, 0);

  const on = await postAccountAdjustment(mock.pool, financeActor(), {
    ...payload, amountCents: 1500, reason: 'partial card refund two',
  }, { ...SANDBOX_ENV }, { attemptRefund: stubRefund });
  assert.equal(on.status, 201);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].amountCents, 1500);
  assert.notEqual(calls[0].amountCents, 10000);
  assert.equal((on.body as any).gatewayStatus, 'submitted');
  assert.equal((on.body as any).ledger, 'posted');
});

test('an unknown school and an unknown member are refused', async () => {
  const mock = makeMock();
  await assert.rejects(
    postAccountAdjustment(mock.pool, financeActor(), { kind: 'credit', locationId: 'eastmadison', memberId: MEMBER, amountCents: 100, reason: 'x' }, GATE_OFF),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_location',
  );
  await assert.rejects(
    postAccountAdjustment(mock.pool, financeActor(), { kind: 'credit', locationId: 'waunakee', memberId: MEMBER, amountCents: 100, reason: 'x' }, GATE_OFF),
    (err: unknown) => err instanceof CrmError && err.code === 'unknown_member',
  );
});

test('a refund is refused while refunds are turned off, and nothing is written', async () => {
  const mock = makeMock();
  mock.addMember(MEMBER, FAMILY);
  mock.addPayment('40056789012', 5000);
  const payload = {
    kind: 'refund', locationId: 'waunakee', memberId: MEMBER, amountCents: 5000, reason: 'card refund',
    originalTransId: '40056789012', originalAmountCents: 5000, gateway: true,
  };
  let called = 0;
  const deps = { attemptRefund: (async () => { called += 1; return {} as any; }) as any };
  await assert.rejects(
    postAccountAdjustment(mock.pool, financeActor(), payload, { ...SANDBOX_ENV, STAFF_REFUNDS_ENABLED: undefined }, deps),
    (err: unknown) => err instanceof CrmError && err.status === 403 && err.code === 'refunds_off',
  );
  assert.equal(called + mock.rows.length, 0);
});

test('a card refund needs a payment the CRM has, for this family and amount', async () => {
  const mock = makeMock();
  mock.addMember(MEMBER, FAMILY);
  let called = 0;
  const deps = { attemptRefund: (async () => { called += 1; return {} as any; }) as any };
  const payload = {
    kind: 'refund', locationId: 'waunakee', memberId: MEMBER, amountCents: 5000, reason: 'card refund',
    originalTransId: '40056789012', originalAmountCents: 5000, gateway: true, customerProfileId: '1', paymentProfileId: '2',
  };
  await assert.rejects(postAccountAdjustment(mock.pool, financeActor(), payload, SANDBOX_ENV, deps), (err: any) => err.code === 'payment_not_found');
  // The browser says $50. The payment on file was $30.
  mock.addPayment('40056789012', 3000);
  await assert.rejects(postAccountAdjustment(mock.pool, financeActor(), payload, SANDBOX_ENV, deps), (err: any) => err.code === 'original_amount_mismatch');
  assert.equal(called + mock.rows.length, 0);
});
