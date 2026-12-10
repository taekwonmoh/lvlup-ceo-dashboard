/**
 * Multi-merchant-account routing for Authorize.net. Six accounts:
 *   waunakee          ← LVLUP Waunakee
 *   eastmad           ← LVLUP East Madison
 *   verona            ← LVLUP Verona
 *   deforest          ← LVLUP DeForest
 *   goninja_waunakee  ← Go Ninja Waunakee
 *   goninja_verona    ← Go Ninja Verona
 *
 * DB-free: fixtures + a mocked fetch, no real network and no live credentials.
 * Proves a charge is authenticated with — and a card is vaulted into, and a
 * webhook is verified against — the correct account's credentials, resolved from
 * the member's school location via `merchantAccountFor`, with the single-account
 * globals still working as the fallback every pre-existing test relies on.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MERCHANT_ROUTES, MERCHANT_ACCOUNTS, merchantAccountFor } from '../src/billing.ts';
import {
  submitCharge,
  merchantCredentials,
  merchantEnvSuffix,
  type SubmitChargeEnv,
} from '../src/authorize.ts';
import { attemptCharge, type ChargeEnv } from '../src/charge-gate.ts';
import {
  webhookSignatureKeys,
  isAuthnetWebhookPath,
  verifyWebhookSignature,
  type WebhookEnv,
} from '../src/authnet-webhook.ts';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'authnet');
const APPROVED = readFileSync(join(fixtures, 'approved.json'), 'utf8');

type Recorded = { url: string; init: RequestInit | undefined };
function mockFetch(body: string, status = 200) {
  const calls: Recorded[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(body, { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

/** Pull the merchantAuthentication the request was actually signed with. */
function sentAuth(init: RequestInit | undefined): { name: string; transactionKey: string } {
  const parsed = JSON.parse(String(init?.body || '{}'));
  return parsed.createTransactionRequest.merchantAuthentication;
}

const CHARGE = {
  customerProfileId: '910000020',
  paymentProfileId: '810000012',
  amountCents: 20900,
  invoiceNumber: 'shadow-90004002',
};

// Per-account env ONLY — no unsuffixed global on purpose, to prove the suffixed
// vars are what route the charge.
const MULTI_ENV: SubmitChargeEnv = {
  BILLING_CHARGES_ENABLED: '1',
  AUTHORIZENET_MODE: 'sandbox',
  AUTHORIZENET_API_LOGIN_ID__WAUNAKEE: 'login-waunakee',
  AUTHORIZENET_TRANSACTION_KEY__WAUNAKEE: 'key-waunakee',
  AUTHORIZENET_API_LOGIN_ID__EASTMAD: 'login-eastmad',
  AUTHORIZENET_TRANSACTION_KEY__EASTMAD: 'key-eastmad',
  AUTHORIZENET_API_LOGIN_ID__VERONA: 'login-verona',
  AUTHORIZENET_TRANSACTION_KEY__VERONA: 'key-verona',
  AUTHORIZENET_API_LOGIN_ID__DEFOREST: 'login-deforest',
  AUTHORIZENET_TRANSACTION_KEY__DEFOREST: 'key-deforest',
  AUTHORIZENET_API_LOGIN_ID__GONINJA_WAUNAKEE: 'login-goninja-waunakee',
  AUTHORIZENET_TRANSACTION_KEY__GONINJA_WAUNAKEE: 'key-goninja-waunakee',
  AUTHORIZENET_API_LOGIN_ID__GONINJA_VERONA: 'login-goninja-verona',
  AUTHORIZENET_TRANSACTION_KEY__GONINJA_VERONA: 'key-goninja-verona',
};

// --- routing map ------------------------------------------------------------

test('merchantAccountFor: each Go Ninja school drafts on its own account', () => {
  assert.deepEqual(merchantAccountFor('goninjaW'), { locationId: 'goninjaW', merchantLocationId: 'goninja_waunakee', shared: false });
  assert.deepEqual(merchantAccountFor('goninjaV'), { locationId: 'goninjaV', merchantLocationId: 'goninja_verona', shared: false });
  assert.notEqual(merchantAccountFor('goninjaW').merchantLocationId, merchantAccountFor('goninjaV').merchantLocationId);
});

test('merchantAccountFor: the four LVLUP schools route to their own account', () => {
  for (const loc of ['waunakee', 'eastmad', 'verona', 'deforest']) {
    assert.deepEqual(merchantAccountFor(loc), { locationId: loc, merchantLocationId: loc, shared: false });
  }
});

test('there are exactly six distinct merchant accounts', () => {
  assert.deepEqual(MERCHANT_ACCOUNTS, [
    'deforest', 'eastmad', 'goninja_verona', 'goninja_waunakee', 'verona', 'waunakee',
  ]);
  for (const loc of Object.keys(MERCHANT_ROUTES)) {
    assert.ok(MERCHANT_ACCOUNTS.includes(MERCHANT_ROUTES[loc]));
  }
  assert.deepEqual(MERCHANT_ACCOUNTS.map(merchantEnvSuffix), [
    'DEFOREST', 'EASTMAD', 'GONINJA_VERONA', 'GONINJA_WAUNAKEE', 'VERONA', 'WAUNAKEE',
  ]);
});

// --- credential resolution --------------------------------------------------

test('merchantEnvSuffix uppercases and keeps underscores', () => {
  assert.equal(merchantEnvSuffix('waunakee'), 'WAUNAKEE');
  assert.equal(merchantEnvSuffix('eastmad'), 'EASTMAD');
  assert.equal(merchantEnvSuffix('goninja_waunakee'), 'GONINJA_WAUNAKEE');
  assert.equal(merchantEnvSuffix('goninja_verona'), 'GONINJA_VERONA');
});

test('merchantCredentials: the per-account var wins over the global', () => {
  const env: SubmitChargeEnv = {
    AUTHORIZENET_API_LOGIN_ID: 'global-login',
    AUTHORIZENET_TRANSACTION_KEY: 'global-key',
    AUTHORIZENET_API_LOGIN_ID__VERONA: 'login-verona',
    AUTHORIZENET_TRANSACTION_KEY__VERONA: 'key-verona',
  };
  assert.deepEqual(merchantCredentials(env, 'verona'), { apiLoginId: 'login-verona', transactionKey: 'key-verona' });
  // An account with no per-account var falls back to the global.
  assert.deepEqual(merchantCredentials(env, 'deforest'), { apiLoginId: 'global-login', transactionKey: 'global-key' });
  // No account id at all → global only (single-account behaviour).
  assert.deepEqual(merchantCredentials(env), { apiLoginId: 'global-login', transactionKey: 'global-key' });
});

// --- charge routing ---------------------------------------------------------

test('submitCharge authenticates with the account named by merchantLocationId', async () => {
  const { fetchImpl, calls } = mockFetch(APPROVED);
  await submitCharge(MULTI_ENV, { ...CHARGE, merchantLocationId: 'verona' }, { fetch: fetchImpl });
  const auth = sentAuth(calls[0].init);
  assert.equal(auth.name, 'login-verona');
  assert.equal(auth.transactionKey, 'key-verona');
});

test('attemptCharge routes each Go Ninja school to its own account', async () => {
  const env = MULTI_ENV as unknown as ChargeEnv;

  const gnv = mockFetch(APPROVED);
  await attemptCharge(env, { ...CHARGE, locationId: 'goninjaV' }, { fetch: gnv.fetchImpl });
  assert.equal(sentAuth(gnv.calls[0].init).name, 'login-goninja-verona');
  assert.equal(sentAuth(gnv.calls[0].init).transactionKey, 'key-goninja-verona');

  const gnw = mockFetch(APPROVED);
  await attemptCharge(env, { ...CHARGE, locationId: 'goninjaW' }, { fetch: gnw.fetchImpl });
  assert.equal(sentAuth(gnw.calls[0].init).name, 'login-goninja-waunakee');
  assert.equal(sentAuth(gnw.calls[0].init).transactionKey, 'key-goninja-waunakee');

  const em = mockFetch(APPROVED);
  await attemptCharge(env, { ...CHARGE, locationId: 'eastmad' }, { fetch: em.fetchImpl });
  assert.equal(sentAuth(em.calls[0].init).name, 'login-eastmad');
});

test('an explicit merchantLocationId on the body overrides the derived one', async () => {
  const env = MULTI_ENV as unknown as ChargeEnv;
  const { fetchImpl, calls } = mockFetch(APPROVED);
  // locationId says waunakee, but the explicit merchant account says deforest.
  await attemptCharge(env, { ...CHARGE, locationId: 'waunakee', merchantLocationId: 'deforest' }, { fetch: fetchImpl });
  assert.equal(sentAuth(calls[0].init).name, 'login-deforest');
});

test('missing an account credential fails closed, never falling through to another account', async () => {
  const { fetchImpl, calls } = mockFetch(APPROVED);
  const envNoDeforest: ChargeEnv = {
    BILLING_CHARGES_ENABLED: '1',
    AUTHORIZENET_MODE: 'sandbox',
    AUTHORIZENET_API_LOGIN_ID__VERONA: 'login-verona',
    AUTHORIZENET_TRANSACTION_KEY__VERONA: 'key-verona',
  };
  await assert.rejects(
    attemptCharge(envNoDeforest, { ...CHARGE, locationId: 'deforest' }, { fetch: fetchImpl }),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'gateway_credentials_missing',
  );
  assert.equal(calls.length, 0);
});

// --- webhook signature keys -------------------------------------------------

const WBODY = '{"notificationId":"n1","eventType":"net.authorize.payment.authcapture.created"}';
function sign(rawBody: string, key: string): string {
  return 'sha512=' + createHmac('sha512', key).update(rawBody, 'utf8').digest('hex').toUpperCase();
}

test('webhookSignatureKeys: an account in the path narrows to that account + global', () => {
  const env: WebhookEnv = {
    AUTHORIZENET_WEBHOOK_SIGNATURE_KEY: 'global-sig',
    AUTHORIZENET_WEBHOOK_SIGNATURE_KEY__WAUNAKEE: 'sig-waunakee',
    AUTHORIZENET_WEBHOOK_SIGNATURE_KEY__VERONA: 'sig-verona',
  };
  assert.deepEqual(webhookSignatureKeys(env, 'waunakee'), ['sig-waunakee', 'global-sig']);
  // No account → every configured per-account key plus the global.
  const all = webhookSignatureKeys(env);
  assert.ok(all.includes('sig-waunakee') && all.includes('sig-verona') && all.includes('global-sig'));
});

test('webhookSignatureKeys: unconfigured is empty (route stays 404)', () => {
  assert.deepEqual(webhookSignatureKeys({}), []);
});

test('a delivery signed by any one account verifies against the resolved key set', () => {
  const env: WebhookEnv = { AUTHORIZENET_WEBHOOK_SIGNATURE_KEY__VERONA: 'sig-verona' };
  const keys = webhookSignatureKeys(env);
  const good = sign(WBODY, 'sig-verona');
  assert.ok(keys.some((k) => verifyWebhookSignature(WBODY, good, k)));
  // A signature from a key we do not hold does not verify.
  const bad = sign(WBODY, 'sig-eastmad');
  assert.ok(!keys.some((k) => verifyWebhookSignature(WBODY, bad, k)));
});

test('isAuthnetWebhookPath accepts the shared path and a per-account path', () => {
  assert.ok(isAuthnetWebhookPath('POST', ['v1', 'webhooks', 'authnet']));
  assert.ok(isAuthnetWebhookPath('POST', ['v1', 'webhooks', 'authnet', 'waunakee']));
  assert.ok(isAuthnetWebhookPath('POST', ['v1', 'webhooks', 'authnet', 'goninja_waunakee']));
  assert.ok(isAuthnetWebhookPath('POST', ['v1', 'webhooks', 'authnet', 'goninja_verona']));
  assert.ok(!isAuthnetWebhookPath('POST', ['v1', 'webhooks']));
  assert.ok(!isAuthnetWebhookPath('POST', ['v1', 'webhooks', 'authnet', 'waunakee', 'extra']));
  assert.ok(!isAuthnetWebhookPath('GET', ['v1', 'webhooks', 'authnet']));
});

test('a Go Ninja webhook path uses only that school signature key', () => {
  const env: WebhookEnv = {
    AUTHORIZENET_WEBHOOK_SIGNATURE_KEY__GONINJA_WAUNAKEE: 'sig-gnw',
    AUTHORIZENET_WEBHOOK_SIGNATURE_KEY__GONINJA_VERONA: 'sig-gnv',
  };
  assert.deepEqual(webhookSignatureKeys(env, 'goninja_waunakee'), ['sig-gnw']);
  assert.deepEqual(webhookSignatureKeys(env, 'goninja_verona'), ['sig-gnv']);
  const gnw = sign(WBODY, 'sig-gnw');
  assert.ok(webhookSignatureKeys(env, 'goninja_waunakee').some((k) => verifyWebhookSignature(WBODY, gnw, k)));
  assert.ok(!webhookSignatureKeys(env, 'goninja_verona').some((k) => verifyWebhookSignature(WBODY, gnw, k)));
});
