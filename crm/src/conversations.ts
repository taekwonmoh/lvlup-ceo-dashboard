/**
 * Two-way texts and emails, one conversation per phone or email at a school.
 *
 * GET  /v1/messages/conversations?locationId=&channel=   people who wrote to us
 * GET  /v1/messages/conversations/:id                    both sides, oldest first
 * POST /v1/messages/conversations/:id/read
 * POST /v1/messages/conversations/:id/reply    { body, sendId }
 * POST /v1/messages/conversations/:id/school   { locationId }   unmatched only; `waiting` texts still need one
 *
 * :id is any message in the conversation (in_<uuid> or out_<uuid>). The address
 * comes from that stored message, so the browser cannot name a new one, and phone
 * numbers stay out of URLs. A reply goes to that one address: when a parent in one
 * home writes, the other home does not get the answer.
 *
 * Staff see their own schools. A message with no school yet is for an owner, or for
 * staff whose own schools are every school. To anyone else it does not exist.
 */
import { assertLocationId, listsEverySchool } from './automations.ts';
import { platformRoleOf, textShown, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { sentTo } from './inbound-match.ts';
import { renderStaffMessage } from './message-merge.ts';
import { deliverOutbound, outboundIdempotencyKey, recipientKey, type OutboundDeps, type OutboundEnv } from './outbound.ts';
import { isUuid, type Sql } from './query.ts';
import { SCHOOL_SENDERS } from './school-senders.ts';
import { assertCanDeliver, audit, channelLive, depsFor, HELD_MESSAGE, readBody, readSendId, STAFF_MESSAGE_KEY, type Channel } from './staff-messages.ts';

const LIST_MAX = 200;
/** `allowed` is the reader's own schools, or null for every school. */
type Anchor = { channel: Channel; address: string; locationId: string | null; allowed: string[] | null };

export function isConversationPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'messages' || parts[2] !== 'conversations') return false;
  if (parts.length <= 4) return method === 'GET';
  return parts.length === 5 && method === 'POST' && ['read', 'reply', 'school'].includes(parts[4]);
}

/** Null means every school, and messages that have none yet. */
function schoolsFor(actor: Actor): string[] | null {
  const role = platformRoleOf(actor);
  if (role === 'family') throw new CrmError(404, 'not_found', 'Not found.');
  return role === 'owner' || listsEverySchool(actor.locationIds) ? null : actor.locationIds;
}

const notFound = () => new CrmError(404, 'not_found', 'Not found.');

async function loadAnchor(pool: Sql, actor: Actor, id: string): Promise<Anchor> {
  const allowed = schoolsFor(actor);
  const [, side, uuid] = /^(in|out)_(.+)$/.exec(id || '') || [];
  if (!uuid || !isUuid(uuid)) throw notFound();
  const row = (await pool.query(
    side === 'in'
      ? `select channel, lower(from_address) as address, location_id from inbound_messages where id = $1`
      : `select channel, lower(payload->>'to') as address, location_id from outbound_message_log where id = $1 and payload ? 'to'`,
    [uuid],
  )).rows[0] as Record<string, unknown> | undefined;
  if (!row) throw notFound();
  const locationId = row.location_id == null ? null : String(row.location_id);
  if (allowed && (!locationId || !allowed.includes(locationId))) throw notFound();
  return { channel: row.channel === 'sms' ? 'sms' : 'email', address: String(row.address), locationId, allowed };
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
    locationId: text(row.location_id),
    optedOut: row.opted_out === true,
  };
}

async function listConversations(pool: Sql, actor: Actor, search: URLSearchParams) {
  const allowed = schoolsFor(actor);
  const locationId = search.get('locationId') || '';
  const channel = search.get('channel') || '';
  if (locationId) {
    assertLocationId(locationId);
    if (allowed && !allowed.includes(locationId)) throw notFound();
  }
  if (channel && channel !== 'email' && channel !== 'sms') throw new CrmError(400, 'bad_channel', 'Channel must be email or sms.');
  const rows = (await pool.query(
    `with latest as (
       select distinct on (i.channel, lower(i.from_address), i.location_id)
              i.id, i.channel, lower(i.from_address) as address, i.location_id, i.body, i.subject, i.received_at,
              i.member_id, i.contact_name, i.contact_relation,
              count(*) filter (where i.read_at is null)
                over (partition by i.channel, lower(i.from_address), i.location_id)::int as unread
         from inbound_messages i
        where ($1::text[] is null or i.location_id = any($1::text[]))
          and ($2 = '' or i.location_id = $2) and ($3 = '' or i.channel = $3)
        order by i.channel, lower(i.from_address), i.location_id, i.received_at desc, i.id
     )
     select l.*, ${STUDENT} as student, m.location_id as student_school, o.body as out_body, o.created_at as out_at,
            exists (select 1 from message_suppressions s where s.channel = l.channel and s.address = l.address) as opted_out
       from latest l
       left join members m on m.id = l.member_id
       left join lateral (
         select coalesce(x.payload->>'text', x.preview) as body, x.created_at
           from outbound_message_log x
          where x.channel = l.channel and lower(x.payload->>'to') = l.address and x.location_id is not distinct from l.location_id
            and x.status = 'sent' and x.idempotency_key like '${STAFF_MESSAGE_KEY}:%'
          order by x.created_at desc limit 1
       ) o on true
      order by greatest(l.received_at, coalesce(o.created_at, l.received_at)) desc
      limit ${LIST_MAX}`,
    [allowed, locationId, channel],
  )).rows as Record<string, unknown>[];
  return {
    status: 200,
    body: {
      conversations: rows.map(row => {
        const answered = row.out_at != null && new Date(row.out_at as string) > new Date(row.received_at as string);
        return {
          ...view(row, allowed),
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
  const row = (await pool.query(
    `select $1::text as channel, $2::text as address, $3::text as location_id, p.member_id, p.contact_name, p.contact_relation,
            ${STUDENT} as student, m.location_id as student_school,
            exists (select 1 from message_suppressions s where s.channel = $1 and s.address = $2) as opted_out
       from (select 1) one
       left join lateral (
         select member_id, contact_name, contact_relation from (
           select i.member_id, i.contact_name, i.contact_relation, i.received_at as at from inbound_messages i
            where i.channel = $1 and lower(i.from_address) = $2 and i.location_id is not distinct from $3
           union all
           select o.member_id, null, null, o.created_at from outbound_message_log o
            where o.channel = $1 and lower(o.payload->>'to') = $2 and o.location_id is not distinct from $3
         ) seen
         order by (contact_name is not null) desc, (member_id is not null) desc, at desc limit 1
       ) p on true
       left join members m on m.id = p.member_id`,
    [anchor.channel, anchor.address, anchor.locationId],
  )).rows[0] as Record<string, unknown>;
  return view(row, anchor.allowed);
}

async function readConversation(pool: Sql, actor: Actor, id: string, env: OutboundEnv) {
  const anchor = await loadAnchor(pool, actor, id);
  // A system message can carry a private link, so only its kind is shown.
  const rows = (await pool.query(
    `select * from (
       select 'in_' || i.id as id, 'received' as direction, null as kind, i.subject, i.body, 'received' as status, i.received_at as at
         from inbound_messages i
        where i.channel = $1 and lower(i.from_address) = $2 and i.location_id is not distinct from $3
       union all
       select 'out_' || o.id, 'sent', case when o.idempotency_key like '${STAFF_MESSAGE_KEY}:%' then null else o.kind end,
              o.payload->>'subject',
              case when o.idempotency_key like '${STAFF_MESSAGE_KEY}:%' then coalesce(o.payload->>'text', o.preview) end,
              o.status, o.created_at
         from outbound_message_log o
        where o.channel = $1 and lower(o.payload->>'to') = $2 and o.location_id is not distinct from $3
     ) t order by at desc, id limit ${LIST_MAX}`,
    [anchor.channel, anchor.address, anchor.locationId],
  )).rows as Record<string, unknown>[];
  return {
    status: 200,
    body: {
      conversation: { id, ...await describe(pool, anchor), deliveryOn: channelLive(env, anchor.channel) },
      messages: rows.reverse().map(row => ({
        ...row, subject: textShown(actor, anchor.locationId, row.subject), body: textShown(actor, anchor.locationId, row.body),
      })),
    },
  };
}

async function markRead(pool: Sql, anchor: Anchor): Promise<void> {
  await pool.query(
    `update inbound_messages set read_at = now()
      where channel = $1 and lower(from_address) = $2 and location_id is not distinct from $3 and read_at is null`,
    [anchor.channel, anchor.address, anchor.locationId],
  );
}

async function reply(input: Input, actor: Actor, id: string) {
  const { pool, env } = input;
  const now = input.now || new Date();
  const anchor = await loadAnchor(pool, actor, id);
  const body = readBody(input.body.body, anchor.channel);
  const sendId = readSendId(input.body.sendId);
  if (!anchor.locationId) throw new CrmError(409, 'needs_school', 'Choose a school for this conversation first.');
  assertCanDeliver(env, anchor.channel, now);
  // The reply is kept with the student it is about, at whatever school that is. A name tag
  // fills in only for a student this login can open.
  const who = await describe(pool, { ...anchor, allowed: null });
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

  await audit(pool, actor, 'staff_message_reply', 'conversation', id.replace(/^\w+_/, ''));
  const result = await deliverOutbound(env, {
    kind: 'broadcast',
    channel: anchor.channel,
    locationId: anchor.locationId,
    to: anchor.address,
    idempotencyKey: outboundIdempotencyKey(STAFF_MESSAGE_KEY, recipientKey(anchor.address), sendId),
    memberId: who.memberId,
    fields: {},
    renderedOverride: { subject, text: rendered.text, textBody: rendered.text },
    recordText: true,
    now,
  }, depsFor(pool, env, input.deps));
  const already = result.status === 'duplicate' && result.reason === 'sent';
  if (!result.sent && !already) throw new CrmError(502, 'send_failed', 'The reply did not send.');
  await markRead(pool, anchor);
  return { status: 200, body: { status: already ? 'already_sent' : 'sent', to: [anchor.address], sent: result.sent } };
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
  if (input.method === 'GET') return readConversation(pool, actor, id, input.env);
  if (parts[4] === 'reply') return reply(input, actor, id);
  if (parts[4] === 'school') return chooseSchool(input, actor, id);
  await markRead(pool, await loadAnchor(pool, actor, id));
  return { status: 200, body: { read: true } };
}
