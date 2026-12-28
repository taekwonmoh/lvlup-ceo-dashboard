/** The words an instructor reads, and what the Private Lessons page shows about them. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changeWords, reminderWords, reservedStudent, shortName, type ChangeKind } from '../src/lesson-alert-words.ts';
import { renderOutbound } from '../src/outbound-templates.ts';
import { bootDesk, REFUSED } from './live-desk-harness.ts';
import { full } from './live-desk-fixtures.ts';

const at = { day: '2027-09-15', start: '16:30', end: '17:00', place: 'eastmad' };
const was = { day: '2027-09-22', start: '10:30', end: '11:00', place: 'waunakee' };

test('a name is a first name and one letter, and nothing else typed into it gets through', () => {
  assert.deepEqual([shortName('Riley', 'Sample'), shortName('Mary Ann', "o'Neil"), shortName('Zoë', ''), shortName('', 'Sample')], ['Riley S.', 'Mary Ann O.', 'Zoë', '']);
  // Fancy letters become plain ones, and a letter that takes two characters is never cut in half.
  assert.deepEqual([shortName('𝓡𝓲𝓵𝓮𝔂', '𝓢𝓪𝓶𝓹𝓵𝓮'), shortName('𞤀'.repeat(30), '𞤁𞤂')], ['Riley S.', `${'𞤀'.repeat(24)} 𞤁.`]);
  assert.doesNotMatch(shortName('evil.test/x 608-555-0100', 'a@b.test'), /[0-9@/.]{2}/);
  assert.deepEqual(['Private Lesson reserved for Riley Sample', 'Private Lesson with Sam (at Waunakee) RESERVED FOR: riley sample (at Waunakee)', 'Private Lesson - reserved for Riley at 4:00', 'Private Lesson reserved for'].map(reservedStudent),
    ['Riley S.', 'riley S.', 'Riley', '']);
});

test('a text is one part long, also with a long name at the longest school', () => {
  for (const kind of ['booked', 'moved', 'canceled', 'given_away', 'given_to'] as ChangeKind[]) {
    const words = changeWords(kind, { school: 'eastmad', instructor: 'Sam Coachman', people: [{ student: 'Christopher W.', paid: 'unpaid' }], at, ...(kind === 'moved' ? { was: { ...was, place: 'eastmad' } } : {}) });
    assert.ok(words.phoneText.length <= 160, `${kind} ${words.phoneText.length}: ${words.phoneText}`);
    assert.ok([...words.phoneText].every(c => c.charCodeAt(0) < 128), 'plain letters keep it one part');
    assert.doesNotMatch(words.text + words.html, /undefined|null|\$/);
  }
  const moved = changeWords('moved', { school: 'waunakee', instructor: '', people: [{ student: 'Riley S.', paid: 'paid' }], at, was });
  assert.match(moved.phoneText, /LVLUP East Madison\. It was Wed, Sep 22 at 10:30 AM, LVLUP Waunakee\. Paid\.$/);
  assert.match(moved.text, /^Hi,\n/);
});

test('a long day keeps every lesson in the email and says how many more in the text', () => {
  const lessons = Array.from({ length: 12 }, (_, i) => ({ at: { day: '2027-01-05', start: `${8 + i}:00`.padStart(5, '0'), end: null, place: i < 6 ? 'waunakee' : 'verona' }, people: [{ student: 'Riley S.', paid: 'paid' as const }] }));
  const words = reminderWords({ school: 'waunakee', instructor: 'Sam', day: '2027-01-05', lessons });
  assert.match(words.phoneText, /8:00 AM Riley S\. \(paid\).*, LVLUP Waunakee\. 2:00 PM.*, LVLUP Verona\. And 2 more, see the CRM\.$/);
  assert.equal(words.text.match(/Riley S\./g)?.length, 12);
  assert.throws(() => renderOutbound('lesson_alert', {}), /no text/);
});

const SAM = 'a0000000-0000-4000-8000-000000000001', TONI = 'a0000000-0000-4000-8000-000000000002';
const person = (id: string, displayName: string) => ({ id, slug: id, displayName, title: null, bio: null, photoUrl: null, locationIds: ['waunakee'], defaultPriceCents: 3000, defaultDurationMin: 30, sortOrder: 1, active: true, upcomingSlotCount: 1 });
const ALERTS = {
  on: false, canSwitch: true, emailOn: true, textOn: true, noInstructor: 1, logins: [{ id: SAM, name: 'Sam', email: 'sam@example.test' }],
  instructors: [
    { id: SAM, staffUserId: SAM, loginEmail: 'sam@example.test', mobile: '+16085550111', byEmail: true, byText: true, reachedBy: ['email'], problems: ['They texted STOP, so no text goes out.'], bookedLessons: 1, last: null },
    { id: TONI, staffUserId: null, loginEmail: null, mobile: null, byEmail: false, byText: false, reachedBy: [], problems: [], bookedLessons: 2, last: null },
  ],
};
const answers = (alerts: unknown) => (path: string) => path === '/v1/private-lessons/alerts' ? alerts as any
  : path === '/v1/private-lessons/instructors' ? { status: 200, body: { instructors: [person(SAM, 'Sam Coachman'), person(TONI, 'Toni Trainer')] } }
    : full(path);

test('the page says who is not told, and the editor shows how each one is', async () => {
  const desk = bootDesk('#private-lessons', answers({ status: 200, body: ALERTS }));
  await desk.settle();
  assert.match(desk.html(), /Messages to instructors: off/);
  assert.match(desk.html(), /Toni Trainer has booked lessons but is not set\. Nobody will be told\./);
  assert.match(desk.html(), /One booked lesson has no instructor the CRM knows/);
  assert.match(desk.html(), /Told by email only\. They texted STOP/);
  desk.click('pl-edit', { 'data-id': SAM });
  assert.match(desk.html(), /Tell this instructor by/);
  assert.match(desk.html(), /value="\(608\) 555-0111"/);
  desk.click('pl-cancel');
  desk.click('pl-edit', { 'data-id': TONI });
  assert.match(desk.html(), /Not set\. Nobody will be told\./);
});

test('a login that may not see the numbers sees the page as before', async () => {
  const desk = bootDesk('#private-lessons', answers({ status: 403, body: REFUSED.body }));
  await desk.settle();
  assert.match(desk.html(), /Sam Coachman/);
  desk.click('pl-edit', { 'data-id': SAM });
  assert.doesNotMatch(desk.html(), /Messages to instructors|Tell this instructor|could not be loaded/);
  assert.equal(desk.count('/v1/private-lessons/alerts'), 1);
});
