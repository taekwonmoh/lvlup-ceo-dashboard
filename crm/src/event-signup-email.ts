/**
 * The email a family gets when somebody signs up for an event: who, what, when, and where. The owner,
 * Dec 26 2026: always on, for every event. No family choice and no school switch turns it off, only
 * the Worker's own PAYMENT_RECEIPTS_ENABLED.
 *
 * Paid online       One email with the payment in it. The payments ledger remembers it, like every
 *                   receipt (sale-receipt.ts). signupOfPayment() here adds who, when, and where.
 * Nothing was paid  A free event, a promo code for everything, the waitlist, or staff. The note that an
 *                   email is owed is saved with the sign-up itself, so only a sign-up made here while
 *                   the switch is on can ever send one: an import or an old sign-up has no note.
 * Added by staff to an event that costs money
 *                   The note waits for the payment at the desk, and both go out in one email. When
 *                   nobody has paid by the next morning, the sign-up email goes out by itself.
 *
 * A note is two rows: audit_log says who signed up and how, and a 'sending' row in
 * transactional_messages, with that row's id in its key, says the email is still owed. Each address has
 * a key of its own, so trying again only reaches the ones who missed it. The note goes away once
 * everybody has the email. One that did not go out is tried once more by the morning job, and then the
 * desk gets a task.
 *
 * Never for belt tests, private lessons, or birthday parties. Nothing here can stop a sign-up: it is
 * saved first, and an email that fails only changes what the page says.
 */
import { chicagoToday } from './dates.ts';
import { spotChargeOpen } from './desk-due.ts';
import { normalizeEventType } from './cross-brand-events.ts';
import { isMadeUpEmail } from './email-send.ts';
import type { EventOrder } from './event-orders.ts';
import { addedPersonName } from './family-logins.ts';
import { buyerEmail, loadPayer } from './family-payer.ts';
import { FIRST_CLASS_PLACES } from './first-class.ts';
import { isFirstClassSchool } from './first-class-titles.ts';
import { loadPaidPayment, saleReceiptKey, type PaidPayment } from './money-back.ts';
import { recipientKey } from './outbound.ts';
import { isPartyLocation, partyPlace } from './party-words.ts';
import { isSeparate } from './payer-scope.ts';
import { accountEmailDeps, applyPaymentFollowUp, receiptEmailsSending, type FollowUpDeps } from './payment-followup.ts';
import type { Queryable } from './payment-link.ts';
import { addPaymentTask } from './payment-tasks.ts';
import { isPrivateLessonRow } from './private-lessons.ts';
import { isUuid, type Sql } from './query.ts';
import type { ReceiptStatus } from './sale-receipt.ts';
import { schoolSender } from './school-senders.ts';
import { ENTRY_COLUMNS, entryFrom } from './tournament-entries.ts';
import { resolveTransactionalContact, type SignupWords, type TransactionalOutcome } from './transactional.ts';

/**
 * What the page says about the email. later: it did not go out yet, and the morning job tries again.
 * with_payment: it goes out with the receipt when the desk takes the money, or the next morning.
 * only_with_payment: the event is today, so there is no next morning. none: this sends no email.
 */
export type SignupEmail = {
  status: 'sent' | 'later' | 'no_email' | 'bounced' | 'off' | 'with_payment' | 'only_with_payment' | 'none';
  /** Where it went. Empty when it was not sent, or when this person may not be told. */
  to: string[];
  /** When it was sent: the other address on file, if that one does not work. Never on the public page. */
  bounced?: string[];
};

const ACTION = 'event_signup';
const KEY = 'event-signup:';
/** On the note that waits. Empty once the mail service was asked, because then its key matters. */
const WAITING = 'waiting';
const WAITING_PAYMENT = 'waiting_payment';
const WITH_RECEIPT = 'with_receipt';
/** The page does not keep a family waiting longer than this. The morning job looks at what was left. */
const PAGE_WAITS_MS = 8_000;
const LATE_MS = 60_000;

const say = (event: string, err: unknown) =>
  console.error(JSON.stringify({ event, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));

/** The answer, or `instead` when it takes too long. What was started goes on by itself. */
export async function soonOr<T>(work: Promise<T>, instead: T, ms = PAGE_WAITS_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<T>(resolve => { timer = setTimeout(() => resolve(instead), ms); })]);
  } finally { clearTimeout(timer); }
}

// ---------------------------------------------------------------------------
// The event in words.
// ---------------------------------------------------------------------------

type EventRow = {
  id: string; name: string; brand: string | null; location_id: string | null; event_type: string; first_day: string | null; last_day: string | null;
  start_time: string | null; end_time: string | null; cancelled_at: unknown; instructor_id: unknown; rank_advancement: boolean | null; tournament: boolean | null;
};

const loadEvent = async (db: Sql, id: string): Promise<EventRow | null> => (await db.query(
  `select id, name, brand, location_id, event_type, starts_on::text as first_day, coalesce(ends_on, starts_on)::text as last_day,
          start_time, end_time, cancelled_at, instructor_id, rank_advancement, tournament from events where id = $1`, [id])).rows[0] as EventRow || null;

/** Belt tests, private lessons, and birthday parties have their own messages. A canceled event, or one that is over, has none. */
export function sendsSignupEmail(event: Omit<EventRow, 'id' | 'brand' | 'location_id'>, today = chicagoToday()): boolean {
  const type = normalizeEventType(event.event_type);
  const name = String(event.name || '');
  if (type === 'belt_test' || event.rank_advancement === true || (type === 'other' && /\bbelt[\s-]*test/i.test(name))) return false;
  if (type === 'party' && /birthday/i.test(name)) return false;
  return !isPrivateLessonRow(event) && event.cancelled_at == null && !(event.last_day && event.last_day < today);
}

const weekday = (on: string) => new Date(`${on}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' });
function clock(value: unknown): string | null {
  const [, hour, minute] = /^(\d{1,2}):(\d{2})/.exec(String(value ?? '').trim()) || [];
  if (hour == null || Number(hour) > 23 || Number(minute) > 59) return null;
  return `${Number(hour) % 12 || 12}:${minute} ${Number(hour) < 12 ? 'AM' : 'PM'}`;
}

/** "Tuesday, December 29, 8:00 AM to 12:00 PM". Null when the day is not known. */
export function eventWhen(event: Pick<EventRow, 'first_day' | 'last_day' | 'start_time' | 'end_time'>): string | null {
  if (!event.first_day) return null;
  const days = event.last_day && event.last_day > event.first_day ? `${weekday(event.first_day)} to ${weekday(event.last_day)}` : weekday(event.first_day);
  const [start, end] = [clock(event.start_time), clock(event.end_time)];
  return start ? `${days}, ${start}${end && end !== start ? ` to ${end}` : ''}` : days;
}

/** The street address the CRM already uses for that school's free classes and birthday parties. */
export const schoolStreet = (locationId: string): string | null =>
  isPartyLocation(locationId) ? partyPlace(locationId).address : isFirstClassSchool(locationId) ? FIRST_CLASS_PLACES[locationId].address : null;

/** An event for every school has no one place. A tournament is often somewhere else, and an event has no field that says where. */
function eventWhere(event: EventRow): string | null {
  const school = event.location_id ? schoolSender(event.location_id) : null;
  if (!school || event.tournament === true || normalizeEventType(event.event_type) === 'tournament') return null;
  return [school.name, schoolStreet(school.id)].filter(Boolean).join(', ');
}

const SAME_TOWN: Record<string, string> = { waunakee: 'goninjaW', verona: 'goninjaV', goninjaW: 'waunakee', goninjaV: 'verona' };
/**
 * Whose name is on the email. A Go Ninja event never comes from LVLUP, whatever school the family goes to.
 * An event staff made for all schools has no brand, so it comes from the family's own school.
 */
export function senderOf(event: Pick<EventRow, 'location_id' | 'brand'>, home: string | null): string | null {
  if (event.location_id) return event.location_id;
  const own = home ? schoolSender(home) : null;
  if (own && (!event.brand || own.brand === event.brand)) return own.id;
  return own && SAME_TOWN[own.id] ? SAME_TOWN[own.id] : event.brand === 'goninja' ? 'goninjaW' : own ? null : 'waunakee';
}

// ---------------------------------------------------------------------------
// The people.
// ---------------------------------------------------------------------------

type Person = {
  id: string; status: string; event_id: string; member_id: string | null; lead_id: string | null; family_id: string | null; home: string | null;
  first: string; full: string; lead_parent: string | null;
};

const PEOPLE = `select r.id::text as id, r.status, r.event_id::text as event_id, r.member_id::text as member_id, r.lead_id::text as lead_id, r.family_id::text as family_id,
    coalesce(m.location_id, l.location_id) as home,
    coalesce(nullif(btrim(m.first_name), ''), nullif(btrim(l.child_name), ''), btrim(l.guardian_name), '') as first,
    coalesce(nullif(btrim(concat_ws(' ', m.first_name, m.last_name)), ''), nullif(btrim(l.child_name), ''), btrim(l.guardian_name), '') as full,
    case when l.source = 'event_page' then l.guardian_name end as lead_parent
  from event_registrations r left join members m on m.id = r.member_id left join leads l on l.id = r.lead_id`;

/** Anybody can type a name on the public page, so what looks like a web address is taken apart. */
export const plainName = (name: string) => name.replace(/[^\p{L}\p{M}\p{N} .,'’()-]/gu, ' ').replace(/\.(?=\S)/g, '. ').replace(/\s+/g, ' ').trim().slice(0, 60);
const firstWord = (name: unknown) => plainName(String(name ?? '')).split(' ')[0] || '';

/** First names, or full names when two of them are the same. */
function namesOf(people: Person[]): (which: Person[]) => string[] {
  const firsts = people.map(person => person.first.toLowerCase());
  const twice = new Set(firsts).size < firsts.length;
  return which => which.map(person => plainName(twice ? person.full : person.first) || 'Your guest');
}

const real = (emails: unknown[]): string[] => [...new Map(emails.filter(email => email && !isMadeUpEmail(email))
  .map(email => [String(email).trim().toLowerCase(), String(email).trim()])).values()];

/** Whoever signed up, and the second email they have on file. Not when that is really the other payer's own address. */
async function withSecond(db: Queryable, email: string | null): Promise<{ emails: string[]; name: string }> {
  if (!email) return { emails: [], name: '' };
  const parent = (await db.query(
    `select g.first_name, case when not exists (
              select 1 from payment_split_payers me join payment_split_payers p on p.split_id = me.split_id and p.guardian_id <> me.guardian_id join guardians other on other.id = p.guardian_id
               where me.guardian_id = g.id and lower(btrim(other.email)) = lower(btrim(g.secondary_email))) then g.secondary_email end as secondary_email
       from guardians g where lower(btrim(g.email)) = lower(btrim($1)) order by g.created_at limit 1`, [email])).rows[0];
  return { emails: real([email, parent?.secondary_email]), name: firstWord(parent?.first_name) };
}

/** Who is greeted at each address. An address that is another parent's own is greeted by their name, never by the first reader's. */
async function greeting(db: Queryable, emails: string[], first: string): Promise<(email: string) => string> {
  const rest = emails.slice(1).map(email => email.toLowerCase());
  const others = new Map(rest.length ? (await db.query(
    `select distinct on (lower(btrim(email))) lower(btrim(email)) as email, first_name from guardians where lower(btrim(email)) = any($1::text[]) order by lower(btrim(email)), created_at`, [rest]))
    .rows.map(row => [String(row.email), firstWord(row.first_name)] as const) : []);
  return email => others.get(email.trim().toLowerCase()) ?? first;
}

/** Staff did it: the family's payer, with the second email. Then any parent or adult student whose address is real. */
async function familyEmails(db: Queryable, person: Person): Promise<string[]> {
  const found = real((await resolveTransactionalContact(db as unknown as Sql, { familyId: person.family_id, memberId: person.member_id, leadId: person.lead_id })).emails || []);
  if (found.length || !person.family_id) return found;
  const others = (await db.query(
    `select g.email from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = $1
      union all select m.email from members m where m.id = $2 and not exists (select 1 from guardian_families gf where gf.family_id = $1)`,
    [person.family_id, person.member_id])).rows;
  return real([(await loadPayer(db, person.family_id)).email, ...others.map(row => row.email)]).slice(0, 1);
}

/**
 * One email to each address, one after another. `sent` when somebody has it now, also from an earlier try.
 * missed: it did not go out, or nobody can tell. bounced: that address does not work, so trying again is no use.
 */
export async function tellEach(emails: string[], one: (email: string) => Promise<ReceiptStatus>): Promise<{ status: ReceiptStatus; to: string[]; missed: string[]; bounced: string[] }> {
  const told: Array<{ email: string; status: ReceiptStatus }> = [];
  for (const email of emails) told.push({ email, status: await one(email) });
  const those = (...which: ReceiptStatus[]) => told.filter(row => which.includes(row.status)).map(row => row.email);
  return {
    status: (['sent', 'sending', 'not_sent', 'off', 'bounced'] as const).find(status => those(status).length) || 'no_email',
    to: those('sent'), missed: those('not_sent', 'sending'), bounced: those('bounced'),
  };
}

const answered = (status: SignupEmail['status'], to: string[], bounced: string[]): SignupEmail => ({ status, to, ...(status === 'sent' && bounced.length ? { bounced } : {}) });

/** Who has it already, read from what was written down when each one went out. */
async function whoHasIt(db: Queryable, emails: string[], keyOf: (email: string) => string): Promise<{ to: string[]; bounced: string[] }> {
  const sent = (await db.query(`select idempotency_key as key from transactional_messages where kind = 'receipt' and status = 'sent' and idempotency_key = any($1::text[])`, [emails.map(keyOf)])).rows.map(row => row.key);
  const bad = (await db.query(`select address from message_suppressions where channel = 'email' and reason = 'bounced' and address = any($1::text[])`, [emails.map(email => email.toLowerCase())])).rows.map(row => row.address);
  const to = emails.filter(email => sent.includes(keyOf(email)));
  return { to, bounced: emails.filter(email => !to.includes(email) && bad.includes(email.toLowerCase())) };
}

/** For somebody who is not signed in: anybody can type a parent's email, so only that one is ever named, not the other one on file. */
export const onlyTyped = (email: SignupEmail, typed: string | null): SignupEmail =>
  ({ status: email.status, to: email.to.filter(one => one.toLowerCase() === String(typed || '').trim().toLowerCase()) });

function wordsFor(event: EventRow, people: Person[], waitedFor: string | null = null): Omit<SignupWords, 'parentName'> {
  const names = namesOf(people);
  return {
    going: names(people.filter(person => person.status === 'registered')), waiting: names(people.filter(person => person.status === 'waitlisted')),
    eventName: event.name, when: eventWhen(event), where: eventWhere(event), waitedFor,
  };
}

/** Which events of a tournament each of them signed up for. Nothing for any other event, or before events were picked. */
async function competingIn(db: Queryable, event: EventRow, people: Person[]): Promise<string[]> {
  if (normalizeEventType(event.event_type) !== 'tournament') return [];
  const rows = (await db.query(`select ${ENTRY_COLUMNS} from tournament_entries t where t.registration_id = any($1::uuid[])`, [people.map(person => person.id)])).rows;
  const entries = people.map(person => rows.find(row => String(row.registration_id) === person.id));
  const names = namesOf(people)(people);
  return entries.flatMap((row, index) => {
    const events = row ? entryFrom(row).eventNames.join(', ') : '';
    return events ? [`Events${people.length > 1 ? ` for ${names[index]}` : ''}: ${events}.`] : [];
  });
}

// ---------------------------------------------------------------------------
// Nothing was paid: the note, and its email.
// ---------------------------------------------------------------------------

export type SignupSaved = { id: string; status: string };
export type SignupNote = {
  eventId: string;
  saved: SignupSaved[];
  /** Who signed up. Null: staff did it, or nobody was signed in, so it goes to the family. */
  email: string | null;
  /** The event costs money and the desk has not taken it, so the email waits for the payment. */
  unpaid?: boolean;
  /** Staff gave them a spot here from the waitlist of this event. */
  waitedFor?: string | null;
  /** From the online checkout. The guest may have a spot staff added before, and an email about it. */
  ordered?: boolean;
};

/**
 * Write down, in the sign-up's own transaction, that an email is owed. Null when none is: emails are
 * off, nobody new signed up, or this kind of event sends none. A problem here never undoes the sign-up.
 */
export async function noteSignup(client: Sql, followUp: FollowUpDeps | undefined, note: SignupNote): Promise<string | null> {
  if (!note.saved.length || !receiptEmailsSending(followUp)) return null;
  await client.query('savepoint signup_note');
  try {
    const event = await loadEvent(client, note.eventId);
    if (!event || !sendsSignupEmail(event)) return null;
    if (note.ordered) {
      const ids = note.saved.map(row => row.id);
      if (await allTold(client as unknown as Queryable, event.id, ids)) return null;
      // The one that waited for a payment at the desk has nothing to wait for now. This one tells it all.
      for (const old of await takeNotes(client as unknown as Queryable, ids)) await dropNote(client as unknown as Queryable, old);
    }
    const home = (await client.query(`${PEOPLE} where r.id = $1`, [note.saved[0].id])).rows[0]?.home as string | null;
    const school = senderOf(event, home);
    if (!school) return null;
    const { id } = (await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, $2, 'event_registration', $3, $4, $5::jsonb) returning id::text as id`,
      [note.email, ACTION, note.saved[0].id, school, JSON.stringify({
        eventId: note.eventId, registrations: note.saved.map(row => row.id), was: note.saved.map(row => row.status), waitedFor: note.waitedFor || null,
      })])).rows[0];
    await client.query(
      `insert into transactional_messages (kind, channel, idempotency_key, location_id, status, reason) values ('receipt', 'email', $1, $2, 'sending', $3)`,
      [KEY + id, school, note.unpaid ? WAITING_PAYMENT : WAITING]);
    return id as string;
  } catch (err) {
    say('event_signup_note_failed', err);
    await client.query('rollback to savepoint signup_note');
    return null;
  }
}

type Waiting = { people: Person[]; event: EventRow; school: string; email: string | null; waitedFor: string | null };

/** The people of a note who still have what it says. Who left, or got a spot since, was told another way. */
async function loadNote(db: Queryable, id: string): Promise<Waiting | null> {
  const note = (await db.query(`select actor_email, location_id, detail from audit_log where id = $1 and action = $2`, [id, ACTION])).rows[0];
  if (!note) return null;
  const detail = note.detail as { registrations: string[]; was: string[]; waitedFor: string | null };
  const rows = (await db.query(`${PEOPLE} where r.id = any($1::uuid[])`, [detail.registrations])).rows as Person[];
  const people = detail.registrations.map((one, index) => rows.find(row => row.id === one && row.status === detail.was[index])).filter((row): row is Person => !!row);
  const event = people.length ? await loadEvent(db as unknown as Sql, people[0].event_id) : null;
  if (!event || !sendsSignupEmail(event)) return null;
  return { people: people.filter(person => person.event_id === event.id), event, school: String(note.location_id), email: note.actor_email as string | null, waitedFor: detail.waitedFor };
}

type Readers = { emails: string[]; name: string };
async function readersOf(db: Queryable, note: Waiting): Promise<Readers> {
  const [first] = note.people;
  if (note.email) {
    const found = await withSecond(db, note.email);
    // An adult a parent added. Then an adult student who signed up alone, or somebody with no login.
    return { ...found, name: found.name || firstWord(await addedPersonName(db as unknown as Sql, first.family_id, note.email)) || firstWord(first.lead_parent) || (first.member_id && note.people.length === 1 ? firstWord(first.first) : '') };
  }
  const emails = await familyEmails(db, first);
  return { emails, name: (await withSecond(db, emails[0] || null)).name };
}

const told = (note: Pick<Waiting, 'people' | 'event'>) =>
  `${note.people.map(person => person.full).join(', ')}: ${note.event.name}${eventWhen(note.event) ? `, ${eventWhen(note.event)}` : ''}. `;

/** "Chasen Sample: Spring Camp, Tuesday, December 29, 8:00 AM. " for a task about an email that came back. Empty when they left since. */
export async function signupInWords(db: Queryable, key: string): Promise<string> {
  const note = await loadNote(db, key.split(':')[1]);
  return note ? told(note) : '';
}

const dropNote = (db: Queryable, id: string) => db.query(
  `delete from transactional_messages where kind = 'receipt' and status = 'sending' and (idempotency_key = $1 or starts_with(idempotency_key, $1 || ':'))`, [KEY + id]);

/** One address has the email and another may not. */
const partlyTold = (to: string[], missed: string[]) => `The email went to ${to.join(' and ')}, but it may not have reached ${missed.join(' and ')}.`;

type NoteAnswer = SignupEmail & { missed: string[]; note?: Waiting };

/** Null when the desk took the money a moment ago: then the receipt carries it. */
async function sendNote(db: Queryable, followUp: FollowUpDeps, id: string): Promise<NoteAnswer | null> {
  const note = await loadNote(db, id);
  if (!note) { await dropNote(db, id); return { status: 'none', to: [], missed: [] }; }
  const { emails, name } = await readersOf(db, note);
  if (!emails.length) return { status: 'no_email', to: [], missed: [], note };
  // From here it no longer waits for a payment, so a receipt does not tell it a second time.
  const mine = await db.query(
    `update transactional_messages set reason = null where kind = 'receipt' and idempotency_key = $1 and status = 'sending' and reason is distinct from $2`, [KEY + id, WITH_RECEIPT]);
  if (!mine.rowCount) return null;
  const words = { ...wordsFor(note.event, note.people, note.waitedFor), events: await competingIn(db, note.event, note.people) };
  const hello = await greeting(db, emails, name);
  const { status, to, missed, bounced } = await tellEach(emails, async email => {
    const { receipt } = await applyPaymentFollowUp(accountEmailDeps(followUp, db), {
      outcome: 'charged', source: 'event', locationId: note.school, amountCents: 0, on: chicagoToday(), invoiceNumber: '', receiptKey: `${KEY}${id}:${recipientKey(email)}`, transactionId: null,
      purpose: note.event.name, memberId: note.people[0].member_id, familyId: note.people[0].family_id, email, signup: { ...words, parentName: hello(email) },
    });
    return emailAnswer(receipt);
  });
  if (status === 'sent' && !missed.length) await dropNote(db, id);
  return { ...answered(status === 'sent' || status === 'bounced' || status === 'off' ? status : 'later', to, bounced), missed, note };
}

/** What the mail service said, in the words every receipt uses. */
export function emailAnswer(receipt: TransactionalOutcome | null): ReceiptStatus {
  if (receipt?.status === 'sent' || receipt?.status === 'duplicate') return 'sent';
  if (receipt?.status === 'disabled') return 'off';
  if (receipt?.status === 'sending') return 'sending';
  return receipt?.status === 'suppressed' ? 'bounced' : 'not_sent';
}

/**
 * Send the email of a sign-up that was just saved, and say what happened. Never throws: the sign-up is done.
 * `desk`: staff read the answer and can ask the family for an email, so no email or a bad one needs no task.
 */
export async function emailSignup(db: Queryable, followUp: FollowUpDeps | undefined, id: string | null, desk = false): Promise<SignupEmail> {
  if (!receiptEmailsSending(followUp)) return { status: 'off', to: [] };
  if (!id) return { status: 'none', to: [] };
  const work = async (): Promise<SignupEmail> => {
    try {
      const waits = (await db.query(`select reason from transactional_messages where kind = 'receipt' and idempotency_key = $1 and status = 'sending'`, [KEY + id])).rows[0]?.reason === WAITING_PAYMENT;
      if (waits) {
        const note = await loadNote(db, id);
        if (note && !(await readersOf(db, note)).emails.length) return { status: 'no_email', to: [] };
        return { status: note?.event.last_day && note.event.last_day <= chicagoToday() ? 'only_with_payment' : 'with_payment', to: [] };
      }
      const sent = await sendNote(db, followUp!, id);
      if (!sent) return { status: 'later', to: [] };
      if (desk && (sent.status === 'no_email' || sent.status === 'bounced')) await dropNote(db, id);
      return answered(sent.status, sent.to, sent.bounced || []);
    } catch (err) {
      say('event_signup_email_failed', err);
      return { status: 'later', to: [] };
    }
  };
  return soonOr(work(), { status: 'later', to: [] });
}

/** The last note about these sign-ups, and what became of it. */
async function lastNote(db: Queryable, registrationIds: string[]): Promise<{ id: string; status: string } | null> {
  if (!registrationIds.length) return null;
  return (await db.query(
    `select a.id::text as id, t.status from audit_log a join transactional_messages t on t.kind = 'receipt' and t.status in ('sent', 'sending')
        and (t.idempotency_key = $3 || a.id::text or starts_with(t.idempotency_key, $3 || a.id::text || ':'))
      where a.entity_type = 'event_registration' and a.entity_id = any($1::uuid[]) and a.action = $2 order by a.at desc, t.status desc limit 1`,
    [registrationIds, ACTION, KEY])).rows[0] as { id: string; status: string } || null;
}

/** The same press again, or a page that lost the answer. No address: the other parent may have been the one who signed up. */
export async function earlierSignupEmail(db: Queryable, followUp: FollowUpDeps | undefined, registrationIds: string[]): Promise<SignupEmail> {
  if (!receiptEmailsSending(followUp)) return { status: 'off', to: [] };
  const row = await lastNote(db, registrationIds);
  return { status: !row ? 'none' : row.status === 'sent' ? 'sent' : 'later', to: [] };
}

// ---------------------------------------------------------------------------
// Something was paid: the sign-up is told in the receipt.
// ---------------------------------------------------------------------------

export type PaidSignup = {
  /** The words for one address. Each reader is greeted by their own name. */
  words: (email: string | null) => SignupWords; emails: string[];
  /** Two people pay for this family. What one of them paid is never in an email to the other one, or to anybody when nobody knows who paid. */
  noMoney: (email: string) => boolean;
  /** Whoever paid. Their email has the key of the plain receipt, so they never get both. */
  buyer: string | null;
  /** The emails that waited for this payment. This one tells it all. */
  noteIds: string[];
  /** The task for the desk when one address has it and another may not. */
  missedTask: (to: string[], missed: string[]) => { title: string; body: string };
};

const MISSED_TITLE = 'A sign-up email could not be sent';
const missedTask = (about: Pick<Waiting, 'people' | 'event'>): PaidSignup['missedTask'] => (to, missed) => ({
  title: MISSED_TITLE, body: `${told(about)}${partlyTold(to, missed)} Please make sure they know the day, the time, and the place.`,
});

/** The key of one address's email about a payment. */
export const paidEmailKey = (paid: Pick<PaidPayment, 'transactionId' | 'paymentRef'>, email: string, buyer: string | null) =>
  saleReceiptKey(paid) + (email.toLowerCase() === buyer?.trim().toLowerCase() ? '' : `:${recipientKey(email)}`);

/** The emails that wait for a payment for these spots go out with it from now on. */
const takeNotes = async (db: Queryable, registrationIds: string[]): Promise<string[]> => (await db.query(
  `update transactional_messages t set reason = $4 from audit_log a
    where a.entity_type = 'event_registration' and a.entity_id = any($1::uuid[]) and a.action = $2
      and t.kind = 'receipt' and t.idempotency_key = $3 || a.id::text and t.status = 'sending' and t.reason in ($4, $5) returning a.id::text as id`,
  [registrationIds, ACTION, KEY, WITH_RECEIPT, WAITING_PAYMENT])).rows.map(row => String(row.id));

/** All of them were told already that they have this spot: staff added them, and that email went out before the payment was clear. */
async function allTold(db: Queryable, eventId: string, registrationIds: string[]): Promise<boolean> {
  const rows = (await db.query(
    `select distinct a.entity_id::text as id from audit_log a join transactional_messages t on t.kind = 'receipt' and t.status = 'sent' and starts_with(t.idempotency_key, $3 || a.id::text || ':')
      where a.entity_type = 'event_registration' and a.entity_id = any($1::uuid[]) and a.action = $2 and a.detail->>'eventId' = $4 and a.detail->'was'->>0 = 'registered'`,
    [registrationIds, ACTION, KEY, eventId])).rows;
  return rows.length === registrationIds.length;
}

/**
 * The sign-up a payment was for, or null for any other payment. Null too when nobody on it still has
 * the spot, the event is canceled or over, or they were all told before: then the family gets the plain receipt.
 */
export async function signupOfPayment(db: Queryable, paid: PaidPayment): Promise<PaidSignup | null> {
  if (paid.source === 'event') {
    const order = (await db.query(
      `select o.id, o.buyer_name, o.attendees, exists (select 1 from tournament_prepaid_extras x where x.order_id = o.id) as added from event_orders o join manual_payments p on p.claim_key = o.claim_key where p.payment_ref = $1 and p.entry_type = 'payment' and o.status = 'paid' limit 1`,
      [paid.paymentRef])).rows[0];
    if (!order) return null;
    // In the order the family picked them.
    const picked = (order.attendees as Array<{ memberId: string | null }>).map(person => person.memberId);
    // Somebody who already paid and only added an event keeps the spot they had, so the order is on the paid list and not on the spot.
    const all = ((await db.query(
      `${PEOPLE} where r.order_id = $1 or r.id in (select p.registration_id from tournament_prepaid_extras x join tournament_prepaid p on p.id = x.prepaid_id where x.order_id = $1 and p.removed_at is null)`, [order.id])).rows as Person[])
      .sort((a, b) => picked.indexOf(a.member_id) - picked.indexOf(b.member_id));
    const people = all.filter(person => person.status === 'registered');
    const event = people.length ? await loadEvent(db as unknown as Sql, people[0].event_id) : null;
    if (!event || !sendsSignupEmail(event) || people.some(person => person.event_id !== event.id)) return null;
    if (!order.added && await allTold(db, event.id, people.map(person => person.id))) return null;
    const buyer = await buyerEmail(db, paid);
    const { emails, name } = await withSecond(db, buyer);
    // Staff added them while the payment was being checked, and that email still waits.
    const noteIds = await takeNotes(db, people.map(person => person.id));
    const words: Omit<SignupWords, 'parentName'> = { ...wordsFor(event, people), events: await competingIn(db, event, people) };
    const hello = await greeting(db, emails, name || firstWord(order.buyer_name));
    // Somebody was taken off since. The payment is still the whole one, so it says who it was for.
    if (all.length > people.length) words.paidFor = namesOf(all)(all);
    return { words: email => ({ ...words, parentName: hello(email || '') }), emails, noMoney: () => false, buyer, noteIds, missedTask: missedTask({ people, event }) };
  }
  // The desk took it for one spot. The first payment for that spot carries the email that waited for it.
  const spot = paid.lines.length === 1 ? paid.lines[0].refId : null;
  if (!spot || !isUuid(spot)) return null;
  const [noteId] = await takeNotes(db, [spot]);
  if (!noteId) return null;
  const note = await loadNote(db, noteId);
  if (!note) { await dropNote(db, noteId); return null; }
  const family = await readersOf(db, note);
  const buyer = await buyerEmail(db, paid);
  // Two payers, now or before: what one of them paid is only for that one, and their own second email. The other one reads about the sign-up only.
  const two = !!paid.payerGuardianId || await isSeparate(db, paid.familyId || note.people[0].family_id);
  const payer = buyer && (two || !family.emails.some(email => email.toLowerCase() === buyer.toLowerCase())) ? await withSecond(db, buyer) : family;
  const words = { ...wordsFor(note.event, note.people, note.waitedFor), events: await competingIn(db, note.event, note.people) };
  const emails = two ? real([...payer.emails, ...family.emails]) : payer.emails;
  const hello = await greeting(db, emails, payer.name);
  const theirs = (email: string) => payer.emails.some(own => own.toLowerCase() === email.trim().toLowerCase());
  return {
    // An address staff typed in is nobody we know, so with two payers it is greeted by no name.
    words: email => ({ ...words, parentName: two && email && !emails.some(one => one.toLowerCase() === email.trim().toLowerCase()) ? '' : hello(email || '') }),
    emails, noMoney: email => two && (!buyer || !theirs(email)), buyer, noteIds: [noteId], missedTask: missedTask(note),
  };
}

/** The receipt went out with the sign-up in it. */
export async function signupTold(db: Queryable, noteIds: string[]): Promise<void> {
  for (const id of noteIds) await dropNote(db, id);
}

/** What happened to the email of an online order, for a second press or a page that was loaded again. */
export async function orderSignupEmail(db: Queryable, followUp: FollowUpDeps | undefined, order: Pick<EventOrder, 'id' | 'claimKey' | 'status'> & { quote: { totalCents: number }; buyerEmail: string }): Promise<SignupEmail | null> {
  if (order.status !== 'paid') return null;
  if (!receiptEmailsSending(followUp)) return { status: 'off', to: [] };
  const { emails } = await withSecond(db, order.buyerEmail);
  if (order.quote.totalCents > 0) {
    const row = (await db.query(`select payment_ref::text as ref, receipt_status from manual_payments where claim_key = $1 and entry_type = 'payment' limit 1`, [order.claimKey])).rows[0];
    const paid = row && await loadPaidPayment(db, { paymentRef: String(row.ref) });
    if (!paid) return { status: 'later', to: [] };
    const saved = row.receipt_status;
    const { to, bounced } = await whoHasIt(db, emails, email => paidEmailKey(paid, email, order.buyerEmail));
    if (to.length || saved === 'sent') return answered('sent', to, bounced);
    // Nothing on file works. The payment itself only says so after the morning job.
    if (!saved && emails.length && bounced.length === emails.length) return { status: 'bounced', to: [] };
    return { status: saved === 'no_email' || saved === 'bounced' || saved === 'off' ? saved : saved === 'not_asked' ? 'none' : 'later', to: [] };
  }
  const note = await lastNote(db, (await db.query(`select id::text as id from event_registrations where order_id = $1`, [order.id])).rows.map(row => String(row.id)));
  if (note?.status !== 'sent') return { status: note ? 'later' : 'none', to: [] };
  const { to, bounced } = await whoHasIt(db, emails, email => `${KEY}${note.id}:${recipientKey(email)}`);
  return answered('sent', to, bounced);
}

// ---------------------------------------------------------------------------
// The morning job.
// ---------------------------------------------------------------------------

/**
 * Sign-up emails that are still owed: one that did not go out, one whose request stopped half way, and
 * one for a spot the desk has not been paid for. Tried once, and then the desk gets a task. While a
 * payment for the spot is still being checked it waits, but not past the day before the event. While the
 * emails are turned off the notes are thrown away, so turning them on never writes about an old sign-up.
 */
export async function sendLateSignupEmails(db: Queryable, followUp: FollowUpDeps): Promise<{ found: number; sent: number }> {
  if (!receiptEmailsSending(followUp)) {
    await db.query(`delete from transactional_messages where kind = 'receipt' and status = 'sending' and starts_with(idempotency_key, $1)`, [KEY]);
    return { found: 0, sent: 0 };
  }
  const rows = (await db.query(
    `select a.id::text as id, a.entity_id::text as spot, t.reason,
            (exists (select 1 from manual_payments p where p.ref_id = a.entity_id::text and p.entry_type = 'payment' and p.receipt_status is null)
              or exists (select 1 from event_registrations r join event_orders o on o.id = r.order_id join manual_payments p on p.claim_key = o.claim_key
                          where r.id = a.entity_id and p.entry_type = 'payment' and p.receipt_status is null)) as receipt_waits,
            exists (select 1 from event_registrations r join events e on e.id = r.event_id where r.id = a.entity_id and e.starts_on <= $3::date + 1) as soon,
            t.created_at < now() - interval '30 days' as old
       from transactional_messages t join audit_log a on a.action = $2 and t.idempotency_key = $1 || a.id::text
      where t.kind = 'receipt' and t.status = 'sending' and starts_with(t.idempotency_key, $1) and coalesce(t.taken_at, t.created_at) < now() - interval '10 minutes'
      order by t.created_at limit 200`, [KEY, ACTION, chicagoToday()])).rows;
  let sent = 0;
  const until = Date.now() + LATE_MS;
  for (const row of rows) {
    if (Date.now() > until) break;
    const id = String(row.id);
    // The receipt carries it (sale-receipt.ts). It stays while staff may still press Email receipt.
    if (row.old) { await dropNote(db, id); continue; }
    if (row.reason === WITH_RECEIPT || row.receipt_waits) continue;
    try {
      if (row.reason === WAITING_PAYMENT && !row.soon && await spotChargeOpen(db, String(row.spot))) continue;
      const answer = await sendNote(db, followUp, id);
      if (!answer) continue;
      const { status, to, missed, note } = answer;
      if (status === 'sent') sent += 1;
      // Staff who added a guest with no email read that on the screen, so it is no task.
      const seen = row.reason === WAITING_PAYMENT && status === 'no_email';
      if (note && !seen && (status === 'later' || status === 'no_email' || status === 'bounced')) {
        await addPaymentTask(db, {
          key: `signup-email:${id}`, locationId: note.school, memberId: note.people[0].member_id, title: MISSED_TITLE,
          body: `${told(note)}${status === 'later' ? 'The email may not have gone out.'
            : status === 'bounced' ? 'The email on file does not work.' : 'There is no email on file.'} Please tell the family the day, the time, and the place${status === 'later' ? '.' : ', and ask for an email that works.'}`,
        });
      }
      if (note && status === 'sent' && missed.length) {
        await addPaymentTask(db, { key: `signup-email:${id}`, locationId: note.school, memberId: note.people[0].member_id, ...missedTask(note)(to, missed) });
      }
      // Last: a job that stops before this looks at it again tomorrow, and no task or email is made twice.
      await dropNote(db, id);
    } catch (err) { say('event_signup_late_failed', err); }
  }
  return { found: rows.length, sent };
}
