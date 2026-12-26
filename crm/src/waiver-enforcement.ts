/**
 * The waiver check for booking and check-in. It runs when WAIVER_ENFORCEMENT_ENABLED is on
 * and an owner has not paused it in waiver_settings. While the flag is off nothing is read.
 * It looks at every place a signature can be stored (waiver-signatures.ts), uses the same
 * rules as the missing-waiver list, and stops a person whose waiver is missing or out of
 * date. Nothing here signs or writes.
 */
import type { Sql, SqlPool } from './query.ts';
import { evaluateCoverage, loadCoverageInput } from './waiver-coverage.ts';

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

export type WaiverSettings = { paused: boolean; acceptOlder: boolean };

export async function loadWaiverSettings(db: Sql): Promise<WaiverSettings> {
  const row = (await db.query(`select paused, accept_older from waiver_settings where id`)).rows[0];
  return { paused: row?.paused === true, acceptOlder: row?.accept_older === true };
}

/** A person may go ahead unless a required waiver was never signed, or needs a new signature. */
export function waiverStatusBlocks(status: string, settings: WaiverSettings): boolean {
  return status === 'missing' || (status === 'needs_resign' && !settings.acceptOlder);
}

/** Every active student waiverGate would stop, in one look. Empty while waivers are not checked. */
export async function studentsStoppedByWaiver(db: Sql, env: WaiverEnforcementEnv | undefined): Promise<string[]> {
  if (!waiverEnforcementEnabled(env)) return [];
  const settings = await loadWaiverSettings(db);
  if (settings.paused) return [];
  return evaluateCoverage(await loadCoverageInput(db, null, null)).members
    .filter(member => waiverStatusBlocks(member.status, settings)).map(member => member.memberId);
}

export async function waiverGate(
  pool: SqlPool,
  env: WaiverEnforcementEnv | undefined,
  memberId: string,
): Promise<WaiverGateResult> {
  if (!waiverEnforcementEnabled(env)) return { enforced: false, allow: true };
  const settings = await loadWaiverSettings(pool);
  if (settings.paused) return { enforced: false, allow: true };
  if (!memberId) return { enforced: true, allow: true };
  const report = evaluateCoverage(await loadCoverageInput(pool, null, null, memberId));
  const member = report.members[0];
  if (!member) return { enforced: true, allow: true }; // unknown member handled elsewhere
  const { status } = member;
  const allow = !waiverStatusBlocks(status, settings);
  const missing = member.templates.filter(t => t.status === 'missing' || t.status === 'needs_resign').map(t => t.templateCode);
  return {
    enforced: true,
    allow,
    status,
    missing,
    reason: allow ? undefined : status === 'missing'
      ? 'A required waiver is not signed for this member.'
      : 'This student signed an older waiver and needs to sign the current one.',
  };
}
