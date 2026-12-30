/**
 * Standard 3x is not for a student under 8. The owner: "Tigers age child should not be able to sign up
 * for 3X at all. They need to do the standard 2X, and if they want more than that, they would need to
 * join Tiger Leaders." Real Postgres, the real routes, invented people and prices.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { chicagoToday } from '../src/dates.ts';
import { migrate } from '../src/migrate.ts';
import { assertThreeXAge, isStandardThreeX, THREE_X_AGE_WORDS } from '../src/three-x-age.ts';
import { handleWorkerRequest } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const DB = 'crm_three_x_age';
const SECRET = 'test-only-secret';
const env = {
  CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1', MEMBERS_PIPELINE_WRITE_ENABLED: '1', PUBLIC_ENROLL_ENABLED: '1',
  AUTHORIZENET_LIVE: '1', BILLING_CHARGES_ENABLED: '1', CONVERSION_BILLING_ENABLED: '1', PUBLIC_RATE_LIMIT: '1000',
};
const TODAY = chicagoToday();
/** A birthday that many whole years back, less a day or plus a day. */
const born = (years: number, days = 0) => {
  const d = new Date(TODAY + 'T00:00:00Z');
  d.setUTCFullYear(d.getUTCFullYear() - years);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
let pool: pg.Pool;
const plan: Record<string, string> = {};
let made = 0;

async function api(method: string, path: string, body?: unknown, who: { role?: string; anon?: boolean } = {}) {
  const token = signToken({
    role: 'staff', platformRole: who.role || 'front_desk', email: 'desk@example.test', locationIds: ['waunakee'],
    familyIds: [], memberId: null, canFinance: false, exp: 9999999999,
  } as never, SECRET);
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method, headers: { 'content-type': 'application/json', ...(who.anon ? {} : { authorization: 'Bearer ' + token }) },
    body: body == null ? undefined : JSON.stringify(body),
  }), env as never, undefined, { pool });
  return { status: res.status, json: await res.json() as any };
}
const form = (planId: string, birthDate: string, first = 'Ivy') => {
  made += 1;
  return {
    locationId: 'waunakee',
    guardian: { firstName: 'Pat', lastName: `Vale${made}`, email: `pat${made}@example.test`, phone: '' },
    students: [{ firstName: first, lastName: `Vale${made}`, birthDate, planId }],
  };
};
const count = async (table: string) => Number((await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n);

before(async () => {
  bootstrapDatabase(DB);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${DB}` });
  await migrate(pool);
  await pool.query('update intro_credit_settings set is_on = false');
  const sell = async (key: string, name: string, cents: number, interval = 'every_4_weeks') => {
    plan[key] = String((await pool.query(
      `insert into plans (location_id, name, program, amount_cents, interval, public_sale, offered) values ('waunakee', $1, 'taekwondo', $2, $3, true, true) returning id`, [name, cents, interval])).rows[0].id);
  };
  await sell('two', '2027 Standard Membership', 22400);
  await sell('three', '2027 Standard 3x Membership', 26900);
  await sell('threeSix', '2027 Standard 3x Membership - 6 months prepaid', 157365, 'every_6_months');
  await sell('unlisted', 'Standard 3X a week', 26900);
  await sell('adp', '2027 Athlete Development Program', 27900);
  await pool.query('delete from class_access_plans');
  for (const [name, group, perWeek] of [['2027 Standard Membership', 'standard', 2], ['2027 Standard 3x Membership', 'standard', 3], ['2027 Athlete Development Program', 'adp', null]] as const) {
    await pool.query(`insert into class_access_plans (name_key, name, plan_group, per_week) values (public.class_name_key($1), $1, $2, $3)`, [name, group, perWeek]);
  }
});
after(() => pool.end());

test('which plans are Standard 3x: the class access list, the name without the prepaid ending, and the name alone for a plan the list does not know', async () => {
  assert.equal(await isStandardThreeX(pool as any, plan.three), true);
  assert.equal(await isStandardThreeX(pool as any, plan.threeSix), true, 'the 6 months prepaid plan is the same membership');
  assert.equal(await isStandardThreeX(pool as any, plan.unlisted), true, 'not on the list yet, read by its name');
  assert.equal(await isStandardThreeX(pool as any, plan.two), false);
  assert.equal(await isStandardThreeX(pool as any, plan.adp), false);
  assert.equal(await isStandardThreeX(pool as any, null), false);
  assert.equal(await isStandardThreeX(pool as any, 'not-an-id'), false);
});

test('the day decides: under 8 is refused, 8 today is not, and an unknown age is refused or let through as the road says', async () => {
  const ask = (students: Array<{ name: string; birthDate: string | null; age?: string | null }>, noBirth: 'refuse' | 'allow', audience: 'staff' | 'family' = 'staff', planId = plan.three) =>
    assertThreeXAge(pool as any, { planId, students, audience, noBirth, today: TODAY });
  await assert.rejects(ask([{ name: 'Ivy', birthDate: born(8, 1) }], 'refuse'), { code: 'three_x_age', status: 409, message: THREE_X_AGE_WORDS.staff('Ivy') });
  await assert.rejects(ask([{ name: 'Ivy', birthDate: born(5) }], 'allow', 'family'), { code: 'three_x_age', message: THREE_X_AGE_WORDS.family });
  await ask([{ name: 'Ivy', birthDate: born(8) }], 'refuse');
  await ask([{ name: 'Ivy', birthDate: born(30) }], 'refuse');
  await assert.rejects(ask([{ name: 'Ivy', birthDate: null }], 'refuse'), { code: 'three_x_age', message: THREE_X_AGE_WORDS.staffNoBirth('Ivy') });
  await assert.rejects(ask([{ name: '', birthDate: null }], 'refuse', 'family'), { code: 'three_x_age', message: THREE_X_AGE_WORDS.familyNoBirth });
  await ask([{ name: 'Ivy', birthDate: null }], 'allow');
  // An age somebody typed is used only when there is no birth date.
  await assert.rejects(ask([{ name: 'Ivy', birthDate: null, age: '6' }], 'allow', 'family'), { code: 'three_x_age' });
  await ask([{ name: 'Ivy', birthDate: null, age: '9' }], 'refuse');
  // One young student among two is enough. Any other plan asks nothing.
  await assert.rejects(ask([{ name: 'Al', birthDate: born(12) }, { name: 'Bo', birthDate: born(6) }], 'refuse'), { message: THREE_X_AGE_WORDS.staff('Bo') });
  await ask([{ name: 'Ivy', birthDate: born(5) }], 'refuse', 'staff', plan.two);
  await ask([{ name: 'Ivy', birthDate: null }], 'refuse', 'staff', plan.adp);
});

test('staff enrollment: a student under 8 cannot be put on Standard 3x, by the desk or an owner, and nothing is saved', async () => {
  const before = [await count('families'), await count('members'), await count('memberships')];
  for (const key of ['three', 'threeSix', 'unlisted']) {
    for (const role of ['front_desk', 'school_lead', 'owner']) {
      const res = await api('POST', '/v1/enroll/household', form(plan[key], born(7)), { role });
      assert.deepEqual([res.status, res.json.error?.code, res.json.error?.message], [409, 'three_x_age', THREE_X_AGE_WORDS.staff('Ivy')], `${key} ${role} ${JSON.stringify(res.json)}`);
    }
  }
  assert.deepEqual([await count('families'), await count('members'), await count('memberships')], before);
  // The price is refused too, once the birthday is typed. Before it is typed the price is shown.
  const quote = (birthDate: string) => api('POST', '/v1/enroll/quote', { locationId: 'waunakee', students: [{ firstName: 'Ivy', lastName: 'Vale', birthDate, planId: plan.three }] });
  assert.equal((await quote(born(6))).json.error?.code, 'three_x_age');
  assert.ok((await quote('')).status < 300);
  // The same child on Standard 2x, and an 8 year old on 3x, enroll as always.
  const two = await api('POST', '/v1/enroll/household', form(plan.two, born(7)));
  assert.ok(two.status < 300, JSON.stringify(two.json));
  const eight = await api('POST', '/v1/enroll/household', form(plan.three, born(8)));
  assert.ok(eight.status < 300, JSON.stringify(eight.json));
});

test('the website sign-up: a birthday or an age under 8 with Standard 3x is refused with plain words, and no request is saved', async () => {
  const ask = (more: Record<string, unknown>, planId = plan.three) => {
    made += 1;
    return api('POST', '/v1/public/enroll/member', { school: 'waunakee', planId, email: `web${made}@example.test`, guardianName: 'Lee Marsh', childName: 'Sam Marsh', ...more }, { anon: true });
  };
  const before = await count('enrollment_requests');
  for (const more of [{ birthDate: born(6) }, { childAge: '5' }]) {
    const res = await ask(more);
    assert.deepEqual([res.status, res.json.error?.code, res.json.error?.message], [409, 'three_x_age', THREE_X_AGE_WORDS.family], JSON.stringify(res.json));
  }
  assert.equal(await count('enrollment_requests'), before);
  // Standard 2x for the same child, and 3x for an older one, go to staff as always.
  assert.ok((await ask({ birthDate: born(6) }, plan.two)).status < 300);
  assert.ok((await ask({ birthDate: born(10) })).status < 300);
  // With no birthday the request waits for staff, and finishing it at the desk asks again.
  assert.ok((await ask({})).status < 300);
  assert.equal(await count('enrollment_requests'), before + 3);
});
