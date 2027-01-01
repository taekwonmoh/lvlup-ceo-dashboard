/**
 * Go-live outbound path for email (Resend) and SMS (Twilio).
 *
 * Flags default off. While the copy is parked or OUTBOUND_MODE is not `live`,
 * only OUTBOUND_ALLOWED_RECIPIENTS is delivered. That list is not the admin
 * login list. An empty list denies every recipient. OUTBOUND_MODE=redirect
 * rewrites every recipient to the redirect inbox or number, which must also be
 * on that list. Everyone else is dropped and logged.
 * Member SMS during quiet hours (21:00–08:00 America/Chicago) is deferred.
 * The one exception is `afterHoursBy` on a single request: one staff reply an owner chose to send now.
 * Staff sign-in codes skip opt-out and quiet hours. Nothing here charges a card.
 */
import { createHash } from 'node:crypto';
import { CrmError } from './errors.ts';
import { sendEmail, sendProblem, isValidEmail, isValidFromAddress, type EmailSender, type SendProblem } from './email-send.ts';
import { sendSms, isValidE164, type SmsSender } from './sms-send.ts';
import { deliveryRestricted, planDelivery, type DeliveryGuardEnv } from './parked-access.ts';
import { emailFromForSchool, emailReplyTargets, schoolSender, smsIdentityForSchool } from './school-senders.ts';
import {
  previewForLog,
  renderOutbound,
  type OutboundKind,
  type TemplateFields,
} from './outbound-templates.ts';
import type { LogEntry, OutboundLog } from './outbound-log.ts';

const CHICAGO = 'America/Chicago';

export type OutboundEnv = DeliveryGuardEnv & {
  EMAIL_DELIVERY_ENABLED?: string;
  SMS_DELIVERY_ENABLED?: string;
  QUIET_HOURS_START?: string;
  QUIET_HOURS_END?: string;
  BILLING_DECLINE_RETRY_DELAY?: string;
  AUTOMATION_DELIVERY_ENABLED?: string;
  /** LVLUP Messaging Service. Schools: waunakee, eastmad, verona, deforest. */
  TWILIO_MESSAGING_SERVICE_LVLUP?: string;
  /** Go Ninja Messaging Service. Schools: goninjaW, goninjaV. */
  TWILIO_MESSAGING_SERVICE_GONINJA?: string;
  /** Shared Messaging Service used when the brand var is unset. */
  TWILIO_MESSAGING_SERVICE_SID?: string;
};

export type OutboundRequest = {
  kind: OutboundKind;
  channel: 'email' | 'sms';
  locationId: string;
  to: string;
  idempotencyKey: string;
  memberId?: string | null;
  /** The lead this is for, kept on the log. Callers set it only while the `message_leads` switch is on. */
  leadId?: string | null;
  /** Per-member opt-out for this channel. Staff codes ignore it. */
  optedOut?: boolean;
  hardSuppressed?: boolean;
  fields: TemplateFields;
  /** When set, this copy is sent instead of the built-in template. The guard still applies. */
  renderedOverride?: {
    subject: string;
    text: string;
    textBody: string;
    html?: string;
    attachments?: { cid?: string; filename: string; contentType: string; contentBase64: string }[];
    /** The words with their picture marks (email-pictures.ts), kept on the log next to the plain text. */
    pictured?: string;
  };
  /** Marketing mail also requires a live opt-in. Transactional does not. */
  marketing?: boolean;
  marketingOptIn?: boolean;
  /**
   * Keep the full subject and text on the log row, for the message center. Staff-written
   * messages only: a system message can carry a private link.
   */
  recordText?: boolean;
  /** Kept on the log row next to where it went: what staff typed, and who sent it. Never a secret. */
  recordNote?: Record<string, string>;
  /** A newsletter's own stop link. It goes in the header the mail app's Unsubscribe button uses. */
  unsubscribeUrl?: string;
  /** Hand the key to the mail service too, so asking it again within a day sends no second email. */
  sendOnce?: boolean;
  /** Written on the log instead of the start of the message, when that would hold a private link. */
  previewNote?: string;
  /**
   * The owner login that chose to send this one staff text during quiet hours. Only the reply route of
   * conversations.ts sets it, after it checked the login and that the number wrote in the last day.
   * It skips the quiet-hours wait for this request only, and is kept on the log row. Every other
   * check here still runs. It does nothing for any other kind of message, or for email.
   */
  afterHoursBy?: string;
  now?: Date;
};

export type OutboundResult = {
  status: 'sent' | 'dropped' | 'deferred' | 'suppressed' | 'disabled' | 'failed' | 'duplicate' | 'skipped';
  kind: OutboundKind;
  channel: 'email' | 'sms';
  reason: string | null;
  providerMessageId: string | null;
  sent: boolean;
  notBefore: string | null;
  /** Only when the mail or text service was asked and it failed. */
  problem?: SendProblem;
};

export type OutboundDeps = {
  emailSender?: EmailSender;
  smsSender?: SmsSender;
  log?: OutboundLog;
  /** `marketing` is true for a newsletter or a follow-up. More people said no to those. */
  checkSuppressed?: (channel: 'email' | 'sms', address: string, marketing?: boolean) => boolean | Promise<boolean>;
};

export function emailChannelEnabled(env: OutboundEnv | undefined): boolean {
  return env?.EMAIL_DELIVERY_ENABLED === '1';
}

export function smsChannelEnabled(env: OutboundEnv | undefined): boolean {
  return env?.SMS_DELIVERY_ENABLED === '1';
}

/** Parked, or any mode other than an explicit live cutover. */
export function outboundRestricted(env: OutboundEnv | undefined): boolean {
  return deliveryRestricted(env);
}

/**
 * Idempotency key for one send: template, entity, and occurrence.
 * A dropped or failed attempt does not consume the key, so a test drop does not
 * block a later send of that same occurrence. A sent, suppressed, or deferred
 * row does. A new occurrence (the next class, the next dunning attempt, a new
 * broadcast) is a different key. Keep it under 160 characters.
 */
export function outboundIdempotencyKey(template: string, entityId: string, occurrence: string): string {
  const parts = [template, entityId, occurrence].map(part => String(part || '').replace(/:/g, '-').trim() || 'none');
  return parts.join(':').slice(0, 160);
}

/** Short stable token for a recipient so an idempotency key does not store the address. */
export function recipientKey(address: string): string {
  return createHash('sha256').update(String(address || '').trim().toLowerCase()).digest('hex').slice(0, 12);
}

function parseClock(value: string | undefined, fallback: number): number {
  const match = String(value || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return fallback;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return fallback;
  return hour * 60 + minute;
}

export function quietWindow(env: OutboundEnv | undefined): { start: number; end: number } {
  return {
    start: parseClock(env?.QUIET_HOURS_START, 21 * 60),
    end: parseClock(env?.QUIET_HOURS_END, 8 * 60),
  };
}

function chicagoParts(now: Date): { year: number; month: number; day: number; minutes: number } {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: CHICAGO,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  const bag: Record<string, string> = {};
  for (const part of fmt.formatToParts(now)) bag[part.type] = part.value;
  let hour = Number(bag.hour);
  if (hour === 24) hour = 0;
  return {
    year: Number(bag.year),
    month: Number(bag.month),
    day: Number(bag.day),
    minutes: hour * 60 + Number(bag.minute),
  };
}

function tzOffsetMs(date: Date): number {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: CHICAGO,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const bag: Record<string, string> = {};
  for (const part of fmt.formatToParts(date)) bag[part.type] = part.value;
  let hour = Number(bag.hour);
  if (hour === 24) hour = 0;
  const asUtc = Date.UTC(
    Number(bag.year),
    Number(bag.month) - 1,
    Number(bag.day),
    hour,
    Number(bag.minute),
    Number(bag.second),
  );
  return asUtc - date.getTime();
}

function chicagoWallToUtc(year: number, month: number, day: number, minutes: number): Date {
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  const offset = tzOffsetMs(new Date(guess));
  let utc = guess - offset;
  const second = tzOffsetMs(new Date(utc));
  if (second !== offset) utc = guess - second;
  return new Date(utc);
}

export function inQuietHours(now: Date, env?: OutboundEnv): boolean {
  const window = quietWindow(env);
  if (window.start === window.end) return false;
  const minutes = chicagoParts(now).minutes;
  if (window.start < window.end) return minutes >= window.start && minutes < window.end;
  return minutes >= window.start || minutes < window.end;
}

/** Next 08:00 America/Chicago (or the configured end) as a UTC instant. */
export function quietUntil(now: Date, env?: OutboundEnv): Date {
  const window = quietWindow(env);
  const wall = chicagoParts(now);
  let year = wall.year;
  let month = wall.month;
  let day = wall.day;
  if (wall.minutes >= window.end) {
    const next = new Date(Date.UTC(year, month - 1, day + 1));
    year = next.getUTCFullYear();
    month = next.getUTCMonth() + 1;
    day = next.getUTCDate();
  }
  return chicagoWallToUtc(year, month, day, window.end);
}

function result(
  req: Pick<OutboundRequest, 'kind' | 'channel'>,
  status: OutboundResult['status'],
  reason: string | null = null,
  providerMessageId: string | null = null,
  notBefore: string | null = null,
): OutboundResult {
  return {
    status,
    kind: req.kind,
    channel: req.channel,
    reason,
    providerMessageId,
    sent: status === 'sent',
    notBefore,
  };
}

function channelOn(env: OutboundEnv | undefined, channel: 'email' | 'sms'): boolean {
  return channel === 'email' ? emailChannelEnabled(env) : smsChannelEnabled(env);
}

async function writeLog(log: OutboundLog | undefined, entry: LogEntry): Promise<boolean> {
  if (!log) return true;
  try {
    await log.insert(entry);
    return true;
  } catch {
    return false;
  }
}

function baseEntry(req: OutboundRequest, status: LogEntry['status'], reason: string | null, extra: Partial<LogEntry> = {}): LogEntry {
  return {
    kind: req.kind,
    channel: req.channel,
    locationId: req.locationId,
    status,
    reason,
    providerMessageId: extra.providerMessageId ?? null,
    idempotencyKey: req.idempotencyKey,
    memberId: req.memberId ?? null,
    ...(req.leadId ? { leadId: req.leadId } : {}),
    notBefore: extra.notBefore ?? null,
    preview: extra.preview ?? null,
    payload: extra.payload ?? null,
    originalMasked: extra.originalMasked ?? null,
    // A message that was held back or never left still says who it was for. Not a sign-in code, a message to an
    // instructor, or a test that was redirected or dropped. The log keeps it only while message_recipient_log is on.
    ...((status === 'disabled' || status === 'suppressed' || status === 'failed') && req.kind !== 'staff_2fa' && req.kind !== 'lesson_alert' && !extra.originalMasked
      ? { recipient: String(req.to || '').trim() } : {}),
  };
}

/**
 * Deliver one templated message, or record why it was not delivered.
 * Refusals do not call the provider. A thrown provider error is logged and
 * returned; it is not rethrown.
 */
export async function deliverOutbound(
  env: OutboundEnv | undefined,
  req: OutboundRequest,
  deps: OutboundDeps = {},
): Promise<OutboundResult> {
  const school = schoolSender(req.locationId);
  if (!school) return result(req, 'skipped', 'bad_location');
  const to = String(req.to || '').trim();
  const addressOk = req.channel === 'email' ? isValidEmail(to) : isValidE164(to);
  if (!addressOk) return result(req, 'skipped', 'bad_recipient');
  if (!req.idempotencyKey || req.idempotencyKey.length > 160) return result(req, 'skipped', 'bad_key');

  if (deps.log) {
    try {
      const prior = await deps.log.findBlocking(req.kind, req.channel, req.idempotencyKey);
      if (prior) {
        return result(req, 'duplicate', prior.status, prior.providerMessageId, prior.notBefore);
      }
    } catch {
      return result(req, 'failed', 'log_unavailable');
    }
  }

  if (!channelOn(env, req.channel)) {
    const ok = await writeLog(deps.log, baseEntry(req, 'disabled', 'delivery_off'));
    if (!ok) return result(req, 'failed', 'log_unavailable');
    return result(req, 'disabled', 'delivery_off');
  }

  const plan = planDelivery(env, req.channel, to);
  if (plan.action === 'drop') {
    const reason = plan.reason === 'redirect_missing' ? 'redirect_missing' : 'allowlist';
    const ok = await writeLog(deps.log, baseEntry(req, 'dropped', reason, { originalMasked: plan.originalMasked }));
    if (!ok) return result(req, 'failed', 'log_unavailable');
    return result(req, 'dropped', reason);
  }

  if (req.kind !== 'staff_2fa') {
    if (req.optedOut === true || req.hardSuppressed === true) {
      const ok = await writeLog(deps.log, baseEntry(req, 'suppressed', 'opt_out'));
      if (!ok) return result(req, 'failed', 'log_unavailable');
      return result(req, 'suppressed', 'opt_out');
    }
    if (deps.checkSuppressed) {
      try {
        if (await deps.checkSuppressed(req.channel, to, req.marketing === true)) {
          const ok = await writeLog(deps.log, baseEntry(req, 'suppressed', 'opt_out'));
          if (!ok) return result(req, 'failed', 'log_unavailable');
          return result(req, 'suppressed', 'opt_out');
        }
      } catch {
        return result(req, 'failed', 'suppression_lookup');
      }
    }
  }

  const fields: TemplateFields = { ...req.fields, schoolName: req.fields.schoolName || school.name };
  let rendered;
  try {
    rendered = req.renderedOverride && String(req.renderedOverride.text || req.renderedOverride.textBody || '').trim()
      ? {
          subject: String(req.renderedOverride.subject || ''),
          text: String(req.renderedOverride.text || req.renderedOverride.textBody || ''),
          textBody: String(req.renderedOverride.textBody || req.renderedOverride.text || ''),
          html: req.renderedOverride.html,
          attachments: req.renderedOverride.attachments,
        }
      : renderOutbound(req.kind, fields);
  } catch (err) {
    const reason = err instanceof CrmError ? err.code : 'bad_template';
    await writeLog(deps.log, baseEntry(req, 'failed', reason));
    return result(req, 'failed', reason);
  }
  // The stop link of a newsletter works for whoever presses it, so it is not kept where staff read what was sent.
  const kept = (text: string) => req.unsubscribeUrl ? text.split(req.unsubscribeUrl).join('[their own link]') : text;
  const preview = kept(req.previewNote || previewForLog(req.kind, { ...rendered, text: kept(rendered.text) }, req.channel));
  // Where it went, for the message center. Never for a sign-in code, a message to an instructor (it is not a family conversation), or a redirected test.
  const record = req.kind === 'staff_2fa' || req.kind === 'lesson_alert' || plan.originalMasked ? null : {
    to,
    ...(req.recordText ? { text: req.channel === 'sms' ? rendered.textBody : kept(rendered.text), ...(rendered.subject && req.channel === 'email' ? { subject: rendered.subject } : {}), ...(req.renderedOverride?.pictured ? { pictured: req.renderedOverride.pictured } : {}) } : {}),
    ...(req.recordNote || {}),
  };
  const now = req.now || new Date();
  const quiet = req.channel === 'sms' && req.kind !== 'staff_2fa' && inQuietHours(now, env);
  const afterHoursBy = quiet && req.kind === 'broadcast' ? String(req.afterHoursBy || '').trim() : '';
  if (afterHoursBy && record) Object.assign(record, { afterHours: afterHoursBy });
  const smsSid = req.channel === 'sms' ? smsIdentityForSchool(env, req.locationId).messagingServiceSid : '';
  if (req.channel === 'sms' && !smsSid) {
    const ok = await writeLog(deps.log, baseEntry(req, 'failed', 'sms_sender_unset', { preview, originalMasked: plan.originalMasked }));
    if (!ok) return result(req, 'failed', 'log_unavailable');
    return result(req, 'failed', 'sms_sender_unset');
  }

  if (quiet && !afterHoursBy) {
    const notBefore = quietUntil(now, env).toISOString();
    const ok = await writeLog(deps.log, baseEntry(req, 'deferred', 'quiet_hours', {
      notBefore,
      preview,
      originalMasked: plan.originalMasked,
      payload: {
        to,
        body: rendered.textBody,
        messagingServiceSid: smsSid,
        originalMasked: plan.originalMasked,
      },
    }));
    if (!ok) return result(req, 'failed', 'log_unavailable');
    return result(req, 'deferred', 'quiet_hours', null, notBefore);
  }

  try {
    const providerMessageId = await putOnWire(env, req, to, rendered, deps);
    const ok = await writeLog(deps.log, baseEntry(req, 'sent', null, {
      providerMessageId,
      preview,
      originalMasked: plan.originalMasked,
      payload: record,
    }));
    if (!ok) return result(req, 'sent', 'log_unavailable', providerMessageId);
    return result(req, 'sent', null, providerMessageId);
  } catch (err) {
    const reason = err instanceof CrmError ? err.code : 'send_error';
    if (reason === 'recipient_suppressed' || reason === 'marketing_opt_out' || reason === 'parked_recipient' || reason === 'redirect_missing') {
      const dropped = reason === 'parked_recipient' || reason === 'redirect_missing';
      const status = dropped ? 'dropped' : 'suppressed';
      const logged = reason === 'redirect_missing' ? 'redirect_missing' : dropped ? 'allowlist' : 'opt_out';
      await writeLog(deps.log, baseEntry(req, status, logged, { preview, originalMasked: plan.originalMasked }));
      return result(req, status, logged);
    }
    await writeLog(deps.log, baseEntry(req, 'failed', reason, { preview, payload: record }));
    return { ...result(req, 'failed', reason), problem: sendProblem(err) };
  }
}

async function putOnWire(
  env: OutboundEnv | undefined,
  req: OutboundRequest,
  to: string,
  rendered: { subject: string; text: string; textBody: string; html?: string; attachments?: { cid?: string; filename: string; contentType: string; contentBase64: string }[] },
  deps: OutboundDeps,
): Promise<string> {
  // The channel flag is the gate. The shared automation flag stays whatever the
  // Worker has (default 0) so journey mail does not turn on with receipts.
  const gate = {
    ...(env || {}),
    AUTOMATION_DELIVERY_ENABLED: '1' as const,
  };
  if (req.channel === 'email') {
    if (!deps.emailSender) throw new CrmError(500, 'email_sender_unavailable', 'No email sender is configured.');
    const from = emailFromForSchool(env, req.locationId);
    const replyTo = emailReplyTargets(env, req.locationId);
    if (!isValidFromAddress(from)) throw new CrmError(400, 'bad_sender', 'A valid from address is required.');
    const sent = await sendEmail(
      gate,
      {
        to,
        from,
        ...(replyTo.length ? { replyTo: replyTo.length === 1 ? replyTo[0] : replyTo } : {}),
        subject: rendered.subject,
        text: rendered.text,
        ...(rendered.html ? { html: rendered.html } : {}),
        ...(rendered.attachments && rendered.attachments.length ? {
          attachments: rendered.attachments.map(file => ({
            filename: file.filename,
            content: file.contentBase64,
            contentType: file.contentType,
            ...(file.cid ? { contentId: file.cid } : {}),
          })),
        } : {}),
        ...(req.unsubscribeUrl ? { unsubscribeUrl: req.unsubscribeUrl } : {}),
        ...(req.sendOnce ? { idempotencyKey: req.idempotencyKey } : {}),
        kind: req.marketing ? 'marketing' : 'transactional',
        marketingOptIn: req.marketingOptIn === true,
        hardSuppressed: req.hardSuppressed === true,
      },
      { sender: deps.emailSender, ...(deps.checkSuppressed ? { checkSuppressed: (address: string) => deps.checkSuppressed!('email', address, req.marketing === true) } : {}) },
    );
    return sent.providerMessageId;
  }
  if (!deps.smsSender) throw new CrmError(500, 'sms_sender_unavailable', 'No SMS sender is configured.');
  const messagingServiceSid = smsIdentityForSchool(env, req.locationId).messagingServiceSid;
  if (!messagingServiceSid) {
    throw new CrmError(500, 'sms_sender_unset', 'No Twilio Messaging Service is set for this school.');
  }
  const sent = await sendSms(
    gate,
    {
      to,
      body: rendered.textBody,
      kind: req.marketing ? 'marketing' : 'transactional',
      marketingOptIn: req.marketingOptIn === true,
      hardSuppressed: req.hardSuppressed === true,
      messagingServiceSid,
    },
    { sender: deps.smsSender, ...(deps.checkSuppressed ? { checkSuppressed: (address: string) => deps.checkSuppressed!('sms', address, req.marketing === true) } : {}) },
  );
  return sent.providerMessageId;
}

/**
 * Send SMS that were deferred for quiet hours and are now due.
 * Still honors the SMS flag, the allowlist, and opt-out. Returns counts only.
 * A text more than DEFERRED_MAX_HOURS late is dropped: it is about a day that
 * has passed, and a backlog must not reach every family at once.
 */
export const DEFERRED_MAX_HOURS = 12;

export async function flushDeferred(
  env: OutboundEnv | undefined,
  deps: OutboundDeps,
  now = new Date(),
): Promise<{ flushed: number; dropped: number; failed: number; waiting: number; expired: number }> {
  const counts = { flushed: 0, dropped: 0, failed: 0, waiting: 0, expired: 0 };
  if (!deps.log) return counts;
  if (!smsChannelEnabled(env)) return counts;
  let due: LogEntry[] = [];
  try {
    counts.expired = await deps.log.expire(new Date(now.getTime() - DEFERRED_MAX_HOURS * 3600_000).toISOString());
    due = await deps.log.due(now.toISOString());
  } catch {
    return counts;
  }
  for (const row of due) {
    if (!row.id || !row.payload) {
      counts.failed += 1;
      continue;
    }
    if (inQuietHours(now, env)) {
      counts.waiting += 1;
      continue;
    }
    const to = String(row.payload.to || '');
    const plan = planDelivery(env, 'sms', to);
    if (plan.action === 'drop') {
      try { await deps.log.markDropped(row.id); } catch { /* count it anyway */ }
      counts.dropped += 1;
      continue;
    }
    const messagingServiceSid = String(row.payload.messagingServiceSid || '').trim();
    if (!deps.smsSender || !isValidE164(to)) {
      try { await deps.log.markFailed(row.id, 'bad_recipient'); } catch { /* count it anyway */ }
      counts.failed += 1;
      continue;
    }
    if (!messagingServiceSid) {
      try { await deps.log.markFailed(row.id, 'sms_sender_unset'); } catch { /* count it anyway */ }
      counts.failed += 1;
      continue;
    }
    try {
      if (deps.checkSuppressed && await deps.checkSuppressed('sms', to)) {
        await deps.log.markSuppressed(row.id);
        counts.dropped += 1;
        continue;
      }
      if (!await deps.log.claim(row.id)) continue;
      const sent = await sendSms(
        { ...(env || {}), AUTOMATION_DELIVERY_ENABLED: '1' },
        {
          to,
          body: String(row.payload.body || ''),
          kind: 'transactional',
          messagingServiceSid,
        },
        { sender: deps.smsSender },
      );
      await deps.log.markSent(row.id, sent.providerMessageId);
      counts.flushed += 1;
    } catch (err) {
      const reason = err instanceof CrmError ? err.code : 'send_error';
      try { await deps.log.markFailed(row.id, reason); } catch { /* still a failure */ }
      counts.failed += 1;
    }
  }
  return counts;
}
