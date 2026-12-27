/**
 * Resend email adapter — the first concrete `EmailSender`.
 *
 * It POSTs one message to the Resend API and returns the provider message id.
 * It performs NO gating and NO consent logic: that is the choke point's job
 * (`email-send.ts`). This module is only reached once `sendEmail` has decided a
 * message may go out. The interface is intentionally narrow so another provider
 * (Postmark, SES, …) could slot in behind the same `EmailSender` type.
 *
 * Safety: the API key is sent only in the `Authorization` header of the actual
 * POST, never placed in a response, a thrown error, or a log. A non-2xx / error
 * body is mapped to a `CrmError` carrying only the provider's HTTP status and
 * machine error name — never the raw message, which can echo the recipient
 * address (PII) or request contents.
 */
import { CrmError } from './errors.ts';
import type { EmailMessage, EmailSender } from './email-send.ts';

/** The only endpoint this module ever POSTs to. */
export const RESEND_ENDPOINT = 'https://api.resend.com/emails';

export type ResendDeps = {
  /** The Resend API key (`re_...`). Sent only in the Authorization header. */
  apiKey: string;
  /** Injected in tests. Defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Set in tests. */
  timeoutMs?: number;
};

/** A mail service that does not answer never holds up a sale or the billing run longer than this. */
const TIMEOUT_MS = 10_000;

type ResendOkResponse = { id?: string };
type ResendErrorResponse = { name?: string; message?: string; statusCode?: number };

function safeParse(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Send one email through Resend.
 *
 * Returns `{ providerMessageId }` on success. Throws a `CrmError` when the key is
 * missing, the provider is unreachable or does not answer in time, the HTTP status is non-2xx, or the body
 * carries no id. The error never contains the API key or the recipient address.
 */
export async function sendViaResend(msg: EmailMessage, deps: ResendDeps): Promise<{ providerMessageId: string }> {
  const apiKey = (deps.apiKey || '').trim();
  if (!apiKey) {
    throw new CrmError(500, 'email_credentials_missing', 'A Resend API key is required to send email.');
  }
  const doFetch = deps.fetch || (globalThis.fetch as typeof fetch | undefined);
  if (!doFetch) {
    throw new CrmError(500, 'fetch_unavailable', 'No fetch implementation is available to send email.');
  }

  // Build the Resend body. `reply_to` is Resend's field name for the reply-to.
  // Only the fields that are set are included, so an empty optional never
  // overwrites a sensible provider default.
  const body: Record<string, unknown> = {
    from: msg.from,
    to: msg.to,
    subject: msg.subject,
  };
  if (msg.html != null) body.html = msg.html;
  if (msg.text != null) body.text = msg.text;
  if (msg.replyTo != null) body.reply_to = msg.replyTo;
  // Extra RFC headers (e.g. List-Unsubscribe / List-Unsubscribe-Post). Resend's
  // `headers` field passes them through onto the outgoing message verbatim.
  if (msg.headers && Object.keys(msg.headers).length) body.headers = msg.headers;
  if (msg.attachments && msg.attachments.length) {
    body.attachments = msg.attachments.map(file => ({
      filename: file.filename,
      content: file.content,
      ...(file.contentType ? { content_type: file.contentType } : {}),
      ...(file.contentId ? { content_id: file.contentId } : {}),
    }));
  }

  let res: Response;
  let text: string;
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Its own clock, so a call that does not listen to the signal ends too. The email may have gone out.
  const tooLong = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { reject(new Error('timeout')); stop.abort(); }, deps.timeoutMs ?? TIMEOUT_MS);
  });
  try {
    const call = (async () => {
      const answer = await doFetch(RESEND_ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
          ...(msg.idempotencyKey ? { 'idempotency-key': msg.idempotencyKey } : {}),
        },
        body: JSON.stringify(body),
        signal: stop.signal,
      });
      return { answer, body: await answer.text() };
    })();
    ({ answer: res, body: text } = await Promise.race([call, tooLong]));
  } catch (err) {
    // The cause is a transport message (e.g. DNS/TLS), not a recipient or key.
    throw new CrmError(502, 'email_provider_unreachable', 'Could not reach the email provider.', {
      cause: err instanceof Error ? err.message : String(err),
    });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const parsed = (safeParse(text) || {}) as ResendErrorResponse;
    // Keep ONLY the machine-readable provider code and HTTP status. The provider
    // `message` can echo the recipient address or field contents, so it is dropped.
    const providerCode = typeof parsed.name === 'string' ? parsed.name : 'http_error';
    // An email with this key went out before, with other words in it. The family has it.
    if (msg.idempotencyKey && providerCode === 'invalid_idempotent_request') return { providerMessageId: 'sent-before' };
    throw new CrmError(502, 'email_provider_error', 'The email provider rejected the send.', {
      providerStatus: res.status,
      providerCode,
    });
  }

  const parsed = (safeParse(text) || {}) as ResendOkResponse;
  const id = typeof parsed.id === 'string' ? parsed.id.trim() : '';
  if (!id) {
    throw new CrmError(502, 'email_provider_bad_response', 'The email provider did not return a message id.');
  }
  return { providerMessageId: id };
}

/**
 * Bind a Resend API key (and optional fetch) into a provider-agnostic
 * `EmailSender`. `sendEmail` calls the result; the key stays captured in the
 * closure and never travels through the message or the choke point.
 */
export function resendSender(deps: ResendDeps): EmailSender {
  return (msg: EmailMessage) => sendViaResend(msg, deps);
}
