/**
 * Two-way texts and emails, one conversation per phone or email at a school.
 *
 * GET  /v1/messages/conversations?locationId=&channel=   people who wrote to us
 * GET  /v1/messages/conversations/:id                    both sides, oldest first
 * POST /v1/messages/conversations/:id/read
 * POST /v1/messages/conversations/:id/reply    { body, sendId, afterHours? }
 * POST /v1/messages/conversations/:id/school   { locationId }   unmatched only; `waiting` texts still need one
 *
 * :id is any message in the conversation (in_<uuid> or out_<uuid>). The address
 * comes from that stored message, so the browser cannot name a new one, and phone
 * numbers stay out of URLs. A reply goes to that one address: when a parent in one
 * home writes, the other home does not get the answer.
 *
 * A text reply is refused during quiet hours. An owner is told `details.sendAnyway` with that refusal
 * when this number texted this school in the last 24 hours and has not opted out. The same reply with
 * `afterHours: true` then goes out now. The server checks all of it again on that second call, and
 * anyone else who sends `afterHours` is refused as before. The audit log and the send log keep who did it.
 *
 * Staff see their own schools. A message with no school yet is for an owner, or for
 * staff whose own schools are every school. To anyone else it does not exist.
 *
 * The phone or email of a private lesson instructor is private, so most logins see only whose it is.
 *
 * The three reads and `read` can also name a side, LVLUP or Go Ninja. Then only that brand's
 * schools are there, and the texts with no school that were sent to that brand's number. An
 * email with no school does not say which brand it was for, so no side has it.
 *
 * While the `message_leads` switch is on, a conversation with a lead says so: `relation` is Lead,
 * `leadId` is the lead, and the name is the lead's also before they have written back.
 */
import { assertLocationId, listsEverySchool } from './automations.ts';
import { canSeeLocation, platformRoleOf, textShown, type Actor } from './auth.ts';
import { readSide, SIDE_LOCATIONS, sideOf, sideSchools, type Side } from './brand-side.ts';
import { emailWithPictures, picturesFor } from './email-pictures.ts';
import { featureOn } from './feature-flags.ts';
import { CrmError } from './errors.ts';
import { sentTo } from './inbound-match.ts';
import { LEAD_NAME } from './lead-messages.ts';
import { shownAddresses } from './lesson-alert-admin.ts';
import { renderStaffMessage } from './message-merge.ts';
import { deliverOutbound, outboundIdempotencyKey, recipientKey, type OutboundDeps, type OutboundEnv } from './outbound.ts';
import { newsletterStudioOn } from './newsletter-flag.ts';
import { newsletterState, resumeNewsletters, stopNewsletters } from './newsletter-optouts.ts';
import { HELD_BY_MAIL_SERVICE } from './outbound-log.ts';
import { isUuid, type Sql } from './query.ts';
import { SCHOOL_SENDERS } from './school-senders.ts';
import { canEnroll } from './scope.ts';
import { assertCanDeliver, audit, channelLive, depsFor, HELD_MESSAGE, quietNow, quietRefusal, readBody, readSendId, STAFF_MESSAGE_KEY, type Channel } from './staff-messages.ts';

const LIST_MAX = 200;
/**
 * `allowed` is the reader's own schools, or null for every school. `mark` is set only for a
 * conversation with no school on a side: the ending of the texts that belong to that side.
 */
export type Anchor = { channel: Channel; address: string; locationId: string | null; allowed: string[] | null; mark: string };

export function isConversationPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'messages' || parts[2] !== 'conversations') return false;
  if (parts.length <= 4) return method === 'GET';
  return parts.length === 5 && method === 'POST' && ['read', 'reply', 'school', 'newsletters', 'person'].includes(parts[4]);
}

/** Null means every school, and messages that have none yet. */
function schoolsFor(actor: Actor): string[] | null {
  const role = platformRoleOf(actor);
  if (role === 'family') throw new CrmError(404, 'not_found', 'Not found.');
  return role === 'owner' || listsEverySchool(actor.locationIds) ? null : actor.locationIds;
}

const notFound = () => new CrmError(404, 'not_found', 'Not found.');

/**
 * What one side of the CRM shows: this login's schools on it, and the one that was asked for,
 * or ''. `mark` ends every text with no school that was sent to that side's number. It is empty
 * when one school was asked for, or when this login may not see such texts.
 */
type SideView = { allowed: string[]; one: string; mark: string };
export function sideView(actor: Actor, side: Side, locationId?: string | null): SideView {
  const one = locationId && locationId !== 'all' ? sideSchools(actor, side, locationId)[0] : '';
  return { allowed: sideSchools(actor, side), one, mark: !one && schoolsFor(actor) === null ? sentTo([...SIDE_LOCATIONS[side]]) : '' };
}

/** SQL: a text with no school that was sent to the number of this side. */
export const unfiledOnSide = (row: string, mark: string) =>
  `(${mark}::text <> '' and ${row}.location_id is null and ${row}.channel = 'sms' and right(${row}.body, char_length(${mark}::text)) = ${mark}::text)`;

export async function loadAnchor(pool: Sql, actor: Actor, id: string, on: SideView | null = null): Promise<Anchor> {
  const allowed = on ? on.allowed : schoolsFor(actor);
  const [, side, uuid] = /^(in|out)_(.+)$/.exec(id || '') || [];
  if (!uuid || !isUuid(uuid)) throw notFound();
  const row = (await pool.query(
    side === 'in'
      ? `select channel, lower(from_address) as address, location_id, body from inbound_messages where id = $1`
      : `select channel, lower(payload->>'to') as address, location_id, null as body from outbound_message_log where id = $1 and payload ? 'to'`,
    [uuid],
  )).rows[0] as Record<string, unknown> | undefined;
  if (!row) throw notFound();
  const locationId = row.location_id == null ? null : String(row.location_id);
  const mark = on?.mark && !locationId && row.channel === 'sms' && String(row.body || '').endsWith(on.mark) ? on.mark : '';
  if (!mark && allowed && (!locationId || !allowed.includes(locationId))) throw notFound();
  if (on?.one && locationId !== on.one) throw notFound();
  return { channel: row.channel === 'sms' ? 'sms' : 'email', address: String(row.address), locationId, allowed, mark };
}

const STUDENT = `nullif(btrim(concat_ws(' ', coalesce(nullif(btrim(m.preferred_name), ''), m.first_name), m.last_name)), '')`;

/** Someone from another school can write here. Their name shows, but not a student this login cannot open. */
function view(row: Record<string, unknown>, allowed: string[] | null) {
  const text = (value: unknown) => value == null || value === '' ? null : String(value);
  const opens = !allowed || allowed.includes(String(row.student_school));
  return {
    channel: row.channel as Channel,
    address: String(row.address),
    name: text(row.contact_name),
    relation: text(row.contact_relation),
    memberId: opens ? text(row.member_id) : null,
    student: opens ? text(row.student) : null,
    ...(row.lead_id ? { leadId: String(row.lead_id) } : {}),
    locationId: text(row.location_id),
    optedOut: row.stopped != null,
    /** Held back because the address does not work. Nobody asked for that. */
    ...(row.stopped === 'bounced' ? { bounced: true } : {}),
  };
}

async function listConversations(pool: Sql, actor: Actor, search: URLSearchParams) {
  const side = readSide(search);
  const on = side ? sideView(actor, side, search.get('locationId')) : null;
  const allowed = on ? on.allowed : schoolsFor(actor);
  const locationId = on ? on.one : search.get('locationId') || '';
  const channel = search.get('channel') || '';
  if (locationId) {
    assertLocationId(locationId);
    if (allowed && !allowed.includes(locationId)) throw notFound();
  }
  if (channel && channel !== 'email' && channel !== 'sms') throw new CrmError(400, 'bad_channel', 'Channel must be email or sms.');
  const leadsOn = await featureOn(pool, 'message_leads');
  const rows = (await pool.query(
    `with latest as (
       select distinct on (i.channel, lower(i.from_address), i.location_id)
              i.id, i.channel, lower(i.from_address) as address, i.location_id, i.body, i.subject, i.received_at,
              i.member_id, i.contact_name, i.contact_relation,${leadsOn ? ' i.lead_id,' : ''}
              count(*) filter (where i.read_at is null)
                over (partition by i.channel, lower(i.from_address), i.location_id)::int as unread
         from inbound_messages i
        where ($1::text[] is null or i.location_id = any($1::text[]) or ${unfiledOnSide('i', '$4')})
          and ($2 = '' or i.location_id = $2) and ($3 = '' or i.channel = $3)
        order by i.channel, lower(i.from_address), i.location_id, i.received_at desc, i.id
     )
     select l.*, ${STUDENT} as student, m.location_id as student_school, o.body as out_body, o.created_at as out_at,
            (select s.reason from message_suppressions s where s.channel = l.channel and s.address = l.address) as stopped
       from latest l
       left join members m on m.id = l.member_id
       left join lateral (
         select coalesce(x.payload->>'text', x.preview) as body, x.created_at
           from outbound_message_log x
          where x.channel = l.channel and lower(x.payload->>'to') = l.address and x.location_id is not distinct from l.location_id
            and x.status = 'sent' and x.idempotency_key like '${STAFF_MESSAGE_KEY}:%'
            and ($4::text = '' or x.location_id is not null)
          order by x.created_at desc limit 1
       ) o on true
      order by greatest(l.received_at, coalesce(o.created_at, l.received_at)) desc
      limit ${LIST_MAX}`,
    [allowed, locationId, channel, on ? on.mark : ''],
  )).rows as Record<string, unknown>[];
  const shown = await shownAddresses(pool, actor, rows.map(row => ({ channel: String(row.channel), address: String(row.address) })));
  return {
    status: 200,
    body: {
      conversations: rows.map(row => {
        const answered = row.out_at != null && new Date(row.out_at as string) > new Date(row.received_at as string);
        return {
          ...view(row, allowed), address: shown(row.channel, String(row.address)),
          id: `in_${row.id}`,
          subject: row.subject == null ? null : textShown(actor, String(row.location_id), String(row.subject)),
          preview: textShown(actor, row.location_id == null ? null : String(row.location_id), String((answered ? row.out_body : row.body) || '')).replace(/\s+/g, ' ').trim().slice(0, 140),
          lastFrom: answered ? 'us' : 'them',
          at: answered ? row.out_at : row.received_at,
          unread: Number(row.unread) || 0,
        };
      }),
    },
  };
}

async function describe(pool: Sql, anchor: Anchor) {
  // The lead columns are there once migration 286 has run. The switch says so.
  const leadsOn = await featureOn(pool, 'message_leads');
  const row = (await pool.query(
    `select $1::text as channel, $2::text as address, $3::text as location_id, p.member_id, p.contact_name, p.contact_relation, p.lead_id,
            ${STUDENT} as student, m.location_id as student_school,
            (select s.reason from message_suppressions s where s.channel = $1 and s.address = $2) as stopped
       from (select 1) one
       left join lateral (
         select member_id, contact_name, contact_relation, lead_id from (
           select i.member_id, i.contact_name, i.contact_relation, ${leadsOn ? 'i.lead_id' : 'null::uuid'} as lead_id, i.received_at as at from inbound_messages i
            where i.channel = $1 and lower(i.from_address) = $2 and i.location_id is not distinct from $3
              and ($4::text = '' or ${unfiledOnSide('i', '$4')})
           union all
           select o.member_id, ${leadsOn ? `(select ${LEAD_NAME('ol')} from leads ol where ol.id = o.lead_id), case when o.lead_id is not null then 'Lead' end, o.lead_id` : 'null, null, null::uuid'}, o.created_at from outbound_message_log o
            where o.channel = $1 and lower(o.payload->>'to') = $2 and o.location_id is not distinct from $3 and $4::text = ''
         ) seen
         order by (contact_name is not null) desc, (member_id is not null) desc, at desc limit 1
       ) p on true
       left join members m on m.id = p.member_id`,
    [anchor.channel, anchor.address, anchor.locationId, anchor.mark],
  )).rows[0] as Record<string, unknown>;
  return view(row, anchor.allowed);
}

async function readConversation(pool: Sql, actor: Actor, id: string, env: OutboundEnv, search: URLSearchParams) {
  const side = readSide(search);
  const anchor = await loadAnchor(pool, actor, id, side && sideView(actor, side, search.get('locationId')));
  // A system message can carry a private link, so only its kind is shown.
  const rows = (await pool.query(
    `select * from (
       select 'in_' || i.id as id, 'received' as direction, null as kind, i.subject, i.body, null as pictured, 'received' as status, i.received_at as at
         from inbound_messages i
        where i.channel = $1 and lower(i.from_address) = $2 and i.location_id is not distinct from $3
          and ($4::text = '' or ${unfiledOnSide('i', '$4')})
       union all
       select 'out_' || o.id, 'sent', case when o.idempotency_key like '${STAFF_MESSAGE_KEY}:%' then null else o.kind end,
              o.payload->>'subject',
              case when o.idempotency_key like '${STAFF_MESSAGE_KEY}:%' then coalesce(o.payload->>'text', o.preview) end,
              case when o.idempotency_key like '${STAFF_MESSAGE_KEY}:%' then o.payload->>'pictured' end,
              case when o.status = 'sent' and o.reason = '${HELD_BY_MAIL_SERVICE}' then 'held' else o.status end, o.created_at
         from outbound_message_log o
        where o.channel = $1 and lower(o.payload->>'to') = $2 and o.location_id is not distinct from $3 and $4::text = ''
     ) t order by at desc, id limit ${LIST_MAX}`,
    [anchor.channel, anchor.address, anchor.locationId, anchor.mark],
  )).rows as Record<string, unknown>[];
  return {
    status: 200,
    body: {
      conversation: await conversationFor(pool, actor, anchor, id, env),
      messages: rows.reverse().map(({ pictured, ...row }) => ({
        ...row, ...(pictured ? { pictured: textShown(actor, anchor.locationId, String(pictured)) } : {}), subject: textShown(actor, anchor.locationId, row.subject), body: textShown(actor, anchor.locationId, row.body),
      })),
    },
  };
}

/** Who one phone or email at a school is, as the reply box needs it. `id` is any message of theirs this login may read. */
export async function conversationFor(pool: Sql, actor: Actor, anchor: Anchor, id: string, env: OutboundEnv) {
  const shown = await shownAddresses(pool, actor, [anchor]);
  return {
    id, ...await describe(pool, anchor), address: shown(anchor.channel, anchor.address), deliveryOn: channelLive(env, anchor.channel),
    ...(anchor.channel === 'email' && await newsletterRowOn(pool) ? { newsletters: await newsletterState(pool, anchor.address) } : {}),
  };
}

export async function markRead(pool: Sql, anchor: Anchor): Promise<void> {
  await pool.query(
    `update inbound_messages i set read_at = now()
      where channel = $1 and lower(from_address) = $2 and location_id is not distinct from $3 and read_at is null
        and ($4::text = '' or ${unfiledOnSide('i', '$4')})`,
    [anchor.channel, anchor.address, anchor.locationId, anchor.mark],
  );
}

/** How long after a family's text an owner may answer it during quiet hours. */
export const AFTER_HOURS_REPLY_HOURS = 24;

/** Whether this number texted this school in the last day. */
async function textedLately(pool: Sql, anchor: Anchor, now: Date): Promise<boolean> {
  return (await pool.query(
    `select 1 from inbound_messages
      where channel = 'sms' and lower(from_address) = $1 and location_id = $2
        and received_at > $3::timestamptz - interval '${AFTER_HOURS_REPLY_HOURS} hours' and received_at <= $3::timestamptz
      limit 1`,
    [anchor.address, anchor.locationId, now.toISOString()],
  )).rows.length > 0;
}

async function reply(input: Input, actor: Actor, id: string) {
  const { pool, env } = input;
  const now = input.now || new Date();
  const anchor = await loadAnchor(pool, actor, id);
  const body = readBody(input.body.body, anchor.channel);
  const sendId = readSendId(input.body.sendId);
  const pictures = await picturesFor(pool, actor.email, anchor.channel, body);
  if (!anchor.locationId) throw new CrmError(409, 'needs_school', 'Choose a school for this conversation first.');
  // The reply is kept with the student it is about, at whatever school that is. A name tag
  // fills in only for a student this login can open.
  const describeWho = () => describe(pool, { ...anchor, allowed: null });
  // Quiet hours: an owner may send this one text anyway, to a number that wrote to this school in the last day.
  // It is offered with the refusal first, and sent only when the same reply comes back with afterHours.
  let early: Awaited<ReturnType<typeof describeWho>> | null = null;
  let afterHoursBy = '';
  if (channelLive(env, anchor.channel) && quietNow(env, anchor.channel, now) && platformRoleOf(actor) === 'owner' && actor.email) {
    early = await describeWho();
    if (!early.optedOut && await textedLately(pool, anchor, now)) {
      if (input.body.afterHours !== true) throw quietRefusal(env, { sendAnyway: true });
      afterHoursBy = actor.email;
    }
  }
  if (!afterHoursBy) assertCanDeliver(env, anchor.channel, now);
  const who = early || await describeWho();
  if (who.bounced) throw new CrmError(409, 'bounced', 'This email address does not work. Ask the family for a new one.');
  if (who.optedOut) throw new CrmError(409, 'opted_out', HELD_MESSAGE.opted_out);

  const person = who.memberId ? (await pool.query(
    `select m.first_name as first, m.preferred_name as preferred, m.last_name as last,
            coalesce((select g.last_name from guardian_families gf join guardians g on g.id = gf.guardian_id
                       where gf.family_id = m.family_id order by case gf.role when 'payer' then 0 else 1 end, g.created_at limit 1),
                     f.display_name) as "familyLast"
       from members m left join families f on f.id = m.family_id
      where m.id = $1 and ($2::text[] is null or m.location_id = any($2::text[]))`,
    [who.memberId, anchor.allowed],
  )).rows[0] : null;
  const rendered = renderStaffMessage(body, person as never);
  if (!rendered.ok) throw new CrmError(409, 'missing_name', HELD_MESSAGE.missing_name);

  let subject = '';
  if (anchor.channel === 'email') {
    const last = (await pool.query(
      `select subject from (
         select subject, received_at as at from inbound_messages
          where channel = 'email' and lower(from_address) = $1 and location_id = $2 and subject is not null
         union all
         select payload->>'subject', created_at from outbound_message_log
          where channel = 'email' and lower(payload->>'to') = $1 and location_id = $2 and payload->>'subject' is not null
       ) s order by at desc limit 1`,
      [anchor.address, anchor.locationId],
    )).rows[0];
    subject = `Re: ${String(last?.subject || 'Your message').replace(/^(\s*re:\s*)+/i, '')}`.slice(0, 200);
  }

  const pictured = pictures && emailWithPictures(rendered.text, pictures);
  const email = pictured && { ...pictured, textBody: pictured.text };
  await audit(pool, actor, 'staff_message_reply', 'conversation', id.replace(/^\w+_/, ''));
  if (afterHoursBy) await audit(pool, actor, 'staff_message_after_hours', 'conversation', id.replace(/^\w+_/, ''));
  const result = await deliverOutbound(env, {
    kind: 'broadcast',
    channel: anchor.channel,
    locationId: anchor.locationId,
    to: anchor.address,
    idempotencyKey: outboundIdempotencyKey(STAFF_MESSAGE_KEY, recipientKey(anchor.address), sendId),
    memberId: who.memberId,
    // A reply to a lead stays with the lead.
    ...(who.leadId && !who.memberId ? { leadId: who.leadId } : {}),
    fields: {},
    renderedOverride: { subject, text: rendered.text, textBody: rendered.text, ...email },
    recordText: true,
    // The login that wrote it, so the thread can say who answered.
    recordNote: { by: actor.email },
    ...(email ? { sendOnce: true } : {}),
    ...(afterHoursBy ? { afterHoursBy } : {}),
    now,
  }, depsFor(pool, env, input.deps));
  const already = result.status === 'duplicate' && result.reason === 'sent';
  if (!result.sent && !already) throw new CrmError(502, 'send_failed', 'The reply did not send.');
  await markRead(pool, anchor);
  const shown = await shownAddresses(pool, actor, [anchor]);
  return { status: 200, body: { status: already ? 'already_sent' : 'sent', to: [shown(anchor.channel, anchor.address)], sent: result.sent } };
}

/**
 * Gives an unmatched sender a school. Their later messages follow it. When they wrote to
 * both numbers, what was sent to the other brand's number waits for a school of its own.
 */
async function chooseSchool(input: Input, actor: Actor, id: string) {
  const locationId = assertLocationId(String(input.body.locationId || ''));
  const anchor = await loadAnchor(input.pool, actor, id);
  if (anchor.locationId) throw new CrmError(409, 'has_school', 'This conversation already has a school.');
  const brand = SCHOOL_SENDERS.find(school => school.id === locationId)?.brand;
  const otherNumber = sentTo(SCHOOL_SENDERS.filter(school => school.brand !== brand).map(school => school.id));
  await input.pool.query(
    `update inbound_messages set location_id = $3
      where channel = $1 and lower(from_address) = $2 and location_id is null
        and (right(body, char_length($4)) <> $4 or not exists (
          select 1 from inbound_messages mine
           where mine.channel = $1 and lower(mine.from_address) = $2 and mine.location_id is null
             and right(mine.body, char_length($4)) <> $4))`,
    [anchor.channel, anchor.address, locationId, otherNumber],
  );
  await audit(input.pool, actor, 'conversation_school', 'conversation', id.replace(/^\w+_/, ''));
  const waiting = (await input.pool.query(
    `select count(*)::int as count from inbound_messages where channel = $1 and lower(from_address) = $2 and location_id is null`,
    [anchor.channel, anchor.address],
  )).rows[0].count as number;
  return { status: 200, body: { locationId, waiting } };
}

/**
 * Staff say who an unknown sender is: one student, or one lead. Behind the `message_attach` switch (migration 288).
 *
 * POST /v1/messages/conversations/:id/person   { memberId } or { leadId }
 *
 * It writes the person on the messages of this conversation that have nobody yet, and nothing else. A message
 * that already belongs to a student or a lead is left alone, and so is one at another school. A conversation with
 * no school yet also gets the person's school, unless it was sent to the other brand's number: that one still
 * waits for a school of its own. The login must be able to open the person. Nothing is sent.
 */
async function attachPerson(input: Input, actor: Actor, id: string) {
  const { pool } = input;
  if (!await featureOn(pool, 'message_attach')) throw notFound();
  const memberId = String(input.body.memberId || '');
  const leadId = String(input.body.leadId || '');
  if ((memberId ? 1 : 0) + (leadId ? 1 : 0) !== 1 || !isUuid(memberId || leadId)) throw new CrmError(400, 'bad_person', 'Choose one student or one lead.');
  const anchor = await loadAnchor(pool, actor, id);
  if (!/^in_/.test(id)) throw new CrmError(409, 'not_incoming', 'Open a message they sent, then say who it is.');
  const person = (await pool.query(
    memberId
      ? // We know which student it is about, not who the sender is to them. So no name, and "Contact".
      `select m.id, m.location_id, null::text as name, 'Contact' as relation from members m where m.id = $1`
      : // The one who writes is the parent, as the matcher names them. The child's name when no parent is on the lead.
      `select l.id, l.location_id, coalesce(nullif(btrim(l.guardian_name), ''), ${LEAD_NAME('l')}) as name, 'Lead' as relation from leads l where l.id = $1 and l.converted_member_id is null`,
    [memberId || leadId],
  )).rows[0] as Record<string, unknown> | undefined;
  if (!person || !canSeeLocation(actor, String(person.location_id))) throw notFound();
  if (leadId && !canEnroll(platformRoleOf(actor))) throw notFound();
  const school = String(person.location_id);
  if (anchor.locationId && anchor.locationId !== school) {
    throw new CrmError(409, 'other_school', 'This conversation is with another school. Choose a person from that school.');
  }
  const brand = SCHOOL_SENDERS.find(one => one.id === school)?.brand;
  const otherNumber = sentTo(SCHOOL_SENDERS.filter(one => one.brand !== brand).map(one => one.id));
  const saved = await pool.query(
    `update inbound_messages i
        set ${memberId ? 'member_id = $4::uuid' : 'lead_id = $4::uuid'},
            contact_name = coalesce(i.contact_name, $5),
            contact_relation = coalesce(i.contact_relation, $6),
            location_id = coalesce(i.location_id, case when right(i.body, char_length($8)) <> $8 or $8 = '' then $7 end)
      where i.channel = $1 and lower(i.from_address) = $2 and i.location_id is not distinct from $3
        and i.member_id is null and i.lead_id is null and i.contact_relation is distinct from 'Instructor'`,
    [anchor.channel, anchor.address, anchor.locationId, memberId || leadId, person.name ?? null, person.relation ?? null, school, otherNumber],
  );
  if (!saved.rowCount) throw new CrmError(409, 'has_person', 'This conversation already belongs to somebody.');
  await audit(pool, actor, memberId ? 'conversation_member' : 'conversation_lead', 'conversation', id.replace(/^\w+_/, ''));
  return { status: 200, body: { attached: saved.rowCount, ...(memberId ? { memberId } : { leadId }), locationId: school } };
}

/**
 * The newsletter row in an email conversation is there only while pictures in emails or the newsletter studio is on.
 * The older `html_newsletter` switch does not count: it was on before this row existed.
 */
const newsletterRowOn = async (pool: Sql): Promise<boolean> => await featureOn(pool, 'email_pictures') || await newsletterStudioOn(pool);

/** Staff turn newsletters off or on for the email of this conversation, when the family asks. Nothing else changes. */
async function setNewsletters(input: Input, actor: Actor, id: string) {
  const { pool } = input;
  if (!await newsletterRowOn(pool)) throw new CrmError(404, 'not_found', 'Not found.');
  const anchor = await loadAnchor(pool, actor, id);
  if (anchor.channel !== 'email') throw new CrmError(400, 'bad_channel', 'Newsletters go out by email only.');
  if (typeof input.body.on !== 'boolean') throw new CrmError(400, 'bad_choice', 'Say if newsletters are on or off.');
  if (!input.body.on) await stopNewsletters(pool, anchor.address, 'staff');
  else if ((await newsletterState(pool, anchor.address))?.by === 'self') throw new CrmError(409, 'said_no_themselves', 'They turned newsletters off in their own sign-in. Only they can turn them on there.');
  else if (!await resumeNewsletters(pool, anchor.address)) throw new CrmError(409, 'said_no_on_form', 'This parent said no on a form, for all their emails. Turn newsletters on from the conversation with their main email.');
  await audit(pool, actor, input.body.on ? 'newsletters_on' : 'newsletters_off', 'conversation', id.replace(/^\w+_/, ''));
  return { status: 200, body: { newsletters: await newsletterState(pool, anchor.address) } };
}

type Input = {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  env: OutboundEnv;
  pool: Sql;
  /** Tests pass fake senders. Production builds them from the Worker secrets. */
  deps?: OutboundDeps;
  now?: Date;
};

export async function handleConversations(input: Input): Promise<{ status: number; body: unknown }> {
  const { actor, pool, parts } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  schoolsFor(actor);
  const id = parts[3];
  if (!id) return listConversations(pool, actor, input.search);
  if (input.method === 'GET') return readConversation(pool, actor, id, input.env, input.search);
  if (parts[4] === 'reply') return reply(input, actor, id);
  if (parts[4] === 'school') return chooseSchool(input, actor, id);
  if (parts[4] === 'newsletters') return setNewsletters(input, actor, id);
  if (parts[4] === 'person') return attachPerson(input, actor, id);
  // Only what this side showed becomes read. The other brand's texts stay unread.
  const side = sideOf(input.body.side);
  await markRead(pool, await loadAnchor(pool, actor, id, side && sideView(actor, side)));
  return { status: 200, body: { read: true } };
}
