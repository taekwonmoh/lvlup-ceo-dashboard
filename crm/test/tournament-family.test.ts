/** The family price of a tournament: the amounts, who never gets it, and that it is never more than the usual price. No database. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { agree, choiceOf, entryView, personView, type Facts } from '../src/tournament-entries.ts';
import { familyTurns } from '../src/tournament-family.ts';
import { rulesForChange } from '../src/tournament-money.ts';
import {
  cleanRules, familyPriced, priceEntry, presetRules, rulesView, withFamilyPrice, LEVELS, WHO, type Choice, type Level, type TournamentRules, type Who,
} from '../src/tournament-rules.ts';

const SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest'];
const third = () => withFamilyPrice(presetRules('invitational'), true);
const price = (rules: TournamentRules, who: Who, level: Level, choice: Partial<Choice> & { group: string; events: string[] }) =>
  priceEntry(rules, { who, level }, { package: false, ...choice });
const total = (...args: Parameters<typeof price>) => price(...args).totalCents;
const lines = (...args: Parameters<typeof price>) => price(...args).lines.map(line => [line.label, line.cents]);

test('the Invitational set has the amounts of the old system: $25 and $35, $10 for each extra event, and twice that for the package', () => {
  const rules = presetRules('invitational');
  assert.deepEqual(rules.family, { from: 3, extra: { oneCents: 1000, packageCents: 2000 } });
  assert.deepEqual(rules.groups.map(group => [group.key, group.oneCents, group.packageCents, group.family]), [
    ['tigers_beginners', 4000, 8000, { oneCents: 2500, packageCents: 5000 }], ['tiger_leaders', 4000, 8000, { oneCents: 2500, packageCents: 5000 }],
    ['traditional', 6000, 12000, { oneCents: 3500, packageCents: 7000 }]]);
  assert.equal(familyPriced(rules), false, 'the rules of a tournament are never marked: only one sign-up is');
});

test('the third person of a family: Tigers and Beginners $25, Tiger Leaders $25, Traditional and Athlete Development $35, each extra event $10', () => {
  const rules = third();
  assert.deepEqual(lines(rules, 'member', 'beginner', { group: 'tigers_beginners', events: ['forms', 'weapons'] }), [['Tigers & Beginners, 3rd family member price', 2500]]);
  assert.deepEqual(lines(rules, 'member', 'tigers', { group: 'tigers_beginners', events: ['forms'], package: true }), [['Tigers & Beginners, 2-Invitational Package (free jersey), 3rd family member price', 5000]]);
  assert.equal(total(rules, 'member', 'intermediate', { group: 'traditional', events: ['forms', 'sparring'] }), 3500);
  assert.equal(total(rules, 'member', 'advanced', { group: 'traditional', events: ['forms'], package: true }), 7000);
  assert.equal(total(rules, 'adp', 'advanced', { group: 'traditional', events: ['forms', 'weapons'] }), 3500, 'Athlete Development base');
  assert.equal(total(rules, 'adp', 'advanced', { group: 'traditional', events: ['forms', 'weapons'], package: true }), 7000);
  // Extra events: $10 in place of $15 for Athlete Development and $20 for the others. $20 in place of $30 and $40 for both dates.
  assert.deepEqual(lines(rules, 'member', 'advanced', { group: 'traditional', events: ['forms', 'combat', 'xtreme_forms'] }), [
    ['Traditional, 3rd family member price', 3500], ['Extra event: Combat Weapons, 3rd family member price', 1000], ['Extra event: Xtreme Forms, 3rd family member price', 1000]]);
  assert.equal(total(rules, 'adp', 'advanced', { group: 'traditional', events: ['forms', 'weapons', 'combat'] }), 4500);
  assert.deepEqual(lines(rules, 'adp', 'advanced', { group: 'traditional', events: ['forms', 'weapons', 'combat'], package: true }), [
    ['Traditional, 2-Invitational Package (free jersey), 3rd family member price', 7000], ['Extra event: Combat Weapons, both dates, 3rd family member price', 2000]]);
  assert.equal(total(rules, 'member', 'advanced', { group: 'traditional', events: ['forms', 'combat'], package: true }), 9000);
});

test('Tiger Leaders: the group is $25, and the add-on stays $10 for one or all, $20 for both dates', () => {
  const rules = third();
  assert.deepEqual(lines(rules, 'member', 'tiger_leaders', { group: 'tiger_leaders', events: ['forms', 'sparring', 'creative_forms', 'xtreme_weapons'] }), [
    ['Tiger Leaders, 3rd family member price', 2500], ['Add-on: Creative Forms, Xtreme Weapons', 1000]]);
  assert.deepEqual(lines(rules, 'adp', 'tiger_leaders', { group: 'tiger_leaders', events: ['forms', 'creative_forms'], package: true }), [
    ['Tiger Leaders, 2-Invitational Package (free jersey), 3rd family member price', 5000], ['Add-on: Creative Forms, both dates', 2000]]);
});

test('Athlete Development with one event: the lower one of the two prices, never more than without the family price', () => {
  const [usual, family] = [presetRules('invitational'), third()];
  // Their own price for one event is $40 and $80. The family price of the group is $35 and $70, so that is what the third one pays.
  assert.equal(total(usual, 'adp', 'advanced', { group: 'traditional', events: ['combat'] }), 4000);
  assert.deepEqual(lines(family, 'adp', 'advanced', { group: 'traditional', events: ['combat'] }), [['Traditional, one event, 3rd family member price', 3500]]);
  assert.equal(total(family, 'adp', 'advanced', { group: 'traditional', events: ['forms'], package: true }), 7000);
  // A family price that is more than the price for one event leaves that price alone, and says nothing about a family price.
  const dear = third();
  dear.groups[2].family = { oneCents: 4500, packageCents: 9000 };
  assert.deepEqual(lines(dear, 'adp', 'advanced', { group: 'traditional', events: ['combat'] }), [['Traditional, one event', 4000]]);
  assert.deepEqual(lines(dear, 'adp', 'advanced', { group: 'traditional', events: ['forms'], package: true }), [['Traditional, one event, 2-Invitational Package (free jersey)', 8000]]);
  assert.equal(total(dear, 'adp', 'advanced', { group: 'traditional', events: ['forms', 'weapons'] }), 4500);
});

test('every choice anybody can make costs the same or less with the family price, and the same for a visiting school', () => {
  const sets: TournamentRules[] = [presetRules('invitational')];
  // Prices staff could type: a family price above the price, none for one group, none for extra events, and a dearer extra event.
  const odd = presetRules('invitational');
  odd.groups[0].family = { oneCents: 9000, packageCents: null };
  odd.groups[1].family = null;
  odd.family = { from: 3, extra: { oneCents: 1700, packageCents: 9900 } };
  sets.push(odd, { ...presetRules('invitational'), family: { from: 3, extra: null } });
  let checked = 0;
  for (const rules of sets) {
    for (const group of rules.groups) {
      const all = [...group.included, ...group.extras];
      const picks = [all.slice(0, 1), all.slice(-1), all.slice(0, 2), all.slice(0, 4), all];
      for (const who of WHO) for (const level of LEVELS) for (const events of picks) for (const both of [false, true]) {
        const choice = { group: group.key, events, package: both };
        const usual = priceEntry(rules, { who, level }, choice, true);
        const family = priceEntry(withFamilyPrice(rules, true), { who, level }, choice, true);
        assert.ok(family.totalCents <= usual.totalCents, `${group.key} ${who} ${events} ${both}`);
        if (who === 'visiting') assert.deepEqual(family, usual, 'a visiting school never has a family price');
        if (family.totalCents === usual.totalCents) assert.deepEqual(family.lines, usual.lines, 'and no line says family price when nothing is lower');
        checked += 1;
      }
    }
  }
  assert.ok(checked > 500);
});

test('the Intra-School and the ATA Regional have no family price, and marking a sign-up changes nothing there', () => {
  for (const preset of ['intra_school', 'regional'] as const) {
    const rules = presetRules(preset);
    assert.equal(rules.family, null);
    assert.equal(withFamilyPrice(rules, true), rules);
    assert.ok(rules.groups.every(group => group.family == null));
  }
});

test('rules saved before there was a family price: the same prices as ever, for a new sign-up and for a change', () => {
  const old = presetRules('invitational') as any;
  delete old.family;
  for (const group of old.groups) delete group.family;
  const usual = presetRules('invitational');
  const choice = { group: 'traditional', events: ['forms', 'combat'], package: true };
  assert.deepEqual(priceEntry(old, { who: 'member', level: 'advanced' }, choice), priceEntry(usual, { who: 'member', level: 'advanced' }, choice));
  assert.equal(withFamilyPrice(old, true), old, 'nothing to mark');
  assert.deepEqual(familyTurns(old, 5, ['member', 'adp']), [false, false], 'and nobody is counted as the third');
  const facts: Facts = { who: 'member', level: 'advanced', belt: 'red', beltName: 'Red', unsure: false, goNinja: false };
  const entry = agree(old, facts, choiceOf({ group: 'traditional', events: ['forms'] }), { partner: null, family: true });
  assert.deepEqual([entry.totalCents, familyPriced(entry.rules), 'familyPrice' in entryView(entry)], [6000, false, false]);
  assert.equal('familyPrice' in rulesView(old, old.groups, 'member', null), false);
  // Saved again from the staff page, they still have none.
  const again = cleanRules(old, SCHOOLS);
  assert.deepEqual([again.family, again.groups.map(group => group.family)], [null, [null, null, null]]);
});

test('who is the third: two others at the usual price, in the order they are named, and never a visitor', () => {
  const rules = presetRules('invitational');
  assert.deepEqual(familyTurns(rules, 0, ['member', 'adp', 'member', 'member']), [false, false, true, true], 'one payment for four: the third and the fourth');
  assert.deepEqual(familyTurns(rules, 1, ['member', 'member']), [false, true]);
  assert.deepEqual(familyTurns(rules, 2, ['member']), [true]);
  assert.deepEqual(familyTurns(rules, 5, ['visiting']), [false]);
  assert.deepEqual(familyTurns({ family: { from: 2, extra: null } }, 0, ['member', 'member']), [false, true], 'a tournament can start it with the second');
  assert.deepEqual(familyTurns({ family: null }, 9, ['member']), [false]);
});

test('the price is kept with the sign-up: a change later, and a group or an event added later, use the same family price', () => {
  const today = presetRules('invitational');
  const facts: Facts = { who: 'member', level: 'advanced', belt: 'red', beltName: 'Red', unsure: false, goNinja: false };
  const entry = agree(today, facts, choiceOf({ group: 'traditional', events: ['forms'] }), { partner: null, family: true });
  assert.deepEqual([entry.totalCents, familyPriced(entry.rules), (entryView(entry) as { familyPrice?: true }).familyPrice, familyPriced(today)], [3500, true, true, false]);
  assert.ok(!('rules' in entryView(entry)));
  // More events later, with no word about the family: priced from the rules kept with the sign-up.
  const more = choiceOf({ group: 'traditional', events: ['forms', 'combat'] });
  const after = agree(rulesForChange(entry.rules, today, more), facts, more, { partner: null, staff: { reason: 'Asked' } });
  assert.deepEqual([after.totalCents, familyPriced(after.rules)], [4500, true]);
  // The tournament drops the family price and makes everything dearer: this sign-up keeps what it agreed to.
  const dearer = presetRules('invitational');
  dearer.family = null;
  dearer.groups[2].oneCents = 9000;
  dearer.events.push({ key: 'board', name: 'Board Breaking' });
  dearer.groups[2].extras.push('board');
  const board = choiceOf({ group: 'traditional', events: ['forms', 'board'] });
  const later = agree(rulesForChange(entry.rules, dearer, board), facts, board, { partner: null, staff: { reason: 'Asked' } });
  assert.deepEqual(later.lines.map(line => [line.label, line.cents]), [['Traditional, 3rd family member price', 3500], ['Extra event: Board Breaking, 3rd family member price', 1000]]);
  // Staff take it away, or give it, with the reason of that change.
  const off = agree(entry.rules, facts, more, { partner: null, staff: { reason: 'Other family account' }, family: false });
  assert.deepEqual([off.totalCents, familyPriced(off.rules), 'familyPrice' in entryView(off)], [8000, false, false]);
  const on = agree(off.rules, facts, more, { partner: null, staff: { reason: 'Same household' }, family: true });
  assert.equal(on.totalCents, 4500);
  // Never for a visiting school, whatever is asked.
  const guest = agree(today, { ...facts, who: 'visiting' }, choiceOf({ group: 'traditional', events: ['forms'] }), { partner: null, family: true });
  assert.deepEqual([guest.totalCents, familyPriced(guest.rules)], [6000, false]);
});

test('the form of the third one shows the prices that are charged, and the form of the others shows theirs', () => {
  const rules = presetRules('invitational');
  const partner = { id: 'x', name: 'Spring Invitational', startsOn: '2027-04-10' };
  const facts: Facts = { who: 'adp', level: 'advanced', belt: 'red', beltName: 'Red', unsure: false, goNinja: false };
  const usual = personView({ rules, open: true, partner }, facts);
  assert.deepEqual([usual.groups[0].oneCents, usual.groups[0].packageCents, usual.groups[0].oneEvent, usual.extraCents, usual.extraPackageCents, 'familyPrice' in usual], [6000, 12000, { oneCents: 4000, packageCents: 8000 }, 1500, 3000, false]);
  const view = personView({ rules: withFamilyPrice(rules, true), open: true, partner }, facts) as any;
  assert.deepEqual([view.groups[0].oneCents, view.groups[0].packageCents, view.groups[0].oneEvent, view.extraCents, view.extraPackageCents], [3500, 7000, { oneCents: 3500, packageCents: 7000 }, 1000, 2000]);
  assert.deepEqual([view.groups[0].fullCents, view.groups[0].fullPackageCents, view.familyPrice], [6000, 12000, { name: '3rd family member price', from: 3 }]);
  // Every price on the form is the one priceEntry() charges.
  for (const both of [false, true]) {
    const one = priceEntry(withFamilyPrice(rules, true), facts, { group: 'traditional', events: ['forms'], package: both });
    const two = priceEntry(withFamilyPrice(rules, true), facts, { group: 'traditional', events: ['forms', 'weapons', 'combat'], package: both });
    assert.equal(one.totalCents, both ? view.groups[0].oneEvent.packageCents : view.groups[0].oneEvent.oneCents);
    assert.equal(two.totalCents, (both ? view.groups[0].packageCents : view.groups[0].oneCents) + (both ? view.extraPackageCents : view.extraCents));
  }
});

test('staff type the family price: it is saved as typed, a page can never mark it as given, and one above the price is refused', () => {
  const typed = presetRules('invitational') as any;
  typed.family = { from: 3, extra: { oneCents: 1200, packageCents: 2400 }, applied: true };
  typed.groups[0].family = { oneCents: 2000, packageCents: 4500 };
  typed.groups[1].family = null;
  const saved = cleanRules(typed, SCHOOLS);
  assert.deepEqual(saved.family, { from: 3, extra: { oneCents: 1200, packageCents: 2400 } });
  assert.deepEqual(saved.groups.map(group => group.family), [{ oneCents: 2000, packageCents: 4500 }, null, { oneCents: 3500, packageCents: 7000 }]);
  assert.deepEqual(cleanRules(presetRules('invitational'), SCHOOLS), presetRules('invitational'), 'the ready-made set passes as it is');
  // The package has no family price when the box is empty.
  typed.groups[0].family = { oneCents: 2000, packageCents: null };
  assert.equal(cleanRules(typed, SCHOOLS).groups[0].family!.packageCents, null);
  assert.equal(priceEntry(withFamilyPrice(cleanRules(typed, SCHOOLS), true), { who: 'member', level: 'beginner' }, { group: 'tigers_beginners', events: ['forms'], package: true }).totalCents, 8000);
  // Turned off: the prices of the groups go with it.
  typed.family = null;
  assert.deepEqual(cleanRules(typed, SCHOOLS).groups.map(group => group.family), [null, null, null]);
  const refused = (change: (rules: any) => void) => {
    const rules = presetRules('invitational') as any;
    change(rules);
    try { cleanRules(rules, SCHOOLS); } catch (err: any) { return err.message as string; }
    return null;
  };
  assert.match(refused(rules => { rules.groups[0].family.oneCents = 4100; })!, /Tigers & Beginners: the family price is more than the price/);
  assert.match(refused(rules => { rules.groups[2].family.packageCents = 12001; })!, /Traditional: the family price is more than the price/);
  assert.match(refused(rules => { rules.groups[0].family.oneCents = '25'; })!, /family price: enter a price/);
  assert.match(refused(rules => { rules.family.from = 1; })!, /from the 2nd to the 9th/);
  assert.match(refused(rules => { rules.family.extra.oneCents = -1; })!, /Extra event at the family price/);
  assert.equal(refused(rules => { rules.family.extra = null; }), null, 'no family price for extra events is fine');
});
