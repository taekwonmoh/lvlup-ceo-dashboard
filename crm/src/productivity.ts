/**
 * Staff "I have time" recommender and weekly points.
 * Design only. Nothing here writes Firebase, GymDesk, or Postgres.
 * PRODUCTIVITY_ENABLED stays off. persisted stays false.
 *
 * The preview copy is crm/ui/productivity.js. Keep the two in step.
 * crm/test/productivity.test.ts checks they match.
 */
import { assertStaff, type Actor } from './auth.ts';
import { findCardPayload } from './charge-gate.ts';
import { chicagoToday } from './dates.ts';
import { assertDeskSchool } from './desk.ts';
import { CrmError } from './errors.ts';

export const WEEKLY_TARGET = 500;
export const HIGH_VALUE_WEIGHT = 4;
export const MIN_MINUTES = 5;
export const MAX_MINUTES = 480;
export const QUICK_MINUTES = [10, 20, 30, 60, 90, 120, 180] as const;
export const CYCLE_ANCHOR = '2026-10-19';
export const CYCLE_DAYS = 56;

export type Cadence = 'daily' | 'weekly' | 'monthly' | 'cycle' | 'once';
export type Phase = 'daily' | 'weekly' | 'monthly' | 'cycle' | 'backlog';
export type Band = 'overdue' | 'due_today' | 'later';
export type Timing = 'on_time' | 'overdue' | 'open';
export type StaffRole = 'admin' | 'lead' | 'ops' | 'instructor' | 'frontdesk';

export type ProdTask = {
  id: string;
  title: string;
  phase: Phase;
  minutes: number;
  weight: number;
  priority: number;
  cadence: Cadence;
  roles: string[] | null;
  school: string | null;
  dueOffset: number | null;
};

export type StaffMember = {
  id: string;
  name: string;
  role: StaffRole;
  school: string;
  initials: string;
};

export type Award = {
  staffId: string;
  taskId: string;
  periodKey: string;
  onDate: string;
  points: number;
  timing: Timing;
};

export type Claim = { points: number; timing?: Timing; onDate?: string };

export type PackedTask = {
  id: string;
  title: string;
  minutes: number;
  weight: number;
  priority: number;
  vpm: number;
  due: string;
  band: Band;
  reason: string;
  points: number;
};

export type Recommendation = {
  minutes: number;
  planned: number;
  tasks: PackedTask[];
};

const ROLES = new Set<StaffRole>(['admin', 'lead', 'ops', 'instructor', 'frontdesk']);
const BAND_RANK: Record<Band, number> = { overdue: 0, due_today: 1, later: 2 };

export const STAFF: StaffMember[] = [
  { id: 'st-alex', name: 'Alex Moss', role: 'lead', school: 'waunakee', initials: 'AM' },
  { id: 'st-ellis', name: 'Ellis Park', role: 'instructor', school: 'eastmad', initials: 'EP' },
  { id: 'st-rowan', name: 'Rowan Blake', role: 'frontdesk', school: 'verona', initials: 'RB' },
  { id: 'st-harper', name: 'Harper Quinn', role: 'ops', school: 'goninjaW', initials: 'HQ' },
  { id: 'st-micah', name: 'Micah Lane', role: 'frontdesk', school: 'deforest', initials: 'ML' },
];

export const TASKS: ProdTask[] = [
  { id: 'daily-open', title: 'Open the school', phase: 'daily', minutes: 8, weight: 2, priority: 1, cadence: 'daily', roles: null, school: null, dueOffset: null },
  { id: 'daily-bathroom', title: 'Bathroom photo', phase: 'daily', minutes: 5, weight: 2, priority: 2, cadence: 'daily', roles: null, school: null, dueOffset: null },
  { id: 'daily-floor', title: 'Training floor photo', phase: 'daily', minutes: 8, weight: 2, priority: 2, cadence: 'daily', roles: ['instructor', 'lead'], school: null, dueOffset: null },
  { id: 'daily-close', title: 'Close the school', phase: 'daily', minutes: 12, weight: 3, priority: 1, cadence: 'daily', roles: null, school: null, dueOffset: null },
  { id: 'weekly-garbage', title: 'Take out garbage', phase: 'weekly', minutes: 20, weight: 2, priority: 3, cadence: 'weekly', roles: ['instructor', 'lead'], school: null, dueOffset: null },
  { id: 'weekly-mop', title: 'Wet-mop the mats', phase: 'weekly', minutes: 25, weight: 2, priority: 3, cadence: 'weekly', roles: ['instructor', 'lead'], school: null, dueOffset: null },
  { id: 'weekly-bday', title: 'Invite birthday families', phase: 'weekly', minutes: 15, weight: 4, priority: 2, cadence: 'weekly', roles: ['lead', 'frontdesk'], school: null, dueOffset: null },
  { id: 'weekly-publish', title: 'Publish next week', phase: 'weekly', minutes: 12, weight: 3, priority: 2, cadence: 'weekly', roles: ['lead', 'ops'], school: null, dueOffset: null },
  { id: 'monthly-roster', title: 'Sync the roster', phase: 'monthly', minutes: 20, weight: 2, priority: 3, cadence: 'monthly', roles: ['lead', 'ops'], school: null, dueOffset: null },
  { id: 'monthly-pastdue', title: 'Review past-due drafts', phase: 'monthly', minutes: 20, weight: 4, priority: 2, cadence: 'monthly', roles: ['lead', 'ops'], school: null, dueOffset: null },
  { id: 'cycle-party', title: 'Book a party', phase: 'cycle', minutes: 20, weight: 4, priority: 2, cadence: 'cycle', roles: ['lead', 'frontdesk'], school: null, dueOffset: null },
  { id: 'cycle-bday', title: 'Invite birthday families', phase: 'cycle', minutes: 15, weight: 3, priority: 3, cadence: 'cycle', roles: ['lead', 'frontdesk'], school: null, dueOffset: null },
  { id: 'bk-trial-waunakee', title: 'Overdue trial follow-up', phase: 'backlog', minutes: 12, weight: 5, priority: 1, cadence: 'once', roles: ['lead', 'frontdesk'], school: 'waunakee', dueOffset: -2 },
  { id: 'bk-trial-verona', title: 'Overdue trial follow-up', phase: 'backlog', minutes: 12, weight: 5, priority: 1, cadence: 'once', roles: ['lead', 'frontdesk'], school: 'verona', dueOffset: -4 },
  { id: 'bk-trial-eastmad', title: 'Overdue trial follow-up', phase: 'backlog', minutes: 10, weight: 5, priority: 1, cadence: 'once', roles: ['lead', 'frontdesk'], school: 'eastmad', dueOffset: -1 },
  { id: 'bk-lead-waunakee', title: 'Lead follow-up', phase: 'backlog', minutes: 15, weight: 5, priority: 1, cadence: 'once', roles: ['lead', 'frontdesk'], school: 'waunakee', dueOffset: 0 },
  { id: 'bk-lead-goninja', title: 'Lead follow-up', phase: 'backlog', minutes: 15, weight: 5, priority: 1, cadence: 'once', roles: ['lead', 'frontdesk'], school: 'goninjaW', dueOffset: 0 },
  { id: 'bk-clean', title: 'Cleaning pass', phase: 'backlog', minutes: 20, weight: 2, priority: 2, cadence: 'once', roles: ['instructor', 'lead'], school: null, dueOffset: -1 },
  { id: 'bk-props', title: 'Prop prep for the next class', phase: 'backlog', minutes: 30, weight: 2, priority: 3, cadence: 'once', roles: ['instructor'], school: null, dueOffset: 2 },
  { id: 'bk-social', title: 'Social post from class', phase: 'backlog', minutes: 25, weight: 4, priority: 2, cadence: 'once', roles: ['lead', 'ops'], school: null, dueOffset: 0 },
];

export function addDays(iso: string, days: number) {
  const parts = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

export function mondayOf(iso: string) {
  const parts = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  const day = dt.getUTCDay();
  const delta = day === 0 ? -6 : 1 - day;
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

export function daysBetween(start: string, end: string) {
  const a = Date.parse(start + 'T00:00:00Z');
  const b = Date.parse(end + 'T00:00:00Z');
  return Math.round((b - a) / 86400000);
}

export function cycleStart(iso: string) {
  const elapsed = daysBetween(CYCLE_ANCHOR, iso);
  if (elapsed >= 0) return addDays(CYCLE_ANCHOR, Math.floor(elapsed / CYCLE_DAYS) * CYCLE_DAYS);
  const steps = Math.ceil(-elapsed / CYCLE_DAYS);
  return addDays(CYCLE_ANCHOR, -steps * CYCLE_DAYS);
}

export function monthEnd(iso: string) {
  const parts = iso.split('-').map(Number);
  const last = new Date(Date.UTC(parts[0], parts[1], 0)).getUTCDate();
  return iso.slice(0, 8) + String(last).padStart(2, '0');
}

export function dueDate(task: ProdTask, onDate: string) {
  if (task.cadence === 'once') return addDays(onDate, task.dueOffset == null ? 0 : task.dueOffset);
  if (task.cadence === 'daily') return onDate;
  if (task.cadence === 'weekly') return addDays(mondayOf(onDate), 6);
  if (task.cadence === 'monthly') return monthEnd(onDate);
  return addDays(cycleStart(onDate), CYCLE_DAYS - 1);
}

export function periodKey(task: ProdTask, onDate: string) {
  if (task.cadence === 'once') return 'once';
  if (task.cadence === 'daily') return onDate;
  if (task.cadence === 'weekly') return mondayOf(onDate);
  if (task.cadence === 'monthly') return onDate.slice(0, 7);
  return cycleStart(onDate);
}

export function claimKey(staffId: string, taskId: string, period: string) {
  return staffId + '|' + taskId + '|' + period;
}

export function skipKey(task: ProdTask, onDate: string) {
  return task.id + '|' + periodKey(task, onDate);
}

export function bandOf(due: string, onDate: string): Band {
  if (due < onDate) return 'overdue';
  if (due === onDate) return 'due_today';
  return 'later';
}

export function valuePerMinute(task: { weight: number; minutes: number }) {
  if (!task.minutes) return 0;
  return Math.round((task.weight * 1000) / task.minutes);
}

export function taskVisible(task: ProdTask, role: string, school: string) {
  if (task.school && task.school !== school) return false;
  if (role === 'admin') return true;
  if (task.roles && task.roles.length && task.roles.indexOf(role) < 0) return false;
  return true;
}

export function reasonFor(weight: number, band: Band) {
  const high = weight >= HIGH_VALUE_WEIGHT;
  if (band === 'overdue') return high ? 'overdue · high value' : 'overdue';
  if (band === 'due_today') return high ? 'due today · high value' : 'due today';
  if (high) return 'high value';
  return 'fits the time';
}

export function minuteLabel(mins: number) {
  if (mins === 60) return '1 hour';
  if (mins === 120) return '2 hours';
  if (mins === 180) return '3 hours';
  return mins + ' min';
}

export function clampMinutes(value: unknown) {
  const text = String(value == null ? '' : value).trim();
  if (!/^\d{1,3}$/.test(text)) return null;
  const n = Number(text);
  if (n < MIN_MINUTES || n > MAX_MINUTES) return null;
  return n;
}

type Pack = { impact: number; vpm: number; minutes: number; ids: string[] };

function better(a: Pack, b: Pack) {
  if (a.impact !== b.impact) return a.impact > b.impact;
  if (a.vpm !== b.vpm) return a.vpm > b.vpm;
  if (a.minutes !== b.minutes) return a.minutes > b.minutes;
  return a.ids.join('\n') < b.ids.join('\n');
}

export function knapsack(items: Array<{ id: string; minutes: number; weight: number; vpm: number }>, capacity: number): Pack {
  const cap = Math.max(0, Math.floor(capacity));
  const ordered = items.slice().sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const dp: Array<Pack | null> = new Array(cap + 1).fill(null);
  dp[0] = { impact: 0, vpm: 0, minutes: 0, ids: [] };
  for (const item of ordered) {
    if (item.minutes <= 0 || item.minutes > cap) continue;
    for (let c = cap; c >= item.minutes; c--) {
      const prev = dp[c - item.minutes];
      if (!prev) continue;
      const next: Pack = {
        impact: prev.impact + item.weight,
        vpm: prev.vpm + item.vpm,
        minutes: prev.minutes + item.minutes,
        ids: prev.ids.concat(item.id),
      };
      const cur = dp[c];
      if (!cur || better(next, cur)) dp[c] = next;
    }
  }
  let best = dp[0] as Pack;
  for (let c = 1; c <= cap; c++) {
    const cur = dp[c];
    if (cur && better(cur, best)) best = cur;
  }
  return best;
}

export function recommend(input: {
  tasks: ProdTask[];
  role: string;
  school: string;
  minutes: number;
  onDate: string;
  skip?: string[];
}): Recommendation {
  const minutes = Math.max(0, Math.floor(input.minutes));
  const skip = new Set(input.skip || []);
  const eligible = input.tasks.filter(task => {
    if (!taskVisible(task, input.role, input.school)) return false;
    if (task.minutes <= 0 || task.minutes > minutes) return false;
    if (skip.has(skipKey(task, input.onDate))) return false;
    return true;
  }).map(task => {
    const due = dueDate(task, input.onDate);
    return { task, due, band: bandOf(due, input.onDate), vpm: valuePerMinute(task) };
  });

  let remaining = minutes;
  const chosen: typeof eligible = [];
  const bands: Band[] = ['overdue', 'due_today', 'later'];
  for (const band of bands) {
    if (remaining < 1) break;
    const pool = eligible.filter(row => row.band === band);
    const pack = knapsack(pool.map(row => ({
      id: row.task.id,
      minutes: row.task.minutes,
      weight: row.task.weight,
      vpm: row.vpm,
    })), remaining);
    for (const id of pack.ids) {
      const row = pool.find(item => item.task.id === id);
      if (!row) continue;
      chosen.push(row);
      remaining -= row.task.minutes;
    }
  }

  const tasks = chosen.map(row => {
    const scored = scorePoints(row.task, input.onDate, row.due);
    return {
      id: row.task.id,
      title: row.task.title,
      minutes: row.task.minutes,
      weight: row.task.weight,
      priority: row.task.priority,
      vpm: row.vpm,
      due: row.due,
      band: row.band,
      reason: reasonFor(row.task.weight, row.band),
      points: scored.points,
    };
  }).sort((a, b) => {
    if (a.band !== b.band) return BAND_RANK[a.band] - BAND_RANK[b.band];
    if (a.vpm !== b.vpm) return b.vpm - a.vpm;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const planned = tasks.reduce((sum, row) => sum + row.minutes, 0);
  return { minutes, planned, tasks };
}

export function scorePoints(task: Pick<ProdTask, 'minutes' | 'weight'>, onDate: string, due: string) {
  const base = Math.round(task.minutes * task.weight);
  if (!due) return { points: Math.max(0, base), timing: 'open' as Timing, base };
  if (onDate <= due) return { points: Math.max(0, Math.round((base * 6) / 5)), timing: 'on_time' as Timing, base };
  return { points: Math.max(0, Math.round((base * 9) / 10)), timing: 'overdue' as Timing, base };
}

export function award(input: {
  task: ProdTask;
  staffId: string;
  onDate: string;
  claims: Record<string, Claim | undefined>;
}) {
  const due = dueDate(input.task, input.onDate);
  const period = periodKey(input.task, input.onDate);
  const key = claimKey(input.staffId, input.task.id, period);
  const scored = scorePoints(input.task, input.onDate, due);
  if (input.claims && input.claims[key]) {
    return { points: 0, repeat: true, claimKey: key, timing: scored.timing, periodKey: period, due, base: scored.base };
  }
  return { points: scored.points, repeat: false, claimKey: key, timing: scored.timing, periodKey: period, due, base: scored.base };
}

export function dailyScore(awards: Award[], staffId: string, onDate: string) {
  return awards.reduce((sum, row) => (row.staffId === staffId && row.onDate === onDate ? sum + row.points : sum), 0);
}

export function weeklyScore(awards: Award[], staffId: string, weekStart: string) {
  const end = addDays(weekStart, 6);
  return awards.reduce((sum, row) => {
    if (row.staffId !== staffId) return sum;
    if (row.onDate < weekStart || row.onDate > end) return sum;
    return sum + row.points;
  }, 0);
}

export function paceLabel(points: number, target = WEEKLY_TARGET) {
  if (points >= target) return 'Target met';
  if (points <= 0) return 'Fresh start';
  if (points / target >= 0.4) return 'On the way';
  return 'Building';
}

export function encouragement(points: number, target = WEEKLY_TARGET) {
  if (points <= 0) return 'A fresh start. A few minutes still counts.';
  if (points >= target) return 'Target met. Extra work still adds to the week.';
  if (points / target >= 0.75) return 'Almost there. This week is in good shape.';
  if (points / target >= 0.4) return 'On the way. Every check adds to the week.';
  return 'Nice start. The week builds from here.';
}

export function weekHistory(awards: Award[], staffId: string, onDate: string, weeks = 4) {
  const start = mondayOf(onDate);
  const rows = [];
  for (let i = weeks - 1; i >= 0; i--) {
    const weekStart = addDays(start, -7 * i);
    const points = weeklyScore(awards, staffId, weekStart);
    rows.push({
      weekStart,
      points,
      target: WEEKLY_TARGET,
      label: paceLabel(points),
    });
  }
  return rows;
}

export function managerWeek(staff: StaffMember[], awards: Award[], onDate: string) {
  const week = mondayOf(onDate);
  return staff.map(person => {
    const points = weeklyScore(awards, person.id, week);
    const today = dailyScore(awards, person.id, onDate);
    const pct = Math.max(0, Math.min(100, Math.round((points / WEEKLY_TARGET) * 100)));
    return {
      id: person.id,
      name: person.name,
      role: person.role,
      school: person.school,
      initials: person.initials,
      points,
      today,
      pct,
      label: paceLabel(points),
    };
  }).sort((a, b) => b.points - a.points || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export function taskById(id: string) {
  return TASKS.find(task => task.id === id) || null;
}

export function staffById(id: string) {
  return STAFF.find(person => person.id === id) || null;
}

export function extraTask(row: { id: string; title: string; phase?: string; locationId?: string | null }): ProdTask {
  const phase: Phase = row.phase === 'weekly' || row.phase === 'monthly' || row.phase === 'cycle' ? row.phase : 'daily';
  return {
    id: row.id,
    title: row.title,
    phase,
    minutes: 15,
    weight: 2,
    priority: 3,
    cadence: phase,
    roles: null,
    school: row.locationId || null,
    dueOffset: null,
  };
}

type SeedSpec = { staffId: string; taskId: string; onDate: string };

function fillDays(out: SeedSpec[], staffId: string, taskIds: string[], week: number, days: number[], today: string) {
  const monday = addDays(mondayOf(today), week * 7);
  for (const day of days) {
    const onDate = addDays(monday, day);
    if (onDate > today) continue;
    for (const taskId of taskIds) out.push({ staffId, taskId, onDate });
  }
}

export function seedAwards(today: string): Award[] {
  const specs: SeedSpec[] = [];
  const daily3 = ['daily-open', 'daily-bathroom', 'daily-close'];
  const daily4 = ['daily-open', 'daily-bathroom', 'daily-floor', 'daily-close'];
  fillDays(specs, 'st-alex', daily3, -3, [0, 1, 2], today);
  fillDays(specs, 'st-alex', ['weekly-bday'], -3, [2], today);
  fillDays(specs, 'st-alex', daily4, -2, [0, 1, 2, 3, 4], today);
  fillDays(specs, 'st-alex', ['weekly-bday', 'weekly-publish', 'weekly-mop'], -2, [2], today);
  fillDays(specs, 'st-alex', daily3, -1, [0, 1, 2], today);
  fillDays(specs, 'st-alex', ['weekly-publish'], -1, [2], today);
  fillDays(specs, 'st-alex', ['daily-open', 'daily-bathroom', 'daily-floor'], 0, [0], today);

  fillDays(specs, 'st-ellis', ['daily-open', 'daily-floor', 'daily-close'], -3, [0, 1], today);
  fillDays(specs, 'st-ellis', ['weekly-garbage'], -3, [1], today);
  fillDays(specs, 'st-ellis', ['daily-open', 'daily-floor', 'daily-close'], -2, [0, 1, 2, 3], today);
  fillDays(specs, 'st-ellis', ['weekly-mop'], -2, [2], today);
  fillDays(specs, 'st-ellis', ['daily-open', 'daily-floor', 'daily-close'], -1, [0, 1], today);
  fillDays(specs, 'st-ellis', ['daily-open', 'daily-floor'], 0, [0], today);

  fillDays(specs, 'st-rowan', daily3, -3, [0, 1], today);
  fillDays(specs, 'st-rowan', ['weekly-bday'], -3, [1], today);
  fillDays(specs, 'st-rowan', ['daily-open', 'daily-bathroom'], -2, [0, 1, 2], today);
  fillDays(specs, 'st-rowan', ['weekly-bday'], -2, [1], today);
  fillDays(specs, 'st-rowan', ['daily-open', 'daily-close'], -1, [0, 1], today);
  fillDays(specs, 'st-rowan', ['daily-open', 'daily-bathroom'], 0, [0], today);

  fillDays(specs, 'st-harper', ['daily-open', 'daily-close'], -3, [0, 1], today);
  fillDays(specs, 'st-harper', ['weekly-publish'], -3, [1], today);
  fillDays(specs, 'st-harper', ['daily-open', 'daily-close'], -2, [0, 1, 2], today);
  fillDays(specs, 'st-harper', ['weekly-publish'], -2, [1], today);
  fillDays(specs, 'st-harper', ['daily-open', 'daily-close'], -1, [0], today);
  fillDays(specs, 'st-harper', ['daily-open'], 0, [0], today);

  fillDays(specs, 'st-micah', ['daily-open', 'daily-bathroom'], -3, [0], today);
  fillDays(specs, 'st-micah', ['daily-open'], -2, [0, 2], today);
  fillDays(specs, 'st-micah', ['daily-bathroom'], -1, [1], today);
  fillDays(specs, 'st-micah', ['daily-open'], 0, [0], today);

  const byId = new Map(TASKS.map(task => [task.id, task]));
  const claims: Record<string, Claim> = {};
  const awards: Award[] = [];
  for (const spec of specs) {
    const task = byId.get(spec.taskId);
    if (!task) continue;
    const result = award({ task, staffId: spec.staffId, onDate: spec.onDate, claims });
    if (result.repeat || result.points <= 0) continue;
    claims[result.claimKey] = { points: result.points, timing: result.timing, onDate: spec.onDate };
    awards.push({
      staffId: spec.staffId,
      taskId: spec.taskId,
      periodKey: result.periodKey,
      onDate: spec.onDate,
      points: result.points,
      timing: result.timing,
    });
  }
  return awards;
}

export type ProductivityState = {
  v: number;
  staffId: string;
  minutes: number;
  awards: Award[];
  claims: Record<string, Claim>;
  customTasks: ProdTask[];
};

export function freshState(today: string): ProductivityState {
  const awards = seedAwards(today);
  const claims: Record<string, Claim> = {};
  for (const row of awards) {
    claims[claimKey(row.staffId, row.taskId, row.periodKey)] = {
      points: row.points,
      timing: row.timing,
      onDate: row.onDate,
    };
  }
  return { v: 1, staffId: 'st-alex', minutes: 90, awards, claims, customTasks: [] };
}

export function roleLabel(role: string) {
  if (role === 'lead') return 'School lead';
  if (role === 'ops') return 'Ops';
  if (role === 'instructor') return 'Instructor';
  if (role === 'frontdesk') return 'Front desk';
  if (role === 'admin') return 'Admin';
  return role;
}

export function seesTeam(role: string) {
  return role === 'admin' || role === 'lead' || role === 'ops';
}

function rejectUnsafe(body: Record<string, unknown>) {
  if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
  const walk = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (/phone|sms|^tel$/i.test(key)) throw new CrmError(400, 'contact_not_allowed', 'This form does not take a phone number.');
      walk(child);
    }
  };
  walk(body);
}

export type ProductivityEnv = { PRODUCTIVITY_ENABLED?: string };

function enabled(env: ProductivityEnv) {
  return env.PRODUCTIVITY_ENABLED === '1';
}

function designFlags(env: ProductivityEnv) {
  return {
    enabled: enabled(env),
    persisted: false as const,
    charges: false as const,
    qbo: '0' as const,
    stored: false as const,
  };
}

export function handleProductivity(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor;
  body: Record<string, unknown>;
  env: ProductivityEnv;
  now?: Date;
}): { status: number; body: unknown } {
  assertStaff(input.actor);
  rejectUnsafe(input.body);
  const now = input.now || new Date();
  const flags = designFlags(input.env);
  if (input.method === 'GET' && input.parts.length === 3) {
    const school = assertDeskSchool(input.search.get('locationId') || '');
    const minutes = input.search.has('minutes') ? clampMinutes(input.search.get('minutes')) : 20;
    if (minutes == null) throw new CrmError(400, 'bad_minutes', 'Use 5 to 480 minutes.');
    const role = String(input.search.get('role') || 'lead');
    if (!ROLES.has(role as StaffRole)) throw new CrmError(400, 'bad_role', 'Pick a staff role.');
    const onDate = input.search.get('asOf') || chicagoToday(now);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(onDate)) throw new CrmError(400, 'bad_date', 'Use a calendar date.');
    const plan = recommend({ tasks: TASKS, role, school, minutes, onDate, skip: [] });
    return {
      status: 200,
      body: {
        ...flags,
        weeklyTarget: WEEKLY_TARGET,
        formula: {
          base: 'minutes * weight',
          onTime: '+20%',
          overdue: '-10%',
          repeat: 'one award per staff, task, and period',
        },
        locationId: school,
        role,
        asOf: onDate,
        staff: STAFF,
        tasks: TASKS,
        recommendation: plan,
      },
    };
  }
  if (input.method === 'POST' && input.parts.length === 3) {
    if (input.body.action !== 'preview-award') throw new CrmError(400, 'bad_action', 'Preview an award. Nothing is stored.');
    const school = assertDeskSchool(String(input.body.locationId || ''));
    const task = taskById(String(input.body.taskId || ''));
    if (!task) throw new CrmError(404, 'not_found', 'That task is not on the list.');
    const staffId = String(input.body.staffId || 'st-alex');
    const onDate = String(input.body.onDate || chicagoToday(now));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(onDate)) throw new CrmError(400, 'bad_date', 'Use a calendar date.');
    const claims = input.body.claims && typeof input.body.claims === 'object' ? input.body.claims as Record<string, Claim> : {};
    const result = award({ task, staffId, onDate, claims });
    return {
      status: 200,
      body: {
        ...flags,
        locationId: school,
        taskId: task.id,
        staffId,
        onDate,
        points: result.points,
        repeat: result.repeat,
        timing: result.timing,
        periodKey: result.periodKey,
        due: result.due,
      },
    };
  }
  return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
}
