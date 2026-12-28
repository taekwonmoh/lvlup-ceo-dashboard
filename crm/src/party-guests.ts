/**
 * The guest page and the host page of a birthday party. No login: each has its own link. They keep
 * working when booking on the website is off.
 *
 * :guestCode is the long code, or the short name in goninja.net/p/smith0205. Anybody can guess that
 * name, so the guest page never has a last name, a parent, an email, a phone, another guest, or
 * anything about the host link. :hostCode is the long code or the short one. Nobody can guess either.
 * A stranger can also answer there. So under a short name an answer takes over a line from GymDesk only
 * with the email GymDesk has. With another email it never says that the child was listed, and staff look.
 * One home or phone line can add only a few children to a party in a day.
 *
 *   GET  /v1/public/party-booking/party/:guestCode
 *   POST /v1/public/party-booking/party/:guestCode/rsvp                a family says who is coming
 *   GET  /v1/public/party-booking/party/:guestCode/rsvp/:submitKey     what this family said
 *   POST /v1/public/party-booking/party/:guestCode/rsvp/:submitKey     change it, or nobody comes
 *   GET  /v1/public/party-booking/host/:hostCode
 *   POST /v1/public/party-booking/host/:hostCode/waiver
 *
 * One row for each child. A family sees only its own row. The family that booked sees first
 * names, ages, and who signed, never another family's email, phone, or allergy words. What the
 * desk wrote about a child is in desk_note, and no answer here ever holds it. desk_note_for says
 * for whom it was written, so it never stands next to another child without saying so. A waiver
 * counts as signed only when the words saved for this location were on the page.
 */
import { createHash } from 'node:crypto';
import { CrmError } from './errors.ts';
import { cleanEmail, cleanName } from './events-public.ts';
import { readChildName, readPhone, readWords } from './party-book.ts';
import type { Answer } from './party-orders.ts';
import { newsBox, saveNews } from './party-news.ts';
import { minutesBefore } from './party-orders.ts';
import { partySettings, whenSql, type PartyEnv, type PartySettings } from './party-times.ts';
import {
  cancelRuleWords, COUNTS_FROM_AGE, EXTRA_CHILD_CENTS, guestGoodToKnow, guestLink, hostGoodToKnow, INCLUDED_CHILDREN, MAX_CHILDREN, PARTY_EMAIL, PARTY_PHONE, PARTY_TEXT,
  partyPlace, SET_UP_MINUTES,
} from './party-words.ts';
import { GUEST_SHORT, HOST_SHORT } from './party-short.ts';
import { assertRateLimit, networkOf, takeGuess } from './public-guard.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';

type Db = Pick<Sql, 'query'>;
export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const gone = () => new CrmError(404, 'not_found', `This link does not work. Ask the family that invited you, or call us at ${PARTY_PHONE}.`);
const contacts = { phone: PARTY_PHONE, text: PARTY_TEXT, email: PARTY_EMAIL };

// ---------------------------------------------------------------------------
// The party and who is on its list. Staff use these too.
// ---------------------------------------------------------------------------

export type GuestRow = Record<string, any>;
export type PartyRow = Record<string, any> & { id: string; status: unknown; location_id: string; date: string; time: string; end: string; started: boolean };

const PARTY = `select b.*, ${whenSql('s')}, s.starts_at <= now() as started, o.invoice_number, o.method_label as card_label, o.total_cents as order_cents, o.claim_key,
    to_char(o.created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as paid_on,
    (s.starts_at at time zone 'America/Chicago')::date - (now() at time zone 'America/Chicago')::date as days_ahead,
    to_char(b.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as version
  from party_bookings b join party_slots s on s.id = b.slot_id left join party_orders o on o.id = b.order_id`;

/** A column this file names, never something typed. */
type By = 'id' | 'guest_code' | 'host_code' | 'guest_short' | 'host_short';
export async function loadParty(db: Db, by: By, value: string): Promise<PartyRow | null> {
  return (await db.query(`${PARTY} where b.${by} = $1`, [value])).rows[0] as PartyRow ?? null;
}

/** Locks the party first, so two families taking the last spot are counted one after the other. */
export async function lockParty(client: Sql, by: By, value: string): Promise<PartyRow | null> {
  if (!(await client.query(`select id from party_bookings where ${by} = $1 for update`, [value])).rowCount) return null;
  return loadParty(client, by, value);
}

export async function partyGuests(db: Db, bookingId: string): Promise<GuestRow[]> {
  return (await db.query(`select * from party_rsvps where booking_id = $1 order by is_birthday_child desc, rsvped_at, created_at, guest_token_hash`, [bookingId])).rows;
}

export const isCanceled = (party: { status: unknown }) => party.status !== 'booked';
export const birthdayChildren = (party: PartyRow) => (party.second_child ? 2 : 1);
const coming = (guests: GuestRow[]) => guests.filter(guest => guest.status === 'rsvp');

/** Children who take a spot: the birthday child, or two, and every guest of 4 and up. */
export function countChildren(party: PartyRow, guests: GuestRow[]): number {
  const list = coming(guests);
  const listed = list.filter(guest => guest.is_birthday_child).length;
  return Math.max(0, birthdayChildren(party) - listed) + list.filter(guest => guest.counts_toward_cap).length;
}
export const spotsLeft = (counted: number) => Math.max(0, MAX_CHILDREN - counted);
export const extraChildren = (counted: number) => Math.max(0, counted - INCLUDED_CHILDREN);

/** Under 4 is on the list and takes no spot. An unknown age, from GymDesk, takes one. */
export const isToddler = (age: unknown) => age !== '' && age != null && Number(age) < COUNTS_FROM_AGE;

export const signed = (guest: GuestRow) => guest.waiver_accepted === true;

/** On the list from GymDesk, and nobody answered for this child on our page yet. */
const unclaimed = (guest: GuestRow) => guest.source === 'gymdesk_import' && !guest.submit_key_hash;

type State = 'open' | 'full' | 'closed' | 'canceled';
const stateOf = (party: PartyRow, counted: number): State =>
  (isCanceled(party) ? 'canceled' : party.started ? 'closed' : spotsLeft(counted) < 1 ? 'full' : 'open');

const secondFirst = (party: PartyRow): string | null => party.second_child?.first || null;
/** A party from GymDesk can have only the whole name of the child. Its first word is the first name, and the rest is the last name. */
export function birthdayChild(party: PartyRow): { first: string; last: string } {
  const [first, last] = [String(party.child_first || '').trim(), String(party.child_last || '').trim()];
  if (first) return { first, last };
  const [one, ...rest] = String(party.child_name || '').trim().split(/\s+/);
  return { first: one, last: last || rest.join(' ') };
}
const displayTitle = (party: PartyRow): string => {
  const saved = String(party.party_title || '').trim();
  if (saved) return saved;
  const first = String(party.child_first || '').trim();
  const last = String(party.child_last || '').trim();
  if (first && last) return `${first} ${last}'s Birthday Party`;
  const child = String(party.child_name || '').trim();
  if (child.includes(' ')) return `${child}'s Birthday Party`;
  const hostLast = String(party.host_name || '').trim().split(/\s+/).slice(-1)[0] || 'Family';
  return `${hostLast} Family Birthday Party`;
};
const schoolBrand = (locationId: string): 'goninja' | 'lvlup' => (locationId === 'goninjaW' || locationId === 'goninjaV' ? 'goninja' : 'lvlup');

// ---------------------------------------------------------------------------
// The guest page.
// ---------------------------------------------------------------------------

/** First names only. The title staff or Kiki gave the party often has the last name of the child, so it stays on the host page. */
function guestNames(party: PartyRow): { childFirst: string; title: string; secondChildFirst: string | null } {
  const { first } = birthdayChild(party);
  return { childFirst: first, title: first ? `${first}'s Birthday Party` : 'Birthday Party', secondChildFirst: secondFirst(party) };
}

/** Everything a stranger could read who guesses the short name. Think of that before adding to it. */
async function guestView(db: Db, party: PartyRow): Promise<Record<string, unknown>> {
  const guests = await partyGuests(db, party.id);
  const counted = countChildren(party, guests);
  const state = stateOf(party, counted);
  const { secondChildFirst, ...names } = guestNames(party);
  if (state === 'canceled') return { state, ...names, brand: schoolBrand(party.location_id), ...contacts };
  const { waiver } = await partySettings(db, party.location_id);
  const place = partyPlace(party.location_id);
  return {
    state, ...names, brand: schoolBrand(party.location_id), secondChildFirst, school: place.school, date: party.date, time: party.time, end: party.end,
    address: place.address, mapUrl: place.mapUrl, goodToKnow: guestGoodToKnow(party.location_id, !!waiver), spotsLeft: spotsLeft(counted),
    // A family that said yes in GymDesk takes no new spot, so it can still answer here.
    listedCanAnswer: coming(guests).some(unclaimed), waiver, ...contacts, ...await newsBox(db),
  };
}

/** `id` is the line this child was on when the page showed it. Undefined from a page that does not say. */
type Kid = { first: string; last: string; age: number; id?: string | null };
function readKids(value: unknown, least: number): Kid[] {
  if (!Array.isArray(value) || value.length < least || value.length > 6) throw new CrmError(400, 'bad_child', least ? 'Add 1 to 6 children.' : 'Add up to 6 children.');
  return value.map((child, index) => {
    const name = readChildName(child, value.length > 1 ? `child ${index + 1}` : 'your child');
    const age = Number((child as Record<string, unknown>).age);
    if ((child as Record<string, unknown>).age == null || (child as Record<string, unknown>).age === '' || !Number.isInteger(age) || age < 0 || age > 17) throw new CrmError(400, 'bad_child', `Enter the age of ${name.first}.`);
    const { id } = child as Record<string, unknown>;
    return { ...name, age, id: id === undefined ? undefined : typeof id === 'string' && id ? id : null };
  });
}

/** The signature, when these are the words this location has now. `null` when it has none and families sign at the desk. */
function readSignature(settings: PartySettings, value: unknown): { signer: string; version: string; hash: string } | null | 'changed' {
  if (!settings.waiver) return null;
  const body = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  if (body.agreed !== true) throw new CrmError(400, 'must_sign', 'Read the waiver, type your name, and check the box.');
  if (body.version !== settings.waiver.version) return 'changed';
  return { signer: cleanName(body.signerName, 'The name of the parent who signs'), version: settings.waiver.version, hash: sha256(settings.waiver.text) };
}
const waiverChanged = (settings: PartySettings): Answer => ({
  status: 409, body: { error: { code: 'waiver_changed', message: 'The waiver changed. Nothing was saved. Read it again and sign.' }, waiver: settings.waiver },
});

const sameChild = (guest: GuestRow, kid: Kid) => `${guest.child_first} ${guest.child_last}`.trim().toLowerCase() === `${kid.first} ${kid.last}`.trim().toLowerCase();

const plainName = (...parts: unknown[]) => parts.join('').normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

const guestName = (guest: GuestRow) => plainName(guest.child_first, guest.child_last);
const kidName = (kid: Kid) => plainName(kid.first, kid.last);
const hasEmail = (guest: GuestRow, email: string) => !!guest.parent_email && String(guest.parent_email).toLowerCase() === email.toLowerCase();

/** Our own address stands in GymDesk for families without one, and it is on the page, so it proves nothing. */
const ownEmail = (guest: GuestRow, email: string) => hasEmail(guest, email) && email.toLowerCase() !== PARTY_EMAIL;

/** The child a note from the desk was written for. */
const noteFor = (guest: GuestRow): string => String(guest.desk_note_for || '').trim() || `${guest.child_first} ${guest.child_last}`.trim();
/** True when the note on this line was written for a child with another name. */
export const noteIsForAnother = (guest: GuestRow) => !!guest.desk_note && plainName(noteFor(guest)) !== guestName(guest);
/** The name GymDesk has for this line, or null when the line did not come from GymDesk. */
export const gymdeskName = (guest: GuestRow): string | null => (guest.listed_as ? `${guest.listed_as.child_first ?? ''} ${guest.listed_as.child_last ?? ''}`.trim() || null : null);

/**
 * For each child sent now: `row`, the line this family has for it already, and `place`, the line
 * it was on when its name was fixed. A child whose name was fixed stays on its own line, so no
 * brother or sister is taken for it, and what the desk wrote about that child stays with it.
 */
function ownLines(was: GuestRow[], mine: GuestRow[], kids: Kid[]): Array<{ row?: GuestRow; place?: GuestRow }> {
  const free = [...mine];
  const take = (fits: (guest: GuestRow) => boolean): GuestRow | undefined => {
    const at = free.findIndex(fits);
    return at < 0 ? undefined : free.splice(at, 1)[0];
  };
  const listed = kids.map(kid => take(guest => was.includes(guest) && sameChild(guest, kid)));
  const named = listed.map((row, index) => row ?? take(guest => sameChild(guest, kids[index])));
  // A page that does not say which line a child was on shows them in this order.
  const byPlace = kids.every(kid => kid.id === undefined);
  return named.map((row, index) => {
    const place = listed[index] ? undefined : was.find((guest, at) => free.includes(guest) && (byPlace ? at === index : guest.id === kids[index].id));
    return { row: row ?? take(guest => guest === place), place };
  });
}

/**
 * A family that said yes in GymDesk is on the list already, and answers again here with the new
 * link. Each child takes over its own row, so nobody is counted twice. The name decides, and the
 * email when two have the same name. A line with another name could be a brother or sister, so it
 * is never taken, however close the name is: both stay on the list, and the staff page says so.
 * Only a family's first answer may also take a line that has the same email and first name but
 * less of the last name, and a line in the parent's own name when it is the only one of that email.
 *
 * Under a short name, which a stranger can guess, only lines with this email count (`emailOnly`).
 */
function fromGymdesk(guests: GuestRow[], kids: Kid[], parent: { name: string; email: string }, firstAnswer: boolean, emailOnly: boolean): Array<GuestRow | undefined> {
  const free = guests.filter(guest => unclaimed(guest) && (!emailOnly || ownEmail(guest, parent.email)));
  const theirs = (guest: GuestRow) => hasEmail(guest, parent.email);
  const take = (found: GuestRow | undefined): GuestRow | undefined => {
    if (found) free.splice(free.indexOf(found), 1);
    return found;
  };
  const rows = kids.map(kid => take(free.filter(guest => guestName(guest) === kidName(kid))
    .sort((a, b) => Number(b.status === 'rsvp') - Number(a.status === 'rsvp') || Number(theirs(b)) - Number(theirs(a)))[0]));
  if (!firstAnswer) return rows;
  const other = (guest: GuestRow) => guest.status === 'rsvp' && !guest.is_birthday_child;
  const onlyOne = (found: GuestRow[]) => (found.length === 1 ? found[0] : undefined);
  const lessOfTheName = (kid: Kid) => onlyOne(free.filter(guest => {
    const [had, says] = [plainName(guest.child_last), plainName(kid.last)];
    return other(guest) && theirs(guest) && !!plainName(kid.first) && plainName(guest.child_first) === plainName(kid.first) && (had.startsWith(says) || says.startsWith(had));
  }));
  const emailOf = (guest: GuestRow) => String(guest.parent_email || '').toLowerCase();
  const alone = (guest: GuestRow) => !emailOf(guest) || coming(guests).filter(row => row.source === 'gymdesk_import' && emailOf(row) === emailOf(guest)).length === 1;
  const parents = () => {
    const found = free.filter(guest => other(guest) && guestName(guest) === plainName(parent.name));
    // With another email: only when all such lines are one person's.
    const line = found.find(theirs) ?? found.find(guest => !emailOf(guest)) ?? onlyOne(found);
    return line && alone(line) ? line : undefined;
  };
  return rows.map((row, index) => row ?? take(lessOfTheName(kids[index]))).map(row => row ?? take(parents()));
}

/** What the desk wrote goes along to the line a child is on now, and says who it was written for. */
async function carryNote(client: Sql, from: GuestRow, to: GuestRow): Promise<void> {
  const [note, has] = [String(from.desk_note || '').trim(), String(to.desk_note || '').trim()];
  if (!note || has.includes(note)) return;
  const words = !has ? note : `${has} / ${plainName(noteFor(from)) === plainName(noteFor(to)) ? '' : `Written for ${noteFor(from)}: `}${note}`;
  const about = has ? noteFor(to) : noteFor(from);
  await client.query(`update party_rsvps set desk_note = $2, desk_note_for = $3 where id = $1`, [to.id, words, about]);
  Object.assign(to, { desk_note: words, desk_note_for: about });
}

/** What GymDesk's list says about a line, kept from the moment a family answers for it. */
const LISTED = `jsonb_build_object('child_first', child_first, 'child_last', child_last, 'child_age', child_age, 'parent_name', parent_name, 'parent_email', parent_email, 'parent_phone', parent_phone,
  'status', status, 'participant_role', participant_role, 'counts_toward_cap', counts_toward_cap, 'is_birthday_child', is_birthday_child, 'staff_changed_at', staff_changed_at,
  'waiver_document_code', waiver_document_code, 'waiver_accepted', waiver_accepted, 'waiver_signed_at', waiver_signed_at, 'waiver_signer_name', waiver_signer_name,
  'waiver_version', waiver_version, 'waiver_text_hash', waiver_text_hash)`;
/** The line is as GymDesk listed it again, and nobody answered for it. The note from the desk stays. */
export const GIVE_BACK = `update party_rsvps p set source = 'gymdesk_import', submit_key_hash = null, listed_as = null, allergy_note = '', child_first = l.child_first, child_last = l.child_last,
    child_age = coalesce(l.child_age, ''), parent_name = coalesce(l.parent_name, ''), parent_email = coalesce(l.parent_email, ''), parent_phone = l.parent_phone, status = coalesce(l.status, 'rsvp'),
    participant_role = coalesce(l.participant_role, 'participant'), counts_toward_cap = coalesce(l.counts_toward_cap, true), is_birthday_child = coalesce(l.is_birthday_child, false),
    staff_changed_at = case when p.desk_note <> '' then p.staff_changed_at else l.staff_changed_at end, waiver_document_code = coalesce(l.waiver_document_code, 'birthday_waiver_guest'),
    waiver_accepted = coalesce(l.waiver_accepted, false), waiver_signed_at = l.waiver_signed_at, waiver_signer_name = coalesce(l.waiver_signer_name, ''), waiver_version = l.waiver_version, waiver_text_hash = l.waiver_text_hash
  from jsonb_populate_record(null::party_rsvps, (select listed_as from party_rsvps where id = $1)) l where p.id = $1`;

function alreadyListed(kids: Kid[]): CrmError {
  const names = [...new Set(kids.map(kid => kid.first))];
  const who = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)} are` : `${names[0]} is`;
  return new CrmError(409, 'already_listed', `${who} already on the list. Nothing was saved. To add another child, send only that child. To change an earlier answer, use the phone or computer you answered on, or call us at ${PARTY_PHONE}.`);
}

export const SAME_NAME_REASON = 'Somebody answered on the guest link for a child who is on the list from GymDesk, with another email. Both are on the list now. Ask the family if it is the same child, and take one line off.';

/** How many children one home or phone line can add to one party in a day, on the link that can be guessed. A list has 25. */
const NEW_CHILDREN = 12;
/** The party is locked, so this counts one answer after the other. An answer that is not saved is not counted. */
async function assertFewNew(client: Sql, party: PartyRow, network: string, added: number): Promise<void> {
  if (!network || !added) return;
  const bucket = `party-new|${party.id}|${network}`;
  const day = `now() - interval '24 hours'`;
  await client.query(`delete from public_rate_events where bucket_key = $1 and created_at < ${day}`, [bucket]);
  const had = Number((await client.query(`select count(*)::int as n from public_rate_events where bucket_key = $1`, [bucket])).rows[0].n);
  if (had + added > NEW_CHILDREN) throw new CrmError(429, 'too_many_children', `Too many children were added to this party from one internet connection today. Nothing was saved. Call us at ${PARTY_PHONE} and we will add them.`);
  await client.query(`insert into public_rate_events (bucket_key) select $1 from generate_series(1, $2::int)`, [bucket, added]);
}

async function saveRsvp(pool: SqlPool, by: By, network: string, code: string, submitKey: unknown, body: Record<string, unknown>, change: boolean): Promise<Answer> {
  const key = String(submitKey ?? '');
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(key)) throw new CrmError(400, 'bad_key', 'Refresh the page and try again. Nothing was saved.');
  return withTx(pool, async client => {
    const party = await lockParty(client, by, code);
    if (!party) throw gone();
    const guests = await partyGuests(client, party.id);
    const guessable = by === 'guest_short';
    const keyHash = sha256(`${party.id}:${key}`);
    const mine = guests.filter(guest => guest.submit_key_hash === keyHash);
    if (!change && mine.length) return rsvpAnswer(client, party, mine);
    if (change && !mine.length) throw gone();
    if (isCanceled(party)) throw new CrmError(409, 'party_canceled', 'This party was canceled. Nothing was saved.');
    if (party.started) throw new CrmError(409, 'rsvp_closed', 'This party has started, so the list is closed. Nothing was saved.');
    const kids = readKids(body.children, change ? 0 : 1);
    const settings = await partySettings(client, party.location_id);
    const was = coming(mine);
    // Taking a child off, or fixing an age, does not ask a parent to sign the same words again.
    const signedBefore = change && !body.waiver && settings.waiver
      && kids.every(kid => was.some(guest => sameChild(guest, kid) && signed(guest) && guest.waiver_version === settings.waiver!.version));
    const signature = kids.length && !signedBefore ? readSignature(settings, body.waiver) : null;
    if (signature === 'changed') return waiverChanged(settings);
    const parent = kids.length || body.parentName
      ? { name: cleanName(body.parentName, 'Your name'), email: cleanEmail(body.email), phone: body.phone ? readPhone(body.phone) : null }
      : { name: String(mine[0].parent_name), email: String(mine[0].parent_email), phone: mine[0].parent_phone as string | null };
    const allergies = readWords(body.allergyNote, 500, 'Allergies');
    // Each child keeps its own row: the one this family has for it, also when it was off the list, or the one from GymDesk.
    const own = ownLines(was, mine, kids);
    // The same family answered on another phone. A second line would count the child twice.
    const answered = coming(guests).filter(guest => guest.submit_key_hash && !mine.includes(guest) && hasEmail(guest, parent.email));
    const twice = kids.filter(kid => !was.some(guest => sameChild(guest, kid)) && answered.some(guest => guestName(guest) === kidName(kid)));
    if (twice.length) throw alreadyListed(twice);
    // A fixed name may be the name GymDesk has. Then that line is this child, not a second one.
    const asking = kids.filter((kid, index) => !own[index].row || guestName(own[index].row!) !== kidName(kid));
    const found = fromGymdesk(guests, asking, parent, !change && !answered.length, guessable);
    const rows = kids.map((kid, index) => found[asking.indexOf(kid)] ?? own[index].row);
    // Lines a child moved away from. One that GymDesk listed may be a brother or sister, so it goes back on the list,
    // unless this family answers for that child on another line. A note goes to the child it is about, when that one comes too.
    const named = (name: string | null) => kids.findIndex(kid => kidName(kid) === plainName(name));
    const left = own.flatMap(({ place }, index) => (place && !rows.includes(place) ? [{ from: place, to: rows[named(noteFor(place))] ?? rows[index]! }] : []));
    const givenBack = left.map(move => move.from).filter(guest => guest.listed_as && named(gymdeskName(guest)) < 0);
    const isBirthday = (kid: Kid) => rows[kids.indexOf(kid)]?.is_birthday_child === true;
    const others = countChildren(party, [
      ...guests.filter(guest => !mine.includes(guest) && !found.includes(guest)),
      ...givenBack.map(guest => ({ ...guest, status: 'rsvp', counts_toward_cap: true, is_birthday_child: false, ...guest.listed_as })),
    ]);
    // The birthday child is counted with or without a row.
    const need = kids.filter(kid => !isToddler(kid.age) && !isBirthday(kid)).length;
    // GymDesk may have let more than 25 in. A family that is on the list can still answer for itself.
    if (need && others + need > Math.max(MAX_CHILDREN, countChildren(party, guests))) {
      const room = spotsLeft(others);
      const listed = guessable ? `use the email you gave when you said yes, or call us at ${PARTY_PHONE}` : 'check how the name is spelled';
      throw new CrmError(409, 'party_full', room ? `There is room for ${room} more ${room === 1 ? 'child' : 'children'}. Nothing was saved.` : `The guest list is full. Nothing was saved. ${guests.some(unclaimed) ? `If your child is on the list already, ${listed}. If not, ask` : 'Ask'} the family that invited you.`);
    }
    if (guessable) {
      await assertFewNew(client, party, network, rows.filter(row => !row).length);
      // It may be the same child with another email, or a stranger. The page does not say, and staff look.
      const same = kids.some((kid, index) => !rows[index] && guests.some(guest => unclaimed(guest) && guest.status === 'rsvp' && guestName(guest) === kidName(kid)));
      if (same) await client.query(
        `update party_bookings set needs_check = true, updated_at = clock_timestamp(),
                needs_check_reason = case when needs_check and position($2 in coalesce(needs_check_reason, '')) > 0 then needs_check_reason when needs_check then concat_ws(' ', needs_check_reason, $2::text) else $2 end where id = $1`, [party.id, SAME_NAME_REASON]);
    }
    // Everybody of this family is off the list first, and who is on it now goes back on below.
    for (const guest of mine) await client.query(`update party_rsvps set status = 'cancelled', guest_token_hash = $2 where id = $1`, [guest.id, sha256(`${keyHash}:off:${guest.id}`)]);
    for (const [index, kid] of kids.entries()) {
      const token = sha256(`${party.id}:${key}:${index}`);
      const row = rows[index];
      // staff_changed_at: loading GymDesk's list again leaves this row alone.
      if (row) await client.query(`update party_rsvps set listed_as = case when source = 'gymdesk_import' and submit_key_hash is null then ${LISTED} else listed_as end, guest_token_hash = $2, submit_key_hash = $3, staff_changed_at = case when source = 'gymdesk_import' then now() else staff_changed_at end where id = $1`, [row.id, token, keyHash]);
      const sign = signature ?? was.filter(guest => sameChild(guest, kid) && signed(guest))
        .map(guest => ({ signer: guest.waiver_signer_name, version: guest.waiver_version, hash: guest.waiver_text_hash, at: guest.waiver_signed_at }))[0];
      const birthday = isBirthday(kid);
      const toddler = !birthday && isToddler(kid.age);
      await client.query(
        `insert into party_rsvps (booking_id, submit_key_hash, guest_token_hash, child_first, child_last, child_age, parent_name, parent_email, parent_phone, allergy_note, status,
                                  participant_role, counts_toward_cap, waiver_document_code, waiver_signer_name, waiver_accepted, waiver_signed_at, waiver_version, waiver_text_hash, is_birthday_child)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'rsvp', $11, $12, 'birthday_waiver_guest', $13, $14, case when $14 then coalesce($15::timestamptz, now()) end, $16, $17, $18)
         on conflict (guest_token_hash) do update set child_first = excluded.child_first, child_last = excluded.child_last, child_age = excluded.child_age,
           parent_name = excluded.parent_name, parent_email = excluded.parent_email, parent_phone = excluded.parent_phone, allergy_note = excluded.allergy_note, status = 'rsvp',
           participant_role = excluded.participant_role, counts_toward_cap = excluded.counts_toward_cap, waiver_signer_name = excluded.waiver_signer_name,
           waiver_accepted = excluded.waiver_accepted, waiver_signed_at = excluded.waiver_signed_at, waiver_version = excluded.waiver_version, waiver_text_hash = excluded.waiver_text_hash, is_birthday_child = excluded.is_birthday_child`,
        // The family's own words only. desk_note is left as it is.
        [party.id, keyHash, token, kid.first, kid.last, String(kid.age), parent.name, parent.email, parent.phone, allergies,
          toddler ? 'toddler' : 'participant', !toddler, sign?.signer ?? '', !!sign, sign && 'at' in sign ? sign.at : null, sign?.version ?? null, sign?.hash ?? null, birthday]);
    }
    for (const move of left) {
      if (!givenBack.includes(move.from) || plainName(noteFor(move.from)) !== plainName(gymdeskName(move.from))) await carryNote(client, move.from, move.to);
      if (givenBack.includes(move.from)) await client.query(GIVE_BACK, [move.from.id]);
    }
    // Nobody of this family comes, so nobody of it stays on GymDesk's part of the list.
    if (!kids.length && (!guessable || parent.email.toLowerCase() !== PARTY_EMAIL)) await client.query(
      `update party_rsvps set status = 'cancelled', submit_key_hash = $3, staff_changed_at = now()
        where booking_id = $1 and source = 'gymdesk_import' and submit_key_hash is null and not is_birthday_child and parent_email <> '' and lower(parent_email) = lower($2)`, [party.id, parent.email, keyHash]);
    return rsvpAnswer(client, party, (await partyGuests(client, party.id)).filter(guest => guest.submit_key_hash === keyHash));
  });
}

const ageOf = (value: unknown) => (value === '' || value == null ? null : Number(value));
const waiverState = (guests: GuestRow[]) => (guests.length && guests.every(signed) ? 'signed' : 'at_desk');

async function rsvpAnswer(db: Db, party: PartyRow, mine: GuestRow[]): Promise<Answer> {
  const list = coming(mine);
  return {
    status: 200,
    body: {
      saved: true, children: list.map(guest => ({ id: guest.id, first: guest.child_first, last: guest.child_last, age: ageOf(guest.child_age), countsTowardSpots: guest.counts_toward_cap === true })),
      waiver: waiverState(list), party: await guestView(db, party),
    },
  };
}

// ---------------------------------------------------------------------------
// The host page.
// ---------------------------------------------------------------------------

/** The birthday child, or both, as rows on the list. A row from GymDesk or the desk is used when there is one. */
const birthdayRows = (guests: GuestRow[]) => coming(guests).filter(guest => guest.is_birthday_child);

export function birthdayWaiver(party: PartyRow, guests: GuestRow[], settings: PartySettings): 'signed' | 'needed' | 'at_desk' {
  if (birthdayRows(guests).filter(signed).length >= birthdayChildren(party)) return 'signed';
  return settings.waiver ? 'needed' : 'at_desk';
}

async function hostView(db: Db, party: PartyRow): Promise<Answer> {
  const guests = await partyGuests(db, party.id);
  const settings = await partySettings(db, party.location_id);
  const counted = countChildren(party, guests);
  const extra = extraChildren(counted);
  const place = partyPlace(party.location_id);
  const card = party.payment_source === 'card';
  return {
    status: 200,
    body: {
      state: stateOf(party, counted), childFirst: birthdayChild(party).first, title: displayTitle(party), brand: schoolBrand(party.location_id), secondChildFirst: secondFirst(party), hostName: party.host_name, school: place.school,
      date: party.date, time: party.time, end: party.end, setUpFrom: minutesBefore(party.time, SET_UP_MINUTES), address: place.address, mapUrl: place.mapUrl,
      paid: party.payment_source ?? null, invoiceNumber: card ? party.invoice_number : null, totalCents: card ? Number(party.order_cents) : null,
      guestLink: guestLink(party), counted, spotsLeft: spotsLeft(counted), includedChildren: INCLUDED_CHILDREN, extraChildren: extra, extraDueAtPartyCents: extra * EXTRA_CHILD_CENTS,
      guests: coming(guests).filter(guest => !guest.is_birthday_child).map(guest => ({
        first: guest.child_first, lastInitial: String(guest.child_last || '').trim().slice(0, 1).toUpperCase(), age: ageOf(guest.child_age), toddler: guest.participant_role === 'toddler',
        waiver: signed(guest) ? 'signed' : 'at_desk', hasAllergyNote: !!`${guest.allergy_note || ''}${guest.desk_note || ''}`.trim(),
      })),
      birthdayWaiver: birthdayWaiver(party, guests, settings), waiver: settings.waiver, goodToKnow: hostGoodToKnow(party.location_id), cancelRule: cancelRuleWords(settings), ...contacts,
    },
  };
}

async function signForBirthdayChild(pool: SqlPool, by: By, code: string, body: Record<string, unknown>): Promise<Answer> {
  return withTx(pool, async client => {
    const party = await lockParty(client, by, code);
    if (!party) throw gone();
    if (isCanceled(party)) throw new CrmError(409, 'party_canceled', 'This party was canceled. Nothing was saved.');
    const settings = await partySettings(client, party.location_id);
    const signature = readSignature(settings, body);
    if (!signature) throw new CrmError(409, 'no_waiver', 'You will sign the waiver at the front desk.');
    if (signature === 'changed') return waiverChanged(settings);
    const second = party.second_child as { first: string; last: string; age: unknown } | null;
    const children = [{ ...birthdayChild(party), age: party.child_age }, ...(second ? [second] : [])];
    const free = birthdayRows(await partyGuests(client, party.id));
    for (const [index, child] of children.entries()) {
      const at = free.findIndex(guest => String(guest.child_first).toLowerCase() === child.first.toLowerCase());
      const row = at >= 0 ? free.splice(at, 1)[0] : children.length === 1 ? free.shift() : undefined;
      const sign = [signature.signer, signature.version, signature.hash];
      if (row) {
        if (!signed(row)) await client.query(
          `update party_rsvps set waiver_document_code = 'birthday_waiver_host', waiver_accepted = true, waiver_signed_at = now(), waiver_signer_name = $2, waiver_version = $3, waiver_text_hash = $4 where id = $1`, [row.id, ...sign]);
        continue;
      }
      await client.query(
        `insert into party_rsvps (booking_id, guest_token_hash, child_first, child_last, child_age, parent_name, parent_email, parent_phone, status, is_birthday_child,
                                  waiver_document_code, waiver_accepted, waiver_signed_at, waiver_signer_name, waiver_version, waiver_text_hash)
         values ($1, $2, $3, $4, $5, $6, $7, nullif($8, ''), 'rsvp', true, 'birthday_waiver_host', true, now(), $9, $10, $11)
         on conflict (guest_token_hash) do update set status = 'rsvp', child_first = excluded.child_first, child_last = excluded.child_last, waiver_accepted = true, waiver_signed_at = now(),
           waiver_signer_name = excluded.waiver_signer_name, waiver_version = excluded.waiver_version, waiver_text_hash = excluded.waiver_text_hash`,
        [party.id, sha256(`${party.id}:birthday:${index}`), child.first, child.last, String(child.age ?? ''), party.host_name, party.host_email, party.host_phone || '', ...sign]);
    }
    return hostView(client, party);
  });
}

// ---------------------------------------------------------------------------
// Paths.
// ---------------------------------------------------------------------------

const CODE = /^[0-9a-f]{32}$/;

/** Wrong names and codes from one home or phone line. */
const WRONG = { endpoint: 'party-code:ip', limit: 30 };
/**
 * Wrong names from everybody together, for a guesser with many lines. When it is full, no short guest
 * link opens for some minutes, not even a right one. Long links and host links are never stopped by it.
 */
const WRONG_NAMES = { ip: 'everybody', endpoint: 'party-name', limit: 300 };

/** Before migration 252 no party has a short name, so every one is wrong. */
async function byShortName(db: Db, by: By, value: string): Promise<PartyRow | null> {
  try { return await loadParty(db, by, value); }
  catch (err) { if ((err as { code?: string })?.code === '42703') return null; throw err; }
}

/** Null when the path is not one of these. A wrong code never says whether the party exists. */
export async function handleGuestPath(input: { method: string; parts: string[]; body: Record<string, unknown>; pool: SqlPool; env: PartyEnv; ip: string }): Promise<Answer | null> {
  const { method, parts, body, pool, env, ip } = input;
  const [what, typed = '', sub, key] = parts.slice(3);
  if (parts.length < 5 || (what !== 'party' && what !== 'host')) return null;
  const code = typed.toLowerCase();
  const long = CODE.test(code);
  const by: By = what === 'party' ? (long ? 'guest_code' : 'guest_short') : long ? 'host_code' : 'host_short';
  const network = networkOf(ip);
  const known = async (): Promise<PartyRow> => {
    // A name can be guessed, so each try is counted before it is looked up, and taken off the count when it was right.
    const wasRight = by === 'guest_short' ? await takeGuess(pool, env, [{ ip: network, ...WRONG }, WRONG_NAMES]) : null;
    const party = long ? await loadParty(pool, by, code) : (what === 'party' ? GUEST_SHORT : HOST_SHORT).test(code) ? await byShortName(pool, by, code) : null;
    if (party && party.location_id.startsWith('goninja')) {
      await wasRight?.();
      return party;
    }
    if (!wasRight) await assertRateLimit(pool, env, { ip: network, ...WRONG });
    throw gone();
  };
  const mayWrite = async (party: PartyRow) => {
    await assertRateLimit(pool, env, { ip: network, endpoint: 'party-rsvp:ip', limit: 20 });
    await assertRateLimit(pool, env, { ip: party.id, endpoint: 'party-rsvp:party', limit: 60 });
  };
  if (method === 'GET' && parts.length === 5) {
    const party = await known();
    return what === 'party' ? { status: 200, body: await guestView(pool, party) } : hostView(pool, party);
  }
  if (what === 'host') {
    if (method !== 'POST' || sub !== 'waiver' || parts.length !== 6) return null;
    await mayWrite(await known());
    return signForBirthdayChild(pool, by, code, body);
  }
  if (sub !== 'rsvp' || parts.length > 7) return null;
  const party = await known();
  if (method === 'POST') {
    await mayWrite(party);
    const press = key ?? body.submitKey;
    const saved = await saveRsvp(pool, by, network, code, press, body, key !== undefined);
    if (saved.status === 200 && saved.body.saved === true) await saveNews(pool, { locationId: party.location_id, key: sha256(`${party.id}:${press}:news`), body, phone: body.phone ? readPhone(body.phone) : '' });
    return saved;
  }
  if (method !== 'GET' || key === undefined) return null;
  const mine = (await partyGuests(pool, party.id)).filter(guest => guest.submit_key_hash === sha256(`${party.id}:${key}`));
  if (!mine.length) throw gone();
  const list = coming(mine);
  const first = list[0] || mine[0];
  return {
    status: 200,
    body: {
      parentName: first.parent_name, email: first.parent_email, phone: first.parent_phone, allergyNote: first.allergy_note, waiver: waiverState(list),
      children: list.map(guest => ({ id: guest.id, first: guest.child_first, last: guest.child_last, age: ageOf(guest.child_age) })),
    },
  };
}
