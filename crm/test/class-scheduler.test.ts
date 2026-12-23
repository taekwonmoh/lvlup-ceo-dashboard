import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signToken } from '../src/auth.ts';
import { handleClassScheduler } from '../src/class-scheduler-routes.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';

await import('../ui/class-scheduler.js');

const engine = (globalThis as typeof globalThis & { CrmScheduler: Scheduler }).CrmScheduler;

type Series = {
  id: string;
  originId: string;
  locationId: string;
  title: string;
  programCode: string;
  visibility: string;
  capacity: number;
  kind: string;
  creditWeight: number;
  startLocal: string;
  durationMin: number;
  weekdays: number[];
};
type Session = {
  id: string;
  originId: string;
  date: string;
  title: string;
  locationId: string;
  status: string;
  bookingsPolicy: string | null;
  substitute: string | null;
  kind: string;
  visibility: string;
  capacity: number;
  programCode: string;
  startLocal: string;
  durationMin: number;
  creditWeight: number;
};
type Scheduler = {
  sampleSeries: () => Series[];
  generate: (series: Series[], oneOffs: unknown[], closures: unknown[], from: string, through: string) => Session[];
  applyFuture: (series: Series[], edit: { originId: string; date: string; patch: Record<string, unknown> }) => Series[];
  openHours: (locationId: string, iso: string) => { start: string; end: string } | null;
  fitsHours: (locationId: string, iso: string, start: string, duration: number) => boolean;
  memberCanSee: (person: Person, row: Session) => boolean;
  eligible: (person: Person, row: Session) => boolean;
  eligiblePlansForProgram: (program: string) => string[] | null;
  evaluateBooking: (input: Record<string, unknown>) => { ok: boolean; code: string; message: string; priceCents?: number; overrideReason?: string };
  limitStatus: (input: { planId: string; bookings: Array<{ date: string; status: string; counts?: boolean }>; classDate: string }) => { ok: boolean; used: number; max: number | null };
  rankCredits: (visits: Visit[], program: string) => number;
  rankProgress: (input: { credits: number; minCredits: number; lastPromotionOn: string; minDays: number; asOf: string }) => { ready: boolean; creditsShort: number; daysShort: number };
  progressFor: (person: { id: string; role?: string }, asOf: string) => { ready: boolean; credits: number; minCredits: number };
  windowState: (input: { now: string; sessionDate: string; startLocal: string; openHours: number; closeMin: number }) => { bookable: boolean; reason: string };
  cancelTiming: (input: { now: string; sessionDate: string; startLocal: string; cutoffMin: number }) => { timing: string };
  promoteWaitlist: (rows: Array<{ id: string; status: string; createdAt: string }>) => { promotedId: string | null; rows: Array<{ id: string; status: string }> };
  checkInDecision: (input: { source: string; booked: boolean; requireBooking: boolean; already: boolean }) => { ok: boolean; reason: string | null };
  closureNeedsPrompt: (count: number) => boolean;
  cleanSeries: (input: Record<string, unknown>) => { capacity: number; kind: string };
  tierPlans: (tier: string, legacyIncludesAdp: boolean) => string[];
  tierAllows: (person: Person, tier: string, legacyIncludesAdp: boolean) => boolean;
  LEGACY_INCLUDES_ADP: boolean;
};

type Person = {
  id: string;
  role: string;
  program?: string;
  programCode?: string;
  planId?: string;
  age?: number;
  status?: string;
  tag?: string;
  kind?: string;
};
type Visit = {
  date: string;
  weight: number;
  program: string;
  creditProgram: string | null;
  trial: boolean;
  membershipStartedOn: string | null;
  status: string;
};

const FROM = '2026-11-30';
const THROUGH = '2026-12-06';

function sessions() {
  return engine.generate(engine.sampleSeries(), [], [], FROM, THROUGH);
}

function on(rows: Session[], date: string, locationId: string) {
  return rows.filter(row => row.date === date && row.locationId === locationId && row.status === 'scheduled');
}

test('recurring classes follow LVLUP hours and school rules', () => {
  assert.equal(engine.openHours('deforest', '2026-12-05'), null);
  assert.equal(engine.openHours('eastmad', '2026-12-04'), null);
  assert.deepEqual(engine.openHours('waunakee', '2026-12-04'), { start: '15:00', end: '19:30' });
  assert.equal(engine.fitsHours('waunakee', '2026-12-01', '17:00', 60), true);
  assert.equal(engine.fitsHours('waunakee', '2026-12-01', '13:00', 60), false);

  const rows = sessions();
  for (const school of ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV']) {
    assert.ok(on(rows, '2026-11-30', school).length >= 6, school);
  }
  assert.ok(on(rows, '2026-12-04', 'waunakee').length > 0);
  for (const school of ['eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV']) {
    assert.equal(on(rows, '2026-12-04', school).length, 0, school);
  }
  assert.equal(on(rows, '2026-12-05', 'deforest').length, 0);
  assert.ok(on(rows, '2026-12-05', 'goninjaV').length > 0);
  assert.equal(rows.some(row => row.date === '2026-12-06'), false);
  assert.equal(rows.some(row => row.locationId === 'deforest' && row.title === 'Mini Tigers'), false);
  assert.equal(rows.filter(row => row.title === 'Fitboxing').every(row => row.locationId === 'waunakee'), true);
  const privates = engine.sampleSeries().filter(row => row.kind === 'private');
  assert.ok(privates.length >= 4);
  assert.equal(privates.every(row => row.capacity === 1 && row.visibility === 'staff'), true);
  assert.ok(on(rows, '2026-12-05', 'waunakee').some(row => row.title === 'All ranks belt test'));
  assert.ok(on(rows, '2026-12-05', 'waunakee').some(row => row.title === 'Tigers belt test'));
  const later = engine.generate(engine.sampleSeries(), [], [], '2026-12-12', '2026-12-12');
  assert.equal(later.some(row => row.kind === 'belt_test'), false);
  assert.equal(rows.every(row => engine.fitsHours(row.locationId, row.date, row.startLocal, row.durationMin)), true);
  const blob = JSON.stringify(engine.sampleSeries());
  assert.equal(/tel:|sms:|@gmail/i.test(blob), false);
  assert.equal(/leadership|black belt club|"bbc"/i.test(blob), false);
  assert.ok(engine.sampleSeries().some(row => row.title === 'Athlete Development'));
  assert.ok(engine.sampleSeries().some(row => row.title === 'Legacy'));
});

test('one day can change without rewriting the rest of the series', () => {
  const original = engine.sampleSeries().filter(row => row.id === 'waunakee-beginners');
  const future = engine.applyFuture(original, {
    originId: 'waunakee-beginners',
    date: '2026-12-03',
    patch: { title: 'Beginners plus' },
  });
  const rows = engine.generate(future, [
    { originId: 'waunakee-beginners', date: '2026-12-04', patch: { title: 'Guest coach day', substitute: 'Sam Preview' } },
  ], [], '2026-12-01', '2026-12-05');
  const byDate = Object.fromEntries(rows.map(row => [row.date, row]));
  assert.equal(byDate['2026-12-01'].title, 'Beginners');
  assert.equal(byDate['2026-12-02'].title, 'Beginners');
  assert.equal(byDate['2026-12-03'].title, 'Beginners plus');
  assert.equal(byDate['2026-12-04'].title, 'Guest coach day');
  assert.equal(byDate['2026-12-04'].substitute, 'Sam Preview');
  assert.equal(byDate['2026-12-05'], undefined);
});

test('closing a day records keep or cancel for bookings', () => {
  assert.equal(engine.closureNeedsPrompt(3), true);
  assert.equal(engine.closureNeedsPrompt(0), false);
  const series = engine.sampleSeries().filter(row => row.id === 'waunakee-adult');
  const kept = engine.generate(series, [], [
    { date: '2026-12-01', locationId: 'waunakee', originId: '', bookings: 'keep' },
  ], '2026-12-01', '2026-12-01');
  assert.equal(kept[0].status, 'cancelled');
  assert.equal(kept[0].bookingsPolicy, 'keep');
  const dropped = engine.generate(series, [], [
    { date: '2026-12-01', locationId: 'waunakee', originId: 'waunakee-adult', bookings: 'cancel' },
  ], '2026-12-01', '2026-12-01');
  assert.equal(dropped[0].bookingsPolicy, 'cancel');
  const other = engine.generate(engine.sampleSeries().filter(row => row.id === 'waunakee-forms'), [], [
    { date: '2026-12-01', locationId: 'waunakee', originId: 'waunakee-adult', bookings: 'cancel' },
  ], '2026-12-01', '2026-12-01');
  assert.equal(other[0].status, 'scheduled');
});

test('members only see classes their plan, program, and age allow', () => {
  const rows = sessions().filter(row => row.date === '2026-12-01' && row.locationId === 'waunakee');
  const riley: Person = { id: 'riley', role: 'student', program: 'Taekwondo', programCode: 'songahm', planId: 'core', age: 10 };
  const titles = rows.filter(row => engine.memberCanSee(riley, row)).map(row => row.title);
  assert.ok(titles.includes('Beginners'));
  assert.equal(titles.includes('Fitboxing'), false);
  assert.equal(titles.includes('Athlete Development'), false);
  assert.equal(titles.includes('Legacy'), false);
  assert.equal(titles.includes('Mini Tigers'), false);
  assert.equal(titles.includes('Adult'), false);
  const boxer: Person = { id: 'box', role: 'student', programCode: 'fitboxing', planId: 'fitboxing', age: 30, status: 'active' };
  assert.equal(rows.some(row => row.title === 'Fitboxing' && engine.memberCanSee(boxer, row)), true);
  assert.equal(rows.some(row => row.title === 'Beginners' && engine.memberCanSee(boxer, row)), false);
  const adpClass = rows.filter(row => row.title === 'Athlete Development')[0];
  const legacyClass = rows.filter(row => row.title === 'Legacy')[0];
  const adp: Person = { id: 'adp', role: 'student', programCode: 'songahm', planId: 'adp', age: 14, status: 'active' };
  const legacy: Person = { id: 'legacy', role: 'student', programCode: 'songahm', planId: 'legacy', age: 15, status: 'active' };
  assert.equal(engine.memberCanSee(adp, adpClass), true);
  assert.equal(engine.memberCanSee(legacy, adpClass), true);
  assert.equal(engine.memberCanSee(riley, adpClass), false);
  assert.equal(engine.memberCanSee(adp, legacyClass), false);
  assert.equal(engine.memberCanSee(legacy, legacyClass), true);
  assert.equal(engine.memberCanSee(riley, legacyClass), false);
  assert.deepEqual(engine.tierPlans('adp', true), ['adp', 'legacy']);
  assert.deepEqual(engine.tierPlans('adp', false), ['adp']);
  assert.equal(engine.tierAllows(legacy, 'adp', true), true);
  assert.equal(engine.tierAllows(legacy, 'adp', false), false);
  assert.equal(engine.tierAllows(legacy, 'legacy', false), true);

  // Booking matrix by class category (program-based classes, no tier). A member's single plan
  // decides which categories they may book.
  function cls(program: string) { return { creditProgram: program, programs: [program], planIds: [], access: 'program' } as unknown as Session; }
  function who(planId: string) { return { role: 'student', status: 'active', planId: planId } as unknown as Person; }
  assert.deepEqual(engine.eligiblePlansForProgram('fitboxing'), ['fitboxing', 'fitboxing-2x', 'adp', 'legacy']);
  // Mini Tigers class: only the Mini plan.
  assert.equal(engine.eligible(who('mini-1x'), cls('mini_tiger')), true);
  assert.equal(engine.eligible(who('core'), cls('mini_tiger')), false);
  assert.equal(engine.eligible(who('tigers-2x'), cls('mini_tiger')), false);
  // Tigers class: only the Tigers plan.
  assert.equal(engine.eligible(who('tigers-2x'), cls('tiger')), true);
  assert.equal(engine.eligible(who('mini-1x'), cls('tiger')), false);
  // Taekwondo: Core/Standard + ADP/Legacy; not Mini/Tigers/Fitboxing-only.
  ['core', 'standard', 'adp', 'legacy'].forEach(function (p) { assert.equal(engine.eligible(who(p), cls('songahm')), true, p + ' books taekwondo'); });
  assert.equal(engine.eligible(who('mini-1x'), cls('songahm')), false);
  assert.equal(engine.eligible(who('fitboxing'), cls('songahm')), false);
  // Athlete Development (program): ADP + Legacy only.
  assert.equal(engine.eligible(who('adp'), cls('athlete_development')), true);
  assert.equal(engine.eligible(who('legacy'), cls('athlete_development')), true);
  assert.equal(engine.eligible(who('standard'), cls('athlete_development')), false);
  // Legacy class (program): Legacy only.
  assert.equal(engine.eligible(who('legacy'), cls('legacy')), true);
  assert.equal(engine.eligible(who('adp'), cls('legacy')), false);
  // Fitboxing: Fitboxing (1x/2x) + ADP + Legacy; not base taekwondo.
  ['fitboxing', 'fitboxing-2x', 'adp', 'legacy'].forEach(function (p) { assert.equal(engine.eligible(who(p), cls('fitboxing')), true, p + ' books fitboxing'); });
  assert.equal(engine.eligible(who('core'), cls('fitboxing')), false);
  assert.equal(engine.LEGACY_INCLUDES_ADP, true);
  const trial: Person = { id: 'casey', role: 'lead', programCode: 'tiger', age: 6, tag: 'Trial', status: 'lead' };
  assert.equal(rows.some(row => row.title === 'Tigers' && engine.memberCanSee(trial, row)), false);
  assert.equal(rows.some(row => row.title === 'Beginners' && engine.memberCanSee(trial, row)), false);
  const beginners = rows.filter(row => row.title === 'Beginners')[0];
  const denied = engine.evaluateBooking({
    person: boxer,
    session: toClass(beginners),
    bookings: [],
    sessions: [toClass(beginners)],
    now: '2026-12-01T12:00:00',
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'gated');
  const missing = engine.evaluateBooking({
    person: boxer,
    session: toClass(beginners),
    bookings: [],
    sessions: [toClass(beginners)],
    now: '2026-12-01T12:00:00',
    staff: { override: true, reason: 'no' },
  });
  assert.equal(missing.ok, false);
  const allowed = engine.evaluateBooking({
    person: boxer,
    session: toClass(beginners),
    bookings: [],
    sessions: [toClass(beginners)],
    now: '2026-12-01T12:00:00',
    staff: { override: true, reason: 'Coach approved a one-time visit' },
  });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.code, 'override');
  assert.ok((allowed.priceCents || 0) > 0);
});

test('1X and 2X plans stop extra bookings in the same week', () => {
  const mini = { id: 'eastmad-mini', date: '2026-12-03', time: '14:00', capacity: 12, booked: 0, creditWeight: 1, kind: 'class', bookOpenHours: 168, bookCloseMin: 0, status: 'scheduled', visibility: 'members', access: 'program', programs: ['mini_tiger'], planIds: [], ageMin: 3, ageMax: 4, feeMode: 'free', priceCents: 0, dropInCents: 0 };
  const parker = { id: 'parker', role: 'student', programCode: 'mini_tiger', planId: 'mini-1x', age: 4 };
  const first = engine.evaluateBooking({
    person: parker,
    session: mini,
    bookings: [{ classId: 'eastmad-mini:2026-12-01', personId: 'parker', status: 'booked' }],
    sessions: [{ ...mini, id: 'eastmad-mini:2026-12-01', date: '2026-12-01' }, mini],
    now: '2026-12-01T12:00:00',
  });
  assert.equal(first.ok, false);
  assert.equal(first.code, 'limit');
  const open = engine.evaluateBooking({
    person: parker,
    session: mini,
    bookings: [{ classId: 'eastmad-mini:2026-11-24', personId: 'parker', status: 'cancelled', date: '2026-11-24' }],
    sessions: [mini],
    now: '2026-12-01T12:00:00',
  });
  assert.equal(open.ok, true);
  const two = engine.limitStatus({
    planId: 'tigers-2x',
    classDate: '2026-12-03',
    bookings: [
      { date: '2026-12-01', status: 'booked' },
      { date: '2026-12-02', status: 'late_cancel' },
    ],
  });
  assert.equal(two.ok, false);
  assert.equal(two.used, 2);
  const released = engine.limitStatus({
    planId: 'tigers-2x',
    classDate: '2026-12-03',
    bookings: [
      { date: '2026-12-01', status: 'booked' },
      { date: '2026-12-02', status: 'cancelled' },
    ],
  });
  assert.equal(released.ok, true);
});

test('rank credits skip trials and start at membership, and weights add up', () => {
  const visits: Visit[] = [
    { date: '2026-01-01', weight: 1, program: 'songahm', creditProgram: 'songahm', trial: false, membershipStartedOn: '2026-02-01', status: 'present' },
    { date: '2026-02-02', weight: 1, program: 'songahm', creditProgram: 'songahm', trial: true, membershipStartedOn: '2026-02-01', status: 'present' },
    { date: '2026-02-03', weight: 1, program: 'songahm', creditProgram: 'songahm', trial: false, membershipStartedOn: '2026-02-01', status: 'present' },
    { date: '2026-02-04', weight: 2, program: 'songahm', creditProgram: 'songahm', trial: false, membershipStartedOn: '2026-02-01', status: 'present' },
    { date: '2026-02-05', weight: 0.5, program: 'songahm', creditProgram: 'songahm', trial: false, membershipStartedOn: '2026-02-01', status: 'present' },
    { date: '2026-02-06', weight: 0, program: 'songahm', creditProgram: null, trial: false, membershipStartedOn: '2026-02-01', status: 'present' },
    { date: '2026-02-07', weight: 1, program: 'competition', creditProgram: 'songahm', trial: false, membershipStartedOn: '2026-02-01', status: 'present' },
    { date: '2026-02-08', weight: 1, program: 'songahm', creditProgram: 'songahm', trial: false, membershipStartedOn: '2026-02-01', status: 'no_show' },
  ];
  assert.equal(engine.rankCredits(visits, 'songahm'), 4.5);
  assert.equal(engine.rankCredits(visits, 'competition'), 0);
  const short = engine.rankProgress({ credits: 18, minCredits: 24, lastPromotionOn: '2025-06-16', minDays: 90, asOf: '2026-12-01' });
  assert.equal(short.ready, false);
  assert.equal(short.creditsShort, 6);
  assert.equal(short.daysShort, 0);
  const ready = engine.rankProgress({ credits: 36, minCredits: 36, lastPromotionOn: '2026-01-15', minDays: 120, asOf: '2026-12-01' });
  assert.equal(ready.ready, true);
  assert.equal(engine.progressFor({ id: 'riley', role: 'student' }, '2026-12-01').ready, false);
  assert.equal(engine.progressFor({ id: 'skyler', role: 'student' }, '2026-12-01').ready, true);
  assert.equal(engine.progressFor({ id: 'casey', role: 'lead' }, '2026-12-01').credits, 0);
});

test('booking window, late cancel, waitlist, and check-in', () => {
  const early = engine.windowState({ now: '2026-11-01T12:00:00', sessionDate: '2026-12-01', startLocal: '16:00', openHours: 168, closeMin: 0 });
  assert.equal(early.bookable, false);
  assert.equal(early.reason, 'too_early');
  const open = engine.windowState({ now: '2026-12-01T12:00:00', sessionDate: '2026-12-01', startLocal: '16:00', openHours: 168, closeMin: 0 });
  assert.equal(open.bookable, true);
  const shut = engine.windowState({ now: '2026-12-01T16:05:00', sessionDate: '2026-12-01', startLocal: '16:00', openHours: 168, closeMin: 0 });
  assert.equal(shut.reason, 'closed');
  assert.equal(engine.cancelTiming({ now: '2026-12-01T12:00:00', sessionDate: '2026-12-01', startLocal: '16:00', cutoffMin: 120 }).timing, 'on_time');
  assert.equal(engine.cancelTiming({ now: '2026-12-01T15:00:00', sessionDate: '2026-12-01', startLocal: '16:00', cutoffMin: 120 }).timing, 'late');
  const promoted = engine.promoteWaitlist([
    { id: 'b', status: 'waitlist', createdAt: '2026-12-01T10:00:00' },
    { id: 'a', status: 'waitlist', createdAt: '2026-12-01T09:00:00' },
    { id: 'c', status: 'booked', createdAt: '2026-12-01T08:00:00' },
  ]);
  assert.equal(promoted.promotedId, 'a');
  assert.equal(promoted.rows.filter(row => row.id === 'a')[0].status, 'booked');
  assert.equal(engine.checkInDecision({ source: 'roster', booked: true, requireBooking: true, already: false }).ok, true);
  assert.equal(engine.checkInDecision({ source: 'roster', booked: false, requireBooking: true, already: false }).ok, false);
  assert.equal(engine.checkInDecision({ source: 'kiosk', booked: true, requireBooking: true, already: false }).ok, false);
  assert.equal(engine.checkInDecision({ source: 'roster', booked: true, requireBooking: false, already: true }).reason, 'Already checked in.');
  assert.throws(() => engine.cleanSeries({
    title: 'Call tel:15555550123',
    locationId: 'waunakee',
    programCode: 'songahm',
    weekdays: [1],
    startLocal: '16:00',
    durationMin: 45,
    startsOn: '2026-12-01',
    capacity: 10,
    creditWeight: 1,
    instructors: ['Alex Sample'],
  }), /phone link/);
  const lesson = engine.cleanSeries({
    title: 'Private lesson',
    locationId: 'verona',
    programCode: 'songahm',
    weekdays: [3],
    startLocal: '20:00',
    durationMin: 30,
    startsOn: '2026-12-02',
    capacity: 8,
    creditWeight: 1,
    kind: 'private',
    instructors: ['Sam Preview'],
    feeMode: 'free',
  });
  assert.equal(lesson.capacity, 1);
  assert.equal(lesson.kind, 'private');
});

function toClass(row: Session) {
  return {
    ...row,
    time: row.startLocal,
    booked: 0,
    access: row.title === 'Fitboxing' ? 'plan' : 'program',
    programs: [row.programCode],
    planIds: row.title === 'Fitboxing' ? ['fitboxing', 'fitboxing-2x'] : [],
    ageMin: row.title === 'Beginners' ? 8 : row.title === 'Adult' ? 18 : null,
    ageMax: row.title === 'Beginners' ? 12 : null,
    feeMode: 'free',
    priceCents: 0,
    dropInCents: 2500,
    bookOpenHours: 168,
    bookCloseMin: 0,
    cancelCutoffMin: 120,
  };
}

const SECRET = 'scheduler-test-secret';

function actor(role: 'admin' | 'guardian') {
  return {
    role,
    email: role + '@example.test',
    locationIds: ['waunakee'],
    familyIds: [],
    memberId: null,
    canFinance: role === 'admin',
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
}

test('scheduler routes stay dry-run and reject non-staff', () => {
  assert.throws(() => handleClassScheduler({ method: 'GET', parts: ['v1', 'class-scheduler', 'templates'], actor: null, body: {} }), /Sign in/);
  assert.throws(() => handleClassScheduler({ method: 'GET', parts: ['v1', 'class-scheduler', 'templates'], actor: actor('guardian'), body: {} }), /Staff only/);
  const templates = handleClassScheduler({ method: 'GET', parts: ['v1', 'class-scheduler', 'templates'], actor: actor('admin'), body: {} });
  assert.equal(templates.status, 200);
  const body = templates.body as { enabled: boolean; persisted: boolean; charges: boolean; templates: unknown[] };
  assert.equal(body.enabled, false);
  assert.equal(body.persisted, false);
  assert.equal(body.charges, false);
  assert.ok(body.templates.length > 20);
  const ready = handleClassScheduler({
    method: 'GET',
    parts: ['v1', 'class-scheduler', 'ready'],
    actor: actor('admin'),
    body: {},
    search: new URLSearchParams('asOf=2026-12-01'),
  });
  const readyBody = ready.body as { people: Array<{ id: string }> };
  assert.deepEqual(readyBody.people.map(row => row.id), ['skyler']);
  const gated = handleClassScheduler({
    method: 'POST',
    parts: ['v1', 'class-scheduler', 'bookings'],
    actor: actor('admin'),
    body: {
      person: { id: 'riley', role: 'student', programCode: 'songahm', planId: 'core', age: 10 },
      session: toClass(sessions().filter(row => row.title === 'Fitboxing' && row.date === '2026-12-01')[0]),
      now: '2026-12-01T12:00:00',
    },
  });
  assert.equal(gated.status, 409);
  const sql = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../migrations/025_class_scheduler.sql'), 'utf8');
  assert.match(sql, /class_closures/);
  assert.match(sql, /rank_credit_rules/);
  assert.match(sql, /plan_booking_limits/);
  assert.match(sql, /late_cancel/);
  assert.equal(/xxyndswrierztzdbjvrd/.test(sql) && /Do not apply/.test(sql), true);
});

test('the worker serves the dry-run scheduler without a database', async () => {
  const env: CrmWorkerEnv = {
    AUTHORIZENET_MODE: 'sandbox',
    BILLING_CHARGES_ENABLED: '0',
    QBO_ENABLED: '0',
    AUTOMATION_DELIVERY_ENABLED: '0',
    PUSH_DELIVERY_ENABLED: '0',
    WEBHOOK_DELIVERY_ENABLED: '0',
    CRM_ALLOW_LOCAL_TOKENS: '1',
    CRM_TOKEN_SECRET: SECRET,
  };
  const token = signToken({
    role: 'admin',
    email: 'admin@example.test',
    locationIds: ['waunakee'],
    familyIds: [],
    memberId: null,
    canFinance: true,
  }, SECRET);
  const res = await handleWorkerRequest(new Request('https://crm.test/v1/class-scheduler/templates', {
    headers: { authorization: 'Bearer ' + token },
  }), env, undefined, { pool: null });
  assert.equal(res.status, 200);
  const json = await res.json() as { enabled: boolean; charges: boolean; persisted: boolean };
  assert.equal(json.enabled, false);
  assert.equal(json.charges, false);
  assert.equal(json.persisted, false);
});

// ---- Live schedule bridge: class_templates <-> sandbox series ----
// These wire the builder UI to the gated backend (src/class-schedule.ts).
// The field mapping must round-trip and the program enum must be respected.

const bridge = engine as unknown as {
  templateToSeries: (row: Record<string, unknown>) => Record<string, unknown>;
  seriesToTemplate: (row: Record<string, unknown>) => Record<string, unknown> | null;
  liveProgramOf: (code: string) => string | null;
  sandboxProgramOf: (p: string) => string;
};

const sampleTemplateRow = {
  id: 'abc-123', location_id: 'waunakee', program: 'taekwondo', title: 'Little Tigers',
  weekdays: [1, 3, 5], weekday: 1, start_local: '16:30', duration_min: 45, capacity: 20,
  waitlist_capacity: 4, instructors: ['Alex Sample'], room: 'Mat', rank_range: null,
  age_min: 5, age_max: 9, credit_weight: 1, credit_program: 'taekwondo', fee_mode: 'free',
  price_cents: 0, drop_in_cents: null, book_open_hours: 168, book_close_min: 0,
  cancel_cutoff_min: 120, session_kind: 'class', plan_codes: [], week_of_month: null,
  starts_on: '2026-12-07', ends_on: null, active: true,
};

test('templateToSeries maps a backend row and keeps the real template id', () => {
  const s = bridge.templateToSeries(sampleTemplateRow);
  assert.equal(s.templateId, 'abc-123');
  assert.equal(s.programCode, 'songahm'); // taekwondo -> sandbox code
  assert.equal(s.startLocal, '16:30');
  assert.equal(s.durationMin, 45);
  assert.deepEqual(s.weekdays, [1, 3, 5]);
  assert.equal(s.waitlistSize, 4);
  assert.equal(s.ageMin, 5);
  assert.equal(s.kind, 'class');
});

test('seriesToTemplate produces the backend body with the live program enum', () => {
  const s = bridge.templateToSeries(sampleTemplateRow);
  const body = bridge.seriesToTemplate(s)!;
  assert.equal(body.program, 'taekwondo'); // sandbox songahm -> enum
  assert.equal(body.title, 'Little Tigers');
  assert.deepEqual(body.weekdays, [1, 3, 5]);
  assert.equal(body.startLocal, '16:30');
  assert.equal(body.durationMin, 45);
  assert.equal(body.capacity, 20);
  assert.equal(body.waitlistCapacity, 4);
  assert.equal(body.sessionKind, 'class');
  assert.equal(body.feeMode, 'free');
  assert.equal(body.startsOn, '2026-12-07');
});

test('program enum round-trips for the four shared programs', () => {
  for (const [sandbox, live] of [['songahm', 'taekwondo'], ['mini_tiger', 'mini_tigers'], ['tiger', 'tigers'], ['goninja', 'goninja']]) {
    assert.equal(bridge.liveProgramOf(sandbox), live);
    assert.equal(bridge.sandboxProgramOf(live), sandbox);
  }
});

test('sandbox-only programs have no live equivalent (save is blocked)', () => {
  assert.equal(bridge.liveProgramOf('fitboxing'), null);
  assert.equal(bridge.liveProgramOf('competition'), null);
  const s = bridge.templateToSeries(sampleTemplateRow);
  s.programCode = 'fitboxing';
  assert.equal(bridge.seriesToTemplate(s), null); // refused, not mis-mapped
});
