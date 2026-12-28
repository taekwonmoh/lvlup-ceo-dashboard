/**
 * Email one-click unsubscribe — signed-token endpoint + List-Unsubscribe headers.
 *
 * Two halves:
 *   1. OUTBOUND: `sendEmail` attaches `List-Unsubscribe` + `List-Unsubscribe-Post`
 *      to a marketing email (via `unsubscribeHeaders`). Gmail/Apple then render a
 *      native one-click unsubscribe. Each recipient gets a token signed to THEM,
 *      so the link only ever suppresses the address it was minted for.
 *   2. INBOUND: `GET|POST /v1/unsubscribe?t=<token>` (`handleUnsubscribe`) verifies
 *      the HMAC token and, only on a valid signature, suppresses that email in the
 *      unified store (`message-suppressions.ts`) — or revokes marketing only, when
 *      the token's scope says so. An unsigned / forged / altered token does
 *      nothing (400); there is no open action and no PII is trusted from the query.
 *
 * Token design (mirrors the HMAC pattern in `photo-sign.ts`, but NON-expiring):
 * an unsubscribe link in an email people keep for months must still work, so the
 * token carries no expiry. It is `base64url(payload) + '.' + hex(sig)` where
 * `payload = "<channel>\n<address>\n<scope>"` and `sig = HMAC-SHA256(secret,
 * payload)`. The address rides inside the signed, base64-encoded payload rather
 * than as a readable query parameter, and the signature is what authorizes the
 * action — a tampered address changes the payload and fails verification.
 *
 * Scope:
 *   - `all`       → a HARD suppression of that email (blocks transactional too).
 *                   This is what a marketing one-click unsubscribe does.
 *   - `marketing` → newsletters and other marketing only; receipts still flow. This is the
 *                   link in every newsletter.
 */
import { photoSecret, signParts, safeEqual } from './photo-sign.ts';
import { stopNewsletters } from './newsletter-optouts.ts';
import { suppress, normalizeSuppressionAddress, type Queryable } from './message-suppressions.ts';

export type UnsubscribeScope = 'all' | 'marketing';

/** Env the outbound header builder reads. All non-secret config. */
export type UnsubscribeHeaderEnv = {
  /** HMAC secret for signing the token. Shared with the photo/session tokens. */
  CRM_TOKEN_SECRET?: string;
  /**
   * The public https origin the API is reachable at, e.g.
   * `https://api.lvlupma.com`. The one-click URL is `<base>/v1/unsubscribe?t=…`.
   * Absent ⇒ no https List-Unsubscribe entry is emitted (the mailto still is).
   */
  CRM_PUBLIC_BASE_URL?: string;
  /**
   * A mailbox that an unsubscribe email can be sent to as the RFC-2369 fallback,
   * e.g. `unsubscribe@mail.lvlupma.com`. Absent ⇒ no mailto entry is emitted.
   */
  UNSUBSCRIBE_MAILTO?: string;
};

/** The HMAC secret for the unsubscribe token (reuses the shared token secret). */
export function unsubscribeSecret(env: { CRM_TOKEN_SECRET?: string } | undefined): string {
  return photoSecret(env || {});
}

function b64urlEncode(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(s: string): string | null {
  try {
    const padded = s.replace(/-/g, '+').replace(/_/g, '/');
    return Buffer.from(padded, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Mint a one-click unsubscribe token for one address. `channel` is `'email'`
 * today (the only channel with a link-based unsubscribe); `scope` defaults to the
 * hard `all`. Returns `null` when the address cannot be normalized.
 */
export function unsubscribeToken(
  secret: string,
  address: string,
  scope: UnsubscribeScope = 'all',
  channel: 'email' = 'email',
): string | null {
  const normalized = normalizeSuppressionAddress(channel, address);
  if (!normalized) return null;
  const payload = [channel, normalized, scope].join('\n');
  const sig = signParts(secret, ['unsub', payload]);
  return b64urlEncode(payload) + '.' + sig;
}

export type ParsedUnsubToken = { channel: 'email'; address: string; scope: UnsubscribeScope };

/**
 * Verify and decode a token. Returns the payload only when the signature matches
 * (constant-time); any tampering, a bad shape, an unknown scope, or a
 * non-normalizable address returns `null`. Never throws.
 */
export function verifyUnsubscribeToken(secret: string, token: unknown): ParsedUnsubToken | null {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const dot = token.lastIndexOf('.');
  const encoded = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!encoded || !sig) return null;
  const payload = b64urlDecode(encoded);
  if (payload == null) return null;
  const expected = signParts(secret, ['unsub', payload]);
  if (!safeEqual(sig, expected)) return null;
  const parts = payload.split('\n');
  if (parts.length !== 3) return null;
  const [channel, address, scope] = parts;
  if (channel !== 'email') return null;
  if (scope !== 'all' && scope !== 'marketing') return null;
  if (!normalizeSuppressionAddress('email', address)) return null;
  return { channel: 'email', address, scope };
}

/**
 * Build the `List-Unsubscribe` / `List-Unsubscribe-Post` headers for one marketing
 * recipient, or `{}` when nothing is configured (no secret). The URL entry needs a
 * public base; the mailto entry needs a configured mailbox — each is emitted only
 * when available, and if neither is, no headers are returned.
 *
 * `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058) is set only when
 * there is an https URL for the provider to POST to.
 */
export function unsubscribeHeaders(
  env: UnsubscribeHeaderEnv | undefined,
  address: string,
): Record<string, string> {
  if (!env) return {};
  const secret = unsubscribeSecret(env);
  const token = unsubscribeToken(secret, address, 'all');
  if (!token) return {};
  const entries: string[] = [];
  const mailto = String(env.UNSUBSCRIBE_MAILTO || '').trim();
  if (mailto) entries.push(`<mailto:${mailto}?subject=unsubscribe>`);
  const base = String(env.CRM_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  let hasUrl = false;
  if (base) {
    entries.push(`<${base}/v1/unsubscribe?t=${encodeURIComponent(token)}>`);
    hasUrl = true;
  }
  if (!entries.length) return {};
  const headers: Record<string, string> = { 'List-Unsubscribe': entries.join(', ') };
  // One-Click POST only makes sense when there is a URL endpoint to POST to.
  if (hasUrl) headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
  return headers;
}

/**
 * Where the stop link of a newsletter points: the CRM's own address, which answers from the first
 * day. CRM_PUBLIC_BASE_URL is not used on purpose. Where it is set it says lvlupma.com, and that site
 * does not pass /v1/unsubscribe on yet. Once it does, this can say https://lvlupma.com.
 */
const NEWSLETTER_LINK_BASE = { live: 'https://lvlup-crm-api-prod.mike-moh.workers.dev', sandbox: 'https://lvlup-crm-api.mike-moh.workers.dev' };

/** Null when a link could not work: no secret to sign it with, or no real address. Then no newsletter goes out. */
export function newsletterUnsubscribeUrl(env: { CRM_TOKEN_SECRET?: string; AUTHORIZENET_MODE?: string } | undefined, address: string): string | null {
  const secret = String(env?.CRM_TOKEN_SECRET || '');
  const token = secret ? unsubscribeToken(secret, address, 'marketing') : null;
  return token && `${NEWSLETTER_LINK_BASE[env?.AUTHORIZENET_MODE === 'sandbox' ? 'sandbox' : 'live']}/v1/unsubscribe?t=${encodeURIComponent(token)}`;
}

/** The Unsubscribe button Gmail and Apple Mail show at the top. One press, no page. */
export const oneClickHeaders = (url: string): Record<string, string> => ({ 'List-Unsubscribe': `<${url}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });

/** Revoke the soft marketing opt-out for an email's guardian (scope `marketing`). */
async function revokeMarketing(db: Queryable, address: string): Promise<void> {
  // Set marketing=false on the guardian that owns this email. If no preferences
  // row exists yet, insert one. Matched case-insensitively on the stored email.
  await db.query(
    `insert into notification_preferences (guardian_id, marketing, marketing_revoked_at)
     select g.id, false, now() from guardians g where lower(g.email) = $1
     on conflict (guardian_id) do update
       set marketing = false, marketing_revoked_at = now()`,
    [address],
  );
}

export type UnsubscribeResult = { status: number; body: unknown; text?: string; contentType?: string };

const CONFIRM_HTML = (scope: UnsubscribeScope) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Unsubscribed</title></head>
<body style="font-family:system-ui,-apple-system,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#1a1a1a">
<h1 style="font-size:1.25rem">You're unsubscribed</h1>
<p>${scope === 'all'
    ? 'You will no longer receive messages at this address, except about your own payments, such as a receipt or a payment that was declined.'
    : 'You will not get newsletters at this address anymore. We will still email you about your own classes, events, and payments.'}</p>
</body></html>`;

/** True when the request targets the public unsubscribe route. */
export function isUnsubscribePath(method: string, parts: string[]): boolean {
  return (method === 'GET' || method === 'POST') && parts[0] === 'v1' && parts[1] === 'unsubscribe' && parts.length === 2;
}

/**
 * Handle `GET|POST /v1/unsubscribe?t=<token>`.
 *
 * Verify-before-act: an absent/forged/altered token does nothing (400). On a
 * valid token, suppress the email (`scope=all`) or revoke marketing only
 * (`scope=marketing`) — idempotently — and return a plain confirmation (an HTML
 * page for a human GET, JSON for a one-click POST). Public: no auth, never acts on
 * an unsigned request, and the handler is the only writer of the suppression it
 * creates.
 */
export async function handleUnsubscribe(input: {
  method: string;
  parts: string[];
  token: string | null;
  env: { CRM_TOKEN_SECRET?: string };
  pool: Queryable;
}): Promise<UnsubscribeResult | null> {
  if (!isUnsubscribePath(input.method, input.parts)) return null;

  const secret = unsubscribeSecret(input.env);
  const parsed = verifyUnsubscribeToken(secret, input.token);
  if (!parsed) {
    return { status: 400, body: { error: { code: 'bad_token', message: 'Invalid or missing unsubscribe token.' } } };
  }

  if (parsed.scope === 'marketing') {
    await stopNewsletters(input.pool, parsed.address, 'link');
    await revokeMarketing(input.pool, parsed.address);
  } else {
    await suppress(input.pool, 'email', parsed.address, 'email_unsubscribe');
  }

  if (input.method === 'POST') {
    // RFC 8058 one-click: the provider POSTs `List-Unsubscribe=One-Click`; a short
    // JSON ack is enough and expected.
    return { status: 200, body: { ok: true, unsubscribed: true, scope: parsed.scope } };
  }
  return { status: 200, body: undefined, text: CONFIRM_HTML(parsed.scope), contentType: 'text/html; charset=utf-8' };
}
