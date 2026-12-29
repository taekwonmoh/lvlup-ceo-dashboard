/**
 * Migration 277 on a real local database: it runs twice, it refuses without 276, the settings row has
 * the defaults, the register's price list is untouched, the undo stops while something would be lost,
 * and the prepared production files do what the migration does. Invented people only.
 *
 * The test makes its own database and drops it by its exact name.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import pg from 'pg';
import { adpAfterVoid, adpDeskGuard, adpDeskMarks, adpOn } from '../src/adp-orders.ts';
import { chicagoToday } from '../src/dates.ts';
import { FEATURE_KEYS } from '../src/feature-flags.ts';
import { migrate } from '../src/migrate.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

const DB = 'crm_adp_orders_migration_test';
const TABLES = ['program_applications', 'adp_free_items', 'adp_order_settings'];
const read = (name: string) => readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8');
const up = read('277_adp_auto_orders.sql');
const undo = read('undo/277_adp_auto_orders.sql');
const FOLDER = '/private/tmp/claude-501/s/484018672516/scratchpad/build/adp-orders-sql/';
const TODAY = chicagoToday();

let pool: pg.Pool;
const rows = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows;
const one = async (sql: string, params: unknown[] = []) => (await rows(sql, params))[0];
const flag = (key: string, on: boolean) => pool.query(`update crm_feature_flags set enabled = $2 where key = $1`, [key, on]);
const tables = async () => (await rows(`select table_name from information_schema.tables where table_schema = 'public' and table_name = any($1::text[])`, [TABLES])).length;

/** Everything the three tables are: columns, checks, keys, indexes, row rules, grants and comments. */
async function shape() {
  return JSON.stringify({
    columns: await rows(`select table_name, column_name, data_type, udt_name, is_nullable, column_default from information_schema.columns
      where table_schema = 'public' and table_name = any($1::text[]) order by table_name, ordinal_position`, [TABLES]),
    constraints: await rows(`select t.relname, c.conname, pg_get_constraintdef(c.oid) as def from pg_constraint c join pg_class t on t.oid = c.conrelid
      where t.relnamespace = 'public'::regnamespace and t.relname = any($1::text[]) order by 1, 2`, [TABLES]),
    indexes: await rows(`select tablename, indexname, indexdef from pg_indexes where schemaname = 'public' and tablename = any($1::text[]) order by 1, 2`, [TABLES]),
    rules: await rows(`select relname, relrowsecurity, obj_description(oid) as comment from pg_class where relnamespace = 'public'::regnamespace and relname = any($1::text[]) order by 1`, [TABLES]),
    policies: await rows(`select tablename, policyname from pg_policies where schemaname = 'public' and tablename = any($1::text[]) order by 1, 2`, [TABLES]),
    grants: await rows(`select table_name, grantee, privilege_type from information_schema.role_table_grants where table_schema = 'public' and table_name = any($1::text[]) and grantee <> 'crm' order by 1, 2, 3`, [TABLES]),
  });
}
const prices = async () => JSON.stringify(await rows(`select to_jsonb(p) as row from shop_custom_prices p order by product, part, code`));

/** A prepared production file, on one connection. The role of production is not on a test database, so that one line is left out. */
async function prepared(name: string, change: (sql: string) => string = sql => sql) {
  const sql = change(readFileSync(FOLDER + name, 'utf8'));
  assert.match(sql, /^set local role crm_owner;$/m, name);
  const client = await pool.connect();
  try {
    const got = await client.query(sql.replace(/^set local role crm_owner;\n/m, ''));
    return (Array.isArray(got) ? got : [got]) as Array<{ rows: any[]; command: string }>;
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

before(async () => {
  bootstrapDatabase(DB);
  grantCrmApp();
  pool = new pg.Pool({ connectionString: 'postgres://crm:crm@127.0.0.1:5432/' + DB });
  await migrate(pool);
});
after(async () => {
  await pool.end();
  execFileSync('psql', ['-h', process.env.PGHOST || '127.0.0.1', '-p', process.env.PGPORT || '5432', '-U', process.env.PGUSER || 'postgres', '-v', 'ON_ERROR_STOP=1', '-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${DB};`], { stdio: 'pipe' });
});

test('277 runs twice, adds three tables and no switch, and leaves the register price list alone', async () => {
  assert.ok((FEATURE_KEYS as readonly string[]).includes('adp_auto_orders'));
  const made = await shape();
  // Taken off and put on again: the price list of the register is the same before and after.
  await pool.query(undo);
  assert.equal(await tables(), 0);
  const before2 = await prices();
  const flags = JSON.stringify(await rows(`select key, enabled from crm_feature_flags order by key`));
  await pool.query(up);
  assert.equal(await shape(), made);
  await pool.query(up);
  assert.equal(await shape(), made, 'a second run changes nothing');
  assert.equal(await prices(), before2);
  assert.equal(JSON.stringify(await rows(`select key, enabled from crm_feature_flags order by key`)), flags, '277 adds no switch and turns none on');
  assert.deepEqual(await one(`select enabled from crm_feature_flags where key = 'adp_auto_orders'`), { enabled: false });
  assert.equal(await adpOn(pool as any), false);

  // The one settings row, with the defaults.
  assert.deepEqual(await rows(`select id, auto_place, stale_after_days, uniform_style, uniform_collar, uniform_sizes_extra, adidas_extra_cents,
    weapon_youth_item_id, weapon_youth_variant, weapon_adult_item_id, weapon_adult_variant, updated_by from adp_order_settings`), [{
    id: true, auto_place: true, stale_after_days: 60, uniform_style: 'ata-mid', uniform_collar: 'leadership', uniform_sizes_extra: ['000', '00', '9'], adidas_extra_cents: 5000,
    weapon_youth_item_id: null, weapon_youth_variant: null, weapon_adult_item_id: null, weapon_adult_variant: null, updated_by: null,
  }]);
  // A choice made on the screen is not turned back by a second run, and there is never a second row.
  await pool.query(`update adp_order_settings set auto_place = false, stale_after_days = 30`);
  await pool.query(up);
  assert.deepEqual(await rows(`select auto_place, stale_after_days from adp_order_settings`), [{ auto_place: false, stale_after_days: 30 }]);
  await assert.rejects(pool.query(`insert into adp_order_settings (id) values (false)`), /check/);
  await pool.query(`update adp_order_settings set auto_place = true, stale_after_days = 60`);

  // No column for an age, a birth date, a phone, a rank, a pay note or a card.
  for (const row of await rows(`select column_name from information_schema.columns where table_schema = 'public' and table_name = any($1::text[])`, [TABLES])) {
    assert.doesNotMatch(String(row.column_name), /age|birth|dob|phone|rank|belt|pay_note|card/);
  }
  // Row rules are on with no policy, so no family login reads a form.
  const parsed = JSON.parse(made);
  assert.deepEqual(parsed.rules.map((row: any) => [row.relname, row.relrowsecurity]), [['adp_free_items', true], ['adp_order_settings', true], ['program_applications', true]]);
  assert.deepEqual(parsed.policies, []);
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('set local role crm_app');
    await assert.rejects(client.query('select 1 from program_applications'), /permission denied/);
  } finally {
    await client.query('rollback');
    client.release();
  }
});

test('277 refuses without 276, and its checks hold', async () => {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('drop table if exists adp_free_items, program_applications, adp_order_settings');
    await client.query('drop table shop_discount_uses cascade');
    await assert.rejects(client.query(up), /Run 276 first\./);
  } finally {
    await client.query('rollback');
    client.release();
  }
  assert.equal(await tables(), 3);

  const form = (over: Record<string, unknown> = {}) => {
    const row = { request_key: 'adp-form-' + randomUUID().slice(0, 12), program: 'adp', location_id: 'waunakee', applicant_name: 'Riley Sample', email: 'parent@example.test', ...over };
    return pool.query(`insert into program_applications (request_key, program, location_id, applicant_name, email) values ($1, $2, $3, $4, $5) returning id::text as id`,
      [row.request_key, row.program, row.location_id, row.applicant_name, row.email]);
  };
  try {
    await assert.rejects(form({ location_id: 'eastmadison' }), /check/);
    await assert.rejects(form({ location_id: 'goninjaW' }), /check/);
    await assert.rejects(form({ program: 'legacy' }), /check/);
    await assert.rejects(form({ request_key: 'short' }), /check/);
    await assert.rejects(form({ email: 'Parent@Example.test' }), /check/);
    const id = String((await form({ location_id: 'eastmad' })).rows[0].id);
    await assert.rejects(form({ request_key: (await one(`select request_key from program_applications where id = $1`, [id])).request_key }), /unique/);
    await assert.rejects(pool.query(`update program_applications set same_as = id where id = $1`, [id]), /program_applications_same_chk/);
    await pool.query(`insert into adp_free_items (application_id, item) values ($1, 'uniform'), ($1, 'weapon')`, [id]);
    await assert.rejects(pool.query(`insert into adp_free_items (application_id, item) values ($1, 'weapon')`, [id]), /unique/);
    await assert.rejects(pool.query(`insert into adp_free_items (application_id, item) values ($1, 'belt')`, [id]), /check/);
    // A placed item always has its sale number, and the number has one shape.
    await assert.rejects(pool.query(`update adp_free_items set state = 'placed' where application_id = $1 and item = 'weapon'`, [id]), /adp_free_items_placed_chk/);
    await assert.rejects(pool.query(`update adp_free_items set sale_key = 'pos-0000000000000001' where application_id = $1 and item = 'weapon'`, [id]), /check/);
    await pool.query(`update adp_free_items set state = 'placed', sale_key = $2 where application_id = $1 and item = 'weapon'`, [id, `adp:${id}:weapon`]);
    await assert.rejects(pool.query(`update adp_free_items set sale_key = $2 where application_id = $1 and item = 'uniform'`, [id, `adp:${id}:weapon`]), /unique/);
    await assert.rejects(pool.query(`update adp_free_items set location_id = 'goninjaV' where application_id = $1`, [id]), /check/);
    await assert.rejects(pool.query(`update adp_order_settings set stale_after_days = 3`), /check/);
  } finally {
    await pool.query('delete from adp_free_items');
    await pool.query('delete from program_applications');
  }
});

test('the undo of 277 stops while the switch is on and while a form is on file, then drops the three tables and leaves the switch', async () => {
  try {
    await flag('adp_auto_orders', true);
    await assert.rejects(pool.query(undo), /Keep 277\. The switch adp_auto_orders is on\. Turn it off first\./);
    await flag('adp_auto_orders', false);
    await pool.query(`insert into program_applications (request_key, program, applicant_name, email) values ('adp-form-000000000001', 'adp', 'Riley Sample', 'parent@example.test')`);
    await assert.rejects(pool.query(undo), /Keep 277\. A form is on file\. What was decided about it must be kept\./);
    assert.equal(await tables(), 3, 'nothing was dropped');
    await pool.query(`delete from program_applications`);

    await pool.query(undo);
    await pool.query(undo);
    assert.equal(await tables(), 0);
    assert.deepEqual(await rows(`select key, enabled from crm_feature_flags where key = 'adp_auto_orders'`), [{ key: 'adp_auto_orders', enabled: false }]);

    // The Worker on a database without 277: the Orders guard, the Orders marks and Take back all go on.
    const id = randomUUID();
    await adpDeskGuard(pool as any, 'POST', ['v1', 'pro-shop', 'desk', 'status'], { ids: [id], status: 'picked_up' });
    const answer = { status: 200, body: { lines: [{ id, status: 'needs_ordering' }] } };
    await flag('shop_discounts', true);
    await flag('adp_auto_orders', true);
    assert.equal(await adpDeskMarks(pool as any, answer), answer);
    await adpAfterVoid(pool as any, `adp:${id}:weapon`);
    await flag('adp_auto_orders', false);
    await flag('shop_discounts', false);
  } finally {
    await flag('adp_auto_orders', false);
    await flag('shop_discounts', false);
    await pool.query(up);
  }
  assert.equal(await tables(), 3);
});

test('the prepared production files run the migration as it is and stop when they should', async () => {
  // The folder is on the machine that prepared the release. Without it there is nothing to compare.
  if (!existsSync(FOLDER + '07-277_adp_auto_orders.sql')) return;
  const body = (sql: string) => sql.split('\n').filter(line => !line.startsWith('--')).join('\n').trim();
  const prod = readFileSync(FOLDER + '07-277_adp_auto_orders.sql', 'utf8');
  const prodUndo = readFileSync(FOLDER + 'undo-277.sql', 'utf8');
  assert.ok(body(prod).includes(body(up)), 'the production file runs the migration as it is');
  assert.ok(body(prodUndo).includes(body(undo)), 'the production undo runs the undo as it is');
  const names = ['00-look.sql', '07-277_adp_auto_orders.sql', '08-owed-count.sql', '09-weapon-items.sql', '10-switch-adp-auto-orders-on.sql', '10-switch-adp-auto-orders-off.sql', '13-optional-uniform-sizes.sql', 'undo-277.sql'];
  for (const name of names) {
    const sql = readFileSync(FOLDER + name, 'utf8');
    assert.match(body(sql), /^begin;\nset local role crm_owner;\nset local lock_timeout = '8s';\nset local statement_timeout = '60s';\n/, name);
    assert.equal((sql.match(/^commit;$/gm) || []).length, 1, name);
    assert.match(sql.slice(sql.lastIndexOf('\ncommit;')), /\nselect /, `${name} ends with a select that shows the result`);
    // Nothing in a prepared file charges or emails.
    assert.doesNotMatch(body(sql), /authorize|resend|billing_gateway|transactional_messages/i, name);
  }
  for (const name of ['00-look.sql', '08-owed-count.sql']) {
    const sql = body(readFileSync(FOLDER + name, 'utf8'));
    assert.match(sql, /\nset transaction read only;\n/, name);
    assert.doesNotMatch(sql, /\b(insert|update|delete|drop|alter|create|truncate)\b/i, name);
    // Counts only: no column that holds the name or the address of a person is read.
    assert.doesNotMatch(sql, /first_name|last_name|\bemail\b|applicant_name|name_on_uniform|buyer_name|phone/i, name);
  }
  assert.match(prod, /insert into schema_migrations \(name\) values \('277_adp_auto_orders\.sql'\) on conflict \(name\) do nothing;/);

  const made = await shape();
  const priceList = await prices();
  // The undo, then file 07 twice: the same three tables as the migration gives.
  await prepared('undo-277.sql');
  assert.deepEqual([await tables(), (await rows(`select 1 from schema_migrations where name = '277_adp_auto_orders.sql'`)).length], [0, 0]);
  await prepared('undo-277.sql');
  let shown = await prepared('07-277_adp_auto_orders.sql');
  assert.equal(await shape(), made);
  assert.deepEqual(shown[shown.length - 1].rows, [{ tables: '3', settings_rows: '1', order_by_itself: true, check_size_after_days: 60, extra_uniform_sizes: '000, 00, 9', forms: '0', recorded: '1', adp_auto_orders_on: false }]);
  shown = await prepared('07-277_adp_auto_orders.sql');
  assert.equal(await shape(), made);
  assert.equal(shown[shown.length - 1].rows[0].recorded, '1');
  assert.equal(await prices(), priceList);

  // File 09: the two Dragons. It stops until it is filled in, for a SKU that is not there, and for an item the rule does not cover.
  const item = async (sku: string, name: string, cents: number, variants: string[]) => String((await one(
    `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
     values ($1, $2, 'lvlup', 'Weapons', 'Sample', $3, array['studio_pickup'], $4::jsonb, 1, 0) returning id::text as id`, [sku, name, cents, JSON.stringify(variants)])).id);
  const dragon = await item('test-dragon', 'Combat Weapon Dragon', 4500, ['Youth', 'Adult']);
  await item('test-free', 'Give Away Stick', 0, []);
  const fill = (youth: [string, string], adult: [string, string]) => (sql: string) => sql
    .replace(`youth_sku text := 'FILL IN';\n  youth_size text := '';`, `youth_sku text := '${youth[0]}';\n  youth_size text := '${youth[1]}';`)
    .replace(`adult_sku text := 'FILL IN';\n  adult_size text := '';`, `adult_sku text := '${adult[0]}';\n  adult_size text := '${adult[1]}';`);
  const both = fill(['test-dragon', 'Youth'], ['test-dragon', 'Adult']);
  await assert.rejects(prepared('09-weapon-items.sql'), /Stopped\. The two lines marked FILL IN must each hold a SKU\. Nothing was changed\./);
  await assert.rejects(prepared('09-weapon-items.sql', fill(['no-such-sku', ''], ['test-dragon', 'Adult'])), /Stopped\. No catalog item has the SKU no-such-sku \(Youth\)\. Nothing was changed\./);
  await assert.rejects(prepared('09-weapon-items.sql', both), /Stopped\. The rule ADP free combat weapon does not cover Combat Weapon Dragon \(Youth\)\./);
  const rule = String((await one(`select id::text as id from shop_discount_rules where system_key = 'adp_weapon'`)).id);
  await pool.query(`insert into shop_discount_rule_targets (rule_id, target, item_id) values ($1, 'item', $2)`, [rule, dragon]);
  await assert.rejects(prepared('09-weapon-items.sql', fill(['test-dragon', 'Giant'], ['test-dragon', 'Adult'])), /does not come in the size "Giant"\. Its sizes are: Youth, Adult\./);
  await assert.rejects(prepared('09-weapon-items.sql', fill(['test-dragon', 'Youth'], ['test-free', ''])), /is not sold, or costs \$0\.00\./);
  // A stop in the middle changes nothing: the Youth Dragon of the failed run is not saved.
  assert.deepEqual(await rows(`select weapon_youth_item_id, weapon_adult_item_id from adp_order_settings`), [{ weapon_youth_item_id: null, weapon_adult_item_id: null }]);

  // File 10 on: it stops until everything it needs is there.
  const on = () => prepared('10-switch-adp-auto-orders-on.sql');
  const isOn = async () => (await one(`select enabled from crm_feature_flags where key = 'adp_auto_orders'`)).enabled;
  await assert.rejects(on(), /Stopped\. The switch shop_discounts is off\./);
  await flag('shop_discounts', true);
  await assert.rejects(on(), /Stopped\. A free ADP rule is off or covers nothing\./);
  await pool.query(`insert into shop_discount_rule_targets (rule_id, target, custom_product) select id, 'custom', 'uniform' from shop_discount_rules where system_key = 'adp_uniform'`);
  await assert.rejects(on(), /Stopped\. The Youth Dragon and the Adult Dragon are not both picked, sold and priced\. Run file 09 first\./);
  shown = await prepared('09-weapon-items.sql', both);
  assert.deepEqual(shown[shown.length - 1].rows, [{ youth_sku: 'test-dragon', youth_item: 'Combat Weapon Dragon', youth_size: 'Youth', youth_cents: 4500,
    adult_sku: 'test-dragon', adult_item: 'Combat Weapon Dragon', adult_size: 'Adult', adult_cents: 4500, updated_by: 'prepared sql 09' }]);
  await prepared('09-weapon-items.sql', both);
  await pool.query(`update shop_discount_rules set active = false where system_key = 'adp_weapon'`);
  await assert.rejects(on(), /Stopped\. A free ADP rule is off or covers nothing\./);
  await pool.query(`update shop_discount_rules set active = true where system_key = 'adp_weapon'`);
  assert.equal(await isOn(), false);
  shown = await on();
  assert.deepEqual([await isOn(), await adpOn(pool as any), shown[shown.length - 1].rows.find((row: any) => row.key === 'adp_auto_orders').enabled], [true, true, true]);
  // The answer also says two things the file does not stop for: the website's door secret, and a price for the free uniform.
  const said = (key: string) => shown[shown.length - 1].rows.find((row: any) => row.key === key);
  assert.deepEqual([said('website door').enabled, said('uniform price').enabled], [false, true]);
  assert.match(said('website door').note, /^NOT READY\. The CRM has no door secret for lvlupma\.com\./);
  await pool.query(`insert into web_doors (name, secret_sha256) values ('lvlupma.com', $1) on conflict (name) do nothing`, ['a'.repeat(64)]);
  await pool.query(`update shop_custom_prices set active = false where product = 'uniform' and part = 'style' and code = 'ata-mid'`);
  shown = await on();
  assert.deepEqual([said('website door').enabled, said('uniform price').enabled], [true, false]);
  assert.match(said('uniform price').note, /^NOT READY\. The free uniform style has no price/);
  await pool.query(`update shop_custom_prices set active = true where product = 'uniform' and part = 'style' and code = 'ata-mid'`);
  await pool.query(`delete from web_doors where name = 'lvlupma.com'`);
  assert.equal(await prices(), priceList);
  // The undo stops while the switch is on.
  await assert.rejects(prepared('undo-277.sql'), /Keep 277\. The switch adp_auto_orders is on\./);
  assert.equal(await tables(), 3);
  // File 10 off, twice.
  await prepared('10-switch-adp-auto-orders-off.sql');
  shown = await prepared('10-switch-adp-auto-orders-off.sql');
  assert.deepEqual([await isOn(), shown[shown.length - 1].rows.find((row: any) => row.key === 'adp_auto_orders').enabled], [false, false]);
  assert.deepEqual(shown[shown.length - 1].rows.filter((row: any) => row.key.startsWith('waiting')),
    [{ key: 'waiting, all schools', enabled: null, forms_with_a_waiting_item: '0', note: 'No form waits. Nothing is hidden.' }]);
  // It counts, by school, the forms that still have a waiting item. Those have no Inventory rows and are hidden while off. Counts only.
  {
    const kin = randomUUID(), kid = randomUUID();
    await pool.query(`insert into families (id) values ($1)`, [kin]);
    await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status) values ($1, $2, 'verona', 'Avery', 'Sample', 'active')`, [kid, kin]);
    const form = async (n: number, school: string | null, member: string | null) => String((await one(
      `insert into program_applications (request_key, program, location_id, member_id, applicant_name, email) values ($1, 'adp', $2, $3, 'Avery Sample', 'parent@example.test') returning id::text as id`,
      ['adp-form-00000000010' + n, school, member])).id);
    // Matched to a Verona student though the form said Waunakee, one at Waunakee with one item placed, one with nothing waiting, one with no school.
    const moved = await form(1, 'waunakee', kid), half = await form(2, 'waunakee', null), closed = await form(3, 'waunakee', null), blank = await form(4, null, null);
    for (const id of [moved, half, blank]) await pool.query(`insert into adp_free_items (application_id, item) values ($1, 'uniform'), ($1, 'weapon')`, [id]);
    await pool.query(`update adp_free_items set state = 'placed', sale_key = $2 where application_id = $1 and item = 'weapon'`, [half, `adp:${half}:weapon`]);
    await pool.query(`insert into adp_free_items (application_id, item, state) values ($1, 'uniform', 'declined'), ($1, 'weapon', 'had_before')`, [closed]);
    try {
      await flag('adp_auto_orders', true);
      shown = await prepared('10-switch-adp-auto-orders-off.sql');
      assert.equal(await isOn(), false);
      const last = shown[shown.length - 1];
      assert.deepEqual(last.rows.filter((row: any) => row.key.startsWith('waiting')), [
        { key: 'waiting at no school given', enabled: null, forms_with_a_waiting_item: '1', note: 'No Inventory rows. Order by hand, or turn the switch back on.' },
        { key: 'waiting at verona', enabled: null, forms_with_a_waiting_item: '1', note: 'No Inventory rows. Order by hand, or turn the switch back on.' },
        { key: 'waiting at waunakee', enabled: null, forms_with_a_waiting_item: '1', note: 'No Inventory rows. Order by hand, or turn the switch back on.' },
        { key: 'waiting, all schools', enabled: null, forms_with_a_waiting_item: '3', note: 'These forms are hidden while the switch is off.' },
      ]);
      assert.doesNotMatch(JSON.stringify(shown.map(result => result.rows)), /Avery|Sample|parent@/);
    } finally {
      await pool.query(`delete from adp_free_items where application_id = any($1::uuid[])`, [[moved, half, closed, blank]]);
      await pool.query(`delete from program_applications where id = any($1::uuid[])`, [[moved, half, closed, blank]]);
      await pool.query(`delete from members where id = $1`, [kid]);
      await pool.query(`delete from families where id = $1`, [kin]);
    }
  }
  // It also runs on a database without 277, and still turns the switch off.
  await prepared('undo-277.sql');
  await flag('adp_auto_orders', true);
  shown = await prepared('10-switch-adp-auto-orders-off.sql');
  assert.deepEqual([await tables(), await isOn(), shown[shown.length - 1].rows.find((row: any) => row.key === 'waiting, all schools').note], [0, false, 'No form waits. Nothing is hidden.']);
  // Back to where the test was: 277 in, the two Dragons picked.
  await prepared('07-277_adp_auto_orders.sql');
  await prepared('09-weapon-items.sql', both);

  // Files 00 and 08 only read. One student on ADP with nothing on record is owed both items.
  const family = randomUUID(), member = randomUUID(), plan = randomUUID(), membership = randomUUID();
  await pool.query(`insert into families (id) values ($1)`, [family]);
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status) values ($1, $2, 'verona', 'Riley', 'Sample', 'active')`, [member, family]);
  await pool.query(`insert into class_access_plans (name_key, name, plan_group, per_week) values (public.class_name_key('Test ADP'), 'Test ADP', 'adp', null) on conflict (name_key) do update set plan_group = excluded.plan_group`);
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, 'verona', 'Imported one', 'taekwondo', 4000, 'monthly')`, [plan]);
  await pool.query(`insert into memberships (id, family_id, plan_id, location_id, status, started_on, anchor_on, gymdesk_member_id) values ($1, $2, $3, 'verona', 'active', $4, $4, 'adpg1')`, [membership, family, plan, TODAY]);
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, member]);
  await pool.query(`insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, gymdesk_next_bill_on, gymdesk_subscription_id) values ('verona', 'adpg1', $1, 'Test ADP', 4000, $2, 'adps1')`, [membership, TODAY]);
  const everything = async () => JSON.stringify([await rows(`select count(*) from audit_log`), await rows(`select to_jsonb(s) as row from adp_order_settings s`), await rows(`select key, enabled from crm_feature_flags order by key`), await prices()]);
  const before2 = await everything();
  const owed = await prepared('08-owed-count.sql');
  assert.deepEqual(owed.find(result => result.rows[0]?.look === '08. owed')!.rows, [
    { look: '08. owed', school: 'verona', rule: 'adp_uniform', students_on_adp_or_tiger_leaders: '1', still_owed: '1', had_or_marked: '0' },
    { look: '08. owed', school: 'verona', rule: 'adp_weapon', students_on_adp_or_tiger_leaders: '1', still_owed: '1', had_or_marked: '0' }]);
  await pool.query(`insert into shop_discount_marks (rule_id, member_id, why, note, added_by) values ($1, $2, 'earlier', 'Given before', 'owner@example.test')`, [rule, member]);
  const marked = await prepared('08-owed-count.sql');
  assert.deepEqual(marked.find(result => result.rows[0]?.look === '08. owed')!.rows.map((row: any) => [row.rule, row.still_owed, row.had_or_marked]), [['adp_uniform', '1', '0'], ['adp_weapon', '0', '1']]);
  const look = await prepared('00-look.sql');
  const seen = (name: string) => look.find(result => result.rows[0]?.look === name)?.rows || [];
  assert.deepEqual(seen('1. migrations').map((row: any) => [row.name, row.recorded]), [['276_shop_discounts.sql', true], ['277_adp_auto_orders.sql', true]]);
  assert.deepEqual(seen('2. switches').map((row: any) => row.key), ['adp_auto_orders', 'shop_discounts', 'shop_free_email', 'upgrade_flow']);
  assert.deepEqual(seen('3. rules').map((row: any) => [row.system_key, row.active, row.targets]), [['adp_uniform', true, '1'], ['adp_weapon', true, '1']]);
  assert.deepEqual([seen('5. settings')[0].youth_sku, seen('5. settings')[0].adult_size, seen('5. settings')[0].order_by_itself], ['test-dragon', 'Adult', true]);
  assert.match(JSON.stringify(look[look.length - 1].rows), /File 00 changed nothing\./);
  assert.doesNotMatch(JSON.stringify(look.map(result => result.rows)) + JSON.stringify(owed.map(result => result.rows)), /Riley|Sample|example\.test/);
  assert.equal(await everything(), before2, 'the two look files changed nothing');

  // File 13, optional: the three sizes go on the register's Middleweight list, once, and no price changes.
  const sizes = async () => (await one(`select sizes, price_cents from shop_custom_prices where product = 'uniform' and part = 'style' and code = 'ata-mid'`));
  const was = await sizes();
  await prepared('13-optional-uniform-sizes.sql');
  assert.deepEqual(await sizes(), { sizes: ['000', '00', ...was.sizes, '9'], price_cents: was.price_cents });
  shown = await prepared('13-optional-uniform-sizes.sql');
  assert.deepEqual(await sizes(), { sizes: ['000', '00', ...was.sizes, '9'], price_cents: was.price_cents });
  assert.equal(shown[shown.length - 1].rows[0].sizes, ['000', '00', ...was.sizes, '9'].join(', '));
  await pool.query(`update shop_custom_prices set sizes = $1, updated_by = null where product = 'uniform' and part = 'style' and code = 'ata-mid'`, [was.sizes]);
});
