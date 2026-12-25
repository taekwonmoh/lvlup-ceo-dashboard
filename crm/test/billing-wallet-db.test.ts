/**
 * Where family payment methods meet the daily billing run: the card a family picks is the
 * card charged, a card taken off file minutes before is not, and the date and amount a
 * parent sees are the ones the run will use. Real database, invented families, fake cards.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { runDailyJobs } from '../src/daily-jobs.ts';
import { handleMemberPaymentMethods } from '../src/member-payment-methods.ts';
import { handlePaymentMethods } from '../src/flexible-payments.ts';
import { familyMethods, nextDraft, removeMethod, setDefaultMethod, type WalletActor } from '../src/payment-method-service.ts';
import { nextRun } from '../src/billing-next-run.ts';
import { billingPreflight } from '../src/billing-preflight.ts';
import { chicagoToday } from '../src/dates.ts';
import { addDays } from '../src/billing.ts';
import type { Actor } from '../src/auth.ts';
import { storeVaultedProfile } from '../src/payment-link.ts';
import { withTx } from '../src/query.ts';
import { ENV, makeWorld, type Kid } from './billing-world.ts';

let w: Awaited<ReturnType<typeof makeWorld>>;
before(async () => { w = await makeWorld('crm_billing_wallet'); });
after(async () => { await w?.pool.end(); });
beforeEach(async () => { await w.reset(); });

const ON = { ...ENV, CARD_ON_FILE_ENABLED: '1' };
const who = (kid: Kid, schoolId = 'waunakee'): WalletActor => ({ familyId: kid.family, schoolId, email: 'parent@example.test', by: 'family' });
const idOf = async (profile: string) => String((await w.one('select id from payment_profiles where payment_profile_id = $1', [profile])).id);
const shareWith = async (profile: string, kid: Kid) => {
  const id = await idOf(profile);
  await w.pool.query(`insert into payment_profile_links (profile_id, family_id, location_id, merchant_location_id) values ($1, $2, 'waunakee', 'waunakee')`, [id, kid.family]);
  return id;
};

test('a shared card the family picked is the one the daily run charges, and its owner keeps their own', async () => {
  const owner = await w.kid();
  const cousin = await w.kid();
  const shared = await shareWith(owner.profile, cousin);
  await setDefaultMethod(w.pool as any, who(cousin), shared);
  await w.run();
  assert.deepEqual(w.charges.map(charge => charge.profile).sort(), [owner.profile, owner.profile]);
  const item = await w.item(cousin, '2027-01-01');
  assert.deepEqual([item.status, String(item.payment_profile_id)], ['charged', shared]);
});

test('choosing a shared card settles several default marks in the pre-flight check too', async () => {
  const owner = await w.kid({ dueOn: '2027-02-01' });
  const kid = await w.kid({ dueOn: '2027-02-01' });
  await w.card(kid.family, 'waunakee', '81990001');
  await w.pool.query('update payment_profiles set is_default = true where family_id = $1', [kid.family]);
  const flagged = async () => JSON.stringify(await billingPreflight(w.pool as any, { locationIds: ['waunakee'], today: '2027-01-01' })).includes('methods are marked as the default');
  assert.equal(await flagged(), true);
  const shared = await shareWith(owner.profile, kid);
  await w.pool.query('update payment_profile_links set is_default = true where profile_id = $1 and family_id = $2', [shared, kid.family]);
  assert.equal(await flagged(), false);
});

test('two cards saved at the same moment leave one default', async () => {
  const kid = await w.kid({ card: false });
  const save = (profile: string, wait = 0) => withTx(w.pool as any, async tx => {
    await storeVaultedProfile(tx, {
      merchantLocationId: 'waunakee', familyId: kid.family, customerProfileId: '91990003', paymentProfileId: profile,
      methodType: 'card', brand: 'Visa', last4: profile.slice(-4), expMonth: 12, expYear: 2099, isDefault: true, environment: 'live',
    });
    await new Promise(resolve => setTimeout(resolve, wait));
  });
  await Promise.all([save('81990003', 200), save('81990004', 200)]);
  const cards = await w.rows('select payment_profile_id, is_default from payment_profiles where family_id = $1', [kid.family]);
  assert.deepEqual([cards.length, cards.filter(card => card.is_default).length], [2, 1]);
});

test('a family that changes its card between two children is not charged on the old one, and the next run uses the new one', async () => {
  const one = await w.kid();
  const two = await w.kid({ family: one.family, card: false });
  await w.card(one.family, 'waunakee', '81990002');
  await setDefaultMethod(w.pool as any, who(one), await idOf(one.profile));
  const real = w.deps().attemptCharge as any;
  const attemptCharge = (async (env: unknown, body: any) => {
    // The parent takes this card off file while the first child's tuition is being charged.
    if (!w.charges.length) await removeMethod(w.pool as any, {}, who(one), { profileId: await idOf(one.profile) });
    return real(env, body);
  }) as any;
  const result = await w.run({}, { attemptCharge });
  assert.deepEqual(result.lines.map(line => [line.status, line.reason]), [['charged', null], ['leftover', 'method_changed']]);
  assert.deepEqual(w.charges.map(charge => charge.profile), [one.profile]);
  const waiting = [one, two].find(kid => kid.membership === result.lines[1].membershipId)!;
  assert.equal(await w.nextBill(waiting), '2027-01-01', 'the bill still waits');
  assert.equal(await w.item(waiting, '2027-01-01'), undefined);
  await w.run();
  assert.deepEqual(w.charges.map(charge => charge.profile), [one.profile, '81990002']);
});

test('the next payment a parent sees is the one the run will make', async () => {
  const today = chicagoToday();
  const run = nextRun(new Date()).on;
  await w.startOn('waunakee', addDays(today, -60));
  const due = addDays(run, 10);
  const kid = await w.kid({ dueOn: due });
  const saved = await idOf(kid.profile);
  const next = () => nextDraft(w.pool as any, kid.family, 'waunakee');
  assert.deepEqual(await next(), { profileId: saved, nextOn: due, amountCents: 10000 });
  // With the pass-on fee.
  await w.pool.query(`update merchant_accounts set pass_through = true`);
  assert.equal((await next())!.amountCents, 10300);
  // Staff lowered this one payment, then moved it, then skipped it.
  const change = async (what: object) => {
    await w.pool.query('delete from scheduled_payment_overrides');
    const { cents = null, to = null, skip = false } = what as any;
    await w.pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_amount_cents, new_due_on, skip, created_by) values ($1, $2::date, 10000, $3, $4::date, $5, 'lead@example.test')`,
      [kid.membership, due, cents, to, skip]);
  };
  await change({ cents: 5000 });
  assert.deepEqual([(await next())!.nextOn, (await next())!.amountCents], [due, 5150]);
  await change({ to: addDays(due, 4) });
  assert.deepEqual([(await next())!.nextOn, (await next())!.amountCents], [addDays(due, 4), 10300]);
  await change({ skip: true });
  assert.ok((await next())!.nextOn > addDays(due, 20), 'the payment after the skipped one');
  await w.pool.query('delete from scheduled_payment_overrides');
  // Nothing is promised when nothing would be charged.
  await w.pool.query(`update members set status = 'hold' where id = $1`, [kid.member]);
  assert.equal(await next(), null);
});

test('a parent with children at two schools: only the school the CRM drafts shows a date', async () => {
  const today = chicagoToday();
  await w.startOn('waunakee', addDays(today, -60));
  await w.pool.query(`update merchant_accounts set billing_start_on = null where location_id = 'eastmad'`);
  const here = await w.kid({ dueOn: addDays(today, 12) });
  const there = await w.kid({ family: here.family, location: 'eastmad', dueOn: addDays(today, 12) });
  const email = (await w.one('select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1', [here.family])).email;
  const parent: Actor = { role: 'guardian', email, locationIds: [], familyIds: [here.family], memberId: null, canFinance: false, platformRole: 'family', exp: 9999999999 };
  const list = async () => (await handleMemberPaymentMethods({
    method: 'GET', parts: ['v1', 'me', 'payment-methods'], search: new URLSearchParams(), actor: parent, body: {}, pool: w.pool as any, env: ON as any,
  })).body as any;
  const body = await list();
  assert.deepEqual(body.methods.map((m: any) => [m.schoolId, !!m.autopay]), [['waunakee', true], ['eastmad', false]]);
  assert.equal(body.tuitionDraftedHere, false);
  assert.match(body.notice, /may still be drafted/);

  const desk = async (kid: Kid, schoolId: string) => (await handlePaymentMethods({
    method: 'GET', parts: ['v1', 'payment-methods'], search: new URLSearchParams({ memberId: kid.member, locationId: schoolId }), body: {}, pool: w.pool as any, env: ON as any,
    actor: { ...parent, role: 'admin', platformRole: undefined, familyIds: [], canFinance: true },
  })).body as any;
  assert.deepEqual([(await desk(here, 'waunakee')).gymdeskDrafts, (await desk(there, 'eastmad')).gymdeskDrafts], [false, true]);

  await w.startOn('eastmad', addDays(today, -60));
  assert.deepEqual([(await list()).tuitionDraftedHere, (await list()).notice], [true, null]);
});

test('the morning job retries removed cards only where the school allows it', async () => {
  const kid = await w.kid({ dueOn: '2027-03-01' });
  const id = await idOf(kid.profile);
  const sent: string[] = [];
  const fetch = (async (_url: string, init: { body: string }) => {
    sent.push(Object.keys(JSON.parse(init.body))[0]);
    return new Response(JSON.stringify({ messages: { resultCode: 'Ok', message: [{ code: 'I00001', text: 'Successful.' }] } }));
  }) as unknown as typeof globalThis.fetch;
  await removeMethod(w.pool as any, ENV as any, { ...who(kid), by: 'staff' }, { profileId: id, confirm: true }, { gateway: { fetch } });
  assert.deepEqual(await familyMethods(w.pool as any, kid.family, 'waunakee'), []);
  const job = async () => (await runDailyJobs(w.pool as any, ENV as any, w.deps({ fetch }))).find(row => row.job === 'removed_cards');
  assert.deepEqual([await job(), sent], [{ job: 'removed_cards', status: 'done', detail: { tried: 0, deleted: 0 } }, []]);
  await w.pool.query(`update merchant_accounts set delete_removed_cards = (location_id = 'waunakee')`);
  w.at('2027-01-02');
  assert.deepEqual([await job(), sent], [{ job: 'removed_cards', status: 'done', detail: { tried: 1, deleted: 1 } }, ['deleteCustomerPaymentProfileRequest']]);
  await w.pool.query('update merchant_accounts set delete_removed_cards = false');
});
