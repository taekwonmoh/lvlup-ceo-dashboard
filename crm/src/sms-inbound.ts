/**
 * Inbound Twilio SMS webhook — carrier STOP / START / HELP keyword handling.
 *
 * This is the receive-side half of SMS consent. Twilio POSTs an inbound message
 * here; a STOP keyword hard-suppresses the sender's number in the unified store
 * (`message-suppressions.ts`), a START keyword lifts it, and HELP is a no-op (the
 * carrier auto-replies for a registered 10DLC campaign). It sends nothing new and
 * holds no card data — it only records consent.
 *
 * Posture mirrors the Authorize.net webhook (`authnet-webhook.ts`):
 *   - Disabled unless `TWILIO_AUTH_TOKEN` is set. An unconfigured deploy answers
 *     the route with 404 and exposes nothing.
 *   - The `X-Twilio-Signature` is verified constant-time BEFORE any side effect. A
 *     mismatch is 401; the auth token is never echoed.
 *   - A STOP is naturally idempotent (the store upserts), so repeated STOPs
 *     converge on the same suppressed state.
 *
 * Twilio inbound signature spec: `X-Twilio-Signature` =
 *   base64( HMAC-SHA1( authToken, fullUrl + concat(name+value for each POST param,
 *   sorted by param name) ) )
 * where `fullUrl` is the exact URL Twilio was configured to POST to (scheme, host,
 * path, and any query string). We recompute over the parsed form params and the
 * configured URL and compare constant-time. See `docs/sms-twilio.md`.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { suppress, unsuppress, type Queryable } from './message-suppressions.ts';

/** Lower-cased header Twilio signs the request with. */
export const TWILIO_SIGNATURE_HEADER = 'x-twilio-signature';

/** Env this endpoint reads. The auth token alone turns the route on. */
export type TwilioInboundEnv = {
  /** Twilio Auth Token. Absent → the route is disabled (404). The signing key. */
  TWILIO_AUTH_TOKEN?: string;
  /**
   * The EXACT public URL Twilio is configured to POST to, used as the signing
   * base. Twilio signs the URL it was told to call, which behind a proxy can
   * differ from the URL the Worker observes (scheme/host rewrites). When set, this
   * wins; otherwise the observed request URL is used.
   */
  TWILIO_INBOUND_WEBHOOK_URL?: string;
};

/** STOP-family keywords: any one suppresses the sender's number. */
const STOP_KEYWORDS = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT']);
/** START-family keywords: any one lifts a suppression. */
const START_KEYWORDS = new Set(['START', 'YES', 'UNSTOP']);
/** HELP keyword: informational, no consent-state change. */
const HELP_KEYWORDS = new Set(['HELP', 'INFO']);

export type InboundKeyword = 'stop' | 'start' | 'help' | 'none';

/**
 * Classify an inbound SMS body into a consent action. Carriers match a keyword
 * case-insensitively; a real STOP message is just the keyword, so we match the
 * trimmed, upper-cased body AND, leniently, its first whitespace-delimited word
 * (people send "STOP please"). Anything else is `none`.
 */
export function classifyInboundKeyword(body: unknown): InboundKeyword {
  if (typeof body !== 'string') return 'none';
  const normalized = body.trim().toUpperCase();
  if (!normalized) return 'none';
  const first = normalized.split(/\s+/)[0];
  const hit = (set: Set<string>) => set.has(normalized) || set.has(first);
  if (hit(STOP_KEYWORDS)) return 'stop';
  if (hit(START_KEYWORDS)) return 'start';
  if (hit(HELP_KEYWORDS)) return 'help';
  return 'none';
}

/**
 * Parse an `application/x-www-form-urlencoded` body into a flat map (last value
 * wins — Twilio sends unique keys). Never throws on odd input.
 */
export function parseFormBody(rawBody: string): Record<string, string> {
  const out: Record<string, string> = {};
  const params = new URLSearchParams(rawBody || '');
  for (const [k, v] of params) out[k] = v;
  return out;
}

/**
 * Twilio's signature base: the full URL followed by each POST param's name then
 * value, concatenated in alphabetical order of the names. Pure, so it is unit
 * testable against Twilio's documented example.
 */
export function twilioSignatureBase(url: string, params: Record<string, string>): string {
  const names = Object.keys(params).sort();
  let base = url;
  for (const name of names) base += name + params[name];
  return base;
}

function b64EqualConstantTime(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * Verify the `X-Twilio-Signature` header. Returns false — never throws — on a
 * missing token, missing header, or any mismatch, so "unverifiable" and "wrong"
 * are treated identically. The compare is constant-time.
 */
export function verifyTwilioSignature(
  url: string,
  params: Record<string, string>,
  header: string | null | undefined,
  authToken: string | null | undefined,
): boolean {
  if (!authToken) return false;
  if (!header) return false;
  const base = twilioSignatureBase(url, params);
  const expected = createHmac('sha1', authToken).update(base, 'utf8').digest('base64');
  return b64EqualConstantTime(header.trim(), expected);
}

/** Empty TwiML — an explicit "no app-level reply" (carrier handles STOP replies). */
export const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';

/**
 * Record an inbound SMS in `inbound_messages` (the "received" half of the messaging
 * history). Best-effort and additive: it runs AFTER the signature check and consent
 * handling, is wrapped by the caller so a write failure (including the table not yet
 * existing) never blocks the carrier reply, and holds leak-safe columns only. The body
 * is bounded to the column's length; the keyword is the consent classification so a
 * STOP reply still shows in history as what it was.
 */
export async function recordInboundSms(
  pool: Queryable,
  message: { from: string; body: string; providerMessageId: string | null; keyword: InboundKeyword },
): Promise<void> {
  await pool.query(
    `insert into inbound_messages (channel, from_address, body, provider_message_id, keyword)
     values ('sms', $1, $2, $3, $4)`,
    [message.from, String(message.body || '').slice(0, 4000), message.providerMessageId, message.keyword],
  );
}

export type InboundResponse = { status: number; body: unknown; text?: string; contentType?: string };

/** True when the request targets the inbound Twilio SMS route. */
export function isTwilioInboundPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'webhooks' && parts[2] === 'twilio-inbound';
}

/**
 * Handle `POST /v1/webhooks/twilio-inbound`.
 *
 * Disabled (404) without `TWILIO_AUTH_TOKEN`. Otherwise verify the signature over
 * the parsed params + configured URL (401 on mismatch) BEFORE any write, then
 * apply the keyword: STOP → suppress, START → unsuppress, HELP/none → no state
 * change. Always answers Twilio with empty TwiML (200) so no duplicate reply is
 * sent. The auth token and the phone number are never echoed in the response.
 */
export async function handleTwilioInbound(input: {
  method: string;
  parts: string[];
  rawBody: string;
  /** The URL the Worker observed; used as the signing base when no override is set. */
  requestUrl: string;
  signature: string | null | undefined;
  env: TwilioInboundEnv;
  pool: Queryable;
}): Promise<InboundResponse | null> {
  if (!isTwilioInboundPath(input.method, input.parts)) return null;

  const authToken = input.env.TWILIO_AUTH_TOKEN;
  if (!authToken) {
    // Not configured → the route does not exist as far as the outside world knows.
    return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
  }

  const params = parseFormBody(input.rawBody);
  const signingUrl = String(input.env.TWILIO_INBOUND_WEBHOOK_URL || '').trim() || input.requestUrl;

  // Constant-time signature check BEFORE any write.
  if (!verifyTwilioSignature(signingUrl, params, input.signature, authToken)) {
    return { status: 401, body: { error: { code: 'bad_signature', message: 'Invalid webhook signature.' } } };
  }

  const from = params.From || '';
  const action = classifyInboundKeyword(params.Body);

  let applied: 'suppressed' | 'unsuppressed' | 'none' = 'none';
  if (from) {
    if (action === 'stop') {
      await suppress(input.pool, 'sms', from, 'sms_stop');
      applied = 'suppressed';
    } else if (action === 'start') {
      await unsuppress(input.pool, 'sms', from);
      applied = 'unsuppressed';
    }
    // HELP / none: no consent-state change. The carrier auto-replies to HELP for a
    // registered 10DLC campaign, so we intentionally do not send our own reply.

    // Record the inbound message for the history view. Best-effort: a write failure
    // (or a missing table on an un-migrated deploy) must never stop the carrier reply.
    try {
      await recordInboundSms(input.pool, {
        from,
        body: params.Body || '',
        providerMessageId: params.MessageSid || params.SmsSid || null,
        keyword: action,
      });
    } catch {
      // Swallow: consent was already applied and the webhook still acks below.
    }
  }

  // Twilio accepts empty TwiML as "message received, nothing to send back".
  return { status: 200, text: EMPTY_TWIML, contentType: 'text/xml; charset=utf-8', body: undefined };
}
