/**
 * The program on the Members list. Fitboxing has no belts, so the membership says it: a student whose
 * memberships are all Fitboxing is "Fitboxing", and a student with Taekwondo too stays a Taekwondo
 * student. Against a blank database, with invented people.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { presetAccess } from '../src/staff-access.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_today_member_programs';
const SECRET = 'test-only-secret';
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const [FAMILY, STANDARD, FITBOX, UNSORTED, NEW_FIT, NINJA_PLAN] = [901, 903, 904, 905, 906, 907].map(uuid);
const realFetch = globalThis.fetch;
let pool: pg.Pool;

const env = { AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1' } as unknown as CrmWorkerEnv;
const OWNER = signToken({ role: 'admin', platformRole: 'owner', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, access: presetAccess('owner') } as never, SECRET);

async function list(query = 'school=waunakee') {
  const res = await handleWorkerRequest(new Request(`https://crm.test/v1/desk/members-list?${query}`, { headers: { authorization: 'Bearer ' + OWNER } }), env, undefined, { pool });
  assert.equal(res.status, 200);
  return (await res.json() as any).members as any[];
}
async function person(n: number, over: Record<string, unknown> = {}) {
  const row = { id: uuid(n), first_name: 'Person', last_name: String(n).padStart(3, '0'), family_id: FAMILY, location_id: 'waunakee', status: 'active', ...over } as Record<string, unknown>;
  const keys = Object.keys(row);
  await pool.query(`insert into members (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')})`, keys.map(key => row[key]));
}
/** A membership for these people, with the lines GymDesk bills. A line may belong to one of them. */
async function joins(n: number, people: number[], plan: string, lines: Array<[string, number?]> = [], over: { status?: string; school?: string } = {}) {
  const ms = uuid(5000 + n);
  const school = over.school || 'waunakee';
  await pool.query(`insert into memberships (id, family_id, location_id, plan_id, status, started_on, anchor_on, biller, gymdesk_member_id) values ($1, $2, $3, $4, $5, '2025-01-05', '2025-01-05', 'lvlup', $6)`,
    [ms, FAMILY, school, plan, over.status || 'active', 'g' + n]);
  for (const one of people) await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [ms, uuid(one)]);
  for (const [name, owner] of lines) {
    await pool.query(
      `insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, discount_bps, schedule_status, crm_next_bill_on, source)
       values ($1, $2, $3, $4, 9900, 'monthly', 0, $5, current_date + 9, 'gymdesk')`, [school, owner ? 'p' + owner : 'g' + n, ms, name, over.status === 'cancelled' ? 'cancelled' : 'active']);
  }
}
const of = (rows: any[], n: number) => rows.find(row => row.id === uuid(n));

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  await pool.query(`insert into families (id) values ($1)`, [FAMILY]);
  await pool.query(
    `insert into plans (id, location_id, name, program, amount_cents, interval) values
       ($1, 'waunakee', 'Standard', 'taekwondo', 16900, 'monthly'), ($2, 'waunakee', 'LVLUP Fitboxing : Unlimited', 'taekwondo', 9900, 'monthly'),
       ($3, 'waunakee', 'Summer Special 2027', 'taekwondo', 9900, 'monthly'), ($4, 'waunakee', 'Fit-Boxing Morning Crew', 'taekwondo', 9900, 'monthly'),
       ($5, 'goninjaW', 'Ninja Sessions', 'taekwondo', 9900, 'monthly')`, [STANDARD, FITBOX, UNSORTED, NEW_FIT, NINJA_PLAN]);
  // What an owner has sorted in Settings. "Fit-Boxing Morning Crew" and "Summer Special 2027" are new names nobody has sorted.
  await pool.query(
    `insert into class_access_plans (name_key, name, plan_group, per_week) values
       ('grandfathered monthly standard membership fees', 'Grandfathered Monthly Standard Membership Fees', 'standard', 2),
       ('lvlup fitboxing : unlimited', 'LVLUP Fitboxing : Unlimited', 'fitboxing', null), ('fitboxing 1x / week', 'Fitboxing 1X / Week', 'fitboxing', 1),
       ('2026-2027 competition team', '2026-2027 Competition Team', 'competition', null), ('legacy level 1 collar certification', 'Legacy Level 1 Collar Certification', 'fee', null),
       ('cardio kick', 'Cardio Kick', 'fitboxing', null)
     on conflict (name_key) do update set plan_group = excluded.plan_group`);
  globalThis.fetch = (async () => { throw new Error('nothing may be sent'); }) as typeof fetch;
});
after(async () => {
  globalThis.fetch = realFetch;
  if (pool) await pool.end();
});
beforeEach(async () => {
  for (const table of ['imported_billing_schedules', 'membership_members', 'memberships', 'members']) await pool.query(`delete from ${table}`);
});

test('a student whose only membership is Fitboxing is in the program Fitboxing', async () => {
  await person(1);
  await joins(1, [1], STANDARD, [['Fitboxing 1X / Week']]);   // the plan row says only "Standard", the billing line names the real plan
  await person(2);
  await joins(2, [2], FITBOX);                                 // no billing line: the name on the plan itself
  await person(3, { program_label: 'Taekwondo' });
  await joins(3, [3], STANDARD, [['Grandfathered Monthly Standard Membership Fees']]);
  await person(4);                                             // no membership and no belt
  const rows = await list();
  assert.deepEqual([of(rows, 1).program, of(rows, 1).fitboxingOnly], ['Fitboxing', true]);
  assert.deepEqual([of(rows, 2).program, of(rows, 2).fitboxingOnly], ['Fitboxing', true]);
  assert.deepEqual([of(rows, 3).program, of(rows, 3).fitboxingOnly], ['Taekwondo', undefined]);
  assert.deepEqual([of(rows, 4).program, of(rows, 4).fitboxingOnly], ['', undefined], 'no program and no Fitboxing: not hidden inside Fitboxing');
});

test('Taekwondo and Fitboxing together is a Taekwondo student, on one membership or on two', async () => {
  await person(1, { program_label: 'Taekwondo' });
  await joins(1, [1], STANDARD, [['Grandfathered Monthly Standard Membership Fees'], ['Fitboxing 1X / Week']]);
  await person(2, { program_label: 'Tigers' });
  await joins(2, [2], STANDARD, [['Grandfathered Monthly Standard Membership Fees']]);
  await joins(3, [2], FITBOX, [['LVLUP Fitboxing : Unlimited']]);
  const rows = await list();
  for (const n of [1, 2]) assert.equal(of(rows, n).fitboxingOnly, undefined, String(n));
  assert.deepEqual([of(rows, 1).program, of(rows, 2).program], ['Taekwondo', 'Tigers']);
});

test('an add-on or a fee beside Fitboxing changes nothing, and an old belt does not make a Fitboxing member a Taekwondo student', async () => {
  await person(1);
  await joins(1, [1], FITBOX, [['LVLUP Fitboxing : Unlimited'], ['2026-2027 Competition Team'], ['Legacy Level 1 Collar Certification']]);
  // Trained Taekwondo years ago, and has only Fitboxing now. The old membership is canceled.
  await person(2, { program_label: 'Taekwondo' });
  await joins(2, [2], STANDARD, [['Grandfathered Monthly Standard Membership Fees']], { status: 'cancelled' });
  await joins(3, [2], FITBOX, [['Fitboxing 1X / Week']]);
  const rows = await list();
  assert.equal(of(rows, 1).program, 'Fitboxing');
  assert.equal(of(rows, 2).program, 'Fitboxing');
});

test('a parent in Fitboxing on the same membership as a child in Taekwondo: each has their own program', async () => {
  await person(1, { program_label: 'Taekwondo', firebase_student_key: 'gymdesk_p1' });
  await person(2, { firebase_student_key: 'gymdesk_p2' });
  await joins(1, [1, 2], STANDARD, [['Grandfathered Monthly Standard Membership Fees', 1], ['Fitboxing 1X / Week', 2]]);
  const rows = await list();
  assert.deepEqual([of(rows, 1).program, of(rows, 1).fitboxingOnly], ['Taekwondo', undefined]);
  assert.deepEqual([of(rows, 2).program, of(rows, 2).fitboxingOnly], ['Fitboxing', true]);
});

test('a plan name is sorted the way Settings sorts it, and a new name with Fitboxing in it is Fitboxing', async () => {
  await person(1);
  await joins(1, [1], STANDARD, [['Cardio Kick']]);              // sorted as Fitboxing by an owner, with no such word in the name
  await person(2);
  await joins(2, [2], NEW_FIT);                                  // nobody has sorted it: the name says it
  await person(3);
  await joins(3, [3], UNSORTED);                                 // nobody has sorted it, and the name says nothing
  await person(4);
  await joins(4, [4], FITBOX, [['Summer Special 2027']]);        // the billing line is the real plan, and nobody knows what it is
  const rows = await list();
  assert.equal(of(rows, 1).program, 'Fitboxing');
  assert.equal(of(rows, 2).program, 'Fitboxing');
  assert.equal(of(rows, 3).program, '', 'never Fitboxing by a guess');
  assert.equal(of(rows, 4).program, '');
});

test('on hold and canceled Fitboxing members are Fitboxing in their own lists, and Go Ninja has no programs', async () => {
  await person(1, { status: 'hold' });
  await joins(1, [1], FITBOX, [['Fitboxing 1X / Week']], { status: 'hold' });
  await person(2, { status: 'cancelled', canceled_on: '2026-10-01' });
  await joins(2, [2], FITBOX, [['Fitboxing 1X / Week']], { status: 'cancelled' });
  await person(3, { location_id: 'goninjaW' });
  await joins(3, [3], NINJA_PLAN, [['Fitboxing 1X / Week']], { school: 'goninjaW' });
  assert.equal(of(await list(), 1).program, 'Fitboxing');
  assert.equal(of(await list('school=waunakee&view=canceled'), 2).program, 'Fitboxing');
  const all = await list('school=all');
  assert.deepEqual([of(all, 3).program, of(all, 3).fitboxingOnly], ['', undefined]);
  assert.equal(of(all, 1).program, 'Fitboxing', 'all schools reads the same');
});
