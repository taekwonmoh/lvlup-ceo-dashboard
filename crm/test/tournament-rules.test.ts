/** The owner's fee sheet, every line of it, to the cent. No database and no network. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CrmError } from '../src/errors.ts';
import { agree, type Facts } from '../src/tournament-entries.ts';
import { differenceAfter, keepPaidFee, noLateFee, rulesForChange, type TournamentMoney } from '../src/tournament-money.ts';
import {
  BELTS, cleanRules, fromCents, groupsFor, levelFor, LEVELS, presetRules, PRESETS, priceEntry, suggestGroup, type Level, type Preset, type TournamentRules, type Who,
} from '../src/tournament-rules.ts';

const SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest'];
const cost = (rules: TournamentRules | Preset, who: Who, level: Level | null, group: string, events: string[], pack = false) =>
  priceEntry(typeof rules === 'string' ? presetRules(rules) : rules, { who, level }, { group, events, package: pack });
const total = (...args: Parameters<typeof cost>) => cost(...args).totalCents;
const code = (run: () => unknown): string => { try { run(); } catch (err) { return (err as CrmError).code; } return 'no refusal'; };
const EXTRAS = ['combat', 'creative_forms', 'creative_weapons', 'xtreme_forms', 'xtreme_weapons'];
/** The fee as it was until Dec 28, 2026: only next to extra events. A tournament can still be set to it. */
const oldFee = (): TournamentRules => { const rules = presetRules('invitational'); rules.fee = { ...rules.fee!, when: 'extras' }; return rules; };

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
    // Athlete Development students pay no processing fee. Everybody else pays one $5 fee with the sign-up.
    const fee = who === 'adp' ? 0 : 500;
    assert.equal(total('invitational', who, 'beginner', 'tigers_beginners', ['forms']), 4000 + fee);
    assert.equal(total('invitational', who, 'tigers', 'tigers_beginners', ['forms', 'weapons'], true), 8000 + fee);
    assert.equal(total('invitational', who, 'advanced', 'traditional', base), 6000 + fee, 'the fee is there without an extra event too');
    assert.equal(total('invitational', who, 'intermediate', 'traditional', base, true), 12000 + fee, 'one fee for the two dates of a package');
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
  assert.equal(total('invitational', 'visiting', 'advanced', 'traditional', ['forms']), 6500);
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
  assert.equal(total('invitational', 'member', 'advanced', 'traditional', ['forms']), 6500, 'only for Athlete Development, and the $5 fee comes with the one event');
  assert.equal(total('regional', 'adp', 'advanced', 'base', ['forms']), 5500, 'a Regional has one base price');
});

test('Tiger Leaders spar, and one or all of Creative and Xtreme are $10 together', () => {
  const four = EXTRAS.slice(1);
  for (const who of ['member', 'adp'] as const) {
    // The one $5 fee of the sign-up. The add-on never brings another one.
    const fee = who === 'adp' ? 0 : 500;
    assert.equal(total('invitational', who, 'tiger_leaders', 'tiger_leaders', ['forms', 'weapons', 'sparring']), 4000 + fee);
    for (let n = 1; n <= four.length; n += 1) {
      assert.equal(total('invitational', who, 'tiger_leaders', 'tiger_leaders', ['forms', ...four.slice(0, n)]), 5000 + fee, 'and no second $5 fee for the add-on');
      assert.equal(total('invitational', who, 'tiger_leaders', 'tiger_leaders', ['forms', ...four.slice(0, n)], true), 10000 + fee, '$10 at each tournament');
      assert.equal(total(oldFee(), who, 'tiger_leaders', 'tiger_leaders', ['forms', ...four.slice(0, n)]), 5000, 'only next to extra events: an add-on brings no fee');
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
  // "From": the lowest price somebody can really pay. A fee that comes with the first event is in it.
  assert.deepEqual([fromCents(presetRules('invitational'), ['member']), fromCents(presetRules('invitational'), ['visiting']), fromCents(presetRules('invitational'), ['adp'])], [4500, 4500, 4000]);
  assert.deepEqual([fromCents(oldFee(), ['member']), fromCents(oldFee(), ['visiting'])], [4000, 4000], 'a fee next to extra events is not in the lowest price');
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

test('the older rule is still there for a tournament: one $5 fee only next to extra events', () => {
  const base = ['forms', 'weapons', 'sparring'];
  assert.deepEqual(cleanRules(JSON.parse(JSON.stringify(oldFee())), SCHOOLS).fee, { name: 'Processing fee', cents: 500, who: ['member', 'visiting'], when: 'extras', per: 'sign_up', keep: false }, 'staff can save it');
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
// The owner's rule of Dec 28, 2026: one $5 fee for each person, with the first event they sign up for.
// ---------------------------------------------------------------------------

const facts = (who: Who, level: Level): Facts => ({ who, level, belt: null, beltName: null, unsure: false, goNinja: false });
const signUp = (rules: TournamentRules, who: Who, level: Level, group: string, events: string[], pack = false) =>
  agree(rules, facts(who, level), { group, events, package: pack, jerseySize: pack ? 'Youth M' : null }, { partner: pack ? { id: 'p', name: 'Spring Invitational', startsOn: null } : null });
const feeLines = (entry: { lines: Array<{ label: string; cents: number }> }) => entry.lines.filter(line => line.label.startsWith('Processing fee')).map(line => line.cents);
const paidInFull = (cents: number): TournamentMoney => ({ listCents: cents, paidCents: cents, leftCents: cents, gymdesk: false, back: null });
const NOTHING_EARLIER = { open: 0, collected: 0 };

test('1 and 2. the first sign-up has one $5 fee, with one event in the price or with extra events', () => {
  const rules = presetRules('invitational');
  assert.deepEqual(rules.fee, { name: 'Processing fee', cents: 500, who: ['member', 'visiting'], when: 'always', per: 'sign_up', keep: false });
  assert.deepEqual(cost(rules, 'member', 'beginner', 'tigers_beginners', ['forms']), { lines: [{ label: 'Tigers & Beginners', cents: 4000 }, { label: 'Processing fee', cents: 500 }], totalCents: 4500, keepCents: 0 });
  assert.deepEqual(cost(rules, 'member', 'advanced', 'traditional', ['sparring']).lines, [{ label: 'Traditional', cents: 6000 }, { label: 'Processing fee', cents: 500 }], 'whatever the one event is');
  assert.deepEqual(cost(rules, 'visiting', 'advanced', 'traditional', ['forms', 'combat', 'creative_forms']), {
    lines: [{ label: 'Traditional', cents: 6000 }, { label: 'Extra event: Combat Weapons', cents: 2000 }, { label: 'Extra event: Creative Forms', cents: 2000 }, { label: 'Processing fee', cents: 500 }], totalCents: 10500, keepCents: 0,
  }, 'two extra events, and still one fee');
  for (let n = 1; n <= 8; n += 1) assert.deepEqual(feeLines(cost(rules, 'member', 'advanced', 'traditional', rules.events.slice(0, n).map(event => event.key))), [500], `${n} events`);
});

test('3. adding or swapping an event later never adds the fee a second time', () => {
  const today = presetRules('invitational');
  const first = signUp(today, 'member', 'advanced', 'traditional', ['forms']);
  assert.deepEqual([first.totalCents, feeLines(first)], [6500, [500]]);
  const paid = paidInFull(first.totalCents);
  // One more event in the price, then an extra event, then another extra in place of it, then both extras.
  const steps: Array<[string[], number]> = [[['forms', 'sparring'], 6500], [['forms', 'sparring', 'combat'], 8500], [['forms', 'sparring', 'creative_forms'], 8500], [['forms', 'sparring', 'combat', 'creative_forms'], 10500], [['forms'], 6500]];
  let before = first;
  for (const [events, cents] of steps) {
    const choice = { group: 'traditional', events, package: false, jerseySize: null };
    const after = agree(noLateFee(rulesForChange(before.rules, today, choice), today, before), facts('member', 'advanced'), choice, { partner: null, staff: { reason: 'They asked' } });
    assert.deepEqual([after.totalCents, feeLines(after)], [cents, [500]], events.join());
    // What they owe for the change is the price of the events and nothing else.
    assert.equal(differenceAfter(paidInFull(before.totalCents), before.totalCents, after.totalCents, NOTHING_EARLIER), cents - before.totalCents, events.join());
    before = after;
  }
  assert.equal(differenceAfter(paid, first.totalCents, 8500, NOTHING_EARLIER), 2000, 'one extra event later: $20, and no second $5');
});

test('4. a refund: the fee goes back with the rest, or stays when the tournament keeps it', () => {
  const back = presetRules('invitational');
  const gone = signUp(back, 'member', 'advanced', 'traditional', ['forms', 'combat']);
  assert.deepEqual([gone.totalCents, gone.keepCents], [8500, 0], 'canceled and refunded, all $85 can go back');
  const kept = presetRules('invitational');
  kept.fee = { ...kept.fee!, keep: true };
  const stays = signUp(kept, 'member', 'advanced', 'traditional', ['forms', 'combat']);
  assert.deepEqual([stays.totalCents, stays.keepCents, feeLines(stays)], [8500, 500, [500]], 'the $5 is the part that is not given back');
  // An extra event comes off after it was paid: the $20 goes back, and the fee that is kept stays on the sign-up once.
  const choice = { group: 'traditional', events: ['forms'], package: false, jerseySize: null };
  const less = keepPaidFee(agree(rulesForChange(stays.rules, kept, choice), facts('member', 'advanced'), choice, { partner: null, staff: { reason: 'They asked' } }), stays.keepCents);
  assert.deepEqual([less.totalCents, less.keepCents, feeLines(less)], [6500, 500, [500]]);
  assert.equal(differenceAfter(paidInFull(8500), 8500, less.totalCents, NOTHING_EARLIER), -2000);
});

test('5. two children of one family: one fee each', () => {
  const rules = presetRules('invitational');
  const older = signUp(rules, 'member', 'advanced', 'traditional', ['forms', 'combat']);
  const younger = signUp(rules, 'member', 'beginner', 'tigers_beginners', ['forms']);
  assert.deepEqual([feeLines(older), feeLines(younger), older.totalCents + younger.totalCents], [[500], [500], 8500 + 4500]);
  const adp = signUp(rules, 'adp', 'advanced', 'traditional', ['forms', 'combat']);
  assert.deepEqual([feeLines(adp), adp.totalCents], [[], 7500], 'a sibling on Athlete Development pays none, as before');
});

test('6. signed up under the older rule with no fee: a change later never brings one', () => {
  const today = presetRules('invitational');
  const early = signUp(oldFee(), 'member', 'advanced', 'traditional', ['forms', 'sparring']);
  assert.deepEqual([early.totalCents, feeLines(early), early.rules.fee?.when], [6000, [], 'extras']);
  const choice = { group: 'traditional', events: ['forms', 'sparring', 'combat'], package: false, jerseySize: null };
  const after = agree(noLateFee(rulesForChange(early.rules, today, choice), today, early), facts('member', 'advanced'), choice, { partner: null, staff: { reason: 'They asked' } });
  assert.deepEqual([after.totalCents, feeLines(after), after.rules.fee], [8000, [], null], '$20 for the extra event and no $5');
  assert.equal(differenceAfter(paidInFull(6000), early.totalCents, after.totalCents, NOTHING_EARLIER), 2000);
  // And it stays that way with the next change.
  const more = { ...choice, events: [...choice.events, 'creative_forms'] };
  assert.deepEqual(feeLines(agree(noLateFee(rulesForChange(after.rules, today, more), today, after), facts('member', 'advanced'), more, { partner: null, staff: { reason: 'They asked' } })), []);

  // Somebody who paid the fee under the older rule keeps what they agreed to: it stays once, and goes when the extra events go.
  const had = signUp(oldFee(), 'member', 'advanced', 'traditional', ['forms', 'combat']);
  assert.deepEqual([had.totalCents, feeLines(had)], [8500, [500]]);
  const two = { group: 'traditional', events: ['forms', 'combat', 'creative_forms'], package: false, jerseySize: null };
  const none = { ...two, events: ['forms'] };
  const price = (pick: typeof two) => agree(noLateFee(rulesForChange(had.rules, today, pick), today, had), facts('member', 'advanced'), pick, { partner: null, staff: { reason: 'They asked' } });
  assert.deepEqual([price(two).totalCents, feeLines(price(two)), price(none).totalCents, feeLines(price(none))], [10500, [500], 6000, []]);

  // A tournament that staff left on the older rule works as it always did.
  const still = oldFee();
  const late = agree(noLateFee(rulesForChange(early.rules, still, choice), still, early), facts('member', 'advanced'), choice, { partner: null, staff: { reason: 'They asked' } });
  assert.deepEqual([late.totalCents, feeLines(late)], [8500, [500]]);
});

test('7. a 2-tournament package is one sign-up: one fee for both dates', () => {
  const rules = presetRules('invitational');
  const pack = signUp(rules, 'member', 'advanced', 'traditional', ['forms', 'combat'], true);
  assert.deepEqual(pack.lines, [
    { label: 'Traditional, 2-Invitational Package (free jersey)', cents: 12000 }, { label: 'Extra event: Combat Weapons, both dates', cents: 4000 }, { label: 'Processing fee', cents: 500 },
  ]);
  assert.equal(signUp(rules, 'member', 'beginner', 'tigers_beginners', ['forms'], true).totalCents, 8500);
  assert.equal(signUp(oldFee(), 'member', 'beginner', 'tigers_beginners', ['forms'], true).totalCents, 8000, 'the older rule: no extra event, no fee');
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
