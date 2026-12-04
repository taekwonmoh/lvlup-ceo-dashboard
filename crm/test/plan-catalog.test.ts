/**
 * Plan-catalog admin — the WRITE side of the plan model conversion-enroll READS.
 * DB-free and network-free (an injected in-memory pg mock that mutates its rows).
 *
 * Proves:
 *   - listPlans / listAddons are staff-scoped reads: a staff member lists the
 *     catalog for the schools they can see; an admin sees every school. No flag.
 *   - createPlan / updatePlan enforce the model: a tier is valid only on the
 *     2x_week track (rejected on unlimited) and only on the martial-arts track
 *     (rejected for Go Ninja / Mini Tigers); the prepaid lump defaults to
 *     12 * rate * 0.85 and is overridable.
 *   - WRITES are admin-only: a non-admin is refused 403 even with the flag ON.
 *   - with PLAN_CATALOG_WRITE_ENABLED off every write returns disabled and
 *     persists NOTHING (no row added / changed).
 *   - add-on CRUD works, including a one-time team add-on (Competition), and a
 *     team add-on refuses a recurring (one_time:false) setting.
 *   - NOTHING charges: no charge / gateway SQL is ever issued.
 *   - conversion-enroll's plan reads still resolve against the extended schema.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createAddon,
  createPlan,
  deletePlan,
  handlePlanCatalog,
  isPlanCatalogPath,
  listAddons,
  listPlans,
  planCatalogWriteEnabled,
  setAddonActive,
  setPlanActive,
  updateAddon,
  updatePlan,
} from '../src/plan-catalog.ts';
import { listPlans as enrollListPlans } from '../src/conversion-enroll.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const OFF = { PLAN_CATALOG_WRITE_ENABLED: '0' };
const ON = { PLAN_CATALOG_WRITE_ENABLED: '1' };

const WAUNAKEE = 'waunakee';
const GONINJA = 'goninjaW';

type Row = Record<string, any>;

/** Any marker that would mean a charge, a gateway call, or a sync — never allowed. */
function chargeOrGatewayMarkers(seenSql: string[]): boolean {
  return seenSql.some(s =>
    /authorize|gateway|refundtransaction|intuit|createtransactionrequest|\bcharge\b|into invoices|into charges/i.test(s));
}

function brandOf(loc: string): string {
  return String(loc).startsWith('goninja') ? 'goninja' : 'lvlup';
}

function makeMock(seed: { plans?: Row[]; addons?: Row[]; memberships?: Row[]; enrollments?: Row[] } = {}) {
  const plans: Row[] = (seed.plans ?? []).map(r => ({ ...r }));
  const addons: Row[] = (seed.addons ?? []).map(r => ({ ...r }));
  const memberships: Row[] = (seed.memberships ?? []).map(r => ({ ...r }));
  const enrollments: Row[] = (seed.enrollments ?? []).map(r => ({ ...r }));
  const seenSql: string[] = [];
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');

  const planCols = (p: Row) => ({
    id: p.id, location_id: p.location_id, name: p.name, program: p.program,
    amount_cents: p.amount_cents, interval: p.interval, active: p.active,
    membership_frequency: p.membership_frequency ?? null, tier: p.tier ?? null,
    billing_term: p.billing_term ?? null, prepaid_amount_cents: p.prepaid_amount_cents ?? null,
    // Membership-config columns (migration 085 + reused 012 columns).
    sessions_per_period: p.sessions_per_period ?? null, attendance_period: p.attendance_period ?? null,
    session_rollover: p.session_rollover ?? false, membership_capacity: p.membership_capacity ?? null,
    pricing_type: p.pricing_type ?? null, billing_interval: p.billing_interval ?? null,
    billing_period: p.billing_period ?? null, max_payments: p.max_payments ?? null,
    start_on_first_checkin: p.start_on_first_checkin ?? false,
    signup_fee_cents: p.signup_fee_cents ?? 0, late_fee_cents: p.late_fee_cents ?? 0,
    late_fee_days: p.late_fee_days ?? 0,
  });
  const programAccess: Row[] = [];
  const familyDiscounts: Row[] = [];
  const addonCols = (a: Row) => ({
    id: a.id, location_id: a.location_id, name: a.name, kind: a.kind,
    team_kind: a.team_kind ?? null, amount_cents: a.amount_cents, one_time: a.one_time, active: a.active,
  });

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();

    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };

    // --- plan-catalog listPlans (has p.membership_frequency in select) ---
    if (q.includes('from plans p') && q.includes('p.membership_frequency')) {
      const [brand, loc, scope, activeOnly] = params as [string | null, string | null, string[] | null, boolean];
      let rows = plans.slice();
      if (brand) rows = rows.filter(p => brandOf(p.location_id) === brand);
      if (loc) rows = rows.filter(p => p.location_id === loc);
      if (scope) rows = rows.filter(p => scope.includes(p.location_id));
      if (activeOnly) rows = rows.filter(p => p.active !== false);
      return { rows: rows.map(p => ({ ...planCols(p), brand: brandOf(p.location_id) })), rowCount: rows.length };
    }
    // --- conversion-enroll listPlans (p.active = true, no catalog cols) ---
    if (q.includes('from plans p') && q.includes('join locations l') && q.includes('p.active = true') && !q.includes('p.membership_frequency')) {
      const [brand, loc] = params as [string | null, string | null];
      let rows = plans.filter(p => p.active !== false);
      if (brand) rows = rows.filter(p => brandOf(p.location_id) === brand);
      if (loc) rows = rows.filter(p => p.location_id === loc);
      return { rows: rows.map(p => ({ ...p, brand: brandOf(p.location_id) })), rowCount: rows.length };
    }
    // --- loadPlan ---
    if (q.startsWith('select') && q.includes('from plans where id = $1')) {
      const p = plans.find(x => x.id === params[0]);
      return { rows: p ? [planCols(p)] : [], rowCount: p ? 1 : 0 };
    }
    // --- createPlan ---
    if (q.startsWith('insert into plans')) {
      const id = uuid();
      const row = {
        id, location_id: params[0], name: params[1], program: params[2], amount_cents: params[3],
        interval: params[4], active: params[5], membership_frequency: params[6], tier: params[7],
        billing_term: params[8], prepaid_amount_cents: params[9],
        sessions_per_period: params[10], attendance_period: params[11], session_rollover: params[12],
        membership_capacity: params[13], pricing_type: params[14], billing_interval: params[15],
        billing_period: params[16], max_payments: params[17], start_on_first_checkin: params[18],
        signup_fee_cents: params[19], late_fee_cents: params[20], late_fee_days: params[21],
      };
      plans.push(row);
      return { rows: [planCols(row)], rowCount: 1 };
    }
    // --- setPlanActive (more specific than updatePlan) ---
    if (q.startsWith('update plans set active = $2')) {
      const p = plans.find(x => x.id === params[0])!;
      p.active = params[1];
      return { rows: [planCols(p)], rowCount: 1 };
    }
    // --- updatePlan ---
    if (q.startsWith('update plans')) {
      const p = plans.find(x => x.id === params[0])!;
      p.name = params[1]; p.amount_cents = params[2]; p.membership_frequency = params[3];
      p.tier = params[4]; p.billing_term = params[5]; p.prepaid_amount_cents = params[6]; p.active = params[7];
      p.sessions_per_period = params[8]; p.attendance_period = params[9]; p.session_rollover = params[10];
      p.membership_capacity = params[11]; p.pricing_type = params[12]; p.billing_interval = params[13];
      p.billing_period = params[14]; p.max_payments = params[15]; p.start_on_first_checkin = params[16];
      p.signup_fee_cents = params[17]; p.late_fee_cents = params[18]; p.late_fee_days = params[19];
      return { rows: [planCols(p)], rowCount: 1 };
    }
    // --- plan_program_access + plan_family_discounts (migration 085) ---
    if (q.startsWith('select plan_id, program, all_sessions from plan_program_access')) {
      const idset = params[0] as string[];
      const rows = programAccess.filter(a => idset.includes(a.plan_id));
      return { rows: rows.map(a => ({ plan_id: a.plan_id, program: a.program, all_sessions: a.all_sessions })), rowCount: rows.length };
    }
    if (q.startsWith('select program, all_sessions from plan_program_access')) {
      const rows = programAccess.filter(a => a.plan_id === params[0]);
      return { rows: rows.map(a => ({ program: a.program, all_sessions: a.all_sessions })), rowCount: rows.length };
    }
    if (q.startsWith('delete from plan_program_access')) {
      for (let i = programAccess.length - 1; i >= 0; i--) if (programAccess[i].plan_id === params[0]) programAccess.splice(i, 1);
      return { rows: [], rowCount: 0 };
    }
    if (q.startsWith('insert into plan_program_access')) {
      programAccess.push({ plan_id: params[0], program: params[1], all_sessions: params[2] });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('select plan_id, ordinal, discount_kind') && q.includes('from plan_family_discounts')) {
      const idset = params[0] as string[];
      const rows = familyDiscounts.filter(f => idset.includes(f.plan_id));
      return { rows: rows.map(f => ({ ...f })), rowCount: rows.length };
    }
    if (q.startsWith('select ordinal, discount_kind') && q.includes('from plan_family_discounts')) {
      const rows = familyDiscounts.filter(f => f.plan_id === params[0]);
      return { rows: rows.map(f => ({ ordinal: f.ordinal, discount_kind: f.discount_kind, percent_off: f.percent_off, amount_off_cents: f.amount_off_cents })), rowCount: rows.length };
    }
    if (q.startsWith('delete from plan_family_discounts')) {
      for (let i = familyDiscounts.length - 1; i >= 0; i--) if (familyDiscounts[i].plan_id === params[0]) familyDiscounts.splice(i, 1);
      return { rows: [], rowCount: 0 };
    }
    if (q.startsWith('insert into plan_family_discounts')) {
      familyDiscounts.push({ plan_id: params[0], ordinal: params[1], discount_kind: params[2], percent_off: params[3], amount_off_cents: params[4] });
      return { rows: [], rowCount: 1 };
    }
    // --- deletePlan ref checks ---
    if (q.includes('as refs from memberships where plan_id')) {
      return { rows: [{ refs: memberships.filter(m => m.plan_id === params[0]).length }], rowCount: 1 };
    }
    if (q.includes('as refs from conversion_enrollments')) {
      const n = enrollments.filter(e => e.plan_id === params[0] || (e.team_addon_plan_ids || []).includes(params[0])).length;
      return { rows: [{ refs: n }], rowCount: 1 };
    }
    if (q.startsWith('delete from plans where id')) {
      const i = plans.findIndex(x => x.id === params[0]);
      if (i >= 0) plans.splice(i, 1);
      return { rows: [], rowCount: 1 };
    }

    // --- listAddons ---
    if (q.includes('from membership_addons a') && q.includes('join locations l')) {
      const [brand, loc, scope, activeOnly] = params as [string | null, string | null, string[] | null, boolean];
      let rows = addons.slice();
      if (brand) rows = rows.filter(a => brandOf(a.location_id) === brand);
      if (loc) rows = rows.filter(a => a.location_id === loc);
      if (scope) rows = rows.filter(a => scope.includes(a.location_id));
      if (activeOnly) rows = rows.filter(a => a.active !== false);
      return { rows: rows.map(a => ({ ...addonCols(a), brand: brandOf(a.location_id) })), rowCount: rows.length };
    }
    // --- loadAddon ---
    if (q.includes('from membership_addons where id = $1')) {
      const a = addons.find(x => x.id === params[0]);
      return { rows: a ? [addonCols(a)] : [], rowCount: a ? 1 : 0 };
    }
    // --- createAddon ---
    if (q.startsWith('insert into membership_addons')) {
      const id = uuid();
      const row = {
        id, location_id: params[0], name: params[1], kind: params[2], team_kind: params[3],
        amount_cents: params[4], one_time: params[5], active: params[6],
      };
      addons.push(row);
      return { rows: [addonCols(row)], rowCount: 1 };
    }
    // --- setAddonActive (more specific than updateAddon) ---
    if (q.startsWith('update membership_addons set active = $2')) {
      const a = addons.find(x => x.id === params[0])!;
      a.active = params[1];
      return { rows: [addonCols(a)], rowCount: 1 };
    }
    // --- updateAddon ---
    if (q.startsWith('update membership_addons')) {
      const a = addons.find(x => x.id === params[0])!;
      a.name = params[1]; a.team_kind = params[2]; a.amount_cents = params[3]; a.one_time = params[4]; a.active = params[5];
      return { rows: [addonCols(a)], rowCount: 1 };
    }

    throw new Error('unexpected sql: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, plans, addons, memberships, enrollments, seenSql };
}

function admin(locs = [WAUNAKEE, GONINJA]): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function staff(locs = [WAUNAKEE]): Actor {
  return { role: 'staff', email: 'lead@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
function guardian(email = 'pat@example.com'): Actor {
  return { role: 'guardian', email, locationIds: [], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

const PLAN_TKD = '00000000-0000-4000-9000-0000000000a1';
const PLAN_UNL = '00000000-0000-4000-9000-0000000000a2';
const PLAN_GONINJA = '00000000-0000-4000-9000-0000000000a3';
const ADDON_TEAM = '00000000-0000-4000-9000-0000000000b1';

function seed() {
  return {
    plans: [
      { id: PLAN_TKD, location_id: WAUNAKEE, name: 'Taekwondo 2x/week', program: 'taekwondo', amount_cents: 16900, interval: 'monthly', active: true, membership_frequency: '2x_week', tier: null, billing_term: 'monthly', prepaid_amount_cents: null },
      { id: PLAN_UNL, location_id: WAUNAKEE, name: 'Taekwondo Unlimited', program: 'taekwondo', amount_cents: 22900, interval: 'monthly', active: true, membership_frequency: 'unlimited', tier: null, billing_term: 'monthly', prepaid_amount_cents: null },
      { id: PLAN_GONINJA, location_id: GONINJA, name: 'Go Ninja Monthly', program: 'goninja', amount_cents: 12900, interval: 'monthly', active: true, membership_frequency: '2x_week', tier: null, billing_term: 'monthly', prepaid_amount_cents: null },
    ],
    addons: [
      { id: ADDON_TEAM, location_id: WAUNAKEE, name: 'Competition Team (Season)', kind: 'team', team_kind: 'competition', amount_cents: 20000, one_time: true, active: true },
    ],
  };
}

// ===========================================================================
// isPlanCatalogPath
// ===========================================================================

test('isPlanCatalogPath matches the plan-catalog routes only', () => {
  assert.equal(isPlanCatalogPath('GET', ['v1', 'plan-catalog', 'plans']), true);
  assert.equal(isPlanCatalogPath('POST', ['v1', 'plan-catalog', 'plans']), true);
  assert.equal(isPlanCatalogPath('PATCH', ['v1', 'plan-catalog', 'plans', 'id']), true);
  assert.equal(isPlanCatalogPath('DELETE', ['v1', 'plan-catalog', 'addons', 'id']), true);
  assert.equal(isPlanCatalogPath('GET', ['v1', 'plan-catalog', 'addons']), true);
  // not these
  assert.equal(isPlanCatalogPath('PUT', ['v1', 'plan-catalog', 'plans', 'id']), false);
  assert.equal(isPlanCatalogPath('GET', ['v1', 'plan-catalog', 'widgets']), false);
  assert.equal(isPlanCatalogPath('POST', ['v1', 'plan-catalog', 'plans', 'id']), false);
  assert.equal(isPlanCatalogPath('GET', ['v1', 'enroll', 'plans']), false);
});

// ===========================================================================
// Reads — staff-scoped, no flag
// ===========================================================================

test('listPlans: a staff member sees only their schools; an admin sees all', async () => {
  const mock = makeMock(seed());
  const staffRes = await listPlans(mock.pool, staff([WAUNAKEE]), {});
  assert.equal(staffRes.status, 200);
  const staffBody = staffRes.body as any;
  assert.equal(staffBody.readOnly, true);
  assert.equal(staffBody.writeEnabled, false);
  assert.equal(staffBody.plans.length, 2); // both Waunakee plans, not Go Ninja
  assert.ok(staffBody.plans.every((p: any) => p.locationId === WAUNAKEE));

  const adminBody = (await listPlans(mock.pool, admin(), {})).body as any;
  assert.equal(adminBody.plans.length, 3);
  // The extended taxonomy is surfaced.
  const unl = adminBody.plans.find((p: any) => p.planId === PLAN_UNL);
  assert.equal(unl.frequency, 'unlimited');
  assert.equal(unl.term, 'monthly');
});

test('listPlans: brand filter narrows to Go Ninja (admin)', async () => {
  const mock = makeMock(seed());
  const body = (await listPlans(mock.pool, admin(), { brand: 'goninja' })).body as any;
  assert.equal(body.plans.length, 1);
  assert.equal(body.plans[0].planId, PLAN_GONINJA);
});

test('listPlans: a guardian cannot read the catalog (staff only)', async () => {
  const mock = makeMock(seed());
  await assert.rejects(() => listPlans(mock.pool, guardian(), {}), (e: any) => e instanceof CrmError && e.status === 403);
});

test('listAddons: staff read surfaces team add-ons', async () => {
  const mock = makeMock(seed());
  const body = (await listAddons(mock.pool, staff(), {})).body as any;
  assert.equal(body.readOnly, true);
  assert.equal(body.addons.length, 1);
  assert.equal(body.teamAddons.length, 1);
  assert.equal(body.teamAddons[0].teamKind, 'competition');
  assert.equal(body.teamAddons[0].oneTime, true);
});

// ===========================================================================
// createPlan — model rules + prepaid derivation
// ===========================================================================

test('createPlan (admin, flag ON): a 2x_week Legacy plan with the default prepaid lump', async () => {
  const mock = makeMock(seed());
  const res = await createPlan(mock.pool, admin(), {
    locationId: WAUNAKEE, program: 'leadership', frequency: '2x_week', tier: 'legacy',
    term: 'prepaid_12mo', amountCents: 24900, name: 'Taekwondo — Legacy 2x/week',
  }, ON);
  assert.equal(res.status, 201);
  const body = res.body as any;
  assert.equal(body.charged, false);
  assert.equal(body.plan.tier, 'legacy');
  assert.equal(body.plan.frequency, '2x_week');
  assert.equal(body.plan.term, 'prepaid_12mo');
  assert.equal(body.plan.amountCents, 24900);
  // 12-mo prepaid of 24900 monthly = round(24900 * 12 * 0.85) = 253980.
  assert.equal(body.plan.prepaidAmountCents, 253980);
  assert.equal(mock.plans.length, 4);
  assert.equal(chargeOrGatewayMarkers(mock.seenSql), false);
});

test('createPlan: an explicit prepaid override wins over the derived lump', async () => {
  const mock = makeMock(seed());
  const body = (await createPlan(mock.pool, admin(), {
    locationId: WAUNAKEE, program: 'taekwondo', frequency: '2x_week', term: 'prepaid_12mo',
    amountCents: 16900, prepaidAmountCents: 199900, name: 'TKD prepaid special',
  }, ON)).body as any;
  assert.equal(body.plan.prepaidAmountCents, 199900);
});

test('createPlan: a monthly term carries no prepaid lump', async () => {
  const mock = makeMock(seed());
  const body = (await createPlan(mock.pool, admin(), {
    locationId: WAUNAKEE, program: 'taekwondo', frequency: '2x_week', term: 'monthly',
    amountCents: 16900, name: 'TKD monthly',
  }, ON)).body as any;
  assert.equal(body.plan.prepaidAmountCents, null);
});

test('createPlan: a tier is rejected on an unlimited plan', async () => {
  const mock = makeMock(seed());
  await assert.rejects(
    () => createPlan(mock.pool, admin(), {
      locationId: WAUNAKEE, program: 'taekwondo', frequency: 'unlimited', tier: 'legacy',
      amountCents: 29900, name: 'Unlimited Legacy',
    }, ON),
    (e: any) => e instanceof CrmError && e.code === 'bad_tier',
  );
  assert.equal(mock.plans.length, 3); // nothing added
});

test('createPlan: a tier is rejected for a non-martial-arts program (Go Ninja)', async () => {
  const mock = makeMock(seed());
  await assert.rejects(
    () => createPlan(mock.pool, admin(), {
      locationId: GONINJA, program: 'goninja', frequency: '2x_week', tier: 'adp',
      amountCents: 12900, name: 'Go Ninja ADP',
    }, ON),
    (e: any) => e instanceof CrmError && e.code === 'bad_tier',
  );
});

test('createPlan: an unknown program / frequency is rejected', async () => {
  const mock = makeMock(seed());
  await assert.rejects(
    () => createPlan(mock.pool, admin(), { locationId: WAUNAKEE, program: 'karate', frequency: '2x_week', amountCents: 10000, name: 'x' }, ON),
    (e: any) => e instanceof CrmError && e.code === 'bad_program',
  );
  await assert.rejects(
    () => createPlan(mock.pool, admin(), { locationId: WAUNAKEE, program: 'taekwondo', frequency: '3x_week', amountCents: 10000, name: 'x' }, ON),
    (e: any) => e instanceof CrmError && e.code === 'bad_frequency',
  );
});

// ===========================================================================
// Admin-only + gating
// ===========================================================================

test('a non-admin cannot write even with the flag ON (403), but can read', async () => {
  const mock = makeMock(seed());
  // read works
  assert.equal((await listPlans(mock.pool, staff(), {})).status, 200);
  // write refused
  await assert.rejects(
    () => createPlan(mock.pool, staff(), { locationId: WAUNAKEE, program: 'taekwondo', frequency: '2x_week', amountCents: 16900, name: 'x' }, ON),
    (e: any) => e instanceof CrmError && e.status === 403,
  );
  assert.equal(mock.plans.length, 3);
});

test('with PLAN_CATALOG_WRITE_ENABLED off, every write is disabled and persists nothing', async () => {
  const mock = makeMock(seed());
  assert.equal(planCatalogWriteEnabled(OFF), false);

  const create = await createPlan(mock.pool, admin(), { locationId: WAUNAKEE, program: 'taekwondo', frequency: '2x_week', amountCents: 16900, name: 'x' }, OFF);
  assert.equal(create.status, 503);
  assert.equal((create.body as any).error.code, 'plan_catalog_disabled');

  const update = await updatePlan(mock.pool, admin(), PLAN_TKD, { amountCents: 17900 }, OFF);
  assert.equal(update.status, 503);
  const toggle = await setPlanActive(mock.pool, admin(), PLAN_TKD, false, OFF);
  assert.equal(toggle.status, 503);
  const del = await deletePlan(mock.pool, admin(), PLAN_TKD, OFF);
  assert.equal(del.status, 503);
  const addon = await createAddon(mock.pool, admin(), { locationId: WAUNAKEE, name: 'x', kind: 'team', teamKind: 'demo', amountCents: 5000 }, OFF);
  assert.equal(addon.status, 503);

  // Nothing was added, changed, or removed.
  assert.equal(mock.plans.length, 3);
  assert.equal(mock.plans.find(p => p.id === PLAN_TKD)!.amount_cents, 16900);
  assert.equal(mock.plans.find(p => p.id === PLAN_TKD)!.active, true);
  assert.equal(mock.addons.length, 1);
  // The gated-off writes never even issued a write statement.
  assert.equal(mock.seenSql.some(s => /insert into|update plans|update membership_addons|delete from/i.test(s)), false);
});

// ===========================================================================
// updatePlan / setPlanActive / deletePlan
// ===========================================================================

test('updatePlan (admin, flag ON): edits a plan and re-validates the model', async () => {
  const mock = makeMock(seed());
  const body = (await updatePlan(mock.pool, admin(), PLAN_TKD, { amountCents: 17900, tier: 'adp' }, ON)).body as any;
  assert.equal(body.plan.amountCents, 17900);
  assert.equal(body.plan.tier, 'adp');
  assert.equal(mock.plans.find(p => p.id === PLAN_TKD)!.amount_cents, 17900);
  // turning the same plan into an unlimited+tier combination is rejected
  await assert.rejects(
    () => updatePlan(mock.pool, admin(), PLAN_TKD, { frequency: 'unlimited' }, ON),
    (e: any) => e instanceof CrmError && e.code === 'bad_tier',
  );
});

test('setPlanActive toggles a plan; deletePlan removes an unreferenced plan but refuses one in use', async () => {
  const mock = makeMock(seed());
  const off = (await setPlanActive(mock.pool, admin(), PLAN_UNL, false, ON)).body as any;
  assert.equal(off.plan.active, false);
  assert.equal(mock.plans.find(p => p.id === PLAN_UNL)!.active, false);

  // PLAN_TKD is referenced by a membership -> refuse delete.
  mock.memberships.push({ plan_id: PLAN_TKD });
  await assert.rejects(
    () => deletePlan(mock.pool, admin(), PLAN_TKD, ON),
    (e: any) => e instanceof CrmError && e.code === 'plan_in_use',
  );
  // PLAN_UNL is unreferenced -> delete succeeds.
  const del = await deletePlan(mock.pool, admin(), PLAN_UNL, ON);
  assert.equal((del.body as any).deleted, true);
  assert.equal(mock.plans.some(p => p.id === PLAN_UNL), false);
  assert.equal(chargeOrGatewayMarkers(mock.seenSql), false);
});

// ===========================================================================
// Add-on CRUD
// ===========================================================================

test('createAddon: a one-time team add-on (Demo) and a recurring membership add-on', async () => {
  const mock = makeMock(seed());
  const team = (await createAddon(mock.pool, admin(), {
    locationId: WAUNAKEE, name: 'Demo Team (Season)', kind: 'team', teamKind: 'demo', amountCents: 15000,
  }, ON)).body as any;
  assert.equal(team.addon.kind, 'team');
  assert.equal(team.addon.teamKind, 'demo');
  assert.equal(team.addon.oneTime, true);
  assert.equal(team.charged, false);

  const extra = (await createAddon(mock.pool, admin(), {
    locationId: WAUNAKEE, name: 'Sparring gear plan', kind: 'membership', amountCents: 2500, oneTime: false,
  }, ON)).body as any;
  assert.equal(extra.addon.kind, 'membership');
  assert.equal(extra.addon.teamKind, null);
  assert.equal(extra.addon.oneTime, false);
  assert.equal(mock.addons.length, 3);
});

test('createAddon: a team add-on cannot be recurring, and needs a valid team kind', async () => {
  const mock = makeMock(seed());
  await assert.rejects(
    () => createAddon(mock.pool, admin(), { locationId: WAUNAKEE, name: 'x', kind: 'team', teamKind: 'fight', amountCents: 1, oneTime: false }, ON),
    (e: any) => e instanceof CrmError && e.code === 'bad_one_time',
  );
  await assert.rejects(
    () => createAddon(mock.pool, admin(), { locationId: WAUNAKEE, name: 'x', kind: 'team', teamKind: 'wrestling', amountCents: 1 }, ON),
    (e: any) => e instanceof CrmError && e.code === 'bad_team_kind',
  );
});

test('updateAddon edits price; setAddonActive / DELETE deactivates (reversible)', async () => {
  const mock = makeMock(seed());
  const upd = (await updateAddon(mock.pool, admin(), ADDON_TEAM, { amountCents: 22500 }, ON)).body as any;
  assert.equal(upd.addon.amountCents, 22500);
  assert.equal(mock.addons.find(a => a.id === ADDON_TEAM)!.amount_cents, 22500);

  const off = (await setAddonActive(mock.pool, admin(), ADDON_TEAM, false, ON)).body as any;
  assert.equal(off.addon.active, false);
});

// ===========================================================================
// Route wiring
// ===========================================================================

test('handlePlanCatalog: GET lists plans for staff; POST creates for admin while ON', async () => {
  const mock = makeMock(seed());
  const list = await handlePlanCatalog({
    method: 'GET', parts: ['v1', 'plan-catalog', 'plans'], search: new URLSearchParams(),
    actor: staff(), body: {}, pool: mock.pool, env: ON,
  });
  assert.equal(list.status, 200);
  assert.equal((list.body as any).plans.length, 2);

  const created = await handlePlanCatalog({
    method: 'POST', parts: ['v1', 'plan-catalog', 'plans'], search: new URLSearchParams(),
    actor: admin(), body: { locationId: WAUNAKEE, program: 'tigers', frequency: '2x_week', amountCents: 14900, name: 'Tigers 2x' },
    pool: mock.pool, env: ON,
  });
  assert.equal(created.status, 201);
  assert.equal(mock.plans.length, 4);
});

test('handlePlanCatalog: a PATCH of only { active } toggles activation', async () => {
  const mock = makeMock(seed());
  const res = await handlePlanCatalog({
    method: 'PATCH', parts: ['v1', 'plan-catalog', 'plans', PLAN_TKD], search: new URLSearchParams(),
    actor: admin(), body: { active: false }, pool: mock.pool, env: ON,
  });
  assert.equal(res.status, 200);
  assert.equal((res.body as any).plan.active, false);
});

test('handlePlanCatalog: a null actor is rejected', async () => {
  const mock = makeMock(seed());
  await assert.rejects(
    () => handlePlanCatalog({
      method: 'GET', parts: ['v1', 'plan-catalog', 'plans'], search: new URLSearchParams(),
      actor: null, body: {}, pool: mock.pool, env: ON,
    }),
    (e: any) => e instanceof CrmError && e.status === 401,
  );
});

// ===========================================================================
// conversion-enroll still reads the extended schema
// ===========================================================================

test('conversion-enroll listPlans still resolves against the extended plans schema', async () => {
  // The same plans rows now carry the catalog columns; conversion-enroll selects
  // only the subset it needs and must keep working.
  const mock = makeMock({
    plans: [
      { id: PLAN_TKD, location_id: WAUNAKEE, name: 'Taekwondo 2x/week', program: 'taekwondo', amount_cents: 16900, interval: 'every_4_weeks', active: true, membership_frequency: '2x_week', tier: null, billing_term: 'monthly', prepaid_amount_cents: null },
      { id: ADDON_TEAM, location_id: WAUNAKEE, name: 'Competition Team (Season)', program: 'taekwondo', amount_cents: 20000, interval: 'prepaid_term', active: true, membership_frequency: null, tier: null, billing_term: null, prepaid_amount_cents: null },
    ],
  });
  const body = (await enrollListPlans(mock.pool, { locationId: WAUNAKEE })).body as any;
  assert.equal(body.plans.length, 1);
  assert.equal(body.teamAddons.length, 1);
  assert.equal(body.plans[0].planId, PLAN_TKD);
  assert.equal(body.teamAddons[0].planId, ADDON_TEAM);
});
