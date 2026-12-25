/**
 * Hold routes: preview, edit, cancel a scheduled hold, early resume, bookings.
 * Synthetic ids only. Nothing is charged or sent.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cancelFreeze,
  freezeMembership,
  handleMembershipLifecycle,
  isMembershipLifecyclePath,
  patchFreeze,
  previewFreeze,
  recordApprovedHoldFreeze,
  resumeMembership,
  syncPipelineHold,
} from '../src/membership-lifecycle.ts';
import type { Actor } from '../src/auth.ts';
import type { Sql, SqlPool } from '../src/query.ts';

const ON = { MEMBERSHIP_LIFECYCLE_ENABLED: '1', AUTOMATION_DELIVERY_ENABLED: '0' };
const MEM = '00000000-0000-4000-8000-000000000401';
const PLAN = '00000000-0000-4000-8000-0000000004a1';
const FREEZE = '00000000-0000-4000-8000-0000000004f1';

function admin(): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9e9 };
}

type Row = Record<string, unknown>;

function mock(seed?: { start?: string; end?: string | null; status?: string }) {
  const freezes: Row[] = seed ? [{
    id: FREEZE,
    membership_id: MEM,
    hold_id: '00000000-0000-4000-8000-0000000004h1',
    start_on: seed.start || '2026-08-01',
    end_on: seed.end === undefined ? '2026-08-31' : seed.end,
    reason: 'travel',
    auto_resume: true,
    status: seed.status || 'active',
    created_by: 'mike@lvlupma.com',
    hold_fee_cents: 0,
    indefinite: seed.end === null,
    billing_mode: 'keep_day_prorate',
    apply_credit: true,
    extend_membership: true,
    remove_bookings_in_window: true,
    created_at: new Date('2026-07-01T00:00:00Z'),
    updated_at: new Date('2026-07-01T00:00:00Z'),
  }] : [];
  const holds: Row[] = [];
  const bookings = [
    { id: 'b1', on: '2026-08-10', status: 'booked' },
    { id: 'b2', on: '2026-09-02', status: 'booked' },
  ];
  const seen: string[] = [];
  let seq = 0;
  const query = async (sql: string, params: unknown[] = []) => {
    seen.push(sql);
    const q = sql.toLowerCase();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };
    if (q.includes('from memberships ms') && q.includes('where ms.id = $1')) {
      return {
        rows: [{
          id: MEM, location_id: 'waunakee', plan_id: PLAN, status: 'active', program: 'taekwondo',
          family_id: '00000000-0000-4000-8000-0000000004c1', billing_cadence: 'every_4_weeks',
          plan_interval: 'every_4_weeks', amount_cents: 2800, discount_bps: 0,
          next_bill_on: '2026-08-01', paid_through_on: '2026-07-31', ends_on: null,
        }],
        rowCount: 1,
      };
    }
    if (q.includes('from membership_freezes') && /where (f\.)?membership_id = \$1/.test(q) && q.startsWith('select')) {
      return { rows: freezes.map(row => ({ ...row })), rowCount: freezes.length };
    }
    if (q.includes('family_discount_rules') || q.includes('ms.status::text = \'active\'')) {
      return { rows: [], rowCount: 0 };
    }
    if (q.includes('update bookings') || q.includes('from bookings b')) {
      const start = String(params[1] || '');
      const end = params[2] == null ? null : String(params[2]);
      const inside = bookings.filter(row => row.status === 'booked' && row.on >= start && (end == null || row.on <= end));
      if (q.includes('count(*)')) return { rows: [{ n: inside.length }], rowCount: 1 };
      for (const row of inside) row.status = 'cancelled';
      return { rows: [], rowCount: inside.length };
    }
    if (q.startsWith('insert into holds')) {
      const id = '00000000-0000-4000-8000-0000000004' + String(++seq).padStart(2, '0');
      holds.push({ id, membership_id: params[0], start_on: params[1], end_on: params[2], status: params[4] });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (q.startsWith('insert into membership_freezes')) {
      const id = '00000000-0000-4000-8000-0000000005' + String(++seq).padStart(2, '0');
      freezes.push({
        id, membership_id: params[0], hold_id: params[1], start_on: params[2], end_on: params[3],
        reason: params[4], auto_resume: params[5], status: 'active', created_by: params[6],
        hold_fee_cents: params[7] ?? 0, indefinite: params[8] ?? false, billing_mode: params[9] ?? 'keep_day_prorate',
        apply_credit: params[10] ?? true, extend_membership: params[11] ?? true,
        remove_bookings_in_window: params[12] ?? true, next_bill_before: params[13], next_bill_after: params[14],
        prepaid_extension_days: params[15] ?? 0, proration_credit_cents: params[16] ?? 0,
        resume_proration_cents: params[17] ?? 0, checkin_override: params[18] ?? false, updated_by: params[19],
        created_at: new Date(), updated_at: new Date(),
      });
      return { rows: [{ ...freezes[freezes.length - 1] }], rowCount: 1 };
    }
    if (q.startsWith('update membership_freezes')) {
      const row = freezes.find(item => item.id === params[0]);
      if (row) {
        if (q.includes('set status = $2, end_on = $3')) {
          row.status = params[1];
          row.end_on = params[2];
          row.proration_credit_cents = params[3];
          row.resume_proration_cents = params[4];
        } else if (q.includes('set status = $2, end_on = $3::date, indefinite = false')) {
          row.status = params[1];
          row.end_on = params[2];
          row.indefinite = false;
        } else if (q.includes('set end_on = $2')) {
          row.end_on = params[1];
          row.indefinite = params[2];
          row.hold_fee_cents = params[3];
          row.billing_mode = params[4];
          row.reason = params[5];
        }
        row.updated_at = new Date();
      }
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    // This member has no billing schedule. billing-schedule-db.test.ts covers the dates.
    if (q.includes('from imported_billing_schedules')) return { rows: [], rowCount: 0 };
    if (q.startsWith('update holds')) return { rows: [], rowCount: 1 };
    if (q.includes('hold-billing')) return { rows: [], rowCount: 1 };
    // billing-schedule-db.test.ts covers putting the student back to active.
    if (q.startsWith('select 1 from holds where membership_id')) return { rows: [{ '?column?': 1 }], rowCount: 1 };
    if (q.startsWith('insert into audit_log')) return { rows: [], rowCount: 1 };
    if (q.includes('from membership_transfers')) return { rows: [], rowCount: 0 };
    if (sql.includes('from school_settings')) return { rows: [], rowCount: 0 };

    throw new Error('unexpected SQL in hold-lifecycle test: ' + sql);
  };
  const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as SqlPool;
  return { pool, freezes, holds, bookings, seen, client: { query } as Sql };
}

test('preview, edit, and cancel routes are recognized', () => {
  assert.equal(isMembershipLifecyclePath('POST', ['v1', 'memberships', MEM, 'freeze', 'preview']), true);
  assert.equal(isMembershipLifecyclePath('PATCH', ['v1', 'memberships', MEM, 'freeze', FREEZE]), true);
  assert.equal(isMembershipLifecyclePath('POST', ['v1', 'memberships', MEM, 'freeze', FREEZE, 'cancel']), true);
  assert.equal(isMembershipLifecyclePath('GET', ['v1', 'memberships', MEM, 'freeze', 'preview']), false);
});

test('preview is read-only and reports proration, bookings, and family impact', async () => {
  const harness = mock();
  const res = await previewFreeze(harness.pool, admin(), MEM, {
    startOn: '2026-08-01',
    endOn: '2026-08-14',
    billingMode: 'keep_day_prorate',
    removeBookingsInWindow: true,
  });
  assert.equal(res.status, 200);
  const body = res.body as { preview: { skippedCharges: unknown[]; bookingsToRemoveCount: number; nextBillAfter: string }; readOnly: boolean; charged: boolean; sent: boolean };
  assert.equal(body.readOnly, true);
  assert.equal(body.charged, false);
  assert.equal(body.sent, false);
  assert.equal(body.preview.bookingsToRemoveCount, 1);
  assert.ok(body.preview.skippedCharges.length >= 1);
  assert.equal(harness.holds.length, 0);
  assert.equal(harness.bookings[0].status, 'booked');
  assert.equal(harness.seen.some(sql => /insert into/i.test(sql)), false);
});

test('freeze removes bookings inside the window and leaves the later one', async () => {
  const harness = mock();
  const res = await freezeMembership(harness.pool, ON, {
    actor: admin(),
    membershipId: MEM,
    startOn: '2026-08-01',
    endOn: '2026-08-20',
    reason: 'Family trip',
    billingMode: 'shift',
    removeBookingsInWindow: true,
  });
  assert.equal(res.status, 201);
  const body = res.body as { charged: boolean; sent: boolean; bookingsRemoved: number; notices: { previewOnly: boolean; sent: boolean; codes: string[] } };
  assert.equal(body.charged, false);
  assert.equal(body.sent, false);
  assert.equal(body.bookingsRemoved, 1);
  assert.equal(harness.bookings[0].status, 'cancelled');
  assert.equal(harness.bookings[1].status, 'booked');
  assert.equal(body.notices.previewOnly, true);
  assert.equal(body.notices.sent, false);
  assert.ok(body.notices.codes.includes('ret_hold_started'));
  assert.ok(harness.seen.some(sql => sql.includes('insert into audit_log')));
});

test('a future resume stays active and a past resume ends the hold', async () => {
  const future = mock({ start: '2026-12-01', end: '2027-03-01' });
  const scheduled = await resumeMembership(future.pool, ON, {
    actor: admin(), membershipId: MEM, endOn: '2027-02-01',
  });
  const scheduledBody = scheduled.body as { scheduled: boolean; resumed: boolean; freeze: { status: string } };
  assert.equal(scheduledBody.scheduled, true);
  assert.equal(scheduledBody.resumed, false);
  assert.equal(scheduledBody.freeze.status, 'active');

  const early = mock({ start: '2026-07-01', end: '2026-07-31' });
  const done = await resumeMembership(early.pool, ON, {
    actor: admin(), membershipId: MEM, endOn: '2026-07-10',
  });
  const doneBody = done.body as { resumed: boolean; charged: boolean; sent: boolean; notices: { codes: string[]; sent: boolean } };
  assert.equal(doneBody.resumed, true);
  assert.equal(doneBody.charged, false);
  assert.equal(doneBody.sent, false);
  assert.equal(early.freezes[0].status, 'ended');
  assert.ok(doneBody.notices.codes.includes('ret_hold_ending'));
});

test('edit and cancel a scheduled hold', async () => {
  const harness = mock({ start: '2027-01-05', end: '2027-02-05' });
  const edited = await patchFreeze(harness.pool, ON, {
    actor: admin(),
    membershipId: MEM,
    freezeId: FREEZE,
    endOn: '2027-02-20',
    holdFeeCents: 0,
    billingMode: 'shift',
    reason: 'Extended trip',
  });
  assert.equal(edited.status, 200);
  assert.equal((edited.body as { charged: boolean }).charged, false);
  assert.equal(harness.freezes[0].end_on, '2027-02-20');
  assert.equal(harness.freezes[0].billing_mode, 'shift');
  assert.equal(harness.freezes[0].reason, 'Extended trip');

  const cancelled = await handleMembershipLifecycle({
    method: 'POST',
    parts: ['v1', 'memberships', MEM, 'freeze', FREEZE, 'cancel'],
    actor: admin(),
    body: {},
    pool: harness.pool,
    env: ON,
  });
  assert.equal(cancelled.status, 200);
  assert.equal((cancelled.body as { cancelled: boolean; charged: boolean }).cancelled, true);
  assert.equal((cancelled.body as { charged: boolean }).charged, false);
  assert.equal(harness.freezes[0].status, 'cancelled');
});

test('overlapping holds are rejected', async () => {
  const harness = mock({ start: '2026-08-01', end: '2026-08-20' });
  await assert.rejects(
    () => freezeMembership(harness.pool, ON, {
      actor: admin(), membershipId: MEM, startOn: '2026-08-10', endOn: '2026-08-25',
    }),
    (err: { status?: number; code?: string }) => err.status === 409 && err.code === 'hold_overlap',
  );
});

test('pipeline sync and approved hold requests write a freeze shell', async () => {
  const harness = mock();
  harness.pool.query = async (sql: string, params: unknown[] = []) => {
    const q = sql.toLowerCase();
    if (q.includes('hold-billing') && q.includes('from memberships')) {
      return { rows: [{ id: MEM, location_id: 'waunakee' }], rowCount: 1 };
    }
    return harness.client.query(sql, params);
  };
  const synced = await syncPipelineHold(harness.pool, {
    memberId: '00000000-0000-4000-8000-000000000499',
    actorEmail: 'mike@lvlupma.com',
    action: 'hold',
    reason: 'travel',
    resumeOn: '2026-09-01',
    today: '2026-08-01',
  });
  assert.ok(synced.freezeId);
  const freezeId = await recordApprovedHoldFreeze(harness.client, {
    membershipId: MEM,
    holdId: '00000000-0000-4000-8000-0000000004h9',
    locationId: 'waunakee',
    startOn: '2026-08-01',
    endOn: '2026-08-31',
    reason: 'schedule',
    actorEmail: 'mike@lvlupma.com',
  });
  assert.ok(freezeId);
  assert.equal(harness.freezes.some(row => row.reason === 'schedule'), true);
});

test('cancelFreeze voids a scheduled hold', async () => {
  const harness = mock({ start: '2027-03-01', end: '2027-03-31' });
  const res = await cancelFreeze(harness.pool, ON, { actor: admin(), membershipId: MEM, freezeId: FREEZE });
  assert.equal((res.body as { cancelled: boolean; charged: boolean }).cancelled, true);
  assert.equal((res.body as { charged: boolean }).charged, false);
  assert.equal(harness.freezes[0].status, 'cancelled');
});
