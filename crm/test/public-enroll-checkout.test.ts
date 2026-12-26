/**
 * Public membership quote and checkout. DB-free mock pool. The browser cannot
 * set the price, a coupon comes off the catalog amount, the intro credit is
 * shown only when the school has it on, and checkout stays off and uncharged.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import {
  handlePublicEnrollCheckout,
  handlePublicEnrollQuote,
  isPublicEnrollCheckoutPath,
  publicEnrollCheckoutEnabled,
  quotePublicEnrollment,
} from '../src/public-enroll-checkout.ts';

const PLAN = {
  id: 'plan-flex',
  name: '2027 Standard (Black Belt Journey)',
  program: 'taekwondo',
  amount_cents: 22400,
  interval: 'every_4_weeks',
};

function pool(opts: { introOn?: boolean; coupon?: boolean } = {}) {
  return {
    query: async (sql: string, params?: unknown[]) => {
      if (/from plans p/i.test(sql) && /p.id::text/i.test(sql)) {
        const id = String(params?.[0] || '');
        return { rows: id === PLAN.id ? [PLAN] : [], rowCount: id === PLAN.id ? 1 : 0 };
      }
      if (/from intro_credit_settings/i.test(sql)) {
        return { rows: opts.introOn ? [{ is_on: true, amount_cents: 10000 }] : [], rowCount: opts.introOn ? 1 : 0 };
      }
      if (/from discount_definitions/i.test(sql)) {
        if (!opts.coupon) return { rows: [], rowCount: 0 };
        return {
          rows: [{
            id: 'disc-1', code: 'SAVE10', label: 'Save 10', value_kind: 'percent', value_percent: 10, value_amount_cents: null,
            item_ref: null, periods: null, applies_to: 'membership', scope: 'all', scope_ref: null, trigger: 'code',
            rule_key: null, stackable: false, deferred: false, deferred_cycle: null, active: true, starts_on: null,
            ends_on: null, usage_limit_total: null, usage_limit_per_customer: null, min_purchase_cents: null,
            eligibility: 'new', location_id: 'waunakee', brand: null,
          }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as SqlPool;
}

test('checkout paths and the flag stay off by default', () => {
  assert.equal(isPublicEnrollCheckoutPath('POST', ['v1', 'public', 'enroll', 'checkout']), true);
  assert.equal(isPublicEnrollCheckoutPath('POST', ['v1', 'public', 'enroll', 'member']), false);
  assert.equal(publicEnrollCheckoutEnabled({}), false);
  assert.equal(publicEnrollCheckoutEnabled({ PUBLIC_ENROLL_CHECKOUT_ENABLED: '1' }), true);
});

test('the quote uses the catalog price and ignores no browser price because a price is refused', async () => {
  const quote = await quotePublicEnrollment({
    pool: pool({ introOn: true }),
    body: { school: 'waunakee', planId: PLAN.id },
  });
  assert.equal(quote.listCents, 22400);
  assert.equal(quote.dueTodayCents, 22400);
  assert.equal(quote.introCreditCents, 10000);
  assert.equal(quote.dueIfIntroTodayCents, 12400);
  assert.equal(quote.charged, false);
  await assert.rejects(
    () => quotePublicEnrollment({ pool: pool(), body: { school: 'waunakee', planId: PLAN.id, amountCents: 1 } }),
    (err: unknown) => err instanceof CrmError && err.code === 'price_not_accepted',
  );
});

test('East Madison does not get the intro credit when the school setting is off', async () => {
  const quote = await quotePublicEnrollment({
    pool: pool({ introOn: false }),
    body: { school: 'eastmad', planId: PLAN.id },
  });
  assert.equal(quote.introCreditCents, 0);
  assert.equal(quote.dueIfIntroTodayCents, 22400);
});

test('a coupon reduces the catalog price, and an unknown code is refused', async () => {
  const quote = await quotePublicEnrollment({
    pool: pool({ coupon: true }),
    body: { school: 'waunakee', planId: PLAN.id, coupon: 'save10' },
  });
  assert.equal(quote.couponCents, 2240);
  assert.equal(quote.dueTodayCents, 20160);
  await assert.rejects(
    () => quotePublicEnrollment({ pool: pool({ coupon: false }), body: { school: 'waunakee', planId: PLAN.id, coupon: 'NOPE' } }),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_coupon',
  );
});

test('checkout stays off, refuses a card number, and never charges', async () => {
  const quoted = await handlePublicEnrollQuote({
    pool: pool({ introOn: true }),
    env: {},
    body: { school: 'waunakee', planId: PLAN.id },
  });
  assert.equal((quoted.body as { dueTodayCents: number }).dueTodayCents, 22400);
  const closed = await handlePublicEnrollCheckout({
    pool: pool(),
    env: { PUBLIC_ENROLL_CHECKOUT_ENABLED: '0' },
    body: { school: 'waunakee', planId: PLAN.id, email: 'pat@example.test', guardianName: 'Pat Vale', childName: 'Ivy Vale' },
  });
  const body = closed.body as { disabled: boolean; charged: boolean; persisted: boolean };
  assert.equal(body.disabled, true);
  assert.equal(body.charged, false);
  assert.equal(body.persisted, false);
  await assert.rejects(
    () => handlePublicEnrollCheckout({
      pool: pool(),
      env: { PUBLIC_ENROLL_CHECKOUT_ENABLED: '1' },
      body: { school: 'waunakee', planId: PLAN.id, email: 'pat@example.test', guardianName: 'Pat Vale', childName: 'Ivy Vale', cardNumber: '4242424242424242' },
    }),
    (err: unknown) => err instanceof CrmError && err.status === 400,
  );
  const open = await handlePublicEnrollCheckout({
    pool: pool(),
    env: { PUBLIC_ENROLL_CHECKOUT_ENABLED: '1', AUTHORIZENET_MODE: 'sandbox' },
    body: {
      school: 'waunakee', planId: PLAN.id, email: 'pat@example.test', guardianName: 'Pat Vale', childName: 'Ivy Vale',
      opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'sandbox-opaque-token-value' },
    },
  });
  assert.equal((open.body as { charged: boolean }).charged, false);
  assert.equal((open.body as { quote: { dueTodayCents: number } }).quote.dueTodayCents, 22400);
});
