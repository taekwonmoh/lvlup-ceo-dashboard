/**
 * Flexible payments (src/flexible-payments.ts): the pure installment-schedule builder,
 * card-on-file (CIM payment_profiles via Accept.js opaqueData), and installment plans.
 * DB-free via a stateful mock pool.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import {
  buildInstallmentSchedule, handlePaymentMethods, handleInstallmentPlans,
  isPaymentMethodsPath, isInstallmentPlansPath, cardOnFileEnabled, installmentsEnabled,
} from '../src/flexible-payments.ts';

const root = dirname(fileURLToPath(import.meta.url));
const MEMBER = '00000000-0000-4000-8000-0000000000aa';
const OTHER = '00000000-0000-4000-8000-0000000000bb';
const FAMILY = '00000000-0000-4000-8000-0000000000f1';
const FAMILY_OTHER = '00000000-0000-4000-8000-0000000000f2';
const OPAQUE = { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'sandbox-accept-staff-token' };

function actor(role: Actor['role'], locationIds: string[] = []): Actor {
  return { role, email: role + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

function pool() {
  const profiles: Record<string, any>[] = [];
  const links: Record<string, any>[] = [];
  const plans: Record<string, any>[] = [];
  const payments: Record<string, any>[] = [];
  let seq = 0;
  const uid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const members: Record<string, Record<string, any>> = {
    [MEMBER]: { id: MEMBER, location_id: 'waunakee', family_id: FAMILY, email: 'riley@example.test' },
    [OTHER]: { id: OTHER, location_id: 'verona', family_id: FAMILY_OTHER, email: 'devon@example.test' },
  };
  return {
    _profiles: profiles, _links: links, _plans: plans, _payments: payments,
    query: async (sql: string, params: unknown[] = []) => {
      if (/from members where id/i.test(sql)) {
        const row = members[params[0] as string];
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (/from merchant_accounts where location_id/i.test(sql)) {
        return { rows: [{ api_login_id: 'login-waunakee', client_key: 'public-client-key', environment: 'sandbox' }], rowCount: 1 };
      }
      if (/select customer_profile_id from payment_profiles/i.test(sql)) {
        const row = profiles.find(p => p.family_id === params[0] && p.location_id === params[1]);
        return { rows: row ? [{ customer_profile_id: row.customer_profile_id }] : [], rowCount: row ? 1 : 0 };
      }
      if (/^\s*update payment_profiles set is_default = false/i.test(sql)) {
        profiles.forEach(p => { if (p.family_id === params[0] && p.location_id === params[1]) p.is_default = false; });
        return { rows: [], rowCount: 1 };
      }
      if (/^\s*update payment_profiles set is_default = true/i.test(sql)) {
        const p = profiles.find(x => x.id === params[0]); if (p) p.is_default = true;
        return { rows: [], rowCount: p ? 1 : 0 };
      }
      if (/^\s*insert into payment_profiles/i.test(sql)) {
        const [location_id, family_id, customer_profile_id, payment_profile_id, method_type, brand, last4, exp_month, exp_year, is_default] = params as any[];
        let row = profiles.find(p => p.location_id === location_id && p.customer_profile_id === customer_profile_id && p.payment_profile_id === payment_profile_id);
        if (!row) {
          row = { id: uid(), location_id, family_id, customer_profile_id, payment_profile_id, method_type, brand, last4, exp_month, exp_year, is_default, link_status: 'confirmed', created_at: new Date() };
          profiles.push(row);
        } else {
          Object.assign(row, { method_type, brand, last4, exp_month, exp_year, is_default, family_id, link_status: 'confirmed' });
        }
        return { rows: [row], rowCount: 1 };
      }
      if (/select id from payment_profiles/i.test(sql)) {
        const row = profiles.find(p => p.location_id === params[0] && p.customer_profile_id === params[1] && p.payment_profile_id === params[2]);
        return { rows: row ? [{ id: row.id }] : [], rowCount: row ? 1 : 0 };
      }
      if (/^\s*insert into payment_profile_links/i.test(sql)) {
        links.push({ profile_id: params[0], family_id: params[1], location_id: params[2], merchant_location_id: params[3] });
        return { rows: [], rowCount: 1 };
      }
      if (/from payment_profiles pp/i.test(sql) && /join members m/i.test(sql)) {
        const p = profiles.find(x => x.id === params[0]);
        if (!p) return { rows: [], rowCount: 0 };
        const member = Object.values(members).find(m => m.family_id === p.family_id);
        return { rows: member ? [{ family_id: p.family_id, location_id: p.location_id, member_id: member.id }] : [], rowCount: member ? 1 : 0 };
      }
      if (/from payment_profiles pp/i.test(sql)) {
        const rows = profiles.filter(p => p.family_id === params[0] && p.location_id === params[1] && p.link_status === 'confirmed');
        return { rows, rowCount: rows.length };
      }
      if (/^\s*delete from payment_profile_links/i.test(sql)) {
        for (let i = links.length - 1; i >= 0; i--) if (links[i].profile_id === params[0]) links.splice(i, 1);
        return { rows: [], rowCount: 1 };
      }
      if (/^\s*delete from payment_profiles/i.test(sql)) {
        const i = profiles.findIndex(x => x.id === params[0]); if (i >= 0) profiles.splice(i, 1);
        return { rows: [], rowCount: 1 };
      }
      if (/^\s*insert into installment_plans/i.test(sql)) { const row = { id: uid(), member_id: params[0], total_cents: params[1], note: params[2], status: 'scheduled', created_at: new Date() }; plans.push(row); return { rows: [row], rowCount: 1 }; }
      if (/^\s*insert into installment_payments/i.test(sql)) { payments.push({ plan_id: params[0], seq: params[1], due_date: params[2], amount_cents: params[3], status: 'scheduled' }); return { rows: [], rowCount: 1 }; }
      if (/from installment_plans p/i.test(sql)) {
        const rows = plans.filter(p => p.member_id === params[0]).map(p => ({ ...p, payments: payments.filter(x => x.plan_id === p.id) }));
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Sql & { _profiles: any[]; _links: any[]; _plans: any[]; _payments: any[] };
}

const vaultOk = async () => ({
  created: true as const,
  mode: 'sandbox' as const,
  customerProfileId: '111111',
  customerPaymentProfileId: '222222',
  duplicate: false,
  messages: [],
  raw: {},
});

const fetchOk = async () => ({
  mode: 'sandbox' as const,
  source: 'gateway' as const,
  customerProfileId: '111111',
  merchantCustomerId: null,
  paymentMethods: [{ customerPaymentProfileId: '222222', type: 'card' as const, brand: 'Visa', last4: '4242', expMonth: 12, expYear: 2028, isDefault: true }],
});

const onEnv = { CARD_ON_FILE_ENABLED: '1', BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'sandbox' };

test('schedule splits evenly with the remainder on the first payment; sums exactly', () => {
  const s = buildInstallmentSchedule({ totalCents: 10000, count: 3, cadence: 'monthly', startDate: '2026-01-31' });
  assert.equal(s.length, 3);
  assert.equal(s.reduce((a, r) => a + r.amountCents, 0), 10000);
  assert.deepEqual(s.map(r => r.amountCents), [3334, 3333, 3333]);
  assert.deepEqual(s.map(r => r.dueDate), ['2026-01-31', '2026-02-28', '2026-03-31']);
});

test('weekly + biweekly cadences and custom dates', () => {
  const w = buildInstallmentSchedule({ totalCents: 900, count: 3, cadence: 'weekly', startDate: '2026-03-02' });
  assert.deepEqual(w.map(r => r.dueDate), ['2026-03-02', '2026-03-09', '2026-03-16']);
  const b = buildInstallmentSchedule({ totalCents: 900, count: 2, cadence: 'biweekly', startDate: '2026-03-02' });
  assert.deepEqual(b.map(r => r.dueDate), ['2026-03-02', '2026-03-16']);
  const c = buildInstallmentSchedule({ totalCents: 500, customDates: ['2026-04-01', '2026-05-15'] });
  assert.deepEqual(c.map(r => r.dueDate), ['2026-04-01', '2026-05-15']);
  assert.equal(c.reduce((a, r) => a + r.amountCents, 0), 500);
});

test('count bounds are enforced', () => {
  assert.throws(() => buildInstallmentSchedule({ totalCents: 100, count: 1 }), (e: unknown) => e instanceof CrmError && e.status === 400);
  assert.throws(() => buildInstallmentSchedule({ totalCents: 100, count: 25 }), (e: unknown) => e instanceof CrmError && e.status === 400);
});

test('path + flag helpers', () => {
  assert.equal(isPaymentMethodsPath('GET', ['v1', 'payment-methods']), true);
  assert.equal(isPaymentMethodsPath('GET', ['v1', 'payment-methods', 'accept-config']), true);
  assert.equal(isPaymentMethodsPath('POST', ['v1', 'payment-methods', 'x', 'default']), true);
  assert.equal(isInstallmentPlansPath('POST', ['v1', 'installment-plans', 'preview']), true);
  assert.equal(cardOnFileEnabled({ CARD_ON_FILE_ENABLED: '1' }), true);
  assert.equal(installmentsEnabled({ INSTALLMENTS_ENABLED: '0' }), false);
});

test('add payment method: gated off disabled; on vaults opaqueData; card number refused', async () => {
  const p = pool() as any;
  const off = await handlePaymentMethods({ method: 'POST', parts: ['v1', 'payment-methods'], actor: actor('admin'), body: { memberId: MEMBER, opaqueData: OPAQUE }, pool: p, env: { CARD_ON_FILE_ENABLED: '0' } });
  assert.equal((off.body as any).disabled, true);
  assert.equal(p._profiles.length, 0);

  await assert.rejects(
    () => handlePaymentMethods({ method: 'POST', parts: ['v1', 'payment-methods'], actor: actor('admin'), body: { memberId: MEMBER, processorRef: 'tok_1' }, pool: p, env: onEnv, vault: vaultOk as any, fetchProfile: fetchOk as any }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_token',
  );

  const on = await handlePaymentMethods({
    method: 'POST', parts: ['v1', 'payment-methods'], actor: actor('admin'),
    body: { memberId: MEMBER, opaqueData: OPAQUE, setAsDefault: true, methodType: 'card' },
    pool: p, env: onEnv, vault: vaultOk as any, fetchProfile: fetchOk as any,
  });
  assert.equal((on.body as any).persisted, true);
  assert.equal((on.body as any).charged, false);
  assert.equal((on.body as any).method.last4, '4242');
  assert.equal((on.body as any).method.brand, 'Visa');
  assert.equal(p._profiles.length, 1);
  assert.equal(p._profiles[0].is_default, true);
  assert.equal(p._links.length, 1);

  const testCard = '4111' + '1111' + '1111' + '1111';
  await assert.rejects(
    () => handlePaymentMethods({ method: 'POST', parts: ['v1', 'payment-methods'], actor: actor('admin'), body: { memberId: MEMBER, cardNumber: testCard }, pool: p, env: onEnv }),
    (e: unknown) => e instanceof CrmError && e.status === 400,
  );
});

test('accept-config returns public keys and never a transaction key', async () => {
  const res = await handlePaymentMethods({
    method: 'GET', parts: ['v1', 'payment-methods', 'accept-config'],
    search: new URLSearchParams({ memberId: MEMBER }), actor: actor('admin'), body: {}, pool: pool(), env: {},
  });
  const body = res.body as any;
  assert.equal(body.clientKey, 'public-client-key');
  assert.equal(body.apiLoginId, 'login-waunakee');
  assert.equal(body.clientKeyConfigured, true);
  assert.equal(JSON.stringify(body).toLowerCase().includes('transaction'), false);
});

test('accept-config asks Authorize.net for the key when none is saved, and explains a miss', async () => {
  const env = { AUTHORIZENET_MODE: 'live', AUTHORIZENET_LIVE: '1', AUTHORIZENET_API_LOGIN_ID__WAUNAKEE: 'login-w', AUTHORIZENET_TRANSACTION_KEY__WAUNAKEE: 'secret-w' };
  const base = pool();
  const p = { query: async (sql: string, params?: unknown[]) => /from merchant_accounts/i.test(sql)
    ? { rows: [{ api_login_id: null, client_key: null, environment: 'live' }], rowCount: 1 } : base.query(sql, params) } as unknown as Sql;
  const sent: { url: string; body: any }[] = [];
  const ask = async (reply: object | null, use: Record<string, string> = env) => (await handlePaymentMethods({
    method: 'GET', parts: ['v1', 'payment-methods', 'accept-config'], search: new URLSearchParams({ memberId: MEMBER }),
    actor: actor('admin'), body: {}, pool: p, env: use,
    gatewayDeps: { fetch: (async (url: string, init: { body: string }) => {
      sent.push({ url, body: JSON.parse(init.body) });
      if (!reply) throw new Error('down');
      return new Response('\uFEFF' + JSON.stringify(reply));
    }) as unknown as typeof fetch },
  })).body as any;

  const good = await ask({ publicClientKey: 'public-w', messages: { resultCode: 'Ok' } });
  assert.deepEqual([good.clientKey, good.apiLoginId, good.environment, good.clientKeyConfigured], ['public-w', 'login-w', 'live', true]);
  assert.equal(sent[0].url, 'https://api.authorize.net/xml/v1/request.api');
  assert.deepEqual(sent[0].body, { getMerchantDetailsRequest: { merchantAuthentication: { name: 'login-w', transactionKey: 'secret-w' } } });
  assert.equal(JSON.stringify(good).includes('secret-w'), false);

  const none = await ask({ messages: { resultCode: 'Ok' } });
  assert.equal(none.clientKeyConfigured, false);
  assert.match(none.message, /Manage Public Client Key/);
  assert.match((await ask({ messages: { resultCode: 'Error', message: [{ code: 'E00007' }] } })).message, /E00007/);
  assert.match((await ask(null)).message, /try again/);

  const before = sent.length;
  assert.match((await ask({}, {})).message, /credentials are not set up/);
  assert.match((await ask({}, { ...env, AUTHORIZENET_LIVE: '0' })).message, /live_disabled/);
  assert.equal(sent.length, before);
});

test('a family already on file at the processor gets the card added to that customer', async () => {
  const p = pool() as any;
  const asked: any[] = [];
  const vault = async (_env: unknown, body: any) => {
    asked.push(body);
    return { ...await vaultOk(), duplicate: !body.customerProfileId, customerPaymentProfileId: body.customerProfileId ? '222222' : null };
  };
  const res = await handlePaymentMethods({
    method: 'POST', parts: ['v1', 'payment-methods'], actor: actor('admin'), body: { memberId: MEMBER, opaqueData: OPAQUE },
    pool: p, env: onEnv, vault: vault as any, fetchProfile: fetchOk as any,
  });
  assert.equal((res.body as any).persisted, true);
  assert.deepEqual(asked.map(row => row.customerProfileId), [undefined, '111111']);
  assert.ok(asked[0].description.includes(FAMILY), 'another family can never match');
});

test('list is a read; staff cannot see another school; default and delete are gated', async () => {
  const p = pool() as any;
  await handlePaymentMethods({
    method: 'POST', parts: ['v1', 'payment-methods'], actor: actor('admin'),
    body: { memberId: MEMBER, opaqueData: OPAQUE, setAsDefault: true },
    pool: p, env: onEnv, vault: vaultOk as any, fetchProfile: fetchOk as any,
  });
  const list = await handlePaymentMethods({ method: 'GET', parts: ['v1', 'payment-methods'], search: new URLSearchParams({ memberId: MEMBER }), actor: actor('admin'), body: {}, pool: p, env: {} });
  assert.equal((list.body as any).methods.length, 1);
  assert.equal((list.body as any).enabled, false);

  await assert.rejects(
    () => handlePaymentMethods({ method: 'GET', parts: ['v1', 'payment-methods'], search: new URLSearchParams({ memberId: OTHER }), actor: actor('staff', ['waunakee']), body: {}, pool: p, env: {} }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );

  const id = p._profiles[0].id;
  const delOff = await handlePaymentMethods({ method: 'DELETE', parts: ['v1', 'payment-methods', id], actor: actor('admin'), body: {}, pool: p, env: { CARD_ON_FILE_ENABLED: '0' } });
  assert.equal((delOff.body as any).disabled, true);
  assert.equal(p._profiles.length, 1);

  const secondVault = async () => ({ ...await vaultOk(), customerPaymentProfileId: '333333' });
  const secondFetch = async () => ({
    ...await fetchOk(),
    paymentMethods: [{ customerPaymentProfileId: '333333', type: 'bank' as const, brand: 'checking', last4: '6789', expMonth: null, expYear: null, isDefault: false }],
  });
  await handlePaymentMethods({
    method: 'POST', parts: ['v1', 'payment-methods'], actor: actor('admin'),
    body: { memberId: MEMBER, opaqueData: OPAQUE, setAsDefault: false, methodType: 'bank' },
    pool: p, env: onEnv, vault: secondVault as any, fetchProfile: secondFetch as any,
  });
  const newer = p._profiles.find((row: any) => row.payment_profile_id === '333333');
  const switched = await handlePaymentMethods({ method: 'POST', parts: ['v1', 'payment-methods', newer.id, 'default'], actor: actor('admin'), body: {}, pool: p, env: onEnv });
  assert.equal((switched.body as any).updated, true);
  assert.equal(p._profiles.find((row: any) => row.id === newer.id).is_default, true);
  assert.equal(p._profiles.find((row: any) => row.payment_profile_id === '222222').is_default, false);

  const removed = await handlePaymentMethods({ method: 'DELETE', parts: ['v1', 'payment-methods', newer.id], actor: actor('admin'), body: {}, pool: p, env: onEnv });
  assert.equal((removed.body as any).removed, true);
  assert.equal(p._profiles.length, 1);
});

test('preview computes without writing; create gated off returns the schedule but writes nothing', async () => {
  const p = pool() as any;
  const prev = await handleInstallmentPlans({ method: 'POST', parts: ['v1', 'installment-plans', 'preview'], actor: actor('admin'), body: { totalCents: 30000, count: 3, cadence: 'monthly', startDate: '2026-02-01' }, pool: p, env: {} });
  assert.equal((prev.body as any).schedule.length, 3);
  assert.equal((prev.body as any).totalCents, 30000);
  assert.equal(p._plans.length, 0);

  const off = await handleInstallmentPlans({ method: 'POST', parts: ['v1', 'installment-plans'], actor: actor('admin'), body: { memberId: MEMBER, totalCents: 30000, count: 3 }, pool: p, env: { INSTALLMENTS_ENABLED: '0' } });
  assert.equal((off.body as any).disabled, true);
  assert.ok((off.body as any).schedule.length === 3);
  assert.equal(p._plans.length, 0);
});

test('create when enabled persists the plan and its payments; never charges', async () => {
  const p = pool() as any;
  const on = await handleInstallmentPlans({ method: 'POST', parts: ['v1', 'installment-plans'], actor: actor('admin'), body: { memberId: MEMBER, totalCents: 30000, count: 3, cadence: 'monthly', startDate: '2026-02-01' }, pool: p, env: { INSTALLMENTS_ENABLED: '1' } });
  assert.equal((on.body as any).persisted, true);
  assert.equal((on.body as any).charged, false);
  assert.equal(p._plans.length, 1);
  assert.equal(p._payments.length, 3);

  const list = await handleInstallmentPlans({ method: 'GET', parts: ['v1', 'installment-plans'], search: new URLSearchParams({ memberId: MEMBER }), actor: actor('admin'), body: {}, pool: p, env: {} });
  assert.equal((list.body as any).plans.length, 1);
  assert.equal((list.body as any).plans[0].payments.length, 3);
});

test('migration 098 is additive, dev-only, forces charged=false, never deploys', () => {
  const sql = readFileSync(join(root, '../migrations/098_flexible_payments.sql'), 'utf8');
  assert.match(sql, /create table if not exists payment_methods/i);
  assert.match(sql, /create table if not exists installment_plans/i);
  assert.match(sql, /charged = false/i);
  assert.match(sql, /do NOT apply to the live DB/i);
  assert.match(sql, /do NOT deploy/i);
  assert.match(sql, /enable row level security/i);
  assert.equal(/drop table/i.test(sql), false);
});

test('migration 167 adds public client_key and masked last4 only', () => {
  const sql = readFileSync(join(root, '../migrations/167_staff_payment_methods.sql'), 'utf8');
  assert.match(sql, /client_key/i);
  assert.match(sql, /last4/i);
  assert.match(sql, /Never a Transaction Key/i);
  assert.equal(/drop table/i.test(sql), false);
});
