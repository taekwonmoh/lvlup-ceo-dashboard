/**
 * Declined Card Rescue. DB-free mock pool. Proves HMAC tokens, public safe
 * context, school-scoped staff queue, gated outreach, no card numbers, and
 * the 151 migration (RLS, no 152).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import {
  handleCardRescue,
  handlePublicCardRescue,
  isCardRescuePath,
  isPublicCardRescuePath,
  openRescueFromDecline,
  readRescueToken,
  signRescueToken,
  rescueSecret,
} from '../src/card-rescue.ts';

const root = dirname(fileURLToPath(import.meta.url));
const SECRET = 'test-only-rescue-secret';
const MEMBER = '00000000-0000-4000-8000-0000000000aa';
const FAMILY = '00000000-0000-4000-8000-0000000000f1';
const CASE = '00000000-0000-4000-8000-0000000000c1';

function actor(role: Actor['role'], locationIds: string[] = []): Actor {
  return { role, email: role + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}

function env(extra: Record<string, string> = {}) {
  return {
    CRM_TOKEN_SECRET: SECRET,
    CRM_PUBLIC_BASE_URL: 'https://lvlupma.com',
    BILLING_CHARGES_ENABLED: '0',
    AUTHORIZENET_MODE: 'sandbox',
    BILLING_DECLINE_RETRY_DELAY: '3d',
    PAYMENT_DECLINE_NOTICES_ENABLED: '0',
    PAYMENT_DECLINE_SMS_ENABLED: '0',
    EMAIL_DELIVERY_ENABLED: '0',
    SMS_DELIVERY_ENABLED: '0',
    OUTBOUND_MODE: 'test',
    CRM_PARKED: '1',
    ...extra,
  };
}

function pool() {
  const cases = new Map<string, Record<string, any>>();
  const events: Record<string, any>[] = [];
  const members = new Map([[MEMBER, { id: MEMBER, first_name: 'Riley', last_name: 'Sample', location_id: 'waunakee', family_id: FAMILY }]]);
  const templates = new Map<string, Record<string, any>>();
  const db = {
    cases,
    events,
    release() {},
    connect: async (): Promise<unknown> => db,
    query: async (sql: string, params: unknown[] = []) => {
      if (/from billing_dunning/i.test(sql)) return { rows: [], rowCount: 0 };
      if (/from members where id/i.test(sql)) {
        const row = members.get(params[0] as string);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (/from declined_card_rescue_templates/i.test(sql)) {
        const row = templates.get(params[0] as string);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (/insert into declined_card_rescue_templates/i.test(sql)) {
        templates.set(params[0] as string, { email_subject: params[1], email_body: params[2], sms_body: params[3] });
        return { rows: [], rowCount: 1 };
      }
      if (/select id, status from declined_card_rescues where location_id/i.test(sql)) {
        const row = [...cases.values()].find(r => r.location_id === params[0] && r.invoice_number === params[1]);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (/insert into declined_card_rescues/i.test(sql)) {
        const row = {
          id: CASE,
          location_id: params[0], member_id: params[1], family_id: params[2], membership_id: params[3],
          dunning_id: params[4], invoice_number: params[5], amount_cents: params[6], declined_on: params[7],
          decline_reason: params[8], card_last4: params[9], status: 'open', retry_status: params[10],
          next_retry_on: params[11], attempt: params[12], link_nonce: params[13], link_expires_at: params[14],
          link_sent_at: null, link_opened_at: null, link_used_at: null, card_updated_at: null,
          followup_note: null, created_at: new Date().toISOString(), first_name: 'Riley', last_name: 'Sample',
        };
        cases.set(CASE, row);
        return { rows: [{ id: CASE }], rowCount: 1 };
      }
      if (/insert into declined_card_rescue_events/i.test(sql)) {
        events.push({ rescue_id: params[0], kind: params[1], summary: params[2] });
        return { rows: [], rowCount: 1 };
      }
      if (/from declined_card_rescues r/i.test(sql) && /where r.id/i.test(sql)) {
        const row = cases.get(params[0] as string);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (/from declined_card_rescues r/i.test(sql) && /link_nonce/i.test(sql)) {
        const row = [...cases.values()].find(r => r.link_nonce === params[0]);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (/from declined_card_rescues r/i.test(sql)) {
        let rows = [...cases.values()].filter(r => r.status === 'open' || r.status === 'card_updated');
        if (/location_id = any/i.test(sql) && Array.isArray(params[0])) {
          rows = rows.filter(r => (params[0] as string[]).includes(r.location_id));
        }
        return { rows, rowCount: rows.length };
      }
      if (/select link_nonce, link_expires_at/i.test(sql)) {
        const row = cases.get(params[0] as string);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (/update declined_card_rescues/i.test(sql)) {
        const row = cases.get(params[0] as string) || [...cases.values()][0];
        if (!row) return { rows: [], rowCount: 0 };
        if (/link_opened_at = now/i.test(sql)) row.link_opened_at = new Date().toISOString();
        if (/followup_note/i.test(sql)) row.followup_note = params[1];
        if (/status = 'resolved'/i.test(sql) && /card_updated_at/i.test(sql)) {
          row.status = 'resolved';
          row.retry_status = 'queued';
          row.card_updated_at = new Date().toISOString();
          row.link_used_at = new Date().toISOString();
          row.next_retry_on = params[1];
        } else if (/status = \$2/i.test(sql)) {
          row.status = params[1];
        }
        if (/retry_status = 'queued'/i.test(sql) && /next_retry_on = \$2/i.test(sql) && !/card_updated_at/i.test(sql)) {
          row.next_retry_on = params[1];
          row.retry_status = 'queued';
        }
        if (/link_nonce = \$2/i.test(sql)) {
          row.link_nonce = params[1];
          row.link_expires_at = params[2];
        }
        if (/link_sent_at = now/i.test(sql)) row.link_sent_at = new Date().toISOString();
        return { rows: [], rowCount: 1 };
      }
      if (/update billing_dunning/i.test(sql)) return { rows: [], rowCount: 0 };
      if (/insert into payment_profiles/i.test(sql)) return { rows: [{ id: 'saved', family_id: params[1] }], rowCount: 1 };
      if (/from payment_profiles/i.test(sql)) return { rows: [], rowCount: 0 };
      if (/from guardian_families/i.test(sql)) return { rows: [{ email: 'parent@example.test', phone: null }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  };
  return db as unknown as SqlPool & { cases: Map<string, Record<string, any>>; events: Record<string, any>[] };
}

test('HMAC rescue tokens are purpose-scoped, time-limited, and reject tampering', () => {
  const nonce = 'abcdefghijklmnopqrstuvwx';
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const token = signRescueToken(SECRET, nonce, exp);
  assert.equal(token.includes(MEMBER), false);
  assert.equal(token.includes('@'), false);
  const parsed = readRescueToken(token, SECRET);
  assert.equal(parsed.nonce, nonce);
  // A signature that already ends in aa stays valid if those two letters are written again.
  const spoiled = token.slice(0, -2) + (token.endsWith('aa') ? 'bb' : 'aa');
  assert.throws(() => readRescueToken(spoiled, SECRET), (err: unknown) => err instanceof CrmError);
  assert.throws(() => readRescueToken(token, 'other-secret'), (err: unknown) => err instanceof CrmError);
  const expired = signRescueToken(SECRET, nonce, Math.floor(Date.now() / 1000) - 10);
  assert.throws(() => readRescueToken(expired, SECRET), (err: unknown) => err instanceof CrmError && err.status === 410);
  assert.equal(rescueSecret({ CRM_TOKEN_SECRET: SECRET }), SECRET);
});

test('public resolve shows school, amount, date, and last4 only', async () => {
  const p = pool();
  await openRescueFromDecline(p, env(), {
    locationId: 'waunakee', memberId: MEMBER, familyId: FAMILY, invoiceNumber: 'INV-SAMPLE-1',
    amountCents: 18900, declinedOn: '2026-12-15', declineReason: 'Card expired', cardLast4: '4242',
  });
  const nonce = [...p.cases.values()][0].link_nonce;
  const token = signRescueToken(SECRET, nonce, Math.floor(Date.now() / 1000) + 3600);
  const res = await handlePublicCardRescue({
    method: 'GET', parts: ['v1', 'public', 'card-rescue', token], body: {}, pool: p, env: env(),
  });
  assert.equal(res.status, 200);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.valid, true);
  assert.equal(body.schoolName, 'Waunakee');
  assert.equal(body.amountCents, 18900);
  assert.equal(body.last4, '4242');
  assert.equal(body.charged, false);
  assert.equal('memberId' in body, false);
  assert.equal('familyId' in body, false);
  assert.equal(JSON.stringify(body).includes(MEMBER), false);
  assert.equal(JSON.stringify(body).includes('parent@'), false);
});

test('complete rejects a card number, and never says a card was saved when it was not', async () => {
  const p = pool();
  await openRescueFromDecline(p, env(), {
    locationId: 'waunakee', memberId: MEMBER, familyId: FAMILY, invoiceNumber: 'INV-SAMPLE-1',
    amountCents: 18900, declinedOn: '2026-12-15', cardLast4: '4242',
  });
  const nonce = [...p.cases.values()][0].link_nonce;
  const token = signRescueToken(SECRET, nonce, Math.floor(Date.now() / 1000) + 3600);
  const complete = (body: Record<string, unknown>) => handlePublicCardRescue({ method: 'POST', parts: ['v1', 'public', 'card-rescue', token, 'complete'], body, pool: p, env: env() });
  await assert.rejects(() => complete({ cardNumber: ['4111', '1111', '1111', '1111'].join('') }), (err: unknown) => err instanceof CrmError && err.code === 'card_not_allowed');
  // Saving cards is off, so the case stays open and the link still works later.
  await assert.rejects(
    () => complete({ opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'opaque-token-value' } }),
    (err: unknown) => err instanceof CrmError && err.code === 'card_link_off' && /front desk at Waunakee/.test(err.message),
  );
  const [row] = [...p.cases.values()];
  assert.deepEqual([row.status, row.link_used_at, p.events.some(e => e.kind === 'card_updated')], ['open', null, false]);
});

test('staff queue is school-scoped and send stays off when delivery flags are off', async () => {
  const p = pool();
  await openRescueFromDecline(p, env(), {
    locationId: 'waunakee', memberId: MEMBER, familyId: FAMILY, invoiceNumber: 'INV-SAMPLE-1',
    amountCents: 18900, declinedOn: '2026-12-15',
  });
  const listed = await handleCardRescue({
    method: 'GET', parts: ['v1', 'billing', 'card-rescue'], search: new URLSearchParams('school=all'),
    actor: actor('admin'), body: {}, pool: p, env: env(),
  });
  assert.equal(listed.status, 200);
  assert.equal(((listed.body as { cases: unknown[] }).cases).length, 1);
  await assert.rejects(
    () => handleCardRescue({
      method: 'GET', parts: ['v1', 'billing', 'card-rescue'], search: new URLSearchParams('school=verona'),
      actor: actor('staff', ['waunakee']), body: {}, pool: p, env: env(),
    }),
    (err: unknown) => err instanceof CrmError && err.status === 404,
  );
  const sent = await handleCardRescue({
    method: 'POST', parts: ['v1', 'billing', 'card-rescue', CASE, 'send'],
    actor: actor('admin'), body: {}, pool: p, env: env(),
  });
  assert.equal((sent.body as { disabled: boolean; charged: boolean }).disabled, true);
  assert.equal((sent.body as { charged: boolean }).charged, false);
  const retry = await handleCardRescue({
    method: 'POST', parts: ['v1', 'billing', 'card-rescue', CASE, 'retry'],
    actor: actor('admin'), body: {}, pool: p, env: env(),
  }).catch((err: unknown) => err);
  assert.ok(retry instanceof CrmError);
});

test('route helpers match the public and staff paths', () => {
  assert.equal(isPublicCardRescuePath('GET', ['v1', 'public', 'card-rescue', 'tok.sig']), true);
  assert.equal(isPublicCardRescuePath('POST', ['v1', 'public', 'card-rescue', 'tok.sig', 'complete']), true);
  assert.equal(isCardRescuePath('GET', ['v1', 'billing', 'card-rescue']), true);
  assert.equal(isCardRescuePath('POST', ['v1', 'billing', 'card-rescue', CASE, 'link']), true);
  assert.equal(isCardRescuePath('PUT', ['v1', 'billing', 'card-rescue', 'templates']), true);
});

test('migration 151 enables RLS and does not use 152', () => {
  const sql = readFileSync(join(root, '../migrations/151_declined_card_rescue.sql'), 'utf8');
  assert.match(sql, /declined_card_rescues enable row level security/);
  assert.match(sql, /declined_card_rescue_events enable row level security/);
  assert.match(sql, /declined_card_rescue_templates enable row level security/);
  assert.equal(/disable row level security/i.test(sql), false);
  assert.match(sql, /152 is reserved/);
  const wrangler = readFileSync(join(root, '../worker/wrangler.jsonc'), 'utf8');
  assert.equal(wrangler.includes('CARD_RESCUE_ENABLED'), false);
});
