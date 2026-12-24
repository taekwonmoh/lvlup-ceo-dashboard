/**
 * Daily imported-schedule billing runner. DB-free mock, no live credentials,
 * no real network. Proves rate rollover, cadence advances, skip rules,
 * idempotency, missing profiles, school gates, dry-run silence, and isolation.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  advanceBillDate,
  applyImportedDiscount,
  cadenceOf,
  chooseTuitionCents,
  handleDailyRecurringBilling,
  isDailyRecurringBillingPath,
  liveGatesOpen,
  recurringInvoiceNumber,
  runDailyRecurringBilling,
  runDailyRecurringBillingCron,
} from '../src/daily-recurring-billing.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const root = dirname(fileURLToPath(import.meta.url));
const MIGRATION = readFileSync(join(root, '../migrations/166_recurring_billing_runs.sql'), 'utf8');

const SCHEDULE = '00000000-0000-4000-8000-000000000101';
const SCHEDULE_B = '00000000-0000-4000-8000-000000000102';
const MEMBERSHIP = '00000000-0000-4000-8000-000000000201';
const MEMBERSHIP_B = '00000000-0000-4000-8000-000000000202';
const FAMILY = '00000000-0000-4000-8000-000000000301';
const MEMBER = '00000000-0000-4000-8000-000000000401';

const FINANCE: Actor = {
  email: 'finance@lvlup.test',
  role: 'admin',
  canFinance: true,
  locationIds: ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'],
  familyIds: [],
  memberId: null,
  exp: 9999999999,
};

const LIVE_ENV = {
  BILLING_CHARGES_ENABLED: '1',
  AUTHORIZENET_MODE: 'live',
  AUTHORIZENET_LIVE: '1',
  AUTHORIZENET_API_LOGIN_ID: 'live-login',
  AUTHORIZENET_TRANSACTION_KEY: 'live-transaction-key',
};

type Schedule = {
  id: string;
  location_id: string;
  gymdesk_member_id: string;
  membership_id: string | null;
  plan_name: string;
  amount_cents: number;
  billing_cadence: string | null;
  discount_bps: number;
  payment_method_type: string | null;
  schedule_status: string;
  merchant_location_id: string | null;
  gymdesk_next_bill_on: string | null;
  crm_next_bill_on: string | null;
  paid_through_on: string | null;
  rate_2027_cents: number | null;
  rate_source: string | null;
  rate_effective_on: string | null;
};

type Membership = {
  id: string;
  status: string;
  family_id: string;
  manual_payment: boolean;
  autopay_method: string | null;
  anchor_day: number | null;
  member_id: string | null;
};

type Merchant = {
  location_id: string;
  billing_paused: boolean;
  live_billing_enabled: boolean;
  environment: string;
  pass_through: boolean;
  card_fee_bps: number;
  card_fee_fixed_cents: number;
  ach_fee_bps: number;
  ach_fee_cents: number;
};

type Item = {
  id: string;
  run_id: string;
  schedule_id: string;
  bill_date: string;
  location_id: string;
  membership_id: string | null;
  amount_cents: number;
  fee_cents: number;
  total_cents: number;
  rate_source: string | null;
  status: string;
  live_claim: boolean;
  gateway_transaction_id: string | null;
  reason: string | null;
  notification_status: string | null;
};

type Run = {
  id: string;
  run_date: string;
  mode: string;
  triggered_by: string;
  planned_count: number;
  charged_count: number;
  declined_count: number;
  skipped_count: number;
  missing_profile_count: number;
  error_count: number;
  planned_cents: number;
  charged_cents: number;
  started_at: string;
  finished_at: string | null;
  error_summary: string | null;
  actor_email: string | null;
};

function makeDb(opts: {
  enabled?: boolean;
  dryRun?: boolean;
  schedules?: Schedule[];
  memberships?: Membership[];
  merchants?: Merchant[];
  profiles?: Array<Record<string, unknown>>;
  holds?: Array<{ membership_id: string; status: string; start_on: string; end_on: string | null }>;
} = {}) {
  let seq = 0;
  const config = { enabled: opts.enabled === true, dry_run: opts.dryRun !== false };
  const schedules = new Map((opts.schedules || []).map(row => [row.id, { ...row }]));
  const memberships = new Map((opts.memberships || []).map(row => [row.id, { ...row }]));
  const merchants = opts.merchants || [{
    location_id: 'waunakee',
    billing_paused: false,
    live_billing_enabled: true,
    environment: 'live',
    pass_through: true,
    card_fee_bps: 290,
    card_fee_fixed_cents: 0,
    ach_fee_bps: 80,
    ach_fee_cents: 0,
  }];
  const profiles = opts.profiles || [{
    family_id: FAMILY,
    location_id: 'waunakee',
    customer_profile_id: '910000020',
    payment_profile_id: '810000012',
    method_type: 'card',
    exp_month: 12,
    exp_year: 2028,
    link_status: 'confirmed',
  }];
  const holds = opts.holds || [];
  const runs: Run[] = [];
  const items: Item[] = [];
  const advances: Array<{ id: string; next: string }> = [];

  const query = async (sql: string, params: unknown[] = []) => {
    const q = sql.toLowerCase().replace(/\s+/g, ' ').trim();
    if (q.includes('from recurring_billing_config')) {
      return { rows: [{ enabled: config.enabled, dry_run: config.dry_run }], rowCount: 1 };
    }
    if (q.startsWith('insert into recurring_billing_runs')) {
      const row: Run = {
        id: `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
        run_date: String(params[0]),
        mode: String(params[1]),
        triggered_by: String(params[2]),
        planned_count: 0,
        charged_count: 0,
        declined_count: 0,
        skipped_count: 0,
        missing_profile_count: 0,
        error_count: 0,
        planned_cents: 0,
        charged_cents: 0,
        started_at: '2026-12-24T12:00:00Z',
        finished_at: null,
        error_summary: null,
        actor_email: params[3] == null ? null : String(params[3]),
      };
      runs.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (q.startsWith('update recurring_billing_runs')) {
      const row = runs.find(r => r.id === params[0]);
      if (row) {
        row.planned_count = Number(params[1] ?? row.planned_count);
        row.charged_count = Number(params[2] ?? row.charged_count);
        row.declined_count = Number(params[3] ?? row.declined_count);
        row.skipped_count = Number(params[4] ?? row.skipped_count);
        row.missing_profile_count = Number(params[5] ?? row.missing_profile_count);
        row.error_count = Number(params[6] ?? row.error_count);
        row.planned_cents = Number(params[7] ?? row.planned_cents);
        row.charged_cents = Number(params[8] ?? row.charged_cents);
        row.finished_at = '2026-12-24T12:01:00Z';
        row.error_summary = params[9] == null ? row.error_summary : String(params[9]);
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('from recurring_billing_runs') && q.includes('where id')) {
      const row = runs.find(r => r.id === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('from recurring_billing_runs')) {
      return { rows: [...runs].reverse(), rowCount: runs.length };
    }
    if (q.includes('from merchant_accounts') && q.includes('billing_paused')) {
      return { rows: merchants, rowCount: merchants.length };
    }
    if (q.includes('from merchant_accounts') && q.includes('pass_through')) {
      const row = merchants.find(m => m.location_id === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('from imported_billing_schedules')) {
      const billDate = String(params[0]);
      const loc = params[1] ? String(params[1]) : null;
      const rows = [...schedules.values()]
        .filter(s => (s.schedule_status === 'active' || s.schedule_status === 'paused'))
        .filter(s => {
          const due = s.crm_next_bill_on || s.gymdesk_next_bill_on;
          return !!due && due <= billDate;
        })
        .filter(s => !loc || s.location_id === loc)
        .map(s => {
          const ms = s.membership_id ? memberships.get(s.membership_id) : undefined;
          return {
            ...s,
            membership_status: ms?.status ?? null,
            family_id: ms?.family_id ?? null,
            member_id: ms?.member_id ?? null,
            manual_payment: ms?.manual_payment ?? false,
            autopay_method: ms?.autopay_method ?? null,
            anchor_day: ms?.anchor_day ?? null,
          };
        });
      return { rows, rowCount: rows.length };
    }
    if (q.startsWith('update imported_billing_schedules')) {
      const id = String(params[0]);
      const next = String(params[1]);
      const row = schedules.get(id);
      if (row) row.crm_next_bill_on = next;
      advances.push({ id, next });
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('from holds')) {
      const hit = holds.find(h =>
        h.membership_id === params[0]
        && (h.status === 'approved' || h.status === 'active')
        && h.start_on <= String(params[1])
        && (h.end_on == null || h.end_on >= String(params[1])));
      return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 };
    }
    if (q.includes('from membership_freezes')) {
      return { rows: [], rowCount: 0 };
    }
    if (q.includes('from payment_profiles')) {
      const merchant = String(params[0]);
      const family = String(params[1]);
      const rows = profiles.filter(p => p.location_id === merchant && p.family_id === family && p.link_status === 'confirmed');
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from imported_cim_links')) {
      return { rows: [], rowCount: 0 };
    }
    if (q.includes('from guardian_families')) {
      return { rows: [{ email: 'payer@example.test', phone: null }], rowCount: 1 };
    }
    if (q.includes('from recurring_billing_items') && q.includes('live_claim, status')) {
      const row = items.find(i => i.schedule_id === params[0] && i.bill_date === params[1]);
      return { rows: row ? [{ live_claim: row.live_claim, status: row.status }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('from recurring_billing_items') && q.includes('where run_id')) {
      const rows = items.filter(i => i.run_id === params[0]);
      return { rows, rowCount: rows.length };
    }
    if (q.startsWith('insert into recurring_billing_items')) {
      const scheduleId = String(params[1]);
      const billDate = String(params[2]);
      if (items.some(i => i.schedule_id === scheduleId && i.bill_date === billDate)) {
        return { rows: [], rowCount: 0 };
      }
      const row: Item = {
        id: `item-${++seq}`,
        run_id: String(params[0]),
        schedule_id: scheduleId,
        bill_date: billDate,
        location_id: String(params[3]),
        membership_id: params[4] == null ? null : String(params[4]),
        amount_cents: Number(params[5]),
        fee_cents: Number(params[6]),
        total_cents: Number(params[7]),
        rate_source: params[8] == null ? null : String(params[8]),
        status: String(params[9]),
        live_claim: params[10] === true,
        gateway_transaction_id: params[11] == null ? null : String(params[11]),
        reason: params[12] == null ? null : String(params[12]),
        notification_status: params[13] == null ? null : String(params[13]),
      };
      items.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (q.startsWith('update recurring_billing_items') && q.includes('live_claim = false') && q.includes("status = 'planned'")) {
      const row = items.find(i => i.schedule_id === params[1] && i.bill_date === params[2] && i.live_claim === false);
      if (!row) return { rows: [], rowCount: 0 };
      row.run_id = String(params[0]);
      row.amount_cents = Number(params[3]);
      row.fee_cents = Number(params[4]);
      row.total_cents = Number(params[5]);
      row.rate_source = params[6] == null ? null : String(params[6]);
      row.status = 'planned';
      row.live_claim = true;
      row.reason = null;
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (q.startsWith('update recurring_billing_items') && q.includes('live_claim = false')) {
      const row = items.find(i => i.schedule_id === params[1] && i.bill_date === params[2] && i.live_claim === false);
      if (!row) return { rows: [], rowCount: 0 };
      row.run_id = String(params[0]);
      row.amount_cents = Number(params[3]);
      row.fee_cents = Number(params[4]);
      row.total_cents = Number(params[5]);
      row.rate_source = params[6] == null ? null : String(params[6]);
      row.status = String(params[7]);
      row.reason = params[8] == null ? null : String(params[8]);
      row.notification_status = params[9] == null ? null : String(params[9]);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (q.startsWith('update recurring_billing_items')) {
      const row = items.find(i => i.schedule_id === params[0] && i.bill_date === params[1]);
      if (row) {
        row.status = String(params[2]);
        if (params[3] != null) row.gateway_transaction_id = String(params[3]);
        row.reason = params[4] == null ? null : String(params[4]);
        if (params[5] != null) row.notification_status = String(params[5]);
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    return { rows: [], rowCount: 0 };
  };

  const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as SqlPool;
  return { pool, config, schedules, items, runs, advances, merchants };
}

function schedule(partial: Partial<Schedule> = {}): Schedule {
  return {
    id: SCHEDULE,
    location_id: 'waunakee',
    gymdesk_member_id: '1001',
    membership_id: MEMBERSHIP,
    plan_name: 'Tuition',
    amount_cents: 16000,
    billing_cadence: 'monthly',
    discount_bps: 0,
    payment_method_type: 'card',
    schedule_status: 'active',
    merchant_location_id: 'waunakee',
    gymdesk_next_bill_on: '2027-01-31',
    crm_next_bill_on: '2027-01-31',
    paid_through_on: null,
    rate_2027_cents: 17500,
    rate_source: 'option_c_final',
    rate_effective_on: '2027-01-01',
    ...partial,
  };
}

function membership(partial: Partial<Membership> = {}): Membership {
  return {
    id: MEMBERSHIP,
    status: 'active',
    family_id: FAMILY,
    manual_payment: false,
    autopay_method: 'card',
    anchor_day: 31,
    member_id: MEMBER,
    ...partial,
  };
}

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
});

test('live gates stay closed while config is disabled or dry-run', () => {
  assert.equal(liveGatesOpen(LIVE_ENV, { enabled: false, dryRun: true }), false);
  assert.equal(liveGatesOpen(LIVE_ENV, { enabled: true, dryRun: true }), false);
  assert.equal(liveGatesOpen({ ...LIVE_ENV, BILLING_CHARGES_ENABLED: '0' }, { enabled: true, dryRun: false }), false);
  assert.equal(liveGatesOpen(LIVE_ENV, { enabled: true, dryRun: false }), true);
});

test('dry-run plans the 2027 amount, writes items, and makes zero gateway or send calls', async () => {
  const db = makeDb({
    schedules: [schedule()],
    memberships: [membership()],
  });
  let charges = 0;
  let sends = 0;
  const result = await runDailyRecurringBilling(db.pool, {}, {
    billDate: '2027-01-31',
    triggeredBy: 'manual',
    dryRun: true,
  }, {
    attemptCharge: (async () => { charges += 1; throw new Error('gateway'); }) as any,
    followUp: {
      env: { PAYMENT_RECEIPTS_ENABLED: '1', EMAIL_DELIVERY_ENABLED: '1' },
      emailSender: (async () => { sends += 1; return { id: 'x' }; }) as any,
    },
  });
  assert.equal(result.mode, 'dry_run');
  assert.equal(charges, 0);
  assert.equal(sends, 0);
  assert.equal(result.items[0].status, 'planned');
  assert.equal(result.items[0].amountCents, 17500);
  assert.equal(result.items[0].rateSource, 'rate_2027');
  assert.equal(result.items[0].feeCents, 508);
  assert.equal(db.advances.length, 0);
  assert.equal(db.schedules.get(SCHEDULE)!.crm_next_bill_on, '2027-01-31');
  assert.equal(db.items[0].live_claim, false);
});

test('a bill date before 2027 keeps amount_cents', async () => {
  const db = makeDb({
    schedules: [schedule({ crm_next_bill_on: '2026-12-31', gymdesk_next_bill_on: '2026-12-31' })],
    memberships: [membership()],
  });
  const result = await runDailyRecurringBilling(db.pool, {}, {
    billDate: '2026-12-31',
    triggeredBy: 'cron',
  });
  assert.equal(result.items[0].amountCents, 16000);
  assert.equal(result.items[0].rateSource, 'amount_cents');
});

test('paused, hold, and cancelled memberships are skipped', async () => {
  const paused = makeDb({
    schedules: [schedule({ schedule_status: 'paused' })],
    memberships: [membership()],
  });
  const pausedRun = await runDailyRecurringBilling(paused.pool, {}, { billDate: '2027-01-31', triggeredBy: 'cron' });
  assert.equal(pausedRun.items[0].status, 'skipped');
  assert.equal(pausedRun.items[0].reason, 'paused');

  const held = makeDb({
    schedules: [schedule()],
    memberships: [membership({ status: 'hold' })],
  });
  const heldRun = await runDailyRecurringBilling(held.pool, {}, { billDate: '2027-01-31', triggeredBy: 'cron' });
  assert.equal(heldRun.items[0].reason, 'on_hold');

  const cancelled = makeDb({
    schedules: [schedule()],
    memberships: [membership({ status: 'cancelled' })],
  });
  const cancelledRun = await runDailyRecurringBilling(cancelled.pool, {}, { billDate: '2027-01-31', triggeredBy: 'cron' });
  assert.equal(cancelledRun.items[0].reason, 'cancelled');

  const holdRow = makeDb({
    schedules: [schedule()],
    memberships: [membership()],
    holds: [{ membership_id: MEMBERSHIP, status: 'approved', start_on: '2027-01-01', end_on: '2027-02-01' }],
  });
  const holdRun = await runDailyRecurringBilling(holdRow.pool, {}, { billDate: '2027-01-31', triggeredBy: 'cron' });
  assert.equal(holdRun.items[0].reason, 'on_hold');
});

test('a missing CIM profile is logged as missing_profile and does not abort the batch', async () => {
  const db = makeDb({
    schedules: [
      schedule(),
      schedule({ id: SCHEDULE_B, membership_id: MEMBERSHIP_B, gymdesk_member_id: '1002' }),
    ],
    memberships: [
      membership(),
      membership({ id: MEMBERSHIP_B, family_id: '00000000-0000-4000-8000-000000000399' }),
    ],
    profiles: [{
      family_id: FAMILY,
      location_id: 'waunakee',
      customer_profile_id: '910000020',
      payment_profile_id: '810000012',
      method_type: 'card',
      exp_month: 12,
      exp_year: 2028,
      link_status: 'confirmed',
    }],
  });
  const result = await runDailyRecurringBilling(db.pool, {}, { billDate: '2027-01-31', triggeredBy: 'cron' });
  const missing = result.items.find(i => i.scheduleId === SCHEDULE_B);
  const planned = result.items.find(i => i.scheduleId === SCHEDULE);
  assert.equal(missing?.status, 'missing_profile');
  assert.equal(planned?.status, 'planned');
  assert.equal(result.missingProfileCount, 1);
});

test('the daily run charges the default card, not the newest one', async () => {
  const card = (id: string, isDefault: boolean) => ({
    family_id: FAMILY, location_id: 'waunakee', customer_profile_id: '910000020', payment_profile_id: id,
    method_type: 'card', exp_month: 12, exp_year: 2028, link_status: 'confirmed', is_default: isDefault,
  });
  const db = makeDb({
    enabled: true, dryRun: false, schedules: [schedule()], memberships: [membership()],
    profiles: [card('810000012', true), card('810000099', false)],
  });
  const seen: unknown[] = [];
  const charge = (async (_env: unknown, body: { paymentProfileId: string }) => {
    seen.push(body.paymentProfileId);
    return { transactionId: '40056789012', paymentProfileType: 'card' };
  }) as any;
  await runDailyRecurringBilling(db.pool, LIVE_ENV, { billDate: '2027-01-31', triggeredBy: 'manual', dryRun: false, confirm: true }, { attemptCharge: charge, followUp: { env: {} } });
  assert.deepEqual(seen, ['810000012']);
});

test('paused or non-live merchant accounts are skipped', async () => {
  const paused = makeDb({
    schedules: [schedule()],
    memberships: [membership()],
    merchants: [{
      location_id: 'waunakee', billing_paused: true, live_billing_enabled: true, environment: 'live',
      pass_through: true, card_fee_bps: 290, card_fee_fixed_cents: 0, ach_fee_bps: 80, ach_fee_cents: 0,
    }],
  });
  const pausedRun = await runDailyRecurringBilling(paused.pool, {}, { billDate: '2027-01-31', triggeredBy: 'cron' });
  assert.equal(pausedRun.items[0].reason, 'school_paused');

  const sandbox = makeDb({
    schedules: [schedule()],
    memberships: [membership()],
    merchants: [{
      location_id: 'waunakee', billing_paused: false, live_billing_enabled: true, environment: 'sandbox',
      pass_through: true, card_fee_bps: 290, card_fee_fixed_cents: 0, ach_fee_bps: 80, ach_fee_cents: 0,
    }],
  });
  const sandboxRun = await runDailyRecurringBilling(sandbox.pool, {}, { billDate: '2027-01-31', triggeredBy: 'cron' });
  assert.equal(sandboxRun.items[0].status, 'skipped');
});

test('live charge claims the period first, advances monthly with clamp, and a retry cannot charge twice', async () => {
  const db = makeDb({
    enabled: true,
    dryRun: false,
    schedules: [schedule()],
    memberships: [membership()],
  });
  let charges = 0;
  const charge = (async () => {
    charges += 1;
    assert.equal(db.items[0].live_claim, true);
    return { transactionId: '40056789012', paymentProfileType: 'card' };
  }) as any;
  const first = await runDailyRecurringBilling(db.pool, LIVE_ENV, {
    billDate: '2027-01-31',
    triggeredBy: 'manual',
    dryRun: false,
    confirm: true,
  }, { attemptCharge: charge, followUp: { env: {} } });
  assert.equal(first.mode, 'live');
  assert.equal(first.items[0].status, 'charged');
  assert.equal(charges, 1);
  assert.equal(db.schedules.get(SCHEDULE)!.crm_next_bill_on, '2027-02-28');

  db.schedules.get(SCHEDULE)!.crm_next_bill_on = '2027-01-31';
  const second = await runDailyRecurringBilling(db.pool, LIVE_ENV, {
    billDate: '2027-01-31',
    triggeredBy: 'manual',
    dryRun: false,
    confirm: true,
  }, { attemptCharge: charge, followUp: { env: {} } });
  assert.equal(charges, 1);
  assert.equal(second.items[0].reason, 'already_claimed');
});

test('a dry-run row does not block the later live claim of the same period', async () => {
  const db = makeDb({
    enabled: true,
    dryRun: false,
    schedules: [schedule()],
    memberships: [membership()],
  });
  await runDailyRecurringBilling(db.pool, {}, { billDate: '2027-01-31', triggeredBy: 'cron' });
  assert.equal(db.items[0].live_claim, false);
  let charges = 0;
  const live = await runDailyRecurringBilling(db.pool, LIVE_ENV, {
    billDate: '2027-01-31',
    triggeredBy: 'manual',
    dryRun: false,
    confirm: true,
  }, {
    attemptCharge: (async () => { charges += 1; return { transactionId: '1' }; }) as any,
    followUp: { env: {} },
  });
  assert.equal(charges, 1);
  assert.equal(live.items[0].status, 'charged');
  assert.equal(db.items[0].live_claim, true);
});

test('one declined schedule does not stop the rest of the batch', async () => {
  const db = makeDb({
    enabled: true,
    dryRun: false,
    schedules: [
      schedule(),
      schedule({ id: SCHEDULE_B, membership_id: MEMBERSHIP_B, gymdesk_member_id: '1002' }),
    ],
    memberships: [membership(), membership({ id: MEMBERSHIP_B })],
  });
  const result = await runDailyRecurringBilling(db.pool, LIVE_ENV, {
    billDate: '2027-01-31',
    triggeredBy: 'manual',
    dryRun: false,
    confirm: true,
  }, {
    attemptCharge: (async (_env: unknown, body: { invoiceNumber?: string }) => {
      if (String(body.invoiceNumber).includes(SCHEDULE.replace(/-/g, '').slice(-12))) {
        const err = new CrmError(402, 'charge_declined', 'declined', { responseCode: '2' });
        throw err;
      }
      return { transactionId: '99' };
    }) as any,
    followUp: { env: {} },
  });
  assert.equal(result.items.find(i => i.scheduleId === SCHEDULE)?.status, 'declined');
  assert.equal(result.items.find(i => i.scheduleId === SCHEDULE_B)?.status, 'charged');
  assert.equal(db.schedules.get(SCHEDULE)!.crm_next_bill_on, '2027-01-31');
  assert.equal(db.schedules.get(SCHEDULE_B)!.crm_next_bill_on, '2027-02-28');
});

test('cron stays dry-run while config defaults are in place', async () => {
  const db = makeDb({
    schedules: [schedule()],
    memberships: [membership()],
  });
  let charges = 0;
  const result = await runDailyRecurringBillingCron(db.pool, LIVE_ENV, {
    attemptCharge: (async () => { charges += 1; return { transactionId: '1' }; }) as any,
    now: new Date('2027-01-31T18:00:00Z'),
  });
  assert.equal(result.mode, 'dry_run');
  assert.equal(charges, 0);
});

test('manual live run requires confirm, enabled, and dry_run false', async () => {
  const db = makeDb({ enabled: true, dryRun: false, schedules: [schedule()], memberships: [membership()] });
  await assert.rejects(
    () => runDailyRecurringBilling(db.pool, LIVE_ENV, {
      billDate: '2027-01-31', triggeredBy: 'manual', dryRun: false, confirm: false,
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'confirm_required',
  );
  const disabled = makeDb({ enabled: false, dryRun: false, schedules: [schedule()], memberships: [membership()] });
  await assert.rejects(
    () => runDailyRecurringBilling(disabled.pool, LIVE_ENV, {
      billDate: '2027-01-31', triggeredBy: 'manual', dryRun: false, confirm: true,
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'runner_disabled',
  );
});

test('admin billing run routes are finance-scoped and default to dry-run', async () => {
  assert.equal(isDailyRecurringBillingPath('GET', ['v1', 'admin', 'billing', 'runs']), true);
  assert.equal(isDailyRecurringBillingPath('POST', ['v1', 'admin', 'billing', 'run']), true);
  assert.equal(isDailyRecurringBillingPath('GET', ['v1', 'admin', 'billing', 'waunakee']), false);
  const db = makeDb({ schedules: [schedule()], memberships: [membership()] });
  const posted = await handleDailyRecurringBilling({
    method: 'POST',
    parts: ['v1', 'admin', 'billing', 'run'],
    search: new URLSearchParams(),
    actor: FINANCE,
    body: { billDate: '2027-01-31' },
    pool: db.pool,
    env: {},
  });
  assert.equal(posted.status, 200);
  assert.equal((posted.body as { mode: string }).mode, 'dry_run');
  const listed = await handleDailyRecurringBilling({
    method: 'GET',
    parts: ['v1', 'admin', 'billing', 'runs'],
    search: new URLSearchParams(),
    actor: FINANCE,
    body: {},
    pool: db.pool,
    env: {},
  });
  assert.equal(listed.status, 200);
  assert.equal((listed.body as { config: { dryRun: boolean } }).config.dryRun, true);
});
