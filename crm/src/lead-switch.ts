/**
 * The switches of migration 283, in crm_feature_flags. Each starts off. A missing row, or a
 * database without the table, is off. Kept out of FEATURE_KEYS on purpose, like web-switch.ts:
 * the lead routes answer what this login may do, so the page never has to ask for a flag.
 */
import type { Sql } from './query.ts';

export type LeadSwitch = 'lead_birth_date' | 'lead_profile_edit' | 'lead_merge';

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
 * migration reads nothing of 283, so every list keeps working. The question never fails, so it
 * can be asked inside a transaction.
 */
export async function leadColumns(db: Pick<Sql, 'query'>): Promise<boolean> {
  if (columnsThere) return true;
  const found = (await db.query(
    `select count(*)::int as n from information_schema.columns
      where table_schema = current_schema() and table_name = 'leads' and column_name in ('birth_date', 'merged_into_id', 'merged_at', 'merged_by')`)).rows[0];
  columnsThere = Number(found?.n) === 4;
  return columnsThere;
}

/** SQL that leaves out a lead that was merged into another one. '' on a database from before 283. */
export async function notMerged(db: Pick<Sql, 'query'>, alias: string): Promise<string> {
  return await leadColumns(db) ? ` and ${alias}.merged_into_id is null` : '';
}

/** For a test that takes the columns away again. */
export function forgetLeadColumns(): void {
  columnsThere = false;
}
