/**
 * Families to group: who looks like one family but sits on separate accounts.
 *
 * `loadHomes` reads every account with a current student. `findGroups` compares them and says why,
 * in plain words. Nothing is stored: new sign-ups and imports are on the page the next time it
 * opens. Reads only. Grouping itself is family-group-join.ts, and only a person starts it.
 *
 * Points for each thing two accounts share (POINTS). 5 or more is Sure, 3 Likely, 2 Maybe. A last
 * name alone is 1, so it never shows. Sure also needs that nobody's sign-in would open a student it
 * cannot open now. Two homes are never a match, however many points they have: they are a question.
 */
import { SIDE_LOCATIONS } from './brand-side.ts';
import { chicagoToday } from './dates.ts';
import { isMadeUpEmail } from './email-send.ts';
import { sharedBills } from './family-payment-history.ts';
import { PARTY_EMAIL, PARTY_PHONE } from './party-words.ts';
import type { Queryable } from './payment-link.ts';
import type { Sql } from './query.ts';
import { GONINJA_TEXTS, LVLUP_TEXTS, schoolPhone, schoolSender } from './school-senders.ts';

type Row = Record<string, any>;
export type Level = 'sure' | 'likely' | 'maybe' | 'question';

export type HomeParent = { id: string; name: string; emails: string[]; phones: string[]; payer: boolean };
export type HomeStudent = { id: string; first: string; last: string; preferred: string; born: string; email: string; locationId: string; current: boolean; address: string };
export type HomeCard = { profileId: string; customer: string; type: 'card' | 'bank'; brand: string; last4: string; expires: string };
/** One account, with what is compared. */
export type Home = {
  id: string; createdOn: string; newestOn: string; addresses: string[];
  parents: HomeParent[]; students: HomeStudent[]; cards: HomeCard[];
  /** Who to call in an emergency and who may pick up. */
  contacts: Array<{ name: string; phone: string; email: string }>;
  /** Two parents each pay a part. */
  split: boolean;
};

/** Pairs of accounts a person or a family already answered about. The key is both ids, smaller first. */
export type Answered = {
  /** "Not a family". */
  no: Set<string>;
  /** Asked to join by the family itself. Family requests has it. */
  asked: Set<string>;
  /** Why these two were kept apart before. */
  apart: Map<string, string>;
};

export type Together = { a: string; b: string; words: string };
export type Group = { key: string; level: Level; familyIds: string[]; points: number; reasons: string[]; questions: string[]; hard: boolean; isNew: boolean };

export const POINTS = { email: 5, studentEmail: 4, profile: 4, twin: 4, phone: 3, card: 3, parent: 2, trains: 2, address: 2, contact: 2, bank: 1, together: 1, lastName: 1 };
const SURE = 5;
const LIKELY = 3;
const MAYBE = 2;
/** More accounts than this with one phone, card, or address is an office, a daycare, or a building. */
const SHARED_BY = 5;
/** A parent can have more children than that on accounts of their own, but not this many. */
const EMAIL_SHARED_BY = 8;
const NEW_DAYS = 14;

const str = (value: unknown) => String(value ?? '').trim();
const plain = (value: unknown) => str(value).toLowerCase().normalize('NFD').replace(/[^a-z0-9]/g, '');
export const pairKey = (a: string, b: string) => (a < b ? `${a}:${b}` : `${b}:${a}`);
export const studentName = (row: { first: string; last: string }) => `${row.first} ${row.last}`.trim();

/** One spelling for one inbox. Gmail ignores dots and what follows a plus. */
export function cleanEmail(value: unknown): string {
  const email = str(value).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || isMadeUpEmail(email)) return '';
  const [name, host] = [email.slice(0, email.lastIndexOf('@')), email.slice(email.lastIndexOf('@') + 1)];
  if (host !== 'gmail.com' && host !== 'googlemail.com') return email;
  return `${name.split('+')[0].replace(/\./g, '')}@gmail.com`;
}

/** The last ten digits, or nothing for a number nobody has, like 000-000-0000. */
export function cleanPhone(value: unknown): string {
  const digits = str(value).replace(/\D/g, '').slice(-10);
  return digits.length === 10 && !/^(\d)\1{6,}/.test(digits) && !/^[01]/.test(digits) && !/(\d)\1{6}$/.test(digits) ? digits : '';
}

const STREET: Record<string, string> = { street: 'st', avenue: 'ave', av: 'ave', road: 'rd', drive: 'dr', lane: 'ln', court: 'ct', circle: 'cir', boulevard: 'blvd', place: 'pl', terrace: 'ter', trail: 'trl', parkway: 'pkwy', highway: 'hwy', north: 'n', south: 's', east: 'e', west: 'w', apartment: 'apt', unit: 'apt', suite: 'apt', ste: 'apt', no: 'apt' };

/** "12 Oak Street, Apt 4" and "12 oak st #4" are one home. Without a house number and a zip code it is nothing. */
export function cleanAddress(line: unknown, postal: unknown): string {
  const zip = str(postal).match(/\d{5}/)?.[0] || '';
  const words = str(line).toLowerCase().replace(/#/g, ' apt ').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean).map(word => STREET[word] || word);
  return zip && /^\d/.test(words[0] || '') && words.length > 1 ? `${words.join(' ').replace(/\bapt apt\b/g, 'apt')} ${zip}` : '';
}

const OFFICE = /^(info|office|admin|contact|hello|frontdesk|front\.desk|desk|support|billing|noreply|no-reply|team|staff|school|reception|accounts?|sales|mail|enquiries|inquiries)$/;
const OURS = /@([a-z0-9-]+\.)*(lvlupma\.com|goninja\.net|goninjama\.com|gymdesk\.com)$/;
const ALL_SCHOOLS = [...SIDE_LOCATIONS.lvlup, ...SIDE_LOCATIONS.goninja];

/** Emails and phones of the schools and the staff. They never say that two accounts are one family. */
export type Ours = { emails: Set<string>; phones: Set<string> };

async function loadOurs(db: Sql): Promise<Ours> {
  const rows = (await db.query(
    `/* family groups */ select email from staff_users
     union select nullif(btrim(saved->>'familyEmail'), '') from school_settings where saved ? 'familyEmail'
     union select unnest(staff_alert_emails) from locations`,
  )).rows;
  const phones = [...ALL_SCHOOLS.map(schoolPhone), LVLUP_TEXTS, GONINJA_TEXTS, PARTY_PHONE].map(cleanPhone).filter(Boolean);
  return { emails: new Set([PARTY_EMAIL, ...rows.map(row => row.email)].map(cleanEmail).filter(Boolean)), phones: new Set(phones) };
}

/** A school's own address. The name saved with one says nothing about the family. */
const schoolEmail = (email: string) => OURS.test(email) || OFFICE.test(email.split('@')[0]);
const officeEmail = (email: string, ours: Ours) => ours.emails.has(email) || schoolEmail(email);

const day = (value: unknown): string => (value ? chicagoToday(new Date(value as string)) : '');

/** Every open account that has a current student. */
export async function loadHomes(db: Sql): Promise<Home[]> {
  const LIVE = `select f.id from families f where f.archived_at is null and exists (select 1 from members m where m.family_id = f.id and m.status::text in ('active', 'trial', 'hold'))`;
  const students = (await db.query(
    `/* family groups */ select m.family_id::text as family_id, m.id::text as id, m.first_name, m.last_name, m.preferred_name, m.birth_date::text as born, m.email, m.location_id,
            m.status::text in ('active', 'trial', 'hold') as current, m.address_line1, m.address_postal, m.created_at, f.created_at as family_at, f.address_line, f.postal_code
       from members m join families f on f.id = m.family_id where f.id in (${LIVE}) order by m.created_at, m.id`,
  )).rows;
  const parents = (await db.query(
    `/* family groups */ select gf.family_id::text as family_id, g.id::text as id, g.first_name, g.last_name, g.email, g.email_2, g.secondary_email, g.phone, g.phone_2, bool_or(gf.role = 'payer') as payer
       from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id in (${LIVE}) group by gf.family_id, g.id order by payer desc, g.id`,
  )).rows;
  const contacts = (await db.query(
    `/* family groups */ select family_id::text as family_id, first_name, last_name, phone, email from member_contacts where family_id in (${LIVE}) order by sort_order, id`,
  )).rows;
  // A card known only from GymDesk is never charged here, and still says whose family it is.
  const cards = (await db.query(
    `/* family groups */ select pp.family_id::text as family_id, pp.id::text as id, pp.location_id, pp.customer_profile_id, pp.method_type, pp.brand, pp.last4, pp.exp_month, pp.exp_year
       from payment_profiles pp where pp.link_status = 'confirmed' and pp.family_id in (${LIVE})
     union all select l.family_id::text, pp.id::text, pp.location_id, pp.customer_profile_id, pp.method_type, pp.brand, pp.last4, pp.exp_month, pp.exp_year
       from payment_profile_links l join payment_profiles pp on pp.id = l.profile_id where pp.link_status = 'confirmed' and l.family_id in (${LIVE})
     union all select c.family_id::text, '', c.location_id, c.customer_profile_id, c.method_type, c.brand, c.card_last4, c.exp_month, c.exp_year
       from imported_cim_links c where c.link_state = 'linked' and c.family_id in (${LIVE})`,
  )).rows;
  const homes = new Map<string, Home>();
  for (const row of students) {
    const id = str(row.family_id);
    const home = homes.get(id) ?? { id, createdOn: day(row.family_at), newestOn: '', addresses: [cleanAddress(row.address_line, row.postal_code)], parents: [], students: [], cards: [], contacts: [], split: false };
    homes.set(id, home);
    const address = cleanAddress(row.address_line1, row.address_postal);
    home.students.push({ id: str(row.id), first: str(row.first_name), last: str(row.last_name), preferred: str(row.preferred_name), born: str(row.born), email: cleanEmail(row.email), locationId: str(row.location_id), current: row.current === true, address });
    home.addresses.push(address);
    home.newestOn = [home.newestOn, day(row.created_at)].sort()[1];
  }
  for (const row of parents) {
    homes.get(str(row.family_id))?.parents.push({
      id: str(row.id), name: `${str(row.first_name)} ${str(row.last_name)}`.trim(), payer: row.payer === true,
      emails: [...new Set([row.email, row.secondary_email, row.email_2].map(cleanEmail).filter(Boolean))], phones: [...new Set([row.phone, row.phone_2].map(cleanPhone).filter(Boolean))],
    });
  }
  for (const row of contacts) homes.get(str(row.family_id))?.contacts.push({ name: `${str(row.first_name)} ${str(row.last_name)}`.trim(), phone: cleanPhone(row.phone), email: cleanEmail(row.email) });
  for (const row of cards) {
    homes.get(str(row.family_id))?.cards.push({
      profileId: str(row.id), customer: str(row.customer_profile_id) ? `${row.location_id}:${row.customer_profile_id}` : '', type: row.method_type === 'bank' ? 'bank' : 'card', brand: str(row.brand),
      last4: /^\d{4}$/.test(str(row.last4)) ? str(row.last4) : '', expires: row.exp_month && row.exp_year ? `${row.exp_month}/${row.exp_year}` : '',
    });
  }
  for (const home of homes.values()) home.addresses = [...new Set(home.addresses.filter(Boolean))];
  for (const id of await sharedBills(db as unknown as Queryable, [...homes.keys()])) { const home = homes.get(id); if (home) home.split = true; }
  return [...homes.values()];
}

const SAME_ROOT = `with recursive went as (select f.id as was, f.id, f.merged_into from families f union all select w.was, f.id, f.merged_into from went w join families f on f.id = w.merged_into)
  , root as (select was, id from went where merged_into is null)`;

/** What staff and families already said about two accounts. An account that was closed since counts for the one that took it in. */
export async function loadAnswered(db: Sql): Promise<Answered> {
  const out: Answered = { no: new Set(), asked: new Set(), apart: new Map() };
  for (const row of (await db.query(
    `/* family groups */ ${SAME_ROOT} select a.id::text as a, b.id::text as b from family_group_marks k join root a on a.was = k.family_a join root b on b.was = k.family_b where k.removed_at is null and a.id <> b.id`,
  )).rows) out.no.add(pairKey(row.a, row.b));
  // Staff took this student out of the other account.
  for (const row of (await db.query(
    `/* family groups */ select distinct on (pa.entity_id) m.first_name, m.family_id::text as a, f.id::text as b from profile_audit pa join members m on m.id = pa.entity_id join families f on f.id::text = pa.old_value
      where pa.action = 'household.move' and pa.entity_type = 'member' and pa.field = 'householdId' and f.archived_at is null and f.id <> m.family_id and pa.new_value = m.family_id::text order by pa.entity_id, pa.at desc`,
  )).rows) out.apart.set(pairKey(row.a, row.b), `Staff moved ${str(row.first_name)} from one of these accounts to the other before.`);
  // Family accounts (SQL 253) keeps what families asked each other.
  if ((await db.query(`select to_regclass('family_link_requests') is not null as known`)).rows[0]?.known !== true) return out;
  for (const row of (await db.query(
    `/* family groups */ ${SAME_ROOT} select a.id::text as a, b.id::text as b, r.state, r.kind from family_link_requests r join root a on a.was = r.family_id
       join root b on b.was = case when r.kind = 'leave' then nullif(r.detached->>'familyId', '')::uuid else r.other_family_id end
      where a.id <> b.id and r.state in ('asked', 'with_school', 'declined', 'joined') order by r.created_at`,
  )).rows) {
    const key = pairKey(row.a, row.b);
    if (row.state === 'asked' || row.state === 'with_school') out.asked.add(key);
    else if (row.state === 'declined') out.apart.set(key, 'One of these families asked to join the other before, and the answer was no.');
    else if (row.kind === 'leave') out.apart.set(key, 'An adult student left this family account to have one of their own.');
  }
  return out;
}

/**
 * Two accounts at one event with one order, or signed up within three minutes of each other, and
 * classes booked that way more than once. Only asked about accounts that share something else too.
 */
export async function loadTogether(db: Sql, pairs: Array<[string, string]>): Promise<Together[]> {
  if (!pairs.length) return [];
  const ids = [pairs.map(pair => pair[0]), pairs.map(pair => pair[1])];
  return (await db.query(
    `/* family groups */ with pair as (select * from unnest($1::uuid[], $2::uuid[]) as p(a, b)),
      signed as (select r.event_id, r.order_id, r.registered_at, m.family_id from event_registrations r join members m on m.id = r.member_id
                  where m.family_id = any($1::uuid[] || $2::uuid[]) and r.import_batch is null and r.gymdesk_ref is null and r.status::text not in ('cancelled', 'canceled')),
      booked as (select k.session_id, k.created_at, m.family_id from bookings k join members m on m.id = k.member_id
                  where m.family_id = any($1::uuid[] || $2::uuid[]) and k.import_batch is null and k.gymdesk_ref is null and k.recurrence_group is null and k.created_at > now() - interval '180 days')
     select p.a::text as a, p.b::text as b, 'They signed up for ' || min(e.name) || ' together.' as words
       from pair p join signed x on x.family_id = p.a join signed y on y.family_id = p.b and y.event_id = x.event_id
         and ((x.order_id is not null and x.order_id = y.order_id) or abs(extract(epoch from x.registered_at - y.registered_at)) <= 180) join events e on e.id = x.event_id group by p.a, p.b
     union all select p.a::text, p.b::text, 'They booked the same classes at the same time.'
       from pair p join booked x on x.family_id = p.a join booked y on y.family_id = p.b and y.session_id = x.session_id and abs(extract(epoch from x.created_at - y.created_at)) <= 180
      group by p.a, p.b having count(distinct x.session_id) >= 2`, ids,
  )).rows.map(row => ({ a: String(row.a), b: String(row.b), words: String(row.words) }));
}

type Seen = { points: number; reasons: string[] };

/** Who the parents of both accounts have in common. */
function sameParent(a: Home, b: Home, usable: (kind: 'email' | 'phone', value: string) => boolean): boolean {
  return a.parents.some(one => b.parents.some(two => one.id === two.id || (!!plain(one.name) && plain(one.name) === plain(two.name))
    || one.emails.some(email => usable('email', email) && two.emails.includes(email)) || one.phones.some(phone => usable('phone', phone) && two.phones.includes(phone))));
}

/** Sign-ins that open one of these accounts and not every one of them. */
export function wouldSeeMore(homes: Home[]): string[] {
  const logins = homes.map(home => new Set(home.parents.flatMap(parent => parent.emails)));
  return [...new Set(logins.flatMap(set => [...set]))].filter(email => !logins.every(set => set.has(email)));
}

const adult = (born: string, today: string) => /^\d{4}-\d{2}-\d{2}$/.test(born) && Number(today.slice(0, 4)) - Number(born.slice(0, 4)) - (today.slice(5) < born.slice(5) ? 1 : 0) >= 18;
export const isAdultStudent = (row: HomeStudent, today = chicagoToday()) => adult(row.born, today);
const phoneWords = (digits: string) => `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
const lastNames = (home: Home) => new Set(home.students.map(row => plain(row.last)).filter(Boolean));

/**
 * The suggestions, best first. `ours` are the emails and phones of the schools and staff. `together`
 * is asked with the pairs it can still matter for.
 */
export async function findGroups(homes: Home[], input: { ours: Ours; answered: Answered; together?: (pairs: Array<[string, string]>) => Promise<Together[]>; today?: string }): Promise<Group[]> {
  const today = input.today ?? chicagoToday();
  const byId = new Map(homes.map(home => [home.id, home]));
  const seen = new Map<string, Seen>();
  const note = (a: string, b: string, points: number, words: string) => {
    const row = seen.get(pairKey(a, b)) ?? { points: 0, reasons: [] };
    seen.set(pairKey(a, b), row);
    if (!row.reasons.includes(words)) { row.points += points; row.reasons.push(words); }
  };
  /** Every pair of accounts with the same value, once for each pair. */
  const index = (values: Array<[string, string]>, most: number, found: (a: string, b: string, value: string) => void) => {
    const groups = new Map<string, Set<string>>();
    for (const [value, id] of values) if (value) groups.set(value, (groups.get(value) ?? new Set()).add(id));
    for (const [value, set] of groups) {
      if (set.size < 2 || set.size > most) continue;
      const ids = [...set].sort();
      for (let i = 0; i < ids.length; i += 1) for (let j = i + 1; j < ids.length; j += 1) found(ids[i], ids[j], value);
    }
    return groups;
  };
  const emailOk = (email: string) => !officeEmail(email, input.ours);
  const phoneOk = (phone: string) => !input.ours.phones.has(phone);
  /** One kind of thing counts once for a pair, however many of them they share. */
  const once = () => { const done = new Set<string>(); return (a: string, b: string) => { const was = done.size; done.add(pairKey(a, b)); return done.size > was; }; };

  // 1. Email. The same parent sign-in on both is the strongest thing there is: it opens both today.
  const byEmail = once();
  const parentEmails = index(homes.flatMap(home => home.parents.flatMap(parent => parent.emails.filter(emailOk).map((email): [string, string] => [email, home.id]))), EMAIL_SHARED_BY,
    (a, b, email) => { if (byEmail(a, b)) note(a, b, POINTS.email, `The same parent email is on both: ${email}.`); });
  const anyEmails = index(homes.flatMap(home => [...home.parents.flatMap(parent => parent.emails), ...home.students.map(row => row.email)].filter(email => email && emailOk(email)).map((email): [string, string] => [email, home.id])), EMAIL_SHARED_BY,
    (a, b, email) => { if (byEmail(a, b)) note(a, b, POINTS.studentEmail, `The same email is on both: ${email}.`); });
  // 2. Phone.
  const byPhone = once();
  const phones = index(homes.flatMap(home => home.parents.flatMap(parent => parent.phones.filter(phoneOk).map((phone): [string, string] => [phone, home.id]))), SHARED_BY,
    (a, b, phone) => { if (byPhone(a, b)) note(a, b, POINTS.phone, `The parents have the same phone: ${phoneWords(phone)}.`); });
  // 3. Saved cards. Never enough for a bank account by itself: only its last four digits are known.
  const byCard = once();
  index(homes.flatMap(home => home.cards.flatMap((card): Array<[string, string]> => [[card.profileId && `p${card.profileId}`, home.id], [card.customer && `c${card.customer}`, home.id]])), SHARED_BY,
    (a, b) => { if (byCard(a, b)) note(a, b, POINTS.profile, 'They pay with the same saved payment method.'); });
  index(homes.flatMap(home => home.cards.filter(card => card.type === 'card' && card.last4 && card.expires).map((card): [string, string] => [`${plain(card.brand)}|${card.last4}|${card.expires}`, home.id])), SHARED_BY,
    (a, b, value) => { if (byCard(a, b)) note(a, b, POINTS.card, `Both have a card ending ${value.split('|')[1]} with the same expiration.`); });
  index(homes.flatMap(home => home.cards.filter(card => card.type === 'bank' && card.last4).map((card): [string, string] => [card.last4, home.id])), SHARED_BY,
    (a, b, value) => { if (byCard(a, b)) note(a, b, POINTS.bank, `Both have a bank account ending ${value}.`); });
  // 4. The same student twice, like one child at LVLUP and at Go Ninja.
  index(homes.flatMap(home => home.students.filter(row => row.born && plain(row.first) && plain(row.last)).map((row): [string, string] => [`${plain(row.first)}|${plain(row.last)}|${row.born}`, home.id])), SHARED_BY,
    (a, b, value) => { const row = byId.get(a)!.students.find(one => `${plain(one.first)}|${plain(one.last)}|${one.born}` === value)!; note(a, b, POINTS.twin, `${studentName(row)} is on both, with the same birthday.`); });
  // 5. Names, and the address.
  const parentNames = homes.flatMap(home => home.parents.filter(parent => /\S\s+\S/.test(parent.name) && !parent.emails.some(schoolEmail)).map((parent): [string, string] => [plain(parent.name), home.id]));
  const nameOf = (id: string, value: string) => byId.get(id)!.parents.find(parent => plain(parent.name) === value)!.name;
  /** Pairs whose full name says the last name already, so that it is not counted twice. */
  const fullName = new Set<string>();
  index(parentNames, SHARED_BY, (a, b, value) => { fullName.add(pairKey(a, b)); note(a, b, POINTS.parent, `A parent has the same name on both: ${nameOf(a, value)}.`); });
  const adults = homes.flatMap(home => home.students.filter(row => adult(row.born, today) || !row.born).map(row => ({ home: home.id, name: studentName(row), key: plain(studentName(row)) })));
  const parentOf = new Map<string, string[]>();
  for (const [value, id] of parentNames) parentOf.set(value, [...(parentOf.get(value) ?? []), id]);
  for (const one of adults) {
    const hits = [...new Set(parentOf.get(one.key) ?? [])].filter(id => id !== one.home);
    // Their own account can carry the same name as a parent. That is already said above.
    if (hits.length <= SHARED_BY) for (const id of hits) if (!fullName.has(pairKey(one.home, id))) { fullName.add(pairKey(one.home, id)); note(one.home, id, POINTS.trains, `${one.name} is a parent on one account and a student on the other.`); }
  }
  index(homes.flatMap(home => home.addresses.map((address): [string, string] => [address, home.id])), SHARED_BY, (a, b) => note(a, b, POINTS.address, 'They live at the same address.'));
  // 6. The contact to call on one account is a parent on the other, or both name the same contact.
  const byContact = once();
  const called = homes.flatMap(home => home.contacts.flatMap((row): Array<[string, string, string]> => [[row.phone && phoneOk(row.phone) ? row.phone : '', home.id, row.name], [row.email && emailOk(row.email) ? row.email : '', home.id, row.name]])).filter(row => row[0]);
  for (const [value, id, name] of called) {
    const hits = [...(phones.get(value) ?? []), ...(parentEmails.get(value) ?? [])].filter(other => other !== id);
    if (hits.length <= SHARED_BY) for (const other of hits) if (!byId.get(id)!.parents.some(parent => parent.phones.includes(value) || parent.emails.includes(value)) && byContact(id, other)) note(id, other, POINTS.contact, `${name || 'The contact to call'} is a contact on one account and a parent on the other.`);
  }
  index(called.map((row): [string, string] => [row[0], row[1]]), SHARED_BY, (a, b) => { if (byPhone(a, b) && byContact(a, b)) note(a, b, POINTS.contact, 'Both name the same person to call.'); });
  // 7. A last name only adds to something else.
  const lastName = new Map<string, string>();
  index(homes.flatMap(home => [...lastNames(home)].map((name): [string, string] => [name, home.id])), 40, (a, b, value) => lastName.set(pairKey(a, b), byId.get(a)!.students.find(row => plain(row.last) === value)!.last));

  const pairs = [...new Set([...seen.keys(), ...lastName.keys()])].filter(key => !input.answered.no.has(key) && !input.answered.asked.has(key)).map(key => key.split(':') as [string, string]);
  for (const row of input.together ? await input.together(pairs) : []) note(row.a, row.b, POINTS.together, row.words);

  const usable = (kind: 'email' | 'phone', value: string) => (kind === 'email' ? emailOk(value) && (anyEmails.get(value)?.size ?? 0) <= EMAIL_SHARED_BY : phoneOk(value) && (phones.get(value)?.size ?? 0) <= SHARED_BY);
  const fresh = new Date(Date.parse(today) - NEW_DAYS * 86400000).toISOString().slice(0, 10);
  const made: Group[] = [];
  for (const [a, b] of pairs) {
    const key = pairKey(a, b);
    const row = seen.get(key);
    if (!row) continue;
    const [one, two] = [byId.get(a)!, byId.get(b)!];
    const last = lastName.get(key);
    const points = row.points + (last && !(fullName.has(key) && row.reasons.length === 1) ? POINTS.lastName : 0);
    if (points < MAYBE) continue;
    const questions: string[] = [];
    if (one.split || two.split) questions.push('Two parents each pay a part on one of these accounts.');
    const apart = input.answered.apart.get(key);
    if (apart) questions.push(apart);
    if (one.parents.length && two.parents.length && !sameParent(one, two, usable)) questions.push(`They have different parents: ${one.parents.map(parent => parent.name).join(' and ')} on one, ${two.parents.map(parent => parent.name).join(' and ')} on the other.`);
    // An adult with no parent on file answers for themself, unless they are the parent on the other account.
    for (const [mine, theirs] of [[one, two], [two, one]]) {
      const own = mine.parents.length ? undefined : mine.students.find(student => adult(student.born, today) && !theirs.parents.some(parent => plain(parent.name) === plain(studentName(student)) || parent.emails.includes(student.email)));
      if (own && theirs.parents.length) questions.push(`${studentName(own)} is 18 or older and has an account of their own.`);
    }
    const level: Level = questions.length ? 'question' : points >= SURE && !wouldSeeMore([one, two]).length ? 'sure' : points >= LIKELY ? 'likely' : 'maybe';
    made.push({ key, level, familyIds: [a, b], points, reasons: [...row.reasons, ...(last ? [`The same last name: ${last}.`] : [])], questions, hard: one.split || two.split, isNew: [one, two].some(home => home.createdOn >= fresh || home.newestOn >= fresh) });
  }
  return together(made).map(group => ({ ...group, reasons: [...group.reasons, ...places(group.familyIds.map(id => byId.get(id)!))] }));
}

/** Where they train, when that is not one school. It says why nobody noticed them, and adds no points. */
function places(homes: Home[]): string[] {
  const schools = [...new Set(homes.flatMap(home => home.students.filter(row => row.current).map(row => row.locationId)))];
  const both = schools.some(id => SIDE_LOCATIONS.lvlup.includes(id)) && schools.some(id => SIDE_LOCATIONS.goninja.includes(id));
  if (schools.length < 2) return [];
  return [`${both ? 'They train at both LVLUP and Go Ninja' : 'They train at different schools'}: ${schools.map(id => schoolSender(id)?.name.replace(/^LVLUP /, '') || id).join(' and ')}.`];
}

const RANK: Record<Level, number> = { sure: 0, likely: 1, maybe: 2, question: 3 };

/** Three accounts of one family that are all Sure are one suggestion, unless two of them must be asked about. */
function together(pairs: Group[]): Group[] {
  const sure = pairs.filter(row => row.level === 'sure');
  const other = new Map(pairs.filter(row => row.level !== 'sure').map(row => [row.key, row]));
  const root = new Map<string, string>();
  const find = (id: string): string => { let at = id; while (root.get(at) && root.get(at) !== at) at = root.get(at)!; return at; };
  for (const row of sure) root.set(find(row.familyIds[1]), find(row.familyIds[0]));
  const sets = new Map<string, Group[]>();
  for (const row of sure) sets.set(find(row.familyIds[0]), [...(sets.get(find(row.familyIds[0])) ?? []), row]);
  const out = pairs.filter(row => row.level !== 'sure');
  for (const rows of sets.values()) {
    const ids = [...new Set(rows.flatMap(row => row.familyIds))].sort();
    const clash = ids.length > 6 || ids.some((a, i) => ids.slice(i + 1).some(b => other.get(pairKey(a, b))?.level === 'question' || !rows.some(row => row.key === pairKey(a, b))));
    if (rows.length === 1 || clash) { out.push(...rows); continue; }
    out.push({ ...rows[0], key: ids.join(':'), familyIds: ids, points: Math.min(...rows.map(row => row.points)), reasons: [...new Set(rows.flatMap(row => row.reasons))], isNew: rows.some(row => row.isNew) });
  }
  return out.sort((a, b) => RANK[a.level] - RANK[b.level] || Number(b.isNew) - Number(a.isNew) || b.points - a.points || (a.key < b.key ? -1 : 1));
}

export type Scan = { homes: Map<string, Home>; groups: Group[]; answered: Answered };

export async function scanFamilies(db: Sql, today = chicagoToday()): Promise<Scan> {
  const homes = await loadHomes(db);
  const answered = await loadAnswered(db);
  const groups = await findGroups(homes, { ours: await loadOurs(db), answered, today, together: pairs => loadTogether(db, pairs) });
  return { homes: new Map(homes.map(home => [home.id, home])), groups, answered };
}
