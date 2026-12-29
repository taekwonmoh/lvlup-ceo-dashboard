/**
 * Numbers that two pages show for the same thing come from one rule.
 *   - Active: Today's headcount and the Active list on Members both count who trains today (students-now.ts).
 *   - Away 14 days: Today, the Members list and Retention Radar count and list the same students (quietKind).
 * Against a blank database, with invented people.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { chicagoToday } from '../src/dates.ts';
import { migrate } from '../src/migrate.ts';
import { presetAccess } from '../src/staff-access.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_today_numbers_agree';
const SECRET = 'test-only-secret';
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const [FAMILY, PLAN, PLAN_V] = [901, 903, 904].map(uuid);
const TODAY = chicagoToday();
const plus = (n: number) => new Date(Date.parse(TODAY + 'T12:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
const realFetch = globalThis.fetch;
let pool: pg.Pool;

const env = { AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1' } as unknown as CrmWorkerEnv;
const OWNER = signToken({ role: 'admin', platformRole: 'owner', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, access: presetAccess('owner') } as never, SECRET);

async function get(path: string) {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, { headers: { authorization: 'Bearer ' + OWNER } }), env, undefined, { pool });
  assert.equal(res.status, 200, path);
  return await res.json() as any;
}
async function child(n: number, over: Record<string, unknown> = {}) {
  const row = { id: uuid(n), first_name: 'Child', last_name: String(n).padStart(3, '0'), family_id: FAMILY, location_id: 'waunakee', status: 'active', ...over } as Record<string, unknown>;
  const keys = Object.keys(row);
  await pool.query(`insert into members (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')})`, keys.map(key => row[key]));
}
async function joins(n: number, over: { status?: string; ends?: string; school?: string } = {}) {
  const ms = uuid(5000 + n);
  const school = over.school || 'waunakee';
  await pool.query(`insert into memberships (id, family_id, location_id, plan_id, status, started_on, anchor_on, ends_on, biller) values ($1, $2, $3, $4, $5, '2025-01-05', '2025-01-05', $6, 'lvlup')`,
    [ms, FAMILY, school, school === 'verona' ? PLAN_V : PLAN, over.status || 'active', over.ends || null]);
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [ms, uuid(n)]);
  return ms;
}
const came = (n: number, on: string, school = 'waunakee') => pool.query(`insert into checkins (member_id, location_id, checkin_on, dedupe_key) values ($1, $2, $3, $4)`, [uuid(n), school, on, n + on]);
const ids = (rows: any[]) => rows.map(row => row.id || row.memberId).sort();

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  await pool.query(`insert into families (id) values ($1)`, [FAMILY]);
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, 'waunakee', 'Standard', 'taekwondo', 16900, 'monthly'), ($2, 'verona', 'Standard', 'taekwondo', 16900, 'monthly')`, [PLAN, PLAN_V]);
  globalThis.fetch = (async () => { throw new Error('nothing may be sent'); }) as typeof fetch;
});
after(async () => {
  globalThis.fetch = realFetch;
  if (pool) await pool.end();
});
beforeEach(async () => {
  for (const table of ['scheduled_cancellations', 'membership_freezes', 'checkins', 'member_rank_events', 'holds', 'family_holds', 'imported_billing_schedules', 'membership_members', 'memberships', 'members']) await pool.query(`delete from ${table}`);
});

test('Active on the Members list is the students Today counts, and the rest of the active files have a list of their own', async () => {
  await child(1); await joins(1);                                             // trains
  await child(2); await joins(2, { status: 'past_due' });                     // trains, and owes
  await child(3);                                                             // active on file, no membership at all
  await child(4); await joins(4, { status: 'cancelled' });                    // active on file, the membership ended
  await child(5); await joins(5, { status: 'pending_cancel', ends: plus(-1) }); // gave notice, and the last day has passed
  await child(6); await joins(6, { status: 'pending_cancel', ends: plus(9) });  // gave notice, still trains
  await child(7);                                                             // a freeze with dates only: the file still says active
  const frozen = await joins(7);
  await pool.query(`insert into membership_freezes (membership_id, start_on, end_on, status) values ($1, $2, $3, 'active')`, [frozen, plus(-3), plus(20)]);
  await child(8, { status: 'hold' }); await joins(8, { status: 'hold' });     // on hold
  await child(9, { status: 'trial' }); await joins(9, { status: 'trial' });   // on trial
  await child(10, { status: 'trial' }); await joins(10);                      // the file still says trial, and the membership is paid: trains
  await child(11, { location_id: 'verona' }); await joins(11, { school: 'verona' });

  const today = await get('/v1/desk/today?locationId=all');
  const rows = (await get('/v1/desk/members-list?school=all')).members as any[];
  const active = rows.filter(row => row.training === true);
  assert.deepEqual(ids(active), [1, 2, 6, 10, 11].map(uuid).sort());
  assert.equal(today.headcount, active.length, 'one number on both pages');
  assert.deepEqual(ids(rows.filter(row => row.status === 'active' && row.training === false)), [3, 4, 5, 7].map(uuid).sort(), 'Not training now');
  assert.equal(rows.find(row => row.id === uuid(8)).training, undefined, 'on hold says nothing more');
  assert.equal(rows.find(row => row.id === uuid(9)).training, false);

  // One school: the same on both pages.
  for (const school of ['waunakee', 'verona']) {
    const one = await get('/v1/desk/today?locationId=' + school);
    const list = (await get('/v1/desk/members-list?school=' + school)).members as any[];
    assert.equal(one.headcount, list.filter(row => row.training === true).length, school);
  }
});

test('Retention Radar lists the students Today counts as away, and the ones with no class on record apart', async () => {
  await child(1); await joins(1); await came(1, plus(-14));
  await child(2); await joins(2); await came(2, plus(-40));
  await child(3); await joins(3); await came(3, plus(-13));                    // 13 days: not yet
  await child(4, { started_on: plus(-90) }); await joins(4);                   // here for three months, and no class on record
  await child(5, { started_on: plus(-20) }); await joins(5); await came(5, plus(-16)); // new, came once, quiet for 16 days
  await child(6, { location_id: 'goninjaW', started_on: plus(-90) }); await came(6, plus(-60), 'goninjaW'); // Go Ninja goes by session
  await child(7, { location_id: 'verona', started_on: plus(-90) }); await joins(7, { school: 'verona' }); await came(7, plus(-20), 'verona');

  const members = (await get('/v1/desk/members-list?school=all')).members as any[];
  const away = members.filter(row => row.awayDays > 0);
  const never = members.filter(row => row.noClass);
  const all = await get('/v1/retention-radar?bucket=all');
  assert.deepEqual([all.summary.away, all.summary.noClass], [away.length, never.length]);
  assert.deepEqual([away.length, never.length], [4, 1]);

  const absent = await get('/v1/retention-radar?bucket=urgent');
  assert.deepEqual(ids(absent.rows), ids(away), 'the list is the people the number counts');
  const noClass = await get('/v1/retention-radar?bucket=no_class');
  assert.deepEqual(ids(noClass.rows), ids(never));
  assert.equal(noClass.rows[0].riskLabel, 'No class on record');

  // What the page showed before as "14+ days" was another group: it had the student with no class and Go Ninja in it, and not the new member.
  assert.notEqual(all.summary.urgent, all.summary.away);

  // One school.
  const one = all.summary.bySchool.find((row: any) => row.locationId === 'verona');
  assert.deepEqual([one.away, one.noClass], [1, 0]);
});
