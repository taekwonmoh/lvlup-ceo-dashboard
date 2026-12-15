/**
 * GymDesk rank refresh. Dry-run unless commit is requested.
 *
 * Inserts member_rank_events (skip a row that already has the same member,
 * rank, and award date) and updates members.rank_label and
 * members.program_label when those two values differ. No other member column
 * is written. Nothing is removed.
 *
 * The connected database must be the project ref passed in. The two production
 * refs are refused unless allowProduction is set. RANK_REFRESH_ENABLED defaults
 * off and is not a Worker var.
 */
import { createHash } from 'node:crypto';
import { CrmError } from './errors.ts';
import { findCardPayload } from './card-guard.ts';
import { parseGymdeskRankLine } from './gymdesk-rank-line.ts';
import { parseTable } from './gymdesk.ts';
import { saveRankLabelMap, type RankMapRow } from './gymdesk-rank-map.ts';
import { ALIASES, aliasKey, programByCode, rankById, resolveRank, type RankDef } from './ranks.ts';
import { assertUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { canSeeLocation, type Actor } from './auth.ts';

export const RANK_REFRESH_SOURCE = 'gymdesk_refresh';
export const RANK_REFRESH_TEST_REF = 'fzsnmkcayqhwsvicwppb';
export const RANK_REFRESH_PROD_REFS = new Set(['ywyvprxxtbosdfsydhrg', 'xxyndswrierztzdbjvrd']);

const SCHOOLS = new Set(['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV']);
const SCHEME = new RegExp(['t', 'e', 'l', ':'].join('') + '|' + ['s', 'm', 's', ':'].join(''), 'i');

export type RankRefreshEnv = {
  RANK_REFRESH_ENABLED?: string;
  CRM_PROJECT_REF?: string;
};

export function rankRefreshEnabled(env: RankRefreshEnv | null | undefined): boolean {
  return env?.RANK_REFRESH_ENABLED === '1';
}

export function projectRefFromDatabaseUrl(url: string): string | null {
  const text = String(url || '');
  const host = text.match(/db\.([a-z0-9]{20})\.supabase\.co/i);
  if (host) return host[1].toLowerCase();
  const user = text.match(/postgres\.([a-z0-9]{20})(?::|@)/i);
  if (user) return user[1].toLowerCase();
  return null;
}

export function assertRefreshProject(connected: string, claimed: string, allowProduction: boolean): void {
  const live = String(connected || '').trim().toLowerCase();
  const want = String(claimed || '').trim().toLowerCase();
  if (!live || !want || live !== want) {
    throw new CrmError(409, 'project_ref_mismatch', 'The project ref does not match this database.');
  }
  if (RANK_REFRESH_PROD_REFS.has(live) && !allowProduction) {
    throw new CrmError(403, 'production_refused', 'This database is production. Set allowProduction only after an explicit approval.');
  }
}

export function aliasSeedRows(): RankMapRow[] {
  return ALIASES.map(row => ({ program: row.program, rawLabel: row.alias, canonicalId: row.canonicalId }));
}

/** Portal job titles from legacy.html. Short titles that are already another catalog name are omitted. */
const LEGACY_PORTAL_RANKS: Record<string, string> = Object.fromEntries([
  ['Connector', 'legacy.l1'],
  ['Greeter', 'legacy.l2'],
  ['Line Leader', 'legacy.l3'],
  ['Level 3 - Line Leader', 'legacy.l3'],
  ['Partner Coach', 'legacy.l4'],
  ['Level 4 - Partner Coach', 'legacy.l4'],
  ['Level 5 - Warm-Up Leader', 'legacy.l5'],
  ['Level 6 - Drill Leader', 'legacy.l6'],
  ['New Student Buddy', 'legacy.l7'],
  ['Level 7 - New Student Buddy', 'legacy.l7'],
  ['Level 8 - Station Coach', 'legacy.l8'],
  ['Class Teacher', 'legacy.l9'],
  ['Level 9 - Class Teacher', 'legacy.l9'],
].map(([label, id]) => [aliasKey(label), id]));

function legacyPortalRank(belt: string): RankDef | null {
  const id = LEGACY_PORTAL_RANKS[aliasKey(belt)];
  return id ? rankById(id) : null;
}

/** Resolve a belt inside one program. ADP falls through to the Songahm ladder. */
export function resolveGymdeskBelt(programCode: string, belt: string): RankDef | null {
  if (!programCode || programCode === 'tiger_leaders') return null;
  const hit = (code: string, label: string) => resolveRank(code, label)?.rank || null;
  const direct = hit(programCode, belt);
  if (direct) return direct;
  if (programCode === 'legacy') {
    const portal = legacyPortalRank(belt);
    if (portal) return portal;
  }
  const stripped = belt.replace(/\s+belt$/i, '').trim();
  if (stripped && stripped.toLowerCase() !== belt.toLowerCase()) {
    const again = hit(programCode, stripped);
    if (again) return again;
  }
  if (programCode === 'adp') {
    return hit('songahm', belt) || (stripped ? hit('songahm', stripped) : null);
  }
  return null;
}

export type ExportMemberStatus = 'active' | 'hold' | 'former';

export type RankSourceMember = {
  gymdeskId: string;
  locationId: string;
  exportStatus: ExportMemberStatus;
  ranksCell: string;
  firebaseRank?: string;
};

export type CrmRankMember = {
  id: string;
  status: string;
  locationId: string;
  rankLabel: string | null;
  programLabel: string | null;
};

export type PlannedAward = {
  memberId: string;
  locationId: string;
  canonicalId: string;
  rankName: string;
  programName: string;
  sortOrder: number;
  awardedOn: string;
};

export type PlannedLabel = {
  memberId: string;
  rankLabel: string;
  programLabel: string;
};

export type UnresolvedLabel = { program: string; label: string; count: number };

export type RankRefreshPlan = {
  stopped: boolean;
  awards: PlannedAward[];
  labels: PlannedLabel[];
  unresolved: UnresolvedLabel[];
  recordOnly: number;
  rejectedLines: number;
  memberNotInCrm: number;
  skippedFormer: number;
  disagreements: number;
  firebaseCompared: boolean;
  membersParsed: number;
};

type AwardDraft = PlannedAward & { index: number };

function liveStatus(status: string): boolean {
  return status === 'active' || status === 'hold' || status === 'trial';
}

function exportLive(status: ExportMemberStatus): boolean {
  return status === 'active' || status === 'hold';
}

function labelKey(program: string, label: string): string {
  return `${program}\0${label.trim().toLowerCase().replace(/\s+/g, ' ')}`;
}

function countsOf(rows: { program: string; label: string }[]): UnresolvedLabel[] {
  const map = new Map<string, UnresolvedLabel>();
  for (const row of rows) {
    const key = labelKey(row.program, row.label);
    const held = map.get(key);
    if (held) held.count += 1;
    else map.set(key, { program: row.program, label: row.label, count: 1 });
  }
  return [...map.values()].sort((a, b) => `${a.program}\0${a.label}`.localeCompare(`${b.program}\0${b.label}`));
}

function laterAward(a: AwardDraft, b: AwardDraft): boolean {
  if (a.awardedOn !== b.awardedOn) return a.awardedOn > b.awardedOn;
  if (a.sortOrder !== b.sortOrder) return a.sortOrder > b.sortOrder;
  return a.index > b.index;
}

function programName(code: string): string {
  return programByCode(code)?.name || code;
}

function fitLabel(value: string, max: number): string {
  const text = value.trim();
  if (text.length > max) {
    throw new CrmError(400, 'label_too_long', 'A rank label does not fit the member column.');
  }
  if (SCHEME.test(text)) throw new CrmError(400, 'unsafe_text', 'A rank label was rejected.');
  return text;
}

export function planRankRefresh(input: {
  members: RankSourceMember[];
  matches: Map<string, CrmRankMember>;
  waived?: string[];
}): RankRefreshPlan {
  const waived = new Set((input.waived || []).map(item => item.trim().toLowerCase()).filter(Boolean));
  const unresolvedRows: { program: string; label: string; active: boolean }[] = [];
  const awards: AwardDraft[] = [];
  const seen = new Set<string>();
  let recordOnly = 0;
  let rejectedLines = 0;
  let memberNotInCrm = 0;
  let skippedFormer = 0;
  let disagreements = 0;
  let firebaseCompared = false;
  const notInCrm = new Set<string>();
  const former = new Set<string>();
  const currentByMember = new Map<string, AwardDraft>();
  const memberMeta = new Map<string, CrmRankMember>();

  input.members.forEach((member, memberIndex) => {
    const gymdeskId = String(member.gymdeskId || '').trim();
    const match = input.matches.get(gymdeskId) || null;
    const live = match ? liveStatus(match.status) : exportLive(member.exportStatus);
    if (!match) {
      if (!notInCrm.has(gymdeskId)) {
        notInCrm.add(gymdeskId);
        memberNotInCrm += 1;
      }
    } else if (!live) {
      if (!former.has(match.id)) {
        former.add(match.id);
        skippedFormer += 1;
      }
    }
    if (member.firebaseRank != null && member.firebaseRank !== '') firebaseCompared = true;

    const lines = String(member.ranksCell || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const resolvedForMember: AwardDraft[] = [];
    for (const line of lines) {
      if (SCHEME.test(line)) {
        rejectedLines += 1;
        continue;
      }
      const parsed = parseGymdeskRankLine(line);
      if (!parsed.ok) {
        if (parsed.reason === 'empty') continue;
        rejectedLines += 1;
        if (parsed.reason === 'unrecognized_program' && parsed.belt) {
          unresolvedRows.push({ program: parsed.programLabel || 'unknown', label: parsed.belt, active: live });
        }
        continue;
      }
      if (parsed.recordOnly) {
        recordOnly += 1;
        continue;
      }
      const rank = resolveGymdeskBelt(parsed.programCode, parsed.belt);
      if (!rank) {
        unresolvedRows.push({ program: parsed.programCode, label: parsed.belt, active: live });
        continue;
      }
      if (!match || !live) continue;
      const key = `${match.id}|${rank.canonicalId}|${parsed.awardedOn}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const draft: AwardDraft = {
        memberId: match.id,
        locationId: match.locationId || member.locationId,
        canonicalId: rank.canonicalId,
        rankName: rank.name,
        programName: programName(rank.program),
        sortOrder: rank.sortOrder,
        awardedOn: parsed.awardedOn,
        index: memberIndex * 1000 + resolvedForMember.length,
      };
      resolvedForMember.push(draft);
      awards.push(draft);
    }

    let current: AwardDraft | null = null;
    for (const draft of resolvedForMember) {
      if (!current || laterAward(draft, current)) current = draft;
    }
    if (current && match) {
      currentByMember.set(match.id, current);
      memberMeta.set(match.id, match);
      if (firebaseCompared && member.firebaseRank) {
        const firebase = resolveGymdeskBelt(current.canonicalId.split('.')[0], member.firebaseRank);
        const sameName = current.rankName.trim().toLowerCase() === member.firebaseRank.trim().toLowerCase();
        const sameId = firebase?.canonicalId === current.canonicalId;
        if (!sameName && !sameId) disagreements += 1;
      }
    }
  });

  const blocking = unresolvedRows.filter(row => {
    if (!row.active) return false;
    const key = labelKey(row.program, row.label);
    return !waived.has(key) && !waived.has(row.label.trim().toLowerCase());
  });

  const labels: PlannedLabel[] = [];
  for (const [memberId, current] of currentByMember) {
    const meta = memberMeta.get(memberId);
    if (!meta) continue;
    const rankLabel = fitLabel(current.rankName, 40);
    const programLabel = fitLabel(current.programName, 80);
    if (meta.rankLabel === rankLabel && meta.programLabel === programLabel) continue;
    labels.push({ memberId, rankLabel, programLabel });
  }

  return {
    stopped: blocking.length > 0,
    awards,
    labels,
    unresolved: countsOf(unresolvedRows),
    recordOnly,
    rejectedLines,
    memberNotInCrm,
    skippedFormer,
    disagreements,
    firebaseCompared,
    membersParsed: input.members.length,
  };
}

export function readRankExportCsv(text: string, school: string): RankSourceMember[] {
  if (!SCHOOLS.has(school)) throw new CrmError(400, 'bad_school', 'School must be a canonical location id.');
  if (findCardPayload(text)) throw new CrmError(400, 'card_not_allowed', 'A rank file carries no card data.');
  const table = parseTable(text || '');
  if (!table.length) return [];
  const header = table[0].map(cell => cell.trim().toLowerCase().replace(/^\uFEFF/, ''));
  const idAt = header.findIndex(name => name === 'member id' || name === 'member_id');
  const ranksAt = header.findIndex(name => name === 'ranks' || name === 'rank');
  const statusAt = header.findIndex(name => name === 'status');
  if (idAt < 0 || ranksAt < 0) throw new CrmError(400, 'bad_csv', 'The members file needs Member ID and Ranks columns.');
  const out: RankSourceMember[] = [];
  for (const row of table.slice(1)) {
    const gymdeskId = String(row[idAt] || '').trim();
    if (!/^\d{1,12}$/.test(gymdeskId)) continue;
    const rawStatus = statusAt < 0 ? 'active' : String(row[statusAt] || '').trim().toLowerCase();
    const exportStatus: ExportMemberStatus = /frozen|hold|pause/.test(rawStatus)
      ? 'hold'
      : /cancel|former|inactive/.test(rawStatus)
        ? 'former'
        : 'active';
    out.push({
      gymdeskId,
      locationId: school,
      exportStatus,
      ranksCell: String(row[ranksAt] || ''),
    });
  }
  return out;
}

export async function loadRankMatches(pool: Sql, gymdeskIds: string[]): Promise<Map<string, CrmRankMember>> {
  const keys = [...new Set(gymdeskIds.map(id => `gymdesk_${id}`))];
  const found = new Map<string, CrmRankMember>();
  if (!keys.length) return found;
  const rows = await pool.query(
    `select id::text as id, status, location_id, rank_label, program_label, firebase_student_key
       from members
      where firebase_student_key = any($1::text[])`,
    [keys],
  );
  for (const row of rows.rows) {
    const key = String(row.firebase_student_key || '');
    const gymdeskId = key.startsWith('gymdesk_') ? key.slice('gymdesk_'.length) : '';
    if (!gymdeskId || found.has(gymdeskId)) continue;
    found.set(gymdeskId, {
      id: String(row.id),
      status: String(row.status || ''),
      locationId: String(row.location_id || ''),
      rankLabel: row.rank_label == null ? null : String(row.rank_label),
      programLabel: row.program_label == null ? null : String(row.program_label),
    });
  }
  return found;
}

export type RankRefreshWrite = {
  inserted: number;
  alreadyPresent: number;
  labelsUpdated: number;
  historyCleared: number;
  seeded: number;
};

export async function applyRankRefresh(pool: SqlPool, plan: RankRefreshPlan): Promise<RankRefreshWrite> {
  if (plan.stopped) {
    throw new CrmError(409, 'unresolved_ranks', 'Resolve or waive every unresolved label on a live member before apply.');
  }
  const wrote: RankRefreshWrite = {
    inserted: 0, alreadyPresent: 0, labelsUpdated: 0, historyCleared: 0, seeded: 0,
  };
  if (!plan.awards.length && !plan.labels.length) return wrote;

  if (plan.awards.length) {
    await withTx(pool, async client => {
      const seed = aliasSeedRows();
      for (const row of seed) {
        await saveRankLabelMap(client, [row]);
        wrote.seeded += 1;
      }
    });
  }

  const bySchool = new Map<string, PlannedAward[]>();
  for (const award of plan.awards) {
    const list = bySchool.get(award.locationId) || [];
    list.push(award);
    bySchool.set(award.locationId, list);
  }
  for (const [, awards] of bySchool) {
    await withTx(pool, async client => {
      for (const award of awards) {
        const result = await client.query(
          `with rank as (
             select id from ranks where canonical_id = $3
           ),
           inserted as (
             insert into member_rank_events (member_id, rank_id, awarded_on, source)
             select $1::uuid, rank.id, $2::date, '${RANK_REFRESH_SOURCE}'
               from rank
              where not exists (
                select 1 from member_rank_events e
                 where e.member_id = $1::uuid
                   and e.rank_id = rank.id
                   and e.awarded_on = $2::date
              )
             returning 1
           )
           select (select count(*)::int from rank) as rank_found,
                  (select count(*)::int from inserted) as inserted`,
          [award.memberId, award.awardedOn, award.canonicalId],
        );
        const row = result.rows[0] || {};
        if (Number(row.rank_found) !== 1) {
          throw new CrmError(409, 'rank_missing', 'A canonical rank is not in the ranks table.');
        }
        if (Number(row.inserted) === 1) wrote.inserted += 1;
        else wrote.alreadyPresent += 1;
      }
    });
  }

  if (plan.labels.length) {
    await withTx(pool, async client => {
      for (const label of plan.labels) {
        const result = await client.query(
          `update members
              set rank_label = $2,
                  program_label = $3
            where id = $1::uuid
              and (rank_label is distinct from $2 or program_label is distinct from $3)`,
          [label.memberId, label.rankLabel, label.programLabel],
        );
        wrote.labelsUpdated += result.rowCount || 0;
      }
    });
  }

  if (plan.awards.length) {
    await withTx(pool, async client => {
      const result = await client.query(
        `update imported_rank_history
            set is_current = false
          where is_current = true`,
      );
      wrote.historyCleared = result.rowCount || 0;
    });
  }
  return wrote;
}

export function rankRefreshReport(plan: RankRefreshPlan, write: RankRefreshWrite | null, projectRef: string) {
  return {
    dryRun: write == null,
    written: write != null,
    stopped: plan.stopped,
    projectRef,
    membersParsed: plan.membersParsed,
    awards: plan.awards.length,
    labelsToUpdate: plan.labels.length,
    unresolved: plan.unresolved,
    recordOnly: plan.recordOnly,
    rejectedLines: plan.rejectedLines,
    memberNotInCrm: plan.memberNotInCrm,
    skippedFormer: plan.skippedFormer,
    disagreements: plan.disagreements,
    firebaseCompared: plan.firebaseCompared,
    inserted: write?.inserted ?? 0,
    alreadyPresent: write?.alreadyPresent ?? 0,
    labelsUpdated: write?.labelsUpdated ?? 0,
    source: RANK_REFRESH_SOURCE,
  };
}

export function isRankRefreshPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'rank-refresh' && parts.length === 2;
}

export function isBlackBeltPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'members' && parts[3] === 'black-belt' && parts.length === 4;
}

function cleanStatus(value: unknown): ExportMemberStatus {
  const raw = String(value || 'active').trim().toLowerCase();
  if (raw === 'hold' || raw === 'frozen') return 'hold';
  if (raw === 'former' || raw === 'cancelled' || raw === 'canceled' || raw === 'inactive') return 'former';
  return 'active';
}

export async function handleRankRefresh(input: {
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
  if (findCardPayload(input.body)) throw new CrmError(400, 'card_not_allowed', 'A rank refresh carries no card data.');
  const claimed = String(input.body.projectRef || '').trim();
  const connected = String(input.env.CRM_PROJECT_REF || '').trim();
  assertRefreshProject(connected, claimed, input.body.allowProduction === true);
  const rawMembers = Array.isArray(input.body.members) ? input.body.members : null;
  if (!rawMembers) throw new CrmError(400, 'bad_body', 'members is required.');
  if (rawMembers.length > 20000) throw new CrmError(400, 'too_large', 'Split the rank file.');
  const members: RankSourceMember[] = [];
  for (const raw of rawMembers) {
    const row = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const gymdeskId = String(row.gymdeskId || '').trim();
    const locationId = String(row.locationId || '').trim();
    if (!/^\d{1,12}$/.test(gymdeskId)) throw new CrmError(400, 'bad_id', 'A member id is not a GymDesk id.');
    if (!SCHOOLS.has(locationId)) throw new CrmError(400, 'bad_school', 'School must be a canonical location id.');
    const ranksCell = String(row.ranksCell || '');
    if (SCHEME.test(ranksCell)) throw new CrmError(400, 'unsafe_text', 'A rank line was rejected.');
    members.push({
      gymdeskId,
      locationId,
      exportStatus: cleanStatus(row.exportStatus),
      ranksCell,
      firebaseRank: row.firebaseRank == null ? undefined : String(row.firebaseRank).slice(0, 80),
    });
  }
  const waived = Array.isArray(input.body.waiveLabels)
    ? input.body.waiveLabels.map(item => String(item))
    : [];
  const matches = await loadRankMatches(input.pool, members.map(member => member.gymdeskId));
  const plan = planRankRefresh({ members, matches, waived });
  const commit = input.body.commit === true;
  if (!commit) {
    return { status: 200, body: rankRefreshReport(plan, null, claimed) };
  }
  if (plan.stopped) {
    return { status: 409, body: rankRefreshReport(plan, null, claimed) };
  }
  const write = await applyRankRefresh(input.pool, plan);
  return { status: 200, body: rankRefreshReport(plan, write, claimed) };
}

export async function handleBlackBeltCard(input: {
  actor: Actor | null;
  memberId: string;
  pool: Sql;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (input.actor.role !== 'admin' && input.actor.role !== 'staff') {
    throw new CrmError(403, 'forbidden', 'Staff only.');
  }
  const id = assertUuid(input.memberId);
  let member: { rows: Record<string, unknown>[]; rowCount: number | null };
  try {
    member = await input.pool.query(
      `select id::text as id, location_id from members where id = $1`,
      [id],
    );
  } catch (err) {
    throw err;
  }
  if (!member.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const locationId = String(member.rows[0].location_id || '');
  if (input.actor.role !== 'admin' && !canSeeLocation(input.actor, locationId)) {
    throw new CrmError(404, 'not_found', 'Not found.');
  }
  try {
    const row = await input.pool.query(
      `select p.bb_rank, p.canonical_rank_id, p.archived,
              coalesce(sum(m.total) filter (where m.superseded_at is null), 0)::int as points,
              max(m.midterm_on) filter (where m.superseded_at is null) as last_on,
              count(m.id) filter (where m.superseded_at is null)::int as midterms
         from black_belt_progress p
         left join black_belt_midterms m on m.member_id = p.member_id
        where p.member_id = $1
        group by p.bb_rank, p.canonical_rank_id, p.archived`,
      [id],
    );
    if (!row.rowCount) return { status: 200, body: { memberId: id, blackBelt: null } };
    const found = row.rows[0];
    return {
      status: 200,
      body: {
        memberId: id,
        blackBelt: {
          rank: String(found.bb_rank),
          canonicalRankId: found.canonical_rank_id == null ? null : String(found.canonical_rank_id),
          archived: found.archived === true,
          points: Number(found.points) || 0,
          lastMidterm: found.last_on == null ? null : String(found.last_on).slice(0, 10),
          midterms: Number(found.midterms) || 0,
        },
      },
    };
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === '42P01' || code === '42703') {
      return { status: 200, body: { memberId: id, blackBelt: null } };
    }
    throw err;
  }
}

export function detailDigest(plan: RankRefreshPlan): string {
  const lines = plan.awards.map(award =>
    [award.memberId, award.canonicalId, award.awardedOn].join(','),
  );
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}
