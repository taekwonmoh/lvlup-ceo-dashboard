/**
 * What a second look at After School found, one test for each: two bills of one child, a child who is
 * here under another email, first payments, what a family agreed to, and what a stranger can type.
 * Invented people, a pretend database, and a pretend card company.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { planBillingRun } from '../src/billing-plan.ts';
import { ENV } from './billing-world.ts';
import { addBody, at, cards, care, clear, code, front, joinBody, lead, line, mails, offered, openSchool, other, owner, riley, robin, site, spots, staff, student, w, waitBody } from './after-school-world.ts';

before(() => openSchool('crm_after_school_again'));
after(() => w.pool.end());

const add = (over: Record<string, unknown> = {}, now?: Date, who = front) => staff(who, 'POST', 'after-school/students', addBody(over), now);
const ask = async (over: Record<string, unknown> = {}, now?: Date, who = front) => (await staff(who, 'POST', 'after-school/quote', { child: riley, parent: robin, startsOn: '2027-01-13', ...over }, now)).body;
/** What the daily run would do with the bills of one day: the membership, the plan, and the tuition. */
const run = async (on: string) => (await planBillingRun(w.pool as any, { on, locationIds: ['goninjaW'], env: ENV as any })).lines.filter(one => one.dueOn === on).map(one => [one.planName.replace(/^GoNinja (After School).*/, '$1'), one.action, one.tuitionCents]).sort();
const agreed = (day: string, more: Record<string, unknown> = {}) => ({ agreed: true, weeklyCents: 12900, signupCents: 10000, firstBillOn: day, ...more });
const milo = { ...riley, first: 'Milo', birthDate: '2018-03-04' };
const history = async (id?: string) => (await w.rows(`select detail::text as text from audit_log where action like 'gn_%' ${id ? 'and entity_id = $1' : ''} order by at desc`, id ? [id] : [])).map(row => String(row.text));

/** Riley, on another Go Ninja plan at $159 a month, with a card that pays. */
async function mover(email = 'robin@example.test') {
  const plan = await w.plan('goninjaW', 'Movement Academy', 15900);
  const one = await w.kid({ location: 'goninjaW', name: 'Riley', planName: 'Movement Academy', cents: 15900, dueOn: '2027-01-15', card: false });
  await w.card(one.family, 'goninja_waunakee', one.profile);
  await w.pool.query(`update members set last_name = 'Alder', birth_date = '2018-05-02' where id = $1`, [one.member]);
  await w.pool.query('update memberships set plan_id = $2 where id = $1', [one.membership, plan]);
  await w.pool.query(`update imported_billing_schedules set merchant_location_id = 'goninja_waunakee' where id = $1`, [one.schedule]);
  await w.pool.query(`update guardians set email = $2, first_name = 'Robin', last_name = 'Alder', phone = '(608) 555-0123' where id = (select guardian_id from guardian_families where family_id = $1)`, [one.family, email]);
  return one;
}
/** Another record of a family with its own parent row, at an LVLUP school or at Go Ninja. */
async function lvlupChild(name: string, last: string, born: string, email: string) {
  const one = await w.kid({ location: 'waunakee', name, planName: 'Taekwondo', cents: 15000, card: false });
  await w.pool.query('update members set last_name = $2, birth_date = $3::date where id = $1', [one.member, last, born]);
  await w.pool.query('update guardians set email = $2 where id = (select guardian_id from guardian_families where family_id = $1)', [one.family, email]);
  return one;
}

test('1. a child who has Movement Academy too: the page says so, and both bills go on', async () => {
  await clear(0);
  const old = await mover();
  await w.startOn('goninjaW', '2026-12-29');
  assert.deepEqual(await run('2027-01-15'), [['Movement Academy', 'charge', 15900]]);
  assert.equal((await ask()).also, 'Movement Academy, $159 a month. Riley keeps it, and both are charged.');
  assert.equal((await add()).status, 201);
  assert.deepEqual(await run('2027-01-15'), [['Movement Academy', 'charge', 15900]]);
  assert.deepEqual(await run('2027-01-19'), [['After School', 'charge', 22900]]);
  assert.equal((await w.one('select count(*)::int as n from billing_second_plans_ok where $1 in (schedule_id, other_schedule_id)', [old.schedule])).n, 1);
});

test('1. back after a last day: the last old payment and the first new one go through, and taking the last day back asks again', async () => {
  await clear(0);
  const old = await student({ first: 'Riley', last: 'Alder', born: '2018-05-02', email: 'robin@example.test' });
  await w.startOn('goninjaW', '2026-12-29');
  assert.equal((await staff(front, 'POST', 'after-school/leave', { memberId: old.member, lastDay: '2027-01-29', reason: 'A break' })).status, 200);
  await w.pool.query(`update imported_billing_schedules set crm_next_bill_on = '2027-01-26' where id = $1`, [old.schedule]);
  const quote = await ask({ startsOn: '2027-02-01' });
  assert.deepEqual([quote.alreadyIn, quote.also, quote.earlier], [false, null, 'After School, $129 a week, ends January 29, 2027. Payments up to then stay.']);
  assert.equal((await add({ startsOn: '2027-02-01', firstBillOn: '2027-02-02', signupCents: 0 })).status, 201);
  assert.deepEqual(await run('2027-01-26'), [['After School', 'charge', 12900]]);
  assert.deepEqual((await run('2027-02-02')).filter(row => row[1] === 'charge'), [['After School', 'charge', 12900]]);
  const { undoScheduledCancellation } = await import('../src/scheduled-cancel.ts');
  assert.equal((await undoScheduledCancellation(w.pool as any, { HOLD_CANCEL_CRM_ENABLED: '1' } as any, { actor: owner, membershipId: old.membership, today: '2027-01-11' })).status, 200);
  assert.equal((await w.rows('select 1 from billing_second_plans_ok')).length, 0);
});

test('2. the same child under another email is here already, and the same name with another birth date is asked about', async () => {
  await clear(0);
  await student({ first: 'Milo', last: 'Alder', email: 'robin@example.test' });
  const lee = { name: 'Lee Alder', email: 'lee@example.test', phone: '608-555-0444' };
  assert.equal((await ask({ child: milo, parent: lee })).alreadyIn, true);
  assert.deepEqual(code(await add({ child: milo, parent: lee })), [409, 'already_in']);
  // A wrong birth date: not a brother or sister of itself, and nothing is saved before staff answer.
  const wrong = { ...milo, birthDate: '2018-04-03' }, quote = await ask({ child: wrong });
  assert.deepEqual([quote.weeklyCents, quote.sameName], [12900, 'Milo Alder is in After School already, born March 4, 2018.']);
  const asked = await add({ child: wrong });
  assert.deepEqual([code(asked), asked.body.sameName], [[409, 'same_name'], quote.sameName]);
  assert.equal((await spots()).taken, 1);
  // Really another child, in another family.
  assert.equal((await add({ child: wrong, parent: lee, anotherChild: true })).status, 201);
});

test('3. the front desk chooses the next bill day or one week later. Another day needs a manager and a reason', async () => {
  await clear(0);
  assert.deepEqual((await ask()).firstBillChoices, ['2027-01-19', '2027-01-26']);
  assert.deepEqual(code(await add({ firstBillOn: '2027-06-08' })), [403, 'bill_day_needs_manager']);
  assert.deepEqual(code(await add({ firstBillOn: '2027-03-02' }, undefined, lead)), [400, 'bill_reason_needed']);
  assert.equal((await w.rows('select 1 from memberships')).length, 0);
  assert.equal((await add({ firstBillOn: '2027-01-26' })).status, 201);
  const later = await add({ ...other('Kai'), firstBillOn: '2027-03-02', billReason: 'Paid until March in GymDesk' }, undefined, lead);
  assert.equal(later.status, 201);
  assert.match((await history(later.body.membershipId)).join(' '), /The first payment is on another day: Paid until March in GymDesk\./);
});

test('4. an earlier payment than the family agreed to is asked about, and a longer school year does not make their payments longer', async () => {
  await clear(0);
  await site('POST', 'join', joinBody({ startsOn: '2027-01-27', terms: agreed('2027-02-02') }));
  const [row] = await line(), version = (await staff(lead, 'GET', 'after-school')).body.settings.version;
  assert.equal((await staff(lead, 'PUT', 'after-school', { version, lastDay: '2027-06-23' })).status, 200);
  const early = await add({ requestId: row.id, startsOn: '2027-01-13', firstBillOn: '2027-01-19' });
  assert.deepEqual([code(early), early.body.agreed.firstBillOn, early.body.agreed.sooner], [[409, 'more_than_agreed'], '2027-02-02', true]);
  const quote = await ask({ requestId: row.id, startsOn: '2027-01-27' });
  assert.deepEqual([quote.firstBillOn, quote.lastDay, quote.lastBillOn], ['2027-02-02', '2027-06-09', '2027-06-08']);
  const done = await add({ requestId: row.id, startsOn: '2027-01-27', firstBillOn: '2027-02-02' });
  assert.deepEqual([done.status, done.body.lastDay, (await w.one('select ends_on::text as on from memberships where id = $1', [done.body.membershipId])).on], [201, '2027-06-09', '2027-06-09']);
});

test('5. with a lower limit a sign-up and an offer keep the spot they have, and nobody new gets one', async () => {
  await clear(28);
  await site('POST', 'join', joinBody());
  const held = await offered(other('Avery'), '2027-02-01');
  const version = (await staff(lead, 'GET', 'after-school')).body.settings.version;
  await staff(lead, 'PUT', 'after-school', { version, spots: 25 });
  const joined = (await line()).find(row => row.state === 'joined');
  assert.deepEqual((await ask({ requestId: joined.id })).spot, { free: 1, words: 'A spot is held for Riley.' });
  assert.equal((await add({ requestId: joined.id })).status, 201);
  assert.equal((await add({ requestId: held.id, ...other('Avery'), startsOn: '2027-02-01', firstBillOn: '2027-02-02' })).status, 201);
  assert.deepEqual(code(await add(other('Kai', { parent: { name: 'Pat Kai', email: 'kai@example.test', phone: '608-555-0191' } }))), [409, 'full']);
});

test('6. a refused card leaves the offer as it was: the same first day, and the same last one to choose', async () => {
  await clear(29);
  const link = await offered({}, '2027-01-19'), before = (await site('POST', 'offer', { code: link.code })).body;
  cards.next = ['refuse'];
  assert.deepEqual(code(await site('POST', 'join', joinBody({ code: link.code, startsOn: '2027-02-16', terms: agreed('2027-02-16') }))), [402, 'card_refused']);
  assert.deepEqual((await site('POST', 'offer', { code: link.code })).body, before);
  assert.equal((await line())[0].offer.startsOn, '2027-01-19');
  // While the card is saved for a later day, the spot stays taken from the first day of the offer.
  let during: any;
  cards.next = [async () => { during = await add({ ...other('Kai'), startsOn: '2027-01-19' }); }];
  assert.equal((await site('POST', 'join', joinBody({ code: link.code, startsOn: '2027-01-19', terms: agreed('2027-01-19') }))).status, 200);
  assert.deepEqual(code(during), [409, 'full']);
});

test('7. finished after the first bill day: the page says which payment was missed, and staff can add it', async () => {
  await clear(0);
  await site('POST', 'join', joinBody());
  assert.equal((await spots(new Date('2027-01-18T18:00:00Z'))).finishNow, 1);
  const later = new Date('2027-01-27T18:00:00Z'), [row] = await line(owner, later), quote = await ask({ requestId: row.id }, later);
  assert.deepEqual([quote.missed, quote.firstBillOn], [['2027-01-19', '2027-01-26'], '2027-02-02']);
  const done = await add({ requestId: row.id, firstBillOn: '2027-02-02', addMissed: true }, later);
  assert.deepEqual([done.status, done.body.firstPaymentCents], [201, 3 * 12900 + 10000]);
  assert.deepEqual(await run('2027-02-02'), [['After School', 'charge', 48700]]);
  assert.match((await history(done.body.membershipId)).join(' '), /It has the weeks of Jan 19, 2027 and Jan 26, 2027 too\./);
});

test('8. the page says which card pays, and what else a new card will pay', async () => {
  await clear(0);
  const one = await mover();
  await site('POST', 'join', joinBody());
  const [row] = await line();
  assert.match((await ask({ requestId: row.id })).card.words, /pays\. It is on file already\. The card from the website \(Visa ending 1111\) is saved too, and it does not pay\.$/);
  await w.pool.query('delete from payment_profiles where family_id = $1', [one.family]);
  assert.equal((await ask({ requestId: row.id })).card.words, 'Visa ending 1111, saved by the family online, pays. From then on it also pays for Riley (Movement Academy, $159 a month), because no other card on file works.');
  assert.match((await site('GET', 'status')).body.terms, /If I already pay Go Ninja with another card or bank account, that one is charged instead\./);
});

test('9. a parent with an LVLUP record and a Go Ninja record gets both prices', async () => {
  await clear(0);
  const taekwondo = await lvlupChild('Riley', 'Alder', '2018-05-02', 'robin@example.test'), sibling = await student({ first: 'Milo', last: 'Alder', email: 'robin.work@example.test' });
  await w.pool.query(`update guardians set email_2 = 'robin.work@example.test' where id = (select guardian_id from guardian_families where family_id = $1)`, [taekwondo.family]);
  const quote = await ask({ familyId: sibling.family, parent: { ...robin, email: 'robin.work@example.test' } });
  assert.ok(quote.weeklyCents, JSON.stringify(quote));
  assert.deepEqual([quote.weeklyCents, quote.why], [10900, ['lvlup', 'sibling']]);
});

test('10. with families waiting, a new child needs a reason, and a child whose turn it is does not', async () => {
  await clear(0);
  await staff(front, 'POST', 'after-school/waitlist', waitBody(other('Avery')));
  await staff(front, 'POST', 'after-school/waitlist', waitBody(other('Kai')), at(1));
  assert.equal((await ask()).askedBefore, 2);
  const refused = await add();
  assert.deepEqual([code(refused), refused.body.askedBefore, refused.body.error?.message], [[400, 'reason_needed'], 2, '2 families asked before Riley. Write why Riley goes first. Nothing was saved.']);
  const rows = await line();
  assert.deepEqual(code(await add({ ...other('Kai'), requestId: rows[1].id })), [400, 'reason_needed']);
  assert.equal((await add({ ...other('Avery'), requestId: rows[0].id })).status, 201);
  const done = await add({ lineReason: 'Staff child' });
  assert.equal(done.status, 201);
  assert.match((await history(done.body.membershipId)).join(' '), /1 family asked before: Staff child\./);
});

test('11. a new price before the first payment changes that payment too, and nothing that was billed already', async () => {
  await clear(0);
  const { changePrice } = await import('../src/billing-price.ts');
  const { memberId, membershipId, familyId } = (await add()).body, schedule = (await w.one('select id::text as id from imported_billing_schedules where membership_id = $1', [membershipId])).id;
  await w.pool.query(`update members set status = 'active' where id = $1`, [memberId]);
  await w.card(familyId ?? (await w.one('select family_id::text as id from members where id = $1', [memberId])).id, 'goninja_waunakee', '82000077');
  await changePrice(w.pool as any, owner, schedule, { amountCents: 11900, expectedCents: 12900, reason: 'LVLUP member', confirm: true });
  assert.deepEqual(await run('2027-01-19'), [['After School', 'charge', 21900]]);
  assert.deepEqual(await w.one('select original_amount_cents as was, new_amount_cents as now, reason from scheduled_payment_overrides'), { was: 11900, now: 21900, reason: 'First week $119 and the one-time $100 signup fee' });
  // Only the next payment was set by hand on another plan: a new price leaves that alone.
  await w.pool.query(`update scheduled_payment_overrides set reason = 'Half a week'`);
  await changePrice(w.pool as any, owner, schedule, { amountCents: 10900, expectedCents: 11900, reason: 'A brother came', confirm: true });
  assert.deepEqual(await run('2027-01-19'), [['After School', 'charge', 21900]]);
});

/** A child who was in Go Ninja before, with a name that may NOT pick them up. */
async function guarded() {
  const one = await mover();
  await w.pool.query(`insert into gn_kids (location_id, member_id, first_name, last_name, may_not, pickup, created_by, updated_by) values ('goninjaW', $1, 'Riley', 'Alder', '[{"name":"Pat Lowell","note":"Court paper in the file"}]', '[]', 'x', 'x')`, [one.member]);
  return one;
}
const strange = { ...care, allergies: 'Bee stings', pickup: [{ name: 'Pat Lowell', phone: '608-555-0177', relation: 'Dad' }, { name: 'Sam Reed', phone: '608-555-0178', relation: 'Friend' }], mayNot: [{ name: 'Robin Alder', note: '' }] };

test('12. what a website sign-up says about a child on file waits for a parent on file. Only a new allergy counts at once', async () => {
  await clear(0);
  const one = await guarded();
  await w.pool.query(`update gn_settings set camps_on = true where location_id = 'goninjaW'`);
  await site('POST', 'join', joinBody({ care: strange, waiver: { agreed: true, version: 'v1', signerName: 'Pat Lowell' } }));
  const [row] = await line(), { told } = await ask({ requestId: row.id });
  assert.deepEqual([told.waits, told.signer, told.signerOnFile, told.signerBarred, told.pickup.map((who: any) => [who.name, who.barred]), told.onFile.mayNot, told.onFile.parents[0].name], [true, 'Pat Lowell', false, true, [['Pat Lowell', true], ['Sam Reed', false]], [{ name: 'Pat Lowell', note: 'Court paper in the file' }], 'Robin Alder']);
  const done = await add({ requestId: row.id });
  assert.deepEqual([done.status, done.body.waits], [201, true]);
  const kid = async () => await w.one('select allergies, pickup, may_not, emergency_phone, waiver_on::text as waiver_on from gn_kids where member_id = $1', [one.member]);
  assert.deepEqual(await kid(), { allergies: 'Bee stings', pickup: [], may_not: [{ name: 'Pat Lowell', note: 'Court paper in the file' }], emergency_phone: null, waiver_on: null });
  // Shown on the list of children and under Needs a look, and answered with a parent on file.
  const listed = (await staff(front, 'GET', 'after-school')).body.kids[0].told[0], [needs] = (await staff(front, 'GET', 'booking?locationId=goninjaW')).body.attention.told;
  assert.deepEqual([listed.source, listed.orderKidId, needs.orderKidId, needs.kind, listed.waiver.signer], ['after_school', row.id, row.id, 'after_school', 'Pat Lowell']);
  assert.deepEqual([listed.pickup.map((who: any) => who.name), listed.mayNot.map((who: any) => [who.name, who.parent]), listed.emergency.name], [['Pat Lowell', 'Sam Reed'], [['Robin Alder', true]], 'Lee Alder']);
  const answer = (body: any) => staff(front, 'POST', `told/${row.id}`, { version: listed.version, ...body });
  assert.deepEqual(code(await answer({ use: ['pickup'], asked: true, checked: { what: 'Asked about it', with: 'Robin Alder' } })), [409, 'bad_people']);
  assert.deepEqual(code(await answer({ use: ['emergency'] })), [400, 'ask_first']);
  assert.deepEqual(code(await answer({ use: ['emergency'], asked: true })), [400, 'say_what']);
  assert.equal((await answer({ use: ['emergency'], asked: true, checked: { what: 'Called, it is wrong', with: 'Robin Alder' } })).status, 200);
  const now = await kid();
  assert.deepEqual([now.pickup, now.may_not.length, now.emergency_phone, now.waiver_on], [[], 1, '(608) 555-0124', null]);
  assert.deepEqual([(await staff(front, 'GET', 'after-school')).body.kids[0].told, await w.one('select care, waits, told_answer from gn_after_school_requests')], [[], { care: null, waits: null, told_answer: 'used' }]);
});

test('12. a new family is its own parent: what it typed counts at once', async () => {
  await clear(0);
  await site('POST', 'join', joinBody());
  const [row] = await line(), { told } = await ask({ requestId: row.id });
  assert.deepEqual([told.waits, told.onFile, told.pickup[0].name, told.signerOnFile], [false, null, 'Dana Alder', true]);
  const done = await add({ requestId: row.id }), kid = await w.one('select pickup, emergency_phone, waiver_on::text as waiver_on from gn_kids where member_id = $1', [done.body.memberId]);
  assert.deepEqual([done.body.waits, kid.pickup.map((who: any) => who.name), kid.emergency_phone, kid.waiver_on], [false, ['Dana Alder'], '(608) 555-0124', '2027-01-11']);
  // Another child with the same name somewhere at Go Ninja: nobody counts before staff say who is who.
  await clear(0);
  await w.pool.query(`insert into gn_kids (location_id, first_name, last_name, parent_name, created_by, updated_by) values ('goninjaW', 'Riley', 'Alder', 'Jamie Alder', 'x', 'x')`);
  await site('POST', 'join', joinBody());
  const twin = await add({ requestId: (await line())[0].id }), on = (await staff(front, 'GET', 'after-school')).body.kids[0];
  assert.deepEqual([twin.body.waits, on.pickup, on.told[0].own, on.twins.length], [true, [], true, 1]);
  await staff(front, 'POST', 'kids/same', { one: { kidId: on.kidId }, other: { kidId: on.twins[0].kidId }, same: false });
  const apart = (await staff(front, 'GET', 'after-school')).body.kids[0];
  assert.deepEqual([apart.pickup.map((who: any) => who.name), apart.told], [['Dana Alder'], []]);
  assert.equal((await w.one(`select care from gn_after_school_requests where status = 'enrolled'`)).care, null);
});

test('13. a correction on the website reaches staff and changes nothing by itself, and after an offer that ran out the family is in line again', async () => {
  await clear(0);
  await site('POST', 'waitlist', waitBody());
  const fix = { parent: { ...robin, email: 'robin.new@example.test' }, wantsOn: '2027-02-08', note: 'Mornings only' };
  const reply = await site('POST', 'waitlist', waitBody(fix), at(1));
  assert.deepEqual(reply, { status: 200, body: { ok: true, first: 'Riley' } });
  await site('POST', 'waitlist', waitBody(fix), at(2)); // the same once more is one entry
  const [row] = await line();
  assert.deepEqual([row.parent.email, row.wantsOn, row.askedAgain], ['robin@example.test', '2027-02-01', [{ at: at(1).toISOString(), join: false, changed: { email: 'robin.new@example.test', wantsOn: '2027-02-08', note: 'Mornings only' } }]]);
  assert.match((await history(row.id)).join(' '), /with another email, first day and note\. The line did not change\./);
  // Staff saved the change, so there is nothing to show any more.
  assert.deepEqual((await staff(front, 'POST', `after-school/${row.id}`, { action: 'change', version: row.version, parent: { email: 'robin.new@example.test' } })).body.row.askedAgain, []);
  await clear(0);
  const first = await offered({}, '2027-01-19');
  await staff(front, 'POST', 'after-school/waitlist', waitBody(other('Avery')), at(2));
  await site('POST', 'waitlist', waitBody({ wantsOn: '2027-02-15' }), at(50));
  assert.deepEqual((await line(owner, at(50))).map(one => [one.id === first.id, one.state, one.place, one.first, one.wantsOn]), [[false, 'waiting', 1, 'Avery', '2027-02-01'], [true, 'waiting', 2, 'Riley', '2027-02-15']]);
  assert.deepEqual(code(await site('POST', 'offer', { code: first.code }, at(50))), [404, 'not_found']);
});

test('14. a family with an offer asks on the page: the private link goes out again, at most once an hour', async () => {
  await clear(0);
  const link = await offered();
  mails.length = 0;
  const same = await site('POST', 'waitlist', waitBody(), at(0.5));
  assert.equal(mails.length, 0);
  assert.deepEqual(await site('POST', 'waitlist', waitBody(), at(2)), same);
  await site('POST', 'waitlist', waitBody(), at(2.5));
  assert.deepEqual(mails.map(mail => [mail.subject, String(mail.text ?? mail.body).includes(link.code)]), [['A spot is open in After School', true]]);
  // To the address on the offer only.
  await site('POST', 'waitlist', waitBody({ parent: { ...robin, email: 'stranger@example.test' } }), at(5));
  assert.equal(mails.length, 1);
  assert.match((await history(link.id)).join(' '), /asked again on the website while a spot is held for them/);
});

test('15. after Finish the private link says that the child is signed up', async () => {
  await clear(0);
  const link = await offered(), body = { code: link.code, startsOn: '2027-02-01', terms: agreed('2027-02-02') };
  await site('POST', 'join', joinBody(body));
  assert.equal((await add({ requestId: link.id, startsOn: '2027-02-01', firstBillOn: '2027-02-02' })).status, 201);
  assert.deepEqual(await site('POST', 'offer', { code: link.code }), { status: 200, body: { state: 'joined' } });
  const asked = cards.asked.length, again = await site('POST', 'join', joinBody(body));
  assert.deepEqual([again.status, again.body.state, again.body.startsOn, again.body.card, cards.asked.length], [200, 'joined', '2027-02-01', '', asked]);
});

test('16. a day with a camp has no After School, so nobody can begin on it', async () => {
  await clear(0);
  const camp = (await w.one(`insert into gn_sessions (location_id, kind, name, status, spots, created_by, updated_by) values ('goninjaW', 'no_school_day', 'No School Day Camp', 'on', 40, 'x', 'x') returning id::text as id`)).id;
  await w.pool.query(`insert into gn_session_days (session_id, on_day, start_time, end_time) values ($1, '2027-01-18', '09:00', '16:00')`, [camp]);
  const { body } = await site('GET', 'status');
  assert.deepEqual([body.startDays.slice(0, 5), body.firstStartOn, body.lastStartOn], [['2027-01-12', '2027-01-13', '2027-01-14', '2027-01-15', '2027-01-19'], '2027-01-12', '2027-02-10']);
  const refused = await site('POST', 'join', joinBody({ startsOn: '2027-01-18' }));
  assert.deepEqual([code(refused), refused.body.error?.message], [[400, 'no_school_day'], 'There is no After School on Jan 18, 2027. Choose another first day. Nothing was charged.']);
  assert.equal((await offered({}, '2027-01-18')).reply.body.error?.code, 'no_school_day');
  assert.equal((await ask({ startsOn: '2027-01-18' })).noSchool, 'Jan 18, 2027 has no After School. No School Day Camp is that day.');
  assert.ok(!(await site('POST', 'offer', { code: (await offered(other('Avery'), '2027-01-15')).code })).body.startDays.includes('2027-01-18'));
  await w.pool.query('delete from gn_session_days where session_id = $1', [camp]);
  await w.pool.query('delete from gn_sessions where id = $1', [camp]);
});

test('17. no email carries a link somebody typed, one address gets one waitlist email a day, and a busy page asks for a text', async () => {
  await clear(0);
  for (const first of ['www.example', 'example.test', 'http:', 'a/b', 'Riley 4']) assert.deepEqual(code(await site('POST', 'waitlist', waitBody({ child: { ...riley, first } }))), [400, 'bad_child'], first);
  assert.deepEqual(code(await site('POST', 'waitlist', waitBody({ parent: { ...robin, name: 'Robin example.test' } }))), [400, 'bad_name']);
  for (const [first, last] of [['J.R.', 'O’Neil-Smith'], ['Zoë', 'Alder Jr.'], ['Riley', 'St. James']]) assert.equal((await site('POST', 'waitlist', waitBody({ child: { ...riley, first, last } }))).status, 200, first);
  assert.deepEqual(mails.map(mail => mail.subject), ['You are on the After School waitlist']);
  await w.pool.query('truncate public_rate_events');
  let last: any;
  for (let i = 0; i < 61; i += 1) last = await site('POST', 'waitlist', waitBody(other('Kid' + 'abcdefghijklmnopqrstuvwxyz'[i % 26] + 'abc'[Math.floor(i / 26)])), at(0), `203.0.113.${i + 10}`);
  assert.deepEqual([code(last), last.body.error.message], [[429, 'busy'], 'We cannot take this online right now. Text us at (608) 200-5253, and we will help you. Nothing was charged.']);
});

test('18. sign-up off with a spot free is not the same as full', async () => {
  await clear(29, { join: false });
  assert.deepEqual([(await site('GET', 'status')).body.state, (await site('GET', 'status')).body.waitlist], ['closed', true]);
  await site('POST', 'waitlist', waitBody());
  assert.equal((await site('GET', 'status')).body.state, 'full');
  await clear(30, { join: false });
  assert.equal((await site('GET', 'status')).body.state, 'full');
  await clear(0);
  await w.pool.query(`update gn_settings set waiver_text = null, waiver_version = null where location_id = 'goninjaW'`);
  assert.equal((await site('GET', 'status')).body.state, 'closed');
});

test('19. a stranger cannot ask with a name whether a child signed up', async () => {
  const stranger = { parent: { ...robin, name: 'Pat Lowell', email: 'stranger@example.test' } }, nobody = other('Kai');
  // Riley has the last spot. The answer about Riley is the same as about a child nobody knows.
  await clear(29);
  await site('POST', 'join', joinBody());
  assert.deepEqual([code(await site('POST', 'join', joinBody(stranger))), code(await site('POST', 'join', joinBody(nobody)))], [[409, 'full'], [409, 'full']]);
  // With spots free, a card that is not real hears the same for both.
  await clear(0);
  await site('POST', 'join', joinBody());
  cards.next = ['refuse', 'refuse'];
  assert.deepEqual([await site('POST', 'join', joinBody(stranger)), await site('POST', 'join', joinBody(nobody))].map(code), [[402, 'card_refused'], [402, 'card_refused']]);
  assert.deepEqual((await line())[0].askedAgain, []);
  // With a real one a person helps, and staff see it.
  assert.deepEqual(code(await site('POST', 'join', joinBody(stranger))), [409, 'text_us']);
  const [row] = await line();
  assert.deepEqual([row.state, row.parent.email, row.askedAgain[0].join, row.askedAgain[0].changed.email], ['joined', 'robin@example.test', true, 'stranger@example.test']);
});

// --- Only what happens, without one new word of an answer ---

test('what happens 1: with another Go Ninja plan, neither bill stops', async () => {
  await clear(0);
  await mover();
  assert.equal((await add()).status, 201);
  assert.deepEqual([(await run('2027-01-15')).map(one => one[1]), (await run('2027-01-19')).map(one => one[1])], [['charge'], ['charge']]);
});

test('what happens 4: nobody is charged earlier than they agreed to without a yes', async () => {
  await clear(0);
  await site('POST', 'join', joinBody({ startsOn: '2027-01-27', terms: agreed('2027-02-02') }));
  const early = { requestId: (await line())[0].id, startsOn: '2027-01-13', firstBillOn: '2027-01-19' };
  assert.equal((await add(early)).status, 409);
  assert.equal((await add({ ...early, familySaidYes: true })).status, 201);
});

test('what happens 10: nobody goes past the families in line without a reason', async () => {
  await clear(0);
  await staff(front, 'POST', 'after-school/waitlist', waitBody(other('Avery')));
  assert.equal((await add()).status, 400);
  assert.equal((await w.rows('select 1 from memberships')).length, 0);
});

test('what happens 12: a stranger cannot put a pickup person on a child who is on file', async () => {
  await clear(0);
  const one = await guarded();
  await site('POST', 'join', joinBody({ care: strange, waiver: { agreed: true, version: 'v1', signerName: 'Pat Lowell' } }));
  assert.equal((await add({ requestId: (await line())[0].id })).status, 201);
  const kid = await w.one('select pickup, may_not, emergency_phone from gn_kids where member_id = $1', [one.member]);
  assert.deepEqual([kid.pickup, kid.may_not, kid.emergency_phone], [[], [{ name: 'Pat Lowell', note: 'Court paper in the file' }], null]);
  const shown = (await staff(front, 'GET', 'after-school')).body.kids[0];
  assert.ok(!shown.pickup.some((who: any) => ['Sam Reed', 'Pat Lowell'].includes(who.name)));
});

test('what happens 16: the website takes nobody on a day with a camp', async () => {
  await clear(0);
  const camp = (await w.one(`insert into gn_sessions (location_id, kind, name, status, spots, created_by, updated_by) values ('goninjaW', 'no_school_day', 'No School Day Camp', 'on', 40, 'x', 'x') returning id::text as id`)).id;
  await w.pool.query(`insert into gn_session_days (session_id, on_day, start_time, end_time) values ($1, '2027-01-18', '09:00', '16:00')`, [camp]);
  assert.equal((await site('POST', 'join', joinBody({ startsOn: '2027-01-18' }))).status, 400);
  await w.pool.query('delete from gn_session_days where session_id = $1', [camp]);
  await w.pool.query('delete from gn_sessions where id = $1', [camp]);
});
