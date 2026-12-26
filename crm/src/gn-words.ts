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

/** "None", "n/a", and the like on a student's page do not say who was asked, so they count as nothing written. */
export function saysSomething(text: unknown): boolean {
  const word = String(text ?? '').trim().toLowerCase().replace(/[.!\s]+$/g, '');
  return word !== '' && !['none', 'no', 'n/a', 'na', 'nka', '-', '--'].includes(word);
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

/** The words of a name without capitals, accents, marks, and endings like Jr. "Sample, Pat" is "Pat Sample". */
export function nameWords(name: unknown): string[] {
  const turned = tidy(name).replace(/^([^,]+),\s*([^,]+)$/, '$2 $1');
  return turned.normalize('NFKD').replace(/[\u0300-\u036f'’‘`.]/g, '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => word && !/^(jr|sr|ii|iii|mr|mrs|ms|dr)$/.test(word));
}
export const sameName = (a: unknown, b: unknown): boolean => { const x = nameWords(a).join(' '); return x !== '' && x === nameWords(b).join(' '); };

/**
 * Whether the person at the door may be somebody on the "may not pick up" list. It asks too
 * often on purpose: a nickname, a middle name, or a second last name must not let them past.
 */
export function mayBe(person: unknown, listed: unknown): boolean {
  const [who, not] = [nameWords(person), nameWords(listed)];
  if (!who.length || !not.length) return false;
  if (not.every(word => who.includes(word)) || who.every(word => not.includes(word))) return true;
  const [first, ...last] = who, [notFirst, ...notLast] = not;
  const startsTheSame = first.startsWith(notFirst) || notFirst.startsWith(first) || (first.length > 2 && first.slice(0, 3) === notFirst.slice(0, 3));
  return startsTheSame && last.some(word => notLast.includes(word));
}

/**
 * How close the person at the door is to a name on the "may not pick up" list.
 *   same    it is that name, also with a middle name. Nobody gets past.
 *   close   it may be that person under a short name: Pat and Patrick. Staff look at an ID.
 *   family  only the last name is the same. Bob and Robert look like this, so staff look too.
 */
export function closeTo(person: unknown, listed: unknown): 'same' | 'close' | 'family' | null {
  const [who, not] = [nameWords(person), nameWords(listed)];
  if (sameName(person, listed)) return 'same';
  if (who.length > 1 && not.length > 1 && (not.every(word => who.includes(word)) || who.every(word => not.includes(word)))) return 'same';
  if (mayBe(person, listed)) return 'close';
  return who.slice(1).some(word => not.slice(1).includes(word)) ? 'family' : null;
}
