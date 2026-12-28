/**
 * Pro Shop suggestions by belt: a few items that fit where a student is right now.
 *
 *   GET  /v1/family/shop-picks    { on, children: [{ firstName, belt, items: [{ name, priceCents, why, size, ... }] }] }
 *   GET  /v1/pro-shop/picks       the list staff keep, and the shop item each row shows today
 *   POST /v1/pro-shop/picks       add or change one row
 *
 * The list (shop_rank_picks) says which item, for which belts, cycles, team, and ages, and why.
 * An item is shown only while it is in the shop and can be had, and never one the student already
 * has. A student on hold, a student who left, a student who only does Fitboxing, and a student
 * nothing fits get nothing. Go Ninja has no list, so nothing is suggested there.
 *
 * Off until crm_feature_flags.shop_rank_picks is on.
 */
import type { Actor } from './auth.ts';
import { isLvlupSchool, loadStudents, type PlanGroup } from './class-access.ts';
import { activeCycle } from './cycles.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { loadHouseholdMembers } from './family-booking.ts';
import { featureOn } from './feature-flags.ts';
import { membershipFrozenOn } from './hold-gate.ts';
import { loadPortalRanks, rankOf } from './member-portal-rank.ts';
import { isSampleItem, isStaffOnlyCatalogItem, stockStatus } from './pro-shop.ts';
import type { Sql, SqlPool } from './query.ts';
import { ranksFor } from './rank.ts';
import { rankById, RANKS, type RankDef } from './ranks.ts';
import { customOn, readPrices, type PriceRow, type Product } from './shop-custom.ts';

const PROGRAMS = { songahm: 'Taekwondo', tiger: 'Tigers', mini_tiger: 'Mini Tigers' } as const;
type Program = keyof typeof PROGRAMS;
const PROGRAM_OF = { taekwondo: 'songahm', tigers: 'tiger', mini_tigers: 'mini_tiger' } as const;
const TEAMS = { adp: 'ADP', legacy: 'Legacy', competition: 'Competition Team', tigers: 'Tiger Leaders' } as const;
type Team = keyof typeof TEAMS;
const MOST = 4;

export type Pick = {
  id: string; program: Program; rankFrom: string; rankTo: string; item: string; cycles: number[]; team: Team | null;
  minAge: number | null; maxAge: number | null; why: string; sort: number; active: boolean;
};
export type ShopItem = { id: string; sku: string; name: string; category: string; priceCents: number; photoUrl: string | null; group: string; sizes: string[]; out: boolean };
export type Fit = { program: Program; ranks: number[]; cycle: number | null; teams: Set<PlanGroup>; age: number | null };
export type Bought = { name: string; sku: string };
export type Suggestion = { kind: 'item' | 'custom'; itemId: string | null; sku: string | null; product: Product | null; style: string | null; name: string; priceCents: number; photoUrl: string | null; why: string; size: string | null };

const wordsOf = (text: string) => text.toLowerCase().match(/[a-z0-9]+/g) || [];
const same = (a: string, b: string) => a === b || a + 's' === b || b + 's' === a;
/** Every word of `asked` is in the name: "Bo Staff" is in "Bo Staff - 5 ft" and not in "Bow". */
export const named = (name: string, asked: string) => {
  const have = wordsOf(name);
  return wordsOf(asked).every(word => have.some(one => same(one, word)));
};

/** A bag or a rack for the thing is not the thing. "Sparring Gear Set with Bag" still is. */
const EXTRA = /\b(bag|case|holder|rack|cover|stand|display|sleeve)s?\b/i;
const besides = (name: string) => name.replace(/\b(with|w\/|includes|including)(\s|$).*$/i, '').replace(/\b\w+\s+included\b/gi, '');
/** This item is what the words ask for, not a bag for it, unless the words say bag. */
const isOne = (name: string, asked: string) => named(name, asked) && (EXTRA.test(asked) || !EXTRA.test(besides(name)));
const plain = (text: string) => wordsOf(text).join(' ');

/** What an item's own name says about who it is for. */
const TEAM_WORDS: Array<[Team, RegExp]> = [['tigers', /tiger leader/i], ['legacy', /\blegacy\b/i], ['adp', /\badp\b|\bleadership\b|athlete development/i], ['competition', /\bcompetition\b|\bcomp team\b/i]];
const teamAllows = (name: string, teams: Set<PlanGroup>) => TEAM_WORDS.every(([team, words]) => !words.test(name) || teams.has(team));

/** The rows of the list that fit this student today, in the list's order. */
export function picksFor(list: Pick[], fit: Fit): Pick[] {
  return list.filter(pick => {
    const from = rankById(pick.rankFrom)?.sortOrder;
    const to = rankById(pick.rankTo)?.sortOrder;
    return pick.active && pick.program === fit.program && from != null && to != null && fit.ranks.some(at => at >= from && at <= to)
      && (!pick.cycles.length || (fit.cycle != null && pick.cycles.includes(fit.cycle)))
      && (!pick.team || fit.teams.has(pick.team))
      && (pick.minAge == null || (fit.age != null && fit.age >= pick.minAge))
      && (pick.maxAge == null || (fit.age != null && fit.age <= pick.maxAge));
  }).sort((a, b) => a.sort - b.sort || a.id.localeCompare(b.id));
}

/**
 * The one product a row means, with all its sizes, also the ones with none left. A row with the
 * whole name of an item or its card in the shop means that one and no other. Any other words mean
 * the shortest name in stock that has them all.
 */
function productOf(pick: string, items: ShopItem[]): ShopItem[] {
  const asked = plain(pick);
  const exact = items.find(item => plain(item.name) === asked) || items.find(item => plain(item.group) === asked);
  if (exact) return [exact, ...items.filter(item => item !== exact && item.group === exact.group)];
  const hits = items.filter(item => isOne(item.name, pick))
    .sort((a, b) => a.name.length - b.name.length || a.priceCents - b.priceCents || a.name.localeCompare(b.name));
  const first = hits.find(item => !item.out);
  return first ? hits.filter(item => item.group === first.group) : [];
}

/** The ones of that product a family can have now. */
export const itemsFor = (pick: string, items: ShopItem[]): ShopItem[] => productOf(pick, items).filter(item => !item.out);

/** A uniform comes with ADP and with Tiger Leaders, so it is not sold to them here. */
const comesWith = (product: Product, teams: Set<PlanGroup>) => product === 'uniform' && (teams.has('adp') || teams.has('tigers'));
/** The price a custom item starts at, or nothing while none is offered. */
const startOf = (product: Product, custom: PriceRow[]) => custom.find(price => price.active && price.product === product && price.part === (product === 'uniform' ? 'style' : 'base'));

const customOf = (item: string): Product | null => (item === 'custom:uniform' ? 'uniform' : item === 'custom:belt' ? 'belt' : null);

export function suggest(input: { list: Pick[]; fit: Fit; items: ShopItem[]; bought: Bought[]; /** The custom price list, or null while custom orders are off. */ custom: PriceRow[] | null }): Suggestion[] {
  const { fit, items, bought, custom } = input;
  const out: Suggestion[] = [];
  const has = (words: string) => bought.some(row => isOne(row.name, words));
  /** The size they bought last in something of the same kind. */
  const lastSize = (category: string, offered: string[]) => {
    for (const row of bought) {
      const item = items.find(one => one.sku === row.sku || one.id === row.sku) || items.find(one => one.name === row.name.split(' · ')[0]);
      if (!item || item.category !== category) continue;
      const size = offered.find(label => row.name.toLowerCase().endsWith(' · ' + label.toLowerCase()) || (item.sizes.length === 1 && item.sizes[0].toLowerCase() === label.toLowerCase()));
      if (size) return size;
    }
    return null;
  };
  for (const pick of picksFor(input.list, fit)) {
    const product = customOf(pick.item);
    if (product) {
      if (!custom || has('Custom ' + product) || comesWith(product, fit.teams)) continue;
      const row = startOf(product, custom);
      if (!row) continue;
      out.push({ kind: 'custom', itemId: null, sku: null, product, style: product === 'uniform' ? row.code : null, name: product === 'uniform' ? 'Custom uniform' : 'Custom belt', priceCents: row.priceCents, photoUrl: null, why: pick.why, size: product === 'uniform' ? lastSize('Uniforms', row.sizes || []) : null });
    } else {
      const all = productOf(pick.item, items.filter(item => teamAllows(item.name, fit.teams)));
      const rows = all.filter(item => !item.out);
      if (!rows.length || has(pick.item) || all.some(row => bought.some(had => (had.sku && (had.sku === row.sku || had.sku === row.id)) || plain(had.name.split(' · ')[0]) === plain(row.name)))) continue;
      const size = lastSize(rows[0].category, rows.flatMap(row => row.sizes));
      const item = (size && rows.find(row => row.sizes.includes(size))) || rows[0];
      if (out.some(row => row.itemId === item.id)) continue;
      out.push({ kind: 'item', itemId: item.id, sku: item.sku, product: null, style: null, name: item.name, priceCents: item.priceCents, photoUrl: item.photoUrl, why: pick.why, size });
    }
    if (out.length === MOST) break;
  }
  return out;
}

export async function readPicks(db: Sql): Promise<Pick[]> {
  return (await db.query(`select id::text as id, program, rank_from, rank_to, item, cycles, team, min_age, max_age, why, sort_order, active from shop_rank_picks order by active desc, program, sort_order, item`)).rows.map(row => ({
    id: String(row.id), program: row.program, rankFrom: String(row.rank_from), rankTo: String(row.rank_to), item: String(row.item), cycles: (row.cycles || []).map(Number), team: row.team || null,
    minAge: row.min_age == null ? null : Number(row.min_age), maxAge: row.max_age == null ? null : Number(row.max_age), why: String(row.why), sort: Number(row.sort_order), active: row.active === true,
  }));
}

/** The LVLUP items a family can see. `out` is true for one with none left. Not counted means it can be ordered. */
async function shopItems(db: Sql): Promise<ShopItem[]> {
  return (await db.query(
    `select id::text as id, sku, name, category, price_cents, photo_url, product_group, variants, stock_qty, low_stock_at, gymdesk_product_id from pro_shop_items where active and brand is distinct from 'goninja'`)).rows
    .filter(row => !isStaffOnlyCatalogItem(row.name, row.category) && !isSampleItem(row))
    .map(row => ({
      id: String(row.id), sku: String(row.sku), name: String(row.name), category: String(row.category || ''), priceCents: Number(row.price_cents), photoUrl: row.photo_url || null,
      group: String(row.product_group || row.name), out: stockStatus(row.stock_qty, row.low_stock_at) === 'out',
      sizes: (Array.isArray(row.variants) ? row.variants : []).map((one: any) => String((one && typeof one === 'object' ? one.label : one) || '')).filter(Boolean),
    }));
}

/** What each student already has, newest first: the CRM's sales and the ones copied from GymDesk. Money given back does not count. */
async function boughtBy(db: Sql, ids: string[]): Promise<Map<string, Bought[]>> {
  const rows = (await db.query(
    `select member_id::text as member_id, name, sku from (
       select member_id, description as name, max(ref_id) as sku, max(paid_on) as on_day from manual_payments
        where member_id = any($1::uuid[]) and status = 'paid' and kind = 'retail' and description is not null group by member_id, description having sum(amount_cents) > 0
       union all
       select member_id, item_name, sku, sold_on from imported_pro_shop_sales
        where member_id = any($1::uuid[]) and replaced_by_order_id is null and amount_cents >= 0 and coalesce(status, '') !~* 'refund|void|cancel|fail'
       union all
       select o.member_id, l.item_name, l.sku, o.sold_on from imported_shop_orders o join imported_shop_order_lines l on l.order_id = o.id
        where o.member_id = any($1::uuid[]) and coalesce(o.refunded_cents, 0) = 0 and coalesce(o.status, '') !~* 'refund|void|cancel|fail'
       union all
       select o.member_id, i.name || coalesce(' · ' || nullif(l.variant, ''), ''), i.sku, o.created_at::date from pro_shop_orders o join pro_shop_order_lines l on l.order_id = o.id join pro_shop_items i on i.id = l.item_id
        where o.member_id = any($1::uuid[]) and o.fulfillment_status::text !~* 'cancel') x
      order by on_day desc nulls last`, [ids])).rows;
  const out = new Map<string, Bought[]>(ids.map(id => [id, []]));
  for (const row of rows) out.get(String(row.member_id))?.push({ name: String(row.name || ''), sku: String(row.sku || '') });
  return out;
}

/** The place on the ladder of each belt, by the name loadPortalRanks() gives it. */
const STEPS = new Map<string, number[]>();
for (const rank of RANKS as RankDef[]) {
  if (!(rank.program in PROGRAMS)) continue;
  const at = rankOf({ events: [{ program_code: rank.program, name: rank.name, canonical_id: rank.canonicalId }] });
  STEPS.set(`${at.system}:${at.rankKey}`, [rank.sortOrder]);
}
// A belt saved on the member's own card has other names there: Turtle for Ara, and Orange Star for orange.
for (const system of ['tigers', 'mini_tigers'] as const) for (const belt of ranksFor(system)) {
  const step = rankById(`${PROGRAM_OF[system]}.${belt.pattern ? belt.pattern.toLowerCase() : belt.key.replace(/^star_/, '')}`);
  if (step) STEPS.set(`${system}:${belt.key}`, [step.sortOrder]);
}

/** "Green - Decided" is a green belt to a family. A Tigers animal keeps its name. */
const beltName = (name: string) => name.replace(/\s*[-·]\s*(Recommended|Decided)$/i, '').replace(/^(White|Orange|Yellow|Camo|Green|Purple|Blue|Brown|Red|Red\/Black)$/i, '$1 Belt');

/** One row for each student something fits. */
export async function familyPicks(pool: SqlPool, actor: Actor, today = chicagoToday()) {
  if (!await featureOn(pool, 'shop_rank_picks')) return { on: false };
  const kids = (await loadHouseholdMembers(pool, actor)).filter(kid => ['active', 'trial'].includes(kid.status.toLowerCase()) && isLvlupSchool(kid.locationId));
  const here = [];
  for (const kid of kids) if (!(await membershipFrozenOn(pool, kid.id, today, kid.locationId)).frozen) here.push(kid);
  if (!here.length) return { on: true, children: [] };
  const ids = here.map(kid => kid.id);
  const [ranks, students, list, items, bought, withCustom, ages] = await Promise.all([
    loadPortalRanks(pool, ids), loadStudents(pool, ids, today, today), readPicks(pool), shopItems(pool), boughtBy(pool, ids), customOn(pool),
    pool.query(`select id::text as id, date_part('year', age($2::date, birth_date))::int as age from members where id = any($1::uuid[])`, [ids, today]),
  ]);
  const prices = withCustom ? await readPrices(pool) : null;
  const cycle = activeCycle(today).cycleNo;
  const children = here.map(kid => {
    const rank = ranks.get(kid.id);
    const steps = rank?.system && rank.rankKey ? STEPS.get(`${rank.system}:${rank.rankKey}`) : undefined;
    const memberships = students.get(kid.id)?.memberships || [];
    const now = memberships.filter(row => !row.ended && (!row.endsOn || row.endsOn >= today));
    // A plan nobody has sorted yet (null) may be Taekwondo, so it counts as something other than Fitboxing.
    const groups = now.flatMap(row => row.plans.map(plan => plan.group));
    // An old belt does not mean the student is in a class that uses these.
    const main = groups.filter(group => group !== 'fee');
    if (!steps || (memberships.length && !now.length) || (main.length && main.every(group => group === 'fitboxing'))) return null;
    const age = ages.rows.find(row => row.id === kid.id)?.age;
    const found = suggest({
      list, items, bought: bought.get(kid.id) || [], custom: prices,
      fit: { program: PROGRAM_OF[rank!.system!], ranks: steps, cycle, teams: new Set(groups.filter((group): group is PlanGroup => !!group)), age: age == null ? null : Number(age) },
    });
    return found.length ? { id: kid.id, firstName: kid.firstName, belt: beltName(rank!.beltRank || ''), items: found } : null;
  });
  return { on: true, children: children.filter(Boolean) };
}

export const isFamilyPicksPath = (method: string, parts: string[]) => method === 'GET' && parts.length === 3 && parts[0] === 'v1' && parts[1] === 'family' && parts[2] === 'shop-picks';

export async function handleFamilyPicks(pool: SqlPool, actor: Actor | null) {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (actor.role !== 'guardian' && actor.role !== 'member') throw new CrmError(403, 'forbidden', 'This page is for families.');
  return { status: 200, body: await familyPicks(pool, actor) };
}

// The list staff keep ------------------------------------------------------------------------------

export const isPicksPath = (method: string, parts: string[]) => (method === 'GET' || method === 'POST') && parts.length === 3 && parts[0] === 'v1' && parts[1] === 'pro-shop' && parts[2] === 'picks';

/**
 * What a family sees for a line today, by the rules of suggest(). `shows` is what every student the
 * line is for gets. When nobody, or only a team, gets something, `note` says so.
 */
export function showsFor(pick: Pick, items: ShopItem[], custom: PriceRow[] | null): { shows: string | null; note: string | null } {
  const own: Team[] = pick.team ? [pick.team] : [];
  const product = customOf(pick.item);
  if (product) {
    if (!custom) return { shows: null, note: null };
    if (comesWith(product, new Set(own))) return { shows: null, note: `Not shown to ${TEAMS[pick.team!]}. Their membership comes with a uniform` };
    return startOf(product, custom) ? { shows: `Custom ${product}`, note: null } : { shows: null, note: `No custom ${product} is offered right now` };
  }
  const sees = (...more: Team[]) => itemsFor(pick.item, items.filter(item => teamAllows(item.name, new Set([...own, ...more]))))[0]?.name || null;
  const shows = sees();
  if (shows) return { shows, note: null };
  const teams = Object.keys(TEAMS) as Team[];
  const only = teams.flatMap(team => { const name = sees(team); return name ? [`Only ${TEAMS[team]}${team === 'tigers' ? '' : ' students'} see this: ${name}`] : []; });
  const both = only.length ? null : sees(...teams);
  return { shows: null, note: only.join('. ') || (both && `Only students on more than one team see this: ${both}`) };
}

async function deskList(pool: SqlPool) {
  const [list, items, withCustom] = await Promise.all([readPicks(pool), shopItems(pool), customOn(pool)]);
  const custom = withCustom ? await readPrices(pool) : null;
  return {
    on: true,
    // The names a family would see, so a row that shows nothing is easy to spot.
    picks: list.map(pick => ({ ...pick, ...showsFor(pick, items, custom) })),
    programs: Object.entries(PROGRAMS).map(([code, name]) => ({ code, name, ranks: (RANKS as RankDef[]).filter(rank => rank.program === code).sort((a, b) => a.sortOrder - b.sortOrder).map(rank => ({ id: rank.canonicalId, name: rank.name })) })),
    teams: Object.entries(TEAMS).map(([code, name]) => ({ code, name })),
    items: [...new Set(items.flatMap(item => [item.name, item.group]))].sort(),
    cycle: activeCycle(chicagoToday()).cycleNo,
  };
}

/** The caller already checked that this login works the shop. */
export async function handlePicks(input: { method: string; actor: Actor; body: Record<string, unknown>; pool: SqlPool }) {
  const { method, actor, body, pool } = input;
  if (!await featureOn(pool, 'shop_rank_picks')) {
    if (method === 'GET') return { status: 200, body: { on: false } };
    throw new CrmError(409, 'picks_off', 'Shop suggestions are not on yet. Nothing was saved.');
  }
  if (method === 'GET') return { status: 200, body: await deskList(pool) };
  const stop = (message: string) => new CrmError(400, 'bad_pick', `${message} Nothing was saved.`);
  const program = String(body.program || '') as Program;
  const [from, to] = [rankById(String(body.rankFrom || '')), rankById(String(body.rankTo || ''))];
  if (!(program in PROGRAMS)) throw stop('Choose a program.');
  if (!from || !to || from.program !== program || to.program !== program) throw stop('Choose the first and the last belt.');
  if (from.sortOrder > to.sortOrder) throw stop('The first belt is higher than the last belt.');
  const item = String(body.item || '').replace(/\s+/g, ' ').trim();
  if (item.length < 2 || item.length > 60 || (item.startsWith('custom:') ? !customOf(item) : !wordsOf(item).length)) throw stop('Type the name of the item.');
  const why = String(body.why || '').replace(/\s+/g, ' ').trim();
  if (!why || why.length > 120) throw stop('Say why in one line, 120 letters or fewer.');
  const cycles = [...new Set((Array.isArray(body.cycles) ? body.cycles : []).map(Number))].sort();
  if (cycles.some(one => !Number.isInteger(one) || one < 1 || one > 6)) throw stop('Choose cycles 1 to 6.');
  const team = body.team ? String(body.team) : null;
  if (team && !(team in TEAMS)) throw stop('Choose a team from the list.');
  const age = (value: unknown) => (value == null || value === '' ? null : Number(value));
  const [minAge, maxAge] = [age(body.minAge), age(body.maxAge)];
  for (const one of [minAge, maxAge]) if (one != null && (!Number.isInteger(one) || one < 2 || one > 99)) throw stop('Type an age from 2 to 99, or leave it blank.');
  if (minAge != null && maxAge != null && minAge > maxAge) throw stop('The first age is higher than the last age.');
  if (typeof body.active !== 'boolean') throw stop('Say if this is shown.');
  const values = [program, from.canonicalId, to.canonicalId, item, cycles, team, minAge, maxAge, why, body.active, actor.email || null];
  const id = body.id ? String(body.id) : '';
  if (id && !/^[0-9a-f-]{36}$/i.test(id)) throw stop('That line is not on the list.');
  const saved = id
    ? await pool.query(`update shop_rank_picks set program = $1, rank_from = $2, rank_to = $3, item = $4, cycles = $5, team = $6, min_age = $7, max_age = $8, why = $9, active = $10, updated_by = $11, updated_at = now() where id = $12 returning id`, [...values, id])
    : await pool.query(`insert into shop_rank_picks (program, rank_from, rank_to, item, cycles, team, min_age, max_age, why, active, updated_by, sort_order) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 60) returning id`, values);
  if (!saved.rowCount) throw new CrmError(404, 'not_found', 'That line is not on the list any more. Refresh the page.');
  return { status: 200, body: { saved: true, id: String(saved.rows[0].id), ...(await deskList(pool)) } };
}
