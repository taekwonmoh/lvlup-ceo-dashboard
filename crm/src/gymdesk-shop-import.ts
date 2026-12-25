/**
 * GymDesk storefront importer for the Pro Shop catalog.
 *
 * The LVLUP store is PUBLIC and server-rendered at
 * https://lvlupwaunakee.gymdesk.com/shop. Each category page (shop?category=<id>)
 * is a grid of product cards: an <a href="product/<slug>/<id>"> wrapping a name
 * heading, a $price, and a product <img>. This module PARSES that HTML and UPSERTS
 * it into pro_shop_items, keyed on the GymDesk product id so a re-run never dupes.
 *
 * parseShopCategory(html) is pure and network-free (tests feed it the fixtures in
 * crm/fixtures/gymdesk-shop-*.html). importShopCatalog(pool, {...}) runs the upsert
 * over already-fetched HTML. A dev entry (fetchShopCatalog) can pull the live store,
 * but nothing here is required by the tests and NOTHING here charges a card, takes
 * a phone number, or enables delivery.
 */
import type { SqlPool } from './query.ts';

/** The 7 member-facing storefront categories, in nav order (the member shop mock). */
export const MEMBER_CATEGORIES = [
  'Uniforms',
  'Apparel',
  'Weapons',
  'Training & Sparring',
  'Gear Bags',
  'Accessories & Gifts',
  'Gift Cards',
] as const;
export type MemberCategory = (typeof MEMBER_CATEGORIES)[number];

/**
 * GymDesk's 6 store categories -> a member category. GymDesk lumps safety gear and
 * gear bags together (41169); the importer splits gear bags out by name. Gift cards
 * are not a GymDesk category at all — they are detected by name (see refineMemberCategory).
 */
export const GYMDESK_CATEGORY_MAP: Record<string, MemberCategory> = {
  '41170': 'Uniforms',
  '104075': 'Apparel',
  '41171': 'Weapons',
  '104088': 'Training & Sparring',
  '41169': 'Training & Sparring', // Safety Gear And Gear Bags
  '104062': 'Accessories & Gifts',
};

/** The default store base + the category ids the live importer sweeps. */
export const DEFAULT_SHOP_BASE = 'https://lvlupwaunakee.gymdesk.com';
export const DEFAULT_SHOP_CATEGORIES: string[] = Object.keys(GYMDESK_CATEGORY_MAP);

export type ParsedProduct = {
  gymdeskId: string;
  name: string;
  priceCents: number;
  photoUrl: string | null;
  category: MemberCategory;
};

export type ParseResult = {
  products: ParsedProduct[];
  rejected: Array<{ reason: string; snippet: string }>;
};

/**
 * Narrow a GymDesk category to a member category using the product name:
 *   - a gift card / gift certificate => Gift Cards (whatever GymDesk category it sits in)
 *   - a bag => Gear Bags (GymDesk files these under "Safety Gear And Gear Bags")
 *   - otherwise the base category the GymDesk category id maps to.
 * Falls back to Accessories & Gifts when nothing else is known.
 */
export function refineMemberCategory(base: MemberCategory | null, name: string): MemberCategory {
  const n = String(name || '').toLowerCase();
  if (/gift\s*(?:card|certificate|cert)\b/.test(n)) return 'Gift Cards';
  if (/\bbag\b/.test(n)) return 'Gear Bags';
  return base ?? 'Accessories & Gifts';
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/gi, '&')
    .replace(/&#38;/g, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/** A store image that is the blank placeholder => the product has no photo. */
function isBlankImage(src: string): boolean {
  return /\/images\/blank\.gif(\?|$)/i.test(src) || /\bblank\.gif(\?|$)/i.test(src);
}

const PRODUCT_ANCHOR = /<a\b[^>]*\bhref=["']product\/[^"'\/]+\/(\d{1,18})["'][^>]*>/gi;

/**
 * Parse one GymDesk category page into products. Tolerant like the CSV parsers:
 * a card missing a name or a price is pushed to `rejected` rather than throwing.
 * `opts.category` is the base member category for the page (from GYMDESK_CATEGORY_MAP);
 * each product's final category is refined from its name.
 */
export function parseShopCategory(html: string, opts?: { category?: MemberCategory | null }): ParseResult {
  const text = String(html || '');
  const base = opts?.category ?? null;
  const products: ParsedProduct[] = [];
  const rejected: Array<{ reason: string; snippet: string }> = [];
  const seen = new Set<string>();

  // Collect each product anchor and the HTML window up to the next product anchor,
  // so a card's name/price/img are scoped to that card.
  PRODUCT_ANCHOR.lastIndex = 0;
  const anchors: Array<{ id: string; start: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = PRODUCT_ANCHOR.exec(text)) !== null) {
    anchors.push({ id: m[1], start: m.index });
  }

  for (let i = 0; i < anchors.length; i++) {
    const { id, start } = anchors[i];
    const end = i + 1 < anchors.length ? anchors[i + 1].start : text.length;
    const chunk = text.slice(start, end);

    if (seen.has(id)) continue; // keep the first card for a repeated product id

    const imgMatch = chunk.match(/<img\b[^>]*\bsrc=["']([^"']+)["']/i);
    const src = imgMatch ? imgMatch[1].trim() : '';
    const photoUrl = src && !isBlankImage(src) ? src : null;

    let name = '';
    const heading = chunk.match(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i);
    if (heading) name = stripTags(heading[1]);
    if (!name && imgMatch) {
      const alt = chunk.match(/<img\b[^>]*\balt=["']([^"']+)["']/i);
      if (alt) name = decodeEntities(alt[1]).trim();
    }

    const priceMatch = chunk.match(/\$\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/);
    const priceCents = priceMatch ? Math.round(Number(priceMatch[1].replace(/,/g, '')) * 100) : NaN;

    if (!name) {
      rejected.push({ reason: 'no_name', snippet: id });
      continue;
    }
    if (!Number.isFinite(priceCents) || priceCents < 0) {
      rejected.push({ reason: 'no_price', snippet: name });
      continue;
    }

    seen.add(id);
    products.push({
      gymdeskId: id,
      name,
      priceCents,
      photoUrl,
      category: refineMemberCategory(base, name),
    });
  }

  return { products, rejected };
}

/** LVLUP vs Go Ninja vs shared, guessed from the product name (defaults shared). */
function brandFromName(name: string): 'lvlup' | 'goninja' | 'shared' {
  const n = name.toLowerCase();
  if (/go\s*ninja|goninja/.test(n)) return 'goninja';
  if (/lvlup|lvl\s*up/.test(n)) return 'lvlup';
  return 'shared';
}

/** Stable, pattern-safe SKU for an imported item: gd-<gymdesk product id>. */
export function importSku(gymdeskId: string): string {
  return 'gd-' + gymdeskId;
}

export type ShopImportCategoryInput = {
  gymdeskCategoryId: string;
  html: string;
  /** Override the base member category; defaults to GYMDESK_CATEGORY_MAP[gymdeskCategoryId]. */
  category?: MemberCategory | null;
};

export type ShopImportSummary = {
  upserted: number;
  inserted: number;
  updated: number;
  /** Already in the catalog and left as staff have it. */
  kept: number;
  rejected: number;
  deactivated: number;
  byCategory: Record<string, number>;
};

const INSERT_SQL = `
  insert into pro_shop_items
    (sku, name, brand, category, description, price_cents, fulfillment_modes, photo_url, gymdesk_product_id, sort_order, active)
  values ($1,$2,$3,$4,$5,$6,$7::text[],$8,$9,$10,true)
  on conflict (gymdesk_product_id) where gymdesk_product_id is not null`;

const ADD_SQL = INSERT_SQL + `
  do nothing
  returning true as inserted
`;

const OVERWRITE_SQL = INSERT_SQL + `
  do update set
    name = excluded.name,
    brand = excluded.brand,
    category = excluded.category,
    description = excluded.description,
    price_cents = excluded.price_cents,
    photo_url = excluded.photo_url,
    sort_order = excluded.sort_order,
    active = true
  returning (xmax = 0) as inserted
`;

/**
 * Add already-fetched category HTML to pro_shop_items, keyed on gymdesk_product_id
 * (idempotent — re-running produces no duplicate). A product already here keeps the
 * name, price, photo, and hidden mark staff gave it, unless `overwrite` is set. Never
 * deletes. When markMissingInactive is set, imported items (non-null gymdesk id)
 * that were NOT in this run are flagged inactive so the storefront drops them.
 * Hand-entered items (null gymdesk id) and the 014 samples are never touched.
 * This writes catalog rows only; it never charges and never takes a card/phone.
 */
export async function importShopCatalog(
  pool: SqlPool,
  input: { categories: ShopImportCategoryInput[]; markMissingInactive?: boolean; overwrite?: boolean },
): Promise<ShopImportSummary> {
  const categories = input.categories || [];
  const summary: ShopImportSummary = {
    upserted: 0,
    inserted: 0,
    updated: 0,
    kept: 0,
    rejected: 0,
    deactivated: 0,
    byCategory: {},
  };
  const seenIds: string[] = [];
  let sortOrder = 0;

  for (const cat of categories) {
    const base = cat.category ?? GYMDESK_CATEGORY_MAP[cat.gymdeskCategoryId] ?? null;
    const parsed = parseShopCategory(cat.html, { category: base });
    summary.rejected += parsed.rejected.length;
    for (const p of parsed.products) {
      const row = await pool.query(input.overwrite ? OVERWRITE_SQL : ADD_SQL, [
        importSku(p.gymdeskId),
        p.name.slice(0, 80),
        brandFromName(p.name),
        p.category,
        p.name.slice(0, 400),
        p.priceCents,
        ['studio_pickup'],
        p.photoUrl,
        p.gymdeskId,
        sortOrder++,
      ]);
      seenIds.push(p.gymdeskId);
      if (!row.rows[0]) {
        summary.kept++;
        continue;
      }
      const inserted = !!row.rows[0].inserted;
      summary.upserted++;
      if (inserted) summary.inserted++;
      else summary.updated++;
      summary.byCategory[p.category] = (summary.byCategory[p.category] || 0) + 1;
    }
  }

  if (input.markMissingInactive && seenIds.length) {
    const res = await pool.query(
      `update pro_shop_items
         set active = false
       where gymdesk_product_id is not null
         and gymdesk_product_id <> all($1::text[])
         and active = true`,
      [seenIds],
    );
    summary.deactivated = res.rowCount || 0;
  }

  return summary;
}

/** The live category URL (dev seeding only). */
export function shopCategoryUrl(gymdeskCategoryId: string, storeBase = DEFAULT_SHOP_BASE): string {
  return `${storeBase.replace(/\/$/, '')}/shop?category=${encodeURIComponent(gymdeskCategoryId)}`;
}

/**
 * Dev-only: fetch the live public store and import it. NOT used by tests (no
 * network in tests). Pass fetchImpl to inject a client; defaults to globalThis.fetch.
 * Reading a public catalog never charges or moves money.
 */
export async function fetchShopCatalog(
  pool: SqlPool,
  opts: {
    gymdeskCategoryIds?: string[];
    storeBase?: string;
    fetchImpl?: (url: string) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;
    markMissingInactive?: boolean;
    overwrite?: boolean;
  } = {},
): Promise<ShopImportSummary> {
  const ids = opts.gymdeskCategoryIds && opts.gymdeskCategoryIds.length ? opts.gymdeskCategoryIds : DEFAULT_SHOP_CATEGORIES;
  const doFetch = opts.fetchImpl || ((url: string) => (globalThis as { fetch: typeof fetch }).fetch(url));
  const categories: ShopImportCategoryInput[] = [];
  for (const id of ids) {
    const res = await doFetch(shopCategoryUrl(id, opts.storeBase));
    if (!res.ok) throw new Error(`gymdesk shop fetch failed: ${id} (${res.status})`);
    categories.push({ gymdeskCategoryId: id, html: await res.text() });
  }
  return importShopCatalog(pool, { categories, markMissingInactive: opts.markMissingInactive, overwrite: opts.overwrite });
}
