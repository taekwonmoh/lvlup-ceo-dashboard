/**
 * Go Ninja After School next to the other rules about who pays: a card saved at LVLUP, two parents who
 * pay separately, and the free tuition payment of a referral. Invented people, a pretend database, and
 * a pretend card company.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { planBillingRun } from '../src/billing-plan.ts';
import { linkReferral, runFamilyReferrals, turnReferrals } from '../src/family-referrals.ts';
import { withTx } from '../src/query.ts';
import { mintReferralCode } from '../src/referral-bonus.ts';
import { addBody, clear, code, front, joinBody, line, openSchool, owner, riley, robin, site, staff, student, w } from './after-school-world.ts';
import { ENV } from './billing-world.ts';
import { agreeWhole, sharesOf, splitKid } from './split-world.ts';

before(() => openSchool('crm_split_after_school'));
after(() => w.pool.end());

const ruleOn = (on = true) => w.pool.query('update recurring_billing_config set goninja_uses_lvlup_card = $1', [on]);
const ask = async (over: Record<string, unknown> = {}) => (await staff(front, 'POST', 'after-school/quote', { child: riley, parent: robin, startsOn: '2027-01-13', ...over })).body;
const add = (over: Record<string, unknown> = {}) => staff(front, 'POST', 'after-school/students', addBody(over));
const parent = (family: string, email = robin.email) => w.pool.query(`update guardians set email = $2, first_name = 'Robin', last_name = 'Alder' where id = (select guardian_id from guardian_families where family_id = $1 and role = 'payer')`, [family, email]);
const sent = () => w.charges.map(one => [one.merchant, one.profile, one.cents]);
const run = async (day: string) => { w.charges.length = 0; await w.at(day).run(); return sent(); };
const lvlupFamily = async () => {
  const one = await w.kid({ location: 'waunakee', name: 'Kai', planName: 'Taekwondo', cents: 15000, dueOn: '2027-03-01' });
  await parent(one.family);
  return one;
};

test('a family with a card only at LVLUP: with the rule on it pays After School and the page says so, with the rule off nothing does', async () => {
  await clear(0);
  const at = await lvlupFamily();
  await w.startOn('goninjaW', '2026-12-29');
  await ruleOn(false);
  assert.deepEqual((await ask()).card, { onFile: false, words: 'No card yet. Add one before the first payment.' });
  await ruleOn();
  const { card } = await ask();
  assert.equal(card.onFile, true);
  assert.match(card.words, /^Visa ending \d{4}, saved at LVLUP Waunakee pays\.$/);
  assert.equal((await add()).status, 201);
  // The week with the $100 signup fee and the card fee, once, on the LVLUP account.
  assert.deepEqual(await run('2027-01-19'), [['waunakee', at.profile, 22900 + Math.round(22900 * 0.029)]]);
  assert.deepEqual(await run('2027-01-20'), []);
});

test('that family signs up on the website with a new card: the new one pays every Go Ninja bill, and staff read it before they finish', async () => {
  await clear(0);
  const at = await lvlupFamily();
  await w.pool.query(`update members set last_name = 'Alder' where id = $1`, [at.member]);
  const milo = await student({ first: 'Milo', last: 'Alder', family: at.family, card: false });
  await w.startOn('goninjaW', '2026-12-29');
  await ruleOn();
  assert.deepEqual((await run('2027-01-12')).map(row => row.slice(0, 2)), [['waunakee', at.profile]]);
  // The brother makes it $119.
  assert.equal((await site('POST', 'join', joinBody())).status, 200);
  const [row] = await line(), quote = await ask({ requestId: row.id });
  assert.match(quote.card.words, /^Visa ending 1111, saved by the family online, pays\. From then on it also pays for Milo \(After School, \$129 a week\), and no longer Visa ending \d{4}, saved at LVLUP Waunakee\.$/);
  const done = await add({ requestId: row.id, weeklyCents: quote.weeklyCents, cardWords: quote.card.words });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  const charges = await run('2027-01-19');
  assert.deepEqual([...new Set(charges.map(one => one[0]))], ['goninja_waunakee']);
  assert.equal(charges.length, 2);
  assert.ok(charges.every(one => String(one[1]).startsWith('93')));
  // Their LVLUP card still pays LVLUP.
  assert.deepEqual((await run('2027-03-01')).filter(one => one[0] === 'waunakee').map(one => one[1]), [at.profile]);
  assert.ok(milo);
});

test('two parents who pay separately: a new After School bill is charged to nobody until one of them agreed, and the page says where to look', async () => {
  await clear(0);
  await ruleOn();
  const kid = await splitKid(w, { cents: 20900, dueOn: '2027-03-15', otherBills: 1 });
  await parent(kid.family);
  await w.startOn('goninjaW', '2026-12-29');
  const { card } = await ask();
  assert.deepEqual([card.onFile, /Two parents pay separately in this family\. Look at Split payments/.test(card.words)], [false, true]);
  const done = await add();
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.deepEqual(await run('2027-01-19'), []);
  const lines = (await planBillingRun(w.pool as any, { on: '2027-01-19', locationIds: ['goninjaW'], env: ENV as any })).lines;
  assert.ok(lines.length && lines.every(one => one.action !== 'charge'));
});

test('one of them signs up on the website: the card is only theirs, the other parent never pays with it, and a stranger’s card is not kept', async () => {
  await clear(0);
  const kid = await splitKid(w, { cents: 20900, dueOn: '2027-03-15', otherBills: 2 });
  await parent(kid.family);
  await w.startOn('goninjaW', '2026-12-29');
  await site('POST', 'join', joinBody());
  const [row] = await line(), quote = await ask({ requestId: row.id });
  assert.match(quote.card.words, /The card from the website \(Visa ending 1111\) is saved as the own card of the parent who signed up\.$/);
  const done = await add({ requestId: row.id, cardWords: quote.card.words });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  const saved = await w.one(`select pp.family_id, o.guardian_id::text as who from payment_profiles pp join payer_payment_methods o on o.payment_profile_id = pp.id where pp.location_id = 'goninja_waunakee'`);
  assert.deepEqual(saved, { family_id: null, who: kid.pat.id });
  // Lee pays the family's other bills, and has not agreed to this one. Pat's card is not used for it.
  assert.deepEqual(await run('2027-01-19'), []);

  // Somebody who is not one of the two, and staff said which family it is.
  await site('POST', 'join', joinBody({ child: { ...riley, first: 'Rowan', birthDate: '2019-02-02' }, parent: { name: 'Gran Alder', email: 'gran@example.test', phone: '608-555-0166' } }));
  const theirs = (await line()).find(one => one.state === 'joined');
  await w.pool.query(`insert into members (family_id, location_id, first_name, last_name, birth_date, status) values ($1, 'goninjaW', 'Rowan', 'Alder', '2019-02-02', 'inactive')`, [kid.family]);
  const rowan = (await w.one(`select id::text as id from members where first_name = 'Rowan'`)).id;
  const asked = await ask({ requestId: theirs.id, memberId: rowan });
  assert.match(asked.card.words, /is not saved, because the sign-up is not from one of the two\.$/);
  const second = await add({ requestId: theirs.id, memberId: rowan, weeklyCents: asked.weeklyCents, cardWords: asked.card.words });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.equal((await w.rows(`select 1 from payment_profiles where location_id = 'goninja_waunakee'`)).length, 1);
});

test('a weekly After School bill two parents share: each pays their own part once a week, and never the other one’s', async () => {
  await clear(0);
  await ruleOn();
  const kid = await splitKid(w, { location: 'goninjaW', cents: 12900, cadence: 'weekly', dueOn: '2027-01-12', startOn: '2027-01-12', planName: 'GoNinja After School Program 2026-2027 Fees' });
  await w.pool.query(`update imported_billing_schedules set merchant_location_id = 'goninja_waunakee' where id = $1`, [kid.schedule]);
  await w.pool.query(`update payment_profiles set location_id = 'goninja_waunakee' where family_id is null`);
  // They agreed to their part with the fee.
  await w.pool.query(`update split_agreements set terms = jsonb_set(jsonb_set(terms, '{0,cardCents}', '20000'), '{0,bankCents}', '20000')`);
  await w.startOn('goninjaW', '2026-12-29');
  const fee = Math.round(6450 * 0.029);
  for (const day of ['2027-01-12', '2027-01-19']) {
    assert.deepEqual((await run(day)).sort(), [['goninja_waunakee', kid.pat.profile, 6450 + fee], ['goninja_waunakee', kid.lee.profile, 6450 + fee]].sort());
    assert.deepEqual((await sharesOf(w, kid, day)).map(one => one.status), ['paid', 'paid']);
  }
  assert.deepEqual(await run('2027-01-20'), []);
});

test('the parent who pays the other bills agreed to After School: only that parent pays it', async () => {
  await clear(0);
  const kid = await splitKid(w, { cents: 20900, dueOn: '2027-03-15', otherBills: 1 });
  const small = await student({ family: kid.family, card: false });
  await agreeWhole(w, kid, kid.pat, small, 12900);
  await w.pool.query(`update split_agreements set terms = (select jsonb_agg(case when x->>'whole' = 'true' then x || '{"cadence":"weekly","cardCents":14000}' else x end) from jsonb_array_elements(terms) x)`);
  await w.pool.query(`update payment_profiles set location_id = 'goninja_waunakee' where payment_profile_id = $1`, [kid.pat.profile]);
  await w.startOn('goninjaW', '2026-12-29');
  assert.deepEqual(await run('2027-01-12'), [['goninja_waunakee', kid.pat.profile, 12900 + Math.round(12900 * 0.029)]]);
});

test('a referral is about LVLUP: After School neither earns a free payment nor gets one', async () => {
  await clear(0);
  await w.pool.query('truncate family_referral_changes, referrals, referral_codes, leads cascade');
  await w.pool.query(`update payment_controls set check_returns = true`);
  await turnReferrals(w.pool as any, owner, true, new Date('2026-12-01T18:00:00Z'));
  // The family who sent somebody has both. The new family has After School only.
  const from = await w.kid({ location: 'waunakee', cents: 15000, dueOn: '2027-02-15' });
  const both = await student({ family: from.family, card: false });
  await w.card(from.family, 'goninja_waunakee', '87700001');
  const to = await student({ first: 'New', last: 'Family' });
  const { code: link } = (await mintReferralCode(w.pool as any, { familyId: from.family, memberId: null, locationId: 'waunakee' })).code;
  await withTx(w.pool as any, client => linkReferral(client, { familyId: to.family, memberId: to.member, locationId: 'waunakee', by: 'website', code: link })).catch(() => null);
  await w.startOn('goninjaW', '2026-12-29');
  for (const day of ['2027-01-12', '2027-01-13', '2027-01-19']) {
    w.at(day);
    await runFamilyReferrals(w.pool as any, { now: w.deps().now });
    assert.equal((await run(day)).length, day === '2027-01-13' ? 0 : 2, day);
  }
  assert.equal((await w.rows(`select 1 from family_referral_payments`)).length, 0);
  assert.equal((await w.rows(`select 1 from scheduled_payment_overrides where membership_id = $1`, [both.membership])).length, 0);
});
