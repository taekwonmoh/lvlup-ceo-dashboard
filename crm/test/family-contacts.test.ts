/**
 * Extra family contacts and the profile details staff see. Real Postgres, invented people.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { migrate } from '../src/migrate.ts';
import type { Actor } from '../src/auth.ts';
import { deskMemberProfile } from '../src/desk-live.ts';
import { CrmError } from '../src/errors.ts';
import {
  FAMILY_CONTACT_MAX, handleFamilyContacts, handleStaffContacts, isFamilyContactPath, isStaffContactPath,
} from '../src/family-contacts.ts';
import { lookupParentByEmail } from '../src/parent-identity.ts';
import { replaceContacts } from '../src/profiles.ts';
import { bootstrapDatabase } from './bootstrap.ts';

let pool: pg.Pool;
const id: Record<string, string> = {};
const base = { memberId: null, canFinance: false, exp: 9999999999 };
const staff = (locationIds = ['waunakee']): Actor => ({ ...base, role: 'staff', email: 'staff@example.test', locationIds, familyIds: [] });
const parent = (familyId = id.fam): Actor => ({ ...base, role: 'guardian', platformRole: 'family', email: 'pat@example.test', locationIds: [], familyIds: [familyId] } as Actor);
const refuses = (code: string, status: number) => (err: unknown) => err instanceof CrmError && err.code === code && err.status === status;
const dana = { firstName: 'Dana', lastName: 'Alder', relationship: 'Dad', phone: '(555) 555-0107', email: 'Dana@Example.test', getsTexts: true, getsEmails: true };

async function asStaff(method: string, contactId: string | null, body: Record<string, unknown> = {}, actor = staff(), member = id.kid) {
  const parts = ['v1', 'desk', 'members', member, 'contacts', ...(contactId ? [contactId] : [])];
  assert.equal(isStaffContactPath(method, parts), true);
  return (await handleStaffContacts({ method, parts, actor, body, pool: pool as any })).body as any;
}
async function asParent(method: string, contactId: string | null, body: Record<string, unknown> = {}, actor = parent()) {
  const parts = ['v1', 'family', 'contacts', ...(contactId ? [contactId] : [])];
  assert.equal(isFamilyContactPath(method, parts), true);
  return (await handleFamilyContacts({ method, parts, actor, body, pool: pool as any })).body as any;
}

before(async () => {
  bootstrapDatabase('crm_family_contacts_test');
  pool = new pg.Pool({ connectionString: 'postgres://crm:crm@127.0.0.1:5432/crm_family_contacts_test' });
  await migrate(pool);
  const one = async (sql: string, params: unknown[]) => (await pool.query(sql + ' returning id', params)).rows[0].id as string;
  id.fam = await one(`insert into families (display_name) values ('Alder family')`, []);
  id.other = await one(`insert into families (display_name) values ('Birch family')`, []);
  const g = await one(`insert into guardians (email, first_name, last_name, phone, phone_2) values ('pat@example.test', 'Pat', 'Alder', '+15555550101', '+15555550102')`, []);
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [id.fam, g]);
  id.kid = await one(
    `insert into members (family_id, location_id, first_name, last_name, birth_date, rank_label, address_line1, address_city, address_region, address_postal, ata_membership_number)
     values ($1, 'waunakee', 'Ana', 'Alder', current_date - interval '10 years 1 day', 'Orange Belt', '1 Sample St', 'Waunakee', 'WI', '53597', 'A-100')`, [id.fam]);
  id.sib = await one(`insert into members (family_id, location_id, first_name, last_name) values ($1, 'waunakee', 'Abe', 'Alder')`, [id.fam]);
  id.stranger = await one(`insert into members (family_id, location_id, first_name, last_name) values ($1, 'waunakee', 'Bo', 'Birch')`, [id.other]);
});
after(async () => { await pool?.end(); });

test('staff add, edit, and remove a contact; the profile shows it with age, rank, parent, and ATA number', async () => {
  const { contact } = await asStaff('POST', null, { ...dana, memberId: id.kid });
  assert.deepEqual([contact.phone, contact.email, contact.getsTexts, contact.addedBy], ['+15555550107', 'dana@example.test', true, 'staff']);

  const body = (await deskMemberProfile(pool as any, staff(), id.kid)).body as any;
  assert.equal(body.profile.age, 10);
  assert.match(body.profile.rank, /Orange/);
  assert.equal(body.profile.address, '1 Sample St, Waunakee, WI 53597');
  assert.equal(body.profile.ataMembershipNumber, 'A-100');
  assert.deepEqual(body.family.guardians[0].phones, ['+15555550101', '+15555550102']);
  assert.deepEqual(body.family.guardians[0].gets, ['+15555550101', 'pat@example.test']);
  assert.deepEqual(body.contacts.map((c: any) => c.firstName), ['Dana']);
  // Dana is for Ana only, so Abe's profile leaves the contact out.
  assert.deepEqual(((await deskMemberProfile(pool as any, staff(), id.sib)).body as any).contacts, []);

  const edited = (await asStaff('PATCH', contact.id, { phone: '' })).contact;
  assert.deepEqual([edited.phone, edited.getsTexts, edited.email, edited.getsEmails], ['', false, 'dana@example.test', true]);
  await asStaff('DELETE', contact.id);
  assert.equal((await pool.query(`select 1 from member_contacts`)).rowCount, 0);
  const actions = (await pool.query(`select action from audit_log where entity_type = 'member_contact' order by id`)).rows.length;
  assert.equal(actions, 3);
});

test('a parent manages their own contacts and sees studio-added ones masked and read-only', async () => {
  const studio = (await asStaff('POST', null, dana)).contact;
  const mine = (await asParent('POST', null, { firstName: 'Gran', lastName: 'Alder', email: 'gran@example.test', getsEmails: true, memberId: id.sib })).contact;
  assert.deepEqual([mine.addedBy, mine.editable, mine.memberId], ['family', true, id.sib]);
  const { contacts } = await asParent('GET', null);
  const seen = contacts.find((c: any) => c.id === studio.id);
  assert.deepEqual([seen.phone, seen.email, seen.editable], ['ends in 07', 'd•••@example.test', false]);
  await assert.rejects(asParent('PATCH', studio.id, { phone: '5555550199' }), refuses('studio_contact', 403));
  await assert.rejects(asParent('DELETE', studio.id), refuses('studio_contact', 403));
  assert.equal((await asParent('PATCH', mine.id, { phone: '555-555-0110', getsTexts: true })).contact.phone, '+15555550110');
  await asParent('DELETE', mine.id);
});

test('nobody reaches another family, and a contact never becomes a login', async () => {
  const contact = (await asStaff('POST', null, dana)).contact;
  await assert.rejects(asStaff('POST', null, dana, staff(['verona'])), refuses('not_found', 404));
  await assert.rejects(asStaff('PATCH', contact.id, { firstName: 'X' }, staff(), id.stranger), refuses('not_found', 404));
  await assert.rejects(asStaff('POST', null, dana, parent()), refuses('forbidden', 403));
  await assert.rejects(asParent('DELETE', contact.id, {}, parent(id.other)), refuses('not_found', 404));
  await assert.rejects(asParent('POST', null, { ...dana, memberId: id.stranger }), refuses('bad_member', 400));
  await assert.rejects(asStaff('POST', null, { ...dana, memberId: id.stranger }), refuses('bad_member', 400));
  await assert.rejects(asParent('GET', null, {}, { ...parent(), role: 'member', memberId: id.kid }), refuses('forbidden', 403));
  await assert.rejects(asParent('GET', null, {}, staff()), refuses('forbidden', 403));
  assert.equal(await lookupParentByEmail(pool as any, 'dana@example.test'), null);
});

test('family sign-in knows a guardian by the main email and the secondary email, and by no other stored address', async () => {
  // Who may sign in as a parent of a family is not widened by a release whose switches are off.
  const family = (await pool.query(`insert into families (display_name) values ('Cedar family') returning id`)).rows[0].id as string;
  const guardian = (await pool.query(
    `insert into guardians (email, secondary_email, email_2, first_name, last_name)
     values ('main.cedar@example.test', 'also.cedar@example.test', 'second.cedar@example.test', 'Cam', 'Cedar') returning id`)).rows[0].id as string;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [family, guardian]);
  assert.deepEqual((await lookupParentByEmail(pool as any, 'Main.Cedar@example.test'))?.familyIds, [family]);
  assert.deepEqual((await lookupParentByEmail(pool as any, 'also.cedar@example.test'))?.familyIds, [family]);
  assert.equal(await lookupParentByEmail(pool as any, 'second.cedar@example.test'), null);
});

test('bad input is refused and a family can add only so many', async () => {
  for (const [body, code] of [
    [{ ...dana, phone: '12' }, 'bad_phone'], [{ ...dana, email: 'nope' }, 'bad_email'], [{ ...dana, lastName: '' }, 'bad_name'],
    [{ ...dana, phone: '', email: '' }, 'contact_required'], [{ ...dana, firstName: 'Call 555-555-0100' }, 'bad_name'], [{ ...dana, memberId: 'x' }, 'bad_member'],
  ] as const) await assert.rejects(asStaff('POST', null, body), refuses(code, 400));
  for (let i = 0; i < FAMILY_CONTACT_MAX; i += 1) await asParent('POST', null, dana);
  await assert.rejects(asParent('POST', null, dana), refuses('too_many_contacts', 409));
  await assert.rejects(asParent('DELETE', randomUUID()), refuses('not_found', 404));
});

test('replacing the older emergency list keeps contacts added from a profile', async () => {
  const before = (await pool.query(`select count(*)::int as n from member_contacts where added_by is not null`)).rows[0].n;
  await replaceContacts(pool as any, staff(), id.fam, { contacts: [{ kind: 'emergency', firstName: 'Em', lastName: 'Alder', phone: '5555550111' }] });
  await replaceContacts(pool as any, staff(), id.fam, { contacts: [] });
  const after = (await pool.query(`select count(*)::int as n, count(added_by)::int as kept from member_contacts`)).rows[0];
  assert.deepEqual([after.n, after.kept], [before, before]);
});
