/**
 * Classes by membership, against a blank database: every way to book or attend, the door, the
 * family's answers, and the Settings lists and switch. Invented people.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { addDays, decide, loadClasses, loadStudents, longDay, mondayOf } from '../src/class-access.ts';
import { endMembership } from '../src/billing-schedule.ts';
import { chicagoToday } from '../src/dates.ts';
import { migrate } from '../src/migrate.ts';
import { presetAccess } from '../src/staff-access.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_class_access';
const SECRET = 'test-only-secret';
let serial = 0;
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const next = () => uuid(++serial);
const today = chicagoToday();
/** The Monday after this week, so every class of the week is still ahead. */
const MON = addDays(mondayOf(today), 7);
const [TUE, WED, THU, FRI, SUN] = [1, 2, 3, 4, 6].map(n => addDays(MON, n));
const LATER = addDays(MON, 7);
const MIGRATION = readFileSync(new URL('../migrations/199_class_access.sql', import.meta.url), 'utf8');
let pool: pg.Pool;

const STANDARD = 'Black Belt Journey — Flex (Fees)';
const env = (over: Partial<CrmWorkerEnv> = {}) => ({
  AUTHORIZENET_MODE: 'sandbox', BOOKING_ENABLED: '1', CHECKIN_ENABLED: '1', SCHEDULE_BUILDER_ENABLED: '1', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1', ...over,
}) as CrmWorkerEnv;
const token = (over: Record<string, unknown>) => signToken({
  role: 'staff', platformRole: 'front_desk', email: 'desk@example.test', locationIds: ['waunakee', 'goninjaW'], familyIds: [], memberId: null, canFinance: false, ...over,
} as never, SECRET);
const DESK = token({});
const LEAD = token({ platformRole: 'school_lead', email: 'lead@example.test', locationIds: ['waunakee'], access: { ...presetAccess('manager'), settings: true } });
const OWNER = token({ role: 'admin', platformRole: 'owner', email: 'owner@example.test', locationIds: [] });
const parentOf = (familyId: string) => token({ role: 'guardian', platformRole: undefined, email: 'parent@example.test', locationIds: [], familyIds: [familyId] });

/** Only a manager or an owner cancels a class or closes a day. owner-rules-db.test.ts holds who is refused. */
const CLASS_OFF = /\/schedule\/(sessions\/[^/]+\/(cancel|restore)|(close|open)-day)$/;
async function api(method: string, path: string, body?: unknown, who = CLASS_OFF.test(path) ? LEAD : DESK, over: Partial<CrmWorkerEnv> = {}) {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method, headers: { authorization: 'Bearer ' + who, 'content-type': 'application/json' }, body: body == null ? undefined : JSON.stringify(body),
  }), env(over), undefined, { pool });
  return { status: res.status, json: await res.json() as any };
}
const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];

type Kid = { id: string; family: string; membership: string; who: string };
/** A student on these plan names. The first is the membership, the rest are more billing lines on it. */
async function kid(first: string, plans: string[], over: { family?: string; school?: string; birth?: string | null; status?: string; prepaid?: boolean; cents?: number; loose?: boolean } = {}): Promise<Kid> {
  const school = over.school || 'waunakee';
  const family = over.family || next();
  await pool.query(`insert into families (id) values ($1) on conflict do nothing`, [family]);
  const id = next();
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, birth_date) values ($1, $2, $3, $4, 'Test', $5)`, [id, family, school, first, over.birth === undefined ? '2016-03-03' : over.birth]);
  const membership = next();
  if (plans.length) {
    const plan = next();
    const ref = 'g' + serial;
    await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, $2, $3, 'taekwondo', 4000, 'monthly')`, [plan, school, 'Imported ' + serial]);
    await pool.query(
      `insert into memberships (id, family_id, plan_id, location_id, status, started_on, anchor_on, gymdesk_member_id, prepaid) values ($1, $2, $3, $4, $5, $6, $6, $7, $8)`,
      [membership, family, plan, school, over.status || 'active', today, ref, over.prepaid === true],
    );
    await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, id]);
    for (const [index, name] of plans.entries()) {
      await pool.query(
        `insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, gymdesk_next_bill_on, gymdesk_subscription_id) values ($1, $2, $3, $4, $5, $6, $7)`,
        [school, ref, over.loose ? null : membership, name, over.cents ?? 4000, over.prepaid ? '2028-01-05' : addDays(today, 20), 's' + serial + index],
      );
    }
  }
  return { id, family, membership, who: parentOf(family) };
}
async function lesson(day: string, over: { title?: string; time?: string; school?: string; capacity?: number; kind?: string } = {}): Promise<string> {
  const id = next();
  await pool.query(
    `insert into class_sessions (id, location_id, title, starts_at, ends_at, capacity, waitlist_capacity, session_kind)
     values ($1, $2, $3, ($4::date + $5::time) at time zone 'America/Chicago', (($4::date + $5::time) at time zone 'America/Chicago') + interval '45 minutes', $6, 5, $7)`,
    [id, over.school || 'waunakee', over.title || 'LVLUP - Beginners', day, over.time || '17:00', over.capacity || 20, over.kind || null],
  );
  return id;
}
const family = (who: Kid, sessionId: string, ids = [who.id]) => api('POST', '/v1/family/class-bookings', { sessionId, memberIds: ids }, who.who);
const result = async (who: Kid, sessionId: string) => (await family(who, sessionId)).json.booking.results[0];
const desk = (sessionId: string, memberId: string, more: object = {}) => api('POST', `/v1/sessions/${sessionId}/bookings`, { memberId, ...more });
const status = async (sessionId: string, memberId: string) => (await one(`select status from bookings where session_id = $1 and member_id = $2 order by created_at desc limit 1`, [sessionId, memberId]))?.status;
const limitsOn = (school = 'waunakee', on = true) => pool.query(`update locations set class_limits_on = $2 where id = $1`, [school, on]);

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
});
after(async () => { if (pool) await pool.end(); });
beforeEach(async () => {
  for (const table of ['class_access_overrides', 'attendance', 'checkins', 'imported_checkins', 'bookings', 'class_sessions', 'class_closures', 'class_templates', 'membership_transfers', 'school_settings_history']) {
    await pool.query(`delete from ${table}`);
  }
  await pool.query(`update locations set class_limits_on = false`);
  await limitsOn();
});

// ---------------------------------------------------------------------------
// The first guess.
// ---------------------------------------------------------------------------

test('every plan name in use gets the right first guess, however it is typed', async () => {
  const names: [string, string | null, number | null][] = [
    ['Grandfathered Monthly Standard Membership Fees', 'standard', 2], ['Black Belt Journey — Flex (Fees)', 'standard', 2], ['Black Belt Journey - Flex', 'standard', 2],
    ['MPK Grandfathered Membership Fees', 'standard', 2], ['Black Belt Journey — Committed · 6 Months', 'standard', 2], ['Grandfathered Basic', 'standard', 2],
    ['1x Basic', 'standard', 1], ['3X/week Grandfathered Monthly Standard', 'standard', 3],
    ['Grandfathered Monthly Leadership Membership Fees', 'adp', null], ['Leadership Team Add-On', 'adp', null], ['LVLUP Athlete Development Program', 'adp', null],
    ['Grandfathered Monthly LVLUP Athlete Development Program', 'adp', null], ['LVLUP - Athelete  Development Program (Fees)', 'adp', null], ['ADP Add On for MPK students', 'adp', null], ['LVLUP - ADP Add-On', 'adp', null],
    ['Grandfathered Monthly LEGACY Membership Fees', 'legacy', null], ['Legacy Training Team', 'legacy', null], ['Legacy Upgrade', 'legacy', null],
    ['LVLUP - Mini-Tigers 1X', 'other', 1],
    ['Athlete Development Program', 'adp', null], ['LVLUP ATHLETE DEVELOPMENT PROGRAM (ADP)', 'adp', null], ['LVLUP Leadership Team', 'adp', null], ['LVLUP Leadership Team Add-On', 'adp', null],
    ['Leadership Supplement from previous prepaid membership', 'adp', null],
    ['Tiger Leaders', 'tigers', null], ['Tiger Leaders Team', 'tigers', null], ['Tiger Leadership Team', 'tigers', null], ['2. Tiger Leaders Team', 'tigers', null],
    ['Tiger Leaders Team Fees', 'tigers', null], ['Tiger Leaders (grandfathered monthly)', 'tigers', null], ['2027 Tiger Leaders - 6 months prepaid', 'tigers', null],
    ['2026-2027 Competition Team', 'competition', null], ['2026-2027 Competition Team (ADP members)', 'competition', null], ['2026–2027 COMPETITION TEAM (Tiger Leaders)', 'competition', null],
    ['2026-2027 Competition Team (Legacy, 1 payment)', 'competition', null], ['Competition Team (Season)', 'competition', null],
    ['Legacy Level 1 Collar Certification', 'fee', null], ['Legacy Booking Fee', 'fee', null],
    ['2027 Standard (Black Belt Journey)', 'standard', 2],
    ['LVLUP Fitboxing : Unlimited', 'fitboxing', null], ['Fitboxing 1X / Week', 'fitboxing', 1],
    ['Standard', null, null], ['Summer Special', null, null],
  ];
  for (const [name] of names) await kid('Guess', [name]);
  await lesson(MON, { title: 'Teen & Adult Taekwondo' });
  await lesson(MON, { title: 'First Class - Kids' });
  await lesson(MON, { title: 'Color Belt Testing' });
  await lesson(MON, { title: 'Movie Night' });
  await pool.query(MIGRATION);
  await pool.query(MIGRATION);
  for (const [name, group, perWeek] of names) {
    const row = await one(`select plan_group, per_week, checked_at from class_access_plans where name_key = public.class_name_key($1)`, [name]);
    assert.deepEqual([row?.plan_group ?? null, row?.per_week ?? null, row?.checked_at ?? null], [group, perWeek, null], name);
  }
  const kinds = Object.fromEntries((await pool.query(`select title, kind || ' ' || counts as says from class_access_titles`)).rows.map(row => [row.title, row.says]));
  for (const title of ['LVLUP - Beginners', 'LVLUP Tigers', 'Teen & Adult Taekwondo']) assert.equal(kinds[title], 'regular true', title);
  assert.equal(kinds['First Class - Kids'], 'everybody false');
  assert.equal(kinds['Color Belt Testing'], 'everybody false');
  assert.equal(kinds['Movie Night'], undefined, 'not set yet');
});

/** Every class title on the calendars of the four schools on December 25, 2026, by kind. */
const TITLES: Record<string, string[]> = {
  'everybody false': [
    '1st Class - TIGERS', '1st Class : Ages 8 - Adult', '1st Class : Mini Tigers', '1st Class : Teen/Adults (13+)', 'First Class - Adults (18+)', 'First Class - Ages 8+', 'First Class - Beginners',
    'First Class - Mini Tigers', 'First Class - Tigers', 'First Class : Ages 8 - Adult', 'FIRST CLASS: Beginners (ages 8+)', 'First Class: Mini-Tigers (ages 3-4)', 'FIRST CLASS: Tigers (ages 4-7)',
    'Trial Class - Fitboxing', 'Holiday Family Class (ages 8+, guests welcome)', 'Holiday Family Class', 'Leadership/Xtreme Preview', 'Night of 500 Kicks (ages 8+)', 'Night of 500 Kicks', 'Private Test (Reserved for Tigers)',
  ],
  'everybody true': ['Family Class (members only)'],
  'fitboxing true': ['Fitboxing'],
  'legacy true': ['LVLUP - LEGACY'],
  'competition false': ['Competition Team Class', 'LVLUP - Competition Team'],
  'tigers true': ['Tiger Leaders'],
  'adp true': [
    'Athlete Development (Sparring & Combat)', 'LVLUP - ADP Combat Weapons (Ages 13-Adult)', 'LVLUP - ADP Combat Weapons (Kids 12 and Under)', 'LVLUP - Athlete Development (Combat Weapons)', 'LVLUP - Athlete Development (Sparring)',
    'LVLUP - Athlete Development (Strength&Conditiioning)', 'LVLUP - Athlete Development (XMA)', 'LVLUP Athlete Development (Combat Weapons)', 'LVLUP Athlete Development', 'LVLUP Athlete Development (XMA)',
    'Specialty Class: Combat Weapons', 'Specialty Class: Sparring (gear required)', 'Specialty Class: XMA',
  ],
  'regular true': [
    'Advanced', 'Ages 8-12 Sparring', 'Ages 8-12 Strength & Conditioning', 'Ages 8-12 Taekwondo Workout', 'All Ranks, Ages 8+', 'Black Belt / Red-Black', 'LVLUP - Advance', 'LVLUP - Advanced', 'LVLUP - Beginners (Ages 8+)',
    'LVLUP - Beginners', 'LVLUP - Black Belts', 'LVLUP - Intermediate', 'LVLUP - Intermediate / Advanced', 'LVLUP - Intermediate/Advance', 'LVLUP - Mini Tigers', 'LVLUP - Tigers (4-7)', 'LVLUP - Tigers (Ages 4-7)',
    'LVLUP - Tigers', 'LVLUP Adults', 'LVLUP Beginners', 'LVLUP INT / ADV', 'LVLUP INT/ADV', 'LVLUP Intermediate', 'LVLUP Intermediate / Advanced', 'LVLUP Mini - Tigers', 'LVLUP Mini-Tigers', 'LVLUP Tigers',
    'LVLVUP - Tigers (4-7)', 'Mini Tigers', 'Sparring: Ages 8-12, all ranks', 'Sparring: Teens/Adults, all ranks (sparring gear)', 'Strength & Conditioning: Ages 8-12, all ranks', 'Strength & Conditioning: Teens/Adults, all ranks',
    'Taekwondo Workout: Ages 8-12, all ranks', 'Taekwondo Workout: Teens/Adults, all ranks', 'Teen/Adult Class (Ages 13+)', 'Teens/Adults', 'Teens/Adults Sparring', 'Teens/Adults Strength & Conditioning', 'Tigers (ages 4-7)',
  ],
  'not set yet': ['Specialty Class: Board Breaking'],
};

test('every class title on the live calendars gets the right first guess', async () => {
  await pool.query(`delete from class_access_titles`);
  for (const title of Object.values(TITLES).flat()) await lesson(MON, { title });
  await pool.query(MIGRATION);
  for (const [says, titles] of Object.entries(TITLES)) {
    for (const title of titles) {
      const row = await one(`select kind || ' ' || counts as says, checked_at from class_access_titles where title_key = public.class_name_key($1)`, [title]);
      assert.deepEqual([row?.says ?? 'not set yet', row?.checked_at ?? null], [says, null], title);
    }
  }
});

test('running the migration again never changes what an owner saved', async () => {
  await pool.query(`update class_access_plans set per_week = 4, checked_at = now() where name = 'Grandfathered Basic'`);
  await pool.query(MIGRATION);
  assert.equal((await one(`select per_week from class_access_plans where name = 'Grandfathered Basic'`)).per_week, 4);
  assert.equal((await one(`select class_limits_on from locations where id = 'waunakee'`)).class_limits_on, true);
  await pool.query(`update class_access_plans set per_week = 2, checked_at = null where name = 'Grandfathered Basic'`);
});

test('a dash, a space, or a capital letter does not make another name', async () => {
  const ivy = await kid('Ivy', ['  BLACK BELT\u00a0JOURNEY  –  flex (fees) ']);
  for (const day of [MON, TUE]) assert.equal((await result(ivy, await lesson(day))).result, 'booked');
  assert.equal((await result(ivy, await lesson(WED))).result, 'unavailable');
});

// ---------------------------------------------------------------------------
// The switch.
// ---------------------------------------------------------------------------

test('with the switch off nothing is refused and no answer changes', async () => {
  await limitsOn('waunakee', false);
  const ivy = await kid('Ivy', [STANDARD]);
  for (const day of [MON, TUE, WED]) assert.deepEqual(Object.keys(await result(ivy, await lesson(day))).sort(), ['bookingId', 'charged', 'memberId', 'memberName', 'message', 'result']);
  const adp = await lesson(THU, { title: 'LVLUP - LEGACY' });
  assert.equal((await result(ivy, adp)).result, 'booked');
  const seen = await api('GET', `/v1/family/schedule?from=${MON}&to=${SUN}`, undefined, ivy.who);
  assert.equal('classWeeks' in seen.json, false);
  assert.equal('access' in seen.json.sessions[0], false);
  assert.equal('accessNote' in (await api('GET', `/v1/schedule/sessions/${adp}/roster`)).json.roster[0], false);
});

test('another school keeps its own switch, and Go Ninja can never have one', async () => {
  const eve = await kid('Eve', [STANDARD], { school: 'verona' });
  for (const day of [MON, TUE, WED]) assert.equal((await result(eve, await lesson(day, { school: 'verona' }))).result, 'booked');
  await assert.rejects(limitsOn('goninjaW'), /locations_class_limits_lvlup_chk/);
  const nia = await kid('Nia', [STANDARD], { school: 'goninjaW' });
  for (const day of [MON, TUE, WED]) assert.equal((await result(nia, await lesson(day, { school: 'goninjaW', title: 'LVLUP - LEGACY' }))).result, 'booked');
  assert.equal((await api('GET', '/v1/settings/goninjaW/class-access', undefined, OWNER)).json.error.code, 'go_ninja');
});

// ---------------------------------------------------------------------------
// Families.
// ---------------------------------------------------------------------------

test('the third class of the week is refused with the reason, and the next week is open', async () => {
  const ivy = await kid('Ivy', [STANDARD]);
  const first = await result(ivy, await lesson(MON));
  assert.deepEqual(first.week, { memberId: ivy.id, from: MON, to: SUN, limit: 2, used: 1, left: 1 });
  assert.equal((await result(ivy, await lesson(SUN, { time: '23:30' }))).week.left, 0, 'late on Sunday is still this week');
  const third = await result(ivy, await lesson(WED));
  assert.equal(third.result, 'unavailable');
  assert.equal(third.reason, 'week_limit');
  assert.equal(third.message, `Ivy has already booked both classes for the week of ${longDay(MON)}. You can book again from ${longDay(LATER)}. Or cancel a class that week first, and then book this one.`);
  assert.equal((await one(`select count(*)::int as n from bookings where member_id = $1`, [ivy.id])).n, 2);
  assert.equal((await result(ivy, await lesson(LATER, { time: '00:15' }))).result, 'booked', 'just after midnight on Monday');
});

test('canceling a class gives it back, and a class the school called off counts for nothing', async () => {
  const ivy = await kid('Ivy', [STANDARD]);
  const [mon, tue, wed, thu] = [await lesson(MON), await lesson(TUE), await lesson(WED), await lesson(THU)];
  const seat = await result(ivy, mon);
  await result(ivy, tue);
  assert.equal((await result(ivy, wed)).result, 'unavailable');
  assert.equal((await api('POST', `/v1/bookings/${seat.bookingId}/cancel`, {}, ivy.who)).status, 200);
  assert.equal((await result(ivy, wed)).result, 'booked');
  assert.equal((await api('POST', `/v1/schedule/sessions/${tue}/cancel`, { reason: 'Snow' })).status, 200);
  assert.equal((await result(ivy, thu)).result, 'booked');
  // The class comes back, but her week is full now.
  const back = await api('POST', `/v1/schedule/sessions/${tue}/restore`);
  assert.deepEqual([back.json.rebooked, back.json.notRebooked], [0, ['Ivy Test']]);
});

test('a day that is opened again also leaves out whoever filled the week', async () => {
  const ivy = await kid('Ivy', [STANDARD]);
  const ben = await kid('Ben', [STANDARD]);
  const [early, late] = [await lesson(TUE), await lesson(TUE, { time: '18:00' })];
  for (const id of [early, late]) await desk(id, ivy.id);
  await desk(late, ben.id);
  assert.equal((await api('POST', '/v1/schedule/close-day', { locationId: 'waunakee', on: TUE })).status, 200);
  await result(ivy, await lesson(WED));
  const back = await api('POST', '/v1/schedule/open-day', { locationId: 'waunakee', on: TUE });
  assert.deepEqual([back.json.rebooked, back.json.notRebooked], [2, ['Ivy Test']]);
});

/** Two ways to call classes off and put them back: one class, or the whole day. */
const OFF_AND_ON: Record<string, (sessionId: string) => [off: () => ReturnType<typeof api>, on: () => ReturnType<typeof api>]> = {
  class: id => [() => api('POST', `/v1/schedule/sessions/${id}/cancel`, {}), () => api('POST', `/v1/schedule/sessions/${id}/restore`)],
  day: () => [() => api('POST', '/v1/schedule/close-day', { locationId: 'waunakee', on: TUE }), () => api('POST', '/v1/schedule/open-day', { locationId: 'waunakee', on: TUE })],
};
const seated = async (sessionId: string) => (await pool.query(
  `select m.first_name from bookings b join members m on m.id = b.member_id where b.session_id = $1 and b.status = 'booked' order by 1`, [sessionId])).rows.map(row => row.first_name);

test('a class put back twice brings back only who was in it the last time, and is never overfilled', async () => {
  for (const [way, pick] of Object.entries(OFF_AND_ON)) {
    for (const table of ['bookings', 'class_sessions']) await pool.query(`delete from ${table}`);
    const [kim, zoe] = [await kid('Kim', [STANDARD]), await kid('Zoe', [STANDARD])];
    const tue = await lesson(TUE, { capacity: 1 });
    const [off, on] = pick(tue);
    await result(kim, tue);
    await result(kim, await lesson(MON));
    await off();
    const wed = await result(kim, await lesson(WED));
    assert.equal(wed.result, 'booked', way);
    let back = await on();
    assert.deepEqual([back.status, back.json.rebooked, back.json.notRebooked], [200, 0, ['Kim Test']], way);
    assert.equal((await result(zoe, tue)).result, 'booked', way);
    // Kim has a class left again. The seat is Zoe's all the same.
    await api('POST', `/v1/bookings/${wed.bookingId}/cancel`, {}, kim.who);
    await off();
    back = await on();
    assert.deepEqual([back.status, back.json.rebooked, back.json.notRebooked], [200, 1, []], way);
    assert.deepEqual(await seated(tue), ['Zoe'], way);
  }
});

test('a student who stayed off and then booked the class again never stops it from being put back', async () => {
  for (const [way, pick] of Object.entries(OFF_AND_ON)) {
    for (const table of ['bookings', 'class_sessions']) await pool.query(`delete from ${table}`);
    const kim = await kid('Kim', [STANDARD]);
    const tue = await lesson(TUE);
    const [off, on] = pick(tue);
    await result(kim, tue);
    await result(kim, await lesson(MON));
    await off();
    const wed = await result(kim, await lesson(WED));
    assert.deepEqual((await on()).json.notRebooked, ['Kim Test'], way);
    await api('POST', `/v1/bookings/${wed.bookingId}/cancel`, {}, kim.who);
    assert.equal((await result(kim, tue)).result, 'booked', way);
    await off();
    const back = await on();
    assert.deepEqual([back.status, back.json.rebooked], [200, 1], `${way}: ${JSON.stringify(back.json)}`);
    assert.deepEqual(await seated(tue), ['Kim'], way);
  }
});

test('a student who stays off for want of a class credit stays off too, and with the switch off nothing changes', async () => {
  for (const on of [true, false]) {
    await limitsOn('waunakee', on);
    const kim = await kid('Kim', [ADP]);
    const tue = await lesson(TUE);
    await result(kim, tue);
    // The class used a credit, and the credit is gone by the time the class is put back.
    const ledger = next();
    await pool.query(`insert into session_credit_ledger (id, membership_id, period_start, granted, used) values ($1, $2, $3, 1, 1)`, [ledger, kim.membership, MON]);
    await pool.query(`update bookings set credit_ledger_id = $2 where session_id = $1`, [tue, ledger]);
    await api('POST', `/v1/schedule/sessions/${tue}/cancel`, {});
    await pool.query(`update session_credit_ledger set used = 1 where id = $1`, [ledger]);
    assert.deepEqual((await api('POST', `/v1/schedule/sessions/${tue}/restore`)).json.notRebooked, ['Kim Test']);
    const row = await one(`select status, cancelled_with_class from bookings where session_id = $1`, [tue]);
    assert.deepEqual([row.status, row.cancelled_with_class], ['cancelled', on ? null : 'booked'], on ? 'on' : 'off, as before');
  }
});

test('an ADP class is closed to Standard and open with ADP, Legacy, or an add-on', async () => {
  const adp = await lesson(TUE, { title: 'Athlete Development (Sparring & Combat)' });
  const no = await result(await kid('Ivy', [STANDARD]), adp);
  assert.deepEqual([no.result, no.reason], ['unavailable', 'adp_class']);
  assert.match(no.message, /for ADP and Legacy members\. Ivy can book a regular class/);
  for (const plans of [['LVLUP Athlete Development Program'], ['Grandfathered Monthly LEGACY Membership Fees'], ['Grandfathered Monthly Leadership Membership Fees'], [STANDARD, 'LVLUP - ADP Add-On'], ['MPK Grandfathered Membership Fees', 'ADP Add On for MPK students'], [STANDARD, 'Legacy Upgrade']]) {
    assert.equal((await result(await kid('Max', plans), adp)).result, 'booked', plans.join(' + '));
  }
  assert.equal((await result(await kid('Lou', [STANDARD, 'LVLUP - ADP Add-On'], { loose: true }), adp)).result, 'booked', 'billing lines not joined to the membership yet');
});

test('prepaid, comped, and past-due students keep what the plan name gives', async () => {
  const [mon, tue, wed] = [await lesson(MON), await lesson(TUE), await lesson(WED)];
  for (const over of [{ prepaid: true }, { cents: 0 }, { status: 'past_due' }, { status: 'pending_cancel' }]) {
    const one = await kid('Pre', [STANDARD], over);
    assert.deepEqual([(await result(one, mon)).result, (await result(one, tue)).result, (await result(one, wed)).result], ['booked', 'booked', 'unavailable'], JSON.stringify(over));
    const all = await kid('Pre', ['LVLUP Athlete Development Program'], over);
    for (const id of [mon, tue, wed]) assert.equal((await result(all, id)).result, 'booked', JSON.stringify(over));
  }
});

test('a hold is still what stops a student on hold, and the plan is there again after it', async () => {
  const ivy = await kid('Ivy', [STANDARD]);
  await pool.query(`insert into holds (id, membership_id, start_on, end_on, status, reason) values ($1, $2, $3, $4, 'active', 'travel')`, [next(), ivy.membership, MON, TUE]);
  await pool.query(`update memberships set status = 'hold' where id = $1`, [ivy.membership]);
  const held = await result(ivy, await lesson(MON));
  assert.equal(held.result, 'unavailable');
  assert.equal(held.reason, undefined, 'the limit is not the reason');
  await pool.query(`update memberships set status = 'active' where id = $1`, [ivy.membership]);
  await pool.query(`delete from holds where membership_id = $1`, [ivy.membership]);
  for (const day of [WED, THU]) assert.equal((await result(ivy, await lesson(day))).result, 'booked');
  assert.equal((await result(ivy, await lesson(FRI))).reason, 'week_limit');
});

test('two children on one membership each have their own two classes', async () => {
  const ivy = await kid('Ivy', [STANDARD]);
  const sib = await kid('Sam', [], { family: ivy.family });
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [ivy.membership, sib.id]);
  for (const day of [MON, TUE]) {
    const res = await family(ivy, await lesson(day), [ivy.id, sib.id]);
    assert.deepEqual(res.json.booking.results.map((row: any) => row.result), ['booked', 'booked']);
  }
  const ivyThird = await result(ivy, await lesson(WED));
  assert.equal(ivyThird.reason, 'week_limit');
  assert.equal((await result(sib, await lesson(LATER))).result, 'booked');
});

test('fitboxing: free for ADP and Legacy adults, by the birthday, and by its own plan', async () => {
  const day = TUE;
  const turns = (years: number, shift = 0) => { const at = addDays(day, shift); return `${Number(at.slice(0, 4)) - years}${at.slice(4)}`; };
  const box = await lesson(day, { title: 'Fitboxing' });
  const go = async (plans: string[], birth: string | null) => (await result(await kid('Bo', plans, { birth }), box));
  assert.equal((await go(['LVLUP Athlete Development Program'], turns(18))).result, 'booked', '18 that day');
  assert.equal((await go(['LVLUP Athlete Development Program'], turns(18, 1))).reason, 'fitboxing_adult', '18 the day after');
  assert.equal((await go(['Legacy Training Team'], turns(40))).result, 'booked');
  const none = await go(['Legacy Training Team'], null);
  assert.equal(none.reason, 'birth_date');
  assert.match(none.message, /front desk/);
  assert.equal((await go([STANDARD], turns(40))).reason, 'fitboxing_class');
  const own = await kid('Flo', ['Fitboxing 1X / Week'], { birth: null });
  assert.equal((await result(own, box)).result, 'booked');
  assert.equal((await result(own, await lesson(THU, { title: 'Fitboxing' }))).reason, 'week_limit');
  assert.equal((await result(own, await lesson(THU))).reason, 'fitboxing_plan');
});

test('a plan or class that is not set yet, and a student with no plan, are never refused', async () => {
  const days = [MON, TUE, WED];
  const odd = await kid('Odd', ['Summer Special']);
  const none = await kid('New', []);
  const ivy = await kid('Ivy', [STANDARD]);
  for (const day of days) {
    const id = await lesson(day);
    assert.equal((await result(odd, id)).result, 'booked');
    assert.equal((await result(none, id)).result, 'booked');
    assert.equal((await result(ivy, await lesson(day, { title: 'Movie Night', time: '19:00' }))).result, 'booked');
    assert.equal((await result(ivy, await lesson(day, { title: 'Winter Belt Testing', time: '20:00', kind: 'belt_test' }))).result, 'booked');
  }
  assert.equal((await result(ivy, await lesson(THU))).week.used, 1, 'none of those used a class');
});

test('the schedule says for each student how many are left, and why a class is closed', async () => {
  const ivy = await kid('Ivy', [STANDARD]);
  const max = await kid('Max', ['Legacy Training Team'], { family: ivy.family });
  const [mon, wed, adp, box] = [await lesson(MON), await lesson(WED), await lesson(THU, { title: 'LVLUP Athlete Development' }), await lesson(FRI, { title: 'Fitboxing' })];
  await result(ivy, mon);
  const seen = await api('GET', `/v1/family/schedule?from=${MON}&to=${LATER}`, undefined, ivy.who);
  assert.equal(seen.status, 200, JSON.stringify(seen.json));
  assert.deepEqual(seen.json.classWeeks.filter((row: any) => row.memberId === ivy.id), [{ memberId: ivy.id, from: MON, to: SUN, limit: 2, used: 1, left: 1 }]);
  assert.equal(seen.json.classWeeks.find((row: any) => row.memberId === max.id).left, null);
  const says = (id: string, who: Kid) => seen.json.sessions.find((row: any) => row.id === id).access.find((row: any) => row.memberId === who.id);
  assert.deepEqual(says(wed, ivy), { memberId: ivy.id, allowed: true, reason: '', message: '', left: 1, pool: 'classes' });
  assert.equal(says(adp, ivy).allowed, false);
  assert.match(says(adp, ivy).message, /ADP and Legacy members/);
  assert.deepEqual(says(adp, max), { memberId: max.id, allowed: true, reason: '', message: '', left: null, pool: says(adp, max).pool });
  assert.equal(says(box, max).reason, 'fitboxing_adult');
  // Online booking off: the preview says the same thing.
  await result(ivy, wed);
  const peek = await api('POST', '/v1/family/class-bookings', { sessionId: adp, memberIds: [ivy.id, max.id] }, ivy.who, { BOOKING_ENABLED: '0' });
  assert.deepEqual(peek.json.booking.results.map((row: any) => [row.result, row.reason]), [['unavailable', 'adp_class'], ['booked', undefined]]);
});

test('the older family route refuses too, and an adult member reads "You"', async () => {
  const ada = await kid('Ada', [STANDARD], { birth: '1990-01-01' });
  const self = token({ role: 'member', platformRole: undefined, email: 'ada@example.test', locationIds: [], familyIds: [ada.family], memberId: ada.id });
  for (const day of [MON, TUE]) assert.equal((await api('POST', `/v1/sessions/${await lesson(day)}/bookings`, { memberIds: [ada.id] }, self)).status, 201);
  const wed = await lesson(WED);
  const no = await api('POST', `/v1/sessions/${wed}/bookings`, { memberIds: [ada.id], accessReason: 'please let me in' }, self);
  assert.deepEqual([no.status, no.json.error.code], [409, 'class_access'], 'a family cannot give itself a reason');
  assert.match(no.json.error.message, /^You have already booked both classes/);
  assert.equal((await api('POST', '/v1/class-bookings', { sessionId: wed, memberId: ada.id }, self)).json.error.code, 'class_access');
  assert.equal((await one(`select count(*)::int as n from class_access_overrides`)).n, 0);
});

test('two presses at the same time never give a third class', async () => {
  for (let round = 0; round < 5; round++) {
    const ivy = await kid('Ivy', [STANDARD]);
    await result(ivy, await lesson(MON));
    const ids = await Promise.all([TUE, WED, THU, FRI].map(day => lesson(day)));
    const all = await Promise.all([
      ...ids.map(id => family(ivy, id).then(res => res.json.booking.results[0].result)),
      ...ids.map(id => api('POST', `/v1/sessions/${id}/bookings`, { memberIds: [ivy.id] }, ivy.who).then(res => res.status === 201 ? 'booked' : 'unavailable')),
    ]);
    assert.equal(all.filter(row => row === 'booked').length, 1, JSON.stringify(all));
    assert.equal((await one(`select count(*)::int as n from bookings where member_id = $1 and status = 'booked'`, [ivy.id])).n, 2);
  }
});

// ---------------------------------------------------------------------------
// Staff.
// ---------------------------------------------------------------------------

test('staff see the same limit, and can book once with a short reason that is kept', async () => {
  const ivy = await kid('Ivy', [STANDARD]);
  const [mon, tue, wed, thu] = [await lesson(MON), await lesson(TUE), await lesson(WED), await lesson(THU)];
  for (const id of [mon, tue]) assert.equal((await desk(id, ivy.id)).status, 201);
  const asked = await desk(wed, ivy.id);
  assert.deepEqual([asked.status, asked.json.error.code], [409, 'class_access_reason']);
  assert.equal(asked.json.error.message, 'Ivy Test: Class 3 this week. The membership gives 2. Write a short reason to book anyway.');
  assert.equal((await desk(wed, ivy.id, { accessReason: 'ok' })).json.error.code, 'class_access_reason');
  assert.equal((await desk(wed, ivy.id, { accessReason: 'Makeup for last week' })).status, 201);
  const kept = await one(`select * from class_access_overrides`);
  assert.deepEqual([kept.member_id, kept.session_id, kept.rule, kept.staff_reason, kept.actor_email, kept.actor_role], [ivy.id, wed, 'week_limit', 'Makeup for last week', 'desk@example.test', 'front_desk']);
  assert.equal((await desk(thu, ivy.id)).json.error.code, 'class_access_reason', 'the reason was for one class only');
  assert.equal((await api('POST', '/v1/bookings', { sessionId: thu, memberIds: [ivy.id] })).json.error.code, 'class_access_reason');
  assert.equal((await api('POST', '/v1/bookings', { sessionId: thu, memberIds: [ivy.id], accessReason: 'Trying it out' })).status, 201);
  assert.equal((await api('POST', '/v1/class-bookings', { sessionId: await lesson(FRI, { title: 'LVLUP - LEGACY' }), memberId: ivy.id })).json.error.code, 'class_access_reason');
});

test('one student without a reason stops the whole group, and nobody is booked', async () => {
  const ivy = await kid('Ivy', [STANDARD]);
  const max = await kid('Max', ['LVLUP Athlete Development Program']);
  const adp = await lesson(TUE, { title: 'LVLUP Athlete Development' });
  assert.equal((await api('POST', '/v1/bookings', { sessionId: adp, memberIds: [max.id, ivy.id] })).status, 409);
  assert.equal((await one(`select count(*)::int as n from bookings`)).n, 0);
});

test('a missed class stays used until staff cancel the booking', async () => {
  const ivy = await kid('Ivy', [STANDARD]);
  const [mon, tue, wed] = [await lesson(MON), await lesson(TUE), await lesson(WED)];
  for (const id of [mon, tue]) await result(ivy, id);
  for (const missed of ['no_show', 'released']) {
    await pool.query(`update bookings set status = $2 where session_id = $1`, [mon, missed]);
    assert.equal((await result(ivy, wed)).reason, 'week_limit', missed);
  }
  const { id } = await one(`select id from bookings where session_id = $1`, [mon]);
  await api('POST', `/v1/bookings/${id}/cancel`, {}, ivy.who);
  assert.equal(await status(mon, ivy.id), 'released', 'a family cannot undo a missed class');
  assert.equal((await api('POST', `/v1/bookings/${id}/cancel`, {})).status, 200);
  assert.equal(await status(mon, ivy.id), 'cancelled');
  assert.equal((await result(ivy, wed)).result, 'booked');
});

// ---------------------------------------------------------------------------
// The waitlist.
// ---------------------------------------------------------------------------

test('moving up passes over a student whose week is full, and they keep their place', async () => {
  const [ada, ivy, ben] = [await kid('Ada', ['Tiger Leaders']), await kid('Ivy', [STANDARD]), await kid('Ben', [STANDARD])];
  const full = await lesson(FRI, { capacity: 1 });
  const seat = await result(ada, full);
  assert.equal((await result(ivy, full)).result, 'waitlisted');
  assert.equal((await result(ben, full)).result, 'waitlisted');
  // A waitlist spot is not a class yet, so Ivy can still fill her week.
  for (const day of [MON, TUE]) assert.equal((await result(ivy, await lesson(day))).result, 'booked');
  const gone = await api('POST', `/v1/bookings/${seat.bookingId}/cancel`, {});
  assert.equal(await status(full, ben.id), 'booked');
  assert.equal(await status(full, ivy.id), 'waitlist');
  assert.ok(gone.json.promotedBookingId);
  const waiting = (await api('GET', `/v1/schedule/sessions/${full}/roster`)).json.roster.find((row: any) => row.memberId === ivy.id);
  assert.equal(waiting.accessNote, 'Class 3 this week. The membership gives 2.');
  // Nobody left who may move up: the seat stays open.
  const bens = await one(`select id from bookings where session_id = $1 and member_id = $2`, [full, ben.id]);
  assert.equal((await api('POST', `/v1/class-bookings/${bens.id}/cancel`, {})).json.promotedBookingId, null);
  assert.equal(await status(full, ivy.id), 'waitlist');
});

test('a student staff allowed on the waitlist still moves up', async () => {
  const [ada, ivy] = [await kid('Ada', ['Tiger Leaders']), await kid('Ivy', [STANDARD])];
  const full = await lesson(FRI, { capacity: 1 });
  const seat = await result(ada, full);
  for (const day of [MON, TUE]) await result(ivy, await lesson(day));
  assert.equal((await result(ivy, full)).reason, 'week_limit', 'the waitlist follows the same rule');
  assert.equal((await desk(full, ivy.id, { accessReason: 'Last spot before testing' })).json.bookings[0].status, 'waitlist');
  await api('POST', `/v1/bookings/${seat.bookingId}/cancel`, {});
  assert.equal(await status(full, ivy.id), 'booked');
});

// ---------------------------------------------------------------------------
// The door.
// ---------------------------------------------------------------------------

test('nobody is turned away at the door, and staff see a note', async () => {
  const ivy = await kid('Ivy', [STANDARD]);
  const [a, b, c] = [await lesson(today, { time: '08:00' }), await lesson(today, { time: '09:00' }), await lesson(today, { time: '10:00' })];
  const punch = (sessionId?: string, who = ivy) => api('POST', '/v1/checkins', { memberId: who.id, locationId: 'waunakee', source: 'staff', ...(sessionId ? { sessionId } : {}) });
  assert.equal((await punch(a)).json.accessNote, undefined);
  // Written here, because at night this class is over and nobody can book it.
  await pool.query(`insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, 'booked')`, [b, ivy.id]);
  assert.equal((await punch(b)).json.accessNote, undefined, 'a booking and its check-in are one class');
  const third = await punch(c);
  assert.deepEqual([third.status, third.json.result, third.json.accessNote], [201, 'recorded', 'Class 3 this week. The membership gives 2.']);
  assert.equal((await punch(c)).json.accessNote, 'Class 3 this week. The membership gives 2.', 'the second tap says it again');
  const row = async (sessionId: string) => (await api('GET', `/v1/schedule/sessions/${sessionId}/roster`)).json.roster[0];
  await pool.query(`insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, 'booked')`, [c, ivy.id]);
  assert.equal((await row(c)).accessNote, 'Class 3 this week. The membership gives 2.');
  assert.equal((await row(b)).accessNote, '');
  await pool.query(`insert into class_access_overrides (member_id, session_id, location_id, rule, staff_reason, actor_email, actor_role) values ($1, $2, 'waunakee', 'week_limit', 'Makeup', 'pat@example.test', 'front_desk')`, [ivy.id, c]);
  assert.equal((await row(c)).accessNote, 'Allowed by pat@example.test: Makeup');
  const adp = await lesson(today, { time: '11:00', title: 'LVLUP Athlete Development' });
  const ben = await kid('Ben', [STANDARD]);
  assert.equal((await punch(adp, ben)).json.accessNote, 'This class is for ADP and Legacy members only.');
});

test('the class list, the kiosk, and a check-in the system wrote give the same note', async () => {
  const ivy = await kid('Ivy', [STANDARD]);
  const [a, b, c] = [await lesson(today, { time: '00:01' }), await lesson(today, { time: '00:02' }), await lesson(today, { time: '00:10' })];
  await pool.query(`update class_sessions set starts_at = greatest(starts_at, now()), ends_at = greatest(ends_at, now()) + interval '1 hour' where id = $1`, [c]);
  for (const id of [a, b]) {
    assert.equal((await api('POST', '/v1/attendance', { memberId: ivy.id, locationId: 'waunakee', attendedOn: today, sessionId: id })).json.accessNote, undefined);
  }
  await pool.query(`insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, 'booked')`, [c, ivy.id]);
  const kiosk = (who: string) => api('POST', '/v1/check-ins/family', { familyId: ivy.family, locationId: 'waunakee', source: 'kiosk', sessionId: c }, who);
  assert.equal((await kiosk(DESK)).json.checkedIn[0]?.accessNote, 'Class 3 this week. The membership gives 2.');
  await pool.query(`delete from attendance where session_id = $1`, [c]);
  const mine = await kiosk(ivy.who);
  assert.equal(mine.json.checkedIn.length, 1);
  assert.equal('accessNote' in mine.json.checkedIn[0], false, 'a family does not read the staff note');
});

test('a check-in with no class picked counts for nothing, but says when the week is full', async () => {
  const ivy = await kid('Ivy', [STANDARD]);
  const day = MON;
  const beforeToday = mondayOf(today);
  await pool.query(`insert into checkins (member_id, family_id, location_id, checkin_on, source, dedupe_key) values ($1, $2, 'waunakee', $3, 'staff', 'k1'), ($1, $2, 'waunakee', $4, 'staff', 'k2')`, [ivy.id, ivy.family, day, TUE]);
  for (const on of [WED, THU]) assert.equal((await result(ivy, await lesson(on))).result, 'booked');
  // Two classes this week copied from GymDesk by name. Today is left free, so the note is about the week.
  const others = [0, 1, 2, 3, 4, 5, 6].map(n => addDays(beforeToday, n)).filter(on => on !== today).slice(0, 2);
  for (const [n, on] of others.entries()) {
    for (const time of ['17:00', '18:00']) await pool.query(`insert into imported_checkins (location_id, member_id, gymdesk_ref, checkin_on, checkin_time, class_name) values ('waunakee', $1, $2, $3, $4, 'LVLUP - Beginners')`, [ivy.id, `r${n}${time}`, on, time]);
  }
  const punch = await api('POST', '/v1/checkins', { memberId: ivy.id, locationId: 'waunakee', source: 'staff' });
  assert.equal(punch.json.accessNote, 'Already has 2 classes this week. The membership gives 2.');
});

test('a GymDesk check-in counts once a day, and not beside the booking it belongs to', async () => {
  const ivy = await kid('Ivy', [STANDARD]);
  await result(ivy, await lesson(MON));
  const copy = (ref: string, on: string, name: string | null) => pool.query(`insert into imported_checkins (location_id, member_id, gymdesk_ref, checkin_on, class_name) values ('waunakee', $1, $2, $3, $4)`, [ivy.id, ref, on, name]);
  await copy('a', MON, 'LVLUP - Beginners');
  await copy('b', TUE, null);
  await copy('c', TUE, 'Movie Night');
  assert.equal((await loadStudents(pool, [ivy.id], MON, MON)).get(ivy.id)!.visits.length, 1);
  await copy('d', WED, 'LVLUP Tigers');
  assert.equal((await result(ivy, await lesson(FRI))).reason, 'week_limit');
});

// ---------------------------------------------------------------------------
// Dates.
// ---------------------------------------------------------------------------

test('weeks turn at midnight in Chicago, also when the clocks change', async () => {
  for (const [sunday, monday] of [['2027-03-14', '2027-03-15'], ['2027-11-07', '2027-11-08']]) {
    const ivy = await kid('Ivy', [STANDARD]);
    const start = addDays(monday, -7);
    for (const [day, time] of [[start, '00:05'], [sunday, '23:55']]) {
      await pool.query(`insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, 'booked')`, [await lesson(day, { time }), ivy.id]);
    }
    const [inside, after] = [await lesson(sunday, { time: '12:00' }), await lesson(monday, { time: '00:05' })];
    const classes = await loadClasses(pool, [inside, after]);
    assert.deepEqual([classes.get(inside)!.day, classes.get(after)!.day], [sunday, monday]);
    const student = async (day: string) => (await loadStudents(pool, [ivy.id], day, day)).get(ivy.id)!;
    assert.equal(decide(await student(sunday), classes.get(inside)!).rule, 'week_limit', sunday);
    assert.equal(decide(await student(monday), classes.get(after)!).rule, '', monday);
  }
});

test('a plan change that waits for its day opens ADP from that day on', async () => {
  const ivy = await kid('Ivy', [STANDARD]);
  const plan = next();
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, 'waunakee', 'LVLUP Athlete Development Program', 'leadership', 9000, 'monthly')`, [plan]);
  await pool.query(`insert into membership_transfers (membership_id, to_plan_id, to_location_id, effective_on, applied_at) values ($1, $2, 'waunakee', $3, null)`, [ivy.membership, plan, WED]);
  assert.equal((await result(ivy, await lesson(TUE, { title: 'LVLUP Athlete Development' }))).reason, 'adp_class');
  assert.equal((await result(ivy, await lesson(WED, { title: 'LVLUP Athlete Development' }))).result, 'booked');
});

test('a trial has no limit, and a plan only in the CRM is found by its own name', async () => {
  const ivy = await kid('Ivy', [STANDARD], { status: 'trial' });
  for (const day of [MON, TUE, WED]) assert.equal((await result(ivy, await lesson(day))).result, 'booked');
  const eli = await kid('Eli', ['x']);
  await pool.query(`delete from imported_billing_schedules where membership_id = $1`, [eli.membership]);
  await pool.query(`update plans set name = 'Black Belt Journey - Flex (Fees)' where id = (select plan_id from memberships where id = $1)`, [eli.membership]);
  for (const day of [MON, TUE]) await result(eli, await lesson(day));
  assert.equal((await result(eli, await lesson(WED))).reason, 'week_limit');
});

// ---------------------------------------------------------------------------
// Settings.
// ---------------------------------------------------------------------------

const PAGE = '/v1/settings/waunakee/class-access';

test('the lists show what is in use, what to check, and what is not set yet', async () => {
  await kid('Zed', ['Zebra Plan']);
  await lesson(TUE, { title: 'Movie Night' });
  await lesson(TUE);
  const page = await api('GET', PAGE, undefined, OWNER);
  assert.equal(page.status, 200, JSON.stringify(page.json));
  assert.equal(page.json.can.change, true);
  const plan = page.json.plans.find((row: any) => row.name === 'Zebra Plan');
  assert.deepEqual([plan.state, plan.group, plan.perWeek, plan.students], ['new', null, null, 1]);
  const flex = page.json.plans.find((row: any) => row.key === 'black belt journey - flex (fees)');
  assert.deepEqual([flex.state, flex.group, flex.perWeek], ['guess', 'standard', 2]);
  assert.ok(flex.students > 1);
  assert.equal(page.json.plans.some((row: any) => row.name === 'Imported 1'), false, 'the name on the billing line wins');
  assert.deepEqual(page.json.classes.map((row: any) => [row.title, row.state, row.kind, row.upcoming]), [['Movie Night', 'new', null, 1], ['LVLUP - Beginners', 'guess', 'regular', 1]]);
});

test('an owner sets a row, it is marked checked, the rule follows it, and History keeps it', async () => {
  const zed = await kid('Zed', ['Zebra Plan']);
  const page = (await api('GET', PAGE, undefined, OWNER)).json;
  const send = (body: object, who = OWNER) => api('PATCH', PAGE, { version: page.version, ...body }, who);
  assert.equal((await send({ plans: [{ key: 'zebra plan', group: 'standard', perWeek: 1 }] }, LEAD)).json.error.code, 'owner_only');
  assert.equal((await send({ plans: [{ key: 'zebra plan', group: 'gold', perWeek: 1 }] })).status, 400);
  for (const perWeek of [0, 15, 1.5, '2', undefined]) assert.equal((await send({ plans: [{ key: 'zebra plan', group: 'standard', perWeek }] })).status, 400, String(perWeek));
  assert.equal((await send({ plans: [{ key: 'nobody has this', group: 'standard', perWeek: 1 }] })).status, 404);
  const saved = await send({ plans: [{ key: 'zebra plan', group: 'standard', perWeek: 1 }] });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(saved.json.plans.find((row: any) => row.key === 'zebra plan').state, 'checked');
  assert.equal((await send({ plans: [{ key: 'zebra plan', group: 'standard', perWeek: 3 }] })).json.error.code, 'stale', 'an old screen');
  await result(zed, await lesson(MON));
  assert.equal((await result(zed, await lesson(TUE))).reason, 'week_limit');
  const history = (await api('GET', '/v1/settings/waunakee/history', undefined, OWNER)).json.history;
  assert.deepEqual([history[0].section, history[0].subject, history[0].changes[0]], ['memberships', 'Zebra Plan', { key: 'Classes it gives', from: 'Not set yet', to: 'Standard, 1 a week' }]);
  await pool.query(`delete from class_access_plans where name_key = 'zebra plan'`);
});

test('a class is set once, and a new series with the same title is the same kind', async () => {
  await lesson(TUE, { title: 'Night Movers' });
  const page = (await api('GET', PAGE, undefined, OWNER)).json;
  const row = { key: 'night movers', kind: 'adp', counts: true };
  assert.equal((await api('PATCH', PAGE, { version: page.version, classes: [{ ...row, counts: 'yes' }] }, OWNER)).status, 400);
  assert.equal((await api('PATCH', PAGE, { version: page.version, classes: [row] }, OWNER)).status, 200);
  const made = await api('POST', '/v1/schedule/templates', {
    locationId: 'waunakee', program: 'taekwondo', title: 'Night  Movers', weekdays: [0, 1, 2, 3, 4, 5, 6], startLocal: '19:00', durationMin: 45, capacity: 20, waitlistCapacity: 4, instructors: ['Casey Coach'], from: MON, through: SUN, startsOn: MON,
  }, OWNER);
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const { id } = await one(`select id from class_sessions where template_id = $1 and occurrence_on = $2`, [made.json.id, WED]);
  assert.equal((await result(await kid('Ivy', [STANDARD]), String(id))).reason, 'adp_class');
  await pool.query(`delete from class_access_titles where title_key = 'night movers'`);
});

test('the preview names who it would stop, and turning on needs the list the owner just read', async () => {
  await limitsOn('waunakee', false);
  const [ivy, max, ben] = [await kid('Ivy', [STANDARD]), await kid('Max', ['Legacy Training Team']), await kid('Ben', [STANDARD])];
  // Inside the next 14 days, whatever day today is: the coming week.
  for (const day of [MON, TUE, WED]) {
    const id = await lesson(day);
    for (const who of [ivy, max]) assert.equal((await desk(id, who.id)).status, 201);
  }
  await desk(await lesson(THU, { title: 'LVLUP Athlete Development' }), ben.id);
  const look = (await api('GET', PAGE + '/preview', undefined, LEAD)).json;
  assert.deepEqual([look.counts.students, look.counts.pastLimit, look.counts.closedClass, look.counts.booked], [2, 1, 1, 3]);
  assert.deepEqual(look.students.map((row: any) => [row.name, row.seats.map((seat: any) => seat.why)]), [
    ['Ben Test', ['This class is for ADP and Legacy members only.']], ['Ivy Test', ['Class 3 this week. The membership gives 2.']],
  ]);
  const turn = (body: object, who = OWNER) => api('POST', PAGE + '/switch', body, who);
  assert.equal((await turn({ on: true, seen: look.seen }, LEAD)).json.error.code, 'owner_only');
  assert.equal((await turn({ on: true })).json.error.code, 'look_again');
  await desk(await lesson(FRI, { title: 'LVLUP - LEGACY' }), ivy.id);
  assert.equal((await turn({ on: true, seen: look.seen })).json.error.code, 'look_again', 'a booking since then');
  assert.equal((await one(`select class_limits_on as on from locations where id = 'waunakee'`)).on, false);
  const fresh = (await api('GET', PAGE + '/preview', undefined, OWNER)).json;
  const on = await turn({ on: true, seen: fresh.seen });
  assert.deepEqual([on.status, on.json.on], [200, true]);
  assert.equal((await one(`select count(*)::int as n from bookings where status = 'booked'`)).n, 8, 'nobody lost a class');
  assert.equal((await one(`select count(*)::int as n from locations where class_limits_on`)).n, 1);
  assert.equal((await turn({ on: false })).json.on, false);
  const history = (await api('GET', '/v1/settings/waunakee/history', undefined, OWNER)).json.history;
  assert.deepEqual(history.slice(0, 2).map((row: any) => row.changes[0].to), [false, true]);
});

test('families, the front desk, and another school cannot open these settings', async () => {
  const ivy = await kid('Ivy', [STANDARD]);
  assert.equal((await api('GET', PAGE, undefined, ivy.who)).status, 403);
  assert.equal((await api('GET', PAGE, undefined, token({ platformRole: 'school_lead', locationIds: ['verona'], access: { ...presetAccess('manager'), settings: true } }))).status, 403);
  assert.equal((await api('GET', PAGE + '/preview', undefined, DESK)).status, 403);
  assert.equal((await api('GET', PAGE, undefined, LEAD)).json.can.change, false);
});

// ---------------------------------------------------------------------------
// LEGACY, Competition Team, and Tiger Leaders classes.
// ---------------------------------------------------------------------------

const ADP = 'LVLUP Athlete Development Program';
const LEGACY = 'Grandfathered Monthly LEGACY Membership Fees';
const TIGERS = '2. Tiger Leaders Team';
const TEAM = '2026-2027 Competition Team (ADP members)';

test('each closed class opens only for its own plan, whatever else the student has', async () => {
  const classes = {
    adp: await lesson(TUE, { title: 'LVLUP Athlete Development (XMA)' }), legacy: await lesson(TUE, { title: 'LVLUP - LEGACY', time: '18:00' }),
    team: await lesson(TUE, { title: 'Competition Team Class', time: '19:00' }), tigers: await lesson(TUE, { title: 'Tiger Leaders', time: '16:00' }),
  };
  const open = async (plans: string[], over = {}) => {
    const who = await kid('Kit', plans, over);
    const says = [];
    for (const [name, id] of Object.entries(classes)) says.push((await result(who, id)).result === 'booked' ? name : '');
    return says.filter(Boolean).join(' ');
  };
  assert.equal(await open([STANDARD]), '');
  assert.equal(await open([ADP]), 'adp');
  assert.equal(await open(['Leadership Supplement from previous prepaid membership']), 'adp');
  assert.equal(await open([LEGACY]), 'adp legacy');
  assert.equal(await open([STANDARD, 'Legacy Upgrade']), 'adp legacy');
  assert.equal(await open([STANDARD, TEAM]), 'team');
  assert.equal(await open([ADP, TEAM]), 'adp team');
  assert.equal(await open([LEGACY, TEAM]), 'adp legacy team');
  assert.equal(await open([TIGERS]), 'tigers');
  assert.equal(await open(['LVLUP Fitboxing : Unlimited']), '');
  assert.equal(await open([STANDARD, 'Legacy Level 1 Collar Certification']), '', 'a certification is not a Legacy membership');
  assert.equal(await open([]), 'adp', 'no plan has no limit, but these three are only for who has them');
  assert.equal(await open([STANDARD], { status: 'trial' }), 'adp');
  assert.equal(await open(['Summer Special']), 'adp legacy team tigers', 'a plan nobody has set yet closes nothing');
});

test('the Competition Team add-on opens those classes and changes nothing else, and they use up no class', async () => {
  const ivy = await kid('Ivy', [STANDARD, TEAM]);
  for (const day of [MON, TUE, WED]) assert.equal((await result(ivy, await lesson(day, { title: 'LVLUP - Competition Team' }))).result, 'booked');
  for (const day of [MON, TUE]) assert.equal((await result(ivy, await lesson(day, { time: '18:00' }))).result, 'booked');
  const third = await result(ivy, await lesson(WED, { time: '18:00' }));
  assert.deepEqual([third.reason, third.week.limit, third.week.used], ['week_limit', 2, 2]);
  assert.equal((await result(ivy, await lesson(THU, { title: 'LVLUP - Competition Team' }))).result, 'booked', 'also when the week is full');
  const only = await kid('Tam', [TEAM]);
  assert.equal((await result(only, await lesson(FRI, { title: 'LVLUP - Competition Team' }))).result, 'booked');
  // A certification beside a Standard membership does not lift the limit.
  const ben = await kid('Ben', [STANDARD, 'Legacy Level 1 Collar Certification']);
  for (const day of [MON, TUE]) await result(ben, await lesson(day));
  assert.equal((await result(ben, await lesson(WED))).reason, 'week_limit');
});

test('families read why, and what they can do instead', async () => {
  const says = async (plans: string[], title: string) => { const row = await result(await kid('Ivy', plans), await lesson(WED, { title })); return [row.reason, row.message]; };
  assert.deepEqual(await says([STANDARD], 'LVLUP - LEGACY'), ['legacy_class', 'This class is for Legacy members. Ivy can book a regular class. Ask the front desk about joining Legacy.']);
  assert.deepEqual(await says([ADP], 'LVLUP - LEGACY'), ['legacy_class', 'This class is for Legacy members. Ivy can book any regular or ADP class. Ask the front desk about joining Legacy.']);
  assert.deepEqual(await says([LEGACY], 'Competition Team Class'), ['competition_class', 'This class is for the Competition Team. Ivy can book any regular or ADP class. Ask the front desk about joining the team.']);
  assert.deepEqual(await says(['LVLUP Fitboxing : Unlimited'], 'Tiger Leaders'), ['tigers_class', 'This class is for Tiger Leaders. Ivy can book a Fitboxing class. Ask the front desk about joining Tiger Leaders.']);
  const full = await kid('Ivy', [STANDARD]);
  for (const day of [MON, TUE]) await result(full, await lesson(day));
  assert.equal((await result(full, await lesson(WED, { title: 'LVLUP Athlete Development' }))).message,
    `This class is for ADP and Legacy members. Ivy can book a regular class again from ${longDay(LATER)}. Ask the front desk about joining ADP.`);
  const ivy = await kid('Ivy', [ADP]);
  const team = await lesson(THU, { title: 'Competition Team Class' });
  assert.equal((await desk(team, ivy.id)).json.error.message, 'Ivy Test: This class is only for students with the Competition Team add-on. Write a short reason to book anyway.');
  assert.equal((await desk(team, ivy.id, { accessReason: 'Trying out for the team' })).status, 201);
  assert.equal((await one(`select rule from class_access_overrides where session_id = $1`, [team])).rule, 'competition_class');
});

// ---------------------------------------------------------------------------
// With the switch off, and at Go Ninja.
// ---------------------------------------------------------------------------

test('canceling a missed class changes nothing while the switch is off, and never at Go Ninja', async () => {
  await limitsOn('waunakee', false);
  for (const school of ['waunakee', 'goninjaW']) {
    const ivy = await kid('Ivy', [STANDARD], { school });
    for (const missed of ['released', 'no_show']) {
      const id = await lesson(MON, { school, time: missed === 'released' ? '17:00' : '18:00' });
      const seat = (await desk(id, ivy.id)).json.bookings[0].id;
      await pool.query(`update bookings set status = $2 where id = $1`, [seat, missed]);
      const first = await api('POST', `/v1/bookings/${seat}/cancel`, {});
      assert.deepEqual([first.status, first.json], [200, { cancelled: true, promotedBookingId: null }]);
      const second = await api('POST', `/v1/class-bookings/${seat}/cancel`, {});
      assert.deepEqual([second.status, second.json], [200, { cancelled: true, wasActive: false, sessionId: id, promotedBookingId: null, charged: false }]);
      assert.equal(await status(id, ivy.id), missed, school);
    }
  }
});

test('with the switch off the waitlist works as before, and no answer has a new field', async () => {
  await limitsOn('waunakee', false);
  const [ada, ivy, ben] = [await kid('Ada', [STANDARD]), await kid('Ivy', [STANDARD]), await kid('Ben', [STANDARD])];
  const full = await lesson(FRI, { capacity: 1 });
  await result(ada, full);
  await result(ivy, full);
  await pool.query(`update class_sessions set capacity = 2 where id = $1`, [full]);
  assert.equal((await result(ivy, full)).result, 'already');
  assert.equal((await result(ben, full)).result, 'booked', 'the seat is not kept for the one waiting');
  assert.equal(await status(full, ivy.id), 'waitlist');
  const roster = (await api('GET', `/v1/schedule/sessions/${full}/roster`)).json.roster[0];
  assert.deepEqual(['missed' in roster, 'accessNote' in roster], [false, false]);
  await api('POST', `/v1/schedule/sessions/${full}/cancel`, {});
  assert.equal('limited' in (await api('POST', `/v1/schedule/sessions/${full}/restore`)).json, false);
});

// ---------------------------------------------------------------------------
// After the last day of a membership.
// ---------------------------------------------------------------------------

test('after the last day the rule of the membership stays, in that week and in later ones', async () => {
  const ivy = await kid('Ivy', [STANDARD]);
  await pool.query(`update memberships set status = 'pending_cancel', ends_on = $2 where id = $1`, [ivy.membership, TUE]);
  for (const day of [MON, TUE]) assert.equal((await result(ivy, await lesson(day))).result, 'booked');
  const [wed, thu, box] = [await lesson(WED), await lesson(THU, { title: 'LVLUP Athlete Development' }), await lesson(FRI, { title: 'Fitboxing' })];
  const check = async (when: string) => {
    assert.deepEqual([(await result(ivy, wed)).reason, (await result(ivy, thu)).reason, (await result(ivy, box)).reason], ['week_limit', 'adp_class', 'fitboxing_class'], when);
  };
  await check('still in its notice');
  for (const n of [0, 1]) assert.equal((await result(ivy, await lesson(addDays(LATER, n)))).result, 'booked');
  assert.equal((await result(ivy, await lesson(addDays(LATER, 2)))).reason, 'week_limit', 'the week after');
  await pool.query(`update memberships set status = 'cancelled', next_bill_on = null where id = $1`, [ivy.membership]);
  await pool.query(`update imported_billing_schedules set schedule_status = 'cancelled' where membership_id = $1`, [ivy.membership]);
  await check('after the daily job ended it');
});

test('the membership that ended last decides, with the add-ons it had at the end', async () => {
  const end = async (who: Kid, membership: string, on: string) => {
    await pool.query(`update memberships set status = 'cancelled', started_on = '2026-01-01', ends_on = $2 where id = $1`, [membership, on]);
    await pool.query(`update imported_billing_schedules set schedule_status = 'cancelled' where membership_id = $1`, [membership]);
  };
  const adp = await lesson(WED, { title: 'LVLUP Athlete Development' });
  // ADP long ago, Standard at the end.
  const ivy = await kid('Ivy', [ADP]);
  const later = await kid('Gone', [STANDARD]);
  await pool.query(`update membership_members set member_id = $2 where membership_id = $1`, [later.membership, ivy.id]);
  await end(ivy, ivy.membership, '2026-06-30');
  await end(ivy, later.membership, '2026-12-01');
  assert.equal((await result(ivy, adp)).reason, 'adp_class');
  // One membership: an ADP add-on that stopped months before the Standard line.
  const ben = await kid('Ben', [STANDARD, 'LVLUP - ADP Add-On']);
  await pool.query(`update imported_billing_schedules set schedule_status = 'cancelled', gymdesk_next_bill_on = '2026-07-01' where membership_id = $1 and plan_name like '%ADP%'`, [ben.membership]);
  await end(ben, ben.membership, '2026-12-01');
  assert.equal((await result(ben, adp)).reason, 'adp_class');
  // Stopped together: the add-on counts.
  const max = await kid('Max', [STANDARD, 'LVLUP - ADP Add-On']);
  await end(max, max.membership, '2026-12-01');
  assert.equal((await result(max, adp)).result, 'booked');
  // A trial starts fresh, and so does a new membership.
  const eli = await kid('Eli', [STANDARD]);
  await end(eli, eli.membership, '2026-12-01');
  const again = await kid('New', [STANDARD], { status: 'trial' });
  await pool.query(`update membership_members set member_id = $2 where membership_id = $1`, [again.membership, eli.id]);
  for (const day of [MON, TUE, WED]) assert.equal((await result(eli, await lesson(day))).result, 'booked');
});

test('an add-on billed much later or much sooner never hides the membership after it ends', async () => {
  const YEARLY = addDays(today, 220);
  const due = (who: Kid, name: string, on: string) => pool.query(`update imported_billing_schedules set gymdesk_next_bill_on = $3 where membership_id = $1 and plan_name = $2`, [who.membership, name, on]);
  const end = (who: Kid) => endMembership(pool, { membershipId: who.membership, endsOn: today, today });
  const [adp, team] = [await lesson(FRI, { title: 'LVLUP Athlete Development' }), await lesson(FRI, { title: 'Competition Team Class', time: '18:00' })];
  // The team add-on is due in the summer, the membership in five days. Then the other way around.
  for (const [main, extra] of [[addDays(today, 5), YEARLY], [YEARLY, addDays(today, 5)]]) {
    const ivy = await kid('Ivy', [STANDARD, TEAM]);
    await due(ivy, STANDARD, main);
    await due(ivy, TEAM, extra);
    const rule = async (when: string) => {
      const facts = (await loadStudents(pool, [ivy.id], MON, MON)).get(ivy.id)!;
      const says = (cls: string) => loadClasses(pool, [cls]).then(found => decide(facts, found.get(cls)!));
      assert.equal((await says(await lesson(MON))).limit, 2, when);
      assert.deepEqual([(await says(adp)).rule, (await says(team)).rule], ['adp_class', ''], when);
    };
    await rule('before the end');
    await end(ivy);
    await rule('after the end');
    for (const day of [MON, TUE]) assert.equal((await result(ivy, await lesson(day))).result, 'booked');
    assert.equal((await result(ivy, await lesson(WED))).reason, 'week_limit');
    assert.equal((await result(ivy, adp)).reason, 'adp_class');
    assert.equal((await result(ivy, team)).result, 'booked');
  }
  // Fitboxing on the same membership does not hide it either.
  const box = 'LVLUP Fitboxing : Unlimited';
  const ben = await kid('Ben', [STANDARD, box]);
  await due(ben, box, YEARLY);
  await end(ben);
  assert.equal((await result(ben, await lesson(MON))).result, 'booked');
  assert.equal((await result(ben, await lesson(TUE, { title: 'Fitboxing' }))).result, 'booked');
  // An add-on that stopped long before the end is gone, also on a yearly membership.
  const max = await kid('Max', [STANDARD, TEAM]);
  await due(max, STANDARD, YEARLY);
  await due(max, TEAM, addDays(today, -90));
  await end(max);
  assert.equal((await result(max, team)).reason, 'competition_class');
});

// ---------------------------------------------------------------------------
// Room in the week again.
// ---------------------------------------------------------------------------

/** A class with one seat that Ivy waits for. Her week is full, and the seat is open. */
async function passedOver(others: string[] = []) {
  const [ada, ivy] = [await kid('Ada', [TIGERS]), await kid('Ivy', [STANDARD])];
  const full = await lesson(FRI, { capacity: 1 });
  const seat = await result(ada, full);
  assert.equal((await result(ivy, full)).result, 'waitlisted');
  const rest: Kid[] = [];
  for (const name of others) { const who = await kid(name, [STANDARD]); await result(who, full); rest.push(who); }
  const [mon, tue] = [await result(ivy, await lesson(MON)), await result(ivy, await lesson(TUE))];
  assert.deepEqual([mon.result, tue.result], ['booked', 'booked']);
  return { ada, ivy, full, rest, mon: mon.bookingId as string, tue: tue.bookingId as string, open: () => api('POST', `/v1/bookings/${seat.bookingId}/cancel`, {}) };
}

test('a student who gets room in the week again gets the open seat they wait for', async () => {
  for (const path of ['/v1/bookings', '/v1/class-bookings']) {
    for (const who of ['family', 'staff']) {
      const at = await passedOver();
      await at.open();
      assert.equal(await status(at.full, at.ivy.id), 'waitlist', 'her week is full');
      assert.equal((await api('POST', `${path}/${at.mon}/cancel`, {}, who === 'family' ? at.ivy.who : DESK)).status, 200);
      assert.equal(await status(at.full, at.ivy.id), 'booked', `${who} ${path}`);
      assert.equal((await result(at.ivy, await lesson(WED))).reason, 'week_limit', 'that seat is her second class');
    }
  }
});

test('she also gets it when staff cancel a missed class, or the school calls a class or a day off', async () => {
  const free: Record<string, (at: Awaited<ReturnType<typeof passedOver>>) => Promise<unknown>> = {
    missed: async at => { await pool.query(`update bookings set status = 'no_show' where id = $1`, [at.mon]); return api('POST', `/v1/bookings/${at.mon}/cancel`, {}); },
    'missed, the other path': async at => { await pool.query(`update bookings set status = 'released' where id = $1`, [at.mon]); return api('POST', `/v1/class-bookings/${at.mon}/cancel`, {}); },
    class: async at => api('POST', `/v1/schedule/sessions/${(await one(`select session_id from bookings where id = $1`, [at.mon])).session_id}/cancel`, {}),
    day: () => api('POST', '/v1/schedule/close-day', { locationId: 'waunakee', on: MON }),
  };
  for (const [name, run] of Object.entries(free)) {
    await pool.query(`delete from class_closures`);
    const at = await passedOver();
    await at.open();
    const res = await run(at) as { status: number };
    assert.equal(res.status, 200, name);
    assert.equal(await status(at.full, at.ivy.id), 'booked', name);
  }
});

test('she also gets it when a series no longer runs on that day', async () => {
  const at = await passedOver();
  await at.open();
  const fields = { locationId: 'waunakee', program: 'taekwondo', title: 'LVLUP - Beginners', weekdays: [1, 3], startLocal: '19:00', durationMin: 45, capacity: 20, waitlistCapacity: 4, instructors: ['Casey Coach'] };
  const template = next();
  await pool.query(
    `insert into class_templates (id, location_id, program, title, weekday, weekdays, start_local, duration_min, capacity, waitlist_capacity) values ($1, 'waunakee', 'taekwondo', $2, 1, '{1,3}', '19:00', 45, 20, 4)`,
    [template, fields.title],
  );
  await pool.query(`update class_sessions set template_id = $1, occurrence_on = $2 where id = (select session_id from bookings where id = $3)`, [template, MON, at.mon]);
  const edit = await api('PATCH', `/v1/schedule/templates/${template}`, { ...fields, weekdays: [3], applyTo: 'future', from: today }, OWNER);
  assert.equal(edit.status, 200, JSON.stringify(edit.json));
  assert.equal((await one(`select status from bookings where id = $1`, [at.mon])).status, 'cancelled');
  assert.equal(await status(at.full, at.ivy.id), 'booked');
});

test('open seats go in the order of the waitlist, and only to who may have them', async () => {
  const at = await passedOver(['Ben', 'Cal']);
  const [ben, cal] = at.rest;
  // Ben fills his week too. The seat opens: Cal is the only one who may have it.
  const bens = [await result(ben, await lesson(MON)), await result(ben, await lesson(TUE))];
  await at.open();
  assert.equal(await status(at.full, cal.id), 'booked');
  await pool.query(`update class_sessions set capacity = 2 where id = $1`, [at.full]);
  // Both get room: Ivy waited longer.
  await pool.query(`update bookings set status = 'cancelled' where id = $1`, [at.mon]);
  await api('POST', `/v1/bookings/${bens[0].bookingId}/cancel`, {}, ben.who);
  assert.deepEqual([await status(at.full, at.ivy.id), await status(at.full, ben.id)], ['booked', 'waitlist']);
  assert.equal((await one(`select count(*)::int as n from bookings where session_id = $1 and status = 'booked'`, [at.full])).n, 2);
});

test('one freed class fills one waiting seat, the earlier class', async () => {
  const ivy = await kid('Ivy', [STANDARD]);
  const ada = await kid('Ada', [TIGERS]);
  const waits = [await lesson(THU, { capacity: 1 }), await lesson(FRI, { capacity: 1 })];
  const seats = [];
  for (const id of waits) { seats.push(await result(ada, id)); await result(ivy, id); }
  const mon = await result(ivy, await lesson(MON));
  await result(ivy, await lesson(TUE));
  for (const seat of seats) await api('POST', `/v1/bookings/${seat.bookingId}/cancel`, {});
  await api('POST', `/v1/bookings/${mon.bookingId}/cancel`, {}, ivy.who);
  assert.deepEqual([await status(waits[0], ivy.id), await status(waits[1], ivy.id)], ['booked', 'waitlist']);
});

test('a waiting student who books an open seat gets it, or reads why not', async () => {
  const at = await passedOver();
  await at.open();
  const no = await result(at.ivy, at.full);
  assert.deepEqual([no.result, no.reason], ['unavailable', 'week_limit']);
  // Her membership changes while she waits. Nothing was canceled, so pressing Book is what gives her the seat.
  await pool.query(`update imported_billing_schedules set plan_name = $2 where membership_id = $1`, [at.ivy.membership, ADP]);
  const yes = await result(at.ivy, at.full);
  assert.deepEqual([yes.result, yes.message], ['booked', 'Ivy Test is booked.']);
  assert.equal((await one(`select count(*)::int as n from bookings where session_id = $1 and member_id = $2 and status <> 'cancelled'`, [at.full, at.ivy.id])).n, 1);
  assert.equal((await result(at.ivy, at.full)).result, 'already');
});

test('the older paths and the desk give the seat too, and staff can give it with a reason', async () => {
  for (const path of ['/v1/sessions', '/v1/bookings']) {
    const at = await passedOver();
    await at.open();
    const book = (more = {}) => path === '/v1/sessions' ? desk(at.full, at.ivy.id, more) : api('POST', path, { sessionId: at.full, memberIds: [at.ivy.id], ...more });
    assert.equal((await book()).json.error.code, 'class_access_reason', path);
    const given = await book({ accessReason: 'Last class before testing' });
    assert.deepEqual([given.status, given.json.bookings[0].status], [201, 'booked'], path);
    assert.equal(await status(at.full, at.ivy.id), 'booked');
  }
  const waits = await passedOver();
  assert.equal((await desk(waits.full, waits.ivy.id)).json.error.code, 'already_booked', 'no seat is open');
});

test('canceling a seat in a class that has begun moves nobody up, with the switch on and off', async () => {
  for (const on of [true, false]) {
    for (const path of ['/v1/class-bookings', '/v1/bookings']) {
      await limitsOn('waunakee', on);
      const [ada, ivy] = [await kid('Ada', [TIGERS]), await kid('Ivy', [STANDARD])];
      const cls = await lesson(MON, { capacity: 1 });
      const seat = (await desk(cls, ada.id)).json.bookings[0];
      assert.equal((await desk(cls, ivy.id)).json.bookings[0].status, 'waitlist');
      await pool.query(`update class_sessions set starts_at = now() - interval '2 hours', ends_at = now() - interval '1 hour' where id = $1`, [cls]);
      const res = await api('POST', `${path}/${seat.id}/cancel`, {});
      assert.deepEqual([res.status, res.json.cancelled, res.json.promotedBookingId ?? null], [200, true, null], `${path} ${on}`);
      assert.deepEqual([await status(cls, ada.id), await status(cls, ivy.id)], ['cancelled', 'waitlist'], `${path} ${on}`);
      assert.equal((await loadStudents(pool, [ivy.id], today, today)).get(ivy.id)!.visits.length, 0);
    }
  }
});

test('nobody gets ahead of a waiting student who may have the seat', async () => {
  for (const who of ['member', 'waiting', 'staff', 'refused']) {
    const at = await passedOver(who === 'waiting' ? ['Ben'] : []);
    if (who === 'waiting') for (const day of [MON, TUE]) await result(at.rest[0], await lesson(day));
    await at.open();
    await pool.query(`update imported_billing_schedules set plan_name = $2 where membership_id = $1`, [at.ivy.membership, ADP]);
    const ben = at.rest[0] || await kid('Ben', [STANDARD]);
    if (who === 'refused') for (const day of [MON, TUE]) await result(ben, await lesson(day));
    if (who === 'staff') assert.equal((await desk(at.full, ben.id)).json.bookings[0].status, 'waitlist');
    else assert.equal((await result(ben, at.full)).result, { member: 'waitlisted', waiting: 'already', refused: 'unavailable' }[who], who);
    assert.equal(await status(at.full, at.ivy.id), 'booked', `${who}: Ivy waited first`);
  }
});

test('many at once: no class is overfilled, no week goes past its limit, and nobody waits forever', async () => {
  for (let round = 0; round < 6; round++) {
    const kids = await Promise.all(['Ada', 'Ben', 'Cal', 'Dee', 'Eva', 'Fay'].map(name => kid(name, [STANDARD])));
    const days = [MON, TUE, WED, THU];
    const small = await Promise.all(days.map(day => lesson(day, { capacity: 2 })));
    await Promise.all(kids.flatMap((who, n) => [0, 1, 2].map(k => result(who, small[(n + k) % 4]))));
    const held = async () => (await pool.query(`select b.id, b.session_id, b.member_id, b.status, s.starts_at from bookings b join class_sessions s on s.id = b.session_id where b.session_id = any($1::uuid[]) and b.status in ('booked', 'waitlist')`, [small])).rows;
    const rows = await held();
    // Off and on twice, while the others book and cancel.
    const twice = async (off: () => ReturnType<typeof api>, on: () => ReturnType<typeof api>) => { const said = []; for (const press of [off, on, off, on]) said.push(await press()); return said; };
    const answers = (await Promise.all([
      ...rows.filter((_, n) => n % 2 === round % 2).map((row, n) => api('POST', `/v1/${n % 2 ? 'bookings' : 'class-bookings'}/${row.id}/cancel`, {}, n % 3 ? DESK : kids.find(who => who.id === row.member_id)!.who)),
      ...kids.map((who, n) => family(who, small[(n + 3) % 4])),
      ...kids.map((who, n) => desk(small[(n + round) % 4], who.id)),
      twice(() => api('POST', `/v1/schedule/sessions/${small[round % 4]}/cancel`, {}), () => api('POST', `/v1/schedule/sessions/${small[round % 4]}/restore`)),
      twice(() => api('POST', '/v1/schedule/close-day', { locationId: 'waunakee', on: days[(round + 1) % 4] }), () => api('POST', '/v1/schedule/open-day', { locationId: 'waunakee', on: days[(round + 1) % 4] })),
    ])).flat();
    assert.deepEqual(answers.filter(res => res.status >= 500 || res.json.error?.code === 'conflict').map(res => res.json), [], 'nothing was blocked');
    const now = await held();
    for (const id of small) assert.ok(now.filter(row => row.session_id === id && row.status === 'booked').length <= 2, 'overfilled');
    for (const who of kids) assert.ok(now.filter(row => row.member_id === who.id && row.status === 'booked').length <= 2, 'past the week');
    for (const id of small) {
      const booked = now.filter(row => row.session_id === id && row.status === 'booked').length;
      const could = now.filter(row => row.session_id === id && row.status === 'waitlist' && now.filter(other => other.member_id === row.member_id && other.status === 'booked').length < 2);
      assert.ok(booked === 2 || !could.length, `round ${round}: a seat is open and somebody who may have it still waits`);
    }
  }
});

// ---------------------------------------------------------------------------
// The class list, and a shared membership.
// ---------------------------------------------------------------------------

test('the class list marks a missed class that counts, and canceling it there gives the class back', async () => {
  const [ivy, max, sam] = [await kid('Ivy', [STANDARD]), await kid('Max', [ADP]), await kid('Sam', [STANDARD])];
  const past = await lesson(MON);
  for (const who of [ivy, max, sam]) await desk(past, who.id);
  const list = async () => Object.fromEntries((await api('GET', `/v1/schedule/sessions/${past}/roster`)).json.roster.map((row: any) => [row.firstName, row]));
  assert.equal((await list()).Ivy.missed, false, 'the class is not over');
  await pool.query(`update class_sessions set starts_at = now() - interval '2 hours', ends_at = now() - interval '1 hour' where id = $1`, [past]);
  await pool.query(`insert into attendance (session_id, member_id, location_id, attended_on, status, source) values ($1, $2, 'waunakee', $3, 'present', 'staff')`, [past, sam.id, today]);
  await pool.query(`update bookings set status = 'released' where session_id = $1 and member_id = $2`, [past, ivy.id]);
  const seen = await list();
  assert.deepEqual([seen.Ivy.missed, seen.Max.missed, seen.Sam.missed], [true, false, false]);
  assert.equal((await loadStudents(pool, [ivy.id], today, today)).get(ivy.id)!.visits.length, 1);
  assert.equal((await api('POST', `/v1/bookings/${seen.Ivy.id}/cancel`, {})).json.cancelled, true);
  assert.equal((await list()).Ivy, undefined);
  assert.equal((await loadStudents(pool, [ivy.id], today, today)).get(ivy.id)!.visits.length, 0);
});

test('two students on one membership: the add-on goes to the one on its billing line', async () => {
  const [ivy, sam] = [await kid('Ivy', [STANDARD]), await kid('Sam', [])];
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [ivy.membership, sam.id]);
  const ref = (await one(`select gymdesk_member_id from memberships where id = $1`, [ivy.membership])).gymdesk_member_id;
  await pool.query(`insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, gymdesk_next_bill_on, gymdesk_subscription_id) values ('waunakee', 'g-sam', $1, 'LVLUP - ADP Add-On', 4000, $2, 's-sam')`, [ivy.membership, addDays(today, 20)]);
  const adp = await lesson(TUE, { title: 'LVLUP Athlete Development' });
  await desk(adp, sam.id);
  const shared = async () => (await api('GET', `/v1/settings/waunakee/class-access/preview`, undefined, OWNER)).json.shared;
  await desk(adp, ivy.id, { accessReason: 'not known yet' });
  assert.deepEqual(await shared(), ['Ivy Test', 'Sam Test'], 'nobody can tell whose it is, and the page says so');
  await pool.query(`update members set firebase_student_key = 'gymdesk_' || $2 where id = $1`, [ivy.id, ref]);
  await pool.query(`insert into external_ids (entity_type, entity_id, system, value) values ('member', $1, 'gymdesk', 'g-sam')`, [sam.id]);
  assert.deepEqual(await shared(), []);
  const next = await lesson(WED, { title: 'LVLUP Athlete Development' });
  assert.equal((await result(ivy, next)).reason, 'adp_class');
  assert.equal((await family(sam, next)).json.booking.results[0].result, 'booked');
  await pool.query(`delete from membership_members where membership_id = $1 and member_id = $2`, [ivy.membership, sam.id]);
});

test('the read-only check lists names the two lists do not cover, and no people', async () => {
  const sql = readFileSync(new URL('../../docs/crm/class-limits-check.sql', import.meta.url), 'utf8');
  await kid('Zed', ['Quokka Plan']);
  await lesson(TUE, { title: 'Specialty Class: Board Breaking' });
  await lesson(TUE, { title: 'Movie Night', school: 'goninjaW' });
  const rows = (await pool.query(sql)).rows;
  assert.deepEqual(Object.keys(rows[0]), ['list', 'name', 'schools', 'how_many']);
  assert.ok(rows.some(row => row.list === 'membership' && row.name === 'Quokka Plan' && row.how_many === 1 && row.schools === 'waunakee'));
  assert.ok(rows.some(row => row.list === 'class' && row.name === 'Specialty Class: Board Breaking'));
  assert.equal(rows.some(row => /Movie Night|Zed|Fitboxing$/.test(row.name)), false);
  // An add-on on the same membership as the main plan is listed, because a change of plan takes it away.
  const both = await kid('Zed', [STANDARD, TEAM]);
  const listed = async (list: string) => (await pool.query(sql)).rows.filter(row => row.list === list && row.name === '2026-2027 competition team (adp members) + black belt journey - flex (fees)').map(row => row.how_many);
  const [now, ended] = [await listed('two plans on one membership'), await listed('two plans, ended')];
  assert.ok(now[0] >= 1);
  const plan = next();
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, 'waunakee', $2, 'leadership', 9000, 'monthly')`, [plan, ADP]);
  await pool.query(`insert into membership_transfers (membership_id, to_plan_id, to_location_id, effective_on, applied_at) values ($1, $2, 'waunakee', $3, null)`, [both.membership, plan, WED]);
  const team = async (day: string) => result(both, await lesson(day, { title: 'Competition Team Class' }));
  assert.deepEqual([(await team(TUE)).result, (await team(WED)).reason], ['booked', 'competition_class']);
  await endMembership(pool, { membershipId: both.membership, endsOn: today, today });
  assert.deepEqual([(await listed('two plans on one membership'))[0] ?? 0, (await listed('two plans, ended'))[0]], [now[0] - 1, (ended[0] ?? 0) + 1]);
  assert.doesNotMatch(sql, /insert|update|delete|first_name|last_name/i);
});
