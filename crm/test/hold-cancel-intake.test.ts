/**
 * Public hold/cancel intake: match by school + email + name, auto-cancel a
 * matched monthly plan, leave holds and unmatched rows for review, and treat a
 * second submit as the same request. Mocks only. No production writes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cancelConfirmEmail } from '../src/member-automation-words.ts';
import { matchHoldCancelStudent, parseHoldCancelIntake, requestFingerprint, schoolFromForm } from '../src/hold-cancel-intake.ts';
import { submitHoldCancelRequest, withdrawHoldCancelRequest, type HoldCancelEnv } from '../src/scheduled-cancel.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';

const ON: HoldCancelEnv = { HOLD_CANCEL_CRM_ENABLED: '1' };
const TODAY = '2027-01-01';
const MEM = '00000000-0000-4000-8000-0000000000a1';
const MEM2 = '00000000-0000-4000-8000-0000000000a2';
const MEMBER = '00000000-0000-4000-8000-0000000000b1';
const MEMBER2 = '00000000-0000-4000-8000-0000000000b2';

const lead: Actor = {
  role: 'staff', email: 'lead@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 4_000_000_000,
};

type Row = Record<string, any>;

function makeWorld(seed: { people?: Row[]; memberships?: Row[] } = {}) {
  const people = (seed.people ?? []).map(row => ({ ...row }));
  const memberships = (seed.memberships ?? []).map(row => ({ ...row }));
  const requests: Row[] = [];
  const scheduled: Row[] = [];
  const audits: Row[] = [];
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');

  const query = async (sql: string, params: unknown[] = []) => {
    const q = sql.toLowerCase();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };
    if (q.includes('from members m') && q.includes('guardian_families')) {
      const rows = people.filter(row => row.location_id === params[0] && row.email === params[1]);
      return { rows, rowCount: rows.length };
    }
    if (q.includes('left join plans')) {
      const row = memberships.find(item => item.id === params[0]);
      return { rows: row ? [{ paid_through_on: row.paid_through_on, next_bill_on: row.next_bill_on, billing_cadence: row.billing_cadence, interval: row.billing_cadence, schedule_paid: row.paid_through_on, schedule_next: row.next_bill_on }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('from memberships ms') && q.includes('where ms.id')) {
      const membership = memberships.find(item => item.id === params[0]);
      const person = people.find(item => item.membership_id === params[0]);
      const rows = membership ? [{ membership_id: membership.id, member_id: person?.member_id || MEMBER, location_id: membership.location_id, status: membership.status }] : [];
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from memberships ms') && q.includes('membership_members')) {
      const person = people.find(item => item.member_id === params[0]);
      const membership = memberships.find(item => item.id === person?.membership_id);
      const rows = membership ? [{ id: membership.id, location_id: membership.location_id }] : [];
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from memberships ms where ms.id')) {
      const row = memberships.find(item => item.id === params[0]);
      return { rows: row ? [{ next_bill_on: row.next_bill_on, schedule_next: row.next_bill_on }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('select status::text as status, ends_on') || q.includes('select status::text as status from memberships') || (q.includes('from memberships') && q.includes('where id = $1'))) {
      const row = memberships.find(item => item.id === params[0]);
      return { rows: row ? [{ ...row, status: row.status, ends_on: row.ends_on, location_id: row.location_id }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.startsWith('insert into hold_cancel_requests')) {
      const row = {
        id: uuid(), kind: params[0], membership_id: params[1], location_id: params[2], received_on: params[3],
        earliest_completion_on: params[4], requested_on: params[5], hold_end_on: params[6], reason: params[7],
        status: 'pending', student_name: params[10], email: params[11], member_id: params[12], match_status: params[13],
        fingerprint: params[14], review_reason: params[15], auto_processed: false, last_day: null,
      };
      requests.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (q.includes('from hold_cancel_requests') && q.includes('fingerprint')) {
      const rows = requests.filter(item => item.fingerprint === params[0] && (item.status === 'pending' || item.status === 'approved'));
      return { rows: rows.slice(0, 1), rowCount: rows.length ? 1 : 0 };
    }
    if (q.includes('from hold_cancel_requests') && q.includes('where id = $1')) {
      const row = requests.find(item => item.id === params[0]);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.startsWith('update hold_cancel_requests') && q.includes('auto_processed')) {
      const row = requests.find(item => item.id === params[0]);
      if (row) {
        row.status = 'approved'; row.auto_processed = true; row.membership_id = params[1]; row.member_id = params[2];
        row.scheduled_cancellation_id = params[3]; row.last_day = params[4];
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (q.startsWith('update hold_cancel_requests') && q.includes('review_reason')) {
      const row = requests.find(item => item.id === params[0]);
      if (row) row.review_reason = q.includes('not_monthly') ? 'not_monthly' : 'not_cancellable';
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('update hold_cancel_requests') && q.includes("status = 'withdrawn'")) {
      const row = requests.find(item => item.id === params[0]);
      if (row) row.status = 'withdrawn';
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('insert into scheduled_cancellations')) {
      const row = { id: uuid(), membership_id: params[0], location_id: params[1], received_on: params[2], earliest_completion_on: params[3], effective_on: params[3], status: 'scheduled', reason: params[4], resume_status: params[5], prior_ends_on: params[6] };
      scheduled.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (q.includes('from scheduled_cancellations') && q.includes("status = 'scheduled'")) {
      const rows = scheduled.filter(item => item.membership_id === params[0] && item.status === 'scheduled');
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from holds')) return { rows: [], rowCount: 0 };
    if (q.includes('from school_settings')) return { rows: [], rowCount: 0 };
    if (q.startsWith('insert into audit_log')) { audits.push({ action: params[1] }); return { rows: [], rowCount: 1 }; }
    if (q.includes("set status = 'pending_cancel'") || (q.includes('ends_on = greatest') && q.includes('pending_cancel'))) {
      const row = memberships.find(item => item.id === params[0]);
      if (row) { row.status = 'pending_cancel'; row.ends_on = params[1]; }
      return { rows: [], rowCount: 1 };
    }
    if (q.includes('set next_bill_on = null') || q.includes('set crm_next_bill_on = null') || q.includes('rate_kept') || q.includes('prior_next_bill_on')) {
      const row = memberships.find(item => item.id === params[0]);
      if (row && q.includes('next_bill_on = null')) row.next_bill_on = null;
      return { rows: [], rowCount: 1 };
    }
    if (q.includes("set status = 'withdrawn'")) {
      const row = scheduled.find(item => item.id === params[0]);
      if (row) row.status = 'withdrawn';
      return { rows: [], rowCount: 1 };
    }
    if (q.includes('set status = $2, ends_on = $3')) {
      const row = memberships.find(item => item.id === params[0]);
      if (row) { row.status = params[1]; row.ends_on = params[2]; }
      return { rows: [], rowCount: 1 };
    }
    if (q.includes('set next_bill_on = $2') || q.includes('set crm_next_bill_on')) return { rows: [], rowCount: 1 };
    if (q.includes('imported_billing_schedules') || q.includes('update members') || q.includes('askabout') || sql.includes('hold-billing')) return { rows: [], rowCount: 0 };
    throw new Error('unexpected SQL: ' + sql);
  };
  const client = { query, release: () => {} };
  return { pool: { query, connect: async () => client } as unknown as SqlPool, requests, memberships, scheduled, people };
}

const monthly = {
  id: MEM, location_id: 'waunakee', status: 'active', next_bill_on: '2027-02-01', paid_through_on: '2027-01-31', billing_cadence: 'monthly', ends_on: null,
};
const prepaid = {
  id: MEM2, location_id: 'waunakee', status: 'active', next_bill_on: '2027-06-01', paid_through_on: '2027-05-31', billing_cadence: 'yearly', ends_on: null,
};
const alex = { member_id: MEMBER, membership_id: MEM, location_id: 'waunakee', email: 'alex@example.test', first_name: 'Alex', last_name: 'Sample', preferred_name: null, others: 0, status: 'active' };

test('the website school names map to CRM ids', () => {
  assert.equal(schoolFromForm('East Madison'), 'eastmad');
  assert.equal(schoolFromForm('eastmad'), 'eastmad');
  assert.equal(schoolFromForm('Waunakee'), 'waunakee');
});

test('the website form body becomes a hold or a cancel', () => {
  const cancel = parseHoldCancelIntake({
    name: 'Alex Sample', email: 'Alex@example.test', location: 'Waunakee', actions: ['Cancellation'], reasonCancel: 'Moving away',
  });
  assert.deepEqual(cancel.kinds, ['cancel']);
  assert.equal(cancel.locationId, 'waunakee');
  assert.equal(cancel.email, 'alex@example.test');
  const hold = parseHoldCancelIntake({
    name: 'Alex Sample', email: 'alex@example.test', location: 'Waunakee', actions: ['1 Month Hold'], reasonHold: 'Travel', holdStart: '2027-01-10',
  });
  assert.deepEqual(hold.kinds, ['hold']);
  assert.equal(hold.holdEnd, '2027-02-09');
});

test('a unique school email and name matches one student, and two matches stay unmatched for review', async () => {
  const world = makeWorld({
    people: [alex, { ...alex, member_id: MEMBER2, membership_id: MEM2, first_name: 'Alex' }],
    memberships: [monthly, prepaid],
  });
  const one = await matchHoldCancelStudent(world.pool, { locationId: 'waunakee', email: 'alex@example.test', studentName: 'Alex Sample' });
  assert.equal(one.status, 'ambiguous');
  const none = await matchHoldCancelStudent(world.pool, { locationId: 'waunakee', email: 'nobody@example.test', studentName: 'Alex Sample' });
  assert.equal(none.status, 'unmatched');
  const only = makeWorld({ people: [alex], memberships: [monthly] });
  const hit = await matchHoldCancelStudent(only.pool, { locationId: 'waunakee', email: 'alex@example.test', studentName: 'Alex Sample' });
  assert.equal(hit.status, 'matched');
  assert.equal(hit.membershipId, MEM);
});

test('a matched monthly cancel is scheduled through the paid day and a second submit does not schedule again', async () => {
  const world = makeWorld({ people: [alex], memberships: [monthly] });
  const body = {
    name: 'Alex Sample', email: 'alex@example.test', location: 'Waunakee', actions: ['Cancellation'], reasonCancel: 'Moving away', today: TODAY,
  };
  const first = await submitHoldCancelRequest(world.pool, ON, body);
  assert.equal(first.status, 201);
  assert.equal((first.body as { processed: string; lastDay: string }).processed, 'cancelled');
  assert.equal((first.body as { lastDay: string }).lastDay, '2027-01-31');
  assert.equal(world.memberships[0].status, 'pending_cancel');
  assert.equal(world.memberships[0].next_bill_on, null);
  assert.equal(world.scheduled.length, 1);
  const second = await submitHoldCancelRequest(world.pool, ON, body);
  assert.equal((second.body as { duplicate: boolean }).duplicate, true);
  assert.equal(world.scheduled.length, 1);
  assert.equal(world.requests.length, 1);
});

test('a prepaid cancel and an unmatched cancel stay in review', async () => {
  const prepaidWorld = makeWorld({
    people: [{ ...alex, membership_id: MEM2, member_id: MEMBER2 }],
    memberships: [prepaid],
  });
  const prepaidRes = await submitHoldCancelRequest(prepaidWorld.pool, ON, {
    name: 'Alex Sample', email: 'alex@example.test', location: 'waunakee', kind: 'cancel', reason: 'Moving away', today: TODAY,
  });
  assert.equal((prepaidRes.body as { processed: string }).processed, 'review');
  assert.equal(prepaidWorld.memberships[0].status, 'active');
  assert.equal(prepaidWorld.requests[0].review_reason, 'not_monthly');

  const unmatched = makeWorld({ people: [], memberships: [monthly] });
  const miss = await submitHoldCancelRequest(unmatched.pool, ON, {
    name: 'Nobody Here', email: 'nobody@example.test', location: 'waunakee', kind: 'cancel', reason: 'Moving away', today: TODAY,
  });
  assert.equal((miss.body as { processed: string }).processed, 'review');
  assert.equal(unmatched.memberships[0].status, 'active');
});

test('a hold stays pending for staff and can be withdrawn after an auto cancel', async () => {
  const world = makeWorld({ people: [alex], memberships: [{ ...monthly }] });
  const hold = await submitHoldCancelRequest(world.pool, ON, {
    name: 'Alex Sample', email: 'alex@example.test', location: 'waunakee', kind: 'hold', reason: 'Travel', holdStart: '2027-01-10', today: TODAY,
  });
  assert.equal((hold.body as { processed: string }).processed, 'review');
  assert.equal(world.requests[0].status, 'pending');
  assert.equal(world.memberships[0].status, 'active');

  const cancel = await submitHoldCancelRequest(world.pool, ON, {
    name: 'Alex Sample', email: 'alex@example.test', location: 'waunakee', kind: 'cancel', reason: 'Moving away', today: TODAY,
  });
  const id = (cancel.body as { request: { id: string } }).request.id;
  const undone = await withdrawHoldCancelRequest(world.pool, ON, { actor: lead, requestId: id, today: TODAY });
  assert.equal(undone.status, 200);
  assert.equal(world.memberships[0].status, 'active');
});

test('the confirmation email names the last day and the current rate, with no phone number', () => {
  const mail = cancelConfirmEmail({ student: 'Alex Sample', school: 'Waunakee', lastDay: '2027-01-31' });
  assert.match(mail.text, /cancelled/);
  assert.match(mail.text, /January 31, 2027/);
  assert.match(mail.text, /current rate/);
  const phoneLink = new RegExp('\\b(?:' + ['t', 'e', 'l'].join('') + '|' + ['s', 'm', 's'].join('') + '):', 'i');
  assert.equal(phoneLink.test(mail.text + mail.subject), false);
  assert.doesNotMatch(mail.text + mail.subject, /\d{3}-\d{3}-\d{4}/);
  assert.equal(requestFingerprint({ email: 'a@b.c', studentName: 'Alex', locationId: 'waunakee', kind: 'cancel', reason: 'Moving' }).length, 64);
});
