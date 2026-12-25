/**
 * Prepaid next-bill dates stay on GymDesk's later date, a missing schedule is
 * reported, and --refresh reconciles GymDesk history. Synthetic ids only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeGymdeskLoad } from '../src/gymdesk-load-run.ts';
import { importBillingSchedules, parseStagingImport, type Db } from '../src/import-job.ts';
import { applyRateOverlay, parseRateCsv, type LiveLine } from '../src/rate-overlay.ts';
import { importedNextBillOn, parseBillingFrequency } from '../src/billing.ts';
import { runDueBilling } from '../src/due-billing.ts';
import type { Queryable } from '../src/payment-link.ts';
import { main } from '../scripts/gymdesk-load.ts';
import {
  applyHistoryRemovals,
  planHistoryRefresh,
  planSchoolRefresh,
  type HistoryIncoming,
  type HistorySnapshot,
} from '../src/gymdesk-refresh.ts';

const YEARLY = '90009101';
const SIX = '90009102';
const MONTHLY = '90009103';
const FOUR = '90009104';
const TWO = '90009105';
const WEEK = '90009106';
const BLANK = '90009107';

const FAM = '00000000-0000-4000-8000-0000000000c1';

function recurringCsv(): string {
  const header = 'member_name,gymdesk_member_id,plan,amount,frequency,started,next_payment_date,discount,payment_method_type,card_on_file,record_type,status,location';
  const rows = [
    `Member Year,${YEARLY},Annual,600.00,prepaid,01/01/2026,01/01/2028,,Payment Card,yes,membership,active,Waunakee`,
    `Member Half,${SIX},Six Month,300.00,every 6 months,01/01/2026,07/01/2027,,Payment Card,yes,membership,active,Waunakee`,
    `Member Month,${MONTHLY},Standard,100.00,monthly,12/01/2026,01/01/2027,,Payment Card,yes,membership,active,Waunakee`,
    `Member Four,${FOUR},Four Week,80.00,every 4 weeks,12/04/2026,01/01/2027,,Payment Card,yes,membership,active,Waunakee`,
    `Member Two,${TWO},Two Week,40.00,every 2 weeks,12/18/2026,01/01/2027,,Payment Card,yes,membership,active,Waunakee`,
    `Member Week,${WEEK},Weekly,25.00,weekly,12/25/2026,01/01/2027,,Payment Card,yes,membership,active,Waunakee`,
    `Member Blank,${BLANK},Standard,100.00,,01/01/2026,01/01/2027,,Payment Card,yes,membership,active,Waunakee`,
  ];
  return [header, ...rows].join('\n') + '\n';
}

test('prepaid and 6-month frequencies map, and a blank frequency is rejected with the member id', () => {
  assert.equal(parseBillingFrequency('prepaid'), 'yearly');
  assert.equal(parseBillingFrequency('annual prepaid'), 'yearly');
  assert.equal(parseBillingFrequency('semi annually'), 'every_6_months');
  assert.equal(parseBillingFrequency('twice a year'), 'every_6_months');
  const parsed = parseStagingImport(recurringCsv());
  const blank = parsed.rejected.find(row => row.memberId === BLANK);
  assert.equal(blank?.reason, 'missing_frequency');
  assert.match(blank?.message || '', new RegExp(BLANK));
  assert.equal(parsed.members.find(row => row.memberId === YEARLY)?.billingCadence, 'yearly');
  assert.equal(parsed.members.find(row => row.memberId === YEARLY)?.nextBillOn, '2028-01-01');
  assert.equal(parsed.members.find(row => row.memberId === SIX)?.billingCadence, 'every_6_months');
  assert.equal(parsed.members.find(row => row.memberId === SIX)?.nextBillOn, '2027-07-01');
  assert.equal(parsed.members.some(row => row.memberId === BLANK), false);
});

test('a later GymDesk next payment is kept, including over a 2027 rate first charge', () => {
  assert.equal(importedNextBillOn({
    cadence: 'yearly',
    lastPaidOn: '2026-01-01',
    nextPaymentOn: '2028-01-01',
  }), '2028-01-01');
  assert.equal(importedNextBillOn({
    cadence: 'every_6_months',
    lastPaidOn: '2026-01-01',
    nextPaymentOn: '2027-07-01',
  }), '2027-07-01');
  const parsed = parseStagingImport(recurringCsv());
  const lines: LiveLine[] = parsed.members.map(member => ({
    key: member.memberId,
    memberId: member.memberId,
    plan: member.plan,
    amountCents: member.amountCents,
    cadence: member.billingCadence || 'monthly',
    anchorDay: member.anchorDay ?? null,
    nextPaymentOn: member.nextBillOn,
    lastPaidOn: member.memberId === YEARLY || member.memberId === SIX ? '2026-01-01' : member.lastPaidOn,
    subscriptionId: '',
    stopped: false,
    manual: false,
    locationId: 'waunakee',
    autopayMethod: 'card',
  }));
  assert.equal(lines.length, 6);
  const rates = parseRateCsv([
    'profile_id,new_rate,first_2027_charge',
    `${YEARLY},600.00,2027-01-01`,
    `${SIX},300.00,2027-01-01`,
  ].join('\n'), 'final');
  const overlay = applyRateOverlay({
    school: 'waunakee',
    lines,
    overrides: [],
    finalRows: rates,
    liveRows: [],
  });
  const byId = new Map(overlay.applied.map(line => [line.memberId, line.nextBillOn]));
  assert.equal(byId.get(YEARLY), '2028-01-01');
  assert.equal(byId.get(SIX), '2027-07-01');
  assert.equal(byId.get(MONTHLY), '2027-01-01');
  assert.equal(byId.get(FOUR), '2027-01-01');
  assert.equal(byId.get(TWO), '2027-01-01');
  assert.equal(byId.get(WEEK), '2027-01-01');
  assert.equal(overlay.applied.find(line => line.memberId === YEARLY)?.firstChargeConflict, true);
});

test('runDueBilling on 2027-01-01 does not draft the prepaid or 6-month line', async () => {
  const parsed = parseStagingImport(recurringCsv());
  const lines: LiveLine[] = parsed.members.map(member => ({
    key: member.memberId,
    memberId: member.memberId,
    plan: member.plan,
    amountCents: member.amountCents,
    cadence: member.billingCadence || 'monthly',
    anchorDay: null,
    nextPaymentOn: member.nextBillOn,
    lastPaidOn: member.memberId === YEARLY || member.memberId === SIX ? '2026-01-01' : null,
    subscriptionId: '',
    stopped: false,
    manual: false,
    locationId: 'waunakee',
    autopayMethod: 'card',
  }));
  const overlay = applyRateOverlay({
    school: 'waunakee',
    lines,
    overrides: [],
    finalRows: parseRateCsv([
      'profile_id,new_rate,first_2027_charge',
      `${YEARLY},600.00,2027-01-01`,
      `${SIX},300.00,2027-01-01`,
    ].join('\n'), 'final'),
    liveRows: [],
  });
  const rows = overlay.applied.map((line, index) => ({
    membership_id: `00000000-0000-4000-8000-0000000001${index}`,
    family_id: FAM,
    member_ref: line.memberId,
    location_id: 'waunakee',
    status: 'active',
    started_on: '2026-01-01',
    next_bill_on: line.nextBillOn,
    billing_cadence: line.cadence,
    manual_payment: false,
    autopay_method: 'card',
    discount_bps: 0,
    plan_name: line.plan,
    program: 'taekwondo',
    amount_cents: line.rate2027Cents,
    plan_interval: line.cadence,
    override_amount_cents: null,
    override_plan: null,
    override_cadence: null,
    override_first_charge_on: null,
    ignore_gymdesk_next_draft: false,
    ledger_status: null,
    automatic_retries: 0,
    ledger_period_on: null,
    ledger_retry_on: null,
  }));
  const db: Queryable = {
    async query(sql: string) {
      const q = sql.toLowerCase();
      if (q.includes('from memberships')) return { rows, rowCount: rows.length };
      if (q.includes('from merchant_accounts')) {
        return { rows: [{ pass_through: true, card_fee_bps: 290, card_fee_fixed_cents: 0, ach_fee_bps: 80, ach_fee_cents: 0 }], rowCount: 1 };
      }
      if (q.includes('from merchant_draft_weekdays')) return { rows: [], rowCount: 0 };
      if (q.includes('from family_discount_rules')) return { rows: [], rowCount: 0 };
      if (q.includes('from household_discount_rules')) return { rows: [], rowCount: 0 };
      if (q.includes('from payment_profiles')) {
        return {
          rows: [{
            owner_family_id: FAM,
            merchant_location_id: 'waunakee',
            customer_profile_id: '91000091',
            payment_profile_id: '81000091',
            method_type: 'card',
            exp_month: 12,
            exp_year: 2028,
            link_status: 'confirmed',
            link_family_id: FAM,
            link_school_id: 'waunakee',
            link_merchant_id: 'waunakee',
          }],
          rowCount: 1,
        };
      }
      if (q.includes('insert into due_billing_runs')) return { rows: [{ id: '00000000-0000-4000-8000-0000000000aa' }], rowCount: 1 };
      if (q.includes('insert into due_billing_lines')) return { rows: [], rowCount: 1 };
      if (q.includes('from membership_freezes') || q.includes('from holds h')) return { rows: [], rowCount: 0 };
      throw new Error('unexpected sql');
    },
  };
  const report = await runDueBilling(db, { merchantOrSchool: 'waunakee', billingOn: '2027-01-01' });
  const drafted = report.lines.filter(line => line.disposition === 'draft').map(line => line.memberRef);
  assert.equal(drafted.includes(YEARLY), false);
  assert.equal(drafted.includes(SIX), false);
  assert.deepEqual(drafted.sort(), [FOUR, MONTHLY, TWO, WEEK].sort());
  assert.equal(report.submitted, false);
  assert.equal(report.charged, false);
  assert.equal(report.gatewayCalls, 0);
});

test('a full-export dry run reports the membership that has no billing schedule', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gymdesk-gap-'));
  const manifest = join(dir, 'manifest.json');
  const reject = join(tmpdir(), `gymdesk-gap-reject-${Date.now()}.csv`);
  const members = [
    'Member ID,First Name,Last Name,Status,Type,Joined',
    `${YEARLY},Member,Year,Active,Member,1/1/2026`,
    `${BLANK},Member,Blank,Active,Member,1/1/2026`,
    `${MONTHLY},Member,Month,Active,Member,12/1/2026`,
  ].join('\n') + '\n';
  const recurring = [
    'member_name,gymdesk_member_id,plan,amount,frequency,started,next_payment_date,discount,payment_method_type,card_on_file,record_type,status',
    `Member Year,${YEARLY},Annual,600.00,prepaid,01/01/2026,01/01/2028,,Payment Card,yes,membership,active`,
    `Member Blank,${BLANK},Standard,100.00,,01/01/2026,01/01/2027,,Payment Card,yes,membership,active`,
    `Member Month,${MONTHLY},Standard,100.00,monthly,12/01/2026,01/01/2027,,Payment Card,yes,membership,active`,
  ].join('\n') + '\n';
  await writeFile(join(dir, 'members-active.csv'), members);
  await writeFile(join(dir, 'recurring.csv'), recurring);
  const result = await executeGymdeskLoad({
    dir,
    manifestPath: manifest,
    tier: 'full',
    commit: false,
    expectHost: '',
    databaseUrl: '',
    layout: 'full-export',
    school: 'waunakee',
    rejectPath: reject,
  });
  assert.equal(result.code, 0, result.text);
  const body = await readFile(reject, 'utf8');
  assert.match(body, new RegExp(`billing,recurring.csv,\\d+,missing_frequency,${BLANK}`));
  assert.match(body, new RegExp(`billing,recurring.csv,\\d+,no_billing_schedule,${BLANK}`));
  assert.equal(body.includes(YEARLY) && body.includes(`no_billing_schedule,${YEARLY}`), false);
  const saved = JSON.parse(await readFile(manifest, 'utf8')) as { counts: { scheduleGaps: number } };
  assert.equal(saved.counts.scheduleGaps, 1);
  await rm(dir, { recursive: true, force: true });
  await rm(reject, { force: true });
});

test('two matching memberships still receive one billing schedule', async () => {
  const member = '90009108';
  let inserted = 0;
  const db: Db = {
    async query(sql: string) {
      const q = sql.toLowerCase();
      if (q.includes('set_actor') || q.includes('import_runs') || q.includes('update memberships')) return { rows: [], rowCount: 0 };
      if (q.includes('from memberships')) {
        return {
          rows: [
            {
              id: '00000000-0000-4000-8000-000000000021',
              location_id: 'waunakee',
              billing_cadence: 'yearly',
              next_bill_on: '2028-01-01',
              discount_bps: 0,
              paid_through_on: null,
              plan_amount_cents: 60000,
              plan_name: 'Annual',
            },
            {
              id: '00000000-0000-4000-8000-000000000022',
              location_id: 'waunakee',
              billing_cadence: 'yearly',
              next_bill_on: '2027-01-01',
              discount_bps: 0,
              paid_through_on: null,
              plan_amount_cents: 60000,
              plan_name: 'Annual',
            },
          ],
          rowCount: 2,
        };
      }
      if (q.includes('from imported_billing_schedules')) return { rows: [], rowCount: 0 };
      if (q.includes('insert into imported_billing_schedules')) {
        inserted += 1;
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  const result = await importBillingSchedules(db, {
    matchLine: true,
    schedules: [{
      memberId: member,
      planName: 'Annual',
      amountCents: 60000,
      frequency: 'yearly',
      nextBillOn: '2028-01-01',
      paymentMethodType: 'Payment Card',
      status: 'active',
      discountBps: 0,
      locationId: 'waunakee',
      locationName: 'Waunakee',
      rateEffectiveOn: '2027-01-01',
    }],
  });
  assert.equal(result.skipped, 0);
  assert.equal(inserted, 1);
  assert.equal(result.outcomes[0].crmNextBillOn, '2028-01-01');
  assert.equal(result.outcomes[0].membershipId, '00000000-0000-4000-8000-000000000021');
});

test('--refresh is a known flag', async () => {
  const lines: string[] = [];
  const orig = console.error;
  console.error = (message?: unknown) => {
    lines.push(String(message ?? ''));
  };
  try {
    const code = await main(['--refresh']);
    assert.equal(code, 1);
    assert.equal(lines.some(line => line.includes('unknown argument')), false);
  } finally {
    console.error = orig;
  }
});

test('refresh updates a changed payment, never deletes one or a shop sale, and leaves another school and a non-GymDesk row', async () => {
  const existing: HistorySnapshot = {
    payments: [
      { key: 'pay:txn:waunakee:aaa', status: 'scheduled', gymdesk: true },
      { key: 'pay:txn:waunakee:gone', status: 'scheduled', gymdesk: true },
      { key: 'pay:txn:waunakee:kept', status: 'paid', gymdesk: true },
      { key: 'crm-native-payment', status: 'paid', gymdesk: false },
    ],
    bookings: [{ key: 'book:1', status: 'booked', gymdesk: true }],
    checkins: [{ key: 'ci:1', status: '2026-12-01|Tigers', gymdesk: true }],
    formerCheckins: [],
    leads: [
      { key: 'lead-1', status: 'open', gymdesk: true },
      { key: 'lead-old', status: 'inactive', gymdesk: true },
    ],
    proShop: [{ key: 'shop:1', status: 'paid', gymdesk: true }],
  };
  const incoming: HistoryIncoming = {
    payments: [{ key: 'pay:txn:waunakee:aaa', status: 'paid' }, { key: 'pay:txn:waunakee:new', status: 'paid' }],
    bookings: [{ key: 'book:1', status: 'attended' }],
    checkins: [{ key: 'ci:1', status: '2026-12-01|Tigers' }],
    formerCheckins: [],
    leads: [{ key: 'lead-new', status: 'open' }],
    proShop: [],
  };
  const plan = planSchoolRefresh(existing, incoming);
  assert.equal(plan.payments.inserted, 1);
  assert.equal(plan.payments.updated, 1);
  // One that never happened is canceled. One that was paid is history and is left alone.
  assert.deepEqual(plan.payments.removeKeys, []);
  assert.deepEqual(plan.payments.cancelKeys, ['pay:txn:waunakee:gone']);
  assert.equal(plan.payments.kept, 1);
  assert.equal(plan.bookings.updated, 1);
  assert.equal(plan.bookings.removed, 0);
  assert.equal(plan.checkins.unchanged, 1);
  assert.equal(plan.leads.inserted, 1);
  assert.equal(plan.leads.removed, 1);
  assert.deepEqual(plan.leads.removeKeys, ['lead-1']);
  assert.deepEqual([plan.proShop.removed, plan.proShop.kept, plan.proShop.removeKeys], [0, 1, []]);
  assert.equal(plan.payments.cancelKeys.includes('crm-native-payment'), false);

  const veronaOnly = planHistoryRefresh(
    [{ key: 'pay:verona', status: 'paid', gymdesk: true }],
    [],
    'delete',
  );
  assert.deepEqual(veronaOnly.removeKeys, ['pay:verona']);

  const sql: { text: string; params: unknown[] }[] = [];
  const db: Db = {
    async query(text: string, params: unknown[] = []) {
      sql.push({ text, params });
      return { rows: [], rowCount: 0 };
    },
  };
  await applyHistoryRemovals(db, 'waunakee', plan);
  const tables = sql.map(row => row.text);
  assert.equal(tables.some(text => /delete from imported_payments/i.test(text)), false);
  assert.ok(tables.some(text => /update imported_leads/i.test(text) && /inactive/i.test(text)));
  assert.equal(tables.some(text => /delete from imported_pro_shop_sales/i.test(text)), false);
  assert.equal(tables.some(text => /delete from charges/i.test(text)), false);
  assert.equal(tables.some(text => /delete from attendance/i.test(text)), false);
  assert.equal(tables.some(text => /\bdelete from bookings\b/i.test(text)), false);
  assert.equal(tables.some(text => /\bupdate leads\b/i.test(text)), false);
  assert.ok(sql.every(row => row.params[0] === 'waunakee'));
  const canceled = sql.find(row => /update imported_payments/i.test(row.text));
  assert.deepEqual(canceled?.params[1], ['pay:txn:waunakee:gone']);
  assert.match(canceled?.text || '', /gymdesk_ref is not null/);
  assert.match(canceled?.text || '', /lower\(status\) in \('scheduled', 'pending', 'overdue', 'upcoming'\)/);
});
