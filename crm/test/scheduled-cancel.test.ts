/**
 * Future-dated cancellations and the hold/cancel approval queue.
 * DB-free: an in-memory pg mock. No Firebase, no GymDesk, no invoice, no charge.
 *
 * Proves schedule, change, undo, and execute; cancel anytime with no notice;
 * billing stops on the effective date; the flag-off form path persists nothing;
 * approve/deny writes an audit row; an approved cancel becomes a scheduled cancel;
 * an approved hold pauses drafts only on the requested dates.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { billingDecision, HOLD_FEE_OFF } from '../src/holds.ts';
import { tuitionDraftDays, type TuitionHold, type TuitionMembership } from '../src/scheduled-tuition.ts';
import {
  changeScheduledCancellation,
  decideHoldCancelRequest,
  earliestCancelOn,
  executeDueCancellations,
  handleHoldCancelStaff,
  holdCancelWriteDestination,
  isHoldCancelStaffPath,
  isPublicHoldCancelPath,
  listHoldCancelQueue,
  listUpcomingCancellations,
  noticePolicyFromEnv,
  priorHoldDaysBefore,
  scheduleCancellation,
  scheduledCancelForMembership,
  submitHoldCancelRequest,
  undoScheduledCancellation,
  type HoldCancelEnv,
} from '../src/scheduled-cancel.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';

const OFF: HoldCancelEnv = { HOLD_CANCEL_CRM_ENABLED: '0' };
const ON: HoldCancelEnv = { HOLD_CANCEL_CRM_ENABLED: '1' };
const TODAY = '2026-12-08';
const MEM = '00000000-0000-4000-8000-0000000000a1';
const MEM_V = '00000000-0000-4000-8000-0000000000a2';
const MEMBER = '00000000-0000-4000-8000-0000000000b1';

type Row = Record<string, any>;

function actor(role: Actor['role'], locations: string[]): Actor {
  return {
    role,
    email: role === 'admin' ? 'owner@example.test' : 'lead@example.test',
    locationIds: locations,
    familyIds: [],
    memberId: null,
    canFinance: false,
    exp: 4_000_000_000,
  };
}

const lead = actor('staff', ['waunakee', 'eastmad']);
const veronaOnly = actor('staff', ['verona']);
const admin = actor('admin', []);
const guardian: Actor = { ...actor('guardian', []), familyIds: ['fam-sample'], email: 'guardian@example.test' };

function makeMock(seed: { memberships?: Row[]; holds?: Row[]; links?: Array<{ member_id: string; membership_id: string }> } = {}) {
  const memberships: Row[] = (seed.memberships ?? []).map(row => ({ ...row }));
  const holds: Row[] = (seed.holds ?? []).map(row => ({ ...row }));
  const links = (seed.links ?? []).map(row => ({ ...row }));
  const scheduled: Row[] = [];
  const requests: Row[] = [];
  const audits: Row[] = [];
  const seenSql: string[] = [];
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };

    // Billing dates, freezes, and the student's own status are covered on a real database
    // in billing-schedule-db.test.ts.
    if (q.includes('left join plans') || q.includes('from memberships ms where ms.id') || q.includes('set next_bill_on = null') || q.includes('set rate_kept') || q.includes('prior_next_bill_on') || q.includes('set crm_next_bill_on = null') || q.includes('set next_bill_on = $2') || q.includes('set crm_next_bill_on = $2')) {
      // Handled below. These reads name the billing schedule only as a subquery.
    } else if (/^(update|select)[^]*(imported_billing_schedules|recurring_billing_items|membership_freezes)/.test(q) || q.startsWith('update members m')
      || q.startsWith('update holds') || q.includes('update family_holds')) return { rows: [], rowCount: 0 };
    if (q.startsWith('insert into scheduled_cancellations')) {
      const membership_id = params[0];
      const location_id = params[1];
      const received_on = params[2];
      const earliest_completion_on = params[3];
      const desk = params.length <= 9;
      const effective_on = desk ? params[3] : params[4];
      const row = {
        id: uuid(), membership_id, location_id, received_on, earliest_completion_on, effective_on,
        status: 'scheduled',
        reason: desk ? params[4] : params[5],
        notice_days: desk ? 0 : params[6],
        notice_anchor: desk ? 'request' : params[7],
        prorate_final: desk ? false : params[8],
        prior_hold_days: desk ? 0 : params[9],
        resume_status: desk ? params[5] : params[10],
        prior_ends_on: desk ? params[6] : params[11],
        source: desk ? 'staff' : params[12],
        request_id: desk ? null : params[13],
        created_by: desk ? params[7] : params[14],
      };
      scheduled.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (q.startsWith('insert into hold_cancel_requests')) {
      const [kind, membership_id, location_id, received_on, earliest_completion_on, requested_on, hold_end_on, reason, agreement_version, source, student_name, email, member_id, match_status, fingerprint, review_reason] = params;
      const row = {
        id: uuid(), kind, membership_id, location_id, received_on, earliest_completion_on,
        requested_on, hold_end_on, reason, status: 'pending', agreement_version, source,
        student_name, email, member_id, match_status, fingerprint, review_reason,
        auto_processed: false, last_day: null, scheduled_cancellation_id: null,
        decided_by: null, created_at: new Date().toISOString(),
      };
      requests.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (q.startsWith('insert into holds')) {
      const [membership_id, start_on, end_on, reason, status, note] = params;
      const row = { id: uuid(), membership_id, start_on, end_on, reason, status, note };
      holds.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (q.startsWith('insert into membership_freezes')) {
      return { rows: [{ id: uuid() }], rowCount: 1 };
    }
    if (q.startsWith('insert into audit_log')) {
      audits.push({ actor_email: params[0], action: params[1], entity_type: params[2], entity_id: params[3], location_id: params[4] });
      return { rows: [], rowCount: 1 };
    }
    if (q.includes("set status = 'pending_cancel'") || q.includes('set status = \'pending_cancel\'')) {
      const row = memberships.find(item => item.id === params[0]);
      if (row) { row.status = 'pending_cancel'; row.ends_on = params[1]; }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('ends_on = greatest') && q.includes('pending_cancel')) {
      const row = memberships.find(item => item.id === params[0]);
      if (row) { row.status = 'pending_cancel'; row.ends_on = params[1]; }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('set ends_on = $2') && q.includes("status = 'pending_cancel'")) {
      const row = memberships.find(item => item.id === params[0] && item.status === 'pending_cancel');
      if (row) row.ends_on = params[1];
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('set status = $2, ends_on = $3')) {
      const row = memberships.find(item => item.id === params[0] && item.status === 'pending_cancel');
      if (row) { row.status = params[1]; row.ends_on = params[2]; }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (q.includes("set status = 'cancelled'")) {
      const row = memberships.find(item => item.id === params[0]);
      if (row) { row.status = 'cancelled'; row.next_bill_on = null; row.ends_on = params[1]; }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('set effective_on = $2')) {
      const row = scheduled.find(item => item.id === params[0] && item.status === 'scheduled');
      if (row) row.effective_on = params[1];
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (q.includes("set status = 'withdrawn'")) {
      const row = scheduled.find(item => item.id === params[0] && item.status === 'scheduled');
      if (row) row.status = 'withdrawn';
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (q.includes("set status = 'executed'")) {
      const row = scheduled.find(item => item.membership_id === params[0] && item.status === 'scheduled');
      if (row) row.status = 'executed';
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (q.includes("set status = 'denied'")) {
      const row = requests.find(item => item.id === params[0] && item.status === 'pending');
      if (row) { row.status = 'denied'; row.decided_by = params[1]; row.decision_note = params[2]; }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (q.includes("set status = 'approved'") && q.includes('scheduled_cancellation_id = $5')) {
      const row = requests.find(item => item.id === params[0] && item.status === 'pending');
      if (row) {
        row.status = 'approved';
        row.decided_by = params[1];
        row.membership_id = params[3];
        row.scheduled_cancellation_id = params[4];
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (q.includes("set status = 'approved'") && q.includes('hold_id = $5')) {
      const row = requests.find(item => item.id === params[0] && item.status === 'pending');
      if (row) {
        row.status = 'approved';
        row.decided_by = params[1];
        row.membership_id = params[3];
        row.hold_id = params[4];
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('from memberships ms') && q.includes('join membership_members') && q.includes('where ms.id')) {
      const membership = memberships.find(item => item.id === params[0]);
      const linked = links.filter(link => link.membership_id === params[0]);
      const rows = (linked.length ? linked : [{ member_id: MEMBER, membership_id: params[0] }]).map(link => membership ? {
        membership_id: membership.id, member_id: link.member_id, location_id: membership.location_id, status: membership.status,
      } : null).filter(Boolean);
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from members m') && q.includes('guardian_families')) {
      return { rows: [], rowCount: 0 };
    }
    if (q.includes('from memberships ms') && q.includes('membership_members')) {
      const rows = links.filter(link => link.member_id === params[0]).map(link => {
        const membership = memberships.find(item => item.id === link.membership_id);
        return membership ? { id: membership.id, location_id: membership.location_id } : null;
      }).filter(Boolean);
      return { rows, rowCount: rows.length };
    }
    if (q.includes('select status::text as status from memberships')) {
      const row = memberships.find(item => item.id === params[0]);
      return { rows: row ? [{ status: row.status }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('select status::text as status, ends_on::text as ends_on, location_id from memberships')) {
      const row = memberships.find(item => item.id === params[0]);
      return { rows: row ? [{ status: row.status, ends_on: row.ends_on, location_id: row.location_id }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('from memberships') && q.includes('where id = $1')) {
      const row = memberships.find(item => item.id === params[0]);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('from holds') && q.includes("status in ('approved', 'active', 'ended')")) {
      const rows = holds.filter(item => item.membership_id === params[0] && ['approved', 'active', 'ended'].includes(item.status));
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from scheduled_cancellations') && q.includes('membership_id = $1 and status = \'scheduled\'')) {
      const rows = scheduled.filter(item => item.membership_id === params[0] && item.status === 'scheduled');
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from scheduled_cancellations') && q.includes('effective_on <= $1')) {
      const rows = scheduled.filter(item => item.status === 'scheduled' && String(item.effective_on) <= String(params[0]));
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from scheduled_cancellations') && q.includes("where status = 'scheduled'")) {
      const rows = scheduled.filter(item => item.status === 'scheduled');
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from hold_cancel_requests') && q.includes('fingerprint')) {
      const rows = requests.filter(item => item.fingerprint === params[0] && (item.status === 'pending' || item.status === 'approved'));
      return { rows: rows.slice(0, 1).map(row => ({ ...row })), rowCount: rows.length ? 1 : 0 };
    }
    if (q.includes('from hold_cancel_requests') && q.includes('where id = $1')) {
      const row = requests.find(item => item.id === params[0]);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('from hold_cancel_requests')) {
      return { rows: requests.map(row => ({ ...row })), rowCount: requests.length };
    }
    if (q.startsWith('update hold_cancel_requests') && q.includes('auto_processed')) {
      const row = requests.find(item => item.id === params[0]);
      if (row) {
        row.status = 'approved';
        row.auto_processed = true;
        row.decided_by = 'hold-cancel-form';
        row.membership_id = params[1];
        row.member_id = params[2];
        row.scheduled_cancellation_id = params[3];
        row.last_day = params[4];
        if (params[5]) { row.earliest_completion_on = params[5]; row.requested_on = params[5]; }
        row.review_reason = null;
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (q.startsWith('update hold_cancel_requests') && q.includes('review_reason')) {
      const row = requests.find(item => item.id === params[0]);
      if (row) row.review_reason = params[1] || (q.includes('not_monthly') ? 'not_monthly' : 'not_cancellable');
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (q.startsWith('update hold_cancel_requests') && q.includes("status = 'withdrawn'")) {
      const row = requests.find(item => item.id === params[0]);
      if (row) { row.status = 'withdrawn'; row.decided_by = params[1]; }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('hold-billing')) return { rows: [], rowCount: 0 };
    if (sql.includes('from school_settings')) return { rows: [], rowCount: 0 };
    if (sql.includes('from intro_credits')) return { rows: [], rowCount: 0 };
    if (q.includes('from memberships ms') && q.includes('left join plans')) {
      const row = memberships.find(item => item.id === params[0]);
      return { rows: row ? [{ paid_through_on: row.paid_through_on || null, next_bill_on: row.next_bill_on || null, billing_cadence: row.billing_cadence || 'monthly', interval: 'monthly', schedule_paid: row.paid_through_on || null, schedule_next: row.next_bill_on || null }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('from memberships ms where ms.id')) {
      const row = memberships.find(item => item.id === params[0]);
      return { rows: row ? [{ next_bill_on: row.next_bill_on || null, schedule_next: row.next_bill_on || null }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('set next_bill_on = null') || q.includes('set crm_next_bill_on = null') || q.includes('set rate_kept') || q.includes('prior_next_bill_on')) {
      const row = memberships.find(item => item.id === params[0]);
      if (row && q.includes('next_bill_on = null')) row.next_bill_on = null;
      if (row && q.includes('rate_kept = false')) row.rate_kept = false;
      if (row && q.includes('rate_kept = true')) row.rate_kept = true;
      if (q.includes('prior_next_bill_on')) {
        const open = scheduled.find(item => item.id === params[0]);
        if (open) { open.prior_next_bill_on = params[1]; open.prior_schedule_next_bill_on = params[2]; }
      }
      return { rows: [], rowCount: 1 };
    }
    if (q.includes('set next_bill_on = $2') || q.includes('set crm_next_bill_on = $2')) {
      const row = memberships.find(item => item.id === params[0]);
      if (row && q.includes('memberships')) row.next_bill_on = params[1];
      return { rows: [], rowCount: 1 };
    }

    throw new Error('unexpected SQL in scheduled-cancel test: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, seenSql, memberships, holds, scheduled, requests, audits };
}

function baseMemberships() {
  return [
    { id: MEM, location_id: 'waunakee', status: 'active', next_bill_on: '2026-12-08', paid_through_on: '2026-12-07', billing_cadence: 'monthly', ends_on: null },
    { id: MEM_V, location_id: 'verona', status: 'active', next_bill_on: '2026-12-08', paid_through_on: '2026-12-07', billing_cadence: 'monthly', ends_on: null },
  ];
}

function moneySql(seen: string[]) {
  return seen.some(sql => /insert into invoices|insert into charges|authorize|gateway|refundtransaction/i.test(sql));
}

test('notice policy defaults to the written request and stays configurable', () => {
  assert.equal(holdCancelWriteDestination(OFF), 'firebase');
  assert.equal(holdCancelWriteDestination(ON), 'crm');
  assert.equal(holdCancelWriteDestination(undefined), 'firebase');
  const policy = noticePolicyFromEnv(undefined);
  assert.equal(policy.noticeDays, 0);
  assert.equal(policy.anchor, 'request');
  assert.equal(policy.holdDaysExtendNotice, false);
  assert.equal(policy.prorateFinalCharge, false);
  assert.equal(noticePolicyFromEnv({ HOLD_CANCEL_NOTICE_DAYS: 'nope' }).noticeDays, 0);
  assert.equal(noticePolicyFromEnv({ HOLD_CANCEL_NOTICE_ANCHOR: 'later' }).anchor, 'request');
  const fromRequest = earliestCancelOn({ receivedOn: '2026-12-08', approvedOn: '2026-12-20', policy });
  assert.equal(fromRequest.earliestOn, '2026-12-08');
  assert.equal(fromRequest.anchorOn, '2026-12-08');
  const fromApproval = earliestCancelOn({
    receivedOn: '2026-12-08',
    approvedOn: '2026-12-20',
    policy: { ...policy, anchor: 'approval' },
  });
  assert.equal(fromApproval.earliestOn, '2026-12-20');
  assert.equal(priorHoldDaysBefore('2026-12-08', [
    { startOn: '2026-11-01', endOn: '2026-11-10', status: 'ended' },
    { startOn: '2026-12-20', endOn: '2026-12-31', status: 'approved' },
  ]), 10);
  const extended = earliestCancelOn({
    receivedOn: '2026-12-08',
    priorHoldDays: 10,
    policy: { ...policy, holdDaysExtendNotice: true },
  });
  assert.equal(extended.earliestOn, '2026-12-18');
  assert.equal(extended.holdDaysAdded, 10);
});

test('the flag-off form path persists nothing and names Firebase as the destination', async () => {
  const mock = makeMock({ memberships: baseMemberships() });
  const res = await submitHoldCancelRequest(mock.pool, OFF, {
    kind: 'cancel',
    locationId: 'waunakee',
    membershipId: MEM,
    reason: 'Moving away',
    today: TODAY,
  });
  assert.equal(res.status, 503);
  const body = res.body as { destination: string; persisted: boolean; error: { code: string } };
  assert.equal(body.destination, 'firebase');
  assert.equal(body.persisted, false);
  assert.equal(body.error.code, 'hold_cancel_crm_disabled');
  assert.equal(mock.requests.length, 0);
  assert.equal(mock.scheduled.length, 0);
  assert.equal(mock.seenSql.length, 0);
  const scheduled = await scheduleCancellation(mock.pool, OFF, {
    actor: lead, membershipId: MEM, effectiveOn: '2027-02-01', today: TODAY,
  });
  assert.equal(scheduled.status, 503);
  assert.equal(mock.memberships[0].status, 'active');
  assert.equal(moneySql(mock.seenSql), false);
});

test('schedule, change, undo, and execute a future cancel', async () => {
  const mock = makeMock({ memberships: baseMemberships() });
  const tooSoon = await scheduleCancellation(mock.pool, ON, {
    actor: lead, membershipId: MEM, receivedOn: TODAY, effectiveOn: '2026-12-01', today: TODAY, reason: 'Moving away',
  });
  assert.equal(tooSoon.status, 400);
  assert.equal((tooSoon.body as { error: { code: string } }).error.code, 'notice_not_met');
  assert.equal(mock.scheduled.length, 0);
  assert.equal(mock.memberships[0].status, 'active');

  const created = await scheduleCancellation(mock.pool, ON, {
    actor: lead, membershipId: MEM, receivedOn: TODAY, effectiveOn: '2027-02-01', today: TODAY, reason: 'Moving away',
  });
  assert.equal(created.status, 201);
  const cancellation = (created.body as { cancellation: Row }).cancellation;
  assert.equal(cancellation.earliestOn, '2026-12-09');
  assert.equal(cancellation.effectiveOn, '2027-02-01');
  assert.equal(cancellation.billingStopsOn, '2027-02-01');
  assert.equal(cancellation.invoiceCreated, false);
  assert.equal(cancellation.charged, false);
  assert.equal(cancellation.finalCharge, 'none');
  assert.equal(mock.memberships[0].status, 'pending_cancel');
  assert.equal(mock.memberships[0].ends_on, '2027-01-31');
  assert.equal(mock.memberships[0].next_bill_on, null);

  const earlyChange = await changeScheduledCancellation(mock.pool, ON, {
    actor: lead, membershipId: MEM, effectiveOn: '2026-12-01', today: TODAY,
  });
  assert.equal(earlyChange.status, 400);

  const changed = await changeScheduledCancellation(mock.pool, ON, {
    actor: lead, membershipId: MEM, effectiveOn: '2027-03-01', today: TODAY,
  });
  assert.equal(changed.status, 200);
  assert.equal((changed.body as { cancellation: Row }).cancellation.effectiveOn, '2027-03-01');
  assert.equal(mock.memberships[0].ends_on, '2027-02-28');
  assert.equal(mock.scheduled.filter(row => row.status === 'scheduled').length, 1);

  const undone = await undoScheduledCancellation(mock.pool, ON, { actor: lead, membershipId: MEM, today: TODAY });
  assert.equal(undone.status, 200);
  assert.equal((undone.body as { status: string }).status, 'withdrawn');
  assert.equal(mock.memberships[0].status, 'active');
  assert.equal(mock.memberships[0].ends_on, null);
  assert.equal(mock.scheduled.filter(row => row.status === 'scheduled').length, 0);

  await scheduleCancellation(mock.pool, ON, {
    actor: lead, membershipId: MEM, receivedOn: TODAY, effectiveOn: '2027-02-01', today: TODAY,
  });
  const lateUndo = await undoScheduledCancellation(mock.pool, ON, {
    actor: lead, membershipId: MEM, today: '2027-02-01',
  });
  assert.equal(lateUndo.status, 409);
  assert.equal(mock.memberships[0].status, 'pending_cancel');

  const run = await executeDueCancellations(mock.pool, ON, { actor: admin, asOf: '2027-02-01' });
  assert.equal(run.status, 200);
  const executed = (run.body as { executed: Row[]; invoiceCreated: boolean; charged: boolean }).executed;
  assert.equal(executed.length, 1);
  assert.equal(executed[0].membershipStatus, 'cancelled');
  assert.equal(executed[0].nextBillOn, null);
  assert.equal(executed[0].invoiceCreated, false);
  assert.equal((run.body as { charged: boolean }).charged, false);
  assert.equal(mock.memberships[0].status, 'cancelled');
  assert.equal(mock.memberships[0].next_bill_on, null);

  const again = await executeDueCancellations(mock.pool, ON, { actor: admin, asOf: '2027-02-01' });
  assert.equal((again.body as { count: number }).count, 0);
  const list = await listUpcomingCancellations(mock.pool, lead);
  assert.equal((list.body as { cancellations: unknown[] }).cancellations.length, 0);
  const profile = await scheduledCancelForMembership(mock.pool, lead, MEM);
  assert.equal((profile.body as { scheduled: boolean }).scheduled, false);
  assert.equal(moneySql(mock.seenSql), false);
  assert.ok(mock.audits.some(row => row.action === 'cancel_scheduled'));
  assert.ok(mock.audits.some(row => row.action === 'cancel_changed'));
  assert.ok(mock.audits.some(row => row.action === 'cancel_withdrawn'));
  assert.ok(mock.audits.some(row => row.action === 'cancel_executed'));
});

test('billing continues through notice and stops on the effective date', () => {
  const during = billingDecision({
    on: '2027-01-07', status: 'pending_cancel', biller: 'lvlup', nextBillOn: '2027-01-07',
    paidThroughOn: null, hold: null, cancelReceivedOn: TODAY, cancelEffectiveOn: '2027-02-02', holdFee: HOLD_FEE_OFF,
  });
  assert.equal(during.bill, true);
  const stopped = billingDecision({
    ...{
      on: '2027-02-02', status: 'pending_cancel' as const, biller: 'lvlup' as const, nextBillOn: '2027-02-02',
      paidThroughOn: null, hold: null, cancelReceivedOn: TODAY, cancelEffectiveOn: '2027-02-02', holdFee: HOLD_FEE_OFF,
    },
  });
  assert.equal(stopped.reason, 'notice_complete');
  const row: TuitionMembership = {
    id: MEM,
    locationId: 'waunakee',
    status: 'pending_cancel',
    anchor: '2026-11-10',
    cadence: 'every_4_weeks',
    amountCents: 10000,
    cancelEffectiveOn: '2027-01-07',
  };
  const days = tuitionDraftDays(row, '2026-12-01', '2027-03-01');
  assert.deepEqual(days, ['2026-12-08', '2027-01-05']);
  assert.equal(days.includes('2027-01-07'), false);
  assert.equal(days.includes('2027-02-02'), false);
});

test('prior hold days are recorded and do not move the default notice date', async () => {
  const mock = makeMock({
    memberships: baseMemberships(),
    holds: [
      { membership_id: MEM, start_on: '2026-11-01', end_on: '2026-11-10', status: 'ended' },
      { membership_id: MEM_V, start_on: '2026-11-01', end_on: '2026-11-10', status: 'ended' },
    ],
  });
  const created = await scheduleCancellation(mock.pool, ON, {
    actor: lead, membershipId: MEM, receivedOn: TODAY, effectiveOn: '2027-01-07', today: TODAY,
  });
  assert.equal(created.status, 201);
  const cancellation = (created.body as { cancellation: Row }).cancellation;
  assert.equal(cancellation.earliestOn, '2026-12-09');
  assert.equal(cancellation.notice.priorHoldDays, 10);
  const extended = await scheduleCancellation(mock.pool, { ...ON, HOLD_CANCEL_HOLD_DAYS_EXTEND: '1' }, {
    actor: admin, membershipId: MEM_V, receivedOn: TODAY, effectiveOn: '2027-01-17', today: TODAY,
  });
  assert.equal(extended.status, 201);
  assert.equal((extended.body as { cancellation: Row }).cancellation.earliestOn, '2026-12-18');
});

test('a prorated final charge stays deferred and creates no invoice', async () => {
  const mock = makeMock({ memberships: baseMemberships() });
  const created = await scheduleCancellation(mock.pool, { ...ON, HOLD_CANCEL_PRORATE_FINAL: '1' }, {
    actor: lead, membershipId: MEM, effectiveOn: '2027-02-01', today: TODAY,
  });
  assert.equal((created.body as { cancellation: Row }).cancellation.finalCharge, 'deferred');
  assert.equal((created.body as { cancellation: Row }).cancellation.invoiceCreated, false);
  const run = await executeDueCancellations(mock.pool, { ...ON, HOLD_CANCEL_PRORATE_FINAL: '1' }, {
    actor: admin, asOf: '2027-02-01',
  });
  assert.equal((run.body as { executed: Row[] }).executed[0].finalCharge, 'deferred');
  assert.equal((run.body as { invoiceCreated: boolean }).invoiceCreated, false);
  assert.equal(moneySql(mock.seenSql), false);
});

test('the approval queue approves a cancel into a scheduled cancel and denies with an audit', async () => {
  const mock = makeMock({ memberships: baseMemberships(), links: [{ member_id: MEMBER, membership_id: MEM }] });
  const filed = await submitHoldCancelRequest(mock.pool, ON, {
    kind: 'cancel',
    locationId: 'waunakee',
    membershipId: MEM,
    receivedOn: TODAY,
    effectiveOn: '2027-02-01',
    reason: 'Moving away',
    agreementVersion: '2026-11-07-notice-clock',
    today: TODAY,
  });
  assert.equal(filed.status, 201);
  assert.equal((filed.body as { destination: string; persisted: boolean }).destination, 'crm');
  assert.equal((filed.body as { processed: string }).processed, 'cancelled');
  assert.equal(mock.memberships[0].status, 'pending_cancel');
  assert.equal(mock.memberships[0].next_bill_on, null);
  const requestId = (filed.body as { request: { id: string; status: string } }).request.id;
  assert.equal((filed.body as { request: { status: string; autoProcessed: boolean } }).request.status, 'approved');
  assert.equal((filed.body as { request: { autoProcessed: boolean } }).request.autoProcessed, true);

  const queued = await listHoldCancelQueue(mock.pool, lead);
  assert.equal((queued.body as { requests: Row[] }).requests.length, 1);
  assert.equal((queued.body as { requests: Row[] }).requests[0].kind, 'cancel');

  const hidden = await listHoldCancelQueue(mock.pool, veronaOnly);
  assert.equal((hidden.body as { requests: unknown[] }).requests.length, 0);

  const again = await decideHoldCancelRequest(mock.pool, ON, {
    actor: lead, requestId, decision: 'approved', today: TODAY, note: 'Notice checked',
  });
  assert.equal(again.status, 409);
  assert.equal(mock.memberships[0].status, 'pending_cancel');
  assert.ok(mock.audits.some(row => row.action === 'hold_cancel_auto_cancelled' && row.entity_id === requestId));

  const profile = await scheduledCancelForMembership(mock.pool, lead, MEM);
  assert.equal((profile.body as { scheduled: boolean; billingStopsOn: string }).scheduled, true);
  assert.equal((profile.body as { billingStopsOn: string }).billingStopsOn, '2026-12-09');
  const onMember = await handleHoldCancelStaff({
    method: 'GET',
    parts: ['v1', 'members', MEMBER, 'scheduled-cancel'],
    actor: lead,
    body: {},
    pool: mock.pool,
    env: ON,
    today: TODAY,
  });
  assert.equal(onMember.status, 200);
  assert.equal((onMember.body as { cancels: Array<{ scheduled: boolean }> }).cancels[0].scheduled, true);

  const other = await submitHoldCancelRequest(mock.pool, ON, {
    kind: 'cancel', locationId: 'verona', reason: 'Schedule conflict', today: TODAY,
  });
  const otherId = (other.body as { request: { id: string } }).request.id;
  const needsLink = await decideHoldCancelRequest(mock.pool, ON, {
    actor: admin, requestId: otherId, decision: 'approved', today: TODAY,
  });
  assert.equal(needsLink.status, 409);
  const denied = await decideHoldCancelRequest(mock.pool, ON, {
    actor: admin, requestId: otherId, decision: 'denied', today: TODAY, note: 'Keep them training',
  });
  assert.equal(denied.status, 200);
  assert.equal((denied.body as { request: { status: string }; cancellation: null }).request.status, 'denied');
  assert.equal((denied.body as { cancellation: null }).cancellation, null);
  assert.ok(mock.audits.some(row => row.action === 'hold_cancel_denied' && row.entity_id === otherId));
  assert.equal(mock.memberships[1].status, 'active');
});

test('approving a hold pauses billing on the requested dates and resumes after', async () => {
  const mock = makeMock({ memberships: baseMemberships() });
  const filed = await submitHoldCancelRequest(mock.pool, ON, {
    kind: 'hold',
    locationId: 'waunakee',
    membershipId: MEM,
    holdStart: '2027-01-01',
    holdEnd: '2027-01-31',
    reason: 'Travel',
    today: TODAY,
  });
  const requestId = (filed.body as { request: { id: string } }).request.id;
  const approved = await decideHoldCancelRequest(mock.pool, ON, {
    actor: lead, requestId, decision: 'approved', today: TODAY,
  });
  assert.equal(approved.status, 200);
  const hold = (approved.body as { hold: Row }).hold;
  assert.equal(hold.status, 'approved');
  assert.equal(hold.startOn, '2027-01-01');
  assert.equal(hold.endOn, '2027-01-31');
  assert.equal(hold.billingPaused, true);
  assert.equal(hold.feeCents, null);
  assert.equal(hold.invoiceCreated, false);
  assert.equal(mock.memberships[0].status, 'active');
  const tuitionHolds: TuitionHold[] = mock.holds.map(row => ({
    membershipId: String(row.membership_id),
    startOn: String(row.start_on),
    endOn: String(row.end_on),
    status: String(row.status),
  }));
  const row: TuitionMembership = {
    id: MEM,
    locationId: 'waunakee',
    status: 'active',
    anchor: '2026-11-10',
    cadence: 'every_4_weeks',
    amountCents: 10000,
  };
  assert.deepEqual(tuitionDraftDays(row, '2026-12-01', '2027-03-01', tuitionHolds), ['2026-12-08', '2027-02-02']);
  const past = await submitHoldCancelRequest(mock.pool, ON, {
    kind: 'hold', locationId: 'waunakee', membershipId: MEM, holdStart: '2026-12-01', holdEnd: '2026-12-20', reason: 'Travel', today: TODAY,
  });
  assert.equal(past.status, 400);
  assert.equal(moneySql(mock.seenSql), false);
});

test('staff routes reject a guardian, another school, a phone, and a card', async () => {
  const mock = makeMock({ memberships: baseMemberships() });
  const guardianRes = await scheduleCancellation(mock.pool, ON, { actor: guardian, membershipId: MEM, effectiveOn: '2027-02-01', today: TODAY });
  assert.equal(guardianRes.status, 403);
  const signedOut = await scheduleCancellation(mock.pool, ON, { actor: null, membershipId: MEM, effectiveOn: '2027-02-01', today: TODAY });
  assert.equal(signedOut.status, 401);
  const outside = await scheduleCancellation(mock.pool, ON, {
    actor: veronaOnly, membershipId: MEM, effectiveOn: '2027-02-01', today: TODAY,
  });
  assert.equal(outside.status, 404);
  const phone = await submitHoldCancelRequest(mock.pool, ON, {
    kind: 'cancel', locationId: 'waunakee', membershipId: MEM, reason: 'Call 6085551212', today: TODAY,
  });
  assert.equal(phone.status, 400);
  assert.equal((phone.body as { error: { code: string } }).error.code, 'phone_not_accepted');
  const card = await submitHoldCancelRequest(mock.pool, ON, {
    kind: 'cancel', locationId: 'waunakee', membershipId: MEM, reason: 'Moving away', cardNumber: 'no', today: TODAY,
  });
  assert.equal(card.status, 400);
  assert.equal((card.body as { error: { code: string } }).error.code, 'card_not_allowed');
  assert.equal(mock.scheduled.length, 0);
  assert.equal(mock.requests.length, 0);
  assert.equal(isPublicHoldCancelPath('POST', ['v1', 'public', 'hold-cancel']), true);
  assert.equal(isHoldCancelStaffPath('POST', ['v1', 'memberships', MEM, 'cancel-schedule']), true);
  assert.equal(isHoldCancelStaffPath('POST', ['v1', 'memberships', MEM, 'cancel-schedule', 'undo']), true);
  assert.equal(isHoldCancelStaffPath('GET', ['v1', 'scheduled-cancellations']), true);
  assert.equal(isHoldCancelStaffPath('POST', ['v1', 'memberships', MEM, 'freeze']), false);
});

test('the migration stays in the repo and the flag ships off', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const sql = readFileSync(join(root, 'migrations/111_scheduled_cancellations.sql'), 'utf8');
  const intake = readFileSync(join(root, 'migrations/316_hold_cancel_intake.sql'), 'utf8');
  assert.match(sql, /scheduled_cancellations/);
  assert.match(sql, /hold_cancel_requests/);
  assert.match(intake, /fingerprint/);
  assert.match(intake, /hold_cancel_confirm/);
  assert.match(sql, /xxyndswrierztzdbjvrd/);
  assert.match(sql, /do not apply/i);
  assert.equal(sql.includes('@gmail.com'), false);
  const sandbox = readFileSync(join(root, 'worker/wrangler.jsonc'), 'utf8');
  const example = readFileSync(join(root, 'worker/wrangler.production.jsonc.example'), 'utf8');
  assert.match(sandbox, /"HOLD_CANCEL_CRM_ENABLED": "0"/);
  assert.match(example, /"HOLD_CANCEL_CRM_ENABLED": "0"/);
  assert.match(sandbox, /"HOLD_CANCEL_PRORATE_FINAL": "0"/);
  assert.match(sandbox, /"HOLD_CANCEL_NOTICE_ANCHOR": "request"/);
});
