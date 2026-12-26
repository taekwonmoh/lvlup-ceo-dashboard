/**
 * Classes by membership: the rule itself, with no database. Invented people.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addDays, cleanAccessReason, decide, familyWords, mondayOf, placeInWeek, plansOn, poolOf, staffWords, studentWeek,
  type ClassFacts, type Plan, type Student, type Visit,
} from '../src/class-access.ts';

const STANDARD: Plan = { name: 'Black Belt Journey — Flex', group: 'standard', perWeek: 2 };
const ADP: Plan = { name: 'LVLUP - ADP Add-On', group: 'adp', perWeek: null };
const LEGACY: Plan = { name: 'Legacy Upgrade', group: 'legacy', perWeek: null };
const FIT: Plan = { name: 'LVLUP Fitboxing : Unlimited', group: 'fitboxing', perWeek: null };
const FIT_ONE: Plan = { name: 'Fitboxing 1X / Week', group: 'fitboxing', perWeek: 1 };
const MINI: Plan = { name: 'LVLUP - Mini-Tigers 1X', group: 'other', perWeek: 1 };
const TIGERS: Plan = { name: 'Tiger Leaders', group: 'tigers', perWeek: null };
const TEAM: Plan = { name: '2026-2027 Competition Team', group: 'competition', perWeek: null };
const FEE: Plan = { name: 'Legacy Level 1 Collar Certification', group: 'fee', perWeek: null };
const UNSET: Plan = { name: 'Something New', group: null, perWeek: null };

const at = (day: string, hour = 23) => Date.parse(`${day}T${String(hour).padStart(2, '0')}:00:00Z`);
const cls = (over: Partial<ClassFacts> = {}): ClassFacts => {
  const day = over.day || '2027-01-08';
  return { id: 'target', title: 'LVLUP - Beginners', locationId: 'waunakee', at: at(day), day, kind: 'regular', counts: true, ...over };
};
const visit = (sessionId: string | null, day: string, over: Partial<Visit> = {}): Visit => ({ sessionId, day, at: at(day), pool: 'classes', allowed: '', ...over });
const kid = (plans: Plan[], visits: Visit[] = [], over: Partial<Student> = {}): Student => ({
  id: 'm1', firstName: 'Ivy', name: 'Ivy Example', adultOn: '2033-05-05', memberships: plans.length ? [{ endsOn: null, plans, changeOn: null, nextPlan: null }] : [], visits, ...over,
});
const rule = (student: Student, over: Partial<ClassFacts> = {}) => decide(student, cls(over)).rule;
const TWO = [visit('a', '2027-01-04'), visit('b', '2027-01-06')];

test('Standard gets two classes a week, and no ADP class', () => {
  assert.equal(rule(kid([STANDARD])), '');
  assert.equal(rule(kid([STANDARD], [TWO[0]])), '');
  assert.equal(rule(kid([STANDARD], TWO)), 'week_limit');
  assert.equal(rule(kid([STANDARD]), { kind: 'adp' }), 'adp_class');
  assert.equal(rule(kid([STANDARD]), { kind: 'fitboxing' }), 'fitboxing_class');
});

test('ADP and Legacy members go to everything, as often as they like', () => {
  const many = [...TWO, visit('c', '2027-01-07'), visit('d', '2027-01-08'), visit('e', '2027-01-09')];
  for (const plan of [ADP, LEGACY]) {
    assert.equal(rule(kid([plan], many)), '');
    assert.equal(rule(kid([plan], many), { kind: 'adp' }), '');
    assert.equal(rule(kid([plan], many), { kind: 'everybody' }), '');
  }
});

test('an add-on beside a base plan wins, on one membership or on two', () => {
  assert.equal(rule(kid([STANDARD, ADP], TWO), { kind: 'adp' }), '');
  const two = kid([], TWO, { memberships: [{ endsOn: null, plans: [STANDARD], changeOn: null, nextPlan: null }, { endsOn: null, plans: [LEGACY], changeOn: null, nextPlan: null }] });
  assert.equal(rule(two), '');
  assert.equal(rule(kid([STANDARD, MINI], [TWO[0]])), '', 'two a week beats one');
});

test('fitboxing is free for ADP and Legacy adults, from the birthday itself', () => {
  const fit = { kind: 'fitboxing' as const };
  assert.equal(rule(kid([ADP], [], { adultOn: '2027-01-08' }), fit), '');
  assert.equal(rule(kid([LEGACY], [], { adultOn: '2027-01-09' }), fit), 'fitboxing_adult');
  assert.equal(rule(kid([ADP], [], { adultOn: null }), fit), 'birth_date');
  assert.equal(rule(kid([ADP, FIT], [], { adultOn: null }), fit), '', 'their own Fitboxing plan opens it');
  assert.equal(rule(kid([STANDARD], [], { adultOn: '2000-01-01' }), fit), 'fitboxing_class', 'a Standard adult has no free Fitboxing');
});

test('a Fitboxing plan opens Fitboxing, has its own count, and no other class', () => {
  const box = (id: string, day: string) => visit(id, day, { pool: 'fitboxing' });
  assert.equal(rule(kid([FIT], [box('a', '2027-01-04'), box('b', '2027-01-05'), box('c', '2027-01-06')]), { kind: 'fitboxing' }), '');
  assert.equal(rule(kid([FIT_ONE], [box('a', '2027-01-04')]), { kind: 'fitboxing' }), 'week_limit');
  assert.equal(rule(kid([FIT])), 'fitboxing_plan');
  assert.equal(rule(kid([FIT]), { kind: 'everybody' }), '');
  assert.equal(rule(kid([STANDARD, FIT_ONE], [box('a', '2027-01-04'), TWO[0]])), '', 'Fitboxing does not use up a regular class');
  assert.equal(rule(kid([ADP, FIT_ONE], [box('a', '2027-01-04')], { adultOn: '2000-01-01' }), { kind: 'fitboxing' }), '', 'an ADP adult goes free past the small plan');
});

test('Mini-Tigers 1X is one a week, and Tiger Leaders have no limit but no ADP class', () => {
  assert.equal(rule(kid([MINI], [TWO[0]])), 'week_limit');
  assert.equal(rule(kid([TIGERS], TWO)), '');
  assert.equal(rule(kid([TIGERS]), { kind: 'adp' }), 'adp_class');
});

test('LEGACY, Competition Team, and Tiger Leaders classes open only for their own plan', () => {
  const opens = (plans: Plan[]) => (['adp', 'legacy', 'competition', 'tigers'] as const).filter(kind => !rule(kid(plans, TWO), { kind }));
  assert.deepEqual(opens([STANDARD]), []);
  assert.deepEqual(opens([ADP]), ['adp']);
  assert.deepEqual(opens([LEGACY]), ['adp', 'legacy']);
  assert.deepEqual(opens([TIGERS]), ['tigers']);
  assert.deepEqual(opens([STANDARD, TEAM]), ['competition']);
  assert.deepEqual(opens([LEGACY, TEAM]), ['adp', 'legacy', 'competition']);
  assert.deepEqual(opens([STANDARD, FEE]), []);
  assert.deepEqual(opens([]), ['adp']);
  assert.deepEqual(opens([UNSET]), ['adp', 'legacy', 'competition', 'tigers']);
  assert.equal(rule(kid([STANDARD, TEAM], TWO)), 'week_limit', 'the add-on changes nothing else');
  assert.equal(rule(kid([STANDARD, FEE], TWO)), 'week_limit');
  assert.equal(poolOf('competition', true), null, 'its own add-on pays for it');
});

test('after the last day the membership that ended last still says what the student has', () => {
  const row = (plan: Plan, endsOn: string | null, over = {}) => ({ endsOn, plans: [plan], changeOn: null, nextPlan: null, ...over });
  const says = (memberships: Student['memberships'], kind: ClassFacts['kind'] = 'regular') => rule(kid([], TWO, { memberships }), { kind });
  assert.equal(says([row(STANDARD, '2027-01-05')]), 'week_limit');
  assert.equal(says([row(ADP, '2026-06-30', { ended: true }), row(STANDARD, '2027-01-05', { ended: true })]), 'week_limit');
  assert.equal(says([row(STANDARD, '2026-06-30', { ended: true }), row(ADP, '2027-01-05', { ended: true })], 'adp'), '');
  assert.equal(says([row(STANDARD, null, { ended: true }), row(ADP, null)], 'adp'), '', 'a running one comes first');
  assert.equal(says([row(TEAM, null), row(STANDARD, '2027-01-05')]), 'week_limit', 'an add-on alone is not a membership');
  assert.equal(says([row(STANDARD, '2027-01-05', { ended: true }), row(STANDARD, null, { trial: true })]), '');
  assert.equal(says([row(TEAM, '2027-01-05'), row(STANDARD, null)], 'competition'), 'competition_class', 'the add-on ended');
  const never = { endsOn: '2027-01-05', plans: [STANDARD], changeOn: '2027-01-07', nextPlan: ADP, ended: true };
  assert.equal(says([never], 'adp'), 'adp_class', 'a change that was to come after the last day');
});

test('a plan or a class nobody has set yet limits nobody', () => {
  assert.equal(rule(kid([UNSET], TWO)), '');
  assert.equal(rule(kid([STANDARD, UNSET], TWO), { kind: 'adp' }), '');
  assert.equal(rule(kid([], TWO)), '', 'no membership');
  assert.equal(rule(kid([STANDARD], TWO), { kind: null, counts: false }), '');
});

test('a belt test and a first class are open when the week is full, and count for nothing', () => {
  assert.equal(rule(kid([STANDARD], TWO), { kind: 'everybody', counts: false }), '');
  assert.equal(rule(kid([STANDARD], TWO), { kind: 'everybody', counts: true }), 'week_limit');
  assert.equal(poolOf('everybody', false), null);
  assert.equal(poolOf(null, true), null);
  assert.equal(poolOf('adp', true), 'classes');
});

test('the week is Monday to Sunday', () => {
  assert.equal(mondayOf('2027-01-04'), '2027-01-04');
  assert.equal(mondayOf('2027-01-10'), '2027-01-04');
  assert.equal(mondayOf('2027-01-11'), '2027-01-11');
  assert.equal(mondayOf('2027-01-01'), '2026-12-28', 'over the new year');
  assert.equal(mondayOf('2027-03-14'), '2027-03-08', 'the Sunday the clocks change');
  assert.equal(addDays('2027-03-08', 7), '2027-03-15');
  assert.equal(rule(kid([STANDARD], TWO), { day: '2027-01-10' }), 'week_limit');
  assert.equal(rule(kid([STANDARD], TWO), { day: '2027-01-11' }), '');
  assert.equal(rule(kid([STANDARD], TWO), { day: '2027-01-03' }), '');
});

test('a class never counts against itself', () => {
  assert.equal(rule(kid([STANDARD], [TWO[0], visit('target', '2027-01-08')])), '');
  assert.equal(rule(kid([STANDARD], [TWO[0], visit(null, '2027-01-08')])), '', 'the GymDesk check-in of the same day');
});

test('a plan change counts from its day, and an ended plan is gone the day after', () => {
  const moving = kid([], TWO, { memberships: [{ endsOn: null, plans: [STANDARD], changeOn: '2027-01-08', nextPlan: ADP }] });
  assert.equal(rule(moving, { day: '2027-01-07' }), 'week_limit');
  assert.equal(rule(moving, { day: '2027-01-08', kind: 'adp' }), '');
  const ending = kid([], [], { memberships: [{ endsOn: '2027-01-07', plans: [ADP], changeOn: null, nextPlan: null }, { endsOn: null, plans: [STANDARD], changeOn: null, nextPlan: null }] });
  assert.equal(rule(ending, { day: '2027-01-07', kind: 'adp' }), '');
  assert.equal(rule(ending, { day: '2027-01-08', kind: 'adp' }), 'adp_class');
  assert.equal(plansOn(ending, '2027-01-08')!.length, 1);
});

test('the staff note counts by the clock, and an allowed class does not push a later one over', () => {
  const full = kid([STANDARD], [...TWO, visit('target', '2027-01-08')]);
  const place = placeInWeek(full, cls());
  assert.equal(place.nth, 3);
  assert.equal(staffWords(place, place.nth), 'Class 3 this week. The membership gives 2.');
  assert.equal(placeInWeek(full, cls({ id: 'b', day: '2027-01-06' })).rule, '');
  const allowed = kid([STANDARD], [visit('a', '2027-01-04'), visit('x', '2027-01-05', { allowed: 'pat@example.test: makeup' }), visit('target', '2027-01-08')]);
  assert.equal(placeInWeek(allowed, cls()).rule, '');
  assert.equal(placeInWeek(kid([ADP], TWO), cls()).nth, 0);
});

test('a family reads why, and what they can still do', () => {
  const now = new Date('2027-01-07T18:00:00Z');
  const full = kid([STANDARD], TWO);
  const verdict = decide(full, cls());
  assert.equal(familyWords(full, cls(), verdict, true, now), 'You have used both classes this week. You can book again from Monday, January 11.');
  assert.equal(familyWords(full, cls(), verdict, false, now), 'Ivy has used both classes this week. You can book again from Monday, January 11.');
  const ahead = kid([STANDARD], [visit('a', '2027-01-11'), visit('b', '2027-01-13')]);
  assert.equal(familyWords(ahead, cls({ day: '2027-01-15' }), decide(ahead, cls({ day: '2027-01-15' })), false, now),
    'Ivy has already booked both classes for the week of Monday, January 11. You can book again from Monday, January 18. Or cancel a class that week first, and then book this one.');
  const words = (student: Student, over: Partial<ClassFacts>) => familyWords(student, cls(over), decide(student, cls(over)), false, now);
  assert.match(words(kid([STANDARD]), { kind: 'adp' }), /^This class is for ADP and Legacy members\. Ivy can book a regular class\./);
  assert.match(words(kid([ADP], [], { adultOn: null }), { kind: 'fitboxing' }), /do not have Ivy’s birth date\. Ask the front desk to add it/);
  assert.match(words(kid([ADP]), { kind: 'fitboxing' }), /from age 18/);
  assert.match(words(kid([FIT]), {}), /for Fitboxing classes/);
  assert.match(words(kid([MINI], [TWO[0]]), {}), /has used the one class this week/);
  assert.match(words(kid([FIT_ONE], [visit('a', '2027-01-04', { pool: 'fitboxing' })]), { kind: 'fitboxing' }), /the one Fitboxing class this week/);
  const three = kid([{ ...STANDARD, perWeek: 3 }], [...TWO, visit('c', '2027-01-07')]);
  assert.match(words(three, {}), /used all 3 classes this week/);
});

test('the week a family sees', () => {
  assert.deepEqual(studentWeek(kid([STANDARD], [TWO[0]]), '2027-01-04', '2027-01-05'), { memberId: 'm1', from: '2027-01-04', to: '2027-01-10', limit: 2, used: 1, left: 1 });
  assert.equal(studentWeek(kid([STANDARD], [...TWO, visit('c', '2027-01-07')]), '2027-01-04', '2027-01-05').left, 0, 'never below zero');
  assert.equal(studentWeek(kid([ADP], TWO), '2027-01-04', '2027-01-05').left, null);
  assert.equal(studentWeek(kid([UNSET], TWO), '2027-01-04', '2027-01-05').limit, null);
  assert.equal(studentWeek(kid([FIT_ONE], [visit('a', '2027-01-04', { pool: 'fitboxing' })]), '2027-01-04', '2027-01-05').left, 0);
});

test('a staff reason is short, and never holds a card number', () => {
  assert.equal(cleanAccessReason('  make   up '), 'make up');
  assert.equal(cleanAccessReason('ok'), null);
  assert.equal(cleanAccessReason('x'.repeat(201)), null);
  assert.equal(cleanAccessReason(undefined), null);
  assert.equal(cleanAccessReason('card ' + ['4111', '1111', '1111', '1111'].join(' ')), null);
});
