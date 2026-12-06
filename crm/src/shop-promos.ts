/**
 * Shop promo codes + the discount math shared with checkout.
 *
 *   GET  /v1/shop/promos                 → list (read)
 *   POST /v1/shop/promos                 → create; GATED by PROMO_CODES_ENABLED
 *   POST /v1/shop/promos/:code/deactivate → turn a code off; GATED
 *
 * A promo code is a percent-off or a fixed-amount-off handle applied at checkout. It
 * carries NO money of its own and charges nothing — it only reduces a preview order's
 * total. Staff/admin only. While PROMO_CODES_ENABLED is off, management writes return
 * { disabled } and nothing persists; reads work. Applying a code at checkout is pure
 * price math (see promoDiscountCents) and is never gated separately — the pro-shop order
 * is already a charge-free preview.
 */
import { CrmError } from './errors.ts';
import { rethrowDb, type Sql } from './query.ts';
import { assertStaff, type Actor } from './auth.ts';

export type ShopPromosEnv = { PROMO_CODES_ENABLED?: string };

export function promoCodesEnabled(env: ShopPromosEnv | undefined): boolean {
  return env?.PROMO_CODES_ENABLED === '1';
}

export function normalizePromoCode(raw: unknown): string {
  return String(raw == null ? '' : raw).trim().toUpperCase();
}
function assertPromoShape(code: string): string {
  if (!/^[A-Z0-9]{3,24}$/.test(code)) throw new CrmError(400, 'bad_code', 'A code is 3–24 letters/numbers.');
  return code;
}

export type PromoRow = {
  code: string; kind: string; percent: number | null; amount_cents: number | null;
  brand: string | null; active: boolean; starts_at: string | Date | null; ends_at: string | Date | null;
  created_by: string | null; created_at: string | Date | null;
};

/**
 * The discount a promo yields on a subtotal, in cents. Percent floors so the house never
 * over-discounts a cent; fixed never exceeds the subtotal. Pure — no DB, no side effects.
 */
export function promoDiscountCents(promo: Pick<PromoRow, 'kind' | 'percent' | 'amount_cents'>, subtotalCents: number): number {
  if (subtotalCents <= 0) return 0;
  if (promo.kind === 'percent') {
    const pct = Math.max(0, Math.min(100, Number(promo.percent) || 0));
    return Math.min(subtotalCents, Math.floor((subtotalCents * pct) / 100));
  }
  if (promo.kind === 'fixed') {
    return Math.min(subtotalCents, Math.max(0, Math.round(Number(promo.amount_cents) || 0)));
  }
  return 0;
}

/** Load an ACTIVE promo that is within its optional date window. Null otherwise. */
export async function loadActivePromo(pool: Sql, code: string, now: Date = new Date()): Promise<PromoRow | null> {
  let row: PromoRow | null = null;
  try {
    row = ((await pool.query(
      `select code, kind, percent, amount_cents, brand, active, starts_at, ends_at, created_by, created_at
         from shop_promo_codes where code = $1`,
      [normalizePromoCode(code)],
    )).rows[0] as PromoRow) || null;
  } catch (err) { rethrowDb(err); }
  if (!row || row.active !== true) return null;
  const t = now.getTime();
  if (row.starts_at && new Date(row.starts_at).getTime() > t) return null;
  if (row.ends_at && new Date(row.ends_at).getTime() < t) return null;
  return row;
}

function publicPromo(row: PromoRow) {
  return {
    code: row.code, kind: row.kind, percent: row.percent, amountCents: row.amount_cents,
    brand: row.brand, active: row.active === true, startsAt: row.starts_at, endsAt: row.ends_at,
  };
}

export function isShopPromosPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'shop' || parts[2] !== 'promos') return false;
  if (parts.length === 3) return method === 'GET' || method === 'POST';
  if (parts.length === 5 && parts[4] === 'deactivate') return method === 'POST';
  return false;
}

function cleanBrand(raw: unknown): string {
  const v = String(raw || 'shared').trim().toLowerCase();
  return ['lvlup', 'goninja', 'shared'].includes(v) ? v : 'shared';
}
function parseWhen(raw: unknown): string | null {
  if (raw == null || raw === '') return null;
  const d = new Date(String(raw));
  if (Number.isNaN(d.getTime())) throw new CrmError(400, 'bad_date', 'A date is invalid.');
  return d.toISOString();
}

export async function handleShopPromos(input: {
  method: string; parts: string[]; actor: Actor | null; body: Record<string, unknown>; pool: Sql; env: ShopPromosEnv;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const enabled = promoCodesEnabled(input.env);
  const { method, parts, pool } = input;

  // GET list (read)
  if (method === 'GET' && parts.length === 3) {
    let rows: PromoRow[] = [];
    try {
      rows = (await pool.query(
        `select code, kind, percent, amount_cents, brand, active, starts_at, ends_at, created_by, created_at
           from shop_promo_codes order by created_at desc limit 200`,
      )).rows as PromoRow[];
    } catch (err) { rethrowDb(err); }
    return { status: 200, body: { promos: rows.map(publicPromo), enabled, charged: false as const } };
  }

  // POST create (gated)
  if (method === 'POST' && parts.length === 3) {
    const code = assertPromoShape(normalizePromoCode(input.body.code));
    const kind = input.body.kind === 'fixed' ? 'fixed' : 'percent';
    let percent: number | null = null, amountCents: number | null = null;
    if (kind === 'percent') {
      percent = Math.round(Number(input.body.percent));
      if (!Number.isInteger(percent) || percent < 1 || percent > 100) throw new CrmError(400, 'bad_percent', 'Percent must be 1–100.');
    } else {
      amountCents = Math.round(Number(input.body.amountCents ?? input.body.amount));
      if (!Number.isFinite(amountCents) || amountCents < 1 || amountCents > 100000000) throw new CrmError(400, 'bad_amount', 'Enter a fixed amount in cents.');
    }
    const brand = cleanBrand(input.body.brand);
    const startsAt = parseWhen(input.body.startsAt);
    const endsAt = parseWhen(input.body.endsAt);

    if (!enabled) return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, charged: false as const } };

    let row: PromoRow | null = null;
    try {
      row = (await pool.query(
        `insert into shop_promo_codes (code, kind, percent, amount_cents, brand, active, starts_at, ends_at, created_by)
         values ($1,$2,$3,$4,$5,true,$6,$7,$8)
         on conflict (code) do update set kind = excluded.kind, percent = excluded.percent,
           amount_cents = excluded.amount_cents, brand = excluded.brand, active = true,
           starts_at = excluded.starts_at, ends_at = excluded.ends_at
         returning code, kind, percent, amount_cents, brand, active, starts_at, ends_at, created_by, created_at`,
        [code, kind, percent, amountCents, brand, startsAt, endsAt, input.actor.email || null],
      )).rows[0] as PromoRow;
    } catch (err) { rethrowDb(err); }
    return { status: 201, body: { promo: row ? publicPromo(row) : null, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  // POST :code/deactivate (gated)
  if (method === 'POST' && parts.length === 5 && parts[4] === 'deactivate') {
    const code = assertPromoShape(normalizePromoCode(parts[3]));
    if (!enabled) return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, charged: false as const } };
    let n = 0;
    try { n = (await pool.query(`update shop_promo_codes set active = false where code = $1`, [code])).rowCount || 0; } catch (err) { rethrowDb(err); }
    if (!n) throw new CrmError(404, 'not_found', 'No such promo code.');
    return { status: 200, body: { deactivated: true as const, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  throw new CrmError(404, 'not_found', 'Unknown shop-promos route.');
}
