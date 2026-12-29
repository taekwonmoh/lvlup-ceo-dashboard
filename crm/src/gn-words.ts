/**
 * Go Ninja programs in words: spots left, what is missing, and comparing the name of the person
 * at the door with the names on file. No database here.
 */
import { asDay, chicagoToday } from './dates.ts';
import { dayWords } from './party-words.ts';

export const GN_LOCATIONS = ['goninjaW', 'goninjaV'] as const;
export type GnLocation = (typeof GN_LOCATIONS)[number];
/** What gn_join_kids writes on a line that was closed, because the child was on the list twice. */
export const ONE_CHILD_TWICE = 'The same child was on this list twice.';
export const isGnLocation = (id: unknown): id is GnLocation => (GN_LOCATIONS as readonly unknown[]).includes(id);
/** After School is only in Waunakee. */
export const AFTER_SCHOOL_AT: GnLocation = 'goninjaW';

export const KINDS = ['summer_week', 'no_school_day', 'parent_night_out', 'movement_academy'] as const;
export type Kind = (typeof KINDS)[number];
export const isKind = (value: unknown): value is Kind => (KINDS as readonly unknown[]).includes(value);
export const KIND_NAMES: Record<Kind, string> = { summer_week: 'Summer Camp', no_school_day: 'No School Day Camp', parent_night_out: 'Parent Night Out', movement_academy: 'Movement Academy' };
/**
 * A class that meets once a week for a term: one date with a day for each meeting. Its days can be
 * months apart, it has its own price and its own ages, and two can start on one day at other times.
 */
export const isWeekly = (kind: unknown): boolean => kind === 'movement_academy';
/** The most meetings of one class, and how many days its first and its last may be apart. The other programs keep 10 days in two weeks. */
export const MOST_CLASSES = 16;
export const CLASS_SPAN_DAYS = 140;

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
/** "No food" and "No medicine" can be what to do, not a missing fact, unless the note also says allergy, known, reported, or restriction. */
const MAY_BE_A_RULE = /\b(?:food|drug|medicine|medication|needs?|special|other)\b/, ABOUT_A_FACT = new RegExp(`\\b(?:known|reported|noted|listed|on file|that (?:we|i) know of|that (?:we|i) am aware of|to report|${NO_ALLERGIES}|(?:condition|issue|concern|restriction|problem)s?)\\b`);
const NOTHING_SAID = new RegExp(`^(?:none|no|nil|nothing|not any|n ?a|not applicable|does not apply|nka|nkda|nkfa|-+)$|^(?:none|no|not|nothing|has no|there are no)(?: (?:${NO_WORDS}))+$|^(?:is )?not allergic(?: to (?:anything|any foods?))?$`);
/**
 * "None", "n/a", "No known allergies (NKDA)", and the like on a student's page do not say who was
 * asked, so they count as nothing written. Each part is read alone, and one that names anything
 * counts: "No nuts", "No medicine", "None known, but asthma", "NKDA. EpiPen in bag", "No known allergies except peanuts".
 */
export function saysSomething(text: unknown): boolean {
  const parts = String(text ?? '').toLowerCase().replace(/[’‘]/g, "'").replace(/\bn\s*\/\s*a\b/g, 'na').split(/[.,;:!?/()\[\]\n]+|\s-+\s/).map(part => part.replace(/\s+/g, ' ').trim());
  return parts.some(part => part !== '' && (!NOTHING_SAID.test(part) || (MAY_BE_A_RULE.test(part) && !ABOUT_A_FACT.test(part))));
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
/**
 * SQL for the letters of a name as nameWords has them, with one space between words, to look for typed words in.
 * gn_name says whether two names are one. It is a function with its own settings, too slow for every student at once.
 * `expr` is our own SQL, never something typed.
 */
export const nameLettersSql = (expr: string): string =>
  `regexp_replace(translate(replace(replace(replace(replace(regexp_replace(lower(normalize(${expr}, NFKD)), '[\\u0300-\\u036f''’‘\`.]', '', 'g'), 'æ', 'ae'), 'œ', 'oe'), 'ß', 'ss'), 'þ', 'th'), 'øłđðı', 'olddi'), '[\\x01-\\x2f\\x3a-\\x60\\x7b-\\xbf\\u2000-\\u206f]+', ' ', 'g')`;
/** One name, also when a space is in another place: O'Brien and O Brien, Van Dyke and Vandyke. */
export const sameName = (a: unknown, b: unknown): boolean => { const x = nameWords(a).join(''); return x !== '' && x === nameWords(b).join(''); };

/** The words, and every row of words next to each other as one: "o", "brien", and "obrien". */
const rows = (words: string[]): string[][] => words.flatMap((_, from) => words.slice(from).map((_, n) => words.slice(from, from + n + 1)));
const runs = (words: string[]): string[] => rows(words).map(row => row.join(''));
const inside = (words: string[], other: string[]): boolean => { const all = runs(other); return words.every(word => all.includes(word)); };
/** All words of one name are in the other, like a middle name that is written only once. Both have two words or more. */
const covers = (x: string[], y: string[]): boolean => x.length > 1 && y.length > 1 && (inside(x, y) || inside(y, x));

/** Whether two children may be one: the same name, also when only one of them has a middle name. gn_one_name in migration 222 says the same. */
export const maybeOneName = (a: unknown, b: unknown): boolean => sameName(a, b) || covers(nameWords(a), nameWords(b));

/**
 * Whether the person at the door may be somebody on the "may not pick up" list: a nickname, a middle
 * name, a second last name, or one wrong letter in the first and in the last name. It cannot know every way
 * to write a name (Kim Lee, Kim Li), so it is only extra help. What holds is in whoIsHere: while anybody is on
 * that list, somebody who is not on file for pickup needs a photo ID.
 */
export function mayBe(person: unknown, listed: unknown): boolean {
  const [who, not] = [nameWords(person), nameWords(listed)];
  if (!who.length || !not.length) return false;
  if (sameName(person, listed) || inside(not, who) || inside(who, not)) return true;
  const [first, ...last] = who, [notFirst, ...notLast] = not;
  const startsTheSame = first.startsWith(notFirst) || notFirst.startsWith(first) || (first.length > 2 && first.slice(0, 3) === notFirst.slice(0, 3));
  // Jon Smyth for John Smith, Mike Le for Michael Lee. Kim Lee and Tim Lee have one last name, and "family" asks about that.
  if (!startsTheSame) return !sharesOne(last, notLast) && (isTypo([first], [notFirst]) || (first.length > 2 && first.slice(0, 2) === notFirst.slice(0, 2))) && isTypo(last, notLast);
  return sharesOne(last, notLast) || isInitial(last, notLast) || isInitial(notLast, last) || isTypo(last, notLast);
}
/** "Pat E." for Pat Example. */
const isInitial = (short: string[], long: string[]): boolean => short.length === 1 && short[0].length === 1 && long.some(word => word.startsWith(short[0]));
/** A name with a wrong letter: Exampel for Example, Smyth for Smith, Le for Lee. Two wrong letters only in a longer name that starts the same. */
function isTypo(a: string[], b: string[]): boolean {
  const [these, those] = lastNames(a, b);
  return these.some(x => those.some(y => {
    const short = Math.min(x.length, y.length), off = short < 2 ? 9 : lettersOff(x, y);
    return off <= 1 || (off === 2 && short > 4 && x[0] === y[0]);
  }));
}
/** How many letters are wrong, missing, or too many. Two letters in the wrong order are one mistake. */
function lettersOff(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 9;
  const rows = [Array.from({ length: b.length + 1 }, (_, j) => j)];
  for (let i = 1; i <= a.length; i += 1) {
    rows[i] = [i];
    for (let j = 1; j <= b.length; j += 1) {
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
    }
  }
  return rows[a.length][b.length];
}
/** Small words inside a last name. Alone they say nothing: De Leon and De La Cruz are two names. */
const LINK = /^(de|del|la|las|los|van|von|der|den)$/;
/** The last names of two people to compare. "Van" counts alone only when it is all there is, like Kim Van. */
function lastNames(a: string[], b: string[]): [string[], string[]] {
  const isLink = (word: string) => LINK.test(word);
  if (a.every(isLink) || b.every(isLink)) return [runs(a), runs(b)];
  const without = (words: string[]) => rows(words).filter(row => !row.every(isLink)).map(row => row.join(''));
  return [without(a), without(b)];
}
const sharesOne = (a: string[], b: string[]): boolean => { const [x, y] = lastNames(a, b); return x.some(word => y.includes(word)); };

type Near = 'same' | 'close' | 'family' | null;
/**
 * How close the person at the door is to a name on the "may not pick up" list.
 *   same    it is that name, also with a middle name. Nobody gets past.
 *   close   it may be that person under a short name, Pat and Patrick, or with a wrong letter. Staff look at an ID.
 *   family  only the last name is the same. Bob and Robert look like this, so staff look too.
 * "Boyfriend Rick Stone" is also read as Rick Stone. Son and My can be a first name, so the whole name is read too.
 */
export function closeTo(person: unknown, listed: unknown): Near {
  const whole = howClose(nameWords(person), nameWords(listed));
  const [who, not] = [withoutWho(nameWords(person)), withoutWho(nameWords(listed))];
  // One word that is left says little, so it counts only when the whole name said nothing.
  if (whole === 'same' || !who.length || !not.length || (whole && (who.length < 2 || not.length < 2))) return whole;
  const bare = howClose(who, not), order: Near[] = ['same', 'close', 'family', null];
  return order[Math.min(order.indexOf(whole), order.indexOf(bare))];
}
function howClose(who: string[], not: string[]): Near {
  if (sameName(who.join(' '), not.join(' ')) || covers(who, not)) return 'same';
  if (mayBe(who.join(' '), not.join(' '))) return 'close';
  return sharesOne(who.slice(1), not.slice(1)) ? 'family' : null;
}

/** Words for a relative. They are no name. */
const KIN = /^(step|god|grand|great)*(dad|daddy|father|mom|mommy|momma|mama|mum|mother)s?$|^(step|god|grand|great)+parents?$|^parents$|^(grand|gram)(ma|pa)s?$|^gramps$|^granny$|^poppa$|^abuel[ao]$/;
/** Somebody of the child. No last name either: "mean uncle", "Avery neighbor". */
const RELATIVE = /^((step|half)*(brother|sister|sibling)|step(son|daughter)|uncle|aunt|auntie|guardian|boyfriend|girlfriend|husband|wife|nanny|babysitter|neighbor)s?$/;
/** Words in front of a name that tell who somebody is. A name can look like them: Heung Son, Maxine Friend, Marc Parent, Pat Little. */
const BEFORE_A_NAME = /^(son|daughter|cousin|parent|partner|friend|papa|nana|tia|tio|oma|opa|ex|step|maternal|paternal|his|her|their|the|my|a|bio|biological|birth|non|adoptive|legal|former|current|older|oldest|younger|youngest|big|little|other|another|both|new|old|male|female|no|this|that)s?$/;
/** Of these, the ones that are a whole first name too: Son Tran, My Nguyen, The Nguyen, No Lee. "Papa Joe" and "Nana Sue" are not. */
const A_FIRST_NAME_TOO = /^(son|my|her|the|no|a|tia|tio)$/;
/** Words that can be in a name, but are none when nothing else is there: "Court paper", "Foster parent", "See below", "Call first". */
const SAYS_NO_NAME = /^(court|see|call|ask|tell|text|check|first|one|two|foster|single|host|elder|twin|papers?|below|above|office|driver|man|woman|guy|lady|person|kids?|child|children|teacher|coach|sitter|roommate|stranger)$/;
/** How somebody looks. At the end it is a last name: Pat White, Kim Young. */
const LOOKS = /^(white|black|brown|gr[ae]y|green|red|blue|silver|blond|blonde|bald|tall|short|mean|angry|young|big|little)$/;
/** Words that are in no name. */
const NOT_A_NAME = /^(of|anyone|anybody|someone|somebody|something|everyone|everybody|nobody|others|people|family|relatives?|except|besides|unless|without|with|from|who|not|any|only|is|was|him|them|if|when|custodial|noncustodial|custody|unknown|unsure|orders?|restraining|notes?|names?|lastname|file|paperwork|tbd|police|cops?|truck|car|suv|minivan|vehicle|inlaws?)$/;
const tellsWho = (word: string): boolean => KIN.test(word) || RELATIVE.test(word) || BEFORE_A_NAME.test(word);
/** "Uncle Bob Sample" is Bob Sample. */
function withoutWho(words: string[]): string[] {
  const from = words.findIndex(word => !tellsWho(word));
  return from < 0 ? [] : words.slice(from);
}
/**
 * Whether this can stop somebody at the door. `first` and `last` are the child's.
 *   yes  a first and a last name
 *   ask  it has a word that often tells who somebody is, and is a name too: Marc Parent, The Nguyen, Guy Sample. Staff say once that it is the full name.
 *   no   "Dad", "Avery's dad", "Older brother", "Court order", "Uncle Bob", "Papa Joe", "White truck", "Pat E.", and "Avery parent" for the child Avery.
 */
export function fullNameKind(name: unknown, first: unknown = '', lastOf: unknown = ''): 'yes' | 'ask' | 'no' {
  const all = nameWords(name), last = all[all.length - 1] ?? '', rest = withoutWho(all);
  // One letter is not a last name. "Pat J Sample" is fine.
  if (all.length < 2 || last.length < 2 || all.some(word => NOT_A_NAME.test(word)) || /['’]s\s/.test(tidy(name)) || / in laws?( |$)/.test(all.join(' '))) return 'no';
  if (rest.some(word => KIN.test(word) || RELATIVE.test(word))) return 'no';
  // The child's own name and who it is: "Avery parent", "Sample dad". The child can be a Parent too.
  // Son Nguyen for the child Avery Nguyen is a name: only the last name is the child's, and Son is a first name.
  const isOf = (names: string[], word: string) => names.some(one => word === one || word === one + 's');
  const firsts = nameWords(first), own = [...firsts, ...nameWords(lastOf)], who = all.filter(word => !isOf(own, word));
  if (who.length && who.length < all.length && who.every(tellsWho) && (all.some(word => isOf(firsts, word)) || !who.every(word => A_FIRST_NAME_TOO.test(word)))) return 'no';
  // Two words, and the first is Son, My, or The: a whole name, or "The driver".
  if (all.length === 2 && tellsWho(all[0])) return A_FIRST_NAME_TOO.test(all[0]) && (last === 'her' || (!tellsWho(last) && !SAYS_NO_NAME.test(last))) ? 'ask' : 'no';
  const parts = rest.filter(word => word.length > 1), isName = (word: string) => !tellsWho(word) && !SAYS_NO_NAME.test(word) && !LOOKS.test(word);
  if (rest.length < 2 || !(parts.some(isName) || LOOKS.test(last))) return 'no';
  return parts.some((word, at) => !isName(word) && !(LOOKS.test(word) && at > 0)) ? 'ask' : 'yes';
}
/** "Grandpa Bill", "Dad Sample", "Avery's dad": it tells who somebody is, so it is not the name on a photo ID. */
export const isNoIdName = (name: unknown): boolean => { const [first = ''] = nameWords(name); return KIN.test(first) || RELATIVE.test(first) || /['’]s\s/.test(tidy(name)); };
/** A name that can go on the list, also when staff are asked about it first. */
export const isFullName = (name: unknown, first?: unknown, last?: unknown): boolean => fullNameKind(name, first, last) !== 'no';

/** "Feb 28, 2027" */
export const shortDay = (day: string) => dayWords(day).replace(/^\S+ /, '');
const WEEKDAY_NAMES = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];
/** "8 classes" */
export const classCount = (n: number): string => (n === 1 ? '1 class' : `${n} classes`);
/** "Mondays" when every meeting is on that weekday, or null. */
export function weekdayWords(days: Array<{ on: string }>): string | null {
  const all = new Set(days.map(day => weekdayOf(day.on)));
  return days.length > 1 && all.size === 1 ? WEEKDAY_NAMES[[...all][0]] : null;
}
/**
 * "Fri Jan 29, 2027", or "Jun 14 to Jun 18, 2027". A weekly class says its weekday and how often it
 * meets, "Mondays, Jan 11 to Mar 1, 2027 (8 classes)", so nobody reads it as eight weeks in a row.
 */
export function whenWords(session: { from: string; to: string; kind?: unknown; days?: Array<{ on: string }> }): string {
  if (session.from === session.to) return dayWords(session.from);
  const start = shortDay(session.from);
  const range = `${session.from.slice(0, 4) === session.to.slice(0, 4) ? start.replace(/, \d{4}$/, '') : start} to ${shortDay(session.to)}`;
  if (!isWeekly(session.kind) || !session.days?.length) return range;
  const weekday = weekdayWords(session.days);
  return `${weekday ? `${weekday}, ` : ''}${range} (${classCount(session.days.length)})`;
}
export const placeWords = (session: { name: string; from: string; to: string; kind?: unknown; days?: Array<{ on: string }> }) => `${session.name}, ${whenWords(session)}`;
