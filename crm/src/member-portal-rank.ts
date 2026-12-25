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

  const labelById = new Map(labels.map(row => [row.id, text(row.rank_label)]));
  const locationById = new Map(labels.map(row => [row.id, text(row.location_id)]));
  const statusById = new Map(statuses.map(row => [row.member_id, row]));
  const legacyById = new Map(legacyRows.map(row => [row.member_id, row]));
  const beltEventById = new Map<string, EventRow>();
  const legacyEventById = new Map<string, EventRow>();
  for (const row of events) {
    const program = text(row.program_code).toLowerCase();
    if (program === 'legacy') {
      if (!legacyEventById.has(row.member_id)) legacyEventById.set(row.member_id, row);
      continue;
    }
    if (SKIP_BELT_PROGRAMS.has(program)) continue;
    if (!beltEventById.has(row.member_id)) beltEventById.set(row.member_id, row);
  }

  for (const id of ids) {
    const rank = emptyPortalRank();
    rank.promotedOn = beltEventById.get(id)?.awarded_on ?? null;
    const status = statusById.get(id);
    if (status) {
      const system = normalizeSystem(status.belt_system);
      const fromStatus = system ? beltFromCatalog(system, status.verified_rank_key) : null;
      if (fromStatus) Object.assign(rank, fromStatus);
    }
    if (!rank.rankName) {
      const event = beltEventById.get(id);
      const fromEvent = event ? beltFromEvent(event) : null;
      if (fromEvent) Object.assign(rank, fromEvent);
    }
    if (!rank.rankName) {
      const fromLabel = beltFromLabel(labelById.get(id) || '');
      if (fromLabel) Object.assign(rank, fromLabel);
    }
    const legacy = legacyById.get(id);
    if (!rank.rankName && legacy?.belt_label) {
      const fromLegacyBelt = beltFromLabel(legacy.belt_label);
      if (fromLegacyBelt) Object.assign(rank, fromLegacyBelt);
    }

    const legacyEvent = legacyEventById.get(id);
    const label = labelById.get(id) || '';
    const isLegacy = !!legacy || !!legacyEvent || isLegacyLabel(label);
    if (isLegacy) {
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
    out.set(id, stripGoNinjaRankForLvlup(locationById.get(id), rank));
  }
  return out;
}

export async function attachPortalRanks<T extends { id: string }>(pool: Sql, rows: T[]): Promise<Array<T & ReturnType<typeof portalRankFields>>> {
  const ranks = await loadPortalRanks(pool, rows.map(row => String(row.id)));
  return rows.map(row => ({ ...row, ...portalRankFields(ranks.get(String(row.id))) }));
}
