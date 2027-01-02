/**
 * Staff event editor: Who can see & register, plus member portal school filters.
 * staff.js and member.js are DOM apps, so this locks the source wiring.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const staff = readFileSync(join(root, '../ui/staff.js'), 'utf8');
const member = readFileSync(join(root, '../ui/member.js'), 'utf8');
const rules = readFileSync(join(root, '../ui/rules.js'), 'utf8');

test('staff event editor offers This location only and All LVLUP schools', () => {
  assert.match(staff, /Who can see &amp; register/);
  assert.match(staff, /This location only/);
  assert.match(staff, /All LVLUP schools/);
  assert.match(staff, /name="event-all-schools"/);
  assert.match(staff, /allSchools: row\.allSchools === true/);
  assert.match(staff, /function captureEventEditorDraft/);
});

test('staff event cards badge all-schools vs a single school', () => {
  assert.match(staff, /All LVLUP schools/);
  assert.match(staff, /only<\/span>/);
});

test('member classFits and event listing honor home school and allSchools', () => {
  assert.match(rules, /eligibleMemberIds/);
  assert.match(rules, /person\.school !== cls\.locationId/);
  assert.match(member, /function memberCanSeeEvent/);
  assert.match(member, /eventAllSchools/);
  assert.match(member, /eligibleMemberIds/);
});
