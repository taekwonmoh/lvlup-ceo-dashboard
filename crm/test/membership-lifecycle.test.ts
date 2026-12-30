/**
 * Membership lifecycle — date-ranged FREEZE / PAUSE (auto-resume) + TRANSFER
 * (program / location / plan). DB-free and network-free (an injected in-memory pg
 * mock that mutates its rows).
 *
 * Proves:
 *   - A freeze over a date range writes an 'active' holds row spanning the window,
 *     and the REAL billing draft selection (scheduled-tuition.scheduledTuitionReport,
 *     the engine's own code) then produces NO draft inside the window and resumes
 *     automatically after end_on — i.e. the freeze SUSPENDS billing via the existing
 *     hold model, with no change to the engine.
 *   - Ending a freeze early (resume) flips the hold to 'ended', so the same engine
 *     bills that window again.
 *   - transfer validates the target (canonical location, active plan, a tier
 *     only on the martial-arts programs) and ALLOWS an ADP / Legacy plan that is
 *     also Unlimited, then repoints the membership's plan_id (+ location).
 *   - a start day before today, or one that does not exist, is refused.
 *   - With MEMBERSHIP_LIFECYCLE_ENABLED off, every write is disabled and persists
 *     NOTHING (no holds / freeze / transfer rows, no membership mutation).
 *   - NOTHING charges in any path: no charge / gateway SQL is ever issued and every
 *     response says charged:false.
 *   - Staff/admin scope is enforced (a guardian / null actor is rejected; a staff
 *     member outside the location gets 404).
 *   - A card / phone payload is rejected.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chicagoToday } from '../src/dates.ts';
import {
  cancelFreeze,
  cancelWaitingChange,
  freezeMembership,
  handleMembershipLifecycle,
  isMembershipLifecyclePath,
  lifecycleFor,
  membershipLifecycleEnabled,
  resumeMembership,
  transferMembership,
} from '../src/membership-lifecycle.ts';
import {
  scheduledTuitionReport,
  type TuitionHold,
  type TuitionMembership,
} from '../src/scheduled-tuition.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

/** A change starts today or later. */
const TODAY = chicagoToday();
const OFF = { MEMBERSHIP_LIFECYCLE_ENABLED: '0' };
const ON = { MEMBERSHIP_LIFECYCLE_ENABLED: '1' };

const WAUNAKEE = 'waunakee';
const VERONA = 'verona';

type Row = Record<string, any>;

/** Any marker that would mean a charge, a gateway call, or an invoice — never allowed. */
function chargeOrGatewayMarkers(seenSql: string[]): boolean {
  return seenSql.some(s =>
    /authorize|gateway|refundtransaction|intuit|createtransactionrequest|\bcharge\b|into invoices|into charges|submitcharge/i.test(s));
}

function makeMock(seed: { memberships?: Row[]; plans?: Row[]; holds?: Row[]; freezes?: Row[]; transfers?: Row[] } = {}) {
  const memberships: Row[] = (seed.memberships ?? []).map(r => ({ ...r }));
  const plans: Row[] = (seed.plans ?? []).map(r => ({ ...r }));
  const holds: Row[] = (seed.holds ?? []).map(r => ({ ...r }));
  const freezes: Row[] = (seed.freezes ?? []).map(r => ({ ...r }));
  const transfers: Row[] = (seed.transfers ?? []).map(r => ({ ...r }));
  const seenSql: string[] = [];
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();

    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };

    if (q.startsWith('select ms.location_id, ms.next_bill_on')) {
      const m = memberships.find(x => x.id === params[0])!;
      return { rows: [{ location_id: m.location_id, next_bill_on: null, old_interval: 'monthly', new_interval: 'monthly', plan_name: plans.find(p => p.id === params[1])!.name }], rowCount: 1 };
    }
    if (q.startsWith('update membership_transfers') || q.startsWith('delete from membership_transfers')) return { rows: [], rowCount: 0 };
    // What a change reads before it saves. The real answers are covered in membership-change-db.test.ts.
    if (q.startsWith('/* change-waiting */')) {
      const rows = transfers.filter(t => t.membership_id === params[0] && t.applied_at === null);
      return { rows: rows.map(r => ({ ...r })), rowCount: rows.length };
    }
    if (q.startsWith('/* change-students */') || q.startsWith('/* change-others */') || q.startsWith('/* change-names */')) return { rows: [], rowCount: 0 };
    if (q.startsWith('/* change-lock */')) {
      const m = memberships.find(x => x.id === params[0]);
      return { rows: m ? [{ status: m.status }] : [], rowCount: m ? 1 : 0 };
    }
    if (q.startsWith('/* change-row */')) {
      const rows = transfers.filter(t => t.id === params[0]);
      return { rows: rows.map(r => ({ ...r })), rowCount: rows.length };
    }
    // loadMembership
    if (q.startsWith('select ms.id') && q.includes('from memberships ms') && q.includes('where ms.id = $1')) {
      const m = memberships.find(x => x.id === params[0]);
      if (!m) return { rows: [], rowCount: 0 };
      const plan = plans.find(p => p.id === m.plan_id);
      return { rows: [{ id: m.id, location_id: m.location_id, plan_id: m.plan_id, status: m.status, program: plan ? plan.program : null }], rowCount: 1 };
    }
    // loadTargetPlan
    if (q.includes('from plans p where id = $1 and (active = true')) {
      const p = plans.find(x => x.id === params[0] && x.active !== false);
      return { rows: p ? [{ id: p.id, location_id: p.location_id, name: p.name, program: p.program, amount_cents: p.amount_cents, membership_frequency: p.membership_frequency ?? null, tier: p.tier ?? null, listed: true }] : [], rowCount: p ? 1 : 0 };
    }
    // listFreezeRows
    if (q.includes('from membership_freezes') && q.includes('where membership_id = $1')) {
      const rows = freezes.filter(f => f.membership_id === params[0])
        .sort((a, b) => String(b.start_on).localeCompare(String(a.start_on)));
      return { rows: rows.map(r => ({ ...r })), rowCount: rows.length };
    }
    // listTransferRows
    if (q.includes('from membership_transfers') && q.includes('where membership_id = $1')) {
      const rows = transfers.filter(t => t.membership_id === params[0]);
      return { rows: rows.map(r => ({ ...r })), rowCount: rows.length };
    }
    // insert holds
    if (q.startsWith('insert into holds')) {
      const [membership_id, start_on, end_on, reason, note] = params as any[];
      const row = { id: uuid(), membership_id, start_on, end_on, reason, status: 'active', note };
      holds.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    // insert membership_freezes
    if (q.startsWith('insert into membership_freezes')) {
      const [membership_id, hold_id, start_on, end_on, reason, auto_resume, created_by] = params as any[];
      const row = {
        id: uuid(), membership_id, hold_id, start_on, end_on, reason,
        auto_resume, status: 'active', created_by,
        created_at: new Date('2026-06-01T00:00:00Z'), updated_at: new Date('2026-06-01T00:00:00Z'),
      };
      freezes.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    // update holds (end early)
    if (q.startsWith('update holds set status')) {
      const h = holds.find(x => x.id === params[0]);
      if (h) { h.status = 'ended'; h.end_on = params[1]; }
      return { rows: [], rowCount: h ? 1 : 0 };
    }
    // update membership_freezes (end early)
    if (q.startsWith('update membership_freezes')) {
      const f = freezes.find(x => x.id === params[0]);
      if (f) { f.status = params[1]; f.end_on = params[2]; f.updated_at = new Date(); }
      return { rows: f ? [{ ...f }] : [], rowCount: f ? 1 : 0 };
    }
    // update memberships (transfer)
    if (q.startsWith('update memberships set plan_id')) {
      const m = memberships.find(x => x.id === params[0]);
      if (m) { m.plan_id = params[1]; m.location_id = params[2]; }
      return { rows: [], rowCount: m ? 1 : 0 };
    }
    if (q.startsWith('/* price-held */')) return { rows: [{}], rowCount: plans.some(p => p.id === params[0] && p.amount_cents === params[1]) ? 1 : 0 };
    // insert membership_transfers
    if (q.startsWith('insert into membership_transfers')) {
      const [membership_id, from_program, to_program, from_location_id, to_location_id, from_plan_id, to_plan_id, effective_on, reason, created_by] = params as any[];
      const row = {
        id: uuid(), membership_id, from_program, to_program, from_location_id, to_location_id,
        from_plan_id, to_plan_id, effective_on, reason, created_by, created_at: new Date(),
      };
      transfers.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    // Billing dates are covered on a real database in billing-schedule-db.test.ts.
    if (q.startsWith('update imported_billing_schedules')) return { rows: [], rowCount: 1 };
    if (q.includes('imported_billing_schedules') || q.startsWith('update members ')) return { rows: [], rowCount: 0 };
    if (q.includes('hold-billing') || q.includes('hold-window')) return { rows: [{ n: 0 }], rowCount: 1 };
    // billing-schedule-db.test.ts covers putting the student back to active.
    if (q.startsWith('select 1 from holds where membership_id')) return { rows: [{ '?column?': 1 }], rowCount: 1 };
    if (q.startsWith('insert into audit_log')) return { rows: [], rowCount: 1 };
    if (sql.includes('from school_settings')) return { rows: [], rowCount: 0 };

    // The age rule for Standard 3x reads the plan's name. No plan here is 3x.
    if (sql.includes('/* three-x-age */')) return { rows: [], rowCount: 0 };
    throw new Error('unexpected SQL in membership-lifecycle test: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, seenSql, memberships, plans, holds, freezes, transfers };
}

function admin(): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9e9 };
}
function staffAt(...locs: string[]): Actor {
  return { role: 'staff', email: 'lead@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: false, exp: 9e9 };
}
function guardian(): Actor {
  return { role: 'guardian', email: 'parent@example.com', locationIds: [], familyIds: ['fam1'], memberId: null, canFinance: false, exp: 9e9 };
}

const MEMBERSHIP_ID = '00000000-0000-4000-9000-000000000001';
const PLAN_2X = '00000000-0000-4000-9000-0000000000a1';
const PLAN_2X_TID = '00000000-0000-4000-9000-0000000000a2';
const PLAN_UNLIMITED = '00000000-0000-4000-9000-0000000000a3';
const PLAN_UNLIMITED_TIER = '00000000-0000-4000-9000-0000000000a4';
const PLAN_VERONA = '00000000-0000-4000-9000-0000000000a5';
const PLAN_NINJA_TIER = '00000000-0000-4000-9000-0000000000a6';

function seedOneMembership() {
  return {
    memberships: [{ id: MEMBERSHIP_ID, location_id: WAUNAKEE, plan_id: PLAN_2X, status: 'active' }],
    plans: [
      { id: PLAN_2X, location_id: WAUNAKEE, name: 'Taekwondo 2x/week', program: 'taekwondo', amount_cents: 20900, membership_frequency: '2x_week', tier: null, active: true },
      { id: PLAN_2X_TID, location_id: WAUNAKEE, name: 'Taekwondo ADP', program: 'taekwondo', amount_cents: 29900, membership_frequency: '2x_week', tier: 'adp', active: true },
      { id: PLAN_UNLIMITED, location_id: WAUNAKEE, name: 'Taekwondo Unlimited', program: 'taekwondo', amount_cents: 24900, membership_frequency: 'unlimited', tier: null, active: true },
      // ADP and Legacy are unlimited, so a plan that says both is a real membership.
      { id: PLAN_UNLIMITED_TIER, location_id: WAUNAKEE, name: 'Taekwondo Unlimited Legacy', program: 'taekwondo', amount_cents: 31900, membership_frequency: 'unlimited', tier: 'legacy', active: true },
      { id: PLAN_VERONA, location_id: VERONA, name: 'Taekwondo 2x/week', program: 'taekwondo', amount_cents: 19900, membership_frequency: '2x_week', tier: null, active: true },
    ],
  };
}

// ---------------------------------------------------------------------------
// Flag helpers + path matcher.
// ---------------------------------------------------------------------------

test('flag helper is on only for the exact "1"', () => {
  assert.equal(membershipLifecycleEnabled(ON), true);
  assert.equal(membershipLifecycleEnabled(OFF), false);
  assert.equal(membershipLifecycleEnabled({}), false);
  assert.equal(membershipLifecycleEnabled({ MEMBERSHIP_LIFECYCLE_ENABLED: 'true' }), false);
});

test('path matcher recognizes the lifecycle routes only', () => {
  assert.equal(isMembershipLifecyclePath('POST', ['v1', 'memberships', MEMBERSHIP_ID, 'freeze']), true);
  assert.equal(isMembershipLifecyclePath('POST', ['v1', 'memberships', MEMBERSHIP_ID, 'resume']), true);
  assert.equal(isMembershipLifecyclePath('POST', ['v1', 'memberships', MEMBERSHIP_ID, 'transfer']), true);
  assert.equal(isMembershipLifecyclePath('GET', ['v1', 'memberships', MEMBERSHIP_ID, 'lifecycle']), true);
  assert.equal(isMembershipLifecyclePath('GET', ['v1', 'memberships', MEMBERSHIP_ID, 'freeze']), false);
  assert.equal(isMembershipLifecyclePath('POST', ['v1', 'memberships', MEMBERSHIP_ID, 'lifecycle']), false);
  assert.equal(isMembershipLifecyclePath('POST', ['v1', 'members', MEMBERSHIP_ID, 'freeze']), false);
  // Taking back a change that waits.
  assert.equal(isMembershipLifecyclePath('POST', ['v1', 'memberships', MEMBERSHIP_ID, 'transfer', PLAN_2X, 'cancel']), true);
  assert.equal(isMembershipLifecyclePath('GET', ['v1', 'memberships', MEMBERSHIP_ID, 'transfer', PLAN_2X, 'cancel']), false);
  assert.equal(isMembershipLifecyclePath('POST', ['v1', 'memberships', MEMBERSHIP_ID, 'transfer', PLAN_2X]), false);
});

// ---------------------------------------------------------------------------
// Freeze → the REAL billing engine skips drafts in the window and auto-resumes.
// ---------------------------------------------------------------------------

test('freeze suspends billing for the window via the hold model, and auto-resumes after end_on', async () => {
  const mock = makeMock(seedOneMembership());
  const res = await freezeMembership(mock.pool, ON, {
    actor: admin(),
    membershipId: MEMBERSHIP_ID,
    startOn: '2026-07-01',
    endOn: '2026-07-31',
    reason: 'summer break',
  });
  assert.equal(res.status, 201);
  const body = res.body as any;
  assert.equal(body.charged, false);
  assert.equal(body.billingSuspended, true);
  assert.equal(body.freeze.status, 'active');

  // Exactly one active hold was written, spanning the freeze window.
  assert.equal(mock.holds.length, 1);
  assert.equal(mock.holds[0].status, 'active');
  assert.equal(mock.holds[0].start_on, '2026-07-01');
  assert.equal(mock.holds[0].end_on, '2026-07-31');
  assert.equal(mock.freezes.length, 1);
  assert.equal(mock.freezes[0].hold_id, mock.holds[0].id);

  // Feed the SAME membership + the produced hold to the real billing selection and
  // prove: July (frozen) bills nothing; June / August bill normally (auto-resume).
  const membership: TuitionMembership = {
    id: MEMBERSHIP_ID, locationId: WAUNAKEE, status: 'active',
    anchor: '2026-01-15', cadence: 'monthly', amountCents: 20900, kind: 'tuition',
  };
  const hold: TuitionHold = {
    membershipId: MEMBERSHIP_ID, startOn: mock.holds[0].start_on, endOn: mock.holds[0].end_on, status: mock.holds[0].status,
  };
  const report = scheduledTuitionReport({
    memberships: [membership], holds: [hold], locationId: WAUNAKEE,
    months: 4, asOf: '2026-06-01', fixture: false,
  });
  const months = report.schools[0].months; // Jun, Jul, Aug, Sep
  const byKey = Object.fromEntries(months.map(m => [m.month, m]));
  assert.equal(byKey['2026-06'].chargeCount, 1, 'June bills before the freeze');
  assert.equal(byKey['2026-07'].chargeCount, 0, 'July is frozen — no draft');
  assert.equal(byKey['2026-08'].chargeCount, 1, 'August auto-resumes after end_on');
  assert.equal(byKey['2026-09'].chargeCount, 1, 'September bills normally');
  assert.equal(report.charges, false);
  assert.equal(chargeOrGatewayMarkers(mock.seenSql), false);
});

test('freeze is idempotent for the same active window', async () => {
  const mock = makeMock(seedOneMembership());
  const first = await freezeMembership(mock.pool, ON, { actor: admin(), membershipId: MEMBERSHIP_ID, startOn: '2026-07-01', endOn: '2026-07-31' });
  assert.equal((first.body as any).idempotent, false);
  const again = await freezeMembership(mock.pool, ON, { actor: admin(), membershipId: MEMBERSHIP_ID, startOn: '2026-07-01', endOn: '2026-07-31' });
  assert.equal((again.body as any).idempotent, true);
  assert.equal(mock.holds.length, 1, 'no second hold written');
  assert.equal(mock.freezes.length, 1);
});

test('freeze rejects an inverted date range and a cancelled membership', async () => {
  const mock = makeMock(seedOneMembership());
  await assert.rejects(
    () => freezeMembership(mock.pool, ON, { actor: admin(), membershipId: MEMBERSHIP_ID, startOn: '2026-08-01', endOn: '2026-07-01' }),
    (e: any) => e instanceof CrmError && e.status === 400,
  );
  mock.memberships[0].status = 'cancelled';
  await assert.rejects(
    () => freezeMembership(mock.pool, ON, { actor: admin(), membershipId: MEMBERSHIP_ID, startOn: '2026-07-01', endOn: '2026-07-31' }),
    (e: any) => e instanceof CrmError && e.status === 409,
  );
});

// ---------------------------------------------------------------------------
// Resume / cancel a freeze early → the engine bills the window again.
// ---------------------------------------------------------------------------

test('resuming a freeze early ends the hold so billing resumes in that window', async () => {
  const mock = makeMock(seedOneMembership());
  await freezeMembership(mock.pool, ON, { actor: admin(), membershipId: MEMBERSHIP_ID, startOn: '2026-07-01', endOn: '2026-07-31', reason: 'medical' });
  const res = await resumeMembership(mock.pool, ON, { actor: admin(), membershipId: MEMBERSHIP_ID, endOn: '2026-07-10' });
  assert.equal(res.status, 200);
  const body = res.body as any;
  assert.equal(body.resumed, true);
  assert.equal(body.charged, false);
  assert.equal(mock.freezes[0].status, 'ended');
  assert.equal(mock.holds[0].status, 'ended', 'the backing hold is dropped from the skip set');

  // With the hold 'ended', the real engine no longer skips July.
  const membership: TuitionMembership = {
    id: MEMBERSHIP_ID, locationId: WAUNAKEE, status: 'active',
    anchor: '2026-01-15', cadence: 'monthly', amountCents: 20900, kind: 'tuition',
  };
  const hold: TuitionHold = {
    membershipId: MEMBERSHIP_ID, startOn: mock.holds[0].start_on, endOn: mock.holds[0].end_on, status: mock.holds[0].status,
  };
  const report = scheduledTuitionReport({ memberships: [membership], holds: [hold], locationId: WAUNAKEE, months: 2, asOf: '2026-07-01', fixture: false });
  const byKey = Object.fromEntries(report.schools[0].months.map(m => [m.month, m]));
  assert.equal(byKey['2026-07'].chargeCount, 1, 'July bills again after resume');
});

test('cancelFreeze voids the freeze (status cancelled) and never charges', async () => {
  const mock = makeMock(seedOneMembership());
  await freezeMembership(mock.pool, ON, { actor: admin(), membershipId: MEMBERSHIP_ID, startOn: '2026-07-01', endOn: '2026-07-31' });
  const res = await cancelFreeze(mock.pool, ON, { actor: admin(), membershipId: MEMBERSHIP_ID });
  assert.equal((res.body as any).cancelled, true);
  assert.equal((res.body as any).charged, false);
  assert.equal(mock.freezes[0].status, 'cancelled');
  assert.equal(mock.holds[0].status, 'ended');
});

test('resuming with no active freeze is idempotent', async () => {
  const mock = makeMock(seedOneMembership());
  const res = await resumeMembership(mock.pool, ON, { actor: admin(), membershipId: MEMBERSHIP_ID });
  assert.equal(res.status, 200);
  assert.equal((res.body as any).idempotent, true);
  assert.equal(mock.holds.length, 0);
});

// ---------------------------------------------------------------------------
// Transfer — target validation + effective-dated plan/location repoint.
// ---------------------------------------------------------------------------

test('transfer repoints the plan (rate) + school and records the move, no charge', async () => {
  const mock = makeMock(seedOneMembership());
  const res = await transferMembership(mock.pool, ON, {
    actor: admin(),
    membershipId: MEMBERSHIP_ID,
    toPlanId: PLAN_2X_TID,
    effectiveOn: TODAY,
    reason: 'upgrade to ADP',
  });
  assert.equal(res.status, 200);
  const body = res.body as any;
  assert.equal(body.charged, false);
  assert.equal(body.billingFollowThrough, true);
  assert.equal(body.planId, PLAN_2X_TID);
  assert.equal(body.monthlyRateCents, 29900);
  assert.equal(body.effectiveOn, TODAY);
  // The membership now points at the new plan → the next draft bills the new rate.
  assert.equal(mock.memberships[0].plan_id, PLAN_2X_TID);
  assert.equal(mock.transfers.length, 1);
  assert.equal(mock.transfers[0].from_plan_id, PLAN_2X);
  assert.equal(mock.transfers[0].to_plan_id, PLAN_2X_TID);
  assert.equal(chargeOrGatewayMarkers(mock.seenSql), false);
});

test('transfer to another school moves the location and plan', async () => {
  const mock = makeMock(seedOneMembership());
  const res = await transferMembership(mock.pool, ON, {
    actor: admin(), membershipId: MEMBERSHIP_ID, toLocationId: VERONA, toPlanId: PLAN_VERONA, effectiveOn: TODAY,
  });
  assert.equal(res.status, 200);
  assert.equal((res.body as any).locationId, VERONA);
  assert.equal(mock.memberships[0].location_id, VERONA);
  assert.equal(mock.memberships[0].plan_id, PLAN_VERONA);
});

test('transfer allows an ADP / Legacy plan that is also Unlimited, and still keeps a tier to the martial-arts programs', async () => {
  // ADP and Legacy members train as often as they like, so "Unlimited" on such a plan is right.
  const mock = makeMock(seedOneMembership());
  const res = await transferMembership(mock.pool, ON, { actor: admin(), membershipId: MEMBERSHIP_ID, toPlanId: PLAN_UNLIMITED_TIER, effectiveOn: TODAY });
  assert.equal(res.status, 200);
  assert.equal(mock.memberships[0].plan_id, PLAN_UNLIMITED_TIER);
  assert.equal(mock.transfers.length, 1);

  const seed = seedOneMembership();
  seed.plans.push({ id: PLAN_NINJA_TIER, location_id: WAUNAKEE, name: 'Ninja Legacy', program: 'goninja', amount_cents: 9900, membership_frequency: null as any, tier: 'legacy', active: true });
  const other = makeMock(seed);
  await assert.rejects(
    () => transferMembership(other.pool, ON, { actor: admin(), membershipId: MEMBERSHIP_ID, toPlanId: PLAN_NINJA_TIER, effectiveOn: TODAY }),
    (e: any) => e instanceof CrmError && e.status === 400 && e.code === 'bad_plan',
  );
  assert.equal(other.memberships[0].plan_id, PLAN_2X, 'membership unchanged');
  assert.equal(other.transfers.length, 0);
});

test('transfer refuses a start day before today and a day that does not exist', async () => {
  const mock = makeMock(seedOneMembership());
  for (const effectiveOn of ['2026-08-01', '2027-02-31', '2027-13-01', 'tomorrow']) {
    await assert.rejects(
      () => transferMembership(mock.pool, ON, { actor: admin(), membershipId: MEMBERSHIP_ID, toPlanId: PLAN_2X_TID, effectiveOn }),
      (e: any) => e instanceof CrmError && e.status === 400 && e.code === 'bad_date',
      effectiveOn,
    );
  }
  // A freeze window gets the same check, before the database is asked.
  await assert.rejects(
    () => freezeMembership(mock.pool, ON, { actor: admin(), membershipId: MEMBERSHIP_ID, startOn: '2027-02-30', endOn: '2027-03-05' }),
    (e: any) => e instanceof CrmError && e.status === 400 && e.code === 'bad_date',
  );
  assert.equal(mock.transfers.length, 0);
  assert.equal(mock.holds.length, 0);
});

test('transfer refuses a membership that was replaced', async () => {
  const seed = seedOneMembership();
  seed.memberships[0].status = 'superseded';
  const mock = makeMock(seed);
  await assert.rejects(
    () => transferMembership(mock.pool, ON, { actor: admin(), membershipId: MEMBERSHIP_ID, toPlanId: PLAN_2X_TID }),
    (e: any) => e instanceof CrmError && e.status === 409 && e.code === 'bad_transition',
  );
  assert.equal(mock.transfers.length, 0);
});

test('transfer to a plain Unlimited plan (no tier) is allowed', async () => {
  const mock = makeMock(seedOneMembership());
  const res = await transferMembership(mock.pool, ON, { actor: admin(), membershipId: MEMBERSHIP_ID, toPlanId: PLAN_UNLIMITED, effectiveOn: TODAY });
  assert.equal(res.status, 200);
  assert.equal(mock.memberships[0].plan_id, PLAN_UNLIMITED);
});

test('transfer rejects an unknown school, a cross-school plan, and a program mismatch', async () => {
  const mock = makeMock(seedOneMembership());
  await assert.rejects(
    () => transferMembership(mock.pool, ON, { actor: admin(), membershipId: MEMBERSHIP_ID, toLocationId: 'eastmadison', toPlanId: PLAN_2X }),
    (e: any) => e instanceof CrmError && e.status === 400 && e.code === 'bad_location',
  );
  // A Verona plan cannot be used while staying at Waunakee (plan is for another school).
  await assert.rejects(
    () => transferMembership(mock.pool, ON, { actor: admin(), membershipId: MEMBERSHIP_ID, toPlanId: PLAN_VERONA }),
    (e: any) => e instanceof CrmError && e.status === 400 && e.code === 'bad_plan',
  );
  // toProgram must match the target plan's program.
  await assert.rejects(
    () => transferMembership(mock.pool, ON, { actor: admin(), membershipId: MEMBERSHIP_ID, toProgram: 'goninja', toPlanId: PLAN_2X_TID }),
    (e: any) => e instanceof CrmError && e.status === 400 && e.code === 'bad_program',
  );
});

test('transfer needs a target plan', async () => {
  const mock = makeMock(seedOneMembership());
  await assert.rejects(
    () => transferMembership(mock.pool, ON, { actor: admin(), membershipId: MEMBERSHIP_ID, effectiveOn: TODAY }),
    (e: any) => e instanceof CrmError && e.status === 400 && e.code === 'bad_plan',
  );
});

// ---------------------------------------------------------------------------
// Gated OFF — every write disabled, nothing persisted, nothing charged.
// ---------------------------------------------------------------------------

test('with the flag OFF every write is disabled and persists nothing', async () => {
  const mock = makeMock(seedOneMembership());
  for (const call of [
    () => freezeMembership(mock.pool, OFF, { actor: admin(), membershipId: MEMBERSHIP_ID, startOn: '2026-07-01', endOn: '2026-07-31' }),
    () => resumeMembership(mock.pool, OFF, { actor: admin(), membershipId: MEMBERSHIP_ID }),
    () => cancelFreeze(mock.pool, OFF, { actor: admin(), membershipId: MEMBERSHIP_ID }),
    () => transferMembership(mock.pool, OFF, { actor: admin(), membershipId: MEMBERSHIP_ID, toPlanId: PLAN_2X_TID }),
    () => cancelWaitingChange(mock.pool, OFF, { actor: admin(), membershipId: MEMBERSHIP_ID, transferId: PLAN_2X }),
  ]) {
    const res = await call();
    assert.equal(res.status, 503);
    assert.equal((res.body as any).error.code, 'membership_lifecycle_disabled');
  }
  assert.equal(mock.holds.length, 0);
  assert.equal(mock.freezes.length, 0);
  assert.equal(mock.transfers.length, 0);
  assert.equal(mock.memberships[0].plan_id, PLAN_2X, 'membership untouched while gated off');
  assert.equal(chargeOrGatewayMarkers(mock.seenSql), false);
});

// ---------------------------------------------------------------------------
// Reads stay available regardless of the flag.
// ---------------------------------------------------------------------------

test('lifecycle read lists freezes + transfers and needs no flag', async () => {
  const mock = makeMock({
    ...seedOneMembership(),
    freezes: [{ id: 'f1', membership_id: MEMBERSHIP_ID, hold_id: 'h1', start_on: '2026-07-01', end_on: '2026-07-31', reason: 'summer', auto_resume: true, status: 'active', created_by: 'mike@lvlupma.com', created_at: new Date(), updated_at: new Date() }],
    transfers: [{ id: 't1', membership_id: MEMBERSHIP_ID, from_program: 'taekwondo', to_program: 'taekwondo', from_location_id: WAUNAKEE, to_location_id: VERONA, from_plan_id: PLAN_2X, to_plan_id: PLAN_VERONA, effective_on: '2026-06-01', reason: null, created_by: 'mike@lvlupma.com', created_at: new Date() }],
  });
  const res = await lifecycleFor(mock.pool, admin(), MEMBERSHIP_ID);
  assert.equal(res.status, 200);
  const body = res.body as any;
  assert.equal(body.readOnly, true);
  assert.equal(body.freezes.length, 1);
  assert.equal(body.transfers.length, 1);
  assert.equal(body.activeFreeze.freezeId, 'f1');
});

// ---------------------------------------------------------------------------
// Scope enforcement + payload hygiene.
// ---------------------------------------------------------------------------

test('a guardian / null actor is rejected on every path', async () => {
  const mock = makeMock(seedOneMembership());
  await assert.rejects(() => freezeMembership(mock.pool, ON, { actor: guardian(), membershipId: MEMBERSHIP_ID, startOn: '2026-07-01', endOn: '2026-07-31' }), (e: any) => e.status === 403);
  await assert.rejects(() => transferMembership(mock.pool, ON, { actor: null, membershipId: MEMBERSHIP_ID, toPlanId: PLAN_2X_TID }), (e: any) => e.status === 401);
  await assert.rejects(() => lifecycleFor(mock.pool, guardian(), MEMBERSHIP_ID), (e: any) => e.status === 403);
});

test('a staff member outside the location cannot see or freeze the membership', async () => {
  const mock = makeMock(seedOneMembership());
  await assert.rejects(
    () => freezeMembership(mock.pool, ON, { actor: staffAt(VERONA), membershipId: MEMBERSHIP_ID, startOn: '2026-07-01', endOn: '2026-07-31' }),
    (e: any) => e instanceof CrmError && e.status === 404,
  );
  // A lead at Waunakee can.
  const ok = await freezeMembership(mock.pool, ON, { actor: staffAt(WAUNAKEE), membershipId: MEMBERSHIP_ID, startOn: '2026-07-01', endOn: '2026-07-31' });
  assert.equal(ok.status, 201);
});

test('a card / phone payload is rejected, gate or no gate', async () => {
  const mock = makeMock(seedOneMembership());
  await assert.rejects(
    () => freezeMembership(mock.pool, ON, { actor: admin(), membershipId: MEMBERSHIP_ID, startOn: '2026-07-01', endOn: '2026-07-31', reason: { cardNumber: 'redacted' } as any }),
    (e: any) => e instanceof CrmError && e.status === 400,
  );
  await assert.rejects(
    () => handleMembershipLifecycle({ method: 'POST', parts: ['v1', 'memberships', MEMBERSHIP_ID, 'freeze'], actor: admin(), body: { phone: 'redacted', startOn: '2026-07-01', endOn: '2026-07-31' }, pool: mock.pool, env: ON }),
    (e: any) => e instanceof CrmError && e.status === 400,
  );
});

// ---------------------------------------------------------------------------
// Router seam.
// ---------------------------------------------------------------------------

test('handleMembershipLifecycle routes freeze and the path id wins over the body', async () => {
  const mock = makeMock(seedOneMembership());
  const res = await handleMembershipLifecycle({
    method: 'POST',
    parts: ['v1', 'memberships', MEMBERSHIP_ID, 'freeze'],
    actor: admin(),
    // A body membershipId must NOT override the path one.
    body: { membershipId: '00000000-0000-4000-9000-0000000000ff', startOn: '2026-07-01', endOn: '2026-07-31' },
    pool: mock.pool,
    env: ON,
  });
  assert.equal(res.status, 201);
  assert.equal((res.body as any).freeze.membershipId, MEMBERSHIP_ID);
});
