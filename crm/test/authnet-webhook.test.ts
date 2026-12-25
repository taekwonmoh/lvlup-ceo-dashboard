/**
 * Inbound Authorize.net webhook endpoint (receive-side reconciliation). DB-free:
 * an in-memory query mock stands in for Postgres, there is no network, no live
 * credentials, and nothing is ever charged — the endpoint only reads events and
 * reconciles them against recorded charge outcomes.
 *
 * Proves: a valid X-ANET-Signature over the raw body passes and an altered body
 * or key fails; the `sha512=` prefix and hex case are both tolerated; the envelope
 * parser pulls notificationId/eventType/transId; a settlement confirms the
 * matching charge by transId; a refund/void/returned event on a charged period
 * reopens dunning (reusing the ladder, not duplicating it); an unknown event type
 * is stored and no-ops; a redelivered notificationId is a 200 no-op that
 * reconciles exactly once; and the route is disabled (404) with no Signature Key.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  verifyWebhookSignature,
  parseWebhookEvent,
  classifyEvent,
  decideReconcile,
  reconcileWebhookEvent,
  handleAuthnetWebhook,
  findChargeByTransId,
  type ParsedWebhookEvent,
  type MatchedCharge,
} from '../src/authnet-webhook.ts';
import type { DunningRecord } from '../src/dunning-run.ts';
import type { Queryable } from '../src/payment-link.ts';

const KEY = 'Simon7xWebhookSignatureKeySANDBOX';

/** Authorize.net signs the EXACT raw body: uppercase HMAC-SHA512 hex, `sha512=` prefix. */
function sign(rawBody: string, key = KEY): string {
  return 'sha512=' + createHmac('sha512', key).update(rawBody, 'utf8').digest('hex').toUpperCase();
}

/** A minimal Authorize.net transaction-event envelope. */
function envelope(partial: {
  notificationId?: string;
  eventType: string;
  transId?: string | null;
}): string {
  const payload: Record<string, unknown> = { entityName: 'transaction' };
  if (partial.transId !== null) payload.id = partial.transId ?? '40000012345';
  return JSON.stringify({
    notificationId: partial.notificationId ?? 'ntf-1',
    eventType: partial.eventType,
    eventDate: '2026-12-02T10:00:00.000Z',
    webhookId: 'wh-1',
    payload,
  });
}

// --- signature verification -------------------------------------------------

test('a valid signature over the raw body passes', () => {
  const body = envelope({ eventType: 'net.authorize.payment.authcapture.created' });
  assert.equal(verifyWebhookSignature(body, sign(body), KEY), true);
});

test('an altered body fails verification (signature is over the exact bytes)', () => {
  const body = envelope({ eventType: 'net.authorize.payment.authcapture.created' });
  const sig = sign(body);
  const tampered = body.replace('40000012345', '40000099999');
  assert.notEqual(tampered, body);
  assert.equal(verifyWebhookSignature(tampered, sig, KEY), false);
});

test('a wrong signature key fails verification', () => {
  const body = envelope({ eventType: 'net.authorize.payment.refund.created' });
  assert.equal(verifyWebhookSignature(body, sign(body, 'the-wrong-key'), KEY), false);
});

test('a missing key or missing header never verifies (no throw)', () => {
  const body = envelope({ eventType: 'net.authorize.payment.authcapture.created' });
  assert.equal(verifyWebhookSignature(body, sign(body), ''), false);
  assert.equal(verifyWebhookSignature(body, sign(body), undefined), false);
  assert.equal(verifyWebhookSignature(body, '', KEY), false);
  assert.equal(verifyWebhookSignature(body, null, KEY), false);
});

test('the sha512= prefix is optional and hex case is tolerated', () => {
  const body = envelope({ eventType: 'net.authorize.payment.authcapture.created' });
  const upperWithPrefix = sign(body); // sha512=<UPPER>
  const bareUpper = upperWithPrefix.replace(/^sha512=/, '');
  const bareLower = bareUpper.toLowerCase();
  const prefixLower = 'SHA512=' + bareLower;
  assert.equal(verifyWebhookSignature(body, upperWithPrefix, KEY), true);
  assert.equal(verifyWebhookSignature(body, bareUpper, KEY), true);
  assert.equal(verifyWebhookSignature(body, bareLower, KEY), true);
  assert.equal(verifyWebhookSignature(body, prefixLower, KEY), true);
});

// --- envelope parsing -------------------------------------------------------

test('parseWebhookEvent pulls notificationId, eventType, and the transaction id', () => {
  const ev = parseWebhookEvent(envelope({
    notificationId: 'ntf-abc',
    eventType: 'net.authorize.payment.refund.created',
    transId: '40000012345',
  }));
  assert.equal(ev.notificationId, 'ntf-abc');
  assert.equal(ev.eventType, 'net.authorize.payment.refund.created');
  assert.equal(ev.transId, '40000012345');
});

test('parseWebhookEvent leaves transId null when the payload has no transaction id', () => {
  const ev = parseWebhookEvent(envelope({ eventType: 'net.authorize.customer.created', transId: null }));
  assert.equal(ev.transId, null);
});

test('parseWebhookEvent rejects non-JSON and envelopes missing the required fields', () => {
  const isBadWebhook = (err: unknown) => (err as { code?: string }).code === 'bad_webhook';
  assert.throws(() => parseWebhookEvent('not json'), isBadWebhook);
  assert.throws(() => parseWebhookEvent(JSON.stringify({ eventType: 'x' })), isBadWebhook);
  assert.throws(() => parseWebhookEvent(JSON.stringify({ notificationId: 'n' })), isBadWebhook);
});

test('classifyEvent maps the event families', () => {
  assert.equal(classifyEvent('net.authorize.payment.authcapture.created'), 'settle');
  assert.equal(classifyEvent('net.authorize.payment.refund.created'), 'reversal');
  assert.equal(classifyEvent('net.authorize.payment.void.created'), 'reversal');
  assert.equal(classifyEvent('net.authorize.payment.returned'), 'after_fail');
  assert.equal(classifyEvent('net.authorize.payment.fraud.held'), 'after_fail');
  assert.equal(classifyEvent('net.authorize.customer.created'), 'unknown');
});

// --- pure reconciliation decision ------------------------------------------

const charged: MatchedCharge = {
  membershipId: 'm1',
  memberId: '90004002',
  locationId: 'waunakee',
  invoiceNumber: 'm1-2026-12',
  amountCents: 20900,
  transactionId: '40000012345',
  outcome: 'charged',
};

function parsed(eventType: string, transId: string | null = '40000012345'): ParsedWebhookEvent {
  return { notificationId: 'ntf-1', eventType, payload: { id: transId, entityName: 'transaction' }, transId };
}

test('a settlement on a charged period confirms the charge (no dunning change)', () => {
  const d = decideReconcile(parsed('net.authorize.payment.authcapture.created'), charged, '2026-12-02');
  assert.equal(d.kind, 'confirmed');
  if (d.kind === 'confirmed') {
    assert.equal(d.transId, '40000012345');
    assert.equal(d.invoiceNumber, 'm1-2026-12');
  }
});

test('a refund on a charged period reopens dunning with a synthetic failed item', () => {
  const d = decideReconcile(parsed('net.authorize.payment.refund.created'), charged, '2026-12-02');
  assert.equal(d.kind, 'reopen');
  if (d.kind === 'reopen') {
    assert.equal(d.item.outcome, 'failed');
    assert.equal(d.item.id, 'm1');
    assert.equal(d.item.invoiceNumber, 'm1-2026-12');
    assert.equal(d.item.locationId, 'waunakee');
    assert.equal(d.item.amountCents, 20900);
    assert.equal(d.item.gatewayCode, 'webhook_reversal');
  }
});

test('an eCheck return / fraud held on a charged period also reopens dunning', () => {
  for (const et of ['net.authorize.payment.returned', 'net.authorize.payment.fraud.held']) {
    const d = decideReconcile(parsed(et), charged, '2026-12-02');
    assert.equal(d.kind, 'reopen', et);
    if (d.kind === 'reopen') assert.equal(d.item.gatewayCode, 'webhook_after_fail');
  }
});

test('a known event with no matching charge, or a non-charged match, is unmatched', () => {
  assert.equal(decideReconcile(parsed('net.authorize.payment.refund.created'), null, '2026-12-02').kind, 'unmatched');
  const failed = { ...charged, outcome: 'failed' };
  assert.equal(decideReconcile(parsed('net.authorize.payment.refund.created'), failed, '2026-12-02').kind, 'unmatched');
});

test('an unknown event type is ignored (stored, no-op)', () => {
  assert.equal(decideReconcile(parsed('net.authorize.customer.created'), charged, '2026-12-02').kind, 'ignored_unknown');
});

// --- an in-memory Postgres stand-in -----------------------------------------

/**
 * Routes the handful of SQL statements this endpoint issues to in-memory state:
 * the webhook-event dedupe table, a canned charge-run lookup, and the dunning
 * upsert/load. No Postgres, no network.
 */
class MockDb implements Queryable {
  webhookRows = new Map<string, { eventType: string; transId: string | null; processed: boolean }>();
  dunning = new Map<string, DunningRecord>();
  chargeItems: Record<string, unknown>[];
  constructor(chargeItems: Record<string, unknown>[] = []) {
    this.chargeItems = chargeItems;
  }
  async query(sql: string, params: unknown[] = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/insert into billing_webhook_events/i.test(s)) {
      const [notificationId, eventType, transId] = params as [string, string, string | null];
      if (this.webhookRows.has(notificationId)) return { rows: [], rowCount: 0 };
      this.webhookRows.set(notificationId, { eventType, transId, processed: false });
      return { rows: [], rowCount: 1 };
    }
    if (/update billing_webhook_events set processed_at/i.test(s)) {
      const row = this.webhookRows.get(params[0] as string);
      if (row) row.processed = true;
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (/from billing_charge_runs/i.test(s)) {
      const transId = params[0] as string;
      const matches = this.chargeItems.filter(i => String(i.transactionId) === transId);
      matches.sort((a, b) => (b.outcome === 'charged' ? 1 : 0) - (a.outcome === 'charged' ? 1 : 0));
      return { rows: matches.length ? [{ item: matches[0] }] : [], rowCount: matches.length ? 1 : 0 };
    }
    if (/from billing_dunning where status = 'open'/i.test(s)) {
      const open = [...this.dunning.values()]
        .filter(r => r.status === 'open')
        .map(r => ({
          membership_id: r.membershipId, location_id: r.locationId, invoice_number: r.invoiceNumber,
          attempt: r.attempt, first_failed_on: r.firstFailedOn, last_attempt_on: r.lastAttemptOn,
          next_retry_on: r.nextRetryOn, status: r.status, membership_status: r.membershipStatus,
          last_gateway_code: r.lastGatewayCode, resolved_at: r.resolvedAt,
        }));
      return { rows: open, rowCount: open.length };
    }
    if (/insert into billing_dunning/i.test(s)) {
      const [membershipId, locationId, invoiceNumber, attempt, firstFailedOn, lastAttemptOn,
        nextRetryOn, status, membershipStatus, lastGatewayCode, resolvedAt] = params as any[];
      this.dunning.set(`${membershipId}\u0000${invoiceNumber}`, {
        membershipId, locationId, invoiceNumber, attempt, firstFailedOn, lastAttemptOn,
        nextRetryOn, status, membershipStatus, lastGatewayCode, resolvedAt,
      });
      return { rows: [], rowCount: 1 };
    }
    // The daily billing run's own bills are in daily-recurring-billing-db.test.ts.
    if (/from recurring_billing_items/i.test(s)) return { rows: [], rowCount: 0 };
    throw new Error('unexpected SQL: ' + s);
  }
}

const chargeItem = (over: Record<string, unknown> = {}) => ({
  id: 'm1', memberId: '90004002', locationId: 'waunakee', on: '2026-12-01',
  invoiceNumber: 'm1-2026-12', amountCents: 20900, outcome: 'charged',
  paymentProfileType: 'card', transactionId: '40000012345', gatewayCode: null, reason: null,
  ...over,
});

test('findChargeByTransId prefers a charged row and maps it', async () => {
  const db = new MockDb([
    chargeItem({ outcome: 'failed', transactionId: '40000012345' }),
    chargeItem({ outcome: 'charged', transactionId: '40000012345' }),
  ]);
  const found = await findChargeByTransId(db, '40000012345');
  assert.ok(found);
  assert.equal(found!.outcome, 'charged');
  assert.equal(found!.invoiceNumber, 'm1-2026-12');
  assert.equal(found!.amountCents, 20900);
  assert.equal(await findChargeByTransId(db, 'nope'), null);
});

test('reconcileWebhookEvent reopens the dunning ladder for a reversed charge', async () => {
  const db = new MockDb([chargeItem()]);
  const ev = parseWebhookEvent(envelope({ eventType: 'net.authorize.payment.refund.created', transId: '40000012345' }));
  const out = await reconcileWebhookEvent(db, ev, '2026-12-02');
  assert.equal(out.effect, 'reopen');
  assert.equal(out.reopened?.length, 1);
  const rec = db.dunning.get('m1\u0000m1-2026-12')!;
  assert.ok(rec, 'a dunning record was opened');
  assert.equal(rec.attempt, 1);
  assert.equal(rec.status, 'open');
  assert.equal(rec.firstFailedOn, '2026-12-02');
});

test('reconcileWebhookEvent is a no-op for a settlement and for an unknown event', async () => {
  const db = new MockDb([chargeItem()]);
  const settle = parseWebhookEvent(envelope({ eventType: 'net.authorize.payment.authcapture.created', transId: '40000012345' }));
  assert.equal((await reconcileWebhookEvent(db, settle, '2026-12-02')).effect, 'confirmed');
  const unknown = parseWebhookEvent(envelope({ eventType: 'net.authorize.customer.created', transId: '40000012345' }));
  assert.equal((await reconcileWebhookEvent(db, unknown, '2026-12-02')).effect, 'ignored_unknown');
  assert.equal(db.dunning.size, 0, 'neither touched the ladder');
});

// --- the HTTP handler: gating, signature, idempotency -----------------------

const WEBHOOK_PARTS = ['v1', 'webhooks', 'authnet'];

test('the route is disabled (404) when no Signature Key is configured', async () => {
  const db = new MockDb([chargeItem()]);
  const body = envelope({ eventType: 'net.authorize.payment.refund.created' });
  const res = await handleAuthnetWebhook({
    method: 'POST', parts: WEBHOOK_PARTS, rawBody: body, signature: sign(body),
    env: {}, pool: db,
  });
  assert.equal(res?.status, 404);
  assert.equal((res?.body as any).error.code, 'not_found');
  assert.equal(db.webhookRows.size, 0, 'nothing was stored');
});

test('a bad signature is rejected 401 before anything is stored or reconciled', async () => {
  const db = new MockDb([chargeItem()]);
  const body = envelope({ eventType: 'net.authorize.payment.refund.created' });
  const res = await handleAuthnetWebhook({
    method: 'POST', parts: WEBHOOK_PARTS, rawBody: body, signature: sign(body, 'wrong-key'),
    env: { AUTHORIZENET_WEBHOOK_SIGNATURE_KEY: KEY }, pool: db,
  });
  assert.equal(res?.status, 401);
  assert.equal((res?.body as any).error.code, 'bad_signature');
  assert.equal(db.webhookRows.size, 0);
  assert.equal(db.dunning.size, 0);
});

test('a valid settlement is stored, reconciled once, and returns 200 confirmed', async () => {
  const db = new MockDb([chargeItem()]);
  const body = envelope({ notificationId: 'ntf-settle', eventType: 'net.authorize.payment.authcapture.created', transId: '40000012345' });
  const res = await handleAuthnetWebhook({
    method: 'POST', parts: WEBHOOK_PARTS, rawBody: body, signature: sign(body),
    env: { AUTHORIZENET_WEBHOOK_SIGNATURE_KEY: KEY }, pool: db,
  });
  assert.equal(res?.status, 200);
  assert.equal((res?.body as any).effect, 'confirmed');
  assert.equal((res?.body as any).duplicate, false);
  assert.equal(db.webhookRows.get('ntf-settle')?.processed, true);
});

test('a valid reversal reopens dunning and returns 200 with the reopened count', async () => {
  const db = new MockDb([chargeItem()]);
  const body = envelope({ notificationId: 'ntf-refund', eventType: 'net.authorize.payment.refund.created', transId: '40000012345' });
  const res = await handleAuthnetWebhook({
    method: 'POST', parts: WEBHOOK_PARTS, rawBody: body, signature: sign(body),
    env: { AUTHORIZENET_WEBHOOK_SIGNATURE_KEY: KEY }, pool: db, now: new Date('2026-12-02T12:00:00Z'),
  });
  assert.equal(res?.status, 200);
  assert.equal((res?.body as any).effect, 'reopen');
  assert.equal((res?.body as any).reopened, 1);
  assert.equal(db.dunning.size, 1);
});

test('an unknown event type is stored and returns 200 ignored_unknown (no reconciliation)', async () => {
  const db = new MockDb([chargeItem()]);
  const body = envelope({ notificationId: 'ntf-unknown', eventType: 'net.authorize.customer.created', transId: '40000012345' });
  const res = await handleAuthnetWebhook({
    method: 'POST', parts: WEBHOOK_PARTS, rawBody: body, signature: sign(body),
    env: { AUTHORIZENET_WEBHOOK_SIGNATURE_KEY: KEY }, pool: db,
  });
  assert.equal(res?.status, 200);
  assert.equal((res?.body as any).effect, 'ignored_unknown');
  assert.equal(db.webhookRows.has('ntf-unknown'), true);
  assert.equal(db.dunning.size, 0);
});

test('a redelivered notificationId is a 200 no-op and reconciles exactly once', async () => {
  const db = new MockDb([chargeItem()]);
  const body = envelope({ notificationId: 'ntf-dup', eventType: 'net.authorize.payment.refund.created', transId: '40000012345' });
  const call = () => handleAuthnetWebhook({
    method: 'POST', parts: WEBHOOK_PARTS, rawBody: body, signature: sign(body),
    env: { AUTHORIZENET_WEBHOOK_SIGNATURE_KEY: KEY }, pool: db, now: new Date('2026-12-02T12:00:00Z'),
  });
  const first = await call();
  assert.equal(first?.status, 200);
  assert.equal((first?.body as any).duplicate, false);
  assert.equal((first?.body as any).effect, 'reopen');
  assert.equal(db.dunning.size, 1);
  const firstRec = { ...db.dunning.get('m1\u0000m1-2026-12')! };

  const second = await call();
  assert.equal(second?.status, 200);
  assert.equal((second?.body as any).duplicate, true);
  // The ladder did not advance a second time — the redelivery never reconciled.
  assert.deepEqual(db.dunning.get('m1\u0000m1-2026-12'), firstRec);
});

test('the handler ignores non-webhook paths (returns null to fall through)', async () => {
  const db = new MockDb();
  const res = await handleAuthnetWebhook({
    method: 'POST', parts: ['v1', 'charges', 'attempt'], rawBody: '{}', signature: '',
    env: { AUTHORIZENET_WEBHOOK_SIGNATURE_KEY: KEY }, pool: db,
  });
  assert.equal(res, null);
});
