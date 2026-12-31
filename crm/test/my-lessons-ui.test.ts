/**
 * The instructor's own page (ui/my-lessons.js): nothing while the switch is off, and every word that
 * came from a person is escaped. Every person here is invented.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const esc = (value: unknown) => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

function load(flagOn: boolean, flagKey = 'private_lessons_online') {
  const calls: Array<{ path: string; opts: any }> = [];
  const answers: any[] = [];
  const win: any = { CrmTools: { flag: (key: string) => flagOn && key === flagKey } };
  win.window = win;
  vm.runInNewContext(readFileSync(new URL('../ui/my-lessons.js', import.meta.url), 'utf8'), win);
  const ctx = {
    esc, live: true, render: () => {}, schoolName: (id: string) => ({ waunakee: 'Waunakee', verona: 'Verona' } as any)[id] || id,
    api: (path: string, opts: any) => { calls.push({ path, opts }); return Promise.resolve(answers.shift() || { ok: false, offline: true, body: null }); },
  };
  return { my: win.CrmMyLessons, ctx, calls, answers };
}

const lesson = (over: Record<string, unknown> = {}) => ({
  id: 'l1', instructorId: 'i1', day: '2027-01-12', startTime: '16:00', endTime: '16:30', timeWords: '4:00 PM to 4:30 PM', locationId: 'waunakee', hostLocationId: 'waunakee',
  priceCents: 6000, state: 'open', student: null, blocks: [], past: false, instructorName: 'Robin Sample', ...over,
});
const body = (over: Record<string, unknown> = {}) => ({
  on: true, canSetRule: false, canManage: false, today: '2027-01-12', from: '2027-01-11', days: ['2027-01-11', '2027-01-12', '2027-01-13', '2027-01-14', '2027-01-15', '2027-01-16', '2027-01-17'],
  refundHours: 12, moveDays: 60, link: 'linked', rule: ['Cancel 12 hours or more before the lesson and you get a full refund.'],
  instructors: [{ id: 'i1', displayName: 'Robin Sample', own: true, active: true }],
  instructor: { id: 'i1', displayName: 'Robin Sample', title: 'Instructor', bio: 'Forms.', photoUrl: null, locationIds: ['waunakee'], defaultPriceCents: 6000, defaultDurationMin: 30, active: true, hasUpload: false, own: true, manage: false },
  lessons: [lesson()], busy: [{ locationId: 'waunakee', day: '2027-01-12', startTime: '16:30', endTime: '17:15', kind: 'class', title: 'All Ranks' }], blocked: [], ...over,
});

test('while the switch is off the panel is empty and the CRM is not asked', () => {
  const { my, ctx, calls } = load(false);
  assert.equal(my.on(), false);
  assert.equal(my.panel(ctx), '');
  assert.equal(calls.length, 0);
  assert.equal(my.handle('pl-new', null, ctx), false, 'a click of another page is not taken');
});

test('on: it asks the desk once, and a CRM that says off draws nothing', async () => {
  const { my, ctx, calls, answers } = load(true);
  answers.push({ ok: true, body: { on: false, charges: false } });
  assert.match(my.panel(ctx), /Loading your lessons/);
  assert.equal(my.panel(ctx).includes('Loading'), true);
  assert.deepEqual(calls.map(call => call.path), ['/v1/private-lessons/desk']);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(my.panel(ctx), '');
});

test('the page: profile, the week with classes, open and blocked times, and the rule', () => {
  const { my, ctx } = load(true);
  my.show(body({ lessons: [lesson(), lesson({ id: 'l2', startTime: '17:00', endTime: '17:30', timeWords: '5:00 PM to 5:30 PM', blocks: ['All Ranks is on the class schedule from 4:30 PM to 5:15 PM.'] }), lesson({ id: 'l3', day: '2027-01-13', state: 'booked', student: 'Riley S' })] }));
  const html = my.panel(ctx);
  for (const words of ['My lessons', 'Rate for one lesson', 'value="60"', 'Week of January 11', 'Class: All Ranks', '4:00 PM to 4:30 PM', 'Open · $60', 'Hidden from families', 'Booked: Riley S', 'Cancel lesson', 'Take off', 'What families are told before they pay', 'Add a picture']) {
    assert.ok(html.includes(words), words);
  }
  assert.equal(html.includes('Change the hours or days'), false, 'only an owner sets the rule');
  assert.equal(html.includes('data-day="2027-01-11"'), false, 'no adding on a day that has passed');
  assert.ok(html.includes('data-act="myl-add" data-day="2027-01-12"'));
});

test('a login with no instructor is told how it gets linked', () => {
  const { my, ctx } = load(true);
  my.show(body({ instructor: null, instructors: [], link: 'not_linked', lessons: [], busy: [] }));
  assert.match(my.panel(ctx), /This login is not linked to an instructor yet\. An owner or your school lead links it/);
  my.show(body({ instructor: null, instructors: [], link: 'email_not_verified', lessons: [], busy: [] }));
  assert.match(my.panel(ctx), /not verified by Google/);
});

test('what a person typed is never drawn as markup', () => {
  const { my, ctx } = load(true);
  const bad = '<img src=x onerror=alert(1)>';
  my.show(body({
    instructor: { ...body().instructor, displayName: bad, bio: bad, title: bad, photoUrl: 'https://x.example/"onload="alert(1)' },
    instructors: [{ id: 'i1', displayName: bad, own: true, active: true }, { id: 'i2', displayName: bad, own: false, active: true }],
    lessons: [lesson({ student: bad, state: 'booked', blocks: [bad] })], busy: [{ locationId: 'waunakee', day: '2027-01-12', startTime: '16:30', endTime: '17:15', kind: 'class', title: bad }],
    blocked: [lesson({ student: bad, state: 'booked', blocks: [bad], instructorName: bad })], rule: [bad],
  }));
  const html = my.panel(ctx);
  assert.equal(html.includes('<img src=x'), false);
  assert.equal(html.includes('"onload="'), false);
});

test('adding a time sends what was chosen, and a refusal is shown beside the form', async () => {
  const { my, ctx, calls, answers } = load(true);
  my.show(body());
  my.panel(ctx);
  my.handle('myl-add', { getAttribute: () => '2027-01-14' }, ctx);
  assert.match(my.panel(ctx), /Add a lesson time/);
  answers.push({ ok: false, status: 409, body: { error: { code: 'lesson_blocked', message: 'All Ranks is on the class schedule from 4:30 PM to 5:15 PM. Nothing was added.' } } });
  my.handle('myl-add-go', null, ctx);
  assert.deepEqual(JSON.parse(JSON.stringify([calls[0].path, calls[0].opts.method, calls[0].opts.body])), ['/v1/private-lessons/desk/slots', 'POST', { instructorId: 'i1', locationId: 'waunakee', day: '2027-01-14', startTime: '16:00', durationMin: 30, weeks: 1 }]);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.match(my.panel(ctx), /role="alert">All Ranks is on the class schedule from 4:30 PM to 5:15 PM\. Nothing was added\./);
});

test('taking off a booked lesson asks first, with the words of the CRM', async () => {
  const { my, ctx, calls, answers } = load(true);
  my.show(body({ lessons: [lesson({ state: 'booked', student: 'Riley S' })] }));
  my.panel(ctx);
  answers.push({ ok: false, status: 409, body: { error: { code: 'lesson_booked', message: 'Riley Sample has booked this lesson. Confirm to cancel it.' } } });
  my.handle('myl-off', { getAttribute: () => 'l1' }, ctx);
  assert.equal(JSON.stringify(calls[0].opts.body), '{}');
  await new Promise(resolve => setTimeout(resolve, 0));
  const html = my.panel(ctx);
  assert.match(html, /Riley Sample has booked this lesson/);
  assert.match(html, /data-act="myl-off-yes" data-id="l1"/);
  answers.push({ ok: true, body: { removed: true, message: 'The lesson was canceled.' } });
  my.handle('myl-off-yes', { getAttribute: () => 'l1' }, ctx);
  assert.deepEqual([calls[1].path, JSON.stringify(calls[1].opts.body)], ['/v1/private-lessons/desk/slots/l1/remove', '{"booked":true}']);
});

test('the staff schedule on the calendar: a day off has no add button, shifts are shown, an all-day event closes the day', () => {
  const { my, ctx } = load(true);
  my.show(body({
    busy: [{ locationId: 'waunakee', day: '2027-01-17', startTime: '00:00', endTime: null, kind: 'event', title: 'Belt Test', allDay: true },
      { locationId: 'waunakee', day: '2027-01-16', startTime: '13:00', endTime: null, kind: 'event', title: 'Tournament', allDay: false, openEnd: true }],
    schedule: { linked: 'email', clockId: 'tc_robin', clockName: 'Robin Sample', readAt: '2027-01-12T21:00:00Z', failedAt: null, people: [],
      off: [{ day: '2027-01-15', words: 'PTO' }], shifts: [{ day: '2027-01-13', startTime: '15:00', endTime: '20:00', locationId: 'waunakee', role: '' }] },
  }));
  const html = my.panel(ctx);
  for (const words of ['Time off', 'PTO · approved on the staff schedule. No lessons this day.', 'Your shift · Waunakee', '3:00 PM to 8:00 PM', 'All day', 'Event: Belt Test', '1:00 PM on',
    'Staff schedule: Robin Sample. A day of approved time off takes no lessons. Shifts are shown here and block nothing.']) assert.ok(html.includes(words), words);
  assert.equal(html.includes('data-act="myl-add" data-day="2027-01-15"'), false, 'the day off');
  assert.equal(html.includes('data-act="myl-add" data-day="2027-01-17"'), false, 'the all-day event');
  assert.ok(html.includes('data-act="myl-add" data-day="2027-01-13"'), 'a shift closes nothing');
  assert.ok(html.includes('data-act="myl-add" data-day="2027-01-16"'));
  assert.equal(html.includes('myl-clock'), false, 'only a manager chooses the person');
});

test('a schedule that cannot be read, or an instructor who is not on it, is said in words; a manager picks the person', async () => {
  const { my, ctx, calls, answers } = load(true);
  const sched = { linked: 'none', clockId: null, clockName: null, readAt: '2027-01-12T21:00:00Z', failedAt: '2027-01-12T22:00:00Z', off: [], shifts: null,
    people: [{ id: 'tc_a', name: '<b>Robin</b>', locationId: 'waunakee' }] };
  my.show(body({ instructor: { ...body().instructor, own: false, manage: true }, schedule: sched }));
  let html = my.panel(ctx);
  assert.match(html, /role="alert">The staff schedule cannot be read right now\. Time off approved by Jan 12, 3:00 PM still blocks lessons\. Time off approved after that is not known here yet\./);
  assert.match(html, /Not connected to the staff schedule: nobody on it has this login’s email\./);
  assert.ok(html.includes('&lt;b&gt;Robin&lt;/b&gt; · waunakee'));
  answers.push({ ok: true, body: { saved: true } });
  my.handle('myl-clock-save', null, ctx);
  assert.deepEqual([calls[0].path, calls[0].opts.method, JSON.stringify(calls[0].opts.body)], ['/v1/private-lessons/desk/instructors/i1/clock', 'PUT', '{"clockStaffId":null}']);
  await new Promise(resolve => setTimeout(resolve, 0));
  my.show(body({ schedule: { ...sched, readAt: null } }));
  html = my.panel(ctx);
  assert.match(html, /The staff schedule has not been read yet, so approved time off does not block lessons\. Tell the owner\./);
  my.show(body({ schedule: { ...sched, failedAt: null, linked: 'many' } }));
  assert.match(my.panel(ctx), /more than one person on it has this login’s email/);
});

test('the schools an instructor takes lessons at: four boxes, saved with the rest, and never none', async () => {
  const { my, ctx, calls, answers } = load(true);
  my.show(body({ instructor: { ...body().instructor, locationIds: ['waunakee', 'verona'] } }));
  const html = my.panel(ctx);
  assert.match(html, /Schools I take lessons at/);
  assert.deepEqual([...html.matchAll(/data-myl-school="(\w+)"( checked)?/g)].map(hit => [hit[1], !!hit[2]]), [['waunakee', true], ['eastmad', false], ['deforest', false], ['verona', true]]);
  answers.push({ ok: true, body: { saved: true } });
  my.handle('myl-save', null, ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].opts.body)).locationIds, ['waunakee', 'verona']);
});

test('setting up, before families book in the app: the page works, says families see none of it, and takes off only what was added here', () => {
  const { my, ctx } = load(true, 'private_lesson_setup');
  assert.equal(my.on(), true);
  my.show(body({ booking: false, lessons: [
    lesson({ id: 'old', added: false }), lesson({ id: 'new', added: true, startTime: '17:30', endTime: '18:00', timeWords: '5:30 PM to 6:00 PM' }),
    lesson({ id: 'bk', added: false, day: '2027-01-13', state: 'booked', student: 'Riley S' }),
    lesson({ id: 'way', added: true, day: '2027-01-14', blocks: ['All Ranks is on the class schedule from 4:30 PM to 5:15 PM.'] }),
  ] }));
  const html = my.panel(ctx);
  assert.match(html, /Families do not see any of this yet\./);
  assert.match(html, /Open · not shown yet/);
  assert.match(html, /In the way/);
  assert.equal(html.includes('Hidden from families'), false);
  assert.deepEqual([...html.matchAll(/data-act="myl-off" data-id="(\w+)"/g)].map(hit => hit[1]), ['new', 'way']);
  assert.ok(html.includes('data-act="myl-add"'));
  // Booking on: the usual words, and every time has its button.
  my.show(body({ booking: true, lessons: [lesson({ id: 'old', added: false })] }));
  const live = my.panel(ctx);
  assert.equal(live.includes('Families do not see any of this yet'), false);
  assert.ok(live.includes('data-act="myl-off" data-id="old"'));
});

test('an event that does not block lessons is drawn as information: no gray block, and the day keeps its Add button', () => {
  const { my, ctx } = load(true);
  const day = body().days[1];
  my.show(body({ lessons: [], busy: [
    { info: true, locationId: 'waunakee', day, startTime: '00:00', endTime: null, kind: 'event', title: 'Winter Referral Contest', allDay: true },
  ] }));
  const html = my.panel(ctx);
  assert.match(html, /<li class="myl-item myl-info"><span class="myl-time">All day<\/span><span class="myl-what">Event: Winter Referral Contest[^<]* · lessons can still be booked<\/span>/);
  assert.equal(html.includes('myl-item myl-busy'), false);
  assert.ok(html.includes('data-act="myl-add" data-day="' + day + '"'));
  // The same event when it does block: gray, and no Add button on a day it fills at every school.
  my.show(body({ lessons: [], instructor: { ...body().instructor, locationIds: ['waunakee'] }, busy: [
    { locationId: 'waunakee', day, startTime: '00:00', endTime: null, kind: 'event', title: 'Winter Referral Contest', allDay: true },
  ] }));
  const blocked = my.panel(ctx);
  assert.ok(blocked.includes('myl-item myl-busy'));
  assert.equal(blocked.includes('data-act="myl-add" data-day="' + day + '"'), false);
});
