/** LVLUP badges through the Worker: migration 312 and its undo, the switch, who may see whom, the counting from what
 * is on file, character badges, and the reward list. A local database. Every person here is invented, and every date
 * is long past so the day the test runs does not matter. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { factsOf, handleAchievements, newBeltDays, runAchievements } from '../src/achievements.ts';
import { signToken } from '../src/auth.ts';
import { FEATURE_KEYS } from '../src/feature-flags.ts';
import { migrate } from '../src/migrate.ts';
import { isMoneyPath } from '../src/money-schools.ts';
import { familySelfServicePath } from '../src/portal-scope.ts';
import { handleWorkerRequest } from '../worker/src/app.ts';
import { runTimer, AUTO_CHECKIN_CRON } from '../worker/src/timers.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_achievements_test';
const SECRET = 'test-only-secret';
const UP = readFileSync(new URL('../migrations/312_achievements.sql', import.meta.url), 'utf8');
const DOWN = readFileSync(new URL('../migrations/undo/312_achievements.sql', import.meta.url), 'utf8');
const ENV = { AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1' } as never;
let pool: pg.Pool;

const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];
const count = async (table: string) => Number((await one(`select count(*)::int as n from ${table}`)).n);

type Kid = { id: string; family: string };
const kids: Record<string, Kid> = {};
async function family(parentEmail: string): Promise<string> {
  const id = (await one(`insert into families (display_name) values ('Test family') returning id::text as id`)).id;
  const guardian = (await one(`insert into guardians (email, first_name, last_name) values ($1, 'Pat', 'Parent') returning id`, [parentEmail])).id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [id, guardian]);
  return id;
}
async function kid(name: string, familyId: string, school: string, more: { status?: string; startedOn?: string; email?: string } = {}): Promise<Kid> {
  const id = (await one(
    `insert into members (family_id, location_id, first_name, last_name, status, started_on, email) values ($1, $2, $3, 'Testerson', $4::member_status, $5, $6) returning id::text as id`,
    [familyId, school, name, more.status || 'active', more.startedOn || null, more.email || null],
  )).id;
  return (kids[name] = { id, family: familyId });
}
const rank = async (canonical: string) => (await one(`select id from ranks where canonical_id = $1`, [canonical])).id;
let refs = 0;
const history = (member: string, school: string, day: string) => pool.query(
  `insert into imported_checkins (location_id, gymdesk_member_id, member_id, gymdesk_ref, checkin_on, class_name) values ($1, 'g1', $2, $3, $4, 'Taekwondo')`,
  [school, member, 'ref-' + (++refs), day],
);
async function event(school: string, name: string, type: string, day: string, more: { cancelled?: boolean } = {}): Promise<string> {
  const ninja = school.startsWith('goninja');
  return (await one(
    `insert into events (location_id, name, event_type, starts_on, published, show_in_lvlup_member_portal, visible_to_brands, cancelled_at)
     values ($1, $2, $3, $4, true, $5, $6::text[], $7) returning id::text as id`,
    [school, name, type, day, !ninja, ninja ? ['goninja'] : ['lvlup'], more.cancelled ? '2020-01-01' : null],
  )).id;
}
const signUp = (eventId: string, who: Kid, status = 'registered') => pool.query(
  `insert into event_registrations (event_id, member_id, family_id, status) values ($1, $2, $3, $4)`, [eventId, who.id, who.family, status]);

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:${process.env.PGPORT || '5432'}/${NAME}` });
  await migrate(pool);

  const a = await family('parent.a@example.test');
  const b = await family('parent.b@example.test');
  const ada = await kid('Ada', a, 'waunakee', { startedOn: '2021-01-10' });
  const ben = await kid('Ben', a, 'waunakee', { email: 'ben@example.test' });
  await kid('Nia', a, 'goninjaW');                       // the same family, at Go Ninja
  await kid('Gone', a, 'waunakee', { status: 'cancelled' });
  const cy = await kid('Cy', b, 'verona');

  // Ada: 26 Mondays from GymDesk history, Jan 6 to Jun 30, 2025.
  for (let i = 0; i < 26; i += 1) await history(ada.id, 'waunakee', new Date(Date.UTC(2025, 0, 6 + i * 7)).toISOString().slice(0, 10));
  // One class in this app, marked on the roster and at the door, on a day GymDesk history also has. It is one class.
  const session = (await one(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity) values ('waunakee', 'Taekwondo', '2025-07-07T22:00:00Z', '2025-07-07T22:45:00Z', 20) returning id::text as id`)).id;
  await pool.query(`insert into attendance (session_id, member_id, location_id, attended_on, status, source) values ($1, $2, 'waunakee', '2025-07-07', 'present', 'staff')`, [session, ada.id]);
  await pool.query(`insert into checkins (member_id, family_id, location_id, checkin_on, class_session_id, dedupe_key, source) values ($1, $2, 'waunakee', '2025-07-07', $3, 'd1', 'kiosk')`, [ada.id, a, session]);
  await history(ada.id, 'waunakee', '2025-07-07');
  // A visit at Go Ninja is not a LVLUP class.
  await history(ada.id, 'goninjaW', '2025-08-01');
  // White is where she started. Orange and yellow are two new belts. A stripe is not a belt.
  for (const [canonical, day, stripe] of [['songahm.white', '2021-01-10', null], ['songahm.orange', '2021-04-01', null], ['songahm.yellow', '2021-07-01', null], ['songahm.yellow', '2021-08-01', 'Black stripe']] as const) {
    await pool.query(`insert into member_rank_events (member_id, rank_id, awarded_on, source, stripe_name) values ($1, $2, $3, 'staff', $4)`, [ada.id, await rank(canonical), day, stripe]);
  }
  // The same orange belt again, from GymDesk's belt history: still one belt.
  await pool.query(`insert into imported_rank_history (location_id, gymdesk_member_id, member_id, gymdesk_ref, raw_rank, rank_id, awarded_on) values ('waunakee', 'g1', $1, 'rk1', 'Orange', $2, '2021-04-01')`, [ada.id, await rank('songahm.orange')]);
  await signUp(await event('waunakee', 'Fall Invitational', 'tournament', '2024-10-12'), ada);
  await signUp(await event('waunakee', 'Spring Invitational', 'tournament', '2025-03-08'), ada, 'cancelled');
  await signUp(await event('waunakee', 'Next tournament', 'tournament', '2099-03-08'), ada);
  await signUp(await event('waunakee', 'Called off', 'tournament', '2024-05-05', { cancelled: true }), ada);
  await signUp(await event('waunakee', 'Cycle test', 'belt_test', '2024-06-06'), ada);
  await signUp(await event('waunakee', 'Summer camp', 'camp', '2024-07-15'), ada);
  await signUp(await event('waunakee', 'Board breaking seminar', 'seminar', '2024-09-09'), ada);
  await signUp(await event('goninjaW', 'Ninja night', 'pno', '2024-09-20'), ada);
  // The family sent a friend who joined: every student in the family has that badge.
  await pool.query(`insert into family_referral_awards (referrer_family_id, new_family_id, location_id, status, source, sent_on, created_by, earned_at) values ($1, $2, 'waunakee', 'earned', 'staff', '2025-02-01', 'desk@example.test', '2025-02-20T18:00:00Z')`, [a, b]);
  // Cy: three classes.
  for (const day of ['2025-03-03', '2025-03-05', '2025-03-10']) await history(cy.id, 'verona', day);
  void ben;
});
after(async () => { await pool.end(); });

type Who = { role?: string; platformRole?: string; schools?: string[]; email?: string; familyIds?: string[]; memberId?: string | null; roleAssumed?: boolean };
const actorOf = (who: Who) => ({
  role: who.role || 'staff', platformRole: who.platformRole || (who.role === 'guardian' || who.role === 'member' ? 'family' : who.role === 'admin' ? 'owner' : 'front_desk'),
  email: who.email || 'desk@example.test', locationIds: who.schools || [], familyIds: who.familyIds || [], memberId: who.memberId ?? null, canFinance: false,
  ...(who.roleAssumed ? { roleAssumed: true } : {}),
});
async function call(path: string, who: Who, body?: unknown, headers: Record<string, string> = {}) {
  const token = await signToken(actorOf(who) as never, SECRET);
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method: body === undefined ? 'GET' : 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  }), ENV, undefined, { pool });
  return { status: res.status, body: await res.json() as any };
}
const OWNER: Who = { role: 'admin' };
const DESK: Who = { schools: ['waunakee'] };
const COACH: Who = { schools: ['waunakee'], platformRole: 'coach', email: 'coach@example.test' };
const VERONA_COACH: Who = { schools: ['verona'], platformRole: 'coach', email: 'coach.v@example.test' };
const parentA = (): Who => ({ role: 'guardian', email: 'parent.a@example.test', familyIds: [kids.Ada.family] });
const parentB = (): Who => ({ role: 'guardian', email: 'parent.b@example.test', familyIds: [kids.Cy.family] });
const turn = (on: boolean) => pool.query(`update crm_feature_flags set enabled = $1 where key = 'achievements'`, [on]);
const keysOf = (student: any) => student.earned.map((row: any) => row.key).sort();

test('the switch starts off: every address says so, the timer does nothing, and nothing is saved', async () => {
  assert.ok((FEATURE_KEYS as readonly string[]).includes('achievements'));
  assert.equal((await one(`select enabled from crm_feature_flags where key = 'achievements'`)).enabled, false);
  assert.equal((await call('/v1/crm-flags', OWNER)).body.flags.achievements, false);
  for (const [path, who, body] of [
    ['/v1/me/achievements', parentA()], ['/v1/me/achievements/seen', parentA(), {}], ['/v1/achievements', OWNER], ['/v1/achievements/rewards', OWNER],
    ['/v1/achievements/member/' + kids.Ada.id, OWNER], ['/v1/achievements/award', COACH, { memberId: kids.Ada.id, badgeKey: 'respect' }],
    ['/v1/achievements/settings', OWNER, { badgeKey: 'classes_25', reward: 'A patch', on: true }],
  ] as [string, Who, unknown?][]) {
    const res = await call(path, who, body);
    assert.equal(res.status, 404, path);
    assert.equal(res.body.error.code, 'achievements_off', path);
  }
  assert.deepEqual(await runAchievements(pool), { off: true, counted: 0, added: 0, failed: 0 });
  await runTimer({ cron: AUTO_CHECKIN_CRON } as never, pool as never, ENV);
  assert.equal(await count('member_achievements') + await count('member_achievement_stats') + await count('achievement_rewards'), 0);
});

test('312 twice changes nothing, the undo takes only its own switch and tables, and it comes back off', async () => {
  const flags = async () => (await pool.query('select key, enabled from crm_feature_flags order by key')).rows;
  const before = await flags();
  const members = await count('members');
  await pool.query(UP);
  await pool.query(UP);
  assert.deepEqual(await flags(), before);
  await pool.query(DOWN);
  await pool.query(DOWN);
  assert.deepEqual(await flags(), before.filter(row => row.key !== 'achievements'));
  assert.equal((await one(`select to_regclass('member_achievements') as t`)).t, null);
  assert.equal(await count('members'), members);
  assert.equal((await call('/v1/me/achievements', parentA())).status, 404, 'off when the row and the tables are gone');
  assert.deepEqual(await runAchievements(pool), { off: true, counted: 0, added: 0, failed: 0 });
  await pool.query(UP);
  assert.equal((await one(`select enabled from crm_feature_flags where key = 'achievements'`)).enabled, false);
});

test('the routes are family routes and carry no money', () => {
  assert.equal(familySelfServicePath('GET', ['v1', 'me', 'achievements']), true);
  assert.equal(isMoneyPath('GET', ['v1', 'achievements', 'rewards']), false);
});

test('on: a parent sees their own LVLUP students, with badges counted from what is on file', async () => {
  await turn(true);
  const { status, body } = await call('/v1/me/achievements', parentA(), undefined, { 'x-crm-portal': 'members' });
  assert.equal(status, 200);
  assert.deepEqual(body.students.map((row: any) => row.firstName).sort(), ['Ada', 'Ben'], 'not the Go Ninja student, not the one who left');
  const ada = body.students.find((row: any) => row.firstName === 'Ada');
  // 27 classes: 26 Mondays of history, and one class that is on the roster, at the door and in history.
  assert.equal(ada.numbers.classes, 27);
  assert.equal(ada.numbers.bestStreak, 27);
  assert.deepEqual(keysOf(ada), ['camp_1', 'classes_25', 'event_1', 'first_belt', 'first_class', 'referral_1', 'streak_12', 'streak_26', 'streak_4', 'tournament_1', 'years_1', 'years_3', 'years_5'].sort());
  const on = (key: string) => ada.earned.find((row: any) => row.key === key).earnedOn;
  assert.equal(on('first_class'), '2025-01-06');
  assert.equal(on('classes_25'), '2025-06-23');
  assert.equal(on('first_belt'), '2021-04-01');
  assert.equal(on('tournament_1'), '2024-10-12');
  assert.equal(on('years_5'), '2026-01-10');
  assert.equal(on('referral_1'), '2025-02-20');
  // What is next, with how far along.
  assert.deepEqual(ada.next.find((row: any) => row.key === 'classes_50'), { key: 'classes_50', have: 27, need: 50, reward: null });
  assert.deepEqual(ada.next.find((row: any) => row.key === 'belts_5'), { key: 'belts_5', have: 2, need: 5, reward: null });
  assert.deepEqual(ada.next.find((row: any) => row.key === 'tournament_5'), { key: 'tournament_5', have: 1, need: 5, reward: null });
  // Ben has no class yet. His family sent a friend.
  const ben = body.students.find((row: any) => row.firstName === 'Ben');
  assert.deepEqual(keysOf(ben), ['referral_1']);
  // No reward anywhere until an owner writes one.
  assert.ok(body.students.every((row: any) => row.earned.every((badge: any) => badge.reward === null)));
  assert.equal(body.badges.length, 25);
  assert.doesNotMatch(JSON.stringify(body), /Testerson|example\.test/, 'no last name and no email');
});

test('new belts are belt colours: stripe steps, Recommended and Decided, and Tigers animals are one belt each', async () => {
  const fam = await family('parent.belts@example.test');
  const give = async (who: Kid, steps: string[]) => {
    for (const [i, canonical] of steps.entries()) {
      await pool.query(`insert into member_rank_events (member_id, rank_id, awarded_on, source) values ($1, $2, $3, 'staff')`,
        [who.id, await rank(canonical), new Date(Date.UTC(2022, i, 1)).toISOString().slice(0, 10)]);
    }
  };
  const belts = async (who: Kid) => (await factsOf(pool as never, { id: who.id, familyId: who.family, startedOn: null }, '2030-01-01')).promotions;
  // Six rows in the other program's list, and two new colours: yellow and orange. White is where it starts.
  const mo = await kid('Mo', fam, 'deforest');
  await give(mo, ['mpk.white', 'mpk.white_black', 'mpk.yellow', 'mpk.yellow_white', 'mpk.yellow_black', 'mpk.orange']);
  assert.deepEqual(await belts(mo), ['2022-03-01', '2022-06-01']);
  // Camo Recommended and Camo Decided are one belt, on the day of the first.
  const cam = await kid('Cam', fam, 'waunakee');
  await give(cam, ['songahm.white', 'songahm.orange', 'songahm.yellow', 'songahm.camo_recommended', 'songahm.camo_decided', 'songahm.green_recommended', 'songahm.green_decided']);
  assert.deepEqual(await belts(cam), ['2022-02-01', '2022-03-01', '2022-04-01', '2022-06-01']);
  // A Tiger: the animal after a colour is the same belt. Then the same orange again in Taekwondo is not another belt.
  const ty = await kid('Ty', fam, 'verona');
  await give(ty, ['tiger.white', 'tiger.ara', 'tiger.orange', 'tiger.baeoh', 'songahm.white', 'songahm.orange']);
  assert.deepEqual(await belts(ty), ['2022-03-01']);
  // Every black belt degree is one colour, and a row with no colour on file is never counted.
  assert.deepEqual(newBeltDays([
    { colour: '#141414', first_colour: '#f1f5f9', day: '2024-05-01' }, { colour: '#141414', first_colour: '#f1f5f9', day: '2026-05-01' },
    { colour: null, first_colour: '#f1f5f9', day: '2023-01-01' }, { colour: '#dc2626', first_colour: null, day: '2023-02-01' },
    { colour: '#f1f5f9', first_colour: '#f1f5f9', day: '2020-01-01' },
  ]), ['2024-05-01']);
  await pool.query(`delete from member_rank_events where member_id = any($1::uuid[])`, [[mo.id, cam.id, ty.id]]);
  await pool.query(`delete from members where id = any($1::uuid[])`, [[mo.id, cam.id, ty.id]]);
});

test('no family sees another family, and a student who signs in sees only themselves', async () => {
  const a = await call('/v1/me/achievements', parentA());
  const b = await call('/v1/me/achievements', parentB());
  assert.deepEqual(b.body.students.map((row: any) => row.firstName), ['Cy']);
  // Three classes, and the years since the first of them.
  assert.deepEqual(keysOf(b.body.students[0]).filter((key: string) => !key.startsWith('years_')), ['first_class']);
  assert.ok(!JSON.stringify(a.body).includes(kids.Cy.id));
  assert.ok(!JSON.stringify(b.body).includes(kids.Ada.id));
  // Somebody who claims another family's id but is no parent there gets nothing of theirs.
  const liar = await call('/v1/me/achievements', { role: 'guardian', email: 'parent.b@example.test', familyIds: [kids.Ada.family] });
  assert.deepEqual(liar.body.students, []);
  const ben = await call('/v1/me/achievements', { role: 'member', email: 'ben@example.test', familyIds: [kids.Ben.family], memberId: kids.Ben.id });
  assert.deepEqual(ben.body.students.map((row: any) => row.firstName), ['Ben']);
  // A family cannot open the staff addresses.
  for (const path of ['/v1/achievements', '/v1/achievements/rewards', '/v1/achievements/member/' + kids.Cy.id, '/v1/achievements/students?q=cy']) {
    assert.equal((await call(path, parentA())).status, 403, path);
  }
  assert.equal((await call('/v1/achievements/award', parentA(), { memberId: kids.Ada.id, badgeKey: 'respect' })).status, 403);
  // A staff login that is also a parent gets the family page of its own children on the members site.
  const staffParent = await call('/v1/me/achievements', { schools: ['verona'], email: 'parent.a@example.test', familyIds: [kids.Ada.family] });
  assert.deepEqual(staffParent.body.students.map((row: any) => row.firstName).sort(), ['Ada', 'Ben']);
  // A staff login with no family has no family page.
  assert.equal((await call('/v1/me/achievements', DESK)).status, 404);
});

test('a page does not count a student again while the numbers on file are fresh', async () => {
  const ctx = (now: string) => ({ method: 'GET', parts: ['v1', 'me', 'achievements'], search: new URLSearchParams(), actor: actorOf(parentA()) as never, body: {}, pool: pool as never, now: new Date(now) });
  const stamp = async () => String((await one(`select computed_at from member_achievement_stats where member_id = $1`, [kids.Ada.id])).computed_at.toISOString());
  await pool.query(`update member_achievement_stats set computed_at = '2030-01-01T12:00:00Z'`);
  await history(kids.Ada.id, 'waunakee', '2025-07-14');
  await handleAchievements(ctx('2030-01-01T12:20:00Z'));
  assert.equal(await stamp(), '2030-01-01T12:00:00.000Z');
  const later = await handleAchievements(ctx('2030-01-01T12:40:00Z')) as any;
  assert.equal(await stamp(), '2030-01-01T12:40:00.000Z');
  assert.equal(later.body.students.find((row: any) => row.firstName === 'Ada').numbers.classes, 28);
});

test('new badges are new once: the family marks them seen, and a read-only visit by staff cannot', async () => {
  const first = await call('/v1/me/achievements', parentA());
  assert.ok(first.body.students.every((row: any) => row.earned.every((badge: any) => badge.fresh === true)));
  const viewer = { ...actorOf(parentA()), viewAs: { name: 'Pat', canSignIn: true, partial: false, staffEmail: 'desk@example.test', expiresAt: '2099-01-01', locationIds: null } };
  await assert.rejects(handleAchievements({ method: 'POST', parts: ['v1', 'me', 'achievements', 'seen'], search: new URLSearchParams(), actor: viewer as never, body: {}, pool: pool as never }), /read-only/);
  assert.equal((await call('/v1/me/achievements/seen', parentB(), {})).status, 200);
  assert.ok((await call('/v1/me/achievements', parentA())).body.students[0].earned[0].fresh, 'another family marking theirs changes nothing here');
  assert.equal((await call('/v1/me/achievements/seen', parentA(), {})).status, 200);
  const again = await call('/v1/me/achievements', parentA());
  assert.ok(again.body.students.every((row: any) => row.earned.every((badge: any) => badge.fresh === false)));
});

test('character badges: an instructor at the school gives one, it is on file who did, and it can be taken back with a reason', async () => {
  const give = (who: Who, badgeKey = 'respect', memberId = kids.Ada.id) => call('/v1/achievements/award', who, { memberId, badgeKey, note: 'Helped a new student tie their belt.' });
  assert.equal((await give(DESK)).status, 403, 'the front desk does not give character badges');
  assert.equal((await give({ schools: ['waunakee'], platformRole: 'school_lead', roleAssumed: true })).status, 403, 'nor a login nobody gave a role');
  assert.equal((await give(VERONA_COACH)).status, 404, 'an instructor at another school cannot see the student');
  assert.equal((await give(COACH, 'classes_500')).body.error.code, 'bad_badge', 'a badge that is earned cannot be given');
  assert.equal((await give(COACH, 'respect', kids.Nia.id)).status, 404, 'not a Go Ninja student');
  assert.equal((await give(COACH, 'respect', kids.Gone.id)).body.error.code, 'not_training');
  const ok = await give(COACH);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.sent, false);
  assert.equal((await give(COACH)).body.error.code, 'has_badge');
  const log = await one(`select actor_email, entity_id::text as member, location_id, detail from audit_log where action = 'achievement_awarded'`);
  assert.deepEqual([log.actor_email, log.member, log.location_id, log.detail.badge], ['coach@example.test', kids.Ada.id, 'waunakee', 'respect']);

  // The family sees it, with the note and not with who gave it.
  const ada = (await call('/v1/me/achievements', parentA())).body.students.find((row: any) => row.firstName === 'Ada');
  const badge = ada.earned.find((row: any) => row.key === 'respect');
  assert.deepEqual([badge.given, badge.note, badge.fresh, 'by' in badge], [true, 'Helped a new student tie their belt.', true, false]);
  // Staff see who gave it. The front desk can look.
  const card = await call('/v1/achievements/member/' + kids.Ada.id, DESK);
  assert.equal(card.status, 200);
  assert.equal(card.body.canAward, false);
  assert.equal(card.body.student.earned.find((row: any) => row.key === 'respect').by, 'coach@example.test');
  assert.equal((await call('/v1/achievements/member/' + kids.Ada.id, VERONA_COACH)).status, 404);

  const earned = card.body.student.earned.find((row: any) => row.key === 'classes_25').id;
  assert.equal((await call(`/v1/achievements/${earned}/remove`, COACH, { reason: 'Not right' })).body.error.code, 'earned_badge');
  assert.equal((await call(`/v1/achievements/${ok.body.id}/remove`, COACH, { reason: '' })).body.error.code, 'reason_needed');
  assert.equal((await call(`/v1/achievements/${ok.body.id}/remove`, DESK, { reason: 'Given to the wrong student' })).status, 403);
  assert.equal((await call(`/v1/achievements/${ok.body.id}/remove`, VERONA_COACH, { reason: 'Given to the wrong student' })).status, 404);
  assert.equal((await call(`/v1/achievements/${ok.body.id}/remove`, COACH, { reason: 'Given to the wrong student' })).body.removed, true);
  const gone = await one(`select removed_by, remove_reason from member_achievements where id = $1`, [ok.body.id]);
  assert.deepEqual([gone.removed_by, gone.remove_reason], ['coach@example.test', 'Given to the wrong student']);
  assert.equal(await count(`audit_log where action = 'achievement_removed'`), 1);
  assert.ok(!keysOf((await call('/v1/me/achievements', parentA())).body.students.find((row: any) => row.firstName === 'Ada')).includes('respect'));
  // It can be given again, and the first one stays on file.
  assert.equal((await give(COACH)).status, 200);
  assert.equal(await count(`member_achievements where badge_key = 'respect'`), 2);
});

test('finding a student: by name, in this login\'s LVLUP schools only', async () => {
  const find = async (q: string, who: Who) => (await call('/v1/achievements/students?q=' + q, who)).body.students.map((row: any) => row.name);
  assert.deepEqual(await find('ada', DESK), ['Ada Testerson']);
  assert.deepEqual(await find('testerson', DESK), ['Ada Testerson', 'Ben Testerson'], 'not Go Ninja, not the one who left, not Verona');
  assert.deepEqual(await find('testerson', VERONA_COACH), ['Cy Testerson']);
  assert.deepEqual(await find('a', DESK), [], 'two letters at least');
  assert.deepEqual(await find('%25%25', DESK), []);
});

test('rewards: none until an owner writes one, then a list for the desk, and nothing is charged or sent', async () => {
  const owed = async (who: Who, more = '') => (await call('/v1/achievements/rewards' + more, who)).body.rows;
  assert.deepEqual(await owed(OWNER), []);
  const set = (who: Who, body: unknown) => call('/v1/achievements/settings', who, body);
  assert.equal((await set(DESK, { badgeKey: 'classes_25', reward: 'LVLUP patch', on: true })).status, 403);
  assert.equal((await set(OWNER, { badgeKey: 'classes_25', reward: '', on: true })).body.error.code, 'reward_needed');
  assert.equal((await set(OWNER, { badgeKey: 'nope', reward: 'x', on: true })).body.error.code, 'bad_badge');
  const invoices = await count('invoices');
  const credits = await count('tuition_credits');

  // Only for badges earned from a day on: Ada's 25th class was before it, so nothing is owed.
  const saved = await set(OWNER, { badgeKey: 'classes_25', reward: 'LVLUP patch', on: true, fromDay: '2026-01-01' });
  assert.deepEqual(saved.body.badges.find((row: any) => row.key === 'classes_25').reward, { reward: 'LVLUP patch', on: true, fromDay: '2026-01-01' });
  assert.deepEqual(await owed(OWNER), []);
  // For every student who ever earned it.
  await set(OWNER, { badgeKey: 'classes_25', reward: 'LVLUP patch', on: true, fromDay: null });
  await set(OWNER, { badgeKey: 'first_class', reward: 'A sticker', on: false });
  const list = await owed(DESK);
  assert.deepEqual(list.map((row: any) => [row.student, row.badge, row.reward, row.earnedOn]), [['Ada Testerson', 'Warming Up', 'LVLUP patch', '2025-06-23']]);
  assert.deepEqual(await owed(VERONA_COACH), [], 'another school does not see it');
  assert.deepEqual(await owed(DESK, '?locationId=verona'), []);

  // The family sees what the badge comes with, and what the next one would.
  let ada = (await call('/v1/me/achievements', parentA())).body.students.find((row: any) => row.firstName === 'Ada');
  assert.deepEqual(ada.earned.find((row: any) => row.key === 'classes_25').reward, { words: 'LVLUP patch', handedOut: false });
  assert.equal(ada.earned.find((row: any) => row.key === 'first_class').reward, null, 'a reward that is off is not shown');
  await set(OWNER, { badgeKey: 'classes_50', reward: 'A water bottle', on: true });
  ada = (await call('/v1/me/achievements', parentA())).body.students.find((row: any) => row.firstName === 'Ada');
  assert.equal(ada.next.find((row: any) => row.key === 'classes_50').reward, 'A water bottle');

  assert.equal((await call(`/v1/achievements/${list[0].id}/reward`, VERONA_COACH, { state: 'given' })).status, 404);
  assert.equal((await call(`/v1/achievements/${list[0].id}/reward`, DESK, { state: 'free tuition' })).body.error.code, 'bad_state');
  const given = await call(`/v1/achievements/${list[0].id}/reward`, DESK, { state: 'given' });
  assert.deepEqual([given.status, given.body.charged, given.body.sent], [200, false, false]);
  assert.deepEqual(await owed(DESK), []);
  const done = await owed(DESK, '?show=given');
  assert.deepEqual(done.map((row: any) => [row.student, row.reward, row.by]), [['Ada Testerson', 'LVLUP patch', 'desk@example.test']]);
  assert.equal(await count(`audit_log where action = 'achievement_reward_given'`), 1);
  ada = (await call('/v1/me/achievements', parentA())).body.students.find((row: any) => row.firstName === 'Ada');
  assert.deepEqual(ada.earned.find((row: any) => row.key === 'classes_25').reward, { words: 'LVLUP patch', handedOut: true });
  // Turning the reward off later does not change what was handed out.
  await set(OWNER, { badgeKey: 'classes_25', reward: 'LVLUP patch', on: false });
  assert.equal((await owed(DESK, '?show=given')).length, 1);
  // Back on the list, then "not needed".
  await set(OWNER, { badgeKey: 'classes_25', reward: 'LVLUP patch', on: true });
  await call(`/v1/achievements/${list[0].id}/reward`, DESK, { state: 'owed' });
  assert.equal((await owed(DESK)).length, 1);
  await call(`/v1/achievements/${list[0].id}/reward`, DESK, { state: 'skipped' });
  assert.deepEqual(await owed(DESK), []);
  assert.equal(await count('invoices'), invoices, 'no bill');
  assert.equal(await count('tuition_credits'), credits, 'no credit');
  assert.equal(await count(`audit_log where action = 'achievement_reward_setting'`) > 0, true);
});

test('the timer counts a few students at a time, oldest first, and never a Go Ninja student or one who left', async () => {
  await pool.query(`delete from member_achievement_stats`);
  const first = await runAchievements(pool, { limit: 2, now: new Date('2030-02-01T10:00:00Z') });
  assert.equal(first.counted, 2);
  assert.equal(first.failed, 0);
  const second = await runAchievements(pool, { limit: 50, now: new Date('2030-02-01T10:05:00Z') });
  assert.equal(second.counted, 1, 'three LVLUP students who train: Ada, Ben, Cy');
  assert.deepEqual((await pool.query(`select m.first_name from member_achievement_stats s join members m on m.id = s.member_id order by 1`)).rows.map(row => row.first_name), ['Ada', 'Ben', 'Cy']);
  // Nobody is due again for 20 hours.
  assert.equal((await runAchievements(pool, { limit: 50, now: new Date('2030-02-02T05:00:00Z') })).counted, 0);
  assert.equal((await runAchievements(pool, { limit: 50, now: new Date('2030-02-02T06:10:00Z') })).counted, 3);
  // A badge is never added twice, and never taken away by counting again.
  assert.equal(Number((await one(`select count(*)::int as n from (select member_id, badge_key from member_achievements where removed_at is null group by 1, 2 having count(*) > 1) d`)).n), 0);
  // Through the Worker's own 5-minute timer too.
  await pool.query(`delete from member_achievement_stats`);
  await runTimer({ cron: AUTO_CHECKIN_CRON } as never, pool as never, ENV);
  assert.equal(await count('member_achievement_stats'), 3);
});

test('switched off again: every address is closed, and what was earned stays on file for the day it is back on', async () => {
  const had = await count('member_achievements');
  await turn(false);
  assert.equal((await call('/v1/me/achievements', parentA())).body.error.code, 'achievements_off');
  assert.equal((await call('/v1/achievements/rewards', OWNER)).body.error.code, 'achievements_off');
  assert.equal((await runAchievements(pool)).off, true);
  assert.equal(await count('member_achievements'), had);
});
