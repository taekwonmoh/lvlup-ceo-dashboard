/** Today, After School, Camps and Parent Night Out of the Go Ninja side, against invented answers. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { bootDesk } from './live-desk-harness.ts';
import { ahead, id, kid, ninja, no } from './gn-pages-fixtures.ts';

const saved = (goninja: string) => ({ lvlupStaffSide: JSON.stringify({ side: 'goninja', goninja }) });
const [NIGHT, FULL_NIGHT, OVER, WEEK] = [id(501), id(503), id(504), id(505)];
const MILO = id(2001);

async function boot(hash: string, more: any = {}, place = 'goninjaW', width = 1360) {
  const S = ninja(more);
  const desk = bootDesk(hash, S.answer, width, '', saved(place));
  await desk.settle();
  // A person is never as fast as a test: each press comes a second after the one before. `tap` is the press itself.
  vm.runInContext('(() => { const real = Date.now; let later = 0; Date.now = () => real() + later; globalThis.wait = (ms) => { later += ms; }; })()', desk.context as any);
  const tap = desk.click;
  const wait = desk.context.wait as (ms: number) => void;
  desk.click = (act, attrs) => { wait(1000); tap(act, attrs); };
  const text = (html = desk.html()) => html.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/&#39;|’/g, "'").replace(/\s+/g, ' ');
  const press = async (act: string, attrs: Record<string, string> = {}) => { desk.click(act, attrs); await desk.settle(); };
  const sent = () => S.calls.filter((row: any) => row.method !== 'GET' && row.path.startsWith('/v1/goninja/'));
  return { desk, S, text, press, sent, tap, wait, html: () => desk.html(), has: (words: string) => assert.ok(text().includes(words), words + ' <- ' + text().slice(-1500)) };
}
type Page = Awaited<ReturnType<typeof boot>>;
/** Every place the page puts the cursor from now on. Only what is on the screen can take it. */
function cursor(page: Page): () => string | undefined {
  const doc = page.desk.context.document as any, byId = doc.getElementById, at: string[] = [];
  doc.getElementById = (key: string) => { const node = byId(key) || (page.html().includes(`id="${key}"`) ? { id: key, value: '', hasAttribute: () => true } : null); return node && key !== 'app' && page.html().includes(`id="${key}"`) ? Object.assign(node, { focus() { at.push(key); } }) : node; };
  return () => at.at(-1);
}
const openBox = (page: Page, key: string, sessionId: string) => page.desk.click('cd-spots', { 'data-key': key + '-' + sessionId, 'data-id': sessionId });
/** Ticks a box of the pickup sheet. */
const tick = (page: Page, id: string) => page.desk.fire('input', { target: { id, checked: true, value: 'on', getAttribute: () => null, closest: () => null, matches: () => false, classList: { contains: () => false } } });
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
  tick(page, 'gk-saw');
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

test('Today shows Go Ninja revenue by month, with 6 months and 12 months, above the other cards', async () => {
  const page = await boot('#today', {}, 'all');
  page.has('Total revenue');
  page.has('Total collected');
  page.has('Revenue this month');
  page.has('After School kids');
  page.has('Parties');
  page.has('6 mo');
  page.has('12 mo');
  assert.match(page.html(), /data-range="6"/);
  assert.equal(/Attrition rate|Trials who became members|Active students/.test(page.text()), false);
  assert.ok(page.html().indexOf('gn-numbers') < page.html().indexOf('gn-stats'), 'numbers sit above the other cards');
  await page.press('vital-range', { 'data-months': '12' });
  assert.match(page.html(), /data-range="12"/);
  const one = await boot('#today', {}, 'goninjaV');
  one.has('Total revenue');
  assert.equal(one.text().includes('After School kids'), false);
  const hidden = await boot('#today', { may: { facts: true, takeOffMayNot: true, pickupNames: true, money: false, same: true } }, 'all');
  assert.equal(/Total revenue|Total collected|Revenue this month/.test(hidden.text()), false);
  hidden.has('After School kids');
  hidden.has('5 After-school kids today');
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

test('a desk login without payments at the location adds a child with no Paid box, and sends nothing about how it was paid', async () => {
  const withMoney = await boot('#nights/' + NIGHT);
  await withMoney.press('cd-add');
  await withMoney.press('cd-new');
  assert.match(withMoney.html(), /id="cd-f-paidHow"/);
  const page = await boot('#nights/' + NIGHT, { who: { role: 'staff', platformRole: 'front_desk' }, may: { facts: true, takeOffMayNot: false, pickupNames: true, money: false, same: true }, paidOther: false });
  assert.equal(/>Paid<|Waiver, paid/.test(page.html()), false);
  await page.press('cd-add');
  await page.press('cd-new');
  assert.equal(/cd-f-paidHow|No card is charged here/.test(page.html()), false);
  page.desk.typeInto('cd-f-first', 'Wren');
  page.desk.typeInto('cd-f-last', 'Cole');
  page.desk.typeInto('cd-f-parentName', 'Robin Cole');
  page.desk.typeInto('cd-f-parentPhone', '(555) 010-0177');
  page.desk.typeInto('cd-f-age', '6');
  await page.press('cd-add-save');
  const [sent] = page.sent().map((row: any) => row.body);
  assert.deepEqual(Object.keys(sent).filter(key => key.startsWith('paid')), []);
  page.has('Wren Cole, 6');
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
  assert.match(paper, /6 kids on this list\./);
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
    const desk = bootDesk(hash, S.answer, 1360, '', saved('goninjaW'));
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

/* ---- what the checkers found on the joined pages ---- */
const NAMES = /class="gn-name"[^>]*>([A-Z][a-z]+)/g;
const order = (page: Page) => [...page.html().matchAll(NAMES)].map((row) => row[1]);
const key = (n: number) => ({ 'data-key': 'after_school-' + id(2000 + n) });
const twinOf = (more: any = {}) => ({ kidId: id(1900), memberId: null, first: 'Ivy', last: 'Fern', age: 9, parentName: 'Robin Fern', allergies: ['Bee stings'], noAllergiesOn: null, mayNot: [{ name: 'Casey Blocked', note: '' }], ...more });

test('Today: a checked in child stays on the same line with Picked up and Undo, and a double press checks in one child', async () => {
  const page = await boot('#today');
  const before = order(page);
  assert.ok(before.indexOf('Milo') < before.indexOf('Ivy'));
  page.desk.click('gk-here', key(1));
  await page.desk.settle();
  page.tap('gk-here', key(1));
  page.tap('gk-undo-here', key(1));
  page.tap('gk-pick', key(1));
  await page.desk.settle();
  assert.deepEqual(page.sent().map((row: any) => row.body), [{ program: 'after_school', memberId: MILO }], 'the second press of a double press does nothing');
  assert.deepEqual(order(page), before, 'nobody moves under the finger');
  assert.match(page.html(), new RegExp(`id="gk-pick-after_school-${MILO}"`));
  assert.match(page.html(), new RegExp(`id="gk-undo-here-after_school-${MILO}"`));
  await page.press('gk-pick', key(1));
  await page.press('gk-by', { 'data-name': 'Robin Fern' });
  assert.deepEqual(order(page), before);
  page.has('by Robin Fern');
  await page.press('gk-undo-left', key(1));
  assert.match(page.html(), new RegExp(`id="gk-pick-after_school-${MILO}"`));
});

test('After School: a child stays on the line in "Not here yet" and in "Not today", until another filter is chosen', async () => {
  const page = await boot('#afterschool');
  await page.press('ak-show', { 'data-val': 'todo' });
  const before = order(page);
  await page.press('gk-here', key(1));
  assert.deepEqual(order(page), before);
  assert.match(page.html(), new RegExp(`id="gk-undo-here-after_school-${MILO}"`));
  await page.press('ak-show', { 'data-val': 'here' });
  await page.press('ak-show', { 'data-val': 'todo' });
  assert.equal(order(page).includes('Milo'), false);
  await page.press('ak-show', { 'data-val': '' });
  const all = order(page);
  await page.press('gk-here', key(6)); // Zoe does not come today
  assert.deepEqual(order(page), all);
});

test('the list on a second iPad changes by itself, and an answer from before a save is thrown away', async () => {
  const page = await boot('#afterschool');
  const kit = page.desk.context.CrmGnKid as any;
  const ctx = { api: (path: string) => (page.desk.context.CrmUi as any).api(path), render: () => page.desk.click('ak-none'), side: page.desk.context.CrmSide };
  const asked = () => page.desk.count('/v1/goninja/after-school');
  const first = asked();
  kit.refresh(ctx);
  await page.desk.settle();
  assert.equal(asked(), first, 'not twice in a row');
  page.S.after[1].visit = { id: id(950), arrivedAt: page.S.after[2].visit.arrivedAt, arrivedBy: 'Alex Test', leftAt: null, pickedUpBy: null, how: null, releasedBy: null };
  page.wait(30000);
  kit.refresh(ctx);
  await page.desk.settle();
  assert.equal(asked(), first + 1);
  assert.match(page.html(), new RegExp(`id="gk-pick-after_school-${id(2002)}"`), 'Ivy was checked in on the other iPad');
  // The list is asked for, then this iPad checks in Milo, then the old answer comes.
  let give = (_: unknown) => {};
  const old = JSON.parse(JSON.stringify((page.S.answer('/v1/goninja/after-school') as any).body));
  page.S.replies['/v1/goninja/after-school'] = () => new Promise((done) => { give = () => done({ status: 200, body: old }); });
  page.wait(30000);
  kit.refresh(ctx);
  await page.press('gk-here', key(1));
  delete page.S.replies['/v1/goninja/after-school'];
  give(0);
  await page.desk.settle();
  assert.match(page.html(), new RegExp(`id="gk-pick-after_school-${MILO}"`), 'the old answer does not take the check-in away');
  // No answer: the list stays and says that it is old.
  page.S.replies['/v1/goninja/after-school'] = { status: 0, body: null };
  page.wait(30000);
  kit.refresh(ctx);
  await page.desk.settle();
  page.desk.click('ak-none');
  page.has('This list is from before. The CRM did not answer just now.');
  page.has('Milo Fern');
  assert.match(readFileSync(new URL('../ui/staff.js', import.meta.url), 'utf8'), /setInterval\(gnRefresh, 30000\)/);
});

test('a barred parent or helper is nowhere a person who can pick up: not on the list, in the buttons, on the form or on paper', async () => {
  const barred = { parents: [{ name: 'Robin Reed', phone: '(555) 010-0111', email: '' }, { name: 'Pat Reed', phone: '(555) 010-0112', email: '', barred: true }], mayNot: [{ name: 'Pat Reed', note: '' }], emergency: [{ name: 'Pat Reed', phone: '(555) 010-0112', relation: 'Parent', from: 'goninja', barred: true }] };
  const page = await boot('#nights/' + NIGHT);
  Object.assign(page.S.sessions[0].kids[0].kid, barred);
  page.wait(61000);
  await page.press('cd-more', { 'data-id': 'x' });
  await page.desk.settle();
  page.has('Pickup: Robin Reed (parent). Others: Nothing on file May NOT pick up: Pat Reed');
  assert.equal(/Pickup: [^.]*Pat Reed/.test(page.text()), false);
  const paper = page.text(page.html().split('class="gn-print"')[1]);
  assert.match(paper, /Pat Reed \(parent\), may NOT pick up/);
  assert.match(paper, /May NOT pick up: Pat Reed/);
  assert.match(paper, /Pat Reed \(Parent\), may NOT pick up/);
  const spot = { 'data-key': 'session-' + page.S.sessions[0].kids[0].spotId };
  await page.press('gk-here', spot);
  await page.press('gk-pick', spot);
  assert.match(page.html(), /data-name="Robin Reed"/);
  assert.equal(/data-name="Pat Reed"/.test(page.html()), false);
  await page.press('gk-other-open');
  assert.equal(page.text().includes('Call Pat Reed'), false);
  page.has('Call Robin Reed');
  await page.press('gk-close');
  await page.press('cd-facts', { 'data-id': page.S.sessions[0].kids[0].spotId });
  page.has('Parents can always pick up: Robin Reed (parent). Add anybody else.'.replace(' (parent)', ''));
  page.has('Pat Reed may NOT pick up. The name is on the list below.');
});

test('a name close to a barred one: the page asks for an ID, and the parent can still pick up after somebody looked', async () => {
  const page = await boot('#afterschool');
  page.S.after[2].mayNot = [{ name: 'Rob Parker', note: '' }];
  const left = `POST /v1/goninja/visits/${id(301)}/left`;
  page.S.replies[left] = (body: any) => (body.isNot?.includes('Rob Parker') ? undefined : no(409, 'may_not_pick_up', 'Rob Parker may NOT pick up Theo, and the names are close. Look at a photo ID.', { near: ['Rob Parker'] }));
  await page.press('gk-pick', key(3));
  await page.press('gk-by', { 'data-name': 'Robin Park' });
  page.has('Look at a photo ID.');
  page.has('I looked at an ID. Robin Park is not Rob Parker');
  await page.press('gk-not');
  assert.deepEqual(page.sent().map((row: any) => row.body), [{ name: 'Robin Park', parentSaidYes: false }, { name: 'Robin Park', parentSaidYes: false, isNot: ['Rob Parker'] }]);
  page.has('by Robin Park');
  // A hard stop has no such button.
  await page.press('gk-here', key(1));
  await page.press('gk-pick', key(1));
  await page.press('gk-other-open');
  page.desk.typeInto('gk-other', 'Pat Fern');
  await page.press('gk-other-save');
  page.has('Pat Fern may NOT pick up Milo.');
  assert.equal(page.html().includes('data-act="gk-not"'), false);
});

const WHY = "Somebody may NOT pick up Milo. Look at this person's photo ID first.";

test('while somebody may NOT pick up a child, "Somebody else" asks for the photo ID and the name on it, and both are sent', async () => {
  const page = await boot('#afterschool');
  await page.press('gk-here', key(1));
  await page.press('gk-pick', key(1));
  assert.equal(page.html().includes('id="gk-saw"'), false);
  await page.press('gk-other-open');
  page.has(WHY);
  page.has('First and last name on the photo ID');
  page.has('I looked at the photo ID. This is the name on it.');
  const left = () => page.sent().filter((row: any) => row.path.endsWith('/left')).map((row: any) => row.body);
  page.desk.typeInto('gk-other', 'Kim Test');
  tick(page, 'gk-yes');
  await page.press('gk-other-save');
  assert.deepEqual(left(), [{ name: 'Kim Test', parentSaidYes: true }]);
  // The reason is on the page once, and what was typed and pressed stays.
  assert.equal(page.text().split(WHY).length, 2);
  assert.match(page.html(), /id="gk-other"[^>]* value="Kim Test"/);
  assert.match(page.html(), /id="gk-yes" checked/);
  tick(page, 'gk-saw');
  await page.press('gk-other-save');
  assert.deepEqual(left().at(-1), { name: 'Kim Test', parentSaidYes: true, idName: 'Kim Test' });
  page.has('by Kim Test');
  page.has('ID looked at');
});

test('the name on the ID is one that may NOT pick up: it stops, and the next name needs its own look at an ID', async () => {
  const page = await boot('#afterschool');
  await page.press('gk-here', key(1));
  await page.press('gk-pick', key(1));
  await page.press('gk-other-open');
  page.desk.typeInto('gk-other', 'Pat Fern');
  tick(page, 'gk-saw');
  await page.press('gk-other-save');
  page.has('Pat Fern may NOT pick up Milo. Do not let Milo leave.');
  assert.match(page.html(), /id="gk-saw" data-fresh>/);
});

test('a name was put on the "may NOT" list just now: the open page asks for the ID, and a child with nobody on it asks nothing more', async () => {
  const page = await boot('#afterschool');
  await page.press('gk-pick', key(3));
  await page.press('gk-other-open');
  assert.equal(page.html().includes('id="gk-saw"'), false);
  page.has('First and last name of the person who is here');
  page.has('Look at an ID. Call Robin Park');
  page.desk.typeInto('gk-other', 'Kim Test');
  tick(page, 'gk-yes');
  const left = `POST /v1/goninja/visits/${id(301)}/left`;
  page.S.replies[left] = (body: any) => (body.idName ? undefined : no(409, 'check_id', 'Somebody may NOT pick up Theo. Look at this person’s photo ID first.', { needId: true }));
  await page.press('gk-other-save');
  page.has("Somebody may NOT pick up Theo. Look at this person's photo ID first.");
  tick(page, 'gk-saw');
  await page.press('gk-other-save');
  assert.deepEqual(page.sent().map((row: any) => row.body), [{ name: 'Kim Test', parentSaidYes: true }, { name: 'Kim Test', parentSaidYes: true, idName: 'Kim Test' }]);
});

test('another name in the box clears both ticks, so an ID that was looked at for one person never counts for the next', async () => {
  const page = await boot('#afterschool');
  await page.press('gk-here', key(1));
  await page.press('gk-pick', key(1));
  await page.press('gk-other-open');
  const left = () => page.sent().filter((row: any) => row.path.endsWith('/left')).map((row: any) => row.body);
  const type = (name: string) => page.desk.typeInto('gk-other', name);
  // After "is not on the pickup list".
  type('Lou Test');
  tick(page, 'gk-saw');
  await page.press('gk-other-save');
  page.has("Lou Test is not on Milo's pickup list");
  type('Robin Park');
  await page.press('gk-other-save');
  assert.deepEqual(left().at(-1), { name: 'Robin Park', parentSaidYes: false });
  // After a stop for a close name: the question goes away with the name it was about.
  const path = page.sent().at(-1).path;
  page.S.replies['POST ' + path] = (body: any) => (body.name === 'Patrick Fern' ? no(409, 'may_not_pick_up', 'Patrick Fern is close to Pat Fern. Do not let Milo leave.', { near: ['Pat Fern'] }) : undefined);
  type('Patrick Fern');
  tick(page, 'gk-saw');
  tick(page, 'gk-yes');
  await page.press('gk-other-save');
  page.has('I looked at an ID. Patrick Fern is not Pat Fern');
  assert.match(page.html(), /id="gk-saw" data-fresh checked>/);
  type('Robin Park');
  assert.equal(page.html().includes('data-act="gk-not"'), false);
  assert.match(page.html(), /id="gk-saw" data-fresh>/);
  assert.match(page.html(), /id="gk-yes" data-fresh>/);
  await page.press('gk-other-save');
  assert.deepEqual(left().at(-1), { name: 'Robin Park', parentSaidYes: false });
  // The same name typed again changes nothing.
  tick(page, 'gk-saw');
  tick(page, 'gk-yes');
  type('Robin Park');
  await page.press('gk-other-save');
  assert.deepEqual(left().at(-1), { name: 'Robin Park', parentSaidYes: true, idName: 'Robin Park' });
});

test('with nobody on the "may NOT" list the yes of the parent stays when the name is changed, until somebody is put on it', async () => {
  const page = await boot('#afterschool');
  await page.press('gk-pick', key(3));
  await page.press('gk-other-open');
  page.desk.typeInto('gk-other', 'Kim Tset');
  tick(page, 'gk-yes');
  page.desk.typeInto('gk-other', 'Kim Test');
  const left = `POST /v1/goninja/visits/${id(301)}/left`;
  page.S.replies[left] = (body: any) => (body.idName && body.parentSaidYes ? undefined : no(409, 'check_id', 'Somebody may NOT pick up Theo.', { needId: true }));
  await page.press('gk-other-save');
  assert.equal(page.sent().at(-1).body.parentSaidYes, true);
  // Now the yes was for the name before.
  assert.match(page.html(), /id="gk-yes" data-fresh>/);
  tick(page, 'gk-saw');
  await page.press('gk-other-save');
  assert.deepEqual(page.sent().at(-1).body, { name: 'Kim Test', parentSaidYes: false, idName: 'Kim Test' });
});

test('"Dad" on the pickup list says a photo ID is needed, and one press asks for the name on it with an empty box', async () => {
  const page = await boot('#afterschool');
  page.S.after[0].pickup = [{ name: 'Dad', phone: '', relation: '', from: 'goninja', askId: 'no_name' }, { name: 'Robin Park', phone: '', relation: 'Neighbor', from: 'goninja', askId: 'new', added: { by: 'Sam Test', at: new Date().toISOString() } }, { name: 'Lou Test', phone: '', relation: 'Uncle', from: 'goninja', added: { by: 'Alex Test', at: '2026-12-01T18:05:00.000Z' } }];
  page.wait(61000);
  page.desk.click('cmd-close');
  await page.desk.settle();
  await page.press('gk-here', key(1));
  await page.press('gk-pick', key(1));
  page.has('No first and last name on file. Photo ID needed');
  assert.match(page.text(), /Put on file by Sam Test today at \d{1,2}:\d\d [AP]M +Photo ID needed/);
  page.has('Put on file by Alex Test on Dec 1, 2026 at 12:05 PM');
  assert.equal(page.text().split('Photo ID needed').length, 3, 'two people');
  await page.press('gk-by', { 'data-name': 'Dad' });
  page.has('“Dad” does not say who this is');
  assert.match(page.html(), /id="gk-other"[^>]* value=""/);
  // A person with a name goes in the box, and the ID is all that is missing.
  await page.press('gk-by', { 'data-name': 'Robin Park' });
  assert.match(page.html(), /id="gk-other"[^>]* value="Robin Park"/);
  // The box shows the page's own name after a draw, never what was typed before.
  assert.match(page.html(), /id="gk-other" data-fresh /);
  tick(page, 'gk-saw');
  await page.press('gk-other-save');
  assert.deepEqual(page.sent().at(-1).body, { name: 'Robin Park', parentSaidYes: false, idName: 'Robin Park' });
  page.has('ID looked at');
});

test('while somebody may NOT pick up, a coach sees the pickup names and cannot add or change one. With nobody barred the form is as before', async () => {
  const may = { facts: true, takeOffMayNot: false, pickupNames: false, money: false, same: false };
  const page = await boot('#afterschool', { who: { role: 'staff', platformRole: 'instructor' }, may });
  await page.press('ak-edit', { 'data-id': MILO });
  page.has('Only the front desk can add a person or change a name here.');
  assert.equal(page.html().includes('id="gk-add-pickup"'), false);
  assert.match(page.html(), /id="gk-f-pickup-0-name"[^>]* readonly/);
  assert.doesNotMatch(page.html(), /id="gk-f-pickup-0-phone"[^>]* readonly/);
  await page.press('gk-close');
  await page.press('ak-edit', { 'data-id': id(2002) });
  assert.match(page.html(), /id="gk-add-pickup"/);
  const desk = await boot('#afterschool');
  await desk.press('ak-edit', { 'data-id': MILO });
  assert.match(desk.html(), /id="gk-add-pickup"/);
});

test('two entries with one name: the allergy and the "may not" of the other one show everywhere, and one press puts them together', async () => {
  const page = await boot('#today');
  page.S.after[1].twins = [twinOf(), twinOf({ kidId: id(1901), mayNot: [] })]; // two more entries that say the same: one line
  page.wait(61000);
  page.desk.click('cmd-close');
  await page.desk.settle();
  for (const words of ['Another Ivy Fern on file has: Bee stings. Ask if it is the same child.', 'Another Ivy Fern on file: may NOT be picked up by Casey Blocked. Ask if it is the same child.']) {
    page.has(words);
    assert.equal(page.text().split(words).length, 2, 'once');
  }
  await page.press('gh-go', { 'data-hash': '#afterschool' });
  page.has('Another Ivy Fern on file has: Bee stings.');
  await page.press('gk-same', { 'data-kid': id(1002) });
  page.has('Is this one child?');
  page.has('No, two children');
  await page.press('gk-same-yes');
  assert.deepEqual(page.sent().map((row: any) => [row.path, row.body]), [['/v1/goninja/kids/same', { one: { kidId: id(1002) }, other: { kidId: id(1900) }, same: true }]]);
  assert.equal(page.html().includes('gk-same'), false);
  assert.equal(page.text().includes('Another Ivy'), false);
  // A login that may not decide sees the warning and no button.
  const coach = await boot('#afterschool', { may: { facts: false, takeOffMayNot: false, money: false, same: false }, after: [kid(2, 'Ivy', 'Fern', { comesToday: true, twins: [twinOf()] })] });
  coach.has('Another Ivy Fern on file has: Bee stings.');
  assert.equal(coach.html().includes('data-act="gk-same"'), false);
});

test('the other entry\'s allergy is on the paper of a camp too', async () => {
  const page = await boot('#nights/' + NIGHT);
  page.S.sessions[0].kids[2].kid.twins = [twinOf({ first: 'Nora', last: 'Vale' })];
  page.wait(61000);
  page.desk.click('cd-more', { 'data-id': 'x' });
  await page.desk.settle();
  assert.match(page.text(page.html().split('class="gn-print"')[1]), /CHECK: another Nora Vale on file\. ALLERGY: Bee stings\. May NOT be picked up by Casey Blocked\. Ask if it is the same child\./);
});

test('the same child is not put on one list twice by accident: together, or two children', async () => {
  const add = `POST /v1/goninja/sessions/${WEEK}/kids`;
  const page = await boot('#camps/' + WEEK);
  page.S.replies[add] = (body: any) => (body.sameChildOk ? undefined : no(409, 'same_on_list', 'Ruby Stone is already on this list. Is it the same child?', { kids: [kid(100, 'Ruby', 'Stone', { memberId: null })] }));
  page.desk.context.setTimeout = (fn: () => void) => { fn(); return 0; };
  const chosen = async () => {
    await page.press('cd-add');
    page.desk.typeInto('cd-find', 'Milo');
    await page.desk.settle();
    await page.press('cd-use', { 'data-at': '0' });
    await page.press('cd-add-save');
  };
  await chosen();
  page.has('Ruby Stone is already on this list. Is it the same child?');
  await page.press('cd-one', { 'data-at': '0' });
  page.has('Is this one child?');
  await page.press('gk-same-yes');
  assert.deepEqual(page.sent().at(-1).body, { one: { kidId: id(1001) }, other: { kidId: id(1100) }, same: true });
  await chosen();
  await page.press('cd-add-other');
  assert.equal(page.sent().at(-1).body.sameChildOk, true);
  assert.equal(page.sent().at(-1).body.kidId, id(1001));
  assert.match(page.html(), /<td><strong>Milo Fern<\/strong>/);
});

test('"Now on file" names every fact somebody else changed, also the emergency contact, the waiver and the parent', async () => {
  const page = await boot('#nights/' + NIGHT);
  const row = page.S.sessions[0].kids[3];
  row.kid.memberId = null;
  page.wait(61000);
  page.desk.click('cd-more', { 'data-id': 'x' });
  await page.desk.settle();
  await page.press('cd-facts', { 'data-id': row.spotId });
  page.desk.typeInto('gk-f-note', 'Likes the ropes');
  page.S.replies['POST /v1/goninja/kids'] = no(409, 'changed', 'Somebody else changed this child just now.', { kid: { ...row.kid, version: 'v9', first: 'Elias', age: 8, birthDate: '2018-02-03', parents: [{ name: 'Morgan Frost', phone: '(555) 010-0150', email: 'morgan@example.test' }], emergency: [{ name: 'Uncle Bo', phone: '(555) 010-0151', relation: '', from: 'goninja' }], waiver: { on: null, note: 'Signed on paper' } } });
  await page.press('gk-save');
  for (const words of ['Now on file', 'Emergency: Uncle Bo (555) 010-0151', 'Waiver: Signed on paper', 'Child: Elias Frost', 'Birthday: Feb 3, 2018', 'Age: 8', 'Parent: Morgan Frost (555) 010-0150 morgan@example.test']) page.has(words);
  assert.match(page.html(), /id="gk-f-note"[^>]*>Likes the ropes</);
});

test('Print reads the list again first. When the CRM does not answer, it says how old the list is before it prints', async () => {
  const page = await boot('#camps/' + WEEK);
  let printed = 0;
  let paper = '';
  page.desk.context.print = () => { printed += 1; paper = page.text(page.html().split('class="gn-print"')[1]); };
  page.S.sessions.find((row: any) => row.base.id === WEEK).kids[0].kid.allergies = [{ text: 'Sesame', from: 'goninja' }];
  await page.press('cd-print', { 'data-id': WEEK });
  assert.equal(printed, 1);
  assert.match(paper, /ALLERGY: Sesame/, 'what the other iPad saved is on the paper');
  assert.match(paper, /This list was read [A-Z][a-z]{2} \d+ at \d+:\d\d [AP]M\./);
  page.S.replies['/v1/goninja/sessions/' + WEEK] = { status: 0, body: null };
  await page.press('cd-print', { 'data-id': WEEK });
  assert.equal(printed, 1);
  assert.match(page.text(), /The CRM did not answer\. The list on this screen is from \d+:\d\d [AP]M\. A child added after that is not on it\./);
  await page.press('cd-print-old');
  assert.equal(printed, 2);
});

/** What the CRM says about one day of the week, when a day is asked for by itself. Without a day the answer is the usual one. */
function byDay(page: Page, change: (reply: any, on: string) => any): void {
  const path = '/v1/goninja/sessions/' + WEEK;
  const mine = (_body: any, query: URLSearchParams) => {
    const on = query.get('on');
    if (!on) return undefined;
    delete page.S.replies[path];
    const reply = page.S.answer(path, {}, 'GET', query);
    page.S.calls.pop();
    page.S.replies[path] = mine;
    return change(reply, on);
  };
  page.S.replies[path] = mine;
}

test('the paper keeps "Getting here", "In" and "Out, with whom", with the parent contact, the birth date and the medical notes on it', async () => {
  const page = await boot('#camps/' + WEEK);
  const rows = page.S.sessions.find((row: any) => row.base.id === WEEK).kids;
  Object.assign(rows[0].kid, { medicalNotes: 'Dairy-free lunch. Inhaler in the bag.', allergies: [], noAllergiesOn: null });
  rows[0].arrives = 'Dropped off by Grandpa';
  let paper = '';
  page.desk.context.print = () => { paper = page.html().split('class="gn-print"')[1]; };
  await page.press('cd-print', { 'data-id': WEEK });
  const heads = [...paper.matchAll(/<th>([^<]*)<\/th>/g)].map(found => found[1]);
  assert.deepEqual(heads, ['Child', 'Allergies and medical', 'Who else can pick up', 'Parent and emergency phone', 'Getting here', 'In', 'Out, with whom']);
  const first = /<tbody><tr>([\s\S]*?)<\/tr>/.exec(paper)![1], cells = [...first.matchAll(/<td>([\s\S]*?)<\/td>/g)].map(found => page.text(found[1]).trim());
  assert.equal(cells.length, 7);
  assert.match(cells[0], /Born May 2, 2019 Age 7/);
  assert.match(cells[1], /^Allergies: Nothing on file MEDICAL: Dairy-free lunch\. Inhaler in the bag\.$/, 'medical notes are not an answer about allergies');
  assert.match(cells[3], /^Robin \w+ \(parent\) \(555\).010.01\d+ robin@example\.test Lee \w+ \(Grandparent\) \(555\).010.0199$/);
  assert.equal(cells[4], 'Dropped off by Grandpa');
  assert.deepEqual([cells[5], cells[6]], ['', ''], 'staff write the time in and who took the child by hand');
  // Seven columns fit on the paper: the widths add up to the page.
  const css = readFileSync(new URL('../ui/goninja-pages.css', import.meta.url), 'utf8');
  const widths = [...css.matchAll(/\.gn-print th:nth-child\((\d)\) \{ width: (\d+)%; \}/g)].map(found => Number(found[2]));
  assert.deepEqual([widths.length, widths.reduce((sum, one) => sum + one, 0)], [7, 100]);
  assert.match(css, /@page gn-list \{ size: landscape;/);
});

test('a child with medical notes and no answer about allergies still says "Allergies: nothing on file", on the list and on the child', async () => {
  const page = await boot('#camps/' + WEEK);
  Object.assign(page.S.sessions.find((row: any) => row.base.id === WEEK).kids[0].kid, { medicalNotes: 'Dairy-free lunch.', allergies: [], noAllergiesOn: null });
  page.wait(61000);
  await page.press('cd-more', { 'data-id': 'x' });
  await page.desk.settle();
  const screen = page.html().split('class="gn-print"')[0];
  assert.match(screen, /<span class="gn-missing">Allergies: Nothing on file<\/span><span class="gn-allergy">[\s\S]*?<span>Medical: Dairy-free lunch\.<\/span>/);
});

test('Print the whole week asks for every day and prints the list of each day, never one list five times', async () => {
  const page = await boot('#camps/' + WEEK);
  const row = page.S.sessions.find((one: any) => one.base.id === WEEK), days = row.base.days.map((day: any) => day.on) as string[];
  assert.equal(days.length, 5);
  // Each day has its own children: the first day all of them, then one fewer a day, and another way of getting here.
  byDay(page, (reply, on) => { const at = days.indexOf(on); return { ...reply, body: { ...reply.body, kids: reply.body.kids.slice(at).map((one: any) => ({ ...one, arrives: 'Day ' + (at + 1) + ' ride' })) } }; });
  const pages: string[] = [];
  let printed = 0;
  page.desk.context.print = () => { printed += 1; pages.push(...page.html().split('class="gn-print"')[1].split('class="gn-print-page"').slice(1)); };
  const before = page.S.calls.length;
  await page.press('cd-print-week', { 'data-id': WEEK });
  assert.equal(printed, 1);
  assert.deepEqual(page.S.calls.slice(before).filter((call: any) => call.path === '/v1/goninja/sessions/' + WEEK).map((call: any) => call.query).sort(), days.map(on => 'on=' + on).sort(), 'one question for each day');
  assert.equal(pages.length, 5);
  const names = (paper: string) => [...paper.matchAll(/<tr><td><strong>([^<]*)<\/strong>/g)].map(found => found[1]);
  const whole = row.kids.map((one: any) => one.kid.first + ' ' + one.kid.last);
  pages.forEach((paper, at) => {
    assert.match(page.text(paper), new RegExp('List for ' + new Date(days[at] + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' })), 'the day is in the heading');
    assert.deepEqual(names(paper), whole.slice(at), 'day ' + (at + 1) + ' has its own children');
    assert.match(page.text(paper), new RegExp('\\. ' + (whole.length - at) + ' kids on this list\\.'), 'and its own number of children');
    assert.equal((paper.match(/Day \d ride/g) || []).every(words => words === 'Day ' + (at + 1) + ' ride'), true, 'and its own way of getting here');
    assert.match(paper, /<th>In<\/th><th>Out, with whom<\/th>/);
  });
  // The next thing pressed puts the day on screen on the paper again.
  await page.press('cd-more', { 'data-id': 'x' });
  assert.equal(page.html().split('class="gn-print"')[1].split('class="gn-print-page"').length - 1, 1);
});

test('Print the whole week prints nothing when one day does not come back, or comes back as another day', async () => {
  for (const wrong of ['no answer', 'another day', 'refused']) {
    const page = await boot('#camps/' + WEEK);
    const row = page.S.sessions.find((one: any) => one.base.id === WEEK), days = row.base.days.map((day: any) => day.on) as string[];
    byDay(page, (reply, on) => (on !== days[3] ? reply : wrong === 'no answer' ? { status: 0, body: null } : wrong === 'refused' ? no(400, 'bad_date', 'This camp is not on that day.') : { ...reply, body: { ...reply.body, on: days[0] } }));
    let printed = 0;
    page.desk.context.print = () => { printed += 1; };
    await page.press('cd-print-week', { 'data-id': WEEK });
    assert.equal(printed, 0, wrong);
    page.has('Nothing was printed. The CRM did not give the list of every day');
    assert.equal(page.html().split('class="gn-print"')[1].split('class="gn-print-page"').length - 1, 1, 'the paper is still only the day on screen');
    assert.match(page.html(), /id="cd-print-week"(?![^>]*disabled)/, 'and it can be tried again');
    // One day alone still prints.
    await page.press('cd-print', { 'data-id': WEEK });
    assert.equal(printed, 1);
    assert.equal(page.text().includes('Nothing was printed.'), false);
  }
});

test('the name and the time of a date are changed on the date, and two people at once lose nothing', async () => {
  const page = await boot('#nights/' + NIGHT, { sessions: undefined });
  page.S.sessions[0].base.days[0].start = page.S.sessions[0].base.days[0].end = null;
  page.wait(61000);
  page.desk.click('cd-more', { 'data-id': 'x' });
  await page.desk.settle();
  page.has('Time not set yet');
  assert.match(page.html(), /id="cd-edit"[^>]*>Set the time</);
  await page.press('cd-edit');
  page.desk.typeInto('cd-f-start', '18:30');
  await page.press('cd-edit-save');
  page.has('Type when it starts and when it ends.');
  page.desk.typeInto('cd-f-end', '06:00');
  await page.press('cd-edit-save');
  page.has('It ends before it starts. Look at AM and PM.');
  assert.equal(page.sent().length, 0);
  page.desk.typeInto('cd-f-end', '21:30');
  page.S.sessions[0].base.name = 'Glow Night';
  await page.press('cd-edit-save');
  page.has('Somebody changed this to "Glow Night", Time not set yet just now. Press Save again to use yours.'.replace(/"/g, '&quot;').replace(/&quot;/g, page.text().includes('&quot;') ? '&quot;' : '"'));
  await page.press('cd-edit-save');
  const last = page.sent().at(-1);
  assert.deepEqual([last.method, last.path, last.body.name, last.body.start, last.body.end, last.body.was.name], ['PATCH', '/v1/goninja/sessions/' + NIGHT, 'Parent Night Out', '18:30', '21:30', 'Glow Night']);
  page.has('6:30 PM to 9:30 PM');
  assert.match(page.html(), /id="cd-edit"[^>]*>Change the name or time</);
  const front = await boot('#nights/' + NIGHT, { who: { role: 'staff', platformRole: 'front_desk' } });
  assert.equal(front.html().includes('id="cd-edit"'), false);
});

test('a camp that is opened, by a tap, a link or Reload, comes on the screen, and "All camps" goes back to that week', async () => {
  for (const [width, how] of [[1100, 'start'], [390, '']] as const) {
    const page = await boot('#camps', {}, 'goninjaW', width);
    const shown: any[] = [];
    const doc = page.desk.context.document as any;
    const real = doc.getElementById;
    doc.getElementById = (name: string) => (page.html().includes(`id="${name}"`) && /^cd-(title|open-)/.test(name)
      ? { id: name, tagName: name === 'cd-title' ? 'H2' : 'BUTTON', focus() {}, hasAttribute: () => false, scrollIntoView: (at: any) => shown.push([name, at.block]) } : real(name));
    await page.press('cd-open', { 'data-id': WEEK, 'data-kind': 'summer_week' });
    assert.deepEqual(shown, how ? [['cd-title', how]] : [], 'a phone shows the list at the top of its own page');
    shown.length = 0;
    await page.press('cd-back', { 'data-kind': 'camps' });
    assert.deepEqual(shown, [['cd-open-' + WEEK, 'center']]);
  }
  const link = await boot('#camps/' + WEEK, {}, 'goninjaW', 1100);
  assert.match(link.html(), /id="cd-title"/);
  assert.match(readFileSync(new URL('../ui/staff.js', import.meta.url), 'utf8'), /if \(ui\.gnOpen\) window\.CrmSide\.focusOn\('cd-title'/);
});

test('tonight is above the other dates on a phone, the days of a week all fit, and nothing covers Check in', async () => {
  const css = readFileSync(new URL('../ui/goninja-pages.css', import.meta.url), 'utf8');
  const night = await boot('#nights', {}, 'goninjaW', 390);
  assert.match(night.html(), /class="gn-camps nights tonight"/);
  assert.match(css, /\.gn-camps\.nights:not\(\.tonight\) \.gn-list \{ order: -1; \}/);
  const later = await boot('#nights', {}, 'goninjaV', 1100);
  assert.match(later.html(), /class="gn-camps nights"/);
  assert.match(css, /\.gn-seg\.days \{ flex-wrap: wrap;/);
  const today = await boot('#today', {}, 'goninjaW', 390);
  assert.equal(today.html().includes('compose-fab'), false);
  // The floating button is gone from every page of the live CRM since release 3, so it covers nothing anywhere.
  assert.equal((await boot('#members', {}, 'goninjaW', 390)).html().includes('compose-fab'), false);
});

test('leaving the CRM asks first when something is typed and not saved', async () => {
  const page = await boot('#afterschool');
  const kit = page.desk.context.CrmGnKid as any;
  const camps = page.desk.context.CrmCampsDesk as any;
  await page.press('ak-edit', { 'data-id': MILO });
  assert.equal(kit.dirty(), false);
  page.desk.typeInto('gk-f-note', 'New note');
  assert.equal(kit.dirty(), true);
  await page.press('gk-close');
  await page.press('gk-leave', { 'data-yes': '1' });
  assert.equal(kit.dirty(), false);
  const week = await boot('#camps/' + WEEK);
  openBox(week, 'r', WEEK);
  assert.equal((week.desk.context.CrmCampsDesk as any).dirty(), false);
  typeSpots(week, 'r', WEEK, '41');
  assert.equal((week.desk.context.CrmCampsDesk as any).dirty(), true);
  assert.equal(camps.dirty(), false);
});

/** A browser that keeps its addresses. `back` does what the button does: popstate, and hashchange when the address is another one. */
function browser(page: Page) {
  const at = page.desk.context.location as any;
  const list = [{ hash: at.hash, state: null as any }];
  let i = 0;
  // A step written with no address keeps the one it has, as in a browser.
  const put = (state: any, to?: string) => { const hash = to == null || to === '' ? at.hash : to; at.hash = hash; at.href = at.origin + '/crm/' + hash; return { hash, state }; };
  let more = 0; // the page asked for one more step back
  page.desk.context.history = {
    back: () => { more += 1; },
    get state() { return list[i].state; },
    replaceState: (state: any, _: string, hash?: string) => { list[i] = put(state, hash); },
    pushState: (state: any, _: string, hash?: string) => { list.splice(i + 1, 99, put(state, hash)); i += 1; },
  };
  const doc = page.desk.context.document as any;
  const buttons = (find: RegExp) => [...page.html().matchAll(find)].map(hit => ({ disabled: / disabled/.test(hit[0].split('>').at(-2) || hit[0]), click: () => page.desk.click(hit[1] || hit[2] || hit[3]) }));
  const open = () => buttons(/class="(?:sheet|cmd)-back" data-act="([\w-]+)"|<div class="drawer"[\s\S]*?data-act="(close)"/g);
  doc.querySelectorAll = (css: string) => (css.includes('.sheet-back') ? open() : css.includes('.mc-back') ? buttons(/<button[^>]*data-act="(mc-back|pd-board|pd-leave)"[^>]*>/g) : []);
  doc.querySelector = (css: string) => (css.includes('.sheet-back') ? open()[0] || null : null);
  // Enroll is outside the page. Here it is a box that closes with Escape.
  const enroll = { children: [] as unknown[], querySelector: (css: string) => (css === '[data-enl]' && enroll.children.length ? {} : null) };
  const byId = doc.getElementById;
  doc.getElementById = (key: string) => (key === 'enroll-desk-root' ? enroll : byId(key));
  doc.dispatchEvent = (event: any) => { if (event.key === 'Escape') enroll.children = []; };
  page.desk.context.KeyboardEvent = class { key: string; constructor(_: string, more: any) { this.key = more.key; } };
  // What a press leaves for right after it. The slow timers stay off.
  page.desk.context.setTimeout = (fn: () => void, ms: number) => { if (ms === 0) setImmediate(fn); return 0; };
  const asked: string[] = [];
  let yes = false;
  page.desk.context.confirm = (words: string) => { asked.push(words); return yes; };
  return {
    list, asked, enroll, say: (answer: boolean) => { yes = answer; },
    /** Whether the next Back leaves the CRM. */
    first: () => i === 0,
    async back(): Promise<void> {
      const was = list[i].hash;
      i -= 1;
      assert.ok(i >= 0, 'Back left the CRM');
      Object.assign(at, { hash: list[i].hash, href: at.origin + '/crm/' + list[i].hash });
      const went = at.href;
      const later: (() => void)[] = [], real = page.desk.context.setTimeout;
      page.desk.context.setTimeout = (fn: () => void, ms: number) => { if (!ms) later.push(fn); return 0; };
      page.desk.fire('window popstate', { state: list[i].state });
      if (list[i].hash !== was || at.href !== went) page.desk.fire('window hashchange', { newURL: went });
      page.desk.context.setTimeout = real;
      for (const fn of later) fn();
      await page.desk.settle();
      if (more) { more -= 1; await this.back(); }
    },
  };
}

test('Back goes one page back on the Go Ninja side, closes what is open first, and asks when something is typed', async () => {
  const page = await boot('#today');
  const web = browser(page);
  await page.press('cmd-close');
  await page.press('gh-go', { 'data-hash': '#afterschool' });
  await page.press('tab', { 'data-tab': 'camps' });
  await page.press('cd-open', { 'data-id': WEEK, 'data-kind': 'summer_week' });
  assert.deepEqual(web.list.map(one => one.hash), ['#today', '#afterschool', '#camps', '#camps/' + WEEK]);
  // A form with something typed asks, and the page under it stays.
  const spot = page.S.sessions[4].kids[0].spotId;
  await page.press('cd-facts', { 'data-id': spot });
  page.desk.typeInto('gk-f-grade', '5th');
  await web.back();
  page.has('What you typed is not saved.');
  assert.match(page.html(), /id="cd-title"/);
  await page.press('gk-leave', {});
  await page.press('gk-close');
  await page.press('gk-leave', { 'data-yes': '1' });
  // A form with nothing typed closes.
  await page.press('cd-facts', { 'data-id': spot });
  await web.back();
  assert.equal(page.html().includes('gn-sheet'), false);
  assert.match(page.html(), /id="cd-title"/);
  await web.back();
  assert.equal((page.desk.context.location as any).hash, '#camps');
  assert.equal(page.html().includes('All camps'), false);
  await web.back();
  page.has('Waunakee · 6 kids');
  // The page of a child is closed by Back too, and the list is under it.
  await page.press('ak-open', { 'data-id': MILO });
  assert.match(page.html(), /class="drawer"/);
  await web.back();
  assert.equal(page.html().includes('class="drawer"'), false);
  page.has('Waunakee · 6 kids');
  await web.back();
  page.has('See all');
  // Another address typed in the browser is not Back. A sheet does not stay over the new page.
  await page.press('gh-go', { 'data-hash': '#afterschool' });
  await page.press('gk-pick', { 'data-key': 'after_school-' + id(2003) });
  assert.match(page.html(), /id="gk-title"/);
  page.desk.context.history = { state: null, replaceState() {}, pushState() {} };
  Object.assign(page.desk.context.location as any, { hash: '#billing', href: 'https://staff.lvlupma.com/crm/#billing' });
  page.desk.fire('window popstate', { state: null });
  page.desk.fire('window hashchange', { newURL: 'https://staff.lvlupma.com/crm/#billing' });
  await page.desk.settle();
  assert.equal(/id="gk-title"/.test(page.html()), false);
  // The other side keeps the addresses it had.
  const both = await boot('#today', {}, 'goninjaW');
  await both.press('sd-set', { 'data-side': 'both' });
  const web2 = browser(both);
  await both.press('tab', { 'data-tab': 'events' });
  assert.equal(web2.list.length, 1);
});

test('an iPad that stays open overnight moves to the new day by itself, and a typed form stays', async () => {
  const page = await boot('#today');
  page.S.sessions[0].base.days[0].on = '2020-01-01';
  await page.press('gh-go', { 'data-hash': '#afterschool' });
  await page.press('ak-edit', { 'data-id': MILO });
  page.desk.typeInto('gk-f-grade', '5th');
  const asked = () => page.S.calls.filter((row: any) => /after-school|desk\/today|goninja\/sessions/.test(row.path)).map((row: any) => row.path + '?' + row.query);
  const before = asked().length;
  page.desk.fire('visibilitychange');
  await page.desk.settle();
  assert.equal(asked().length, before, 'the same day asks nothing again');
  vm.runInContext('Date = class extends Date { constructor(...at) { if (at.length) super(...at); else super(Date.now()); } }; wait(864e5)', page.desk.context as any);
  page.desk.fire('visibilitychange');
  await page.desk.settle();
  const tomorrow = new Date(Date.now() + 864e5).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  assert.ok(asked().slice(before).some((path: string) => path.startsWith('/v1/desk/today?asOf=' + tomorrow)), asked().slice(before).join(' '));
  assert.ok(asked().slice(before).some((path: string) => path.startsWith('/v1/goninja/after-school')));
  assert.equal((page.desk.context.CrmGnKid as any).dirty(), true);
  // A login without the two sides is today's CRM: nothing moves.
  const old = await boot('#today', { sides: null });
  vm.runInContext('Date = class extends Date { constructor(...at) { if (at.length) super(...at); else super(Date.now()); } }; wait(864e5)', old.desk.context as any);
  const n = old.S.calls.length;
  old.desk.fire('visibilitychange');
  await old.desk.settle();
  assert.equal(old.S.calls.length, n);
});

test('two people change one sign-up: only what was typed is sent, the rest shows what is there now', async () => {
  const page = await boot('#camps/' + WEEK);
  const row = page.S.sessions[4].kids[0];
  const path = 'PATCH /v1/goninja/spots/' + row.spotId;
  await page.press('cd-spot', { 'data-id': row.spotId });
  page.desk.typeInto('cd-f-arrives', 'Bus 9');
  page.S.replies[path] = no(409, 'changed', 'Somebody else changed this sign-up. Look again. Nothing was saved.', { row: { ...row, version: 'v2', note: 'Leaves at noon', arrives: 'Walks', paid: { how: 'gymdesk', cents: 9900, note: 'Check 12' } } });
  await page.press('cd-spot-save');
  assert.deepEqual(page.sent().at(-1).body, { version: 'v1', arrives: 'Bus 9' });
  page.has('Now on file');
  page.has('Getting here: Walks');
  page.has('Note: Leaves at noon');
  page.has('Paid: Paid in GymDesk, $99.00, Check 12');
  assert.match(page.html(), /id="cd-f-note"[^>]*value="Leaves at noon"/);
  assert.match(page.html(), /id="cd-f-arrives"[^>]*value="Bus 9"/);
  assert.match(page.html(), /id="cd-f-paid"[^>]*value="99\.00"/);
  delete page.S.replies[path];
  await page.press('cd-spot-save');
  assert.deepEqual(page.sent().at(-1).body, { version: 'v2', arrives: 'Bus 9' });
});

test('"No, two children" says what it hides and asks once more, and Edit has the way back', async () => {
  const page = await boot('#afterschool');
  page.S.after[1].twins = [twinOf({ canJoin: true })];
  page.wait(61000);
  await page.press('cmd-close');
  await page.press('gk-same', { 'data-kid': id(1002) });
  await page.press('gk-same-no');
  assert.equal(page.sent().length, 0);
  page.has('Only the other one has: Bee stings. May NOT pick up: Casey Blocked.');
  await page.press('gk-sure-back');
  page.has('Yes, one child');
  await page.press('gk-same-no');
  await page.press('gk-same-no');
  assert.equal(page.sent().at(-1).body.same, false);
  assert.equal(page.text().includes('Another Ivy'), false);
  await page.press('ak-edit', { 'data-id': id(2002) });
  page.has('Said to be another child');
  page.has('Bee stings. May NOT pick up: Casey Blocked');
  await page.press('gk-apart', { 'data-at': '0' });
  assert.deepEqual(page.sent().at(-1).body, { one: { kidId: id(1002) }, other: { kidId: id(1900) }, same: null });
  await page.press('gk-close');
  page.has('Another Ivy Fern on file has: Bee stings.');
  // Only this one has the allergy: the other one would lose the warning, so the question comes too.
  page.S.after[1].twins = [twinOf({ allergies: [], mayNot: [] })];
  page.S.after[1].allergies = [{ text: 'Milk', from: 'gn' }];
  page.wait(61000);
  await page.press('cmd-close');
  await page.press('gk-same', { 'data-kid': id(1002) });
  const before = page.sent().length;
  await page.press('gk-same-no');
  assert.equal(page.sent().length, before);
  page.has('Only this one has: Milk. After “two children” each one shows only its own.');
  await page.press('gk-close');
  page.S.after[1].allergies = [];
  // The other entry is at a location this login cannot open: it warns, and only an owner puts them together.
  page.S.after[1].twins = [twinOf({ canJoin: false, parentName: '' })];
  page.wait(61000);
  await page.press('cmd-close');
  await page.press('gk-same', { 'data-kid': id(1002) });
  page.has('The other entry is at a location you cannot open. If it is one child, ask an owner to put them together.');
  assert.equal(page.html().includes('gk-same-yes'), false);
  await page.press('gk-close');
  // GymDesk has a new first name for this child.
  page.S.after[1].twins = [twinOf({ canJoin: true, renamed: true, first: 'Ivey' })];
  page.wait(61000);
  await page.press('cmd-close');
  page.has('Ivey Fern, maybe the same child, has: Bee stings.');
  await page.press('gk-same', { 'data-kid': id(1002) });
  page.has('GymDesk has a new name under the number of Ivy Fern and Ivey Fern.');
});

test('a child who was picked up can be checked in again, and the first visit stays in sight', async () => {
  const page = await boot('#afterschool');
  const key = 'after_school-' + id(2004);
  assert.match(page.html(), new RegExp(`id="gk-back-${key}"[^>]*>Came back`));
  await page.press('gk-back', { 'data-key': key });
  assert.deepEqual(page.sent().at(-1).body, { program: 'after_school', memberId: id(2004), again: id(302) });
  page.has('Here since');
  page.has('Before that: here');
  page.has('by Robin Hale');
});

test('"Other note" is on every list of the child, in the pickup sheet and on paper', async () => {
  const note = 'Blue inhaler in the bag';
  const after = await boot('#afterschool');
  after.S.after[2].note = note;
  after.wait(61000);
  await after.press('cmd-close');
  after.has('Note: ' + note);
  await after.press('gk-pick', { 'data-key': 'after_school-' + id(2003) });
  assert.match(after.text(after.html().split('id="gk-title"')[1]), new RegExp(note));
  const home = await boot('#today');
  home.S.after[2].note = note;
  home.wait(61000);
  await home.press('cmd-close');
  home.has('Note: ' + note);
  for (const [hash, at] of [['#camps/' + WEEK, 4], ['#nights/' + NIGHT, 0]] as const) {
    const page = await boot(hash);
    Object.assign(page.S.sessions[at].kids[0], { note: 'Pays at the door' }).kid.note = note;
    page.wait(61000);
    await page.press('cmd-close');
    const [screen, paper] = page.html().split('class="gn-print"');
    assert.match(page.text(screen), new RegExp('Note: ' + note), hash);
    assert.match(page.text(paper), new RegExp('Note: ' + note + ' Note: Pays at the door'), hash);
  }
});

test('the Worker from before knows nothing about booking: no new button, no new request, and the pages work as they did', async () => {
  for (const hash of ['#camps', '#camps/' + WEEK, '#nights', '#today', '#camps/book']) {
    const page = await boot(hash);
    assert.doesNotMatch(page.html(), /data-act="gb-|id="gc-|On the website|No price yet/, hash);
    assert.equal(page.S.calls.some((row: any) => /booking|pay-config|orders|kids\/spots/.test(row.path)), false, hash);
  }
  const page = await boot('#camps/' + WEEK);
  await page.press('cd-spot', { 'data-id': page.S.sessions.find((row: any) => row.base.id === WEEK).kids[1].spotId });
  assert.doesNotMatch(page.html(), /id="cd-move"/);
  assert.match(page.html(), /id="cd-off"/);
});

const ASKED = 'Close without saving? What you typed will be gone.';
test('Back on the first page after the CRM opens closes what is open, and stays in the CRM', async () => {
  const page = await boot('#afterschool');
  const web = browser(page);
  await page.press('ak-show', { 'data-val': '' });
  // The page of a child, the pickup question, and Find.
  for (const [open, is] of [[() => page.press('ak-open', { 'data-id': MILO }), 'class="drawer"'], [() => page.press('gk-pick', { 'data-key': 'after_school-' + id(2003) }), 'id="gk-title"'], [() => page.press('cmd-open'), 'class="cmd-layer"']] as const) {
    await open();
    assert.ok(page.html().includes(is), is);
    await web.back();
    assert.equal(page.html().includes(is), false, is);
    page.has('Waunakee · 6 kids');
    assert.ok(web.first(), is);
  }
  // Closed on the page: its step is used again, so nothing piles up.
  for (let i = 0; i < 3; i += 1) { await page.press('ak-open', { 'data-id': MILO }); await page.press('close'); }
  assert.deepEqual(web.list.map(one => one.hash), ['#afterschool', '#afterschool']);
  // The step of something closed becomes the next page's, so one Back is one page.
  await page.press('tab', { 'data-tab': 'camps' });
  assert.deepEqual(web.list.map(one => one.hash), ['#afterschool', '#camps']);
  await web.back();
  page.has('Waunakee · 6 kids');
  assert.deepEqual(web.asked, []);
});

test('a press of Back after something was closed on the page still goes one page back', async () => {
  const page = await boot('#today');
  const web = browser(page);
  await page.press('cmd-close');
  await page.press('gh-go', { 'data-hash': '#afterschool' });
  await page.press('ak-open', { 'data-id': MILO });
  await page.press('close');
  await web.back();
  page.has('See all');
  assert.ok(web.first());
});

test('Back asks before a typed note on the page of a child, or a half-filled Enroll form, is gone', async () => {
  const page = await boot('#afterschool');
  const web = browser(page);
  await page.press('ak-open', { 'data-id': MILO });
  page.desk.typeInto('note-add-body', 'Mom is late on Tuesdays');
  await web.back();
  assert.deepEqual([web.asked, page.html().includes('class="drawer"')], [[ASKED], true]);
  // The answer was no, so the next Back asks again. Yes closes it.
  web.say(true);
  await web.back();
  assert.deepEqual([web.asked.length, page.html().includes('class="drawer"'), web.first()], [2, false, true]);
  delete page.desk.fields['note-add-body'];

  (page.desk.context.CrmEnrollLive as any).open = () => { web.enroll.children = [{}]; };
  await page.press('open-enroll');
  await web.back();
  assert.deepEqual([web.asked.length, web.enroll.children.length], [2, 0], 'nothing typed, nothing asked');
  await page.press('open-enroll');
  web.say(false);
  page.desk.fire('input', { target: { id: '', value: 'Avery', defaultValue: '', getAttribute: (name: string) => (name === 'data-enl' ? 's0.firstName' : null), closest: () => null, matches: () => false, classList: { contains: () => false } } });
  await web.back();
  assert.deepEqual([web.asked.length, web.enroll.children.length], [3, 1]);
  web.say(true);
  await web.back();
  assert.deepEqual([web.asked.length, web.enroll.children.length, web.first()], [4, 0, true]);
});

test('Back from one conversation goes to the list, asks about a typed reply, and one more goes to the page before', async () => {
  const page = await boot('#today');
  const talk = { id: id(900), name: 'Robin Reed', channel: 'sms', address: '+15550100120', locationId: 'goninjaW', students: [], state: 'linked' };
  page.desk.answerWith((path, body, method, query) => path === '/v1/messages/conversations' ? { status: 200, body: { conversations: [{ ...talk, preview: 'Can we come at 5?', lastFrom: 'them', at: '2026-12-26T15:00:00Z', unread: 1 }] } }
    : path.startsWith('/v1/messages/conversations/') ? { status: 200, body: { conversation: talk, messages: [{ id: id(901), direction: 'received', kind: null, subject: null, body: 'Can we come at 5?', at: '2026-12-26T15:00:00Z' }] } } : page.S.answer(path, body, method, query));
  const web = browser(page);
  await page.press('cmd-close');
  await page.press('gh-go', { 'data-hash': '#messages' });
  await page.press('mc-open', { 'data-id': talk.id });
  assert.match(page.html(), /data-act="mc-back"/);
  page.desk.fields['staff-draft'] = 'See you at 4';
  await web.back();
  assert.deepEqual([web.asked, /data-act="mc-back"/.test(page.html())], [[ASKED], true]);
  delete page.desk.fields['staff-draft'];
  await web.back();
  assert.equal(/data-act="mc-back"/.test(page.html()), false);
  page.has('All messages');
  await web.back();
  page.has('See all');
});

test('Back from one party goes to the board', async () => {
  const page = await boot('#today');
  const web = browser(page);
  await page.press('cmd-close');
  const party = /data-act="gh-go" data-party="([^"]+)"/.exec(page.html());
  assert.ok(party);
  await page.press('gh-go', { 'data-party': party[1] });
  assert.match(page.html(), /data-act="pd-board"/);
  await web.back();
  assert.equal(/data-act="pd-board"/.test(page.html()), false);
  assert.equal((page.desk.context.location as any).hash, '#parties');
  await web.back();
  page.has('See all');
});

/** Reads every list again, as the page does each half minute. */
async function again(page: Page) { page.wait(61000); page.desk.click('cmd-close'); await page.desk.settle(); }

test('on a camp day Today starts with the camp, its number and its list, and does not offer After School', async () => {
  const page = await boot('#today', {}, 'goninjaW');
  const camp = page.S.sessions[3];
  Object.assign(camp.base, { from: ahead(0), to: ahead(0), days: [{ on: ahead(0), start: '07:45', end: null }] });
  camp.kids[0].kid.visit = { id: id(777), arrivedAt: ahead(0) + 'T14:00:00.000Z', arrivedBy: 'Sam Test', leftAt: null, pickedUpBy: null };
  await again(page);
  // The first box is the camp. No box counts After School as kids who come today.
  const boxes = [...page.html().matchAll(/<button type="button" class="gn-stat"[\s\S]*?<\/button>/g)].map(hit => page.text(hit[0]).trim());
  assert.match(boxes[0], /^43 Signed up for No School Day Camp, today$/);
  // Two were in After School already, so those two still show.
  assert.ok(!boxes.some(words => /^5 After-school/.test(words)), boxes.join(' | '));
  const home = page.html();
  assert.ok(home.indexOf('No School Day Camp today') > 0 && home.indexOf('No School Day Camp today') < home.indexOf('<h2>After School'), 'the camp comes first');
  page.has('43 kids signed up 1 here now · 0 picked up · 42 not here yet');
  page.has('Starts at 7:45 AM. The end is not set yet');
  assert.equal(/id="gk-here-after_school/.test(home), false, 'no Check in for After School');
  assert.equal(page.text(home.split('<h2>Coming up')[1]).includes('No School Day Camp'), false, 'not under Coming up too');
  await page.press('gh-go', { 'data-hash': '#camps/' + camp.base.id });
  assert.match(page.html(), /id="gk-here-session-/);
  // The After School page says why, and leads to the camp list.
  await page.press('tab', { 'data-tab': 'afterschool' });
  page.has('No After School today. No School Day Camp is today. Check those kids in on the camp list.');
  assert.equal(page.html().includes('id="gk-here-after_school'), false);
  await page.press('ak-anyway');
  assert.match(page.html(), /id="gk-here-after_school/);
  await page.press('ak-camp', { 'data-id': camp.base.id });
  assert.match(page.html(), /id="cd-title"[^>]*>No School Day Camp/);
});

test('the first camp week: nobody is in After School any more, and the camp is what Today shows', async () => {
  const page = await boot('#today', { after: [] }, 'goninjaW');
  const week = page.S.sessions[4];
  Object.assign(week.base, { from: ahead(0), to: ahead(4), days: [0, 1, 2, 3, 4].map(n => ({ on: ahead(n), start: '08:30', end: '16:30' })) });
  week.kids.length = 5;
  await again(page);
  assert.match(page.text(page.html().split('class="gn-stats"')[1]).trim(), /^> 5 Signed up for Week 1: Ninja Games, today/);
  page.has('5 kids signed up 0 here now · 0 picked up · 5 not here yet');
  page.has('8:30 AM to 4:30 PM');
  assert.equal(page.text().includes('Nobody comes today'), false);
  page.has('No After School today.');
});

test('after midnight the night stays on Today and in the list until every child is picked up, and nobody new is checked in', async () => {
  const page = await boot('#today', {}, 'goninjaW');
  const night = page.S.sessions[0];
  Object.assign(night.base, { from: ahead(-1), to: ahead(-1), days: [{ on: ahead(-1), start: '18:00', end: '21:00' }] });
  night.late = true;
  night.kids[0].kid.visit = { id: id(778), arrivedAt: ahead(-1) + 'T23:00:00.000Z', arrivedBy: 'Sam Test', leftAt: null, pickedUpBy: null };
  await again(page);
  page.has('Parent Night Out, last night');
  page.has('1 kid is still here');
  await page.press('gh-go', { 'data-hash': '#nights/' + NIGHT });
  page.has('1 kid is still here');
  const key = 'session-' + night.kids[0].spotId;
  assert.match(page.html(), new RegExp('id="gk-pick-' + key));
  assert.equal(page.html().includes('id="gk-here-session-'), false);
  assert.equal(page.text().includes('Check in opens on the day.'), false);
  await page.press('gk-pick', { 'data-key': key });
  await page.press('gk-by', { 'data-name': night.kids[0].kid.parents[0].name });
  page.has('Picked up');
  assert.equal(page.text().includes('still here'), false);
  assert.match(page.html(), new RegExp('id="gk-undo-left-' + key));
  assert.equal(page.html().includes('id="gk-back-' + key), false);
});

test('no days on file is Monday to Friday, on the list, in the day filter and in Edit', async () => {
  const page = await boot('#afterschool');
  const row = (name: string) => page.html().split('<tr ').find(part => part.includes('>' + name + '<'))!;
  assert.match(page.text(row('Milo Fern')), /Days Monday to Friday/);
  assert.doesNotMatch(page.text(row('Milo Fern')), /Not set yet/);
  assert.match(row('Ivy Fern'), /aria-label="Monday, Wednesday, Friday"/);
  await page.press('ak-day', { 'data-val': 'tue' });
  assert.ok(row('Milo Fern'), 'comes every day, so also on Tuesday');
  assert.equal(row('Ivy Fern'), undefined);
  await page.press('ak-edit', { 'data-id': MILO });
  page.has('No day chosen means every school day, Monday to Friday.');
});

test('"Is this one child?" says that a parent is on file elsewhere when the login cannot see the name', async () => {
  const page = await boot('#afterschool', { after: [kid(2, 'Ivy', 'Fern', { comesToday: true, twins: [twinOf({ canJoin: false, parentName: '', parentElsewhere: true })] })] });
  await page.press('gk-same', { 'data-kid': id(1002) });
  page.has('A parent is on file at another location, and your login cannot see the name');
  assert.equal(page.text().includes('No parent on file'), false);
  const none = await boot('#afterschool', { after: [kid(2, 'Ivy', 'Fern', { comesToday: true, twins: [twinOf({ parentName: '', parentElsewhere: false })] })] });
  await none.press('gk-same', { 'data-kid': id(1002) });
  none.has('No parent on file');
});

test('with both locations, each number box of a camp or a night says which location it is for', async () => {
  const boxes = (page: Page) => [...page.html().matchAll(/<button type="button" class="gn-stat"[\s\S]*?<\/button>/g)].map(hit => page.text(hit[0]).trim()).filter(words => words.includes('Signed up'));
  const page = await boot('#today', {}, 'all');
  assert.deepEqual(boxes(page), ['6 Signed up for Parent Night Out, today · Waunakee']);
  // No camp and no night today: the next night is a box for each location that has it that day.
  Object.assign(page.S.sessions[0].base, { from: ahead(7), to: ahead(7), days: [{ on: ahead(7), start: '18:00', end: '21:00' }] });
  await again(page);
  assert.deepEqual(boxes(page).map(words => words.replace(/, [A-Z][a-z]{2} \d+/, '')).sort(), ['0 Signed up for Parent Night Out · Verona', '6 Signed up for Parent Night Out · Waunakee']);
  // The same camp week at both.
  for (const at of [4, 6]) Object.assign(page.S.sessions[at].base, { from: ahead(0), to: ahead(4), days: [0, 1, 2, 3, 4].map(n => ({ on: ahead(n), start: '08:30', end: '16:30' })) });
  await again(page);
  assert.deepEqual(boxes(page).sort(), ['1 Signed up for Week 1: Ninja Games, today · Verona', '31 Signed up for Week 1: Ninja Games, today · Waunakee']);
  // One location chosen: its name is in the head of the page already.
  const one = await boot('#today', {}, 'goninjaW');
  assert.deepEqual(boxes(one), ['6 Signed up for Parent Night Out, today']);
});

test('a second press on X, Escape or Back does not answer "What you typed is not saved"', async () => {
  const page = await boot('#camps/' + WEEK);
  const web = browser(page), at = cursor(page);
  const spot = page.S.sessions[4].kids[0].spotId;
  await page.press('cd-facts', { 'data-id': spot });
  page.desk.typeInto('gk-f-note', 'Uses an inhaler');
  // Escape and a tap beside the sheet press the same X.
  for (const _ of [1, 2, 3]) { page.tap('gk-close'); await page.desk.settle(); }
  for (const _ of [1, 2]) await web.back();
  page.has('What you typed is not saved.');
  assert.match(page.html(), /id="gk-f-note"[^>]*>Uses an inhaler</);
  assert.equal(at(), 'gk-leave-no');
  // The X took the cursor. "Keep typing" gives it back to the box it was in.
  page.desk.fire('focusin', { target: { id: 'gk-f-note' } });
  page.desk.fire('focusin', { target: { id: 'gk-leave-no' } });
  await page.press('gk-leave', {});
  assert.match(page.html(), /id="gk-f-note"[^>]*>Uses an inhaler</);
  assert.equal(page.text().includes('What you typed is not saved.'), false);
  assert.equal(at(), 'gk-f-note');
  await page.press('gk-close');
  await page.press('gk-leave', { 'data-yes': '1' });
  assert.equal(page.html().includes('gn-sheet'), false);
  // The forms of a camp list do the same.
  await page.press('cd-spot', { 'data-id': spot });
  page.desk.fire('focusin', { target: { id: 'cd-f-note' } });
  page.desk.typeInto('cd-f-note', 'Comes at nine');
  for (const _ of [1, 2, 3]) { page.tap('cd-close'); await page.desk.settle(); }
  page.has('What you typed is not saved.');
  assert.match(page.html(), /value="Comes at nine"/);
  await page.press('cd-leave', {});
  assert.equal(at(), 'cd-f-note');
  // A box that is gone by now: the title of the sheet.
  page.desk.fire('focusin', { target: { id: 'gk-f-pickup-7-name' } });
  await page.press('cd-close');
  await page.press('cd-leave', {});
  assert.equal(at(), 'gk-title');
  await page.press('cd-close');
  await page.press('cd-leave', { 'data-yes': '1' });
  assert.equal(page.html().includes('gn-sheet'), false);
});

test('a name that looks like "who it is" is asked about once, and Yes saves it', async () => {
  const page = await boot('#camps/' + WEEK);
  const spot = page.S.sessions[4].kids[0].spotId;
  page.S.replies['POST /v1/goninja/kids'] = (body: any) => (body.mayNot?.some((row: any) => row.name.replace(/\s+/g, ' ') === 'The Nguyen' && !row.full) ? no(409, 'is_full_name', 'Is “The Nguyen” the person’s full name? Nothing was saved.', { ask: 'The Nguyen' }) : undefined);
  await page.press('cd-facts', { 'data-id': spot });
  await page.press('gk-add', { 'data-list': 'mayNot' });
  page.desk.typeInto('gk-f-mayNot-0-name', 'The Nguyen ');
  await page.press('gk-save');
  page.has("Is “The Nguyen” the person's full name?");
  page.has('Yes, The Nguyen is the full name');
  await page.press('gk-full');
  assert.deepEqual(page.sent().map((row: any) => row.body.mayNot), [[{ name: 'The Nguyen', note: '' }], [{ name: 'The Nguyen', note: '', full: true }]]);
  assert.equal(page.html().includes('gn-sheet'), false);
  // Two spaces between the words: the server answers with one, and Yes still answers the question.
  await page.press('cd-facts', { 'data-id': spot });
  page.desk.typeInto('gk-f-mayNot-0-name', 'The  Nguyen');
  page.desk.typeInto('gk-f-grade', '3rd');
  await page.press('gk-save');
  await page.press('gk-full');
  assert.deepEqual([page.sent().at(-1).body.mayNot, page.sent().at(-1).body.grade], [[{ name: 'The  Nguyen', note: '', full: true }], '3rd']);
  assert.equal(page.html().includes('gn-sheet'), false);
  // The yes was for that name only.
  await page.press('cd-facts', { 'data-id': spot });
  page.desk.typeInto('gk-f-mayNot-0-name', 'The Tran');
  await page.press('gk-save');
  assert.deepEqual(page.sent().at(-1).body.mayNot, [{ name: 'The Tran', note: '' }]);
});

test('while camps are off, Today never says that nothing is coming up: it says where the sign-ups are', async () => {
  const sides = (camps: string[]) => ({ sides: { list: ['both', 'lvlup', 'goninja'], start: 'both', goninja: ['goninjaW', 'goninjaV'], lvlup: ['waunakee'], afterSchool: ['goninjaW'], camps }, noParties: true });
  const next = (page: Page) => page.text(page.html().split('<h2>Coming up')[1]);
  const off = await boot('#today', sides([]), 'all');
  assert.match(next(off), /No party in the next 7 days\. +Camps, no-school days and Parent Night Out are not in the CRM yet\. Look in GymDesk\./);
  assert.equal(/Nothing in the next days/.test(off.html()), false);
  assert.equal(/>Camps<|Parent Night Out</.test(off.html()), false, 'and the menu has no page for them');
  assert.equal(off.S.calls.some((row: any) => row.path.startsWith('/v1/goninja/sessions')), false);
  // A saved link to one of those pages opens Today.
  for (const hash of ['#camps', '#nights', '#camps/' + WEEK]) assert.match((await boot(hash, sides([]), 'all')).text(), /Coming up .*not in the CRM yet/);
  (await boot('#events', sides([]), 'all')).has('Who signed up for a camp or a Parent Night Out is still in GymDesk.');
  (await boot('#events', {}, 'all')).has('Camps, Parent Night Out and parties have their own pages.');
  assert.match(next(await boot('#today', sides(['goninjaW']), 'all')), /Camps, no-school days and Parent Night Out in Verona are not in the CRM yet/);
  assert.equal(/not in the CRM yet/.test((await boot('#today', sides(['goninjaW']), 'goninjaW')).html()), false);
  assert.equal(/not in the CRM yet/.test((await boot('#today', {}, 'all')).html()), false);
});

test('while camps are off, Today and After School say that a school break still counts as a school day', async () => {
  const sides = (camps: string[]) => ({ sides: { list: ['both', 'lvlup', 'goninja'], start: 'both', goninja: ['goninjaW', 'goninjaV'], lvlup: ['waunakee'], afterSchool: ['goninjaW'], camps } });
  const WORDS = 'The CRM does not know school breaks and no-school days yet. It counts every weekday as a school day.';
  for (const hash of ['#today', '#afterschool']) {
    (await boot(hash, sides([]))).has(WORDS);
    // With camps on, the no-school days are in the CRM and nobody comes on them.
    assert.equal((await boot(hash, sides(['goninjaW']))).text().includes(WORDS), false, hash);
  }
  // A Saturday: nobody comes, so there is no number to doubt.
  const saturday = ninja(sides([])).after.map((one: any) => ({ ...one, comesToday: false, visit: null }));
  assert.equal((await boot('#today', { ...sides([]), after: saturday })).text().includes(WORDS), false);
});
