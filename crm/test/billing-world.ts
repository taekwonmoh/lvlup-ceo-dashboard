/**
 * Invented families, a fake card network, and a pretend clock for the daily billing tests.
 * Everything runs on a real local database. Nothing leaves this machine.
 */
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { runDailyRecurringBilling, type DailyRunDeps, type DailyRunInput } from '../src/daily-recurring-billing.ts';
import { CrmError } from '../src/errors.ts';
import { migrate } from '../src/migrate.ts';
import { storeVaultedProfile } from '../src/payment-link.ts';
import { recordGatewayPayment } from '../src/payments-ledger.ts';
import { dispatchCrm } from '../worker/src/routes.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

const SECRET = 'local-secret';


/** The load that brought every GymDesk payment saved at this moment: a whole file, back to `from`. */
export const gymdeskFile = (pool: { query: (sql: string, args: unknown[]) => Promise<unknown> }, school: string, loadedAt: string, from = '2024-01-01') => pool.query(
  `insert into import_runs (source, status, summary, finished_at) values ('gymdesk-full-export', 'ok', $1, $2::timestamptz)`, [JSON.stringify({ school, paymentsSkipped: 0, firstPaymentOn: from }), loadedAt]);

export const ENV: Record<string, string> = {
  BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'live', AUTHORIZENET_LIVE: '1',
  AUTHORIZENET_API_LOGIN_ID: 'test-login', AUTHORIZENET_TRANSACTION_KEY: 'test-transaction-key-123',
  // Every school has its own card login.
  ...Object.fromEntries(['WAUNAKEE', 'EASTMAD', 'VERONA', 'DEFOREST', 'GONINJA_WAUNAKEE', 'GONINJA_VERONA'].flatMap(account => [
    [`AUTHORIZENET_API_LOGIN_ID__${account}`, `test-login-${account}`], [`AUTHORIZENET_TRANSACTION_KEY__${account}`, 'test-transaction-key-123'],
  ])),
  MEMBERS_PIPELINE_WRITE_ENABLED: '1', MEMBERSHIP_LIFECYCLE_ENABLED: '1', HOLD_CANCEL_CRM_ENABLED: '1', PROFILE_EDIT_ENABLED: '1',
};

export type Charge = { profile: string; cents: number; invoice: string; merchant: string; at: string };
export type Answer = 'approve' | 'decline' | 'drop' | 'held' | 'login' | 'duplicate' | 'gone' | 'inactive';
export type Kid = { family: string; member: string; membership: string; schedule: string; gymdesk: string; profile: string; name: string };

export type KidInput = {
  family?: string; location?: string; name?: string; dueOn?: string; cents?: number; cadence?: string; anchor?: number | null;
  cash?: boolean; card?: boolean; bank?: boolean; status?: string; memberStatus?: string; planCents?: number; planName?: string; started?: string;
  schedule?: boolean;
};

export async function makeWorld(database: string) {
  bootstrapDatabase(database);
  grantCrmApp();
  const pool = new pg.Pool({ connectionString: 'postgres://crm:crm@127.0.0.1:5432/' + database });
  await migrate(pool);
  const charges: Charge[] = [];
  const receipts: Array<Record<string, any>> = [];
  const answers = new Map<string, Answer[]>();
  let clock = '2027-01-01';
  let made = 0;
  let trans = 60000000000;

  const attempt = async (_env: unknown, body: any) => {
    charges.push({ profile: String(body.paymentProfileId), cents: body.amountCents, invoice: body.invoiceNumber, merchant: String(body.merchantLocationId), at: clock });
    const answer = answers.get(String(body.paymentProfileId))?.shift() || 'approve';
    if (answer === 'drop') throw new CrmError(502, 'gateway_unreachable', 'Could not reach Authorize.net.');
    if (answer === 'held') throw new CrmError(402, 'charge_error', 'Held for review.', { responseCode: '4' });
    if (answer === 'duplicate') throw new CrmError(402, 'charge_error', 'A duplicate transaction has been submitted.', { responseCode: '3', gatewayCode: '11' });
    if (answer === 'login') throw new CrmError(502, 'charge_error', 'User authentication failed.', { gatewayCode: 'E00007' });
    if (answer === 'gone') throw new CrmError(402, 'charge_error', 'The record cannot be found.', { gatewayCode: 'E00040', responseCode: null, resultCode: 'Error' });
    if (answer === 'inactive') throw new CrmError(402, 'charge_error', 'The merchant login ID or password is invalid or the account is inactive.', { gatewayCode: '13', responseCode: '3' });
    if (answer === 'decline') throw new CrmError(402, 'charge_declined', 'This transaction has been declined.', { responseCode: '2', gatewayCode: '2' });
    return { transactionId: String(++trans) };
  };
  const deps = (over: Partial<DailyRunDeps> = {}): DailyRunDeps => ({
    attemptCharge: attempt as any, now: new Date(clock + 'T12:00:00Z'), followUp: { env: {} } as any, ...over,
  });

  const world = {
    pool, charges, receipts, answers, deps,
    at(day: string) { clock = day; return world; },
    today: () => clock,
    rows: async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows as Array<Record<string, any>>,
    one: async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0] as Record<string, any>,
    /** Billing on for Waunakee and East Madison from Jan 1, no card fee, GymDesk payments loaded up to then. */
    async reset() {
      clock = '2027-01-01';
      charges.length = 0;
      receipts.length = 0;
      answers.clear();
      await pool.query(`truncate families, members, memberships, guardians, plans, imported_billing_schedules, imported_payments, recurring_billing_runs, recurring_billing_items,
        billing_charge_ledger, manual_payments, import_runs, declined_card_rescues, job_runs, audit_log, payment_profiles, imported_cim_links cascade`);
      await pool.query(`update recurring_billing_config set enabled = true, dry_run = false, max_days_late = 5, retry_days = '3,7', decline_notices = false, finish_memberships = true`);
      await pool.query(`update merchant_accounts set environment = 'live', billing_paused = false, billing_day_cap_cents = null, pass_through = false, card_fee_bps = 300, ach_fee_bps = 0, ach_fee_cents = 50,
        tuition_billing_on = location_id in ('waunakee', 'eastmad'), billing_start_on = null`);
      for (const location of ['waunakee', 'eastmad']) await world.startOn(location, '2027-01-01');
    },
    /** The school's first billing day, with somebody else's GymDesk payment from that day, so everything before it counts as loaded. */
    async startOn(location: string, day: string) {
      await pool.query('update merchant_accounts set billing_start_on = $2::date where location_id = $1', [location, day]);
      await pool.query(`insert into imported_payments (location_id, gymdesk_member_id, gymdesk_ref, paid_on, amount_cents, status, kind, imported_at)
        values ($1, 'gd-other', $2, $3::date, 4200, 'void', 'tuition', $3::date + time '18:00')`, [location, `ref-${++made}`, day]);
      await gymdeskFile(pool, location, `${day} 18:00`);
    },
    async plan(location: string, name: string, cents: number, interval = 'monthly') {
      const found = await world.one(`select id::text as id from plans where location_id = $1 and name = $2 and amount_cents = $3 and interval::text = $4`, [location, name, cents, interval]);
      return (found || await world.one(
        `insert into plans (location_id, name, program, amount_cents, interval, public_sale) values ($1, $2, 'taekwondo', $3, $4::plan_interval, true) returning id::text as id`, [location, name, cents, interval],
      )).id as string;
    },
    async kid(input: KidInput = {}): Promise<Kid> {
      made += 1;
      const n = made;
      const location = input.location || 'waunakee';
      const name = input.name || `Kid${n}`;
      const dueOn = input.dueOn || '2027-01-01';
      const cents = input.cents ?? 10000;
      const cadence = input.cadence || 'monthly';
      const gymdesk = `gd-${n}`;
      let family = input.family || '';
      if (!family) {
        family = (await world.one(`insert into families (display_name) values ('Sample') returning id::text as id`)).id;
        const guardian = await world.one(`insert into guardians (email, first_name, last_name) values ($1, 'Pat', 'Sample') returning id`, [`parent${n}@example.test`]);
        await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [family, guardian.id]);
      }
      const plan = await world.plan(location, input.planName || 'Standard', input.planCents ?? cents, cadence);
      const member = (await world.one(
        `insert into members (family_id, location_id, first_name, last_name, status) values ($1, $2, $3, 'Sample', $4::member_status) returning id::text as id`,
        [family, location, name, input.memberStatus || 'active'],
      )).id;
      const membership = (await world.one(
        `insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on, manual_payment, autopay_method, gymdesk_member_id, anchor_day)
         values ($1, $2, $3, $4::membership_status, 'gymdesk', $5::date, $5::date, $6::date, $7, $8, $9, $10) returning id::text as id`,
        [family, location, plan, input.status || 'active', input.started || '2025-01-01', dueOn, input.cash === true, input.cash ? null : input.bank ? 'bank' : 'card', gymdesk, input.anchor ?? null],
      )).id;
      await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, member]);
      let schedule = '';
      if (input.schedule !== false) {
        schedule = (await world.one(
          `insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, payment_method_type, gymdesk_next_bill_on, crm_next_bill_on)
           values ($1, $1, $2, $3, $4, $5, $6, 'active', $7, $8::date, $8::date) returning id::text as id`,
          [location, gymdesk, membership, input.planName || 'Standard', cents, cadence, input.cash ? 'manual' : 'card', dueOn],
        )).id;
      }
      const profile = String(81000000 + n);
      if (input.card !== false && !input.cash) await world.card(family, location, profile, { bank: input.bank });
      return { family, member, membership, schedule, gymdesk, profile, name };
    },
    async card(family: string, location: string, profile: string, over: { bank?: boolean; expYear?: number } = {}) {
      await storeVaultedProfile(pool as any, {
        merchantLocationId: location, familyId: family, customerProfileId: '91' + profile.slice(2), paymentProfileId: profile,
        methodType: over.bank ? 'bank' : 'card', brand: over.bank ? null : 'Visa', last4: profile.slice(-4), expMonth: over.bank ? null : 12, expYear: over.bank ? null : over.expYear ?? 2099, environment: 'live',
      } as any);
    },
    run: (input: Partial<DailyRunInput> = {}, over: Partial<DailyRunDeps> = {}, env: Record<string, string> = {}) =>
      runDailyRecurringBilling(pool as any, { ...ENV, ...env } as any, { triggeredBy: 'cron', ...input }, deps(over)),
    /** Run one day after another, like the morning job. */
    async through(from: string, to: string) {
      for (let day = Date.parse(from); day <= Date.parse(to); day += 86400000) await world.at(new Date(day).toISOString().slice(0, 10)).run();
    },
    gymdeskPaid: (kid: Kid, on: string, cents = 10000, over: Record<string, unknown> = {}) => pool.query(
      `insert into imported_payments (location_id, gymdesk_member_id, member_id, gymdesk_ref, paid_on, amount_cents, status, kind, total_cents, fee_cents, tax_cents, refunded_cents, description, imported_at)
       values ($1, $2, $3, $4, $5::date, $6, $7, $12, $8, $9, $10, $11, $13, $5::date + time '18:00')`,
      [over.location || 'waunakee', kid.gymdesk, kid.member, `ref-${++made}`, on, cents, over.status || 'paid', over.total ?? null, over.fee ?? null, over.tax ?? null, over.refunded ?? null, over.kind ?? 'tuition', over.words ?? null],
    ),
    deskPaid: (family: string, on: string, cents: number, over: Record<string, unknown> = {}) => recordGatewayPayment(pool as any, {
      claimKey: `desk-${++made}`, locationId: 'waunakee', familyId: family, paidOn: on, method: 'check', transactionId: null, source: 'manual',
      lines: [{ category: 'tuition', description: 'Tuition', amountCents: cents }], ...over,
    } as any),
    item: (kid: Kid, dueOn: string) => world.one(`select * from recurring_billing_items where schedule_id = $1 and bill_date = $2::date`, [kid.schedule, dueOn]),
    ledger: async (kid: Kid, dueOn: string) => (await world.one(`select status from billing_charge_ledger where membership_id = $1 and period_on = $2::date`, [kid.membership, dueOn]))?.status as string | undefined,
    nextBill: async (kid: Kid) => (await world.one(`select coalesce(crm_next_bill_on, gymdesk_next_bill_on)::text as on from imported_billing_schedules where id = $1`, [kid.schedule])).on as string,
    login: (over: Record<string, unknown> = {}) => 'Bearer ' + signToken({
      role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', ...over,
    } as any, SECRET),
    async call(who: string, method: string, path: string, body?: unknown, env: Record<string, string> = {}) {
      return await dispatchCrm({
        method, url: new URL('http://127.0.0.1' + path), authorization: who, readBody: async () => JSON.stringify(body ?? {}),
        pool, env: { ...ENV, ...env }, tokenSecret: SECRET, allowLocalTokens: true,
      } as any) as { status: number; body: any };
    },
  };
  return world;
}

export type World = Awaited<ReturnType<typeof makeWorld>>;
