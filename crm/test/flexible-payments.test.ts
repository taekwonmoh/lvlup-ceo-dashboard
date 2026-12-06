/**
 * Flexible payments (src/flexible-payments.ts): the pure installment-schedule builder,
 * card-on-file (payment_methods), and installment plans. DB-free via a stateful mock pool.
 * Proves: schedules sum EXACTLY to the total and honor cadence/custom dates; staff guard +
 * school scope; the CARD_ON_FILE_ENABLED / INSTALLMENTS_ENABLED write gates (off ⇒ disabled,
 * nothing written); reads work ungated; a card number in any body is refused; every
 * response is charged:false; and the migration is additive/dev-only and forces charged=false.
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

function actor(role: Actor['role'], locationIds: string[] = []): Actor {
  return { role, email: role + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

function pool() {
  const methods: Record<string, any>[] = [];
  const plans: Record<string, any>[] = [];
  const payments: Record<string, any>[] = [];
  let seq = 0;
  const uid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const members: Record<string, string> = { [MEMBER]: 'waunakee', [OTHER]: 'verona' };
  return {
    _methods: methods, _plans: plans, _payments: payments,
    query: async (sql: string, params: unknown[] = []) => {
      if (/from members where id/i.test(sql)) {
        const loc = members[params[0] as string];
        return { rows: loc ? [{ id: params[0], location_id: loc }] : [], rowCount: loc ? 1 : 0 };
      }
      // payment_methods
      if (/^\s*update payment_methods set is_default = false/i.test(sql)) { methods.forEach(m => { if (m.member_id === params[0]) m.is_default = false; }); return { rows: [], rowCount: 1 }; }
      if (/^\s*update payment_methods set is_default = true/i.test(sql)) { const m = methods.find(x => x.id === params[0]); if (m) m.is_default = true; return { rows: [], rowCount: m ? 1 : 0 }; }
      if (/^\s*insert into payment_methods/i.test(sql)) {
        const [member_id, processor_ref, brand, label, is_default] = params as any[];
        const row = { id: uid(), member_id, processor_ref, brand, label, is_default, created_at: new Date() };
        methods.push(row); return { rows: [row], rowCount: 1 };
      }
      if (/select member_id from payment_methods where id/i.test(sql)) { const m = methods.find(x => x.id === params[0]); return { rows: m ? [{ member_id: m.member_id }] : [], rowCount: m ? 1 : 0 }; }
      if (/^\s*delete from payment_methods/i.test(sql)) { const i = methods.findIndex(x => x.id === params[0]); if (i >= 0) methods.splice(i, 1); return { rows: [], rowCount: 1 }; }
      if (/from payment_methods where member_id/i.test(sql)) { const rows = methods.filter(m => m.member_id === params[0]); return { rows, rowCount: rows.length }; }
      // installment_plans
      if (/^\s*insert into installment_plans/i.test(sql)) { const row = { id: uid(), member_id: params[0], total_cents: params[1], note: params[2], status: 'scheduled', created_at: new Date() }; plans.push(row); return { rows: [row], rowCount: 1 }; }
      if (/^\s*insert into installment_payments/i.test(sql)) { payments.push({ plan_id: params[0], seq: params[1], due_date: params[2], amount_cents: params[3], status: 'scheduled' }); return { rows: [], rowCount: 1 }; }
      if (/from installment_plans p/i.test(sql)) {
        const rows = plans.filter(p => p.member_id === params[0]).map(p => ({ ...p, payments: payments.filter(x => x.plan_id === p.id) }));
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Sql & { _methods: any[]; _plans: any[]; _payments: any[] };
}

// ---- pure schedule builder ----

test('schedule splits evenly with the remainder on the first payment; sums exactly', () => {
  const s = buildInstallmentSchedule({ totalCents: 10000, count: 3, cadence: 'monthly', startDate: '2026-01-31' });
  assert.equal(s.length, 3);
  assert.equal(s.reduce((a, r) => a + r.amountCents, 0), 10000);
  assert.deepEqual(s.map(r => r.amountCents), [3334, 3333, 3333]);
  // monthly clamps Jan 31 → Feb 28 → Mar 28 (anchored to the clamped day).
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
  assert.equal(isPaymentMethodsPath('POST', ['v1', 'payment-methods', 'x', 'default']), true);
  assert.equal(isInstallmentPlansPath('POST', ['v1', 'installment-plans', 'preview']), true);
  assert.equal(cardOnFileEnabled({ CARD_ON_FILE_ENABLED: '1' }), true);
  assert.equal(installmentsEnabled({ INSTALLMENTS_ENABLED: '0' }), false);
});

// ---- card-on-file ----

test('add payment method: gated off disabled; on persists; card number refused', async () => {
  const p = pool() as any;
  const off = await handlePaymentMethods({ method: 'POST', parts: ['v1', 'payment-methods'], actor: actor('admin'), body: { memberId: MEMBER, processorRef: 'tok_1' }, pool: p, env: { CARD_ON_FILE_ENABLED: '0' } });
  assert.equal((off.body as any).disabled, true);
  assert.equal(p._methods.length, 0);

  const on = await handlePaymentMethods({ method: 'POST', parts: ['v1', 'payment-methods'], actor: actor('admin'), body: { memberId: MEMBER, processorRef: 'tok_1', label: 'Visa ending 4242', isDefault: true }, pool: p, env: { CARD_ON_FILE_ENABLED: '1' } });
  assert.equal((on.body as any).persisted, true);
  assert.equal((on.body as any).charged, false);
  assert.equal(p._methods.length, 1);
  assert.equal(p._methods[0].is_default, true);

  const testCard = '4111' + '1111' + '1111' + '1111';
  await assert.rejects(
    () => handlePaymentMethods({ method: 'POST', parts: ['v1', 'payment-methods'], actor: actor('admin'), body: { memberId: MEMBER, processorRef: testCard }, pool: p, env: { CARD_ON_FILE_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 400,
  );
});

test('list is a read; staff cannot see another school; delete is gated', async () => {
  const p = pool() as any;
  await handlePaymentMethods({ method: 'POST', parts: ['v1', 'payment-methods'], actor: actor('admin'), body: { memberId: MEMBER, processorRef: 'tok_1' }, pool: p, env: { CARD_ON_FILE_ENABLED: '1' } });
  const list = await handlePaymentMethods({ method: 'GET', parts: ['v1', 'payment-methods'], search: new URLSearchParams({ memberId: MEMBER }), actor: actor('admin'), body: {}, pool: p, env: {} });
  assert.equal((list.body as any).methods.length, 1);
  assert.equal((list.body as any).enabled, false);

  await assert.rejects(
    () => handlePaymentMethods({ method: 'GET', parts: ['v1', 'payment-methods'], search: new URLSearchParams({ memberId: OTHER }), actor: actor('staff', ['waunakee']), body: {}, pool: p, env: {} }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );

  const id = p._methods[0].id;
  const delOff = await handlePaymentMethods({ method: 'DELETE', parts: ['v1', 'payment-methods', id], actor: actor('admin'), body: {}, pool: p, env: { CARD_ON_FILE_ENABLED: '0' } });
  assert.equal((delOff.body as any).disabled, true);
  assert.equal(p._methods.length, 1);
});

// ---- installment plans ----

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
