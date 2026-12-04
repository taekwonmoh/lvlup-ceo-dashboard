import { test } from 'node:test';
import assert from 'node:assert/strict';

await import('../ui/pulse-survey.js');

const pulse = (globalThis as typeof globalThis & {
  CrmPulse: {
    PULSE_DELIVERY_ENABLED: boolean;
    clampEveryN: (value: unknown) => number;
    classesUntilDue: (attended: number, everyN: number) => number;
    isDue: (attended: number, everyN: number, enabled: boolean, clearedAt?: number | null) => boolean;
    seedState: (today: string) => PulseState;
    sessionFor: (person: Person, classes: ClassRow[], bookings: Booking[], today: string) => Session;
    openSurvey: (state: PulseState, person: Person, classes: ClassRow[], bookings: Booking[], today: string) => Survey | null;
    recordManual: (state: PulseState, classes: ClassRow[], bookings: Booking[], people: Person[]) => { created: string[]; skipped: string[]; sent: boolean; deliveryEnabled: boolean };
    buildResponse: (input: Record<string, unknown>) => { ok: boolean; message?: string; clearCount: number | null; response?: ResponseRow };
    averageStars: (rows: { stars: number }[]) => number | null;
    groupResponses: (rows: ResponseRow[], by: string, schoolName?: (id: string) => string) => { key: string; title: string; rows: ResponseRow[] }[];
    resetView: () => void;
    openHash: (hash: string) => boolean;
    ownsHash: (hash: string) => boolean;
    handle: (act: string, el: { getAttribute: (name: string) => string | null }, ctx: Ctx) => boolean;
    staffPage: (ctx: Ctx) => string;
    memberPage: (ctx: Ctx) => string;
    homeCard: (ctx: Ctx) => string;
  };
}).CrmPulse;

type Person = { id: string; first?: string; last?: string; name?: string; role?: string; school?: string };
type ClassRow = { id: string; date: string; time: string; title: string; locationId: string; instructor: string };
type Booking = { classId: string; personId: string; status: string };
type Session = { classId: string; title: string; instructor: string; locationId: string };
type Survey = { source: string; title: string; instructor: string; classId: string };
type ResponseRow = { stars: number; instructor: string; locationId: string; comment: string; deliveryEnabled?: boolean; studentName?: string };
type PulseState = {
  version: number;
  deliveryEnabled: boolean;
  routine: { enabled: boolean; everyN: number };
  counts: Record<string, number>;
  cleared: Record<string, number>;
  sends: { id: string; classId: string; sent: boolean; deliveryEnabled: boolean; studentIds: string[]; mode: string }[];
  responses: ResponseRow[];
};
type Ctx = {
  esc: (value: unknown) => string;
  store: { pulse?: PulseState };
  today: string;
  person?: Person;
  classes?: ClassRow[];
  classesOn?: (date: string) => ClassRow[];
  bookings?: Booking[];
  people?: Person[];
  inView?: (id: string) => boolean;
  schoolName?: (id: string) => string;
  prettyDate?: (iso: string) => string;
  prettyTime?: (hhmm: string) => string;
  addDays?: (iso: string, days: number) => string;
  save?: () => void;
  refresh?: () => void;
  toast?: (tone: string, text: string) => void;
  holdScroll?: () => void;
};

const classes: ClassRow[] = [
  { id: 'c-mini', date: '2026-12-03', time: '14:00', title: 'Mini Tigers', locationId: 'waunakee', instructor: 'Alex Sample' },
  { id: 'c-beg', date: '2026-12-03', time: '16:00', title: 'Beginners', locationId: 'waunakee', instructor: 'Alex Sample' },
];
const bookings: Booking[] = [{ classId: 'c-beg', personId: 'riley', status: 'booked' }];
const riley: Person = { id: 'riley', first: 'Riley', last: 'Sample', role: 'student', school: 'waunakee' };

function esc(value: unknown) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function ctx(extra: Partial<Ctx> = {}): Ctx {
  return {
    esc,
    store: { pulse: pulse.seedState('2026-12-03') },
    today: '2026-12-03',
    person: riley,
    classes,
    classesOn: () => classes,
    bookings,
    people: [riley],
    inView: () => true,
    schoolName: (id) => {
      const names: Record<string, string> = {
        waunakee: 'Waunakee',
        verona: 'Verona',
        eastmad: 'East Madison',
        deforest: 'DeForest',
        goninjaW: 'Go Ninja Waunakee',
        goninjaV: 'Go Ninja Verona',
      };
      return names[id] || id;
    },
    prettyDate: (iso) => iso,
    prettyTime: (hhmm) => hhmm,
    save() {},
    refresh() {},
    toast() {},
    ...extra,
  };
}

const callLink = new RegExp('\\b(?:' + ['t', 'e', 'l'].join('') + '|' + ['s', 'm', 's'].join('') + '):', 'i');

function assertPrivate(html: string) {
  assert.match(html, /Nothing is emailed or texted/);
  assert.match(html, /not a public review/i);
  assert.equal(callLink.test(html), false);
  assert.doesNotMatch(html, /google/i);
  assert.doesNotMatch(html, /leadership/i);
}

test('the routine is due on every Nth class and the interval stays editable', () => {
  assert.equal(pulse.PULSE_DELIVERY_ENABLED, false);
  assert.equal(pulse.isDue(7, 7, true, null), true);
  assert.equal(pulse.isDue(14, 7, true, 7), true);
  assert.equal(pulse.isDue(7, 7, true, 7), false);
  assert.equal(pulse.isDue(6, 7, true, null), false);
  assert.equal(pulse.isDue(7, 7, false, null), false);
  assert.equal(pulse.classesUntilDue(6, 7), 1);
  assert.equal(pulse.classesUntilDue(7, 7), 0);
  assert.equal(pulse.classesUntilDue(0, 7), 7);
  assert.equal(pulse.clampEveryN(0), 1);
  assert.equal(pulse.clampEveryN(99), 30);
  assert.equal(pulse.clampEveryN('nope'), 7);
  assert.equal(pulse.clampEveryN(4), 4);
});

test('a manual send stays in the browser and does not deliver', () => {
  const state = pulse.seedState('2026-12-03');
  const first = pulse.recordManual(state, [classes[1]], bookings, [riley]);
  assert.deepEqual(first.created, ['c-beg']);
  assert.equal(first.sent, false);
  assert.equal(first.deliveryEnabled, false);
  assert.equal(state.sends[0].sent, false);
  assert.equal(state.sends[0].deliveryEnabled, false);
  assert.deepEqual(state.sends[0].studentIds, ['riley']);
  assert.equal(state.deliveryEnabled, false);
  const again = pulse.recordManual(state, [classes[1]], bookings, [riley]);
  assert.deepEqual(again.created, []);
  assert.deepEqual(again.skipped, ['c-beg']);
  assert.equal(again.sent, false);
});

test('the open check uses the booked class and prefers a manual send', () => {
  const state = pulse.seedState('2026-12-03');
  const session = pulse.sessionFor(riley, classes, bookings, '2026-12-03');
  assert.equal(session.classId, 'c-beg');
  assert.equal(session.instructor, 'Alex Sample');
  const routine = pulse.openSurvey(state, riley, classes, bookings, '2026-12-03');
  assert.equal(routine && routine.source, 'routine');
  assert.equal(routine && routine.title, 'Beginners');
  pulse.recordManual(state, [classes[1]], bookings, [riley]);
  const manual = pulse.openSurvey(state, riley, classes, bookings, '2026-12-03');
  assert.equal(manual && manual.source, 'manual');
  state.routine.enabled = false;
  state.sends = [];
  assert.equal(pulse.openSurvey(state, riley, classes, bookings, '2026-12-03'), null);
  assert.equal(pulse.openSurvey(state, { id: 'jordan', role: 'parent' }, classes, bookings, '2026-12-03'), null);
});

test('an answer needs stars and an instructor, and the note is optional', () => {
  const missing = pulse.buildResponse({ stars: 0, instructor: 'Alex Sample', scheduled: 'Alex Sample', comment: '' });
  assert.equal(missing.ok, false);
  const stranger = pulse.buildResponse({ stars: 5, instructor: 'Someone Else', scheduled: 'Alex Sample', comment: 'hi' });
  assert.equal(stranger.ok, false);
  const saved = pulse.buildResponse({
    stars: 4,
    instructor: 'Sam Preview',
    scheduled: 'Alex Sample',
    comment: '  Left side of the mat.  ',
    personId: 'riley',
    studentName: 'Riley Sample',
    classId: 'c-beg',
    classTitle: 'Beginners',
    locationId: 'waunakee',
    date: '2026-12-03',
    time: '16:00',
    source: 'routine',
    attended: 7,
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.clearCount, 7);
  assert.equal(saved.response && saved.response.comment, 'Left side of the mat.');
  assert.equal(saved.response && saved.response.deliveryEnabled, false);
  assert.equal(saved.response && saved.response.instructor, 'Sam Preview');
  const quiet = pulse.buildResponse({
    stars: 5,
    instructor: 'Alex Sample',
    scheduled: 'Alex Sample',
    comment: '   ',
    source: 'manual',
    attended: 3,
  });
  assert.equal(quiet.ok, true);
  assert.equal(quiet.response && quiet.response.comment, '');
  assert.equal(quiet.clearCount, null);
});

test('responses group by instructor and by location', () => {
  const rows = pulse.seedState('2026-12-03').responses;
  assert.equal(pulse.averageStars([]), null);
  assert.ok((pulse.averageStars(rows) || 0) > 0);
  const byInstructor = pulse.groupResponses(rows, 'instructor');
  assert.deepEqual(byInstructor.map((row) => row.title).sort(), ['Alex Sample', 'Sam Preview']);
  const bySchool = pulse.groupResponses(rows, 'location', (id) => (id === 'verona' ? 'Verona' : id));
  assert.ok(bySchool.some((row) => row.title === 'Verona' && row.rows.length >= 2));
  assert.equal(pulse.groupResponses(rows, 'all')[0].title, 'All responses');
});

test('staff screens explain the sample send, the editable routine, and the responses', () => {
  pulse.resetView();
  const send = pulse.staffPage(ctx());
  assert.match(send, /Send a class check/);
  assert.match(send, /Record pulse for selected classes/);
  assert.match(send, /id="pulse-date"/);
  assert.match(send, /Beginners/);
  assertPrivate(send);

  pulse.resetView();
  pulse.openHash('#pulse-routine');
  const routine = pulse.staffPage(ctx());
  assert.match(routine, /Every Nth class/);
  assert.match(routine, /id="pulse-every"/);
  assert.match(routine, /value="7"/);
  assert.match(routine, /Routine is on/);
  assert.match(routine, /Riley Sample/);
  assert.match(routine, /Due now/);
  assertPrivate(routine);

  pulse.resetView();
  pulse.openHash('#pulse-responses');
  const responses = pulse.staffPage(ctx());
  assert.match(responses, /By instructor/);
  assert.match(responses, /class="on" data-act="pulse-group" data-group="instructor"/);
  assert.match(responses, /Alex Sample/);
  assert.match(responses, /Sam Preview/);
  assert.match(responses, /No comment/);
  assertPrivate(responses);
  assert.equal(pulse.ownsHash('#today'), false);
  assert.equal(pulse.ownsHash('#pulse'), true);
});

test('the student form is a short class check', () => {
  pulse.resetView();
  const page = pulse.memberPage(ctx());
  assert.match(page, /How was class/);
  assert.match(page, /id="pulse-comment"/);
  assert.match(page, /Optional/);
  assert.match(page, /data-star="1"/);
  assert.match(page, /data-star="5"/);
  assert.match(page, /Alex Sample/);
  assert.match(page, /Sam Preview/);
  assert.match(page, /on the schedule/);
  assertPrivate(page);
  assert.match(pulse.homeCard(ctx()), /class-pulse-home/);
  const parent = pulse.memberPage(ctx({ person: { id: 'jordan', role: 'parent' } }));
  assert.match(parent, /Pick a student/);
  assert.equal(pulse.homeCard(ctx({ person: { id: 'jordan', role: 'parent' } })), '');
});

test('recording from the staff control keeps delivery off', () => {
  pulse.resetView();
  const store = { pulse: pulse.seedState('2026-12-03') };
  let note = '';
  const desk = ctx({
    store,
    toast(_tone, text) { note = text; },
  });
  assert.equal(pulse.handle('pulse-pick', { getAttribute: (name) => (name === 'data-id' ? 'c-beg' : '') }, desk), true);
  assert.equal(pulse.handle('pulse-record', { getAttribute: () => '' }, desk), true);
  assert.match(note, /Nothing was sent/);
  assert.equal(store.pulse && store.pulse.sends[0].sent, false);
  assert.equal(store.pulse && store.pulse.deliveryEnabled, false);
  assert.equal(pulse.handle('other', { getAttribute: () => '' }, desk), false);
});
