/** After School in January 2027 on the pretend billing database: 29 invented students, a fake card company, no network. */
import { handleAfterSchoolPublic } from '../src/after-school-public.ts';
import { handleGoNinja } from '../src/gn-routes.ts';
import type { Actor } from '../src/auth.ts';
import type { CrmError } from '../src/errors.ts';
import { ENV, makeWorld, type World } from './billing-world.ts';

export let w: World;
/** A Monday, noon in Wisconsin. The first Tuesday after it is January 12. */
export const NOON = new Date('2027-01-11T18:00:00Z');
export const at = (hours: number) => new Date(NOON.getTime() + hours * 3_600_000);
export type Reply = { status: number; body: any };

const login = (over: Partial<Actor>): Actor => ({ role: 'staff', email: 'staff@example.test', locationIds: ['goninjaW'], familyIds: [], memberId: null, canFinance: false, exp: 4_000_000_000, ...over });
export const owner = login({ role: 'admin', email: 'owner@example.test', locationIds: [], canFinance: true, platformRole: 'owner' });
export const lead = login({ email: 'lead@example.test', platformRole: 'school_lead', canFinance: true });
export const ops = login({ email: 'ops@example.test', platformRole: 'ops' });
export const front = login({ email: 'front@example.test', platformRole: 'front_desk' });
export const coach = login({ email: 'coach@example.test', platformRole: 'coach' });
export const verona = login({ email: 'verona@example.test', platformRole: 'school_lead', locationIds: ['goninjaV'], canFinance: true });
export const lvlup = login({ email: 'lvlup@example.test', platformRole: 'school_lead', locationIds: ['waunakee'], canFinance: true });

/** The card company. `next` is what it says to the next card: a new customer, a refusal, or no answer. */
export const cards = { next: [] as Array<'refuse' | 'drop' | (() => Promise<void>)>, asked: [] as any[], last: 500 };
export const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body ?? '{}')), answer = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
  if (!/authorize\.net/.test(String(url))) throw new Error('no network: ' + String(url));
  cards.asked.push(body);
  if (body.createCustomerProfileRequest) {
    const next = cards.next.shift();
    if (next === 'drop') throw new TypeError('connection lost');
    if (next === 'refuse') return answer({ messages: { resultCode: 'Error', message: [{ code: 'E00027', text: 'The transaction was unsuccessful.' }] } });
    if (typeof next === 'function') await next();
    const id = String(++cards.last);
    return answer({ customerProfileId: '92' + id, customerPaymentProfileIdList: ['93' + id], messages: { resultCode: 'Ok', message: [{ code: 'I00001', text: 'Successful.' }] } });
  }
  if (body.getCustomerProfileRequest) {
    const id = String(body.getCustomerProfileRequest.customerProfileId).slice(2);
    return answer({ profile: { customerProfileId: '92' + id, paymentProfiles: [{ customerPaymentProfileId: '93' + id, payment: { creditCard: { cardNumber: 'XXXX1111', expirationDate: '2099-08', cardType: 'Visa' } } }] }, messages: { resultCode: 'Ok', message: [{ code: 'I00001', text: 'Successful.' }] } });
  }
  throw new Error('not expected: ' + Object.keys(body)[0]);
}) as unknown as typeof fetch;

export const mails: any[] = [];
const env = { ...ENV, AUTHORIZENET_MODE: 'live', EMAIL_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live', RESEND_API_KEY: 're_test_only', RESEND_FROM_GONINJA: 'Go Ninja <desk@example.test>' };
const deps = () => ({ fetch: fakeFetch, followUp: { env, emailSender: async (mail: any) => { mails.push(mail); return { providerMessageId: 'mail-' + mails.length }; } } as any });
const plain = async (run: () => Promise<Reply>): Promise<Reply> => {
  try { return await run(); } catch (err) {
    const { status, code, message } = err as CrmError;
    if (!status || !code) throw err;
    return { status, body: { error: { code, message } } };
  }
};
export const staff = (who: Actor, method: string, path: string, body: Record<string, unknown> = {}, now = NOON): Promise<Reply> => plain(() => {
  const url = new URL('http://x/v1/goninja/' + path);
  return handleGoNinja({ method, parts: url.pathname.split('/').filter(Boolean), search: url.searchParams, body, pool: w.pool as any, actor: who, env, deps: deps() }, now);
});
export const site = (method: string, path: string, body: Record<string, unknown> = {}, now = NOON, ip = '203.0.113.7'): Promise<Reply> => plain(() =>
  handleAfterSchoolPublic({ method, parts: ['v1', 'public', 'after-school', path], search: new URLSearchParams(), body, pool: w.pool as any, env: env as any, clientIp: ip, deps: deps() }, now));

export async function openSchool(database: string): Promise<void> { w = await makeWorld(database); }
export const TOTALS = { spots: 30 };
let n = 0;
export const newKey = () => `press-${String(++n).padStart(6, '0')}`;

/** One student who is here now, with a weekly line from GymDesk, billed on Tuesdays. */
export async function student(over: { first?: string; last?: string; family?: string; cents?: number; startsOn?: string; endsOn?: string | null; born?: string; email?: string; phone?: string; card?: boolean } = {}) {
  n += 1;
  const { first = `Kid${n}`, last = 'Sample', cents = 12900, startsOn = '2026-09-01', endsOn = '2027-06-09', born = '2018-03-04' } = over;
  const one = await w.kid({ location: 'goninjaW', name: first, planName: 'GoNinja After School Program 2026-2027 Fees', cents, cadence: 'weekly', dueOn: startsOn > '2027-01-12' ? startsOn : '2027-01-12', started: startsOn, card: false, family: over.family });
  await w.pool.query('update members set last_name = $2, birth_date = $3::date where id = $1', [one.member, last, born]);
  await w.pool.query('update memberships set ends_on = $2::date where id = $1', [one.membership, endsOn]);
  await w.pool.query(`update imported_billing_schedules set merchant_location_id = 'goninja_waunakee' where id = $1`, [one.schedule]);
  if (over.card !== false && !over.family) await w.card(one.family, 'goninja_waunakee', one.profile);
  if (over.email || over.phone) await w.pool.query(`update guardians g set email = coalesce($2, email), phone = coalesce($3, phone) from guardian_families gf where gf.guardian_id = g.id and gf.family_id = $1`, [one.family, over.email ?? null, over.phone ?? null]);
  return one;
}

/** An empty After School with every switch on, unless a test turns one off. */
export async function clear(count = 0, on: { staff?: boolean; wait?: boolean; join?: boolean; email?: boolean } = {}): Promise<void> {
  await w.reset();
  await w.pool.query('truncate gn_kids, gn_after_school_requests, public_rate_events, transactional_messages, outbound_message_log, scheduled_payment_overrides, scheduled_cancellations cascade');
  await w.pool.query(`insert into crm_sides (open_to) values ('staff') on conflict (only_row) do update set open_to = 'staff'`);
  await w.pool.query(`insert into gn_settings (location_id, waiver_version, waiver_text) values ('goninjaW', 'v1', 'These are the words of an invented waiver.') on conflict (location_id) do update set waiver_version = 'v1', waiver_text = excluded.waiver_text`);
  await w.pool.query(`update merchant_accounts set pass_through = true, card_fee_bps = 290, tuition_billing_on = true, billing_start_on = '2026-12-29', client_key = 'public-key', api_login_id = 'test-login-GONINJA_WAUNAKEE' where location_id = 'goninja_waunakee'`);
  const { staff: s = true, wait = true, join = true, email = true } = on;
  await w.pool.query(`update gn_after_school set spots = 30, last_day = '2027-06-09', signup_fee_cents = 10000, offer_hours = 48, staff_on = $1, wait_on = $2, join_on = $3, email_on = $4`, [s, s && wait, s && join, s && email]);
  for (const cents of [12900, 11900, 10900, 9900]) await w.plan('goninjaW', 'GoNinja After School Program 2026-2027 Fees', cents, 'weekly');
  cards.next = []; cards.asked = []; mails.length = 0;
  for (let i = 0; i < count; i += 1) await student({ card: false });
}

export const riley = { first: 'Riley', last: 'Alder', birthDate: '2018-05-02', school: 'Oak Elementary', grade: '3rd' };
export const robin = { name: 'Robin Alder', email: 'robin@example.test', phone: '608-555-0123' };
export const care = { allergies: 'Peanuts', emergencyName: 'Lee Alder', emergencyPhone: '608-555-0124', pickup: [{ name: 'Dana Alder', phone: '608-555-0125', relation: 'Aunt' }], mayNot: [] };
export const addBody = (over: Record<string, unknown> = {}) => ({ key: newKey(), child: riley, parent: robin, startsOn: '2027-01-13', firstBillOn: '2027-01-19', weeklyCents: 12900, signupCents: 10000, ...over });
export const waitBody = (over: Record<string, unknown> = {}) => ({ key: newKey(), child: riley, parent: robin, wantsOn: '2027-02-01', saysLvlup: false, saysSibling: false, ...over });
export const joinBody = (over: Record<string, unknown> = {}) => ({
  key: newKey(), child: riley, parent: robin, startsOn: '2027-01-13', saysLvlup: false, saysSibling: false, care, waiver: { agreed: true, version: 'v1', signerName: 'Robin Alder' },
  terms: { agreed: true, weeklyCents: 12900, signupCents: 10000, firstBillOn: '2027-01-19' }, opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'invented-token-0001' }, ...over,
});
export const other = (first: string, over: Record<string, unknown> = {}) => ({ child: { ...riley, first }, parent: { name: `Pat ${first}`, email: `${first.toLowerCase()}@example.test`, phone: '608-555-0190' }, ...over });
export const spots = async (now = NOON) => (await staff(owner, 'GET', 'after-school', {}, now)).body.spots;
export const code = (reply: Reply) => [reply.status, reply.body?.error?.code];
export const line = async (who = owner, now = NOON) => (await staff(who, 'GET', 'after-school/waitlist', {}, now)).body.rows as any[];
/** A family in line that was offered a spot now. Gives the code of the link. */
export async function offered(over: Record<string, unknown> = {}, startsOn = '2027-02-01', now = NOON): Promise<{ id: string; code: string; reply: Reply }> {
  const row = (await staff(front, 'POST', 'after-school/waitlist', waitBody(over), now)).body.row, reply = await staff(front, 'POST', `after-school/${row.id}`, { action: 'offer', version: row.version, startsOn, reason: 'Test' }, now);
  return { id: row.id, code: String(reply.body.link ?? '').split('#')[1] ?? '', reply };
}
