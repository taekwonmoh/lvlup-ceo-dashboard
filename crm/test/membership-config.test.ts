/**
 * Membership configuration -> GymDesk parity (membership-config).
 * DB-free and network-free (an injected in-memory pg mock that mutates its rows).
 *
 * The owner configures a membership on GymDesk's two panels, and the CRM's plan
 * editor must match them field-for-field. This proves plan-catalog persists and
 * validates the full config, reusing (not forking) the plan-catalog / 066 model:
 *
 *   PANEL 1 "Access To Training": attendance (N per week/month), membership
 *     capacity, session roll-over, and a PROGRAMS access set (each all-sessions
 *     or specific rosters).
 *   PANEL 2 "Pricing": TYPE (recurring / one_time / per_session / trial), cost +
 *     "Every N Week(s)/Month(s)" + max payments, start-on-first-check-in, sign-up
 *     + late fees, and 2nd/3rd/4th+ family discounts.
 *
 * Proves:
 *   - createPlan / updatePlan accept and persist every panel-1 + panel-2 field,
 *     plus the program-access set and the family-discount tiers.
 *   - validation: pricing_type, attendance (a count needs a period; a cadence is
 *     only for a recurring plan), the program-access set (unknown / duplicate),
 *     and the family-discount tiers (ordinal / kind / percent range).
 *   - WRITES are admin-only and gated: a non-admin is 403 even with the flag ON,
 *     and with PLAN_CATALOG_WRITE_ENABLED off every write persists NOTHING.
 *   - NOTHING charges: no charge / gateway / sync SQL is ever issued.
 *   - conversion-enroll still resolves the richer plan (its reads keep working).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createPlan,
  listPlans,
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
    /authorize|gateway|refundtransaction|intuit|createtransactionrequest|\bcharge\b|into invoices|into charges|submitcharge/i.test(s));
}

function brandOf(loc: string): string {
  return String(loc).startsWith('goninja') ? 'goninja' : 'lvlup';
}

function makeMock(seed: { plans?: Row[] } = {}) {
  const plans: Row[] = (seed.plans ?? []).map(r => ({ ...r }));
  const programAccess: Row[] = [];
  const familyDiscounts: Row[] = [];
  const seenSql: string[] = [];
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');

  const CFG_COLS = [
    'id', 'location_id', 'name', 'program', 'amount_cents', 'interval', 'active',
    'membership_frequency', 'tier', 'billing_term', 'prepaid_amount_cents',
    'sessions_per_period', 'attendance_period', 'session_rollover', 'membership_capacity',
    'pricing_type', 'billing_interval', 'billing_period', 'max_payments',
    'start_on_first_checkin', 'signup_fee_cents', 'late_fee_cents', 'late_fee_days',
  ];
  const planCols = (p: Row) => {
    const out: Row = {};
    for (const c of CFG_COLS) {
      if (c === 'session_rollover' || c === 'start_on_first_checkin') out[c] = p[c] ?? false;
      else if (c === 'signup_fee_cents' || c === 'late_fee_cents' || c === 'late_fee_days') out[c] = p[c] ?? 0;
      else out[c] = p[c] ?? null;
    }
    return out;
  };

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };

    // listPlans (catalog read — selects the config columns + brand).
    if (q.includes('from plans p') && q.includes('p.sessions_per_period')) {
      const [brand, loc, scope, activeOnly] = params as [string | null, string | null, string[] | null, boolean];
      let rows = plans.slice();
      if (brand) rows = rows.filter(p => brandOf(p.location_id) === brand);
      if (loc) rows = rows.filter(p => p.location_id === loc);
      if (scope) rows = rows.filter(p => scope.includes(p.location_id));
      if (activeOnly) rows = rows.filter(p => p.active !== false);
      return { rows: rows.map(p => ({ ...planCols(p), brand: brandOf(p.location_id) })), rowCount: rows.length };
    }
    // conversion-enroll listPlans (p.active = true, no catalog cols).
    if (q.includes('from plans p') && q.includes('join locations l') && q.includes('p.active = true') && !q.includes('p.sessions_per_period')) {
      const [brand, loc] = params as [string | null, string | null];
      let rows = plans.filter(p => p.active !== false);
      if (brand) rows = rows.filter(p => brandOf(p.location_id) === brand);
      if (loc) rows = rows.filter(p => p.location_id === loc);
      return { rows: rows.map(p => ({ ...p, brand: brandOf(p.location_id) })), rowCount: rows.length };
    }
    // loadPlan.
    if (q.startsWith('select') && q.includes('from plans where id = $1')) {
      const p = plans.find(x => x.id === params[0]);
      return { rows: p ? [planCols(p)] : [], rowCount: p ? 1 : 0 };
    }
    // createPlan.
    if (q.startsWith('insert into plans')) {
      const id = uuid();
      const row: Row = {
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
    // updatePlan.
    if (q.startsWith('update plans') && !q.startsWith('update plans set active = $2')) {
      const p = plans.find(x => x.id === params[0])!;
      p.name = params[1]; p.amount_cents = params[2]; p.membership_frequency = params[3];
      p.tier = params[4]; p.billing_term = params[5]; p.prepaid_amount_cents = params[6]; p.active = params[7];
      p.sessions_per_period = params[8]; p.attendance_period = params[9]; p.session_rollover = params[10];
      p.membership_capacity = params[11]; p.pricing_type = params[12]; p.billing_interval = params[13];
      p.billing_period = params[14]; p.max_payments = params[15]; p.start_on_first_checkin = params[16];
      p.signup_fee_cents = params[17]; p.late_fee_cents = params[18]; p.late_fee_days = params[19];
      return { rows: [planCols(p)], rowCount: 1 };
    }
    // Child sets: plan_program_access.
    if (q.startsWith('select plan_id, program, all_sessions from plan_program_access')) {
      const idset = params[0] as string[];
      const rows = programAccess.filter(a => idset.includes(a.plan_id));
      return { rows: rows.map(a => ({ ...a })), rowCount: rows.length };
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
    // Child sets: plan_family_discounts.
    if (q.includes('from plan_family_discounts') && q.includes('plan_id, ordinal')) {
      const idset = params[0] as string[];
      const rows = familyDiscounts.filter(f => idset.includes(f.plan_id));
      return { rows: rows.map(f => ({ ...f })), rowCount: rows.length };
    }
    if (q.includes('from plan_family_discounts') && q.startsWith('select ordinal, discount_kind')) {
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

    throw new Error('unexpected sql: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, plans, programAccess, familyDiscounts, seenSql };
}

function admin(locs = [WAUNAKEE, GONINJA]): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function staff(locs = [WAUNAKEE]): Actor {
  return { role: 'staff', email: 'lead@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

const PLAN_TKD = '00000000-0000-4000-9000-0000000000a1';

function seed() {
  return {
    plans: [
      { id: PLAN_TKD, location_id: WAUNAKEE, name: 'Taekwondo 2x/week', program: 'taekwondo', amount_cents: 16900, interval: 'monthly', active: true, membership_frequency: '2x_week', tier: null, billing_term: 'monthly', prepaid_amount_cents: null },
    ],
  };
}

/** The whole GymDesk config, both panels, for a create. */
function fullConfig() {
  return {
    locationId: WAUNAKEE,
    program: 'taekwondo',
    frequency: '2x_week',
    name: 'Taekwondo Standard',
    amountCents: 16900,
    // Panel 1 — Access To Training
    sessionsPerPeriod: 2,
    attendancePeriod: 'week',
    sessionRollover: true,
    membershipCapacity: 120,
    programAccess: [
      { program: 'taekwondo', allSessions: true },
      { program: 'competition_team', allSessions: false },
      { program: 'events_camps', allSessions: true },
    ],
    // Panel 2 — Pricing
    pricingType: 'recurring',
    billingInterval: 1,
    billingPeriod: 'month',
    maxPayments: 12,
    startOnFirstCheckin: true,
    signupFeeCents: 5000,
    lateFeeCents: 2500,
    lateFeeDays: 10,
    familyDiscounts: [
      { ordinal: 2, kind: 'percent', percentOff: 10 },
      { ordinal: 3, kind: 'percent', percentOff: 20 },
      { ordinal: 4, kind: 'amount', amountOffCents: 5000 },
    ],
  };
}

// ===========================================================================
// createPlan — the full two-panel config maps every field.
// ===========================================================================

test('createPlan persists the full Access-To-Training + Pricing config', async () => {
  const m = makeMock();
  const res = await createPlan(m.pool, admin(), fullConfig(), ON);
  assert.equal(res.status, 201);
  const plan: any = (res.body as any).plan;

  // Panel 1 — attendance, capacity, roll-over.
  assert.deepEqual(plan.attendance, { sessionsPerPeriod: 2, period: 'week', unlimited: false });
  assert.equal(plan.sessionRollover, true);
  assert.equal(plan.membershipCapacity, 120);
  // Panel 1 — program access set (with per-program all-sessions toggle).
  assert.equal(plan.programAccess.length, 3);
  const tkd = plan.programAccess.find((p: any) => p.program === 'taekwondo');
  assert.equal(tkd.allSessions, true);
  assert.equal(tkd.programLabel, 'Taekwondo');
  const comp = plan.programAccess.find((p: any) => p.program === 'competition_team');
  assert.equal(comp.allSessions, false);
  assert.equal(comp.programLabel, 'Competition Team');

  // Panel 2 — pricing + fees.
  assert.equal(plan.pricingType, 'recurring');
  assert.equal(plan.billingInterval, 1);
  assert.equal(plan.billingPeriod, 'month');
  assert.equal(plan.maxPayments, 12);
  assert.equal(plan.startOnFirstCheckin, true);
  assert.equal(plan.signupFeeCents, 5000);
  assert.equal(plan.lateFeeCents, 2500);
  assert.equal(plan.lateFeeDays, 10);
  // Panel 2 — 2nd/3rd/4th+ family discounts.
  assert.equal(plan.familyDiscounts.length, 3);
  assert.deepEqual(plan.familyDiscounts[0], { ordinal: 2, kind: 'percent', percentOff: 10, amountOffCents: null });
  assert.deepEqual(plan.familyDiscounts[2], { ordinal: 4, kind: 'amount', percentOff: null, amountOffCents: 5000 });

  // It was actually written to the child tables.
  assert.equal(m.programAccess.length, 3);
  assert.equal(m.familyDiscounts.length, 3);
  // Nothing charged.
  assert.equal((res.body as any).charged, false);
  assert.equal(chargeOrGatewayMarkers(m.seenSql), false);
});

test('createPlan: no session count means unlimited attendance', async () => {
  const m = makeMock();
  const res = await createPlan(m.pool, admin(), {
    locationId: WAUNAKEE, program: 'taekwondo', frequency: 'unlimited', name: 'TKD Unlimited', amountCents: 22900,
    pricingType: 'recurring', billingInterval: 1, billingPeriod: 'month',
  }, ON);
  assert.equal(res.status, 201);
  const plan: any = (res.body as any).plan;
  assert.deepEqual(plan.attendance, { sessionsPerPeriod: null, period: null, unlimited: true });
  assert.equal(plan.membershipCapacity, null); // unlimited capacity
  assert.deepEqual(plan.programAccess, []);
  assert.deepEqual(plan.familyDiscounts, []);
});

test('createPlan: a one-time pricing type carries no recurring cadence', async () => {
  const m = makeMock();
  const res = await createPlan(m.pool, admin(), {
    locationId: WAUNAKEE, program: 'taekwondo', frequency: '2x_week', name: 'Intro One-Time', amountCents: 9900,
    pricingType: 'one_time',
  }, ON);
  assert.equal(res.status, 201);
  const plan: any = (res.body as any).plan;
  assert.equal(plan.pricingType, 'one_time');
  assert.equal(plan.billingInterval, null);
  assert.equal(plan.billingPeriod, null);
  assert.equal(plan.maxPayments, null);
});

// ===========================================================================
// Validation.
// ===========================================================================

async function rejects(fn: () => Promise<unknown>, code: string) {
  await assert.rejects(fn, (err: unknown) => err instanceof CrmError && err.code === code, 'expected ' + code);
}

test('createPlan rejects a bad pricing type', async () => {
  const m = makeMock();
  await rejects(() => createPlan(m.pool, admin(), { ...fullConfig(), pricingType: 'layaway' }, ON), 'bad_pricing_type');
});

test('createPlan rejects a session count with no period', async () => {
  const m = makeMock();
  await rejects(() => createPlan(m.pool, admin(), { ...fullConfig(), sessionsPerPeriod: 3, attendancePeriod: '' }, ON), 'bad_attendance');
});

test('createPlan rejects a billing cadence on a non-recurring type', async () => {
  const m = makeMock();
  await rejects(() => createPlan(m.pool, admin(), {
    locationId: WAUNAKEE, program: 'taekwondo', frequency: '2x_week', name: 'Trial', amountCents: 0,
    pricingType: 'trial', billingPeriod: 'week',
  }, ON), 'bad_billing_period');
});

test('createPlan rejects an unknown or duplicate program in the access set', async () => {
  const m = makeMock();
  await rejects(() => createPlan(m.pool, admin(), { ...fullConfig(), programAccess: [{ program: 'yoga' }] }, ON), 'bad_program_access');
  await rejects(() => createPlan(m.pool, admin(), { ...fullConfig(), programAccess: [{ program: 'tigers' }, { program: 'tigers' }] }, ON), 'bad_program_access');
});

test('createPlan rejects a bad family-discount tier', async () => {
  const m = makeMock();
  // ordinal out of range
  await rejects(() => createPlan(m.pool, admin(), { ...fullConfig(), familyDiscounts: [{ ordinal: 5, kind: 'percent', percentOff: 10 }] }, ON), 'bad_family_discount');
  // percent out of 0..100
  await rejects(() => createPlan(m.pool, admin(), { ...fullConfig(), familyDiscounts: [{ ordinal: 2, kind: 'percent', percentOff: 150 }] }, ON), 'bad_family_discount');
  // bad kind
  await rejects(() => createPlan(m.pool, admin(), { ...fullConfig(), familyDiscounts: [{ ordinal: 2, kind: 'free' }] }, ON), 'bad_family_discount');
  // duplicate ordinal
  await rejects(() => createPlan(m.pool, admin(), { ...fullConfig(), familyDiscounts: [{ ordinal: 2, kind: 'percent', percentOff: 10 }, { ordinal: 2, kind: 'percent', percentOff: 20 }] }, ON), 'bad_family_discount');
});

// ===========================================================================
// updatePlan — merges the config and replaces / keeps the child sets.
// ===========================================================================

test('updatePlan edits config fields and replaces the child sets', async () => {
  const m = makeMock(seed());
  // First give the plan some access + discounts.
  await updatePlan(m.pool, admin(), PLAN_TKD, {
    sessionsPerPeriod: 2, attendancePeriod: 'week',
    programAccess: [{ program: 'taekwondo', allSessions: true }],
    familyDiscounts: [{ ordinal: 2, kind: 'percent', percentOff: 10 }],
  }, ON);
  assert.equal(m.programAccess.length, 1);
  assert.equal(m.familyDiscounts.length, 1);

  // Now change capacity + the access set.
  const res = await updatePlan(m.pool, admin(), PLAN_TKD, {
    membershipCapacity: 50,
    programAccess: [{ program: 'tigers', allSessions: true }, { program: 'events_camps', allSessions: false }],
  }, ON);
  const plan: any = (res.body as any).plan;
  assert.equal(plan.membershipCapacity, 50);
  // access replaced
  assert.equal(plan.programAccess.length, 2);
  assert.equal(m.programAccess.length, 2);
  // discounts NOT supplied in the second patch -> kept
  assert.equal(plan.familyDiscounts.length, 1);
  assert.equal(m.familyDiscounts.length, 1);
  assert.equal((res.body as any).charged, false);
});

test('updatePlan keeps attendance + pricing when the patch omits them', async () => {
  const m = makeMock(seed());
  await updatePlan(m.pool, admin(), PLAN_TKD, {
    sessionsPerPeriod: 3, attendancePeriod: 'month', pricingType: 'recurring', billingInterval: 4, billingPeriod: 'week',
    signupFeeCents: 1000,
  }, ON);
  // A later patch that only changes the name must not wipe the config.
  const res = await updatePlan(m.pool, admin(), PLAN_TKD, { name: 'Renamed' }, ON);
  const plan: any = (res.body as any).plan;
  assert.equal(plan.name, 'Renamed');
  assert.deepEqual(plan.attendance, { sessionsPerPeriod: 3, period: 'month', unlimited: false });
  assert.equal(plan.billingInterval, 4);
  assert.equal(plan.billingPeriod, 'week');
  assert.equal(plan.signupFeeCents, 1000);
});

// ===========================================================================
// Admin-only + gated — writes nothing when off; nothing charges.
// ===========================================================================

test('a non-admin cannot configure a membership even with the flag ON', async () => {
  const m = makeMock(seed());
  await rejects(() => createPlan(m.pool, staff(), fullConfig(), ON), 'forbidden');
  await rejects(() => updatePlan(m.pool, staff(), PLAN_TKD, { membershipCapacity: 10 }, ON), 'forbidden');
  // No write happened.
  assert.equal(m.programAccess.length, 0);
  assert.equal(m.familyDiscounts.length, 0);
});

test('with the write flag OFF, configuring a membership persists nothing', async () => {
  const m = makeMock(seed());
  const create = await createPlan(m.pool, admin(), fullConfig(), OFF);
  assert.equal(create.status, 503);
  const update = await updatePlan(m.pool, admin(), PLAN_TKD, { membershipCapacity: 10, programAccess: [{ program: 'tigers' }] }, OFF);
  assert.equal(update.status, 503);
  // Nothing written: no plan added, no child rows, no charge SQL.
  assert.equal(m.plans.length, 1);
  assert.equal(m.programAccess.length, 0);
  assert.equal(m.familyDiscounts.length, 0);
  assert.equal(chargeOrGatewayMarkers(m.seenSql), false);
});

// ===========================================================================
// Reads — listPlans surfaces the config; conversion-enroll still resolves.
// ===========================================================================

test('listPlans returns the config and child sets; conversion-enroll still resolves the plan', async () => {
  const m = makeMock();
  await createPlan(m.pool, admin(), fullConfig(), ON);

  const listed = await listPlans(m.pool, admin(), { locationId: WAUNAKEE });
  assert.equal(listed.status, 200);
  const plans: any[] = (listed.body as any).plans;
  assert.equal(plans.length, 1);
  assert.equal(plans[0].attendance.sessionsPerPeriod, 2);
  assert.equal(plans[0].programAccess.length, 3);
  assert.equal(plans[0].familyDiscounts.length, 3);

  // conversion-enroll's reader resolves the same (extended) plan row without error.
  const enroll = await enrollListPlans(m.pool, { locationId: WAUNAKEE });
  assert.equal(enroll.status, 200);
  assert.equal((enroll.body as any).plans.length, 1);
  assert.equal((enroll.body as any).plans[0].program, 'taekwondo');
  // Still no charge from any read.
  assert.equal(chargeOrGatewayMarkers(m.seenSql), false);
});
