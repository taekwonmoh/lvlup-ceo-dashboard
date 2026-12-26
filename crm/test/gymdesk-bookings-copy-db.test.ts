/**
 * The last copy of class bookings from GymDesk, against a blank database. Invented students, and
 * files in the shape GymDesk writes: one line for each class date, no status, no class number.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { copySql, fileReport, leftOutKind, planBookingsCopy, undoSql, type CopySchool } from '../src/gymdesk-bookings-copy.ts';
import { migrate } from '../src/migrate.ts';
import { registrationRef } from '../src/registrations-import.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_bookings_copy';
const NOW = '2026-12-26T18:00:00Z';
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const FAMILY = uuid(1);
const LEAD = uuid(2);
/** GymDesk number to student. */
const ANA = { gym: '7000001', id: uuid(11), loc: 'waunakee' };
const BEN = { gym: '7000002', id: uuid(12), loc: 'verona' };
const CAL = { gym: '7000003', id: uuid(13), loc: 'verona' };
const DEE = { gym: '7000004', id: uuid(14), loc: 'eastmad' };
const EVE = { gym: '7000005', id: uuid(15), loc: 'verona' };
const PEOPLE = [ANA, BEN, CAL, DEE, EVE];
let pool: pg.Pool;

type Line = [who: { gym: string } | string, session: string, date: string, time: string, booked?: string];
const HEAD = 'Session,Instructor,Date,Time,Member ID,Name,Email,Phone,Membership,Booked on,Checked in,Source';
const csv = (lines: Line[]) => [HEAD, ...lines.map(([who, session, date, time, booked]) =>
  `"${session}",Coach,${date},${time},${typeof who === 'string' ? who : who.gym},Pat Example,pat@example.test,,Plan,${booked || '12/25/2026 8:15pm'},0,Member app`)].join('\n') + '\n';
const planOf = (files: Partial<Record<CopySchool, Line[]>>, over: { madeAt?: string; from?: string; through?: string } = {}) => planBookingsCopy({
  from: '2026-12-26', through: '2027-08-31', madeAt: NOW, ...over,
  files: Object.fromEntries(Object.entries(files).map(([loc, lines]) => [loc, csv(lines)])),
});
type Plan = ReturnType<typeof planOf>;

async function sql(text: string) {
  const client = await pool.connect();
  try {
    const out = await client.query(text) as unknown as pg.QueryResult[];
    return out[out.length - 1].rows as Record<string, string | null>[];
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
}
const codeIn = (rows: Record<string, string | null>[]) => String(rows[0]['look at']).replace('Code for the next step: ', '');
const check = (plan: Plan, manyCanceled = false) => sql(copySql(plan, { now: NOW, manyCanceled }));
async function apply(plan: Plan, manyCanceled = false) {
  const code = codeIn(await check(plan, manyCanceled));
  return sql(copySql(plan, { now: NOW, code, manyCanceled }));
}
const line = (rows: Record<string, string | null>[], start: string) => rows.find(row => String(row.what).startsWith(start));
const all = (rows: Record<string, string | null>[], start: string) => Number(line(rows, start)?.all ?? 0);

const made = new Map<string, string>();
async function cls(loc: string, day: string, clock: string, title: string, over: { ref?: string; status?: string; capacity?: number; minutes?: number } = {}) {
  const id = (await pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, occurrence_on, capacity, status, gymdesk_session_ref, program, trial_open)
     values ($1, $2, ($3::date + $4::time) at time zone 'America/Chicago', ($3::date + $4::time + make_interval(mins => $8)) at time zone 'America/Chicago', $3, $5, $6, $7, 'taekwondo', true) returning id`,
    [loc, title, day, clock, over.capacity ?? 24, over.status || 'scheduled', over.ref || null, over.minutes ?? 30],
  )).rows[0].id as string;
  made.set(`${loc} ${day} ${clock} ${title}`, id);
  return id;
}
const at = (name: string) => { const id = made.get(name); assert.ok(id, name); return id; };
const seat = async (session: string, who: { id: string }, status = 'booked') => String((await pool.query(
  `insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, $3) returning id`, [session, who.id, status])).rows[0].id);
/** A booking the first copy of Dec 24 left. */
const copied = async (session: string, who: { id: string; gym: string }, loc: string, title: string, day: string, clock: string) => String((await pool.query(
  `insert into bookings (session_id, kind, member_id, status, source, gymdesk_ref, import_batch) values ($1, 'member', $2, 'booked', 'gymdesk_import', $3, 'regs_2026-12-24') returning id`,
  [session, who.id, registrationRef(loc, who.gym, title, day, clock)])).rows[0].id);
const bookings = async () => (await pool.query(
  `select b.id, b.member_id, b.session_id, b.status, b.source, b.import_batch, b.recurrence_group, to_char(b.booked_at at time zone 'America/Chicago', 'YYYY-MM-DD HH24:MI') as booked from bookings b order by b.created_at, b.id`)).rows;
const active = async (session: string) => (await bookings()).filter(row => row.session_id === session && row.status === 'booked').map(row => row.member_id);
const snapshot = async () => JSON.stringify([await bookings(), (await pool.query(`select * from class_sessions order by id`)).rows, (await pool.query(`select count(*) from audit_log`)).rows]);

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  await pool.query(`insert into families (id) values ($1)`, [FAMILY]);
  await pool.query(`insert into leads (id, location_id, guardian_name, source) values ($1, 'waunakee', 'Robin', 'test')`, [LEAD]);
  for (const [n, who] of PEOPLE.entries()) {
    // Half of them are known by the key on the student, half by the number in external_ids, as in the importer.
    await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, firebase_student_key) values ($1, $2, $3, 'Kid', 'Example', $4)`, [who.id, FAMILY, who.loc, n % 2 ? null : 'gymdesk_' + who.gym]);
    if (n % 2) await pool.query(`insert into external_ids (entity_type, entity_id, system, value) values ('member', $1, 'gymdesk', $2)`, [who.id, who.gym]);
  }
});
after(async () => { if (pool) await pool.end(); });
beforeEach(async () => {
  made.clear();
  for (const table of ['attendance', 'checkins', 'bookings', 'class_sessions', 'class_closures', 'audit_log']) await pool.query(`delete from ${table}`);
});

/** One week of made-up classes, with Verona's new times from January 2. */
async function week() {
  await cls('waunakee', '2026-12-28', '16:50', 'LVLUP - Beginners');
  await cls('waunakee', '2027-01-04', '16:50', 'LVLUP - Beginners');
  await cls('waunakee', '2027-01-04', '17:35', 'LVLUP - Intermediate');
  await cls('verona', '2026-12-29', '16:30', 'LVLUP Tigers');
  await cls('verona', '2027-01-05', '16:45', 'Tigers');
  await cls('verona', '2027-01-05', '16:45', 'First Class: Tigers (ages 4-7)', { capacity: 2 }); // for new families only, beside the regular class
  await cls('verona', '2027-01-05', '16:30', 'First Class - Tigers', { status: 'cancelled' });
  await cls('verona', '2027-01-05', '16:15', 'Mini Tigers');
  await cls('verona', '2027-01-05', '17:55', 'INT/ADV', { minutes: 45 });
  await cls('verona', '2027-01-05', '18:45', 'Adults');
  await cls('eastmad', '2027-01-06', '19:00', 'LVLUP - Black Belts', { ref: '1862277' });
  await cls('eastmad', '2027-01-06', '19:00', 'LVLUP - Black Belts', { ref: '1862281' });
}

test('a title says what is left out for another tool or a person', () => {
  const kinds = Object.fromEntries(['First Class - Tigers', '1st Class : Ages 8 - Adult', 'Trial Class - Fitboxing', 'Private Lesson w/ A Coach', 'Lesson with A Coach', 'AUGUST BELT TESTING: Tigers', 'RAT Camp (August 10-14)',
    'No School Day Camp (1/19)', 'LVLUP Invitational Package', 'Tigers Graduation', 'LVLUP Gala', 'Parents Night Out', 'Ice Cream Party', 'LVLUP - Tigers (4-7)', 'LVLUP - Competition Team', 'Teen/Adult Class (Ages 13+)', 'LVLUP - LEGACY', 'Team LVLUP Demo Practice', 'Test Prep']
    .map(title => [title, leftOutKind(title)]));
  assert.deepEqual(Object.values(kinds), ['first class', 'first class', 'first class', 'private lesson', 'private lesson', 'belt test', 'camp', 'camp', 'event', 'event', 'event', 'event', 'event', '', '', '', '', '', '']);
});

test('the files are checked before any SQL is written, and the report has no name in it', () => {
  const plan = planOf({ waunakee: [[ANA, 'LVLUP - Beginners', '01/04/2027', '4:50pm'], [ANA, 'LVLUP - Beginners', '01/04/2027', '4:50pm'], [ANA, 'First Class - Tigers', '01/05/2027', '4:30pm'], ['', 'LVLUP - Beginners', '01/04/2027', '4:50pm']] });
  assert.deepEqual([plan.rows.length, plan.seen.length, plan.files.waunakee.leftOut, plan.files.waunakee.unreadable], [1, 2, { 'listed twice': 1, 'first class': 1 }, [5]]);
  const said = fileReport(plan).join('\n');
  assert.match(said, /Could not be read, lines 5/);
  for (const text of [said, copySql(plan), undoSql(plan)]) assert.doesNotMatch(text, /Pat |Example|example\.test/);
  const row: Line = [ANA, 'LVLUP - Beginners', '01/04/2027', '4:50pm'];
  assert.throws(() => planOf({ waunakee: [row], verona: [row] }), /same file/);
  assert.throws(() => planOf({ waunakee: [row] }, { through: '2027-01-03' }), /outside/);
  assert.throws(() => planOf({ waunakee: [] }), /no bookings/);
  assert.throws(() => planOf({}), /at least one/);
  assert.throws(() => planBookingsCopy({ from: '2026-12-26', through: '2027-01-31', madeAt: NOW, files: { verona: 'Name,Email\nA,b\n' } }), /no "session" column/);
  assert.throws(() => copySql(plan, { code: 'yes' }), /not a code/);
  assert.throws(() => copySql(plan, { code: 'aaaaaaaaaaaa-1-0-0-bbbbbbbb' }), /other files/);
});

test('new bookings go to the right class, the check changes nothing, and a second run finds nothing', async () => {
  await week();
  const plan = planOf({
    waunakee: [[ANA, 'LVLUP - Beginners', '12/28/2026', '4:50pm'], [ANA, 'LVLUP -  beginners', '01/04/2027', '4:50pm']],
    verona: [[BEN, 'LVLUP Tigers', '12/29/2026', '4:30pm'], [BEN, 'LVLUP Tigers', '01/05/2027', '4:30pm'], [CAL, 'Advanced', '01/05/2027', '5:05pm'], [EVE, 'LVLUP Mini - Tigers', '01/05/2027', '4:20pm']],
    eastmad: [[DEE, 'LVLUP - Black Belts', '01/06/2027', '7:00pm']],
  });
  const was = await snapshot();
  const seen = await check(plan);
  assert.equal(await snapshot(), was, 'the check changes nothing');
  assert.equal(seen[0].what, 'CHECK ONLY. Nothing was changed.');
  assert.deepEqual([line(seen, 'New in GymDesk')?.waunakee, line(seen, 'New in GymDesk')?.verona, line(seen, 'New in GymDesk')?.['east madison'], all(seen, 'New in GymDesk')], ['2', '4', '1', 7]);
  assert.equal(seen.some(row => String(row.what).startsWith('LOOK') || row.what === 'STOP'), false);
  assert.match(String(line(seen, 'New time in Verona: Tue 4:30 PM to 4:45 PM')?.['look at']), /^Tigers, lines 3$/);
  assert.match(String(line(seen, 'New time in Verona: Tue 5:05 PM to 5:55 PM')?.['look at']), /^INT\/ADV, lines 4\. More than 45 minutes away: ask the family\.$/);

  const done = await apply(plan);
  assert.equal(done[0].what, 'SAVED');
  assert.deepEqual(await active(at('verona 2026-12-29 16:30 LVLUP Tigers')), [BEN.id], 'old time before January 2');
  assert.deepEqual(await active(at('verona 2027-01-05 16:45 Tigers')), [BEN.id]);
  assert.deepEqual(await active(at('verona 2027-01-05 17:55 INT/ADV')), [CAL.id]);
  assert.deepEqual(await active(at('verona 2027-01-05 16:15 Mini Tigers')), [EVE.id]);
  const rows = await bookings();
  const dee = rows.filter(row => row.member_id === DEE.id);
  const kept = (await pool.query(`select id from class_sessions where gymdesk_session_ref = '1862277'`)).rows[0].id;
  assert.deepEqual(dee.map(row => row.session_id), [kept], 'never the class that was taken off');
  assert.deepEqual([...new Set(rows.map(row => [row.source, row.status, row.booked].join()))], ['gymdesk_import,booked,2026-12-25 20:15']);
  assert.equal((await pool.query(`select count(*)::int as n from audit_log where action = 'gymdesk_booking_added'`)).rows[0].n, 7);
  for (const table of ['outbound_message_log', 'dry_run_events', 'charges']) assert.equal((await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n, 0, table);

  const before = await snapshot();
  const again = await apply(plan);
  assert.equal(await snapshot(), before, 'a second run changes nothing');
  assert.deepEqual([all(again, 'New in GymDesk'), all(again, 'Already in the CRM')], [0, 7]);
});

test('a weekly booking is one line for each date, and is marked as weekly the way the importer does', async () => {
  const days = ['2027-01-04', '2027-01-11', '2027-01-18', '2027-01-25'];
  for (const day of days) await cls('waunakee', day, '16:50', 'LVLUP - Beginners');
  await apply(planOf({ waunakee: days.map(day => [ANA, 'LVLUP - Beginners', `${day.slice(5, 7)}/${day.slice(8)}/2027`, '4:50pm']) }));
  const rows = await bookings();
  assert.equal(rows.length, 4);
  assert.equal(new Set(rows.map(row => row.recurrence_group)).size, 1);
  assert.match(rows[0].recurrence_group, /^[a-f0-9]{64}$/);
});

test('only a copied booking that is gone from GymDesk is canceled, and it goes back when it is booked there again', async () => {
  await week();
  const monday = at('waunakee 2027-01-04 16:50 LVLUP - Beginners');
  const old = await copied(monday, ANA, 'waunakee', 'LVLUP - Beginners', '2027-01-04', '16:50');
  const inCrm = await seat(at('waunakee 2027-01-04 17:35 LVLUP - Intermediate'), ANA);
  const veronaOld = await copied(at('verona 2027-01-05 16:45 Tigers'), BEN, 'verona', 'LVLUP Tigers', '2027-01-05', '16:30');
  const visitor = String((await pool.query(`insert into bookings (session_id, kind, lead_id, status, source, gymdesk_ref) values ($1, 'trial', $2, 'booked', 'gymdesk_import', $3) returning id`,
    [monday, LEAD, registrationRef('waunakee', '99', 'LVLUP - Beginners', '2027-01-04', '16:50')])).rows[0].id);
  const without = planOf({ waunakee: [[ANA, 'LVLUP - Beginners', '12/28/2026', '4:50pm']] });
  const seen = await check(without);
  assert.deepEqual([all(seen, 'Canceled in GymDesk'), all(seen, 'New in GymDesk'), all(seen, 'LOOK: a visitor')], [1, 1, 1]);
  await apply(without);
  const by = async () => Object.fromEntries((await bookings()).map(row => [row.id, row.status]));
  assert.deepEqual([(await by())[old], (await by())[inCrm], (await by())[veronaOld], (await by())[visitor]], ['cancelled', 'booked', 'booked', 'booked'], 'a school with no file is left alone');

  const withIt = planOf({ waunakee: [[ANA, 'LVLUP - Beginners', '12/28/2026', '4:50pm'], [ANA, 'LVLUP - Beginners', '01/04/2027', '4:50pm']] });
  assert.equal(all(await apply(withIt), 'Booked again in GymDesk'), 1);
  assert.equal((await by())[old], 'booked');
  assert.equal((await bookings()).length, 5, 'the same booking, not a second one');
});

test('what a family or staff did in the CRM stays', async () => {
  await week();
  const monday = at('waunakee 2027-01-04 16:50 LVLUP - Beginners');
  const canceledHere = await copied(monday, ANA, 'waunakee', 'LVLUP - Beginners', '2027-01-04', '16:50');
  await pool.query(`update bookings set status = 'cancelled' where id = $1`, [canceledHere]);
  await seat(at('verona 2027-01-05 16:45 Tigers'), BEN);
  await seat(at('verona 2027-01-05 17:55 INT/ADV'), CAL, 'cancelled');
  const was = JSON.stringify(await bookings());
  const rows = await apply(planOf({
    waunakee: [[ANA, 'LVLUP - Beginners', '01/04/2027', '4:50pm']],
    verona: [[BEN, 'LVLUP Tigers', '01/05/2027', '4:30pm'], [CAL, 'Advanced', '01/05/2027', '5:05pm']],
  }));
  assert.equal(JSON.stringify(await bookings()), was);
  assert.deepEqual([all(rows, 'Already in the CRM'), all(rows, 'LOOK: canceled or changed')], [1, 2]);
  assert.equal(line(rows, 'LOOK: canceled or changed')?.['look at'], 'Verona lines 3; Waunakee lines 2');
});

test('two classes that fit are never a guess, and what has no place is listed by line', async () => {
  await week();
  await cls('verona', '2027-01-07', '17:05', 'Beginners');
  await cls('verona', '2027-01-07', '18:05', 'Beginners');
  await cls('waunakee', '2027-01-05', '16:15', 'LVLUP - Advanced');
  await cls('waunakee', '2027-01-05', '17:00', 'LVLUP - Tigers', { status: 'cancelled' });
  const rows = await apply(planOf({
    verona: [[BEN, 'LVLUP Beginners', '01/07/2027', '5:35pm'], [CAL, 'Competition Team Class', '01/05/2027', '6:00pm'], ['7999999', 'Advanced', '01/05/2027', '5:05pm']],
    // Another school never gets a new time: a class that is not there at that time is for a person.
    waunakee: [[ANA, 'LVLUP - Advanced', '01/05/2027', '4:30pm'], [ANA, 'LVLUP - Tigers', '01/05/2027', '5:00pm']],
  }));
  assert.equal((await bookings()).length, 0);
  assert.equal(line(rows, 'LOOK: more than one class fits')?.['look at'], 'Verona lines 2');
  assert.equal(line(rows, 'LOOK: no class fits')?.['look at'], 'Verona lines 3; Waunakee lines 2');
  assert.equal(line(rows, 'LOOK: this GymDesk number is no student')?.['look at'], 'Verona lines 4');
  assert.equal(line(rows, 'LOOK: the class is canceled')?.['look at'], 'Waunakee lines 3');
});

test('when two Verona classes fit, the one that has the earlier copies of the same class is the answer', async () => {
  const early = await cls('verona', '2027-01-07', '17:05', 'Beginners');
  await cls('verona', '2027-01-07', '18:05', 'Beginners');
  await copied(early, BEN, 'verona', 'LVLUP Beginners', '2027-01-07', '17:35');
  await apply(planOf({ verona: [[BEN, 'LVLUP Beginners', '01/07/2027', '5:35pm'], [CAL, 'LVLUP Beginners', '01/07/2027', '5:35pm']] }));
  assert.deepEqual((await active(early)).sort(), [BEN.id, CAL.id]);
});

test('the class of the same level wins over one for all ranks, and all ranks is used when it is the only one', async () => {
  const beginners = await cls('verona', '2027-01-07', '17:05', 'Beginners');
  await cls('verona', '2027-01-07', '16:00', 'All Ranks (8+)');
  const ranks = await cls('verona', '2027-01-06', '16:55', 'All Ranks (8+)');
  await cls('verona', '2027-01-06', '17:45', 'Tigers');
  await apply(planOf({ verona: [[BEN, 'LVLUP Beginners', '01/07/2027', '5:35pm'], [CAL, 'LVLUP Beginners', '01/06/2027', '5:00pm'], [EVE, 'LVLUP Tigers', '01/06/2027', '5:45pm']] }));
  assert.deepEqual([await active(beginners), await active(ranks), await active(at('verona 2027-01-06 17:45 Tigers'))], [[BEN.id], [CAL.id], [EVE.id]]);
});

test('nobody is booked twice in a class or in two classes at one time', async () => {
  await week();
  await cls('waunakee', '2027-01-05', '16:30', 'LVLUP - Tigers');
  await seat(at('waunakee 2027-01-05 16:30 LVLUP - Tigers'), BEN);
  const rows = await apply(planOf({ verona: [
    // Both old classes are the one INT/ADV class now.
    [CAL, 'Advanced', '01/05/2027', '5:05pm'], [CAL, 'LVLUP Intermediate', '01/05/2027', '6:20pm'],
    [BEN, 'LVLUP Tigers', '01/05/2027', '4:30pm'],
    [EVE, 'LVLUP Mini - Tigers', '01/05/2027', '4:20pm'],
  ] }));
  assert.deepEqual(await active(at('verona 2027-01-05 17:55 INT/ADV')), [CAL.id]);
  assert.deepEqual([all(rows, 'Two lines for one class'), line(rows, 'LOOK: in another class')?.['look at'], all(rows, 'New in GymDesk')], [1, 'Verona lines 4', 2]);
});

test('a class GymDesk gave another name keeps its booking, and an unclear day cancels nothing', async () => {
  await week();
  const monday = at('waunakee 2027-01-04 16:50 LVLUP - Beginners');
  const renamed = await copied(monday, ANA, 'waunakee', 'Beginners Old Name', '2027-01-04', '16:50');
  const moved = await copied(at('verona 2027-01-05 16:45 Tigers'), BEN, 'verona', 'LVLUP Tigers', '2027-01-05', '16:30');
  const rows = await apply(planOf({ waunakee: [[ANA, 'LVLUP - Beginners', '01/04/2027', '4:50pm']], verona: [[BEN, 'Something New', '01/05/2027', '4:30pm']] }));
  assert.deepEqual((await bookings()).map(row => [row.id, row.status]).sort(), [[renamed, 'booked'], [moved, 'booked']].sort());
  assert.deepEqual([all(rows, 'Same class under another name'), all(rows, 'LOOK: gone from the file, but another line'), all(rows, 'Canceled in GymDesk')], [1, 1, 0]);
});

test('a closed day, a class that started, and a full class', async () => {
  await cls('waunakee', '2026-12-31', '16:50', 'LVLUP - Beginners');
  await cls('waunakee', '2026-12-26', '09:35', 'LVLUP - Beginners');
  const full = await cls('waunakee', '2027-01-04', '16:50', 'LVLUP - Beginners', { capacity: 1 });
  await seat(full, BEN);
  await pool.query(`insert into class_closures (location_id, closed_on, bookings_policy) values ('waunakee', '2026-12-31', 'cancel')`);
  const rows = await apply(planOf({ waunakee: [[ANA, 'LVLUP - Beginners', '12/31/2026', '4:50pm'], [ANA, 'LVLUP - Beginners', '12/26/2026', '9:35am'], [ANA, 'LVLUP - Beginners', '01/04/2027', '4:50pm']] }));
  assert.deepEqual([all(rows, 'LOOK: the class is canceled'), all(rows, 'The class has started'), all(rows, 'New in GymDesk')], [1, 1, 1]);
  assert.equal(line(rows, 'Fuller than its limit')?.all, '2', 'GymDesk gave the spot, so the booking stands and staff are told');
  assert.equal((await active(full)).length, 2);
});

test('it stops, and saves nothing, when something is off', async () => {
  await week();
  const files = { waunakee: [[ANA, 'LVLUP - Beginners', '01/04/2027', '4:50pm']] as Line[] };
  const plan = planOf(files);
  const code = codeIn(await check(plan));
  await seat(at('waunakee 2027-01-04 16:50 LVLUP - Beginners'), ANA);
  await assert.rejects(sql(copySql(plan, { now: NOW, code })), /STOP, nothing was changed\. The check said/);
  assert.equal((await bookings()).length, 1);

  const late = planOf(files, { madeAt: '2026-12-26T02:00:00Z' });
  assert.match(String(line(await check(late), 'STOP')?.['look at']), /12 hours old/);
  await assert.rejects(apply(late), /12 hours old/);

  // Six copied bookings, and the file has none of them.
  await pool.query(`delete from bookings`);
  for (let day = 4; day <= 25; day += 3) {
    const date = `2027-02-${String(day).padStart(2, '0')}`;
    await copied(await cls('waunakee', date, '16:50', 'LVLUP - Beginners'), ANA, 'waunakee', 'LVLUP - Beginners', date, '16:50');
  }
  await assert.rejects(apply(plan), /8 of 8 copied bookings are gone/);
  assert.equal((await bookings()).every(row => row.status === 'booked'), true);
  assert.equal(all(await apply(plan, true), 'Canceled in GymDesk'), 8);

  const wrong = planOf({ waunakee: ['04', '11', '18', '25'].flatMap(day => [[BEN, 'LVLUP Tigers', `01/${day}/2027`, '4:30pm'], [CAL, 'LVLUP Tigers', `01/${day}/2027`, '4:30pm']] as Line[]) });
  await assert.rejects(apply(wrong), /another school/);
});

test('one apply can be taken back, twice is the same, and it can be put in again', async () => {
  await week();
  const old = await copied(at('waunakee 2027-01-04 17:35 LVLUP - Intermediate'), ANA, 'waunakee', 'LVLUP - Intermediate', '2027-01-04', '17:35');
  const plan = planOf({ waunakee: [[ANA, 'LVLUP - Beginners', '01/04/2027', '4:50pm']] });
  await apply(plan);
  const status = async () => Object.fromEntries((await bookings()).map(row => [row.id === old ? 'old' : 'new', row.status]));
  assert.deepEqual(await status(), { old: 'cancelled', new: 'booked' });
  for (let n = 0; n < 2; n += 1) {
    await sql(undoSql(plan, { now: NOW }));
    assert.deepEqual(await status(), { old: 'booked', new: 'cancelled' });
  }
  await apply(plan);
  assert.deepEqual(await status(), { old: 'cancelled', new: 'booked' });
});

test('the command writes private files, and never into a repository', () => {
  const folder = mkdtempSync(join(tmpdir(), 'copy-'));
  const script = fileURLToPath(new URL('../scripts/gymdesk-bookings-copy.ts', import.meta.url));
  const run = (...args: string[]) => {
    try { return { code: 0, text: execFileSync(process.execPath, ['--experimental-strip-types', script, ...args], { encoding: 'utf8', stdio: 'pipe' }) }; } catch (err) { return { code: 1, text: String((err as { stderr: string }).stderr) }; }
  };
  try {
    const file = join(folder, 'w.csv');
    writeFileSync(file, csv([[ANA, 'LVLUP - Beginners', '01/04/2027', '4:50pm']]));
    const base = ['--waunakee', file, '--from', '2026-12-26', '--through', '2027-08-31'];
    const out = join(folder, 'out');
    const first = run(...base, '--out', out);
    assert.match(first.text, /Wrote check\.sql and files\.txt/);
    assert.doesNotMatch(first.text, /Pat|example\.test/);
    const print = /Files' code: (\w+)/.exec(first.text)![1];
    assert.match(run(...base, '--out', out, '--code', print + '-1-0-0-0123abcd').text, /Wrote apply\.sql and undo\.sql/);
    assert.deepEqual(readdirSync(out).sort(), ['apply.sql', 'check.sql', 'files.txt', 'undo.sql']);
    assert.equal(statSync(join(out, 'apply.sql')).mode & 0o777, 0o600);
    assert.match(readFileSync(join(out, 'check.sql'), 'utf8'), /set transaction read only;/);
    assert.match(run(...base, '--out', fileURLToPath(new URL('../bookings-out', import.meta.url))).text, /inside a git repository/);
    assert.match(run('--waunakee', file, '--from', '2026-12-26').text, /Missing --through/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
