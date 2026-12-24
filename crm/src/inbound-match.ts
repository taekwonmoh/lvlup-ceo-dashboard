/**
 * Files an incoming text or email: who sent it, which student it is about, and
 * which school should see it.
 *
 * The sender is matched to the paying parent, an extra family contact, or a
 * student email. When one address fits several students (siblings, or a number two
 * families share), the student staff last messaged at that address wins, then an
 * active student. A school that is already known, such as the one an email was
 * addressed to, limits the match.
 */
import { SCHOOL_SENDERS } from './school-senders.ts';
import type { Queryable } from './message-suppressions.ts';

export type InboundChannel = 'email' | 'sms';
export type InboundMessage = {
  channel: InboundChannel;
  from: string;
  subject?: string | null;
  body: string;
  providerMessageId: string | null;
  keyword?: 'stop' | 'start' | 'help' | 'none' | null;
  /** Schools this could be for: one school, or every school of a brand. Empty means unknown. */
  schools?: string[];
};
type Match = { memberId: string | null; name: string | null; relation: string | null; locationId: string | null };

export function schoolsOfBrand(brand: 'lvlup' | 'goninja'): string[] {
  return SCHOOL_SENDERS.filter(school => school.brand === brand).map(school => school.id);
}

/** Last ten digits, so a number matches however it was typed on file. */
const digits = (column: string) => `right(regexp_replace(coalesce(${column}, ''), '[^0-9]', '', 'g'), 10)`;

export async function matchSender(pool: Queryable, channel: InboundChannel, from: string, schools: string[] = []): Promise<Match> {
  const sms = channel === 'sms';
  const key = sms ? from.replace(/\D/g, '').slice(-10) : from.trim().toLowerCase();
  const on = (columns: string[]) => columns.map(column => `${sms ? digits(column) : `lower(btrim(${column}))`} = $1`).join(' or ');
  const usable = sms ? key.length === 10 : key.includes('@');
  if (usable) {
    const row = (await pool.query(
      `with hits as (
         select gf.family_id, null::uuid as member_id, concat_ws(' ', g.first_name, g.last_name) as name,
                coalesce(nullif(btrim(g.relationship), ''), 'Parent') as relation, 0 as rank
           from guardians g join guardian_families gf on gf.guardian_id = g.id
          where ${on(sms ? ['g.phone', 'g.phone_2'] : ['g.email', 'g.secondary_email', 'g.email_2'])}
         union all
         select c.family_id, c.member_id, concat_ws(' ', c.first_name, c.last_name),
                coalesce(nullif(btrim(c.relationship), ''), 'Contact'), 1
           from member_contacts c where ${on([sms ? 'c.phone' : 'c.email'])}
         ${sms ? '' : `union all
         select m.family_id, m.id, concat_ws(' ', m.first_name, m.last_name), 'Student', 2
           from members m where ${on(['m.email'])}`}
       )
       select m.id, m.location_id, h.name, h.relation
         from hits h
         join members m on m.family_id = h.family_id and (h.member_id is null or m.id = h.member_id)
         left join lateral (
           select max(o.created_at) as at from outbound_message_log o
            where o.member_id = m.id and o.channel = $2 and o.status = 'sent' and lower(o.payload->>'to') = $3
         ) last on true
        order by (cardinality($4::text[]) = 0 or m.location_id = any($4::text[])) desc,
                 last.at desc nulls last, (m.status = 'active') desc, h.rank, m.created_at, m.id
        limit 1`,
      [key, channel, from.trim().toLowerCase(), schools],
    )).rows[0];
    if (row) {
      const only = schools.length === 1 ? schools[0] : String(row.location_id);
      return { memberId: String(row.id), name: String(row.name || '') || null, relation: String(row.relation), locationId: only };
    }
  }
  // Not on file. Keep a stranger with the school that already has the conversation.
  if (schools.length === 1) return { memberId: null, name: null, relation: null, locationId: schools[0] };
  const before = (await pool.query(
    `select location_id from inbound_messages
      where channel = $1 and lower(from_address) = $2 and location_id is not null
        and (cardinality($3::text[]) = 0 or location_id = any($3::text[]))
      order by received_at desc limit 1`,
    [channel, from.trim().toLowerCase(), schools],
  )).rows[0];
  return { memberId: null, name: null, relation: null, locationId: before ? String(before.location_id) : null };
}

/** Store one incoming message. A repeat of the same provider id is ignored. */
export async function recordInbound(pool: Queryable, message: InboundMessage): Promise<void> {
  // A failed lookup must not lose the message. Owners see it as unmatched.
  const match = await matchSender(pool, message.channel, message.from, message.schools)
    .catch((): Match => ({ memberId: null, name: null, relation: null, locationId: message.schools?.length === 1 ? message.schools[0] : null }));
  await pool.query(
    `insert into inbound_messages
       (channel, from_address, location_id, body, provider_message_id, keyword, member_id, contact_name, contact_relation, subject)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict (channel, provider_message_id) where provider_message_id is not null do nothing`,
    [
      message.channel, message.from.trim(), match.locationId, message.body.slice(0, 4000), message.providerMessageId,
      message.keyword || null, match.memberId, match.name, match.relation, message.subject ? message.subject.slice(0, 200) : null,
    ],
  );
}
