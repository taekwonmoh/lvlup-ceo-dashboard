/**
 * Pro Shop discounts on a real database, through the real router: the rules and what they cover,
 * who may use them, the membership test, the limits, the record of every use, and the report.
 * Nothing here charges a card. The fake card network must stay silent.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { addDays } from '../src/class-access.ts';
import { withTx } from '../src/query.ts';
import { priceSale } from '../src/sale-pricing.ts';
import { loadCustoms, priceCustom, readPrices, saveCustom } from '../src/shop-custom.ts';
import {
  applyDiscounts, discountLinesFor, holdDiscounts, isDiscountManager, isHandGiver, recordApplied, recordFreeSale, ruleBySystemKey, settleDiscounts, settleHeldDiscounts, usedBy,
  type SaleRecord,
} from '../src/shop-discount-store.ts';
import { discountedTotals } from '../src/shop-discounts.ts';
import { presetAccess } from '../src/staff-access.ts';
import { call, closeDesk, coach, desk, FAMILY, gateway, login, manager, MEMBER, openDesk, owner, parent, plainLead, pool, TODAY, VERONA_MEMBER } from './money-desk.ts';

const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];
const count = async (sql: string, params: unknown[] = []) => Number((await pool.query(`select count(*)::int as n from ${sql}`, params)).rows[0].n);
const flag = (key: string, on: boolean) => pool.query(`update crm_feature_flags set enabled = $2 where key = $1`, [key, on]);
const good = async (res: Promise<{ status: number; body: any }>) => { const got = await res; assert.equal(got.status, 200, JSON.stringify(got.body)); return got.body; };
const refused = async (res: Promise<{ status: number; body: any }>, status: number, code: string, words?: RegExp) => {
  const got = await res;
  assert.deepEqual([got.status, got.body?.error?.code], [status, code], JSON.stringify(got.body));
  if (words) assert.match(got.body.error.message, words);
  return String(got.body.error.message);
};
const actorOf = (over: Record<string, unknown>) => ({ role: 'staff', email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, platformRole: 'front_desk', exp: 0, ...over }) as any;
const DESK = actorOf({});
const OWNER = actorOf({ role: 'admin', email: 'owner@example.test', locationIds: [], canFinance: true, platformRole: 'owner' });
// The same owner, signed in with an email Google has verified. Only this login can be on the list of who gives by hand.
const LISTED = actorOf({ role: 'admin', email: 'owner@example.test', locationIds: [], canFinance: true, platformRole: 'owner', emailVerified: true });
const listed = login({ role: 'admin', email: 'owner@example.test', locationIds: [], canFinance: true, platformRole: 'owner', emailVerified: true });
const HAND_ONLY = /^Only a person on the list "Who may give by hand and take back" can do this\. An owner changes that list on Inventory\. Nothing was charged\.$/;
const rejects = (work: Promise<unknown>, code: string, words?: RegExp) => assert.rejects(work, (err: any) => {
  assert.equal(err.code, code, err.message);
  if (words) assert.match(err.message, words);
  return true;
});

let serial = 100;
const uuid = () => `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`;
const item: Record<string, string> = {};
let weaponRule = '';
let uniformRule = '';
let plain = '';
let upgrading = '';
let second = '';

async function kid(first: string, planName: string | null, to?: string) {
  const id = uuid();
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status) values ($1, $2, 'waunakee', $3, 'Sample', 'active')`, [id, FAMILY, first]);
  if (planName) await onPlan(id, planName, to);
  return id;
}
async function onPlan(memberId: string, planName: string, to?: string) {
  const plan = uuid();
  const membership = uuid();
  const ref = 'g' + serial;
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, 'waunakee', $2, 'taekwondo', 4000, 'monthly')`, [plan, 'Imported ' + serial]);
  await pool.query(`insert into memberships (id, family_id, plan_id, location_id, status, started_on, anchor_on, gymdesk_member_id) values ($1, $2, $3, 'waunakee', 'active', $4, $4, $5)`, [membership, FAMILY, plan, addDays(TODAY, -90), ref]);
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, memberId]);
  await pool.query(
    `insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, gymdesk_next_bill_on, gymdesk_subscription_id) values ('waunakee', $1, $2, $3, 4000, $4, $5)`,
    [ref, membership, planName, addDays(TODAY, 20), 's' + serial]);
  if (to) {
    const next = uuid();
    await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, 'waunakee', $2, 'taekwondo', 6000, 'monthly')`, [next, to]);
    await pool.query(`insert into membership_transfers (membership_id, to_plan_id, to_location_id, effective_on, applied_at) values ($1, $2, 'waunakee', $3, null)`, [membership, next, addDays(TODAY, 40)]);
  }
}

const ruleBody = (over: Record<string, unknown> = {}) => ({
  locationId: 'waunakee', name: 'Team night', code: '', kind: 'percent', percent: 10, appliesTo: 'all', brand: 'lvlup', locationIds: [], audience: 'anyone', planGroups: [],
  perMemberLimit: null, totalLimit: null, piecesPerUse: null, startsOn: null, endsOn: null, applyRoles: ['front_desk', 'coach', 'school_lead'],
  reasonRequired: false, emailFamily: false, active: true, targets: [], ...over,
});
const save = async (over: Record<string, unknown> = {}, who = owner) => String((await good(call(who, 'POST', '/v1/pro-shop/discounts', ruleBody(over)))).id);
const cart = (...lines: Array<[sku: string, qty?: number, variant?: string]>) => lines.map(([sku, qty = 1, variant = ''], index) => ({ refId: sku, description: sku, qty, variant, stockLine: index }));
const quote = (who: string, body: Record<string, unknown>) => call(who, 'POST', '/v1/pro-shop/discounts/quote', { locationId: 'waunakee', ...body });

/** What the sale path will do: today's prices, the discounts, the totals, and the record to write. */
async function ring(saleKey: string, lines: ReturnType<typeof cart>, over: { asks?: unknown; code?: string; memberId?: string | null; actor?: any } = {}) {
  const actor = over.actor || DESK;
  const base = await priceSale(pool, { lines: lines.map(line => ({ kind: 'item' as const, category: 'retail', amountCents: 0, taxable: true, lineTotalCents: 0, ...line })), locationId: 'waunakee', on: TODAY });
  const stock = lines.map(line => ({ itemId: item[line.refId] || line.refId, variant: line.variant, qty: line.qty }));
  const applied = await applyDiscounts(pool, { lines: base.lines, locationId: 'waunakee', on: TODAY, actor, memberId: over.memberId ?? null, asks: over.asks, code: over.code, saleKey, stock });
  const totals = discountedTotals(base.lines, applied.map(row => row.offCents), base.taxRateMilli);
  const record: SaleRecord = {
    saleKey, locationId: 'waunakee', memberId: over.memberId ?? null, familyId: over.memberId ? FAMILY : null, buyerName: 'Riley Sample', source: 'desk',
    priced: totals, uses: applied.flatMap(row => (row.use ? [row.use] : [])), actorEmail: actor.email,
  };
  return { applied, totals, record };
}
const useRows = async (saleKey: string) => (await pool.query(`select stock_line, rule_name, status, off_cents, paid_cents, void_by from shop_discount_uses where sale_key = $1 order by stock_line`, [saleKey])).rows;
const cashPaid = (saleKey: string, cents: number, taxCents: number) => pool.query(
  `insert into manual_payments (payment_ref, location_id, paid_on, amount_cents, tax_cents, kind, method, method_label, claim_key, description, ref_id, qty)
   values ($1, 'waunakee', $2, $3, $4, 'retail', 'cash', 'Cash', $5, 'tee', 'tee', 1)`, [uuid(), TODAY, cents, taxCents, 'cash:' + saleKey]);

before(async () => {
  await openDesk('crm_shop_discounts_db');
  const add = async (sku: string, name: string, category: string, cents: number, variants: string[], group: string | null = null) => {
    item[sku] = String((await one(
      `insert into pro_shop_items (sku, name, brand, category, product_group, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
       values ($1, $2, 'lvlup', $3, $4, 'Sample', $5, array['studio_pickup'], $6::jsonb, 1, 20) returning id::text as id`, [sku, name, category, group, cents, JSON.stringify(variants)])).id);
  };
  await add('weapon', 'Combat Weapon Dragon', 'Weapons', 4500, ['Youth', 'Adult'], 'Dragon');
  await add('tee', 'Team Tee', 'Apparel', 2500, ['S', 'M']);
  await add('hoodie', 'Hoodie', 'Apparel', 3999, ['S', 'M']);
  await add('sticker', 'Sticker', 'Extras', 5, []);
  await add('card', 'Gift Card', 'Gift Cards', 2500, []);
  for (const [name, group] of [['Test ADP', 'adp'], ['Test Standard', 'standard']]) {
    await pool.query(`insert into class_access_plans (name_key, name, plan_group, per_week) values (public.class_name_key($1), $1, $2, null) on conflict (name_key) do update set plan_group = excluded.plan_group`, [name, group]);
  }
  await onPlan(MEMBER, 'Test ADP');
  plain = await kid('Casey', 'Test Standard');
  upgrading = await kid('Devon', 'Test Standard', 'Test ADP');
  second = await kid('Emery', 'Test ADP');
  weaponRule = (await ruleBySystemKey(pool, 'adp_weapon'))!.id;
  uniformRule = (await ruleBySystemKey(pool, 'adp_uniform'))!.id;
});
after(async () => {
  assert.equal(gateway.sent.length, 0, 'no card was charged');
  await closeDesk();
});

test('with the switch off every read says off, every write is refused, and no new table is read', async () => {
  for (const path of ['?locationId=waunakee', '/report', `/marks?ruleId=${weaponRule}`, '/sales/pos-0000000000000001']) {
    assert.deepEqual((await good(call(owner, 'GET', '/v1/pro-shop/discounts' + path))), { on: false }, path);
  }
  for (const [path, body] of [['', ruleBody()], ['/quote', { locationId: 'waunakee', lines: cart(['tee']) }], ['/marks', { ruleId: weaponRule, memberId: MEMBER, action: 'add' }], ['/admins', { email: 'new.manager@example.test' }], ['/givers', { email: 'new.giver@example.test' }]] as const) {
    await refused(call(owner, 'POST', '/v1/pro-shop/discounts' + path, body), 409, 'discounts_off', /^Discounts are not on yet\. Nothing was (saved|charged)\.$/);
  }
  for (const table of ['shop_discount_admins', 'shop_discount_givers', 'shop_discount_marks', 'shop_discount_sales', 'shop_discount_uses', 'shop_discount_rule_targets']) assert.equal(await count(table), 0, table);
  assert.equal(await count(`audit_log where action like 'shop_%discount%' or action = 'shop_free_sale'`), 0);
  // A cart with no discount asks the new tables nothing, on or off.
  const asked: string[] = [];
  const spy = { query: (sql: string, params?: unknown[]) => { asked.push(sql); return pool.query(sql, params as any[]); } };
  const applied = await applyDiscounts(spy as any, { lines: [{ kind: 'item', refId: 'tee', amountCents: 2500, qty: 1 }], locationId: 'waunakee', on: TODAY, actor: DESK });
  assert.deepEqual(applied, [{ offCents: 0, discount: null, use: null }]);
  assert.deepEqual(asked, []);
  await flag('shop_discounts', true);
});

test('an owner says what the free weapon covers: one size, spelled the way the item spells it', async () => {
  const list = await good(call(owner, 'GET', '/v1/pro-shop/discounts?locationId=waunakee'));
  // An owner sets up discounts. Giving by hand is another list, and it starts empty.
  assert.deepEqual([list.role, list.mayManage, list.mayManual, list.mayHand, list.freeEmailOn, list.givers, list.usedUp], ['owner', true, false, false, false, [], []]);
  const seeded = list.allRules.find((rule: any) => rule.id === weaponRule);
  assert.deepEqual([seeded.coversNothing, seeded.usedCount, seeded.words], [true, 0, 'Free. Covers nothing now. Only students on ADP and Tiger Leaders. Once per student. Front desk, instructors and school leads may use it.']);
  // A rule that covers nothing is not offered at the register.
  const offered = async () => (await good(call(desk, 'GET', '/v1/pro-shop/discounts?locationId=waunakee'))).rules.map((rule: any) => rule.id).includes(weaponRule);
  assert.equal(await offered(), false);
  const { words: _w, targets: _t, coversNothing: _c, usedCount: _u, marksCount: _m, memberName: _n, ...asSaved } = seeded;
  const saved = await good(call(owner, 'POST', '/v1/pro-shop/discounts', { ...asSaved, locationId: 'waunakee', targets: [{ target: 'variant', itemId: item.weapon, variant: ' youth ' }, { target: 'variant', itemId: item.weapon, variant: 'YOUTH' }] }));
  const after = saved.allRules.find((rule: any) => rule.id === weaponRule);
  assert.deepEqual(after.targets.map((target: any) => [target.target, target.variant, target.name, target.live]), [['variant', 'Youth', 'Combat Weapon Dragon in Youth', true]]);
  assert.equal(after.words, 'Free. Only Combat Weapon Dragon in Youth. Only students on ADP and Tiger Leaders. Once per student. Front desk, instructors and school leads may use it.');
  assert.deepEqual([after.coversNothing, after.systemKey, after.updatedBy], [false, 'adp_weapon', 'owner@example.test']);
  assert.equal(await offered(), true);
  // An item that is taken out of the shop is no longer covered, and the rule says so.
  await pool.query(`update pro_shop_items set active = false where id = $1`, [item.weapon]);
  assert.equal(await offered(), false);
  const gone = (await good(call(owner, 'GET', '/v1/pro-shop/discounts?locationId=waunakee'))).allRules.find((rule: any) => rule.id === weaponRule);
  assert.deepEqual([gone.coversNothing, gone.targets[0].live], [true, false]);
  await pool.query(`update pro_shop_items set active = true where id = $1`, [item.weapon]);
  const log = await one(`select actor_email, entity_id::text as id, detail from audit_log where action = 'shop_discount_rule' order by at desc limit 1`);
  assert.deepEqual([log.actor_email, log.id, log.detail.before.targets.length, log.detail.after.targets[0].variant], ['owner@example.test', weaponRule, 0, 'Youth']);
});

test('what a rule may not be', async () => {
  const no = (over: Record<string, unknown>, words: RegExp, status = 400, code = 'bad_rule') => refused(call(owner, 'POST', '/v1/pro-shop/discounts', ruleBody(over)), status, code, words);
  const before = await count('shop_discount_rules');
  // A free rule that followed a category could be widened by moving one item into it.
  await no({ kind: 'comp', percent: null, appliesTo: 'chosen', targets: [{ target: 'category', category: 'Weapons' }] }, /A free item cannot follow a category or a product group/);
  await no({ kind: 'comp', percent: null, appliesTo: 'chosen', targets: [{ target: 'group', productGroup: 'Dragon' }] }, /A free item cannot follow a category or a product group/);
  await no({ kind: 'comp', percent: null, appliesTo: 'all' }, /A free item has to name its products/);
  await no({ appliesTo: 'chosen', targets: [{ target: 'variant', itemId: item.weapon, variant: 'XL' }] }, /Combat Weapon Dragon does not come in size XL\. Choose the size again\. Nothing was saved\./);
  await no({ appliesTo: 'chosen', targets: [{ target: 'variant', itemId: item.sticker, variant: 'Youth' }] }, /Sticker does not come in size Youth/);
  await no({ appliesTo: 'chosen', targets: [{ target: 'item', itemId: item.card }] }, /Gift cards cannot take a discount/);
  await no({ appliesTo: 'chosen', targets: [{ target: 'category', category: 'Gift Cards' }] }, /Gift cards cannot take a discount/);
  await no({ appliesTo: 'chosen', targets: [{ target: 'category', category: 'Shoes' }] }, /Choose a category from the list/);
  await no({ appliesTo: 'chosen', targets: [{ target: 'item', itemId: '00000000-0000-4000-8000-00000000dead' }] }, /Choose a product from the list/);
  await no({ applyRoles: ['front_desk', 'family'] }, /Families cannot use a discount on their own yet/);
  await no({ applyRoles: ['owner'] }, /Choose who may use it from the list/);
  await no({ percent: 100 }, /1 to 99/);
  await no({ kind: 'amount', percent: null, amountCents: 500 }, /each piece or off the sale/);
  await no({ perMemberLimit: 1 }, /how many pieces each time covers/);
  await no({ audience: 'tiers', planGroups: [] }, /at least one membership/);
  await no({ audience: 'tiers', planGroups: ['adp'], brand: 'goninja' }, /Memberships are for the LVLUP schools/);
  await no({ audience: 'one_member' }, /Pick the student this discount is for/);
  await no({ locationIds: ['eastmadison'] }, /Choose schools from the list/);
  await no({ brand: 'goninja', locationIds: ['waunakee'] }, /Choose schools from the list/);
  await no({ startsOn: '2027-03-02', endsOn: '2027-03-01' }, /end day is before the start day/);
  await no({ code: 'a b' }, /3 to 24 letters or numbers/);
  await no({ name: 'x' }, /2 to 60 letters/);
  await no({ active: 'yes' }, /every yes or no question/);
  // The automatic orders count on the two day-one rules being free.
  await no({ id: weaponRule, name: 'ADP free combat weapon' }, /It stays a free item/);
  await no({ id: '00000000-0000-4000-8000-00000000dead' }, /not on the list any more/, 404, 'not_found');
  assert.equal(await count('shop_discount_rules'), before);
  // Only an owner or a discount manager sets up rules. A school lead with the money side is neither.
  for (const who of [desk, plainLead, manager]) await refused(call(who, 'POST', '/v1/pro-shop/discounts', ruleBody()), 403, 'forbidden', /Only an owner or a discount manager can set up discounts\. Nothing was saved\./);
  for (const who of [coach, parent]) assert.equal((await call(who, 'POST', '/v1/pro-shop/discounts', ruleBody())).status, 403);
  assert.equal(await count('shop_discount_rules'), before);
  // One code, one rule.
  const first = await save({ name: 'Spring code', code: 'spring27' });
  await refused(call(owner, 'POST', '/v1/pro-shop/discounts', ruleBody({ name: 'Other', code: 'SPRING27' })), 409, 'code_taken', /Another discount already uses that code/);
  assert.equal((await one(`select code from shop_discount_rules where id = $1`, [first])).code, 'SPRING27');
  await pool.query(`delete from shop_discount_rules where id = $1`, [first]);
});

test('who a login is: a guessed lead is the front desk, an instructor needs the Pro Shop switch, and the list makes a discount manager', async () => {
  const leadsOnly = await save({ name: 'Leads only', applyRoles: ['school_lead'] });
  const coachesToo = await save({ name: 'Coaches too', applyRoles: ['coach', 'school_lead'], code: 'COACH10' });
  const none = await save({ name: 'Managers only', applyRoles: [] });
  const see = async (who: string) => {
    const list = await good(call(who, 'GET', '/v1/pro-shop/discounts?locationId=waunakee'));
    return [list.role, list.mayManage, [leadsOnly, coachesToo, none].map(id => list.rules.some((rule: any) => rule.id === id)), 'allRules' in list, 'admins' in list];
  };
  assert.deepEqual(await see(owner), ['owner', true, [true, true, true], true, true]);
  assert.deepEqual(await see(plainLead), ['school_lead', false, [true, true, false], false, false]);
  assert.deepEqual(await see(desk), ['front_desk', false, [false, false, false], false, false]);
  // Nobody gave this login a role. "Lead" is only a guess, so it is not enough.
  const guessed = login({ email: 'guess@example.test', platformRole: 'school_lead', roleAssumed: true });
  assert.deepEqual(await see(guessed), ['front_desk', false, [false, false, false], false, false]);
  // An instructor login opens the register only when its Pro Shop switch is on.
  assert.equal((await call(coach, 'GET', '/v1/pro-shop/discounts?locationId=waunakee')).status, 403);
  const shopCoach = login({ email: 'coach@example.test', platformRole: 'coach', access: { ...presetAccess('instructor'), pos: true } });
  assert.deepEqual(await see(shopCoach), ['coach', false, [false, true, false], false, false]);
  assert.equal((await call(parent, 'GET', '/v1/pro-shop/discounts?locationId=waunakee')).status, 403);
  assert.equal((await call(desk, 'GET', '/v1/pro-shop/discounts?locationId=verona')).status, 403);
  // The register never shows a code to staff who pick from the list.
  const deskList = await good(call(shopCoach, 'GET', '/v1/pro-shop/discounts?locationId=waunakee'));
  const shown = deskList.rules.find((rule: any) => rule.id === coachesToo);
  assert.deepEqual([shown.hasCode, 'code' in shown], [true, false]);

  // Only an owner changes the list of discount managers.
  for (const who of [manager, plainLead, desk]) await refused(call(who, 'POST', '/v1/pro-shop/discounts/admins', { email: 'desk@example.test' }), 403, 'forbidden', /Only an owner can change who sets up discounts/);
  await refused(call(owner, 'POST', '/v1/pro-shop/discounts/admins', { email: 'not an email' }), 400, 'bad_email');
  const added = await good(call(owner, 'POST', '/v1/pro-shop/discounts/admins', { email: ' Desk@Example.test ' }));
  assert.deepEqual(added.admins.map((row: any) => [row.email, row.addedBy]), [['desk@example.test', 'owner@example.test']]);
  await good(call(owner, 'POST', '/v1/pro-shop/discounts/admins', { email: 'desk@example.test' }));
  // On the list, and Google says the email is verified: a discount manager. Without that, still the front desk.
  assert.deepEqual(await see(desk), ['front_desk', false, [false, false, false], false, false]);
  const verified = login({ email: 'desk@example.test', platformRole: 'front_desk', emailVerified: true });
  assert.deepEqual(await see(verified), ['manager', true, [true, true, true], true, false]);
  assert.equal(await isDiscountManager(pool, actorOf({ emailVerified: true })), true);
  assert.equal(await isDiscountManager(pool, actorOf({ emailVerified: true, viewAs: { name: 'x' } })), false);
  assert.equal(await isDiscountManager(pool, actorOf({ role: 'guardian', emailVerified: true })), false);
  // A discount manager sets up rules, and still cannot name another manager.
  const theirs = await save({ name: 'Made by a manager' }, verified);
  assert.equal((await one(`select created_by from shop_discount_rules where id = $1`, [theirs])).created_by, 'desk@example.test');
  await refused(call(verified, 'POST', '/v1/pro-shop/discounts/admins', { email: 'coach@example.test' }), 403, 'forbidden');
  const removed = await good(call(owner, 'POST', '/v1/pro-shop/discounts/admins', { email: 'desk@example.test', remove: true }));
  assert.deepEqual(removed.admins, []);
  assert.deepEqual(await see(verified), ['front_desk', false, [false, false, false], false, false]);
  const log = (await pool.query(`select actor_email, detail from audit_log where action = 'shop_discount_admin' order by at`)).rows;
  assert.deepEqual(log.map(row => [row.actor_email, row.detail.email, row.detail.change]), [['owner@example.test', 'desk@example.test', 'added'], ['owner@example.test', 'desk@example.test', 'removed']]);
  await pool.query(`delete from shop_discount_rules where id = any($1::uuid[])`, [[leadsOnly, coachesToo, none, theirs]]);
});

test('a discount manager who works at one school makes rules for every school', async () => {
  // A front desk login of Waunakee alone, on the list of discount managers.
  await good(call(owner, 'POST', '/v1/pro-shop/discounts/admins', { email: 'desk@example.test' }));
  const oneSchool = login({ email: 'desk@example.test', platformRole: 'front_desk', emailVerified: true, locationIds: ['waunakee'] });
  const list = await good(call(oneSchool, 'GET', '/v1/pro-shop/discounts?locationId=waunakee'));
  assert.deepEqual([list.role, list.mayManage], ['manager', true]);
  // The form offers every school, not only the one this login works at.
  assert.deepEqual(list.schools.map((school: any) => school.id).sort(), ['deforest', 'eastmad', 'goninjaV', 'goninjaW', 'verona', 'waunakee']);
  // Their own school is still the only one they look at: another school's list is refused.
  await refused(call(oneSchool, 'GET', '/v1/pro-shop/discounts?locationId=verona'), 403, 'forbidden', /outside your access/);

  // No school named: all LVLUP schools. One other school by name. Both sides. Go Ninja alone.
  const everywhere = await save({ name: 'Everywhere' }, oneSchool);
  const elsewhere = await save({ name: 'Verona only', locationIds: ['verona'] }, oneSchool);
  const both = await save({ name: 'Both sides', brand: 'both', locationIds: ['deforest', 'goninjaV'] }, oneSchool);
  const ninja = await save({ name: 'Go Ninja', brand: 'goninja' }, oneSchool);
  const saved = (await pool.query(`select name, brand, location_ids, created_by from shop_discount_rules where id = any($1::uuid[]) order by name`, [[everywhere, elsewhere, both, ninja]])).rows;
  assert.deepEqual(saved.map(row => [row.name, row.brand, row.location_ids, row.created_by]), [
    ['Both sides', 'both', ['deforest', 'goninjaV'], 'desk@example.test'], ['Everywhere', 'lvlup', [], 'desk@example.test'],
    ['Go Ninja', 'goninja', [], 'desk@example.test'], ['Verona only', 'lvlup', ['verona'], 'desk@example.test']]);
  // The rules work at the other schools: the front desk in Verona is offered both, in Waunakee only the one for everywhere.
  const veronaDesk = login({ email: 'verona.desk@example.test', platformRole: 'front_desk', locationIds: ['verona'] });
  const offered = async (who: string, school: string) => (await good(call(who, 'GET', `/v1/pro-shop/discounts?locationId=${school}`))).rules.map((rule: any) => rule.id);
  const [atVerona, atWaunakee] = [await offered(veronaDesk, 'verona'), await offered(desk, 'waunakee')];
  assert.deepEqual([everywhere, elsewhere].map(id => atVerona.includes(id)), [true, true]);
  assert.deepEqual([everywhere, elsewhere, both, ninja].map(id => atWaunakee.includes(id)), [true, false, false, false]);
  // And they change a rule that names a school they do not work at. Each change is in the log with who made it.
  await good(call(oneSchool, 'POST', '/v1/pro-shop/discounts', ruleBody({ id: elsewhere, name: 'Verona and East', locationIds: ['verona', 'eastmad'] })));
  assert.deepEqual((await one(`select location_ids from shop_discount_rules where id = $1`, [elsewhere])).location_ids, ['verona', 'eastmad']);
  assert.equal(await count(`audit_log where action = 'shop_discount_rule' and actor_email = 'desk@example.test' and entity_id = $1`, [elsewhere]), 2);
  // A rule for one student still needs a student this login can see.
  await refused(call(oneSchool, 'POST', '/v1/pro-shop/discounts', ruleBody({ name: 'One student', audience: 'one_member', memberId: VERONA_MEMBER })), 400, 'bad_rule', /Pick the student this discount is for/);

  await pool.query(`delete from shop_discount_rules where id = any($1::uuid[])`, [[everywhere, elsewhere, both, ninja]]);
  await good(call(owner, 'POST', '/v1/pro-shop/discounts/admins', { email: 'desk@example.test', remove: true }));
});

test('the price of a cart: the server decides, a free weapon and a shirt come to $26.38, and nothing is written', async () => {
  const lines = [{ ...cart(['weapon', 1, 'Youth'])[0], priceCents: 1, amountCents: 1, offCents: 99999 }, { ...cart(['tee', 1, 'M'])[0], stockLine: 1, amountCents: 1 }];
  const got = await good(quote(desk, { lines, memberId: MEMBER, discounts: [{ line: 0, ruleId: weaponRule, offCents: 1, percent: 100 }] }));
  assert.deepEqual([got.subtotalCents, got.discountCents, got.priceCents, got.taxRateMilli, got.taxCents, got.totalCents], [7000, 4500, 2500, 5500, 138, 2638]);
  assert.deepEqual(got.lines.map((line: any) => [line.unitCents, line.offCents, line.paidCents, line.taxCents]), [[4500, 4500, 0, 0], [2500, 0, 2500, 138]]);
  assert.deepEqual(got.lines[0].discount, { ruleId: weaponRule, name: 'ADP free combat weapon', code: null, kind: 'comp', offCents: 4500, reason: null });
  assert.equal(got.lines[1].discount, null);
  // The weapon alone is a sale of $0.00, with no tax.
  const free = await good(quote(desk, { lines: cart(['weapon', 1, 'Youth']), memberId: MEMBER, discounts: [{ line: 0, ruleId: weaponRule }] }));
  assert.deepEqual([free.priceCents, free.taxCents, free.totalCents, free.taxRateMilli], [0, 0, 0, 0]);
  // No discount asked: today's prices and tax, as a sale has them.
  const none = await good(quote(desk, { lines: cart(['hoodie']) }));
  assert.deepEqual([none.subtotalCents, none.discountCents, none.taxCents, none.totalCents], [3999, 0, 220, 4219]);
  assert.equal(await count('shop_discount_sales') + await count('shop_discount_uses'), 0);
});

test('the free weapon is for students on ADP, and a saved change to ADP is enough', async () => {
  const ask = (memberId: string | null, variant = 'Youth') => quote(desk, { lines: cart(['weapon', 1, variant]), memberId, discounts: [{ line: 0, ruleId: weaponRule }] });
  await refused(ask(null), 400, 'bad_discount', /^Pick the student first\. ADP free combat weapon is only for students on ADP or Tiger Leaders\. Nothing was charged\.$/);
  await refused(ask(plain), 400, 'bad_discount', /^ADP free combat weapon is only for students on ADP or Tiger Leaders\. Nothing was charged\.$/);
  // The upgrade keeps the old plan two more months. That is when the student comes for the weapon.
  assert.equal((await good(ask(upgrading))).totalCents, 0);
  assert.equal((await good(ask(second))).totalCents, 0);
  await refused(ask(MEMBER, 'Adult'), 400, 'bad_discount', /^ADP free combat weapon does not cover Combat Weapon Dragon\. Nothing was charged\.$/);
  await refused(ask(VERONA_MEMBER), 404, 'member_not_found');
  await refused(quote(desk, { lines: cart(['tee']), memberId: MEMBER, discounts: [{ line: 0, ruleId: weaponRule }] }), 400, 'bad_discount', /does not cover Team Tee/);
  await refused(quote(desk, { lines: cart(['card']), discounts: [{ line: 0, ruleId: weaponRule }] }), 400, 'bad_discount', /^This item cannot take a discount\. Nothing was charged\.$/);
  await refused(quote(desk, { lines: [{ description: 'Typed line', qty: 1 }] }), 400, 'bad_lines', /cannot take a discount/);
  await refused(quote(desk, { locationId: 'verona', lines: cart(['tee']) }), 403, 'forbidden');
  // The owed chip: what this student can still be given.
  const owedTo = async (memberId: string) => (await good(call(desk, 'GET', `/v1/pro-shop/discounts?locationId=waunakee&memberId=${memberId}`))).owed.map((row: any) => [row.name, row.left]);
  assert.deepEqual(await owedTo(MEMBER), [['ADP free combat weapon', 1]]);
  assert.deepEqual(await owedTo(upgrading), [['ADP free combat weapon', 1]]);
  assert.deepEqual(await owedTo(plain), []);
});

test('a discount by hand is only for a login on the short list, owners and discount managers included, and needs a reason', async () => {
  const hand = (who: string, manual: unknown, reason?: string) => quote(who, { lines: cart(['hoodie']), discounts: [{ line: 0, manual, reason }] });
  // A discount manager with a verified email, to show that setting up discounts does not grant this.
  await good(call(owner, 'POST', '/v1/pro-shop/discounts/admins', { email: 'manager@example.test' }));
  const boss = login({ email: 'manager@example.test', canFinance: true, platformRole: 'school_lead', emailVerified: true });
  assert.deepEqual([(await good(call(boss, 'GET', '/v1/pro-shop/discounts?locationId=waunakee'))).role, await count('shop_discount_givers')], ['manager', 0]);
  // The list starts empty, so the server refuses everyone: the front desk, a lead, a discount manager, and an owner.
  for (const who of [desk, plainLead, boss, owner, listed]) {
    await refused(hand(who, { kind: 'free' }, 'Damaged box'), 403, 'forbidden', HAND_ONLY);
    await refused(hand(who, { kind: 'percent', percent: 10 }, 'Damaged box'), 403, 'forbidden', HAND_ONLY);
    const list = await good(call(who, 'GET', '/v1/pro-shop/discounts?locationId=waunakee'));
    assert.deepEqual([list.mayManual, list.mayHand], [false, false]);
  }
  // Only an owner of every school changes the list. A discount manager cannot, and neither can a lead or the front desk.
  for (const who of [boss, manager, plainLead, desk]) {
    await refused(call(who, 'POST', '/v1/pro-shop/discounts/givers', { email: 'desk@example.test' }), 403, 'forbidden', /^Only an owner can change who gives by hand and takes back\. Nothing was saved\.$/);
  }
  // An owner login limited to some schools carries the staff role. It is not an owner of every school.
  const someSchools = login({ role: 'staff', email: 'part.owner@example.test', locationIds: ['waunakee'], canFinance: true, platformRole: 'owner', emailVerified: true });
  await refused(call(someSchools, 'POST', '/v1/pro-shop/discounts/givers', { email: 'desk@example.test' }), 403, 'forbidden');
  await refused(call(owner, 'POST', '/v1/pro-shop/discounts/givers', { email: 'not an email' }), 400, 'bad_email');
  assert.equal(await count('shop_discount_givers'), 0);
  const added = await good(call(owner, 'POST', '/v1/pro-shop/discounts/givers', { email: ' Owner@Example.test ' }));
  assert.deepEqual(added.givers.map((row: any) => [row.email, row.addedBy]), [['owner@example.test', 'owner@example.test']]);
  await good(call(owner, 'POST', '/v1/pro-shop/discounts/givers', { email: 'owner@example.test' }));
  // The list of discount managers is not touched by it, and only an owner reads either list.
  assert.deepEqual((await good(call(owner, 'GET', '/v1/pro-shop/discounts?locationId=waunakee'))).admins.map((row: any) => row.email), ['manager@example.test']);
  assert.equal('givers' in (await good(call(boss, 'GET', '/v1/pro-shop/discounts?locationId=waunakee'))), false);
  // On the list, and Google says the email is verified: allowed. The same email without that is still refused.
  await refused(hand(owner, { kind: 'free' }, 'Damaged box'), 403, 'forbidden', HAND_ONLY);
  assert.deepEqual([await isHandGiver(pool, LISTED), await isHandGiver(pool, OWNER), await isHandGiver(pool, { ...LISTED, viewAs: { name: 'x' } }), await isHandGiver(pool, { ...LISTED, role: 'guardian' }), await isHandGiver(pool, null)],
    [true, false, false, false, false]);
  for (const who of [desk, plainLead, boss]) await refused(hand(who, { kind: 'free' }, 'Damaged box'), 403, 'forbidden', HAND_ONLY);
  const mine = await good(call(listed, 'GET', '/v1/pro-shop/discounts?locationId=waunakee'));
  assert.deepEqual([mine.mayManual, mine.mayHand, mine.givers.map((row: any) => row.email)], [true, true, ['owner@example.test']]);
  await refused(hand(listed, { kind: 'free' }), 400, 'bad_discount', /^Type a reason of 3 to 200 letters\. Nothing was charged\.$/);
  await refused(hand(listed, { kind: 'free' }, 'no'), 400, 'bad_discount', /Type a reason/);
  await refused(hand(listed, { kind: 'percent', percent: 100 }, 'Damaged box'), 400, 'bad_discount', /1 to 99/);
  const half = await good(hand(listed, { kind: 'percent', percent: 15 }, ' Damaged  box '));
  assert.deepEqual([half.discountCents, half.priceCents, half.taxCents, half.totalCents], [599, 3400, 187, 3587]);
  assert.deepEqual(half.lines[0].discount, { ruleId: null, name: 'Discount', code: null, kind: 'percent', offCents: 599, reason: 'Damaged box' });
  const five = await good(hand(listed, { kind: 'amount', amountCents: 500 }, 'Price match'));
  assert.deepEqual([five.discountCents, five.totalCents], [500, 3691]);
  const free = await good(hand(listed, { kind: 'free' }, 'Gift for a helper'));
  assert.deepEqual([free.totalCents, free.lines[0].discount.name, free.lines[0].discount.kind], [0, 'Free item', 'comp']);
  // The list alone grants it: a front desk login on it may, and it gets no other power with it.
  await good(call(owner, 'POST', '/v1/pro-shop/discounts/givers', { email: 'desk@example.test' }));
  const deskGiver = login({ email: 'desk@example.test', platformRole: 'front_desk', emailVerified: true });
  assert.equal((await good(hand(deskGiver, { kind: 'free' }, 'Gift for a helper'))).totalCents, 0);
  const theirs = await good(call(deskGiver, 'GET', '/v1/pro-shop/discounts?locationId=waunakee'));
  assert.deepEqual([theirs.role, theirs.mayManage, theirs.mayManual, 'allRules' in theirs, 'givers' in theirs], ['front_desk', false, true, false, false]);
  await refused(call(deskGiver, 'POST', '/v1/pro-shop/discounts', ruleBody({ name: 'Not theirs to make' })), 403, 'forbidden');
  await refused(call(deskGiver, 'POST', '/v1/pro-shop/discounts/givers', { email: 'coach@example.test' }), 403, 'forbidden');
  const removed = await good(call(owner, 'POST', '/v1/pro-shop/discounts/givers', { email: 'desk@example.test', remove: true }));
  assert.deepEqual(removed.givers.map((row: any) => row.email), ['owner@example.test']);
  await refused(hand(deskGiver, { kind: 'free' }, 'Gift for a helper'), 403, 'forbidden', HAND_ONLY);
  const log = (await pool.query(`select actor_email, entity_type, detail from audit_log where action = 'shop_discount_giver' order by at, id`)).rows;
  assert.deepEqual(log.map(row => [row.actor_email, row.entity_type, row.detail.email, row.detail.change]), [
    ['owner@example.test', 'shop_discount_giver', 'owner@example.test', 'added'], ['owner@example.test', 'shop_discount_giver', 'desk@example.test', 'added'],
    ['owner@example.test', 'shop_discount_giver', 'desk@example.test', 'removed']]);
  await good(call(owner, 'POST', '/v1/pro-shop/discounts/admins', { email: 'manager@example.test', remove: true }));
});

test('a student marked as already given cannot get it again, until someone says they are still owed', async () => {
  const mark = (who: string, action: string, note = '') => call(who, 'POST', '/v1/pro-shop/discounts/marks', { ruleId: weaponRule, memberId: MEMBER, action, note });
  for (const who of [desk, plainLead]) await refused(mark(who, 'add'), 403, 'forbidden', /Only an owner or a discount manager can do this/);
  await refused(call(owner, 'POST', '/v1/pro-shop/discounts/marks', { ruleId: weaponRule, memberId: VERONA_MEMBER.replace(/2$/, '9'), action: 'add' }), 404, 'member_not_found');
  await refused(mark(owner, 'maybe'), 400, 'bad_mark');
  const added = await good(mark(owner, 'add', 'Given at the fall test'));
  assert.deepEqual(added.marks.map((row: any) => [row.memberId, row.name, row.why, row.note, row.addedBy]), [[MEMBER, 'Riley Sample', 'hand', 'Given at the fall test', 'owner@example.test']]);
  await good(mark(owner, 'add', 'Again'));
  assert.equal(await count('shop_discount_marks'), 1);
  assert.deepEqual(await usedBy(pool, weaponRule, MEMBER), { count: 1, last: { on: TODAY, how: 'hand' } });
  const ask = () => quote(desk, { lines: cart(['weapon', 1, 'Youth']), memberId: MEMBER, discounts: [{ line: 0, ruleId: weaponRule }] });
  await refused(ask(), 409, 'discount_used', /^This student is marked as already given the ADP free combat weapon\. Nothing was charged\.$/);
  assert.deepEqual((await good(call(desk, 'GET', `/v1/pro-shop/discounts?locationId=waunakee&memberId=${MEMBER}`))).owed, []);
  assert.equal((await good(call(owner, 'GET', `/v1/pro-shop/discounts/marks?ruleId=${weaponRule}`))).marks.length, 1);
  await refused(call(desk, 'GET', `/v1/pro-shop/discounts/marks?ruleId=${weaponRule}`), 403, 'forbidden');
  // Still owed lets the rule give its item again. That is giving again, so only a login on the short list may.
  // An owner who is not on it is refused like a discount manager, and the mark stays.
  await pool.query(`insert into shop_discount_admins (email) values ('marks.manager@example.test')`);
  const marksBoss = login({ email: 'marks.manager@example.test', canFinance: true, platformRole: 'school_lead', emailVerified: true });
  for (const who of [owner, marksBoss]) {
    await refused(mark(who, 'remove'), 403, 'forbidden', /^Only a person on the list "Who may give by hand and take back" can do this\. An owner changes that list on Inventory\. Nothing was saved\.$/);
  }
  // A discount manager still marks a student as given. That only takes away.
  assert.equal((await good(mark(marksBoss, 'add', 'Again'))).marks.length, 1);
  await pool.query(`delete from shop_discount_admins where email = 'marks.manager@example.test'`);
  assert.equal(await count('shop_discount_marks where removed_at is null'), 1);
  await refused(ask(), 409, 'discount_used');
  assert.deepEqual((await good(mark(listed, 'remove'))).marks, []);
  await good(mark(listed, 'remove'));
  assert.equal((await good(ask())).totalCents, 0);
  assert.deepEqual(await usedBy(pool, weaponRule, MEMBER), { count: 0, last: null });
  const log = (await pool.query(`select detail->>'change' as change, entity_id::text as id from audit_log where action = 'shop_discount_mark' order by at`)).rows;
  assert.deepEqual(log, [{ change: 'marked as given', id: weaponRule }, { change: 'still owed', id: weaponRule }]);
});

test('a free sale is written once, counts as the one use, and a second weapon is refused by name and day', async () => {
  const key = 'pos-free-weapon-0000001';
  const sale = await ring(key, cart(['weapon', 1, 'Youth']), { memberId: MEMBER, asks: [{ line: 0, ruleId: weaponRule }] });
  assert.equal(sale.totals.totalCents, 0);
  assert.deepEqual(await withTx(pool, client => recordFreeSale(client, sale.record)), { already: false });
  // The same press again, and the same sale from a second tab.
  assert.deepEqual(await withTx(pool, client => recordFreeSale(client, sale.record)), { already: true });
  assert.deepEqual(await one(`select status, source, list_cents, off_cents, paid_cents, tax_cents, total_cents, tax_rate_milli, actor_email, member_id::text as member_id, settled_at is not null as settled from shop_discount_sales where sale_key = $1`, [key]),
    { status: 'done', source: 'desk', list_cents: 4500, off_cents: 4500, paid_cents: 0, tax_cents: 0, total_cents: 0, tax_rate_milli: 0, actor_email: 'desk@example.test', member_id: MEMBER, settled: true });
  assert.deepEqual(await one(`select stock_line, rule_id::text as rule_id, rule_name, kind, item_id::text as item_id, item_name, variant, qty, list_unit_cents, off_cents, paid_cents, over_limit, status from shop_discount_uses where sale_key = $1`, [key]),
    { stock_line: 0, rule_id: weaponRule, rule_name: 'ADP free combat weapon', kind: 'comp', item_id: item.weapon, item_name: 'Combat Weapon Dragon', variant: 'Youth', qty: 1, list_unit_cents: 4500, off_cents: 4500, paid_cents: 0, over_limit: false, status: 'applied' });
  const log = (await pool.query(`select actor_email, location_id, detail from audit_log where action = 'shop_free_sale'`)).rows;
  assert.equal(log.length, 1, 'one audit row for one sale');
  assert.deepEqual([log[0].actor_email, log[0].location_id, log[0].detail.saleKey, log[0].detail.offCents, log[0].detail.lines[0].item], ['desk@example.test', 'waunakee', key, 4500, 'Combat Weapon Dragon']);
  // No money row: a free item is not a payment.
  assert.equal(await count('manual_payments'), 0);
  assert.deepEqual(await usedBy(pool, weaponRule, MEMBER), { count: 1, last: { on: TODAY, how: 'sale' } });
  // Its own sale number is not counted against it. Another sale is.
  await ring(key, cart(['weapon', 1, 'Youth']), { memberId: MEMBER, asks: [{ line: 0, ruleId: weaponRule }] });
  const day = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric' }).format(new Date(TODAY + 'T12:00:00Z'));
  await rejects(ring('pos-free-weapon-0000002', cart(['weapon', 1, 'Youth']), { memberId: MEMBER, asks: [{ line: 0, ruleId: weaponRule }] }), 'discount_used',
    new RegExp(`^This student already had the ADP free combat weapon on ${day}\\. Nothing was charged\\.$`));
  // A finished sale number is never reused for another cart.
  const other = await ring('pos-free-weapon-0000003', cart(['weapon', 1, 'Youth']), { memberId: second, asks: [{ line: 0, ruleId: weaponRule }] });
  await rejects(withTx(pool, client => recordFreeSale(client, { ...other.record, saleKey: key })), 'sale_finished', /^This sale is already finished\.$/);
  await rejects(holdDiscounts(pool, { ...other.record, saleKey: key }), 'sale_finished');
  await rejects(holdDiscounts(pool, { ...sale.record }), 'sale_finished');
  await rejects(withTx(pool, client => recordApplied(client, { ...sale.record, uses: [] })), 'sale_finished');
  assert.equal((await one(`select member_id::text as member_id from shop_discount_sales where sale_key = $1`, [key])).member_id, MEMBER);
  // A sale that is not free is not written as one.
  const paid = await ring('pos-free-weapon-0000004', cart(['weapon', 1, 'Youth'], ['tee', 1, 'M']), { memberId: second, asks: [{ line: 0, ruleId: weaponRule }] });
  await rejects(withTx(pool, client => recordFreeSale(client, paid.record)), 'bad_discount', /not free/);
  assert.equal(await count('shop_discount_sales'), 1);
});

test('a sale of items priced $0.00 has no discount, and is still on record as a free sale', async () => {
  const freebie = String((await one(
    `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
     values ('freebie', 'Welcome Sticker', 'lvlup', 'Extras', 'Sample', 0, array['studio_pickup'], '[]'::jsonb, 1, 20) returning id::text as id`)).id);
  item.freebie = freebie;
  const sale = await ring('pos-zero-priced-000001', cart(['freebie', 2]));
  assert.deepEqual([sale.totals.subtotalCents, sale.totals.discountCents, sale.totals.totalCents, sale.record.uses.length], [0, 0, 0, 0]);
  assert.deepEqual(await withTx(pool, client => recordFreeSale(client, sale.record)), { already: false });
  assert.deepEqual(await withTx(pool, client => recordFreeSale(client, sale.record)), { already: true });
  assert.deepEqual(await one(`select status, list_cents, off_cents, total_cents, (select count(*)::int from shop_discount_uses u where u.sale_key = s.sale_key) as uses from shop_discount_sales s where sale_key = 'pos-zero-priced-000001'`),
    { status: 'done', list_cents: 0, off_cents: 0, total_cents: 0, uses: 0 });
  assert.equal(await count(`audit_log where action = 'shop_free_sale' and detail->>'saleKey' = 'pos-zero-priced-000001'`), 1);
  // A discount on something that costs nothing is no discount.
  const asked = await ring('pos-zero-priced-000002', cart(['freebie']), { actor: LISTED, asks: [{ line: 0, manual: { kind: 'free' }, reason: 'Welcome gift' }] });
  assert.deepEqual(asked.applied, [{ offCents: 0, discount: null, use: null }]);
  await pool.query(`update pro_shop_items set active = false where id = $1`, [freebie]);
});

test('giving another one is only for a login on the short list, with a reason, and it is on record', async () => {
  const again = (actor: any, reason?: string) => ring('pos-second-weapon-000001', cart(['weapon', 1, 'Youth']), { actor, memberId: MEMBER, asks: [{ line: 0, ruleId: weaponRule, overLimit: true, reason }] });
  await rejects(again(DESK, 'Lost the first one'), 'forbidden', HAND_ONLY);
  // An owner whose login is not on the list, and a discount manager, are refused the same way.
  await rejects(again(OWNER, 'Lost the first one'), 'forbidden', HAND_ONLY);
  await pool.query(`insert into shop_discount_admins (email) values ('desk@example.test')`);
  await rejects(again(actorOf({ emailVerified: true }), 'Lost the first one'), 'forbidden', HAND_ONLY);
  await pool.query(`delete from shop_discount_admins where email = 'desk@example.test'`);
  // Nobody is signed in on an automatic order, so it can never go over a limit.
  await rejects(applyDiscounts(pool, { lines: [{ kind: 'item', refId: 'weapon', amountCents: 4500, qty: 1, variant: 'Youth', stockLine: 0 }], locationId: 'waunakee', on: TODAY, actor: null, system: true, memberId: MEMBER,
    asks: [{ line: 0, ruleId: weaponRule, overLimit: true, reason: 'Lost the first one' }] }), 'forbidden', HAND_ONLY);
  await rejects(again(LISTED), 'bad_discount', /^Type a reason of 3 to 200 letters to give another one\. Nothing was charged\.$/);
  // The register is told the limit is used up for this student, so it can offer "give it anyway" to a listed login only.
  assert.deepEqual((await good(call(listed, 'GET', `/v1/pro-shop/discounts?locationId=waunakee&memberId=${MEMBER}`))).usedUp, [weaponRule]);
  assert.deepEqual((await good(call(listed, 'GET', `/v1/pro-shop/discounts?locationId=waunakee&memberId=${upgrading}`))).usedUp, []);
  assert.deepEqual((await good(call(listed, 'GET', '/v1/pro-shop/discounts?locationId=waunakee'))).usedUp, []);
  const sale = await again(LISTED, 'Lost the first one');
  assert.equal(sale.record.uses[0].overLimit, true);
  await withTx(pool, client => recordFreeSale(client, sale.record));
  assert.deepEqual(await one(`select over_limit, reason, actor_email from shop_discount_uses where sale_key = 'pos-second-weapon-000001'`), { over_limit: true, reason: 'Lost the first one', actor_email: 'owner@example.test' });
  const log = (await pool.query(`select detail from audit_log where action = 'shop_manual_discount'`)).rows;
  assert.deepEqual(log.map(row => [row.detail.saleKey, row.detail.overLimit, row.detail.reason, row.detail.ruleName]), [['pos-second-weapon-000001', true, 'Lost the first one', 'ADP free combat weapon']]);
  assert.equal((await usedBy(pool, weaponRule, MEMBER)).count, 2);
});

test('a price typed down to $0.00 is in the log: who, which item, and the old price', async () => {
  const zeroLog = async () => (await pool.query(`select actor_email, entity_type, entity_id::text as id, location_id, detail from audit_log where action = 'shop_price_zero' order by at, detail->>'sku'`)).rows;
  const add = async (sku: string, name: string, cents: number, variants: string[]) => String((await one(
    `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
     values ($1, $2, 'lvlup', 'Extras', 'Sample', $3, array['studio_pickup'], $4::jsonb, 1, 5) returning id::text as id`, [sku, name, cents, JSON.stringify(variants)])).id);
  const patch = await add('patch', 'Team Patch', 800, []);
  const small = await add('band-s', 'Wrist Band', 600, ['S']);
  const large = await add('band-l', 'Wrist Band', 700, ['L']);
  const gift = await add('gift', 'Welcome Gift', 0, []);
  const itemBody = (cents: number) => ({ id: patch, name: 'Team Patch', brand: 'lvlup', priceCents: cents });
  const save = (who: string, cents: number) => call(who, 'POST', '/v1/shop/inventory', itemBody(cents));

  // A change to another price is not this log.
  assert.equal((await good(save(desk, 900))).item.priceCents, 900);
  assert.deepEqual(await zeroLog(), []);
  // One item, by the front desk: the price is saved, and the line says who, what and the old price.
  assert.equal((await good(save(desk, 0))).item.priceCents, 0);
  assert.deepEqual(await zeroLog(), [{ actor_email: 'desk@example.test', entity_type: 'pro_shop_item', id: patch, location_id: null,
    detail: { sku: 'patch', name: 'Team Patch', sizes: [], oldPriceCents: 900, newPriceCents: 0, via: 'item' } }]);
  // Saved again at $0.00: it was already free, so there is no second line.
  await good(save(desk, 0));
  assert.equal((await zeroLog()).length, 1);
  // Put back, and typed down again by an owner: a second line, with that price.
  await good(save(owner, 1200));
  await good(save(owner, 0));
  assert.deepEqual((await zeroLog()).map(row => [row.actor_email, row.detail.oldPriceCents]), [['desk@example.test', 900], ['owner@example.test', 1200]]);

  // A whole product at once: one line for each size that had a price, with its own old price. The free one has none.
  const group = await good(call(desk, 'POST', '/v1/shop/inventory/group', { ids: [small, large, gift], shared: { priceCents: 0 } }));
  assert.deepEqual(group.items.map((row: any) => row.priceCents), [0, 0, 0]);
  assert.deepEqual((await zeroLog()).slice(2).map(row => [row.actor_email, row.id, row.detail.sku, row.detail.sizes, row.detail.oldPriceCents, row.detail.via]), [
    ['desk@example.test', large, 'band-l', ['L'], 700, 'product'], ['desk@example.test', small, 'band-s', ['S'], 600, 'product']]);
  // A product save that does not touch the price, or sets another price, writes nothing.
  await good(call(desk, 'POST', '/v1/shop/inventory/group', { ids: [small, large], shared: { lowStockAt: 2 } }));
  await good(call(desk, 'POST', '/v1/shop/inventory/group', { ids: [small, large], shared: { priceCents: 500 } }));
  assert.equal((await zeroLog()).length, 4);

  // The sale of the free item is on record as a free sale with no discount, so the two lines read together.
  item.patch = patch;
  const sale = await ring('pos-typed-zero-0001', cart(['patch']));
  assert.deepEqual([sale.totals.subtotalCents, sale.totals.totalCents, sale.record.uses.length], [0, 0, 0]);
  await withTx(pool, client => recordFreeSale(client, sale.record));
  assert.equal(await count(`audit_log where action = 'shop_free_sale' and detail->>'saleKey' = 'pos-typed-zero-0001'`), 1);

  // With the discounts switch off the save works as before and writes no line.
  await good(save(owner, 1500));
  await flag('shop_discounts', false);
  try {
    assert.equal((await good(save(desk, 0))).item.priceCents, 0);
    await good(call(desk, 'POST', '/v1/shop/inventory/group', { ids: [small, large], shared: { priceCents: 0 } }));
    assert.equal((await zeroLog()).length, 4);
  } finally {
    await flag('shop_discounts', true);
  }
  // A family login cannot change a price at all.
  await refused(save(parent, 0), 403, 'forbidden');
  await pool.query(`update pro_shop_items set active = false where id = any($1::uuid[])`, [[patch, small, large, gift]]);
});

test('one item each time: two lines of a once-only rule, and one line of 2, are both refused', async () => {
  const two = cart(['weapon', 1, 'Youth'], ['weapon', 1, 'Youth']);
  await rejects(ring('pos-two-lines-00000001', two, { memberId: second, asks: [{ line: 0, ruleId: weaponRule }, { line: 1, ruleId: weaponRule }] }), 'bad_discount',
    /^ADP free combat weapon covers 1 item in a sale\. Remove it from the other line\. Nothing was charged\.$/);
  await rejects(ring('pos-two-lines-00000002', cart(['weapon', 2, 'Youth']), { memberId: second, asks: [{ line: 0, ruleId: weaponRule }] }), 'bad_discount',
    /^ADP free combat weapon covers 1 item in a sale\. Put 1 item on a line of its own\. Nothing was charged\.$/);
  // One free and one paid for is fine.
  const sale = await ring('pos-two-lines-00000003', two, { memberId: second, asks: [{ line: 1, ruleId: weaponRule }] });
  assert.deepEqual([sale.totals.discountCents, sale.totals.priceCents, sale.totals.taxCents, sale.totals.totalCents], [4500, 4500, 248, 4748]);
  assert.deepEqual(sale.record.uses.map(use => use.stockLine), [1]);
  // And the write counts the pieces again, whatever it is handed.
  const forged = { ...sale.record, uses: [sale.record.uses[0], { ...sale.record.uses[0], stockLine: 0 }], priced: { ...sale.record.priced, subtotalCents: 9000, discountCents: 9000, priceCents: 0, taxCents: 0, totalCents: 0, taxRateMilli: 0 } };
  await rejects(withTx(pool, client => recordFreeSale(client, forged)), 'bad_discount', /covers 1 item in a sale/);
  assert.equal(await count(`shop_discount_sales where sale_key like 'pos-two-lines-%'`), 0);
});

test('what is discounted is what leaves the shelf', async () => {
  const lines = cart(['weapon', 1, 'Youth']);
  const base = await priceSale(pool, { lines: lines.map(line => ({ kind: 'item' as const, category: 'retail', amountCents: 0, taxable: true, lineTotalCents: 0, ...line })), locationId: 'waunakee', on: TODAY });
  const apply = (stock: any, over: Record<string, unknown> = {}) => applyDiscounts(pool, { lines: base.lines.map(line => ({ ...line, ...over })), locationId: 'waunakee', on: TODAY, actor: DESK, memberId: second, asks: [{ line: 0, ruleId: weaponRule }], stock });
  const changed = /^The items in this sale changed\. Refresh the page and try again\. Nothing was charged\.$/;
  await rejects(apply([{ itemId: item.tee, variant: 'Youth', qty: 1 }]), 'bad_discount', changed);
  await rejects(apply([{ itemId: item.weapon, variant: 'Adult', qty: 1 }]), 'bad_discount', changed);
  await rejects(apply([{ itemId: item.weapon, variant: 'Youth', qty: 2 }]), 'bad_discount', changed);
  await rejects(apply([]), 'bad_discount', changed);
  await rejects(apply([{ itemId: item.weapon, variant: 'Youth', qty: 1 }], { stockLine: null }), 'bad_discount', changed);
  assert.equal((await apply([{ itemId: item.weapon, variant: 'youth', qty: 1 }]))[0].offCents, 4500);
  // A quote has no stock list yet. The line number is still needed.
  assert.equal((await apply(null))[0].offCents, 4500);
});

test('a typed code goes on every line it covers, counts as one use, and never stacks on a picked discount', async () => {
  const team = await save({ name: 'Team ten', code: 'team10', appliesTo: 'chosen', targets: [{ target: 'category', category: 'Apparel' }], totalLimit: 2, piecesPerUse: 5, applyRoles: ['front_desk'] });
  const lines = cart(['tee', 1, 'M'], ['hoodie', 1, 'S'], ['weapon', 1, 'Youth']);
  const got = await good(quote(desk, { lines, promoCode: ' Team10 ' }));
  assert.deepEqual(got.lines.map((line: any) => [line.offCents, line.discount?.name ?? null, line.discount?.code ?? null]), [[250, 'Team ten', 'TEAM10'], [399, 'Team ten', 'TEAM10'], [0, null, null]]);
  assert.deepEqual([got.subtotalCents, got.discountCents, got.priceCents, got.taxCents, got.totalCents, got.promoCode], [10999, 649, 10350, 569, 10919, 'TEAM10']);
  // One discount per line: the weapon picked for a line wins there, and the code takes the rest.
  const mixed = await good(quote(desk, { lines, memberId: second, promoCode: 'TEAM10', discounts: [{ line: 2, ruleId: weaponRule }] }));
  assert.deepEqual(mixed.lines.map((line: any) => [line.offCents, line.discount?.name]), [[250, 'Team ten'], [399, 'Team ten'], [4500, 'ADP free combat weapon']]);
  await refused(quote(desk, { lines, promoCode: 'NOPE99' }), 400, 'bad_discount', /^That code was not found\. Check the letters and try again\. Nothing was charged\.$/);
  await refused(quote(desk, { lines: cart(['weapon', 1, 'Youth']), promoCode: 'TEAM10' }), 400, 'bad_discount', /^Team ten does not cover anything in this sale\. Nothing was charged\.$/);
  // An instructor is not on this rule, with the code or without.
  const shopCoach = login({ email: 'coach@example.test', platformRole: 'coach', access: { ...presetAccess('instructor'), pos: true } });
  await refused(quote(shopCoach, { lines, promoCode: 'TEAM10' }), 400, 'bad_discount', /^Team ten is not on your login\. Ask an owner or a discount manager\. Nothing was charged\.$/);

  // Two lines in one sale are one use.
  const first = await ring('pos-team-code-00000001', lines, { code: 'TEAM10' });
  assert.equal(first.record.uses.length, 2);
  await withTx(pool, client => recordApplied(client, first.record));
  assert.deepEqual(await useRows('pos-team-code-00000001'), [
    { stock_line: 0, rule_name: 'Team ten', status: 'applied', off_cents: 250, paid_cents: 2250, void_by: null },
    { stock_line: 1, rule_name: 'Team ten', status: 'applied', off_cents: 399, paid_cents: 3600, void_by: null },
  ]);
  assert.equal((await one(`select status from shop_discount_sales where sale_key = 'pos-team-code-00000001'`)).status, 'done');
  // Cash: the same rows again do nothing.
  await withTx(pool, client => recordApplied(client, first.record));
  assert.equal(await count(`shop_discount_uses where sale_key = 'pos-team-code-00000001'`), 2);
  const secondSale = await ring('pos-team-code-00000002', cart(['tee', 1, 'M']), { code: 'TEAM10' });
  await withTx(pool, client => recordApplied(client, secondSale.record));
  await rejects(ring('pos-team-code-00000003', cart(['tee', 1, 'M']), { code: 'TEAM10' }), 'discount_used', /^Team ten has been used twice\. That is all it allows\. Nothing was charged\.$/);

  // A code for 1 piece goes on the first line that fits, and a line of 2 does not fit.
  const single = await save({ name: 'One tee', code: 'ONETEE', kind: 'amount', percent: null, amountCents: 500, amountPer: 'piece', appliesTo: 'chosen', targets: [{ target: 'item', itemId: item.tee }, { target: 'item', itemId: item.hoodie }], piecesPerUse: 1 });
  const oneOnly = await good(quote(desk, { lines: cart(['tee', 2, 'M'], ['hoodie', 1, 'S'], ['tee', 1, 'S']), promoCode: 'ONETEE' }));
  assert.deepEqual(oneOnly.lines.map((line: any) => line.offCents), [0, 500, 0]);
  await refused(quote(desk, { lines: cart(['tee', 2, 'M']), promoCode: 'ONETEE' }), 400, 'bad_discount', /^One tee covers 1 item in a sale\. Put 1 item on a line of its own\. Nothing was charged\.$/);
  await pool.query(`update shop_discount_rules set active = false where id = any($1::uuid[])`, [[team, single]]);
  await refused(quote(desk, { lines, promoCode: 'TEAM10' }), 400, 'bad_discount', /^Team ten is turned off\. Nothing was charged\.$/);
});

test('dollars off the sale come off once, even when the rule is named on two lines', async () => {
  const ten = await save({ name: 'Ten off', kind: 'amount', percent: null, amountCents: 1000, amountPer: 'sale', appliesTo: 'all', applyRoles: ['front_desk'] });
  const lines = cart(['tee', 1, 'M'], ['sticker'], ['hoodie', 1, 'S']);
  const both = await good(quote(desk, { lines, discounts: [{ line: 0, ruleId: ten }, { line: 2, ruleId: ten }] }));
  assert.deepEqual(both.lines.map((line: any) => line.offCents), [385, 0, 615]);
  assert.deepEqual([both.discountCents, both.priceCents, both.taxCents, both.totalCents], [1000, 5504, 303, 5807]);
  // A share that rounds to nothing is no discount on that line, and no use is written for it.
  const small = await ring('pos-ten-off-000000001', cart(['hoodie', 1, 'S'], ['sticker']), { asks: [{ line: 0, ruleId: ten }, { line: 1, ruleId: ten }] });
  assert.deepEqual(small.applied.map(row => [row.offCents, row.discount === null, row.use === null]), [[999, false, false], [1, false, false]]);
  const tiny = await ring('pos-ten-off-000000002', [{ refId: 'hoodie', description: 'hoodie', qty: 20, variant: 'S', stockLine: 0 }, { refId: 'sticker', description: 'sticker', qty: 1, variant: '', stockLine: 1 }], { asks: [{ line: 0, ruleId: ten }, { line: 1, ruleId: ten }] });
  assert.deepEqual(tiny.applied.map(row => [row.offCents, row.discount, row.use === null ? null : row.use.offCents]), [[1000, tiny.applied[0].discount, 1000], [0, null, null]]);
  assert.equal(tiny.record.uses.length, 1);
  await pool.query(`update shop_discount_rules set active = false where id = $1`, [ten]);
});

test('a card sale holds its uses, and a hold nobody will finish stops counting after 15 minutes', async () => {
  const once = await save({ name: 'First hoodie', kind: 'percent', percent: 50, appliesTo: 'chosen', targets: [{ target: 'item', itemId: item.hoodie }], perMemberLimit: 1, piecesPerUse: 1, applyRoles: ['front_desk'] });
  const ask = (key: string, memberId = plain) => ring(key, cart(['hoodie', 1, 'S']), { memberId, asks: [{ line: 0, ruleId: once }] });
  const key = 'pos-card-hold-00000001';
  const sale = await ask(key);
  assert.deepEqual([sale.totals.discountCents, sale.totals.priceCents, sale.totals.taxCents, sale.totals.totalCents], [1999, 2000, 110, 2110]);
  await holdDiscounts(pool, sale.record);
  await holdDiscounts(pool, sale.record);
  assert.deepEqual(await useRows(key), [{ stock_line: 0, rule_name: 'First hoodie', status: 'held', off_cents: 1999, paid_cents: 2000, void_by: null }]);
  assert.equal((await one(`select status from shop_discount_sales where sale_key = $1`, [key])).status, 'held');
  // While it is held it counts: the same student at a second register is refused.
  await rejects(ask('pos-card-hold-00000002'), 'discount_used', /already had the First hoodie/);
  assert.deepEqual((await discountLinesFor(pool, key)).map(line => [line.stockLine, line.itemName, line.listCents, line.offCents, line.ruleName, line.status]), [[0, 'Hoodie', 3999, 1999, 'First hoodie', 'held']]);
  // The tab was closed. 20 minutes later, with no card claim and no payment, the hold is not a use.
  await pool.query(`update shop_discount_uses set created_at = now() - interval '20 minutes' where sale_key = $1`, [key]);
  assert.equal((await usedBy(pool, once, plain)).count, 0);
  assert.equal((await ask('pos-card-hold-00000002')).totals.discountCents, 1999);
  // A card claim that may have been paid keeps it counting, however old.
  await pool.query(`insert into billing_gateway_claims (idempotency_key, kind, location_id, amount_cents, invoice_number, status) values ($1, 'charge', 'waunakee', 2110, 'INV-1', 'pending')`, [key]);
  await rejects(ask('pos-card-hold-00000002'), 'discount_used');
  await pool.query(`update billing_gateway_claims set status = 'declined', staff_reason = 'unconfirmed' where idempotency_key = $1`, [key]);
  await rejects(ask('pos-card-hold-00000002'), 'discount_used');
  // And its rows are not replaced by another cart while nobody knows if the card was charged.
  const otherCart = await ring(key, cart(['hoodie', 1, 'M']), { memberId: plain, asks: [{ line: 0, ruleId: once }] });
  await rejects(holdDiscounts(pool, otherCart.record), 'sale_unclear', /^A card may already have been charged for this sale\. Look it up before you try again\. Nothing was charged\.$/);
  // A clear decline frees it.
  await pool.query(`update billing_gateway_claims set status = 'declined', staff_reason = null where idempotency_key = $1`, [key]);
  assert.equal((await usedBy(pool, once, plain)).count, 0);
  await holdDiscounts(pool, otherCart.record);
  assert.equal((await one(`select variant from shop_discount_uses where sale_key = $1`, [key])).variant, 'M');

  // The card answered. Declined: the hold is void. Approved after all: it comes back.
  await settleDiscounts(pool, key, 'void', 'Card declined');
  assert.deepEqual(await useRows(key), [{ stock_line: 0, rule_name: 'First hoodie', status: 'void', off_cents: 1999, paid_cents: 2000, void_by: 'system:not_paid' }]);
  assert.equal((await usedBy(pool, once, plain)).count, 0);
  assert.deepEqual(await discountLinesFor(pool, key), []);
  await settleDiscounts(pool, key, 'done');
  await settleDiscounts(pool, key, 'done');
  assert.deepEqual((await useRows(key)).map(row => [row.status, row.void_by]), [['applied', null]]);
  assert.equal((await one(`select status from shop_discount_sales where sale_key = $1`, [key])).status, 'done');
  // A finished sale is never voided by a late answer.
  await settleDiscounts(pool, key, 'void');
  assert.deepEqual((await useRows(key)).map(row => row.status), ['applied']);
  await rejects(ask('pos-card-hold-00000003'), 'discount_used');
  // The same sale with no discount: what was held for it is let go.
  const dropKey = 'pos-card-hold-00000004';
  await holdDiscounts(pool, (await ask(dropKey, second)).record);
  await holdDiscounts(pool, { ...(await ring(dropKey, cart(['hoodie', 1, 'S']))).record });
  assert.deepEqual((await useRows(dropKey)).map(row => [row.status, row.void_by]), [['void', 'system:replaced']]);
  assert.equal((await usedBy(pool, once, second)).count, 0);
  await pool.query(`delete from billing_gateway_claims`);
});

test('two registers ask for the last use at the same moment, and one gets it', async () => {
  const last = await save({ name: 'Last one', kind: 'percent', percent: 20, appliesTo: 'chosen', targets: [{ target: 'item', itemId: item.tee }], totalLimit: 1, piecesPerUse: 1, applyRoles: ['front_desk'] });
  // Both registers priced the cart while the use was still free.
  const [a, b] = await Promise.all(['pos-last-use-000000001', 'pos-last-use-000000002'].map(key => ring(key, cart(['tee', 1, 'M']), { asks: [{ line: 0, ruleId: last }] })));
  const done = await Promise.allSettled([holdDiscounts(pool, a.record), withTx(pool, client => recordApplied(client, b.record))]);
  assert.deepEqual(done.map(result => result.status).sort(), ['fulfilled', 'rejected']);
  const lost = done.find(result => result.status === 'rejected') as PromiseRejectedResult;
  assert.equal(lost.reason.code, 'discount_used');
  assert.match(lost.reason.message, /^Last one has been used once\. That is all it allows\. Nothing was charged\.$/);
  assert.equal(await count(`shop_discount_uses where rule_id = $1 and status in ('held', 'applied')`, [last]), 1);
  assert.equal(await count(`shop_discount_sales where sale_key like 'pos-last-use-%'`), 1);
  // Once per student, at the same moment, for one student.
  const mine = await save({ name: 'Mine once', kind: 'percent', percent: 20, appliesTo: 'chosen', targets: [{ target: 'item', itemId: item.tee }], perMemberLimit: 1, piecesPerUse: 1, applyRoles: ['front_desk'] });
  const tries = await Promise.all([1, 2, 3, 4].map(n => ring(`pos-mine-once-00000000${n}`, cart(['tee', 1, 'M']), { memberId: upgrading, asks: [{ line: 0, ruleId: mine }] })));
  const results = await Promise.allSettled(tries.map(sale => holdDiscounts(pool, sale.record)));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal((await usedBy(pool, mine, upgrading)).count, 1);
  await pool.query(`update shop_discount_rules set active = false where id = any($1::uuid[])`, [[last, mine]]);
});

test('the daily step settles what the register left open', async () => {
  const rule = await save({ name: 'Daily step', kind: 'percent', percent: 20, appliesTo: 'chosen', targets: [{ target: 'item', itemId: item.tee }], applyRoles: ['front_desk'] });
  const hold = async (key: string) => { const sale = await ring(key, cart(['tee', 1, 'M']), { asks: [{ line: 0, ruleId: rule }] }); await holdDiscounts(pool, sale.record); return sale; };
  const age = (key: string, minutes: number) => pool.query(`update shop_discount_sales set created_at = now() - make_interval(mins => $2) where sale_key = $1`, [key, minutes]);
  const state = async (key: string) => { const row = await one(`select s.status, (select string_agg(u.status || coalesce(':' || u.void_by, ''), ',') from shop_discount_uses u where u.sale_key = s.sale_key) as uses from shop_discount_sales s where s.sale_key = $1`, [key]); return [row.status, row.uses]; };
  // 20 percent off a $25.00 tee: $20.00 and $1.10 tax.
  const paid = await hold('pos-daily-paid-0000001');
  assert.deepEqual([paid.totals.priceCents, paid.totals.taxCents], [2000, 110]);
  await cashPaid('pos-daily-paid-0000001', 2000, 110);
  await hold('pos-daily-other-000001');
  await cashPaid('pos-daily-other-000001', 2500, 138);
  await hold('pos-daily-fresh-000001');
  await hold('pos-daily-old-00000001');
  await age('pos-daily-old-00000001', 90);
  await hold('pos-daily-unclear-0001');
  await age('pos-daily-unclear-0001', 90);
  await pool.query(`insert into billing_gateway_claims (idempotency_key, kind, location_id, amount_cents, invoice_number, status) values ('pos-daily-unclear-0001', 'charge', 'waunakee', 2110, 'INV-2', 'pending')`);
  await hold('pos-daily-late-0000001');
  await settleDiscounts(pool, 'pos-daily-late-0000001', 'void');
  await cashPaid('pos-daily-late-0000001', 2000, 110);

  assert.deepEqual(await settleHeldDiscounts(pool), { done: 1, voided: 2, back: 1, returned: 0 });
  assert.deepEqual(await state('pos-daily-paid-0000001'), ['done', 'applied']);
  // The payment that was saved is for the full price: the sale went on without the discount.
  assert.deepEqual(await state('pos-daily-other-000001'), ['void', 'void:system:not_paid']);
  assert.deepEqual(await state('pos-daily-fresh-000001'), ['held', 'held']);
  assert.deepEqual(await state('pos-daily-old-00000001'), ['void', 'void:system:not_paid']);
  // Nobody knows if this card was charged. It is left alone.
  assert.deepEqual(await state('pos-daily-unclear-0001'), ['held', 'held']);
  assert.deepEqual(await state('pos-daily-late-0000001'), ['done', 'applied']);
  // Twice is safe.
  assert.deepEqual(await settleHeldDiscounts(pool), { done: 0, voided: 0, back: 0, returned: 0 });
  // With the switch off it still settles what was held before.
  await flag('shop_discounts', false);
  await age('pos-daily-fresh-000001', 90);
  assert.deepEqual(await settleHeldDiscounts(pool), { done: 0, voided: 1, back: 0, returned: 0 });
  await flag('shop_discounts', true);

  // A discounted tee that was paid for and refunded whole is no longer a use. A free item is not touched by a refund.
  const ref = (await one(`select payment_ref::text as ref, line_no from manual_payments where claim_key = 'cash:pos-daily-paid-0000001'`));
  await pool.query(
    `insert into pro_shop_returns (return_key, payment_ref, location_id, kind, status, lines, restock, amount_cents, reason, actor_email)
     values ('return-daily-0000000001', $1, 'waunakee', 'refund', 'open', $2::jsonb, true, 2110, 'Wrong size', 'desk@example.test')`,
    [ref.ref, JSON.stringify([{ from: String(ref.line_no), lineNo: ref.line_no, itemId: item.tee, name: 'Team Tee', variant: 'M', qty: 1 }])]);
  // The refund is not finished yet. Nothing changes until it is.
  assert.deepEqual(await settleHeldDiscounts(pool), { done: 0, voided: 0, back: 0, returned: 0 });
  await pool.query(`update pro_shop_returns set status = 'done', closed_at = now() where return_key = 'return-daily-0000000001'`);
  assert.deepEqual(await settleHeldDiscounts(pool), { done: 0, voided: 0, back: 0, returned: 1 });
  assert.deepEqual(await settleHeldDiscounts(pool), { done: 0, voided: 0, back: 0, returned: 0 });
  assert.deepEqual(await state('pos-daily-paid-0000001'), ['done', 'void:system:returned']);
  assert.equal((await one(`select void_reason from shop_discount_uses where sale_key = 'pos-daily-paid-0000001'`)).void_reason, 'Returned');
  assert.equal(await count(`shop_discount_uses where sale_key = 'pos-free-weapon-0000001' and status = 'applied'`), 1);
  await pool.query(`delete from billing_gateway_claims`);
  await pool.query(`update shop_discount_rules set active = false where id = $1`, [rule]);
});

test('the free custom uniform covers the standard uniform, and the family pays the rest', async () => {
  const prices = await readPrices(pool as any);
  const fancy = priceCustom(prices, 'uniform', { style: 'ata-mid', size: '3', collar: 'leadership', lettering: 'champ1', patch: 'lead', champion: 'State champion 2026, forms' });
  assert.equal(fancy.priceCents, 26900);
  const orderId = await saveCustom(pool as any, { locationId: 'waunakee', memberId: MEMBER, familyId: FAMILY, priced: fancy, createdBy: 'desk@example.test' } as any);
  assert.equal((await loadCustoms(pool, [orderId])).size, 1);
  const seeded = (await good(call(owner, 'GET', '/v1/pro-shop/discounts?locationId=waunakee'))).allRules.find((rule: any) => rule.id === uniformRule);
  assert.deepEqual([seeded.capStyle, seeded.coversNothing], ['ata-mid', true]);
  const { words: _w, targets: _t, coversNothing: _c, usedCount: _u, marksCount: _m, memberName: _n, ...asSaved } = seeded;
  const saved = await good(call(owner, 'POST', '/v1/pro-shop/discounts', { ...asSaved, locationId: 'waunakee', targets: [{ target: 'custom', customProduct: 'uniform' }] }));
  assert.equal(saved.allRules.find((rule: any) => rule.id === uniformRule).words,
    'Free up to the price of a standard ATA Middleweight uniform. Only a custom uniform. Only students on ADP and Tiger Leaders. Once per student. Front desk, instructors and school leads may use it.');
  const lines = [{ refId: orderId, description: fancy.name, qty: 1, variant: fancy.variant, stockLine: 0 }];
  const got = await good(quote(desk, { lines, memberId: MEMBER, discounts: [{ line: 0, ruleId: uniformRule }] }));
  assert.deepEqual([got.subtotalCents, got.discountCents, got.priceCents, got.taxCents, got.totalCents], [26900, 19900, 7000, 385, 7385]);
  await refused(quote(desk, { lines, memberId: plain, discounts: [{ line: 0, ruleId: uniformRule }] }), 400, 'bad_discount', /only for students on ADP/);
  // The record keeps the custom order's own id, and no shop item.
  const sale = await ring('pos-free-uniform-000001', lines, { memberId: MEMBER, asks: [{ line: 0, ruleId: uniformRule }] });
  assert.deepEqual([sale.record.uses[0].customOrderId, sale.record.uses[0].itemId, sale.record.uses[0].offCents, sale.record.uses[0].paidCents], [orderId, null, 19900, 7000]);
  // The cap follows the price list. No number is saved on the rule.
  await pool.query(`update shop_custom_prices set price_cents = 21000 where product = 'uniform' and part = 'style' and code = 'ata-mid'`);
  // An order priced before the change is refused as it always was, discount or not.
  await refused(quote(desk, { lines, memberId: MEMBER, discounts: [{ line: 0, ruleId: uniformRule }] }), 409, 'price_changed');
  const dearer = priceCustom(await readPrices(pool as any), 'uniform', { style: 'ata-mid', size: '3', collar: 'leadership', lettering: 'champ1', patch: 'lead', champion: 'State champion 2026, forms' });
  const laterId = await saveCustom(pool as any, { locationId: 'waunakee', memberId: MEMBER, familyId: FAMILY, priced: dearer, createdBy: 'desk@example.test' } as any);
  const later = await good(quote(desk, { lines: [{ ...lines[0], refId: laterId }], memberId: MEMBER, discounts: [{ line: 0, ruleId: uniformRule }] }));
  assert.deepEqual([later.subtotalCents, later.discountCents, later.priceCents], [28000, 21000, 7000]);
  // A plain standard uniform is free, and no more than its own price comes off.
  const standard = priceCustom(await readPrices(pool as any), 'uniform', { style: 'ata-mid', size: '3' });
  const standardId = await saveCustom(pool as any, { locationId: 'waunakee', memberId: MEMBER, familyId: FAMILY, priced: standard, createdBy: 'desk@example.test' } as any);
  const whole = await good(quote(desk, { lines: [{ ...lines[0], refId: standardId, variant: standard.variant }], memberId: MEMBER, discounts: [{ line: 0, ruleId: uniformRule }] }));
  assert.deepEqual([whole.subtotalCents, whole.discountCents, whole.totalCents], [21000, 21000, 0]);
  // With the standard uniform off the price list, nobody can say what it is worth.
  await pool.query(`update shop_custom_prices set active = false where product = 'uniform' and part = 'style' and code = 'ata-mid'`);
  const black = priceCustom(await readPrices(pool as any), 'uniform', { style: 'adi-black', size: '3' });
  const blackId = await saveCustom(pool as any, { locationId: 'waunakee', memberId: MEMBER, familyId: FAMILY, priced: black, createdBy: 'desk@example.test' } as any);
  await refused(quote(desk, { lines: [{ ...lines[0], refId: blackId, variant: black.variant }], memberId: MEMBER, discounts: [{ line: 0, ruleId: uniformRule }] }), 400, 'bad_discount',
    /^The price list has no standard price for the uniform ADP free custom uniform goes by\. Ask a discount manager\. Nothing was charged\.$/);
  await pool.query(`update shop_custom_prices set price_cents = 19900, active = true where product = 'uniform' and part = 'style' and code = 'ata-mid'`);
});

test('the report: what was given away, by rule, by staff, by school and by month', async () => {
  const get = (who: string, query = '') => call(who, 'GET', '/v1/pro-shop/discounts/report' + query);
  for (const who of [desk, coach]) assert.equal((await get(who)).status, 403);
  await refused(get(desk), 403, 'forbidden', /^This report is for school leads, discount managers and owners\.$/);
  await refused(get(owner, '?from=2027-02-02&to=2027-02-01'), 400, 'bad_dates');
  await refused(get(plainLead, '?locationId=verona'), 403, 'forbidden');
  const all = await good(get(owner));
  // Only uses that are applied: the free weapon, the second one given by the owner, two Team ten sales, the late payment.
  const expected = (await pool.query(`select count(*)::int as lines, sum(off_cents)::int as off, sum(list_cents)::int as list, sum(off_cents) filter (where paid_cents = 0)::int as free, count(*) filter (where paid_cents = 0)::int as free_lines from shop_discount_uses where status = 'applied'`)).rows[0];
  assert.deepEqual([all.totals.lines, all.totals.offCents, all.totals.retailCents, all.totals.freeCents, all.totals.freeLines], [expected.lines, expected.off, expected.list, expected.free, expected.free_lines]);
  assert.deepEqual([all.totals.freeCents, all.totals.freeLines, all.totals.freePieces], [9000, 2, 2]);
  assert.equal(all.totals.partialCents + all.totals.freeCents, all.totals.offCents);
  assert.equal(all.groupBy, 'rule');
  const weapon = all.groups.find((group: any) => group.key === weaponRule);
  assert.deepEqual([weapon.label, weapon.uses, weapon.lines, weapon.pieces, weapon.offCents, weapon.freeCents], ['ADP free combat weapon', 2, 2, 2, 9000, 9000]);
  const team = all.groups.find((group: any) => group.label === 'Team ten');
  // Two lines of one sale are one use.
  assert.deepEqual([team.uses, team.lines, team.offCents, team.freeLines], [2, 3, 899, 0]);
  assert.equal(all.groups.reduce((sum: number, group: any) => sum + group.offCents, 0), all.totals.offCents);
  assert.ok(!all.rows.some((row: any) => row.saleKey === 'pos-daily-old-00000001'), 'a void use is not in the report');
  const row = all.rows.find((one: any) => one.saleKey === 'pos-free-weapon-0000001');
  assert.deepEqual([row.school, row.studentName, row.buyerName, row.itemName, row.variant, row.qty, row.listCents, row.offCents, row.paidCents, row.free, row.ruleName, row.actorEmail, row.on, row.orderKey],
    ['Waunakee', 'Riley Sample', 'Riley Sample', 'Combat Weapon Dragon', 'Youth', 1, 4500, 4500, 0, true, 'ADP free combat weapon', 'desk@example.test', TODAY, 'sale:pos-free-weapon-0000001:0']);

  const free = await good(get(owner, '?freeOnly=1'));
  assert.deepEqual([free.totals.lines, free.totals.offCents, free.rows.every((one: any) => one.free)], [2, 9000, true]);
  const byStaff = await good(get(owner, '?groupBy=staff&freeOnly=1'));
  assert.deepEqual(byStaff.groups.map((group: any) => [group.label, group.offCents]).sort(), [['desk@example.test', 4500], ['owner@example.test', 4500]]);
  assert.deepEqual((await good(get(owner, '?groupBy=school'))).groups.map((group: any) => [group.key, group.label, group.offCents]), [['waunakee', 'Waunakee', all.totals.offCents]]);
  assert.deepEqual((await good(get(owner, '?groupBy=month'))).groups.map((group: any) => [group.key, group.offCents]), [[TODAY.slice(0, 7), all.totals.offCents]]);
  assert.equal((await good(get(owner, `?ruleId=${weaponRule}`))).totals.offCents, 9000);
  assert.equal((await good(get(owner, '?staff=OWNER@example.test'))).totals.lines, 1);
  assert.equal((await good(get(owner, '?locationId=verona'))).totals.lines, 0);
  assert.equal((await good(get(owner, '?from=2020-01-01&to=2020-01-31'))).totals.lines, 0);
  // A school lead sees their own schools. A lead of another school sees none of this.
  assert.equal((await good(get(plainLead))).totals.offCents, all.totals.offCents);
  const veronaLead = login({ email: 'verona.lead@example.test', platformRole: 'school_lead', locationIds: ['verona'] });
  assert.equal((await good(get(veronaLead))).totals.lines, 0);
  await refused(get(veronaLead, '?locationId=waunakee'), 403, 'forbidden');

  // One student: what they were given, and where they stand on each once-per-student rule.
  const student = (await good(get(owner, `?memberId=${MEMBER}`))).student;
  assert.equal(student.name, 'Riley Sample');
  assert.deepEqual(student.given.map((one: any) => one.saleKey).sort(), ['pos-free-weapon-0000001', 'pos-second-weapon-000001']);
  // "First hoodie" is half off once per student. That is open to use, not something the student is owed.
  assert.deepEqual(student.rules.map((rule: any) => [rule.name, rule.used, rule.state]), [['ADP free combat weapon', 2, 'given'], ['ADP free custom uniform', 0, 'owed'], ['First hoodie', 0, 'open']]);
  assert.deepEqual((await good(get(owner, `?memberId=${second}`))).student.rules.map((rule: any) => [rule.name, rule.state]), [['ADP free combat weapon', 'owed'], ['ADP free custom uniform', 'owed'], ['First hoodie', 'open']]);
  assert.deepEqual((await good(get(owner, `?memberId=${plain}`))).student.rules.map((rule: any) => [rule.name, rule.state]), [['First hoodie', 'given']]);
  assert.deepEqual((await good(call(desk, 'GET', `/v1/pro-shop/discounts?locationId=waunakee&memberId=${second}`))).owed.map((row: any) => row.name), ['ADP free combat weapon', 'ADP free custom uniform']);
  await refused(get(veronaLead, `?memberId=${MEMBER}`), 404, 'member_not_found');

  // The download. A cell that starts like a formula is plain text.
  await pool.query(`update shop_discount_uses set reason = '=SUM(A1)' where sale_key = 'pos-second-weapon-000001'`);
  const file = await good(get(owner, '?format=csv&freeOnly=1'));
  assert.match(file.filename, /^discounts-and-free-items-\d{4}-\d{2}-\d{2}-to-\d{4}-\d{2}-\d{2}\.csv$/);
  const rows = String(file.csv).trim().split('\r\n');
  assert.equal(rows[0], 'Date,School,Student,Buyer,Item,Size,Count,Retail price,Amount off,Paid before tax,Free item,Discount,Code,Reason,Staff,Sale number');
  assert.equal(rows.length, 3);
  assert.ok(rows.some(line => line.includes(`,Waunakee,Riley Sample,Riley Sample,Combat Weapon Dragon,Youth,1,45.00,45.00,0.00,Yes,ADP free combat weapon,,'=SUM(A1),owner@example.test,pos-second-weapon-000001`)));
});

test('one discounted sale, for the Sales tab', async () => {
  const sale = await good(call(desk, 'GET', '/v1/pro-shop/discounts/sales/pos-free-weapon-0000001'));
  assert.deepEqual([sale.mayTakeBack, sale.sale.status, sale.sale.totalCents, sale.sale.studentName, sale.sale.source], [false, 'done', 0, 'Riley Sample', 'desk']);
  assert.deepEqual(sale.uses.map((use: any) => [use.ruleName, use.itemName, use.variant, use.offCents, use.status, use.orderKey, use.orderLineId]),
    [['ADP free combat weapon', 'Combat Weapon Dragon', 'Youth', 4500, 'applied', 'sale:pos-free-weapon-0000001:0', null]]);
  // Take back is offered to a login on the short list only. An owner whose login is not on it does not get it.
  assert.equal((await good(call(owner, 'GET', '/v1/pro-shop/discounts/sales/pos-free-weapon-0000001'))).mayTakeBack, false);
  assert.equal((await good(call(listed, 'GET', '/v1/pro-shop/discounts/sales/pos-free-weapon-0000001'))).mayTakeBack, true);
  const veronaDesk = login({ email: 'verona.desk@example.test', platformRole: 'front_desk', locationIds: ['verona'] });
  for (const [who, key] of [[veronaDesk, 'pos-free-weapon-0000001'], [desk, 'pos-no-such-sale-000001'], [desk, 'x']] as const) {
    await refused(call(who, 'GET', `/v1/pro-shop/discounts/sales/${key}`), 404, 'not_found', /^That sale was not found\.$/);
  }
});

test('a Tiger Leaders member is owed the same two free items as ADP, once each, and Legacy is not', async () => {
  for (const [name, group] of [['Test Tiger Leaders', 'tigers'], ['Test Legacy', 'legacy']]) {
    await pool.query(`insert into class_access_plans (name_key, name, plan_group, per_week) values (public.class_name_key($1), $1, $2, null) on conflict (name_key) do update set plan_group = excluded.plan_group`, [name, group]);
  }
  const tiger = await kid('Tatum', 'Test Tiger Leaders');
  const legacy = await kid('Lennox', 'Test Legacy');
  await pool.query(`update members set birth_date = $2 where id = $1`, [tiger, addDays(TODAY, -(11 * 365 + 40))]);
  assert.deepEqual((await pool.query(`select system_key, plan_groups, per_member_limit, email_family from shop_discount_rules where system_key is not null order by system_key`)).rows, [
    { system_key: 'adp_uniform', plan_groups: ['adp', 'tigers'], per_member_limit: 1, email_family: false },
    { system_key: 'adp_weapon', plan_groups: ['adp', 'tigers'], per_member_limit: 1, email_family: false }]);
  const list = (memberId: string) => good(call(desk, 'GET', `/v1/pro-shop/discounts?locationId=waunakee&memberId=${memberId}`));
  const mine = await list(tiger);
  assert.deepEqual(mine.owed.map((row: any) => [row.systemKey, row.left]).sort(), [['adp_uniform', 1], ['adp_weapon', 1]]);
  // The words under each rule name who it covers.
  for (const row of mine.owed) assert.match(row.words, /Only students on ADP and Tiger Leaders\. Once per student\./);
  // The age is for the size hint. Only a whole number of years is sent, never the birth date.
  assert.deepEqual(mine.member, { id: tiger, name: 'Tatum Sample', firstName: 'Tatum', age: 11 });
  assert.deepEqual([(await list(MEMBER)).member.age, mine.usedUp], [null, []]);
  assert.deepEqual((await list(legacy)).owed, []);
  const weapon = (memberId: string) => quote(desk, { lines: cart(['weapon', 1, 'Youth']), memberId, discounts: [{ line: 0, ruleId: weaponRule }] });
  assert.equal((await good(weapon(tiger))).totalCents, 0);
  await refused(weapon(legacy), 400, 'bad_discount', /^ADP free combat weapon is only for students on ADP or Tiger Leaders\. Nothing was charged\.$/);
  // The free uniform is worth the standard Middleweight uniform. The Adidas upgrade costs the difference: $50.00, plus tax.
  const prices = await readPrices(pool as any);
  const adidas = priceCustom(prices, 'uniform', { style: 'adi-open', size: '3' });
  const standard = priceCustom(prices, 'uniform', { style: 'ata-mid', size: '3' });
  assert.deepEqual([standard.priceCents, adidas.priceCents - standard.priceCents], [19900, 5000]);
  const adidasId = await saveCustom(pool as any, { locationId: 'waunakee', memberId: tiger, familyId: FAMILY, priced: adidas, createdBy: 'desk@example.test' } as any);
  const uniform = (memberId: string) => quote(desk, { lines: [{ refId: adidasId, description: adidas.name, qty: 1, variant: adidas.variant, stockLine: 0 }], memberId, discounts: [{ line: 0, ruleId: uniformRule }] });
  const upgrade = await good(uniform(tiger));
  assert.deepEqual([upgrade.subtotalCents, upgrade.discountCents, upgrade.priceCents, upgrade.taxCents, upgrade.totalCents], [24900, 19900, 5000, 275, 5275]);
  await refused(uniform(legacy), 400, 'bad_discount', /only for students on ADP or Tiger Leaders/);
  // Once: after the weapon is given, it is not owed again, the register is told the limit is used up, and a second one is refused.
  const sale = await ring('pos-tiger-weapon-000001', cart(['weapon', 1, 'Youth']), { memberId: tiger, asks: [{ line: 0, ruleId: weaponRule }] });
  assert.equal(sale.totals.totalCents, 0);
  await withTx(pool, client => recordFreeSale(client, sale.record));
  const after = await list(tiger);
  assert.deepEqual([after.owed.map((row: any) => row.systemKey), after.usedUp], [['adp_uniform'], [weaponRule]]);
  await refused(weapon(tiger), 409, 'discount_used', /^This student already had the ADP free combat weapon on /);
  // A student on ADP and on Tiger Leaders is still one student: one weapon.
  await onPlan(tiger, 'Test ADP');
  assert.deepEqual((await list(tiger)).owed.map((row: any) => row.systemKey), ['adp_uniform']);
  await refused(weapon(tiger), 409, 'discount_used');
  // The two free items never send an email of their own. The welcome email covers them.
  const seeded = (await good(call(owner, 'GET', '/v1/pro-shop/discounts?locationId=waunakee'))).allRules.find((rule: any) => rule.id === weaponRule);
  const { words: _w, coversNothing: _c, usedCount: _u, marksCount: _m, memberName: _n, ...asSaved } = seeded;
  await flag('shop_free_email', true);
  await refused(call(owner, 'POST', '/v1/pro-shop/discounts', { ...asSaved, locationId: 'waunakee', emailFamily: true }), 400, 'bad_rule', /^This free item never emails the family\. The welcome email covers it\. Nothing was saved\.$/);
  await flag('shop_free_email', false);
  assert.equal((await one(`select email_family from shop_discount_rules where id = $1`, [weaponRule])).email_family, false);
});

test('with the switch off again the rows stay, and the register reads none of them', async () => {
  await flag('shop_discounts', false);
  const rows = await count('shop_discount_uses');
  assert.deepEqual((await good(call(owner, 'GET', '/v1/pro-shop/discounts?locationId=waunakee'))), { on: false });
  await refused(quote(desk, { lines: cart(['tee']) }), 409, 'discounts_off');
  assert.equal(await count('shop_discount_uses'), rows);
  // A sale today: priced as before, with the old code path untouched.
  const priced = await priceSale(pool, { lines: [{ kind: 'item' as const, category: 'retail', description: 'tee', amountCents: 1, qty: 1, refId: 'tee', taxable: true, lineTotalCents: 1 }], locationId: 'waunakee', on: TODAY });
  assert.deepEqual([priced.subtotalCents, priced.discountCents, priced.taxCents, priced.totalCents, priced.promoCode], [2500, 0, 138, 2638, null]);
});
