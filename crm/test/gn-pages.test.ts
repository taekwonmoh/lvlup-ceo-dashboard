/** Today, After School, Camps and Parent Night Out of the Go Ninja side, against invented answers. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bootDesk } from './live-desk-harness.ts';
import { id, kid, ninja, no } from './gn-pages-fixtures.ts';

const saved = (goninja: string) => ({ lvlupStaffSide: JSON.stringify({ side: 'goninja', goninja }) });
const [NIGHT, FULL_NIGHT, OVER, WEEK] = [id(501), id(503), id(504), id(505)];
const MILO = id(2001);

async function boot(hash: string, more: any = {}, place = 'goninjaW', width = 1360) {
  const S = ninja(more);
  const desk = bootDesk(hash, S.answer, width, saved(place));
  await desk.settle();
  const text = (html = desk.html()) => html.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/&#39;|’/g, "'").replace(/\s+/g, ' ');
  const press = async (act: string, attrs: Record<string, string> = {}) => { desk.click(act, attrs); await desk.settle(); };
  const sent = () => S.calls.filter((row: any) => row.method !== 'GET' && row.path.startsWith('/v1/goninja/'));
  return { desk, S, text, press, sent, html: () => desk.html(), has: (words: string) => assert.ok(text().includes(words), words + ' <- ' + text().slice(-1500)) };
}
type Page = Awaited<ReturnType<typeof boot>>;
const openBox = (page: Page, key: string, sessionId: string) => page.desk.click('cd-spots', { 'data-key': key + '-' + sessionId, 'data-id': sessionId });
const typeSpots = (page: Page, key: string, sessionId: string, value: string) => page.desk.typeInto('cd-spots-' + key + '-' + sessionId, value);

test('the number of spots is on every date and is changed right there in three steps', async () => {
  for (const [hash, session] of [['#camps', WEEK], ['#nights', NIGHT]] as const) {
    const page = await boot(hash);
    assert.match(page.html(), new RegExp(`id="cd-n-l-${session}"[^>]*aria-label="\\d+ of 40 kids\\. Change the number of spots for `));
    openBox(page, 'l', session);
    assert.match(page.html(), new RegExp(`<input id="cd-spots-l-${session}"[^>]*inputmode="numeric"[^>]*value="40"`));
    typeSpots(page, 'l', session, '45');
    await page.press('cd-save', { 'data-key': 'l-' + session });
    assert.deepEqual(page.sent().map((row: any) => [row.path, row.body]), [[`/v1/goninja/sessions/${session}/spots`, { was: 40, spots: 45 }]]);
    page.has('Changed from 40 to 45 by Sam Test, 4:10 PM.');
    page.has('of 45 kids');
  }
});

test('a number under the kids signed up says so before and after Save, and removes nobody', async () => {
  const page = await boot('#camps/' + WEEK);
  const words = '31 kids are signed up. Nobody is removed. Sign-up is closed.';
  assert.equal(page.text().includes(words), false);
  openBox(page, 'r', WEEK);
  typeSpots(page, 'r', WEEK, '20');
  page.has(words);
  assert.equal(page.sent().length, 0);
  await page.press('cd-save', { 'data-key': 'r-' + WEEK });
  page.has('31 of 20 kids');
  page.has(words);
  assert.equal((page.html().match(/id="cd-spot-/g) || []).length, 31);
  assert.match(page.html(), /id="cd-add"[^>]*disabled/);
  page.has('Changes to the number (1)');
});

test('one kid over reads as one kid, and the last spot reads as full', async () => {
  const page = await boot('#camps', {}, 'goninjaV');
  const week = id(507);
  openBox(page, 'l', week);
  typeSpots(page, 'l', week, '0');
  page.has('1 kid is signed up. Nobody is removed. Sign-up is closed.');
  typeSpots(page, 'l', week, '1');
  page.has('Full. Sign-up is closed.');
});

test('two people at once: the typed number stays, the new number is shown, and the next Save is against it', async () => {
  const page = await boot('#camps');
  openBox(page, 'l', WEEK);
  typeSpots(page, 'l', WEEK, '50');
  page.S.sessions.find((row: any) => row.base.id === WEEK).base.spots = 38;
  await page.press('cd-save', { 'data-key': 'l-' + WEEK });
  page.has('Somebody changed this to 38 just now. Press Save again to change it to 50.');
  assert.match(page.html(), new RegExp(`id="cd-spots-l-${WEEK}"[^>]*value="50"`));
  await page.press('cd-save', { 'data-key': 'l-' + WEEK });
  assert.deepEqual(page.sent().map((row: any) => row.body), [{ was: 40, spots: 50 }, { was: 38, spots: 50 }]);
  page.has('Changed from 38 to 50 by Sam Test');
});

test('no answer: the page does not guess, keeps the number, and Save sends the same change again', async () => {
  const path = `POST /v1/goninja/sessions/${WEEK}/spots`;
  const page = await boot('#camps', { replies: { [path]: { status: 0, body: null } } });
  openBox(page, 'l', WEEK);
  typeSpots(page, 'l', WEEK, '44');
  await page.press('cd-save', { 'data-key': 'l-' + WEEK });
  page.has('We do not know if this was saved. Press Save again. It will not save twice.');
  page.S.replies = {};
  await page.press('cd-save', { 'data-key': 'l-' + WEEK });
  assert.deepEqual(page.sent().map((row: any) => row.body), [{ was: 40, spots: 44 }, { was: 40, spots: 44 }]);
  page.has('Changed from 40 to 44');
});

test('Save is off while it saves, and a word is not a number', async () => {
  let done: (value: unknown) => void = () => {};
  const page = await boot('#camps', { replies: { [`POST /v1/goninja/sessions/${WEEK}/spots`]: () => new Promise((resolve) => { done = () => resolve(no(409, 'over', 'This date is over.')); }) } });
  openBox(page, 'l', WEEK);
  for (const wrong of ['', '12a', '-4', '4.5', '501']) {
    typeSpots(page, 'l', WEEK, wrong);
    await page.press('cd-save', { 'data-key': 'l-' + WEEK });
    page.has('Type a whole number from 0 to 500.');
  }
  assert.equal(page.sent().length, 0);
  typeSpots(page, 'l', WEEK, '41');
  await page.press('cd-save', { 'data-key': 'l-' + WEEK });
  await page.press('cd-save', { 'data-key': 'l-' + WEEK });
  assert.equal(page.sent().length, 1);
  assert.match(page.html(), new RegExp(`id="cd-save-l-${WEEK}"[^>]*disabled`));
  done(null);
  await page.desk.settle();
  page.has('This date is over.');
});

test('a list that is read again while somebody types leaves the number and the box alone', async () => {
  const page = await boot('#camps');
  openBox(page, 'l', WEEK);
  typeSpots(page, 'l', WEEK, '77');
  page.S.sessions.find((row: any) => row.base.id === WEEK).base.spots = 39;
  await page.press('cd-retry');
  assert.match(page.html(), new RegExp(`id="cd-spots-l-${WEEK}"[^>]*value="77"`));
  page.desk.click('cd-cancel', { 'data-key': 'l-' + WEEK });
  page.has('31 of 39 kids');
});

test('any login on this side can press the number, and the server decides', async () => {
  const page = await boot('#nights', { who: { role: 'staff', platformRole: 'instructor' }, spots: false, may: { facts: false, takeOffMayNot: false, money: false }, replies: { [`POST /v1/goninja/sessions/${NIGHT}/spots`]: no(403, 'forbidden', 'Your login cannot change this.') } });
  openBox(page, 'l', NIGHT);
  typeSpots(page, 'l', NIGHT, '30');
  await page.press('cd-save', { 'data-key': 'l-' + NIGHT });
  page.has('Your login cannot change this.');
  assert.equal(/Paid in GymDesk|\$70/.test(page.text()), false);
});

test('a full night takes no sign-up, and its number is still changed there', async () => {
  const page = await boot('#nights/' + FULL_NIGHT);
  page.has('12 of 12 kids');
  page.has('Full. Sign-up is closed.');
  assert.match(page.html(), /id="cd-add"[^>]*disabled/);
  assert.match(page.html(), new RegExp(`id="cd-n-r-${FULL_NIGHT}"`));
});

test('a missing fact says "Nothing on file". The word "None" is on no page', async () => {
  for (const hash of ['#today', '#afterschool', '#camps', '#nights', '#camps/' + OVER]) {
    const page = await boot(hash);
    assert.equal(/\bNone\b/i.test(page.text().replace(/none of/gi, '')), false, hash);
    assert.match(page.text(), /Nothing on file|nothing on file/, hash);
  }
  const page = await boot('#afterschool');
  page.has('No allergies. A parent told us on Jan 5.');
  page.has('Robin Fern (parent), Dana Fern (Aunt)');
  page.has('May NOT pick up: Pat Fern');
  page.has('Robin Park (parent). Others: Nothing on file');
});

test('check in, then picked up by a name on the list, then undo', async () => {
  const page = await boot('#afterschool');
  await page.press('gk-here', { 'data-key': 'after_school-' + MILO });
  if (!page.sent().length) assert.fail('the Check in button did not send: ' + /<button[^>]*gk-here[^>]*>/.exec(page.html())?.[0]);
  assert.deepEqual(page.sent()[0].body, { program: 'after_school', memberId: MILO });
  page.has('Here since 3:10 PM');
  await page.press('gk-pick', { 'data-key': 'after_school-' + MILO });
  page.has('Who is picking up Milo?');
  const by = [...page.html().matchAll(/<button[^>]*data-act="gk-by"[^>]*>/g)].map((row) => row[0]);
  assert.equal(by.length, 2); // Pat Fern, who may not, is no button
  await page.press('gk-by', Object.fromEntries([...by[1].matchAll(/(data-[\w-]+)="([^"]*)"/g)].map((row) => [row[1], row[2]])));
  assert.deepEqual(page.sent()[1].body, { name: 'Dana Fern', parentSaidYes: false });
  page.has('Picked up 4:55 PM by Dana Fern');
  page.has('Saved by Sam Test');
  await page.press('gk-undo-left', { 'data-key': 'after_school-' + MILO });
  assert.deepEqual(page.sent()[2].body, { what: 'left' });
  page.has('Here since 3:10 PM');
});

test('a name on the "may not" list stops the pickup in words, and a stranger needs the parent\'s yes', async () => {
  const page = await boot('#afterschool');
  const key = { 'data-key': 'after_school-' + MILO };
  await page.press('gk-here', key);
  await page.press('gk-pick', key);
  await page.press('gk-other-open');
  page.desk.typeInto('gk-other', 'Pat Fern');
  await page.press('gk-other-save');
  page.has('Pat Fern may NOT pick up Milo. Do not let Milo leave. Call the parent.');
  page.desk.typeInto('gk-other', 'Kim Vale');
  await page.press('gk-other-save');
  page.has("Kim Vale is not on Milo's pickup list. Call the parent first.");
  assert.equal(page.S.after[0].visit.leftAt, null);
});

test('After School is Waunakee only', async () => {
  const page = await boot('#today', {}, 'goninjaV');
  assert.equal(page.text().includes('After-school kids'), false);
  assert.equal(page.S.calls.some((row: any) => row.path === '/v1/goninja/after-school'), false);
  const list = await boot('#afterschool', {}, 'goninjaV');
  assert.match(list.text(), /only in Waunakee|Waunakee/);
  assert.equal(list.text().includes('Milo Fern'), false);
});

test('a declined card has words and an icon, and money is left out for a login that may not see it', async () => {
  const page = await boot('#afterschool');
  assert.match(page.html(), /class="gn-tag bad"><svg[\s\S]*?Card declined/);
  page.has('$129.00 a week');
  const coach = await boot('#afterschool', { who: { role: 'staff', platformRole: 'instructor' }, may: { facts: true, takeOffMayNot: false, money: false } });
  assert.equal(/\$|Card declined|Tuition/.test(coach.text()), false);
});

test('a login that may not enroll has no Enroll button', async () => {
  for (const hash of ['#today', '#afterschool']) {
    const page = await boot(hash, { who: { role: 'staff', platformRole: 'instructor', canEnroll: false } });
    assert.equal(page.html().includes('data-act="open-enroll"'), false, hash);
  }
});

test('Today shows who comes, the party, what needs a look and what is next, each with one button', async () => {
  const page = await boot('#today', {}, 'all');
  page.has('5 After-school kids today');
  page.has('1 Party today');
  page.has('6 Signed up for Parent Night Out');
  page.has('3 Messages to answer');
  page.has('4 party guests have no waiver');
  page.has("Theo Park's card was declined");
  page.has('Nora turns 8');
  const one = await boot('#today', {}, 'goninjaV');
  assert.equal(one.text().includes('Nora turns 8'), false);
});

test('a child is added once: found by name, or new with a parent, and the same press never makes two', async () => {
  const path = `POST /v1/goninja/sessions/${NIGHT}/kids`;
  const page = await boot('#nights/' + NIGHT, { replies: { [path]: { status: 0, body: null } } });
  await page.press('cd-add');
  await page.press('cd-new');
  page.desk.typeInto('cd-f-first', 'Wren');
  page.desk.typeInto('cd-f-last', 'Cole');
  await page.press('cd-add-save');
  page.has("Type a parent's name and phone.");
  page.desk.typeInto('cd-f-parentName', 'Robin Cole');
  page.desk.typeInto('cd-f-parentPhone', '(555) 010-0177');
  await page.press('cd-add-save');
  page.has('Type the birthday or the age.');
  page.desk.typeInto('cd-f-age', '6');
  page.desk.typeInto('cd-f-allergies', 'Eggs');
  await page.press('cd-add-save');
  page.has('It will not save twice.');
  page.S.replies = {};
  await page.press('cd-add-save');
  const [first, second] = page.sent().map((row: any) => row.body);
  assert.equal(first.key, second.key);
  assert.deepEqual(second.new, { first: 'Wren', last: 'Cole', parentName: 'Robin Cole', parentPhone: '(555) 010-0177', age: 6 });
  assert.deepEqual(second.facts, { allergies: 'Eggs' });
  assert.equal(second.paidHow, 'not_paid');
  page.has('Wren Cole, 6');
  page.has('7 of 40 kids');
});

test('taking a child off asks why, and says that no money goes back', async () => {
  const page = await boot('#nights/' + NIGHT);
  const spot = id(4010);
  await page.press('cd-spot', { 'data-id': spot });
  await page.press('cd-off');
  page.has('It does not give money back and does not tell the family.');
  await page.press('cd-off-save');
  page.has('Type why, in a few words.');
  page.desk.typeInto('cd-f-reason', 'Sick today');
  await page.press('cd-off-save');
  assert.deepEqual(page.sent()[0], { method: 'POST', path: `/v1/goninja/spots/${spot}/remove`, query: '', body: { version: 'v1', reason: 'Sick today' } });
  page.has('Taken off the list (1)');
  page.has('5 of 40 kids');
});

test('the paper has every allergy, pickup and "may not" in words', async () => {
  const page = await boot('#nights/' + NIGHT);
  const paper = page.text(/<section class="gn-print"[\s\S]*?<\/section>/.exec(page.html())![0]);
  assert.match(paper, /Go Ninja Waunakee: Parent Night Out/);
  assert.match(paper, /ALLERGY: Tree nuts/);
  assert.match(paper, /May NOT pick up: Kai Reed/);
  assert.match(paper, /Nothing on file/);
  assert.match(paper, /6 kids\./);
  const css = readFileSync(new URL('../ui/goninja-pages.css', import.meta.url), 'utf8');
  assert.match(css, /\.gn-print \{ display: none; \}/);
});

test('empty, slow and failed lists each say so in plain words', async () => {
  const none = { after: [], sessions: [], noParties: true };
  const words: Record<string, string> = { '#afterschool': 'Nobody is in After School yet.', '#camps': 'No dates yet.', '#nights': 'No dates yet.', '#today': 'Nobody comes today.' };
  const bad = no(500, 'server_error', 'The CRM had a problem.');
  for (const [hash, said] of Object.entries(words)) {
    (await boot(hash, none)).has(said);
    const failed = await boot(hash, { replies: { 'GET /v1/goninja/after-school': bad, 'GET /v1/goninja/sessions': bad } });
    failed.has('This did not load');
    assert.match(failed.html(), /data-act="(ak|cd|gh)-retry"/);
    assert.equal(failed.text().includes('Loading the'), false, hash);
    const slow = await boot(hash, { replies: { 'GET /v1/goninja/after-school': () => new Promise(() => {}), 'GET /v1/goninja/sessions': () => new Promise(() => {}) } });
    assert.match(slow.text(), /Loading the (list|dates)\./, hash);
  }
});

test('names and notes are text, never code', async () => {
  const S = ninja();
  const bad = '<img src=x onerror=alert(1)>';
  const evil = { first: bad, last: bad, allergies: [{ text: bad, from: 'student' }], school: bad, arrives: bad, pickup: [{ name: bad, relation: bad, phone: bad }], mayNot: [{ name: bad, note: bad }], parents: [{ name: bad, phone: bad }], waiver: { on: null, note: bad } };
  Object.assign(S.after[0], evil);
  Object.assign(S.sessions[0].kids[0], { note: bad, arrives: bad, kid: kid(10, bad, bad, evil) });
  S.sessions[0].base.name = bad;
  for (const hash of ['#today', '#afterschool', '#nights', '#nights/' + NIGHT]) {
    const desk = bootDesk(hash, S.answer, 1360, saved('goninjaW'));
    await desk.settle();
    assert.equal(desk.html().includes('<img src=x'), false, hash);
    assert.ok(desk.html().includes('&lt;img'), hash);
  }
});

test('an unanswered party payment stays on Today of this side until it is settled', async () => {
  const page = await boot('#today');
  const party = page.desk.context.CrmPartyDesk as any;
  party.pending = () => true;
  page.desk.click('gh-retry');
  await page.desk.settle();
  page.has('A party payment has no answer yet');
  page.has('Do not charge again.');
});

test('no holds, belts, testing or canceling words on these pages', async () => {
  for (const hash of ['#today', '#afterschool', '#camps', '#nights']) assert.equal(/\bhold|belt|testing|radar|private lesson|cancel (a|the) membership/i.test((await boot(hash)).text().replace(/Find .*? page/, '')), false, hash);
});

test('the next camp is above the summer, so nobody scrolls to reach tomorrow', async () => {
  const page = await boot('#camps');
  const [noSchool, summer] = ['No-school days', 'Camp weeks'].map(words => page.html().indexOf(`<h2>${words}</h2>`));
  assert.ok(noSchool > 0 && summer > noSchool, `${noSchool} ${summer}`);
});

test('with one location chosen, the messages on Today say they are from both', async () => {
  (await boot('#today', {}, 'goninjaV')).has('3 Messages to answer at both locations');
  assert.equal((await boot('#today', {}, 'all')).text().includes('at both locations'), false);
});

test('the page of a child on this side has no belts, no classes, and no class check-in', async () => {
  const facts = { memberId: MILO, canSeeMoney: true, upcoming: {}, family: { members: [], guardians: [] }, contacts: [], profile: { age: 7, status: 'active', rank: 'Orange Belt', beltSize: '2', totalClasses: 9, classesLast30: 2, medicalNotes: 'Peanuts' } };
  const info = (page: Page) => page.text((page.desk.context.CrmMemberInfo as any).html(String, { id: MILO, live: true }, facts, {}));
  const BELTS = /ATA #|Rank|Last promoted|Last class|Classes|Belt size/;
  const row = { id: MILO, firstName: 'Milo', lastName: 'Fern', locationId: 'goninjaW', status: 'active', planName: 'After School' };
  const page = await boot('#afterschool', { replies: { 'GET /v1/members': { status: 200, body: { members: [row] } } } });
  assert.equal(BELTS.test(info(page)), false);
  assert.match(info(page), /Age 7 .*Medical notes Peanuts/);
  await page.press('ak-open', { 'data-id': MILO });
  page.has('Take payment');
  const classes = /data-act="ci-go"|Book a class/;
  assert.equal(classes.test(page.html()), false);
  // In Both it is the page of today.
  page.desk.click('sd-set', { 'data-side': 'both' });
  assert.match(info(page), /ATA #.*Rank Orange Belt/);
});
