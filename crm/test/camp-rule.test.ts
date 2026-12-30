/** What a family gets back when a child is taken off a camp, a no-school day, or a night. One function answers it, so these are the answers of every page. No database. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../src/gn-sessions.ts'; // first: the party files behind it load each other in this order
import { chicagoInstant } from '../src/dates.ts';
import { checkAges } from '../src/gn-book.ts';
import { agesOf, agesWords, DISPLAY_MIN_AGE, inTime, MAX_AGE, MIN_AGE, owedBack, publicAgesOf, refundRules, refundText, refundWords, startsAt, type PaidFor, type RuleDate } from '../src/gn-prices.ts';

const on = (kind: RuleDate['kind'], date: string, start: string | null = '18:00', status: RuleDate['status'] = 'on'): RuleDate => ({ kind, from: date, days: [{ on: date, start, end: null }], status });
const card = (cents = 3602, over: Partial<PaidFor> = {}): PaidFor => ({ how: 'card', cents, wentBackCents: 0, usedMove: false, ...over });
const at = (date: string, time: string) => chicagoInstant(date, time);
const said = (date: RuleDate, now: Date, paid = card(), give?: 'rule' | 'all' | 'credit') => { const back = owedBack(date, now, 14, paid, give); return [back.cents, back.credit]; };

for (const kind of ['no_school_day', 'parent_night_out'] as const) {
  test(`${kind}: 24 hours before the start is everything back, one minute later is a free credit, and after the start it is nothing`, () => {
    const date = on(kind, '2027-04-10');
    assert.deepEqual(said(date, at('2027-04-01', '12:00')), [3602, false]);
    assert.deepEqual(said(date, at('2027-04-09', '18:00')), [3602, false], 'exactly 24 hours still counts');
    assert.deepEqual(said(date, at('2027-04-09', '18:01')), [0, true]);
    assert.deepEqual(said(date, at('2027-04-10', '17:59')), [0, true]);
    assert.deepEqual(said(date, at('2027-04-10', '18:00')), [0, false]);
    assert.deepEqual(said(date, at('2027-04-12', '09:00')), [0, false]);
    // A manager can give it anyway.
    assert.deepEqual(said(date, at('2027-04-12', '09:00'), card(), 'all'), [3602, false]);
    assert.deepEqual(said(date, at('2027-04-12', '09:00'), card(), 'credit'), [0, true]);
  });
}

test('the clock changes: 24 hours are 24 hours, not the same time on the day before', () => {
  // On Mar 14, 2027 the clock goes from 2:00 to 3:00. On Nov 7 it goes back.
  const spring = on('parent_night_out', '2027-03-14'), fall = on('no_school_day', '2027-11-07', '08:00');
  assert.equal(startsAt(spring).toISOString(), '2027-03-14T23:00:00.000Z');
  assert.deepEqual([said(spring, at('2027-03-13', '17:00')), said(spring, at('2027-03-13', '17:01'))], [[3602, false], [0, true]]);
  assert.equal(startsAt(fall).toISOString(), '2027-11-07T14:00:00.000Z');
  assert.deepEqual([said(fall, at('2027-11-06', '09:00')), said(fall, at('2027-11-06', '09:01'))], [[3602, false], [0, true]]);
});

test('no start time yet: it counts from the start of that day, and staff read that', () => {
  const night = on('parent_night_out', '2027-04-10', null);
  assert.deepEqual([said(night, at('2027-04-09', '00:00')), said(night, at('2027-04-09', '00:01')), said(night, at('2027-04-10', '00:00'))], [[3602, false], [0, true], [0, false]]);
  assert.match(owedBack(night, at('2027-04-09', '10:00'), 14, card()).words, /No start time is set, so it counts from the start of that day\./);
  assert.doesNotMatch(owedBack(on('parent_night_out', '2027-04-10'), at('2027-04-09', '10:00'), 14, card()).words, /No start time/);
});

test('Summer Camp keeps its 14 days, also after a late move, and has no credits', () => {
  const week = on('summer_week', '2027-06-14', '07:45');
  assert.deepEqual([said(week, at('2027-05-31', '23:59')), said(week, at('2027-06-01', '00:01'))], [[3602, false], [0, false]]);
  assert.deepEqual(said(week, at('2027-05-01', '10:00'), card(3602, { usedMove: true })), [0, false]);
  assert.match(owedBack(week, at('2027-06-10', '10:00'), 14, card()).words, /less than 14 days, so there is no refund\. The family can move to another date\./);
  // The old rule about a late move is for summer weeks only.
  assert.deepEqual(said(on('parent_night_out', '2027-04-10'), at('2027-04-01', '10:00'), card(3602, { usedMove: true })), [3602, false]);
});

test('we canceled: everything back, at any time, or the credit that paid for it', () => {
  for (const kind of ['summer_week', 'no_school_day', 'parent_night_out'] as const) {
    const date = on(kind, '2027-04-10', '18:00', 'canceled');
    assert.deepEqual([said(date, at('2027-04-10', '17:00')), said(date, at('2027-04-11', '17:00'))], [[3602, false], [3602, false]]);
    assert.equal(inTime(date, at('2027-04-11', '17:00'), 14), true);
  }
  assert.deepEqual(said(on('parent_night_out', '2027-04-10', '18:00', 'canceled'), at('2027-04-10', '17:00'), { how: 'credit', cents: 0, wentBackCents: 0, usedMove: false }), [0, true]);
});

test('a spot that a credit paid for: the credit comes back in time, and is used up when it is late. No money ever', () => {
  const night = on('parent_night_out', '2027-04-10'), credit: PaidFor = { how: 'credit', cents: 0, wentBackCents: 0, usedMove: false };
  assert.deepEqual([said(night, at('2027-04-09', '18:00'), credit), said(night, at('2027-04-09', '18:01'), credit), said(night, at('2027-04-09', '18:01'), credit, 'all')], [[0, true], [0, false], [0, true]]);
});

test('what went back already is not owed again, and what the bank took back gives no credit', () => {
  const night = on('parent_night_out', '2027-04-10');
  assert.deepEqual(said(night, at('2027-04-01', '10:00'), card(3602, { wentBackCents: 1000 })), [2602, false]);
  assert.deepEqual(said(night, at('2027-04-10', '10:00'), card(3602, { wentBackCents: 3602, ended: true })), [0, false]);
  assert.deepEqual(said(night, at('2027-04-10', '10:00'), { how: 'elsewhere', cents: 0, wentBackCents: 0, usedMove: false }), [0, true], 'paid in GymDesk: a credit too');
});

test('the words before paying: one line for each different rule', () => {
  assert.deepEqual(MIN_AGE, { summer_week: 6, no_school_day: 7, parent_night_out: 7, movement_academy: 4 });
  assert.deepEqual(DISPLAY_MIN_AGE, { summer_week: 7, no_school_day: 7, parent_night_out: 7, movement_academy: 4 });
  assert.equal(MAX_AGE, 17);
  const rules = refundRules(['summer_week', 'no_school_day', 'parent_night_out'], 14);
  assert.deepEqual(rules.map(rule => [rule.name, rule.kinds]), [['Summer Camp', ['summer_week']], ['No School Day Camp and Parent Night Out', ['no_school_day', 'parent_night_out']]]);
  assert.match(rules[0].words, /14 or more days before the first day and you get everything back/);
  assert.match(rules[1].words, /24 hours or more before the start time and you get everything back.*one free credit for a future date of the same program/);
  assert.equal(refundText(['parent_night_out'], 14), refundWords('parent_night_out', 14));
  assert.match(refundText(['summer_week', 'parent_night_out'], 14), /^Summer Camp: .* Parent Night Out: /);
});

test('Summer Camp books from age 6, a no-school day and a night stay at 7, and After School keeps 4 to 17', async () => {
  const child = (birthDate: string) => [{ ref: 'a', first: 'Riley', last: 'Sample', birthDate, age: null, sessionIds: ['w1'], afterSchool: false, care: null, kidId: null, memberId: null, special: null }];
  const date = (kind: 'summer_week' | 'no_school_day' | 'parent_night_out') => [{ id: 'w1', locationId: 'goninjaW', kind, name: 'Week 1', status: 'on', days: [{ on: '2027-06-14', start: '07:45', end: '16:30' }], from: '2027-06-14', to: '2027-06-14', minAge: null, maxAge: null }];
  assert.deepEqual(agesOf({ kind: 'summer_week', minAge: null, maxAge: null }), { min: 6, max: null });
  assert.equal(agesWords(agesOf({ kind: 'summer_week', minAge: null, maxAge: null })), 'ages 6 and up');
  assert.deepEqual(publicAgesOf({ kind: 'summer_week', minAge: null, maxAge: null }), { min: 7, max: null });
  assert.equal(agesWords(publicAgesOf({ kind: 'summer_week', minAge: null, maxAge: null })), 'ages 7 and up');
  assert.doesNotThrow(() => checkAges(child('2021-06-14') as never, date('summer_week') as never), '6 on the first day');
  assert.doesNotThrow(() => checkAges(child('2020-06-14') as never, date('summer_week') as never), '7 on the first day');
  assert.throws(() => checkAges(child('2022-06-14') as never, date('summer_week') as never), (err: any) => err.code === 'bad_age' && /Summer Camp is for ages 7 and up\. Riley is 5 on that day\./.test(err.message) && !/\b6\b/.test(err.message));
  for (const kind of ['no_school_day', 'parent_night_out'] as const) {
    assert.deepEqual(agesOf({ kind, minAge: null, maxAge: null }), { min: 7, max: null });
    assert.deepEqual(publicAgesOf({ kind, minAge: null, maxAge: null }), { min: 7, max: null });
    assert.throws(() => checkAges(child('2021-06-14') as never, date(kind) as never), (err: any) => err.code === 'bad_age' && /is for ages 7 and up\. Riley is 6 on that day\./.test(err.message));
    assert.doesNotThrow(() => checkAges(child('2020-06-14') as never, date(kind) as never));
  }
  const { readFileSync } = await import('node:fs');
  for (const file of ['../src/after-school-public.ts', '../src/after-school-spots.ts']) {
    assert.match(readFileSync(new URL(file, import.meta.url), 'utf8'), /age < 4 \|\| age > 17/, file);
  }
});
