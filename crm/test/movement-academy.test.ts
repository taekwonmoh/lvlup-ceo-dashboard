/** Movement Academy, the weekly Go Ninja classes: the words, the ages, the price and the refund rule. No database. Invented people only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../src/gn-sessions.ts'; // first: the party files behind it load each other in this order
import { chicagoInstant, chicagoToday } from '../src/dates.ts';
import { bookedWords } from '../src/gn-book-email.ts';
import { checkAges } from '../src/gn-book.ts';
import {
  agesOf, agesWords, CLASS_REFUND_HOURS, DISPLAY_MIN_AGE, hasCredits, inTime, MIN_AGE, onWebsite, owedBack, priceOf, publicAgesOf, stillBooks, refundRules, refundWords, goodToKnow, type PaidFor, type PriceBook, type RuleDate,
} from '../src/gn-prices.ts';
import { classCount, isKind, isWeekly, KIND_NAMES, KINDS, plusDays, weekdayWords, whenWords } from '../src/gn-words.ts';

const weeks = (first: string, n: number, start: string | null = '18:00', end: string | null = '18:30') => Array.from({ length: n }, (_, i) => ({ on: plusDays(first, i * 7), start, end }));
const klass = (first = '2027-01-11', n = 8, over: Record<string, unknown> = {}) => {
  const days = weeks(first, n);
  return { id: 'c1', locationId: 'goninjaW' as const, kind: 'movement_academy' as const, name: 'Ages 5 to 6, Mondays', status: 'on' as const, days, from: days[0].on, to: days.at(-1)!.on, ownPriceCents: 13900, ownAfterSchoolCents: null, minAge: 5, maxAge: 6, ...over };
};
const card = (cents = 14303, over: Partial<PaidFor> = {}): PaidFor => ({ how: 'card', cents, wentBackCents: 0, usedMove: false, ...over });
const at = (date: string, time: string) => chicagoInstant(date, time);
const said = (date: RuleDate, now: Date, paid = card(), give?: 'rule' | 'all' | 'credit') => { const back = owedBack(date, now, 14, paid, give); return [back.cents, back.credit]; };

test('it is one more program of the camp engine, and the only one that meets weekly', () => {
  assert.deepEqual([...KINDS], ['summer_week', 'no_school_day', 'parent_night_out', 'movement_academy']);
  assert.ok(isKind('movement_academy'));
  assert.equal(KIND_NAMES.movement_academy, 'Movement Academy');
  assert.deepEqual(KINDS.filter(isWeekly), ['movement_academy']);
});

test('a class says its weekday, its first and last day, and how often it meets, never eight weeks in a row', () => {
  const one = klass();
  assert.equal(whenWords(one), 'Mondays, Jan 11 to Mar 1, 2027 (8 classes)');
  assert.equal(whenWords(klass('2027-01-14')), 'Thursdays, Jan 14 to Mar 4, 2027 (8 classes)');
  assert.equal(whenWords(klass('2027-01-21', 7)), 'Thursdays, Jan 21 to Mar 4, 2027 (7 classes)');
  assert.equal(whenWords(klass('2026-12-07', 8)), 'Mondays, Dec 7, 2026 to Jan 25, 2027 (8 classes)');
  // Days that are not all one weekday still say how many classes.
  const mixed = { ...one, days: [...one.days.slice(0, 7), { on: '2027-03-02', start: '18:00', end: '18:30' }], to: '2027-03-02' };
  assert.equal(whenWords(mixed), 'Jan 11 to Mar 2, 2027 (8 classes)');
  assert.equal(weekdayWords(mixed.days), null);
  assert.deepEqual([classCount(1), classCount(8)], ['1 class', '8 classes']);
  // A camp week reads as before, with or without its days.
  assert.equal(whenWords({ kind: 'summer_week', from: '2027-06-14', to: '2027-06-18', days: weeks('2027-06-14', 1) }), 'Jun 14 to Jun 18, 2027');
  assert.equal(whenWords({ from: '2027-06-14', to: '2027-06-18' }), 'Jun 14 to Jun 18, 2027');
});

test('each class has its own ages, and a 4-year-old fits a class for ages 4 to 5', () => {
  assert.equal(MIN_AGE.movement_academy, 4);
  assert.equal(DISPLAY_MIN_AGE.movement_academy, 4);
  assert.deepEqual(agesOf(klass()), { min: 5, max: 6 });
  assert.deepEqual(agesOf(klass('2027-01-11', 8, { minAge: null, maxAge: null })), { min: 4, max: null }, 'a class with no ages yet takes the age of the program');
  assert.deepEqual(agesOf({ kind: 'summer_week', minAge: null, maxAge: null }), { min: 6, max: null });
  assert.deepEqual(publicAgesOf({ kind: 'summer_week', minAge: null, maxAge: null }), { min: 7, max: null });
  assert.deepEqual(agesOf({ kind: 'no_school_day', minAge: null, maxAge: null }), { min: 7, max: null });
  assert.deepEqual([agesWords({ min: 5, max: 6 }), agesWords({ min: 6, max: null }), agesWords({ min: 5, max: 5 })], ['ages 5 to 6', 'ages 6 and up', 'age 5']);
  const child = (birthDate: string) => [{ ref: 'a', first: 'Riley', last: 'Sample', birthDate, age: null, sessionIds: ['c1'], afterSchool: false, care: null, kidId: null, memberId: null, special: null }];
  const little = klass('2027-01-11', 8, { minAge: 4, maxAge: 5, name: 'Ages 4 to 5, Mondays' });
  assert.doesNotThrow(() => checkAges(child('2022-06-01'), [little] as never), 'age 4 on the first class');
  assert.doesNotThrow(() => checkAges(child('2021-01-12'), [little] as never), 'still 5 on the first class, 6 the day after');
  assert.throws(() => checkAges(child('2021-01-11'), [little] as never), (err: any) => err.code === 'bad_age' && /Ages 4 to 5, Mondays is for ages 4 to 5\. Riley is 6 on the day of the first class\./.test(err.message));
  assert.throws(() => checkAges(child('2023-06-01'), [little] as never), (err: any) => err.code === 'bad_age' && /Riley is 3 on/.test(err.message));
  // Summer Camp books from age 6, with no oldest age. Families are told 7 and up. A no-school day stays at 7.
  const camp = { ...klass('2027-06-14', 1), kind: 'summer_week' as const, name: 'Week 1', minAge: null, maxAge: null };
  assert.doesNotThrow(() => checkAges(child('2021-01-11'), [camp] as never), 'age 6 on the first day');
  assert.throws(() => checkAges(child('2022-01-11'), [camp] as never), (err: any) => err.code === 'bad_age' && /Summer Camp is for ages 7 and up\. Riley is 5 on that day\./.test(err.message) && !/\b6\b/.test(err.message));
  assert.doesNotThrow(() => checkAges(child('2012-01-11'), [camp] as never));
  const dayOff = { ...camp, kind: 'no_school_day' as const, name: 'Day off' };
  assert.throws(() => checkAges(child('2021-01-11'), [dayOff] as never), (err: any) => err.code === 'bad_age' && /No School Day Camp is for ages 7 and up\. Riley is 6 on that day\./.test(err.message));
});

test('the price is the class’s own: no early price, no After School price, and the same for a brother or sister', () => {
  const book: PriceBook = { usual: () => [], steps: () => [{ until: '2099-01-01', percentOff: 10 }] };
  const one = klass();
  const full = { listCents: 13900, cents: 13900, kind: 'full', percentOff: null, words: null, reason: null };
  assert.deepEqual(priceOf(book, one, '2026-12-29', { inAfterSchool: false }), full);
  assert.deepEqual(priceOf(book, { ...one, ownAfterSchoolCents: 5000 }, '2026-12-29', { inAfterSchool: true }), full);
  assert.equal(priceOf(book, { ...one, ownPriceCents: null }, '2026-12-29', { inAfterSchool: false }), null, 'no price is never guessed');
  // The desk can still type a special price.
  assert.equal(priceOf(book, one, '2026-12-29', { inAfterSchool: false, special: { percentOff: 50, cents: null, reason: 'Coach’s child' } })!.cents, 6950);
});

test('everything back until 24 hours before the first class, then nothing and never a credit', () => {
  const one = klass();
  assert.equal(CLASS_REFUND_HOURS, 24);
  assert.equal(hasCredits('movement_academy'), false);
  assert.deepEqual([hasCredits('summer_week'), hasCredits('no_school_day'), hasCredits('parent_night_out')], [false, true, true]);
  assert.deepEqual(said(one, at('2027-01-02', '12:00')), [14303, false]);
  assert.deepEqual(said(one, at('2027-01-10', '18:00')), [14303, false], 'exactly 24 hours still counts');
  assert.deepEqual(said(one, at('2027-01-10', '18:01')), [0, false]);
  assert.deepEqual(said(one, at('2027-01-11', '17:59')), [0, false]);
  assert.deepEqual(said(one, at('2027-01-11', '18:00')), [0, false]);
  assert.deepEqual(said(one, at('2027-02-01', '09:00')), [0, false], 'in the middle of the term');
  assert.match(owedBack(one, at('2027-01-10', '18:01'), 14, card()).words, /less than 24 hours, so there is no refund and no credit/);
  // The hours count from the first class, not from the next one.
  assert.deepEqual([inTime(one, at('2027-01-10', '17:00'), 14), inTime(one, at('2027-01-20', '09:00'), 14)], [true, false]);
  // We canceled the class: everything back, at any time.
  const canceled = { ...one, status: 'canceled' as const };
  assert.deepEqual([said(canceled, at('2027-01-11', '17:00')), said(canceled, at('2027-02-20', '17:00'))], [[14303, false], [14303, false]]);
  // An owner or a manager can give everything back anyway.
  assert.deepEqual(said(one, at('2027-02-01', '09:00'), card(), 'all'), [14303, false]);
  // Paid in GymDesk: the CRM gives nothing back, early or late.
  assert.deepEqual(said(one, at('2027-01-02', '12:00'), { how: 'elsewhere', cents: 0, wentBackCents: 0, usedMove: false }), [0, false]);
  // A child who moved to this class too late has no refund here either.
  assert.deepEqual(said(one, at('2027-01-02', '12:00'), card(14303, { usedMove: true })), [0, false]);
});

test('what families read: the rule, what to bring, and an email that says "the first class"', () => {
  assert.equal(refundWords('movement_academy', 14), 'Cancel 24 hours or more before the first class and you get everything back. After that there is no refund and no credit. If we cancel the class, you get everything back.');
  assert.deepEqual(refundRules(['summer_week', 'movement_academy'], 14).map(rule => rule.name), ['Summer Camp', 'Movement Academy']);
  assert.deepEqual(refundRules([...KINDS], 14).map(rule => rule.kinds), [['summer_week'], ['no_school_day', 'parent_night_out'], ['movement_academy']]);
  assert.ok(goodToKnow('movement_academy').some(line => /once a week/.test(line)));
  const one = klass();
  const { subject, text } = bookedWords({
    locationId: 'goninjaW', buyerName: 'Jordan Sample', totalCents: 14303, wentBackCents: 0, paidWith: 'Visa ending in 1111', invoiceNumber: 'cmp-example', link: 'https://example.test/family#code', refundDays: 14, withoutSpot: [],
    children: [{ first: 'Riley', waiver: 'needed', dates: [{ kind: one.kind, name: one.name, when: whenWords(one), from: one.from, to: one.to, start: '18:00', end: '18:30' }] }],
  });
  assert.equal(subject, 'Riley is signed up for Ages 5 to 6, Mondays');
  assert.match(text, /- Ages 5 to 6, Mondays: Mondays, Jan 11 to Mar 1, 2027 \(8 classes\), 6:00 PM to 6:30 PM \(Movement Academy\)/);
  assert.match(text, /The first class is Monday, January 11 at 6:00 PM\./);
  assert.match(text, /Before the first class, please sign the waiver for Riley/);
  assert.match(text, /Cancel 24 hours or more before the first class and you get everything back\. After that there is no refund and no credit\./);
  assert.ok(!/free credit|first day|sibling|LVLUP/i.test(text), text);
  // A camp in the same payment keeps "day" for the waiver, and each program gets its own rule.
  const both = bookedWords({
    locationId: 'goninjaW', buyerName: 'Jordan Sample', totalCents: 45000, wentBackCents: 0, paidWith: 'card', invoiceNumber: 'cmp-example', link: 'https://example.test/family#code', refundDays: 14, withoutSpot: [],
    children: [{ first: 'Riley', waiver: 'at_desk', dates: [{ kind: one.kind, name: one.name, when: whenWords(one), from: one.from, to: one.to, start: '18:00', end: '18:30' }, { kind: 'summer_week', name: 'Summer Camp Week 1', when: 'Jun 14 to Jun 18, 2027', from: '2027-06-14', to: '2027-06-18', start: '07:45', end: '16:30' }] }],
  });
  assert.match(both.text, /at the front desk on the first day\./);
  assert.match(text, /ask to move to another class\./);
  assert.match(both.text, /ask to move to another date\./);
  assert.match(both.text, /Summer Camp: Take your child off 14 or more days/);
  assert.match(both.text, /Movement Academy: Cancel 24 hours or more before the first class/);
});

test('online booking closes when the first class starts, on the clock in Wisconsin, and a camp or a night still closes the day before', () => {
  const books = (date: { kind: string; from: string; days: Array<{ on: string; start: string | null; end: string | null }> }, now: Date) => stillBooks(date as never, chicagoToday(now), now);
  const monday = klass('2027-01-11');
  assert.deepEqual(['2027-01-10 23:59', '2027-01-11 00:01', '2027-01-11 17:59', '2027-01-11 18:00', '2027-01-11 18:01', '2027-01-12 09:00'].map(when => books(monday, at(when.slice(0, 10), when.slice(11)))), [true, true, true, false, false, false]);
  // The clock is the one in Wisconsin: 5:59 PM there is 23:59 UTC, the last minute of that day in London.
  assert.equal(books(monday, new Date('2027-01-11T23:59:00Z')), true);
  assert.equal(books(monday, new Date('2027-01-12T00:00:00Z')), false);
  // In summer the clock there is one hour nearer to UTC.
  const june = klass('2027-06-14');
  assert.deepEqual([books(june, new Date('2027-06-14T22:59:00Z')), books(june, new Date('2027-06-14T23:00:00Z'))], [true, false]);
  // No start time: it counts from the start of that day, as the refund rule does.
  const noTime = { ...klass('2027-01-11'), days: weeks('2027-01-11', 8, null, null) };
  assert.deepEqual([books(noTime, at('2027-01-10', '23:59')), books(noTime, at('2027-01-11', '00:00'))], [true, false]);
  // The other programs keep their rule: the day before is the last day, whatever the start time.
  for (const kind of ['summer_week', 'no_school_day', 'parent_night_out']) {
    const date = { ...klass('2027-01-11', 1), kind };
    assert.deepEqual([books(date, at('2027-01-10', '23:59')), books(date, at('2027-01-11', '00:01')), books(date, at('2027-01-11', '17:00'))], [true, false, false], kind);
  }
  // A class that is closed for the website, or canceled, is never there.
  const now = at('2027-01-11', '12:00'), today = chicagoToday(now), whole = { ...monday, spots: 10, taken: 0, checking: 0, bookOpen: true };
  assert.deepEqual([onWebsite(whole, today, now), onWebsite({ ...whole, bookOpen: false }, today, now), onWebsite({ ...whole, status: 'canceled' }, today, now)], [true, false, false]);
});
