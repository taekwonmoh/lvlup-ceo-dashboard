/**
 * After School: a child who leaves and comes back, a last day that moves, and the card that pays after a
 * website sign-up is finished. The daily billing runs for real here, with a pretend card company.
 * Invented people and a pretend database.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mostAtOnce, staysOf } from '../src/after-school-spots.ts';
import { planBillingRun } from '../src/billing-plan.ts';
import { changePrice } from '../src/billing-price.ts';
import { changeScheduledCancellation, scheduleMemberCancel } from '../src/scheduled-cancel.ts';
import { ENV } from './billing-world.ts';
import { addBody, clear, code, front, joinBody, lead, line, mails, offered, openSchool, other, owner, riley, robin, site, spots, staff, student, w, waitBody } from './after-school-world.ts';

before(() => openSchool('crm_after_school_back'));
after(() => w.pool.end());

const noon = (day: string) => new Date(day + 'T18:00:00Z');
const add = (over: Record<string, unknown> = {}, day = '2027-01-11', who = front) => staff(who, 'POST', 'after-school/students', addBody(over), noon(day));
const ask = async (over: Record<string, unknown> = {}, day = '2027-01-11', who = front) => (await staff(who, 'POST', 'after-school/quote', { child: riley, parent: robin, startsOn: '2027-01-13', ...over }, noon(day))).body;
const leave = (memberId: string, lastDay: string, day = '2027-01-11', more: Record<string, unknown> = {}, who = front) => staff(who, 'POST', 'after-school/leave', { memberId, lastDay, reason: 'Moving', ...more }, noon(day));
const plan = async (on: string) => (await planBillingRun(w.pool as any, { on, locationIds: ['goninjaW'], env: ENV as any })).lines.filter(one => one.dueOn === on);
/** What the card company was asked to charge between two days: the day and the amount with the card fee. */
async function charged(from: string, to: string): Promise<Array<[string, number]>> {
  const before = w.charges.length;
  await w.through(from, to);
  return w.charges.slice(before).map(one => [one.at.slice(5), one.cents]);
}
const memberships = async (memberId: string) => (await w.rows(`select ms.status::text as status, ms.started_on::text as from_on, ms.ends_on::text as to_on from memberships ms join membership_members mm on mm.membership_id = ms.id where mm.member_id = $1 order by ms.started_on`, [memberId])).map(row => [row.status, row.from_on, row.to_on]);
const yes = async () => (await w.one('select count(*)::int as n from billing_second_plans_ok')).n;
const cardsOf = async (family: string) => (await w.rows('select last4, is_default from payment_profiles where family_id = $1 order by created_at, id', [family])).map(row => [row.last4, row.is_default]);

/** Riley signed up online, was charged on January 19, leaves on January 22, and is back from February 1. */
async function backAgain(): Promise<string> {
  await clear(0);
  await w.startOn('goninjaW', '2026-12-29');
  await site('POST', 'join', joinBody());
  const done = await add({ requestId: (await line())[0].id });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.deepEqual(await charged('2027-01-12', '2027-01-20'), [['01-19', 23564]]);
  assert.equal((await leave(done.body.memberId, '2027-01-22', '2027-01-21')).status, 200);
  const back = await add({ startsOn: '2027-02-01', firstBillOn: '2027-02-02', signupCents: 0 }, '2027-01-21');
  assert.equal(back.status, 201, JSON.stringify(back.body));
  return done.body.memberId;
}

test('left, came back, and leaves again: the newer membership gets the last day, and the family is charged once a week', async () => {
  const member = await backAgain();
  const left = await leave(member, '2027-03-31', '2027-01-21');
  assert.deepEqual([left.status, left.body.lastDay], [200, '2027-03-31']);
  assert.deepEqual(await charged('2027-01-21', '2027-04-10'), ['02-02', '02-09', '02-16', '02-23', '03-02', '03-09', '03-16', '03-23', '03-30'].map(day => [day, 13274]));
  assert.deepEqual(await memberships(member), [['pending_cancel', '2027-01-13', '2027-01-22'], ['pending_cancel', '2027-02-01', '2027-03-31']]);
});

test('a last day before the child is back: staff say whether they still come back', async () => {
  let member = await backAgain();
  const asked = await leave(member, '2027-01-21', '2027-01-21');
  assert.deepEqual([code(asked), asked.body.comesBack], [[409, 'comes_back'], { first: 'Riley', on: '2027-02-01' }]);
  // Still back: only the first stay is shorter.
  const kept = await leave(member, '2027-01-21', '2027-01-21', { comesBack: true });
  assert.deepEqual([kept.status, kept.body.backOn, kept.body.spots.leaving], [200, '2027-02-01', []]);
  assert.deepEqual(await memberships(member), [['pending_cancel', '2027-01-13', '2027-01-21'], ['active', '2027-02-01', '2027-06-09']]);
  const kid = (await staff(front, 'GET', 'after-school', {}, noon('2027-01-21'))).body.kids[0];
  assert.deepEqual([kid.lastDay, kid.backOn], ['2027-01-21', '2027-02-01']);
  // The older one never gets a later day while the newer one follows.
  assert.deepEqual(code(await leave(member, '2027-01-28', '2027-01-21', { comesBack: true })), [400, 'after_last_day']);
  assert.deepEqual(await charged('2027-01-21', '2027-02-02'), [['02-02', 13274]]);
  // Not back: nothing of After School goes on.
  member = await backAgain();
  assert.equal((await leave(member, '2027-01-28', '2027-01-21', { comesBack: false })).status, 200);
  assert.deepEqual((await memberships(member)).map(row => row[0]), ['pending_cancel', 'cancelled']);
  assert.deepEqual(await charged('2027-01-21', '2027-02-09'), [['01-26', 13274]]);
  // Gone before today, and gone before the first day of a child who never began.
  await clear(0);
  const first = await add({ startsOn: '2027-01-25', firstBillOn: '2027-01-26' });
  assert.equal((await leave(first.body.memberId, '2027-01-15')).status, 200);
  assert.deepEqual([(await memberships(first.body.memberId))[0][0], (await spots()).taken], ['cancelled', 0]);
});

test('the last day on the student page and the members list never makes two bills either', async () => {
  let member = await backAgain();
  await scheduleMemberCancel(w.pool as any, { memberId: member, locationId: 'goninjaW', effectiveOn: '2027-04-01', reason: 'Moving', actorEmail: 'x', today: '2027-01-21' });
  assert.deepEqual((await memberships(member)).map(row => row[2]), ['2027-01-22', '2027-03-31']);
  assert.deepEqual(await charged('2027-01-21', '2027-02-10'), [['02-02', 13274], ['02-09', 13274]]);
  // Gone before they are back: that is one leaving, for both.
  member = await backAgain();
  assert.equal(await scheduleMemberCancel(w.pool as any, { memberId: member, locationId: 'goninjaW', effectiveOn: '2027-01-28', reason: 'Moving', actorEmail: 'x', today: '2027-01-21' }), 2);
  assert.deepEqual([await charged('2027-01-21', '2027-02-10'), (await memberships(member)).map(row => row[0])], [[], ['pending_cancel', 'pending_cancel']]);
  // Somebody moves the old last day by hand: billing asks, and does not charge both.
  member = await backAgain();
  assert.equal(await yes(), 1);
  const old = (await w.one(`select ms.id::text as id from memberships ms join membership_members mm on mm.membership_id = ms.id where mm.member_id = $1 order by ms.started_on limit 1`, [member])).id;
  assert.equal((await changeScheduledCancellation(w.pool as any, { HOLD_CANCEL_CRM_ENABLED: '1' } as any, { actor: owner, membershipId: old, effectiveOn: '2027-04-01', today: '2027-01-21' })).status, 200);
  assert.equal(await yes(), 0);
  assert.equal((await charged('2027-02-02', '2027-02-02')).length, 0);
});

test('a child on a break has the spot from the day they are back, so nobody sells it', async () => {
  await clear(28);
  const one = await student({ first: 'Riley', last: 'Alder', born: '2018-05-02', email: 'robin@example.test' });
  assert.equal((await leave(one.member, '2027-01-15')).status, 200);
  assert.equal((await add({ startsOn: '2027-03-01', firstBillOn: '2027-03-02', signupCents: 0 })).status, 201);
  assert.equal((await add({ ...other('Avery'), startsOn: '2027-01-18' })).status, 201);
  const now = await spots();
  assert.deepEqual([now.taken, now.words, now.leaving], [30, 'Full.', []]);
  assert.equal((await site('GET', 'status')).body.state, 'full');
  assert.deepEqual(code(await site('POST', 'join', joinBody(other('Kai')))), [409, 'full']);
  assert.deepEqual(code(await add(other('Kai', { parent: { name: 'Pat Kai', email: 'kai@example.test', phone: '608-555-0191' } }))), [409, 'full']);
});

test('stays of one child that touch the same day are one child', () => {
  const stay = (startsOn: string | null, lastDay: string | null, memberId = 'a') => ({ memberId, startsOn, lastDay });
  assert.deepEqual(staysOf([stay('2027-02-01', '2027-06-09'), stay(null, '2027-02-05')]), [{ from: null, to: '2027-06-09' }]);
  assert.deepEqual(staysOf([stay('2027-01-01', null), stay('2027-02-01', '2027-06-09')]), [{ from: '2027-01-01', to: null }]);
  assert.equal(staysOf([stay('2027-01-01', '2027-01-15'), stay('2027-03-01', '2027-06-09')]).length, 2);
  assert.equal(mostAtOnce([{ from: null, to: null }, { from: '2027-03-01', to: null }], '2027-01-30', '2027-02-26'), 1);
});

test('a later last day needs a spot, when somebody has it by now', async () => {
  await clear(29);
  const one = await student({ first: 'Riley', last: 'Alder', born: '2018-05-02' });
  await leave(one.member, '2027-01-29');
  assert.equal((await add({ ...other('Kai'), startsOn: '2027-02-15', firstBillOn: '2027-02-16' })).status, 201);
  const full = await leave(one.member, '2027-05-28');
  assert.deepEqual([code(full), full.body.spots.taken], [[409, 'full'], 30]);
  assert.deepEqual((await memberships(one.member))[0], ['pending_cancel', '2026-09-01', '2027-01-29']);
  assert.match(full.body.error?.message ?? '', /full from Jan 30, 2027.*Ask a manager.*or keep Jan 29, 2027 as the last day\. Nothing was saved\./);
  // Up to the day before Kai it is still free, and an earlier day never needs one.
  assert.equal((await leave(one.member, '2027-02-12')).status, 200);
  assert.equal((await leave(one.member, '2027-02-05')).status, 200);
  assert.equal((await spots()).taken, 30);
});

test('the one-time fee is not charged twice, and staff see why', async () => {
  await clear(0);
  await w.startOn('goninjaW', '2026-12-29');
  const first = await add();
  await w.card((await w.one('select family_id::text as id from members where id = $1', [first.body.memberId])).id, 'goninja_waunakee', '82000077');
  await charged('2027-01-19', '2027-01-20');
  await leave(first.body.memberId, '2027-01-22', '2027-01-21');
  const quote = await ask({ startsOn: '2027-02-01' }, '2027-01-21');
  assert.deepEqual([quote.signupCents, quote.usualSignupCents, quote.firstPaymentCents, quote.signupWords], [0, 10000, 12900, 'The signup fee was paid on January 19, 2027. It is not charged again.']);
  const again = { startsOn: '2027-02-01', firstBillOn: '2027-02-02' };
  assert.deepEqual(code(await add({ ...again }, '2027-01-21')), [409, 'price_changed']);
  assert.equal((await add({ ...again, signupCents: 0 }, '2027-01-21')).status, 201);
  assert.deepEqual(await charged('2027-01-21', '2027-02-02'), [['02-02', 13274]]);
  // A manager can still charge it.
  await clear(0);
  const old = await student({ first: 'Riley', last: 'Alder', born: '2018-05-02', email: 'robin@example.test' });
  await leave(old.member, '2027-01-08');
  assert.equal((await ask()).signupWords, 'Riley was in After School before. The signup fee is not charged again.');
  assert.deepEqual(code(await add({ priceReason: 'New school year' })), [403, 'price_needs_manager']);
  assert.equal((await add({ priceReason: 'New school year' }, undefined, lead)).status, 201);
});

test('a fee that was never paid is still owed when the child comes back', async () => {
  await clear(0);
  const first = await add();
  // Gone before the first payment.
  await leave(first.body.memberId, '2027-01-15', '2027-01-14');
  assert.deepEqual([(await ask({ startsOn: '2027-02-01' }, '2027-01-14')).signupCents, (await ask({ startsOn: '2027-02-01' }, '2027-01-14')).signupWords], [10000, null]);
});

/** Milo, who is here now. The family has a card that ran out and a good one, both marked by the GymDesk load. */
async function twoMarks(): Promise<{ family: string; schedule: string }> {
  await clear(0);
  await w.startOn('goninjaW', '2026-12-29');
  const milo = await student({ first: 'Milo', last: 'Alder', email: 'robin@example.test', card: false });
  await w.card(milo.family, 'goninja_waunakee', '82005001', { expYear: 2025 });
  await w.card(milo.family, 'goninja_waunakee', '82005002');
  await w.pool.query('update payment_profiles set is_default = true where family_id = $1', [milo.family]);
  return milo;
}

test('finishing a sign-up: the card that pays for a brother or sister goes on paying, also when an old card is marked too', async () => {
  const milo = await twoMarks();
  assert.deepEqual(await charged('2027-01-12', '2027-01-12'), [['01-12', 13274]]);
  await site('POST', 'join', joinBody());
  const quote = await ask({ requestId: (await line())[0].id });
  assert.match(quote.card.words, /^Visa ending 5002 pays\./);
  const done = await add({ requestId: (await line())[0].id, weeklyCents: 11900, cardWords: quote.card.words });
  assert.deepEqual([done.status, done.body.card.words], [201, 'Visa ending 5002 pays.'], JSON.stringify(done.body));
  assert.deepEqual(await cardsOf(milo.family), [['5001', false], ['5002', true], ['1111', false]]);
  const from = w.charges.length;
  assert.deepEqual((await charged('2027-01-13', '2027-01-19')).map(one => one[0]), ['01-19', '01-19']);
  assert.deepEqual(new Set(w.charges.slice(from).map(one => one.profile)), new Set(['82005002']));
});

test('another card than the page showed: nothing is saved', async () => {
  const milo = await twoMarks();
  await site('POST', 'join', joinBody());
  const requestId = (await line())[0].id, { card } = await ask({ requestId });
  await w.card(milo.family, 'goninja_waunakee', '82005003');
  const refused = await add({ requestId, weeklyCents: 11900, cardWords: card.words });
  assert.deepEqual([code(refused), refused.body.quote.card.words.slice(0, 22)], [[409, 'card_changed'], 'Visa ending 5003 pays.']);
  assert.equal((await line())[0].state, 'joined');
  assert.equal((await add({ requestId, weeklyCents: 11900, cardWords: refused.body.quote.card.words })).status, 201);
});

test('a child whose family pays in person is not on the list of what the new card pays', async () => {
  await clear(0);
  const milo = await student({ first: 'Milo', last: 'Alder', email: 'robin@example.test', card: false });
  await w.pool.query('update memberships set manual_payment = true, autopay_method = null where id = $1', [milo.membership]);
  await site('POST', 'join', joinBody());
  const requestId = (await line())[0].id;
  assert.equal((await ask({ requestId })).card.words, 'Visa ending 1111, saved by the family online, pays.');
  assert.equal((await add({ requestId, weeklyCents: 11900 })).status, 201);
  assert.deepEqual((await plan('2027-01-12')).map(one => [one.action, one.reason]), [['skip', 'pays_in_person']]);
});

test('only the family itself goes to the end of the line after an offer ran out', async () => {
  await clear(0);
  const late = noon('2027-01-14'), one = await offered();
  await staff(front, 'POST', 'after-school/waitlist', waitBody(other('Ben')), noon('2027-01-12'));
  mails.length = 0;
  const strange = await site('POST', 'waitlist', waitBody({ parent: { name: 'Pat Lowell', email: 'stranger@example.test', phone: '608-555-0177' } }), late);
  assert.deepEqual([strange.status, strange.body], [200, { ok: true, first: 'Riley' }]);
  const row = (await line(owner, late)).find(it => it.id === one.id);
  assert.deepEqual([row.state, row.askedAgain[0].changed.email, mails.length], ['ran_out', 'stranger@example.test', 0]);
  assert.equal((await site('POST', 'waitlist', waitBody(), late)).status, 200);
  const back = (await line(owner, late)).find(it => it.id === one.id);
  assert.deepEqual([back.state, back.place], ['waiting', 2]);
});

test('a new price leaves every other one-time amount alone, whatever its note says', async () => {
  await clear(0);
  await w.startOn('waunakee', '2027-01-01');
  for (const [location, reason] of [['waunakee', 'First week free, pay only the $10 patch'], ['waunakee', 'First week $159 and the one-time $100 signup fee'], ['goninjaW', 'First week free, pay only the $10 patch']]) {
    const one = await w.kid({ location, cents: 15900, dueOn: '2027-02-01', planName: 'Movement Academy' });
    const id = (await w.one(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_amount_cents, reason, created_by) values ($1, '2027-02-01', 15900, 1000, $2, 'x') returning id`, [one.membership, reason])).id;
    await changePrice(w.pool as any, owner, one.schedule, { amountCents: 14900, expectedCents: 15900, reason: 'A new price', confirm: true });
    assert.deepEqual(await w.one('select new_amount_cents as cents, reason from scheduled_payment_overrides where id = $1', [id]), { cents: 1000, reason }, location);
  }
});
