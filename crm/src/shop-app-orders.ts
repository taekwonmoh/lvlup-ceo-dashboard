/**
 * A family orders Pro Shop gear in the members app, pays with its default saved method, and picks it up at the school.
 *
 *   GET  /v1/family/shop-orders               on or off, who can be ordered for, what each school has, and the family's orders
 *   POST /v1/family/shop-orders/quote         { memberId, lines: [{ itemId, qty }] } → every line, the sales tax, the total, and the method that pays
 *   POST /v1/family/shop-orders/pay           the same, with what the family read, key, expectedTotalCents, and methodId
 *   GET  /v1/family/shop-orders/orders/:key   what happened to that payment
 *   GET  /v1/pro-shop/app-orders?memberId=    staff: a student's paid lines from the app that are still to hand over
 *
 * Off at every school until an owner turns on locations.app_shop_orders_on. While it is off the list answers
 * `on: false` and nothing is priced, charged, or written.
 *
 * It is a shop sale like one at the register: sales tax, no card fee, the same payment records, the same
 * receipt email, and lines on Orders. The price, the tax, and the total are worked out here from the catalog.
 * The total and the method the family saw are sent back, and a different one is shown again instead of
 * charged. Only the default saved method is charged, and no card number or card token is taken here.
 * `key` is one press of Pay: the same key never charges twice, and an answer nobody knows is "being checked",
 * never paid and never tried again. A piece on the school's shelf is held before the card is charged. Where
 * two parents pay separately, each one uses only their own method and sees only what they ordered.
 */
import { createHash } from 'node:crypto';
import { APP_SALE } from './app-sale.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { hasOwnMerchantLogin } from './authorize.ts';
import { merchantAccountFor } from './billing.ts';
import { chargeStoredProfile, type CollectEnv, type CollectResult } from './billing-collect.ts';
import { DEFAULT_PROCESSING_FEE, type PayMethod } from './billing-rules.ts';
import { findCardPayload, holdsCardNumber } from './card-guard.ts';
import { assertSchoolNotPaused } from './charge-ledger.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import type { CheckoutDeps } from './event-checkout.ts';
import { loadHouseholdMembers, memberIsLinked, type FamilyMember } from './family-booking.ts';
import { sqlClaimStore, type ClaimStore } from './gateway-claim.ts';
import { assertCanCarry, borrowedMethod, savedAtLabel } from './goninja-card.ts';
import { assertFamilyRate, guardianFamilies } from './member-payment-methods.ts';
import { loadMoneyTaken } from './money-back.ts';
import { boughtBy, mayShowBought, payerOf, payersOf, walletOf, type PayerScope } from './payer-scope.ts';
import type { Queryable } from './payment-link.ts';
import { methodsFor } from './payment-method-service.ts';
import { CLAIM_COLUMNS, paymentFromClaim, recordGatewayPayment, type GatewayPayment } from './payments-ledger.ts';
import { freeSql } from './pos-fulfillment.ts';
import { savedMethodLabel } from './pos-method.ts';
import { isSampleItem, isStaffOnlyCatalogItem } from './pro-shop.ts';
import { FRESH, isUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { priceSale } from './sale-pricing.ts';
import { emailSaleReceipt, savedReceipt, type ReceiptStatus } from './sale-receipt.ts';
import { schoolSender } from './school-senders.ts';
import { freeUniform } from './shop-custom-pay.ts';
import { finishPaidSale } from './shop-sales.ts';
import { lockStock, missingSchema } from './shop-stock.ts';
import { shopTaxMilli } from './tax.ts';

export type AppOrderEnv = CollectEnv & { POS_CHARGES_ENABLED?: string; PAYMENT_RECEIPTS_ENABLED?: string; EMAIL_DELIVERY_ENABLED?: string };
type Answer = { status: number; body: Record<string, unknown> };

const PAYS_PER_HOUR = 10;
/** One order: at most this much with tax, this many different items, and this many of each. */
const LIMIT_CENTS = 50_000;
const MOST_LINES = 10;
const MOST_OF_ONE = 5;
const NOTHING = 'Nothing was charged.';
const refuse = (status: number, code: string, message: string) => new CrmError(status, code, message);
const money = (cents: number) => '$' + (cents / 100).toFixed(2);
/** "LVLUP Verona", "Go Ninja Waunakee". */
const schoolName = (school: string) => schoolSender(school)?.name || school;
const isGoNinja = (school: string) => schoolSender(school)?.brand === 'goninja';
const titled = (name: string, variant: string) => (variant ? `${name} · ${variant}` : name);
const withNothing = (text: string) => (text.includes(NOTHING) ? text : `${text} ${NOTHING}`);

export function isFamilyShopOrdersPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'family' || parts[2] !== 'shop-orders') return false;
  if (method === 'GET') return parts.length === 3 || (parts.length === 5 && parts[3] === 'orders');
  return method === 'POST' && parts.length === 4 && (parts[3] === 'quote' || parts[3] === 'pay');
}

export function isStaffAppOrdersPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts.length === 3 && parts[0] === 'v1' && parts[1] === 'pro-shop' && parts[2] === 'app-orders';
}

// ---------------------------------------------------------------------------
// The switch, and who can be ordered for
// ---------------------------------------------------------------------------

/** The schools with the switch on. Read through the whole row, so a database without the column says off. */
async function schoolsOn(db: Sql, schools: string[]): Promise<Set<string>> {
  if (!schools.length) return new Set();
  const rows = (await db.query(`select l.id, to_jsonb(l)->>'app_shop_orders_on' as is_on from locations l where l.id = any($1::text[]) ${FRESH}`, [[...new Set(schools)]])).rows;
  return new Set(rows.filter(row => row.is_on === 'true').map(row => String(row.id)));
}

const notTaking = (school: string) => `${schoolName(school)} is not taking orders in the app right now. ${NOTHING} Show this list at the front desk to order.`;

/** The student of this login the order is for, at a school with the switch on. */
async function studentFor(pool: SqlPool, actor: Actor, memberId: unknown): Promise<FamilyMember> {
  const child = (await loadHouseholdMembers(pool, actor)).find(kid => kid.id === String(memberId ?? ''));
  if (!child) throw refuse(404, 'not_found', 'Choose who this is for.');
  if (!memberIsLinked(child.status) || !(await schoolsOn(pool, [child.locationId])).has(child.locationId)) throw refuse(409, 'app_orders_off', notTaking(child.locationId));
  return child;
}

/** Only a parent or guardian of the family pays. A student's own login, and a login nobody can place, do not. */
async function paysFor(pool: SqlPool, actor: Actor, familyId: string | null): Promise<boolean> {
  if (!familyId || actor.role !== 'guardian') return false;
  const mine = await guardianFamilies(pool, actor).catch(err => { if ((err as CrmError).code !== 'guardian_only') throw err; return [] as string[]; });
  return mine.includes(familyId);
}

// ---------------------------------------------------------------------------
// The catalog and the shelf
// ---------------------------------------------------------------------------

type Item = {
  id: string; name: string; active: boolean; priceCents: number; sizes: string[];
  /** Sold in the app at this school: not staff only, not a sample, has a price, the school's brand, and somebody counts it. */
  sold: boolean;
  /** Pieces on this school's shelf that nobody is holding. */
  free: number;
};

const sizesOf = (variants: unknown): string[] => (Array.isArray(variants) ? variants : [])
  .map(one => (one && typeof one === 'object' ? String((one as Record<string, unknown>).label ?? '') : String(one ?? '')).trim()).filter(Boolean);

/**
 * Items as this school sells them in the app, with what is free on its shelf. `ids` null: every active item.
 *
 * What is free is the one rule of pos-fulfillment.ts (freeSql), the same one the Orders step uses when the
 * order is paid: the school's own count, less the pieces an open Orders line holds there, less the pieces an
 * app order holds while its sale is still open and its card took money or may have. An item nobody counts is
 * not sold in the app. Inside the claim transaction this runs after lockStock, so two families cannot both
 * be given the last piece.
 */
export async function shelfAt(db: Sql, school: string, ids: string[] | null, exceptSaleKey = ''): Promise<Map<string, Item>> {
  const brand = isGoNinja(school) ? 'goninja' : 'lvlup';
  const rows = (await db.query(
    `select i.id::text as id, i.sku, i.name, i.brand, i.category, i.price_cents, i.variants, i.active, i.gymdesk_product_id,
            ${freeSql().counted} as counted, ${freeSql().free} as free
       from pro_shop_items i
      where (($1::uuid[] is null and i.active) or i.id = any($1::uuid[])) ${FRESH}
      order by i.sort_order, i.name, i.id`,
    [ids, school, exceptSaleKey || null],
  )).rows;
  return new Map(rows.map(row => [String(row.id), {
    id: String(row.id), name: String(row.name), active: row.active === true, priceCents: Number(row.price_cents), sizes: sizesOf(row.variants),
    sold: row.active === true && !isStaffOnlyCatalogItem(row.name, row.category) && !isSampleItem(row) && Number(row.price_cents) > 0
      && (row.brand === brand || row.brand === 'shared') && row.counted === true,
    free: Math.max(0, Number(row.free) || 0),
  }]));
}

type Said = 'here' | 'check' | 'order' | 'no';

/** What the family reads about one line. A line is wholly on the shelf or wholly ordered, never split. */
function saidOf(item: Item, qty: number): Said {
  if (!item.sold) return 'no';
  if (item.free < qty) return 'order';
  return item.sizes.length > 1 ? 'check' : 'here';
}

const sayText = (said: Said, school: string): string => ({
  here: 'In stock. Ready in 1 to 2 days.',
  order: `Not at ${schoolName(school)} right now. We order it for you. About 1 to 2 weeks.`,
  check: 'We will check the shelf for this size and tell you here.',
  no: 'This one is sold at the front desk only. Take it out to pay for the rest.',
}[said]);

// ---------------------------------------------------------------------------
// The bag and its price
// ---------------------------------------------------------------------------

type BagLine = { itemId: string; qty: number; variant: string; said: string };
type Line = { itemId: string; name: string; variant: string; qty: number; unitCents: number; lineCents: number; taxCents: number; said: Said; sayText: string };
type Priced = { lines: Line[]; subtotalCents: number; taxCents: number; taxRateMilli: number; totalCents: number };

/** Fields that hold one of our own ids. Random letters and digits, so they are not read as text somebody typed. */
const ID_FIELDS = new Set(['memberId', 'itemId', 'methodId', 'key']);

/** A card number, a card token, or a field for one, anywhere in the request. None of them belongs here. */
function refuseCards(body: Record<string, unknown>): void {
  const found = (value: unknown, field = ''): boolean => {
    if (Array.isArray(value)) return value.some(one => found(one, field));
    if (value && typeof value === 'object') {
      return Object.entries(value).some(([key, child]) => /opaque|card|cvv|cvc|expir|routing|account|datavalue|datadescriptor/i.test(key) || found(child, key));
    }
    return !ID_FIELDS.has(field) && (typeof value === 'string' || typeof value === 'number') && holdsCardNumber(value);
  };
  if (findCardPayload(body) || found(body)) throw refuse(400, 'card_not_allowed', `Card numbers are not accepted here. ${NOTHING}`);
}

function readBag(body: Record<string, unknown>): BagLine[] {
  const raw = body.lines;
  if (!Array.isArray(raw) || !raw.length) throw refuse(400, 'bad_lines', `Your bag is empty. ${NOTHING}`);
  if (raw.length > MOST_LINES) throw refuse(400, 'bad_lines', `This order has more than ${MOST_LINES} different items. Take something out, or order at the front desk. ${NOTHING}`);
  const bag = raw.map((entry): BagLine => {
    const line = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    const itemId = String(line.itemId ?? '').toLowerCase();
    if (!isUuid(itemId)) throw refuse(400, 'bad_lines', `Refresh the page and try again. ${NOTHING}`);
    const qty = Number(line.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > MOST_OF_ONE) throw refuse(400, 'bad_qty', `Order 1 to ${MOST_OF_ONE} of an item at a time. ${NOTHING}`);
    return { itemId, qty, variant: String(line.variant ?? '').trim().slice(0, 80), said: String(line.said ?? '') };
  });
  if (new Set(bag.map(line => line.itemId)).size !== bag.length) throw refuse(400, 'bad_lines', `The same item is in the bag twice. Take one out, and order one size at a time. ${NOTHING}`);
  return bag;
}

/** The bag as one value, whatever order its lines came in. */
const bagHash = (memberId: string, bag: BagLine[]): string => createHash('sha256')
  .update(JSON.stringify([memberId, bag.map(line => [line.itemId, line.qty, line.variant]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))])).digest('hex');

/** Every line with the catalog's own price and what the school has, and the sales tax on the sum, rounded once. */
async function priceBag(db: Sql, school: string, bag: BagLine[], exceptSaleKey = ''): Promise<Priced> {
  const items = await shelfAt(db, school, bag.map(line => line.itemId), exceptSaleKey);
  const picked = bag.map(line => {
    const item = items.get(line.itemId);
    if (!item || !item.active) throw refuse(409, 'item_not_found', `${item?.name || 'An item'} is no longer in the shop. Refresh the page and try again.`);
    // A row that holds several sizes needs the one the family chose. It is one of the row's own, never typed text.
    const variant = item.sizes.length === 1 ? item.sizes[0] : item.sizes.find(size => size === line.variant) || '';
    // An item that is not sold here is said so first: no size makes it one.
    if (item.sizes.length > 1 && !variant && item.sold) throw refuse(400, 'choose_size', `Choose a size for ${item.name}. ${NOTHING}`);
    return { item, variant, qty: line.qty, said: saidOf(item, line.qty) };
  });
  const sale = await priceSale(db as unknown as Queryable, {
    lines: picked.map(({ item, variant, qty }) => ({ kind: 'item', description: titled(item.name, variant), amountCents: item.priceCents, qty, refId: item.id, taxable: true, lineTotalCents: item.priceCents * qty })),
    locationId: school, on: chicagoToday(),
  });
  return {
    lines: sale.lines.map((line, index): Line => ({
      itemId: picked[index].item.id, name: picked[index].item.name, variant: picked[index].variant, qty: line.qty, unitCents: line.amountCents, lineCents: line.lineTotalCents,
      taxCents: line.taxCents, said: picked[index].said, sayText: sayText(picked[index].said, school),
    })),
    subtotalCents: sale.priceCents, taxCents: sale.taxCents, taxRateMilli: await shopTaxMilli(db, school, chicagoToday()), totalCents: sale.totalCents,
  };
}

/** Sales tax is always added, and a big order goes to the front desk. */
function assertCanSell(priced: Priced, school: string): void {
  if (priced.taxRateMilli <= 0) throw refuse(409, 'cards_off', notTaking(school));
  if (priced.totalCents > LIMIT_CENTS) throw refuse(409, 'over_limit', `This order is over ${money(LIMIT_CENTS).replace('.00', '')}. Take something out, or order at the front desk. ${NOTHING}`);
}

// ---------------------------------------------------------------------------
// The default method
// ---------------------------------------------------------------------------

type Way = {
  id: string; label: string; method: PayMethod; brand: string | null; last4: string | null; customerProfileId: string; paymentProfileId: string;
  /** The Authorize.net account that is charged. For Go Ninja on an LVLUP method it is the LVLUP one. */
  merchant: string;
  borrowed: boolean;
};
type Problem = { code: string; message: string };
type Picked = { way: Way | null; problem: Problem | null };

const PAGE = 'on the Payments page. Then come back.';

/**
 * The one method an order is paid with: the family's default at the school, or this parent's own where two
 * parents pay separately. The quote and the payment both ask here, so the method shown is the method charged.
 * Exactly one saved method is that one. Of several, only the single one marked default. It is never the
 * first or the newest. An expired default, or one that cannot be charged from here, never falls through
 * to another card: the order stops and says why.
 */
async function defaultMethodFor(pool: SqlPool, scope: PayerScope, familyId: string, school: string): Promise<Picked> {
  const stop = (code: string, message: string): Picked => ({ way: null, problem: { code, message } });
  const { payerId, closed } = walletOf(scope);
  if (closed) return stop('closed', 'This order cannot be paid from this sign-in. Please ask at the front desk.');
  const own = merchantAccountFor(school).merchantLocationId;
  const chargeable = (method: { paymentProfileId: string; customerProfileId: string }) => /^\d+$/.test(method.paymentProfileId) && /^\d+$/.test(method.customerProfileId);
  // The default mark is read over every saved method. A default that cannot be charged from here stops the order:
  // leaving it out first would make the next card the default. With no mark anywhere, only the usable methods count.
  const every = await methodsFor(pool, { familyId, schoolId: school, payerId });
  const saved = every.filter(chargeable);
  if (saved.length) {
    const marked = every.filter(method => method.isDefault);
    const chosen = marked.length === 1 ? marked[0] : marked.length === 0 && saved.length === 1 ? saved[0] : null;
    if (!chosen) return stop('no_default', `You have more than one card and no default. Choose your default ${PAGE}`);
    if (!chargeable(chosen)) return stop('card_unusable', `${chosen.label} cannot be used to pay in the app. Choose another default ${PAGE}`);
    if (chosen.expired) return stop('card_expired', `${chosen.label} has expired. Update it ${PAGE}`);
    return {
      problem: null,
      way: { id: chosen.id, label: chosen.label, method: chosen.methodType, brand: chosen.brand, last4: chosen.last4, customerProfileId: chosen.customerProfileId, paymentProfileId: chosen.paymentProfileId, merchant: own, borrowed: false },
    };
  }
  const none = stop('no_saved_method', `You have no saved card at ${schoolName(school)}. Add one ${PAGE}`);
  // Go Ninja with nothing of its own: the family's method at LVLUP, by the owner's rule. Never where each card is one parent's own.
  if (!isGoNinja(school) || payerId || scope.separate || scope.ownCards) return none;
  const other = await borrowedMethod(pool, familyId, own, chicagoToday());
  if (other === 'choose') return stop('choose_lvlup', `We need to know which LVLUP card to use. Please ask at the front desk once. ${NOTHING}`);
  const profile = other?.profile;
  if (!other || !profile || !/^\d+$/.test(profile.paymentProfileId) || !/^\d+$/.test(profile.customerProfileId)) return none;
  return {
    problem: null,
    way: {
      id: profile.id, label: savedAtLabel(savedMethodLabel(profile.brand, profile.last4, other.type), other.account), method: other.type, brand: profile.brand, last4: profile.last4,
      customerProfileId: profile.customerProfileId, paymentProfileId: profile.paymentProfileId, merchant: other.account, borrowed: true,
    },
  };
}

/** Both charge switches of the Worker are on, and a receipt can go out: every app order emails one. */
const flagsOn = (env: AppOrderEnv): boolean => env.BILLING_CHARGES_ENABLED === '1' && env.POS_CHARGES_ENABLED === '1'
  && env.PAYMENT_RECEIPTS_ENABLED === '1' && env.EMAIL_DELIVERY_ENABLED === '1';

/** Payments are not paused at the school, nor at the LVLUP account that carries a Go Ninja order. Said to a family in its own words. */
async function assertNotPaused(pool: SqlPool, env: AppOrderEnv, school: string, way: Way | null): Promise<void> {
  try {
    await assertSchoolNotPaused(pool, merchantAccountFor(school).merchantLocationId);
    if (way?.borrowed) await assertCanCarry(pool, env, way.merchant);
  } catch (err) {
    if (err instanceof CrmError && err.status === 409) throw refuse(409, 'cards_off', notTaking(school));
    throw err;
  }
}

// ---------------------------------------------------------------------------
// The same thing twice
// ---------------------------------------------------------------------------

/** SQL: nobody knows yet if this card claim `c` was charged. */
const UNCLEAR = `(c.status = 'pending' or (c.status = 'declined' and c.staff_reason = 'unconfirmed'))`;
/**
 * SQL: the payment of sale `s` with claim `c` is still being checked. Staff who found no charge take the sale off
 * their list, and that ends it. A sale staff finished while nobody knew stays "being checked": the family must not
 * read "not charged" and pay again for a charge that may have gone through.
 */
const CHECKING = `(${UNCLEAR} and s.status is distinct from 'dropped')`;

type Clash = { code: 'still_checking' | 'already_ordered' | 'ask_front_desk'; message: string; /** already_ordered: the items of the bag it is about. */ itemIds?: string[] } | null;

/**
 * SQL: the parents of the order's family whose sign-in address placed order `o`, as an array of ids.
 * For an order with no payer on it: when two parents pay separately later on, it is still that parent's.
 */
const PLACED_BY = `array(select g.id::text from guardian_families gf join guardians g on g.id = gf.guardian_id
   where gf.family_id = o.family_id and o.created_by is not null and lower(o.created_by) in (lower(g.email), lower(g.secondary_email)))`;

/**
 * May this login read an order of its family, by who paid? With a payer on it: only that parent. With none:
 * everybody in a family with one purse, and where two parents pay separately only the parent who placed it.
 */
const isOwn = (scope: PayerScope, payer: string | null, placedBy: unknown): boolean =>
  (payer ? mayShowBought(scope, payer) : mayShowBought(scope, null) || (!!scope.selfId && Array.isArray(placedBy) && placedBy.includes(scope.selfId)));

/**
 * Another app order for the same student and item that is in the way. One whose payment nobody knows about
 * yet, at any age, stops this one. One paid in the last 24 hours with money still on it asks first, and the
 * parent can say yes (`repeatOf` is then that order). The other parent's order is never told: no name, item,
 * amount or card, and a yes does not lift it. The same for an order another household placed for this
 * student before the student moved: it is not this family's to read.
 */
async function sameOrder(db: Sql, scope: PayerScope, child: FamilyMember, itemIds: string[], saleKey: string): Promise<{ clash: Clash; repeatOf: string | null }> {
  const rows = (await db.query(
    `select o.sale_key, o.payer_guardian_id::text as payer, o.family_id::text as family_id, ${PLACED_BY} as placed_by, l.item_id::text as item_id,
            l.item_name, l.variant, c.status = 'approved' as paid, ${CHECKING} as checking,
            o.created_at > now() - interval '24 hours' as today, p.payment_ref::text as payment_ref, p.cents
       from shop_app_order_lines l
       join shop_app_orders o on o.sale_key = l.sale_key
       join billing_gateway_claims c on c.idempotency_key = o.sale_key
       left join pro_shop_sale_stock s on s.sale_key = o.sale_key
       left join lateral (select m.payment_ref, sum(m.total_cents)::int as cents from manual_payments m
                           where m.claim_key = o.sale_key and m.entry_type = 'payment' group by m.payment_ref limit 1) p on true
      where l.member_id = $1 and l.item_id = any($2::uuid[]) and o.sale_key <> $3 ${FRESH}
      order by o.created_at desc, l.line_no`,
    [child.id, itemIds, saleKey],
  )).rows;
  const checking = rows.filter(row => row.checking === true);
  const recent = rows.filter(row => row.paid === true && row.today === true);
  const taken = await loadMoneyTaken(db as unknown as Queryable, recent.flatMap(row => (row.payment_ref ? [String(row.payment_ref)] : [])));
  // Paid, and the school still has some of it. A payment that is not in the ledger yet has all of it.
  const paid = recent.filter(row => !row.payment_ref || Number(row.cents) - (taken.get(String(row.payment_ref))?.cents ?? 0) > 0);
  const mine = (row: Record<string, any>) => row.family_id === child.familyId && isOwn(scope, row.payer == null ? null : String(row.payer), row.placed_by);
  const named = (found: Array<Record<string, any>>) => [...new Set(found.map(row => titled(String(row.item_name), String(row.variant || ''))))].join(', ');
  const own = checking.filter(mine);
  if (own.length) {
    return { repeatOf: null, clash: { code: 'still_checking', message: `A payment for ${named(own)} for ${child.firstName} is still being checked. Do not pay again. Nothing new was charged.` } };
  }
  if ([...checking, ...paid].some(row => !mine(row))) {
    return { repeatOf: null, clash: { code: 'ask_front_desk', message: `This cannot be ordered here right now. Please ask at the front desk. ${NOTHING}` } };
  }
  if (!paid.length) return { repeatOf: null, clash: null };
  return {
    repeatOf: String(paid[0].sale_key),
    clash: {
      code: 'already_ordered', message: `You already ordered this today: ${named(paid)} for ${child.firstName}. It was charged once. Nothing new was charged. Order it again?`,
      itemIds: [...new Set(paid.map(row => String(row.item_id)))],
    },
  };
}

// ---------------------------------------------------------------------------
// The review: one reading of everything, for the quote and for the payment
// ---------------------------------------------------------------------------

type Review = { child: FamilyMember; school: string; priced: Priced; mayPay: boolean; scope: PayerScope | null; way: Way | null; problem: Problem | null; freeNote: string | null };

async function review(pool: SqlPool, actor: Actor, child: FamilyMember, bag: BagLine[]): Promise<Review> {
  const school = child.locationId;
  const priced = await priceBag(pool, school, bag);
  const mayPay = await paysFor(pool, actor, child.familyId);
  // With two payers, one parent's method is never offered to the other. A student's login is shown no method at all.
  const scope = mayPay ? await payerOf(pool, actor, child.familyId!) : null;
  const picked = scope ? await defaultMethodFor(pool, scope, child.familyId!, school) : { way: null, problem: { code: 'parent_only', message: 'A parent or guardian on the account can sign in and pay for this.' } };
  const free = isGoNinja(school) ? new Set<string>() : await freeUniform(pool, [child.id]).catch(() => new Set<string>());
  return {
    child, school, priced, mayPay, scope, way: picked.way, problem: picked.problem,
    freeNote: free.has(child.id) ? `If ${child.firstName} just joined Athlete Development, the first uniform and combat weapon are free. Do not pay for those here. Ask the front desk.` : null,
  };
}

/** What the page prints. `method` is the brand and last four only. */
function reviewBody(seen: Review, problem: Problem | null, more: Record<string, unknown> = {}): Record<string, unknown> {
  const { priced, school, way } = seen;
  return {
    quote: {
      lines: priced.lines.map(({ itemId, name, variant, qty, unitCents, lineCents, said, sayText: words }) => ({ itemId, name, variant, qty, unitCents, lineCents, said, sayText: words })),
      subtotalCents: priced.subtotalCents, taxCents: priced.taxCents, taxRateMilli: priced.taxRateMilli, totalCents: priced.totalCents,
    },
    schoolId: school, schoolName: schoolName(school), payOnline: !problem && !!way,
    method: way ? { id: way.id, label: way.label, methodType: way.method } : null,
    problem, freeNote: seen.freeNote, ...more, charged: false,
  };
}

/** The first reason there is no Pay button, in the order a family can do something about it. */
async function whyNot(pool: SqlPool, env: AppOrderEnv, seen: Review): Promise<{ problem: Problem | null; repeat: Problem | null }> {
  const { school, way, scope, child, priced } = seen;
  if (!seen.mayPay || !scope || seen.problem?.code === 'closed') return { problem: seen.problem, repeat: null };
  const off: Problem = { code: 'cards_off', message: notTaking(school) };
  if (!flagsOn(env) || !hasOwnMerchantLogin(env, way?.merchant ?? merchantAccountFor(school).merchantLocationId)) return { problem: off, repeat: null };
  if (await assertNotPaused(pool, env, school, way).then(() => false, err => { if ((err as CrmError).code !== 'cards_off') throw err; return true; })) return { problem: off, repeat: null };
  if (priced.lines.some(line => line.said === 'no')) {
    return { problem: { code: 'not_sold_here', message: 'Take out what is sold at the front desk only. Then you can pay for the rest.' }, repeat: null };
  }
  // A first look, so the family reads it before pressing Pay. The one that counts is asked again when the payment is claimed.
  const { clash } = await sameOrder(pool, scope, child, priced.lines.map(line => line.itemId), '');
  if (clash && clash.code !== 'already_ordered') return { problem: clash, repeat: null };
  return { problem: seen.problem, repeat: clash };
}

async function quote(pool: SqlPool, env: AppOrderEnv, actor: Actor, body: Record<string, unknown>): Promise<Answer> {
  refuseCards(body);
  const bag = readBag(body);
  const child = await studentFor(pool, actor, body.memberId);
  const seen = await review(pool, actor, child, bag);
  assertCanSell(seen.priced, seen.school);
  const { problem, repeat } = await whyNot(pool, env, seen);
  // Asked again before it is charged: the parent says yes to a second one with one more tap.
  return { status: 200, body: reviewBody(seen, problem, repeat ? { repeat } : {}) };
}

// ---------------------------------------------------------------------------
// A saved order, and what a family reads about it
// ---------------------------------------------------------------------------

type SavedLine = {
  lineNo: number; itemId: string; name: string; variant: string;
  /** Pieces the family gets, or got. Fewer than `bought` once some were refunded and their pickup canceled. */
  qty: number;
  /** Pieces that were paid for. */
  bought: number;
  unitCents: number; status: string; statusText: string;
};
type Saved = {
  saleKey: string; number: number; familyId: string | null; payer: string | null; placedBy: string[]; memberId: string | null; firstName: string; school: string; linesHash: string;
  subtotalCents: number; taxCents: number; taxRateMilli: number; totalCents: number; methodLabel: string; invoiceNumber: string; on: string;
  paymentRef: string | null; saleOpen: boolean; status: 'paid' | 'checking' | 'declined'; lines: SavedLine[];
};

const ORDER_COLS = `o.sale_key, o.order_no, o.family_id::text as family_id, o.payer_guardian_id::text as payer, ${PLACED_BY} as placed_by, o.member_id::text as member_id, m.first_name, o.location_id, o.lines_hash,
  o.subtotal_cents, o.tax_cents, o.tax_rate_milli, o.total_cents, c.status as claim_status, ${CHECKING} as checking, c.invoice_number, c.detail->>'methodLabel' as planned, s.status as sale_status,
  to_char(o.created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as made_on,
  (select p.payment_ref::text from manual_payments p where p.claim_key = o.sale_key and p.entry_type = 'payment' order by p.line_no limit 1) as payment_ref,
  (select p.method_label from manual_payments p where p.claim_key = o.sale_key and p.entry_type = 'payment' order by p.line_no limit 1) as method_label`;
const ORDER_FROM = `shop_app_orders o
  join billing_gateway_claims c on c.idempotency_key = o.sale_key
  left join pro_shop_sale_stock s on s.sale_key = o.sale_key
  left join members m on m.id = o.member_id`;

/** What a family reads about one paid line. */
function lineWords(status: string, school: string): string {
  const words: Record<string, string> = {
    paid: 'Paid. We have your order.', received: 'Paid. We are getting it ready.', needs_ordering: 'Paid. We have to order this one.',
    ordered: 'Ordered. It is on its way to the school.', ready_for_pickup: `Ready. Pick it up at ${schoolName(school)}.`, picked_up: 'Picked up.',
    canceled: 'Canceled.', canceled_refunded: 'Canceled and refunded.', refunded: 'Refunded.',
  };
  return words[status] || '';
}

/**
 * Orders as saved, with each line's place on Orders and the money that went back for it. The card claim says
 * how the payment ended, so nothing here can call it paid before that does. Staff who found no charge take an
 * unclear sale off their list, and that ends it.
 */
async function loadOrders(db: Sql, rows: Array<Record<string, any>>): Promise<Saved[]> {
  if (!rows.length) return [];
  const keys = rows.map(row => String(row.sale_key));
  const lines = (await db.query(
    `select l.sale_key, l.line_no, l.item_id::text as item_id, l.item_name, l.variant, l.qty, l.unit_cents, d.status as desk_status
       from shop_app_order_lines l left join pro_shop_desk_lines d on d.request_key = 'sale:' || l.sale_key || ':' || l.line_no
      where l.sale_key = any($1::text[]) order by l.sale_key, l.line_no`, [keys])).rows;
  // Pieces refunded by item (Refund items), with what staff said about the pickup. The ledger's line number, from 1.
  const pieces = (await db.query(
    `select p.claim_key, (x.line->>'lineNo')::int as line_no, (x.line->>'qty')::int as qty, x.line->>'order' as pickup, coalesce((x.line->>'waiting')::int, (x.line->>'notGiven')::int, 0) as waiting
       from pro_shop_returns r
       join lateral (select m.claim_key from manual_payments m where m.payment_ref = r.payment_ref and m.entry_type = 'payment' and m.claim_key = any($1::text[]) limit 1) p on true
       cross join lateral jsonb_array_elements(r.lines) x(line)
      where r.kind = 'refund' and r.status = 'done'`, [keys])).rows;
  const ledger = (await db.query(
    `select claim_key, payment_ref::text as payment_ref, line_no, (amount_cents + tax_cents + fee_cents)::int as cents from manual_payments
      where claim_key = any($1::text[]) and entry_type = 'payment'`, [keys])).rows;
  const taken = await loadMoneyTaken(db as unknown as Queryable, [...new Set(ledger.map(row => String(row.payment_ref)))]);
  return rows.map((row): Saved => {
    const saleKey = String(row.sale_key);
    const school = String(row.location_id);
    const status = row.claim_status === 'approved' ? 'paid' : row.checking === true ? 'checking' : 'declined';
    const paymentRef = row.payment_ref == null ? null : String(row.payment_ref);
    const back = paymentRef ? taken.get(paymentRef)?.lines || [] : [];
    // A refund by amount names no item. When all of the payment went back, every line was refunded.
    const paidInAll = ledger.filter(entry => entry.claim_key === saleKey).reduce((sum, entry) => sum + Number(entry.cents), 0);
    const allBack = !!paymentRef && paidInAll > 0 && (taken.get(paymentRef)?.cents ?? 0) >= paidInAll;
    return {
      saleKey, number: Number(row.order_no), familyId: row.family_id == null ? null : String(row.family_id), payer: row.payer == null ? null : String(row.payer),
      placedBy: Array.isArray(row.placed_by) ? row.placed_by.map(String) : [],
      memberId: row.member_id == null ? null : String(row.member_id), firstName: String(row.first_name || ''), school, linesHash: String(row.lines_hash),
      subtotalCents: Number(row.subtotal_cents), taxCents: Number(row.tax_cents), taxRateMilli: Number(row.tax_rate_milli), totalCents: Number(row.total_cents),
      methodLabel: String(row.method_label || row.planned || ''), invoiceNumber: String(row.invoice_number), on: String(row.made_on), paymentRef,
      saleOpen: row.sale_status === 'open', status,
      lines: lines.filter(line => line.sale_key === saleKey).map((line): SavedLine => {
        // The ledger counts the same lines from 1.
        const lineNo = Number(line.line_no);
        const paidCents = ledger.filter(entry => entry.claim_key === saleKey && Number(entry.line_no) === lineNo + 1).reduce((sum, entry) => sum + Number(entry.cents), 0);
        const backCents = back.filter(entry => entry.lineNo === lineNo + 1).reduce((sum, entry) => sum + entry.amountCents + entry.taxCents + entry.feeCents, 0);
        const desk = line.desk_status == null ? 'paid' : String(line.desk_status);
        const where = status !== 'paid' ? status
          : desk === 'canceled' ? (backCents > 0 || allBack ? 'canceled_refunded' : 'canceled')
            : allBack || (paidCents > 0 && backCents >= paidCents) ? 'refunded' : desk;
        // Some of the pieces of this line were refunded and the rest were not: the family reads how many are left, and what happened to the others.
        const qty = Number(line.qty);
        const mine = pieces.filter(piece => piece.claim_key === saleKey && Number(piece.line_no) === lineNo + 1);
        const off = Math.min(qty, mine.filter(piece => piece.pickup === 'cancel').reduce((sum, piece) => sum + Math.min(Number(piece.qty), Number(piece.waiting) || Number(piece.qty)), 0));
        const back1 = Math.min(qty, mine.reduce((sum, piece) => sum + Number(piece.qty), 0));
        const part = status === 'paid' && back1 > 0 && back1 < qty && where === desk;
        const more = part ? [off ? `${off} canceled and refunded.` : '', back1 - off ? `${back1 - off} refunded.` : ''].filter(Boolean).join(' ') : '';
        return {
          lineNo, itemId: String(line.item_id), name: String(line.item_name), variant: String(line.variant || ''), qty: part ? qty - off : qty, bought: qty, unitCents: Number(line.unit_cents),
          status: where, statusText: status === 'paid' ? [lineWords(where, school), more].filter(Boolean).join(' ') : '',
        };
      }),
    };
  });
}

async function readSaved(pool: Sql, saleKey: string): Promise<Saved | null> {
  const rows = (await pool.query(`select ${ORDER_COLS} from ${ORDER_FROM} where o.sale_key = $1 ${FRESH} limit 1`, [saleKey])).rows;
  return (await loadOrders(pool, rows))[0] || null;
}

/**
 * This login's own payment: a parent's, and with two payers only the parent who paid. A student's own login
 * pays nothing, so it is told nothing about a payment or the card on it.
 */
const isTheirs = async (pool: SqlPool, actor: Actor, saved: Saved): Promise<boolean> =>
  actor.role === 'guardian' && !!saved.familyId && actor.familyIds.includes(saved.familyId) && isOwn(await payerOf(pool, actor, saved.familyId), saved.payer, saved.placedBy);

async function answered(pool: SqlPool, saved: Saved, more: { declined?: string; receipt?: ReceiptStatus } = {}): Promise<Answer> {
  const body: Record<string, unknown> = {
    status: saved.status, charged: saved.status === 'paid',
    order: {
      number: saved.number, firstName: saved.firstName, schoolId: saved.school, schoolName: schoolName(saved.school), orderedOn: saved.on,
      lines: saved.lines.map(({ name, variant, qty, bought, unitCents, status, statusText }) => ({ name, variant, qty, unitCents, lineCents: unitCents * bought, status, statusText })),
      subtotalCents: saved.subtotalCents, taxCents: saved.taxCents, taxRateMilli: saved.taxRateMilli, totalCents: saved.totalCents,
      methodLabel: saved.methodLabel, invoiceNumber: saved.invoiceNumber,
    },
  };
  if (saved.status === 'paid') return { status: 200, body: { ...body, receiptEmail: more.receipt ?? await savedReceipt(pool, saved.paymentRef).catch(() => null) } };
  if (saved.status === 'checking') return { status: 202, body: { ...body, message: 'Your payment is being checked. Do not pay again. The school will find out if it went through.' } };
  const declined = more.declined || `${saved.methodLabel || 'Your card'} was not charged. Nothing was ordered. Update your card on the Payments page, or pay at the front desk.`;
  return { status: 402, body: { ...body, error: { code: 'charge_declined', message: declined } } };
}

/**
 * A paid order whose payment record or Orders lines were never saved, because the Worker stopped after the card
 * was approved. Saved from the claim's own detail. Each step is safe to repeat.
 */
async function finishPaid(pool: SqlPool, deps: CheckoutDeps, saleKey: string, actorEmail: string, payment?: GatewayPayment): Promise<ReceiptStatus | undefined> {
  const claim = payment ? null : (await pool.query(`select ${CLAIM_COLUMNS} from billing_gateway_claims c where c.idempotency_key = $1 and c.status = 'approved' ${FRESH}`, [saleKey])).rows[0];
  if (!payment && !claim) return undefined;
  const { paymentRef } = await recordGatewayPayment(pool, payment ?? paymentFromClaim(claim!));
  // Onto Orders. If this fails, the daily job does it and staff see it under sales to finish.
  await finishPaidSale(pool, saleKey, actorEmail).catch(err => {
    console.error(JSON.stringify({ event: 'app_order_not_queued', saleKey, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
  });
  return emailSaleReceipt(pool, deps.followUp, paymentRef, undefined, true);
}

// ---------------------------------------------------------------------------
// Pay
// ---------------------------------------------------------------------------

function saleKeyFor(value: unknown): string {
  const key = String(value ?? '');
  if (!/^[a-z0-9-]{16,64}$/.test(key)) throw refuse(400, 'idempotency_required', `Refresh the page and try again. ${NOTHING}`);
  return `${APP_SALE}${key}`;
}

/**
 * The claim, the same-order check, the hold on the shelf, the order, and its place on the list of sales to
 * finish are saved together, one family at a time, before the card is charged. A repeat of the key stops at the
 * claim. A refusal rolls all of it back, so nothing is charged and nothing is held.
 */
function orderClaimStore(pool: SqlPool, order: {
  actor: Actor; scope: PayerScope; child: FamilyMember & { familyId: string }; school: string; priced: Priced; read: Map<string, string>; hash: string; confirmRepeat: boolean;
}): ClaimStore {
  const { actor, scope, child, school, priced, read } = order;
  return {
    ...sqlClaimStore(pool),
    insertPending: row => withTx(pool, async client => {
      await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`shop-app:${child.familyId}`]);
      const claimed = await sqlClaimStore(client).insertPending(row);
      if (claimed !== 'inserted') return claimed;
      const ids = priced.lines.map(line => line.itemId);
      // Asked here, one at a time, for two phones and for two parents who press Pay together.
      const { clash, repeatOf } = await sameOrder(client, scope, child, ids, row.key);
      if (clash && !(clash.code === 'already_ordered' && order.confirmRepeat)) throw new CrmError(409, clash.code, clash.message, clash.itemIds ? { itemIds: clash.itemIds } : undefined);
      // The item rows are locked, so the piece that is free now is still free when it is held below.
      await lockStock(client, ids);
      const shelf = await shelfAt(client, school, ids);
      const holds = priced.lines.map(line => {
        const item = shelf.get(line.itemId);
        if (!item?.sold) throw refuse(409, 'not_sold_here', `${titled(line.name, line.variant)} is sold at the front desk only. Take it out to pay for the rest. ${NOTHING}`);
        const here = item.free >= line.qty;
        if (!here && read.get(line.itemId) !== 'order') throw refuse(409, 'stock_changed', soldOut(line, school));
        return here ? line.qty : 0;
      });
      await client.query(
        `insert into shop_app_orders (sale_key, location_id, member_id, family_id, payer_guardian_id, lines_hash, subtotal_cents, tax_cents, tax_rate_milli, total_cents, repeat_of, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [row.key, school, child.id, child.familyId, boughtBy(scope), order.hash, priced.subtotalCents, priced.taxCents, priced.taxRateMilli, priced.totalCents, repeatOf, actor.email || null]);
      for (const [index, line] of priced.lines.entries()) {
        await client.query(
          `insert into shop_app_order_lines (sale_key, line_no, member_id, item_id, item_name, variant, qty, unit_cents, said, hold_qty) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [row.key, index, child.id, line.itemId, line.name.slice(0, 80), line.variant, line.qty, line.unitCents, read.get(line.itemId), holds[index]]);
      }
      await client.query(
        `insert into pro_shop_sale_stock (sale_key, location_id, buyer_name, method, lines, actor_email) values ($1, $2, $3, 'card', $4::jsonb, $5)`,
        [row.key, school, `${child.firstName} ${child.lastName}`.trim().slice(0, 80) || 'Family',
          JSON.stringify(priced.lines.map(({ itemId, name, variant, qty }) => ({ itemId, name, variant, qty }))), actor.email || null]);
      return claimed;
    }),
  };
}

const soldOut = (line: Pick<Line, 'name' | 'variant'>, school: string) =>
  `${titled(line.name, line.variant)} just sold out at ${schoolName(school)}. We can order it. About 1 to 2 weeks. ${NOTHING} Press Pay again if that is OK.`;

/** The same thing is there already. `itemIds` says which items of the bag, so the page can take out exactly those. */
const clashed = (clash: NonNullable<Clash>): Answer =>
  ({ status: 409, body: { error: { code: clash.code, message: clash.message }, ...(clash.itemIds ? { itemIds: clash.itemIds } : {}), charged: false } });

/** Nothing is charged, and the page gets the facts as they are now. */
const again = (seen: Review, code: string, message: string, problem: Problem | null = null): Answer =>
  ({ status: 409, body: { error: { code, message }, ...reviewBody(seen, problem) } });

async function pay(pool: SqlPool, env: AppOrderEnv, deps: CheckoutDeps, actor: Actor, body: Record<string, unknown>): Promise<Answer> {
  refuseCards(body);
  const saleKey = saleKeyFor(body.key);
  const bag = readBag(body);
  const memberId = String(body.memberId ?? '');
  const hash = bagHash(memberId, bag);
  // Asked before anything else: the price or the shelf may have changed since the first press.
  // A database without SQL 272 has no orders, and its switch reads off below.
  const earlier = await readSaved(pool, saleKey).catch(err => { if (!missingSchema(err, 'shop_app_order')) throw err; return null; });
  if (earlier) {
    if (!await isTheirs(pool, actor, earlier) || earlier.memberId !== memberId || earlier.linesHash !== hash) throw refuse(409, 'key_in_use', `Refresh the page and start again. ${NOTHING}`);
    if (earlier.status !== 'paid' || (earlier.paymentRef && !earlier.saleOpen)) return answered(pool, earlier);
    const receipt = await finishPaid(pool, deps, saleKey, actor.email);
    return answered(pool, await readSaved(pool, saleKey) || earlier, earlier.paymentRef ? {} : { receipt });
  }
  const child = await studentFor(pool, actor, memberId);
  const school = child.locationId;
  let seen = await review(pool, actor, child, bag);
  const { priced } = seen;
  const no = priced.lines.find(line => line.said === 'no');
  if (no) throw refuse(409, 'not_sold_here', `${titled(no.name, no.variant)} is sold at the front desk only. Take it out to pay for the rest. ${NOTHING}`);
  if (!flagsOn(env)) throw refuse(409, 'cards_off', notTaking(school));
  if (!seen.mayPay || !seen.scope || !child.familyId) throw refuse(404, 'not_found', 'Not found.');
  assertCanSell(priced, school);
  if (body.expectedTotalCents == null || Number(body.expectedTotalCents) !== priced.totalCents) {
    return again(seen, 'total_changed', `The price changed. The total is now ${money(priced.totalCents)}. ${NOTHING} Look it over and press Pay again.`, seen.problem);
  }
  // The method is looked up now, by the same rule the page showed it with.
  const way = seen.way;
  if (!way) return again(seen, seen.problem!.code, withNothing(seen.problem!.message), seen.problem);
  if (way.id !== String(body.methodId ?? '')) return again(seen, 'method_changed', `Your default card changed. It is now ${way.label}. ${NOTHING} Press Pay again to use it.`);
  if (!hasOwnMerchantLogin(env, way.merchant)) throw refuse(409, 'cards_off', notTaking(school));
  const read = new Map<string, string>();
  for (const line of bag) {
    if (!['here', 'check', 'order'].includes(line.said)) throw refuse(400, 'bad_lines', `Refresh the page and try again. ${NOTHING}`);
    read.set(line.itemId, line.said);
  }
  // A first look at the same thing twice, so the family reads that and not a word about the shelf: the piece
  // that looks sold out may be the one their own payment holds. The look that counts is inside the claim.
  const before = await sameOrder(pool, seen.scope, child, priced.lines.map(line => line.itemId), saleKey);
  if (before.clash && !(before.clash.code === 'already_ordered' && body.confirmRepeat === true)) return clashed(before.clash);
  // Worse news is shown before anything is charged. Better news goes on.
  const gone = priced.lines.find(line => line.said === 'order' && read.get(line.itemId) !== 'order');
  if (gone) return again(seen, 'stock_changed', soldOut(gone, school));
  await assertFamilyRate(pool, child.familyId, 'pay', PAYS_PER_HOUR);
  await assertNotPaused(pool, env, school, way);

  const on = chicagoToday();
  const payment: GatewayPayment = {
    claimKey: saleKey, locationId: school, merchantLocationId: way.merchant, memberId: child.id, familyId: child.familyId, payerGuardianId: boughtBy(seen.scope), paidOn: on,
    method: way.method, methodLabel: way.label, invoiceNumber: `app${saleKey.slice(4).replace(/[^a-z0-9]/g, '').slice(-16)}`,
    customerProfileId: way.customerProfileId, paymentProfileId: way.paymentProfileId, brand: way.brand, last4: way.last4,
    source: 'pos', recordedBy: actor.email, note: 'Ordered in the app by the family',
    // The register's own names, in bag order, so Sales, a refund, and the receipt read this like any other sale.
    lines: priced.lines.map(line => ({ category: isGoNinja(school) ? 'gn_retail' : 'retail', description: titled(line.name, line.variant), amountCents: line.lineCents, taxCents: line.taxCents, qty: line.qty, refId: line.itemId })),
  };
  const store = orderClaimStore(pool, { actor, scope: seen.scope, child: { ...child, familyId: child.familyId }, school, priced, read, hash, confirmRepeat: body.confirmRepeat === true });
  let result: CollectResult;
  try {
    // The family sees the answer, so a decline is final and is never retried later.
    result = await chargeStoredProfile({ ...env, PAYMENT_DUNNING_ENABLED: '0', BILLING_DECLINE_RETRY_DELAY: '' }, {
      idempotencyKey: saleKey, customerProfileId: way.customerProfileId, paymentProfileId: way.paymentProfileId,
      listCents: priced.totalCents, invoiceNumber: payment.invoiceNumber!, locationId: school, merchantLocationId: way.merchant, method: way.method,
      // Shop sales have no card fee.
      fee: { ...DEFAULT_PROCESSING_FEE, passThrough: false }, runOn: on, detail: payment,
    }, { store, fetch: deps.fetch });
  } catch (err) {
    if (err instanceof CrmError && err.code === 'stock_changed') {
      // The last piece went to somebody else while this one was being claimed. Nothing was claimed or charged.
      seen = await review(pool, actor, child, bag);
      return again(seen, 'stock_changed', err.message, seen.problem);
    }
    // Another press got there first, between the first look and the claim. Nothing was claimed or charged.
    if (err instanceof CrmError && err.code === 'already_ordered' && Array.isArray(err.details?.itemIds)) {
      return clashed({ code: 'already_ordered', message: err.message, itemIds: err.details.itemIds as string[] });
    }
    // A database problem after the card was sent. The claim says it is being checked.
    const saved = await readSaved(pool, saleKey).catch(() => null);
    if (saved) return answered(pool, saved);
    throw err;
  }
  let receipt: ReceiptStatus | undefined;
  if (result.charged) {
    // A second press that found the first one approved saves what the first one claimed, not what this request holds.
    receipt = await finishPaid(pool, deps, saleKey, actor.email, result.duplicate ? undefined : { ...payment, transactionId: result.transactionId });
  } else if (!(result.unconfirmed || result.inFlight || result.staffReason === 'unconfirmed')) {
    await pool.query(`update pro_shop_sale_stock set status = 'dropped', closed_at = now() where sale_key = $1 and status = 'open'`, [saleKey]);
  }
  const saved = await readSaved(pool, saleKey);
  if (!saved) throw refuse(500, 'not_saved', `The order was not saved. ${NOTHING}`);
  return answered(pool, saved, { receipt, declined: `${way.label} was not charged. Nothing was ordered. Update your card on the Payments page, or pay at the front desk.` });
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

async function readPage(pool: SqlPool, actor: Actor): Promise<Answer> {
  const household = await loadHouseholdMembers(pool, actor);
  const linked = household.filter(member => memberIsLinked(member.status));
  const open = await schoolsOn(pool, linked.map(member => member.locationId));
  const kids = linked.filter(member => open.has(member.locationId));
  // What is paid for stays here, also when the student left or the switch went off. A student's own login sees only the orders for them.
  // An order belongs to the family that paid it. A student who moved to another household does not bring it along.
  const families = new Set(actor.role === 'guardian' ? actor.familyIds : household.flatMap(member => (member.familyId ? [member.familyId] : [])));
  const theirs = [actor.role === 'guardian' ? [] : household.map(member => member.id), actor.role === 'guardian' ? actor.familyIds : []];
  let found: Array<Record<string, any>> = [];
  try {
    found = (await pool.query(
      `select ${ORDER_COLS} from ${ORDER_FROM}
        where (o.member_id = any($1::uuid[]) or o.family_id = any($2::uuid[])) and (c.status = 'approved' or ${CHECKING}) ${FRESH}
        order by o.created_at desc limit 80`, theirs)).rows;
  } catch (err) {
    // The tables come with SQL 272. Until then nobody has ordered.
    if (!missingSchema(err, 'shop_app_order')) throw err;
  }
  const scopes = await payersOf(pool, actor, actor.familyIds);
  const own = (row: Record<string, any>) => {
    if (row.family_id != null && !families.has(String(row.family_id))) return false;
    const scope = scopes.get(String(row.family_id));
    // A student's own login has no purse of its own, and reads what was ordered for them.
    return scope ? isOwn(scope, row.payer == null ? null : String(row.payer), row.placed_by) : actor.role === 'member';
  };
  const saved = await loadOrders(pool, found.filter(own));
  const orders = saved.filter(order => order.status === 'paid').slice(0, 10);
  const checking = saved.filter(order => order.status === 'checking').slice(0, 10);
  if (!kids.length && !orders.length && !checking.length) return { status: 200, body: { on: false } };
  // Staff looking at this page as the family may not be allowed to see what they paid.
  const total = (order: Saved) => (actor.viewAs?.hideMoney ? null : order.totalCents);
  const shelf = [];
  for (const school of [...new Set(kids.map(kid => kid.locationId))]) {
    const lists: Record<'here' | 'order' | 'check', string[]> = { here: [], order: [], check: [] };
    for (const item of (await shelfAt(pool, school, null)).values()) {
      const said = saidOf(item, 1);
      if (said !== 'no') lists[said].push(item.id);
    }
    shelf.push({ schoolId: school, ...lists });
  }
  return {
    status: 200,
    body: {
      on: true,
      children: kids.map(kid => ({ id: kid.id, firstName: kid.firstName, schoolId: kid.locationId, schoolName: schoolName(kid.locationId) })),
      shelf,
      orders: orders.map(order => ({
        number: order.number, firstName: order.firstName, orderedOn: order.on, schoolName: schoolName(order.school), totalCents: total(order),
        lines: order.lines.map(({ name, variant, qty, status, statusText }) => ({ name, variant, qty, status, statusText })),
      })),
      checking: checking.map(order => ({
        number: order.number, firstName: order.firstName, orderedOn: order.on, totalCents: total(order),
        lines: order.lines.map(({ name, variant, qty }) => ({ name, variant, qty })),
      })),
    },
  };
}

export async function handleFamilyShopOrders(input: {
  method: string; parts: string[]; body: Record<string, unknown>; actor: Actor | null; pool: SqlPool; env: AppOrderEnv; deps?: CheckoutDeps;
}): Promise<Answer> {
  const { method, parts, body, actor, pool, env, deps = {} } = input;
  if (!actor) throw refuse(401, 'unauthorized', 'Sign in required.');
  if (actor.role !== 'guardian' && actor.role !== 'member') throw refuse(403, 'forbidden', 'This page is for families. At the desk, use the register.');
  if (method === 'GET' && parts.length === 3) return readPage(pool, actor);
  // Staff who look at the members site as a family read the list and nothing else. They never price or pay.
  if (actor.viewAs) throw refuse(403, 'view_only', 'This is a read-only view.');
  if (method === 'GET') {
    const saved = await readSaved(pool, saleKeyFor(parts[4])).catch(err => { if (!missingSchema(err, 'shop_app_order')) throw err; return null; });
    if (!saved || !await isTheirs(pool, actor, saved)) throw refuse(404, 'not_found', 'No such payment.');
    return answered(pool, saved);
  }
  return parts[3] === 'pay' ? pay(pool, env, deps, actor, body) : quote(pool, env, actor, body);
}

/** For the register: what this student already paid for in the app and has not been handed yet. */
export async function handleStaffAppOrders(input: { actor: Actor | null; search: URLSearchParams; pool: SqlPool }): Promise<Answer> {
  const { actor, search, pool } = input;
  if (!actor) throw refuse(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const memberId = search.get('memberId') || '';
  if (!isUuid(memberId)) throw refuse(400, 'bad_id', 'Choose a student.');
  try {
    const member = (await pool.query(`select location_id from members where id = $1`, [memberId])).rows[0];
    if (!member || !canSeeLocation(actor, String(member.location_id))) return { status: 200, body: { lines: [] } };
    const rows = (await pool.query(
      `select o.order_no, o.location_id, l.item_name, l.variant, l.qty, coalesce(d.status, 'paid') as status, to_char(o.created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as made_on
         from shop_app_orders o
         join billing_gateway_claims c on c.idempotency_key = o.sale_key and c.status = 'approved'
         join shop_app_order_lines l on l.sale_key = o.sale_key
         left join pro_shop_desk_lines d on d.request_key = 'sale:' || o.sale_key || ':' || l.line_no
        where o.member_id = $1 and coalesce(d.status, 'paid') not in ('picked_up', 'canceled') ${FRESH}
        order by o.created_at desc, l.line_no limit 50`, [memberId])).rows;
    return {
      status: 200,
      body: {
        lines: rows.filter(row => canSeeLocation(actor, String(row.location_id)))
          .map(row => ({ number: Number(row.order_no), name: String(row.item_name), variant: String(row.variant || ''), qty: Number(row.qty), status: String(row.status), orderedOn: String(row.made_on) })),
      },
    };
  } catch (err) {
    if (missingSchema(err, 'shop_app_order')) return { status: 200, body: { lines: [] } };
    throw err;
  }
}
