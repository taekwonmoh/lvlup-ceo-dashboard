/**
 * Member rank & belt system (member-portal belt progression + self-service rank
 * correction). Pure, DB-free helpers plus a member-or-staff-scoped route. NOTHING
 * here charges a card, calls a gateway, or moves money — a rank is a record.
 *
 * Three belt systems, the catalog the member app renders from:
 *   - 'taekwondo'  (ATA Songahm): White / Orange / Yellow (solid), then
 *     Camo→Red each with a RECOMMENDED (solid) and a DECIDED (black-stripe)
 *     level, then Red/Black (black-top / red-bottom), then 1st–9th Degree Black
 *     (1st–4th carry gold STRIPES 1..4, 5th–9th carry gold STARS 1..5).
 *   - 'tigers' (kids): one belt per rank carrying an ANIMAL mascot + a PATTERNED
 *     (Korean) name, colors tracking White→Red across nine ranks.
 *   - 'mini_tigers': a white belt earning a row of STARS, by star color
 *     Orange→Yellow→Green→Purple→Blue→Red.
 *
 * This module is the RUNTIME AUTHORITY for the member-facing ladder (ordering +
 * visual descriptors + the testing cycle). Migration 057 mirrors this catalog
 * into `belt_ranks` and `rank_programs.testing_cycle_weeks` for queryability; the
 * member state it persists (`member_belt_status`, `rank_change_requests`) stores
 * stable TEXT keys (belt_system + rank_key), not row UUIDs, so this code stays the
 * source of truth and the tests stay DB-free. (The coarse `ranks` catalog from
 * migration 001 — a GymDesk-import ladder keyed by sort_order — is left untouched;
 * see the belt-ranks migration header for why this is a sibling catalog.)
 *
 * The self-correction model (from the "Update My Rank" mock + Mike's rules):
 *   - A member may self-correct their rank within ±2 ranks of their verified rank
 *     (enforced SERVER-SIDE here). A larger jump is rejected `rank_change_too_large`.
 *   - A member self-correction is RECORDED as a `rank_change_requests` row with
 *     source=member_self_report, status=pending, and the member's self-reported
 *     rank is stored on `member_belt_status.self_reported_rank_key` so the system
 *     can still order the right belt / project the next test — but the VERIFIED
 *     current rank does NOT change. Promotions are instructor-confirmed.
 *   - Staff (the instructor) confirm or deny. On confirm the verified rank is set.
 *     Staff submissions carry no ±2 limit.
 *
 * Gate: the WRITE endpoints (self-report + confirm) refuse unless
 * RANK_SELF_SERVICE_ENABLED === '1' (default '0', like the other gated features).
 * READS stay available — a member seeing their own belt progression is benign and
 * matches the other read routes; this is documented and intentional.
 */
import { cycleBook } from './cycles.ts';
import { canSeeLocation, type Actor } from './auth.ts';
import { blackBeltCanonical, memberBlackBeltView, syncBlackBeltClock } from './black-belt-progression.ts';
import { enrichBlackBeltCard } from './black-belt-tracker.ts';
import { findCardPayload } from './card-guard.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { emptyPortalRank, loadPortalRanks, portalRankFields, stripGoNinjaRankForLvlup, type PortalRank } from './member-portal-rank.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';

// ===========================================================================
// Belt systems & the catalog
// ===========================================================================

export type BeltSystem = 'taekwondo' | 'tigers' | 'mini_tigers';

export const BELT_SYSTEMS: BeltSystem[] = ['taekwondo', 'tigers', 'mini_tigers'];

/** The members-app belt system ⇒ the `rank_programs.code` it mirrors. */
export const PROGRAM_FOR_SYSTEM: Record<BeltSystem, string> = {
  taekwondo: 'songahm',
  tigers: 'tiger',
  mini_tigers: 'mini_tiger',
};

/** How many ranks a member may self-correct in either direction. Instructor-only beyond. */
export const MAX_SELF_DELTA = 2;

/**
 * Stripe milestones inside one testing cycle (the ATA color-belt stripe rhythm:
 * the three required skill stripes + the "set to test" marker). Used only to
 * scale the projected test date by how far into the cycle the member already is.
 */
export const STRIPES_PER_CYCLE = 4;

const PALETTE = {
  white: '#f1f5f9',
  orange: '#f97316',
  yellow: '#facc15',
  camo: '#557142',
  green: '#16a34a',
  purple: '#7c3aed',
  blue: '#2563eb',
  brown: '#7c4a2d',
  red: '#dc2626',
  black: '#141414',
};

/**
 * One rank in a belt system, with every descriptor the member app needs to draw
 * the belt icon. `index` is the 0-based ordered position inside the system.
 */
export type BeltRank = {
  system: BeltSystem;
  index: number;
  key: string;
  name: string;
  /** The belt band color (hex). */
  bandColor: string;
  /** Songahm: this is the solid "Recommended" level of a split rank. */
  recommended: boolean;
  /** Songahm: this is the black-stripe "Decided" level of a split rank. */
  decided: boolean;
  /** Songahm Red/Black belt (black top, red bottom). */
  redblack: boolean;
  /** Black-belt degree 1..9, else null. */
  degree: number | null;
  /** Gold stripes on a black belt (degrees 1–4 ⇒ 1..4), else null. */
  stripeCount: number | null;
  /** Gold stars on a black belt (degrees 5–9 ⇒ 1..5), OR the mini-tiger star count. */
  starCount: number | null;
  /** The star color on a mini-tiger rank (hex), else null. */
  starColor: string | null;
  /** Tigers: the animal mascot, else null. */
  mascot: string | null;
  /** Tigers: the patterned (Korean) belt name, else null. */
  pattern: string | null;
};

const ORDINALS = ['', '1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th', '9th'];

function base(): Omit<BeltRank, 'system' | 'index' | 'key' | 'name' | 'bandColor'> {
  return {
    recommended: false,
    decided: false,
    redblack: false,
    degree: null,
    stripeCount: null,
    starCount: null,
    starColor: null,
    mascot: null,
    pattern: null,
  };
}

/** Songahm color-belt specs. `split` ⇒ a Recommended (solid) + Decided (stripe) pair. */
const SONGAHM_COLORS: Array<{ key: string; name: string; color: string; split: boolean }> = [
  { key: 'white', name: 'White', color: PALETTE.white, split: false },
  { key: 'orange', name: 'Orange', color: PALETTE.orange, split: false },
  { key: 'yellow', name: 'Yellow', color: PALETTE.yellow, split: false },
  { key: 'camo', name: 'Camo', color: PALETTE.camo, split: true },
  { key: 'green', name: 'Green', color: PALETTE.green, split: true },
  { key: 'purple', name: 'Purple', color: PALETTE.purple, split: true },
  { key: 'blue', name: 'Blue', color: PALETTE.blue, split: true },
  { key: 'brown', name: 'Brown', color: PALETTE.brown, split: true },
  { key: 'red', name: 'Red', color: PALETTE.red, split: true },
];

function taekwondoRanks(): BeltRank[] {
  const out: Array<Omit<BeltRank, 'index'>> = [];
  for (const c of SONGAHM_COLORS) {
    if (!c.split) {
      out.push({ ...base(), system: 'taekwondo', key: c.key, name: c.name, bandColor: c.color });
      continue;
    }
    out.push({
      ...base(), system: 'taekwondo', key: `${c.key}_recommended`,
      name: `${c.name} - Recommended`, bandColor: c.color, recommended: true,
    });
    out.push({
      ...base(), system: 'taekwondo', key: `${c.key}_decided`,
      name: `${c.name} - Decided`, bandColor: c.color, decided: true,
    });
  }
  out.push({ ...base(), system: 'taekwondo', key: 'red_black', name: 'Red / Black', bandColor: PALETTE.red, redblack: true });
  for (let n = 1; n <= 9; n++) {
    out.push({
      ...base(), system: 'taekwondo', key: `bb${n}`,
      name: `${ORDINALS[n]} Degree Black Belt`, bandColor: PALETTE.black,
      degree: n,
      stripeCount: n <= 4 ? n : null,
      starCount: n >= 5 ? n - 4 : null,
    });
  }
  return out.map((r, index) => ({ ...r, index }));
}

/** Tigers: nine ranks, animal mascot + patterned (Korean) name, colors White→Red. */
const TIGER_STEPS: Array<{ key: string; mascot: string; pattern: string; color: string }> = [
  { key: 'turtle', mascot: 'Turtle', pattern: 'Ara', color: PALETTE.white },
  { key: 'tiger', mascot: 'Tiger', pattern: 'Baeoh', color: PALETTE.orange },
  { key: 'cheetah', mascot: 'Cheetah', pattern: 'Cheeri', color: PALETTE.yellow },
  { key: 'lion', mascot: 'Lion', pattern: 'Raon', color: PALETTE.camo },
  { key: 'eagle', mascot: 'Eagle', pattern: 'Suri', color: PALETTE.green },
  { key: 'phoenix', mascot: 'Phoenix', pattern: 'Choa', color: PALETTE.purple },
  { key: 'dragon', mascot: 'Dragon', pattern: 'Mir', color: PALETTE.blue },
  { key: 'cobra', mascot: 'Cobra', pattern: 'Narsha', color: PALETTE.brown },
  { key: 'panther', mascot: 'Panther', pattern: 'Baron', color: PALETTE.red },
];

function tigerRanks(): BeltRank[] {
  return TIGER_STEPS.map((s, index) => ({
    ...base(),
    system: 'tigers' as const,
    index,
    key: s.key,
    name: `${s.mascot} / ${s.pattern}`,
    bandColor: s.color,
    mascot: s.mascot,
    pattern: s.pattern,
  }));
}

/** Mini Tigers: a white belt earning a row of stars, by star color Orange→Red. */
const MINI_STAR_COLORS: Array<{ key: string; name: string; color: string }> = [
  { key: 'orange', name: 'Orange', color: PALETTE.orange },
  { key: 'yellow', name: 'Yellow', color: PALETTE.yellow },
  { key: 'green', name: 'Green', color: PALETTE.green },
  { key: 'purple', name: 'Purple', color: PALETTE.purple },
  { key: 'blue', name: 'Blue', color: PALETTE.blue },
  { key: 'red', name: 'Red', color: PALETTE.red },
];

function miniTigerRanks(): BeltRank[] {
  // The belt stays white; the rank is the star COLOR. `starCount` grows 1..6 as a
  // visible "row of stars" the member collects on the way up.
  return MINI_STAR_COLORS.map((s, index) => ({
    ...base(),
    system: 'mini_tigers' as const,
    index,
    key: `star_${s.key}`,
    name: `${s.name} Star`,
    bandColor: PALETTE.white,
    starColor: s.color,
    starCount: index + 1,
  }));
}

const CATALOG: Record<BeltSystem, BeltRank[]> = {
  taekwondo: taekwondoRanks(),
  tigers: tigerRanks(),
  mini_tigers: miniTigerRanks(),
};

/** Per-program testing cycle, in weeks. Configurable; this is the default rhythm. */
export const TESTING_CYCLE_WEEKS: Record<BeltSystem, number> = {
  taekwondo: 9,
  tigers: 8,
  mini_tigers: 6,
};

// ===========================================================================
// Pure catalog helpers
// ===========================================================================

/** Normalize a system name (accepts the program codes and a few aliases). null if unknown. */
export function normalizeSystem(value: unknown): BeltSystem | null {
  const k = String(value ?? '').trim().toLowerCase();
  if (k === 'taekwondo' || k === 'songahm' || k === 'tkd') return 'taekwondo';
  if (k === 'tigers' || k === 'tiger') return 'tigers';
  if (k === 'mini_tigers' || k === 'mini_tiger' || k === 'mini' || k === 'minitigers') return 'mini_tigers';
  return null;
}

/** The ordered belt list for a system, with visual descriptors. */
export function ranksFor(system: BeltSystem): BeltRank[] {
  return CATALOG[system].map(r => ({ ...r }));
}

export function rankByKey(system: BeltSystem, key: string): BeltRank | null {
  return CATALOG[system].find(r => r.key === key) ?? null;
}

/** The 0-based index of a rank key in its system, or -1. */
export function rankIndex(system: BeltSystem, key: string): number {
  const r = rankByKey(system, key);
  return r ? r.index : -1;
}

/** Signed number of ranks from one index to another (positive = promotion). */
export function rankDelta(_system: BeltSystem, fromIdx: number, toIdx: number): number {
  return toIdx - fromIdx;
}

/** The next rank up, or null at the top of the ladder. */
export function nextRank(system: BeltSystem, idx: number): BeltRank | null {
  return CATALOG[system][idx + 1] ?? null;
}

export function testingCycleWeeks(system: BeltSystem): number {
  return TESTING_CYCLE_WEEKS[system];
}

/** Add whole days to a YYYY-MM-DD date (UTC math, no TZ drift). */
function addDays(day: string, days: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

export type ProjectedTest = { date: string; weeksOut: number };

/**
 * Projected next-test date. The formula (documented, pure):
 *   - A member tests out of their current rank after one testing cycle of
 *     `testingCycleWeeks(system)` weeks.
 *   - Stripes already earned this cycle shorten the wait linearly. With
 *     STRIPES_PER_CYCLE milestones, `remaining = max(0, SPC - stripesEarned)` and
 *       weeksOut = ceil(cycleWeeks * remaining / SPC)
 *     so 0 stripes ⇒ a full cycle out, SPC (or more) stripes ⇒ test due `asOf`.
 *   - date = asOf + weeksOut*7 days (America/Chicago calendar date).
 * Returns null when there is no next rank (already at the top of the ladder).
 */
export function projectedTestDate(
  system: BeltSystem,
  currentRankIdx: number,
  stripesEarned: number,
  asOf: string = chicagoToday(),
): ProjectedTest | null {
  if (nextRank(system, currentRankIdx) == null) return null; // top of ladder
  const cycleWeeks = testingCycleWeeks(system);
  const earned = Math.max(0, Math.min(STRIPES_PER_CYCLE, Math.floor(stripesEarned) || 0));
  const remaining = STRIPES_PER_CYCLE - earned;
  const weeksOut = Math.ceil((cycleWeeks * remaining) / STRIPES_PER_CYCLE);
  return { date: addDays(asOf, weeksOut * 7), weeksOut };
}

/** Belt tests only happen on the days in ui/cycles.js. Move an estimate to the first test on or after it. */
export function onTestCalendar(projected: ProjectedTest | null): ProjectedTest | null {
  const test = projected && cycleBook.nextTest(projected.date);
  return test ? { ...projected, date: test.testFrom } : projected;
}

// ===========================================================================
// Env gate
// ===========================================================================

export type RankEnv = { RANK_SELF_SERVICE_ENABLED?: string } | null | undefined;

export function rankSelfServiceEnabled(env: RankEnv): boolean {
  return !!env && env.RANK_SELF_SERVICE_ENABLED === '1';
}

// ===========================================================================
// Persistence (member_belt_status + rank_change_requests) — text-key model
// ===========================================================================

type DispatchResult = { status: number; body: unknown };

type MemberRow = { id: string; family_id: string | null; location_id: string };

type BeltStatusRow = {
  member_id: string;
  belt_system: string;
  verified_rank_key: string;
  verified_source: string | null;
  verified_at: string | null;
  self_reported_rank_key: string | null;
  self_reported_at: string | null;
  stripes_earned: number;
};

type RequestRow = {
  id: string;
  member_id: string;
  belt_system: string;
  from_rank_key: string | null;
  to_rank_key: string;
  source: string;
  status: string;
  delta: number;
  actor: string | null;
  note: string | null;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
};

async function loadMember(pool: Sql, memberId: string): Promise<MemberRow | null> {
  const r = await pool.query(`select id, family_id, location_id from members where id = $1`, [memberId]);
  return r.rowCount ? (r.rows[0] as MemberRow) : null;
}

async function loadStatus(pool: Sql, memberId: string): Promise<BeltStatusRow | null> {
  const r = await pool.query(
    `select member_id, belt_system, verified_rank_key, verified_source, verified_at,
            self_reported_rank_key, self_reported_at, stripes_earned
     from member_belt_status where member_id = $1`,
    [memberId],
  );
  return r.rowCount ? (r.rows[0] as BeltStatusRow) : null;
}

/** 404 unless the actor may see this member (member self, scoped staff, or guardian family). */
function assertMemberVisible(actor: Actor, member: MemberRow) {
  if (actor.role === 'member') {
    if (actor.memberId === member.id) return;
    if (member.family_id && actor.familyIds.includes(member.family_id)) return;
    throw new CrmError(404, 'not_found', 'Not found.');
  }
  if (actor.role === 'guardian') {
    if (!member.family_id || !actor.familyIds.includes(member.family_id)) {
      throw new CrmError(404, 'not_found', 'Not found.');
    }
    return;
  }
  // staff / admin
  if (!canSeeLocation(actor, member.location_id)) throw new CrmError(404, 'not_found', 'Not found.');
}

function rankView(rank: BeltRank | null) {
  if (!rank) return null;
  return {
    system: rank.system,
    index: rank.index,
    key: rank.key,
    name: rank.name,
    bandColor: rank.bandColor,
    recommended: rank.recommended,
    decided: rank.decided,
    redblack: rank.redblack,
    degree: rank.degree,
    stripeCount: rank.stripeCount,
    starCount: rank.starCount,
    starColor: rank.starColor,
    mascot: rank.mascot,
    pattern: rank.pattern,
  };
}

function requestView(row: RequestRow) {
  return {
    id: row.id,
    memberId: row.member_id,
    system: row.belt_system,
    fromRank: row.from_rank_key,
    toRank: row.to_rank_key,
    source: row.source,
    status: row.status,
    delta: Number(row.delta),
    note: row.note,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    decidedBy: row.decided_by,
  };
}

// ===========================================================================
// GET /v1/members/:id/rank — verified rank + self-reported + progression + ETA
// ===========================================================================

async function portalRankFor(pool: Sql, memberId: string): Promise<PortalRank> {
  const ranks = await loadPortalRanks(pool, [memberId]);
  return ranks.get(memberId) || emptyPortalRank();
}

function rankShell(id: string, portal: PortalRank, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    memberId: id,
    system: extra.system ?? portal.system,
    verified: extra.verified ?? (portal.catalog ? rankView(portal.catalog) : null),
    selfReported: extra.selfReported ?? null,
    nextRank: extra.nextRank ?? null,
    projectedTestDate: extra.projectedTestDate ?? null,
    projectedTestWeeksOut: extra.projectedTestWeeksOut ?? null,
    stripesEarned: extra.stripesEarned ?? 0,
    pendingRequests: extra.pendingRequests ?? [],
    ...extra,
    ...portalRankFields(portal),
  };
}

export async function getMemberRank(pool: SqlPool, actor: Actor, memberId: string): Promise<DispatchResult> {
  const id = assertUuid(memberId);
  const member = await loadMember(pool, id);
  if (!member) throw new CrmError(404, 'not_found', 'Not found.');
  assertMemberVisible(actor, member);

  const portal = stripGoNinjaRankForLvlup(member.location_id, await portalRankFor(pool, id));
  const status = await loadStatus(pool, id);
  if (!status) {
    // Imported students often have ranks on member_rank_events / rank_label /
    // legacy_progress and no member_belt_status row. Fall back to that display
    // rank so the portal does not invent a White belt.
    if (portal.catalog && portal.system) {
      const verifiedIdx = portal.catalog.index;
      const projected = onTestCalendar(projectedTestDate(portal.system, verifiedIdx, 0));
      const next = nextRank(portal.system, verifiedIdx);
      const pend = await pool.query(
        `select id, member_id, belt_system, from_rank_key, to_rank_key, source, status,
                delta, actor, note, created_at, decided_at, decided_by
         from rank_change_requests
         where member_id = $1 and status = 'pending'
         order by created_at`,
        [id],
      );
      const body = rankShell(id, portal, {
        system: portal.system,
        verified: rankView(portal.catalog),
        nextRank: rankView(next),
        projectedTestDate: projected ? projected.date : null,
        projectedTestWeeksOut: projected ? projected.weeksOut : null,
        pendingRequests: (pend.rows as RequestRow[]).map(requestView),
      });
      const bbId = blackBeltCanonical(portal.system, portal.catalog.key);
      if (bbId) body.blackBelt = await enrichBlackBeltCard(pool, id, await memberBlackBeltView(pool, id, bbId), bbId);
      return { status: 200, body };
    }
    return {
      status: 200,
      body: rankShell(id, portal, {
        system: portal.system,
        verified: portal.catalog ? rankView(portal.catalog) : null,
      }),
    };
  }

  const system = normalizeSystem(status.belt_system);
  if (!system) throw new CrmError(500, 'bad_belt_system', 'The stored belt system is not recognized.');
  const verified = rankByKey(system, status.verified_rank_key);
  const verifiedIdx = verified ? verified.index : rankIndex(system, status.verified_rank_key);
  const selfReported = status.self_reported_rank_key ? rankByKey(system, status.self_reported_rank_key) : null;
  const stripes = Number(status.stripes_earned) || 0;

  // Projection uses the SELF-REPORTED rank when present (so the ETA reflects where
  // the member says they are), else the verified rank.
  const projectFromIdx = selfReported ? selfReported.index : verifiedIdx;
  const projected = projectFromIdx >= 0 ? onTestCalendar(projectedTestDate(system, projectFromIdx, stripes)) : null;
  const next = projectFromIdx >= 0 ? nextRank(system, projectFromIdx) : null;

  const pend = await pool.query(
    `select id, member_id, belt_system, from_rank_key, to_rank_key, source, status,
            delta, actor, note, created_at, decided_at, decided_by
     from rank_change_requests
     where member_id = $1 and status = 'pending'
     order by created_at`,
    [id],
  );

  const display = verified?.name || portal.rankName;
  const body: Record<string, unknown> = {
    memberId: id,
    system,
    verified: rankView(verified),
    selfReported: rankView(selfReported),
    nextRank: rankView(next),
    projectedTestDate: projected ? projected.date : null,
    projectedTestWeeksOut: projected ? projected.weeksOut : null,
    stripesEarned: stripes,
    pendingRequests: (pend.rows as RequestRow[]).map(requestView),
    beltRank: display,
    rankName: display,
    legacyLevel: portal.legacyLevel,
    collarLevel: portal.collarLevel,
  };
  const bbId = blackBeltCanonical(system, verified?.key || status.verified_rank_key);
  if (bbId) body.blackBelt = await enrichBlackBeltCard(pool, id, await memberBlackBeltView(pool, id, bbId), bbId);
  return { status: 200, body };
}

// ===========================================================================
// POST /v1/members/:id/rank/correct — member self-report (±2), staff no limit
// ===========================================================================

export async function submitRankCorrection(
  pool: SqlPool,
  actor: Actor,
  memberId: string,
  body: Record<string, unknown>,
  env: RankEnv,
): Promise<DispatchResult> {
  if (!rankSelfServiceEnabled(env)) {
    return { status: 503, body: { error: { code: 'rank_self_service_disabled', message: 'Rank self-service is not enabled.' } } };
  }
  // Defensive: a rank correction never carries a card or account number.
  const cardHit = findCardPayload(body);
  if (cardHit) throw new CrmError(400, 'card_payload_rejected', 'Do not send card or account numbers here.');

  if (actor.role !== 'member' && actor.role !== 'staff' && actor.role !== 'admin') {
    throw new CrmError(403, 'forbidden', 'Members or staff only.');
  }

  const id = assertUuid(memberId);
  const member = await loadMember(pool, id);
  if (!member) throw new CrmError(404, 'not_found', 'Not found.');

  // A member may only correct their OWN rank. Staff are location-scoped.
  if (actor.role === 'member') {
    if (actor.memberId !== id) throw new CrmError(404, 'not_found', 'Not found.');
  } else if (!canSeeLocation(actor, member.location_id)) {
    throw new CrmError(404, 'not_found', 'Not found.');
  }

  const status = await loadStatus(pool, id);
  if (!status) throw new CrmError(409, 'rank_not_initialized', 'This member has no belt on file yet. Staff set the starting rank first.');
  const system = normalizeSystem(status.belt_system);
  if (!system) throw new CrmError(500, 'bad_belt_system', 'The stored belt system is not recognized.');

  const toKey = String(body.toRank ?? body.to_rank ?? '').trim();
  if (!toKey) throw new CrmError(400, 'to_rank_required', 'toRank is required.');
  const toRank = rankByKey(system, toKey);
  if (!toRank) throw new CrmError(400, 'unknown_rank', 'That rank is not in this belt system.');

  const fromIdx = rankIndex(system, status.verified_rank_key);
  const delta = rankDelta(system, fromIdx, toRank.index);
  if (delta === 0) throw new CrmError(400, 'no_change', 'That is already the recorded rank.');

  const isMember = actor.role === 'member';
  if (isMember && Math.abs(delta) > MAX_SELF_DELTA) {
    throw new CrmError(400, 'rank_change_too_large', `A member can self-correct within ±${MAX_SELF_DELTA} ranks. A larger change needs an instructor.`);
  }

  const source = isMember ? 'member_self_report' : 'staff';
  const note = body.note == null ? null : String(body.note).slice(0, 500);

  let created: RequestRow | null = null;
  try {
    await withTx(pool, async (client: Sql) => {
      // One open request at a time: a new submit supersedes an undecided one.
      await client.query(
        `delete from rank_change_requests where member_id = $1 and status = 'pending'`,
        [id],
      );
      const ins = await client.query(
        `insert into rank_change_requests
           (member_id, belt_system, from_rank_key, to_rank_key, source, status, delta, actor, note)
         values ($1, $2, $3, $4, $5, 'pending', $6, $7, $8)
         returning id, member_id, belt_system, from_rank_key, to_rank_key, source, status,
                   delta, actor, note, created_at, decided_at, decided_by`,
        [id, system, fromIdx >= 0 ? status.verified_rank_key : null, toRank.key, source, delta, actor.email, note],
      );
      created = ins.rows[0] as RequestRow;
      // The verified rank is NEVER changed here — only an instructor confirmation
      // promotes. A member self-report records the self-reported rank so belt
      // ordering / projection can use it; a staff submission leaves it alone.
      if (isMember) {
        await client.query(
          `update member_belt_status
             set self_reported_rank_key = $2, self_reported_at = now(), updated_at = now()
           where member_id = $1`,
          [id, toRank.key],
        );
      }
    });
  } catch (err) {
    rethrowDb(err);
  }

  return {
    status: 201,
    body: {
      request: requestView(created!),
      verifiedUnchanged: true,
      verifiedRank: rankView(rankByKey(system, status.verified_rank_key)),
    },
  };
}

// ===========================================================================
// POST /v1/rank-requests/:id/confirm — staff confirm/deny (sets verified on confirm)
// ===========================================================================

export async function confirmRankChange(
  pool: SqlPool,
  actor: Actor,
  requestId: string,
  body: Record<string, unknown>,
  env: RankEnv,
): Promise<DispatchResult> {
  if (!rankSelfServiceEnabled(env)) {
    return { status: 503, body: { error: { code: 'rank_self_service_disabled', message: 'Rank self-service is not enabled.' } } };
  }
  if (actor.role !== 'staff' && actor.role !== 'admin') throw new CrmError(403, 'forbidden', 'Staff only.');

  const id = assertUuid(requestId);
  const decisionRaw = String(body.decision ?? '').trim().toLowerCase();
  const decision = decisionRaw === 'confirm' || decisionRaw === 'confirmed' || decisionRaw === 'approve'
    ? 'confirm'
    : decisionRaw === 'deny' || decisionRaw === 'denied' || decisionRaw === 'reject'
      ? 'deny'
      : null;
  if (!decision) throw new CrmError(400, 'bad_decision', 'decision must be confirm or deny.');

  const reqRes = await pool.query(
    `select r.id, r.member_id, r.belt_system, r.from_rank_key, r.to_rank_key, r.source,
            r.status, r.delta, r.actor, r.note, r.created_at, r.decided_at, r.decided_by,
            m.location_id as member_location_id
     from rank_change_requests r
     join members m on m.id = r.member_id
     where r.id = $1`,
    [id],
  );
  if (!reqRes.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const req = reqRes.rows[0] as RequestRow & { member_location_id: string };
  if (!canSeeLocation(actor, req.member_location_id)) throw new CrmError(404, 'not_found', 'Not found.');
  if (req.status !== 'pending') throw new CrmError(409, 'already_decided', 'That request has already been decided.');

  let updated: RequestRow | null = null;
  try {
    await withTx(pool, async (client: Sql) => {
      const upd = await client.query(
        `update rank_change_requests
           set status = $2, decided_at = now(), decided_by = $3
         where id = $1 and status = 'pending'
         returning id, member_id, belt_system, from_rank_key, to_rank_key, source, status,
                   delta, actor, note, created_at, decided_at, decided_by`,
        [id, decision === 'confirm' ? 'confirmed' : 'denied', actor.email],
      );
      if (!upd.rowCount) throw new CrmError(409, 'already_decided', 'That request has already been decided.');
      updated = upd.rows[0] as RequestRow;

      if (decision === 'confirm') {
        // The ONLY place the verified rank moves. Clear the self-report once it is
        // the verified rank now.
        await client.query(
          `update member_belt_status
             set verified_rank_key = $2,
                 verified_source = 'staff',
                 verified_at = now(),
                 self_reported_rank_key = case when self_reported_rank_key = $2 then null else self_reported_rank_key end,
                 self_reported_at = case when self_reported_rank_key = $2 then null else self_reported_at end,
                 updated_at = now()
           where member_id = $1`,
          [req.member_id, req.to_rank_key],
        );
      } else {
        // A denied self-report drops the self-reported rank if it matched.
        await client.query(
          `update member_belt_status
             set self_reported_rank_key = case when self_reported_rank_key = $2 then null else self_reported_rank_key end,
                 self_reported_at = case when self_reported_rank_key = $2 then null else self_reported_at end,
                 updated_at = now()
           where member_id = $1`,
          [req.member_id, req.to_rank_key],
        );
      }
    });
  } catch (err) {
    rethrowDb(err);
  }

  const system = normalizeSystem(req.belt_system);
  if (decision === 'confirm' && system === 'taekwondo') {
    const canonical = blackBeltCanonical(system, req.to_rank_key);
    if (canonical) await syncBlackBeltClock(pool, req.member_id, canonical, chicagoToday());
  }
  return {
    status: 200,
    body: {
      request: requestView(updated!),
      verifiedRank: decision === 'confirm' && system ? rankView(rankByKey(system, req.to_rank_key)) : null,
    },
  };
}

// ===========================================================================
// Routing
// ===========================================================================

export function isRankPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1') return false;
  // GET /v1/members/:id/rank
  if (method === 'GET' && parts.length === 4 && parts[1] === 'members' && parts[3] === 'rank') return true;
  // POST /v1/members/:id/rank/correct
  if (method === 'POST' && parts.length === 5 && parts[1] === 'members' && parts[3] === 'rank' && parts[4] === 'correct') return true;
  // POST /v1/rank-requests/:id/confirm
  if (method === 'POST' && parts.length === 4 && parts[1] === 'rank-requests' && parts[3] === 'confirm') return true;
  return false;
}

export async function handleRank(ctx: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: RankEnv;
}): Promise<DispatchResult> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const { method, parts } = ctx;
  if (parts[1] === 'members' && parts[3] === 'rank' && method === 'GET') {
    return getMemberRank(ctx.pool, ctx.actor, parts[2]);
  }
  if (parts[1] === 'members' && parts[3] === 'rank' && parts[4] === 'correct') {
    return submitRankCorrection(ctx.pool, ctx.actor, parts[2], ctx.body, ctx.env);
  }
  // /v1/rank-requests/:id/confirm
  return confirmRankChange(ctx.pool, ctx.actor, parts[2], ctx.body, ctx.env);
}
