/** The owner's fee sheet, every line of it, to the cent. No database and no network. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CrmError } from '../src/errors.ts';
import { agree, type Facts } from '../src/tournament-entries.ts';
import { costOf, differenceAfter, keepPaidFee, noFeeAfterPaid, noLateFee, paidFor, rulesForChange, type TournamentMoney } from '../src/tournament-money.ts';
import {
  BELTS, cleanRules, collectsHere, feeCents, feeInLines, feeInWords, feeStaysWords, fromCents, groupsFor, levelFor, LEVELS, presetRules, PRESETS, priceEntry, rulesView, suggestGroup,
  type Level, type Preset, type TournamentRules, type Who,
} from '../src/tournament-rules.ts';

const SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest'];
const cost = (rules: TournamentRules | Preset, who: Who, level: Level | null, group: string, events: string[], pack = false) =>
  priceEntry(typeof rules === 'string' ? presetRules(rules) : rules, { who, level }, { group, events, package: pack });
const total = (...args: Parameters<typeof cost>) => cost(...args).totalCents;
const code = (run: () => unknown): string => { try { run(); } catch (err) { return (err as CrmError).code; } return 'no refusal'; };
const EXTRAS = ['combat', 'creative_forms', 'creative_weapons', 'xtreme_forms', 'xtreme_weapons'];
/** The fee the Invitational had until Dec 28, 2026: only next to extra events. Staff can still give a tournament this kind of fee. */
const OLD_FEE: NonNullable<TournamentRules['fee']> = { name: 'Processing fee', cents: 500, who: ['member', 'visiting'], when: 'extras', per: 'sign_up', keep: false };
const oldFee = (): TournamentRules => ({ ...presetRules('invitational'), fee: { ...OLD_FEE, who: [...OLD_FEE.who] } });
/** The fee of an ATA Regional: what ATA's sign-up site charges the school for each person, passed on. It is not given back. */
const ATA_FEE: NonNullable<TournamentRules['fee']> = { name: 'ATA sign-up fee', cents: 500, who: ['adp', 'member', 'visiting'], when: 'always', per: 'sign_up', keep: true };
const ATA_LINE = { label: 'ATA sign-up fee (not refundable)', cents: 500 };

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
  // The Intra-School sheet has no Athlete Development Tigers group. The owner took it off.
  const intra = presetRules('intra_school');
  assert.deepEqual(intra.groups.map(group => group.key), ['tigers_beginners', 'tiger_leaders', 'intermediate_advanced', 'adp']);
  assert.ok(!intra.groups.some(group => group.name === 'Athlete Development Tigers'));
  assert.deepEqual(groupsFor(intra, { who: 'adp', level: 'tigers' }), [], 'nothing is suggested or priced by itself');
  assert.equal(code(() => cost('intra_school', 'adp', 'tigers', 'adp_tigers', ['forms'])), 'pick_group');
  assert.equal(code(() => cost('intra_school', 'adp', 'tigers', 'adp', ['forms'])), 'wrong_group');
  assert.deepEqual(cost('intra_school', 'adp', 'advanced', 'adp', ['forms', 'combat']), { lines: [{ label: 'Athlete Development', cents: 6000 }], totalCents: 6000, keepCents: 0 });
});

test('B. Invitational: one tournament and the package, with extra events for Athlete Development, other students, and visitors', () => {
  const base = ['forms', 'weapons', 'sparring'];
  // LVLUP runs the Invitational, so there is no processing fee for anybody, with or without extra events.
  assert.equal(presetRules('invitational').fee, null);
  for (const who of ['adp', 'member', 'visiting'] as const) {
    assert.equal(total('invitational', who, 'beginner', 'tigers_beginners', ['forms']), 4000);
    assert.equal(total('invitational', who, 'tigers', 'tigers_beginners', ['forms', 'weapons'], true), 8000);
    assert.equal(total('invitational', who, 'advanced', 'traditional', base), 6000);
    assert.equal(total('invitational', who, 'intermediate', 'traditional', base, true), 12000);
  }
  // +$15 each for Athlete Development, +$30 each over the two dates.
  EXTRAS.forEach((_, index) => {
    const picked = [...base, ...EXTRAS.slice(0, index + 1)];
    const n = index + 1;
    assert.equal(total('invitational', 'adp', 'advanced', 'traditional', picked), 6000 + 1500 * n);
    assert.equal(total('invitational', 'adp', 'advanced', 'traditional', picked, true), 12000 + 3000 * n);
    // +$20 each for everybody else, and nothing more.
    for (const who of ['member', 'visiting'] as const) {
      assert.equal(total('invitational', who, 'advanced', 'traditional', picked), 6000 + 2000 * n);
      assert.equal(total('invitational', who, 'advanced', 'traditional', picked, true), 12000 + 4000 * n);
    }
  });
  assert.equal(total('invitational', 'visiting', 'advanced', 'traditional', ['forms']), 6000);
  assert.deepEqual(cost('invitational', 'visiting', 'advanced', 'traditional', ['creative_forms', 'forms', 'combat'], true), {
    lines: [
      { label: 'Traditional, 2-Invitational Package (free jersey)', cents: 12000 }, { label: 'Extra event: Combat Weapons, both dates', cents: 4000 },
      { label: 'Extra event: Creative Forms, both dates', cents: 4000 },
    ], totalCents: 20000, keepCents: 0,
  }, 'a visiting student with a package and two extra events: no fee line');
});

test('Athlete Development with one event pays what Tigers and Beginners pay, whichever event it is', () => {
  for (const key of ['forms', 'sparring', 'combat', 'xtreme_weapons']) {
    assert.deepEqual([total('intra_school', 'adp', 'advanced', 'adp', [key]), total('invitational', 'adp', 'advanced', 'traditional', [key]), total('invitational', 'adp', 'advanced', 'traditional', [key], true)], [3000, 4000, 8000]);
  }
  assert.deepEqual(cost('invitational', 'adp', 'advanced', 'traditional', ['combat']).lines, [{ label: 'Traditional, one event', cents: 4000 }]);
  assert.equal(total('invitational', 'member', 'advanced', 'traditional', ['forms']), 6000, 'only for Athlete Development');
  assert.equal(total('regional', 'adp', 'advanced', 'base', ['forms']), 6000, 'a Regional has one base price, $55, and the $5 fee for each person');
});

test('Tiger Leaders spar, and one or all of Creative and Xtreme are $10 together', () => {
  const four = EXTRAS.slice(1);
  for (const who of ['member', 'adp'] as const) {
    assert.equal(total('invitational', who, 'tiger_leaders', 'tiger_leaders', ['forms', 'weapons', 'sparring']), 4000);
    for (let n = 1; n <= four.length; n += 1) {
      assert.equal(total('invitational', who, 'tiger_leaders', 'tiger_leaders', ['forms', ...four.slice(0, n)]), 5000, 'and no fee on top');
      assert.equal(total('invitational', who, 'tiger_leaders', 'tiger_leaders', ['forms', ...four.slice(0, n)], true), 10000, '$10 at each tournament');
      assert.equal(total(oldFee(), who, 'tiger_leaders', 'tiger_leaders', ['forms', ...four.slice(0, n)]), 5000, 'a fee only next to extra events: an add-on brings none');
      // At a Regional the add-on never brings a second fee: the one of the sign-up is all.
      assert.equal(total('regional', who, 'tiger_leaders', 'tiger_leaders', ['forms', ...four.slice(0, n)]), 5500 + 1000 + 500);
    }
  }
  assert.equal(total('intra_school', 'member', 'tiger_leaders', 'tiger_leaders', ['sparring', 'creative_forms', 'xtreme_forms']), 4000);
  assert.equal(total('regional', 'member', 'tiger_leaders', 'tiger_leaders', ['forms', 'sparring', 'weapons', 'creative_forms', 'xtreme_forms']), 9000, '$55, $20 for Weapons, $10 for the add-on, and the $5 fee');
  assert.deepEqual(cost('intra_school', 'member', 'tiger_leaders', 'tiger_leaders', ['forms', 'xtreme_forms', 'creative_forms']).lines, [{ label: 'Tiger Leaders', cents: 3000 }, { label: 'Add-on: Creative Forms, Xtreme Forms', cents: 1000 }]);
  assert.equal(code(() => cost('invitational', 'member', 'tiger_leaders', 'tiger_leaders', ['combat'])), 'wrong_event');
  assert.equal(code(() => cost('invitational', 'member', 'tigers', 'tiger_leaders', ['sparring'])), 'wrong_group', 'a Tiger who is no Tiger Leader');
});

test('out of our region: no price here, and it is saved as that', () => {
  const rules = presetRules('regional');
  rules.paidTo = 'ata';
  // "From": the lowest price somebody can really pay. A fee that comes with the first event is in it.
  assert.deepEqual([fromCents(rules, ['member']), fromCents(presetRules('regional'), ['member']), fromCents(presetRules('regional'), ['adp']), fromCents(presetRules('invitational'), ['adp', 'member'])], [null, 6000, 6000, 4000]);
  assert.deepEqual([fromCents(presetRules('invitational'), ['member']), fromCents(presetRules('invitational'), ['visiting']), fromCents(presetRules('invitational'), ['adp'])], [4000, 4000, 4000], 'no fee at the Invitational');
  assert.deepEqual([fromCents(presetRules('intra_school'), ['member']), fromCents(presetRules('intra_school'), ['adp'])], [3000, 3000], 'nor at the Intra-School');
  assert.deepEqual([fromCents(oldFee(), ['member']), fromCents(oldFee(), ['visiting'])], [4000, 4000], 'a fee next to extra events is not in the lowest price');
  assert.equal(cleanRules(rules, SCHOOLS).paidTo, 'ata');
});

test('C. Regionals: $55, $20 for each extra event, and one $5 fee for each person, from $60 to $180', () => {
  const extras = ['weapons', ...EXTRAS];
  assert.deepEqual(presetRules('regional').fee, ATA_FEE, 'Athlete Development students pay it too: ATA charges the school for each person');
  for (const who of ['adp', 'member'] as const) {
    assert.equal(total('regional', who, 'advanced', 'base', ['forms', 'sparring']), 5500 + 500);
    extras.forEach((_, index) => assert.equal(total('regional', who, 'beginner', 'base', ['forms', 'sparring', ...extras.slice(0, index + 1)]), 5500 + 2000 * (index + 1) + 500, 'one fee, however many extra events'));
    assert.deepEqual([total('regional', who, 'advanced', 'base', ['forms', 'weapons']), total('regional', who, 'advanced', 'base', ['forms', 'sparring', ...extras])], [8000, 18000]);
    assert.equal(total('regional', who, 'tigers', 'tigers', ['forms', 'weapons']), 8000);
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
      // The Intra-School sheet has no Athlete Development group for a Tiger, so nothing is priced for one there.
      if (preset === 'intra_school' && who === 'adp') { assert.deepEqual(groups, []); continue; }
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
  // Athlete Development has one group on this sheet now, so it is the one shown. The page still says the belt is not on file.
  assert.equal(suggestGroup(rules, { who: 'adp', level: null }), 'adp');
  assert.equal(suggestGroup(rules, { who: 'adp', level: 'tigers' }), null, 'no group on this sheet for a Tiger in Athlete Development');
  assert.equal(suggestGroup(rules, { who: 'member', level: null }), null);
  assert.equal(groupsFor(rules, { who: 'member', level: null }).length, 3);
});

test('the fee can be for each event, or only next to extra events, and can be kept or given back', () => {
  const rules = oldFee();
  rules.fee = { ...rules.fee!, per: 'event' };
  assert.deepEqual([total(rules, 'visiting', 'advanced', 'traditional', ['forms', 'combat', 'creative_forms']), total(rules, 'visiting', 'advanced', 'traditional', ['forms'])], [11000, 6000]);
  rules.fee = { ...rules.fee, when: 'always' };
  assert.equal(total(rules, 'visiting', 'advanced', 'traditional', ['forms', 'combat', 'creative_forms']), 6000 + 4000 + 1500, 'for each event: three events, three fees');
  rules.fee = { ...rules.fee, per: 'sign_up', when: 'always', keep: false };
  const price = cost(rules, 'visiting', 'beginner', 'tigers_beginners', ['forms']);
  assert.deepEqual([price.totalCents, price.keepCents, price.lines[1].label], [4500, 0, 'Processing fee']);
  rules.fee = { ...rules.fee, keep: true };
  assert.deepEqual([cost(rules, 'visiting', 'beginner', 'tigers_beginners', ['forms']).keepCents, cost(rules, 'visiting', 'beginner', 'tigers_beginners', ['forms']).lines[1].label], [500, 'Processing fee (not refundable)']);
});

test('8. staff can still give a tournament the older kind of fee: one $5 fee only next to extra events', () => {
  const base = ['forms', 'weapons', 'sparring'];
  assert.deepEqual(cleanRules(JSON.parse(JSON.stringify(oldFee())), SCHOOLS).fee, OLD_FEE, 'staff can save it');
  for (const who of ['adp', 'member', 'visiting'] as const) {
    assert.equal(total(oldFee(), who, 'beginner', 'tigers_beginners', ['forms']), 4000);
    assert.equal(total(oldFee(), who, 'advanced', 'traditional', base), 6000, 'no processing fee without an extra event');
    assert.equal(total(oldFee(), who, 'intermediate', 'traditional', base, true), 12000);
  }
  EXTRAS.forEach((_, index) => {
    const picked = [...base, ...EXTRAS.slice(0, index + 1)];
    for (const who of ['member', 'visiting'] as const) assert.equal(total(oldFee(), who, 'advanced', 'traditional', picked), 6000 + 2000 * (index + 1) + 500);
    assert.equal(total(oldFee(), 'adp', 'advanced', 'traditional', picked), 6000 + 1500 * (index + 1));
  });
});

// ---------------------------------------------------------------------------
// The owner's rule of Dec 28, 2026. The $5 is what ATA's sign-up site charges the school for each person, passed
// on. Only an ATA tournament that LVLUP does not run has it. It is one for each person in a tournament, with the
// first event they sign up for, and never a second time.
// ---------------------------------------------------------------------------

const facts = (who: Who, level: Level): Facts => ({ who, level, belt: null, beltName: null, unsure: false, goNinja: false });
const signUp = (rules: TournamentRules, who: Who, level: Level, group: string, events: string[], pack = false) =>
  agree(rules, facts(who, level), { group, events, package: pack, jerseySize: pack ? 'Youth M' : null }, { partner: pack ? { id: 'p', name: 'Spring Invitational', startsOn: null } : null });
const feeLines = (entry: { lines: Array<{ label: string; cents: number }> }) => entry.lines.filter(line => /^(Processing fee|ATA sign-up fee)/.test(line.label)).map(line => line.cents);
const paidInFull = (cents: number): TournamentMoney => ({ listCents: cents, paidCents: cents, leftCents: cents, gymdesk: false, back: null });
const NOTHING_EARLIER = { open: 0, collected: 0 };
/** A change by staff, as the server prices it: the rules of the sign-up, with what the tournament added since. */
const changeTo = (before: ReturnType<typeof signUp>, today: TournamentRules, events: string[]) => {
  const choice = { group: before.groupKey, events, package: false, jerseySize: null };
  return agree(noLateFee(rulesForChange(before.rules, today, choice), today, before), facts(before.who, before.level!), choice, { partner: null, staff: { reason: 'They asked' } });
};

test('LVLUP runs it, so there is no fee: the Invitational and the Intra-School, for students, Athlete Development, and visiting schools', () => {
  assert.deepEqual([presetRules('invitational').fee, presetRules('intra_school').fee], [null, null]);
  const rules = presetRules('invitational');
  for (const who of ['adp', 'member', 'visiting'] as const) {
    assert.deepEqual(signUp(rules, who, 'beginner', 'tigers_beginners', ['forms']).lines, [{ label: 'Tigers & Beginners', cents: 4000 }], who);
    for (let n = 1; n <= 8; n += 1) assert.deepEqual(feeLines(cost(rules, who, 'advanced', 'traditional', rules.events.slice(0, n).map(event => event.key))), [], `${who}, ${n} events`);
  }
  // A student of a visiting school at the Invitational: the price of the group and of each extra event, and nothing else.
  assert.deepEqual(signUp(rules, 'visiting', 'advanced', 'traditional', ['forms']).lines, [{ label: 'Traditional', cents: 6000 }]);
  const visitor = signUp(rules, 'visiting', 'advanced', 'traditional', ['forms', 'combat', 'creative_forms']);
  assert.deepEqual([visitor.lines, visitor.totalCents, visitor.keepCents], [
    [{ label: 'Traditional', cents: 6000 }, { label: 'Extra event: Combat Weapons', cents: 2000 }, { label: 'Extra event: Creative Forms', cents: 2000 }], 10000, 0]);
  // An extra event that is added later costs the event, and still no fee.
  const first = signUp(rules, 'visiting', 'advanced', 'traditional', ['forms']);
  const more = changeTo(first, rules, ['forms', 'combat']);
  assert.deepEqual([more.totalCents, feeLines(more), differenceAfter(paidInFull(6000), first.totalCents, more.totalCents, NOTHING_EARLIER)], [8000, [], 2000]);

  const intra = presetRules('intra_school');
  assert.deepEqual(signUp(intra, 'member', 'advanced', 'intermediate_advanced', ['forms', 'weapons', 'sparring']).lines, [{ label: 'Intermediate & Advanced', cents: 5000 }]);
  assert.deepEqual(signUp(intra, 'member', 'tigers', 'tigers_beginners', ['forms']).lines, [{ label: 'Tigers & Beginners', cents: 3000 }]);
  assert.deepEqual(signUp(intra, 'adp', 'advanced', 'adp', ['forms', 'combat', 'xtreme_forms']).lines, [{ label: 'Athlete Development', cents: 6000 }]);
  assert.deepEqual(signUp(intra, 'member', 'tiger_leaders', 'tiger_leaders', ['forms', 'creative_forms']).lines, [{ label: 'Tiger Leaders', cents: 3000 }, { label: 'Add-on: Creative Forms', cents: 1000 }]);
});

test('1 and 2. ATA Regional: the first sign-up has one $5 fee, with one event in the price or with extra events', () => {
  const rules = presetRules('regional');
  assert.deepEqual(rules.fee, ATA_FEE);
  assert.deepEqual(cost(rules, 'member', 'beginner', 'base', ['forms']), { lines: [{ label: 'Base entry', cents: 5500 }, ATA_LINE], totalCents: 6000, keepCents: 500 });
  assert.deepEqual(cost(rules, 'member', 'advanced', 'base', ['sparring']).lines, [{ label: 'Base entry', cents: 5500 }, ATA_LINE], 'whatever the one event is');
  assert.deepEqual(cost(rules, 'member', 'tigers', 'tigers', ['forms']).lines, [{ label: 'Tigers', cents: 5500 }, ATA_LINE]);
  assert.deepEqual(cost(rules, 'adp', 'advanced', 'base', ['forms', 'weapons', 'combat']), {
    lines: [{ label: 'Base entry', cents: 5500 }, { label: 'Extra event: Traditional Weapons', cents: 2000 }, { label: 'Extra event: Combat Weapons', cents: 2000 }, ATA_LINE], totalCents: 10000, keepCents: 500,
  }, 'two extra events, and still one fee. An Athlete Development student pays it too');
  for (const who of ['adp', 'member'] as const) {
    for (let n = 1; n <= 8; n += 1) assert.deepEqual(feeLines(cost(rules, who, 'advanced', 'base', rules.events.slice(0, n).map(event => event.key))), [500], `${who}, ${n} events`);
  }
});

test('ATA Regional: a guest from another school that staff sign up pays the $5 too, and no family of another school can sign up there', () => {
  const rules = presetRules('regional');
  // No group of a Regional is for visiting schools, so a visitor has no group and no price on a page.
  assert.deepEqual(groupsFor(rules, { who: 'visiting', level: 'advanced' }), []);
  assert.equal(code(() => cost(rules, 'visiting', 'advanced', 'base', ['forms'])), 'wrong_group');
  assert.equal(fromCents(rules, ['visiting']), null);
  // Staff can put anybody in any group. The school pays ATA for that person as well, so the fee is on the price.
  const guest = (events: string[]) => priceEntry(rules, { who: 'visiting', level: 'advanced' }, { group: 'base', events, package: false }, true);
  assert.deepEqual(guest(['forms']), { lines: [{ label: 'Base entry', cents: 5500 }, ATA_LINE], totalCents: 6000, keepCents: 500 });
  assert.deepEqual(feeLines(guest(['forms', 'sparring', 'weapons', 'combat'])), [500], 'one fee, however many events');
  assert.equal(guest(['forms', 'sparring', 'weapons', 'combat']).totalCents, 5500 + 4000 + 500);
});

test('3. ATA Regional: adding or swapping an event later never adds the fee a second time', () => {
  const today = presetRules('regional');
  const first = signUp(today, 'member', 'advanced', 'base', ['forms']);
  assert.deepEqual([first.totalCents, feeLines(first)], [6000, [500]]);
  // One more event in the price, then an extra event, then another extra in place of it, then both extras, then back to one.
  const steps: Array<[string[], number]> = [[['forms', 'sparring'], 6000], [['forms', 'sparring', 'combat'], 8000], [['forms', 'sparring', 'creative_forms'], 8000], [['forms', 'sparring', 'combat', 'creative_forms'], 10000], [['forms'], 6000]];
  let before = first;
  for (const [events, cents] of steps) {
    const after = changeTo(before, today, events);
    assert.deepEqual([after.totalCents, feeLines(after)], [cents, [500]], events.join());
    // What they owe for the change is the price of the events and nothing else.
    assert.equal(differenceAfter(paidInFull(before.totalCents), before.totalCents, after.totalCents, NOTHING_EARLIER), cents - before.totalCents, events.join());
    before = after;
  }
  assert.equal(differenceAfter(paidInFull(first.totalCents), first.totalCents, 8000, NOTHING_EARLIER), 2000, 'one extra event later, in a later payment: $20, and no second $5');
});

test('4. ATA Regional, a refund: the $5 is not given back. It goes back only where staff turned that off for a tournament', () => {
  // The owner's answer of Dec 28, 2026: the school has paid ATA by then, so the ready-made Regional keeps the fee.
  const kept = presetRules('regional');
  assert.equal(kept.fee!.keep, true);
  const stays = signUp(kept, 'member', 'advanced', 'base', ['forms', 'combat']);
  assert.deepEqual([stays.totalCents, stays.keepCents, feeLines(stays), stays.lines.at(-1)!.label], [8000, 500, [500], 'ATA sign-up fee (not refundable)'], 'the $5 is the part that is not given back');
  // A tournament where staff unchecked "Keep the fee when there is a refund".
  const back = presetRules('regional');
  back.fee = { ...back.fee!, keep: false };
  const gone = signUp(back, 'member', 'advanced', 'base', ['forms', 'combat']);
  assert.deepEqual([gone.totalCents, gone.keepCents, gone.lines.at(-1)], [8000, 0, { label: 'ATA sign-up fee', cents: 500 }], 'there, all $80 can go back');
  // An extra event comes off after it was paid: the $20 goes back, and the fee that is kept stays on the sign-up once.
  const less = keepPaidFee(changeTo(stays, kept, ['forms']), stays.keepCents);
  assert.deepEqual([less.totalCents, less.keepCents, feeLines(less)], [6000, 500, [500]]);
  assert.equal(differenceAfter(paidInFull(8000), 8000, less.totalCents, NOTHING_EARLIER), -2000);
});

test('a tournament the family does not pay LVLUP for has no fee from LVLUP: paid to the host, or out of our region', () => {
  // The owner, Dec 28, 2026: LVLUP collects the $5 only where LVLUP collects the sign-up. A family that pays
  // somewhere else is never told a price with LVLUP's fee in it.
  const here = presetRules('regional');
  assert.deepEqual([collectsHere(here), fromCents(here, ['member']), rulesView(here, here.groups, 'member', null).fee?.name], [true, 6000, 'ATA sign-up fee']);
  for (const paidTo of ['host', 'ata'] as const) {
    const away: TournamentRules = { ...presetRules('regional'), paidTo };
    assert.equal(collectsHere(away), false, paidTo);
    assert.notEqual(away.fee, null, 'the saved rules still carry the fee, and it is not used');
    for (const who of ['adp', 'member'] as const) {
      assert.deepEqual(cost(away, who, 'advanced', 'base', ['forms']), { lines: [{ label: 'Base entry', cents: 5500 }], totalCents: 5500, keepCents: 0 }, `${paidTo}, ${who}`);
      assert.deepEqual(feeLines(cost(away, who, 'advanced', 'base', away.events.map(event => event.key))), [], `${paidTo}, ${who}, every event`);
      assert.equal(rulesView(away, away.groups, who, null).fee, null, 'the page has no fee to talk about');
    }
    assert.equal(feeCents(away, 'visiting', 3, 4), 0);
  }
  assert.equal(fromCents({ ...presetRules('regional'), paidTo: 'host' }, ['member']), 5500, 'From $55, without the $5');
  const host = signUp({ ...presetRules('regional'), paidTo: 'host' }, 'member', 'advanced', 'base', ['forms', 'weapons', 'combat', 'creative_forms', 'creative_weapons', 'xtreme_forms', 'xtreme_weapons']);
  assert.deepEqual([host.paidTo, host.totalCents, host.keepCents, feeLines(host)], ['host', 17500, 0, []], 'the $175 of the fee sheet is what they are told to pay the host');
  // A fee staff typed by hand, of any kind, is left out the same way.
  const typed: TournamentRules = { ...oldFee(), paidTo: 'host' };
  assert.deepEqual(feeLines(cost(typed, 'member', 'advanced', 'traditional', ['forms', 'combat'])), []);
  // Back at LVLUP, the same saved fee counts again.
  assert.deepEqual(feeLines(cost({ ...typed, paidTo: 'lvlup' }, 'member', 'advanced', 'traditional', ['forms', 'combat'])), [500]);
});

test('the fee is named as the tournament names it, and a promo code never counts against it', () => {
  assert.deepEqual([feeInWords('Processing fee'), feeInWords('ATA sign-up fee'), feeInWords('Host fee'), feeInWords(''), feeInWords(null)], ['processing fee', 'ATA sign-up fee', 'host fee', 'fee', 'fee']);
  assert.deepEqual([feeStaysWords(500, 'ATA sign-up fee'), feeStaysWords(500, 'Processing fee'), feeStaysWords(750, undefined)],
    ['The $5 ATA sign-up fee is not refundable.', 'The $5 processing fee is not refundable.', 'The $7.50 fee is not refundable.']);
  const regional = signUp(presetRules('regional'), 'member', 'advanced', 'base', ['forms', 'combat']);
  assert.deepEqual([feeInLines(regional.rules, regional.lines), costOf(regional)], [500, { cents: 8000, feeCents: 500 }]);
  const older = signUp(oldFee(), 'member', 'advanced', 'traditional', ['forms', 'combat']);
  assert.deepEqual([feeInLines(older.rules, older.lines), feeInLines(presetRules('invitational'), older.lines)], [500, 0]);

  // 10% off a Regional with one extra event: $7.50 off the $75 of events, and the whole $5.
  const tenOff: TournamentMoney = { listCents: 8000, paidCents: 7250, leftCents: 7250, gymdesk: false, back: null, fixedCents: 500 };
  assert.equal(paidFor(tenOff, 8000, 500), 7250);
  assert.equal(paidFor(tenOff, 6000, 500), 5450, 'without the extra event: $49.50 for the entry and the $5');
  assert.equal(paidFor(tenOff, 6000), 5450, 'the fee they paid is taken to be still in the price');
  assert.equal(paidFor(tenOff, 10000, 500), 9250, 'an event that is added later costs its price');
  assert.equal(differenceAfter(tenOff, { cents: 8000, feeCents: 500 }, { cents: 6000, feeCents: 500 }, NOTHING_EARLIER), -1800, '$18 can go back, never a part of the fee');
  // A payment from before the rule has no fixedCents: the code took its share off everything, and that still adds up.
  const before: TournamentMoney = { listCents: 8000, paidCents: 7200, leftCents: 7200, gymdesk: false, back: null };
  assert.deepEqual([paidFor(before, 6000), paidFor(before, 6000, 500)], [5400, 5400]);
  // A code bigger than the events: only the fee was paid.
  const onlyFee: TournamentMoney = { listCents: 6000, paidCents: 500, leftCents: 500, gymdesk: false, back: null, fixedCents: 500 };
  assert.deepEqual([paidFor(onlyFee, 6000, 500), paidFor(onlyFee, 8000, 500)], [500, 2500]);
});

test('5. ATA Regional, two children of one family: one fee each, and a child on Athlete Development pays it too', () => {
  const rules = presetRules('regional');
  const older = signUp(rules, 'member', 'advanced', 'base', ['forms', 'combat']);
  const younger = signUp(rules, 'member', 'beginner', 'base', ['forms']);
  assert.deepEqual([feeLines(older), feeLines(younger), older.totalCents + younger.totalCents], [[500], [500], 8000 + 6000]);
  const adp = signUp(rules, 'adp', 'advanced', 'base', ['forms', 'combat']);
  assert.deepEqual([feeLines(adp), adp.totalCents], [[500], 8000]);
});

test('6. signed up before the Regional had the fee: a change later never brings one, and a paid sign-up never gets one', () => {
  const today = presetRules('regional');
  const then = presetRules('regional');
  then.fee = null;
  const early = signUp(then, 'member', 'advanced', 'base', ['forms', 'sparring']);
  assert.deepEqual([early.totalCents, feeLines(early)], [5500, []]);
  const after = changeTo(early, today, ['forms', 'sparring', 'combat']);
  assert.deepEqual([after.totalCents, feeLines(after), after.rules.fee], [7500, [], null], '$20 for the extra event and no $5');
  assert.equal(differenceAfter(paidInFull(5500), early.totalCents, after.totalCents, NOTHING_EARLIER), 2000);
  assert.deepEqual(feeLines(changeTo(after, today, ['forms', 'sparring', 'combat', 'creative_forms'])), [], 'and it stays that way with the next change');
  assert.deepEqual(feeLines(signUp(today, 'member', 'advanced', 'base', ['forms', 'sparring'])), [500], 'somebody who signs up now pays it');

  // Paid for in the old system, or at the price the event had then, before any events were picked. When staff pick
  // the events, that is not a first sign-up: no fee, and nothing is owed for one.
  assert.equal(noFeeAfterPaid(today).fee, null);
  const picked = signUp(noFeeAfterPaid(today), 'member', 'advanced', 'base', ['forms', 'sparring']);
  assert.deepEqual([picked.totalCents, feeLines(picked), differenceAfter(paidInFull(5500), null, picked.totalCents, NOTHING_EARLIER)], [5500, [], 0]);
  assert.deepEqual(feeLines(changeTo(picked, today, ['forms', 'sparring', 'combat'])), [], 'nor with a change after that');
  // Every other kind of fee is left as staff set it.
  const each = { ...today, fee: { ...today.fee!, per: 'event' as const } };
  assert.deepEqual([noFeeAfterPaid(oldFee()).fee, noFeeAfterPaid(each).fee, noFeeAfterPaid(presetRules('invitational')).fee], [OLD_FEE, each.fee, null]);
});

test('6. signed up at an Invitational while it had the fee next to extra events: the fee is gone for later changes, and one that was paid stays as agreed', () => {
  const today = presetRules('invitational');
  const early = signUp(oldFee(), 'member', 'advanced', 'traditional', ['forms', 'sparring']);
  assert.deepEqual([early.totalCents, feeLines(early), early.rules.fee?.when], [6000, [], 'extras']);
  const after = changeTo(early, today, ['forms', 'sparring', 'combat']);
  assert.deepEqual([after.totalCents, feeLines(after), after.rules.fee], [8000, [], null], '$20 for the extra event and no $5');
  assert.equal(differenceAfter(paidInFull(6000), early.totalCents, after.totalCents, NOTHING_EARLIER), 2000);
  assert.deepEqual(feeLines(changeTo(after, today, ['forms', 'sparring', 'combat', 'creative_forms'])), []);

  // Somebody who paid the $5 then keeps the sign-up they agreed to. Nothing is added and nothing is given back by
  // itself: the fee stays once while they have an extra event, and goes with the last one, as it always did.
  const had = signUp(oldFee(), 'member', 'advanced', 'traditional', ['forms', 'combat']);
  assert.deepEqual([had.totalCents, feeLines(had)], [8500, [500]]);
  const [same, two, none] = [['forms', 'combat'], ['forms', 'combat', 'creative_forms'], ['forms']].map(events => changeTo(had, today, events));
  assert.deepEqual([same.totalCents, feeLines(same), two.totalCents, feeLines(two), none.totalCents, feeLines(none)], [8500, [500], 10500, [500], 6000, []]);
  assert.equal(differenceAfter(paidInFull(8500), had.totalCents, same.totalCents, NOTHING_EARLIER), 0, 'no new balance and no surprise credit');

  // A tournament that staff left on the fee next to extra events works as it always did.
  const late = changeTo(early, oldFee(), ['forms', 'sparring', 'combat']);
  assert.deepEqual([late.totalCents, feeLines(late)], [8500, [500]]);
});

test('7. a 2-tournament package: none at a Regional, no fee at the Invitational, and a fee for each person is one for both dates', () => {
  assert.equal(presetRules('regional').package, null);
  const rules = presetRules('invitational');
  const pack = signUp(rules, 'member', 'advanced', 'traditional', ['forms', 'combat'], true);
  assert.deepEqual(pack.lines, [{ label: 'Traditional, 2-Invitational Package (free jersey)', cents: 12000 }, { label: 'Extra event: Combat Weapons, both dates', cents: 4000 }]);
  assert.equal(signUp(rules, 'visiting', 'beginner', 'tigers_beginners', ['forms'], true).totalCents, 8000);
  // Staff give a tournament with a package the fee for each person by hand: the package is one sign-up, so one fee.
  const byHand: TournamentRules = { ...presetRules('invitational'), fee: { ...ATA_FEE, who: ['member', 'visiting'] } };
  assert.deepEqual(signUp(byHand, 'member', 'advanced', 'traditional', ['forms', 'combat'], true).lines.at(-1), ATA_LINE);
  assert.equal(signUp(byHand, 'member', 'advanced', 'traditional', ['forms', 'combat'], true).totalCents, 16500);
  assert.equal(signUp(oldFee(), 'member', 'beginner', 'tigers_beginners', ['forms'], true).totalCents, 8000, 'a fee next to extra events: no extra event, no fee');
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
