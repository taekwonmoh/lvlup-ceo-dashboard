/**
 * Family multi-member enrollment + link-to-existing-household (family-enroll).
 * DB-free and network-free (an injected in-memory pg mock that mutates its rows).
 *
 * Proves:
 *   - enrolling 2–3 members in one pass creates ONE member each under ONE family,
 *     with the sibling rate applied across the set (1st child list, 2nd 10% off,
 *     3rd+ 20% off) and ONE payer (a vaulted-profile reference) for the family.
 *   - exactly one tuition charge per student (one membership + one plan each).
 *   - gated OFF records the plan + a billing INTENT ('recorded', no scheduled
 *     draft) but CHARGES NOTHING and reaches NO live gateway: no charge/gateway SQL
 *     is issued, the shared charge gate is closed (chargeGateBlocked), and the
 *     response says charged:false, liveGateway:false.
 *   - gated ON schedules the intent ('active') + a first draft, still no charge.
 *   - adding a member to an EXISTING family links to it (no new family) at the next
 *     sibling rank, and a guardian CANNOT add to a family they do not own.
 *   - a new family is created under the signed-in guardian (self-serve) or a payer
 *     email (staff); a card / phone payload is rejected; a live gateway is refused.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addMemberToFamily,
  enrollFamily,
  handleFamilyEnroll,
  isFamilyEnrollPath,
  siblingDiscountCents,
} from '../src/family-enroll.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const OFF = { CONVERSION_BILLING_ENABLED: '0' };
const ON = { CONVERSION_BILLING_ENABLED: '1' };

type Row = Record<string, any>;

/** Any marker that would mean a charge, a gateway call, or a sync — never allowed. */
function chargeOrGatewayMarkers(seenSql: string[]): boolean {
  return seenSql.some(s =>
    /authorize|gateway|refundtransaction|intuit|createtransactionrequest|\bcharge\b|into invoices|into charges|into payment_profiles/i.test(s));
}

const WAUNAKEE = 'waunakee';
const GONINJA = 'goninjaW';

const PLAN_W = '00000000-0000-4000-9000-0000000000a1';
const PLAN_W2 = '00000000-0000-4000-9000-0000000000a2';
const PLAN_TEAM = '00000000-0000-4000-9000-0000000000a3';
const PLAN_GN = '00000000-0000-4000-9000-0000000000a4';
const FAMILY_A = '00000000-0000-4000-9000-0000000000f1';
const FAMILY_B = '00000000-0000-4000-9000-0000000000f2';
const PROFILE_REF = '00000000-0000-4000-9000-0000000000c1';

function makeMock(seed: { plans?: Row[]; families?: Row[]; existingCounts?: Record<string, number>; familySchools?: string[] } = {}) {
  const familySchools = seed.familySchools ?? [WAUNAKEE];
  const plans: Row[] = (seed.plans ?? defaultPlans()).map(r => ({ ...r }));
  const families: Row[] = (seed.families ?? []).map(r => ({ ...r }));
  const existingCounts: Record<string, number> = { ...(seed.existingCounts ?? {}) };
  const members: Row[] = [];
  const memberships: Row[] = [];
  const membershipMembers: Row[] = [];
  const newFamilies: Row[] = [];
  const guardians: Row[] = [];
  const guardianFamilies: Row[] = [];
  const batches: Row[] = [];
  const batchMembers: Row[] = [];
  const seenSql: string[] = [];
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };

    // loadPlan — single active plan by id.
    if (q.includes('from plans p') && q.includes('where p.id = $1 and p.active = true')) {
      const p = plans.find(x => x.id === params[0] && x.active !== false);
      return { rows: p ? [{ ...p }] : [], rowCount: p ? 1 : 0 };
    }
    // loadTeamAddons.
    if (q.startsWith('select id, interval, location_id from plans')) {
      const [ids, loc] = params as [string[], string];
      const rows = plans.filter(p => ids.includes(p.id) && p.active !== false && p.location_id === loc);
      return { rows: rows.map(p => ({ id: p.id, interval: p.interval, location_id: p.location_id })), rowCount: rows.length };
    }
    // family exists?
    if (q.startsWith('select id from families where id')) {
      const f = families.find(x => x.id === params[0]) || newFamilies.find(x => x.id === params[0]);
      return { rows: f ? [{ id: f.id }] : [], rowCount: f ? 1 : 0 };
    }
    // existing member count for ranking.
    if (q.includes('count(*)') && q.includes('from members where family_id')) {
      const n = existingCounts[String(params[0])] || 0;
      return { rows: [{ n }], rowCount: 1 };
    }
    // guardian find by email.
    // --- household match and student match (enroll-household.ts) ---
    if (q.startsWith('select pg_advisory_xact_lock') || q.startsWith('update guardians')) return { rows: [], rowCount: 0 };
    if (q.startsWith('select g.id, lower(g.email) = $1 as by_email')) {
      const g = guardians.find(x => x.email === params[0]);
      return { rows: g ? [{ id: g.id, by_email: true, family_id: null }] : [], rowCount: g ? 1 : 0 };
    }
    if (q.startsWith('select m.id, l.name as school')) return { rows: [], rowCount: 0 };
    if (q.startsWith('select 1 from payment_profiles')) return { rows: [{}], rowCount: 1 };
    if (q.startsWith('select distinct location_id from members')) return { rows: familySchools.map(location_id => ({ location_id })), rowCount: familySchools.length };
    if (q.startsWith('insert into guardians')) {
      const id = uuid();
      guardians.push({ id, email: params[0], first_name: params[1], last_name: params[2] });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (q.startsWith('insert into families')) {
      const id = uuid();
      newFamilies.push({ id, display_name: params[0] });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (q.startsWith('insert into guardian_families')) {
      guardianFamilies.push({ family_id: params[0], guardian_id: params[1] });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('insert into membership_members')) {
      membershipMembers.push({ membership_id: params[0], member_id: params[1] });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('insert into memberships')) {
      const id = uuid();
      memberships.push({
        id, family_id: params[0], location_id: params[1], plan_id: params[2],
        started_on: params[3], next_bill_on: params[4], payment_method_on_file: params[5], status: 'active',
      });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (q.startsWith('insert into members (')) {
      const id = uuid();
      members.push({ id, family_id: params[0], location_id: params[1], first_name: params[2], last_name: params[3], birth_date: params[4] });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (q.startsWith('insert into family_enrollment_members')) {
      const id = uuid();
      batchMembers.push({
        id, family_enrollment_id: params[0], member_id: params[1], plan_id: params[2], membership_id: params[3],
        location_id: params[4], sibling_rank: params[5], team_addon_plan_ids: params[6], tuition_amount_cents: params[7],
        sibling_discount_cents: params[8], billing_term: params[9], billing_amount_cents: params[10], prepaid_discount_bps: params[11],
      });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (q.startsWith('insert into family_enrollments')) {
      const id = uuid();
      batches.push({
        id, family_id: params[0], family_mode: params[1], payment_profile_id: params[2], actor_kind: params[3],
        actor_email: params[4], billing_intent_status: params[5], payment_method: params[6], member_count: params[7],
        subtotal_cents: params[8], sibling_discount_cents: params[9], total_cents: params[10],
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
  return { pool, plans, members, memberships, membershipMembers, newFamilies, guardians, guardianFamilies, batches, batchMembers, seenSql };
}

function defaultPlans(): Row[] {
  return [
    { id: PLAN_W, location_id: WAUNAKEE, name: 'Taekwondo', program: 'taekwondo', amount_cents: 16900, interval: 'every_4_weeks', active: true, listed: true },
    { id: PLAN_W2, location_id: WAUNAKEE, name: 'Mini Tigers', program: 'mini_tigers', amount_cents: 11900, interval: 'monthly', active: true, listed: true },
    { id: PLAN_TEAM, location_id: WAUNAKEE, name: 'Competition Team (Season)', program: 'taekwondo', amount_cents: 20000, interval: 'prepaid_term', active: true, listed: true },
    { id: PLAN_GN, location_id: GONINJA, name: 'Go Ninja Monthly', program: 'goninja', amount_cents: 12900, interval: 'monthly', active: true, listed: true },
  ];
}

function admin(locs = [WAUNAKEE, GONINJA]): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function staff(locs = [WAUNAKEE]): Actor {
  return { role: 'staff', email: 'lead@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
function guardian(familyIds: string[] = [], email = 'pat@example.com'): Actor {
  return { role: 'guardian', email, locationIds: [], familyIds, memberId: null, canFinance: false, exp: 9999999999 };
}

function kid(first: string, last = 'Smith') {
  return { firstName: first, lastName: last, birthDate: '2016-05-04' };
}

// ===========================================================================
// Path matcher
// ===========================================================================

test('isFamilyEnrollPath matches the two family-enroll routes only', () => {
  assert.equal(isFamilyEnrollPath('POST', ['v1', 'enroll', 'family']), true);
  assert.equal(isFamilyEnrollPath('POST', ['v1', 'families', FAMILY_A, 'members']), true);
  // not these
  assert.equal(isFamilyEnrollPath('GET', ['v1', 'enroll', 'family']), false);
  assert.equal(isFamilyEnrollPath('POST', ['v1', 'enroll', 'convert']), false);
  assert.equal(isFamilyEnrollPath('GET', ['v1', 'families', FAMILY_A]), false);
  assert.equal(isFamilyEnrollPath('POST', ['v1', 'families', FAMILY_A]), false);
  assert.equal(isFamilyEnrollPath('POST', ['v1', 'members']), false);
});

// ===========================================================================
// Sibling rate math (pure)
// ===========================================================================

test('siblingDiscountCents: 1st list, 2nd 10%, 3rd+ 20%', () => {
  assert.equal(siblingDiscountCents(1, 16900), 0);
  assert.equal(siblingDiscountCents(2, 16900), 1690);
  assert.equal(siblingDiscountCents(3, 16900), 3380);
  assert.equal(siblingDiscountCents(4, 16900), 3380);
  assert.equal(siblingDiscountCents(2, 0), 0);
});

// ===========================================================================
// Multi-member enrollment, gated OFF
// ===========================================================================

test('enroll 3 kids in one pass: one member each under ONE family, sibling rate, one payer, no charge', async () => {
  const mock = makeMock();
  const res = await enrollFamily(mock.pool, OFF, {
    actor: guardian([], 'pat@example.com'),
    newFamily: { email: null },
    members: [
      { person: kid('Ava'), planId: PLAN_W },
      { person: kid('Bo'), planId: PLAN_W },
      { person: kid('Cy'), planId: PLAN_W },
    ],
    payment: { paymentProfileRef: PROFILE_REF },
  });
  assert.equal(res.status, 201);
  const body = res.body as any;

  // One member each, all under ONE newly created family.
  assert.equal(mock.members.length, 3);
  assert.equal(mock.newFamilies.length, 1);
  const famId = mock.newFamilies[0].id;
  assert.ok(mock.members.every(m => m.family_id === famId));
  assert.equal(body.familyId, famId);
  assert.equal(body.familyMode, 'new');

  // One tuition charge per student: one membership + one plan each, one link each.
  assert.equal(mock.memberships.length, 3);
  assert.equal(mock.membershipMembers.length, 3);
  assert.ok(mock.memberships.every(m => m.plan_id === PLAN_W && m.family_id === famId));

  // Sibling rate applied across the set: 0 / 1690 / 3380.
  assert.deepEqual(body.members.map((m: any) => m.siblingDiscountCents), [0, 1690, 3380]);
  assert.deepEqual(body.members.map((m: any) => m.rank), [1, 2, 3]);
  assert.deepEqual(body.members.map((m: any) => m.billingAmountCents), [16900, 15210, 13520]);
  assert.equal(body.subtotalCents, 50700);
  assert.equal(body.siblingDiscountCents, 5070);
  assert.equal(body.familyTotalCents, 45630);

  // ONE payer for the family (a vaulted-profile reference, no card).
  assert.equal(body.payer.paymentProfileRef, PROFILE_REF);
  assert.equal(body.payer.onFile, true);
  assert.ok(mock.memberships.every(m => m.payment_method_on_file === true));
  assert.equal(mock.batches.length, 1);
  assert.equal(mock.batches[0].payment_profile_id, PROFILE_REF);
  assert.equal(mock.batches[0].member_count, 3);
  assert.equal(mock.batchMembers.length, 3);

  // Gated OFF ⇒ intent recorded, NO scheduled draft, and NOTHING charged.
  assert.equal(body.billingIntent, 'recorded');
  assert.equal(body.billingEngaged, false);
  assert.equal(body.charged, false);
  assert.equal(body.liveGateway, false);
  assert.equal(body.chargeGateBlocked, true);
  assert.ok(mock.memberships.every(m => m.next_bill_on === null));
  assert.equal(mock.batches[0].billing_intent_status, 'recorded');
  assert.equal(chargeOrGatewayMarkers(mock.seenSql), false);
});

test('two kids on different plans still bill one plan each; self-serve records the actor', async () => {
  const mock = makeMock();
  const res = await enrollFamily(mock.pool, OFF, {
    actor: guardian([], 'pat@example.com'),
    members: [
      { person: kid('Ava'), planId: PLAN_W },
      { person: kid('Bo'), planId: PLAN_W2 },
    ],
  });
  const body = res.body as any;
  assert.equal(mock.members.length, 2);
  assert.equal(mock.memberships.length, 2);
  assert.deepEqual(mock.memberships.map(m => m.plan_id), [PLAN_W, PLAN_W2]);
  // 2nd child 10% off its own rate (11900 -> 1190).
  assert.deepEqual(body.members.map((m: any) => m.siblingDiscountCents), [0, 1190]);
  assert.equal(body.mode, 'self_serve');
  assert.equal(mock.batches[0].actor_kind, 'self_serve');
  assert.equal(mock.batches[0].actor_email, 'pat@example.com');
  // No card on file -> memberships not flagged.
  assert.ok(mock.memberships.every(m => m.payment_method_on_file === false));
});

test('gated ON: intent active + a first draft scheduled for a monthly term, still no charge', async () => {
  const mock = makeMock();
  const res = await enrollFamily(mock.pool, ON, {
    actor: staff(),
    newFamily: { email: 'payer@example.com' },
    members: [{ person: kid('Ava'), planId: PLAN_W }],
    payment: { paymentProfileRef: PROFILE_REF },
  });
  const body = res.body as any;
  assert.equal(body.billingIntent, 'active');
  assert.equal(body.billingEngaged, true);
  assert.equal(body.charged, false);
  assert.equal(body.liveGateway, false);
  assert.notEqual(mock.memberships[0].next_bill_on, null);
  assert.equal(mock.batches[0].billing_intent_status, 'active');
  assert.equal(chargeOrGatewayMarkers(mock.seenSql), false);
});

test('prepaid_12mo records a one-time lump off the sibling-discounted rate, no recurring draft', async () => {
  const mock = makeMock();
  const res = await enrollFamily(mock.pool, ON, {
    actor: guardian([], 'pat@example.com'),
    members: [
      { person: kid('Ava'), planId: PLAN_W },
      { person: kid('Bo'), planId: PLAN_W, term: 'prepaid_12mo' },
    ],
    payment: { paymentProfileRef: PROFILE_REF },
  });
  const body = res.body as any;
  // 2nd child monthly 16900 - 1690 = 15210; prepaid = round(15210 * 12 * 0.85) = 155142.
  assert.equal(body.members[1].term, 'prepaid_12mo');
  assert.equal(body.members[1].billingAmountCents, 155142);
  assert.equal(body.members[1].prepaidDiscountBps, 1500);
  // A prepaid membership never schedules a recurring draft, even engaged.
  assert.equal(mock.memberships[1].next_bill_on, null);
  // The monthly sibling does (engaged).
  assert.notEqual(mock.memberships[0].next_bill_on, null);
  assert.equal(body.charged, false);
});

// ===========================================================================
// Link to an existing household
// ===========================================================================

test('addMemberToFamily: links to the EXISTING family (no new family) at the next sibling rank', async () => {
  // Family A already has 2 members -> a new child is the 3rd (20% off).
  const mock = makeMock({ families: [{ id: FAMILY_A }], existingCounts: { [FAMILY_A]: 2 } });
  const res = await addMemberToFamily(mock.pool, OFF, {
    actor: guardian([FAMILY_A], 'pat@example.com'),
    familyId: FAMILY_A,
    person: kid('Dee'),
    planId: PLAN_W,
  });
  assert.equal(res.status, 201);
  const body = res.body as any;
  assert.equal(body.linkedToExisting, true);
  assert.equal(body.familyMode, 'existing');
  assert.equal(body.familyId, FAMILY_A);
  // Linked to the existing family — NO new family created.
  assert.equal(mock.newFamilies.length, 0);
  assert.equal(mock.members.length, 1);
  assert.equal(mock.members[0].family_id, FAMILY_A);
  // 3rd child -> 20% sibling rate.
  assert.equal(body.member.rank, 3);
  assert.equal(body.member.siblingDiscountCents, 3380);
  assert.equal(body.charged, false);
  assert.equal(chargeOrGatewayMarkers(mock.seenSql), false);
});

test('a guardian CANNOT add a member to a family they do not own', async () => {
  const mock = makeMock({ families: [{ id: FAMILY_A }], existingCounts: { [FAMILY_A]: 1 } });
  await assert.rejects(
    () => addMemberToFamily(mock.pool, OFF, {
      actor: guardian([FAMILY_B], 'pat@example.com'),
      familyId: FAMILY_A,
      person: kid('Dee'),
      planId: PLAN_W,
    }),
    (e: any) => e instanceof CrmError && e.status === 404,
  );
  assert.equal(mock.members.length, 0);
});

test('staff cannot add to a family whose students are all at other schools', async () => {
  const mock = makeMock({ families: [{ id: FAMILY_A }], familySchools: ['verona'] });
  await assert.rejects(
    () => addMemberToFamily(mock.pool, OFF, { actor: staff(), familyId: FAMILY_A, person: kid('Dee'), planId: PLAN_W }),
    (e: any) => e instanceof CrmError && e.status === 404,
  );
});

test('staff may add a member to a family at their school (staff-assisted)', async () => {
  const mock = makeMock({ families: [{ id: FAMILY_A }], existingCounts: { [FAMILY_A]: 1 } });
  const res = await addMemberToFamily(mock.pool, OFF, {
    actor: staff(),
    familyId: FAMILY_A,
    person: kid('Dee'),
    planId: PLAN_W,
  });
  assert.equal(res.status, 201);
  assert.equal((res.body as any).member.rank, 2);
  assert.equal(mock.batches[0].actor_kind, 'staff');
});

// ===========================================================================
// Scope, validation, defensive guards
// ===========================================================================

test('self-serve into an existing family requires it to be the actor\'s own', async () => {
  const mock = makeMock({ families: [{ id: FAMILY_A }], existingCounts: { [FAMILY_A]: 0 } });
  await assert.rejects(
    () => enrollFamily(mock.pool, OFF, {
      actor: guardian([FAMILY_B], 'pat@example.com'),
      familyId: FAMILY_A,
      members: [{ person: kid('Ava'), planId: PLAN_W }],
    }),
    (e: any) => e instanceof CrmError && e.status === 404,
  );
});

test('staff cannot enroll into a plan at a school they do not see', async () => {
  const mock = makeMock();
  await assert.rejects(
    () => enrollFamily(mock.pool, OFF, {
      actor: staff([WAUNAKEE]),
      newFamily: { email: 'payer@example.com' },
      members: [{ person: kid('Ava'), planId: PLAN_GN }],
    }),
    (e: any) => e instanceof CrmError && e.status === 404,
  );
  assert.equal(mock.members.length, 0);
});

test('a team add-on posing as a plan is rejected', async () => {
  const mock = makeMock();
  await assert.rejects(
    () => enrollFamily(mock.pool, OFF, {
      actor: admin(),
      newFamily: { email: 'payer@example.com' },
      members: [{ person: kid('Ava'), planId: PLAN_TEAM }],
    }),
    (e: any) => e instanceof CrmError && e.code === 'bad_plan',
  );
});

test('team add-ons on a member are recorded as one-time add-ons', async () => {
  const mock = makeMock();
  const res = await enrollFamily(mock.pool, OFF, {
    actor: admin(),
    newFamily: { email: 'payer@example.com' },
    members: [{ person: kid('Ava'), planId: PLAN_W, teamAddons: [PLAN_TEAM] }],
  });
  assert.deepEqual((res.body as any).members[0].teamAddonPlanIds, [PLAN_TEAM]);
  assert.deepEqual(mock.batchMembers[0].team_addon_plan_ids, [PLAN_TEAM]);
});

test('an empty members list is rejected', async () => {
  const mock = makeMock();
  await assert.rejects(
    () => enrollFamily(mock.pool, OFF, { actor: admin(), newFamily: { email: 'p@example.com' }, members: [] }),
    (e: any) => e instanceof CrmError && e.code === 'bad_members',
  );
});

test('staff must supply a payer email for a brand-new family', async () => {
  const mock = makeMock();
  await assert.rejects(
    () => enrollFamily(mock.pool, OFF, { actor: staff(), members: [{ person: kid('Ava'), planId: PLAN_W }] }),
    (e: any) => e instanceof CrmError && e.code === 'bad_family',
  );
});

test('Klarna is refused for now (authnet only)', async () => {
  const mock = makeMock();
  await assert.rejects(
    () => enrollFamily(mock.pool, OFF, {
      actor: admin(),
      newFamily: { email: 'p@example.com' },
      members: [{ person: kid('Ava'), planId: PLAN_W }],
      payment: { paymentMethod: 'klarna' },
    }),
    (e: any) => e instanceof CrmError && e.code === 'payment_method_unavailable',
  );
});

test('a null actor is rejected, a member with no name is rejected', async () => {
  const mock = makeMock();
  await assert.rejects(
    () => enrollFamily(mock.pool, OFF, { actor: null, newFamily: {}, members: [{ person: kid('Ava'), planId: PLAN_W }] }),
    (e: any) => e instanceof CrmError && e.status === 401,
  );
  await assert.rejects(
    () => enrollFamily(mock.pool, OFF, { actor: admin(), newFamily: { email: 'p@example.com' }, members: [{ person: { firstName: '' }, planId: PLAN_W }] }),
    (e: any) => e instanceof CrmError && e.code === 'bad_member',
  );
});

test('with live payments on, staff can enroll a family and a parent cannot', async () => {
  const live = { ...OFF, AUTHORIZENET_LIVE: '1' } as any;
  const ask = { newFamily: { email: 'p@example.com' }, members: [{ person: kid('Ava'), planId: PLAN_W }] };
  const held = makeMock();
  await assert.rejects(
    () => enrollFamily(held.pool, live, { ...ask, actor: guardian() }),
    (e: any) => e instanceof CrmError && e.code === 'live_disabled',
  );
  assert.equal(held.members.length, 0);
  const mock = makeMock();
  assert.equal((await enrollFamily(mock.pool, live, { ...ask, actor: staff() })).status, 201);
  assert.equal(mock.members.length, 1);
});

// ===========================================================================
// Route wiring + no-card / no-phone guards (no raw card numbers anywhere)
// ===========================================================================

test('handleFamilyEnroll: POST /v1/enroll/family enrolls the multi-member pass', async () => {
  const mock = makeMock();
  const res = await handleFamilyEnroll({
    method: 'POST',
    parts: ['v1', 'enroll', 'family'],
    actor: guardian([], 'pat@example.com'),
    body: {
      newFamily: { email: 'pat@example.com' },
      members: [
        { person: kid('Ava'), planId: PLAN_W },
        { person: kid('Bo'), planId: PLAN_W },
      ],
      payment: { paymentProfileRef: PROFILE_REF },
    },
    pool: mock.pool,
    env: OFF,
  });
  assert.equal(res.status, 201);
  assert.equal((res.body as any).members.length, 2);
  assert.equal((res.body as any).mode, 'self_serve');
});

test('handleFamilyEnroll: POST /v1/families/:id/members adds one child to that family', async () => {
  const mock = makeMock({ families: [{ id: FAMILY_A }], existingCounts: { [FAMILY_A]: 1 } });
  const res = await handleFamilyEnroll({
    method: 'POST',
    parts: ['v1', 'families', FAMILY_A, 'members'],
    actor: guardian([FAMILY_A], 'pat@example.com'),
    body: { person: kid('Dee'), planId: PLAN_W },
    pool: mock.pool,
    env: OFF,
  });
  assert.equal(res.status, 201);
  assert.equal((res.body as any).linkedToExisting, true);
  assert.equal((res.body as any).familyId, FAMILY_A);
});

test('a card field (pan) and a phone field in the body are rejected — no raw card numbers', async () => {
  const mock = makeMock();
  await assert.rejects(
    () => handleFamilyEnroll({
      method: 'POST', parts: ['v1', 'enroll', 'family'], actor: admin(),
      body: { newFamily: { email: 'p@example.com' }, members: [{ person: kid('Ava'), planId: PLAN_W }], pan: 'nope' },
      pool: mock.pool, env: OFF,
    }),
    (e: any) => e instanceof CrmError && e.code === 'card_not_allowed',
  );
  await assert.rejects(
    () => handleFamilyEnroll({
      method: 'POST', parts: ['v1', 'enroll', 'family'], actor: admin(),
      body: { newFamily: { email: 'p@example.com' }, members: [{ person: kid('Ava'), planId: PLAN_W }], phone: '5551234' },
      pool: mock.pool, env: OFF,
    }),
    (e: any) => e instanceof CrmError && e.code === 'phone_not_accepted',
  );
  assert.equal(mock.members.length, 0);
  // Nothing card-shaped reached the database layer.
  assert.equal(mock.seenSql.some(s => /payment_profiles|cardnumber|card_number/i.test(s)), false);
});

test('nobody signs up straight into ADP, Tiger Leaders or Legacy: a new family and a new sibling start on a Standard membership', async () => {
  const PLAN_ADP = '00000000-0000-4000-9000-0000000000a7';
  const PLAN_TL = '00000000-0000-4000-9000-0000000000a8';
  const more = [
    { id: PLAN_ADP, location_id: WAUNAKEE, name: 'Athlete Development Program', program: 'taekwondo', amount_cents: 25900, interval: 'monthly', active: true, listed: true },
    // Named plainly. The class access plan list says it is Tiger Leaders, and the query answers upgrade_only.
    { id: PLAN_TL, location_id: WAUNAKEE, name: 'Leaders Club', program: 'taekwondo', amount_cents: 22900, interval: 'monthly', active: true, listed: true, upgrade_only: true },
  ];
  const mock = makeMock({ families: [{ id: FAMILY_A }], existingCounts: { [FAMILY_A]: 1 } });
  mock.plans.push(...more);
  for (const planId of [PLAN_ADP, PLAN_TL]) {
    // A family asking for itself is told in its own words. Staff are told where the upgrade is made.
    await assert.rejects(
      () => addMemberToFamily(mock.pool, OFF, { actor: guardian([FAMILY_A], 'pat@example.com'), familyId: FAMILY_A, person: kid('Dee'), planId }),
      (e: any) => e instanceof CrmError && e.code === 'upgrade_only' && e.status === 409 && /is an upgrade\. Start with a Standard membership\. Your school upgrades it after that\.$/.test(e.message),
    );
    await assert.rejects(
      () => addMemberToFamily(mock.pool, OFF, { actor: staff(), familyId: FAMILY_A, person: kid('Dee'), planId }),
      (e: any) => e instanceof CrmError && e.code === 'upgrade_only' && /Then open the student's profile and upgrade them with Change membership\.$/.test(e.message),
    );
  }
  assert.equal(mock.members.length, 0);
  assert.equal(mock.memberships.length, 0);
});
