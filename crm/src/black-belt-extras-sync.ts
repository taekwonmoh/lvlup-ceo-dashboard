/**
 * Idempotent Firebase Black Belt extras sync.
 *
 * Reads a local snapshot or the public bb-board JSON. Dry-run by default.
 * Writes only when the caller asks to apply. Does not write Firebase.
 * The report is counts only: no parent emails, phones, or ATA numbers.
 */
import { createHash } from 'node:crypto';
import { CrmError } from './errors.ts';
import { parseStudentsPayload, matchBlackBelts, type CrmMidtermPerson } from './midterm-refresh.ts';
import { MIDTERM_MATCH_CONFIG } from './midterm-match-config.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const BB_BOARD = 'https://lvlupma.com/api/bb-board';

export type ExtraTournament = {
  firebaseKey: string;
  eventDate: string;
  name: string;
  division: string | null;
  isChampion: boolean;
  isInSchool: boolean;
  notes: string | null;
};

export type ExtraMidterm = {
  midtermOn: string;
  form: number | null;
  weapons: number | null;
  spar: number | null;
  total: number;
  note: string;
  entryHash: string;
};

export type ExtraNode = {
  sourceKey: string;
  gymdeskId: string;
  firstName: string;
  lastName: string;
  locationId: string;
  schoolMissing: boolean;
  archived: boolean;
  classesDone: number | null;
  registered: boolean;
  approved: boolean;
  tag: string | null;
  testDate: string | null;
  stripes: Record<string, unknown>;
  tournaments: ExtraTournament[];
  midterms: ExtraMidterm[];
};

export type ExtraPlan = {
  nodes: number;
  linked: number;
  reviewCount: number;
  progress: number;
  tournamentInserts: number;
  tournamentUpdates: number;
  midtermInserts: number;
  unmatched: number;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function text(value: unknown, max: number): string {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

function dateOf(value: unknown): string | null {
  const raw = text(value, 20);
  if (DATE.test(raw.slice(0, 10))) return raw.slice(0, 10);
  const us = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!us) return null;
  return `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`;
}

function boolOf(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function intOrNull(value: unknown, min: number, max: number): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

function listOf(value: unknown): Array<{ key: string; value: unknown }> {
  if (Array.isArray(value)) return value.map((item, index) => ({ key: String(index), value: item }));
  const record = asRecord(value);
  return record ? Object.entries(record).map(([key, item]) => ({ key, value: item })) : [];
}

function splitName(value: string): { first: string; last: string } {
  const parts = value.split(/\s+/).filter(Boolean);
  if (parts.length < 2) return { first: parts[0] || '', last: '' };
  return { first: parts.slice(0, -1).join(' '), last: parts[parts.length - 1] };
}

function tournamentOf(sourceKey: string, key: string, raw: unknown): ExtraTournament | null {
  const row = asRecord(raw);
  if (!row) return null;
  const eventDate = dateOf(row.date ?? row.eventDate ?? row.event_date);
  const name = text(row.name, 160);
  if (!eventDate || !name) return null;
  const req = text(row.req, 20).toLowerCase();
  const division = text(row.division, 40) || (req === 'tourb' || req === 'tourc' || req === 'touraa' ? 'champion' : null);
  const isChampion = boolOf(row.isChampion ?? row.champion) || String(division || '').toLowerCase() === 'champion';
  const isInSchool = boolOf(row.isInSchool ?? row.inSchool ?? row.in_school)
    || req === 'in_school' || req === 'tourc'
    || /\blvlup\b/i.test(name)
    || /in[-\s]?school/i.test(name);
  const firebaseKey = text(row.firebaseKey ?? row.id ?? key, 200) || `${sourceKey}:${eventDate}:${name}`;
  return {
    firebaseKey,
    eventDate,
    name,
    division,
    isChampion,
    isInSchool,
    notes: text(row.notes ?? row.note ?? row.city, 500) || null,
  };
}

function midtermOf(sourceKey: string, raw: unknown): ExtraMidterm | null {
  const row = asRecord(raw);
  if (!row) return null;
  const midtermOn = dateOf(row.date ?? row.midtermOn ?? row.testDate);
  if (!midtermOn) return null;
  const form = intOrNull(row.form ?? row.formScore, 0, 4);
  const weapons = intOrNull(row.weapons ?? row.weaponsScore ?? row.cycle, 0, 2);
  const spar = intOrNull(row.spar ?? row.sparringScore, 0, 4);
  const stored = intOrNull(row.total ?? row.totalScore, 0, 10);
  const parts = [form, weapons, spar].filter(part => part != null).length;
  let total: number | null = null;
  if (parts === 3) total = (form || 0) + (weapons || 0) + (spar || 0);
  else if (stored != null) total = stored;
  if (total == null) return null;
  const entry = { midtermOn, form, weapons, spar, total, note: text(row.note ?? row.notes, 500), entryHash: '' };
  entry.entryHash = createHash('sha256').update([
    sourceKey, entry.midtermOn,
    entry.form == null ? '' : String(entry.form),
    entry.weapons == null ? '' : String(entry.weapons),
    entry.spar == null ? '' : String(entry.spar),
    String(entry.total),
  ].join('|')).digest('hex');
  return entry;
}

function nodeFromStudent(sourceKey: string, student: Record<string, unknown>): ExtraNode | null {
  const bb = asRecord(student.bb) || student;
  if (!asRecord(student.bb) && !student.rank && !bb.rank) return null;
  const named = splitName(text(student.name ?? student.studentName, 120));
  const firstName = text(student.firstName ?? student.first ?? named.first, 80);
  const lastName = text(student.lastName ?? student.last ?? named.last, 80);
  const gymdeskId = text(student.gymdesk_member_id ?? student.gymdeskMemberId ?? bb.gymdesk_member_id, 12);
  const rawSchool = student.school ?? student.location ?? student.loc ?? bb.school;
  const classesDone = intOrNull(bb.classesDone ?? bb.classes_done ?? bb.classes, 0, 100000);
  const tournaments: ExtraTournament[] = [];
  for (const item of listOf(bb.tournaments)) {
    const parsed = tournamentOf(sourceKey, item.key, item.value);
    if (parsed) tournaments.push(parsed);
  }
  const info = asRecord(bb.tournamentInfo);
  if (info) {
    const parsed = tournamentOf(sourceKey, 'tournamentInfo', info);
    if (parsed && !tournaments.some(row => row.eventDate === parsed.eventDate && row.name === parsed.name)) {
      tournaments.push(parsed);
    }
  }
  const midterms: ExtraMidterm[] = [];
  for (const item of listOf(bb.midterms)) {
    const parsed = midtermOf(sourceKey, item.value);
    if (parsed && !midterms.some(row => row.entryHash === parsed.entryHash)) midterms.push(parsed);
  }
  const stripes = asRecord(bb.stripes) || {};
  return {
    sourceKey,
    gymdeskId: /^\d{1,12}$/.test(gymdeskId) ? gymdeskId : '',
    firstName,
    lastName,
    locationId: '',
    schoolMissing: rawSchool == null || text(rawSchool, 80) === '',
    archived: boolOf(bb.archived),
    classesDone,
    registered: boolOf(bb.registered),
    approved: boolOf(bb.approved),
    tag: text(bb.tag, 80) || null,
    testDate: dateOf(bb.testDate ?? bb.test_date),
    stripes,
    tournaments,
    midterms,
  };
}

export function parseBlackBeltExtras(payload: unknown): ExtraNode[] {
  const root = asRecord(payload);
  if (!root) return [];
  const nodes: ExtraNode[] = [];
  if (Array.isArray(root.students)) {
    for (const item of root.students) {
      const student = asRecord(item);
      if (!student) continue;
      const sourceKey = text(student.key ?? student.sourceKey, 200);
      if (!sourceKey) continue;
      const node = nodeFromStudent(sourceKey, student);
      if (node) nodes.push(node);
    }
  } else {
    const bag = asRecord(root.students) || root;
    for (const [key, value] of Object.entries(bag)) {
      const student = asRecord(value);
      if (!student) continue;
      const node = nodeFromStudent(text(key, 200), student);
      if (node) nodes.push(node);
    }
  }
  nodes.sort((a, b) => a.sourceKey.localeCompare(b.sourceKey));
  return nodes;
}

export async function fetchBbBoard(fetchImpl: typeof fetch = fetch): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(BB_BOARD, { method: 'GET' });
  } catch {
    throw new CrmError(502, 'bb_board_read_failed', 'The Black Belt board read failed.');
  }
  if (!response.ok) throw new CrmError(502, 'bb_board_read_failed', 'The Black Belt board read failed.');
  return response.json();
}

export async function loadExtraPeople(pool: Sql): Promise<Array<CrmMidtermPerson & { firebaseKey: string }>> {
  const rows = await pool.query(
    `select id::text as id, first_name, last_name, location_id, status, firebase_student_key
       from members`,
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
      firebaseKey: key,
    };
  });
}

export async function planBlackBeltExtras(
  pool: Sql,
  nodes: ExtraNode[],
): Promise<{ plan: ExtraPlan; links: Array<{ node: ExtraNode; memberId: string }> }> {
  const people = await loadExtraPeople(pool);
  const byKey = new Map(people.filter(row => row.firebaseKey).map(row => [row.firebaseKey, row.id]));
  const progressKeys = await pool.query(
    `select source_key, member_id::text as member_id from black_belt_progress`,
  ).catch((err: unknown) => {
    const code = (err as { code?: string }).code;
    if (code === '42P01') return { rows: [] as Record<string, unknown>[], rowCount: 0 };
    throw err;
  });
  for (const row of progressKeys.rows) byKey.set(String(row.source_key), String(row.member_id));

  const parsed = parseStudentsPayload(
    Object.fromEntries(nodes.map(node => [node.sourceKey, {
      firstName: node.firstName,
      lastName: node.lastName,
      gymdesk_member_id: node.gymdeskId,
      bb: { rank: '1st', archived: node.archived },
    }])),
  );
  const matched = matchBlackBelts(parsed, people, MIDTERM_MATCH_CONFIG);
  const bySource = new Map(matched.links.map(link => [link.node.sourceKey, link.memberId]));

  const links: Array<{ node: ExtraNode; memberId: string }> = [];
  let reviewCount = matched.review.length;
  for (const node of nodes) {
    if (node.archived) continue;
    const memberId = byKey.get(node.sourceKey) || bySource.get(node.sourceKey) || '';
    if (!memberId) {
      reviewCount += byKey.has(node.sourceKey) || bySource.has(node.sourceKey) ? 0 : 1;
      continue;
    }
    links.push({ node, memberId });
  }

  let tournamentInserts = 0;
  let tournamentUpdates = 0;
  let midtermInserts = 0;
  for (const link of links) {
    for (const tour of link.node.tournaments) {
      const have = await pool.query(
        `select id from black_belt_tournaments where member_id = $1::uuid and firebase_key = $2`,
        [link.memberId, tour.firebaseKey],
      ).catch(() => ({ rows: [], rowCount: 0 }));
      if (have.rowCount) tournamentUpdates += 1;
      else tournamentInserts += 1;
    }
    for (const mid of link.node.midterms) {
      const have = await pool.query(
        `select id from black_belt_midterms where entry_hash = $1`,
        [mid.entryHash],
      ).catch(() => ({ rows: [], rowCount: 0 }));
      if (!have.rowCount) midtermInserts += 1;
    }
  }

  return {
    links,
    plan: {
      nodes: nodes.length,
      linked: links.length,
      reviewCount,
      progress: links.length,
      tournamentInserts,
      tournamentUpdates,
      midtermInserts,
      unmatched: Math.max(0, nodes.filter(node => !node.archived).length - links.length),
    },
  };
}

export function extrasReport(plan: ExtraPlan, wrote: boolean) {
  return {
    dryRun: !wrote,
    written: wrote,
    nodes: plan.nodes,
    linked: plan.linked,
    unmatchedLinkReview: plan.unmatched,
    reviewCount: plan.reviewCount,
    progress: plan.progress,
    tournamentInserts: plan.tournamentInserts,
    tournamentUpdates: plan.tournamentUpdates,
    midtermInserts: plan.midtermInserts,
  };
}

export async function applyBlackBeltExtras(
  pool: SqlPool,
  links: Array<{ node: ExtraNode; memberId: string }>,
): Promise<void> {
  await withTx(pool, async client => {
    for (const link of links) {
      const node = link.node;
      await client.query(
        `insert into black_belt_progress (
           source_key, member_id, bb_rank, canonical_rank_id, classes, classes_done,
           stripes, registered, approved, tag, test_date, source, synced_at
         ) values (
           $1, $2::uuid, 'red-black', 'songahm.red_black', $3, coalesce($3, 0),
           $4::jsonb, $5, $6, $7, $8::date, 'firebase', now()
         )
         on conflict (member_id) do update set
           classes_done = coalesce(excluded.classes, black_belt_progress.classes_done),
           classes = coalesce(excluded.classes, black_belt_progress.classes),
           registered = excluded.registered,
           approved = excluded.approved,
           tag = excluded.tag,
           test_date = excluded.test_date,
           stripes = case when excluded.stripes = '{}'::jsonb then black_belt_progress.stripes else excluded.stripes end,
           synced_at = now()`,
        [
          node.sourceKey,
          link.memberId,
          node.classesDone,
          JSON.stringify(node.stripes || {}),
          node.registered,
          node.approved,
          node.tag,
          node.testDate,
        ],
      );
      for (const tour of node.tournaments) {
        await client.query(
          `insert into black_belt_tournaments (
             member_id, event_date, name, division, is_champion, is_in_school,
             notes, source, firebase_key, created_by
           ) values ($1::uuid, $2::date, $3, $4, $5, $6, $7, 'firebase', $8, 'firebase-sync')
           on conflict (member_id, firebase_key) where firebase_key is not null
           do update set
             event_date = excluded.event_date,
             name = excluded.name,
             division = excluded.division,
             is_champion = excluded.is_champion,
             is_in_school = excluded.is_in_school,
             notes = excluded.notes,
             superseded_at = null,
             updated_at = now()`,
          [
            link.memberId, tour.eventDate, tour.name, tour.division,
            tour.isChampion, tour.isInSchool, tour.notes, tour.firebaseKey,
          ],
        );
      }
      for (const mid of node.midterms) {
        await client.query(
          `insert into black_belt_midterms (
             member_id, midterm_on, form, weapons, spar, total, note,
             source_key, entry_hash, source, synced_at
           ) values ($1::uuid, $2::date, $3, $4, $5, $6, $7, $8, $9, 'firebase', now())
           on conflict (entry_hash) do nothing`,
          [
            link.memberId, mid.midtermOn, mid.form, mid.weapons, mid.spar, mid.total,
            mid.note || null, node.sourceKey, mid.entryHash,
          ],
        );
      }
    }
  });
}
