/**
 * Public enrollment plan read (src/public-enroll.ts) for the join pages. DB-free via a mock
 * pool. Proves: the path helper; a bad/missing school is refused; it returns the active-plan
 * catalog (reusing conversion-enroll.listPlans) scoped to the school; and it never charges or
 * writes. It does NOT define prices — it reflects whatever rows the catalog holds.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import { handlePublicEnrollPlans, isPublicEnrollPlansPath, handlePublicEnroll, isPublicEnrollPath, publicEnrollEnabled, enrollQuote, handlePublicEnrollOtp, isPublicEnrollOtpPath } from '../src/public-enroll.ts';

function search(q: Record<string, string>) { return new URLSearchParams(q); }

/** Mock pool: the plans/locations join returns two active plans for the school. */
function pool(rows: Array<Record<string, unknown>>) {
  return {
    query: async (sql: string) => {
      if (/from plans p\s+join locations l/i.test(sql)) return { rows, rowCount: rows.length };
      return { rows: [], rowCount: 0 };
    },
  } as unknown as SqlPool;
}

const PLAN_ROWS = [
  { id: 'p1', location_id: 'waunakee', name: 'FLEX — Unlimited', program: 'taekwondo', amount_cents: 21900, interval: 'every_4_weeks', brand: 'lvlup' },
  { id: 'p2', location_id: 'waunakee', name: 'Mini Tigers', program: 'mini_tiger', amount_cents: 11900, interval: 'monthly', brand: 'lvlup' },
];

test('path helper', () => {
  assert.equal(isPublicEnrollPlansPath('GET', ['v1', 'public', 'enroll', 'plans']), true);
  assert.equal(isPublicEnrollPlansPath('POST', ['v1', 'public', 'enroll', 'plans']), false);
  assert.equal(isPublicEnrollPlansPath('GET', ['v1', 'public', 'enroll']), false);
});

test('a missing or unknown school is refused', async () => {
  await assert.rejects(
    () => handlePublicEnrollPlans({ search: search({}), pool: pool([]) }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_location',
  );
  await assert.rejects(
    () => handlePublicEnrollPlans({ search: search({ school: 'nowhere' }), pool: pool([]) }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_location',
  );
});

test('returns the active-plan catalog for the school, and never charges', async () => {
  const res = await handlePublicEnrollPlans({ search: search({ school: 'waunakee' }), pool: pool(PLAN_ROWS) });
  const body = res.body as { school: string; plans: Array<{ name: string }>; terms: unknown[]; charged: boolean };
  assert.equal(res.status, 200);
  assert.equal(body.school, 'waunakee');
  assert.equal(body.plans.length, 2);
  assert.ok(Array.isArray(body.terms));
  assert.equal(body.charged, false);
});

test('an empty catalog is a clean empty list (page shows no plans), not an error', async () => {
  const res = await handlePublicEnrollPlans({ search: search({ school: 'deforest' }), pool: pool([]) });
  const body = res.body as { plans: unknown[]; charged: boolean };
  assert.deepEqual(body.plans, []);
  assert.equal(body.charged, false);
});

// --- public enroll (quote preview + gated write) ---------------------------

test('enroll path + flag helpers', () => {
  assert.equal(isPublicEnrollPath('POST', ['v1', 'public', 'enroll', 'member']), true);
  assert.equal(isPublicEnrollPath('POST', ['v1', 'public', 'enroll']), false); // the plain path is the existing lead endpoint
  assert.equal(isPublicEnrollPath('GET', ['v1', 'public', 'enroll', 'member']), false);
  assert.equal(publicEnrollEnabled({ PUBLIC_ENROLL_ENABLED: '1' }), true);
  assert.equal(publicEnrollEnabled({ PUBLIC_ENROLL_ENABLED: '0' }), false);
});

test('enrollQuote prices monthly vs 12-month prepaid and shows the trial credit', () => {
  const plan = { id: 'p1', name: 'FLEX', program: 'taekwondo', amount_cents: 20000, interval: 'every_4_weeks' };
  const monthly = enrollQuote(plan, 'monthly');
  assert.equal(monthly.dueTodayCents, 20000);
  assert.equal(monthly.trialCreditCents, 10000);
  const prepaid = enrollQuote(plan, 'prepaid_12mo');
  assert.equal(prepaid.dueTodayCents, Math.round(20000 * 12 * 0.85)); // 204000
  assert.equal(prepaid.prepaid12moSavingsCents, 20000 * 12 - prepaid.dueTodayCents);
  assert.equal(prepaid.discountPct, 15);
});

/** Mock pool that returns one active plan and, optionally, a matching trial lead. */
function enrollPool(opts: { noPlan?: boolean; trial?: Record<string, unknown>; otpHash?: string } = {}) {
  const calls: string[] = [];
  const plan = { id: 'p1', name: 'FLEX — Unlimited', program: 'taekwondo', amount_cents: 20000, interval: 'every_4_weeks' };
  const api: any = {
    calls,
    query: async (sql: string) => {
      calls.push(sql);
      if (/from plans where id/i.test(sql)) return { rows: opts.noPlan ? [] : [plan], rowCount: opts.noPlan ? 0 : 1 };
      // A verified OTP, when the test opts in (otpHash precomputed to match the code it sends).
      if (/from public_otp/i.test(sql)) return { rows: opts.otpHash ? [{ id: 'o1', code_hash: opts.otpHash, attempts: 0 }] : [], rowCount: opts.otpHash ? 1 : 0 };
      if (/update public_otp/i.test(sql)) return { rows: [], rowCount: 1 };
      if (/from leads\s+where location_id/i.test(sql)) return { rows: opts.trial ? [opts.trial] : [], rowCount: opts.trial ? 1 : 0 };
      return { rows: [], rowCount: 0 };
    },
    connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release() {} }),
  };
  return api as SqlPool & { calls: string[] };
}

async function otpHashFor(email: string, code: string): Promise<string> {
  const data = new TextEncoder().encode(email.toLowerCase() + ':' + code);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

test('enroll gated off: returns the quote, writes nothing, and does not look up any trial', async () => {
  const p = enrollPool();
  const res = await handlePublicEnroll({ body: { school: 'waunakee', planId: 'p1', term: 'prepaid_12mo', email: 'pat@example.com' }, pool: p, env: { PUBLIC_ENROLL_ENABLED: '0' } });
  const body = res.body as { disabled: boolean; persisted: boolean; quote: { dueTodayCents: number }; charged: boolean };
  assert.equal(body.disabled, true);
  assert.equal(body.persisted, false);
  assert.equal(body.charged, false);
  assert.equal(body.quote.dueTodayCents, Math.round(20000 * 12 * 0.85));
  assert.ok(!p.calls.some(c => /from leads/i.test(c)), 'the off path must not probe for a trial lead');
});

test('enroll validation: card payload, bad school, missing plan, bad email, unknown plan', async () => {
  const testCard = '4111' + '1111' + '1111' + '1111';
  await assert.rejects(() => handlePublicEnroll({ body: { school: 'waunakee', planId: 'p1', email: 'p@e.com', note: testCard }, pool: enrollPool(), env: {} }), (e: unknown) => e instanceof CrmError && e.status === 400);
  await assert.rejects(() => handlePublicEnroll({ body: { school: 'nowhere', planId: 'p1', email: 'p@e.com' }, pool: enrollPool(), env: {} }), (e: unknown) => e instanceof CrmError && e.code === 'bad_location');
  await assert.rejects(() => handlePublicEnroll({ body: { school: 'waunakee', email: 'p@e.com' }, pool: enrollPool(), env: {} }), (e: unknown) => e instanceof CrmError && e.code === 'no_plan');
  await assert.rejects(() => handlePublicEnroll({ body: { school: 'waunakee', planId: 'p1', email: 'bad' }, pool: enrollPool(), env: {} }), (e: unknown) => e instanceof CrmError && e.code === 'bad_email');
  await assert.rejects(() => handlePublicEnroll({ body: { school: 'waunakee', planId: 'missing', email: 'p@e.com' }, pool: enrollPool({ noPlan: true }), env: {} }), (e: unknown) => e instanceof CrmError && e.code === 'plan_not_found');
});

test('enroll (enabled) requires a verified OTP before anything is written', async () => {
  const p = enrollPool({ trial: undefined });
  await assert.rejects(
    () => handlePublicEnroll({ body: { school: 'waunakee', planId: 'p1', email: 'pat@example.com' /* no otp */ }, pool: p, env: { PUBLIC_ENROLL_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && (e.code === 'bad_otp' || e.code === 'otp_expired'),
  );
  assert.ok(!p.calls.some(c => /from leads/i.test(c)), 'OTP must gate before the trial lookup');
});

test('enroll (enabled, OTP ok) refuses when the email has no attended trial', async () => {
  const code = '123456';
  const p = enrollPool({ trial: undefined, otpHash: await otpHashFor('stranger@example.com', code) });
  await assert.rejects(
    () => handlePublicEnroll({ body: { school: 'waunakee', planId: 'p1', email: 'stranger@example.com', otp: code }, pool: p, env: { PUBLIC_ENROLL_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.code === 'no_trial',
  );
  // OTP passed, it looked up the trial, but never created a member.
  assert.ok(p.calls.some(c => /from leads/i.test(c)));
  assert.ok(!p.calls.some(c => /insert into members/i.test(c)));
});

test('OTP request: path helper, gated-off disabled, enabled issues (code never returned)', async () => {
  assert.equal(isPublicEnrollOtpPath('POST', ['v1', 'public', 'enroll', 'otp']), true);
  assert.equal(isPublicEnrollOtpPath('POST', ['v1', 'public', 'enroll', 'member']), false);
  // Gated off: no code issued.
  const off = enrollPool();
  const ro = await handlePublicEnrollOtp({ body: { email: 'pat@example.com' }, pool: off, env: { PUBLIC_ENROLL_ENABLED: '0' } });
  assert.equal((ro.body as any).disabled, true);
  assert.ok(!off.calls.some(c => /insert into public_otp/i.test(c)));
  // Enabled: a code is issued (stored), and the response never carries it.
  const on = enrollPool();
  const res = await handlePublicEnrollOtp({ body: { email: 'pat@example.com' }, pool: on, env: { PUBLIC_ENROLL_ENABLED: '1' } });
  const body = res.body as any;
  assert.equal(body.issued, true);
  assert.equal(body.charged, false);
  assert.equal(body.code, undefined);
  assert.equal(body.otp, undefined);
  assert.ok(on.calls.some(c => /insert into public_otp/i.test(c)));
});
