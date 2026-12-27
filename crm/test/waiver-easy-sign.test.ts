/**
 * Easy waiver signing. The switch starts off. Drawing and initials both count.
 * A second booking does not ask again. Invented people, local database, no messages.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';
import { firstClassKit, type Kit } from './first-class-kit.ts';

const NAME = 'crm_waiver_easy';
const SECRET = 'test-only-secret';
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const [FAMILY, PLAN, KID, SIB, SESSION] = [1, 2, 3, 4, 5].map(uuid);
const POINTS = Array.from({ length: 16 }, (_, i) => [12 + i * 4, 30 + (i % 4) * 6]);

let pool: pg.Pool;
let kit: Kit;

const env = (over: Record<string, string> = {}) => ({
  AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1',
  BOOKING_ENABLED: '1', WAIVER_ENFORCEMENT_ENABLED: '0', ...over,
}) as unknown as CrmWorkerEnv;

async function api(method: string, path: string, body?: unknown, token?: string) {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method,
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.8', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body == null ? undefined : JSON.stringify(body),
  }), env(), undefined, { pool });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : null };
}

const parent = () => signToken({
  role: 'guardian', platformRole: 'family', email: 'pat@example.test', locationIds: [], familyIds: [FAMILY], memberId: null, canFinance: false,
} as never, SECRET);

async function publish(code: string, body: string) {
  await pool.query(
    `insert into waiver_template_versions (id, template_code, version_number, body, sections, published, require_resign)
     values ($1, $2, 8, $3, '[]'::jsonb, true, true)`,
    [code + '-easy-v8', code, body],
  );
}

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  kit = await firstClassKit('crm_waiver_easy_fc');
  await pool.query(`insert into families (id) values ($1)`, [FAMILY]);
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, 'verona', 'Standard', 'taekwondo', 100, 'monthly')`, [PLAN]);
  await pool.query(
    `insert into members (id, family_id, location_id, first_name, last_name, birth_date, status) values
      ($1, $3, 'verona', 'Ava', 'Example', '2016-05-01', 'active'),
      ($2, $3, 'verona', 'Sam', 'Example', '2018-05-01', 'active')`,
    [KID, SIB, FAMILY],
  );
  const guardian = (await pool.query(`insert into guardians (email, first_name, last_name) values ('pat@example.test', 'Pat', 'Parent') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [FAMILY, guardian]);
  for (const id of [KID, SIB]) {
    const membership = (await pool.query(`insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on) values ($1, 'verona', $2, 'active', '2026-01-01', '2026-01-01') returning id`, [FAMILY, PLAN])).rows[0].id;
    await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, id]);
  }
  await pool.query(
    `insert into class_sessions (id, location_id, title, starts_at, ends_at, capacity, waitlist_capacity, status, program)
     values ($1, 'verona', 'Kids', now() + interval '2 days', now() + interval '2 days 45 minutes', 20, 5, 'scheduled', 'taekwondo')`,
    [SESSION],
  );
  await publish('lvlup_membership', 'Membership terms and liability for {participant_name} at {school}. Photos and videos of participants may be taken and used by LVLUP Martial Arts on its social media, website, and promotional materials.');
  await publish('trial_class', 'Trial liability for {participant_name} at {school}. Photos and videos of participants may be taken and used by LVLUP Martial Arts on its social media, website, and promotional materials.');
});

after(async () => {
  await pool.end();
  await kit.pool.end();
});

test('the switch starts off, and booking does not ask for a waiver', async () => {
  const flag = (await pool.query(`select enabled from crm_feature_flags where key = 'waiver_easy_sign'`)).rows[0];
  assert.equal(flag.enabled, false);
  const status = await api('GET', '/v1/family/waivers', undefined, parent());
  assert.equal(status.status, 200, status.text);
  assert.equal(status.json.on, false);
  assert.equal(status.json.students.every((row: { needsSign: boolean }) => row.needsSign === false), true);
  const booked = await api('POST', '/v1/family/class-bookings', { sessionId: SESSION, memberIds: [KID] }, parent());
  assert.equal(booked.status, 200, booked.text);
  assert.equal(booked.json.booking.results[0].result, 'booked');
});

test('with the switch on, a member signs with initials and the next booking skips the waiver', async () => {
  await pool.query(`delete from bookings`);
  await pool.query(`update crm_feature_flags set enabled = true where key = 'waiver_easy_sign'`);
  const blocked = await api('POST', '/v1/family/class-bookings', { sessionId: SESSION, memberIds: [KID, SIB] }, parent());
  assert.equal(blocked.status, 409, blocked.text);
  assert.equal(blocked.json.error.code, 'waiver_required');
  assert.equal(await pool.query(`select count(*)::int as n from bookings`).then(r => r.rows[0].n), 0);

  const view = await api('GET', '/v1/family/waivers', undefined, parent());
  assert.equal(view.json.students.filter((row: { needsSign: boolean }) => row.needsSign).length, 2);
  assert.equal(view.json.students[0].signerName, 'Pat Parent');
  assert.match(view.json.students[0].waiver.bodyHtml, /Ava Example|Sam Example/);
  assert.equal(view.json.students[0].waiver.photoChoice, undefined);
  assert.doesNotMatch(JSON.stringify(view.json), /Please do not use photos/);

  const signed = await api('POST', '/v1/family/waivers/sign', {
    memberIds: [KID, SIB], method: 'initials', initials: 'PP', versionId: view.json.students[0].waiver.versionId, photoOptOut: true,
  }, parent());
  assert.equal(signed.status, 201, signed.text);
  const rows = (await pool.query(`select participant_id, participant_name, typed_name, signature_method, signer_initials, drawn_signature, photo_opt_out, signed_text, version_id from waiver_signed_records order by participant_name`)).rows;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].signature_method, 'initials');
  assert.equal(rows[0].signer_initials, 'PP');
  assert.equal(rows[0].typed_name, 'Pat Parent');
  assert.equal(rows[0].photo_opt_out, null);
  assert.match(rows[0].signed_text, /Photos and videos of participants may be taken and used/);
  assert.doesNotMatch(rows[0].signed_text, /Photo and video choice/);

  const again = await api('POST', '/v1/family/class-bookings', { sessionId: SESSION, memberIds: [KID, SIB] }, parent());
  assert.equal(again.status, 200, again.text);
  assert.equal(again.json.booking.booked, 2);

  const copy = await api('GET', '/v1/waivers/signed/' + (await pool.query(`select id from waiver_signed_records where participant_id = $1`, [KID])).rows[0].id, undefined, signToken({
    role: 'staff', platformRole: 'front_desk', email: 'desk@example.test', locationIds: ['verona'], familyIds: [], memberId: null, canFinance: false,
  } as never, SECRET));
  assert.equal(copy.status, 200, copy.text);
  assert.equal(copy.json.signature.signer_initials, 'PP');
  assert.match(copy.json.signature.signed_text, /Membership terms/);
});

test('a drawn signature is stored, and a trial signature does not cover membership terms', async () => {
  await pool.query(`delete from waiver_signed_records`);
  await pool.query(`delete from bookings`);
  await pool.query(`update crm_feature_flags set enabled = true where key = 'waiver_easy_sign'`);
  const view = await api('GET', '/v1/family/waivers', undefined, parent());
  const drawn = await api('POST', '/v1/family/waivers/sign', {
    memberIds: [KID], method: 'drawn', points: POINTS, versionId: view.json.students.find((row: { memberId: string }) => row.memberId === KID).waiver.versionId,
  }, parent());
  assert.equal(drawn.status, 201, drawn.text);
  const row = (await pool.query(`select signature_method, drawn_signature from waiver_signed_records where participant_id = $1`, [KID])).rows[0];
  assert.equal(row.signature_method, 'drawn');
  assert.match(row.drawn_signature, /^drawn:/);

  await kit.pool.query(`update crm_feature_flags set enabled = true where key = 'waiver_easy_sign'`);
  await kit.pool.query(
    `insert into waiver_template_versions (id, template_code, version_number, body, sections, published)
     values ('trial_class-easy-v8', 'trial_class', 8, $1, '[]'::jsonb, true)`,
    ['Trial liability for {participant_name} at {school}. The student will follow the rules.'],
  );
  const klass = await kit.klass();
  const refused = await kit.book([{ classId: klass, first: 'Ava', last: 'Example' }]);
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.json.error, 'waiver_required');
  assert.equal(await kit.count('bookings'), 0);
  assert.equal(refused.json.waiver.versionId, 'trial_class-easy-v8');
  assert.doesNotMatch(JSON.stringify(refused.json), /Ava|Dana|608/);

  const booked = await kit.book([{ classId: klass, first: 'Ava', last: 'Example' }], {
    signature: { method: 'initials', initials: 'DE', versionId: 'trial_class-easy-v8' },
  });
  assert.equal(booked.status, 200, booked.text);
  assert.equal(await kit.count(`waiver_signed_records where template_code = 'trial_class' and signature_method = 'initials'`), 1);
  assert.equal(await kit.count(`waiver_signed_records where template_code = 'lvlup_membership'`), 0);

  const secondClass = await kit.klass();
  const repeat = await kit.book([{ classId: secondClass, first: 'Ava', last: 'Example' }]);
  assert.equal(repeat.status, 200, repeat.text);
  assert.equal(await kit.count(`waiver_signed_records where template_code = 'trial_class'`), 1);
});

test('turning the switch back off leaves the older first-class booking unchanged', async () => {
  await kit.wipe();
  await kit.pool.query(`update crm_feature_flags set enabled = false where key = 'waiver_easy_sign'`);
  const booked = await kit.book([{ classId: await kit.klass(), first: 'Ava', last: 'Example' }]);
  assert.equal(booked.status, 200, booked.text);
  assert.equal(await kit.count('waiver_signed_records'), 1, 'the earlier trial signature stays');
});
