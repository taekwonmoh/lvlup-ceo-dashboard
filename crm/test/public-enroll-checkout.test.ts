/**
 * Public membership quote and checkout. DB-free mock pool. The browser cannot
 * set the price, a coupon comes off the catalog amount, the public quote does
 * not look up a family, and checkout stays off until the database switch is on.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import { chicagoToday } from '../src/dates.ts';
import {
  firstPeriodDates,
  handlePublicEnrollCheckout,
  handlePublicEnrollQuote,
  handlePublicEnrollWaiver,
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

const WAIVER = {
  code: 'lvlup_membership',
  title: 'LVLUP membership waiver',
  brand: 'lvlup',
  optional: false,
  id: 'waiver-v3',
  version_number: 3,
  require_resign: false,
  body: 'LVLUP membership waiver for the student named on this enrollment. The signer agrees to the studio rules.',
  sections: [],
};

function pool(opts: { introOn?: boolean; coupon?: boolean; checkoutOn?: boolean; familyEmail?: boolean; exampleWaiver?: boolean } = {}) {
  return {
    query: async (sql: string, params?: unknown[]) => {
      if (/from crm_feature_flags/i.test(sql)) {
        return { rows: opts.checkoutOn ? [{ enabled: true }] : [{ enabled: false }], rowCount: 1 };
      }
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
      if (/from guardians/i.test(sql)) return { rows: opts.familyEmail ? [{ family_id: 'existing-family', memberships: 1 }] : [], rowCount: opts.familyEmail ? 1 : 0 };
      if (/from waiver_templates/i.test(sql)) {
        const body = opts.exampleWaiver
          ? 'Sample LVLUP membership waiver for the student. This is the sample wording.'
          : WAIVER.body;
        return { rows: [{ ...WAIVER, body }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as SqlPool;
}

test('checkout paths stay off until the database switch is on', async () => {
  assert.equal(isPublicEnrollCheckoutPath('POST', ['v1', 'public', 'enroll', 'checkout']), true);
  assert.equal(isPublicEnrollCheckoutPath('POST', ['v1', 'public', 'enroll', 'member']), false);
  assert.equal(await publicEnrollCheckoutEnabled(pool()), false);
  assert.equal(await publicEnrollCheckoutEnabled(pool({ checkoutOn: true })), true);
});

test('the first bill is one period later and the paid-through day is the day before', () => {
  assert.deepEqual(firstPeriodDates('2026-12-26', 'every_4_weeks'), { nextBillOn: '2027-01-23', paidThroughOn: '2027-01-22' });
  assert.deepEqual(firstPeriodDates('2026-12-26', 'every_6_months'), { nextBillOn: '2027-06-26', paidThroughOn: '2027-06-25' });
});

test('the quote uses the catalog price and does not change when an email is sent', async () => {
  const quote = await quotePublicEnrollment({
    pool: pool({ introOn: true, familyEmail: true }),
    body: { school: 'waunakee', planId: PLAN.id, email: 'pat@example.test', childName: 'Ivy Vale' },
  });
  assert.equal(quote.listCents, 22400);
  assert.equal(quote.dueTodayCents, 22400);
  assert.equal(quote.familyDiscountCents, 0);
  assert.equal(quote.introCreditCents, 0);
  assert.equal(quote.introOfferCents, 10000);
  assert.equal(quote.dueIfIntroTodayCents, 12400);
  assert.equal(quote.charged, false);
  await assert.rejects(
    () => quotePublicEnrollment({ pool: pool(), body: { school: 'waunakee', planId: PLAN.id, amountCents: 1 } }),
    (err: unknown) => err instanceof CrmError && err.code === 'price_not_accepted',
  );
  await assert.rejects(
    () => quotePublicEnrollment({ pool: pool(), body: { school: 'waunakee', planId: PLAN.id, displayedListCents: 21900 } }),
    (err: unknown) => err instanceof CrmError && err.code === 'price_changed',
  );
});

test('a school with the intro credit off shows no intro offer', async () => {
  const quote = await quotePublicEnrollment({
    pool: pool({ introOn: false }),
    body: { school: 'eastmad', planId: PLAN.id },
  });
  assert.equal(quote.introOfferCents, 0);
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

const checkoutBody = {
  school: 'waunakee', planId: PLAN.id, email: 'pat@example.test', guardianName: 'Pat Vale', childName: 'Ivy Vale', childAge: '8',
  birthDate: '2018-01-01', displayedListCents: 22400,
  waiver: { agreed: true, signature: 'Pat Vale', guardianName: 'Pat Vale', relationship: 'Parent', versionId: 'waiver-v3', drawnSignature: 'drawn:10,10,20,20' },
  opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'sandbox-opaque-token-value' },
};

test('checkout stays off, refuses a card number, and never charges', async () => {
  const quoted = await handlePublicEnrollQuote({
    pool: pool({ introOn: true }),
    env: {},
    body: { school: 'waunakee', planId: PLAN.id },
  });
  assert.equal((quoted.body as { dueTodayCents: number }).dueTodayCents, 22400);
  const closed = await handlePublicEnrollCheckout({
    pool: pool(),
    env: {},
    body: { ...checkoutBody, idempotencyKey: 'checkout-key-1' },
  });
  const body = closed.body as { disabled: boolean; charged: boolean; persisted: boolean };
  assert.equal(body.disabled, true);
  assert.equal(body.charged, false);
  assert.equal(body.persisted, false);
  await assert.rejects(
    () => handlePublicEnrollCheckout({
      pool: pool({ checkoutOn: true }),
      env: {},
      body: { school: 'waunakee', planId: PLAN.id, email: 'pat@example.test', guardianName: 'Pat Vale', childName: 'Ivy Vale', cardNumber: '4242' + '4242' + '4242' + '4242', idempotencyKey: 'checkout-key-2' },
    }),
    (err: unknown) => err instanceof CrmError && err.status === 400,
  );
});

test('a successful checkout bills the next period and records the ledger', async () => {
  const seen: { nextBill?: string; paidThrough?: string; firstBill?: string; ledger?: boolean; signed?: boolean } = {};
  const open = await handlePublicEnrollCheckout({
    pool: checkoutPool({ seen }),
    env: { AUTHORIZENET_MODE: 'sandbox', BILLING_CHARGES_ENABLED: '1' },
    vault: async () => ({ created: true, mode: 'sandbox', customerProfileId: '111', customerPaymentProfileId: '222', duplicate: false, messages: [], raw: {} }),
    charge: async () => ({ submitted: true, approved: true, mode: 'sandbox', transactionId: 'txn-1', responseCode: '1', authCode: null, avsResultCode: null, messages: [], brand: null, last4: null, raw: {}, paymentProfileType: 'card' }),
    body: { ...checkoutBody, idempotencyKey: 'checkout-key-3' },
  });
  assert.equal(open.status, 201);
  assert.equal((open.body as { charged: boolean }).charged, true);
  const dates = firstPeriodDates(chicagoToday(), 'every_4_weeks');
  assert.equal(seen.nextBill, dates.nextBillOn);
  assert.equal(seen.paidThrough, dates.paidThroughOn);
  assert.equal(seen.firstBill, dates.nextBillOn);
  assert.equal(seen.ledger, true);
  assert.equal(seen.signed, true);
});

test('a held payment is unclear, keeps the transaction id, and blocks another charge', async () => {
  const saved: { transactionId?: string; status?: string } = {};
  const held = await handlePublicEnrollCheckout({
    pool: checkoutPool({ saved }),
    env: { AUTHORIZENET_MODE: 'sandbox', BILLING_CHARGES_ENABLED: '1' },
    vault: async () => ({ created: true, mode: 'sandbox', customerProfileId: '111', customerPaymentProfileId: '222', duplicate: false, messages: [], raw: {} }),
    charge: async () => { throw new CrmError(402, 'charge_error', 'Held for review', { responseCode: '4', transactionId: 'txn-hold' }); },
    body: { ...checkoutBody, idempotencyKey: 'checkout-hold' },
  });
  assert.equal(held.status, 202);
  assert.equal((held.body as { unclear: boolean }).unclear, true);
  assert.equal(saved.status, 'unclear');
  assert.equal(saved.transactionId, 'txn-hold');
  await assert.rejects(
    () => handlePublicEnrollCheckout({
      pool: checkoutPool({ openCheckout: true }),
      env: { BILLING_CHARGES_ENABLED: '1' },
      body: { ...checkoutBody, idempotencyKey: 'checkout-second-tab' },
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'checkout_open',
  );
});

test('paused or off tuition billing refuses the charge', async () => {
  await assert.rejects(
    () => handlePublicEnrollCheckout({
      pool: checkoutPool({ paused: true }),
      env: { BILLING_CHARGES_ENABLED: '1' },
      body: { ...checkoutBody, idempotencyKey: 'checkout-paused' },
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'school_paused',
  );
  await assert.rejects(
    () => handlePublicEnrollCheckout({
      pool: checkoutPool({ tuitionOff: true }),
      env: { BILLING_CHARGES_ENABLED: '1' },
      body: { ...checkoutBody, idempotencyKey: 'checkout-tuition-off' },
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'tuition_billing_off',
  );
});

test('a decline can be retried, and an unclear timeout cannot', async () => {
  const declinedPool = checkoutPool();
  const declined = await handlePublicEnrollCheckout({
    pool: declinedPool,
    env: { BILLING_CHARGES_ENABLED: '1' },
    vault: async () => ({ created: true, mode: 'sandbox', customerProfileId: '111', customerPaymentProfileId: '222', duplicate: false, messages: [], raw: {} }),
    charge: async () => { throw new CrmError(402, 'charge_declined', 'The card was declined.'); },
    body: { ...checkoutBody, idempotencyKey: 'checkout-decline' },
  });
  assert.equal(declined.status, 402);
  const retried = await handlePublicEnrollCheckout({
    pool: declinedPool,
    env: { BILLING_CHARGES_ENABLED: '1' },
    vault: async () => ({ created: true, mode: 'sandbox', customerProfileId: '111', customerPaymentProfileId: '333', duplicate: false, messages: [], raw: {} }),
    charge: async () => ({ submitted: true, approved: true, mode: 'sandbox', transactionId: 'txn-2', responseCode: '1', authCode: null, avsResultCode: null, messages: [], brand: null, last4: null, raw: {}, paymentProfileType: 'card' }),
    body: { ...checkoutBody, idempotencyKey: 'checkout-decline' },
  });
  assert.equal(retried.status, 201);

  const unclearPool = checkoutPool();
  const unclear = await handlePublicEnrollCheckout({
    pool: unclearPool,
    env: { BILLING_CHARGES_ENABLED: '1' },
    vault: async () => ({ created: true, mode: 'sandbox', customerProfileId: '111', customerPaymentProfileId: '222', duplicate: false, messages: [], raw: {} }),
    charge: async () => { throw new CrmError(502, 'gateway_unreachable', 'The gateway did not answer.'); },
    body: { ...checkoutBody, idempotencyKey: 'checkout-unclear' },
  });
  assert.equal(unclear.status, 202);
  const again = await handlePublicEnrollCheckout({
    pool: unclearPool,
    env: { BILLING_CHARGES_ENABLED: '1' },
    vault: async () => ({ created: true, mode: 'sandbox', customerProfileId: '111', customerPaymentProfileId: '222', duplicate: false, messages: [], raw: {} }),
    charge: async () => ({ submitted: true, approved: true, mode: 'sandbox', transactionId: 'txn-3', responseCode: '1', authCode: null, avsResultCode: null, messages: [], brand: null, last4: null, raw: {}, paymentProfileType: 'card' }),
    body: { ...checkoutBody, idempotencyKey: 'checkout-unclear' },
  });
  assert.equal(again.status, 202);
  assert.equal((again.body as { unclear?: boolean }).unclear, true);
});

test('a charge that cannot be saved is kept for reconciliation', async () => {
  const saved: { transactionId?: string; status?: string } = {};
  const result = await handlePublicEnrollCheckout({
    pool: checkoutPool({ failMembership: true, saved }),
    env: { BILLING_CHARGES_ENABLED: '1' },
    vault: async () => ({ created: true, mode: 'sandbox', customerProfileId: '111', customerPaymentProfileId: '222', duplicate: false, messages: [], raw: {} }),
    charge: async () => ({ submitted: true, approved: true, mode: 'sandbox', transactionId: 'txn-keep', responseCode: '1', authCode: null, avsResultCode: null, messages: [], brand: null, last4: null, raw: {}, paymentProfileType: 'card' }),
    body: { ...checkoutBody, idempotencyKey: 'checkout-partial' },
  });
  assert.equal(result.status, 202);
  assert.equal((result.body as { reconcile?: boolean; charged?: boolean }).reconcile, true);
  assert.equal((result.body as { charged?: boolean }).charged, true);
  assert.equal(saved.transactionId, 'txn-keep');
  assert.equal(saved.status, 'reconcile');
});

test('each school signs its own current membership waiver', async () => {
  const schoolPool = {
    query: async (sql: string) => {
      if (/from waiver_templates/i.test(sql)) {
        return {
          rows: [
            { ...WAIVER, id: 'shared-v1', version_number: 1, location_id: null, body: 'Shared LVLUP membership waiver for every school that has not published its own wording.' },
            { ...WAIVER, id: 'verona-v2', version_number: 2, location_id: 'verona', body: 'Verona membership waiver. Students follow the Verona studio rules and safety instructions.' },
            { ...WAIVER, id: 'waunakee-v4', version_number: 4, location_id: 'waunakee', body: 'Waunakee membership waiver. Students follow the Waunakee studio rules and safety instructions.' },
          ],
          rowCount: 3,
        };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as SqlPool;
  const verona = await handlePublicEnrollWaiver({ search: new URLSearchParams('school=verona'), pool: schoolPool });
  const waunakee = await handlePublicEnrollWaiver({ search: new URLSearchParams('school=waunakee'), pool: schoolPool });
  assert.equal((verona.body as { versionId: string; body: string }).versionId, 'verona-v2');
  assert.match((verona.body as { body: string }).body, /Verona/);
  assert.equal((waunakee.body as { versionId: string }).versionId, 'waunakee-v4');
  await assert.rejects(
    () => handlePublicEnrollCheckout({
      pool: checkoutPool({ waiverRows: [
        { ...WAIVER, id: 'verona-v2', version_number: 2, location_id: 'verona', body: 'Verona membership waiver. Students follow the Verona studio rules and safety instructions.' },
      ] }),
      env: { BILLING_CHARGES_ENABLED: '1' },
      body: { ...checkoutBody, school: 'verona', idempotencyKey: 'checkout-wrong-school', waiver: { ...checkoutBody.waiver, versionId: 'waunakee-v4' } },
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'waiver_changed',
  );
});

test('an existing family email is refused and the sample waiver is refused', async () => {
  await assert.rejects(
    () => handlePublicEnrollCheckout({
      pool: checkoutPool({ familyEmail: true }),
      env: { BILLING_CHARGES_ENABLED: '1' },
      body: { ...checkoutBody, idempotencyKey: 'checkout-family' },
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'sign_in_required',
  );
  await assert.rejects(
    () => handlePublicEnrollCheckout({
      pool: checkoutPool({ exampleWaiver: true }),
      env: { BILLING_CHARGES_ENABLED: '1' },
      body: { ...checkoutBody, idempotencyKey: 'checkout-sample' },
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'example_waiver',
  );
  await assert.rejects(
    () => handlePublicEnrollCheckout({
      pool: checkoutPool(),
      env: { BILLING_CHARGES_ENABLED: '1' },
      body: { ...checkoutBody, idempotencyKey: 'checkout-version', waiver: { ...checkoutBody.waiver, versionId: 'old-version' } },
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'waiver_changed',
  );
});

test('an unsigned form cannot reuse a family that has no membership yet', async () => {
  await assert.rejects(
    () => handlePublicEnrollCheckout({
      pool: checkoutPool({ zeroMembershipFamily: true }),
      env: { BILLING_CHARGES_ENABLED: '1' },
      body: { ...checkoutBody, idempotencyKey: 'checkout-booking-family' },
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'sign_in_required',
  );
});

test('a signed-in free-class family converts its trial and keeps the enrollment', async () => {
  const seen: { converted?: boolean } = {};
  const open = await handlePublicEnrollCheckout({
    pool: checkoutPool({ trialFamily: true, seen }),
    env: { AUTHORIZENET_MODE: 'sandbox', BILLING_CHARGES_ENABLED: '1' },
    verifySession: async () => ({ role: 'guardian', email: 'pat@example.test', locationIds: [], familyIds: ['trial-family'], memberId: null, canFinance: false, exp: 9e9 }),
    vault: async () => ({ created: true, mode: 'sandbox', customerProfileId: '111', customerPaymentProfileId: '222', duplicate: false, messages: [], raw: {} }),
    charge: async () => ({ submitted: true, approved: true, mode: 'sandbox', transactionId: 'txn-trial', responseCode: '1', authCode: null, avsResultCode: null, messages: [], brand: null, last4: null, raw: {}, paymentProfileType: 'card' }),
    body: { ...checkoutBody, idempotencyKey: 'checkout-trial' },
  });
  assert.equal(open.status, 201);
  assert.equal(seen.converted, true);
});

test('a student whose membership ended can enroll again', async () => {
  const open = await handlePublicEnrollCheckout({
    pool: checkoutPool(),
    env: { AUTHORIZENET_MODE: 'sandbox', BILLING_CHARGES_ENABLED: '1' },
    vault: async () => ({ created: true, mode: 'sandbox', customerProfileId: '111', customerPaymentProfileId: '222', duplicate: false, messages: [], raw: {} }),
    charge: async () => ({ submitted: true, approved: true, mode: 'sandbox', transactionId: 'txn-again', responseCode: '1', authCode: null, avsResultCode: null, messages: [], brand: null, last4: null, raw: {}, paymentProfileType: 'card' }),
    body: { ...checkoutBody, idempotencyKey: 'checkout-reenroll' },
  });
  assert.equal(open.status, 201);
});

test('a completed enrollment is refused before another charge', async () => {
  let charged = false;
  await assert.rejects(
    () => handlePublicEnrollCheckout({
      pool: checkoutPool({ completed: true }),
      env: { BILLING_CHARGES_ENABLED: '1' },
      charge: async () => { charged = true; throw new Error('should not charge'); },
      body: { ...checkoutBody, idempotencyKey: 'checkout-again' },
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'already_member',
  );
  assert.equal(charged, false);
});

test('a limited coupon redeems its own reservation after the charge', async () => {
  const redemptions: Array<{ status: string; cart: string }> = [];
  const base = checkoutPool();
  const poolWithCoupon = {
    query: async (sql: string, params?: unknown[]) => {
      if (/from discount_definitions/i.test(sql) && /for update/i.test(sql)) {
        return { rows: [{ id: 'disc-1', usage_limit_total: 1, usage_limit_per_customer: 1 }], rowCount: 1 };
      }
      if (/from discount_definitions/i.test(sql)) {
        return { rows: [{
          id: 'disc-1', code: 'SAVE10', label: 'Save 10', value_kind: 'percent', value_percent: 10, value_amount_cents: null,
          item_ref: null, periods: null, applies_to: 'membership', scope: 'all', scope_ref: null, trigger: 'code',
          rule_key: null, stackable: false, deferred: false, deferred_cycle: null, active: true, starts_on: null,
          ends_on: null, usage_limit_total: 1, usage_limit_per_customer: 1, min_purchase_cents: null,
          eligibility: 'new', location_id: 'waunakee', brand: null,
        }], rowCount: 1 };
      }
      if (/insert into discount_redemptions/i.test(sql)) {
        redemptions.push({ status: 'scheduled', cart: String(params?.[1] || '') });
        return { rows: [], rowCount: 1 };
      }
      if (/count\(\*\)::int as n from discount_redemptions/i.test(sql)) {
        const cart = String(params?.[params.length - 1] || '');
        const n = redemptions.filter(row => row.status === 'scheduled' || row.status === 'applied').filter(row => row.cart !== cart).length;
        return { rows: [{ n }], rowCount: 1 };
      }
      if (/update discount_redemptions/i.test(sql) && /status = 'applied'/i.test(sql)) {
        const row = redemptions.find(item => item.cart === String(params?.[0] || ''));
        if (row) row.status = 'applied';
        return { rows: row ? [{ cart_ref: row.cart }] : [], rowCount: row ? 1 : 0 };
      }
      return base.query(sql, params);
    },
    connect: async () => ({ query: poolWithCoupon.query, release() {} }),
  } as unknown as SqlPool;
  const open = await handlePublicEnrollCheckout({
    pool: poolWithCoupon,
    env: { AUTHORIZENET_MODE: 'sandbox', BILLING_CHARGES_ENABLED: '1' },
    vault: async () => ({ created: true, mode: 'sandbox', customerProfileId: '111', customerPaymentProfileId: '222', duplicate: false, messages: [], raw: {} }),
    charge: async () => ({ submitted: true, approved: true, mode: 'sandbox', transactionId: 'txn-coupon', responseCode: '1', authCode: null, avsResultCode: null, messages: [], brand: null, last4: null, raw: {}, paymentProfileType: 'card' }),
    body: { ...checkoutBody, coupon: 'SAVE10', idempotencyKey: 'checkout-coupon' },
  });
  assert.equal(open.status, 201);
  assert.equal(redemptions[0]?.status, 'applied');
});

test('staff see intro follow-up only for their own school', async () => {
  const { listIntroFollowUps } = await import('../src/public-enroll-checkout.ts');
  const pool = {
    query: async (_sql: string, params?: unknown[]) => {
      const schools = params?.[0] as string[] | null;
      const rows = [
        { location_id: 'waunakee', child_name: 'Ivy Vale', status: 'charged' },
        { location_id: 'verona', child_name: 'Sam Vale', status: 'reconcile' },
      ].filter(row => !schools || schools.includes(row.location_id));
      return { rows, rowCount: rows.length };
    },
  } as unknown as SqlPool;
  const staff = { role: 'staff' as const, email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 9e9 };
  const rows = await listIntroFollowUps(pool, staff, 'all');
  assert.deepEqual(rows.map(row => row.school), ['waunakee']);
  await assert.rejects(
    () => listIntroFollowUps(pool, staff, 'verona'),
    (err: unknown) => err instanceof CrmError && err.status === 404,
  );
});

test('an unsigned quote does not apply an intro credit from an email', async () => {
  const quote = await quotePublicEnrollment({
    pool: pool({ introOn: true }),
    body: { school: 'waunakee', planId: PLAN.id, email: 'pat@example.test', childName: 'Ivy Vale' },
  });
  assert.equal(quote.introCreditCents, 0);
  assert.equal(quote.dueTodayCents, 22400);
});

function checkoutPool(opts: { seen?: { nextBill?: string; paidThrough?: string; firstBill?: string; ledger?: boolean; signed?: boolean; followUp?: boolean; converted?: boolean }; failMembership?: boolean; saved?: { transactionId?: string; status?: string }; familyEmail?: boolean; zeroMembershipFamily?: boolean; trialFamily?: boolean; exampleWaiver?: boolean; waiverRows?: Array<Record<string, unknown>>; tuitionOff?: boolean; paused?: boolean; openCheckout?: boolean; completed?: boolean; couponLimit?: boolean } = {}) {
  const rows = new Map<string, { status: string; response: unknown; transaction_id?: string | null }>();
  const query = async (sql: string, params?: unknown[]) => {
    if (/from crm_feature_flags/i.test(sql)) return { rows: [{ enabled: true }], rowCount: 1 };
    if (/from waiver_templates/i.test(sql)) {
      if (opts.waiverRows) return { rows: opts.waiverRows, rowCount: opts.waiverRows.length };
      const body = opts.exampleWaiver ? 'Sample LVLUP membership waiver for the student. This is the sample wording.' : WAIVER.body;
      return { rows: [{ ...WAIVER, body }], rowCount: 1 };
    }
    if (/from plans p/i.test(sql)) return { rows: [PLAN], rowCount: 1 };
    if (/from intro_credit_settings/i.test(sql)) return { rows: [], rowCount: 0 };
    if (/from guardians/i.test(sql)) {
      if (opts.trialFamily) return { rows: [{ family_id: 'trial-family', paying: 0, trials: 1 }], rowCount: 1 };
      if (opts.zeroMembershipFamily) return { rows: [{ family_id: 'booking-family', paying: 0, trials: 0 }], rowCount: 1 };
      return { rows: opts.familyEmail ? [{ family_id: 'existing-family', paying: 1, trials: 0, memberships: 1 }] : [], rowCount: opts.familyEmail ? 1 : 0 };
    }
    if (/from merchant_accounts/i.test(sql)) return { rows: [{ tuition_billing_on: opts.tuitionOff ? false : true, billing_paused: opts.paused === true }], rowCount: 1 };
    if (/insert into public_enroll_checkouts/i.test(sql)) {
      const key = String(params?.[0]);
      if (rows.has(key)) return { rows: [], rowCount: 0 };
      rows.set(key, { status: 'pending', response: null });
      return { rows: [{ idempotency_key: key }], rowCount: 1 };
    }
    if (/from public_enroll_checkouts/i.test(sql) && /status in/i.test(sql)) {
      return { rows: opts.openCheckout ? [{ status: 'unclear' }] : [], rowCount: opts.openCheckout ? 1 : 0 };
    }
    if (/from public_enroll_checkouts/i.test(sql)) {
      const row = rows.get(String(params?.[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (/update public_enroll_checkouts/i.test(sql) && /status = 'pending'/i.test(sql)) {
      const key = String(params?.[0]);
      const row = rows.get(key);
      if (!row || row.status !== 'declined') return { rows: [], rowCount: 0 };
      rows.set(key, { status: 'pending', response: null, transaction_id: null });
      return { rows: [{ idempotency_key: key }], rowCount: 1 };
    }
    if (/update public_enroll_checkouts/i.test(sql) && /transaction_id = \$2/i.test(sql)) {
      const key = String(params?.[0]);
      const row = rows.get(key) || { status: 'pending', response: null };
      row.transaction_id = String(params?.[1] || '');
      rows.set(key, row);
      if (opts.saved) opts.saved.transactionId = row.transaction_id;
      return { rows: [], rowCount: 1 };
    }
    if (/update public_enroll_checkouts/i.test(sql)) {
      const key = String(params?.[0]);
      const row = rows.get(key) || { status: 'pending', response: null };
      row.status = String(params?.[1]);
      row.response = params?.[2];
      if (params?.[3]) row.transaction_id = String(params[3]);
      rows.set(key, row);
      if (opts.saved) {
        opts.saved.status = row.status;
        if (row.transaction_id) opts.saved.transactionId = row.transaction_id;
      }
      return { rows: [], rowCount: 1 };
    }
    if (/insert into guardians/i.test(sql)) return { rows: [{ id: 'g1' }], rowCount: 1 };
    if (/insert into families/i.test(sql)) return { rows: [{ id: 'f1' }], rowCount: 1 };
    if (/from members m/i.test(sql) && /membership_members/i.test(sql)) return { rows: opts.completed ? [{ '?column?': 1 }] : [], rowCount: opts.completed ? 1 : 0 };
    if (/from members m/i.test(sql)) return { rows: [], rowCount: 0 };
    if (/update memberships set plan_id/i.test(sql)) {
      if (opts.seen) opts.seen.converted = true;
      return { rows: [{ id: 'trial-ms' }], rowCount: 1 };
    }
    if (/from memberships ms join membership_members/i.test(sql)) {
      return { rows: opts.trialFamily ? [{ id: 'trial-ms' }] : [], rowCount: opts.trialFamily ? 1 : 0 };
    }
    if (/insert into memberships/i.test(sql)) {
      if (opts.failMembership) throw new Error('membership save failed');
      if (opts.seen) {
        opts.seen.nextBill = String(params?.[4] || '');
        opts.seen.paidThrough = String(params?.[5] || '');
      }
      return { rows: [{ id: 'ms1' }], rowCount: 1 };
    }
    if (/insert into members\b/i.test(sql)) return { rows: [{ id: 'm1' }], rowCount: 1 };
    if (/from memberships ms join plans/i.test(sql)) return { rows: [{ location_id: 'waunakee', plan_name: PLAN.name, existing: null, family_count: 1 }], rowCount: 1 };
    if (/insert into imported_billing_schedules/i.test(sql)) {
      if (opts.seen) opts.seen.firstBill = String(params?.[6] || '');
      return { rows: [{ id: 'sch1' }], rowCount: 1 };
    }
    if (/insert into billing_charge_ledger/i.test(sql)) {
      if (opts.seen) opts.seen.ledger = true;
      return { rows: [{ id: 'led1' }], rowCount: 1 };
    }
    if (/from guardian_families/i.test(sql)) return { rows: [{ guardian_id: 'g1' }], rowCount: 1 };
    if (/intro_follow_up = true/i.test(sql)) {
      if (opts.seen) opts.seen.followUp = true;
      return { rows: [], rowCount: 1 };
    }
    if (/insert into waiver_signed_records/i.test(sql)) {
      if (opts.seen) opts.seen.signed = true;
      return { rows: [{ id: 'sig1' }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  return {
    query,
    connect: async () => ({ query, release() {} }),
  } as unknown as SqlPool;
}
