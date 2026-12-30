/**
 * Files an incoming text or email: who sent it, which student it is about, and
 * which school should see it.
 *
 * The sender is matched to the paying parent, an extra family contact, or a
 * student email. When one address fits several students (siblings, or a number two
 * families share), a student at the school the website's own sentence asks about wins,
 * then the student of the newest conversation, then one who has not left at a school the
 * text names in passing, then an active student, then one who is on a trial or on hold before one who
 * left. A text from a parent does not hold the conversation at the school of a child who left while
 * another child still trains. A school that is already
 * known, such as the one an email was addressed to, limits the match.
 *
 * All schools of a brand share one text number. A text goes to a school of the brand
 * it was sent to, the first of these that fits: the family's school, the school the
 * website's own sentence asks about, the school that already has the conversation or that
 * texted this phone last, the newest lead with that phone, or the one school the text
 * names. A LVLUP family on a Go Ninja event is texted from the Go Ninja number, so their
 * answer goes to the school of that event, and the other way around. If none fits it has no
 * school yet. It says which number it was sent to and waits for a person to pick one, or
 * for the sender's next text to tell us.
 */
import { featureOn } from './feature-flags.ts';
import { notMerged } from './lead-switch.ts';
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
/** How long two texts belong to the same talk: a question with no school waits this long for the next one to name it. */
const SAME_TALK = '2 days';
/** `leadId` is the lead who wrote, when the sender is an open lead and no family on file. Kept while `message_leads` is on. */
type Match = { memberId: string | null; name: string | null; relation: string | null; locationId: string | null; leadId?: string | null };

export function schoolsOfBrand(brand: 'lvlup' | 'goninja'): string[] {
  return SCHOOL_SENDERS.filter(school => school.brand === brand).map(school => school.id);
}

/** Added to a text with no school, so a person can pick a school of the right brand. Empty when we do not know the brand. */
export function sentTo(schools: string[]): string {
  const brands = new Set(SCHOOL_SENDERS.filter(school => schools.includes(school.id)).map(school => school.brand));
  return brands.size === 1 ? `\n\n[Sent to the ${brands.has('goninja') ? 'Go Ninja' : 'LVLUP'} number.]` : '';
}

/** Last ten digits, so a number matches however it was typed on file. */
const digits = (column: string) => `right(regexp_replace(coalesce(${column}, ''), '[^0-9]', '', 'g'), 10)`;
/**
 * True in SQL when the number on file is the one in `$1`. The last ten digits, as before. Also the first ten
 * after a leading 1, so "608-555-0141 ext 12" and a field that holds two numbers still match their first number.
 */
const phoneIs = (column: string) => `(${digits(column)} = $1 or left(regexp_replace(regexp_replace(coalesce(${column}, ''), '[^0-9]', '', 'g'), '^1', ''), 10) = $1)`;

/** 'east ?madison' and 'de ?forest', so a name matches with or without the space. */
const townWords = (name: string) => name.replace(/^(LVLUP|Go Ninja) /, '').replace(/([a-z])(?=[A-Z])/g, '$1 ').toLowerCase().replace(/ /g, ' ?');

/**
 * The school a text names, among the schools of the brand it was sent to. `sure` is true
 * for the sentence the website writes: "Hi! I have a question about LVLUP Verona."
 * Two schools, or the other brand's name, is not an answer.
 */
export function schoolInText(body: string, schools: string[]): { locationId: string; sure: boolean } | null {
  const mine = SCHOOL_SENDERS.filter(school => schools.includes(school.id));
  const said = body.toLowerCase().replace(/\s+/g, ' ');
  const asked = mine.filter(school => said.includes(`i have a question about ${school.name.toLowerCase()}.`));
  if (asked.length === 1) return { locationId: asked[0].id, sure: true };
  const words = said.replace(/[^a-z0-9]+/g, ' ');
  const otherBrand = mine.some(school => school.brand === 'lvlup') ? /\bgo ?ninjas?\b/ : /\b(lvl|level) ?up\b/;
  const named = mine.filter(school => new RegExp(`\\b${townWords(school.name)}\\b`).test(words));
  if (named.length !== 1 || otherBrand.test(words)) return null;
  return { locationId: named[0].id, sure: words.includes('i have a question for lvlup my school is ') };
}

/** The newest person with this phone who asked about a school but is not a family on file. */
async function leadFor(pool: Queryable, key: string, schools: string[], sms = true): Promise<{ name: string | null; relation: string | null; locationId: string; leadId: string | null } | null> {
  // A text is matched by the phone, an email by the address. No school known yet means any school.
  const mine = (phone: string, emails: string[]) => sms ? phoneIs(phone) : `(${emails.map(email => `lower(btrim(${email})) = $1`).join(' or ')})`;
  // A lead that was merged into another one is not who wrote: its messages moved to the lead that was kept,
  // and nobody opens it any more. The kept lead is found by its own phone or email. '' before migration 283.
  const unmerged = await notMerged(pool, 'leads').catch(() => '');
  const row = (await pool.query(
    `select location_id, name, joined, lead_id from (
       select location_id, coalesce(nullif(btrim(guardian_name), ''), btrim(child_name)) as name, pipeline_status = 'converted' as joined, created_at as at, id as lead_id
         from leads where ${mine('phone', ['email', 'secondary_email'])}${unmerged}
       union all
       select location_id, coalesce(nullif(btrim(guardian_name), ''), btrim(child_name)), status = 'converted', coalesce(joined_on, trial_on)::timestamptz, null::uuid
         from imported_leads where ${mine('phone', ['email'])}
       union all
       select location_id, btrim(concat_ws(' ', guardian_first_name, guardian_last_name)), status = 'enrolled', created_at, null::uuid
         from enrollment_requests where ${mine('phone', ['email'])}
     ) people
      where (cardinality($2::text[]) = 0 or location_id = any($2::text[]))
      order by at desc nulls last, location_id, name limit 1`,
    [key, schools],
  )).rows[0];
  // Someone who joined since is not called a lead.
  return row ? { name: String(row.name || '') || null, relation: row.joined ? null : 'Lead', locationId: String(row.location_id), leadId: row.joined || row.lead_id == null ? null : String(row.lead_id) } : null;
}

/** The newest text we sent this phone from the number it wrote to. `crossed` when it was about a student of the other brand, not long ago. */
async function lastTextTo(pool: Queryable, from: string, schools: string[]): Promise<{ locationId: string; at: Date; memberId: string | null; crossed: boolean } | null> {
  const row = (await pool.query(
    `select o.location_id, o.created_at as at, o.member_id,
            coalesce(m.location_id <> all($2::text[]), false) and o.created_at > now() - interval '${SAME_TALK}' as crossed
       from outbound_message_log o left join members m on m.id = o.member_id
      where o.channel = 'sms' and o.payload ? 'to' and lower(o.payload->>'to') = $1 and o.status = 'sent' and o.location_id = any($2::text[])
      order by o.created_at desc limit 1`,
    [from.trim().toLowerCase(), schools],
  )).rows[0];
  return row ? { locationId: String(row.location_id), at: new Date(row.at as string), memberId: row.member_id == null ? null : String(row.member_id), crossed: row.crossed === true } : null;
}

export async function matchSender(pool: Queryable, channel: InboundChannel, from: string, schools: string[] = [], body = ''): Promise<Match> {
  const sms = channel === 'sms';
  const key = sms ? from.replace(/\D/g, '').slice(-10) : from.trim().toLowerCase();
  const on = (columns: string[]) => columns.map(column => sms ? phoneIs(column) : `lower(btrim(${column})) = $1`).join(' or ');
  const usable = sms ? key.length === 10 : key.includes('@');
  // Without a brand, a town's name could mean either one.
  const brandText = sms && schools.length > 0;
  const named = brandText ? schoolInText(body, schools) : null;
  const last = brandText && usable ? await lastTextTo(pool, from, schools) : null;
  let who: Omit<Match, 'locationId'> = { memberId: null, name: null, relation: null, leadId: null };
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
         ) sent on true
         left join lateral (
           select max(i.received_at) as at, m.status::text in ('cancelled', 'inactive') as left_us from inbound_messages i
            where i.member_id = m.id and i.channel = $2 and lower(i.from_address) = $3 and i.location_id = m.location_id
         ) wrote on ${sms}
        order by (cardinality($4::text[]) = 0 or m.location_id = any($4::text[])) desc,
                 ($5 and m.location_id = $6) desc,
                 greatest(sent.at, case when not wrote.left_us then wrote.at end) desc nulls last,
                 (m.location_id is not distinct from $6 and m.status::text not in ('cancelled', 'inactive')) desc,
                 (m.status = 'active') desc, (${sms} and m.status::text not in ('cancelled', 'inactive')) desc, (m.location_id is not distinct from $6) desc, wrote.at desc nulls last,
                 h.rank, m.created_at, m.id
        limit 1`,
      [key, channel, from.trim().toLowerCase(), schools, named?.sure === true, named?.locationId ?? null],
    )).rows[0];
    if (row) {
      const only = schools.length === 1 ? schools[0] : String(row.location_id);
      who = { memberId: String(row.id), name: String(row.name || '') || null, relation: String(row.relation), leadId: null };
      // A family of one brand can text the other brand's number. Say who it is, but find the school below.
      if (!schools.length || schools.includes(only)) {
        // They have a child here too, but what we just wrote was about the one at the other brand.
        return last?.crossed && !named?.sure ? { ...who, memberId: last.memberId, locationId: last.locationId } : { ...who, locationId: only };
      }
    }
  }
  // A lead is named whatever came in: a text to a brand's number, a text or an email to one school, or an
  // email with no school yet. Before, only a text to a brand's number looked for one.
  const lead = usable && (brandText || !who.memberId) ? await leadFor(pool, key, schools, sms).catch(() => null) : null;
  if (lead && !who.memberId) who = { memberId: null, name: lead.name, relation: lead.relation, leadId: lead.leadId };
  if (schools.length === 1) return { ...who, locationId: schools[0] };
  if (named?.sure) return { ...who, locationId: named.locationId };
  // Keep a stranger with the school that already has the conversation: the one that heard from them or wrote to them last.
  const before = (await pool.query(
    `select location_id, received_at as at from inbound_messages
      where channel = $1 and lower(from_address) = $2 and location_id is not null
        and (cardinality($3::text[]) = 0 or location_id = any($3::text[]))
      order by received_at desc limit 1`,
    [channel, from.trim().toLowerCase(), schools],
  )).rows[0];
  if (last && !(before && new Date(before.at as string) > last.at)) return { ...who, locationId: last.locationId };
  return { ...who, locationId: before ? String(before.location_id) : lead?.locationId ?? named?.locationId ?? null };
}

/**
 * A private lesson instructor who answers one of our messages. It goes to the inbox of the school the
 * last message was about, under their own name, and never to a family. Null for anybody else.
 */
async function instructorFor(pool: Queryable, channel: InboundChannel, from: string, schools: string[]): Promise<Match | null> {
  const row = (await pool.query(
    `select i.display_name,
            (select o.location_id from lesson_alert_outbox o where o.instructor_id = i.id and o.channel = $1 and o.status = 'sent'
               and (cardinality($3::text[]) = 0 or o.location_id = any($3::text[])) order by o.created_at desc limit 1) as about,
            (select x from unnest(i.location_ids) with ordinality as l(x, n) where cardinality($3::text[]) = 0 or x = any($3::text[]) order by n limit 1) as covers
       from instructor_alert_contacts c join private_lesson_instructors i on i.id = c.instructor_id left join staff_users s on s.id = i.staff_user_id
      where case when $1 = 'sms' then right(c.mobile, 10) = right(regexp_replace($2, '[^0-9]', '', 'g'), 10) else lower(btrim(s.email)) = lower(btrim($2)) end
      order by i.active desc, i.sort_order limit 1`, [channel, from, schools])).rows[0];
  return row ? { memberId: null, name: String(row.display_name), relation: 'Instructor', locationId: row.about ? String(row.about) : row.covers ? String(row.covers) : null } : null;
}

/** Store one incoming message. A repeat of the same provider id is ignored. */
export async function recordInbound(pool: Queryable, message: InboundMessage): Promise<void> {
  // A failed lookup must not lose the message. It shows with no school.
  let match = await matchSender(pool, message.channel, message.from, message.schools, message.body)
    .catch((): Match => ({ memberId: null, name: null, relation: null, locationId: message.schools?.length === 1 ? message.schools[0] : null }));
  // A parent on file stays that parent, also when they teach.
  if (!match.memberId) {
    const instructor = await instructorFor(pool, message.channel, message.from, message.schools || []).catch(() => null);
    if (instructor) match = { ...instructor, locationId: instructor.locationId ?? match.locationId };
  }
  const mark = message.channel === 'sms' ? sentTo(message.schools || []) : '';
  const note = match.locationId ? '' : mark;
  // The lead column is named only for a lead, and only while the switch says migration 286 has run.
  const leadId = match.leadId && !match.memberId && await featureOn(pool, 'message_leads') ? match.leadId : null;
  await pool.query(
    `insert into inbound_messages
       (channel, from_address, location_id, body, provider_message_id, keyword, member_id, contact_name, contact_relation, subject${leadId ? ', lead_id' : ''})
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10${leadId ? ', $11' : ''})
     on conflict (channel, provider_message_id) where provider_message_id is not null do nothing`,
    [
      message.channel, message.from.trim(), match.locationId, message.body.slice(0, 4000 - note.length) + note, message.providerMessageId,
      message.keyword || null, match.memberId, match.name, match.relation, message.subject ? message.subject.slice(0, 200) : null,
      ...(leadId ? [leadId] : []),
    ],
  );
  try {
    const { stopFollowupsOnReply } = await import('./first-class-followups.ts');
    await stopFollowupsOnReply(pool as never, message.from, message.channel);
  } catch { /* a follow-up stop must not lose the inbound row */ }
  try {
    const { memberFamilyReplied } = await import('./member-automations.ts');
    await memberFamilyReplied(pool as never, message.from, message.channel, message.keyword, message.body);
  } catch { /* the sender looks for replies again before each message */ }
  if (!match.locationId || !mark) return;
  // "How much is it?" and then "Sorry, for Verona": the school gets the question too. Only
  // what was sent to this same number moves. The note at the end says which one that was.
  await pool.query(
    `update inbound_messages set location_id = $3
      where channel = $1 and lower(from_address) = $2 and location_id is null
        and right(body, char_length($4)) = $4 and received_at > now() - interval '${SAME_TALK}'`,
    [message.channel, message.from.trim().toLowerCase(), match.locationId, mark],
  );
}
