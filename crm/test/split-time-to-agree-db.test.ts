/**
 * Two parents get a week to agree to the first split bill. Pat and Lee are invented: $209.00 a
 * month, half each, the first bill is January 1, 2027, and they have until January 8. Lee is only
 * a second email on Pat's record when staff begin. A real local database, no network.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { after, before, beforeEach, mock } from 'node:test';
import { billsWaiting } from '../src/billing-waiting.ts';
import { listFailedPayments } from '../src/failed-payments.ts';
import { getRegistrationEligibility } from '../src/registration-eligibility.ts';
import { currentBalance } from '../src/member-billing.ts';
import { handlePublicSplitSetup } from '../src/split-setup.ts';
import { makeWorld, type Kid, type World } from './billing-world.ts';
import { env, OWNER, parent, splitCalls } from './split-calls.ts';
import { payerCard, paymentsOf, sharesOf, splitsOn, type Payer } from './split-world.ts';

let w: World;
let c: ReturnType<typeof splitCalls>;
before(async () => { w = await makeWorld('crm_split_time_to_agree_test'); c = splitCalls(w); await splitsOn(w); });
after(async () => { mock.timers.reset(); await w.pool.end(); });
beforeEach(async () => { await c.december(); await w.pool.query(`update recurring_billing_config set decline_notices = true`); day('2026-12-28'); });

/** A few readers ask the real clock what day it is. */
function day(on: string, hour = 18) {
  w.at(on);
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: new Date(`${on}T${hour}:00:00Z`) });
}
/** Every email the morning run would send to a family. */
const told: any[] = [];
const MAIL = { PAYMENT_RECEIPTS_ENABLED: '1', EMAIL_DELIVERY_ENABLED: '1', PAYMENT_DECLINE_NOTICES_ENABLED: '1', OUTBOUND_MODE: 'live', RESEND_FROM_LVLUP: 'LVLUP <desk@example.test>', CRM_PUBLIC_BASE_URL: 'https://example.test' };
const followUp = { env: MAIL, emailSender: async (row: any) => { told.push(row); return { id: 'x' }; } } as any;
const run = async (on: string) => { day(on, 12); return w.run({}, { followUp }); };
/** The morning runs from one day to another, one a day. */
const mornings = async (from: number, to: number) => { for (let d = from; d <= to; d += 1) await run(`2027-01-${String(d).padStart(2, '0')}`); };

/** What staff do on December 28: Lee's email becomes a person, the card on file is Pat's, half each, until January 8. */
async function save(over: Record<string, unknown> = {}, kidOver: Parameters<World['kid']>[0] = {}): Promise<{ kid: Kid; split: string; pat: Payer; lee: Payer; preview: any }> {
  const kid = await w.kid({ cents: 20900, name: 'Ana', ...kidOver });
  const pat = await w.one(`select g.id::text as id, g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1`, [kid.family]) as Payer;
  await w.pool.query(`update guardians set secondary_email = $2 where id = $1`, [pat.id, `lee.${kid.member.slice(0, 8)}@example.test`]);
  const lee = await c.staff('POST', 'splits/payer', { memberId: kid.member, fromGuardianId: pat.id, firstName: 'Lee', lastName: 'Example' }) as any;
  const card = (await w.one(`select id::text as id from payment_profiles where family_id = $1`, [kid.family])).id;
  const { preview, split } = await c.save({
    memberId: kid.member, payers: [{ guardianId: pat.id }, { guardianId: lee.guardianId }], share: { kind: 'percent', firstPercent: 50 },
    owners: [{ profileId: card, guardianId: pat.id }], chargeBy: '2027-01-08', ...over,
  });
  return { kid, split: split.id, pat, lee: { id: lee.guardianId, email: lee.email, profile: '' }, preview };
}

/** Both emails go out, and this gives each parent's link. */
async function emailBoth(split: string): Promise<[string, string]> {
  c.sent.length = 0;
  assert.deepEqual((await c.send(split, [1, 2])).map(row => row.sent), [true, true]);
  return c.sent.map(mail => c.tokenIn(mail.text)) as [string, string];
}
/** A parent opens the link, adds a card, and agrees. */
async function add(token: string) {
  const page = await c.link('open', token);
  assert.equal(page.state, 'open', page.message);
  return { page, done: await c.link('complete', token, { agree: true, agreeKey: page.agreeKey, methodType: 'card', opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'x'.repeat(40) } }) };
}
const shares = async (kid: Kid, on = '2027-01-01') => (await sharesOf(w, kid, on)).map(row => [row.status, row.paid_cents, row.needs_staff]);
const booking = (kid: Kid, actor: any = OWNER) => getRegistrationEligibility(w.pool as any, kid.member, { locationId: 'waunakee', requirePaymentMethod: true, blockPastDue: true, asOf: w.today(), actor });
const fixes = async () => (await billsWaiting(w.pool as any, env, ['waunakee'], w.today())).shares || [];
/** The staff page of the family. */
const page = (kid: Kid) => c.staff('GET', `splits?memberId=${kid.member}`);

test('the two emails say by when, what the first payment is for, and name nobody else', async () => {
  const { kid, split, preview } = await save();
  assert.deepEqual(preview.bills[0].shares.map((row: any) => row.text), [1, 2].map(slot => {
    const who = slot === 1 ? 'Pat' : 'Lee';
    return `${who} has until January 8, 2027 to add a card or bank account and agree. ${who}'s $104.50 is then charged the next morning, but not before January 1, 2027. Nobody else is charged for it.`;
  }));
  const [pat, lee] = await c.emails(split);
  for (const [mail, me, other] of [[pat, 'Pat', 'Lee'], [lee, 'Lee', 'Pat']]) {
    assert.match(mail.text, /Please add your card or bank account by January 8\. Your first payment of \$104\.50 is for January and is taken the morning after you add it, but not before January 1\. After that it is taken on the 1st of each month\. You will be charged only for your own share\./);
    assert.match(mail.text, /Ana's tuition is \$209\.00 each month\. It is set up as two payments, and your share is 50%, \$104\.50 each month\./);
    assert.match(mail.text, new RegExp(`^Hi ${me},`));
    assert.doesNotMatch(mail.subject + mail.text + mail.html, new RegExp(other));
    assert.doesNotMatch(mail.text, /first charge is on|front desk|not paid/);
  }
  assert.ok(!pat.text.includes(lee.to) && !lee.text.includes(pat.to));
  const [token] = await emailBoth(split);
  const seen = await c.link('open', token);
  assert.equal(seen.firstWords, 'Please do this by January 8. Your first payment of $104.50 is for January and is taken the morning after you add it, but not before January 1. After that it is taken on the 1st of each month.');
  assert.match(seen.agreeText, /starting with the bill of January 1, 2027\. The payment for the bill of January 1, 2027 is taken the morning after I agree, but not before that day\./);
  assert.doesNotMatch(JSON.stringify(seen), /Lee|209/);
  // The student can book from the first day, also without any saved card.
  await w.pool.query(`delete from payer_payment_methods`);
  await w.pool.query(`delete from payment_profiles where family_id = $1`, [kid.family]);
  assert.equal((await booking(kid)).allowed, true);
});

for (const [agreedOn, chargedOn] of [['2026-12-30', '2027-01-01'], ['2027-01-01', '2027-01-02'], ['2027-01-03', '2027-01-04'], ['2027-01-06', '2027-01-07'], ['2027-01-07', '2027-01-08'], ['2027-01-08', '2027-01-09']]) {
  test(`a parent who agrees on ${agreedOn} pays their own half on ${chargedOn}, once, and both pay on February 1`, async () => {
    const { kid, split, pat, lee } = await save();
    const [patLink, leeLink] = await emailBoth(split);
    c.sent.length = 0;
    told.length = 0;
    // Pat agrees at once. Lee takes until the day of this test.
    day('2026-12-29');
    await add(patLink);
    const patCard = (await w.one(`select pp.payment_profile_id as id from payer_payment_methods o join payment_profiles pp on pp.id = o.payment_profile_id where o.guardian_id = $1 and o.is_default`, [pat.id])).id;
    let leeCard = '';
    for (const on of ['2026-12-29', '2026-12-30', '2026-12-31', ...Array.from({ length: 14 }, (_, n) => `2027-01-${String(n + 1).padStart(2, '0')}`)]) {
      const morning = await run(on);
      assert.ok(!morning.lines.some((line: any) => line.status === 'decision'), `nobody has to decide on ${on}`);
      day(on);
      if (on >= '2027-01-01') {
        const wants = on >= chargedOn ? [['paid', 10450, false], ['paid', 10450, false]] : [['paid', 10450, false], ['due', 0, false]];
        assert.deepEqual(await shares(kid), wants, on);
      }
      assert.deepEqual(await fixes(), [], `Payments to fix on ${on}`);
      for (const actor of [null, OWNER, parent(pat, kid), parent(lee, kid)]) assert.equal((await booking(kid, actor)).allowed, true, `books on ${on}`);
      for (const payer of [pat, lee]) assert.equal((await currentBalance(w.pool as any, { actor: parent(payer, kid) } as any)).outstandingCents, 0);
      if (on !== agreedOn) continue;
      const { page: seen, done } = await add(leeLink);
      const first = Number(chargedOn.slice(8));
      assert.equal(done.state, 'done');
      assert.equal(done.message, 'You are all set. Thank you.');
      assert.deepEqual(done.unpaid, []);
      assert.equal(done.firstWords, `Your first payment of $104.50 is for January and is taken on January ${first}. After that it is taken on the 1st of each month.`);
      assert.equal(seen.firstWords.includes('but not before January 1'), on < '2027-01-01');
      leeCard = (await w.one(`select pp.payment_profile_id as id from payer_payment_methods o join payment_profiles pp on pp.id = o.payment_profile_id where o.guardian_id = $1`, [lee.id])).id;
      // Staff, and Lee in the portal, see the same day.
      const staff = await page(kid);
      assert.equal(staff.splits[0].payers[1].nextCharge.on, chargedOn);
      if (on >= '2027-01-01') assert.equal(staff.unpaid[0].reasonText, 'Ready. It is charged with the next morning run.');
      const mine = await c.portal(lee, kid);
      assert.equal(mine.shares[0].nextOn, chargedOn);
      assert.equal(mine.shares[0].nextOnKnown, true);
      if (on >= '2027-01-01') assert.match(mine.open[0].message, /You agreed, so this is charged with the next morning run/);
    }
    assert.deepEqual(w.charges.map(charge => [charge.profile, charge.cents, charge.at]).sort(), [[patCard, 10450, '2027-01-01'], [leeCard, 10450, chargedOn]].sort());
    // The card that was on file is never used for the whole bill, or for anything.
    assert.ok(!w.charges.some(charge => charge.profile === kid.profile));
    assert.deepEqual((await paymentsOf(w, kid)).map(row => [row.payer_guardian_id, row.amount_cents, row.paid_on]).sort(), [[pat.id, 10450, '2027-01-01'], [lee.id, 10450, chargedOn]].sort());
    w.charges.length = 0;
    await run('2027-02-01');
    assert.deepEqual(w.charges.map(charge => [charge.profile, charge.cents, charge.at]).sort(), [[patCard, 10450, '2027-02-01'], [leeCard, 10450, '2027-02-01']].sort());
    assert.deepEqual([...told, ...c.sent], [], 'no email about a failed payment');
  });
}

test('while nobody has agreed, nothing is charged, nobody is blocked or emailed, and staff see the day', async () => {
  const { kid, split, lee } = await save();
  await emailBoth(split);
  c.sent.length = 0;
  told.length = 0;
  for (const on of ['2026-12-31', '2027-01-01', '2027-01-04', '2027-01-08']) {
    await run(on);
    day(on);
    assert.deepEqual(w.charges, []);
    assert.equal((await booking(kid)).allowed, true);
    assert.deepEqual(await fixes(), []);
    assert.equal((await listFailedPayments(w.pool as any, env, ['waunakee'], new Date())).payments.length, 0);
  }
  const seen = await page(kid);
  assert.equal(seen.splits[0].chargeBy, '2027-01-08');
  assert.deepEqual(seen.unpaid.map((row: any) => [row.payerName, row.leftCents, row.agreeBy, row.needsStaff]), [['Pat Sample', 10450, '2027-01-08', false], ['Lee Example', 10450, '2027-01-08', false]]);
  assert.match(seen.unpaid[0].reasonText, /still has time/);
  assert.match((await c.portal(lee, kid)).open[0].message, /You still have time/);
  assert.deepEqual([...told, ...c.sent], []);
  assert.equal((await w.one(`select count(*)::int as n from billing_staff_tasks where status = 'open'`)).n, 0);

  // January 9: the time is over. Now it is late like any other share, a person decides, and only February is agreed to.
  await run('2027-01-09');
  day('2027-01-09');
  assert.deepEqual(w.charges, []);
  assert.deepEqual(await shares(kid), [['due', 0, true], ['due', 0, true]]);
  assert.equal((await fixes()).length, 2);
  assert.equal((await booking(kid)).allowed, false);
  const [mail] = await c.emails(split);
  assert.match(mail.text, /Your first charge is on February 1, 2027\./);
  assert.match(mail.text, /Your January 1, 2027 share of \$104\.50 for Ana is not paid yet\. Please pay it at the front desk\./);
  await c.agreed(kid, split, 2);
  await payerCard(w, kid.family, lee);
  await run('2027-01-10');
  assert.deepEqual(w.charges, [], 'one who agrees after that day is not charged for January by itself');
  await run('2027-02-01');
  assert.deepEqual(c.charged(), [[lee.profile, 10450]], 'February is their own half');
});

test('the first parent can agree to the card on file, in the portal or in person, and it pays only their half', async () => {
  const { kid, split, pat, lee } = await save();
  await run('2027-01-01');
  day('2027-01-03');
  const mine = (await c.portal(pat, kid)).shares[0];
  assert.equal(mine.state, 'needs_agreement');
  assert.doesNotMatch(JSON.stringify(await c.portal(pat, kid)), /Lee/);
  await c.portal(pat, kid, { id: mine.id, agreeKey: mine.agreeKey, agree: true });
  assert.equal((await c.portal(pat, kid)).shares[0].nextOn, '2027-01-04');
  await run('2027-01-04');
  day('2027-01-05');
  // Lee tells the front desk, and gives a card there.
  await payerCard(w, kid.family, lee);
  await c.agreed(kid, split, 2);
  await mornings(5, 12);
  assert.deepEqual(w.charges.map(charge => [charge.profile, charge.cents, charge.at]), [[kid.profile, 10450, '2027-01-04'], [lee.profile, 10450, '2027-01-05']]);
});

test('a page that stays open over the bill date still saves, and one that stays open past the last day asks to load again', async () => {
  const { kid, split } = await save();
  const [patLink, leeLink] = await emailBoth(split);
  const complete = (token: string, agreeKey: string) => c.link('complete', token, { agree: true, agreeKey, methodType: 'card', opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'x'.repeat(40) } });
  day('2026-12-31');
  const [one, two] = [(await c.link('open', patLink)).agreeKey, (await c.link('open', leeLink)).agreeKey];
  await run('2027-01-01');
  day('2027-01-02');
  assert.equal((await complete(patLink, one)).state, 'done');
  await mornings(3, 9);
  day('2027-01-09');
  await assert.rejects(complete(leeLink, two), { code: 'terms_changed' });
  assert.deepEqual(await shares(kid), [['paid', 10450, false], ['due', 0, true]]);
});

test('a split that is changed in that week has no more time: staff see what is left of January at once', async () => {
  const { kid, split, pat, lee } = await save();
  await emailBoth(split);
  await run('2027-01-01');
  day('2027-01-03');
  const { split: next } = await c.save({ memberId: kid.member, payers: [{ guardianId: pat.id }, { guardianId: lee.id }], share: { kind: 'percent', firstPercent: 60 }, replacesId: split });
  assert.equal((await fixes()).length, 2);
  const [, mail] = await c.emails(next.id);
  assert.match(mail.text, /Your first charge is on February 1, 2027\..*\n\nYour January 1, 2027 share of \$104\.50 for Ana is not paid yet\./);
  await run('2027-01-04');
  assert.deepEqual(await shares(kid), [['due', 0, true], ['due', 0, true]]);
  assert.deepEqual(w.charges, []);
});

test('a school whose first billing day is January 1 can agree before it, and is charged that morning', async () => {
  await w.startOn('waunakee', '2027-01-01');
  const { kid, split, preview } = await save();
  assert.match(preview.bills[0].shares[0].text, /has until January 8, 2027/);
  assert.deepEqual(preview.notes, []);
  const [mail] = await c.emails(split);
  assert.match(mail.text, /by January 8\. Your first payment of \$104\.50 is for January/);
  const [patLink, leeLink] = await emailBoth(split);
  assert.match((await add(patLink)).done.firstWords, /is taken on January 1\./);
  await mornings(1, 2);
  day('2027-01-02');
  await add(leeLink);
  await mornings(3, 4);
  assert.deepEqual(w.charges.map(charge => [charge.cents, charge.at]), [[10450, '2027-01-01'], [10450, '2027-01-03']]);
  assert.deepEqual(await shares(kid), [['paid', 10450, false], ['paid', 10450, false]]);
});

test('a missed morning run does not lose the share of a parent who agreed in time', async () => {
  const { kid, split } = await save();
  const [, leeLink] = await emailBoth(split);
  await run('2027-01-01');
  day('2027-01-08');
  await add(leeLink);
  await run('2027-01-11');
  assert.deepEqual(c.charged().map(row => row[1]), [10450]);
  assert.deepEqual(await shares(kid), [['due', 0, true], ['paid', 10450, false]]);
  await mornings(12, 14);
  assert.equal(w.charges.length, 1);
});

test('the owner can also press Charge once a parent agreed, and the morning run does not take it again', async () => {
  const { kid, split } = await save();
  const [patLink] = await emailBoth(split);
  await run('2027-01-01');
  day('2027-01-03');
  await add(patLink);
  const [share] = (await page(kid)).unpaid;
  assert.equal(share.chargeNow.totalCents, 10450);
  await c.staff('POST', `shares/${share.id}/charge`, { expectedCents: 10450 });
  await mornings(4, 10);
  assert.deepEqual(c.charged().map(row => row[1]), [10450]);
});

test('a payment by hand in that week is counted, and only the rest is ever charged', async () => {
  const { kid, split, lee } = await save();
  const [, leeLink] = await emailBoth(split);
  await run('2027-01-01');
  day('2027-01-04');
  await add(leeLink);
  const share = (await page(kid)).unpaid.find((row: any) => row.guardianId === lee.id);
  await c.staff('POST', `shares/${share.id}/record`, { method: 'check', amountCents: 5000, paidOn: '2027-01-04', requestKey: 'by-hand-share-000001' });
  await mornings(5, 9);
  assert.deepEqual(w.charges.map(charge => charge.cents), [5450]);
  assert.deepEqual(await shares(kid), [['due', 0, true], ['paid', 10450, false]]);
});

test('a declined card in that week is a declined card: that parent hears, the other does not, and nobody pays for them', async () => {
  const { kid, split, lee } = await save();
  const [patLink, leeLink] = await emailBoth(split);
  await add(patLink);
  await run('2027-01-01');
  day('2027-01-03');
  await add(leeLink);
  const leeCard = (await w.one(`select pp.payment_profile_id as id from payer_payment_methods o join payment_profiles pp on pp.id = o.payment_profile_id order by o.assigned_at desc limit 1`)).id;
  w.answers.set(leeCard, ['decline']);
  told.length = 0;
  await run('2027-01-04');
  assert.deepEqual(await shares(kid), [['paid', 10450, false], ['declined', 0, false]]);
  assert.deepEqual(told.map(row => String([row.to].flat()[0])), [lee.email]);
  await run('2027-01-07');
  assert.deepEqual(await shares(kid), [['paid', 10450, false], ['paid', 10450, false]]);
  assert.deepEqual(w.charges.map(charge => charge.cents), [10450, 10450, 10450]);
});

test('the website says the same as the email while there is time to agree, and never to pay at the front desk', async () => {
  const { kid, split, pat, lee } = await save();
  const [patLink] = await emailBoth(split);
  const note = async (payer: Payer) => (await c.portal(payer, kid)).shares[0].chargeNote;
  const before = 'Please do this by January 8. Your first payment of $104.50 is for January and is taken the morning after you agree, but not before January 1. After that it is taken on the 1st of each month.';
  for (const on of ['2026-12-28', '2026-12-31']) {
    day(on);
    for (const payer of [pat, lee]) assert.equal(await note(payer), before, on);
  }
  // Pat agreed, so the page says the day instead.
  await add(patLink);
  const [ready] = (await c.portal(pat, kid)).shares;
  assert.deepEqual([ready.state, ready.nextOn, ready.nextOnKnown, ready.chargeNote], ['ready', '2027-01-01', true, null]);
  for (const on of ['2027-01-01', '2027-01-04', '2027-01-08']) {
    await run(on);
    day(on);
    assert.equal(await note(lee), 'Please do this by January 8. Your first payment of $104.50 is for January and is taken the morning after you agree. After that it is taken on the 1st of each month.', on);
    assert.equal(await note(pat), null);
  }
  // A part that came in by check: the rest is not charged by itself, so the front desk is right, in both places.
  const share = (await page(kid)).unpaid.find((row: any) => row.guardianId === lee.id);
  await c.staff('POST', `shares/${share.id}/record`, { method: 'check', amountCents: 5000, paidOn: '2027-01-08', requestKey: 'by-hand-share-000002' });
  assert.equal(await note(lee), null);
  assert.equal((await c.portal(lee, kid)).open[0].message, 'Please pay this at the front desk.');
  await payerCard(w, kid.family, lee);
  await c.agreed(kid, split, 2);
  await run('2027-01-09');
  day('2027-01-09');
  assert.deepEqual([w.charges.length, await note(lee)], [1, null], 'only Pat was charged');
});

test('a hold, a payment the school is checking, and a split without a last day have no such sentence', async () => {
  const plain = await save({ chargeBy: undefined });
  assert.equal((await c.portal(plain.lee, plain.kid)).shares[0].chargeNote, null);
  const { kid, pat, lee } = await save();
  await w.pool.query(`update memberships set status = 'hold' where id = $1`, [kid.membership]);
  assert.deepEqual((({ onHold, chargeNote }) => [onHold, chargeNote])((await c.portal(lee, kid)).shares[0]), [true, null]);
  await w.pool.query(`update memberships set status = 'active' where id = $1`, [kid.membership]);
  // A credit makes this one bill lower. The open bill on the page has that amount, so the sentence has none.
  await w.pool.query(`insert into tuition_credits (location_id, family_id, member_id, amount_cents, remaining_cents, reason) values ('waunakee', $1, $2, 5000, 5000, 'manual_staff')`, [kid.family, kid.member]);
  await run('2027-01-01');
  day('2027-01-01');
  const low = await c.portal(lee, kid);
  assert.deepEqual([low.open[0].dueCents, low.shares[0].chargeNote], [7950, 'Please do this by January 8.']);
  await w.deskPaid(kid.family, '2027-01-01', 20900, { memberId: kid.member, payerGuardianId: pat.id });
  const mine = await c.portal(lee, kid);
  assert.match(mine.open[0].message, /The school is checking this bill/);
  assert.deepEqual([mine.shares[0].checking, mine.shares[0].chargeNote], [true, null]);
});

test('the link works to the end of the day it names, on the clock in Chicago', async () => {
  const { split } = await save();
  // 11:30 at night on December 28 in Chicago.
  mock.timers.setTime(Date.parse('2026-12-29T05:30:00Z'));
  const [mail] = await c.emails(split);
  assert.match(mail.text, /works until January 11, 2027\./);
  const token = c.tokenIn((await c.staff('POST', `splits/${split}/payers/1/link`)).url);
  const at = async (now: string) => {
    const body = (await handlePublicSplitSetup({ parts: ['v1', 'public', 'split-setup', 'open'], body: { token }, pool: w.pool as any, env, clientIp: '10.1.0.1', now: new Date(now) })).body as any;
    return [body.state, body.expiresOn];
  };
  assert.deepEqual(await at('2027-01-11T15:30:00Z'), ['open', '2027-01-11']);
  assert.deepEqual(await at('2027-01-12T05:59:00Z'), ['open', '2027-01-11']);
  assert.deepEqual(await at('2027-01-12T06:00:00Z'), ['ended', undefined]);
});

for (const back of [false, true]) {
  test(`a split whose first bill was moved to an earlier day can be changed or ended${back ? ', also when the bill then goes back' : ''}`, async () => {
    const on = back ? '2027-01-01' : '2026-12-30';
    const move = async (kid: Kid, to: string) => assert.equal((await w.call(w.login(), 'POST', `/v1/admin/billing/schedules/${kid.schedule}/decide`, { action: 'move_to', on: to })).status, 200);
    const dates = (split: string) => w.one(`select start_on::text as starts, ends_on::text as ends from payment_splits where id = $1`, [split]);

    // Changed, with a last day to agree and without one: the new halves are charged once, and never the whole bill.
    for (const chargeBy of [undefined, '2027-01-06']) {
      const { kid, split, pat, lee } = await save();
      await move(kid, '2026-12-30');
      const next = (await c.save({ memberId: kid.member, payers: [{ guardianId: pat.id }, { guardianId: lee.id }], share: { kind: 'percent', firstPercent: 60 }, chargeBy, replacesId: split })).split.id;
      assert.deepEqual(await dates(split), { starts: '2026-12-30', ends: '2026-12-30' });
      assert.deepEqual(await dates(next), { starts: '2026-12-30', ends: null });
      if (back) await move(kid, on);
      await payerCard(w, kid.family, lee);
      for (const slot of [1, 2] as const) await c.agreed(kid, next, slot);
      w.charges.length = 0;
      for (const morning of ['2026-12-30', '2027-01-01', '2027-01-02']) await run(morning);
      assert.deepEqual(w.charges.map(charge => [charge.profile, charge.cents, charge.at]), [[kid.profile, 12540, on], [lee.profile, 8360, on]]);
      await c.december();
      day('2026-12-28');
    }

    // Ended: nothing is billed until staff say who pays, and then it is one whole bill.
    const { kid, split, pat } = await save();
    await move(kid, '2026-12-30');
    assert.equal((await c.staff('POST', `splits/${split}/end`)).endsOn, '2026-12-30');
    assert.deepEqual(await dates(split), { starts: '2026-12-30', ends: '2026-12-30' });
    if (back) await move(kid, on);
    w.charges.length = 0;
    await run('2026-12-30');
    if (back) await run('2027-01-01');
    assert.equal(w.charges.length, 0);
    const card = (await w.one(`select id::text as id from payment_profiles where family_id = $1`, [kid.family])).id;
    await c.choose(split, { guardianId: pat.id, profileId: card, agreed: true, agreedOn: w.today() });
    for (const morning of back ? ['2027-01-02', '2027-01-03'] : ['2026-12-31', '2027-01-01', '2027-01-02']) await run(morning);
    assert.deepEqual(w.charges.map(charge => [charge.profile, charge.cents]), [[kid.profile, 20900]]);
  });
}

test('without a day nothing is different: a share nobody agreed to by the bill date is not charged by itself', async () => {
  const { kid, split } = await save({ chargeBy: undefined });
  const [mail] = await c.emails(split);
  assert.match(mail.text, /Your first charge is on January 1, 2027\. You will be charged only for your own share\./);
  assert.doesNotMatch(mail.text, /morning after/);
  const [, leeLink] = await emailBoth(split);
  await run('2027-01-01');
  day('2027-01-03');
  assert.deepEqual(await shares(kid), [['due', 0, true], ['due', 0, true]]);
  assert.equal((await booking(kid)).allowed, false);
  assert.equal((await fixes()).length, 2);
  const { page: seen } = await add(leeLink);
  assert.equal(seen.firstWords, undefined);
  assert.equal(seen.firstChargeOn, '2027-02-01');
  await mornings(4, 9);
  assert.deepEqual(w.charges, []);
});

test('the last day has to be after the first bill, within two weeks, and before the second bill', async () => {
  for (const chargeBy of ['2026-12-31', '2027-01-16']) {
    await assert.rejects(save({ chargeBy }), (err: any) => err.code === 'bad_charge_by' && /from January 1, 2027 to January 15, 2027/.test(err.message));
  }
  await assert.rejects(save({ chargeBy: 'soon' }), /Choose the last day to agree/);
  await assert.rejects(save({ chargeBy: '2027-01-08' }, { cadence: 'weekly' }), (err: any) => /to January 7, 2027/.test(err.message));
  assert.equal((await save({ chargeBy: '2027-01-15' })).split.length, 36);
});

test('migration 271 can run twice, and its undo keeps a split that uses it', async () => {
  const at = (name: string) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
  await w.pool.query(at('271_split_charge_by.sql'));
  await save();
  await assert.rejects(w.pool.query(at('undo/271_split_charge_by.sql')), /Keep 271/);
  await w.pool.query(`update payment_splits set charge_by = null`);
  await w.pool.query(at('undo/271_split_charge_by.sql'));
  await w.pool.query(at('undo/271_split_charge_by.sql'));
  await w.pool.query(at('271_split_charge_by.sql'));
  await w.pool.query(at('271_split_charge_by.sql'));
});
