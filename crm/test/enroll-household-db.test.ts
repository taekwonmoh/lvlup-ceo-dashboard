/** Enrolling from the desk, a lead, and the website makes one household. Real Postgres, invented people. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { chicagoToday } from '../src/dates.ts';
import { migrate } from '../src/migrate.ts';
import { handleWorkerRequest } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const DB = 'crm_enroll_household';
const SECRET = 'test-only-secret';
const env = {
  CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1', MEMBERS_PIPELINE_WRITE_ENABLED: '1', PUBLIC_ENROLL_ENABLED: '1',
  AUTHORIZENET_LIVE: '1', BILLING_CHARGES_ENABLED: '1', CONVERSION_BILLING_ENABLED: '1', PUBLIC_RATE_LIMIT: '1000',
};
let pool: pg.Pool;
const plan: Record<string, string> = {};

async function api(method: string, path: string, body?: unknown, who: { role?: string; schools?: string[]; anon?: boolean } = {}) {
  const token = signToken({
    role: 'staff', platformRole: who.role || 'front_desk', email: 'desk@example.test', locationIds: who.schools || ['waunakee'],
    familyIds: [], memberId: null, canFinance: false, exp: 9999999999,
  } as never, SECRET);
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method, headers: { 'content-type': 'application/json', ...(who.anon ? {} : { authorization: 'Bearer ' + token }) },
    body: body == null ? undefined : JSON.stringify(body),
  }), env as never, undefined, { pool });
  return { status: res.status, json: await res.json() as any };
}
const form = (over: Record<string, unknown> = {}, child: Record<string, unknown> = {}) => ({
  locationId: 'waunakee',
  guardian: { firstName: 'Pat', lastName: 'Vale', email: 'pat@example.test', phone: '(555) 555-0101' },
  students: [{ firstName: 'Ivy', lastName: 'Vale', birthDate: '2016-05-01', planId: plan.waunakee, ...child }],
  ...over,
});
const count = async (sql: string, args: unknown[] = []) => Number((await pool.query(`select count(*)::int as n from ${sql}`, args)).rows[0].n);
const schedules = async (membershipId: string) => (await pool.query(
  `select amount_cents::int as amount, billing_cadence, crm_next_bill_on::text as first, source, schedule_status from imported_billing_schedules where membership_id = $1`, [membershipId],
)).rows;
async function lead(values: Record<string, unknown> = {}) {
  const row = { location_id: 'waunakee', guardian_name: 'Lee Marsh', child_name: 'Sam Marsh', email: 'lee@example.test', phone: '555-555-0102', pipeline_status: 'new', ...values };
  const keys = Object.keys(row);
  return String((await pool.query(`insert into leads (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')}) returning id`, Object.values(row))).rows[0].id);
}

before(async () => {
  bootstrapDatabase(DB);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${DB}` });
  await migrate(pool);
  // With the same-day intro credit off, enrolling is as it always was. intro-credit-db.test.ts turns it on.
  await pool.query('update intro_credit_settings set is_on = false');
  for (const [school, program] of [['waunakee', 'taekwondo'], ['verona', 'taekwondo'], ['goninjaW', 'goninja']]) {
    plan[school] = String((await pool.query(
      `insert into plans (location_id, name, program, amount_cents, interval, public_sale) values ($1, 'Standard', $2, 15000, 'monthly', true) returning id`, [school, program],
    )).rows[0].id);
  }
});
after(() => pool.end());

test('the desk form makes a complete household, and a double click makes only one', async () => {
  const both = await Promise.all([api('POST', '/v1/enroll/household', form()), api('POST', '/v1/enroll/household', form())]);
  assert.deepEqual(both.map(res => res.status).sort(), [201, 409], JSON.stringify(both));
  const done = both.find(res => res.status === 201)!.json;
  assert.equal(done.existingFamily, false);
  assert.equal(done.charged, false);
  assert.equal(done.billingReady, true, 'the daily billing run has a schedule to read');
  assert.equal(done.autoBilling, false, 'the owner has not turned on daily billing, so the desk must not be told a card will be charged');
  assert.deepEqual(await schedules(done.members[0].membershipId), [{ amount: 15000, billing_cadence: 'monthly', first: chicagoToday(), source: 'crm', schedule_status: 'active' }]);
  const row = (await pool.query(
    `select m.first_name, m.birth_date::text, m.status, g.first_name as g_first, g.last_name as g_last, g.phone, f.display_name,
            ms.status as ms_status, ms.next_bill_on::text, ms.discount_bps, ms.biller
       from members m join families f on f.id = m.family_id join guardian_families gf on gf.family_id = f.id join guardians g on g.id = gf.guardian_id
       join membership_members mm on mm.member_id = m.id join memberships ms on ms.id = mm.membership_id where g.email = 'pat@example.test'`,
  )).rows;
  assert.deepEqual(row, [{
    first_name: 'Ivy', birth_date: '2016-05-01', status: 'active', g_first: 'Pat', g_last: 'Vale', phone: '+15555550101', display_name: 'Pat Vale',
    ms_status: 'active', next_bill_on: chicagoToday(), discount_bps: 0, biller: 'lvlup',
  }]);
  assert.equal(await count('families'), 1);
  assert.equal(await count(`audit_log where action = 'member_enrolled'`), 1);
  assert.equal(await count('charges'), 0);
});

test('a brother joins the same family by email in any case, or by phone with the same last name', async () => {
  const email = await api('POST', '/v1/enroll/household', form({ guardian: { firstName: 'Patricia', lastName: 'Vale', email: 'PAT@Example.test', phone: '' } }, { firstName: 'Bo', birthDate: '2018-02-02' }));
  assert.equal(email.status, 201);
  assert.equal(email.json.existingFamily, true);
  const phone = await api('POST', '/v1/enroll/household', form({ guardian: { firstName: 'Dana', lastName: 'Vale', email: 'dana@example.test', phone: '5555550101' } }, { firstName: 'Cy', birthDate: '2019-02-02' }));
  assert.equal(phone.json.familyId, email.json.familyId);
  assert.equal(await count('families'), 1);
  const kept = (await pool.query(`select first_name, phone from guardians where email = 'pat@example.test'`)).rows;
  assert.deepEqual(kept, [{ first_name: 'Pat', phone: '+15555550101' }]);
  // The same phone with another name is somebody else.
  const other = await api('POST', '/v1/enroll/household', form({ guardian: { firstName: 'Gus', lastName: 'Oak', email: 'gus@example.test', phone: '5555550101' } }, { firstName: 'Al', lastName: 'Oak' }));
  assert.equal(other.json.existingFamily, false);
});

test('a missing birthday, a plan from another school, or a past payment date saves nothing', async () => {
  const before = [await count('families'), await count('members'), await count('memberships')];
  const fresh = { guardian: { firstName: 'New', lastName: 'Person', email: 'new@example.test' } };
  const tries = [
    [form(fresh, { birthDate: '' }), 'bad_birth_date'], [form(fresh, { birthDate: '2015-02-30' }), 'bad_birth_date'],
    [form(fresh, { planId: '' }), 'bad_plan'], [form(fresh, { planId: plan.verona }), 'bad_plan'],
    [form({ ...fresh, firstPaymentOn: '2020-01-01' }), 'bad_first_payment'], [form({ guardian: { ...fresh.guardian, email: '' } }), 'bad_email'],
    [form({ guardian: { ...fresh.guardian, phone: '12' } }), 'bad_phone'],
    [form({ ...fresh, students: [form().students[0], { ...form().students[0], birthDate: '' }] }), 'bad_birth_date'],
  ] as const;
  for (const [body, code] of tries) {
    const res = await api('POST', '/v1/enroll/household', body);
    assert.equal(res.json.error?.code, code, JSON.stringify(res.json));
  }
  assert.deepEqual([await count('families'), await count('members'), await count('memberships')], before);
});

test('who can enroll: not an instructor, not another school, and the desk gives no discount', async () => {
  const body = form({ guardian: { firstName: 'Kit', lastName: 'Rue', email: 'kit@example.test' } }, { firstName: 'Di', lastName: 'Rue' });
  assert.equal((await api('POST', '/v1/enroll/household', body, { anon: true })).status, 401);
  assert.equal((await api('POST', '/v1/enroll/household', body, { role: 'coach' })).status, 403);
  assert.equal((await api('POST', '/v1/enroll/household', body, { schools: ['verona'] })).status, 404);
  assert.equal((await api('POST', '/v1/enroll/household', { ...body, discountPercent: 10 })).status, 403);
  const res = await api('POST', '/v1/enroll/household', { ...body, discountPercent: 10 }, { role: 'school_lead' });
  assert.equal(res.json.members[0].amountCents, 13500);
  assert.equal((await pool.query(`select discount_bps from memberships where id = $1`, [res.json.members[0].membershipId])).rows[0].discount_bps, 1000);
  assert.deepEqual((await schedules(res.json.members[0].membershipId)).map(row => row.amount), [13500], 'the daily run bills the discounted price');
  const free = await api('POST', '/v1/enroll/household', { ...form({ guardian: { firstName: 'Kai', lastName: 'Free', email: 'free@example.test' } }, { firstName: 'Lu', lastName: 'Free' }), discountPercent: 100 }, { role: 'school_lead' });
  assert.equal(free.json.billingReady, true, JSON.stringify(free.json));
  assert.deepEqual(await schedules(free.json.members[0].membershipId), [], 'nothing to bill');
});

test('enrolling from a lead keeps the parent, the waiver, and the lead in one place', async () => {
  const id = await lead();
  await pool.query(`insert into lead_waivers (lead_id, waiver_version, signer_name, signed_on, minor) values ($1, 'form', 'Lee Marsh', '2026-12-01', true)`, [id]);
  const filled = await api('GET', `/v1/enroll/lead/${id}`);
  assert.deepEqual(filled.json.guardian, { firstName: 'Lee', lastName: 'Marsh', email: 'lee@example.test', phone: '555-555-0102' });
  assert.equal((await api('GET', `/v1/enroll/lead/${id}`, undefined, { schools: ['verona'] })).status, 404);
  const body = form({ leadId: id, guardian: { firstName: 'Lee', lastName: 'Marsh', email: 'lee@example.test', phone: '5555550102' } }, { firstName: 'Sam', lastName: 'Marsh' });
  const res = await api('POST', '/v1/enroll/household', body);
  assert.equal(res.status, 201, JSON.stringify(res.json));
  const saved = (await pool.query(`select pipeline_status, status, converted_member_id from leads where id = $1`, [id])).rows[0];
  assert.deepEqual(saved, { pipeline_status: 'converted', status: 'enrolled', converted_member_id: res.json.members[0].memberId });
  assert.equal(await count('waivers where member_id = $1', [res.json.members[0].memberId]), 1);
  assert.equal((await api('POST', '/v1/enroll/household', body)).status, 409);
  const verona = await lead({ location_id: 'verona' });
  assert.equal((await api('POST', '/v1/enroll/household', { ...body, leadId: verona })).status, 404);
});

test('every student on the form takes their own lead with them, whichever lead the form was opened from', async () => {
  const mail = { email: 'mo@example.test', phone: '555-555-0190', guardian_name: 'Mo Park' };
  const [ava, ben] = [await lead({ ...mail, child_name: 'Ava Park' }), await lead({ ...mail, child_name: 'Ben' })];
  // The same child typed online with another phone, a brother who is not on the form, one at another school, and one that was closed.
  const again = await lead({ ...mail, phone: '555-555-0191', child_name: 'Ben Park' });
  const others = [await lead({ ...mail, child_name: 'Cy Park' }), await lead({ ...mail, child_name: 'Ben Park', location_id: 'verona' }), await lead({ ...mail, child_name: 'Ben Other' }), await lead({ ...mail, child_name: 'Ben Park', pipeline_status: 'lost' })];
  await pool.query(`insert into lead_waivers (lead_id, waiver_version, signer_name, signed_on, minor) values ($1, 'form', 'Mo Park', '2026-12-01', true)`, [ben]);
  const student = (firstName: string) => ({ firstName, lastName: 'Park', birthDate: '2018-05-01', planId: plan.waunakee });
  // Opened from Ben, with Ava typed first. The desk typed another email: the family is the lead's too.
  const res = await api('POST', '/v1/enroll/household', { locationId: 'waunakee', leadId: ben, guardian: { firstName: 'Mo', lastName: 'Park', email: 'mo.new@example.test', phone: '5555550199' }, students: [student('Ava'), student('Ben')] });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  const [avaIs, benIs] = res.json.members.map((row: any) => row.memberId);
  const now = async (ids: string[]) => (await pool.query(`select pipeline_status as stage, status, converted_member_id as member from leads where id = any($1::uuid[]) order by array_position($1::uuid[], id)`, [ids])).rows;
  assert.deepEqual(await now([ava, ben, again]), [avaIs, benIs, benIs].map(member => ({ stage: 'converted', status: 'enrolled', member })));
  assert.deepEqual((await now(others)).map(row => [row.stage, row.member]), [['new', null], ['new', null], ['new', null], ['lost', null]]);
  assert.equal(await count('waivers where member_id = $1', [benIs]), 1, 'the waiver goes with the child who signed up on it');
  assert.equal(await count('waivers where member_id = $1', [avaIs]), 0);
});

test('a website sign-up, or one with no lead picked, closes the lead of that child too', async () => {
  for (const [first, how] of [['Zed', 'nothing picked'], ['Yan', 'website request']]) {
    const mail = { email: `${first.toLowerCase()}@example.test`, phone: '' };
    const id = await lead({ ...mail, child_name: first });
    const requestId = how === 'website request' ? String((await pool.query(
      `insert into enrollment_requests (location_id, plan_id, guardian_first_name, guardian_last_name, email, phone, children, request_key) values ('waunakee', $1, 'Lee', 'Marsh', $2, '', $3::jsonb, $4) returning id`,
      [plan.waunakee, mail.email, JSON.stringify([{ firstName: first, lastName: 'Marsh' }]), 'web:' + mail.email])).rows[0].id) : null;
    const res = await api('POST', '/v1/enroll/household', form({ requestId, guardian: { firstName: 'Lee', lastName: 'Marsh', email: mail.email, phone: '' } }, { firstName: first, lastName: 'Marsh' }));
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.deepEqual((await pool.query(`select pipeline_status, converted_member_id from leads where id = $1`, [id])).rows[0], { pipeline_status: 'converted', converted_member_id: res.json.members[0].memberId }, how);
  }
});

test('the older convert routes reuse the family, use the parent’s name, and convert once', async () => {
  const id = await lead({ email: 'Ann@example.test', guardian_name: 'Ann Reed', child_name: 'Zoe Reed', phone: '5555550103' });
  const first = await api('POST', `/v1/leads/${id}/convert`, {});
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal((await api('POST', `/v1/leads/${id}/convert`, {})).json.memberId, first.json.memberId);
  const parent = (await pool.query(`select first_name, last_name, phone from guardians where email = 'ann@example.test'`)).rows;
  assert.deepEqual(parent, [{ first_name: 'Ann', last_name: 'Reed', phone: '+15555550103' }]);
  const sibling = await lead({ email: 'ann@example.test', guardian_name: 'Ann Reed', child_name: 'Max Reed', pipeline_status: 'trial_attended' });
  const second = await api('POST', '/v1/members/pipeline/convert-with-plan', { leadId: sibling, planId: plan.waunakee });
  assert.equal(second.status, 201, JSON.stringify(second.json));
  assert.equal(await count(`guardians where lower(email) = 'ann@example.test'`), 1);
  assert.equal((await pool.query(`select count(distinct family_id)::int as n from members where last_name = 'Reed'`)).rows[0].n, 1);
  // The trial record becomes the member, and the trial membership is closed.
  const zoe = await api('POST', '/v1/enroll/household', form({ guardian: { firstName: 'Ann', lastName: 'Reed', email: 'ann@example.test' } }, { firstName: 'Zoe', lastName: 'Reed' }));
  assert.equal(zoe.json.members[0].memberId, first.json.memberId);
  const statuses = (await pool.query(`select ms.status from memberships ms join membership_members mm on mm.membership_id = ms.id where mm.member_id = $1 order by 1`, [first.json.memberId])).rows.map(row => row.status);
  assert.deepEqual(statuses.sort(), ['active', 'superseded']);
});

test('a saved card only goes on its own family', async () => {
  const mine = (await pool.query(`select family_id from members where first_name = 'Ivy'`)).rows[0].family_id;
  const theirs = (await pool.query(`select family_id from members where first_name = 'Sam'`)).rows[0].family_id;
  const card = String((await pool.query(
    `insert into payment_profiles (location_id, family_id, customer_profile_id, payment_profile_id) values ('waunakee', $1, 'c1', 'p1') returning id`, [theirs],
  )).rows[0].id);
  const add = (family: string) => api('POST', `/v1/families/${family}/members`, { person: { firstName: 'Quinn', lastName: 'Vale', birthDate: '2015-01-01' }, planId: plan.waunakee, payment: { paymentProfileRef: card } });
  assert.equal((await add(mine)).json.error.code, 'bad_payment_profile');
  assert.equal(await count(`members where first_name = 'Quinn'`), 0);
  assert.equal((await add(theirs)).status, 201);
  assert.equal((await api('POST', `/v1/families/${mine}/members`, { person: { firstName: 'Rae', lastName: 'Vale' }, planId: plan.verona }, { schools: ['verona'] })).status, 404);
});

test('a website signup waits for staff, once, and is finished at the desk', async () => {
  const plans = await api('GET', '/v1/public/enroll/plans?school=waunakee', undefined, { anon: true });
  assert.equal(plans.status, 200);
  assert.ok(plans.json.plans.some((row: any) => row.planId === plan.waunakee));
  const signup = { school: 'waunakee', planId: plan.waunakee, term: 'monthly', guardianName: 'Web Parent', email: 'web@example.test', childName: 'Finn Parent', childAge: '9' };
  const before = await count('members');
  assert.equal((await api('POST', '/v1/public/enroll/member', signup, { anon: true })).status, 201);
  const again = await api('POST', '/v1/public/enroll/member', { ...signup, childName: 'finn Parent-Hill' }, { anon: true });
  assert.equal(again.json.pending, true);
  assert.equal(again.json.memberId, undefined);
  assert.equal(await count('members'), before);
  assert.equal((await api('GET', '/v1/enroll/requests', undefined, { anon: true })).status, 401);
  assert.equal((await api('GET', '/v1/enroll/requests', undefined, { schools: ['verona'] })).json.requests.length, 0);
  const list = (await api('GET', '/v1/enroll/requests?locationId=waunakee')).json.requests;
  assert.equal(list.length, 1);
  assert.equal(list[0].students[0].lastName, 'Parent-Hill', 'a second try for the same child updates it');
  const body = form({ requestId: list[0].id, guardian: { firstName: 'Web', lastName: 'Parent', email: 'web@example.test' } }, { firstName: 'Finn', lastName: 'Parent' });
  assert.equal((await api('POST', '/v1/enroll/household', body)).status, 201);
  assert.equal((await api('POST', '/v1/enroll/household', body)).status, 409);
  assert.equal((await api('GET', '/v1/enroll/requests')).json.requests.length, 0);
  await api('POST', '/v1/public/enroll/member', { ...signup, email: 'web2@example.test' }, { anon: true });
  const next = (await api('GET', '/v1/enroll/requests')).json.requests[0];
  assert.equal((await api('POST', `/v1/enroll/requests/${next.id}/decline`, {}, { schools: ['verona'] })).status, 404);
  assert.equal((await api('POST', `/v1/enroll/requests/${next.id}/decline`, {})).status, 200);
  assert.equal((await api('POST', `/v1/enroll/requests/${next.id}/decline`, {})).status, 409);
});

test('a brother or sister is a second request, from the website and from texted links', async () => {
  const waiting = async () => (await api('GET', '/v1/enroll/requests?locationId=waunakee')).json.requests.map((r: any) => [r.students[0].firstName, r.leadId, r.guardian.email]);
  const web = (childName: string, email = 'sib@example.test') => api('POST', '/v1/public/enroll/member', { school: 'waunakee', planId: plan.waunakee, guardianName: 'Sib Parent', email, childName }, { anon: true });
  await web('Finn Sib');
  await web('Rose Sib');
  assert.deepEqual(await waiting(), [['Finn', null, 'sib@example.test'], ['Rose', null, 'sib@example.test']]);
  await pool.query(`update enrollment_requests set status = 'declined'`);

  const link = async (leadId: string) => (await api('POST', '/v1/enroll/link', { leadId, path: 'member', school: 'waunakee', plan: plan.waunakee })).json.token;
  const finish = (token: string, child: string, email = 'two@example.test') => api('POST', '/v1/public/enroll/complete', { token, parent: 'Two Kids', child, email }, { anon: true });
  const [sam, max] = [await lead({ child_name: 'Sam Kids', email: 'two@example.test' }), await lead({ child_name: 'Max Kids', email: 'two@example.test' })];
  const samLink = await link(sam);
  for (const [token, child] of [[samLink, 'Sam Kids'], [await link(max), 'Max Kids']]) {
    const res = await finish(token, child);
    assert.equal(res.status, 201, JSON.stringify(res.json));
  }
  assert.deepEqual(await waiting(), [['Sam', sam, 'two@example.test'], ['Max', max, 'two@example.test']]);
  // A stranger who types the same email and name on the website changes neither.
  await web('Sam Kids', 'two@example.test');
  assert.deepEqual(await waiting(), [['Sam', sam, 'two@example.test'], ['Max', max, 'two@example.test'], ['Sam', null, 'two@example.test']]);
  // The same link used for another child adds that child, and stays usable after the lead is a member.
  await finish(samLink, 'Ava Kids');
  const list = (await api('GET', '/v1/enroll/requests')).json.requests;
  const enroll = (r: any) => api('POST', '/v1/enroll/household', form(
    { requestId: r.id, leadId: r.leadId, guardian: { firstName: 'Two', lastName: 'Kids', email: 'two@example.test' } }, { firstName: r.students[0].firstName, lastName: 'Kids' },
  ));
  const first = await enroll(list.find((r: any) => r.leadId === sam && r.students[0].firstName === 'Sam'));
  assert.equal(first.status, 201, JSON.stringify(first.json));
  const ava = (await api('GET', '/v1/enroll/requests')).json.requests.find((r: any) => r.students[0].firstName === 'Ava');
  assert.equal(ava.leadId, null, 'that lead is already a member');
  const second = await enroll(ava);
  assert.equal(second.status, 201, JSON.stringify(second.json));
  assert.equal(second.json.familyId, first.json.familyId);
  await pool.query(`update enrollment_requests set status = 'declined' where status = 'new'`);
});

test('a parent signed in with live payments on cannot make a child an active member', async () => {
  const token = signToken({ role: 'guardian', email: 'pat@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 } as never, SECRET);
  const res = await handleWorkerRequest(new Request('https://crm.test/v1/enroll/family', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ newFamily: {}, members: [{ person: { firstName: 'Free' }, planId: plan.waunakee }] }),
  }), env as never, undefined, { pool });
  assert.equal(res.status, 403);
  assert.equal(await count(`members where first_name = 'Free'`), 0);
});

test('one student can train at LVLUP and Go Ninja in the same family', async () => {
  const res = await api('POST', '/v1/enroll/household', form({ locationId: 'goninjaW' }, { planId: plan.goninjaW }), { schools: ['goninjaW'] });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.equal(res.json.existingFamily, true);
  const elsewhere = await api('POST', '/v1/enroll/household', form({ locationId: 'verona' }, { planId: plan.verona }), { schools: ['verona'] });
  assert.equal(elsewhere.status, 409);
  assert.match(elsewhere.json.error.message, /already has a membership at Waunakee/);
});

test('the desk can add a lead without a login, a plan, or a charge, and not twice', async () => {
  const body = { locationId: 'waunakee', student: { firstName: 'Remy', lastName: 'Holt' }, guardian: { firstName: 'Kai', lastName: 'Holt', phone: '(555) 555-0177' } };
  const made = await api('POST', '/v1/enroll/new-lead', body);
  assert.equal(made.status, 201, JSON.stringify(made.json));
  assert.equal(await count(`leads where child_name = 'Remy Holt' and pipeline_status = 'new'`), 1);
  assert.equal(await count(`members where first_name = 'Remy'`), 0);
  assert.equal((await api('POST', '/v1/enroll/new-lead', body)).status, 409);
  assert.equal((await api('POST', '/v1/enroll/new-lead', { ...body, student: { firstName: 'Ola' }, guardian: { firstName: 'Kai' } })).status, 400);
  assert.equal((await api('POST', '/v1/enroll/new-lead', body, { schools: ['verona'] })).status, 404);
  assert.equal((await api('POST', '/v1/enroll/new-lead', body, { anon: true })).status, 401);
});
