/** Punches that never get lost, saves that go together, and the Slack message. A pretend Firebase, no network. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const read = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8');
type Tree = Record<string, any>;
const NOW = Date.parse('2027-01-13T22:00:00Z');

/** One page. `disk` is the storage of the device, which stays over a reload; `tree` is the database. */
function page(tree: Tree, disk: Map<string, string>, more: { online?: boolean; user?: Tree | null; full?: boolean; scripts?: boolean; offset?: number; clock?: number } = {}) {
  const sent: any[] = [];
  const Real = Date; // `clock`: what the device says
  class Then extends Real { constructor(...a: any[]) { if (a.length) super(...(a as [any])); else super(Then.now()); } static now() { return more.clock ?? Real.now(); } }
  const world: Tree = {
    Date: Then,
    console, Promise, Intl, TextEncoder, crypto: globalThis.crypto, setTimeout: (fn: () => void, ms: number) => (ms ? 0 : setTimeout(fn, 0)), clearTimeout() {},
    localStorage: { getItem: (key: string) => disk.get(key) ?? null, setItem: (key: string, value: string) => { if (more.full) throw new Error('full'); disk.set(key, value); } },
    navigator: { onLine: more.online !== false },
    fetch: (url: string, init: Tree) => { sent.push([url, JSON.parse(init.body)]); return Promise.resolve(new Response('{"ok":true,"dmSent":1,"notDmd":["Kim"]}')); },
    __clock: { tree, online: more.online !== false, user: more.user ?? null, offset: more.offset || 0 },
  };
  world.window = world.globalThis = world;
  vm.createContext(world);
  for (const file of ['./staff-clock-firebase.js', '../ui/clock-people.js', '../ui/clock-rules.js']) vm.runInContext(read(file), world);
  world.CrmGoogleSignIn = { database: () => (more.scripts === false ? Promise.reject(new Error('app')) : world.__clock.user ? Promise.resolve(world.firebase.database()) : Promise.reject(new Error('signed out'))) };
  vm.runInContext(read('../ui/clock-store.js'), world);
  return { S: world.CrmClockStore, R: world.CrmClockRules, box: world.__clock, down: world.__down, sent, world };
}
const plain = (value: any) => JSON.parse(JSON.stringify(value));
const settle = () => new Promise(resolve => setTimeout(resolve, 15));
const start = (): Tree => ({ ceo: { timeclock: { staff: { tc_a: { name: 'Avery Oak' } }, pins: { tc_a: 'x' } } } });
const punchIn = (R: any, d: Tree, at: number) => { const got = R.clockIn(d, 'tc_a', { error: 'unavailable' }, at, true); return { id: 'tc_a', day: got.day, eid: got.eid, way: 'in', at, save: got.save }; };
const punchOut = (R: any, d: Tree, at: number) => { const open = R.openPunch(d, 'tc_a'); return { id: 'tc_a', day: open.day, eid: open.eid, way: 'out', at, save: R.clockOut(d, 'tc_a', open, { error: 'unavailable' }, at).save }; };
const rows = (tree: Tree) => Object.values(Object.values(tree.ceo.timeclock.entries?.tc_a || {}).reduce((all: Tree, day) => ({ ...all, ...(day as Tree) }), {})) as Tree[];

test('a punch is on the device first, and leaves it when the database has it', async () => {
  const disk = new Map<string, string>();
  const one = page(start(), disk);
  one.S.open(true);
  await settle();
  assert.equal(one.S.punch(punchIn(one.R, one.S.data(), NOW)), true);
  assert.equal(one.S.waiting().length, 1);
  await settle();
  assert.equal(one.S.waiting().length, 0);
  assert.equal(rows(one.box.tree).length, 1);
});

test('in and out without internet, a reload in between, and each is written once', async () => {
  const disk = new Map<string, string>();
  const first = page(start(), disk);
  first.S.open(true);
  await settle(); // it has seen the people once, so it can start without internet later
  const second = page(start(), disk, { online: false, scripts: false });
  second.S.open(true);
  await settle();
  assert.equal(second.S.copied(), true);
  assert.equal(second.S.data().staff.tc_a.name, 'Avery Oak');
  second.S.punch(punchIn(second.R, second.S.data(), NOW));
  assert.ok(second.R.openPunch(second.S.data(), 'tc_a'), 'the page shows them in');
  const tree = start();
  const third = page(tree, disk, { online: false });
  third.S.open(true);
  await settle();
  third.S.punch(punchOut(third.R, third.S.data(), NOW + 3600000));
  await settle();
  assert.equal(third.S.waiting().length, 2, 'no answer yet, so both stay on the device');
  third.down(false);
  await settle();
  assert.equal(third.S.waiting().length, 0);
  assert.deepEqual(rows(tree).map(row => row.outAt - row.inAt), [3600000]);
  assert.equal(third.box.writes.length, 2);
});

test('the answer was lost: a punch that is there already is not written over', async () => {
  const disk = new Map<string, string>();
  const one = page(start(), disk);
  one.S.open(true);
  await settle();
  const row = punchIn(one.R, one.S.data(), NOW);
  one.S.punch(row);
  await settle();
  // Somebody typed the end meanwhile, and the device still has the start on its list.
  const place = one.box.tree.ceo.timeclock.entries.tc_a[row.day][row.eid];
  place.outAt = NOW + 5000;
  disk.set('lvlupClockWaiting', JSON.stringify([row, { ...punchOut(one.R, { entries: { tc_a: { [row.day]: { [row.eid]: { inAt: NOW } } } } }, NOW + 9000) }]));
  const two = page(one.box.tree, disk);
  two.S.open(true);
  await settle();
  assert.equal(two.S.waiting().length, 0);
  assert.equal(rows(two.box.tree)[0].outAt, NOW + 5000);
  assert.deepEqual(plain(two.S.presses()), [{ id: 'tc_a', way: 'out', at: NOW + 9000, stop: 'other', other: NOW + 5000 }], 'a press that was not used is not forgotten without a word');
  two.S.pressDone(two.S.presses()[0]);
  assert.equal(disk.get('lvlupClockPressed'), '[]');
  // The same end again is only a lost answer. A punch that a manager took away is said.
  const again = punchOut(one.R, { entries: { tc_a: { [row.day]: { [row.eid]: { inAt: NOW } } } } }, NOW + 5000);
  two.S.punch(again);
  await settle();
  assert.deepEqual([two.S.waiting().length, two.S.presses().length], [0, 0]);
  delete two.box.tree.ceo.timeclock.entries;
  two.S.punch({ ...again, at: NOW + 7 });
  await settle();
  assert.deepEqual([two.S.waiting().length, two.S.presses().map((press: Tree) => press.stop).join()], [0, 'none']);
});

/** Two devices of one person, on the same database. The phone has no internet at first. */
async function twoDevices(there: (R: any) => Tree | null) {
  const disk = new Map<string, string>();
  const tree = start();
  const phone = page(tree, disk, { online: false });
  phone.S.open(true);
  await settle();
  const press = (at: number) => phone.S.punch(punchIn(phone.R, { ...phone.S.data(), entries: {} }, at));
  const online = async () => { const made = there(phone.R); if (made) tree.ceo.timeclock.entries = { tc_a: { '2027-01-13': made } }; phone.down(false); await settle(); await settle(); };
  return { phone, tree, press, online, stops: () => plain(phone.S.presses()) };
}
const MIN = 60000;

test('in on a phone without internet, and in on the iPad: one punch, with the earlier start, and one end', async () => {
  const one = await twoDevices(() => ({ e_ipad: { inAt: NOW + 5 * MIN, inOk: true, inLoc: 'verona' } }));
  one.press(NOW);
  assert.equal(one.phone.box.writes.length, 0, 'nothing is given to Firebase while nobody can see what is there');
  await one.online();
  assert.deepEqual(rows(one.tree).map(row => [row.inAt, row.outAt ?? null]), [[NOW, null]]);
  assert.deepEqual([one.phone.S.waiting().length, one.stops()], [0, []]);
  // Out on the phone waits too: it ends the same punch.
  const two = await twoDevices(() => ({ e_ipad: { inAt: NOW + 5 * MIN, inOk: true } }));
  two.press(NOW);
  two.phone.S.punch(punchOut(two.phone.R, two.phone.S.data(), NOW + 180 * MIN));
  await two.online();
  assert.deepEqual(rows(two.tree).map(row => [row.inAt, row.outAt]), [[NOW, NOW + 180 * MIN]]);
  assert.deepEqual([two.phone.S.waiting().length, two.stops()], [0, []]);
  // In on the iPad first: that start stays.
  const three = await twoDevices(() => ({ e_ipad: { inAt: NOW - 5 * MIN, inOk: true } }));
  three.press(NOW);
  // Clock out is pressed on the phone, and still looks for the place.
  const looking = { id: 'tc_a', way: 'out', at: NOW + MIN, eid: three.phone.R.openPunch(three.phone.S.data(), 'tc_a').eid };
  three.phone.S.press(looking);
  await three.online();
  assert.deepEqual(rows(three.tree).map(row => row.inAt), [NOW - 5 * MIN]);
  assert.deepEqual(three.stops(), [{ ...looking, eid: 'e_ipad' }], 'the press goes to the punch that is there');
});

test('in on a phone without internet, and in and out on the iPad: nothing is added, and it is said', async () => {
  const one = await twoDevices(() => ({ e_ipad: { inAt: NOW + 5 * MIN, outAt: NOW + 181 * MIN } }));
  one.press(NOW);
  one.phone.S.punch(punchOut(one.phone.R, one.phone.S.data(), NOW + 180 * MIN));
  await one.online();
  assert.equal(rows(one.tree).length, 1);
  assert.equal(one.phone.S.waiting().length, 0);
  assert.deepEqual(one.stops(), [{ id: 'tc_a', way: 'in', at: NOW, stop: 'twice', from: NOW + 5 * MIN, to: NOW + 181 * MIN, out: NOW + 180 * MIN }]);
});

test('punches at other times, and one forgotten the day before, are no reason to refuse one', async () => {
  const one = await twoDevices(() => ({ e_ipad: { inAt: NOW - 300 * MIN, outAt: NOW - 200 * MIN }, e_later: { inAt: NOW + 90 * MIN } }));
  one.press(NOW);
  one.phone.S.punch(punchOut(one.phone.R, one.phone.S.data(), NOW + 60 * MIN));
  await one.online();
  assert.equal(rows(one.tree).length, 3);
  const two = await twoDevices(() => null);
  two.tree.ceo.timeclock.entries = { tc_a: { '2027-01-12': { e_old: { inAt: NOW - 1440 * MIN } } } };
  two.phone.S.punch(punchIn(two.phone.R, {}, NOW));
  await two.online();
  assert.deepEqual(rows(two.tree).map(row => row.inAt), [NOW - 1440 * MIN, NOW]);
  assert.deepEqual(two.stops(), []);
});

test('a device with the wrong time: it knows how far it is off, also at a start without internet', async () => {
  const disk = new Map<string, string>();
  const OFF = 40 * MIN;
  const one = page(start(), disk, { offset: OFF, clock: NOW - OFF });
  one.S.open(true);
  await settle();
  assert.equal(one.S.now(), NOW);
  const two = page(start(), disk, { online: false, scripts: false, clock: NOW - OFF + 5 * MIN });
  two.S.open(true);
  await settle();
  assert.equal(two.S.now(), NOW + 5 * MIN);
});

test('a press before the connection, on a device with the wrong time: the right time, and the mark for a manager', async () => {
  const OFF = 40 * MIN;
  const pressed = async (offset: number, at = NOW) => {
    const tree = start();
    const one = page(tree, new Map(), { online: false, offset, clock: at });
    one.S.open(true);
    await settle();
    const row = { ...punchIn(one.R, one.S.data(), at), raw: at };
    one.S.punch(row);
    one.S.punch({ ...punchOut(one.R, one.S.data(), at + 60 * MIN), raw: at + 60 * MIN });
    one.down(false);
    await settle();
    await settle();
    assert.equal(one.S.waiting().length, 0);
    const days = tree.ceo.timeclock.entries.tc_a;
    return { row: rows(tree)[0], many: rows(tree).length, day: Object.keys(days).join() };
  };
  const slow = await pressed(OFF);
  assert.deepEqual([slow.many, slow.row.inAt, slow.row.outAt, slow.row.inOk, slow.row.outOk, slow.row.inClock, slow.row.outClock], [1, NOW + OFF, NOW + OFF + 60 * MIN, false, false, true, true]);
  const fast = await pressed(-OFF);
  assert.deepEqual([fast.row.inAt, fast.row.outAt], [NOW - OFF, NOW - OFF + 60 * MIN]);
  const fine = await pressed(4000);
  assert.deepEqual([fine.row.inAt, fine.row.inClock], [NOW, undefined], 'a few seconds are nothing');
  // 11:40 PM on the device is 12:20 AM: another day.
  const night = await pressed(OFF, Date.parse('2027-01-14T05:40:00Z'));
  assert.deepEqual([night.many, night.day], [1, '2027-01-14']);
});

test('a press is on the device from the first moment, also over a reload, and on a device that keeps nothing it is on the page', async () => {
  const disk = new Map<string, string>();
  const press = { id: 'tc_a', way: 'in', at: NOW, eid: null };
  page(start(), disk).S.press(press);
  assert.deepEqual(JSON.parse(disk.get('lvlupClockPressed')!), [press]);
  const next = page(start(), disk, { online: false }).S;
  assert.deepEqual(plain(next.presses()), [press]);
  next.press({ ...press, stop: 'away' });
  assert.deepEqual(plain(next.presses()), [{ ...press, stop: 'away' }], 'one press stays one');
  const none = page(start(), new Map(), { full: true }).S;
  none.press(press);
  assert.equal(none.presses().length, 1);
  none.pressDone(press);
  assert.equal(none.presses().length, 0);
});

test('what stays on a device: names and open punches, and the PIN only of who typed it there', async () => {
  const tree = start();
  const all = tree.ceo.timeclock;
  all.staff.tc_a = { name: 'Avery Oak', loc: 'verona', email: 'avery@example.test', fullTime: true, ptoDays: 8, hireDate: '2024-01-01', slackId: 'U1' };
  all.staff.tc_b = { name: 'Blake Pine', email: 'blake@example.test' };
  all.pins = { tc_a: 'aaa', tc_b: 'bbb' };
  all.entries = { tc_b: { '2027-01-13': { e_1: { inAt: NOW - 5, inLat: 1, inLng: 2, inAcc: 9 } } } };
  const disk = new Map<string, string>();
  const one = page(tree, disk);
  one.S.open(true);
  await settle();
  const copy = () => JSON.parse(disk.get('lvlupClockCopy')!);
  assert.deepEqual(copy().pins, {});
  one.S.knows('tc_b');
  assert.deepEqual(copy().pins, { tc_b: 'bbb' });
  assert.deepEqual(copy().staff, { tc_a: { name: 'Avery Oak', loc: 'verona', fullTime: true }, tc_b: { name: 'Blake Pine', loc: null } });
  assert.deepEqual(copy().entries, { tc_b: { '2027-01-13': { e_1: { inAt: NOW - 5 } } } });
  // The next start knows it still, and a new PIN goes into the copy.
  all.pins.tc_b = 'new';
  const two = page(tree, disk);
  two.S.open(true);
  await settle();
  assert.deepEqual(copy().pins, { tc_b: 'new' });
});

test('a refused punch stays on the device and is tried again', async () => {
  const disk = new Map<string, string>();
  const one = page(start(), disk);
  one.S.open(true);
  await settle();
  one.box.refuse = true;
  const row = punchIn(one.R, one.S.data(), NOW);
  one.S.punch(row);
  one.S.punch({ ...row, way: 'out', at: NOW + 1, save: { [`entries/tc_a/${row.day}/${row.eid}/outAt`]: NOW + 1 } });
  await settle();
  assert.equal(one.S.waiting().length, 2);
  one.box.refuse = false;
  one.S.retry();
  await settle();
  one.S.retry();
  await settle();
  assert.equal(one.S.waiting().length, 0);
  assert.equal(rows(one.box.tree)[0].outAt, NOW + 1);
});

test('a device that keeps nothing says so when there is no internet', async () => {
  const one = page(start(), new Map(), { full: true, online: false });
  one.S.open(true);
  await settle();
  assert.equal(one.S.punch(punchIn(one.R, { staff: {} }, NOW)), false);
});

test('one save is all or nothing, and a CRM page never puts punches of the clock on top', async () => {
  const user = { email: 'kim.oak@example.test' };
  const tree = { ...start(), staff: { 'kim,oak@example,test': { dashRole: 'lead' } } };
  const one = page(tree, new Map([['lvlupClockWaiting', '[{"id":"tc_a"}]']]), { user });
  one.S.open(false);
  await settle();
  assert.equal(one.S.own().dashRole, 'lead');
  assert.equal(one.S.data().entries, undefined);
  await one.S.save({ 'schedule/tc_a/2027-01-13/s_1': { start: '16:00' }, 'schedule/tc_a/2027-01-12/s_0': null });
  assert.equal(one.box.writes.length, 1);
  assert.equal(one.box.writes[0].length, 2);
  one.box.refuse = true;
  await assert.rejects(one.S.save({ 'schedule/tc_a/x': 1 }));
  assert.equal(one.S.saving(), 0);
});

test('Slack: the key comes from the database only, and without it nothing is sent', async () => {
  const user = { email: 'kim@example.test' };
  const with_ = page({ ...start(), config: { reportProxyUrl: 'https://slack.example.test/', webhookSecret: 'made-up' } }, new Map(), { user });
  with_.S.open(false);
  await settle();
  const got = await with_.S.slack({ mode: 'all', weekLabel: '1/11–1/17', affectedIds: [], note: '' });
  assert.deepEqual(JSON.parse(JSON.stringify(got)), { ok: true, sent: 1, missed: ['Kim'], why: '' });
  assert.deepEqual(with_.sent, [['https://slack.example.test/notify-schedule', { secret: 'made-up', mode: 'all', weekLabel: '1/11–1/17', affectedIds: [], note: '' }]]);
  const without = page(start(), new Map(), { user });
  without.S.open(false);
  await settle();
  assert.equal((await without.S.slack({})).ok, false);
  assert.equal(without.sent.length, 0);
});

test('the old clock and the links to it are still there', () => {
  const door = readFileSync(new URL('../../staff-front-door.js', import.meta.url), 'utf8');
  assert.match(door, /name === 'clock' \|\| hash\.indexOf\('#clock'\) === 0\) \{\s+return CLASSIC/);
  assert.match(read('../ui/live-pages.js'), /CLOCK_URL = '\/#clock'/);
  assert.match(read('../ui/clock-kiosk.js'), /classic\.html#clock/);
  const files = ['../clock-sw', 'clock-rules', 'clock-store', 'shift-desk', 'staff-schedule', 'time-off', 'hours', 'clock-setup', 'clock-kiosk'].map(name => read(`../ui/${name}.js`)).join('\n');
  assert.doesNotMatch(files, /[\w.]+@[\w.]+\.(com|net|org)/, 'no email of anybody');
  assert.doesNotMatch(files, /secret:\s*['"]/, 'no key');
  assert.doesNotMatch(files + read('../clock.html'), /(?:tel|sms):\d/);
});
