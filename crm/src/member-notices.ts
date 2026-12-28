/**
 * Member-facing notices on the outbound queue.
 *
 * Each function stays a dry run while its flag is off: the provider is not
 * called. When the flag is on, the message goes through deliverOutbound, which
 * applies the delivery guard, consent, suppression, and quiet hours.
 *
 * Idempotency keys are template + entity + occurrence. A dropped or failed
 * attempt does not consume the key. A sent, suppressed, or deferred row does.
 */
import { emailChannelEnabled, outboundIdempotencyKey, smsChannelEnabled, deliverOutbound, recipientKey, type OutboundDeps, type OutboundEnv, type OutboundRequest } from './outbound.ts';
import type { OutboundKind, TemplateFields } from './outbound-templates.ts';
import { deliveryDepsFromEnv } from './automation-delivery.ts';
import { dbOutboundLog } from './outbound-log.ts';
import { isSuppressed, stopsOwnMessage } from './message-suppressions.ts';
import { newslettersStopped } from './newsletter-optouts.ts';
import type { Sql } from './query.ts';

export type NoticeEnv = OutboundEnv;

export type NoticeResult = {
  status: 'dry_run' | 'sent' | 'dropped' | 'deferred' | 'suppressed' | 'disabled' | 'failed' | 'duplicate' | 'skipped';
  sent: boolean;
  reason: string | null;
  providerMessageId: string | null;
};

export type NoticeInput = {
  template: OutboundKind;
  channel: 'email' | 'sms';
  locationId: string;
  to: string;
  entityId: string;
  occurrence: string;
  memberId?: string | null;
  optedOut?: boolean;
  hardSuppressed?: boolean;
  marketing?: boolean;
  marketingOptIn?: boolean;
  /** Journey steps and broadcasts also require AUTOMATION_DELIVERY_ENABLED. */
  requiresAutomation?: boolean;
  fields: TemplateFields;
  renderedOverride?: OutboundRequest['renderedOverride'];
  previewNote?: string;
  /** Hand the key to the mail service too, so asking it again within a day sends no second email. */
  sendOnce?: boolean;
  now?: Date;
};

function dry(reason = 'delivery_off'): NoticeResult {
  return { status: 'dry_run', sent: false, reason, providerMessageId: null };
}

export function noticeChannelOn(env: NoticeEnv | undefined, channel: 'email' | 'sms'): boolean {
  return channel === 'email' ? emailChannelEnabled(env) : smsChannelEnabled(env);
}

/** Provider adapters from env. Use noticeDepsFor to send: without the log a repeat call sends twice. */
export function noticeDeps(env: NoticeEnv | undefined): OutboundDeps {
  const built = deliveryDepsFromEnv(env);
  return {
    ...(built.emailSender ? { emailSender: built.emailSender } : {}),
    ...(built.smsSender ? { smsSender: built.smsSender } : {}),
  };
}

/**
 * Provider adapters plus the send log (no duplicates) and who said no. A follow-up or a newsletter goes to nobody who
 * said no in any way. A confirmation, a reminder, or a class change is the family's own, so only a mailbox that
 * bounced or a texted STOP holds it back.
 */
export function noticeDepsFor(pool: Sql, env: NoticeEnv | undefined): OutboundDeps {
  return {
    ...noticeDeps(env),
    log: dbOutboundLog(pool),
    checkSuppressed: async (channel, address, marketing) => marketing
      ? await isSuppressed(pool, channel, address) || (channel === 'email' && await newslettersStopped(pool, address) !== null)
      : stopsOwnMessage(pool, channel, address),
  };
}

export type NoticeContact = {
  memberName: string;
  guardianName: string;
  email: string;
  phone: string;
  /** False when this parent turned class reminders off. */
  classReminders: boolean;
};

/** The paying parent for a student, else the earliest parent on the family. */
export async function memberNoticeContact(pool: Sql, memberId: string): Promise<NoticeContact | null> {
  const found = await pool.query(
    `select coalesce(nullif(m.preferred_name, ''), m.first_name) as member_name,
            g.first_name as guardian_name, g.email, g.phone, p.class_reminders
       from members m
       left join guardian_families gf on gf.family_id = m.family_id
       left join guardians g on g.id = gf.guardian_id
       left join notification_preferences p on p.guardian_id = g.id
      where m.id = $1
      order by case gf.role when 'payer' then 0 else 1 end, g.created_at
      limit 1`,
    [memberId],
  );
  const row = found.rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    memberName: String(row.member_name || ''),
    guardianName: String(row.guardian_name || ''),
    email: String(row.email || ''),
    phone: String(row.phone || ''),
    classReminders: row.class_reminders !== false,
  };
}

/** Everybody a school notice about this student goes to: that parent, and the other payer when two payers share the family. */
export async function memberNoticeContacts(pool: Sql, memberId: string): Promise<Array<NoticeContact & { second: boolean }>> {
  const first = await memberNoticeContact(pool, memberId);
  if (!first) return [];
  const others = (await pool.query(
    `select distinct on (g.id) true as other_payer, g.first_name, g.email, g.phone, n.class_reminders
       from members m join payment_splits s on s.family_id = m.family_id and (s.ends_on is null or s.after_end is null)
       join payment_split_payers p on p.split_id = s.id
       join guardian_families gf on gf.family_id = m.family_id and gf.guardian_id = p.guardian_id
       join guardians g on g.id = p.guardian_id left join notification_preferences n on n.guardian_id = g.id where m.id = $1`, [memberId],
  )).rows.filter(row => row.other_payer === true && String(row.email || '') !== first.email);
  return [{ ...first, second: false }, ...others.map(row => ({
    memberName: first.memberName, guardianName: String(row.first_name || ''), email: String(row.email || ''), phone: String(row.phone || ''), classReminders: row.class_reminders !== false, second: true,
  }))];
}

/** One key for each person, so the second notice is not taken for a repeat of the first. */
export const occurrenceFor = (occurrence: string, contact: { second: boolean }, to: string): string => (contact.second ? `${occurrence}:${recipientKey(to)}` : occurrence);

/**
 * Send one notice, or record a dry run when the flag for that path is off.
 * Does not throw for a provider failure.
 */
export async function sendMemberNotice(
  env: NoticeEnv | undefined,
  input: NoticeInput,
  deps: OutboundDeps = {},
): Promise<NoticeResult> {
  if (input.requiresAutomation && env?.AUTOMATION_DELIVERY_ENABLED !== '1') return dry('automation_off');
  if (!noticeChannelOn(env, input.channel)) return dry('delivery_off');
  const delivered = await deliverOutbound(env, {
    kind: input.template,
    channel: input.channel,
    locationId: input.locationId,
    to: input.to,
    idempotencyKey: outboundIdempotencyKey(input.template, input.entityId, input.occurrence),
    memberId: input.memberId ?? null,
    optedOut: input.optedOut,
    hardSuppressed: input.hardSuppressed,
    marketing: input.marketing,
    marketingOptIn: input.marketingOptIn,
    fields: input.fields,
    ...(input.renderedOverride ? { renderedOverride: input.renderedOverride } : {}),
    ...(input.previewNote ? { previewNote: input.previewNote } : {}),
    ...(input.sendOnce ? { sendOnce: true } : {}),
    ...(input.now ? { now: input.now } : {}),
  }, deps);
  if (delivered.status === 'disabled') return dry('delivery_off');
  return {
    status: delivered.status,
    sent: delivered.sent,
    reason: delivered.reason,
    providerMessageId: delivered.providerMessageId,
  };
}
