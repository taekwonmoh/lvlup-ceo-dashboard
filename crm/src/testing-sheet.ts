/**
 * Belt-testing score sheet. Roster order follows the CRM rank ladders
 * (program catalog order, then that program's sortOrder), then youngest
 * to oldest. Missing birth dates sort last.
 *
 * Color belts, including Red/Black and any candidate rank below 1st
 * Degree, take recognition picks and an outcome. Only 1st Degree Black
 * Belt and above take the 0–10 rubric. A head judge's official score
 * upserts one black_belt_midterms row (source crm) keyed by the
 * registration, so a later tap updates that row.
 *
 * Writes stay behind BELT_TESTING_ENABLED. Nothing here promotes a student
 * or charges a card.
 */
import { createHash } from 'node:crypto';
import { CrmError } from './errors.ts';
import { platformRoleOf, type Actor } from './auth.ts';
import { rethrowDb, type Sql } from './query.ts';
import {
  PROGRAMS,
  aliasKey,
  degreeRequirementFor,
  programByCode,
  rankById,
  resolveRank,
  type RankDef,
} from './ranks.ts';

export const TESTING_STATUSES = ['eligible', 'registered', 'passed', 'not_passed', 'no_show', 'withdrawn'] as const;
export type TestingStatus = (typeof TESTING_STATUSES)[number];

export const AWARD_KEYS = ['form', 'weapons', 'sparring', 'attitude'] as const;
export type AwardKey = (typeof AWARD_KEYS)[number];

export const AWARD_LABELS: Record<AwardKey, string> = {
  form: 'Top Traditional Form',
  weapons: 'Top Weapons',
  sparring: 'Top Sparring',
  attitude: 'Top Black Belt Attitude',
};

const SCHEME = new RegExp(['t', 'e', 'l', ':'].join('') + '|' + ['s', 'm', 's', ':'].join(''), 'i');

const LABEL_TO_PROGRAM: Record<string, string> = {
  taekwondo: 'songahm',
  'taekwondo (ages 8-adult)': 'songahm',
  tigers: 'tiger',
  'tigers (ages 5-7)': 'tiger',
  'mini tiger': 'mini_tiger',
  'mini tigers': 'mini_tiger',
  'mini tigers (ages 3-4)': 'mini_tiger',
  mini_tigers: 'mini_tiger',
  'go ninja': 'goninja',
  'go ninja movement academy': 'goninja',
  'lvlup legacy': 'legacy',
  'athlete development': 'adp',
  'athlete development program (ages 8-adult)': 'adp',
};

const PROGRAM_INDEX = new Map(PROGRAMS.map((program, index) => [program.code, index]));

export type RosterInput = {
  id: string;
  memberId: string;
  firstName: string;
  lastName: string;
  programLabel: string | null;
  programCode: string | null;
  rankLabel: string | null;
  canonicalId: string | null;
  sortOrder: number | null;
  nextRank: string | null;
  birthDate: string | null;
  status: string;
  promoted: boolean;
};

export type Placement = {
  programCode: string | null;
  programIndex: number;
  sortOrder: number;
  known: boolean;
  canonicalId: string | null;
  rankName: string;
  rankGroup: string;
  rankGroupLabel: string;
  beltColor: string | null;
  blackBelt: boolean;
  sheet: 'rubric' | 'color';
  passMark: 7 | 8 | null;
};

export type JudgeMark = {
  registrationId: string;
  judgeKey: string;
  form: number | null;
  weapons: number | null;
  spar: number | null;
  topForm: boolean;
  topWeapons: boolean;
  topSparring: boolean;
  topAttitude: boolean;
  note: string;
};

export type OfficialScore = {
  registrationId: string;
  form: number;
  weapons: number;
  spar: number;
  total: number;
  mode: 'average' | 'override';
};

export type AwardWinner = {
  award: AwardKey;
  rankGroup: string;
  registrationId: string;
};

export type RubricScore = { form: number; weapons: number; spar: number; total: number };

export function dayOf(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const month = String(value.getUTCMonth() + 1).padStart(2, '0');
    const day = String(value.getUTCDate()).padStart(2, '0');
    return `${value.getUTCFullYear()}-${month}-${day}`;
  }
  const text = String(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

export function programCodeFromLabel(label: string | null, code: string | null): string | null {
  if (code && programByCode(code)) return code;
  const key = aliasKey(label || '');
  if (!key) return null;
  if (programByCode(key)) return key;
  return LABEL_TO_PROGRAM[key] || null;
}

function programIndexOf(code: string | null): number {
  if (!code) return 999;
  const index = PROGRAM_INDEX.get(code);
  return index == null ? 998 : index;
}

/** 1st Degree and above. Red/Black and other candidate ranks stay on the color sheet. */
function isDegreeRank(rank: RankDef): boolean {
  return rank.stripeSystem === 'degree' || (rank.degreeBars != null && rank.degreeBars >= 1);
}

function labelUsesRubric(rankLabel: string | null): boolean {
  const label = aliasKey(rankLabel || '');
  if (!label) return false;
  if (label.includes('red/black') || label.includes('red black') || label.includes('recommended') || label === 'deputy' || /\s-\sr$/.test(label)) return false;
  return /\b(?:1st|2nd|3rd|[4-9]th)\s+(?:degree|dan)\b/.test(label) || /\bblack\s*\(\s*[1-9]\s*\)/.test(label);
}

function usesRubric(rank: RankDef | null, rankLabel: string | null): boolean {
  if (rank) return isDegreeRank(rank);
  return labelUsesRubric(rankLabel);
}

function passMarkFor(rank: RankDef | null, rubric: boolean): 7 | 8 | null {
  if (!rubric) return null;
  if (rank) {
    const requirement = degreeRequirementFor(rank.canonicalId);
    if (requirement?.passScore.startsWith('7')) return 7;
    if (requirement?.passScore.startsWith('8')) return 8;
  }
  return 8;
}

export function placeRank(input: {
  programLabel?: string | null;
  programCode?: string | null;
  rankLabel?: string | null;
  canonicalId?: string | null;
  sortOrder?: number | null;
}): Placement {
  const program = programCodeFromLabel(input.programLabel ?? null, input.programCode ?? null);
  let rank: RankDef | null = null;
  if (input.canonicalId) rank = rankById(String(input.canonicalId));
  if (!rank && program && input.rankLabel) rank = resolveRank(program, input.rankLabel)?.rank || null;
  if (!rank && input.rankLabel) rank = rankById(input.rankLabel);
  const known = Boolean(rank) || (program != null && input.sortOrder != null);
  const rubric = usesRubric(rank, input.rankLabel ?? null);
  const sortOrder = rank ? rank.sortOrder : (known ? Number(input.sortOrder) : 9999);
  const programCode = rank?.program || program;
  const rankName = rank?.name || (input.rankLabel || '').trim() || 'Rank not on file';
  return {
    programCode,
    programIndex: known ? programIndexOf(programCode) : 999,
    sortOrder: Number.isFinite(sortOrder) ? sortOrder : 9999,
    known,
    canonicalId: rank?.canonicalId || null,
    rankName,
    rankGroup: rank?.canonicalId || (known && programCode ? `${programCode}:${sortOrder}` : 'unknown'),
    rankGroupLabel: rankName,
    beltColor: rank?.beltColor || null,
    blackBelt: rubric,
    sheet: rubric ? 'rubric' : 'color',
    passMark: passMarkFor(rank, rubric),
  };
}

export function ageYears(birthDate: string | null, asOf: string): number | null {
  if (!birthDate || !asOf) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(birthDate) || !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return null;
  const [year, month, day] = birthDate.split('-').map(Number);
  const [asYear, asMonth, asDay] = asOf.split('-').map(Number);
  let age = asYear - year;
  if (asMonth < month || (asMonth === month && asDay < day)) age -= 1;
  if (age < 0 || age > 120) return null;
  return age;
}

function birthSort(value: string | null): string {
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : '';
}

/** CRM ladder, then younger birth dates, then missing birth dates, then name. */
export function compareRoster(a: RosterInput, b: RosterInput): number {
  const left = placeRank(a);
  const right = placeRank(b);
  if (left.programIndex !== right.programIndex) return left.programIndex - right.programIndex;
  if (left.sortOrder !== right.sortOrder) return left.sortOrder - right.sortOrder;
  if (left.known !== right.known) return left.known ? -1 : 1;
  const leftBirth = birthSort(a.birthDate);
  const rightBirth = birthSort(b.birthDate);
  if (!leftBirth && rightBirth) return 1;
  if (leftBirth && !rightBirth) return -1;
  if (leftBirth !== rightBirth) return leftBirth < rightBirth ? 1 : -1;
  const last = a.lastName.localeCompare(b.lastName, 'en');
  if (last) return last;
  const first = a.firstName.localeCompare(b.firstName, 'en');
  if (first) return first;
  return a.id.localeCompare(b.id);
}

export function orderRoster<T extends RosterInput>(rows: T[]): T[] {
  return rows.slice().sort(compareRoster);
}

export function normalizeTestingStatus(value: unknown): TestingStatus | null {
  const status = String(value == null ? '' : value).trim();
  return (TESTING_STATUSES as readonly string[]).includes(status) ? status as TestingStatus : null;
}

export function isHeadJudge(actor: { role: string; platformRole?: string | null }): boolean {
  if (actor.role === 'admin') return true;
  const role = platformRoleOf(actor);
  return role === 'owner' || role === 'school_lead';
}

export function judgeKeyOf(email: string): string {
  const key = String(email || '').trim().toLowerCase().slice(0, 180);
  if (!key || !key.includes('@') || SCHEME.test(key) || key.length < 3) {
    throw new CrmError(400, 'bad_judge', 'Sign in with a staff account to score.');
  }
  return key;
}

export function cleanJudgeNote(value: unknown): string {
  const note = String(value == null ? '' : value).trim().slice(0, 280);
  if (SCHEME.test(note)) throw new CrmError(400, 'unsafe_text', 'That note was rejected.');
  return note;
}

export function scorePart(value: unknown, max: number, label: string): number | null {
  if (value == null || value === '') return null;
  const score = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(score) || score < 0 || score > max) {
    throw new CrmError(400, 'bad_score', `${label} is 0–${max}.`);
  }
  return score;
}

export function rubricTotal(form: number | null, weapons: number | null, spar: number | null): { total: number; complete: boolean } {
  const complete = form != null && weapons != null && spar != null;
  return { total: (form || 0) + (weapons || 0) + (spar || 0), complete };
}

/** Nearest integer, halves away from zero. Null when any part has no judge score. */
export function averageRubric(rows: Array<{ form: number | null; weapons: number | null; spar: number | null }>): RubricScore | null {
  const avg = (values: Array<number | null>, max: number): number | null => {
    const scored = values.filter((value): value is number => value != null);
    if (!scored.length) return null;
    const mean = scored.reduce((sum, value) => sum + value, 0) / scored.length;
    return Math.max(0, Math.min(max, Math.round(mean)));
  };
  const form = avg(rows.map(row => row.form), 4);
  const weapons = avg(rows.map(row => row.weapons), 2);
  const spar = avg(rows.map(row => row.spar), 4);
  if (form == null || weapons == null || spar == null) return null;
  return { form, weapons, spar, total: form + weapons + spar };
}

export function crmTestingMidtermKey(registrationId: string): { sourceKey: string; entryHash: string } {
  const sourceKey = `crm-testing:${registrationId}`;
  const entryHash = createHash('sha256').update(sourceKey).digest('hex');
  return { sourceKey, entryHash };
}

export function isAwardKey(value: unknown): value is AwardKey {
  return (AWARD_KEYS as readonly string[]).includes(String(value || ''));
}

function fullName(row: RosterInput): string {
  return `${row.firstName || ''} ${row.lastName || ''}`.trim() || 'Student';
}

function emptyMine(): JudgeMark {
  return {
    registrationId: '',
    judgeKey: '',
    form: null,
    weapons: null,
    spar: null,
    topForm: false,
    topWeapons: false,
    topSparring: false,
    topAttitude: false,
    note: '',
  };
}

function awardOn(mark: JudgeMark, award: AwardKey): boolean {
  if (award === 'form') return mark.topForm;
  if (award === 'weapons') return mark.topWeapons;
  if (award === 'sparring') return mark.topSparring;
  return mark.topAttitude;
}

export type SheetRow = {
  id: string;
  memberId: string;
  name: string;
  age: number | null;
  missingDob: boolean;
  rankName: string;
  rankGroup: string;
  rankGroupLabel: string;
  beltColor: string | null;
  nextRank: string | null;
  blackBelt: boolean;
  sheet: 'rubric' | 'color';
  passMark: 7 | 8 | null;
  status: string;
  promoted: boolean;
  mine: {
    form: number | null;
    weapons: number | null;
    spar: number | null;
    total: number;
    complete: boolean;
    topForm: boolean;
    topWeapons: boolean;
    topSparring: boolean;
    topAttitude: boolean;
    note: string;
  };
  judges: Array<{
    label: string;
    form: number | null;
    weapons: number | null;
    spar: number | null;
    total: number;
    complete: boolean;
    topForm: boolean;
    topWeapons: boolean;
    topSparring: boolean;
    topAttitude: boolean;
    note: string;
  }> | null;
  average: RubricScore | null;
  official: (RubricScore & { mode: 'average' | 'override'; passed: boolean }) | null;
};

export type ScoreSheet = {
  event: { id: string; name: string; testOn: string; locationId: string; priceCents: number; status: string };
  headJudge: boolean;
  enabled: boolean;
  roster: SheetRow[];
  rankGroups: Array<{ key: string; label: string }>;
  winners: Array<{ award: AwardKey; rankGroup: string; registrationId: string; name: string }>;
  tallies: Record<string, Record<AwardKey, Array<{ registrationId: string; name: string; votes: number }>>> | null;
};

function judgeLabels(keys: string[], mine: string): Map<string, string> {
  const labels = new Map<string, string>();
  let other = 0;
  for (const key of [...new Set(keys)].sort()) {
    if (key === mine) labels.set(key, 'You');
    else labels.set(key, `Judge ${++other}`);
  }
  return labels;
}

function tallyFor(students: SheetRow[], marks: JudgeMark[], rankGroup: string) {
  const allowed = new Set(students.filter(row => !rankGroup || row.rankGroup === rankGroup).map(row => row.id));
  const names = new Map(students.map(row => [row.id, row.name]));
  const out = {} as Record<AwardKey, Array<{ registrationId: string; name: string; votes: number }>>;
  for (const award of AWARD_KEYS) {
    const votes = new Map<string, number>();
    for (const mark of marks) {
      if (!allowed.has(mark.registrationId) || !awardOn(mark, award)) continue;
      votes.set(mark.registrationId, (votes.get(mark.registrationId) || 0) + 1);
    }
    out[award] = [...votes.entries()]
      .map(([registrationId, count]) => ({ registrationId, name: names.get(registrationId) || 'Student', votes: count }))
      .sort((a, b) => b.votes - a.votes || a.name.localeCompare(b.name) || a.registrationId.localeCompare(b.registrationId));
  }
  return out;
}

export function buildScoreSheet(input: {
  event: ScoreSheet['event'];
  roster: RosterInput[];
  asOf: string;
  marks: JudgeMark[];
  official: OfficialScore[];
  winners: AwardWinner[];
  judgeKey: string;
  headJudge: boolean;
  enabled: boolean;
}): ScoreSheet {
  const ordered = orderRoster(input.roster);
  const marksByReg = new Map<string, JudgeMark[]>();
  for (const mark of input.marks) {
    const list = marksByReg.get(mark.registrationId) || [];
    list.push(mark);
    marksByReg.set(mark.registrationId, list);
  }
  const officialById = new Map(input.official.map(row => [row.registrationId, row]));
  const labels = judgeLabels(input.marks.map(mark => mark.judgeKey), input.judgeKey);
  const roster: SheetRow[] = ordered.map(row => {
    const placed = placeRank(row);
    const age = ageYears(row.birthDate, input.asOf);
    const marks = marksByReg.get(row.id) || [];
    const mineMark = marks.find(mark => mark.judgeKey === input.judgeKey) || emptyMine();
    const mineTotal = rubricTotal(mineMark.form, mineMark.weapons, mineMark.spar);
    const average = placed.sheet === 'rubric' ? averageRubric(marks) : null;
    const official = officialById.get(row.id) || null;
    const passed = Boolean(official && placed.passMark != null && official.total >= placed.passMark);
    return {
      id: row.id,
      memberId: row.memberId,
      name: fullName(row),
      age,
      missingDob: age == null,
      rankName: placed.rankName,
      rankGroup: placed.rankGroup,
      rankGroupLabel: placed.rankGroupLabel,
      beltColor: placed.beltColor,
      nextRank: row.nextRank,
      blackBelt: placed.blackBelt,
      sheet: placed.sheet,
      passMark: placed.passMark,
      status: row.status,
      promoted: row.promoted,
      mine: {
        form: mineMark.form,
        weapons: mineMark.weapons,
        spar: mineMark.spar,
        total: mineTotal.total,
        complete: mineTotal.complete,
        topForm: mineMark.topForm,
        topWeapons: mineMark.topWeapons,
        topSparring: mineMark.topSparring,
        topAttitude: mineMark.topAttitude,
        note: mineMark.note,
      },
      judges: input.headJudge
        ? marks
          .slice()
          .sort((a, b) => a.judgeKey.localeCompare(b.judgeKey))
          .map(mark => {
            const total = rubricTotal(mark.form, mark.weapons, mark.spar);
            return {
              label: labels.get(mark.judgeKey) || 'Judge',
              form: mark.form,
              weapons: mark.weapons,
              spar: mark.spar,
              total: total.total,
              complete: total.complete,
              topForm: mark.topForm,
              topWeapons: mark.topWeapons,
              topSparring: mark.topSparring,
              topAttitude: mark.topAttitude,
              note: mark.note,
            };
          })
        : null,
      average: input.headJudge ? average : null,
      official: input.headJudge && official
        ? { form: official.form, weapons: official.weapons, spar: official.spar, total: official.total, mode: official.mode, passed }
        : null,
    };
  });
  const rankGroups: ScoreSheet['rankGroups'] = [];
  const seen = new Set<string>();
  for (const row of roster) {
    if (seen.has(row.rankGroup)) continue;
    seen.add(row.rankGroup);
    rankGroups.push({ key: row.rankGroup, label: row.rankGroupLabel });
  }
  const names = new Map(roster.map(row => [row.id, row.name]));
  const winners = input.winners
    .filter(row => names.has(row.registrationId) && isAwardKey(row.award))
    .map(row => ({
      award: row.award,
      rankGroup: row.rankGroup || '',
      registrationId: row.registrationId,
      name: names.get(row.registrationId) || 'Student',
    }))
    .sort((a, b) => a.award.localeCompare(b.award) || a.rankGroup.localeCompare(b.rankGroup) || a.name.localeCompare(b.name));
  let tallies: ScoreSheet['tallies'] = null;
  if (input.headJudge) {
    tallies = { '': tallyFor(roster, input.marks, '') };
    for (const group of rankGroups) tallies[group.key] = tallyFor(roster, input.marks, group.key);
  }
  return {
    event: input.event,
    headJudge: input.headJudge,
    enabled: input.enabled,
    roster,
    rankGroups,
    winners,
    tallies,
  };
}

export function rosterInputFromRow(row: Record<string, unknown>): RosterInput {
  return {
    id: String(row.id),
    memberId: String(row.member_id),
    firstName: String(row.first_name || ''),
    lastName: String(row.last_name || ''),
    programLabel: row.program_label == null ? null : String(row.program_label),
    programCode: row.program_code == null ? null : String(row.program_code),
    rankLabel: row.rank_label == null ? (row.rank_name == null ? null : String(row.rank_name)) : String(row.rank_label),
    canonicalId: row.canonical_id == null ? null : String(row.canonical_id),
    sortOrder: row.sort_order == null ? null : Number(row.sort_order),
    nextRank: row.next_rank == null ? null : String(row.next_rank),
    birthDate: dayOf(row.birth_date),
    status: String(row.status || 'registered'),
    promoted: row.promoted === true,
  };
}

function numOrNull(value: unknown): number | null {
  if (value == null || value === '') return null;
  const score = Number(value);
  return Number.isInteger(score) ? score : null;
}

export async function loadJudgeBundle(pool: Sql, eventId: string): Promise<{ marks: JudgeMark[]; official: OfficialScore[]; winners: AwardWinner[] }> {
  try {
    const marks = (await pool.query(
      `select testing_registration_id, judge_key, form, weapons, spar,
              top_form, top_weapons, top_sparring, top_attitude, note
         from testing_judge_marks where testing_event_id = $1`,
      [eventId],
    )).rows.map(row => ({
      registrationId: String(row.testing_registration_id),
      judgeKey: String(row.judge_key),
      form: numOrNull(row.form),
      weapons: numOrNull(row.weapons),
      spar: numOrNull(row.spar),
      topForm: row.top_form === true,
      topWeapons: row.top_weapons === true,
      topSparring: row.top_sparring === true,
      topAttitude: row.top_attitude === true,
      note: row.note == null ? '' : String(row.note),
    }));
    const official = (await pool.query(
      `select testing_registration_id, form, weapons, spar, total, mode
         from testing_official_scores where testing_event_id = $1`,
      [eventId],
    )).rows.map(row => ({
      registrationId: String(row.testing_registration_id),
      form: Number(row.form),
      weapons: Number(row.weapons),
      spar: Number(row.spar),
      total: Number(row.total),
      mode: row.mode === 'override' ? 'override' as const : 'average' as const,
    }));
    const winners = (await pool.query(
      `select award, rank_group, testing_registration_id
         from testing_award_winners where testing_event_id = $1`,
      [eventId],
    )).rows.map(row => ({
      award: String(row.award) as AwardKey,
      rankGroup: row.rank_group == null ? '' : String(row.rank_group),
      registrationId: String(row.testing_registration_id),
    }));
    return { marks, official, winners };
  } catch (err) { rethrowDb(err); }
}

export async function upsertJudgeMark(pool: Sql, input: {
  eventId: string;
  registrationId: string;
  judgeKey: string;
  sheet: 'rubric' | 'color';
  form: number | null;
  weapons: number | null;
  spar: number | null;
  topForm: boolean;
  topWeapons: boolean;
  topSparring: boolean;
  topAttitude: boolean;
  note: string;
}): Promise<void> {
  if (input.sheet === 'color' && (input.form != null || input.weapons != null || input.spar != null)) {
    throw new CrmError(400, 'color_belt', 'Color belts take recognition picks, not numeric scores.');
  }
  try {
    await pool.query(
      `insert into testing_judge_marks (
         testing_event_id, testing_registration_id, judge_key,
         form, weapons, spar, top_form, top_weapons, top_sparring, top_attitude, note, updated_at
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now())
       on conflict (testing_registration_id, judge_key) do update set
         form = excluded.form,
         weapons = excluded.weapons,
         spar = excluded.spar,
         top_form = excluded.top_form,
         top_weapons = excluded.top_weapons,
         top_sparring = excluded.top_sparring,
         top_attitude = excluded.top_attitude,
         note = excluded.note,
         testing_event_id = excluded.testing_event_id,
         updated_at = now()`,
      [
        input.eventId, input.registrationId, input.judgeKey,
        input.form, input.weapons, input.spar,
        input.topForm, input.topWeapons, input.topSparring, input.topAttitude,
        input.note || null,
      ],
    );
  } catch (err) { rethrowDb(err); }
}

export async function upsertOfficialMidterm(pool: Sql, input: {
  eventId: string;
  registrationId: string;
  memberId: string;
  midtermOn: string;
  score: RubricScore;
  mode: 'average' | 'override';
  judgeKey: string;
  note: string | null;
}): Promise<{ midtermId: string; entryHash: string }> {
  const key = crmTestingMidtermKey(input.registrationId);
  try {
    const midterm = (await pool.query(
      `insert into black_belt_midterms (
         member_id, midterm_on, form, weapons, spar, total, note,
         source_key, entry_hash, source, testing_registration_id, testing_event_id, synced_at
       ) values ($1,$2::date,$3,$4,$5,$6,$7,$8,$9,'crm',$10,$11, now())
       on conflict (entry_hash) do update set
         member_id = excluded.member_id,
         midterm_on = excluded.midterm_on,
         form = excluded.form,
         weapons = excluded.weapons,
         spar = excluded.spar,
         total = excluded.total,
         note = excluded.note,
         source = 'crm',
         testing_registration_id = excluded.testing_registration_id,
         testing_event_id = excluded.testing_event_id,
         superseded_at = null,
         synced_at = now()
       returning id::text as id`,
      [
        input.memberId, input.midtermOn, input.score.form, input.score.weapons, input.score.spar, input.score.total,
        input.note, key.sourceKey, key.entryHash, input.registrationId, input.eventId,
      ],
    )).rows[0];
    const midtermId = String(midterm?.id || '');
    await pool.query(
      `insert into testing_official_scores (
         testing_registration_id, testing_event_id, form, weapons, spar, total, mode, finalized_by, finalized_at, midterm_id
       ) values ($1,$2,$3,$4,$5,$6,$7,$8, now(), $9)
       on conflict (testing_registration_id) do update set
         form = excluded.form,
         weapons = excluded.weapons,
         spar = excluded.spar,
         total = excluded.total,
         mode = excluded.mode,
         finalized_by = excluded.finalized_by,
         finalized_at = now(),
         midterm_id = excluded.midterm_id,
         testing_event_id = excluded.testing_event_id`,
      [
        input.registrationId, input.eventId, input.score.form, input.score.weapons, input.score.spar, input.score.total,
        input.mode, input.judgeKey, midtermId || null,
      ],
    );
    return { midtermId, entryHash: key.entryHash };
  } catch (err) { rethrowDb(err); }
}

export async function replaceAwardWinners(pool: Sql, input: {
  eventId: string;
  award: AwardKey;
  rankGroup: string;
  registrationIds: string[];
  judgeKey: string;
}): Promise<void> {
  try {
    await pool.query(
      `delete from testing_award_winners
        where testing_event_id = $1 and award = $2 and rank_group = $3`,
      [input.eventId, input.award, input.rankGroup],
    );
    for (const registrationId of input.registrationIds) {
      await pool.query(
        `insert into testing_award_winners (
           testing_event_id, award, rank_group, testing_registration_id, finalized_by
         ) values ($1,$2,$3,$4,$5)
         on conflict (testing_event_id, award, rank_group, testing_registration_id) do update set
           finalized_by = excluded.finalized_by,
           finalized_at = now()`,
        [input.eventId, input.award, input.rankGroup, registrationId, input.judgeKey],
      );
    }
  } catch (err) { rethrowDb(err); }
}

export function assertHeadJudge(actor: Actor) {
  if (!isHeadJudge(actor)) throw new CrmError(403, 'forbidden', 'A head judge finalizes the official score and the awards.');
}
