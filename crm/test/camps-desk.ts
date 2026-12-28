/** The pretend desk from money-desk.ts with Go Ninja camps on, prices set, and invented families. No network. */
import { runDailyJobs } from '../src/daily-jobs.ts';
import { reconcileWebhookEvent } from '../src/authnet-webhook.ts';
import { declineFloor } from '../src/gn-orders.ts';
import { plusDays } from '../src/gn-words.ts';
import { withTx } from '../src/query.ts';
import { clearMoney, closeDesk, ENV, gateway, openDesk, pool, TODAY } from './money-desk.ts';
import { ask as askDesk, newKey, owner, PARTY_ENV, token, type Reply } from './party-desk.ts';

export { code, front, instructor, lead, lvlupLead, newKey, ops, otherLead, owner, token } from './party-desk.ts';
export const BASE = '/v1/public/camp-booking';
export const STAFF = '/v1/goninja';
export const day = (n: number) => plusDays(TODAY, n);
export const ask = askDesk;

/** The prices of the migration, without the early steps: those are tested with their own days. */
const PRICES = `insert into gn_prices (location_id, kind, from_day, cents, after_school_cents) values
  ('goninjaW', 'summer_week', '2000-01-01', 29900, null), ('goninjaV', 'summer_week', '2000-01-01', 28900, null),
  ('goninjaW', 'no_school_day', '2000-01-01', 7000, 3500), ('goninjaV', 'no_school_day', '2000-01-01', 7000, 3500),
  ('goninjaW', 'parent_night_out', '2000-01-01', 3500, null), ('goninjaV', 'parent_night_out', '2000-01-01', 3500, null)`;
export const EARLY = `insert into gn_price_steps (location_id, kind, until_day, percent_off) values
  ('goninjaW', 'summer_week', '2026-12-31', 10), ('goninjaW', 'summer_week', '2027-02-28', 5), ('goninjaV', 'summer_week', '2026-12-31', 10), ('goninjaV', 'summer_week', '2027-02-28', 5)`;

export async function openCamps(db: string): Promise<void> {
  declineFloor.ms = 0;
  await openDesk(db);
  await pool.query(`update merchant_accounts set client_key = 'public-client-key', api_login_id = 'login-' || replace(location_id, '_', '-')`);
}
export const closeCamps = closeDesk;

export async function clearCamps(): Promise<void> {
  await clearMoney();
  await pool.query(`update gn_visits set copied_from = null`);
  await pool.query(`update gn_spots set moved_from = null`);
  await pool.query(`update gn_kids set joined_to = null`);
  await pool.query(`delete from gn_visits`);
  await pool.query(`update gn_credits set used_spot_id = null, used_by = null, used_at = null`);
  await pool.query(`delete from gn_spots where credit_id is not null`);
  for (const table of ['gn_credits', 'gn_spots', 'gn_book_stops', 'gn_order_items', 'gn_order_kids', 'gn_orders', 'gn_kids', 'gn_session_days', 'gn_sessions', 'gn_prices', 'gn_price_steps', 'public_rate_events', 'job_runs']) await pool.query(`delete from ${table}`);
  await pool.query(`delete from membership_members where member_id in (select id from members where location_id like 'goninja%')`);
  await pool.query(`delete from memberships where location_id like 'goninja%'`);
  await pool.query(`delete from members where location_id like 'goninja%'`);
  await pool.query(`delete from guardian_families where guardian_id in (select id from guardians where first_name = 'Morgan')`);
  await pool.query(`delete from guardians where first_name = 'Morgan'`);
  await pool.query(PRICES);
  await pool.query(`insert into crm_sides (open_to) values ('staff') on conflict (only_row) do update set open_to = 'staff'`);
  await pool.query(`delete from gn_settings`);
  await pool.query(`insert into gn_settings (location_id, camps_on, book_weeks_on, book_days_on, book_nights_on) values ('goninjaW', true, true, true, true), ('goninjaV', true, true, true, true)`);
  await pool.query(`update merchant_accounts set pass_through = true, card_fee_bps = 290, card_fee_fixed_cents = 0 where location_id like 'goninja%'`);
}

let week = 0;
export type DateOver = { from?: number; days?: number; kind?: string; spots?: number; locationId?: string; name?: string; open?: boolean; on?: string };
/** A camp week 60 days away, open on the website, unless a test says otherwise. */
export async function addWeek(over: DateOver = {}): Promise<string> {
  const { kind = 'summer_week', locationId = 'goninjaW', spots = 40, open = true, days = kind === 'summer_week' ? 5 : 1 } = over;
  const first = over.on ?? day(over.from ?? 60);
  const id = (await pool.query(`insert into gn_sessions (location_id, kind, name, spots, book_open) values ($1, $2, $3, $4, $5) returning id`, [locationId, kind, over.name ?? `Summer Camp Week ${++week}`, spots, open])).rows[0].id;
  for (let i = 0; i < days; i += 1) await pool.query(`insert into gn_session_days (session_id, on_day, start_time, end_time) values ($1, $2, '07:45', '16:30')`, [id, plusDays(first, i)]);
  return id;
}

/** A night that starts this many hours from now, by the clock in Wisconsin. */
export async function night(hours: number, over: DateOver = {}): Promise<string> {
  const wall = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(Date.now() + hours * 3_600_000 + 60_000));
  const part = (type: string) => wall.find(one => one.type === type)!.value;
  const id = await addWeek({ kind: 'parent_night_out', name: 'Parent Night Out', on: `${part('year')}-${part('month')}-${part('day')}`, ...over });
  await pool.query(`update gn_session_days set start_time = $2::time, end_time = null where session_id = $1`, [id, `${part('hour')}:${part('minute')}`]);
  return id;
}
/** Now that date starts in this many hours. */
export const later = async (id: string, hours: number): Promise<void> => { const other = await night(hours); await pool.query(`update gn_session_days d set on_day = o.on_day, start_time = o.start_time from gn_session_days o where d.session_id = $1 and o.session_id = $2`, [id, other]); await pool.query(`delete from gn_session_days where session_id = $1`, [other]); await pool.query(`delete from gn_sessions where id = $1`, [other]); };

export const buyer = { name: 'Jordan Sample', email: 'jordan@example.test', phone: '608-555-0123' };
export const care = { allergies: 'Peanuts', noAllergies: false, emergencyName: 'Pat Sample', emergencyPhone: '608-555-0124', pickup: [{ name: 'Pat Sample', phone: '608-555-0124', relation: 'Grandparent' }], mayNot: [] };
export const kid = (sessionIds: string[], over: Record<string, unknown> = {}) => ({ ref: 'a', first: 'Riley', last: 'Sample', birthDate: '2017-05-02', sessionIds, care, ...over });
export type Cart = Record<string, unknown> & { children: ReturnType<typeof kid>[] };

export const quote = (cart: Cart): Promise<Reply> => ask('', 'POST', `${BASE}/quote`, { locationId: 'goninjaW', buyer, ...cart });
/** Pays what the server asks today, unless the test sends its own total. */
export async function pay(cart: Cart, env: Record<string, string> = {}, usePool?: unknown): Promise<Reply & { key: string }> {
  const key = String(cart.key ?? newKey());
  const total = 'expectedTotalCents' in cart ? cart.expectedTotalCents : (await quote(cart)).body.totalCents ?? 1;
  return { key, ...await ask('', 'POST', `${BASE}/pay`, { locationId: 'goninjaW', buyer, agreed: true, opaqueData: token, ...cart, key, expectedTotalCents: total }, env, usePool) };
}
export const familyCode = (reply: Reply): string => reply.body.confirmation.familyLink.split('#')[1];
export const family = (code: string, path = '', body?: unknown) => ask('', body ? 'POST' : 'GET', `${BASE}/family/${code}${path}`, body);

export const orderRow = async (key: string) => (await pool.query(`select * from gn_orders where claim_key = $1`, [`camp:${key}`])).rows[0];
export const spots = async () => (await pool.query(`select p.*, k.first_name, k.last_name from gn_spots p join gn_kids k on k.id = p.kid_id order by p.created_at, k.first_name`)).rows;
export const ledger = async () => (await pool.query(`select * from manual_payments order by recorded_at, line_no`)).rows;
export const taken = async (id: string, who = owner) => (await ask(who, 'GET', `${STAFF}/sessions/${id}`)).body.session.taken;
export const roster = async (id: string, who = owner) => (await ask(who, 'GET', `${STAFF}/sessions/${id}`)).body;
export const attention = async (who = owner, locationId = 'goninjaW') => (await ask(who, 'GET', `${STAFF}/booking?locationId=${locationId}`)).body.attention;

const older = () => pool.query(`update billing_gateway_claims set created_at = now() - interval '1 hour', updated_at = now() - interval '1 hour'`);
export async function settle(key: string, charged: string | false): Promise<Reply> {
  await older();
  return ask(owner, 'POST', `/v1/billing/charges-to-check/${encodeURIComponent('camp:' + key)}`, charged ? { outcome: 'charged', transactionId: charged } : { outcome: 'not_charged' });
}
/** The payment company says later that a card was charged. */
export async function notice(key: string, transId = '40099990077'): Promise<unknown> {
  const order = await orderRow(key);
  await older();
  return withTx(pool as any, client => reconcileWebhookEvent(client, {
    notificationId: `n-${transId}`, eventType: 'net.authorize.payment.authcapture.created', transId, merchantLocationId: order.merchant_location_id,
    payload: { invoiceNumber: order.invoice_number, authAmount: Number(order.total_cents) / 100, responseCode: 1 },
  } as any, TODAY));
}
export async function dailyJobs(): Promise<void> {
  await pool.query('delete from job_runs');
  await runDailyJobs(pool as any, ENV as any);
}

/** A student in After School now, with one parent. */
export async function afterSchoolStudent(over: { first?: string; last?: string; email?: string; phone?: string } = {}): Promise<string> {
  const { first = 'Casey', last = 'Student', email = 'morgan@example.test', phone = '(608) 555-0177' } = over;
  const familyId = (await pool.query(`insert into families default values returning id`)).rows[0].id;
  const memberId = (await pool.query(`insert into members (family_id, location_id, first_name, last_name, status, birth_date) values ($1, 'goninjaW', $2, $3, 'active', '2017-09-01') returning id`, [familyId, first, last])).rows[0].id;
  const guardian = (await pool.query(`insert into guardians (email, phone, first_name, last_name) values ($1, $2, 'Morgan', $3) returning id`, [email, phone, last])).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [familyId, guardian]);
  const plan = (await pool.query(`insert into plans (location_id, name, program, amount_cents, interval) values ('goninjaW', 'After School', 'goninja', 12900, 'weekly') returning id`)).rows[0].id;
  const membership = (await pool.query(
    `insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on, next_bill_on) values ($1, 'goninjaW', $2, 'active', $3, $3, $4) returning id`, [familyId, plan, day(-60), day(5)])).rows[0].id;
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, memberId]);
  return memberId;
}
export { PARTY_ENV };

/** One child on the private page, and saving it as that page does: with the version it was shown. */
export const childOnPage = async (link: string, n = 0) => (await family(link)).body.children[n];
export const saveAs = (link: string, page: any, care: Record<string, unknown>, more: Record<string, unknown> = {}) => family(link, `/children/${page.id}`, { care: { ...page.answers, ...care }, version: page.version, ...more });

/** The payment company settled every charge, so a part of one can go back. */
export const settleAll = () => { for (const sent of gateway.transactions.values()) sent.status = 'settledSuccessfully'; };
let press = 0;
/** What the refund window reads when it opens: what went back already for this child, or for the whole payment. */
export async function seenBack(paymentRef: string, itemId?: string): Promise<number | undefined> {
  const row = (await askDesk(owner, 'GET', '/v1/billing/transactions?limit=100')).body.transactions.find((one: any) => one.paymentRef === paymentRef);
  return itemId ? row?.camp?.find((one: any) => one.itemId === itemId)?.wentBackCents : row && row.amountCents - row.refundableCents;
}
/** The ordinary refund of Billing, from a window that was opened just now. `itemId`: one child on one date. `more`: what else the window says, like `everybody`, or an older `wentBackCents`. */
export const refund = async (paymentRef: string, amountCents: number, itemId?: string, who = owner, env?: Record<string, string>, more: Record<string, unknown> = {}) =>
  askDesk(who, 'POST', `/v1/billing/payments/${paymentRef}/refund`, { confirm: true, amountCents, reason: 'Family trip', idempotencyKey: `refund-camps-${String(press += 1).padStart(6, '0')}`, itemId, wentBackCents: await seenBack(paymentRef, itemId), ...more }, env);
export const rowOf = async (id: string, first = 'Riley') => (await roster(id)).kids.find((one: any) => one.kid.first === first);
export const takeOff = async (id: string, first = 'Riley', more = {}) => { const row = await rowOf(id, first); return ask(owner, 'POST', `${STAFF}/spots/${row.spotId}/remove`, { version: row.version, reason: 'Family trip', ...more }); };
/** What went back on each line of the payments, by date and child. */
export const wentBack = async () => (await pool.query(
  `select s.name || ', ' || c.first_name as what, -sum(p.amount_cents + p.fee_cents)::int as cents from manual_payments p join gn_order_items i on i.id::text = p.ref_id join gn_order_kids c on c.id = i.order_kid_id join gn_sessions s on s.id = i.session_id
    where p.entry_type <> 'payment' group by 1 order by 1`)).rows.map(row => [row.what, row.cents]);
/** Money that went back outside the CRM: the bank, or somebody in Authorize.net. */
export const outside = (paymentRef: string, type: 'refund' | 'chargeback' | 'return', key: string, amountCents: number | null) => withTx(pool as any, async client => {
  const { loadPaidPayment, saveOutsideMoneyBack } = await import('../src/money-back.ts');
  return saveOutsideMoneyBack(client, (await loadPaidPayment(client, { paymentRef }))!, { claimKey: key, type, transactionId: key, on: TODAY, reason: 'Outside', amountCents });
});
