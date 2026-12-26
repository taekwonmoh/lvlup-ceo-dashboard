/** The owner's rules for plan names, with every membership name in use on Dec 25, 2026. No people, no amounts. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanName, guessCategory, highest, isAddOn, isNameless, nameKey, ownCategory, personCategory, suggestFromPayments } from '../src/membership-category.ts';

const NAMES: Record<string, string[]> = {
  standard: [
    'Black Belt Journey — Flex', 'Black Belt Journey — Flex Fees', 'Black Belt Journey — Flex (Fees)', 'Black Belt Journey — Flex (Family 50%)', 'Black Belt Journey — Committed · 6 Months',
    'Black Belt Journey Flex (2027 Option C)', 'MPK Grandfathered Membership', 'Grandfathered Monthly Basic Membership', 'Grandfathered Monthly Standard Membership Fees', '1x Basic Membership',
    '3X/week Grandfathered Monthly Standard Membership', 'Grandfathered Basic', '2027 Standard (Black Belt Journey)', '2027 Standard (Black Belt Journey) - 6 months prepaid',
  ],
  adp: [
    'ADP Add On for MPK students', 'LVLUP Athlete Development Program (2027 custom increase +$12 instead of +$20)', 'LVLUP Athlete Development Program', 'LVLUP - ADP Add-On',
    'LVLUP - Athlete Development (grandfathered monthly)', 'LVLUP - Leadership Team Membership', 'LVLUP - Leadership Team Membership Add-On', 'LVLUP - Athlete Development Program',
    'Grandfathered Monthly Leadership Membership', 'Leadership Supplement', '2027 Athlete Development (ADP)', '3. Athletes Development Fees',
  ],
  legacy: ['Grandfathered Monthly LEGACY Membership', 'Legacy Training Team', 'Legacy Upgrade', '2027 Legacy'],
  tiger_leaders: ['LVLUP - Tiger Leaders (grandfathered monthly)', 'Tiger Leaders Team', '2. Tiger Leaders Team', 'Tiger Leaders', 'Tiger Leadership Team', '2027 Tiger Leaders - 6 months prepaid'],
  mini_tigers: ['LVLUP - Mini-Tigers 1X Membership', '2027 Mini-Tigers', 'Mini Tigers Fees', 'Mini–Tigers'],
  fitboxing: ['LVLUP Fitboxing : 1X / Week', 'LVLUP Fitboxing : Unlimited', 'Fit Boxing Fees'],
};

test('every name in use lands where the owner said', () => {
  for (const [category, names] of Object.entries(NAMES)) for (const name of names) assert.equal(guessCategory(name), category, name);
});

test('a name that says nothing for sure is not guessed', () => {
  for (const name of ['Standard', 'standard ', 'Standard Fees', '1. Standard', '', null, 'Supplemental payment', 'Competition Team', 'LVLUP - Competition Team (ADP students)', 'GoNinja After School Program 2026-2027', 'Trial', 'Nonstandard']) {
    assert.equal(guessCategory(name), null, String(name));
  }
  assert.deepEqual(['Standard', '', 'Standard Fees'].map(isNameless), [true, true, true]);
  assert.equal(isNameless('Grandfathered Monthly Standard'), false);
});

test('two spellings of one name are one key, and the name staff read has no number and no Fees', () => {
  assert.equal(cleanName('2. Tiger Leaders Team Fees'), 'Tiger Leaders Team');
  assert.equal(cleanName('LVLUP Fitboxing : 1X / Week (Fees)'), 'LVLUP Fitboxing : 1X / Week');
  assert.equal(cleanName('1x Basic Membership'), '1x Basic Membership');
  assert.equal(nameKey('Black Belt Journey — Flex Fees'), nameKey('black belt journey - flex'));
  for (const name of Object.values(NAMES).flat()) assert.equal(nameKey(nameKey(name)), nameKey(name), name);
  assert.equal(ownCategory('Adults '), 'own:adults');
});

test('an add-on or an upgrade puts the person higher, and what staff picked wins', () => {
  assert.equal(highest(['standard', 'adp']), 'adp');
  assert.equal(highest(['adp', 'legacy']), 'legacy');
  assert.equal(highest(['mini_tigers', 'standard', 'tiger_leaders']), 'tiger_leaders');
  assert.equal(highest(['fitboxing', 'mini_tigers']), 'mini_tigers');
  assert.equal(highest(['fitboxing', 'own:adults']), 'own:adults');
  assert.equal(highest([null, null]), null);
  assert.equal(personCategory(null, [null, 'standard']), 'standard');
  assert.equal(personCategory('mini_tigers', ['legacy']), 'mini_tigers');
  assert.equal(personCategory(null, ['fitboxing', null]), 'fitboxing', 'next to a team fee');
  assert.equal(personCategory(null, ['fitboxing', null], true), null, 'next to a membership with no name');
  assert.equal(personCategory('standard', ['fitboxing', null], true), 'standard');
  assert.equal(personCategory(null, ['adp', 'fitboxing', null], true), 'adp');
  assert.deepEqual(['LVLUP - ADP Add-On', 'ADP Add On for MPK students', 'Legacy Upgrade', 'Leadership Supplement', 'Legacy Training Team'].map(isAddOn), [true, true, true, true, false]);
});

test('the latest paid tuition suggests a membership, and it is sure only when nothing disagrees', () => {
  const today = '2026-12-25';
  const say = (...paid: Array<[string, string, string?]>) => { const out = suggestFromPayments(paid.map(([on, words, kind]) => ({ on, words, tuition: kind !== 'other' })), today); return out && [out.category, out.on, out.sure]; };
  assert.equal(say(), null);
  assert.equal(say(['2026-12-01', 'Standard'], ['2026-11-01', 'Testing']), null);
  assert.deepEqual(say(['2026-12-01', 'Black Belt Journey — Flex Fees'], ['2026-03-01', 'Mini-Tigers Fees']), ['standard', '2026-12-01', true], 'an old one is history');
  assert.deepEqual(say(['2026-12-01', 'Grandfathered Monthly Standard Membership'], ['2026-11-20', 'LVLUP - ADP Add-On']), ['adp', '2026-11-20', true], 'a base and an add-on agree');
  assert.deepEqual(say(['2026-12-01', 'Black Belt Journey — Flex'], ['2026-11-20', 'LVLUP Athlete Development Program']), ['standard', '2026-12-01', false], 'they moved down, or two were billed');
  assert.deepEqual(say(['2024-12-01', 'Legacy Training Team']), ['legacy', '2024-12-01', false], 'too long ago');
  assert.deepEqual(say(['2026-12-20', 'LVLUP Fitboxing : Unlimited'], ['2026-12-01', 'Tiger Leaders Team']), ['tiger_leaders', '2026-12-01', true], 'Fitboxing next to a membership does not decide');
  assert.deepEqual(say(['2026-12-20', 'LVLUP Fitboxing : Unlimited']), ['fitboxing', '2026-12-20', true]);
  assert.deepEqual(say(['2026-12-10', 'Leadership uniform', 'other'], ['2026-08-01', 'Tiger Leaders Team Fees']), ['tiger_leaders', '2026-08-01', true], 'something bought later is not tuition');
  assert.deepEqual(say(['2026-12-10', 'Leadership uniform', 'other']), ['adp', '2026-12-10', false], 'with nothing else to go by it is shown, and never sure');
  assert.deepEqual(say(['2026-12-10', 'Basic sparring gear set', 'other'], ['2023-08-01', 'Mini-Tigers Fees']), ['standard', '2026-12-10', false]);
});
