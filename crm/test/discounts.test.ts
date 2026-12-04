/**
 * Unified discount engine (discounts). DB-free: pure applyDiscounts plus a small
 * query-mock for the apply-preview route. Proves:
 *   - one layer resolves an entered code + automatic rules;
 *   - non-stacking is best-wins, and `stackable` opts in to compounding;
 *   - a DEFERRED discount is scheduled to its cycle, NOT applied at order time,
 *     and applies when the resolution targets that cycle (the free 2nd installment);
 *   - household/sibling and event promo_code fold in as rules/codes;
 *   - tax applies AFTER the discount (computeTax on the discounted subtotal);
 *   - scope (location/brand/eligibility/window/min/usage) is enforced;
 *   - everything previews and charges NOTHING;
 *   - the migration is additive, gated, and never deploys / never charges.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyDiscounts,
  discountAmountFor,
  handleDiscounts,
  isDiscountPath,
  loadDiscounts,
  type Cart,
  type Discount,
  type DiscountContext,
} from '../src/discounts.ts';
import { computeTax } from '../src/tax.ts';
import type { Actor } from '../src/auth.ts';

const root = dirname(fileURLToPath(import.meta.url));
const TODAY = '2026-12-03';

function def(partial: Partial<Discount> & Pick<Discount, 'id' | 'value' | 'trigger'>): Discount {
  return {
    code: null, label: '', appliesTo: 'any', scope: 'all', scopeRef: null, ruleKey: null,
    stackable: false, deferred: false, deferredCycle: null, active: true,
    startsOn: null, endsOn: null, usageLimitTotal: null, usageLimitPerCustomer: null,
    minPurchaseCents: null, eligibility: 'any', locationId: null, brand: null,
    ...partial,
  };
}

const ctx = (extra: Partial<DiscountContext> = {}): DiscountContext => ({ on: TODAY, ...extra });

function membershipCart(amountCents: number, extra: Partial<Cart> = {}): Cart {
  return {
    lines: [{ lineId: 'm1', kind: 'membership', program: 'tkd', amountCents }],
    locationId: 'waunakee',
    brand: 'lvlup',
    ...extra,
  };
}

test('no discounts: a cart previews at full price and charges nothing', () => {
  const res = applyDiscounts(membershipCart(6000), ctx(), []);
  assert.equal(res.charged, false);
  assert.equal(res.preview, true);
  assert.equal(res.subtotalCents, 6000);
  assert.equal(res.discountCents, 0);
  assert.equal(res.totalCents, 6000);
  assert.equal(res.deferred.length, 0);
});

test('an entered code resolves; an unrelated code is silently ignored (not leaked)', () => {
  const catalog = [
    def({ id: 'd1', code: 'WELCOME10', trigger: 'code', value: { kind: 'percent', percent: 10 }, appliesTo: 'membership' }),
    def({ id: 'd2', code: 'SECRET50', trigger: 'code', value: { kind: 'percent', percent: 50 }, appliesTo: 'membership' }),
  ];
  const res = applyDiscounts(membershipCart(6000, { code: 'welcome10' }), ctx(), catalog);
  assert.equal(res.discountCents, 600);
  assert.equal(res.applied.length, 1);
  assert.equal(res.applied[0].discountId, 'd1');
  // SECRET50 was never the entered code: it must not even appear in skipped reasons.
  assert.equal(res.skipped.some(s => s.discountId === 'd2'), false);
});

test('non-stacking automatic rules are best-wins', () => {
  const catalog = [
    def({ id: 'ten', trigger: 'automatic_rule', ruleKey: 'r', value: { kind: 'percent', percent: 10 }, appliesTo: 'membership' }),
    def({ id: 'fixed', trigger: 'automatic_rule', ruleKey: 'r', value: { kind: 'fixed', amountCents: 2000 }, appliesTo: 'membership' }),
  ];
  const res = applyDiscounts(membershipCart(6000), ctx(), catalog);
  assert.equal(res.discountCents, 2000); // $20 fixed beats 10% ($6)
  assert.equal(res.applied.length, 1);
  assert.equal(res.applied[0].discountId, 'fixed');
  assert.equal(res.skipped.some(s => s.discountId === 'ten' && s.reason === 'best_wins'), true);
});

test('a stackable discount opts in and compounds on the remaining amount', () => {
  const catalog = [
    // sibling = automatic + stackable (folds in household/sibling as a rule)
    def({ id: 'sibling', trigger: 'automatic_rule', ruleKey: 'household_sibling', stackable: true, value: { kind: 'percent', percent: 10 }, appliesTo: 'membership' }),
    // an entered code, non-stacking
    def({ id: 'code', code: 'SAVE20', trigger: 'code', value: { kind: 'percent', percent: 20 }, appliesTo: 'membership' }),
  ];
  const res = applyDiscounts(membershipCart(10000, { code: 'SAVE20' }), ctx(), catalog);
  // stackable 10% off 10000 = 1000, then 20% off remaining 9000 = 1800 -> 2800
  assert.equal(res.discountCents, 2800);
  assert.equal(res.applied.length, 2);
  assert.equal(res.totalCents, 7200);
});

test('a DEFERRED free_period is scheduled to cycle 2, NOT applied at order time', () => {
  const free2nd = def({
    id: 'ref2nd', trigger: 'automatic_rule', ruleKey: 'referral_free_2nd',
    value: { kind: 'free_period', periods: 1 }, appliesTo: 'membership',
    deferred: true, deferredCycle: 2,
  });
  // order time (cycle 1 default): friend pays in full, free installment only scheduled
  const atOrder = applyDiscounts(membershipCart(6000), ctx(), [free2nd]);
  assert.equal(atOrder.discountCents, 0);
  assert.equal(atOrder.totalCents, 6000);
  assert.equal(atOrder.deferred.length, 1);
  assert.equal(atOrder.deferred[0].cycleIndex, 2);
  assert.equal(atOrder.deferred[0].estimatedCents, 6000);
  // resolving AT cycle 2: the whole installment is waived
  const atCycle2 = applyDiscounts(membershipCart(6000), ctx({ cycleIndex: 2 }), [free2nd]);
  assert.equal(atCycle2.discountCents, 6000);
  assert.equal(atCycle2.totalCents, 0);
  assert.equal(atCycle2.deferred.length, 0);
  assert.equal(atCycle2.charged, false);
});

test('event promo_code folds in as a unified code scoped to event lines only', () => {
  const catalog = [
    def({ id: 'camp', code: 'CAMP15', trigger: 'code', value: { kind: 'percent', percent: 15 }, appliesTo: 'event' }),
  ];
  const cart: Cart = {
    lines: [
      { lineId: 'e1', kind: 'event', amountCents: 20000 },
      { lineId: 'm1', kind: 'membership', amountCents: 6000 },
    ],
    locationId: 'goninjaW',
    brand: 'goninja',
    code: 'CAMP15',
  };
  const res = applyDiscounts(cart, ctx(), catalog);
  assert.equal(res.discountCents, 3000); // only the event line, 15% of 20000
  assert.equal(res.lines.find(l => l.lineId === 'e1')?.dueCents, 17000);
  assert.equal(res.lines.find(l => l.lineId === 'm1')?.dueCents, 6000);
});

test('membership scope matches program/tier/plan', () => {
  const catalog = [
    def({ id: 'legacy', trigger: 'automatic_rule', ruleKey: 'r', value: { kind: 'fixed', amountCents: 5000 }, appliesTo: 'membership', scope: 'tier', scopeRef: 'legacy' }),
  ];
  const cart: Cart = {
    lines: [
      { lineId: 'a', kind: 'membership', tier: 'legacy', amountCents: 9000 },
      { lineId: 'b', kind: 'membership', tier: 'adp', amountCents: 9000 },
    ],
    locationId: 'waunakee',
  };
  const res = applyDiscounts(cart, ctx(), catalog);
  assert.equal(res.lines.find(l => l.lineId === 'a')?.discountCents, 5000);
  assert.equal(res.lines.find(l => l.lineId === 'b')?.discountCents, 0);
});

test('window, location, brand, eligibility, min, and usage limits are enforced', () => {
  const base = { trigger: 'automatic_rule' as const, ruleKey: 'r', value: { kind: 'percent' as const, percent: 10 }, appliesTo: 'membership' as const };
  const cart = membershipCart(6000);
  // expired window
  assert.equal(applyDiscounts(cart, ctx(), [def({ id: 'w', ...base, endsOn: '2026-11-01' })]).discountCents, 0);
  // wrong location
  assert.equal(applyDiscounts(cart, ctx(), [def({ id: 'l', ...base, locationId: 'verona' })]).discountCents, 0);
  // wrong brand
  assert.equal(applyDiscounts(cart, ctx(), [def({ id: 'b', ...base, brand: 'goninja' })]).discountCents, 0);
  // new-customer only, caller is existing
  assert.equal(applyDiscounts(cart, ctx({ customerStatus: 'existing' }), [def({ id: 'e', ...base, eligibility: 'new' })]).discountCents, 0);
  // min purchase not met
  assert.equal(applyDiscounts(cart, ctx(), [def({ id: 'm', ...base, minPurchaseCents: 100000 })]).discountCents, 0);
  // total usage cap reached
  assert.equal(applyDiscounts(cart, ctx({ totalRedemptions: { u: 5 } }), [def({ id: 'u', ...base, usageLimitTotal: 5 })]).discountCents, 0);
  // per-customer cap reached
  assert.equal(applyDiscounts(cart, ctx({ customerRedemptions: { p: 1 } }), [def({ id: 'p', ...base, usageLimitPerCustomer: 1 })]).discountCents, 0);
});

test('tax applies AFTER the discount', () => {
  const catalog = [def({ id: 'd', trigger: 'automatic_rule', ruleKey: 'r', value: { kind: 'percent', percent: 25 }, appliesTo: 'retail' })];
  const cart: Cart = { lines: [{ lineId: 'r1', kind: 'retail', amountCents: 10000 }], locationId: 'waunakee' };
  const res = applyDiscounts(cart, ctx(), catalog);
  assert.equal(res.totalCents, 7500);
  const rateBps = 550; // 5.5%
  const taxedAfter = computeTax(res.lines.map(l => ({ description: 'item', quantity: 1, unitAmountCents: l.dueCents, taxable: true })), rateBps);
  const taxedBefore = computeTax([{ description: 'item', quantity: 1, unitAmountCents: 10000, taxable: true }], rateBps);
  assert.equal(taxedAfter.subtotalCents, 7500);
  assert.equal(taxedAfter.taxCents, Math.round(7500 * 550 / 10000)); // 413
  assert.ok(taxedAfter.taxCents < taxedBefore.taxCents); // discount lowered the tax
});

test('a discount never exceeds the line, and a zero line stays zero', () => {
  assert.equal(discountAmountFor({ kind: 'percent', percent: 90 }, [1000]), 900);
  assert.equal(discountAmountFor({ kind: 'fixed', amountCents: 99999 }, [1000]), 1000);
  assert.equal(discountAmountFor({ kind: 'free_item', itemRef: 'x' }, [0]), 0);
  const res = applyDiscounts({ lines: [{ lineId: 'z', kind: 'retail', amountCents: 0 }], locationId: 'waunakee' }, ctx(),
    [def({ id: 'd', trigger: 'automatic_rule', ruleKey: 'r', value: { kind: 'percent', percent: 50 }, appliesTo: 'retail' })]);
  assert.equal(res.lines[0].dueCents, 0);
  assert.equal(res.discountCents, 0);
});

test('the same cart resolves the same way twice (deterministic)', () => {
  const catalog = [def({ id: 'd', trigger: 'automatic_rule', ruleKey: 'r', stackable: true, value: { kind: 'percent', percent: 10 }, appliesTo: 'membership' })];
  const a = applyDiscounts(membershipCart(6000), ctx(), catalog);
  const b = applyDiscounts(membershipCart(6000), ctx(), catalog);
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(a).includes(('tel'+':')), false);
});

// --- route + DB-mock -------------------------------------------------------

function staffActor(): Actor {
  return { role: 'staff', email: 'lead@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

function discountRow(over: Record<string, any>): Record<string, any> {
  return {
    id: 'row-1', code: null, label: '', value_kind: 'percent', value_percent: '10.00',
    value_amount_cents: null, value_item_ref: null, value_free_periods: null,
    applies_to: 'membership', applies_scope: 'all', applies_ref: null, trigger: 'automatic_rule',
    rule_key: 'r', stackable: false, deferred: false, deferred_cycle: null, active: true,
    starts_on: null, ends_on: null, usage_limit_total: null, usage_limit_per_customer: null,
    min_purchase_cents: null, eligibility: 'any', location_id: null, brand: null, ...over,
  };
}

function mockPool(rows: Record<string, any>[]) {
  const seen: string[] = [];
  return {
    seen,
    query: async (sql: string) => {
      seen.push(sql);
      if (/from discount_definitions/i.test(sql)) return { rows, rowCount: rows.length };
      return { rows: [], rowCount: 0 };
    },
  };
}

test('isDiscountPath matches the three routes only', () => {
  assert.equal(isDiscountPath('POST', ['v1', 'discounts', 'apply-preview']), true);
  assert.equal(isDiscountPath('GET', ['v1', 'discounts']), true);
  assert.equal(isDiscountPath('POST', ['v1', 'discounts']), true);
  assert.equal(isDiscountPath('GET', ['v1', 'discounts', 'apply-preview']), false);
  assert.equal(isDiscountPath('GET', ['v1', 'referrals']), false);
});

test('apply-preview route resolves a cart against the loaded catalog and charges nothing', async () => {
  const pool = mockPool([discountRow({ id: 'auto10', value_percent: '10.00' })]);
  const res = await handleDiscounts({
    method: 'POST', parts: ['v1', 'discounts', 'apply-preview'], search: new URLSearchParams(),
    actor: staffActor(), body: { locationId: 'waunakee', lines: [{ lineId: 'm1', kind: 'membership', amountCents: 6000 }] },
    pool, env: { DISCOUNTS_ENABLED: '0' },
  });
  const body = res.body as { charged: boolean; discountCents: number; discountsEnabled: boolean };
  assert.equal(res.status, 200);
  assert.equal(body.charged, false);
  assert.equal(body.discountCents, 600);
  assert.equal(body.discountsEnabled, false);
  assert.equal(pool.seen.some(s => /into charges|authorize|gateway/i.test(s)), false);
});

test('loadDiscounts asks only for active rows + automatic rules or the entered code', async () => {
  const pool = mockPool([discountRow({})]);
  await loadDiscounts(pool, { locationId: 'waunakee', brand: 'lvlup', code: 'ABC' });
  const sql = pool.seen.join('\n');
  assert.match(sql, /active = true/);
  assert.match(sql, /trigger = 'automatic_rule'/);
  assert.match(sql, /trigger = 'code'/);
});

test('migration 070 is additive, gated, RLS-enabled, and never deploys / never charges', () => {
  const sql = readFileSync(join(root, '../migrations/070_discounts.sql'), 'utf8');
  assert.match(sql, /create table if not exists discount_definitions/i);
  assert.match(sql, /create table if not exists discount_redemptions/i);
  assert.match(sql, /create table if not exists deferred_discounts/i);
  assert.match(sql, /deferred_cycle/);
  assert.match(sql, /enable row level security/i);
  assert.match(sql, /Do not apply to live DB/);
  assert.match(sql, /Do not deploy/);
  assert.match(sql, /Performs no deletion/);
  assert.match(sql, /Does not enable charging, deletion, delivery, QBO, or webhooks/);
  // additive only — no drops of existing tables / no deletes
  assert.equal(/drop table/i.test(sql), false);
  assert.equal(/\bdelete from\b/i.test(sql), false);
  assert.equal(sql.includes(('tel'+':')), false);
  assert.equal(sql.includes(('sms'+':')), false);
});

test('both gate flags default off in wrangler', () => {
  const wrangler = readFileSync(join(root, '../worker/wrangler.jsonc'), 'utf8');
  assert.match(wrangler, /"DISCOUNTS_ENABLED":\s*"0"/);
  assert.match(wrangler, /"REFERRAL_ENABLED":\s*"0"/);
});
