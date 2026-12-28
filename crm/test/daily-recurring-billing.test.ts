/**
 * Price, dates, and switches of the daily billing run that need no database.
 * What the run charges, skips, and leaves for a person is in daily-recurring-billing-db.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  advanceBillDate, applyImportedDiscount, cadenceOf, chargeOutcome, chooseTuitionCents, liveGatesOpen, recurringInvoiceNumber,
} from '../src/daily-recurring-billing.ts';
import { gatewayInvoiceNumber, previousBillDate } from '../src/billing-plan.ts';
import { CrmError } from '../src/errors.ts';

const root = dirname(fileURLToPath(import.meta.url));
const MIGRATION = readFileSync(join(root, '../migrations/166_recurring_billing_runs.sql'), 'utf8');
const SCHEDULE = '00000000-0000-4000-8000-000000000101';
const LIVE_ENV = {
  BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'live', AUTHORIZENET_LIVE: '1',
  AUTHORIZENET_API_LOGIN_ID: 'live-login', AUTHORIZENET_TRANSACTION_KEY: 'live-transaction-key',
};
const config = (enabled: boolean, dryRun: boolean) => ({ enabled, dryRun, maxDaysLate: 5, retryDays: [3, 7], declineNotices: false, finishMemberships: false, goninjaUsesLvlupCard: false });

test('migration 166 defaults the runner off and dry-run, with RLS and the unique bill key', () => {
  assert.match(MIGRATION, /create table if not exists recurring_billing_config/);
  assert.match(MIGRATION, /enabled boolean not null default false/);
  assert.match(MIGRATION, /dry_run boolean not null default true/);
  assert.match(MIGRATION, /create table if not exists recurring_billing_runs/);
  assert.match(MIGRATION, /create table if not exists recurring_billing_items/);
  assert.match(MIGRATION, /unique \(schedule_id, bill_date\)/);
  assert.match(MIGRATION, /alter table recurring_billing_config enable row level security/);
  assert.match(MIGRATION, /alter table recurring_billing_runs enable row level security/);
  assert.match(MIGRATION, /alter table recurring_billing_items enable row level security/);
  assert.match(MIGRATION, /do not apply/i);
  assert.equal(MIGRATION.includes('delete from'), false);
});

test('2027 rate applies on and after rate_effective_on, and not before', () => {
  const before = chooseTuitionCents({
    amountCents: 16000, rate2027Cents: 17500, rateEffectiveOn: '2027-01-01', billDate: '2026-12-31',
  });
  const on = chooseTuitionCents({
    amountCents: 16000, rate2027Cents: 17500, rateEffectiveOn: '2027-01-01', billDate: '2027-01-01',
  });
  const after = chooseTuitionCents({
    amountCents: 16000, rate2027Cents: 17500, rateEffectiveOn: '2027-01-01', billDate: '2027-01-31',
  });
  assert.deepEqual(before, { amountCents: 16000, rateSource: 'amount_cents' });
  assert.deepEqual(on, { amountCents: 17500, rateSource: 'rate_2027' });
  assert.deepEqual(after, { amountCents: 17500, rateSource: 'rate_2027' });
});

test('discount_bps is applied only when it is set, so a net imported amount is not discounted twice', () => {
  assert.equal(applyImportedDiscount(17500, 0), 17500);
  assert.equal(applyImportedDiscount(10000, 3000), 7000);
});

test('cadence advances, including month-end clamping from Jan 31 to Feb 28', () => {
  assert.equal(advanceBillDate('2027-01-31', 'monthly', 31), '2027-02-28');
  assert.equal(advanceBillDate('2027-02-28', 'monthly', 31), '2027-03-31');
  assert.equal(advanceBillDate('2027-01-15', 'weekly'), '2027-01-22');
  assert.equal(advanceBillDate('2027-01-15', 'every_2_weeks'), '2027-01-29');
  assert.equal(advanceBillDate('2027-01-15', 'every_4_weeks'), '2027-02-12');
  assert.equal(advanceBillDate('2027-01-15', 'every_6_months', 15), '2027-07-15');
  assert.equal(advanceBillDate('2027-01-15', 'yearly', 15), '2028-01-15');
  assert.equal(cadenceOf('4_weeks'), 'every_4_weeks');
  assert.equal(cadenceOf('biweekly'), 'every_2_weeks');
  assert.equal(cadenceOf('annual'), 'yearly');
});

test('invoice numbers stay within Authorize.net 20 characters', () => {
  const invoice = recurringInvoiceNumber(SCHEDULE, '2027-01-31');
  assert.equal(invoice.length <= 20, true);
  assert.match(invoice, /^r[0-9a-f]+$/);
  assert.equal(gatewayInvoiceNumber(invoice, 1), invoice);
  assert.equal(gatewayInvoiceNumber(invoice, 9).length, 20);
});

test('live gates stay closed while config is disabled or dry-run', () => {
  assert.equal(liveGatesOpen(LIVE_ENV, config(false, true)), false);
  assert.equal(liveGatesOpen(LIVE_ENV, config(true, true)), false);
  assert.equal(liveGatesOpen({ ...LIVE_ENV, BILLING_CHARGES_ENABLED: '0' }, config(true, false)), false);
  assert.equal(liveGatesOpen(LIVE_ENV, config(true, false)), true);
});

test('the previous bill date keeps the billing day too', () => {
  assert.equal(previousBillDate('2027-03-31', 'monthly', 31), '2027-02-28');
  assert.equal(previousBillDate('2027-02-28', 'monthly', 31), '2027-01-31');
  assert.equal(previousBillDate('2027-01-15', 'weekly'), '2027-01-08');
  assert.equal(advanceBillDate('2028-02-29', 'yearly', 29), '2029-02-28');
});

test('only a clear no is a decline. Anything unsure is left for a person', () => {
  const err = (code: string, details: Record<string, unknown> = {}) => new CrmError(402, code, 'x', details);
  assert.equal(chargeOutcome(err('charge_declined', { responseCode: '2', gatewayCode: '2' })), 'declined');
  assert.equal(chargeOutcome(err('charge_error', { responseCode: '3', gatewayCode: '8' })), 'declined');
  for (const unsure of [
    new TypeError('fetch failed'), err('gateway_unreachable'), err('gateway_http_error'), err('gateway_bad_response'),
    err('charge_error', { responseCode: '4' }), err('charge_error', { responseCode: '3', gatewayCode: '11' }), err('charge_error', { gatewayCode: 'E00001' }),
  ]) assert.equal(chargeOutcome(unsure), 'unconfirmed');
  for (const setup of [err('charges_disabled'), err('gateway_credentials_missing'), err('charge_error', { gatewayCode: 'E00007' })]) assert.equal(chargeOutcome(setup), 'setup');
});
