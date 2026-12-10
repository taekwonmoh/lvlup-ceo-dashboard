/**
 * Migration 127 against a blank database. Synthetic ids only.
 * No names, phones, or contact addresses. No gateway.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { migrate } from '../src/migrate.ts';
import { runDueBilling } from '../src/due-billing.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_due_billing';
const URL = `postgres://crm:crm@127.0.0.1:5432/${NAME}`;

const FAM_A = '00000000-0000-4000-8000-0000000000a1';
const FAM_B = '00000000-0000-4000-8000-0000000000b2';
const FAM_C = '00000000-0000-4000-8000-0000000000c3';
const FAM_D = '00000000-0000-4000-8000-0000000000d4';
const FAM_E = '00000000-0000-4000-8000-0000000000e5';
const PLAN = '00000000-0000-4000-8000-000000000201';
const PLAN_2 = '00000000-0000-4000-8000-000000000202';
const PLAN_G = '00000000-0000-4000-8000-000000000203';
const MS_A = '00000000-0000-4000-8000-000000000301';
const MS_B = '00000000-0000-4000-8000-000000000302';
const MS_ZERO = '00000000-0000-4000-8000-000000000303';
const MS_MANUAL = '00000000-0000-4000-8000-000000000304';
const MS_NONE = '00000000-0000-4000-8000-000000000305';
const MS_DUP_1 = '00000000-0000-4000-8000-000000000306';
const MS_DUP_2 = '00000000-0000-4000-8000-000000000307';
const MS_OLD = '00000000-0000-4000-8000-000000000308';
const MS_RETRY = '00000000-0000-4000-8000-000000000309';
const MS_THIRD = '00000000-0000-4000-8000-000000000310';
const MS_EARLY_1 = '00000000-0000-4000-8000-000000000311';
const MS_EARLY_2 = '00000000-0000-4000-8000-000000000312';
const MS_GN = '00000000-0000-4000-8000-000000000313';
const PROFILE = '00000000-0000-4000-8000-000000000401';
const PROFILE_OLD = '00000000-0000-4000-8000-000000000402';
const PROFILE_GN = '00000000-0000-4000-8000-000000000403';

let pool: pg.Pool;

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: URL });
  await migrate(pool);
});

after(async () => {
  if (pool) await pool.end();
});

async function seed() {
  await pool.query(
    `insert into families (id) values ($1), ($2), ($3), ($4), ($5)`,
    [FAM_A, FAM_B, FAM_C, FAM_D, FAM_E],
  );
  await pool.query(
    `insert into plans (id, location_id, name, program, amount_cents, interval) values
       ($1, 'waunakee', 'Standard', 'taekwondo', 10000, 'monthly'),
       ($2, 'waunakee', 'Standard', 'taekwondo', 10000, 'monthly'),
       ($3, 'goninjaW', 'After School', 'goninja', 8900, 'weekly'),
       ('00000000-0000-4000-8000-000000000204', 'waunakee', 'Comp', 'taekwondo', 0, 'monthly')`,
    [PLAN, PLAN_2, PLAN_G],
  );
  const rows: Array<[string, string, string, string, string, boolean, string | null, string]> = [
    [MS_A, FAM_A, PLAN, '2026-06-01', '2027-01-01', false, 'card', '90008201'],
    [MS_B, FAM_B, PLAN, '2026-06-01', '2027-01-01', false, 'card', '90008202'],
    [MS_ZERO, FAM_A, '00000000-0000-4000-8000-000000000204', '2026-06-01', '2027-01-01', false, 'card', '90008203'],
    [MS_MANUAL, FAM_A, PLAN, '2026-06-01', '2027-01-01', true, 'card', '90008204'],
    [MS_NONE, FAM_C, PLAN, '2026-06-01', '2027-01-01', false, 'card', '90008205'],
    [MS_DUP_1, FAM_D, PLAN, '2026-06-01', '2027-01-01', false, 'card', '90008206'],
    [MS_DUP_2, FAM_D, PLAN_2, '2026-06-01', '2027-01-01', false, 'card', '90008206'],
    [MS_RETRY, FAM_A, PLAN, '2026-06-01', '2027-02-01', false, 'card', '90008207'],
    [MS_EARLY_1, FAM_E, PLAN, '2026-01-01', '2027-02-01', false, 'card', '90008208'],
    [MS_EARLY_2, FAM_E, PLAN, '2026-02-01', '2027-02-01', false, 'card', '90008209'],
    [MS_THIRD, FAM_E, PLAN, '2026-03-01', '2027-01-01', false, 'card', '90008210'],
  ];
  for (const row of rows) {
    await pool.query(
      `insert into memberships
         (id, family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on,
          gymdesk_member_id, billing_cadence, manual_payment, autopay_method, discount_bps)
       values ($1, $2, 'waunakee', $3, 'active', 'gymdesk', $4, $4, $5, $8, 'monthly', $6, $7, 0)`,
      row,
    );
  }
  await pool.query(
    `insert into memberships
       (id, family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on, gymdesk_member_id)
     values ($1, $2, 'waunakee', $3, 'superseded', 'gymdesk', '2026-01-01', '2026-01-01', '2027-01-01', '90008211')`,
    [MS_OLD, FAM_A, PLAN],
  );
  await pool.query(
    `insert into memberships
       (id, family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on,
        gymdesk_member_id, billing_cadence, manual_payment, autopay_method)
     values ($1, $2, 'goninjaW', $3, 'active', 'gymdesk', '2026-06-01', '2026-06-01', '2027-01-01',
             '90008212', 'weekly', false, 'card')`,
    [MS_GN, FAM_A, PLAN_G],
  );
  await pool.query(
    `insert into payment_profiles
       (id, location_id, family_id, customer_profile_id, payment_profile_id, method_type, exp_month, exp_year, link_status, environment)
     values
       ($1, 'waunakee', $2, '91000031', '81000012', 'card', 12, 2028, 'confirmed', 'sandbox'),
       ($3, 'waunakee', $2, '91000032', '81000099', 'card', 11, 2026, 'confirmed', 'sandbox'),
       ($4, 'goninja_waunakee', $2, '91000033', '81000044', 'card', 6, 2028, 'confirmed', 'sandbox')`,
    [PROFILE, FAM_A, PROFILE_OLD, PROFILE_GN],
  );
  await pool.query(
    `insert into payment_profile_links (profile_id, family_id, location_id, merchant_location_id)
     values ($1, $2, 'waunakee', 'waunakee'),
            ($1, $3, 'waunakee', 'waunakee'),
            ($1, $4, 'waunakee', 'waunakee'),
            ($1, $5, 'waunakee', 'waunakee'),
            ($6, $2, 'goninjaW', 'goninja_waunakee')`,
    [PROFILE, FAM_A, FAM_B, FAM_D, FAM_E, PROFILE_GN],
  );
  await pool.query(
    `insert into billing_charge_ledger
       (membership_id, location_id, period_on, invoice_number, amount_cents, status, automatic_retries)
     values ($1, 'waunakee', '2026-12-29', 'period-90008207', 10000, 'failed', 0)`,
    [MS_RETRY],
  );
  await pool.query(
    `insert into merchant_draft_weekdays (merchant_location_id, method_type, weekday)
     values ('goninja_waunakee', 'card', 2), ('goninja_waunakee', 'bank', 2),
            ('goninja_verona', 'card', 2), ('goninja_verona', 'bank', 2)`,
  );
}

test('one profile serves two families at the same school, and a cross-merchant link is rejected', async () => {
  await seed();
  const policies = await pool.query(
    `select c.relname
       from pg_policy pol
       join pg_class c on c.oid = pol.polrelid
      where c.relname in (
        'payment_profile_links', 'merchant_draft_weekdays', 'due_billing_runs', 'due_billing_lines'
      )`,
  );
  assert.deepEqual(policies.rows, []);
  const rls = await pool.query(
    `select c.relname
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relname in (
          'payment_profile_links', 'merchant_draft_weekdays', 'due_billing_runs', 'due_billing_lines'
        )
        and c.relrowsecurity = false`,
  );
  assert.deepEqual(rls.rows, []);

  await assert.rejects(
    pool.query(
      `insert into payment_profile_links (profile_id, family_id, location_id, merchant_location_id)
       values ($1, $2, 'verona', 'waunakee')`,
      [PROFILE, FAM_C],
    ),
    /school is not on that merchant|family is not at that school|crosses merchants/,
  );
  await pool.query(
    `insert into memberships
       (id, family_id, location_id, plan_id, status, biller, started_on, anchor_on, gymdesk_member_id)
     values ('00000000-0000-4000-8000-000000000399', $1, 'verona', $2, 'active', 'gymdesk', '2026-01-01', '2026-01-01', '90008299')`,
    [FAM_C, PLAN],
  );
  await assert.rejects(
    pool.query(
      `insert into payment_profile_links (profile_id, family_id, location_id, merchant_location_id)
       values ($1, $2, 'verona', 'waunakee')`,
      [PROFILE, FAM_C],
    ),
    /school is not on that merchant/,
  );

  const report = await runDueBilling(pool, { merchantOrSchool: 'waunakee', billingOn: '2027-01-01' });
  assert.equal(report.dryRun, true);
  assert.equal(report.charged, false);
  assert.equal(report.submitted, false);
  assert.equal(report.gatewayCalls, 0);
  const drafts = report.lines.filter(line => line.disposition === 'draft');
  const sibling = drafts.find(line => line.membershipId === MS_B);
  assert.ok(sibling);
  assert.equal(sibling?.paymentProfileId, '81000012');
  assert.equal(sibling?.merchantLocationId, 'waunakee');
  assert.equal(drafts.some(line => line.paymentProfileId === '81000099'), false);
  assert.equal(report.lines.some(line => line.membershipId === MS_OLD), false);
  assert.equal(report.lines.find(line => line.membershipId === MS_ZERO)?.reason, 'zero_amount');
  assert.equal(report.lines.find(line => line.membershipId === MS_MANUAL)?.reason, 'manual_pay');
  assert.equal(report.lines.find(line => line.membershipId === MS_NONE)?.reason, 'no_saved_payment');
  const dupes = report.lines.filter(line => line.memberRef === '90008206');
  assert.equal(dupes.filter(line => line.disposition === 'draft').length, 1);
  assert.equal(dupes.filter(line => line.reason === 'duplicate_line').length, 1);
  const third = report.lines.find(line => line.membershipId === MS_THIRD);
  assert.equal(third?.discountCents, 3000);
  assert.equal(third?.tuitionCents, 7000);
  assert.equal(third?.feeCents, 203);
  const retry = report.lines.find(line => line.membershipId === MS_RETRY);
  assert.equal(retry?.retry, true);
  assert.equal(retry?.disposition, 'draft');

  const stored = await pool.query(
    `select dry_run, submitted, charged, gateway_calls from due_billing_runs`,
  );
  assert.equal(stored.rows[0].dry_run, true);
  assert.equal(stored.rows[0].submitted, false);
  assert.equal(stored.rows[0].charged, false);
  assert.equal(stored.rows[0].gateway_calls, 0);

  const january = await runDueBilling(pool, { merchantOrSchool: 'goninjaW', billingOn: '2027-01-01' });
  assert.equal(january.lines.some(line => line.membershipId === MS_GN), false);
  const tuesday = await runDueBilling(pool, { merchantOrSchool: 'goninja_waunakee', billingOn: '2027-01-05' });
  const goninja = tuesday.lines.find(line => line.membershipId === MS_GN);
  assert.equal(goninja?.disposition, 'draft');
  assert.equal(goninja?.merchantLocationId, 'goninja_waunakee');
  assert.equal(goninja?.paymentProfileId, '81000044');

  const blocked = await runDueBilling(pool, {
    merchantOrSchool: 'eastmad',
    billingOn: '2027-01-01',
    dryRun: false,
    env: { BILLING_CHARGES_ENABLED: '0' },
  });
  assert.equal(blocked.chargeBlock, 'billing_flag');
  assert.equal(blocked.gatewayCalls, 0);
  assert.equal(blocked.charged, false);
});
