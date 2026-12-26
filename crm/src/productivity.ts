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
import { cycleBook } from './cycles.ts';
import { chicagoToday } from './dates.ts';
import { assertDeskSchool } from './desk.ts';
import { CrmError } from './errors.ts';
import poolData from '../ui/task-pool.json' with { type: 'json' };

export const WEEKLY_TARGET = 500;
export const HIGH_VALUE_WEIGHT = 4;
export const MIN_MINUTES = 5;
export const MAX_MINUTES = 480;
export const QUICK_MINUTES = [10, 20, 30, 60, 90, 120, 180] as const;
/** Go Ninja does not follow the LVLUP cycles. Its cycle list keeps repeating every 8 weeks from this Monday. */
export const NINJA_ANCHOR = '2026-10-19';
export const NINJA_DAYS = 56;

export type Cadence = 'daily' | 'weekly' | 'monthly' | 'cycle' | 'once';
export type Phase = 'daily' | 'weekly' | 'monthly' | 'cycle' | 'backlog';
export type Band = 'overdue' | 'due_today' | 'later';
export type Timing = 'on_time' | 'overdue' | 'open';
export type StaffRole = 'admin' | 'lead' | 'ops' | 'instructor' | 'frontdesk';
export type TaskCategory = 'outreach' | 'cleaning' | 'upgrades' | 'social' | 'other' | 'owner';
export type WeightKey = 'atRisk' | 'upgrades' | 'trial' | 'outreach' | 'cleaning' | 'social' | 'other' | 'booster' | 'repair';

export type ProdTask = {
  id: string;
  title: string;
  category: TaskCategory;
  weightKey: WeightKey | string;
  phase: Phase;
  list: string;
  minutes: number;
  weight: number;
  priority: number;
  cadence: Cadence;
  roles: string[] | null;
  school: string | null;
  brand: string | null;
  dueOffset: number | null;
  weekdays: number[] | null;
  everyWeeks: number | null;
  from: string | null;
  cycleWeek: number | null;
  signal: string | null;
  ownerKind: string | null;
  source: string;
};

type RawTask = {
  id: string;
  title: string;
  category: TaskCategory;
  weightKey?: string;
  minutes: number;
  cadence: Cadence;
  list: string;
  source: string;
  roles?: string[] | null;
  school?: string | null;
  brand?: string | null;
  weekdays?: number[];
  everyWeeks?: number;
  from?: string;
  cycleWeek?: number;
  signal?: string | null;
  ownerKind?: string;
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
  category: string;
  weightKey: string;
  minutes: number;
  weight: number;
  priority: number;
  urgency: number;
  rank: number;
  vpm: number;
  due: string;
  band: Band;
  reason: string;
  points: number;
};

export type WorkLog = {
  id: string;
  staffId: string;
  category: string;
  weightKey: string;
  title: string;
  minutes: number;
  points: number;
  studentId?: string;
  studentName?: string;
  note?: string;
  onDate: string;
  status: 'pending' | 'approved' | 'adjusted' | 'rejected';
  followUp?: { open: boolean; note?: string } | null;
  at?: string;
};

export type Recommendation = {
  minutes: number;
  planned: number;
  tasks: PackedTask[];
};

const ROLES = new Set<StaffRole>(['admin', 'lead', 'ops', 'instructor', 'frontdesk']);
export const STAFF: StaffMember[] = [
  { id: 'st-alex', name: 'Alex Moss', role: 'lead', school: 'waunakee', initials: 'AM' },
  { id: 'st-ellis', name: 'Ellis Park', role: 'instructor', school: 'eastmad', initials: 'EP' },
  { id: 'st-rowan', name: 'Rowan Blake', role: 'frontdesk', school: 'verona', initials: 'RB' },
  { id: 'st-harper', name: 'Harper Quinn', role: 'ops', school: 'goninjaW', initials: 'HQ' },
  { id: 'st-micah', name: 'Micah Lane', role: 'frontdesk', school: 'deforest', initials: 'ML' },
];

export const CATEGORY_WEIGHTS: Record<string, number> = poolData.categoryWeights;

export const LOG_CATEGORIES = [
  { id: 'booster', label: 'Booster lesson', weightKey: 'booster' },
  { id: 'repair', label: 'Repair / maintenance', weightKey: 'repair' },
  { id: 'outreach', label: 'Outreach', weightKey: 'outreach' },
  { id: 'cleaning', label: 'Cleaning', weightKey: 'cleaning' },
  { id: 'upgrades', label: 'Upgrade conversation', weightKey: 'upgrades' },
  { id: 'social', label: 'Social', weightKey: 'social' },
  { id: 'other', label: 'Other', weightKey: 'other' },
] as const;

function priorityFor(weightKey: string) {
  if (weightKey === 'atRisk' || weightKey === 'upgrades') return 1;
  if (weightKey === 'trial' || weightKey === 'outreach') return 2;
  return 3;
}

function hydrate(raw: RawTask): ProdTask {
  const weightKey = raw.weightKey || 'other';
  const list = raw.list || 'daily';
  const phase: Phase = list === 'weekly' || list === 'monthly' || list === 'cycle' ? list : 'daily';
  return {
    id: raw.id,
    title: raw.title,
    category: raw.category,
    weightKey,
    phase,
    list,
    minutes: raw.minutes,
    weight: raw.category === 'owner' ? 0 : (CATEGORY_WEIGHTS[weightKey] ?? CATEGORY_WEIGHTS.other),
    priority: priorityFor(weightKey),
    cadence: raw.cadence,
    roles: raw.roles && raw.roles.length ? raw.roles : null,
    school: raw.school || null,
    brand: raw.brand || null,
    dueOffset: null,
    weekdays: raw.weekdays && raw.weekdays.length ? raw.weekdays : null,
    everyWeeks: raw.everyWeeks || null,
    from: raw.from || null,
    cycleWeek: raw.cycleWeek == null ? null : raw.cycleWeek,
    signal: raw.signal || null,
    ownerKind: raw.ownerKind || null,
    source: raw.source || '',
  };
}

export const TASKS: ProdTask[] = (poolData.tasks as RawTask[]).map(hydrate);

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

/** First day of the cycle task list. LVLUP dates come from ui/cycles.js. */
export function cycleStart(iso: string, brand = 'lvlup') {
  if (brand !== 'goninja') return cycleBook.at(iso).startOn;
  const elapsed = daysBetween(NINJA_ANCHOR, iso);
  return addDays(NINJA_ANCHOR, Math.floor(elapsed / NINJA_DAYS) * NINJA_DAYS);
}

/** Last day to finish week 1, 2, 3... of the list, or the whole list when week is 0. */
function cycleDue(iso: string, week: number, brand: string) {
  const start = cycleStart(iso, brand);
  if (week) return addDays(brand === 'goninja' ? start : cycleBook.firstMonday(start), week * 7 - 1);
  const next = brand === 'goninja' ? null : cycleBook.at(iso).nextStartOn;
  return next ? addDays(next, -1) : addDays(start, NINJA_DAYS - 1);
}

export function monthEnd(iso: string) {
  const parts = iso.split('-').map(Number);
  const last = new Date(Date.UTC(parts[0], parts[1], 0)).getUTCDate();
  return iso.slice(0, 8) + String(last).padStart(2, '0');
}

export function weekdayOf(iso: string) {
  return new Date(iso + 'T12:00:00Z').getUTCDay();
}

export function cycleWeekIndex(iso: string, brand = 'lvlup') {
  if (brand !== 'goninja') return cycleBook.at(iso).week;
  return Math.floor(daysBetween(cycleStart(iso, brand), iso) / 7) + 1;
}

export function brandOf(school: string) {
  return String(school).indexOf('goninja') === 0 ? 'goninja' : 'lvlup';
}

export function dueDate(task: ProdTask, onDate: string) {
  if (task.cadence === 'once') return addDays(onDate, task.dueOffset == null ? 0 : task.dueOffset);
  if (task.cadence === 'daily') return onDate;
  if (task.cadence === 'weekly') {
    if (task.weightKey === 'cleaning') return mondayOf(onDate);
    return addDays(mondayOf(onDate), 6);
  }
  if (task.cadence === 'monthly') return monthEnd(onDate);
  return cycleDue(onDate, task.cycleWeek || 0, task.brand || 'lvlup');
}

export function periodKey(task: ProdTask, onDate: string) {
  if (task.cadence === 'once') return 'once';
  if (task.cadence === 'daily') return onDate;
  if (task.cadence === 'weekly') return mondayOf(onDate);
  if (task.cadence === 'monthly') return onDate.slice(0, 7);
  const start = cycleStart(onDate, task.brand || 'lvlup');
  const week = task.cycleWeek || 0;
  return week ? start + ':w' + week : start;
}

export function scheduledOn(task: ProdTask, onDate: string) {
  if (task.weekdays && task.weekdays.length && task.weekdays.indexOf(weekdayOf(onDate)) < 0) return false;
  if (task.everyWeeks) {
    const from = task.from || '2026-11-09';
    const weeks = Math.floor(daysBetween(mondayOf(from), mondayOf(onDate)) / 7);
    if (weeks < 0 || weeks % task.everyWeeks !== 0) return false;
  }
  if (task.cadence === 'cycle' && task.cycleWeek) return task.cycleWeek <= cycleWeekIndex(onDate, task.brand || 'lvlup');
  return true;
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
  if (task.category === 'owner') return false;
  if (task.brand && task.brand !== brandOf(school)) return false;
  if (task.school && task.school !== school) return false;
  if (role === 'admin' || role === 'ops') return true;
  if (task.roles && task.roles.length && task.roles.indexOf(role) < 0) return false;
  return true;
}

export function taskWeight(task: { weight?: number; weightKey?: string }) {
  if (typeof task.weight === 'number') return task.weight;
  if (task.weightKey && CATEGORY_WEIGHTS[task.weightKey] != null) return CATEGORY_WEIGHTS[task.weightKey];
  return CATEGORY_WEIGHTS.other;
}

export function urgencyOf(task: ProdTask, onDate: string, due = dueDate(task, onDate)) {
  const late = daysBetween(due, onDate);
  let urgency = 1;
  if (late > 0 && task.weightKey === 'cleaning') urgency = 4 + Math.min(late, 6) * 2;
  else if (late > 0) urgency = 3 + Math.min(late, 8);
  else if (late === 0) urgency = 3;
  if (task.signal === 'at-risk') urgency += 3;
  else if (task.signal === 'trial') urgency += 2;
  return urgency;
}

export function reasonForTask(task: ProdTask, due: string, onDate: string) {
  const late = daysBetween(due, onDate);
  const bits: string[] = [];
  if (late > 0) bits.push(late === 1 ? 'overdue 1 day' : 'overdue ' + late + ' days');
  else if (late === 0) bits.push('due today');
  if (task.signal === 'at-risk') bits.push('at risk');
  else if (task.signal === 'trial') bits.push('trial follow-up');
  if (task.weightKey === 'upgrades') bits.push('upgrade');
  if (task.weightKey === 'cleaning' && late > 0) bits.push('cleaning');
  if (!bits.length) bits.push('fits the time');
  return bits.join(' · ');
}

export function categoryLabel(category: string) {
  if (category === 'outreach') return 'Outreach';
  if (category === 'cleaning') return 'Cleaning';
  if (category === 'upgrades') return 'Upgrades';
  if (category === 'social') return 'Social';
  if (category === 'owner') return 'Owner / Grok Bot';
  return 'Other';
}

export function scoreLog(weightKey: string, minutes: number) {
  const weight = CATEGORY_WEIGHTS[weightKey] ?? CATEGORY_WEIGHTS.other;
  const mins = Math.max(0, Math.round(Number(minutes) || 0));
  return { points: mins * weight, weight, minutes: mins };
}

export function logPointsBetween(logs: WorkLog[] | null | undefined, staffId: string, start: string, end: string) {
  return (logs || []).reduce((sum, row) => {
    if (!row || row.staffId !== staffId || row.status === 'rejected') return sum;
    if (row.onDate < start || row.onDate > end) return sum;
    return sum + (Number(row.points) || 0);
  }, 0);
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
    if (!scheduledOn(task, input.onDate)) return false;
    if (task.minutes <= 0 || task.minutes > minutes) return false;
    if (skip.has(skipKey(task, input.onDate))) return false;
    return true;
  }).map(task => {
    const due = dueDate(task, input.onDate);
    const weight = taskWeight(task);
    const urgency = urgencyOf(task, input.onDate, due);
    const rank = task.minutes ? (urgency * weight) / task.minutes : 0;
    return { task, due, weight, urgency, rank, band: bandOf(due, input.onDate) };
  });
  eligible.sort((a, b) => {
    if (b.rank !== a.rank) return b.rank - a.rank;
    if (b.urgency * b.weight !== a.urgency * a.weight) return (b.urgency * b.weight) - (a.urgency * a.weight);
    return a.task.id < b.task.id ? -1 : a.task.id > b.task.id ? 1 : 0;
  });
  let left = minutes;
  const chosen: typeof eligible = [];
  for (const row of eligible) {
    if (row.task.minutes <= left) {
      chosen.push(row);
      left -= row.task.minutes;
    }
  }
  const tasks = chosen.map(row => {
    const scored = scorePoints({ minutes: row.task.minutes, weight: row.weight }, input.onDate, row.due);
    return {
      id: row.task.id,
      title: row.task.title,
      category: row.task.category || 'other',
      weightKey: row.task.weightKey || 'other',
      minutes: row.task.minutes,
      weight: row.weight,
      priority: row.task.priority,
      urgency: row.urgency,
      rank: Math.round(row.rank * 1000),
      vpm: valuePerMinute({ weight: row.weight, minutes: row.task.minutes }),
      due: row.due,
      band: row.band,
      reason: reasonForTask(row.task, row.due, input.onDate),
      points: scored.points,
    };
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
  const list = row.phase === 'weekly' || row.phase === 'monthly' || row.phase === 'cycle' ? row.phase : 'daily';
  const phase: Phase = list === 'weekly' || list === 'monthly' || list === 'cycle' ? list : 'daily';
  return {
    id: row.id,
    title: row.title,
    category: 'other',
    weightKey: 'other',
    phase,
    list,
    minutes: 15,
    weight: CATEGORY_WEIGHTS.other,
    priority: 3,
    cadence: phase,
    roles: null,
    school: row.locationId || null,
    brand: null,
    dueOffset: null,
    weekdays: null,
    everyWeeks: null,
    from: null,
    cycleWeek: null,
    signal: null,
    ownerKind: null,
    source: 'Added on this desk',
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
  const alexCore = ['opening', 'stoplight', 'ph_floor'];
  fillDays(specs, 'st-alex', ['opening', 'ph_floor'], -3, [0, 1, 2], today);
  fillDays(specs, 'st-alex', ['bday_report'], -3, [2], today);
  fillDays(specs, 'st-alex', alexCore, -2, [0, 1, 2, 3, 4], today);
  fillDays(specs, 'st-alex', ['ad_invites', 'mop_mats'], -2, [2], today);
  fillDays(specs, 'st-alex', ['opening', 'ph_floor'], -1, [0, 1, 2], today);
  fillDays(specs, 'st-alex', ['social_plan'], -1, [2], today);
  fillDays(specs, 'st-alex', ['opening', 'stoplight', 'ph_floor'], 0, [0], today);

  fillDays(specs, 'st-ellis', ['opening', 'ph_floor', 'closing'], -3, [0, 1], today);
  fillDays(specs, 'st-ellis', ['lvlup_garbage'], -3, [1], today);
  fillDays(specs, 'st-ellis', ['opening', 'ph_floor', 'closing'], -2, [0, 1, 2, 3], today);
  fillDays(specs, 'st-ellis', ['mop_mats'], -2, [2], today);
  fillDays(specs, 'st-ellis', ['opening', 'ph_floor', 'closing'], -1, [0, 1], today);
  fillDays(specs, 'st-ellis', ['opening', 'ph_floor'], 0, [0], today);

  fillDays(specs, 'st-rowan', ['fd_messages', 'fd_lobby'], -3, [0, 1], today);
  fillDays(specs, 'st-rowan', ['bday_report'], -3, [1], today);
  fillDays(specs, 'st-rowan', ['fd_messages', 'fd_lobby'], -2, [0, 1, 2], today);
  fillDays(specs, 'st-rowan', ['bday_report'], -2, [1], today);
  fillDays(specs, 'st-rowan', ['fd_messages', 'fd_lobby'], -1, [0, 1], today);
  fillDays(specs, 'st-rowan', ['fd_messages', 'fd_lobby'], 0, [0], today);

  fillDays(specs, 'st-harper', ['gn_opening', 'gn_floor'], -3, [0, 1], today);
  fillDays(specs, 'st-harper', ['m_mop_mats'], -3, [1], today);
  fillDays(specs, 'st-harper', ['gn_opening', 'gn_floor'], -2, [0, 1, 2], today);
  fillDays(specs, 'st-harper', ['gn_signage'], -2, [1], today);
  fillDays(specs, 'st-harper', ['gn_opening', 'gn_closing'], -1, [0], today);
  fillDays(specs, 'st-harper', ['gn_opening'], 0, [0], today);

  fillDays(specs, 'st-micah', ['fd_messages', 'fd_lobby'], -3, [0], today);
  fillDays(specs, 'st-micah', ['fd_messages'], -2, [0, 2], today);
  fillDays(specs, 'st-micah', ['fd_lobby'], -1, [1], today);
  fillDays(specs, 'st-micah', ['fd_messages'], 0, [0], today);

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
  minutesTouched: boolean;
  awards: Award[];
  claims: Record<string, Claim>;
  customTasks: ProdTask[];
  logs: WorkLog[];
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
  return { v: 1, staffId: 'st-alex', minutes: 90, minutesTouched: false, awards, claims, customTasks: [], logs: [] };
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
          rank: 'urgency * weight / minutes',
          weights: CATEGORY_WEIGHTS,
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
