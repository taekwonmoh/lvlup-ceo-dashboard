/**
 * Email the participants of one class session or event.
 * Members and visitor guests. Canceled bookings are left out.
 * Booked and attended are separate lists. Preview before send.
 *
 * GET  /v1/schedule/sessions/:id/participants?group=booked|attended
 * POST /v1/schedule/sessions/:id/participants/email
 * GET  /v1/events/:id/participants?group=booked|attended
 * POST /v1/events/:id/participants/email
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { isValidEmail } from './email-send.ts';
import { featureOn } from './feature-flags.ts';
import { isSuppressed, normalizeSuppressionAddress } from './message-suppressions.ts';
import { deliverOutbound, outboundIdempotencyKey, recipientKey, type OutboundDeps, type OutboundEnv } from './outbound.ts';
import { assertUuid, type Sql } from './query.ts';
import { assertCanDeliver, audit, depsFor, readSendId } from './staff-messages.ts';

export type Participant = {
  id: string;
  kind: 'member' | 'guest';
  name: string;
  email: string | null;
  booked: boolean;
  attended: boolean;
  status: string;
};

export function isParticipantPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1') return false;
  if (parts[1] === 'schedule' && parts[2] === 'sessions' && parts[4] === 'participants') {
    return (method === 'GET' && parts.length === 5) || (method === 'POST' && parts[5] === 'email' && parts.length === 6);
  }
  if (parts[1] === 'events' && parts[3] === 'participants') {
    return (method === 'GET' && parts.length === 4) || (method === 'POST' && parts[4] === 'email' && parts.length === 5);
  }
  return false;
}

async function requireFlag(db: Sql) {
  if (!(await featureOn(db, 'participant_email'))) {
    throw new CrmError(409, 'participant_email_off', 'Participant email is off.');
  }
}

function staffAt(actor: Actor | null, locationId: string): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  return actor;
}

async function sessionParticipants(db: Sql, sessionId: string): Promise<{ locationId: string; title: string; people: Participant[] }> {
  const session = (await db.query(`select id, location_id, title from class_sessions where id = $1`, [sessionId])).rows[0];
  if (!session) throw new CrmError(404, 'not_found', 'Not found.');
  const rows = (await db.query(
    `select b.id, b.status, b.member_id, b.lead_id,
            coalesce(nullif(btrim(concat_ws(' ', m.first_name, m.last_name)), ''), l.child_name, 'Guest') as name,
            coalesce(g.email, l.email, m.email) as email,
            exists (
              select 1 from attendance a
               where a.session_id = b.session_id
                 and a.status in ('present', 'late')
                 and ((b.member_id is not null and a.member_id = b.member_id) or (b.lead_id is not null and a.lead_id = b.lead_id))
            ) as attended
       from bookings b
       left join members m on m.id = b.member_id
       left join leads l on l.id = b.lead_id
       left join lateral (
         select gu.email from guardian_families gf join guardians gu on gu.id = gf.guardian_id
          where gf.family_id = m.family_id
          order by case gf.role when 'payer' then 0 else 1 end, gu.created_at limit 1
       ) g on true
      where b.session_id = $1 and b.status not in ('cancelled', 'canceled')`,
    [sessionId],
  )).rows;
  return {
    locationId: String(session.location_id),
    title: String(session.title),
    people: rows.map(row => ({
      id: String(row.id),
      kind: row.member_id ? 'member' as const : 'guest' as const,
      name: String(row.name),
      email: isValidEmail(row.email) ? String(row.email).trim() : null,
      booked: row.status === 'booked',
      attended: row.attended === true,
      status: String(row.status),
    })),
  };
}

async function eventParticipants(db: Sql, eventId: string): Promise<{ locationId: string; title: string; people: Participant[] }> {
  const event = (await db.query(`select id, location_id, name from events where id = $1`, [eventId])).rows[0];
  if (!event) throw new CrmError(404, 'not_found', 'Not found.');
  const rows = (await db.query(
    `select r.id, r.status, r.member_id, r.lead_id,
            coalesce(nullif(btrim(concat_ws(' ', m.first_name, m.last_name)), ''), l.child_name, l.guardian_name, 'Guest') as name,
            coalesce(g.email, l.email, m.email) as email
       from event_registrations r
       left join members m on m.id = r.member_id
       left join leads l on l.id = r.lead_id
       left join lateral (
         select gu.email from guardian_families gf join guardians gu on gu.id = gf.guardian_id
          where gf.family_id = m.family_id
          order by case gf.role when 'payer' then 0 else 1 end, gu.created_at limit 1
       ) g on true
      where r.event_id = $1 and coalesce(r.status, 'registered') not in ('cancelled', 'canceled')`,
    [eventId],
  )).rows;
  return {
    locationId: String(event.location_id || ''),
    title: String(event.name),
    people: rows.map(row => ({
      id: String(row.id),
      kind: row.member_id ? 'member' as const : 'guest' as const,
      name: String(row.name),
      email: isValidEmail(row.email) ? String(row.email).trim() : null,
      booked: true,
      attended: String(row.status) === 'attended' || String(row.status) === 'checked_in',
      status: String(row.status || 'registered'),
    })),
  };
}

function filterGroup(people: Participant[], group: string): Participant[] {
  if (group === 'attended') return people.filter(person => person.attended);
  if (group === 'waitlist') return people.filter(person => person.status === 'waitlist');
  if (group === 'no_show') return people.filter(person => person.status === 'no_show');
  if (group === 'booked') return people.filter(person => person.booked || person.status === 'waitlist' || person.status === 'no_show');
  if (group === 'confirmed' || group === '') return people.filter(person => person.booked);
  throw new CrmError(400, 'bad_group', 'Use confirmed, booked, waitlist, no_show, or attended.');
}

function dedupe(people: Participant[]): { ready: Participant[]; held: { id: string; name: string; reason: string }[] } {
  const seen = new Set<string>();
  const ready: Participant[] = [];
  const held: { id: string; name: string; reason: string }[] = [];
  for (const person of people) {
    if (!person.email) { held.push({ id: person.id, name: person.name, reason: 'no_contact' }); continue; }
    const key = person.email.toLowerCase();
    if (seen.has(key)) { held.push({ id: person.id, name: person.name, reason: 'same_contact' }); continue; }
    seen.add(key);
    ready.push(person);
  }
  return { ready, held };
}

export async function handleParticipants(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  env: OutboundEnv;
  pool: Sql;
  deps?: OutboundDeps;
  now?: Date;
}): Promise<{ status: number; body: unknown }> {
  await requireFlag(input.pool);
  const event = input.parts[1] === 'events';
  const id = assertUuid(event ? input.parts[2] : input.parts[3]);
  const loaded = event ? await eventParticipants(input.pool, id) : await sessionParticipants(input.pool, id);
  if (!loaded.locationId) throw new CrmError(404, 'not_found', 'Not found.');
  const staff = staffAt(input.actor, loaded.locationId);
  const group = String(input.search.get('group') || input.body.group || 'confirmed');
  const chosen = filterGroup(loaded.people, group);
  if (input.method === 'GET') {
    return {
      status: 200,
      body: {
        id,
        title: loaded.title,
        locationId: loaded.locationId,
        group,
        booked: loaded.people.filter(person => person.booked),
        attended: loaded.people.filter(person => person.attended),
        participants: chosen,
      },
    };
  }
  const subject = String(input.body.subject ?? '').replace(/\s+/g, ' ').trim();
  const text = String(input.body.body ?? input.body.text ?? '').trim();
  if (!subject || subject.length > 200) throw new CrmError(400, 'bad_subject', 'Write a subject under 200 characters.');
  if (!text || text.length > 4000) throw new CrmError(400, 'bad_message', 'Write a message under 4000 characters.');
  const sendId = readSendId(input.body.sendId);
  const { ready, held } = dedupe(chosen);
  const kept: Participant[] = [];
  for (const person of ready) {
    const address = normalizeSuppressionAddress('email', person.email || '');
    if (address && await isSuppressed(input.pool, 'email', address)) held.push({ id: person.id, name: person.name, reason: 'opted_out' });
    else kept.push(person);
  }
  if (input.body.confirm !== true) {
    return {
      status: 200,
      body: { id, title: loaded.title, group, ready: kept, held, sample: { subject, text }, sent: false },
    };
  }
  const now = input.now || new Date();
  assertCanDeliver(input.env, 'email', now);
  const deps = depsFor(input.pool, input.env, input.deps);
  await audit(input.pool, staff, 'participant_email_send', event ? 'event' : 'class_session', id);
  const results = [];
  for (const person of kept) {
    const result = await deliverOutbound(input.env, {
      kind: 'broadcast',
      channel: 'email',
      locationId: loaded.locationId,
      to: person.email!,
      idempotencyKey: outboundIdempotencyKey('participant-email', recipientKey(person.email!), sendId),
      memberId: person.kind === 'member' ? null : null,
      fields: {},
      renderedOverride: { subject, text, textBody: text },
      recordText: true,
      now,
    }, deps);
    results.push({ id: person.id, email: person.email, status: result.sent ? 'sent' : result.status, reason: result.reason || null });
  }
  return { status: 200, body: { id, group, results, held, sent: results.some(row => row.status === 'sent') } };
}
