/** The staff screens for free first classes, drawn from invented answers. No network. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = (name: string) => readFileSync(new URL(`../ui/${name}`, import.meta.url), 'utf8');
const plain = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const el = (attrs: Record<string, string>) => ({ getAttribute: (name: string) => attrs[name] ?? null });
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function page(answers: Record<string, any>) {
  const calls: Array<{ path: string; method: string; body: any }> = [];
  const said: string[][] = [];
  const document = { activeElement: null, body: null, querySelectorAll: () => [], getElementById: () => null, addEventListener() {} };
  const window: any = { document };
  const context = vm.createContext({ window, document, Intl, Date, Promise, JSON, Object, Math, String, Number, Array, setTimeout });
  for (const name of ['first-class.js', 'first-class-settings.js', 'live-home.js']) vm.runInContext(code(name), context);
  const ctx = {
    ui: { tab: 'people', peopleView: 'settings' } as Record<string, unknown>, scope: 'verona', render() {}, toast: (...args: string[]) => said.push(args), school: (id: string) => ({ name: id }),
    esc: (value: unknown) => String(value ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!), enrolled: [] as string[],
    enroll(id: string) { ctx.enrolled.push(id); }, book() {}, changed() {},
    async api(path: string, options: any = {}) {
      calls.push({ path, method: options.method || 'GET', body: options.body && JSON.parse(JSON.stringify(options.body)) });
      const key = Object.keys(answers).find(item => path.startsWith(item));
      const got = key ? answers[key] : { status: 404, body: { error: { message: 'Not found.' } } };
      return { ok: !got.status || got.status < 400, status: got.status || 200, body: got.body ?? got };
    },
  };
  return { first: window.CrmFirstClass, settings: window.CrmFirstClassSettings, home: window.CrmLiveHome, ctx, calls, said };
}

const NOW = Date.now();
const booking = (over: Record<string, unknown> = {}) => ({
  bookingId: 'b1', leadId: 'l1', sessionId: 's1', locationId: 'verona', name: 'Ava Example', first: 'Ava', age: '6', program: 'Tigers', startsAt: new Date(NOW - 600_000).toISOString(), when: 'Tue, Jan 5 at 4:30 PM',
  mark: '', waiver: false, note: '', enrolled: false, flags: [], parent: 'Dana Example', phone: '+16085550100', email: 'dana@example.test', ...over,
});
const task = (kind: string, over: Record<string, unknown> = {}, people = [booking()]) => ({ kind, id: 't1', locationId: 'verona', at: '', people, ...over });
const desk = (over: Record<string, unknown> = {}) => ({ today: [], unmarked: [], tasks: [], canBook: true, ...over });

test('nothing to show is nothing on the page', async () => {
  const p = page({ '/v1/first-classes/desk': desk() });
  assert.equal(p.first.todayHtml(p.ctx), '');
  await p.first.load(p.ctx);
  assert.equal(p.first.todayHtml(p.ctx), '');
  assert.equal(p.first.tasksHtml(p.ctx), '');
  // Go Ninja never asks.
  const n = page({}); n.ctx.scope = 'goninjaW';
  await n.first.load(n.ctx);
  assert.deepEqual(n.calls, []);
  assert.equal(n.first.todayHtml(n.ctx), '');
});

test('what a family typed is shown as text, never as page code', async () => {
  const bad = '<img src=x onerror=alert(1)>';
  const row = booking({ name: bad, first: bad, note: bad, parent: bad, email: bad, flags: [bad], phone: bad });
  const p = page({ '/v1/first-classes/desk': desk({ today: [row], tasks: [task('ask', { requestId: 'r1', askedFor: bad }, [row])] }) });
  await p.first.load(p.ctx);
  const html = p.first.todayHtml(p.ctx) + p.first.tasksHtml(p.ctx) + p.first.rosterHtml({ id: 'b1', leadId: 'l1', firstName: bad, lastName: bad, note: bad, age: bad, startsAt: row.startsAt }, 'verona', true) +
    p.first.leadHtml({ id: 'l1', locationId: 'verona', name: bad, firstClass: { bookingId: 'b1', startsAt: row.startsAt, when: bad, mark: '' } }, true);
  assert.equal(html.includes('<img'), false);
  assert.match(html, /&lt;img src=x/);
});

test('the buttons match the clock: early, during, and after marking', async () => {
  const at = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();
  const words = (row: any) => plain(page({}).first.rosterHtml({ id: 'b1', leadId: 'l1', firstName: 'Ava', lastName: '', ...row }, 'verona', true));
  assert.doesNotMatch(words({ startsAt: at(5) }), /Here|Did not come/);
  assert.match(words({ startsAt: at(1) }), /Here/);
  assert.doesNotMatch(words({ startsAt: at(1) }), /Did not come/);
  assert.match(words({ startsAt: at(-1) }), /Here.*Did not come/);
  assert.match(words({ startsAt: at(-1), mark: 'here' }), /Here Undo Ava Enroll now Ava/);
  assert.match(words({ startsAt: at(-1), mark: 'absent' }), /Did not come\. Undo/);
  assert.doesNotMatch(words({ startsAt: at(-1), mark: 'here', enrolled: true }), /Undo|Enroll now/);
  assert.doesNotMatch(words({ startsAt: at(-1), canceled: true }), /Undo|Did not come|More/);
});

test('Here sends the class time it was drawn for, and a refusal is shown on the row', async () => {
  const row = booking();
  const p = page({ '/v1/first-classes/desk': desk({ today: [row] }), '/v1/first-classes/b1/here': { status: 409, body: { error: { code: 'moved', message: 'This family moved to Thu, Jan 7 at 4:30 PM. The list is updated.' } } } });
  await p.first.load(p.ctx);
  p.first.handle('fc-here', el({ 'data-id': 'b1', 'data-at': row.startsAt, 'data-name': 'Ava' }), p.ctx);
  await tick(); await tick();
  assert.deepEqual(p.calls.find(call => call.method === 'POST')!.body, { startsAt: row.startsAt });
  assert.match(plain(p.first.todayHtml(p.ctx)), /This family moved to Thu/);
  assert.equal(p.calls.filter(call => call.path.includes('/desk')).length, 2, 'the list is read again');
});

test('a login without the desk gets no booking buttons and no contact', async () => {
  const p = page({ '/v1/first-classes/desk': desk({ canBook: false, today: [booking({ parent: undefined, phone: undefined, email: undefined })] }) });
  await p.first.load(p.ctx);
  const text = plain(p.first.todayHtml(p.ctx));
  assert.match(text, /Here Ava Example Did not come/);
  assert.doesNotMatch(text, /Walk-in|More|Dana|608/);
});

test('one task for each request, five at a time', async () => {
  const two = task('new', {}, [booking(), booking({ bookingId: 'b2', leadId: 'l2', name: 'Ben Example', first: 'Ben', when: 'Tue, Jan 5 at 5:15 PM' })]);
  const p = page({ '/v1/first-classes/desk': desk({ tasks: [two, task('moved'), task('missed'), task('canceled'), task('school_canceled'), task('ask', { requestId: 'r', askedFor: 'Saturday' }), task('unfinished', { requestId: 'r2' })] }) });
  await p.first.load(p.ctx);
  const some = plain(p.first.tasksHtml(p.ctx));
  assert.match(some, /New first class booked: Ava Example, Tue, Jan 5 at 4:30 PM; Ben Example, Tue, Jan 5 at 5:15 PM Call or text to confirm\. Dana Example · \(608\) 555-0100/);
  assert.match(some, /Show all 7/);
  assert.doesNotMatch(some, /Saturday/);
  p.first.handle('fc-all', el({}), p.ctx);
  assert.match(plain(p.first.tasksHtml(p.ctx)), /Asked for a time: Ava Example, age 6\. Saturday.*Started but did not book/);
});

test('a full class needs a second press, and an older class is asked about first', async () => {
  const full = { id: 'c1', when: 'Thu, Jan 7 at 4:30 PM', label: 'Tigers, ages 5 to 7', taken: 2, spots: 2, full: true, fits: true };
  const answers: Record<string, any> = { '/v1/first-classes/desk': desk({ tasks: [task('missed')] }), '/v1/first-classes/open': { classes: [full] }, '/v1/first-classes/book': { status: 409, body: { error: { code: 'mark_first', message: 'Did Ava come on Dec 10?' }, mark: { bookingId: 'b0', startsAt: 'x', first: 'Ava' } } } };
  const p = page(answers);
  await p.first.load(p.ctx);
  p.first.handle('fc-book', el({ 'data-key': 't:t1l1', 'data-lead': 'l1', 'data-school': 'verona', 'data-name': 'Ava' }), p.ctx);
  await tick(); await tick();
  assert.match(plain(p.first.tasksHtml(p.ctx)), /Full, 2 of 2/);
  p.first.onInput({ getAttribute: () => 'classId', value: 'c1' }, p.ctx);
  assert.match(plain(p.first.tasksHtml(p.ctx)), /This class is full, 2 of 2\. Book anyway/);
  p.first.handle('fc-go', el({}), p.ctx);
  await tick(); await tick();
  assert.deepEqual(p.calls.find(call => call.path.endsWith('/book'))!.body, { classId: 'c1', overFull: true, anyAge: false, leadId: 'l1' });
  assert.match(plain(p.first.tasksHtml(p.ctx)), /Did Ava come on Dec 10\? Yes, they came No/);
});

const settings = (over: Record<string, unknown> = {}) => ({
  locationId: 'verona', on: false, onAt: null, onBy: '', version: 1, canChange: true, bookedHere: [],
  messages: [{ key: 'confirm_email', name: 'Booking confirmation, email', when: 'Right after they book', on: false, timed: false, followUp: false, approved: true, samples: [{ about: 'Child', subject: 'Ava’s first class', text: 'Hi <b>Dana</b>', approved: true }, { about: 'Adult', subject: 'You', text: 'Hi', approved: false }] },
    { key: 'changed', name: 'New time or canceled', when: 'When it changes', on: false, timed: false, followUp: false, approved: false, samples: [{ about: 'Text', text: 'New time', approved: false }] }],
  sending: { email: true, text: false, scheduled: false, followUps: false, test: false },
  checks: { kinds: ['Tigers, ages 5 to 7'], spots: 4, classes: 2, unread: [], waiver: false, links: true, gymdeskChecked: null, gymdeskClosed: null }, ...over,
});

test('Here asks about the older class, marks it, and then marks today', async () => {
  const row = booking();
  const answers: Record<string, any> = { '/v1/first-classes/desk': desk({ today: [row] }), '/v1/first-classes/b0/absent': { ok: true, mark: 'absent' }, '/v1/first-classes/b1/here': { status: 409, body: { error: { code: 'mark_first', message: 'Did Ava come on Dec 10?' }, mark: { bookingId: 'b0', startsAt: 'old', first: 'Ava' } } } };
  const p = page(answers);
  await p.first.load(p.ctx);
  p.first.handle('fc-here', el({ 'data-id': 'b1', 'data-at': row.startsAt, 'data-name': 'Ava' }), p.ctx);
  await tick(); await tick();
  assert.match(plain(p.first.todayHtml(p.ctx)), /Did Ava come on Dec 10\? Yes, they came No Never mind/);
  answers['/v1/first-classes/b1/here'] = { ok: true, mark: 'here' };
  p.first.handle('fc-first', el({ 'data-mark': 'absent' }), p.ctx);
  for (let n = 0; n < 6; n++) await tick();
  assert.deepEqual(p.calls.filter(call => call.method === 'POST').map(call => [call.path.replace('/v1/first-classes/', ''), call.body.startsAt]), [['b1/here', row.startsAt], ['b0/absent', 'old'], ['b1/here', row.startsAt]]);
  assert.deepEqual(p.said.at(-1), ['ok', 'Ava is marked here.']);
});

test('a waiting list and a moved class each say who to call', async () => {
  const p = page({ '/v1/first-classes/desk': desk({ tasks: [task('promoted'), task('school_moved')] }) });
  await p.first.load(p.ctx);
  const text = plain(p.first.tasksHtml(p.ctx));
  assert.match(text, /A spot opened: Ava Example was on the waiting list and is now booked for Tue, Jan 5 at 4:30 PM\. Call them/);
  assert.match(text, /The class time changed: Ava Example is now booked/);
});

test('Not real offers the rest of the burst, with only the matching ones ticked', async () => {
  const others = [{ bookingId: 'b7', name: 'Kay <b>', when: 'Thu', same: true }, { bookingId: 'b8', name: 'Real Family', when: 'Fri', same: false }];
  const p = page({ '/v1/first-classes/desk': desk({ tasks: [task('new')] }), '/v1/first-classes/b1/not-real': { ok: true, removed: 1, others }, '/v1/first-classes/b7/not-real': { ok: true, removed: 1, others: [] } });
  await p.first.load(p.ctx);
  p.first.handle('fc-ask', el({ 'data-id': 'b1', 'data-ask': 'not-real', 'data-name': 'Ava', 'data-at': booking().startsAt }), p.ctx);
  p.first.handle('fc-sure', el({}), p.ctx);
  for (let n = 0; n < 4; n++) await tick();
  const html = p.first.tasksHtml(p.ctx);
  assert.match(html, /data-id="b7" checked/); assert.doesNotMatch(html, /data-id="b8" checked/); assert.doesNotMatch(html, /Kay <b>/);
  p.first.handle('fc-others', el({}), p.ctx);
  for (let n = 0; n < 4; n++) await tick();
  const call = p.calls.filter(item => item.method === 'POST').at(-1)!;
  assert.deepEqual([call.path, call.body], ['/v1/first-classes/b7/not-real', { also: [] }]);
  assert.doesNotMatch(p.first.tasksHtml(p.ctx), /made up too/);
});

test('an email typed online for a blank one is asked about, and only Yes saves it', async () => {
  const typed = { requestId: 'r9', by: 'Sam Sample', email: 'sam@example.test', phone: '' };
  const row = booking({ email: '', typed });
  const p = page({ '/v1/first-classes/desk': desk({ today: [row], tasks: [task('new', {}, [row])] }), '/v1/first-classes/requests/r9/contact': { ok: true, saved: true } });
  await p.first.load(p.ctx);
  for (const html of [p.first.todayHtml(p.ctx), p.first.tasksHtml(p.ctx)]) {
    assert.match(plain(html), /Typed online by Sam Sample: sam@example\.test It is not saved for Ava yet\. Ask the family\. Is it theirs\? Yes, save it/);
  }
  p.first.handle('fc-theirs', el({ 'data-id': 'r9', 'data-lead': 'l1', 'data-name': 'Ava' }), p.ctx);
  await tick();
  assert.deepEqual(p.calls.find(call => call.path.endsWith('/contact')), { path: '/v1/first-classes/requests/r9/contact', method: 'POST', body: { leadId: 'l1', theirs: true } });
  assert.deepEqual([...p.said[0]], ['ok', 'Saved for Ava.']);
  await tick();
  p.first.handle('fc-not-theirs', el({ 'data-id': 'r9', 'data-lead': 'l1', 'data-name': 'Ava' }), p.ctx);
  assert.equal(p.calls.filter(call => call.path.endsWith('/contact')).at(-1)!.body.theirs, false);
  // Nothing to ask, nothing drawn.
  const q = page({ '/v1/first-classes/desk': desk({ today: [booking({ typed: null })] }) });
  await q.first.load(q.ctx);
  assert.doesNotMatch(q.first.todayHtml(q.ctx), /Typed online/);
});

test('only the owner sees the switch, and turning it on asks about messages first with every one off', async () => {
  const p = page({ '/v1/first-classes/settings/verona': settings() });
  p.settings.html(p.ctx, 'verona'); await tick();
  let html = p.settings.html(p.ctx, 'verona');
  assert.match(plain(html), /Off Families book in GymDesk, as they do now\. Turn on/);
  assert.match(plain(html), /Subject: Ava’s first class Hi &lt;b&gt;Dana/);
  p.settings.handle('fcs-step', el({ 'data-step': 'on' }), p.ctx, 'verona');
  html = p.settings.html(p.ctx, 'verona');
  assert.match(plain(html), /Which messages should families get\?.*Recommended.*Not done yet.*Not yet Turn on booking anyway/);
  assert.equal(/ checked/.test(html), false);
  assert.match(plain(html), /These bookings get no email yet: Adult\./);
  assert.match(plain(html), /New time or canceled.*These words are not approved yet/);
  assert.match(html, /id="set-fcs-pick-changed"[^>]* disabled/);
  // Without the email the owner has to say so, and that answer is sent on its own.
  assert.match(plain(html), /The confirmation email is off\. Families would get nothing in writing\..*Turn on booking without a confirmation email/);
  p.settings.handle('fcs-on', el({}), p.ctx, 'verona');
  assert.deepEqual(p.calls.at(-1)!.body, { version: 1, booking: true, anyway: true, noConfirmation: false, messages: {} });
  await tick(); await tick();
  const tick1 = (act: string, key: string, checked: boolean) => p.settings.change({ getAttribute: (name: string) => (name === 'data-act' ? act : key), checked }, p.ctx, 'verona', true);
  tick1('fcs-pick', 'confirm_email', true);
  assert.doesNotMatch(plain(p.settings.html(p.ctx, 'verona')), /without a confirmation email/);
  tick1('fcs-pick', 'confirm_email', false);
  tick1('fcs-noemail', '', true);
  p.settings.handle('fcs-on', el({}), p.ctx, 'verona');
  assert.deepEqual(p.calls.at(-1)!.body, { version: 1, booking: true, anyway: true, noConfirmation: true, messages: { confirm_email: false } });

  assert.doesNotMatch(html, /lvlupma\.com\/book/, 'the website link is only there once booking is on');
  for (const [id, slug] of [['verona', 'verona'], ['eastmad', 'east-madison']]) {
    const live = page({ ['/v1/first-classes/settings/' + id]: settings({ on: true, onAt: '2026-12-20T18:00:00.000Z' }) });
    live.settings.html(live.ctx, id); await tick();
    assert.ok(live.settings.html(live.ctx, id).includes('href="https://lvlupma.com/book?location=' + slug + '"'));
  }

  const reader = page({ '/v1/first-classes/settings/verona': settings({ canChange: false }) });
  reader.settings.html(reader.ctx, 'verona'); await tick();
  html = reader.settings.html(reader.ctx, 'verona');
  assert.match(plain(html), /Only the owner turns this on or off/);
  assert.doesNotMatch(html, /fcs-on|data-step="on"|fcs-closed/);
  assert.match(html, /role="switch"[^>]* disabled/);
  assert.match(html, /data-step="gymdesk"/, 'a school lead can still bring bookings in');
});

test('booking cannot be turned on with no class to book, and Go Ninja has no switch', async () => {
  const checks = { ...settings().checks, spots: 0, kinds: [] };
  const p = page({ '/v1/first-classes/settings/verona': settings({ checks }) });
  p.settings.html(p.ctx, 'verona'); await tick();
  p.settings.handle('fcs-step', el({ 'data-step': 'on' }), p.ctx, 'verona');
  assert.doesNotMatch(p.settings.html(p.ctx, 'verona'), /data-act="fcs-on"/);
  assert.match(plain(p.settings.html(p.ctx, 'goninjaV')), /Go Ninja trials do not change/);
});

test('a family that came is a call with the way to enroll, and the calls can be ended', async () => {
  const p = page({ '/v1/first-classes/desk': desk({ tasks: [task('came', { call: 2, calls: 3 })] }), '/v1/first-classes/b1/called': { ok: true } });
  await p.first.load(p.ctx);
  const html = p.first.tasksHtml(p.ctx);
  assert.match(plain(html), /Call Ava.*came to a first class.*has not joined yet\. Ask how it went and help them join\. Call 2 of 3\..*Enroll now Done No more calls/);
  const id = /data-act="fc-called" data-id="([^"]+)"/.exec(html)![1];
  p.first.handle('fc-called', el({ 'data-id': id, 'data-stop': '1' }), p.ctx);
  assert.deepEqual(p.calls.at(-1)!.body, { stop: true });
  // Marked, and already booked again: not on the call list, so the row does not say it is.
  const row = booking({ mark: 'absent', onCallList: false });
  const q = page({ '/v1/first-classes/desk': desk({ today: [row] }) });
  await q.first.load(q.ctx);
  assert.match(plain(q.first.todayHtml(q.ctx)), /Did not come\./);
  assert.doesNotMatch(plain(q.first.todayHtml(q.ctx)), /On the call list/);
});

test('Today shows the card above the calls, and a screen without the feature is as before', () => {
  const p = page({});
  const base = { esc: p.ctx.esc, today: { failedPayments: 0, attendanceToday: 0 }, leads: 0, radar: { summary: { bySchool: [] } }, scope: 'verona', sessions: [], classes: [], school: () => ({ name: '' }), time: String, clockUrl: '#' };
  assert.match(plain(p.home.deskHtml(base)), /Nothing needs you right now/);
  assert.doesNotMatch(plain(p.home.deskHtml(base)), /first class/i);
  const html = plain(p.home.deskHtml({ ...base, firstBook: true, firstToday: '<p>CARD</p>', firstTasks: '<p>CALLS</p>' }));
  assert.match(html, /CARD.*Book a first class.*What needs you CALLS/);
  assert.doesNotMatch(html, /Nothing is waiting/);
});

test('a child who enrolled before the class: the desk frees the spot, or says they are still coming', async () => {
  const row = booking({ enrolled: true, startsAt: new Date(NOW + 48 * 3_600_000).toISOString(), when: 'Thu, Jan 7 at 4:30 PM' });
  const p = page({ '/v1/first-classes/desk': desk({ tasks: [task('enrolled', { id: 'b1' }, [row])] }), '/v1/first-classes/b1/': { ok: true, told: null } });
  await p.first.load(p.ctx);
  assert.match(plain(p.first.tasksHtml(p.ctx)), /Already enrolled: Ava Example still has a free class on Thu, Jan 7 at 4:30 PM\. If they do not need it, cancel it\. Another family can have the spot\. .* Cancel this class They are still coming/);
  const button = /<button[^>]*data-act="fc-ask"[^>]*>/.exec(p.first.tasksHtml(p.ctx))![0];
  const attrs = Object.fromEntries([...button.matchAll(/(data-[a-z]+)="([^"]*)"/g)].map(m => [m[1], m[2]]));
  p.first.handle('fc-ask', el(attrs), p.ctx);
  assert.match(plain(p.first.tasksHtml(p.ctx)), /Cancel Ava\u2019s class on .*\? Cancel the class Keep it/);
  p.first.handle('fc-sure', el({}), p.ctx);
  await tick(); await tick();
  p.first.handle('fc-keep', el({ 'data-id': 'b1', 'data-name': 'Ava' }), p.ctx);
  await tick(); await tick();
  assert.deepEqual(p.calls.filter(call => call.method === 'POST').map(call => [call.path, call.body]), [['/v1/first-classes/b1/cancel', {}], ['/v1/first-classes/b1/called', { stop: true }]]);
  assert.deepEqual(p.said.map(item => item[1]), ['Ava\u2019s class is canceled.', 'Ava keeps the class.']);
});

/** The Schedule form for one weekly class, with a made-up server. */
function schedule(membersBooked: number, over: Record<string, unknown> = {}) {
  const calls: Array<{ path: string; method: string; body: any }> = []; const said: string[][] = [];
  const listeners: Record<string, (event: any) => void> = {};
  const document = { addEventListener(name: string, fn: (event: any) => void) { listeners[name] = fn; }, getElementById: () => null };
  const context = vm.createContext({ document, Date, Promise, JSON, Object, Math, String, Number, Array, Boolean, encodeURIComponent, setTimeout });
  vm.runInContext(code('schedule-live.js'), context);
  const row = { id: 't1', location_id: 'verona', title: 'Beginners', program: 'taekwondo', weekdays: [4], start_local: '17:05', duration_min: 30, capacity: 20, instructors: [], age_min: 8, active: true, trial_open: false, ...over };
  const ctx: any = {
    esc: (value: unknown) => String(value ?? ''), schools: ['verona'], schoolId: 'verona', asOf: '2027-01-02', sessions: [], ui: {}, render() {}, reloadSessions() {}, toast: (...args: string[]) => said.push(args),
    rules: { prettyDate: String, prettyTime: String },
    async api(path: string, options: any = {}) {
      calls.push({ path, method: options.method || 'GET', body: options.body && JSON.parse(JSON.stringify(options.body)) });
      const body = path.includes('/first-classes/series/') ? (options.method ? { ok: true, booked: 0 } : { on: false, membersBooked }) : path === '/v1/schedule/templates' ? { templates: [row] } : path === '/v1/schedule/staff' ? { staff: [] } : path === '/v1/schedule/closures' ? { closures: [] } : { persisted: true, sessions: {} };
      return { ok: true, status: 200, body };
    },
  };
  const tool = (context as any).CrmScheduleLive;
  const type = (key: string, set: object) => listeners.change({ type: 'change', target: { getAttribute: (name: string) => (name === 'data-sl' ? key : null), ...set } });
  const settle = async () => { for (let i = 0; i < 12; i++) await tick(); };
  return { tool, ctx, calls, said, type, settle, writes: () => calls.filter(call => call.method !== 'GET').map(call => call.path) };
}

test('marking a weekly class says that members lose it, and asks once more when members are booked in it', async () => {
  const s = schedule(3);
  await s.tool.load(s.ctx);
  s.tool.handle('sched-edit-series', el({ 'data-id': 't1' }), s.ctx);
  s.tool.panelHtml(s.ctx);
  assert.doesNotMatch(plain(s.tool.panelHtml(s.ctx)), /Members will not see/);
  s.type('firstOn', { checked: true }); s.type('firstProgram', { value: 'beginners' });
  assert.match(plain(s.tool.panelHtml(s.ctx)), /Members will not see or book this class\. Make a separate first class next to the regular one\./);
  s.tool.handle('sched-save', el({}), s.ctx); await s.settle();
  assert.deepEqual(s.writes(), [], 'nothing is saved before the answer');
  assert.match(plain(s.tool.panelHtml(s.ctx)), /3 students are booked in this class\. They keep their spots, but members will not see or book it any more\. Make it a free first class\? Yes, make it a first class No/);
  s.tool.handle('sched-ask-no', el({}), s.ctx);
  assert.doesNotMatch(plain(s.tool.panelHtml(s.ctx)), /3 students/);
  s.tool.handle('sched-save', el({}), s.ctx); await s.settle();
  s.tool.handle('sched-save', el({ 'data-sure': '1' }), s.ctx); await s.settle();
  assert.deepEqual(s.writes(), ['/v1/schedule/templates/t1', '/v1/first-classes/series/t1']);
  assert.equal(s.calls.find(call => call.path.includes('series') && call.method === 'PATCH')!.body.membersBooked, true);
  assert.equal(s.said.at(-1)![0], 'ok');
});

test('a first class next to the regular one, or one that has the mark already, is saved in one press', async () => {
  for (const s of [schedule(0), schedule(1, { trial_open: true, trial_program: 'beginners' })]) {
    await s.tool.load(s.ctx);
    s.tool.handle('sched-edit-series', el({ 'data-id': 't1' }), s.ctx);
    s.tool.panelHtml(s.ctx);
    s.type('firstOn', { checked: true }); s.type('firstProgram', { value: 'beginners' });
    s.tool.handle('sched-save', el({}), s.ctx); await s.settle();
    assert.deepEqual(s.writes(), ['/v1/schedule/templates/t1', '/v1/first-classes/series/t1']);
  }
});
