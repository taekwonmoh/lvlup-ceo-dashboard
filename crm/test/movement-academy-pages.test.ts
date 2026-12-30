/** The Movement Academy page of the Go Ninja side, against invented answers: the class list, adding a class, its ages, and the home page. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { bootDesk } from './live-desk-harness.ts';
import { ahead, id, kid, ninja } from './gn-pages-fixtures.ts';

const saved = (goninja: string) => ({ lvlupStaffSide: JSON.stringify({ side: 'goninja', goninja }) });
const weekly = (from: number, n: number) => Array.from({ length: n }, (_, i) => ahead(from + i * 7));
const child = (n: number, first: string, extra: Record<string, unknown> = {}) => ({ spotId: id(7000 + n), version: 'v1', arrives: null, note: '', source: 'staff', paid: { how: 'gymdesk', cents: 13900, note: '' }, kid: { ...kid(n, first, 'Sample', { visit: null, waiver: { on: null, note: null } }), ...extra } });
const klass = (n: number, name: string, days: string[], spots: number, kids: unknown[], start: string, end: string, minAge: number | null, maxAge: number | null, locationId = 'goninjaW') => ({
  base: { id: id(600 + n), locationId, kind: 'movement_academy', name, status: 'on', days: days.map(on => ({ on, start, end })), from: days[0], to: days.at(-1), spots, minAge, maxAge }, kids, off: [], changes: [],
});
const night = { base: { id: id(650), locationId: 'goninjaW', kind: 'parent_night_out', name: 'Parent Night Out', status: 'on', days: [{ on: ahead(9), start: '18:00', end: '21:00' }], from: ahead(9), to: ahead(9), spots: 40 }, kids: [], off: [], changes: [] };
const CLASSES = () => [
  klass(1, 'Ages 5 to 6, early class', weekly(14, 8), 10, [child(1, 'Riley'), child(2, 'Avery')], '18:00', '18:30', 5, 6),
  klass(2, 'Ages 6 to 7, later class', weekly(14, 8), 2, [child(3, 'Sam'), child(4, 'Kai')], '18:30', '19:00', 6, 7),
  klass(3, 'Ages 8 to 12', weekly(14, 8), 12, [], '19:15', '20:00', 8, 12),
  // In its fourth week, with a child who has nothing on file about allergies.
  klass(4, 'Running class', weekly(-21, 8), 10, [child(5, 'Uma')], '17:00', '17:30', 5, 6),
  night,
];

async function boot(hash: string, more: Record<string, unknown> = {}, width = 1360) {
  const S = ninja({ sessions: CLASSES(), priceAt: ['goninjaW'], ...more });
  const desk = bootDesk(hash, S.answer, width, '', saved('goninjaW'));
  await desk.settle();
  const text = () => desk.html().replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/&#39;|’/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');
  const press = async (act: string, attrs: Record<string, string> = {}) => { desk.click(act, attrs); await desk.settle(); };
  const sent = () => S.calls.filter((row: any) => row.method !== 'GET' && row.path.startsWith('/v1/goninja/'));
  return { desk, S, text, press, sent, html: () => desk.html(), has: (words: string) => assert.ok(text().includes(words), words + ' <- ' + text().slice(0, 3000)) };
}

test('Movement Academy has its own page beside Camps and Parent Night Out, with every class, its time, ages and spots', async () => {
  const page = await boot('#academy');
  assert.match(page.html(), /<h1>Movement Academy<\/h1>/);
  assert.match(page.html(), /id="cd-date"[^>]*>Add a class</);
  for (const words of ['Ages 5 to 6, early class', '(8 classes)', '6:00 PM to 6:30 PM', '7:15 PM to 8:00 PM', '2 of 10', 'Full. Sign-up is closed.']) page.has(words);
  assert.match(page.text(), /(Sun|Mon|Tues|Wednes|Thurs|Fri|Satur)days, /);
  // A name that starts with the ages of the class says them once. Any other name gets the ages after the time.
  assert.doesNotMatch(page.text(), /6:00 PM to 6:30 PM · Ages/);
  page.has('5:00 PM to 5:30 PM · Ages 5 to 6');
  // "8 classes" and "Ages 5 to 6" do not break in the middle on a narrow card.
  assert.match(page.html(), /\(8\u00a0classes\)/);
  assert.match(page.html(), /Ages\u00a05\u00a0to\u00a06</);
  const style = readFileSync(new URL('../ui/goninja-pages.css', import.meta.url), 'utf8');
  assert.match(style, /\.gn-bill \{[^}]*gap: 8px 0;/, 'the line above the total has no gap in it');
  assert.ok(!page.text().includes('Parent Night Out ·') && !/Add a date|camp weeks|free credit/i.test(page.text()), 'only classes are on this page');
  // The menu of the Go Ninja side has it, and the other pages do not list classes.
  const side = readFileSync(new URL('../ui/side.js', import.meta.url), 'utf8');
  assert.match(side, /id: 'academy', group: 'Programs', title: 'Movement Academy'[^}]*tab: 'academy', hash: '#academy'[^}]*need: 'camps'/);
  assert.match(side, /academy: 'goninja'/);
  const camps = await boot('#nights');
  assert.ok(!camps.text().includes('Ages 5 to 6, early class'));
});

test('one class opens with its list, a button for each class day, and "All classes" goes back', async () => {
  const page = await boot('#academy/' + id(601));
  for (const words of ['Ages 5 to 6, early class ·', 'Riley Sample', 'Avery Sample', 'All classes']) page.has(words);
  assert.equal((page.html().match(/data-act="cd-day"/g) || []).length, 8, 'eight class days');
  assert.match(page.html(), /data-act="cd-back" data-kind="academy"/);
  assert.match(page.html(), /id="cd-edit"[^>]*>Change the name, time or ages</);
  await page.press('cd-edit');
  page.has('Youngest age');
  page.desk.typeInto('cd-f-minAge', '7');
  await page.press('cd-edit-save');
  page.has('The oldest age is below the youngest age.');
  page.desk.typeInto('cd-f-minAge', '4');
  await page.press('cd-edit-save');
  const body = page.sent().at(-1).body;
  assert.deepEqual([page.sent().at(-1).method, body.minAge, body.maxAge, body.start, body.end], ['PATCH', 4, 6, '18:00', '18:30']);
  page.has('Ages 4 to 6');
});

test('Back from a class list, and the address #academy, open Movement Academy and not Members', async () => {
  const members = /<h1>(Members|Ninja Movement Academy)<\/h1>|This list loads from the live roster/;
  const page = await boot('#academy');
  await page.press('cd-open', { 'data-id': id(601), 'data-kind': 'movement_academy' });
  assert.equal(page.desk.where(), '#academy/' + id(601));
  // The browser's Back, or a swipe back: popstate, then hashchange.
  page.desk.back();
  await page.desk.settle();
  page.desk.fire('window hashchange', { newURL: (page.desk.context.location as any).href });
  await page.desk.settle();
  assert.equal(page.desk.where(), '#academy');
  assert.match(page.html(), /<h1>Movement Academy<\/h1>/);
  assert.doesNotMatch(page.html(), members);
  assert.doesNotMatch(page.html(), /data-act="cd-back"/);
  // The address typed or linked, from another Go Ninja page and from the LVLUP side.
  for (const from of [await boot('#today'), await boot('#today')]) {
    from.desk.go('#academy');
    await from.desk.settle();
    assert.match(from.html(), /<h1>Movement Academy<\/h1>/);
    assert.doesNotMatch(from.html(), members);
  }
  const other = await boot('#today');
  await other.press('sd-set', { 'data-side': 'lvlup' });
  other.desk.go('#academy');
  await other.desk.settle();
  assert.match(other.html(), /<h1>Movement Academy<\/h1>/);
});

test('the sample page, which has no sides, keeps its old Members view at #academy', async () => {
  const page = await boot('#today', { sides: null });
  const context = page.desk.context as any;
  context.CRM_LIVE_DESK = false;
  for (const file of ['preview/gymdesk-counts-2026-11-30.js', 'ui/sample-roster.js']) vm.runInContext(readFileSync(new URL('../' + file, import.meta.url), 'utf8'), context);
  page.desk.go('#academy');
  await page.desk.settle();
  assert.match(page.html(), /<h1>Ninja Movement Academy<\/h1>/);
});

test('Add a class: a first day and a number of weeks make the class days, with ages, a limit and a price', async () => {
  const page = await boot('#academy');
  await page.press('cd-date');
  for (const words of ['Add a class', 'First class', 'How many weeks', 'Youngest age', 'Oldest age', 'Number of spots', 'Price for all its classes, in dollars']) page.has(words);
  page.desk.typeInto('cd-f-name', 'Ages 7 to 9');
  page.desk.typeInto('cd-f-from', ahead(30));
  await page.press('cd-date-save');
  page.has('Type when the class starts and when it ends.');
  page.desk.typeInto('cd-f-start', '19:00');
  page.desk.typeInto('cd-f-end', '19:30');
  page.desk.typeInto('cd-f-weeks', '17');
  await page.press('cd-date-save');
  page.has('Type how many weeks, from 1 to 16.');
  page.desk.typeInto('cd-f-weeks', '7');
  page.desk.typeInto('cd-f-minAge', '7');
  page.desk.typeInto('cd-f-maxAge', '9');
  page.desk.typeInto('cd-f-spots', '12');
  page.desk.typeInto('cd-f-price', '119');
  assert.equal(page.sent().length, 0);
  await page.press('cd-date-save');
  const sent = page.sent().at(-1);
  assert.deepEqual([sent.method, sent.path, sent.body.kind, sent.body.name, sent.body.minAge, sent.body.maxAge, sent.body.spots, sent.body.priceCents], ['POST', '/v1/goninja/sessions', 'movement_academy', 'Ages 7 to 9', 7, 9, 12, 11900]);
  assert.deepEqual(sent.body.days, weekly(30, 7).map(on => ({ on, start: '19:00', end: '19:30' })));
  page.has('Ages 7 to 9 ·');
  // A login that does not handle payments there gets no price box, and sends none.
  const plain = await boot('#academy', { priceAt: [] });
  await plain.press('cd-date');
  assert.ok(!plain.text().includes('in dollars'));
});

test('Today: a class that is running is not in "Needs a look" week after week, and classes that start on one day are one line', async () => {
  const page = await boot('#today');
  page.has('Movement Academy: 3 classes start');
  assert.ok(!/Running class/.test(page.text().split('Coming up')[1] || ''), 'a running class is not coming up');
  assert.ok(!/Running class/.test((page.text().split('Needs a look')[1] || '').split('Coming up')[0]), 'and is not looked at for eight weeks');
  page.has('Parent Night Out');
  // A class of today is a card of today, with check in.
  const today = await boot('#today', { sessions: [klass(5, 'Class of today', weekly(-14, 8), 10, [child(6, 'Riley')], '17:00', '17:30', 5, 6)] });
  today.has('Class of today today');
});

test('the young-child words follow the ages of the class, and the camps keep theirs', () => {
  const root: any = { document: {} };
  new Function('window', 'globalThis', readFileSync(new URL('../ui/gn-kid.js', import.meta.url), 'utf8'))(root, root);
  const say = root.CrmGnKid.youngWords;
  assert.equal(say('Uma', '', '4', '2027-01-11', { min: 5, max: 6 }), 'Uma is 4. The website books ages 5 to 6 for this class. You can add Uma here.');
  assert.equal(say('Uma', '', '5', '2027-01-11', { min: 5, max: 6 }), '');
  assert.equal(say('Uma', '2018-01-01', '', '2027-01-11', { min: 5, max: 6 }), 'Uma is 9. The website books ages 5 to 6 for this class. You can add Uma here.');
  assert.equal(say('Uma', '', '5', '2027-06-14'), 'Uma is under 7. The website books from age 7. You can add Uma here.');
  assert.equal(say('Uma', '', '6', '2027-06-14', null, 6), '');
  assert.equal(say('Uma', '', '5', '2027-06-14', null, 6), 'Uma is under 6. The website books from age 6. You can add Uma here.');
  assert.deepEqual([root.CrmGnKid.agesWords({ min: 8, max: 12 }), root.CrmGnKid.agesWords({ min: 6, max: null }), root.CrmGnKid.agesWords({ min: null, max: null })], ['ages 8 to 12', 'ages 6 and up', '']);
});
