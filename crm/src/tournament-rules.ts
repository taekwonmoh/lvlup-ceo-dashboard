/**
 * What a tournament costs. Rules and a person in, a price with every line of it out.
 *
 * Nothing here reads a database. The price a family is shown, the price that is charged, the price
 * staff see, and the difference after a change all come from priceEntry(), so they cannot disagree.
 *
 * The rules of one tournament are saved as data (tournament_rules, migration 267). The three sets at the
 * bottom are the owner's fee sheet. Staff start from one and can change anything in it.
 *
 *   who     adp: on an Athlete Development plan (Legacy counts too). member: any other LVLUP student.
 *           visiting: another school. Read by the server, never sent by a page.
 *   level   tigers, beginner, intermediate, advanced. From the belt.
 *   group   what they enter as. It says who it is for, what it costs, and which events come with it.
 *   extra   an event outside the group's own, with a price of its own for each `who`.
 */
import { CrmError } from './errors.ts';

export const WHO = ['adp', 'member', 'visiting'] as const;
export type Who = (typeof WHO)[number];
export const WHO_NAMES: Record<Who, string> = { adp: 'Athlete Development students', member: 'Other LVLUP students', visiting: 'Visiting schools' };

export const LEVELS = ['tigers', 'beginner', 'intermediate', 'advanced'] as const;
export type Level = (typeof LEVELS)[number];
export const LEVEL_NAMES: Record<Level, string> = { tigers: 'Tigers', beginner: 'Beginner', intermediate: 'Intermediate', advanced: 'Advanced' };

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
};
export type ExtraPrice = { oneCents: number; packageCents: number };
export type TournamentRules = {
  preset: Preset | null;
  events: TournamentEvent[];
  groups: TournamentGroup[];
  extraPrices: Record<Who, ExtraPrice>;
  /** A processing fee. `when`: only next to extra events, or on every sign-up. `keep`: it stays when the rest is given back. */
  fee: { name: string; cents: number; who: Who[]; when: 'extras' | 'always'; per: 'sign_up' | 'event'; keep: boolean } | null;
  package: { name: string; jersey: boolean; sizes: string[] } | null;
  levelOf: Record<Belt, Exclude<Level, 'tigers'>>;
  /** Null until staff say so. A tournament cannot be turned on while nobody knows who gets the money. */
  paidTo: 'lvlup' | 'host' | null;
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
  if (belt === 'tigers') return 'tigers';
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

  const lines: Line[] = [both
    ? { label: `${group.name}, ${rules.package!.name}${rules.package!.jersey ? ' (free jersey)' : ''}`, cents: group.packageCents! }
    : { label: group.name, cents: group.oneCents }];
  const price = rules.extraPrices[person.who];
  const extras = rules.events.filter(event => group.extras.includes(event.key) && picked.includes(event.key));
  for (const event of extras) {
    lines.push({ label: `Extra event: ${event.name}${both ? ', both dates' : ''}`, cents: both ? price.packageCents : price.oneCents });
  }
  let keepCents = 0;
  const { fee } = rules;
  if (fee && fee.cents > 0 && fee.who.includes(person.who) && (fee.when === 'always' || extras.length)) {
    const times = fee.per === 'sign_up' ? 1 : (fee.when === 'extras' ? extras.length : picked.length);
    lines.push({ label: `${fee.name}${fee.keep ? ' (not refundable)' : ''}`, cents: fee.cents * times });
    if (fee.keep) keepCents = fee.cents * times;
  }
  return { lines, totalCents: lines.reduce((sum, line) => sum + line.cents, 0), keepCents };
}

/** The lowest price anybody of this kind can pay, for "From $40". Null when it is not for them. */
export function fromCents(rules: TournamentRules, who: Who[]): number | null {
  const mine = rules.groups.filter(group => group.who.some(one => who.includes(one)));
  return mine.length ? Math.min(...mine.map(group => group.oneCents)) : null;
}

/** What a page needs to draw the form. Prices are here to be shown, and are worked out again by the server. */
export function rulesView(rules: TournamentRules, groups: TournamentGroup[], who: Who, partner: { name: string; startsOn: string | null } | null) {
  return {
    who,
    events: rules.events,
    groups: groups.map(({ key, name, included, extras, oneCents, packageCents, levels }) => ({ key, name, levels, included, extras, oneCents, packageCents: partner && rules.package ? packageCents : null })),
    extraCents: rules.extraPrices[who].oneCents,
    extraPackageCents: rules.extraPrices[who].packageCents,
    fee: rules.fee && rules.fee.cents > 0 && rules.fee.who.includes(who) ? { name: rules.fee.name, cents: rules.fee.cents, when: rules.fee.when, per: rules.fee.per, keep: rules.fee.keep } : null,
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
  const groups = list(raw.groups, 'Groups', 12).map(row => {
    const name = text(row.name, 'Group name');
    const included = some(row.included, keys, `${name}, events in the price`, 0);
    const extras = some(row.extras, keys, `${name}, extra events`, 0).filter(key => !included.includes(key));
    if (!included.length && !extras.length) throw no('bad_rules', `${name}: pick at least one event.`, 400);
    return {
      key: keyed(row.key, name), name, who: some(row.who, WHO, `${name}, who it is for`, 1), levels: some(row.levels, LEVELS, `${name}, levels`, 1), included, extras,
      oneCents: cents(row.oneCents, `${name}, price`),
      packageCents: pack && row.packageCents != null ? cents(row.packageCents, `${name}, package price`) : null,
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
  return {
    preset: raw.preset == null ? null : oneOf(raw.preset, PRESETS, 'Rule set'),
    events, groups, extraPrices: { adp: extra('adp'), member: extra('member'), visiting: extra('visiting') },
    fee: fee ? {
      name: text(fee.name, 'Fee name', 40), cents: cents(fee.cents, 'Fee'), who: some(fee.who, WHO, 'Who pays the fee', 1),
      when: oneOf(fee.when, ['extras', 'always'] as const, 'When the fee is added'), per: oneOf(fee.per, ['sign_up', 'event'] as const, 'How often the fee is added'), keep: fee.keep === true,
    } : null,
    package: pack,
    levelOf: Object.fromEntries(BELTS.map(belt => [belt, oneOf(levelOf[belt], ['beginner', 'intermediate', 'advanced'] as const, `${BELT_NAMES[belt]} belts`)])) as TournamentRules['levelOf'],
    paidTo: raw.paidTo == null ? null : oneOf(raw.paidTo, ['lvlup', 'host'] as const, 'Who gets the money'),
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
// Creative and Xtreme are two events each. Only then do the Regionals reach the $175 on the sheet.
const SPECIAL = ['combat', 'creative_forms', 'creative_weapons', 'xtreme_forms', 'xtreme_weapons'];
const LEVEL_OF: TournamentRules['levelOf'] = {
  white: 'beginner', orange: 'beginner', yellow: 'beginner', camo: 'intermediate', green: 'intermediate', purple: 'intermediate',
  blue: 'advanced', brown: 'advanced', red: 'advanced', red_black: 'advanced', black: 'advanced',
};
const flat = (oneCents: number): ExtraPrice => ({ oneCents, packageCents: oneCents * 2 });
const EVERYBODY: Who[] = ['adp', 'member', 'visiting'];

const SHEET: Record<Preset, TournamentRules> = {
  intra_school: {
    preset: 'intra_school', events: EVENTS,
    groups: [
      { key: 'tigers_beginners', name: 'Tigers & Beginners', who: ['member'], levels: ['tigers', 'beginner'], included: ['forms', 'weapons'], extras: [], oneCents: 3000, packageCents: null },
      { key: 'intermediate_advanced', name: 'Intermediate & Advanced', who: ['member'], levels: ['intermediate', 'advanced'], included: ['forms', 'weapons', 'sparring'], extras: [], oneCents: 5000, packageCents: null },
      { key: 'adp', name: 'Athlete Development', who: ['adp'], levels: ['beginner', 'intermediate', 'advanced'], included: EVENTS.map(event => event.key), extras: [], oneCents: 6000, packageCents: null },
      // Tigers do not spar.
      { key: 'adp_tigers', name: 'Athlete Development Tigers', who: ['adp'], levels: ['tigers'], included: EVENTS.map(event => event.key).filter(key => key !== 'sparring'), extras: [], oneCents: 6000, packageCents: null },
    ],
    extraPrices: { adp: flat(0), member: flat(0), visiting: flat(0) },
    fee: null, package: null, levelOf: LEVEL_OF, paidTo: 'lvlup', visitors: false, visitorSchool: null,
  },
  invitational: {
    preset: 'invitational', events: EVENTS,
    groups: [
      { key: 'tigers_beginners', name: 'Tigers & Beginners', who: EVERYBODY, levels: ['tigers', 'beginner'], included: ['forms', 'weapons'], extras: [], oneCents: 4000, packageCents: 8000 },
      { key: 'traditional', name: 'Traditional', who: EVERYBODY, levels: ['intermediate', 'advanced'], included: ['forms', 'weapons', 'sparring'], extras: SPECIAL, oneCents: 6000, packageCents: 12000 },
    ],
    extraPrices: { adp: flat(1500), member: flat(2000), visiting: flat(2000) },
    fee: { name: 'Processing fee', cents: 500, who: ['member', 'visiting'], when: 'extras', per: 'sign_up', keep: true },
    package: { name: '2-Invitational Package', jersey: true, sizes: JERSEY_SIZES },
    levelOf: LEVEL_OF, paidTo: 'lvlup', visitors: true, visitorSchool: null,
  },
  regional: {
    preset: 'regional', events: EVENTS,
    groups: [
      { key: 'tigers', name: 'Tigers', who: ['adp', 'member'], levels: ['tigers'], included: ['forms'], extras: ['weapons', ...SPECIAL], oneCents: 5500, packageCents: null },
      { key: 'base', name: 'Base entry', who: ['adp', 'member'], levels: ['beginner', 'intermediate', 'advanced'], included: ['forms', 'sparring'], extras: ['weapons', ...SPECIAL], oneCents: 5500, packageCents: null },
    ],
    extraPrices: { adp: flat(2000), member: flat(2000), visiting: flat(2000) },
    fee: null, package: null, levelOf: LEVEL_OF, paidTo: null, visitors: false, visitorSchool: null,
  },
};

/** A fresh copy of one ready-made set. */
export const presetRules = (preset: Preset): TournamentRules => structuredClone(SHEET[preset]);
