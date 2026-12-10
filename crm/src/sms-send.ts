/**
 * Provider-agnostic SMS choke point.
 *
 * `sendSms` is the SINGLE place transactional and sequence code will later call to
 * put a text message on the wire. It does the policy; a concrete `SmsSender`
 * (e.g. `twilioSender(...)` in `sms-twilio.ts`) does the transport. Nothing else
 * in the CRM should call a provider directly.
 *
 * It mirrors the email choke point (`email-send.ts`) deliberately so the two
 * channels enforce the same posture:
 *   - Default OFF. It reuses the SAME shared `AUTOMATION_DELIVERY_ENABLED` gate
 *     as email and the automation engine. Unless that flag is exactly `'1'` it
 *     refuses with NO network — the one rule that a flag is the only thing that
 *     lets a message reach the network.
 *   - It never sends to an empty or non-E.164 recipient.
 *   - Consent is enforced HERE, so a caller cannot forget it:
 *       * a hard suppression / global opt-out blocks EVERY kind, transactional
 *         included;
 *       * a MARKETING text additionally requires a live opt-in (reusing the same
 *         `marketingSuppressed` rule email and the automation engine use);
 *       * a TRANSACTIONAL text (receipt, failed-payment, waiver) is exempt from the
 *         opt-in requirement but still respects the hard suppression.
 *
 * This item builds the choke point and the Twilio adapter only. Wiring the Day
 * 7/14/30 sequences and transactional texts to call it is the separate
 * `com-connect` / `com-transactional` work; inbound STOP/HELP handling is
 * `com-consent`. This choke point still enforces the OUTBOUND opt-out gate today.
 */
import { CrmError } from './errors.ts';
import { marketingSuppressed } from './automations.ts';
import { applyTestPrefix, deliveryAllowed, planDelivery, type DeliveryGuardEnv } from './parked-access.ts';

/** The transport contract. A provider adapter implements exactly this. */
export type SmsMessage = {
  /** Recipient in E.164 form (e.g. `+16085551234`). */
  to: string;
  /**
   * The sending identity. A provider may route by a per-number `from` OR a
   * messaging service. Exactly one of `from` / `messagingServiceSid` is set by
   * the adapter's config; both are optional on the message so a caller can let
   * the configured messaging service win.
   */
  from?: string;
  messagingServiceSid?: string;
  body: string;
};

export type SmsSender = (msg: SmsMessage) => Promise<{ providerMessageId: string }>;

/**
 * Marketing vs transactional. This distinction is the API contract
 * `com-transactional` and `com-connect` must set correctly:
 *   - `marketing`: promotional / lifecycle nurture. Needs a live opt-in.
 *   - `transactional`: a receipt, a failed-payment notice, a waiver, a booking
 *     confirmation — tied to an action the family took. Exempt from the opt-in,
 *     but still blocked by a hard suppression.
 */
export type SmsKind = 'marketing' | 'transactional';

export type SmsSendRequest = {
  to: string;
  /** Optional explicit sending number; otherwise the configured identity is used. */
  from?: string;
  /** Per-school Messaging Service SID. Wins over the adapter's default service. */
  messagingServiceSid?: string;
  body: string;
  kind: SmsKind;
  /**
   * The recipient's marketing opt-in state. REQUIRED (effectively) for a
   * `marketing` send — absent/false means suppressed. Ignored for transactional.
   */
  marketingOptIn?: boolean;
  /**
   * A hard suppression / global opt-out (e.g. a prior STOP, a carrier block, or an
   * "unsubscribe from everything" flag). When true, NOTHING is sent — not even a
   * transactional message. Full inbound STOP handling is `com-consent`; this is the
   * outbound honoring of whatever opt-out state is passed in.
   */
  hardSuppressed?: boolean;
};

export type SendSmsEnv = {
  AUTOMATION_DELIVERY_ENABLED?: string;
  CRM_PARKED?: string;
  CRM_PARKED_ALLOWLIST?: string;
} & DeliveryGuardEnv;

export type SendSmsDeps = {
  /** The concrete provider. In prod this is `twilioSender({ ... })`. */
  sender: SmsSender;
  /**
   * Optional hard-suppression lookup over the unified suppression store
   * (`message-suppressions.ts`). When provided, a `true` result refuses the send
   * on EVERY kind — transactional included — exactly like `req.hardSuppressed`.
   * This is how an inbound STOP is honored even when a caller passed
   * `hardSuppressed:false`. Left undefined (e.g. in a unit test) it is skipped.
   */
  checkSuppressed?: (address: string) => boolean | Promise<boolean>;
};

export type SendSmsResult = {
  sent: true;
  kind: SmsKind;
  providerMessageId: string;
  /** Set when the message was rewritten to the redirect number. Masked, safe to log. */
  originalMasked: string | null;
  deliveredTo: string;
};

/**
 * A plausible E.164 number: a leading `+`, a non-zero country-code digit, then up
 * to 14 more digits (7–15 digits total). This is a shape check, not a validity
 * lookup — Twilio does the authoritative check. No spaces, dashes, or parens.
 */
const E164_RE = /^\+[1-9]\d{6,14}$/;

/** True only when the delivery flag is explicitly `'1'`. Absence is off. */
export function smsDeliveryEnabled(env: SendSmsEnv | undefined): boolean {
  return env?.AUTOMATION_DELIVERY_ENABLED === '1';
}

export function isValidE164(value: unknown): boolean {
  return typeof value === 'string' && E164_RE.test(value.trim());
}

/**
 * Resolve the configured from-number for a brand. LVLUP and Go Ninja can each have
 * their own 10DLC-registered number; when a messaging service is used instead, the
 * from-number is optional (the service picks the number). Returns `''` when nothing
 * is configured.
 *
 * A from-number is non-secret config (a published sending number), not a key.
 */
export type SmsFromEnv = {
  TWILIO_FROM_LVLUP?: string;
  TWILIO_FROM_GONINJA?: string;
};

export function smsFromFor(env: SmsFromEnv | undefined, brand?: 'lvlup' | 'goninja' | null): string {
  if (!env) return '';
  const perBrand = brand === 'goninja'
    ? env.TWILIO_FROM_GONINJA
    : brand === 'lvlup'
      ? env.TWILIO_FROM_LVLUP
      : '';
  return String(perBrand || '').trim();
}

/**
 * The single SMS choke point. Enforces the gate, recipient validity, and consent,
 * then hands a clean `SmsMessage` to the injected sender.
 *
 * Throws a `CrmError` (never silently drops) when a send is refused, so a caller
 * can tell "disabled" from "suppressed" from "bad recipient". No network is touched
 * on any refusal.
 */
export async function sendSms(
  env: SendSmsEnv | undefined,
  req: SmsSendRequest,
  deps: SendSmsDeps,
): Promise<SendSmsResult> {
  // 1) Gate — default off means no network, the same flag email and the automation
  //    engine use, so one flip controls every channel.
  if (!smsDeliveryEnabled(env)) {
    throw new CrmError(403, 'sms_delivery_disabled', 'SMS delivery is off. AUTOMATION_DELIVERY_ENABLED=1 is required to send.');
  }

  // 2) Shape checks. A bad recipient never reaches a provider.
  if (!req || !isValidE164(req.to)) {
    throw new CrmError(400, 'bad_recipient', 'A valid E.164 recipient phone number is required.');
  }
  const plan = planDelivery(env, 'sms', req.to);
  if (plan.action === 'drop') {
    const code = plan.reason === 'redirect_missing' ? 'redirect_missing' : 'parked_recipient';
    const message = plan.reason === 'redirect_missing'
      ? 'Redirect mode has no allowed number for this message.'
      : 'This copy only messages numbers on the outbound allowlist.';
    throw new CrmError(403, code, message);
  }
  if (!deliveryAllowed(env, plan.to) || !isValidE164(plan.to)) {
    throw new CrmError(403, 'parked_recipient', 'This copy only messages numbers on the outbound allowlist.');
  }
  if (!String(req.body || '').trim()) {
    throw new CrmError(400, 'sms_body_required', 'An SMS needs a non-empty body.');
  }
  if (req.kind !== 'marketing' && req.kind !== 'transactional') {
    throw new CrmError(400, 'sms_kind_required', 'SMS kind must be marketing or transactional.');
  }

  // 3) Consent. A hard suppression blocks everything, including transactional.
  if (req.hardSuppressed === true) {
    throw new CrmError(403, 'recipient_suppressed', 'This recipient is suppressed and cannot be texted.');
  }
  // Marketing additionally requires a live opt-in — the same rule email and the
  // automation engine apply, so there is one definition of "marketing is suppressed".
  if (req.kind === 'marketing' && marketingSuppressed({ marketing: true }, { marketing: req.marketingOptIn === true })) {
    throw new CrmError(403, 'marketing_opt_out', 'This recipient has not opted in to marketing SMS.');
  }

  // The unified hard-suppression store is the authority on an inbound STOP. It is
  // consulted HERE so a STOP is honored on every path — even when a caller passed
  // hardSuppressed:false. A true result blocks every kind, transactional included.
  // Lookup uses the original number, not a redirect number.
  if (deps && deps.checkSuppressed && (await deps.checkSuppressed(req.to.trim()))) {
    throw new CrmError(403, 'recipient_suppressed', 'This recipient is suppressed and cannot be texted.');
  }

  if (!deps || typeof deps.sender !== 'function') {
    throw new CrmError(500, 'sms_sender_unavailable', 'No SMS sender is configured.');
  }

  // 4) Transport. Only the channel fields cross — kind/consent stay here. `from` is
  //    passed only when the caller set it; otherwise the adapter's configured
  //    messaging service / from-number is used.
  const message: SmsMessage = {
    to: plan.to,
    body: applyTestPrefix(req.body, plan.prefix),
    ...(req.from != null && String(req.from).trim() ? { from: String(req.from).trim() } : {}),
    ...(req.messagingServiceSid != null && String(req.messagingServiceSid).trim()
      ? { messagingServiceSid: String(req.messagingServiceSid).trim() }
      : {}),
  };
  const { providerMessageId } = await deps.sender(message);
  return { sent: true, kind: req.kind, providerMessageId, originalMasked: plan.originalMasked, deliveredTo: plan.to };
}
