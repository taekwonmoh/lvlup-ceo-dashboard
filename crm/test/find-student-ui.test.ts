/** Finding a student, opening them, and getting back, on the live desk with a stubbed server. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ANA, BEN, full, ok } from './live-desk-fixtures.ts';
import { openDesk, type Reply, type Sent } from './live-desk-harness.ts';

const NOON = '2026-12-24T22:32:00.000Z';
const CAL = '00000000-0000-4000-8000-000000000003';
const LEE = '00000000-0000-4000-8000-0000000000f1';
const recorded = ok({ result: 'recorded', id: 'c1', checkedInAt: NOON }, 201);

async function desk(hash: string, special: (sent: Sent, query: URLSearchParams) => Reply | undefined = () => undefined, width = 1280) {
  const page = await openDesk(hash, full, special, width);
  const find = async (q: string) => { page.click('cmd-open'); page.typeInto('cmd-q', q); await page.settle(); };
  return { ...page, find };
}
const hits = (...members: object[]) => (call: Sent) => call.path === '/v1/checkins' ? recorded : call.path === '/v1/members/search' ? ok({ members }) : undefined;
const ana = { id: ANA, kind: 'student', name: 'Ana Alder', locationId: 'waunakee', status: 'active', rank: 'Orange Belt', age: 10, parent: 'Pat Alder' };
const cal = { id: CAL, kind: 'student', name: 'Cal Alder', locationId: 'verona', status: 'active', rank: 'White Belt', age: 7, parent: 'Pat Alder' };
const access = (on: boolean, more: object = {}) => ({ role: 'staff', platformRole: on ? 'owner' : 'front_desk', email: 'kim@example.test', name: 'Kim Ortega', locationIds: ['waunakee', 'verona'], canFinance: on, access: { revenue: on, billing: on, payroll: on, reports: on, pos: on, events: on, messaging: on, settings: on }, ...more });

test('Enter opens the student and checks nobody in; Check in is its own button with an Undo', async () => {
  const page = await desk('#today', hits(ana, cal));
  await page.find('alder');
  assert.match(page.text(), /Ana Alder Age 10 · Parent Pat Alder · Orange Belt · .*Waunakee/);
  assert.match(page.text(), /Enter opens the student/);
  page.press('Enter');
  await page.settle();
  assert.equal(page.posts('/v1/checkins').length, 0);
  assert.match(page.html(), /class="drawer"/);
  assert.doesNotMatch(page.html(), /class="cmd-layer"/);

  await page.find('alder');
  await page.click('ci-go', { 'data-id': CAL, 'data-name': 'Cal Alder', 'data-school': 'verona' });
  assert.deepEqual(page.posts('/v1/checkins').map(row => row.body), [{ memberId: CAL, locationId: 'verona', source: 'staff' }]);
  assert.match(page.html(), /class="cmd-layer"[\s\S]*Cal Alder[\s\S]*In at 4:32 PM/);
  assert.match(page.html(), /class="ci-bar" data-over="find">[\s\S]*Cal Alder[\s\S]*In at 4:32 PM[\s\S]*data-act="ci-undo"/, 'the result and Undo are in the bar, not above the list');
});

test('Find shows eight people, then all of them, and says who left and who is a lead', async () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ ...cal, id: CAL.slice(0, -2) + (10 + i), name: 'Zed Number' + i }));
  const page = await desk('#today', hits(...many, { ...cal, id: LEE, kind: 'lead', name: 'Zed Fox', status: 'new', rank: null }, { ...cal, name: 'Zed Gone', status: 'cancelled' }));
  await page.find('zed');
  assert.equal((page.html().match(/data-kind="member"/g) || []).length, 8);
  assert.match(page.text(), /Show all 14/);
  await page.click('cmd-go', { 'data-kind': 'more' });
  assert.equal((page.html().match(/data-kind="member"/g) || []).length, 13);
  assert.match(page.text(), /Zed Fox Lead/);
  assert.match(page.text(), /Zed Gone Canceled/);
  assert.doesNotMatch(page.html(), new RegExp(`data-act="ci-go" data-id="${CAL}"`), 'a canceled student has no Check in');
});

test('a student at another of the login’s schools is found and opened without moving the school picker', async () => {
  const page = await desk('#today', hits(cal));
  page.typeInto('school-scope', 'waunakee');
  await page.find('cal');
  assert.match(page.text(), /Cal Alder Age 7 · Parent Pat Alder · White Belt · .*Verona/);
  const picked = /<option value="[^"]*" selected/.exec(page.html())?.[0];
  page.press('Enter');
  await page.settle();
  assert.match(page.text(), /Cal Alder/);
  assert.equal(/<option value="[^"]*" selected/.exec(page.html())?.[0], picked);
});

test('a one-school login is never shown a student from another school', async () => {
  const one = { role: 'staff', platformRole: 'front_desk', email: 'kim@example.test', name: 'Kim', locationIds: ['waunakee'], allSchools: false };
  const page = await desk('#today', call => call.path === '/v1/me' || call.path === '/v1/staff/me' ? ok(one) : hits(cal)(call));
  await page.find('cal');
  assert.doesNotMatch(page.text(), /Cal Alder/);
});

test('a lead opens as its own profile over the page, and Back closes it', async () => {
  const page = await desk('#today', hits({ ...cal, id: LEE, kind: 'lead', name: 'Zoe Fox', parent: 'Lee Fox', status: 'new', rank: null }));
  await page.find('zoe');
  page.press('Enter');
  await page.settle();
  assert.equal(page.where(), `#lead/${LEE}`);
  assert.match(page.html(), /class="drawer lead-drawer"[\s\S]{0,600}Zoe Fox/);
  page.back();
  await page.settle();
  assert.equal(page.where(), '#today');
  assert.doesNotMatch(page.html(), /lead-drawer/);
});

test('a lead who asked at three schools is one row that says where else', async () => {
  const page = await desk('#today', hits({ ...cal, id: LEE, kind: 'lead', name: 'Zoe Fox', parent: 'Lee Fox', status: 'new', rank: null, locationId: 'verona', alsoAt: ['waunakee', 'deforest'] }));
  await page.find('zoe');
  assert.equal((page.html().match(/data-kind="lead"/g) || []).length, 1);
  assert.match(page.text(), /Zoe Fox Lead[\s\S]{0,80}Verona, also a lead at Waunakee and DeForest/);
});

test('refund, tax, and declined find their pages, and only for a login that may open them', async () => {
  const me = (on: boolean) => (call: Sent) => call.path === '/v1/me' || call.path === '/v1/staff/me' ? ok(access(on))
    : call.path.startsWith('/v1/admin/billing/') ? (on ? ok({ on: false, rows: [], candidates: [] }) : undefined) : call.path === '/v1/members/search' ? ok({ members: [] }) : undefined;
  const pages: [string, RegExp][] = [['refund', /Transactions/], ['receipt', /Transactions/], ['tax', /Sales tax/], ['declined', /Failed payments/], ['price', /Memberships/], ['cancel class', /Schedule/]];
  const owner = await desk('#today', me(true));
  for (const [word, page] of pages) { await owner.find(word); assert.match(owner.html().split('cmd-layer')[1] || '', page, word); }
  await owner.find('tax');
  await owner.click('cmd-go', { 'data-kind': 'page', 'data-tab': 'money', 'data-hash': '#sales-tax', 'data-money': 'tax' });
  assert.match(owner.html(), /data-view="tax" aria-pressed="true"/);
  const front = await desk('#today', me(false));
  for (const [word, page] of pages.slice(0, 4)) { await front.find(word); assert.doesNotMatch(front.html().split('cmd-layer')[1] || '', page, word); }
});

test('a search that failed says so instead of "nothing matches"', async () => {
  const page = await desk('#today', call => call.path === '/v1/members/search' ? { status: 500, body: {} } : undefined);
  await page.find('qqq');
  assert.match(page.text(), /The search did not load, so some people may be missing/);
  assert.doesNotMatch(page.text(), /Nothing matches/);
  const works = await desk('#today', hits());
  await works.find('qqq');
  assert.match(works.text(), /Nothing matches/);
});

/* ---- Back, and links ---- */
const desks = (call: Sent) => call.path === '/v1/desk/members/' + BEN ? ok({ memberId: BEN, locationId: 'verona', profile: { status: 'hold' }, family: { members: [], guardians: [] }, contacts: [], payments: [], attendance: [] }) : undefined;
const CLASS = '00000000-0000-4000-8000-0000000000a1';
const EVENT = '00000000-0000-4000-8000-0000000000e1';
const shows = (page: { html: () => string }) => ({
  student: /class="drawer"/.test(page.html()), list: /roster-sheet/.test(page.html()), event: /event-sheet/.test(page.html()), page: /<h1>([^<]*)/.exec(page.html())?.[1],
});

test('Back walks from a student to the class list to Today', async () => {
  const page = await desk('#today', desks);
  const start = page.depth();
  await page.click('class-open', { 'data-id': CLASS });
  assert.equal(page.where(), '#class/' + CLASS);
  await page.click('open', { 'data-id': ANA });
  assert.equal(page.where(), '#member/' + ANA);
  assert.deepEqual([shows(page).student, shows(page).list], [true, true]);
  assert.ok(page.html().indexOf('roster-sheet') < page.html().indexOf('class="drawer"'), 'the student is drawn in front of the class list');
  page.back(); await page.settle();
  assert.deepEqual([shows(page).student, shows(page).list, page.where()], [false, true, '#class/' + CLASS]);
  page.back(); await page.settle();
  assert.deepEqual([shows(page).student, shows(page).list, page.depth()], [false, false, start]);
});

test('Members, a student, then Back: the same page, and X does the same as Back', async () => {
  const page = await desk('#today');
  await page.click('tab', { 'data-tab': 'people' });
  assert.equal(page.where(), '#members');
  const members = page.depth();
  await page.click('open', { 'data-id': ANA });
  assert.equal(page.depth(), members + 1);
  await page.click('close');
  assert.deepEqual([page.where(), page.depth(), shows(page).student], ['#members', members, false]);
  await page.click('open', { 'data-id': ANA });
  page.back(); await page.settle();
  assert.deepEqual([page.where(), page.depth(), shows(page).student], ['#members', members, false]);
  page.back(); await page.settle();
  assert.match(page.html(), /class="navbtn on"[^>]*data-tab="today"|data-tab="today"[^>]*aria-current/);
});

test('typing, a filter, Find and a message add nothing to Back', async () => {
  const page = await desk('#members');
  const at = page.depth();
  page.typeInto('people-q', 'ana'); await page.settle();
  await page.click('filter', { 'data-id': 'hold' });
  await page.find('ana');
  await page.click('cmd-close');
  await page.click('compose-open');
  await page.click('compose-close');
  assert.equal(page.depth(), at);
});

test('a student link opens after sign-in, and an event link too', async () => {
  const page = await desk('#member/' + ANA);
  assert.deepEqual([shows(page).student, page.where()], [true, '#member/' + ANA]);
  assert.match(page.text(), /Orange Belt/);
  await page.click('close');
  assert.deepEqual([shows(page).student, page.where(), page.depth()], [false, '#members', 0]);
  const event = await desk('#event/' + EVENT);
  assert.equal(shows(event).event, true);
  assert.match(event.text(), /Winter Camp/);
});

test('a link this login may not open says so and shows nothing else', async () => {
  for (const id of [CAL, 'not-a-student']) for (const status of [403, 404]) {
    const page = await desk('#member/' + id, call => call.path.startsWith('/v1/desk/members/') ? { status, body: { error: { message: 'No.' } } } : undefined);
    const drawer = page.html().split('class="drawer"')[1].split('</nav>')[0].replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
    assert.match(drawer, /Close This student could not be opened with your login\.\s*$/);
  }
});

test('Back after a check-in, a save and a payment page sends nothing again', async () => {
  const page = await desk('#today', hits(ana));
  await page.click('open', { 'data-id': ANA });
  await page.click('ci-go', { 'data-id': ANA, 'data-name': 'Ana Alder', 'data-school': 'waunakee' });
  await page.click('open-pos');
  assert.equal(page.where(), '#pos');
  const sent = page.sent.length;
  for (let i = 0; i < 3; i += 1) { page.back(); await page.settle(); }
  for (let i = 0; i < 3; i += 1) { page.forward(); await page.settle(); }
  assert.equal(page.sent.length, sent);
  assert.doesNotMatch(page.html(), /pm-sheet|mp-sheet/);
});

test('old saved links still open their pages', async () => {
  for (const [hash, says] of [['#leads', /Members pipeline/], ['#transactions-refund', /data-view="transactions" aria-pressed="true"/], ['#radar', /Retention Radar/], ['#schedule', /Schedule/], ['#messages-history', /Messages/], ['#failed-payments', /Payments to fix/]] as [string, RegExp][]) {
    const page = await desk(hash);
    assert.match(page.html(), says, hash);
    assert.equal(page.where(), hash);
    await page.click('tab', { 'data-tab': 'events' });
    page.back(); await page.settle();
    assert.match(page.html(), says, 'back to ' + hash);
  }
});

test('Back walks the stages of the pipeline one by one, and Forward goes the same way again', async () => {
  const stages: [string, string][] = [['leads', '#leads'], ['active', '#pipeline/active'], ['hold', '#pipeline/hold'], ['canceled', '#pipeline/canceled'], ['trials', '#trials']];
  const asked: string[] = [];
  const page = await openDesk('#today', full, (call, query) => { if (call.path === '/v1/members/pipeline') asked.push(query.get('status') || ''); return undefined; });
  const start = page.depth();
  const at = () => [page.where(), page.depth() - start];
  await page.click('tab', { 'data-tab': 'people' });
  for (const [stage] of stages) await page.click(stage === 'leads' ? 'member-stage' : 'pipe-bucket', { 'data-stage': stage, 'data-bucket': stage });
  assert.deepEqual(at(), ['#trials', 6]);
  for (let i = 3; i >= 0; i -= 1) {
    page.back(); await page.settle();
    assert.deepEqual(at(), [stages[i][1], i + 2]);
    assert.equal(asked[asked.length - 1], stages[i][0], 'the list of that stage is asked for');
  }
  page.back(); await page.settle();
  assert.deepEqual(at(), ['#members', 1]);
  for (let i = 0; i < 5; i += 1) { page.forward(); await page.settle(); assert.deepEqual(at(), [stages[i][1], i + 2]); }
  // A saved link to a stage opens it.
  assert.equal((await desk('#pipeline/hold')).where(), '#pipeline/hold');
});
