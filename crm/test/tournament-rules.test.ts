/** The owner's fee sheet, every line of it, to the cent. No database and no network. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CrmError } from '../src/errors.ts';
import {
  BELTS, cleanRules, fromCents, groupsFor, levelFor, LEVELS, presetRules, PRESETS, priceEntry, suggestGroup, type Level, type Preset, type TournamentRules, type Who,
} from '../src/tournament-rules.ts';

const SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest'];
const cost = (rules: TournamentRules | Preset, who: Who, level: Level | null, group: string, events: string[], pack = false) =>
  priceEntry(typeof rules === 'string' ? presetRules(rules) : rules, { who, level }, { group, events, package: pack });
const total = (...args: Parameters<typeof cost>) => cost(...args).totalCents;
const code = (run: () => unknown): string => { try { run(); } catch (err) { return (err as CrmError).code; } return 'no refusal'; };
const EXTRAS = ['combat', 'creative_forms', 'creative_weapons', 'xtreme_forms', 'xtreme_weapons'];

test('A. Intra-School: $30, $50, and $60, however many of the events are checked', () => {
  for (const level of ['tigers', 'beginner'] as const) {
    for (const events of [['forms'], ['weapons'], ['forms', 'weapons']]) assert.equal(total('intra_school', 'member', level, 'tigers_beginners', events), 3000);
  }
  for (const level of ['intermediate', 'advanced'] as const) {
    for (const events of [['forms'], ['forms', 'weapons'], ['forms', 'weapons', 'sparring']]) assert.equal(total('intra_school', 'member', level, 'intermediate_advanced', events), 5000);
  }
  for (const level of LEVELS.filter(one => one !== 'tigers')) {
    for (const events of [['forms', 'sparring'], ['forms', 'xtreme_weapons'], presetRules('intra_school').events.map(event => event.key)]) assert.equal(total('intra_school', 'adp', level, 'adp', events), 6000);
  }
  assert.equal(total('intra_school', 'adp', 'tigers', 'adp_tigers', presetRules('intra_school').events.map(event => event.key).filter(key => key !== 'sparring')), 6000);
  assert.deepEqual(cost('intra_school', 'adp', 'advanced', 'adp', ['forms', 'combat']), { lines: [{ label: 'Athlete Development', cents: 6000 }], totalCents: 6000, keepCents: 0 });
});

test('B. Invitational: one tournament and the package, with extra events for Athlete Development, other students, and visitors', () => {
  const base = ['forms', 'weapons', 'sparring'];
  for (const who of ['adp', 'member', 'visiting'] as const) {
    assert.equal(total('invitational', who, 'beginner', 'tigers_beginners', ['forms']), 4000);
    assert.equal(total('invitational', who, 'tigers', 'tigers_beginners', ['forms', 'weapons'], true), 8000);
    assert.equal(total('invitational', who, 'advanced', 'traditional', base), 6000, 'no processing fee without an extra event');
    assert.equal(total('invitational', who, 'intermediate', 'traditional', base, true), 12000);
  }
  // +$15 each for Athlete Development, +$30 each over the two dates.
  EXTRAS.forEach((_, index) => {
    const picked = [...base, ...EXTRAS.slice(0, index + 1)];
    const n = index + 1;
    assert.equal(total('invitational', 'adp', 'advanced', 'traditional', picked), 6000 + 1500 * n);
    assert.equal(total('invitational', 'adp', 'advanced', 'traditional', picked, true), 12000 + 3000 * n);
    // +$20 each and one $5 fee for everybody else.
    for (const who of ['member', 'visiting'] as const) {
      assert.equal(total('invitational', who, 'advanced', 'traditional', picked), 6000 + 2000 * n + 500);
      assert.equal(total('invitational', who, 'advanced', 'traditional', picked, true), 12000 + 4000 * n + 500);
    }
  });
  assert.deepEqual(cost('invitational', 'visiting', 'advanced', 'traditional', ['creative_forms', 'forms', 'combat'], true), {
    lines: [
      { label: 'Traditional, 2-Invitational Package (free jersey)', cents: 12000 }, { label: 'Extra event: Combat Weapons, both dates', cents: 4000 },
      { label: 'Extra event: Creative Forms, both dates', cents: 4000 }, { label: 'Processing fee', cents: 500 },
    ], totalCents: 20500, keepCents: 0,
  }, 'the $5 goes back with a refund');
});

test('Athlete Development with one event pays what Tigers and Beginners pay, whichever event it is', () => {
  for (const key of ['forms', 'sparring', 'combat', 'xtreme_weapons']) {
    assert.deepEqual([total('intra_school', 'adp', 'advanced', 'adp', [key]), total('invitational', 'adp', 'advanced', 'traditional', [key]), total('invitational', 'adp', 'advanced', 'traditional', [key], true)], [3000, 4000, 8000]);
  }
  assert.equal(total('intra_school', 'adp', 'tigers', 'adp_tigers', ['forms']), 3000);
  assert.deepEqual(cost('invitational', 'adp', 'advanced', 'traditional', ['combat']).lines, [{ label: 'Traditional, one event', cents: 4000 }]);
  assert.equal(total('invitational', 'member', 'advanced', 'traditional', ['forms']), 6000, 'only for Athlete Development');
  assert.equal(total('regional', 'adp', 'advanced', 'base', ['forms']), 5500, 'a Regional has one base price');
});

test('Tiger Leaders spar, and one or all of Creative and Xtreme are $10 together', () => {
  const four = EXTRAS.slice(1);
  for (const who of ['member', 'adp'] as const) {
    assert.equal(total('invitational', who, 'tiger_leaders', 'tiger_leaders', ['forms', 'weapons', 'sparring']), 4000);
    for (let n = 1; n <= four.length; n += 1) {
      assert.equal(total('invitational', who, 'tiger_leaders', 'tiger_leaders', ['forms', ...four.slice(0, n)]), 5000, 'and no $5 fee on top');
      assert.equal(total('invitational', who, 'tiger_leaders', 'tiger_leaders', ['forms', ...four.slice(0, n)], true), 10000, '$10 at each tournament');
    }
  }
  assert.equal(total('intra_school', 'member', 'tiger_leaders', 'tiger_leaders', ['sparring', 'creative_forms', 'xtreme_forms']), 4000);
  assert.equal(total('regional', 'member', 'tiger_leaders', 'tiger_leaders', ['forms', 'sparring', 'weapons', 'creative_forms', 'xtreme_forms']), 8500);
  assert.deepEqual(cost('intra_school', 'member', 'tiger_leaders', 'tiger_leaders', ['forms', 'xtreme_forms', 'creative_forms']).lines, [{ label: 'Tiger Leaders', cents: 3000 }, { label: 'Add-on: Creative Forms, Xtreme Forms', cents: 1000 }]);
  assert.equal(code(() => cost('invitational', 'member', 'tiger_leaders', 'tiger_leaders', ['combat'])), 'wrong_event');
  assert.equal(code(() => cost('invitational', 'member', 'tigers', 'tiger_leaders', ['sparring'])), 'wrong_group', 'a Tiger who is no Tiger Leader');
});

test('out of our region: no price here, and it is saved as that', () => {
  const rules = presetRules('regional');
  rules.paidTo = 'ata';
  assert.deepEqual([fromCents(rules, ['member']), fromCents(presetRules('regional'), ['member']), fromCents(presetRules('invitational'), ['adp', 'member'])], [null, 5500, 4000]);
  assert.equal(cleanRules(rules, SCHOOLS).paidTo, 'ata');
});

test('C. Regionals: $55, and $20 for each extra event, from $75 to $175', () => {
  const extras = ['weapons', ...EXTRAS];
  for (const who of ['adp', 'member'] as const) {
    assert.equal(total('regional', who, 'advanced', 'base', ['forms', 'sparring']), 5500);
    extras.forEach((_, index) => assert.equal(total('regional', who, 'beginner', 'base', ['forms', 'sparring', ...extras.slice(0, index + 1)]), 5500 + 2000 * (index + 1)));
    assert.deepEqual([total('regional', who, 'advanced', 'base', ['forms', 'weapons']), total('regional', who, 'advanced', 'base', ['forms', 'sparring', ...extras])], [7500, 17500]);
    assert.equal(total('regional', who, 'tigers', 'tigers', ['forms', 'weapons']), 7500);
  }
  assert.equal(presetRules('regional').paidTo, 'lvlup', 'the families pay LVLUP');
});

test('a false group, a false plan, an event outside the group, and a package that is not there are refused', () => {
  assert.equal(code(() => cost('intra_school', 'member', 'advanced', 'tigers_beginners', ['forms'])), 'wrong_group', 'an advanced student cannot take the $30 group');
  assert.equal(code(() => cost('intra_school', 'member', 'beginner', 'adp', ['forms'])), 'wrong_group');
  assert.equal(code(() => cost('intra_school', 'adp', 'advanced', 'intermediate_advanced', ['forms'])), 'wrong_group');
  assert.equal(code(() => cost('intra_school', 'visiting', 'advanced', 'intermediate_advanced', ['forms'])), 'wrong_group');
  assert.equal(code(() => cost('invitational', 'member', 'beginner', 'traditional', ['forms'])), 'wrong_group');
  for (const preset of PRESETS) {
    for (const who of ['member', 'adp'] as const) {
      const groups = groupsFor(presetRules(preset), { who, level: 'tigers' });
      assert.equal(groups.length, 1);
      assert.equal(code(() => cost(preset, who, 'tigers', groups[0].key, ['sparring'])), 'wrong_event', `Tigers do not spar, ${who}`);
    }
  }
  assert.equal(code(() => cost('invitational', 'member', 'beginner', 'tigers_beginners', ['forms', 'combat'])), 'wrong_event');
  assert.equal(code(() => cost('invitational', 'member', 'advanced', 'traditional', ['forms', 'made_up'])), 'wrong_event');
  assert.equal(code(() => cost('invitational', 'member', 'advanced', 'traditional', [])), 'pick_events');
  assert.equal(code(() => cost('invitational', 'member', 'advanced', 'made_up', ['forms'])), 'pick_group');
  assert.equal(code(() => cost('intra_school', 'member', 'advanced', 'intermediate_advanced', ['forms'], true)), 'no_package');
  assert.equal(total('invitational', 'adp', 'advanced', 'traditional', ['forms', 'combat', 'combat', 'combat']), 7500, 'an event named three times counts once');
});

test('the belt picks the group, and with no belt on file nobody guesses', () => {
  const rules = presetRules('intra_school');
  const levels = BELTS.map(belt => levelFor(rules, belt));
  assert.deepEqual(levels, ['beginner', 'beginner', 'beginner', 'intermediate', 'intermediate', 'intermediate', 'advanced', 'advanced', 'advanced', 'advanced', 'advanced']);
  assert.equal(levelFor(rules, 'tiger_leaders'), 'tiger_leaders');
  assert.deepEqual([levelFor(rules, 'tigers'), levelFor(rules, null), levelFor(rules, 'pink'), levelFor(rules, 'constructor')], ['tigers', null, null, null]);
  assert.equal(suggestGroup(rules, { who: 'member', level: 'tigers' }), 'tigers_beginners');
  assert.equal(suggestGroup(rules, { who: 'member', level: 'advanced' }), 'intermediate_advanced');
  assert.equal(suggestGroup(rules, { who: 'adp', level: 'beginner' }), 'adp');
  assert.equal(suggestGroup(rules, { who: 'adp', level: null }), null, 'they could be a Tiger, who does not spar');
  assert.equal(suggestGroup(rules, { who: 'member', level: null }), null);
  assert.equal(groupsFor(rules, { who: 'member', level: null }).length, 3);
});

test('the fee can be for each event, or on every sign-up, and can be given back', () => {
  const rules = presetRules('invitational');
  rules.fee = { ...rules.fee!, per: 'event' };
  assert.deepEqual([total(rules, 'visiting', 'advanced', 'traditional', ['forms', 'combat', 'creative_forms']), total(rules, 'visiting', 'advanced', 'traditional', ['forms'])], [11000, 6000]);
  rules.fee = { ...rules.fee, per: 'sign_up', when: 'always', keep: false };
  const price = cost(rules, 'visiting', 'beginner', 'tigers_beginners', ['forms']);
  assert.deepEqual([price.totalCents, price.keepCents, price.lines[1].label], [4500, 0, 'Processing fee']);
});

test('the ready-made sets pass the check that staff changes go through, and one tournament never changes another', () => {
  for (const preset of PRESETS) assert.deepEqual(cleanRules(JSON.parse(JSON.stringify(presetRules(preset))), SCHOOLS), presetRules(preset));
  presetRules('regional').groups[0].oneCents = 1;
  assert.equal(presetRules('regional').groups[0].oneCents, 5500);
});

test('rules that make no sense are refused before they are saved', () => {
  const broken = (change: (rules: any) => void) => { const rules: any = presetRules('invitational'); change(rules); return code(() => cleanRules(rules, SCHOOLS)); };
  for (const change of [
    (r: any) => { r.groups[0].oneCents = -1; }, (r: any) => { r.groups[0].oneCents = 12.5; }, (r: any) => { r.groups[0].oneCents = '4000'; }, (r: any) => { r.groups[0].oneCents = 100001; },
    (r: any) => { r.groups[1].addOn.oneCents = '10'; }, (r: any) => { r.groups[2].oneEvent.who = []; }, (r: any) => { r.groups[2].oneEvent.oneCents = -5; },
    (r: any) => { r.groups = []; }, (r: any) => { r.groups[0].included = []; }, (r: any) => { r.groups[0].included = ['made_up']; }, (r: any) => { r.groups[0].who = []; },
    (r: any) => { r.groups[0].name = ''; }, (r: any) => { r.groups[1].name = r.groups[0].name; }, (r: any) => { r.events[1].key = r.events[0].key; },
    (r: any) => { r.events[0].name = '4111 '.repeat(4); }, (r: any) => { delete r.levelOf.white; }, (r: any) => { r.extraPrices.adp = null; }, (r: any) => { r.paidTo = 'me'; }, (r: any) => { r.visitorSchool = 'goninjaW'; },
  ]) assert.equal(broken(change), 'bad_rules', change.toString());
  assert.equal(code(() => cleanRules(null, SCHOOLS)), 'bad_rules');
  const odd: any = presetRules('invitational');
  odd.groups[2].extras = ['forms', 'combat'];
  odd.groups[2].addOn = { events: ['forms', 'made_up'], oneCents: 1, packageCents: 1 };
  odd.surprise = '<script>';
  const clean = cleanRules(odd, SCHOOLS);
  assert.deepEqual([clean.groups[2].extras, clean.groups[2].addOn, 'surprise' in clean], [['combat'], null, false], 'an event in the price is not sold again');
});
