/**
 * Authorize.net SANDBOX profile read (getCustomerProfile → masked card on file).
 * DB-free: fixtures + a mocked fetch, no real network and no live credentials.
 *
 * READ-ONLY path. These tests prove the read never charges, never returns a full
 * card/account number (last 4 only), stays shut without sandbox credentials,
 * refuses live mode, maps a profile-not-found gateway code to a CrmError, and
 * that the stored-columns fallback masks a method with NO fetch at all.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUTHNET_SANDBOX_ENDPOINT,
  buildGetCustomerProfileRequest,
  fetchCustomerProfile,
  maskStoredProfile,
  profileReadConfigured,
  type ProfileReadEnv,
} from '../src/authorize.ts';
import { CrmError } from '../src/errors.ts';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'authnet');
const CARD = readFileSync(join(fixtures, 'customer-profile.json'), 'utf8');
const BANK = readFileSync(join(fixtures, 'customer-profile-bank.json'), 'utf8');
const NOT_FOUND = readFileSync(join(fixtures, 'profile-not-found.json'), 'utf8');

type Recorded = { url: string; init: RequestInit | undefined };

function mockFetch(body: string, status = 200) {
  const calls: Recorded[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(body, { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const SANDBOX_ENV: ProfileReadEnv = {
  AUTHORIZENET_MODE: 'sandbox',
  AUTHORIZENET_API_LOGIN_ID: 'sandbox-login',
  AUTHORIZENET_TRANSACTION_KEY: 'sandbox-transaction-key-123',
};

const INPUT = { customerProfileId: '920000055' };

// --- the request builder -----------------------------------------------------

test('buildGetCustomerProfileRequest keeps the [secret] placeholder unless a real key is passed', () => {
  const previewed = buildGetCustomerProfileRequest({ apiLoginId: 'sandbox-login', customerProfileId: '920000055' });
  assert.equal(previewed.getCustomerProfileRequest.merchantAuthentication.transactionKey, '[secret]');
  assert.equal(previewed.getCustomerProfileRequest.customerProfileId, '920000055');

  const real = buildGetCustomerProfileRequest({
    apiLoginId: 'sandbox-login',
    customerProfileId: '920000055',
    transactionKey: 'sandbox-transaction-key-123',
  });
  assert.equal(real.getCustomerProfileRequest.merchantAuthentication.transactionKey, 'sandbox-transaction-key-123');
});

// --- the read gate (no network) ---------------------------------------------

test('no env: fetchCustomerProfile throws profile_read_disabled synchronously and never fetches', () => {
  const { fetchImpl, calls } = mockFetch(CARD);
  assert.throws(
    () => fetchCustomerProfile(undefined, INPUT, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'profile_read_disabled',
  );
  assert.equal(calls.length, 0);
});

test('live mode is refused even with credentials, no fetch', () => {
  const { fetchImpl, calls } = mockFetch(CARD);
  assert.throws(
    () => fetchCustomerProfile({ ...SANDBOX_ENV, AUTHORIZENET_MODE: 'live' }, INPUT, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && (err.code === 'live_disabled' || err.code === 'live_network_disabled'),
  );
  assert.equal(calls.length, 0);
});

test('missing sandbox credentials are refused before any fetch', () => {
  const { fetchImpl, calls } = mockFetch(CARD);
  assert.throws(
    () => fetchCustomerProfile({ AUTHORIZENET_MODE: 'sandbox' }, INPUT, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'gateway_credentials_missing',
  );
  assert.equal(calls.length, 0);
});

test('a non-numeric profile id (e.g. a smuggled card number) is refused before any fetch', () => {
  const { fetchImpl, calls } = mockFetch(CARD);
  assert.throws(
    () => fetchCustomerProfile(SANDBOX_ENV, { customerProfileId: '4111111111111111X' }, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'profile_required',
  );
  assert.throws(
    () => fetchCustomerProfile(SANDBOX_ENV, { customerProfileId: '' }, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'profile_required',
  );
  assert.equal(calls.length, 0);
});

// --- the submitter against fixtures -----------------------------------------

test('a configured read POSTs to the sandbox endpoint with the real key and returns a masked card', async () => {
  const { fetchImpl, calls } = mockFetch(CARD);
  const view = await fetchCustomerProfile(SANDBOX_ENV, INPUT, { fetch: fetchImpl });

  assert.equal(view.mode, 'sandbox');
  assert.equal(view.source, 'gateway');
  assert.equal(view.customerProfileId, '920000055');
  assert.equal(view.merchantCustomerId, '90006011');
  assert.equal(view.paymentMethods.length, 1);
  const m = view.paymentMethods[0];
  assert.equal(m.type, 'card');
  assert.equal(m.brand, 'Visa');
  assert.equal(m.last4, '1111');
  // getCustomerProfile masks the expiration as XXXX, so no month/year is surfaced.
  assert.equal(m.expMonth, null);
  assert.equal(m.expYear, null);
  assert.equal(m.isDefault, true);
  assert.equal(m.customerPaymentProfileId, '830000061');

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, AUTHNET_SANDBOX_ENDPOINT);
  assert.equal(calls[0].url, 'https://apitest.authorize.net/xml/v1/request.api');
  assert.equal(calls[0].init?.method, 'POST');
  const sent = JSON.parse(String(calls[0].init?.body));
  assert.equal(sent.getCustomerProfileRequest.merchantAuthentication.name, 'sandbox-login');
  // The REAL key is used on the wire (not the placeholder) when reading.
  assert.equal(sent.getCustomerProfileRequest.merchantAuthentication.transactionKey, 'sandbox-transaction-key-123');
  assert.equal(sent.getCustomerProfileRequest.customerProfileId, '920000055');

  // Never a full number anywhere in the returned view.
  const asText = JSON.stringify(view);
  assert.equal(asText.includes('XXXX1111'), false);
  assert.equal(asText.includes('411111'), false);
  assert.equal(/\d{12,}/.test(asText), false);
});

test('a bank + card profile masks both, parses a real expiry, and keeps the default flag', async () => {
  const { fetchImpl } = mockFetch(BANK);
  const view = await fetchCustomerProfile(SANDBOX_ENV, { customerProfileId: '920000777' }, { fetch: fetchImpl });
  assert.equal(view.paymentMethods.length, 2);

  const card = view.paymentMethods[0];
  assert.equal(card.type, 'card');
  assert.equal(card.brand, 'MasterCard');
  assert.equal(card.last4, '4444');
  assert.equal(card.expMonth, 12);
  assert.equal(card.expYear, 2027);
  assert.equal(card.isDefault, true);

  const bank = view.paymentMethods[1];
  assert.equal(bank.type, 'bank');
  assert.equal(bank.brand, 'checking');
  assert.equal(bank.last4, '6789');
  assert.equal(bank.expMonth, null);
  assert.equal(bank.isDefault, false);

  // No routing/account number leaks in full.
  assert.equal(JSON.stringify(view).includes('XXXXX6789'), false);
});

test('a UTF-8 BOM on the sandbox response is parsed, not fatal', async () => {
  const { fetchImpl } = mockFetch('﻿' + CARD);
  const view = await fetchCustomerProfile(SANDBOX_ENV, INPUT, { fetch: fetchImpl });
  assert.equal(view.paymentMethods[0].last4, '1111');
});

test('a profile-not-found (E00040) response throws a 404 CrmError with the gateway code', async () => {
  const { fetchImpl } = mockFetch(NOT_FOUND);
  await assert.rejects(
    fetchCustomerProfile(SANDBOX_ENV, INPUT, { fetch: fetchImpl }),
    (err: unknown) => {
      assert.ok(err instanceof CrmError);
      assert.equal(err.code, 'profile_read_error');
      assert.equal(err.status, 404);
      assert.equal(err.details?.gatewayCode, 'E00040');
      assert.equal(err.details?.resultCode, 'Error');
      return true;
    },
  );
});

test('a non-2xx sandbox response is a gateway_http_error, not a success', async () => {
  const { fetchImpl } = mockFetch('{"error":"gateway down"}', 503);
  await assert.rejects(
    fetchCustomerProfile(SANDBOX_ENV, INPUT, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'gateway_http_error',
  );
});

// --- the configured check ---------------------------------------------------

test('profileReadConfigured is true only with sandbox mode and both credentials, no flag needed', () => {
  // No BILLING_CHARGES_ENABLED required — a read never charges.
  assert.equal(profileReadConfigured(SANDBOX_ENV), true);
  assert.equal(profileReadConfigured(undefined), false);
  assert.equal(profileReadConfigured({ AUTHORIZENET_MODE: 'sandbox' }), false);
  assert.equal(profileReadConfigured({ ...SANDBOX_ENV, AUTHORIZENET_TRANSACTION_KEY: '' }), false);
  assert.equal(profileReadConfigured({ ...SANDBOX_ENV, AUTHORIZENET_MODE: 'live' }), false);
  assert.equal(profileReadConfigured({ ...SANDBOX_ENV, AUTHORIZENET_LIVE: '1' }), false);
});

// --- the stored-columns fallback (no network) -------------------------------

test('maskStoredProfile maps stored columns to a masked method with no last4 and no fetch', () => {
  const method = maskStoredProfile({
    customer_profile_id: '920000055',
    payment_profile_id: '830000061',
    brand: 'Visa',
    method_type: 'card',
    exp_month: 12,
    exp_year: 2027,
    is_default: true,
  });
  assert.equal(method.type, 'card');
  assert.equal(method.brand, 'Visa');
  // The table keeps no card number (last4 column dropped in migration 024).
  assert.equal(method.last4, null);
  assert.equal(method.expMonth, 12);
  assert.equal(method.expYear, 2027);
  assert.equal(method.isDefault, true);
  assert.equal(method.customerPaymentProfileId, '830000061');
});

test('maskStoredProfile treats an unknown method_type as a card and tolerates missing expiry', () => {
  const method = maskStoredProfile({ payment_profile_id: '830000061', brand: null, method_type: null });
  assert.equal(method.type, 'card');
  assert.equal(method.brand, null);
  assert.equal(method.expMonth, null);
  assert.equal(method.expYear, null);
  assert.equal(method.isDefault, false);

  const bank = maskStoredProfile({ payment_profile_id: '830000091', method_type: 'bank', exp_month: 13, exp_year: 0 });
  assert.equal(bank.type, 'bank');
  // An out-of-range month and a zero year are dropped.
  assert.equal(bank.expMonth, null);
  assert.equal(bank.expYear, null);
});
