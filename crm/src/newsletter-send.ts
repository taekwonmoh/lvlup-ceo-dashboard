/**
 * Confirmed HTML newsletter send. Opt-outs, dedupe, and sendId stay the same
 * as staff email. The HTML is the sanitized body; text is the alternative.
 */
import { assertStaff, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import type { OutboundDeps, OutboundEnv } from './outbound.ts';
import type { Sql } from './query.ts';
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
    env: OutboundEnv;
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
  for (const item of ready) results.push(await deliverTo(input.env, deps, 'email', sendId, { ...item, html }, now));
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
