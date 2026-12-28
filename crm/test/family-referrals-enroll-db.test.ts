/** Who sent a new family, saved by every way to enroll. A code never stops anything. Real Postgres, invented people. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { runFamilyReferrals, turnReferrals } from '../src/family-referrals.ts';
import { migrate } from '../src/migrate.ts';
import { mintReferralCode } from '../src/referral-bonus.ts';
import { handleWorkerRequest } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const DB = 'crm_family_referrals_enroll';
const SECRET = 'test-only-secret';
const env = {
  CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1', MEMBERS_PIPELINE_WRITE_ENABLED: '1', PUBLIC_ENROLL_ENABLED: '1',
  AUTHORIZENET_LIVE: '1', BILLING_CHARGES_ENABLED: '1', CONVERSION_BILLING_ENABLED: '1', PUBLIC_RATE_LIMIT: '1000',
};
const ownerActor = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9e9 } as any;
let pool: pg.Pool;
let plan = '';
let n = 0;
const one = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows[0];

async function api(method: string, path: string, body?: unknown, who: { role?: string; schools?: string[]; anon?: boolean } = {}) {
  const token = signToken({ role: 'staff', platformRole: who.role || 'front_desk', email: 'desk@example.test', locationIds: who.schools || ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 } as never, SECRET);
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method, headers: { 'content-type': 'application/json', ...(who.anon ? {} : { authorization: 'Bearer ' + token }) }, body: body == null ? undefined : JSON.stringify(body),
  }), env as never, undefined, { pool });
  return { status: res.status, json: await res.json() as any };
}
/** A family with lessons and a link. */
async function sender(name: string) {
  n += 1;
  const family = (await one(`insert into families (display_name) values ($1) returning id::text as id`, [name])).id;
  const guardian = (await one(`insert into guardians (email, first_name, last_name) values ($1, $2, 'Sender') returning id`, [`sender${n}@example.test`, name])).id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [family, guardian]);
  const member = (await one(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'waunakee', $2, 'Sender', 'active') returning id::text as id`, [family, name + 'Kid'])).id;
  const membership = (await one(`insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on) values ($1, 'waunakee', $2, 'active', 'gymdesk', '2025-01-01', '2025-01-01') returning id`, [family, plan])).id;
  await pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [membership, member]);
  return { family, member, code: String((await mintReferralCode(pool as any, { familyId: family, memberId: null, locationId: 'waunakee' })).code.code) };
}
async function lead(email: string, child: string, code?: string) {
  const id = String((await one(`insert into leads (location_id, guardian_name, child_name, email, phone, pipeline_status) values ('waunakee', 'Lee Marsh', $2, $1, '555-555-0177', 'trial_booked') returning id`, [email, child])).id);
  if (code) await pool.query(`insert into referrals (referral_code_id, referrer_family_id, referred_lead_id, location_id, status, referred_email) select id, family_id, $2, 'waunakee', 'trial_booked', $3 from referral_codes where code = $1`, [code, id, email]);
  return id;
}
const form = (email: string, over: Record<string, unknown> = {}) => ({
  locationId: 'waunakee', guardian: { firstName: 'Lee', lastName: 'Marsh', email, phone: '' }, students: [{ firstName: 'Sam', lastName: 'Marsh', birthDate: '2016-05-01', planId: plan }], ...over,
});
const awards = async () => (await pool.query(`select referrer_family_id::text as referrer, new_family_id::text as family, status, reason, source from family_referral_awards order by created_at`)).rows;

before(async () => {
  bootstrapDatabase(DB);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${DB}` });
  await migrate(pool);
  await pool.query('update intro_credit_settings set is_on = false');
  plan = String((await one(`insert into plans (location_id, name, program, amount_cents, interval, public_sale) values ('waunakee', 'Standard', 'taekwondo', 15000, 'monthly', true) returning id`)).id);
});
after(() => pool.end());
beforeEach(async () => {
  await pool.query('truncate families, guardians, members, memberships, leads, enrollment_requests, referral_codes, referrals, family_referral_changes, tuition_credits cascade');
  await turnReferrals(pool as any, ownerActor, true, new Date(Date.now() - 86400000));
});

test('the desk form: the family’s own link is used by itself, and the lead shows who it is first', async () => {
  const from = await sender('Ana');
  const leadId = await lead('lee1@example.test', 'Sam Marsh', from.code);
  const suggested = await api('GET', `/v1/family-referrals/suggest?leadId=${leadId}`);
  assert.deepEqual([suggested.status, suggested.json.sentBy.name, suggested.json.sentBy.students], [200, 'Ana Sender', 'AnaKid'], JSON.stringify(suggested.json));
  const done = await api('POST', '/v1/enroll/household', form('lee1@example.test', { leadId }));
  assert.equal(done.status, 201, JSON.stringify(done.json));
  assert.deepEqual(await awards(), [{ referrer: from.family, family: done.json.familyId, status: 'waiting', reason: null, source: 'link' }]);
  // The second child of the same family.
  await api('POST', '/v1/enroll/household', form('lee1@example.test', { students: [{ firstName: 'Max', lastName: 'Marsh', birthDate: '2018-05-01', planId: plan }] }));
  assert.equal((await awards()).length, 1);
});

test('the desk picks a family, or Nobody, and that wins over the link', async () => {
  const link = await sender('Ana'), said = await sender('Ben');
  const a = await api('POST', '/v1/enroll/household', form('lee2@example.test', { leadId: await lead('lee2@example.test', 'Sam Marsh', link.code), sentBy: said.family }));
  assert.equal(a.status, 201, JSON.stringify(a.json));
  const b = await api('POST', '/v1/enroll/household', form('lee3@example.test', { leadId: await lead('lee3@example.test', 'Sam Marsh', link.code), sentBy: 'nobody', guardian: { firstName: 'Jo', lastName: 'Park', email: 'lee3@example.test', phone: '' } }));
  assert.equal(b.status, 201, JSON.stringify(b.json));
  assert.deepEqual((await awards()).map(row => [row.referrer, row.source]), [[said.family, 'staff']]);
  // The next morning does not bring the link back.
  await runFamilyReferrals(pool as any);
  assert.equal((await awards()).length, 1);
  // Something that is not a family is left out, and the enrollment is saved.
  const c = await api('POST', '/v1/enroll/household', form('lee4@example.test', { sentBy: 'x\'; drop', guardian: { firstName: 'Kim', lastName: 'Orr', email: 'lee4@example.test', phone: '' } }));
  assert.equal(c.status, 201, JSON.stringify(c.json));
});

test('staff say who sent a lead before it is enrolled', async () => {
  const from = await sender('Ana');
  const leadId = await lead('lee5@example.test', 'Sam Marsh');
  assert.equal((await api('POST', '/v1/family-referrals/sent-by', { leadId, referrerFamilyId: from.family, reason: 'They told us' })).status, 200);
  assert.equal((await api('GET', `/v1/family-referrals/suggest?leadId=${leadId}`)).json.sentBy.familyId, from.family);
  await api('POST', '/v1/enroll/household', form('lee5@example.test', { leadId }));
  assert.deepEqual((await awards()).map(row => [row.referrer, row.source]), [[from.family, 'staff']]);
});

test('the older convert button: found the same day or the next morning', async () => {
  const from = await sender('Ana');
  const leadId = await lead('lee6@example.test', 'Sam Marsh', from.code);
  const done = await api('POST', `/v1/leads/${leadId}/convert`, {}, { role: 'school_lead' });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  const familyId = done.json.familyId;
  // It makes no membership, so nothing is linked until there is one.
  await runFamilyReferrals(pool as any);
  assert.equal((await awards()).length, 0);
  const membership = (await one(`insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on) values ($1, 'waunakee', $2, 'active', 'lvlup', current_date, current_date) returning id`, [familyId, plan])).id;
  await pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [membership, done.json.memberId]);
  await runFamilyReferrals(pool as any);
  assert.deepEqual((await awards()).map(row => [row.referrer, row.family, row.status]), [[from.family, familyId, 'waiting']]);
});

test('the website’s join form keeps the code until staff finish it, and a wrong code changes nothing', async () => {
  const from = await sender('Ana');
  const join = (email: string, child: string, referralCode: string) => api('POST', '/v1/public/enroll/member', {
    locationId: 'waunakee', planId: plan, guardianName: 'Lee Marsh', email, phone: '555-555-0178', childName: child, childAge: '9', birthDate: '2016-05-01', referralCode,
  }, { anon: true });
  const good = await join('lee7@example.test', 'Sam Marsh', from.code.toLowerCase());
  assert.ok(good.status < 300, JSON.stringify(good.json));
  assert.doesNotMatch(JSON.stringify(good.json), /referral/i);
  const request = await one(`select id::text as id, children->0->>'referral' as code from enrollment_requests`);
  assert.equal(request.code, from.code);
  const done = await api('POST', '/v1/enroll/household', form('lee7@example.test', { requestId: request.id }));
  assert.equal(done.status, 201, JSON.stringify(done.json));
  assert.deepEqual((await awards()).map(row => [row.referrer, row.source]), [[from.family, 'link']]);
  const bad = await join('lee8@example.test', 'Kit Marsh', 'WRONG123');
  assert.equal(bad.status, good.status);
  const wrong = await one(`select id::text as id from enrollment_requests where email = 'lee8@example.test'`);
  const saved = await api('POST', '/v1/enroll/household', form('lee8@example.test', { requestId: wrong.id, guardian: { firstName: 'Kay', lastName: 'Orr', email: 'lee8@example.test', phone: '' } }));
  assert.equal(saved.status, 201, JSON.stringify(saved.json));
  assert.equal((await awards()).length, 1);
});

test('off: every form works the same, and no code is kept', async () => {
  const from = await sender('Ana');
  await turnReferrals(pool as any, ownerActor, false);
  const web = await api('POST', '/v1/public/enroll/member', {
    locationId: 'waunakee', planId: plan, guardianName: 'Lee Marsh', email: 'lee9@example.test', phone: '555-555-0179', childName: 'Sam Marsh', childAge: '9', birthDate: '2016-05-01', referralCode: from.code,
  }, { anon: true });
  assert.ok(web.status < 300, JSON.stringify(web.json));
  assert.equal((await one(`select children->0 ? 'referral' as kept from enrollment_requests`)).kept, false);
  const done = await api('POST', '/v1/enroll/household', form('lee9@example.test', { sentBy: from.family }));
  assert.equal(done.status, 201, JSON.stringify(done.json));
  await runFamilyReferrals(pool as any);
  assert.deepEqual([(await awards()).length, (await pool.query('select 1 from tuition_credits')).rowCount], [0, 0]);
});

test('something wrong inside the referral never undoes an enrollment', async () => {
  const from = await sender('Ana');
  await pool.query(`alter table family_referral_awards add constraint break_it check (source = 'never') not valid`);
  try {
    const done = await api('POST', '/v1/enroll/household', form('lee10@example.test', { sentBy: from.family }));
    assert.equal(done.status, 201, JSON.stringify(done.json));
    assert.ok((await one(`select 1 as ok from memberships where family_id = $1`, [done.json.familyId])).ok);
  } finally { await pool.query('alter table family_referral_awards drop constraint break_it'); }
});
