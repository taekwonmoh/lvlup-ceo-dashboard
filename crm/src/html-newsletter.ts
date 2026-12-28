/**
 * HTML newsletters. Preview first. Sending uses the same opt-out and
 * dedupe path as staff email. The switch is crm_feature_flags.html_newsletter.
 *
 * POST /v1/messages/newsletter
 *   { subject, html, text, memberIds, sendId, confirm? }
 */
import type { Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { htmlToText } from './email-inbound.ts';
import { featureOn } from './feature-flags.ts';
import { sanitizeNewsletterHtml } from './html-sanitize.ts';
import type { OutboundDeps, OutboundEnv } from './outbound.ts';
import type { Sql } from './query.ts';
import { handleStaffMessages } from './staff-messages.ts';

export const NEWSLETTER_HTML_MAX = 120_000;
export const NEWSLETTER_TEXT_MAX = 20_000;

export function isNewsletterPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'messages' && parts[2] === 'newsletter' && parts.length === 3;
}

export async function handleNewsletter(input: {
  actor: Actor | null;
  body: Record<string, unknown>;
  env: OutboundEnv & { CRM_TOKEN_SECRET?: string; AUTHORIZENET_MODE?: string };
  pool: Sql;
  deps?: OutboundDeps;
  now?: Date;
}): Promise<{ status: number; body: unknown }> {
  if (!(await featureOn(input.pool, 'html_newsletter'))) {
    throw new CrmError(409, 'html_newsletter_off', 'HTML newsletters are off.');
  }
  const htmlRaw = String(input.body.html ?? '');
  const textRaw = String(input.body.text ?? '').trim();
  if (htmlRaw.length > NEWSLETTER_HTML_MAX) throw new CrmError(400, 'bad_message', 'Keep the newsletter HTML under 120000 characters.');
  let html: string;
  try { html = sanitizeNewsletterHtml(htmlRaw); }
  catch { throw new CrmError(400, 'bad_message', 'Write the newsletter HTML first.'); }
  if (!html.trim()) throw new CrmError(400, 'bad_message', 'Write the newsletter HTML first.');
  const text = (textRaw || htmlToText(html)).trim();
  if (!text) throw new CrmError(400, 'bad_message', 'Add a plain-text alternative.');
  if (text.length > NEWSLETTER_TEXT_MAX) throw new CrmError(400, 'bad_message', 'Keep the plain-text alternative under 20000 characters.');
  const preview = await handleStaffMessages({
    method: 'POST',
    parts: ['v1', 'messages', 'send'],
    actor: input.actor,
    body: {
      channel: 'email',
      subject: input.body.subject,
      body: (text.slice(0, 4000) || 'Newsletter'),
      memberIds: input.body.memberIds,
      sendId: input.body.sendId,
      to: input.body.to,
      confirm: false,
    },
    env: input.env,
    pool: input.pool,
    deps: input.deps,
    now: input.now,
    newsletter: true,
  });
  if (input.body.confirm !== true) {
    return {
      status: 200,
      body: {
        ...(preview.body as object),
        html,
        text,
        newsletter: true,
        sent: false,
      },
    };
  }
  // Confirmed send still goes through the staff path for opt-out and dedupe.
  // The HTML is attached by sending one recipient batch at a time below.
  return sendNewsletter(input, html, text);
}

async function sendNewsletter(
  input: {
    actor: Actor | null;
    body: Record<string, unknown>;
    env: OutboundEnv & { CRM_TOKEN_SECRET?: string; AUTHORIZENET_MODE?: string };
    pool: Sql;
    deps?: OutboundDeps;
    now?: Date;
  },
  html: string,
  text: string,
): Promise<{ status: number; body: unknown }> {
  const { deliverNewsletter } = await import('./newsletter-send.ts');
  return deliverNewsletter(input, html, text);
}
