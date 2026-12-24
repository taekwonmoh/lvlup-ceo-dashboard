/**
 * HQ Home "Upcoming events · fill" hides private lessons and shows the 8 soonest
 * remaining events. Source-level plus extracted helpers. No live data.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = dirname(fileURLToPath(import.meta.url));
const staff = readFileSync(join(root, '../ui/staff.js'), 'utf8');
const css = readFileSync(join(root, '../ui/portal.css'), 'utf8');

function loadFillHelpers() {
  const start = staff.indexOf('  function isPrivateLessonEvent(row) {');
  const end = staff.indexOf('  function listedEvents() {');
  assert.ok(start >= 0 && end > start, 'HQ fill helpers sit next to the private-lesson event filter');
  const context: Record<string, unknown> = {};
  vm.createContext(context);
  vm.runInContext(staff.slice(start, end) + '\nthis.hqFillEvents = hqFillEvents;\nthis.hqFillIsPrivateLesson = hqFillIsPrivateLesson;\nthis.HQ_FILL_LIMIT = HQ_FILL_LIMIT;', context);
  return context as {
    HQ_FILL_LIMIT: number;
    hqFillIsPrivateLesson: (row: Record<string, unknown> | null) => boolean;
    hqFillEvents: (rows: Array<Record<string, unknown>>) => Array<Record<string, unknown>>;
  };
}

test('Upcoming events fill drops private lessons and caps at the 8 soonest', () => {
  assert.match(staff, /Upcoming events · fill/);
  assert.match(staff, /hqFillEvents\(summary\.upcomingEvents \|\| \[\]\)/);
  assert.match(staff, /fillEvents\.slice\(0, HQ_FILL_LIMIT\)/);
  assert.match(staff, /View all events/);
  assert.match(staff, /href="#events"/);
  assert.match(staff, /ev-fill-more/);
  assert.equal(staff.includes('class="ev-more" href="#events"'), false);
  assert.match(staff, /\\bprivate\\s\*lesson/);
  assert.equal(staff.includes('birthdaysInClassHtml(summary)'), true);

  const helpers = loadFillHelpers();
  assert.equal(helpers.HQ_FILL_LIMIT, 8);
  assert.equal(helpers.hqFillIsPrivateLesson({ name: 'Private Lesson w/ Chase Moh', eventType: 'other' }), true);
  assert.equal(helpers.hqFillIsPrivateLesson({ name: 'Private Lesson w/Mr Phelps reserved for Sigal Weinstein', eventType: 'other' }), true);
  assert.equal(helpers.hqFillIsPrivateLesson({ title: 'PrivateLesson with Maya', eventType: 'Other' }), true);
  assert.equal(helpers.hqFillIsPrivateLesson({ name: 'Winter clinic', eventType: 'private_lesson' }), true);
  assert.equal(helpers.hqFillIsPrivateLesson({ name: 'Winter clinic', category: 'Private Lesson' }), true);
  assert.equal(helpers.hqFillIsPrivateLesson({ name: 'Belt test', eventType: 'belt_test', instructorId: 'inst-1' }), true);
  assert.equal(helpers.hqFillIsPrivateLesson({ name: 'Parents Night Out', eventType: 'pno' }), false);
  assert.equal(helpers.hqFillIsPrivateLesson({ name: 'Summer camp', eventType: 'summer_camp' }), false);

  const mixed = [
    { id: 'pl-1', name: 'Private Lesson w/ Chase Moh', eventType: 'other', startsOn: '2026-12-24' },
    { id: 'camp', name: 'Winter camp', eventType: 'summer_camp', startsOn: '2026-12-28' },
    { id: 'pl-2', name: 'Private Lesson w/ Maya Moh', eventType: 'other', startsOn: '2026-12-25' },
    { id: 'pno', name: 'Parents Night Out', eventType: 'pno', startsOn: '2026-12-26' },
    { id: 'clinic', name: 'Sparring clinic', eventType: 'clinic', startsOn: '2026-12-27' },
    { id: 'party', name: 'Holiday party', eventType: 'party', startsOn: '2026-12-29' },
    { id: 'test', name: 'Belt test', eventType: 'belt_test', startsOn: '2026-12-30' },
    { id: 'tourney', name: 'Winter tournament', eventType: 'tournament', startsOn: '2026-12-31' },
    { id: 'seminar', name: 'Black belt seminar', eventType: 'seminar', startsOn: '2027-01-02' },
    { id: 'late', name: 'Open house', eventType: 'other', startsOn: '2027-01-04' },
    { id: 'later', name: 'Family skate', eventType: 'other', startsOn: '2027-01-06' },
    { id: 'pl-3', name: 'Private Lesson w/ Ms. Mouille', eventType: 'other', startsOn: '2026-12-24' },
  ];
  const kept = helpers.hqFillEvents(mixed);
  assert.deepEqual(kept.map((row) => row.id), ['pno', 'clinic', 'camp', 'party', 'test', 'tourney', 'seminar', 'late', 'later']);
  assert.equal(kept.slice(0, helpers.HQ_FILL_LIMIT).length, 8);
  assert.equal(kept.some((row) => /private\s*lesson/i.test(String(row.name))), false);
});

test('Upcoming events fill grid is 4 columns on desktop and 2 on iPad', () => {
  assert.match(css, /\.ev-list \{ display: grid; gap: 8px; grid-template-columns: 1fr;/);
  assert.match(css, /@media \(min-width: 768px\) \{\s*\.ev-list \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/);
  assert.match(css, /@media \(min-width: 1181px\) \{\s*\.ev-list \{ grid-template-columns: repeat\(4, minmax\(0, 1fr\)\); \}/);
  assert.match(css, /\.bday-list \{[\s\S]*grid-template-columns: minmax\(0, 1fr\);/);
  assert.match(css, /@media \(min-width: 768px\) \{\s*\.bday-list \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/);
  assert.match(css, /\.ev-fill-more \{ color: var\(--accent\); font-size: 13px;/);
  assert.match(css, /\.ev-more \{ font-size: 10px; font-weight: 700; color: var\(--muted\);/);
});
