/**
 * ops-firstcheckin: first-check-in billing anchor.
 *
 * Proves the billing anchor is sourced from a member's REAL earliest attendance:
 * the MIN across live door check-ins (checkins, 040) and migrated GymDesk history
 * (imported_first_checkins, 039), copied onto memberships.first_checkin_at. The
 * promotion is idempotent and fills ONLY a blank anchor, so a second/later
 * check-in never moves an already-set anchor (first means first) and the step
 * changes who/when anyone is charged in no way.
 *
 * DB-free and network-free: the promotion runs through an injected in-memory
 * Postgres mock that models the member_real_first_checkin view (MIN across both
 * sources) plus memberships / membership_members / plans. Every SQL string is
 * recorded so a test can assert the promotion only ever fills a null anchor and
 * never touches a charge path. The pure MIN rule and the gate are unit-tested on
 * their own; the existing anchor reader (billingStart) is fed the promoted value
 * to prove it consumes the same shape.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SqlPool } from '../src/query.ts';
import {
  earliestRealCheckin,
  firstCheckinAnchorEnabled,
  promoteFirstCheckinAnchor,
  promoteFirstCheckinAnchorBatch,
} from '../src/first-checkin-anchor.ts';
import { billingStart } from '../src/billing-wave2.ts';

// ---------------------------------------------------------------------------
// In-memory Postgres mock. It keeps only what the promotion reads and writes:
// memberships (anchor + enablement + start + school), membership_members links,
// plans (start_on_first_checkin), and the two attendance sources behind the
// member_real_first_checkin view. The view's MIN is computed in JS from those
// sources. Every SQL string is captured in seenSql.
// ---------------------------------------------------------------------------
type Membership = {
  id: string;
  planId: string;
  locationId: string;
  startedOn: string;
  firstCheckinAt: string | null;
  billingStartsOnFirstCheckin: boolean;
};
type Plan = { id: string; startOnFirstCheckin: boolean };

type Mock = {
  pool: SqlPool;
  seenSql: string[];
  memberships: Map<string, Membership>;
  addPlan: (p: Plan) => void;
  addMembership: (m: Membership, memberIds: string[]) => void;
  addLiveCheckin: (memberId: string, on: string) => void;
  addMigratedFirstCheckin: (memberId: string, on: string) => void;
  anchorOf: (membershipId: string) => string | null;
};

function makeMock(): Mock {
  const plans = new Map<string, Plan>();
  const memberships = new Map<string, Membership>();
  const links: Array<{ membershipId: string; memberId: string }> = [];
  const liveByMember = new Map<string, string[]>();
  const migratedByMember = new Map<string, string[]>();
  const seenSql: string[] = [];

  // member_real_first_checkin view: MIN across live + migrated, per member.
  const viewDate = (memberId: string): string | null => {
    const dates = [...(liveByMember.get(memberId) || []), ...(migratedByMember.get(memberId) || [])];
    return dates.length ? dates.reduce((a, b) => (a < b ? a : b)) : null;
  };
  const membersOf = (membershipId: string) => links.filter(l => l.membershipId === membershipId).map(l => l.memberId);

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase();

    // promoteFirstCheckinAnchor: one member -> fill blank anchor(s).
    if (q.includes('update memberships ms') && q.includes('mm.member_id = $1') && q.includes('member_real_first_checkin')) {
      const memberId = String(params[0]);
      const first = viewDate(memberId);
      const updated: Record<string, unknown>[] = [];
      if (first != null) {
        for (const ms of memberships.values()) {
          if (!membersOf(ms.id).includes(memberId)) continue;
          const plan = plans.get(ms.planId);
          const enabled = ms.billingStartsOnFirstCheckin || plan?.startOnFirstCheckin === true;
          if (ms.firstCheckinAt == null && enabled && ms.startedOn <= first) {
            ms.firstCheckinAt = first;
            updated.push({ membership_id: ms.id, anchor_on: first });
          }
        }
      }
      return { rows: updated, rowCount: updated.length };
    }

    // promoteFirstCheckinAnchorBatch: sweep every eligible membership.
    if (q.includes('update memberships ms') && q.includes('eligible') && q.includes('member_real_first_checkin')) {
      const locationId = params[0] == null ? null : String(params[0]);
      const limit = Number(params[1]);
      const updated: Record<string, unknown>[] = [];
      for (const ms of memberships.values()) {
        if (updated.length >= limit) break;
        if (locationId != null && ms.locationId !== locationId) continue;
        const plan = plans.get(ms.planId);
        const enabled = ms.billingStartsOnFirstCheckin || plan?.startOnFirstCheckin === true;
        if (ms.firstCheckinAt != null || !enabled) continue;
        let first: string | null = null;
        for (const memberId of membersOf(ms.id)) {
          const d = viewDate(memberId);
          if (d != null && (first == null || d < first)) first = d;
        }
        if (first != null && ms.startedOn <= first) {
          ms.firstCheckinAt = first;
          updated.push({ membership_id: ms.id });
        }
      }
      return { rows: updated, rowCount: updated.length };
    }

    throw new Error('unexpected sql: ' + sql);
  };

  const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as SqlPool;
  return {
    pool,
    seenSql,
    memberships,
    addPlan: p => plans.set(p.id, p),
    addMembership: (m, memberIds) => {
      memberships.set(m.id, m);
      for (const id of memberIds) links.push({ membershipId: m.id, memberId: id });
    },
    addLiveCheckin: (memberId, on) => {
      const list = liveByMember.get(memberId) || [];
      list.push(on);
      liveByMember.set(memberId, list);
    },
    addMigratedFirstCheckin: (memberId, on) => {
      const list = migratedByMember.get(memberId) || [];
      list.push(on);
      migratedByMember.set(memberId, list);
    },
    anchorOf: id => memberships.get(id)?.firstCheckinAt ?? null,
  };
}

const ENABLED = { CHECKIN_ENABLED: '1' };
const DISABLED = { CHECKIN_ENABLED: '0' };
const MEMBER = '00000000-0000-4000-8000-000000000001';
const MEMBER_B = '00000000-0000-4000-8000-000000000002';

function enabledMembership(id: string, startedOn: string): Membership {
  return { id, planId: 'plan-flat', locationId: 'waunakee', startedOn, firstCheckinAt: null, billingStartsOnFirstCheckin: true };
}

// --- pure MIN derivation --------------------------------------------------

test('earliestRealCheckin returns the MIN across sources and ignores junk', () => {
  assert.equal(earliestRealCheckin(['2026-11-20', '2026-09-15', '2026-10-01']), '2026-09-15');
  assert.equal(earliestRealCheckin([null, undefined, '', '2026-05-05']), '2026-05-05');
  assert.equal(earliestRealCheckin([]), null);
  assert.equal(earliestRealCheckin([null, undefined]), null);
  // A later date never beats the earliest already seen.
  assert.equal(earliestRealCheckin(['2026-01-02', '2026-12-31']), '2026-01-02');
  // Accepts Date and timestamp strings, normalized to the calendar day.
  assert.equal(earliestRealCheckin(['2026-11-20T18:00:00Z', '2026-11-19T01:00:00Z']), '2026-11-19');
});

test('firstCheckinAnchorEnabled is on only for the exact string "1"', () => {
  assert.equal(firstCheckinAnchorEnabled({ CHECKIN_ENABLED: '1' }), true);
  assert.equal(firstCheckinAnchorEnabled({ CHECKIN_ENABLED: '0' }), false);
  assert.equal(firstCheckinAnchorEnabled({ CHECKIN_ENABLED: 'true' }), false);
  assert.equal(firstCheckinAnchorEnabled({}), false);
  assert.equal(firstCheckinAnchorEnabled(undefined), false);
});

// --- gate -----------------------------------------------------------------

test('flag off: promotion is inert and issues no query', async () => {
  const mock = makeMock();
  mock.addPlan({ id: 'plan-flat', startOnFirstCheckin: false });
  mock.addMembership(enabledMembership('ms1', '2026-01-01'), [MEMBER]);
  mock.addLiveCheckin(MEMBER, '2026-11-20');

  const res = await promoteFirstCheckinAnchor(mock.pool, MEMBER, DISABLED);
  assert.deepEqual(res, { promoted: false, memberId: null, anchor: null, reason: 'disabled' });
  assert.equal(mock.seenSql.length, 0, 'no SQL when disabled');
  assert.equal(mock.anchorOf('ms1'), null, 'anchor untouched');
});

// --- live-only / migrated-only / both ------------------------------------

test('live-only member anchors to that live check-in', async () => {
  const mock = makeMock();
  mock.addPlan({ id: 'plan-flat', startOnFirstCheckin: false });
  mock.addMembership(enabledMembership('ms1', '2026-01-01'), [MEMBER]);
  mock.addLiveCheckin(MEMBER, '2026-11-20');

  const res = await promoteFirstCheckinAnchor(mock.pool, MEMBER, ENABLED);
  assert.equal(res.promoted, true);
  assert.equal(res.anchor, '2026-11-20');
  assert.equal(mock.anchorOf('ms1'), '2026-11-20');
});

test('migrated-only member anchors to the earliest migrated date', async () => {
  const mock = makeMock();
  mock.addPlan({ id: 'plan-flat', startOnFirstCheckin: false });
  mock.addMembership(enabledMembership('ms1', '2026-01-01'), [MEMBER]);
  // Two migrated rows (e.g. cross-training at two schools): the earlier wins.
  mock.addMigratedFirstCheckin(MEMBER, '2026-10-01');
  mock.addMigratedFirstCheckin(MEMBER, '2026-09-15');

  const res = await promoteFirstCheckinAnchor(mock.pool, MEMBER, ENABLED);
  assert.equal(res.anchor, '2026-09-15');
  assert.equal(mock.anchorOf('ms1'), '2026-09-15');
});

test('member with BOTH sources anchors to the overall earliest (MIN)', async () => {
  const mock = makeMock();
  mock.addPlan({ id: 'plan-flat', startOnFirstCheckin: false });
  mock.addMembership(enabledMembership('ms1', '2026-01-01'), [MEMBER]);
  mock.addMigratedFirstCheckin(MEMBER, '2026-09-15'); // migrated is earlier
  mock.addLiveCheckin(MEMBER, '2026-11-20');

  await promoteFirstCheckinAnchor(mock.pool, MEMBER, ENABLED);
  assert.equal(mock.anchorOf('ms1'), '2026-09-15', 'earliest across both sources');
});

test('member with BOTH sources, live earlier than migrated, anchors to the live date', async () => {
  const mock = makeMock();
  mock.addPlan({ id: 'plan-flat', startOnFirstCheckin: false });
  mock.addMembership(enabledMembership('ms1', '2026-01-01'), [MEMBER]);
  mock.addMigratedFirstCheckin(MEMBER, '2026-11-20');
  mock.addLiveCheckin(MEMBER, '2026-08-01'); // live is earlier

  await promoteFirstCheckinAnchor(mock.pool, MEMBER, ENABLED);
  assert.equal(mock.anchorOf('ms1'), '2026-08-01');
});

// --- first means first: idempotency --------------------------------------

test('a second, later check-in does NOT move an already-set anchor', async () => {
  const mock = makeMock();
  mock.addPlan({ id: 'plan-flat', startOnFirstCheckin: false });
  mock.addMembership(enabledMembership('ms1', '2026-01-01'), [MEMBER]);
  mock.addLiveCheckin(MEMBER, '2026-09-15');

  const first = await promoteFirstCheckinAnchor(mock.pool, MEMBER, ENABLED);
  assert.equal(first.anchor, '2026-09-15');

  // A later punch arrives; promotion runs again on every punch.
  mock.addLiveCheckin(MEMBER, '2026-11-20');
  const again = await promoteFirstCheckinAnchor(mock.pool, MEMBER, ENABLED);
  assert.equal(again.promoted, false, 'anchor already set -> no-op');
  assert.equal(again.reason, 'already_anchored_or_not_enabled');
  assert.equal(mock.anchorOf('ms1'), '2026-09-15', 'anchor unchanged');
});

test('promotion is idempotent: a re-run with the same data writes nothing new', async () => {
  const mock = makeMock();
  mock.addPlan({ id: 'plan-flat', startOnFirstCheckin: false });
  mock.addMembership(enabledMembership('ms1', '2026-01-01'), [MEMBER]);
  mock.addLiveCheckin(MEMBER, '2026-09-15');

  await promoteFirstCheckinAnchor(mock.pool, MEMBER, ENABLED);
  const again = await promoteFirstCheckinAnchor(mock.pool, MEMBER, ENABLED);
  assert.equal(again.promoted, false);
  assert.equal(mock.anchorOf('ms1'), '2026-09-15');
});

// --- guards ---------------------------------------------------------------

test('member with no check-ins has no anchor (handled, not a crash)', async () => {
  const mock = makeMock();
  mock.addPlan({ id: 'plan-flat', startOnFirstCheckin: false });
  mock.addMembership(enabledMembership('ms1', '2026-01-01'), [MEMBER]);
  // No live or migrated check-ins at all.

  const res = await promoteFirstCheckinAnchor(mock.pool, MEMBER, ENABLED);
  assert.equal(res.promoted, false);
  assert.equal(res.reason, 'already_anchored_or_not_enabled');
  assert.equal(mock.anchorOf('ms1'), null);
});

test('a membership that is NOT first-check-in enabled is left blank', async () => {
  const mock = makeMock();
  mock.addPlan({ id: 'plan-flat', startOnFirstCheckin: false });
  mock.addMembership(
    { id: 'ms1', planId: 'plan-flat', locationId: 'waunakee', startedOn: '2026-01-01', firstCheckinAt: null, billingStartsOnFirstCheckin: false },
    [MEMBER],
  );
  mock.addLiveCheckin(MEMBER, '2026-11-20');

  const res = await promoteFirstCheckinAnchor(mock.pool, MEMBER, ENABLED);
  assert.equal(res.promoted, false);
  assert.equal(mock.anchorOf('ms1'), null, 'standard-cadence membership never gets an anchor');
});

test('the plan flag start_on_first_checkin alone enables the anchor', async () => {
  const mock = makeMock();
  mock.addPlan({ id: 'plan-foc', startOnFirstCheckin: true });
  mock.addMembership(
    { id: 'ms1', planId: 'plan-foc', locationId: 'waunakee', startedOn: '2026-01-01', firstCheckinAt: null, billingStartsOnFirstCheckin: false },
    [MEMBER],
  );
  mock.addLiveCheckin(MEMBER, '2026-11-20');

  await promoteFirstCheckinAnchor(mock.pool, MEMBER, ENABLED);
  assert.equal(mock.anchorOf('ms1'), '2026-11-20');
});

test('a check-in BEFORE the membership started does not anchor (matches noteFirstCheckin)', async () => {
  const mock = makeMock();
  mock.addPlan({ id: 'plan-flat', startOnFirstCheckin: false });
  mock.addMembership(enabledMembership('ms1', '2026-11-01'), [MEMBER]);
  mock.addLiveCheckin(MEMBER, '2026-10-01'); // before started_on

  const res = await promoteFirstCheckinAnchor(mock.pool, MEMBER, ENABLED);
  assert.equal(res.promoted, false);
  assert.equal(mock.anchorOf('ms1'), null);
});

// --- safety: the promotion never charges ----------------------------------

test('promotion only ever fills a null anchor and never touches a charge path', async () => {
  const mock = makeMock();
  mock.addPlan({ id: 'plan-flat', startOnFirstCheckin: false });
  mock.addMembership(enabledMembership('ms1', '2026-01-01'), [MEMBER]);
  mock.addLiveCheckin(MEMBER, '2026-11-20');

  await promoteFirstCheckinAnchor(mock.pool, MEMBER, ENABLED);
  // Every statement the promotion issued is a guarded update, never a charge.
  for (const sql of mock.seenSql) {
    assert.match(sql.toLowerCase(), /first_checkin_at is null/, 'anchor write is guarded by the null check');
    assert.doesNotMatch(sql.toLowerCase(), /charge|authorize|createtransaction|insert into billing/);
  }
});

// --- batch sweep for migrated-only members --------------------------------

test('batch sweep anchors every eligible membership and skips the rest', async () => {
  const mock = makeMock();
  mock.addPlan({ id: 'plan-flat', startOnFirstCheckin: false });
  mock.addPlan({ id: 'plan-std', startOnFirstCheckin: false });
  // Enabled + migrated history -> anchored.
  mock.addMembership(enabledMembership('ms1', '2026-01-01'), [MEMBER]);
  mock.addMigratedFirstCheckin(MEMBER, '2026-09-15');
  // Enabled but already anchored -> untouched.
  mock.addMembership({ ...enabledMembership('ms2', '2026-01-01'), firstCheckinAt: '2026-05-05' }, [MEMBER_B]);
  mock.addMigratedFirstCheckin(MEMBER_B, '2026-02-02');
  // Standard cadence -> never anchored.
  const C = '00000000-0000-4000-8000-000000000003';
  mock.addMembership(
    { id: 'ms3', planId: 'plan-std', locationId: 'waunakee', startedOn: '2026-01-01', firstCheckinAt: null, billingStartsOnFirstCheckin: false },
    [C],
  );
  mock.addMigratedFirstCheckin(C, '2026-03-03');

  const res = await promoteFirstCheckinAnchorBatch(mock.pool, ENABLED);
  assert.equal(res.promoted, 1);
  assert.equal(mock.anchorOf('ms1'), '2026-09-15', 'migrated-only enabled membership anchored');
  assert.equal(mock.anchorOf('ms2'), '2026-05-05', 'already-anchored membership unchanged');
  assert.equal(mock.anchorOf('ms3'), null, 'standard-cadence membership untouched');
});

test('batch sweep is inert when the flag is off', async () => {
  const mock = makeMock();
  mock.addPlan({ id: 'plan-flat', startOnFirstCheckin: false });
  mock.addMembership(enabledMembership('ms1', '2026-01-01'), [MEMBER]);
  mock.addLiveCheckin(MEMBER, '2026-11-20');

  const res = await promoteFirstCheckinAnchorBatch(mock.pool, DISABLED);
  assert.deepEqual(res, { promoted: 0, reason: 'disabled' });
  assert.equal(mock.seenSql.length, 0);
  assert.equal(mock.anchorOf('ms1'), null);
});

// --- the existing reader consumes the promoted value ----------------------

test('the existing anchor reader (billingStart) consumes the promoted date', async () => {
  const mock = makeMock();
  mock.addPlan({ id: 'plan-flat', startOnFirstCheckin: false });
  mock.addMembership(enabledMembership('ms1', '2026-01-01'), [MEMBER]);
  mock.addLiveCheckin(MEMBER, '2026-11-20');
  await promoteFirstCheckinAnchor(mock.pool, MEMBER, ENABLED);

  const firstCheckinOn = mock.anchorOf('ms1'); // what loadMembership would read off first_checkin_at
  // Before promotion the anchor was null -> billingStart is "waiting".
  const before = billingStart({ startedOn: '2026-01-01', anchorOn: '2026-01-01', enabled: true, firstCheckinOn: null });
  assert.equal(before.waiting, true);
  // After promotion the reader anchors billing to the real first check-in.
  const after = billingStart({ startedOn: '2026-01-01', anchorOn: '2026-01-01', enabled: true, firstCheckinOn });
  assert.equal(after.waiting, false);
  assert.equal(after.anchor, '2026-11-20');
});
