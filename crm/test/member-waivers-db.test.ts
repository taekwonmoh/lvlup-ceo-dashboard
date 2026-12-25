/**
 * Waivers against a real database with the flags production runs: every place a signature
 * can be stored counts, signing at the desk opens the door, and the owner's switches.
 * Invented people, no network.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { loadMembershipSignatures } from '../src/waiver-signatures.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_member_waivers';
const SECRET = 'test-only-secret';
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const [FAMILY, PLAN, KID, ADULT, NINJA, SESSION, NOBIRTH] = Array.from({ length: 7 }, (_, i) => uuid(i + 1));
let pool: pg.Pool;

const login = (platformRole: string, schools = ['waunakee', 'goninjaW']) => signToken({
  role: platformRole === 'owner' ? 'admin' : 'staff', platformRole, email: platformRole + '@example.test', locationIds: schools,
  familyIds: [], memberId: null, canFinance: false,
} as never, SECRET);
const DESK = login('front_desk');
const OWNER = login('owner');

async function api(method: string, path: string, body?: unknown, token = DESK) {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.7' },
    body: body == null ? undefined : JSON.stringify(body),
  }), {
    AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1',
    WAIVER_ENFORCEMENT_ENABLED: '1', WAIVER_BINDING_ENABLED: '1', WAIVER_SIGN_PERSIST_ENABLED: '1', BOOKING_ENABLED: '1',
  } as CrmWorkerEnv, undefined, { pool });
  return { status: res.status, json: await res.json() as any };
}
const count = async (sql: string, params: unknown[] = []) => Number((await pool.query(sql, params)).rows[0].n);
const book = async (memberId: string) => {
  await pool.query(`delete from bookings`);
  return api('POST', `/v1/sessions/${SESSION}/bookings`, { memberId, overrideReason: 'test' }, OWNER);
};
const POINTS = Array.from({ length: 12 }, (_, i) => [10 + i * 5, 20 + (i % 3) * 8]);
async function form(memberId: string, over: Record<string, unknown> = {}) {
  const view = (await api('GET', `/v1/waivers/member/${memberId}`)).json;
  const initials: Record<string, unknown> = {}, checks: Record<string, unknown> = {}, versions: Record<string, unknown> = {};
  for (const need of view.needs) {
    versions[need.code] = need.versionId;
    initials[need.code] = Object.fromEntries(need.sections.filter((s: any) => s.mark === 'initials').map((s: any) => [s.id, 'PP']));
    checks[need.code] = Object.fromEntries(need.sections.filter((s: any) => s.mark === 'checkbox').map((s: any) => [s.id, true]));
  }
  return { versions, initials, checks, guardianName: 'Pat Parent', relationship: 'Parent', typedName: 'Pat Parent', consent: true, points: POINTS, userAgent: 'Test tablet', ...over };
}
const sign = async (memberId: string, over: Record<string, unknown> = {}, token = DESK) => api('POST', `/v1/waivers/member/${memberId}/sign`, await form(memberId, over), token);
const status = async (memberId: string) => (await api('GET', `/v1/waivers/member/${memberId}`)).json.status;

/** The owner's wording, so a signature is on a real waiver. */
async function ownWording(code: string) {
  const now = (await api('GET', '/v1/waivers/text')).json.templates.find((t: any) => t.code === code);
  const saved = await api('PUT', `/v1/waivers/text/${code}`, { versionId: now.versionId, body: 'I agree that {participant_name} may train at {school}. Sample classes count too.', sections: {}, requireResign: true }, OWNER);
  assert.equal(saved.status, 201, JSON.stringify(saved.json));
}

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  await pool.query(`insert into families (id) values ($1)`, [FAMILY]);
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, 'waunakee', 'Standard', 'taekwondo', 100, 'monthly')`, [PLAN]);
  await pool.query(
    `insert into members (id, family_id, location_id, first_name, last_name, birth_date, status) values
       ($1, $5, 'waunakee', 'Kit', 'Child', '2016-05-01', 'active'), ($2, $5, 'waunakee', 'Ada', 'Adult', '1990-05-01', 'active'),
       ($3, $5, 'goninjaW', 'Nat', 'Ninja', '2017-05-01', 'active'), ($4, $5, 'waunakee', 'Una', 'Unknown', null, 'active')`,
    [KID, ADULT, NINJA, NOBIRTH, FAMILY],
  );
  const guardian = (await pool.query(`insert into guardians (email, first_name, last_name) values ('pat@example.test', 'Pat', 'Parent') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [FAMILY, guardian]);
  for (const id of [KID, ADULT]) {
    const m = (await pool.query(`insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on) values ($1, 'waunakee', $2, 'active', '2026-01-01', '2026-01-01') returning id`, [FAMILY, PLAN])).rows[0].id;
    await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [m, id]);
  }
  await pool.query(
    `insert into class_sessions (id, location_id, title, starts_at, ends_at, capacity, waitlist_capacity, status, program)
     values ($1, 'waunakee', 'Kids', now() + interval '1 day', now() + interval '1 day 45 minutes', 20, 5, 'scheduled', 'taekwondo')`, [SESSION],
  );
});
beforeEach(async () => {
  for (const table of ['waiver_signatures', 'waiver_signed_records', 'imported_waiver_documents', 'member_waiver_imports', 'waivers', 'member_documents']) await pool.query(`delete from ${table}`);
  await pool.query(`update waiver_settings set paused = false, accept_older = false`);
  await pool.query(`delete from waiver_template_versions where body like 'I agree that%' or body like 'The real wording%'`);
  await ownWording('lvlup_membership');
});
after(() => pool.end());

test('signing at the desk is stored and lets the student book', async () => {
  const before = await book(KID);
  assert.equal(before.status, 409);
  assert.equal(before.json.error.code, 'waiver_required');
  const got = await sign(KID);
  assert.equal(got.status, 201, JSON.stringify(got.json));
  assert.equal(got.json.persisted, true);
  const row = (await pool.query(`select participant_id, participant_name, minor, guardian_name, ip_address, signed_text, consent_text from waiver_signed_records`)).rows[0];
  assert.equal(row.participant_id, KID);
  assert.equal(row.participant_name, 'Kit Child');
  assert.equal(row.minor, true);
  assert.equal(row.ip_address, '198.51.100.7');
  assert.match(row.signed_text, /Kit Child/);
  assert.doesNotMatch(row.consent_text, /sample|preview/i);
  assert.equal((await book(KID)).status, 201);
  const view = (await api('GET', `/v1/waivers/member/${KID}`)).json;
  assert.equal(view.status, 'covered');
  const copy = await api('GET', '/v1/waivers/signed/' + view.signed[0].recordId);
  assert.equal(copy.json.signature?.typed_name, 'Pat Parent', JSON.stringify(copy));
  assert.equal((await api('GET', '/v1/waivers/signed/' + view.signed[0].recordId, undefined, login('front_desk', ['verona']))).status, 404);
});

test('nobody can sign the example wording, at the desk or from a link', async () => {
  const view = (await api('GET', `/v1/waivers/member/${NINJA}`)).json;
  assert.equal(view.needs[0].sample, true);
  const desk = await sign(NINJA);
  assert.deepEqual([desk.status, desk.json.error.code], [409, 'example_text']);
  const open = await api('POST', '/v1/public/waivers/sign', { children: [{ participant: { id: NINJA, name: 'Nat Ninja', minor: true }, templateCode: 'goninja_membership' }] });
  assert.deepEqual([open.status, open.json.error.code], [409, 'example_text']);
  assert.equal(await count(`select count(*)::int n from waiver_signed_records`), 0);
  assert.equal(await status(NINJA), 'missing');
  await ownWording('goninja_membership');
  assert.equal((await sign(NINJA)).status, 201);
  assert.equal(await status(NINJA), 'covered');
});

test('two taps on Sign store one waiver', async () => {
  const body = await form(KID);
  const got = await Promise.all([1, 2].map(() => api('POST', `/v1/waivers/member/${KID}/sign`, body)));
  assert.deepEqual(got.map(r => r.status).sort(), [201, 409]);
  assert.equal(await count(`select count(*)::int n from waiver_signed_records`), 1);
});

test('an unfinished signature is refused and nothing is stored', async () => {
  for (const over of [{ consent: false }, { points: [] }, { typedName: 'Someone Else' }, { guardianName: '' }, { versions: {} }]) {
    const got = await sign(KID, over);
    assert.ok(got.status === 400 || got.status === 409, JSON.stringify([over, got]));
  }
  assert.equal(await count(`select count(*)::int n from waiver_signed_records`), 0);
  assert.equal((await sign(KID, {}, login('front_desk', ['verona']))).status, 404, 'another school cannot sign here');
});

test('an adult signs for themselves, and a missing birthday is asked, never guessed', async () => {
  assert.equal((await sign(ADULT, { typedName: 'Ada Adult', guardianName: '' })).status, 201);
  assert.equal((await sign(NOBIRTH, { typedName: 'Una Unknown', guardianName: '' })).status, 400, 'no birthday means a parent signs');
  assert.equal((await sign(NOBIRTH, { typedName: 'Una Unknown', guardianName: '', adult: true })).status, 201);
  assert.equal((await sign(KID, { typedName: 'Kit Child', guardianName: '', adult: true })).status, 400, 'a birthday on file wins');
});

test('waivers from GymDesk, paper and the trial form are all seen, as older signatures', async () => {
  const older: Array<[string, unknown[]]> = [
    [`insert into imported_waiver_documents (location_id, gymdesk_member_id, member_id, gymdesk_ref, signed_on, template_code, document_ref, minor, signer_role, retention_class) values ('waunakee', 'g1', $1, 'ref-1', '2024-02-03', 'Liability Waiver', 'archive/1', true, 'guardian', 'minor_21_year')`, [KID]],
    [`insert into member_waiver_imports (member_id, archive_key, signed_on) values ($1, 'archive-1', '2024-02-03')`, [KID]],
    [`insert into waivers (family_id, member_id, location_id, waiver_version, signed_on) values ($2, $1, 'waunakee', '2024-01', '2024-02-03')`, [KID, FAMILY]],
    [`insert into member_documents (family_id, member_id, kind, title, signed_on) values ($2, $1, 'waiver', 'Signed waiver', '2024-02-03')`, [KID, FAMILY]],
  ];
  for (const [sql, params] of older) {
    await pool.query(sql, params);
    assert.equal(await status(KID), 'needs_resign', sql);
    const blocked = await book(KID);
    assert.equal(blocked.status, 409);
    assert.match(blocked.json.error.message, /older waiver/);
    for (const table of ['imported_waiver_documents', 'member_waiver_imports', 'waivers', 'member_documents']) await pool.query(`delete from ${table}`);
  }
  await pool.query(`insert into waivers (family_id, member_id, location_id, waiver_version, signed_on) values ($2, $1, 'waunakee', 'trial class', '2024-02-03')`, [KID, FAMILY]);
  assert.equal(await status(KID), 'missing', 'a trial waiver is not a membership waiver');
});

test('a waiver signed in the evening shows the school day, not the next one', async () => {
  assert.equal((await sign(KID)).status, 201);
  const both = `template_code, version_id, version_number, participant_id, participant_name, minor, guardian_name, relationship, consent_text, consent_accepted, document_hash, signer_group_id, subject_kind, subject_id`;
  await pool.query(`insert into waiver_signatures (id, signed_at, method, signature_data, ${both}) select id || '-evening', '2026-11-30T19:30:00-06', 'typed', 'Pat Parent', ${both} from waiver_signed_records where subject_id = $1`, [KID]);
  const seen = await loadMembershipSignatures(pool as never, [], KID);
  assert.deepEqual(seen.filter(row => !row.recordId).map(row => row.signedOn), ['2026-11-30']);
});

test('a Go Ninja student is checked for the Go Ninja waiver, with no brand on the profile', async () => {
  const view = (await api('GET', `/v1/waivers/member/${NINJA}`)).json;
  assert.deepEqual(view.needs.map((n: any) => n.code), ['goninja_membership']);
  await pool.query(`insert into member_waiver_imports (member_id, archive_key, signed_on) values ($1, 'archive-2', '2024-02-03')`, [NINJA]);
  assert.equal(await status(NINJA), 'covered', 'that waiver has one version, so an older signature is current');
});

test('the owner can pause the check or accept older signatures, and only the owner', async () => {
  assert.deepEqual((await api('GET', '/v1/waivers/settings')).json, { paused: false, acceptOlder: false, checking: true });
  assert.equal((await api('PUT', '/v1/waivers/settings', { paused: true, acceptOlder: false })).status, 403);
  await pool.query(`insert into member_waiver_imports (member_id, archive_key, signed_on) values ($1, 'archive-1', '2024-02-03')`, [KID]);
  assert.equal((await book(KID)).status, 409);
  assert.equal((await api('PUT', '/v1/waivers/settings', { paused: false, acceptOlder: true }, OWNER)).status, 200);
  assert.equal((await book(KID)).status, 201);
  assert.equal((await book(ADULT)).status, 409, 'someone who never signed is still stopped');
  await api('PUT', '/v1/waivers/settings', { paused: true, acceptOlder: false }, OWNER);
  assert.equal((await book(ADULT)).status, 201);
  assert.ok(await count(`select count(*)::int n from audit_log where action = 'waiver_settings_saved'`) >= 2);
});

test('the missing list shows only this login’s schools and agrees with the check', async () => {
  await sign(KID);
  const mine = (await api('GET', '/v1/waivers/missing')).json;
  assert.deepEqual(mine.members.map((m: any) => m.firstName), ['Ada', 'Nat', 'Una']);
  assert.equal(mine.signed, 1);
  assert.deepEqual((await api('GET', '/v1/waivers/missing', undefined, login('front_desk', ['goninjaW']))).json.members.map((m: any) => m.firstName), ['Nat']);
  assert.equal((await api('GET', '/v1/waivers/missing?locationId=verona')).status, 404);
});

test('new wording is the owner’s, is what the next family signs, and can ask everyone again', async () => {
  await ownWording('goninja_membership');
  await sign(NINJA);
  const now = (await api('GET', '/v1/waivers/text')).json.templates.find((t: any) => t.code === 'goninja_membership');
  const body = { versionId: now.versionId, body: 'The real wording for {participant_name} at {school}, written by the owner.', sections: {}, requireResign: true };
  assert.equal((await api('PUT', '/v1/waivers/text/goninja_membership', body)).status, 403);
  assert.equal((await api('PUT', '/v1/waivers/text/goninja_membership', { ...body, body: body.body + ' Call 608-555-0100.' }, OWNER)).status, 400);
  const saved = await api('PUT', '/v1/waivers/text/goninja_membership', body, OWNER);
  assert.equal(saved.status, 201, JSON.stringify(saved.json));
  assert.equal((await api('PUT', '/v1/waivers/text/goninja_membership', body, OWNER)).status, 409, 'an old screen cannot overwrite it');
  assert.equal(await status(NINJA), 'needs_resign');
  await sign(NINJA);
  assert.match((await pool.query(`select signed_text from waiver_signed_records order by version_number desc limit 1`)).rows[0].signed_text, /real wording for Nat Ninja/);
  assert.equal(await status(NINJA), 'covered');
});
