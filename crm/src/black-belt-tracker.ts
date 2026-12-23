/**
 * Black belt midterm, tournament, and checklist writes.
 *
 * Reads stay backwards compatible: existing blackBelt fields stay, and this
 * module adds tournaments, midtermScores, and the tracker extras. A remove
 * sets superseded_at. Rows are not deleted. Member and guardian tokens see
 * only their own family. Staff tokens stay school-scoped.
 *
 * Nothing here charges, sends, or writes Firebase.
 */
import { createHash, randomUUID } from 'node:crypto';
import { canSeeLocation, type Actor } from './auth.ts';
import {
  bbRankOfCanonical,
  memberBlackBeltView,
  staffBlackBeltCard,
  type StaffBlackBelt,
} from './black-belt-progression.ts';
import { findCardPayload } from './card-guard.ts';
import { CrmError } from './errors.ts';
import { assertUuid, type Sql } from './query.ts';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const STAFF_FIELDS = new Set([
  'approved', 'rank', 'rankStartDate', 'tag', 'testDate', 'midterms',
]);
const CHECKLIST_FIELDS = new Set(['stripes', 'classesDone', 'registered']);
const RANK_KEYS: Record<string, { bbRank: string; canonical: string }> = {
  'red-black': { bbRank: 'red-black', canonical: 'songahm.red_black' },
  'red_black': { bbRank: 'red-black', canonical: 'songahm.red_black' },
  'songahm.red_black': { bbRank: 'red-black', canonical: 'songahm.red_black' },
  '1st': { bbRank: '1st', canonical: 'songahm.bb1' },
  'songahm.bb1': { bbRank: '1st', canonical: 'songahm.bb1' },
  '2nd': { bbRank: '2nd', canonical: 'songahm.bb2' },
  'songahm.bb2': { bbRank: '2nd', canonical: 'songahm.bb2' },
  '3rd': { bbRank: '3rd', canonical: 'songahm.bb3' },
  'songahm.bb3': { bbRank: '3rd', canonical: 'songahm.bb3' },
  '4d': { bbRank: '4d', canonical: 'songahm.bb4' },
  '4th': { bbRank: '4d', canonical: 'songahm.bb4' },
  'songahm.bb4': { bbRank: '4d', canonical: 'songahm.bb4' },
  '5th': { bbRank: '5th', canonical: 'songahm.bb5' },
  'songahm.bb5': { bbRank: '5th', canonical: 'songahm.bb5' },
  '6th': { bbRank: '6th', canonical: 'songahm.bb6' },
  'songahm.bb6': { bbRank: '6th', canonical: 'songahm.bb6' },
  '7th': { bbRank: '7th', canonical: 'songahm.bb7' },
  'songahm.bb7': { bbRank: '7th', canonical: 'songahm.bb7' },
  '8th': { bbRank: '8th', canonical: 'songahm.bb8' },
  'songahm.bb8': { bbRank: '8th', canonical: 'songahm.bb8' },
  '9th': { bbRank: '9th', canonical: 'songahm.bb9' },
  'songahm.bb9': { bbRank: '9th', canonical: 'songahm.bb9' },
};

export type BlackBeltTournamentView = {
  id: string;
  eventDate: string;
  name: string;
  division: string | null;
  isChampion: boolean;
  isInSchool: boolean;
  countsTowardCurrentDegree: boolean;
  notes: string | null;
  source: string;
  createdAt: string;
};

export type BlackBeltMidtermView = {
  id: string;
  testDate: string;
  formScore: number | null;
  weaponsScore: number | null;
  sparringScore: number | null;
  totalScore: number;
  passed: boolean;
  countsTowardCurrentDegree: boolean;
  notes: string | null;
  source: string;
  createdAt: string;
};

export type BlackBeltCard = StaffBlackBelt & {
  tournaments: BlackBeltTournamentView[];
  tournamentsCount: number;
  classesDone: number;
  registered: boolean;
  approved: boolean;
  tag: string | null;
  testDate: string | null;
  stripes: Record<string, unknown>;
  midtermScores: BlackBeltMidtermView[];
};

type MemberRow = { id: string; family_id: string | null; location_id: string };

function schemaMiss(err: unknown): boolean {
  const code = (err as { code?: string }).code;
  return code === '42P01' || code === '42703';
}

function iso(value: unknown): string {
  const text = String(value || '').slice(0, 10);
  return DATE.test(text) ? text : '';
}

function text(value: unknown, max: number): string {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value) return {};
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {};
    } catch {
      return {};
    }
  }
  return typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function staffRole(actor: Actor): boolean {
  return actor.role === 'admin' || actor.role === 'staff';
}

function familyRole(actor: Actor): boolean {
  return actor.role === 'member' || actor.role === 'guardian';
}

export function passMarkFor(canonicalId: string | null | undefined): number {
  return canonicalId === 'songahm.red_black' ? 7 : 8;
}

export function tournamentCountsTowardDegree(input: {
  canonicalId: string | null | undefined;
  rankStartDate: string | null | undefined;
  eventDate: string;
  division?: string | null;
  isChampion?: boolean;
  isInSchool?: boolean;
  name?: string | null;
}): boolean {
  const date = iso(input.eventDate);
  if (!date) return false;
  const start = iso(input.rankStartDate);
  const canonical = String(input.canonicalId || '');
  const name = String(input.name || '').toLowerCase();
  const division = String(input.division || '').trim().toLowerCase();
  if (canonical === 'songahm.red_black') {
    if (start && date < start) return false;
    return input.isInSchool === true
      || division === 'in-school'
      || division === 'in_school'
      || /\blvlup\b/.test(name)
      || /in[-\s]?school/.test(name);
  }
  if (!/^songahm\.bb[1-3]$/.test(canonical)) return false;
  if (start && date < start) return false;
  if (division === 'recreational') return false;
  return input.isChampion === true || division === 'champion';
}

export function midtermCountsTowardDegree(testDate: string, rankStartDate: string | null | undefined): boolean {
  const date = iso(testDate);
  const start = iso(rankStartDate);
  if (!date) return true;
  if (start && date < start) return false;
  return true;
}

async function loadMember(pool: Sql, memberId: string): Promise<MemberRow | null> {
  const found = await pool.query(
    `select id::text as id, family_id::text as family_id, location_id from members where id = $1`,
    [memberId],
  );
  return found.rowCount ? found.rows[0] as MemberRow : null;
}

export async function assertBlackBeltVisible(pool: Sql, actor: Actor | null, memberId: string): Promise<MemberRow> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const id = assertUuid(memberId);
  const member = await loadMember(pool, id);
  if (!member) throw new CrmError(404, 'not_found', 'Not found.');
  if (actor.role === 'member') {
    if (actor.memberId === member.id) return member;
    if (member.family_id && actor.familyIds.includes(member.family_id)) return member;
    throw new CrmError(404, 'not_found', 'Not found.');
  }
  if (actor.role === 'guardian') {
    if (!member.family_id || !actor.familyIds.includes(member.family_id)) {
      throw new CrmError(404, 'not_found', 'Not found.');
    }
    return member;
  }
  if (!staffRole(actor)) throw new CrmError(403, 'forbidden', 'Staff only.');
  if (actor.role !== 'admin' && !canSeeLocation(actor, member.location_id)) {
    throw new CrmError(404, 'not_found', 'Not found.');
  }
  return member;
}

function emptyExtras(): Pick<BlackBeltCard, 'tournaments' | 'tournamentsCount' | 'classesDone' | 'registered' | 'approved' | 'tag' | 'testDate' | 'stripes' | 'midtermScores'> {
  return {
    tournaments: [],
    tournamentsCount: 0,
    classesDone: 0,
    registered: false,
    approved: false,
    tag: null,
    testDate: null,
    stripes: {},
    midtermScores: [],
  };
}

function presentTournament(
  row: Record<string, unknown>,
  canonicalId: string | null,
  rankStartDate: string | null,
): BlackBeltTournamentView {
  const eventDate = iso(row.event_date);
  const name = String(row.name || '');
  const division = row.division == null || row.division === '' ? null : String(row.division);
  const isChampion = row.is_champion === true;
  const isInSchool = row.is_in_school === true;
  return {
    id: String(row.id),
    eventDate,
    name,
    division,
    isChampion,
    isInSchool,
    countsTowardCurrentDegree: tournamentCountsTowardDegree({
      canonicalId,
      rankStartDate,
      eventDate,
      division,
      isChampion,
      isInSchool,
      name,
    }),
    notes: row.notes == null || row.notes === '' ? null : String(row.notes),
    source: String(row.source || 'crm'),
    createdAt: String(row.created_at || ''),
  };
}

function presentMidterm(
  row: Record<string, unknown>,
  canonicalId: string | null,
  rankStartDate: string | null,
): BlackBeltMidtermView {
  const testDate = iso(row.midterm_on);
  const totalScore = Number(row.total) || 0;
  return {
    id: String(row.id),
    testDate,
    formScore: row.form == null ? null : Number(row.form),
    weaponsScore: row.weapons == null ? null : Number(row.weapons),
    sparringScore: row.spar == null ? null : Number(row.spar),
    totalScore,
    passed: totalScore >= passMarkFor(canonicalId),
    countsTowardCurrentDegree: midtermCountsTowardDegree(testDate, rankStartDate),
    notes: row.note == null || row.note === '' ? null : String(row.note),
    source: String(row.source || 'firebase'),
    createdAt: String(row.synced_at || row.created_at || ''),
  };
}

export async function loadBlackBeltExtras(
  pool: Sql,
  memberId: string,
  canonicalId: string | null,
  rankStartDate: string | null,
): Promise<ReturnType<typeof emptyExtras>> {
  const extras = emptyExtras();
  try {
    const progress = await pool.query(
      `select classes, classes_done, registered, approved, tag,
              to_char(test_date, 'YYYY-MM-DD') as test_date, stripes
         from black_belt_progress where member_id = $1`,
      [memberId],
    );
    if (progress.rowCount) {
      const row = progress.rows[0];
      const done = row.classes_done == null ? Number(row.classes) || 0 : Number(row.classes_done) || 0;
      extras.classesDone = Math.max(0, Math.floor(done));
      extras.registered = row.registered === true;
      extras.approved = row.approved === true;
      extras.tag = row.tag == null || row.tag === '' ? null : String(row.tag);
      extras.testDate = iso(row.test_date) || null;
      extras.stripes = asObject(row.stripes);
    }
  } catch (err) {
    if (!schemaMiss(err)) throw err;
    try {
      const progress = await pool.query(
        `select classes, registered, stripes from black_belt_progress where member_id = $1`,
        [memberId],
      );
      if (progress.rowCount) {
        extras.classesDone = Math.max(0, Math.floor(Number(progress.rows[0].classes) || 0));
        extras.registered = progress.rows[0].registered === true;
        extras.stripes = asObject(progress.rows[0].stripes);
      }
    } catch (again) {
      if (!schemaMiss(again)) throw again;
    }
  }

  try {
    const tours = await pool.query(
      `select id::text as id, to_char(event_date, 'YYYY-MM-DD') as event_date, name, division,
              is_champion, is_in_school, notes, source, created_at
         from black_belt_tournaments
        where member_id = $1 and superseded_at is null
        order by event_date desc, created_at desc`,
      [memberId],
    );
    extras.tournaments = tours.rows.map(row => presentTournament(row, canonicalId, rankStartDate));
    extras.tournamentsCount = extras.tournaments.filter(row => row.countsTowardCurrentDegree).length;
  } catch (err) {
    if (!schemaMiss(err)) throw err;
  }

  try {
    const mids = await pool.query(
      `select id::text as id, to_char(midterm_on, 'YYYY-MM-DD') as midterm_on,
              form, weapons, spar, total, note, source, synced_at
         from black_belt_midterms
        where member_id = $1 and superseded_at is null
        order by midterm_on desc, synced_at desc`,
      [memberId],
    );
    extras.midtermScores = mids.rows.map(row => presentMidterm(row, canonicalId, rankStartDate));
  } catch (err) {
    if (!schemaMiss(err)) throw err;
  }
  return extras;
}

export async function enrichBlackBeltCard(
  pool: Sql,
  memberId: string,
  card: StaffBlackBelt | null,
  canonicalFallback: string | null = null,
): Promise<BlackBeltCard | null> {
  if (!card) {
    if (!canonicalFallback) return null;
    card = await memberBlackBeltView(pool, memberId, canonicalFallback);
  }
  const extras = await loadBlackBeltExtras(
    pool,
    memberId,
    card.canonicalRankId || canonicalFallback,
    card.rankStartDate,
  );
  return { ...card, ...extras };
}

export async function readBlackBeltCard(
  pool: Sql,
  memberId: string,
  canonicalFallback: string | null = null,
): Promise<BlackBeltCard | null> {
  const card = await staffBlackBeltCard(pool, memberId, canonicalFallback);
  if (card) return enrichBlackBeltCard(pool, memberId, card, canonicalFallback);
  if (canonicalFallback) {
    const view = await memberBlackBeltView(pool, memberId, canonicalFallback);
    return enrichBlackBeltCard(pool, memberId, view, canonicalFallback);
  }
  const extras = await loadBlackBeltExtras(pool, memberId, null, null);
  if (!extras.tournaments.length && !extras.midtermScores.length && !extras.classesDone && !extras.registered) {
    return null;
  }
  const blank = await memberBlackBeltView(pool, memberId, 'songahm.red_black');
  return { ...blank, ...extras };
}

function requireStaff(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (!staffRole(actor)) throw new CrmError(403, 'forbidden', 'Staff only.');
  return actor;
}

function requireFamilyOrStaff(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (!staffRole(actor) && !familyRole(actor)) throw new CrmError(403, 'forbidden', 'Sign in required.');
  return actor;
}

function rejectCard(body: Record<string, unknown>) {
  if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'A black belt write carries no card data.');
}

function parseDate(value: unknown, field: string): string {
  const date = iso(value);
  if (!date) throw new CrmError(400, 'bad_date', `${field} must be YYYY-MM-DD.`);
  return date;
}

function parseScore(value: unknown, min: number, max: number, field: string): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new CrmError(400, 'bad_score', `${field} must be ${min}–${max}.`);
  }
  return n;
}

function parseMidtermScores(body: Record<string, unknown>): {
  form: number | null;
  weapons: number | null;
  spar: number | null;
  total: number;
} {
  const form = parseScore(body.formScore ?? body.form, 0, 4, 'Form');
  const weapons = parseScore(body.weaponsScore ?? body.weapons, 0, 2, 'Weapons');
  const spar = parseScore(body.sparringScore ?? body.spar, 0, 4, 'Sparring');
  const stored = parseScore(body.totalScore ?? body.total, 0, 10, 'Total');
  const parts = [form, weapons, spar].filter(part => part != null).length;
  if (parts === 3) {
    const total = (form || 0) + (weapons || 0) + (spar || 0);
    if (stored != null && stored !== total) {
      throw new CrmError(400, 'bad_score', 'Total must match Form + Weapons + Sparring.');
    }
    return { form, weapons, spar, total };
  }
  if (stored != null && parts === 0) return { form, weapons, spar, total: stored };
  throw new CrmError(400, 'bad_score', 'Send Form 0–4, Weapons 0–2, and Sparring 0–4, or a total from 0–10.');
}

function staffSource(actor: Actor): 'staff' | 'member' {
  return staffRole(actor) ? 'staff' : 'member';
}

async function ensureProgress(pool: Sql, memberId: string, actor: Actor): Promise<void> {
  const have = await pool.query(`select member_id from black_belt_progress where member_id = $1`, [memberId]);
  if (have.rowCount) return;
  const sourceKey = `crm:${memberId}`;
  await pool.query(
    `insert into black_belt_progress (
       source_key, member_id, bb_rank, canonical_rank_id, source, registered, approved, classes_done
     ) values ($1, $2::uuid, 'red-black', 'songahm.red_black', $3, false, false, 0)
     on conflict (member_id) do nothing`,
    [sourceKey, memberId, staffRole(actor) ? 'staff' : 'member'],
  );
}

async function summary(pool: Sql, memberId: string): Promise<BlackBeltCard | null> {
  return readBlackBeltCard(pool, memberId);
}

export async function addBlackBeltTournament(input: {
  actor: Actor | null;
  memberId: string;
  body: Record<string, unknown>;
  pool: Sql;
}): Promise<{ status: number; body: unknown }> {
  const actor = requireFamilyOrStaff(input.actor);
  rejectCard(input.body);
  await assertBlackBeltVisible(input.pool, actor, input.memberId);
  const eventDate = parseDate(input.body.eventDate ?? input.body.date, 'eventDate');
  const name = text(input.body.name, 160);
  if (!name) throw new CrmError(400, 'bad_name', 'name is required.');
  const division = text(input.body.division, 40) || null;
  const req = text(input.body.req, 20).toLowerCase();
  const isChampion = input.body.isChampion === true
    || String(division || '').toLowerCase() === 'champion'
    || req === 'tourb' || req === 'tourc' || req === 'touraa';
  const isInSchool = input.body.isInSchool === true
    || req === 'in_school' || req === 'tourc'
    || /\blvlup\b/i.test(name)
    || /in[-\s]?school/i.test(name);
  await ensureProgress(input.pool, input.memberId, actor);
  const inserted = await input.pool.query(
    `insert into black_belt_tournaments (
       member_id, event_date, name, division, is_champion, is_in_school, notes, source, created_by
     ) values ($1::uuid, $2::date, $3, $4, $5, $6, $7, $8, $9)
     returning id::text as id`,
    [
      input.memberId, eventDate, name, division, isChampion, isInSchool,
      text(input.body.notes ?? input.body.note, 500) || null,
      staffSource(actor), actor.email,
    ],
  );
  const blackBelt = await summary(input.pool, input.memberId);
  return {
    status: 201,
    body: { memberId: input.memberId, tournamentId: inserted.rows[0]?.id || null, blackBelt },
  };
}

export async function removeBlackBeltTournament(input: {
  actor: Actor | null;
  memberId: string;
  tournamentId: string;
  pool: Sql;
}): Promise<{ status: number; body: unknown }> {
  const actor = requireFamilyOrStaff(input.actor);
  await assertBlackBeltVisible(input.pool, actor, input.memberId);
  const tournamentId = assertUuid(input.tournamentId);
  const updated = await input.pool.query(
    `update black_belt_tournaments
        set superseded_at = now(), updated_at = now()
      where id = $1::uuid and member_id = $2::uuid and superseded_at is null
      returning id`,
    [tournamentId, input.memberId],
  );
  if (!updated.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  return { status: 200, body: { memberId: input.memberId, blackBelt: await summary(input.pool, input.memberId) } };
}

function stripePatch(value: unknown): Record<string, unknown> | null {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new CrmError(400, 'bad_stripes', 'stripes must be an object.');
  }
  const raw = value as Record<string, unknown>;
  const next: Record<string, unknown> = {};
  for (const key of ['blue', 'black', 'silver', 'gold']) {
    if (!(key in raw)) continue;
    const on = raw[key] === true || raw[key] === 1 || raw[key] === '1' || Number(raw[key]) > 0;
    next[key] = on ? 1 : 0;
  }
  return next;
}

export async function patchBlackBeltChecklist(input: {
  actor: Actor | null;
  memberId: string;
  body: Record<string, unknown>;
  pool: Sql;
}): Promise<{ status: number; body: unknown }> {
  const actor = requireFamilyOrStaff(input.actor);
  rejectCard(input.body);
  await assertBlackBeltVisible(input.pool, actor, input.memberId);
  if (familyRole(actor)) {
    for (const key of Object.keys(input.body)) {
      if (STAFF_FIELDS.has(key)) {
        throw new CrmError(403, 'forbidden', 'A family login cannot change that field.');
      }
    }
  }
  await ensureProgress(input.pool, input.memberId, actor);
  const stripes = 'stripes' in input.body ? stripePatch(input.body.stripes) : null;
  const classesDone = 'classesDone' in input.body || 'classes' in input.body
    ? Math.max(0, Math.floor(Number(input.body.classesDone ?? input.body.classes) || 0))
    : null;
  const registered = 'registered' in input.body ? input.body.registered === true : null;
  if (stripes) {
    const current = await input.pool.query(`select stripes from black_belt_progress where member_id = $1`, [input.memberId]);
    const merged = { ...asObject(current.rows[0]?.stripes), ...stripes };
    await input.pool.query(
      `update black_belt_progress set stripes = $2::jsonb, synced_at = now() where member_id = $1`,
      [input.memberId, JSON.stringify(merged)],
    );
  }
  if (classesDone != null) {
    await input.pool.query(
      `update black_belt_progress
          set classes_done = $2, classes = $2, synced_at = now()
        where member_id = $1`,
      [input.memberId, classesDone],
    );
  }
  if (registered != null) {
    await input.pool.query(
      `update black_belt_progress set registered = $2, synced_at = now() where member_id = $1`,
      [input.memberId, registered],
    );
  }
  return { status: 200, body: { memberId: input.memberId, blackBelt: await summary(input.pool, input.memberId) } };
}

export async function addBlackBeltMidterm(input: {
  actor: Actor | null;
  memberId: string;
  body: Record<string, unknown>;
  pool: Sql;
}): Promise<{ status: number; body: unknown }> {
  const actor = requireStaff(input.actor);
  rejectCard(input.body);
  await assertBlackBeltVisible(input.pool, actor, input.memberId);
  const testDate = parseDate(input.body.testDate ?? input.body.date, 'testDate');
  const scores = parseMidtermScores(input.body);
  const notes = text(input.body.notes ?? input.body.note, 500) || null;
  await ensureProgress(input.pool, input.memberId, actor);
  const id = randomUUID();
  const sourceKey = `staff:${id}`;
  const entryHash = createHash('sha256').update(sourceKey).digest('hex');
  const inserted = await input.pool.query(
    `insert into black_belt_midterms (
       id, member_id, midterm_on, form, weapons, spar, total, note,
       source_key, entry_hash, source, synced_at
     ) values ($1::uuid, $2::uuid, $3::date, $4, $5, $6, $7, $8, $9, $10, 'staff', now())
     returning id::text as id, to_char(midterm_on, 'YYYY-MM-DD') as midterm_on,
               form, weapons, spar, total, note, source, synced_at`,
    [id, input.memberId, testDate, scores.form, scores.weapons, scores.spar, scores.total, notes, sourceKey, entryHash],
  );
  const blackBelt = await summary(input.pool, input.memberId);
  const midterm = blackBelt?.midtermScores.find(row => row.id === inserted.rows[0]?.id)
    || presentMidterm(inserted.rows[0], blackBelt?.canonicalRankId || null, blackBelt?.rankStartDate || null);
  return { status: 201, body: { memberId: input.memberId, midterm, blackBelt } };
}

export async function patchBlackBeltMidterm(input: {
  actor: Actor | null;
  memberId: string;
  midtermId: string;
  body: Record<string, unknown>;
  pool: Sql;
}): Promise<{ status: number; body: unknown }> {
  const actor = requireStaff(input.actor);
  rejectCard(input.body);
  await assertBlackBeltVisible(input.pool, actor, input.memberId);
  const midtermId = assertUuid(input.midtermId);
  const current = await input.pool.query(
    `select id::text as id, to_char(midterm_on, 'YYYY-MM-DD') as midterm_on,
            form, weapons, spar, total, note
       from black_belt_midterms
      where id = $1::uuid and member_id = $2::uuid and superseded_at is null`,
    [midtermId, input.memberId],
  );
  if (!current.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const row = current.rows[0];
  const testDate = 'testDate' in input.body || 'date' in input.body
    ? parseDate(input.body.testDate ?? input.body.date, 'testDate')
    : String(row.midterm_on);
  const splitTouched = 'formScore' in input.body || 'form' in input.body
    || 'weaponsScore' in input.body || 'weapons' in input.body
    || 'sparringScore' in input.body || 'spar' in input.body;
  const scoreBody = {
    formScore: 'formScore' in input.body || 'form' in input.body ? (input.body.formScore ?? input.body.form) : row.form,
    weaponsScore: 'weaponsScore' in input.body || 'weapons' in input.body ? (input.body.weaponsScore ?? input.body.weapons) : row.weapons,
    sparringScore: 'sparringScore' in input.body || 'spar' in input.body ? (input.body.sparringScore ?? input.body.spar) : row.spar,
    totalScore: 'totalScore' in input.body || 'total' in input.body
      ? (input.body.totalScore ?? input.body.total)
      : (splitTouched ? undefined : row.total),
  };
  const scores = parseMidtermScores(scoreBody);
  const notes = 'notes' in input.body || 'note' in input.body
    ? (text(input.body.notes ?? input.body.note, 500) || null)
    : (row.note == null ? null : String(row.note));
  await input.pool.query(
    `update black_belt_midterms
        set midterm_on = $3::date, form = $4, weapons = $5, spar = $6, total = $7, note = $8, synced_at = now()
      where id = $1::uuid and member_id = $2::uuid and superseded_at is null`,
    [midtermId, input.memberId, testDate, scores.form, scores.weapons, scores.spar, scores.total, notes],
  );
  return { status: 200, body: { memberId: input.memberId, blackBelt: await summary(input.pool, input.memberId) } };
}

export async function removeBlackBeltMidterm(input: {
  actor: Actor | null;
  memberId: string;
  midtermId: string;
  pool: Sql;
}): Promise<{ status: number; body: unknown }> {
  const actor = requireStaff(input.actor);
  await assertBlackBeltVisible(input.pool, actor, input.memberId);
  const midtermId = assertUuid(input.midtermId);
  const updated = await input.pool.query(
    `update black_belt_midterms
        set superseded_at = now(), synced_at = now()
      where id = $1::uuid and member_id = $2::uuid and superseded_at is null
      returning id`,
    [midtermId, input.memberId],
  );
  if (!updated.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  return { status: 200, body: { memberId: input.memberId, blackBelt: await summary(input.pool, input.memberId) } };
}

export async function patchBlackBeltProgress(input: {
  actor: Actor | null;
  memberId: string;
  body: Record<string, unknown>;
  pool: Sql;
}): Promise<{ status: number; body: unknown }> {
  const actor = requireStaff(input.actor);
  rejectCard(input.body);
  await assertBlackBeltVisible(input.pool, actor, input.memberId);
  await ensureProgress(input.pool, input.memberId, actor);
  if ('rank' in input.body) {
    const mapped = RANK_KEYS[text(input.body.rank, 40).toLowerCase()];
    if (!mapped) throw new CrmError(400, 'bad_rank', 'rank is not a black belt rank.');
    await input.pool.query(
      `update black_belt_progress
          set bb_rank = $2, canonical_rank_id = $3, synced_at = now()
        where member_id = $1`,
      [input.memberId, mapped.bbRank, mapped.canonical],
    );
  }
  if ('rankStartDate' in input.body) {
    const start = input.body.rankStartDate == null || input.body.rankStartDate === ''
      ? null
      : parseDate(input.body.rankStartDate, 'rankStartDate');
    await input.pool.query(
      `update black_belt_progress set rank_start_on = $2::date, synced_at = now() where member_id = $1`,
      [input.memberId, start],
    );
  }
  if ('classesDone' in input.body || 'classes' in input.body) {
    const classesDone = Math.max(0, Math.floor(Number(input.body.classesDone ?? input.body.classes) || 0));
    await input.pool.query(
      `update black_belt_progress set classes_done = $2, classes = $2, synced_at = now() where member_id = $1`,
      [input.memberId, classesDone],
    );
  }
  if ('stripes' in input.body) {
    const stripes = stripePatch(input.body.stripes) || {};
    const current = await input.pool.query(`select stripes from black_belt_progress where member_id = $1`, [input.memberId]);
    const merged = { ...asObject(current.rows[0]?.stripes), ...stripes };
    await input.pool.query(
      `update black_belt_progress set stripes = $2::jsonb, synced_at = now() where member_id = $1`,
      [input.memberId, JSON.stringify(merged)],
    );
  }
  if ('registered' in input.body) {
    await input.pool.query(
      `update black_belt_progress set registered = $2, synced_at = now() where member_id = $1`,
      [input.memberId, input.body.registered === true],
    );
  }
  if ('approved' in input.body) {
    await input.pool.query(
      `update black_belt_progress set approved = $2, synced_at = now() where member_id = $1`,
      [input.memberId, input.body.approved === true],
    );
  }
  if ('tag' in input.body) {
    const tag = text(input.body.tag, 80) || null;
    await input.pool.query(
      `update black_belt_progress set tag = $2, synced_at = now() where member_id = $1`,
      [input.memberId, tag],
    );
  }
  if ('testDate' in input.body) {
    const testDate = input.body.testDate == null || input.body.testDate === ''
      ? null
      : parseDate(input.body.testDate, 'testDate');
    await input.pool.query(
      `update black_belt_progress set test_date = $2::date, synced_at = now() where member_id = $1`,
      [input.memberId, testDate],
    );
  }
  return { status: 200, body: { memberId: input.memberId, blackBelt: await summary(input.pool, input.memberId) } };
}

export function isBlackBeltWritePath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'members' || parts[3] !== 'black-belt') return false;
  if (method === 'PATCH' && parts.length === 4) return true;
  if (method === 'PATCH' && parts.length === 5 && parts[4] === 'checklist') return true;
  if (method === 'POST' && parts.length === 5 && (parts[4] === 'tournaments' || parts[4] === 'midterms')) return true;
  if ((method === 'PATCH' || method === 'DELETE') && parts.length === 6 && parts[4] === 'midterms') return true;
  if (method === 'DELETE' && parts.length === 6 && parts[4] === 'tournaments') return true;
  return false;
}

export async function handleBlackBeltWrite(input: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: Sql;
}): Promise<{ status: number; body: unknown }> {
  const memberId = input.parts[2];
  if (input.method === 'POST' && input.parts[4] === 'tournaments') {
    return addBlackBeltTournament({ actor: input.actor, memberId, body: input.body, pool: input.pool });
  }
  if (input.method === 'DELETE' && input.parts[4] === 'tournaments') {
    return removeBlackBeltTournament({
      actor: input.actor, memberId, tournamentId: input.parts[5], pool: input.pool,
    });
  }
  if (input.method === 'PATCH' && input.parts[4] === 'checklist') {
    return patchBlackBeltChecklist({ actor: input.actor, memberId, body: input.body, pool: input.pool });
  }
  if (input.method === 'POST' && input.parts[4] === 'midterms') {
    return addBlackBeltMidterm({ actor: input.actor, memberId, body: input.body, pool: input.pool });
  }
  if (input.method === 'PATCH' && input.parts[4] === 'midterms') {
    return patchBlackBeltMidterm({
      actor: input.actor, memberId, midtermId: input.parts[5], body: input.body, pool: input.pool,
    });
  }
  if (input.method === 'DELETE' && input.parts[4] === 'midterms') {
    return removeBlackBeltMidterm({
      actor: input.actor, memberId, midtermId: input.parts[5], pool: input.pool,
    });
  }
  if (input.method === 'PATCH' && input.parts.length === 4) {
    return patchBlackBeltProgress({ actor: input.actor, memberId, body: input.body, pool: input.pool });
  }
  throw new CrmError(404, 'not_found', 'Not found.');
}

export { bbRankOfCanonical };
