/**
 * Staff-written email and SMS from the CRM.
 *
 * POST /v1/messages/send
 *   { channel, subject?, body, memberIds, sendId, to?, confirm? }
 *   Without confirm:true this is a preview. It reports who would and would not
 *   get the message, with every phone or email it would use, and contacts no
 *   provider.
 * POST /v1/messages/threads/:id/reply
 *   { channel, body, sendId } delivers a reply to the thread's family, then
 *   stores it on the thread.
 *
 * Contacts are looked up here, from the paying parent and the family's extra
 * contacts. Staff see each destination before and after a send. `to` narrows a
 * send to the destinations staff ticked. An address that is not on file for one
 * of these members is ignored, so the browser cannot send anywhere new. A member
 * outside the actor's schools is 404.
 * An id can also be a lead's: a child from a free class has a parent with a phone
 * and no student record yet. Only a login that works with leads can write to one.
 * While the `message_leads` switch is on, the log row keeps the lead (`lead_id`), so a lead's
 * messages can be listed. A text to several people then leaves out a lead who did not agree to texts.
 * Each address gets one message per sendId, so a retry or a double click does
 * not send twice. Every send goes through deliverOutbound, which keeps the
 * delivery flags, the test-mode allowlist, opt-outs, and the outbound log.
 *
 * Texts are refused during quiet hours instead of queued: nothing in the Worker
 * releases a deferred text on a schedule yet, so a queued one would never arrive.
 *
 * The destination is kept on the outbound log row, so History can show it.
 *
 * `typed` in place of `memberIds` is one phone number or email address that staff typed
 * (typed-recipient.ts). It has its own switch, and only a school lead or an owner may use it.
 */
import { assertStaff, canSeeLocation, platformRoleOf, type Actor } from './auth.ts';
import { toE164 } from './automation-run.ts';
import { isValidEmail, type SendProblem } from './email-send.ts';
import { featureOn } from './feature-flags.ts';
import { emailWithPictures, picturesFor, type EmailPictures } from './email-pictures.ts';
import { CrmError } from './errors.ts';
import { renderStaffMessage, type MergePerson } from './message-merge.ts';
import { isSuppressed, normalizeSuppressionAddress } from './message-suppressions.ts';
import { noticeDeps } from './member-notices.ts';
import { newsletterNos } from './message-choices.ts';
import {
  deliverOutbound,
  emailChannelEnabled,
  inQuietHours,
  outboundIdempotencyKey,
  outboundRestricted,
  quietWindow,
  recipientKey,
  smsChannelEnabled,
  type OutboundDeps,
  type OutboundEnv,
  type OutboundRequest,
} from './outbound.ts';
import { dbOutboundLog } from './outbound-log.ts';
import { newslettersBlocked } from './newsletter-optouts.ts';
import { isUuid, type Sql } from './query.ts';
import { canEnroll } from './scope.ts';
import { TYPED_ID, typedMatchLine, typedRecipient, type TypedRecipient } from './typed-recipient.ts';

/** Most students one preview accepts. */
export const PREVIEW_MAX = 2000;
/** Most students one confirmed call sends to. The desk sends larger lists in batches. */
export const SEND_BATCH = 20;
export const SMS_MAX = 480;
export const EMAIL_MAX = 4000;
/** Log key prefix, so message history can find these rows and no others. */
export const STAFF_MESSAGE_KEY = 'staff-message';

const PHONE_TEXT = /\b(?:tel|sms):|(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/i;

export type Channel = 'email' | 'sms';
/** One phone or email on file. `on` is whether staff messages use it by default. */
export type Destination = { address: string; name: string; relation: string; on: boolean };
/**
 * `lead` is a family from a free class: their id is a lead's, and the log cannot keep it as a student's.
 * `leadId` is set while the `message_leads` switch is on, and then the log keeps it as a lead's.
 * `noTextConsent` is a lead who did not tick the box for texts.
 */
export type Target = {
  memberId: string; lead?: boolean; leadId?: string; noTextConsent?: boolean; locationId: string; person: MergePerson; options: Destination[];
  /** A number or address staff typed (typed-recipient.ts). `memberId` is then not a student's id. */
  typed?: TypedRecipient;
};
type HeldReason = 'no_contact' | 'opted_out' | 'missing_name' | 'same_contact' | 'no_text_consent';
type Held = { memberId: string; name: string; reason: HeldReason };

export type RecipientOutcome = {
  memberId: string;
  status: 'sent' | 'already_sent' | 'held' | 'failed';
  reason: string | null;
  /** Addresses that accepted the message, now or on an earlier try. */
  to: string[];
  /** Whether it surely did not go out: busy or refused. Unclear when nobody can tell. */
  problem?: SendProblem;
};

export function isStaffMessagePath(method: string, parts: string[]): boolean {
  if (method !== 'POST' || parts[0] !== 'v1' || parts[1] !== 'messages') return false;
  if (parts.length === 3 && parts[2] === 'send') return true;
  return parts.length === 5 && parts[2] === 'threads' && parts[4] === 'reply';
}

export function readChannel(value: unknown): Channel {
  if (value !== 'email' && value !== 'sms') throw new CrmError(400, 'bad_channel', 'Channel must be email or sms.');
  return value;
}

export function readBody(value: unknown, channel: Channel): string {
  const text = String(value ?? '').trim();
  const max = channel === 'sms' ? SMS_MAX : EMAIL_MAX;
  if (!text) throw new CrmError(400, 'bad_message', 'Write a message first.');
  if (text.length > max) throw new CrmError(400, 'bad_message', `Keep the message under ${max} characters.`);
  if (PHONE_TEXT.test(text)) throw new CrmError(400, 'phone_not_accepted', 'Messages cannot include phone numbers.');
  return text;
}

export function readSubject(value: unknown, channel: Channel): string {
  if (channel === 'sms') return '';
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text || text.length > 200) throw new CrmError(400, 'bad_subject', 'Write a subject under 200 characters.');
  return text;
}

export function readSendId(value: unknown): string {
  const id = String(value ?? '').trim().toLowerCase();
  if (!isUuid(id)) throw new CrmError(400, 'bad_send_id', 'sendId must be a uuid.');
  return id;
}

export function readMemberIds(value: unknown, max: number): string[] {
  const ids = [...new Set((Array.isArray(value) ? value : []).map(id => String(id ?? '').trim().toLowerCase()))];
  if (!ids.length) throw new CrmError(400, 'empty_audience', 'Add at least one recipient first.');
  if (ids.length > max) throw new CrmError(400, 'too_many_recipients', `Send to ${max} students or fewer at a time.`);
  if (ids.some(id => !isUuid(id))) throw new CrmError(400, 'bad_member', 'Every recipient must be a member id.');
  return ids;
}

/** Destinations staff ticked, or null to use each family's defaults. */
export function readTo(value: unknown): Set<string> | null {
  if (value == null) return null;
  if (!Array.isArray(value) || value.length > PREVIEW_MAX * 2) throw new CrmError(400, 'bad_to', 'Send the destinations as a list.');
  return new Set(value.map(address => String(address ?? '').trim().toLowerCase()));
}

export function channelLive(env: OutboundEnv, channel: Channel): boolean {
  return channel === 'email' ? emailChannelEnabled(env) : smsChannelEnabled(env);
}

export function quietNow(env: OutboundEnv, channel: Channel, now: Date): boolean {
  return channel === 'sms' && inQuietHours(now, env);
}

function clock(minutes: number): string {
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  return `${hour % 12 || 12}${minute ? ':' + String(minute).padStart(2, '0') : ''} ${hour < 12 ? 'AM' : 'PM'}`;
}

/** The refusal of a text during quiet hours. `details` is only for the one reply an owner may send anyway (conversations.ts). */
export function quietRefusal(env: OutboundEnv, details?: Record<string, unknown>): CrmError {
  const window = quietWindow(env);
  return new CrmError(409, 'quiet_hours', `Texts do not go out from ${clock(window.start)} to ${clock(window.end)}. Nothing was sent.`, details);
}

export function assertCanDeliver(env: OutboundEnv, channel: Channel, now: Date): void {
  if (!channelLive(env, channel)) {
    throw new CrmError(409, 'delivery_off', `${channel === 'sms' ? 'Text' : 'Email'} delivery is off. Nothing was sent.`);
  }
  if (quietNow(env, channel, now)) throw quietRefusal(env);
}

export const CONTACT_COLUMNS = `
  m.id, m.location_id, m.first_name, m.last_name, m.preferred_name, m.email as member_email,
  f.display_name as family_display,
  g.first_name as payer_first, g.last_name as payer_last, g.relationship as payer_relationship,
  g.email as payer_email, g.secondary_email as payer_secondary, g.email_2 as payer_email_2,
  g.phone as payer_phone, g.phone_2 as payer_phone_2, g.id::text as payer_id, x.contacts, y.others`;

export const CONTACT_JOINS = `
  left join families f on f.id = m.family_id
  left join lateral (
    select gu.id, gu.first_name, gu.last_name, gu.relationship, gu.email, gu.secondary_email, gu.email_2, gu.phone, gu.phone_2
      from guardian_families gf
      join guardians gu on gu.id = gf.guardian_id
     where gf.family_id = m.family_id
     order by case gf.role when 'payer' then 0 else 1 end, gu.created_at
     limit 1
  ) g on true
  left join lateral (
    select json_agg(json_build_object(
             'first', c.first_name, 'last', c.last_name, 'relationship', c.relationship,
             'phone', c.phone, 'email', c.email, 'texts', c.gets_texts, 'emails', c.gets_emails
           ) order by c.sort_order, c.created_at, c.id) as contacts
      from member_contacts c
     where c.family_id = m.family_id and (c.member_id is null or c.member_id = m.id)
  ) x on true
  left join lateral (
    select json_agg(distinct jsonb_build_object('id', gu.id::text, 'first', gu.first_name, 'last', gu.last_name, 'relationship', gu.relationship, 'phone', gu.phone, 'email', gu.email)) as others
      from payment_splits s join payment_split_payers p on p.split_id = s.id
      join guardian_families gf on gf.family_id = s.family_id and gf.guardian_id = p.guardian_id
      join guardians gu on gu.id = p.guardian_id
     where s.family_id = m.family_id and (s.ends_on is null or s.after_end is null) and gu.id is distinct from g.id
  ) y on true`;

/** A lead read like a student whose parent has one phone and one email. */
export const LEAD_CONTACTS = `
  select l.id, l.location_id, null as preferred_name, null as family_display, null as member_email,
         coalesce(nullif(btrim(l.first_name), ''), split_part(btrim(coalesce(l.child_name, '')), ' ', 1)) as first_name,
         coalesce(nullif(btrim(l.last_name), ''), nullif(btrim(l.guardian_last_name), '')) as last_name,
         coalesce(nullif(btrim(l.guardian_first_name), ''), l.guardian_name) as payer_first,
         case when nullif(btrim(l.guardian_first_name), '') is not null then l.guardian_last_name end as payer_last,
         'Parent' as payer_relationship, l.email as payer_email, l.secondary_email as payer_secondary, l.phone as payer_phone,
         l.text_consent_at is not null as agreed_to_texts
    from leads l where l.id = any($1::uuid[])`;

export function toTarget(row: Record<string, unknown>, channel: Channel): Target {
  const str = (value: unknown) => String(value ?? '').trim();
  const options: Destination[] = [];
  const add = (raw: unknown, name: string, relation: string, on: boolean) => {
    const address = channel === 'sms' ? toE164(str(raw)) : (isValidEmail(raw) ? str(raw) : null);
    if (!address) return;
    const seen = options.find(option => option.address.toLowerCase() === address.toLowerCase());
    if (seen) { seen.on = seen.on || on; return; }
    options.push({ address, name, relation, on });
  };
  const payer = [str(row.payer_first), str(row.payer_last)].filter(Boolean).join(' ') || 'Paying parent';
  const payerRelation = str(row.payer_relationship) || 'Paying parent';
  if (channel === 'sms') {
    add(row.payer_phone, payer, payerRelation, true);
    add(row.payer_phone_2, payer, 'Second number', false);
  } else {
    add(row.payer_email, payer, payerRelation, true);
    add(row.payer_secondary, payer, 'Second email', true);
    add(row.payer_email_2, payer, 'Second email', false);
  }
  // Two payers: a school message goes to both.
  for (const other of (Array.isArray(row.others) ? row.others : []) as Record<string, unknown>[]) {
    add(channel === 'sms' ? other.phone : other.email, [str(other.first), str(other.last)].filter(Boolean).join(' ') || 'Parent', str(other.relationship) || 'Second payer', true);
  }
  for (const contact of (Array.isArray(row.contacts) ? row.contacts : []) as Record<string, unknown>[]) {
    add(
      channel === 'sms' ? contact.phone : contact.email,
      [str(contact.first), str(contact.last)].filter(Boolean).join(' '),
      str(contact.relationship) || 'Contact',
      (channel === 'sms' ? contact.texts : contact.emails) === true,
    );
  }
  if (channel === 'email') add(row.member_email, 'Student email', 'Student', !options.some(option => option.on));
  return {
    memberId: str(row.id),
    locationId: str(row.location_id),
    person: {
      id: str(row.id),
      first: str(row.first_name),
      preferred: str(row.preferred_name),
      last: str(row.last_name),
      familyLast: str(row.payer_last) || str(row.family_display),
      name: [str(row.preferred_name) || str(row.first_name), str(row.last_name)].filter(Boolean).join(' ') || 'Student',
    },
    options,
  };
}

export async function loadTargets(pool: Sql, actor: Actor, ids: string[], channel: Channel): Promise<Target[]> {
  const rows = (await pool.query(
    `select ${CONTACT_COLUMNS} from members m ${CONTACT_JOINS} where m.id = any($1::uuid[])`,
    [ids],
  )).rows as Record<string, unknown>[];
  const byId = new Map(rows.map(row => [String(row.id), row]));
  const others = ids.filter(id => !byId.has(id));
  const leads = new Map(others.length && canEnroll(platformRoleOf(actor))
    ? ((await pool.query(LEAD_CONTACTS, [others])).rows as Record<string, unknown>[]).map(row => [String(row.id), row]) : []);
  const keepLead = leads.size > 0 && await featureOn(pool, 'message_leads');
  return ids.map(id => {
    const lead = leads.get(id);
    if (lead && canSeeLocation(actor, String(lead.location_id))) {
      return { ...toTarget(lead, channel), lead: true, ...(keepLead ? { leadId: id, noTextConsent: channel === 'sms' && lead.agreed_to_texts !== true } : {}) };
    }
    const row = byId.get(id);
    if (!row || !canSeeLocation(actor, String(row.location_id))) throw new CrmError(404, 'not_found', 'Not found.');
    return toTarget(row, channel);
  });
}

export async function suppressedSet(pool: Sql, channel: Channel, targets: Pick<Target, 'options'>[]): Promise<Set<string>> {
  const wanted = [...new Set(targets.flatMap(target => target.options.map(option => option.address))
    .map(address => normalizeSuppressionAddress(channel, address))
    .filter((address): address is string => Boolean(address)))];
  if (!wanted.length) return new Set();
  const rows = (await pool.query(
    `select address from message_suppressions where channel = $1 and address = any($2::text[])`,
    [channel, wanted],
  )).rows as { address: string }[];
  return new Set(rows.map(row => String(row.address)));
}

export type Sendable = {
  target: Target; addresses: string[]; subject: string; text: string; html?: string;
  /** Set by emailWithPictures, for an email with pictures in it. */
  attachments?: NonNullable<OutboundRequest['renderedOverride']>['attachments']; pictured?: string;
  /** Set by a newsletter. */
  unsubscribeUrl?: string;
  /** The login that wrote it. Kept on the log row, so a thread can say who sent it. */
  by?: string;
};

/**
 * Split recipients into who can receive this message and who is held, with the reason. `group` is an email
 * to more than one family, or a newsletter. An address that turned newsletters off is left out of those,
 * and still gets an email written to that one family.
 */
export async function planRecipients(
  pool: Sql,
  channel: Channel,
  subject: string,
  body: string,
  targets: Target[],
  to: Set<string> | null = null,
  newsletter = false,
  group = false,
): Promise<{ ready: Sendable[]; held: Held[]; blocked: Set<string> }> {
  // A newsletter also leaves out who said no to newsletters. The review counts the same people as the send.
  const blocked = newsletter ? await newslettersBlocked(pool, targets.flatMap(target => target.options.map(option => option.address))) : await suppressedSet(pool, channel, targets);
  if (group && !newsletter && channel === 'email') {
    for (const email of await newsletterNos(pool, targets.flatMap(target => target.options.map(option => option.address)))) blocked.add(email);
  }
  const seen = new Set<string>();
  const ready: Sendable[] = [];
  const held: Held[] = [];
  for (const target of targets) {
    const hold = (reason: HeldReason) => held.push({ memberId: target.memberId, name: target.typed ? target.typed.raw : String(target.person.name), reason });
    const chosen = target.options
      .filter(option => to ? to.has(option.address.toLowerCase()) : option.on)
      .map(option => option.address);
    if (!chosen.length) { hold('no_contact'); continue; }
    // One text to one lead is a person answering a person. A text to a list needs the box they ticked.
    if (group && target.noTextConsent) { hold('no_text_consent'); continue; }
    const allowed = chosen.filter(address => !blocked.has(normalizeSuppressionAddress(channel, address) || ''));
    if (!allowed.length) { hold('opted_out'); continue; }
    const renderedBody = renderStaffMessage(body, target.person);
    const renderedSubject = renderStaffMessage(subject, target.person);
    if (!renderedBody.ok || !renderedSubject.ok) { hold('missing_name'); continue; }
    const fresh = allowed.filter(address => !seen.has(address.toLowerCase()));
    if (!fresh.length) { hold('same_contact'); continue; }
    fresh.forEach(address => seen.add(address.toLowerCase()));
    ready.push({ target, addresses: fresh, subject: renderedSubject.text, text: renderedBody.text });
  }
  return { ready, held, blocked };
}

/** Deliver to every address for one recipient. Sent when at least one address accepted it. */
export async function deliverTo(
  env: OutboundEnv,
  deps: OutboundDeps,
  channel: Channel,
  sendId: string,
  item: Sendable,
  now: Date,
): Promise<RecipientOutcome> {
  let already = false;
  let sent = false;
  const to: string[] = [];
  let reason: string | null = null;
  let problem: SendProblem | undefined;
  for (const address of item.addresses) {
    const result = await deliverOutbound(env, {
      kind: 'broadcast',
      channel,
      locationId: item.target.locationId,
      to: address,
      idempotencyKey: outboundIdempotencyKey(STAFF_MESSAGE_KEY, recipientKey(address), sendId),
      memberId: item.target.typed ? item.target.typed.match?.memberId ?? null : item.target.lead ? null : item.target.memberId,
      ...(item.target.leadId ? { leadId: item.target.leadId } : {}),
      // Exactly what was typed, and the login that sent it.
      ...(item.target.typed ? { recordNote: { typed: item.target.typed.raw, by: item.target.typed.by } } : item.by ? { recordNote: { by: item.by } } : {}),
      fields: {},
      renderedOverride: {
        subject: item.subject, text: item.text, textBody: item.text, ...(item.html ? { html: item.html } : {}),
        ...(item.pictured ? { attachments: item.attachments, pictured: item.pictured } : {}),
      },
      recordText: true,
      // A big email can take longer than we wait for an answer. Asking again then sends no second one.
      ...(item.pictured ? { sendOnce: true } : {}),
      ...(item.unsubscribeUrl ? { marketing: true, marketingOptIn: true, unsubscribeUrl: item.unsubscribeUrl } : {}),
      now,
    }, deps);
    if (result.sent) { sent = true; to.push(address); }
    else if (result.status === 'duplicate' && result.reason === 'sent') { already = true; to.push(address); }
    else { reason = result.reason || result.status; problem = result.problem; }
  }
  const memberId = item.target.memberId;
  if (sent) return { memberId, status: 'sent', reason: null, to };
  if (already) return { memberId, status: 'already_sent', reason: null, to };
  return { memberId, status: 'failed', reason, to, ...(problem ? { problem } : {}) };
}

/** The typed number or address as the one recipient of a send. The log keeps the student or lead it belongs to. */
function typedTarget(typed: TypedRecipient): Target {
  return {
    memberId: TYPED_ID,
    locationId: typed.locationId,
    person: typed.person,
    options: [{ address: typed.address, name: 'Typed by you', relation: '', on: true }],
    ...(typed.match?.leadId ? { lead: true, leadId: typed.match.leadId } : {}),
    typed,
  };
}

export function depsFor(pool: Sql, env: OutboundEnv, override?: OutboundDeps): OutboundDeps {
  return {
    ...(override || noticeDeps(env)),
    log: dbOutboundLog(pool),
    checkSuppressed: (channel, address) => isSuppressed(pool, channel, address),
  };
}

export async function audit(pool: Sql, actor: Actor, action: string, entityType: string, entityId: string): Promise<void> {
  await pool.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id) values ($1, $2, $3, $4)`,
    [actor.email, action, entityType, entityId],
  );
}

type Input = {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  env: OutboundEnv;
  pool: Sql;
  /** Tests pass fake senders. Production builds them from the Worker secrets. */
  deps?: OutboundDeps;
  now?: Date;
  /** The review of an HTML newsletter. It is sent by newsletter-send.ts. */
  newsletter?: boolean;
};

export async function handleStaffMessages(input: Input): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const env = input.env || {};
  const now = input.now || new Date();
  const channel = readChannel(input.body.channel);
  const body = readBody(input.body.body, channel);
  const sendId = readSendId(input.body.sendId);
  const pictures = await picturesFor(input.pool, input.actor.email, channel, body);
  if (input.parts[2] === 'threads') return replyToThread(input, input.actor, env, now, channel, body, sendId, pictures);

  const subject = readSubject(input.body.subject, channel);
  const confirmed = input.body.confirm === true;
  // One number or address that staff typed, by itself. It has its own switch and its own rule for who may.
  const typed = input.body.typed != null && !input.newsletter ? await typedRecipient(input.pool, input.actor, input.body, channel) : null;
  const ids = typed ? [] : readMemberIds(input.body.memberIds, confirmed ? SEND_BATCH : PREVIEW_MAX);
  if (confirmed) assertCanDeliver(env, channel, now);
  const targets = typed ? [typedTarget(typed)] : await loadTargets(input.pool, input.actor, ids, channel);
  const { ready, held, blocked } = await planRecipients(input.pool, channel, subject, body, targets, typed ? null : readTo(input.body.to), input.newsletter, ids.length > 1);

  if (!confirmed) {
    const first = ready[0];
    return {
      status: 200,
      body: {
        channel,
        sendId,
        readyIds: ready.map(item => item.target.memberId),
        held,
        recipients: ready.map(({ target, addresses }) => ({
          memberId: target.memberId,
          name: target.typed ? target.typed.raw : target.person.name,
          // Shown as typed, with one line that says whose it is.
          ...(target.typed ? { typed: target.typed.raw, note: typedMatchLine(target.typed, channel) } : {}),
          to: target.options.map(option => ({
            ...option,
            on: addresses.includes(option.address),
            optedOut: blocked.has(normalizeSuppressionAddress(channel, option.address) || ''),
          })),
        })),
        sample: first ? { name: first.target.typed ? first.target.typed.raw : first.target.person.name, subject: first.subject, text: first.text } : null,
        batchSize: SEND_BATCH,
        deliveryOn: channelLive(env, channel),
        testMode: outboundRestricted(env),
        quietHours: quietNow(env, channel, now),
        sent: false,
      },
    };
  }

  const deps = depsFor(input.pool, env, input.deps);
  await audit(input.pool, input.actor, typed ? 'staff_message_typed' : 'staff_message_send', 'staff_message', sendId);
  const results: RecipientOutcome[] = held.map(row => ({ memberId: row.memberId, status: 'held', reason: row.reason, to: [] }));
  for (const item of ready) results.push(await deliverTo(env, deps, channel, sendId, { ...item, by: input.actor.email, ...(pictures ? emailWithPictures(item.text, pictures) : {}) }, now));
  const count = (status: RecipientOutcome['status']) => results.filter(row => row.status === status).length;
  return {
    status: 200,
    body: {
      channel,
      sendId,
      sentCount: count('sent'),
      alreadySentCount: count('already_sent'),
      heldCount: count('held'),
      failedCount: count('failed'),
      results,
      sent: count('sent') > 0,
    },
  };
}

export const HELD_MESSAGE: Record<HeldReason, string> = {
  no_contact: 'This family has no contact on file for that channel.',
  opted_out: 'This family opted out of that channel.',
  missing_name: 'A name tag in this reply has no name on file.',
  same_contact: 'This family has no contact on file for that channel.',
  no_text_consent: 'This lead did not agree to texts.',
};

async function threadContactRow(pool: Sql, thread: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  return (await pool.query(
    `select ${CONTACT_COLUMNS} from members m ${CONTACT_JOINS}
      where m.family_id = $1 and m.location_id = $2 and ($3::uuid is null or m.id = $3::uuid)
      order by m.created_at limit 1`,
    [thread.family_id, thread.location_id, thread.member_id ?? null],
  )).rows[0] as Record<string, unknown> | undefined;
}

/** A thread that belongs to one parent is answered to that parent only. */
function threadTarget(row: Record<string, unknown>, channel: Channel, thread: Record<string, unknown>): Target {
  const whose = thread.guardian_id == null ? '' : String(thread.guardian_id);
  if (!whose) return Array.isArray(row.others) ? { ...toTarget(row, channel), options: [] } : toTarget(row, channel);
  const other = (Array.isArray(row.others) ? row.others : []).find((person: Record<string, unknown>) => person.id === whose) as Record<string, unknown> | undefined;
  if (row.payer_id !== whose && !other) return { ...toTarget(row, channel), options: [] };
  return toTarget({
    ...row, contacts: [], others: null, member_email: null,
    ...(other ? { payer_first: other.first, payer_last: other.last, payer_relationship: other.relationship, payer_email: other.email, payer_phone: other.phone, payer_secondary: null, payer_email_2: null, payer_phone_2: null } : {}),
  }, channel);
}

/** Where a staff reply to this thread goes, so staff can see it before sending. Staff only. */
export async function threadDestinations(pool: Sql, thread: Record<string, unknown>): Promise<Record<Channel, Destination[]>> {
  const row = await threadContactRow(pool, thread);
  const on = (channel: Channel) => row ? threadTarget(row, channel, thread).options.filter(option => option.on) : [];
  const [sms, email] = [on('sms'), on('email')];
  return { sms, email };
}

async function replyToThread(
  input: Input,
  actor: Actor,
  env: OutboundEnv,
  now: Date,
  channel: Channel,
  body: string,
  sendId: string,
  pictures: EmailPictures | null,
): Promise<{ status: number; body: unknown }> {
  const threadId = input.parts[3];
  if (!isUuid(threadId)) throw new CrmError(404, 'not_found', 'Not found.');
  const pool = input.pool;
  const thread = (await pool.query(
    `select id, family_id, member_id, location_id, subject, status, guardian_id::text as guardian_id from message_threads where id = $1`,
    [threadId],
  )).rows[0] as Record<string, unknown> | undefined;
  if (!thread || !canSeeLocation(actor, String(thread.location_id))) throw new CrmError(404, 'not_found', 'Not found.');
  if (thread.status !== 'open') throw new CrmError(409, 'thread_closed', 'This thread is archived.');
  assertCanDeliver(env, channel, now);

  const row = await threadContactRow(pool, thread);
  if (!row) throw new CrmError(404, 'not_found', 'Not found.');

  const subject = channel === 'email' ? `Re: ${String(thread.subject || 'Your message')}`.slice(0, 200) : '';
  // The thread subject is stored text, not a template, so only the body is merged.
  const { ready, held } = await planRecipients(pool, channel, '', body, [threadTarget(row, channel, thread)]);
  if (!ready.length) throw new CrmError(409, held[0].reason, HELD_MESSAGE[held[0].reason]);
  const item: Sendable = { ...ready[0], subject, by: actor.email, ...(pictures ? emailWithPictures(ready[0].text, pictures) : {}) };

  await audit(pool, actor, 'staff_message_reply', 'message_thread', threadId);
  const outcome = await deliverTo(env, depsFor(pool, env, input.deps), channel, sendId, item, now);
  if (outcome.status === 'failed') {
    throw new CrmError(502, 'send_failed', 'The reply did not send. Nothing was saved to the thread.');
  }
  if (outcome.status === 'sent') {
    await pool.query(
      `with saved as (
         insert into messages (thread_id, sender_type, sender_id, body${item.pictured ? ', pictured' : ''}) values ($1, 'staff', null, $2${item.pictured ? ', $3' : ''}) returning thread_id
       )
       update message_threads
          set last_message_at = now(), family_unread_count = family_unread_count + 1
        where id = (select thread_id from saved)`,
      [threadId, item.text, ...(item.pictured ? [item.pictured] : [])],
    );
  }
  return { status: 200, body: { threadId, channel, status: outcome.status, to: outcome.to, sent: outcome.status === 'sent' } };
}
