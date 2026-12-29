/**
 * The switches of migration 283, in crm_feature_flags. Each starts off. A missing row, or a
 * database without the table, is off. Kept out of FEATURE_KEYS on purpose, like web-switch.ts:
 * the lead routes answer what this login may do, so the page never has to ask for a flag.
 */
import type { Sql } from './query.ts';

export type LeadSwitch = 'lead_profile_edit' | 'lead_merge';

export async function leadSwitch(db: Pick<Sql, 'query'>, key: LeadSwitch): Promise<boolean> {
  try {
    return (await db.query(`select enabled from crm_feature_flags where key = $1`, [key])).rows[0]?.enabled === true;
  } catch {
    return false;
  }
}

let columnsThere = false;

/**
 * True when migration 283 has added its columns to `leads`. A Worker that is live before the
 * migration reads nothing of 283, so every list keeps working. Asked outside a transaction only:
 * a failed statement would end the transaction around it.
 */
export async function leadColumns(db: Pick<Sql, 'query'>): Promise<boolean> {
  if (columnsThere) return true;
  try {
    await db.query(`select birth_date, merged_into_id, merged_at, merged_by from leads limit 0`);
    columnsThere = true;
  } catch (err) {
    if ((err as { code?: string }).code !== '42703') throw err;
  }
  return columnsThere;
}

/** For a test that takes the columns away again. */
export function forgetLeadColumns(): void {
  columnsThere = false;
}
