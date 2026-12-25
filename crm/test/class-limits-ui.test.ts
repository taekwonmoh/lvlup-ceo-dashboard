/**
 * Settings, Memberships, "Limit classes by membership", against a stubbed API. Invented people.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const ok = (body: unknown): Reply => ({ status: 200, body });
const refuse = (status: number, message: string): Reply => ({ status, body: { error: { code: 'x', message } } });
const PAGE = '/v1/settings/waunakee/class-access';
const plans = () => [
  { key: 'new "thing"', name: 'New "Thing" <b>', group: null, perWeek: null, state: 'new', students: 1 },
  { key: 'flex', name: 'Black Belt Journey', group: 'standard', perWeek: 2, state: 'guess', students: 146 },
  { key: 'adp', name: 'ADP Add-On', group: 'adp', perWeek: null, state: 'checked', students: 4 },
];
const classes = () => [
  { key: 'family', title: 'Family Class', kind: 'everybody', counts: true, state: 'guess', upcoming: 2 },
  { key: 'legacy', title: 'LVLUP - LEGACY', kind: 'adp', counts: true, state: 'checked', upcoming: 4 },
];
const view = (over = {}) => ({ locationId: 'waunakee', on: false, version: 'v1', plans: plans(), classes: classes(), can: { change: true }, ...over });
const look = (over = {}) => ({
  from: '2027-01-04', to: '2027-01-17', seen: 's1', counts: { students: 1, pastLimit: 1, closedClass: 0, booked: 9, noPlanSet: 2 },
  toCheck: { plans: 1, classes: 1 }, notSet: { plans: 1, classes: 0 },
  students: [{ memberId: 'm1', name: 'Ivy <i>Test', seats: [{ sessionId: 'c', title: 'LVLUP - Beginners', when: 'Fri, Jan 8 at 5:00 PM', why: 'Class 3 this week. The membership gives 2.' }] }], ...over,
});
const settings = (loc: string) => ({
  locationId: loc,
  sections: { memberships: { values: { cancelNoticeDays: 30, holdMaxDays: null, holdsPerYear: null }, saved: false, version: 'm1', ...(loc === 'goninjaW' ? { goNinja: true } : {}) } },
  status: { charging: true, monthlyBilling: 'off', receiptsSending: true, connections: [] }, plans: [], can: { money: true, owner: true },
});

async function open(opts: { view?: object; look?: object; answer?: (path: string, body: any) => Reply | undefined; loc?: string; load?: Reply } = {}) {
  const loc = opts.loc || 'waunakee';
  const sent: { path: string; body: any }[] = [];
  const page = bootDesk('#settings', (path, body) => {
    if (body && path.startsWith('/v1/settings/')) { sent.push({ path, body }); const reply = opts.answer?.(path, body); if (reply) return reply; }
    if (path === '/v1/staff/me') return ok({ allSchools: true, role: 'admin', email: 's@example.test' });
    if (path === '/v1/me/prefs') return ok({ home_school: loc });
    if (path === `/v1/settings/${loc}`) return ok(settings(loc));
    if (path === PAGE) return opts.load || ok(view(opts.view));
    if (path === PAGE + '/preview') return ok(look(opts.look));
    return ok({});
  });
  await page.settle();
  const click = async (act: string, attrs: Record<string, string> = {}) => { page.click(act, attrs); await page.settle(); };
  await click('set-page', { 'data-id': 'memberships' });
  const type = (list: string, row: string, key: string, value: string | boolean) => page.type('lim-field', { 'data-list': list, 'data-row': row, 'data-key': key }, value);
  return { ...page, sent, click, type, text: () => page.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') };
}

test('the page says off, shows both lists with what to check, and escapes every name', async () => {
  const page = await open();
  assert.match(page.text(), /Limit classes by membership Off at Waunakee\. Nobody is limited\./);
  assert.match(page.text(), /What each membership gives \(1 to check, 1 not set yet\)/);
  assert.match(page.text(), /What kind each class is \(1 to check\)/);
  assert.ok(page.html().includes('New &quot;Thing&quot; &lt;b&gt;'));
  assert.doesNotMatch(page.html(), /"Thing" <b>/);
  assert.match(page.text(), /146 students Please check This is right/);
  assert.equal(page.count(PAGE), 1);
  assert.doesNotMatch(page.html(), /data-act="lim-on"/, 'it cannot be turned on before the list of students is read');
});

test('Go Ninja has no class limits here', async () => {
  const page = await open({ loc: 'goninjaW' });
  assert.doesNotMatch(page.text(), /Limit classes by membership/);
  assert.equal(page.count('/v1/settings/goninjaW/class-access'), 0);
});

test('someone who is not an owner can look but not change', async () => {
  const page = await open({ view: { can: { change: false } } });
  assert.match(page.text(), /Only an owner can change them/);
  assert.doesNotMatch(page.html(), /data-act="lim-(save|right|all)"/);
  await page.click('lim-look');
  assert.match(page.text(), /Ivy/);
  assert.doesNotMatch(page.html(), /data-act="lim-on"/);
});

test('turning on shows the names first and sends the mark of that list', async () => {
  const page = await open({ answer: (_path, body) => ok(view({ on: body.on })) });
  await page.click('lim-look');
  assert.match(page.text(), /9 students booked\. 1 student would be stopped: 1 with too many classes in a week, 0 in a class the membership does not open\./);
  assert.match(page.text(), /Still a first guess: 1 membership and 1 class name\./);
  assert.match(page.text(), /Ivy &lt;i&gt;Test Fri, Jan 8 at 5:00 PM, LVLUP - Beginners\. Class 3 this week/);
  assert.match(page.text(), /They keep the classes they have/);
  await page.click('lim-on');
  assert.deepEqual(page.sent, [{ path: PAGE + '/switch', body: { on: true, seen: 's1' } }]);
  assert.match(page.text(), /On at Waunakee\./);
  await page.click('lim-off');
  assert.deepEqual(page.sent[1].body, { on: false });
  assert.match(page.text(), /Off at Waunakee\./);
});

test('when the list of students changed, it is read again and nothing says On', async () => {
  const page = await open({ answer: () => refuse(409, 'The list of students changed. Read it again before you turn this on.') });
  await page.click('lim-look');
  await page.click('lim-on');
  assert.match(page.text(), /The list of students changed/);
  assert.match(page.text(), /Off at Waunakee\./);
  assert.equal(page.count(PAGE + '/preview'), 2);
});

test('one save sends only the rows that changed, and "This is right" sends the guess as it is', async () => {
  const page = await open({ answer: () => ok(view({ version: 'v2' })) });
  page.type('plans', 'new "thing"', 'group', 'standard');
  page.type('plans', 'new "thing"', 'perWeek', '3');
  page.type('classes', 'legacy', 'kind', 'regular');
  await page.click('lim-save');
  assert.deepEqual(page.sent[0].body, { version: 'v1', plans: [{ key: 'new "thing"', group: 'standard', perWeek: 3 }], classes: [{ key: 'legacy', kind: 'regular', counts: true }] });
  await page.click('lim-right', { 'data-list': 'plans', 'data-row': 'flex' });
  assert.deepEqual(page.sent[1].body, { version: 'v2', plans: [{ key: 'flex', group: 'standard', perWeek: 2 }], classes: [] });
  page.type('classes', 'family', 'counts', false);
  await page.click('lim-all', { 'data-list': 'classes' });
  assert.deepEqual(page.sent[2].body.classes, [{ key: 'family', kind: 'everybody', counts: false }]);
});

test('picking Standard for a new membership starts at two a week, not at no limit', async () => {
  const page = await open({ answer: () => ok(view()) });
  page.type('plans', 'new "thing"', 'group', 'standard');
  await page.click('lim-save');
  assert.deepEqual(page.sent[0].body.plans, [{ key: 'new "thing"', group: 'standard', perWeek: 2 }]);
});

test('a number that is not one is not sent, and a refused save keeps what was typed', async () => {
  const page = await open({ answer: () => refuse(409, 'Someone else changed these lists.') });
  page.type('plans', 'flex', 'perWeek', 'two');
  await page.click('lim-save');
  assert.equal(page.sent.length, 0);
  assert.match(page.text(), /Black Belt Journey: type how many classes a week/);
  page.type('plans', 'flex', 'perWeek', '3');
  await page.click('lim-save');
  assert.match(page.text(), /Someone else changed these lists/);
  assert.match(page.html(), /value="3"/);
  assert.equal(page.count(PAGE), 3, 'read once, sent once, then read again');
  await page.click('lim-undo');
  assert.doesNotMatch(page.html(), /value="3"/);
});

test('a page that does not load says so and can be tried again', async () => {
  const page = await open({ load: refuse(500, 'Something went wrong.') });
  assert.match(page.text(), /Something went wrong\. Try again/);
  assert.equal(page.count(PAGE), 1, 'it does not ask over and over');
  await page.click('lim-retry');
  assert.equal(page.count(PAGE), 2);
});

test('an add-on or a fee asks for no number, and a Competition Team class never uses up a class', async () => {
  const page = await open({ answer: () => ok(view()) });
  page.type('plans', 'flex', 'group', 'competition');
  page.type('classes', 'legacy', 'kind', 'competition');
  await page.click('lim-look');
  assert.match(page.text(), /Opens Competition Team classes\. Changes nothing else\./);
  await page.click('lim-save');
  assert.deepEqual(page.sent[0].body, { version: 'v1', plans: [{ key: 'flex', group: 'competition', perWeek: null }], classes: [{ key: 'legacy', kind: 'competition', counts: false }] });
  for (const word of ['LEGACY', 'Competition Team', 'Tiger Leaders', 'ADP and Legacy']) assert.ok(page.html().includes(`>${word}</option>`), word);
});

test('a membership shared by two students is named when nobody can tell whose add-on it is', async () => {
  const page = await open({ look: { shared: ['Ivy <i>Test'] } });
  await page.click('lim-look');
  assert.match(page.text(), /share a membership with somebody else.*both get it: Ivy &lt;i&gt;Test\./);
});
