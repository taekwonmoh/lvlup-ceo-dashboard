/**
 * Provider-agnostic email choke point.
 *
 * `sendEmail` is the SINGLE place transactional and sequence code will later call
 * to put an email on the wire. It does the policy; a concrete `EmailSender`
 * (e.g. `resendSender` in `email-resend.ts`) does the transport. Nothing else in
 * the CRM should call a provider directly.
 *
 * Posture mirrors the payments gate (`authorize.ts`):
 *   - Default OFF. Unless `AUTOMATION_DELIVERY_ENABLED === '1'` it refuses with
 *     NO network — the same "flag is the only thing that lets a message reach the
 *     network" rule the delivery flags already carry.
 *   - It never sends to an empty/invalid recipient.
 *   - Consent is enforced HERE, so it cannot be forgotten by a caller:
 *       * a hard unsubscribe / global suppression blocks EVERY kind, transactional
 *         included;
 *       * a MARKETING send additionally requires a live opt-in (reusing the same
 *         `marketingSuppressed` rule the automation engine uses);
 *       * a TRANSACTIONAL send (receipt, failed-payment, waiver) is exempt from the
 *         opt-in requirement but still respects the hard suppression.
 *
 * This item builds the choke point and the Resend adapter only. Wiring the Day
 * 7/14/30 sequences and transactional emails to call it is the separate
 * `com-connect` / `com-transactional` work.
 */
import { CrmError } from './errors.ts';
import { marketingSuppressed } from './automations.ts';
import { applyTestPrefix, deliveryAllowed, planDelivery, type DeliveryGuardEnv } from './parked-access.ts';
import { oneClickHeaders, unsubscribeHeaders, type UnsubscribeHeaderEnv } from './unsubscribe.ts';

/** The transport contract. A provider adapter implements exactly this. */
export type EmailMessage = {
  to: string;
  from: string;
  subject: string;
  html?: string;
  text?: string;
  replyTo?: string | string[];
  /**
   * Extra RFC headers the adapter must set on the outgoing message. Used for the
   * one-click unsubscribe headers (`List-Unsubscribe` / `List-Unsubscribe-Post`)
   * that `sendEmail` attaches to a marketing send; a provider that cannot set
   * headers simply ignores it.
   */
  headers?: Record<string, string>;
  /** The mail service sends one email for one key, however often it is asked within 24 hours. */
  idempotencyKey?: string;
  /** Inline images. `contentId` is the cid used in the HTML. */
  attachments?: { filename: string; content: string; contentType?: string; contentId?: string }[];
};

export type EmailSender = (msg: EmailMessage) => Promise<{ providerMessageId: string }>;

/**
 * Marketing vs transactional. This distinction is the API contract
 * `com-transactional` and `com-connect` must set correctly:
 *   - `marketing`: promotional / lifecycle nurture. Needs a live opt-in.
 *   - `transactional`: a receipt, a failed-payment notice, a waiver, a booking
 *     confirmation — tied to an action the family took. Exempt from the opt-in,
 *     but still blocked by a hard unsubscribe.
 */
export type EmailKind = 'marketing' | 'transactional';

export type EmailSendRequest = EmailMessage & {
  kind: EmailKind;
  /**
   * The recipient's marketing opt-in state. REQUIRED (effectively) for a
   * `marketing` send — absent/false means suppressed. Ignored for transactional.
   */
  marketingOptIn?: boolean;
  /** A newsletter's own stop link, for its header. It stops newsletters and nothing else. */
  unsubscribeUrl?: string;
  /**
   * A hard unsubscribe / global suppression (e.g. a bounce/complaint suppression
   * or an "unsubscribe from everything" flag). When true, NOTHING is sent — not
   * even a transactional message.
   */
  hardSuppressed?: boolean;
};

export type SendEmailEnv = {
  AUTOMATION_DELIVERY_ENABLED?: string;
  CRM_PARKED?: string;
  CRM_PARKED_ALLOWLIST?: string;
} & DeliveryGuardEnv & UnsubscribeHeaderEnv;

export type SendEmailDeps = {
  /** The concrete provider. In prod this is `resendSender({ apiKey })`. */
  sender: EmailSender;
  /**
   * Optional hard-suppression lookup over the unified suppression store
   * (`message-suppressions.ts`). When provided, a `true` result refuses the send
   * on EVERY kind — transactional included — exactly like `req.hardSuppressed`.
   * This is how an inbound STOP / email unsubscribe is honored even when a caller
   * forgot to resolve the suppression itself: the choke point consults the store.
   * Left undefined (e.g. in a unit test with no DB) it is simply skipped.
   */
  checkSuppressed?: (address: string) => boolean | Promise<boolean>;
};

export type SendEmailResult = {
  sent: true;
  kind: EmailKind;
  providerMessageId: string;
  /** Set when the message was rewritten to the redirect inbox. Masked, safe to log. */
  originalMasked: string | null;
  deliveredTo: string;
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** True only when the delivery flag is explicitly `'1'`. Absence is off. */
export function emailDeliveryEnabled(env: SendEmailEnv | undefined): boolean {
  return env?.AUTOMATION_DELIVERY_ENABLED === '1';
}

/**
 * What an error while sending means. refused: the service did not take the message. busy: it did
 * not take it and says to ask again in a moment. unclear: the answer was lost, or the service had
 * a problem of its own, so the message may have gone out.
 */
export type SendProblem = 'refused' | 'busy' | 'unclear';

export function sendProblem(err: unknown): SendProblem {
  if (!(err instanceof CrmError) || /_provider_(unreachable|bad_response)$/.test(err.code)) return 'unclear';
  if (!err.code.endsWith('_provider_error')) return 'refused';
  const status = Number(err.details?.providerStatus);
  if (status === 429) return /quota/.test(String(err.details?.providerCode)) ? 'refused' : 'busy';
  return status >= 400 && status < 500 && status !== 408 && status !== 409 ? 'refused' : 'unclear';
}

/** The GymDesk load gives a parent with no email a made-up address (guardianEmailKey in import-job.ts). Nobody reads it. */
export const isMadeUpEmail = (value: unknown): boolean => /@placeholder\.invalid$/i.test(String(value ?? '').trim());

export function isValidEmail(value: unknown): boolean {
  return typeof value === 'string' && EMAIL_RE.test(value.trim());
}

/**
 * A from-address may be a bare `a@b.com` or a display form `Name <a@b.com>`
 * (both valid for a sender). The recipient (`to`) is always a bare address.
 */
export function isValidFromAddress(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  const angled = trimmed.match(/<([^>]+)>\s*$/);
  return isValidEmail(angled ? angled[1] : trimmed);
}

/**
 * Resolve the verified from-address for a brand. LVLUP and Go Ninja can each have
 * their own verified sending identity; `RESEND_FROM` is the shared default. Returns
 * `''` when nothing is configured (the caller then has nothing to send from).
 *
 * The from-address is non-secret config (a verified identity), not a key.
 */
export type FromAddressEnv = {
  RESEND_FROM?: string;
  RESEND_FROM_LVLUP?: string;
  RESEND_FROM_GONINJA?: string;
};

export function fromAddressFor(env: FromAddressEnv | undefined, brand?: 'lvlup' | 'goninja' | null): string {
  if (!env) return '';
  const perBrand = brand === 'goninja'
    ? env.RESEND_FROM_GONINJA
    : brand === 'lvlup'
      ? env.RESEND_FROM_LVLUP
      : '';
  return String(perBrand || env.RESEND_FROM || '').trim();
}

/**
 * The single email choke point. Enforces the gate, recipient validity, and
 * consent, then hands a clean `EmailMessage` to the injected sender.
 *
 * Throws a `CrmError` (never silently drops) when a send is refused, so a caller
 * can tell "disabled" from "suppressed" from "bad recipient". No network is
 * touched on any refusal.
 */
export async function sendEmail(
  env: SendEmailEnv | undefined,
  req: EmailSendRequest,
  deps: SendEmailDeps,
): Promise<SendEmailResult> {
  // 1) Gate — default off means no network, exactly like the charge gate.
  if (!emailDeliveryEnabled(env)) {
    throw new CrmError(403, 'email_delivery_disabled', 'Email delivery is off. AUTOMATION_DELIVERY_ENABLED=1 is required to send.');
  }

  // 2) Shape checks. A bad recipient never reaches a provider.
  if (!req || !isValidEmail(req.to)) {
    throw new CrmError(400, 'bad_recipient', 'A valid recipient email address is required.');
  }
  const plan = planDelivery(env, 'email', req.to);
  if (plan.action === 'drop') {
    const code = plan.reason === 'redirect_missing' ? 'redirect_missing' : 'parked_recipient';
    const message = plan.reason === 'redirect_missing'
      ? 'Redirect mode has no allowed inbox for this message.'
      : 'This copy only messages addresses on the outbound allowlist.';
    throw new CrmError(403, code, message);
  }
  if (!deliveryAllowed(env, plan.to)) {
    throw new CrmError(403, 'parked_recipient', 'This copy only messages addresses on the outbound allowlist.');
  }
  if (!isValidFromAddress(req.from)) {
    throw new CrmError(400, 'bad_sender', 'A valid from address is required.');
  }
  if (!String(req.subject || '').trim()) {
    throw new CrmError(400, 'email_subject_required', 'An email subject is required.');
  }
  if (!String(req.html || '').trim() && !String(req.text || '').trim()) {
    throw new CrmError(400, 'email_body_required', 'An email needs an html or text body.');
  }
  if (req.kind !== 'marketing' && req.kind !== 'transactional') {
    throw new CrmError(400, 'email_kind_required', 'Email kind must be marketing or transactional.');
  }

  // 3) Consent. A hard suppression blocks everything, including transactional.
  if (req.hardSuppressed === true) {
    throw new CrmError(403, 'recipient_suppressed', 'This recipient is suppressed and cannot be emailed.');
  }
  // Marketing additionally requires a live opt-in — the same rule the automation
  // engine applies, so there is one definition of "marketing is suppressed".
  if (req.kind === 'marketing' && marketingSuppressed({ marketing: true }, { marketing: req.marketingOptIn === true })) {
    throw new CrmError(403, 'marketing_opt_out', 'This recipient has not opted in to marketing email.');
  }

  // The unified hard-suppression store is the authority on STOP / unsubscribe. It
  // is consulted HERE so a suppression is honored on every path — even when a
  // caller passed hardSuppressed:false (it simply had not resolved it). A true
  // result blocks every kind, transactional included, like the static flag above.
  // The lookup uses the original address, not a redirect inbox.
  if (deps && deps.checkSuppressed && (await deps.checkSuppressed(req.to.trim()))) {
    throw new CrmError(403, 'recipient_suppressed', 'This recipient is suppressed and cannot be emailed.');
  }

  if (!deps || typeof deps.sender !== 'function') {
    throw new CrmError(500, 'email_sender_unavailable', 'No email sender is configured.');
  }

  // 4) Transport. Only the channel fields cross — kind/consent stay here. A
  //    marketing email also carries one-click unsubscribe headers so Gmail/Apple
  //    render a native unsubscribe; the token is minted for THIS recipient.
  const unsubHeaders = req.unsubscribeUrl ? oneClickHeaders(req.unsubscribeUrl) : req.kind === 'marketing'
    ? unsubscribeHeaders(env as UnsubscribeHeaderEnv | undefined, req.to.trim())
    : {};
  const message: EmailMessage = {
    to: plan.to,
    from: req.from.trim(),
    subject: applyTestPrefix(req.subject, plan.prefix),
    ...(req.html != null ? { html: applyTestPrefix(req.html, plan.prefix) } : {}),
    ...(req.text != null ? { text: applyTestPrefix(req.text, plan.prefix) } : {}),
    ...(req.replyTo != null ? { replyTo: req.replyTo } : {}),
    ...(Object.keys(unsubHeaders).length ? { headers: unsubHeaders } : {}),
    ...(req.idempotencyKey ? { idempotencyKey: req.idempotencyKey } : {}),
    ...(req.attachments && req.attachments.length ? { attachments: req.attachments } : {}),
  };
  const { providerMessageId } = await deps.sender(message);
  return { sent: true, kind: req.kind, providerMessageId, originalMasked: plan.originalMasked, deliveredTo: plan.to };
}
