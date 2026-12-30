/**
 * What a tournament costs. Rules and a person in, a price with every line of it out.
 *
 * Nothing here reads a database. The price a family is shown, the price that is charged, the price
 * staff see, and the difference after a change all come from priceEntry(), so they cannot disagree.
 *
 * The rules of one tournament are saved as data (tournament_rules, migration 267). The three sets at the
 * bottom are the owner's fee sheet and his answers of Dec 26, 2026. Staff start from one and can change anything in it.
 *
 * The ATA sign-up fee, by the owner's rule of Dec 28, 2026. ATA's sign-up site charges the school $5 for each
 * person, and the school passes that on. So only an ATA tournament that LVLUP does not run has it: the Standard
 * ATA Regional set. LVLUP's own tournaments, the Invitational and the Intra-School, have no fee at all.
 * It is one for each person in a tournament, with the first event they sign up for, whatever that event is. It
 * is a line of the price of the sign-up, so more events, other events, or a later payment never add a second
 * one. That is `when: 'always', per: 'sign_up'`. Staff can still give a tournament the older kind of fee, only
 * next to extra events: `when: 'extras'`.
 *
 * His answers of the same day, later. The fee is not given back when a sign-up is refunded: `keep: true`. A promo
 * code never makes it smaller (event-checkout.ts takes the fee out of what a code can reduce). And a fee is for
 * money LVLUP collects. A tournament that families pay somewhere else, the host or the ATA site, has no fee from
 * LVLUP, whatever the saved rules say: feeCents() answers 0 there.
 *
 *   who     adp: on an Athlete Development plan (Legacy counts too). member: any other LVLUP student.
 *           visiting: another school. Read by the server, never sent by a page.
 *   level   tigers, tiger_leaders, beginner, intermediate, advanced. From the belt, and for Tiger Leaders from the plan.
 *   group   what they enter as. It says who it is for, what it costs, and which events come with it.
 *   extra   an event outside the group's own, with a price of its own for each `who`.
 *   add-on  extra events that cost one amount together, for one or all of them.
 *
 * The family price, the owner's rule of Dec 30, 2026, at the amounts the old system had. The third person of one
 * family in the same tournament, and everybody of that family after, pays less: a lower price for the group and a
 * lower price for each extra event. It is data like every other price: `family` on the rules (from which person,
 * and the extra event price) and `family` on each group. A tournament saved without it has no family price.
 * Never for a visiting school. An add-on stays as it is. It is never more than the price without it: each price
 * is the lower one of the two, so the lower price somebody already has for one event only is kept.
 * Who is "the third" is not decided here: tournament-family.ts counts, and marks the rules kept with that one
 * sign-up as `applied`. Every later price of that sign-up comes from those kept rules, so it stays the same.
 */
import { CrmError } from './errors.ts';

export const WHO = ['adp', 'member', 'visiting'] as const;
export type Who = (typeof WHO)[number];
export const WHO_NAMES: Record<Who, string> = { adp: 'Athlete Development students', member: 'Other LVLUP students', visiting: 'Visiting schools' };

export const LEVELS = ['tigers', 'tiger_leaders', 'beginner', 'intermediate', 'advanced'] as const;
export type Level = (typeof LEVELS)[number];
export const LEVEL_NAMES: Record<Level, string> = { tigers: 'Tigers', tiger_leaders: 'Tiger Leaders', beginner: 'Beginner', intermediate: 'Intermediate', advanced: 'Advanced' };

export const BELTS = ['white', 'orange', 'yellow', 'camo', 'green', 'purple', 'blue', 'brown', 'red', 'red_black', 'black'] as const;
export type Belt = (typeof BELTS)[number];
export const BELT_NAMES: Record<Belt, string> = {
  white: 'White', orange: 'Orange', yellow: 'Yellow', camo: 'Camo', green: 'Green', purple: 'Purple', blue: 'Blue', brown: 'Brown', red: 'Red', red_black: 'Red / Black', black: 'Black belt',
};

export const JERSEY_SIZES = ['Youth XS', 'Youth S', 'Youth M', 'Youth L', 'Youth XL', 'Adult S', 'Adult M', 'Adult L', 'Adult XL', 'Adult 2XL'];
export const PRESETS = ['intra_school', 'invitational', 'regional'] as const;
export type Preset = (typeof PRESETS)[number];
export const PRESET_NAMES: Record<Preset, string> = {
  intra_school: 'LVLUP Intra-School (Winter Warrior, Warrior Within)', invitational: 'LVLUP Invitational (Class A)', regional: 'Standard ATA Regional (Class A or B)',
};

export type TournamentEvent = { key: string; name: string };
/** Extra events of a group that cost one amount together, for one or all of them. */
export type AddOn = { events: string[]; oneCents: number; packageCents: number };
/** What these people pay when they compete in one event only. */
export type OneEvent = { who: Who[]; oneCents: number; packageCents: number | null };
/** What the third person of a family pays for a group. A package price of null: the package has no family price. */
export type FamilyPrice = { oneCents: number; packageCents: number | null };
export type TournamentGroup = {
  key: string;
  name: string;
  who: Who[];
  levels: Level[];
  /** Come with the price. They still check the ones they compete in. */
  included: string[];
  /** Cost more, one by one. */
  extras: string[];
  oneCents: number;
  /** Null: no package for this group. */
  packageCents: number | null;
  addOn: AddOn | null;
  oneEvent: OneEvent | null;
  /** Missing or null: this group has no family price. */
  family?: FamilyPrice | null;
};
export type ExtraPrice = { oneCents: number; packageCents: number };
export type TournamentRules = {
  preset: Preset | null;
  events: TournamentEvent[];
  groups: TournamentGroup[];
  extraPrices: Record<Who, ExtraPrice>;
  /**
   * A fee, or null for none. `when`: 'always' is with the first event of a sign-up, whatever it is.
   * 'extras' is only next to extra events. `per`: once for each person, or once for each event. `keep`: it stays
   * when the rest is given back. It is added only while LVLUP collects the money: see collectsHere().
   */
  fee: { name: string; cents: number; who: Who[]; when: 'extras' | 'always'; per: 'sign_up' | 'event'; keep: boolean } | null;
  package: { name: string; jersey: boolean; sizes: string[] } | null;
  levelOf: Record<Belt, Exclude<Level, 'tigers' | 'tiger_leaders'>>;
  /** Null until staff say so. `ata`: out of our region, so families register on the ATA site and never here. */
  paidTo: 'lvlup' | 'host' | 'ata' | null;
  /**
   * The family price. Missing or null: none, as before it existed. `from`: the person of a family it starts with
   * (3: the third). `extra`: what each extra event costs them. `applied` is only ever on the rules kept with one
   * sign-up, never on the rules of a tournament: that person has the family price.
   */
  family?: { from: number; extra: ExtraPrice | null; applied?: true } | null;
  /** Another school may sign up on the public link. */
  visitors: boolean;
  /** Which school takes a visitor's payment when the event is for every school. */
  visitorSchool: string | null;
};

export type Choice = { group: string; events: string[]; package: boolean };
export type Line = { label: string; cents: number };
export type Price = { lines: Line[]; totalCents: number; keepCents: number };

const no = (code: string, message: string, status = 409) => new CrmError(status, code, message);

export const usd = (cents: number) => '$' + (cents % 100 ? (cents / 100).toFixed(2) : String(cents / 100));

// ---------------------------------------------------------------------------
// Who may enter as what.
// ---------------------------------------------------------------------------

/** The level a belt means in this tournament. */
export function levelFor(rules: TournamentRules, belt: string | null): Level | null {
  if (belt === 'tigers' || belt === 'tiger_leaders') return belt;
  return (BELTS as readonly (string | null)[]).includes(belt) ? rules.levelOf[belt as Belt] : null;
}

/** The groups this person may enter. With no belt on file, every group for their plan, and staff look at it later. */
export function groupsFor(rules: TournamentRules, person: { who: Who; level: Level | null }): TournamentGroup[] {
  return rules.groups.filter(group => group.who.includes(person.who) && (!person.level || group.levels.includes(person.level)));
}

/** The group the page picks first. Null when nobody can tell. */
export function suggestGroup(rules: TournamentRules, person: { who: Who; level: Level | null }): string | null {
  const fits = groupsFor(rules, person);
  return fits.length && (person.level || fits.length === 1) ? fits[0].key : null;
}

export const eventNames = (rules: TournamentRules, keys: string[]): string[] =>
  rules.events.filter(event => keys.includes(event.key)).map(event => event.name);

// ---------------------------------------------------------------------------
// The price.
// ---------------------------------------------------------------------------

/** These rules are the ones kept with a sign-up that has the family price. */
export const familyPriced = (rules: Pick<TournamentRules, 'family'>): boolean => rules.family?.applied === true;
/** The same rules for somebody who has the family price, and for somebody who does not. Rules with no family price stay as they are. */
export const withFamilyPrice = (rules: TournamentRules, on: boolean): TournamentRules => {
  if (!rules.family || familyPriced(rules) === on) return rules;
  const { applied: _, ...family } = rules.family;
  return { ...rules, family: on ? { ...family, applied: true } : family };
};
const ordinal = (n: number) => `${n}${n === 2 ? 'nd' : n === 3 ? 'rd' : n === 1 ? 'st' : 'th'}`;
/** "3rd family member price": what the lower price is called on a line and on a receipt. */
export const familyPriceName = (rules: Pick<TournamentRules, 'family'>): string => `${ordinal(rules.family?.from ?? 3)} family member price`;
const lower = (own: number, family: number | null | undefined): number => (family != null && family < own ? family : own);
const usesFamily = (rules: TournamentRules, who: Who): boolean => familyPriced(rules) && who !== 'visiting';

/** What each extra event costs this person. */
export function extraPriceFor(rules: TournamentRules, who: Who): ExtraPrice {
  const own = rules.extraPrices[who];
  const family = usesFamily(rules, who) ? rules.family!.extra : null;
  return family ? { oneCents: lower(own.oneCents, family.oneCents), packageCents: lower(own.packageCents, family.packageCents) } : own;
}

/**
 * What a group costs this person: one tournament, the package, and with one event only. With the family price
 * each of them is the lower one of the two, so nobody pays more with it than without it.
 */
export function groupPriceFor(rules: TournamentRules, group: TournamentGroup, who: Who): { oneCents: number; packageCents: number | null; oneEvent: { oneCents: number; packageCents: number | null } | null } {
  const single = group.oneEvent?.who.includes(who) ? { oneCents: group.oneEvent.oneCents, packageCents: group.oneEvent.packageCents } : null;
  if (!usesFamily(rules, who)) return { oneCents: group.oneCents, packageCents: group.packageCents, oneEvent: single };
  const oneCents = lower(group.oneCents, group.family?.oneCents);
  const packageCents = group.packageCents == null ? null : lower(group.packageCents, group.family?.packageCents);
  return {
    oneCents, packageCents,
    oneEvent: single && { oneCents: Math.min(single.oneCents, oneCents), packageCents: single.packageCents == null ? null : Math.min(single.packageCents, packageCents ?? single.packageCents) },
  };
}

/** Said after a line that is at the family price, and only then. */
const familyTag = (rules: TournamentRules, cents: number, without: number) => (cents < without ? `, ${familyPriceName(rules)}` : '');

/** Each extra event they picked, with its price. The ones of an add-on are together on one line. */
export function extraLines(rules: TournamentRules, group: TournamentGroup, who: Who, picked: string[], both = false): Array<Line & { events: string[] }> {
  const price = extraPriceFor(rules, who);
  const cents = both ? price.packageCents : price.oneCents;
  const tag = familyTag(rules, cents, both ? rules.extraPrices[who].packageCents : rules.extraPrices[who].oneCents);
  const extras = rules.events.filter(event => group.extras.includes(event.key) && picked.includes(event.key));
  const together = extras.filter(event => group.addOn?.events.includes(event.key));
  const dates = both ? ', both dates' : '';
  const lines = extras.filter(event => !together.includes(event))
    .map(event => ({ events: [event.key], label: `Extra event: ${event.name}${dates}${tag}`, cents }));
  if (together.length) {
    lines.push({ events: together.map(event => event.key), label: `Add-on: ${together.map(event => event.name).join(', ')}${dates}`, cents: both ? group.addOn!.packageCents : group.addOn!.oneCents });
  }
  return lines;
}

/**
 * The fee of one sign-up. `extras`: the extra events outside an add-on. `picked`: every event. Once for each
 * person, it is the same amount however many events there are, so a change of events never adds it again.
 */
export function feeCents(rules: TournamentRules, who: Who, extras: number, picked: number): number {
  const { fee } = rules;
  if (!collectsHere(rules) || !fee || !fee.cents || !fee.who.includes(who) || (fee.when === 'extras' && !extras)) return 0;
  return fee.cents * (fee.per === 'sign_up' ? 1 : fee.when === 'extras' ? extras : picked);
}

/**
 * LVLUP takes the money for this tournament. A family that pays the host, or registers on the ATA site, pays
 * LVLUP nothing, so LVLUP adds no fee to the price they are shown.
 */
export const collectsHere = (rules: Pick<TournamentRules, 'paidTo'>): boolean => rules.paidTo !== 'host' && rules.paidTo !== 'ata';

/** The fee's own line in a price: its name, and when it stays, the words that say so. */
const feeLabel = (name: string, keep: boolean) => `${name}${keep ? ' (not refundable)' : ''}`;

/** What the fee is in a price that was worked out with these rules. 0 when the price has no fee line. */
export function feeInLines(rules: Pick<TournamentRules, 'fee'>, lines: Line[]): number {
  const name = rules.fee?.name;
  if (!name) return 0;
  return lines.filter(line => line.label === name || line.label === feeLabel(name, true)).reduce((sum, line) => sum + line.cents, 0);
}

/**
 * The name of a fee inside a sentence, as the tournament's own rules call it. "Processing fee" reads
 * "processing fee". "ATA sign-up fee" stays as it is. With no name on file it is "fee".
 */
export const feeInWords = (name: string | null | undefined): string =>
  String(name || '').trim().replace(/^[A-Z](?=[a-z])/, first => first.toLowerCase()) || 'fee';

/** "The $5 ATA sign-up fee is not refundable." Said when somebody cancels or is refunded. */
export const feeStaysWords = (cents: number, name: string | null | undefined): string => `The ${usd(cents)} ${feeInWords(name)} is not refundable.`;

/**
 * The one price of a sign-up, or a refusal that says what is wrong. `anyGroup` is for staff, who can put
 * somebody in a group their belt does not say. What a group may do is never bent.
 */
export function priceEntry(rules: TournamentRules, person: { who: Who; level: Level | null }, choice: Choice, anyGroup = false): Price {
  const group = rules.groups.find(row => row.key === choice.group);
  if (!group) throw no('pick_group', 'Pick a group.');
  if (!anyGroup && !groupsFor(rules, person).includes(group)) {
    throw no('wrong_group', `${group.name} is not the group for this student. Pick the one the page suggests, or call the school.`);
  }
  const picked = [...new Set(choice.events)];
  if (!picked.length) throw no('pick_events', 'Check at least one event.');
  const allowed = [...group.included, ...group.extras];
  const wrong = picked.find(key => !allowed.includes(key));
  if (wrong !== undefined) {
    throw no('wrong_event', `${rules.events.find(event => event.key === wrong)?.name || 'That event'} is not open to ${group.name}.`);
  }
  const both = choice.package === true;
  if (both && (!rules.package || group.packageCents == null)) throw no('no_package', 'There is no package for this group.');

  const price = groupPriceFor(rules, group, person.who);
  // What it is without the family price, to say on the line when the family price is the one they pay.
  const plain = groupPriceFor(withFamilyPrice(rules, false), group, person.who);
  const pack = both ? `, ${rules.package!.name}${rules.package!.jersey ? ' (free jersey)' : ''}` : '';
  // One event only: for these people that is another, lower price, whichever event it is.
  const single = picked.length === 1 && price.oneEvent && (!both || price.oneEvent.packageCents != null) ? price.oneEvent : null;
  if (single) {
    const cents = both ? single.packageCents! : single.oneCents;
    return withFee(rules, person.who, { label: `${group.name}, one event${pack}${familyTag(rules, cents, both ? plain.oneEvent!.packageCents! : plain.oneEvent!.oneCents)}`, cents }, [], 1);
  }
  const cents = both ? price.packageCents! : price.oneCents;
  return withFee(rules, person.who, { label: `${group.name}${pack}${familyTag(rules, cents, both ? plain.packageCents! : plain.oneCents)}`, cents },
    extraLines(rules, group, person.who, picked, both), picked.length);
}

function withFee(rules: TournamentRules, who: Who, base: Line, extras: Array<Line & { events: string[] }>, picked: number): Price {
  const lines: Line[] = [base, ...extras.map(({ label, cents }) => ({ label, cents }))];
  // An add-on is one amount and nothing more, so it never brings a fee of its own.
  const cents = feeCents(rules, who, extras.filter(line => !line.label.startsWith('Add-on')).length, picked);
  if (cents) lines.push({ label: feeLabel(rules.fee!.name, rules.fee!.keep), cents });
  return { lines, totalCents: lines.reduce((sum, line) => sum + line.cents, 0), keepCents: cents && rules.fee!.keep ? cents : 0 };
}

/** The lowest price anybody of this kind can pay, for "From $40". Null when it is not for them. */
export function fromCents(rules: TournamentRules, who: Who[]): number | null {
  if (rules.paidTo === 'ata') return null;
  const prices = rules.groups.flatMap(group => group.who.filter(one => who.includes(one)).flatMap(one => {
    // A fee that comes with the first event is part of the lowest price. One next to extra events is not.
    const fee = rules.fee?.when === 'always' ? feeCents(rules, one, 0, 1) : 0;
    return [group.oneCents + fee, ...(group.oneEvent?.who.includes(one) ? [group.oneEvent.oneCents + fee] : [])];
  }));
  return prices.length ? Math.min(...prices) : null;
}

/** What a page needs to draw the form. Prices are here to be shown, and are worked out again by the server. */
export function rulesView(rules: TournamentRules, groups: TournamentGroup[], who: Who, partner: { name: string; startsOn: string | null } | null) {
  return {
    who,
    events: rules.events,
    // The prices are this person's own: with the family price they are the lower ones, as priceEntry() charges them.
    groups: groups.map(group => {
      const { key, name, included, extras, levels, addOn } = group;
      const sold = partner && rules.package;
      const { oneCents, packageCents, oneEvent } = groupPriceFor(rules, group, who);
      const one = oneEvent ? { oneCents: oneEvent.oneCents, packageCents: sold ? oneEvent.packageCents : null } : null;
      return {
        key, name, levels, included, extras, oneCents, packageCents: sold ? packageCents : null, addOn: addOn ?? null, oneEvent: one,
        // What it is for the others of the family, for a page that wants to show both.
        ...(oneCents < group.oneCents ? { fullCents: group.oneCents } : {}), ...(sold && packageCents != null && packageCents < group.packageCents! ? { fullPackageCents: group.packageCents } : {}),
      };
    }),
    extraCents: extraPriceFor(rules, who).oneCents,
    extraPackageCents: extraPriceFor(rules, who).packageCents,
    // Only there for somebody who has it.
    ...(usesFamily(rules, who) ? { familyPrice: { name: familyPriceName(rules), from: rules.family!.from } } : {}),
    fee: collectsHere(rules) && rules.fee && rules.fee.cents > 0 && rules.fee.who.includes(who) ? { name: rules.fee.name, cents: rules.fee.cents, when: rules.fee.when, per: rules.fee.per, keep: rules.fee.keep } : null,
    package: partner && rules.package ? { ...rules.package, otherDate: partner } : null,
    payHost: rules.paidTo === 'host',
  };
}

// ---------------------------------------------------------------------------
// Rules typed by staff.
// ---------------------------------------------------------------------------

const text = (value: unknown, label: string, max = 60): string => {
  const out = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!out || out.length > max) throw no('bad_rules', `${label}: write 1 to ${max} letters.`, 400);
  if (/\d(?:[ -]?\d){11,}/.test(out)) throw no('bad_rules', `${label}: leave long numbers out.`, 400);
  return out;
};
const cents = (value: unknown, label: string): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100_000) throw no('bad_rules', `${label}: enter a price from $0 to $1,000.`, 400);
  return value;
};
const oneOf = <T extends string>(value: unknown, list: readonly T[], label: string): T => {
  if (!(list as readonly unknown[]).includes(value)) throw no('bad_rules', `${label}: pick one from the list.`, 400);
  return value as T;
};
const some = <T extends string>(value: unknown, list: readonly T[], label: string, least: number): T[] => {
  if (!Array.isArray(value)) throw no('bad_rules', `${label}: pick from the list.`, 400);
  value.forEach(one => oneOf(one, list, label));
  const out = list.filter(one => value.includes(one));
  if (out.length < least) throw no('bad_rules', `${label}: pick at least one.`, 400);
  return out;
};
const keyed = (value: unknown, label: string): string => {
  const key = String(value ?? '');
  if (!/^[a-z0-9_]{1,40}$/.test(key)) throw no('bad_rules', `${label}: something is wrong with this row. Take it out and add it again.`, 400);
  return key;
};
const list = (value: unknown, label: string, max: number): Record<string, unknown>[] => {
  if (!Array.isArray(value) || !value.length || value.length > max || value.some(row => !row || typeof row !== 'object')) throw no('bad_rules', `${label}: keep 1 to ${max}.`, 400);
  return value as Record<string, unknown>[];
};
const unique = (keys: string[], label: string) => {
  if (new Set(keys.map(key => key.toLowerCase())).size !== keys.length) throw no('bad_rules', `${label}: two have the same name.`, 400);
};
const record = (value: unknown): Record<string, any> => (value && typeof value === 'object' ? value as Record<string, any> : {});

/** The rules a page sent, checked field by field. Anything it does not know is dropped. */
export function cleanRules(input: unknown, schools: readonly string[]): TournamentRules {
  const raw = record(input);
  const events = list(raw.events, 'Events', 20).map(row => ({ key: keyed(row.key, 'Events'), name: text(row.name, 'Event name', 40) }));
  const keys = events.map(event => event.key);
  unique(keys, 'Events');
  unique(events.map(event => event.name), 'Events');
  const pack = raw.package ? {
    name: text(record(raw.package).name, 'Package name'), jersey: record(raw.package).jersey === true,
    sizes: record(raw.package).jersey === true ? list((record(raw.package).sizes as unknown[] || []).map(name => ({ name })), 'Jersey sizes', 20).map(row => text(row.name, 'Jersey size', 20)) : [],
  } : null;
  const family = raw.family ? record(raw.family) : null;
  const groups = list(raw.groups, 'Groups', 12).map(row => {
    const name = text(row.name, 'Group name');
    const included = some(row.included, keys, `${name}, events in the price`, 0);
    const extras = some(row.extras, keys, `${name}, extra events`, 0).filter(key => !included.includes(key));
    if (!included.length && !extras.length) throw no('bad_rules', `${name}: pick at least one event.`, 400);
    const add = row.addOn ? record(row.addOn) : null;
    const together = add ? extras.filter(key => Array.isArray(add.events) && add.events.includes(key)) : [];
    const one = row.oneEvent ? record(row.oneEvent) : null;
    const third = family && row.family ? record(row.family) : null;
    const oneCents = cents(row.oneCents, `${name}, price`);
    const packageCents = pack && row.packageCents != null ? cents(row.packageCents, `${name}, package price`) : null;
    const familyPrice = third ? {
      oneCents: cents(third.oneCents, `${name}, family price`),
      packageCents: packageCents != null && third.packageCents != null ? cents(third.packageCents, `${name}, family price of the package`) : null,
    } : null;
    if (familyPrice && (familyPrice.oneCents > oneCents || (familyPrice.packageCents ?? 0) > (packageCents ?? 0))) {
      throw no('bad_rules', `${name}: the family price is more than the price. Make it lower, or take it out.`, 400);
    }
    return {
      key: keyed(row.key, name), name, who: some(row.who, WHO, `${name}, who it is for`, 1), levels: some(row.levels, LEVELS, `${name}, levels`, 1), included, extras,
      oneCents, packageCents,
      addOn: together.length ? { events: together, oneCents: cents(add!.oneCents, `${name}, one price for the add-on`), packageCents: cents(add!.packageCents, `${name}, one price for the add-on on both dates`) } : null,
      oneEvent: one ? {
        who: some(one.who, WHO, `${name}, who pays less for one event`, 1), oneCents: cents(one.oneCents, `${name}, price for one event`),
        packageCents: pack && one.packageCents != null ? cents(one.packageCents, `${name}, package price for one event`) : null,
      } : null,
      family: familyPrice,
    };
  });
  unique(groups.map(group => group.key), 'Groups');
  unique(groups.map(group => group.name), 'Groups');
  const prices = record(raw.extraPrices);
  const extra = (who: Who): ExtraPrice => ({
    oneCents: cents(record(prices[who]).oneCents, `Extra event, ${WHO_NAMES[who]}`), packageCents: cents(record(prices[who]).packageCents, `Extra event in a package, ${WHO_NAMES[who]}`),
  });
  const fee = raw.fee ? record(raw.fee) : null;
  const levelOf = record(raw.levelOf);
  const from = family ? (family.from == null ? 3 : family.from) : 3;
  if (family && (typeof from !== 'number' || !Number.isInteger(from) || from < 2 || from > 9)) throw no('bad_rules', 'Family price: say from which person of a family it starts, from the 2nd to the 9th.', 400);
  const familyExtra = family?.extra ? {
    oneCents: cents(record(family.extra).oneCents, 'Extra event at the family price'), packageCents: cents(record(family.extra).packageCents, 'Extra event in a package at the family price'),
  } : null;
  return {
    preset: raw.preset == null ? null : oneOf(raw.preset, PRESETS, 'Rule set'),
    events, groups, extraPrices: { adp: extra('adp'), member: extra('member'), visiting: extra('visiting') },
    fee: fee ? {
      name: text(fee.name, 'Fee name', 40), cents: cents(fee.cents, 'Fee'), who: some(fee.who, WHO, 'Who pays the fee', 1),
      when: oneOf(fee.when, ['extras', 'always'] as const, 'When the fee is added'), per: oneOf(fee.per, ['sign_up', 'event'] as const, 'How often the fee is added'), keep: fee.keep === true,
    } : null,
    package: pack,
    // `applied` is never taken from a page. Only the server marks one sign-up.
    family: family ? { from: from as number, extra: familyExtra } : null,
    levelOf: Object.fromEntries(BELTS.map(belt => [belt, oneOf(levelOf[belt], ['beginner', 'intermediate', 'advanced'] as const, `${BELT_NAMES[belt]} belts`)])) as TournamentRules['levelOf'],
    paidTo: raw.paidTo == null ? null : oneOf(raw.paidTo, ['lvlup', 'host', 'ata'] as const, 'Who gets the money'),
    visitors: raw.visitors === true,
    visitorSchool: raw.visitorSchool == null || raw.visitorSchool === '' ? null : oneOf(raw.visitorSchool, schools, 'School that takes visiting payments'),
  };
}

// ---------------------------------------------------------------------------
// The owner's fee sheet.
// ---------------------------------------------------------------------------

const EVENTS: TournamentEvent[] = [
  { key: 'forms', name: 'Traditional Forms' }, { key: 'weapons', name: 'Traditional Weapons' }, { key: 'sparring', name: 'Traditional Sparring' },
  { key: 'combat', name: 'Combat Weapons' }, { key: 'creative_forms', name: 'Creative Forms' }, { key: 'creative_weapons', name: 'Creative Weapons' },
  { key: 'xtreme_forms', name: 'Xtreme Forms' }, { key: 'xtreme_weapons', name: 'Xtreme Weapons' },
];
// Creative and Xtreme are two events each. Only then do the Regionals reach the $175 on the sheet, before the $5 fee.
const CREATIVE = ['creative_forms', 'creative_weapons', 'xtreme_forms', 'xtreme_weapons'];
const SPECIAL = ['combat', ...CREATIVE];
const LEVEL_OF: TournamentRules['levelOf'] = {
  white: 'beginner', orange: 'beginner', yellow: 'beginner', camo: 'intermediate', green: 'intermediate', purple: 'intermediate',
  blue: 'advanced', brown: 'advanced', red: 'advanced', red_black: 'advanced', black: 'advanced',
};
const flat = (oneCents: number): ExtraPrice => ({ oneCents, packageCents: oneCents * 2 });
const EVERYBODY: Who[] = ['adp', 'member', 'visiting'];
const ALL = EVENTS.map(event => event.key);
const TRADITIONAL = ['forms', 'weapons', 'sparring'];
/** Tiger Leaders: one or all of the Creative and Xtreme events for $10. */
const LEADERS: AddOn = { events: CREATIVE, oneCents: 1000, packageCents: 2000 };
/** Athlete Development with one event: what Tigers and Beginners pay. */
const lone = (oneCents: number, packageCents: number | null): OneEvent => ({ who: ['adp'], oneCents, packageCents });
type Row = Omit<TournamentGroup, 'addOn' | 'oneEvent' | 'packageCents'> & Partial<TournamentGroup>;
const group = (row: Row): TournamentGroup => ({ packageCents: null, addOn: null, oneEvent: null, family: null, ...row });
/** The third person of a family, as the old system had it. */
const third = (oneCents: number): FamilyPrice => ({ oneCents, packageCents: oneCents * 2 });

const SHEET: Record<Preset, TournamentRules> = {
  intra_school: {
    preset: 'intra_school', events: EVENTS,
    groups: [
      group({ key: 'tigers_beginners', name: 'Tigers & Beginners', who: ['member'], levels: ['tigers', 'beginner'], included: ['forms', 'weapons'], extras: [], oneCents: 3000 }),
      // Among Tigers, only Tiger Leaders spar.
      group({ key: 'tiger_leaders', name: 'Tiger Leaders', who: ['member'], levels: ['tiger_leaders'], included: TRADITIONAL, extras: CREATIVE, oneCents: 3000, addOn: LEADERS }),
      group({ key: 'intermediate_advanced', name: 'Intermediate & Advanced', who: ['member'], levels: ['intermediate', 'advanced'], included: TRADITIONAL, extras: [], oneCents: 5000 }),
      group({ key: 'adp', name: 'Athlete Development', who: ['adp'], levels: ['tiger_leaders', 'beginner', 'intermediate', 'advanced'], included: ALL, extras: [], oneCents: 6000, oneEvent: lone(3000, null) }),
    ],
    extraPrices: { adp: flat(0), member: flat(0), visiting: flat(0) },
    // LVLUP runs it: no fee.
    // The old system had no family price for it.
    fee: null, package: null, family: null, levelOf: LEVEL_OF, paidTo: 'lvlup', visitors: false, visitorSchool: null,
  },
  invitational: {
    preset: 'invitational', events: EVENTS,
    groups: [
      group({ key: 'tigers_beginners', name: 'Tigers & Beginners', who: EVERYBODY, levels: ['tigers', 'beginner'], included: ['forms', 'weapons'], extras: [], oneCents: 4000, packageCents: 8000, family: third(2500) }),
      // The add-on of the Tiger Leaders has no family price.
      group({ key: 'tiger_leaders', name: 'Tiger Leaders', who: ['adp', 'member'], levels: ['tiger_leaders'], included: TRADITIONAL, extras: CREATIVE, oneCents: 4000, packageCents: 8000, addOn: LEADERS, family: third(2500) }),
      group({ key: 'traditional', name: 'Traditional', who: EVERYBODY, levels: ['intermediate', 'advanced'], included: TRADITIONAL, extras: SPECIAL, oneCents: 6000, packageCents: 12000, oneEvent: lone(4000, 8000), family: third(3500) }),
    ],
    extraPrices: { adp: flat(1500), member: flat(2000), visiting: flat(2000) },
    // The third person of a family, and everybody of that family after: $25 or $35 in place of $40 or $60, and
    // $10 for each extra event. Twice that for the package. Never for a visiting school.
    family: { from: 3, extra: flat(1000) },
    // LVLUP runs it, so nothing is paid to ATA's sign-up site and there is no fee. Not for visitors either.
    fee: null,
    package: { name: '2-Invitational Package', jersey: true, sizes: JERSEY_SIZES },
    levelOf: LEVEL_OF, paidTo: 'lvlup', visitors: true, visitorSchool: null,
  },
  regional: {
    preset: 'regional', events: EVENTS,
    groups: [
      group({ key: 'tigers', name: 'Tigers', who: ['adp', 'member'], levels: ['tigers'], included: ['forms'], extras: ['weapons', ...SPECIAL], oneCents: 5500 }),
      group({ key: 'tiger_leaders', name: 'Tiger Leaders', who: ['adp', 'member'], levels: ['tiger_leaders'], included: ['forms', 'sparring'], extras: ['weapons', ...SPECIAL], oneCents: 5500, addOn: LEADERS }),
      group({ key: 'base', name: 'Base entry', who: ['adp', 'member'], levels: ['beginner', 'intermediate', 'advanced'], included: ['forms', 'sparring'], extras: ['weapons', ...SPECIAL], oneCents: 5500 }),
    ],
    extraPrices: { adp: flat(2000), member: flat(2000), visiting: flat(2000) },
    // What ATA's sign-up site charges the school for each person, passed on. Everybody the school signs up pays
    // it: one for each person, with the first event they sign up for. It stays when the sign-up is refunded,
    // because the school has paid ATA by then. No group here is for visiting schools, but staff can add a guest
    // by hand with a reason, and the school pays ATA for that guest too.
    fee: { name: 'ATA sign-up fee', cents: 500, who: EVERYBODY, when: 'always', per: 'sign_up', keep: true },
    package: null, family: null, levelOf: LEVEL_OF, paidTo: 'lvlup', visitors: false, visitorSchool: null,
  },
};

/** A fresh copy of one ready-made set. */
export const presetRules = (preset: Preset): TournamentRules => structuredClone(SHEET[preset]);
