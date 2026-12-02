/**
 * Alertable monitoring events (`src/monitoring.ts`). DB-free and network-free:
 * the log sink is injected and captured, and every helper also returns the events
 * it emitted, so nothing touches Postgres or the global console.
 *
 * Proves: a charge run WITH hard failures emits one `billing_run_failures` per
 * failing location (counts correct, payment-method-missing rides along but does
 * NOT on its own raise an alert); a clean run emits nothing; the event carries no
 * card data / profile id / reason / connection string; dunning exhaustions emit a
 * single `dunning_exhausted` with safe ids only, and nothing exhausted is silent;
 * and `runScheduledCharges` actually routes its failures through the reporter.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reportChargeRun, reportDunning } from '../src/monitoring.ts';
import { runScheduledCharges, type ChargeRunItem, type DueCharge } from '../src/recurring-billing.ts';
import type { DunningRecord } from '../src/dunning-run.ts';

function captureLog() {
  const lines: string[] = [];
  return { log: (line: string) => lines.push(line), lines };
}

function item(partial: Partial<ChargeRunItem> & Pick<ChargeRunItem, 'outcome' | 'locationId'>): ChargeRunItem {
  return {
    id: partial.id ?? 'm1',
    memberId: partial.memberId ?? null,
    locationId: partial.locationId,
    on: partial.on ?? '2026-12-01',
    invoiceNumber: partial.invoiceNumber ?? 'INV-1',
    amountCents: partial.amountCents ?? 6000,
    outcome: partial.outcome,
    paymentProfileType: partial.paymentProfileType ?? null,
    transactionId: partial.transactionId ?? null,
    gatewayCode: partial.gatewayCode ?? null,
    reason: partial.reason ?? null,
  };
}

test('reportChargeRun: hard failures emit one event per location', () => {
  const cap = captureLog();
  const events = reportChargeRun({
    items: [
      item({ locationId: 'waunakee', outcome: 'charged' }),
      item({ locationId: 'waunakee', outcome: 'failed', on: '2026-12-02', gatewayCode: '2' }),
      item({ locationId: 'waunakee', outcome: 'payment_method_missing' }),
      item({ locationId: 'verona', outcome: 'failed', gatewayCode: '3' }),
      item({ locationId: 'verona', outcome: 'failed', gatewayCode: '3' }),
    ],
  }, { log: cap.log });

  assert.equal(events.length, 2);
  assert.equal(cap.lines.length, 2, 'one log line per failing location');

  const wau = events.find(e => e.locationId === 'waunakee')!;
  assert.equal(wau.event, 'billing_run_failures');
  assert.equal(wau.failedCount, 1);
  assert.equal(wau.paymentMethodMissingCount, 1);
  assert.equal(wau.chargedCount, 1);
  assert.equal(wau.runOn, '2026-12-02', 'runOn taken from a failing item');

  const ver = events.find(e => e.locationId === 'verona')!;
  assert.equal(ver.failedCount, 2);
  assert.equal(ver.paymentMethodMissingCount, 0);

  // Each line is valid single-line JSON (no embedded newline).
  for (const line of cap.lines) {
    assert.ok(!line.includes('\n'));
    assert.equal(typeof JSON.parse(line).event, 'string');
  }
});

test('reportChargeRun: a clean run (no hard failures) emits nothing', () => {
  const cap = captureLog();
  const events = reportChargeRun({
    items: [
      item({ locationId: 'waunakee', outcome: 'charged' }),
      item({ locationId: 'waunakee', outcome: 'dry_run' }),
      item({ locationId: 'verona', outcome: 'payment_method_missing' }),
      item({ locationId: 'verona', outcome: 'skipped_already_charged' }),
    ],
  }, { log: cap.log });

  assert.deepEqual(events, []);
  assert.equal(cap.lines.length, 0, 'payment-method-missing alone does not raise an alert');
});

test('reportChargeRun: event carries no card data, profile id, reason, or connection string', () => {
  const cap = captureLog();
  reportChargeRun({
    items: [item({
      locationId: 'waunakee',
      outcome: 'failed',
      gatewayCode: '2',
      // Hostile payload that must NOT reach the log line.
      reason: 'postgres://user:pw@db.example.com:5432/crm 4111111111111111',
    })],
  }, { log: cap.log });

  const line = cap.lines[0];
  assert.ok(!/postgres:\/\//i.test(line), 'no connection string');
  assert.ok(!/4111111111111111/.test(line), 'no card number');
  assert.ok(!/reason/.test(line), 'no free-form reason field');
});

test('reportDunning: exhaustions emit one event with safe ids only', () => {
  const cap = captureLog();
  const rec = (n: number): DunningRecord => ({
    membershipId: `m${n}`,
    locationId: 'verona',
    invoiceNumber: `INV-${n}`,
    attempt: 4,
    firstFailedOn: '2026-11-01',
    lastAttemptOn: '2026-12-01',
    nextRetryOn: null,
    status: 'exhausted',
    membershipStatus: 'past_due',
    lastGatewayCode: '2',
    resolvedAt: null,
  });
  const events = reportDunning({ exhausted: [rec(1), rec(2)] }, { runOn: '2026-12-01', source: 'webhook' }, { log: cap.log });

  assert.equal(events.length, 1);
  assert.equal(cap.lines.length, 1);
  const ev = events[0];
  assert.equal(ev.event, 'dunning_exhausted');
  assert.equal(ev.count, 2);
  assert.equal(ev.source, 'webhook');
  assert.equal(ev.records.length, 2);
  // Only the whitelisted keys are present on each record.
  assert.deepEqual(Object.keys(ev.records[0]).sort(), ['attempt', 'invoiceNumber', 'lastGatewayCode', 'locationId', 'membershipId']);
});

test('reportDunning: no exhaustions is silent', () => {
  const cap = captureLog();
  const events = reportDunning({ exhausted: [] }, { runOn: '2026-12-01' }, { log: cap.log });
  assert.deepEqual(events, []);
  assert.equal(cap.lines.length, 0);
});

test('runScheduledCharges routes its failures through the reporter', async () => {
  const cap = captureLog();
  // One due item, flag on, a charge fn that throws → a `failed` outcome.
  const due: DueCharge = {
    id: 'm1',
    memberId: 'mem1',
    locationId: 'waunakee',
    on: '2026-12-01',
    invoiceNumber: 'INV-1',
    amountCents: 6000,
    autopayMethod: 'card',
    profiles: [{ customerProfileId: 'cust1', paymentProfileId: 'pay1', methodType: 'card' }],
  };
  const result = await runScheduledCharges(
    { BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'sandbox' } as any,
    { due: [due] },
    {
      attemptCharge: (async () => { throw new Error('gateway declined'); }) as any,
      log: cap.log,
    },
  );

  assert.equal(result.failedCount, 1);
  assert.equal(cap.lines.length, 1, 'the failed run emitted an alert');
  const ev = JSON.parse(cap.lines[0]);
  assert.equal(ev.event, 'billing_run_failures');
  assert.equal(ev.locationId, 'waunakee');
  assert.equal(ev.failedCount, 1);
});

test('runScheduledCharges: a clean dry-run emits nothing', async () => {
  const cap = captureLog();
  const due: DueCharge = {
    id: 'm1',
    memberId: 'mem1',
    locationId: 'waunakee',
    on: '2026-12-01',
    invoiceNumber: 'INV-1',
    amountCents: 6000,
    autopayMethod: 'card',
    profiles: [{ customerProfileId: 'cust1', paymentProfileId: 'pay1', methodType: 'card' }],
  };
  // Flag off → pure dry-run, no failures.
  const result = await runScheduledCharges({ AUTHORIZENET_MODE: 'sandbox' } as any, { due: [due] }, { log: cap.log });
  assert.equal(result.dryRunCount, 1);
  assert.equal(result.failedCount, 0);
  assert.equal(cap.lines.length, 0);
});
