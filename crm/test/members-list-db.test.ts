/**
 * GET /v1/desk/members-list against a blank database: one row for each student, with the profile's own numbers,
 * and no money in the answer for a login that may not see payments. Invented people.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { chicagoToday } from '../src/dates.ts';
import { migrate } from '../src/migrate.ts';
import { presetAccess } from '../src/staff-access.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_members_list';
const SECRET = 'test-only-secret';
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const [FAMILY, GUARDIAN, PLAN, PROFILE, RANK_SESSION] = [901, 902, 903, 904, 905].map(uuid);
const TODAY = chicagoToday();
const plus = (n: number) => new Date(Date.parse(TODAY + 'T12:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
const realFetch = globalThis.fetch;
let pool: pg.Pool;
let asked = 0;

const env = { AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1' } as unknown as CrmWorkerEnv;
const token = (over: Record<string, unknown>) => signToken({
  role: 'staff', platformRole: 'front_desk', email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, access: presetAccess('front_desk'), ...over,
} as never, SECRET);
const DESK = token({});
const COACH = token({ platformRole: 'coach', email: 'coach@example.test', access: presetAccess('instructor') });
const OWNER = token({ role: 'admin', platformRole: 'owner', email: 'owner@example.test', locationIds: [], canFinance: true, access: presetAccess('owner') });

async function list(query = '', who = DESK) {
  const counting = new Proxy(pool, { get: (target, key) => {
    const value = (target as any)[key];
    if (key !== 'query') return typeof value === 'function' ? value.bind(target) : value;
    return (...args: unknown[]) => { asked += 1; return value.apply(target, args); };
  } });
  asked = 0;
  const res = await handleWorkerRequest(new Request(`https://crm.test/v1/desk/members-list?${query}`, { headers: { authorization: 'Bearer ' + who } }), env, undefined, { pool: counting });
  return { status: res.status, body: await res.json() as any };
}
async function child(n: number, over: Record<string, unknown> = {}) {
  const row = { id: uuid(n), first_name: 'Child', last_name: String(n).padStart(3, '0'), family_id: FAMILY, location_id: 'waunakee', status: 'active', ...over } as Record<string, unknown>;
  const keys = Object.keys(row);
  await pool.query(`insert into members (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')})`, keys.map(key => row[key]));
  return uuid(n);
}
async function joins(n: number, over: { cents?: number; bps?: number; started?: string; status?: string; next?: string; r27?: number; from?: string } = {}) {
  const ms = uuid(5000 + n);
  await pool.query(`insert into memberships (id, family_id, location_id, plan_id, status, started_on, anchor_on, biller) values ($1, $2, 'waunakee', $3, $4, $5, $5, 'lvlup')`, [ms, FAMILY, PLAN, over.status || 'active', over.started || '2025-01-05']);
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [ms, uuid(n)]);
  if (over.cents != null) await pool.query(
    `insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, discount_bps, schedule_status, crm_next_bill_on, rate_2027_cents, rate_effective_on, source)
     values ('waunakee', $1, $2, 'Standard', $3, 'monthly', $4, 'active', $5, $6, $7, 'gymdesk')`, [String(n), ms, over.cents, over.bps || 0, over.next || plus(9), over.r27 ?? null, over.from ?? null]);
  return ms;
}
const came = (n: number, on: string) => pool.query(`insert into checkins (member_id, location_id, checkin_on, dedupe_key) values ($1, 'waunakee', $2, $3)`, [uuid(n), on, n + on]);
const of = (body: any, n: number) => body.members.find((row: any) => row.id === uuid(n));

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  await pool.query(`insert into families (id) values ($1)`, [FAMILY]);
  await pool.query(`insert into guardians (id, email, first_name, last_name, phone) values ($1, 'parent@example.test', 'Pat', 'Sample', '6085550101')`, [GUARDIAN]);
  await pool.query(`insert into guardian_families (guardian_id, family_id, role) values ($1, $2, 'payer')`, [GUARDIAN, FAMILY]);
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, 'waunakee', 'Standard', 'taekwondo', 16900, 'monthly')`, [PLAN]);
  globalThis.fetch = (async () => { throw new Error('nothing may be sent'); }) as typeof fetch;
});
after(async () => { globalThis.fetch = realFetch; if (pool) await pool.end(); });
beforeEach(async () => {
  for (const table of ['scheduled_cancellations', 'attendance', 'imported_checkins', 'checkins', 'class_sessions', 'member_rank_events', 'holds', 'family_holds', 'imported_billing_schedules', 'membership_members', 'memberships', 'payment_profiles', 'members']) await pool.query(`delete from ${table}`);
});

test('a row has the student, the parent, and the numbers of the profile', async () => {
  await child(1, { birth_date: '2017-01-04', rank_label: 'Orange Belt', program_label: 'Taekwondo' });
  await joins(1, { cents: 16900 });
  await came(1, plus(-3));
  await came(1, plus(-8));
  await came(1, plus(-40));
  // A roster mark on a day with a door check-in is the same visit.
  const session = (await pool.query(`insert into class_sessions (location_id, title, starts_at, ends_at, capacity, status) values ('waunakee', 'Kids', $1::date + interval '18 hours', $1::date + interval '19 hours', 20, 'scheduled') returning id`, [plus(-3)])).rows[0].id;
  await pool.query(`insert into attendance (member_id, session_id, location_id, attended_on, status, source) values ($1, $2, 'waunakee', $3, 'present', 'staff')`, [uuid(1), session, plus(-3)]);
  const rank = (await pool.query(`select id from ranks where program_code = 'songahm' order by sort_order limit 1`)).rows[0].id;
  await pool.query(`insert into member_rank_events (member_id, rank_id, awarded_on, source) values ($1, $2, $3, 'staff')`, [uuid(1), rank, plus(-20)]);
  const { body } = await list('school=waunakee');
  const row = of(body, 1);
  assert.deepEqual([row.firstName, row.plan, row.status, row.parent, row.phone, row.email, row.since, row.program], ['Child', 'Standard', 'active', 'Pat Sample', '6085550101', 'parent@example.test', '2025-01-05', 'Taekwondo']);
  assert.ok(row.belt && row.age >= 9);
  assert.deepEqual([row.lastClassOn, row.classes30, row.sinceBelt, row.awayDays], [plus(-3), 2, 2, 0]);
  assert.deepEqual([row.priceCents, row.cadence, row.alsoPays], [16900, 'monthly', []]);
  const profile = await handleWorkerRequest(new Request(`https://crm.test/v1/desk/members/${uuid(1)}`, { headers: { authorization: 'Bearer ' + DESK } }), env, undefined, { pool });
  const same = ((await profile.json()) as any).profile;
  assert.deepEqual([same.lastClassOn, same.classesLast30, same.classesSinceRank], [row.lastClassOn, row.classes30, row.sinceBelt]);
});

test('no money field without the right to see payments, and no download for anybody but an owner', async () => {
  await child(1); await joins(1, { cents: 16900 });
  await pool.query(`insert into payment_profiles (id, location_id, family_id, customer_profile_id, payment_profile_id, exp_month, exp_year, is_default, link_status, method_type) values ($1, 'waunakee', $2, '1', '2', 4, 2029, true, 'confirmed', 'card')`, [PROFILE, FAMILY]);
  const coach = await list('school=waunakee', COACH);
  assert.doesNotMatch(JSON.stringify(coach.body.members), /price|cents|payment|card|cadence/i);
  assert.equal(coach.body.seesMoney, false);
  assert.deepEqual((await list('school=waunakee&cards=1', COACH)).body, { charges: false });
  const desk = await list('school=waunakee');
  assert.deepEqual([desk.body.canDownload, of(desk.body, 1).cardExpires, of(desk.body, 1).cardType], [false, '2029-04', 'card']);
  assert.equal((await list('school=waunakee', OWNER)).body.canDownload, true);
});

test('the price is the next bill after the discount: a comp is $0, and a new price counts from its day', async () => {
  await child(1); await joins(1, { cents: 16900, bps: 10000 });
  await child(2); await joins(2, { cents: 16900, bps: 1000 });
  await child(3); await joins(3, { cents: 16900, r27: 17900, from: plus(5), next: plus(9) });
  await child(4); await joins(4, { cents: 16900, r27: 17900, from: plus(20), next: plus(9) });
  await child(5);
  const { body } = await list('school=waunakee');
  assert.deepEqual([1, 2, 3, 4, 5].map(n => of(body, n).priceCents), [0, 15210, 17900, 16900, null]);
});

/** The day the list says, which is the day the student's own page says. */
async function nextOf(...ids: number[]) {
  const { nextPayments } = (await list('school=waunakee&cards=1')).body;
  for (const n of ids) {
    const page = await handleWorkerRequest(new Request(`https://crm.test/v1/desk/members/${uuid(n)}`, { headers: { authorization: 'Bearer ' + DESK } }), env, undefined, { pool });
    assert.equal(((await page.json()) as any).top.nextPayment?.on || '', nextPayments[uuid(n)] || '', 'student ' + n);
  }
  return ids.map(n => nextPayments[uuid(n)] || '');
}
test('the next payment is the one on the student’s page: none after the last day, on hold, or on trial', async () => {
  await pool.query(`update merchant_accounts set billing_start_on = $1 where location_id = 'waunakee'`, [plus(-60)]);
  await child(1); await joins(1, { cents: 16900 });
  await child(2); const leaving = await joins(2, { cents: 8900, next: plus(23) });
  await pool.query(`insert into scheduled_cancellations (membership_id, location_id, received_on, earliest_completion_on, effective_on) values ($1, 'waunakee', $2, $3, $3)`, [leaving, TODAY, plus(10)]);
  await child(3, { status: 'hold' }); await joins(3, { cents: 16900, status: 'hold' });
  await child(4, { status: 'trial' }); await joins(4, { cents: 16900, status: 'trial' });
  await child(5); await joins(5, { cents: 16900, next: plus(400) }); // paid the year ahead
  await child(6); await joins(6, { cents: 16900, bps: 10000 });
  await child(7);
  assert.deepEqual(await nextOf(1, 2, 3, 4, 5, 6, 7), [plus(9), '', '', '', plus(400), '', '']);
  const rows = (await list('school=waunakee')).body.members;
  assert.ok(rows.every((row: any) => !('nextPaymentOn' in row)), 'the plain date of the bill is never sent');
  assert.deepEqual((await list('school=waunakee&cards=1', COACH)).body, { charges: false });
});

test('a yearly fee beside a monthly tuition is two prices, and a second monthly plan is one', async () => {
  await child(1); await joins(1, { cents: 13900 });
  await child(2); await joins(2, { cents: 16900, bps: 10000 });
  await child(3); await joins(3, { cents: 16900 });
  const second = async (n: number, cents: number, cadence: string, next: string) => {
    const ms = uuid(6000 + n);
    await pool.query(`insert into memberships (id, family_id, location_id, plan_id, status, started_on, anchor_on, biller) values ($1, $2, 'waunakee', $3, 'active', '2025-01-05', '2025-01-05', 'lvlup')`, [ms, FAMILY, PLAN]);
    await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [ms, uuid(n)]);
    await pool.query(
      `insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, crm_next_bill_on, source) values ('waunakee', $1, $2, 'Second', $3, $4, 'active', $5, 'gymdesk')`, [String(n), ms, cents, cadence, next]);
  };
  await second(1, 5000, 'yearly', plus(2)); // due first
  await second(2, 5000, 'yearly', plus(2));
  await second(3, 4000, 'monthly', plus(2));
  const { body } = await list('school=waunakee');
  const said = (n: number) => { const row = of(body, n); return [row.priceCents, row.cadence, row.alsoPays]; };
  assert.deepEqual(said(1), [13900, 'monthly', [{ cents: 5000, cadence: 'yearly' }]]);
  assert.deepEqual(said(2), [0, 'monthly', [{ cents: 5000, cadence: 'yearly' }]], 'free tuition is still the main price');
  assert.deepEqual(said(3), [20900, 'monthly', []]);
  await pool.query(`update merchant_accounts set billing_start_on = $1 where location_id = 'waunakee'`, [plus(-60)]);
  assert.deepEqual(await nextOf(1, 2, 3), [plus(2), plus(2), plus(2)], 'the fee is due first, and the student’s page says that too');
});

test('a bill at a second school is only for a login that has it too, and is never added to the price', async () => {
  const VERONA = uuid(906);
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, 'verona', 'Verona team', 'taekwondo', 12000, 'monthly') on conflict do nothing`, [VERONA]);
  const second = async (n: number, cadence: string) => {
    const ms = uuid(7000 + n);
    await pool.query(`insert into memberships (id, family_id, location_id, plan_id, status, started_on, anchor_on, biller) values ($1, $2, 'verona', $3, 'active', '2026-01-05', '2026-01-05', 'lvlup')`, [ms, FAMILY, VERONA]);
    await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [ms, uuid(n)]);
    await pool.query(
      `insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, crm_next_bill_on, source) values ('verona', $1, $2, 'Verona team', 12000, $3, 'active', $4, 'gymdesk')`, [String(n), ms, cadence, plus(2)]);
  };
  await child(1); await joins(1, { cents: 34400 }); await second(1, 'monthly');
  await child(2); await joins(2, { cents: 34400 }); await second(2, 'every_4_weeks');
  await child(3); await second(3, 'monthly');
  await child(4); await joins(4, { cents: 9900 }); await second(4, 'monthly'); // the other school costs more
  const said = (body: any, n: number) => { const row = of(body, n); return [row.priceCents, row.cadence, row.priceSchool || '', row.alsoPays]; };
  const one = (await list('school=waunakee')).body;
  assert.deepEqual([1, 2, 3, 4].map(n => said(one, n)), [[34400, 'monthly', '', []], [34400, 'monthly', '', []], [null, '', '', []], [9900, 'monthly', '', []]]);
  assert.doesNotMatch(JSON.stringify(one.members), /12000|46400|verona"/);
  assert.equal(of(one, 1).plan, 'Standard', 'the membership is the one the price is for');
  const other = [{ cents: 12000, cadence: 'monthly', school: 'verona' }];
  for (const who of [token({ locationIds: ['waunakee', 'verona'] }), OWNER]) {
    for (const query of ['school=waunakee', 'school=all']) {
      const { body } = await list(query, who);
      assert.deepEqual(said(body, 1), [34400, 'monthly', '', other]);
      assert.deepEqual(said(body, 2), [34400, 'monthly', '', [{ cents: 12000, cadence: 'every_4_weeks', school: 'verona' }]]);
      assert.deepEqual(said(body, 3), [12000, 'monthly', 'verona', []]);
      assert.deepEqual(said(body, 4), [9900, 'monthly', '', other]);
    }
  }
  assert.deepEqual((await list('school=verona', token({ locationIds: ['verona'] }))).body.members, [], 'the student is at Waunakee');
  // The next payment keeps to the same schools.
  await pool.query(`update merchant_accounts set billing_start_on = $1 where location_id in ('waunakee', 'verona')`, [plus(-60)]);
  assert.deepEqual(await nextOf(1, 3), [plus(9), '']);
});

test('who is on hold, leaving, new, away, or has a birthday this month', async () => {
  await child(1); const held = await joins(1);
  const placed = (await pool.query(`insert into family_holds (family_id, location_id, member_id, start_on, end_on, placed_by_email) values ($1, 'waunakee', $2, $3, $4, 'parent@example.test') returning id`, [FAMILY, uuid(1), plus(-3), plus(20)])).rows[0].id;
  await pool.query(`insert into holds (membership_id, start_on, end_on, status, reason, family_hold_id) values ($1, $2, $3, 'active', 'travel', $4)`, [held, plus(-3), plus(20), placed]);
  await child(2); const leaving = await joins(2);
  await pool.query(`insert into scheduled_cancellations (membership_id, location_id, received_on, earliest_completion_on, effective_on) values ($1, 'waunakee', $2, $3, $3)`, [leaving, TODAY, plus(30)]);
  await child(3); await joins(3, { started: TODAY });
  await child(4); await joins(4); await came(4, plus(-14));
  await child(5, { birth_date: `2016-${TODAY.slice(5, 7)}-09` }); await came(5, plus(-13));
  await child(6, { status: 'cancelled', canceled_on: plus(-9) });
  await child(7, { status: 'trial' });
  const { body } = await list('school=waunakee');
  assert.deepEqual(body.members.map((row: any) => row.status), ['hold', 'active', 'active', 'active', 'active', 'trial']);
  assert.equal(of(body, 1).backOn, plus(21));
  assert.deepEqual([of(body, 2).leavingOn, of(body, 1).leavingOn], [plus(30), '']);
  assert.deepEqual(body.members.filter((row: any) => row.isNew).map((row: any) => row.id), [uuid(3)]);
  assert.deepEqual([of(body, 4).awayDays, of(body, 5).awayDays], [14, 0]);
  assert.equal(of(body, 5).birthdayOn, TODAY.slice(5, 7) + '-09');
  assert.equal(body.canceled, 1);
  const gone = await list('school=waunakee&view=canceled');
  assert.deepEqual(gone.body.members.map((row: any) => [row.id, row.canceledOn]), [[uuid(6), plus(-9)]]);
  assert.equal(gone.body.canceled, gone.body.members.length);
});

test('a login sees its own schools, and Go Ninja has nobody away', async () => {
  await child(1);
  await child(2, { location_id: 'verona' });
  await child(3, { location_id: 'goninjaW' }); await came(3, plus(-60));
  assert.deepEqual((await list('')).body.members.map((row: any) => row.id), [uuid(1)]);
  assert.equal((await list('school=verona')).status, 404);
  assert.equal((await list('school=nowhere')).status, 404);
  const all = await list('school=all', OWNER);
  assert.equal(all.body.members.length, 3);
  assert.equal(of(all.body, 3).awayDays, 0);
});

test('Today and the Members list count the same students as away, and as never seen', async () => {
  await child(1); await came(1, plus(-14));
  await child(2); await came(2, plus(-40));
  await child(3); await came(3, plus(-13));
  await child(4, { started_on: plus(-30) }); // here for a month, and no class on record
  await child(5, { started_on: plus(-5) }); // new, so nothing to say yet
  await child(6, { status: 'hold', started_on: plus(-90) }); await came(6, plus(-30));
  await child(7, { status: 'trial', started_on: plus(-20) }); // Leads look after a trial
  await child(8, { location_id: 'goninjaW', started_on: plus(-90) }); await came(8, plus(-60));
  await child(9, { location_id: 'verona', started_on: plus(-90) }); await came(9, plus(-20));
  const rows = (await list('school=all', OWNER)).body.members;
  const res = await handleWorkerRequest(new Request('https://crm.test/v1/retention-radar?bucket=all', { headers: { authorization: 'Bearer ' + OWNER } }), env, undefined, { pool });
  const { summary } = (await res.json()) as any;
  const listed = (school: string) => { const mine = rows.filter((row: any) => !school || row.school === school); return [mine.filter((row: any) => row.awayDays > 0).length, mine.filter((row: any) => row.noClass).length]; };
  assert.deepEqual(listed(''), [3, 1]);
  assert.deepEqual([summary.away, summary.noClass], listed(''));
  for (const school of summary.bySchool) assert.deepEqual([school.away, school.noClass], listed(school.locationId), school.locationId);
});

test('600 students take as many questions as one', async () => {
  await child(1);
  await list('school=waunakee');
  const few = asked;
  await pool.query(`insert into members (id, first_name, last_name, family_id, location_id, status) select ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'Child', n::text, $1, 'waunakee', 'active' from generate_series(1001, 1600) n`, [FAMILY]);
  await pool.query(`insert into checkins (member_id, location_id, checkin_on, dedupe_key) select m.id, 'waunakee', $1::date - d, m.id::text || d from members m, generate_series(1, 60, 3) d`, [TODAY]);
  const started = performance.now();
  const { body } = await list('school=waunakee');
  assert.equal(body.members.length, 601);
  assert.equal(asked, few);
  assert.ok(few <= 2, String(few));
  assert.ok(performance.now() - started < 3000, 'on a busy machine too');
});
