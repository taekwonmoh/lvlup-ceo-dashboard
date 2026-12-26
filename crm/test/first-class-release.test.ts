/** The release files for the free first class: each one does its work on a real database, stops when a number is off, and can run twice. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { listMigrationFiles, migrationsDir } from '../src/migrate.ts';
import { bootstrapDatabase } from './bootstrap.ts';
import { firstClassKit, type Kit } from './first-class-kit.ts';

/** Production runs these as crm_owner. The role has another name here, for the reason in migrations-readiness-db.test.ts. */
const file = (name: string) => readFileSync(new URL(`../docs/free-class-release/${name}.sql`, import.meta.url), 'utf8');
const plain = (text: string) => text.replaceAll("'crm_owner'", "'crm_plain_owner'").replaceAll('set local role crm_owner', 'set local role crm_plain_owner');
/** In the first tests the tables belong to the test login, so the files run as that login. */
const sql = (name: string) => file(name).replaceAll('set local role crm_owner;', '');
async function run(pool: pg.Pool, text: string): Promise<Record<string, any>[]> {
  const db = await pool.connect();
  try {
    const out = await db.query(text) as unknown as pg.QueryResult | pg.QueryResult[];
    return (Array.isArray(out) ? out.at(-1)! : out).rows;
  } catch (err) {
    await db.query('rollback');
    throw err;
  } finally {
    db.release();
  }
}
const [VERONA, UNDO] = ['5-verona-first-classes', 'undo-5-verona-first-classes'];
const TIMES: Array<[number, string, string]> = [
  [1, '16:15', 'Mini Tigers'], [1, '16:50', 'Tigers'], [1, '17:25', 'Beginners'], [2, '16:45', 'Tigers'], [3, '16:20', 'Mini Tigers'], [3, '16:55', 'All Ranks 8+'], [3, '17:45', 'Tigers'],
  [3, '19:05', 'Adults'], [4, '16:30', 'Tigers'], [4, '17:05', 'Beginners'], [6, '09:30', 'Tigers'], [6, '10:05', 'All Ranks 8+'],
];
let kit: Kit;
before(async () => { kit = await firstClassKit('crm_fc_release', []); });
after(() => kit.pool.end());
beforeEach(async () => {
  await kit.wipe();
  await kit.pool.query(`truncate class_templates, class_closures cascade`);
  // Verona as it is before the release: regular classes at the new times, and 380 old first classes canceled, 70 of them from two retired Saturday series that start on January 2.
  await kit.pool.query(`insert into class_templates (location_id, program, title, weekday, weekdays, start_local, duration_min, capacity, starts_on, trial_open, trial_program) values ('verona', 'tigers', '1st Class - Tigers', 2, '{2}', '16:30', 45, 2, null, true, 'tigers')`);
  await kit.pool.query(`insert into class_templates (location_id, program, title, weekday, weekdays, start_local, duration_min, capacity, starts_on, ends_on, active, trial_open, trial_program)
    select 'verona', 'tigers', 'Old Saturday', 6, '{6}', at::time, 30, 2, '2027-01-02', '2027-08-28', false, true, 'tigers' from unnest(array['09:30', '10:05']) at`);
  await kit.pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, status, trial_open, trial_program, template_id, occurrence_on)
     select 'verona', '1st Class - Tigers', at, at + interval '45 minutes', 2, 'cancelled', true, 'tigers', case when n = 1 then (select id from class_templates where active) when n <= 71 then (select id from class_templates where not active and start_local = case when n % 2 = 0 then time '09:30' else time '10:05' end) end, (at at time zone 'America/Chicago')::date
       from (select n, ('2027-01-05 16:30'::timestamp + (n % 200) * interval '1 day') at time zone 'America/Chicago' as at from generate_series(1, 380) n) x`);
  for (const [dow, at, title] of TIMES) {
    await kit.pool.query(
      `insert into class_sessions (location_id, title, starts_at, ends_at, capacity)
       select 'verona', $1, (d + $2::time) at time zone 'America/Chicago', ((d + $2::time) at time zone 'America/Chicago') + interval '35 minutes', 20
         from generate_series('2027-01-02'::timestamp, '2027-01-29', interval '1 day') d where extract(dow from d) = $3`, [title, at, dow]);
  }
});
const added = () => kit.count(`class_sessions s join class_templates t on t.id = s.template_id where t.starts_on = '2027-01-02' and t.trial_open and t.active`);

test('Verona gets 12 weekly first classes at the new times, once, and families can book them', async () => {
  await kit.pool.query(`insert into class_closures (location_id, closed_on, bookings_policy, note) values ('verona', '2027-01-06', 'cancel', 'Closed')`);
  await run(kit.pool, sql(VERONA));
  assert.equal(await added(), 414);
  assert.equal(await kit.count(`class_sessions s join class_templates t on t.id = s.template_id where t.starts_on = '2027-01-02' and t.active and s.status = 'cancelled'`), 4, 'the closed Wednesday');
  assert.equal(await kit.count(`class_sessions where status = 'cancelled' and desk_edited_at is null`), 0, 'a GymDesk load cannot bring an old one back');
  assert.equal((await kit.one(`select ends_on::text as last from class_templates where title = '1st Class - Tigers'`)).last, '2027-01-01');
  const week = (await kit.pool.query(`select extract(dow from starts_at at time zone 'America/Chicago')::int as d, to_char(starts_at at time zone 'America/Chicago', 'HH24:MI') as t, extract(epoch from ends_at - starts_at)::int / 60 as long
    from class_sessions where trial_open and location_id = 'verona' and template_id is not null and (starts_at at time zone 'America/Chicago')::date between '2027-01-11' and '2027-01-16' and title like 'First Class%' order by starts_at`)).rows;
  assert.deepEqual(week.map(row => [row.d, row.t]), TIMES.map(([d, t]) => [d, t]));
  assert.ok(week.every(row => row.long === 30));
  // Again: nothing changes.
  await run(kit.pool, sql(VERONA));
  assert.equal(await added(), 414);
  // The app would put exactly the same classes on the calendar, so its own button adds nothing.
  const owner = kit.login('owner');
  const id = (await kit.one(`select id from class_templates where starts_on = '2027-01-02' and active and weekday = 1 and start_local = '16:50'`)).id;
  const again = await kit.api('POST', `/v1/schedule/templates/${id}/publish`, { from: '2027-01-02', through: '2027-08-31' }, owner, { env: { SCHEDULE_BUILDER_ENABLED: '1' } });
  assert.deepEqual([again.json.matched, again.json.created], [35, 0], again.text);
  const columns = `title, starts_at, ends_at, capacity, status, program, waitlist_capacity, age_min, age_max, occurrence_on, credit_weight, credit_program, fee_mode, price_cents, drop_in_cents, session_kind, book_open_hours, book_close_min, cancel_cutoff_min, trial_open, trial_program`;
  const ours = await kit.one(`select ${columns} from class_sessions where template_id = $1 and occurrence_on = '2027-02-01'`, [id]);
  await kit.pool.query(`delete from class_sessions where template_id = $1 and occurrence_on = '2027-02-01'`, [id]);
  await kit.api('POST', `/v1/schedule/templates/${id}/publish`, { from: '2027-02-01', through: '2027-02-01' }, owner, { env: { SCHEDULE_BUILDER_ENABLED: '1' } });
  assert.deepEqual(await kit.one(`select ${columns} from class_sessions where template_id = $1 and occurrence_on = '2027-02-01'`, [id]), ours);
});

test('a number that is off stops it, and nothing is saved', async () => {
  const again = () => run(kit.pool, sql(VERONA));
  const none = async (why: string) => {
    assert.equal(await kit.count(`class_templates`), 3, why);
    assert.equal(await kit.count(`class_sessions where desk_edited_at is not null`), 0, why);
  };
  const { id } = await kit.one(`select id from class_sessions where status = 'cancelled' limit 1`);
  await kit.pool.query(`update class_sessions set status = 'scheduled' where id = $1`, [id]);
  await assert.rejects(again(), /STOP: 1 old first classes still run/); await none('one still runs');
  await kit.pool.query(`delete from class_sessions where id = $1`, [id]);
  await assert.rejects(again(), /STOP: 379 canceled old first classes at Verona. Expected 380/); await none('one is missing');
  await kit.pool.query(`delete from class_sessions where title = 'Adults'`);
  await assert.rejects(again(), /STOP: only 11 of the 12 times/); await none('another timetable');
});

test('going back takes the new classes away, but not when a family is in one', async () => {
  await run(kit.pool, sql(VERONA));
  const klass = await kit.one(`select id from class_sessions where template_id is not null and trial_open and title like 'First Class%' order by starts_at limit 1`);
  await kit.pool.query(`insert into leads (location_id, guardian_name, child_name, source) values ('verona', 'Dana Example', 'Ava', 'x')`);
  await kit.pool.query(`insert into bookings (session_id, kind, lead_id, status) select $1, 'trial', id, 'booked' from leads`, [klass.id]);
  await assert.rejects(run(kit.pool, sql(UNDO)), /STOP: 1 bookings/);
  await kit.pool.query(`delete from bookings`);
  await run(kit.pool, sql(UNDO));
  assert.equal(await added(), 0);
  assert.equal(await kit.count(`class_templates`), 3);
  // The owner may want them after all. The old classes are marked by now, and that is fine.
  await run(kit.pool, sql(VERONA));
  assert.equal(await added(), 414);
});

// --- the whole release, the way production runs it ------------------------------------------

const STEPS = [['1-intro-credit', '187_intro_credit.sql'], ['2-free-class-booking', '188_free_class_booking.sql'], ['3-auto-check-in', '198_auto_checkin.sql']];

test('each step is the migration itself, word for word', () => {
  for (const [step, name] of STEPS) {
    const body = /-- migration:start\n([\s\S]*)\n-- migration:end/.exec(file(step))?.[1];
    assert.equal(body, readFileSync(`${migrationsDir}/${name}`, 'utf8').trimEnd(), step);
  }
});

test('the written steps: GymDesk is opened again before its times are waited for, and the deploy names its own version', () => {
  const readme = readFileSync(new URL('../docs/free-class-release/README.md', import.meta.url), 'utf8');
  const back = readme.slice(readme.indexOf('- **Everything**'));
  const at = (text: string) => { const i = back.indexOf(text); assert.ok(i > 0, text); return i; };
  assert.ok(at('open first class booking again at all four schools') < at('turn off booking at all four schools'));
  assert.ok(at('turn off booking at all four schools') < at("see GymDesk's times"));
  assert.ok(at("see GymDesk's times") < at('wrangler triggers deploy') && at('wrangler triggers deploy') < at('wrangler rollback'));
  const deploys = readme.match(/npx wrangler deploy .*/g) || [];
  assert.equal(deploys.length, 2);
  for (const line of deploys) assert.match(line, /--keep-vars --var CRM_BUILD_VERSION:\$\(git rev-parse HEAD\)$/);
  assert.match(readme, /`version` must be the commit you wrote down/);
});

// The parties release may go first, and puts 198 in. These steps are the same either way.
for (const partiesFirst of [false, true]) test(`from today's database to the end, in order, by the role that owns the tables, twice${partiesFirst ? ', after the parties release' : ''}`, async t => {
  const NAME = 'crm_fc_release_steps' + (partiesFirst ? '_after' : '');
  bootstrapDatabase(NAME);
  const pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  t.after(async () => {
    await pool.query(`begin; set local role crm_plain_owner; alter default privileges in schema public revoke all on tables from anon, authenticated; commit`).catch(() => undefined);
    await pool.end();
  });
  for (const role of ['crm_plain_owner', 'anon', 'authenticated']) await pool.query(`do $$ begin create role ${role} nologin; exception when duplicate_object or unique_violation then null; end $$`);
  await pool.query(`grant crm_plain_owner to crm`).catch(() => undefined);
  await pool.query(`grant crm_app to crm_plain_owner with admin option`).catch(() => undefined);
  await pool.query(`grant create, temp on database ${NAME} to crm_plain_owner; alter schema public owner to crm_plain_owner`);
  await run(pool, `begin; set local role crm_plain_owner; create table schema_migrations (name text primary key, applied_at timestamptz not null default now()); commit`);
  for (const name of (await listMigrationFiles()).filter(item => !STEPS.some(step => step[1] === item && !(partiesFirst && item === '198_auto_checkin.sql')))) {
    await run(pool, `begin; set local role crm_plain_owner;\n${readFileSync(`${migrationsDir}/${name}`, 'utf8')}\n; insert into schema_migrations (name) values ('${name}'); commit`);
  }
  await run(pool, `begin; set local role crm_plain_owner; alter default privileges in schema public grant all on tables to anon, authenticated; commit`);
  const add = (school: string, title: string, days: string, clock: string, over = '') => pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, trial_open, occurrence_on${over ? ', status' : ''})
     select $1, $2, (d + $3::time) at time zone 'America/Chicago', (d + $3::time) at time zone 'America/Chicago' + interval '30 minutes', 2, true, d::date${over ? `, '${over}'` : ''} from (select * from ${days}) x(d)`, [school, title, clock]);
  const soon = `generate_series(current_date + 1, current_date + 20, interval '1 day')`;
  for (const school of ['waunakee', 'eastmad', 'deforest']) { await add(school, '1st Class - Tigers', soon, '16:30'); await add(school, 'LVLUP - Beginners', soon, '17:00'); }
  await add('waunakee', 'Trial Class - New', soon, '18:00');
  for (const [dow, at, title] of TIMES) await add('verona', title, `(select g from generate_series('2027-01-02'::timestamp, '2027-01-29', interval '1 day') g where extract(dow from g) = ${dow})`, at);
  await add('verona', 'First Class - Tigers', `(select '2027-01-02'::timestamp + (n % 200) * interval '1 day' from generate_series(1, 380) n)`, '16:30', 'cancelled');
  await pool.query(`insert into class_closures (location_id, closed_on, bookings_policy, note) select l, d::date, 'cancel', 'New Year' from unnest(array['waunakee','eastmad','verona','deforest']) l, unnest(array['2026-12-31','2027-01-01']) d`);

  const step = (name: string) => run(pool, plain(file(name)));
  const wrong = (rows: Record<string, any>[]) => rows.filter(row => row.ok === false).map(row => row.what);
  const shape = async () => JSON.stringify((await pool.query(`select table_name || '.' || column_name || ' ' || data_type as line from information_schema.columns where table_schema = 'public'
     union all select conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) from pg_constraint where connamespace = 'public'::regnamespace union all select indexdef from pg_indexes where schemaname = 'public' order by 1`)).rows);

  const before = await step('0-before');
  assert.deepEqual(wrong(before), []);
  assert.match(before.find(row => row.n === 19)?.answer, partiesFirst ? /^yes, it came with the parties release/ : /^no, file 3 puts it in/);
  assert.match(before.find(row => row.n === 21)?.answer, /^Trial Class - New \(20\)$/, 'a name 188 does not know is shown before anything changes');
  await assert.rejects(step('2-free-class-booking'), /STOP\. 187_intro_credit\.sql is not in yet/);
  await assert.rejects(step('3-auto-check-in'), /STOP\. 188_free_class_booking\.sql is not in yet/);
  for (const [name] of STEPS) assert.match((await step(name))[0].result, /is saved/);
  const after = await step('4-check');
  assert.deepEqual(wrong(after), []);
  assert.equal(await count(`class_sessions where trial_open and title = 'LVLUP - Beginners'`), 0, 'an ordinary class is not offered');
  const week = await step('5-verona-first-classes');
  assert.deepEqual([week.length, new Set(week.map(row => row.status)).size, week[0].status], [12, 1, 'scheduled']);

  const saved = await shape();
  await pool.query(`update first_class_settings set booking_on = true where location_id = 'deforest'`);
  for (const [name] of STEPS) await step(name);
  assert.equal((await step('5-verona-first-classes')).length, 12);
  assert.equal(await shape(), saved, 'a second run changes nothing');
  assert.equal(await count(`first_class_settings where booking_on`), 1, 'and turns no school off');
  assert.deepEqual(wrong(await step('4-check')), ['free class booking and all its messages are off at the four schools']);
  assert.equal((await step('undo-5-verona-first-classes'))[0].result, 'The new Verona first classes are gone.');

  assert.deepEqual(wrong(await step('0-before')).slice(0, 1), ['the database is at 195, and 187 and 188 are not in yet'], 'a release that is in already says so');

  async function count(from: string) { return Number((await pool.query(`select count(*)::int as n from ${from}`)).rows[0].n); }
});
