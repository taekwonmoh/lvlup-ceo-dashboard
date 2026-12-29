/** The list inside an open class: marks, notes, first-class children, walk-ins, and checking in the rest. Invented people. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { openDesk, type Reply, type Sent } from './live-desk-harness.ts';
import { ANA, BEN, CLASS, full, ok, stage, TODAY } from './live-desk-fixtures.ts';

const LEAD = '00000000-0000-4000-8000-0000000000d1';
const CAL = '00000000-0000-4000-8000-0000000000d2';
const WALK = '00000000-0000-4000-8000-0000000000d3';
type Row = Record<string, any>;
const child = (id: string, memberId: string, firstName: string, over: Row = {}): Row => ({
  id, memberId, firstName, lastName: 'Sample', status: 'booked', kind: 'member', checkedInAt: null, inThisClass: false, attendance: '', bySystem: false, notInBecause: '', missed: false,
  age: '9', belt: 'Orange Belt', program: 'Taekwondo', school: 'waunakee', marks: { medical: '', birthday: '', birthdayToday: false, firstClass: false, awayDays: 0, onHold: false, note: '' }, ...over,
});
const lead = (over: Row = {}): Row => ({ id: 'bk-lead', memberId: '', kind: 'lead', leadId: LEAD, firstName: 'Sky', lastName: '', age: '6', parent: 'Robin Lee', phone: '6085550102', leadStatus: 'trial_booked', school: 'waunakee', status: 'booked', checkedInAt: null, inThisClass: false, attendance: '', bySystem: false, belt: '', program: '', marks: { firstClass: true }, ...over });

const ANY = { canMark: false, autoCheckin: false, canSeeLeads: true };
async function desk(rows: Row[], more: Row = {}, special: (sent: Sent, query: URLSearchParams) => Reply | undefined = () => undefined, clock = '16:20', who: Row = {}) {
  const state = { rows, more };
  const page = await openDesk('#today', full, (call, query) => {
    const other = special(call, query);
    if (other) return other;
    const access = { billing: false, pos: true, messaging: true, ...who };
    if (call.path === '/v1/staff/me') return ok({ email: 'kim@example.test', name: 'Kim', role: 'staff', locationIds: ['waunakee'], allSchools: false, canFinance: false, access });
    if (call.path === '/v1/me') return ok({ role: 'staff', platformRole: 'front_desk', email: 'kim@example.test', name: 'Kim', locationIds: ['waunakee'], access });
    if (call.path === '/v1/schedule/sessions') return ok({ sessions: [{ id: CLASS, title: 'Color Belts', locationId: 'waunakee', date: TODAY, time: '16:30', dur: 45, capacity: 20, booked: rows.length, waitlisted: 0, status: 'scheduled', instructor: 'Kim Ortega', program: 'Taekwondo' }] });
    if (call.path === '/v1/desk/class-list/' + CLASS) return ok({ sessionId: CLASS, locationId: 'waunakee', title: 'Color Belts', instructor: 'Kim Ortega', date: TODAY, startsAt: TODAY + 'T22:30:00.000Z', status: 'scheduled', capacity: 20, ...ANY, ...state.more, roster: state.rows });
    return undefined;
  }, 1280, clock);
  await page.click('class-open', { 'data-id': CLASS });
  const sheet = () => page.html().slice(page.html().indexOf('roster-sheet'));
  return { page, state, sheet, words: () => sheet().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') };
}

test('each row says who the child is, and a tap on Medical reads the note in place', async () => {
  const { page, sheet, words } = await desk([
    child('b1', ANA, 'Ana', { marks: { medical: 'Peanut <b>allergy</b>', birthday: 'Ana turns 10 today.', birthdayToday: true, firstClass: false, awayDays: 21, onHold: false, note: '' } }),
    child('b2', BEN, 'Ben', { checkedInAt: '2026-12-26T22:25:00Z', inThisClass: true }),
    child('b3', CAL, 'Cal', { status: 'waitlist' }),
  ]);
  assert.match(words(), /1 in, 1 to come Kim Ortega/);
  assert.match(words(), /Ana Sample Age 9 · Orange Belt Medical Birthday today Away 21 days/);
  assert.match(words(), /Waitlist C Cal Sample/);
  assert.doesNotMatch(words(), /allergy/, 'a medical note is not on the screen until somebody asks');
  await page.tap('cl-note', 'Medical');
  assert.match(sheet(), /Peanut &lt;b&gt;allergy/);
  assert.doesNotMatch(page.html(), /roster-sheet[\s\S]*data-act="ci-go" data-id="d2"/);
  await page.tap('cl-note', 'Medical');
  assert.doesNotMatch(words(), /allergy/);
  await page.tap('cl-open', 'Ana');
  assert.equal(page.where(), '#member/' + ANA);
});

test('the count changes right after a check-in and after its undo, before the list is read again', async () => {
  let wait = false;
  const { page, state, words } = await desk([child('b1', ANA, 'Ana'), child('b2', BEN, 'Ben')], {}, call => {
    if (call.path === '/v1/checkins') { wait = true; return ok({ result: 'recorded', id: 'k1', checkedInAt: '2026-12-26T22:25:00Z' }); }
    if (call.method === 'DELETE') return ok({ undone: true });
    // From the first check-in on, the list itself no longer answers.
    if (wait && call.path.startsWith('/v1/desk/class-list/')) return { status: 503, body: {} };
    return undefined;
  });
  assert.match(words(), /0 in, 2 to come/);
  await page.click('ci-go', { 'data-id': ANA, 'data-name': 'Ana Sample', 'data-session': CLASS, 'data-school': 'waunakee' });
  assert.match(words(), /1 in, 1 to come/);
  await page.tap('ci-undo', 'Undo');
  assert.match(words(), /0 in, 2 to come/);
  assert.equal(state.rows.length, 2);
});

test('a first-class child shows the parent and the number, and Text opens a message that nobody has sent', async () => {
  const { page, sheet, words } = await desk([lead(), child('b1', ANA, 'Ana')]);
  assert.match(words(), /Sky Age 6 · Parent Robin Lee First class/);
  assert.match(words(), /\(608\) 555-0102 Text Open lead/);
  assert.doesNotMatch(sheet(), /href=/, 'the number is to read');
  assert.doesNotMatch(sheet(), /data-act="cl-lead"/, 'without the first class pages nobody can mark a lead here');
  await page.tap('cl-text', 'Text');
  assert.match(page.html(), /Sky \(parent Robin Lee\)/);
  assert.equal(page.sent.length, 0, 'nothing was sent');
  const again = await desk([lead()]);
  stage('trials');
  await again.page.tap('cl-openlead', 'Open lead');
  // The lead's own profile opens over the class, with the name the class list had until the lead is read.
  assert.match(again.page.html(), /class="drawer lead-drawer"[\s\S]*Sky[\s\S]*Parent Robin Lee/);
  assert.match(again.page.where(), /^#lead\//);
  again.page.back();
  await again.page.settle();
  assert.doesNotMatch(again.page.html(), /lead-drawer/);
  assert.match(again.page.where(), /^#class\//, 'Back closes the lead and leaves the class open');
  stage('leads');
});

test('an instructor sees a first-class child and the parent, with no number and no lead to open', async () => {
  const { phone: _, ...row } = lead();
  const { sheet, words } = await desk([row], { canSeeLeads: false }, undefined, '16:20', { messaging: false });
  assert.match(words(), /Sky Age 6 · Parent Robin Lee First class/);
  assert.doesNotMatch(sheet(), /cl-openlead|cl-text/);
});

/** What the server adds for a child in a class that families book online. */
const AT = TODAY + 'T22:30:00.000Z';
const free = (over: Row = {}): Row => lead({ startsAt: AT, mark: '', waiver: true, enrolled: false, canceled: false, note: '', ...over });

test('Here, Did not come and Undo for a first-class child save through their own route', async () => {
  const { page, state, words, sheet } = await desk([free({ waiver: false, note: 'Shy <b>at</b> first' }), child('b1', ANA, 'Ana')], {}, call => {
    const how = /^\/v1\/first-classes\/bk-lead\/(here|absent|undo)$/.exec(call.path)?.[1];
    if (!how) return undefined;
    state.rows = [free(how === 'here' ? { inThisClass: true, mark: 'here' } : how === 'absent' ? { status: 'no_show', mark: 'absent' } : {}), child('b1', ANA, 'Ana')];
    return ok({ ok: true, mark: how === 'undo' ? '' : how });
  });
  assert.match(words(), /First class Note Waiver not signed/);
  await page.tap('cl-note', 'Note');
  assert.match(sheet(), /Shy &lt;b&gt;at/);
  assert.match(sheet(), /data-act="cl-lead"[^>]*>Here</);
  assert.doesNotMatch(words(), /Did not come/, 'nobody is late before the class starts');
  await page.tap('cl-lead', 'Here');
  assert.deepEqual(page.posts('/v1/first-classes/bk-lead/here').map(row => row.body), [{ startsAt: AT }]);
  assert.match(words(), /1 in, 1 to come/);
  assert.match(words(), /Here Undo/);
  assert.match(sheet(), /data-act="cl-enroll"/);
  await page.tap('cl-lead', 'Undo');
  assert.match(words(), /0 in, 2 to come/);
  state.more = { canMark: true };
  await page.click('cl-again', { 'data-list': CLASS });
  await page.tap('cl-lead', 'Did not come');
  assert.equal(page.posts('/v1/first-classes/bk-lead/absent').length, 1);
  assert.match(words(), /1 did not come/);
  await page.tap('cl-lead', 'Undo');
  assert.equal(page.posts('/v1/first-classes/bk-lead/undo').length, 2);
  assert.match(words(), /0 in, 2 to come/);
});

test('an older class nobody marked is asked about first, then the press goes through', async () => {
  const older = TODAY.slice(0, 8) + '20T22:30:00.000Z';
  let asks = true;
  const { page, state, words } = await desk([free()], {}, call => {
    if (call.path === '/v1/first-classes/old-1/absent') { asks = false; return ok({ ok: true, mark: 'absent' }); }
    if (call.path !== '/v1/first-classes/bk-lead/here') return undefined;
    if (asks) return { status: 409, body: { error: { code: 'mark_first', message: 'Did Sky come on Dec 20? Mark that class first.' }, mark: { bookingId: 'old-1', startsAt: older } } };
    state.rows = [free({ inThisClass: true, mark: 'here' })];
    return ok({ ok: true, mark: 'here' });
  });
  await page.tap('cl-lead', 'Here');
  assert.match(words(), /Did Sky come on Dec 20\? Mark that class first\. Yes, they came No Never mind/);
  await page.tap('cl-first', 'No');
  assert.deepEqual(page.posts('/v1/first-classes/old-1/absent').map(row => row.body), [{ startsAt: older }]);
  assert.match(words(), /1 in, 0 to come/);
  assert.doesNotMatch(words(), /Mark that class first/);
});

test('a child who has joined, and one in a canceled class, have nothing to press', async () => {
  const joined = await desk([free({ enrolled: true, inThisClass: true, mark: 'here' })]);
  assert.match(joined.words(), /Enrolled Here/);
  assert.doesNotMatch(joined.sheet(), /data-act="cl-(lead|enroll)"/);
  const off = await desk([free({ canceled: true })]);
  assert.doesNotMatch(off.sheet(), /data-act="cl-lead"/);
});

const found = { id: WALK, kind: 'student', name: 'Wren Walker', locationId: 'waunakee', status: 'active', rank: 'White Belt', age: 8, parent: 'Pat Walker' };
test('a walk-in is on the list and in, two taps after typing', async () => {
  let looked: URLSearchParams | undefined;
  const { page, state, words } = await desk([child('b1', ANA, 'Ana')], {}, (call, query) => {
    if (call.path === '/v1/members/search') { looked = query; return ok({ members: [found] }); }
    if (call.path === `/v1/sessions/${CLASS}/bookings`) { state.rows = [...state.rows, child('b9', WALK, 'Wren')]; return ok({ bookings: [{ id: 'b9', status: 'booked' }] }, 201); }
    if (call.path === '/v1/checkins') return ok({ result: 'recorded', id: 'k9', checkedInAt: '2026-12-26T22:25:00Z' });
    return undefined;
  });
  page.typeInto('cl-q-sheet', 'wren', { 'data-list': CLASS });
  await page.settle();
  assert.equal(looked?.get('locationId'), 'waunakee', 'this school only');
  await page.tap('cl-add', 'Add and check in');
  assert.deepEqual(page.sent.map(row => [row.path, row.body.memberId, row.body.sessionId]), [[`/v1/sessions/${CLASS}/bookings`, WALK, undefined], ['/v1/checkins', WALK, CLASS]]);
  assert.match(words(), /1 in, 1 to come/);
  assert.match(words(), /Wren Sample[^]*In at/);
});

test('a refused booking says why in the server’s words, and checks nobody in', async () => {
  const { page, words } = await desk([child('b1', ANA, 'Ana')], {}, call => call.path === '/v1/members/search' ? ok({ members: [found] })
    : call.path.endsWith('/bookings') ? { status: 409, body: { error: { code: 'waiver_required', message: 'A required waiver is not signed for this member.' } } } : undefined);
  page.typeInto('cl-q-sheet', 'wren', { 'data-list': CLASS });
  await page.settle();
  await page.tap('cl-add', 'Add and check in');
  assert.match(words(), /Wren Walker was not added\. A required waiver is not signed for this member\. Open Wren Walker/);
  assert.equal(page.posts('/v1/checkins').length, 0);
});

test('a walk-in the class limit stops gets a box for the reason, and the reason goes with the booking', async () => {
  const { page, state, words } = await desk([child('b1', ANA, 'Ana')], {}, call => {
    if (call.path === '/v1/members/search') return ok({ members: [found] });
    if (call.path === '/v1/checkins') return ok({ result: 'recorded', id: 'k9', checkedInAt: '2026-12-26T22:25:00Z' });
    if (!call.path.endsWith('/bookings')) return undefined;
    if (!call.body.accessReason) return { status: 409, body: { error: { code: 'class_access_reason', message: 'Wren Walker: This class is for ADP and Legacy members only. Write a short reason to book anyway.' } } };
    if (!call.body.overrideReason) return { status: 409, body: { error: { code: 'override_reason_required', message: 'Add a reason to book this member.' } } };
    state.rows = [...state.rows, child('b9', WALK, 'Wren')];
    return ok({ bookings: [{ id: 'b9', status: 'booked' }] }, 201);
  });
  const booked = () => page.posts(`/v1/sessions/${CLASS}/bookings`).map(row => row.body);
  page.typeInto('cl-q-sheet', 'wren', { 'data-list': CLASS });
  await page.settle();
  await page.tap('cl-add', 'Add and check in');
  assert.match(words(), /Wren Walker was not added\. This class is for ADP and Legacy members only\. Reason for the extra class Add anyway Do not add/);
  await page.tap('cl-why', 'Add anyway');
  assert.match(words(), /Write a short reason first\./);
  assert.equal(booked().length, 1, 'nothing is sent without a reason');
  page.typeInto('cl-why-sheet', ' Trying the ADP class ', { 'data-list': CLASS });
  await page.tap('cl-why', 'Add anyway');
  assert.match(words(), /past-due balance or no card on file\. Reason for adding them anyway/);
  page.typeInto('cl-why-sheet', 'Paying at the desk today', { 'data-list': CLASS });
  await page.tap('cl-why', 'Add anyway');
  assert.deepEqual(booked(), [{ memberId: WALK }, { memberId: WALK, accessReason: 'Trying the ADP class' }, { memberId: WALK, accessReason: 'Trying the ADP class', overrideReason: 'Paying at the desk today' }]);
  assert.match(words(), /1 in, 1 to come/);
  assert.doesNotMatch(words(), /Add anyway/);
  page.typeInto('cl-q-sheet', 'wren', { 'data-list': CLASS });
});

test('a walk-in to a full class goes to the waitlist, and is not checked in', async () => {
  const { page, words } = await desk([child('b1', ANA, 'Ana')], {}, call => call.path === '/v1/members/search' ? ok({ members: [found] })
    : call.path.endsWith('/bookings') ? ok({ bookings: [{ id: 'b9', status: 'waitlist' }] }, 201) : undefined);
  page.typeInto('cl-q-sheet', 'wren', { 'data-list': CLASS });
  await page.settle();
  await page.tap('cl-add', 'Add and check in');
  assert.match(words(), /This class is full\. Wren Walker is on the waitlist, and was not checked in\./);
  assert.equal(page.posts('/v1/checkins').length, 0);
});

test('Check in the rest asks once, checks each child in by themselves, and names who it could not', async () => {
  const hold = { medical: '', birthday: '', firstClass: false, awayDays: 0, onHold: true, note: '' };
  const { page, words } = await desk([
    child('b1', ANA, 'Ana'), child('b2', BEN, 'Ben'), child('b3', CAL, 'Cal', { marks: hold }), child('b4', WALK, 'Wren'),
    child('b5', 'w5', 'Wait', { status: 'waitlist' }), lead(),
  ], {}, call => {
    if (call.path === '/v1/checkins') return call.body.memberId === BEN ? { status: 409, body: { error: { code: 'membership_frozen', message: 'This membership is on hold.' } } } : ok({ result: 'recorded', id: 'k-' + call.body.memberId, checkedInAt: '2026-12-26T22:25:00Z' });
    if (call.method === 'DELETE') return ok({ undone: true });
    return undefined;
  });
  await page.tap('cl-rest', 'Check in the rest (3)');
  assert.equal(page.sent.length, 0, 'it asks first');
  assert.match(words(), /Check in 3 students\? Only do this when they are all here\./);
  await page.tap('cl-rest-yes', 'Yes, check in 3');
  assert.deepEqual(page.sent.map(row => [row.body.memberId, row.body.sessionId]).sort(), [[ANA, CLASS], [BEN, CLASS], [WALK, CLASS]].sort());
  assert.match(words(), /2 students checked in\. Not checked in: Ben Sample \(on hold\), Cal Sample \(on hold\)\./);
  await page.click('cl-undo', { 'data-list': CLASS, 'data-id': ANA });
  assert.deepEqual(page.sent.slice(-1).map(row => [row.method, row.path]), [['DELETE', '/v1/checkins/k-' + ANA]]);
});

test('Check in the rest is not there when the system does it, too early, or for a list from an older server', async () => {
  const rows = [child('b1', ANA, 'Ana'), child('b2', BEN, 'Ben')];
  assert.match((await desk(rows)).sheet(), /data-act="cl-rest"/);
  assert.doesNotMatch((await desk(rows, { autoCheckin: true })).sheet(), /data-act="cl-rest"/);
  assert.doesNotMatch((await desk(rows, {}, undefined, '16:05')).sheet(), /data-act="cl-rest"/);
  const old = await desk(rows, {}, call => call.path.startsWith('/v1/desk/class-list/') ? { status: 404, body: { error: { code: 'not_found' } } }
    : call.path.endsWith('/roster') ? ok({ canMark: true, roster: rows.map(({ marks, age, belt, ...row }) => row) }) : undefined);
  assert.match(old.words(), /0 in, 2 to come/);
  assert.match(old.words(), /Ana Sample/);
  assert.doesNotMatch(old.sheet(), /data-act="cl-rest"|cl-q-/);
});

test('a card that needs a new one is asked for beside the list, and only for a login that sees payments', async () => {
  const answer = (call: Sent, query: URLSearchParams) => {
    if (!call.path.startsWith('/v1/desk/class-list/')) return undefined;
    return query.get('cards') ? ok({ ...ANY, roster: [child('b1', ANA, 'Ana', { cardProblem: 'Card expired' })] }) : undefined;
  };
  assert.doesNotMatch((await desk([child('b1', ANA, 'Ana')], {}, answer)).words(), /Card/);
  assert.match((await desk([child('b1', ANA, 'Ana')], {}, answer, '16:20', { billing: true })).words(), /Ana Sample Card expired · Age 9 · Orange Belt/);
});

test('while somebody works in the list no row moves, and the list is read again by itself only while it is open', async () => {
  const { page, state, sheet } = await desk([child('b1', ANA, 'Ana'), child('b2', BEN, 'Ben'), child('b3', CAL, 'Cal')]);
  const names = () => [...sheet().matchAll(/data-act="cl-open"[^>]*data-name="(\w+)/g)].map(row => row[1]);
  state.rows = [child('b1', ANA, 'Ana', { inThisClass: true, checkedInAt: '2026-12-26T22:25:00Z' }), child('b2', BEN, 'Ben'), child('b4', WALK, 'Abby')];
  const lists = () => page.paths().filter(path => path === '/v1/desk/class-list/' + CLASS).length;
  const was = lists();
  (page.context as any).CrmClassList.tick();
  await page.settle();
  assert.equal(lists(), was + 1);
  assert.deepEqual(names(), ['Ana', 'Ben', 'Abby'], 'the one who is in stays, and a new one comes at the end');
  await page.tap('class-close', 'Close').catch(() => page.click('close'));
  await page.click('tab', { 'data-tab': 'people' });
  const closed = lists();
  (page.context as any).CrmClassList.tick();
  await page.settle();
  assert.equal(lists(), closed);
});

test('Did not come and a missed class work from this list as they did', async () => {
  const { page, sheet, words } = await desk([child('b1', ANA, 'Ana', { status: 'no_show', attendance: 'absent', missed: true }), child('b2', BEN, 'Ben')], { canMark: true }, call => call.path.includes('/attendance') || call.path.includes('/bookings') || call.path.includes('/mark') ? ok({ saved: true }) : undefined, '16:50');
  assert.match(words(), /0 in, 1 to come, 1 did not come/);
  assert.match(sheet(), /data-act="ci-mark"/);
  assert.match(words(), /It uses up a class of that week\. Cancel booking/);
  await page.tap('missed-ask', 'Cancel booking');
  assert.match(words(), /Cancel this booking\? Then it does not use up a class\. Yes, cancel it Keep it/);
});

/** The clock of the page goes on by this much. */
const later = (page: { context: unknown }, ms: number) => vm.runInContext(`{ const Was = Date; globalThis.Date = class extends Was { constructor(...a) { if (a.length) super(...a); else super(Was.now() + ${ms}); } static now() { return Was.now() + ${ms}; } }; }`, page.context as vm.Context);

test('when another desk takes a check-in back, this desk sees it at the next look at the list', async () => {
  const { page, state, words } = await desk([child('b1', ANA, 'Ana'), child('b2', BEN, 'Ben')], {}, call => {
    if (call.path === '/v1/checkins') return ok({ result: 'duplicate', id: 'k1', checkedInAt: '2026-12-26T22:25:00Z' });
    return undefined;
  });
  state.rows = [child('b1', ANA, 'Ana', { checkedInAt: '2026-12-26T22:25:00Z', inThisClass: true }), child('b2', BEN, 'Ben')];
  await page.click('ci-go', { 'data-id': ANA, 'data-name': 'Ana Sample', 'data-session': CLASS, 'data-school': 'waunakee' });
  assert.match(words(), /1 in, 1 to come/);
  state.rows = [child('b1', ANA, 'Ana'), child('b2', BEN, 'Ben')]; // the other desk pressed Undo
  later(page, 30000);
  (page.context as any).CrmClassList.tick();
  await page.settle();
  assert.match(words(), /0 in, 2 to come/);
  assert.match(page.html(), new RegExp(`data-act="ci-go" data-id="${ANA}"`));
});

test('a check-in this desk only heard about from Today goes too, but one for another class stays', async () => {
  const today = (memberId: string, sessionId: string) => ({ memberId, sessionId, date: TODAY, at: '2026-12-26T22:25:00Z', className: 'Color Belts', locationId: 'waunakee', firstName: 'x', lastName: 'y' });
  const { page } = await desk([child('b1', ANA, 'Ana', { checkedInAt: '2026-12-26T22:25:00Z', inThisClass: true }), child('b2', BEN, 'Ben')]);
  const checkIn = (page.context as any).CrmCheckIn;
  const now = Date.now() + 864e5;
  checkIn.seed({ recentCheckins: [today(ANA, CLASS), today(BEN, 'another-class')] }, TODAY, now, 'all');
  assert.deepEqual([checkIn.isIn(ANA), checkIn.isIn(BEN)], [true, true]);
  for (const id of [ANA, BEN]) checkIn.notIn(id, CLASS, now + 1);
  assert.deepEqual([checkIn.isIn(ANA), checkIn.isIn(BEN)], [false, true]);
  checkIn.seed({ recentCheckins: [] }, TODAY, now + 2, 'all');
  assert.equal(checkIn.isIn(BEN), false, 'the next look at Today');
});

test('nobody at this school has the name: the other schools are one tap away, and the row says which school', async () => {
  const asked: (string | null)[] = [];
  const two = { email: 'kim@example.test', name: 'Kim', role: 'staff', platformRole: 'front_desk', locationIds: ['waunakee', 'verona'], allSchools: false, canFinance: false, access: { billing: false, pos: true, messaging: true } };
  const { page, words } = await desk([child('b1', ANA, 'Ana')], {}, (call, query) => {
    if (call.path === '/v1/staff/me' || call.path === '/v1/me') return ok(two);
    if (call.path !== '/v1/members/search') return undefined;
    asked.push(query.get('locationId'));
    return ok({ members: query.get('locationId') ? [] : [{ ...found, locationId: 'verona' }], more: false });
  });
  page.typeInto('cl-q-sheet', 'wren', { 'data-list': CLASS });
  await page.settle();
  assert.doesNotMatch(words(), /Wren Walker/);
  await page.tap('cl-wide', 'Search all schools');
  await page.settle();
  assert.match(words(), /Wren Walker[^]{0,60}Verona/);
  assert.deepEqual(asked, ['waunakee', null]);
  page.typeInto('cl-q-sheet', 'wrena', { 'data-list': CLASS });
  await page.settle();
  assert.equal(asked[2], 'waunakee');
});
