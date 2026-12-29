/**
 * A lead's messages: every text and email we sent one lead, and what they wrote back.
 *
 * GET /v1/messages/leads/:leadId
 *
 * Where they are kept (migration 286, switch `message_leads`):
 *   outbound_message_log.lead_id = the lead   one row for each message we sent them
 *   inbound_messages.lead_id     = the lead   one row for each message they sent us
 * Both are written only while the switch is on. A message from before that has no lead on it. It
 * is still listed here, marked `byAddress`, when it went to or came from the phone or email on
 * the lead at the lead's own school and belongs to no student. Nothing stored is changed to do so.
 *
 * Newest first, 200 at most. Staff-written messages show their words. An automatic message shows
 * only what kind it was, as everywhere else. Private links in the words are hidden (private-links.ts).
 * Only a login that works with leads, at the lead's school. While the switch is off the answer is
 * `{ on: false, messages: [] }`, so a page can leave the part out.
 */
import { assertStaff, canSeeLocation, platformRoleOf, textShown, type Actor } from './auth.ts';
import { toE164 } from './automation-run.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { HELD_BY_MAIL_SERVICE } from './outbound-log.ts';
import { isUuid, type Sql } from './query.ts';
import { canEnroll } from './scope.ts';

/** SQL: the name a lead goes by. The child when we know it, else the parent. */
export const LEAD_NAME = (row: string) =>
  `nullif(btrim(coalesce(nullif(btrim(concat_ws(' ', ${row}.first_name, ${row}.last_name)), ''), nullif(btrim(${row}.child_name), ''), ${row}.guardian_name, '')), '')`;

export type LeadMessage = {
  id: string;
  direction: 'sent' | 'received';
  channel: 'email' | 'sms';
  /** The phone or email it went to, or came from. */
  address: string | null;
  subject: string | null;
  /** Null for an automatic message. `kind` then says what it was. */
  body: string | null;
  kind: string | null;
  status: string;
  /** The staff login that sent it, when that was written down. */
  sentBy: string | null;
  /** Found by the lead's phone or email, not by a saved link to the lead. */
  byAddress: boolean;
  at: string;
};

export function isLeadMessagesPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts.length === 4 && parts[0] === 'v1' && parts[1] === 'messages' && parts[2] === 'leads';
}

/**
 * The read itself, for a page that already checked who is asking. `show` prepares stored words for the
 * reader. Nothing while the switch is off: the lead columns may not be there yet.
 */
export async function leadMessages(pool: Sql, leadId: string, show: (text: string | null) => string | null = text => text): Promise<LeadMessage[]> {
  if (!isUuid(leadId) || !await featureOn(pool, 'message_leads')) return [];
  const lead = (await pool.query(`select location_id, phone, email, secondary_email from leads where id = $1`, [leadId])).rows[0];
  if (!lead) return [];
  const phone = toE164(String(lead.phone || ''));
  const emails = [lead.email, lead.secondary_email].map(one => String(one || '').trim().toLowerCase()).filter(one => one.includes('@'));
  const rows = (await pool.query(
    `select * from (
       select 'out_' || o.id as id, 'sent' as direction, o.channel, o.payload->>'to' as address, o.payload->>'subject' as subject,
              case when o.idempotency_key like 'staff-message:%' then coalesce(o.payload->>'text', o.preview) end as body,
              case when o.idempotency_key like 'staff-message:%' then null else o.kind end as kind,
              case when o.status = 'sent' and o.reason = '${HELD_BY_MAIL_SERVICE}' then 'held' else o.status end as status,
              o.payload->>'by' as sent_by, o.lead_id is null as by_address, o.created_at as at
         from outbound_message_log o
        where o.kind not in ('staff_2fa', 'lesson_alert')
          and (o.lead_id = $1
            or (o.lead_id is null and o.member_id is null and o.location_id = $2
                and ((o.channel = 'sms' and $3::text is not null and o.payload->>'to' = $3)
                  or (o.channel = 'email' and lower(o.payload->>'to') = any($4::text[])))))
       union all
       select 'in_' || i.id, 'received', i.channel, i.from_address, i.subject, i.body, null, 'received', null, i.lead_id is null, i.received_at
         from inbound_messages i
        where i.lead_id = $1
           or (i.lead_id is null and i.member_id is null and i.location_id = $2
               and ((i.channel = 'sms' and $3::text is not null and i.from_address = $3)
                 or (i.channel = 'email' and lower(i.from_address) = any($4::text[]))))
     ) t order by at desc, id limit 200`,
    [leadId, lead.location_id, phone, emails],
  )).rows;
  const text = (value: unknown) => value == null || value === '' ? null : String(value);
  return rows.map(row => ({
    id: String(row.id),
    direction: row.direction === 'received' ? 'received' : 'sent',
    channel: row.channel === 'sms' ? 'sms' : 'email',
    address: text(row.address),
    subject: show(text(row.subject)),
    body: show(text(row.body)),
    kind: text(row.kind),
    status: String(row.status),
    sentBy: text(row.sent_by),
    byAddress: row.by_address === true,
    at: new Date(row.at as string).toISOString(),
  }));
}

export async function handleLeadMessages(input: { parts: string[]; actor: Actor | null; pool: Sql }): Promise<{ status: number; body: unknown }> {
  const { actor, pool } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const leadId = String(input.parts[3] || '').toLowerCase();
  const notFound = new CrmError(404, 'not_found', 'Not found.');
  if (!isUuid(leadId) || !canEnroll(platformRoleOf(actor))) throw notFound;
  const lead = (await pool.query(`select location_id, ${LEAD_NAME('l')} as name from leads l where l.id = $1`, [leadId])).rows[0];
  if (!lead || !canSeeLocation(actor, String(lead.location_id))) throw notFound;
  const locationId = String(lead.location_id);
  if (!await featureOn(pool, 'message_leads')) return { status: 200, body: { on: false, leadId, messages: [] } };
  const messages = await leadMessages(pool, leadId, text => text == null ? null : String(textShown(actor, locationId, text)));
  return { status: 200, body: { on: true, leadId, name: lead.name == null ? null : String(lead.name), locationId, messages } };
}
