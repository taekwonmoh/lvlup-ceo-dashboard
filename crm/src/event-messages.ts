/**
 * Email or text the people on an event's roster, from the roster.
 *
 *   GET  /v1/events/:id/messages            who is on the roster, and what was sent for this event
 *   POST /v1/events/:id/messages            { channel, subject?, body, sendId, registrationIds, audience?, to?: [{ ids, keys }], confirm? }
 *   GET and POST /v1/testing-events/:id/messages   the same for a belt test, which has its own roster
 *
 * Off until `event_roster_messages` is on in crm_feature_flags (migration 259). Then the roster itself says
 * `canMessage`, and only then does the page show the buttons.
 *
 * It uses the staff composer's own rules: contacts, second email, name tags, opt-outs, quiet hours, test mode,
 * the senders, and the outbound log all come from staff-messages.ts and outbound.ts. What is new here:
 *
 * - One message for each phone or email, naming every child on the list it speaks for. Children of one family, and
 *   a guest who gave the same contact, are one family. A contact that is off for a family is used for it only when
 *   staff tick it on that family's own row. Ticked on two rows, it gets one message that names both.
 * - Going, waitlist, not paid and no waiver are looked up again each time, so somebody who paid since is left out.
 * - Without confirm it is a preview: nothing is sent and nothing is stored. With confirm, at most SEND_BATCH families.
 * - event_message_sends holds each address before the message goes out, so two presses at once cannot both send.
 *   The same words for the same event within 12 hours are the same message, also from another device. An address gets
 *   it again only about a child it was not told about. When nobody can tell whether it went out, it is written down as
 *   unclear and never sent again.
 * - Staff who may open the event may write to everybody on it. The contact of a family at a school they cannot open
 *   is shown only in part, and `to` names addresses by key, family by family, never by the address itself.
 *
 * An email can have pictures in it (email-pictures.ts), while that switch is on. They are checked once, before the
 * first family is sent anything.
 *
 * These are service messages about something the family signed up for. A stopped number or address is still left out.
 * A guest who is not a student gets a text only when they agreed to texts (leads.text_consent_at, migration 188).
 *
 * Email comes from the event's school, and the reply goes there. A text goes out under the family's own school when
 * that school shares the event school's number, because that is where the reply to that number is filed.
 */
import { createHash } from 'node:crypto';
import { assertStaff, canSeeLocation, platformRoleOf, textShown, type Actor } from './auth.ts';
import { loadRoster as loadTestingRoster, requireEventInScope } from './belt-testing.ts';
import { emailWithPictures, picturesFor, withoutMarks, type EmailPictures } from './email-pictures.ts';
import { isMadeUpEmail } from './email-send.ts';
import { CrmError } from './errors.ts';
import { assertEventSchool, eventRegistrationEnabled, loadRoster, STAFF_UNNAMED_GUEST, type EventRegistrationEnv } from './event-registration-staff.ts';
import { eventWhen, plainName, senderOf } from './event-signup-email.ts';
import { loadEventById } from './events-public.ts';
import { featureOn } from './feature-flags.ts';
import { memberLastName, participantFirstName, renderStaffMessage, type MergePerson } from './message-merge.ts';
import { normalizeSuppressionAddress } from './message-suppressions.ts';
import { HELD_BY_MAIL_SERVICE } from './outbound-log.ts';
import { deliverOutbound, outboundIdempotencyKey, outboundRestricted, recipientKey, type OutboundDeps } from './outbound.ts';
import { assertUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { schoolSender, smsIdentityForSchool } from './school-senders.ts';
import { canEnroll } from './scope.ts';
import {
  assertCanDeliver, audit, channelLive, CONTACT_COLUMNS, CONTACT_JOINS, depsFor, LEAD_CONTACTS, quietNow, readBody, readChannel,
  readSendId, readSubject, SEND_BATCH, STAFF_MESSAGE_KEY, suppressedSet, toTarget, type Channel, type Destination,
} from './staff-messages.ts';
import { evaluateCoverage, loadCoverageInput } from './waiver-coverage.ts';
import { loadWaiverSettings, waiverStatusBlocks } from './waiver-enforcement.ts';

/** Most sign-ups one call accepts. No event has come close. */
const ROSTER_MAX = 1000;
/** How long the same words for the same event count as the same message. */
const SAME_MESSAGE = '12 hours';

type Kind = 'events' | 'testing-events';
type Event = { kind: Kind; id: string; name: string; when: string | null; locationId: string | null; brand: string | null };
/** One child or guest on the roster. `id` is the sign-up. `no_show` is a student marked as not there, on a belt test. */
type Person = {
  id: string; name: string; status: 'registered' | 'waitlisted' | 'no_show'; unpaid: boolean; noWaiver: boolean;
  memberId: string | null; leadId: string | null; home: string | null;
  /** The guest's own name. The roster may show the parent's. */
  guest?: string;
};
type HeldReason = 'no_contact' | 'no_consent' | 'opted_out' | 'bounced' | 'missing_name' | 'other_school' | 'already_got' | 'unclear';
/** `people` are the children this address hears about now. `before` are the ones it was already told about. */
type Line = Option & { key: string; people: Reach[]; before: Reach[]; optedOut: boolean; /** Held back because the address does not work. Nobody asked for that. */ bounced?: boolean; got: 'sent' | 'unclear' | null };
/** `noConsent`: the phone of a guest who never agreed to texts. It is off, and a tick does not turn it on. */
type Option = Destination & { noConsent?: boolean };
/**
 * `family` stands for the family in what is stored, so a child who signs up later still counts as the same one.
 * `child` stands for the child, so one who cancels and signs up again is still the one the address was told about.
 */
type Reach = { person: Person; merge: MergePerson; familyId: string | null; family: string; child: string; options: Option[] };
type Family = { reach: Reach[]; lines: Line[] };
type Worded = { names: string; subject: string; text: string };
type Outgoing = Worded & { key: string; address: string; contact: string; people: Reach[]; locationId: string; member: string | null };
type Ready = { family: Family; send: Outgoing[] };

/** Who is on each list. `all` is everybody on the roster, and `picked` is names staff ticked by hand. */
const LISTS: Record<string, (person: Person) => boolean> = {
  all: () => true, going: person => person.status === 'registered', waitlist: person => person.status === 'waitlisted',
  unpaid: person => person.unpaid, no_waiver: person => person.noWaiver, picked: () => true,
};

export function isEventMessagesPath(method: string, parts: string[]): boolean {
  return (method === 'GET' || method === 'POST') && parts[0] === 'v1' && (parts[1] === 'events' || parts[1] === 'testing-events')
    && parts.length === 4 && parts[2] !== 'admin' && parts[3] === 'messages';
}

/** "Ava", "Ava and Ben", "Ava, Ben and Cam". */
const list = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);
const once = (names: string[]) => [...new Set(names.filter(Boolean))];

/**
 * A guest who signs up again gets a new record each time, so a guest is known by the name. It is only ever compared
 * for one phone or email, so two guests with the same name are not mixed up.
 */
function guestKey(name: string): string {
  const hex = createHash('sha256').update('guest:' + name.toLowerCase().replace(/\s+/g, ' ').trim()).digest('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join('-');
}

// ---------------------------------------------------------------------------
// Who is on the roster.
// ---------------------------------------------------------------------------

async function withoutWaiver(db: Sql, members: string[], leads: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (members.length) {
    const settings = await loadWaiverSettings(db);
    const known = new Map(evaluateCoverage(await loadCoverageInput(db, null, null)).members.map(row => [row.memberId, row]));
    for (const id of members) {
      const row = known.get(id) || evaluateCoverage(await loadCoverageInput(db, null, null, id)).members[0];
      if (row && waiverStatusBlocks(row.status, settings)) out.add(id);
    }
  }
  if (leads.length) {
    const rows = (await db.query(
      `select l.id::text as id from leads l where l.id = any($1::uuid[])
          and not exists (select 1 from lead_waivers w where w.lead_id = l.id and coalesce(w.signature_data, '') <> '')`, [leads])).rows;
    for (const row of rows) out.add(String(row.id));
  }
  return out;
}

async function loadEvent(pool: SqlPool, actor: Actor, env: EventRegistrationEnv, kind: Kind, id: string, waivers: boolean): Promise<{ event: Event; people: Person[] }> {
  let event: Event;
  let people: Person[];
  if (kind === 'testing-events') {
    const row = await requireEventInScope(pool, actor, id);
    const day = (await pool.query(`select held_on::text as day from testing_events where id = $1`, [id])).rows[0]?.day;
    event = {
      kind, id: row.id, name: row.name, locationId: row.location_id, brand: schoolSender(row.location_id)?.brand ?? null,
      when: eventWhen({ first_day: day ? String(day) : null, last_day: null, start_time: null, end_time: null }),
    };
    const priced = Number(row.price_cents) > 0;
    // 'eligible' may sign up, and has not.
    const roster = (await loadTestingRoster(pool, row.id)).filter(one => one.status !== 'withdrawn' && one.status !== 'eligible');
    const homes = await homesOf(pool, roster.map(one => String(one.member_id)));
    people = roster.map(one => ({
      id: String(one.id), name: `${one.first_name || ''} ${one.last_name || ''}`.trim(), status: one.status === 'no_show' ? 'no_show' as const : 'registered' as const,
      unpaid: priced && one.paid !== true && one.status !== 'no_show', noWaiver: false, memberId: String(one.member_id), leadId: null, home: homes.get(String(one.member_id)) ?? null,
    }));
  } else {
    const found = await loadEventById(pool, id);
    if (!found) throw new CrmError(404, 'event_not_found', 'Event not found.');
    assertEventSchool(actor, found.locationId);
    const day = (await pool.query(
      `select starts_on::text as first_day, coalesce(ends_on, starts_on)::text as last_day, start_time, end_time from events where id = $1`, [id])).rows[0];
    event = { kind, id: found.id, name: found.name, when: eventWhen(day as Parameters<typeof eventWhen>[0]), locationId: found.locationId, brand: found.brand };
    const roster = (await loadRoster(pool, actor, found, eventRegistrationEnabled(env))).active;
    const leads = new Map((await pool.query(
      `select r.id::text as id, l.id::text as lead, coalesce(nullif(btrim(l.child_name), ''), concat_ws(' ', nullif(btrim(l.first_name), ''), nullif(btrim(l.last_name), ''))) as child
         from event_registrations r join leads l on l.id = r.lead_id where r.event_id = $1`, [id]))
      .rows.map(row => [String(row.id), { id: String(row.lead), child: plainName(String(row.child ?? '')) }]));
    people = roster.map(row => {
      const lead = row.memberId ? undefined : leads.get(row.id);
      const guest = lead?.child || (row.name === STAFF_UNNAMED_GUEST ? '' : plainName(row.name));
      return {
        id: row.id, name: lead?.child && lead.child !== row.name ? `${lead.child} (${row.name})` : row.name, guest,
        status: row.status === 'waitlisted' ? 'waitlisted' : 'registered', unpaid: Boolean(row.unpaid), noWaiver: false,
        memberId: row.memberId, leadId: lead?.id ?? null, home: row.home_location_id,
      };
    });
  }
  // Who is going first, then the waitlist, then who did not come, each by last name.
  const order = ['registered', 'waitlisted', 'no_show'];
  const last = (row: Person) => (row.guest || row.name).split(' ').slice(-1)[0];
  people.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || last(a).localeCompare(last(b)) || a.name.localeCompare(b.name));
  if (!waivers) return { event, people };
  const missing = await withoutWaiver(pool, people.flatMap(row => row.memberId ?? []), people.flatMap(row => row.leadId ?? []));
  // Somebody from the old camp cart has no student and no lead, so nothing says a waiver was signed.
  for (const row of people) row.noWaiver = missing.has(row.memberId || row.leadId || '') || (!row.memberId && !row.leadId);
  return { event, people };
}

async function homesOf(db: Sql, ids: string[]): Promise<Map<string, string>> {
  return new Map((await db.query(`select id::text as id, location_id from members where id = any($1::uuid[])`, [ids])).rows
    .map(row => [String(row.id), String(row.location_id)]));
}

// ---------------------------------------------------------------------------
// One family, one message for each phone or email.
// ---------------------------------------------------------------------------

/** The contacts of everybody on the list, read the way the staff composer reads them. */
async function reachOf(db: Sql, people: Person[], channel: Channel): Promise<Reach[]> {
  const rowsOf = async (sql: string, ids: string[]) => new Map(ids.length
    ? ((await db.query(sql, [ids])).rows as Record<string, unknown>[]).map(row => [String(row.id), row]) : []);
  const members = await rowsOf(`select m.family_id, ${CONTACT_COLUMNS} from members m ${CONTACT_JOINS} where m.id = any($1::uuid[])`, people.flatMap(row => row.memberId ?? []));
  const leads = await rowsOf(LEAD_CONTACTS, people.flatMap(row => row.leadId ?? []));
  const carts = await rowsOf(
    `select i.id, i.child_name as first_name, r.contact_name as payer_first, r.contact_email as payer_email
       from camp_registration_items i join camp_registrations r on r.id = i.registration_id where i.id = any($1::uuid[])`,
    people.filter(row => !row.memberId && !row.leadId).map(row => row.id));
  return people.map(person => {
    const member = person.memberId ? members.get(person.memberId) : undefined;
    const row = member || (person.leadId ? leads.get(person.leadId) : carts.get(person.id)) || {};
    const target = toTarget(row, channel);
    const options = target.options.filter(option => channel === 'sms' || !isMadeUpEmail(option.address));
    if (member) return { person, merge: target.person, familyId: row.family_id == null ? null : String(row.family_id), family: person.id, child: String(person.memberId), options };
    const noConsent = channel === 'sms' && row.agreed_to_texts !== true;
    // Anybody can type a name on the public page, so a web address in it is taken apart.
    const words = String(person.guest || '').split(' ').filter(Boolean);
    const parent = plainName([row.payer_first, row.payer_last].filter(Boolean).join(' ')).split(' ').filter(Boolean);
    const last = words.length > 1 ? words[words.length - 1] : '';
    return {
      person: { ...person, home: row.location_id == null ? null : String(row.location_id) }, familyId: null, family: person.id, child: words.length ? guestKey(words.join(' ')) : person.leadId || person.id,
      options: options.map(option => ({ ...option, name: plainName(option.name), relation: option.relation === 'Second email' ? option.relation : 'Guest', ...(noConsent ? { on: false, noConsent } : {}) })),
      merge: { first: words[0] || '', last, familyLast: (parent.length > 1 ? parent[parent.length - 1] : '') || last, name: person.name },
    };
  });
}

/** Children of one family are one, and so is a guest who gave the same phone or email. */
function familiesOf(reach: Reach[]): Family[] {
  const byKey = new Map<string, Family>();
  const families = new Set<Family>();
  for (const one of reach) {
    const keys = [one.familyId ? `family:${one.familyId}` : `person:${one.person.id}`, ...one.options.filter(option => option.on).map(option => option.address.toLowerCase())];
    const met = [...new Set(keys.flatMap(key => byKey.get(key) ?? []))];
    const home = met[0] || { reach: [], lines: [] };
    families.add(home);
    for (const other of met.slice(1)) {
      home.reach.push(...other.reach);
      families.delete(other);
      for (const [key, family] of byKey) if (family === other) byKey.set(key, home);
    }
    home.reach.push(one);
    for (const key of keys) byKey.set(key, home);
  }
  const order = new Map(reach.map((one, index) => [one, index]));
  for (const family of families) {
    family.reach.sort((a, b) => order.get(a)! - order.get(b)!);
    const ref = family.reach.find(one => one.familyId)?.familyId || family.reach[0].person.id;
    const lines = new Map<string, { one: Reach; option: Option }[]>();
    for (const one of family.reach) {
      one.family = ref;
      for (const option of one.options) {
        const at = option.address.toLowerCase();
        lines.set(at, [...lines.get(at) || [], { one, option }]);
      }
    }
    family.lines = [...lines.values()].map(all => {
      // Off for one child and on for another: it speaks only for the ones it is on for.
      const on = all.filter(hit => hit.option.on);
      const use = on.length ? on : all;
      return { ...use[0].option, key: recipientKey(use[0].option.address), people: use.map(hit => hit.one), before: [], optedOut: false, got: null };
    });
  }
  return [...families];
}

/** The name tags for everybody one address speaks for. A tag with a name missing for one of them stays empty, so it is held. */
function together(people: Reach[]): MergePerson {
  const firsts = people.map(one => participantFirstName(one.merge));
  const lasts = people.map(one => memberLastName(one.merge));
  const same = new Set(firsts.map(name => name.toLowerCase())).size < firsts.length;
  const named = same ? people.map((_, index) => [firsts[index], lasts[index]].filter(Boolean).join(' ')) : firsts;
  return {
    first: firsts.every(Boolean) ? list(once(named)) : '',
    last: lasts.every(Boolean) ? list(once(lasts)) : '',
    familyLast: String(people.map(one => one.merge.familyLast).find(Boolean) || ''),
  };
}

const namesOf = (people: Reach[]) => list(people.map(one => one.person.name));

/**
 * The school a message goes out under. Null when this login may not write for that school: only for an event
 * that names no school, where each family belongs to its own.
 */
function schoolFor(env: object, actor: Actor, event: Event, channel: Channel, people: Reach[]): { locationId: string; member: string | null } | null {
  const mine = people.filter(one => one.person.memberId);
  const one = mine.find(row => row.person.home === event.locationId) || mine[0] || people[0];
  const home = one.person.home;
  const school = senderOf({ location_id: event.locationId, brand: event.brand }, home);
  if (!school || !canSeeLocation(actor, school)) return null;
  const number = (id: string) => smsIdentityForSchool(env, id).messagingServiceSid;
  const shared = channel === 'sms' && home && number(home) && number(home) === number(school);
  return { locationId: shared ? home : school, member: one.person.memberId };
}

type Words = { channel: Channel; subject: string; body: string };
/** The addresses staff left ticked for each family, by any of its sign-ups. */
type Ticks = Map<string, Set<string>>;

/** The words for these children. Null when a name tag has no name to use. */
function worded(words: Words, people: Reach[]): Worded | null {
  const names = together(people);
  const subject = renderStaffMessage(words.subject, names);
  const text = renderStaffMessage(words.body, names);
  return subject.ok && text.ok ? { names: namesOf(people), subject: subject.text, text: text.text } : null;
}

function planFamilies(env: object, actor: Actor, event: Event, words: Words, families: Family[], ticks: Ticks | null) {
  const ready: Ready[] = [];
  const held: { id: string; name: string; reason: HeldReason }[] = [];
  const hold = (family: Family, reason: HeldReason) => { held.push({ id: family.reach[0].person.id, name: namesOf(family.reach), reason }); };
  const open: { family: Family; fresh: Line[] }[] = [];
  for (const family of families) {
    const chosen = family.lines.filter(line => (ticks ? family.reach.some(one => ticks.get(one.person.id)?.has(line.key)) : line.on));
    const allowed = chosen.filter(line => !line.optedOut && !line.noConsent);
    const fresh = allowed.filter(line => !line.got);
    const refused = family.lines.find(line => line.noConsent);
    if (!allowed.length && refused) hold(family, refused.optedOut ? 'opted_out' : 'no_consent');
    else if (!chosen.length) hold(family, 'no_contact');
    else if (!allowed.length) hold(family, chosen.every(line => line.bounced) ? 'bounced' : 'opted_out');
    else if (!fresh.length) hold(family, allowed.some(line => line.got === 'sent') ? 'already_got' : 'unclear');
    else open.push({ family, fresh });
  }
  // One address ticked for two families gets one message for the children of both.
  const out = new Map<string, Outgoing | HeldReason>();
  for (const line of open.flatMap(row => row.fresh)) {
    if (out.has(line.key)) continue;
    const people = [...new Set(open.flatMap(row => row.fresh).filter(other => other.key === line.key).flatMap(other => other.people))];
    const from = schoolFor(env, actor, event, words.channel, people);
    const said = worded(words, people);
    out.set(line.key, !from ? 'other_school' : !said ? 'missing_name' : { key: line.key, address: line.address, contact: line.name, people, ...from, ...said });
  }
  for (const { family, fresh } of open) {
    const all = fresh.map(line => out.get(line.key)!);
    const send = all.filter((item): item is Outgoing => typeof item !== 'string');
    if (send.length) ready.push({ family, send }); else hold(family, all.includes('other_school') ? 'other_school' : 'missing_name');
  }
  return { ready, held };
}

// ---------------------------------------------------------------------------
// How long a text is.
// ---------------------------------------------------------------------------

const GSM = new Set('@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà');
const GSM_TWO = new Set('^{}\\[~]|€\f');

/** The number of texts a phone company counts. One emoji or curly quote makes the whole message shorter per part. */
export function smsParts(text: string): number {
  let size = 0;
  for (const sign of text) {
    if (GSM.has(sign)) size += 1;
    else if (GSM_TWO.has(sign)) size += 2;
    else return text.length <= 70 ? 1 : Math.ceil(text.length / 67);
  }
  return size <= 160 ? 1 : Math.ceil(size / 153);
}

// ---------------------------------------------------------------------------
// What was sent.
// ---------------------------------------------------------------------------

const eventColumn = (event: Event) => (event.kind === 'events' ? 'event_id' : 'testing_event_id');
const contentKey = (words: Words) => createHash('sha256').update(JSON.stringify([words.channel, words.subject, words.body])).digest('hex');

/** This message, when it was started before: the same draft, or the same words for this event in the last hours. */
async function findMessage(db: Sql, event: Event, words: Words, sendId: string): Promise<string | null> {
  const row = (await db.query(
    `select id::text as id from event_messages where ${eventColumn(event)} = $1 and content_key = $2
        and (id = $3 or created_at > now() - interval '${SAME_MESSAGE}') order by (id = $3) desc, created_at desc limit 1`,
    [event.id, contentKey(words), sendId])).rows[0];
  return row ? String(row.id) : null;
}

/** Two devices that send the same words at the same moment get the same message, so the lock comes first. */
async function openMessage(pool: SqlPool, actor: Actor, event: Event, words: Words, sendId: string, audience: string): Promise<string> {
  return withTx(pool, async client => {
    await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`event-message:${event.id}`]);
    const found = await findMessage(client, event, words, sendId);
    if (found) return found;
    const made = await client.query(
      `insert into event_messages (id, ${eventColumn(event)}, channel, subject, body, content_key, audience, sent_by)
       values (case when exists (select 1 from event_messages where id = $1::uuid) then gen_random_uuid() else $1::uuid end, $2, $3, nullif($4, ''), $5, $6, $7, $8)
       returning id::text as id`,
      [sendId, event.id, words.channel, words.subject, words.body, contentKey(words), audience, actor.email]);
    await audit(client, actor, 'event_message_send', event.kind === 'events' ? 'event' : 'testing_event', event.id);
    return String(made.rows[0].id);
  });
}

/** What each address was already told, by the children the message was about. */
type Heard = Map<string, Map<string, 'sent' | 'unclear'>>;

async function whoGotIt(db: Sql, messageId: string | null, key: string | null = null): Promise<Heard> {
  const heard: Heard = new Map();
  if (!messageId) return heard;
  const rows = (await db.query(
    `select address_key, people::text[] as people, status from event_message_sends
      where message_id = $1 and status <> 'failed' and ($2::text is null or address_key = $2) order by status = 'sent'`, [messageId, key])).rows;
  for (const row of rows) {
    const about = heard.get(String(row.address_key)) || new Map();
    for (const id of row.people as string[]) about.set(id, row.status === 'sent' ? 'sent' : 'unclear');
    heard.set(String(row.address_key), about);
  }
  return heard;
}

/** Of these children, the ones it still has to hear about. When there are none, whether it surely heard. */
function stillToTell(about: Map<string, 'sent' | 'unclear'> | undefined, people: Reach[]): { left: Reach[]; before: Reach[]; got: 'sent' | 'unclear' | null } {
  const left = people.filter(one => !about?.has(one.child));
  const before = people.filter(one => about?.has(one.child));
  return { left, before, got: left.length ? null : before.every(one => about?.get(one.child) === 'sent') ? 'sent' : 'unclear' };
}

type Told = 'sent' | 'already' | 'unclear' | 'failed';

/**
 * Hold the address for these children. Two at once wait for each other here, and the second finds them held. One that
 * failed is taken up again as the same row, so a provider that did take it can still refuse the copy.
 */
async function holdAddress(pool: SqlPool, messageId: string, item: Outgoing) {
  return withTx(pool, async client => {
    await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`event-message:${messageId}:${item.key}`]);
    const { left, got } = stillToTell((await whoGotIt(client, messageId, item.key)).get(item.key), item.people);
    if (!left.length) return { id: '', left, got };
    const about = once(left.map(one => one.child)).sort();
    const again = await client.query(
      `update event_message_sends set status = 'sending', reason = null, at = now()
        where message_id = $1 and address_key = $2 and status = 'failed' and people = $3::uuid[] returning id::text as id`, [messageId, item.key, about]);
    const row = again.rows[0] || (await client.query(
      `insert into event_message_sends (message_id, address_key, people, families, names, contact) values ($1, $2, $3::uuid[], $4::uuid[], $5, $6) returning id::text as id`,
      [messageId, item.key, about, once(left.map(one => one.family)), namesOf(left).slice(0, 400), item.contact.slice(0, 120) || null])).rows[0];
    return { id: String(row.id), left, got };
  });
}

/** Hold the address, send, and write down what happened. Only the one that got hold of it sends. */
async function sendOne(pool: SqlPool, env: EventRegistrationEnv, deps: OutboundDeps, words: Words, pictures: EmailPictures | null, messageId: string, item: Outgoing, now: Date): Promise<{ told: Told; reason: string | null }> {
  const { id, left, got } = await holdAddress(pool, messageId, item);
  if (!id) return { told: got === 'sent' ? 'already' : 'unclear', reason: null };
  const said = left.length === item.people.length ? item : worded(words, left);
  let told: Told = 'failed';
  let reason: string | null = 'missing_name';
  if (said) {
    const mail = pictures && emailWithPictures(said.text, pictures);
    const result = await deliverOutbound(env, {
      kind: 'broadcast', channel: words.channel, locationId: item.locationId, to: item.address,
      idempotencyKey: outboundIdempotencyKey(STAFF_MESSAGE_KEY, item.key, id),
      memberId: item.member, fields: {}, renderedOverride: { subject: said.subject, text: said.text, textBody: said.text, ...(mail ? { ...mail, textBody: mail.text } : {}) },
      recordText: true, sendOnce: true, now,
    }, deps);
    told = result.sent || (result.status === 'duplicate' && result.reason === 'sent') ? 'sent' : result.problem === 'unclear' ? 'unclear' : 'failed';
    reason = told === 'sent' ? null : result.reason || result.status;
  }
  await pool.query(`update event_message_sends set status = $2, reason = $3, at = now() where id = $1`, [id, told, reason]);
  return { told, reason };
}

/** What was sent for this event, newest first. The words are as staff wrote them. */
async function history(db: Sql, actor: Actor, event: Event) {
  const messages = (await db.query(
    `select id::text as id, channel, subject, body, audience, sent_by, created_at from event_messages where ${eventColumn(event)} = $1 order by created_at desc limit 50`,
    [event.id])).rows;
  if (!messages.length) return [];
  // The last try of each address in the log opens that family's conversation.
  const sends = (await db.query(
    `select s.message_id::text as message_id, s.names, s.contact, s.families::text[] as families, s.status, s.reason, s.at, o.id::text as log_id, o.location_id, o.reason as log_reason
       from event_message_sends s join event_messages m on m.id = s.message_id
       left join lateral (select l.id, l.location_id, l.reason from outbound_message_log l where l.kind = 'broadcast' and l.channel = m.channel
          and l.idempotency_key = '${STAFF_MESSAGE_KEY}:' || s.address_key || ':' || s.id and l.status = 'sent' limit 1) o on true
      where s.message_id = any($1::uuid[]) order by s.names, s.at`, [messages.map(row => row.id)])).rows;
  return messages.map(row => {
    const mine = sends.filter(send => send.message_id === row.id);
    // A picture is opened as part of one email this login may read. Whoever wrote the message has them anyway.
    const words = String(row.body), plainWords = withoutMarks(words);
    const mail = mine.find(send => send.log_id && canSeeLocation(actor, String(send.location_id)));
    const pictured = plainWords !== words && (mail || String(row.sent_by).toLowerCase() === actor.email.toLowerCase());
    return {
      id: String(row.id), channel: String(row.channel), audience: String(row.audience), by: String(row.sent_by), at: new Date(row.created_at as string).toISOString(),
      subject: row.subject == null ? null : textShown(actor, event.locationId, String(row.subject)), text: textShown(actor, event.locationId, plainWords),
      ...(pictured ? { pictured: textShown(actor, event.locationId, words), picturesIn: mail ? `out_${mail.log_id}` : null } : {}),
      families: new Set(mine.filter(send => send.status === 'sent').flatMap(send => send.families as string[])).size,
      sends: mine.map(send => ({
        names: String(send.names), contact: send.contact == null ? null : String(send.contact), status: send.status === 'sending' ? 'unclear' : send.status === 'sent' && send.log_reason === HELD_BY_MAIL_SERVICE ? 'held' : String(send.status), reason: send.reason == null ? null : String(send.reason),
        conversationId: send.log_id && canSeeLocation(actor, String(send.location_id)) ? `out_${send.log_id}` : null,
      })),
    };
  });
}

// ---------------------------------------------------------------------------

/** Enough to know which one it is, for a family at a school this login cannot open. */
function hidden(address: string): string {
  const at = address.indexOf('@');
  return at < 0 ? `Number ending in ${address.slice(-4)}` : `${address.slice(0, 1)}…${address.slice(at)}`;
}

function readIds(value: unknown): string[] {
  const ids = [...new Set((Array.isArray(value) ? value : []).map(id => String(id ?? '').trim().toLowerCase()))];
  if (!ids.length) throw new CrmError(400, 'empty_audience', 'Pick at least one person first.');
  if (ids.length > ROSTER_MAX) throw new CrmError(400, 'too_many_recipients', `Pick ${ROSTER_MAX} people or fewer.`);
  return ids.map(id => assertUuid(id));
}

/** `[{ ids, keys }]`, one for each family, so a tick on one family's row never counts for another. */
function readTicks(value: unknown): Ticks | null {
  if (value == null) return null;
  const ticks: Ticks = new Map();
  for (const row of Array.isArray(value) ? value : [null]) {
    if (!row || !Array.isArray(row.ids) || !Array.isArray(row.keys)) throw new CrmError(400, 'bad_to', 'Send the destinations of each family.');
    for (const id of row.ids) ticks.set(String(id).toLowerCase(), new Set([...ticks.get(String(id).toLowerCase()) || [], ...row.keys.map(String)]));
  }
  return ticks;
}

export async function handleEventMessages(input: {
  method: string; parts: string[]; actor: Actor | null; body: Record<string, unknown>; env: EventRegistrationEnv; pool: SqlPool;
  /** Tests pass fake senders. Production builds them from the Worker secrets. */
  deps?: OutboundDeps; now?: Date;
}): Promise<{ status: number; body: unknown }> {
  const { actor, pool } = input;
  const env = input.env || {};
  const now = input.now || new Date();
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (!await featureOn(pool, 'event_roster_messages')) throw new CrmError(404, 'not_found', 'Not found.');
  const kind = input.parts[1] as Kind;
  const audience = Object.hasOwn(LISTS, String(input.body.audience)) ? String(input.body.audience) : 'picked';
  const { event, people } = await loadEvent(pool, actor, env, kind, assertUuid(input.parts[2]), input.method === 'GET' || audience === 'no_waiver');

  if (input.method === 'GET') {
    return {
      status: 200,
      body: {
        event: { id: event.id, name: event.name, when: event.when, locationId: event.locationId },
        people: people.map(({ id, name, status, unpaid, noWaiver, memberId }) => ({ id, name, status, unpaid, noWaiver, guest: !memberId })),
        messages: await history(pool, actor, event),
      },
    };
  }

  const channel = readChannel(input.body.channel);
  const words: Words = { channel, subject: readSubject(input.body.subject, channel), body: readBody(input.body.body, channel) };
  const sendId = readSendId(input.body.sendId);
  const pictures = await picturesFor(pool, actor.email, channel, words.body);
  const wanted = new Set(readIds(input.body.registrationIds));
  const ticks = readTicks(input.body.to);
  const confirmed = input.body.confirm === true;
  if (confirmed) assertCanDeliver(env, channel, now);

  // Somebody taken off the roster since the page opened gets nothing. Nor does somebody who paid, signed, or got a
  // spot, when that is the list the message is for.
  const here = people.filter(person => wanted.has(person.id));
  const picked = here.filter(LISTS[audience]);
  const removed = wanted.size - here.length, moved = here.length - picked.length;
  const families = familiesOf(await reachOf(pool, picked, channel));
  const lines = families.flatMap(family => family.lines);
  const blocked = await suppressedSet(pool, channel, [{ options: lines }]);
  const dead = blocked.size && channel === 'email' ? new Set((await pool.query(
    `select address from message_suppressions where channel = 'email' and reason = 'bounced' and address = any($1::text[])`, [[...blocked]])).rows.map(row => String(row.address))) : new Set<string>();
  const heard = await whoGotIt(pool, await findMessage(pool, event, words, sendId));
  for (const line of lines) {
    const address = normalizeSuppressionAddress(channel, line.address) || '';
    line.optedOut = blocked.has(address);
    line.bounced = dead.has(address);
    const { left, before, got } = stillToTell(heard.get(line.key), line.people);
    line.got = got;
    // A child who signed up since: only that one is new to this address.
    if (left.length && before.length) { line.people = left; line.before = before; }
  }
  const { ready, held } = planFamilies(env, actor, event, words, families, ticks);

  if (!confirmed) {
    const mayRead = (reach: Reach) => (reach.person.memberId ? canSeeLocation(actor, String(reach.person.home)) : canEnroll(platformRoleOf(actor)));
    const all = ready.flatMap(row => row.send);
    const one = (ready.find(row => row.family.reach.length === 1)?.send ?? all).find(item => item.people.length === 1);
    const several = all.find(item => item.people.length > 1);
    const longest = all.reduce((most, item) => (item.text.length > most.length ? item.text : most), '');
    const elsewhere = channel === 'sms' ? all.filter(item => event.locationId && item.locationId !== event.locationId) : [];
    return {
      status: 200,
      body: {
        channel, sendId, held, removed, moved, batchSize: SEND_BATCH,
        recipients: ready.map(({ family, send }) => ({
          id: family.reach[0].person.id, ids: family.reach.map(row => row.person.id), name: namesOf(family.reach),
          waiting: family.reach.every(row => row.person.status === 'waitlisted'),
          to: family.lines.map(line => ({
            key: line.key, address: line.people.some(mayRead) ? line.address : hidden(line.address), name: line.name, relation: line.relation,
            on: send.some(item => item.key === line.key), optedOut: line.optedOut, ...(line.bounced ? { bounced: true } : {}), got: line.got,
            people: line.people.length < family.reach.length ? namesOf(line.people) : null, before: line.before.length ? namesOf(line.before) : null,
          })),
        })),
        samples: [several, one].flatMap(item => (item ? [{ name: item.names, subject: item.subject, text: item.text }] : [])),
        size: channel === 'sms' && longest ? { characters: longest.length, parts: Math.max(...all.map(item => smsParts(item.text))) } : null,
        replyElsewhere: [...new Set(elsewhere.map(item => schoolSender(item.locationId)?.name || item.locationId))],
        deliveryOn: channelLive(env, channel), testMode: outboundRestricted(env), quietHours: quietNow(env, channel, now), sent: false,
      },
    };
  }

  if (ready.length > SEND_BATCH) throw new CrmError(400, 'too_many_recipients', `Send to ${SEND_BATCH} families or fewer at a time.`);
  const results: { id: string; ids: string[]; status: 'sent' | 'already_sent' | 'held' | 'failed' | 'unclear'; reason: string | null }[] =
    held.map(row => ({ id: row.id, ids: [row.id], status: row.reason === 'already_got' ? 'already_sent' : row.reason === 'unclear' ? 'unclear' : 'held', reason: row.reason }));
  if (ready.length) {
    const deps = depsFor(pool, env, input.deps);
    const messageId = await openMessage(pool, actor, event, words, sendId, audience);
    const done = new Map<Outgoing, { told: Told; reason: string | null }>();
    for (const { family, send } of ready) {
      for (const item of send) if (!done.has(item)) done.set(item, await sendOne(pool, env, deps, words, pictures, messageId, item, now));
      const told = send.map(item => done.get(item)!);
      const has = (what: Told) => told.some(row => row.told === what);
      results.push({
        id: family.reach[0].person.id, ids: family.reach.map(row => row.person.id),
        status: has('sent') ? 'sent' : has('already') ? 'already_sent' : has('unclear') ? 'unclear' : 'failed',
        reason: told.find(row => row.reason)?.reason ?? null,
      });
    }
  }
  return { status: 200, body: { channel, sendId, results, removed, moved, sent: results.some(row => row.status === 'sent') } };
}
