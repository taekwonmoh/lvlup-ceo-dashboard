/**
 * Self-service card-update links backend (src/card-update-links.ts). DB-free via a small
 * stateful mock pool. Proves: staff guard + school scope; the CARD_UPDATE_LINKS_ENABLED
 * write gate (off ⇒ disabled, nothing written) on both issue and complete; reads work
 * ungated; the public resolve reveals only first name + school and hides unknown tokens;
 * a card number anywhere in a body is refused; every response is charged:false; and the
 * migration is additive, dev-only, and never charges.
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
  handleCardUpdateLinks, handlePublicCardUpdate,
  isCardUpdateLinksPath, isPublicCardUpdatePath, cardUpdateLinksEnabled,
} from '../src/card-update-links.ts';

const root = dirname(fileURLToPath(import.meta.url));
const MEMBER = '00000000-0000-4000-8000-0000000000aa';
const OTHER = '00000000-0000-4000-8000-0000000000bb';
const FAMILY = '00000000-0000-4000-8000-0000000000f1';
const OPAQUE = { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'sandbox-accept-update-token' };
const vaultOk = async () => ({
  created: true as const, mode: 'sandbox' as const, customerProfileId: '111111',
  customerPaymentProfileId: '222222', duplicate: false, messages: [], raw: {},
});
const fetchOk = async () => ({
  mode: 'sandbox' as const, source: 'gateway' as const, customerProfileId: '111111', merchantCustomerId: null,
  paymentMethods: [{ customerPaymentProfileId: '222222', type: 'card' as const, brand: 'Visa', last4: '4242', expMonth: 12, expYear: 2028, isDefault: true }],
});

function actor(role: Actor['role'], locationIds: string[] = []): Actor {
  return { role, email: role + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

// Stateful mock: members keyed by id; links keyed by token.
function pool() {
  const links = new Map<string, Record<string, any>>();
  const members = new Map<string, Record<string, any>>([
    [MEMBER, { id: MEMBER, first_name: 'Riley', last_name: 'Nguyen', location_id: 'waunakee', family_id: FAMILY, email: 'riley@example.test', email_opt_in: true, sms_opt_in: true }],
    [OTHER, { id: OTHER, first_name: 'Devon', last_name: 'Ortiz', location_id: 'verona', family_id: '00000000-0000-4000-8000-0000000000f2', email: null }],
  ]);
  const profiles: Record<string, any>[] = [];
  const db = {
    _links: links,
    _profiles: profiles,
    release() {},
    connect: async (): Promise<unknown> => db,
    query: async (sql: string, params: unknown[] = []) => {
      if (/from members where id/i.test(sql)) {
        const row = members.get(params[0] as string);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (/from merchant_accounts where location_id/i.test(sql)) {
        return { rows: [{ api_login_id: 'login-waunakee', client_key: 'public-client-key', environment: 'sandbox' }], rowCount: 1 };
      }
      if (/from guardian_families/i.test(sql)) {
        if (params[0] !== FAMILY) return { rows: [], rowCount: 0 };
        return { rows: [{ first_name: 'Pat', email: 'pat@example.test', phone: '6085550100' }], rowCount: 1 };
      }
      if (/select customer_profile_id from payment_profiles/i.test(sql)) {
        return { rows: [], rowCount: 0 };
      }
      if (/^\s*update payment_profiles set is_default = false/i.test(sql)) return { rows: [], rowCount: 1 };
      if (/^\s*insert into payment_profiles/i.test(sql)) {
        const row = { id: '00000000-0000-4000-8000-0000000000p1', location_id: params[0], family_id: params[1], customer_profile_id: params[2], payment_profile_id: params[3] };
        profiles.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (/select id from payment_profiles/i.test(sql)) {
        return { rows: profiles[0] ? [{ id: profiles[0].id }] : [], rowCount: profiles[0] ? 1 : 0 };
      }
      if (/^\s*insert into payment_profile_links/i.test(sql)) return { rows: [], rowCount: 1 };
      if (/^\s*insert into card_update_links/i.test(sql)) {
        const [token, memberId, createdBy, expiresAt] = params as any[];
        const row = { token, member_id: memberId, status: 'pending', created_by: createdBy, created_at: new Date(), expires_at: expiresAt, used_at: null, processor_ref: null };
        links.set(token, row);
        return { rows: [row], rowCount: 1 };
      }
      if (/^\s*update card_update_links set status = 'used'/i.test(sql)) {
        const [token, ref] = params as any[];
        const row = links.get(token);
        if (!row || row.status !== 'pending') return { rows: [], rowCount: 0 };
        row.status = 'used'; row.used_at = new Date(); row.processor_ref = ref;
        return { rows: [], rowCount: 1 };
      }
      if (/from card_update_links where token/i.test(sql)) {
        const row = links.get(params[0] as string);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (/from card_update_links where member_id/i.test(sql)) {
        const rows = Array.from(links.values()).filter(r => r.member_id === params[0]);
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return db as unknown as SqlPool & { _links: Map<string, Record<string, any>> };
}

test('path + flag helpers', () => {
  assert.equal(isCardUpdateLinksPath('POST', ['v1', 'card-update-links']), true);
  assert.equal(isCardUpdateLinksPath('GET', ['v1', 'card-update-links']), true);
  assert.equal(isCardUpdateLinksPath('POST', ['v1', 'card-update-links', 'send']), true);
  assert.equal(isPublicCardUpdatePath('GET', ['v1', 'public', 'card-update', 'tok']), true);
  assert.equal(isPublicCardUpdatePath('POST', ['v1', 'public', 'card-update', 'tok', 'complete']), true);
  assert.equal(cardUpdateLinksEnabled({ CARD_UPDATE_LINKS_ENABLED: '1' }), true);
  assert.equal(cardUpdateLinksEnabled({ CARD_UPDATE_LINKS_ENABLED: '0' }), false);
  assert.equal(cardUpdateLinksEnabled(undefined), false);
});

test('non-staff refused', async () => {
  await assert.rejects(
    () => handleCardUpdateLinks({ method: 'POST', parts: ['v1', 'card-update-links'], actor: actor('member'), body: { memberId: MEMBER }, pool: pool(), env: {} }),
    (e: unknown) => e instanceof CrmError && (e.status === 401 || e.status === 403),
  );
});

test('issue is gated off: disabled, nothing written', async () => {
  const p = pool() as any;
  const res = await handleCardUpdateLinks({ method: 'POST', parts: ['v1', 'card-update-links'], actor: actor('admin'), body: { memberId: MEMBER }, pool: p, env: { CARD_UPDATE_LINKS_ENABLED: '0' } });
  const body = res.body as { disabled: boolean; persisted: boolean; charged: boolean };
  assert.equal(body.disabled, true);
  assert.equal(body.persisted, false);
  assert.equal(body.charged, false);
  assert.equal(p._links.size, 0);
});

test('issue when enabled writes a pending link; token is opaque + url-safe', async () => {
  const p = pool() as any;
  const res = await handleCardUpdateLinks({ method: 'POST', parts: ['v1', 'card-update-links'], actor: actor('admin'), body: { memberId: MEMBER }, pool: p, env: { CARD_UPDATE_LINKS_ENABLED: '1' } });
  const body = res.body as { link: { token: string; status: string; path: string }; persisted: boolean; charged: boolean };
  assert.equal(body.persisted, true);
  assert.equal(body.charged, false);
  assert.equal(body.link.status, 'pending');
  assert.match(body.link.token, /^[A-Za-z0-9_-]{24,64}$/);
  assert.equal(body.link.path, '/crm/preview/card-update.html?t=' + body.link.token);
  assert.equal(p._links.size, 1);
});

test('issue scopes to the actor school; staff cannot issue for another school', async () => {
  await assert.rejects(
    () => handleCardUpdateLinks({ method: 'POST', parts: ['v1', 'card-update-links'], actor: actor('staff', ['waunakee']), body: { memberId: OTHER }, pool: pool(), env: { CARD_UPDATE_LINKS_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('list is a read: works ungated and returns the member links', async () => {
  const p = pool() as any;
  await handleCardUpdateLinks({ method: 'POST', parts: ['v1', 'card-update-links'], actor: actor('admin'), body: { memberId: MEMBER }, pool: p, env: { CARD_UPDATE_LINKS_ENABLED: '1' } });
  const search = new URLSearchParams({ memberId: MEMBER });
  const res = await handleCardUpdateLinks({ method: 'GET', parts: ['v1', 'card-update-links'], search, actor: actor('admin'), body: {}, pool: p, env: {} });
  const body = res.body as { links: Array<{ token: string }>; enabled: boolean; charged: boolean };
  assert.equal(body.links.length, 1);
  assert.equal(body.enabled, false);
  assert.equal(body.charged, false);
});

test('a card number in the body is refused on issue', async () => {
  const testCard = '4111' + '1111' + '1111' + '1111';
  await assert.rejects(
    () => handleCardUpdateLinks({ method: 'POST', parts: ['v1', 'card-update-links'], actor: actor('admin'), body: { memberId: MEMBER, note: testCard }, pool: pool(), env: { CARD_UPDATE_LINKS_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 400,
  );
});

test('a student with no parent on file is greeted by their own name', async () => {
  const p = pool() as any;
  const issued = await handleCardUpdateLinks({ method: 'POST', parts: ['v1', 'card-update-links'], actor: actor('admin'), body: { memberId: OTHER }, pool: p, env: { CARD_UPDATE_LINKS_ENABLED: '1' } });
  const token = (issued.body as { link: { token: string } }).link.token;
  const page = await handlePublicCardUpdate({ method: 'GET', parts: ['v1', 'public', 'card-update', token], body: {}, pool: p, env: {} });
  assert.equal((page.body as { firstName: string }).firstName, 'Devon');
});

test('public resolve reveals first name + school for a valid token; hides unknown ones', async () => {
  const p = pool() as any;
  const issued = await handleCardUpdateLinks({ method: 'POST', parts: ['v1', 'card-update-links'], actor: actor('admin'), body: { memberId: MEMBER }, pool: p, env: { CARD_UPDATE_LINKS_ENABLED: '1' } });
  const token = (issued.body as { link: { token: string } }).link.token;

  const ok = await handlePublicCardUpdate({ method: 'GET', parts: ['v1', 'public', 'card-update', token], body: {}, pool: p, env: {} });
  const okBody = ok.body as { valid: boolean; firstName: string; school: string; clientKey: string; apiLoginId: string };
  assert.equal(okBody.valid, true);
  assert.equal(okBody.firstName, 'Pat', 'the page says hi to the paying parent, not the student');
  assert.equal(okBody.school, 'waunakee');
  assert.equal(okBody.clientKey, 'public-client-key');
  assert.equal(okBody.apiLoginId, 'login-waunakee');

  const miss = await handlePublicCardUpdate({ method: 'GET', parts: ['v1', 'public', 'card-update', 'a'.repeat(32)], body: {}, pool: p, env: {} });
  assert.equal((miss.body as { valid: boolean }).valid, false);
});

test('public complete is gated off (disabled), then on (used once)', async () => {
  const p = pool() as any;
  const issued = await handleCardUpdateLinks({ method: 'POST', parts: ['v1', 'card-update-links'], actor: actor('admin'), body: { memberId: MEMBER }, pool: p, env: { CARD_UPDATE_LINKS_ENABLED: '1' } });
  const token = (issued.body as { link: { token: string } }).link.token;

  const off = await handlePublicCardUpdate({ method: 'POST', parts: ['v1', 'public', 'card-update', token, 'complete'], body: { opaqueData: OPAQUE }, pool: p, env: { CARD_UPDATE_LINKS_ENABLED: '0' } });
  assert.equal((off.body as { disabled: boolean }).disabled, true);
  assert.equal(p._links.get(token).status, 'pending');

  const on = await handlePublicCardUpdate({
    method: 'POST', parts: ['v1', 'public', 'card-update', token, 'complete'],
    body: { opaqueData: OPAQUE }, pool: p,
    env: { CARD_UPDATE_LINKS_ENABLED: '1', BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'sandbox' },
    vault: vaultOk as any, fetchProfile: fetchOk as any,
  });
  assert.equal((on.body as { completed: boolean; charged: boolean }).completed, true);
  assert.equal((on.body as { charged: boolean }).charged, false);
  assert.equal((on.body as { stored: boolean }).stored, true);
  assert.equal(p._links.get(token).status, 'used');
  assert.equal(p._profiles.length, 1);

  await assert.rejects(
    () => handlePublicCardUpdate({ method: 'POST', parts: ['v1', 'public', 'card-update', token, 'complete'], body: { opaqueData: OPAQUE }, pool: p, env: { CARD_UPDATE_LINKS_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 409,
  );
});

test('public complete refuses a card number in the body', async () => {
  const p = pool() as any;
  const issued = await handleCardUpdateLinks({ method: 'POST', parts: ['v1', 'card-update-links'], actor: actor('admin'), body: { memberId: MEMBER }, pool: p, env: { CARD_UPDATE_LINKS_ENABLED: '1' } });
  const token = (issued.body as { link: { token: string } }).link.token;
  const testCard = '4111' + '1111' + '1111' + '1111';
  await assert.rejects(
    () => handlePublicCardUpdate({ method: 'POST', parts: ['v1', 'public', 'card-update', token, 'complete'], body: { cardNumber: testCard }, pool: p, env: { CARD_UPDATE_LINKS_ENABLED: '1', BILLING_CHARGES_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 400,
  );
});

test('send email/sms/both reuses a pending link and skips missing contact', async () => {
  const p = pool() as any;
  const sends: Array<{ channel: string; to: string; text?: string }> = [];
  const outbound = {
    emailSender: async (msg: { to: string; text?: string }) => { sends.push({ channel: 'email', to: msg.to, text: msg.text }); return { providerMessageId: 'e1' }; },
    smsSender: async (msg: { to: string }) => { sends.push({ channel: 'sms', to: msg.to }); return { providerMessageId: 's1' }; },
    log: {
      rows: [] as any[],
      async findBlocking(kind: string, channel: string, idempotencyKey: string) {
        return this.rows.find((row: any) => row.kind === kind && row.channel === channel && row.idempotencyKey === idempotencyKey && (row.status === 'sent' || row.status === 'suppressed' || row.status === 'deferred')) || null;
      },
      async insert(entry: any) { this.rows.push(entry); },
      async due() { return []; }, async markSent() {}, async markFailed() {}, async markDropped() {},
    },
    checkSuppressed: async () => false,
  };
  const env = {
    CARD_UPDATE_LINKS_ENABLED: '1', EMAIL_DELIVERY_ENABLED: '1', SMS_DELIVERY_ENABLED: '1',
    OUTBOUND_MODE: 'live', CRM_PUBLIC_BASE_URL: 'https://lvlupma.com', QUIET_HOURS_START: '00:00', QUIET_HOURS_END: '00:00', // passes at night too
    TWILIO_MESSAGING_SERVICE_LVLUP: 'MGxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
  };
  const both = await handleCardUpdateLinks({
    method: 'POST', parts: ['v1', 'card-update-links', 'send'], actor: actor('admin'),
    body: { memberId: MEMBER, channel: 'both' }, pool: p, env, outbound: outbound as any,
  });
  assert.equal((both.body as any).charged, false);
  assert.equal((both.body as any).email.status, 'sent');
  assert.equal((both.body as any).text.status, 'sent');
  assert.equal(p._links.size, 1);
  assert.equal(sends.length, 2);
  assert.match(String(sends.find(s => s.channel === 'email')?.text), /^Hi Pat,/, 'the email says hi to the paying parent, not the student');
  assert.equal(outbound.log.rows.length, 2);

  const again = await handleCardUpdateLinks({
    method: 'POST', parts: ['v1', 'card-update-links', 'send'], actor: actor('admin'),
    body: { memberId: MEMBER, channel: 'email' }, pool: p, env, outbound: outbound as any,
  });
  assert.equal(p._links.size, 1);
  assert.equal((again.body as any).email.status, 'duplicate');

  const missing = await handleCardUpdateLinks({
    method: 'POST', parts: ['v1', 'card-update-links', 'send'], actor: actor('admin'),
    body: { memberId: OTHER, channel: 'email' }, pool: pool(), env, outbound: outbound as any,
  });
  assert.equal((missing.body as any).email.status, 'skipped');
  assert.equal((missing.body as any).email.reason, 'no_contact');

  const off = await handleCardUpdateLinks({
    method: 'POST', parts: ['v1', 'card-update-links', 'send'], actor: actor('admin'),
    body: { memberId: MEMBER, channel: 'both' }, pool: pool(), env: { CARD_UPDATE_LINKS_ENABLED: '0' },
  });
  assert.equal((off.body as any).disabled, true);
});

test('send respects delivery flags', async () => {
  const p = pool() as any;
  const outbound = {
    emailSender: async () => ({ providerMessageId: 'e1' }),
    smsSender: async () => ({ providerMessageId: 's1' }),
    log: { async findBlocking() { return null; }, async insert() {}, async due() { return []; }, async markSent() {}, async markFailed() {}, async markDropped() {} },
  };
  const res = await handleCardUpdateLinks({
    method: 'POST', parts: ['v1', 'card-update-links', 'send'], actor: actor('admin'),
    body: { memberId: MEMBER, channel: 'both' }, pool: p,
    env: { CARD_UPDATE_LINKS_ENABLED: '1', EMAIL_DELIVERY_ENABLED: '0', SMS_DELIVERY_ENABLED: '0', OUTBOUND_MODE: 'live' },
    outbound: outbound as any,
  });
  assert.equal((res.body as any).email.status, 'disabled');
  assert.equal((res.body as any).text.status, 'disabled');
});

test('migration 097 is additive, dev-only, never deploys / never charges', () => {
  const sql = readFileSync(join(root, '../migrations/097_card_update_links.sql'), 'utf8');
  assert.match(sql, /create table if not exists card_update_links/i);
  assert.match(sql, /do NOT apply to the live DB/i);
  assert.match(sql, /do NOT deploy/i);
  assert.match(sql, /enable row level security/i);
  assert.equal(/drop table/i.test(sql), false);
  assert.equal(/delete from/i.test(sql), false);
});
