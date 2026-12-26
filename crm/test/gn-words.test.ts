/** Words, dates, and comparing names. No database. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refuseCards } from '../src/gn-access.ts';
import { ageOn, clockWords, closeTo, fullNameKind, isFullName, mayBe, maybeOneName, nameWords, phoneWords, plusDays, sameName, saysSomething, signUpWords } from '../src/gn-words.ts';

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

test('how close a name is: the same stops, close and the same last name ask for an ID', () => {
  for (const [person, near] of [['Pat Sample', 'same'], ['Pat J. Sample', 'same'], ['Sample, Pat', 'same'], ['Patrick Sample', 'close'], ['Pat', 'close'], ['Robert Sample', 'family'], ['Robert Sample-Test', 'family'], ['Pat Example', null], ['Casey Test', null], ['', null]] as const) assert.equal(closeTo(person, 'Pat Sample'), near, person);
  assert.equal(closeTo('Pat Example', 'Pat'), 'close');
  assert.equal(closeTo('Bill Sample', 'William Sample'), 'family');
});

test('"none" on a student page says nothing, and an allergy does', () => {
  for (const text of ['', ' ', 'none', 'None.', 'NO', 'n/a', 'NA', 'nka', '-', null, undefined]) assert.ok(!saysSomething(text), String(text));
  for (const text of ['Peanuts', 'No nuts', 'none known, but asthma']) assert.ok(saysSomething(text), text);
});

test('a phone number is shown the way people read it', () => {
  for (const typed of ['+15550100101', '5550100101', '1 555 010 0101', '555.010.0101', '(555) 010-0101']) assert.equal(phoneWords(typed), '(555) 010-0101');
  for (const typed of ['010-0101', '555-010-0101 ext 4', '+44 20 7946 0101', '']) assert.equal(phoneWords(typed), typed);
});

/** The test card of every payment company, in parts so no long number stands in a file. */
const CARD = ['4111', '1111', '1111', '1111'];

test('an id or the key of a press is never taken for a card number', () => {
  // Each holds a run of digits that passes the check digit of a card number.
  for (const body of [{ memberId: '41111111-1111-4111-8111-1a2b3c4d5e6f' }, { key: `ab${CARD.join('')}cdef0123456789abcd` }]) assert.doesNotThrow(() => refuseCards(body));
  assert.throws(() => refuseCards({ key: CARD.join('') }), /Card numbers/);
});

test('a card number is found in a note, and two phone numbers are not one', () => {
  for (const body of [{ note: `card ${CARD.join('')} ok` }, { new: { parentPhone: CARD.join(' ') } }, { pickup: [{ name: CARD.join('-') }] }]) assert.throws(() => refuseCards(body), /Card numbers/);
  refuseCards({ note: 'Call 608-555-0101 608-555-0102', phone: '(608) 555-0101', cents: 7000, key: 'press-000001' });
});

test('age on the birthday, and the clock in Wisconsin on both sides of a clock change', () => {
  assert.deepEqual([ageOn('2019-05-02', '2027-05-01'), ageOn('2019-05-02', '2027-05-02'), ageOn('2030-01-01', '2027-01-01'), ageOn(null, '2027-01-01')], [7, 8, null, null]);
  assert.deepEqual([plusDays('2027-03-13', 1), plusDays('2027-03-14', 1), plusDays('2027-11-07', 1)], ['2027-03-14', '2027-03-15', '2027-11-08']);
  assert.equal(clockWords(new Date('2027-03-14T21:10:00Z'), new Date('2027-03-14T23:00:00Z')), '4:10 PM');
  assert.equal(clockWords(new Date('2027-03-13T22:10:00Z'), new Date('2027-03-14T23:00:00Z')), '4:10 PM on Mar 13');
  assert.equal(clockWords(new Date('2027-11-07T22:10:00Z'), new Date('2027-11-08T05:59:00Z')), '4:10 PM');
});

test('names with a space, an accent, or a letter of another language are one name', () => {
  for (const [a, b] of [['Pat O Brien', 'Pat O’Brien'], ['Jo Van Dyke', 'Jo Vandyke'], ['Al Mac Donald', 'Al MacDonald'], ['Ana De La Cruz', 'Ana DelaCruz'], ['Kai Sørensen', 'Kai Sorensen'], ['Łucja Test', 'Lucja Test'], ['Zoë Sample-Test', 'Zoe Sample Test']]) {
    assert.equal(sameName(a, b), true, a);
    assert.equal(closeTo(a, b), 'same', a);
  }
  assert.deepEqual([closeTo('Patrick O Brien', 'Pat OBrien'), closeTo('Kim O Brien', 'Pat O’Brien'), closeTo('Pat J O Brien', 'Pat O’Brien'), closeTo('Ana Cruz', 'Ana De La Cruz'), closeTo('Pat Example', 'Pat Sample')], ['close', 'family', 'same', 'same', null]);
  assert.deepEqual([maybeOneName('Avery Rose Sample', 'Avery Sample'), maybeOneName('Avery', 'Avery Sample'), maybeOneName('Avery Rose', 'Avery Sample'), maybeOneName('', '')], [true, false, false, false]);
});

test('"No known allergies" says nothing is on file, and "No nuts" is an allergy', () => {
  for (const none of ['No known allergies', 'No allergies.', 'None known', 'NKDA', 'nka', 'No known drug allergies', 'No food or drug allergies', 'N/A', 'none', '-', ' ']) assert.equal(saysSomething(none), false, none);
  for (const some of ['No nuts', 'No dairy', 'None known, but asthma', 'No known allergies, asthma', 'Peanuts', 'No food after 5']) assert.equal(saysSomething(some), true, some);
});

test('only a first and a last name can stop somebody at the door', () => {
  for (const good of ['Pat Sample', 'Uncle Bob Sample', 'Pat O’Brien', 'Maxine Friend', 'Heung Son']) assert.equal(isFullName(good), true, good);
  for (const bad of ['Dad', 'Avery’s dad', 'Avery Sample\'s dad', 'Uncle Bob', 'his ex wife', 'Grandpa Sample', 'Pat', '']) assert.equal(isFullName(bad), false, bad);
});

test('one letter for a last name, or words about somebody, stop nobody, and are not taken', () => {
  for (const bad of ['Pat E.', 'Pat E', 'Father of Avery', 'Non custodial parent', 'Non-custodial parent', 'Anyone else', 'Anybody but mom', 'The other parent', 'Biological father', 'Parent of Avery Sample', 'Sample family', 'Stepdad', 'Avery grandpa', 'His parents']) assert.equal(isFullName(bad), false, bad);
  for (const good of ['Pat J Sample', 'Pat J. Sample', 'P Example', 'My Uncle Bob Sample', 'Jo Ma', 'An Nguyen', 'Foster Sample', 'Chris Person', 'Ofelia Anyon']) assert.equal(isFullName(good), true, good);
  // The person at the door may say only a letter.
  assert.deepEqual([closeTo('Pat E.', 'Pat Example'), closeTo('Pat Example', 'Pat E.'), closeTo('Pat S', 'Pat Example'), closeTo('Casey E', 'Pat Example')], ['close', 'close', null, null]);
});

test('every way to write "none" says nothing, and one word more says something', () => {
  for (const none of ['No known allergies (NKDA)', 'No allergies, no medical conditions', 'None. No allergies', 'none known at this time', 'None/None', 'not applicable', 'No restrictions', 'N / A', 'No food allergies or dietary restrictions', 'none that we know of', 'Not allergic to anything', 'No known allergies - NKDA', 'None!', 'no medical issues; no allergies', 'nothing to report'])
    assert.equal(saysSomething(none), false, none);
  for (const some of ['NKDA. EpiPen in bag', 'No known allergies except peanuts', 'No known allergies (carries an inhaler)', 'None/Asthma', 'No nuts', 'None known, but asthma', 'No milk at this time', 'no restrictions, bee stings', 'allergic', 'Allergies', 'no longer has asthma', 'not applicable - see EpiPen'])
    assert.equal(saysSomething(some), true, some);
});

test('a real name that looks like a family word is taken, and it stops that person', () => {
  for (const good of ['Marc Parent', 'Son Tran', 'My Nguyen', 'See Vang', 'My Her', 'Son Van Tran', 'Margaret Court', 'Elder Santos', 'Guy Sample', 'Boyfriend Rick Stone']) assert.equal(isFullName(good), true, good);
  for (const name of ['Marc Parent', 'Son Tran', 'My Nguyen', 'See Vang']) assert.equal(closeTo(name.toUpperCase(), name), 'same', name);
  assert.deepEqual([closeTo('Kim Tran', 'Son Tran'), closeTo('Tyler Example', 'Son Tyler'), closeTo('Casey Test', 'Son Tran')], ['family', 'close', null]);
});

test('words that tell who somebody is are not a name', () => {
  for (const bad of ['Older brother', 'Dads girlfriend', 'Moms boyfriend', 'Court order', 'Court paper', 'See note', 'See below', 'No one', 'Pat Unknown', 'Foster parent', 'Another parent', 'My son', 'Her brother', 'My ex', 'Avery’s other parent', 'Restraining order Pat Example', 'Custody case', 'Younger sister', 'The man', 'Step parents'])
    assert.equal(isFullName(bad), false, bad);
});

test('"Boyfriend Rick Stone" is Rick Stone at the door', () => {
  for (const [person, near] of [['Rick Stone', 'same'], ['Rick J Stone', 'same'], ['Rick S', 'close'], ['Ricky Stone', 'close'], ['Rick Stoen', 'close'], ['Rick', 'close'], ['Kim Stone', 'family'], ['Kim Test', null]] as const) assert.equal(closeTo(person, 'Boyfriend Rick Stone'), near, person);
  assert.equal(closeTo('Uncle Pat E', 'Pat Example'), 'close');
});

test('a wrong letter in the last name asks for an ID, and another name does not', () => {
  for (const [person, listed] of [['Pat Exampel', 'Pat Example'], ['Pat Smyth', 'Pat Smith'], ['Pat Exmpel', 'Pat Example'], ['Patrick Exampl', 'Pat Example'], ['Pat Kline', 'Pat Cline'], ['Pat Van Dyck', 'Pat Vandyke'], ['Jon Smith', 'Jon Smit'],
    // A last name of two letters, and one wrong letter in each name.
    ['Kim Le', 'Kim Lee'], ['Mike Le', 'Mike Lee'], ['Kim Vu', 'Kim Vue'], ['Mai Vu', 'Mai Wu'], ['Kim Li', 'Kim Ly'], ['Pat Li', 'Pat Lo'], ['Michael Le', 'Mike Lee'], ['Joe Smyth', 'Joseph Smith'], ['Jon Smyth', 'John Smith'], ['Jo Le', 'Joe Lee'], ['Maria Exampel', 'Marla Example']]) {
    assert.equal(closeTo(person, listed), 'close', person);
    assert.equal(closeTo(listed, person), 'close', listed);
  }
  for (const [person, listed] of [['Pat Example', 'Pat Sample'], ['Pat Stone', 'Pat Park'], ['Casey Exampel', 'Pat Example'], ['Pat Fern', 'Pat Fields'], ['Ann Hall', 'Bob Ball'], ['Jo Hall', 'Al Hill'], ['Bo Li', 'Al Ly'], ['Ana Lopez', 'Eva Perez']]) assert.equal(closeTo(person, listed), null, person);
  // One last name asks as before, in softer words.
  for (const [person, listed] of [['Kim Lee', 'Tim Lee'], ['Jan Smith', 'Jon Smith']]) assert.notEqual(closeTo(person, listed), null, person);
  assert.equal(closeTo('Kim Lee', 'Tim Lee'), 'family');
});

test('"No medicine" and "No food" can be what to do, so the list shows them', () => {
  for (const some of ['No medicine', 'No food', 'No other food', 'No medication', 'No special needs', 'No allergies. No medicine', 'No food at this time', 'No drug']) assert.equal(saysSomething(some), true, some);
  for (const none of ['No known food or drug allergies', 'No medicine allergies', 'No food restrictions', 'No medication reported', 'No other concerns', 'No other allergies', 'No special restrictions', 'No drug or medical issues', 'No medical', 'None at this time']) assert.equal(saysSomething(none), false, none);
});

test('what is not a name is refused, a real name that looks like it is asked about once, and other names are just taken', () => {
  for (const no of ['Papa Joe', 'Nana Sue', 'Grandpa Joe', 'Mother in law', 'Mother-in-law', 'White truck', 'Call mom first', 'Mean uncle', 'Tall man', 'White guy', 'Maternal aunt', 'Aunties boyfriend', 'Call police', 'The man', 'My son', 'Big Joe']) assert.equal(fullNameKind(no), 'no', no);
  for (const ask of ['The Nguyen', 'Marc A Parent', 'No Lee', 'Marc Parent', 'Son Tran', 'My Nguyen', 'My Her', 'See Vang', 'Heung Son', 'Guy Brown', 'Joe Papa', 'Foster Sample']) assert.equal(fullNameKind(ask), 'ask', ask);
  for (const yes of ['Pat Sample', 'Uncle Bob Sample', 'Papa Joe Sample', 'Pat White', 'Kim Young', 'Pat Little', 'Jude Law', 'Jo Ma', 'Son Van Tran', 'Jo Van Dyke']) assert.equal(fullNameKind(yes), 'yes', yes);
});

test('the child\'s own name with a word for who it is stops nobody, and a father with the child\'s name is a name', () => {
  for (const no of ['Avery parent', 'Avery Sample parent', 'Averys parent', 'Avery’s parent', 'Avery papa', 'Parent Avery', 'Sample parent', 'My Avery']) assert.equal(isFullName(no, 'Avery', 'Sample'), false, no);
  assert.equal(fullNameKind('Avery Sample', 'Avery', 'Sample'), 'yes');
  for (const name of ['Marc Parent', 'Avery Parent']) assert.equal(isFullName(name, 'Avery', 'Parent'), true, name);
});

test('Son, My, The, No, or Tia with the last name of the child is a name, and is asked about like for any other child', () => {
  for (const [name, last] of [['Son Nguyen', 'Nguyen'], ['My Nguyen', 'Nguyen'], ['The Nguyen', 'Nguyen'], ['Nguyen, Son', 'Nguyen'], ['Son Tran', 'Tran'], ['No Lee', 'Lee'], ['Tia Lopez', 'Lopez']]) {
    assert.equal(fullNameKind(name, 'Avery', last), 'ask', name);
    assert.equal(fullNameKind(name, 'Avery', 'Test'), 'ask', name);
  }
  // A child called Son, and the father with the same name.
  assert.equal(fullNameKind('Son Nguyen', 'Son', 'Nguyen'), 'ask');
  assert.equal(fullNameKind('My Nguyen', 'Son', 'Nguyen'), 'ask');
  for (const no of ['Nguyen parent', 'The Nguyen parent', 'Nguyen family', 'Son Avery']) assert.equal(fullNameKind(no, 'Avery', 'Nguyen'), 'no', no);
});

test('De, La, or Van in both last names is not one last name', () => {
  for (const [person, listed] of [['Juan De Leon', 'Rosa De La Cruz'], ['Ana De Luna', 'Rosa De La Cruz'], ['Pat Van Buren', 'Pat Van Dyke'], ['Pat De Soto', 'Pat De Luna'], ['Ana De La Rosa', 'Ana De La Cruz'], ['Pat Del Rio', 'Pat Del Toro']]) {
    assert.equal(closeTo(person, listed), null, person);
    assert.equal(closeTo(listed, person), null, listed);
  }
  for (const [person, listed, near] of [['Juan Cruz', 'Rosa De La Cruz', 'family'], ['Juan De La Cruz', 'Rosa Dela Cruz', 'family'], ['Pat Van Dyck', 'Pat Van Dyke', 'close'], ['Jo Van Dyke', 'Pat Vandyke', 'family'], ['Kim Van', 'Son Van', 'family'], ['Pat Van', 'Pat Van Dyke', 'same']]) assert.equal(closeTo(person, listed), near, person);
});
