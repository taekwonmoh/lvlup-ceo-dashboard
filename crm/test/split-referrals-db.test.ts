/**
 * Referral links in a family where two parents each pay a part, and for sign-ins a parent gave to
 * somebody else. A real database, a fake card network, a pretend clock, and invented people.
 */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach, mock } from 'node:test';
import { sendEarnedEmails } from '../src/family-referral-email.ts';
import { linkReferral, runFamilyReferrals, turnReferrals } from '../src/family-referrals.ts';
import { withTx } from '../src/query.ts';
import { mintReferralCode } from '../src/referral-bonus.ts';
import { ENV, makeWorld, type Kid, type KidInput, type World } from './billing-world.ts';
import { everyPath } from './every-path.ts';
import { sharesOf, splitKid, splitsOn, type Payer, type SplitInput, type SplitKid } from './split-world.ts';

let w: World;
const OWNER = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9e9 } as any;
const START = new Date('2026-12-01T18:00:00Z');
before(async () => { w = await makeWorld('crm_split_referrals_test'); mock.timers.enable({ apis: ['Date'], now: START }); });
after(async () => { mock.timers.reset(); await w.pool.end(); });
const on = (day: string) => { mock.timers.setTime(Date.parse(`${day}T18:00:00Z`)); return w.at(day); };
beforeEach(async () => {
  await w.reset();
  on('2027-01-01');
  await w.pool.query('truncate scheduled_payment_overrides, tuition_credits, tuition_credit_events, referrals, referral_codes, leads, family_referral_changes, transactional_messages cascade');
  await w.pool.query(`update crm_feature_flags set enabled = false where key in ('family_referrals', 'family_logins')`);
  await w.pool.query(`update family_referral_settings set starts_at = null, contest_until = '2027-01-01', email_from = '2020-01-01'`);
  await w.pool.query(`update payment_controls set check_returns = true`);
  await turnReferrals(w.pool as any, OWNER, true, START);
});

let parents = 0;
const named = async (kid: Kid) => { await w.pool.query(`update guardians set last_name = $2 where id in (select guardian_id from guardian_families where family_id = $1)`, [kid.family, `Parent${++parents}`]); return kid; };
const newKid = async (input: KidInput = {}) => named(await w.kid({ dueOn: '2027-02-01', started: '2027-02-01', cents: 18000, ...input }));
const newSplit = async (input: SplitInput = {}) => named(await splitKid(w, input)) as Promise<SplitKid>;
const link = async (from: Kid, to: Kid) => {
  const { code } = (await mintReferralCode(w.pool as any, { familyId: from.family, memberId: null, locationId: 'waunakee' })).code;
  return withTx(w.pool as any, client => linkReferral(client, { familyId: to.family, memberId: to.member, locationId: 'waunakee', by: 'website', code }));
};
async function morning(day: string) {
  on(day);
  assert.deepEqual((await runFamilyReferrals(w.pool as any, { now: w.deps().now })).failed, []);
  await w.run();
}
async function mornings(from: string, to: string) {
  for (let day = Date.parse(from); day <= Date.parse(to); day += 86400000) await morning(new Date(day).toISOString().slice(0, 10));
}
const status = async (to: Kid) => { const row = await w.one(`select status, reason, question from family_referral_awards where new_family_id = $1`, [to.family]); return [row.status, row.reason]; };
const free = async () => (await w.rows(`select due_on::text as on, cents, state from family_referral_payments where state <> 'canceled' order by due_on, slot`)).map(row => [row.on, row.cents, row.state]);
const ask = async (who: string, method: string, path: string, body?: unknown) => {
  try { return await w.call(who, method, path, body, { CARD_ON_FILE_ENABLED: '1', MANUAL_PAYMENTS_ENABLED: '1', PRO_SHOP_ENABLED: '1' }); } catch (err: any) {
    if (!err?.status) throw err;
    return { status: err.status as number, body: { error: { code: err.code, message: err.message } } as any };
  }
};
const as = (payer: { email: string }, kid: Kid) => w.login({ role: 'guardian', email: payer.email, familyIds: [kid.family], platformRole: 'family', canFinance: false });
const texts = async (payer: Payer, kid: Kid) => (await ask(as(payer, kid), 'GET', '/v1/me/referral-link')).body.friends.map((row: any) => [row.text, row.on]);
const taken = (payer: Payer) => w.charges.filter(one => one.profile === payer.profile).map(one => [one.at, one.cents]);
const env = { ...ENV, EMAIL_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live', EMAIL_FROM_LVLUP: 'desk@example.test' } as any;
/** Sends what is due, and says who got what. `broken`: this address fails. */
async function emails(broken = '') {
  const sent: Array<{ to: string; subject: string; text: string }> = [];
  const count = await sendEarnedEmails(w.pool as any, { env, now: () => new Date(), emailSender: async (message: any) => {
    if (message.to === broken) throw new Error('mailbox away');
    sent.push({ to: message.to, subject: message.subject, text: String(message.text) });
    return { providerMessageId: `m${sent.length}` };
  } } as any);
  return { count: count.earnedEmails, sent };
}

test('a free payment on a shared bill is the whole bill: neither parent is charged, and the next one is shared again', async () => {
  const from = await newSplit({ dueOn: '2027-02-15', cents: 20900, percent: 60 });
  const to = await newKid();
  assert.equal((await link(from, to))?.status, 'waiting');
  await mornings('2027-02-01', '2027-02-02');
  assert.deepEqual([await status(to), await free()], [['placed', null], [['2027-02-15', 20900, 'placed']]]);
  await mornings('2027-02-03', '2027-02-16');
  assert.deepEqual([taken(from.pat), taken(from.lee), await sharesOf(w, from, '2027-02-15')], [[], [], []], 'nobody pays anything');
  assert.deepEqual([await status(to), await free(), await w.nextBill(from)], [['used', null], [['2027-02-15', 20900, 'used']], '2027-03-15']);
  await morning('2027-03-15');
  assert.deepEqual([taken(from.pat), taken(from.lee)], [[['2027-03-15', 12540]], [['2027-03-15', 8360]]]);
});

test('one month off a bill for a year comes off before the bill is shared', async () => {
  const from = await newSplit({ dueOn: '2027-02-15', cadence: 'yearly', cents: 240000 });
  const to = await newKid();
  await link(from, to);
  await mornings('2027-02-01', '2027-02-02');
  assert.deepEqual(await free(), [['2027-02-15', 20000, 'placed']]);
  assert.deepEqual([await texts(from.pat, from), await texts(from.lee, from)], [[['Part of your tuition on February 15 is free', '2027-02-15']], [['Part of your tuition on February 15 is free', '2027-02-15']]]);
  await mornings('2027-02-03', '2027-02-16');
  assert.deepEqual([taken(from.pat), taken(from.lee), await free()], [[['2027-02-15', 110000]], [['2027-02-15', 110000]], [['2027-02-15', 20000, 'used']]]);
});

test('a new family where two parents pay: half of the first bill earns nothing, and both halves do', async () => {
  const from = await newKid({ dueOn: '2027-02-15', started: '2026-01-01', cents: 20000 });
  const to = await newSplit({ dueOn: '2027-02-01', started: '2027-02-01', cents: 18000, startOn: '2027-01-15' });
  assert.equal((await link(from, to))?.status, 'waiting');
  w.answers.set(to.lee.profile, ['decline']);
  await mornings('2027-02-01', '2027-02-03');
  assert.deepEqual((await sharesOf(w, to, '2027-02-01')).map(row => row.status), ['paid', 'declined']);
  assert.deepEqual([await status(to), await free()], [['waiting', null], []]);
  for (let day = 4; day < 14 && (await sharesOf(w, to, '2027-02-01')).some(row => row.status !== 'paid'); day += 1) await morning(`2027-02-${String(day).padStart(2, '0')}`);
  assert.deepEqual((await sharesOf(w, to, '2027-02-01')).map(row => row.status), ['paid', 'paid']);
  await morning(new Date(Date.parse(w.today()) + 86400000).toISOString().slice(0, 10));
  assert.deepEqual([(await status(to))[0], (await free()).length], ['placed', 1]);
});

test('each parent sees the free payment, and nothing on any page says what the other one pays', async () => {
  const from = await newSplit({ dueOn: '2027-02-15', cents: 20900, percent: 61 });
  await w.pool.query(`update guardians set last_name = 'Quillfeather' where id = $1`, [from.pat.id]);
  await w.pool.query(`update guardians set last_name = 'Thistlewood' where id = $1`, [from.lee.id]);
  const to = await newKid({ name: 'Zelda' });
  await link(from, to);
  await mornings('2027-02-01', '2027-02-02');
  for (const payer of [from.pat, from.lee]) assert.deepEqual(await texts(payer, from), [['Your tuition on February 15 is free', '2027-02-15']]);
  const [mine, theirs] = [await ask(as(from.pat, from), 'POST', '/v1/me/referral-link', {}), await ask(as(from.lee, from), 'GET', '/v1/me/referral-link')];
  assert.deepEqual([mine.status, theirs.body.link], [200, mine.body.link], 'the family has one link');
  const looked = async () => {
    for (const [payer, other, last] of [[from.pat, from.lee, 'Thistlewood'], [from.lee, from.pat, 'Quillfeather']] as const) {
      for (const path of everyPath(from.member).filter(path => /^\/v1\/(me|members|public\/referral)/.test(path)).concat(`/v1/tuition-credits?familyId=${from.family}`, `/v1/me/billing`, `/v1/me/payment-methods`)) {
        const res = await ask(as(payer, from), 'GET', path);
        if (res.status !== 200) continue;
        const text = JSON.stringify(res.body);
        for (const word of [last, other.email, other.profile, 'Zelda', '"creditCents":20900', 'free payment","amountCents":20900']) assert.ok(!text.includes(word), `${path} tells ${payer.email} ${word}`);
      }
    }
  };
  await looked();
  await mornings('2027-02-03', '2027-02-16');
  await looked();
  for (const payer of [from.pat, from.lee]) assert.deepEqual((await texts(payer, from)).map((row: any) => row[0]), ['Used on February 15']);
});

test('each parent gets an email of their own about a free payment, without the other parent and without an amount', async () => {
  const from = await newSplit({ dueOn: '2027-02-15', cadence: 'yearly', cents: 240000 });
  await link(from, await newKid());
  await mornings('2027-02-01', '2027-02-02');
  const first = await emails(from.lee.email);
  assert.deepEqual([first.count, first.sent.map(one => one.to)], [1, [from.pat.email]]);
  const second = await emails();
  assert.deepEqual([second.count, second.sent.map(one => one.to)], [1, [from.lee.email]], 'only the one that did not go out');
  assert.deepEqual((await emails()).sent, []);
  const [pat, lee] = [first.sent[0], second.sent[0]];
  for (const [mine, other] of [[pat, from.lee], [lee, from.pat]] as const) {
    const all = `${mine.subject} ${mine.text}`;
    assert.match(all, /Part of your tuition on February 15 is free/);
    assert.ok(!all.includes(other.email) && !/\$|200|2,?400/.test(all), all);
  }
  assert.ok(lee.text.startsWith('Hi Lee,') && !pat.text.includes('Lee'), pat.text);
  // The split is over. Whoever pays now was told already.
  await w.pool.query(`update payment_splits set ends_on = '2027-01-31', after_end = 'one_family_bill' where family_id = $1`, [from.family]);
  assert.deepEqual((await emails()).sent, []);
});

test('the parent who pays nothing of the free bill is not told its day, and gets no email about it', async () => {
  const from = await newSplit({ dueOn: '2027-02-15', cents: 20900, otherBills: 1 });
  // The brother's tuition is all Pat's, and it comes first.
  await w.kid({ family: from.family, name: 'Robin', card: false, dueOn: '2027-02-10', cents: 15000 });
  await link(from, await newKid());
  await mornings('2027-02-01', '2027-02-02');
  assert.deepEqual(await free(), [['2027-02-10', 15000, 'placed']], 'the bill that comes first');
  assert.deepEqual(await texts(from.pat, from), [['Your tuition on February 10 is free', '2027-02-10']]);
  const [[text, day]] = await texts(from.lee, from);
  assert.equal(text, 'Your family earned a free payment');
  assert.notEqual(day, '2027-02-10');
  assert.deepEqual((await emails()).sent.map(one => one.to), [from.pat.email]);
});

test('a sign-in that a parent gave to somebody else has no referral card, and no link is made with it', async () => {
  await w.pool.query(`update crm_feature_flags set enabled = true where key = 'family_logins'`);
  const kid = await newKid({ dueOn: '2027-02-15', started: '2026-01-01' });
  const contact = (await w.one(`insert into member_contacts (family_id, kind, first_name, last_name, email, added_by) values ($1, 'other', 'Gran', 'Sample', 'gran@example.test', 'family') returning id`, [kid.family])).id;
  await w.pool.query(`insert into family_logins (contact_id, family_id, email, can_sign_in, added_by, added_by_kind) values ($1, $2, 'gran@example.test', true, 'pat@example.test', 'family')`, [contact, kid.family]);
  const gran = as({ email: 'gran@example.test' }, kid);
  // They hear that it is not for them, so the website shows no card, where "not_found" keeps the card from before.
  for (const method of ['GET', 'POST']) { const said = await ask(gran, method, '/v1/me/referral-link', {}); assert.deepEqual([said.status, said.body.error.code], [404, 'parents_only']); }
  assert.equal((await w.rows('select 1 from referral_codes')).length, 0);
  const { email } = await w.one(`select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1`, [kid.family]);
  assert.equal((await ask(as({ email }, kid), 'GET', '/v1/me/referral-link')).status, 200);
  await turnReferrals(w.pool as any, OWNER, false);
  assert.equal((await ask(gran, 'GET', '/v1/me/referral-link')).body.error.code, 'not_found', 'switched off it is for nobody');
});

test('a parent who pays a part and opens a second account with the same card is asked about first', async () => {
  const from = await newSplit({ dueOn: '2027-02-15', cents: 20900 });
  const to = await newKid();
  // Saved again, so the card network gave it other numbers. The type, the last 4, and the date are the same.
  await w.pool.query(`update payment_profiles set brand = 'Visa', last4 = $2, exp_month = 12, exp_year = 2099 where family_id = $1`, [to.family, from.lee.profile.slice(-4)]);
  assert.equal((await link(from, to))?.status, 'waiting');
  await mornings('2027-02-01', '2027-02-02');
  assert.deepEqual([await status(to), await free()], [['check', 'same_card'], []]);
});

test('with no split and the switch off, nothing here changes a charge', async () => {
  const [kid, pair] = [await newKid({ dueOn: '2027-02-15', started: '2026-01-01', cents: 20000 }), await newKid()];
  await link(kid, pair);
  await turnReferrals(w.pool as any, OWNER, false);
  await splitsOn(w, false);
  await mornings('2027-02-01', '2027-02-15');
  assert.deepEqual(w.charges.map(one => [one.at, one.cents]), [['2027-02-01', 18000], ['2027-02-15', 20000]]);
  assert.deepEqual((await emails()).sent, []);
});
