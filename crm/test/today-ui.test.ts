/** Today: the class that matters now is open first, and an owner's page does not jump while it loads. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDesk } from './live-desk-harness.ts';
import { ANA, BEN, TODAY, full, ok } from './live-desk-fixtures.ts';

const KIDS = '00000000-0000-4000-8000-0000000000c1';
const TEENS = '00000000-0000-4000-8000-0000000000c2';
const LATE = '00000000-0000-4000-8000-0000000000c3';
const row = (id: string, title: string, time: string, more = {}) => ({ id, title, time, date: TODAY, dur: 45, locationId: 'waunakee', capacity: 20, booked: 2, waitlisted: 0, status: 'scheduled', instructor: 'Kim Ortega', program: 'Taekwondo', ...more });
const DAY = [row(KIDS, 'Kids Class', '16:30'), row(TEENS, 'Teens Class', '17:30'), row(LATE, 'Adults Class', '18:30'), row('00000000-0000-4000-8000-0000000000c4', 'Tots Class', '15:00')];
const seat = (id: string, memberId: string, firstName: string, more = {}) => ({ id, memberId, firstName, lastName: 'Sample', status: 'booked', kind: 'member', checkedInAt: null, attendance: '', bySystem: false, inThisClass: false, notInBecause: '', ...more });

type More = { sessions?: unknown[]; me?: Record<string, unknown>; also?: (path: string) => any; width?: number };
function today(clock: string, more: More = {}) {
  let roster = [seat('b1', ANA, 'Ana'), seat('b2', BEN, 'Ben')];
  return openDesk('#today', full, call => {
    const own = more.also?.(call.path);
    if (own) return own;
    if (call.path === '/v1/staff/me') return ok({ email: 'kim@example.test', name: 'Kim', role: 'staff', locationIds: ['waunakee'], allSchools: false, canFinance: false, ...more.me });
    if (call.path === '/v1/schedule/sessions') return ok({ sessions: more.sessions ?? DAY });
    if (call.path.endsWith('/roster')) return ok({ roster, canMark: false });
    if (call.path === '/v1/checkins') { roster = [seat('b1', ANA, 'Ana', { inThisClass: true, checkedInAt: TODAY + 'T22:20:00.000Z' }), roster[1]]; return ok({ result: 'recorded', id: 'c1', checkedInAt: TODAY + 'T22:20:00.000Z' }); }
    return undefined;
  }, more.width ?? 820, clock);
}
const main = (html: string) => html.slice(html.indexOf('<main'), html.indexOf('</main>'));
const words = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

test('at 4:25 PM the front desk sees the 4:30 class open, before everything else on the page', async () => {
  const page = await today('16:25');
  const said = words(main(page.html()));
  assert.match(said, /Next class 4:30 PM · Kids Class Kim Ortega Starts in 5 min 0 in, 2 to come A Ana Sample Check in/);
  const order = ['4:30 PM · Kids Class', 'Later today', '5:30 PM · Teens Class', '6:30 PM · Adults Class', 'Earlier today', 'Find or check in', 'What needs you', 'Checked in', 'Vital Stats'].map(text => said.indexOf(text));
  assert.ok(order.every(at => at > 0), order.join(' '));
  assert.deepEqual(order, order.slice().sort((a, b) => a - b), 'in this order');
  assert.doesNotMatch(said, /Tots Class/, 'a class that is over is folded');
  await page.click('home-earlier');
  assert.match(words(main(page.html())), /Earlier today 1 class 3:00 PM · Tots Class/);
});

test('a check-in in the open class counts at once, and the page stays', async () => {
  const page = await today('16:32');
  assert.match(words(main(page.html())), /On now 4:30 PM · Kids Class Kim Ortega On now 0 in, 2 to come/);
  await page.click('ci-go', { 'data-id': ANA, 'data-name': 'Ana Sample', 'data-school': 'waunakee', 'data-session': KIDS });
  assert.deepEqual(page.posts('/v1/checkins').map(call => call.body), [{ memberId: ANA, locationId: 'waunakee', source: 'staff', sessionId: KIDS }]);
  assert.match(words(main(page.html())), /4:30 PM · Kids Class Kim Ortega On now 1 in, 1 to come/);
});

test('which class is open: a quarter of an hour before the next one it is the next one', async () => {
  const page = await today('16:25');
  const { plan } = (page.context as any).CrmLiveHome;
  const open = (now: string, day: unknown[] = DAY) => plan(day, now).open.map((item: any) => item.cls.title).join('+');
  assert.equal(open('14:00'), 'Tots Class');
  assert.equal(open('15:20'), 'Tots Class');
  assert.equal(open('16:14'), 'Kids Class');
  assert.equal(open('17:14'), 'Kids Class', 'still on, and the next is more than a quarter of an hour away');
  assert.equal(open('17:16'), 'Teens Class');
  assert.equal(open('19:20'), '');
  const close = [row('1', 'Tots Class', '16:30'), row('2', 'Kids Class', '16:45'), row('3', 'Teens Class', '17:15')];
  assert.deepEqual(['16:29', '16:31', '16:44', '16:45', '16:59', '17:00'].map(now => open(now, close)), ['Tots Class', 'Tots Class', 'Tots Class', 'Kids Class', 'Kids Class', 'Teens Class'],
    'a class that just started keeps its list open while children walk in');
  assert.equal(open('16:25', [row('1', 'Kids Class', '16:30', { status: 'cancelled' }), row('2', 'Teens Class', '17:30')]), 'Teens Class', 'a canceled class does not open');
  assert.equal(open('16:25', ['A', 'B', 'C', 'D'].map(name => row(name, name, '16:30'))), '', 'four schools at once: none opens by itself');
});

test('right after a tap the open class stays, so the next tap meets the same children', async () => {
  const day = [row(KIDS, 'Kids Class', '16:30'), row(TEENS, 'Teens Class', '17:30')];
  const page = await today('17:14', { sessions: day });
  const live = page.context as any;
  const first = /class="card home-class" aria-label="([^"]*)"/;
  const redraw = async (tap: boolean) => {
    if (tap) page.press('Shift');
    await page.click('toast-off');
    return first.exec(main(page.html()))?.[1];
  };
  assert.equal(await redraw(false), 'Kids Class');
  const at = async (minutes: number, tap: boolean) => {
    const Real = live.Date;
    live.Date = class extends Real { constructor(...a: any[]) { if (a.length) super(...a); else super(Real.now() + minutes * 60000); } static now() { return Real.now() + minutes * 60000; } };
    const seen = await redraw(tap);
    live.Date = Real;
    return seen;
  };
  assert.equal(await at(2, true), 'Kids Class', 'somebody is checking children in');
  assert.equal(await at(3, false), 'Teens Class', 'nobody has touched the page for a while');
});

test('two classes at the same time have a button each', async () => {
  const page = await today('16:25', { sessions: [row(KIDS, 'Kids Class', '16:30'), row(TEENS, 'Teens Class', '16:30')] });
  assert.equal(page.html().split('class="card home-class"').length - 1, 1);
  assert.match(main(page.html()), /class="card home-class" aria-label="Kids Class"/);
  await page.click('home-class', { 'data-id': TEENS });
  assert.match(main(page.html()), /class="card home-class" aria-label="Teens Class"/);
});

test('after the last class the page says so, and the classes that are over stay folded', async () => {
  const page = await today('21:00');
  const said = words(main(page.html()));
  assert.match(said, /No more classes today\. Earlier today 4 classes Find or check in/);
  assert.doesNotMatch(said, /Kids Class/);
});

test('a list that does not load says so and can be tried again. An older server sends no count of who is in', async () => {
  let broken = true;
  const page = await today('16:35', { also: path => path.endsWith('/roster') && broken ? { status: 500, body: {} } : undefined });
  assert.match(words(main(page.html())), /Kids Class Kim Ortega On now This list did not load\. Try again/);
  broken = false;
  await page.tap('cl-again', 'Try again');
  assert.match(words(main(page.html())), /Ana Sample Check in/);
});

test('an owner sees the numbers first, no list is asked for, and what is loading keeps its room', async () => {
  let open: (value: unknown) => void = () => {};
  const waiting = new Promise(resolve => { open = resolve; });
  const page = await today('16:25', { me: { role: 'admin', canFinance: true, allSchools: true, locationIds: [] }, also: path => path === '/v1/desk/today' ? waiting.then(() => full(path)) : undefined });
  const before = main(page.html());
  assert.ok(before.indexOf('Vital Stats') < before.indexOf('Find or check in'));
  const room = /home-room home-numbers" style="min-height:(\d+)px"/.exec(before);
  assert.ok(room, 'the numbers hold their place');
  assert.ok(Number(room![1]) >= 1190, 'as tall as the numbers are');
  assert.equal(page.paths().some(path => path.endsWith('/roster')), false);
  open(null);
  await page.settle();
  const after = main(page.html());
  assert.match(after, /home-room home-numbers" data-room="numbers\|all\|/);
  assert.doesNotMatch(after, /home-room home-numbers" style/);
});

test('the room of a loaded part is measured, and used the next time', async () => {
  const page = await today('16:25');
  const { measure, room } = (page.context as any).CrmLiveHome;
  const part = (key: string, offsetHeight: number) => ({ offsetHeight, getAttribute: (name: string) => name === 'data-room' ? key : null });
  measure({ querySelectorAll: () => [part('numbers|all|21', 1604), part('', 90)] });
  assert.match(room('numbers', 'all', true, 'x'), /min-height:1604px/);
  assert.equal(JSON.parse((page.context as any).localStorage.getItem('lvlupHomeRoom'))['numbers|all|21'], 1604);
  assert.doesNotMatch(room('numbers', 'all', false, 'x', 'It did not load'), /data-room|min-height/, 'a page that failed is not remembered');
});

test('until the login is known, nothing is drawn that would trade places', async () => {
  let open: (value: unknown) => void = () => {};
  const waiting = new Promise(resolve => { open = resolve; });
  const page = await today('16:25', { also: path => path === '/v1/staff/me' ? waiting.then(() => ({ status: 500, body: {} })) : undefined });
  assert.match(words(main(page.html())), /Loading today/);
  assert.doesNotMatch(page.html(), /home-class|class="pulse/);
  open(null);
  await page.settle();
  assert.match(page.html(), /class="card home-class"/, 'a login that could not be read still gets the desk');
});
