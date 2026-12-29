/**
 * The members app and a membership that goes back to standard, on a real database. Invented
 * families and prices.
 *
 *   - no family route moves a membership down: every address that did is refused, whatever the switches say
 *   - the Membership upgrade page reads one line with the school's email, for a student in an upgraded program
 *   - staff still move a membership down with Change membership
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { chicagoToday } from '../src/dates.ts';
import { makeWorld, type Kid, type World } from './billing-world.ts';

const TODAY = chicagoToday();
const plus = (days: number, from = TODAY) => new Date(Date.parse(from) + days * 86400000).toISOString().slice(0, 10);
const DUE = plus(7) > '2027-01-05' ? plus(7) : '2027-01-05';
const SOME_ID = '00000000-0000-4000-8000-000000000001';
const MAIL = { RESEND_REPLY_TO_WAUNAKEE: 'LVLUP <office-w@example.test>', RESEND_REPLY_TO_EASTMAD: 'office-e@example.test' };
const lineFor = (email: string) => `To change back to the standard membership, email us at ${email}.`;
const NO_EMAIL = 'To change back to the standard membership, email us. Ask the front desk for the email address.';

let w: World;
let manager = '';
let desk = '';
let adp = '';
let standard = '';

const group = (name: string, planGroup: string) => w.pool.query(
  `insert into class_access_plans (name_key, name, plan_group) values (public.class_name_key($1), $1, $2) on conflict (name_key) do update set plan_group = excluded.plan_group`, [name, planGroup]);
const flags = (...on: string[]) => w.pool.query(`update crm_feature_flags set enabled = (key = any($1::text[])) where key like 'upgrade_%'`, [on]);

before(async () => { w = await makeWorld('crm_upgrade_family_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => {
  await w.reset();
  await w.pool.query('truncate membership_transfers, scheduled_cancellations, membership_upgrades, membership_step_downs, scheduled_payment_overrides, billing_gateway_claims cascade');
  await w.pool.query(`delete from school_settings where section = 'memberships'`);
  await flags('upgrade_flow');
  const login = (role: string, access: Record<string, boolean>) => w.login({
    role: 'staff', platformRole: role, email: `${role}@example.test`, locationIds: ['waunakee', 'eastmad', 'deforest'], canFinance: access.revenue === true, access,
  });
  manager = login('school_lead', { revenue: true, billing: true });
  desk = login('front_desk', { pos: true });
  adp = await w.plan('waunakee', 'Athlete Development Program', 25900);
  standard = await w.plan('waunakee', 'Standard', 19900);
  await group('Standard', 'standard');
  await group('Athlete Development Program', 'adp');
  await group('Tiger Leaders', 'tigers');
  await group('Legacy Training Team', 'legacy');
});

const ok = (out: { status: number; body: any }) => { assert.equal(out.status, 200, JSON.stringify(out.body)); return out.body; };
const refused = (out: { status: number; body: any }, status: number, code: string, message?: string) => {
  assert.equal(out.status, status, JSON.stringify(out.body));
  assert.equal(out.body.error.code, code, JSON.stringify(out.body));
  if (message != null) assert.equal(out.body.error.message, message);
};
/** The parent of this student's family, signed in to the members app. */
async function parentOf(kid: Kid) {
  const email = (await w.one(`select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1`, [kid.family])).email as string;
  return w.login({ role: 'guardian', email, locationIds: [], familyIds: [kid.family], canFinance: false, platformRole: 'family' });
}
const page = async (who: string, env: Record<string, string> = MAIL) => ok(await w.call(who, 'GET', '/v1/me/upgrade', undefined, env));
const adpKid = (over: Parameters<World['kid']>[0] = {}) => w.kid({ cents: 25900, dueOn: DUE, planName: 'Athlete Development Program', ...over });
const everything = async () => JSON.stringify([
  await w.rows(`select to_jsonb(t) as row from membership_transfers t order by id`),
  await w.rows(`select to_jsonb(t) as row from membership_step_downs t order by id`),
  await w.rows(`select to_jsonb(t) as row from imported_billing_schedules t order by id`),
  await w.rows(`select id, plan_id, status from memberships order by id`),
  await w.rows(`select count(*)::int as n from audit_log`),
]);

test('no family route moves a membership down, with every switch on and also off', async () => {
  const kid = await adpKid();
  const parent = await parentOf(kid);
  const adult = w.login({ role: 'member', email: 'adult@example.test', locationIds: [], familyIds: [], memberId: kid.member, canFinance: false, platformRole: 'family' });
  await w.pool.query(`update members set birth_date = ($2::date - interval '30 years')::date where id = $1`, [kid.member, TODAY]);
  const before = await everything();
  const asks: Array<[string, string, Record<string, unknown>]> = [
    ['POST', '/v1/me/upgrade/step-down', { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 19900, agree: true }],
    ['POST', `/v1/me/upgrade/step-down/${SOME_ID}/withdraw`, {}],
    ['POST', '/v1/me/upgrade', { membershipId: kid.membership, agree: true }],
    ['GET', '/v1/me/upgrade/step-down', {}],
  ];
  for (const on of [[], ['upgrade_flow', 'upgrade_step_down', 'upgrade_public_terms']]) {
    await flags(...on);
    for (const who of [parent, adult]) {
      for (const [method, path, body] of asks) refused(await w.call(who, method, path, method === 'GET' ? undefined : body, MAIL), 404, 'not_found');
      // The way staff change a membership is not open to a family either.
      const direct = await w.call(who, 'POST', `/v1/memberships/${kid.membership}/transfer`, { toPlanId: standard, amountCents: 19900 }, MAIL);
      assert.ok(direct.status === 401 || direct.status === 403 || direct.status === 404, `${direct.status} ${JSON.stringify(direct.body)}`);
    }
    // There is no list of family asks for staff either.
    refused(await w.call(manager, 'POST', `/v1/upgrades/step-downs/${SOME_ID}/finish`, { toPlanId: standard, amountCents: 19900 }), 404, 'not_found');
    refused(await w.call(manager, 'POST', `/v1/upgrades/step-downs/${SOME_ID}/cancel`, { note: 'x' }), 404, 'not_found');
  }
  assert.equal(await everything(), before, 'nothing was written');
  assert.equal(w.charges.length, 0);
});

test('a student in an upgraded program: one line with the school email, the one the hold page gives', async () => {
  const kid = await adpKid();
  const parent = await parentOf(kid);
  assert.deepEqual(await page(parent), { changeBack: [lineFor('office-w@example.test')], offer: null });
  // What staff typed in Settings wins, as it does for holds and cancelling.
  await w.pool.query(`insert into school_settings (location_id, section, saved) values ('waunakee', 'memberships', $1::jsonb)`, [JSON.stringify({ familyEmail: 'families@example.test' })]);
  assert.deepEqual((await page(parent)).changeBack, [lineFor('families@example.test')]);
  // A school with no address set up: no address is made up. A send-from address is not used.
  await w.pool.query(`delete from school_settings where section = 'memberships'`);
  assert.deepEqual((await page(parent, { RESEND_FROM_WAUNAKEE: 'LVLUP <send-only@example.test>' })).changeBack, [NO_EMAIL]);

  // Tiger Leaders and Legacy too. Brothers and sisters at one school share the line.
  for (const planName of ['Tiger Leaders', 'Legacy Training Team']) {
    const other = await adpKid({ planName });
    assert.deepEqual((await page(await parentOf(other))).changeBack, [lineFor('office-w@example.test')], planName);
  }
  await adpKid({ family: kid.family });
  assert.deepEqual((await page(parent)).changeBack, [lineFor('office-w@example.test')]);
  // A second school gets its own line.
  await adpKid({ family: kid.family, location: 'eastmad' });
  assert.deepEqual((await page(parent)).changeBack, [lineFor('office-e@example.test'), lineFor('office-w@example.test')]);
});

test('no line for a standard student, a student who left, or a membership that ended', async () => {
  const plain = await w.kid({ cents: 19900, dueOn: DUE });
  assert.deepEqual(await page(await parentOf(plain)), { changeBack: [], offer: null });
  const left = await adpKid({ memberStatus: 'cancelled' });
  assert.deepEqual((await page(await parentOf(left))).changeBack, []);
  const ended = await adpKid({ status: 'cancelled' });
  assert.deepEqual((await page(await parentOf(ended))).changeBack, []);
});

test('only the family of the student reads it, and a child\'s own login cannot', async () => {
  const kid = await adpKid();
  const stranger = await parentOf(await w.kid({ cents: 19900, dueOn: DUE }));
  assert.deepEqual((await page(stranger)).changeBack, []);
  const wrong = w.login({ role: 'guardian', email: 'nobody@example.test', locationIds: [], familyIds: [kid.family], canFinance: false, platformRole: 'family' });
  refused(await w.call(wrong, 'GET', '/v1/me/upgrade'), 403, 'guardian_only', 'Only a parent or guardian, or an adult member, can see this.');
  const child = w.login({ role: 'member', email: 'kid@example.test', locationIds: [], familyIds: [], memberId: kid.member, canFinance: false, platformRole: 'family' });
  refused(await w.call(child, 'GET', '/v1/me/upgrade'), 403, 'guardian_only');
  await w.pool.query(`update members set birth_date = ($2::date - interval '12 years')::date where id = $1`, [kid.member, TODAY]);
  refused(await w.call(child, 'GET', '/v1/me/upgrade'), 403, 'guardian_only');
  // An adult member reads their own.
  await w.pool.query(`update members set birth_date = ($2::date - interval '30 years')::date where id = $1`, [kid.member, TODAY]);
  assert.deepEqual((await page(child)).changeBack, [lineFor('office-w@example.test')]);
  refused(await w.call('', 'GET', '/v1/me/upgrade'), 401, 'unauthorized');
});

test('the offer follows its own switch: Tiger Leaders is not offered to a family that is all at DeForest', async () => {
  await flags('upgrade_flow', 'upgrade_public_terms');
  const near = await w.kid({ cents: 19900, dueOn: DUE });
  assert.deepEqual(await page(await parentOf(near)), { changeBack: [], offer: { tigerLeaders: true } });
  const far = await w.kid({ location: 'deforest', cents: 19900, dueOn: DUE });
  assert.deepEqual(await page(await parentOf(far)), { changeBack: [], offer: { tigerLeaders: false } });
});

test('staff still move a membership down with Change membership, and the line goes with it', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  ok(await w.call(desk, 'POST', `/v1/memberships/${kid.membership}/transfer`, { toPlanId: adp, upgrade: { agreed: true } }));
  const parent = await parentOf(kid);
  assert.deepEqual((await page(parent)).changeBack, [lineFor('office-w@example.test')]);
  await w.pool.query(`update membership_upgrade_dues set state = 'paid', paid_on = $1::date where kind = 'fee' and state = 'due'`, [TODAY]);
  const down = ok(await w.call(manager, 'POST', `/v1/memberships/${kid.membership}/transfer`, { toPlanId: standard, amountCents: 19900 }));
  assert.equal(down.waiting, false);
  assert.deepEqual(await w.one(`select amount_cents, plan_name from imported_billing_schedules where id = $1`, [kid.schedule]), { amount_cents: 19900, plan_name: 'Standard' });
  assert.deepEqual((await page(parent)).changeBack, []);
  assert.equal(w.charges.length, 0);
});
