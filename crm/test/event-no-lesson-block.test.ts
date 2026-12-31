/**
 * An event marked "does not block private lessons" (events.blocks_lessons = false, migration 314).
 * Every day here is fixed: the checks take the day they are asked about, and "today" is given.
 * Every person and event is invented. No network.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deskEvents } from '../src/desk-live.ts';
import { handleEventsAdmin } from '../src/events-admin.ts';
import { assertLessonFree, findBlocks, forgetLessonBlockMark, lessonBlockMarkKnown, lessonTimeOf, schoolBusy } from '../src/private-lesson-conflicts.ts';
import { setScheduleReader } from '../src/private-lesson-schedule.ts';
import { withTx } from '../src/query.ts';
import { closeDesk, openDesk, pool } from './money-desk.ts';

const TODAY = '2027-01-11';
const DAY = '2027-01-14';
const owner = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9e9 } as any;
let ROBIN = '';

async function event(over: Record<string, unknown> = {}): Promise<string> {
  const row: Record<string, unknown> = { name: 'Winter Referral Contest', brand: 'lvlup', location_id: 'waunakee', event_type: 'other', starts_on: '2027-01-04', ends_on: '2027-01-31', published: true, registered: 0, ...over };
  const keys = Object.keys(row);
  return (await pool.query(`insert into events (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')}) returning id::text as id`, Object.values(row))).rows[0].id;
}
const lesson = (over: Record<string, unknown> = {}) => event({ name: 'Private Lesson with Robin Sample', starts_on: DAY, ends_on: DAY, start_time: '16:00', end_time: '16:30', capacity: 1, published: false, instructor_id: ROBIN, ...over });
const mark = (id: string, blocks: boolean) => pool.query(`update events set blocks_lessons = $2 where id = $1`, [id, blocks]);
const time = async (id: string) => lessonTimeOf((await pool.query(
  `select e.id, e.instructor_id, e.name, e.location_id, e.starts_on::text as day, e.start_time, e.end_time, 30 as default_duration_min from events e where e.id = $1`, [id])).rows[0])!;
const blocksOf = async (id: string, adding = false) => (await findBlocks(pool, [await time(id)], { today: TODAY, adding }))[0].map(one => `${one.kind}:${one.title}`);
const book = (id: string) => withTx(pool, client => assertLessonFree(client, id, TODAY)).then(() => 'free', err => String(err.code));
const admin = (method: string, id: string | null, body: Record<string, unknown>) => handleEventsAdmin({
  method, parts: ['v1', 'events', 'admin', ...(id ? [id] : [])], actor: owner, body, pool: pool as any, env: { EVENTS_WRITE_ENABLED: '1' },
} as any) as Promise<{ status: number; body: any }>;
const stored = async (id: string) => (await pool.query(`select blocks_lessons from events where id = $1`, [id])).rows[0].blocks_lessons as boolean;
const FORM = { name: 'Winter Referral Contest', eventType: 'other', locationId: 'waunakee', startsOn: '2027-01-04', endsOn: '2027-01-31' };

before(async () => {
  await openDesk('crm_event_no_lesson_block');
  setScheduleReader(async () => ({}));
  await pool.query(`update private_lesson_instructors set active = false`);
  const login = (await pool.query(`insert into staff_users (email, name) values ('robin.teach@example.test', 'Robin Sample') returning id`)).rows[0].id;
  ROBIN = (await pool.query(
    `insert into private_lesson_instructors (slug, display_name, staff_user_id, location_ids, default_price_cents, active)
     values ('robin-sample', 'Robin Sample', $1, '{waunakee,verona}', 6000, true) returning id::text as id`, [login])).rows[0].id;
});
after(async () => { setScheduleReader(undefined); await closeDesk(); });
beforeEach(async () => {
  for (const table of ['event_registrations', 'event_orders', 'events', 'class_sessions']) await pool.query(`delete from ${table}`);
  await pool.query(`update crm_feature_flags set enabled = true where key = 'private_lessons_online'`);
});

test('migration 314 runs twice, every event there keeps blocking, and the undo runs twice', async () => {
  const up = readFileSync(new URL('../migrations/314_event_no_lesson_block.sql', import.meta.url), 'utf8');
  const down = readFileSync(new URL('../migrations/undo/314_event_no_lesson_block.sql', import.meta.url), 'utf8');
  const id = await event();
  await pool.query(down); await pool.query(down);
  forgetLessonBlockMark();
  assert.equal(await lessonBlockMarkKnown(pool), false);
  await pool.query(up); await pool.query(up);
  assert.equal(await lessonBlockMarkKnown(pool), true);
  assert.equal(await stored(id), true);
});

test('a marked event blocks nothing: adding, booking and the lists. Unmarked, the same event blocks all of them', async () => {
  const contest = await event();
  const mine = await lesson();
  assert.deepEqual(await blocksOf(mine), ['event:Winter Referral Contest']);
  assert.deepEqual(await blocksOf(mine, true), ['event:Winter Referral Contest']);
  assert.equal(await book(mine), 'lesson_blocked');
  await mark(contest, false);
  assert.deepEqual(await blocksOf(mine), []);
  assert.deepEqual(await blocksOf(mine, true), []);
  assert.equal(await book(mine), 'free');
  // The page that draws the week still gets it, as information, on every day it covers.
  const week = await schoolBusy(pool, ['waunakee'], [DAY, '2027-01-15'], TODAY);
  assert.deepEqual(week.map(one => [one.day, one.kind, one.title, one.allDay, one.info]), [[DAY, 'event', 'Winter Referral Contest', true, true], ['2027-01-15', 'event', 'Winter Referral Contest', true, true]]);
  await mark(contest, true);
  assert.deepEqual((await schoolBusy(pool, ['waunakee'], [DAY], TODAY)).map(one => one.info), [undefined]);
  assert.equal(await book(mine), 'lesson_blocked');
});

test('the mark is for that event only: another event, a class, and an all-school event still block', async () => {
  await mark(await event(), false);
  const mine = await lesson();
  await event({ name: 'Board Breaking Seminar', starts_on: DAY, ends_on: DAY, start_time: '16:15', end_time: '17:00' });
  assert.deepEqual(await blocksOf(mine), ['event:Board Breaking Seminar']);
  await pool.query(`delete from events where name = 'Board Breaking Seminar'`);
  await pool.query(`insert into class_sessions (location_id, title, starts_at, ends_at, capacity, status) values ('waunakee', 'All Ranks', '2027-01-14 16:00-06', '2027-01-14 16:45-06', 20, 'scheduled')`);
  assert.deepEqual(await blocksOf(mine), ['class:All Ranks']);
  await pool.query(`delete from class_sessions`);
  // One row for every school, marked: no LVLUP school is blocked. Go Ninja never was.
  const all = await event({ name: 'Spirit Week', location_id: null, all_schools: true });
  const verona = await lesson({ location_id: 'verona', start_time: '17:00', end_time: '17:30' });
  assert.deepEqual([await blocksOf(mine), await blocksOf(verona)], [['event:Spirit Week'], ['event:Spirit Week']]);
  await mark(all, false);
  assert.deepEqual([await blocksOf(mine), await blocksOf(verona)], [[], []]);
});

test('the event form: the box saves, an edit without the field keeps what is stored, and a new event blocks', async () => {
  const made = await admin('POST', null, FORM);
  const id = made.body.event.id as string;
  assert.deepEqual([made.status, await stored(id)], [201, true]);
  assert.equal((await admin('PATCH', id, { ...FORM, blocksLessons: false })).status, 200);
  assert.equal(await stored(id), false);
  // The form of an older page, and every other writer, does not send the field.
  assert.equal((await admin('PATCH', id, { ...FORM, description: 'Bring a friend.' })).status, 200);
  assert.equal((await admin('PATCH', id, { published: true })).status, 200);
  assert.equal(await stored(id), false);
  assert.equal((await admin('PATCH', id, { ...FORM, blocksLessons: true })).status, 200);
  assert.equal(await stored(id), true);
  const marked = await admin('POST', null, { ...FORM, name: 'Food Drive', blocksLessons: false });
  assert.equal(await stored(marked.body.event.id), false);
  await assert.rejects(admin('PATCH', id, { ...FORM, blocksLessons: 'no' }), (err: any) => err.code === 'bad_blocks_lessons');
  // Somebody without the school cannot change it: the same refusal as any other field of the event.
  const lead = { ...owner, role: 'staff', email: 'lead@example.test', locationIds: ['verona'], platformRole: 'school_lead' };
  await assert.rejects(handleEventsAdmin({ method: 'PATCH', parts: ['v1', 'events', 'admin', id], actor: lead, body: { ...FORM, blocksLessons: false }, pool: pool as any, env: { EVENTS_WRITE_ENABLED: '1' } } as any));
  assert.equal(await stored(id), true);
});

test('the staff list of events says which block, so the form can show the box; the form sends the field only when the box is there', async () => {
  const [contest, other] = [await event(), await event({ name: 'Board Breaking Seminar' })];
  await mark(contest, false);
  const list = ((await deskEvents(pool as any, owner, new URLSearchParams())).body as any).events as any[];
  assert.deepEqual(list.map(row => [row.id, row.blocksLessons]).sort(), [[contest, false], [other, true]].sort());
  const page = readFileSync(new URL('../ui/staff.js', import.meta.url), 'utf8');
  assert.match(page, /catalogEvents\(\)\.some\(function \(item\) \{ return item\.blocksLessons != null; \}\)\s*\? '<label class="checkline"><input id="event-no-block" type="checkbox"/);
  assert.match(page, /blocksLessons: noBlockEl \? !noBlockEl\.checked : undefined/);
});

test('no import writes the column', () => {
  for (const file of ['events-import.ts', 'registrations-import.ts', 'gymdesk-class-import.ts']) {
    let text = '';
    try { text = readFileSync(new URL('../src/' + file, import.meta.url), 'utf8'); } catch { continue; }
    assert.equal(text.includes('blocks_lessons'), false, file);
  }
  // The event form writes it in one statement of its own, never in the list of columns every save rewrites.
  const form = readFileSync(new URL('../src/events-admin.ts', import.meta.url), 'utf8');
  assert.deepEqual(form.match(/\bblocks_lessons\b[^']/g), ['blocks_lessons ']);
  assert.match(form, /update events set blocks_lessons = \$2 where id = \$1/);
});

test('a database without migration 314: every event blocks as today, and the form saves without the box', async () => {
  const down = readFileSync(new URL('../migrations/undo/314_event_no_lesson_block.sql', import.meta.url), 'utf8');
  const up = readFileSync(new URL('../migrations/314_event_no_lesson_block.sql', import.meta.url), 'utf8');
  await pool.query(down);
  forgetLessonBlockMark();
  try {
    const contest = await event();
    const mine = await lesson();
    assert.deepEqual(await blocksOf(mine), ['event:Winter Referral Contest']);
    assert.equal(await book(mine), 'lesson_blocked');
    assert.deepEqual((await schoolBusy(pool, ['waunakee'], [DAY], TODAY)).map(one => one.info), [undefined]);
    assert.equal((await admin('PATCH', contest, { ...FORM, blocksLessons: false })).status, 200);
    assert.deepEqual(await blocksOf(mine), ['event:Winter Referral Contest']);
  } finally {
    await pool.query(up);
    forgetLessonBlockMark();
  }
});
