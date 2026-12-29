/**
 * "This student is on this membership": the code (onTier, tiersOf) and the SQL text (TIER_SQL) are
 * one test and must give the same students. The prepared SQL files use the text, the register the code.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { addDays, PLAN_GROUPS } from '../src/class-access.ts';
import { chicagoToday } from '../src/dates.ts';
import { migrate } from '../src/migrate.ts';
import { onTier, TIER_SQL, tiersOf } from '../src/plan-tier.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_plan_tier';
const today = chicagoToday();
let pool: pg.Pool;
let serial = 0;
const next = () => `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`;
const people = new Map<string, string>();

/** A student on one plan name. `to` is a saved change to another plan name. */
async function kid(label: string, planName: string | null, over: { school?: string; status?: string; endsOn?: string | null; to?: string; applied?: boolean; lineStatus?: string } = {}) {
  const school = over.school || 'waunakee';
  const family = next();
  const id = next();
  people.set(label, id);
  await pool.query(`insert into families (id) values ($1)`, [family]);
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name) values ($1, $2, $3, $4, 'Sample')`, [id, family, school, label]);
  if (!planName) return id;
  const plan = next();
  const membership = next();
  const ref = 'g' + serial;
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, $2, $3, 'taekwondo', 4000, 'monthly')`, [plan, school, 'Imported ' + serial]);
  await pool.query(
    `insert into memberships (id, family_id, plan_id, location_id, status, started_on, anchor_on, ends_on, gymdesk_member_id) values ($1, $2, $3, $4, $5, $6, $6, $7, $8)`,
    [membership, family, plan, school, over.status || 'active', addDays(today, -60), over.endsOn ?? null, ref]);
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, id]);
  await pool.query(
    `insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, gymdesk_next_bill_on, gymdesk_subscription_id, schedule_status)
     values ($1, $2, $3, $4, 4000, $5, $6, $7)`, [school, ref, membership, planName, addDays(today, 20), 's' + serial, over.lineStatus || 'active']);
  if (over.to) {
    const toPlan = next();
    await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, $2, $3, 'taekwondo', 6000, 'monthly')`, [toPlan, school, over.to]);
    await pool.query(`insert into membership_transfers (membership_id, to_plan_id, to_location_id, effective_on, applied_at) values ($1, $2, $3, $4, $5)`,
      [membership, toPlan, school, addDays(today, 45), over.applied ? new Date() : null]);
  }
  return id;
}

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  for (const [name, group] of [['Test ADP', 'adp'], ['Test Standard', 'standard'], ['Test Legacy', 'legacy'], ['Test Tiger Leaders', 'tigers'], ['Test Team', 'competition']]) {
    await pool.query(`insert into class_access_plans (name_key, name, plan_group, per_week) values (public.class_name_key($1), $1, $2, null) on conflict (name_key) do update set plan_group = excluded.plan_group`, [name, group]);
  }
  await kid('adp now', 'Test ADP');
  await kid('standard', 'Test Standard');
  await kid('legacy', 'Test Legacy');
  await kid('no plan', null);
  // The upgrade keeps the old plan two more months. The change to ADP is saved and not applied yet.
  await kid('upgrading', 'Test Standard', { to: 'Test ADP' });
  await kid('change already applied', 'Test Standard', { to: 'Test ADP', applied: true });
  await kid('leaving adp', 'Test ADP', { to: 'Test Standard' });
  await kid('cancelled', 'Test ADP', { status: 'cancelled', lineStatus: 'cancelled' });
  await kid('superseded', 'Test ADP', { status: 'superseded' });
  await kid('ended yesterday', 'Test ADP', { endsOn: addDays(today, -1) });
  await kid('ends today', 'Test ADP', { endsOn: today });
  await kid('ended, upgrade saved', 'Test Standard', { endsOn: addDays(today, -1), to: 'Test ADP' });
  await kid('on hold', 'Test ADP', { status: 'hold' });
  await kid('past due', 'Test ADP', { status: 'past_due' });
  await kid('go ninja', 'Test ADP', { school: 'goninjaW' });
  await kid('verona', 'Test ADP', { school: 'verona' });
  await kid('tigers', 'Test Tiger Leaders');
  await kid('unknown name', 'A plan nobody sorted');
});
after(async () => { if (pool) await pool.end(); });

const named = (ids: Iterable<string>) => [...people].filter(([, id]) => [...ids].includes(id)).map(([label]) => label).sort();
const bySql = async (group: string) => (await pool.query(`select member_id::text as id from (${TIER_SQL}) tier where plan_group = $1`, [group])).rows.map(row => String(row.id));

test('who is on ADP today: a live ADP plan, or a saved change to ADP that is not applied yet', async () => {
  const on = await onTier(pool as any, [...people.values()], ['adp']);
  assert.deepEqual(named(on), ['adp now', 'ends today', 'ended, upgrade saved', 'leaving adp', 'on hold', 'past due', 'upgrading', 'verona'].sort());
});

test('the code and the SQL text give the same students for every group', async () => {
  const ids = [...people.values()];
  for (const group of PLAN_GROUPS) {
    assert.deepEqual(named(await bySql(group)), named(await onTier(pool as any, ids, [group])), group);
  }
  // And the other way round: every group of every student.
  const groups = await tiersOf(pool as any, ids);
  const rows = (await pool.query(`select member_id::text as id, plan_group from (${TIER_SQL}) tier`)).rows;
  for (const [label, id] of people) {
    assert.deepEqual([...(groups.get(id) || [])].sort(), rows.filter(row => row.id === id).map(row => String(row.plan_group)).sort(), label);
  }
  assert.deepEqual([...groups.get(people.get('upgrading')!)!].sort(), ['adp', 'standard']);
});

test('several groups, nobody asked, and no group asked', async () => {
  const ids = [...people.values()];
  assert.deepEqual(named(await onTier(pool as any, ids, ['legacy', 'tigers'])), ['legacy', 'tigers']);
  assert.equal((await onTier(pool as any, [], ['adp'])).size, 0);
  assert.equal((await onTier(pool as any, ids, [])).size, 0);
  assert.equal((await onTier(pool as any, [people.get('standard')!], ['adp'])).size, 0);
});

test('the SQL text takes no parameter and reads only', () => {
  assert.doesNotMatch(TIER_SQL, /\$\d/);
  assert.doesNotMatch(TIER_SQL, /\b(insert|update|delete|drop|alter)\b/i);
});
