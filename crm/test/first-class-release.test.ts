/** The release files for the free first class: each one does its work on a real database, stops when a number is off, and can run twice. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { firstClassKit, type Kit } from './first-class-kit.ts';

const sql = (name: string) => readFileSync(new URL(`../docs/free-class-release/${name}.sql`, import.meta.url), 'utf8');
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
  // Verona as it is before the release: regular classes at the new times, and 415 old first classes canceled.
  await kit.pool.query(`insert into class_templates (location_id, program, title, weekday, weekdays, start_local, duration_min, capacity, starts_on, trial_open, trial_program) values ('verona', 'tigers', '1st Class - Tigers', 2, '{2}', '16:30', 45, 2, null, true, 'tigers')`);
  await kit.pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, status, trial_open, trial_program, template_id, occurrence_on)
     select 'verona', '1st Class - Tigers', at, at + interval '45 minutes', 2, 'cancelled', true, 'tigers', case when n = 1 then (select id from class_templates limit 1) end, (at at time zone 'America/Chicago')::date
       from (select n, ('2027-01-05 16:30'::timestamp + (n % 200) * interval '1 day') at time zone 'America/Chicago' as at from generate_series(1, 415) n) x`);
  for (const [dow, at, title] of TIMES) {
    await kit.pool.query(
      `insert into class_sessions (location_id, title, starts_at, ends_at, capacity)
       select 'verona', $1, (d + $2::time) at time zone 'America/Chicago', ((d + $2::time) at time zone 'America/Chicago') + interval '35 minutes', 20
         from generate_series('2027-01-02'::timestamp, '2027-01-29', interval '1 day') d where extract(dow from d) = $3`, [title, at, dow]);
  }
});
const added = () => kit.count(`class_sessions s join class_templates t on t.id = s.template_id where t.starts_on = '2027-01-02' and t.trial_open`);

test('Verona gets 12 weekly first classes at the new times, once, and families can book them', async () => {
  await kit.pool.query(`insert into class_closures (location_id, closed_on, bookings_policy, note) values ('verona', '2027-01-06', 'cancel', 'Closed')`);
  await kit.pool.query(sql('4-verona-first-classes'));
  assert.equal(await added(), 414);
  assert.equal(await kit.count(`class_sessions s join class_templates t on t.id = s.template_id where t.starts_on = '2027-01-02' and s.status = 'cancelled'`), 4, 'the closed Wednesday');
  assert.equal(await kit.count(`class_sessions where status = 'cancelled' and desk_edited_at is null`), 0, 'a GymDesk load cannot bring an old one back');
  assert.equal((await kit.one(`select ends_on::text as last from class_templates where title = '1st Class - Tigers'`)).last, '2027-01-01');
  const week = (await kit.pool.query(`select extract(dow from starts_at at time zone 'America/Chicago')::int as d, to_char(starts_at at time zone 'America/Chicago', 'HH24:MI') as t, extract(epoch from ends_at - starts_at)::int / 60 as long
    from class_sessions where trial_open and location_id = 'verona' and template_id is not null and (starts_at at time zone 'America/Chicago')::date between '2027-01-11' and '2027-01-16' and title like 'First Class%' order by starts_at`)).rows;
  assert.deepEqual(week.map(row => [row.d, row.t]), TIMES.map(([d, t]) => [d, t]));
  assert.ok(week.every(row => row.long === 30));
  // Again: nothing changes.
  await kit.pool.query(sql('4-verona-first-classes'));
  assert.equal(await added(), 414);
  // The app would put exactly the same classes on the calendar, so its own button adds nothing.
  const owner = kit.login('owner');
  const id = (await kit.one(`select id from class_templates where starts_on = '2027-01-02' and weekday = 1 and start_local = '16:50'`)).id;
  const again = await kit.api('POST', `/v1/schedule/templates/${id}/publish`, { from: '2027-01-02', through: '2027-08-31' }, owner, { env: { SCHEDULE_BUILDER_ENABLED: '1' } });
  assert.deepEqual([again.json.matched, again.json.created], [35, 0], again.text);
  const columns = `title, starts_at, ends_at, capacity, status, program, waitlist_capacity, age_min, age_max, occurrence_on, credit_weight, credit_program, fee_mode, price_cents, drop_in_cents, session_kind, book_open_hours, book_close_min, cancel_cutoff_min, trial_open, trial_program`;
  const ours = await kit.one(`select ${columns} from class_sessions where template_id = $1 and occurrence_on = '2027-02-01'`, [id]);
  await kit.pool.query(`delete from class_sessions where template_id = $1 and occurrence_on = '2027-02-01'`, [id]);
  await kit.api('POST', `/v1/schedule/templates/${id}/publish`, { from: '2027-02-01', through: '2027-02-01' }, owner, { env: { SCHEDULE_BUILDER_ENABLED: '1' } });
  assert.deepEqual(await kit.one(`select ${columns} from class_sessions where template_id = $1 and occurrence_on = '2027-02-01'`, [id]), ours);
});

test('a number that is off stops it, and nothing is saved', async () => {
  const run = () => kit.pool.query(sql('4-verona-first-classes'));
  const none = async (why: string) => {
    assert.equal(await kit.count(`class_templates`), 1, why);
    assert.equal(await kit.count(`class_sessions where desk_edited_at is not null`), 0, why);
  };
  const { id } = await kit.one(`select id from class_sessions where status = 'cancelled' limit 1`);
  await kit.pool.query(`update class_sessions set status = 'scheduled' where id = $1`, [id]);
  await assert.rejects(run(), /STOP: 1 old first classes still run/); await none('one still runs');
  await kit.pool.query(`delete from class_sessions where id = $1`, [id]);
  await assert.rejects(run(), /STOP: 414 canceled old first classes at Verona. Expected 415/); await none('one is missing');
  await kit.pool.query(`delete from class_sessions where title = 'Adults'`);
  await assert.rejects(run(), /STOP: only 11 of the 12 times/); await none('another timetable');
});

test('going back takes the new classes away, but not when a family is in one', async () => {
  await kit.pool.query(sql('4-verona-first-classes'));
  const klass = await kit.one(`select id from class_sessions where template_id is not null and trial_open and title like 'First Class%' order by starts_at limit 1`);
  await kit.pool.query(`insert into leads (location_id, guardian_name, child_name, source) values ('verona', 'Dana Example', 'Ava', 'x')`);
  await kit.pool.query(`insert into bookings (session_id, kind, lead_id, status) select $1, 'trial', id, 'booked' from leads`, [klass.id]);
  await assert.rejects(kit.pool.query(sql('4-undo-verona-first-classes')), /STOP: 1 bookings/);
  await kit.pool.query(`delete from bookings`);
  await kit.pool.query(sql('4-undo-verona-first-classes'));
  assert.equal(await added(), 0);
  assert.equal(await kit.count(`class_templates`), 1);
});

test('the checks read, count and stop', async () => {
  await kit.pool.query(sql('1-look-before'));
  await kit.pool.query(sql('2-stop-if-too-many-doubles'));
  await assert.rejects(kit.pool.query(sql('3-check-after-188')), /STOP: no first class is marked in the next 4 weeks at/);
  for (const school of ['waunakee', 'eastmad', 'deforest']) await kit.klass({ school });
  await kit.pool.query(sql('3-check-after-188'));
  await kit.pool.query(`update first_class_settings set booking_on = true where location_id = 'deforest'`);
  try { await assert.rejects(kit.pool.query(sql('3-check-after-188')), /STOP: a school or a message is on/); } finally { await kit.pool.query(`update first_class_settings set booking_on = false`); }
});
