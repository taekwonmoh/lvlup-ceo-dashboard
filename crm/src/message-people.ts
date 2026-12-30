/**
 * Messages as threads: one row per person or family at a school, with what they wrote and what we wrote, together.
 *
 * GET  /v1/messages/people?locationId=&channel=&view=&system=&before=&limit=&side=   newest activity first
 * GET  /v1/messages/people/:id                                                the whole thread, oldest first
 * POST /v1/messages/people/:id/read                                           every message of theirs becomes read
 *
 * A thread is everybody of one family at one school: mom's phone, mom's email and dad's phone are one row. A lead
 * is a thread. A phone or email nobody knows is a thread of its own, and so is one with no school yet. Texts and
 * emails are in the same thread, each one labelled.
 *
 * :id is any message in the thread (in_<uuid> or out_<uuid>), as in conversations.ts. The phone or email comes
 * from that stored message, so a browser cannot name one, and numbers stay out of URLs.
 *
 * Who can read what is the rule of conversations.ts and of the old message list, unchanged: staff read the
 * messages of their own schools. A message with no school is for an owner, or for staff whose schools are every
 * school. Two phones are put in one thread only through a student this login can open.
 *
 * Three kinds of message we send, and what each does here:
 *   - written to this person (a reply, Quick Compose to one student or lead, a typed number or address): in the
 *     thread, and it answers what they asked when it went out;
 *   - a group message (the same send went to more than one student or lead: a newsletter, a class list, an event):
 *     in the thread, marked as a group message. It never answers a question;
 *   - an automatic notice (a receipt, a reminder, a confirmation): in the thread by its kind only, because the
 *     words can carry a private link. It never answers a question.
 * The last two are system messages. So is what comes in with no person behind it: STOP, START and HELP, a
 * mailbox's automatic reply, and a notice that an email could not be delivered (SYSTEM_IN below). A system message
 * is hidden unless `system=1`: it does not make a thread by itself, does not move a thread up the list, and is not
 * the preview. With `system=1` they are all listed, and a thread of only system messages has a row. Either way a
 * system message never answers a question and never asks one. A reply that failed, or that the mail service
 * held, does not answer either.
 *
 * Hiding must never hide what a person wrote. An incoming message is a system message only when it surely is
 * one. Anything else shows, a text from an unknown number included.
 *
 * Nothing is sent from here. A reply goes through POST /v1/messages/conversations/:id/reply, to one address.
 */
import { assertLocationId, listsEverySchool } from './automations.ts';
import { platformRoleOf, textShown, type Actor } from './auth.ts';
import { readSide, sideOf } from './brand-side.ts';
import { conversationFor, loadAnchor, markRead, sideView, unfiledOnSide, type Anchor } from './conversations.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { LEAD_NAME } from './lead-messages.ts';
import { shownAddresses } from './lesson-alert-admin.ts';
import type { OutboundEnv } from './outbound.ts';
import { HELD_BY_MAIL_SERVICE } from './outbound-log.ts';
import { isUuid, type Sql } from './query.ts';
import { STAFF_MESSAGE_KEY, type Channel } from './staff-messages.ts';

const PAGE = 50;
const PAGE_MAX = 200;
/** Most messages one open thread shows, newest kept. */
const THREAD_MAX = 400;
/** Most phones and emails one thread answers to. */
const ADDRESS_MAX = 12;

export function isMessagePeoplePath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'messages' || parts[2] !== 'people') return false;
  if (parts.length <= 4) return method === 'GET';
  return parts.length === 5 && method === 'POST' && parts[4] === 'read';
}

const notFound = () => new CrmError(404, 'not_found', 'Not found.');

/** Null means every school, and messages that have none yet. The same rule as conversations.ts. */
function schoolsFor(actor: Actor): string[] | null {
  const role = platformRoleOf(actor);
  if (role === 'family') throw notFound();
  return role === 'owner' || listsEverySchool(actor.locationIds) ? null : actor.locationIds;
}

const STAFF = `o.idempotency_key like '${STAFF_MESSAGE_KEY}:%'`;
/** The id staff pressed send with. Every address of one send carries it. */
const SEND = `split_part(o.idempotency_key, ':', 3)`;
const STUDENT = `nullif(btrim(concat_ws(' ', coalesce(nullif(btrim(m.preferred_name), ''), m.first_name), m.last_name)), '')`;

/**
 * SQL: an incoming message nobody wrote by hand. Only what is sure: the carrier's STOP, START and HELP words, mail from
 * a mail system's own address, and a subject that starts the way an automatic reply or a failed delivery does.
 */
export const SYSTEM_IN = (row: string) => `(
  coalesce(${row}.keyword, 'none') <> 'none'
  or (${row}.channel = 'email' and (
       split_part(lower(${row}.from_address), '@', 1) ~ '^(mailer-daemon|postmaster|no-?reply|do-?not-?reply|bounces?)([+].*)?$'
    or coalesce(${row}.subject, '') ~* '^\\s*(automatic reply|auto[- ]?reply|autoreply|out of (the )?office|undeliverable|undelivered mail|delivery status notification|mail delivery (failed|failure|subsystem)|delivery (has )?fail(ed|ure)|returned mail|failure notice)'
  )))`;

/**
 * Every message this login may read, each with the thread it belongs to (`tkey`).
 * $1 schools or null for all, $2 one school or '', $3 one channel or '', $4 the ending of a side's unfiled texts or '',
 * $5 true to count system messages too.
 */
function threadsSql(leadsOn: boolean): string {
  const lead = (row: string) => leadsOn ? `${row}.lead_id` : 'null::uuid';
  return `
    grp as (
      select ${SEND} as send, count(distinct coalesce(o.member_id::text, ${lead('o')}::text, lower(o.payload->>'to')))::int as people
        from outbound_message_log o where ${STAFF} group by 1
    ),
    msg as (
      select 'in_' || i.id as id, i.channel, lower(i.from_address) as address, i.location_id, i.received_at as at, true as incoming,
             i.member_id, ${lead('i')} as lead_id, i.contact_name, i.contact_relation, i.body, i.subject,
             i.read_at is null as unread, ($5::boolean or not ${SYSTEM_IN('i')}) as shown, not ${SYSTEM_IN('i')} as asks, false as answers, 'received' as status,
             case when ${SYSTEM_IN('i')} then case when coalesce(i.keyword, 'none') <> 'none' then 'keyword' else 'auto_reply' end end as system
        from inbound_messages i
       where ($1::text[] is null or i.location_id = any($1::text[]) or ${unfiledOnSide('i', '$4')})
         and ($2 = '' or i.location_id = $2) and ($3 = '' or i.channel = $3)
      union all
      select 'out_' || o.id, o.channel, lower(o.payload->>'to'), o.location_id, o.created_at, false,
             o.member_id, ${lead('o')}, null, null,
             case when ${STAFF} then coalesce(o.payload->>'text', o.preview) end, o.payload->>'subject',
             false, ($5::boolean or (${STAFF} and coalesce(g.people, 1) <= 1)), false,
             ${STAFF} and coalesce(g.people, 1) <= 1 and o.status = 'sent' and o.reason is distinct from '${HELD_BY_MAIL_SERVICE}',
             case when o.status = 'sent' and o.reason = '${HELD_BY_MAIL_SERVICE}' then 'held' else o.status end,
             case when not ${STAFF} then o.kind when coalesce(g.people, 1) > 1 then 'group' end
        from outbound_message_log o
        left join grp g on ${STAFF} and g.send = ${SEND}
       where o.payload ? 'to' and o.kind not in ('staff_2fa', 'lesson_alert')
         and ($1::text[] is null or o.location_id = any($1::text[]))
         and ($4::text = '' or o.location_id is not null)
         and ($2 = '' or o.location_id = $2) and ($3 = '' or o.channel = $3)
    ),
    who as (
      select distinct on (channel, address, location_id) channel, address, location_id, member_id, lead_id
        from msg where location_id is not null
       order by channel, address, location_id, (member_id is not null) desc, (lead_id is not null) desc, at desc
    ),
    keyed as (
      select w.channel, w.address, w.location_id,
             case when km.id is not null then km.id end as member_id,
             case when km.id is null then w.lead_id end as lead_id,
             case when km.id is not null then coalesce('f:' || km.family_id::text, 'm:' || km.id::text)
                  when w.lead_id is not null then 'l:' || w.lead_id::text
                  else 'a:' || w.channel || ':' || w.address end || '|' || w.location_id as tkey
        from who w
        -- A student at a school this login does not have joins nothing together.
        left join members km on km.id = w.member_id and ($1::text[] is null or km.location_id = any($1::text[]))
    ),
    filed as (
      select x.*, coalesce(k.tkey, 'a:' || x.channel || ':' || x.address || '|') as tkey, k.member_id as person_member, k.lead_id as person_lead
        from msg x
        left join keyed k on k.channel = x.channel and k.address = x.address and k.location_id = x.location_id
    )`;
}

function readChannel(search: URLSearchParams): string {
  const channel = search.get('channel') || '';
  if (channel && channel !== 'email' && channel !== 'sms') throw new CrmError(400, 'bad_channel', 'Channel must be email or sms.');
  return channel;
}

const text = (value: unknown) => value == null || value === '' ? null : String(value);
const oneLine = (value: unknown, max = 140) => {
  const words = String(value || '').replace(/\s+/g, ' ').trim();
  return words.length > max ? words.slice(0, max - 1) + '…' : words;
};

async function listThreads(pool: Sql, actor: Actor, search: URLSearchParams) {
  const side = readSide(search);
  const on = side ? sideView(actor, side, search.get('locationId')) : null;
  const allowed = on ? on.allowed : schoolsFor(actor);
  const locationId = on ? on.one : search.get('locationId') || '';
  if (locationId) {
    assertLocationId(locationId);
    if (allowed && !allowed.includes(locationId)) throw notFound();
  }
  const channel = readChannel(search);
  const view = search.get('view') || '';
  if (view && view !== 'unanswered' && view !== 'unmatched') throw new CrmError(400, 'bad_view', 'View must be unanswered or unmatched.');
  const system = search.get('system') === '1';
  const before = search.get('before') || '';
  if (before && Number.isNaN(Date.parse(before))) throw new CrmError(400, 'bad_before', 'Cursor must be a timestamp.');
  const asked = Number(search.get('limit') || PAGE);
  const limit = Math.min(PAGE_MAX, Math.max(1, Number.isFinite(asked) ? Math.trunc(asked) : PAGE));
  const leadsOn = await featureOn(pool, 'message_leads');

  const rows = (await pool.query(
    `with ${threadsSql(leadsOn)},
     t as (
       select tkey, location_id,
              max(at) filter (where shown) as last_at,
              max(at) filter (where incoming and asks) as asked_at,
              max(at) filter (where answers) as answered_at,
              count(*) filter (where unread)::int as unread,
              bool_or(incoming and asks) as wrote,
              bool_or(incoming and (member_id is not null or lead_id is not null or contact_name is not null)) as known,
              (array_agg(id order by at desc, id) filter (where shown))[1] as last_id,
              (array_agg(contact_name order by at desc) filter (where contact_name is not null))[1] as contact_name,
              (array_agg(contact_relation order by at desc) filter (where contact_name is not null))[1] as contact_relation,
              (array_agg(person_member order by at desc) filter (where person_member is not null))[1] as member_id,
              (array_agg(person_lead order by at desc) filter (where person_lead is not null))[1] as lead_id,
              array_agg(distinct channel) filter (where shown) as channels,
              count(distinct channel || ' ' || address)::int as addresses
         from filed group by tkey, location_id
       having bool_or(shown)
     )
     select t.*, l.channel, l.address, l.incoming, l.body, l.subject, l.status, l.system,
            ${STUDENT} as student, fam.display_name as family_name,
            ${leadsOn ? `(select ${LEAD_NAME('ld')} from leads ld where ld.id = t.lead_id)` : 'null::text'} as lead_name,
            (t.asked_at is not null and (t.answered_at is null or t.answered_at < t.asked_at)) as unanswered,
            (t.wrote and (t.location_id is null or (t.tkey like 'a:%' and not t.known))) as unmatched
       from t
       join filed l on l.id = t.last_id
       left join members m on m.id = t.member_id
       left join families fam on fam.id = m.family_id
      where ($6 = '' or ($6 = 'unanswered' and t.asked_at is not null and (t.answered_at is null or t.answered_at < t.asked_at))
                     or ($6 = 'unmatched' and t.wrote and (t.location_id is null or (t.tkey like 'a:%' and not t.known))))
        and ($7 = '' or t.last_at < $7::timestamptz)
      order by t.last_at desc, t.tkey
      limit $8`,
    [allowed, locationId, channel, on ? on.mark : '', system, view, before, limit + 1],
  )).rows as Record<string, any>[];

  const more = rows.length > limit;
  const page = more ? rows.slice(0, limit) : rows;
  const shown = await shownAddresses(pool, actor, page.map(row => ({ channel: String(row.channel), address: String(row.address) })));
  return {
    status: 200,
    body: {
      threads: page.map(row => {
        const school = text(row.location_id);
        const lead = !row.member_id && row.lead_id ? String(row.lead_id) : null;
        return {
          id: String(row.last_id),
          // The parent who wrote, when we know them. Then the student, the lead, and last the phone or email.
          name: text(row.contact_name) || text(row.student) || text(row.lead_name),
          relation: text(row.contact_relation) || (lead ? 'Lead' : null),
          student: text(row.student),
          memberId: text(row.member_id),
          ...(lead ? { leadId: lead } : {}),
          locationId: school,
          channels: (row.channels || []) as Channel[],
          addresses: Number(row.addresses) || 1,
          last: {
            from: row.incoming ? 'them' as const : 'us' as const,
            channel: row.channel as Channel,
            address: shown(row.channel, String(row.address)),
            // A notice of ours is named by its kind. Its words can carry a private link.
            preview: row.system && !row.incoming && row.system !== 'group' ? noticeName(String(row.system))
              : oneLine(textShown(actor, school, row.channel === 'email' && row.subject && !row.body ? row.subject : row.body)),
            ...(row.system ? { system: true } : {}),
            subject: row.channel === 'email' && row.subject ? oneLine(textShown(actor, school, row.subject), 120) : null,
            status: String(row.status),
            at: row.last_at,
          },
          unanswered: row.unanswered === true,
          ...(row.unanswered ? { askedAt: row.asked_at } : {}),
          ...(row.unmatched ? { unmatched: true } : {}),
          unread: Number(row.unread) || 0,
        };
      }),
      nextBefore: more ? page[page.length - 1].last_at : null,
    },
  };
}

/** The phones and emails of the thread this message is in. One with no school is only itself. */
async function threadOf(pool: Sql, anchor: Anchor, leadsOn: boolean): Promise<{ channel: Channel; address: string }[]> {
  const self = [{ channel: anchor.channel, address: anchor.address }];
  if (!anchor.locationId) return self;
  const rows = (await pool.query(
    `with ${threadsSql(leadsOn)}
     select k.channel, k.address from keyed k
      where k.tkey = (select mine.tkey from keyed mine where mine.channel = $6 and mine.address = $7 and mine.location_id = $2)
      order by k.channel desc, k.address limit ${ADDRESS_MAX}`,
    [anchor.allowed, anchor.locationId, '', '', true, anchor.channel, anchor.address],
  )).rows as { channel: Channel; address: string }[];
  return rows.some(row => row.channel === anchor.channel && row.address === anchor.address) ? rows : self;
}

/** A receipt, a reminder, a confirmation: named by its kind. The words are never shown. */
const NOTICE: Record<string, string> = {
  receipt: 'Payment receipt', payment_failed: 'Payment failed notice', booking_confirmation: 'Booking confirmation',
  trial_confirmation: 'First class confirmation', class_reminder: 'Class reminder', dunning_notice: 'Payment reminder',
  camp_confirmation: 'Camp booking confirmation', party_confirmation: 'Party booking confirmation', waiver_request: 'Waiver request',
  registration_moved: 'Sign-up moved', retention_checkin: 'Check-in message', class_change: 'Class change notice', automation: 'Automation message',
};
const noticeName = (kind: string) => NOTICE[kind] || kind.replace(/_/g, ' ').replace(/^./, first => first.toUpperCase());

/** Who pressed send, for rows that did not keep it: the audit line of that send, or of a reply written just before. */
async function sendersFor(pool: Sql, rows: Record<string, any>[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const need = rows.filter(row => row.staff && !row.by);
  if (!need.length) return out;
  const sends = [...new Set(need.map(row => String(row.send || '')).filter(isUuid))];
  const ids = rows.map(row => String(row.id).replace(/^\w+_/, '')).filter(isUuid);
  const lines = (await pool.query(
    `select actor_email, action, entity_id::text as entity_id, at from audit_log
      where actor_email is not null
        and ((entity_type = 'staff_message' and action in ('staff_message_send', 'staff_message_typed') and entity_id = any($1::uuid[]))
          or (entity_type = 'conversation' and action = 'staff_message_reply' and entity_id = any($2::uuid[])))`,
    [sends, ids],
  ).catch(() => ({ rows: [] as Record<string, any>[] }))).rows;
  const bySend = new Map(lines.filter(line => line.action !== 'staff_message_reply').map(line => [String(line.entity_id), String(line.actor_email)]));
  const replies = lines.filter(line => line.action === 'staff_message_reply').map(line => ({ by: String(line.actor_email), at: new Date(line.at).getTime() }));
  for (const row of need) {
    const known = bySend.get(String(row.send));
    if (known) { out.set(String(row.id), known); continue; }
    // A reply is written to the audit log just before it goes out. Two minutes covers a slow send, and nothing looser is trusted.
    const sent = new Date(row.at).getTime();
    const near = replies.filter(line => line.at <= sent + 5_000 && line.at >= sent - 120_000).sort((a, b) => Math.abs(a.at - sent) - Math.abs(b.at - sent))[0];
    if (near) out.set(String(row.id), near.by);
  }
  return out;
}

async function staffNames(pool: Sql, emails: string[]): Promise<Map<string, string>> {
  const asked = [...new Set(emails.map(email => email.toLowerCase()))];
  if (!asked.length) return new Map();
  const rows = (await pool.query(`select lower(email) as email, name from staff_users where lower(email) = any($1::text[])`, [asked])
    .catch(() => ({ rows: [] as Record<string, any>[] }))).rows;
  return new Map(rows.filter(row => String(row.name || '').trim()).map(row => [String(row.email), String(row.name).trim()]));
}

async function readThread(pool: Sql, actor: Actor, id: string, env: OutboundEnv, search: URLSearchParams) {
  const side = readSide(search);
  const anchor = await loadAnchor(pool, actor, id, side && sideView(actor, side, search.get('locationId')));
  const leadsOn = await featureOn(pool, 'message_leads');
  const people = await threadOf(pool, anchor, leadsOn);
  const rows = (await pool.query(
    `with grp as (
       select ${SEND} as send, count(distinct coalesce(o.member_id::text, ${leadsOn ? 'o.lead_id' : 'null::uuid'}::text, lower(o.payload->>'to')))::int as people
         from outbound_message_log o where ${STAFF} group by 1
     )
     select * from (
       select 'in_' || i.id as id, true as incoming, i.channel, lower(i.from_address) as address, i.contact_name, i.subject, i.body, null as pictured,
              'received' as status, i.received_at as at, null as kind, false as staff, null as send, null as by, null as typed, 1 as people,
              i.read_at is null as unread, not ${SYSTEM_IN('i')} as asks, i.keyword
         from inbound_messages i
        where (i.channel, lower(i.from_address)) in (select * from unnest($1::text[], $2::text[]))
          and i.location_id is not distinct from $3 and ($4::text = '' or ${unfiledOnSide('i', '$4')})
       union all
       select 'out_' || o.id, false, o.channel, lower(o.payload->>'to'), null, o.payload->>'subject',
              case when ${STAFF} then coalesce(o.payload->>'text', o.preview) end,
              case when ${STAFF} then o.payload->>'pictured' end,
              case when o.status = 'sent' and o.reason = '${HELD_BY_MAIL_SERVICE}' then 'held' else o.status end, o.created_at,
              case when ${STAFF} then null else o.kind end, ${STAFF}, ${SEND}, o.payload->>'by', o.payload->>'typed', coalesce(g.people, 1),
              false, false, null
         from outbound_message_log o
         left join grp g on ${STAFF} and g.send = ${SEND}
        where o.payload ? 'to' and o.kind not in ('staff_2fa', 'lesson_alert')
          and (o.channel, lower(o.payload->>'to')) in (select * from unnest($1::text[], $2::text[]))
          and o.location_id is not distinct from $3 and $4::text = ''
     ) t order by at desc, id limit ${THREAD_MAX}`,
    [people.map(one => one.channel), people.map(one => one.address), anchor.locationId, anchor.mark],
  )).rows.reverse() as Record<string, any>[];

  const shown = await shownAddresses(pool, actor, people);
  const senders = await sendersFor(pool, rows);
  const names = await staffNames(pool, rows.map(row => String(row.by || senders.get(String(row.id)) || '')).filter(Boolean));
  const school = anchor.locationId;
  const messages = rows.map(row => {
    const by = text(row.by) || senders.get(String(row.id)) || null;
    const group = row.staff && Number(row.people) > 1;
    // What kind of message this is. `received` and `personal` are people. The other three are system messages:
    // `auto` came in with nobody behind it, `notice` is ours by a rule, `group` is one send to many. Only `personal` answers.
    const sort = row.incoming ? (row.asks ? 'received' : 'auto') : !row.staff ? 'notice' : group ? 'group' : 'personal';
    return {
      id: String(row.id),
      direction: row.incoming ? 'received' as const : 'sent' as const,
      sort,
      channel: row.channel as Channel,
      address: shown(row.channel, String(row.address)),
      ...(row.contact_name ? { from: String(row.contact_name) } : {}),
      subject: textShown(actor, school, text(row.subject)),
      body: sort === 'notice' ? null : textShown(actor, school, text(row.body)),
      ...(row.pictured ? { pictured: textShown(actor, school, String(row.pictured)) } : {}),
      ...(sort === 'notice' ? { notice: noticeName(String(row.kind || 'message')) } : {}),
      ...(sort === 'auto' ? { notice: row.keyword && row.keyword !== 'none' ? `${String(row.keyword).toUpperCase()} keyword` : 'Automatic reply or delivery notice' } : {}),
      ...(sort !== 'received' && sort !== 'personal' ? { system: true } : {}),
      ...(group ? { people: Number(row.people) } : {}),
      ...(by ? { by: names.get(by.toLowerCase()) || by } : {}),
      ...(row.typed && shown(row.channel, String(row.address)) === String(row.address) ? { typed: String(row.typed) } : {}),
      status: String(row.status),
      at: row.at,
    };
  });

  // Each phone or email, as the reply box of conversations.ts needs it. Its id is the newest message with it.
  const addresses = [];
  for (const one of people) {
    const mine = rows.filter(row => row.channel === one.channel && row.address === one.address);
    if (!mine.length) continue;
    const wrote = mine.filter(row => row.incoming);
    // A message of theirs when there is one: saying who an unknown sender is starts from what they sent.
    const newest = String((wrote[wrote.length - 1] || mine[mine.length - 1]).id);
    addresses.push({
      ...await conversationFor(pool, actor, { ...anchor, channel: one.channel, address: one.address }, newest, env),
      wroteAt: wrote.length ? wrote[wrote.length - 1].at : null,
    });
  }
  const asked = rows.filter(row => row.incoming && row.asks).pop();
  const answered = rows.filter(row => row.staff && Number(row.people) <= 1 && row.status === 'sent').pop();
  const lastIn = rows.filter(row => row.incoming && row.asks).pop();
  const lastOurs = rows.filter(row => row.staff && Number(row.people) <= 1).pop();
  // The reply goes to whoever wrote last. When nobody wrote yet, to where we last wrote.
  const to = lastIn || lastOurs || rows[rows.length - 1];
  const first = addresses.find(one => to && one.channel === to.channel && String(to.address) === (people.find(p => shown(p.channel, p.address) === one.address && p.channel === one.channel)?.address))
    || addresses.find(one => one.channel === anchor.channel && one.address === shown(anchor.channel, anchor.address)) || addresses[0];
  const named = addresses.find(one => one.name) || addresses.find(one => one.student) || addresses[0];
  return {
    status: 200,
    body: {
      thread: {
        id,
        name: named?.name || named?.student || null,
        relation: named?.relation || null,
        student: addresses.find(one => one.student)?.student || null,
        memberId: addresses.find(one => one.memberId)?.memberId || null,
        ...(addresses.find(one => one.leadId) ? { leadId: addresses.find(one => one.leadId)!.leadId } : {}),
        locationId: school,
        addresses,
        replyTo: first ? first.id : null,
        unanswered: !!asked && (!answered || new Date(answered.at) < new Date(asked.at)),
        unread: rows.filter(row => row.unread).length,
        system: messages.filter(row => row.system).length,
      },
      messages,
    },
  };
}

async function readAll(pool: Sql, actor: Actor, id: string, body: Record<string, unknown>) {
  // Only what this side showed becomes read, as in conversations.ts.
  const side = sideOf(body.side);
  const anchor = await loadAnchor(pool, actor, id, side && sideView(actor, side));
  for (const one of await threadOf(pool, anchor, await featureOn(pool, 'message_leads'))) {
    await markRead(pool, { ...anchor, channel: one.channel, address: one.address });
  }
  return { status: 200, body: { read: true } };
}

type Input = {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  env: OutboundEnv;
  pool: Sql;
};

export async function handleMessagePeople(input: Input): Promise<{ status: number; body: unknown }> {
  const { actor, pool, parts } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  schoolsFor(actor);
  const id = parts[3];
  if (!id) return listThreads(pool, actor, input.search);
  if (input.method === 'GET') return readThread(pool, actor, id, input.env, input.search);
  return readAll(pool, actor, id, input.body);
}
