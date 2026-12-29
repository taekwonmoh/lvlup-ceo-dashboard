/** Bringing GymDesk's first class bookings in, twice, and then the big importer after it. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { firstClassKit, type Kit } from './first-class-kit.ts';
import { applyRegistrationsImport, loadContext, parseRosterCsv, parseScheduleCsv, planRegistrations, readBookingsCsv, registrationRef } from '../src/registrations-import.ts';
import { chicagoToday } from '../src/dates.ts';
import { previewGymdesk, saveGymdesk } from '../src/first-class-gymdesk.ts';

let kit: Kit; let desk: string;
const staff = { role: 'staff', platformRole: 'front_desk', email: 'desk@example.test', locationIds: ['verona'], familyIds: [], memberId: null } as never;
before(async () => { kit = await firstClassKit('crm_fc_gymdesk'); desk = kit.login('front_desk'); });
beforeEach(async () => { await kit.wipe(); await kit.pool.query(`delete from external_ids where system = 'gymdesk'`); });
after(() => kit.pool.end());

const HEAD = 'School,Session,Date,Time,Instructor,Member ID,Lead ID,Booked On,Checked In,Source,Status,Type';
const LEADS = 'ID,First Name,Last Name,Phone,Email,Status,Created,Guardian First Name,Guardian Last Name,Age';
const on = (days: number) => { const d = new Date(`${chicagoToday()}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
const us = (iso: string) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8))}/${iso.slice(0, 4)}`;
const row = (person: string, day: string, over: { session?: string; time?: string; status?: string; school?: string; member?: string } = {}) =>
  [over.school || 'LVLUP Verona', over.session || '1st Class - Tigers', us(day), over.time || '4:30 PM', 'Coach A', over.member || '', over.member ? '' : person, '12/1/2026 9:00am', 'No', 'Website', over.status || 'Booked', over.member ? 'Member' : 'Lead'].join(',');
const lead = (id: string, first: string, phone = '(608) 555-0101', email = `${id}@example.test`, age = '6') => [id, first, 'Sample', phone, email, 'Active', '2026-12-01', 'Casey', 'Sample', age].join(',');
async function klass(day: string, clock = '16:30', capacity = 2, title = '1st Class - Tigers') {
  const at = (await kit.one(`select (($1::date + $2::time) at time zone 'America/Chicago') as at`, [day, clock])).at as Date;
  return kit.klass({ at, capacity, title });
}
const send = (step: string, bookings: string, leads = '', locationId = 'verona', token = desk) => kit.api('POST', '/v1/first-classes/gymdesk/' + step, { locationId, bookings, leads }, token);

test('the preview says what saving does, saving adds it once, and nobody is messaged or asked to call', async () => {
  const day = on(5);
  const full = await klass(day);
  const bookings = [HEAD, row('p1', day), row('p2', day), row('p3', day), row('m1', day, { session: 'Tigers All Belts', member: 'm1' }), row('p4', on(-3)), row('p5', day, { school: 'LVLUP Waunakee' }), row('p6', day, { session: 'Trial Class - New', time: '6:00 PM' })].join('\n');
  const leads = [LEADS, lead('p1', 'Ava'), lead('p2', 'Ben', '', 'p2@example.test'), lead('p3', 'Cy')].join('\n');
  const seen = (await send('preview', bookings, leads)).json;
  assert.deepEqual([seen.add, seen.here, seen.noClass, seen.noPhone], [3, 0, 0, 1], JSON.stringify(seen));
  assert.equal(seen.noName, 1, 'a class we do not have, and no name to call');
  assert.deepEqual([seen.ignored.otherClasses, seen.ignored.past, seen.ignored.otherSchool], [1, 1, 1]);
  assert.equal(seen.rows.filter((item: any) => item.overFull).length, 1, 'GymDesk took three into two spots');
  assert.equal(await kit.count(`leads`), 0);
  const saved = await send('save', bookings, leads);
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.json.add, 3);
  assert.equal(await kit.count(`bookings where session_id = $1 and status = 'booked' and source = 'gymdesk_import'`, [full]), 3);
  const again = (await send('save', bookings, leads)).json;
  assert.deepEqual([again.add, again.here], [0, 3]);
  assert.equal(await kit.count(`leads`), 3);
  assert.equal(await kit.count(`leads where pipeline_status = 'trial_booked' and trial_on = $1::date`, [day]), 3);
  assert.equal(await kit.count(`outbound_message_log`), 0);
  assert.deepEqual((await kit.api('GET', '/v1/first-classes/desk?locationId=verona', undefined, desk)).json.tasks, []);
  assert.equal((await kit.api('GET', '/v1/public/first-classes?school=verona')).json.classes.length, 0, 'the class is full for the website');
  assert.ok((await kit.one(`select gymdesk_checked_at from first_class_settings where location_id = 'verona'`)).gymdesk_checked_at);
});

test('a child who already booked here is matched, not doubled', async () => {
  const day = on(6); const id = await klass(day);
  await kit.book([{ first: 'Ava', last: 'Sample', classId: id }], { parent: { phone: '6085550101', email: 'p1@example.test' } });
  const files: [string, string] = [[HEAD, row('p1', day)].join('\n'), [LEADS, lead('p1', 'Ava')].join('\n')];
  assert.equal((await send('preview', ...files)).json.here, 1);
  await send('save', ...files);
  assert.equal(await kit.count(`bookings`), 1);
  assert.equal(await kit.count(`leads`), 1);
});

test('canceled in GymDesk cancels here, unless staff changed ours', async () => {
  const day = on(7); await klass(day, '16:30', 5);
  const leads = [LEADS, lead('p1', 'Ava'), lead('p2', 'Ben', '6085550102')].join('\n');
  await send('save', [HEAD, row('p1', day), row('p2', day)].join('\n'), leads);
  await kit.pool.query(`update bookings set desk_edited_at = now() where lead_id = (select id from leads where first_name = 'Ben')`);
  await send('save', [HEAD, row('p1', day, { status: 'Canceled' }), row('p2', day, { status: 'Canceled' })].join('\n'), leads);
  const rows = (await kit.pool.query(`select l.first_name, b.status, l.pipeline_status from bookings b join leads l on l.id = b.lead_id order by 1`)).rows;
  assert.deepEqual(rows, [{ first_name: 'Ava', status: 'cancelled', pipeline_status: 'new' }, { first_name: 'Ben', status: 'booked', pipeline_status: 'trial_booked' }]);
});

test('canceled and booked again in GymDesk is booked, in one file or over three, and never twice', async () => {
  const day = on(7); await klass(day, '16:30', 5);
  const leads = [LEADS, lead('p1', 'Ava')].join('\n');
  const file = (...rows: string[]) => [HEAD, ...rows].join('\n');
  const off = row('p1', day, { status: 'Canceled' });
  assert.equal((await send('save', file(off, row('p1', day)), leads)).json.add, 1);
  assert.equal((await send('save', file(off), leads)).json.cancel, 1);
  const seen = (await send('preview', file(off, row('p1', day)), leads)).json;
  assert.deepEqual([seen.add, seen.here], [1, 0]);
  await send('save', file(row('p1', day)), leads);
  assert.equal(await kit.count(`bookings`), 1, 'the same row is back');
  assert.equal(await kit.count(`bookings where status = 'booked'`), 1);
  assert.equal(await kit.count(`leads where pipeline_status = 'trial_booked'`), 1);
  // Staff took them off here. GymDesk still has them, and that is said, not undone.
  const { id } = await kit.one(`select id from bookings`);
  await kit.api('POST', `/v1/first-classes/${id}/cancel`, {}, desk);
  const ours = (await send('save', file(row('p1', day)), leads)).json;
  assert.deepEqual([ours.add, ours.here, ours.canceledHere], [0, 0, 1]);
  assert.equal(await kit.count(`bookings where status = 'booked'`), 0);
});

test('a closed lead with a class in GymDesk is open again, and one closed as not real is named', async () => {
  const day = on(6); await klass(day, '16:30', 5);
  const files: [string, string] = [[HEAD, row('p1', day)].join('\n'), [LEADS, lead('p1', 'Ava')].join('\n')];
  await send('save', ...files);
  await kit.pool.query(`delete from bookings`);
  await kit.pool.query(`update leads set pipeline_status = 'lost', trial_on = null`);
  assert.equal((await send('preview', ...files)).json.rows[0].closed, 'closed');
  await send('save', ...files);
  assert.deepEqual(await kit.one(`select pipeline_status, trial_on is not null as day from leads`), { pipeline_status: 'trial_booked', day: true });
  const { id } = await kit.one(`select id from bookings`);
  await kit.api('POST', `/v1/first-classes/${id}/not-real`, {}, desk);
  await kit.pool.query(`update bookings set desk_edited_at = null, gymdesk_ref = null`);
  assert.equal((await send('preview', ...files)).json.rows[0].closed, 'not_real');
});

test('only a running membership is skipped. Anybody else who had one is named for staff', async () => {
  const day = on(6); await klass(day, '16:30', 9);
  const seen: Record<string, any> = {};
  for (const status of ['active', 'hold', 'cancelled', 'trial']) {
    await kit.pool.query(
      `with p as (insert into plans (location_id, name, program, amount_cents, interval) values ('verona', $1, 'tigers', 1000, 'monthly') returning id), f as (insert into families (display_name) values ('Sample') returning id), m as (insert into members (family_id, first_name, last_name, location_id) select id, 'Ava', 'Sample', 'verona' from f returning id, family_id),
        x as (insert into external_ids (system, entity_type, entity_id, value) select 'gymdesk', 'member', id, $1 from m),
        ms as (insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on) select family_id, 'verona', (select id from p), $2, current_date, current_date from m returning id)
       insert into membership_members (membership_id, member_id) select ms.id, m.id from ms, m`, ['m-' + status, status]);
    seen[status] = (await send('preview', [HEAD, row('', day, { member: 'm-' + status })].join('\n'), [LEADS, lead('m-' + status, 'Ava')].join('\n'))).json;
  }
  assert.deepEqual([seen.active.ignored.members, seen.hold.ignored.members, seen.cancelled.ignored.members, seen.trial.ignored.members], [1, 1, 0, 0]);
  for (const status of ['cancelled', 'trial']) assert.deepEqual([seen[status].wasMember, seen[status].rows[0].action, seen[status].rows[0].name], [1, 'was_member', 'Ava Sample']);
});

test('a booking at an old time goes on the new class that fits, once, and the desk calls', async () => {
  const day = on(9);
  const old = await klass(day, '16:00', 5);
  await kit.pool.query(`update class_sessions set status = 'cancelled' where id = $1`, [old]);
  const at = async (clock: string, over: object) => kit.klass({ at: (await kit.one(`select (($1::date + $2::time) at time zone 'America/Chicago') as at`, [day, clock])).at, capacity: 2, ...over });
  const mini = await at('16:15', { program: 'mini_tigers', ageMin: 3, ageMax: 4 });
  const tigers = await at('16:50', { program: 'tigers', ageMin: 4, ageMax: 7 });
  const older = await at('17:25', { program: 'beginners', ageMin: 8, ageMax: null });
  const file = [HEAD, row('p1', day, { time: '4:00 PM' }), row('p2', day, { time: '4:00 PM' }), row('p3', day, { time: '4:00 PM' }), row('p4', day, { time: '4:00 PM', session: '1st Class : Ages 8 - Adult' }), row('p5', on(10), { time: '4:00 PM' }), row('p6', day, { time: '4:00 PM', session: 'First Class: Mini-Tigers (ages 3-4)' })].join('\n');
  const leads = [LEADS, lead('p1', 'Ava'), lead('p2', 'Ben', '6085550102'), lead('p3', 'Cy', '6085550103'), lead('p4', 'Dee', '6085550104', 'p4@example.test', '11'), lead('p5', 'Eli', '6085550105'), lead('p6', 'Fay', '6085550106', 'p6@example.test', '')].join('\n');
  const seen = (await send('preview', file, leads)).json;
  assert.deepEqual([seen.add, seen.newTime, seen.noClass], [4, 4, 2], JSON.stringify(seen.rows));
  assert.match(seen.rows.find((item: any) => item.name === 'Ava Sample').oldWhen, /4:00 PM/);
  await send('save', file, leads);
  const where = async () => Object.fromEntries((await kit.pool.query(`select l.first_name as name, b.session_id as id from bookings b join leads l on l.id = b.lead_id where b.status = 'booked'`)).rows.map(item => [item.name, item.id]));
  assert.deepEqual(await where(), { Ava: tigers, Ben: tigers, Dee: older, Fay: mini }, 'the third Tiger does not fit, and Eli has no class that day');
  const kinds = (await tasks()).map((task: any) => [task.kind, task.people[0].first]).sort((a: string[], b: string[]) => a.join().localeCompare(b.join()));
  assert.deepEqual(kinds, [['ask', 'Cy'], ['ask', 'Eli'], ['school_moved', 'Ava'], ['school_moved', 'Ben'], ['school_moved', 'Dee'], ['school_moved', 'Fay']]);
  // Twice more, in one press and in two at once.
  const again = (await send('preview', file, leads)).json;
  assert.deepEqual([again.add, again.here, again.asked, again.noClass], [0, 4, 2, 0]);
  await Promise.all([send('save', file, leads), send('save', file, leads)]);
  assert.deepEqual([await kit.count('bookings'), await kit.count('leads'), await kit.count(`first_class_requests`)], [4, 6, 2]);
  // The desk moves one and closes one call. The next paste leaves both alone.
  const ava = (await kit.one(`select b.id from bookings b join leads l on l.id = b.lead_id where l.first_name = 'Ava'`)).id;
  const next = await at('17:45', { program: 'tigers', ageMin: 4, ageMax: 7 });
  assert.equal((await kit.api('POST', `/v1/first-classes/${ava}/move`, { classId: next }, desk)).status, 200);
  await kit.pool.query(`update first_class_requests set handled_at = now()`);
  const third = (await send('save', file, leads)).json;
  assert.deepEqual([third.add, third.asked], [0, 2]);
  assert.equal((await where()).Ava, next);
  assert.equal(await kit.count('outbound_message_log'), 0);
  // Canceled in GymDesk: gone here too, unless the desk changed it.
  const gone = (await send('save', file.replaceAll(',Booked,', ',Canceled,'), leads)).json;
  assert.equal(gone.cancel, 3);
  assert.deepEqual(Object.keys(await where()), ['Ava']);
});

test('a family booked on an old class that was canceled here goes on the new one, and one the desk already helped is left alone', async () => {
  const day = on(9);
  const old = await klass(day, '16:00', 5);
  const file = [HEAD, row('p1', day, { time: '4:00 PM' }), row('p2', day, { time: '4:00 PM' })].join('\n');
  const leads = [LEADS, lead('p1', 'Ava'), lead('p2', 'Ben', '6085550102')].join('\n');
  await send('save', file, leads);
  await kit.pool.query(`update bookings set status = 'cancelled', cancelled_with_class = 'booked' where session_id = $1`, [old]);
  await kit.pool.query(`update class_sessions set status = 'cancelled' where id = $1`, [old]);
  const other = await klass(on(12), '16:50', 5);
  const ben = (await kit.one(`select id from leads where first_name = 'Ben'`)).id;
  assert.equal((await kit.api('POST', '/v1/first-classes/book', { leadId: ben, classId: other }, desk)).status, 200);
  const fits = await klass(day, '16:50', 5);
  const saved = (await send('save', file, leads)).json;
  assert.deepEqual([saved.add, saved.here], [1, 1], JSON.stringify(saved.rows));
  const rows = (await kit.pool.query(`select l.first_name as name, b.session_id as id from bookings b join leads l on l.id = b.lead_id where b.status = 'booked' order by 1`)).rows;
  assert.deepEqual(rows, [{ name: 'Ava', id: fits }, { name: 'Ben', id: other }]);
});

test('a first class that already started today is over: nobody is moved, asked about, or canceled, in a first file or a second one', async () => {
  const day = on(9);
  const at = async (clock: string) => (await kit.one(`select (($1::date + $2::time) at time zone 'America/Chicago') as at`, [day, clock])).at as Date;
  const paste = async (clock: string, bookings: string[], step = saveGymdesk) => step(kit.pool as never, staff, { locationId: 'verona', bookings: [HEAD, ...bookings].join('\n'), leads: [LEADS, lead('p1', 'Ava'), lead('p2', 'Ben', '6085550102')].join('\n') }, await at(clock)) as Promise<any>;
  const early = await klass(day, '16:15', 2); const late = await klass(day, '17:45', 2);
  const mine = row('p1', day, { time: '4:15 PM' });
  // p2 has a GymDesk time that has passed, and that we never had.
  const files = [mine, row('p2', day, { time: '4:20 PM' })];
  for (const step of [previewGymdesk, saveGymdesk]) {
    const got = await paste('17:00', files, step);
    assert.deepEqual([got.add, got.noClass, got.ignored.past], [0, 0, 2], JSON.stringify(got.rows));
  }
  assert.deepEqual([await kit.count('bookings'), await kit.count('leads'), await kit.count('first_class_requests')], [0, 0, 0]);
  // Brought in at noon, and the class has started since.
  assert.equal((await paste('12:00', [mine])).add, 1);
  for (const status of ['Booked', 'Canceled']) {
    const got = await paste('17:00', [row('p1', day, { time: '4:15 PM', status })]);
    assert.deepEqual([got.add, got.cancel, got.noClass, got.ignored.past], [0, 0, 0, 1], JSON.stringify(got.rows));
  }
  // The desk moved them to an earlier class, and that one started. GymDesk still says 5:45.
  assert.deepEqual(await kit.one(`select status, session_id = $1 as same, call_reason from bookings`, [early]), { status: 'booked', same: true, call_reason: null });
  await kit.pool.query(`truncate bookings cascade`);
  assert.equal((await paste('12:00', [row('p1', day, { time: '5:45 PM' })])).add, 1);
  await kit.pool.query(`update bookings set session_id = $1`, [early]);
  const got = await paste('17:00', [row('p1', day, { time: '5:45 PM' })]);
  assert.deepEqual([got.add, got.here, got.ignored.past], [0, 0, 1]);
  assert.equal(await kit.count(`bookings where session_id = $1`, [late]), 0);
  assert.deepEqual((await tasks()).map((task: any) => task.kind), []);
});

async function importer(schedule: string[], people: string[], leads: string[]) {
  const text = ['id,title,date,start,duration_min,capacity,cost,cost_apply,pricing_settings,parent_id,cancelled', ...schedule].join('\n');
  const school = { locationId: 'verona', schedule: parseScheduleCsv(text, 'verona'), bookings: readBookingsCsv([HEAD, ...people].join('\n'), 'verona').rows, bookingRejected: 0, payments: [], roster: parseRosterCsv([LEADS, ...leads].join('\n'), 'verona', 'lead') } as never;
  const context = await loadContext(kit.pool as never, [school] as never);
  return applyRegistrationsImport(kit.pool as never, planRegistrations({ batch: 'b' + Math.random(), asOf: chicagoToday(), schools: [school], overrides: new Map(), testPasses: [], context, campPass: 'single' } as never));
}
const tasks = async () => (await kit.api('GET', '/v1/first-classes/desk?locationId=verona', undefined, desk)).json.tasks;

test('the importer brings a class at a new time: the families move with it and the desk calls them', async () => {
  const day = on(8);
  await importer([`s1,1st Class - Tigers,${day},16:30,45,5,0,members,"[]",sch1,`], [row('p1', day)], [lead('p1', 'Ava')]);
  const id = (await kit.one(`select id from class_sessions`)).id;
  await kit.book([{ first: 'Web', classId: id }]);
  await importer([`s1,1st Class - Tigers,${day},17:30,45,5,0,members,"[]",sch1,`], [row('p1', day, { time: '5:30 PM' })], [lead('p1', 'Ava')]);
  assert.equal(await kit.count(`class_sessions`), 1, 'the class moved. A second one was not added');
  assert.equal(await kit.count(`bookings`), 2);
  assert.equal(await kit.count(`bookings where status = 'booked' and session_id = $1`, [id]), 2);
  assert.deepEqual((await tasks()).map((task: any) => [task.kind, task.people[0].when.slice(-7)]), [['school_moved', '5:30 PM'], ['school_moved', '5:30 PM']]);
});

test('the importer brings a canceled class: its families are on the call list, and back when it is back', async () => {
  const day = on(8);
  const line = (status: string) => [`s1,1st Class - Tigers,${day},16:30,45,5,0,members,"[]",sch1,${status}`];
  await importer(line(''), [row('p1', day)], [lead('p1', 'Ava')]);
  await kit.book([{ first: 'Web', classId: (await kit.one(`select id from class_sessions`)).id }]);
  await importer(line('1'), [row('p1', day)], [lead('p1', 'Ava')]);
  assert.equal((await kit.one(`select status from class_sessions`)).status, 'cancelled');
  assert.equal(await kit.count(`bookings where status = 'cancelled' and cancelled_with_class = 'booked'`), 2);
  assert.equal(await kit.count(`leads where pipeline_status = 'new' and trial_on is null`), 2);
  assert.deepEqual((await tasks()).map((task: any) => task.kind), ['school_canceled', 'school_canceled']);
  await importer(line(''), [row('p1', day)], [lead('p1', 'Ava')]);
  assert.equal(await kit.count(`bookings where status = 'booked'`), 2);
  assert.equal(await kit.count(`leads where pipeline_status = 'trial_booked'`), 2);
});

test('the importer opens a closed lead who has a class coming', async () => {
  const day = on(8);
  await kit.pool.query(`with l as (insert into leads (location_id, guardian_name, child_name, first_name, source, pipeline_status) values ('verona', 'Casey Sample', 'Ava Sample', 'Ava', 'x', 'lost') returning id)
    insert into external_ids (system, entity_type, entity_id, value) select 'gymdesk', 'lead', id, 'reglead:verona:p1' from l`);
  await importer([`s1,1st Class - Tigers,${day},16:30,45,5,0,members,"[]",sch1,`], [row('p1', day)], [lead('p1', 'Ava')]);
  assert.deepEqual((await kit.pool.query(`select pipeline_status from leads`)).rows, [{ pipeline_status: 'trial_booked' }]);
});

test('the importer brings a class that started earlier today: its lead has a first class, so it is not left at New', async () => {
  const day = on(0);
  await importer([`s1,1st Class - Tigers,${day},00:01,45,5,0,members,"[]",sch1,`], [row('p1', day, { time: '12:01 AM' })], [lead('p1', 'Ava')]);
  // In the first minute after midnight the class has not started, and this is the test above.
  if (!(await kit.one(`select starts_at < now() as started from class_sessions`)).started) return;
  assert.equal(await kit.count(`bookings where kind = 'trial' and status = 'booked'`), 1);
  assert.deepEqual((await kit.pool.query(`select pipeline_status, trial_on::text as day from leads`)).rows, [{ pipeline_status: 'trial_booked', day }]);
});

test('the big importer afterwards changes nothing it should not, and new classes follow the title', async () => {
  const day = on(8);
  const schedule = ['id,title,date,start,duration_min,capacity,cost,cost_apply,pricing_settings,parent_id',
    `s1,1st Class - Tigers,${day},16:30,45,2,0,members,"[]",sch1`, `s2,Tigers All Belts,${day},17:15,45,20,0,members,"[]",sch2`].join('\n');
  const bookings = [HEAD, row('p1', day)].join('\n');
  const leads = [LEADS, lead('p1', 'Ava')].join('\n');
  const run = async (batch: string) => {
    const school = { locationId: 'verona', schedule: parseScheduleCsv(schedule, 'verona'), bookings: readBookingsCsv(bookings, 'verona').rows, bookingRejected: 0, payments: [], roster: parseRosterCsv(leads, 'verona', 'lead') } as never;
    const context = await loadContext(kit.pool as never, [school] as never);
    return applyRegistrationsImport(kit.pool as never, planRegistrations({ batch, asOf: chicagoToday(), schools: [school], overrides: new Map(), testPasses: [], context, campPass: 'single' } as never));
  };
  await run('one');
  const marks = (await kit.pool.query(`select title, trial_open, trial_program, age_min, age_max from class_sessions order by title`)).rows;
  assert.deepEqual(marks, [
    { title: '1st Class - Tigers', trial_open: true, trial_program: 'tigers', age_min: 5, age_max: 7 }, { title: 'Tigers All Belts', trial_open: false, trial_program: null, age_min: null, age_max: null },
  ]);
  const saved = await send('save', bookings, leads);
  assert.deepEqual([saved.json.add, saved.json.here], [0, 1], 'the same names, so the paste finds what the importer added');
  const other = await kit.klass({ capacity: 5 });
  const booking = await kit.one(`select id from bookings`);
  assert.equal((await kit.api('POST', `/v1/first-classes/${booking.id}/move`, { classId: other }, desk)).status, 200);
  await run('two');
  assert.equal((await kit.one(`select session_id from bookings where id = $1`, [booking.id])).session_id, other, 'a move by the desk stays moved');
  assert.equal(await kit.count(`bookings`), 1);
});

test('both ways in name a booking the same, and another school or a bad file is refused', async () => {
  const day = on(9);
  const id = await klass(day);
  await send('save', [HEAD, row('p1', day)].join('\n'), [LEADS, lead('p1', 'Ava')].join('\n'));
  assert.equal((await kit.one(`select gymdesk_ref from bookings where session_id = $1`, [id])).gymdesk_ref, registrationRef('verona', 'p1', '1st Class - Tigers', day, '16:30'));
  const text = [HEAD, row('p1', day)].join('\n');
  assert.equal((await send('preview', text, '', 'waunakee')).status, 404);
  assert.equal((await send('preview', text, '', 'goninjaW')).status, 404);
  assert.equal((await send('preview', text, '', 'verona', kit.login('coach'))).status, 403);
  assert.equal((await send('preview', '')).status, 400);
  assert.equal((await send('preview', 'hello')).status, 400);
});

test('a child the desk moved to an earlier day, who came or did not, is not added or asked about again', async () => {
  const day = on(9);
  await klass(day, '16:30', 5);
  const files: [string, string] = [[HEAD, row('p1', day), row('p2', day), row('p3', day)].join('\n'), [LEADS, lead('p1', 'Ava'), lead('p2', 'Ben', '6085550102'), lead('p3', 'Cy', '6085550103')].join('\n')];
  assert.equal((await send('save', ...files)).json.add, 3);
  // The desk moved them to a class that was two days ago. One came, one did not, one was not marked.
  const earlier = await kit.klass({ hours: -48, capacity: 5, title: '1st Class - Tigers' });
  await kit.pool.query(`update bookings set session_id = $1, desk_edited_at = now()`, [earlier]);
  const of = async (first: string) => (await kit.one(`select b.id from bookings b join leads l on l.id = b.lead_id where l.first_name = $1`, [first])).id;
  assert.equal((await kit.api('POST', `/v1/first-classes/${await of('Ava')}/here`, {}, desk)).status, 200);
  assert.equal((await kit.api('POST', `/v1/first-classes/${await of('Ben')}/absent`, {}, desk)).status, 200);
  await kit.pool.query(`update leads set pipeline_status = 'lost' where first_name = 'Ava'`);
  const all = async () => JSON.stringify([(await kit.pool.query(`select id, session_id, status, lead_id from bookings order by id`)).rows, (await kit.pool.query(`select id, pipeline_status from leads order by id`)).rows, await kit.count('first_class_requests')]);
  const was = await all();
  // First while a class still fits, then when nothing does. Then GymDesk cancels its copy.
  for (const step of ['fits', 'no class', 'canceled']) {
    if (step === 'no class') await kit.pool.query(`update class_sessions set status = 'cancelled' where id <> $1`, [earlier]);
    const text: [string, string] = step === 'canceled' ? [files[0].replaceAll(',Booked,', ',Canceled,'), files[1]] : files;
    for (const how of ['preview', 'save']) {
      const got = (await send(how, ...text)).json;
      assert.deepEqual([got.add, got.noClass, got.cancel, got.here], [0, 0, 0, step === 'canceled' ? 0 : 3], `${step} ${how} ${JSON.stringify(got.rows)}`);
    }
    assert.equal(await all(), was, step);
  }
  assert.equal((await tasks()).filter((task: any) => task.kind === 'ask').length, 0);
});
