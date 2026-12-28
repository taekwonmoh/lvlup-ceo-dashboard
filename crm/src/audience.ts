/**
 * Segmented bulk-email backend — the API the recipient picker calls.
 *
 * The owner wants to email GROUPS of students filtered by rank / age / program /
 * location, AND hand-pick individuals, and have each send go FROM that location's
 * email address. This module is the backend for that picker (the approved mock):
 *
 *   - `buildAudienceQuery` / `matchesAudience` — the segment: members matching any
 *     combination of location (required), programs, ranks, and an age window, active
 *     only by default. `buildAudienceQuery` is a pure, parameterized SQL builder;
 *     `matchesAudience` is the pure predicate the unit tests exercise at the age
 *     boundaries so the age math is proven without a database.
 *   - `countAudience` — the live preview count `{ matched, suppressed }`.
 *   - `resolveRecipients` — the picker's basket made concrete: start from the filter
 *     matches, UNION the hand-picked `includeIds` (which may sit OUTSIDE the filter),
 *     minus `excludeIds`, expand each member to its deliverable email(s) via the
 *     shared `resolveEmailRecipients` fan-out (primary + household secondary), and
 *     split into `willSend` vs `suppressed` honoring the hard-suppression store.
 *   - `senderForLocation` — the per-location From/Reply-To (from
 *     `location_email_senders`, else a documented per-brand default).
 *   - `previewBroadcast` — resolve + record a gated `email_broadcasts` row (status
 *     `previewed`, `dry_run` true) with its recipient children, and return the counts.
 *   - `sendBroadcast` — DELIBERATELY a guarded stub. With delivery gated off it
 *     refuses; this build has NO path that puts real email on the wire.
 *
 * DB-free testable: every handler takes a minimal `Sql`/`SqlPool`, so an in-memory
 * query mock stands in for Postgres (see test/audience.test.ts). Consent is honored
 * through `suppressionCheckFor(db, 'email')` — a hard-suppressed address is never in
 * `willSend`. No charge, no new enabling flag: sending reuses the single
 * `AUTOMATION_DELIVERY_ENABLED` gate and that stays `0` in this build.
 */
import { CrmError } from './errors.ts';
import type { Sql, SqlPool } from './query.ts';
import { rethrowDb, isUuid, withTx } from './query.ts';
import { assertFinance, canSeeLocation, platformRoleOf, seesAllSchools, type Actor } from './auth.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { renderStaffMessage, type MergePerson } from './message-merge.ts';
import { findCardPayload } from './card-guard.ts';
import { familyEmailsFor, resolveEmailRecipients } from './automation-run.ts';
import { normalizeSuppressionAddress, suppressedAmong, suppressionCheckFor } from './message-suppressions.ts';
import { isValidEmail, isValidFromAddress, type EmailSender } from './email-send.ts';
import { sendMemberNotice } from './member-notices.ts';
import { currentRankOrder } from './current-rank.ts';

export type DispatchResult = { status: number; body: unknown };

// ---------------------------------------------------------------------------
// Brand + documented default sender
// ---------------------------------------------------------------------------

/** Canonical Go Ninja location ids (shared contract). Everything else is LVLUP. */
const GONINJA_LOC_IDS = new Set(['goninjaW', 'goninjaV']);

export type Brand = 'lvlup' | 'goninja';

export function brandForLocation(locationId: string): Brand {
  return GONINJA_LOC_IDS.has(locationId) ? 'goninja' : 'lvlup';
}

export type LocationSender = {
  locationId: string;
  brand: Brand;
  fromName: string | null;
  fromEmail: string | null;
  replyTo: string | null;
  /** 'stored' = a row in location_email_senders; 'default' = the documented fallback. */
  source: 'stored' | 'default';
  active: boolean;
};

/**
 * The documented per-brand default used when a location has no (active) row in
 * `location_email_senders`. These are PLACEHOLDER display identities only — the
 * actual verified sending identity used at real send time comes from the Resend
 * config (RESEND_FROM* env), and sending is gated off in this build. They give the
 * picker a sensible From to show until a real per-location identity is saved.
 */
export const DEFAULT_LOCATION_SENDER: Record<Brand, { fromName: string; fromEmail: string }> = {
  lvlup: { fromName: 'LVLUP Martial Arts', fromEmail: 'no-reply@lvlupma.com' },
  goninja: { fromName: 'Go Ninja', fromEmail: 'no-reply@goninjama.com' },
};

function defaultSenderFor(locationId: string): LocationSender {
  const brand = brandForLocation(locationId);
  const base = DEFAULT_LOCATION_SENDER[brand];
  return {
    locationId,
    brand,
    fromName: base.fromName,
    fromEmail: base.fromEmail,
    replyTo: null,
    source: 'default',
    active: true,
  };
}

/**
 * The per-location From/Reply-To a bulk send uses. Reads `location_email_senders`;
 * an absent OR inactive OR mis-shaped row falls back to the documented per-brand
 * default. The returned `from_email` is always a valid-looking address.
 */
export async function senderForLocation(db: Sql, locationId: string): Promise<LocationSender> {
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  let rows: Record<string, any>[] = [];
  try {
    const res = await db.query(
      `select location_id, from_name, from_email, reply_to, active
         from location_email_senders
        where location_id = $1`,
      [locationId],
    );
    rows = res.rows;
  } catch (err) {
    rethrowDb(err);
  }
  const row = rows[0];
  if (!row || row.active === false) return defaultSenderFor(locationId);
  const fromEmail = row.from_email == null ? null : String(row.from_email);
  // A stored row with no usable From address falls back to the default From but keeps
  // any stored name/reply-to.
  if (!fromEmail || !isValidFromAddress(fromEmail)) {
    const fallback = defaultSenderFor(locationId);
    return {
      ...fallback,
      fromName: row.from_name == null ? fallback.fromName : String(row.from_name),
      replyTo: row.reply_to == null ? null : String(row.reply_to),
      source: 'default',
    };
  }
  return {
    locationId,
    brand: brandForLocation(locationId),
    fromName: row.from_name == null ? null : String(row.from_name),
    fromEmail,
    replyTo: row.reply_to == null ? null : String(row.reply_to),
    source: 'stored',
    active: true,
  };
}

// ---------------------------------------------------------------------------
// The audience filter — pure predicate + parameterized SQL
// ---------------------------------------------------------------------------

export type AudienceFilter = {
  /** REQUIRED — a bulk send is per-location. */
  location: string;
  /**
   * Match any of these PRIMARY program codes. These are NOT hard-coded to today's
   * values — they are matched as opaque strings against the member's active-membership
   * `program_code`, so when the enum is expanded (Taekwondo / Mini Tigers / Tigers /
   * ADP / Legacy / … — Go Ninja is a separate brand) the filter keeps working with no
   * code change. The picker should source the available values from the data via
   * `audienceOptions()` (GET /v1/audience/options), not a hard-coded list.
   */
  programs?: string[];
  /** Match any of these ranks, each by rank id, rank name, or canonical_id. */
  ranks?: string[];
  /**
   * RESERVED — team / group membership (many-to-many: a student may be on 0..N teams
   * such as Competition Team, Tiger Leaders, Demo Team, Fight Team, ALONGSIDE their
   * primary program). The teams data model is not built yet, so this dimension is not
   * resolvable yet: `assertResolvableFilter` rejects a non-empty `teams` with
   * `teams_not_available` rather than silently over-sending. It lives on the type (and
   * is round-tripped through `audience_json`) so the picker and this filter already
   * speak it; when the `member_teams` table lands, add the join in `buildAudienceQuery`
   * + the predicate in `matchesAudience` and drop the guard — no rewrite.
   */
  teams?: string[];
  /** Inclusive minimum age in whole years at `asOf`. */
  ageMin?: number | null;
  /** Inclusive maximum age in whole years at `asOf`. */
  ageMax?: number | null;
  /** Member status to include; defaults to 'active'. 'any' drops the status filter. */
  status?: string;
};

/**
 * Guard a filter against dimensions that are shaped-but-not-yet-resolvable. Today
 * that is `teams[]` (the team/group data model isn't built): a non-empty `teams`
 * selection is refused with `teams_not_available` so a caller can never silently send
 * to the whole location when it meant "only this team". Drop the `teams` branch here
 * once the join exists.
 */
export function assertResolvableFilter(filter: AudienceFilter): void {
  if (cleanList(filter.teams).length) {
    throw new CrmError(400, 'teams_not_available', 'Filtering by team/group is not available yet.');
  }
}

/** A member row as the segment query returns it (also the shape the pure predicate takes). */
export type AudienceMember = {
  memberId: string;
  familyId: string | null;
  locationId: string;
  birthDate: string | null;
  program: string | null;
  rankId: string | null;
  rankName: string | null;
  rankCanonical: string | null;
  status: string;
};

function cleanList(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of values) {
    const s = String(v ?? '').trim();
    if (s && !seen.has(s)) { seen.add(s); out.push(s); }
  }
  return out;
}

/**
 * Whole years from `birthDate` to `asOf` (both `YYYY-MM-DD`). Pure and calendar-
 * correct: a birthday that has not yet occurred this year counts one fewer. Returns
 * `null` when the birth date is missing or unparseable.
 */
export function computeAge(birthDate: string | null | undefined, asOf: string): number | null {
  if (!birthDate) return null;
  const b = parseYmd(birthDate);
  const a = parseYmd(asOf);
  if (!b || !a) return null;
  let age = a.y - b.y;
  if (a.m < b.m || (a.m === b.m && a.d < b.d)) age -= 1;
  return age;
}

function parseYmd(value: string): { y: number; m: number; d: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value).trim());
  if (!m) return null;
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

/**
 * The pure segment predicate: does this member match the filter at `asOf`? Location
 * is required and always checked. An empty `programs`/`ranks` means "no restriction
 * on that dimension" — a location-only filter matches every active member there.
 * Age bounds are inclusive and use `computeAge`; a member with no birth date is
 * EXCLUDED only when an age bound is set (there is no age to test against).
 */
export function matchesAudience(member: AudienceMember, filter: AudienceFilter, asOf: string): boolean {
  if (member.locationId !== filter.location) return false;

  const status = (filter.status ?? 'active').toLowerCase();
  if (status !== 'any' && member.status !== status) return false;

  const programs = cleanList(filter.programs);
  if (programs.length && !(member.program && programs.includes(member.program))) return false;

  const ranks = cleanList(filter.ranks);
  if (ranks.length) {
    const memberRankKeys = [member.rankId, member.rankName, member.rankCanonical]
      .filter((v): v is string => !!v);
    if (!ranks.some(r => memberRankKeys.includes(r))) return false;
  }

  // TEAMS insertion point (many-to-many): once `AudienceMember` carries `teams: string[]`,
  // add `if (teams.length && !member.teams.some(t => teams.includes(t))) return false;`
  // here. Until the data model exists, `assertResolvableFilter` rejects a teams[] filter
  // upstream, so this predicate never has to guess.

  const ageBounded = filter.ageMin != null || filter.ageMax != null;
  if (ageBounded) {
    const age = computeAge(member.birthDate, asOf);
    if (age == null) return false;
    if (filter.ageMin != null && age < filter.ageMin) return false;
    if (filter.ageMax != null && age > filter.ageMax) return false;
  }
  return true;
}

/**
 * The birth-date cutoffs (as `YYYY-MM-DD`) for an age window at `asOf`, so the SQL
 * filters on `birth_date` directly and stays consistent with `computeAge`:
 *
 *   age >= ageMin  ⟺  birth_date <= (asOf − ageMin years)         [latest]
 *   age <= ageMax  ⟺  birth_date >  (asOf − (ageMax+1) years)     [earliest, strict]
 *
 * Exported for the test to assert the SQL bounds without a database.
 */
export function ageBirthdateBounds(asOf: string, ageMin?: number | null, ageMax?: number | null): {
  latest: string | null;
  earliestExclusive: string | null;
} {
  const a = parseYmd(asOf);
  if (!a) return { latest: null, earliestExclusive: null };
  const fmt = (y: number, m: number, d: number) =>
    `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const latest = ageMin != null ? fmt(a.y - ageMin, a.m, a.d) : null;
  const earliestExclusive = ageMax != null ? fmt(a.y - (ageMax + 1), a.m, a.d) : null;
  return { latest, earliestExclusive };
}

export type BuiltQuery = { text: string; params: unknown[] };

/**
 * Build the parameterized segment query for a filter at `asOf`. Returns every active
 * (or `status`-matched) member at `filter.location` whose program / rank / age match,
 * with the fields needed to resolve email and record a recipient line. Pure: it only
 * assembles SQL + params; it runs nothing.
 *
 * Program is the member's representative active-membership program (most recently
 * started), and rank is the member's latest rank event — the same derivations the
 * rest of the CRM uses. Ranks match on id OR name OR canonical_id.
 */
export function buildAudienceQuery(filter: AudienceFilter, asOf: string): BuiltQuery {
  const params: unknown[] = [];
  const push = (v: unknown) => { params.push(v); return `$${params.length}`; };

  const loc = push(filter.location);
  const where: string[] = [`m.location_id = ${loc}`];

  const status = (filter.status ?? 'active').toLowerCase();
  if (status !== 'any') where.push(`m.status = ${push(status)}::member_status`);

  // plans.program is a Postgres enum (program_code). The lateral below reads it as text, so it can be
  // compared with the text[] parameter. Enum = text has no operator: Postgres refused the query (42883).
  // Text also means a code the enum does not hold finds nobody instead of being an error.
  const programs = cleanList(filter.programs);
  if (programs.length) where.push(`prog.program = any(${push(programs)}::text[])`);

  const ranks = cleanList(filter.ranks);
  if (ranks.length) {
    const p = push(ranks);
    where.push(`(rk.id::text = any(${p}) or rk.name = any(${p}) or rk.canonical_id = any(${p}))`);
  }

  // TEAMS insertion point: when the many-to-many team/group model lands, add a
  //   left join lateral (... member_teams ...) tm on true
  // and a `tm.team = any($n::text[])` clause here. `assertResolvableFilter` refuses a
  // teams[] selection until then, so no over-send can slip through in the meantime.

  const { latest, earliestExclusive } = ageBirthdateBounds(asOf, filter.ageMin, filter.ageMax);
  if (latest != null) where.push(`m.birth_date is not null and m.birth_date <= ${push(latest)}::date`);
  if (earliestExclusive != null) where.push(`m.birth_date is not null and m.birth_date > ${push(earliestExclusive)}::date`);

  const text =
    `select m.id as member_id, m.family_id, m.location_id, m.birth_date, m.status,
            prog.program as program,
            rk.id as rank_id, rk.name as rank_name, rk.canonical_id as rank_canonical
       from members m
       left join lateral (
         select p.program::text as program
           from membership_members mm
           join memberships ms on ms.id = mm.membership_id
           join plans p on p.id = ms.plan_id
          where mm.member_id = m.id and ms.status = 'active'
          order by ms.started_on desc
          limit 1
       ) prog on true
       left join lateral (
         select rk2.id, rk2.name, rk2.canonical_id
           from member_rank_events e
           join ranks rk2 on rk2.id = e.rank_id
          where e.member_id = m.id
          order by ${currentRankOrder('e', 'rk2')}
          limit 1
       ) rk on true
      where ${where.join('\n        and ')}
      order by m.last_name, m.first_name`;

  return { text, params };
}

function rowToMember(r: Record<string, any>): AudienceMember {
  return {
    memberId: String(r.member_id ?? r.id),
    familyId: r.family_id == null ? null : String(r.family_id),
    locationId: String(r.location_id),
    birthDate: r.birth_date == null ? null : String(r.birth_date).slice(0, 10),
    program: r.program == null ? null : String(r.program),
    rankId: r.rank_id == null ? null : String(r.rank_id),
    rankName: r.rank_name == null ? null : String(r.rank_name),
    rankCanonical: r.rank_canonical == null ? null : String(r.rank_canonical),
    status: r.status == null ? 'active' : String(r.status),
  };
}

// ---------------------------------------------------------------------------
// Recipient resolution
// ---------------------------------------------------------------------------

export type RecipientLine = { memberId: string | null; email: string };

export type ResolvedRecipients = {
  /** Distinct members contributing to this send (from filter ∪ includeIds − excludeIds). */
  memberIds: string[];
  /** How many members the filter alone matched (before include/exclude). */
  filterMatched: number;
  /** Addresses that WOULD send (consent-clear), one line per distinct address. */
  willSend: RecipientLine[];
  /** Addresses withheld because the address is hard-suppressed. */
  suppressed: RecipientLine[];
};

export type ResolveInput = {
  filter?: AudienceFilter;
  includeIds?: string[];
  excludeIds?: string[];
  asOf?: string;
};

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function assertMemberIds(ids: string[], field: string): void {
  for (const id of ids) {
    if (!isUuid(id)) throw new CrmError(400, 'bad_id', `${field} must be member uuids.`);
  }
}

/**
 * Resolve the final recipient list for the picker's basket. Starts from the filter
 * matches (if a filter is given), UNIONs the explicit `includeIds` (hand-picked
 * individuals, which may sit OUTSIDE the filter), removes `excludeIds`, expands each
 * member to its deliverable email(s) via the shared primary+secondary fan-out, and
 * splits into `willSend` vs `suppressed` using the hard-suppression store. Addresses
 * are de-duplicated across members (one line per address; the first contributing
 * member is kept), so a shared household inbox is a single recipient.
 *
 * `includeIds` and `excludeIds` are validated as member uuids. A member in both ends
 * up excluded (exclude wins).
 */
export async function resolveRecipients(
  db: Sql,
  actor: Actor,
  input: ResolveInput,
): Promise<ResolvedRecipients> {
  const { members, filterMatched } = await pickMembers(db, actor, input);
  const willSend: RecipientLine[] = [];
  const suppressed: RecipientLine[] = [];
  const seenAddr = new Set<string>();
  const isAddrSuppressed = suppressionCheckFor(db, 'email');

  for (const member of members) {
    let emails: string[] = [];
    try {
      emails = await resolveEmailRecipients(
        db,
        { trigger: 'bulk_broadcast', locationId: member.locationId, memberId: member.memberId, familyId: member.familyId },
        member.familyId,
      );
    } catch (err) {
      rethrowDb(err);
    }
    for (const email of emails) {
      if (!isValidEmail(email)) continue;
      const key = email.trim().toLowerCase();
      if (seenAddr.has(key)) continue;
      seenAddr.add(key);
      const line: RecipientLine = { memberId: member.memberId, email: email.trim() };
      if (await isAddrSuppressed(email)) suppressed.push(line);
      else willSend.push(line);
    }
  }

  return {
    memberIds: members.map(m => m.memberId),
    filterMatched,
    willSend,
    suppressed,
  };
}

/**
 * `resolveRecipients` with a fixed number of queries, however many members there are: the same
 * members, the same lines in the same order, the same split into `willSend` and `suppressed`.
 * The one above asks about each family and each address on its own, which is fine for a handful
 * and too slow for a whole school. The newsletter planner uses this one.
 */
export async function resolveRecipientsTogether(
  db: Sql,
  actor: Actor,
  input: ResolveInput,
): Promise<ResolvedRecipients> {
  const { members, filterMatched } = await pickMembers(db, actor, input);
  let byFamily = new Map<string, string[]>();
  try {
    byFamily = await familyEmailsFor(db, members.map(member => member.familyId).filter((id): id is string => !!id));
  } catch (err) {
    rethrowDb(err);
  }
  const lines: RecipientLine[] = [];
  const seenAddr = new Set<string>();
  for (const member of members) {
    for (const email of (member.familyId && byFamily.get(member.familyId)) || []) {
      if (!isValidEmail(email)) continue;
      const key = email.trim().toLowerCase();
      if (seenAddr.has(key)) continue;
      seenAddr.add(key);
      lines.push({ memberId: member.memberId, email: email.trim() });
    }
  }
  const stopped = await suppressedAmong(db, 'email', lines.map(line => line.email));
  const isStopped = (line: RecipientLine) => {
    const address = normalizeSuppressionAddress('email', line.email);
    return !!address && stopped.has(address);
  };
  return {
    memberIds: members.map(m => m.memberId),
    filterMatched,
    willSend: lines.filter(line => !isStopped(line)),
    suppressed: lines.filter(isStopped),
  };
}

/** Who the filter and the picks name, in the order `resolveRecipients` keeps them. No address is looked up. */
export async function resolveMemberIds(db: Sql, actor: Actor, input: ResolveInput): Promise<string[]> {
  return (await pickMembers(db, actor, input)).members.map(member => member.memberId);
}

/** The members of a basket: the filter's matches, then the picks, without the ones taken out. */
async function pickMembers(
  db: Sql,
  actor: Actor,
  input: ResolveInput,
): Promise<{ members: AudienceMember[]; filterMatched: number }> {
  const asOf = input.asOf && parseYmd(input.asOf) ? input.asOf : todayIso();
  const includeIds = cleanList(input.includeIds);
  const excludeIds = cleanList(input.excludeIds);
  assertMemberIds(includeIds, 'includeIds');
  assertMemberIds(excludeIds, 'excludeIds');

  if (!input.filter && includeIds.length === 0) {
    throw new CrmError(400, 'empty_audience', 'Provide a filter or at least one included member.');
  }

  const byId = new Map<string, AudienceMember>();

  let filterMatched = 0;
  if (input.filter) {
    scopeLocation(actor, input.filter.location);
    assertResolvableFilter(input.filter);
    const built = buildAudienceQuery(input.filter, asOf);
    let rows: Record<string, any>[] = [];
    try {
      rows = (await db.query(built.text, built.params)).rows;
    } catch (err) {
      rethrowDb(err);
    }
    filterMatched = rows.length;
    for (const r of rows) {
      const m = rowToMember(r);
      byId.set(m.memberId, m);
    }
  }

  if (includeIds.length) {
    let rows: Record<string, any>[] = [];
    try {
      rows = (await db.query(
        `select m.id as member_id, m.family_id, m.location_id, m.birth_date, m.status,
                null::text as program, null::text as rank_id, null::text as rank_name, null::text as rank_canonical
           from members m
          where m.id = any($1::uuid[])`,
        [includeIds],
      )).rows;
    } catch (err) {
      rethrowDb(err);
    }
    for (const r of rows) {
      const m = rowToMember(r);
      // A hand-picked member must still be one this actor can see.
      if (!canSeeLocation(actor, m.locationId)) {
        throw new CrmError(404, 'not_found', 'Not found.');
      }
      if (!byId.has(m.memberId)) byId.set(m.memberId, m);
    }
  }

  for (const id of excludeIds) byId.delete(id);

  return { members: [...byId.values()], filterMatched };
}

/** Location scope for an audience filter: a known school this actor can see. */
function scopeLocation(actor: Actor, location: unknown): string {
  const loc = String(location ?? '').trim();
  if (!isLocationId(loc)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (!canSeeLocation(actor, loc)) throw new CrmError(404, 'not_found', 'Not found.');
  return loc;
}

// ---------------------------------------------------------------------------
// Count (live preview)
// ---------------------------------------------------------------------------

/**
 * The live-preview count for a filter: `{ matched, suppressed }`. `matched` is how
 * many members the filter matches; `suppressed` is how many of their resolved
 * addresses are hard-suppressed (and would be skipped). Finance + location scoped.
 */
export async function countAudience(
  pool: Sql,
  actor: Actor,
  filter: AudienceFilter,
  asOf?: string,
): Promise<{ matched: number; suppressed: number }> {
  assertFinance(actor);
  if (findCardPayload(filter as unknown)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. An audience count never charges.');
  }
  scopeLocation(actor, filter.location);
  const resolved = await resolveRecipients(pool, actor, { filter, asOf });
  return { matched: resolved.filterMatched, suppressed: resolved.suppressed.length };
}

// ---------------------------------------------------------------------------
// Preview (record a gated broadcast)
// ---------------------------------------------------------------------------

export type PreviewInput = {
  locationId: string;
  subject: string;
  body?: string;
  filter?: AudienceFilter;
  includeIds?: string[];
  excludeIds?: string[];
  /** Re-preview an existing draft/previewed broadcast in place (UPSERT). */
  broadcastId?: string;
  asOf?: string;
};

async function mergePeopleForMembers(db: Sql, memberIds: string[]): Promise<Map<string, MergePerson>> {
  const out = new Map<string, MergePerson>();
  const ids = memberIds.filter(Boolean);
  if (!ids.length) return out;
  const rows = (await db.query(
    `select m.id, m.first_name, m.last_name, m.preferred_name, m.family_id,
            f.display_name as family_display,
            (select g.last_name
               from guardians g
               join guardian_families gf on gf.guardian_id = g.id
              where gf.family_id = m.family_id
              order by case gf.role when 'payer' then 0 else 1 end, g.created_at
              limit 1) as family_last
       from members m
       left join families f on f.id = m.family_id
      where m.id = any($1::uuid[])`,
    [ids],
  )).rows as Array<Record<string, unknown>>;
  for (const row of rows) {
    const familyLast = String(row.family_last || row.family_display || '').trim();
    out.set(String(row.id), {
      id: String(row.id),
      first: row.first_name == null ? '' : String(row.first_name),
      preferred: row.preferred_name == null ? '' : String(row.preferred_name),
      last: row.last_name == null ? '' : String(row.last_name),
      familyLast,
      name: [row.preferred_name || row.first_name, row.last_name].filter(Boolean).join(' '),
    });
  }
  return out;
}

function assertSubject(raw: unknown): string {
  const subject = String(raw ?? '').trim();
  if (!subject || subject.length > 200) {
    throw new CrmError(400, 'bad_subject', 'Write a subject under 200 characters.');
  }
  return subject;
}

/**
 * Resolve the recipient basket and RECORD it as a gated `email_broadcasts` row
 * (status `previewed`, `dry_run` true) with its recipient children. Idempotent when
 * `broadcastId` names an existing draft/previewed row for this location — the
 * snapshot, counts, and children are replaced in place. Sends NOTHING.
 *
 * Finance + location scoped; rejects a card/phone payload up front. The From is the
 * selected location's identity (`senderForLocation`).
 */
export async function previewBroadcast(
  pool: SqlPool,
  actor: Actor,
  input: PreviewInput,
): Promise<DispatchResult> {
  assertFinance(actor);
  if (findCardPayload(input as unknown)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. A broadcast preview never charges.');
  }
  const locationId = scopeLocation(actor, input.locationId);
  const subject = assertSubject(input.subject);
  // The filter (when present) must target the same school as the broadcast.
  if (input.filter) {
    const filterLoc = scopeLocation(actor, input.filter.location);
    if (filterLoc !== locationId) {
      throw new CrmError(400, 'location_mismatch', 'The audience filter must target the broadcast location.');
    }
  }

  const sender = await senderForLocation(pool, locationId);
  const resolved = await resolveRecipients(pool, actor, {
    filter: input.filter,
    includeIds: input.includeIds,
    excludeIds: input.excludeIds,
    asOf: input.asOf,
  });

  const audience = {
    filter: input.filter ?? null,
    includeIds: cleanList(input.includeIds),
    excludeIds: cleanList(input.excludeIds),
    matched: resolved.filterMatched,
  };

  let broadcast: Record<string, any> | null = null;
  try {
    broadcast = await withTxLocal(pool, async client => {
      let id = input.broadcastId && isUuid(input.broadcastId) ? input.broadcastId : null;
      if (id) {
        const up = await client.query(
          `update email_broadcasts
              set subject = $2, from_name = $3, from_email = $4, reply_to = $5,
                  audience_json = $6::jsonb, recipient_count = $7, suppressed_count = $8,
                  status = 'previewed', dry_run = true, actor = $9, updated_at = now()
            where id = $1 and location_id = $10 and status in ('draft', 'previewed')
          returning id, location_id, subject, from_name, from_email, reply_to, audience_json,
                    recipient_count, suppressed_count, status, dry_run, actor, created_at, updated_at`,
          [id, subject, sender.fromName, sender.fromEmail, sender.replyTo,
            JSON.stringify(audience), resolved.willSend.length, resolved.suppressed.length,
            actor.email, locationId],
        );
        if (!up.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
        broadcast = up.rows[0];
        await client.query(`delete from email_broadcast_recipients where broadcast_id = $1`, [id]);
      } else {
        const ins = await client.query(
          `insert into email_broadcasts
             (location_id, subject, from_name, from_email, reply_to, audience_json,
              recipient_count, suppressed_count, status, dry_run, actor)
           values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, 'previewed', true, $9)
          returning id, location_id, subject, from_name, from_email, reply_to, audience_json,
                    recipient_count, suppressed_count, status, dry_run, actor, created_at, updated_at`,
          [locationId, subject, sender.fromName, sender.fromEmail, sender.replyTo,
            JSON.stringify(audience), resolved.willSend.length, resolved.suppressed.length, actor.email],
        );
        broadcast = ins.rows[0];
        id = String(broadcast.id);
      }
      for (const line of resolved.willSend) {
        await client.query(
          `insert into email_broadcast_recipients (broadcast_id, member_id, email, skip_reason)
           values ($1, $2, $3, null)`,
          [id, line.memberId, line.email],
        );
      }
      for (const line of resolved.suppressed) {
        await client.query(
          `insert into email_broadcast_recipients (broadcast_id, member_id, email, skip_reason)
           values ($1, $2, $3, 'suppressed')`,
          [id, line.memberId, line.email],
        );
      }
      return broadcast;
    });
  } catch (err) {
    rethrowDb(err);
  }

  return {
    status: input.broadcastId ? 200 : 201,
    body: {
      broadcast: publicBroadcast(broadcast!),
      sender,
      willSend: resolved.willSend,
      suppressed: resolved.suppressed,
      counts: {
        matched: resolved.filterMatched,
        members: resolved.memberIds.length,
        willSend: resolved.willSend.length,
        suppressed: resolved.suppressed.length,
      },
      dryRun: true as const,
      sent: false as const,
    },
  };
}

async function withTxLocal<T>(pool: SqlPool, fn: (client: Sql) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (err) {
    try { await client.query('rollback'); } catch { /* original error wins */ }
    throw err;
  } finally {
    client.release?.();
  }
}

function publicBroadcast(row: Record<string, any>) {
  return {
    id: String(row.id),
    locationId: String(row.location_id),
    subject: String(row.subject),
    from: {
      name: row.from_name == null ? null : String(row.from_name),
      email: row.from_email == null ? null : String(row.from_email),
      replyTo: row.reply_to == null ? null : String(row.reply_to),
    },
    audience: row.audience_json ?? {},
    recipientCount: Number(row.recipient_count),
    suppressedCount: Number(row.suppressed_count),
    status: String(row.status),
    dryRun: row.dry_run !== false,
    actor: row.actor == null ? null : String(row.actor),
    createdAt: row.created_at ? String(row.created_at) : null,
    updatedAt: row.updated_at ? String(row.updated_at) : null,
  };
}

// ---------------------------------------------------------------------------
// List / drill
// ---------------------------------------------------------------------------

/** List recent broadcasts the actor can see (owner → all; staff → their schools). */
export async function listBroadcasts(
  pool: Sql,
  actor: Actor,
  opts: { location?: string | null } = {},
): Promise<DispatchResult> {
  assertFinance(actor);
  const owner = seesAllSchools(platformRoleOf(actor));
  const location = opts.location ? scopeLocation(actor, opts.location) : null;
  let rows: Record<string, any>[] = [];
  try {
    rows = (await pool.query(
      `select id, location_id, subject, from_name, from_email, reply_to, audience_json,
              recipient_count, suppressed_count, status, dry_run, actor, created_at, updated_at
         from email_broadcasts
        where ($1::text is null or location_id = $1)
          and ($2 = true or location_id = any($3::text[]))
        order by created_at desc
        limit 100`,
      [location, owner, actor.locationIds],
    )).rows;
  } catch (err) {
    rethrowDb(err);
  }
  return { status: 200, body: { broadcasts: rows.map(publicBroadcast), sent: false } };
}

/** One broadcast with its resolved recipient lines (the picker's drill-in). */
export async function getBroadcast(pool: Sql, actor: Actor, id: string): Promise<DispatchResult> {
  assertFinance(actor);
  if (!isUuid(id)) throw new CrmError(400, 'bad_id', 'Use a uuid.');
  let row: Record<string, any> | undefined;
  let recipients: Record<string, any>[] = [];
  try {
    row = (await pool.query(
      `select id, location_id, subject, from_name, from_email, reply_to, audience_json,
              recipient_count, suppressed_count, status, dry_run, actor, created_at, updated_at
         from email_broadcasts where id = $1`,
      [id],
    )).rows[0];
    if (!row) throw new CrmError(404, 'not_found', 'Not found.');
    if (!canSeeLocation(actor, String(row.location_id))) throw new CrmError(404, 'not_found', 'Not found.');
    recipients = (await pool.query(
      `select member_id, email, skip_reason
         from email_broadcast_recipients where broadcast_id = $1
        order by skip_reason nulls first, email`,
      [id],
    )).rows;
  } catch (err) {
    rethrowDb(err);
  }
  return {
    status: 200,
    body: {
      broadcast: publicBroadcast(row!),
      willSend: recipients.filter(r => r.skip_reason == null)
        .map(r => ({ memberId: r.member_id == null ? null : String(r.member_id), email: String(r.email) })),
      suppressed: recipients.filter(r => r.skip_reason != null)
        .map(r => ({ memberId: r.member_id == null ? null : String(r.member_id), email: String(r.email), reason: String(r.skip_reason) })),
      sent: false,
    },
  };
}

// ---------------------------------------------------------------------------
// Send — a DELIBERATELY guarded stub. This build never puts email on the wire.
// ---------------------------------------------------------------------------

export type SendBroadcastEnv = {
  AUTOMATION_DELIVERY_ENABLED?: string;
  EMAIL_DELIVERY_ENABLED?: string;
  SMS_DELIVERY_ENABLED?: string;
  OUTBOUND_MODE?: string;
  OUTBOUND_ALLOWED_RECIPIENTS?: string;
  OUTBOUND_REDIRECT_EMAIL?: string;
  OUTBOUND_REDIRECT_PHONE?: string;
  CRM_PARKED?: string;
};
export type SendBroadcastDeps = { sender?: EmailSender };

/**
 * Staff broadcast. AUTOMATION_DELIVERY_ENABLED must be on or this refuses.
 * EMAIL_DELIVERY_ENABLED must also be on or the call stays a dry run and does
 * not touch a provider. Each recipient goes through the outbound queue.
 */
export async function sendBroadcast(
  pool: SqlPool,
  actor: Actor,
  input: PreviewInput,
  env: SendBroadcastEnv | undefined,
  deps: SendBroadcastDeps = {},
): Promise<DispatchResult> {
  assertFinance(actor);
  if (env?.AUTOMATION_DELIVERY_ENABLED !== '1') {
    throw new CrmError(403, 'email_delivery_disabled', 'Email delivery is off. AUTOMATION_DELIVERY_ENABLED=1 is required to send.');
  }
  if (env.EMAIL_DELIVERY_ENABLED !== '1') {
    return { status: 200, body: { sent: false, dryRun: true, delivered: 0 } };
  }
  const resolved = await resolveRecipients(pool, actor, input);
  const subject = assertSubject(input.subject);
  const bodyText = String(input.body ?? subject);
  const occurrence = input.broadcastId || input.asOf || 'broadcast';
  const people = await mergePeopleForMembers(pool, resolved.willSend.map(line => line.memberId || '').filter(Boolean));
  let delivered = 0;
  let held = 0;
  for (let i = 0; i < resolved.willSend.length; i++) {
    const line = resolved.willSend[i];
    const person = (line.memberId && people.get(line.memberId)) || { id: line.memberId || '', name: line.email };
    const renderedSubject = renderStaffMessage(subject, person);
    const renderedBody = renderStaffMessage(bodyText, person);
    if (!renderedSubject.ok || !renderedBody.ok) { held += 1; continue; }
    const notice = await sendMemberNotice(env, {
      template: 'broadcast',
      channel: 'email',
      locationId: input.locationId,
      to: line.email,
      entityId: line.memberId || `row-${i}`,
      occurrence,
      memberId: line.memberId,
      requiresAutomation: true,
      fields: { detail: renderedSubject.text },
      renderedOverride: { subject: renderedSubject.text, text: renderedBody.text, textBody: renderedBody.text },
    }, { emailSender: deps.sender });
    if (notice.sent) delivered += 1;
  }
  return { status: 200, body: { sent: delivered > 0, dryRun: false, delivered, held } };
}

// ---------------------------------------------------------------------------
// resolve-segment — live preview count + a bounded sample (persists nothing)
// ---------------------------------------------------------------------------

export type SegmentPreview = {
  counts: { matched: number; members: number; willSend: number; suppressed: number };
  /** The first N would-send lines, for the picker to show a representative preview. */
  sample: RecipientLine[];
  /** The first N withheld (suppressed) lines. */
  suppressedSample: RecipientLine[];
  /** True when the full list is longer than the returned sample. */
  truncated: boolean;
};

const SAMPLE_DEFAULT = 25;
const SAMPLE_MAX = 200;

function clampSample(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return SAMPLE_DEFAULT;
  return Math.min(Math.floor(n), SAMPLE_MAX);
}

/**
 * Resolve a segment (filter ∪ includeIds − excludeIds) to a LIVE preview: the counts
 * plus a bounded recipient `sample`. This is the picker's "who would get this" view —
 * it resolves recipients exactly like a real send would (secondary fan-out, suppression
 * split) but RECORDS NOTHING and sends NOTHING (no broadcast row, no children, no
 * delivery). Finance + location scoped through `resolveRecipients`.
 */
export async function resolveSegment(
  pool: Sql,
  actor: Actor,
  input: ResolveInput & { sampleSize?: number },
): Promise<SegmentPreview> {
  assertFinance(actor);
  if (findCardPayload(input as unknown)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. A segment preview never charges.');
  }
  const sampleSize = clampSample(input.sampleSize);
  const resolved = await resolveRecipients(pool, actor, input);
  return {
    counts: {
      matched: resolved.filterMatched,
      members: resolved.memberIds.length,
      willSend: resolved.willSend.length,
      suppressed: resolved.suppressed.length,
    },
    sample: resolved.willSend.slice(0, sampleSize),
    suppressedSample: resolved.suppressed.slice(0, sampleSize),
    truncated: resolved.willSend.length > sampleSize,
  };
}

// ---------------------------------------------------------------------------
// Individual student search — the picker's "search one, pick, search the next"
// ---------------------------------------------------------------------------

export type StudentSummary = {
  memberId: string;
  familyId: string | null;
  locationId: string;
  firstName: string | null;
  lastName: string | null;
  name: string;
  age: number | null;
  program: string | null;
  rank: { id: string | null; name: string | null; canonical: string | null } | null;
  status: string;
};

const STUDENT_LIMIT_DEFAULT = 25;
const STUDENT_LIMIT_MAX = 100;

function clampLimit(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return STUDENT_LIMIT_DEFAULT;
  return Math.min(Math.floor(n), STUDENT_LIMIT_MAX);
}

/** Escape ILIKE wildcards so a literal `%` / `_` / `\\` in the query is matched literally. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, ch => '\\' + ch);
}

/**
 * The set of schools a search / scope runs over: a single named location (scoped to
 * this actor) when given, otherwise every school the actor can see (all for an owner,
 * their granted schools for staff).
 */
function searchLocationScope(actor: Actor, location: unknown): string[] {
  const raw = String(location ?? '').trim();
  if (raw) return [scopeLocation(actor, raw)];
  if (seesAllSchools(platformRoleOf(actor))) return [...LOCATION_IDS];
  return actor.locationIds.filter(isLocationId);
}

function rowToStudent(r: Record<string, any>, asOf: string): StudentSummary {
  const first = r.first_name == null ? null : String(r.first_name);
  const last = r.last_name == null ? null : String(r.last_name);
  const birthDate = r.birth_date == null ? null : String(r.birth_date).slice(0, 10);
  const rankId = r.rank_id == null ? null : String(r.rank_id);
  const rankName = r.rank_name == null ? null : String(r.rank_name);
  const rankCanonical = r.rank_canonical == null ? null : String(r.rank_canonical);
  return {
    memberId: String(r.member_id ?? r.id),
    familyId: r.family_id == null ? null : String(r.family_id),
    locationId: String(r.location_id),
    firstName: first,
    lastName: last,
    name: [first, last].filter(Boolean).join(' ').trim(),
    age: computeAge(birthDate, asOf),
    program: r.program == null ? null : String(r.program),
    rank: (rankId || rankName || rankCanonical) ? { id: rankId, name: rankName, canonical: rankCanonical } : null,
    status: r.status == null ? 'active' : String(r.status),
  };
}

/**
 * Search individual students by name, scoped to the schools this actor can see. This
 * is the picker's individual lookup — the staffer searches a name, picks matches into a
 * basket, searches the next, and repeats. Finance-scoped; returns student summaries
 * only (no email/phone/card) — deliverable addresses are resolved only at preview time.
 *
 * `status` defaults to active; pass `status: 'any'` to search every status. A member
 * outside the actor's scope is never returned because the query is bounded to the
 * actor's locations.
 */
export async function searchStudents(
  pool: Sql,
  actor: Actor,
  opts: { location?: unknown; q?: unknown; limit?: unknown; status?: unknown; asOf?: string },
): Promise<DispatchResult> {
  assertFinance(actor);
  const locations = searchLocationScope(actor, opts.location);
  const q = String(opts.q ?? '').trim();
  if (q.length < 1) throw new CrmError(400, 'bad_query', 'Type at least one character to search.');
  if (q.length > 100) throw new CrmError(400, 'bad_query', 'Search text is too long.');
  const asOf = opts.asOf && parseYmd(opts.asOf) ? opts.asOf : todayIso();
  const limit = clampLimit(opts.limit);
  const status = (String(opts.status ?? 'active')).toLowerCase();

  // No visible school → nothing to search (empty, not an error).
  if (locations.length === 0) return { status: 200, body: { students: [], sent: false } };

  const params: unknown[] = [];
  const push = (v: unknown) => { params.push(v); return `$${params.length}`; };
  const locParam = push(locations);
  const pattern = push('%' + escapeLike(q) + '%');
  const where: string[] = [`m.location_id = any(${locParam}::text[])`];
  if (status !== 'any') where.push(`m.status = ${push(status)}::member_status`);
  where.push(
    `(m.first_name ilike ${pattern} escape '\\'
       or m.last_name ilike ${pattern} escape '\\'
       or (coalesce(m.first_name, '') || ' ' || coalesce(m.last_name, '')) ilike ${pattern} escape '\\')`,
  );
  const limParam = push(limit);

  const text =
    `select m.id as member_id, m.family_id, m.location_id, m.first_name, m.last_name,
            m.birth_date, m.status,
            prog.program as program,
            rk.id as rank_id, rk.name as rank_name, rk.canonical_id as rank_canonical
       from members m
       left join lateral (
         select p.program
           from membership_members mm
           join memberships ms on ms.id = mm.membership_id
           join plans p on p.id = ms.plan_id
          where mm.member_id = m.id and ms.status = 'active'
          order by ms.started_on desc
          limit 1
       ) prog on true
       left join lateral (
         select rk2.id, rk2.name, rk2.canonical_id
           from member_rank_events e
           join ranks rk2 on rk2.id = e.rank_id
          where e.member_id = m.id
          order by ${currentRankOrder('e', 'rk2')}
          limit 1
       ) rk on true
      where ${where.join('\n        and ')}
      order by m.last_name, m.first_name
      limit ${limParam}`;

  let rows: Record<string, any>[] = [];
  try {
    rows = (await pool.query(text, params)).rows;
  } catch (err) {
    rethrowDb(err);
  }
  return { status: 200, body: { students: rows.map(r => rowToStudent(r, asOf)), sent: false } };
}

// ---------------------------------------------------------------------------
// Saved cross-page recipient basket (email_recipient_baskets, migration 062)
// ---------------------------------------------------------------------------

export type AudienceEnv = SendBroadcastEnv & { EMAIL_BASKETS_ENABLED?: string };

/**
 * Basket WRITES (create / rename / add / remove / delete) are held behind a new feature
 * flag that DEFAULTS OFF, mirroring the comms/automation dry-run posture. Reads and the
 * non-persisting resolve still work; nothing is persisted until EMAIL_BASKETS_ENABLED=1.
 * A basket persists no address and no send, so this flag gates storage, never delivery.
 */
export function basketWritesEnabled(env: AudienceEnv | undefined): boolean {
  return env?.EMAIL_BASKETS_ENABLED === '1';
}

function assertBasketWrites(env: AudienceEnv | undefined): void {
  if (!basketWritesEnabled(env)) {
    throw new CrmError(403, 'baskets_disabled', 'Saving recipient lists is off. EMAIL_BASKETS_ENABLED=1 is required.');
  }
}

const BASKET_ADD_MAX = 500;

function assertBasketName(raw: unknown): string {
  const name = String(raw ?? '').trim();
  if (name.length > 120) throw new CrmError(400, 'bad_name', 'Keep the list name under 120 characters.');
  return name || 'Untitled list';
}

function readBasketNote(raw: unknown): string | null {
  if (raw == null) return null;
  const note = String(raw).trim();
  if (note.length > 1000) throw new CrmError(400, 'bad_note', 'Keep the note under 1000 characters.');
  return note;
}

function publicBasket(row: Record<string, any>, memberIds: string[] = []) {
  return {
    id: String(row.id),
    owner: row.owner == null ? null : String(row.owner),
    locationId: row.location_id == null ? null : String(row.location_id),
    name: String(row.name),
    note: row.note == null ? null : String(row.note),
    memberIds,
    itemCount: memberIds.length,
    createdAt: row.created_at ? String(row.created_at) : null,
    updatedAt: row.updated_at ? String(row.updated_at) : null,
  };
}

const BASKET_SELECT =
  `select id, owner, location_id, name, note, created_at, updated_at from email_recipient_baskets`;

/** Load a basket the actor OWNS (owner-scoped) or a 404. */
async function ownedBasket(db: Sql, actor: Actor, id: string): Promise<Record<string, any>> {
  if (!isUuid(id)) throw new CrmError(400, 'bad_id', 'Use a uuid.');
  let row: Record<string, any> | undefined;
  try {
    row = (await db.query(`${BASKET_SELECT} where id = $1`, [id])).rows[0];
  } catch (err) {
    rethrowDb(err);
  }
  if (!row || String(row.owner) !== actor.email) throw new CrmError(404, 'not_found', 'Not found.');
  return row;
}

async function basketMemberIds(db: Sql, id: string): Promise<string[]> {
  let rows: Record<string, any>[] = [];
  try {
    rows = (await db.query(
      `select member_id from email_recipient_basket_items where basket_id = $1 order by added_at`,
      [id],
    )).rows;
  } catch (err) {
    rethrowDb(err);
  }
  return rows.map(r => String(r.member_id));
}

/** List the baskets this actor owns (most recently touched first). */
export async function listBaskets(pool: Sql, actor: Actor): Promise<DispatchResult> {
  assertFinance(actor);
  let rows: Record<string, any>[] = [];
  try {
    rows = (await pool.query(
      `select b.id, b.owner, b.location_id, b.name, b.note, b.created_at, b.updated_at,
              (select count(*) from email_recipient_basket_items i where i.basket_id = b.id)::int as item_count
         from email_recipient_baskets b
        where b.owner = $1
        order by b.updated_at desc
        limit 100`,
      [actor.email],
    )).rows;
  } catch (err) {
    rethrowDb(err);
  }
  const baskets = rows.map(r => ({
    ...publicBasket(r),
    itemCount: Number(r.item_count ?? 0),
    memberIds: undefined,
  }));
  return { status: 200, body: { baskets, sent: false } };
}

/**
 * Validate member ids and confirm each is a real member in a school this actor can see.
 * Returns the distinct, in-scope member uuids (deduped). A nonexistent or out-of-scope
 * id is refused with 404 — a basket can never accumulate students outside scope.
 */
async function assertVisibleMembers(db: Sql, actor: Actor, ids: string[]): Promise<string[]> {
  const clean = cleanList(ids);
  assertMemberIds(clean, 'memberIds');
  if (clean.length === 0) return [];
  if (clean.length > BASKET_ADD_MAX) {
    throw new CrmError(400, 'too_many', `Add at most ${BASKET_ADD_MAX} students at a time.`);
  }
  let rows: Record<string, any>[] = [];
  try {
    rows = (await db.query(
      `select id, location_id from members where id = any($1::uuid[])`,
      [clean],
    )).rows;
  } catch (err) {
    rethrowDb(err);
  }
  const found = new Map(rows.map(r => [String(r.id), String(r.location_id)]));
  for (const id of clean) {
    const loc = found.get(id);
    if (!loc || !canSeeLocation(actor, loc)) throw new CrmError(404, 'not_found', 'Not found.');
  }
  return clean;
}

/**
 * Create a saved basket, optionally seeded with hand-picked `memberIds`. Owner is the
 * actor; an optional `location` (scoped) is the picker's home school. Gated by
 * EMAIL_BASKETS_ENABLED; persists member ids only — no address, no send.
 */
export async function createBasket(
  pool: SqlPool,
  actor: Actor,
  env: AudienceEnv | undefined,
  input: { name?: unknown; note?: unknown; location?: unknown; memberIds?: unknown },
): Promise<DispatchResult> {
  assertFinance(actor);
  assertBasketWrites(env);
  if (findCardPayload(input as unknown)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. A recipient list stores no payment data.');
  }
  const name = assertBasketName(input.name);
  const note = readBasketNote(input.note);
  const location = (input.location == null || String(input.location).trim() === '')
    ? null
    : scopeLocation(actor, input.location);
  const memberIds = await assertVisibleMembers(pool, actor, input.memberIds as string[]);

  let row: Record<string, any> | null = null;
  try {
    row = await withTx(pool, async client => {
      const ins = await client.query(
        `insert into email_recipient_baskets (owner, location_id, name, note)
         values ($1, $2, $3, $4)
         returning id, owner, location_id, name, note, created_at, updated_at`,
        [actor.email, location, name, note],
      );
      const created = ins.rows[0];
      if (memberIds.length) {
        await client.query(
          `insert into email_recipient_basket_items (basket_id, member_id)
           select $1, unnest($2::uuid[]) on conflict do nothing`,
          [created.id, memberIds],
        );
      }
      return created;
    });
  } catch (err) {
    rethrowDb(err);
  }
  const ids = await basketMemberIds(pool, String(row!.id));
  return { status: 201, body: { basket: publicBasket(row!, ids), sent: false } };
}

/** One basket with its member ids. Owner-scoped. */
export async function getBasket(pool: Sql, actor: Actor, id: string): Promise<DispatchResult> {
  assertFinance(actor);
  const row = await ownedBasket(pool, actor, id);
  const ids = await basketMemberIds(pool, String(row.id));
  return { status: 200, body: { basket: publicBasket(row, ids), sent: false } };
}

/** Rename / re-note / re-home a basket. Owner-scoped, gated. */
export async function updateBasket(
  pool: Sql,
  actor: Actor,
  env: AudienceEnv | undefined,
  id: string,
  input: { name?: unknown; note?: unknown; location?: unknown },
): Promise<DispatchResult> {
  assertFinance(actor);
  assertBasketWrites(env);
  const existing = await ownedBasket(pool, actor, id);
  const hasName = input.name != null;
  const hasNote = input.note !== undefined;
  const hasLoc = input.location !== undefined;
  const name = hasName ? assertBasketName(input.name) : null;
  const note = hasNote ? readBasketNote(input.note) : null;
  const location = hasLoc
    ? (input.location == null || String(input.location).trim() === '' ? null : scopeLocation(actor, input.location))
    : null;
  let row: Record<string, any> | undefined;
  try {
    row = (await pool.query(
      `update email_recipient_baskets
          set name = case when $3 then $4 else name end,
              note = case when $5 then $6 else note end,
              location_id = case when $7 then $8 else location_id end,
              updated_at = now()
        where id = $1 and owner = $2
      returning id, owner, location_id, name, note, created_at, updated_at`,
      [existing.id, actor.email, hasName, name, hasNote, note, hasLoc, location],
    )).rows[0];
  } catch (err) {
    rethrowDb(err);
  }
  if (!row) throw new CrmError(404, 'not_found', 'Not found.');
  const ids = await basketMemberIds(pool, String(row.id));
  return { status: 200, body: { basket: publicBasket(row, ids), sent: false } };
}

/**
 * Add hand-picked members to a basket. The composite PK de-dupes, so picking the same
 * student again — including from a DIFFERENT search page in a separate call — is a
 * no-op and the basket survives across those calls. Owner-scoped + in-scope members
 * only, gated. Returns the full, current basket.
 */
export async function addBasketItems(
  pool: SqlPool,
  actor: Actor,
  env: AudienceEnv | undefined,
  id: string,
  input: { memberIds?: unknown },
): Promise<DispatchResult> {
  assertFinance(actor);
  assertBasketWrites(env);
  if (findCardPayload(input as unknown)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. A recipient list stores no payment data.');
  }
  const basket = await ownedBasket(pool, actor, id);
  const memberIds = await assertVisibleMembers(pool, actor, input.memberIds as string[]);
  if (memberIds.length === 0) throw new CrmError(400, 'empty', 'Pick at least one student to add.');
  try {
    await withTx(pool, async client => {
      await client.query(
        `insert into email_recipient_basket_items (basket_id, member_id)
         select $1, unnest($2::uuid[]) on conflict do nothing`,
        [basket.id, memberIds],
      );
      await client.query(
        `update email_recipient_baskets set updated_at = now() where id = $1`,
        [basket.id],
      );
    });
  } catch (err) {
    rethrowDb(err);
  }
  const ids = await basketMemberIds(pool, String(basket.id));
  return { status: 200, body: { basket: publicBasket(basket, ids), sent: false } };
}

/** Remove one member from a basket. Owner-scoped, gated. */
export async function removeBasketItem(
  pool: Sql,
  actor: Actor,
  env: AudienceEnv | undefined,
  id: string,
  memberId: string,
): Promise<DispatchResult> {
  assertFinance(actor);
  assertBasketWrites(env);
  const basket = await ownedBasket(pool, actor, id);
  if (!isUuid(memberId)) throw new CrmError(400, 'bad_id', 'Use a member uuid.');
  try {
    await pool.query(
      `delete from email_recipient_basket_items where basket_id = $1 and member_id = $2`,
      [basket.id, memberId],
    );
    await pool.query(
      `update email_recipient_baskets set updated_at = now() where id = $1`,
      [basket.id],
    );
  } catch (err) {
    rethrowDb(err);
  }
  const ids = await basketMemberIds(pool, String(basket.id));
  return { status: 200, body: { basket: publicBasket(basket, ids), sent: false } };
}

/** Delete a basket (and its items, by cascade). Owner-scoped, gated. */
export async function deleteBasket(
  pool: Sql,
  actor: Actor,
  env: AudienceEnv | undefined,
  id: string,
): Promise<DispatchResult> {
  assertFinance(actor);
  assertBasketWrites(env);
  const basket = await ownedBasket(pool, actor, id);
  try {
    await pool.query(`delete from email_recipient_baskets where id = $1 and owner = $2`, [basket.id, actor.email]);
  } catch (err) {
    rethrowDb(err);
  }
  return { status: 200, body: { deleted: true, id: String(basket.id), sent: false } };
}

/**
 * Resolve a saved basket to its recipients — the same primary+secondary fan-out and
 * suppression split a real send would use — RECORDING NOTHING and sending NOTHING. The
 * basket's members are the hand-picked `includeIds`; an optional `filter` (scoped) is
 * UNIONed in so the picker can combine a saved list with a segment. Owner-scoped read.
 */
export async function resolveBasket(
  pool: Sql,
  actor: Actor,
  id: string,
  input: { filter?: AudienceFilter; excludeIds?: string[]; asOf?: string; sampleSize?: number } = {},
): Promise<DispatchResult> {
  assertFinance(actor);
  const basket = await ownedBasket(pool, actor, id);
  const memberIds = await basketMemberIds(pool, String(basket.id));
  if (memberIds.length === 0 && !input.filter) {
    return {
      status: 200,
      body: {
        basket: publicBasket(basket, memberIds),
        counts: { matched: 0, members: 0, willSend: 0, suppressed: 0 },
        sample: [], suppressedSample: [], truncated: false, sent: false,
      },
    };
  }
  const preview = await resolveSegment(pool, actor, {
    filter: input.filter,
    includeIds: memberIds,
    excludeIds: input.excludeIds,
    asOf: input.asOf,
    sampleSize: input.sampleSize,
  });
  return { status: 200, body: { basket: publicBasket(basket, memberIds), ...preview, sent: false } };
}

// ---------------------------------------------------------------------------
// HTTP dispatch
// ---------------------------------------------------------------------------

/**
 * Matches the segmented bulk-email routes:
 *   GET  /v1/audience/options?locationId=   — data-driven program/rank options
 *   POST /v1/audience/count                 — filter → { matched, suppressed }
 *   POST /v1/broadcasts/preview             — filter + include/exclude → recipients + gated broadcast
 *   GET  /v1/broadcasts                     — list recent broadcasts
 *   GET  /v1/broadcasts/:id                 — one broadcast + recipient lines
 *   GET  /v1/locations/:id/email-sender     — the per-location From/Reply-To
 * All finance + location scoped. No real send.
 */
export function isAudiencePath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1') return false;
  if (parts[1] === 'audience' && parts[2] === 'options' && parts.length === 3) return method === 'GET';
  if (parts[1] === 'audience' && parts[2] === 'count' && parts.length === 3) return method === 'POST';
  if (parts[1] === 'audience' && parts[2] === 'resolve' && parts.length === 3) return method === 'POST';
  if (parts[1] === 'audience' && parts[2] === 'students' && parts.length === 3) return method === 'GET';
  if (parts[1] === 'audience' && parts[2] === 'baskets') {
    if (parts.length === 3) return method === 'GET' || method === 'POST';
    if (parts.length === 4) return method === 'GET' || method === 'PATCH' || method === 'DELETE';
    if (parts.length === 5 && parts[4] === 'items') return method === 'POST';
    if (parts.length === 5 && parts[4] === 'resolve') return method === 'POST';
    if (parts.length === 6 && parts[4] === 'items') return method === 'DELETE';
    return false;
  }
  if (parts[1] === 'broadcasts') {
    if (parts.length === 2) return method === 'GET';
    if (parts.length === 3 && parts[2] === 'preview') return method === 'POST';
    if (parts.length === 3) return method === 'GET';
    return false;
  }
  if (parts[1] === 'locations' && parts[3] === 'email-sender' && parts.length === 4) return method === 'GET';
  return false;
}

export async function handleAudience(ctx: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env?: AudienceEnv;
}): Promise<DispatchResult> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const { parts, body } = ctx;

  if (parts[1] === 'audience' && parts[2] === 'options') {
    return audienceOptions(ctx.pool, ctx.actor, ctx.search.get('locationId') ?? ctx.search.get('location'));
  }

  if (parts[1] === 'audience' && parts[2] === 'count') {
    const filter = readFilter(body.filter ?? body);
    return { status: 200, body: { ...(await countAudience(ctx.pool, ctx.actor, filter, readAsOf(body))), sent: false } };
  }

  if (parts[1] === 'audience' && parts[2] === 'resolve') {
    const preview = await resolveSegment(ctx.pool, ctx.actor, {
      filter: body.filter ? readFilter(body.filter) : undefined,
      includeIds: cleanList(body.includeIds),
      excludeIds: cleanList(body.excludeIds),
      asOf: readAsOf(body),
      sampleSize: body.sampleSize == null ? undefined : Number(body.sampleSize),
    });
    return { status: 200, body: { ...preview, sent: false } };
  }

  if (parts[1] === 'audience' && parts[2] === 'students') {
    return searchStudents(ctx.pool, ctx.actor, {
      location: ctx.search.get('locationId') ?? ctx.search.get('location'),
      q: ctx.search.get('q') ?? ctx.search.get('query'),
      limit: ctx.search.get('limit'),
      status: ctx.search.get('status'),
      asOf: ctx.search.get('asOf') ?? undefined,
    });
  }

  if (parts[1] === 'audience' && parts[2] === 'baskets') {
    return handleBasket({ method: ctx.method, parts, actor: ctx.actor, body, pool: ctx.pool, env: ctx.env });
  }

  if (parts[1] === 'broadcasts' && parts[2] === 'preview') {
    return previewBroadcast(ctx.pool, ctx.actor, {
      locationId: String(body.locationId ?? body.location ?? ''),
      subject: String(body.subject ?? ''),
      body: body.body == null ? undefined : String(body.body),
      filter: body.filter ? readFilter(body.filter) : undefined,
      includeIds: cleanList(body.includeIds),
      excludeIds: cleanList(body.excludeIds),
      broadcastId: body.broadcastId ? String(body.broadcastId) : undefined,
      asOf: readAsOf(body),
    });
  }

  if (parts[1] === 'broadcasts' && parts.length === 2) {
    return listBroadcasts(ctx.pool, ctx.actor, { location: ctx.search.get('locationId') ?? ctx.search.get('location') });
  }

  if (parts[1] === 'broadcasts' && parts.length === 3) {
    return getBroadcast(ctx.pool, ctx.actor, parts[2]);
  }

  if (parts[1] === 'locations' && parts[3] === 'email-sender') {
    const locationId = scopeLocation(ctx.actor, parts[2]);
    assertFinance(ctx.actor);
    return { status: 200, body: { sender: await senderForLocation(ctx.pool, locationId), sent: false } };
  }

  throw new CrmError(404, 'not_found', 'Not found.');
}

/** Dispatch the saved-basket routes under /v1/audience/baskets. Actor is non-null here. */
async function handleBasket(ctx: {
  method: string;
  parts: string[];
  actor: Actor;
  body: Record<string, unknown>;
  pool: SqlPool;
  env?: AudienceEnv;
}): Promise<DispatchResult> {
  const { method, parts, actor, body, pool, env } = ctx;

  // /v1/audience/baskets
  if (parts.length === 3) {
    if (method === 'GET') return listBaskets(pool, actor);
    return createBasket(pool, actor, env, {
      name: body.name,
      note: body.note,
      location: body.location ?? body.locationId,
      memberIds: body.memberIds ?? body.includeIds,
    });
  }

  const id = parts[3];

  // /v1/audience/baskets/:id/items  and  /v1/audience/baskets/:id/resolve
  if (parts.length === 5 && parts[4] === 'items') {
    return addBasketItems(pool, actor, env, id, { memberIds: body.memberIds ?? body.includeIds });
  }
  if (parts.length === 5 && parts[4] === 'resolve') {
    return resolveBasket(pool, actor, id, {
      filter: body.filter ? readFilter(body.filter) : undefined,
      excludeIds: cleanList(body.excludeIds),
      asOf: readAsOf(body),
      sampleSize: body.sampleSize == null ? undefined : Number(body.sampleSize),
    });
  }

  // /v1/audience/baskets/:id/items/:memberId
  if (parts.length === 6 && parts[4] === 'items') {
    return removeBasketItem(pool, actor, env, id, parts[5]);
  }

  // /v1/audience/baskets/:id
  if (parts.length === 4) {
    if (method === 'GET') return getBasket(pool, actor, id);
    if (method === 'PATCH') {
      return updateBasket(pool, actor, env, id, { name: body.name, note: body.note, location: body.location ?? body.locationId });
    }
    if (method === 'DELETE') return deleteBasket(pool, actor, env, id);
  }

  throw new CrmError(404, 'not_found', 'Not found.');
}

function readAsOf(body: Record<string, unknown>): string | undefined {
  const raw = body.asOf ?? body.as_of;
  return raw == null ? undefined : String(raw);
}

/** Parse an untrusted filter body into an AudienceFilter (location required). */
export function readFilter(raw: unknown): AudienceFilter {
  const b = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
  const location = String(b.location ?? b.locationId ?? b.location_id ?? '').trim();
  const num = (v: unknown): number | null => {
    if (v == null || v === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 120) throw new CrmError(400, 'bad_age', 'Ages must be 0–120.');
    return Math.floor(n);
  };
  return {
    location,
    programs: cleanList(b.programs),
    ranks: cleanList(b.ranks),
    // Round-tripped so the picker and filter already speak `teams`; refused by
    // assertResolvableFilter until the team data model lands (see AudienceFilter).
    teams: cleanList(b.teams ?? b.groups),
    ageMin: num(b.ageMin ?? b.age_min),
    ageMax: num(b.ageMax ?? b.age_max),
    status: b.status == null ? 'active' : String(b.status),
  };
}

/**
 * Data-driven filter options for the picker at a location: the PRIMARY programs and
 * the ranks that are actually present among the location's active members, read from
 * the data — never a hard-coded enum list, so an expanded `program_code` enum (ADP,
 * Legacy, …) shows up automatically. `teams` is returned as an empty, `available:
 * false` dimension until the team data model is built (the shape the picker renders
 * a disabled "Teams" section from).
 */
export async function audienceOptions(
  pool: Sql,
  actor: Actor,
  location: unknown,
): Promise<DispatchResult> {
  assertFinance(actor);
  const locationId = scopeLocation(actor, location);
  let programs: string[] = [];
  let ranks: { id: string; name: string | null; canonical: string | null }[] = [];
  try {
    programs = (await pool.query(
      `select distinct p.program::text as program
         from members m
         join membership_members mm on mm.member_id = m.id
         join memberships ms on ms.id = mm.membership_id
         join plans p on p.id = ms.plan_id
        where m.location_id = $1 and m.status = 'active' and ms.status = 'active'
        order by 1`,
      [locationId],
    )).rows.map(r => String(r.program));
    ranks = (await pool.query(
      `select distinct rk.id::text as id, rk.name, rk.canonical_id
         from members m
         join lateral (
           select rk2.id, rk2.name, rk2.canonical_id
             from member_rank_events e
             join ranks rk2 on rk2.id = e.rank_id
            where e.member_id = m.id
            order by ${currentRankOrder('e', 'rk2')}
            limit 1
         ) rk on true
        where m.location_id = $1 and m.status = 'active'
        order by rk.name`,
      [locationId],
    )).rows.map(r => ({
      id: String(r.id),
      name: r.name == null ? null : String(r.name),
      canonical: r.canonical_id == null ? null : String(r.canonical_id),
    }));
  } catch (err) {
    rethrowDb(err);
  }
  return {
    status: 200,
    body: {
      locationId,
      programs,
      ranks,
      // Reserved pluggable dimension — not resolvable until the team data model ships.
      teams: { available: false, values: [] as string[] },
      sent: false,
    },
  };
}
