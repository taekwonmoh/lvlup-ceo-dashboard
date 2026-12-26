/** Migration 188: which classes get the first-class mark, what a second run leaves alone, and the cleaned doubles. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { FIRST_CLASS_TITLES } from '../src/first-class-titles.ts';
import { migrate } from '../src/migrate.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const sql = readFileSync(new URL('../migrations/188_free_class_booking.sql', import.meta.url), 'utf8');

test('the titles in the migration are the titles in the code', () => {
  const block = sql.slice(sql.indexOf('-- titles:start'), sql.indexOf('-- titles:end'));
  const rows = [...block.matchAll(/\('([^']+)', '(\w+)', (\d+), (\d+|null)\)/g)].map(m => ({ title: m[1], program: m[2], ageMin: Number(m[3]), ageMax: m[4] === 'null' ? null : Number(m[4]) }));
  assert.deepEqual(rows, FIRST_CLASS_TITLES);
  // The read-only step before the release has the same names, so nothing is called unknown there and known here.
  const before = readFileSync(new URL('../docs/free-class-release/0-before.sql', import.meta.url), 'utf8');
  const kept = /in \(\s*('1st class - tigers'[\s\S]*?)\) as kept/.exec(before)![1];
  assert.deepEqual([...kept.matchAll(/'([^']+)'/g)].map(m => m[1]), FIRST_CLASS_TITLES.map(row => row.title));
});

test('known titles are marked once, everything else at the four schools stops, Go Ninja and the past are untouched', async () => {
  bootstrapDatabase('crm_fc_migration');
  const pool = new pg.Pool({ connectionString: 'postgres://crm:crm@127.0.0.1:5432/crm_fc_migration' });
  try {
    await migrate(pool);
    // Back to how it was before 188, with doubles in it.
    await pool.query(`drop index bookings_lead_session_live_idx; drop index attendance_lead_session_idx; drop table first_class_settings cascade`);
    const add = async (school: string, title: string, when: string, age: number | null = null) => String((await pool.query(
      `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, trial_open, age_min) values ($1, $2, now() + $3::interval, now() + $3::interval + interval '45 minutes', 9, true, $4) returning id`, [school, title, when, age])).rows[0].id);
    const first = await add('verona', '  1ST  Class - Tigers ', '3 days');
    const own = await add('verona', '1st Class - Tigers', '4 days', 4);
    // East Madison's Thursday class, the only weekday time there for ages 8 and up.
    const thursday = await add('eastmad', 'First Class - Beginners', '3 days');
    const other = await add('verona', 'Intro - Sparring', '3 days');
    const past = await add('verona', 'Tigers', '-3 days');
    const ninja = await add('goninjaW', 'Ninja Movement', '3 days');
    const lead = String((await pool.query(`insert into leads (location_id, guardian_name, child_name, source) values ('verona', 'Dana Example', 'Ava', 'x') returning id`)).rows[0].id);
    await pool.query(`insert into bookings (session_id, kind, lead_id, status) values ($1, 'trial', $2, 'waitlist'), ($1, 'trial', $2, 'booked'), ($1, 'trial', $2, 'booked')`, [first, lead]);
    await pool.query(sql);
    const mark = async (id: string) => (await pool.query(`select trial_open, trial_program, age_min, age_max from class_sessions where id = $1`, [id])).rows[0];
    assert.deepEqual(await mark(first), { trial_open: true, trial_program: 'tigers', age_min: 5, age_max: 7 });
    assert.deepEqual(await mark(thursday), { trial_open: true, trial_program: 'beginners', age_min: 8, age_max: null });
    assert.equal((await mark(own)).age_min, 4, 'an age somebody set stays');
    assert.equal((await mark(other)).trial_open, false);
    assert.equal((await mark(past)).trial_open, true);
    assert.equal((await mark(ninja)).trial_open, true);
    assert.deepEqual((await pool.query(`select status, count(*)::int n from bookings group by 1 order by 1`)).rows, [{ status: 'booked', n: 1 }, { status: 'cancelled', n: 2 }]);
    assert.deepEqual((await pool.query(`select location_id, booking_on, messages from first_class_settings order by 1`)).rows.map(row => [row.location_id, row.booking_on, JSON.stringify(row.messages)]),
      ['deforest', 'eastmad', 'verona', 'waunakee'].map(id => [id, false, '{}']));
    // Staff mark one by hand. Running the file again leaves it.
    await pool.query(`update class_sessions set trial_open = true, trial_program = 'tigers' where id = $1`, [other]);
    await pool.query(`update class_sessions set trial_open = false where id = $1`, [first]);
    await pool.query(sql);
    assert.equal((await mark(other)).trial_open, true);
    assert.equal((await mark(first)).trial_open, false);
    // The Worker that is still live writes these without knowing the new columns.
    await pool.query(`insert into bookings (session_id, kind, lead_id, status) values ($1, 'trial', (select id from leads limit 1), 'booked')`, [own]);
  } finally { await pool.end(); }
});
