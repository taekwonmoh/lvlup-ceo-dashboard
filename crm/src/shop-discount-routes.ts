/**
 * Pro Shop discounts: the routes for the rules, the price of a cart, and the report.
 *
 *   GET  /v1/pro-shop/discounts?locationId=&memberId=   the rules this login may use here, in words.
 *                                                       For owners and discount managers also every rule.
 *   POST /v1/pro-shop/discounts                         create or change one rule and what it covers
 *   POST /v1/pro-shop/discounts/admins                  owners only: add or remove a discount manager
 *   POST /v1/pro-shop/discounts/givers                  owners only: add or remove a person who may give by hand and take back
 *   GET  /v1/pro-shop/discounts/marks?ruleId=           the students marked as already given
 *   POST /v1/pro-shop/discounts/marks                   mark a student. Still owed is only for a person who may give by hand
 *   POST /v1/pro-shop/discounts/quote                   the price of a cart with its discounts. Writes nothing.
 *   GET  /v1/pro-shop/discounts/report                  see shop-discount-report.ts
 *   GET  /v1/pro-shop/discounts/sales/:saleKey          one discounted or free sale
 *
 * All of them answer { on: false } or 409 discounts_off while crm_feature_flags.shop_discounts is off.
 * Nothing here charges a card, records a payment, or moves stock. The page never sends a price or an
 * amount off for a rule.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { holdsCardNumber } from './card-guard.ts';
import { PLAN_GROUPS } from './class-access.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { tiersOf } from './plan-tier.ts';
import { LOCATION_NAMES, variantLabels } from './pro-shop.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { priceSale } from './sale-pricing.ts';
import { assertShopStaff } from './sale-returns.ts';
import { readPrices, type PriceRow } from './shop-custom.ts';
import { handleDiscountReport } from './shop-discount-report.ts';
import {
  applyDiscounts, APPLY_ROLES, brandOf, discountRole, discountsOff, discountsOn, GIFT_CARDS, HAND_ONLY, isBoss, isHandGiver, loadRules, normalizeCode, roleOf, ruleProblem, usedBy, usedInAll,
  type DiscountRole, type Rule, type Target,
} from './shop-discount-store.ts';
import { discountedTotals, planGroupName, ruleWords, sameText } from './shop-discounts.ts';

type Answer = { status: number; body: unknown };

export function isDiscountPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'pro-shop' || parts[2] !== 'discounts') return false;
  if (parts.length === 3) return method === 'GET' || method === 'POST';
  if (parts.length === 4) return (method === 'POST' && ['admins', 'givers', 'marks', 'quote'].includes(parts[3])) || (method === 'GET' && ['report', 'marks'].includes(parts[3]));
  return method === 'GET' && parts.length === 5 && parts[3] === 'sales';
}

const stop = (message: string, code = 'bad_rule', status = 400) => new CrmError(status, code, `${message} Nothing was saved.`);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// pro-shop.ts imports this file, so its lists are read when they are used and not before.
const schoolIds = () => Object.keys(LOCATION_NAMES);
const clip = (raw: unknown, max: number) => String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

type Item = { id: string; sku: string; name: string; category: string; group: string | null; sizes: string[]; active: boolean; brand: string; priceCents: number };

async function shopItems(db: Pick<Sql, 'query'>): Promise<Item[]> {
  return (await db.query(`select id::text as id, sku, name, category, product_group, variants, active, brand, price_cents from pro_shop_items order by name, id`)).rows.map(row => ({
    id: String(row.id), sku: String(row.sku), name: String(row.name), category: String(row.category || ''), group: row.product_group ? String(row.product_group) : null,
    sizes: variantLabels(row.variants), active: row.active === true, brand: String(row.brand || ''), priceCents: Number(row.price_cents),
  }));
}

/** The price list of custom uniforms and belts, or nothing while migration 264 is not in the database. */
async function customList(db: Pick<Sql, 'query'>): Promise<PriceRow[]> {
  if (!(await db.query(`select to_regclass('public.shop_custom_prices') is not null as here`)).rows[0]?.here) return [];
  return readPrices(db as Sql);
}

function targetName(target: Target, items: Item[], prices: PriceRow[]): string {
  if (target.target === 'category') return `the category ${target.category}`;
  if (target.target === 'group') return `the product ${target.productGroup}`;
  if (target.target === 'custom') {
    const style = target.customStyle ? prices.find(row => row.product === 'uniform' && row.part === 'style' && row.code === target.customStyle)?.label : '';
    return target.customProduct === 'belt' ? 'a custom belt' : style ? `a custom ${style} uniform` : 'a custom uniform';
  }
  const item = items.find(one => one.id === target.itemId);
  const name = item?.name || 'an item that is gone';
  return target.target === 'variant' ? `${name} in ${target.variant}` : name;
}

/** Whether a target matches something that can be sold now. */
function targetLive(rule: Rule, target: Target, items: Item[], prices: PriceRow[]): boolean {
  const sold = items.filter(item => item.active && item.category !== GIFT_CARDS);
  if (target.target === 'category') return rule.kind !== 'comp' && sold.some(item => item.category === target.category);
  if (target.target === 'group') return rule.kind !== 'comp' && sold.some(item => item.group === target.productGroup);
  if (target.target === 'item') return sold.some(item => item.id === target.itemId);
  if (target.target === 'variant') return sold.some(item => item.id === target.itemId && item.sizes.some(size => sameText(size, target.variant)));
  const part = target.customProduct === 'belt' ? 'base' : 'style';
  return prices.some(row => row.active && row.product === target.customProduct && row.part === part && (!target.customStyle || row.code === target.customStyle));
}

function wordsOf(rule: Rule, items: Item[], prices: PriceRow[], memberName: string | null = null): string {
  return ruleWords({
    kind: rule.kind, percent: rule.percent, amountCents: rule.amountCents, amountPer: rule.amountPer, capCents: rule.capCents,
    capStyleName: rule.capStyle ? prices.find(row => row.product === 'uniform' && row.part === 'style' && row.code === rule.capStyle)?.label || rule.capStyle : null,
    appliesTo: rule.appliesTo, covers: rule.targets.map(target => targetName(target, items, prices)),
    audience: rule.audience, planGroups: rule.planGroups, memberName,
    perMemberLimit: rule.perMemberLimit, totalLimit: rule.totalLimit, piecesPerUse: rule.piecesPerUse,
    startsOn: rule.startsOn, endsOn: rule.endsOn, applyRoles: rule.applyRoles, reasonRequired: rule.reasonRequired,
  });
}

/** What the register needs to offer a rule on a line. No code: staff who pick from the list do not need it. */
function deskRule(rule: Rule, items: Item[], prices: PriceRow[]) {
  return {
    id: rule.id, name: rule.name, kind: rule.kind, words: wordsOf(rule, items, prices), hasCode: !!rule.code,
    appliesTo: rule.appliesTo, targets: rule.targets.map(({ id: _id, ...target }) => target),
    audience: rule.audience, planGroups: rule.planGroups, needsStudent: rule.audience !== 'anyone' || rule.perMemberLimit != null,
    perMemberLimit: rule.perMemberLimit, piecesPerUse: rule.piecesPerUse, reasonRequired: rule.reasonRequired, systemKey: rule.systemKey,
  };
}

type MemberAt = { id: string; name: string; firstName: string; locationId: string; familyId: string | null; birthDate: string | null };

async function memberAt(db: Pick<Sql, 'query'>, actor: Actor, memberId: string): Promise<MemberAt> {
  const row = UUID.test(memberId) ? (await db.query(
    `select id::text as id, first_name, last_name, location_id, family_id::text as family_id, to_char(birth_date, 'YYYY-MM-DD') as birth_date from members where id = $1`, [memberId])).rows[0] : null;
  if (!row || !canSeeLocation(actor, String(row.location_id || ''))) throw new CrmError(404, 'member_not_found', 'That member is not in this CRM.');
  return {
    id: String(row.id), name: `${row.first_name || ''} ${row.last_name || ''}`.trim(), firstName: String(row.first_name || '').trim(), locationId: String(row.location_id || ''),
    familyId: row.family_id ? String(row.family_id) : null, birthDate: row.birth_date || null,
  };
}

/** Whole years on this day in Chicago. Null when the birth date is missing or makes no sense. */
export function ageOn(birthDate: string | null, on: string): number | null {
  if (!birthDate || !/^\d{4}-\d{2}-\d{2}$/.test(birthDate) || birthDate > on) return null;
  const age = Number(on.slice(0, 4)) - Number(birthDate.slice(0, 4)) - (on.slice(5) < birthDate.slice(5) ? 1 : 0);
  return age >= 0 && age <= 120 ? age : null;
}

async function readList(pool: SqlPool, actor: Actor, role: DiscountRole, search: URLSearchParams) {
  const locationId = String(search.get('locationId') || '');
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Choose a school.');
  if (!canSeeLocation(actor, locationId)) throw new CrmError(403, 'forbidden', 'That school is outside your access.');
  const on = chicagoToday();
  const [all, items, prices, freeEmailOn] = await Promise.all([loadRules(pool), shopItems(pool), customList(pool), featureOn(pool, 'shop_free_email')]);
  const coversNothing = (rule: Rule) => rule.appliesTo === 'chosen' && !rule.targets.some(target => targetLive(rule, target, items, prices));
  // What the register offers: rules this login may use here today that cover something that is sold.
  const usable = all.filter(rule => !ruleProblem(rule, { locationId, on, role }) && !coversNothing(rule));
  const mayManage = isBoss(role);
  // Giving by hand, going over a limit and Take back are for the people on the short list only.
  const mayHand = await isHandGiver(pool, actor);
  const out: Record<string, unknown> = {
    on: true, locationId, role, mayManage, mayManual: mayHand, mayHand, freeEmailOn,
    rules: usable.map(rule => deskRule(rule, items, prices)),
  };
  // The rules whose limit is used up: in all, and for this student when one is named.
  const usedUp: string[] = [];
  for (const rule of usable) {
    if (rule.totalLimit != null && await usedInAll(pool, rule.id) >= rule.totalLimit) usedUp.push(rule.id);
  }
  const memberId = String(search.get('memberId') || '');
  if (memberId) {
    const member = await memberAt(pool, actor, memberId);
    const groups = (await tiersOf(pool, [member.id], on)).get(member.id) || new Set();
    const owed = [];
    for (const rule of usable) {
      if (rule.perMemberLimit == null) continue;
      const had = await usedBy(pool, rule.id, member.id);
      if (had.count >= rule.perMemberLimit && !usedUp.includes(rule.id)) usedUp.push(rule.id);
      // Owed is a free item a student has coming. A percent or dollars off is offered in `rules`, not owed.
      if (rule.kind !== 'comp') continue;
      if (rule.audience === 'tiers' && !rule.planGroups.some(group => groups.has(group as never))) continue;
      if (rule.audience === 'one_member' && rule.memberId !== member.id) continue;
      if (had.count < rule.perMemberLimit) {
        owed.push({
          ruleId: rule.id, name: rule.name, kind: rule.kind, words: wordsOf(rule, items, prices), left: rule.perMemberLimit - had.count,
          targets: rule.targets.map(({ id: _id, ...target }) => target), systemKey: rule.systemKey,
        });
      }
    }
    // The age is for the size hint of the free weapon. Only a whole number of years leaves the server.
    out.member = { id: member.id, name: member.name, firstName: member.firstName, age: ageOn(member.birthDate, on) };
    out.owed = owed;
  }
  out.usedUp = usedUp;
  if (!mayManage) return out;
  const counts = (await pool.query(
    `select r.id::text as id,
            (select count(distinct u.sale_key)::int from shop_discount_uses u where u.rule_id = r.id and u.status = 'applied') as used,
            (select count(*)::int from shop_discount_marks m where m.rule_id = r.id and m.removed_at is null) as marks
       from shop_discount_rules r`)).rows;
  const names = new Map<string, string>();
  const one = all.flatMap(rule => (rule.memberId ? [rule.memberId] : []));
  if (one.length) for (const row of (await pool.query(`select id::text as id, first_name, last_name from members where id = any($1::uuid[])`, [one])).rows) names.set(String(row.id), `${row.first_name || ''} ${row.last_name || ''}`.trim());
  out.allRules = all.map(rule => {
    const count = counts.find(row => row.id === rule.id);
    return {
      ...rule,
      memberName: rule.memberId ? names.get(rule.memberId) || null : null,
      words: wordsOf(rule, items, prices, rule.memberId ? names.get(rule.memberId) || null : null),
      targets: rule.targets.map(target => ({ ...target, name: targetName(target, items, prices), live: targetLive(rule, target, items, prices) })),
      coversNothing: coversNothing(rule),
      usedCount: Number(count?.used || 0), marksCount: Number(count?.marks || 0),
    };
  });
  const sold = items.filter(item => item.active && item.category !== GIFT_CARDS);
  out.items = sold.map(item => ({ id: item.id, name: item.name, category: item.category, group: item.group, sizes: item.sizes, brand: item.brand }));
  out.categories = [...new Set(sold.map(item => item.category).filter(Boolean))].sort();
  out.groups = [...new Set(sold.flatMap(item => (item.group ? [item.group] : [])))].sort();
  out.customStyles = prices.filter(row => row.active && row.product === 'uniform' && row.part === 'style').map(row => ({ code: row.code, name: row.label }));
  out.planGroups = PLAN_GROUPS.filter(group => group !== 'fee' && group !== 'other').map(code => ({ code, name: planGroupName(code) }));
  // Every school, also for a discount manager who works at one: a manager makes rules for all schools
  // (owner, December 29, 2026). Only a login that may set up rules gets this far. A rule is not a
  // student's record, and the server never limited a rule to the schools of who saved it.
  out.schools = schoolIds().map(id => ({ id, name: LOCATION_NAMES[id], brand: brandOf(id) }));
  out.applyRoles = [{ code: 'front_desk', name: 'Front desk' }, { code: 'coach', name: 'Instructors' }, { code: 'school_lead', name: 'School leads' }];
  if (role === 'owner') {
    out.admins = await readAdmins(pool);
    out.givers = await readAdmins(pool, 'shop_discount_givers');
  }
  return out;
}

async function readAdmins(db: Pick<Sql, 'query'>, table: 'shop_discount_admins' | 'shop_discount_givers' = 'shop_discount_admins') {
  return (await db.query(`select email, added_by, added_at from ${table} order by email`)).rows
    .map(row => ({ email: String(row.email), addedBy: row.added_by || null, addedAt: new Date(row.added_at).toISOString() }));
}

// ---------------------------------------------------------------------------------------------
// Create or change one rule
// ---------------------------------------------------------------------------------------------

const wholeOrNull = (raw: unknown, what: string, min: number, max: number): number | null => {
  if (raw == null || raw === '') return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw stop(what);
  return value;
};
const dayOrNull = (raw: unknown, what: string): string | null => {
  if (raw == null || raw === '') return null;
  const text = String(raw);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(Date.parse(`${text}T12:00:00Z`))) throw stop(what);
  return text;
};
const textList = (raw: unknown) => [...new Set((Array.isArray(raw) ? raw : []).map(String))];

async function saveRule(pool: SqlPool, actor: Actor, role: DiscountRole, body: Record<string, unknown>): Promise<Answer> {
  if (!isBoss(role)) throw stop('Only an owner or a discount manager can set up discounts.', 'forbidden', 403);
  const id = body.id ? String(body.id).toLowerCase() : '';
  if (id && !UUID.test(id)) throw stop('That discount is not on the list.', 'not_found', 404);
  const name = clip(body.name, 200);
  if (name.length < 2 || name.length > 60 || /(tel|sms):/i.test(name) || holdsCardNumber(name)) throw stop('Give the discount a name of 2 to 60 letters.');
  const code = normalizeCode(body.code) || null;
  if (body.code != null && String(body.code).trim() && !/^[A-Z0-9]{3,24}$/.test(String(body.code).trim().toUpperCase())) throw stop('A code is 3 to 24 letters or numbers, with no spaces.');
  const kind = String(body.kind || '');
  if (kind !== 'percent' && kind !== 'amount' && kind !== 'comp') throw stop('Choose Percent off, Dollars off, or Free.');
  const percent = kind === 'percent' ? wholeOrNull(body.percent, 'Type a percent from 1 to 99. For 100 percent, choose Free.', 1, 99) : null;
  if (kind === 'percent' && percent == null) throw stop('Type a percent from 1 to 99. For 100 percent, choose Free.');
  const amountCents = kind === 'amount' ? wholeOrNull(body.amountCents, 'Type how many dollars to take off, up to $5,000.', 1, 500000) : null;
  if (kind === 'amount' && amountCents == null) throw stop('Type how many dollars to take off, up to $5,000.');
  const amountPer = kind === 'amount' ? String(body.amountPer || '') : null;
  if (kind === 'amount' && amountPer !== 'piece' && amountPer !== 'sale') throw stop('Say if the dollars come off each piece or off the sale.');
  const capCents = kind === 'amount' ? null : wholeOrNull(body.capCents, 'Type the most to take off one piece, up to $5,000.', 1, 500000);
  const capStyle = kind === 'amount' || !body.capStyle ? null : String(body.capStyle);
  if (capCents != null && capStyle) throw stop('Choose one limit for a piece: a dollar amount, or the price of a standard uniform.');
  const appliesTo = String(body.appliesTo || '');
  if (appliesTo !== 'all' && appliesTo !== 'chosen') throw stop('Say what the discount covers.');
  if (kind === 'comp' && appliesTo !== 'chosen') throw stop('A free item has to name its products. Choose the products, the sizes, or a custom uniform.');
  const brand = String(body.brand || 'lvlup');
  if (brand !== 'lvlup' && brand !== 'goninja' && brand !== 'both') throw stop('Choose LVLUP, Go Ninja, or both.');
  const locationIds = textList(body.locationIds);
  if (locationIds.some(one => !isLocationId(one) || (brand !== 'both' && brandOf(one) !== brand))) throw stop('Choose schools from the list.');
  const audience = String(body.audience || 'anyone');
  if (!['anyone', 'members', 'tiers', 'one_member'].includes(audience)) throw stop('Say who the discount is for.');
  const planGroups = audience === 'tiers' ? textList(body.planGroups) : [];
  if (audience === 'tiers' && (!planGroups.length || planGroups.some(group => !(PLAN_GROUPS as readonly string[]).includes(group)))) throw stop('Choose at least one membership.');
  if (audience === 'tiers' && brand !== 'lvlup') throw stop('Memberships are for the LVLUP schools. Choose LVLUP, or another group of people.');
  const memberId = audience === 'one_member' ? String(body.memberId || '').toLowerCase() : null;
  if (audience === 'one_member') await memberAt(pool, actor, memberId || '').catch(() => { throw stop('Pick the student this discount is for.'); });
  const perMemberLimit = wholeOrNull(body.perMemberLimit, 'Times per student is a number from 1 to 99, or blank.', 1, 99);
  const totalLimit = wholeOrNull(body.totalLimit, 'Times in all is a number from 1 to 100,000, or blank.', 1, 100000);
  const piecesPerUse = wholeOrNull(body.piecesPerUse, 'Pieces each time is a number from 1 to 99, or blank.', 1, 99);
  if ((perMemberLimit != null || totalLimit != null) && piecesPerUse == null) throw stop('Say how many pieces each time covers. 1 means one item.');
  const startsOn = dayOrNull(body.startsOn, 'The start day could not be read.');
  const endsOn = dayOrNull(body.endsOn, 'The end day could not be read.');
  if (startsOn && endsOn && startsOn > endsOn) throw stop('The end day is before the start day.');
  const applyRoles = textList(body.applyRoles);
  // A family cannot use a rule until the app can take a code.
  if (applyRoles.includes('family')) throw stop('Families cannot use a discount on their own yet.');
  if (applyRoles.some(one => !(APPLY_ROLES as readonly string[]).includes(one))) throw stop('Choose who may use it from the list.');
  for (const field of ['reasonRequired', 'emailFamily', 'active']) if (typeof body[field] !== 'boolean') throw stop('Answer every yes or no question.');

  const items = await shopItems(pool);
  const prices = await customList(pool);
  if (capStyle && !prices.some(row => row.product === 'uniform' && row.part === 'style' && row.code === capStyle)) throw stop('Choose the uniform from the list.');
  const rawTargets = appliesTo === 'chosen' && Array.isArray(body.targets) ? body.targets as Array<Record<string, unknown>> : [];
  if (rawTargets.length > 200) throw stop('A discount covers at most 200 lines. Use a category for more.');
  const targets: Target[] = [];
  for (const raw of rawTargets) {
    const target = String(raw?.target || '') as Target['target'];
    const empty: Target = { target, category: null, productGroup: null, itemId: null, variant: null, customProduct: null, customStyle: null };
    if (target === 'category' || target === 'group') {
      // A free rule that followed a category could be widened by moving one item into it.
      if (kind === 'comp') throw stop('A free item cannot follow a category or a product group. Choose the products, the sizes, or a custom uniform.');
      const value = clip(target === 'category' ? raw.category : raw.productGroup, 80);
      const known = target === 'category' ? items.some(item => item.category === value) : items.some(item => item.group === value);
      if (!value || !known) throw stop(target === 'category' ? 'Choose a category from the list.' : 'Choose a product group from the list.');
      if (target === 'category' && value === GIFT_CARDS) throw stop('Gift cards cannot take a discount.');
      targets.push(target === 'category' ? { ...empty, category: value } : { ...empty, productGroup: value });
    } else if (target === 'item' || target === 'variant') {
      const item = items.find(one => one.id === String(raw.itemId || '').toLowerCase());
      if (!item) throw stop('Choose a product from the list.');
      if (item.category === GIFT_CARDS) throw stop('Gift cards cannot take a discount.');
      if (target === 'item') { targets.push({ ...empty, itemId: item.id }); continue; }
      // The size as the item itself spells it. The page's text alone is never trusted.
      const size = item.sizes.find(one => sameText(one, raw.variant));
      if (!size) throw stop(`${item.name} does not come in size ${clip(raw.variant, 20) || 'that'}. Choose the size again.`);
      targets.push({ ...empty, itemId: item.id, variant: size });
    } else if (target === 'custom') {
      const product = String(raw.customProduct || '');
      if (product !== 'uniform' && product !== 'belt') throw stop('Choose a custom uniform or a custom belt.');
      const style = product === 'uniform' && raw.customStyle ? String(raw.customStyle) : null;
      if (style && !prices.some(row => row.product === 'uniform' && row.part === 'style' && row.code === style)) throw stop('Choose the uniform from the list.');
      targets.push({ ...empty, customProduct: product, customStyle: style });
    } else {
      throw stop('Say what the discount covers.');
    }
  }
  const keyOf = (target: Target) => [target.target, target.category, target.productGroup, target.itemId, (target.variant || '').toLowerCase(), target.customProduct, target.customStyle].join('|');
  const unique = targets.filter((target, index) => targets.findIndex(other => keyOf(other) === keyOf(target)) === index);

  const email = actor.email || null;
  const values = [name, code, kind, percent, amountCents, amountPer, capCents, capStyle, appliesTo, brand, locationIds, audience, planGroups, memberId,
    perMemberLimit, totalLimit, piecesPerUse, startsOn, endsOn, applyRoles, body.reasonRequired, body.emailFamily, body.active, email];
  let saved = '';
  try {
    saved = await withTx(pool, async client => {
      let before: Rule | null = null;
      let ruleId = id;
      if (id) {
        before = (await loadRules(client, { ids: [id], lock: true }))[0] || null;
        if (!before) throw stop('That discount is not on the list any more. Refresh the page.', 'not_found', 404);
        // The automatic ADP orders find these two by their key, and count on them being free.
        if (before.systemKey && kind !== 'comp') throw stop('The automatic ADP orders use this one. It stays a free item.');
        // The welcome email covers the two free ADP items. They never send one of their own.
        if (before.systemKey && body.emailFamily === true) throw stop('This free item never emails the family. The welcome email covers it.');
        await client.query(
          `update shop_discount_rules set name = $1, code = $2, kind = $3, percent = $4, amount_cents = $5, amount_per = $6, cap_cents = $7, cap_style = $8, applies_to = $9,
             brand = $10, location_ids = $11, audience = $12, plan_groups = $13, member_id = $14, per_member_limit = $15, total_limit = $16, pieces_per_use = $17,
             starts_on = $18, ends_on = $19, apply_roles = $20, reason_required = $21, email_family = $22, active = $23, updated_by = $24, updated_at = now()
           where id = $25`, [...values, id]);
      } else {
        ruleId = String((await client.query(
          `insert into shop_discount_rules (name, code, kind, percent, amount_cents, amount_per, cap_cents, cap_style, applies_to, brand, location_ids, audience, plan_groups, member_id,
             per_member_limit, total_limit, pieces_per_use, starts_on, ends_on, apply_roles, reason_required, email_family, active, created_by, updated_by)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $24) returning id`, values)).rows[0].id);
      }
      await client.query(`delete from shop_discount_rule_targets where rule_id = $1`, [ruleId]);
      for (const target of unique) {
        await client.query(
          `insert into shop_discount_rule_targets (rule_id, target, category, product_group, item_id, variant, custom_product, custom_style, added_by) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [ruleId, target.target, target.category, target.productGroup, target.itemId, target.variant, target.customProduct, target.customStyle, email]);
      }
      const after = (await loadRules(client, { ids: [ruleId] }))[0];
      await client.query(
        `insert into audit_log (actor_email, action, entity_type, entity_id, detail) values ($1, 'shop_discount_rule', 'shop_discount_rule', $2, $3::jsonb)`,
        [email, ruleId, JSON.stringify({ before, after })]);
      return ruleId;
    });
  } catch (err) {
    if ((err as { code?: string })?.code === '23505') throw stop('Another discount already uses that code. Choose another code.', 'code_taken', 409);
    throw err;
  }
  const search = new URLSearchParams({ locationId: String(body.locationId || '') });
  const list = isLocationId(String(body.locationId || '')) && canSeeLocation(actor, String(body.locationId)) ? await readList(pool, actor, role, search) : { on: true };
  return { status: 200, body: { saved: true, id: saved, ...list } };
}

// ---------------------------------------------------------------------------------------------
// Discount managers, and marks
// ---------------------------------------------------------------------------------------------

/** One of the two lists of names. `givers` is the short one: who may give by hand and take back. */
async function saveAdmin(pool: SqlPool, actor: Actor, body: Record<string, unknown>, list: 'admins' | 'givers' = 'admins'): Promise<Answer> {
  const email = String(body.email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 200) throw stop('Type the email the person signs in with.', 'bad_email');
  const remove = body.remove === true;
  const table = list === 'givers' ? 'shop_discount_givers' : 'shop_discount_admins';
  const action = list === 'givers' ? 'shop_discount_giver' : 'shop_discount_admin';
  await withTx(pool, async client => {
    const done = remove
      ? await client.query(`delete from ${table} where email = $1`, [email])
      : await client.query(`insert into ${table} (email, added_by) values ($1, $2) on conflict (email) do nothing`, [email, actor.email || null]);
    if (!done.rowCount) return;
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, detail) values ($1, $2, $2, $3::jsonb)`,
      [actor.email || null, action, JSON.stringify({ email, change: remove ? 'removed' : 'added' })]);
  });
  return { status: 200, body: { saved: true, [list]: await readAdmins(pool, table) } };
}

async function readMarks(pool: SqlPool, actor: Actor, ruleId: string) {
  if (!UUID.test(ruleId)) throw new CrmError(404, 'not_found', 'That discount is not on the list.');
  const rows = (await pool.query(
    `select k.member_id::text as member_id, m.first_name, m.last_name, m.location_id, k.why, k.note, k.added_by, k.added_at
       from shop_discount_marks k join members m on m.id = k.member_id
      where k.rule_id = $1 and k.removed_at is null order by m.last_name, m.first_name, k.member_id limit 2000`, [ruleId])).rows;
  return rows.filter(row => canSeeLocation(actor, String(row.location_id || ''))).map(row => ({
    memberId: String(row.member_id), name: `${row.first_name || ''} ${row.last_name || ''}`.trim(), locationId: String(row.location_id || ''),
    why: String(row.why), note: row.note || null, addedBy: row.added_by || null, addedAt: new Date(row.added_at).toISOString(),
  }));
}

async function saveMark(pool: SqlPool, actor: Actor, body: Record<string, unknown>): Promise<Answer> {
  const ruleId = String(body.ruleId || '').toLowerCase();
  if (!UUID.test(ruleId) || !(await loadRules(pool, { ids: [ruleId] })).length) throw stop('That discount is not on the list any more. Refresh the page.', 'not_found', 404);
  const member = await memberAt(pool, actor, String(body.memberId || '').toLowerCase());
  const action = String(body.action || '');
  if (action !== 'add' && action !== 'remove') throw stop('Choose Mark as given or Still owed.', 'bad_mark');
  // Still owed lets the rule give its item to this student one more time. That is giving again, so it is
  // for the people on the short list only. Marking a student as given only takes away, and stays as it was.
  if (action === 'remove' && !await isHandGiver(pool, actor)) throw stop(HAND_ONLY, 'forbidden', 403);
  const note = clip(body.note, 400);
  if (note.length > 200 || holdsCardNumber(note) || /(tel|sms):/i.test(note)) throw stop('Keep the note to 200 letters, with no card number.', 'bad_mark');
  const email = actor.email || null;
  await withTx(pool, async client => {
    const done = action === 'add'
      ? await client.query(
        `insert into shop_discount_marks (rule_id, member_id, why, note, added_by) values ($1, $2, 'hand', $3, $4)
         on conflict (rule_id, member_id) do update set why = 'hand', note = excluded.note, added_by = excluded.added_by, added_at = now(), removed_by = null, removed_at = null
           where shop_discount_marks.removed_at is not null`, [ruleId, member.id, note || null, email])
      : await client.query(`update shop_discount_marks set removed_by = $3, removed_at = now() where rule_id = $1 and member_id = $2 and removed_at is null`, [ruleId, member.id, email]);
    if (!done.rowCount) return;
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'shop_discount_mark', 'shop_discount_rule', $2, $3, $4::jsonb)`,
      [email, ruleId, member.locationId, JSON.stringify({ memberId: member.id, change: action === 'add' ? 'marked as given' : 'still owed', note: note || null })]);
  });
  return { status: 200, body: { saved: true, marks: await readMarks(pool, actor, ruleId) } };
}

// ---------------------------------------------------------------------------------------------
// The price of a cart with its discounts. Writes nothing.
// ---------------------------------------------------------------------------------------------

type QuoteLine = { kind: 'item'; category: string; description: string; amountCents: number; qty: number; refId: string; taxable: boolean; lineTotalCents: number; variant: string; stockLine: number | null };

function readQuoteLines(raw: unknown): QuoteLine[] {
  const bad = (message: string) => new CrmError(400, 'bad_lines', `${message} Nothing was charged.`);
  if (!Array.isArray(raw) || !raw.length || raw.length > 50) throw bad('Add an item first.');
  return raw.map((entry) => {
    const line = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    const refId = String(line.refId || '').slice(0, 64);
    // A line with no SKU keeps a typed price, so it cannot be priced here or take a discount.
    if (!refId) throw bad('This item cannot take a discount.');
    const qty = Number(line.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw bad('Sell 1 to 99 of an item at a time.');
    const stockLine = line.stockLine == null || line.stockLine === '' ? null : Number(line.stockLine);
    // Any price the page sent is not read. The catalog price replaces the 0 below.
    return { kind: 'item', category: 'retail', description: clip(line.description, 200), amountCents: 0, qty, refId, taxable: true, lineTotalCents: 0, variant: clip(line.variant, 80), stockLine };
  });
}

async function quote(pool: SqlPool, actor: Actor, body: Record<string, unknown>): Promise<Answer> {
  const locationId = String(body.locationId || '');
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Choose the school making the sale.');
  if (!canSeeLocation(actor, locationId)) throw new CrmError(403, 'forbidden', 'That school is outside your access.');
  const on = chicagoToday();
  const lines = readQuoteLines(body.lines);
  // Today's catalog prices and the school's tax rate, from the same function a sale uses. No code is passed, so the old promo table is not read.
  const base = await priceSale(pool, { lines, locationId, on });
  const applied = await applyDiscounts(pool, {
    lines: base.lines, locationId, on, actor, memberId: body.memberId ? String(body.memberId) : null,
    asks: body.discounts, code: body.promoCode, saleKey: body.saleKey ? String(body.saleKey) : null, stock: null,
  });
  const taxRateMilli = base.taxRateMilli;
  const totals = discountedTotals(base.lines, applied.map(row => row.offCents), taxRateMilli);
  return {
    status: 200,
    body: {
      on: true,
      lines: totals.lines.map((line, index) => ({
        line: index, refId: line.refId, description: line.description, variant: line.variant, stockLine: line.stockLine, qty: line.qty,
        unitCents: line.amountCents, listCents: line.amountCents * line.qty, offCents: line.offCents, paidCents: line.lineTotalCents, taxCents: line.taxCents,
        discount: applied[index].discount,
      })),
      subtotalCents: totals.subtotalCents, discountCents: totals.discountCents, priceCents: totals.priceCents,
      taxRateMilli: totals.taxRateMilli, taxCents: totals.taxCents, totalCents: totals.totalCents,
      promoCode: normalizeCode(body.promoCode) || null,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// One discounted or free sale, for the Sales tab
// ---------------------------------------------------------------------------------------------

async function readSale(pool: SqlPool, actor: Actor, saleKey: string): Promise<Answer> {
  const notFound = new CrmError(404, 'not_found', 'That sale was not found.');
  if (!/^[A-Za-z0-9:_-]{8,80}$/.test(saleKey)) throw notFound;
  const sale = (await pool.query(
    `select s.*, m.first_name, m.last_name from shop_discount_sales s left join members m on m.id = s.member_id where s.sale_key = $1`, [saleKey])).rows[0];
  if (!sale || !canSeeLocation(actor, String(sale.location_id))) throw notFound;
  const uses = (await pool.query(
    `select u.*, l.id::text as order_line_id, l.status as order_status
       from shop_discount_uses u left join pro_shop_desk_lines l on l.request_key = 'sale:' || u.sale_key || ':' || u.stock_line
      where u.sale_key = $1 order by u.stock_line`, [saleKey])).rows;
  return {
    status: 200,
    body: {
      on: true, mayTakeBack: await isHandGiver(pool, actor),
      sale: {
        saleKey: String(sale.sale_key), locationId: String(sale.location_id), memberId: sale.member_id ? String(sale.member_id) : null,
        studentName: `${sale.first_name || ''} ${sale.last_name || ''}`.trim() || null, buyerName: String(sale.buyer_name || ''), source: String(sale.source),
        listCents: Number(sale.list_cents), offCents: Number(sale.off_cents), paidCents: Number(sale.paid_cents), taxCents: Number(sale.tax_cents), totalCents: Number(sale.total_cents),
        status: String(sale.status), actorEmail: sale.actor_email || null, emailStatus: sale.email_status || null,
        createdAt: new Date(sale.created_at).toISOString(), settledAt: sale.settled_at ? new Date(sale.settled_at).toISOString() : null,
      },
      uses: uses.map(use => ({
        id: String(use.id), stockLine: Number(use.stock_line), ruleId: use.rule_id ? String(use.rule_id) : null, ruleName: String(use.rule_name), kind: String(use.kind),
        itemName: String(use.item_name), variant: String(use.variant || ''), qty: Number(use.qty), listCents: Number(use.list_cents), offCents: Number(use.off_cents), paidCents: Number(use.paid_cents),
        reason: use.reason || null, overLimit: use.over_limit === true, actorEmail: use.actor_email || null, status: String(use.status),
        voidBy: use.void_by || null, voidAt: use.void_at ? new Date(use.void_at).toISOString() : null, voidReason: use.void_reason || null,
        orderKey: `sale:${use.sale_key}:${use.stock_line}`, orderLineId: use.order_line_id || null, orderStatus: use.order_status || null,
      })),
    },
  };
}

/** The caller already knows the path is one of ours. */
export async function handleDiscounts(input: { method: string; parts: string[]; search: URLSearchParams; actor: Actor | null; body: Record<string, unknown>; pool: SqlPool }): Promise<Answer> {
  const { method, parts, search, body, pool } = input;
  const actor = assertShopStaff(input.actor);
  // Only owners change who is on the two lists. This is asked before the switch, and needs no table.
  if (method === 'POST' && parts[3] === 'admins' && discountRole(actor, false) !== 'owner') throw stop('Only an owner can change who sets up discounts.', 'forbidden', 403);
  if (method === 'POST' && parts[3] === 'givers' && discountRole(actor, false) !== 'owner') throw stop('Only an owner can change who gives by hand and takes back.', 'forbidden', 403);
  if (!await discountsOn(pool)) {
    if (method === 'GET') return { status: 200, body: { on: false } };
    throw discountsOff(parts[3] === 'quote' ? 'Nothing was charged.' : 'Nothing was saved.');
  }
  const role = await roleOf(pool, actor);
  if (!role) throw new CrmError(403, 'forbidden', 'Staff only.');
  if (parts.length === 3) return method === 'GET' ? { status: 200, body: await readList(pool, actor, role, search) } : saveRule(pool, actor, role, body);
  if (parts[3] === 'quote') return quote(pool, actor, body);
  if (parts[3] === 'report') return handleDiscountReport({ pool, actor, role, search });
  if (parts[3] === 'sales') return readSale(pool, actor, String(parts[4] || ''));
  if (parts[3] === 'admins') return saveAdmin(pool, actor, body);
  if (parts[3] === 'givers') return saveAdmin(pool, actor, body, 'givers');
  if (!isBoss(role)) throw stop('Only an owner or a discount manager can do this.', 'forbidden', 403);
  if (method === 'GET') return { status: 200, body: { on: true, marks: await readMarks(pool, actor, String(search.get('ruleId') || '').toLowerCase()) } };
  return saveMark(pool, actor, body);
}
