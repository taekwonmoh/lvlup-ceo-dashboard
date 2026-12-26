/**
 * Waiver coverage / compliance report (leg-waiver). The go-live PROOF layer over
 * the existing waiver library (migration 026): before the cutover we must be able
 * to show that every ACTIVE member has a CURRENT, VALID signed membership waiver —
 * and surface exactly who is MISSING one or who signed an older version that now
 * requires a re-sign.
 *
 * It does NOT rebuild the waiver engine. The templates, versioned bodies
 * (`waiver_template_versions`, with `require_resign`), attachment rules
 * (`waiver_rules` by `subject_kind`/brand/location), per-member overrides
 * (`waiver_item_overrides`), and signed copies (every table waiver-signatures.ts
 * reads) already exist. This is a READ-ONLY report over that data plus, for the
 * owner's cutover/par-signoff, an optional point-in-time attestation snapshot.
 *
 * Classification, per active member, over the membership waiver template(s) that
 * apply to them (from `waiver_rules` where subject_kind='membership', honoring
 * brand + location + any per-member add/remove overrides):
 *   - covered       — a valid signature on the CURRENT version of every applicable
 *                     template.
 *   - missing       — no signature at all for an applicable template.
 *   - needs_resign  — signed an OLDER version, and a newer version up to the current
 *                     one is flagged require_resign (the new text demands a re-sign).
 *   - not_applicable— no membership waiver template applies (a config gap, surfaced
 *                     separately so it never inflates "covered").
 *
 * SAFETY: this module only READS. It writes NO signature, charges NO card, calls NO
 * gateway, flips NO gate, and adds NO feature flag. `evaluateCoverage` is pure
 * (library + members in, verdict out). `getCoverageReport` runs plain SELECTs.
 * `recordCoverageSnapshot` writes ONLY its own additive table
 * (waiver_coverage_snapshots, migration 049) — a review record, never a signature.
 * Every write rejects a card/phone payload up front via findCardPayload.
 */
import { assertFinance, canSeeLocation, platformRoleOf, seesAllSchools, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { brandForLocation } from './events.ts';
import { findCardPayload } from './card-guard.ts';
import { CrmError } from './errors.ts';
import { rethrowDb, type Sql, type SqlPool } from './query.ts';
import { loadMembershipSignatures } from './waiver-signatures.ts';

// --- shared shapes ---------------------------------------------------------

export type Brand = 'lvlup' | 'goninja';
export type CoverageStatus = 'covered' | 'missing' | 'needs_resign' | 'not_applicable';

/** One active member to evaluate. `subjectType` is the waiver-rule subject type the
 *  member's program maps to (e.g. 'tkd', 'mini_tigers', 'goninja'); the DB handler
 *  resolves it (see `subjectTypeFor`). */
export type CoverageMember = {
  id: string;
  locationId: string;
  brand: Brand;
  subjectType: string;
};

/** A membership attachment rule: which template applies for a subject type, scoped
 *  by brand ('' = any) and location (null = any). Only `required` rules drive the
 *  must-sign set. */
export type CoverageRule = {
  subjectKind: string;
  subjectType: string;
  templateCode: string;
  locationId: string | null;
  brand: '' | 'lvlup' | 'goninja';
  required: boolean;
};

/** A published template version. The CURRENT version is the highest version_number
 *  for a template code. */
export type CoverageVersion = {
  templateCode: string;
  versionId: string;
  versionNumber: number;
  requireResign: boolean;
  published: boolean;
  /** Empty or missing means the shared wording used by every school without its own. */
  locationId?: string | null;
};

/** A signed copy, keyed to the member (subject_id) and the exact version signed. */
export type CoverageSignature = {
  memberId: string;
  templateCode: string;
  versionId: string;
  versionNumber: number;
};

/** A per-member override that adds or removes a template from the applicable set. */
export type CoverageOverride = {
  subjectKind: string;
  subjectId: string;
  templateCode: string;
  mode: 'add' | 'remove';
};

export type CoverageInput = {
  members: CoverageMember[];
  rules: CoverageRule[];
  templateVersions: CoverageVersion[];
  signatures: CoverageSignature[];
  overrides?: CoverageOverride[];
};

/** Per-template result inside a member row. */
export type MemberTemplateResult = {
  templateCode: string;
  /** The current (highest) published version, or null if the template has none. */
  currentVersionId: string | null;
  currentVersionNumber: number | null;
  /** The highest version the member signed for this template, or null if unsigned. */
  signedVersionNumber: number | null;
  status: CoverageStatus;
};

export type MemberCoverage = {
  memberId: string;
  locationId: string;
  brand: Brand;
  subjectType: string;
  status: CoverageStatus;
  requiredTemplateCodes: string[];
  templates: MemberTemplateResult[];
};

export type CoverageCounts = {
  covered: number;
  missing: number;
  needsResign: number;
  notApplicable: number;
  total: number;
};

export type LocationCoverage = CoverageCounts & { locationId: string };

export type CoverageReport = {
  generatedAt: string;
  /** This report only reads; it never signs, charges, or flips a gate. */
  readOnly: true;
  live: false;
  scope: { brand: Brand | null; locationId: string | null };
  counts: CoverageCounts;
  byLocation: LocationCoverage[];
  members: MemberCoverage[];
};

// --- pure evaluation -------------------------------------------------------

function blankCounts(): CoverageCounts {
  return { covered: 0, missing: 0, needsResign: 0, notApplicable: 0, total: 0 };
}

function tallyInto(counts: CoverageCounts, status: CoverageStatus): void {
  counts.total += 1;
  if (status === 'covered') counts.covered += 1;
  else if (status === 'missing') counts.missing += 1;
  else if (status === 'needs_resign') counts.needsResign += 1;
  else counts.notApplicable += 1;
}

function schoolOf(version: CoverageVersion): string {
  return version.locationId ? String(version.locationId) : '';
}

/** Published versions this school signs: its own wording when it has some, otherwise the shared wording. */
function versionsForSchool(versions: CoverageVersion[], templateCode: string, locationId: string): CoverageVersion[] {
  const published = versions.filter(v => v.published && v.templateCode === templateCode);
  const own = published.filter(v => schoolOf(v) === locationId);
  return own.length ? own : published.filter(v => !schoolOf(v));
}

function currentForSchool(versions: CoverageVersion[], templateCode: string, locationId: string): CoverageVersion | null {
  const rows = versionsForSchool(versions, templateCode, locationId);
  let current: CoverageVersion | null = null;
  for (const v of rows) {
    if (!current || v.versionNumber > current.versionNumber) current = v;
  }
  return current;
}

/** This school's own signature beats a shared one. Version numbers restart per school, so they are not compared across schools. */
function latestSignature(
  sigs: CoverageSignature[],
  versionById: Map<string, CoverageVersion>,
  locationId: string,
): CoverageVersion | null {
  let best: CoverageVersion | null = null;
  let bestScope = -1;
  for (const sig of sigs) {
    const row = versionById.get(sig.versionId);
    if (!row) continue;
    const scope = schoolOf(row) === locationId ? 2 : schoolOf(row) ? 0 : 1;
    if (!best || scope > bestScope || (scope === bestScope && row.versionNumber > best.versionNumber)) {
      best = row;
      bestScope = scope;
    }
  }
  return best;
}

/** A later published version in this school's chain, including the first school wording after a shared signature. */
function versionIsAfter(candidate: CoverageVersion, signed: CoverageVersion | null, signedNumber: number): boolean {
  if (!signed) return candidate.versionNumber > signedNumber;
  const signedSchool = schoolOf(signed);
  const candidateSchool = schoolOf(candidate);
  if (signedSchool && candidateSchool === signedSchool) return candidate.versionNumber > signed.versionNumber;
  if (!signedSchool && candidateSchool) return true;
  if (!signedSchool && !candidateSchool) return candidate.versionNumber > signed.versionNumber;
  return false;
}

/** A rule applies to a member when its subject type matches and its brand/location
 *  scope either matches or is the wildcard. */
function ruleApplies(rule: CoverageRule, member: CoverageMember): boolean {
  if (rule.subjectKind !== 'membership') return false;
  if (rule.subjectType !== member.subjectType) return false;
  if (rule.brand !== '' && rule.brand !== member.brand) return false;
  if (rule.locationId !== null && rule.locationId !== member.locationId) return false;
  return true;
}

/**
 * Evaluate waiver coverage. PURE: the waiver library and the active members go in,
 * the per-member classification and the rollups come out — no DB, no clock beyond
 * the injected `generatedAt`, nothing written.
 *
 * For each member it builds the set of applicable membership templates (required
 * matching rules, then the member's own add/remove overrides), finds each
 * template's current version, and classifies the member against the versions they
 * signed. A member needs a re-sign when they signed an older version and any version
 * newer than theirs — up to and including the current one — is flagged
 * require_resign. A member with no applicable template is `not_applicable` (counted
 * on its own, never folded into "covered").
 */
export function evaluateCoverage(input: CoverageInput, opts: { generatedAt?: string } = {}): CoverageReport {
  const versionById = new Map(input.templateVersions.map(v => [v.versionId, v]));

  // Signatures grouped by (member, template).
  const sigsByMemberTemplate = new Map<string, CoverageSignature[]>();
  for (const s of input.signatures) {
    const key = `${s.memberId}\u0000${s.templateCode}`;
    (sigsByMemberTemplate.get(key) ?? sigsByMemberTemplate.set(key, []).get(key)!).push(s);
  }

  // Overrides grouped by member.
  const overridesByMember = new Map<string, CoverageOverride[]>();
  for (const o of input.overrides ?? []) {
    if (o.subjectKind !== 'membership') continue;
    (overridesByMember.get(o.subjectId) ?? overridesByMember.set(o.subjectId, []).get(o.subjectId)!).push(o);
  }

  const counts = blankCounts();
  const byLocation = new Map<string, LocationCoverage>();
  const members: MemberCoverage[] = [];

  for (const member of input.members) {
    // Applicable template set: required matching rules, then the member's overrides.
    const applicable = new Set<string>();
    for (const rule of input.rules) {
      if (rule.required && ruleApplies(rule, member)) applicable.add(rule.templateCode);
    }
    for (const o of overridesByMember.get(member.id) ?? []) {
      if (o.mode === 'add') applicable.add(o.templateCode);
      else applicable.delete(o.templateCode);
    }

    const templates: MemberTemplateResult[] = [];
    for (const templateCode of [...applicable].sort()) {
      const cur = currentForSchool(input.templateVersions, templateCode, member.locationId);
      const sigs = sigsByMemberTemplate.get(`${member.id}\u0000${templateCode}`) ?? [];
      const signedRow = latestSignature(sigs, versionById, member.locationId);
      const signedVersionNumber = signedRow ? signedRow.versionNumber : (sigs.length ? Math.max(...sigs.map(s => s.versionNumber)) : null);

      let status: CoverageStatus;
      if (!cur) {
        // The applicable template has no published version to sign against — there is
        // nothing to require, so it is not a coverage gap for this member.
        status = 'not_applicable';
      } else if (signedVersionNumber === null) {
        status = 'missing';
      } else if (signedRow && signedRow.versionId === cur.versionId) {
        status = 'covered';
      } else if (!signedRow && signedVersionNumber >= cur.versionNumber && !schoolOf(cur)) {
        status = 'covered';
      } else {
        // Signed an older version. A re-sign is required when any newer published
        // version in this school's chain is flagged require_resign.
        const later = versionsForSchool(input.templateVersions, templateCode, member.locationId)
          .filter(v => versionIsAfter(v, signedRow, signedVersionNumber));
        status = later.some(v => v.requireResign) ? 'needs_resign' : 'covered';
      }

      templates.push({
        templateCode,
        currentVersionId: cur ? cur.versionId : null,
        currentVersionNumber: cur ? cur.versionNumber : null,
        signedVersionNumber,
        status,
      });
    }

    // Member-level status: worst wins (missing > needs_resign > covered). If no
    // template has a real requirement, the member is not_applicable.
    const realTemplates = templates.filter(t => t.status !== 'not_applicable');
    let memberStatus: CoverageStatus;
    if (realTemplates.length === 0) memberStatus = 'not_applicable';
    else if (realTemplates.some(t => t.status === 'missing')) memberStatus = 'missing';
    else if (realTemplates.some(t => t.status === 'needs_resign')) memberStatus = 'needs_resign';
    else memberStatus = 'covered';

    members.push({
      memberId: member.id,
      locationId: member.locationId,
      brand: member.brand,
      subjectType: member.subjectType,
      status: memberStatus,
      requiredTemplateCodes: [...applicable].sort(),
      templates,
    });

    tallyInto(counts, memberStatus);
    const loc = byLocation.get(member.locationId)
      ?? byLocation.set(member.locationId, { locationId: member.locationId, ...blankCounts() }).get(member.locationId)!;
    tallyInto(loc, memberStatus);
  }

  return {
    generatedAt: opts.generatedAt || new Date().toISOString(),
    readOnly: true,
    live: false,
    scope: { brand: null, locationId: null },
    counts,
    byLocation: [...byLocation.values()].sort((a, b) => (a.locationId < b.locationId ? -1 : a.locationId > b.locationId ? 1 : 0)),
    members,
  };
}

// --- program -> waiver subject type ---------------------------------------

/**
 * Map a member's brand + membership program onto the waiver-rule subject type. The
 * waiver rules key on the engine's subject types ('tkd', 'mini_tigers', 'goninja',
 * ...), not the program_code enum, so this is the defined crosswalk the report uses.
 * A Go Ninja member always maps to the 'goninja' subject; an LVLUP member maps by
 * program, defaulting to 'tkd' (the general LVLUP membership waiver) when the
 * program is unknown or absent.
 */
const PROGRAM_SUBJECT_TYPE: Record<string, string> = {
  taekwondo: 'tkd',
  tigers: 'tkd',
  leadership: 'tkd',
  mini_tigers: 'mini_tigers',
  goninja: 'goninja',
};

export function subjectTypeFor(brand: Brand, program: string | null): string {
  if (brand === 'goninja') return 'goninja';
  const key = String(program || '').trim();
  return PROGRAM_SUBJECT_TYPE[key] || 'tkd';
}

// --- read-only DB handler --------------------------------------------------

type DispatchResult = { status: number; body: unknown };

/** Normalize an optional location filter, enforcing visibility. Omitted → all
 *  schools, which needs full-school access. */
function readLocationScope(actor: Actor, raw: unknown): string | null {
  const loc = raw == null || String(raw).trim() === '' ? null : String(raw).trim();
  if (loc !== null) {
    if (!isLocationId(loc)) throw new CrmError(400, 'bad_location', 'Unknown school.');
    if (!canSeeLocation(actor, loc)) throw new CrmError(404, 'not_found', 'Not found.');
  } else if (!seesAllSchools(platformRoleOf(actor))) {
    throw new CrmError(403, 'forbidden', 'An all-schools coverage view needs full-school access.');
  }
  return loc;
}

function readBrandScope(raw: unknown): Brand | null {
  const b = raw == null || String(raw).trim() === '' ? null : String(raw).trim();
  if (b === null) return null;
  if (b !== 'lvlup' && b !== 'goninja') throw new CrmError(400, 'bad_brand', 'Unknown brand.');
  return b;
}

/**
 * Read the waiver library + the in-scope active members and their signatures, all
 * via plain SELECTs. READ-ONLY: no transaction, nothing written. The caller passes a
 * pool/client; this never opens one of its own.
 */
export async function loadCoverageInput(
  client: Sql,
  location: string | null,
  brand: Brand | null,
  /** Only this person, whatever their status. */
  memberId: string | null = null,
): Promise<CoverageInput> {
  // Active members in scope, each with its home brand and a representative active
  // membership program (most recently started).
  const memberRows = await client.query(
    `select m.id,
            m.location_id,
            l.brand,
            (select p.program
               from membership_members mm
               join memberships ms on ms.id = mm.membership_id
               join plans p on p.id = ms.plan_id
              where mm.member_id = m.id and ms.status = 'active'
              order by ms.started_on desc
              limit 1) as program
       from members m
       join locations l on l.id = m.location_id
      where (m.status = 'active' or $3::uuid is not null)
        and ($1::text is null or m.location_id = $1)
        and ($2::text is null or l.brand = $2::brand_code)
        and ($3::uuid is null or m.id = $3)`,
    [location, brand, memberId],
  );
  const members: CoverageMember[] = memberRows.rows.map(r => {
    const b = brandForLocation(String(r.location_id));
    return {
      id: String(r.id),
      locationId: String(r.location_id),
      brand: b,
      subjectType: subjectTypeFor(b, r.program == null ? null : String(r.program)),
    };
  });
  const memberIds = new Set(members.map(m => m.id));

  const ruleRows = await client.query(
    `select subject_kind, subject_type, template_code, location_id, brand, required
       from waiver_rules
      where subject_kind = 'membership'`,
  );
  const rules: CoverageRule[] = ruleRows.rows.map(r => ({
    subjectKind: String(r.subject_kind),
    subjectType: String(r.subject_type),
    templateCode: String(r.template_code),
    locationId: r.location_id == null ? null : String(r.location_id),
    brand: (r.brand === 'lvlup' || r.brand === 'goninja') ? r.brand : '',
    required: r.required !== false,
  }));

  const versionRows = await client.query(
    `select template_code, id as version_id, version_number, require_resign, published, location_id
       from waiver_template_versions
      where published = true`,
  );
  const templateVersions: CoverageVersion[] = versionRows.rows.map(r => ({
    templateCode: String(r.template_code),
    versionId: String(r.version_id),
    versionNumber: Number(r.version_number),
    requireResign: r.require_resign === true,
    published: r.published !== false,
    locationId: r.location_id == null ? null : String(r.location_id),
  }));

  const signatures: CoverageSignature[] = (await loadMembershipSignatures(client, templateVersions, memberId))
    .filter(row => memberIds.has(row.memberId));

  const overrideRows = await client.query(
    `select subject_kind, subject_id, template_code, mode
       from waiver_item_overrides
      where subject_kind = 'membership'`,
  );
  const overrides: CoverageOverride[] = overrideRows.rows
    .filter(r => memberIds.has(String(r.subject_id)))
    .map(r => ({
      subjectKind: String(r.subject_kind),
      subjectId: String(r.subject_id),
      templateCode: String(r.template_code),
      mode: r.mode === 'add' ? 'add' : 'remove',
    }));

  return { members, rules, templateVersions, signatures, overrides };
}

/**
 * GET /v1/waivers/coverage — the waiver coverage / compliance report for a scope.
 * Finance-scoped (compliance data; an all-schools view needs full-school access).
 * READ-ONLY: it never signs, charges, or flips a gate.
 */
export async function getCoverageReport(
  pool: SqlPool,
  actor: Actor,
  opts: { brand?: unknown; location?: unknown },
  clock: { generatedAt?: string } = {},
): Promise<DispatchResult> {
  assertFinance(actor);
  if (findCardPayload(opts as Record<string, unknown>)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. The coverage report never charges.');
  }
  const location = readLocationScope(actor, opts.location);
  const brand = readBrandScope(opts.brand);

  const input = await loadCoverageInput(pool, location, brand);
  const report = evaluateCoverage(input, clock);
  return {
    status: 200,
    body: { ...report, scope: { brand, locationId: location } },
  };
}

/**
 * POST /v1/waivers/coverage/snapshot — recompute coverage for a scope and UPSERT a
 * point-in-time attestation into `waiver_coverage_snapshots`, so the cutover /
 * par-signoff can cite "as of <date>, N members covered, M missing". Finance-scoped.
 * It writes ONLY that additive review table — no signature, no charge, no gate — and
 * rejects a card/phone payload up front. Keyed on (scope, taken_on) so re-attesting
 * the same scope on the same day replaces rather than duplicates.
 */
export async function recordCoverageSnapshot(
  pool: SqlPool,
  actor: Actor,
  body: Record<string, unknown>,
  clock: { generatedAt?: string; takenOn?: string } = {},
): Promise<DispatchResult> {
  assertFinance(actor);
  if (findCardPayload(body)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. A coverage snapshot never charges.');
  }
  const location = readLocationScope(actor, body.locationId);
  const brand = readBrandScope(body.brand);
  const takenOn = clock.takenOn || (clock.generatedAt ? clock.generatedAt.slice(0, 10) : new Date().toISOString().slice(0, 10));

  const input = await loadCoverageInput(pool, location, brand);
  const report = evaluateCoverage(input, clock);
  const c = report.counts;

  let row: Record<string, any> | null = null;
  let updated = false;
  try {
    const up = await pool.query(
      `insert into waiver_coverage_snapshots
         (taken_on, scope_location, scope_brand, covered, missing, needs_resign, not_applicable, total, prepared_by)
       values ($1::date, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict (taken_on, coalesce(scope_location, '__all__'), coalesce(scope_brand, ''))
         do update set covered = excluded.covered,
                       missing = excluded.missing,
                       needs_resign = excluded.needs_resign,
                       not_applicable = excluded.not_applicable,
                       total = excluded.total,
                       prepared_by = excluded.prepared_by,
                       updated_at = now()
       returning id, taken_on, scope_location, scope_brand, covered, missing, needs_resign,
                 not_applicable, total, prepared_by, created_at, updated_at, (xmax <> 0) as updated`,
      [takenOn, location, brand, c.covered, c.missing, c.needsResign, c.notApplicable, c.total, actor.email],
    );
    row = up.rows[0];
    updated = Boolean(row?.updated);
  } catch (err) {
    rethrowDb(err);
  }

  return {
    status: updated ? 200 : 201,
    body: {
      id: String(row!.id),
      takenOn: String(row!.taken_on),
      scope: {
        brand: row!.scope_brand ? String(row!.scope_brand) : null,
        locationId: row!.scope_location ? String(row!.scope_location) : null,
      },
      counts: {
        covered: Number(row!.covered),
        missing: Number(row!.missing),
        needsResign: Number(row!.needs_resign),
        notApplicable: Number(row!.not_applicable),
        total: Number(row!.total),
      },
      preparedBy: row!.prepared_by == null ? null : String(row!.prepared_by),
      createdAt: row!.created_at ? String(row!.created_at) : null,
      updatedAt: row!.updated_at ? String(row!.updated_at) : null,
      idempotent: updated,
      report,
      charged: false as const,
      live: false as const,
    },
  };
}

/**
 * Matches the leg-waiver coverage routes:
 *   GET  /v1/waivers/coverage           — the coverage/compliance report (finance)
 *   POST /v1/waivers/coverage/snapshot  — record a point-in-time attestation (finance)
 * Reads and records only — it never signs a waiver, charges, or flips a gate.
 */
export function isWaiverCoveragePath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'waivers' || parts[2] !== 'coverage') return false;
  if (parts.length === 3) return method === 'GET';
  if (parts.length === 4 && parts[3] === 'snapshot') return method === 'POST';
  return false;
}

/** Dispatch the leg-waiver coverage routes. Returns a `{ status, body }` result. */
export async function handleWaiverCoverage(ctx: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
}): Promise<DispatchResult> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (ctx.parts.length === 4 && ctx.parts[3] === 'snapshot') {
    return recordCoverageSnapshot(ctx.pool, ctx.actor, ctx.body);
  }
  return getCoverageReport(ctx.pool, ctx.actor, {
    brand: ctx.search.get('brand'),
    location: ctx.search.get('locationId'),
  });
}
