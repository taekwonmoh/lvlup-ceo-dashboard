/**
 * Newsletter studio switch. Missing row or missing table is off.
 */
import type { Sql } from './query.ts';

export const NEWSLETTER_STUDIO_FLAG = 'newsletter_studio';

export async function newsletterStudioOn(db: Sql): Promise<boolean> {
  try {
    const row = (await db.query(`select enabled from crm_feature_flags where key = $1`, [NEWSLETTER_STUDIO_FLAG])).rows[0];
    return row?.enabled === true;
  } catch {
    return false;
  }
}
