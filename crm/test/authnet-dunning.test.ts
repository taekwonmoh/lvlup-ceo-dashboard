/**
 * Dunning / retry ladder for failed recurring tuition charges (sits on top of
 * #134 runScheduledCharges). DB-free: in-memory records + an in-memory query mock
 * for persistence, no network, no Postgres, no live credentials.
 *
 * Proves: a `failed` charge opens a record at attempt 1 with the next retry date
 * straight from dunningSchedule; a second/third failure advances the attempt and
 * flips the membership to past_due at attempt 3; a failure on the final scheduled
 * attempt marks the record exhausted + membership past_due; a `charged` retry
 * resolves the record and the due selector then excludes it; the due selector
 * returns only open records whose nextRetryOn <= D; and storeDunning upserts on
 * (membership_id, invoice_number) via an in-memory query mock. Dunning itself
 * never charges or POSTs anything — these tests feed it charge-run OUTCOMES only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dunningSchedule } from '../src/dunning.ts';
import {
  advanceDunning,
  dunningDueOn,
  storeDunning,
  loadOpenDunning,
  type DunningRecord,
} from '../src/dunning-run.ts';
import type { ChargeRunItem } from '../src/recurring-billing.ts';
import type { Queryable } from '../src/payment-link.ts';

/** Build a charge-run item outcome to feed the ladder. No gateway involved. */
function item(partial: Partial<ChargeRunItem> & Pick<ChargeRunItem, 'id' | 'invoiceNumber' | 'outcome'>): ChargeRunItem {
  return {
    memberId: partial.memberId ?? '90004002',
    locationId: partial.locationId ?? 'waunakee',
    on: partial.on ?? '2026-12-01',
    amountCents: partial.amountCents ?? 20900,
    paymentProfileType: partial.paymentProfileType ?? 'card',
    transactionId: partial.transactionId ?? null,
    gatewayCode: partial.gatewayCode ?? (partial.outcome === 'failed' ? '2' : null),
    reason: partial.reason ?? null,
    ...partial,
  };
}

const run = (items: ChargeRunItem[]) => ({ items });

// --- opening the ladder -----------------------------------------------------

test('a failed charge opens a dunning record at attempt 1 with nextRetryOn from the schedule', () => {
  const out = advanceDunning({
    result: run([item({ id: 'm1', invoiceNumber: 'm1-2026-12', outcome: 'failed', gatewayCode: '2' })]),
    runOn: '2026-12-01',
  });

  assert.equal(out.opened.length, 1);
  assert.equal(out.records.length, 1);
  const rec = out.records[0];
  assert.equal(rec.membershipId, 'm1');
  assert.equal(rec.invoiceNumber, 'm1-2026-12');
  assert.equal(rec.attempt, 1);
  assert.equal(rec.status, 'open');
  assert.equal(rec.membershipStatus, 'active');
  assert.equal(rec.firstFailedOn, '2026-12-01');
  assert.equal(rec.lastAttemptOn, '2026-12-01');
  assert.equal(rec.lastGatewayCode, '2');
  assert.equal(rec.resolvedAt, null);

  // nextRetryOn is the schedule's attempt-2 date (day +3), not re-derived here.
  const schedule = dunningSchedule('2026-12-01');
  assert.equal(rec.nextRetryOn, schedule[1].on);
  assert.equal(rec.nextRetryOn, '2026-12-04');
});

test('non-terminal outcomes (dry_run / skipped / missing) never open or move a record', () => {
  const out = advanceDunning({
    result: run([
      item({ id: 'm1', invoiceNumber: 'm1-2026-12', outcome: 'dry_run' }),
      item({ id: 'm2', invoiceNumber: 'm2-2026-12', outcome: 'skipped_already_charged' }),
      item({ id: 'm3', invoiceNumber: 'm3-2026-12', outcome: 'payment_method_missing' }),
    ]),
    runOn: '2026-12-01',
  });
  assert.equal(out.records.length, 0);
  assert.equal(out.opened.length, 0);
});

// --- advancing the ladder ---------------------------------------------------

test('a second failure advances to attempt 2 (still active) with the next scheduled retry', () => {
  const first = advanceDunning({
    result: run([item({ id: 'm1', invoiceNumber: 'm1-2026-12', outcome: 'failed' })]),
    runOn: '2026-12-01',
  });
  const schedule = dunningSchedule('2026-12-01');

  // The membership re-enters the run on its nextRetryOn and fails again.
  const second = advanceDunning({
    result: run([item({ id: 'm1', invoiceNumber: 'm1-2026-12', outcome: 'failed', gatewayCode: '3' })]),
    open: first.records,
    runOn: schedule[1].on, // 2026-12-04
  });

  assert.equal(second.advanced.length, 1);
  assert.equal(second.records.length, 1);
  const rec = second.records[0];
  assert.equal(rec.attempt, 2);
  assert.equal(rec.status, 'open');
  assert.equal(rec.membershipStatus, 'active');
  assert.equal(rec.firstFailedOn, '2026-12-01'); // ladder stays anchored to the first failure
  assert.equal(rec.lastAttemptOn, schedule[1].on);
  assert.equal(rec.lastGatewayCode, '3');
  assert.equal(rec.nextRetryOn, schedule[2].on); // attempt-3 date, day +7
});

test('the third failure flips the membership to past_due at attempt 3', () => {
  const schedule = dunningSchedule('2026-12-01');
  let records: DunningRecord[] = [];
  // Three failures in a row, each on the scheduled retry date.
  for (let i = 0; i < 3; i++) {
    const out = advanceDunning({
      result: run([item({ id: 'm1', invoiceNumber: 'm1-2026-12', outcome: 'failed' })]),
      open: records,
      runOn: schedule[i].on,
    });
    records = out.records;
  }
  const rec = records[0];
  assert.equal(rec.attempt, 3);
  assert.equal(rec.status, 'open'); // one scheduled attempt (4) still remains
  assert.equal(rec.membershipStatus, 'past_due');
  assert.equal(rec.nextRetryOn, schedule[3].on); // attempt-4 date, day +14
});

test('a failure on the final scheduled attempt marks the record exhausted + membership past_due', () => {
  const schedule = dunningSchedule('2026-12-01');
  let records: DunningRecord[] = [];
  // Four failures: attempts 1..4, the last one is the final scheduled attempt.
  for (let i = 0; i < 4; i++) {
    const out = advanceDunning({
      result: run([item({ id: 'm1', invoiceNumber: 'm1-2026-12', outcome: 'failed' })]),
      open: records,
      runOn: schedule[i].on,
    });
    records = out.records;
    if (i === 3) {
      assert.equal(out.exhausted.length, 1);
      assert.equal(out.advanced.length, 0);
    }
  }
  const rec = records[0];
  assert.equal(rec.attempt, 4);
  assert.equal(rec.status, 'exhausted');
  assert.equal(rec.membershipStatus, 'past_due');
  assert.equal(rec.nextRetryOn, null);
  assert.equal(rec.resolvedAt, null);

  // Exhausted records are terminal: the due selector never retries them.
  assert.deepEqual(dunningDueOn(records, '2027-01-01'), []);
});

// --- resolving the ladder ---------------------------------------------------

test('a charged retry resolves the record and the due selector then excludes it', () => {
  const schedule = dunningSchedule('2026-12-01');
  const first = advanceDunning({
    result: run([item({ id: 'm1', invoiceNumber: 'm1-2026-12', outcome: 'failed' })]),
    runOn: '2026-12-01',
  });
  // Due on its next retry date, it is retried and this time succeeds.
  assert.equal(dunningDueOn(first.records, schedule[1].on).length, 1);

  const resolvedRun = advanceDunning({
    result: run([item({ id: 'm1', invoiceNumber: 'm1-2026-12', outcome: 'charged', transactionId: '40056789012' })]),
    open: first.records,
    runOn: schedule[1].on,
  });

  assert.equal(resolvedRun.resolved.length, 1);
  const rec = resolvedRun.records[0];
  assert.equal(rec.status, 'resolved');
  assert.equal(rec.resolvedAt, schedule[1].on);
  assert.equal(rec.nextRetryOn, null);

  // Resolved records are never due again, even past the old retry dates.
  assert.deepEqual(dunningDueOn(resolvedRun.records, '2027-01-01'), []);
});

test('a charged outcome with no open record is a no-op (nothing to dun)', () => {
  const out = advanceDunning({
    result: run([item({ id: 'm1', invoiceNumber: 'm1-2026-12', outcome: 'charged', transactionId: 'x' })]),
    runOn: '2026-12-01',
  });
  assert.equal(out.records.length, 0);
  assert.equal(out.resolved.length, 0);
});

// --- the due selector -------------------------------------------------------

test('the due selector returns only open records whose nextRetryOn <= D', () => {
  const records: DunningRecord[] = [
    // Open, due on/before D.
    { membershipId: 'a', locationId: 'waunakee', invoiceNumber: 'a-1', attempt: 1, firstFailedOn: '2026-12-01', lastAttemptOn: '2026-12-01', nextRetryOn: '2026-12-04', status: 'open', membershipStatus: 'active', lastGatewayCode: '2', resolvedAt: null },
    // Open, not yet due (later than D).
    { membershipId: 'b', locationId: 'waunakee', invoiceNumber: 'b-1', attempt: 1, firstFailedOn: '2026-12-03', lastAttemptOn: '2026-12-03', nextRetryOn: '2026-12-06', status: 'open', membershipStatus: 'active', lastGatewayCode: '2', resolvedAt: null },
    // Resolved — never due.
    { membershipId: 'c', locationId: 'waunakee', invoiceNumber: 'c-1', attempt: 2, firstFailedOn: '2026-11-20', lastAttemptOn: '2026-11-23', nextRetryOn: null, status: 'resolved', membershipStatus: 'active', lastGatewayCode: null, resolvedAt: '2026-11-23' },
    // Exhausted — never due.
    { membershipId: 'd', locationId: 'waunakee', invoiceNumber: 'd-1', attempt: 4, firstFailedOn: '2026-11-01', lastAttemptOn: '2026-11-15', nextRetryOn: null, status: 'exhausted', membershipStatus: 'past_due', lastGatewayCode: '2', resolvedAt: null },
    // Open and exactly due on D (boundary).
    { membershipId: 'e', locationId: 'waunakee', invoiceNumber: 'e-1', attempt: 2, firstFailedOn: '2026-11-28', lastAttemptOn: '2026-12-01', nextRetryOn: '2026-12-05', status: 'open', membershipStatus: 'active', lastGatewayCode: '2', resolvedAt: null },
  ];
  const due = dunningDueOn(records, '2026-12-05');
  assert.deepEqual(due.map(r => r.membershipId).sort(), ['a', 'e']);
});

// --- per-period isolation ---------------------------------------------------

test('a new period (different invoice) opens its own record alongside an open one', () => {
  const first = advanceDunning({
    result: run([item({ id: 'm1', invoiceNumber: 'm1-2026-12', outcome: 'failed' })]),
    runOn: '2026-12-01',
  });
  const next = advanceDunning({
    result: run([item({ id: 'm1', invoiceNumber: 'm1-2027-01', outcome: 'failed' })]),
    open: first.records,
    runOn: '2027-01-01',
  });
  assert.equal(next.records.length, 2);
  assert.equal(next.opened.length, 1);
  const invoices = next.records.map(r => r.invoiceNumber).sort();
  assert.deepEqual(invoices, ['m1-2026-12', 'm1-2027-01']);
});

// --- persistence (in-memory query mock, no Postgres) ------------------------

test('storeDunning upserts on (membership_id, invoice_number)', async () => {
  const calls: { sql: string; params: unknown[] }[] = [];
  const client: Queryable = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      return { rows: [], rowCount: 1 };
    },
  };
  const rec: DunningRecord = {
    membershipId: 'm1', locationId: 'waunakee', invoiceNumber: 'm1-2026-12',
    attempt: 3, firstFailedOn: '2026-12-01', lastAttemptOn: '2026-12-08',
    nextRetryOn: '2026-12-15', status: 'open', membershipStatus: 'past_due',
    lastGatewayCode: '2', resolvedAt: null,
  };
  await storeDunning(client, rec);

  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /insert into billing_dunning/i);
  assert.match(calls[0].sql, /on conflict \(membership_id, invoice_number\) do update/i);
  assert.equal(calls[0].params[0], 'm1');
  assert.equal(calls[0].params[2], 'm1-2026-12');
  assert.equal(calls[0].params[3], 3);
  assert.equal(calls[0].params[6], '2026-12-15');
  assert.equal(calls[0].params[7], 'open');
  assert.equal(calls[0].params[8], 'past_due');
});

test('loadOpenDunning selects only open records and maps rows back', async () => {
  const captured: string[] = [];
  const client: Queryable = {
    async query(sql: string) {
      captured.push(sql);
      return {
        rows: [
          {
            membership_id: 'm1', location_id: 'waunakee', invoice_number: 'm1-2026-12',
            attempt: 2, first_failed_on: '2026-12-01', last_attempt_on: '2026-12-04',
            next_retry_on: '2026-12-08', status: 'open', membership_status: 'active',
            last_gateway_code: '2', resolved_at: null,
          },
        ],
        rowCount: 1,
      };
    },
  };
  const open = await loadOpenDunning(client);
  assert.match(captured[0], /from billing_dunning/i);
  assert.match(captured[0], /where status = 'open'/i);
  assert.equal(open.length, 1);
  assert.equal(open[0].membershipId, 'm1');
  assert.equal(open[0].attempt, 2);
  assert.equal(open[0].nextRetryOn, '2026-12-08');
  assert.equal(open[0].resolvedAt, null);

  // A round-trip: loaded open records feed straight into the due selector.
  assert.equal(dunningDueOn(open, '2026-12-08').length, 1);
});
