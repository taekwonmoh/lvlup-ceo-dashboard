/** The pretend desk from money-desk.ts, with party times and prices for both Go Ninja locations. No network. */
import { call as rawCall, clearMoney, closeDesk, ENV, login, openDesk, owner, pool } from './money-desk.ts';

export const PARTY_ENV: Record<string, string> = {
  ...ENV, PARTY_BOOKING_ENABLED: '1',
  AUTHORIZENET_API_LOGIN_ID__GONINJA_VERONA: 'login-goninja-verona', AUTHORIZENET_TRANSACTION_KEY__GONINJA_VERONA: 'key-goninja-verona',
  RESEND_FROM_GONINJA: 'Go Ninja <desk@example.test>',
};
const both = { locationIds: ['goninjaW'] };
export const lead = login({ ...both, email: 'lead@example.test', platformRole: 'school_lead', canFinance: true });
export const ops = login({ ...both, email: 'ops@example.test', platformRole: 'ops' });
export const front = login({ ...both, email: 'front@example.test', platformRole: 'front_desk' });
export const instructor = login({ ...both, email: 'coach@example.test', platformRole: 'coach' });
export const otherLead = login({ email: 'verona@example.test', platformRole: 'school_lead', locationIds: ['goninjaV'], canFinance: true });
export const lvlupLead = login({ email: 'lvlup@example.test', platformRole: 'school_lead', locationIds: ['waunakee'], canFinance: true });
export { owner };

export const BASE = '/v1/public/party-booking';
export const token = { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'eyJ0b2tlbiI6Im9uY2UifQ==' };
export const host = { name: 'Jordan Sample', email: 'jordan@example.test', phone: '608-555-0123' };
export const child = { first: 'Riley', last: 'Sample', age: 7 };
export const form = { host, child, secondChild: null, allergies: 'peanuts', notes: '', childrenExpected: 14, agreed: true, opaqueData: token };

export type Reply = { status: number; body: any };
/** An error comes back thrown from the dispatcher; the Worker turns it into its status and code. */
export async function ask(who: string, method: string, path: string, body?: unknown, env: Record<string, string> = {}, usePool?: unknown): Promise<Reply> {
  try { return await rawCall(who, method, path, body, { env: { ...PARTY_ENV, ...env }, pool: usePool }); }
  catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}

let n = 0;
export const newKey = () => `press-of-pay-${String(++n).padStart(6, '0')}`;
export const code = (reply: Reply) => [reply.status, reply.body?.error?.code];

/** A day this many calendar days away in Wisconsin. */
export const dayAhead = async (days: number): Promise<string> =>
  (await pool.query(`select to_char((now() at time zone 'America/Chicago')::date + $1::int, 'YYYY-MM-DD') as day`, [days])).rows[0].day;

export async function addSlot(days = 30, time = '13:00', locationId = 'goninjaW', over: { status?: string; reason?: string; note?: string } = {}): Promise<string> {
  return (await pool.query(
    `insert into party_slots (location_id, starts_at, ends_at, status, closed_reason, closed_note, created_by, updated_by)
     select $1, t.at, t.at + interval '105 minutes', $4, $5, $6, 'owner@example.test', 'owner@example.test'
       from (select (((now() at time zone 'America/Chicago')::date + $2::int) + $3::time) at time zone 'America/Chicago' as at) t returning id`,
    [locationId, days, time, over.status ?? 'open', over.reason ?? null, over.note ?? null])).rows[0].id;
}
export const slotRow = async (id: string) => (await pool.query(`select status, closed_reason as reason from party_slots where id = $1`, [id])).rows[0];
export const orderRow = async (key: string) => (await pool.query(`select * from party_orders where claim_key = $1`, [`party:${key}`])).rows[0];
export const parties = async () => (await pool.query(`select * from party_bookings order by created_at`)).rows;
export const ledger = async () => (await pool.query(`select * from manual_payments order by recorded_at, line_no`)).rows;

/** Waunakee $299.00, Verona $279.00, each with its 2.9% card fee: what the website charges today. */
export const TOTAL: Record<string, number> = { goninjaW: 30767, goninjaV: 28709 };
export const pay = (slotId: string, body: Record<string, unknown> = {}, env: Record<string, string> = {}, usePool?: unknown) =>
  ask('', 'POST', `${BASE}/pay`, { ...form, key: newKey(), slotId, expectedTotalCents: TOTAL.goninjaW, ...body }, env, usePool);

export async function openParties(db: string): Promise<void> {
  await openDesk(db);
  await pool.query(`update merchant_accounts set client_key = 'public-client-key', api_login_id = 'login-' || replace(location_id, '_', '-')`);
}
export const closeParties = closeDesk;

export async function clearParties(): Promise<void> {
  await clearMoney();
  // Each points at the other, and a paid party cannot lose its payment.
  await pool.query(`update party_orders set booking_id = null`);
  for (const table of ['party_message_sends', 'party_rsvps', 'party_bookings', 'party_orders', 'party_slots', 'party_settings', 'public_rate_events', 'job_runs']) await pool.query(`delete from ${table}`);
  await pool.query(`insert into party_settings (location_id, booking_on) values ('goninjaW', true), ('goninjaV', true)`);
  await pool.query(`update merchant_accounts set pass_through = true, card_fee_bps = 290, card_fee_fixed_cents = 0, billing_day_cap_cents = null where location_id like 'goninja%'`);
}
