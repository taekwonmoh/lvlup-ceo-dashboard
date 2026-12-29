/**
 * Migration 276 on a real database: safe to run twice, all three switches off, the key check only
 * widened, the tables closed to every role but their owner, the checks that keep a rule honest, and
 * an undo that refuses when something would be lost. Sales go on as before with the tables gone.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { FEATURE_KEYS } from '../src/feature-flags.ts';
import { call, closeDesk, desk, MEMBER, openDesk, owner, pool } from './money-desk.ts';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const UP = read('../migrations/276_shop_discounts.sql');
const UNDO = read('../migrations/undo/276_shop_discounts.sql');
const KEYS = ['shop_discounts', 'adp_auto_orders', 'shop_free_email'];
const TABLES = ['shop_discount_rules', 'shop_discount_rule_targets', 'shop_discount_admins', 'shop_discount_givers', 'shop_discount_marks', 'shop_discount_sales', 'shop_discount_uses'];
const allowed = async () => String((await pool.query(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'crm_feature_flags_key_check'`)).rows[0].def).match(/'([a-z0-9_]+)'/g)!.map(name => name.replace(/'/g, '')).sort();
const count = async (sql: string, params: unknown[] = []) => Number((await pool.query(`select count(*)::int as n from ${sql}`, params)).rows[0].n);
const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];
const refuses = (sql: string, params: unknown[], words: RegExp) => assert.rejects(pool.query(sql, params), words);
let item = '';
let weapon = '';

before(async () => {
  await openDesk('crm_shop_discounts_migration');
  // This file is about 276 alone. 277 needs 276, so it is undone first (adp-orders-migration-db.test.ts is about 277).
  await pool.query(read('../migrations/undo/277_adp_auto_orders.sql'));
  item = (await one(`insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
    values ('plain-tee', 'Tee', 'lvlup', 'Apparel', 'Sample', 2000, array['studio_pickup'], '["S","M"]'::jsonb, 1, 5) returning id`)).id;
  weapon = (await one(`select id from shop_discount_rules where system_key = 'adp_weapon'`)).id;
});
after(closeDesk);

test('the three switches start off, and the code knows their names', async () => {
  const rows = (await pool.query(`select key, enabled from crm_feature_flags where key = any($1::text[]) order by key`, [KEYS])).rows;
  assert.deepEqual(rows, [{ key: 'adp_auto_orders', enabled: false }, { key: 'shop_discounts', enabled: false }, { key: 'shop_free_email', enabled: false }]);
  for (const key of KEYS) assert.ok((FEATURE_KEYS as readonly string[]).includes(key), key);
});

test('the two day-one rules are free, for ADP and Tiger Leaders, once per student, cover nothing yet, and email nobody', async () => {
  const rows = (await pool.query(`select name, kind, cap_style, cap_cents, applies_to, brand, audience, plan_groups, per_member_limit, pieces_per_use, apply_roles, reason_required, email_family, system_key, active from shop_discount_rules order by system_key`)).rows;
  assert.deepEqual(rows, [
    { name: 'ADP free custom uniform', kind: 'comp', cap_style: 'ata-mid', cap_cents: null, applies_to: 'chosen', brand: 'lvlup', audience: 'tiers', plan_groups: ['adp', 'tigers'], per_member_limit: 1, pieces_per_use: 1, apply_roles: ['front_desk', 'coach', 'school_lead'], reason_required: false, email_family: false, system_key: 'adp_uniform', active: true },
    { name: 'ADP free combat weapon', kind: 'comp', cap_style: null, cap_cents: null, applies_to: 'chosen', brand: 'lvlup', audience: 'tiers', plan_groups: ['adp', 'tigers'], per_member_limit: 1, pieces_per_use: 1, apply_roles: ['front_desk', 'coach', 'school_lead'], reason_required: false, email_family: false, system_key: 'adp_weapon', active: true },
  ]);
  for (const table of TABLES.filter(name => name !== 'shop_discount_rules')) assert.equal(await count(table), 0, table);
});

test('the tables are closed to every role but their owner', async () => {
  for (const table of TABLES) {
    const row = await one(`select c.relrowsecurity as on, (select count(*)::int from pg_policies p where p.tablename = c.relname) as policies,
      has_table_privilege('crm_app', c.oid, 'select') or has_table_privilege('crm_app', c.oid, 'insert') or has_table_privilege('crm_app', c.oid, 'update') or has_table_privilege('crm_app', c.oid, 'delete') as app
      from pg_class c where c.relname = $1 and c.relnamespace = 'public'::regnamespace`, [table]);
    assert.deepEqual(row, { on: true, policies: 0, app: false }, table);
  }
});

test('the list of who may give by hand starts empty, and takes one tidy email each', async () => {
  // No email is written in the migration. The releaser adds the one person with the prepared file.
  assert.equal(await count('shop_discount_givers'), 0);
  assert.doesNotMatch(UP.replace(/--.*$/gm, ''), /insert into shop_discount_(givers|admins)/i);
  assert.doesNotMatch(UP, /[a-z0-9._-]+@[a-z0-9-]+\.[a-z]{2,}/i);
  for (const bad of ['Giver@example.test', ' giver@example.test', 'not an email', 'two@@example.test with space']) {
    await refuses(`insert into shop_discount_givers (email) values ($1)`, [bad], /shop_discount_givers_email_check|violates check constraint/);
  }
  await pool.query(`insert into shop_discount_givers (email, added_by) values ('giver@example.test', 'test')`);
  await refuses(`insert into shop_discount_givers (email) values ('giver@example.test')`, [], /duplicate key/);
  // Being on one list puts nobody on the other.
  assert.equal(await count('shop_discount_admins'), 0);
  await pool.query(`delete from shop_discount_givers`);
});

test('no table the CRM already had is changed', async () => {
  // Nothing in the file alters, drops or updates a table the CRM had. Only the key check of the switches is replaced.
  // The one update is on this file's own table: the two rules that come with it, when an older copy of the file made them.
  const sql = UP.replace(/--.*$/gm, '');
  assert.deepEqual(sql.match(/alter table\s+(?!shop_discount_)\w+/gi), ['alter table crm_feature_flags', 'alter table crm_feature_flags']);
  assert.doesNotMatch(sql, /\b(drop table|drop column|truncate|delete from|update\s+(?!shop_discount_rules\b)\w+\s+set)\b/i);
  assert.deepEqual(sql.match(/\bupdate\s+\w+\s+set\b/gi)?.map(found => found.replace(/\s+/g, ' ')), ['update shop_discount_rules set']);
  assert.doesNotMatch(sql, /manual_payments|pro_shop_orders|pro_shop_desk_lines|pro_shop_sale_stock|shop_promo_codes|discount_definitions/);
  assert.deepEqual([...sql.matchAll(/create table if not exists (\w+)/g)].map(found => found[1]).sort(), [...TABLES].sort());
});

test('running it twice keeps a changed rule, a switch that was turned on, and adds nothing', async () => {
  await pool.query(`update shop_discount_rules set name = 'ADP weapon gift', active = false, updated_by = 'owner@example.test' where id = $1`, [weapon]);
  await pool.query(`update crm_feature_flags set enabled = true where key = 'shop_discounts'`);
  const keys = await allowed();
  await pool.query(UP);
  await pool.query(UP);
  assert.deepEqual(await one(`select name, active from shop_discount_rules where id = $1`, [weapon]), { name: 'ADP weapon gift', active: false });
  assert.equal(await count('shop_discount_rules'), 2);
  assert.equal((await one(`select enabled from crm_feature_flags where key = 'shop_discounts'`)).enabled, true);
  assert.deepEqual(await allowed(), keys);
  await pool.query(`update crm_feature_flags set enabled = false where key = 'shop_discounts'`);
  await pool.query(`update shop_discount_rules set name = 'ADP free combat weapon', active = true, updated_by = null where id = $1`, [weapon]);
});

test('a database that ran the file before Tiger Leaders were added gets them, unless a person changed the rule', async () => {
  const groups = async () => (await pool.query(`select system_key, plan_groups from shop_discount_rules where system_key is not null order by system_key`)).rows.map(row => [row.system_key, row.plan_groups]);
  // The two rules as the first version of this file made them.
  await pool.query(`update shop_discount_rules set plan_groups = '{adp}' where system_key is not null`);
  await pool.query(UP);
  assert.deepEqual(await groups(), [['adp_uniform', ['adp', 'tigers']], ['adp_weapon', ['adp', 'tigers']]]);
  // A rule a person saved on the screen keeps what they chose, and so does one that is not for ADP alone.
  await pool.query(`update shop_discount_rules set plan_groups = '{adp}', updated_by = 'owner@example.test' where system_key = 'adp_weapon'`);
  await pool.query(`update shop_discount_rules set plan_groups = '{adp,legacy}' where system_key = 'adp_uniform'`);
  await pool.query(UP);
  assert.deepEqual(await groups(), [['adp_uniform', ['adp', 'legacy']], ['adp_weapon', ['adp']]]);
  await pool.query(`update shop_discount_rules set plan_groups = '{adp,tigers}', updated_by = null where system_key is not null`);
});

test('an older change that widens the same list, run again later, keeps the three names', async () => {
  const keys = await allowed();
  for (const name of ['241', '250', '264', '270', '273']) {
    const file = readdirSync(new URL('../migrations/', import.meta.url)).find(one => one.startsWith(name + '_'))!;
    await pool.query(read('../migrations/' + file));
    assert.deepEqual(await allowed(), keys, file);
  }
  assert.equal(await count(`crm_feature_flags where key = any($1::text[]) and not enabled`, [KEYS]), 3);
});

test('the checks keep a rule honest', async () => {
  const add = (cols: string, values: string) => pool.query(`insert into shop_discount_rules (name, ${cols}) values ('Test rule', ${values})`);
  await assert.rejects(add(`kind, applies_to`, `'comp', 'all'`), /shop_discount_rules_comp_chk/);
  await assert.rejects(add(`kind, applies_to`, `'percent', 'all'`), /shop_discount_rules_percent_chk/);
  await assert.rejects(add(`kind, percent, applies_to`, `'percent', 100, 'all'`), /percent_check/);
  await assert.rejects(add(`kind, percent, amount_cents, amount_per, applies_to`, `'percent', 10, 500, 'piece', 'all'`), /shop_discount_rules_amount_chk/);
  await assert.rejects(add(`kind, amount_cents, applies_to`, `'amount', 500, 'all'`), /shop_discount_rules_amount_chk/);
  await assert.rejects(add(`kind, percent, applies_to, cap_cents, cap_style`, `'percent', 10, 'all', 500, 'ata-mid'`), /shop_discount_rules_cap_chk/);
  await assert.rejects(add(`kind, percent, applies_to, audience`, `'percent', 10, 'all', 'tiers'`), /shop_discount_rules_tiers_chk/);
  await assert.rejects(add(`kind, percent, applies_to, audience`, `'percent', 10, 'all', 'one_member'`), /shop_discount_rules_one_member_chk/);
  await assert.rejects(add(`kind, percent, applies_to, per_member_limit`, `'percent', 10, 'all', 1`), /shop_discount_rules_limit_chk/);
  await assert.rejects(add(`kind, percent, applies_to, starts_on, ends_on`, `'percent', 10, 'all', '2027-02-02', '2027-02-01'`), /shop_discount_rules_days_chk/);
  await assert.rejects(add(`kind, percent, applies_to, location_ids`, `'percent', 10, 'all', '{eastmadison}'`), /location_ids_check/);
  await assert.rejects(add(`kind, percent, applies_to, apply_roles`, `'percent', 10, 'all', '{ops}'`), /apply_roles_check/);
  await assert.rejects(add(`kind, percent, applies_to, code`, `'percent', 10, 'all', 'ab'`), /code_check/);
  await assert.rejects(add(`kind, percent, applies_to, system_key`, `'percent', 10, 'all', 'adp_weapon'`), /system_key/);
  assert.equal(await count('shop_discount_rules'), 2);
});

test('a target has one shape, is not saved twice, and its item cannot be deleted', async () => {
  const add = (cols: string, values: string, params: unknown[] = []) => pool.query(`insert into shop_discount_rule_targets (rule_id, ${cols}) values ('${weapon}', ${values})`, params);
  await assert.rejects(add(`target, category, item_id`, `'category', 'Apparel', $1`, [item]), /shape_chk/);
  await assert.rejects(add(`target, item_id`, `'variant', $1`, [item]), /shape_chk/);
  await assert.rejects(add(`target, custom_style`, `'custom', 'ata-mid'`), /shape_chk/);
  await add(`target, item_id, variant`, `'variant', $1, 'M'`, [item]);
  await assert.rejects(add(`target, item_id, variant`, `'variant', $1, 'm'`, [item]), /shop_discount_rule_targets_one_uidx/);
  await add(`target, item_id`, `'item', $1`, [item]);
  await add(`target, custom_product`, `'custom', 'uniform'`);
  await refuses(`delete from pro_shop_items where id = $1`, [item], /shop_discount_rule_targets_item_id_fkey/);
  await pool.query(`delete from shop_discount_rule_targets`);
});

test('the record refuses numbers that do not add up, a line with nothing off, and a second row for one stock line', async () => {
  const sale = (key: string, cents: string) => pool.query(
    `insert into shop_discount_sales (sale_key, location_id, source, list_cents, off_cents, paid_cents, tax_cents, total_cents, status) values ($1, 'waunakee', 'desk', ${cents}, 'done')`, [key]);
  await assert.rejects(sale('pos-bad-sale-000001', '4500, 4500, 100, 0, 100'), /shop_discount_sales_paid_chk/);
  await assert.rejects(sale('pos-bad-sale-000002', '4500, 2000, 2500, 138, 2500'), /shop_discount_sales_total_chk/);
  // A free sale: nothing paid, no tax, and a tax rate of 0.
  await sale('pos-free-sale-000001', '4500, 4500, 0, 0, 0');
  const use = (line: number, cents: string) => pool.query(
    `insert into shop_discount_uses (sale_key, stock_line, rule_id, rule_name, kind, location_id, item_id, item_name, qty, list_unit_cents, list_cents, off_cents, paid_cents, source, status)
     values ('pos-free-sale-000001', $1, $2, 'ADP free combat weapon', 'comp', 'waunakee', $3, 'Tee', 1, ${cents}, 'desk', 'applied')`, [line, weapon, item]);
  await assert.rejects(use(0, '4500, 4500, 0, 4500'), /shop_discount_uses_off_chk/);
  await assert.rejects(use(0, '4500, 4500, 4600, -100'), /shop_discount_uses_off_chk/);
  await assert.rejects(use(0, '4500, 9000, 4500, 4500'), /shop_discount_uses_list_chk/);
  await assert.rejects(use(0, '4500, 4500, 4500, 100'), /shop_discount_uses_paid_chk/);
  await use(0, '4500, 4500, 4500, 0');
  await assert.rejects(use(0, '4500, 4500, 4500, 0'), /shop_discount_uses_sale_key_stock_line_key/);
});

test('undo refuses while a switch is on, while 277 is applied, and while anything would be lost', async () => {
  // The free sale of the test above is on record.
  await assert.rejects(pool.query(UNDO), /discount or a free item is on record/);
  await pool.query(`delete from shop_discount_uses`);
  await assert.rejects(pool.query(UNDO), /discount or a free item is on record/);
  await pool.query(`delete from shop_discount_sales`);
  for (const key of KEYS) {
    await pool.query(`update crm_feature_flags set enabled = true where key = $1`, [key]);
    await assert.rejects(pool.query(UNDO), /Turn shop_discounts, adp_auto_orders and shop_free_email off first/, key);
    await pool.query(`update crm_feature_flags set enabled = false where key = $1`, [key]);
  }
  await pool.query(`create table program_applications (id int)`);
  await assert.rejects(pool.query(UNDO), /Undo 277 first/);
  await pool.query(`drop table program_applications`);
  await pool.query(`insert into shop_discount_marks (rule_id, member_id, why) values ($1, $2, 'earlier')`, [weapon, MEMBER]);
  await assert.rejects(pool.query(UNDO), /marked as already given/);
  await pool.query(`update shop_discount_marks set removed_at = now()`);
  await assert.rejects(pool.query(UNDO), /marked as already given/, 'a removed mark is still a choice a person made');
  await pool.query(`delete from shop_discount_marks`);
  await pool.query(`update shop_discount_rules set updated_by = 'owner@example.test' where id = $1`, [weapon]);
  await assert.rejects(pool.query(UNDO), /made or changed on the screen/);
  await pool.query(`update shop_discount_rules set updated_by = null where id = $1`, [weapon]);
  await pool.query(`insert into shop_discount_rules (name, kind, percent, applies_to) values ('Staff tee', 'percent', 10, 'all')`);
  await assert.rejects(pool.query(UNDO), /made or changed on the screen/);
  await pool.query(`delete from shop_discount_rules where system_key is null`);
  for (const table of TABLES) assert.ok((await one(`select to_regclass($1) as t`, ['public.' + table])).t, table);
});

test('undo takes the tables and the three names away, twice is safe, and the register goes on as today', async () => {
  const keys = await allowed();
  await pool.query(UNDO);
  await pool.query(UNDO);
  for (const table of TABLES) assert.equal((await one(`select to_regclass($1) as t`, ['public.' + table])).t, null, table);
  assert.equal(await count(`crm_feature_flags where key = any($1::text[])`, [KEYS]), 0);
  // The key check lost these three names and no other.
  assert.deepEqual(await allowed(), keys.filter(name => !KEYS.includes(name)));
  // A database without 276 is what production is before the release: the new routes say "off" and ask no new table.
  assert.deepEqual((await call(desk, 'GET', '/v1/pro-shop/discounts?locationId=waunakee')).body, { on: false });
  assert.deepEqual((await call(owner, 'GET', '/v1/pro-shop/discounts/report')).body, { on: false });
  const off = await call(desk, 'POST', '/v1/pro-shop/discounts/quote', { locationId: 'waunakee', lines: [{ refId: 'plain-tee', qty: 1 }] });
  assert.deepEqual([off.status, off.body.error?.code ?? off.body.code], [409, 'discounts_off']);
  const key = 'pos-old-database-000276';
  const sale = { saleKey: key, method: 'none', locationId: 'waunakee', buyerName: 'Riley Sample', lines: [{ itemId: item, name: 'Tee', variant: 'M', qty: 1 }] };
  assert.equal((await call(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'start', ...sale })).status, 200);
  assert.equal((await call(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'finish', saleKey: key })).status, 200);
  assert.equal(Number((await one(`select stock_qty from pro_shop_items where id = $1`, [item])).stock_qty), 4);
  // And it comes back as it was the first time: only widened, switches off, two rules.
  await pool.query(UP);
  assert.deepEqual(await allowed(), keys);
  assert.equal(await count(`crm_feature_flags where key = any($1::text[]) and not enabled`, [KEYS]), 3);
  assert.equal(await count('shop_discount_rules'), 2);
});
