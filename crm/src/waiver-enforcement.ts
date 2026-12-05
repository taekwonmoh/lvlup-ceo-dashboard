/**
 * Waiver ENFORCEMENT gate — wired into booking / check-in, GATED by
 * WAIVER_ENFORCEMENT_ENABLED (default '0'):
 *   - OFF (default): the gate is inert. waiverGate() returns { enforced:false,
 *     allow:true } WITHOUT touching the database, so nothing is blocked and no query
 *     cost is added. This is the state this build ships in.
 *   - ON: the gate evaluates the one member's waiver coverage (reusing the shared,
 *     pure evaluateCoverage classifier) and blocks when a required membership waiver
 *     is `missing` or `needs_resign`.
 *
 * This file does NOT flip the flag and does NOT relax the waiver_signatures dry_run
 * CHECK — turning enforcement on for real is a separate, certified go-live step.
 * Reading signatures to classify coverage is a read; nothing here signs or writes.
 */
import type { SqlPool } from './query.ts';
import {
  evaluateCoverage, subjectTypeFor,
  type Brand, type CoverageMember, type CoverageRule, type CoverageVersion,
  type CoverageSignature, type CoverageOverride,
} from './waiver-coverage.ts';

export type WaiverEnforcementEnv = { WAIVER_ENFORCEMENT_ENABLED?: string };

export function waiverEnforcementEnabled(env: WaiverEnforcementEnv | undefined): boolean {
  return env?.WAIVER_ENFORCEMENT_ENABLED === '1';
}

export type WaiverGateResult = {
  enforced: boolean;
  allow: boolean;
  status?: string;
  missing?: string[];
  reason?: string;
};

function normalizeBrand(value: unknown): Brand {
  return value === 'goninja' || value === 'GO NINJA' || value === 'Go Ninja' ? 'goninja' : 'lvlup';
}

/**
 * Decide whether `memberId` may proceed (book / check in) under the waiver gate.
 * Inert and query-free while the flag is off. When on, loads this member's coverage
 * inputs and classifies via the shared evaluateCoverage — allow unless a required
 * waiver is missing or needs a re-sign.
 */
export async function waiverGate(
  pool: SqlPool,
  env: WaiverEnforcementEnv | undefined,
  memberId: string,
): Promise<WaiverGateResult> {
  if (!waiverEnforcementEnabled(env)) return { enforced: false, allow: true };
  if (!memberId) return { enforced: true, allow: true };

  const memberRow = (await pool.query(
    `select id, location_id, brand, program_label from members where id = $1`,
    [memberId],
  )).rows[0];
  if (!memberRow) return { enforced: true, allow: true }; // unknown member handled elsewhere

  const brand = normalizeBrand(memberRow.brand);
  const member: CoverageMember = {
    id: String(memberRow.id),
    locationId: String(memberRow.location_id),
    brand,
    subjectType: subjectTypeFor(brand, memberRow.program_label == null ? null : String(memberRow.program_label)),
  };

  const rules: CoverageRule[] = (await pool.query(
    `select subject_kind, subject_type, template_code, location_id, brand, required
       from waiver_rules where subject_kind = 'membership'`,
  )).rows.map((r: Record<string, unknown>) => ({
    subjectKind: String(r.subject_kind),
    subjectType: String(r.subject_type),
    templateCode: String(r.template_code),
    locationId: r.location_id == null ? null : String(r.location_id),
    brand: (r.brand === 'lvlup' || r.brand === 'goninja') ? (r.brand as Brand) : '',
    required: r.required !== false,
  }));

  const templateVersions: CoverageVersion[] = (await pool.query(
    `select template_code, id as version_id, version_number, require_resign, published
       from waiver_template_versions where published = true`,
  )).rows.map((r: Record<string, unknown>) => ({
    templateCode: String(r.template_code),
    versionId: String(r.version_id),
    versionNumber: Number(r.version_number),
    requireResign: r.require_resign === true,
    published: r.published !== false,
  }));

  const signatures: CoverageSignature[] = (await pool.query(
    `select template_code, version_id, version_number
       from waiver_signatures where subject_kind = 'membership' and subject_id = $1`,
    [memberId],
  )).rows.map((r: Record<string, unknown>) => ({
    memberId,
    templateCode: String(r.template_code),
    versionId: String(r.version_id),
    versionNumber: Number(r.version_number),
  }));

  const overrides: CoverageOverride[] = (await pool.query(
    `select subject_kind, subject_id, template_code, mode
       from waiver_item_overrides where subject_kind = 'membership' and subject_id = $1`,
    [memberId],
  )).rows.map((r: Record<string, unknown>) => ({
    subjectKind: String(r.subject_kind),
    subjectId: String(r.subject_id),
    templateCode: String(r.template_code),
    mode: r.mode === 'add' ? 'add' : 'remove',
  }));

  const report = evaluateCoverage({ members: [member], rules, templateVersions, signatures, overrides });
  const mc = report.members[0];
  const status = mc ? mc.status : 'not_applicable';
  const allow = status === 'covered' || status === 'not_applicable';
  const missing = mc ? mc.templates.filter(t => t.status === 'missing' || t.status === 'needs_resign').map(t => t.templateCode) : [];
  return {
    enforced: true,
    allow,
    status,
    missing,
    reason: allow ? undefined : 'A required waiver is not signed for this member.',
  };
}
