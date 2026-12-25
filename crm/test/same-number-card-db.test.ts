/**
 * Banks often send a new card with the same number and a new date. The expired card email promises
 * "Once it's added, we'll collect the payment", so adding that card has to save the new date, on
 * every page that saves cards. Real database, a fake Authorize.net and fake mail, invented people.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handlePublicCardRescue, openRescueFromDecline, signRescueToken } from '../src/card-rescue.ts';
import { handleCardUpdateLinks, handlePublicCardUpdate } from '../src/card-update-links.ts';
import { CrmError } from '../src/errors.ts';
import { handlePaymentMethods } from '../src/flexible-payments.ts';
import { handleMemberPaymentMethods } from '../src/member-payment-methods.ts';
import { handleBillingActions } from '../src/billing-actions.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';
import { cardVault } from './fake-card-vault.ts';

const MAIL = { PAYMENT_RECEIPTS_ENABLED: '1', EMAIL_DELIVERY_ENABLED: '1', PAYMENT_DECLINE_NOTICES_ENABLED: '1', OUTBOUND_MODE: 'live', RESEND_FROM_LVLUP: 'LVLUP <desk@example.test>', CRM_PUBLIC_BASE_URL: 'https://example.test' };
const SECRET = 'test-only-rescue-secret';
const PAGES = { ...ENV, CARD_ON_FILE_ENABLED: '1', CARD_UPDATE_LINKS_ENABLED: '1', CRM_TOKEN_SECRET: SECRET };
const NUMBER = '4111-same-number-0042';
const NEW_DATE = { expMonth: 5, expYear: 2031 };
let w: World;
let sent: any[] = [];
let vault: ReturnType<typeof cardVault>;

before(async () => { w = await makeWorld('crm_same_number'); });
after(async () => { await w?.pool.end(); });
beforeEach(async () => {
  await w.reset();
  await w.pool.query('truncate message_suppressions, transactional_messages, billing_staff_tasks, public_rate_events');
  await w.pool.query('update recurring_billing_config set decline_notices = true');
  sent = [];
  vault = cardVault();
});

const mail = () => ({ env: MAIL, emailSender: async (letter: any) => { sent.push(letter); return { id: 'x' }; } }) as any;
const mornings = async (from: number, to: number) => { for (let day = from; day <= to; day += 1) await w.at(`2027-01-${String(day).padStart(2, '0')}`).run({}, { followUp: mail() }); };
const tasks = () => w.rows(`select title, body from billing_staff_tasks where status = 'open' order by title`);
const saved = (kid: Kid) => w.one(`select id::text as id, exp_month, exp_year, is_default from payment_profiles where payment_profile_id = $1`, [kid.profile]);
/** A family whose card is expired here and at Authorize.net, and who has had the email. */
async function expired(told = true) {
  const kid = await w.kid({ name: 'Riley' });
  await w.pool.query(`update payment_profiles set exp_month = 11, exp_year = 2026, last4 = '0042' where payment_profile_id = $1`, [kid.profile]);
  vault.put('91' + kid.profile.slice(2), { id: kid.profile, number: NUMBER, exp: '2026-11' });
  if (told) {
    await mornings(1, 1);
    assert.match(sent[0].text, /Once it's added, we'll collect the payment\. You don't need to call\./);
  }
  return kid;
}
const parent = (kid: Kid) => ({ role: 'guardian', email: 'pat@example.test', locationIds: [], familyIds: [kid.family], memberId: null, canFinance: false, platformRole: 'family', exp: 9999999999, viewAs: undefined }) as any;
async function wallet(kid: Kid, method: string, path: string[], body: object) {
  await w.pool.query(`update guardians g set email = 'pat@example.test' from guardian_families gf where gf.guardian_id = g.id and gf.family_id = $1`, [kid.family]);
  return (await handleMemberPaymentMethods({ method, parts: ['v1', 'me', 'payment-methods', ...path], search: new URLSearchParams(), actor: parent(kid), body: body as any, pool: w.pool as any, env: PAGES as any, gatewayDeps: vault.deps })).body as any;
}
const add = (kid: Kid, more: object = {}, number = NUMBER) => wallet(kid, 'POST', [], { schoolId: 'waunakee', methodType: 'card', opaqueData: vault.token(number, '2031-05'), ...more });
const code = (expected: string) => (err: unknown) => err instanceof CrmError && err.code === expected;

const ways: Record<string, (kid: Kid) => Promise<any>> = {
  'Add on the family page': kid => add(kid, NEW_DATE),
  'Replace on the family page': async kid => add(kid, { ...NEW_DATE, replaceId: (await saved(kid)).id }),
  'the staff sheet': async kid => (await handlePaymentMethods({
    method: 'POST', parts: ['v1', 'payment-methods'], actor: { role: 'staff', email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false } as any,
    body: { memberId: kid.member, methodType: 'card', opaqueData: vault.token(NUMBER, '2031-05'), ...NEW_DATE }, pool: w.pool as any, env: PAGES as any, gatewayDeps: vault.deps,
  })).body,
  'the card update link': async kid => (await handlePublicCardUpdate({
    method: 'POST', parts: ['v1', 'public', 'card-update', await updateLink(kid), 'complete'], body: { opaqueData: vault.token(NUMBER, '2031-05'), methodType: 'card', ...NEW_DATE },
    pool: w.pool as any, env: PAGES as any, gatewayDeps: vault.deps,
  })).body,
  'the card rescue link': async kid => (await handlePublicCardRescue({
    method: 'POST', parts: ['v1', 'public', 'card-rescue', await rescueLink(kid), 'complete'], body: { opaqueData: vault.token(NUMBER, '2031-05'), ...NEW_DATE },
    pool: w.pool as any, env: PAGES as any, gatewayDeps: vault.deps,
  })).body,
};
const updateLink = async (kid: Kid) => ((await handleCardUpdateLinks({
  method: 'POST', parts: ['v1', 'card-update-links'], actor: { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true } as any, body: { memberId: kid.member }, pool: w.pool as any, env: PAGES as any,
})).body as any).link.token as string;
async function rescueLink(kid: Kid) {
  const rescue = await openRescueFromDecline(w.pool as any, PAGES as any, { locationId: 'waunakee', memberId: kid.member, familyId: kid.family, invoiceNumber: 'INV-1', amountCents: 10000, declinedOn: '2027-01-01' });
  const { link_nonce } = await w.one(`select link_nonce from declined_card_rescues where id = $1`, [rescue!.id]);
  return signRescueToken(SECRET, String(link_nonce), Math.floor(Date.now() / 1000) + 3600);
}

for (const [name, way] of Object.entries(ways)) {
  test(`${name}: the same number with a new date is saved, and the bill is charged once the next morning`, async () => {
    const kid = await expired();
    const answer = await way(kid);
    const { id, ...card } = await saved(kid);
    assert.deepEqual([vault.card(kid.profile)!.exp, card], ['2031-05', { exp_month: 5, exp_year: 2031, is_default: true }]);
    assert.equal((await w.rows('select 1 from payment_profiles')).length, 1, 'still one card');
    if ('message' in answer) assert.deepEqual([answer.message, answer.needsDate], ['That card was already saved. Its date is now 05/31.', null]);
    await mornings(2, 10);
    assert.deepEqual(w.charges.map(row => [row.profile, row.cents, row.at]), [[kid.profile, 10000, '2027-01-02']]);
    assert.deepEqual([sent.length, await tasks()], [1, []]);
  });
}

test('a page that does not send the date: it says the card cannot be charged and names the card to open Edit on, staff get one task, and Edit gets it charged', async () => {
  const kid = await expired();
  const { id } = await saved(kid);
  for (const more of [{}, { replaceId: id }]) {
    const answer = await add(kid, more);
    assert.equal(answer.message, 'That card was already saved, and it still has its old date, so it cannot be charged. Tap Edit on that card and enter the new date.');
    assert.deepEqual([answer.needsDate, answer.replaced, answer.method.expired], [id, false, true]);
  }
  assert.deepEqual(await tasks(), []);
  await mornings(2, 3);
  assert.deepEqual([w.charges.length, sent.length, await tasks()], [0, 1, [{
    title: 'A tuition bill waits, and the saved card is still expired',
    body: '$100.00 due 2027-01-01. We emailed this family that their card had expired. They entered a card since then, but the CRM still has an old date for it. It was not charged. Please call them. If the new card has the same number, press Edit on the saved card and enter the new date.',
  }]]);
  await wallet(kid, 'PATCH', [id], NEW_DATE);
  await mornings(4, 6);
  assert.deepEqual([w.charges.map(row => row.at), await tasks()], [['2027-01-04'], []]);
});

test('a family that never answers the email: one task once the bill is late, and it closes when somebody else pays it', async () => {
  const kid = await expired();
  await mornings(2, 6);
  assert.deepEqual(await tasks(), []);
  await mornings(7, 12);
  const [task, ...more] = await tasks();
  assert.equal(more.length, 0);
  assert.match(task.body, /They have not saved one that works\. It was not charged\. Please call them\./);
  // They change the date long after the last morning that charges by itself. The owner is asked to charge it.
  await wallet(kid, 'PATCH', [(await saved(kid)).id], NEW_DATE);
  await mornings(13, 14);
  assert.deepEqual([(await tasks()).map(row => row.title), w.charges.length], [['A family added a new card, and their tuition was not charged'], 0]);
  const done = await handleBillingActions({
    method: 'POST', parts: ['v1', 'admin', 'billing', 'items', (await w.item(kid, '2027-01-01')).id, 'retry'], search: new URLSearchParams(), body: { confirm: true, expectedCents: 10000 },
    actor: { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner' }, pool: w.pool, env: ENV, deps: w.deps(),
  } as any) as any;
  assert.deepEqual([done.body.status, w.charges.length, await tasks()], ['charged', 1, []]);
});

test('a bill that was declined, whose card then expired: the new date does not bring it back by itself, so the desk is asked once to charge it', async () => {
  const kid = await w.kid({ name: 'Riley' });
  vault.put('91' + kid.profile.slice(2), { id: kid.profile, number: NUMBER, exp: '2026-11' });
  w.answers.set(kid.profile, ['decline', 'decline']);
  await mornings(1, 1);
  await w.pool.query(`update payment_profiles set exp_month = 11, exp_year = 2026, last4 = '0042'`);
  await mornings(2, 4);
  assert.match(sent.at(-1).text, /has expired/);
  await w.pool.query(`update transactional_messages set created_at = '2027-01-04T13:00:00Z'`);
  await add(kid, NEW_DATE);
  await mornings(5, 8);
  assert.deepEqual([w.charges.length, (await tasks()).map(row => row.title)], [1, ['A family added a new card, and their tuition was not charged']]);
});

test('Authorize.net does not take the new date: nobody says it is saved, both links still work, and no good card loses its place', async () => {
  const kid = await expired();
  vault.refuseUpdates = true;
  assert.equal((await add(kid, NEW_DATE)).needsDate, (await saved(kid)).id);
  const [update, rescue] = [await updateLink(kid), await rescueLink(kid)];
  const press = (kind: 'card-update' | 'card-rescue', token: string) => (kind === 'card-update' ? handlePublicCardUpdate : handlePublicCardRescue as any)({
    method: 'POST', parts: ['v1', 'public', kind, token, 'complete'], body: { opaqueData: vault.token(NUMBER, '2031-05'), ...NEW_DATE }, pool: w.pool, env: PAGES, gatewayDeps: vault.deps });
  for (const [kind, token] of [['card-update', update], ['card-rescue', rescue]] as const) {
    await assert.rejects(() => press(kind, token), (err: any) => code('card_expired')(err) && /already saved with its old date, and the new date could not be saved\. Please try again, or contact the front desk at Waunakee\./.test(err.message));
  }
  // Another card that works, and is the one to charge. The old one is added again as the default.
  const good = await add(kid, {}, '4111-another-number-0077');
  assert.equal(good.method.isDefault, true);
  await add(kid, { ...NEW_DATE, setAsDefault: true });
  assert.equal((await saved(kid)).is_default, false);
  vault.refuseUpdates = false;
  for (const [kind, token] of [['card-update', update], ['card-rescue', rescue]] as const) assert.equal((await press(kind, token)).body.completed, true);
  assert.equal((await saved(kid)).exp_year, 2031);
});

test('Authorize.net does not say which card it has: with one card on file it is that one, with more the page asks to change the date', async () => {
  const kid = await expired();
  vault.silent = true;
  assert.equal((await add(kid, NEW_DATE)).message, 'That card was already saved. Its date is now 05/31.');
  assert.equal((await saved(kid)).exp_year, 2031);
  await add(kid, NEW_DATE, '4111-another-number-0077');
  await assert.rejects(() => add(kid, NEW_DATE), (err: any) => code('already_saved')(err) && /That card is already saved\. If its date has changed, change the date on the saved card\./.test(err.message));
});

for (const name of ['Add on the family page', 'the card update link', 'the card rescue link']) {
  test(`${name}: Authorize.net has two cards and does not say which one it is. The words fit the page, staff get one task the next morning, and Edit gets the bill charged`, async () => {
    const kid = await expired();
    vault.silent = true;
    vault.put('91' + kid.profile.slice(2), { id: '88999998', number: '4111-another-number-0077', exp: '2026-10' });
    const words = name.endsWith('link') ? 'That card is already saved with its old date. Please contact the front desk to change the date.' : 'That card is already saved. If its date has changed, change the date on the saved card.';
    await assert.rejects(() => ways[name](kid), (err: any) => code('already_saved')(err) && err.message === words);
    assert.deepEqual(await tasks(), []);
    await mornings(2, 3);
    const [task, ...more] = await tasks();
    assert.deepEqual([w.charges.length, sent.length, more, task.title], [0, 1, [], 'A tuition bill waits, and the saved card is still expired']);
    assert.match(task.body, /They entered a card since then, but the CRM still has an old date for it\./);
    await wallet(kid, 'PATCH', [(await saved(kid)).id], NEW_DATE);
    await mornings(4, 5);
    assert.deepEqual([w.charges.map(row => row.at), await tasks()], [['2027-01-04'], []]);
  });
}

test('the answer to the date change is lost after it worked: the page says the new date, and the bill is charged', async () => {
  const kid = await expired();
  const real = vault.deps.fetch;
  vault.deps.fetch = (async (url: string, init: { body: string }) => {
    const answer = await real(url, init as any);
    if (init.body.includes('updateCustomerPaymentProfileRequest')) throw new Error('no answer');
    return answer;
  }) as unknown as typeof fetch;
  const answer = await add(kid, NEW_DATE);
  assert.deepEqual([answer.message, answer.needsDate], ['That card was already saved. Its date is now 05/31.', null]);
  await mornings(2, 3);
  assert.deepEqual([w.charges.map(row => row.at), await tasks()], [['2027-01-02'], []]);
});

test('a date that cannot be right is refused before the token is used, and a new card is saved with its date', async () => {
  const kid = await expired(false);
  const token = vault.token('4111-another-number-0077', '2031-05');
  for (const wrong of [{ expMonth: 5, expYear: 31 }, { expMonth: 5 }, { expMonth: 1, expYear: 2024 }]) {
    await assert.rejects(() => wallet(kid, 'POST', [], { schoolId: 'waunakee', opaqueData: token, ...wrong }), code('bad_expiry'));
  }
  assert.deepEqual(vault.asked, []);
  const answer = await wallet(kid, 'POST', [], { schoolId: 'waunakee', opaqueData: token });
  assert.deepEqual([answer.method.expMonth, answer.method.expYear, answer.needsDate], [5, 2031, null], 'Authorize.net is asked for the date, not XXXX');
  // A bank account has no date.
  vault.put('91' + kid.profile.slice(2), { id: '88999999', number: 'bank-0099', exp: '', bank: true });
  const bank = await wallet(kid, 'POST', [], { schoolId: 'waunakee', methodType: 'bank', opaqueData: vault.token('bank-0099', '', true) });
  assert.deepEqual([bank.message, bank.needsDate], ['That bank account was already saved.', null]);
});
