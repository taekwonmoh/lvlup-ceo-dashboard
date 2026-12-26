/**
 * Birthdays-in-class cards show the student, the optional in-class badge,
 * and the birthday line. The class list stays off the card.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

test('birthday cards keep the name, badge, and date line, and drop the class list', () => {
  const staff = read('../ui/staff.js');
  const start = staff.indexOf('function birthdaysInClassHtml');
  const end = staff.indexOf('function hqData', start);
  assert.ok(start >= 0 && end > start);
  const fn = staff.slice(start, end);
  assert.match(fn, /🎂 /);
  assert.match(fn, /In class today/);
  assert.match(fn, /turns /);
  assert.match(fn, /uiLib\.school\(b\.locationId\)\.name/);
  assert.equal(fn.includes('b.classes'), false);
  assert.equal(fn.includes('prettyTime'), false);
  assert.match(fn, /b\.date === store\.today/);
  // Only a real booking or check-in shows the badge, never the weekly timetable.
  assert.match(fn, /isToday && b\.inClass === true \? '<span class="badge ok">In class today/);
});

test('birthday card grid stays compact on phone, iPad, and desktop', () => {
  const css = read('../ui/portal.css');
  assert.match(css, /\.bday-list \{[\s\S]*grid-template-columns: minmax\(0, 1fr\);/);
  assert.match(css, /@media \(min-width: 768px\) \{\s*\.bday-list \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/);
  assert.match(css, /@media \(min-width: 1181px\) \{\s*\.bday-list \{ grid-template-columns: repeat\(auto-fill, minmax\(240px, 1fr\)\); \}/);
  assert.match(css, /body\[data-app="staff"\] \.bday-list \.card\.bday-row \{ margin: 0; \}/);
});
