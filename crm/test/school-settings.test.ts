/**
 * The Settings area against Postgres: each saved value changes what the CRM does,
 * nothing changes until a section is saved, and only the right people can save.
 * Invented families only. No gateway, email, or text is ever called.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import pg from 'pg';
import { signToken, type Actor } from '../src/auth.ts';
import { fireAutomation } from '../src/automation-run.ts';
import { planBillingRun } from '../src/billing-plan.ts';
import { placeHold, resumeHold } from '../src/members-pipeline.ts';
import { cancelFreeze, freezeMembership, resumeMembership } from '../src/membership-lifecycle.ts';
import { followUpDepsFromEnv } from '../src/payment-followup.ts';
import { handlePosCharge } from '../src/pos-charge.ts';
import { migrate } from '../src/migrate.ts';
import type { SqlPool } from '../src/query.ts';
import { scheduleCancellation, scheduledCancelForMembership, submitHoldCancelRequest } from '../src/scheduled-cancel.ts';
import { handleSchoolSettings } from '../src/school-settings.ts';
import { createApp } from '../src/server.ts';
import { assertRouteAccess, type AccessKey, type StaffAccessMap } from '../src/staff-access.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

const URL_ = 'postgres://crm:crm@127.0.0.1:5432/crm_school_settings_test';
const SECRET = 'dev-only-secret';
Object.assign(process.env, {
  CRM_TOKEN_SECRET: SECRET, AUTHORIZENET_MODE: 'sandbox', BILLING_CHARGES_ENABLED: '0', BOOKING_ENABLED: '1', EVENT_REGISTRATION_ENABLED: '1',
});

let pool: pg.Pool;
let db: SqlPool;
let base = '';
let close: () => Promise<void>;
let counter = 0;

const HOUR = 3_600_000;
const exp = Math.floor(Date.now() / 1000) + 3600;
const actor = (role: Actor['role'], over: Partial<Actor> = {}): Actor => ({
  role, email: `${role}@example.test`, locationIds: [], familyIds: [], memberId: null, canFinance: role === 'admin', exp, ...over,
});
const flags = (...on: AccessKey[]): StaffAccessMap => ({
  revenue: false, billing: false, payroll: false, reports: false, pos: false, events: false, messaging: false, settings: false,
  ...Object.fromEntries(on.map(key => [key, true])),
} as StaffAccessMap);

const OWNER = actor('admin');
/** The same owner once the access list is on. */
const OWNER_LISTED = actor('admin', { access: flags('revenue', 'billing', 'payroll', 'reports', 'pos', 'events', 'messaging', 'settings') });
const FRONT_DESK = actor('staff', { locationIds: ['waunakee'] });
const FRONT_DESK_LISTED = actor('staff', { locationIds: ['waunakee'], access: flags('billing', 'pos', 'events', 'messaging') });
const LEAD = actor('staff', { email: 'lead@example.test', locationIds: ['waunakee'], access: flags('settings', 'pos') });
const LEAD_MONEY = actor('staff', { email: 'money@example.test', locationIds: ['waunakee'], access: flags('settings', 'revenue') });

async function call(who: Actor | null, method: string, path: string, body: Record<string, unknown> = {}, env: Record<string, string> = {}) {
  try {
    return await handleSchoolSettings({ method, parts: ('v1/settings/' + path).split('/'), actor: who, body, pool: db, env }) as { status: number; body: any };
  } catch (err) {
    const e = err as { status?: number; code?: string; message: string };
    if (!e.status) throw err;
    return { status: e.status, body: { code: e.code, message: e.message } as any };
  }
}
const read = async (loc: string, who: Actor = OWNER) => (await call(who, 'GET', loc)).body;
async function save(loc: string, section: string, changes: Record<string, unknown>, who: Actor = OWNER) {
  const current = (await read(loc)).sections[section];
  return call(who, 'PATCH', `${loc}/${section}`, { version: current.version, changes });
}
async function saved(loc: string, section: string, changes: Record<string, unknown>) {
  const res = await save(loc, section, changes);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.section;
}

async function household(loc: string, extra: { failed?: boolean; plan?: string } = {}) {
  counter += 1;
  const family = String((await pool.query(`insert into families (display_name) values ('Sample household') returning id`)).rows[0].id);
  const member = String((await pool.query(
    `insert into members (family_id, location_id, first_name, last_name, birth_date, status) values ($1, $2, 'Riley', 'Sample', '2016-04-02', 'active') returning id`,
    [family, loc],
  )).rows[0].id);
  const plan = extra.plan || String((await pool.query(
    `insert into plans (location_id, name, program, amount_cents, interval) values ($1, $2, 'taekwondo', 15000, 'monthly') returning id`,
    [loc, 'Sample plan ' + counter],
  )).rows[0].id);
  const membership = String((await pool.query(
    `insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, manual_payment, gymdesk_member_id)
     values ($1, $2, $3, 'active', 'lvlup', '2026-01-01', '2026-01-01', false, $4) returning id`,
    [family, loc, plan, String(700000 + counter)],
  )).rows[0].id);
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, member]);
  if (extra.failed) {
    await pool.query(
      `insert into billing_charge_ledger (membership_id, location_id, period_on, invoice_number, amount_cents, status, automatic_retries, needs_staff, retry_on)
       values ($1, $2, '2026-11-01', $3, 15000, 'failed', 1, true, '2026-11-04')`,
      [membership, loc, 'inv-sample-' + counter],
    );
  }
  const guardian = signToken({ role: 'guardian', email: 'guardian@example.test', locationIds: [], familyIds: [family], memberId: null, canFinance: false }, SECRET);
  return { family, member, plan, membership, guardian };
}

async function classAt(loc: string, inHours: number) {
  const start = new Date(Date.now() + inHours * HOUR);
  return String((await pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, waitlist_capacity, status)
     values ($1, 'Sample class', $2, $3, 12, 4, 'scheduled') returning id`,
    [loc, start.toISOString(), new Date(start.getTime() + 45 * 60_000).toISOString()],
  )).rows[0].id);
}

async function api(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(base + path, {
    method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: body == null ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) as Record<string, any> };
}
const book = (home: { guardian: string; member: string }, sessionId: string) =>
  api('POST', '/v1/class-bookings', home.guardian, { sessionId, memberId: home.member });

before(async () => {
  bootstrapDatabase('crm_school_settings_test');
  pool = new pg.Pool({ connectionString: URL_ });
  db = pool as unknown as SqlPool;
  await migrate(pool);
  grantCrmApp();
  const app = createApp(pool);
  const server = createServer((req, res) => { void app.handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  base = 'http://127.0.0.1:' + (typeof address === 'object' && address ? address.port : 0);
  close = () => new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
});

after(async () => {
  if (close) await close();
  if (pool) await pool.end();
});

// ---- Who may see and save ---------------------------------------------------------------

test('only a login with the Settings right at that school can open or save Settings', async () => {
  assert.equal((await call(null, 'GET', 'waunakee')).status, 401);
  const refused: Actor[] = [
    actor('guardian'), actor('member'), FRONT_DESK, FRONT_DESK_LISTED, actor('staff', { locationIds: ['waunakee'], canFinance: true }),
    actor('staff', { locationIds: ['verona'], access: flags('settings', 'revenue') }),
    actor('admin', { locationIds: ['verona'], access: flags('settings', 'revenue') }),
  ];
  const version = (await read('waunakee')).sections.checkin.version;
  for (const who of refused) {
    assert.equal((await call(who, 'GET', 'waunakee')).status, 403, JSON.stringify(who));
    assert.equal((await call(who, 'GET', 'waunakee/history')).status, 403);
    assert.equal((await call(who, 'PATCH', 'waunakee/checkin', { version, changes: { minutesBefore: 5 } })).status, 403);
    assert.equal((await call(who, 'POST', 'waunakee/plans', { changes: { name: 'X', program: 'tigers', priceCents: 1 } })).status, 403);
  }
  assert.equal((await read('waunakee')).sections.checkin.values.minutesBefore, 30);
  for (const who of [OWNER, OWNER_LISTED, LEAD]) assert.equal((await call(who, 'GET', 'waunakee')).status, 200);
  assert.equal((await call(OWNER, 'GET', 'eastmadison')).status, 404);
  assert.equal((await call(OWNER, 'PATCH', 'waunakee/billing', { version, changes: { a: 1 } })).status, 404);
  // The front door asks for the same switch.
  assert.throws(() => assertRouteAccess('PATCH', ['v1', 'settings', 'waunakee', 'booking'], FRONT_DESK_LISTED), /ettings/);
  assert.throws(() => assertRouteAccess('PUT', ['v1', 'tax-rates'], FRONT_DESK_LISTED), /ettings/);
  assert.doesNotThrow(() => assertRouteAccess('GET', ['v1', 'settings', 'system-emails'], FRONT_DESK_LISTED), 'the email list keeps its own check');
});

test('money settings need the money right, and tax and fees need an owner', async () => {
  const lead = await read('waunakee', LEAD);
  assert.equal('payments' in lead.sections, false, 'no money right, no payment settings');
  assert.equal((await save('waunakee', 'payments', { passFee: false }, LEAD)).status, 403);
  const money = await read('waunakee', LEAD_MONEY);
  assert.ok(money.sections.payments.ownerOnly.includes('cardBps'));
  for (const changes of [{ shopTaxMilli: 0 }, { cardBps: 100 }, { passFee: false }, { eventPayments: true, bankBps: 1 }]) {
    const res = await save('waunakee', 'payments', changes, LEAD_MONEY);
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'owner_only');
  }
  assert.deepEqual((await read('waunakee')).sections.payments.values, money.sections.payments.values, 'a refused save changes nothing');
  // The old receipt switch is gone. A page from before says so and saves nothing.
  assert.deepEqual([(await save('waunakee', 'payments', { receipts: false }, OWNER)).status, 'receipts' in money.sections.payments.values], [400, false]);
  await pool.query(`delete from school_settings`);
});

// ---- How a save works -------------------------------------------------------------------

test('a save touches only the changed keys, refuses an old screen, and is written to history', async () => {
  const first = (await read('deforest')).sections.booking;
  const change = { daysInAdvance: 30, limitFutureBooking: true };
  const res = await call(OWNER, 'PATCH', 'deforest/booking', { version: first.version, changes: change });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.section.values, { ...first.values, ...change });
  assert.notEqual(res.body.section.version, first.version);

  const stale = await call(OWNER, 'PATCH', 'deforest/booking', { version: first.version, changes: { allowMemberCancel: false } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'settings_changed');
  assert.equal((await call(OWNER, 'PATCH', 'deforest/booking', { changes: { allowMemberCancel: false } })).status, 409, 'no version is an old screen');
  assert.deepEqual((await read('deforest')).sections.booking.values, { ...first.values, ...change });

  // Two saves from the same screen: one wins, the other is told.
  const same = (await read('deforest')).sections.booking.version;
  const both = await Promise.all([10, 20].map(days => call(OWNER, 'PATCH', 'deforest/booking', { version: same, changes: { daysInAdvance: days } })));
  assert.deepEqual(both.map(row => row.status).sort(), [200, 409]);

  const history = (await call(OWNER, 'GET', 'deforest/history')).body.history;
  assert.equal(history.length, 2, 'refused saves leave no history');
  assert.equal(history[1].by, 'admin@example.test');
  const days = history[1].changes.find((row: { key: string }) => row.key === 'daysInAdvance');
  assert.deepEqual([days.from, days.to], [first.values.daysInAdvance, 30]);
  assert.equal((await read('verona')).sections.booking.saved, false, 'another school is untouched');
});

test('unknown keys and bad values are refused and nothing is stored', async () => {
  const tries: Array<[string, Record<string, unknown>]> = [
    ['booking', { noShowFee: 500 }], ['booking', { daysInAdvance: '7' }], ['booking', { daysInAdvance: 0 }], ['booking', {}],
    ['booking', { __proto__x: 1 }], ['booking', { constructor: true }], ['booking', { allowMemberCancel: 'yes' }],
    ['booking', { allowBookAfterStart: true, bookingCutoffMinutes: 30 }],
    ['payments', { cardBps: 301 }], ['payments', { bankBps: 151 }], ['payments', { shopTaxMilli: 20_001 }],
    ['payments', { cardBps: -1 }], ['memberships', { cancelNoticeDays: 366 }], ['memberships', { holdMaxDays: 0 }],
    ['checkin', { distanceM: 49 }], ['checkin', { minutesBefore: 181 }], ['checkin', { distanceM: null }],
    ['messages', { reviewLink: 'javascript:alert(1)' }], ['messages', { reviewLink: 'http://example.test/r' }],
    ['info', { name: '   ' }], ['info', { name: 'x'.repeat(81) }],
  ];
  const before = await read('verona');
  for (const [section, changes] of tries) assert.equal((await save('verona', section, changes)).status, 400, section + JSON.stringify(changes));
  assert.deepEqual((await read('verona')).sections, before.sections);
});

test('nothing about booking changes until the section is saved, and the difference is shown', async () => {
  for (const loc of ['waunakee', 'eastmad', 'verona', 'goninjaW', 'goninjaV']) {
    const booking = (await read(loc)).sections.booking;
    assert.equal(booking.saved, false);
    assert.deepEqual(
      [booking.values.requireCardOnFile, booking.values.blockWhenOverdue, booking.values.familiesSeeWhoBooked], [true, true, true],
      loc + ' shows the rules the CRM follows today',
    );
  }
  const notes = async (loc: string) => (await read(loc)).sections.booking.notes;
  assert.deepEqual(await notes('waunakee'), [{ key: 'blockWhenOverdue', old: false }]);
  assert.deepEqual(await notes('eastmad'), [{ key: 'familiesSeeWhoBooked', old: false }]);
  assert.deepEqual(await notes('verona'), []);
});

// ---- Class booking ---------------------------------------------------------------------

test('days ahead, cutoff, and booking after the start are obeyed', async () => {
  const home = await household('verona');
  const far = await classAt('verona', 24 * 10);
  await saved('verona', 'booking', { limitFutureBooking: true, daysInAdvance: 5 });
  assert.equal((await book(home, far)).json.error.code, 'booking_too_far');
  await saved('verona', 'booking', { daysInAdvance: 12 });
  assert.equal((await book(home, far)).status, 201);

  const soon = await classAt('verona', 1);
  await saved('verona', 'booking', { allowBookAfterStart: false, bookingCutoffMinutes: 120 });
  assert.equal((await book(home, soon)).json.error.code, 'booking_cutoff');
  await saved('verona', 'booking', { bookingCutoffMinutes: 30 });
  assert.equal((await book(home, soon)).status, 201);

  const started = await classAt('verona', -0.1);
  assert.equal((await book(home, started)).json.error.code, 'booking_closed');
  await saved('verona', 'booking', { bookingCutoffMinutes: 0, allowBookAfterStart: true });
  assert.equal((await book(home, started)).status, 201);
});

test('cancel notice and whether families may cancel are obeyed', async () => {
  const home = await household('verona');
  const booking = (await book(home, await classAt('verona', 5))).json.id;
  const cancel = () => api('POST', `/v1/class-bookings/${booking}/cancel`, home.guardian, {});
  await saved('verona', 'booking', { allowMemberCancel: false });
  assert.equal((await cancel()).json.error.code, 'member_cancel_disabled');
  await saved('verona', 'booking', { allowMemberCancel: true, cancelNoticeMinutes: 600 });
  const late = await cancel();
  assert.equal(late.status, 409);
  await saved('verona', 'booking', { cancelNoticeMinutes: 60 });
  assert.equal((await cancel()).status, 200);
});

test('card on file and overdue follow the school setting', async () => {
  const session = await classAt('verona', 48);
  const overdue = await household('verona', { failed: true });
  assert.equal((await book(overdue, session)).json.error.code, 'past_due');
  await saved('verona', 'booking', { blockWhenOverdue: false });
  assert.equal((await book(overdue, session)).status, 201);

  const noCard = await household('verona');
  Object.assign(process.env, { BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'live', AUTHORIZENET_LIVE: '1' });
  await pool.query(`update recurring_billing_config set enabled = true, dry_run = false`);
  await pool.query(`update merchant_accounts set environment = 'live', tuition_billing_on = true, billing_paused = false, billing_start_on = '2026-01-01' where location_id = 'verona'`);
  try {
    assert.equal((await book(noCard, session)).json.error.code, 'no_payment_method');
    await saved('verona', 'booking', { requireCardOnFile: false });
    assert.equal((await book(noCard, session)).status, 201);
  } finally {
    Object.assign(process.env, { BILLING_CHARGES_ENABLED: '0', AUTHORIZENET_MODE: 'sandbox', AUTHORIZENET_LIVE: '0' });
    await pool.query(`update recurring_billing_config set enabled = false, dry_run = true`);
    await pool.query(`update merchant_accounts set tuition_billing_on = false, billing_start_on = null where location_id = 'verona'`);
  }
});

test('families stop seeing other names when the school hides them', async () => {
  const session = await classAt('verona', 72);
  const [mine, other] = [await household('verona'), await household('verona')];
  await book(mine, session);
  await book(other, session);
  const roster = () => api('GET', `/v1/family/schedule/${session}/roster`, mine.guardian);
  const names = (json: Record<string, any>) => (json.attendees as unknown[]).length;
  assert.equal(names((await roster()).json), 2);
  await saved('verona', 'booking', { familiesSeeWhoBooked: false });
  const hidden = (await roster()).json;
  assert.equal(names(hidden), 1);
  assert.equal(hidden.namesHidden, true);
});

test('hidden names are hidden on event lists too, by the event’s school, the family’s, or the child’s', async () => {
  const [mine, near, away] = [await household('verona'), await household('verona'), await household('waunakee')];
  const event = async (loc: string | null) => {
    const id = String((await pool.query(
      `insert into events (name, brand, location_id, all_schools, event_type, starts_on, published, capacity, registered)
       values ('Sample clinic', 'lvlup', $1, $2, 'clinic', current_date + 20, true, 20, 3) returning id`,
      [loc, loc === null],
    )).rows[0].id);
    for (const home of [mine, near, away]) {
      await pool.query(`insert into event_registrations (event_id, member_id, family_id, status) values ($1, $2, $3, 'registered')`, [id, home.member, home.family]);
    }
    return id;
  };
  const [local, all] = [await event('verona'), await event(null)];
  const roster = async (id: string, who = mine) => {
    const json = (await api('GET', `/v1/family/events/${id}/roster`, who.guardian)).json;
    return { names: json.attendees.length, own: json.attendees.filter((row: any) => row.own_family).length, hidden: json.namesHidden, registered: json.registered, left: json.spotsLeft };
  };
  await saved('verona', 'booking', { familiesSeeWhoBooked: true });
  assert.equal((await roster(local)).names, 3);
  assert.equal((await roster(all)).names, 3);
  await saved('verona', 'booking', { familiesSeeWhoBooked: false });
  const own = { names: 1, own: 1, hidden: true, registered: 3, left: 17 };
  assert.deepEqual(await roster(local), own);
  assert.deepEqual(await roster(all), own);
  assert.deepEqual(await roster(all, away), { ...own, hidden: false }, 'a Waunakee family does not get the Verona names');
});

// ---- Payments --------------------------------------------------------------------------

async function tuitionFee(loc: string, amountCents = 15000) {
  const { lines } = await planBillingRun(pool as any, { on: '2027-01-15', locationIds: [loc] });
  const line = lines.find(row => row.tuitionCents === amountCents);
  assert.ok(line, JSON.stringify(lines));
  return { fee: line.feeCents, total: line.totalCents };
}

/** The register names the total it wants when the screen's total is wrong, so nothing is charged here. */
async function registerTotal(loc: string, member: string) {
  let message = '';
  await assert.rejects(handlePosCharge({
    method: 'POST', parts: ['v1', 'pos', 'charge'], actor: OWNER, db: pool as any,
    env: { POS_CHARGES_ENABLED: '1', BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'sandbox' },
    fetch: (async () => { throw new Error('the gateway must not be called'); }) as unknown as typeof fetch,
    body: {
      memberId: member, locationId: loc, paymentMethodId: 'default', idempotencyKey: 'settings-test-01', expectedTotalCents: 1,
      lineItems: [{ kind: 'item', category: 'retail', description: 'Uniform', amountCents: 10000 }],
    },
  }), (err: Error) => { message = err.message; return true; });
  return /\$(\d+\.\d\d)/.exec(message)?.[1];
}

test('a fee change moves the tuition charge and never the shop, and tax moves the shop and never tuition', async () => {
  const home = await household('eastmad');
  const gymdeskId = (await pool.query(`select gymdesk_member_id from memberships where id = $1`, [home.membership])).rows[0].gymdesk_member_id;
  await pool.query(
    `insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, amount_cents, billing_cadence, payment_method_type, gymdesk_next_bill_on, crm_next_bill_on)
     values ('eastmad', $1, $2, 15000, 'monthly', 'card', '2027-01-15', '2027-01-15')`,
    [gymdeskId, home.membership],
  );
  await pool.query(
    `insert into payment_profiles (location_id, family_id, customer_profile_id, payment_profile_id, method_type, brand, last4, exp_month, exp_year, link_status, is_default, environment)
     values ('eastmad', $1, '910000333', '810000333', 'card', 'Visa', '1111', 12, 2099, 'confirmed', true, 'sandbox')`,
    [home.family],
  );
  await pool.query(`update merchant_accounts set tuition_billing_on = true, environment = 'live' where location_id = 'eastmad'`);
  const start = (await read('eastmad')).sections.payments;
  assert.equal(start.values.shopTaxMilli, 5500, 'the real default is shown');
  assert.equal(start.values.cardBps, 290);
  assert.deepEqual(await tuitionFee('eastmad'), { fee: 435, total: 15435 });
  assert.equal(await registerTotal('eastmad', home.member), '105.50');

  assert.equal((await saved('eastmad', 'payments', { cardBps: 300, cardFixedCents: 50 })).example.cardFeeCents, 300, 'the example stops at 3% too');
  await saved('eastmad', 'payments', { cardBps: 250 });
  await pool.query(`update plans set amount_cents = 5000 where id = $1`, [home.plan]);
  await pool.query(`update imported_billing_schedules set amount_cents = 5000 where membership_id = $1`, [home.membership]);
  assert.deepEqual(await tuitionFee('eastmad', 5000), { fee: 150, total: 5150 }, '3% of $50.00, not $1.75');
  await pool.query(`update plans set amount_cents = 15000 where id = $1`, [home.plan]);
  await pool.query(`update imported_billing_schedules set amount_cents = 15000 where membership_id = $1`, [home.membership]);

  const after = await saved('eastmad', 'payments', { cardBps: 200, cardFixedCents: 20 });
  assert.equal(after.example.cardFeeCents, 220);
  assert.deepEqual(await tuitionFee('eastmad'), { fee: 320, total: 15320 });
  assert.equal(await registerTotal('eastmad', home.member), '105.50', 'the shop never carries the fee');

  await saved('eastmad', 'payments', { shopTaxMilli: 5625 });
  assert.equal(await registerTotal('eastmad', home.member), '105.63');
  assert.deepEqual(await tuitionFee('eastmad'), { fee: 320, total: 15320 });

  await saved('eastmad', 'payments', { passFee: false });
  assert.deepEqual(await tuitionFee('eastmad'), { fee: 0, total: 15000 });
  assert.equal((await read('waunakee')).sections.payments.values.cardBps, 290, 'the other schools keep their fee');
});

test('Go Ninja fees go to the Go Ninja card account', async () => {
  await saved('goninjaW', 'payments', { cardBps: 250 });
  const rows = await pool.query(`select location_id from merchant_accounts where card_fee_bps = 250`);
  assert.deepEqual(rows.rows.map(row => row.location_id), ['goninja_waunakee']);
});

// ---- Memberships -----------------------------------------------------------------------

test('cancellation notice is the same number for staff, for families, and on approval', async () => {
  const env = { HOLD_CANCEL_CRM_ENABLED: '1' };
  const home = await household('waunakee');
  const on = (effectiveOn: string) => scheduleCancellation(db, env, { actor: OWNER, membershipId: home.membership, receivedOn: '2027-01-01', effectiveOn, today: '2027-01-01' });
  const submit = async () => {
    const res = await submitHoldCancelRequest(db, env, {
      kind: 'cancel', locationId: 'waunakee', membershipId: home.membership, name: 'Pat Sample', email: 'parent@example.test',
      receivedOn: '2027-01-01', requestedOn: '2027-12-01', today: '2027-01-01', signature: 'Pat Sample', agreed: true, reason: 'moving',
    } as any);
    return res.body as any;
  };
  assert.equal((await read('waunakee')).sections.memberships.values.cancelNoticeDays, 30);
  assert.equal((await on('2027-01-20')).status >= 400, true);
  await saved('waunakee', 'memberships', { cancelNoticeDays: 10 });
  assert.equal((await on('2027-01-10')).status >= 400, true);
  assert.equal((await on('2027-01-20')).status < 300, true);
  assert.equal(((await scheduledCancelForMembership(db, OWNER, home.membership, env)).body as any).noticeDays, 10);
  const request = await submit();
  assert.match(JSON.stringify(request), /2027-01-1[01]/);
});

test('hold limits stop a hold that is too long or one too many', async () => {
  const env = { MEMBERSHIP_LIFECYCLE_ENABLED: '1' };
  const home = await household('waunakee');
  const hold = (startOn: string, endOn: string) => freezeMembership(db, env, { actor: OWNER, membershipId: home.membership, startOn, endOn });
  await saved('waunakee', 'memberships', { holdMaxDays: 30, holdsPerYear: 1 });
  await assert.rejects(hold('2027-02-01', '2027-04-01'), { code: 'hold_too_long' });
  assert.equal((await hold('2027-02-01', '2027-03-02')).status, 201);
  await assert.rejects(hold('2027-06-01', '2027-06-10'), { code: 'hold_limit' });
  await saved('waunakee', 'memberships', { holdsPerYear: null });
  assert.equal((await hold('2027-06-01', '2027-06-10')).status, 201);
});

test('a hold removed before it starts does not use up the yearly hold', async () => {
  const env = { MEMBERSHIP_LIFECYCLE_ENABLED: '1' };
  await saved('waunakee', 'memberships', { holdMaxDays: null, holdsPerYear: 1 });
  for (const remove of [cancelFreeze, resumeMembership]) {
    const home = await household('waunakee');
    const hold = (startOn: string, endOn: string) => freezeMembership(db, env, { actor: OWNER, membershipId: home.membership, startOn, endOn });
    await hold('2099-02-01', '2099-02-20');
    await remove(db, env, { actor: OWNER, membershipId: home.membership });
    assert.equal((await hold('2099-03-01', '2099-03-20')).status, 201, remove.name);
    await assert.rejects(hold('2099-06-01', '2099-06-10'), { code: 'hold_limit' });
  }
});

test('changing the return date on the pipeline moves the one hold', async () => {
  const env = { MEMBERS_PIPELINE_WRITE_ENABLED: '1' };
  await saved('waunakee', 'memberships', { holdMaxDays: null, holdsPerYear: 1 });
  const home = await household('waunakee');
  const day = (n: number) => new Date(Date.now() + n * 24 * HOUR).toISOString().slice(0, 10);
  const place = (n: number | null) => placeHold(db, OWNER, { memberId: home.member, reason: 'travel', resumeOn: n == null ? null : day(n) }, env);
  const rows = async () => (await pool.query(
    `select h.status, h.end_on::text as ends, f.end_on::text as freeze_ends, f.status as freeze, f.indefinite
       from holds h join membership_freezes f on f.hold_id = h.id where h.membership_id = $1 order by h.requested_at, h.id`, [home.membership])).rows;
  for (const n of [30, 40, 20, null, 25]) {
    assert.equal((await place(n)).status, 200);
    const ends = n == null ? null : day(n - 1); // the day before they come back
    assert.deepEqual(await rows(), [{ status: 'active', ends, freeze_ends: ends, freeze: 'active', indefinite: n == null }]);
  }

  // Rows the old code left beside the hold: they are one hold, and the next edit clears them.
  const extra = (await pool.query(
    `insert into holds (membership_id, start_on, end_on, reason, status) select membership_id, start_on, $2::date, 'travel', 'active' from holds where membership_id = $1 returning id, start_on`,
    [home.membership, day(90)],
  )).rows[0];
  await pool.query(`insert into membership_freezes (membership_id, hold_id, start_on, end_on, status) values ($1, $2, $3, $4, 'active')`, [home.membership, extra.id, extra.start_on, day(90)]);
  assert.equal((await place(35)).status, 200);
  const open = (await rows()).filter(row => row.status === 'active');
  assert.deepEqual(open.map(row => row.ends), [day(34)]);

  // The longest hold is measured from the day it began, not from today.
  await saved('waunakee', 'memberships', { holdMaxDays: 45 });
  await pool.query(`update holds set start_on = start_on - 20 where membership_id = $1 and status = 'active'`, [home.membership]);
  await pool.query(`update membership_freezes set start_on = start_on - 20 where membership_id = $1 and status = 'active'`, [home.membership]);
  await assert.rejects(place(40), { code: 'hold_too_long' });
  assert.deepEqual((await rows()).filter(row => row.status === 'active').map(row => row.ends), [day(34)], 'a refused edit changes nothing');

  await resumeHold(db, OWNER, { memberId: home.member }, env);
  await assert.rejects(place(10), { code: 'hold_limit' });
});

test('a new price goes on a new plan and people on the old one keep theirs', async () => {
  const made = await call(OWNER, 'POST', 'waunakee/plans', { changes: { name: 'Unlimited', program: 'taekwondo', priceCents: 17900 } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const plan = made.body.plan;
  const patch = (row: any, changes: Record<string, unknown>, who = OWNER) =>
    call(who, 'PATCH', `waunakee/plans/${row.id}`, { version: row.version, changes });

  const unused = await patch(plan, { priceCents: 18900 });
  assert.equal(unused.body.plan.id, plan.id, 'nobody is on it, so it is simply changed');
  assert.equal((await patch(plan, { priceCents: 1 })).status, 409, 'an old screen is refused');

  await pool.query(`update plans set sessions_per_period = 8, start_on_first_checkin = true where id = $1`, [plan.id]);
  const home = await household('waunakee', { plan: plan.id });
  const raised = await patch(unused.body.plan, { priceCents: 19900 });
  assert.equal(raised.status, 200);
  assert.notEqual(raised.body.plan.id, plan.id);
  assert.equal(raised.body.keptMembers, 1);
  const kept = await pool.query(`select p.amount_cents, p.active from memberships ms join plans p on p.id = ms.plan_id where ms.id = $1`, [home.membership]);
  assert.deepEqual(kept.rows[0], { amount_cents: 18900, active: false });
  const copy = await pool.query(`select sessions_per_period, start_on_first_checkin from plans where id = $1`, [raised.body.plan.id]);
  assert.deepEqual(copy.rows[0], { sessions_per_period: 8, start_on_first_checkin: true }, 'the copy keeps what this page does not edit');
  const live = (await read('waunakee')).plans.filter((row: any) => row.active && row.name === 'Unlimited');
  assert.deepEqual(live.map((row: any) => row.priceCents), [19900]);

  const stopped = await patch(raised.body.plan, { active: false });
  assert.equal(stopped.body.plan.id, raised.body.plan.id);
  assert.equal((await patch(stopped.body.plan, { active: true }, LEAD)).status, 403, 'prices need the money right');
  assert.equal((await call(OWNER, 'PATCH', `verona/plans/${plan.id}`, { version: 'x', changes: { active: true } })).status, 404, 'a plan belongs to one school');
  for (const changes of [{ interval: 'monthly' }, { startOnFirstCheckin: true }, { sessionsPerMonth: 4 }]) {
    assert.equal((await patch(stopped.body.plan, changes)).status, 400, 'nothing is offered that billing or booking would not obey');
  }
  const lines = (await call(OWNER, 'GET', 'waunakee/history')).body.history.filter((row: any) => row.section === 'plans');
  assert.ok(lines.some((row: any) => row.changes.some((c: any) => c.key === 'priceCents' && c.from === 18900 && c.to === 19900)));
  const leadSees = (await call(LEAD, 'GET', 'waunakee/history')).body.history;
  assert.equal(leadSees.some((row: any) => row.section === 'plans' || row.section === 'payments' || row.section === 'staff'), false);
});

// ---- Check-in, messages, school info ------------------------------------------------------

test('the check-in window and distance are obeyed', async () => {
  const home = await household('deforest');
  await pool.query(`update locations set latitude = 43.25, longitude = -89.35, geofence_radius_m = 100 where id = 'deforest'`);
  await pool.query(`update families set geofence_checkin_opt_in = true where id = $1`, [home.family]);
  await pool.query(`update members set geofence_checkin_opt_in = true where id = $1`, [home.member]);
  const session = await classAt('deforest', 1);
  assert.equal((await book(home, session)).status, 201);
  const checkIn = () => api('POST', '/v1/check-ins/geofence', home.guardian, { familyId: home.family, locationId: 'deforest', latitude: 43.2518, longitude: -89.35 });
  assert.equal((await checkIn()).json.error.code, 'outside_geofence', '200 m away with a 100 m limit');
  await saved('deforest', 'checkin', { distanceM: 300 });
  const early = await checkIn();
  assert.equal(early.json.checkedIn.length, 0, 'an hour early with a 30 minute window: ' + JSON.stringify(early.json));
  await saved('deforest', 'checkin', { minutesBefore: 90 });
  assert.equal((await checkIn()).json.checkedIn.length, 1);
});

test('the review link is stored where review requests read it, and can be removed', async () => {
  await saved('verona', 'messages', { reviewLink: 'https://reviews.example.test/verona' });
  assert.equal((await pool.query(`select url from review_links where location_id = 'verona'`)).rows[0].url, 'https://reviews.example.test/verona');
  await saved('verona', 'messages', { reviewLink: null });
  assert.equal((await pool.query(`select 1 from review_links where location_id = 'verona'`)).rowCount, 0);
});

test('the school name is the one automations use, and address and hours are not offered', async () => {
  await saved('verona', 'info', { name: 'Verona Sample' });
  assert.deepEqual((await read('verona')).sections.info.values, { name: 'Verona Sample' });
  assert.equal((await save('verona', 'info', { address: '12 Sample Street' })).body.code, 'unknown_setting', 'the website does not read it yet');
  await fireAutomation(db, { trigger: 'class_reminder', locationId: 'verona', context: { first_name: 'Riley' } });
  const runs = await pool.query(`select rendered::text as text from automation_step_runs`);
  assert.ok(runs.rows.some(row => String(row.text).includes('Verona Sample')), JSON.stringify(runs.rows));
});

test('the status is what the database says, and no key or account number is sent', async () => {
  const env = {
    BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'live', AUTHORIZENET_LIVE: '1',
    RESEND_API_KEY: 'secret-value', TWILIO_ACCOUNT_SID: 'secret-sid',
  };
  const status = async () => (await call(OWNER, 'GET', 'waunakee', {}, env)).body.status;
  const monthly = async (config: string, account: string) => {
    await pool.query(`update recurring_billing_config set ${config}`);
    await pool.query(`update merchant_accounts set environment = 'live', client_key = 'public-client-key', ${account} where location_id = 'waunakee'`);
    return (await status()).monthlyBilling;
  };
  assert.equal((await status()).charging, true);
  assert.equal(await monthly('enabled = false, dry_run = true', 'tuition_billing_on = true, billing_paused = false'), 'off');
  assert.equal(await monthly('enabled = true, dry_run = true', 'tuition_billing_on = true'), 'test');
  assert.equal(await monthly('enabled = true, dry_run = false', 'tuition_billing_on = false'), 'off');
  assert.equal(await monthly('enabled = true, dry_run = false', 'tuition_billing_on = true, billing_paused = true'), 'paused');
  assert.equal(await monthly('enabled = true, dry_run = false', 'tuition_billing_on = true, billing_paused = false, billing_start_on = null'), 'off', 'no start date, so nobody is charged');
  assert.equal(await monthly('enabled = true, dry_run = false', `tuition_billing_on = true, billing_paused = false, billing_start_on = '2026-01-01'`), 'on');
  const connections = Object.fromEntries((await status()).connections.map((row: any) => [row.id, row.connected]));
  assert.deepEqual(connections, { cards: true, email: true, text: false, meta: false, google: false });
  await pool.query(`update recurring_billing_config set enabled = false, dry_run = true`);
  assert.doesNotMatch(JSON.stringify((await call(OWNER, 'GET', 'waunakee', {}, env)).body), /secret-|public-client-key/);
});

test('families placing holds is off by default, and needs an email address and numbers that fit', async () => {
  const shown = async () => (await read('eastmad')).sections.memberships;
  const { values, familyEmailNow } = await shown();
  assert.deepEqual([values.familyHolds, values.familyHoldMinMonths, values.familyHoldMaxDays, values.familyHoldNoticeDays, values.familyHoldsPerYear, values.familyEmail, familyEmailNow], [false, 1, 70, 7, 1, null, null]);
  const save = async (changes: Record<string, unknown>) => {
    try { return { status: (await saved('eastmad', 'memberships', changes) as any)?.status ?? 200, text: '' }; } catch (err: any) { return { status: err.status || 500, text: String(err.message) }; }
  };
  const refused = await save({ familyHolds: true });
  assert.match(JSON.stringify(refused), /Fill in that email address before you turn this on/);
  assert.equal((await shown()).values.familyHolds, false);
  assert.match(JSON.stringify(await save({ familyHoldMinMonths: 3 })), /has to be longer than the shortest one/);
  await save({ familyHolds: true, familyEmail: 'School@Example.test' });
  const on = await shown();
  assert.deepEqual([on.values.familyHolds, on.familyEmailNow], [true, 'school@example.test']);
  assert.match(JSON.stringify(await save({ familyEmail: null })), /Fill in that email address/);
  assert.equal((await read('waunakee')).sections.memberships.values.familyHolds, false, 'one school at a time');
});

test('Go Ninja: families placing holds stays off whatever is saved, and turning it on is refused in plain words', async () => {
  for (const school of ['goninjaW', 'goninjaV']) {
    const shown = async () => (await read(school)).sections.memberships;
    await assert.rejects(() => saved(school, 'memberships', { familyHolds: true, familyEmail: 'school@example.test' }), /go_ninja.*sold by the session[^]*409/);
    // Saved some other way, for example before this rule.
    await pool.query(
      `insert into school_settings (location_id, section, saved, updated_by) values ($1, 'memberships', $2::jsonb, 'x') on conflict (location_id, section) do update set saved = excluded.saved`,
      [school, JSON.stringify({ cancelNoticeDays: 30, familyHolds: true, familyEmail: 'school@example.test' })]);
    const now = await shown();
    assert.deepEqual([now.goNinja, now.values.familyHolds], [true, false]);
    // The staff rules still save, and the old switch goes off with them.
    await saved(school, 'memberships', { holdMaxDays: 60 });
    const row = (await pool.query(`select saved from school_settings where location_id = $1 and section = 'memberships'`, [school])).rows[0].saved;
    assert.deepEqual([row.holdMaxDays, row.familyHolds], [60, false]);
  }
  assert.equal((await read('waunakee')).sections.memberships.goNinja, undefined);
});

test('a version code that is all digits by chance is no card number, and a card number is still refused', async () => {
  const section = await saved('verona', 'booking', { daysInAdvance: 30, limitFutureBooking: true, allowBookAfterStart: false });
  const codeOf = (values: object) => createHash('sha256').update(JSON.stringify({ values, saved: true })).digest('hex').slice(0, 16);
  assert.equal(codeOf(section.values), section.version);
  // One in about 1,800 codes is all digits. Find values that have one, and save them.
  const tries = Array.from({ length: 10_081 * 5 }, (_, at) => ({ daysInAdvance: 30 + Math.floor(at / 10_081), bookingCutoffMinutes: at % 10_081 }));
  const chance = tries.find(row => /^\d{16}$/.test(codeOf({ ...section.values, ...row })));
  const now = await saved('verona', 'booking', chance!);
  assert.match(now.version, /^\d{16}$/);
  const next = await call(OWNER, 'PATCH', 'verona/booking', { version: now.version, changes: { allowMemberCancel: false } });
  assert.equal(next.status, 200, JSON.stringify(next.body));
  const card = '4111' + '1111'.repeat(3);
  for (const body of [{ version: next.body.section.version, changes: { cancelNoticeMinutes: card } }, { version: 'x', note: card }, { changes: { version: card } }]) {
    assert.deepEqual([(await call(OWNER, 'PATCH', 'verona/booking', body)).body.code], ['card_not_allowed']);
  }
  // A membership is saved with the same kind of code.
  assert.equal((await call(OWNER, 'PATCH', 'verona/plans/00000000-0000-4000-8000-000000000000', { version: '1'.repeat(16), changes: { priceCents: 100 } })).status, 404);
});
