/**
 * The switches of migration 262, in crm_feature_flags. Each starts off. A missing row, or a database
 * without the table, is off. Imports nothing but a type: the payment pages ask here too.
 */
import type { Sql } from './query.ts';

export type WebSwitch = 'goninja_ask' | 'website_names' | 'order_sources' | 'party_unfinished' | 'party_news';

export async function webSwitch(db: Pick<Sql, 'query'>, key: WebSwitch): Promise<boolean> {
  try {
    return (await db.query(`select enabled from crm_feature_flags where key = $1`, [key])).rows[0]?.enabled === true;
  } catch {
    return false;
  }
}
