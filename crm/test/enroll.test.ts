import { test } from 'node:test';
import assert from 'node:assert/strict';

await import('../ui/enroll.js');

const E = (globalThis as typeof globalThis & {
  CrmEnroll: {
    quote: (sel: Record<string, unknown>) => { dueCents: number; baseCents: number; discountCents: number; every: string; trial?: boolean };
    discountsFor: (school: string) => Array<{ id: string }>;
  };
}).CrmEnroll;

test('a Go Ninja offering applies the cross-brand LVLUP-member discount', () => {
  // Movement Academy (ages 5-7) is a $139 8-week session.
  const full = E.quote({ path: 'new', school: 'goninjaW', plan: 'ma57', discount: 'none', start: '2027-01-11' });
  assert.equal(full.baseCents, 13900);
  assert.equal(full.dueCents, 13900);
  assert.equal(full.every, 'session');

  const member = E.quote({ path: 'new', school: 'goninjaW', plan: 'ma57', discount: 'lvmember', start: '2027-01-11' });
  assert.equal(member.discountCents, 1390); // 10% off (sample rate)
  assert.equal(member.dueCents, 12510);
});

test('the cross-brand discount only applies at Go Ninja, and the discount list is brand-aware', () => {
  // Selecting the Go-Ninja-only discount on an LVLUP school is a no-op.
  const lvlup = E.quote({ path: 'new', school: 'waunakee', plan: 'standard', discount: 'lvmember', start: '2027-01-11' });
  assert.equal(lvlup.discountCents, 0);
  assert.equal(lvlup.dueCents, 18900);

  // Go Ninja schools offer the cross-brand rate; LVLUP schools offer the family rates.
  assert.deepEqual(E.discountsFor('goninjaW').map((d) => d.id), ['none', 'lvmember', 'promo']);
  assert.deepEqual(E.discountsFor('waunakee').map((d) => d.id), ['none', 'fam30', 'fam50', 'promo']);
});

test('a free trial is always $0', () => {
  const trial = E.quote({ path: 'trial', school: 'goninjaW', plan: 'ma57', discount: 'lvmember', start: '2027-01-11' });
  assert.equal(trial.trial, true);
  assert.equal(trial.dueCents, 0);
});
