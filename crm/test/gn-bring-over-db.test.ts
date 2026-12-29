/**
 * Camps from GymDesk: the files are read without showing a name, and the SQL is run on a real
 * database. Invented people. Nothing is sent, charged, or counted as CRM income.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { bringOverSql, planBringOver, plannedDates, reportLines } from '../src/gn-bring-over.ts';
import { addStudent, ask, clearGn, closeGn, front, lead, openGn, owner, pool } from './gn-desk.ts';

const AS_OF = '2027-01-10';
const NOW = new Date('2027-01-10T18:00:00Z');
const q = (cells: string[]) => cells.map(cell => '"' + cell.replace(/"/g, '""') + '"').join(',');
const HEAD = 'Session,Instructor,Date,Time,Member ID,Name,Email,Phone,Membership,Booked on,Checked in,Source';
const book = (session: string, date: string, id: string, name: string, email = `${id.toLowerCase()}@example.test`) => q([session, '', date, '7:45am', id, name, email, '5550100101', '', '12/01/2026 1:00pm', 'No', 'Website']);
const file = (...rows: string[]) => [HEAD, ...rows].join('\n') + '\n';
const JAN18 = 'Go Ninja No School Day Camp 1/18', JAN29 = 'Go Ninja No School Day Camp 1/29';
const WEEK1 = 'Go Ninja Summer Camp- Week 1 (6/14-6/18)', WEEK3 = 'Go Ninja Summer Camp- Week 3 (6/28-7/2)', PASS = 'Go Ninja Summer Camp 2027 Pass';
const ROWS = [
  book("Mia's Birthday Party - 4 people", '01/16/2027', 'P1', 'Mia Testfield'),
  book(JAN18, '01/18/2027', 'A1', 'Avery Sample'),
  book(JAN18, '01/18/2027', 'B1', 'Blake O\'Test'),
  book(JAN29, '01/29/2027', 'A1', 'Avery Sample'),
  // The same child has a second number under After School, without an email.
  book(WEEK1, '06/14/2027', 'A2', 'Avery Sample', ''),
  book(WEEK3, '06/28/2027', 'A1', 'Avery Sample'),
  book(PASS, '06/14/2027', 'C1', 'Example, Cameron'),
  book(JAN18, '12/18/2026', 'D1', 'Devon Past'),
];
const CSV = file(...ROWS);
const PAY_HEAD = 'Scheduled,Charge Date,Member ID,Name,Description,Invoice #,Status,Type,Amount,Tax,Processing Fee,Total,Refunded,Billed to,Transaction ID,Payment Class,Sign-up Channel';
const pay = (id: string, session: string, date: string, total: string, fee: string, refunded = '', status = 'Paid') => q(['', '12/01/2026', id, 'Not Read', `Booking: ${session} - ${date} 7:45am`, '', status, 'Payment Card', '', '0', fee, total, refunded, '', '', '', '']);
const PAYMENTS = [PAY_HEAD, pay('A1', JAN18, '01/18/2027', '$72.03', '$2.03'), pay('A1', JAN29, '01/29/2027', '$36.02', '$1.02', '$10.00'), pay('A2', WEEK1, '06/14/2027', '$299.00', '$0.00'),
  pay('C1', PASS, '06/14/2027', '$2,527.22', '$71.22'), pay('A1', WEEK3, '06/28/2027', '$254.15', '0'), pay('A1', WEEK3, '06/28/2027', '$254.15', '0')].join('\n') + '\n';

const plan = (csv: string | null = CSV, payments: string | null = PAYMENTS, locationId = 'goninjaW') => planBringOver({ locationId, csv, payments, asOf: AS_OF });
type Ran = { code: string; counts: Record<string, number> };
async function run(sql: string): Promise<Ran> {
  const client = await pool.connect();
  try {
    const rows = (await client.query(sql) as unknown as pg.QueryResult[]).filter(result => result.command === 'SELECT' && result.rows.length).flatMap(result => result.rows);
    return { code: rows.find(row => row.code)!.code, counts: Object.fromEntries(rows.filter(row => row.n != null).map(row => [row.what, Number(row.n)])) };
  } catch (err) { await client.query('rollback'); throw err; } finally { client.release(); }
}
const save = async (from = plan()) => run(bringOverSql(from, (await run(bringOverSql(from))).code));
const rows = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows;
const everything = async () => JSON.stringify([await rows('select * from gn_sessions order by id'), await rows('select * from gn_session_days order by 1, 2'), await rows('select * from gn_kids order by id'), await rows('select * from gn_spots order by id'), await rows('select * from audit_log order by id')]);
const sessionOn = async (day: string) => (await rows(`select s.id from gn_sessions s where (select min(on_day) from gn_session_days d where d.session_id = s.id) = $1`, [day]))[0].id;
const names = ['Avery', 'Blake', 'Cameron', 'Sample', 'Example', 'example.test', '5550100101', '010-0101'];

before(() => openGn('crm_gn_bring_over'));
after(closeGn);
beforeEach(clearGn);

test('the 2027 dates are made for each location, 40 spots each, and nobody sees them until the location is on', async () => {
  await pool.query(`update gn_settings set camps_on = false`);
  for (const [locationId, noSchool, weeks] of [['goninjaW', 6, 10], ['goninjaV', 0, 5]] as const) {
    const done = await save(plan(null, null, locationId));
    assert.equal(done.counts['dates added'], noSchool + 4 + weeks);
    const made = await rows(`select kind, spots, status, count(*)::int as n from gn_sessions where location_id = $1 group by 1, 2, 3 order by 1`, [locationId]);
    assert.deepEqual(made, [...(noSchool ? [{ kind: 'no_school_day', spots: 40, status: 'on', n: noSchool }] : []), { kind: 'parent_night_out', spots: 40, status: 'on', n: 4 }, { kind: 'summer_week', spots: 40, status: 'on', n: weeks }]);
  }
  assert.equal((await rows(`select 1 from gn_kids`)).length + (await rows(`select 1 from gn_spots`)).length, 0);
  // The nights are at both locations. Nobody said yet when they start and end, so both times are empty, and no-school days are in Waunakee only.
  assert.deepEqual((await rows(`select s.location_id, d.on_day::text as on_day, d.start_time, d.end_time from gn_sessions s join gn_session_days d on d.session_id = s.id where s.kind = 'parent_night_out' order by 1 desc, 2`)).map(row => [row.location_id, row.on_day, row.start_time, row.end_time]),
    ['goninjaW', 'goninjaV'].flatMap(place => ['2027-02-13', '2027-04-10', '2027-04-30', '2027-08-07'].map(day => [place, day, null, null])));
  assert.equal((await ask(owner, 'GET', 'sessions?side=goninja', {}, NOW)).status, 404);
  await ask(owner, 'PUT', 'switches', { locationId: 'goninjaW', camps: true });
  const { sessions } = (await ask(front, 'GET', 'sessions?side=goninja', {}, NOW)).body;
  assert.deepEqual([sessions.length, sessions[0].from, sessions[0].name, sessions[11].name, sessions[11].from, sessions[11].to, sessions[11].days[4], sessions[19].to], [20, '2027-01-18', 'No School Day Camp', 'Summer Camp Week 3', '2027-06-28', '2027-07-02', { on: '2027-07-02', start: '07:45', end: '16:30' }, '2027-08-27']);
  for (const locationId of ['goninjaW', 'goninjaV'] as const) for (const date of plannedDates(locationId).filter(one => one.kind === 'summer_week')) assert.deepEqual([date.days.length, new Date(date.days[0].on + 'T12:00:00Z').getUTCDay()], [5, 1]);
  assert.match(reportLines(plan(null, null)).join('\n'), /2027-02-13 Parent Night Out: 0/);
});

test('the counts match the file, a pass is on every week, and no name reaches the screen', () => {
  const read = plan();
  assert.deepEqual(read.counts, { rows: 8, past: 1, passes: 1, twice: 0, leftOut: { 'birthday parties and party times': 1 }, planned: 20 });
  assert.deepEqual([read.kids.length, read.spots.length], [3, 15]);
  const cameron = read.kids.find(kid => kid.first === 'Cameron')!;
  assert.deepEqual([cameron.last, read.spots.filter(spot => spot.kid === cameron.ref).length], ['Example', 10]);
  assert.deepEqual(read.problems.map(row => [row.date, row.code]), [['2027-01-18', 'no_payment'], ['2027-01-29', 'refunded'], ['2027-06-28', 'two_payments']]);
  for (const text of names) assert.ok(!reportLines(read).join('\n').includes(text), text);
  assert.equal(plan(file(...ROWS, ROWS[1])).counts.twice, 1);
});

test('check, then save: what was paid is kept as it was, and it is never CRM income', async () => {
  const before = await everything();
  const checked = await run(bringOverSql(plan()));
  assert.equal(await everything(), before);
  assert.match(checked.code, /^[0-9A-F]{8}$/);
  const done = await run(bringOverSql(plan(), checked.code));
  assert.deepEqual(done, checked);
  assert.deepEqual([done.counts['children added'], done.counts['places added'], done.counts['NOW: 2027-01-18 No School Day Camp'], done.counts['NOW: 2027-06-14 Summer Camp Week 1'], done.counts['NOW: 2027-06-21 Summer Camp Week 2']], [3, 15, 2, 2, 1]);
  const paid = await rows(`select k.first_name, k.last_name, s.name, p.paid_how, p.paid_cents, p.paid_note from gn_spots p join gn_kids k on k.id = p.kid_id join gn_sessions s on s.id = p.session_id
    where s.name in ('No School Day Camp', 'Summer Camp Week 1', 'Summer Camp Week 3') order by k.first_name, (select min(on_day) from gn_session_days d where d.session_id = s.id)`);
  assert.deepEqual(paid.map(row => [row.first_name, row.name, row.paid_how, row.paid_cents, row.paid_note]), [
    ['Avery', 'No School Day Camp', 'gymdesk', 7000, null], ['Avery', 'No School Day Camp', 'gymdesk', null, 'GymDesk shows money was given back. Please check.'], ['Avery', 'Summer Camp Week 1', 'gymdesk', 29900, null],
    ['Avery', 'Summer Camp Week 3', 'gymdesk', null, 'GymDesk has more than one payment for this. Please check.'], ['Blake', 'No School Day Camp', 'not_paid', null, 'No payment was found in GymDesk. Please check.'],
    ['Cameron', 'Summer Camp Week 1', 'gymdesk', null, 'Summer pass for every week, $2456.00 for all of them.'], ['Cameron', 'Summer Camp Week 3', 'gymdesk', null, 'Summer pass for every week, $2456.00 for all of them.']]);
  assert.equal(paid[4].last_name, 'O\'Test');
  for (const table of ['manual_payments', 'imported_payments', 'members', 'leads']) assert.equal((await rows(`select 1 from ${table}`)).length, 0, table);
  // The list asks the desk to fill in what GymDesk does not say.
  const roster = (await ask(front, 'GET', `sessions/${await sessionOn('2027-01-18')}`, {}, NOW)).body;
  assert.deepEqual([roster.session.missing, roster.kids[0].kid.allergies, roster.kids[0].kid.noAllergiesOn, roster.kids[0].kid.parents[0].phone], [{ allergies: 2, pickup: 2, waiver: 2 }, [], null, '(555) 010-0101']);
});

test('a second run changes nothing, and a code from another check is refused', async () => {
  const { code } = await run(bringOverSql(plan()));
  await run(bringOverSql(plan(), code));
  const was = await everything();
  // The same SQL again: nothing is left to do, so it ends quietly.
  const again = await run(bringOverSql(plan(), code));
  assert.deepEqual([again.counts['children added'], again.counts['places added'], again.counts['places already here'], again.counts['dates already here']], [0, 0, 15, 20]);
  assert.equal(await everything(), was);
  const newer = plan(file(...ROWS, book(JAN29, '01/29/2027', 'E1', 'Emery Test')));
  await assert.rejects(run(bringOverSql(newer, code)), /STOP: this is not what the check showed/);
  assert.equal(await everything(), was);
  // Somebody added a child between the check and the save.
  const next = await run(bringOverSql(newer));
  await ask(front, 'POST', `sessions/${await sessionOn('2027-01-18')}/kids`, { key: 'press-between', new: { first: 'Finley', last: 'Test', age: 7, parentName: 'Sam Test', parentPhone: '5550100105' } }, NOW);
  await assert.rejects(run(bringOverSql(newer, next.code)), /Run the check again/);
  assert.equal((await save(newer)).counts['places added'], 1);
  assert.throws(() => bringOverSql(plan(), 'abc'), /check code is 8/);
});

test('a newer file never undoes what staff did, and a child who is gone from it is only marked', async () => {
  await save();
  const jan18 = await sessionOn('2027-01-18'), jan29 = await sessionOn('2027-01-29');
  await ask(front, 'POST', `sessions/${jan18}/spots`, { was: 40, spots: 45 }, NOW);
  const [avery, blake] = (await ask(front, 'GET', `sessions/${jan18}`, {}, NOW)).body.kids;
  assert.equal((await ask(front, 'POST', `spots/${avery.spotId}/remove`, { version: avery.version, reason: 'Family is away' }, NOW)).status, 200);
  assert.equal((await ask(front, 'POST', 'kids', { kidId: blake.kid.kidId, version: blake.kid.version, allergies: 'Milk', parentName: 'Lee Test' }, NOW)).status, 200);
  await ask(lead, 'PATCH', `spots/${blake.spotId}`, { version: blake.version, paidHow: 'gymdesk', paidNote: 'Paid by grandma' }, NOW);
  // Blake has a new phone in GymDesk, and Avery is gone from Jan 29.
  const newer = plan(file(ROWS[0], ROWS[1], ROWS[2].replace('5550100101', '5550100109'), ...ROWS.slice(4)));
  const done = await save(newer);
  assert.deepEqual([done.counts['places staff changed or took off, left alone'], done.counts['places not in this list, to check'], done.counts['NOW: 2027-01-18 No School Day Camp'], done.counts['NOW: 2027-01-29 No School Day Camp']], [2, 1, 1, 1]);
  const kid = (await rows(`select * from gn_kids where first_name = 'Blake'`))[0];
  assert.deepEqual([kid.allergies, kid.parent_name, kid.parent_phone], ['Milk', 'Lee Test', '(555) 010-0101']);
  assert.equal((await rows(`select spots from gn_sessions where id = $1`, [jan18]))[0].spots, 45);
  const [gone] = (await ask(front, 'GET', `sessions/${jan29}`, {}, NOW)).body.kids;
  assert.match(gone.note, /^Not in the newest GymDesk list/);
  const was = await everything();
  await save(newer);
  assert.equal(await everything(), was);
  // Back in the next file: the mark goes away.
  assert.equal((await save()).counts['places updated'], 1);
  assert.equal((await ask(front, 'GET', `sessions/${jan29}`, {}, NOW)).body.kids[0].note, '');
});

test('a child who is a student is linked, only when it is certain', async () => {
  const student = await addStudent({ first: 'Avery', last: 'Sample', gymdeskId: 'A2', medical: 'Peanuts' });
  await addStudent({ first: 'Somebody', last: 'Else', gymdeskId: 'B1' });
  await addStudent({ first: 'Cameron', last: 'Example', parentEmail: 'c1@example.test', plan: null });
  await addStudent({ first: 'Cameron', last: 'Example', plan: null });
  // Checked in to After School before the lists came: it is the same child.
  const here = await ask(front, 'POST', 'visits', { program: 'after_school', memberId: student.memberId }, NOW);
  assert.equal(here.status, 201, JSON.stringify(here.body));
  assert.equal((await save()).counts['children added'], 2);
  const linked = await rows(`select k.first_name, k.member_id is not null as student from gn_kids k order by 1`);
  assert.deepEqual(linked, [{ first_name: 'Avery', student: true }, { first_name: 'Blake', student: false }, { first_name: 'Cameron', student: true }]);
  const { kids } = (await ask(front, 'GET', `sessions/${await sessionOn('2027-01-18')}`, {}, NOW)).body;
  assert.deepEqual([kids[0].kid.kidId, kids[0].kid.allergies], [here.body.kidId, [{ text: 'Peanuts', from: 'student' }]]);
  const was = await everything();
  await save();
  assert.equal(await everything(), was);
});

test('a child typed by hand, or a camp child who is a student now, is one child and is on a list once', async () => {
  await pool.query(`insert into gn_sessions (location_id, kind, name, source) values ('goninjaW', 'no_school_day', 'No School Day Camp', 'crm')`);
  const jan18 = (await rows(`insert into gn_session_days (session_id, on_day) select id, '2027-01-18' from gn_sessions returning session_id as id`))[0].id;
  // The desk typed Avery with the phone that GymDesk has. Blake came from an older list with an allergy, and is a student since.
  const typed = await ask(front, 'POST', `sessions/${jan18}/kids`, { key: 'press-avery-1', new: { first: 'Avery', last: 'Sample', age: 7, parentName: 'Jordan Sample', parentPhone: '5550100101' }, facts: { allergies: 'Peanuts' } }, NOW);
  assert.equal(typed.status, 201, JSON.stringify(typed.body));
  await save(plan(file(ROWS[2])));
  const blake = (await rows(`select id from gn_kids where first_name = 'Blake'`))[0].id;
  await ask(front, 'POST', 'kids', { kidId: blake, version: (await ask(front, 'GET', `sessions/${jan18}`, {}, NOW)).body.kids[1].kid.version, allergies: 'Milk' }, NOW);
  const student = await addStudent({ first: 'Blake', last: 'O\'Test', gymdeskId: 'B1' });
  await ask(front, 'POST', 'visits', { program: 'after_school', memberId: student.memberId }, NOW);
  assert.equal((await rows(`select 1 from gn_kids`)).length, 3);

  const done = await save();
  assert.deepEqual([done.counts['children added'], done.counts['children who were here twice, joined'], done.counts['NOW: 2027-01-18 No School Day Camp'], done.counts['children with the name of another child or student, the page asks staff']], [1, 1, 2, 0]);
  const { kids } = (await ask(front, 'GET', `sessions/${jan18}`, {}, NOW)).body;
  assert.deepEqual(kids.map((row: any) => [row.kid.first, row.kid.memberId, row.kid.allergies[0].text, row.kid.twins.length]), [['Avery', null, 'Peanuts', 0], ['Blake', student.memberId, 'Milk', 0]]);
  const was = await everything();
  await save();
  assert.equal(await everything(), was);
});

test('a student with the same name and nothing else the same is counted, and the page asks', async () => {
  await addStudent({ first: 'Avery', last: 'Sample', gymdeskId: 'Z1', medical: 'Peanuts' });
  const done = await save(plan(file(ROWS[1])));
  assert.equal(done.counts['children with the name of another child or student, the page asks staff'], 1);
  const { kids } = (await ask(front, 'GET', `sessions/${await sessionOn('2027-01-18')}`, {}, NOW)).body;
  assert.deepEqual([kids[0].kid.memberId, kids[0].kid.twins[0].allergies], [null, ['Peanuts']]);
});

test('two children under one GymDesk number stay two, also when a newer file has only one of them', async () => {
  const one = book(JAN18, '01/18/2027', 'F1', 'Avery Sample'), two = book(JAN18, '01/18/2027', 'F1', 'Blake Sample');
  const read = plan(file(one, two));
  assert.deepEqual([read.kids.map(kid => kid.first).sort(), read.spots.length, read.counts.twice, read.problems.filter(row => row.code === 'two_names').length], [['Avery', 'Blake'], 2, 0, 1]);
  await save(plan(file(one)));
  await save(read);
  const names = async () => (await rows(`select first_name from gn_kids order by 1`)).map(row => row.first_name);
  assert.deepEqual(await names(), ['Avery', 'Blake']);
  const done = await save(plan(file(two)));
  assert.deepEqual([await names(), done.counts['places not in this list, to check']], [['Avery', 'Blake'], 1]);
  // A middle name is the same child, and so is a new last name.
  assert.equal(plan(file(one, book(JAN29, '01/29/2027', 'F1', 'Avery Lee Sample'))).kids.length, 1);
  await save(plan(file(book(JAN18, '01/18/2027', 'F1', 'Avery Test'))));
  assert.deepEqual((await rows(`select first_name, last_name from gn_kids order by 1`)).map(row => row.first_name + ' ' + row.last_name), ['Avery Test', 'Blake Sample']);
});

test('a date added by hand is used, and a canceled one gets no children', async () => {
  const made = await ask(owner, 'POST', 'sessions', { key: 'press-by-hand', locationId: 'goninjaW', kind: 'no_school_day', name: 'MLK Day Camp', days: [{ on: '2027-01-18', start: '08:00', end: '16:00' }] }, NOW);
  await ask(front, 'POST', `sessions/${made.body.session.id}/spots`, { was: 40, spots: 1 }, NOW);
  const other = await ask(owner, 'POST', 'sessions', { key: 'press-by-hand-2', locationId: 'goninjaW', kind: 'no_school_day', name: 'Gone', days: [{ on: '2027-01-29' }] }, NOW);
  await ask(owner, 'POST', `sessions/${other.body.session.id}/cancel`, { reason: 'School is open' }, NOW);
  const done = await save();
  assert.deepEqual([done.counts['dates added'], done.counts['places on a canceled date, left out']], [18, 1]);
  const { session } = (await ask(front, 'GET', `sessions/${made.body.session.id}`, {}, NOW)).body;
  assert.deepEqual([session.name, session.spots, session.taken, session.words], ['MLK Day Camp', 1, 2, '2 kids are signed up. Nobody is removed. Sign-up is closed.']);
});

test('a file for the other location, a camp that cannot be read, and a file that is something else all stop', () => {
  assert.throws(() => plan(CSV, null, 'goninjaV'), /not a week of this location/);
  assert.throws(() => plan(file(book('Go Ninja Summer Camp- Week 9', '06/14/2027', 'A1', 'Avery Sample'))), /^Error: Line 2 is a camp or a night with a date that cannot be read/);
  assert.throws(() => plan('a,b\n1,2\n'), /not a GymDesk bookings file/);
  assert.throws(() => plan(HEAD + '\n'), /no rows/);
  assert.throws(() => plan(CSV, null, 'waunakee'), /goninjaW or goninjaV/);
  const night = plan(file(book('Go Ninja Parent Night Out', '02/13/2027', 'A1', 'Avery Sample')));
  assert.deepEqual(night.dates.find(date => date.kind === 'parent_night_out')?.days, [{ on: '2027-02-13', start: '07:45', end: null }]);
  const twins = plan(file(ROWS[1], book(JAN18, '01/18/2027', 'Z9', 'Avery Sample')));
  assert.deepEqual([twins.kids.length, twins.problems.filter(row => row.code === 'same_name').map(row => row.date)], [2, ['2027-01-18']]);
});

test('the tool writes private files outside the code, first the check and then the save', () => {
  const folder = mkdtempSync(join(tmpdir(), 'gn-bring-over-')), root = fileURLToPath(new URL('..', import.meta.url));
  try {
    writeFileSync(join(folder, 'list.csv'), CSV);
    const tool = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(root, 'scripts/gn-bring-over.ts'), '--location', 'goninjaW', '--as-of', AS_OF, ...args], { encoding: 'utf8' });
    const list = ['--csv', join(folder, 'list.csv')], out = join(folder, 'out');
    const first = tool(...list, '--out', out);
    assert.equal(first.status, 0, first.stderr);
    for (const text of names) assert.ok(!(first.stdout + readFileSync(join(out, 'problems.txt'), 'utf8')).includes(text), text);
    assert.match(readFileSync(join(out, 'check.sql'), 'utf8'), /\nrollback;\n$/);
    assert.ok(!existsSync(join(out, 'apply.sql')));
    assert.equal(statSync(join(out, 'check.sql')).mode & 0o777, 0o600);
    assert.equal(tool(...list, '--out', out, '--code', '0123ABCD').status, 0);
    assert.match(readFileSync(join(out, 'apply.sql'), 'utf8'), /'0123ABCD'[\s\S]*\ncommit;\n$/);
    // A new check takes the old apply.sql away.
    assert.equal(tool(...list, '--out', out).status, 0);
    assert.ok(!existsSync(join(out, 'apply.sql')));
    for (const [args, words] of [[[...list, '--out', join(root, 'out')], /inside a git repository/], [['--out', out], /Missing --csv/], [[...list, '--dates-only', '--out', out], /does not read a file/], [[...list, '--out', out, '--code', 'x'], /check code/]] as const) {
      const bad = tool(...args);
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, words);
    }
    assert.match(tool('--dates-only', '--check-only').stdout, /Only the dates are made[\s\S]*Dates: 20/);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('GymDesk has a new first name under one number: both entries stay, it is counted, and the page asks', async () => {
  await save(plan(file(book(JAN18, '01/18/2027', 'A1', 'Avrey Sample'), book(JAN18, '01/18/2027', 'B1', 'Blake Test')), null));
  const [old] = await rows(`select id from gn_kids where first_name = 'Avrey'`);
  await pool.query(`update gn_kids set allergies = 'Peanuts', staff_changed_at = now() where id = $1`, [old.id]);
  const line = 'children with a new name under an old GymDesk number, the page asks staff';
  const newer = plan(file(book(JAN18, '01/18/2027', 'A1', 'Avery Sample'), book(JAN18, '01/18/2027', 'B1', 'Blake Test'), book(JAN29, '01/29/2027', 'B1', 'Casey Test')), null);
  const done = await save(newer);
  // Casey is a second child under Blake's number. Blake is still in the file, so nobody is asked.
  assert.deepEqual([done.counts['children added'], done.counts[line], done.counts['places not in this list, to check']], [2, 1, 1]);
  const roster = async () => (await ask(front, 'GET', `sessions/${await sessionOn('2027-01-18')}`, {}, NOW)).body;
  const { kids } = await roster();
  assert.deepEqual(kids.map((row: any) => [row.kid.first, row.kid.twins.map((twin: any) => [twin.first, twin.renamed, twin.allergies])]), [['Avery', [['Avrey', true, ['Peanuts']]]], ['Avrey', [['Avery', true, []]]], ['Blake', []]]);
  // The same file again asks once, and after "Yes" nothing is left to ask.
  assert.equal((await save(newer)).counts[line], 0);
  const joined = await ask(front, 'POST', 'kids/same', { one: { kidId: kids[0].kid.kidId }, other: { kidId: kids[1].kid.kidId }, same: true });
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  const after = (await roster()).kids;
  assert.deepEqual([after.length, after[0].kid.allergies[0].text, after[0].kid.twins, after[0].note || ''], [2, 'Peanuts', [], '']);
  const third = await save(newer);
  assert.deepEqual([third.counts['children added'], third.counts[line], (await rows(`select 1 from gn_kids where joined_to is null`)).length], [0, 0, 3]);
});

test('a student is linked with an accent or a middle name when the number or the email says so, and asked about when nothing does', async () => {
  const byEmail = await addStudent({ first: 'Zoë', last: 'Van Dyke', parentEmail: 'z1@example.test' });
  const byNumber = await addStudent({ first: 'Avery Rose', gymdeskId: 'A1', parentEmail: 'other@example.test' });
  await addStudent({ first: 'Blake Lee', parentEmail: 'b1@example.test' });
  const done = await save(plan(file(book(JAN18, '01/18/2027', 'Z1', 'Zoe Vandyke'), book(JAN18, '01/18/2027', 'A1', 'Avery Sample'), book(JAN18, '01/18/2027', 'B1', 'Blake Sample')), null));
  assert.deepEqual([done.counts['children linked to a student'], done.counts['children with the name of another child or student, the page asks staff']], [2, 1]);
  assert.deepEqual((await rows(`select first_name, member_id from gn_kids order by first_name`)).map(row => row.member_id), [byNumber.memberId, null, byEmail.memberId]);
  const roster = (await ask(front, 'GET', `sessions/${await sessionOn('2027-01-18')}`, {}, NOW)).body;
  assert.deepEqual(roster.kids.find((row: any) => row.kid.first === 'Blake').kid.twins.map((twin: any) => twin.first), ['Blake Lee']);
});

test('two children with one number and one first name stay two: Mary Ann and Mary Beth, and two last names', async () => {
  for (const [a, b] of [['Mary Ann Sample', 'Mary Beth Sample'], ['Avery Sample', 'Avery Fern']]) {
    await clearGn();
    const one = book(JAN18, '01/18/2027', 'F1', a), two = book(JAN18, '01/18/2027', 'F1', b);
    const names = async () => (await rows(`select btrim(concat_ws(' ', first_name, last_name)) as n from gn_kids where joined_to is null order by 1`)).map(row => row.n);
    const both = [a, b].sort(), onCamp = async () => (await rows(`select 1 from gn_spots where status = 'on'`)).length;
    const first = await save(plan(file(one, two)));
    assert.deepEqual([first.counts['children added'], first.counts['places added'], await names(), await onCamp()], [2, 2, both, 2], a);
    const again = await save(plan(file(two, one)));
    assert.deepEqual([again.counts['children who were here twice, joined'], again.counts['children updated'], await names(), await onCamp()], [0, 0, both, 2], a);
    // A newer file with one of them does not swallow the other.
    await save(plan(file(two)));
    assert.deepEqual(await names(), both, a);
  }
  // Mary Beth comes in a newer file without Mary Ann: only a middle name is another one, so the page asks.
  await clearGn();
  await save(plan(file(book(JAN18, '01/18/2027', 'F1', 'Mary Ann Sample'))));
  const done = await save(plan(file(book(JAN18, '01/18/2027', 'F1', 'Mary Beth Sample'))));
  assert.deepEqual([done.counts['children added'], done.counts['children with a new name under an old GymDesk number, the page asks staff']], [1, 1]);
});

test('Mary Ann and Mary Beth are not both linked to the student Mary', async () => {
  await addStudent({ first: 'Mary', gymdeskId: 'F1' });
  const done = await save(plan(file(book(JAN18, '01/18/2027', 'F1', 'Mary Ann Sample'), book(JAN18, '01/18/2027', 'F1', 'Mary Beth Sample'))));
  assert.deepEqual([done.counts['children added'], done.counts['children linked to a student'], done.counts['children with the name of another child or student, the page asks staff']], [2, 0, 2]);
});

test('a student who left is counted too, because the page warns about that allergy', async () => {
  const { memberId } = await addStudent({ first: 'Avery', last: 'Sample', gymdeskId: 'Z1', medical: 'Peanuts' });
  await pool.query(`update members set status = 'cancelled' where id = $1`, [memberId]);
  const done = await save(plan(file(ROWS[1])));
  assert.equal(done.counts['children with the name of another child or student, the page asks staff'], 1);
});

const NEW_NAME = 'children with a new name under an old GymDesk number, the page asks staff', JOINED = 'children who were here twice, joined';
const kidNames = async () => (await rows(`select btrim(concat_ws(' ', first_name, last_name)) as n from gn_kids where joined_to is null order by 1`)).map(row => row.n);

test('a child with two GymDesk numbers stays one child when the first booking is over and the list is loaded again', async () => {
  const list = file(book(JAN18, '01/18/2027', 'F1', 'Avery Sample', 'one@example.test'), book(JAN29, '01/29/2027', 'F2', 'Avery Sample', 'one@example.test'));
  await save(plan(list));
  assert.deepEqual(await kidNames(), ['Avery Sample']);
  const later = await save(planBringOver({ locationId: 'goninjaW', csv: list, payments: PAYMENTS, asOf: '2027-01-20' }));
  assert.deepEqual([await kidNames(), later.counts['children added'], later.counts['places already here'], later.counts['places not in this list, to check'], later.counts['NOW: 2027-01-29 No School Day Camp']], [['Avery Sample'], 0, 1, 0, 1]);
  // Also when the second number is only seen in a later file.
  await clearGn();
  await save(plan(file(book(JAN18, '01/18/2027', 'F1', 'Avery Sample', 'one@example.test'))));
  await save(plan(list));
  const was = await everything();
  await save(plan(list));
  assert.equal(await everything(), was);
  await save(plan(file(book(JAN29, '01/29/2027', 'F2', 'Avery Sample', ''))));
  assert.deepEqual(await kidNames(), ['Avery Sample']);
});

test('a new last name that could be either of two children joins nobody, and the page asks about both', async () => {
  for (const [a, b, now] of [['Mary Ann Sample', 'Mary Beth Sample', 'Mary Ann Fern'], ['Avery Sample', 'Avery Fern', 'Avery Stone']]) {
    await clearGn();
    await save(plan(file(book(JAN18, '01/18/2027', 'F1', a), book(JAN18, '01/18/2027', 'F1', b))));
    await pool.query(`update gn_kids set allergies = 'Peanuts', staff_changed_at = now() where btrim(concat_ws(' ', first_name, last_name)) = $1`, [b]);
    const newer = plan(file(book(JAN18, '01/18/2027', 'F1', now))), done = await save(newer);
    assert.deepEqual([await kidNames(), done.counts[JOINED], done.counts['children added'], done.counts[NEW_NAME], done.counts['NOW: 2027-01-18 No School Day Camp']], [[a, b, now].sort(), 0, 1, 1, 3], now);
    const { kids } = (await ask(front, 'GET', `sessions/${await sessionOn('2027-01-18')}`, {}, NOW)).body;
    const [mine] = kids.filter((row: any) => `${row.kid.first} ${row.kid.last}` === now);
    assert.deepEqual([mine.kid.allergies, mine.kid.twins.map((twin: any) => [`${twin.first} ${twin.last}`, twin.renamed]).sort()], [[], [[a, true], [b, true]].sort()]);
    const was = await everything();
    await save(newer);
    assert.equal(await everything(), was);
  }
  // Only one of the two lines fits: a middle name was left out.
  await clearGn();
  await save(plan(file(book(JAN18, '01/18/2027', 'F1', 'Avery Rose Sample'), book(JAN18, '01/18/2027', 'F1', 'Avery Fern'))));
  assert.equal((await save(plan(file(book(JAN18, '01/18/2027', 'F1', 'Avery Sample'))))).counts['children added'], 0);
  assert.deepEqual(await kidNames(), ['Avery Fern', 'Avery Sample']);
});

test('three names under one number: a short name that fits two children stays apart, in any order of the rows', () => {
  const day = (id: string, name: string, email?: string) => book(JAN18, '01/18/2027', id, name, email);
  const [mary, ann, beth] = [day('F1', 'Mary Sample'), day('F1', 'Mary Ann Sample'), day('F1', 'Mary Beth Sample')];
  const orders = (list: string[]): string[][] => (list.length < 2 ? [list] : list.flatMap((one, i) => orders(list.filter((_, at) => at !== i)).map(rest => [one, ...rest])));
  for (const list of orders([mary, ann, beth])) {
    const read = plan(file(...list));
    assert.deepEqual([read.kids.length, read.spots.length, read.problems.filter(row => row.code === 'two_names').length], [3, 3, 2]);
  }
  // Without the third one, the short name is that child.
  for (const list of orders([mary, ann])) assert.equal(plan(file(...list)).kids.length, 1);
  // No email, and two children with that name: not guessed, in any order. With one of them it is that child.
  const [a, b, none] = [day('G1', 'Avery Sample', 'one@example.test'), day('G2', 'Avery Sample', 'two@example.test'), day('G3', 'Avery Sample', '')];
  for (const list of orders([a, b, none])) assert.deepEqual([plan(file(...list)).kids.length, plan(file(...list)).problems.filter(row => row.code === 'same_name').length], [3, 2]);
  for (const list of orders([a, none, day('G4', 'Avery Sample', '')])) assert.equal(plan(file(...list)).kids.length, 1);
  // A pass without a number or an email is one child on every week.
  assert.deepEqual([plan(file(a, b, book(PASS, '06/14/2027', '', 'Avery Sample', ''))).kids.length], [3]);
});

test('a child who was carried over to a Movement Academy class is never "not in this list": this file has no classes', async () => {
  const id = (await rows(`insert into gn_sessions (location_id, kind, name, spots, price_cents, min_age, max_age) values ('goninjaW', 'movement_academy', 'Ages 5-6', 10, 13900, 5, 6) returning id`))[0].id;
  for (let i = 0; i < 8; i += 1) await rows(`insert into gn_session_days (session_id, on_day, start_time, end_time) values ('${id}', date '2027-01-11' + ${i * 7}, '18:00', '18:30')`);
  const kid = (await rows(`insert into gn_kids (location_id, first_name, last_name, parent_name, parent_phone, source) values ('goninjaW', 'Quinn', 'Example', 'Dana Example', '608-555-0150', 'gymdesk') returning id`))[0].id;
  await rows(`insert into gn_spots (session_id, kid_id, paid_how, paid_cents, paid_note, source, created_by) values ('${id}', '${kid}', 'gymdesk', 13900, 'Paid in GymDesk', 'gymdesk', 'carry-over')`);
  await save(plan(file(ROWS[1], ROWS[2])));
  // A camp place that is in an older file and not in this one is still asked about. The class is left alone.
  const done = await save(plan(file(ROWS[1])));
  assert.equal(done.counts['places not in this list, to check'], 1);
  assert.deepEqual(await rows(`select p.status, p.note, p.paid_how from gn_spots p where p.session_id = '${id}'`), [{ status: 'on', note: null, paid_how: 'gymdesk' }]);
});
