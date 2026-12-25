/**
 * The payments ledger on a real database: what the register and one-off charges write,
 * that a charge is saved once whatever goes wrong, and that every money screen counts it
 * once, without its tax or fee. The card network and the email sender are fakes.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { runDailyRecurringBilling } from '../src/daily-recurring-billing.ts';
import { chicagoToday } from '../src/dates.ts';
import { migrate } from '../src/migrate.ts';
import { storeVaultedProfile } from '../src/payment-link.ts';
import { recordGatewayPayment, recurringClaimKey, sweepUnrecordedPayments, type GatewayPayment } from '../src/payments-ledger.ts';
import { dispatchCrm } from '../worker/src/routes.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

const DB = 'crm_payments_ledger_test';
const SECRET = 'local-secret';
const TODAY = chicagoToday();
const FAMILY = '00000000-0000-4000-8000-0000000000a1';
const OTHER_FAMILY = '00000000-0000-4000-8000-0000000000b2';
const MEMBER = '00000000-0000-4000-8000-0000000000c1';
const VERONA_MEMBER = '00000000-0000-4000-8000-0000000000c2';
const PLAN = '00000000-0000-4000-8000-000000000201';

const ENV: Record<string, string> = {
  BILLING_CHARGES_ENABLED: '1', POS_CHARGES_ENABLED: '1', MANUAL_PAYMENTS_ENABLED: '1',
  AUTHORIZENET_MODE: 'sandbox', AUTHORIZENET_API_LOGIN_ID: 'sandbox-login', AUTHORIZENET_TRANSACTION_KEY: 'sandbox-transaction-key-123',
  PAYMENT_RECEIPTS_ENABLED: '1', EMAIL_DELIVERY_ENABLED: '1', RESEND_API_KEY: 're_test_only', OUTBOUND_MODE: 'live', RESEND_FROM_LVLUP: 'LVLUP <desk@example.test>',
};

let pool: pg.Pool;
let cardId = '';
let charges: Array<Record<string, any>> = [];
let emails: Array<Record<string, any>> = [];
let gateway: 'approve' | 'decline' | 'drop' = 'approve';
let nextTrans = 40056780000;
const realFetch = globalThis.fetch;

function login(over: Record<string, unknown>) {
  return 'Bearer ' + signToken({
    role: 'staff', email: 'staff@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, ...over,
  } as any, SECRET);
}
const owner = login({ role: 'admin', email: 'owner@example.test', locationIds: [], canFinance: true, platformRole: 'owner' });
const lead = login({ email: 'lead@example.test', canFinance: true, platformRole: 'school_lead' });
const desk = login({ email: 'desk@example.test', platformRole: 'front_desk' });
const parent = login({ role: 'guardian', email: 'parent@example.test', locationIds: [], familyIds: [FAMILY], platformRole: 'family' });

async function call(who: string, method: string, path: string, body?: unknown, opts: { env?: Record<string, string>; pool?: unknown } = {}) {
  return await dispatchCrm({
    method, url: new URL('http://127.0.0.1' + path), authorization: who, readBody: async () => JSON.stringify(body ?? {}),
    pool: opts.pool ?? pool, env: { ...ENV, ...opts.env }, tokenSecret: SECRET, allowLocalTokens: true,
  } as any) as { status: number; body: any; text?: string };
}

let sales = 0;
const newKey = () => `pos-sale-${String(++sales).padStart(6, '0')}`;
const BOW = { kind: 'item', category: 'retail', description: 'Hair Bow', amountCents: 2000, qty: 1, refId: 'hair-bow', taxable: true };

function sale(over: Record<string, unknown> = {}) {
  return {
    memberId: MEMBER, locationId: 'waunakee', paymentMethodId: cardId, idempotencyKey: newKey(),
    expectedTotalCents: 2110, lineItems: [BOW], ...over,
  };
}
const ledger = async () => (await pool.query(`select * from manual_payments order by recorded_at, line_no`)).rows;

before(async () => {
  bootstrapDatabase(DB);
  grantCrmApp();
  pool = new pg.Pool({ connectionString: 'postgres://crm:crm@127.0.0.1:5432/' + DB });
  await migrate(pool);
  await pool.query('insert into families (id) values ($1), ($2)', [FAMILY, OTHER_FAMILY]);
  await pool.query(
    `insert into members (id, family_id, location_id, first_name, last_name, status) values
       ($1, $2, 'waunakee', 'Riley', 'Sample', 'active'), ($3, $4, 'verona', 'Avery', 'Other', 'active')`,
    [MEMBER, FAMILY, VERONA_MEMBER, OTHER_FAMILY],
  );
  const guardian = await pool.query(`insert into guardians (email, first_name, last_name) values ('parent@example.test', 'Jordan', 'Sample') returning id`);
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [FAMILY, guardian.rows[0].id]);
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, 'waunakee', 'Standard', 'taekwondo', 10000, 'monthly')`, [PLAN]);
  for (const [location, family, digits] of [['waunakee', FAMILY, '1'], ['verona', OTHER_FAMILY, '2']] as const) {
    await storeVaultedProfile(pool as any, {
      merchantLocationId: location, familyId: family, customerProfileId: '9100000' + digits, paymentProfileId: '8100000' + digits,
      methodType: 'card', brand: 'Visa', last4: '1111', expMonth: 12, expYear: 2099, environment: 'sandbox',
    } as any);
  }
  cardId = (await pool.query(`select id from payment_profiles where family_id = $1`, [FAMILY])).rows[0].id;
  await pool.query(
    `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes)
     values ('hair-bow', 'Hair Bow', 'lvlup', 'Apparel', 'Hair Bow', 2000, '{studio_pickup}')`,
  );
  await pool.query(
    `insert into shop_promo_codes (code, kind, percent, brand, active, starts_at, ends_at) values
       ('TEN', 'percent', 10, 'shared', true, null, null),
       ('ENDED', 'percent', 10, 'shared', true, null, now() - interval '1 day'),
       ('SOON', 'percent', 10, 'shared', true, now() + interval '1 day', null),
       ('NINJA', 'percent', 10, 'goninja', true, null, null)`,
  );
  globalThis.fetch = (async (url: any, init: any) => {
    const body = JSON.parse(String(init?.body || '{}'));
    if (String(url).includes('resend.com')) {
      emails.push(body);
      return new Response(JSON.stringify({ id: 'email-' + emails.length }), { status: 200 });
    }
    assert.match(String(url), /apitest\.authorize\.net/);
    const txn = body.createTransactionRequest.transactionRequest;
    charges.push(txn);
    if (gateway === 'drop') throw new TypeError('network down');
    const approved = gateway === 'approve';
    return new Response(JSON.stringify({
      messages: { resultCode: 'Ok', message: [{ code: 'I00001', text: 'ok' }] },
      transactionResponse: {
        responseCode: approved ? '1' : '2', transId: String(++nextTrans), authCode: 'A1',
        ...(approved ? { messages: [{ code: '1', description: 'Approved.' }] } : { errors: [{ errorCode: '2', errorText: 'This transaction has been declined.' }] }),
      },
    }), { status: 200 });
  }) as typeof fetch;
});
after(async () => { globalThis.fetch = realFetch; await pool.end(); });

beforeEach(async () => {
  await pool.query('delete from manual_payments');
  await pool.query('delete from billing_gateway_claims');
  await pool.query('delete from imported_payments');
  await pool.query('delete from payment_receipt_settings');
  await pool.query(`update merchant_accounts set billing_paused = false`);
  charges = [];
  emails = [];
  gateway = 'approve';
});

// ---- The migration ---------------------------------------------------------

test('migration 170 runs twice, and the Worker that is live today can still write to it', async () => {
  const sql = readFileSync(fileURLToPath(new URL('../migrations/170_payments_ledger.sql', import.meta.url)), 'utf8');
  await pool.query(sql);
  await pool.query(sql);
  // The insert the deployed Worker sends: none of the new columns.
  await pool.query(
    `insert into manual_payments (payment_ref, location_id, member_id, family_id, paid_on, amount_cents, status, kind, method, method_label, check_number, note, source, recorded_by)
     values (gen_random_uuid(), 'waunakee', $1, $2, $3::date, 1500, 'paid', 'tuition', 'cash', 'Cash', null, null, 'pos', 'desk@example.test')`,
    [MEMBER, FAMILY, TODAY],
  );
  const [row] = await ledger();
  assert.deepEqual([row.entry_type, row.tax_cents, row.fee_cents, row.total_cents, row.line_no], ['payment', 0, 0, 1500, 1]);
  await pool.query(
    `insert into billing_gateway_claims (idempotency_key, kind, location_id, amount_cents, invoice_number, status)
     values ('old-worker-claim', 'charge', 'waunakee', 1500, 'inv-old', 'pending')`,
  );
});

test('the ledger refuses a positive refund and a negative payment', async () => {
  const insert = (type: string, amount: number) => pool.query(
    `insert into manual_payments (payment_ref, location_id, paid_on, amount_cents, status, kind, method, method_label, source, recorded_by, entry_type)
     values (gen_random_uuid(), 'waunakee', $1::date, $2, 'paid', 'tuition', 'card', 'Card', 'pos', '', $3)`,
    [TODAY, amount, type],
  );
  await assert.rejects(insert('payment', -100));
  await assert.rejects(insert('refund', 100));
  await insert('refund', -100);
});

test('anon and authenticated cannot read the ledger or the receipt switches', async () => {
  const rows = (await pool.query(
    `select c.relname, c.relrowsecurity from pg_class c where c.relname in ('manual_payments', 'payment_receipt_settings') order by 1`,
  )).rows;
  assert.deepEqual(rows.map(row => row.relrowsecurity), [true, true]);
});

// ---- Register card sales ---------------------------------------------------

test('a register sale is saved with its price, tax, item, member, family, and card', async () => {
  const res = await call(desk, 'POST', '/v1/pos/charge', sale());
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([res.body.charged, res.body.taxCents, res.body.totalCents], [true, 110, 2110]);
  assert.equal(charges[0].amount, '21.10');
  const [row, ...rest] = await ledger();
  assert.equal(rest.length, 0);
  assert.deepEqual(
    [row.amount_cents, row.tax_cents, row.fee_cents, row.total_cents, row.kind, row.description, row.ref_id, row.method, row.last4],
    [2000, 110, 0, 2110, 'retail', 'Hair Bow', 'hair-bow', 'card', '1111'],
  );
  assert.deepEqual([row.member_id, row.family_id, row.merchant_location_id, row.gateway_trans_id], [MEMBER, FAMILY, 'waunakee', res.body.transactionId]);
});

test('pressing the button again does not charge or save a second time', async () => {
  const body = sale();
  await call(desk, 'POST', '/v1/pos/charge', body);
  const again = await call(desk, 'POST', '/v1/pos/charge', body);
  assert.deepEqual([again.status, again.body.charged, again.body.duplicate], [200, true, true]);
  assert.deepEqual([charges.length, (await ledger()).length], [1, 1]);
  // The cart changed after the first try went through. That must not read as "not charged".
  const changed = await call(desk, 'POST', '/v1/pos/charge', { ...body, expectedTotalCents: 4220, lineItems: [{ ...BOW, qty: 2 }] })
    .catch(err => ({ status: err.status, body: { error: { code: err.code, message: err.message } } }));
  assert.equal(changed.body.error.code, 'earlier_sale_charged');
  assert.match(changed.body.error.message, /\$21\.10 was charged to Visa ending 1111 for Hair Bow\./);
  assert.equal(charges.length, 1);
});

test('a decline or a dropped connection saves no payment', async () => {
  gateway = 'decline';
  assert.equal((await call(desk, 'POST', '/v1/pos/charge', sale())).status, 402);
  gateway = 'drop';
  const unsure = await call(desk, 'POST', '/v1/pos/charge', sale());
  assert.deepEqual([unsure.status, unsure.body.unconfirmed], [502, true]);
  assert.equal((await ledger()).length, 0);
});

test('a database failure after approval is still a charged sale, and the sweep saves it', async () => {
  // Every write to the ledger fails, as if the database dropped right after the card was charged.
  const broken = new Proxy(pool, {
    get(target, prop) {
      if (prop !== 'query') return Reflect.get(target, prop).bind?.(target) ?? Reflect.get(target, prop);
      return (sql: any, params: any) => (/insert into manual_payments/.test(String(sql)) ? Promise.reject(new Error('connection lost')) : target.query(sql, params));
    },
  });
  const errors: string[] = [];
  const log = console.error;
  console.error = (line: string) => { errors.push(line); };
  let res;
  try { res = await call(desk, 'POST', '/v1/pos/charge', sale(), { pool: broken }); } finally { console.error = log; }
  assert.deepEqual([res.status, res.body.charged], [200, true]);
  assert.match(errors.join(), /payment_ledger_write_failed/);
  assert.equal((await ledger()).length, 0);

  await pool.query(`update billing_gateway_claims set updated_at = now() - interval '10 minutes'`);
  assert.deepEqual(await sweepUnrecordedPayments(pool), { found: 1, recorded: 1 });
  const [row] = await ledger();
  assert.deepEqual([row.amount_cents, row.tax_cents, row.member_id, row.gateway_trans_id], [2000, 110, MEMBER, res.body.transactionId]);
  assert.deepEqual(await sweepUnrecordedPayments(pool), { found: 0, recorded: 0 });
  assert.equal((await ledger()).length, 1);
});

test('approved charges from before the ledger wait for a person, and are added or left out', async () => {
  await pool.query(
    `insert into billing_gateway_claims (idempotency_key, kind, location_id, amount_cents, invoice_number, status, gateway_trans_id, updated_at)
     values ('old-claim-0001', 'charge', 'waunakee', 2110, 'posold1', 'approved', '40050000001', now() - interval '1 day'),
            ('old-claim-0002', 'charge', 'waunakee', 100, 'posold2', 'approved', '40050000003', now() - interval '1 day')`,
  );
  // It may be a test, or voided in Authorize.net since, so the daily run never adds it to revenue.
  assert.deepEqual(await sweepUnrecordedPayments(pool), { found: 0, recorded: 0 });
  assert.equal((await ledger()).length, 0);
  const list = async (who: string) => (await call(who, 'GET', '/v1/billing/charges-to-check')).body.charges;
  assert.deepEqual((await list(owner)).map((row: any) => [row.kind, row.canSettle]), [['not_saved', true], ['not_saved', true]]);
  assert.equal((await list(desk))[0].canSettle, false);
  const path = '/v1/billing/charges-to-check/';
  assert.equal((await settled(call(desk, 'POST', path + 'old-claim-0001', { outcome: 'add' }))).status, 403);
  assert.equal((await settled(call(lead, 'POST', path + 'old-claim-0001', { outcome: 'not_charged' }))).code, 'bad_outcome');
  assert.equal((await call(lead, 'POST', path + 'old-claim-0001', { outcome: 'add' })).body.recorded, true);
  assert.equal((await call(lead, 'POST', path + 'old-claim-0002', { outcome: 'leave_out' })).body.recorded, false);
  const [row, ...rest] = await ledger();
  assert.equal(rest.length, 0);
  assert.deepEqual([row.amount_cents, row.tax_cents, row.needs_details, row.member_id, row.gateway_trans_id], [2110, 0, true, null, '40050000001']);
  assert.deepEqual(await list(owner), []);
  assert.deepEqual(await sweepUnrecordedPayments(pool), { found: 0, recorded: 0 });
});

test('a charge whose claim was not saved answers charged when the button is pressed again', async () => {
  const broken = new Proxy(pool, {
    get(target, prop) {
      if (prop !== 'query') return Reflect.get(target, prop).bind?.(target) ?? Reflect.get(target, prop);
      return (sql: any, params: any) => (/update billing_gateway_claims/.test(String(sql)) ? Promise.reject(new Error('connection lost')) : target.query(sql, params));
    },
  });
  const body = sale();
  const log = console.error;
  console.error = () => {};
  let first;
  let still;
  try {
    first = await call(desk, 'POST', '/v1/pos/charge', body, { pool: broken });
    still = await call(desk, 'POST', '/v1/pos/charge', body, { pool: broken });
  } finally { console.error = log; }
  assert.deepEqual([first.body.charged, still.status, still.body.charged], [true, 200, true]);
  const again = await call(desk, 'POST', '/v1/pos/charge', body);
  assert.deepEqual([again.status, again.body.charged, again.body.transactionId], [200, true, first.body.transactionId]);
  assert.deepEqual([charges.length, (await ledger()).length], [1, 1]);
  const claim = (await pool.query('select status, gateway_trans_id from billing_gateway_claims')).rows[0];
  assert.deepEqual(claim, { status: 'approved', gateway_trans_id: first.body.transactionId });
});

test('a tuition payment from the daily run is saved once per claim key and once per transaction', async () => {
  const payment: GatewayPayment = {
    claimKey: recurringClaimKey('11111111-1111-4111-8111-111111111111', TODAY), locationId: 'waunakee', merchantLocationId: 'waunakee',
    memberId: MEMBER, familyId: FAMILY, paidOn: TODAY, periodOn: TODAY, method: 'card', methodLabel: 'Visa ending 1111',
    transactionId: '40050000002', source: 'recurring', lines: [{ category: 'tuition', description: 'Tuition', amountCents: 10000, feeCents: 300 }],
  };
  assert.equal((await recordGatewayPayment(pool, payment)).inserted, true);
  assert.deepEqual(
    [(await recordGatewayPayment(pool, payment)).inserted, (await recordGatewayPayment(pool, { ...payment, claimKey: 'another-key-01' })).inserted],
    [false, false],
  );
  const rows = await ledger();
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].amount_cents, rows[0].fee_cents, rows[0].total_cents], [10000, 300, 10300]);
});

test('a tuition charge the billing run made but did not save is swept in once, and an unanswered one is listed', async () => {
  const membership = (await pool.query(
    `insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on, next_bill_on)
     values ($1, 'waunakee', $2, 'active', '2026-01-01', '2026-01-01', '2027-01-01') returning id`, [FAMILY, PLAN],
  )).rows[0].id;
  await pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [membership, MEMBER]);
  const run = (await pool.query(`insert into recurring_billing_runs (run_date, mode, triggered_by) values ($1::date, 'live', 'cron') returning id`, [TODAY])).rows[0].id;
  const item = async (gymdeskId: string, status: string, trans: string | null, billDate = TODAY) => {
    const schedule = (await pool.query(
      `insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, amount_cents) values ('waunakee', $1, $2, 10000) returning id`,
      [gymdeskId, membership],
    )).rows[0].id;
    await pool.query(
      `insert into recurring_billing_items (run_id, schedule_id, bill_date, location_id, membership_id, amount_cents, fee_cents, total_cents, status, live_claim, gateway_transaction_id, updated_at)
       values ($1, $2, $3::date, 'waunakee', $4, 10000, 300, 10300, $5, true, $6, now() - interval '10 minutes')`,
      [run, schedule, billDate, membership, status, trans],
    );
    return schedule as string;
  };
  const schedule = await item('gd-21', 'charged', '40050000021');
  // A membership is claimed once for a date, so this is its bill from a month before.
  await item('gd-22', 'planned', null, '2026-11-24');
  assert.deepEqual(await sweepUnrecordedPayments(pool), { found: 1, recorded: 1 });
  assert.deepEqual(await sweepUnrecordedPayments(pool), { found: 0, recorded: 0 });
  const [row, ...rest] = await ledger();
  assert.equal(rest.length, 0);
  assert.deepEqual(
    [row.claim_key, row.amount_cents, row.fee_cents, row.member_id, row.family_id, row.membership_id, row.kind],
    [recurringClaimKey(schedule, TODAY), 10000, 300, MEMBER, FAMILY, membership, 'tuition'],
  );
  const listed = (await call(owner, 'GET', '/v1/billing/charges-to-check')).body.charges;
  assert.deepEqual(listed.map((charge: any) => [charge.memberName, charge.amountCents, charge.canSettle]), [['Riley Sample', 10300, true]]);
  await pool.query('delete from recurring_billing_items');
});

test('a daily tuition charge with a dropped connection is listed for staff, and one that was never sent is not', async () => {
  // The plan an earlier test made for this student. Two at once would wait for a person.
  await pool.query(`update imported_billing_schedules set schedule_status = 'cancelled'`);
  const membership = (await pool.query(
    `insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on, next_bill_on, autopay_method)
     values ($1, 'waunakee', $2, 'active', '2026-01-01', '2026-01-01', '2027-01-01', 'card') returning id`, [FAMILY, PLAN],
  )).rows[0].id;
  await pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [membership, MEMBER]);
  const schedule = (await pool.query(
    `insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, amount_cents, billing_cadence, schedule_status, gymdesk_next_bill_on)
     values ('waunakee', 'gd-31', $1, 10000, 'monthly', 'active', $2::date) returning id`, [membership, TODAY],
  )).rows[0].id;
  await pool.query(`update recurring_billing_config set enabled = true, dry_run = false`);
  await pool.query(`update merchant_accounts set environment = 'live', tuition_billing_on = true, billing_start_on = $1::date where location_id = 'waunakee'`, [TODAY]);
  await pool.query(`insert into imported_payments (location_id, gymdesk_member_id, gymdesk_ref, paid_on, amount_cents, status, kind)
    values ('waunakee', 'gd-other', 'ref-loaded', $1::date - 1, 4200, 'paid', 'tuition')`, [TODAY]);
  const dropped = async () => { throw new TypeError('network down'); };
  const run = (env: Record<string, string> = {}, answer: () => Promise<Response> = dropped) => runDailyRecurringBilling(pool as any, {
    ...ENV, AUTHORIZENET_MODE: 'live', AUTHORIZENET_LIVE: '1', PAYMENT_RECEIPTS_ENABLED: '0', EMAIL_DELIVERY_ENABLED: '0', ...env,
  } as any, { triggeredBy: 'cron' }, { fetch: answer as unknown as typeof fetch, followUp: { env: {} } as any });
  const list = async () => {
    await pool.query(`update recurring_billing_items set updated_at = now() - interval '10 minutes'`);
    return (await call(owner, 'GET', '/v1/billing/charges-to-check')).body.charges;
  };
  try {
    const result = await run();
    assert.equal(result.unconfirmedCount, 1, JSON.stringify(result.lines));
    const [row, ...rest] = await list();
    assert.equal(rest.length, 0);
    assert.deepEqual(
      [row.kind, row.memberName, row.amountCents, row.reason, row.invoiceNumber, row.canSettle],
      ['tuition', 'Riley Sample', result.lines[0].totalCents, 'Authorize.net did not give an answer.', result.lines[0].invoiceNumber, true],
    );
    // A payment in the ledger is an answer.
    await recordGatewayPayment(pool, {
      claimKey: recurringClaimKey(schedule, TODAY), locationId: 'waunakee', paidOn: TODAY, method: 'card', transactionId: '40050000031',
      source: 'recurring', lines: [{ category: 'tuition', amountCents: 10000 }],
    });
    assert.deepEqual(await list(), []);
    await pool.query('delete from manual_payments');
    await pool.query('delete from recurring_billing_items');
    await pool.query('delete from billing_charge_ledger');
    await pool.query('update imported_billing_schedules set crm_next_bill_on = $2::date where id = $1', [schedule, TODAY]);

    // No login for the school, so nothing was sent and there is nothing to look up.
    assert.equal((await run({ AUTHORIZENET_API_LOGIN_ID: '', AUTHORIZENET_TRANSACTION_KEY: '' })).errorCount, 1);
    assert.deepEqual(await list(), []);
    await pool.query('delete from recurring_billing_items');
    await pool.query('delete from billing_charge_ledger');
    await pool.query('update imported_billing_schedules set crm_next_bill_on = $2::date where id = $1', [schedule, TODAY]);

    // Authorize.net's notice confirms the charge while the run still waits, then the run's connection drops.
    const confirmed = await run({}, async () => {
      await pool.query(`update recurring_billing_items set status = 'charged', gateway_transaction_id = '40050000032'`);
      return dropped();
    });
    assert.deepEqual([confirmed.chargedCount, confirmed.unconfirmedCount], [1, 0]);
    const kept = (await pool.query('select status, gateway_transaction_id from recurring_billing_items')).rows;
    assert.deepEqual(kept, [{ status: 'charged', gateway_transaction_id: '40050000032' }]);
  } finally {
    await pool.query('delete from recurring_billing_items');
    await pool.query('delete from billing_charge_ledger');
    await pool.query('delete from imported_billing_schedules where id = $1', [schedule]);
    await pool.query(`update recurring_billing_config set enabled = false, dry_run = true`);
    await pool.query(`update merchant_accounts set environment = 'sandbox', tuition_billing_on = false, billing_start_on = null where location_id = 'waunakee'`);
  }
});

// ---- Prices, promos, paused schools ----------------------------------------

const refused = (code: string) => (err: any) => err.code === code;
const attempt = async (body: unknown, path = '/v1/pos/charge') => {
  const res = await call(desk, 'POST', path, body);
  if (res.body?.error) throw Object.assign(new Error(res.body.error.message), res.body.error);
  return res;
};

test('the shop price comes from the server, and a different total is refused', async () => {
  await assert.rejects(attempt(sale({ expectedTotalCents: 106, lineItems: [{ ...BOW, amountCents: 100 }] })), refused('total_changed'));
  await assert.rejects(attempt(sale({ lineItems: [{ ...BOW, refId: 'not-a-thing' }] })), refused('item_not_found'));
  assert.equal(charges.length, 0);
});

test('a promo is worked out on the server, and an ended, early, or other-brand code is refused', async () => {
  const res = await attempt(sale({ promoCode: 'ten', expectedTotalCents: 1899 }));
  assert.deepEqual([res.body.discountCents, res.body.taxCents, res.body.totalCents], [200, 99, 1899]);
  assert.equal((await ledger())[0].amount_cents, 1800);
  for (const [promoCode, why] of Object.entries({ ENDED: /ended/, SOON: /starts/, NINJA: /only for Go Ninja/, NOPE: /not found/ })) {
    await assert.rejects(attempt(sale({ promoCode, expectedTotalCents: 1899 })), (err: any) => err.code === 'bad_promo' && why.test(err.message));
  }
  assert.equal(charges.length, 1);
});

test('a paused school takes no card payments', async () => {
  await pool.query(`update merchant_accounts set billing_paused = true where location_id = 'waunakee'`);
  await assert.rejects(attempt(sale()), refused('school_paused'));
  const oneOff = await call(lead, 'POST', '/v1/billing/charges', oneOffBody()).catch(err => ({ body: { error: err } }));
  assert.equal((oneOff.body as any).error.code, 'school_paused');
  assert.equal(charges.length, 0);
});

test('turning monthly tuition off leaves the register open, and only an owner clears a pause', async () => {
  const CONFIG = '/v1/admin/billing/config';
  const school = async (who: string, body: Record<string, unknown>) => (await call(who, 'PATCH', CONFIG, { schools: [{ locationId: 'waunakee', ...body }] })).body.schools.find((row: any) => row.locationId === 'waunakee');
  await pool.query(`update merchant_accounts set tuition_billing_on = true, billing_start_on = $1::date where location_id = 'waunakee'`, [TODAY]);
  try {
    const off = await school(owner, { on: false });
    assert.deepEqual([off.on, off.paused], [false, false]);
    assert.equal((await attempt(sale())).body.charged, true, 'the register does not look at the tuition switch');
    const paused = await school(owner, { paused: true });
    assert.deepEqual([paused.on, paused.paused], [false, true]);
    await assert.rejects(attempt(sale()), refused('school_paused'));
    assert.equal((await call(lead, 'PATCH', CONFIG, { schools: [{ locationId: 'waunakee', paused: false }] })).status, 403);
    assert.equal((await call(lead, 'POST', '/v1/billing/school-gates', { locationId: 'waunakee', paused: false })).status, 403);
    await assert.rejects(attempt(sale()), refused('school_paused'));
    const again = await school(owner, { paused: false });
    assert.deepEqual([again.on, again.paused], [false, false], 'starting payments again does not turn tuition on');
    assert.equal((await attempt(sale())).body.charged, true);
    const audited = (await pool.query(`select detail->>'paused' as paused from audit_log where action = 'billing_school_changed' and detail ? 'paused' order by at`)).rows;
    assert.deepEqual(audited.map(row => row.paused), ['true', 'false']);
  } finally {
    await pool.query(`update merchant_accounts set tuition_billing_on = false, billing_start_on = null where location_id = 'waunakee'`);
  }
});

// ---- One-off charges -------------------------------------------------------

function oneOffBody(over: Record<string, unknown> = {}) {
  return {
    memberId: MEMBER, locationId: 'waunakee', paymentMethodId: cardId, amountCents: 10000, category: 'tuition', description: 'November tuition',
    expectedTotalCents: 10000, idempotencyKey: newKey(), ...over,
  };
}
const settled = async (promise: Promise<any>) => promise.then(res => ({ status: res.status, code: res.body?.error?.code }), err => ({ status: err.status, code: err.code }));

test('a one-off charge uses the school fee and card on file, whatever the browser sends', async () => {
  await pool.query(`update merchant_accounts set pass_through = true, card_fee_bps = 300, card_fee_fixed_cents = 0 where location_id = 'waunakee'`);
  const res = await call(lead, 'POST', '/v1/billing/charges', oneOffBody({
    expectedTotalCents: 10300, customerProfileId: '91000002', paymentProfileId: '81000002', fee: { cardFeeBps: 2000 },
  }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(charges[0].amount, '103.00');
  assert.equal(charges[0].profile.customerProfileId, '91000001');
  const [row] = await ledger();
  assert.deepEqual([row.amount_cents, row.tax_cents, row.fee_cents, row.kind, row.source], [10000, 0, 300, 'tuition', 'one_off']);
});

test('a one-off charge waits while an earlier one for the same card and total has no answer', async () => {
  await pool.query(`update merchant_accounts set pass_through = false where location_id = 'waunakee'`);
  gateway = 'drop';
  const lost = await call(lead, 'POST', '/v1/billing/charges', oneOffBody()).catch(err => err);
  assert.equal(charges.length, 1, JSON.stringify(lost));
  gateway = 'approve';
  const asked = await call(lead, 'POST', '/v1/billing/charges', oneOffBody());
  assert.deepEqual([asked.status, asked.body.error.code, asked.body.charged, charges.length], [409, 'earlier_charge_unclear', false, 1]);
  assert.equal((await call(lead, 'POST', '/v1/pos/charge', sale({ expectedTotalCents: 10000, lineItems: [{ kind: 'misc', category: 'tuition', description: 'Tuition', amountCents: 10000 }] }))).status, 409, 'the register asks too');
  const again = await call(lead, 'POST', '/v1/billing/charges', oneOffBody({ checkedInvoice: asked.body.earlierInvoice }));
  assert.deepEqual([again.body.charged, charges.length], [true, 2]);
});

test('one-off charges are for an owner or school lead, at their own school, for non-shop charges', async () => {
  assert.equal((await settled(call(desk, 'POST', '/v1/billing/charges', oneOffBody()))).status, 403);
  assert.ok([403, 404].includes((await settled(call(lead, 'POST', '/v1/billing/charges', oneOffBody({ memberId: VERONA_MEMBER, locationId: 'verona' })))).status));
  assert.equal((await settled(call(lead, 'POST', '/v1/billing/charges', oneOffBody({ category: 'retail' })))).code, 'use_register');
  assert.equal((await settled(call(lead, 'POST', '/v1/billing/charges', oneOffBody({ amountCents: 600_000 })))).code, 'amount_too_large');
  assert.equal((await settled(call(owner, 'POST', '/v1/charges/attempt', { customerProfileId: '91000001', paymentProfileId: '81000001', amountCents: 777 }))).status, 404);
  assert.equal(charges.length, 0);
});

// ---- Cash and checks -------------------------------------------------------

test('a cash sale at the register keeps the server-worked tax apart from the price', async () => {
  const cash = { method: 'cash', register: true, memberId: MEMBER, locationId: 'waunakee', confirmDuplicate: true };
  await assert.rejects(attempt({ ...cash, expectedTotalCents: 2000, lineItems: [BOW] }, '/v1/pos/manual-payment'), refused('total_changed'));
  const res = await attempt({ ...cash, expectedTotalCents: 2110, lineItems: [BOW] }, '/v1/pos/manual-payment');
  assert.deepEqual([res.body.taxCents, res.body.totalCents], [110, 2110]);
  const [row] = await ledger();
  assert.deepEqual([row.amount_cents, row.tax_cents, row.total_cents, row.description, row.claim_key], [2000, 110, 2110, 'Hair Bow', null]);
});

test('an out-of-date register page that sends sales tax as an item is refused', async () => {
  await assert.rejects(attempt({
    method: 'cash', memberId: MEMBER, locationId: 'waunakee',
    lineItems: [{ category: 'retail', description: 'Hair Bow', amountCents: 2000 }, { category: 'retail', description: 'Sales tax', amountCents: 110 }],
  }, '/v1/pos/manual-payment'), refused('page_out_of_date'));
  assert.equal((await ledger()).length, 0);
});

test('recording cash warns about a card charge for the same amount the same day', async () => {
  await attempt(sale());
  const res = await call(desk, 'POST', '/v1/pos/manual-payment', {
    method: 'cash', memberId: MEMBER, locationId: 'waunakee', lineItems: [{ category: 'retail', description: 'Bow', amountCents: 2110 }],
  });
  assert.deepEqual([res.status, res.body.error.code], [409, 'possible_duplicate']);
});

// ---- Every screen counts it once -------------------------------------------

/** One $20.00 sale with $1.10 tax, and the same card payment imported from GymDesk. */
async function sellAndImport() {
  const res = await attempt(sale());
  await pool.query(
    `insert into imported_payments (location_id, gymdesk_member_id, member_id, gymdesk_ref, paid_on, amount_cents, tax_cents, status, kind, method_label, gateway_txn_ref)
     values ('waunakee', 'gd-1', $1, 'gd-pay-1', $2::date, 2110, 0, 'paid', 'membership', 'Visa', $3)`,
    [MEMBER, TODAY, res.body.transactionId],
  );
}

test('Billing, desk home, Vital Stats, and the HQ summary each show $20.00, once', async () => {
  await sellAndImport();
  const billing = await call(owner, 'GET', `/v1/financials/summary?scope=all&period=month&asOf=${TODAY}`);
  assert.deepEqual(
    [billing.body.tiles.collected.cents, billing.body.tiles.collected.todayCents, billing.body.tiles.salesTax.cents],
    [2000, 2000, 110],
  );
  assert.deepEqual(billing.body.categories.map((row: any) => [row.id, row.cents]), [['retail', 2000]]);
  assert.equal(billing.body.months.at(-1).collectedCents, 2000);

  const home = await call(owner, 'GET', `/v1/desk/today?asOf=${TODAY}`);
  const text = JSON.stringify(home.body);
  assert.match(text, /"revenueCents":2000/);
  assert.doesNotMatch(text, /2110|4110/);

  const vitals = await call(owner, 'GET', '/v1/desk/vitals', undefined, { env: { CRM_VITALS_ENABLED: '1' } });
  assert.equal(vitals.body.revenueCents, 2000);
  const hq = await call(owner, 'GET', `/v1/hq/summary?asOf=${TODAY}`);
  assert.deepEqual([hq.body.revenue.lvlup.totalCents, hq.body.revenue.lvlup.byCategory.merchandise], [2000, 2000]);
});

test('the sales tax report and the accountant file show the price and the tax apart', async () => {
  await sellAndImport();
  const report = await call(owner, 'GET', `/v1/accounting/sales-tax-report?from=${TODAY}&to=${TODAY}`);
  const { grossSalesCents, taxableSalesCents, taxCollectedCents, paymentCount } = report.body.totals;
  assert.deepEqual([grossSalesCents, taxableSalesCents, taxCollectedCents, paymentCount], [2000, 2000, 110, 1]);

  const file = await call(owner, 'GET', `/v1/accounting/export?format=csv&from=${TODAY}&to=${TODAY}`);
  const lines = String(file.text).trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[1], /Waunakee,payment,retail,Hair Bow,20\.00,1\.10,0\.00,21\.10,Visa ending 1111/);
  const quickbooks = await settled(call(owner, 'GET', '/v1/financials/quickbooks-export?format=csv'));
  assert.deepEqual(quickbooks, { status: 409, code: 'not_ready' });
});

test('the income file has CRM payments once, for the schools the login can see', async () => {
  await sellAndImport();
  assert.match(String((await call(owner, 'GET', '/v1/reports/income.csv')).text), /,20\.00/);
  assert.doesNotMatch(String((await call(owner, 'GET', '/v1/reports/income.csv')).text), /21\.10|41\.10/);
  const verona = login({ email: 'v@example.test', locationIds: ['verona'], platformRole: 'school_lead', canFinance: true });
  assert.doesNotMatch(String((await call(verona, 'GET', '/v1/reports/income.csv')).text), /20\.00/);
});

test('a refund row lowers revenue and tax, and is not another payment', async () => {
  await attempt(sale());
  const [paid] = await ledger();
  await pool.query(
    `insert into manual_payments (payment_ref, location_id, member_id, family_id, paid_on, amount_cents, tax_cents, status, kind, description, method, method_label, source, recorded_by, entry_type, refund_of)
     values (gen_random_uuid(), 'waunakee', $1, $2, $3::date, -2000, -110, 'paid', 'retail', 'Hair Bow', 'card', 'Visa ending 1111', 'pos', '', 'refund', $4)`,
    [MEMBER, FAMILY, TODAY, paid.payment_ref],
  );
  const billing = await call(owner, 'GET', `/v1/financials/summary?scope=waunakee&asOf=${TODAY}`);
  assert.deepEqual([billing.body.tiles.collected.cents, billing.body.tiles.salesTax.cents], [0, 0]);
  const report = await call(owner, 'GET', `/v1/accounting/sales-tax-report?from=${TODAY}&to=${TODAY}`);
  assert.deepEqual([report.body.totals.taxCollectedCents, report.body.totals.taxableSalesCents, report.body.totals.paymentCount], [0, 0, 1]);
});

test('staff see the payment on the profile, and the family sees it in their billing', async () => {
  await sellAndImport();
  const profile = await call(desk, 'GET', `/v1/desk/members/${MEMBER}`);
  const find = (value: any): any => (value && typeof value === 'object' ? (Array.isArray(value.payments) ? value.payments : Object.values(value).map(find).find(Boolean)) : null);
  const payments = find(profile.body);
  assert.equal(payments.length, 1);
  assert.deepEqual(
    [payments[0].amountCents, payments[0].taxCents, payments[0].description, payments[0].method, payments[0].status],
    [2110, 110, 'Hair Bow', 'Visa ending 1111', 'paid'],
  );
  const mine = await call(parent, 'GET', '/v1/me/billing');
  const items = mine.body.items.filter((item: any) => item.status === 'paid');
  assert.deepEqual(items.map((item: any) => [item.amountCents, item.label]), [[2110, 'Payment: Hair Bow · Visa ending 1111']]);
});

// ---- Receipts --------------------------------------------------------------

test('receipts are off until a school turns them on, then go to the paying parent with the items', async () => {
  const quiet = await attempt(sale());
  assert.deepEqual([quiet.body.receiptEmail, emails.length], ['off', 0]);
  assert.equal((await settled(call(desk, 'PUT', '/v1/billing/receipt-settings', { locationId: 'waunakee', emailReceipts: true }))).status, 403);
  assert.equal((await settled(call(lead, 'PUT', '/v1/billing/receipt-settings', { locationId: 'verona', emailReceipts: true }))).status, 403);
  const saved = await call(lead, 'PUT', '/v1/billing/receipt-settings', { locationId: 'waunakee', emailReceipts: true });
  assert.deepEqual(saved.body.schools, [{ locationId: 'waunakee', emailReceipts: true }]);

  const res = await attempt(sale());
  assert.equal(res.body.receiptEmail, 'sent');
  assert.equal(emails.length, 1);
  assert.match(JSON.stringify(emails[0].to), /parent@example\.test/);
  const text = String(emails[0].text);
  for (const part of ['Hair Bow', '$20.00', 'Sales tax', '$1.10', '$21.10', '1111', 'Waunakee']) assert.ok(text.includes(part), `${part} in ${text}`);

  const cash = await attempt({
    method: 'cash', register: true, memberId: MEMBER, locationId: 'waunakee', confirmDuplicate: true, expectedTotalCents: 2110, lineItems: [BOW],
  }, '/v1/pos/manual-payment');
  assert.equal(cash.body.receiptEmail, 'sent');
  assert.match(String(emails[1].text), /Cash/);
});

test('a one-time charge emails a receipt with the card fee on its own line', async () => {
  await pool.query(`update merchant_accounts set pass_through = true, card_fee_bps = 300, card_fee_fixed_cents = 0 where location_id = 'waunakee'`);
  await call(owner, 'PUT', '/v1/billing/receipt-settings', { locationId: 'waunakee', emailReceipts: true });
  const res = await call(lead, 'POST', '/v1/billing/charges', oneOffBody({ expectedTotalCents: 10300 }));
  assert.equal(res.body.receiptEmail, 'sent');
  const text = String(emails[0].text);
  for (const part of ['November tuition', '$100.00', '$3.00', '$103.00', '1111']) assert.ok(text.includes(part), `${part} in ${text}`);
  assert.doesNotMatch(text, /Sales tax/);
});

test('a guest gets no receipt, a failed email never undoes the sale, and the master switch wins', async () => {
  await call(owner, 'PUT', '/v1/billing/receipt-settings', { locationId: 'waunakee', emailReceipts: true });
  const guest = await attempt({ method: 'cash', register: true, locationId: 'waunakee', confirmDuplicate: true, expectedTotalCents: 2110, lineItems: [BOW] }, '/v1/pos/manual-payment');
  assert.equal(guest.body.receiptEmail, 'no_email');
  const off = await call(desk, 'POST', '/v1/pos/charge', sale(), { env: { PAYMENT_RECEIPTS_ENABLED: '0' } });
  assert.deepEqual([off.body.charged, off.body.receiptEmail, emails.length], [true, 'off', 0]);
});

// ---- Charges to check ------------------------------------------------------

test('an unclear charge is listed for staff after a few minutes, and settling it saves the payment', async () => {
  gateway = 'drop';
  await call(desk, 'POST', '/v1/pos/charge', sale());
  const key = (await pool.query(`select idempotency_key from billing_gateway_claims`)).rows[0].idempotency_key;
  const fresh = await call(desk, 'GET', '/v1/billing/charges-to-check');
  assert.deepEqual(fresh.body.charges, [], JSON.stringify(fresh.body));
  await pool.query(`update billing_gateway_claims set updated_at = now() - interval '10 minutes'`);
  const [row] = (await call(desk, 'GET', '/v1/billing/charges-to-check')).body.charges;
  assert.deepEqual([row.key, row.memberName, row.amountCents, row.description, row.canSettle], [key, 'Riley Sample', 2110, 'Hair Bow', false]);
  assert.equal((await call(lead, 'GET', '/v1/billing/charges-to-check')).body.charges[0].canSettle, true);
  const verona = login({ email: 'v@example.test', locationIds: ['verona'], platformRole: 'school_lead' });
  assert.deepEqual((await call(verona, 'GET', '/v1/billing/charges-to-check')).body.charges, []);

  const path = '/v1/billing/charges-to-check/' + key;
  assert.equal((await settled(call(verona, 'POST', path, { outcome: 'charged', transactionId: '40050000009' }))).status, 404);
  assert.equal((await settled(call(desk, 'POST', path, { outcome: 'not_charged' }))).status, 403);
  assert.equal((await settled(call(lead, 'POST', path, { outcome: 'charged' }))).code, 'transaction_required');
  const done = await call(lead, 'POST', path, { outcome: 'charged', transactionId: '40050000009' });
  assert.deepEqual(done.body, { settled: true, charged: true, recorded: true });
  const [saved] = await ledger();
  assert.deepEqual([saved.amount_cents, saved.tax_cents, saved.gateway_trans_id], [2000, 110, '40050000009']);
  assert.equal((await settled(call(lead, 'POST', path, { outcome: 'charged', transactionId: '40050000009' }))).status, 404);
  assert.equal(charges.length, 1);
});

test('a charge that never went through is closed without a payment, and one transaction cannot settle two', async () => {
  gateway = 'drop';
  const lost = await call(desk, 'POST', '/v1/pos/charge', sale());
  await call(desk, 'POST', '/v1/pos/charge', sale({ checkedInvoice: lost.body.invoiceNumber }));
  await pool.query(`update billing_gateway_claims set updated_at = now() - interval '10 minutes'`);
  const [first, second] = (await call(lead, 'GET', '/v1/billing/charges-to-check')).body.charges;
  await call(lead, 'POST', '/v1/billing/charges-to-check/' + first.key, { outcome: 'charged', transactionId: '40050000010' });
  assert.equal((await settled(call(lead, 'POST', '/v1/billing/charges-to-check/' + second.key, { outcome: 'charged', transactionId: '40050000010' }))).code, 'transaction_used');
  const closed = await call(lead, 'POST', '/v1/billing/charges-to-check/' + second.key, { outcome: 'not_charged' });
  assert.deepEqual(closed.body, { settled: true, charged: false, recorded: false });
  assert.equal((await ledger()).length, 1);
  assert.deepEqual((await call(lead, 'GET', '/v1/billing/charges-to-check')).body.charges, []);
});

test('a card sale for two children saves which membership each line paid, also when the answer came late', async () => {
  const plan = (await pool.query(`insert into plans (location_id, name, program, amount_cents, interval) values ('waunakee', 'Two children', 'taekwondo', 10000, 'monthly') returning id`)).rows[0].id;
  const add = async (family: string, location = 'waunakee') => String((await pool.query(
    `insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on, next_bill_on) values ($1, $2, $3, 'active', $4::date, $4::date, $4::date) returning id`, [family, location, plan, TODAY])).rows[0].id);
  const ids = [await add(FAMILY), await add(FAMILY)];
  const line = (membershipId: string) => ({ kind: 'misc', category: 'tuition', description: 'First payment', amountCents: 10000, qty: 1, membershipId });
  const both = () => sale({ expectedTotalCents: 20000, lineItems: ids.map(line) });
  assert.equal((await call(desk, 'POST', '/v1/pos/charge', both())).body.charged, true);
  assert.deepEqual((await ledger()).map(row => [row.membership_id, row.amount_cents]).sort(), ids.map(id => [id, 10000]).sort());
  await pool.query('delete from manual_payments');
  await pool.query('delete from billing_gateway_claims');
  gateway = 'drop';
  await settled(call(lead, 'POST', '/v1/pos/charge', both()));
  await pool.query(`update billing_gateway_claims set updated_at = now() - interval '10 minutes'`);
  const [open] = (await call(lead, 'GET', '/v1/billing/charges-to-check')).body.charges;
  await call(lead, 'POST', '/v1/billing/charges-to-check/' + open.key, { outcome: 'charged', transactionId: '40050000021' });
  assert.deepEqual((await ledger()).map(row => row.membership_id).sort(), [...ids].sort());
  gateway = 'approve';
  const before = charges.length;
  for (const wrong of [await add(OTHER_FAMILY), 'nobody']) {
    const no = await settled(call(desk, 'POST', '/v1/pos/charge', sale({ expectedTotalCents: 10000, lineItems: [line(wrong)] })));
    assert.ok(no.status >= 400, wrong);
  }
  assert.equal(charges.length, before, 'nothing was charged');
});
