/**
 * Registration gate against a blank database. Synthetic ids only.
 * No names, contact details, or gateway calls.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { migrate } from '../src/migrate.ts';
import { bookClassSeat } from '../src/booking-capacity.ts';
import { enforceRegistration, getRegistrationEligibility } from '../src/registration-eligibility.ts';
import type { Actor } from '../src/auth.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_reg_gate';
const URL = `postgres://crm:crm@127.0.0.1:5432/${NAME}`;
const root = dirname(fileURLToPath(import.meta.url));

const FAM_DUE = '00000000-0000-4000-8000-000000001001';
const FAM_CARD = '00000000-0000-4000-8000-000000001002';
const FAM_LINK = '00000000-0000-4000-8000-000000001003';
const FAM_OWNER = '00000000-0000-4000-8000-000000001004';
const FAM_MANUAL = '00000000-0000-4000-8000-000000001005';
const FAM_VISIT = '00000000-0000-4000-8000-000000001006';
const FAM_TRIAL = '00000000-0000-4000-8000-000000001007';
const PLAN = '00000000-0000-4000-8000-000000001101';
const M_DUE = '00000000-0000-4000-8000-000000001201';
const M_CARD = '00000000-0000-4000-8000-000000001202';
const M_LINK = '00000000-0000-4000-8000-000000001203';
const M_MANUAL = '00000000-0000-4000-8000-000000001204';
const M_VISIT = '00000000-0000-4000-8000-000000001205';
const M_TRIAL = '00000000-0000-4000-8000-000000001206';
const FAM_NONE = '00000000-0000-4000-8000-000000001008';
const M_NONE = '00000000-0000-4000-8000-000000001207';
const MS_NONE = '00000000-0000-4000-8000-000000001306';
const MS_DUE = '00000000-0000-4000-8000-000000001301';
const MS_CARD = '00000000-0000-4000-8000-000000001302';
const MS_LINK = '00000000-0000-4000-8000-000000001303';
const MS_MANUAL = '00000000-0000-4000-8000-000000001304';
const MS_TRIAL = '00000000-0000-4000-8000-000000001305';
const PROFILE_OLD = '00000000-0000-4000-8000-000000001401';
const PROFILE_LINK = '00000000-0000-4000-8000-000000001402';
const SESSION = '00000000-0000-4000-8000-000000001501';
const SESSION_OPEN = '00000000-0000-4000-8000-000000001502';

let pool: pg.Pool;

function actor(role: 'admin' | 'staff' | 'guardian', platformRole?: string): Actor {
  return {
    role,
    email: role + '@example.test',
    locationIds: ['waunakee'],
    familyIds: role === 'guardian' ? [FAM_CARD] : [],
    memberId: null,
    canFinance: role === 'admin',
    platformRole: platformRole as Actor['platformRole'],
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
}

const ENV = { BOOKING_ENABLED: '1', BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'live', AUTHORIZENET_LIVE: '1' };

/** `startOn` null: daily billing is on, but GymDesk still charges Waunakee. */
async function billingOn(on: boolean, startOn: string | null = '2026-01-01') {
  await pool.query(`update merchant_accounts set environment = 'live', tuition_billing_on = true, billing_paused = false, billing_start_on = $1::date where location_id = 'waunakee'`, [startOn]);
  await pool.query(`update recurring_billing_config set enabled = $1, dry_run = not $1 where id = 1`, [on]);
}

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: URL });
  await migrate(pool);
  await pool.query(
    `insert into families (id) values ($1), ($2), ($3), ($4), ($5), ($6), ($7), ($8)`,
    [FAM_DUE, FAM_CARD, FAM_LINK, FAM_OWNER, FAM_MANUAL, FAM_VISIT, FAM_TRIAL, FAM_NONE],
  );
  await pool.query(
    `insert into plans (id, location_id, name, program, amount_cents, interval)
     values ($1, 'waunakee', 'Standard', 'taekwondo', 6400, 'monthly')`,
    [PLAN],
  );
  const people: Array<[string, string, string]> = [
    [M_DUE, FAM_DUE, 'active'],
    [M_CARD, FAM_CARD, 'active'],
    [M_LINK, FAM_LINK, 'active'],
    [M_MANUAL, FAM_MANUAL, 'active'],
    [M_VISIT, FAM_VISIT, 'active'],
    [M_TRIAL, FAM_TRIAL, 'trial'],
    [M_NONE, FAM_NONE, 'active'],
  ];
  for (const [id, family, status] of people) {
    await pool.query(
      `insert into members (id, family_id, location_id, first_name, last_name, status)
       values ($1, $2, 'waunakee', 'Sample', 'Student', $3)`,
      [id, family, status],
    );
  }
  const memberships: Array<[string, string, string, boolean]> = [
    [MS_DUE, FAM_DUE, 'active', false],
    [MS_CARD, FAM_CARD, 'active', false],
    [MS_LINK, FAM_LINK, 'active', false],
    [MS_MANUAL, FAM_MANUAL, 'active', true],
    [MS_TRIAL, FAM_TRIAL, 'trial', false],
    [MS_NONE, FAM_NONE, 'active', false],
  ];
  for (const [id, family, status, manual] of memberships) {
    await pool.query(
      `insert into memberships (id, family_id, location_id, plan_id, status, biller, started_on, anchor_on, manual_payment, gymdesk_member_id)
       values ($1, $2, 'waunakee', $3, $4, 'lvlup', '2026-01-01', '2026-01-01', $5, $6)`,
      [id, family, PLAN, status, manual, '900099' + id.slice(-2)],
    );
  }
  await pool.query(
    `insert into membership_members (membership_id, member_id) values
       ($1, $2), ($3, $4), ($5, $6), ($7, $8), ($9, $10), ($11, $12)`,
    [MS_DUE, M_DUE, MS_CARD, M_CARD, MS_LINK, M_LINK, MS_MANUAL, M_MANUAL, MS_TRIAL, M_TRIAL, MS_NONE, M_NONE],
  );
  await pool.query(
    `insert into billing_charge_ledger (
       membership_id, location_id, period_on, invoice_number, amount_cents, status,
       automatic_retries, needs_staff, retry_on
     ) values ($1, 'waunakee', '2026-11-01', 'inv-sample-due', 6400, 'failed', 1, true, '2026-11-04')`,
    [MS_DUE],
  );
  await pool.query(
    `insert into payment_profiles (
       id, location_id, family_id, customer_profile_id, payment_profile_id,
       method_type, exp_month, exp_year, link_status, environment
     ) values
       ($1, 'waunakee', $2, '910000111', '810000111', 'card', 1, 2020, 'confirmed', 'sandbox'),
       ($3, 'waunakee', $4, '910000222', '810000222', 'card', 12, 2030, 'confirmed', 'sandbox')`,
    [PROFILE_OLD, FAM_CARD, PROFILE_LINK, FAM_OWNER],
  );
  await pool.query(
    `insert into payment_profile_links (profile_id, family_id, location_id, merchant_location_id)
     values ($1, $2, 'waunakee', 'waunakee')`,
    [PROFILE_LINK, FAM_LINK],
  );
  await pool.query(
    `insert into class_sessions (id, location_id, title, starts_at, ends_at, capacity, waitlist_capacity, status)
     values ($1, 'waunakee', 'Sample class', now() + interval '1 day', now() + interval '25 hours', 4, 2, 'scheduled')`,
    [SESSION],
  );
  await pool.query(
    `insert into class_sessions (id, location_id, title, starts_at, ends_at, capacity, waitlist_capacity, status)
     values ($1, 'waunakee', 'Open sample class', '2027-06-15T18:00:00Z', '2027-06-15T19:00:00Z', 4, 2, 'scheduled')`,
    [SESSION_OPEN],
  );
});

after(async () => {
  if (pool) await pool.end();
});

test('migration 131 enables row level security and adds no client policy', () => {
  const sql = readFileSync(join(root, '../migrations/131_registration_block_overrides.sql'), 'utf8');
  assert.match(sql, /enable row level security/i);
  assert.equal(/create policy/i.test(sql), false);
  assert.match(sql, /131/);
});

test('past due, expired card, sibling link, manual pay, visitor, and trial', async () => {
  const due = await getRegistrationEligibility(pool, M_DUE, { locationId: 'waunakee', asOf: '2026-12-10' });
  assert.equal(due.allowed, false);
  assert.deepEqual(due.reasons, ['past_due', 'no_payment_method']);
  assert.equal(due.amountDue, 6400);

  const expired = await getRegistrationEligibility(pool, M_CARD, { locationId: 'waunakee', asOf: '2026-12-10' });
  assert.deepEqual(expired.reasons, ['no_payment_method']);

  const linked = await getRegistrationEligibility(pool, M_LINK, { locationId: 'waunakee', asOf: '2026-12-10' });
  assert.equal(linked.allowed, true);
  assert.deepEqual(linked.reasons, []);

  const manual = await getRegistrationEligibility(pool, M_MANUAL, { locationId: 'waunakee', asOf: '2026-12-10' });
  assert.equal(manual.allowed, true);

  const visitor = await getRegistrationEligibility(pool, M_VISIT, { locationId: 'waunakee', asOf: '2026-12-10' });
  assert.equal(visitor.exempt, 'visitor');
  assert.equal(visitor.allowed, true);

  const trial = await getRegistrationEligibility(pool, M_TRIAL, { locationId: 'waunakee', asOf: '2026-12-10' });
  assert.equal(trial.exempt, 'trial');
  assert.equal(trial.allowed, true);
});

test('front desk cannot override, and a school lead override is stored without a card number', async () => {
  await assert.rejects(
    () => enforceRegistration(pool, {
      actor: actor('guardian', 'family'),
      memberId: M_CARD,
      locationId: 'waunakee',
      targetKind: 'class',
      targetId: SESSION,
    }),
    (err: unknown) => {
      assert.equal((err as { code?: string }).code, 'no_payment_method');
      assert.equal((err as { message?: string }).message, 'Please update your payment method');
      return true;
    },
  );
  await assert.rejects(
    () => enforceRegistration(pool, {
      actor: actor('staff', 'front_desk'),
      memberId: M_CARD,
      locationId: 'waunakee',
      targetKind: 'class',
      targetId: SESSION,
      overrideReason: 'Front desk wants to book this class today',
    }),
    (err: unknown) => (err as { code?: string }).code === 'no_payment_method',
  );
  await billingOn(true);
  await assert.rejects(
    () => bookClassSeat(pool, actor('admin'), {
      sessionId: SESSION,
      memberId: M_CARD,
    }, ENV),
    (err: unknown) => (err as { code?: string }).code === 'override_reason_required',
  );
  const booked = await bookClassSeat(pool, actor('staff', 'school_lead'), {
    sessionId: SESSION,
    memberId: M_CARD,
    overrideReason: 'School lead confirmed the family will pay at the desk',
  }, ENV);
  assert.equal(booked.status, 201);
  const audit = await pool.query(
    `select reasons, amount_cents, actor_role, staff_reason from registration_block_overrides where member_id = $1`,
    [M_CARD],
  );
  assert.equal(audit.rowCount, 1);
  assert.deepEqual(audit.rows[0].reasons, ['no_payment_method']);
  assert.equal(audit.rows[0].amount_cents, 0);
  assert.equal(audit.rows[0].actor_role, 'school_lead');
  assert.equal(String(audit.rows[0].staff_reason).includes('910000'), false);

  const locked = await pool.query(`select relrowsecurity from pg_class where relname = 'registration_block_overrides'`);
  assert.equal(locked.rows[0].relrowsecurity, true);
  const policies = await pool.query(
    `select polname from pg_policy where polrelid = 'registration_block_overrides'::regclass`,
  );
  assert.deepEqual(policies.rows, []);
});

test('an active member with no card books until this CRM bills tuition, and is blocked after', async () => {
  const none = await getRegistrationEligibility(pool, M_NONE, { locationId: 'waunakee', asOf: '2026-12-10' });
  assert.deepEqual(none.reasons, ['no_payment_method']);

  const family: Actor = {
    role: 'guardian',
    email: 'parent@example.test',
    locationIds: [],
    familyIds: [FAM_NONE],
    memberId: null,
    canFinance: false,
    exp: Math.floor(Date.now() / 1000) + 3600,
  };

  await billingOn(false);
  const open = await bookClassSeat(pool, family, {
    sessionId: SESSION_OPEN,
    memberId: M_NONE,
  }, ENV);
  assert.equal(open.status, 201);
  assert.equal((open.body as { result?: string }).result, 'booked');

  await pool.query(`update bookings set status = 'cancelled' where member_id = $1`, [M_NONE]);
  await billingOn(true, null);
  assert.equal((await bookClassSeat(pool, family, { sessionId: SESSION_OPEN, memberId: M_NONE }, ENV)).status, 201, 'another school went first');

  await pool.query(`update bookings set status = 'cancelled' where member_id = $1`, [M_NONE]);
  await billingOn(true);

  await assert.rejects(
    () => bookClassSeat(pool, family, {
      sessionId: SESSION_OPEN,
      memberId: M_NONE,
    }, ENV),
    (err: unknown) => {
      assert.equal((err as { code?: string }).code, 'no_payment_method');
      assert.equal((err as { message?: string }).message, 'Please update your payment method');
      return true;
    },
  );
});
