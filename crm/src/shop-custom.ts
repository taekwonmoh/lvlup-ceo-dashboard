/**
 * Custom uniforms and belts in the Pro Shop: one price list, and what one order costs.
 *
 * The prices are rows an owner can change (shop_custom_prices). A page sends only which choices
 * were picked. The price, the words on the order, and the tax are worked out here, so an old or
 * altered page cannot set its own price.
 *
 * One order is a row in shop_custom_orders. Its id takes the place of a shop item's id on the
 * sale, so the register, the payment, Orders, the receipt, and a refund treat it like any other
 * item. It has no stock: after it is paid it goes on Orders as "Needs ordering".
 *
 *   GET  /v1/pro-shop/custom           the price list, for the register
 *   POST /v1/pro-shop/custom           { locationId, product, choices } → one item for the cart
 *   POST /v1/pro-shop/custom/prices    { product, part, code, priceCents, active }  owner only
 *
 * The family's own page is shop-custom-pay.ts. Off until crm_feature_flags.shop_custom_orders is on.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { holdsCardNumber } from './card-guard.ts';
import { isLvlupSchool } from './class-access.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { isOwner } from './owner-rules.ts';
import type { Sql, SqlPool } from './query.ts';

export type Product = 'uniform' | 'belt';
export type PriceRow = {
  product: Product; part: string; code: string; label: string; detail: string; priceCents: number;
  sizes: string[] | null; white: boolean; active: boolean;
};
/** One line of an order in words. `cents` is there when the choice has a price of its own. */
export type Detail = { label: string; value: string; cents?: number };
export type Priced = { product: Product; choices: Record<string, string>; details: Detail[]; name: string; variant: string; priceCents: number };
export type CustomOrder = Priced & { id: string; locationId: string };

export const customOn = (db: Sql) => featureOn(db, 'shop_custom_orders');
export const NO_RETURNS = 'This is made just for you, so it cannot be returned or exchanged.';
/** How long it takes, as on the website. */
export const WAIT: Record<Product, string> = { uniform: '2 to 4 weeks', belt: '1 to 2 weeks' };

const bad = (code: string, message: string) => new CrmError(400, code, message);

export async function readPrices(db: Sql): Promise<PriceRow[]> {
  return (await db.query(
    `select product, part, code, label, detail, price_cents, sizes, white, active from shop_custom_prices order by product desc, part, sort_order, code`)).rows
    .map(row => ({
      product: row.product, part: String(row.part), code: String(row.code), label: String(row.label), detail: String(row.detail || ''),
      priceCents: Number(row.price_cents), sizes: row.sizes as string[] | null, white: row.white === true, active: row.active === true,
    }));
}

/** What a page draws the form from. Choices that are turned off are left out. */
export async function customOptions(db: Sql) {
  return { parts: (await readPrices(db)).filter(row => row.active), wait: WAIT, noReturns: NO_RETURNS };
}

const TEXTS = { name: 60, motto: 200, ataNumber: 40, champion: 600, beltSize: 40 };
const LINK = /(tel|sms):|https?:/i;

function words(raw: unknown, field: keyof typeof TEXTS, what: string): string {
  const text = String(raw ?? '').replace(/[ \t]+/g, ' ').trim();
  if (text.length > TEXTS[field]) throw bad('too_long', `${what} is too long. Use ${TEXTS[field]} letters or fewer.`);
  if (LINK.test(text)) throw bad('bad_text', `Take the link out of ${what.toLowerCase()}.`);
  if (holdsCardNumber(text)) throw bad('card_not_allowed', 'That looks like a card number. Take it out, or put commas between the years. Nothing was charged.');
  return text;
}

/** One order from the choices alone. Anything else the page sent, such as a price, is not read. */
export function priceCustom(list: PriceRow[], product: unknown, raw: unknown): Priced {
  if (product !== 'uniform' && product !== 'belt') throw bad('bad_product', 'Choose a uniform or a belt.');
  const picked = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const choices: Record<string, string> = {};
  const pick = (part: string, ask: string, fallback = ''): PriceRow => {
    const code = String(picked[part] ?? '') || fallback;
    if (!code) throw bad('choose_' + part, ask);
    const row = list.find(entry => entry.product === product && entry.part === part && entry.code === code);
    if (!row?.active) throw new CrmError(409, 'not_offered', `${row?.label || 'That choice'} is not offered any more. Refresh the page and choose again. Nothing was charged.`);
    choices[part] = code;
    return row;
  };
  const text = (field: keyof typeof TEXTS, what: string) => {
    const value = words(picked[field], field, what);
    if (value) choices[field] = value;
    return value;
  };
  const priced = (label: string, row: PriceRow): Detail => ({ label, value: row.label, cents: row.priceCents });
  const details: Detail[] = [];
  let priceCents: number;
  let variant: string;

  if (product === 'uniform') {
    const style = pick('style', 'Choose a uniform style.');
    const size = String(picked.size ?? '');
    if (!size) throw bad('choose_size', 'Choose a size.');
    if (!(style.sizes || []).includes(size)) throw bad('bad_size', `${style.label} does not come in size ${size.slice(0, 10)}. Choose the size again.`);
    choices.size = size;
    details.push(priced('Uniform', style), { label: 'Size', value: size });
    if (style.white) {
      const collar = pick('collar', '', 'none');
      details.push({ label: 'Collar', value: collar.code === 'none' ? collar.label : `${collar.label} (${collar.detail})`, cents: collar.priceCents });
      priceCents = style.priceCents + collar.priceCents;
    } else {
      priceCents = style.priceCents;
    }
    const lettering = pick('lettering', '', 'standard');
    details.push(priced('Back lettering', lettering));
    if (lettering.code !== 'standard') {
      const champion = text('champion', 'The champion details');
      if (!champion) throw bad('champion_details', 'For champion lettering, type the title, the year, and the events.');
      details.push({ label: 'Champion details', value: champion });
    }
    const patch = pick('patch', '', 'none');
    details.push(priced('Patches', patch));
    priceCents += lettering.priceCents + patch.priceCents;
    variant = `${style.label}, size ${size}`;
  } else {
    const belt = pick('base', '', 'belt');
    const size = text('beltSize', 'The belt size');
    if (!size) throw bad('choose_size', 'Type the belt size.');
    const thread = pick('thread', 'Choose a thread color.');
    const rank = pick('rank', '', 'none');
    details.push(priced('Belt', belt), { label: 'Size', value: size }, { label: 'Thread color', value: thread.label, cents: thread.priceCents },
      { label: 'Rank patch', value: rank.label, cents: rank.priceCents });
    priceCents = belt.priceCents + thread.priceCents + rank.priceCents;
    variant = `Size ${size}, ${thread.label.toLowerCase()} thread`;
  }
  const name = text('name', 'The name');
  details.push({ label: 'Name', value: name || 'No name' });
  if (product === 'belt') {
    const motto = text('motto', 'The motto');
    if (motto) details.push({ label: 'Motto', value: motto });
  }
  const ata = text('ataNumber', 'The ATA number');
  if (ata) details.push({ label: 'ATA number', value: ata });
  return { product, choices, details, name: product === 'uniform' ? 'Custom uniform' : 'Custom belt', variant: variant.slice(0, 80), priceCents };
}

/** "Collar: Legacy Team (Red)", for a receipt or an email. */
export const detailText = (row: Detail) => `${row.label}: ${row.value.replace(/\s+/g, ' ')}`;

/** The money for each of these custom orders: what was paid, and what went back by a refund, a void, the bank, or a dispute. One with no payment is not here. */
export async function customMoney(db: Pick<Sql, 'query'>, ids: string[]): Promise<Map<string, { backCents: number; all: boolean }>> {
  if (!ids.length) return new Map();
  const rows = (await db.query(
    `select ref_id, sum(total_cents) filter (where entry_type = 'payment')::int as paid, coalesce(-sum(total_cents) filter (where entry_type <> 'payment'), 0)::int as back
       from manual_payments where ref_id = any($1::text[]) and status = 'paid' group by ref_id`, [ids])).rows;
  return new Map(rows.filter(row => Number(row.paid) > 0).map(row => [String(row.ref_id), { backCents: Number(row.back), all: Number(row.back) >= Number(row.paid) }]));
}

export type NewCustom = { id?: string; priced: Priced; locationId: string; memberId?: string | null; familyId?: string | null; saleKey?: string | null; createdBy: string | null };

export async function saveCustom(db: Sql, input: NewCustom): Promise<string> {
  const { priced } = input;
  return String((await db.query(
    `insert into shop_custom_orders (location_id, member_id, family_id, product, choices, details, item_name, variant, price_cents, sale_key, created_by, id)
     values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11, coalesce($12::uuid, gen_random_uuid())) returning id::text as id`,
    [input.locationId, input.memberId || null, input.familyId || null, priced.product, JSON.stringify(priced.choices), JSON.stringify(priced.details),
      priced.name, priced.variant, priced.priceCents, input.saleKey || null, input.createdBy, input.id || null])).rows[0].id);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The custom orders among these ids. Empty while migration 264 is not in the database, and safe inside a transaction. */
export async function loadCustoms(db: Pick<Sql, 'query'>, ids: unknown[], by: 'id' | 'desk_line_id' = 'id'): Promise<Map<string, CustomOrder>> {
  const asked = [...new Set(ids.map(String).filter(id => UUID.test(id)))];
  const found = new Map<string, CustomOrder>();
  if (!asked.length || !(await db.query(`select to_regclass('public.shop_custom_orders') is not null as here`, [])).rows[0]?.here) return found;
  const rows = (await db.query(
    `select id::text as id, desk_line_id::text as desk_line_id, location_id, product, choices, details, item_name, variant, price_cents
       from shop_custom_orders where ${by} = any($1::uuid[])`, [asked])).rows;
  for (const row of rows) {
    found.set(String(row[by]), {
      id: String(row.id), locationId: String(row.location_id), product: row.product, choices: row.choices, details: row.details,
      name: String(row.item_name), variant: String(row.variant || ''), priceCents: Number(row.price_cents),
    });
  }
  return found;
}

/** What custom items in a cart cost today. A price that moved since it was added is said, never charged. */
export async function customPrices(db: Sql, ids: string[]): Promise<Map<string, number>> {
  const orders = await loadCustoms(db, ids);
  const list = orders.size ? await readPrices(db) : [];
  return new Map([...orders].map(([id, order]) => {
    const now = priceCustom(list, order.product, order.choices).priceCents;
    if (now !== order.priceCents) {
      throw new CrmError(409, 'price_changed', `The price of the ${order.name.toLowerCase()} is now $${(now / 100).toFixed(2)}. Remove it and add it again. Nothing was charged.`);
    }
    return [id, now];
  }));
}

export function assertCustomSchool(locationId: string): void {
  if (!isLvlupSchool(locationId)) throw bad('bad_location', 'Custom uniforms and belts are for the LVLUP schools.');
}

export const customOff = () => new CrmError(409, 'custom_off', 'Custom uniforms and belts are not on yet. Nothing was saved.');

export function isCustomPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'pro-shop' || parts[2] !== 'custom') return false;
  return parts.length === 3 ? method === 'GET' || method === 'POST' : parts.length === 4 && parts[3] === 'prices' && method === 'POST';
}

/** The register's side. The caller already checked that this login works the shop. */
export async function handleCustom(input: { method: string; parts: string[]; actor: Actor; body: Record<string, unknown>; pool: SqlPool }): Promise<{ status: number; body: unknown }> {
  const { method, parts, actor, body, pool } = input;
  const on = await customOn(pool);
  if (method === 'GET') {
    if (!on) return { status: 200, body: { on: false } };
    const mayPrice = isOwner(actor);
    // An owner also sees what is turned off, to turn it on again.
    const options = await customOptions(pool);
    return { status: 200, body: { on, mayPrice, ...options, ...(mayPrice ? { list: await readPrices(pool) } : {}) } };
  }
  if (!on) throw customOff();
  if (parts[3] === 'prices') return { status: 200, body: await savePrice(pool, actor, body) };
  const locationId = String(body.locationId || '');
  assertCustomSchool(locationId);
  if (!canSeeLocation(actor, locationId)) throw new CrmError(403, 'forbidden', 'That school is outside your access.');
  const priced = priceCustom(await readPrices(pool), body.product, body.choices);
  const id = await saveCustom(pool, { priced, locationId, createdBy: actor.email || null });
  return { status: 201, body: { item: { id, name: priced.name, variant: priced.variant, priceCents: priced.priceCents, details: priced.details } } };
}

async function savePrice(pool: SqlPool, actor: Actor, body: Record<string, unknown>) {
  if (!isOwner(actor)) throw new CrmError(403, 'owner_only', 'Only an owner can change these prices. Nothing was saved.');
  const priceCents = body.priceCents;
  if (typeof priceCents !== 'number' || !Number.isInteger(priceCents) || priceCents < 0 || priceCents > 200000) throw bad('bad_price', 'Enter a price from $0 to $2,000. Nothing was saved.');
  if (typeof body.active !== 'boolean') throw bad('bad_active', 'Say if this is offered. Nothing was saved.');
  const key = [String(body.product || ''), String(body.part || ''), String(body.code || '')];
  // These are what an order has when nothing is picked, so they cannot be turned off.
  if (!body.active && (['none', 'standard'].includes(key[2]) || key[1] === 'base')) throw bad('always_on', 'This one is always offered. Nothing was saved.');
  const saved = await pool.query(
    `with old as (select price_cents, active from shop_custom_prices where product = $1 and part = $2 and code = $3 for update),
          new as (update shop_custom_prices set price_cents = $4, active = $5, updated_by = $6, updated_at = now()
                   where product = $1 and part = $2 and code = $3 returning 1)
     insert into audit_log (actor_email, action, entity_type, detail)
     select $6, 'shop_custom_price', 'shop_custom_price', jsonb_build_object('choice', $7::text, 'from', old.price_cents, 'to', $4::int, 'wasOn', old.active, 'on', $5::boolean) from old, new
     returning 1`, [...key, priceCents, body.active, actor.email || null, key.join(':')]);
  if (!saved.rowCount) throw new CrmError(404, 'not_found', 'That choice is not on the price list. Refresh the page.');
  return { saved: true, ...(await customOptions(pool)), list: await readPrices(pool) };
}
