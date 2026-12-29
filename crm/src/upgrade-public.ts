/**
 * The one answer about the upgrade switches that needs no sign-in.
 *
 * GET /v1/public/upgrade-terms answers four booleans and nothing else. The old dashboard and the
 * website read it to know which words to show. `upgradeFlow` tells the old dashboard that the fee
 * is charged on the CRM profile after Change membership, so its steps stop sending staff to the register. It takes no input and tells nothing about a family,
 * a student or a price. A database error, a missing table or a missing row reads as off.
 */
import type { Queryable } from './payment-link.ts';

export type UpgradeTerms = { publicTerms: boolean; leadApproval: boolean; stepDown: boolean; upgradeFlow: boolean };

const KEYS = { publicTerms: 'upgrade_public_terms', leadApproval: 'upgrade_lead_approval', stepDown: 'upgrade_step_down', upgradeFlow: 'upgrade_flow' } as const;

export function isUpgradePublicPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts.length === 3 && parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'upgrade-terms';
}

export async function handleUpgradePublic(db: Queryable): Promise<{ status: number; body: UpgradeTerms }> {
  const body: UpgradeTerms = { publicTerms: false, leadApproval: false, stepDown: false, upgradeFlow: false };
  try {
    const rows = (await db.query(`select key, enabled from crm_feature_flags where key = any($1::text[])`, [Object.values(KEYS)])).rows;
    const on = new Set(rows.filter(row => row.enabled === true).map(row => String(row.key)));
    for (const name of Object.keys(KEYS) as Array<keyof typeof KEYS>) body[name] = on.has(KEYS[name]);
  } catch {
    return { status: 200, body: { publicTerms: false, leadApproval: false, stepDown: false, upgradeFlow: false } };
  }
  return { status: 200, body };
}
