/**
 * Shop promo codes (src/shop-promos.ts). The discount math is pure; the management
 * handler is DB-free via a mock pool. Proves: percent floors and fixed caps at the
 * subtotal; staff guard; the PROMO_CODES_ENABLED write gate (off ⇒ disabled, nothing
 * written); list reads ungated; only an active, in-window code resolves; every response
 * is charged:false; and the migration is additive/dev-only and never charges.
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
  handleShopPromos, isShopPromosPath, promoCodesEnabled,
  promoDiscountCents, promoProblem, requirePromo,
} from '../src/shop-promos.ts';

const root = dirname(fileURLToPath(import.meta.url));

function actor(role: Actor['role']): Actor {
  return { role, email: role + '@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

function pool() {
  const codes = new Map<string, Record<string, any>>();
  return {
    _codes: codes,
    query: async (sql: string, params: unknown[] = []) => {
      if (/^\s*insert into shop_promo_codes/i.test(sql)) {
        const [code, kind, percent, amount_cents, brand, starts_at, ends_at] = params as any[];
        const row = { code, kind, percent, amount_cents, brand, active: true, starts_at, ends_at, created_by: null, created_at: new Date() };
        codes.set(code, row); return { rows: [row], rowCount: 1 };
      }
      if (/^\s*update shop_promo_codes set active = false/i.test(sql)) {
        const row = codes.get(params[0] as string); if (row) row.active = false; return { rows: [], rowCount: row ? 1 : 0 };
      }
      if (/from shop_promo_codes where code/i.test(sql)) { const row = codes.get(params[0] as string); return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }; }
      if (/from shop_promo_codes order by/i.test(sql)) return { rows: Array.from(codes.values()), rowCount: codes.size };
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Sql & { _codes: Map<string, Record<string, any>> };
}

test('discount math: percent floors, fixed caps at the subtotal', () => {
  assert.equal(promoDiscountCents({ kind: 'percent', percent: 10, amount_cents: null }, 9999), 999);
  assert.equal(promoDiscountCents({ kind: 'percent', percent: 100, amount_cents: null }, 5000), 5000);
  assert.equal(promoDiscountCents({ kind: 'fixed', percent: null, amount_cents: 2000 }, 1500), 1500); // capped
  assert.equal(promoDiscountCents({ kind: 'fixed', percent: null, amount_cents: 2000 }, 5000), 2000);
  assert.equal(promoDiscountCents({ kind: 'percent', percent: 10, amount_cents: null }, 0), 0);
});

test('path + flag helpers', () => {
  assert.equal(isShopPromosPath('GET', ['v1', 'shop', 'promos']), true);
  assert.equal(isShopPromosPath('POST', ['v1', 'shop', 'promos', 'BLACK26', 'deactivate']), true);
  assert.equal(promoCodesEnabled({ PROMO_CODES_ENABLED: '1' }), true);
  assert.equal(promoCodesEnabled({ PROMO_CODES_ENABLED: '0' }), false);
});

test('non-staff refused', async () => {
  await assert.rejects(
    () => handleShopPromos({ method: 'GET', parts: ['v1', 'shop', 'promos'], actor: actor('member'), body: {}, pool: pool(), env: {} }),
    (e: unknown) => e instanceof CrmError && (e.status === 401 || e.status === 403),
  );
});

test('create is gated off: disabled, nothing written', async () => {
  const p = pool() as any;
  const res = await handleShopPromos({ method: 'POST', parts: ['v1', 'shop', 'promos'], actor: actor('admin'), body: { code: 'BLACK26', kind: 'percent', percent: 10 }, pool: p, env: { PROMO_CODES_ENABLED: '0' } });
  assert.equal((res.body as any).disabled, true);
  assert.equal(p._codes.size, 0);
});

test('create when enabled persists; list reads ungated; resolve honors active/window', async () => {
  const p = pool() as any;
  const made = await handleShopPromos({ method: 'POST', parts: ['v1', 'shop', 'promos'], actor: actor('admin'), body: { code: 'black26', kind: 'percent', percent: 10 }, pool: p, env: { PROMO_CODES_ENABLED: '1' } });
  assert.equal((made.body as any).persisted, true);
  assert.equal((made.body as any).charged, false);
  assert.equal((made.body as any).promo.code, 'BLACK26'); // normalized upper-case

  const list = await handleShopPromos({ method: 'GET', parts: ['v1', 'shop', 'promos'], actor: actor('staff'), body: {}, pool: p, env: {} });
  assert.equal((list.body as any).promos.length, 1);
  assert.equal((list.body as any).enabled, false);

  assert.equal((await requirePromo(p, 'black26', 'waunakee')).code, 'BLACK26');

  // Deactivate → no longer resolves.
  await handleShopPromos({ method: 'POST', parts: ['v1', 'shop', 'promos', 'BLACK26', 'deactivate'], actor: actor('admin'), body: {}, pool: p, env: { PROMO_CODES_ENABLED: '1' } });
  await assert.rejects(requirePromo(p, 'BLACK26', 'waunakee'), /turned off/);
  await assert.rejects(requirePromo(p, 'NOPE', 'waunakee'), (e: unknown) => e instanceof CrmError && e.code === 'bad_promo' && /not found/.test(e.message));
});

test('a future or expired code is refused with the date, in Chicago', async () => {
  const p = pool() as any;
  p._codes.set('FUTURE', { code: 'FUTURE', kind: 'percent', percent: 5, amount_cents: null, brand: 'shared', active: true, starts_at: '2999-01-01', ends_at: null });
  p._codes.set('PAST', { code: 'PAST', kind: 'fixed', percent: null, amount_cents: 500, brand: 'shared', active: true, starts_at: null, ends_at: '2000-01-01' });
  await assert.rejects(requirePromo(p, 'FUTURE', 'waunakee'), /starts December 31/);
  await assert.rejects(requirePromo(p, 'PAST', 'waunakee'), /ended December 31/);
});

test('migration 099 is additive, dev-only, never deploys / never charges', () => {
  const sql = readFileSync(join(root, '../migrations/099_shop_promos_discounts.sql'), 'utf8');
  assert.match(sql, /create table if not exists shop_promo_codes/i);
  assert.match(sql, /add column if not exists discount_cents/i);
  assert.match(sql, /do NOT apply to the live DB/i);
  assert.match(sql, /do NOT deploy/i);
  assert.match(sql, /enable row level security/i);
  assert.equal(/drop table/i.test(sql), false);
});

test('a code for one brand is refused at the other brand', () => {
  const promo = { code: 'NINJA', kind: 'percent', percent: 10, amount_cents: null, brand: 'goninja', active: true, starts_at: null, ends_at: null, created_by: null, created_at: null };
  assert.equal(promoProblem(promo, 'goninjaV'), null);
  assert.match(promoProblem(promo, 'verona') || '', /only for Go Ninja schools/);
  assert.match(promoProblem({ ...promo, brand: 'lvlup' }, 'goninjaW') || '', /only for LVLUP schools/);
  assert.equal(promoProblem({ ...promo, brand: 'shared' }, 'verona'), null);
  assert.equal(promoProblem({ ...promo, brand: null }, 'verona'), null);
});
