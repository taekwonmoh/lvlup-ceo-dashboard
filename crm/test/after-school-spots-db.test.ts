/** After School spots: the limit, the price, the bill, the line, offers, joining online, leaving, and everything off. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AFTERSCHOOL_LVLUP_CENTS, AFTERSCHOOL_STANDARD_CENTS } from '../src/billing.ts';
import { mostAtOnce } from '../src/after-school-spots.ts';
import { termsText } from '../src/after-school-public.ts';
import { planBillingRun } from '../src/billing-plan.ts';
import { ENV } from './billing-world.ts';
import { addBody, at, cards, care, clear, coach, code, front, joinBody, lead, line, lvlup, mails, newKey, NOON, offered, openSchool, ops, other, owner, riley, robin, site, spots, staff, student, verona, w, waitBody } from './after-school-world.ts';

const CARD = ['4111', '1111', '1111', '1111'].join(' ');
before(() => openSchool('crm_after_school_spots'));
after(() => w.pool.end());

const bills = async () => (await w.rows(`select s.id::text as id, s.membership_id::text as membership_id, s.amount_cents, s.discount_bps, s.billing_cadence, s.schedule_status, s.crm_next_bill_on::text as crm, s.gymdesk_next_bill_on::text as gymdesk, s.source from imported_billing_schedules s order by s.id`));
const payers = async (on = '2027-01-12') => new Map((await planBillingRun(w.pool as any, { on, locationIds: ['goninjaW'], env: ENV as any })).lines.map(one => [one.scheduleId, [one.dueOn, one.tuitionCents, one.method?.profileId ?? null, one.action]]));
const dueCents = async (membershipId: string, on: string) => {
  const schedule = (await w.one('select id::text as id from imported_billing_schedules where membership_id = $1', [membershipId])).id;
  return (await planBillingRun(w.pool as any, { on, locationIds: ['goninjaW'], scheduleIds: [schedule], env: ENV as any })).lines.map(one => [one.dueOn, one.action, one.reason, one.tuitionCents, one.feeCents]);
};

test('29 here: two people add at once, staff and the website at once, and an offer and a sign-up at once. One wins each time', async () => {
  const last = async (one: () => Promise<any>, two: () => Promise<any>) => {
    const answers = await Promise.all([one(), two()]);
    const won = answers.filter(reply => reply.status < 300), lost = answers.filter(reply => reply.status >= 300);
    assert.equal(won.length, 1, JSON.stringify(answers.map(code)));
    assert.deepEqual(code(lost[0]), [409, 'full']);
    const now = await spots();
    assert.deepEqual([now.taken, now.free, now.words], [30, 0, 'Full.']);
  };
  await clear(29);
  assert.deepEqual([(await spots()).taken, (await spots()).words], [29, '1 spot is open.']);
  await last(() => staff(front, 'POST', 'after-school/students', addBody()), () => staff(lead, 'POST', 'after-school/students', addBody(other('Avery'))));
  await clear(29);
  await last(() => staff(front, 'POST', 'after-school/students', addBody()), () => site('POST', 'join', joinBody(other('Avery'))));
  await clear(29);
  const row = (await staff(front, 'POST', 'after-school/waitlist', waitBody())).body.row;
  // With a family in line the website does not take the open spot from them.
  assert.deepEqual(code(await site('POST', 'join', joinBody(other('Avery')))), [409, 'full']);
  await w.pool.query(`update gn_after_school_requests set status = 'offered', code = $2, offered_at = $3, offer_until = $3, starts_on = '2027-02-01', weekly_cents = 12900, signup_cents = 10000 where id = $1`, [row.id, 'a'.repeat(64), at(-1)]);
  const version = (await line())[0].version;
  await last(() => staff(front, 'POST', `after-school/${row.id}`, { action: 'offer', version, startsOn: '2027-01-13' }), () => site('POST', 'join', joinBody(other('Avery'))));
  await clear(29);
  await last(() => site('POST', 'join', joinBody(), NOON, '203.0.113.8'), () => site('POST', 'join', joinBody(other('Avery'))));
});

test('one who starts later has a spot from today, and one who leaves on Friday frees it for Monday, not before', async () => {
  await clear(29);
  await student({ first: 'Later', startsOn: '2027-01-19', card: false });
  const now = await spots();
  assert.deepEqual([now.limit, now.taken, now.free, now.students, now.startLater, now.words], [30, 30, 0, 29, 1, 'Full.']);
  assert.deepEqual(code(await staff(front, 'POST', 'after-school/students', addBody())), [409, 'full']);
  assert.equal((await staff(front, 'POST', 'after-school/students', addBody())).body.spots.taken, 30);

  const leaving = await student({ first: 'Leaver', endsOn: '2027-01-29', card: false });
  await w.pool.query(`update gn_after_school set spots = 31`);
  assert.equal((await spots()).taken, 31);
  assert.deepEqual(code(await staff(front, 'POST', 'after-school/students', addBody({ startsOn: '2027-01-25', firstBillOn: '2027-01-26' }))), [409, 'full']);
  assert.deepEqual(code(await staff(front, 'POST', 'after-school/students', addBody({ startsOn: '2027-01-29', firstBillOn: '2027-02-02' }))), [409, 'full']);
  const added = await staff(front, 'POST', 'after-school/students', addBody({ startsOn: '2027-02-01', firstBillOn: '2027-02-02' }));
  assert.equal(added.status, 201);
  // The one who leaves and the one who takes the spot after are one spot, not two.
  assert.deepEqual([(await spots()).taken, (await spots()).leaving.map((one: any) => [one.memberId, one.lastDay])], [31, [[leaving.member, '2027-01-29']]]);
  assert.deepEqual(code(await staff(front, 'POST', 'after-school/students', addBody({ ...other('Avery'), startsOn: '2027-02-08', firstBillOn: '2027-02-09' }))), [409, 'full']);
  // Fewer spots than children: nobody is removed, and it says so.
  await staff(lead, 'PUT', 'after-school', { version: (await staff(lead, 'GET', 'after-school')).body.settings.version, spots: 30 });
  const over = await spots();
  assert.deepEqual([over.taken, over.free, over.words], [31, 0, '31 of 30. Nobody is removed. Sign-up is closed.']);
  assert.equal(mostAtOnce([{ from: null, to: '2027-01-29' }, { from: '2027-02-01', to: null }, { from: null, to: null }], '2027-01-11'), 2);
});

test('an offer holds the spot for 48 hours, and a press just before the end still joins', async () => {
  await clear(29);
  const one = await offered();
  assert.equal(one.reply.status, 200);
  assert.match(one.reply.body.link, /^https:\/\/goninja\.net\/after-school-join#[0-9a-f]{64}$/);
  assert.equal(one.reply.body.copyWords, `Hi Robin, a spot opened for Riley in After School at Go Ninja Waunakee. It is held until Wednesday, January 13 at 12:00 PM. Join here: ${one.reply.body.link}`);
  const before = at(47 + 59 / 60), after = at(48 + 1 / 60);
  assert.deepEqual([(await spots(before)).taken, (await spots(before)).offers, (await line(owner, before))[0].state, (await site('POST', 'offer', { code: one.code }, before)).body.state], [30, 1, 'offered', 'held']);
  assert.deepEqual([(await spots(after)).taken, (await spots(after)).ranOut, (await line(owner, after))[0].state, (await site('POST', 'offer', { code: one.code }, after)).body], [29, 1, 'ran_out', { state: 'ran_out' }]);
  const press = joinBody({ code: one.code, startsOn: '2027-02-01', terms: { agreed: true, weeklyCents: 12900, signupCents: 10000, firstBillOn: '2027-02-02' } });
  assert.deepEqual(code(await site('POST', 'join', { ...press, key: newKey() }, after)), [409, 'offer_ran_out']);
  // While the card is being saved the offer ends. The spot stays held, and nobody else gets it.
  cards.next = [async () => {
    const meanwhile = await spots(after);
    assert.deepEqual([meanwhile.taken, meanwhile.free, (await line(owner, after))[0].state], [30, 0, 'joining']);
    assert.deepEqual(code(await staff(front, 'POST', 'after-school/students', addBody({ ...other('Avery'), startsOn: '2027-02-01', firstBillOn: '2027-02-02' }), after)), [409, 'full']);
  }];
  const joined = await site('POST', 'join', press, before);
  assert.deepEqual([joined.status, joined.body.state, joined.body.card], [200, 'joined', 'Visa ending 1111']);
  assert.deepEqual([(await spots(at(200))).taken, (await line(owner, at(200)))[0].state], [30, 'joined']);
  assert.deepEqual((await site('POST', 'offer', { code: one.code }, after)).body, { state: 'joined' });
});

test('an offer that ran out can be made again with a new link, and taking one back keeps the place in line', async () => {
  await clear(28);
  const first = await offered(), late = at(49);
  const again = await staff(front, 'POST', `after-school/${first.id}`, { action: 'offer', version: (await line(owner, late))[0].version, startsOn: '2027-02-01' }, late);
  assert.equal(again.status, 200);
  assert.deepEqual(code(await site('POST', 'offer', { code: first.code }, late)), [404, 'not_found']);
  await staff(front, 'POST', 'after-school/waitlist', waitBody(other('Avery')), at(50));
  const back = await staff(front, 'POST', `after-school/${first.id}`, { action: 'take_back', version: again.body.row.version }, at(51));
  assert.deepEqual([back.body.row.state, back.body.row.place], ['waiting', 1]);
  assert.deepEqual(code(await site('POST', 'offer', { code: again.body.link.split('#')[1] }, at(51))), [404, 'not_found']);
  // The later family needs a reason. The first one does not.
  const rows = await line(owner, at(51)), avery = rows.find(row => row.first === 'Avery');
  assert.deepEqual([avery.place, code(await staff(front, 'POST', `after-school/${avery.id}`, { action: 'offer', version: avery.version, startsOn: '2027-02-01' }, at(51)))], [2, [400, 'reason_needed']]);
  assert.equal((await staff(front, 'POST', `after-school/${avery.id}`, { action: 'offer', version: avery.version, startsOn: '2027-02-01', reason: 'Riley wants to wait' }, at(51))).status, 200);
  assert.deepEqual(code(await staff(front, 'POST', `after-school/${avery.id}`, { action: 'remove', version: avery.version }, at(52))), [409, 'changed']);
  const gone = await staff(front, 'POST', `after-school/${first.id}`, { action: 'remove', version: back.body.row.version, why: 'Found another program' }, at(52));
  assert.deepEqual([gone.body.row.state, (await line(owner, at(52))).length], ['removed', 1]);
});

test('no older bill changes, not by a new brother or sister and not by the migration', async () => {
  await clear(0);
  const milo = await student({ first: 'Milo', last: 'Alder', email: 'robin@example.test' }), away = await student({ first: 'Ivy' });
  // One card that was never marked as the one to use. It pays for Milo today.
  await w.pool.query('update payment_profiles set is_default = false where family_id = $1', [milo.family]);
  const was = await bills(), paid = await payers();
  assert.equal(paid.get(milo.schedule)![3], 'charge');
  const link = await offered({ saysSibling: true });
  const joined = await site('POST', 'join', joinBody({ code: link.code, startsOn: '2027-02-01', saysSibling: true, terms: { agreed: true, weeklyCents: 11900, signupCents: 10000, firstBillOn: '2027-02-02' } }));
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  const done = await staff(front, 'POST', 'after-school/students', addBody({ requestId: link.id, startsOn: '2027-02-01', firstBillOn: '2027-02-02', weeklyCents: 11900 }));
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.equal((await w.one('select family_id::text as id from members where id = $1', [done.body.memberId])).id, milo.family);
  const now = await bills();
  assert.deepEqual(now.filter(one => was.some(old => old.id === one.id)), was);
  assert.equal(now.length, was.length + 1);
  assert.deepEqual([...await payers()].filter(([id]) => paid.has(id)), [...paid]);
  assert.match(done.body.card.words, new RegExp(`Visa ending ${milo.profile.slice(-4)} pays`));
  assert.equal((await w.rows('select 1 from payment_profiles where family_id = $1', [milo.family])).length, 2);
  assert.equal((await w.one('select ends_on::text as on from memberships where id = $1', [away.membership])).on, '2027-06-09');
  const settings = await w.rows('select * from gn_after_school');
  const file = readFileSync(new URL('../migrations/257_after_school_spots.sql', import.meta.url), 'utf8');
  await w.pool.query(file); await w.pool.query(file);
  assert.deepEqual([await bills(), await w.rows('select * from gn_after_school')], [now, settings]);
});

test('the first bill is $229, the next $129, the last one on June 8, and a declined first one is still $229', async () => {
  await clear(0);
  const reply = await staff(front, 'POST', 'after-school/students', addBody({ care, child: riley }));
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  const { membershipId, memberId } = reply.body;
  assert.deepEqual([reply.body.firstPaymentCents, reply.body.lastDay, reply.body.card.onFile], [22900, '2027-06-09', false]);
  const membership = await w.one(`select status::text as status, biller::text as biller, started_on::text as a, ends_on::text as b, (select amount_cents from plans where id = plan_id) as plan from memberships where id = $1`, [membershipId]);
  assert.deepEqual(membership, { status: 'active', biller: 'lvlup', a: '2027-01-13', b: '2027-06-09', plan: 12900 });
  const { family_id: family } = await w.one('select family_id::text as family_id from members where id = $1', [memberId]);
  await w.card(family, 'goninja_waunakee', '81999001');
  const fee = (cents: number) => Math.round(cents * 0.029);
  assert.deepEqual(await dueCents(membershipId, '2027-01-18'), []);
  assert.deepEqual(await dueCents(membershipId, '2027-01-19'), [['2027-01-19', 'charge', null, 22900, fee(22900)]]);
  // The last GymDesk payments are in the CRM, as on the first billing day.
  await w.startOn('goninjaW', '2026-12-29');
  w.answers.set('81999001', ['decline']);
  const mine = () => w.charges.filter(one => one.profile === '81999001').map(one => [one.at, one.cents]);
  await w.through('2027-01-18', '2027-01-21');
  assert.deepEqual(mine(), [['2027-01-19', 22900 + fee(22900)]]);
  await w.through('2027-01-22', '2027-06-30');
  const all = mine();
  assert.deepEqual(all.slice(0, 3), [['2027-01-19', 23564], ['2027-01-22', 23564], ['2027-01-26', 13274]]);
  assert.deepEqual([all.at(-1), all.length], [['2027-06-08', 13274], 22]);
  assert.ok(all.slice(2).every(one => one[1] === 13274));
  // What the family told us is on the child.
  const kid = await w.one('select allergies, emergency_name, school, grade, pickup from gn_kids where member_id = $1', [memberId]);
  assert.deepEqual([kid.allergies, kid.emergency_name, kid.school, kid.grade, kid.pickup[0].name], ['Peanuts', 'Lee Alder', 'Oak Elementary', '3rd', 'Dana Alder']);
});

test('$129, $119, $109, and another price only from a manager with a reason', async () => {
  await clear(0);
  const milo = await student({ first: 'Milo', last: 'Alder', email: 'robin@example.test' });
  const ask = (body: Record<string, unknown>, who = front) => staff(who, 'POST', 'after-school/quote', { startsOn: '2027-01-13', ...body });
  const plain = (await ask({ ...other('Avery') })).body;
  assert.deepEqual([plain.weeklyCents, plain.why, plain.words, plain.firstBillOn, plain.firstPaymentCents, plain.cardFeeCents, plain.lastBillOn, plain.family.state], [12900, [], '$129 a week. The usual price.', '2027-01-19', 22900, 664, '2027-06-08', 'new']);
  assert.equal(plain.weeklyCents, AFTERSCHOOL_STANDARD_CENTS);
  const sibling = (await ask({ child: riley, parent: robin })).body;
  assert.deepEqual([sibling.weeklyCents, sibling.words, sibling.family.familyId], [11900, '$119 a week. Milo is in After School.', milo.family]);
  await w.kid({ family: milo.family, location: 'waunakee', name: 'Riley', card: false });
  const both = (await ask({ child: riley, parent: robin })).body;
  assert.deepEqual([both.weeklyCents, both.why, both.words], [10900, ['lvlup', 'sibling'], '$109 a week. Riley is an LVLUP member, and Milo is in After School.']);
  await w.pool.query('update memberships set status = \'cancelled\' where id = $1', [milo.membership]);
  const member = (await ask({ child: riley, parent: robin })).body;
  assert.deepEqual([member.weeklyCents, member.words], [AFTERSCHOOL_LVLUP_CENTS, '$119 a week. Riley is an LVLUP member.']);

  const add = (over: Record<string, unknown>, who = front) => staff(who, 'POST', 'after-school/students', addBody({ ...other('Avery'), ...over }));
  assert.deepEqual(code(await add({ weeklyCents: 9900, priceReason: 'Asked nicely' })), [403, 'price_needs_manager']);
  assert.deepEqual(code(await add({ signupCents: 0, priceReason: 'Came back' })), [403, 'price_needs_manager']);
  const stale = await add({ weeklyCents: 11900 });
  assert.deepEqual([code(stale), stale.body.quote.weeklyCents], [[409, 'price_changed'], 12900]);
  assert.deepEqual(code(await add({ weeklyCents: 9900 }, lead)), [409, 'price_changed']);
  const made = await add({ weeklyCents: 9900, signupCents: 0, priceReason: 'Staff child' }, lead);
  assert.deepEqual([made.status, made.body.weeklyCents, made.body.firstPaymentCents], [201, 9900, 9900]);
  assert.deepEqual((await dueCents(made.body.membershipId, '2027-01-19')).map(one => one[3]), [9900]);
  assert.equal((await w.rows('select 1 from scheduled_payment_overrides')).length, 0);
  assert.match((await w.one(`select detail->>'text' as text from audit_log where action = 'gn_after_school_added'`)).text, /\$99 a week \(Staff child\), first payment Jan 19, 2027, no signup fee/);
});

test('days: a first bill is a Tuesday, a first day is a school day before the end of the year', async () => {
  await clear(0);
  const add = (over: Record<string, unknown>) => staff(front, 'POST', 'after-school/students', addBody(over)).then(code);
  assert.deepEqual(await add({ startsOn: '2027-01-16' }), [400, 'bad_date']);
  assert.deepEqual(await add({ startsOn: '2027-06-10' }), [400, 'after_last_day']);
  assert.deepEqual(await add({ startsOn: '2026-12-01' }), [400, 'bad_date']);
  assert.deepEqual(await add({ firstBillOn: '2027-01-20' }), [400, 'not_a_bill_day']);
  assert.deepEqual(await add({ firstBillOn: '2027-06-15' }), [400, 'after_last_day']);
  assert.deepEqual(await add({ child: { ...riley, birthDate: '2025-01-01' } }), [400, 'bad_birth_date']);
  assert.deepEqual(await add({ parent: { ...robin, email: '' } }), [400, 'bad_email']);
  assert.deepEqual(await add({ note: CARD }), [400, 'no_card_numbers']);
  assert.equal((await staff(front, 'POST', 'after-school/quote', { child: riley, startsOn: '2027-01-12' })).body.firstBillOn, '2027-01-12');
  assert.equal((await staff(front, 'POST', 'after-school/quote', { child: riley, startsOn: '2027-01-06' })).body.firstBillOn, '2027-01-12');
  assert.equal((await w.rows('select 1 from memberships')).length, 0);
});

test('a second press adds nobody twice, a family is never guessed, and a child is in After School once', async () => {
  await clear(0);
  const press = addBody(), one = await staff(front, 'POST', 'after-school/students', press), two = await staff(front, 'POST', 'after-school/students', press);
  assert.deepEqual([one.status, two.status, two.body.membershipId], [201, 201, one.body.membershipId]);
  assert.deepEqual(code(await staff(front, 'POST', 'after-school/students', { ...press, startsOn: '2027-01-14' })), [409, 'key_used']);
  assert.deepEqual(code(await staff(front, 'POST', 'after-school/students', addBody({ weeklyCents: 12900 }))), [409, 'already_in']);
  assert.equal((await w.rows('select 1 from memberships')).length, 1);
  // Only the phone number is the same: staff say which family.
  const kai = { child: { ...riley, first: 'Kai' }, parent: { name: 'Sam Birch', email: 'sam@example.test', phone: '(608) 555-0123' } };
  const which = await staff(front, 'POST', 'after-school/students', addBody(kai));
  assert.deepEqual([code(which), which.body.choices.map((row: any) => [row.name, row.hint])], [[409, 'choose_family'], [['Robin Alder', 'Children: Riley']]]);
  assert.deepEqual(code(await staff(front, 'POST', 'after-school/students', addBody({ ...kai, familyId: '00000000-0000-4000-8000-000000000001' }))), [404, 'not_found']);
  const fresh = await staff(front, 'POST', 'after-school/students', addBody({ ...kai, newFamily: true }));
  assert.equal(fresh.status, 201);
  const families = await w.rows('select distinct family_id from members');
  assert.equal(families.length, 2);
  assert.equal((await w.one(`select phone from guardians where email = 'sam@example.test'`)).phone, '(608) 555-0123');
});

test('a Movement Academy child can join, and leaving After School leaves Movement Academy alone', async () => {
  await clear(0);
  const plan = await w.plan('goninjaW', 'Movement Academy', 15900);
  const one = await w.kid({ location: 'goninjaW', name: 'Riley', planName: 'Movement Academy', cents: 15900, dueOn: '2027-02-01', card: false });
  await w.pool.query(`update members set last_name = 'Alder', birth_date = '2018-05-02' where id = $1`, [one.member]);
  await w.pool.query(`update memberships set plan_id = $2 where id = $1`, [one.membership, plan]);
  await w.pool.query(`update guardians set email = 'robin@example.test' where id = (select guardian_id from guardian_families where family_id = $1)`, [one.family]);
  const move = async () => [await w.one('select status::text as status, ends_on::text as ends_on from memberships where id = $1', [one.membership]), (await bills()).find(row => row.membership_id === one.membership)];
  const was = await move();
  const added = await staff(front, 'POST', 'after-school/students', addBody());
  assert.deepEqual([added.status, added.body.memberId], [201, one.member]);
  assert.deepEqual(code(await staff(front, 'POST', 'after-school/leave', { memberId: one.member, lastDay: '2027-01-29' })), [400, 'reason_needed']);
  const left = await staff(front, 'POST', 'after-school/leave', { memberId: one.member, lastDay: '2027-01-29', reason: 'Moving away' });
  assert.deepEqual([left.status, left.body.freeFrom], [200, '2027-01-30']);
  assert.deepEqual(await move(), was);
  assert.equal((await w.one('select ends_on::text as on from memberships where id = $1', [added.body.membershipId])).on, '2027-01-29');
  await w.pool.query(`update imported_billing_schedules set crm_next_bill_on = '2027-02-02' where membership_id = $1`, [added.body.membershipId]);
  assert.deepEqual((await dueCents(added.body.membershipId, '2027-02-02')).filter(row => row[1] === 'charge'), []);
  // Over already: it ends now, and the child stays in Movement Academy.
  await clear(0);
  const past = await student({ first: 'Milo' });
  assert.equal((await staff(front, 'POST', 'after-school/leave', { memberId: past.member, lastDay: '2027-01-08', reason: 'Left last week' })).body.freeFrom, '2027-01-11');
  assert.deepEqual([(await spots()).taken, (await w.one('select status::text as status from members where id = $1', [past.member])).status], [0, 'cancelled']);
  assert.deepEqual(code(await staff(front, 'POST', 'after-school/leave', { memberId: past.member, lastDay: '2027-01-08', reason: 'Again' })), [404, 'not_found']);
  // One bill for two: this page does not pull it apart.
  const pair = await student({ first: 'Ivy' }), twin = await w.kid({ family: pair.family, location: 'goninjaW', name: 'Kai', schedule: false, card: false });
  await w.pool.query('delete from membership_members where membership_id = $1', [twin.membership]);
  await w.pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [pair.membership, twin.member]);
  for (const lastDay of ['2027-01-29', '2027-01-08']) assert.deepEqual(code(await staff(front, 'POST', 'after-school/leave', { memberId: pair.member, lastDay, reason: 'Moving' })), [409, 'shared']);
});

test('the website says the same to everybody, and never a number', async () => {
  await clear(0);
  await student({ first: 'Milo', last: 'Alder', email: 'robin@example.test' });
  const status = await site('GET', 'status');
  assert.deepEqual([status.body.on, status.body.state, status.body.waitlist, status.body.weeklyCents, status.body.signupCents, status.body.cardFeeWords, status.body.firstStartOn, status.body.lastStartOn], [true, 'open', true, 12900, 10000, 'plus a 2.9% card fee', '2027-01-12', '2027-02-10']);
  const known = await site('POST', 'waitlist', waitBody({ child: { ...riley, first: 'Milo', birthDate: '2018-03-04' } })), unknown = await site('POST', 'waitlist', waitBody({ child: { ...riley, first: 'Milo', last: 'Birch' }, parent: { ...robin, email: 'x@example.test' } }), at(1));
  const again = await site('POST', 'waitlist', waitBody({ child: { ...riley, first: 'Milo', last: 'Birch' }, parent: { ...robin, email: 'y@example.test' } }), at(2));
  assert.deepEqual([known, unknown, again], Array(3).fill({ status: 200, body: { ok: true, first: 'Milo' } }));
  const rows = await line();
  assert.deepEqual(rows.map(row => [row.place, row.last, row.alreadyIn, row.parent.email]), [[1, 'Alder', true, 'robin@example.test'], [2, 'Birch', false, 'x@example.test']]);
  // With somebody in line it is not open, though there are many spots. And nothing says how many.
  const shut = await site('GET', 'status');
  assert.equal(shut.body.state, 'full');
  const words = JSON.stringify([shut.body, known.body, await site('POST', 'offer', { code: 'f'.repeat(64) })]);
  assert.doesNotMatch(words, /"(taken|free|limit|spots|place|waiting|count|students)"/);
  // Joining as a child who is here already looks like any other.
  await w.pool.query('delete from gn_after_school_requests');
  const joined = await site('POST', 'join', joinBody({ child: { ...riley, first: 'Milo', birthDate: '2018-03-04' } }));
  assert.deepEqual([joined.status, joined.body.state], [200, 'joined']);
  assert.equal((await line())[0].alreadyIn, true);
  assert.deepEqual(code(await staff(front, 'POST', 'after-school/students', addBody({ requestId: (await line())[0].id, child: { ...riley, first: 'Milo', birthDate: '2018-03-04' }, weeklyCents: 12900 }))), [409, 'already_in']);
  // Somebody else typed the same child: nothing is given away.
  const stranger = await site('POST', 'join', joinBody({ child: { ...riley, first: 'Milo', birthDate: '2018-03-04' }, parent: { ...robin, email: 'stranger@example.test' } }));
  assert.deepEqual([code(stranger), /robin|Alder/i.test(JSON.stringify(stranger.body))], [[409, 'text_us'], false]);
});

test('a card that is refused, an answer that is lost, two presses, a wrong code, and an old one', async () => {
  await clear(29);
  cards.next = ['refuse'];
  const refused = await site('POST', 'join', joinBody());
  assert.deepEqual([code(refused), refused.body.error.message], [[402, 'card_refused'], 'That card could not be saved. Check it, or use another card. Nothing was charged.']);
  assert.deepEqual([(await spots()).free, (await line()).length], [1, 0]);
  // The answer never came. The page asks with the same key and is told to take the card again.
  cards.next = ['drop'];
  const press = joinBody(), lost = await site('POST', 'join', press);
  assert.deepEqual([code(lost), code(await site('POST', 'join', press))], [[409, 'card_again'], [409, 'card_again']]);
  // The answer was lost on the way back: the same press gives the first answer, and saves no second card.
  const good = joinBody(), first = await site('POST', 'join', good), saved = cards.asked.length, second = await site('POST', 'join', good);
  assert.deepEqual([second, cards.asked.length], [first, saved]);
  assert.deepEqual(code(await site('POST', 'join', { ...good, startsOn: '2027-01-14' })), [409, 'key_used']);
  // The same child and email from another press: it is saved already, and the card is not shown.
  const other = await site('POST', 'join', { ...joinBody(), key: newKey() });
  assert.deepEqual([other.status, other.body.state, other.body.card, cards.asked.length], [200, 'joined', '', saved]);
  assert.equal((await line()).length, 1);
  const row = await w.one('select * from gn_after_school_requests where status = \'joined\'');
  assert.equal(row.terms_text, 'I agree that Go Ninja charges this card every Tuesday: $129 plus a 2.9% card fee each week, from January 19, 2027 to June 8, 2027. The first payment also has the one-time $100 signup fee. If I already pay Go Ninja with another card or bank account, that one is charged instead. I will tell Go Ninja before my child stops coming.');
  assert.equal(row.terms_text, termsText({ weeklyCents: 12900, signupCents: 10000, firstBillOn: '2027-01-19', lastBillOn: '2027-06-08', feeWords: 'plus a 2.9% card fee' }));
  assert.deepEqual([row.waiver_signer, row.waiver_version, row.care.allergies, row.card_last4], ['Robin Alder', 'v1', 'Peanuts', '1111']);
  // Nothing was made for the family yet, and nothing was charged.
  assert.deepEqual([(await w.rows(`select 1 from guardians where email = 'robin@example.test'`)).length, w.charges.length, (await w.rows('select 1 from payment_profiles')).length], [0, 0, 0]);
  // Two presses while the card is saved: the second waits.
  await clear(0);
  const slow = joinBody();
  let during: any;
  cards.next = [async () => { during = await site('POST', 'join', slow); }];
  assert.equal((await site('POST', 'join', slow)).status, 200);
  assert.deepEqual(code(during), [409, 'still_saving']);
  // An offer whose card is refused is an offer again, with its own end.
  await clear(0);
  const link = await offered();
  cards.next = ['refuse'];
  const mine = { code: link.code, startsOn: '2027-02-01', terms: { agreed: true, weeklyCents: 12900, signupCents: 10000, firstBillOn: '2027-02-02' } };
  assert.deepEqual(code(await site('POST', 'join', joinBody(mine))), [402, 'card_refused']);
  assert.deepEqual([(await line())[0].state, (await line())[0].offer.until], ['offered', at(48).toISOString()]);
  assert.deepEqual(code(await site('POST', 'join', joinBody({ ...mine, startsOn: '2027-01-20' }))), [400, 'bad_date']);
  assert.equal((await site('POST', 'join', joinBody(mine))).status, 200);
  for (const wrong of ['', 'abc', 'f'.repeat(64), 7]) assert.deepEqual(code(await site('POST', 'offer', { code: wrong })), [404, 'not_found']);
  // Refused before the card company is asked.
  const asked = cards.asked.length;
  await w.pool.query('delete from gn_after_school_requests');
  for (const [over, want] of [
    [{ waiver: { agreed: false } }, 'must_sign'], [{ waiver: { agreed: true, version: 'v0', signerName: 'Robin Alder' } }, 'waiver_changed'], [{ terms: { agreed: false } }, 'must_agree'], [{ terms: { agreed: true, weeklyCents: 12900, signupCents: 0, firstBillOn: '2027-01-19' } }, 'price_changed'],
    [{ saysLvlup: true }, 'price_changed'], [{ startsOn: '2027-03-15' }, 'bad_date'], [{ startsOn: '2027-01-16' }, 'bad_date'], [{ child: { ...riley, school: CARD } }, 'card_not_allowed'], [{ care: {} }, 'allergies_needed'],
  ] as const) {
    const reply = await site('POST', 'join', joinBody(over as any));
    assert.equal(reply.body.error?.code, want);
    assert.match(reply.body.error.message, /Nothing was charged/);
  }
  assert.equal(cards.asked.length, asked);
});

test('finishing: the family agreed to less, so staff ask first; and the card and the answers go along', async () => {
  await clear(0);
  await site('POST', 'join', joinBody({ saysLvlup: true, terms: { agreed: true, weeklyCents: 11900, signupCents: 10000, firstBillOn: '2027-01-19' } }));
  const [row] = await line();
  assert.deepEqual([row.state, row.saysLvlup, row.joined.weeklyCents, row.joined.card], ['joined', true, 11900, 'Visa ending 1111']);
  const more = await staff(front, 'POST', 'after-school/students', addBody({ requestId: row.id }));
  assert.deepEqual([code(more), more.body.agreed], [[409, 'more_than_agreed'], { weeklyCents: 11900, signupCents: 10000, firstBillOn: '2027-01-19', sooner: false }]);
  const done = await staff(front, 'POST', 'after-school/students', addBody({ requestId: row.id, familySaidYes: true }));
  assert.deepEqual([done.status, done.body.card.words], [201, 'Visa ending 1111 pays.']);
  const saved = await w.one('select status, care, code, member_id::text as member from gn_after_school_requests where id = $1', [row.id]);
  assert.deepEqual(saved, { status: 'enrolled', care: null, code: null, member: done.body.memberId });
  const kid = await w.one('select allergies, waiver_on::text as waiver_on, waiver_note from gn_kids where member_id = $1', [done.body.memberId]);
  assert.deepEqual(kid, { allergies: 'Peanuts', waiver_on: '2027-01-11', waiver_note: 'Signed online by Robin Alder, waiver v1' });
  assert.deepEqual([(await line()).length, (await spots()).taken, (await spots()).toFinish], [0, 1, 0]);
});

test('the three emails go out once, and none with the switch off', async () => {
  await clear(0);
  const link = await offered();
  await site('POST', 'join', joinBody({ code: link.code, startsOn: '2027-02-01', terms: { agreed: true, weeklyCents: 12900, signupCents: 10000, firstBillOn: '2027-02-02' } }));
  assert.deepEqual(mails.map(mail => mail.subject), ['You are on the After School waitlist', 'A spot is open in After School', 'Your After School spot is saved']);
  for (const mail of mails) {
    const text = String(mail.text ?? mail.body);
    assert.match(text, /Questions\? Text \(608\) 200-5253, call \(608\) 602-4300, or email contact@letsgoninja\.com\./);
    assert.doesNotMatch(text, /LVLUP/i);
  }
  assert.match(String(mails[2].text ?? mails[2].body), /First payment: Tuesday, February 2\. \$229 plus the card fee: the first week \(\$129\) and the one-time signup fee \(\$100\)\.[^]*The last one is June 8, 2027\./);
  assert.equal(link.reply.body.emailed, 'sent');
  await clear(0, { email: false });
  assert.deepEqual([(await offered()).reply.body.emailed, mails.length], ['off', 0]);
});

test('each switch off: the website shows its notice, staff see the page of today, and only an owner turns it on', async () => {
  await clear(1, { staff: false });
  assert.deepEqual((await site('GET', 'status')).body, { on: false });
  for (const [path, body] of [['waitlist', waitBody()], ['join', joinBody()]] as const) assert.deepEqual(code(await site('POST', path, body)), [403, 'closed']);
  assert.equal((await site('GET', 'pay-config')).body.ready, false);
  const page = (await staff(lead, 'GET', 'after-school')).body, boss = (await staff(owner, 'GET', 'after-school')).body;
  assert.deepEqual([Object.keys(page).includes('spots'), page.may], [false, { facts: true, same: true, takeOffMayNot: true, pickupNames: true, money: true }]);
  assert.deepEqual([boss.spots, boss.settings.on, boss.may.switches, boss.may.add], [null, { staff: false, wait: false, join: false, email: false }, true, false]);
  for (const who of [front, lead, owner]) for (const [method, path] of [['POST', 'after-school/quote'], ['POST', 'after-school/students'], ['GET', 'after-school/waitlist'], ['POST', 'after-school/waitlist'], ['POST', 'after-school/leave'], ['POST', 'after-school/00000000-0000-4000-8000-000000000001']]) assert.deepEqual(code(await staff(who, method, path, addBody())), [404, 'not_on'], path);
  const put = async (who: any, body: any) => staff(who, 'PUT', 'after-school', { version: (await staff(owner, 'GET', 'after-school')).body.settings.version, ...body });
  assert.deepEqual(code(await put(lead, { on: { staff: true } })), [404, 'not_on']);
  assert.deepEqual(code(await put(owner, { on: { wait: true } })), [409, 'staff_first']);
  assert.equal((await put(owner, { on: { staff: true } })).status, 200);
  assert.deepEqual((await site('GET', 'status')).body, { on: false });
  assert.deepEqual(code(await put(lead, { on: { wait: true } })), [403, 'forbidden']);
  await w.pool.query(`update gn_settings set waiver_text = null, waiver_version = null where location_id = 'goninjaW'`);
  const notReady = await put(owner, { on: { join: true } });
  assert.deepEqual([code(notReady), notReady.body.joinNeeds], [[409, 'join_not_ready'], ['waiver']]);
  await w.pool.query(`update gn_settings set waiver_text = 'Words', waiver_version = 'v1' where location_id = 'goninjaW'`);
  const all = await put(owner, { on: { wait: true, join: true, email: true } });
  assert.deepEqual(all.body.settings.on, { staff: true, wait: true, join: true, email: true });
  // Sign-up off: a private link stops, and staff are told why there is none to send.
  const link = await offered();
  await put(owner, { on: { join: false } });
  assert.deepEqual([(await site('GET', 'status')).body.state, code(await site('POST', 'offer', { code: link.code }))], ['closed', [403, 'closed']]);
  const [row] = await line();
  assert.deepEqual(code(await staff(front, 'POST', `after-school/${row.id}`, { action: 'offer', version: row.version, startsOn: '2027-02-01' })), [409, 'join_off']);
  assert.deepEqual(code(await put(owner, { version: 'old', spots: 31 })), [409, 'changed']);
  // Staff off takes the rest along.
  assert.deepEqual((await put(owner, { on: { staff: false } })).body.settings.on, { staff: false, wait: false, join: false, email: false });
});

test('who may do what', async () => {
  await clear(1);
  const row = (await staff(front, 'POST', 'after-school/waitlist', waitBody({ note: 'Call after 3' }))).body.row;
  const seen = (await line(coach))[0];
  assert.deepEqual([seen.first, seen.grade, seen.wantsOn, seen.parent, seen.note, seen.birthDate], ['Riley', '3rd', '2027-02-01', null, '', null]);
  assert.equal((await line(front))[0].parent.phone, '(608) 555-0123');
  const may = async (who: any) => { const { add, price, settings, switches } = (await staff(who, 'GET', 'after-school')).body.may; return [add, price, settings, switches]; };
  assert.deepEqual([await may(coach), await may(front), await may(lead), await may(ops), await may(owner)], [[false, false, false, false], [true, false, false, false], [true, true, true, false], [true, true, true, false], [true, true, true, true]]);
  const calls: Array<[string, string, Record<string, unknown>]> = [['POST', 'after-school/students', addBody()], ['POST', 'after-school/waitlist', waitBody()], ['POST', `after-school/${row.id}`, { action: 'remove', version: row.version }], ['POST', 'after-school/leave', {}], ['POST', 'after-school/quote', {}], ['PUT', 'after-school', { spots: 31 }]];
  for (const [method, path, body] of calls) assert.deepEqual(code(await staff(coach, method, path, body)), [403, 'forbidden'], path);
  assert.deepEqual(code(await staff(front, 'PUT', 'after-school', { spots: 31 })), [403, 'forbidden']);
  for (const who of [verona, lvlup]) for (const [method, path, body] of calls) assert.equal((await staff(who, method, path, body)).status, 404, path);
  for (const bad of [0, 201, 30.5, '30']) assert.deepEqual(code(await staff(lead, 'PUT', 'after-school', { version: (await staff(lead, 'GET', 'after-school')).body.settings.version, spots: bad })), [400, 'bad_spots']);
  assert.deepEqual(code(await staff(front, 'POST', 'after-school/constructor', {})), [404, 'not_found']);
});

test('the undo stops while anything is in use, and takes everything back when nothing is', async () => {
  await clear(1);
  const undo = readFileSync(new URL('../migrations/undo/257_after_school_spots.sql', import.meta.url), 'utf8');
  const run = async () => { const client = await w.pool.connect(); try { await client.query(undo); } catch (err) { await client.query('rollback'); throw err; } finally { client.release(); } };
  await assert.rejects(run(), /STOP: After School spots are turned on/);
  await staff(front, 'POST', 'after-school/waitlist', waitBody());
  await w.pool.query('update gn_after_school set staff_on = false, wait_on = false, join_on = false, email_on = false');
  await assert.rejects(run(), /STOP: families asked for a spot/);
  await w.pool.query('delete from gn_after_school_requests');
  await assert.rejects(run(), /STOP: After School emails went out/);
  await w.pool.query('truncate transactional_messages, outbound_message_log cascade');
  await run();
  // Without the tables the pages are as they are today, for every login and on the website.
  assert.deepEqual([(await staff(owner, 'GET', 'after-school')).body.settings, (await site('GET', 'status')).body, code(await staff(owner, 'GET', 'after-school/waitlist'))], [undefined, { on: false }, [404, 'not_on']]);
  await assert.rejects(w.pool.query(`insert into transactional_messages (kind, channel, idempotency_key, status) values ('after_school', 'email', 'one', 'sent')`), /kind_check/);
  await w.pool.query(`insert into transactional_messages (kind, channel, idempotency_key, status) values ('camp_confirmation', 'email', 'one', 'sent')`);
  await run();
  await w.pool.query(readFileSync(new URL('../migrations/257_after_school_spots.sql', import.meta.url), 'utf8'));
  assert.deepEqual(await w.rows('select spots, staff_on, wait_on, join_on, email_on, last_day::text as last_day from gn_after_school'), [{ spots: 30, staff_on: false, wait_on: false, join_on: false, email_on: false, last_day: '2027-06-09' }]);
});
