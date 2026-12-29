/**
 * Migration 279 on a real local database: it runs twice, every switch starts off, the undo stops
 * when something is written down nowhere else, and the prepared production files hold the same
 * statements. Invented people only.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { FEATURE_KEYS } from '../src/feature-flags.ts';
import { chicagoToday } from '../src/dates.ts';
import { applyDueTransfers } from '../src/membership-lifecycle.ts';
import { makeWorld, type World } from './billing-world.ts';

const KEYS = ['upgrade_flow', 'upgrade_paid_in_full', 'upgrade_step_down', 'upgrade_welcome_email', 'upgrade_lead_approval', 'upgrade_public_terms'];
const read = (name: string) => readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8');
const up = read('279_membership_upgrades.sql');
const undo = read('undo/279_membership_upgrades.sql');
const TODAY = chicagoToday();
const plus = (days: number, from = TODAY) => new Date(Date.parse(from) + days * 86400000).toISOString().slice(0, 10);
const DUE = plus(7) > '2027-01-05' ? plus(7) : '2027-01-05';

let w: World;
before(async () => { w = await makeWorld('crm_upgrade_migration_test'); });
after(async () => { await w.pool.end(); });

const columns = async () => (await w.rows(
  `select column_name from information_schema.columns where table_schema = 'public' and table_name = 'membership_transfers'
     and column_name in ('access_on', 'keep_old_bills', 'keep_rhythm', 'upgrade_id')`)).length;
const tables = async () => (await w.rows(
  `select table_name from information_schema.tables where table_schema = 'public'
     and table_name in ('membership_upgrades', 'membership_upgrade_dues', 'membership_step_downs')`)).length;
const allowed = async () => String((await w.one(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'crm_feature_flags_key_check'`)).def);

test('279 adds six switches that are off, four columns and three tables, and runs twice', async () => {
  // Families cannot step down, so the code lists every switch of 279 but that one. Its row and table stay unused.
  for (const key of KEYS) assert.equal((FEATURE_KEYS as readonly string[]).includes(key), key !== 'upgrade_step_down', key);
  const before = await allowed();
  await w.pool.query(up);
  await w.pool.query(up);
  assert.equal(await allowed(), before, 'a second run leaves the key check as it was');
  const flags = await w.rows(`select key, enabled from crm_feature_flags where key = any($1::text[]) order by key`, [KEYS]);
  assert.deepEqual(flags.map(row => row.key), [...KEYS].sort());
  assert.equal(flags.some(row => row.enabled), false);
  for (const key of FEATURE_KEYS) assert.ok((await allowed()).includes(`'${key}'`), key);
  assert.equal(await columns(), 4);
  assert.equal(await tables(), 3);

  // An owner's choice is not turned back by a second run.
  await w.pool.query(`update crm_feature_flags set enabled = true where key = 'upgrade_flow'`);
  await w.pool.query(up);
  assert.equal((await w.one(`select enabled from crm_feature_flags where key = 'upgrade_flow'`)).enabled, true);
  await w.pool.query(`update crm_feature_flags set enabled = false where key = 'upgrade_flow'`);

  // Row level security is on, and the three tables are closed to the public roles.
  const secured = await w.rows(`select relname from pg_class where relnamespace = 'public'::regnamespace and relrowsecurity
    and relname in ('membership_upgrades', 'membership_upgrade_dues', 'membership_step_downs')`);
  assert.equal(secured.length, 3);
  const policies = await w.rows(`select tablename from pg_policies where schemaname = 'public' and policyname like '%\\_staff'
    and tablename in ('membership_upgrades', 'membership_upgrade_dues', 'membership_step_downs')`);
  assert.equal(policies.length, 3);

  // The checks hold.
  await assert.rejects(w.pool.query(`insert into crm_feature_flags (key, enabled, note) values ('upgrade_nothing', false, 'x')`), /crm_feature_flags_key_check/);
  const kid = await w.kid({ name: 'Ines', cents: 18900, dueOn: DUE });
  const plan = await w.plan('waunakee', 'Athlete Development Program', 25900);
  await assert.rejects(w.pool.query(
    `insert into membership_transfers (membership_id, to_plan_id, to_location_id, effective_on, applied_at, keep_old_bills) values ($1, $2, 'waunakee', $3, now(), 3)`, [kid.membership, plan, DUE]),
  /membership_transfers_keep_old_bills_check/);
  await assert.rejects(w.pool.query(
    `insert into membership_upgrades (membership_id, member_id, location_id, kind, start_on, access_on, new_cents, fee_list_cents, fee_discount_cents, created_by)
     values ($1, $2, 'waunakee', 'adp', $3, $3, 25900, 34900, 35000, 'test@example.test')`, [kid.membership, kid.member, DUE]), /check/);
});

test('the undo of 279 stops while something is written down nowhere else, then runs twice', async () => {
  await w.reset();
  await w.pool.query('truncate membership_transfers cascade');
  await w.pool.query('truncate membership_upgrade_dues, membership_step_downs, membership_upgrades cascade');
  const kid = await w.kid({ name: 'Ines', cents: 18900, dueOn: DUE });
  const plan = await w.plan('waunakee', 'Athlete Development Program', 25900);
  try {
    // A switch that is on.
    for (const key of KEYS) {
      await w.pool.query(`update crm_feature_flags set enabled = true where key = $1`, [key]);
      await assert.rejects(w.pool.query(undo), /STOP: an upgrade switch is on\. Turn all six off first\./, key);
      await w.pool.query(`update crm_feature_flags set enabled = false where key = $1`, [key]);
    }

    // A payment that was taken, taken another way, or is being taken.
    const upgrade = (await w.one(
      `insert into membership_upgrades (membership_id, member_id, location_id, kind, start_on, access_on, new_cents, fee_list_cents, created_by)
       values ($1, $2, 'waunakee', 'adp', $3, $3, 25900, 34900, 'lead@example.test') returning id::text as id`, [kid.membership, kid.member, DUE])).id;
    const due = (await w.one(
      `insert into membership_upgrade_dues (upgrade_id, kind, due_on, amount_cents) values ($1, 'fee', $2, 34900) returning id::text as id`, [upgrade, DUE])).id;
    for (const state of ['paid', 'paid_elsewhere', 'charging']) {
      await w.pool.query(`update membership_upgrade_dues set state = $2 where id = $1`, [due, state]);
      await assert.rejects(w.pool.query(undo), /STOP: keep 279\. An upgrade payment was taken or is being taken\./, state);
    }
    await w.pool.query(`update membership_upgrade_dues set state = 'cancelled' where id = $1`, [due]);

    // A step down a family asked for.
    const down = (await w.one(
      `insert into membership_step_downs (membership_id, member_id, location_id, asked_by, on_date) values ($1, $2, 'waunakee', 'family: parent@example.test', $3) returning id::text as id`,
      [kid.membership, kid.member, DUE])).id;
    for (const state of ['asked', 'saved']) {
      await w.pool.query(`update membership_step_downs set state = $2 where id = $1`, [down, state]);
      await assert.rejects(w.pool.query(undo), /STOP: keep 279\. A family asked to step down and it is not finished\./, state);
    }
    await w.pool.query(`update membership_step_downs set state = 'withdrawn' where id = $1`, [down]);

    // A waiting change that carries any of the four new values.
    const waiting = (await w.one(
      `insert into membership_transfers (membership_id, to_plan_id, to_location_id, effective_on, applied_at) values ($1, $2, 'waunakee', $3, null) returning id::text as id`,
      [kid.membership, plan, plus(40, DUE)])).id;
    for (const [set, back] of [
      [`upgrade_id = '${upgrade}'`, 'upgrade_id = null'], [`access_on = '${DUE}'`, 'access_on = null'],
      ['keep_rhythm = true', 'keep_rhythm = false'], ['keep_old_bills = 2', 'keep_old_bills = 0'],
    ]) {
      await w.pool.query(`update membership_transfers set ${set} where id = $1`, [waiting]);
      await assert.rejects(w.pool.query(undo), /STOP: keep 279\. A waiting change carries an upgrade, a class access day or a promotion\./, set);
      assert.equal(await columns(), 4, 'nothing was dropped');
      assert.equal(await tables(), 3);
      await w.pool.query(`update membership_transfers set ${back} where id = $1`, [waiting]);
    }

    // Nothing left to keep: it goes, twice, and the key check stays wide.
    await w.pool.query(undo);
    await w.pool.query(undo);
    assert.equal(await columns(), 0);
    assert.equal(await tables(), 0);
    assert.equal((await w.rows(`select 1 from crm_feature_flags where key = any($1::text[])`, [KEYS])).length, 0);
    for (const key of KEYS) assert.ok((await allowed()).includes(`'${key}'`), key);
    assert.equal((await w.rows(`select 1 from membership_transfers where id = $1`, [waiting])).length, 1, 'the waiting change is still there');

    // The Worker on a database without 279 still makes a waiting change on its day.
    assert.deepEqual(await applyDueTransfers(w.pool as any, plus(40, DUE)), { applied: 1, failed: [] });
  } finally {
    await w.pool.query(up);
  }
  assert.equal(await columns(), 4);
  assert.equal(await tables(), 3);
});

test('the prepared production files hold the same statements, the role, the timeouts and the record', () => {
  const folder = '/private/tmp/claude-501/s/484018672516/scratchpad/build/upgrade-fixes-sql/';
  if (!existsSync(folder + 'prod-279-membership-upgrades.sql')) return;
  const body = (sql: string) => sql.split('\n').filter(line => !line.startsWith('--')).join('\n').trim();
  const prod = readFileSync(folder + 'prod-279-membership-upgrades.sql', 'utf8');
  const prodUndo = readFileSync(folder + 'prod-279-membership-upgrades-undo.sql', 'utf8');
  assert.ok(body(prod).includes(body(up)), 'the production file runs the migration as it is');
  assert.ok(body(prodUndo).includes(body(undo)), 'the production undo runs the undo as it is');
  for (const sql of [prod, prodUndo]) {
    assert.match(sql, /^begin;\nset local role crm_owner;\nset local lock_timeout = '8s';\nset local statement_timeout = '60s';$/m);
    assert.match(sql, /\ncommit;\n/);
    assert.equal(/\b156\b/.test(sql), false);
  }
  assert.match(prod, /insert into schema_migrations \(name\) values \('279_membership_upgrades\.sql'\) on conflict \(name\) do nothing;/);
  assert.match(prodUndo, /delete from schema_migrations where name = '279_membership_upgrades\.sql';/);
});
