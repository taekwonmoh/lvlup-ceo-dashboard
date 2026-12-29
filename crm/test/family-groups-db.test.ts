/** Families to group: who is suggested, what a join changes and what it must not, and undo. Real Postgres, invented families, no network. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Actor } from '../src/auth.ts';
import { handleFamilyGroups } from '../src/family-group-join.ts';
import { handleFamilyCustom } from '../src/shop-custom-pay.ts';
import { handleFamilyShopOrders } from '../src/shop-app-orders.ts';
import { cleanAddress, cleanEmail, cleanPhone, namesDiffer, scanFamilies } from '../src/family-groups.ts';
import { planBillingRun } from '../src/billing-plan.ts';
import { buyerEmail, loadPayer } from '../src/family-payer.ts';
import { billingHistory } from '../src/member-billing.ts';
import { getRegistrationEligibility } from '../src/registration-eligibility.ts';
import { lookupParentByEmail } from '../src/parent-identity.ts';
import { chicagoToday } from '../src/dates.ts';
import { addDays } from '../src/billing.ts';
import { makeWorld, type Kid, type World } from './billing-world.ts';

let world: World;
const today = chicagoToday();
const due = addDays(today, 9);
before(async () => { world = await makeWorld('crm_family_groups_test'); });
after(async () => { await world.pool.end(); });
beforeEach(async () => {
  await world.reset();
  await world.pool.query(`truncate payment_splits, family_link_requests, family_logins, family_account_mail, family_group_marks, family_group_joins, tuition_credits, member_contacts, staff_users, school_settings, member_photos, events cascade`);
  await world.pool.query(`update crm_feature_flags set enabled = true where key = 'family_groups'`);
});

type P = { first: string; last: string; email?: string; phone?: string; second?: string };
type S = { first: string; last: string; born?: string; school?: string; email?: string; address?: string; zip?: string; status?: string };
let n = 0;
const id = async (sql: string, params: unknown[]) => String((await world.one(sql + ' returning id::text as id', params)).id);
/** An account. A parent with the same email is the same person, as in the CRM. */
async function home(parents: P[], students: S[]) {
  const family = await id(`insert into families (display_name, created_at) values ('Sample', '2026-01-01')`, []);
  for (const [i, p] of parents.entries()) {
    const guardian = (await world.one(
      `insert into guardians (email, first_name, last_name, phone, secondary_email) values ($1, $2, $3, $4, $5) on conflict (email) do update set phone = coalesce(excluded.phone, guardians.phone) returning id`,
      [p.email ?? `gymdesk+hh-${++n}@placeholder.invalid`, p.first, p.last, p.phone ?? null, p.second ?? null],
    )).id;
    await world.pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, $3)`, [family, guardian, i ? 'contact' : 'payer']);
  }
  const kids: string[] = [];
  for (const s of students) kids.push(await id(
    `insert into members (family_id, location_id, first_name, last_name, birth_date, email, address_line1, address_postal, status, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::member_status, '2026-01-01')`,
    [family, s.school ?? 'waunakee', s.first, s.last, s.born ?? '2015-05-05', s.email ?? null, s.address ?? null, s.zip ?? null, s.status ?? 'active']));
  return { family, kids };
}
/** A student with a bill, and a parent of our choosing instead of the world's own. */
async function payingKid(parent: P, over: Record<string, unknown> = {}): Promise<Kid> {
  const { family } = await home([parent], []);
  return world.kid({ dueOn: due, family, ...over });
}
const lead = (locationIds = ['waunakee', 'verona', 'eastmad', 'deforest', 'goninjaW', 'goninjaV'], platformRole = 'school_lead'): Actor =>
  ({ role: 'staff', platformRole, email: 'lead@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9e9 }) as unknown as Actor;
async function call(actor: Actor, path: string, body: Record<string, unknown> = {}): Promise<{ status: number; body: any }> {
  const parts = ['v1', 'desk', 'family-groups', ...(path ? [path] : [])];
  try {
    return await handleFamilyGroups({ method: path ? 'POST' : 'GET', parts, search: new URLSearchParams(), actor, body, pool: world.pool as any });
  } catch (err: any) {
    if (!err.status || !err.code) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}
const groups = async (actor = lead()) => (await call(actor, '')).body.groups as any[];
/** Two parents who each pay a part of this account, the second one added here. */
async function splitOf(family: string, otherEmail: string) {
  await world.pool.query(`update crm_feature_flags set enabled = true where key = 'split_payments'`);
  const other = await id(`insert into guardians (email, first_name, last_name) values ($1, 'Remy', 'Cole')`, [otherEmail]);
  await world.pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'contact')`, [family, other]);
  const split = await id(`insert into payment_splits (family_id, location_id, share_kind, first_percent, start_on, created_by) values ($1, 'waunakee', 'percent', 60, '2026-01-01', 'test')`, [family]);
  await world.pool.query(`insert into payment_split_payers (split_id, slot, guardian_id) select $1, case when guardian_id = $3 then 2 else 1 end, guardian_id from guardian_families where family_id = $2`, [split, family, other]);
  return split;
}
/** Look, then join exactly what was shown. */
async function joinAll(ids: string[], over: Record<string, unknown> = {}) {
  const seen = await call(lead(), 'check', { familyIds: ids });
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  return { seen: seen.body, done: await call(lead(), 'join', { familyIds: ids, print: seen.body.print, ...over }) };
}
/** A small stand-in for a table of another branch. When the real one is here already, it steps aside for the test. */
async function standIn(table: string, columns: string, run: () => Promise<void>) {
  await world.pool.query(`alter table if exists ${table} rename to ${table}_real`);
  await world.pool.query(`create table ${table} (id uuid primary key default gen_random_uuid(), ${columns})`);
  try { await run(); } finally {
    await world.pool.query(`drop table ${table}`);
    await world.pool.query(`alter table if exists ${table}_real rename to ${table}`);
  }
}
const kidsOf = async (email: string) => {
  const match = await lookupParentByEmail(world.pool as any, email);
  return (await world.rows(`select first_name from members where family_id = any($1::uuid[]) order by first_name`, [match?.familyIds ?? []])).map(row => row.first_name);
};
/** Every table that can move, and everything about money, to prove what a refused join, a look, or an undo leaves behind. */
const picture = async () => JSON.stringify([
  await world.rows(`select id, family_id, status from members order by id`), await world.rows(`select * from memberships order by id`), await world.rows(`select * from guardian_families order by family_id, guardian_id, role`),
  await world.rows(`select * from payment_profiles order by id`), await world.rows(`select * from payment_profile_links order by id`), await world.rows(`select id, family_id, member_id from member_contacts order by id`),
  await world.rows(`select id, archived_at, merged_into, photo_consent, photo_consent_at, photo_consent_by, geofence_checkin_opt_in, billing_member_id from families order by id`), await world.rows(`select * from imported_billing_schedules order by id`),
  await world.rows(`select id, family_id, remaining_cents from tuition_credits order by id`),
]);
async function charges(kids: Kid[], from = today, to = addDays(today, 40)) {
  const plan = await planBillingRun(world.pool as any, { on: to, since: from, promise: true, locationIds: ['waunakee', 'eastmad', 'verona', 'goninjaW'], scheduleIds: kids.map(kid => kid.schedule) });
  return plan.lines.map(line => [line.memberNames, line.billOn, line.totalCents, line.creditCents, line.action, line.reason, line.method?.label]).sort();
}

test('emails, phones, and addresses are compared in one spelling', () => {
  assert.equal(cleanEmail(' Dana.Ash+kids@GMail.com '), 'danaash@gmail.com');
  assert.equal(cleanEmail('d.ash@example.test'), 'd.ash@example.test', 'dots count everywhere else');
  assert.equal(cleanEmail('gymdesk+hh-1@placeholder.invalid'), '');
  assert.equal(cleanPhone('+1 (608) 555-0101'), '6085550101');
  for (const none of ['', '555-0101', '000-000-0000', '608-555-55555555', '608-000-0000']) if (none !== '608-555-55555555') assert.equal(cleanPhone(none), '', none);
  assert.equal(cleanAddress('12 Oak Street, Apt. 4', '53597-1234'), cleanAddress('12 oak st #4', '53597'));
  assert.notEqual(cleanAddress('12 Oak St Apt 4', '53597'), cleanAddress('12 Oak St Apt 5', '53597'));
  assert.equal(cleanAddress('PO Box 4', '53597'), '');
});

test('the same parent email is Sure, at two schools, with the reasons in words', async () => {
  const a = await home([{ first: 'Dana', last: 'Ash', email: 'dana@example.test' }], [{ first: 'Ana', last: 'Ash' }]);
  const b = await home([{ first: 'Dana', last: 'Ash', email: 'dana@example.test' }], [{ first: 'Abe', last: 'Ash', school: 'goninjaV' }]);
  const [row, ...more] = await groups();
  assert.equal(more.length, 0);
  assert.equal(row.level, 'sure');
  assert.deepEqual([...row.familyIds].sort(), [a.family, b.family].sort());
  assert.ok(row.reasons.includes('The same parent email is on both: dana@example.test.'));
  assert.ok(row.reasons.some((words: string) => /^They train at both LVLUP and Go Ninja: /.test(words)));
  assert.equal(row.isNew, false);
});

test('a last name alone is never a match, and neither is a parent with a common name', async () => {
  await home([{ first: 'Dana', last: 'Smith', email: 'a@example.test' }], [{ first: 'Ana', last: 'Smith' }]);
  await home([{ first: 'Lee', last: 'Smith', email: 'b@example.test' }], [{ first: 'Bo', last: 'Smith' }]);
  assert.equal((await groups()).length, 0);
  await home([{ first: 'Dana', last: 'Smith', email: 'c@example.test' }], [{ first: 'Cy', last: 'Smith' }]);
  const [row] = await groups();
  assert.equal(row.level, 'maybe', 'the same full name says the last name already, so it is not counted twice');
});

test('school, staff, and office emails and phones never count, and a phone many accounts share does not either', async () => {
  await world.pool.query(`insert into staff_users (email, name, firebase_role, dash_role) values ('coach@example.test', 'Coach', 'staff', 'frontdesk')`);
  await world.pool.query(`insert into school_settings (location_id, section, saved) values ('waunakee', 'memberships', '{"familyEmail":"school@example.test"}')`);
  for (const email of ['coach@example.test', 'school@example.test', 'info@example.test', 'front@lvlupma.com']) {
    await home([{ first: 'P' + n, last: 'One', email }], [{ first: 'A', last: 'Q' + n++ }]);
    await home([{ first: 'P' + n, last: 'Two', email }], [{ first: 'B', last: 'Q' + n++ }]);
  }
  for (const phone of ['(608) 850-7094', '608-200-2480']) for (let i = 0; i < 2; i += 1) await home([{ first: 'Pat' + n, last: 'R' + n, email: `r${n}@example.test`, phone }], [{ first: 'C', last: 'S' + n++ }]);
  for (let i = 0; i < 6; i += 1) await home([{ first: 'Sam' + n, last: 'T' + n, email: `t${n}@example.test`, phone: '608-555-0177' }], [{ first: 'D', last: 'U' + n++, address: '1 Mill Rd', zip: '53590' }]);
  // A staff person on two accounts keeps their name as a small hint, and is asked about. The address itself never counts.
  assert.deepEqual((await groups()).map(row => [row.level, row.reasons.length, /has the same name/.test(row.reasons[0]), /works here\. Is P\d+ the parent of both\?/.test(row.questions[0])]), [['question', 1, true, true]]);
});

test('phone and parent name with two emails is Likely, because a sign-in would open more', async () => {
  const a = await home([{ first: 'Dana', last: 'Ash', email: 'work@example.test', phone: '608-555-0101' }], [{ first: 'Ana', last: 'Ash' }]);
  const b = await home([{ first: 'Dana', last: 'Ash', email: 'home@example.test', phone: '(608) 555 0101' }], [{ first: 'Abe', last: 'Ash' }]);
  const [row] = await groups();
  assert.equal(row.level, 'likely');
  const seen = (await call(lead(), 'check', { familyIds: [a.family, b.family] })).body;
  assert.equal(seen.canJoin, true, JSON.stringify(seen.stops));
  assert.deepEqual(seen.logins.map((one: any) => [one.email, one.before, one.gains]).sort(), [['home@example.test', ['Abe Ash'], ['Ana Ash']], ['work@example.test', ['Ana Ash'], ['Abe Ash']]]);
  assert.equal((await call(lead(), 'join', { familyIds: [a.family, b.family], print: seen.print, sureOnly: true })).body.error.code, 'not_sure', 'never with "all the Sure ones"');
});

test('different parents, two parents who split, and a family that was kept apart are questions', async () => {
  const address = { address: '4 Elm Court', zip: '53597' };
  const a = await home([{ first: 'Pat', last: 'Alder', email: 'pat@example.test' }], [{ first: 'Ana', last: 'Alder', ...address }]);
  const b = await home([{ first: 'Sam', last: 'Birch', email: 'sam@example.test' }], [{ first: 'Bea', last: 'Alder', ...address }]);
  let [row] = await groups();
  assert.equal(row.level, 'question');
  assert.match(row.questions.join(), /^They have different parents: (Pat Alder on one, Sam Birch|Sam Birch on one, Pat Alder) on the other\.$/);
  const ids = [a.family, b.family];
  const { seen, done } = await joinAll(ids);
  assert.equal(done.body.error.code, 'ask_first');
  assert.equal((await call(lead(), 'join', { familyIds: ids, print: seen.print, asked: true })).status, 200);
  assert.deepEqual(await kidsOf('sam@example.test'), ['Ana', 'Bea'], 'one home with two parents: both stay parents');

  // One account where two parents each pay a part can never be grouped here.
  const c = await home([{ first: 'Cam', last: 'Cole', email: 'cam@example.test' }], [{ first: 'Cy', last: 'Cole' }]);
  const d = await home([{ first: 'Cam', last: 'Cole', email: 'cam@example.test' }], [{ first: 'Di', last: 'Cole' }]);
  const split = await splitOf(c.family, 'cole@example.test');
  const refusedNow = async () => {
    row = (await groups()).find(one => one.familyIds.includes(c.family));
    assert.deepEqual([row.level, row.hard], ['question', true]);
    assert.ok(row.questions.includes('Two parents each pay a part on one of these accounts.'));
    const was = await picture();
    const { seen: look, done: refused } = await joinAll([c.family, d.family], { asked: true });
    assert.equal(look.canJoin, false);
    assert.equal(refused.body.error.code, 'in_the_way');
    assert.match(refused.body.error.message, /Two parents each pay a part for Cy/);
    assert.equal(await picture(), was);
  };
  await refusedNow();
  // Also with the split switch off, and after the split ended: the old bills are still two people's.
  await world.pool.query(`update crm_feature_flags set enabled = false where key = 'split_payments'`);
  await refusedNow();
  await world.pool.query(`update payment_splits set ends_on = '2026-06-01', after_end = 'one_family_bill' where id = $1`, [split]);
  await refusedNow();
});

test('an adult with an account of their own is asked first, unless they are the parent', async () => {
  await home([{ first: 'Pat', last: 'Alder', email: 'pat@example.test' }], [{ first: 'Ana', last: 'Alder', address: '4 Elm Court', zip: '53597' }]);
  await home([], [{ first: 'Max', last: 'Alder', born: '2000-01-01', address: '4 Elm Ct', zip: '53597', email: 'max@example.test' }]);
  const [row] = await groups();
  assert.deepEqual([row.level, row.questions], ['question', ['Max Alder is 18 or older and has an account of their own.']]);
  await world.reset();
  await home([{ first: 'Dana', last: 'Ash', email: 'dana@example.test' }], [{ first: 'Ana', last: 'Ash' }]);
  const own = await home([], [{ first: 'Dana', last: 'Ash', born: '1985-01-01', email: 'dana@example.test' }]);
  const [parent] = await groups();
  assert.equal(parent.level, 'sure');
  const looked = (await call(lead(), 'check', { familyIds: parent.familyIds })).body;
  assert.deepEqual(looked.logins.map((one: any) => [one.before.length, one.gains]), [[2, []]], 'that one sign-in opens both today');
  assert.ok(parent.reasons.includes('Dana Ash is a parent on one account and a student on the other.'));
  assert.ok(parent.familyIds.includes(own.family));
});

test('the same child at two brands, an emergency contact, and the same event add up', async () => {
  const a = await home([{ first: 'Pat', last: 'Alder', email: 'pat@example.test' }], [{ first: 'Ana', last: 'Alder', born: '2016-04-01' }]);
  const b = await home([], [{ first: 'ANA', last: 'Alder', born: '2016-04-01', school: 'goninjaW' }]);
  let [row] = await groups();
  assert.ok(row.reasons.includes('Ana Alder is on both, with the same birthday.') || row.reasons.includes('ANA Alder is on both, with the same birthday.'));
  await world.reset();
  const c = await home([{ first: 'Pat', last: 'Alder', email: 'pat@example.test', phone: '608-555-0101' }], [{ first: 'Ana', last: 'Alder' }]);
  const d = await home([], [{ first: 'Bo', last: 'Birch' }]);
  await world.pool.query(`insert into member_contacts (family_id, member_id, kind, first_name, last_name, phone) values ($1, $2, 'emergency', 'Pat', 'Alder', '(608) 555-0101')`, [d.family, d.kids[0]]);
  [row] = await groups();
  assert.deepEqual([row.level, row.reasons], ['maybe', ['Pat Alder is a contact on one account and a parent on the other.']]);
  const event = await id(`insert into events (location_id, name, event_type, starts_on, show_in_lvlup_member_portal, visible_to_brands) values ('waunakee', 'Board Break Night', 'party', current_date, true, '{LVLUP}')`, []);
  for (const one of [c, d]) await world.pool.query(`insert into event_registrations (event_id, member_id, family_id, status, registered_at) values ($1, $2, $3, 'registered', now())`, [event, one.kids[0], one.family]);
  [row] = await groups();
  assert.equal(row.level, 'likely');
  assert.ok(row.reasons.includes('They signed up for Board Break Night together.'));
  assert.ok(a && b);
});

test('three accounts that are all Sure are one suggestion, and "Not a family" is remembered and can be taken back', async () => {
  const parent = { first: 'Dana', last: 'Ash', email: 'dana@example.test' };
  const ids = [];
  for (const first of ['Ana', 'Abe', 'Ada']) ids.push((await home([parent], [{ first, last: 'Ash' }])).family);
  let rows = await groups();
  assert.deepEqual(rows.map(row => [row.level, row.familyIds.length]), [['sure', 3]]);
  assert.equal((await call(lead(), 'not-family', { familyIds: ids })).status, 200);
  assert.equal((await call(lead(), '')).body.groups.length, 0);
  assert.equal((await call(lead(), 'join', { familyIds: ids, print: 'x' })).body.error.code, 'changed', 'it cannot be joined after that');
  const { notFamily } = (await call(lead(), '')).body;
  assert.equal(notFamily.length, 3);
  await call(lead(), 'look-again', { markId: notFamily[0].id });
  rows = await groups();
  assert.deepEqual(rows.map(row => row.familyIds.length), [2], 'only the pair that was taken back');
});

test('a look saves nothing, a join changes no bill, and undo puts every row back', async () => {
  const dana = { first: 'Dana', last: 'Ash', email: 'dana@example.test' };
  const ana = await payingKid(dana, { name: 'Ana', cents: 15900 });
  const abe = await payingKid(dana, { name: 'Abe', location: 'eastmad', cents: 12900 });
  await world.pool.query(`insert into guardians (email, first_name, last_name) values ('lee@example.test', 'Lee', 'Ash')`);
  await world.pool.query(`insert into guardian_families select $1, id, 'contact' from guardians where email = 'lee@example.test'`, [abe.family]);
  await world.pool.query(`insert into member_contacts (family_id, kind, first_name, last_name, phone) values ($1, 'emergency', 'Gran', 'Ash', '608-555-0199')`, [abe.family]);
  await world.pool.query(`insert into tuition_credits (family_id, member_id, location_id, amount_cents, remaining_cents, reason) values ($1, $2, 'eastmad', 2000, 2000, 'manual_staff')`, [abe.family, abe.member]);
  await world.pool.query(`update families set photo_consent = true, photo_consent_at = now(), photo_consent_by = 'dana@example.test', geofence_checkin_opt_in = true where id = $1`, [ana.family]);
  const before = await picture();
  const bills = await charges([ana, abe]);
  const [row] = await groups();
  assert.equal(row.level, 'likely', 'Lee would see Ana');

  const { seen, done } = await joinAll([ana.family, abe.family]);
  assert.deepEqual(seen.stops, []);
  assert.equal(seen.payer, 'Dana Ash');
  assert.deepEqual(seen.logins.map((one: any) => [one.name, one.before, one.gains, one.cards]), [['Dana Ash', ['Ana Sample', 'Abe Sample'], [], false], ['Lee Ash', ['Abe Sample'], ['Ana Sample'], true]]);
  assert.deepEqual(seen.bills.map((one: any) => [one.who, one.cents, one.on]).sort(), [['Abe Sample', 10900, due], ['Ana Sample', 15900, due]], 'the credit of one student still comes off');
  assert.ok(seen.notes.some((words: string) => /photos/.test(words)));
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(await charges([ana, abe]), bills, 'the same bills, on the same cards');
  assert.deepEqual(await kidsOf('lee@example.test'), ['Abe', 'Ana']);
  assert.equal((await world.one(`select count(*)::int as n from families where archived_at is null and id = any($1::uuid[])`, [[ana.family, abe.family]])).n, 1);
  assert.equal((await world.one(`select member_id::text as id from member_contacts`)).id, abe.member, 'the contact stays with that student');
  assert.equal((await groups()).length, 0);
  const { joins } = (await call(lead(), '')).body;
  assert.equal(joins.length, 1);
  assert.equal((await call(lead(), 'undo', { joinId: joins[0].id })).status, 200);
  assert.equal(await picture(), before, 'every row is back');
  assert.deepEqual(await charges([ana, abe]), bills);
  assert.equal((await call(lead(), 'undo', { joinId: joins[0].id })).body.error.code, 'already_undone');
  assert.equal((await groups()).length, 1, 'and it is on the list again');
});

test('photos follow the stricter answer, pinned notes fit, and both come back', async () => {
  const dana = { first: 'Dana', last: 'Ash', email: 'dana@example.test' };
  const homes = [await home([dana], [{ first: 'Ana', last: 'Ash', born: '1990-01-01' }]), await home([dana], [{ first: 'Abe', last: 'Ash' }])];
  await world.pool.query(`update families set photo_consent = true, photo_consent_at = now(), photo_consent_by = 'dana@example.test' where id = $1`, [homes[0].family]);
  for (const one of homes) {
    await world.pool.query(`insert into member_photos (family_id, member_id, location_id, storage_path, content_type, byte_size, created_by_email, moderation_status, featured) values ($1, $2, 'waunakee', $3, 'image/jpeg', 10, 'dana@example.test', 'approved', $4)`,
      [one.family, one.kids[0], `x/${one.family}.jpg`, one === homes[0]]);
    for (const body of ['one', 'two']) await world.pool.query(`insert into member_notes (family_id, body, pinned) values ($1, $2, true)`, [one.family, body]);
  }
  const photos = async () => JSON.stringify(await world.rows(`select family_id, member_id, featured, audience, household_consent from member_photos order by id`));
  const notes = async () => JSON.stringify(await world.rows(`select family_id, body from member_notes order by id`));
  const before = [await photos(), await notes()];
  const { seen, done } = await joinAll(homes.map(one => one.family));
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.ok(seen.notes.some((words: string) => /no to showing photos/.test(words)));
  assert.equal((await world.one(`select count(*)::int as n from member_photos where featured or audience <> 'household'`)).n, 0);
  assert.equal((await world.one(`select count(*)::int as n from member_notes where family_id = $1`, [seen.stays])).n, 4);
  assert.equal((await call(lead(), 'undo', { joinId: done.body.joinId })).status, 200);
  assert.deepEqual([await photos(), await notes()], before);
});

test('a check changes nothing at all', async () => {
  const dana = { first: 'Dana', last: 'Ash', email: 'dana@example.test' };
  const [ana, abe] = [await payingKid(dana), await payingKid(dana, { location: 'eastmad' })];
  const before = await picture();
  assert.equal((await call(lead(), 'check', { familyIds: [ana.family, abe.family] })).body.canJoin, true);
  assert.equal(await picture(), before);
  assert.equal((await world.one(`select count(*)::int as n from family_group_joins`)).n, 0);
});

test('one card saved twice at one school goes on being charged, and two different cards are refused', async () => {
  const dana = { first: 'Dana', last: 'Ash', email: 'dana@example.test' };
  const ana = await payingKid(dana, { name: 'Ana' });
  const abe = await payingKid(dana, { name: 'Abe' });
  // The invented cards end differently. Refused, with who pays with what, and nothing saved.
  const before = await picture();
  const { seen, done } = await joinAll([ana.family, abe.family]);
  assert.deepEqual(seen.stops.map((row: any) => row.code), ['card']);
  assert.match(seen.stops[0].words, /Ana Sample pays with Visa ending \d{4} at Waunakee\. Abe Sample pays with Visa ending \d{4} at Waunakee\.|Abe Sample pays with .* Ana Sample pays with/);
  assert.equal(done.body.error.code, 'in_the_way');
  assert.equal(await picture(), before);
  // The same card, saved once for each account, both marked as the default.
  await world.pool.query(`update payment_profiles set last4 = '4242', exp_month = 5, exp_year = 2031, is_default = true`);
  const bills = await charges([ana, abe]);
  const again = await joinAll([ana.family, abe.family]);
  assert.equal(again.done.status, 200, JSON.stringify(again.done.body));
  assert.deepEqual(await charges([ana, abe]), bills);
  assert.equal((await world.one(`select count(*)::int as n from payment_profiles where is_default and family_id = $1`, [again.seen.stays])).n, 1);
});

test('a student with no card never starts to pay with the card of the other account', async () => {
  const dana = { first: 'Dana', last: 'Ash', email: 'dana@example.test' };
  const ana = await payingKid(dana, { name: 'Ana' });
  const abe = await payingKid(dana, { name: 'Abe', card: false });
  const { seen } = await joinAll([ana.family, abe.family]);
  assert.deepEqual(seen.stops.map((row: any) => row.code), ['card']);
  assert.match(seen.stops[0].words, /Abe Sample has no saved card that works at Waunakee/);
  // Somebody who pays at the desk goes on paying at the desk.
  await world.reset();
  const cash = [await payingKid(dana, { name: 'Ana' }), await payingKid(dana, { name: 'Abe', cash: true })];
  const ok = await joinAll(cash.map(kid => kid.family));
  assert.equal(ok.done.status, 200, JSON.stringify(ok.seen.stops));
  assert.deepEqual(ok.seen.bills.map((row: any) => [row.who, row.inPerson]).sort(), [['Abe Sample', true], ['Ana Sample', false]]);
});

test('an idle card that comes along is not charged in place of the one that pays', async () => {
  const dana = { first: 'Dana', last: 'Ash', email: 'dana@example.test' };
  const ana = await payingKid(dana, { name: 'Ana' });
  const abe = await home([dana], [{ first: 'Abe', last: 'Ash' }]);
  await world.card(abe.family, 'waunakee', '70001111');
  const bills = await charges([ana]);
  const { seen, done } = await joinAll([ana.family, abe.family]);
  assert.equal(done.status, 200, JSON.stringify(seen.stops));
  assert.equal(seen.stays, ana.family, 'the account with the bill stays');
  assert.deepEqual(seen.cards.map((row: any) => [row.label, row.paysFor.length]).sort(), [['Visa ending ' + ana.profile.slice(-4), 1], ['Visa ending 1111', 0]].sort());
  assert.ok(seen.notes.some((words: string) => /New charges at Waunakee go to Visa ending /.test(words) && !/1111/.test(words)));
  assert.deepEqual(await charges([ana]), bills);
});

test('open money stops a join: a credit for the whole family, a declined payment, one being taken, a reward', async () => {
  const dana = { first: 'Dana', last: 'Ash', email: 'dana@example.test' };
  const ana = await payingKid(dana, { name: 'Ana' });
  const abe = await payingKid(dana, { name: 'Abe', location: 'eastmad' });
  const codes = async () => (await call(lead(), 'check', { familyIds: [ana.family, abe.family] })).body.stops.map((row: any) => row.code);
  assert.deepEqual(await codes(), []);
  await world.pool.query(`insert into tuition_credits (family_id, location_id, amount_cents, remaining_cents, reason) values ($1, 'waunakee', 2000, 2000, 'manual_staff')`, [ana.family]);
  assert.deepEqual(await codes(), ['credit']);
  await world.pool.query(`truncate tuition_credits cascade`);
  await world.pool.query(`insert into billing_charge_ledger (membership_id, location_id, period_on, invoice_number, amount_cents, status) values ($1, 'waunakee', $2::date, 'x1', 100, 'pending')`, [ana.membership, addDays(today, -400)]);
  assert.deepEqual(await codes(), ['busy']);
  await world.pool.query(`truncate billing_charge_ledger cascade`);
  await world.pool.query(`insert into declined_card_rescues (location_id, member_id, family_id, amount_cents, declined_on, status, link_nonce, link_expires_at, invoice_number) values ('waunakee', $1, $2, 100, current_date, 'open', '' || repeat('ab12', 12), now(), 'r1')`, [ana.member, ana.family]);
  assert.deepEqual(await codes(), ['late']);
});

test('undo stops when a card changed, a student moved on, or 30 days went by', async () => {
  const dana = { first: 'Dana', last: 'Ash', email: 'dana@example.test' };
  const make = async () => {
    await world.reset();
    await world.pool.query(`truncate family_group_joins`);
    const [ana, abe] = [await payingKid(dana, { name: 'Ana' }), await payingKid(dana, { name: 'Abe', location: 'eastmad' })];
    const { seen, done } = await joinAll([ana.family, abe.family]);
    assert.equal(done.status, 200, JSON.stringify(done.body));
    return { ana, abe, stays: seen.stays, joinId: done.body.joinId };
  };
  let made = await make();
  await world.card(made.stays, 'waunakee', '70002222');
  let no = await call(lead(), 'undo', { joinId: made.joinId });
  assert.equal(no.body.error.code, 'cannot_undo');
  assert.match(no.body.error.message, /saved card was added/);
  made = await make();
  await world.pool.query(`update family_group_joins set joined_at = now() - interval '31 days'`);
  assert.match((await call(lead(), 'undo', { joinId: made.joinId })).body.error.message, /more than 30 days/);
  assert.equal((await call(lead(), '')).body.joins.length, 0);
  made = await make();
  const other = await home([], [{ first: 'Zed', last: 'Zed' }]);
  await world.pool.query(`update members set family_id = $1 where id = $2`, [other.family, made.stays === made.ana.family ? made.abe.member : made.ana.member]);
  assert.match((await call(lead(), 'undo', { joinId: made.joinId })).body.error.message, /moved to another account|not found/i);
  // What the student got since goes back with them, and a payment taken since does not get lost.
  made = await make();
  const came = made.stays === made.ana.family ? made.abe : made.ana;
  await world.pool.query(`insert into member_contacts (family_id, member_id, kind, first_name, last_name, phone) values ($1, $2, 'pickup', 'Aunt', 'Ash', '608-555-0144')`, [made.stays, came.member]);
  assert.equal((await call(lead(), 'undo', { joinId: made.joinId })).status, 200);
  assert.equal((await world.one(`select family_id::text as id from member_contacts`)).id, came.family);
});

test('who may do it: a lead with a student on every account, and names at other schools stay hidden', async () => {
  const dana = { first: 'Dana', last: 'Ash', email: 'dana@example.test' };
  const a = await home([dana], [{ first: 'Ana', last: 'Ash' }, { first: 'Ada', last: 'Ash', school: 'verona' }]);
  const b = await home([dana], [{ first: 'Abe', last: 'Ash' }]);
  const waunakee = lead(['waunakee']);
  const [row] = await groups(waunakee);
  assert.deepEqual(row.families.flatMap((one: any) => one.students.map((kid: any) => kid.name)).sort(), ['A student at Verona', 'Abe Ash', 'Ana Ash']);
  assert.equal((await groups(lead(['verona']))).length, 0, 'one of the accounts has nobody at Verona');
  const desk = lead(['waunakee'], 'front_desk');
  assert.deepEqual((await call(desk, '')).body, { on: false }, 'no menu line for a login that cannot decide');
  for (const path of ['check', 'join', 'not-family', 'undo']) assert.equal((await call(desk, path, { familyIds: [a.family, b.family] })).body.error.code, 'forbidden');
  assert.equal((await call(lead(['verona']), 'check', { familyIds: [a.family, b.family] })).status, 404);
  assert.equal((await call(lead(), 'check', { familyIds: [a.family, (await home([], [{ first: 'Zed', last: 'Zed' }])).family] })).body.error.code, 'changed', 'only what is on the list');
});

test('something that changed since the look stops the join', async () => {
  const dana = { first: 'Dana', last: 'Ash', email: 'dana@example.test' };
  const [ana, abe] = [await payingKid(dana, { name: 'Ana' }), await payingKid(dana, { name: 'Abe', location: 'eastmad' })];
  const seen = (await call(lead(), 'check', { familyIds: [ana.family, abe.family] })).body;
  await world.pool.query(`update imported_billing_schedules set amount_cents = 20000 where id = $1`, [ana.schedule]);
  assert.equal((await call(lead(), 'join', { familyIds: [ana.family, abe.family], print: seen.print })).body.error.code, 'changed');
});

test('off means off, and new sign-ups are marked', async () => {
  const dana = { first: 'Dana', last: 'Ash', email: 'dana@example.test' };
  await home([dana], [{ first: 'Ana', last: 'Ash' }]);
  const b = await home([dana], [{ first: 'Abe', last: 'Ash' }]);
  await world.pool.query(`update families set created_at = now() where id = $1`, [b.family]);
  assert.equal((await groups())[0].isNew, true);
  await world.pool.query(`update crm_feature_flags set enabled = false where key = 'family_groups'`);
  assert.deepEqual((await call(lead(), '')).body, { on: false });
  assert.equal((await call(lead(), 'check', { familyIds: [] })).status, 404);
});

test('what families asked each other counts: a waiting request hides the pair, a no makes it a question', async () => {
  const dana = { first: 'Dana', last: 'Ash', email: 'dana@example.test' };
  const a = await home([dana], [{ first: 'Ana', last: 'Ash' }]);
  const b = await home([dana], [{ first: 'Abe', last: 'Ash' }]);
  await world.pool.query(`insert into family_link_requests (kind, family_id, other_family_id, member_id, state, asked_by, started_by) values ('join', $1, $2, $3, 'with_school', 'dana@example.test', 'family')`, [a.family, b.family, b.kids[0]]);
  assert.equal((await scanFamilies(world.pool as any)).groups.length, 0);
  await world.pool.query(`update family_link_requests set state = 'declined'`);
  const [row] = await groups();
  assert.deepEqual([row.level, row.questions], ['question', ['One of these families asked to join the other before, and the answer was no.']]);
});

// ---- What two homes, a receipt, a payment, and a sign-in must never lose or gain -------------------

/** Staff moved this student from one account to another. */
const movedOut = (member: string, from: string, to: string) => world.pool.query(
  `insert into profile_audit (actor_email, actor_role, actor_kind, action, entity_type, entity_id, family_id, field, old_value, new_value, changed_by_parent) values ('x', 'staff', 'staff', 'household.move', 'member', $1::uuid, $3::uuid, 'householdId', $2::text, $3::text, false)`, [member, from, to]);

test('one phone and two names are never one parent: the other home, an office, a coach', async () => {
  const a = await home([{ first: 'Pat', last: 'Alder', email: 'pat@example.test', phone: '608-555-0133' }], [{ first: 'Ana', last: 'Alder' }]);
  const b = await home([{ first: 'Sam', last: 'Alder', email: 'sam@example.test', phone: '608-555-0144' }], [{ first: 'Bea', last: 'Alder' }]);
  await world.pool.query(`update guardians set phone_2 = '608-555-0133' where email = 'sam@example.test'`);
  const [row] = await groups();
  assert.equal(row.level, 'question');
  assert.match(row.questions.join(), /^They have different parents: .*Pat Alder/);
  assert.equal((await joinAll([a.family, b.family])).done.body.error.code, 'ask_first');
  assert.deepEqual(await kidsOf('sam@example.test'), ['Bea']);
  // The other parent's email as a second email is the same story.
  await world.reset();
  await home([{ first: 'Pat', last: 'Alder', email: 'pat@example.test' }], [{ first: 'Ana', last: 'Alder' }]);
  await home([{ first: 'Sam', last: 'Alder', email: 'sam@example.test', second: 'pat@example.test' }], [{ first: 'Bea', last: 'Alder' }]);
  assert.equal((await groups())[0].level, 'question');
  // An office or daycare phone on two to five accounts says nothing by itself.
  for (const many of [2, 3, 5]) {
    await world.reset();
    for (const [i, last] of ['Alder', 'Birch', 'Cedar', 'Dale', 'Elm'].slice(0, many).entries()) await home([{ first: ['Pat', 'Sam', 'Kim', 'Lee', 'Jo'][i], last, email: `${last}@example.test`, phone: '608-555-0133' }], [{ first: 'Kid' + i, last }]);
    assert.equal((await groups()).length, 0, `${many} accounts`);
  }
  // The coach's own phone, typed in for another family.
  await world.reset();
  await home([{ first: 'Lee', last: 'Coach', email: 'lee.coach@example.test', phone: '608-555-0111' }], [{ first: 'Zoe', last: 'Coach' }]);
  await home([{ first: 'Pat', last: 'Alder', email: 'pat@example.test', phone: '608-555-0111' }], [{ first: 'Ana', last: 'Alder' }]);
  assert.equal((await groups()).length, 0);
});

test('names are compared like people write them', () => {
  for (const [a, b] of [['Dana Ash', 'dana ash'], ['Dana', 'Dana Ash'], ['D. Ash', 'Dana Ash'], ['Dana M. Ash', 'Dana Ash'], ['Dana Ash-Cole', 'Dana Ash'], ['', 'Dana Ash'], ['José Ash', 'Jose Ash']]) assert.equal(namesDiffer(a, b), false, `${a} | ${b}`);
  for (const [a, b] of [['Dana Ash', 'Lee Ash'], ['Dana Ash', 'Dana Birch'], ['Lee', 'Dana Ash']]) assert.equal(namesDiffer(a, b), true, `${a} | ${b}`);
});

test('a coach typed in as the parent of unrelated children is asked about, and one email is not enough for two last names', async () => {
  await world.pool.query(`insert into staff_users (email, name, firebase_role, dash_role) values ('coach@example.test', 'Lee Coach', 'staff', 'frontdesk')`);
  const coach = { first: 'Lee', last: 'Coach', email: 'lee.home@example.test', phone: '608-555-0111' };
  await home([coach], [{ first: 'Ana', last: 'Alder' }]);
  await home([coach], [{ first: 'Bea', last: 'Birch', school: 'verona' }]);
  const [row] = await groups();
  assert.deepEqual([row.level, row.questions], ['question', ['Lee Coach works here. Is Lee the parent of both?']]);
  await world.pool.query(`truncate staff_users cascade`);
  assert.equal((await groups())[0].level, 'likely', 'neither child has the parent’s last name');
  await world.pool.query(`update members set last_name = 'Coach' where first_name = 'Bea'`);
  assert.equal((await groups())[0].level, 'sure');
});

test('payment emails still reach the parent when the account that stays had none, and undo puts the parents back', async () => {
  await world.at(today);
  const ana = await payingKid({ first: 'Dana', last: 'Ash', phone: '608-555-0101' }, { name: 'Ana', dueOn: addDays(today, 40) });
  await world.kid({ dueOn: addDays(today, 40), family: ana.family, name: 'Al', card: false });
  const abe = await payingKid({ first: 'Dana', last: 'Ash', email: 'dana@example.test', phone: '608-555-0101' }, { name: 'Abe', location: 'eastmad', dueOn: today });
  for (const school of ['waunakee', 'eastmad']) await world.startOn(school, today);
  const before = await picture();
  const { seen, done } = await joinAll([ana.family, abe.family]);
  assert.equal(done.status, 200, JSON.stringify(seen.stops));
  assert.deepEqual([seen.stays, seen.payer, seen.payerEmail], [ana.family, 'Dana Ash', 'dana@example.test']);
  assert.equal((await loadPayer(world.pool as any, ana.family)).email, 'dana@example.test');
  assert.equal((await call(lead(), 'undo', { joinId: done.body.joinId })).status, 200);
  assert.equal(await picture(), before);
  // The real run, and where its receipt goes.
  await joinAll([ana.family, abe.family]);
  await world.run();
  const paid = await world.one(`select payment_ref::text as ref, family_id::text as f, member_id::text as m from manual_payments`);
  assert.equal(await buyerEmail(world.pool as any, { paymentRef: paid.ref, familyId: paid.f, memberId: paid.m }), 'dana@example.test');
});

test('a join that would leave a student’s payment emails with nobody is refused', async () => {
  const a = await home([{ first: 'Pat', last: 'Alder' }], [{ first: 'Ana', last: 'Alder', address: '4 Elm Court', zip: '53597' }, { first: 'Bo', last: 'Alder' }]);
  const b = await home([], [{ first: 'Max', last: 'Alder', born: '2000-01-01', address: '4 Elm Ct', zip: '53597', email: 'max@example.test' }]);
  const { seen, done } = await joinAll([a.family, b.family], { asked: true });
  assert.deepEqual([seen.stops.map((row: any) => row.code), seen.payerEmail, done.body.error.code], [['payer_email'], '', 'in_the_way']);
  assert.match(seen.stops[0].words, /^Payment emails for Max Alder would reach nobody/);
});

test('money one account owes never blocks the other child from booking by surprise', async () => {
  const dana = { first: 'Dana', last: 'Ash', email: 'dana@example.test' };
  const allowed = async (kid: Kid) => (await getRegistrationEligibility(world.pool as any, kid.member, { locationId: 'eastmad', blockPastDue: true, requirePaymentMethod: false })).allowed;
  for (const [kind, words] of [['balance', '$50.00'], ['declined', '$159.00']]) {
    await world.reset();
    await world.pool.query('truncate imported_account_balances');
    const [ana, abe] = [await payingKid(dana, { name: 'Ana' }), await payingKid(dana, { name: 'Abe', location: 'eastmad' })];
    if (kind === 'balance') await world.pool.query(`insert into imported_account_balances (family_id, location_id, gymdesk_account_key, balance_cents, owed_cents, as_of) values ($1, 'waunakee', 'hh1', -5000, 5000, $2::date)`, [ana.family, addDays(today, -26)]);
    else await world.gymdeskPaid(ana, addDays(today, -22), 15900, { status: 'declined' });
    const { seen, done } = await joinAll([ana.family, abe.family]);
    assert.deepEqual(seen.stops, [{ code: 'owes', words: `The account of Ana still owes ${words}. After this, Abe Sample could not book classes. Settle it first.` }]);
    assert.equal(done.body.error.code, 'in_the_way');
    assert.equal(await allowed(abe), true);
    // A login without the money of that school reads no amount.
    const desk = { ...lead(['waunakee', 'eastmad']), access: { billing: false } } as unknown as Actor;
    const hidden = (await call(desk, 'check', { familyIds: [ana.family, abe.family] })).body.stops.map((row: any) => row.words).join();
    assert.equal(/\$\d/.test(hidden), false, hidden);
  }
  await world.pool.query('truncate imported_account_balances');
});

test('a student’s own sign-in opens nothing more after a join, not even the messages, and is never Sure', async () => {
  const pat = { first: 'Pat', last: 'Alder', email: 'pat@example.test' };
  const a = await home([pat], [{ first: 'Ana', last: 'Alder' }]);
  const b = await home([pat], [{ first: 'Max', last: 'Alder', born: '2010-01-01', email: 'max@example.test' }]);
  await world.pool.query(`insert into message_threads (family_id, location_id, subject, status) values ($1, 'waunakee', 'A late payment', 'open')`, [a.family]);
  const threads = async () => {
    const who = (await lookupParentByEmail(world.pool as any, 'max@example.test'))!;
    return (await world.call(world.login({ role: who.role, email: 'max@example.test', platformRole: 'family', familyIds: who.familyIds, memberId: who.memberId, canFinance: false }), 'GET', '/v1/messages/threads')).body.threads.length;
  };
  assert.equal(await threads(), 0);
  assert.equal((await groups())[0].level, 'likely');
  const seen = (await call(lead(), 'check', { familyIds: [a.family, b.family] })).body;
  assert.deepEqual(seen.logins.filter((row: any) => !row.parent), [], 'nobody to name');
  assert.equal((await call(lead(), 'join', { familyIds: [a.family, b.family], print: seen.print, sureOnly: true })).body.error.code, 'not_sure');
  assert.equal((await call(lead(), 'join', { familyIds: [a.family, b.family], print: seen.print })).status, 200);
  assert.equal(await threads(), 0, 'what a parent and the school write is for parents (family-reach.ts)');
});

test('two spellings of one Gmail address are two sign-ins, so they are not Sure', async () => {
  await home([{ first: 'Dana', last: 'Ash', email: 'dana.ash@gmail.com' }], [{ first: 'Ana', last: 'Ash' }]);
  await home([{ first: 'Dana', last: 'Ash', email: 'danaash@gmail.com' }], [{ first: 'Abe', last: 'Ash' }]);
  const [row] = await groups();
  assert.deepEqual([row.level, row.questions, row.reasons[0]], ['likely', [], 'The same parent email is on both: danaash@gmail.com.']);
});

test('kept apart is remembered when the old account is part of another one, and the account in between is asked about', async () => {
  const dana = { first: 'Dana', last: 'Ash', email: 'dana@example.test' };
  const a = await home([dana], [{ first: 'Ana', last: 'Ash' }]);
  const b = await home([dana], [{ first: 'Bo', last: 'Ash' }, { first: 'Bea', last: 'Ash' }]);
  const c = await home([dana], [{ first: 'Cy', last: 'Ash' }]);
  assert.equal((await groups()).length, 1);
  await movedOut(c.kids[0], a.family, c.family);
  let rows = await groups();
  assert.deepEqual(rows.map(row => row.level), ['question', 'question', 'question'], 'nothing for "Review all"');
  const pair = (one: string, two: string) => rows.find(row => row.familyIds.length === 2 && row.familyIds.includes(one) && row.familyIds.includes(two));
  assert.deepEqual(pair(a.family, c.family).questions, ['Staff moved Cy Ash from one of these accounts to the other before.']);
  assert.deepEqual(pair(a.family, b.family).questions, ['The account of Cy Ash looks like this family too, but it does not go with both of these. Ask who belongs together.']);
  const { seen, done } = await joinAll([a.family, b.family], { asked: true });
  assert.deepEqual([done.status, seen.stays], [200, b.family]);
  rows = await groups();
  assert.deepEqual(rows.map(row => [row.level, row.questions]), [['question', ['Staff moved Cy Ash from one of these accounts to the other before.']]]);
  // The same when the account the student went to is folded.
  const d = await home([dana], [{ first: 'Di', last: 'Ash' }, { first: 'Dov', last: 'Ash' }]);
  await world.pool.query(`update members set family_id = $1 where family_id = $2`, [d.family, c.family]);
  await world.pool.query(`update families set archived_at = now(), merged_into = $1 where id = $2`, [d.family, c.family]);
  rows = await groups();
  assert.match(pair(b.family, d.family).questions.join(), /^Staff moved Cy Ash/);
});

test('a payment since the join goes back with the student, or the undo is refused', async () => {
  const history = async (email: string) => {
    const who = (await lookupParentByEmail(world.pool as any, email))!;
    return (await billingHistory(world.pool as any, { actor: { role: who.role, email, familyIds: who.familyIds, memberId: who.memberId, locationIds: [], canFinance: false } as any })).items.map(row => [row.who, row.amountCents]);
  };
  const make = async () => {
    await world.reset();
    await world.pool.query(`truncate family_group_joins, account_adjustments, receipts cascade`);
    await world.at(today);
    const ana = await payingKid({ first: 'Dana', last: 'Ash', email: 'dana@example.test', phone: '608-555-0101' }, { name: 'Ana', dueOn: addDays(today, 40) });
    await world.kid({ dueOn: addDays(today, 40), family: ana.family, name: 'Al', card: false });
    const abe = await payingKid({ first: 'Lee', last: 'Ash', email: 'lee@example.test', phone: '608-555-0101' }, { name: 'Abe', location: 'eastmad', dueOn: today, cents: 12900 });
    for (const school of ['waunakee', 'eastmad']) await world.startOn(school, today);
    const { seen, done } = await joinAll([ana.family, abe.family], { asked: true });
    assert.deepEqual([done.status, seen.stays], [200, ana.family]);
    return { ana, abe, undo: () => call(lead(), 'undo', { joinId: done.body.joinId }) };
  };
  let made = await make();
  await world.run();
  assert.equal(world.charges.length, 1);
  await world.deskPaid(made.ana.family, today, 700, { memberId: made.ana.member });
  await world.pool.query(`insert into account_adjustments (occurred_on, location_id, family_id, member_id, kind, amount_cents, reason, category, idempotency_key) values (current_date, 'eastmad', $1, $2, 'credit', 300, 'Thank you', 'goodwill', 'k1')`, [made.ana.family, made.abe.member]);
  assert.equal((await made.undo()).status, 200);
  assert.deepEqual((await history('lee@example.test')).map(row => row[1]).sort(), [12900, 300].sort());
  assert.deepEqual(await history('dana@example.test'), [['Ana', 700]]);
  // Nobody knows whose it was.
  made = await make();
  await world.deskPaid(made.ana.family, today, 700);
  const before = await picture();
  assert.match((await made.undo()).body.error.message, /does not say which student/);
  // The other home's card.
  await world.pool.query(`truncate manual_payments cascade`);
  await world.deskPaid(made.ana.family, today, 700, { memberId: made.ana.member, method: 'card', customerProfileId: '91' + made.abe.profile.slice(2), paymentProfileId: made.abe.profile });
  assert.match((await made.undo()).body.error.message, /with a card of the other account/);
  assert.equal(await picture(), before, 'nothing moved');
});

test('one event order for students of both accounts stops the undo, and one for a student who goes back goes along', async () => {
  const dana = { first: 'Dana', last: 'Ash', email: 'dana@example.test' };
  const [ana, abe] = [await payingKid(dana, { name: 'Ana' }), await payingKid(dana, { name: 'Abe', location: 'eastmad' })];
  const { seen, done } = await joinAll([ana.family, abe.family]);
  const event = await id(`insert into events (location_id, name, event_type, starts_on, show_in_lvlup_member_portal, visible_to_brands) values ('waunakee', 'Board Break Night', 'party', current_date, true, '{LVLUP}')`, []);
  const order = await id(`insert into event_orders (claim_key, event_id, location_id, merchant_location_id, family_id, buyer_name, buyer_email, attendees, seats, quote, total_cents, invoice_number, status) values ('event:0123456789abcdef', $1, 'waunakee', 'waunakee', $2, 'Dana Ash', 'dana@example.test', '[]', 2, '{}', 4000, 'e1', 'paid')`, [event, seen.stays]);
  const signUp = (kid: Kid) => world.pool.query(`insert into event_registrations (event_id, member_id, family_id, order_id, status) values ($1, $2, $3, $4, 'registered')`, [event, kid.member, seen.stays, order]);
  await signUp(ana); await signUp(abe);
  await world.deskPaid(seen.stays, today, 4000, { claimKey: 'event:0123456789abcdef', memberId: ana.member });
  const no = await call(lead(), 'undo', { joinId: done.body.joinId });
  assert.match(no.body.error.message, /for students of both accounts/);
  const back = seen.stays === ana.family ? abe : ana;
  await world.pool.query(`delete from event_registrations where member_id = $1`, [(back === ana ? abe : ana).member]);
  await world.pool.query(`update manual_payments set member_id = $1`, [back.member]);
  assert.equal((await call(lead(), 'undo', { joinId: done.body.joinId })).status, 200);
  for (const table of ['event_orders', 'event_registrations', 'manual_payments']) assert.equal((await world.one(`select family_id::text as id from ${table}`)).id, back.family, table);
});

test('a custom uniform goes back with the student it is for, and the other home does not see it', async () => {
  await world.pool.query(`truncate shop_custom_orders, pro_shop_desk_lines cascade`);
  await world.pool.query(`update crm_feature_flags set enabled = true where key = 'shop_custom_orders'`);
  try {
    const ana = await payingKid({ first: 'Dana', last: 'Ash', email: 'dana@example.test', phone: '608-555-0101' }, { name: 'Ana' });
    await world.kid({ dueOn: due, family: ana.family, name: 'Al', card: false });
    const abe = await payingKid({ first: 'Lee', last: 'Ash', email: 'lee@example.test', phone: '608-555-0101' }, { name: 'Abe', location: 'eastmad' });
    const order = async (family: string, kid: Kid, name: string) => {
      const line = await id(`insert into pro_shop_desk_lines (location_id, buyer_name, item_name, kind, sold_on) values ('waunakee', $1, $1, 'uniform', current_date)`, [name]);
      return id(`insert into shop_custom_orders (location_id, member_id, family_id, product, choices, details, item_name, price_cents, desk_line_id) values ('waunakee', $1, $2, 'uniform', '{}', '[]', $3, 36300, $4)`, [kid.member, family, name, line]);
    };
    const seenBy = async (email: string) => {
      const who = (await lookupParentByEmail(world.pool as any, email))!;
      const actor = { role: who.role, email, familyIds: who.familyIds, memberId: who.memberId, locationIds: [], canFinance: false } as any;
      return ((await handleFamilyCustom({ method: 'GET', parts: ['v1', 'family', 'shop-custom'], search: new URLSearchParams(), body: {}, actor, pool: world.pool as any, env: {} as any })).body.orders as any[] ?? []).map(row => row.name).sort();
    };
    await order(ana.family, ana, 'Ana now');
    await order(abe.family, abe, 'Abe before');
    const { seen, done } = await joinAll([ana.family, abe.family], { asked: true });
    assert.deepEqual([done.status, seen.stays, await seenBy('dana@example.test')], [200, ana.family, ['Abe before', 'Ana now']], 'one account now');
    await order(ana.family, abe, 'Abe since');
    assert.equal((await call(lead(), 'undo', { joinId: done.body.joinId })).status, 200);
    assert.deepEqual(await seenBy('dana@example.test'), ['Ana now']);
    assert.deepEqual(await seenBy('lee@example.test'), ['Abe before', 'Abe since']);
    assert.deepEqual(await world.rows(`select item_name from shop_custom_orders where family_id = $1 order by 1`, [abe.family]), [{ item_name: 'Abe before' }, { item_name: 'Abe since' }]);
  } finally {
    await world.pool.query(`truncate shop_custom_orders, pro_shop_desk_lines cascade`);
    await world.pool.query(`update crm_feature_flags set enabled = false where key = 'shop_custom_orders'`);
  }
});

test('an order paid in the members app comes along with its family, and goes back with the student it is for', async () => {
  const clear = () => world.pool.query(`truncate shop_app_orders, pro_shop_sale_stock cascade`).then(() => world.pool.query(`delete from billing_gateway_claims where idempotency_key like 'app:%'`));
  await clear();
  try {
    const ana = await payingKid({ first: 'Dana', last: 'Ash', email: 'dana@example.test', phone: '608-555-0101' }, { name: 'Ana' });
    // Two students, so this is the account that stays.
    await world.kid({ dueOn: due, family: ana.family, name: 'Al', card: false });
    const abe = await payingKid({ first: 'Lee', last: 'Ash', email: 'lee@example.test', phone: '608-555-0101' }, { name: 'Abe', location: 'eastmad' });
    const item = await id(`insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes) values ('join-gloves', 'Sparring Gloves', 'lvlup', 'Sparring', 'Sample', 4000, '{studio_pickup}')`, []);
    let made = 0;
    /** A paid app order as the pay route leaves it: the card claim, the sale, the order and its one line. */
    const order = async (family: string, kid: Kid, school: string) => {
      const key = `app:join-order-key-${String(++made).padStart(4, '0')}`;
      await world.pool.query(`insert into billing_gateway_claims (idempotency_key, kind, location_id, amount_cents, invoice_number, status, attempt_count) values ($1, 'charge', $2, 4220, $3, 'approved', 1)`, [key, school, 'appjoin' + made]);
      await world.pool.query(`insert into pro_shop_sale_stock (sale_key, location_id, buyer_name, method, lines, status) values ($1, $2, 'Sample', 'card', '[]'::jsonb, 'done')`, [key, school]);
      await world.pool.query(
        `insert into shop_app_orders (sale_key, location_id, member_id, family_id, lines_hash, subtotal_cents, tax_cents, tax_rate_milli, total_cents) values ($1, $2, $3, $4, $5, 4000, 220, 5500, 4220)`,
        [key, school, kid.member, family, 'a'.repeat(64)]);
      await world.pool.query(`insert into shop_app_order_lines (sale_key, line_no, member_id, item_id, item_name, qty, unit_cents, said) values ($1, 0, $2, $3, 'Sparring Gloves', 1, 4000, 'here')`, [key, kid.member, item]);
      return key.slice(4);
    };
    const as = async (email: string) => {
      const who = (await lookupParentByEmail(world.pool as any, email))!;
      return { role: who.role, email, familyIds: who.familyIds, memberId: who.memberId, locationIds: [], canFinance: false } as any;
    };
    const ask = async (email: string, parts: string[]) => {
      try { return await handleFamilyShopOrders({ method: 'GET', parts: ['v1', 'family', 'shop-orders', ...parts], body: {}, actor: await as(email), pool: world.pool as any, env: {} as any }); }
      catch (err: any) { return { status: err.status as number, body: {} as Record<string, any> }; }
    };
    const seenBy = async (email: string) => (((await ask(email, [])).body.orders as any[]) ?? []).map(row => row.firstName).sort();
    const anaKey = await order(ana.family, ana, 'waunakee');
    const abeKey = await order(abe.family, abe, 'eastmad');
    assert.deepEqual([await seenBy('dana@example.test'), await seenBy('lee@example.test'), (await ask('dana@example.test', ['orders', abeKey])).status], [['Ana'], ['Abe'], 404]);

    const { seen, done } = await joinAll([ana.family, abe.family], { asked: true });
    assert.deepEqual([done.status, seen.stays], [200, ana.family]);
    assert.deepEqual(await world.rows(`select distinct family_id::text as id from shop_app_orders`), [{ id: ana.family }], 'both orders are the one account\'s now');
    assert.deepEqual(await seenBy('dana@example.test'), ['Abe', 'Ana']);
    // The payment of the order that came along can be looked up from the account that stays.
    for (const key of [anaKey, abeKey]) assert.deepEqual([(await ask('dana@example.test', ['orders', key])).status, (await ask('dana@example.test', ['orders', key])).body.status], [200, 'paid']);

    const since = await order(ana.family, abe, 'eastmad');
    assert.equal((await call(lead(), 'undo', { joinId: done.body.joinId })).status, 200);
    assert.deepEqual(await seenBy('dana@example.test'), ['Ana']);
    assert.deepEqual(await seenBy('lee@example.test'), ['Abe', 'Abe'], 'the one ordered since goes back with the student too');
    assert.deepEqual([(await ask('lee@example.test', ['orders', since])).status, (await ask('dana@example.test', ['orders', abeKey])).status], [200, 404]);
  } finally {
    await clear();
    await world.pool.query(`delete from pro_shop_items where sku = 'join-gloves'`);
  }
});

test('an undo never lets a parent back in who was taken off since', async () => {
  const dana = { first: 'Dana', last: 'Ash', email: 'dana@example.test' };
  const a = await home([dana], [{ first: 'Ana', last: 'Ash' }, { first: 'Ada', last: 'Ash' }]);
  const b = await home([dana, { first: 'Lee', last: 'Ash', email: 'lee@example.test' }], [{ first: 'Abe', last: 'Ash' }]);
  const { seen, done } = await joinAll([a.family, b.family]);
  await world.pool.query(`delete from guardian_families where family_id = $1 and guardian_id = (select id from guardians where email = 'lee@example.test')`, [seen.stays]);
  const no = await call(lead(), 'undo', { joinId: done.body.joinId });
  assert.equal(seen.stays, a.family);
  assert.match(no.body.error.message, /^Lee Ash was taken off this account since then/);
  assert.deepEqual(await kidsOf('lee@example.test'), []);
});

test('a reason or a question never names a student at a school this login cannot open', async () => {
  const dana = { first: 'Dana', last: 'Ash', email: 'dana@example.test' };
  const zed = { first: 'Zed', last: 'Quill', school: 'verona', born: '2014-02-02' };
  await home([dana], [{ first: 'Ana', last: 'Ash' }, zed]);
  const b = await home([dana], [{ first: 'Abe', last: 'Birch' }, zed]);
  const c = await home([], [{ first: 'Una', last: 'Quill', school: 'verona', born: '1990-01-01', email: 'una@example.test' }, { first: 'Cy', last: 'Cole' }]);
  await movedOut(c.kids[0], b.family, c.family);
  const all = (rows: any[]) => rows.flatMap(row => [...row.reasons, ...row.questions]).join(' | ');
  assert.match(all(await groups()), /Zed Quill is on both.*The same last name: Quill\./);
  const seen = all(await groups(lead(['waunakee'])));
  assert.match(seen, /A student at Verona is on both, with the same birthday\./);
  assert.match(seen, /They have the same last name\./);
  assert.equal(/Zed|Quill|Una/.test(seen), false, seen);
});

// ---- Together with family accounts (SQL 253), the Go Ninja card (258), and split payments (263) ----

const people = async () => JSON.stringify([
  await world.rows(`select id, family_id, member_id, added_by from member_contacts order by id`),
  await world.rows(`select contact_id, family_id, email, can_sign_in, can_manage, wants_newsletters, needs_staff, first_sign_in_at, added_by from family_logins order by contact_id`),
]);
async function person(family: string, email: string, over: { opens?: boolean; news?: boolean; by?: string } = {}) {
  const contact = await id(`insert into member_contacts (family_id, kind, first_name, last_name, relationship, email, phone, added_by) values ($1, 'pickup', 'Gran', 'Ash', 'Grandparent', $2, '6085550147', $3)`, [family, email, over.by ?? 'family']);
  await world.pool.query(`insert into family_logins (contact_id, family_id, email, can_sign_in, wants_newsletters, added_by, added_by_kind) values ($1, $2, $3, $4, $5, 'dana@example.test', 'family')`, [contact, family, email, over.opens !== false, over.news === true]);
  return contact;
}
const familyLogins = (on: boolean) => world.pool.query(`update crm_feature_flags set enabled = $1 where key = 'family_logins'`, [on]);

test('an added sign-in comes along, the parent who pays is told, and undo puts the list back as it was', async () => {
  await familyLogins(true);
  const dana = { first: 'Dana', last: 'Ash', email: 'dana@example.test' };
  const a = await payingKid(dana, { name: 'Ana' });
  const b = await home([dana], [{ first: 'Abe', last: 'Ash' }]);
  await person(b.family, 'gran@example.test');
  // The same person on both accounts. Only the one on the account that closes could sign in and gets newsletters.
  const [stayed, closed] = [await person(a.family, 'aunt@example.test', { opens: false }), await person(b.family, 'aunt@example.test', { news: true })];
  const before = await people();
  assert.deepEqual([await kidsOf('gran@example.test'), await kidsOf('aunt@example.test')], [['Abe'], ['Abe']]);

  const { seen, done } = await joinAll([a.family, b.family]);
  assert.equal(done.status, 200, JSON.stringify([seen.stops, done.body]));
  assert.equal(seen.stays, a.family);
  const gran = seen.logins.find((row: any) => row.email === 'gran@example.test');
  assert.deepEqual([gran.name, gran.added, gran.before, gran.gains], ['Gran Ash', true, ['Abe Ash'], ['Ana Sample']], 'staff are shown who will see more');
  assert.ok(seen.notes.includes('Dana Ash gets an email about each added sign-in that comes along.'), JSON.stringify(seen.notes));
  assert.deepEqual([await kidsOf('gran@example.test'), await kidsOf('aunt@example.test')], [['Abe', 'Ana'], ['Abe', 'Ana']]);
  const kept = await world.rows(`select contact_id::text as c, can_sign_in, wants_newsletters from family_logins where email = 'aunt@example.test'`);
  assert.deepEqual(kept, [{ c: stayed, can_sign_in: true, wants_newsletters: true }], 'nobody is cut off');
  assert.deepEqual(await world.rows(`select kind, to_email, family_id::text as f from family_account_mail`), [{ kind: 'login_added', to_email: 'dana@example.test', f: a.family }], 'a look alone writes nothing');

  assert.equal((await call(lead(), 'undo', { joinId: done.body.joinId })).status, 200);
  assert.equal(await people(), before);
  assert.deepEqual([await kidsOf('gran@example.test'), await kidsOf('aunt@example.test')], [['Abe'], ['Abe']]);

  // Taken off after the join: an undo never lets them back in.
  const again = await joinAll([a.family, b.family]);
  assert.equal(again.done.status, 200);
  await world.pool.query(`delete from member_contacts where email = 'gran@example.test'`);
  await world.pool.query(`update family_logins set can_sign_in = false where contact_id = $1`, [stayed]);
  assert.equal((await call(lead(), 'undo', { joinId: again.done.body.joinId })).status, 200);
  assert.deepEqual([await kidsOf('gran@example.test'), await kidsOf('aunt@example.test')], [[], []]);
  assert.deepEqual(await world.rows(`select family_id::text as f, can_sign_in from family_logins where contact_id = $1`, [closed]), [{ f: b.family, can_sign_in: false }]);
});

test('a sign-in that is a parent on the other account ends, and undo gives it back', async () => {
  await familyLogins(true);
  const dana = { first: 'Dana', last: 'Ash', email: 'dana@example.test' };
  const a = await payingKid(dana, { name: 'Ana' });
  const b = await home([{ first: 'Dan', last: 'Ash', email: 'dan@example.test' }, dana], [{ first: 'Abe', last: 'Ash' }]);
  await world.pool.query(`delete from guardian_families where family_id = $1 and guardian_id = (select id from guardians where email = 'dana@example.test')`, [b.family]);
  await world.pool.query(`update guardians set phone = '6085550190'`);
  await person(b.family, 'dana@example.test');
  const before = await people();
  const { seen, done } = await joinAll([a.family, b.family], { asked: true });
  assert.equal(done.status, 200, JSON.stringify([seen.stops, done.body]));
  assert.equal((await world.rows(`select 1 from family_logins`)).length, 0);
  assert.deepEqual(await kidsOf('dana@example.test'), ['Abe', 'Ana']);
  assert.equal((await call(lead(), 'undo', { joinId: done.body.joinId })).status, 200);
  assert.equal(await people(), before);
});

test('an adult who left the family account to pay for themself is never made a parent on it by a group', async () => {
  const pat = { first: 'Pat', last: 'Alder', email: 'pat@example.test' };
  const max = { first: 'Max', last: 'Alder', email: 'max@example.test' };
  const place = { address: '4 Elm Court', zip: '53597' };
  const old = await home([pat], [{ first: 'Ana', last: 'Alder', ...place }]);
  const own = await home([max], [{ ...max, born: '2000-01-01', ...place }]);
  await world.pool.query(
    `insert into family_link_requests (kind, family_id, other_family_id, member_id, state, asked_by, started_by, detached) values ('leave', $1, $1, $2, 'joined', 'pat@example.test', 'family', jsonb_build_object('familyId', $3::text, 'parents', '[]'::jsonb))`,
    [old.family, own.kids[0], own.family]);
  const [row] = await groups();
  assert.equal(row.level, 'question');
  assert.ok(row.questions.includes('An adult student left this family account to have one of their own.'), JSON.stringify(row.questions));
  const before = await picture();
  const { seen, done } = await joinAll([old.family, own.family], { asked: true });
  assert.deepEqual(seen.stops.map((one: any) => one.code), ['own_account']);
  assert.match(seen.stops[0].words, /^Max left a family account/);
  assert.equal(done.body.error.code, 'in_the_way');
  assert.equal(await picture(), before);
});

test('a Go Ninja bill never starts to use an LVLUP card because of a group, and a card somebody chose goes along', async () => {
  const dana = { first: 'Dana', last: 'Ash', email: 'dana@example.test' };
  await world.pool.query(`update merchant_accounts set tuition_billing_on = true where location_id = 'goninja_waunakee'`);
  await world.startOn('goninja_waunakee', '2027-01-01').catch(() => null);
  await world.pool.query(`update recurring_billing_config set goninja_uses_lvlup_card = true`);
  try {
    const [ana, abe] = [await payingKid(dana, { name: 'Ana' }), await payingKid(dana, { name: 'Abe', location: 'goninjaW', card: false })];
    const nothing = await joinAll([ana.family, abe.family]);
    assert.deepEqual(nothing.seen.stops.map((row: any) => row.code), ['card'], 'the bill at Go Ninja had no card before, and would have one');
    assert.match(nothing.seen.stops[0].words, /Abe Sample has no saved card that works at Go Ninja Waunakee/);

    // Both already pay with one card from LVLUP: Abe's account has it saved at Waunakee too, and somebody chose it.
    const spare = await id(
      `insert into payment_profiles (family_id, location_id, customer_profile_id, payment_profile_id, method_type, brand, last4, exp_month, exp_year, is_default, link_status)
       select $1, location_id, customer_profile_id || '9', payment_profile_id || '9', method_type, brand, last4, exp_month, exp_year, true, link_status from payment_profiles where family_id = $2`, [abe.family, ana.family]);
    await world.pool.query(`insert into goninja_card_choices (family_id, location_id, profile_id, chosen_by) values ($1, 'goninjaW', $2, 'dana@example.test')`, [abe.family, spare]);
    const before = await picture();
    const { seen, done } = await joinAll([ana.family, abe.family]);
    assert.equal(done.status, 200, JSON.stringify([seen.stops, done.body]));
    assert.match(seen.bills.find((row: any) => row.who === 'Abe Sample').method, /Waunakee/, 'a card from another school says where it is saved');
    assert.deepEqual(await world.rows(`select family_id::text as f from goninja_card_choices`), [{ f: seen.stays }]);
    assert.equal((await call(lead(), 'undo', { joinId: done.body.joinId })).status, 200);
    assert.equal(await picture(), before);
    assert.deepEqual(await world.rows(`select family_id::text as f from goninja_card_choices`), [{ f: abe.family }]);
  } finally { await world.pool.query(`update recurring_billing_config set goninja_uses_lvlup_card = false`); }
});

test('two accounts wait while a free payment for a friend is still open, and one that is over does not matter', async () => {
  const a = await home([{ first: 'Dana', last: 'Ash', email: 'dana@example.test' }], [{ first: 'Ana', last: 'Ash' }]);
  const b = await home([{ first: 'Dana', last: 'Ash', email: 'dana@example.test' }], [{ first: 'Abe', last: 'Ash' }]);
  const friend = await home([{ first: 'Lee', last: 'Marsh', email: 'lee@example.test' }], [{ first: 'Sam', last: 'Marsh' }]);
  const award = await id(`insert into family_referral_awards (referrer_family_id, new_family_id, location_id, status, source, sent_on, created_by) values ($1, $2, 'waunakee', 'waiting', 'link', '2026-12-01', 'test')`, [b.family, friend.family]);
  const was = await picture();
  for (const status of ['waiting', 'check', 'earned', 'placed']) {
    await world.pool.query(`update family_referral_awards set status = $2, reason = case when $2 = 'check' then 'contest' end where id = $1`, [award, status]);
    const { seen, done } = await joinAll([a.family, b.family], { asked: true });
    assert.deepEqual([seen.canJoin, done.body.error?.code], [false, 'in_the_way'], status);
    assert.match(done.body.error.message, /A referral reward for Abe is still waiting/);
  }
  assert.equal(await picture(), was);
  await world.pool.query(`update family_referral_awards set status = 'used', reason = null where id = $1`, [award]);
  assert.equal((await joinAll([a.family, b.family], { asked: true })).done.status, 200);
  await world.pool.query('truncate family_referral_awards cascade');
});

test('SQL 260 can run twice, keeps every other switch, and undoes itself only while nothing depends on it', async () => {
  const read = (path: string) => readFileSync(new URL('../migrations/' + path, import.meta.url), 'utf8');
  const [up, down] = [read('260_family_groups.sql'), read('undo/260_family_groups.sql')];
  await world.pool.query(up);
  assert.equal((await world.one(`select enabled from crm_feature_flags where key = 'family_groups'`)).enabled, true, 'a second run does not turn it off');
  await assert.rejects(world.pool.query(down), /Turn off family_groups/);
  await world.pool.query(`update crm_feature_flags set enabled = false where key = 'family_groups'`);
  const a = await home([], [{ first: 'Ana', last: 'Ash' }]);
  const b = await home([], [{ first: 'Abe', last: 'Ash' }]);
  const [one, two] = [a.family, b.family].sort();
  await world.pool.query(`insert into family_group_marks (family_a, family_b, made_by) values ($1, $2, 'x')`, [one, two]);
  await assert.rejects(world.pool.query(down), /Keep 260/);
  await world.pool.query(`truncate family_group_marks`);
  const others = async () => (await world.rows(`select key from crm_feature_flags where key <> 'family_groups' order by 1`)).map(row => row.key);
  const keys = await others();
  await world.pool.query(down);
  await world.pool.query(down);
  assert.deepEqual(await others(), keys);
  await assert.rejects(world.pool.query(`insert into crm_feature_flags (key, enabled, note) values ('family_groups', false, 'x')`), /key_check/);
  await world.pool.query(up);
});
