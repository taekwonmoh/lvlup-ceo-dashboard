/**
 * Facebook Lead Ads webhook (src/facebook-webhook.ts). Signature + parse are pure; the
 * handler is DB-free via a mock pool. Proves: HMAC-SHA256 signature verification; the GET
 * subscription handshake; 404 without the app secret; 401 on a bad signature; a verified
 * notification is ACKed; an inline field_data payload creates a lead only when
 * FB_LEADS_ENABLED is on; and nothing charges.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { Sql } from '../src/query.ts';
import { verifyFacebookSignature, parseLeadgenNotification, handleFacebookWebhook, isFacebookWebhookPath } from '../src/facebook-webhook.ts';

const SECRET = 'app-secret-123';
const VERIFY = 'verify-token-xyz';

function sign(body: string): string {
  return 'sha256=' + createHmac('sha256', SECRET).update(body, 'utf8').digest('hex');
}

function pool() {
  const leads: Record<string, any>[] = [];
  return {
    _leads: leads,
    query: async (sql: string, params: unknown[] = []) => {
      if (/^\s*insert into leads/i.test(sql)) { leads.push({ location_id: params[0], guardian_name: params[1], source: 'facebook' }); return { rows: [], rowCount: 1 }; }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Sql & { _leads: any[] };
}

test('path helper', () => {
  assert.equal(isFacebookWebhookPath('GET', ['v1', 'webhooks', 'facebook']), true);
  assert.equal(isFacebookWebhookPath('POST', ['v1', 'webhooks', 'facebook']), true);
  assert.equal(isFacebookWebhookPath('POST', ['v1', 'webhooks', 'other']), false);
});

test('signature verification', () => {
  const body = '{"a":1}';
  assert.equal(verifyFacebookSignature(body, sign(body), SECRET), true);
  assert.equal(verifyFacebookSignature(body, 'sha256=deadbeef', SECRET), false);
  assert.equal(verifyFacebookSignature(body, sign(body), null), false);
  assert.equal(verifyFacebookSignature(body, null, SECRET), false);
});

test('parse leadgen notification', () => {
  const body = JSON.stringify({ entry: [{ changes: [{ value: { leadgen_id: 'L1', form_id: 'F1', page_id: 'P1' } }] }] });
  const got = parseLeadgenNotification(body);
  assert.equal(got.length, 1);
  assert.equal(got[0].leadgenId, 'L1');
  assert.equal(got[0].formId, 'F1');
});

test('disabled (404) without the app secret', async () => {
  const res = await handleFacebookWebhook({ method: 'GET', parts: ['v1', 'webhooks', 'facebook'], search: new URLSearchParams(), rawBody: '', signature: null, pool: pool(), env: {} });
  assert.equal(res!.status, 404);
});

test('GET handshake echoes the challenge for a valid verify token; 403 otherwise', async () => {
  const env = { FB_APP_SECRET: SECRET, FB_WEBHOOK_VERIFY_TOKEN: VERIFY };
  const ok = await handleFacebookWebhook({ method: 'GET', parts: ['v1', 'webhooks', 'facebook'], search: new URLSearchParams({ 'hub.mode': 'subscribe', 'hub.verify_token': VERIFY, 'hub.challenge': '424242' }), rawBody: '', signature: null, pool: pool(), env });
  assert.equal(ok!.status, 200);
  assert.equal(ok!.text, '424242');
  const bad = await handleFacebookWebhook({ method: 'GET', parts: ['v1', 'webhooks', 'facebook'], search: new URLSearchParams({ 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong', 'hub.challenge': '1' }), rawBody: '', signature: null, pool: pool(), env });
  assert.equal(bad!.status, 403);
});

test('POST: bad signature 401; verified notification ACKs', async () => {
  const env = { FB_APP_SECRET: SECRET, FB_WEBHOOK_VERIFY_TOKEN: VERIFY };
  const body = JSON.stringify({ entry: [{ changes: [{ value: { leadgen_id: 'L1', form_id: 'F1', page_id: 'P1' } }] }] });
  const bad = await handleFacebookWebhook({ method: 'POST', parts: ['v1', 'webhooks', 'facebook'], rawBody: body, signature: 'sha256=bad', pool: pool(), env });
  assert.equal(bad!.status, 401);
  const ok = await handleFacebookWebhook({ method: 'POST', parts: ['v1', 'webhooks', 'facebook'], rawBody: body, signature: sign(body), pool: pool(), env });
  assert.equal(ok!.status, 200);
  assert.equal((ok!.body as any).received, 1);
  assert.equal((ok!.body as any).created, 0); // no inline field_data → nothing created
  assert.equal((ok!.body as any).charged, false);
});

test('POST with inline field_data creates a lead only when FB_LEADS_ENABLED is on', async () => {
  const body = JSON.stringify({ entry: [{ changes: [{ value: { leadgen_id: 'L2', form_id: 'F', page_id: 'P', location: 'waunakee', field_data: [{ name: 'full_name', values: ['Jordan Lee'] }, { name: 'email', values: ['j@example.com'] }] } }] }] });

  // Gated off → ACK but no lead.
  const off = pool() as any;
  const resOff = await handleFacebookWebhook({ method: 'POST', parts: ['v1', 'webhooks', 'facebook'], rawBody: body, signature: sign(body), pool: off, env: { FB_APP_SECRET: SECRET, FB_LEADS_ENABLED: '0' } });
  assert.equal((resOff!.body as any).created, 0);
  assert.equal(off._leads.length, 0);

  // Gated on → lead created.
  const on = pool() as any;
  const resOn = await handleFacebookWebhook({ method: 'POST', parts: ['v1', 'webhooks', 'facebook'], rawBody: body, signature: sign(body), pool: on, env: { FB_APP_SECRET: SECRET, FB_LEADS_ENABLED: '1' } });
  assert.equal((resOn!.body as any).created, 1);
  assert.equal(on._leads.length, 1);
  assert.equal(on._leads[0].source, 'facebook');
});
