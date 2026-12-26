/** Words, dates, and comparing names. No database. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refuseCards } from '../src/gn-access.ts';
import { ageOn, clockWords, mayBe, nameWords, plusDays, sameName, saysSomething, signUpWords } from '../src/gn-words.ts';

test('spots left, full, and more signed up than fit', () => {
  const say = (taken: number, spots: number, state = {}) => { const { signUp, words } = signUpWords(taken, spots, state); return `${signUp}: ${words}`; };
  assert.equal(say(43, 40), 'closed: 43 kids are signed up. Nobody is removed. Sign-up is closed.');
  assert.equal(say(1, 0), 'closed: 1 kid is signed up. Nobody is removed. Sign-up is closed.');
  assert.equal(say(40, 40), 'full: Full. Sign-up is closed.');
  assert.equal(say(0, 0), 'full: Full. Sign-up is closed.');
  assert.equal(say(31, 40), 'open: 9 spots left.');
  assert.equal(say(39, 40), 'open: 1 spot left.');
  assert.equal(say(43, 40, { canceled: true, over: true }), 'closed: This date was canceled.');
  assert.equal(say(3, 40, { over: true }), 'closed: This is over.');
});

test('the same name, written another way', () => {
  for (const [a, b] of [['Pat Sample', ' pat   SAMPLE '], ['Sample, Pat', 'Pat Sample'], ['José O’Test', 'Jose OTest'], ['Pat Sample Jr.', 'Pat Sample'], ['Mr. Pat Sample', 'Pat Sample']]) assert.ok(sameName(a, b), `${a} = ${b}`);
  for (const [a, b] of [['Pat Sample', 'Casey Sample'], ['', ''], ['Pat', 'Pat Sample']]) assert.ok(!sameName(a, b), `${a} <> ${b}`);
  assert.deepEqual(nameWords('Zoë Sample-Test III'), ['zoe', 'sample', 'test']);
});

test('somebody who may be on the "may not" list is stopped, and somebody else is not', () => {
  for (const name of ['Pat Sample', 'PAT SAMPLE', 'Patrick Sample', 'Patricia Sample', 'Pat J. Sample', 'Pat Sample-Test', 'Sample Pat', 'Sample, Pat', 'P Sample', 'Pat']) assert.ok(mayBe(name, 'Pat Sample'), name);
  for (const name of ['Jordan Sample', 'Pat Example', 'Casey Test', '']) assert.ok(!mayBe(name, 'Pat Sample'), name);
  assert.ok(mayBe('Pat Example', 'Pat'), 'only a first name is known');
  assert.ok(mayBe('Pat Lee Sample', 'Patrick Lee'), 'a second last name');
});

test('"none" on a student page says nothing, and an allergy does', () => {
  for (const text of ['', ' ', 'none', 'None.', 'NO', 'n/a', 'NA', 'nka', '-', null, undefined]) assert.ok(!saysSomething(text), String(text));
  for (const text of ['Peanuts', 'No nuts', 'none known, but asthma']) assert.ok(saysSomething(text), text);
});

test('a card number is found in a note, and two phone numbers are not one', () => {
  for (const body of [{ note: 'card 4111111111111111 ok' }, { new: { parentPhone: '4111 1111 1111 1111' } }, { pickup: [{ name: '4111-1111-1111-1111' }] }]) assert.throws(() => refuseCards(body), /Card numbers/);
  refuseCards({ note: 'Call 608-555-0101 608-555-0102', phone: '(608) 555-0101', cents: 7000, key: 'press-000001' });
});

test('age on the birthday, and the clock in Wisconsin on both sides of a clock change', () => {
  assert.deepEqual([ageOn('2019-05-02', '2027-05-01'), ageOn('2019-05-02', '2027-05-02'), ageOn('2030-01-01', '2027-01-01'), ageOn(null, '2027-01-01')], [7, 8, null, null]);
  assert.deepEqual([plusDays('2027-03-13', 1), plusDays('2027-03-14', 1), plusDays('2027-11-07', 1)], ['2027-03-14', '2027-03-15', '2027-11-08']);
  assert.equal(clockWords(new Date('2027-03-14T21:10:00Z'), new Date('2027-03-14T23:00:00Z')), '4:10 PM');
  assert.equal(clockWords(new Date('2027-03-13T22:10:00Z'), new Date('2027-03-14T23:00:00Z')), '4:10 PM on Mar 13');
  assert.equal(clockWords(new Date('2027-11-07T22:10:00Z'), new Date('2027-11-08T05:59:00Z')), '4:10 PM');
});
