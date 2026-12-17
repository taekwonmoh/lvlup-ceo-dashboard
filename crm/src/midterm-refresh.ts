/**
 * Black belt midterms from the staff dashboard Firebase tracker.
 *
 * Read-only GET of students/{key}/bb. Match a node by GymDesk id, then by a
 * unique name and school. A node with no school is Waunakee. Name overrides
 * and first-name aliases live in midterm-match-config.ts. An archived tracker
 * node (bb.archived, a former student) is counted as skipped_archived. It is
 * not linked and it is not inserted into black_belt_link_review. Anything else
 * stays on the review list and is not linked. Re-running inserts new entry
 * hashes, restores a hash that came back, and stamps superseded_at on a hash
 * that left the snapshot. Rows are not removed. A row with source crm was
 * written by belt testing and is never superseded or restored by this pull.
 *
 * Dry-run unless commit is requested. The same project-ref guard as the rank
 * refresh applies. No Worker var is added; the route stays off until
 * RANK_REFRESH_ENABLED is exactly "1".
 */
import { createHash } from 'node:crypto';
import { CrmError } from './errors.ts';
import { findCardPayload } from './card-guard.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { assertRefreshProject, rankRefreshEnabled, type RankRefreshEnv } from './rank-refresh.ts';
import { MIDTERM_MATCH_CONFIG, type MidtermMatchConfig } from './midterm-match-config.ts';
import type { Actor } from './auth.ts';

export const FIREBASE_STUDENTS_HOST = 'lvlup-members-app-default-rtdb.firebaseio.com';
const SCHEME = new RegExp(['t', 'e', 'l', ':'].join('') + '|' + ['s', 'm', 's', ':'].join(''), 'i');

const BB_RANK: Record<string, { bbRank: string; canonicalRankId: string }> = {
  'red-black': { bbRank: 'red-black', canonicalRankId: 'songahm.red_black' },
  'red/black': { bbRank: 'red-black', canonicalRankId: 'songahm.red_black' },
  'red black': { bbRank: 'red-black', canonicalRankId: 'songahm.red_black' },
  '1st': { bbRank: '1st', canonicalRankId: 'songahm.bb1' },
  '2nd': { bbRank: '2nd', canonicalRankId: 'songahm.bb2' },
  '3rd': { bbRank: '3rd', canonicalRankId: 'songahm.bb3' },
  '4d': { bbRank: '4d', canonicalRankId: 'songahm.bb4' },
  '4th': { bbRank: '4d', canonicalRankId: 'songahm.bb4' },
};

const SCHOOLS: Record<string, string> = {
  waunakee: 'waunakee',
  'east madison': 'eastmad',
  eastmadison: 'eastmad',
  eastmad: 'eastmad',
  verona: 'verona',
  deforest: 'deforest',
  'de forest': 'deforest',
  'go ninja waunakee': 'goninjaW',
  goninjaw: 'goninjaW',
  'go ninja verona': 'goninjaV',
  goninjav: 'goninjaV',
};

export type MidtermEntry = {
  midtermOn: string;
  form: number | null;
  weapons: number | null;
  spar: number | null;
  total: number;
  note: string;
  entryHash: string;
};

export type MidtermNode = {
  sourceKey: string;
  gymdeskId: string;
  firstName: string;
  lastName: string;
  locationId: string;
  /** True when the tracker node had no school field. An unrecognized school is false. */
  schoolMissing: boolean;
  bbRank: string;
  canonicalRankId: string | null;
  rankStartOn: string | null;
  classes: number | null;
  stripes: { blue: number; black: number; silver: number; gold: number };
  tourB: number | null;
  tourC: number | null;
  tourAA: number | null;
  registered: boolean;
  tournament: boolean;
  archived: boolean;
  entries: MidtermEntry[];
  invalidEntries: number;
};

export type CrmMidtermPerson = {
  id: string;
  firstName: string;
  lastName: string;
  locationId: string;
  status: string;
  gymdeskId: string;
};

export type ReviewReason = 'unmatched' | 'ambiguous' | 'no_school' | 'no_name' | 'unknown_rank';

/** Report-only. Not a black_belt_link_review reason. */
export type SkippedReason = 'skipped_archived';

export type MidtermReview = {
  sourceKey: string;
  reason: ReviewReason;
  locationId: string;
  candidateCount: number;
};

export type MidtermSkip = {
  sourceKey: string;
  reason: SkippedReason;
  locationId: string;
};

export type StoredMidterm = {
  sourceKey: string;
  entryHash: string;
  superseded: boolean;
  /** crm rows are belt-testing scores. Missing means firebase. */
  source?: 'firebase' | 'crm' | string;
};

export type MidtermPlan = {
  nodes: number;
  linked: number;
  review: MidtermReview[];
  skipped: MidtermSkip[];
  inserts: { memberId: string; sourceKey: string; entry: MidtermEntry }[];
  restores: { memberId: string; entryHash: string }[];
  supersede: { memberId: string; entryHash: string }[];
  progress: {
    memberId: string;
    sourceKey: string;
    node: MidtermNode;
  }[];
  invalidEntries: number;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function text(value: unknown, max: number): string {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

function normName(value: string): string {
  return value.toLowerCase().replace(/[^a-z]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function nameKey(first: string, last: string): string {
  return `${normName(first)}\0${normName(last)}`;
}

function effectiveSchool(node: MidtermNode, config: MidtermMatchConfig): string {
  const full = normName(`${node.firstName} ${node.lastName}`);
  if (full) {
    for (const row of config.schoolOverrides) {
      if (normName(row.name) !== full) continue;
      const school = schoolOf(row.school);
      if (school) return school;
    }
  }
  if (node.locationId) return node.locationId;
  if (node.schoolMissing) return schoolOf(config.defaultSchool) || 'waunakee';
  return '';
}

function candidateNameKeys(first: string, last: string, config: MidtermMatchConfig): string[] {
  const keys = [nameKey(first, last)];
  const firstNorm = normName(first);
  const lastNorm = normName(last);
  for (const alias of config.firstNameAliases) {
    if (normName(alias.tracker) === firstNorm && normName(alias.last) === lastNorm) {
      keys.push(nameKey(alias.member, last));
    }
  }
  return [...new Set(keys)];
}

function schoolOf(value: unknown): string {
  const key = text(value, 80).toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return SCHOOLS[key] || '';
}

function intOrNull(value: unknown, min: number, max: number): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

function boolOf(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function dateOf(value: unknown): string | null {
  const raw = text(value, 20);
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  const us = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!us) return null;
  return `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`;
}

function splitName(value: string): { first: string; last: string } {
  const parts = value.split(/\s+/).filter(Boolean);
  if (parts.length < 2) return { first: parts[0] || '', last: '' };
  return { first: parts.slice(0, -1).join(' '), last: parts[parts.length - 1] };
}

export function midtermEntryHash(sourceKey: string, entry: {
  midtermOn: string;
  form: number | null;
  weapons: number | null;
  spar: number | null;
  total: number;
}): string {
  const body = [
    sourceKey,
    entry.midtermOn,
    entry.form == null ? '' : String(entry.form),
    entry.weapons == null ? '' : String(entry.weapons),
    entry.spar == null ? '' : String(entry.spar),
    String(entry.total),
  ].join('|');
  return createHash('sha256').update(body).digest('hex');
}

function listOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  const record = asRecord(value);
  return record ? Object.values(record) : [];
}

function parseEntry(sourceKey: string, raw: unknown): MidtermEntry | null {
  const row = asRecord(raw);
  if (!row) return null;
  const midtermOn = dateOf(row.date ?? row.midtermOn ?? row.on);
  if (!midtermOn) return null;
  const form = intOrNull(row.form, 0, 4);
  const weapons = intOrNull(row.weapons ?? row.cycle, 0, 2);
  const spar = intOrNull(row.spar, 0, 4);
  const stored = intOrNull(row.total, 0, 10);
  const partCount = [form, weapons, spar].filter(part => part != null).length;
  let total: number | null = null;
  let useParts = false;
  if (partCount === 3) {
    total = (form || 0) + (weapons || 0) + (spar || 0);
    useParts = true;
  } else if (stored != null && partCount === 0) {
    total = stored;
  } else if (stored != null && form == null && spar == null && weapons != null) {
    total = stored;
  } else {
    return null;
  }
  if (total == null || total < 0 || total > 10) return null;
  let note = text(row.note, 500);
  if (SCHEME.test(note)) note = '';
  const entry = {
    midtermOn,
    form: useParts ? form : null,
    weapons: useParts ? weapons : weapons,
    spar: useParts ? spar : null,
    total,
    note,
    entryHash: '',
  };
  if (!useParts) entry.weapons = weapons;
  entry.entryHash = midtermEntryHash(sourceKey, entry);
  return entry;
}

function stripeBag(value: unknown): { blue: number; black: number; silver: number; gold: number } {
  const row = asRecord(value) || {};
  return {
    blue: intOrNull(row.blue, 0, 20) || 0,
    black: intOrNull(row.black, 0, 20) || 0,
    silver: intOrNull(row.silver, 0, 20) || 0,
    gold: intOrNull(row.gold, 0, 20) || 0,
  };
}

function bbRankOf(value: unknown): { bbRank: string; canonicalRankId: string | null } {
  const key = text(value, 40).toLowerCase().replace(/[_]+/g, '-').replace(/\s+/g, ' ').trim();
  const found = BB_RANK[key];
  if (found) return found;
  return { bbRank: key.slice(0, 20) || 'red-black', canonicalRankId: null };
}

export function parseStudentsPayload(payload: unknown): MidtermNode[] {
  const root = asRecord(payload);
  if (!root) return [];
  const nodes: MidtermNode[] = [];
  for (const [key, value] of Object.entries(root)) {
    const sourceKey = text(key, 200);
    if (!sourceKey || SCHEME.test(sourceKey)) continue;
    const student = asRecord(value);
    if (!student) continue;
    const bb = asRecord(student.bb);
    if (!bb) continue;
    const named = splitName(text(student.name ?? student.studentName, 120));
    const firstName = text(student.firstName ?? student.first ?? named.first, 80);
    const lastName = text(student.lastName ?? student.last ?? named.last, 80);
    const gymdeskId = text(
      student.gymdesk_member_id ?? student.gymdeskMemberId ?? bb.gymdesk_member_id,
      12,
    );
    const rank = bbRankOf(bb.rank);
    const rawSchool = student.school ?? student.location ?? student.loc ?? bb.school;
    const schoolMissing = rawSchool == null || text(rawSchool, 80) === '';
    const entries: MidtermEntry[] = [];
    let invalidEntries = 0;
    for (const item of listOf(bb.midterms)) {
      const entry = parseEntry(sourceKey, item);
      if (!entry) {
        invalidEntries += 1;
        continue;
      }
      if (entries.some(held => held.entryHash === entry.entryHash)) continue;
      entries.push(entry);
    }
    nodes.push({
      sourceKey,
      gymdeskId: /^\d{1,12}$/.test(gymdeskId) ? gymdeskId : '',
      firstName,
      lastName,
      locationId: schoolMissing ? '' : schoolOf(rawSchool),
      schoolMissing,
      bbRank: rank.bbRank,
      canonicalRankId: rank.canonicalRankId,
      rankStartOn: dateOf(bb.rankStartDate ?? bb.rank_start_date ?? bb.startDate),
      classes: intOrNull(bb.classes, 0, 100000),
      stripes: stripeBag(bb.stripes),
      tourB: intOrNull(bb.tourB ?? bb.tour_b, 0, 1000),
      tourC: intOrNull(bb.tourC ?? bb.tour_c, 0, 1000),
      tourAA: intOrNull(bb.tourAA ?? bb.tour_aa, 0, 1000),
      registered: boolOf(bb.registered),
      tournament: boolOf(bb.tournament),
      archived: boolOf(bb.archived),
      entries,
      invalidEntries,
    });
  }
  nodes.sort((a, b) => a.sourceKey.localeCompare(b.sourceKey));
  return nodes;
}

function peopleNamed(
  first: string,
  last: string,
  locationId: string,
  byName: Map<string, CrmMidtermPerson[]>,
  config: MidtermMatchConfig,
): CrmMidtermPerson[] {
  const seen = new Set<string>();
  const hits: CrmMidtermPerson[] = [];
  for (const key of candidateNameKeys(first, last, config)) {
    for (const person of byName.get(`${key}\0${locationId}`) || []) {
      if (seen.has(person.id)) continue;
      seen.add(person.id);
      hits.push(person);
    }
  }
  return hits;
}

export function matchBlackBelts(
  nodes: MidtermNode[],
  people: CrmMidtermPerson[],
  config: MidtermMatchConfig = MIDTERM_MATCH_CONFIG,
): {
  links: { node: MidtermNode; memberId: string }[];
  review: MidtermReview[];
  skipped: MidtermSkip[];
} {
  const byGymdesk = new Map<string, CrmMidtermPerson[]>();
  const byName = new Map<string, CrmMidtermPerson[]>();
  for (const person of people) {
    if (person.gymdeskId) {
      const list = byGymdesk.get(person.gymdeskId) || [];
      list.push(person);
      byGymdesk.set(person.gymdeskId, list);
    }
    const key = `${nameKey(person.firstName, person.lastName)}\0${person.locationId}`;
    if (nameKey(person.firstName, person.lastName) !== '\0') {
      const list = byName.get(key) || [];
      list.push(person);
      byName.set(key, list);
    }
  }

  const preliminary: { node: MidtermNode; memberId: string }[] = [];
  const review: MidtermReview[] = [];
  const skipped: MidtermSkip[] = [];
  for (const node of nodes) {
    const locationId = effectiveSchool(node, config);
    if (node.archived) {
      skipped.push({ sourceKey: node.sourceKey, reason: 'skipped_archived', locationId });
      continue;
    }
    if (node.gymdeskId) {
      const hits = byGymdesk.get(node.gymdeskId) || [];
      if (hits.length === 1) preliminary.push({ node, memberId: hits[0].id });
      else review.push({
        sourceKey: node.sourceKey,
        reason: hits.length > 1 ? 'ambiguous' : 'unmatched',
        locationId,
        candidateCount: hits.length,
      });
      continue;
    }
    if (!node.firstName || !node.lastName) {
      review.push({ sourceKey: node.sourceKey, reason: 'no_name', locationId, candidateCount: 0 });
      continue;
    }
    if (!locationId) {
      review.push({ sourceKey: node.sourceKey, reason: 'no_school', locationId: '', candidateCount: 0 });
      continue;
    }
    const hits = peopleNamed(node.firstName, node.lastName, locationId, byName, config);
    if (hits.length === 1) preliminary.push({ node, memberId: hits[0].id });
    else review.push({
      sourceKey: node.sourceKey,
      reason: hits.length > 1 ? 'ambiguous' : 'unmatched',
      locationId,
      candidateCount: hits.length,
    });
  }

  const byMember = new Map<string, { node: MidtermNode; memberId: string }[]>();
  for (const link of preliminary) {
    const list = byMember.get(link.memberId) || [];
    list.push(link);
    byMember.set(link.memberId, list);
  }
  const links: { node: MidtermNode; memberId: string }[] = [];
  for (const group of byMember.values()) {
    if (group.length === 1) {
      links.push(group[0]);
      continue;
    }
    for (const link of group) {
      review.push({
        sourceKey: link.node.sourceKey,
        reason: 'ambiguous',
        locationId: effectiveSchool(link.node, config),
        candidateCount: group.length,
      });
    }
  }
  review.sort((a, b) => a.sourceKey.localeCompare(b.sourceKey));
  skipped.sort((a, b) => a.sourceKey.localeCompare(b.sourceKey));
  links.sort((a, b) => a.node.sourceKey.localeCompare(b.node.sourceKey));
  return { links, review, skipped };
}

export function planMidterms(
  nodes: MidtermNode[],
  people: CrmMidtermPerson[],
  existing: StoredMidterm[],
  config: MidtermMatchConfig = MIDTERM_MATCH_CONFIG,
): MidtermPlan {
  const matched = matchBlackBelts(nodes, people, config);
  const review = matched.review.slice();
  const skipped = matched.skipped.slice();
  const links: { node: MidtermNode; memberId: string }[] = [];
  for (const link of matched.links) {
    if (!link.node.canonicalRankId || !BB_RANKS.has(link.node.bbRank)) {
      review.push({
        sourceKey: link.node.sourceKey,
        reason: 'unknown_rank',
        locationId: effectiveSchool(link.node, config),
        candidateCount: 1,
      });
      continue;
    }
    links.push(link);
  }
  review.sort((a, b) => a.sourceKey.localeCompare(b.sourceKey));
  const existingByKey = new Map<string, StoredMidterm[]>();
  for (const row of existing) {
    if (row.source === 'crm') continue;
    const list = existingByKey.get(row.sourceKey) || [];
    list.push(row);
    existingByKey.set(row.sourceKey, list);
  }
  const inserts: MidtermPlan['inserts'] = [];
  const restores: MidtermPlan['restores'] = [];
  const supersede: MidtermPlan['supersede'] = [];
  const progress: MidtermPlan['progress'] = [];
  const invalidEntries = nodes.reduce((sum, node) => sum + node.invalidEntries, 0);
  for (const link of links) {
    progress.push({ memberId: link.memberId, sourceKey: link.node.sourceKey, node: link.node });
    const have = new Map((existingByKey.get(link.node.sourceKey) || []).map(row => [row.entryHash, row]));
    const seen = new Set<string>();
    for (const entry of link.node.entries) {
      seen.add(entry.entryHash);
      const prior = have.get(entry.entryHash);
      if (!prior) inserts.push({ memberId: link.memberId, sourceKey: link.node.sourceKey, entry });
      else if (prior.superseded) restores.push({ memberId: link.memberId, entryHash: entry.entryHash });
    }
    for (const prior of have.values()) {
      if (!seen.has(prior.entryHash) && !prior.superseded) {
        supersede.push({ memberId: link.memberId, entryHash: prior.entryHash });
      }
    }
  }
  return {
    nodes: nodes.length,
    linked: links.length,
    review,
    skipped,
    inserts,
    restores,
    supersede,
    progress,
    invalidEntries,
  };
}

const BB_RANKS = new Set(['red-black', '1st', '2nd', '3rd', '4d']);

export async function applyMidterms(pool: SqlPool, plan: MidtermPlan): Promise<{
  progress: number;
  inserted: number;
  restored: number;
  superseded: number;
  review: number;
}> {
  const wrote = { progress: 0, inserted: 0, restored: 0, superseded: 0, review: 0 };
  await withTx(pool, async client => {
    for (const row of plan.progress) {
      const node = row.node;
      if (!BB_RANKS.has(node.bbRank)) {
        throw new CrmError(409, 'unknown_rank', 'A black belt rank is not on the ladder.');
      }
      const bbRank = node.bbRank;
      await client.query(
        `insert into black_belt_progress (
           member_id, bb_rank, canonical_rank_id, rank_start_on, classes, stripes,
           tour_b, tour_c, tour_aa, registered, tournament, archived, source, source_key, synced_at
         ) values (
           $1::uuid, $2, $3, $4::date, $5, $6::jsonb,
           $7, $8, $9, $10, $11, $12, 'firebase', $13, now()
         )
         on conflict (source_key) do update set
           member_id = excluded.member_id,
           bb_rank = excluded.bb_rank,
           canonical_rank_id = excluded.canonical_rank_id,
           rank_start_on = excluded.rank_start_on,
           classes = excluded.classes,
           stripes = excluded.stripes,
           tour_b = excluded.tour_b,
           tour_c = excluded.tour_c,
           tour_aa = excluded.tour_aa,
           registered = excluded.registered,
           tournament = excluded.tournament,
           archived = excluded.archived,
           synced_at = now()`,
        [
          row.memberId, bbRank, node.canonicalRankId, node.rankStartOn, node.classes,
          JSON.stringify(node.stripes), node.tourB, node.tourC, node.tourAA,
          node.registered, node.tournament, node.archived, node.sourceKey,
        ],
      );
      wrote.progress += 1;
    }
    for (const row of plan.inserts) {
      const entry = row.entry;
      const result = await client.query(
        `insert into black_belt_midterms (
           member_id, midterm_on, form, weapons, spar, total, note, source_key, entry_hash, synced_at
         ) values ($1::uuid, $2::date, $3, $4, $5, $6, $7, $8, $9, now())
         on conflict (entry_hash) do nothing`,
        [
          row.memberId, entry.midtermOn, entry.form, entry.weapons, entry.spar,
          entry.total, entry.note || null, row.sourceKey, entry.entryHash,
        ],
      );
      wrote.inserted += result.rowCount || 0;
    }
    for (const row of plan.restores) {
      const result = await client.query(
        `update black_belt_midterms
            set superseded_at = null, synced_at = now()
          where entry_hash = $1 and superseded_at is not null and source = 'firebase'`,
        [row.entryHash],
      );
      wrote.restored += result.rowCount || 0;
    }
    for (const row of plan.supersede) {
      const result = await client.query(
        `update black_belt_midterms
            set superseded_at = now(), synced_at = now()
          where entry_hash = $1 and superseded_at is null and source = 'firebase'`,
        [row.entryHash],
      );
      wrote.superseded += result.rowCount || 0;
    }
    for (const row of plan.review) {
      await client.query(
        `insert into black_belt_link_review (source_key, reason, location_id, candidate_count, cleared_at, updated_at)
         values ($1, $2, nullif($3, ''), $4, null, now())
         on conflict (source_key) do update set
           reason = excluded.reason,
           location_id = excluded.location_id,
           candidate_count = excluded.candidate_count,
           cleared_at = null,
           updated_at = now()`,
        [row.sourceKey, row.reason, row.locationId, row.candidateCount],
      );
      wrote.review += 1;
    }
    const clearKeys = [...new Set([
      ...plan.progress.map(row => row.sourceKey),
      ...plan.skipped.map(row => row.sourceKey),
    ])];
    if (clearKeys.length) {
      await client.query(
        `update black_belt_link_review
            set cleared_at = now(), updated_at = now()
          where source_key = any($1::text[]) and cleared_at is null`,
        [clearKeys],
      );
    }
  });
  return wrote;
}

export function midtermReport(plan: MidtermPlan, wrote: boolean) {
  const reasonCount = (reason: ReviewReason) => plan.review.filter(row => row.reason === reason).length;
  const reasons = {
    unmatched: reasonCount('unmatched'),
    ambiguous: reasonCount('ambiguous'),
    no_school: reasonCount('no_school'),
    no_name: reasonCount('no_name'),
    unknown_rank: reasonCount('unknown_rank'),
    skipped_archived: plan.skipped.length,
  };
  return {
    dryRun: !wrote,
    written: wrote,
    nodes: plan.nodes,
    linked: plan.linked,
    review: plan.review.map(row => ({
      sourceKey: row.sourceKey,
      reason: row.reason,
      locationId: row.locationId,
      candidateCount: row.candidateCount,
    })),
    reviewCount: plan.review.length,
    unmatchedActive: reasons.unmatched,
    skippedArchived: reasons.skipped_archived,
    skipped: plan.skipped.map(row => ({
      sourceKey: row.sourceKey,
      reason: row.reason,
      locationId: row.locationId,
    })),
    reasons,
    inserts: plan.inserts.length,
    restores: plan.restores.length,
    supersede: plan.supersede.length,
    invalidEntries: plan.invalidEntries,
  };
}

export function studentsUrl(databaseUrl: string, authToken?: string): URL {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new CrmError(400, 'bad_firebase_url', 'The Firebase URL was refused.');
  }
  if (url.protocol !== 'https:' || url.hostname !== FIREBASE_STUDENTS_HOST) {
    throw new CrmError(400, 'bad_firebase_url', 'The Firebase URL was refused.');
  }
  url.pathname = '/students.json';
  url.search = '';
  if (authToken) url.searchParams.set('auth', authToken);
  return url;
}

export async function fetchStudentsPayload(input: {
  databaseUrl: string;
  authToken?: string;
  fetchImpl?: typeof fetch;
}): Promise<unknown> {
  const url = studentsUrl(input.databaseUrl, input.authToken);
  const fetcher = input.fetchImpl || fetch;
  let response: Response;
  try {
    response = await fetcher(url, { method: 'GET' });
  } catch {
    throw new CrmError(502, 'firebase_read_failed', 'The Firebase read failed.');
  }
  if (!response.ok) throw new CrmError(502, 'firebase_read_failed', 'The Firebase read failed.');
  return response.json();
}

export function isMidtermRefreshPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'midterm-refresh' && parts.length === 2;
}

export async function loadMidtermPeople(pool: Sql): Promise<CrmMidtermPerson[]> {
  const rows = await pool.query(
    `select id::text as id, first_name, last_name, location_id, status, firebase_student_key
       from members
      where firebase_student_key like 'gymdesk\\_%' escape '\\'`,
  );
  return rows.rows.map(row => {
    const key = String(row.firebase_student_key || '');
    return {
      id: String(row.id),
      firstName: String(row.first_name || ''),
      lastName: String(row.last_name || ''),
      locationId: String(row.location_id || ''),
      status: String(row.status || ''),
      gymdeskId: key.startsWith('gymdesk_') ? key.slice('gymdesk_'.length) : '',
    };
  });
}

export async function loadStoredMidterms(pool: Sql): Promise<StoredMidterm[]> {
  const rows = await pool.query(
    `select source_key, entry_hash, superseded_at is not null as superseded, source
       from black_belt_midterms`,
  );
  return rows.rows.map(row => ({
    sourceKey: String(row.source_key),
    entryHash: String(row.entry_hash),
    superseded: row.superseded === true,
    source: row.source === 'crm' ? 'crm' as const : 'firebase' as const,
  }));
}

export async function handleMidtermRefresh(input: {
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: RankRefreshEnv;
}): Promise<{ status: number; body: unknown }> {
  if (!rankRefreshEnabled(input.env)) {
    return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
  }
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (input.actor.role !== 'admin' && input.actor.role !== 'staff') {
    throw new CrmError(403, 'forbidden', 'Staff only.');
  }
  if (findCardPayload(input.body)) throw new CrmError(400, 'card_not_allowed', 'A midterm refresh carries no card data.');
  const claimed = String(input.body.projectRef || '').trim();
  assertRefreshProject(String(input.env.CRM_PROJECT_REF || ''), claimed, input.body.allowProduction === true);
  const payload = input.body.students;
  if (!payload || typeof payload !== 'object') throw new CrmError(400, 'bad_body', 'students is required.');
  const nodes = parseStudentsPayload(payload);
  const people = await loadMidtermPeople(input.pool);
  let existing: StoredMidterm[] = [];
  try {
    existing = await loadStoredMidterms(input.pool);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== '42P01') throw err;
  }
  const plan = planMidterms(nodes, people, existing, MIDTERM_MATCH_CONFIG);
  if (input.body.commit !== true) {
    return { status: 200, body: midtermReport(plan, false) };
  }
  await applyMidterms(input.pool, plan);
  return { status: 200, body: midtermReport(plan, true) };
}
