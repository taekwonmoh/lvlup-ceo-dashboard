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
import { emailChannelEnabled, outboundIdempotencyKey, smsChannelEnabled, deliverOutbound, type OutboundDeps, type OutboundEnv, type OutboundRequest } from './outbound.ts';
import type { OutboundKind, TemplateFields } from './outbound-templates.ts';
import { deliveryDepsFromEnv } from './automation-delivery.ts';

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
  now?: Date;
};

function dry(reason = 'delivery_off'): NoticeResult {
  return { status: 'dry_run', sent: false, reason, providerMessageId: null };
}

export function noticeChannelOn(env: NoticeEnv | undefined, channel: 'email' | 'sms'): boolean {
  return channel === 'email' ? emailChannelEnabled(env) : smsChannelEnabled(env);
}

/** Provider adapters from env, without the monitoring log (that is not an outbound log). */
export function noticeDeps(env: NoticeEnv | undefined): OutboundDeps {
  const built = deliveryDepsFromEnv(env);
  return {
    ...(built.emailSender ? { emailSender: built.emailSender } : {}),
    ...(built.smsSender ? { smsSender: built.smsSender } : {}),
  };
}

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
