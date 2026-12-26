/**
 * Member-portal rank display. Reads existing rank tables only.
 * Taekwondo / Songahm / Tigers belts stay separate from Legacy level and collar.
 * Missing rank data stays null — never a default White belt.
 */
import { collarKeyForLevel, collarName } from './legacy-path.ts';
import { normalizeSystem, rankByKey, type BeltRank, type BeltSystem } from './rank.ts';
import { isGoNinjaLevelName, isLvlupLocation, rankById, resolveRank, type RankDef } from './ranks.ts';
import type { Sql } from './query.ts';

export type PortalRank = {
  beltRank: string | null;
  rankName: string | null;
  legacyLevel: string | null;
  collarLevel: string | null;
  system: BeltSystem | null;
  rankKey: string | null;
  catalog: BeltRank | null;
  /** Last belt promotion on file, not counting Legacy levels. YYYY-MM-DD. */
  promotedOn: string | null;
};

const EMPTY: PortalRank = {
  beltRank: null,
  rankName: null,
  legacyLevel: null,
  collarLevel: null,
  system: null,
  rankKey: null,
  catalog: null,
  promotedOn: null,
};

const BELT_PROGRAMS = new Set(['songahm', 'taekwondo', 'tiger', 'tigers', 'mini_tiger', 'mini_tigers', 'goninja', 'mpk']);
const SKIP_BELT_PROGRAMS = new Set(['legacy', 'ata_instructor']);

type StatusRow = {
  member_id: string;
  belt_system: string;
  verified_rank_key: string;
};

type EventRow = {
  member_id: string;
  program_code: string;
  name: string;
  canonical_id: string | null;
  awarded_on: string | null;
};

type LegacyRow = {
  member_id: string;
  level: number | null;
  collar_key: string | null;
  belt_label: string | null;
  level_dates: unknown;
};

type MemberLabelRow = {
  id: string;
  rank_label: string | null;
  location_id: string | null;
};

/** LVLUP schools never show Go Ninja level names such as Recruit. */
export function stripGoNinjaRankForLvlup(locationId: unknown, rank: PortalRank): PortalRank {
  if (!isLvlupLocation(locationId)) return rank;
  const goNinja = isGoNinjaLevelName(rank.rankName) || isGoNinjaLevelName(rank.beltRank);
  if (!goNinja) return rank;
  return {
    ...rank,
    beltRank: null,
    rankName: null,
    system: null,
    rankKey: null,
    catalog: null,
  };
}

export function stripGoNinjaFieldsForLvlup<T extends { beltRank?: string | null; rankName?: string | null }>(
  locationId: unknown,
  row: T,
): T {
  if (!isLvlupLocation(locationId)) return row;
  if (!isGoNinjaLevelName(row.rankName) && !isGoNinjaLevelName(row.beltRank)) return row;
  return {
    ...row,
    beltRank: null,
    rankName: null,
  };
}

function schemaMiss(err: unknown): boolean {
  const code = err && typeof err === 'object' ? (err as { code?: string }).code : '';
  return code === '42P01' || code === '42703';
}

function text(value: unknown): string {
  return String(value ?? '').trim();
}

function isLegacyLabel(label: string): boolean {
  const raw = text(label);
  if (!raw) return false;
  if (/^level\s*[1-9]\b/i.test(raw)) return true;
  const hit = resolveRank('legacy', raw);
  return !!(hit && hit.rank);
}

function isInstructorLabel(label: string): boolean {
  const hit = resolveRank('ata_instructor', label);
  return !!(hit && hit.rank);
}

function systemForProgram(program: string): BeltSystem | null {
  return normalizeSystem(program);
}

function catalogFromKey(system: BeltSystem | null, key: string | null): BeltRank | null {
  if (!system || !key) return null;
  return rankByKey(system, key);
}

function displayFromDef(rank: RankDef | null, fallback: string): string | null {
  if (rank && !SKIP_BELT_PROGRAMS.has(rank.program) && rank.program !== 'legacy') return rank.name;
  const name = text(fallback);
  return name || null;
}

function beltFromCatalog(system: BeltSystem, key: string): Pick<PortalRank, 'beltRank' | 'rankName' | 'system' | 'rankKey' | 'catalog'> | null {
  const catalog = rankByKey(system, key);
  if (!catalog) return null;
  return {
    beltRank: catalog.name,
    rankName: catalog.name,
    system,
    rankKey: catalog.key,
    catalog,
  };
}

function beltFromRankDef(rank: RankDef): Pick<PortalRank, 'beltRank' | 'rankName' | 'system' | 'rankKey' | 'catalog'> | null {
  if (!rank || SKIP_BELT_PROGRAMS.has(rank.program)) return null;
  const system = systemForProgram(rank.program);
  const key = rank.canonicalId.includes('.') ? rank.canonicalId.split('.').slice(1).join('.') : rank.canonicalId;
  const catalog = catalogFromKey(system, key);
  const name = catalog?.name || rank.name;
  return {
    beltRank: name,
    rankName: name,
    system,
    rankKey: catalog?.key || key || null,
    catalog,
  };
}

/** The member app's own key for a catalog belt, or null when its ladder does not have it. */
export function portalBeltKey(canonicalId: string): { system: BeltSystem; key: string } | null {
  const rank = rankById(canonicalId);
  const belt = rank ? beltFromRankDef(rank) : null;
  return belt?.system && belt.catalog ? { system: belt.system, key: belt.catalog.key } : null;
}

function beltFromLabel(label: string): Pick<PortalRank, 'beltRank' | 'rankName' | 'system' | 'rankKey' | 'catalog'> | null {
  const raw = text(label);
  if (!raw || isLegacyLabel(raw) || isInstructorLabel(raw)) return null;
  for (const program of ['songahm', 'tiger', 'mini_tiger', 'goninja', 'mpk']) {
    const hit = resolveRank(program, raw);
    if (hit?.rank) return beltFromRankDef(hit.rank);
  }
  return {
    beltRank: raw,
    rankName: raw,
    system: null,
    rankKey: null,
    catalog: null,
  };
}

function beltFromEvent(row: EventRow): Pick<PortalRank, 'beltRank' | 'rankName' | 'system' | 'rankKey' | 'catalog'> | null {
  const program = text(row.program_code).toLowerCase();
  if (!program || SKIP_BELT_PROGRAMS.has(program) || program === 'legacy') return null;
  if (row.canonical_id) {
    const def = rankById(row.canonical_id);
    if (def) return beltFromRankDef(def);
  }
  const fromLabel = beltFromLabel(row.name);
  if (fromLabel) return fromLabel;
  if (!BELT_PROGRAMS.has(program) && program !== 'taekwondo') return null;
  const name = displayFromDef(null, row.name);
  if (!name) return null;
  return { beltRank: name, rankName: name, system: systemForProgram(program), rankKey: null, catalog: null };
}

function legacyName(level: number | null, eventName: string | null): string | null {
  if (level != null && level >= 1 && level <= 9) {
    return rankById('legacy.l' + level)?.name || ('Level ' + level);
  }
  const named = text(eventName);
  return named || null;
}

function collarLabel(collarKey: string | null, level: number | null, finishedNinth: boolean): string | null {
  const key = collarKey || (level != null ? collarKeyForLevel(level, finishedNinth) : null);
  if (!key) return null;
  const name = collarName(key);
  return name === 'Unassigned' ? null : name;
}

function finishedNinth(levelDates: unknown, level: number | null): boolean {
  if (level === 9 && levelDates && typeof levelDates === 'object' && !Array.isArray(levelDates)) {
    return Boolean((levelDates as Record<string, unknown>)['9']);
  }
  return level === 9;
}

async function queryOrEmpty<T>(pool: Sql, sql: string, params: unknown[]): Promise<T[]> {
  try {
    const found = await pool.query(sql, params);
    return found.rows as T[];
  } catch (err) {
    if (schemaMiss(err)) return [];
    throw err;
  }
}

async function loadEvents(pool: Sql, ids: string[]): Promise<EventRow[]> {
  const withCanonical = await queryOrEmpty<EventRow>(
    pool,
    `select e.member_id::text as member_id, r.program_code, r.name, r.canonical_id,
            e.awarded_on::text as awarded_on, e.created_at
       from member_rank_events e
       join ranks r on r.id = e.rank_id
      where e.member_id = any($1::uuid[])
      order by e.member_id, e.awarded_on desc, e.created_at desc`,
    [ids],
  );
  if (withCanonical.length || ids.length === 0) return withCanonical;
  return queryOrEmpty<EventRow>(
    pool,
    `select e.member_id::text as member_id, r.program_code, r.name, null::text as canonical_id,
            e.awarded_on::text as awarded_on, e.created_at
       from member_rank_events e
       join ranks r on r.id = e.rank_id
      where e.member_id = any($1::uuid[])
      order by e.member_id, e.awarded_on desc, e.created_at desc`,
    [ids],
  );
}

export function emptyPortalRank(): PortalRank {
  return { ...EMPTY };
}

export function portalRankFields(rank: PortalRank | null | undefined): Pick<PortalRank, 'beltRank' | 'rankName' | 'legacyLevel' | 'collarLevel'> {
  const row = rank || EMPTY;
  return {
    beltRank: row.beltRank,
    rankName: row.rankName,
    legacyLevel: row.legacyLevel,
    collarLevel: row.collarLevel,
  };
}

export async function loadPortalRanks(pool: Sql, memberIds: string[]): Promise<Map<string, PortalRank>> {
  const ids = [...new Set(memberIds.map(id => text(id)).filter(Boolean))];
  const out = new Map<string, PortalRank>();
  for (const id of ids) out.set(id, emptyPortalRank());
  if (!ids.length) return out;

  const [labels, statuses, events, legacyRows] = await Promise.all([
    queryOrEmpty<MemberLabelRow>(pool, `select id::text as id, rank_label, location_id from members where id = any($1::uuid[])`, [ids]),
    queryOrEmpty<StatusRow>(
      pool,
      `select member_id::text as member_id, belt_system, verified_rank_key
         from member_belt_status where member_id = any($1::uuid[])`,
      [ids],
    ),
    loadEvents(pool, ids),
    queryOrEmpty<LegacyRow>(
      pool,
      `select member_id::text as member_id, level, collar_key, belt_label, level_dates
         from legacy_progress where member_id = any($1::uuid[])`,
      [ids],
    ),
  ]);

  const labelById = new Map(labels.map(row => [row.id, row]));
  const statusById = new Map(statuses.map(row => [row.member_id, row]));
  const legacyById = new Map(legacyRows.map(row => [row.member_id, row]));
  const eventsById = new Map<string, EventRow[]>();
  for (const row of events) eventsById.set(row.member_id, [...(eventsById.get(row.member_id) || []), row]);
  for (const id of ids) {
    const label = labelById.get(id);
    out.set(id, rankOf({ label: label?.rank_label, location: label?.location_id, status: statusById.get(id), events: eventsById.get(id), legacy: legacyById.get(id) }));
  }
  return out;
}

type RankFacts = {
  label?: string | null;
  location?: string | null;
  status?: Pick<StatusRow, 'belt_system' | 'verified_rank_key'> | null;
  /** Newest first. */
  events?: Pick<EventRow, 'program_code' | 'name' | 'canonical_id'>[] | null;
  legacy?: Pick<LegacyRow, 'level' | 'collar_key' | 'belt_label' | 'level_dates'> | null;
};

/** SQL: what rankOf() needs about one student, for a list that asks for everything in one query. `m` is a row of members. */
export const rankFactsSql = (m: string): string => `json_build_object(
  'label', ${m}.rank_label, 'location', ${m}.location_id,
  'status', (select json_build_object('belt_system', st.belt_system, 'verified_rank_key', st.verified_rank_key) from member_belt_status st where st.member_id = ${m}.id limit 1),
  'events', (select json_agg(json_build_object('program_code', r.program_code, 'name', r.name, 'canonical_id', r.canonical_id, 'awarded_on', e.awarded_on) order by e.awarded_on desc, e.created_at desc)
               from member_rank_events e join ranks r on r.id = e.rank_id where e.member_id = ${m}.id),
  'legacy', (select json_build_object('level', lp.level, 'collar_key', lp.collar_key, 'belt_label', lp.belt_label, 'level_dates', lp.level_dates) from legacy_progress lp where lp.member_id = ${m}.id limit 1))`;

/** One student's belt from the facts on file. Every page that names a belt goes through here. */
export function rankOf(facts: RankFacts): PortalRank {
  const label = text(facts.label);
  let beltEvent: EventRow | undefined;
  let legacyEvent: EventRow | undefined;
  for (const row of (facts.events || []) as EventRow[]) {
    const program = text(row.program_code).toLowerCase();
    if (program === 'legacy') { legacyEvent = legacyEvent || row; continue; }
    if (!SKIP_BELT_PROGRAMS.has(program)) beltEvent = beltEvent || row;
  }
  const rank = emptyPortalRank();
  rank.promotedOn = beltEvent?.awarded_on ? String(beltEvent.awarded_on).slice(0, 10) : null;
  const system = facts.status ? normalizeSystem(facts.status.belt_system) : null;
  const legacy = facts.legacy;
  Object.assign(rank, (system && facts.status ? beltFromCatalog(system, facts.status.verified_rank_key) : null)
    || (beltEvent ? beltFromEvent(beltEvent) : null)
    || beltFromLabel(label)
    || (legacy?.belt_label ? beltFromLabel(legacy.belt_label) : null));
  if (legacy || legacyEvent || isLegacyLabel(label)) {
    const level = legacy?.level == null ? null : Number(legacy.level);
    rank.legacyLevel = legacyName(
      Number.isInteger(level) ? level : null,
      legacyEvent ? (rankById(legacyEvent.canonical_id || '')?.name || legacyEvent.name) : (isLegacyLabel(label) ? label : null),
    );
    rank.collarLevel = collarLabel(
      legacy?.collar_key ? text(legacy.collar_key) : null,
      Number.isInteger(level) ? level : null,
      finishedNinth(legacy?.level_dates, Number.isInteger(level) ? level : null),
    );
  }
  return stripGoNinjaRankForLvlup(text(facts.location), rank);
}

export async function attachPortalRanks<T extends { id: string }>(pool: Sql, rows: T[]): Promise<Array<T & ReturnType<typeof portalRankFields>>> {
  const ranks = await loadPortalRanks(pool, rows.map(row => String(row.id)));
  return rows.map(row => ({ ...row, ...portalRankFields(ranks.get(String(row.id))) }));
}
