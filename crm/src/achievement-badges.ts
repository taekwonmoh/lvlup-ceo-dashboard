/**
 * LVLUP achievements: the list of badges and the rules that decide who has earned one.
 *
 * Nothing here reads the database. Dates in, badges out, so every rule can be tested by itself.
 * achievements.ts reads the facts and saves what this file decides.
 *
 * To change a number (25 classes, 12 weeks, 3 years), a name, or the words, change BADGES below.
 * A badge's `key` is saved with every student who has it, so a key is never renamed or reused.
 * The families' app and the staff page read the names and words from the API, not from a copy.
 * Only the pictures are drawn in each app (badge-art.js), by key.
 */

export type BadgeGroup = 'showing_up' | 'consistency' | 'belt' | 'competitor' | 'community' | 'character' | 'loyalty';
/** The number a badge counts. `streak` is weeks. `blackBelt` is 0 or 1. */
export type StatKey = 'classes' | 'streak' | 'promotions' | 'blackBelt' | 'tournaments' | 'events' | 'camps' | 'referrals' | 'years';

export type BadgeDef = {
  key: string;
  group: BadgeGroup;
  name: string;
  /** How it is earned, said to a family. */
  how: string;
  /** Worked out from what is on file. Missing: an instructor gives it. */
  stat?: StatKey;
  need?: number;
};

export const GROUPS: { key: BadgeGroup; name: string }[] = [
  { key: 'showing_up', name: 'Showing up' },
  { key: 'consistency', name: 'Consistency' },
  { key: 'belt', name: 'Belt journey' },
  { key: 'competitor', name: 'Competitor' },
  { key: 'community', name: 'Community' },
  { key: 'character', name: 'Character' },
  { key: 'loyalty', name: 'Loyalty' },
];

/** A week with no class does not end a streak. Two in a row do. 0 would make every missed week end it. */
export const STREAK_GRACE_WEEKS = 1;

export const BADGES: BadgeDef[] = [
  { key: 'first_class', group: 'showing_up', name: 'First Step', how: 'Take your first class.', stat: 'classes', need: 1 },
  { key: 'classes_25', group: 'showing_up', name: 'Warming Up', how: 'Take 25 classes.', stat: 'classes', need: 25 },
  { key: 'classes_50', group: 'showing_up', name: 'Fifty Strong', how: 'Take 50 classes.', stat: 'classes', need: 50 },
  { key: 'classes_100', group: 'showing_up', name: 'Century Club', how: 'Take 100 classes.', stat: 'classes', need: 100 },
  { key: 'classes_250', group: 'showing_up', name: 'Iron Habit', how: 'Take 250 classes.', stat: 'classes', need: 250 },
  { key: 'classes_500', group: 'showing_up', name: 'Five Hundred Club', how: 'Take 500 classes.', stat: 'classes', need: 500 },

  { key: 'streak_4', group: 'consistency', name: 'On a Roll', how: 'Train 4 weeks in a row. One week off does not break it.', stat: 'streak', need: 4 },
  { key: 'streak_12', group: 'consistency', name: 'Unstoppable', how: 'Train 12 weeks in a row. One week off does not break it.', stat: 'streak', need: 12 },
  { key: 'streak_26', group: 'consistency', name: 'Half-Year Hero', how: 'Train 26 weeks in a row. One week off does not break it.', stat: 'streak', need: 26 },

  { key: 'first_belt', group: 'belt', name: 'New Belt', how: 'Earn your first new belt.', stat: 'promotions', need: 1 },
  { key: 'belts_5', group: 'belt', name: 'Five Belts Up', how: 'Earn 5 new belts.', stat: 'promotions', need: 5 },
  { key: 'black_belt', group: 'belt', name: 'Black Belt', how: 'Earn your black belt.', stat: 'blackBelt', need: 1 },

  { key: 'tournament_1', group: 'competitor', name: 'On the Mat', how: 'Compete in your first tournament.', stat: 'tournaments', need: 1 },
  { key: 'tournament_5', group: 'competitor', name: 'Seasoned Competitor', how: 'Compete in 5 tournaments.', stat: 'tournaments', need: 5 },

  { key: 'event_1', group: 'community', name: 'Joined In', how: 'Come to a LVLUP event.', stat: 'events', need: 1 },
  { key: 'events_5', group: 'community', name: 'Always There', how: 'Come to 5 LVLUP events.', stat: 'events', need: 5 },
  { key: 'camp_1', group: 'community', name: 'Camper', how: 'Come to a LVLUP camp.', stat: 'camps', need: 1 },
  { key: 'referral_1', group: 'community', name: 'LVLUP Ambassador', how: 'A friend your family sent joins LVLUP.', stat: 'referrals', need: 1 },

  { key: 'respect', group: 'character', name: 'Respect', how: 'Given by an instructor for showing respect.' },
  { key: 'leadership', group: 'character', name: 'Leadership', how: 'Given by an instructor for leading by example.' },
  { key: 'perseverance', group: 'character', name: 'Perseverance', how: 'Given by an instructor for not giving up.' },
  { key: 'helping_hand', group: 'character', name: 'Helping Hand', how: 'Given by an instructor for helping someone else.' },

  { key: 'years_1', group: 'loyalty', name: 'One Year Strong', how: 'Train with LVLUP for 1 year.', stat: 'years', need: 1 },
  { key: 'years_3', group: 'loyalty', name: 'Three Years Strong', how: 'Train with LVLUP for 3 years.', stat: 'years', need: 3 },
  { key: 'years_5', group: 'loyalty', name: 'Five Years Strong', how: 'Train with LVLUP for 5 years.', stat: 'years', need: 5 },
  { key: 'years_10', group: 'loyalty', name: 'Decade Club', how: 'Train with LVLUP for 10 years.', stat: 'years', need: 10 },
];

const BY_KEY = new Map(BADGES.map(badge => [badge.key, badge]));
export const badgeOf = (key: unknown): BadgeDef | null => BY_KEY.get(String(key || '')) || null;
/** A badge an instructor gives. */
export const isAwarded = (badge: BadgeDef | null): boolean => !!badge && !badge.stat;

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const day = (value: unknown): string => { const text = String(value || '').slice(0, 10); return DAY.test(text) ? text : ''; };
const ms = (on: string) => Date.parse(on + 'T00:00:00Z');
const iso = (at: number) => new Date(at).toISOString().slice(0, 10);
const sorted = (days: unknown[]): string[] => (days || []).map(day).filter(Boolean).sort();

/** The Monday of the week a day is in. */
export function weekOf(on: string): string {
  const at = ms(on);
  return iso(at - ((new Date(at).getUTCDay() + 6) % 7) * 86400000);
}
const weeksApart = (from: string, to: string) => Math.round((ms(to) - ms(from)) / (7 * 86400000));

/** The same day `years` later. Feb 29 becomes Feb 28. */
export function addYears(on: string, years: number): string {
  const [y, m, d] = on.split('-').map(Number);
  const last = new Date(Date.UTC(y + years, m, 0)).getUTCDate();
  return iso(Date.UTC(y + years, m - 1, Math.min(d, last)));
}

// ---------------------------------------------------------------------------
// Classes
// ---------------------------------------------------------------------------

export type ClassRow = { on: unknown; sessionId?: unknown };

/**
 * One date for each class that counts, oldest first. The rule is the one class-credit.ts uses for
 * belt testing, so a family sees the same number in both places: each class session counts once,
 * and a visit with no session on it (a door check-in, GymDesk history) counts once for its day,
 * and not at all on a day that already has a session.
 */
export function classDays(rows: ClassRow[]): string[] {
  const sessions = new Map<string, string>();
  const dayOnly = new Set<string>();
  for (const row of rows || []) {
    const on = day(row.on);
    if (!on) continue;
    const id = String(row.sessionId || '').trim();
    if (!id) dayOnly.add(on);
    else if (!sessions.has(id) || on < sessions.get(id)!) sessions.set(id, on);
  }
  const out = [...sessions.values()];
  const taken = new Set(out);
  for (const on of dayOnly) if (!taken.has(on)) out.push(on);
  return out.sort();
}

/**
 * Weeks in a row with a class. `reached[n]` is the day the run first got to n weeks.
 * `current` is the run the student is on today, 0 once more weeks have gone by than the grace allows.
 */
export function weekStreaks(days: string[], today: string, grace = STREAK_GRACE_WEEKS): { best: number; current: number; reached: Record<number, string> } {
  const firstDay = new Map<string, string>();
  for (const on of sorted(days)) if (on <= today) { const week = weekOf(on); if (!firstDay.has(week)) firstDay.set(week, on); }
  const weeks = [...firstDay.keys()].sort();
  const reached: Record<number, string> = {};
  let run = 0;
  let best = 0;
  weeks.forEach((week, index) => {
    run = index > 0 && weeksApart(weeks[index - 1], week) <= grace + 1 ? run + 1 : 1;
    if (run > best) best = run;
    if (!reached[run]) reached[run] = firstDay.get(week)!;
  });
  const last = weeks[weeks.length - 1];
  const current = last && weeksApart(last, weekOf(today)) <= grace + 1 ? run : 0;
  return { best, current, reached };
}

// ---------------------------------------------------------------------------
// Everything together
// ---------------------------------------------------------------------------

/** What is on file for one student. Every list is dates, YYYY-MM-DD. */
export type Facts = {
  classes: ClassRow[];
  /** The day of each new belt, not counting the belt a student starts with, and not stripes. */
  promotions: unknown[];
  blackBeltOn: unknown;
  tournaments: unknown[];
  events: unknown[];
  camps: unknown[];
  referrals: unknown[];
  /** The first day with LVLUP, when one is on file. The first class is used when it is earlier. */
  startedOn: unknown;
};

export type Stats = Record<StatKey, number> & { bestStreak: number; firstDay: string | null };
export type Earned = { key: string; earnedOn: string };

export function decide(facts: Facts, today: string): { stats: Stats; earned: Earned[] } {
  const upTo = (days: unknown[]) => sorted(days).filter(on => on <= today);
  const classes = classDays(facts.classes).filter(on => on <= today);
  const streaks = weekStreaks(classes, today);
  const lists: Partial<Record<StatKey, string[]>> = {
    classes,
    promotions: upTo(facts.promotions),
    blackBelt: upTo([facts.blackBeltOn]),
    tournaments: upTo(facts.tournaments),
    events: upTo(facts.events),
    camps: upTo(facts.camps),
    referrals: upTo(facts.referrals),
  };
  const firstDay = [day(facts.startedOn), classes[0] || ''].filter(on => on && on <= today).sort()[0] || null;
  let years = 0;
  if (firstDay) while (addYears(firstDay, years + 1) <= today) years += 1;

  const stats: Stats = {
    classes: classes.length, streak: streaks.current, bestStreak: streaks.best,
    promotions: lists.promotions!.length, blackBelt: lists.blackBelt!.length ? 1 : 0,
    tournaments: lists.tournaments!.length, events: lists.events!.length, camps: lists.camps!.length, referrals: lists.referrals!.length,
    years, firstDay,
  };
  const earned: Earned[] = [];
  for (const badge of BADGES) {
    if (!badge.stat || !badge.need) continue;
    let on = '';
    if (badge.stat === 'streak') on = streaks.reached[badge.need] || '';
    else if (badge.stat === 'years') on = firstDay && years >= badge.need ? addYears(firstDay, badge.need) : '';
    else on = lists[badge.stat]![badge.need - 1] || '';
    if (on) earned.push({ key: badge.key, earnedOn: on });
  }
  return { stats, earned };
}

export type Next = { key: string; have: number; need: number };

/** In each group, the first badge the student does not have yet, and how far along they are. */
export function nextUp(stats: Partial<Stats> | null, has: Set<string>): Next[] {
  const out: Next[] = [];
  const done = new Set<string>();
  for (const badge of BADGES) {
    if (!badge.stat || !badge.need || has.has(badge.key)) continue;
    // One at a time for each number: 50 classes is not "next" while 25 is.
    if (done.has(badge.stat)) continue;
    done.add(badge.stat);
    const have = Math.max(0, Math.min(badge.need, Math.floor(Number(stats?.[badge.stat]) || 0)));
    out.push({ key: badge.key, have, need: badge.need });
  }
  return out;
}
