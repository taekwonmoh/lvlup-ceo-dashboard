/**
 * Black belt rank progression.
 *
 * Mike Moh, 17 Dec 2026. Time in rank, midterm points, tournaments, stripes,
 * classes, and Legacy are computed from the belt award date. Nothing here is
 * stored as a separate eligibility flag, so a promotion, a midterm, a class,
 * a stripe, a tournament, or a Legacy update shows up on the next read.
 *
 * Midterm points restart at each degree: only scores dated on or after
 * rank_start_date count. A score with no date stays on the current degree.
 * There is no minimum number of midterms and no per-score floor.
 *
 * From 2027-01-01 the point targets are 36 / 75 / 115. A student who already
 * held the current rank before that date and already has points dated in that
 * rank before that date keeps 36 / 70 / 100 for the current degree only.
 * 3rd to 4th requires Legacy. 4th degree and above are set with the instructor.
 */

import { canSeeLocation, type Actor } from './auth.ts';
import { blackBeltClassCountSql } from './class-credit.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import type { Sql } from './query.ts';

export const GRANDFATHER_CUTOFF = '2027-01-01';
export const SET_WITH_INSTRUCTOR = 'Set with instructor';

const CHAMPION_NOTE = 'All tournaments must be entered in the Champion (competitive) division — recreational does not count toward rank.';

const STRIPE_KEYS = ['blue', 'black', 'silver', 'gold'] as const;

export const RED_BLACK_STRIPE_LABELS = [
  { key: 'blue', label: 'Blue Stripe — Weapons Form' },
  { key: 'black', label: 'Black Stripe — Board Breaks' },
  { key: 'silver', label: 'Silver Stripe — Forms Mastery' },
  { key: 'gold', label: 'Gold Stripe — Sparring Proficiency' },
] as const;

type Rule = {
  nextRank: string;
  pass: string | null;
  years: number | null;
  classes: number | null;
  points: number | null;
  grandfatherPoints: number | null;
  legacy: boolean;
  tournaments: Array<{ key: string; target: number; label: string; windowMonths?: number }>;
  notes: string | null;
};

const RULES: Record<string, Rule> = {
  'songahm.red_black': {
    nextRank: '1st Degree Black Belt',
    pass: '7/10',
    years: null,
    classes: 32,
    points: null,
    grandfatherPoints: null,
    legacy: false,
    tournaments: [{
      key: 'ata',
      target: 1,
      windowMonths: 6,
      label: '1 ATA-sanctioned tournament, including in-school, within 6 months of the test',
    }],
    notes: null,
  },
  'songahm.bb1': {
    nextRank: '2nd Degree Black Belt',
    pass: '8/10',
    years: 1,
    classes: null,
    points: 36,
    grandfatherPoints: 36,
    legacy: false,
    tournaments: [
      { key: 'tourB', target: 1, label: 'Class B+ ATA tournament — Champion division' },
      { key: 'tourC', target: 1, label: 'Class C (in-school) tournament — Champion division' },
    ],
    notes: CHAMPION_NOTE,
  },
  'songahm.bb2': {
    nextRank: '3rd Degree Black Belt',
    pass: '8/10',
    years: 2,
    classes: null,
    points: 75,
    grandfatherPoints: 70,
    legacy: false,
    tournaments: [
      { key: 'tourB', target: 1, label: '1 Class B+ ATA tournament — Champion division' },
      { key: 'tourC', target: 2, label: '2 Class C (in-school) tournaments — Champion division' },
    ],
    notes: CHAMPION_NOTE,
  },
  'songahm.bb3': {
    nextRank: '4th Degree Black Belt',
    pass: '8/10',
    years: 3,
    classes: null,
    points: 115,
    grandfatherPoints: 100,
    legacy: true,
    tournaments: [
      { key: 'tourAA', target: 1, label: '1 Class AA (Nationals) or Worlds — Champion division' },
      { key: 'tourCPlus', target: 2, label: '2 Class C+ tournaments — Champion division' },
    ],
    notes: CHAMPION_NOTE,
  },
};

export type MidtermScore = {
  date?: string | null;
  total?: number | null;
  form?: number | null;
  weapons?: number | null;
  spar?: number | null;
  cycle?: number | null;
  note?: string | null;
};

export type TournamentCredit = {
  date?: string | null;
  req?: string | null;
  division?: string | null;
  name?: string | null;
};

export type BlackBeltProgress = {
  classes?: number | null;
  classesSince?: number | null;
  stripes?: Record<string, unknown> | null;
  stripeCount?: number | null;
  registered?: boolean | null;
  team?: string | null;
  legacy?: boolean | null;
  plan?: string | null;
  planId?: string | null;
  midterms?: MidtermScore[] | null;
  tournaments?: TournamentCredit[] | null;
  tourB?: number | null;
  tourC?: number | null;
  tourAA?: number | null;
  tournament?: boolean | null;
};

export type BlackBeltInput = {
  canonicalId: string;
  rankStartDate?: string | null;
  asOf: string;
  testDate?: string | null;
  progress?: BlackBeltProgress | null;
};

export type TimeInRank = {
  months: number;
  yearsRequired: number | null;
  met: boolean | null;
  earliest: string | null;
  label: string;
};

export type ProgressItem = {
  kind: string;
  key?: string;
  label: string;
  met: boolean;
  detail: string;
  stripes?: Array<{ key: string; label: string; met: boolean }>;
};

export type BlackBeltEvaluation = {
  tracked: boolean;
  status: 'eligible' | 'in_progress' | 'set_with_instructor';
  eligible: boolean;
  pass: string | null;
  points: number;
  pointsTarget: number | null;
  defaultTarget: number | null;
  grandfathered: boolean;
  badge: string | null;
  priorPoints: number;
  timeInRank: TimeInRank;
  items: ProgressItem[];
  missing: string[];
  currentMidterms: MidtermScore[];
  priorMidterms: MidtermScore[];
  rankStartDate: string | null;
};

export function blackBeltCanonical(system: string, key: string): string | null {
  if (system !== 'taekwondo') return null;
  if (key === 'red_black') return 'songahm.red_black';
  if (/^bb[1-9]$/.test(key)) return `songahm.${key}`;
  return null;
}

export function degreeNumber(canonicalId: string): number | null {
  const match = /^songahm\.bb([1-9])$/.exec(canonicalId);
  return match ? Number(match[1]) : null;
}

export function isSetWithInstructor(canonicalId: string): boolean {
  const n = degreeNumber(canonicalId);
  return n != null && n >= 4;
}

export function bbRankOfCanonical(canonicalId: string): string | null {
  if (canonicalId === 'songahm.red_black') return 'red-black';
  const n = degreeNumber(canonicalId);
  if (n == null) return null;
  if (n === 1) return '1st';
  if (n === 2) return '2nd';
  if (n === 3) return '3rd';
  if (n === 4) return '4d';
  return `${n}th`;
}

function iso(value: unknown): string {
  const text = String(value || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
}

function num(value: unknown): number {
  if (value == null || value === '') return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function midtermScore(row: MidtermScore | null | undefined): number {
  if (!row) return 0;
  const rec = row as Record<string, unknown>;
  if (rec.total != null && rec.total !== '') return num(rec.total);
  const weapons = rec.weapons != null && rec.weapons !== '' ? num(rec.weapons) : num(rec.cycle);
  return num(rec.form) + weapons + num(rec.spar);
}

function pad(n: number): string {
  return (n < 10 ? '0' : '') + n;
}

export function addYears(isoDate: string, years: number): string {
  const parts = isoDate.split('-').map(Number);
  if (parts.length < 3 || parts.some(part => !Number.isFinite(part))) return '';
  const year = parts[0] + years;
  const month = parts[1];
  let day = parts[2];
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > last) day = last;
  return `${year}-${pad(month)}-${pad(day)}`;
}

export function addMonths(isoDate: string, months: number): string {
  const parts = isoDate.split('-').map(Number);
  if (parts.length < 3 || parts.some(part => !Number.isFinite(part))) return '';
  const index = parts[1] - 1 + months;
  const year = parts[0] + Math.floor(index / 12);
  const monthIndex = ((index % 12) + 12) % 12;
  let day = parts[2];
  const last = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  if (day > last) day = last;
  return `${year}-${pad(monthIndex + 1)}-${pad(day)}`;
}

export function monthsBetween(from: string, to: string): number {
  if (!from || !to || to < from) return 0;
  const a = from.split('-').map(Number);
  const b = to.split('-').map(Number);
  let months = (b[0] - a[0]) * 12 + (b[1] - a[1]);
  if (b[2] < a[2]) months -= 1;
  return Math.max(0, months);
}

export function timeInRank(rankStart: string | null, asOf: string, years: number | null): TimeInRank {
  const start = iso(rankStart);
  const months = start ? monthsBetween(start, asOf) : 0;
  if (years == null) {
    return {
      months,
      yearsRequired: null,
      met: true,
      earliest: null,
      label: 'No minimum time in rank',
    };
  }
  if (!start) {
    return { months: 0, yearsRequired: years, met: false, earliest: null, label: 'No rank-start date' };
  }
  const earliest = addYears(start, years);
  const met = asOf >= earliest;
  return {
    months,
    yearsRequired: years,
    met,
    earliest,
    label: met ? `✓ ${years} yr met` : `${months} mo / ${years} yr`,
  };
}

export function splitMidterms(rows: MidtermScore[] | null | undefined, rankStart: string | null): {
  current: MidtermScore[];
  prior: MidtermScore[];
} {
  const start = iso(rankStart);
  const current: MidtermScore[] = [];
  const prior: MidtermScore[] = [];
  for (const row of rows || []) {
    const date = iso(row?.date);
    if (date && start && date < start) prior.push(row);
    else current.push(row);
  }
  return { current, prior };
}

function sumScores(rows: MidtermScore[]): number {
  return rows.reduce((sum, row) => sum + midtermScore(row), 0);
}

export function preCutoffPoints(rows: MidtermScore[], rankStart: string | null, cutoff = GRANDFATHER_CUTOFF): number {
  const start = iso(rankStart);
  let total = 0;
  for (const row of rows) {
    const date = iso(row?.date);
    if (!date || date >= cutoff) continue;
    if (start && date < start) continue;
    total += midtermScore(row);
  }
  return total;
}

export function legacyMember(progress: BlackBeltProgress | null | undefined): boolean {
  if (!progress) return false;
  if (progress.legacy === true) return true;
  const team = String(progress.team || '').trim().toLowerCase();
  if (team === 'legacy') return true;
  const planId = String(progress.planId || '').trim().toLowerCase();
  if (planId === 'legacy') return true;
  const plan = String(progress.plan || '').trim().toLowerCase();
  return plan === 'legacy';
}

function stripeState(progress: BlackBeltProgress): { known: boolean; count: number; named: Record<string, boolean> } {
  const raw = progress.stripes || {};
  const named: Record<string, boolean> = {};
  let known = false;
  let count = 0;
  for (const key of STRIPE_KEYS) {
    if (raw[key] != null && raw[key] !== '') known = true;
    const on = raw[key] === true || num(raw[key]) > 0;
    named[key] = on;
    if (on) count += 1;
  }
  if (!known) count = Math.max(0, Math.floor(num(progress.stripeCount)));
  return { known, count, named };
}

function classCount(progress: BlackBeltProgress): number {
  return Math.max(0, Math.floor(num(progress.classes)), Math.floor(num(progress.classesSince)));
}

function datedTournaments(progress: BlackBeltProgress): TournamentCredit[] {
  return (progress.tournaments || []).filter(row => iso(row?.date));
}

function matchesKey(req: string, key: string): boolean {
  if (key === 'ata') return req === 'ata' || req === 'in_school' || req === 'tourB' || req === 'tourC' || req === 'tourAA';
  if (key === 'tourCPlus') return req === 'tourC' || req === 'in_school' || req === 'tourB';
  if (key === 'tourC') return req === 'tourC' || req === 'in_school';
  return req === key;
}

function snapshotCount(progress: BlackBeltProgress, key: string): number {
  const b = Math.max(0, Math.floor(num(progress.tourB)));
  const c = Math.max(0, Math.floor(num(progress.tourC)));
  const aa = Math.max(0, Math.floor(num(progress.tourAA)));
  if (key === 'tourB') return b;
  if (key === 'tourC') return c;
  if (key === 'tourCPlus') return c + b;
  if (key === 'tourAA') return aa;
  if (key === 'ata') {
    if (progress.tournament === true) return 1;
    return b + c + aa > 0 ? 1 : 0;
  }
  return 0;
}

function tournamentCount(
  progress: BlackBeltProgress,
  key: string,
  rankStart: string | null,
  testDate: string,
  windowMonths: number | null,
): number {
  const dated = datedTournaments(progress);
  if (!dated.length) return snapshotCount(progress, key);
  const start = iso(rankStart);
  const windowStart = windowMonths ? addMonths(testDate, -windowMonths) : '';
  const champion = key !== 'ata';
  let count = 0;
  for (const row of dated) {
    const date = iso(row.date);
    if (!date || date > testDate) continue;
    if (start && date < start) continue;
    if (windowStart && date < windowStart) continue;
    const division = String(row.division || '').trim().toLowerCase();
    if (division === 'recreational') continue;
    if (champion && division !== 'champion') continue;
    if (!matchesKey(String(row.req || ''), key)) continue;
    count += 1;
  }
  return count;
}

function blank(status: BlackBeltEvaluation['status'], eligible: boolean): BlackBeltEvaluation {
  return {
    tracked: status !== 'eligible' || eligible,
    status,
    eligible,
    pass: null,
    points: 0,
    pointsTarget: null,
    defaultTarget: null,
    grandfathered: false,
    badge: null,
    priorPoints: 0,
    timeInRank: { months: 0, yearsRequired: null, met: null, earliest: null, label: '' },
    items: [],
    missing: [],
    currentMidterms: [],
    priorMidterms: [],
    rankStartDate: null,
  };
}

export function evaluateBlackBelt(input: BlackBeltInput): BlackBeltEvaluation {
  const id = String(input.canonicalId || '');
  const asOf = iso(input.asOf);
  const start = iso(input.rankStartDate);
  const progress = input.progress || {};
  const split = splitMidterms(progress.midterms, start);
  const points = sumScores(split.current);
  const priorPoints = sumScores(split.prior);

  if (isSetWithInstructor(id)) {
    const months = start ? monthsBetween(start, asOf) : 0;
    return {
      tracked: true,
      status: 'set_with_instructor',
      eligible: false,
      pass: null,
      points,
      pointsTarget: null,
      defaultTarget: null,
      grandfathered: false,
      badge: null,
      priorPoints,
      timeInRank: { months, yearsRequired: null, met: null, earliest: null, label: SET_WITH_INSTRUCTOR },
      items: [],
      missing: [],
      currentMidterms: split.current,
      priorMidterms: split.prior,
      rankStartDate: start || null,
    };
  }

  const rule = RULES[id];
  if (!rule) {
    const empty = blank('eligible', true);
    empty.tracked = false;
    empty.points = points;
    empty.priorPoints = priorPoints;
    empty.currentMidterms = split.current;
    empty.priorMidterms = split.prior;
    empty.rankStartDate = start || null;
    return empty;
  }

  const earlier = preCutoffPoints(split.current, start);
  const grandfathered = !!(
    rule.grandfatherPoints != null
    && start
    && start < GRANDFATHER_CUTOFF
    && earlier > 0
  );
  const pointsTarget = rule.points == null
    ? null
    : (grandfathered ? rule.grandfatherPoints : rule.points);
  const badge = grandfathered && pointsTarget != null && pointsTarget !== rule.points
    ? `Grandfathered: ${pointsTarget} pts`
    : null;
  const testDate = iso(input.testDate) || asOf;
  const time = timeInRank(start, asOf, rule.years);
  const items: ProgressItem[] = [];

  if (rule.classes != null) {
    const have = classCount(progress);
    items.push({
      kind: 'classes',
      label: `Attend a minimum of ${rule.classes} classes`,
      met: have >= rule.classes,
      detail: `${have} of ${rule.classes}`,
    });
  }
  if (id === 'songahm.red_black') {
    const stripes = stripeState(progress);
    items.push({
      kind: 'stripes',
      label: 'Earn 4 stripes',
      met: stripes.count >= 4,
      detail: `${stripes.count} of 4`,
      stripes: stripes.known ? RED_BLACK_STRIPE_LABELS.map(row => ({
        key: row.key,
        label: row.label,
        met: !!stripes.named[row.key],
      })) : undefined,
    });
  }
  if (rule.legacy) {
    const onLegacy = legacyMember(progress);
    items.push({
      kind: 'legacy',
      label: 'Legacy membership',
      met: onLegacy,
      detail: onLegacy ? 'Legacy' : 'Legacy is required',
    });
  }
  if (rule.years != null) {
    items.push({
      kind: 'years',
      label: `${rule.years}-year minimum time in rank`,
      met: time.met === true,
      detail: start
        ? `In rank since ${start}${time.earliest ? ` · Earliest ${time.earliest}` : ''}`
        : 'No rank-start date',
    });
  }
  if (pointsTarget != null) {
    items.push({
      kind: 'points',
      label: `${pointsTarget} midterm points`,
      met: points >= pointsTarget,
      detail: `${points} of ${pointsTarget}`,
    });
  }
  if (rule.notes) items.push({ kind: 'note', label: rule.notes, met: true, detail: '' });
  for (const tour of rule.tournaments) {
    const count = tournamentCount(progress, tour.key, start, testDate, tour.windowMonths || null);
    items.push({
      kind: 'tournament',
      key: tour.key,
      label: tour.label,
      met: count >= tour.target,
      detail: `${count} of ${tour.target}`,
    });
  }

  const missing = items.filter(item => item.kind !== 'note' && !item.met).map(item => item.label);
  return {
    tracked: true,
    status: missing.length ? 'in_progress' : 'eligible',
    eligible: missing.length === 0,
    pass: rule.pass,
    points,
    pointsTarget,
    defaultTarget: rule.points,
    grandfathered,
    badge,
    priorPoints,
    timeInRank: time,
    items,
    missing,
    currentMidterms: split.current,
    priorMidterms: split.prior,
    rankStartDate: start || null,
  };
}

type FactRow = {
  member_id?: string;
  first_name?: string;
  last_name?: string;
  location_id?: string;
  bb_rank?: string;
  canonical_rank_id?: string | null;
  rank_start_on?: string | null;
  classes?: number | null;
  classes_since?: number | null;
  stripes?: unknown;
  tour_b?: number | null;
  tour_c?: number | null;
  tour_aa?: number | null;
  registered?: boolean | null;
  tournament?: boolean | null;
  archived?: boolean | null;
  midterms?: unknown;
  tournaments?: unknown;
  classes_done?: number | null;
  legacy?: boolean;
};

function schemaMiss(err: unknown): boolean {
  const code = (err as { code?: string }).code;
  return code === '42P01' || code === '42703';
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value) return {};
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
    } catch {
      return {};
    }
  }
  return typeof value === 'object' ? value as Record<string, unknown> : {};
}

function asMidterms(value: unknown): MidtermScore[] {
  const rows = Array.isArray(value) ? value : [];
  return rows.map(row => {
    const rec = row && typeof row === 'object' ? row as Record<string, unknown> : {};
    return {
      date: iso(rec.date),
      total: rec.total == null ? null : num(rec.total),
      form: rec.form == null ? null : num(rec.form),
      weapons: rec.weapons == null ? null : num(rec.weapons),
      spar: rec.spar == null ? null : num(rec.spar),
    };
  });
}

function asTournaments(value: unknown): TournamentCredit[] {
  const rows = Array.isArray(value) ? value : [];
  return rows.map(row => {
    const rec = row && typeof row === 'object' ? row as Record<string, unknown> : {};
    const req = String(rec.req || '');
    const division = String(rec.division || '');
    return {
      date: iso(rec.date),
      req: req || (rec.isInSchool === true ? 'in_school' : rec.isChampion === true ? 'tourB' : ''),
      division: division || (rec.isChampion === true ? 'champion' : ''),
      name: rec.name == null ? null : String(rec.name),
    };
  });
}

function progressFromRow(row: FactRow, legacy: boolean): BlackBeltProgress {
  const classesDone = row.classes_done == null ? num(row.classes) : num(row.classes_done);
  return {
    classes: Math.max(num(row.classes), classesDone),
    classesSince: num(row.classes_since),
    stripes: asObject(row.stripes),
    registered: row.registered === true,
    legacy,
    midterms: asMidterms(row.midterms),
    tournaments: asTournaments(row.tournaments),
    tourB: num(row.tour_b),
    tourC: num(row.tour_c),
    tourAA: num(row.tour_aa),
    tournament: row.tournament === true,
  };
}

const MIDTERM_JSON = `coalesce((
  select json_agg(json_build_object(
    'date', to_char(mm.midterm_on, 'YYYY-MM-DD'),
    'total', mm.total,
    'form', mm.form,
    'weapons', mm.weapons,
    'spar', mm.spar
  ) order by mm.midterm_on)
  from black_belt_midterms mm
  where mm.member_id = p.member_id and mm.superseded_at is null
), '[]'::json)`;

const TOURNAMENT_JSON = `coalesce((
  select json_agg(json_build_object(
    'date', to_char(tt.event_date, 'YYYY-MM-DD'),
    'name', tt.name,
    'division', tt.division,
    'isChampion', tt.is_champion,
    'isInSchool', tt.is_in_school,
    'req', case
      when tt.is_in_school then 'in_school'
      when tt.is_champion then 'tourB'
      else ''
    end
  ) order by tt.event_date)
  from black_belt_tournaments tt
  where tt.member_id = p.member_id and tt.superseded_at is null
), '[]'::json)`;

const CLASS_COUNT = blackBeltClassCountSql();

function factSql(list: boolean, attendance: boolean, extras: boolean): string {
  const classes = attendance ? `${CLASS_COUNT} as classes_since` : 'null::int as classes_since';
  const extraCols = extras
    ? `p.classes_done, ${TOURNAMENT_JSON} as tournaments,`
    : `null::int as classes_done, '[]'::json as tournaments,`;
  const cols = `p.member_id::text as member_id, p.bb_rank, p.canonical_rank_id,
    to_char(p.rank_start_on, 'YYYY-MM-DD') as rank_start_on,
    p.classes, p.stripes, p.tour_b, p.tour_c, p.tour_aa, p.registered, p.tournament, p.archived,
    ${extraCols}
    ${MIDTERM_JSON} as midterms, ${classes}`;
  if (!list) {
    return `select ${cols} from black_belt_progress p where p.member_id = $1`;
  }
  return `select ${cols}, m.first_name, m.last_name, m.location_id
    from black_belt_progress p
    join members m on m.id = p.member_id
    where p.archived = false
    order by m.last_name, m.first_name`;
}

async function queryFacts(pool: Sql, list: boolean, memberId?: string): Promise<FactRow[]> {
  const params = list ? [] : [memberId];
  try {
    const found = await pool.query(factSql(list, true, true), params);
    return found.rows as FactRow[];
  } catch (err) {
    if (!schemaMiss(err)) throw err;
    try {
      const found = await pool.query(factSql(list, true, false), params);
      return found.rows as FactRow[];
    } catch (mid) {
      if (!schemaMiss(mid)) throw mid;
      try {
        const found = await pool.query(factSql(list, false, false), params);
        return found.rows as FactRow[];
      } catch (again) {
        if (schemaMiss(again)) return [];
        throw again;
      }
    }
  }
}

async function legacySet(pool: Sql, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  try {
    const found = await pool.query(
      `select member_id::text as member_id from legacy_progress where member_id = any($1::uuid[])`,
      [ids],
    );
    return new Set(found.rows.map(row => String(row.member_id)));
  } catch (err) {
    if (schemaMiss(err)) return new Set();
    throw err;
  }
}

export type StaffBlackBelt = {
  rank: string;
  canonicalRankId: string | null;
  rankStartDate: string | null;
  archived: boolean;
  points: number;
  pointsTarget: number | null;
  lastMidterm: string | null;
  midterms: number;
  priorPoints: number;
  progression: BlackBeltEvaluation;
};

function present(row: FactRow, legacy: boolean, canonicalFallback: string | null): StaffBlackBelt {
  const canonical = String(row.canonical_rank_id || canonicalFallback || '');
  const progression = evaluateBlackBelt({
    canonicalId: canonical,
    rankStartDate: row.rank_start_on,
    asOf: chicagoToday(),
    progress: progressFromRow(row, legacy),
  });
  const dates = progression.currentMidterms.map(item => iso(item.date)).filter(Boolean).sort();
  return {
    rank: String(row.bb_rank || ''),
    canonicalRankId: row.canonical_rank_id == null ? (canonical || null) : String(row.canonical_rank_id),
    rankStartDate: progression.rankStartDate,
    archived: row.archived === true,
    points: progression.points,
    pointsTarget: progression.pointsTarget,
    lastMidterm: dates.length ? dates[dates.length - 1] : null,
    midterms: progression.currentMidterms.length,
    priorPoints: progression.priorPoints,
    progression,
  };
}

export async function staffBlackBeltCard(pool: Sql, memberId: string, canonicalFallback: string | null = null): Promise<StaffBlackBelt | null> {
  const rows = await queryFacts(pool, false, memberId);
  if (!rows.length) return null;
  const legacy = await legacySet(pool, [memberId]);
  return present(rows[0], legacy.has(memberId), canonicalFallback);
}

export async function memberBlackBeltView(pool: Sql, memberId: string, canonicalId: string): Promise<StaffBlackBelt> {
  const card = await staffBlackBeltCard(pool, memberId, canonicalId);
  if (card) return card;
  const progression = evaluateBlackBelt({
    canonicalId,
    rankStartDate: null,
    asOf: chicagoToday(),
    progress: {},
  });
  return {
    rank: bbRankOfCanonical(canonicalId) || '',
    canonicalRankId: canonicalId,
    rankStartDate: null,
    archived: false,
    points: progression.points,
    pointsTarget: progression.pointsTarget,
    lastMidterm: null,
    midterms: 0,
    priorPoints: 0,
    progression,
  };
}

export type BlackBeltListRow = StaffBlackBelt & {
  memberId: string;
  firstName: string;
  lastName: string;
  locationId: string;
};

export async function listBlackBelts(pool: Sql, actor: Actor): Promise<BlackBeltListRow[]> {
  const rows = await queryFacts(pool, true);
  const visible = rows.filter(row => canSeeLocation(actor, String(row.location_id || '')));
  const legacy = await legacySet(pool, visible.map(row => String(row.member_id)));
  return visible.map(row => ({
    memberId: String(row.member_id),
    firstName: String(row.first_name || ''),
    lastName: String(row.last_name || ''),
    locationId: String(row.location_id || ''),
    ...present(row, legacy.has(String(row.member_id)), null),
  }));
}

export function isBlackBeltListPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'black-belts' && parts.length === 2;
}

export async function handleBlackBeltList(input: {
  actor: Actor | null;
  pool: Sql;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (input.actor.role !== 'admin' && input.actor.role !== 'staff') {
    throw new CrmError(403, 'forbidden', 'Staff only.');
  }
  const students = await listBlackBelts(input.pool, input.actor);
  return { status: 200, body: { students, charges: false } };
}

export async function syncBlackBeltClock(pool: Sql, memberId: string, canonicalId: string, rankStart: string): Promise<void> {
  const bb = bbRankOfCanonical(canonicalId);
  const start = iso(rankStart);
  if (!bb || !start) return;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(memberId)) return;
  try {
    await pool.query(
      `update black_belt_progress
          set canonical_rank_id = $2,
              bb_rank = $3,
              rank_start_on = $4::date,
              synced_at = now()
        where member_id = $1`,
      [memberId, canonicalId, bb, start],
    );
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === '42P01' || code === '42703' || code === '23514') return;
    throw err;
  }
}
