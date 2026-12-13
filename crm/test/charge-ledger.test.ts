/**
 * Per-charge ledger and per-school pause. No network and no live credentials.
 * The in-memory query mock enforces the (membership, billing period) unique key.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runScheduledCharges, type DueCharge } from '../src/recurring-billing.ts';
import {
  claimChargePeriod,
  handleSchoolGates,
  schoolChargeAllowed,
} from '../src/charge-ledger.ts';
import type { Actor } from '../src/auth.ts';
import type { Queryable } from '../src/payment-link.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const M1 = '00000000-0000-4000-8000-000000000001';
const M2 = '00000000-0000-4000-8000-000000000002';

const SANDBOX = {
  BILLING_CHARGES_ENABLED: '1',
  AUTHORIZENET_MODE: 'sandbox',
  AUTHORIZENET_API_LOGIN_ID: 'sandbox-login',
  AUTHORIZENET_TRANSACTION_KEY: 'sandbox-transaction-key-123',
};

type MerchantRow = {
  location_id: string;
  label?: string;
  environment: string;
  live_billing_enabled: boolean;
  billing_paused: boolean;
};

type LedgerRow = {
  id: string;
  membership_id: string;
  location_id: string;
  period_on: string;
  invoice_number: string;
  amount_cents: number;
  status: string;
  gateway_trans_id: string | null;
  gateway_code: string | null;
  failure_reason: string | null;
  automatic_retries: number;
  needs_staff: boolean;
  retry_on: string | null;
  first_failed_on: string | null;
};

function makeDb() {
  let seq = 0;
  const merchants = new Map<string, MerchantRow>();
  const ledger: LedgerRow[] = [];
  const seenSql: string[] = [];
  const empty = { rows: [] as Record<string, unknown>[], rowCount: 0 };

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().replace(/\s+/g, ' ').trim();
    if (q.startsWith('select') && q.includes('from merchant_accounts')) {
      const rows = [...merchants.values()];
      return { rows, rowCount: rows.length };
    }
    if (q.startsWith('insert into merchant_accounts')) {
      const [locationId, label, paused] = params as [string, string, boolean];
      let row = merchants.get(locationId);
      if (!row) {
        row = {
          location_id: locationId,
          label,
          environment: 'sandbox',
          live_billing_enabled: false,
          billing_paused: paused,
        };
        merchants.set(locationId, row);
      } else {
        row.billing_paused = paused;
      }
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (q.startsWith('insert into billing_charge_ledger')) {
      const [membershipId, locationId, periodOn, invoice, amount] = params as [string, string, string, string, number];
      if (ledger.some(row => row.membership_id === membershipId && row.period_on === periodOn)) return empty;
      const row: LedgerRow = {
        id: 'led-' + (++seq),
        membership_id: membershipId,
        location_id: locationId,
        period_on: periodOn,
        invoice_number: invoice,
        amount_cents: amount,
        status: 'pending',
        gateway_trans_id: null,
        gateway_code: null,
        failure_reason: null,
        automatic_retries: 0,
        needs_staff: false,
        retry_on: null,
        first_failed_on: null,
      };
      ledger.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (q.startsWith('select status')) {
      const [membershipId, periodOn] = params as [string, string];
      const row = ledger.find(item => item.membership_id === membershipId && item.period_on === periodOn);
      return row
        ? {
          rows: [{
            status: row.status,
            automatic_retries: row.automatic_retries,
            needs_staff: row.needs_staff,
            retry_on: row.retry_on,
            first_failed_on: row.first_failed_on,
          }],
          rowCount: 1,
        }
        : empty;
    }
    if (q.startsWith('update billing_charge_ledger') && q.includes("and status = 'failed'")) {
      const [membershipId, periodOn, invoice, amount] = params as [string, string, string, number];
      const row = ledger.find(item => item.membership_id === membershipId && item.period_on === periodOn && item.status === 'failed');
      if (!row) return empty;
      row.status = 'pending';
      row.invoice_number = invoice;
      row.amount_cents = amount;
      row.gateway_trans_id = null;
      row.gateway_code = null;
      row.failure_reason = null;
      row.automatic_retries = typeof params[4] === 'number' ? params[4] : 1;
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (q.startsWith('update billing_charge_ledger') && q.includes("and status = 'pending'")) {
      const [membershipId, periodOn, status, transId, code, reason, retries, needsStaff, retryOn] = params as [
        string, string, string, string | null, string | null, string | null, number | null, boolean | null, string | null,
      ];
      const row = ledger.find(item => item.membership_id === membershipId && item.period_on === periodOn && item.status === 'pending');
      if (!row) return empty;
      row.status = status;
      row.gateway_trans_id = transId;
      row.gateway_code = code;
      row.failure_reason = reason;
      if (retries != null) row.automatic_retries = retries;
      if (needsStaff != null) row.needs_staff = needsStaff;
      row.retry_on = retryOn;
      if (params[11] && !row.first_failed_on) row.first_failed_on = String(params[11]);
      return { rows: [], rowCount: 1 };
    }
    throw new Error('unexpected sql: ' + sql);
  };

  const db = { query } as Queryable & SqlPool;
  return {
    db,
    ledger,
    seenSql,
    merchants,
    allow(locationId: string, patch: Partial<MerchantRow> = {}) {
      merchants.set(locationId, {
        location_id: locationId,
        environment: 'sandbox',
        live_billing_enabled: true,
        billing_paused: false,
        ...patch,
      });
    },
  };
}

function finance(): Actor {
  return {
    role: 'admin',
    email: 'finance@example.test',
    locationIds: ['waunakee'],
    familyIds: [],
    memberId: null,
    canFinance: true,
    exp: 9999999999,
  };
}

function plainStaff(): Actor {
  return {
    role: 'staff',
    email: 'desk@example.test',
    locationIds: ['waunakee'],
    familyIds: [],
    memberId: null,
    canFinance: false,
    exp: 9999999999,
  };
}

function due(partial: Partial<DueCharge> & Pick<DueCharge, 'id' | 'invoiceNumber' | 'on'>): DueCharge {
  return {
    memberId: null,
    locationId: 'waunakee',
    amountCents: 6000,
    autopayMethod: 'card',
    profiles: [{ customerProfileId: '910000020', paymentProfileId: '810000012', methodType: 'card' }],
    ...partial,
  };
}

function charger() {
  const calls: { amountCents?: number; invoiceNumber?: string }[] = [];
  const attemptCharge = (async (_env: unknown, body: { amountCents?: number; invoiceNumber?: string }) => {
    calls.push(body);
    return {
      submitted: true,
      approved: true,
      mode: 'sandbox' as const,
      transactionId: '40000011111',
      responseCode: '1',
      authCode: null,
      avsResultCode: null,
      messages: [],
      raw: {},
      paymentProfileType: 'card' as const,
    };
  });
  return { attemptCharge, calls };
}

test('the same membership and billing period cannot be claimed twice', async () => {
  const db = makeDb();
  const period = { membershipId: M1, locationId: 'waunakee', periodOn: '2027-01-15', invoiceNumber: 'm1-a', amountCents: 6000 };
  const first = await claimChargePeriod(db.db, period);
  const second = await claimChargePeriod(db.db, { ...period, invoiceNumber: 'm1-b', amountCents: 6100 });
  assert.equal(first.claimed, true);
  assert.equal(first.reason, 'inserted');
  assert.equal(second.claimed, false);
  assert.equal(second.reason, 'in_flight');
  assert.equal(db.ledger.length, 1);
  assert.equal(db.ledger[0].status, 'pending');
  assert.equal(db.ledger[0].amount_cents, 6000);
});

test('a different period, and a different membership on the same period, are each their own row', async () => {
  const db = makeDb();
  const a = await claimChargePeriod(db.db, { membershipId: M1, locationId: 'waunakee', periodOn: '2027-01-15', invoiceNumber: 'a', amountCents: 6000 });
  const b = await claimChargePeriod(db.db, { membershipId: M1, locationId: 'waunakee', periodOn: '2027-02-15', invoiceNumber: 'b', amountCents: 6000 });
  const c = await claimChargePeriod(db.db, { membershipId: M2, locationId: 'waunakee', periodOn: '2027-01-15', invoiceNumber: 'c', amountCents: 6000 });
  assert.equal(a.claimed && b.claimed && c.claimed, true);
  assert.equal(db.ledger.length, 3);
});

test('a charge is recorded pending before the gateway and charged after, and a rerun does not charge again', async () => {
  const db = makeDb();
  db.allow('waunakee');
  const gate = charger();
  const input = { due: [due({ id: M1, invoiceNumber: 'm1-2027-01', on: '2027-01-15' })] };
  const first = await runScheduledCharges(SANDBOX, input, { db: db.db, attemptCharge: gate.attemptCharge as any });
  assert.equal(first.chargedCount, 1);
  assert.equal(first.items[0].outcome, 'charged');
  assert.equal(gate.calls.length, 1);
  assert.equal(db.ledger.length, 1);
  assert.equal(db.ledger[0].status, 'charged');
  assert.equal(db.ledger[0].gateway_trans_id, '40000011111');
  const pendingBeforeGateway = db.seenSql.findIndex(sql => sql.includes('insert into billing_charge_ledger'));
  const finishAt = db.seenSql.findIndex(sql => sql.includes("and status = 'pending'"));
  assert.ok(pendingBeforeGateway >= 0 && finishAt > pendingBeforeGateway);

  const second = await runScheduledCharges(SANDBOX, input, { db: db.db, attemptCharge: gate.attemptCharge as any });
  assert.equal(second.chargedCount, 0);
  assert.equal(second.skippedCount, 1);
  assert.equal(second.items[0].outcome, 'skipped_already_charged');
  assert.equal(second.items[0].reason, 'already_charged');
  assert.equal(gate.calls.length, 1);
  assert.equal(db.ledger.length, 1);
});

test('two due rows for one membership and one period call the gateway once', async () => {
  const db = makeDb();
  db.allow('waunakee');
  const gate = charger();
  const result = await runScheduledCharges(SANDBOX, {
    due: [
      due({ id: M1, invoiceNumber: 'm1-first', on: '2027-01-15' }),
      due({ id: M1, invoiceNumber: 'm1-second', on: '2027-01-15', amountCents: 6100 }),
    ],
  }, { db: db.db, attemptCharge: gate.attemptCharge as any });
  assert.equal(gate.calls.length, 1);
  assert.equal(result.chargedCount, 1);
  assert.equal(result.skippedCount, 1);
  assert.equal(db.ledger.length, 1);
});

test('a pending row left by a crash blocks a second gateway call', async () => {
  const db = makeDb();
  db.allow('waunakee');
  await claimChargePeriod(db.db, {
    membershipId: M1, locationId: 'waunakee', periodOn: '2027-01-15', invoiceNumber: 'm1-2027-01', amountCents: 6000,
  });
  const gate = charger();
  const result = await runScheduledCharges(SANDBOX, {
    due: [due({ id: M1, invoiceNumber: 'm1-2027-01', on: '2027-01-15' })],
  }, { db: db.db, attemptCharge: gate.attemptCharge as any });
  assert.equal(gate.calls.length, 0);
  assert.equal(result.items[0].outcome, 'skipped_already_charged');
  assert.equal(result.items[0].reason, 'in_flight');
  assert.equal(db.ledger[0].status, 'pending');
});

test('a decline with no retry delay flags staff and is not charged again', async () => {
  const db = makeDb();
  db.allow('waunakee');
  let attempts = 0;
  const attemptCharge = (async () => {
    attempts += 1;
    throw new CrmError(402, 'declined', 'declined', { gatewayCode: '2' });
  }) as any;
  const input = { due: [due({ id: M1, invoiceNumber: 'm1-2027-01', on: '2027-01-15' })], runOn: '2027-01-15' };
  const failed = await runScheduledCharges(SANDBOX, input, { db: db.db, attemptCharge });
  assert.equal(failed.items[0].outcome, 'failed');
  assert.equal(failed.items[0].needsStaff, true);
  assert.equal(failed.items[0].reason, 'retry_delay_unconfigured');
  assert.equal(db.ledger[0].needs_staff, true);
  const again = await runScheduledCharges(SANDBOX, input, { db: db.db, attemptCharge });
  assert.equal(again.items[0].reason, 'retry_exhausted');
  assert.equal(attempts, 1);
});

test('a configured delay retries exactly once, then a second decline flags staff', async () => {
  const db = makeDb();
  db.allow('waunakee');
  let attempts = 0;
  const attemptCharge = (async () => {
    attempts += 1;
    if (attempts === 1) throw new CrmError(402, 'declined', 'declined', { gatewayCode: '2' });
    if (attempts === 2) throw new CrmError(402, 'declined', 'declined again', { gatewayCode: '2' });
    return { transactionId: 'should-not-charge', paymentProfileType: 'card' as const };
  }) as any;
  const env = { ...SANDBOX, BILLING_DECLINE_RETRY_DELAY: '3d' };
  const dueRow = due({ id: M1, invoiceNumber: 'm1-2027-01', on: '2027-01-15' });
  const failed = await runScheduledCharges(env, { due: [dueRow], runOn: '2027-01-15' }, { db: db.db, attemptCharge });
  assert.equal(failed.items[0].outcome, 'awaiting_retry');
  assert.equal(failed.items[0].retryOn, '2027-01-18');
  assert.equal(attempts, 1);
  const early = await runScheduledCharges(env, { due: [dueRow], runOn: '2027-01-16' }, { db: db.db, attemptCharge });
  assert.equal(early.items[0].outcome, 'awaiting_retry');
  assert.equal(early.items[0].reason, 'retry_not_due');
  assert.equal(attempts, 1);
  const retried = await runScheduledCharges(env, { due: [dueRow], runOn: '2027-01-18' }, { db: db.db, attemptCharge });
  assert.equal(retried.items[0].outcome, 'failed');
  assert.equal(retried.items[0].needsStaff, true);
  assert.equal(attempts, 2);
  const stopped = await runScheduledCharges(env, { due: [dueRow], runOn: '2027-01-20' }, { db: db.db, attemptCharge });
  assert.equal(stopped.items[0].reason, 'retry_exhausted');
  assert.equal(attempts, 2);
});

test('a paused school, a school that is not enabled, and a live merchant environment are not charged', async () => {
  const db = makeDb();
  db.allow('waunakee', { billing_paused: true });
  db.allow('verona', { live_billing_enabled: false });
  db.allow('eastmad', { environment: 'live' });
  const gate = charger();
  const result = await runScheduledCharges(SANDBOX, {
    due: [
      due({ id: M1, invoiceNumber: 'w', on: '2027-01-15', locationId: 'waunakee' }),
      due({ id: M2, invoiceNumber: 'v', on: '2027-01-15', locationId: 'verona' }),
      due({ id: M1, invoiceNumber: 'e', on: '2027-02-15', locationId: 'eastmad' }),
    ],
  }, { db: db.db, attemptCharge: gate.attemptCharge as any });
  assert.equal(gate.calls.length, 0);
  assert.equal(result.schoolPausedCount, 3);
  assert.equal(result.chargedCount, 0);
  assert.deepEqual(result.items.map(item => item.reason), ['school_paused', 'school_billing_off', 'school_environment_live']);
  assert.equal(db.ledger.length, 0);
});

test('a school with no merchant row is not chargeable', () => {
  assert.equal(schoolChargeAllowed(undefined), false);
});

test('live mode is refused before the ledger and before the gateway', async () => {
  const db = makeDb();
  db.allow('waunakee');
  const gate = charger();
  const result = await runScheduledCharges(
    { ...SANDBOX, AUTHORIZENET_LIVE: '1' },
    { due: [due({ id: M1, invoiceNumber: 'm1-2027-01', on: '2027-01-15' })] },
    { db: db.db, attemptCharge: gate.attemptCharge as any },
  );
  assert.equal(gate.calls.length, 0);
  assert.equal(result.items[0].gatewayCode, 'live_disabled');
  assert.equal(db.ledger.length, 0);

  const liveMode = await runScheduledCharges(
    { ...SANDBOX, AUTHORIZENET_MODE: 'live', AUTHORIZENET_LIVE: '1' },
    { due: [due({ id: M1, invoiceNumber: 'm1-2027-01', on: '2027-01-15' })] },
    { db: db.db, attemptCharge: gate.attemptCharge as any },
  );
  assert.equal(liveMode.items[0].reason, 'school_environment_mismatch');
  assert.equal(gate.calls.length, 0);

  db.allow('waunakee', { environment: 'live', live_billing_enabled: true });
  const liveSchool = await runScheduledCharges(
    { ...SANDBOX, AUTHORIZENET_MODE: 'live', AUTHORIZENET_LIVE: '1' },
    { due: [due({ id: M1, invoiceNumber: 'm1-live', on: '2027-01-15' })] },
    { db: db.db, attemptCharge: gate.attemptCharge as any },
  );
  assert.equal(liveSchool.items[0].outcome, 'charged');
  assert.equal(liveSchool.mode, 'live');
  assert.equal(gate.calls.length, 1);
});

test('the charge flag off stays a dry run and writes no ledger row', async () => {
  const db = makeDb();
  db.allow('waunakee');
  const gate = charger();
  const result = await runScheduledCharges(
    {},
    { due: [due({ id: M1, invoiceNumber: 'm1-2027-01', on: '2027-01-15' })] },
    { db: db.db, attemptCharge: gate.attemptCharge as any },
  );
  assert.equal(result.items[0].outcome, 'dry_run');
  assert.equal(gate.calls.length, 0);
  assert.equal(db.ledger.length, 0);
  assert.equal(db.seenSql.length, 0);
});

test('the pause switch sets billing_paused and refuses a live-enable payload', async () => {
  const db = makeDb();
  db.allow('waunakee');
  await assert.rejects(
    handleSchoolGates({
      method: 'POST',
      parts: ['v1', 'billing', 'school-gates'],
      actor: finance(),
      body: { locationId: 'waunakee', paused: true, liveBillingEnabled: true },
      pool: db.db,
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'live_disabled',
  );
  assert.equal(db.merchants.get('waunakee')!.billing_paused, false);
  assert.equal(db.seenSql.length, 0);

  const saved = await handleSchoolGates({
    method: 'POST',
    parts: ['v1', 'billing', 'school-gates'],
    actor: finance(),
    body: { locationId: 'waunakee', paused: true },
    pool: db.db,
  });
  const sql = db.seenSql[0];
  assert.match(sql, /billing_paused = excluded\.billing_paused/);
  assert.doesNotMatch(sql, /live_billing_enabled\s*=/);
  assert.doesNotMatch(sql, /environment = 'live'/);
  assert.match(sql, /'sandbox', false/);
  assert.equal((saved.body as any).paused, true);
  assert.equal((saved.body as any).liveBillingEnabled, true);
  assert.equal((saved.body as any).chargeable, false);
  assert.equal((saved.body as any).liveMode, 'refused');

  const gate = charger();
  const result = await runScheduledCharges(SANDBOX, {
    due: [due({ id: M1, invoiceNumber: 'm1-2027-01', on: '2027-01-15' })],
  }, { db: db.db, attemptCharge: gate.attemptCharge as any });
  assert.equal(gate.calls.length, 0);
  assert.equal(result.items[0].reason, 'school_paused');

  await assert.rejects(
    handleSchoolGates({
      method: 'POST',
      parts: ['v1', 'billing', 'school-gates'],
      actor: plainStaff(),
      body: { locationId: 'waunakee', paused: false },
      pool: db.db,
    }),
    (err: unknown) => err instanceof CrmError && err.status === 403,
  );
});

test('dunning flag uses the configured day-3 and day-7 retries, then stops', async () => {
  const db = makeDb();
  db.allow('waunakee');
  let attempts = 0;
  const attemptCharge = (async () => {
    attempts += 1;
    throw new CrmError(402, 'declined', 'declined', { gatewayCode: '2' });
  }) as any;
  const env = {
    ...SANDBOX,
    PAYMENT_DUNNING_ENABLED: '1',
    BILLING_RETRY_DAYS: '3,7',
    BILLING_NOTICE_ON: 'first,final',
  };
  const dueRow = due({ id: M1, invoiceNumber: 'm1-2027-01', on: '2027-01-15' });
  const first = await runScheduledCharges(env, { due: [dueRow], runOn: '2027-01-15' }, { db: db.db, attemptCharge });
  assert.equal(first.items[0].outcome, 'awaiting_retry');
  assert.equal(first.items[0].retryOn, '2027-01-18');
  assert.equal(attempts, 1);
  const second = await runScheduledCharges(env, { due: [dueRow], runOn: '2027-01-18' }, { db: db.db, attemptCharge });
  assert.equal(second.items[0].outcome, 'awaiting_retry');
  assert.equal(second.items[0].retryOn, '2027-01-22');
  assert.equal(attempts, 2);
  const third = await runScheduledCharges(env, { due: [dueRow], runOn: '2027-01-22' }, { db: db.db, attemptCharge });
  assert.equal(third.items[0].outcome, 'failed');
  assert.equal(third.items[0].needsStaff, true);
  assert.equal(attempts, 3);
  const stopped = await runScheduledCharges(env, { due: [dueRow], runOn: '2027-01-23' }, { db: db.db, attemptCharge });
  assert.equal(stopped.items[0].reason, 'retry_exhausted');
  assert.equal(attempts, 3);
});

test('billing flags stay off and the hyperdrive binding is unchanged', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const wrangler = readFileSync(join(root, 'worker', 'wrangler.jsonc'), 'utf8');
  assert.match(wrangler, /"BILLING_CHARGES_ENABLED": "0"/);
  assert.match(wrangler, /"AUTHORIZENET_MODE": "sandbox"/);
  assert.match(wrangler, /"BILLING_DECLINE_RETRY_DELAY": "3d"/);
  assert.match(wrangler, /"BILLING_RETRY_DAYS": "3,7"/);
  assert.match(wrangler, /"PAYMENT_RECEIPTS_ENABLED": "0"/);
  assert.match(wrangler, /"PAYMENT_DECLINE_NOTICES_ENABLED": "0"/);
  assert.match(wrangler, /"PAYMENT_DECLINE_SMS_ENABLED": "0"/);
  assert.match(wrangler, /"PAYMENT_DUNNING_ENABLED": "0"/);
  assert.match(wrangler, /"STAFF_REFUNDS_ENABLED": "0"/);
  assert.match(wrangler, /"id": "d711e181a6bb4f869ca9ac79f69382f7"/);
  assert.equal(wrangler.includes('"AUTHORIZENET_LIVE"'), false);
  const ledger = readFileSync(join(root, 'migrations', '054_billing_charge_ledger.sql'), 'utf8');
  assert.match(ledger, /unique \(membership_id, period_on\)/);
  assert.match(ledger, /billing_paused boolean not null default false/);
  assert.equal(/live_billing_enabled\s*=\s*true/i.test(ledger), false);
});
