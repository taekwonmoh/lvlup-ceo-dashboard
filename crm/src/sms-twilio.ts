/**
 * Twilio SMS adapter — the first concrete `SmsSender`.
 *
 * It POSTs one message to the Twilio Messages API and returns the provider message
 * id (`sid`). It performs NO gating and NO consent logic: that is the choke point's
 * job (`sms-send.ts`). This module is only reached once `sendSms` has decided a
 * message may go out. The interface is intentionally narrow so another provider
 * (Telnyx, Bandwidth, …) could slot in behind the same `SmsSender` type.
 *
 * Twilio specifics:
 *   - Endpoint: `https://api.twilio.com/2010-04-01/Accounts/<AccountSid>/Messages.json`
 *   - Auth: HTTP Basic, username = Account SID, password = Auth Token.
 *   - Body: `application/x-www-form-urlencoded`, fields `To`, `Body`, and EITHER
 *     `MessagingServiceSid` (PREFERRED — required for 10DLC A2P routing) OR `From`.
 *     When a messaging service is configured, Twilio picks the sending number from
 *     the pool, so the messaging service wins over a bare `From`.
 *
 * Safety: the Auth Token is sent only in the `Authorization` header of the actual
 * POST, never placed in a response, a thrown error, or a log. A non-2xx / Twilio
 * error body is mapped to a `CrmError` carrying only the HTTP status and Twilio's
 * numeric `code` — never the raw `message` (which can echo the recipient number or
 * request contents) and never the Auth Token or the recipient number.
 */
import { CrmError } from './errors.ts';
import type { SmsMessage, SmsSender } from './sms-send.ts';

/** Twilio API base. The full endpoint embeds the Account SID (see `twilioEndpoint`). */
export const TWILIO_API_BASE = 'https://api.twilio.com/2010-04-01';

/** Build the per-account Messages endpoint. The Account SID is not a secret. */
export function twilioEndpoint(accountSid: string): string {
  return `${TWILIO_API_BASE}/Accounts/${encodeURIComponent(accountSid)}/Messages.json`;
}

export type TwilioDeps = {
  /** Twilio Account SID (`AC...`). Public-ish identifier; goes in the URL + Basic username. */
  accountSid: string;
  /** Twilio Auth Token. SECRET. Sent only as the Basic-auth password. */
  authToken: string;
  /**
   * PREFERRED sending identity for 10DLC: a Messaging Service SID (`MG...`). When
   * set, Twilio routes through the registered A2P campaign and picks the number.
   */
  messagingServiceSid?: string;
  /** Fallback sending identity: a per-number E.164 `From`. Used only when no service SID. */
  from?: string;
  /** Injected in tests. Defaults to the global fetch. */
  fetch?: typeof fetch;
};

type TwilioOkResponse = { sid?: string };
type TwilioErrorResponse = { code?: number; message?: string; status?: number };

function safeParse(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Base64 of an ASCII string (Account SID / Auth Token are ASCII). */
function basicAuth(user: string, pass: string): string {
  const raw = `${user}:${pass}`;
  if (typeof btoa === 'function') return btoa(raw);
  // Node fallback when btoa is unavailable.
  return Buffer.from(raw, 'utf8').toString('base64');
}

/**
 * Send one SMS through Twilio.
 *
 * Returns `{ providerMessageId }` (Twilio's `sid`) on success. Throws a `CrmError`
 * when credentials or a sending identity are missing, the provider is unreachable,
 * the HTTP status is non-2xx, or the body carries no `sid`. The error never contains
 * the Auth Token or the recipient number.
 */
export async function sendViaTwilio(msg: SmsMessage, deps: TwilioDeps): Promise<{ providerMessageId: string }> {
  const accountSid = (deps.accountSid || '').trim();
  const authToken = (deps.authToken || '').trim();
  if (!accountSid || !authToken) {
    throw new CrmError(500, 'sms_credentials_missing', 'A Twilio Account SID and Auth Token are required to send SMS.');
  }

  // A sending identity is required. A SID on the message (one school) wins over
  // the adapter default. A From on the message wins over the adapter default
  // when no SID was chosen. The adapter default still prefers its own service
  // over its own From, which is the 10DLC path.
  const messagingServiceSid = (msg.messagingServiceSid || deps.messagingServiceSid || '').trim();
  const fromNumber = (msg.from || deps.from || '').trim();
  if (!messagingServiceSid && !fromNumber) {
    throw new CrmError(500, 'sms_sender_identity_missing', 'A Twilio Messaging Service SID or From number is required.');
  }

  const doFetch = deps.fetch || (globalThis.fetch as typeof fetch | undefined);
  if (!doFetch) {
    throw new CrmError(500, 'fetch_unavailable', 'No fetch implementation is available to send SMS.');
  }

  // Form-encoded body. MessagingServiceSid is preferred for 10DLC; From is the
  // fallback. We never set both — the service, when present, owns the routing.
  const form = new URLSearchParams();
  form.set('To', msg.to);
  form.set('Body', msg.body);
  if (messagingServiceSid) {
    form.set('MessagingServiceSid', messagingServiceSid);
  } else {
    form.set('From', fromNumber);
  }

  let res: Response;
  try {
    res = await doFetch(twilioEndpoint(accountSid), {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${basicAuth(accountSid, authToken)}`,
      },
      body: form.toString(),
    });
  } catch (err) {
    // The cause is a transport message (e.g. DNS/TLS), not a recipient or token.
    throw new CrmError(502, 'sms_provider_unreachable', 'Could not reach the SMS provider.', {
      cause: err instanceof Error ? err.message : String(err),
    });
  }

  const text = await res.text();

  if (!res.ok) {
    const parsed = (safeParse(text) || {}) as TwilioErrorResponse;
    // Keep ONLY Twilio's numeric error code and the HTTP status. The provider
    // `message` can echo the recipient number or field contents, so it is dropped.
    const providerCode = typeof parsed.code === 'number' ? parsed.code : null;
    throw new CrmError(502, 'sms_provider_error', 'The SMS provider rejected the send.', {
      providerStatus: res.status,
      ...(providerCode != null ? { providerCode } : {}),
    });
  }

  const parsed = (safeParse(text) || {}) as TwilioOkResponse;
  const id = typeof parsed.sid === 'string' ? parsed.sid.trim() : '';
  if (!id) {
    throw new CrmError(502, 'sms_provider_bad_response', 'The SMS provider did not return a message id.');
  }
  return { providerMessageId: id };
}

/**
 * Bind Twilio credentials (and optional fetch) into a provider-agnostic `SmsSender`.
 * `sendSms` calls the result; the Auth Token stays captured in the closure and never
 * travels through the message or the choke point.
 */
export function twilioSender(deps: TwilioDeps): SmsSender {
  return (msg: SmsMessage) => sendViaTwilio(msg, deps);
}
