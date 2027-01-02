/**
 * Database switches. They default off. A missing row is off.
 * New settings live here so the Worker does not need another binding.
 */
import type { Sql } from './query.ts';

export const FEATURE_KEYS = [
  'profile_edit',
  'member_self_edit',
  'public_enroll_checkout',
  'waiver_easy_sign',
  'bot_access',
  'html_newsletter',
  'participant_email',
  'session_copy',
  'party_concierge',
  'first_class_followups',
  'lesson_alerts',
  'email_pictures',
  'event_roster_messages',
  'split_payments',
  'family_logins',
  'message_choices',
  'family_links',
  'family_groups',
  'family_referrals',
  'member_automations',
  'tournament_paid_list',
  'tournament_notice',
  'shop_custom_orders',
  'shop_rank_picks',
  'staff_schedule',
  'shop_discounts',
  'adp_auto_orders',
  'shop_free_email',
  'upgrade_flow',
  'upgrade_paid_in_full',
  'upgrade_welcome_email',
  'upgrade_lead_approval',
  'upgrade_public_terms',
  'upgrade_promos',
  'message_leads',
  'message_typed_recipient',
  'message_recipient_log',
  'message_attach',
  'price_sheet',
  'private_lessons_online',
  'private_lesson_setup',
  'achievements',
  'party_host_emails',
  'party_checklist',
  'party_checklist_slack',
] as const;

export type FeatureKey = (typeof FEATURE_KEYS)[number];

export async function featureOn(db: Sql, key: FeatureKey): Promise<boolean> {
  try {
    const row = (await db.query(`select enabled from crm_feature_flags where key = $1`, [key])).rows[0];
    return row?.enabled === true;
  } catch {
    return false;
  }
}

export async function featureMap(db: Sql): Promise<Record<FeatureKey, boolean>> {
  const out = Object.fromEntries(FEATURE_KEYS.map(key => [key, false])) as Record<FeatureKey, boolean>;
  try {
    const rows = (await db.query(`select key, enabled from crm_feature_flags where key = any($1::text[])`, [FEATURE_KEYS])).rows;
    for (const row of rows) {
      if ((FEATURE_KEYS as readonly string[]).includes(String(row.key))) out[row.key as FeatureKey] = row.enabled === true;
    }
  } catch {
    /* a database that has not applied 234 keeps every new switch off */
  }
  return out;
}
