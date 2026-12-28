/**
 * Incoming email from Resend: POST /v1/webhooks/resend-inbound.
 *
 * Off (404) until both settings exist:
 *   RESEND_WEBHOOK_SECRET  signing secret from the Resend webhook page
 *   INBOUND_EMAIL_DOMAIN   a domain whose mail Resend receives, such as a reply
 *                          subdomain. Never the domain the school inboxes use.
 * Each school receives at <school id>@INBOUND_EMAIL_DOMAIN, and emails we send carry
 * that address as a second Reply-To beside the school's own inbox, so a reply
 * reaches both.
 *
 * The webhook carries no message text. After the signature check, the text is
 * fetched from Resend, which needs a full-access API key. A failed fetch answers
 * 502 so Resend tries again.
 *
 * The same address also hears from Resend when an email we sent came back because the mailbox
 * does not exist (event `email.bounced`). Nothing is sent to that address again, and if it was
 * a declined payment notice or a receipt the desk is told. This part needs only the secret.
 *
 * "Spam" pressed on one of our emails (`email.complained`) stops newsletters to that address and
 * nothing else on our side. Resend itself then holds back everything to it, tuition notices too,
 * until the address is taken off its list. The CRM does not do that by itself. So the desk gets a task that says so, and another
 * when a payment notice or a receipt was held that way (`email.suppressed`).
 *
 * An emailed "stop" or "unsubscribe" stops newsletters too. Staff still see the message.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { recordInbound } from './inbound-match.ts';
import { suppress, type Queryable } from './message-suppressions.ts';
import { asksToStop, stopNewsletters } from './newsletter-optouts.ts';
import { HELD_BY_MAIL_SERVICE } from './outbound-log.ts';
import { signupInWords } from './event-signup-email.ts';
import { addPaymentTask } from './payment-tasks.ts';
import { recordNewsletterProviderEvent } from './newsletter-studio.ts';
import { newsletterStudioOn } from './newsletter-flag.ts';

/** Keep bounce handling up if the Worker is deployed before migration 250. */
async function noteNewsletterEvent(pool: Queryable, type: string, data: Record<string, unknown>): Promise<void> {
  try {
    await recordNewsletterProviderEvent(pool, type, data);
  } catch {
    // The studio tables are absent until migration 250. The bounce itself is already stored.
  }
}
import { inboundEmailDomain, schoolForInboundEmail } from './school-senders.ts';

export type EmailInboundEnv = { RESEND_WEBHOOK_SECRET?: string; RESEND_API_KEY?: string; INBOUND_EMAIL_DOMAIN?: string };
export type SvixHeaders = { id?: string; timestamp?: string; signature?: string };
const TOLERANCE_SECONDS = 300;

export function isEmailInboundPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts.length === 3 && parts[0] === 'v1' && parts[1] === 'webhooks' && parts[2] === 'resend-inbound';
}

export function verifySvix(rawBody: string, headers: SvixHeaders, secret: string, now = Date.now()): boolean {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature || !secret) return false;
  if (!(Math.abs(now / 1000 - Number(timestamp)) <= TOLERANCE_SECONDS)) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`, 'utf8').digest();
  return signature.split(' ').some(entry => {
    const [version, value] = entry.split(',');
    const given = Buffer.from(value || '', 'base64');
    return version === 'v1' && given.length === expected.length && timingSafeEqual(given, expected);
  });
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#0?39;|&apos;/gi, "'").replace(/&amp;/gi, '&');
}

/** What the person wrote, without the earlier emails quoted below it. */
export function newText(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const cut = lines.findIndex((line, i) =>
    /^\s*On\b.{5,}\bwrote:\s*$/.test(line)
    || (/^\s*On\b.{5,}$/.test(line) && /\bwrote:\s*$/.test(lines[i + 1] || ''))
    || /^\s*-{2,}\s*Original Message\s*-{2,}/i.test(line)
    || (/^\s*From:\s/.test(line) && /^\s*(Sent|Date):\s/.test(lines[i + 1] || '')));
  const tidy = (rows: string[]) => rows.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return tidy((cut < 0 ? lines : lines.slice(0, cut)).filter(line => !/^\s*>/.test(line))) || tidy(lines);
}

const bareAddress = (value: unknown) => {
  const text = String(value ?? '').trim();
  return (text.match(/<([^<>]+)>\s*$/)?.[1] || text).trim().toLowerCase();
};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

// Resend also has a way to do this from here (DELETE https://api.resend.com/suppressions/{email}). It is not used:
// taking off an address after a "spam" press is the owner's choice. See docs/crm/NEWSLETTER-STUDIO.md.
const TAKE_OFF = 'To turn it back on, an owner signs in to Resend, opens Suppressions, finds the address, and removes it.';

/** Resend held the email itself, because the address is on its own list. */
const ON_THEIR_LIST = new Set(['suppressed', 'onaccountsuppressionlist']);

/**
 * Only a permanent bounce. A full mailbox or a slow server can work again tomorrow.
 *
 * An address on Resend's own list is never marked dead here. A "spam" press puts a working address there too, and the
 * CRM cannot tell which it was. The desk is told. When the mailbox really is gone, the first email after somebody takes
 * the address off that list comes back as a real bounce, and then it is marked.
 */
async function recordBounce(db: Queryable, data: Record<string, unknown>): Promise<void> {
  const bounce = (data.bounce || {}) as Record<string, unknown>;
  if (String(bounce.type || '').toLowerCase() !== 'permanent') return;
  const held = ON_THEIR_LIST.has(String(bounce.subType || '').toLowerCase());
  if (!held) for (const address of list(data.to)) await suppress(db, 'email', bareAddress(address), 'bounced');
  await tellDesk(db, data, held);
}

/** "Spam" pressed. Newsletters stop. The rest is Resend's own list, which the CRM leaves alone. */
async function recordComplaint(db: Queryable, data: Record<string, unknown>): Promise<void> {
  const id = String(data.email_id || '');
  for (const address of list(data.to)) await stopNewsletters(db, bareAddress(address), 'spam');
  const sent = id ? (await db.query(
    `select location_id, member_id::text as member_id, idempotency_key from outbound_message_log where provider_message_id = $1 and location_id is not null
     union all select location_id, null, null from transactional_messages where provider_message_id = $1 and location_id is not null limit 1`,
    [id],
  )).rows[0] : null;
  if (!sent) return;
  if (String(sent.idempotency_key).startsWith('lesson:')) {
    await addPaymentTask(db, {
      key: `mail-blocked:${id}`,
      locationId: String(sent.location_id),
      memberId: null,
      title: 'An instructor pressed Spam on a lesson message',
      body: `${await lessonInstructorName(db, String(sent.idempotency_key))} (${list(data.to).map(bareAddress).join(', ')}) pressed Spam. Our mail service, Resend, now holds back every email to this address, so messages about private lessons no longer reach them by email. Tell them about their lessons another way, or tick Text for them on the page Private lessons. ${TAKE_OFF}`,
    });
    return;
  }
  await addPaymentTask(db, {
    key: `mail-blocked:${id}`,
    locationId: String(sent.location_id),
    memberId: sent.member_id == null ? null : String(sent.member_id),
    title: 'A family pressed Spam on one of our emails',
    body: `${list(data.to).map(bareAddress).join(', ')} gets no more newsletters. Our mail service, Resend, now holds back every email to this address, also tuition notices. ${TAKE_OFF}`,
  });
}

/** Who a lesson message was for. Its key in the log is "lesson:" and its own number. */
async function lessonInstructorName(db: Queryable, key: string): Promise<string> {
  try {
    const row = (await db.query(
      `select i.display_name as name from lesson_alert_outbox o join private_lesson_instructors i on i.id = o.instructor_id where o.id::text = $1`, [key.split(':')[1]])).rows[0];
    return String(row?.name || 'An instructor');
  } catch {
    return 'An instructor'; // The lesson tables were taken off again.
  }
}

/** An email did not arrive. The desk hears of a payment notice or a receipt. `held` means Resend kept it, and the address itself is fine. */
async function tellDesk(db: Queryable, data: Record<string, unknown>, held: boolean): Promise<void> {
  const id = String(data.email_id || '');
  if (!id) return;
  // The conversation and the history then say "Not delivered" in place of "Sent".
  if (held) await db.query(`update outbound_message_log set reason = $2 where provider_message_id = $1 and channel = 'email' and status = 'sent' and reason is null`, [id, HELD_BY_MAIL_SERVICE]);
  const notice = (await db.query(
    `select t.kind, t.invoice_number, t.location_id, t.idempotency_key, a.member_id::text as member_id
       from transactional_messages t left join member_activity a on a.idempotency_key = t.idempotency_key
      where t.provider_message_id = $1 and t.kind in ('payment_failed', 'receipt') and t.location_id is not null limit 1`,
    [id],
  )).rows[0];
  if (!notice) return;
  const memberId = notice.member_id == null ? null : String(notice.member_id);
  if (String(notice.idempotency_key).startsWith('event-signup:')) {
    await addPaymentTask(db, {
      key: `signup-email:${String(notice.idempotency_key).split(':')[1]}`, locationId: String(notice.location_id), memberId, title: 'A sign-up email came back',
      body: `${await signupInWords(db, String(notice.idempotency_key))}${held ? `Our mail service held it back. Please tell the family the day, the time, and the place. ${TAKE_OFF}` : 'The address it went to does not work. Please tell the family the day, the time, and the place, and save an email that works.'}`,
    });
    return;
  }
  await addPaymentTask(db, {
    key: `${notice.kind === 'receipt' ? 'receipt-came-back' : 'family-not-told'}:${notice.invoice_number}`,
    locationId: String(notice.location_id),
    memberId,
    invoiceNumber: String(notice.invoice_number || ''),
    ...(notice.kind === 'receipt' ? {
      title: 'A receipt came back',
      body: held ? `Our mail service held it back. ${TAKE_OFF} Then find the payment in Billing, Transactions and press Email receipt.`
        : 'The address it went to does not work. Save an email that works, then find the payment in Billing, Transactions and press Email receipt.',
    } : {
      title: 'A family was not told their tuition payment failed',
      body: held ? `Our mail service held back the email about it. Please call them. ${TAKE_OFF}`
        : 'The email about it came back, because the address does not work. Please call them, and save an email that works.',
    }),
  });
}

export async function handleEmailInbound(input: {
  rawBody: string;
  headers: SvixHeaders;
  env: EmailInboundEnv;
  pool: Queryable;
  fetch?: typeof fetch;
  now?: number;
}): Promise<{ status: number; body: unknown }> {
  const { env } = input;
  const off = { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
  if (!env.RESEND_WEBHOOK_SECRET) return off;
  if (!verifySvix(input.rawBody, input.headers, env.RESEND_WEBHOOK_SECRET, input.now)) {
    return { status: 401, body: { error: { code: 'bad_signature', message: 'Invalid webhook signature.' } } };
  }
  let event: { type?: string; data?: Record<string, unknown> } | null = null;
  try { event = JSON.parse(input.rawBody); } catch { /* handled as an ignored event below */ }
  const data = event?.data || {};
  if (event?.type === 'email.bounced') {
    await recordBounce(input.pool, data);
    await noteNewsletterEvent(input.pool, 'email.bounced', data);
    return { status: 200, body: { received: true } };
  }
  // These two count whatever the newsletter switch says: the "no" has to be known on the day it goes on.
  if (event?.type === 'email.complained' || event?.type === 'email.suppressed') {
    if (event.type === 'email.complained') await recordComplaint(input.pool, data);
    else await tellDesk(input.pool, data, true);
    await noteNewsletterEvent(input.pool, event.type, data);
    return { status: 200, body: { received: true } };
  }
  // Opens and clicks belong to the newsletter studio. While its switch is off they do nothing.
  const studioEvent = event?.type === 'email.opened' || event?.type === 'email.clicked';
  if (studioEvent && await newsletterStudioOn(input.pool as Parameters<typeof newsletterStudioOn>[0])) {
    await noteNewsletterEvent(input.pool, String(event?.type), data);
    return { status: 200, body: { received: true } };
  }
  if (!inboundEmailDomain(env)) return off;
  const id = String(data.email_id || '');
  const school = [...list(data.received_for), ...list(data.to), ...list(data.cc), ...list(data.bcc)]
    .map(address => schoolForInboundEmail(env, bareAddress(address))).find(Boolean) || null;
  const ignored = { status: 200, body: { received: false } };
  // Mail for any other address on the domain is not ours to file.
  if (event?.type !== 'email.received' || !/^[A-Za-z0-9-]{1,80}$/.test(id) || !school) return ignored;

  const retry = { status: 502, body: { error: { code: 'email_fetch_failed', message: 'The email could not be read yet.' } } };
  let email: Record<string, unknown>;
  try {
    const res = await (input.fetch || fetch)(`https://api.resend.com/emails/receiving/${id}`, {
      headers: { authorization: `Bearer ${(env.RESEND_API_KEY || '').trim()}` },
    });
    if (!res.ok) return retry;
    email = await res.json() as Record<string, unknown>;
  } catch { return retry; }

  const from = bareAddress(email.from || data.from);
  if (!from.includes('@')) return ignored;
  const text = newText(String(email.text || '').trim() || htmlToText(String(email.html || '')));
  const files = list(email.attachments).length;
  const note = files ? `[${files} attachment${files === 1 ? '' : 's'}. Open the email in the school inbox to see ${files === 1 ? 'it' : 'them'}.]` : '';
  const subject = String(email.subject || data.subject || '').trim();
  await recordInbound(input.pool, {
    channel: 'email',
    from,
    subject: subject || null,
    // Room for the note, so a long email does not push it out.
    body: [text.slice(0, 3900), note].filter(Boolean).join('\n\n'),
    // The Message-ID stays the same when one email arrives twice, by reply and by forward.
    providerMessageId: String(email.message_id || data.message_id || id).slice(0, 400),
    schools: [school],
  });
  // Filed first, so a problem here loses nothing: Resend asks again, and the message is not stored twice.
  if (asksToStop(subject, text)) await stopNewsletters(input.pool, from, 'reply');
  return { status: 200, body: { received: true } };
}
