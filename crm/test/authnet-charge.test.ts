/**
 * Authorize.net SANDBOX charge path. DB-free: fixtures + a mocked fetch, no
 * real network and no live credentials. Proves the gate stays shut by default
 * and that an approved / declined / errored sandbox response is handled.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUTHNET_LIVE_ENDPOINT,
  AUTHNET_SANDBOX_ENDPOINT,
  submitCharge,
  submitVoid,
  type SubmitChargeEnv,
} from '../src/authorize.ts';
import { attemptCharge } from '../src/charge-gate.ts';
import { CrmError } from '../src/errors.ts';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'authnet');
const APPROVED = readFileSync(join(fixtures, 'approved.json'), 'utf8');
const DECLINED = readFileSync(join(fixtures, 'declined.json'), 'utf8');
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

const CHARGE = {
  customerProfileId: '910000020',
  paymentProfileId: '810000012',
  amountCents: 20900,
  invoiceNumber: 'shadow-90004002',
};

test('default off: submitCharge throws charges_disabled synchronously and never fetches', () => {
  const { fetchImpl, calls } = mockFetch(APPROVED);
  // No args at all — the old stub contract, a synchronous throw.
  assert.throws(() => submitCharge(), (err: unknown) => err instanceof CrmError && err.code === 'charges_disabled');
  // Flag absent, even with a mock fetch handed in.
  assert.throws(
    () => submitCharge({ AUTHORIZENET_MODE: 'sandbox' }, CHARGE, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'charges_disabled',
  );
  assert.equal(calls.length, 0);
});

test('default off: attemptCharge rejects with charges_disabled and never fetches', async () => {
  const { fetchImpl, calls } = mockFetch(APPROVED);
  await assert.rejects(
    attemptCharge({}, CHARGE, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'charges_disabled',
  );
  assert.equal(calls.length, 0);
});

test('live mode without the live acknowledgement is refused and never fetches', () => {
  const { fetchImpl, calls } = mockFetch(APPROVED);
  assert.throws(
    () => submitCharge({ ...SANDBOX_ENV, AUTHORIZENET_MODE: 'live' }, CHARGE, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && (err.code === 'live_disabled' || err.code === 'live_network_disabled'),
  );
  assert.equal(calls.length, 0);
});

test('missing sandbox credentials are refused before any fetch', () => {
  const { fetchImpl, calls } = mockFetch(APPROVED);
  assert.throws(
    () => submitCharge({ BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'sandbox' }, CHARGE, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'gateway_credentials_missing',
  );
  assert.equal(calls.length, 0);
});

test('a card number in the attempt body is refused before any fetch', async () => {
  const { fetchImpl, calls } = mockFetch(APPROVED);
  await assert.rejects(
    attemptCharge(SANDBOX_ENV, { ...CHARGE, cardNumber: '4111111111111111' }, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'card_not_allowed',
  );
  assert.equal(calls.length, 0);
});

test('approved sandbox charge: POSTs to the sandbox endpoint and returns a structured result', async () => {
  const { fetchImpl, calls } = mockFetch(APPROVED);
  const result = await submitCharge(SANDBOX_ENV, CHARGE, { fetch: fetchImpl });

  assert.equal(result.submitted, true);
  assert.equal(result.approved, true);
  assert.equal(result.mode, 'sandbox');
  assert.equal(result.responseCode, '1');
  assert.equal(result.transactionId, '40056789012');
  assert.equal(result.authCode, 'ABC123');
  assert.equal(result.avsResultCode, 'Y');
  assert.equal(result.messages[0].code, '1');

  // Exactly one call, to the sandbox endpoint — never production.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, AUTHNET_SANDBOX_ENDPOINT);
  assert.equal(calls[0].url, 'https://apitest.authorize.net/xml/v1/request.api');
  assert.equal(calls[0].init?.method, 'POST');

  // The posted body carries the real merchant auth and the CIM profile, never a card number.
  const sent = JSON.parse(String(calls[0].init?.body));
  assert.equal(sent.createTransactionRequest.merchantAuthentication.name, 'sandbox-login');
  assert.equal(sent.createTransactionRequest.merchantAuthentication.transactionKey, 'sandbox-transaction-key-123');
  assert.equal(sent.createTransactionRequest.transactionRequest.amount, '209.00');
  assert.equal(
    sent.createTransactionRequest.transactionRequest.profile.paymentProfile.paymentProfileId,
    '810000012',
  );
  assert.equal(JSON.stringify(sent).includes('4111'), false);
  assert.equal(JSON.stringify(sent).includes('cardNumber'), false);
});

test('attemptCharge threads the gate, the submit, and the declared profile type', async () => {
  const { fetchImpl, calls } = mockFetch(APPROVED);
  const result = await attemptCharge(
    SANDBOX_ENV,
    { ...CHARGE, paymentProfileType: 'bank' },
    { fetch: fetchImpl },
  );
  assert.equal(result.submitted, true);
  assert.equal(result.approved, true);
  assert.equal(result.paymentProfileType, 'bank');
  assert.equal(result.transactionId, '40056789012');
  assert.equal(calls.length, 1);
  // paymentProfileType is kept off the processor body.
  assert.equal(JSON.stringify(JSON.parse(String(calls[0].init?.body))).includes('paymentProfileType'), false);
});

test('a UTF-8 BOM on the sandbox response is parsed, not fatal', async () => {
  const { fetchImpl } = mockFetch('﻿' + APPROVED);
  const result = await submitCharge(SANDBOX_ENV, CHARGE, { fetch: fetchImpl });
  assert.equal(result.approved, true);
  assert.equal(result.transactionId, '40056789012');
});

test('declined sandbox charge throws with the gateway decline code', async () => {
  const { fetchImpl, calls } = mockFetch(DECLINED);
  await assert.rejects(
    submitCharge(SANDBOX_ENV, CHARGE, { fetch: fetchImpl }),
    (err: unknown) => {
      assert.ok(err instanceof CrmError);
      assert.equal(err.code, 'charge_declined');
      assert.equal(err.status, 402);
      assert.equal(err.details?.gatewayCode, '2');
      assert.equal(err.details?.responseCode, '2');
      return true;
    },
  );
  assert.equal(calls.length, 1);
});

test('errored sandbox charge throws with the gateway error code', async () => {
  const { fetchImpl } = mockFetch(ERRORED);
  await assert.rejects(
    submitCharge(SANDBOX_ENV, CHARGE, { fetch: fetchImpl }),
    (err: unknown) => {
      assert.ok(err instanceof CrmError);
      assert.equal(err.code, 'charge_error');
      assert.equal(err.status, 402);
      // An error row prefers the transactionResponse error code.
      assert.equal(err.details?.gatewayCode, '11');
      assert.equal(err.details?.resultCode, 'Error');
      return true;
    },
  );
});

test('a non-2xx sandbox response is a gateway_http_error, not an approval', async () => {
  const { fetchImpl } = mockFetch('{"error":"gateway down"}', 503);
  await assert.rejects(
    submitCharge(SANDBOX_ENV, CHARGE, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'gateway_http_error',
  );
});

test('a non-integer amount is refused by the request builder, no fetch', () => {
  const { fetchImpl, calls } = mockFetch(APPROVED);
  assert.throws(
    () => submitCharge(SANDBOX_ENV, { ...CHARGE, amountCents: 20.5 }, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_amount',
  );
  assert.equal(calls.length, 0);
});

test('live mode with both flags POSTs to the live host and still sends no card number', async () => {
  const { fetchImpl, calls } = mockFetch(APPROVED);
  const result = await submitCharge(
    { ...SANDBOX_ENV, AUTHORIZENET_MODE: 'live', AUTHORIZENET_LIVE: '1' },
    CHARGE,
    { fetch: fetchImpl },
  );
  assert.equal(result.mode, 'live');
  assert.equal(result.approved, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, AUTHNET_LIVE_ENDPOINT);
  assert.equal(calls[0].url.includes('apitest'), false);
  const sent = JSON.parse(String(calls[0].init?.body));
  assert.equal(sent.createTransactionRequest.transactionRequest.profile.customerProfileId, '910000020');
  assert.equal(JSON.stringify(sent).includes('cardNumber'), false);
});

test('a void posts voidTransaction for the whole prior id, and a partial amount is refused', async () => {
  const { fetchImpl, calls } = mockFetch(APPROVED);
  const { attemptVoid } = await import('../src/charge-gate.ts');
  await assert.rejects(
    () => attemptVoid(SANDBOX_ENV, { refTransId: '40056789012', originalAmountCents: 20900, amountCents: 1000 }, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'partial_void',
  );
  assert.equal(calls.length, 0);
  const result = await submitVoid(
    SANDBOX_ENV,
    { refTransId: '40056789012', invoiceNumber: 'void-1' },
    { fetch: fetchImpl },
  );
  assert.equal(result.voided, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, AUTHNET_SANDBOX_ENDPOINT);
  const sent = JSON.parse(String(calls[0].init?.body));
  assert.equal(sent.createTransactionRequest.transactionRequest.transactionType, 'voidTransaction');
  assert.equal(sent.createTransactionRequest.transactionRequest.refTransId, '40056789012');
  assert.equal(sent.createTransactionRequest.transactionRequest.amount, undefined);
  assert.equal(JSON.stringify(sent).includes('cardNumber'), false);
});
