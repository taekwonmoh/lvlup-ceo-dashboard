/**
 * Confirmed HTML newsletter send. Opt-outs, dedupe, and sendId stay the same
 * as staff email. The HTML is the sanitized body; text is the alternative.
 */
import { assertStaff, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import type { OutboundDeps, OutboundEnv } from './outbound.ts';
import { marketingBlocked } from './newsletter-audience.ts';
import type { Sql } from './query.ts';
import { newsletterUnsubscribeUrl } from './unsubscribe.ts';
import {
  assertCanDeliver,
  audit,
  channelLive,
  deliverTo,
  depsFor,
  loadTargets,
  planRecipients,
  readMemberIds,
  readSendId,
  readTo,
  SEND_BATCH,
  type RecipientOutcome,
} from './staff-messages.ts';
import { outboundRestricted } from './outbound.ts';

export async function deliverNewsletter(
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
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const now = input.now || new Date();
  const subject = String(input.body.subject ?? '').replace(/\s+/g, ' ').trim();
  if (!subject || subject.length > 200) throw new CrmError(400, 'bad_subject', 'Write a subject under 200 characters.');
  const sendId = readSendId(input.body.sendId);
  const ids = readMemberIds(input.body.memberIds, SEND_BATCH);
  assertCanDeliver(input.env, 'email', now);
  const targets = await loadTargets(input.pool, input.actor, ids, 'email');
  const { ready, held } = await planRecipients(input.pool, 'email', subject, text, targets, readTo(input.body.to), true);
  const deps = depsFor(input.pool, input.env, input.deps);
  await audit(input.pool, input.actor, 'staff_newsletter_send', 'staff_message', sendId);
  const results: RecipientOutcome[] = held.map(row => ({ memberId: row.memberId, status: 'held', reason: row.reason, to: [] }));
  // Checked for everybody before the first one goes out.
  if (ready.some(item => item.addresses.some(address => !newsletterUnsubscribeUrl(input.env, address)))) {
    throw new CrmError(409, 'unsubscribe_required', 'A newsletter cannot be sent without a working unsubscribe link.');
  }
  for (const item of ready) {
    // One address at a time: each gets its own link, and one parent's "no" does not count for the other.
    const each: RecipientOutcome[] = [];
    for (const address of item.addresses) {
      if (await marketingBlocked(input.pool, address)) continue;
      const url = newsletterUnsubscribeUrl(input.env, address)!;
      each.push(await deliverTo(input.env, deps, 'email', sendId, {
        ...item, addresses: [address], unsubscribeUrl: url, text: `${item.text}\n\nUnsubscribe from newsletters: ${url}`,
        html: `${html}<p style="font-size:13px;color:#6b7280"><a href="${url}" style="color:#6b7280">Unsubscribe from newsletters</a></p>`,
      }, now));
    }
    const best = each.find(row => row.status === 'sent') || each.find(row => row.status === 'already_sent') || each[0];
    results.push(best ? { ...best, to: each.flatMap(row => row.to) } : { memberId: item.target.memberId, status: 'held', reason: 'opted_out', to: [] });
  }
  const count = (status: RecipientOutcome['status']) => results.filter(row => row.status === status).length;
  return {
    status: 200,
    body: {
      channel: 'email',
      sendId,
      newsletter: true,
      html,
      text,
      sentCount: count('sent'),
      alreadySentCount: count('already_sent'),
      heldCount: count('held'),
      failedCount: count('failed'),
      results,
      sent: count('sent') > 0,
      deliveryOn: channelLive(input.env, 'email'),
      testMode: outboundRestricted(input.env),
    },
  };
}
