/**
 * Authorize.net SANDBOX CIM vault path (Accept.js capture → stored profile).
 * DB-free: fixtures + a mocked fetch, no real network and no live credentials.
 * Proves the gate stays shut by default, that the request bodies nest the opaque
 * token correctly (and never a card number), and that a created / duplicate /
 * errored sandbox response is handled. A persistence round-trip uses an in-memory
 * query mock — the same shape payment-link.test.ts uses — so no Postgres is needed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUTHNET_SANDBOX_ENDPOINT,
  buildCreateCustomerPaymentProfileRequest,
  buildCreateCustomerProfileRequest,
  createCimProfile,
  type SubmitChargeEnv,
} from '../src/authorize.ts';
import { attemptCreateProfile, prepareCreateProfile } from '../src/charge-gate.ts';
import { storeVaultedProfile, type Queryable } from '../src/payment-link.ts';
import { CrmError } from '../src/errors.ts';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'authnet');
const CREATED = readFileSync(join(fixtures, 'profile-created.json'), 'utf8');
const ADDED = readFileSync(join(fixtures, 'payment-profile-added.json'), 'utf8');
const DUPLICATE = readFileSync(join(fixtures, 'profile-duplicate.json'), 'utf8');
const ERRORED = readFileSync(join(fixtures, 'profile-error.json'), 'utf8');

type Recorded = { url: string; init: RequestInit | undefined };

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

const OPAQUE = { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'eyJ0b2tlbiI6ImFiYzEyMzQ1Njc4OSJ9' };
const CAPTURE = { opaqueData: OPAQUE, merchantCustomerId: '90006011', email: 'ada.sample@example.test' };

// --- request builders -------------------------------------------------------

test('buildCreateCustomerProfileRequest nests the opaque token and keeps the [secret] placeholder', () => {
  const req = buildCreateCustomerProfileRequest({
    apiLoginId: 'sandbox-login',
    opaqueData: OPAQUE,
    merchantCustomerId: '90006011',
    description: 'LVLUP family fam-1',
    email: 'ada.sample@example.test',
  });
  const r = req.createCustomerProfileRequest;
  assert.equal(r.merchantAuthentication.name, 'sandbox-login');
  // No real transaction key leaks when none is passed.
  assert.equal(r.merchantAuthentication.transactionKey, '[secret]');
  assert.deepEqual((r.profile.paymentProfiles as any).payment.opaqueData, {
    dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT',
    dataValue: OPAQUE.dataValue,
  });
  assert.equal((r.profile as any).merchantCustomerId, '90006011');
  assert.equal((r.profile as any).email, 'ada.sample@example.test');
  assert.equal(r.validationMode, 'testMode');
  // Never a card number anywhere in the body.
  assert.equal(JSON.stringify(req).includes('cardNumber'), false);
});

// Authorize.net rejects a request whose elements are out of the order in AnetApiSchema.xsd.
test('both save requests list their elements in the order Authorize.net requires', () => {
  const created = buildCreateCustomerProfileRequest({
    apiLoginId: 'sandbox-login', opaqueData: OPAQUE, merchantCustomerId: '90006011', description: 'LVLUP', email: 'ada.sample@example.test',
  }).createCustomerProfileRequest;
  assert.deepEqual(Object.keys(created), ['merchantAuthentication', 'profile', 'validationMode']);
  assert.deepEqual(Object.keys(created.profile), ['merchantCustomerId', 'description', 'email', 'paymentProfiles']);
  assert.deepEqual(Object.keys(created.profile.paymentProfiles as object), ['customerType', 'payment']);
  const added = buildCreateCustomerPaymentProfileRequest({
    apiLoginId: 'sandbox-login', customerProfileId: '920000055', opaqueData: OPAQUE,
  }).createCustomerPaymentProfileRequest;
  assert.deepEqual(Object.keys(added), ['merchantAuthentication', 'customerProfileId', 'paymentProfile', 'validationMode']);
  assert.deepEqual(Object.keys(added.paymentProfile), ['customerType', 'payment']);
});

test('buildCreateCustomerProfileRequest uses a real transaction key only when one is passed', () => {
  const req = buildCreateCustomerProfileRequest({
    apiLoginId: 'sandbox-login',
    opaqueData: OPAQUE,
    transactionKey: 'sandbox-transaction-key-123',
  });
  assert.equal(req.createCustomerProfileRequest.merchantAuthentication.transactionKey, 'sandbox-transaction-key-123');
});

test('buildCreateCustomerPaymentProfileRequest targets an existing customer and nests the token', () => {
  const req = buildCreateCustomerPaymentProfileRequest({
    apiLoginId: 'sandbox-login',
    customerProfileId: '920000055',
    opaqueData: OPAQUE,
  });
  const r = req.createCustomerPaymentProfileRequest;
  assert.equal(r.customerProfileId, '920000055');
  assert.equal(r.merchantAuthentication.transactionKey, '[secret]');
  assert.deepEqual(r.paymentProfile.payment.opaqueData, {
    dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT',
    dataValue: OPAQUE.dataValue,
  });
  assert.equal(r.validationMode, 'testMode');
});

// --- the gate ---------------------------------------------------------------

test('default off: createCimProfile throws charges_disabled synchronously and never fetches', () => {
  const { fetchImpl, calls } = mockFetch(CREATED);
  assert.throws(() => createCimProfile(), (err: unknown) => err instanceof CrmError && err.code === 'charges_disabled');
  assert.throws(
    () => createCimProfile({ AUTHORIZENET_MODE: 'sandbox' }, CAPTURE, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'charges_disabled',
  );
  assert.equal(calls.length, 0);
});

test('default off: attemptCreateProfile rejects with charges_disabled and never fetches', async () => {
  const { fetchImpl, calls } = mockFetch(CREATED);
  await assert.rejects(
    attemptCreateProfile({}, CAPTURE, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'charges_disabled',
  );
  assert.equal(calls.length, 0);
});

test('live mode is refused even with the flag and credentials on, no fetch', () => {
  const { fetchImpl, calls } = mockFetch(CREATED);
  assert.throws(
    () => createCimProfile({ ...SANDBOX_ENV, AUTHORIZENET_MODE: 'live' }, CAPTURE, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && (err.code === 'live_disabled' || err.code === 'live_network_disabled'),
  );
  assert.equal(calls.length, 0);
});

test('live vaulting posts to the live endpoint when AUTHORIZENET_LIVE=1', async () => {
  const { AUTHNET_LIVE_ENDPOINT } = await import('../src/authorize.ts');
  const { fetchImpl, calls } = mockFetch(CREATED);
  const result = await createCimProfile({
    ...SANDBOX_ENV,
    AUTHORIZENET_MODE: 'live',
    AUTHORIZENET_LIVE: '1',
  }, CAPTURE, { fetch: fetchImpl });
  assert.equal(result.mode, 'live');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, AUTHNET_LIVE_ENDPOINT);
});

test('missing sandbox credentials are refused before any fetch', () => {
  const { fetchImpl, calls } = mockFetch(CREATED);
  assert.throws(
    () => createCimProfile({ BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'sandbox' }, CAPTURE, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'gateway_credentials_missing',
  );
  assert.equal(calls.length, 0);
});

test('a card number in the capture body is refused before any fetch', async () => {
  const { fetchImpl, calls } = mockFetch(CREATED);
  await assert.rejects(
    attemptCreateProfile(SANDBOX_ENV, { ...CAPTURE, cardNumber: '4111111111111111' } as any, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'card_not_allowed',
  );
  // And directly at the submitter too.
  assert.throws(
    () => createCimProfile(SANDBOX_ENV, { ...CAPTURE, pan: '4111111111111111' } as any, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'card_not_allowed',
  );
  assert.equal(calls.length, 0);
});

test('a missing or too-short Accept.js token is refused before any fetch', async () => {
  const { fetchImpl, calls } = mockFetch(CREATED);
  await assert.rejects(
    attemptCreateProfile(SANDBOX_ENV, { opaqueData: { dataDescriptor: 'X', dataValue: 'short' } }, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_token',
  );
  assert.equal(calls.length, 0);
});

test('prepareCreateProfile builds a request without ever calling the network', () => {
  const out = prepareCreateProfile(SANDBOX_ENV, CAPTURE);
  assert.equal(out.stored, false);
  assert.equal(out.mode, 'sandbox');
  assert.ok((out.request as any).createCustomerProfileRequest);
  // The preview never carries a real key.
  assert.equal(
    (out.request as any).createCustomerProfileRequest.merchantAuthentication.transactionKey,
    '[secret]',
  );
});

// --- the submitter against fixtures -----------------------------------------

test('a new sandbox profile: POSTs to the sandbox endpoint and returns both ids', async () => {
  const { fetchImpl, calls } = mockFetch(CREATED);
  const result = await createCimProfile(SANDBOX_ENV, CAPTURE, { fetch: fetchImpl });

  assert.equal(result.created, true);
  assert.equal(result.mode, 'sandbox');
  assert.equal(result.duplicate, false);
  assert.equal(result.customerProfileId, '920000055');
  assert.equal(result.customerPaymentProfileId, '830000061');

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, AUTHNET_SANDBOX_ENDPOINT);
  assert.equal(calls[0].url, 'https://apitest.authorize.net/xml/v1/request.api');
  assert.equal(calls[0].init?.method, 'POST');

  const sent = JSON.parse(String(calls[0].init?.body));
  assert.equal(sent.createCustomerProfileRequest.merchantAuthentication.name, 'sandbox-login');
  // The REAL key is used on the wire (not the placeholder) when submitting.
  assert.equal(sent.createCustomerProfileRequest.merchantAuthentication.transactionKey, 'sandbox-transaction-key-123');
  assert.equal(
    sent.createCustomerProfileRequest.profile.paymentProfiles.payment.opaqueData.dataValue,
    OPAQUE.dataValue,
  );
  // Never a card number on the wire.
  assert.equal(JSON.stringify(sent).includes('4111'), false);
  assert.equal(JSON.stringify(sent).includes('cardNumber'), false);
});

test('adding a payment profile to an existing customer parses the singular id', async () => {
  const { fetchImpl, calls } = mockFetch(ADDED);
  const result = await createCimProfile(
    SANDBOX_ENV,
    { ...CAPTURE, customerProfileId: '920000055' },
    { fetch: fetchImpl },
  );
  assert.equal(result.customerProfileId, '920000055');
  assert.equal(result.customerPaymentProfileId, '830000077');
  const sent = JSON.parse(String(calls[0].init?.body));
  assert.ok(sent.createCustomerPaymentProfileRequest);
  assert.equal(sent.createCustomerPaymentProfileRequest.customerProfileId, '920000055');
});

test('a UTF-8 BOM on the sandbox response is parsed, not fatal', async () => {
  const { fetchImpl } = mockFetch('﻿' + CREATED);
  const result = await createCimProfile(SANDBOX_ENV, CAPTURE, { fetch: fetchImpl });
  assert.equal(result.created, true);
  assert.equal(result.customerProfileId, '920000055');
});

test('a duplicate (E00039) is treated as success and returns the existing customer id', async () => {
  const { fetchImpl, calls } = mockFetch(DUPLICATE);
  const result = await createCimProfile(SANDBOX_ENV, CAPTURE, { fetch: fetchImpl });
  assert.equal(result.created, true);
  assert.equal(result.duplicate, true);
  // Parsed out of "A duplicate record with ID 920000055 already exists."
  assert.equal(result.customerProfileId, '920000055');
  assert.equal(calls.length, 1);
});

test('a duplicate on an existing-customer add returns that customer id', async () => {
  const { fetchImpl } = mockFetch(DUPLICATE);
  const result = await createCimProfile(
    SANDBOX_ENV,
    { ...CAPTURE, customerProfileId: '910000777' },
    { fetch: fetchImpl },
  );
  assert.equal(result.duplicate, true);
  assert.equal(result.customerProfileId, '910000777');
});

test('an errored sandbox response throws with the gateway error code', async () => {
  const { fetchImpl } = mockFetch(ERRORED);
  await assert.rejects(
    createCimProfile(SANDBOX_ENV, CAPTURE, { fetch: fetchImpl }),
    (err: unknown) => {
      assert.ok(err instanceof CrmError);
      assert.equal(err.code, 'profile_create_error');
      assert.equal(err.status, 402);
      assert.equal(err.details?.gatewayCode, 'E00114');
      assert.equal(err.details?.resultCode, 'Error');
      return true;
    },
  );
});

test('a non-2xx sandbox response is a gateway_http_error, not a success', async () => {
  const { fetchImpl } = mockFetch('{"error":"gateway down"}', 503);
  await assert.rejects(
    createCimProfile(SANDBOX_ENV, CAPTURE, { fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'gateway_http_error',
  );
});

// --- persistence round-trip (in-memory query mock, no Postgres) -------------

test('storeVaultedProfile writes the confirmed sandbox row with the right conflict key', async () => {
  const calls: { sql: string; params: unknown[] }[] = [];
  const client: Queryable = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      return { rows: /returning id/.test(sql) ? [{ id: 'saved', family_id: params[1] }] : [], rowCount: 1 };
    },
  };
  const saved = await storeVaultedProfile(client, {
    merchantLocationId: 'waunakee',
    familyId: '11111111-1111-1111-1111-111111111111',
    customerProfileId: '920000055',
    paymentProfileId: '830000061',
    methodType: 'card',
  });
  assert.deepEqual(saved, { id: 'saved', shared: false });
  // The family's earlier default is cleared first, its own and any shared one, so only one is ever the default.
  // The family is locked before that, so two cards saved at the same moment cannot both end up the default.
  assert.match(calls[0].sql, /select 1 from families where id = \$1 for no key update/);
  assert.match(calls[1].sql, /set is_default = false where family_id = \$1 and location_id = \$2/);
  assert.match(calls[2].sql, /update payment_profile_links set is_default = false/);
  const insert = calls[3];
  assert.match(calls[4].sql, /delete from payment_method_removals/);
  assert.equal(calls.length, 5);
  assert.match(insert.sql, /insert into payment_profiles/i);
  assert.match(insert.sql, /on conflict \(location_id, customer_profile_id, payment_profile_id\)/i);
  assert.match(insert.sql, /'confirmed'/);
  // location, family, customer id, payment id, method, brand, last4, exp month, exp year, is_default, environment.
  assert.deepEqual(insert.params, [
    'waunakee',
    '11111111-1111-1111-1111-111111111111',
    '920000055',
    '830000061',
    'card',
    null,
    null,
    null,
    null,
    true,
    'sandbox',
  ]);
});

test('storeVaultedProfile refuses a non-numeric profile id (no card number ever reaches the table)', async () => {
  const client: Queryable = { async query() { return { rows: [], rowCount: 0 }; } };
  await assert.rejects(
    storeVaultedProfile(client, {
      merchantLocationId: 'waunakee',
      familyId: '11111111-1111-1111-1111-111111111111',
      customerProfileId: '4111111111111111',
      paymentProfileId: '830000061',
      methodType: 'card',
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'profile_required',
  );
});
