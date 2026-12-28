/**
 * "Choose your events": one message to each family of a student who is already paid and has not chosen.
 *
 * In the app (the family's Messages, and the card on their home) and by email. Staff see the words, the
 * families, and the count first. What is sent is exactly what was shown: when somebody chose, or was added,
 * in between, nothing goes out and the list is shown again.
 *
 * Never twice by accident: one press is one message for each family, a second press of the same button
 * goes on with the emails that are left, and a family told in the last 24 hours is left out of a new one.
 * Behind tournament_notice, which is off.
 */
import { createHash } from 'node:crypto';
import { canSeeLocation, type Actor } from './auth.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import type { OutboundDeps, OutboundEnv } from './outbound.ts';
import { schoolName } from './payment-followup.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { channelLive, deliverTo, depsFor, loadTargets, planRecipients, readSendId, SEND_BATCH, type Sendable } from './staff-messages.ts';
import { memberCanSeeEvent, type EventVisibilityRow } from './home-school.ts';
import { dayWords, isActive, lastDay, paidListOn, picksOpen } from './tournament-paid.ts';

const refuse = (status: number, code: string, message: string) => new CrmError(status, code, message);
export const noticeOn = (db: Sql): Promise<boolean> => featureOn(db, 'tournament_notice');
const MEMBERS_SITE = 'https://lvlupma.com/members';
/** A family is not asked again within this time, whoever presses the button. */
export const QUIET_HOURS = 24;

type Student = { id: string; name: string; first: string; school: string; active: boolean };
export type NoticeFamily = { familyId: string; family: string; students: Student[]; schools: string[]; reminder: boolean; lastTold: string | null; subject: string; body: string };
type EventFacts = { id: string; name: string; startsOn: string | null; endsOn: string | null; chooseBy: string | null; published: boolean; hidden: boolean; cancelled: boolean; active: boolean; host: EventVisibilityRow };

async function eventFacts(db: Sql, eventId: string): Promise<EventFacts> {
  const row = (await db.query(
    `select e.id::text as id, e.name, e.starts_on::text as starts_on, e.ends_on::text as ends_on, e.published, e.hidden_from_students, e.cancelled_at, t.active, t.choose_by::text as choose_by,
            e.location_id, e.all_schools, e.brand, e.show_in_lvlup_member_portal
       from events e left join tournament_rules t on t.event_id = e.id where e.id = $1`, [eventId])).rows[0];
  if (!row) throw refuse(404, 'event_not_found', 'Event not found.');
  return {
    id: String(row.id), name: String(row.name), startsOn: row.starts_on ?? null, endsOn: row.ends_on ?? null, chooseBy: row.choose_by ?? null,
    published: row.published === true, hidden: row.hidden_from_students === true, cancelled: row.cancelled_at != null, active: row.active === true, host: row as EventVisibilityRow,
  };
}

const words = (day: string, options: Intl.DateTimeFormatOptions) => new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', ...options });
/** "April 23 and 24, 2027", "April 23, 2027", or both ends when it runs longer. */
export function eventDates(startsOn: string | null, endsOn: string | null): string {
  if (!startsOn) return '';
  const full: Intl.DateTimeFormatOptions = { month: 'long', day: 'numeric', year: 'numeric' };
  if (!endsOn || endsOn <= startsOn) return words(startsOn, full);
  const next = Date.parse(endsOn) - Date.parse(startsOn) === 86_400_000;
  if (startsOn.slice(0, 7) === endsOn.slice(0, 7)) return `${words(startsOn, { month: 'long', day: 'numeric' })} ${next ? 'and' : 'to'} ${words(endsOn, { day: 'numeric' })}, ${startsOn.slice(0, 4)}`;
  return `${words(startsOn, { month: 'long', day: 'numeric' })} ${next ? 'and' : 'to'} ${words(endsOn, full)}`;
}
const andList = (names: string[]) => (names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`);
const plain = (value: string) => value.replace(/[{}<>\r\n]/g, ' ').replace(/\s+/g, ' ').trim();

/** The words of one message. `own` is an adult student with their own account. */
export function noticeWords(event: Pick<EventFacts, 'name' | 'startsOn' | 'endsOn' | 'chooseBy'>, to: { parent: string; students: string[]; own: boolean; reminder: boolean }): { subject: string; body: string } {
  const name = plain(event.name);
  const the = /^(the|our)\b/i.test(name) ? name : `the ${name}`;
  const dates = eventDates(event.startsOn, event.endsOn);
  const by = lastDay(event.chooseBy, event.startsOn);
  const who = to.own ? 'You' : andList(to.students.map(plain));
  const are = to.own || to.students.length > 1 ? 'are' : 'is';
  const they = to.own ? 'you' : to.students.length > 1 ? 'each student' : plain(to.students[0]);
  return {
    subject: `${to.reminder ? 'Reminder: choose' : 'Choose'} your events for ${the}`.slice(0, 200),
    body: [
      to.parent ? `Hi ${plain(to.parent)},` : 'Hi,', '',
      `${who} ${are} already paid for ${the}${dates ? ` on ${dates}` : ''}. It was part of your 2-tournament package, so there is nothing to pay for the events it covers.`, '',
      `Please choose the events ${they} will compete in${by ? ` by ${dayWords(by)}` : ''}:`,
      MEMBERS_SITE, '',
      'Sign in, then press Choose events.', '',
      'If you add an event your package does not cover, you will see the price before you say yes.', '',
      `Can't make it? Reply to this message and let us know.`, '',
      'Team LVLUP',
    ].join('\n'),
  };
}

const NEWER = 'A newer message went to this family';
/**
 * SQL: a message somebody has. The email went out, or there is no email so the app is all they have, or they opened
 * it in the app. Only then the next one is a reminder, and only for a student that message was about.
 */
const REACHED = `(o.email_status in ('sending', 'sent') or (o.email_status = 'none' and o.email_note is distinct from '${NEWER}') or h.family_unread_count = 0)`;

/**
 * Everybody on the list who has a spot and no events yet, by family. `only` is one family of a press that did
 * not finish: the students it was about, those who still have to choose, in the words it had.
 */
async function audience(db: Sql, event: EventFacts, only?: { familyId: string; memberIds: string[]; reminder: boolean }): Promise<{ send: NoticeFamily[]; waiting: NoticeFamily[] }> {
  const rows = (await db.query(
    `select m.id::text as id, m.family_id::text as family_id, m.location_id, m.birth_date::text as born, coalesce(nullif(btrim(m.preferred_name), ''), m.first_name) as first, m.first_name, m.last_name, m.status,
            f.display_name as family, g.first_name as parent_first, g.last_name as parent_last, n.told, n.recent,
            exists (select 1 from payment_splits s where s.family_id = m.family_id and (s.ends_on is null or s.after_end is null)) as two_payers
       from tournament_prepaid p join event_registrations r on r.id = p.registration_id and r.status = 'registered'
       join members m on m.id = p.member_id left join families f on f.id = m.family_id
       left join tournament_entries t on t.registration_id = r.id
       left join lateral (select gu.first_name, gu.last_name from guardian_families gf join guardians gu on gu.id = gf.guardian_id where gf.family_id = m.family_id
                           order by case gf.role when 'payer' then 0 else 1 end, gu.created_at limit 1) g on true
       left join lateral (select to_char(max(x.at) filter (where x.reached) at time zone 'America/Chicago', 'YYYY-MM-DD') as told, max(x.at) > now() - make_interval(hours => ${QUIET_HOURS}) as recent
                            from (select greatest(o.created_at, case when o.email_status in ('sending', 'sent') then o.email_at end) as at, m.id = any(o.member_ids) and ${REACHED} as reached
                                    from tournament_notices o left join message_threads h on h.id = o.thread_id where o.event_id = p.event_id and o.family_id = m.family_id) x) n on true
      where p.event_id = $1 and p.removed_at is null and t.registration_id is null and m.family_id is not null and ($2::uuid is null or (m.family_id = $2 and m.id = any($3::uuid[])))
      order by lower(m.last_name), m.family_id, m.first_name, m.id`, [event.id, only?.familyId ?? null, only?.memberIds ?? null])).rows;
  const families = new Map<string, typeof rows>();
  for (const row of rows) families.set(String(row.family_id), [...(families.get(String(row.family_id)) ?? []), row]);
  const all = [...families].map(([familyId, own]) => {
    const one = own[0];
    const same = (a: unknown, b: unknown) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
    const adult = one.born && Number(chicagoToday().slice(0, 4)) - Number(String(one.born).slice(0, 4)) - (chicagoToday().slice(5) < String(one.born).slice(5) ? 1 : 0) >= 18;
    const self = own.length === 1 && !!adult && (!one.parent_first || (same(one.parent_first, one.first_name) && same(one.parent_last, one.last_name)));
    const told = own.map(row => row.told).filter(Boolean).map(String).sort().pop() ?? null;
    const reminder = only ? only.reminder : !!told;
    const text = noticeWords(event, { parent: String(self ? one.first : one.two_payers ? '' : one.parent_first || ''), students: own.map(row => String(row.first)), own: self, reminder });
    return {
      recent: !only && one.recent === true,
      item: {
        familyId, family: String(one.family || `${one.last_name} family`), students: own.map(row => ({ id: String(row.id), name: `${row.first} ${row.last_name}`.trim(), first: String(row.first), school: String(row.location_id), active: isActive(row.status) })),
        schools: [...new Set(own.map(row => String(row.location_id)))], reminder, lastTold: told, ...text,
      },
    };
  });
  return { send: all.filter(one => !one.recent).map(one => one.item), waiting: all.filter(one => one.recent).map(one => one.item) };
}

/** What stops it, in words. Families have to be able to choose at the moment they read it. */
async function blockers(db: Sql, event: EventFacts, env: OutboundEnv, students: Student[]): Promise<string[]> {
  const out: string[] = [];
  if (!(await noticeOn(db))) out.push('This message is switched off. An owner turns it on first.');
  if (!(await paidListOn(db))) out.push('Already paid lists are switched off, so families cannot choose yet.');
  if (!event.active) out.push('The events and prices of this tournament are not in use yet.');
  if (event.cancelled) out.push('This event was canceled.');
  if (!event.published || event.hidden) out.push('Families cannot see this event yet. Publish it, and turn off “Hide from students”.');
  // A family of another school does not see an event that is for one school only.
  const blind = students.filter(student => !memberCanSeeEvent({ locationId: student.school }, event.host));
  if (blind.length) {
    const names = blind.slice(0, 5).map(student => `${student.name} (${schoolName(student.school)})`);
    out.push(`This tournament is for one school only, so these families cannot see it: ${andList(blind.length > 5 ? [...names, `${blind.length - 5} more`] : names)}. Press Edit on the event and pick All LVLUP schools under Visibility.`);
  }
  if (!event.chooseBy) out.push('Set the last day to choose first.');
  else if (!picksOpen(event.chooseBy, event.startsOn)) out.push('The last day to choose is over.');
  if (!channelLive(env, 'email')) out.push('Email delivery is off.');
  return out;
}

const tokenOf = (event: EventFacts, list: NoticeFamily[]) => createHash('sha256')
  .update(JSON.stringify([event.id, list.map(one => [one.familyId, one.students.map(student => student.id), one.subject, one.body])])).digest('hex');

type Part = { sendable: Sendable; students: string[]; whole: boolean };
/**
 * The emails of these families: who gets one, and why nobody does. Whoever belongs to every student of the message gets
 * all of it. A contact of only one of them, like the other parent of a stepbrother, reads only about that student.
 */
async function emailsFor(db: Sql, actor: Actor, event: EventFacts, list: NoticeFamily[]): Promise<Array<{ parts: Part[]; note: string | null }>> {
  const targets = list.length ? await loadTargets(db, actor, list.flatMap(one => one.students.map(student => student.id)), 'email') : [];
  const why: Record<string, string> = { no_contact: 'No email on file', opted_out: 'This email is blocked' };
  const out: Array<{ parts: Part[]; note: string | null }> = [];
  // One by one: two families with the same email each get the message about their own students.
  for (const one of list) {
    const own = targets.splice(0, one.students.length);
    const reads = new Map<string, { address: string; who: number[] }>();
    const reasons: string[] = [];
    for (const [index, target] of own.entries()) {
      const { ready, held } = await planRecipients(db, 'email', 'x', 'x', [target]);
      if (!ready[0]) reasons.push(held[0]?.reason ?? '');
      for (const address of ready[0]?.addresses ?? []) {
        const have = reads.get(address.toLowerCase());
        if (have) have.who.push(index); else reads.set(address.toLowerCase(), { address, who: [index] });
      }
    }
    const parts = new Map<string, Part>();
    for (const { address, who } of [...reads.values()].sort((x, y) => y.who.length - x.who.length)) {
      const part = parts.get(who.join());
      if (part) { part.sendable.addresses.push(address); continue; }
      const whole = who.length === own.length;
      const students = who.map(index => one.students[index]);
      const text = whole ? one : noticeWords(event, { parent: '', students: students.map(student => student.first), own: false, reminder: one.reminder });
      parts.set(who.join(), { whole, students: students.map(student => student.name), sendable: { target: own[who[0]], addresses: [address], subject: text.subject, text: text.body } });
    }
    out.push({ parts: [...parts.values()], note: parts.size ? null : why[reasons.sort()[0] ?? ''] ?? 'No email' });
  }
  return out;
}

const PLAIN: Record<string, string> = {
  email_provider_unreachable: 'The connection was lost, so this email may have gone out. Look in Messages.',
  email_provider_bad_response: 'The mail service gave no clear answer, so this email may have gone out. Look in Messages.',
  opt_out: 'This email is blocked', bad_recipient: 'This email address is not right. Check it on the student.', allowlist: 'Emails go only to test addresses now',
};
const REFUSED = 'The mail service did not take it. It was not sent.';
/** What happened to one email, in words for staff. `again`: it surely did not go out, so the same button sends it. */
function whyNot(reason: string | null, again: boolean): string {
  if (again) return REFUSED;
  return PLAIN[String(reason)] ?? 'Nobody can tell if this email went out. Look in Messages.';
}

/** Somebody who works at one school does not write to the families of another one, and is told so. */
function assertSeesAll(actor: Actor, students: Student[]): void {
  if (students.some(student => !canSeeLocation(actor, student.school))) {
    throw refuse(403, 'other_schools', 'Some students are at another school. A person with all schools sends this message.');
  }
}
const studentsOf = (list: NoticeFamily[]) => list.flatMap(one => one.students);

type Answer = { status: number; body: Record<string, unknown> };

const unfinished = async (db: Sql, eventId: string) => (await db.query(
  `select press_id::text as press_id, count(*)::int as left from tournament_notices where event_id = $1 and email_status = 'waiting' group by press_id order by max(created_at) desc limit 1`, [eventId])).rows[0];

/** The words, the families, and the count. Writes nothing. */
export async function previewNotice(pool: SqlPool, actor: Actor, eventId: string, env: OutboundEnv): Promise<Answer> {
  const event = await eventFacts(pool, eventId);
  const { send, waiting } = await audience(pool, event);
  assertSeesAll(actor, studentsOf([...send, ...waiting]));
  const emails = await emailsFor(pool, actor, event, send);
  const open = await unfinished(pool, eventId);
  return {
    status: 200,
    body: {
      token: tokenOf(event, send), blockers: await blockers(pool, event, env, studentsOf([...send, ...waiting])), on: await noticeOn(pool),
      counts: { families: send.length, students: send.reduce((sum, one) => sum + one.students.length, 0), emails: emails.filter(one => one.parts.length).length, reminders: send.filter(one => one.reminder).length },
      families: send.map((one, index) => ({
        familyId: one.familyId, family: one.family, students: one.students.map(student => student.name), schools: one.schools.map(schoolName), reminder: one.reminder, lastTold: one.lastTold,
        emails: emails[index].parts.flatMap(part => part.sendable.addresses), noEmail: emails[index].note, subject: one.subject, body: one.body,
        // Who gets a shorter message, about only one of the students.
        only: emails[index].parts.filter(part => !part.whole).map(part => ({ emails: part.sendable.addresses, students: part.students, subject: part.sendable.subject, body: part.sendable.text })),
        notActive: one.students.filter(student => !student.active).map(student => student.name),
      })),
      toldToday: waiting.map(one => ({ family: one.family, students: one.students.map(student => student.name) })),
      unfinished: open ? { sendId: String(open.press_id), left: Number(open.left) } : null, sent: false,
    },
  };
}

/** The message in the app. A second one goes in the conversation the family already has about this. */
async function postInApp(client: Sql, event: EventFacts, one: NoticeFamily, staffId: string | null): Promise<string> {
  const have = (await client.query(
    `select t.id::text as id from tournament_notices n join message_threads t on t.id = n.thread_id where n.event_id = $1 and n.family_id = $2 order by n.created_at desc limit 1`, [event.id, one.familyId])).rows[0];
  const thread = have
    ? (await client.query(`update message_threads set status = 'open', last_message_at = now(), family_unread_count = family_unread_count + 1 where id = $1 returning id::text as id`, [have.id])).rows[0]
    : (await client.query(
      `insert into message_threads (family_id, member_id, location_id, subject, category, status, last_message_at, staff_unread_count, family_unread_count)
       values ($1, $2, $3, $4, 'tournament', 'open', now(), 0, 1) returning id::text as id`, [one.familyId, one.students.length === 1 ? one.students[0].id : null, one.schools[0], one.subject])).rows[0];
  await client.query(`insert into messages (thread_id, sender_type, sender_id, body) values ($1, 'staff', $2, $3)`, [thread.id, staffId, one.body]);
  return String(thread.id);
}

/**
 * Send it, or go on with the emails that are left of a press that did not finish.
 * The messages in the app are written together, before the first email.
 */
export async function sendNotice(input: { pool: SqlPool; actor: Actor; eventId: string; body: Record<string, unknown>; env: OutboundEnv; deps?: OutboundDeps; now?: Date }): Promise<Answer> {
  const { pool, actor, eventId, body, env } = input;
  const pressId = readSendId(body.sendId);
  const facts = await eventFacts(pool, eventId);
  const everybody = await audience(pool, facts);
  const listed = studentsOf([...everybody.send, ...everybody.waiting]);
  assertSeesAll(actor, listed);
  const stop = await blockers(pool, facts, env, listed);
  if (stop.length) throw refuse(409, 'not_ready', `${stop[0]} Nothing was sent.`);
  if (body.confirm !== true) throw refuse(409, 'confirm', 'Look at the message and the list first. Nothing was sent.');
  await withTx(pool, async client => {
    await client.query('select 1 from events where id = $1 for update', [eventId]);
    if ((await client.query('select 1 from tournament_notices where press_id = $1 limit 1', [pressId])).rowCount) return;
    const event = await eventFacts(client, eventId);
    const { send } = await audience(client, event);
    if (!send.length) throw refuse(409, 'nobody', 'Everybody has chosen, or was told in the last day. Nothing was sent.');
    if (body.token !== tokenOf(event, send)) throw refuse(409, 'list_changed', 'The list or the words changed since you looked. Nothing was sent. Look at the new list.');
    // Every student is one this login may see. If not, nothing is written.
    await loadTargets(client, actor, send.flatMap(one => one.students.map(student => student.id)), 'email');
    const staff = (await client.query('select id::text as id from staff_users where email = $1', [actor.email])).rows[0];
    for (const one of send) {
      // The new message says it all, so an email that still waits from an earlier press does not go out after it.
      await client.query(
        `update tournament_notices set email_status = 'none', email_note = '${NEWER}' where event_id = $1 and family_id = $2 and email_status = 'waiting'`, [eventId, one.familyId]);
      const thread = await postInApp(client, event, one, staff?.id ?? null);
      await client.query(
        `insert into tournament_notices (event_id, family_id, press_id, reminder, member_ids, subject, body, thread_id, sent_by) values ($1, $2, $3, $4, $5::uuid[], $6, $7, $8, $9)`,
        [eventId, one.familyId, pressId, one.reminder, one.students.map(student => student.id), one.subject, one.body, thread, actor.email || null]);
    }
    await client.query(`insert into audit_log (actor_email, action, entity_type, entity_id, detail) values ($1, 'tournament_notice_sent', 'event', $2, $3::jsonb)`,
      [actor.email || null, eventId, JSON.stringify({ pressId, families: send.length, reminders: send.filter(one => one.reminder).length })]);
  });
  const mark = (id: string, status: string, note: string | null) => pool.query(`update tournament_notices set email_status = $2, email_note = $3 where id = $1`, [id, status, note]);
  // Started long ago and never finished: nobody knows if it went out, so it is not sent again.
  await pool.query(
    `update tournament_notices set email_status = 'failed', email_note = 'It stopped in the middle, so this email may have gone out. Look in Messages.'
      where event_id = $1 and press_id = $2 and email_status = 'sending' and email_at < now() - interval '10 minutes'`, [eventId, pressId]);
  const now = input.now ?? new Date();
  const deps = depsFor(pool, env, input.deps);
  // Not taken by the mail service this time. They wait for the next press, and are not tried twice in this one.
  const refused: string[] = [];
  for (let sent = 0; sent < SEND_BATCH; sent += 1) {
    // Taken before it is sent, so two people pressing at once never send the same email.
    const row = (await pool.query(
      `update tournament_notices n set email_status = 'sending', email_at = now()
        where n.id = (select id from tournament_notices where event_id = $1 and press_id = $2 and email_status = 'waiting' and not (id = any($3::uuid[])) order by created_at, id limit 1 for update skip locked) and n.email_status = 'waiting'
        returning n.id::text as id, n.family_id::text as family_id, n.member_ids::text[] as member_ids, n.reminder,
          exists (select 1 from tournament_notices o where o.event_id = n.event_id and o.family_id = n.family_id and o.id <> n.id
                     and (o.created_at > n.created_at or (o.email_status in ('sending', 'sent') and o.email_at > now() - make_interval(hours => ${QUIET_HOURS})))) as newer`, [eventId, pressId, refused])).rows[0];
    if (!row) break;
    const id = String(row.id);
    if (row.newer) { await mark(id, 'none', NEWER); continue; }
    // Written again from who still has to choose now: an email that waited names nobody who is done.
    const [family] = (await audience(pool, facts, { familyId: String(row.family_id), memberIds: row.member_ids as string[], reminder: row.reminder === true })).send;
    if (!family) { await mark(id, 'none', 'They chose their events before this email'); continue; }
    await pool.query(`update tournament_notices set subject = $2, body = $3 where id = $1`, [id, family.subject, family.body]);
    const [{ parts, note }] = await emailsFor(pool, actor, facts, [family]);
    if (!parts.length) { await mark(id, 'none', note); continue; }
    let told = 0;
    let trouble: { reason: string | null; again: boolean; busy: boolean; to: string } | null = null;
    // One address at a time. The same press never sends the same address twice, so what went out stays out.
    for (const { sendable } of parts) {
      for (const address of sendable.addresses) {
        const answer = await deliverTo(env, deps, 'email', id, { ...sendable, addresses: [address] }, now);
        if (answer.status !== 'failed') { told += 1; continue; }
        const again = answer.problem === 'busy' || answer.problem === 'refused';
        // One that may have gone out counts more than one that surely did not.
        if (!trouble || (trouble.again && !again)) trouble = { reason: answer.reason, again, busy: answer.problem === 'busy', to: address };
      }
    }
    if (!trouble) await mark(id, 'sent', null);
    else if (told && !trouble.busy) await mark(id, 'sent', `One of the emails, ${trouble.to}, has a problem. ${whyNot(trouble.reason, trouble.again)}`);
    else if (trouble.again) {
      refused.push(id);
      await pool.query(`update tournament_notices set email_status = 'waiting', email_note = $2, email_at = null where id = $1`, [id, REFUSED]);
    } else await mark(id, 'failed', whyNot(trouble.reason, false));
  }
  const totals = (await pool.query(
    `select count(*)::int as families, count(*) filter (where email_status = 'sent')::int as emailed, count(*) filter (where email_status = 'none')::int as no_email,
            count(*) filter (where email_status = 'failed')::int as failed, count(*) filter (where email_status = 'waiting')::int as left from tournament_notices where event_id = $1 and press_id = $2`, [eventId, pressId])).rows[0];
  const problems = (await pool.query(
    `select f.display_name as family, n.email_status as status, n.email_note as note from tournament_notices n join families f on f.id = n.family_id
      where n.event_id = $1 and n.press_id = $2 and (n.email_status in ('none', 'failed') or (n.email_status = 'sent' and n.email_note is not null)) order by f.display_name`, [eventId, pressId])).rows;
  return { status: 200, body: { sendId: pressId, families: totals.families, emailed: totals.emailed, noEmail: totals.no_email, failed: totals.failed, left: totals.left, refused: refused.length, problems, sent: true } };
}
