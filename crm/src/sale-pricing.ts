/**
 * What a register sale costs. The browser says which items, how many, and which promo
 * code. The price of a shop item, the discount, and the sales tax are worked out here,
 * so an old or altered page cannot change them.
 *
 * With `discounts` (only passed while crm_feature_flags.shop_discounts is on) the discount
 * rules of shop-discount-store.ts take the place of the old promo codes: one discount for
 * each line, picked by staff or found by the typed code. Without it this file works exactly
 * as before and never reads a discount table.
 *
 * Nothing here charges a card or writes to the database.
 */
import { isAppSale } from './app-sale.ts';
import type { Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import type { Queryable } from './payment-link.ts';
import { spreadTaxAndFee, splitCents } from './payments-ledger.ts';
import type { Sql, SqlPool } from './query.ts';
import { customPrices } from './shop-custom.ts';
import { featureOn } from './feature-flags.ts';
import type { SaleRecord, StockEntry } from './shop-discount-store.ts';
import { discountedTotals, stockNotNamed, type LineDiscount, type UseLine } from './shop-discounts.ts';
import { normalizePromoCode, promoDiscountCents, requirePromo } from './shop-promos.ts';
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
  /** With discount rules, a line also says what came off it (`offCents`) and why (`discount`). */
  lines: Array<T & { taxCents: number; feeCents: number; offCents?: number; discount?: LineDiscount | null }>;
  subtotalCents: number;
  discountCents: number;
  promoCode: string | null;
  /** After the discount, before tax. */
  priceCents: number;
  taxRateMilli: number;
  taxCents: number;
  totalCents: number;
  /** Only with discount rules: one row for each discounted line, ready to be written down. */
  uses?: UseLine[];
};

/**
 * shop-discount-store.ts is loaded when a sale asks for it, never at the top of this file. It imports
 * pro-shop.ts, which reaches the Sales tab and the card path, and those import this file.
 */
const store = () => import('./shop-discount-store.ts');

/** The switch for the discount rules. The same question shop-discount-store.ts asks. */
export const saleDiscountsOn = (db: Queryable) => featureOn(db as unknown as Sql, 'shop_discounts');

/** A typed code, as the rules store it. */
const cleanCode = (raw: unknown) => String(raw == null ? '' : raw).trim().toUpperCase().slice(0, 24);

/**
 * The items the register saved for this sale number, with its school and buyer. Null when there are none.
 * Null too for an order a family paid in the members app: its items are never the base of a register discount.
 */
export async function savedSale(db: Queryable, saleKey: string): Promise<{ locationId: string; buyerName: string; lines: StockEntry[] } | null> {
  if (isAppSale(saleKey)) return null;
  const row = (await db.query(`select location_id, buyer_name, lines from pro_shop_sale_stock where sale_key = $1`, [saleKey])).rows[0];
  return row ? { locationId: String(row.location_id), buyerName: String(row.buyer_name || ''), lines: row.lines as StockEntry[] } : null;
}

/** Hold the discounts of a sale right before its card is charged. See holdDiscounts. */
export async function holdSaleDiscounts(db: Queryable, record: SaleRecord): Promise<void> {
  await (await store()).holdDiscounts(db as unknown as SqlPool, record);
}

/** After the card answered. See settleDiscounts. */
export async function settleSaleDiscounts(db: Queryable, saleKey: string, to: 'done' | 'void', why?: string): Promise<void> {
  await (await store()).settleDiscounts(db as unknown as Sql, saleKey, to, why);
}

/** Cash and check: the discounts are written with the money, in the caller's transaction. See recordApplied. */
export async function recordSaleDiscounts(client: Sql, record: SaleRecord): Promise<void> {
  await (await store()).recordApplied(client, record);
}

/** What the discount rules need to know about a sale. Passed only while shop_discounts is on. */
export type SaleDiscounts = {
  actor: Actor | null;
  memberId?: string | null;
  /** The page's `discounts` list, as sent. */
  asks?: unknown;
  saleKey?: string | null;
  /** The sale's saved stock list. Null for a price that writes nothing. */
  stock?: StockEntry[] | null;
  /** The page's `lineItems`, as sent: the size and the place in the stock list are read from them. */
  rawLines?: unknown;
};

/** The size and the place in the stock list of each line, from what the page sent. Never a price. */
export function lineExtras(raw: unknown, count: number): Array<{ variant: string; stockLine: number | null }> {
  const sent = Array.isArray(raw) ? raw : [];
  return Array.from({ length: count }, (_, index) => {
    const line = (sent[index] && typeof sent[index] === 'object' ? sent[index] : {}) as Record<string, unknown>;
    const stockLine = line.stockLine == null || line.stockLine === '' ? null : Number(line.stockLine);
    return { variant: String(line.variant ?? '').replace(/\s+/g, ' ').trim().slice(0, 80), stockLine };
  });
}

/**
 * A sale with a discount: every piece in its stock list has to be on the bill. The stock list is what
 * leaves the shelf, so an entry that no priced line names would go out with no payment and no record.
 * The free sale asks the same of its own lines. An item priced $0.00 in the catalog needs no line.
 *
 * Asked right before the money moves, with the stock list read again: a held discount record keeps the
 * list as it is from then on. `forUpdate` locks the row inside the caller's transaction.
 */
export async function assertStockOnBill(
  db: Queryable, saleKey: string, lines: Array<{ kind?: string; refId?: string | null; description?: string | null; qty: number }>, rawLines: unknown,
  nothing: string, forUpdate = false,
): Promise<void> {
  const row = (await db.query(`select lines from pro_shop_sale_stock where sale_key = $1${forUpdate ? ' for update' : ''}`, [saleKey])).rows[0];
  const stock = (row?.lines || []) as StockEntry[];
  if (!stock.length) return;
  const ids = [...new Set(stock.map(entry => String(entry.itemId || '').toLowerCase()).filter(id => /^[0-9a-f-]{36}$/.test(id)))];
  const items = new Map<string, { sku: string | null; priceCents: number }>();
  if (ids.length) {
    for (const item of (await db.query(`select id::text as id, sku, price_cents from pro_shop_items where id = any($1::uuid[])`, [ids])).rows) {
      items.set(String(item.id).toLowerCase(), { sku: item.sku ? String(item.sku) : null, priceCents: Number(item.price_cents) });
    }
  }
  const extras = lineExtras(rawLines, lines.length);
  const missing = stockNotNamed(stock, lines.map((line, index) => ({ ...line, stockLine: extras[index].stockLine })), items);
  if (missing.length) {
    throw new CrmError(409, 'sale_changed', `The items in this sale changed. Refresh the page and try again. ${nothing}`);
  }
}

/** True when the page asked for a discount: one picked on a line, or a typed code. */
export function asksForDiscount(body: { discounts?: unknown; promoCode?: unknown }): boolean {
  return (Array.isArray(body.discounts) && body.discounts.length > 0) || !!cleanCode(body.promoCode);
}

/** The record of a priced sale's discounts, for holdDiscounts, recordApplied and recordFreeSale. */
export function discountRecord(sale: PricedSale<unknown>, about: Omit<SaleRecord, 'priced' | 'uses'>): SaleRecord {
  const { subtotalCents, discountCents, priceCents, taxCents, totalCents, taxRateMilli } = sale;
  return { ...about, priced: { subtotalCents, discountCents, priceCents, taxCents, totalCents, taxRateMilli }, uses: sale.uses || [] };
}

/** Shop items take the price in the catalog. A misc charge or event keeps the typed amount. */
async function catalogPrices<T extends SaleLine>(db: Queryable, lines: T[]): Promise<T[]> {
  const refs = [...new Set(lines.filter(line => line.kind === 'item' && line.refId).map(line => String(line.refId)))];
  if (!refs.length) return lines;
  const rows = (await db.query(
    `select id::text as id, sku, price_cents from pro_shop_items where sku = any($1::text[]) or id::text = any($1::text[])`,
    [refs],
  )).rows;
  // A custom uniform or belt is not in the catalog. Its price comes from the price list.
  const missing = refs.filter(ref => !rows.some(row => row.sku === ref || row.id === ref));
  const custom = missing.length ? await customPrices(db as unknown as Sql, missing) : new Map<string, number>();
  return lines.map(line => {
    if (line.kind !== 'item' || !line.refId) return line;
    const item = rows.find(row => row.sku === line.refId || row.id === line.refId)
      || (custom.has(String(line.refId)) ? { price_cents: custom.get(String(line.refId)) } : null);
    if (!item) {
      throw new CrmError(409, 'item_not_found', `${line.description || 'An item'} is no longer in the shop. Refresh the page and try again.`);
    }
    const amountCents = Number(item.price_cents);
    return { ...line, amountCents, lineTotalCents: amountCents * line.qty };
  });
}

export async function priceSale<T extends SaleLine>(db: Queryable, input: {
  lines: T[];
  locationId: string;
  promoCode?: unknown;
  on: string;
  now?: Date;
  discounts?: SaleDiscounts;
}): Promise<PricedSale<T>> {
  let lines = await catalogPrices(db, input.lines);
  if (input.discounts) {
    // The discount rules. The old promo table is not read.
    const about = input.discounts;
    const extras = lineExtras(about.rawLines, lines.length);
    const applied = await (await store()).applyDiscounts(db as unknown as Sql, {
      lines: lines.map((line, index) => ({ ...line, ...extras[index] })), locationId: input.locationId, on: input.on, actor: about.actor,
      memberId: about.memberId || null, asks: about.asks, code: input.promoCode, saleKey: about.saleKey || null, stock: about.stock ?? null,
    });
    const taxRate = lines.some(line => line.taxable) ? await shopTaxMilli(db as unknown as Sql, input.locationId, input.on) : 0;
    const totals = discountedTotals(lines, applied.map(row => row.offCents), taxRate);
    return {
      ...totals,
      lines: totals.lines.map((line, index) => ({ ...line, discount: applied[index].discount })),
      promoCode: cleanCode(input.promoCode) || null,
      uses: applied.flatMap(row => (row.use ? [row.use] : [])),
    };
  }
  const subtotalCents = lines.reduce((sum, line) => sum + line.lineTotalCents, 0);
  const code = normalizePromoCode(input.promoCode).slice(0, 24);
  let discountCents = 0;
  if (code) {
    const promo = await requirePromo(db as unknown as Sql, code, input.locationId, input.now);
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
