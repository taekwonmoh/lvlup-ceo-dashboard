/**
 * Who can reach the money routes, on a real database: by job, by login switch, and by
 * school. A refused call must change no row and reach no card network.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { moneyRule } from '../src/money-routes.ts';
import { assertRouteAccess, presetAccess } from '../src/staff-access.ts';
import { dispatchCrm } from '../worker/src/routes.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

const DB = 'crm_money_access_test';
const SECRET = 'local-secret';
const HOME = '00000000-0000-4000-8000-0000000000a1';
const AWAY = '00000000-0000-4000-8000-0000000000b2';
const MIXED = '00000000-0000-4000-8000-0000000000b3';
const EMPTY = '00000000-0000-4000-8000-0000000000b4';
const HOME_MEMBER = '00000000-0000-4000-8000-0000000000c1';
const AWAY_MEMBER = '00000000-0000-4000-8000-0000000000c2';
const PLAN = '00000000-0000-4000-8000-000000000201';
const ANY = '00000000-0000-4000-8000-0000000000ff';

let pool: pg.Pool;
let gatewayCalls = 0;
let overrideId = '';
let creditId = '';
const realFetch = globalThis.fetch;

type Login = Record<string, unknown>;
const actor = (over: Login) => ({
  role: 'staff', email: 'staff@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, ...over,
}) as any;
const owner = actor({ role: 'admin', locationIds: [], canFinance: true, platformRole: 'owner' });
const lead = actor({ platformRole: 'school_lead', canFinance: true });
const desk = actor({ platformRole: 'front_desk' });
const coach = actor({ platformRole: 'coach' });
const parent = actor({ role: 'guardian', locationIds: [], familyIds: [HOME], platformRole: 'family' });

async function call(who: any, method: string, path: string, body: unknown = {}, env: Record<string, string> = {}) {
  try {
    const res = await dispatchCrm({
      method, url: new URL('http://127.0.0.1' + path), authorization: 'Bearer ' + signToken(who, SECRET),
      readBody: async () => JSON.stringify(body), pool,
      env: { BILLING_CHARGES_ENABLED: '1', POS_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'sandbox', AUTHORIZENET_API_LOGIN_ID: 'sandbox-login', AUTHORIZENET_TRANSACTION_KEY: 'sandbox-transaction-key-123', ...env },
      tokenSecret: SECRET, allowLocalTokens: true,
    } as any) as { status: number; body: any };
    return { status: res.status, body: res.body, code: res.body?.error?.code };
  } catch (err: any) {
    return { status: err.status as number, body: null, code: err.code as string };
  }
}

before(async () => {
  bootstrapDatabase(DB);
  grantCrmApp();
  pool = new pg.Pool({ connectionString: 'postgres://crm:crm@127.0.0.1:5432/' + DB });
  await migrate(pool);
  await pool.query('insert into families (id) values ($1), ($2), ($3), ($4)', [HOME, AWAY, MIXED, EMPTY]);
  await pool.query(`with g as (insert into guardians (email, first_name, last_name) values ($1, 'Pat', 'Alder') returning id) insert into guardian_families (family_id, guardian_id, role) select $2, id, 'payer' from g`, [parent.email, HOME]);
  await pool.query(
    `insert into members (id, family_id, location_id, first_name, last_name, status) values
       ($1, $2, 'waunakee', 'Riley', 'Sample', 'active'), ($3, $4, 'verona', 'Avery', 'Other', 'active'),
       (gen_random_uuid(), $5, 'waunakee', 'Kai', 'Mixed', 'active'), (gen_random_uuid(), $5, 'verona', 'Lee', 'Mixed', 'active')`,
    [HOME_MEMBER, HOME, AWAY_MEMBER, AWAY, MIXED],
  );
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, 'verona', 'Standard', 'taekwondo', 10000, 'monthly')`, [PLAN]);
  const membership = (await pool.query(
    `insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on)
     values ($1, 'verona', $2, 'active', 'lvlup', '2026-01-01', '2026-01-01', '2027-01-01') returning id`, [AWAY, PLAN],
  )).rows[0].id;
  overrideId = (await pool.query(
    `insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_amount_cents, created_by)
     values ($1, '2027-01-01', 10000, 5000, 'lead@example.test') returning id`, [membership],
  )).rows[0].id;
  const staff = (await pool.query(`insert into staff_users (email) values ('seller@example.test') returning id`)).rows[0].id;
  creditId = (await pool.query(`insert into sale_credits (membership_id, staff_id, share_bps) values ($1, $2, 10000) returning id`, [membership, staff])).rows[0].id;
  globalThis.fetch = (async () => { gatewayCalls += 1; throw new Error('no network in tests'); }) as typeof fetch;
});
after(async () => { globalThis.fetch = realFetch; await pool.end(); });

// ---- By job and by login switch --------------------------------------------

const allowed = (who: any, method: string, path: string) => {
  try { assertRouteAccess(method, path.split('/').filter(Boolean), who); return true; } catch { return false; }
};

test('money routes follow the login: switches when it has them, the job when it does not', () => {
  const withSwitches = (preset: 'front_desk' | 'instructor' | 'manager', role: string) => actor({ platformRole: role, access: presetAccess(preset) });
  const registerOnly = actor({ platformRole: 'front_desk', access: { ...presetAccess('front_desk'), billing: false, pos: true } });
  // [route, front desk, register-only login, manager]
  const table: Array<[string, string, boolean, boolean, boolean]> = [
    ['POST', '/v1/pos/charge', true, true, true],
    ['POST', '/v1/pos/manual-payment', true, true, true],
    ['GET', '/v1/payment-methods', true, true, true],
    ['POST', '/v1/payment-methods', true, false, true],
    ['DELETE', `/v1/payment-methods/${ANY}`, true, false, true],
    ['GET', '/v1/installment-plans', true, true, true],
    ['POST', '/v1/installment-plans', true, false, true],
    ['GET', '/v1/giftcards', true, true, true],
    ['POST', '/v1/giftcards/GIFT/redeem', true, true, true],
    ['POST', '/v1/giftcards', false, false, true],
    ['POST', '/v1/promo-redemptions', true, true, true],
    ['POST', '/v1/promo-codes', false, false, true],
    ['POST', '/v1/discounts', false, false, true],
    ['POST', '/v1/shop/promos', false, false, true],
    // Pro Shop discounts: the register's own door. Who may set up a rule is checked in the route.
    ['POST', '/v1/pro-shop/discounts', true, true, true],
    ['POST', '/v1/pro-shop/discounts/quote', true, true, true],
    ['POST', '/v1/pro-shop/discounts/marks', true, true, true],
    ['POST', '/v1/pro-shop/discounts/admins', true, true, true],
    ['POST', '/v1/pro-shop/discounts/free-sale', true, true, true],
    ['POST', '/v1/pro-shop/discounts/sales/pos-0000000000000001/void', true, true, true],
    ['POST', '/v1/pro-shop/discounts/sales/pos-0000000000000001/email', true, true, true],
    ['POST', `/v1/families/${ANY}/credits`, true, false, true],
    ['GET', '/v1/tuition-credits', true, false, true],
    ['POST', '/v1/tuition-credits', true, false, true],
    ['POST', `/v1/tuition-credits/${ANY}/cancel`, true, false, true],
    ['PATCH', `/v1/memberships/${ANY}`, true, false, true],
    ['POST', `/v1/memberships/${ANY}/upcoming/2027-01-01/override`, true, false, true],
    ['POST', `/v1/payment-overrides/${ANY}/undo`, true, false, true],
  ];
  for (const [method, path, front, register, manager] of table) {
    const at = `${method} ${path}`;
    assert.equal(allowed(desk, method, path), front, `front desk, ${at}`);
    assert.equal(allowed(withSwitches('front_desk', 'front_desk'), method, path), front, `front desk with switches, ${at}`);
    assert.equal(allowed(registerOnly, method, path), register, `register only, ${at}`);
    assert.equal(allowed(lead, method, path), manager, `manager, ${at}`);
    assert.equal(allowed(withSwitches('manager', 'school_lead'), method, path), manager, `manager with switches, ${at}`);
    assert.equal(allowed(owner, method, path), true, `owner, ${at}`);
    assert.equal(allowed(coach, method, path), false, `instructor, ${at}`);
    assert.equal(allowed(withSwitches('instructor', 'coach'), method, path), false, `instructor with switches, ${at}`);
    // A parent's own rules are checked in the route, not here.
    assert.equal(allowed(parent, method, path), true, `parent, ${at}`);
  }
  assert.equal(moneyRule('POST', ['v1', 'discounts', 'apply-preview']), null);
  // Reading the rules and the report is not a money write. The route decides who sees what.
  for (const tail of [[], ['report'], ['marks'], ['sales', 'pos-0000000000000001']]) assert.equal(moneyRule('GET', ['v1', 'pro-shop', 'discounts', ...tail]), null);
  // A write there asks what a register sale asks, and no other Pro Shop address changed its rule.
  assert.deepEqual(moneyRule('POST', ['v1', 'pro-shop', 'discounts', 'quote']), moneyRule('POST', ['v1', 'pro-shop', 'sales', 'stock']));
  assert.equal(moneyRule('POST', ['v1', 'pro-shop', 'orders']), null);
  assert.equal(moneyRule('POST', ['v1', 'pro-shop', 'discount']), null);
});

test('the worker applies those rules before it runs a route', async () => {
  for (const [method, path] of [['GET', `/v1/payment-methods?memberId=${HOME_MEMBER}`], ['POST', '/v1/giftcards'], ['POST', '/v1/installment-plans'], ['POST', '/v1/billing/charges'], ['POST', '/v1/pos/charge']]) {
    assert.equal((await call(coach, method, path)).status, 403, `${method} ${path}`);
  }
  assert.equal(gatewayCalls, 0);
});

test('only an owner can make a discount for every school', async () => {
  const body = { label: 'Fall', trigger: 'code', code: 'FALL10', valueKind: 'percent', valuePercent: 10, value: { kind: 'percent', percent: 10 } };
  assert.equal((await call(lead, 'POST', '/v1/discounts', body)).status, 403);
  assert.equal((await pool.query(`select count(*)::int as n from discount_definitions`)).rows[0].n, 0);
});

test('the older refund and void addresses are refused for the front desk and closed for everyone else', async () => {
  const adjust = { memberId: HOME_MEMBER, locationId: 'waunakee', kind: 'refund', amountCents: 500, originalTransId: '40050000001', transactionId: '40050000001', originalAmountCents: 500, reason: 'Test' };
  for (const path of ['/v1/account-adjustments', '/v1/billing/voids']) {
    assert.equal((await call(desk, 'POST', path, adjust, { STAFF_REFUNDS_ENABLED: '1' })).status, 403, path);
    assert.equal((await call(lead, 'POST', path, adjust, { STAFF_REFUNDS_ENABLED: '1' })).code, 'refund_moved', path);
  }
  assert.equal(gatewayCalls, 0);
});

// ---- By school -------------------------------------------------------------

test('a payment change or a seller split at another school answers not found and stays as it was', async () => {
  for (const who of [desk, lead]) {
    assert.equal((await call(who, 'POST', `/v1/payment-overrides/${overrideId}/undo`)).status, 404);
    assert.equal((await call(who, 'PATCH', `/v1/sale-credits/${creditId}`, { shareBps: 100 })).status, 404);
  }
  assert.equal((await pool.query(`select undone_at from scheduled_payment_overrides where id = $1`, [overrideId])).rows[0].undone_at, null);
  assert.equal((await pool.query(`select share_bps from sale_credits where id = $1`, [creditId])).rows[0].share_bps, 10000);
  const verona = actor({ locationIds: ['verona'], platformRole: 'school_lead' });
  assert.equal((await call(verona, 'PATCH', `/v1/sale-credits/${creditId}`, { shareBps: 9000 })).status, 200);
  assert.equal((await call(verona, 'POST', `/v1/payment-overrides/${overrideId}/undo`)).status, 200);
});

test('a direct link to a family or member at another school answers not found', async () => {
  const reads = [`/v1/families/${AWAY}`, `/v1/families/${AWAY}/statements`, `/v1/families/${AWAY}/timeline`, `/v1/families/${AWAY}/switcher`, `/v1/members/${AWAY_MEMBER}`, `/v1/members/${AWAY_MEMBER}/timeline`];
  for (const path of reads) {
    assert.equal((await call(desk, 'GET', path)).status, 404, path);
    assert.equal((await call(owner, 'GET', path)).status, 200, `owner ${path}`);
    assert.equal((await call(parent, 'GET', path)).status, 404, `parent ${path}`);
  }
  for (const path of [`/v1/members/${AWAY_MEMBER}/geofence-opt-in`, `/v1/families/${AWAY}/geofence-opt-in`]) {
    assert.equal((await call(desk, 'POST', path, { enabled: true })).status, 404, path);
  }
  const flags = await pool.query(`select geofence_checkin_opt_in as on from members where id = $1 union all select geofence_checkin_opt_in from families where id = $2`, [AWAY_MEMBER, AWAY]);
  assert.equal(flags.rows.some(row => row.on === true), false);
});

test('staff still open their own families, a family with a child at their school, and a parent opens their own', async () => {
  for (const path of [`/v1/families/${HOME}`, `/v1/members/${HOME_MEMBER}`, `/v1/families/${MIXED}`, `/v1/families/${MIXED}/switcher`]) {
    assert.equal((await call(desk, 'GET', path)).status, 200, path);
  }
  assert.equal((await call(parent, 'GET', `/v1/families/${HOME}/switcher`)).status, 200);
  assert.equal((await call(parent, 'GET', `/v1/families/${HOME}/statements`)).status, 200);
  // Nobody is in this family yet, so it has no school.
  assert.equal((await call(lead, 'GET', `/v1/families/${EMPTY}`)).status, 200);
  assert.equal((await call(desk, 'GET', `/v1/families/${EMPTY}`)).status, 404);
  assert.equal((await call(coach, 'GET', `/v1/families/${HOME}/statements`)).status, 403);
});
