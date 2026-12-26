/**
 * Point-of-sale "Create a charge" draft (staff, on a member profile). DB-free — the
 * handler is pure validation + pricing. Proves: staff guard; the POS_CHARGES_ENABLED
 * gate flips disabled/pending but never charges; categories are validated against the
 * canonical set; amounts/qty are validated; the per-category breakdown + total are
 * correct; a card number in the body is refused; every response is charged:false.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  handlePosCharge,
  isPosChargePath,
  buildPosChargeDraft,
  posChargesEnabled,
  posCategoryOk,
  POS_REVENUE_CATEGORIES,
} from '../src/pos-charge.ts';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';

function actor(role: Actor['role']): Actor {
  return { role, email: role + '@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

const CART = {
  memberId: 'sample-waunakee-0001',
  locationId: 'waunakee',
  paymentMethodId: 'pm_visa_4242',
  lineItems: [
    { kind: 'misc', category: 'retail', description: 'Grip socks', amountCents: 1200, qty: 2 },
    { kind: 'event', category: 'events', description: 'Winter Camp', amountCents: 29900, refId: 'ev_winter' },
    { kind: 'misc', category: 'private_lessons', amountCents: 6000 },
  ],
};

test('path matcher only claims the POS routes', () => {
  assert.equal(isPosChargePath('GET', ['v1', 'pos', 'categories']), true);
  assert.equal(isPosChargePath('POST', ['v1', 'pos', 'charge']), true);
  assert.equal(isPosChargePath('POST', ['v1', 'pos', 'categories']), false);
  assert.equal(isPosChargePath('GET', ['v1', 'pos', 'charge']), true, 'what became of one sale');
  assert.equal(isPosChargePath('POST', ['v1', 'giftcards']), false);
});

test('categories are the canonical twelve and validate strictly', () => {
  assert.equal(POS_REVENUE_CATEGORIES.length, 12);
  assert.equal(posCategoryOk('retail'), true);
  assert.equal(posCategoryOk('gn_summer_camp'), true);
  assert.equal(posCategoryOk('nonsense'), false);
  assert.equal(posCategoryOk(undefined), false);
});

test('GET categories is an ungated read for staff', async () => {
  const res = await handlePosCharge({ method: 'GET', parts: ['v1', 'pos', 'categories'], actor: actor('staff'), body: {}, env: {} });
  assert.equal(res.status, 200);
  assert.equal((res.body as any).categories.length, 12);
});

test('a non-staff member cannot use the POS endpoint', async () => {
  await assert.rejects(
    () => handlePosCharge({ method: 'GET', parts: ['v1', 'pos', 'categories'], actor: actor('member'), body: {}, env: {} }),
    (err: unknown) => err instanceof CrmError && err.code === 'forbidden',
  );
});

test('the draft prices the cart and groups by category; never charges while gated off', async () => {
  const res = await handlePosCharge({ method: 'POST', parts: ['v1', 'pos', 'charge'], actor: actor('staff'), body: { ...CART }, env: {} });
  assert.equal(res.status, 200);
  const b = res.body as any;
  assert.equal(b.enabled, false);
  assert.equal(b.disabled, true);
  assert.equal(b.persisted, false);
  assert.equal(b.charged, false);
  // 1200*2 + 29900 + 6000 = 38300
  assert.equal(b.draft.totalCents, 38300);
  assert.equal(b.draft.lines.length, 3);
  assert.equal(b.draft.lines[0].lineTotalCents, 2400);
  const retail = b.draft.byCategory.find((c: any) => c.category === 'retail');
  assert.equal(retail.amountCents, 2400);
  assert.equal(retail.label, 'Retail / Pro Shop');
});

test('with the flag on the cart is accepted but still charged:false (pending)', async () => {
  const res = await handlePosCharge({
    method: 'POST', parts: ['v1', 'pos', 'charge'], actor: actor('admin'),
    body: { ...CART }, env: { POS_CHARGES_ENABLED: '1' },
  });
  const b = res.body as any;
  assert.equal(posChargesEnabled({ POS_CHARGES_ENABLED: '1' }), true);
  assert.equal(b.enabled, true);
  assert.equal(b.pending, true);
  assert.equal(b.persisted, false);
  assert.equal(b.charged, false);
});

test('bad input is rejected: empty cart, bad category, bad amount, missing method/member', () => {
  const bad = (body: unknown) => assert.throws(() => buildPosChargeDraft(body as any), (err: unknown) => err instanceof CrmError);
  bad({ memberId: 'm', paymentMethodId: 'pm', lineItems: [] });
  bad({ memberId: 'm', paymentMethodId: 'pm', lineItems: [{ kind: 'misc', category: 'bogus', amountCents: 100 }] });
  bad({ memberId: 'm', paymentMethodId: 'pm', lineItems: [{ kind: 'misc', category: 'retail', amountCents: 0 }] });
  bad({ memberId: 'm', paymentMethodId: 'pm', lineItems: [{ kind: 'misc', category: 'retail', amountCents: 10.5 }] });
  bad({ memberId: 'm', paymentMethodId: 'pm', lineItems: [{ kind: 'bogus', category: 'retail', amountCents: 100 }] });
  bad({ memberId: '', paymentMethodId: 'pm', lineItems: [{ kind: 'misc', category: 'retail', amountCents: 100 }] });
  bad({ memberId: 'm', paymentMethodId: '', lineItems: [{ kind: 'misc', category: 'retail', amountCents: 100 }] });
});

test('a card number anywhere in the body is refused', () => {
  assert.throws(
    () => buildPosChargeDraft({ memberId: 'm', paymentMethodId: 'pm', cardNumber: ['4111', '1111', '1111', '1111'].join(''), lineItems: [{ kind: 'misc', category: 'retail', amountCents: 100 }] } as any),
    (err: unknown) => err instanceof CrmError && err.code === 'card_not_allowed',
  );
});
