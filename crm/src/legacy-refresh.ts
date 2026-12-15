/**
 * Legacy tracker refresh. Reads legacy/students from the members Realtime
 * Database (GET only). Matches by GymDesk id, then by a unique name and school.
 * A node with no school is Waunakee, which is the only school the portal runs.
 * Anything else stays on the review list. Dry-run unless commit is requested.
 * Apply upserts legacy_progress and never removes a row.
 */
import { CrmError } from './errors.ts';
import { findCardPayload } from './card-guard.ts';
import { canSeeLocation, type Actor } from './auth.ts';
import {
  LEGACY_COLLARS,
  LEGACY_HOME_SCHOOL,
  LEGACY_LEVELS,
  collarFromStored,
  collarKeyForLevel,
  legacyGroups,
} from './legacy-path.ts';
import { assertRefreshProject, rankRefreshEnabled, type RankRefreshEnv } from './rank-refresh.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';

export const LEGACY_STUDENTS_HOST = 'lvlup-members-app-default-rtdb.firebaseio.com';
const SCHEME = new RegExp(['t', 'e', 'l', ':'].join('') + '|' + ['s', 'm', 's', ':'].join(''), 'i');
const SCHOOLS = new Set(['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV']);

export type LegacyNode = {
  sourceKey: string;
  gymdeskId: string;
  firstName: string;
  lastName: string;
  locationId: string;
  level: number | null;
  collarKey: string | null;
  levelDates: Record<string, string>;
  beltLabel: string;
  joinedOn: string | null;
};

export type LegacyPerson = {
  id: string;
  firstName: string;
  lastName: string;
  locationId: string;
  status: string;
  gymdeskId: string;
};

export type LegacyReviewReason = 'unmatched' | 'ambiguous' | 'no_name';

export type LegacyReview = {
  sourceKey: string;
  reason: LegacyReviewReason;
  locationId: string;
  candidateCount: number;
};

export type LegacyPlan = {
  nodes: number;
  linked: number;
  review: LegacyReview[];
  progress: { memberId: string; node: LegacyNode }[];
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function text(value: unknown, max: number): string {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

function nameKey(first: string, last: string): string {
  const norm = (value: string) => value.toLowerCase().replace(/[^a-z]+/g, ' ').replace(/\s+/g, ' ').trim();
  return `${norm(first)}\0${norm(last)}`;
}

function splitName(value: string): { first: string; last: string } {
  const parts = value.split(/\s+/).filter(Boolean);
  if (parts.length < 2) return { first: parts[0] || '', last: '' };
  return { first: parts.slice(0, -1).join(' '), last: parts[parts.length - 1] };
}

function dateOf(value: unknown): string | null {
  const raw = text(value, 20);
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  const us = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!us) return null;
  return `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`;
}

function schoolOf(value: unknown): string {
  const key = text(value, 40);
  if (SCHOOLS.has(key)) return key;
  const lower = key.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (lower === 'east madison' || lower === 'eastmadison') return 'eastmad';
  if (lower === 'de forest') return 'deforest';
  if (lower === 'go ninja waunakee') return 'goninjaW';
  if (lower === 'go ninja verona') return 'goninjaV';
  if (SCHOOLS.has(lower)) return lower;
  return '';
}

function levelOf(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 9) return null;
  return n;
}

function levelDatesOf(value: unknown): Record<string, string> {
  const row = asRecord(value) || {};
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(row)) {
    if (!/^[1-9]$/.test(key)) continue;
    const date = dateOf(raw);
    if (date) out[key] = date;
  }
  return out;
}

export function parseLegacyStudents(payload: unknown): LegacyNode[] {
  const root = asRecord(payload);
  if (!root) return [];
  const nodes: LegacyNode[] = [];
  for (const [key, value] of Object.entries(root)) {
    const sourceKey = text(key, 200);
    if (!sourceKey || SCHEME.test(sourceKey)) continue;
    const row = asRecord(value);
    if (!row) continue;
    const named = splitName(text(row.name ?? row.studentName, 120));
    const firstName = text(row.firstName ?? row.first ?? named.first, 80);
    const lastName = text(row.lastName ?? row.last ?? named.last, 80);
    const gymdeskRaw = text(row.gymdesk_member_id ?? row.gymdeskMemberId ?? row.memberId, 12);
    const storedCollar = collarFromStored(Number.isInteger(Number(row.collarLevel)) ? Number(row.collarLevel) : null);
    const level = levelOf(row.level);
    const dates = levelDatesOf(row.levelDates);
    const finishedNinth = Boolean(dates['9']);
    const collarKey = storedCollar || (level != null ? collarKeyForLevel(level, finishedNinth) : null);
    const explicitSchool = schoolOf(row.school ?? row.location ?? row.loc);
    let belt = text(row.belt, 40);
    if (SCHEME.test(belt)) belt = '';
    nodes.push({
      sourceKey,
      gymdeskId: /^\d{1,12}$/.test(gymdeskRaw) ? gymdeskRaw : '',
      firstName,
      lastName,
      locationId: explicitSchool || LEGACY_HOME_SCHOOL,
      level,
      collarKey,
      levelDates: dates,
      beltLabel: belt,
      joinedOn: dateOf(row.joinDate ?? row.joinedOn),
    });
  }
  nodes.sort((a, b) => a.sourceKey.localeCompare(b.sourceKey));
  return nodes;
}

export function matchLegacy(nodes: LegacyNode[], people: LegacyPerson[]): {
  links: { node: LegacyNode; memberId: string }[];
  review: LegacyReview[];
} {
  const byGymdesk = new Map<string, LegacyPerson[]>();
  const byName = new Map<string, LegacyPerson[]>();
  for (const person of people) {
    if (person.gymdeskId) {
      const list = byGymdesk.get(person.gymdeskId) || [];
      list.push(person);
      byGymdesk.set(person.gymdeskId, list);
    }
    const key = nameKey(person.firstName, person.lastName);
    if (key !== '\0') {
      const bucket = `${key}\0${person.locationId}`;
      const list = byName.get(bucket) || [];
      list.push(person);
      byName.set(bucket, list);
    }
  }
  const preliminary: { node: LegacyNode; memberId: string }[] = [];
  const review: LegacyReview[] = [];
  for (const node of nodes) {
    if (node.gymdeskId) {
      const hits = byGymdesk.get(node.gymdeskId) || [];
      if (hits.length === 1) preliminary.push({ node, memberId: hits[0].id });
      else review.push({
        sourceKey: node.sourceKey,
        reason: hits.length > 1 ? 'ambiguous' : 'unmatched',
        locationId: node.locationId,
        candidateCount: hits.length,
      });
      continue;
    }
    if (!node.firstName || !node.lastName) {
      review.push({ sourceKey: node.sourceKey, reason: 'no_name', locationId: node.locationId, candidateCount: 0 });
      continue;
    }
    const hits = byName.get(`${nameKey(node.firstName, node.lastName)}\0${node.locationId}`) || [];
    if (hits.length === 1) preliminary.push({ node, memberId: hits[0].id });
    else review.push({
      sourceKey: node.sourceKey,
      reason: hits.length > 1 ? 'ambiguous' : 'unmatched',
      locationId: node.locationId,
      candidateCount: hits.length,
    });
  }
  const byMember = new Map<string, { node: LegacyNode; memberId: string }[]>();
  for (const link of preliminary) {
    const list = byMember.get(link.memberId) || [];
    list.push(link);
    byMember.set(link.memberId, list);
  }
  const links: { node: LegacyNode; memberId: string }[] = [];
  for (const group of byMember.values()) {
    if (group.length === 1) links.push(group[0]);
    else {
      for (const link of group) {
        review.push({
          sourceKey: link.node.sourceKey,
          reason: 'ambiguous',
          locationId: link.node.locationId,
          candidateCount: group.length,
        });
      }
    }
  }
  review.sort((a, b) => a.sourceKey.localeCompare(b.sourceKey));
  links.sort((a, b) => a.node.sourceKey.localeCompare(b.node.sourceKey));
  return { links, review };
}

export function planLegacy(nodes: LegacyNode[], people: LegacyPerson[]): LegacyPlan {
  const { links, review } = matchLegacy(nodes, people);
  return {
    nodes: nodes.length,
    linked: links.length,
    review,
    progress: links.map(link => ({ memberId: link.memberId, node: link.node })),
  };
}

export async function applyLegacy(pool: SqlPool, plan: LegacyPlan): Promise<{ progress: number; review: number }> {
  const wrote = { progress: 0, review: 0 };
  await withTx(pool, async client => {
    for (const row of plan.progress) {
      const node = row.node;
      await client.query(
        `insert into legacy_progress (
           source_key, member_id, level, collar_key, level_dates, belt_label, joined_on, source, synced_at
         ) values ($1, $2::uuid, $3, $4, $5::jsonb, nullif($6, ''), $7::date, 'firebase', now())
         on conflict (source_key) do update set
           member_id = excluded.member_id,
           level = excluded.level,
           collar_key = excluded.collar_key,
           level_dates = excluded.level_dates,
           belt_label = excluded.belt_label,
           joined_on = excluded.joined_on,
           synced_at = now()`,
        [
          node.sourceKey, row.memberId, node.level, node.collarKey,
          JSON.stringify(node.levelDates), node.beltLabel, node.joinedOn,
        ],
      );
      wrote.progress += 1;
    }
    for (const row of plan.review) {
      await client.query(
        `insert into legacy_link_review (source_key, reason, location_id, candidate_count, cleared_at, updated_at)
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
    const linked = plan.progress.map(row => row.node.sourceKey);
    if (linked.length) {
      await client.query(
        `update legacy_link_review
            set cleared_at = now(), updated_at = now()
          where source_key = any($1::text[]) and cleared_at is null`,
        [linked],
      );
    }
  });
  return wrote;
}

export function legacyReport(plan: LegacyPlan, wrote: boolean) {
  return {
    dryRun: !wrote,
    written: wrote,
    nodes: plan.nodes,
    linked: plan.linked,
    reviewCount: plan.review.length,
    review: plan.review.map(row => ({
      sourceKey: row.sourceKey,
      reason: row.reason,
      locationId: row.locationId,
      candidateCount: row.candidateCount,
    })),
    progress: plan.progress.length,
  };
}

export function legacyStudentsUrl(databaseUrl: string, authToken?: string): URL {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new CrmError(400, 'bad_firebase_url', 'The Firebase URL was refused.');
  }
  if (url.protocol !== 'https:' || url.hostname !== LEGACY_STUDENTS_HOST) {
    throw new CrmError(400, 'bad_firebase_url', 'The Firebase URL was refused.');
  }
  url.pathname = '/legacy/students.json';
  url.search = '';
  if (authToken) url.searchParams.set('auth', authToken);
  return url;
}

export async function fetchLegacyStudents(input: {
  databaseUrl: string;
  authToken?: string;
  fetchImpl?: typeof fetch;
}): Promise<unknown> {
  const url = legacyStudentsUrl(input.databaseUrl, input.authToken);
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

export function isLegacyRefreshPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'legacy-refresh' && parts.length === 2;
}

export function isLegacyRosterPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'legacy' && parts[2] === 'roster' && parts.length === 3;
}

export async function loadLegacyPeople(pool: Sql): Promise<LegacyPerson[]> {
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

export async function handleLegacyRefresh(input: {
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
  if (findCardPayload(input.body)) throw new CrmError(400, 'card_not_allowed', 'A Legacy refresh carries no card data.');
  const claimed = String(input.body.projectRef || '').trim();
  assertRefreshProject(String(input.env.CRM_PROJECT_REF || ''), claimed, input.body.allowProduction === true);
  if (!input.body.students || typeof input.body.students !== 'object') {
    throw new CrmError(400, 'bad_body', 'students is required.');
  }
  const nodes = parseLegacyStudents(input.body.students);
  const people = await loadLegacyPeople(input.pool);
  const plan = planLegacy(nodes, people);
  if (input.body.commit !== true) return { status: 200, body: legacyReport(plan, false) };
  await applyLegacy(input.pool, plan);
  return { status: 200, body: legacyReport(plan, true) };
}

type RosterStudent = {
  id: string;
  name: string;
  school: string;
  status: string;
  level: number | null;
  collarKey: string | null;
};

export function presentLegacyRoster(rows: RosterStudent[], school: string) {
  const scoped = school === 'all' ? rows : rows.filter(row => row.school === school);
  const grouped = legacyGroups(scoped);
  const students = (list: RosterStudent[]) => list
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    .map(row => ({ id: row.id, name: row.name, school: row.school, status: row.status }));
  return {
    school,
    levels: grouped.levels.map(group => ({
      level: group.level,
      job: group.job,
      count: group.rows.length,
      students: students(group.rows),
    })),
    collars: grouped.collars.map(group => ({
      key: group.key,
      name: group.name,
      count: group.rows.length,
      students: students(group.rows),
    })),
    collarsInCurriculumOrder: LEGACY_COLLARS.map(row => row.name),
    levelsInCurriculumOrder: LEGACY_LEVELS.map(row => row.level),
  };
}

export async function handleLegacyRoster(input: {
  actor: Actor | null;
  school: string;
  pool: Sql;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (input.actor.role !== 'admin' && input.actor.role !== 'staff') {
    throw new CrmError(403, 'forbidden', 'Staff only.');
  }
  const school = input.school || 'all';
  if (school !== 'all' && !SCHOOLS.has(school)) throw new CrmError(400, 'bad_school', 'Unknown school.');
  if (input.actor.role !== 'admin' && school !== 'all' && !canSeeLocation(input.actor, school)) {
    throw new CrmError(404, 'not_found', 'Not found.');
  }
  let rows: RosterStudent[] = [];
  try {
    const found = await input.pool.query(
      `select p.member_id::text as id, p.level, p.collar_key,
              m.first_name, m.last_name, m.location_id, m.status
         from legacy_progress p
         join members m on m.id = p.member_id`,
    );
    rows = found.rows.map(row => ({
      id: String(row.id),
      name: `${row.first_name || ''} ${row.last_name || ''}`.trim(),
      school: String(row.location_id || ''),
      status: String(row.status || ''),
      level: row.level == null ? null : Number(row.level),
      collarKey: row.collar_key == null ? null : String(row.collar_key),
    }));
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== '42P01') throw err;
  }
  if (input.actor.role !== 'admin') {
    rows = rows.filter(row => canSeeLocation(input.actor as Actor, row.school));
  }
  return { status: 200, body: presentLegacyRoster(rows, school) };
}
