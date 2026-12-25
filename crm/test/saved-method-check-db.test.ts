/**
 * Reading a school's saved cards at Authorize.net without charging any of them.
 * Invented families, and a fake Authorize.net that remembers what it was asked.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleBillingActions, isBillingActionPath } from '../src/billing-actions.ts';
import { assertRouteAccess, presetAccess } from '../src/staff-access.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_saved_method_check_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => { await w.reset(); asked.length = 0; there.clear(); down.clear(); refused = false; });

type Method = { card?: { number: string; expires?: string; brand?: string }; bank?: string };
/** What Authorize.net has: customer id, then payment profile id. */
const there = new Map<string, Map<string, Method>>();
const down = new Set<string>();
const asked: any[] = [];
let refused = false;
const fakeFetch = (async (_url: string, init: any) => {
  const sent = JSON.parse(init.body);
  asked.push(sent);
  const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const error = (code: string, text: string) => reply({ messages: { resultCode: 'Error', message: [{ code, text }] } });
  if (refused) return error('E00007', 'User authentication failed due to invalid authentication values.');
  const request = sent.getCustomerProfileRequest;
  const customer = request.customerProfileId;
  if (down.has(customer)) throw new TypeError('no route');
  const methods = there.get(customer);
  if (!methods) return error('E00040', 'The record cannot be found.');
  return reply({
    messages: { resultCode: 'Ok', message: [{ code: 'I00001', text: 'Successful.' }] },
    profile: {
      customerProfileId: customer,
      paymentProfiles: [...methods].map(([id, method]) => ({
        customerPaymentProfileId: id,
        payment: method.bank ? { bankAccount: { accountType: 'checking', accountNumber: `XXXX${method.bank}` } }
          : { creditCard: { cardNumber: `XXXX${method.card!.number}`, expirationDate: request.unmaskExpirationDate ? method.card!.expires ?? 'XXXX' : 'XXXX', cardType: method.card!.brand || 'Visa' } },
      })),
    },
  });
}) as unknown as typeof fetch;

const owner = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9e9 } as any;
const check = async (body: Record<string, unknown> = {}, actor: any = owner, env: Record<string, string> = {}) => (await handleBillingActions({
  method: 'POST', parts: ['v1', 'admin', 'billing', 'card-check'], search: new URLSearchParams(), actor, body: { locationId: 'waunakee', ...body }, pool: w.pool as any,
  env: { ...ENV, ...env } as any, deps: { ...w.deps(), fetch: fakeFetch },
})).body as any;
const customerOf = (kid: Kid) => '91' + kid.profile.slice(2);
/** A saved method the way the GymDesk import left it: ids and nothing else. */
async function imported(method: Method | null, input: Record<string, unknown> = {}) {
  const kid = await w.kid(input as any);
  await w.pool.query(`update payment_profiles set last4 = null, brand = null, method_type = null, exp_month = null, exp_year = null where payment_profile_id = $1`, [kid.profile]);
  if (method) there.set(customerOf(kid), new Map([[kid.profile, method]]));
  return kid;
}
const stored = (kid: Kid) => w.one('select last4, brand, method_type, exp_month, exp_year, is_default, link_status from payment_profiles where payment_profile_id = $1', [kid.profile]);

test('it fills in what is missing, lists who to call, and never asks for anything but a read', async () => {
  const good = await imported({ card: { number: '4242', expires: '2029-08' } }, { name: 'Good' });
  const bank = await imported({ bank: '6789' }, { name: 'Bank' });
  const old = await imported({ card: { number: '1111', expires: '2026-12', brand: 'MasterCard' } }, { name: 'Old', dueOn: '2027-01-15' });
  // Good through the end of its month, so a bill that month is fine.
  await imported({ card: { number: '3333', expires: '2027-01' } }, { name: 'Thismonth', dueOn: '2027-01-31' });
  const gone = await imported(null, { name: 'Gone' });
  const moved = await imported({ card: { number: '5555', expires: '2030-01' } }, { name: 'Moved' });
  there.set(customerOf(moved), new Map([['99999999', { card: { number: '5555', expires: '2030-01' } }]]));
  const quiet = await imported(null, { name: 'Quiet' });
  down.add(customerOf(quiet));
  await imported(null, { name: 'Other', location: 'eastmad' });

  const seen = await check();
  assert.deepEqual([seen.total, seen.before, seen.checked, seen.found, seen.next, seen.noExpiry], [7, 0, 7, 4, null, 0]);
  assert.deepEqual(seen.problems.map((row: any) => [row.names, row.problem, row.method, row.expires, row.nextBillOn]).sort(), [
    ['Gone Sample', 'not_found', 'Card', null, '2027-01-01'],
    ['Moved Sample', 'not_found', 'Card', null, '2027-01-01'],
    ['Old Sample', 'expired', 'MasterCard ending 1111', '12/2026', '2027-01-15'],
    ['Quiet Sample', 'unreadable', 'Card', null, '2027-01-01'],
  ]);
  assert.equal(seen.problems.find((row: any) => row.names === 'Gone Sample').memberId, gone.member);
  assert.deepEqual(await stored(good), { last4: '4242', brand: 'Visa', method_type: 'card', exp_month: 8, exp_year: 2029, is_default: true, link_status: 'confirmed' });
  assert.deepEqual([(await stored(bank)).method_type, (await stored(bank)).last4], ['bank', '6789']);
  assert.deepEqual([(await stored(old)).exp_year, (await stored(old)).exp_month], [2026, 12]);
  assert.equal((await stored(gone)).link_status, 'confirmed');

  // Only reads, each on this school's own login.
  for (const sent of asked) {
    assert.deepEqual(Object.keys(sent), ['getCustomerProfileRequest']);
    assert.equal(sent.getCustomerProfileRequest.merchantAuthentication.name, ENV.AUTHORIZENET_API_LOGIN_ID__WAUNAKEE);
  }
  assert.equal(asked.length, 7);
  assert.doesNotMatch(JSON.stringify(seen), /9100|8100|XXXX/);
  assert.equal(w.charges.length, 0);
  // Twice is the same as once.
  const again = await check();
  assert.deepEqual([again.found, again.problems.length], [4, 4]);
});

test('a big school is read a few families at a time, and can stop and go on', async () => {
  for (let i = 0; i < 30; i += 1) await imported({ card: { number: String(1000 + i), expires: '2029-01' } });
  const first = await check();
  assert.deepEqual([first.total, first.before, first.checked], [30, 0, 12]);
  assert.equal(asked.length, 12);
  const second = await check({ after: first.next });
  assert.deepEqual([second.before, second.checked], [12, 12]);
  const third = await check({ after: second.next });
  assert.deepEqual([third.before, third.checked, third.next], [24, 6, null]);
  assert.equal(new Set(asked.map(sent => sent.getCustomerProfileRequest.customerProfileId)).size, 30);
  assert.equal((await w.one('select count(*)::int as n from payment_profiles where last4 is null')).n, 0);
});

test('a card with no expiry date shown is counted, and is not called expired', async () => {
  await imported({ card: { number: '4242' } });
  const seen = await check();
  assert.deepEqual([seen.found, seen.noExpiry, seen.problems.length], [1, 1, 0]);
});

test('a card that pays for a student in another family record lists that student, with that bill', async () => {
  const payer = await imported(null, { name: 'Payer' });
  const other = await w.kid({ name: 'Other', dueOn: '2027-01-09' });
  await w.pool.query('delete from payment_profiles where payment_profile_id = $1', [other.profile]);
  await w.pool.query(`update memberships set status = 'cancelled' where id = $1`, [payer.membership]);
  await w.pool.query(`update members set status = 'cancelled' where id = $1`, [payer.member]);
  await w.pool.query(`insert into payment_profile_links (profile_id, family_id, location_id, merchant_location_id) select id, $2, 'waunakee', 'waunakee' from payment_profiles where payment_profile_id = $1`, [payer.profile, other.family]);
  const seen = await check();
  assert.deepEqual(seen.problems.map((row: any) => [row.names, row.memberId, row.nextBillOn]), [['Other Sample', other.member, '2027-01-09']]);
});

test('only an owner can run it, on the school\'s own login, and a refused login is not a list of missing cards', async () => {
  await imported({ card: { number: '4242', expires: '2029-01' } });
  const lead = { ...owner, role: 'staff', locationIds: ['waunakee'], platformRole: 'school_lead' };
  assert.equal(isBillingActionPath('POST', ['v1', 'admin', 'billing', 'card-check']), true);
  assert.equal(isBillingActionPath('GET', ['v1', 'admin', 'billing', 'card-check']), false);
  assert.doesNotThrow(() => assertRouteAccess('POST', ['v1', 'admin', 'billing', 'card-check'], owner));
  assert.throws(() => assertRouteAccess('POST', ['v1', 'admin', 'billing', 'card-check'], { ...lead, access: presetAccess('front_desk') }));
  await assert.rejects(check({}, lead), (err: any) => err.status === 403);
  await assert.rejects(check({ locationId: '' }), (err: any) => err.code === 'bad_location');
  await assert.rejects(check({}, owner, { AUTHORIZENET_TRANSACTION_KEY__WAUNAKEE: '' }), (err: any) => err.code === 'no_own_login');
  await assert.rejects(check({}, owner, { AUTHORIZENET_MODE: 'sandbox', AUTHORIZENET_LIVE: '' }), (err: any) => err.code === 'school_environment_mismatch');
  assert.equal(asked.length, 0);
  refused = true;
  await assert.rejects(check(), (err: any) => err.code === 'school_login_refused' && /Check the login and key/.test(err.message));
});
