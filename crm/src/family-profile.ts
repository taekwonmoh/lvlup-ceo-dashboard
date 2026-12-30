/**
 * A family changes its own details in the members app.
 *
 *   GET    /v1/family/profile
 *   PATCH  /v1/family/profile/me                 { phone, phone2 }
 *   PATCH  /v1/family/profile/students/:id       { preferredName, medicalNotes }
 *   PATCH  /v1/family/profile/address            { familyId, line1, city, region, postal }
 *   POST   /v1/family/profile/contacts           { kind, memberId, firstName, lastName, relationship, phone }
 *   PATCH  /v1/family/profile/contacts/:id       { memberId, firstName, lastName, relationship, phone }
 *   DELETE /v1/family/profile/contacts/:id
 *
 * Switch: crm_feature_flags.member_self_edit, read from the database on every request. Off means
 * every route here answers 404 and writes nothing. It turns on nothing else: staff editing
 * (PROFILE_EDIT_ENABLED), moving or merging households, and the older /v1/profile/edit self path
 * (MEMBER_SELF_EDIT_ENABLED in the Worker settings) do not read it.
 *
 * What may be changed is the list in this file and nothing more. A request that names anything
 * else is refused whole: no legal name, birth date, belt, school, membership, price, billing,
 * waiver, family link, role, or sign-in email, and no email of any kind. Extra emails and phones
 * for messages stay where they already were (family-contacts.ts), which has its own guards.
 *
 * Who:
 *   - a parent on the family (their email is on a guardian of it), or an adult who trains on an
 *     account with nobody else on it. The same question the other family pages ask (family-reach.ts);
 *   - LVLUP families only, by the test the family links use (brandsOf(...).lvlup). A family with
 *     nobody at an LVLUP school gets 404, as if the switch were off. A family with students on
 *     both sides changes only its LVLUP students; the parent's phone, the home address and the
 *     people for every student are the family's and stay shared;
 *   - not somebody who was only given a sign-in or newsletters, and not a student's own sign-in
 *     where the family has a parent;
 *   - a parent changes their own phone numbers and nobody else's. Another parent's name, phone
 *     and email are never sent here;
 *   - the home address is one for the family. It is shown to, and changed by, the parent who pays.
 *     Where two parents each pay a part, or did, it is nobody's here and the school changes it;
 *   - emergency contacts and pickup people follow the rule of the contact list: one the school
 *     added comes back with the phone hidden and cannot be changed here, and where two parents
 *     each pay a part each sees and changes only their own.
 *
 * Every change writes profile_audit (who, when, old, new) in the same transaction as the change.
 * Staff read it on the student's page (familyChangesFor), and a change to medical notes, an
 * emergency contact or a pickup person is an alert at the top of that page for 14 days.
 * Nothing here sends a message or charges.
 */
import type { Actor } from './auth.ts';
import { SIDE_LOCATIONS } from './brand-side.ts';
import { toE164 } from './automation-run.ts';
import { ANOTHER_PARENT, contactRule, isTheirs } from './contact-rule.ts';
import { CrmError } from './errors.ts';
import { placeInFamily } from './family-logins.ts';
import { familyReach } from './family-reach.ts';
import { brandsOf } from './family-money.ts';
import { featureOn } from './feature-flags.ts';
import { guardPagePickup } from './gn-kids.ts';
import { familyHouseholdActor } from './parent-identity.ts';
import { payerOf, type PayerScope } from './payer-scope.ts';
import { isUuid, withTx, type Sql, type SqlPool } from './query.ts';

type Row = Record<string, any>;
type Answer = { status: number; body: unknown };

/** The action on every profile_audit row written here. Staff pages read by it. */
export const SELF_EDIT_ACTION = 'family.self_edit';
/** Most emergency contacts and pickup people one family can add for itself. */
export const SAFETY_CONTACT_MAX = 10;
export const MEDICAL_MAX = 1000;
const PREFERRED_MAX = 40;
/** One sign-in can only make so many changes in a day. */
const CHANGES_A_DAY = 60;
/** A change to one of these is something staff should notice. */
export const NOTICE_FIELDS = ['medicalNotes', 'emergencyContact', 'pickupPerson'];
const NOTICE_DAYS = 14;

/** Everything a request may name, by route. Anything else refuses the whole request. */
const ALLOWED = {
  me: ['phone', 'phone2'],
  student: ['preferredName', 'medicalNotes'],
  address: ['familyId', 'line1', 'city', 'region', 'postal'],
  contactNew: ['kind', 'familyId', 'memberId', 'firstName', 'lastName', 'relationship', 'phone'],
  contactEdit: ['memberId', 'firstName', 'lastName', 'relationship', 'phone'],
} as const;

const str = (value: unknown) => String(value ?? '').trim();
const lower = (value: unknown) => str(value).toLowerCase();
const has = (body: Row, key: string) => Object.prototype.hasOwnProperty.call(body, key);
const LINK_TEXT = /\d{3}[\s.)-]*\d{3}[\s.-]*\d{4}|https?:|@/i;
const SCHEME = /(?:tel|sms):/i;

/** The schools whose students a family changes here. */
const LVLUP = [...SIDE_LOCATIONS.lvlup];

export const memberSelfEditOn = (db: Sql) => featureOn(db, 'member_self_edit');

export function isFamilyProfilePath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'family' || parts[2] !== 'profile') return false;
  if (parts.length === 3) return method === 'GET';
  if (parts.length === 4 && (parts[3] === 'me' || parts[3] === 'address')) return method === 'PATCH';
  if (parts.length === 4 && parts[3] === 'contacts') return method === 'POST';
  if (parts.length === 5 && parts[3] === 'students') return method === 'PATCH';
  if (parts.length === 5 && parts[3] === 'contacts') return method === 'PATCH' || method === 'DELETE';
  return false;
}

const notThere = () => new CrmError(404, 'not_found', 'Not found.');
const parentOnly = () => new CrmError(403, 'parent_only', 'Only a parent on this account can change these details.');
const askDesk = (what: string) => new CrmError(409, 'ask_front_desk', `Please ask the front desk to change ${what}.`);

/** The allow list. One name that is not on it and nothing is saved. */
function onlyThese(body: Row, allowed: readonly string[]): void {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new CrmError(400, 'bad_request', 'Nothing was saved.');
  const extra = Object.keys(body).filter(key => !allowed.includes(key));
  if (extra.length) throw new CrmError(403, 'field_not_allowed', 'That cannot be changed here. Nothing was saved. Please ask the front desk.', { fields: extra.slice(0, 10) });
  for (const key of Object.keys(body)) {
    if (body[key] !== null && typeof body[key] !== 'string') throw new CrmError(400, 'bad_request', 'Nothing was saved.');
  }
}

function readPhone(raw: unknown, required: boolean): string | null {
  const text = str(raw);
  if (!text) {
    if (required) throw new CrmError(400, 'phone_required', 'Add a phone number so the school can reach you.');
    return null;
  }
  const phone = toE164(text);
  if (!phone) throw new CrmError(400, 'bad_phone', 'Enter a 10-digit phone number.');
  return phone;
}

function readName(raw: unknown, which: string): string {
  const text = str(raw).replace(/\s+/g, ' ');
  if (!text || text.length > 80) throw new CrmError(400, 'bad_name', `Add a ${which} name under 80 characters.`);
  if (LINK_TEXT.test(text) || SCHEME.test(text)) throw new CrmError(400, 'bad_name', 'Names cannot include a phone number, email, or link.');
  if (/[<>]/.test(text)) throw new CrmError(400, 'bad_name', 'Names cannot include < or >.');
  return text;
}

function readPreferred(raw: unknown): string | null {
  const text = str(raw).replace(/\s+/g, ' ');
  if (!text) return null;
  if (text.length > PREFERRED_MAX) throw new CrmError(400, 'bad_name', `Keep the name under ${PREFERRED_MAX} characters.`);
  if (!/^[\p{L}][\p{L}\p{M}' .-]*$/u.test(text)) throw new CrmError(400, 'bad_name', 'Use letters only for the name your student goes by.');
  return text;
}

function readMedical(raw: unknown): string | null {
  const text = String(raw ?? '').replace(/\r\n?/g, '\n').replace(/[^\S\n]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  if (!text) return null;
  if (text.length > MEDICAL_MAX) throw new CrmError(400, 'too_long', `Keep medical notes under ${MEDICAL_MAX} characters.`);
  if (SCHEME.test(text) || /https?:/i.test(text) || /[<>]/.test(text)) throw new CrmError(400, 'bad_text', 'Medical notes cannot include a link, < or >.');
  return text;
}

type Address = { line1: string | null; city: string | null; region: string | null; postal: string | null };
const ADDRESS_COLUMN: Record<keyof Address, string> = { line1: 'address_line1', city: 'address_city', region: 'address_region', postal: 'address_postal' };
const ADDRESS_FIELD: Record<keyof Address, string> = { line1: 'addressLine1', city: 'addressCity', region: 'addressRegion', postal: 'addressPostal' };

function readAddress(body: Row): Address {
  const line1 = str(body.line1).replace(/\s+/g, ' ');
  const city = str(body.city).replace(/\s+/g, ' ');
  const region = str(body.region).toUpperCase();
  const postal = str(body.postal);
  if (!line1 || !city || !region || !postal) throw new CrmError(400, 'address_required', 'Fill in the street, city, state and ZIP code.');
  if (line1.length > 80 || city.length > 80) throw new CrmError(400, 'bad_address', 'Keep the street and the city under 80 characters.');
  for (const text of [line1, city]) {
    if (SCHEME.test(text) || /https?:|@/i.test(text) || /[<>]/.test(text)) throw new CrmError(400, 'bad_address', 'An address cannot include a link, an email, < or >.');
  }
  if (!/^[\p{L}][\p{L}' .-]*$/u.test(city)) throw new CrmError(400, 'bad_address', 'Check the city.');
  if (!/^[A-Z]{2}$/.test(region)) throw new CrmError(400, 'bad_address', 'Use the two letters of the state, such as WI.');
  if (!/^\d{5}$/.test(postal)) throw new CrmError(400, 'bad_address', 'Use a 5-digit ZIP code.');
  return { line1, city, region, postal };
}

type Kind = 'emergency' | 'pickup';
const KIND_FIELD: Record<Kind, string> = { emergency: 'emergencyContact', pickup: 'pickupPerson' };
type ContactValues = { memberId: string | null; firstName: string; lastName: string; relationship: string | null; phone: string | null };

function readContact(body: Row, kind: Kind, current: ContactValues): ContactValues {
  const next = { ...current };
  if (has(body, 'firstName')) next.firstName = str(body.firstName);
  if (has(body, 'lastName')) next.lastName = str(body.lastName);
  next.firstName = readName(next.firstName, 'first');
  next.lastName = readName(next.lastName, 'last');
  if (has(body, 'relationship')) {
    const text = str(body.relationship).replace(/\s+/g, ' ');
    if (text.length > 80 || LINK_TEXT.test(text) || SCHEME.test(text) || /[<>]/.test(text)) throw new CrmError(400, 'bad_relationship', 'Use a short relationship, such as Dad or Grandma.');
    next.relationship = text || null;
  }
  if (has(body, 'phone')) next.phone = readPhone(body.phone, false);
  if (kind === 'emergency' && !next.phone) throw new CrmError(400, 'phone_required', 'Add a phone number for an emergency contact.');
  if (has(body, 'memberId')) {
    const id = lower(body.memberId);
    if (id && !isUuid(id)) throw new CrmError(400, 'bad_member', 'Pick a student from this family.');
    next.memberId = id || null;
  }
  return next;
}

const contactWords = (v: { first_name?: unknown; last_name?: unknown; relationship?: unknown; phone?: unknown }, student: string) =>
  [`${str(v.first_name)} ${str(v.last_name)}`.trim(), str(v.relationship), str(v.phone), student ? `for ${student}` : 'for every student'].filter(Boolean).join(', ').slice(0, 400);

function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits ? 'ends in ' + digits.slice(-2) : '';
}

type Who = { actor: Actor; email: string; role: string };
type Place = {
  familyId: string;
  scope: PayerScope;
  /** This parent's own guardian row, when exactly one carries the email. */
  selfId: string | null;
  /** May read and change the family's home address. */
  address: boolean;
};

/** The families of this sign-in where it is a parent, in the order of the sign-in. */
async function placesOf(pool: SqlPool, actor: Actor): Promise<{ places: Place[]; otherSide: boolean }> {
  const email = lower(actor.email);
  const out: Place[] = [];
  let otherSide = false;
  for (const familyId of actor.familyIds) {
    if (!isUuid(familyId)) continue;
    const reach = await familyReach(pool, actor, familyId);
    if (reach.as !== 'parent') continue;
    // Go Ninja only: this page is not there for that family.
    if (!(await brandsOf(pool, familyId)).lvlup) { otherSide = true; continue; }
    const scope = await payerOf(pool, actor, familyId);
    const mine = (await pool.query(
      `select distinct g.id::text as id from guardians g join guardian_families gf on gf.guardian_id = g.id
        where gf.family_id = $1 and $2 <> '' and (lower(btrim(g.email)) = $2 or lower(btrim(g.secondary_email)) = $2)`,
      [familyId, email],
    )).rows as Row[];
    const parents = (await pool.query(`select 1 from guardian_families where family_id = $1 limit 1`, [familyId])).rowCount;
    // One address on two guardians says nothing about which of them this is.
    const selfId = mine.length === 1 ? str(mine[0].id) : null;
    const pays = parents ? await placeInFamily(pool, familyId, email) === 'payer' : true;
    out.push({ familyId, scope, selfId, address: !scope.split && pays });
  }
  return { places: out, otherSide };
}

async function enter(input: { actor: Actor | null; pool: SqlPool; write: boolean }): Promise<{ who: Who; places: Place[] }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (!await memberSelfEditOn(input.pool)) throw notThere();
  // Staff who look at a family's page read it. They never change it from there.
  if (input.write && input.actor.viewAs) throw new CrmError(403, 'view_only', 'This is a read-only view.');
  const actor = familyHouseholdActor(input.actor);
  if (!actor || (actor.role !== 'guardian' && actor.role !== 'member')) throw parentOnly();
  const { places, otherSide } = await placesOf(input.pool, actor);
  if (!places.length) throw otherSide ? notThere() : parentOnly();
  return { who: { actor, email: lower(actor.email), role: actor.role }, places };
}

async function underDailyLimit(db: Sql, who: Who): Promise<void> {
  const row = (await db.query(
    `select count(*)::int as n from profile_audit where action = $1 and lower(actor_email) = $2 and at > now() - interval '1 day'`, [SELF_EDIT_ACTION, who.email],
  )).rows[0];
  if (Number(row?.n) >= CHANGES_A_DAY) throw new CrmError(429, 'rate_limited', 'You made a lot of changes today. Please try again tomorrow, or ask the front desk.');
}

async function note(tx: Sql, who: Who, row: { type: 'member' | 'guardian' | 'member_contact'; id: string; familyId: string; field: string; from: string | null; to: string | null; locationId?: string | null }): Promise<void> {
  await tx.query(
    `insert into profile_audit (actor_email, actor_role, actor_kind, action, entity_type, entity_id, family_id, field, old_value, new_value, changed_by_parent, location_id)
     values ($1, $2, 'parent', $3, $4, $5, $6, $7, $8, $9, true, $10)`,
    [who.email, who.role, SELF_EDIT_ACTION, row.type, row.id, row.familyId, row.field, row.from, row.to, row.locationId ?? null],
  );
}

type FamilyView = Awaited<ReturnType<typeof viewOf>>;

async function viewOf(pool: Sql, place: Place) {
  const { familyId, scope } = place;
  const students = (await pool.query(
    `select id::text as id, first_name, last_name, preferred_name, medical_notes, address_line1, address_city, address_region, address_postal
       from members where family_id = $1 and location_id = any($2::text[]) order by first_name, id`, [familyId, LVLUP],
  )).rows as Row[];
  const you = place.selfId
    ? (await pool.query(`select id::text as id, first_name, last_name, phone, phone_2 from guardians where id = $1`, [place.selfId])).rows[0] as Row | undefined
    : undefined;
  const rule = await contactRule(pool, scope);
  const contacts = ((await pool.query(
    `select id::text as id, member_id::text as member_id, kind, first_name, last_name, relationship, phone, added_by, added_by_guardian_id::text as added_by_guardian_id
       from member_contacts c where family_id = $1 and kind in ('emergency', 'pickup')
        and (member_id is null or exists (select 1 from members m where m.id = c.member_id and m.location_id = any($2::text[])))
      order by kind, sort_order, created_at, id`, [familyId, LVLUP],
  )).rows as Row[]).map(row => {
    const may = rule(row);
    const editable = may === 'all' && row.added_by === 'family' && isTheirs(row, scope);
    const base = { id: str(row.id), kind: str(row.kind) as Kind, memberId: row.member_id ? str(row.member_id) : null, editable };
    if (may === 'nothing') return { ...base, firstName: ANOTHER_PARENT, lastName: '', relationship: '', phone: '' };
    return {
      ...base, firstName: str(row.first_name), lastName: str(row.last_name), relationship: may === 'all' ? str(row.relationship) : '',
      phone: may !== 'all' ? '' : editable ? str(row.phone) : maskPhone(str(row.phone)),
    };
  });
  const lines = students.map(row => [str(row.address_line1), str(row.address_city), str(row.address_region), str(row.address_postal)]);
  const first = lines.find(line => line.some(Boolean)) || ['', '', '', ''];
  return {
    familyId,
    you: you ? { firstName: str(you.first_name), lastName: str(you.last_name), phone: str(you.phone), phone2: str(you.phone_2) } : null,
    students: students.map(row => ({ id: str(row.id), firstName: str(row.first_name), lastName: str(row.last_name), preferredName: str(row.preferred_name), medicalNotes: str(row.medical_notes) })),
    // Null: this sign-in does not read the address. The page says who to ask.
    address: place.address && students.length
      ? { line1: first[0], city: first[1], region: first[2], postal: first[3], mixed: lines.some(line => line.join('|') !== first.join('|')) }
      : null,
    contacts,
    canAddContacts: !(scope.separate && !scope.guardianId),
  };
}

async function page(pool: SqlPool, who: Who, places: Place[]) {
  const families: FamilyView[] = [];
  for (const place of places) families.push(await viewOf(pool, place));
  return { on: true, signInEmail: who.email, families, limits: { medicalNotes: MEDICAL_MAX, preferredName: PREFERRED_MAX, contacts: SAFETY_CONTACT_MAX } };
}

const placeFor = (places: Place[], familyId: string): Place => {
  const place = places.find(one => one.familyId === familyId);
  // Another family's id says the same as an id that does not exist.
  if (!place) throw notThere();
  return place;
};

async function saveMe(pool: SqlPool, who: Who, places: Place[], body: Row): Promise<string[]> {
  onlyThese(body, ALLOWED.me);
  const ids = [...new Set(places.map(place => place.selfId).filter((id): id is string => !!id))];
  if (ids.length !== 1) throw askDesk('your phone number');
  const place = places.find(one => one.selfId === ids[0])!;
  return withTx(pool, async tx => {
    await underDailyLimit(tx, who);
    const before = (await tx.query(`select phone, phone_2 from guardians where id = $1 for update`, [ids[0]])).rows[0] as Row | undefined;
    if (!before) throw notThere();
    const changed: Array<{ field: string; column: string; from: string; to: string | null }> = [];
    if (has(body, 'phone')) {
      const to = readPhone(body.phone, !!str(before.phone));
      if ((to ?? '') !== str(before.phone)) changed.push({ field: 'phone', column: 'phone', from: str(before.phone), to });
    }
    if (has(body, 'phone2')) {
      const to = readPhone(body.phone2, false);
      if ((to ?? '') !== str(before.phone_2)) changed.push({ field: 'phone2', column: 'phone_2', from: str(before.phone_2), to });
    }
    if (!changed.length) return [];
    await tx.query(`update guardians set ${changed.map((row, i) => `${row.column} = $${i + 2}`).join(', ')} where id = $1`, [ids[0], ...changed.map(row => row.to)]);
    for (const row of changed) await note(tx, who, { type: 'guardian', id: ids[0], familyId: place.familyId, field: row.field, from: row.from || null, to: row.to });
    return changed.map(row => row.field);
  });
}

async function saveStudent(pool: SqlPool, who: Who, places: Place[], memberId: string, body: Row): Promise<string[]> {
  onlyThese(body, ALLOWED.student);
  if (!isUuid(memberId)) throw notThere();
  return withTx(pool, async tx => {
    await underDailyLimit(tx, who);
    const before = (await tx.query(
      `select family_id::text as family_id, location_id, preferred_name, medical_notes from members where id = $1 and family_id::text = any($2::text[]) and location_id = any($3::text[]) for update`,
      [memberId, places.map(place => place.familyId), LVLUP],
    )).rows[0] as Row | undefined;
    if (!before) throw notThere();
    const changed: Array<{ field: string; column: string; from: string; to: string | null }> = [];
    if (has(body, 'preferredName')) {
      const to = readPreferred(body.preferredName);
      if ((to ?? '') !== str(before.preferred_name)) changed.push({ field: 'preferredName', column: 'preferred_name', from: str(before.preferred_name), to });
    }
    if (has(body, 'medicalNotes')) {
      const to = readMedical(body.medicalNotes);
      if ((to ?? '') !== str(before.medical_notes)) changed.push({ field: 'medicalNotes', column: 'medical_notes', from: str(before.medical_notes), to });
    }
    if (!changed.length) return [];
    await tx.query(`update members set ${changed.map((row, i) => `${row.column} = $${i + 2}`).join(', ')} where id = $1`, [memberId, ...changed.map(row => row.to)]);
    for (const row of changed) {
      await note(tx, who, { type: 'member', id: memberId, familyId: str(before.family_id), field: row.field, from: row.from || null, to: row.to, locationId: str(before.location_id) });
    }
    return changed.map(row => row.field);
  });
}

/** One home address for the family: every student of it gets the same one. */
async function saveAddress(pool: SqlPool, who: Who, places: Place[], body: Row): Promise<string[]> {
  onlyThese(body, ALLOWED.address);
  const place = placeFor(places, lower(body.familyId) || places[0].familyId);
  if (!place.address) throw askDesk('the address');
  const next = readAddress(body);
  return withTx(pool, async tx => {
    await underDailyLimit(tx, who);
    const students = (await tx.query(
      `select id::text as id, location_id, address_line1, address_city, address_region, address_postal from members where family_id = $1 order by id for update`, [place.familyId],
    )).rows as Row[];
    const fields = new Set<string>();
    for (const student of students) {
      const keys = (Object.keys(ADDRESS_COLUMN) as Array<keyof Address>).filter(key => str(student[ADDRESS_COLUMN[key]]) !== next[key]);
      if (!keys.length) continue;
      await tx.query(`update members set address_line1 = $2, address_city = $3, address_region = $4, address_postal = $5 where id = $1`, [student.id, next.line1, next.city, next.region, next.postal]);
      for (const key of keys) {
        fields.add(ADDRESS_FIELD[key]);
        await note(tx, who, { type: 'member', id: str(student.id), familyId: place.familyId, field: ADDRESS_FIELD[key], from: str(student[ADDRESS_COLUMN[key]]) || null, to: next[key], locationId: str(student.location_id) });
      }
    }
    return [...fields];
  });
}

async function studentOf(tx: Sql, familyId: string, memberId: string | null): Promise<string> {
  if (!memberId) return '';
  const row = (await tx.query(`select first_name from members where id = $1 and family_id = $2 and location_id = any($3::text[])`, [memberId, familyId, LVLUP])).rows[0];
  if (!row) throw new CrmError(400, 'bad_member', 'Pick a student from this family.');
  return str(row.first_name);
}

async function addContact(pool: SqlPool, who: Who, places: Place[], body: Row): Promise<string> {
  onlyThese(body, ALLOWED.contactNew);
  const kind = str(body.kind) as Kind;
  if (kind !== 'emergency' && kind !== 'pickup') throw new CrmError(400, 'bad_kind', 'Choose an emergency contact or a pickup person.');
  const values = readContact(body, kind, { memberId: null, firstName: '', lastName: '', relationship: null, phone: null });
  return withTx(pool, async tx => {
    await underDailyLimit(tx, who);
    let familyId = lower(body.familyId) || places[0].familyId;
    if (values.memberId) {
      const child = (await tx.query(`select family_id::text as family_id from members where id = $1`, [values.memberId])).rows[0] as Row | undefined;
      if (!child || !places.some(place => place.familyId === str(child.family_id))) throw new CrmError(400, 'bad_member', 'Pick a student from this family.');
      familyId = str(child.family_id);
    }
    const place = placeFor(places, familyId);
    const { scope } = place;
    // Two payers, and this parent is neither: nothing says whose this would be.
    if (scope.separate && !scope.guardianId) throw askDesk('this');
    const student = await studentOf(tx, familyId, values.memberId);
    if (kind === 'pickup') await guardPagePickup(tx, who.actor, familyId, [{ name: `${values.firstName} ${values.lastName}`, memberId: values.memberId }]);
    const saved = (await tx.query(
      `insert into member_contacts (family_id, member_id, kind, first_name, last_name, relationship, phone, gets_texts, gets_emails, added_by, added_by_guardian_id, sort_order)
       select $1, $2, $3, $4, $5, $6, $7, false, false, 'family', $8,
              coalesce((select max(sort_order) + 1 from member_contacts where family_id = $1), 0)
        where (select count(*) from member_contacts where family_id = $1 and added_by = 'family' and kind in ('emergency', 'pickup')) < ${SAFETY_CONTACT_MAX}
       returning id::text as id`,
      [familyId, values.memberId, kind, values.firstName, values.lastName, values.relationship, values.phone, scope.guardianId],
    )).rows[0] as Row | undefined;
    if (!saved) throw new CrmError(409, 'too_many_contacts', `A family can add up to ${SAFETY_CONTACT_MAX} emergency contacts and pickup people. Remove one first.`);
    await note(tx, who, { type: 'member_contact', id: str(saved.id), familyId, field: KIND_FIELD[kind], from: null, to: contactWords({ first_name: values.firstName, last_name: values.lastName, relationship: values.relationship, phone: values.phone }, student) });
    return str(saved.id);
  });
}

/** One this sign-in added itself. Anything else answers as if it were not there, or says who changes it. */
async function ownContact(tx: Sql, places: Place[], contactId: string): Promise<{ row: Row; place: Place }> {
  if (!isUuid(contactId)) throw notThere();
  const row = (await tx.query(
    `select id::text as id, family_id::text as family_id, member_id::text as member_id, kind, first_name, last_name, relationship, phone, added_by, added_by_guardian_id::text as added_by_guardian_id
       from member_contacts c where id = $1 and family_id::text = any($2::text[])
        and (member_id is null or exists (select 1 from members m where m.id = c.member_id and m.location_id = any($3::text[]))) for update`,
    [contactId, places.map(place => place.familyId), LVLUP],
  )).rows[0] as Row | undefined;
  if (!row || (row.kind !== 'emergency' && row.kind !== 'pickup')) throw notThere();
  const place = placeFor(places, str(row.family_id));
  if (row.added_by !== 'family') throw new CrmError(403, 'studio_contact', 'The school added this person. Ask the front desk to change it.');
  if (!isTheirs(row, place.scope)) throw new CrmError(403, 'not_yours', 'You did not add this person. Ask the front desk to change it.');
  return { row, place };
}

async function editContact(pool: SqlPool, who: Who, places: Place[], contactId: string, body: Row): Promise<string[]> {
  onlyThese(body, ALLOWED.contactEdit);
  return withTx(pool, async tx => {
    await underDailyLimit(tx, who);
    const { row, place } = await ownContact(tx, places, contactId);
    const kind = str(row.kind) as Kind;
    const values = readContact(body, kind, { memberId: row.member_id ? str(row.member_id) : null, firstName: str(row.first_name), lastName: str(row.last_name), relationship: str(row.relationship) || null, phone: str(row.phone) || null });
    const student = await studentOf(tx, place.familyId, values.memberId);
    const was = contactWords(row, await studentOf(tx, place.familyId, row.member_id ? str(row.member_id) : null).catch(() => ''));
    const now = contactWords({ first_name: values.firstName, last_name: values.lastName, relationship: values.relationship, phone: values.phone }, student);
    if (was === now) return [];
    if (kind === 'pickup') await guardPagePickup(tx, who.actor, place.familyId, [{ name: `${values.firstName} ${values.lastName}`, memberId: values.memberId }]);
    await tx.query(
      `update member_contacts set member_id = $2, first_name = $3, last_name = $4, relationship = $5, phone = $6::text,
              gets_texts = gets_texts and $6::text is not null, updated_at = now() where id = $1`,
      [contactId, values.memberId, values.firstName, values.lastName, values.relationship, values.phone],
    );
    await note(tx, who, { type: 'member_contact', id: contactId, familyId: place.familyId, field: KIND_FIELD[kind], from: was, to: now });
    return [KIND_FIELD[kind]];
  });
}

async function removeContact(pool: SqlPool, who: Who, places: Place[], contactId: string): Promise<void> {
  await withTx(pool, async tx => {
    await underDailyLimit(tx, who);
    const { row, place } = await ownContact(tx, places, contactId);
    const kind = str(row.kind) as Kind;
    const was = contactWords(row, await studentOf(tx, place.familyId, row.member_id ? str(row.member_id) : null).catch(() => ''));
    await tx.query(`delete from member_contacts where id = $1`, [contactId]);
    await note(tx, who, { type: 'member_contact', id: contactId, familyId: place.familyId, field: KIND_FIELD[kind], from: was, to: null });
  });
}

export async function handleFamilyProfile(input: { method: string; parts: string[]; actor: Actor | null; body: Row; pool: SqlPool }): Promise<Answer> {
  const { method, parts, pool } = input;
  const body = input.body || {};
  const { who, places } = await enter({ actor: input.actor, pool, write: method !== 'GET' });
  // Every save answers with the page as the database has it now, so the app shows what was saved and nothing else.
  const saved = async (changedFields: string[], status = 200): Promise<Answer> => ({ status, body: { saved: true, changedFields, ...await page(pool, who, places) } });
  if (method === 'GET') return { status: 200, body: await page(pool, who, places) };
  if (parts[3] === 'me') return saved(await saveMe(pool, who, places, body));
  if (parts[3] === 'students') return saved(await saveStudent(pool, who, places, lower(parts[4]), body));
  if (parts[3] === 'address') return saved(await saveAddress(pool, who, places, body));
  if (parts[3] === 'contacts' && method === 'POST') {
    const id = await addContact(pool, who, places, body);
    return { status: 201, body: { saved: true, changedFields: ['contact'], contactId: id, ...await page(pool, who, places) } };
  }
  if (parts[3] === 'contacts' && method === 'PATCH') return saved(await editContact(pool, who, places, lower(parts[4]), body));
  if (parts[3] === 'contacts' && method === 'DELETE') {
    await removeContact(pool, who, places, lower(parts[4]));
    return saved(['contact']);
  }
  throw notThere();
}

// --- What staff see ---------------------------------------------------------

const FIELD_WORDS: Record<string, string> = {
  preferredName: 'Goes by', medicalNotes: 'Medical notes', addressLine1: 'Street address', addressCity: 'City', addressRegion: 'State', addressPostal: 'ZIP code',
  phone: 'Mobile phone', phone2: 'Second phone', emergencyContact: 'Emergency contact', pickupPerson: 'Pickup person',
};

export type FamilyChange = {
  at: string;
  /** The day at the schools. */
  on: string;
  by: string;
  field: string;
  label: string;
  /** Whose detail it is: the student, a parent, or a person on the list. */
  about: string;
  from: string;
  to: string;
  notice: boolean;
};

/**
 * What the family changed itself, newest first, for one student's page: the student's own details,
 * the parents' phone numbers, and the family's emergency contacts and pickup people. Staff only;
 * the caller has already checked that this login may open the student.
 */
export async function familyChangesFor(db: Sql, input: { memberId: string; familyId: string; limit?: number }): Promise<FamilyChange[]> {
  if (!isUuid(input.memberId) || !isUuid(input.familyId)) return [];
  const rows = (await db.query(
    `select a.at, to_char(a.at at time zone 'America/Chicago', 'YYYY-MM-DD') as on_day, a.actor_email, a.entity_type, a.field, a.old_value, a.new_value,
            coalesce(nullif(btrim(concat_ws(' ', g.first_name, g.last_name)), ''), a.actor_email) as by_name,
            case a.entity_type when 'guardian' then nullif(btrim(concat_ws(' ', o.first_name, o.last_name)), '') end as parent_name
       from profile_audit a
       left join lateral (select p.first_name, p.last_name from guardians p join guardian_families gf on gf.guardian_id = p.id
                           where gf.family_id = $2 and lower(a.actor_email) in (lower(btrim(p.email)), lower(btrim(p.secondary_email))) order by p.created_at, p.id limit 1) g on true
       left join guardians o on a.entity_type = 'guardian' and o.id = a.entity_id
      where a.action = $3 and a.changed_by_parent
        and ((a.entity_type = 'member' and a.entity_id = $1)
          or (a.entity_type = 'guardian' and exists (select 1 from guardian_families gf where gf.guardian_id = a.entity_id and gf.family_id = $2))
          or (a.entity_type = 'member_contact' and a.family_id = $2))
      order by a.at desc, a.id limit $4`,
    [input.memberId, input.familyId, SELF_EDIT_ACTION, Math.min(Math.max(input.limit ?? 12, 1), 50)],
  )).rows as Row[];
  return rows.map(row => ({
    at: new Date(row.at).toISOString(), on: str(row.on_day), by: str(row.by_name), field: str(row.field), label: FIELD_WORDS[str(row.field)] || 'Details',
    about: row.entity_type === 'guardian' ? str(row.parent_name) || 'Parent' : '',
    from: str(row.old_value), to: str(row.new_value), notice: NOTICE_FIELDS.includes(str(row.field)),
  }));
}

/** The alert at the top of the student's page, for the changes staff should not miss. */
export function familyChangeAlerts(changes: FamilyChange[], today: string): Array<{ kind: 'family_change'; tone: 'warn'; title: string; text: string }> {
  const days = (from: string) => Math.round((Date.parse(today + 'T12:00:00Z') - Date.parse(from + 'T12:00:00Z')) / 86_400_000);
  const seen = new Set<string>();
  const out: Array<{ kind: 'family_change'; tone: 'warn'; title: string; text: string }> = [];
  for (const row of changes) {
    if (!row.notice || seen.has(row.field) || !(days(row.on) <= NOTICE_DAYS)) continue;
    seen.add(row.field);
    const what = { medicalNotes: 'medical notes', emergencyContact: 'an emergency contact', pickupPerson: 'who can pick up' }[row.field] || 'details';
    const [, month, day] = row.on.split('-').map(Number);
    const when = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][month - 1] + ' ' + day;
    out.push({ kind: 'family_change', tone: 'warn', title: `The family changed ${what}`, text: `${row.by} on ${when}. See "Changed by the family" below.` });
  }
  return out;
}
