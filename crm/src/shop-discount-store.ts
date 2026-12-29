/**
 * Pro Shop discounts: the rules in the database, who may use them, and the record of every use.
 *
 * Off until crm_feature_flags.shop_discounts is on. Nothing here charges a card or writes a payment.
 * The money tables are not touched: a discounted sale is saved at the discounted price as before,
 * and a free item writes no payment at all. shop_discount_sales and shop_discount_uses are the record.
 *
 * applyDiscounts() decides the amount off each line of a cart and refuses, in plain words, what is
 * not allowed. It writes nothing. The write functions count the limits again under a lock, so two
 * registers cannot give the last use twice.
 *
 * One use, for limits, is one rule on one sale. A use that is held while a card is charged counts.
 */
import { canSeeLocation, platformRoleOf, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { isOwner } from './owner-rules.ts';
import { onTier } from './plan-tier.ts';
import { variantLabels } from './pro-shop.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { loadCustoms, priceCustom, readPrices, type PriceRow } from './shop-custom.ts';
import {
  badDiscount, cleanReason, MANUAL_NAMES, manualPick, matchPaidUses, offsFor, planGroupName, readAsks, sameText,
  type DiscountAsk, type DiscountKind, type LineDiscount, type Picked, type UseLine,
} from './shop-discounts.ts';

export type DiscountRole = 'owner' | 'manager' | 'school_lead' | 'front_desk' | 'coach';
export type DiscountSource = 'desk' | 'adp_application' | 'staff_adp' | 'app';
export const GIFT_CARDS = 'Gift Cards';
export const APPLY_ROLES = ['school_lead', 'front_desk', 'coach'] as const;

export type Target = {
  id?: string;
  target: 'category' | 'group' | 'item' | 'variant' | 'custom';
  category: string | null; productGroup: string | null; itemId: string | null; variant: string | null;
  customProduct: 'uniform' | 'belt' | null; customStyle: string | null;
};

export type Rule = {
  id: string; name: string; code: string | null; kind: DiscountKind;
  percent: number | null; amountCents: number | null; amountPer: 'piece' | 'sale' | null; capCents: number | null; capStyle: string | null;
  appliesTo: 'all' | 'chosen'; brand: 'lvlup' | 'goninja' | 'both'; locationIds: string[];
  audience: 'anyone' | 'members' | 'tiers' | 'one_member'; planGroups: string[]; memberId: string | null;
  perMemberLimit: number | null; totalLimit: number | null; piecesPerUse: number | null;
  startsOn: string | null; endsOn: string | null; applyRoles: string[];
  reasonRequired: boolean; emailFamily: boolean; systemKey: string | null; active: boolean;
  createdBy: string | null; updatedBy: string | null; updatedAt: string | null;
  targets: Target[];
};

/** What a line of the cart is: a shop item, or a custom uniform or belt built in the cart. */
export type Thing =
  | { kind: 'item'; id: string; sku: string; name: string; category: string; group: string | null; sizes: string[]; active: boolean }
  | { kind: 'custom'; id: string; product: 'uniform' | 'belt'; style: string | null; name: string; variant: string };

export type CartLine = {
  kind?: string; refId?: string; description?: string;
  /** Price of one, from the catalog. */
  amountCents: number; qty: number;
  /** The size. */
  variant?: string;
  /** This item's place in the sale's stock list. */
  stockLine?: number | null;
};
export type StockEntry = { itemId: string; name?: string; variant?: string; qty: number };
export type Applied = { offCents: number; discount: LineDiscount | null; use: UseLine | null };

export type ApplyInput = {
  lines: CartLine[];
  locationId: string;
  /** Today in Chicago. */
  on: string;
  actor: Actor | null;
  memberId?: string | null;
  /** The page's `discounts` list, as sent. */
  asks?: unknown;
  /** The typed code. */
  code?: unknown;
  /** This sale's own earlier rows are not counted against it. */
  saleKey?: string | null;
  /** The sale's saved stock list. Null for a quote, where only the line numbers are checked. */
  stock?: StockEntry[] | null;
  /** An automatic order: nobody is signed in, so the login checks are skipped. */
  system?: boolean;
};

export type PricedTotals = { subtotalCents: number; discountCents: number; priceCents: number; taxCents: number; totalCents: number; taxRateMilli: number };
export type SaleRecord = {
  saleKey: string; locationId: string; memberId: string | null; familyId: string | null; buyerName: string; source: DiscountSource;
  priced: PricedTotals; uses: UseLine[]; actorEmail: string | null;
};

/** The same words as CARD_MAY_HAVE_PAID in earlier-charge.ts. Kept here so the two files do not import each other. A test holds them equal. */
export const CLAIM_MAY_HAVE_PAID = `(c.status <> 'declined' or c.staff_reason = 'unconfirmed')`;
const paidSql = (key: string) => `exists (select 1 from manual_payments p where p.claim_key in (${key}, 'cash:' || ${key}) and p.entry_type = 'payment')`;
const maybeSql = (key: string) => `exists (select 1 from billing_gateway_claims c where c.idempotency_key = ${key} and ${CLAIM_MAY_HAVE_PAID})`;
/** SQL: a held use nobody will finish. Older than 15 minutes, no card claim that may have paid, no payment. */
const STALE_HOLD = `(u.status = 'held' and u.created_at < now() - interval '15 minutes' and not ${maybeSql('u.sale_key')} and not ${paidSql('u.sale_key')})`;
const NOT_PAID = 'system:not_paid';
const RETURNED = 'system:returned';
const REPLACED = 'system:replaced';

export const discountsOn = (db: Pick<Sql, 'query'>) => featureOn(db as Sql, 'shop_discounts');
export const discountsOff = (nothing = 'Nothing was saved.') => new CrmError(409, 'discounts_off', `Discounts are not on yet. ${nothing}`);

/**
 * How a login reads for discounts. Null: not a staff login. A login nobody gave a role is a guess,
 * and a guessed lead is not enough, so it reads as front desk. An owner of only some schools reads as
 * a school lead, as for cash.
 */
export function discountRole(actor: Actor, isManager: boolean): DiscountRole | null {
  if ((actor.role !== 'admin' && actor.role !== 'staff') || actor.viewAs) return null;
  if (isOwner(actor)) return 'owner';
  if (isManager) return 'manager';
  if (actor.roleAssumed === true) return 'front_desk';
  const role = platformRoleOf(actor);
  if (role === 'family') return null;
  if (role === 'front_desk' || role === 'coach') return role;
  return 'school_lead';
}

/** On the discount admin list. The email must be one Google has verified, as for every list of names. */
export async function isDiscountManager(db: Pick<Sql, 'query'>, actor: Actor): Promise<boolean> {
  if ((actor.role !== 'admin' && actor.role !== 'staff') || actor.viewAs || actor.emailVerified !== true) return false;
  const email = String(actor.email || '').trim().toLowerCase();
  if (!email) return false;
  return !!(await db.query(`select 1 from shop_discount_admins where email = $1`, [email])).rowCount;
}

/**
 * On the second, shorter list: who may give by hand. Only a login on it may give a discount or a free
 * item with no rule, give a rule's item again over its limit, and take a free item back. An owner or a
 * discount manager who is not on it may not. The list starts empty. Like the other list, the email
 * must be one Google has verified, and a login that is viewing as someone else never counts.
 */
export async function isHandGiver(db: Pick<Sql, 'query'>, actor: Actor | null | undefined): Promise<boolean> {
  if (!actor || (actor.role !== 'admin' && actor.role !== 'staff') || actor.viewAs || actor.emailVerified !== true) return false;
  const email = String(actor.email || '').trim().toLowerCase();
  if (!email) return false;
  return !!(await db.query(`select 1 from shop_discount_givers where email = $1`, [email])).rowCount;
}
/** What a login that is not on that list reads. The caller adds what did not happen. */
export const HAND_ONLY = 'Only a person on the list "Who may give by hand and take back" can do this. An owner changes that list on Inventory.';

export async function roleOf(db: Pick<Sql, 'query'>, actor: Actor): Promise<DiscountRole | null> {
  return discountRole(actor, await isDiscountManager(db, actor));
}
export const isBoss = (role: DiscountRole | null) => role === 'owner' || role === 'manager';

// ---------------------------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------------------------

const RULE_SQL = `
  select r.id::text as id, r.name, r.code, r.kind, r.percent, r.amount_cents, r.amount_per, r.cap_cents, r.cap_style, r.applies_to, r.brand,
         r.location_ids, r.audience, r.plan_groups, r.member_id::text as member_id, r.per_member_limit, r.total_limit, r.pieces_per_use,
         to_char(r.starts_on, 'YYYY-MM-DD') as starts_on, to_char(r.ends_on, 'YYYY-MM-DD') as ends_on, r.apply_roles, r.reason_required,
         r.email_family, r.system_key, r.active, r.created_by, r.updated_by, r.updated_at,
         coalesce((select json_agg(json_build_object('id', t.id, 'target', t.target, 'category', t.category, 'productGroup', t.product_group,
                     'itemId', t.item_id, 'variant', t.variant, 'customProduct', t.custom_product, 'customStyle', t.custom_style) order by t.added_at, t.id)
                     from shop_discount_rule_targets t where t.rule_id = r.id), '[]'::json) as targets
    from shop_discount_rules r`;

const num = (value: unknown) => (value == null ? null : Number(value));

function ruleFrom(row: Record<string, any>): Rule {
  const targets = (typeof row.targets === 'string' ? JSON.parse(row.targets) : row.targets || []) as any[];
  return {
    id: String(row.id), name: String(row.name), code: row.code ? String(row.code) : null, kind: row.kind,
    percent: num(row.percent), amountCents: num(row.amount_cents), amountPer: row.amount_per || null, capCents: num(row.cap_cents), capStyle: row.cap_style || null,
    appliesTo: row.applies_to, brand: row.brand, locationIds: (row.location_ids || []).map(String),
    audience: row.audience, planGroups: (row.plan_groups || []).map(String), memberId: row.member_id ? String(row.member_id) : null,
    perMemberLimit: num(row.per_member_limit), totalLimit: num(row.total_limit), piecesPerUse: num(row.pieces_per_use),
    startsOn: row.starts_on || null, endsOn: row.ends_on || null, applyRoles: (row.apply_roles || []).map(String),
    reasonRequired: row.reason_required === true, emailFamily: row.email_family === true, systemKey: row.system_key || null, active: row.active === true,
    createdBy: row.created_by || null, updatedBy: row.updated_by || null, updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    targets: targets.map(one => ({
      id: String(one.id), target: one.target, category: one.category ?? null, productGroup: one.productGroup ?? null,
      itemId: one.itemId ? String(one.itemId) : null, variant: one.variant ?? null, customProduct: one.customProduct ?? null, customStyle: one.customStyle ?? null,
    })),
  };
}

export async function loadRules(db: Pick<Sql, 'query'>, by: { ids?: string[]; code?: string; all?: boolean; lock?: boolean } = { all: true }): Promise<Rule[]> {
  if (by.lock) {
    // The lock is taken on the rule rows alone, in one order, so two sales never wait on each other.
    await db.query(`select id from shop_discount_rules where id = any($1::uuid[]) order by id for update`, [by.ids || []]);
  }
  const where = by.ids ? `where r.id = any($1::uuid[])` : by.code ? `where r.code = $1` : '';
  const rows = (await db.query(`${RULE_SQL} ${where} order by r.active desc, r.name, r.id`, by.ids ? [by.ids] : by.code ? [by.code] : [])).rows;
  return rows.map(ruleFrom);
}

export async function ruleBySystemKey(db: Pick<Sql, 'query'>, key: 'adp_weapon' | 'adp_uniform'): Promise<Rule | null> {
  const row = (await db.query(`${RULE_SQL} where r.system_key = $1`, [key])).rows[0];
  return row ? ruleFrom(row) : null;
}

export const normalizeCode = (raw: unknown) => String(raw == null ? '' : raw).trim().toUpperCase().slice(0, 24);
export const brandOf = (locationId: string) => (locationId.startsWith('goninja') ? 'goninja' : 'lvlup');
const day = (value: string) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric' }).format(new Date(`${value}T12:00:00Z`));
const chicagoDay = (value: string | Date) => chicagoToday(new Date(value));

/** Why this rule cannot be used at this school by this login today, or null. Says nothing about the item or the student. */
export function ruleProblem(rule: Rule, at: { locationId: string; on: string; role: DiscountRole | null }): string | null {
  if (!rule.active) return `${rule.name} is turned off.`;
  if (rule.startsOn && at.on < rule.startsOn) return `${rule.name} starts on ${day(rule.startsOn)}.`;
  if (rule.endsOn && at.on > rule.endsOn) return `${rule.name} ended on ${day(rule.endsOn)}.`;
  if ((rule.brand !== 'both' && rule.brand !== brandOf(at.locationId)) || (rule.locationIds.length && !rule.locationIds.includes(at.locationId))) {
    return `${rule.name} is not for this school.`;
  }
  if (!isBoss(at.role) && (!at.role || !rule.applyRoles.includes(at.role))) return `${rule.name} is not on your login. Ask an owner or a discount manager.`;
  return null;
}

/** Whether a rule covers this item in this size. A free rule never follows a category or a product group. */
export function covers(rule: Rule, thing: Thing, variant: string): boolean {
  if (thing.kind === 'item' && thing.category === GIFT_CARDS) return false;
  if (rule.appliesTo === 'all') return rule.kind !== 'comp';
  return rule.targets.some(target => {
    if (target.target === 'custom') return thing.kind === 'custom' && thing.product === target.customProduct && (!target.customStyle || target.customStyle === thing.style);
    if (thing.kind !== 'item') return false;
    if (target.target === 'category') return rule.kind !== 'comp' && !!target.category && target.category === thing.category;
    if (target.target === 'group') return rule.kind !== 'comp' && !!target.productGroup && target.productGroup === thing.group;
    if (target.target === 'item') return target.itemId === thing.id;
    // The size has to be one the item really has. The page's text alone is never trusted.
    return target.itemId === thing.id && sameText(target.variant, variant) && thing.sizes.some(size => sameText(size, variant));
  });
}

/** What each line of the cart is, by its SKU or id. Null for a line that cannot carry a discount. */
export async function cartThings(db: Pick<Sql, 'query'>, lines: Array<{ kind?: string; refId?: string }>): Promise<Array<Thing | null>> {
  const refs = [...new Set(lines.filter(line => line.kind === 'item' && line.refId).map(line => String(line.refId)))];
  if (!refs.length) return lines.map(() => null);
  const rows = (await db.query(
    `select id::text as id, sku, name, category, product_group, variants, active from pro_shop_items where sku = any($1::text[]) or id::text = any($1::text[])`, [refs])).rows;
  const missing = refs.filter(ref => !rows.some(row => row.sku === ref || row.id === ref));
  const customs = missing.length ? await loadCustoms(db, missing) : new Map();
  return lines.map((line): Thing | null => {
    if (line.kind !== 'item' || !line.refId) return null;
    const row = rows.find(one => one.sku === line.refId || one.id === line.refId);
    if (row) {
      return { kind: 'item', id: String(row.id), sku: String(row.sku), name: String(row.name), category: String(row.category || ''), group: row.product_group ? String(row.product_group) : null, sizes: variantLabels(row.variants), active: row.active === true };
    }
    const custom = customs.get(String(line.refId).toLowerCase()) || customs.get(String(line.refId));
    if (!custom) return null;
    return { kind: 'custom', id: String(custom.id), product: custom.product, style: custom.product === 'uniform' ? String(custom.choices?.style || '') || null : null, name: custom.name, variant: custom.variant };
  });
}

/** Today's price of the standard uniform of a style: the style with no paid extras. Null when the price list cannot say. */
export function standardUniformCents(prices: PriceRow[], style: string): number | null {
  const row = prices.find(price => price.product === 'uniform' && price.part === 'style' && price.code === style);
  if (!row?.active || !row.sizes?.length) return null;
  try { return priceCustom(prices, 'uniform', { style, size: row.sizes[0], collar: 'none', lettering: 'standard', patch: 'none' }).priceCents; }
  catch { return null; }
}

// ---------------------------------------------------------------------------------------------
// Counting
// ---------------------------------------------------------------------------------------------

/** How often this student used this rule: sales that are held or done, and marks. `last` is the newest of them. */
export async function usedBy(db: Pick<Sql, 'query'>, ruleId: string, memberId: string, exceptSaleKey: string | null = null): Promise<{ count: number; last: { on: string; how: string } | null }> {
  const uses = (await db.query(
    `select u.sale_key, min(u.created_at) as at from shop_discount_uses u
      where u.rule_id = $1 and u.member_id = $2 and u.status in ('held', 'applied') and u.sale_key is distinct from $3 and not ${STALE_HOLD}
      group by u.sale_key order by 2 desc`, [ruleId, memberId, exceptSaleKey])).rows;
  const marks = (await db.query(
    `select added_at as at, why from shop_discount_marks where rule_id = $1 and member_id = $2 and removed_at is null`, [ruleId, memberId])).rows;
  const all = [...uses.map(row => ({ at: new Date(row.at), how: 'sale' })), ...marks.map(row => ({ at: new Date(row.at), how: String(row.why) }))]
    .sort((a, b) => b.at.getTime() - a.at.getTime());
  return { count: all.length, last: all.length ? { on: chicagoDay(all[0].at), how: all[0].how } : null };
}

/** How often this rule was used by anyone: sales that are held or done. */
export async function usedInAll(db: Pick<Sql, 'query'>, ruleId: string, exceptSaleKey: string | null = null): Promise<number> {
  return Number((await db.query(
    `select count(distinct u.sale_key)::int as n from shop_discount_uses u
      where u.rule_id = $1 and u.status in ('held', 'applied') and u.sale_key is distinct from $2 and not ${STALE_HOLD}`, [ruleId, exceptSaleKey])).rows[0].n);
}

const pieces = (count: number) => `${count} ${count === 1 ? 'item' : 'items'}`;
const often = (count: number) => (count === 1 ? 'once' : count === 2 ? 'twice' : `${count} times`);

/** The limits of every rule on these lines, against the database. One use is one rule on one sale. */
async function assertLimits(db: Pick<Sql, 'query'>, rules: Rule[], uses: Array<{ ruleId: string | null; qty: number; overLimit?: boolean }>, memberId: string | null, saleKey: string | null): Promise<void> {
  for (const rule of rules) {
    const mine = uses.filter(use => use.ruleId === rule.id);
    if (!mine.length) continue;
    if (rule.piecesPerUse != null && mine.reduce((sum, use) => sum + use.qty, 0) > rule.piecesPerUse) {
      throw badDiscount(mine.some(use => use.qty > rule.piecesPerUse!)
        ? `${rule.name} covers ${pieces(rule.piecesPerUse)} in a sale. Put ${pieces(rule.piecesPerUse)} on a line of its own.`
        : `${rule.name} covers ${pieces(rule.piecesPerUse)} in a sale. Remove it from the other line.`);
    }
    if (mine.every(use => use.overLimit)) continue;
    if (rule.perMemberLimit != null) {
      if (!memberId) throw badDiscount(`Pick the student first. ${rule.name} is ${often(rule.perMemberLimit)} per student.`);
      const had = await usedBy(db, rule.id, memberId, saleKey);
      if (had.count + 1 > rule.perMemberLimit) {
        throw badDiscount(had.last?.how === 'sale' ? `This student already had the ${rule.name} on ${day(had.last.on)}.` : `This student is marked as already given the ${rule.name}.`, 'discount_used', 409);
      }
    }
    if (rule.totalLimit != null && (await usedInAll(db, rule.id, saleKey)) + 1 > rule.totalLimit) {
      throw badDiscount(`${rule.name} has been used ${often(rule.totalLimit)}. That is all it allows.`, 'discount_used', 409);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The amount off each line of a cart
// ---------------------------------------------------------------------------------------------

/**
 * The amount off every line, in the order the lines came. Writes nothing.
 *
 * One discount per line. A discount picked for a line wins. A typed code then goes on the other
 * lines it covers, in cart order, as far as its pieces allow. The pieces of a rule are counted over
 * the whole cart first, then its uses in the database. A dollars-off-the-sale rule is applied once.
 * A line whose amount off comes to 0 gets no discount and no use.
 */
export async function applyDiscounts(db: Pick<Sql, 'query'>, input: ApplyInput): Promise<Applied[]> {
  const { lines, locationId, on } = input;
  const asks = readAsks(input.asks, lines.length);
  const code = normalizeCode(input.code);
  if (!asks.length && !code) return lines.map(() => ({ offCents: 0, discount: null, use: null }));
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Choose the school making the sale.');
  let role: DiscountRole | null = 'owner';
  if (!input.system) {
    if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
    if (!canSeeLocation(input.actor, locationId)) throw new CrmError(403, 'forbidden', 'That school is outside your access.');
    role = await roleOf(db, input.actor);
    if (!role) throw new CrmError(403, 'forbidden', 'Staff only.');
  }
  // Giving by hand and going over a limit are for the people on the short list only. An owner or a
  // discount manager who is not on it is refused, and so is an automatic order. Asked once, when needed.
  let hand: boolean | null = null;
  const mayHand = async () => {
    if (hand == null) hand = input.system ? false : await isHandGiver(db, input.actor);
    return hand;
  };
  const things = await cartThings(db, lines);
  const picked = [...new Set(asks.flatMap(ask => (ask.ruleId ? [ask.ruleId] : [])))];
  const rules = new Map((picked.length ? await loadRules(db, { ids: picked }) : []).map(rule => [rule.id, rule]));
  let typed: Rule | null = null;
  if (code) {
    typed = /^[A-Z0-9]{3,24}$/.test(code) ? (await loadRules(db, { code }))[0] || null : null;
    if (!typed) throw badDiscount('That code was not found. Check the letters and try again.');
    rules.set(typed.id, typed);
  }

  // The student, once, for every rule that asks who it is for.
  const memberId = input.memberId ? String(input.memberId) : null;
  let member: { familyId: string | null } | null = null;
  const needsMember = [...rules.values()].some(rule => rule.audience !== 'anyone' || rule.perMemberLimit != null);
  if (memberId && needsMember) {
    const row = /^[0-9a-f-]{36}$/i.test(memberId) ? (await db.query(`select location_id, family_id::text as family_id from members where id = $1`, [memberId])).rows[0] : null;
    if (!row || (!input.system && !canSeeLocation(input.actor!, String(row.location_id || '')))) throw new CrmError(404, 'member_not_found', 'That member is not in this CRM.');
    member = { familyId: row.family_id ? String(row.family_id) : null };
  }
  const tiers = new Map<string, boolean>();
  const onGroups = async (rule: Rule) => {
    const key = [...rule.planGroups].sort().join(',');
    if (!tiers.has(key)) tiers.set(key, (await onTier(db as Sql, [memberId!], rule.planGroups, on)).has(memberId!));
    return tiers.get(key)!;
  };
  const checked = new Set<string>();
  /** The checks that are about the rule, the login and the student. Once per rule. */
  const assertRule = async (rule: Rule) => {
    if (checked.has(rule.id)) return;
    const problem = ruleProblem(rule, { locationId, on, role });
    if (problem) throw badDiscount(problem);
    if (rule.audience !== 'anyone') {
      if (!memberId || !member) {
        throw badDiscount(`Pick the student first. ${rule.audience === 'tiers' ? `${rule.name} is only for students on ${rule.planGroups.map(planGroupName).join(' or ')}.` : rule.audience === 'one_member' ? `${rule.name} is for one student.` : `${rule.name} is for members.`}`);
      }
      if (rule.audience === 'tiers' && !await onGroups(rule)) throw badDiscount(`${rule.name} is only for students on ${rule.planGroups.map(planGroupName).join(' or ')}.`);
      if (rule.audience === 'one_member' && rule.memberId !== memberId.toLowerCase()) throw badDiscount(`${rule.name} is for another student.`);
    }
    if (rule.perMemberLimit != null && !memberId) throw badDiscount(`Pick the student first. ${rule.name} is ${often(rule.perMemberLimit)} per student.`);
    checked.add(rule.id);
  };
  const cannot = () => badDiscount('This item cannot take a discount.');
  const thingAt = (index: number): Thing => {
    const thing = things[index];
    if (!thing || (thing.kind === 'item' && thing.category === GIFT_CARDS)) throw cannot();
    // An item that was taken out of the shop is covered by no discount, also when the page is old.
    if (thing.kind === 'item' && !thing.active) throw badDiscount(`${thing.name} is not sold in the shop now. It cannot take a discount.`);
    return thing;
  };

  // 1. What is picked for each line.
  type Slot = { rule: Rule | null; pick: Picked; reason: string | null; overLimit: boolean };
  const slots: Array<Slot | null> = lines.map(() => null);
  let caps: PriceRow[] | null = null;
  const pickOf = async (rule: Rule): Promise<Picked> => {
    let capCents = rule.capCents;
    if (rule.capStyle) {
      caps = caps || await readPrices(db as Sql);
      capCents = standardUniformCents(caps, rule.capStyle);
      if (capCents == null) throw badDiscount(`The price list has no standard price for the uniform ${rule.name} goes by. Ask a discount manager.`);
    }
    return { key: rule.id, kind: rule.kind, percent: rule.percent, amountCents: rule.amountCents, per: rule.amountPer, capCents };
  };
  for (const ask of asks) {
    const thing = thingAt(ask.line);
    const reason = cleanReason(ask.reason);
    if ((ask.overLimit || ask.manual) && !await mayHand()) throw badDiscount(HAND_ONLY, 'forbidden', 403);
    if (ask.overLimit && !reason) throw badDiscount('Type a reason of 3 to 200 letters to give another one.');
    if (ask.manual) {
      if (!reason) throw badDiscount('Type a reason of 3 to 200 letters.');
      slots[ask.line] = { rule: null, pick: manualPick(ask.manual, `hand:${ask.line}`), reason, overLimit: false };
      continue;
    }
    const rule = rules.get(ask.ruleId!);
    if (!rule) throw badDiscount('That discount is not on the list any more. Refresh the page.');
    await assertRule(rule);
    if (!covers(rule, thing, String(lines[ask.line].variant || ''))) throw badDiscount(`${rule.name} does not cover ${thing.name}.`);
    if (rule.reasonRequired && !reason) throw badDiscount(`Type a reason of 3 to 200 letters for ${rule.name}.`);
    slots[ask.line] = { rule, pick: await pickOf(rule), reason: reason || null, overLimit: ask.overLimit === true };
  }
  // 2. The typed code, on the other lines it covers.
  if (typed) {
    await assertRule(typed);
    const reason = cleanReason(asks.find(ask => ask.ruleId === typed!.id)?.reason);
    let left = typed.piecesPerUse == null ? Infinity : typed.piecesPerUse - slots.reduce((sum, slot, index) => sum + (slot?.rule?.id === typed!.id ? lines[index].qty : 0), 0);
    let fits = 0;
    let tooBig = false;
    for (const [index, line] of lines.entries()) {
      const thing = things[index];
      if (slots[index] || !thing || (thing.kind === 'item' && !thing.active) || !covers(typed, thing, String(line.variant || ''))) continue;
      fits += 1;
      if (line.qty > left) { tooBig = true; continue; }
      if (typed.reasonRequired && !reason) throw badDiscount(`${typed.name} needs a reason. Pick it on the item and type why.`);
      slots[index] = { rule: typed, pick: await pickOf(typed), reason: reason || null, overLimit: false };
      left -= line.qty;
    }
    if (!slots.some(slot => slot?.rule?.id === typed!.id)) {
      throw badDiscount(!fits ? `${typed.name} does not cover anything in this sale.`
        : tooBig ? `${typed.name} covers ${pieces(typed.piecesPerUse!)} in a sale. Put ${pieces(typed.piecesPerUse!)} on a line of its own.`
        : `${typed.name} does not cover anything in this sale.`);
    }
  }

  // 3. The math. Then a line with nothing off drops out and counts as no use.
  const offs = offsFor(lines.map(line => ({ unitCents: line.amountCents, qty: line.qty })), slots.map(slot => slot?.pick || null));
  const live = slots.map((slot, index) => (slot && offs[index] > 0 ? slot : null));

  // 4. Counting: the pieces of a rule over the whole cart, then its uses in the database.
  const used = [...new Set(live.flatMap(slot => (slot?.rule ? [slot.rule] : [])))];
  await assertLimits(db, used, live.flatMap((slot, index) => (slot?.rule ? [{ ruleId: slot.rule.id, qty: lines[index].qty, overLimit: slot.overLimit }] : [])), memberId, input.saleKey || null);

  // 5. What is discounted is what leaves the shelf.
  const taken = new Set<number>();
  const changed = () => badDiscount('The items in this sale changed. Refresh the page and try again.');
  return lines.map((line, index): Applied => {
    const slot = live[index];
    if (!slot) return { offCents: 0, discount: null, use: null };
    const thing = things[index]!;
    const stockLine = Number(line.stockLine);
    if (line.stockLine == null || !Number.isInteger(stockLine) || stockLine < 0 || stockLine > 999 || taken.has(stockLine)) throw changed();
    taken.add(stockLine);
    const variant = String(line.variant || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (input.stock) {
      const entry = input.stock[stockLine];
      if (!entry || String(entry.itemId).toLowerCase() !== thing.id.toLowerCase() || Number(entry.qty) !== line.qty || !sameText(entry.variant, variant)) throw changed();
    }
    const offCents = offs[index];
    const listCents = line.amountCents * line.qty;
    const name = slot.rule ? slot.rule.name : MANUAL_NAMES[slot.pick.kind];
    const code2 = slot.rule?.code || null;
    return {
      offCents,
      discount: { ruleId: slot.rule?.id || null, name, code: code2, kind: slot.pick.kind, offCents, reason: slot.reason },
      use: {
        stockLine, itemId: thing.kind === 'item' ? thing.id : null, customOrderId: thing.kind === 'custom' ? thing.id : null,
        refId: String(line.refId || '').slice(0, 64), description: String(line.description || '').slice(0, 200), itemName: thing.name.slice(0, 200), variant,
        qty: line.qty, listUnitCents: line.amountCents, listCents, offCents, paidCents: listCents - offCents,
        ruleId: slot.rule?.id || null, ruleName: name, code: code2, kind: slot.pick.kind, reason: slot.reason, ...(slot.overLimit ? { overLimit: true } : {}),
      },
    };
  });
}

// ---------------------------------------------------------------------------------------------
// The record
// ---------------------------------------------------------------------------------------------

const signature = (uses: Array<{ stockLine: number; ruleId: string | null; itemId: string | null; customOrderId: string | null; variant: string; qty: number; offCents: number }>) =>
  JSON.stringify(uses.map(use => [use.stockLine, use.ruleId || '', use.itemId || use.customOrderId || '', use.variant.toLowerCase(), use.qty, use.offCents]).sort((a, b) => Number(a[0]) - Number(b[0])));

const finished = () => new CrmError(409, 'sale_finished', 'This sale is already finished.');

type Mode = 'hold' | 'applied' | 'free';

/** Write the sale and its lines, inside the caller's transaction. Returns true when the same rows were already there. */
async function writeRecord(client: Sql, input: SaleRecord, mode: Mode): Promise<boolean> {
  const { saleKey, uses } = input;
  if (!/^[A-Za-z0-9:_-]{8,80}$/.test(saleKey)) throw new CrmError(400, 'bad_key', 'This sale has no sale number. Refresh the page and try again. Nothing was charged.');
  if (mode === 'free' && input.priced.totalCents !== 0) throw badDiscount('This sale is not free. Take the payment at the register.');
  // One writer per sale number.
  await client.query(`select pg_advisory_xact_lock(hashtextextended('shop_discount_sale:' || $1, 0))`, [saleKey]);
  const old = (await client.query(
    `select s.status, s.total_cents, s.member_id::text as member_id, ${maybeSql('s.sale_key')} as maybe, ${paidSql('s.sale_key')} as paid from shop_discount_sales s where s.sale_key = $1`, [saleKey])).rows[0];
  if (old) {
    const before = (await client.query(
      `select stock_line, rule_id::text as rule_id, item_id::text as item_id, custom_order_id::text as custom_order_id, variant, qty, off_cents
         from shop_discount_uses where sale_key = $1 and status <> 'void'`, [saleKey])).rows
      .map(row => ({ stockLine: Number(row.stock_line), ruleId: row.rule_id || null, itemId: row.item_id || null, customOrderId: row.custom_order_id || null, variant: String(row.variant || ''), qty: Number(row.qty), offCents: Number(row.off_cents) }));
    const same = signature(before) === signature(uses) && Number(old.total_cents) === input.priced.totalCents
      && String(old.member_id || '') === String(input.memberId || '').toLowerCase();
    if (old.status === 'done') {
      if (same && mode !== 'hold') return true;
      throw finished();
    }
    if (old.status === 'held') {
      if (same && mode === 'hold') return true;
      // A card may have been charged for the cart that was held. Its rows are not replaced by another cart.
      // Cash and a free sale write their own rows in this same transaction, so only a hold asks about a payment.
      if (!same && (old.maybe || (mode === 'hold' && old.paid))) throw new CrmError(409, 'sale_unclear', 'A card may already have been charged for this sale. Look it up before you try again. Nothing was charged.');
    }
  }
  if (!uses.length && mode !== 'free') {
    // This sale number is now used with no discount. What was held for it before is not a use. Neither is
    // what an earlier try left as not paid: the payment that follows is for this cart, so it must never
    // bring those rows back.
    await client.query(
      `update shop_discount_uses set status = 'void', void_by = $2, void_at = coalesce(void_at, now()), void_reason = 'The sale went on without it'
        where sale_key = $1 and (status = 'held' or (status = 'void' and void_by = $3))`, [saleKey, REPLACED, NOT_PAID]);
    await client.query(`update shop_discount_sales set status = 'void', settled_at = now() where sale_key = $1 and status = 'held'`, [saleKey]);
    return false;
  }
  const ruleIds = [...new Set(uses.flatMap(use => (use.ruleId ? [use.ruleId] : [])))];
  const limited = (await loadRules(client, { ids: ruleIds, lock: true })).filter(rule => rule.perMemberLimit != null || rule.totalLimit != null || rule.piecesPerUse != null);
  await assertLimits(client, limited, uses, input.memberId, saleKey);

  const p = input.priced;
  const to = mode === 'hold' ? 'held' : 'done';
  await client.query(`delete from shop_discount_uses where sale_key = $1`, [saleKey]);
  await client.query(
    `insert into shop_discount_sales (sale_key, location_id, member_id, family_id, buyer_name, source, list_cents, off_cents, paid_cents, tax_cents, total_cents, tax_rate_milli, status, actor_email, settled_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, case when $13 = 'done' then now() end)
     on conflict (sale_key) do update set location_id = excluded.location_id, member_id = excluded.member_id, family_id = excluded.family_id, buyer_name = excluded.buyer_name,
       source = excluded.source, list_cents = excluded.list_cents, off_cents = excluded.off_cents, paid_cents = excluded.paid_cents, tax_cents = excluded.tax_cents,
       total_cents = excluded.total_cents, tax_rate_milli = excluded.tax_rate_milli, status = excluded.status, actor_email = excluded.actor_email,
       settled_at = excluded.settled_at, created_at = now()`,
    [saleKey, input.locationId, input.memberId, input.familyId, String(input.buyerName || '').replace(/\s+/g, ' ').trim().slice(0, 80), input.source,
      p.subtotalCents, p.discountCents, p.priceCents, p.taxCents, p.totalCents, p.taxRateMilli, to, input.actorEmail]);
  for (const use of uses) {
    await client.query(
      `insert into shop_discount_uses (sale_key, stock_line, rule_id, rule_name, code, kind, location_id, member_id, family_id, item_id, custom_order_id, ref_id, description,
         item_name, variant, qty, list_unit_cents, list_cents, off_cents, paid_cents, reason, over_limit, actor_email, source, status)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25)`,
      [saleKey, use.stockLine, use.ruleId, use.ruleName, use.code, use.kind, input.locationId, input.memberId, input.familyId, use.itemId, use.customOrderId, use.refId, use.description,
        use.itemName, use.variant, use.qty, use.listUnitCents, use.listCents, use.offCents, use.paidCents, use.reason, use.overLimit === true, input.actorEmail, input.source, mode === 'hold' ? 'held' : 'applied']);
  }
  const audit = (action: string, detail: Record<string, unknown>) => client.query(
    `insert into audit_log (actor_email, action, entity_type, location_id, detail) values ($1, $2, 'shop_discount_sale', $3, $4::jsonb)`,
    [input.actorEmail, action, input.locationId, JSON.stringify({ saleKey, memberId: input.memberId, source: input.source, ...detail })]);
  for (const use of uses.filter(one => !one.ruleId || one.overLimit)) {
    await audit('shop_manual_discount', { stockLine: use.stockLine, item: use.itemName, variant: use.variant, qty: use.qty, kind: use.kind, ruleName: use.ruleName, listCents: use.listCents, offCents: use.offCents, reason: use.reason, overLimit: use.overLimit === true, status: mode === 'hold' ? 'held' : 'applied' });
  }
  if (mode === 'free') {
    await audit('shop_free_sale', { listCents: p.subtotalCents, offCents: p.discountCents, lines: uses.map(use => ({ stockLine: use.stockLine, item: use.itemName, variant: use.variant, qty: use.qty, ruleName: use.ruleName, offCents: use.offCents, reason: use.reason })) });
  }
  return false;
}

/**
 * Right before a card is charged: hold the uses so they count toward the limits. One short
 * transaction. On a sale number that is void, or held with no claim that may have paid and no payment,
 * the rows are replaced. On a finished one it refuses. The same rows again do nothing.
 */
export async function holdDiscounts(db: SqlPool, input: SaleRecord): Promise<void> {
  await withTx(db, client => writeRecord(client, input, 'hold'));
}

/** Cash and check: the rows are written as applied inside the caller's transaction, so they exist only if the money row does. Safe to repeat. */
export async function recordApplied(client: Sql, input: SaleRecord): Promise<void> {
  await writeRecord(client, input, 'applied');
}

/** A sale that comes to $0.00: the rows are written as done inside the caller's transaction. `already` is true for the same sale sent twice. */
export async function recordFreeSale(client: Sql, input: SaleRecord): Promise<{ already: boolean }> {
  return { already: await writeRecord(client, input, 'free') };
}

/**
 * After the card answered. done: held uses are applied, and a sale that was voided as not paid comes
 * back. void: held uses are voided. Safe to repeat. A finished sale is never voided here, and a use
 * staff took back or that was returned stays void.
 *
 * Call it with done only for the try that held these rows. A sale number that went on with no
 * discount, or with other ones, has had its old rows marked as replaced by writeRecord, and those
 * never come back.
 */
export async function settleDiscounts(db: Pick<Sql, 'query'>, saleKey: string, to: 'done' | 'void', why?: string): Promise<void> {
  if (to === 'done') {
    await db.query(
      `update shop_discount_uses set status = 'applied', void_by = null, void_at = null, void_reason = null
        where sale_key = $1 and (status = 'held' or (status = 'void' and void_by = $2))`, [saleKey, NOT_PAID]);
    // Only a sale that has a use on it is finished here. One whose rows were all let go stays void.
    await db.query(
      `update shop_discount_sales s set status = 'done', settled_at = now() where s.sale_key = $1 and s.status <> 'done'
          and exists (select 1 from shop_discount_uses u where u.sale_key = s.sale_key and u.status = 'applied')`, [saleKey]);
    return;
  }
  await db.query(
    `update shop_discount_uses set status = 'void', void_by = $2, void_at = now(), void_reason = $3 where sale_key = $1 and status = 'held'`,
    [saleKey, NOT_PAID, String(why || 'Not paid').slice(0, 200)]);
  await db.query(`update shop_discount_sales set status = 'void', settled_at = now() where sale_key = $1 and status = 'held'`, [saleKey]);
}

/** SQL: the payment saved under this sale number is for the same amounts as the record. */
const samePayment = (s: string) => `(select coalesce(sum(p.amount_cents), 0) = ${s}.paid_cents and coalesce(sum(p.tax_cents), 0) = ${s}.tax_cents
   from manual_payments p where p.claim_key in (${s}.sale_key, 'cash:' || ${s}.sale_key) and p.entry_type = 'payment')`;

/**
 * True when the payment saved under this sale number is for the cart of the record, and not only for
 * the same total. Every use that was paid for has its own ledger line with that amount, and every
 * use still points at the same item, size and count in the sale's stock list. A sale number that
 * was paid for other items fails here, also when the totals happen to be equal.
 */
async function paidForThisCart(db: Pick<Sql, 'query'>, saleKey: string): Promise<boolean> {
  const uses = (await db.query(
    `select stock_line, coalesce(item_id::text, custom_order_id::text) as thing, ref_id, description, variant, qty, paid_cents
       from shop_discount_uses where sale_key = $1 and (status in ('held', 'applied') or (status = 'void' and void_by = $2)) order by stock_line`, [saleKey, NOT_PAID])).rows;
  if (!uses.length) return false;
  const ledger = (await db.query(
    `select ref_id, description, coalesce(qty, 1) as qty, amount_cents from manual_payments
      where claim_key in ($1, 'cash:' || $1) and entry_type = 'payment' order by line_no`, [saleKey])).rows
    .map(row => ({ refId: row.ref_id == null ? '' : String(row.ref_id), description: String(row.description || ''), qty: Number(row.qty), amountCents: Number(row.amount_cents) }));
  const lines = matchPaidUses(ledger, uses.map(use => ({ refId: String(use.ref_id || ''), description: String(use.description || ''), qty: Number(use.qty), paidCents: Number(use.paid_cents) })));
  if (uses.some((use, index) => Number(use.paid_cents) > 0 && lines[index] < 0)) return false;
  const stock = (await db.query(`select lines from pro_shop_sale_stock where sale_key = $1`, [saleKey])).rows[0]?.lines as StockEntry[] | undefined;
  // A sale with no stock list (one the system made) has nothing more to compare.
  if (!stock) return true;
  return uses.every((use) => {
    const entry = stock[Number(use.stock_line)];
    return !!entry && String(entry.itemId).toLowerCase() === String(use.thing || '').toLowerCase() && Number(entry.qty) === Number(use.qty) && sameText(entry.variant, use.variant);
  });
}

/**
 * The daily step. A safety net, not the main path.
 *
 *   held, and the payment is in the ledger for the same cart        done
 *   held, and the payment in the ledger is for another cart         void (the sale went on without it)
 *   held over an hour, clear decline or no card claim               void
 *   held, card claim pending or not confirmed                       left alone. Nobody knows if the card was charged.
 *   void as not paid, and the payment for that cart shows up later  back to applied and done
 *   applied and paid for, and every piece of the line was refunded  void, "Returned". Only a refund that is finished counts.
 *
 * A use with nothing paid is never voided by a refund. Only Take back voids it.
 * Runs with the switch off too, so rows held before a switch-off are still settled.
 */
export async function settleHeldDiscounts(pool: Pick<Sql, 'query'>): Promise<{ done: number; voided: number; back: number; returned: number }> {
  const out = { done: 0, voided: 0, back: 0, returned: 0 };
  try {
    const held = (await pool.query(
      `select s.sale_key, s.created_at < now() - interval '1 hour' as old, ${paidSql('s.sale_key')} as paid, ${samePayment('s')} as same, ${maybeSql('s.sale_key')} as maybe
         from shop_discount_sales s where s.status = 'held' order by s.created_at limit 500`)).rows;
    for (const row of held) {
      if (row.paid && row.same && await paidForThisCart(pool, String(row.sale_key))) { await settleDiscounts(pool, String(row.sale_key), 'done'); out.done += 1; }
      else if (row.paid) { await settleDiscounts(pool, String(row.sale_key), 'void', 'The sale went on without it'); out.voided += 1; }
      else if (!row.maybe && row.old) { await settleDiscounts(pool, String(row.sale_key), 'void'); out.voided += 1; }
    }
    const back = (await pool.query(
      `select s.sale_key from shop_discount_sales s
        where s.status = 'void' and ${paidSql('s.sale_key')} and ${samePayment('s')}
          and exists (select 1 from shop_discount_uses u where u.sale_key = s.sale_key and u.status = 'void' and u.void_by = $1)
        order by s.created_at limit 500`, [NOT_PAID])).rows;
    for (const row of back) {
      // Equal totals are not enough. The payment may be for the same sale number with the free item taken out.
      if (!await paidForThisCart(pool, String(row.sale_key))) continue;
      await settleDiscounts(pool, String(row.sale_key), 'done');
      out.back += 1;
    }
    out.returned = await voidReturned(pool);
  } catch (err) {
    // A database that has not applied 276 has nothing to settle.
    if ((err as { code?: string })?.code !== '42P01') throw err;
  }
  return out;
}

/** A discounted line that was paid for and came back whole is no longer a use, so its limit is free again. */
async function voidReturned(db: Pick<Sql, 'query'>): Promise<number> {
  const sales = (await db.query(
    `select distinct u.sale_key, p.payment_ref::text as payment_ref
       from shop_discount_uses u
       join manual_payments p on p.claim_key in (u.sale_key, 'cash:' || u.sale_key) and p.entry_type = 'payment'
      where u.status = 'applied' and u.paid_cents > 0
        and exists (select 1 from pro_shop_returns r where r.payment_ref = p.payment_ref and r.kind = 'refund' and r.status = 'done')
      limit 500`)).rows;
  let count = 0;
  for (const sale of sales) {
    const ledger = (await db.query(
      `select line_no, coalesce(ref_id, '') as ref_id, coalesce(description, '') as description, coalesce(qty, 1) as qty, amount_cents
         from manual_payments where payment_ref = $1 and entry_type = 'payment' order by line_no`, [sale.payment_ref])).rows;
    const back = new Map<number, number>();
    const returns = (await db.query(`select lines from pro_shop_returns where payment_ref = $1 and kind = 'refund' and status = 'done'`, [sale.payment_ref])).rows;
    for (const row of returns) for (const line of (row.lines || []) as Array<{ lineNo: number; qty: number }>) back.set(Number(line.lineNo), (back.get(Number(line.lineNo)) || 0) + Number(line.qty));
    // A paid use is matched to its ledger line by item, count and the amount paid. Never by number, and
    // never by the item alone: the same item at full price on another line is not this use.
    const uses = (await db.query(
      `select id, ref_id, description, qty, paid_cents, status from shop_discount_uses where sale_key = $1 and paid_cents > 0 order by stock_line`, [sale.sale_key])).rows;
    const lines = matchPaidUses(
      ledger.map(line => ({ refId: String(line.ref_id), description: String(line.description), qty: Number(line.qty), amountCents: Number(line.amount_cents) })),
      uses.map(use => ({ refId: String(use.ref_id || ''), description: String(use.description || ''), qty: Number(use.qty), paidCents: Number(use.paid_cents) })));
    for (const [index, use] of uses.entries()) {
      const match = lines[index] < 0 ? null : ledger[lines[index]];
      if (!match) continue;
      if (use.status !== 'applied' || (back.get(Number(match.line_no)) || 0) < Number(use.qty)) continue;
      const done = await db.query(
        `update shop_discount_uses set status = 'void', void_by = $2, void_at = now(), void_reason = 'Returned' where id = $1 and status = 'applied'`, [use.id, RETURNED]);
      count += done.rowCount || 0;
    }
  }
  return count;
}

export type DiscountLine = {
  stockLine: number; refId: string; description: string; itemName: string; variant: string; qty: number;
  listCents: number; offCents: number; paidCents: number; ruleName: string; kind: string; reason: string | null; status: string;
};

/** Every use of a sale that is not void, held ones too, so a receipt sent before the daily step still has its lines. */
export async function discountLinesFor(db: Pick<Sql, 'query'>, saleKey: string): Promise<DiscountLine[]> {
  try {
    return (await db.query(
      `select stock_line, ref_id, description, item_name, variant, qty, list_cents, off_cents, paid_cents, rule_name, kind, reason, status
         from shop_discount_uses where sale_key = $1 and status <> 'void' order by stock_line`, [saleKey])).rows.map(row => ({
      stockLine: Number(row.stock_line), refId: String(row.ref_id || ''), description: String(row.description || ''), itemName: String(row.item_name), variant: String(row.variant || ''),
      qty: Number(row.qty), listCents: Number(row.list_cents), offCents: Number(row.off_cents), paidCents: Number(row.paid_cents),
      ruleName: String(row.rule_name), kind: String(row.kind), reason: row.reason || null, status: String(row.status),
    }));
  } catch (err) {
    if ((err as { code?: string })?.code === '42P01') return [];
    throw err;
  }
}
