/**
 * A CRM database with two schools and two families, staff logins, and a pretend
 * Authorize.net that remembers its transactions. Shared by the refund, transactions,
 * returns, webhook, and payment plan tests. No network.
 */
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { chicagoToday } from '../src/dates.ts';
import { migrate } from '../src/migrate.ts';
import { storeVaultedProfile } from '../src/payment-link.ts';
import { recordGatewayPayment, type GatewayPayment } from '../src/payments-ledger.ts';
import { dispatchCrm } from '../worker/src/routes.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

const SECRET = 'local-secret';
export const TODAY = chicagoToday();
export const FAMILY = '00000000-0000-4000-8000-0000000000a1';
export const VERONA_FAMILY = '00000000-0000-4000-8000-0000000000b2';
export const MEMBER = '00000000-0000-4000-8000-0000000000c1';
export const VERONA_MEMBER = '00000000-0000-4000-8000-0000000000c2';

/** Each school has its own Authorize.net login, so a test can see which one was used. */
export const ENV: Record<string, string> = {
  BILLING_CHARGES_ENABLED: '1', POS_CHARGES_ENABLED: '1', MANUAL_PAYMENTS_ENABLED: '1', STAFF_REFUNDS_ENABLED: '1',
  AUTHORIZENET_MODE: 'sandbox',
  AUTHORIZENET_API_LOGIN_ID__WAUNAKEE: 'login-waunakee', AUTHORIZENET_TRANSACTION_KEY__WAUNAKEE: 'key-waunakee',
  AUTHORIZENET_API_LOGIN_ID__VERONA: 'login-verona', AUTHORIZENET_TRANSACTION_KEY__VERONA: 'key-verona',
  AUTHORIZENET_API_LOGIN_ID__GONINJA_WAUNAKEE: 'login-goninja-waunakee', AUTHORIZENET_TRANSACTION_KEY__GONINJA_WAUNAKEE: 'key-goninja-waunakee',
  PAYMENT_RECEIPTS_ENABLED: '1', EMAIL_DELIVERY_ENABLED: '1', RESEND_API_KEY: 're_test_only', OUTBOUND_MODE: 'live', RESEND_FROM_LVLUP: 'LVLUP <desk@example.test>',
};

export type FakeTransaction = {
  status: string; amount: string; login: string; refTransId?: string; invoice?: string;
  payment?: Record<string, unknown>; returnedItems?: unknown; batchId?: string; hasReturnedItems?: boolean;
};

export const gateway = {
  /** Every request, oldest first: its name, the login used, and the body. */
  sent: [] as Array<{ name: string; login: string; body: Record<string, any> }>,
  /** What the next charge, refund, or void gets back. */
  answer: 'approve' as 'approve' | 'decline' | 'drop' | 'duplicate' | 'hold' | 'empty' | 'too-old',
  /** How long the bank thinks about a charge. */
  slowMs: 0,
  /** Where a bank refund is right after it was approved. */
  bankRefund: 'refundPendingSettlement',
  reports: 'on' as 'on' | 'off' | 'drop',
  /** Transactions Authorize.net says a list has and does not send. */
  leftOut: 0,
  transactions: new Map<string, FakeTransaction>(),
  batches: [] as Array<{ batchId: string; login: string; settledAt: string }>,
  emails: [] as Array<Record<string, any>>,
  /** How long the mail service takes, and the key each email came with. */
  mailMs: 0,
  mailKeys: [] as string[],
  /** What the mail service does with the next emails, one word each. lost: it sends, and its answer never arrives. busy, down: it sends nothing. */
  mail: [] as Array<'lost' | 'busy' | 'down'>,
  nextTrans: 40056780000,
  moneySent() { return this.sent.filter(call => call.name === 'createTransactionRequest').map(call => call.body.transactionRequest); },
};

const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const ok = { resultCode: 'Ok', message: [{ code: 'I00001', text: 'Successful.' }] };
const failed = (code: string, text: string) => reply({ messages: { resultCode: 'Error', message: [{ code, text }] } });

async function fakeFetch(url: any, init: any): Promise<Response> {
  const request = JSON.parse(String(init?.body || '{}'));
  if (String(url).includes('resend.com')) {
    if (gateway.mailMs) await new Promise(resolve => setTimeout(resolve, gateway.mailMs));
    const key = String(init.headers['idempotency-key'] || '');
    const trouble = gateway.mail.shift();
    if (trouble === 'busy') return new Response(JSON.stringify({ name: 'rate_limit_exceeded' }), { status: 429 });
    if (trouble === 'down') return new Response(JSON.stringify({ name: 'internal_server_error' }), { status: 500 });
    // Like the real one: the same key again gets the first answer and sends nothing.
    if (key && gateway.mailKeys.includes(key)) return reply({ id: 'email-' + (gateway.mailKeys.indexOf(key) + 1) });
    gateway.emails.push(request);
    gateway.mailKeys.push(key);
    if (trouble === 'lost') throw new TypeError('connection reset');
    return reply({ id: 'email-' + gateway.emails.length });
  }
  assert.match(String(url), /apitest\.authorize\.net/);
  const [name, body] = Object.entries(request)[0] as [string, Record<string, any>];
  const login = body.merchantAuthentication.name as string;
  assert.equal(body.merchantAuthentication.transactionKey, login.replace('login-', 'key-'));
  gateway.sent.push({ name, login, body });
  if (name === 'createTransactionRequest') {
    const txn = body.transactionRequest;
    if (gateway.slowMs) await new Promise(resolve => setTimeout(resolve, gateway.slowMs));
    if (gateway.answer === 'drop') throw new TypeError('network down');
    if (gateway.answer === 'decline') {
      return reply({ messages: ok, transactionResponse: { responseCode: '2', transId: '0', errors: [{ errorCode: '2', errorText: 'This transaction has been declined.' }] } });
    }
    if (gateway.answer === 'duplicate') {
      return reply({ messages: ok, transactionResponse: { responseCode: '3', transId: '0', errors: [{ errorCode: '11', errorText: 'A duplicate transaction has been submitted.' }] } });
    }
    if (gateway.answer === 'empty') return reply({ messages: ok });
    if (gateway.answer === 'too-old') {
      return reply({ messages: { resultCode: 'Error', message: [{ code: 'E00027', text: 'The transaction was unsuccessful.' }] },
        transactionResponse: { responseCode: '3', transId: '0', errors: [{ errorCode: '54', errorText: 'The referenced transaction does not meet the criteria for issuing a credit.' }] } });
    }
    if (gateway.answer === 'hold') {
      const heldId = String(++gateway.nextTrans);
      gateway.transactions.set(heldId, { status: 'FDSPendingReview', amount: txn.amount, login, refTransId: txn.refTransId, invoice: txn.order?.invoiceNumber });
      return reply({ messages: ok, transactionResponse: { responseCode: '4', transId: heldId, refTransID: txn.refTransId, messages: [{ code: '193', description: 'The transaction is currently under review.' }] } });
    }
    const original = gateway.transactions.get(String(txn.refTransId || ''));
    if (txn.transactionType === 'voidTransaction') original!.status = 'voided';
    const transId = txn.transactionType === 'voidTransaction' ? String(txn.refTransId) : String(++gateway.nextTrans);
    if (txn.transactionType !== 'voidTransaction') {
      gateway.transactions.set(transId, {
        status: txn.transactionType === 'refundTransaction' ? (txn.payment?.bankAccount ? gateway.bankRefund : 'refundPendingSettlement') : 'capturedPendingSettlement',
        amount: txn.amount, login, refTransId: txn.refTransId, invoice: txn.order?.invoiceNumber,
      });
    }
    return reply({ messages: ok, transactionResponse: { responseCode: '1', transId, refTransID: txn.refTransId || '', accountNumber: 'XXXX1111', accountType: 'Visa', messages: [{ code: '1', description: 'Approved.' }] } });
  }
  if (gateway.reports === 'drop') throw new TypeError('network down');
  if (gateway.reports === 'off') return failed('E00011', 'Access denied. You do not have permissions to call the Transaction Details API.');
  if (name === 'getTransactionDetailsRequest') {
    const txn = gateway.transactions.get(String(body.transId));
    if (!txn || txn.login !== login) return failed('E00040', 'The record cannot be found.');
    return reply({
      messages: ok,
      transaction: {
        transId: body.transId, refTransId: txn.refTransId, transactionStatus: txn.status, authAmount: Number(txn.amount), settleAmount: Number(txn.amount),
        order: { invoiceNumber: txn.invoice }, payment: txn.payment || { creditCard: { cardNumber: 'XXXX1111', expirationDate: 'XXXX', cardType: 'Visa' } },
        returnedItems: txn.returnedItems,
      },
    });
  }
  if (name === 'getSettledBatchListRequest') {
    const batchList = gateway.batches.filter(batch => batch.login === login && batch.settledAt >= body.firstSettlementDate && batch.settledAt <= body.lastSettlementDate)
      .map(batch => ({ batchId: batch.batchId, settlementTimeUTC: batch.settledAt, settlementState: 'settledSuccessfully' }));
    return reply({ messages: ok, ...(batchList.length ? { batchList } : {}) });
  }
  // Held for review, everything else that has not settled, or one settled batch.
  const settled = (txn: FakeTransaction) => !!txn.batchId || /^(settledSuccessfully|refundSettledSuccessfully)$/.test(txn.status);
  const waits = (txn: FakeTransaction) => /Review$/.test(txn.status) && !/^(approved|failed)/.test(txn.status);
  if (name === 'getUnsettledTransactionListRequest') assert.ok(body.status === undefined || body.status === 'pendingApproval');
  else assert.equal(name, 'getTransactionListRequest');
  const all = [...gateway.transactions].filter(([, txn]) => txn.login === login
    && (name === 'getTransactionListRequest' ? txn.batchId === body.batchId : !settled(txn) && waits(txn) === (body.status === 'pendingApproval')));
  const page = all.slice((body.paging.offset - 1) * body.paging.limit, body.paging.offset * body.paging.limit);
  return reply({
    messages: ok, totalNumInResultSet: all.length + gateway.leftOut,
    transactions: page.map(([transId, txn]) => ({ transId, transactionStatus: txn.status, invoiceNumber: txn.invoice, settleAmount: Number(txn.amount), hasReturnedItems: txn.hasReturnedItems })),
  });
}

export function login(over: Record<string, unknown>) {
  return 'Bearer ' + signToken({
    role: 'staff', email: 'staff@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, ...over,
  } as any, SECRET);
}
export const owner = login({ role: 'admin', email: 'owner@example.test', locationIds: [], canFinance: true, platformRole: 'owner' });
export const manager = login({ email: 'manager@example.test', canFinance: true, platformRole: 'school_lead' });
export const plainLead = login({ email: 'lead@example.test', canFinance: false, platformRole: 'school_lead' });
export const desk = login({ email: 'desk@example.test', platformRole: 'front_desk' });
export const coach = login({ email: 'coach@example.test', platformRole: 'coach' });
export const parent = login({ role: 'guardian', email: 'parent@example.test', locationIds: [], familyIds: [FAMILY], platformRole: 'family' });

export let pool: pg.Pool;
const realFetch = globalThis.fetch;

export async function call(who: string, method: string, path: string, body?: unknown, opts: { env?: Record<string, string>; pool?: unknown } = {}) {
  return await dispatchCrm({
    method, url: new URL('http://127.0.0.1' + path), authorization: who, readBody: async () => JSON.stringify(body ?? {}),
    pool: opts.pool ?? pool, env: { ...ENV, ...opts.env }, tokenSecret: SECRET, allowLocalTokens: true,
  } as any) as { status: number; body: any; text?: string; headers?: Record<string, string> };
}

export async function openDesk(db: string) {
  bootstrapDatabase(db);
  grantCrmApp();
  pool = new pg.Pool({ connectionString: 'postgres://crm:crm@127.0.0.1:5432/' + db });
  await migrate(pool);
  await pool.query('insert into families (id) values ($1), ($2)', [FAMILY, VERONA_FAMILY]);
  await pool.query(
    `insert into members (id, family_id, location_id, first_name, last_name, status) values
       ($1, $2, 'waunakee', 'Riley', 'Sample', 'active'), ($3, $4, 'verona', 'Avery', 'Other', 'active')`,
    [MEMBER, FAMILY, VERONA_MEMBER, VERONA_FAMILY],
  );
  const guardian = await pool.query(`insert into guardians (email, first_name, last_name) values ('parent@example.test', 'Jordan', 'Sample') returning id`);
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [FAMILY, guardian.rows[0].id]);
  globalThis.fetch = fakeFetch as typeof fetch;
}

export async function closeDesk() {
  globalThis.fetch = realFetch;
  await pool.end();
}

export async function clearMoney() {
  for (const table of ['manual_payments', 'billing_gateway_claims', 'imported_payments', 'billing_staff_tasks',
    'billing_webhook_events', 'payment_return_checks', 'account_adjustments', 'audit_log',
    'recurring_billing_items', 'imported_billing_schedules']) await pool.query(`delete from ${table}`);
  await pool.query(`update payment_controls set allow_card_refunds = false, check_returns = false, updated_by = null`);
  await pool.query(`update merchant_accounts set billing_paused = false`);
  Object.assign(gateway, { sent: [], answer: 'approve', slowMs: 0, bankRefund: 'refundPendingSettlement', reports: 'on', leftOut: 0, transactions: new Map(), batches: [], emails: [], mailMs: 0, mailKeys: [], mail: [] });
}

export const allowRefunds = () => pool.query(`update payment_controls set allow_card_refunds = true`);

export async function saveCard(familyId: string, merchantLocationId: string, digits: string): Promise<string> {
  await storeVaultedProfile(pool as any, {
    merchantLocationId, familyId, customerProfileId: '9100000' + digits, paymentProfileId: '8100000' + digits,
    methodType: 'card', brand: 'Visa', last4: '1111', expMonth: 12, expYear: 2099, environment: 'sandbox',
  } as any);
  return (await pool.query(`select id from payment_profiles where family_id = $1 and location_id = $2`, [familyId, merchantLocationId])).rows[0].id;
}

let paid = 0;
/** A card sale of a $20 bow: $1.10 sales tax, no fee. Authorize.net has it too. */
export async function paidByCard(over: Partial<GatewayPayment> & { status?: string } = {}) {
  const { status = 'settledSuccessfully', ...payment } = over;
  const transactionId = payment.transactionId || String(++gateway.nextTrans);
  const row: GatewayPayment = {
    claimKey: `sale-${String(++paid).padStart(6, '0')}`, locationId: 'waunakee', merchantLocationId: 'waunakee', memberId: MEMBER, familyId: FAMILY,
    paidOn: TODAY, method: 'card', methodLabel: 'Visa ending 1111', transactionId, invoiceNumber: `inv${paid}`,
    customerProfileId: '91000001', paymentProfileId: '81000001', brand: 'Visa', last4: '1111', source: 'pos',
    lines: [{ category: 'retail', description: 'Hair Bow', amountCents: 2000, taxCents: 110, refId: 'hair-bow' }], ...payment,
  };
  const total = row.lines.reduce((sum, line) => sum + line.amountCents + (line.taxCents || 0) + (line.feeCents || 0), 0);
  const saved = await recordGatewayPayment(pool as any, row);
  assert.equal(saved.inserted, true);
  gateway.transactions.set(transactionId, {
    status, amount: (total / 100).toFixed(2), login: `login-${String(row.merchantLocationId).replace('_', '-')}`, invoice: row.invoiceNumber || undefined,
  });
  return { ref: saved.paymentRef!, transactionId, total, claimKey: row.claimKey };
}

/** A tuition bill the daily run has claimed, due today. */
export async function dailyBill(over: { status?: string; transactionId?: string | null } = {}) {
  const plan = (await pool.query(
    `insert into plans (location_id, name, program, amount_cents, interval) values ('waunakee', 'Standard', 'taekwondo', 10000, 'monthly') returning id`)).rows[0].id;
  const membership = (await pool.query(
    `insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on, next_bill_on, autopay_method)
     values ($1, 'waunakee', $2, 'active', '2026-01-15', '2026-01-15', '2027-01-15', 'card') returning id`, [FAMILY, plan])).rows[0].id;
  await pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [membership, MEMBER]);
  const schedule = (await pool.query(
    `insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, amount_cents, billing_cadence, schedule_status, gymdesk_next_bill_on)
     values ('waunakee', gen_random_uuid()::text, $1, 10000, 'monthly', 'active', '2027-01-15') returning id`, [membership])).rows[0].id;
  const run = (await pool.query(`insert into recurring_billing_runs (run_date, mode, triggered_by) values ('2027-01-15', 'live', 'cron') returning id`)).rows[0].id;
  await pool.query(
    `insert into recurring_billing_items (run_id, schedule_id, bill_date, location_id, membership_id, amount_cents, fee_cents, total_cents, status, live_claim, gateway_transaction_id, reason, updated_at)
     values ($1, $2, '2027-01-15', 'waunakee', $3, 10000, 300, 10300, $4, true, $5, 'Could not reach Authorize.net.', now() - interval '10 minutes')`,
    [run, schedule, membership, over.status ?? 'error', over.transactionId ?? null]);
  return { schedule, key: `recurring:${schedule}:2027-01-15` };
}
