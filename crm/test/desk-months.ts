/**
 * One student who joined here and is paid for at the desk, with what a person does there: take a
 * payment, give it back, put them on hold. Shared by the tests about months the desk takes.
 * A real local database, a pretend Authorize.net, and a pretend clock.
 */
import { after, before, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { upcomingBill } from '../src/billing-price.ts';
import { runDailyRecurringBilling } from '../src/daily-recurring-billing.ts';
import { chicagoToday } from '../src/dates.ts';
import { currentBalance } from '../src/member-billing.ts';
import { freezeMembership } from '../src/membership-lifecycle.ts';
import { loadPaidPayment, saveOutsideMoneyBack } from '../src/money-back.ts';
import { planBillingRun } from '../src/billing-plan.ts';
import { withTx } from '../src/query.ts';
import { gymdeskFile } from './billing-world.ts';
import { allowRefunds, call as rawCall, clearMoney, closeDesk, FAMILY, gateway, login, MEMBER, openDesk, pool, saveCard } from './money-desk.ts';

export const LIVE = { BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'live', AUTHORIZENET_LIVE: '1', AUTHORIZENET_API_LOGIN_ID__WAUNAKEE: 'x', AUTHORIZENET_TRANSACTION_KEY__WAUNAKEE: 'x' };
export const ownerActor = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner' } as any;
let n = 0;
/** A number nobody used yet. */
export const fresh = () => ++n;
export let membership = '';
export let schedule = '';
export let card = '';
export const charged: number[] = [];

export const at = (day: string, time = '18:00:00') => mock.timers.setTime(Date.parse(`${day}T${time}Z`));
// Signed when asked, because a login does not last for months.
export const desk = () => login({ email: 'desk@example.test', platformRole: 'front_desk' });
export const owner = () => login({ role: 'admin', email: 'owner@example.test', locationIds: [], canFinance: true, platformRole: 'owner' });
export async function ask(who: () => string, path: string, body?: unknown, method = 'POST'): Promise<{ status: number; body: any }> {
  try { return await rawCall(who(), method, path, body); }
  catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}
export const sale = (cents: number) => ({ memberId: MEMBER, locationId: 'waunakee', expectedTotalCents: cents, lineItems: [{ kind: 'misc', category: 'tuition', description: 'Tuition', amountCents: cents, qty: 1 }] });
export const cash = (dueOn: string | null, cents = 15000, over: Record<string, unknown> = {}) => ask(owner, '/v1/pos/manual-payment', {
  ...sale(cents), method: 'cash', register: true, saleKey: `months-key-${++n}00000000`, confirmDuplicate: true, ...(dueOn ? { due: { scheduleId: schedule, dueOn } } : {}), ...over,
});
export const byCard = (dueOn: string, cents = 15000) => ask(desk, '/v1/pos/charge', {
  ...sale(cents), paymentMethodId: card, idempotencyKey: `months-key-${++n}00000000`, due: { scheduleId: schedule, dueOn },
});
export const next = () => upcomingBill(pool as any, ownerActor, membership) as Promise<any>;
/** The stored date, whether that payment is in, and what the desk is offered. */
export const shown = async () => {
  const now = await next();
  const offer = now.deskBill || now.deskAhead;
  return [now.nextBillOn, now.paidAtDesk ? 'paid' : 'due', offer ? `${(now.deskBill ? now.deskOpen : now.deskAhead).dueOn} ${offer.amountCents}` : null];
};
export const code = (res: { body: any }) => res.body.error?.code;
export const items = async () => (await pool.query(`select bill_date::text as on, status, reason, amount_cents from recurring_billing_items order by bill_date`)).rows.map(row => [row.on, row.status, row.reason, row.amount_cents]);
export const paid = async () => (await pool.query(`select payment_ref::text as ref, period_on::text as on, sum(amount_cents)::int as cents from manual_payments where entry_type = 'payment' group by 1, 2 order by 2, 1`)).rows;
export const refund = async (ref: string, amountCents: number) => ask(owner, `/v1/billing/payments/${ref}/refund`, { confirm: true, amountCents, reason: 'Changed plans', idempotencyKey: `months-refund-${++n}0000` });
export const bankTakes = async (ref: string, cents: number, type: 'return' | 'chargeback', on: string) => withTx(pool as any, async client => saveOutsideMoneyBack(client, (await loadPaidPayment(client, { paymentRef: ref }))!, {
  claimKey: `bank-${++n}`, type, transactionId: `7000000${n}`, on, reason: 'From the bank', amountCents: cents,
}));
/** Recurring billing starts at this school. GymDesk's payments are loaded up to then. */
export async function turnOn(day: string) {
  await pool.query(`update recurring_billing_config set enabled = true, dry_run = false`);
  await pool.query(`update merchant_accounts set tuition_billing_on = true, environment = 'live', billing_paused = false, billing_start_on = $1::date where location_id = 'waunakee'`, [day]);
  await pool.query(`insert into imported_payments (location_id, gymdesk_member_id, gymdesk_ref, paid_on, amount_cents, status, kind, imported_at) values ('waunakee', 'gd-other', $1, $2::date, 4200, 'void', 'tuition', $2::date + time '18:00')`, [`ref-${++n}`, day]);
  await gymdeskFile(pool, 'waunakee', `${day} 18:00`);
}
export const run = () => runDailyRecurringBilling(pool as any, LIVE as any, { triggeredBy: 'cron' }, {
  now: new Date(), followUp: { env: {} } as any, attemptCharge: (async (_env: unknown, body: any) => { charged.push(body.amountCents); return { transactionId: String(60000000000 + ++n) }; }) as any,
});

/** What the Billing run page lists for this student today, how much, and what the family page calls past due. */
export const lists = async () => {
  const { waiting, items: tried } = (await ask(owner, '/v1/admin/billing/attention?location=waunakee', undefined, 'GET')).body;
  const { lines } = await planBillingRun(pool as any, { on: chicagoToday(), locationIds: ['waunakee'] });
  return {
    attention: [...tried, ...waiting].map((row: any) => [row.dueOn, row.reason, row.totalCents, row.paidCents]),
    preview: lines.filter(line => line.action === 'decide').map(line => [line.dueOn, line.reason, line.tuitionCents]),
    family: (await currentBalance(pool as any, { actor: { role: 'guardian', familyIds: [FAMILY], locationIds: [], email: 'parent@example.test' } as any })).pastDueCents,
  };
};

export const credit = async (cents: number) => pool.query(`insert into tuition_credits (family_id, member_id, location_id, amount_cents, remaining_cents, reason, note) values ($1, $2, 'waunakee', $3, $3, 'manual_staff', 'Test')`, [FAMILY, MEMBER, cents]);
export const hold = async (startOn: string, endOn: string, billingMode = 'keep_day_prorate') => {
  const res = await freezeMembership(pool as any, { MEMBERSHIP_LIFECYCLE_ENABLED: '1' } as any, { actor: ownerActor, membershipId: membership, startOn, endOn, reason: 'travel', billingMode } as any);
  assert.equal(res.status, 201);
  return res;
};
/** What the desk is offered next, and nothing else. */
export const offered = async () => (await shown())[2];
/** Take what is offered. Answers the day and the amount. */
export const takeOffered = async () => {
  const [day, cents] = (await offered()).split(' ');
  assert.equal((await cash(day, Number(cents))).status, 201, `${day} ${cents}`);
  return `${day} ${cents}`;
};
export const refOf = async (day: string) => (await paid()).find(row => row.on === day)!.ref;

/** Numbers that look random and are the same every time. */
export const dice = (seed: number) => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };

/** Call once at the top of a test file. */
export function deskMonths(db: string) {
  before(async () => {
    await openDesk(db);
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-19T18:00:00Z') });
    const plan = (await pool.query(`insert into plans (location_id, name, program, amount_cents, interval, public_sale) values ('waunakee', 'Standard', 'taekwondo', 15000, 'monthly', true) returning id`)).rows[0].id;
    membership = (await pool.query(`insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on, autopay_method, anchor_day)
      values ($1, 'waunakee', $2, 'active', 'gymdesk', '2026-11-19', '2026-11-19', '2026-11-19', 'card', 19) returning id::text as id`, [FAMILY, plan])).rows[0].id;
    await pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [membership, MEMBER]);
  });
  after(async () => { mock.timers.reset(); await closeDesk(); });
  beforeEach(async () => {
    for (const table of ['tuition_credit_events', 'tuition_credits']) await pool.query(`delete from ${table}`);
    await clearMoney();
    charged.length = 0;
    gateway.answer = 'approve';
    for (const table of ['scheduled_payment_overrides', 'membership_freezes', 'holds', 'job_runs', 'import_runs', 'imported_payments', 'recurring_billing_items', 'billing_charge_ledger', 'recurring_billing_runs', 'payment_profile_links', 'payment_profiles', 'imported_billing_schedules']) await pool.query(`delete from ${table}`);
    await pool.query(`update recurring_billing_config set enabled = false, dry_run = true, finish_memberships = false`);
    await pool.query(`update merchant_accounts set billing_start_on = null, tuition_billing_on = false, pass_through = false, environment = 'sandbox', billing_paused = false`);
    await pool.query(`update memberships set status = 'active', next_bill_on = '2026-11-19', anchor_day = 19 where id = $1`, [membership]);
    schedule = (await pool.query(`insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, payment_method_type, crm_next_bill_on, source, crm_date_owned)
      values ('waunakee', 'waunakee', 'crm:1', $1, 'Standard', 15000, 'monthly', 'active', 'card', '2026-11-19', 'crm', true) returning id::text as id`, [membership])).rows[0].id;
    card = await saveCard(FAMILY, 'waunakee', '01');
    at('2026-11-19');
  });
}
