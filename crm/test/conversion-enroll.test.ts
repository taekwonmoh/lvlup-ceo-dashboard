/**
 * Trial conversion -> plan selection + billing setup (conversion-enroll).
 * DB-free and network-free (an injected in-memory pg mock that mutates its rows).
 *
 * Proves:
 *   - listPlans returns the program+tier tuition plans (one rate each) and the
 *     one-time per-season team add-ons, brand/location scoped. READ-ONLY, no flag.
 *   - convert-with-plan while CONVERSION_BILLING_ENABLED is OFF creates the member,
 *     attaches the plan, and records the billing INTENT ('recorded', no scheduled
 *     draft) but CHARGES NOTHING and reaches NO live gateway: no charge/gateway SQL
 *     is issued, the shared charge gate is closed (chargeGateBlocked / attemptCharge
 *     throws), and the response says charged:false, liveGateway:false.
 *   - a self-serve caller can only enroll their OWN lead (email scope enforced).
 *   - the staff-assisted path works for staff/admin and is location scoped.
 *   - a guardian/null actor is rejected on the staff path.
 *   - flag ON schedules the intent ('active') but still never charges.
 *   - the existing plain convertTrial still behaves unchanged (member created, no
 *     billing, charged:false).
 *   - a card / phone payload is rejected, and a live gateway is refused outright.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chargeGateBlocked,
  conversionBillingEnabled,
  convertWithPlan,
  handleConversionEnroll,
  isConversionEnrollPath,
  listPlans,
} from '../src/conversion-enroll.ts';
import { convertTrial } from '../src/members-pipeline.ts';
import { attemptCharge } from '../src/charge-gate.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const OFF = { CONVERSION_BILLING_ENABLED: '0' };
const ON = { CONVERSION_BILLING_ENABLED: '1' };

type Row = Record<string, any>;

/** Any marker that would mean a charge, a gateway call, or a sync — never allowed. */
function chargeOrGatewayMarkers(seenSql: string[]): boolean {
  return seenSql.some(s =>
    /authorize|gateway|refundtransaction|intuit|createtransactionrequest|\bcharge\b|into invoices|into charges/i.test(s));
}

const WAUNAKEE = 'waunakee';
const GONINJA = 'goninjaW';

function makeMock(seed: { leads?: Row[]; plans?: Row[]; enrollments?: Row[] } = {}) {
  const leads: Row[] = (seed.leads ?? []).map(r => ({ ...r }));
  const plans: Row[] = (seed.plans ?? []).map(r => ({ ...r }));
  const enrollments: Row[] = (seed.enrollments ?? []).map(r => ({ ...r }));
  const members: Row[] = [];
  const memberships: Row[] = [];
  const membershipMembers: Row[] = [];
  const families: Row[] = [];
  const guardians: Row[] = [];
  const seenSql: string[] = [];
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const brandOf = (loc: string) => (String(loc).startsWith('goninja') ? 'goninja' : 'lvlup');

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();

    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };

    // --- listPlans: plans join locations, ordered by brand ---
    if (q.includes('from plans p') && q.includes('join locations l') && q.includes('order by l.brand')) {
      const [brand, loc] = params as [string | null, string | null];
      let rows = plans.filter(p => p.active !== false);
      if (brand) rows = rows.filter(p => brandOf(p.location_id) === brand);
      if (loc) rows = rows.filter(p => p.location_id === loc);
      return { rows: rows.map(p => ({ ...p, brand: brandOf(p.location_id) })), rowCount: rows.length };
    }
    // --- loadPlan: single active plan by id ---
    if (q.includes('from plans p') && q.includes('join locations l') && q.includes('where p.id = $1 and p.active = true')) {
      const p = plans.find(x => x.id === params[0] && x.active !== false);
      return { rows: p ? [{ ...p, brand: brandOf(p.location_id) }] : [], rowCount: p ? 1 : 0 };
    }
    // --- loadTeamAddons ---
    if (q.startsWith('select id, interval, location_id from plans')) {
      const [ids, loc] = params as [string[], string];
      const rows = plans.filter(p => ids.includes(p.id) && p.active !== false && p.location_id === loc);
      return { rows: rows.map(p => ({ id: p.id, interval: p.interval, location_id: p.location_id })), rowCount: rows.length };
    }
    // --- loadLead ---
    if (q.includes('from leads where id =')) {
      const row = leads.find(r => r.id === params[0]);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    // --- idempotent enrollment lookup ---
    if (q.includes('from conversion_enrollments where lead_id =')) {
      const row = enrollments.find(r => r.lead_id === params[0]);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    // --- member creation (shared insertConvertedMember SQL) ---
    // --- household match and student match (enroll-household.ts) ---
    if (q.startsWith('select pg_advisory_xact_lock') || q.startsWith('update guardians')) return { rows: [], rowCount: 0 };
    if (q.startsWith('select g.id, lower(g.email) = $1 as by_email')) {
      const g = guardians.find(x => x.email === params[0]);
      return { rows: g ? [{ id: g.id, by_email: true, family_id: null }] : [], rowCount: g ? 1 : 0 };
    }
    if (q.startsWith('select m.id, l.name as school')) return { rows: [], rowCount: 0 };
    if (q.includes('from lead_waivers')) return { rows: [], rowCount: 0 };
    if (q.startsWith('select 1 from payment_profiles')) return { rows: [{}], rowCount: 1 };
    if (q.startsWith('insert into guardians')) {
      const id = uuid();
      guardians.push({ id, email: params[0], first_name: params[1], last_name: params[2] });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (q.startsWith('insert into families')) {
      const id = uuid();
      families.push({ id, display_name: params[0] });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (q.startsWith('insert into guardian_families')) {
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('insert into members (')) {
      const id = uuid();
      members.push({ id, family_id: params[0], location_id: params[1], first_name: params[2], last_name: params[3], status: 'active' });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (q.startsWith("update leads set pipeline_status = 'converted'")) {
      const row = leads.find(r => r.id === params[0])!;
      row.pipeline_status = 'converted';
      row.converted_member_id = params[1];
      return { rows: [], rowCount: 1 };
    }
    // --- attach plan: membership + link ---
    if (q.startsWith('insert into memberships')) {
      const id = uuid();
      memberships.push({
        id, family_id: params[0], location_id: params[1], plan_id: params[2],
        started_on: params[3], next_bill_on: params[4], payment_method_on_file: params[5], status: 'active',
      });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (q.startsWith('insert into membership_members')) {
      membershipMembers.push({ membership_id: params[0], member_id: params[1] });
      return { rows: [], rowCount: 1 };
    }
    // --- enrollment record ---
    if (q.startsWith('insert into conversion_enrollments')) {
      const id = uuid();
      enrollments.push({
        id, lead_id: params[0], member_id: params[1], location_id: params[2], plan_id: params[3],
        membership_id: params[4], team_addon_plan_ids: params[5], payment_profile_id: params[6],
        actor_kind: params[7], actor_email: params[8], billing_intent_status: params[9], tuition_amount_cents: params[10],
        membership_frequency: params[11], tier: params[12], billing_term: params[13], payment_method: params[14],
        billing_amount_cents: params[15], prepaid_discount_bps: params[16],
      });
      return { rows: [{ id }], rowCount: 1 };
    }

    // The billing schedule is checked on a real database in billing-schedule-db.test.ts.
    if (q.startsWith('select ms.location_id, p.name as plan_name')) return { rows: [], rowCount: 0 };
    // Family referral links are off here. They have their own files, family-referrals-db.test.ts and family-referrals-enroll-db.test.ts.
    if (/^(savepoint|release savepoint|select pg_advisory_xact_lock_shared|select to_regclass)/.test(q)) return { rows: [], rowCount: 0 };
    // The same-day intro credit is off here. It has its own file, intro-credit-db.test.ts.
    if (q.startsWith('select is_on, amount_cents from intro_credit_settings')) return { rows: [], rowCount: 0 };
    if (/payment_splits|payer_payment_methods/.test(sql)) return { rows: [], rowCount: 0 }; // no split payments here
    // The age rule for Standard 3x reads the plan's name. No plan here is 3x.
    if (sql.includes('/* three-x-age */')) return { rows: [], rowCount: 0 };
    throw new Error('unexpected sql: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, leads, plans, enrollments, members, memberships, membershipMembers, seenSql };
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

const LEAD_ID = '00000000-0000-4000-9000-000000000001';
const OTHER_LEAD_ID = '00000000-0000-4000-9000-000000000002';
const PLAN_TKD = '00000000-0000-4000-9000-0000000000a1';
const PLAN_LEG = '00000000-0000-4000-9000-0000000000a2';
const PLAN_TEAM = '00000000-0000-4000-9000-0000000000a3';
const PLAN_GONINJA = '00000000-0000-4000-9000-0000000000a4';

function seed() {
  return {
    leads: [
      { id: LEAD_ID, location_id: WAUNAKEE, pipeline_status: 'trial_attended', first_name: 'Kid', last_name: 'Smith', child_name: 'Kid Smith', guardian_name: 'Pat Smith', email: 'pat@example.com', converted_member_id: null },
      { id: OTHER_LEAD_ID, location_id: WAUNAKEE, pipeline_status: 'trial_booked', first_name: 'Sam', last_name: 'Jones', child_name: 'Sam Jones', guardian_name: 'Lee Jones', email: 'lee@example.com', converted_member_id: null },
    ],
    plans: [
      { id: PLAN_TKD, location_id: WAUNAKEE, name: 'Taekwondo', program: 'taekwondo', amount_cents: 16900, interval: 'every_4_weeks', active: true, listed: true },
      { id: PLAN_LEG, location_id: WAUNAKEE, name: 'Taekwondo — Legacy', program: 'leadership', amount_cents: 24900, interval: 'monthly', active: true, listed: true },
      { id: PLAN_TEAM, location_id: WAUNAKEE, name: 'Competition Team (Season)', program: 'taekwondo', amount_cents: 20000, interval: 'prepaid_term', active: true, listed: true },
      { id: PLAN_GONINJA, location_id: GONINJA, name: 'Go Ninja Monthly', program: 'goninja', amount_cents: 12900, interval: 'monthly', active: true, listed: true },
    ],
  };
}

// ===========================================================================
// isConversionEnrollPath
// ===========================================================================

test('isConversionEnrollPath matches the three enroll routes only', () => {
  assert.equal(isConversionEnrollPath('GET', ['v1', 'enroll', 'plans']), true);
  assert.equal(isConversionEnrollPath('POST', ['v1', 'enroll', 'convert']), true);
  assert.equal(isConversionEnrollPath('POST', ['v1', 'members', 'pipeline', 'convert-with-plan']), true);
  // not these
  assert.equal(isConversionEnrollPath('POST', ['v1', 'enroll', 'plans']), false);
  assert.equal(isConversionEnrollPath('GET', ['v1', 'enroll', 'convert']), false);
  assert.equal(isConversionEnrollPath('POST', ['v1', 'members', 'pipeline', 'convert']), false);
  assert.equal(isConversionEnrollPath('GET', ['v1', 'members', 'pipeline', 'convert-with-plan']), false);
  assert.equal(isConversionEnrollPath('GET', ['v1', 'members']), false);
});

// ===========================================================================
// listPlans — program+tier rates (one rate each) + one-time team add-ons
// ===========================================================================

test('listPlans: recurring tuition plans (one rate) + one-time team add-ons', async () => {
  const mock = makeMock(seed());
  const res = await listPlans(mock.pool, { locationId: WAUNAKEE });
  assert.equal(res.status, 200);
  const body = res.body as any;
  assert.equal(body.oneRatePerStudent, true);
  assert.equal(body.readOnly, true);
  assert.equal(body.live, false);
  // One recurring tuition plan to sign up for, one one-time team add-on. Legacy is an upgrade, so it is not on this list.
  assert.equal(body.plans.length, 1);
  assert.equal(body.teamAddons.length, 1);
  assert.equal(body.plans.find((p: any) => p.planId === PLAN_LEG), undefined);
  // The list for Change membership is the one that has it, and it says so.
  const change = (await listPlans(mock.pool, { locationId: WAUNAKEE, forChange: true })).body as any;
  assert.equal(change.plans.length, 2);
  const legacy = change.plans.find((p: any) => p.planId === PLAN_LEG);
  assert.equal(legacy.tier, 'Legacy');
  assert.equal(legacy.amountCents, 24900);
  assert.equal(legacy.upgradeOnly, true);
  // A family never gets it, whatever they ask for.
  const family = (await listPlans(mock.pool, { locationId: WAUNAKEE, forChange: true, publicOnly: true })).body as any;
  assert.equal(family.plans.find((p: any) => p.planId === PLAN_LEG), undefined);
  const tkd = body.plans.find((p: any) => p.planId === PLAN_TKD);
  assert.equal(tkd.tier, null);
  assert.equal(tkd.programLabel, 'Taekwondo');
  assert.equal(body.teamAddons[0].planId, PLAN_TEAM);
  assert.equal(body.teamAddons[0].interval, 'prepaid_term');
});

test('listPlans: brand filter narrows to Go Ninja', async () => {
  const mock = makeMock(seed());
  const res = await listPlans(mock.pool, { brand: 'goninja' });
  const body = res.body as any;
  assert.equal(body.plans.length, 1);
  assert.equal(body.plans[0].planId, PLAN_GONINJA);
  assert.equal(body.teamAddons.length, 0);
});

test('listPlans: rejects a bad brand and a bad location', async () => {
  const mock = makeMock(seed());
  await assert.rejects(() => listPlans(mock.pool, { brand: 'karate' }), (e: any) => e instanceof CrmError && e.code === 'bad_brand');
  await assert.rejects(() => listPlans(mock.pool, { locationId: 'eastmadison' }), (e: any) => e instanceof CrmError && e.code === 'bad_location');
});

// ===========================================================================
// convertWithPlan — gated OFF: records plan + intent, creates member, NO charge
// ===========================================================================

test('convert-with-plan (staff, flag OFF): member + plan + billing intent, charges nothing', async () => {
  const mock = makeMock(seed());
  const res = await convertWithPlan(mock.pool, OFF, { leadId: LEAD_ID, planId: PLAN_TKD, actor: staff(), mode: 'staff' });
  assert.equal(res.status, 201);
  const body = res.body as any;
  assert.equal(body.charged, false);
  assert.equal(body.liveGateway, false);
  assert.equal(body.billingIntent, 'recorded');
  assert.equal(body.billingEngaged, false);
  assert.equal(body.planId, PLAN_TKD);
  assert.equal(body.tuitionAmountCents, 16900);
  assert.equal(body.mode, 'staff');
  assert.ok(body.memberId && body.membershipId && body.enrollmentId);

  // The member was created and the lead flipped to converted.
  assert.equal(mock.members.length, 1);
  assert.equal(mock.leads.find(l => l.id === LEAD_ID)!.pipeline_status, 'converted');
  // One membership attached, flag OFF ⇒ NO scheduled draft.
  assert.equal(mock.memberships.length, 1);
  assert.equal(mock.memberships[0].next_bill_on, null);
  assert.equal(mock.memberships[0].plan_id, PLAN_TKD);
  // Billing intent recorded, not active.
  assert.equal(mock.enrollments.length, 1);
  assert.equal(mock.enrollments[0].billing_intent_status, 'recorded');
  assert.equal(mock.enrollments[0].actor_kind, 'staff');

  // NO charge/gateway SQL anywhere, and the shared charge gate is closed.
  assert.equal(chargeOrGatewayMarkers(mock.seenSql), false);
  assert.equal(chargeGateBlocked(OFF as any), true);
});

test('the charge gate is unreachable from this flow: attemptCharge throws with default env', async () => {
  // Proves no charge path is reachable — the shared gate refuses before any network.
  await assert.rejects(
    () => attemptCharge(OFF as any, { customerProfileId: '1', paymentProfileId: '1', amountCents: 1 }),
    (e: any) => e instanceof CrmError && e.code === 'charges_disabled',
  );
});

test('convert-with-plan records a supplied payment-profile reference without charging', async () => {
  const mock = makeMock(seed());
  const ref = '00000000-0000-4000-9000-0000000000f1';
  const res = await convertWithPlan(mock.pool, OFF, { leadId: LEAD_ID, planId: PLAN_TKD, paymentProfileRef: ref, actor: staff(), mode: 'staff' });
  assert.equal((res.body as any).charged, false);
  assert.equal(mock.enrollments[0].payment_profile_id, ref);
  assert.equal(mock.memberships[0].payment_method_on_file, true);
  // Still no scheduled draft while gated off, and no charge SQL.
  assert.equal(mock.memberships[0].next_bill_on, null);
  assert.equal(chargeOrGatewayMarkers(mock.seenSql), false);
});

test('convert-with-plan with team add-ons records them as one-time add-ons', async () => {
  const mock = makeMock(seed());
  const res = await convertWithPlan(mock.pool, OFF, { leadId: LEAD_ID, planId: PLAN_TKD, teamAddons: [PLAN_TEAM], actor: staff(), mode: 'staff' });
  assert.deepEqual((res.body as any).teamAddonPlanIds, [PLAN_TEAM]);
  assert.deepEqual(mock.enrollments[0].team_addon_plan_ids, [PLAN_TEAM]);
});

test('team add-ons reject a recurring plan posing as an add-on', async () => {
  const mock = makeMock(seed());
  await assert.rejects(
    () => convertWithPlan(mock.pool, OFF, { leadId: LEAD_ID, planId: PLAN_TKD, teamAddons: [PLAN_LEG], actor: staff(), mode: 'staff' }),
    (e: any) => e instanceof CrmError && e.code === 'bad_addons',
  );
});

// ===========================================================================
// Frequency / access dimension + payment term + payment-method seam
// ===========================================================================

const PLAN_2X = '00000000-0000-4000-9000-0000000000b1';
const PLAN_UNL = '00000000-0000-4000-9000-0000000000b2';
const PLAN_UNL_LEG = '00000000-0000-4000-9000-0000000000b3';

/** Add frequency-variant plans to a mock without changing the base listPlans counts. */
function withFrequencyPlans(mock: ReturnType<typeof makeMock>) {
  mock.plans.push(
    { id: PLAN_2X, location_id: WAUNAKEE, name: 'Taekwondo 2x/week', program: 'taekwondo', amount_cents: 16900, interval: 'every_4_weeks', active: true, listed: true },
    { id: PLAN_UNL, location_id: WAUNAKEE, name: 'Taekwondo Unlimited', program: 'taekwondo', amount_cents: 22900, interval: 'monthly', active: true, listed: true },
    { id: PLAN_UNL_LEG, location_id: WAUNAKEE, name: 'Taekwondo Unlimited — Legacy', program: 'leadership', amount_cents: 29900, interval: 'monthly', active: true, listed: true },
  );
}

test('listPlans surfaces frequency, tier eligibility, prepaid lump, and term options', async () => {
  const mock = makeMock(seed());
  withFrequencyPlans(mock);
  const body = (await listPlans(mock.pool, { locationId: WAUNAKEE })).body as any;

  const twoX = body.plans.find((p: any) => p.planId === PLAN_2X);
  assert.equal(twoX.frequency, '2x_week');
  assert.equal(twoX.tierEligible, true);
  // 12-mo prepaid of a 16900 monthly = round(16900*12*0.85) = 172380, saving 30420.
  assert.equal(twoX.prepaid12moCents, 172380);
  assert.equal(twoX.prepaid12moSavingsCents, 30420);

  const unlimited = body.plans.find((p: any) => p.planId === PLAN_UNL);
  assert.equal(unlimited.frequency, 'unlimited');
  assert.equal(unlimited.tierEligible, false); // Unlimited excludes ADP/Legacy

  // Term + payment-method descriptors are exposed; only authnet is available.
  assert.deepEqual(body.terms.map((t: any) => t.term), ['monthly', 'prepaid_12mo']);
  assert.equal(body.terms.find((t: any) => t.term === 'prepaid_12mo').discountPct, 15);
  assert.equal(body.paymentMethods.find((m: any) => m.method === 'authnet').available, true);
  assert.equal(body.paymentMethods.find((m: any) => m.method === 'klarna').available, false);
});

test('2x/week plan records its frequency; monthly term by default', async () => {
  const mock = makeMock(seed());
  withFrequencyPlans(mock);
  const res = await convertWithPlan(mock.pool, OFF, { leadId: LEAD_ID, planId: PLAN_2X, actor: staff(), mode: 'staff' });
  const body = res.body as any;
  assert.equal(body.frequency, '2x_week');
  assert.equal(body.term, 'monthly');
  assert.equal(body.billingAmountCents, 16900);
  assert.equal(body.prepaidDiscountBps, null);
  assert.equal(mock.enrollments[0].membership_frequency, '2x_week');
  assert.equal(mock.enrollments[0].billing_term, 'monthly');
});

test('prepaid_12mo records a one-time lump (−15%), no recurring draft even when engaged', async () => {
  const mock = makeMock(seed());
  withFrequencyPlans(mock);
  // flag ON so a monthly term WOULD schedule a draft — a prepaid term must not.
  const res = await convertWithPlan(mock.pool, ON, { leadId: LEAD_ID, planId: PLAN_2X, term: 'prepaid_12mo', actor: staff(), mode: 'staff' });
  const body = res.body as any;
  assert.equal(body.term, 'prepaid_12mo');
  assert.equal(body.monthlyRateCents, 16900);
  assert.equal(body.billingAmountCents, 172380);
  assert.equal(body.prepaidDiscountBps, 1500);
  assert.equal(body.charged, false);
  assert.equal(body.liveGateway, false);
  // A prepaid term never schedules a recurring draft.
  assert.equal(mock.memberships[0].next_bill_on, null);
  assert.equal(mock.enrollments[0].billing_term, 'prepaid_12mo');
  assert.equal(mock.enrollments[0].billing_amount_cents, 172380);
  assert.equal(chargeOrGatewayMarkers(mock.seenSql), false);
});

test('nobody is enrolled straight into Legacy: a trial starts on a Standard membership', async () => {
  const mock = makeMock(seed());
  withFrequencyPlans(mock);
  for (const planId of [PLAN_LEG, PLAN_UNL_LEG]) {
    await assert.rejects(
      () => convertWithPlan(mock.pool, OFF, { leadId: LEAD_ID, planId, actor: staff(), mode: 'staff' }),
      (e: any) => e instanceof CrmError && e.code === 'upgrade_only' && e.status === 409
        && /is an upgrade\. Nobody signs up for it directly\. Start a Standard membership\. Then open the student's profile and upgrade them with Change membership\.$/.test(e.message),
    );
  }
  assert.equal(mock.members.length, 0);
  assert.equal(mock.memberships.length, 0);
});

test('Klarna is refused for now (the seam exists, authnet only)', async () => {
  const mock = makeMock(seed());
  withFrequencyPlans(mock);
  await assert.rejects(
    () => convertWithPlan(mock.pool, OFF, { leadId: LEAD_ID, planId: PLAN_2X, term: 'prepaid_12mo', paymentMethod: 'klarna', actor: staff(), mode: 'staff' }),
    (e: any) => e instanceof CrmError && e.code === 'payment_method_unavailable',
  );
});

test('a bad term and a bad payment method are rejected', async () => {
  const mock = makeMock(seed());
  withFrequencyPlans(mock);
  await assert.rejects(
    () => convertWithPlan(mock.pool, OFF, { leadId: LEAD_ID, planId: PLAN_2X, term: 'weekly', actor: staff(), mode: 'staff' }),
    (e: any) => e instanceof CrmError && e.code === 'bad_term',
  );
  await assert.rejects(
    () => convertWithPlan(mock.pool, OFF, { leadId: OTHER_LEAD_ID, planId: PLAN_2X, paymentMethod: 'bitcoin', actor: staff(), mode: 'staff' }),
    (e: any) => e instanceof CrmError && e.code === 'bad_payment_method',
  );
});

// ===========================================================================
// convertWithPlan — flag ON schedules the intent but still never charges
// ===========================================================================

test('convert-with-plan (flag ON): intent active + first draft scheduled, still no charge', async () => {
  const mock = makeMock(seed());
  assert.equal(conversionBillingEnabled(ON), true);
  const res = await convertWithPlan(mock.pool, ON, { leadId: LEAD_ID, planId: PLAN_TKD, actor: staff(), mode: 'staff' });
  const body = res.body as any;
  assert.equal(body.billingIntent, 'active');
  assert.equal(body.billingEngaged, true);
  assert.equal(body.charged, false);
  assert.equal(body.liveGateway, false);
  assert.equal(mock.enrollments[0].billing_intent_status, 'active');
  assert.notEqual(mock.memberships[0].next_bill_on, null);
  // Even with the conversion flag ON, no charge/gateway call is made.
  assert.equal(chargeOrGatewayMarkers(mock.seenSql), false);
});

// ===========================================================================
// Self-serve scope: only your own lead
// ===========================================================================

test('self-serve: a guardian enrolls their OWN lead (email match)', async () => {
  const mock = makeMock(seed());
  const res = await convertWithPlan(mock.pool, OFF, { leadId: LEAD_ID, planId: PLAN_TKD, actor: guardian('pat@example.com'), mode: 'self_serve' });
  assert.equal(res.status, 201);
  assert.equal((res.body as any).mode, 'self_serve');
  assert.equal(mock.enrollments[0].actor_kind, 'self_serve');
  assert.equal(mock.enrollments[0].actor_email, 'pat@example.com');
});

test('self-serve: a guardian CANNOT enroll someone else\'s lead', async () => {
  const mock = makeMock(seed());
  await assert.rejects(
    () => convertWithPlan(mock.pool, OFF, { leadId: LEAD_ID, planId: PLAN_TKD, actor: guardian('stranger@example.com'), mode: 'self_serve' }),
    (e: any) => e instanceof CrmError && e.status === 404,
  );
  assert.equal(mock.members.length, 0);
});

test('staff path rejects a guardian and a null actor', async () => {
  const mock = makeMock(seed());
  await assert.rejects(
    () => convertWithPlan(mock.pool, OFF, { leadId: LEAD_ID, planId: PLAN_TKD, actor: guardian(), mode: 'staff' }),
    (e: any) => e instanceof CrmError && e.status === 403,
  );
  await assert.rejects(
    () => convertWithPlan(mock.pool, OFF, { leadId: LEAD_ID, planId: PLAN_TKD, actor: null, mode: 'staff' }),
    (e: any) => e instanceof CrmError && e.status === 401,
  );
});

test('self-serve path rejects a staff actor (wrong scope for the self-serve route)', async () => {
  const mock = makeMock(seed());
  await assert.rejects(
    () => convertWithPlan(mock.pool, OFF, { leadId: LEAD_ID, planId: PLAN_TKD, actor: staff(), mode: 'self_serve' }),
    (e: any) => e instanceof CrmError && e.status === 403,
  );
});

// ===========================================================================
// Scope + validation + defensive guards
// ===========================================================================

test('staff cannot enroll a lead at a school they do not see', async () => {
  const mock = makeMock(seed());
  // staff scoped to waunakee only; put the lead at goninjaW
  mock.leads.find(l => l.id === LEAD_ID)!.location_id = GONINJA;
  await assert.rejects(
    () => convertWithPlan(mock.pool, OFF, { leadId: LEAD_ID, planId: PLAN_GONINJA, actor: staff([WAUNAKEE]), mode: 'staff' }),
    (e: any) => e instanceof CrmError && e.status === 404,
  );
});

test('a plan for a different school is rejected', async () => {
  const mock = makeMock(seed());
  await assert.rejects(
    () => convertWithPlan(mock.pool, OFF, { leadId: LEAD_ID, planId: PLAN_GONINJA, actor: admin(), mode: 'staff' }),
    (e: any) => e instanceof CrmError && e.code === 'bad_plan',
  );
});

test('a non-trial lead cannot be enrolled', async () => {
  const mock = makeMock(seed());
  mock.leads.find(l => l.id === LEAD_ID)!.pipeline_status = 'new';
  await assert.rejects(
    () => convertWithPlan(mock.pool, OFF, { leadId: LEAD_ID, planId: PLAN_TKD, actor: admin(), mode: 'staff' }),
    (e: any) => e instanceof CrmError && e.code === 'bad_transition',
  );
});

test('a card or phone field in the body is rejected at the route', async () => {
  const mock = makeMock(seed());
  // A field literally named `pan` (a known card field name) is refused.
  await assert.rejects(
    () => handleConversionEnroll({
      method: 'POST', parts: ['v1', 'members', 'pipeline', 'convert-with-plan'], search: new URLSearchParams(),
      actor: staff(), body: { leadId: LEAD_ID, planId: PLAN_TKD, pan: 'nope' }, pool: mock.pool, env: OFF,
    }),
    (e: any) => e instanceof CrmError && e.code === 'card_not_allowed',
  );
  // A phone field is refused too.
  await assert.rejects(
    () => handleConversionEnroll({
      method: 'POST', parts: ['v1', 'enroll', 'convert'], search: new URLSearchParams(),
      actor: guardian('pat@example.com'), body: { leadId: LEAD_ID, planId: PLAN_TKD, phone: '555' }, pool: mock.pool, env: OFF,
    }),
    (e: any) => e instanceof CrmError && e.code === 'phone_not_accepted',
  );
  assert.equal(mock.members.length, 0);
});

test('with live payments on, staff can enroll and a family cannot enroll itself', async () => {
  const live = { ...OFF, AUTHORIZENET_LIVE: '1' } as any;
  await assert.rejects(
    () => convertWithPlan(makeMock(seed()).pool, live, { leadId: LEAD_ID, planId: PLAN_TKD, actor: guardian(), mode: 'self_serve' }),
    (e: any) => e instanceof CrmError && e.code === 'live_disabled',
  );
  const mock = makeMock(seed());
  const res = await convertWithPlan(mock.pool, live, { leadId: LEAD_ID, planId: PLAN_TKD, actor: staff(), mode: 'staff' });
  assert.equal(res.status, 201);
  assert.equal((res.body as any).charged, false);
  assert.equal(mock.members.length, 1);
});

// ===========================================================================
// Idempotency
// ===========================================================================

test('convert-with-plan is idempotent: a second call returns the same enrollment', async () => {
  const mock = makeMock(seed());
  const first = await convertWithPlan(mock.pool, OFF, { leadId: LEAD_ID, planId: PLAN_TKD, actor: staff(), mode: 'staff' });
  const second = await convertWithPlan(mock.pool, OFF, { leadId: LEAD_ID, planId: PLAN_TKD, actor: staff(), mode: 'staff' });
  const b1 = first.body as any;
  const b2 = second.body as any;
  assert.equal(second.status, 200);
  assert.equal(b2.idempotent, true);
  assert.equal(b2.charged, false);
  assert.equal(b2.memberId, b1.memberId);
  assert.equal(b2.enrollmentId, b1.enrollmentId);
  // Still only one member + one membership + one enrollment.
  assert.equal(mock.members.length, 1);
  assert.equal(mock.memberships.length, 1);
  assert.equal(mock.enrollments.length, 1);
});

// ===========================================================================
// Route wiring
// ===========================================================================

test('handleConversionEnroll: GET /v1/enroll/plans lists options for any signed-in actor', async () => {
  const mock = makeMock(seed());
  const res = await handleConversionEnroll({
    method: 'GET',
    parts: ['v1', 'enroll', 'plans'],
    search: new URLSearchParams({ locationId: WAUNAKEE }),
    actor: guardian(),
    body: {},
    pool: mock.pool,
    env: OFF,
  });
  assert.equal(res.status, 200);
  // The Standard plan. Legacy is an upgrade and is never listed for a family, also when the page asks for the Change membership list.
  assert.equal((res.body as any).plans.length, 1);
  const asked = await handleConversionEnroll({
    method: 'GET', parts: ['v1', 'enroll', 'plans'], search: new URLSearchParams({ locationId: WAUNAKEE, for: 'change' }), actor: guardian(), body: {}, pool: mock.pool, env: OFF,
  });
  assert.equal((asked.body as any).plans.length, 1);
  const staffAsked = await handleConversionEnroll({
    method: 'GET', parts: ['v1', 'enroll', 'plans'], search: new URLSearchParams({ locationId: WAUNAKEE, for: 'change' }), actor: staff(), body: {}, pool: mock.pool, env: OFF,
  });
  assert.equal((staffAsked.body as any).plans.length, 2);
});

test('handleConversionEnroll: self-serve route uses self_serve mode', async () => {
  const mock = makeMock(seed());
  const res = await handleConversionEnroll({
    method: 'POST',
    parts: ['v1', 'enroll', 'convert'],
    search: new URLSearchParams(),
    actor: guardian('pat@example.com'),
    body: { leadId: LEAD_ID, planId: PLAN_TKD },
    pool: mock.pool,
    env: OFF,
  });
  assert.equal(res.status, 201);
  assert.equal((res.body as any).mode, 'self_serve');
});

test('handleConversionEnroll: staff route uses staff mode', async () => {
  const mock = makeMock(seed());
  const res = await handleConversionEnroll({
    method: 'POST',
    parts: ['v1', 'members', 'pipeline', 'convert-with-plan'],
    search: new URLSearchParams(),
    actor: staff(),
    body: { leadId: LEAD_ID, planId: PLAN_TKD },
    pool: mock.pool,
    env: OFF,
  });
  assert.equal(res.status, 201);
  assert.equal((res.body as any).mode, 'staff');
});

// ===========================================================================
// The existing plain convertTrial is unchanged
// ===========================================================================

test('plain convertTrial still creates a member with NO billing and charged:false', async () => {
  const leads: Row[] = [
    { id: LEAD_ID, location_id: WAUNAKEE, pipeline_status: 'trial_attended', guardian_name: 'Pat Smith', first_name: 'Kid', last_name: 'Smith', child_name: 'Kid Smith', child_age: '7', email: 'pat@example.com', source: 'form:w', trial_on: null, created_at: '2026-12-01T10:00:00Z', converted_member_id: null },
  ];
  const members: Row[] = [];
  const seenSql: string[] = [];
  let seq = 0;
  const uuid = () => '00000000-0000-4000-7000-' + String(++seq).padStart(12, '0');
  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };
    if (q.includes('from leads where id =')) {
      const row = leads.find(r => r.id === params[0]);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.startsWith('select pg_advisory_xact_lock') || q.startsWith('update guardians')) return { rows: [], rowCount: 0 };
    if (q.startsWith('select g.id, lower(g.email) = $1 as by_email')) return { rows: [], rowCount: 0 };
    if (q.startsWith('select m.id, l.name as school')) return { rows: [], rowCount: 0 };
    if (q.includes('from lead_waivers')) return { rows: [], rowCount: 0 };
    if (q.startsWith('insert into guardians')) return { rows: [{ id: uuid() }], rowCount: 1 };
    if (q.startsWith('insert into families')) return { rows: [{ id: uuid() }], rowCount: 1 };
    if (q.startsWith('insert into guardian_families')) return { rows: [], rowCount: 1 };
    if (q.startsWith('insert into members')) {
      const id = uuid();
      members.push({ id });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (q.startsWith("update leads set pipeline_status = 'converted'")) {
      leads[0].pipeline_status = 'converted';
      leads[0].converted_member_id = params[1];
      return { rows: [], rowCount: 1 };
    }
    // Family referral links are off here. They have their own files, family-referrals-db.test.ts and family-referrals-enroll-db.test.ts.
    if (/^(savepoint|release savepoint|select pg_advisory_xact_lock_shared|select to_regclass)/.test(q)) return { rows: [], rowCount: 0 };
    // The same-day intro credit is off here. It has its own file, intro-credit-db.test.ts.
    if (q.startsWith('select is_on, amount_cents from intro_credit_settings')) return { rows: [], rowCount: 0 };
    if (/payment_splits|payer_payment_methods/.test(sql)) return { rows: [], rowCount: 0 }; // no split payments here
    // The age rule for Standard 3x reads the plan's name. No plan here is 3x.
    if (sql.includes('/* three-x-age */')) return { rows: [], rowCount: 0 };
    throw new Error('unexpected sql: ' + sql);
  };
  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;

  const res = await convertTrial(pool, admin(), { leadId: LEAD_ID }, { MEMBERS_PIPELINE_WRITE_ENABLED: '1' });
  assert.equal(res.status, 201);
  const body = res.body as any;
  assert.equal(body.pipelineStatus, 'converted');
  assert.equal(body.charged, false);
  assert.ok(body.memberId);
  assert.equal(members.length, 1);
  // No membership / enrollment / charge SQL from the plain convert.
  assert.equal(seenSql.some(s => /into memberships|into conversion_enrollments|charge|authorize/i.test(s)), false);
});
