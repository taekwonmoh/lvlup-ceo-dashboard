/**
 * What a register sale costs. The browser says which items, how many, and which promo
 * code. The price of a shop item, the discount, and the sales tax are worked out here,
 * so an old or altered page cannot change them.
 *
 * Nothing here charges a card or writes to the database.
 */
import { CrmError } from './errors.ts';
import type { Queryable } from './payment-link.ts';
import { spreadTaxAndFee, splitCents } from './payments-ledger.ts';
import type { Sql } from './query.ts';
import { normalizePromoCode, promoDiscountCents } from './shop-promos.ts';
import { shopTaxCents, shopTaxMilli } from './tax.ts';

export type SaleLine = {
  kind?: string;
  description: string;
  /** Price of one, before any promo. */
  amountCents: number;
  qty: number;
  refId?: string;
  taxable?: boolean;
  /** Price of the line after any promo, before tax. */
  lineTotalCents: number;
};

export type PricedSale<T> = {
  lines: Array<T & { taxCents: number; feeCents: number }>;
  subtotalCents: number;
  discountCents: number;
  promoCode: string | null;
  /** After the discount, before tax. */
  priceCents: number;
  taxRateMilli: number;
  taxCents: number;
  totalCents: number;
};

/** Shop items take the price in the catalog. A misc charge or event keeps the typed amount. */
async function catalogPrices<T extends SaleLine>(db: Queryable, lines: T[]): Promise<T[]> {
  const refs = [...new Set(lines.filter(line => line.kind === 'item' && line.refId).map(line => String(line.refId)))];
  if (!refs.length) return lines;
  const rows = (await db.query(
    `select id::text as id, sku, price_cents from pro_shop_items where sku = any($1::text[]) or id::text = any($1::text[])`,
    [refs],
  )).rows;
  return lines.map(line => {
    if (line.kind !== 'item' || !line.refId) return line;
    const item = rows.find(row => row.sku === line.refId || row.id === line.refId);
    if (!item) {
      throw new CrmError(409, 'item_not_found', `${line.description || 'An item'} is no longer in the shop. Refresh the page and try again.`);
    }
    const amountCents = Number(item.price_cents);
    return { ...line, amountCents, lineTotalCents: amountCents * line.qty };
  });
}

/** The code, if it is on, in date, and for this school's brand. A shared code works everywhere. */
async function salePromo(db: Queryable, code: string, locationId: string, now: Date) {
  const row = (await db.query(
    `select kind, percent, amount_cents, brand, active, starts_at, ends_at from shop_promo_codes where code = $1`,
    [code],
  )).rows[0];
  const brand = locationId.startsWith('goninja') ? 'goninja' : 'lvlup';
  if (!row || row.active !== true
    || (row.starts_at && new Date(row.starts_at as string) > now)
    || (row.ends_at && new Date(row.ends_at as string) < now)
    || (row.brand && row.brand !== 'shared' && row.brand !== brand)) {
    throw new CrmError(409, 'promo_not_valid', `The promo code ${code} has ended or is not for this school. Remove it and try again.`);
  }
  return { kind: String(row.kind), percent: row.percent as number | null, amount_cents: row.amount_cents as number | null };
}

export async function priceSale<T extends SaleLine>(db: Queryable, input: {
  lines: T[];
  locationId: string;
  promoCode?: unknown;
  on: string;
  now?: Date;
}): Promise<PricedSale<T>> {
  let lines = await catalogPrices(db, input.lines);
  const subtotalCents = lines.reduce((sum, line) => sum + line.lineTotalCents, 0);
  const code = normalizePromoCode(input.promoCode).slice(0, 24);
  let discountCents = 0;
  if (code) {
    const promo = await salePromo(db, code, input.locationId, input.now ?? new Date());
    const weights = lines.map(line => (line.kind === 'item' ? line.lineTotalCents : 0));
    discountCents = promoDiscountCents(promo, weights.reduce((sum, part) => sum + part, 0));
    const off = splitCents(discountCents, weights);
    lines = lines.map((line, index) => ({ ...line, lineTotalCents: line.lineTotalCents - off[index] }));
  }
  const taxableCents = lines.reduce((sum, line) => sum + (line.taxable ? line.lineTotalCents : 0), 0);
  const taxRateMilli = taxableCents ? await shopTaxMilli(db as unknown as Sql, input.locationId, input.on) : 0;
  const taxCents = shopTaxCents(taxableCents, taxRateMilli);
  const taxed = spreadTaxAndFee(lines.map(line => ({ amountCents: line.lineTotalCents, taxable: line.taxable })), taxCents);
  return {
    lines: lines.map((line, index) => ({ ...line, taxCents: taxed[index].taxCents, feeCents: 0 })),
    subtotalCents,
    discountCents,
    promoCode: code || null,
    priceCents: subtotalCents - discountCents,
    taxRateMilli,
    taxCents,
    totalCents: subtotalCents - discountCents + taxCents,
  };
}

/** Staff agreed to the total on their screen. Never take a different one. */
export function assertAgreedTotal(expected: unknown, totalCents: number, nothing: string): void {
  if (Number(expected) === totalCents) return;
  throw new CrmError(409, 'total_changed', `The total is now $${(totalCents / 100).toFixed(2)}. ${nothing} Refresh the page and try again.`);
}
