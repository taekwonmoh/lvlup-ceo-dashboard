/** Parent contact, birth date, optional medical notes, and what the public answers never say. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { handleCampBook } from '../src/gn-book.ts';
import { pool } from './money-desk.ts';
import {
  STAFF, addWeek, ask, attention, buyer, care, childOnPage, clearCamps, closeCamps, family, familyCode, front, kid, openCamps, pay, roster, saveAs,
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

const onFile = async () => (await pool.query(`select medical_notes from gn_kids where joined_to is null order by created_at limit 1`)).rows[0].medical_notes as string | null;
const INHALER = 'Takes an inhaler before running.';
/** Two weeks, booked one after the other by the same parent for the same child. The second one finds the child on file, so it is not the booking that made the line. */
async function bookedAgain(second: Record<string, unknown>) {
  const first = await addWeek({ name: 'Week A' }), next = await addWeek({ name: 'Week B', from: 67 });
  assert.equal((await pay({ children: [kid([first], { care: { ...care, medicalNotes: notes } })] })).status, 200);
  const paid = await pay({ children: [kid([next], { care: { ...care, ...second } })] });
  assert.equal(paid.status, 200);
  return { first, next, paid };
}

test('a later booking with a blank medical box, or with "none", leaves the notes on file', async () => {
  for (const words of [undefined, '', 'None', 'n/a']) {
    await clearCamps();
    const { next } = await bookedAgain(words === undefined ? {} : { medicalNotes: words });
    assert.equal((await roster(next, front)).kids[0].kid.medicalNotes, notes, `after “${words}”`);
    assert.equal(await onFile(), notes);
    assert.deepEqual((await attention()).told.filter((one: any) => one.medical), [], 'and nothing is asked of anybody');
  }
});

test('a later booking with other medical notes never replaces what is on file: they wait for a call, and are then added', async () => {
  const { next } = await bookedAgain({ medicalNotes: INHALER });
  assert.equal(await onFile(), notes, 'what was on file is still all of it');
  const row = (await roster(next, front)).kids[0];
  assert.equal(row.kid.medicalNotes, notes);
  assert.equal(row.kid.told[0].medical, INHALER, 'staff see what was typed, as not confirmed');
  const [look] = (await attention()).told;
  assert.equal(look.medical, INHALER);
  // Not used: the notes on file stay as they were.
  const no = await ask(front, 'POST', `${STAFF}/told/${look.orderKidId}`, { version: look.version, use: [] });
  assert.equal(no.status, 200);
  assert.equal(await onFile(), notes);
});

test('after the call the new medical notes are added to the old ones, and the change log has neither', async () => {
  const { next } = await bookedAgain({ medicalNotes: INHALER });
  const [look] = (await attention()).told;
  assert.deepEqual([(await ask(front, 'POST', `${STAFF}/told/${look.orderKidId}`, { version: look.version, use: ['medical'] })).status], [400], 'not without the call');
  const yes = await ask(front, 'POST', `${STAFF}/told/${look.orderKidId}`, { version: look.version, use: ['medical'], asked: true });
  assert.equal(yes.status, 200);
  assert.equal(await onFile(), `${notes} ${INHALER}`);
  assert.equal((await roster(next, front)).kids[0].kid.medicalNotes, `${notes} ${INHALER}`);
  assert.deepEqual((await attention()).told, []);
  const log = JSON.stringify((await pool.query(`select action, detail from audit_log`)).rows);
  assert.match(log, /gn_told_used/);
  for (const words of [notes, INHALER, 'Inhaler', 'Dairy']) assert.equal(log.includes(words), false, `“${words}” is in the change log`);
});

test('the same words again on a later booking ask nothing and change nothing', async () => {
  await bookedAgain({ medicalNotes: notes });
  assert.equal(await onFile(), notes);
  assert.deepEqual((await attention()).told.filter((one: any) => one.medical), []);
});

test('the family that made the line corrects its own words on its page; what staff wrote stays, and an empty box takes nothing off', async () => {
  const id = await addWeek();
  const paid = await pay({ children: [kid([id], { care: { ...care, medicalNotes: notes } })] }), code = familyCode(paid);
  const { kid: one } = (await roster(id, front)).kids[0];
  // Staff add their own words. The words of the family are still in it.
  const staff = await ask(front, 'POST', `${STAFF}/kids`, { kidId: one.kidId, version: one.version, medicalNotes: `${notes} Staff: spare inhaler is in the office.` });
  assert.equal(staff.status, 200);
  const page = await childOnPage(code);
  assert.equal(page.answers.medicalNotes, notes, 'the page shows what this family typed, not what staff wrote');
  const saved = await saveAs(code, page, { medicalNotes: 'Dairy-free lunch. EpiPen in the bag.' });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.children[0].answers.medicalNotes, 'Dairy-free lunch. EpiPen in the bag.');
  assert.equal(await onFile(), 'Staff: spare inhaler is in the office. Dairy-free lunch. EpiPen in the bag.');
  // The family empties the box. Nothing leaves the child: only staff take medical notes off.
  for (const words of ['', 'none']) {
    const emptied = await saveAs(code, await childOnPage(code), { medicalNotes: words });
    assert.equal(emptied.status, 200);
    assert.equal(await onFile(), 'Staff: spare inhaler is in the office. Dairy-free lunch. EpiPen in the bag.');
  }
});

test('a staff edit of medical notes is logged without the words', async () => {
  const id = await addWeek();
  await pay({ children: [kid([id], { care: { ...care, medicalNotes: notes } })] });
  const { kid: one } = (await roster(id, front)).kids[0];
  const saved = await ask(front, 'POST', `${STAFF}/kids`, { kidId: one.kidId, version: one.version, medicalNotes: 'Seizure plan is with the director.', allergies: 'Peanuts. Shellfish.' });
  assert.equal(saved.status, 200);
  assert.equal(await onFile(), 'Seizure plan is with the director.');
  const rows = (await pool.query(`select action, detail from audit_log where action in ('gn_kid_changed', 'gn_kid_answered', 'gn_kid_added')`)).rows;
  const changed = rows.find(row => row.action === 'gn_kid_changed');
  assert.match(changed.detail.text, /medical notes/, 'that they changed is logged');
  assert.equal('medical_notes' in changed.detail.changes, false);
  assert.equal('allergies' in changed.detail.changes, true, 'the other changes are logged as before');
  for (const words of [notes, 'Seizure', 'Dairy', 'Inhaler']) assert.equal(JSON.stringify(rows).includes(words), false, `“${words}” is in the change log`);
});

test('the family page can read and change its own medical notes', async () => {
  const id = await addWeek();
  const paid = await pay({ children: [kid([id], { care: { ...care, medicalNotes: notes } })] });
  const code = familyCode(paid);
  const page = await family(code);
  assert.equal(page.body.children[0].answers.medicalNotes, notes);
  const child = page.body.children[0];
  const saved = await family(code, `/children/${child.id}`, { version: child.version, care: { ...child.answers, medicalNotes: 'Peanuts. EpiPen.' }, allergyGone: true });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.children[0].answers.medicalNotes, 'Peanuts. EpiPen.');
});

test('an online booking never makes its payer the parent on file of a child who was here before', async () => {
  const first = await addWeek({ name: 'Week A' }), next = await addWeek({ name: 'Week B', from: 67 });
  await pay({ children: [kid([first])] });
  // On file with a phone and no email, like a child the desk added.
  await pool.query(`update gn_kids set parent_email = null, birth_date = null`);
  const paid = await pay({ buyer: { name: 'Casey Other', email: 'casey@example.test', phone: buyer.phone }, children: [kid([next])] });
  assert.equal(paid.status, 200);
  const row = (await pool.query(`select parent_name, parent_email, birth_date::text as birth_date from gn_kids where joined_to is null`)).rows;
  assert.deepEqual(row, [{ parent_name: buyer.name, parent_email: null, birth_date: '2017-05-02' }], 'the birth date is filled, the contact is not');
});

test('there is no automatic fill-in: nobody gets a parent or a child from the booking address, signed in or not', async () => {
  const id = await addWeek();
  await pay({ children: [kid([id], { care: { ...care, medicalNotes: notes } })] });
  const familyId = (await pool.query(`insert into families default values returning id`)).rows[0].id;
  const guardian = (await pool.query(`insert into guardians (email, phone, first_name, last_name) values ('morgan@example.test', '6085550123', 'Morgan', 'Sample') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [familyId, guardian]);
  // The handler itself, with what the removed code took for a signed-in parent.
  const actor = { role: 'guardian' as const, email: 'morgan@example.test', locationIds: [] as string[], familyIds: [String(familyId)], memberId: null, canFinance: false, exp: 9_999_999_999 };
  for (const more of [{}, { verifySession: async () => actor }]) {
    await assert.rejects(
      handleCampBook({ method: 'GET', parts: ['v1', 'public', 'camp-booking', 'prefill'], search: new URLSearchParams(), body: {}, pool: pool as any, env: {} as any, ...more } as any),
      (err: any) => err.status === 404 && !/Sample|Riley|Jordan|Morgan|555|Dairy|Inhaler|signedIn/.test(JSON.stringify([err.message, err.details, err.more])));
  }
  // The whole Worker path, with and without a sign-in header: the same 404, and no name, phone or note.
  for (const who of ['', front]) {
    const answer = await ask(who, 'GET', '/v1/public/camp-booking/prefill');
    assert.equal(answer.status, 404, who ? 'signed in' : 'not signed in');
    assert.equal(/Sample|Riley|Jordan|555|Dairy|Inhaler|signedIn/.test(JSON.stringify(answer.body)), false);
  }
});
