/**
 * Extra phone numbers and emails for a family, such as a parent in another home.
 *
 * Staff:  POST /v1/desk/members/:id/contacts, PATCH|DELETE .../contacts/:contactId
 * Family: GET|POST /v1/family/contacts, PATCH|DELETE /v1/family/contacts/:contactId
 *
 * A contact can cover the whole family or one child. "Gets texts" and "gets
 * emails" decide whether staff messages include it. Billing notices still go to
 * the paying parent only. A contact is not a sign-in. Giving one is a separate choice
 * on the same person, behind its own switch: see family-logins.ts, which adds
 *   PUT /v1/family/contacts/:contactId/access
 *   PUT /v1/desk/members/:id/contacts/:contactId/access
 * and `access` on each contact while the switch is on.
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
import { ANOTHER_PARENT, contactRule, isTheirs } from './contact-rule.ts';
import { CrmError } from './errors.ts';
import { accessChanges, accessOfContacts, accessRules, familyLoginsOn, guardContactChange, setAccess, type AccessView } from './family-logins.ts';
import { guardPagePickup } from './gn-kids.ts';
import { familyHouseholdActor } from './parent-identity.ts';
import { payerOf, payersOf, type PayerScope } from './payer-scope.ts';
import { isUuid, withTx, type Sql, type SqlPool } from './query.ts';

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
  return (parts.length === 5 && method === 'POST') || (parts.length === 6 && (method === 'PATCH' || method === 'DELETE'))
    || (parts.length === 7 && parts[6] === 'access' && method === 'PUT');
}

export function isFamilyContactPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'family' || parts[2] !== 'contacts') return false;
  return (parts.length === 3 && (method === 'GET' || method === 'POST'))
    || (parts.length === 4 && (method === 'PATCH' || method === 'DELETE'))
    || (parts.length === 5 && parts[4] === 'access' && method === 'PUT');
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

export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits ? 'ends in ' + digits.slice(-2) : '';
}

export function maskEmail(email: string): string {
  return email.includes('@') ? email.slice(0, 1) + '•••@' + email.split('@')[1] : '';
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

const accessBody = (body: Row): Row | null => (body.access && typeof body.access === 'object' && !Array.isArray(body.access) ? body.access as Row : null);

/** Adds a contact, and with the switch on also what they may do. Both or neither. */
async function addWithAccess(pool: Sql, actor: Actor, familyId: string, body: Row, by: 'staff' | 'family', guardianId: string | null = null): Promise<{ row: Row; access?: AccessView | null }> {
  const asked = accessBody(body);
  if (!asked || !await familyLoginsOn(pool)) return { row: await addContact(pool, actor, familyId, body, by, guardianId) };
  return withTx(pool as SqlPool, async tx => {
    const row = await addContact(tx, actor, familyId, body, by, guardianId);
    return { row, access: await setAccess(tx, { actor, by, contact: row, body: asked }) };
  });
}

/** Taking a contact away takes the sign-in with it, so it follows the same rule and tells the paying parent. */
async function removeWithAccess(pool: Sql, actor: Actor, row: Row, by: 'staff' | 'family'): Promise<void> {
  if (!await familyLoginsOn(pool)) return removeContact(pool, actor, row);
  await withTx(pool as SqlPool, async tx => {
    await setAccess(tx, { actor, by, contact: row, body: { signIn: false, newsletters: false } });
    await removeContact(tx, actor, row);
  });
}

/** One contact's answer. The key is left out while the switch is off. */
async function withAccess(pool: Sql, contact: Record<string, unknown>, staff: boolean): Promise<Record<string, unknown>> {
  if (!await familyLoginsOn(pool)) return contact;
  return { ...contact, access: (await accessOfContacts(pool, [str(contact.id)], staff)).get(str(contact.id)) ?? null };
}

/** Each family record this login is on, with its students and what may be done there. The first one is the one it always was. */
async function familyRecords(pool: Sql, actor: Actor) {
  const records = [];
  for (const familyId of actor.familyIds) {
    const students = (await pool.query(`select id::text as id, coalesce(nullif(btrim(preferred_name), ''), first_name) as name from members where family_id = $1 order by first_name, id`, [familyId])).rows;
    if (familyId !== actor.familyIds[0] && !students.length) continue;
    records.push({ familyId, students: students.map(row => ({ id: str(row.id), name: str(row.name) })), ...await accessRules(pool, actor, familyId) });
  }
  return records;
}

const notThere = () => new CrmError(404, 'not_found', 'Not found.');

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
    const { row } = await addWithAccess(pool, actor, familyId, input.body, 'staff');
    return { status: 201, body: { contact: await withAccess(pool, contactView(row), true) } };
  }
  if (parts.length === 7 && !await familyLoginsOn(pool)) throw notThere();
  const row = await findContact(pool, [familyId], parts[5]);
  if (parts.length === 7) {
    await withTx(pool as SqlPool, tx => setAccess(tx, { actor, by: 'staff', contact: row, body: input.body }));
    return { status: 200, body: { contact: await withAccess(pool, contactView(row), true) } };
  }
  if (method === 'DELETE') {
    await removeWithAccess(pool, actor, row, 'staff');
    return { status: 200, body: { removed: str(row.id) } };
  }
  await guardContactChange(pool, { actor, by: 'staff', contact: row, body: input.body });
  return { status: 200, body: { contact: await withAccess(pool, contactView(await editContact(pool, actor, row, input.body)), true) } };
}

export async function handleFamilyContacts(input: Input): Promise<{ status: number; body: unknown }> {
  const { method, parts, pool } = input;
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const actor = familyHouseholdActor(input.actor);
  // A student's own login does not manage the family's contacts.
  if (!actor || actor.role !== 'guardian') throw new CrmError(403, 'forbidden', 'Sign in with the parent account to manage contacts.');
  if (parts.length === 3 && method === 'GET') {
    const rows: Row[] = [];
    const contacts: Record<string, unknown>[] = [];
    const theirs = new Set<string>();
    const scopes = await payersOf(pool, actor, actor.familyIds);
    for (const familyId of actor.familyIds) {
      const scope = scopes.get(familyId)!;
      const rule = await contactRule(pool, scope);
      for (const row of await loadFamilyContacts(pool, familyId)) {
        rows.push(row);
        if (isTheirs(row, scope)) theirs.add(str(row.id));
        contacts.push(await familyView(pool, row, scope, rule));
      }
    }
    if (!await familyLoginsOn(pool)) return { status: 200, body: { contacts } };
    // Two payers: what a person the other one added may do is not for this one.
    const access = await accessOfContacts(pool, [...theirs]);
    const records = await familyRecords(pool, actor);
    return {
      status: 200,
      body: {
        contacts: contacts.map((contact, i) => ({ ...contact, access: access.get(str(contact.id)) ?? null, familyId: str(rows[i].family_id) })),
        rules: actor.familyIds[0] ? await accessRules(pool, actor, actor.familyIds[0]) : null,
        // A parent can have children on two records. A person who was added sees one of them, so the page says which.
        ...(records.length > 1 ? { accounts: records } : {}),
        changes: await accessChanges(pool, records.filter(record => record.canLetManage).map(record => record.familyId), actor.email),
      },
    };
  }
  if (method === 'POST') {
    // With children on two records, the page names the one it means.
    let familyId = actor.familyIds.includes(str(input.body.familyId)) ? str(input.body.familyId) : actor.familyIds[0];
    const childId = str(input.body.memberId).toLowerCase();
    if (isUuid(childId)) {
      const child = (await pool.query(`select family_id from members where id = $1`, [childId])).rows[0] as Row | undefined;
      if (!child || !actor.familyIds.includes(str(child.family_id))) throw new CrmError(400, 'bad_member', 'Pick a child from this family.');
      familyId = str(child.family_id);
    }
    const scope = await payerOf(pool, actor, familyId);
    if (scope.separate && !scope.guardianId) throw new CrmError(409, 'ask_front_desk', 'Please ask the front desk to add this contact.');
    const added = await addWithAccess(pool, actor, familyId, input.body, 'family', scope.guardianId);
    return { status: 201, body: { contact: await withAccess(pool, await familyView(pool, added.row, scope), false) } };
  }
  if (parts.length === 5 && !await familyLoginsOn(pool)) throw notThere();
  const row = await findContact(pool, actor.familyIds, parts[3]);
  // An emergency contact or pickup person the family added is changed on its own page, which keeps the record of it (family-profile.ts).
  if (row.added_by === 'family' && row.kind !== 'other') throw new CrmError(409, 'use_profile', 'Change this person under Emergency contacts and pickup.');
  if (row.added_by !== 'family') throw new CrmError(403, 'studio_contact', 'The studio added this contact. Ask the front desk to change it.');
  const scope = await payerOf(pool, actor, str(row.family_id));
  if (!isTheirs(row, scope)) throw new CrmError(403, 'not_yours', 'You did not add this contact. Ask the front desk to change it.');
  if (parts.length === 5) {
    await withTx(pool as SqlPool, tx => setAccess(tx, { actor, by: 'family', contact: row, body: input.body }));
    return { status: 200, body: { contact: await withAccess(pool, await familyView(pool, row, scope), false) } };
  }
  if (method === 'DELETE') {
    await removeWithAccess(pool, actor, row, 'family');
    return { status: 200, body: { removed: str(row.id) } };
  }
  await guardContactChange(pool, { actor, by: 'family', contact: row, body: input.body });
  return { status: 200, body: { contact: await withAccess(pool, await familyView(pool, await editContact(pool, actor, row, input.body), scope), false) } };
}
