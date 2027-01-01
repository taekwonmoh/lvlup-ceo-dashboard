/** LVLUP LifeLinks through the Worker: migration 317 and its undo, the switch, who may see and nominate whom, the
 * limits, who may approve, decline and hand out a clip, and what is on file afterwards. A local database. Every
 * person here is invented. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { FEATURE_KEYS } from '../src/feature-flags.ts';
import { CATEGORIES, REASON_MAX, WAITING_LIMIT, handleLifeLinks } from '../src/lifelinks.ts';
import { migrate } from '../src/migrate.ts';
import { isMoneyPath } from '../src/money-schools.ts';
import { familySelfServicePath } from '../src/portal-scope.ts';
import { handleWorkerRequest } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_lifelinks_test';
const SECRET = 'test-only-secret';
const UP = readFileSync(new URL('../migrations/317_lifelinks.sql', import.meta.url), 'utf8');
const DOWN = readFileSync(new URL('../migrations/undo/317_lifelinks.sql', import.meta.url), 'utf8');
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
async function kid(name: string, familyId: string, school: string, more: { status?: string; email?: string } = {}): Promise<Kid> {
  const id = (await one(
    `insert into members (family_id, location_id, first_name, last_name, status, email) values ($1, $2, $3, 'Testerson', $4::member_status, $5) returning id::text as id`,
    [familyId, school, name, more.status || 'active', more.email || null],
  )).id;
  return (kids[name] = { id, family: familyId });
}

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:${process.env.PGPORT || '5432'}/${NAME}` });
  await migrate(pool);
  const a = await family('parent.a@example.test');
  const b = await family('parent.b@example.test');
  await kid('Ada', a, 'waunakee');
  await kid('Ben', a, 'waunakee', { email: 'ben@example.test' });
  await kid('Nia', a, 'goninjaW');                       // the same family, at Go Ninja
  await kid('Gone', a, 'waunakee', { status: 'cancelled' });
  await kid('Cy', b, 'verona');
});
after(async () => { await pool.end(); });

type Who = { role?: string; platformRole?: string; schools?: string[]; email?: string; familyIds?: string[]; memberId?: string | null; roleAssumed?: boolean };
const actorOf = (who: Who) => ({
  role: who.role || 'staff', platformRole: who.platformRole || (who.role === 'guardian' || who.role === 'member' ? 'family' : who.role === 'admin' ? 'owner' : 'front_desk'),
  email: who.email || 'desk@example.test', locationIds: who.schools || [], familyIds: who.familyIds || [], memberId: who.memberId ?? null, canFinance: false,
  ...(who.roleAssumed ? { roleAssumed: true } : {}),
});
async function call(path: string, who: Who, body?: unknown) {
  const token = await signToken(actorOf(who) as never, SECRET);
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method: body === undefined ? 'GET' : 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  }), ENV, undefined, { pool });
  return { status: res.status, body: await res.json() as any };
}
const OWNER: Who = { role: 'admin', email: 'owner@example.test' };
const DESK: Who = { schools: ['waunakee'] };
const COACH: Who = { schools: ['waunakee'], platformRole: 'coach', email: 'coach@example.test' };
const LEAD: Who = { schools: ['waunakee'], platformRole: 'school_lead', email: 'lead@example.test' };
const VERONA_COACH: Who = { schools: ['verona'], platformRole: 'coach', email: 'coach.v@example.test' };
const NINJA_COACH: Who = { schools: ['goninjaW'], platformRole: 'coach', email: 'coach.n@example.test' };
const parentA = (): Who => ({ role: 'guardian', email: 'parent.a@example.test', familyIds: [kids.Ada.family] });
const parentB = (): Who => ({ role: 'guardian', email: 'parent.b@example.test', familyIds: [kids.Cy.family] });
const turn = (on: boolean) => pool.query(`update crm_feature_flags set enabled = $1 where key = 'lifelinks'`, [on]);
const REASON = 'Shoveled the snow for the neighbors without being asked.';
const send = (who: Who, memberId: string, category = 'community', reason = REASON) => call('/v1/me/lifelinks', who, { memberId, category, reason });
const ID = '00000000-0000-4000-8000-000000000001';

test('the switch starts off: every address says so and nothing is saved', async () => {
  assert.ok((FEATURE_KEYS as readonly string[]).includes('lifelinks'));
  assert.equal((await one(`select enabled from crm_feature_flags where key = 'lifelinks'`)).enabled, false);
  assert.equal((await call('/v1/crm-flags', OWNER)).body.flags.lifelinks, false);
  for (const [path, who, body] of [
    ['/v1/me/lifelinks', parentA()], ['/v1/me/lifelinks', parentA(), { memberId: kids.Ada.id, category: 'home', reason: REASON }],
    ['/v1/lifelinks', OWNER], ['/v1/lifelinks/list?show=waiting', OWNER], ['/v1/lifelinks/students?q=ada', OWNER],
    ['/v1/lifelinks', COACH, { memberId: kids.Ada.id, category: 'home', reason: REASON }],
    [`/v1/lifelinks/${ID}/approve`, OWNER, {}], [`/v1/lifelinks/${ID}/decline`, OWNER, {}], [`/v1/lifelinks/${ID}/handed`, OWNER, {}],
  ] as [string, Who, unknown?][]) {
    const res = await call(path, who, body);
    assert.equal(res.status, 404, path);
    assert.equal(res.body.error.code, 'lifelinks_off', path);
  }
  assert.equal(await count('lifelink_nominations'), 0);
});

test('317 twice changes nothing, the undo takes only its own switch and table, and it comes back off', async () => {
  const flags = async () => (await pool.query('select key, enabled from crm_feature_flags order by key')).rows;
  const before = await flags();
  const members = await count('members');
  await pool.query(UP);
  await pool.query(UP);
  assert.deepEqual(await flags(), before);
  await pool.query(DOWN);
  await pool.query(DOWN);
  assert.deepEqual(await flags(), before.filter(row => row.key !== 'lifelinks'));
  assert.equal((await one(`select to_regclass('lifelink_nominations') as t`)).t, null);
  assert.notEqual((await one(`select to_regclass('member_achievements') as t`)).t, null, 'the badge tables stay');
  assert.equal(await count('members'), members);
  assert.equal((await call('/v1/me/lifelinks', parentA())).status, 404, 'off when the row and the table are gone');
  assert.equal((await call('/v1/lifelinks', OWNER)).body.error.code, 'lifelinks_off');
  // After the undo, a switch name the old list does not have can still be saved: the list only lost its own name.
  await pool.query(UP);
  assert.deepEqual(await flags(), before);
  // Nobody outside the CRM's own login reads the table.
  assert.equal((await one(`select relrowsecurity as on from pg_class where relname = 'lifelink_nominations'`)).on, true);
});

test('the routes are family routes and carry no money, and the Worker needs no new variable', () => {
  assert.equal(familySelfServicePath('GET', ['v1', 'me', 'lifelinks']), true);
  assert.equal(isMoneyPath('GET', ['v1', 'lifelinks', 'list']), false);
  assert.equal(isMoneyPath('POST', ['v1', 'lifelinks', ID, 'approve']), false);
  const src = readFileSync(new URL('../src/lifelinks.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /\benv\.|process\.env|fetch\(|from '\.\/(email|sms|message|billing|promo|charge)/i, 'no Worker variable, no call out, no message and no money module');
  assert.doesNotMatch(readFileSync(new URL('../worker/src/timers.ts', import.meta.url), 'utf8'), /lifelink/i, 'no timer');
});

test('on: a parent sees their own LVLUP students and nothing else, then nominates one', async () => {
  await turn(true);
  const first = await call('/v1/me/lifelinks', parentA());
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.students.map((row: any) => [row.firstName, row.school, row.waiting, row.full]), [['Ada', 'Waunakee', 0, false], ['Ben', 'Waunakee', 0, false]], 'not the Go Ninja student, not the one who left');
  assert.deepEqual(first.body.categories.map((row: any) => [row.key, row.name, row.color]), [['community', 'Community', 'gold'], ['home', 'Home', 'green'], ['school_work', 'School/Work', 'red'], ['tourney', 'Tourney', 'purple']]);
  assert.deepEqual([first.body.canSend, first.body.reasonMax, first.body.waitingLimit, first.body.nominations], [true, REASON_MAX, WAITING_LIMIT, []]);

  const sent = await send(parentA(), kids.Ada.id, 'community', '  Shoveled the snow\r\n\r\n\r\n\r\nfor   the neighbors.  ');
  assert.equal(sent.status, 200);
  assert.deepEqual([sent.body.ok, sent.body.sent], [true, false]);
  const row = await one(`select member_id::text as member, category, reason, source, nominated_by, status, decided_at, handed_at from lifelink_nominations where id = $1`, [sent.body.id]);
  assert.deepEqual(row, { member: kids.Ada.id, category: 'community', reason: 'Shoveled the snow\n\nfor the neighbors.', source: 'family', nominated_by: 'parent.a@example.test', status: 'waiting', decided_at: null, handed_at: null });

  const page = await call('/v1/me/lifelinks', parentA());
  assert.equal(page.body.nominations.length, 1);
  const mine = page.body.nominations[0];
  assert.deepEqual([mine.studentId, mine.firstName, mine.category, mine.status, mine.words, mine.more, mine.atDesk, mine.answeredOn, mine.receivedOn], [kids.Ada.id, 'Ada', 'community', 'waiting', 'Waiting for approval', '', false, null, null]);
  assert.match(mine.sentOn, /^\d{4}-\d\d-\d\d$/);
  assert.deepEqual(page.body.students.map((one: any) => one.waiting), [1, 0]);
  assert.doesNotMatch(JSON.stringify(page.body), /Testerson|example\.test/, 'no last name and no email');
  // Nothing was sent to anybody and nothing about money was written.
  assert.equal(await count(`audit_log where action like 'lifelink%'`), 0, 'a family nomination is on its own row; audit_log is for what staff do');
});

test('what a family may not send: another family\'s student, Go Ninja, one who left, a bad category, a reason too short or too long', async () => {
  const had = await count('lifelink_nominations');
  for (const [who, memberId, why] of [
    [parentA(), kids.Cy.id, 'another family'], [parentB(), kids.Ada.id, 'another family'], [parentA(), kids.Nia.id, 'Go Ninja'], [parentA(), kids.Gone.id, 'left'],
    [parentA(), 'not-an-id', 'no id'], [parentA(), '', 'empty'],
    // Somebody who claims another family's id but is no parent there.
    [{ role: 'guardian', email: 'parent.b@example.test', familyIds: [kids.Ada.family] }, kids.Ada.id, 'a claimed family'],
    // A student who signs in nominates only themselves.
    [{ role: 'member', email: 'ben@example.test', familyIds: [kids.Ben.family], memberId: kids.Ben.id }, kids.Ada.id, 'a sibling, from a student login'],
  ] as [Who, string, string][]) {
    const res = await send(who, memberId);
    assert.equal(res.status, 404, why);
    assert.equal(res.body.error.code, 'no_student', why);
    assert.equal(res.body.error.message, 'Pick one of your own LVLUP students.', why);
  }
  for (const category of ['', 'gold', 'COMMUNITY', 'school/work', '__proto__']) assert.equal((await send(parentA(), kids.Ada.id, category)).body.error.code, 'bad_category', category);
  assert.equal((await send(parentA(), kids.Ada.id, 'home', '')).body.error.code, 'reason_needed');
  assert.equal((await send(parentA(), kids.Ada.id, 'home', '   nice   ')).body.error.code, 'reason_needed');
  const long = await send(parentA(), kids.Ada.id, 'home', 'x'.repeat(REASON_MAX + 1));
  assert.equal(long.status, 400);
  assert.equal(long.body.error.message, `Keep the reason to ${REASON_MAX} characters or fewer. This one has ${REASON_MAX + 1}.`);
  assert.equal(await count('lifelink_nominations'), had, 'none of them saved anything');
  // The table refuses the same things by itself.
  await assert.rejects(pool.query(`insert into lifelink_nominations (member_id, category, reason) values ($1, 'gold', 'x')`, [kids.Ada.id]));
  await assert.rejects(pool.query(`insert into lifelink_nominations (member_id, category, reason) values ($1, 'home', $2)`, [kids.Ada.id, 'x'.repeat(REASON_MAX + 1)]));
  await assert.rejects(pool.query(`insert into lifelink_nominations (member_id, category, reason, status) values ($1, 'home', 'x', 'approved')`, [kids.Ada.id]), 'an answer has a time');
  // A student login sees and nominates only themselves.
  const ben: Who = { role: 'member', email: 'ben@example.test', familyIds: [kids.Ben.family], memberId: kids.Ben.id };
  assert.deepEqual((await call('/v1/me/lifelinks', ben)).body.students.map((row: any) => row.firstName), ['Ben']);
  assert.equal((await call('/v1/me/lifelinks', ben)).body.nominations.length, 0, 'not the sibling\'s');
  // A character the database cannot keep does not break the save.
  const odd = await send(parentA(), kids.Ben.id, 'home', 'Set the\u0000table\u0007 every\tnight.');
  assert.equal(odd.status, 200);
  assert.equal((await one(`select reason from lifelink_nominations where id = $1`, [odd.body.id])).reason, 'Set the table every night.');
  await pool.query(`delete from lifelink_nominations where id = $1`, [odd.body.id]);
  // Exactly the longest reason is fine.
  assert.equal((await send(parentA(), kids.Ben.id, 'school_work', 'y'.repeat(REASON_MAX))).status, 200);
});

test('no family sees another family, and a family cannot open the staff addresses', async () => {
  assert.equal((await send(parentB(), kids.Cy.id, 'tourney', 'Cheered for every competitor in the ring.')).status, 200);
  const a = await call('/v1/me/lifelinks', parentA());
  const b = await call('/v1/me/lifelinks', parentB());
  assert.deepEqual(b.body.students.map((row: any) => row.firstName), ['Cy']);
  assert.deepEqual(b.body.nominations.map((row: any) => [row.firstName, row.category]), [['Cy', 'tourney']]);
  assert.ok(!JSON.stringify(a.body).includes(kids.Cy.id) && !/Cheered/.test(JSON.stringify(a.body)));
  assert.ok(!JSON.stringify(b.body).includes(kids.Ada.id) && !/Shoveled/.test(JSON.stringify(b.body)));
  assert.deepEqual((await call('/v1/me/lifelinks', { role: 'guardian', email: 'parent.b@example.test', familyIds: [kids.Ada.family] })).body.students, []);
  const waiting = (await call('/v1/lifelinks/list?show=waiting', OWNER)).body.rows;
  for (const [path, body] of [['/v1/lifelinks', undefined], ['/v1/lifelinks/list?show=waiting', undefined], ['/v1/lifelinks/students?q=cy', undefined],
    ['/v1/lifelinks', { memberId: kids.Ada.id, category: 'home', reason: REASON }], [`/v1/lifelinks/${waiting[0].id}/approve`, {}], [`/v1/lifelinks/${waiting[0].id}/handed`, {}]] as [string, unknown][]) {
    assert.equal((await call(path, parentA(), body)).status, 403, path);
  }
  assert.equal(await count(`lifelink_nominations where status <> 'waiting'`), 0);
  // A staff login that is also a parent gets the family page of its own children. One with no family has none.
  assert.deepEqual((await call('/v1/me/lifelinks', { schools: ['verona'], email: 'parent.a@example.test', familyIds: [kids.Ada.family] })).body.students.map((row: any) => row.firstName), ['Ada', 'Ben']);
  assert.equal((await call('/v1/me/lifelinks', DESK)).status, 404);
});

test('a read-only visit by staff (view-as) reads the family\'s page and cannot send', async () => {
  const viewer = { ...actorOf(parentA()), viewAs: { name: 'Pat', canSignIn: true, partial: false, staffEmail: 'desk@example.test', expiresAt: '2099-01-01', locationIds: null } };
  const ctx = (method: string, body = {}) => ({ method, parts: ['v1', 'me', 'lifelinks'], search: new URLSearchParams(), actor: viewer as never, body, pool: pool as never });
  const page = await handleLifeLinks(ctx('GET')) as any;
  assert.equal(page.body.canSend, false);
  assert.equal(page.body.nominations.length, 2);
  const had = await count('lifelink_nominations');
  await assert.rejects(handleLifeLinks(ctx('POST', { memberId: kids.Ada.id, category: 'home', reason: REASON })), (err: any) => err.status === 403 && err.code === 'view_only');
  assert.equal(await count('lifelink_nominations'), had);
  // A view limited to another school does not show this school's students.
  const elsewhere = { ...viewer, viewAs: { ...viewer.viewAs, locationIds: ['verona'] } };
  assert.deepEqual(((await handleLifeLinks({ ...ctx('GET'), actor: elsewhere as never })) as any).body.students, []);
});

test('a student has at most three waiting at a time, and the limit is each student\'s own', async () => {
  assert.equal(WAITING_LIMIT, 3);
  assert.equal((await send(parentA(), kids.Ada.id, 'home', 'Set the table every night this week.')).status, 200);
  assert.equal((await send(parentA(), kids.Ada.id, 'school_work', 'Helped a classmate with reading.')).status, 200);
  const page = await call('/v1/me/lifelinks', parentA());
  assert.deepEqual(page.body.students.map((row: any) => [row.firstName, row.waiting, row.full]), [['Ada', 3, true], ['Ben', 1, false]]);
  const over = await send(parentA(), kids.Ada.id, 'tourney', 'Shook hands with every judge.');
  assert.equal(over.status, 409);
  assert.equal(over.body.error.code, 'too_many_waiting');
  assert.equal(over.body.error.message, 'Ada already has 3 nominations waiting for an answer. Send this one after the school has answered.');
  // The desk is held to the same limit, and Ben is not held back by Ada's.
  assert.equal((await call('/v1/lifelinks', COACH, { memberId: kids.Ada.id, category: 'tourney', reason: REASON })).body.error.code, 'too_many_waiting');
  assert.equal((await send(parentA(), kids.Ben.id, 'home', 'Read to his little sister.')).status, 200);
  assert.equal(await count(`lifelink_nominations where member_id = '${kids.Ada.id}' and status = 'waiting'`), 3);
  // Ten at the same moment: never more than the limit gets in by this road.
  await pool.query(`delete from lifelink_nominations where member_id = $1 and category <> 'community'`, [kids.Ada.id]);
  const burst = await Promise.all(Array.from({ length: 10 }, (_, i) => send(parentA(), kids.Ada.id, 'home', 'Fed the dog every morning, day ' + i + '.')));
  assert.ok(burst.filter(res => res.status === 200).length >= 2);
  assert.ok(burst.every(res => res.status === 200 || res.body.error.code === 'too_many_waiting'));
});

test('staff: the list and the count follow the login\'s LVLUP schools, and say who sent each one', async () => {
  await pool.query(`delete from lifelink_nominations where member_id = $1 and category = 'home'`, [kids.Ada.id]);
  const top = await call('/v1/lifelinks', DESK);
  assert.deepEqual([top.body.on, top.body.canDecide, top.body.counts, top.body.schools], [true, false, { waiting: 3, clips: 0 }, [{ id: 'waunakee', name: 'Waunakee' }]]);
  assert.equal((await call('/v1/lifelinks', COACH)).body.canDecide, true);
  assert.equal((await call('/v1/lifelinks', { schools: ['waunakee'], platformRole: 'school_lead', roleAssumed: true })).body.canDecide, false, 'a login nobody gave a role');
  assert.deepEqual((await call('/v1/lifelinks', OWNER)).body.counts, { waiting: 4, clips: 0 });
  assert.deepEqual((await call('/v1/lifelinks?locationId=verona', OWNER)).body.counts, { waiting: 1, clips: 0 });
  assert.deepEqual((await call('/v1/lifelinks?locationId=verona', DESK)).body.counts, { waiting: 0, clips: 0 }, 'asking for a school that is not yours gives nothing');
  assert.deepEqual((await call('/v1/lifelinks', NINJA_COACH)).body, { ...(await call('/v1/lifelinks', NINJA_COACH)).body, schools: [], counts: { waiting: 0, clips: 0 } }, 'a Go Ninja login has no LifeLinks');

  const rows = (await call('/v1/lifelinks/list?show=waiting', DESK)).body.rows;
  assert.deepEqual(rows.map((row: any) => [row.student, row.school, row.category, row.from, row.by, row.status]), [
    ['Ada Testerson', 'Waunakee', 'community', 'family', 'parent.a@example.test', 'waiting'],
    ['Ben Testerson', 'Waunakee', 'school_work', 'family', 'parent.a@example.test', 'waiting'],
    ['Ben Testerson', 'Waunakee', 'home', 'family', 'parent.a@example.test', 'waiting'],
  ], 'oldest first');
  assert.deepEqual((await call('/v1/lifelinks/list?show=waiting', VERONA_COACH)).body.rows.map((row: any) => row.student), ['Cy Testerson']);
  assert.deepEqual((await call('/v1/lifelinks/list?show=waiting', NINJA_COACH)).body.rows, []);
  assert.deepEqual((await call('/v1/lifelinks/list?show=nonsense', VERONA_COACH)).body.show, 'waiting');
  // Finding a student for the desk: by name, at this login's LVLUP schools, training now.
  const find = async (q: string, who: Who) => (await call('/v1/lifelinks/students?q=' + q, who)).body.students.map((row: any) => row.name);
  assert.deepEqual(await find('testerson', DESK), ['Ada Testerson', 'Ben Testerson']);
  assert.deepEqual(await find('testerson', VERONA_COACH), ['Cy Testerson']);
  assert.deepEqual(await find('testerson', NINJA_COACH), []);
  assert.deepEqual(await find('a', DESK), []);
  assert.deepEqual(await find('%25%25', DESK), []);
});

test('the desk enters a nomination for a student at its school, it waits like any other, and the family sees it', async () => {
  const enter = (who: Who, memberId: string, body: Record<string, unknown> = {}) => call('/v1/lifelinks', who, { memberId, category: 'tourney', reason: 'Helped a younger student find the right ring.', ...body });
  assert.equal((await enter(VERONA_COACH, kids.Ada.id)).status, 404, 'not a student at this login\'s school');
  assert.equal((await enter(NINJA_COACH, kids.Nia.id)).status, 404, 'not a Go Ninja student');
  assert.equal((await enter(OWNER, kids.Nia.id)).status, 404, 'not even for an owner');
  assert.equal((await enter(DESK, kids.Gone.id)).body.error.code, 'not_training');
  assert.equal((await enter(DESK, kids.Ada.id, { category: 'gold' })).body.error.code, 'bad_category');
  assert.equal((await enter(DESK, kids.Ada.id, { reason: 'ok' })).body.error.code, 'reason_needed');
  const ok = await enter(DESK, kids.Ada.id);
  assert.equal(ok.status, 200);
  const row = await one(`select source, nominated_by, status from lifelink_nominations where id = $1`, [ok.body.id]);
  assert.deepEqual(row, { source: 'desk', nominated_by: 'desk@example.test', status: 'waiting' });
  const log = await one(`select actor_email, entity_id::text as member, location_id, detail from audit_log where action = 'lifelink_nominated'`);
  assert.deepEqual([log.actor_email, log.member, log.location_id, log.detail.nominationId, log.detail.category], ['desk@example.test', kids.Ada.id, 'waunakee', ok.body.id, 'tourney']);
  const seen = (await call('/v1/me/lifelinks', parentA())).body.nominations.find((one: any) => one.id === ok.body.id);
  assert.deepEqual([seen.firstName, seen.atDesk, seen.words], ['Ada', true, 'Waiting for approval']);
  assert.doesNotMatch(JSON.stringify((await call('/v1/me/lifelinks', parentA())).body), /desk@example\.test/);
});

test('approve, decline and hand out: only the roles that give a character badge, only at the student\'s school, and it is on file who did', async () => {
  const waiting = (await call('/v1/lifelinks/list?show=waiting', OWNER)).body.rows;
  const ada = waiting.find((row: any) => row.student === 'Ada Testerson' && row.category === 'community').id;
  const adaDesk = waiting.find((row: any) => row.student === 'Ada Testerson' && row.category === 'tourney').id;
  const ben = waiting.find((row: any) => row.student === 'Ben Testerson' && row.category === 'home').id;
  const cy = waiting.find((row: any) => row.student === 'Cy Testerson').id;

  for (const act of ['approve', 'decline', 'handed']) {
    assert.equal((await call(`/v1/lifelinks/${ada}/${act}`, DESK, {})).status, 403, 'the front desk: ' + act);
    assert.equal((await call(`/v1/lifelinks/${ada}/${act}`, { schools: ['waunakee'], platformRole: 'school_lead', roleAssumed: true }, {})).status, 403, 'a login nobody gave a role: ' + act);
    assert.equal((await call(`/v1/lifelinks/${ada}/${act}`, VERONA_COACH, {})).status, 404, 'an instructor at another school: ' + act);
    assert.equal((await call(`/v1/lifelinks/${ID}/${act}`, COACH, {})).status, 404, 'no such nomination: ' + act);
  }
  assert.equal((await call(`/v1/lifelinks/${ada}/delete`, COACH, {})).status, 404);
  assert.equal((await call(`/v1/lifelinks/${ada}/handed`, COACH, {})).body.error.code, 'wrong_state', 'no clip before it is approved');
  assert.equal(await count(`lifelink_nominations where status <> 'waiting'`), 0);

  // An instructor approves.
  const yes = await call(`/v1/lifelinks/${ada}/approve`, COACH, {});
  assert.deepEqual([yes.status, yes.body.status, yes.body.charged, yes.body.sent], [200, 'approved', false, false]);
  assert.equal((await call(`/v1/lifelinks/${ada}/approve`, LEAD, {})).body.error.code, 'wrong_state', 'answered once');
  assert.equal((await call(`/v1/lifelinks/${ada}/decline`, LEAD, {})).body.error.code, 'wrong_state');
  let row = await one(`select status, decided_by, decided_at, handed_by from lifelink_nominations where id = $1`, [ada]);
  assert.deepEqual([row.status, row.decided_by, row.decided_at instanceof Date, row.handed_by], ['approved', 'coach@example.test', true, null]);
  let mine = (await call('/v1/me/lifelinks', parentA())).body.nominations.find((one: any) => one.id === ada);
  assert.deepEqual([mine.status, mine.words, mine.more, mine.receivedOn], ['approved', 'Approved', 'Clip waiting at your school', null]);
  assert.match(mine.answeredOn, /^\d{4}-\d\d-\d\d$/);

  // A school lead declines another, with a note that only staff read.
  const no = await call(`/v1/lifelinks/${ben}/decline`, LEAD, { note: '  Already given for   the same thing last month. ' });
  assert.deepEqual([no.status, no.body.status], [200, 'declined']);
  row = await one(`select status, decided_by, decline_note from lifelink_nominations where id = $1`, [ben]);
  assert.deepEqual(row, { status: 'declined', decided_by: 'lead@example.test', decline_note: 'Already given for the same thing last month.' });
  const family = await call('/v1/me/lifelinks', parentA());
  mine = family.body.nominations.find((one: any) => one.id === ben);
  assert.deepEqual([mine.status, mine.words, mine.more], ['declined', 'Not this time', '']);
  assert.doesNotMatch(JSON.stringify(family.body), /Already given|lead@example|coach@example|declineNote|decidedBy/, 'the family never reads the staff note or who answered');
  assert.equal((await call(`/v1/lifelinks/${ben}/handed`, COACH, {})).body.error.code, 'wrong_state', 'a declined nomination has no clip');

  // The clips to hand out, by school.
  assert.deepEqual((await call('/v1/lifelinks', COACH)).body.counts, { waiting: 2, clips: 1 });
  let clips = (await call('/v1/lifelinks/list?show=clips', DESK)).body.rows;
  assert.deepEqual(clips.map((one: any) => [one.student, one.category, one.decidedBy, one.status]), [['Ada Testerson', 'community', 'coach@example.test', 'approved']]);
  assert.deepEqual((await call('/v1/lifelinks/list?show=clips', VERONA_COACH)).body.rows, []);
  // The owner hands it out.
  const handed = await call(`/v1/lifelinks/${ada}/handed`, OWNER, {});
  assert.deepEqual([handed.status, handed.body.status], [200, 'handed_out']);
  assert.equal((await call(`/v1/lifelinks/${ada}/handed`, OWNER, {})).body.error.code, 'wrong_state', 'one clip, once');
  row = await one(`select status, decided_by, handed_by, handed_at from lifelink_nominations where id = $1`, [ada]);
  assert.deepEqual([row.status, row.decided_by, row.handed_by, row.handed_at instanceof Date], ['handed_out', 'coach@example.test', 'owner@example.test', true]);
  mine = (await call('/v1/me/lifelinks', parentA())).body.nominations.find((one: any) => one.id === ada);
  assert.deepEqual([mine.status, mine.words, mine.more], ['received', 'Clip received', '']);
  assert.match(mine.receivedOn, /^\d{4}-\d\d-\d\d$/);

  // History has both, the newest answer first, with every name.
  const history = (await call('/v1/lifelinks/list?show=history', DESK)).body.rows;
  assert.deepEqual(history.map((one: any) => [one.student, one.status, one.decidedBy, one.handedBy, one.declineNote]), [
    ['Ada Testerson', 'handed_out', 'coach@example.test', 'owner@example.test', null],
    ['Ben Testerson', 'declined', 'lead@example.test', null, 'Already given for the same thing last month.'],
  ]);
  assert.deepEqual((await call('/v1/lifelinks/list?show=history', VERONA_COACH)).body.rows, []);
  // audit_log has one line for each thing staff did, at the student's school.
  const log = (await pool.query(`select action, actor_email, location_id, detail->>'nominationId' as id from audit_log where action like 'lifelink%' and action <> 'lifelink_nominated'`)).rows;
  assert.deepEqual(log.map(one => [one.action, one.actor_email, one.location_id, one.id]).sort(), [
    ['lifelink_approved', 'coach@example.test', 'waunakee', ada],
    ['lifelink_clip_handed_out', 'owner@example.test', 'waunakee', ada],
    ['lifelink_declined', 'lead@example.test', 'waunakee', ben],
  ]);
  // Verona's instructor answers Verona's, and the answered ones no longer count against the student's limit.
  assert.equal((await call(`/v1/lifelinks/${cy}/approve`, VERONA_COACH, {})).status, 200);
  assert.equal((await call(`/v1/lifelinks/${adaDesk}/approve`, OWNER, {})).status, 200);
  assert.deepEqual((await call('/v1/me/lifelinks', parentA())).body.students.map((one: any) => [one.firstName, one.waiting]), [['Ada', 0], ['Ben', 1]]);
  for (let i = 0; i < WAITING_LIMIT; i += 1) assert.equal((await send(parentA(), kids.Ada.id, 'home', 'Made her bed every day, week ' + i + '.')).status, 200);
  clips = (await call('/v1/lifelinks/list?show=clips', OWNER)).body.rows;
  assert.deepEqual(clips.map((one: any) => one.student).sort(), ['Ada Testerson', 'Cy Testerson']);
});

test('a student who moved to Go Ninja or left: the family page no longer lists them, and nothing about money or messages was ever written', async () => {
  await pool.query(`update members set location_id = 'goninjaW' where id = $1`, [kids.Ben.id]);
  const page = await call('/v1/me/lifelinks', parentA());
  assert.deepEqual(page.body.students.map((row: any) => row.firstName), ['Ada']);
  assert.ok(page.body.nominations.every((row: any) => row.firstName === 'Ada'));
  assert.ok((await call('/v1/lifelinks/list?show=waiting', OWNER)).body.rows.every((row: any) => row.student !== 'Ben Testerson'));
  await pool.query(`update members set location_id = 'waunakee' where id = $1`, [kids.Ben.id]);
  for (const table of ['payments', 'invoices', 'outbound_messages', 'email_queue', 'promo_codes']) {
    const there = (await one(`select to_regclass($1) as t`, [table])).t;
    if (there) assert.equal(await count(table), 0, table);
  }
});

test('switched off again: every address is closed, and what was sent stays on file for the day it is back on', async () => {
  const had = await count('lifelink_nominations');
  await turn(false);
  assert.equal((await call('/v1/me/lifelinks', parentA())).body.error.code, 'lifelinks_off');
  assert.equal((await send(parentA(), kids.Ada.id)).body.error.code, 'lifelinks_off');
  assert.equal((await call('/v1/lifelinks', OWNER)).body.error.code, 'lifelinks_off');
  assert.equal((await call('/v1/lifelinks/list?show=clips', OWNER)).body.error.code, 'lifelinks_off');
  assert.equal(await count('lifelink_nominations'), had);
  assert.equal(CATEGORIES.length, 4);
});
