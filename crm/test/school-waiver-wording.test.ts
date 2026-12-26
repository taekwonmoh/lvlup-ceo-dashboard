/**
 * Each LVLUP school can publish its own trial and membership waiver.
 * Mock people only. The wording here is invented and is not a school waiver.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { evaluateCoverage, type CoverageInput } from '../src/waiver-coverage.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_school_waivers';
const SECRET = 'test-only-secret';
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const [FAMILY, WAU_PLAN, DEF_PLAN, WAU, DEF, NINJA] = Array.from({ length: 6 }, (_, i) => uuid(i + 1));
let pool: pg.Pool;

const login = (platformRole: string, schools = ['waunakee', 'deforest', 'goninjaW']) => signToken({
  role: platformRole === 'owner' ? 'admin' : 'staff', platformRole, email: platformRole + '@example.test', locationIds: schools,
  familyIds: [], memberId: null, canFinance: false,
} as never, SECRET);
const OWNER = login('owner');
const DESK = login('front_desk');

async function api(method: string, path: string, body?: unknown, token = DESK) {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.7' },
    body: body == null ? undefined : JSON.stringify(body),
  }), {
    AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1',
    WAIVER_ENFORCEMENT_ENABLED: '0', WAIVER_BINDING_ENABLED: '1', WAIVER_SIGN_PERSIST_ENABLED: '0',
  } as CrmWorkerEnv, undefined, { pool });
  return { status: res.status, json: await res.json() as any };
}

const POINTS = Array.from({ length: 12 }, (_, i) => [10 + i * 5, 20 + (i % 3) * 8]);
const words = (school: string) => `Mock ${school} waiver for {participant_name} at {school}. Invented wording for this test only.`;

async function publish(code: string, locationId: string, body: string, requireResign = false) {
  const lib = (await api('GET', '/v1/waivers/text', undefined, OWNER)).json.templates.find((t: any) => t.code === code);
  const school = (lib.schools || []).find((row: any) => row.locationId === locationId);
  const versionId = locationId ? school.versionId : lib.versionId;
  const saved = await api('PUT', `/v1/waivers/text/${code}`, { versionId, body, sections: {}, requireResign, locationId }, OWNER);
  assert.equal(saved.status, 201, JSON.stringify(saved.json));
  return saved.json.template;
}

async function sign(memberId: string) {
  const view = (await api('GET', `/v1/waivers/member/${memberId}`)).json;
  const versions: Record<string, string> = {}, initials: Record<string, unknown> = {}, checks: Record<string, unknown> = {};
  for (const need of view.needs) {
    versions[need.code] = need.versionId;
    initials[need.code] = Object.fromEntries(need.sections.filter((s: any) => s.mark === 'initials').map((s: any) => [s.id, 'PP']));
    checks[need.code] = Object.fromEntries(need.sections.filter((s: any) => s.mark === 'checkbox').map((s: any) => [s.id, true]));
  }
  return api('POST', `/v1/waivers/member/${memberId}/sign`, {
    versions, initials, checks, guardianName: 'Pat Parent', relationship: 'Parent', typedName: 'Pat Parent', consent: true, points: POINTS, userAgent: 'Test tablet',
  });
}

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  await pool.query(`insert into families (id) values ($1)`, [FAMILY]);
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, 'waunakee', 'Standard', 'taekwondo', 100, 'monthly'), ($2, 'deforest', 'Standard', 'taekwondo', 100, 'monthly')`, [WAU_PLAN, DEF_PLAN]);
  await pool.query(
    `insert into members (id, family_id, location_id, first_name, last_name, birth_date, status) values
       ($1, $4, 'waunakee', 'Kit', 'Sample', '2016-05-01', 'active'),
       ($2, $4, 'deforest', 'Dee', 'Sample', '2015-05-01', 'active'),
       ($3, $4, 'goninjaW', 'Nat', 'Sample', '2017-05-01', 'active')`,
    [WAU, DEF, NINJA, FAMILY],
  );
  for (const [id, plan, school] of [[WAU, WAU_PLAN, 'waunakee'], [DEF, DEF_PLAN, 'deforest']] as const) {
    const m = (await pool.query(`insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on) values ($1, $2, $3, 'active', '2026-01-01', '2026-01-01') returning id`, [FAMILY, school, plan])).rows[0].id;
    await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [m, id]);
  }
});
beforeEach(async () => {
  await pool.query(`delete from waiver_signed_records`);
  await pool.query(`delete from waiver_template_versions where location_id is not null or body like 'Mock %' or char_length(body) > 8000`);
  await pool.query(`update waiver_settings set paused = true`);
});
after(() => pool.end());

test('a school wording stays on that school, and a long DeForest waiver can be saved', async () => {
  const before = (await api('GET', '/v1/waivers/text', undefined, OWNER)).json.templates.find((t: any) => t.code === 'lvlup_membership');
  const sharedId = before.versionId;
  await publish('lvlup_membership', 'waunakee', words('Waunakee'));
  const long = ('DeForest mock paragraph for {participant_name} at {school}. ').repeat(160);
  assert.ok(long.length > 8330 && long.length < 20000);
  await publish('lvlup_membership', 'deforest', long);
  const after = (await api('GET', '/v1/waivers/text', undefined, OWNER)).json.templates.find((t: any) => t.code === 'lvlup_membership');
  assert.equal(after.versionId, sharedId);
  assert.equal(after.schools.find((s: any) => s.locationId === 'waunakee').body, words('Waunakee'));
  assert.equal(after.schools.find((s: any) => s.locationId === 'verona').own, false);
  assert.equal(after.schools.find((s: any) => s.locationId === 'deforest').body.length, long.trim().length);
  const wau = (await api('GET', `/v1/waivers/member/${WAU}`)).json.needs.find((n: any) => n.code === 'lvlup_membership');
  const def = (await api('GET', `/v1/waivers/member/${DEF}`)).json.needs.find((n: any) => n.code === 'lvlup_membership');
  assert.match(wau.body, /Waunakee/);
  assert.match(def.body, /DeForest mock/);
  assert.equal((await api('PUT', '/v1/waivers/text/goninja_membership', { versionId: 'x', body: words('Go Ninja'), locationId: 'goninjaW' }, OWNER)).status, 400);
  assert.equal((await api('PUT', '/v1/waivers/text/lvlup_membership', { versionId: after.versionId, body: 'x'.repeat(20001), sections: {}, locationId: 'verona' }, OWNER)).status, 400);
  assert.equal((await sign(DEF)).status, 201);
  assert.ok((await pool.query(`select signed_text from waiver_signed_records where participant_id = $1`, [DEF])).rows[0].signed_text.length > 8330);
});

test('desk signing uses that school, and publishing one school does not rewrite another signature', async () => {
  await publish('lvlup_membership', 'waunakee', words('Waunakee'));
  await publish('lvlup_membership', 'deforest', words('DeForest'));
  assert.equal((await sign(WAU)).status, 201);
  assert.equal((await sign(DEF)).status, 201);
  const rows = (await pool.query(`select participant_id, signed_text, version_id from waiver_signed_records order by participant_id`)).rows;
  assert.match(rows.find((r: any) => r.participant_id === WAU).signed_text, /Waunakee/);
  assert.match(rows.find((r: any) => r.participant_id === DEF).signed_text, /DeForest/);
  const kept = rows.find((r: any) => r.participant_id === DEF).signed_text;
  await publish('lvlup_membership', 'waunakee', words('Waunakee again'));
  assert.equal((await pool.query(`select signed_text from waiver_signed_records where participant_id = $1`, [DEF])).rows[0].signed_text, kept);
  assert.equal((await api('GET', `/v1/waivers/member/${DEF}`)).json.status, 'covered');
  assert.equal((await pool.query(`select paused from waiver_settings`)).rows[0].paused, true);
});

test('a new school wording does not force a new signature unless the owner asks', async () => {
  await publish('lvlup_membership', '', 'Shared mock waiver for {participant_name} at {school}. Families can sign this wording.');
  assert.equal((await sign(WAU)).status, 201);
  await publish('lvlup_membership', 'waunakee', words('Waunakee'), false);
  assert.equal((await api('GET', `/v1/waivers/member/${WAU}`)).json.status, 'covered');
  await publish('lvlup_membership', 'waunakee', words('Waunakee updated'), true);
  assert.equal((await api('GET', `/v1/waivers/member/${WAU}`)).json.status, 'needs_resign');
});

test('a lead or booking uses its own school, and a mismatched school or version is refused', async () => {
  await publish('trial_class', 'deforest', words('DeForest trial'));
  await publish('trial_class', 'waunakee', words('Waunakee trial'));
  const lead = (await pool.query(
    `insert into leads (location_id, guardian_name, child_name, source) values ('deforest', 'Pat Parent', 'Dee Sample', 'test') returning id`,
  )).rows[0].id as string;
  const session = (await pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, status) values ('deforest', 'Trial', now() + interval '1 day', now() + interval '1 day 1 hour', 8, 'scheduled') returning id`,
  )).rows[0].id as string;
  const booking = (await pool.query(
    `insert into bookings (session_id, kind, lead_id) values ($1, 'trial', $2) returning id`,
    [session, lead],
  )).rows[0].id as string;
  const deforest = (await api('GET', '/v1/waivers/text', undefined, OWNER)).json.templates.find((t: any) => t.code === 'trial_class').schools.find((s: any) => s.locationId === 'deforest');
  const initials = Object.fromEntries(deforest.sections.filter((s: any) => s.mark === 'initials').map((s: any) => [s.id, 'PP']));
  const checks = Object.fromEntries(deforest.sections.filter((s: any) => s.mark === 'checkbox').map((s: any) => [s.id, true]));
  const body = (id: string, locationId: string, versionId: string) => ({
    guardianName: 'Pat Parent', relationship: 'Parent', method: 'drawn', typedName: 'Pat Parent', consent: true, userAgent: 'Test tablet',
    points: POINTS, locationId,
    children: [{ participant: { id, name: 'Dee Sample', age: 9, minor: true }, templateCode: 'trial_class', subjectKind: 'trial', subjectId: id, locationId, versionId, initials, checks }],
  });
  const wrongSchool = await api('POST', '/v1/waivers/sign', body(lead, 'waunakee', deforest.versionId), OWNER);
  assert.equal(wrongSchool.status, 409, JSON.stringify(wrongSchool.json));
  assert.equal(wrongSchool.json.error.code, 'school_mismatch');
  const wrongVersion = await api('POST', '/v1/waivers/sign', body(booking, 'deforest', 'trial_class-waunakee-v1'), OWNER);
  assert.equal(wrongVersion.status, 409, JSON.stringify(wrongVersion.json));
  assert.equal(wrongVersion.json.error.code, 'text_changed');
  const signed = await api('POST', '/v1/waivers/sign', body(lead, 'deforest', deforest.versionId), OWNER);
  assert.equal(signed.status, 200, JSON.stringify(signed.json));
  assert.match((await pool.query(`select signed_text from waiver_signed_records where participant_id = $1`, [lead])).rows[0].signed_text, /DeForest trial/);
  await pool.query(`delete from waiver_signed_records`);
  await pool.query(`delete from bookings where id = $1`, [booking]);
  await pool.query(`delete from class_sessions where id = $1`, [session]);
  await pool.query(`delete from leads where id = $1`, [lead]);
});

test('coverage keeps a school on its own version', () => {
  const input: CoverageInput = {
    members: [
      { id: 'w', locationId: 'waunakee', brand: 'lvlup', subjectType: 'tkd' },
      { id: 'd', locationId: 'deforest', brand: 'lvlup', subjectType: 'tkd' },
    ],
    rules: [{ subjectKind: 'membership', subjectType: 'tkd', templateCode: 'lvlup_membership', locationId: null, brand: '', required: true }],
    templateVersions: [
      { templateCode: 'lvlup_membership', versionId: 'lvlup_membership-v2', versionNumber: 2, requireResign: false, published: true, locationId: null },
      { templateCode: 'lvlup_membership', versionId: 'lvlup_membership-waunakee-v1', versionNumber: 1, requireResign: false, published: true, locationId: 'waunakee' },
    ],
    signatures: [
      { memberId: 'w', templateCode: 'lvlup_membership', versionId: 'lvlup_membership-waunakee-v1', versionNumber: 1 },
      { memberId: 'd', templateCode: 'lvlup_membership', versionId: 'lvlup_membership-v2', versionNumber: 2 },
    ],
  };
  const report = evaluateCoverage(input);
  assert.equal(report.members.find(m => m.memberId === 'w')?.status, 'covered');
  assert.equal(report.members.find(m => m.memberId === 'd')?.status, 'covered');
  assert.equal(report.members.find(m => m.memberId === 'd')?.templates[0].currentVersionId, 'lvlup_membership-v2');
});

test('a newer school signature outranks an older shared signature with a higher number', () => {
  const input: CoverageInput = {
    members: [{ id: 'w', locationId: 'waunakee', brand: 'lvlup', subjectType: 'tkd' }],
    rules: [{ subjectKind: 'membership', subjectType: 'tkd', templateCode: 'lvlup_membership', locationId: null, brand: '', required: true }],
    templateVersions: [
      { templateCode: 'lvlup_membership', versionId: 'lvlup_membership-v2', versionNumber: 2, requireResign: false, published: true, locationId: null },
      { templateCode: 'lvlup_membership', versionId: 'lvlup_membership-waunakee-v1', versionNumber: 1, requireResign: true, published: true, locationId: 'waunakee' },
    ],
    signatures: [
      { memberId: 'w', templateCode: 'lvlup_membership', versionId: 'lvlup_membership-v2', versionNumber: 2 },
      { memberId: 'w', templateCode: 'lvlup_membership', versionId: 'lvlup_membership-waunakee-v1', versionNumber: 1 },
    ],
  };
  const report = evaluateCoverage(input);
  assert.equal(report.members[0].status, 'covered');
  assert.equal(report.members[0].templates[0].currentVersionId, 'lvlup_membership-waunakee-v1');
  assert.equal(report.members[0].templates[0].signedVersionNumber, 1);
});
