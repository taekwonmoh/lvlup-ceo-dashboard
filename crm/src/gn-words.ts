/**
 * Go Ninja programs in words: spots left, what is missing, and comparing the name of the person
 * at the door with the names on file. No database here.
 */
import { asDay, chicagoToday } from './dates.ts';

export const GN_LOCATIONS = ['goninjaW', 'goninjaV'] as const;
export type GnLocation = (typeof GN_LOCATIONS)[number];
export const isGnLocation = (id: unknown): id is GnLocation => (GN_LOCATIONS as readonly unknown[]).includes(id);
/** After School is only in Waunakee. */
export const AFTER_SCHOOL_AT: GnLocation = 'goninjaW';

export const KINDS = ['summer_week', 'no_school_day', 'parent_night_out'] as const;
export type Kind = (typeof KINDS)[number];
export const isKind = (value: unknown): value is Kind => (KINDS as readonly unknown[]).includes(value);
export const KIND_NAMES: Record<Kind, string> = { summer_week: 'Summer Camp', no_school_day: 'No School Day Camp', parent_night_out: 'Parent Night Out' };

export const MOST_SPOTS = 500;
export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri'] as const;

export type SignUp = 'open' | 'full' | 'closed';
const kids = (n: number) => (n === 1 ? '1 kid is' : `${n} kids are`);

/** Whether a new child can be added, and what the page says. The one place for these words. */
export function signUpWords(taken: number, spots: number, state: { canceled?: boolean; over?: boolean } = {}): { signUp: SignUp; words: string } {
  if (state.canceled) return { signUp: 'closed', words: 'This date was canceled.' };
  if (state.over) return { signUp: 'closed', words: 'This is over.' };
  if (taken > spots) return { signUp: 'closed', words: `${kids(taken)} signed up. Nobody is removed. Sign-up is closed.` };
  if (taken === spots) return { signUp: 'full', words: 'Full. Sign-up is closed.' };
  const left = spots - taken;
  return { signUp: 'open', words: left === 1 ? '1 spot left.' : `${left} spots left.` };
}

// ---------------------------------------------------------------------------
// Dates and times in Wisconsin.
// ---------------------------------------------------------------------------

export function isDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const at = new Date(value + 'T12:00:00Z');
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === value;
}
export const isTime = (value: unknown): value is string => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
export const plusDays = (day: string, n: number): string => new Date(Date.parse(day + 'T12:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
/** 0 is Sunday. */
export const weekdayOf = (day: string): number => new Date(day + 'T12:00:00Z').getUTCDay();

/** "4:10 PM" in Wisconsin, and "4:10 PM on Jan 5" when that was another day. */
export function clockWords(at: Date, now = new Date()): string {
  const part = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', ...options }).format(at).replace(/\u202f/g, ' ');
  const time = part({ hour: 'numeric', minute: '2-digit' });
  return chicagoToday(at) === chicagoToday(now) ? time : `${time} on ${part({ month: 'short', day: 'numeric' })}`;
}

/** Whole years on `today`. */
export function ageOn(birthDate: unknown, today: string): number | null {
  const born = asDay(birthDate);
  if (!born || born > today) return null;
  return Number(today.slice(0, 4)) - Number(born.slice(0, 4)) - (today.slice(5) < born.slice(5) ? 1 : 0);
}

// ---------------------------------------------------------------------------
// What is on the student's page.
// ---------------------------------------------------------------------------

/** One sentence that names nothing: "none", "n/a", "no known allergies", "none reported by mom". */
const NO_ALLERGIES = 'allerg(?:y|ies|ens?|ic)', NO_WORDS = `known|reported|noted|listed|given|on file|at this time|at the moment|right now|currently|now|that (?:we|i) know of|that (?:we|i) am aware of|to report|drug|food|medical|medicine|medication|dietary|${NO_ALLERGIES}|(?:condition|issue|concern|restriction|problem|need|note)s?|or|and|other|any|special`;
const NOTHING_SAID = new RegExp(`^(?:none|no|nil|nothing|not any|n ?a|not applicable|does not apply|nka|nkda|nkfa|-+)$|^(?:none|no|not|nothing|has no|there are no)(?: (?:${NO_WORDS}))+$|^(?:is )?not allergic(?: to (?:anything|any foods?))?$`);
/**
 * "None", "n/a", "No known allergies (NKDA)", and the like on a student's page do not say who was
 * asked, so they count as nothing written. Each part is read alone, and one that names anything
 * counts: "No nuts", "None known, but asthma", "NKDA. EpiPen in bag", "No known allergies except peanuts".
 */
export function saysSomething(text: unknown): boolean {
  const parts = String(text ?? '').toLowerCase().replace(/[’‘]/g, "'").replace(/\bn\s*\/\s*a\b/g, 'na').split(/[.,;:!?/()\[\]\n]+|\s-+\s/).map(part => part.replace(/\s+/g, ' ').trim());
  return parts.some(part => part !== '' && !NOTHING_SAID.test(part));
}

// ---------------------------------------------------------------------------
// Names.
// ---------------------------------------------------------------------------

export const tidy = (text: unknown): string => String(text ?? '').replace(/\s+/g, ' ').trim();

/** "+16085550101" as people read it: "(608) 555-0101". Anything else stays as it was typed. */
export function phoneWords(value: unknown): string {
  const text = tidy(value), digits = text.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return digits.length === 10 && /^[\d\s()+.-]+$/.test(text) ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : text;
}

/** Letters that do not come apart into a letter and a mark. gn_name in migration 222 has the same list. */
const LETTERS: Record<string, string> = { ø: 'o', ł: 'l', đ: 'd', ð: 'd', ı: 'i', æ: 'ae', œ: 'oe', ß: 'ss', þ: 'th' };

/** The words of a name without capitals, accents, marks, and endings like Jr. "Sample, Pat" is "Pat Sample". */
export function nameWords(name: unknown): string[] {
  const turned = tidy(name).replace(/^([^,]+),\s*([^,]+)$/, '$2 $1');
  return turned.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f'’‘`.]/g, '').replace(/[øłđðıæœßþ]/g, letter => LETTERS[letter])
    .split(/[^\p{L}\p{N}]+/u).filter(word => word && !/^(jr|sr|ii|iii|mr|mrs|ms|dr)$/.test(word));
}
/** One name, also when a space is in another place: O'Brien and O Brien, Van Dyke and Vandyke. */
export const sameName = (a: unknown, b: unknown): boolean => { const x = nameWords(a).join(''); return x !== '' && x === nameWords(b).join(''); };

/** The words, and every row of words next to each other as one: "o", "brien", and "obrien". */
const runs = (words: string[]): string[] => words.flatMap((_, from) => words.slice(from).map((_, n) => words.slice(from, from + n + 1).join('')));
const inside = (words: string[], other: string[]): boolean => { const all = runs(other); return words.every(word => all.includes(word)); };
/** All words of one name are in the other, like a middle name that is written only once. Both have two words or more. */
const covers = (x: string[], y: string[]): boolean => x.length > 1 && y.length > 1 && (inside(x, y) || inside(y, x));

/** Whether two children may be one: the same name, also when only one of them has a middle name. gn_one_name in migration 222 says the same. */
export const maybeOneName = (a: unknown, b: unknown): boolean => sameName(a, b) || covers(nameWords(a), nameWords(b));

/**
 * Whether the person at the door may be somebody on the "may not pick up" list. It asks too
 * often on purpose: a nickname, a middle name, or a second last name must not let them past.
 */
export function mayBe(person: unknown, listed: unknown): boolean {
  const [who, not] = [nameWords(person), nameWords(listed)];
  if (!who.length || !not.length) return false;
  if (sameName(person, listed) || inside(not, who) || inside(who, not)) return true;
  const [first, ...last] = who, [notFirst, ...notLast] = not;
  const startsTheSame = first.startsWith(notFirst) || notFirst.startsWith(first) || (first.length > 2 && first.slice(0, 3) === notFirst.slice(0, 3));
  return startsTheSame && (sharesOne(last, notLast) || isInitial(last, notLast) || isInitial(notLast, last));
}
/** "Pat E." for Pat Example. */
const isInitial = (short: string[], long: string[]): boolean => short.length === 1 && short[0].length === 1 && long.some(word => word.startsWith(short[0]));
const sharesOne = (a: string[], b: string[]): boolean => { const all = runs(b); return runs(a).some(word => all.includes(word)); };

/**
 * How close the person at the door is to a name on the "may not pick up" list.
 *   same    it is that name, also with a middle name. Nobody gets past.
 *   close   it may be that person under a short name: Pat and Patrick. Staff look at an ID.
 *   family  only the last name is the same. Bob and Robert look like this, so staff look too.
 */
export function closeTo(person: unknown, listed: unknown): 'same' | 'close' | 'family' | null {
  const [who, not] = [nameWords(person), nameWords(listed)];
  if (sameName(person, listed) || covers(who, not)) return 'same';
  if (mayBe(person, listed)) return 'close';
  return sharesOne(who.slice(1), not.slice(1)) ? 'family' : null;
}

const KIN = /^(step|god|grand|great)*(dad|daddy|father|mom|mommy|mum|mother|parents?)$|^grand(ma|pa)$|^granny$/;
const BEFORE_A_NAME = /^((step|half)*(brother|sister|sibling|son|daughter)|uncle|aunt|auntie|cousin|guardian|boyfriend|girlfriend|husband|wife|partner|ex|step|neighbor|nanny|babysitter|friend|his|her|their|the|my|a|unknown|bio|biological|birth|non|adoptive|legal|former|current)$/;
/** Words that tell who somebody is, and are in no name. */
const NOT_A_NAME = /^(of|anyone|anybody|someone|somebody|everyone|everybody|nobody|others|people|family|relatives?|except|besides|unless|without|from|who|not|any|only|custodial|noncustodial)$/;
/** A first and a last name. "Dad", "Avery's dad", "Father of Avery", "Uncle Bob", and "Pat E." stop nobody at the door. */
export function isFullName(name: unknown): boolean {
  const words = nameWords(name);
  while (words.length && (KIN.test(words[0]) || BEFORE_A_NAME.test(words[0]))) words.shift();
  // One letter is not a last name. "Pat J Sample" is fine.
  return words.length > 1 && words[words.length - 1].length > 1 && !words.some(word => NOT_A_NAME.test(word)) && !KIN.test(words[words.length - 1]) && !/['’]s\s/.test(tidy(name));
}
