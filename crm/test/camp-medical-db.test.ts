/** Parent contact, birth date, optional medical notes, and what the public answers never say. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { handleCampBook } from '../src/gn-book.ts';
import { pool } from './money-desk.ts';
import {
  addWeek, buyer, care, clearCamps, closeCamps, family, familyCode, front, kid, openCamps, pay, roster,
} from './camps-desk.ts';

before(() => openCamps('crm_camp_medical'));
after(closeCamps);
beforeEach(clearCamps);

const notes = 'Dairy-free lunch. Inhaler in the bag.';

test('checkout saves parent contact, birth date, and optional medical notes, and staff see them', async () => {
  const id = await addWeek();
  const paid = await pay({ children: [kid([id], { care: { ...care, medicalNotes: notes } })] });
  assert.equal(paid.status, 200);
  const confirmation = paid.body.confirmation;
  assert.equal(confirmation.buyerName, buyer.name);
  assert.equal(JSON.stringify(confirmation).includes(notes), false, 'the public confirmation never carries medical notes');
  const row = (await roster(id, front)).kids[0];
  assert.equal(row.kid.birthDate, '2017-05-02');
  assert.equal(row.kid.medicalNotes, notes);
  assert.equal(row.kid.parents[0].name, buyer.name);
  assert.equal(row.kid.parents[0].phone, '(608) 555-0123');
  assert.equal(row.kid.parents[0].email, buyer.email);
  const stored = (await pool.query(`select medical_notes from gn_kids where id = $1`, [row.kid.kidId])).rows[0];
  assert.equal(stored.medical_notes, notes);
});

test('an older booking without a birth date or medical notes still shows on the roster', async () => {
  const id = await addWeek();
  await pay({ children: [kid([id])] });
  await pool.query(`update gn_kids set birth_date = null, medical_notes = null, age = 8`);
  const row = (await roster(id, front)).kids[0];
  assert.equal(row.kid.birthDate, null);
  assert.equal(row.kid.age, 8);
  assert.equal(row.kid.medicalNotes, null);
  assert.equal(row.kid.first, 'Riley');
});

test('a later booking with a blank medical box leaves the notes on file', async () => {
  const first = await addWeek({ name: 'Week A' });
  await pay({ children: [kid([first], { care: { ...care, medicalNotes: notes } })] });
  const second = await addWeek({ name: 'Week B', from: 67 });
  await pay({ children: [kid([second])] });
  const row = (await roster(second, front)).kids[0];
  assert.equal(row.kid.medicalNotes, notes);
});

test('the family page can read and change its own medical notes, and a stranger cannot prefill', async () => {
  const id = await addWeek();
  const paid = await pay({ children: [kid([id], { care: { ...care, medicalNotes: notes } })] });
  const code = familyCode(paid);
  const page = await family(code);
  assert.equal(page.body.children[0].answers.medicalNotes, notes);
  const child = page.body.children[0];
  const saved = await family(code, `/children/${child.id}`, { version: child.version, care: { ...child.answers, medicalNotes: 'Peanuts. EpiPen.' }, allergyGone: true });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.children[0].answers.medicalNotes, 'Peanuts. EpiPen.');
  const unsigned = await handleCampBook({ method: 'GET', parts: ['v1', 'public', 'camp-booking', 'prefill'], search: new URLSearchParams(), body: {}, pool: pool as any, env: {} as any });
  assert.deepEqual(unsigned, { status: 200, body: { signedIn: false } });
});

test('a signed-in family gets parent contact and children to confirm, and nobody else does', async () => {
  const familyId = (await pool.query(`insert into families default values returning id`)).rows[0].id;
  await pool.query(`insert into members (family_id, location_id, first_name, last_name, status, birth_date) values ($1, 'goninjaW', 'Riley', 'Sample', 'active', '2017-05-02')`, [familyId]);
  const guardian = (await pool.query(`insert into guardians (email, phone, first_name, last_name) values ('jordan@example.test', '6085550123', 'Jordan', 'Sample') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [familyId, guardian]);
  const kidId = (await pool.query(`insert into gn_kids (location_id, first_name, last_name, birth_date, parent_email, medical_notes) values ('goninjaW', 'Riley', 'Sample', '2017-05-02', 'jordan@example.test', $1) returning id`, [notes])).rows[0].id;
  await pool.query(`update gn_kids set member_id = (select id from members where family_id = $1) where id = $2`, [familyId, kidId]);
  const actor = { role: 'guardian' as const, email: 'jordan@example.test', locationIds: [] as string[], familyIds: [String(familyId)], memberId: null, canFinance: false, exp: 9_999_999_999 };
  const answer = await handleCampBook({
    method: 'GET', parts: ['v1', 'public', 'camp-booking', 'prefill'], search: new URLSearchParams(), body: {}, pool: pool as any, env: {} as any,
    verifySession: async () => actor,
  });
  const body = answer.body as { signedIn: boolean; parent: { name: string; email: string }; children: Array<{ first: string; birthDate: string; medicalNotes: string }> };
  assert.equal(answer.status, 200);
  assert.equal(body.signedIn, true);
  assert.equal(body.parent.name, 'Jordan Sample');
  assert.equal(body.parent.email, 'jordan@example.test');
  assert.equal(body.children[0].first, 'Riley');
  assert.equal(body.children[0].birthDate, '2017-05-02');
  assert.equal(body.children[0].medicalNotes, notes);
  const staff = await handleCampBook({
    method: 'GET', parts: ['v1', 'public', 'camp-booking', 'prefill'], search: new URLSearchParams(), body: {}, pool: pool as any, env: {} as any,
    verifySession: async () => ({ ...actor, role: 'staff' as const }),
  });
  assert.deepEqual(staff.body, { signedIn: false });
});
