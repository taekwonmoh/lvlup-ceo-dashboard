/**
 * Extra phone numbers and emails for a family, such as a parent in another home.
 *
 * Staff:  POST /v1/desk/members/:id/contacts, PATCH|DELETE .../contacts/:contactId
 * Family: GET|POST /v1/family/contacts, PATCH|DELETE /v1/family/contacts/:contactId
 *
 * A contact can cover the whole family or one child. "Gets texts" and "gets
 * emails" decide whether staff messages include it. Billing notices still go to
 * the paying parent only, and a contact never grants a sign-in.
 *
 * Parents who live apart may not want their number shared, so a family login
 * sees contacts the studio added with the phone and email masked, and can change
 * only the ones the family added. Where two payers share the family, or did, each sees and
 * changes the details of the ones they added themselves, and nobody else's. A contact that is
 * really the other payer is only called "Another parent" there. Staff always see the name.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { toE164 } from './automation-run.ts';
import { isValidEmail } from './email-send.ts';
import { CrmError } from './errors.ts';
import { guardPagePickup } from './gn-kids.ts';
import { familyHouseholdActor } from './parent-identity.ts';
import { payerOf, payersOf, type PayerScope } from './payer-scope.ts';
import { isUuid, type Sql } from './query.ts';

/** Most contacts one family can add for itself. */
export const FAMILY_CONTACT_MAX = 10;

const COLUMNS = `id, family_id, member_id, kind, first_name, last_name, relationship, phone, email,
  gets_texts, gets_emails, added_by, added_by_guardian_id`;
const LINK_TEXT = /\d{3}[\s.)-]*\d{3}[\s.-]*\d{4}|https?:|@/i;

export type FamilyContact = {
  id: string;
  memberId: string | null;
  kind: string;
  firstName: string;
  lastName: string;
  relationship: string;
  phone: string;
  email: string;
  getsTexts: boolean;
  getsEmails: boolean;
  addedBy: string | null;
};

type Row = Record<string, unknown>;
type Values = Omit<FamilyContact, 'id' | 'addedBy' | 'kind'>;

export function isStaffContactPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'desk' || parts[2] !== 'members' || parts[4] !== 'contacts') return false;
  return (parts.length === 5 && method === 'POST') || (parts.length === 6 && (method === 'PATCH' || method === 'DELETE'));
}

export function isFamilyContactPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'family' || parts[2] !== 'contacts') return false;
  return (parts.length === 3 && (method === 'GET' || method === 'POST'))
    || (parts.length === 4 && (method === 'PATCH' || method === 'DELETE'));
}

const str = (value: unknown) => String(value ?? '').trim();

export function contactView(row: Row): FamilyContact {
  return {
    id: str(row.id),
    memberId: row.member_id == null ? null : str(row.member_id),
    kind: str(row.kind),
    firstName: str(row.first_name),
    lastName: str(row.last_name),
    relationship: str(row.relationship),
    phone: str(row.phone),
    email: str(row.email),
    getsTexts: row.gets_texts === true,
    getsEmails: row.gets_emails === true,
    addedBy: row.added_by == null ? null : str(row.added_by),
  };
}

function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits ? 'ends in ' + digits.slice(-2) : '';
}

function maskEmail(email: string): string {
  return email.includes('@') ? email.slice(0, 1) + '•••@' + email.split('@')[1] : '';
}

/** One nobody's name is on may hold the other parent's number, so with two payers, now or before, it is nobody's. */
const isTheirs = (row: Row, scope: PayerScope): boolean => !scope.split || (!!row.added_by_guardian_id && row.added_by_guardian_id === scope.selfId);

/** What one of two payers reads in place of the other one's name. */
export const ANOTHER_PARENT = 'Another parent';
const digits = (value: unknown) => str(value).replace(/\D/g, '').slice(-10);
const lower = (value: unknown) => str(value).toLowerCase();

/**
 * How much of a contact one parent may read where two payers share the family, or did. The same on
 * every page. all: they added it. name: somebody else did. nothing: it is really the other payer, by
 * name, address, or number.
 */
export async function contactRule(db: Sql, scope: PayerScope): Promise<(row: Row) => 'all' | 'name' | 'nothing'> {
  if (!scope.split) return () => 'all';
  const people = (await db.query(
    `select g.id::text as id, g.first_name, g.last_name, g.email, g.secondary_email, g.email_2, g.phone, g.phone_2
       from guardians g where g.id in (select p.guardian_id from payment_split_payers p join payment_splits s on s.id = p.split_id where s.family_id = $1) or g.id = $2::uuid`,
    [scope.familyId, scope.selfId],
  )).rows as Row[];
  const named = (row: Row, person: Row) => !!lower(row.first_name) && lower(row.first_name) === lower(person.first_name) && lower(row.last_name) === lower(person.last_name);
  const [others, self] = [people.filter(person => person.id !== scope.selfId), people.find(person => person.id === scope.selfId)];
  return row => {
    if (isTheirs(row, scope)) return 'all';
    if (!(self && named(row, self)) && others.some(person => named(row, person)
      || (!!lower(row.email) && [person.email, person.secondary_email, person.email_2].map(lower).includes(lower(row.email)))
      || (!!digits(row.phone) && [person.phone, person.phone_2].map(digits).includes(digits(row.phone))))) return 'nothing';
    return 'name';
  };
}

/** What a family login may see. Studio-added and imported rows are masked and read-only. */
async function familyView(db: Sql, row: Row, scope: PayerScope, rule?: Awaited<ReturnType<typeof contactRule>>) {
  const contact = contactView(row);
  const may = (rule || await contactRule(db, scope))(row);
  if (may === 'nothing') return { ...contact, firstName: ANOTHER_PARENT, lastName: '', relationship: '', phone: '', email: '', editable: false };
  if (may === 'name') return { ...contact, phone: '', email: '', editable: false };
  const editable = contact.addedBy === 'family';
  return {
    ...contact,
    phone: editable ? contact.phone : maskPhone(contact.phone),
    email: editable ? contact.email : maskEmail(contact.email),
    editable,
  };
}

/** Contacts for a family, or for one child: that child's own and the whole-family ones. */
export async function loadFamilyContacts(pool: Sql, familyId: string, memberId?: string): Promise<Row[]> {
  return (await pool.query(
    `select ${COLUMNS} from member_contacts
      where family_id = $1 and ($2::uuid is null or member_id is null or member_id = $2::uuid)
      order by sort_order, created_at, id`,
    [familyId, memberId ?? null],
  )).rows as Row[];
}

function readName(value: unknown, which: string): string {
  const text = str(value).replace(/\s+/g, ' ');
  if (!text || text.length > 80) throw new CrmError(400, 'bad_name', `Add a ${which} name under 80 characters.`);
  if (LINK_TEXT.test(text)) throw new CrmError(400, 'bad_name', 'Names cannot include a phone number, email, or link.');
  if (/[<>]/.test(text)) throw new CrmError(400, 'bad_name', 'Names cannot include < or >.');
  return text;
}

/** Merge a request onto the current values, then check the result as a whole. */
function readValues(body: Row, current: Values): Values {
  const has = (key: string) => Object.prototype.hasOwnProperty.call(body, key);
  const next = { ...current };
  if (has('firstName')) next.firstName = str(body.firstName);
  if (has('lastName')) next.lastName = str(body.lastName);
  next.firstName = readName(next.firstName, 'first');
  next.lastName = readName(next.lastName, 'last');
  if (has('relationship')) next.relationship = str(body.relationship);
  if (next.relationship.length > 80 || LINK_TEXT.test(next.relationship)) {
    throw new CrmError(400, 'bad_relationship', 'Use a short relationship, such as Dad or Grandma.');
  }
  if (has('phone')) {
    const raw = str(body.phone);
    const phone = raw ? toE164(raw) : '';
    if (raw && !phone) throw new CrmError(400, 'bad_phone', 'Enter a 10-digit phone number.');
    next.phone = phone || '';
  }
  if (has('email')) {
    const email = str(body.email).toLowerCase();
    if (email && (!isValidEmail(email) || email.length > 200)) throw new CrmError(400, 'bad_email', 'Enter a valid email address.');
    next.email = email;
  }
  if (has('getsTexts')) next.getsTexts = body.getsTexts === true;
  if (has('getsEmails')) next.getsEmails = body.getsEmails === true;
  if (has('memberId')) {
    const id = str(body.memberId).toLowerCase();
    if (id && !isUuid(id)) throw new CrmError(400, 'bad_member', 'Pick a child from this family.');
    next.memberId = id || null;
  }
  if (!next.phone && !next.email) throw new CrmError(400, 'contact_required', 'Add a phone number or an email.');
  if (!next.phone) next.getsTexts = false;
  if (!next.email) next.getsEmails = false;
  return next;
}

const BLANK: Values = {
  memberId: null, firstName: '', lastName: '', relationship: '', phone: '', email: '', getsTexts: false, getsEmails: false,
};

async function assertChild(pool: Sql, familyId: string, memberId: string | null): Promise<void> {
  if (!memberId) return;
  const row = await pool.query(`select 1 from members where id = $1 and family_id = $2`, [memberId, familyId]);
  if (!row.rowCount) throw new CrmError(400, 'bad_member', 'Pick a child from this family.');
}

async function audit(pool: Sql, actor: Actor, action: string, contactId: string): Promise<void> {
  await pool.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id) values ($1, $2, 'member_contact', $3)`,
    [actor.email, action, contactId],
  );
}

async function addContact(pool: Sql, actor: Actor, familyId: string, body: Row, by: 'staff' | 'family', guardianId: string | null = null): Promise<Row> {
  const v = readValues(body, BLANK);
  await assertChild(pool, familyId, v.memberId);
  const saved = (await pool.query(
    `insert into member_contacts
       (family_id, member_id, kind, first_name, last_name, relationship, phone, email, gets_texts, gets_emails, added_by, added_by_guardian_id, sort_order)
     select $1, $2, 'other', $3, $4, $5, $6, $7, $8, $9, $10, $11,
            coalesce((select max(sort_order) + 1 from member_contacts where family_id = $1), 0)
      where $10 <> 'family'
         or (select count(*) from member_contacts where family_id = $1 and added_by = 'family') < ${FAMILY_CONTACT_MAX}
     returning ${COLUMNS}`,
    [familyId, v.memberId, v.firstName, v.lastName, v.relationship || null, v.phone || null, v.email || null, v.getsTexts, v.getsEmails, by, guardianId],
  )).rows[0] as Row | undefined;
  if (!saved) throw new CrmError(409, 'too_many_contacts', `A family can add up to ${FAMILY_CONTACT_MAX} contacts.`);
  await audit(pool, actor, 'family_contact_add', str(saved.id));
  return saved;
}

async function findContact(pool: Sql, familyIds: string[], contactId: string): Promise<Row> {
  if (!isUuid(contactId)) throw new CrmError(404, 'not_found', 'Not found.');
  const row = (await pool.query(
    `select ${COLUMNS} from member_contacts where id = $1 and family_id::text = any($2::text[])`,
    [contactId, familyIds],
  )).rows[0] as Row | undefined;
  if (!row) throw new CrmError(404, 'not_found', 'Not found.');
  return row;
}

async function editContact(pool: Sql, actor: Actor, row: Row, body: Row): Promise<Row> {
  const v = readValues(body, contactView(row));
  await assertChild(pool, str(row.family_id), v.memberId);
  if (row.kind === 'pickup') await guardPagePickup(pool, actor, str(row.family_id), [{ name: `${v.firstName} ${v.lastName}`, memberId: v.memberId }]);
  const saved = (await pool.query(
    `update member_contacts
        set member_id = $2, first_name = $3, last_name = $4, relationship = $5, phone = $6, email = $7,
            gets_texts = $8, gets_emails = $9, updated_at = now()
      where id = $1 returning ${COLUMNS}`,
    [row.id, v.memberId, v.firstName, v.lastName, v.relationship || null, v.phone || null, v.email || null, v.getsTexts, v.getsEmails],
  )).rows[0] as Row | undefined;
  if (!saved) throw new CrmError(404, 'not_found', 'Not found.');
  await audit(pool, actor, 'family_contact_edit', str(row.id));
  return saved;
}

async function removeContact(pool: Sql, actor: Actor, row: Row): Promise<void> {
  await pool.query(`delete from member_contacts where id = $1`, [row.id]);
  await audit(pool, actor, 'family_contact_remove', str(row.id));
}

type Input = { method: string; parts: string[]; actor: Actor | null; body: Row; pool: Sql };

export async function handleStaffContacts(input: Input): Promise<{ status: number; body: unknown }> {
  const { method, parts, actor, pool } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (!isUuid(parts[3])) throw new CrmError(404, 'not_found', 'Not found.');
  const member = (await pool.query(`select family_id, location_id from members where id = $1`, [parts[3]])).rows[0] as Row | undefined;
  if (!member || !canSeeLocation(actor, str(member.location_id))) throw new CrmError(404, 'not_found', 'Not found.');
  const familyId = str(member.family_id);
  if (method === 'POST') {
    return { status: 201, body: { contact: contactView(await addContact(pool, actor, familyId, input.body, 'staff')) } };
  }
  const row = await findContact(pool, [familyId], parts[5]);
  if (method === 'DELETE') {
    await removeContact(pool, actor, row);
    return { status: 200, body: { removed: str(row.id) } };
  }
  return { status: 200, body: { contact: contactView(await editContact(pool, actor, row, input.body)) } };
}

export async function handleFamilyContacts(input: Input): Promise<{ status: number; body: unknown }> {
  const { method, parts, pool } = input;
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const actor = familyHouseholdActor(input.actor);
  // A student's own login does not manage the family's contacts.
  if (!actor || actor.role !== 'guardian') throw new CrmError(403, 'forbidden', 'Sign in with the parent account to manage contacts.');
  if (parts.length === 3 && method === 'GET') {
    const contacts: unknown[] = [];
    const scopes = await payersOf(pool, actor, actor.familyIds);
    for (const familyId of actor.familyIds) {
      const rule = await contactRule(pool, scopes.get(familyId)!);
      for (const row of await loadFamilyContacts(pool, familyId)) contacts.push(await familyView(pool, row, scopes.get(familyId)!, rule));
    }
    return { status: 200, body: { contacts } };
  }
  if (method === 'POST') {
    let familyId = actor.familyIds[0];
    const childId = str(input.body.memberId).toLowerCase();
    if (isUuid(childId)) {
      const child = (await pool.query(`select family_id from members where id = $1`, [childId])).rows[0] as Row | undefined;
      if (!child || !actor.familyIds.includes(str(child.family_id))) throw new CrmError(400, 'bad_member', 'Pick a child from this family.');
      familyId = str(child.family_id);
    }
    const scope = await payerOf(pool, actor, familyId);
    if (scope.separate && !scope.guardianId) throw new CrmError(409, 'ask_front_desk', 'Please ask the front desk to add this contact.');
    return { status: 201, body: { contact: await familyView(pool, await addContact(pool, actor, familyId, input.body, 'family', scope.guardianId), scope) } };
  }
  const row = await findContact(pool, actor.familyIds, parts[3]);
  if (row.added_by !== 'family') throw new CrmError(403, 'studio_contact', 'The studio added this contact. Ask the front desk to change it.');
  const scope = await payerOf(pool, actor, str(row.family_id));
  if (!isTheirs(row, scope)) throw new CrmError(403, 'not_yours', 'You did not add this contact. Ask the front desk to change it.');
  if (method === 'DELETE') {
    await removeContact(pool, actor, row);
    return { status: 200, body: { removed: str(row.id) } };
  }
  return { status: 200, body: { contact: await familyView(pool, await editContact(pool, actor, row, input.body), scope) } };
}
