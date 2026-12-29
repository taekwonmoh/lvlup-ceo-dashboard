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

/** The new editor tools in the studio. Migration 292. */
export const NEWSLETTER_RICH_FLAG = 'newsletter_rich_editor';
/** A bot key may build a newsletter through /v1/bot/newsletters. Migration 292. */
export const NEWSLETTER_BOT_FLAG = 'newsletter_bot';
/**
 * A bot key may ask for a newsletter to go to families. Migration 292. Off until the owner turns it on.
 * Even then a key sends nothing by itself: an owner approves each newsletter (newsletter-bot-approval.ts).
 */
export const NEWSLETTER_BOT_SEND_FLAG = 'newsletter_bot_send';

/** One of the newsletter switches. A missing row, a missing table, or a database without 292 is off. */
export async function newsletterSwitchOn(db: Sql, key: typeof NEWSLETTER_RICH_FLAG | typeof NEWSLETTER_BOT_FLAG | typeof NEWSLETTER_BOT_SEND_FLAG): Promise<boolean> {
  try {
    const row = (await db.query(`select enabled from crm_feature_flags where key = $1`, [key])).rows[0];
    return row?.enabled === true;
  } catch {
    return false;
  }
}
