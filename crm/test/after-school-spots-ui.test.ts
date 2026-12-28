/** The After School page with spots: what staff see and press, on the real page scripts with an invented CRM. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ahead, id, ninja, no, spotsOn } from './gn-pages-fixtures.ts';
import { bootDesk } from './live-desk-harness.ts';

const words = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/&#39;/g, '’').replace(/\s+/g, ' ').replace(/ ([.,!?:])/g, '$1');
async function boot(as: any, hash = '#afterschool', more: Record<string, unknown> = {}) {
  const S = ninja({ ...(as ? { as } : {}), ...more });
  const desk = bootDesk(hash, S.answer, 1360, '', { lvlupStaffSide: JSON.stringify({ side: 'goninja', goninja: 'goninjaW' }) });
  await desk.settle();
  const press = async (act: string, one = '') => { desk.click('ak-s-' + act, one ? { 'data-id': one } : {}); await desk.settle(); };
  const type = (values: Record<string, string>) => Object.entries(values).forEach(([key, value]) => desk.typeInto('gk-f-sp_' + key, value));
  const tick = (key: string) => desk.fire('input', { target: { id: 'gk-f-sp_' + key, type: 'checkbox', checked: true, value: 'on', getAttribute: () => null, closest: () => null, matches: () => false, classList: { contains: () => false } } });
  const calls = (): Array<[string, any]> => as.calls.filter((one: any) => one.method !== 'GET').map((one: any) => [`${one.method} ${one.what ?? ''}`.trim(), one.body]);
  const text = () => words(desk.html());
  return { desk, press, type, tick, calls, text, html: () => desk.html(), has: (said: string) => assert.ok(text().includes(said), said + ' <- ' + text().slice(-1800)), hasNot: (said: string) => assert.equal(text().includes(said), false, said) };
}
const RILEY = { first: 'Riley', last: 'Alder', birthDate: '2018-05-02', school: 'Oak Elementary', grade: '3rd', pName: 'Robin Alder', pEmail: 'robin@example.test', pPhone: '(555) 010-0123' };

test('30 of 30, who is first in line, and the waitlist behind one press', async () => {
  const page = await boot(spotsOn());
  page.has('30 of 30 spots filled');
  page.has('Full. 29 students now · 1 starts later');
  page.has('First in line: Avery Birch, 2nd grade, wants to start');
  page.hasNot('Enroll a child');
  page.hasNot('Riley Alder, 8');
  await page.press('show');
  page.has('3 families, first come first');
  page.has('Riley Alder, 8');
  page.has('Robin Birch · (555) 010-0201 · avery@example.test');
  const over = await boot(spotsOn({ students: 30 }));
  over.has('31 of 30. Nobody is removed. Sign-up is closed.');
});

test('with spots off the page is as before, and only an owner sees where to turn it on', async () => {
  const off = { staff: false, wait: false, join: false, email: false };
  const lead = await boot(null), owner = await boot(spotsOn({ on: off, may: { add: false, price: false, settings: false, switches: true } }));
  lead.has('Enroll a child');
  lead.hasNot('spots filled');
  lead.hasNot('Leaving');
  owner.has('Spots and the waitlist are off.');
  owner.has('Enroll a child');
  await owner.press('settings');
  owner.has('Turn on the first one before this.');
  assert.match(owner.html(), /id="ak-s-switch-join"[^>]*disabled/);
  await owner.press('switch', 'staff');
  assert.deepEqual(owner.calls(), [['PUT', { version: '1', on: { staff: true } }]]);
});

test('Add a student: the price first, then one press. A lost answer keeps its key', async () => {
  let lost = true;
  const as = spotsOn({ students: 28, replies: { 'POST students': (body: any, A: any) => { if (lost) { lost = false; return no(500, 'broken', 'Broken.'); } delete A.replies['POST students']; return A.answer('POST', 'students', body); } } });
  const page = await boot(as);
  await page.press('add');
  page.type(RILEY);
  await page.press('quote');
  page.has('$129 a week. The usual price. The card fee is $3.74 more.');
  page.has('$229 plus the $6.64 card fee. That is the first week ($129) and the one-time signup fee ($100).');
  page.has('Add Riley');
  await page.press('save');
  page.has('We do not know if this was saved. Press the same button again. Nothing is saved twice.');
  await page.press('save');
  page.has('Riley is in After School from');
  page.has('No card yet. Add one before the first payment.');
  const [one, two] = as.calls.filter((call: any) => call.what === 'students').map((call: any) => call.body);
  assert.equal(one.key, two.key);
  assert.deepEqual([two.weeklyCents, two.signupCents, two.child, two.parent.email], [12900, 10000, { first: 'Riley', last: 'Alder', birthDate: '2018-05-02', school: 'Oak Elementary', grade: '3rd' }, 'robin@example.test']);
});

test('a change after the price asks for the price again, and another price needs a reason', async () => {
  const as = spotsOn({ students: 28 }), page = await boot(as);
  await page.press('add');
  page.type(RILEY);
  await page.press('quote');
  page.type({ startsOn: ahead(30) });
  await page.desk.settle();
  page.has('See the price');
  page.hasNot('Add Riley');
  await page.press('quote');
  await page.press('other');
  page.type({ weekly: '99' });
  await page.press('save');
  page.has('Write why this price.');
  page.type({ priceReason: 'Staff child' });
  page.tick('noFee');
  await page.press('save');
  const { weeklyCents, signupCents, priceReason } = page.calls().at(-1)![1];
  assert.deepEqual([weeklyCents, signupCents, priceReason], [9900, 0, 'Staff child']);
  const front = await boot(spotsOn({ students: 28, may: { add: true, price: false, settings: false, switches: false } }));
  await front.press('add');
  front.type(RILEY);
  await front.press('quote');
  front.hasNot('Use another price');
  front.hasNot('Settings See');
});

test('two families with the same phone: staff choose', async () => {
  const as: any = spotsOn({ students: 28 });
  as.replies = { 'POST quote': (body: any) => ({ status: 200, body: body.familyId ? as.quote({ family: { state: 'known', familyId: body.familyId, name: 'Robin Alder' }, weeklyCents: 11900, words: '$119 a week. Milo is in After School.' }) : as.quote({ family: { state: 'choose', choices: [{ familyId: id(1), name: 'Robin Alder', hint: 'Children: Milo' }] } }) }) };
  const page = await boot(as);
  await page.press('add');
  page.type(RILEY);
  await page.press('quote');
  page.has('Which family is this?');
  page.has('Children: Milo');
  await page.press('family', id(1));
  page.has('Robin Alder is on file');
  page.has('$119 a week. Milo is in After School.');
});

test('Finish shows what the family agreed to, and asks before more', async () => {
  const as: any = spotsOn({ students: 28 }), avery = as.rows[0];
  Object.assign(avery, { state: 'joined', joined: { at: ahead(-1) + 'T18:00:00.000Z', startsOn: ahead(8), weeklyCents: 11900, signupCents: 10000, firstBillOn: ahead(10), card: 'Visa ending 1111' } });
  as.replies = { 'POST students': (body: any, A: any) => { if (!body.familySaidYes) return no(409, 'more_than_agreed', 'More.', { agreed: { weeklyCents: 11900, signupCents: 10000 } }); delete A.replies['POST students']; return A.answer('POST', 'students', body); } };
  const page = await boot(as);
  page.has('Signed up online');
  await page.press('finish', avery.id);
  page.has('The family agreed to $119 a week and the $100 signup fee');
  await page.press('quote');
  await page.press('save');
  page.has('This is more than the family agreed to.');
  page.tick('yes');
  await page.press('save');
  page.has('Avery is in After School from');
  assert.equal(page.calls().at(-1)![1].requestId, avery.id);
  // The words about the card go along, so the server can say when another one pays by now.
  assert.equal(page.calls().at(-1)![1].cardWords, 'No card yet. Add one before the first payment.');
});

test('an offer: the words to copy, the reason for a later family, and taking it back', async () => {
  const as: any = spotsOn({ students: 28 }), page = await boot(as);
  await page.press('show');
  await page.press('offer', as.rows[1].id);
  page.has('1 family asked before Riley.');
  await page.press('close');
  await page.press('offer', as.rows[0].id);
  page.hasNot('asked before Avery');
  await page.press('saveoffer');
  page.has('The spot is held for Avery until');
  page.has('Emails are off. Send the family these words yourself.');
  page.has('Join here: https://goninja.net/after-school-join#');
  await page.press('close');
  page.has('Spot offered');
  await page.press('one', as.rows[0].id);
  await page.press('back');
  assert.deepEqual(page.calls().map(([call, body]: any) => [call, body.action, body.version]), [[`POST ${as.rows[0].id}`, 'offer', 'v1'], [`POST ${as.rows[0].id}`, 'take_back', 'v1']]);
  as.students = 29; // somebody else took the last spot meanwhile
  as.replies = { [`POST ${as.rows[0].id}`]: no(409, 'full', 'Full from Jan 21. Nothing was saved.', { spots: { ...as.spots(), taken: 30, free: 0, words: 'Full.' } }) };
  await page.press('offer', as.rows[0].id);
  await page.press('saveoffer');
  page.has('Full from Jan 21. Nothing was saved.');
  page.has('30 of 30 spots filled');
});

test('leaving: the page says when the spot is free and who is first', async () => {
  const as: any = spotsOn(), page = await boot(as);
  await page.press('leave', id(2001));
  page.has('Milo is leaving After School');
  page.type({ lastDay: ahead(20), reason: 'Moving away' });
  await page.press('saveleave');
  assert.deepEqual(page.calls(), [['POST leave', { memberId: id(2001), lastDay: ahead(20), reason: 'Moving away' }]]);
  page.has('Milo’s last day is');
  page.has('First in line: Avery Birch');
});

test('leaving, and set to come back: the page asks which, and sends the answer', async () => {
  const back = no(409, 'comes_back', 'Riley is set to come back. Nothing was saved.', { comesBack: { first: 'Milo', on: ahead(30) } });
  const as: any = spotsOn({ replies: { 'POST leave': (body: any, A: any) => (body.comesBack === undefined ? back : { status: 200, body: { lastDay: body.lastDay, freeFrom: ahead(6), backOn: body.comesBack ? ahead(30) : null, firstInLine: A.spots().firstInLine, spots: A.spots() } }) } });
  const page = await boot(as);
  await page.press('leave', id(2001));
  page.type({ lastDay: ahead(5), reason: 'A break' });
  await page.press('saveleave');
  page.has('Milo is set to come back on');
  page.has('Does Milo still come back?');
  page.type({ comesBack: 'yes' });
  await page.press('saveleave');
  assert.deepEqual(page.calls().map(([, body]: any) => body.comesBack), [undefined, true]);
  page.has('Milo is back on');
  page.hasNot('The spot is free from');
});

test('a child who was here before pays no signup fee, the page says why, and a manager can still charge it', async () => {
  const as: any = spotsOn({ students: 28 }), usual = as.quote;
  as.quote = () => usual({ signupCents: 0, firstPaymentCents: 12900, signupWords: 'The signup fee was paid on January 19, 2027. It is not charged again.' });
  const page = await boot(as);
  await page.press('add');
  page.type(RILEY);
  await page.press('quote');
  page.has('The signup fee was paid on January 19, 2027. It is not charged again.');
  page.has('No signup fee.');
  await page.press('other');
  page.has('Charge the $100 signup fee again');
  page.tick('feeAgain');
  page.type({ priceReason: 'New school year' });
  await page.press('save');
  assert.deepEqual([page.calls().at(-1)![1].signupCents, page.calls().at(-1)![1].priceReason], [10000, 'New school year']);
});

test('something typed is not thrown away by one press on Close', async () => {
  const page = await boot(spotsOn());
  await page.press('line');
  page.type({ first: 'Riley' });
  await page.press('close');
  page.has('What you typed is not saved.');
  await page.press('leave-form');
  page.has('Add to the waitlist');
});

test('Today says what needs a look, and a coach has no buttons', async () => {
  const as: any = spotsOn({ students: 27 });
  Object.assign(as.rows[0], { state: 'joined', joined: { at: ahead(-1) + 'T18:00:00.000Z', startsOn: ahead(8), weeklyCents: null, signupCents: null, firstBillOn: ahead(10), card: null } });
  Object.assign(as.rows[1], { state: 'ran_out', offer: as.offer({ link: null, copyWords: null, weeklyCents: null }) });
  const today = await boot(as, '#today');
  today.has('1 After School sign-up to finish');
  today.has('An After School offer ran out');
  as.may = { add: false, price: false, settings: false, switches: false };
  const coach = await boot(as);
  coach.has('of 30 spots filled');
  for (const said of ['Add a student', 'Finish', 'Offer it again', 'Offer the spot', 'Leaving']) coach.hasNot(said);
});

test('a waitlist that did not load can be tried again', async () => {
  const as: any = spotsOn({ students: 28, replies: { 'GET waitlist': no(500, 'broken', 'Broken.') } }), page = await boot(as);
  page.has('Try again');
  as.replies = {};
  await page.press('retry');
  await page.press('show');
  page.has('Avery Birch, 7');
});

const calledWith = (page: any) => page.calls().at(-1)![1];
test('the first payment: two days for the front desk, any Tuesday with a reason for a manager, and a new first day starts over', async () => {
  const front = await boot(spotsOn({ students: 28, may: { add: true, price: false, settings: false, switches: false } }));
  await front.press('add');
  front.type(RILEY);
  await front.press('quote');
  assert.equal((front.html().match(/<option value="20/g) || []).length, 2);
  front.hasNot('Another Tuesday');
  const page = await boot(spotsOn({ students: 28 }));
  await page.press('add');
  page.type(RILEY);
  await page.press('quote');
  page.type({ billPick: 'other' });
  await page.desk.settle();
  await page.press('save');
  page.has('Choose the Tuesday of the first payment.');
  page.type({ firstBillOn: '2027-03-02' });
  await page.press('save');
  page.has('Write why the first payment is on another day.');
  page.type({ billReason: 'Paid until March' });
  page.type({ startsOn: ahead(30) });
  await page.desk.settle();
  await page.press('quote');
  page.hasNot('Which Tuesday');
  page.type({ billPick: 'other' });
  page.type({ firstBillOn: '2027-03-02', billReason: 'Paid until March' });
  await page.press('save');
  assert.deepEqual([calledWith(page).firstBillOn, calledWith(page).billReason], ['2027-03-02', 'Paid until March']);
});

test('families who asked first, another plan, a camp day, and a child with the same name', async () => {
  const as: any = spotsOn({ students: 28 }), same = 'Riley Alder is in After School already, born March 4, 2018.';
  as.replies = { 'POST quote': () => ({ status: 200, body: as.quote({ askedBefore: 3, also: 'Movement Academy, $159 a month. Riley keeps it, and both are charged.', noSchool: 'Jan 18 has no After School. No School Day Camp is that day.', sameName: same }) }) };
  const page = await boot(as);
  await page.press('add');
  page.type(RILEY);
  await page.press('quote');
  page.has('Movement Academy, $159 a month. Riley keeps it, and both are charged.');
  page.has('No School Day Camp is that day. Check the first day.');
  page.has(same);
  assert.match(page.html(), /id="as-go"[^>]*disabled/);
  page.tick('another');
  await page.desk.settle();
  await page.press('quote');
  await page.press('save');
  page.has('Write why Riley goes first.');
  page.type({ lineReason: 'Staff child' });
  await page.press('save');
  assert.deepEqual([calledWith(page).anotherChild, calledWith(page).lineReason], [true, 'Staff child']);
});

test('Finish shows every answer and who signed, next to what is on file, and a payment that was missed', async () => {
  const as: any = spotsOn({ students: 28 }), avery = as.rows[0];
  Object.assign(avery, { state: 'joined', joined: { at: ahead(-9) + 'T18:00:00.000Z', startsOn: ahead(-3), weeklyCents: 12900, signupCents: 10000, firstBillOn: ahead(-1), card: 'Visa ending 1111' } });
  const told = { waits: true, parentName: 'Robin Birch', signer: 'Pat Lowell', signerOnFile: false, signerBarred: true, parentBarred: false, allergies: 'Bee stings', noAllergies: false, emergency: { name: 'Lee Birch', phone: '(555) 010-0301', relation: '' }, pickup: [{ name: 'Pat Lowell', phone: '(555) 010-0302', relation: 'Dad', barred: true }], mayNot: [{ name: 'Sam Reed', note: '' }],
    onFile: { parents: [{ name: 'Robin Birch', phone: '(555) 010-0201' }], allergies: ['Peanuts'], noAllergies: false, emergency: [], pickup: [{ name: 'Dana Birch', phone: '', relation: 'Aunt' }], mayNot: [{ name: 'Pat Lowell', note: 'Court paper in the file' }] } };
  as.replies = { 'POST quote': () => ({ status: 200, body: as.quote({ told, missed: [ahead(-1)] }) }), 'POST students': (body: any, A: any) => { delete A.replies['POST students']; const said = A.answer('POST', 'students', body); said.body.waits = true; return said; } };
  const page = await boot(as);
  page.has('was missed. Finish it today');
  await page.press('finish', avery.id);
  await page.press('quote');
  for (const said of ['Pat Lowell May NOT pick up Not a parent on file', 'Bee stings', 'Peanuts', 'Pat Lowell (Dad) (555) 010-0302 May NOT pick up', 'Sam Reed', 'Pat Lowell: Court paper in the file', 'Dana Birch (Aunt)', 'Lee Birch (555) 010-0301', 'This family is on file already.', 'Add this week ($129) to the first payment']) page.has(said);
  page.tick('addMissed');
  await page.desk.settle();
  page.has('$358 plus the card fee. That is the first week ($129), 1 missed week ($129) and the one-time signup fee ($100).');
  await page.press('save');
  assert.equal(calledWith(page).addMissed, true);
  page.has('Not everything counts yet.');
});

test('asked again on the website: staff see what is different, on the list and in Change', async () => {
  const as: any = spotsOn({ students: 28 });
  as.rows[0].askedAgain = [{ at: ahead(-1) + 'T18:00:00.000Z', join: false, changed: { email: 'new@example.test', wantsOn: ahead(30) } }];
  const page = await boot(as);
  await page.press('show');
  page.has('They typed another email new@example.test, first day');
  await page.press('one', as.rows[0].id);
  await page.press('change', as.rows[0].id);
  page.has('Once you press Save, this is gone.');
});

test('what was typed online is confirmed from the After School list too, in the words of After School', async () => {
  const S = ninja({ as: spotsOn() }), kid = S.after[0], one = { own: false, source: 'after_school', orderKidId: id(880), version: 'v1', at: ahead(-1) + 'T18:00:00.000Z', buyerName: 'Lee Fern', buyerPhone: '(555) 010-0303', pickup: [], mayNot: [], emergency: null, noAllergies: false, payer: { name: 'Lee Fern', phone: '(555) 010-0303', relation: '' }, tookOff: [], waiver: null, over: false };
  kid.told = [one];
  const desk = bootDesk('#afterschool', S.answer, 1360, '', { lvlupStaffSide: JSON.stringify({ side: 'goninja', goninja: 'goninjaW' }) });
  await desk.settle();
  desk.click('ak-told', { 'data-id': kid.memberId });
  await desk.settle();
  const said = words(desk.html());
  assert.match(said, /Lee Fern signed up online and typed this\./);
  assert.match(said, /Lee Fern, who signed up, can pick up/);
});
