/** The event filter, the list of first classes, possible duplicates and merging, on a real database. Invented people. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Actor } from '../src/auth.ts';
import { CrmError } from '../src/errors.ts';
import { canMergeLeads, mergeLeads } from '../src/lead-duplicates.ts';
import { migrationsDir } from '../src/migrate.ts';
import { firstClassKit, type Kit } from './first-class-kit.ts';

let kit: Kit;
let n = 0;
const owner = () => kit.login('owner');
const lead = async (over: Record<string, unknown> = {}) => {
  n += 1;
  const row = {
    location_id: 'verona', guardian_name: `Parent Number${n}`, first_name: `Kid${n}`, last_name: 'Sample', child_name: `Kid${n} Sample`,
    email: `family${n}@example.test`, phone: null, source: 'lvlupma.com', pipeline_status: 'new', ...over,
  } as Record<string, unknown>;
  const cols = Object.keys(row);
  return String((await kit.one(`insert into leads (${cols.join(', ')}) values (${cols.map((_, i) => '$' + (i + 1)).join(', ')}) returning id`, Object.values(row))).id);
};
const day = (plus: number) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + plus); return d.toISOString().slice(0, 10); };
const event = async (name: string, over: Record<string, unknown> = {}) => {
  n += 1;
  const row = { slug: `event-${n}`, name, brand: 'lvlup', location_id: 'verona', event_type: 'camp', starts_on: day(20), published: true, ...over } as Record<string, unknown>;
  if (String(row.location_id).startsWith('goninja')) { row.brand = 'goninja'; row.visible_to_brands = ['goninja']; row.show_in_lvlup_member_portal = false; }
  const cols = Object.keys(row);
  return String((await kit.one(`insert into events (${cols.join(', ')}) values (${cols.map((_, i) => '$' + (i + 1)).join(', ')}) returning id`, Object.values(row))).id);
};
const get = async (path: string, token = owner()) => {
  const res = await kit.api('GET', path, undefined, token);
  assert.equal(res.status, 200, res.text);
  return res.json as any;
};
const flag = (on: boolean) => kit.pool.query(`update crm_feature_flags set enabled = $1 where key = 'lead_merge'`, [on]);

before(async () => { kit = await firstClassKit('crm_lead_lists_test', []); });
after(async () => { await kit?.pool.end(); });

test('the event filter lists the chosen school\'s own events for leads, the next one first', async () => {
  const coach = (await kit.one(`insert into private_lesson_instructors (slug, display_name) values ('coach-sample', 'Coach Sample') returning id`)).id;
  await event('Spring Camp', { starts_on: day(40) });
  await event('Board Break Clinic', { starts_on: day(5), event_type: 'clinic' });
  await event('Fall Camp', { starts_on: day(-30) });
  await event('Old Camp', { starts_on: day(-200) });
  await event('Waunakee Camp', { location_id: 'waunakee' });
  await event('Invitational', { location_id: 'waunakee', event_type: 'tournament', all_schools: true, starts_on: day(60) });
  await event('Birthday Party', { event_type: 'party' });
  await event('Private Lesson with a coach');
  await event('Sparring hour', { instructor_id: coach });
  await event('Belt Test', { event_type: 'belt_test', starts_on: day(9) });
  await event('Members Night', { audience: 'members', event_type: 'other', starts_on: day(12) });
  await event('Canceled Camp', { cancelled_at: new Date() });
  await event('Ninja Camp', { location_id: 'goninjaW' });
  const names = async (query: string, token = owner()) => (await get('/v1/leads/events?' + query, token)).events.map((row: any) => row.name);
  assert.deepEqual(await names('locationId=verona&side=lvlup'), ['Board Break Clinic', 'Spring Camp', 'Invitational', 'Fall Camp']);
  // The members lists can also be narrowed to a belt test or a members night, in date order.
  assert.deepEqual(await names('locationId=verona&side=lvlup&for=members'), ['Board Break Clinic', 'Belt Test', 'Members Night', 'Spring Camp', 'Invitational', 'Fall Camp']);
  assert.deepEqual((await names('side=lvlup')).includes('Waunakee Camp'), true);
  const ninja = await names('side=goninja');
  assert.equal(ninja.includes('Ninja Camp'), true);
  assert.equal(ninja.some((name: string) => ['Spring Camp', 'Board Break Clinic', 'Invitational', 'Waunakee Camp'].includes(name)), false, 'no LVLUP event on the Go Ninja side');
  const desk = kit.login('front_desk', ['verona']);
  assert.equal((await names('side=lvlup', desk)).includes('Waunakee Camp'), false, 'a one-school login sees its own school');
  assert.equal((await kit.api('GET', '/v1/leads/events?locationId=waunakee', undefined, desk)).status, 403);
  assert.equal((await kit.api('GET', '/v1/leads/events?locationId=verona&side=goninja', undefined, owner())).status, 400);
  assert.equal((await kit.api('GET', '/v1/leads/events', undefined, '')).status, 401);
});

test('one list has every first class that is coming, at every school of the side, the soonest first', async () => {
  const a = await lead({ first_name: 'Ada', child_name: 'Ada Sample' });
  const b = await lead({ first_name: 'Ben', child_name: 'Ben Sample', location_id: 'waunakee' });
  const c = await lead({ first_name: 'Cy', child_name: 'Cy Sample' });
  const gone = await lead({ first_name: 'Gone', child_name: 'Gone Sample' });
  const late = await kit.klass({ hours: 100, title: 'Tigers' });
  const soon = await kit.klass({ hours: 26, title: 'Mini Tigers', school: 'waunakee' });
  const past = await kit.klass({ hours: -60, title: 'Tigers' });
  await kit.pool.query(`insert into bookings (session_id, kind, lead_id, status) values ($1, 'trial', $2, 'booked'), ($3, 'trial', $4, 'booked'), ($5, 'trial', $6, 'booked'), ($1, 'trial', $7, 'cancelled')`,
    [late, a, soon, b, past, c, gone]);
  const all = await get('/v1/leads/first-classes?side=lvlup');
  assert.deepEqual(all.rows.map((row: any) => [row.name, row.className, /Waunakee|Verona/.exec(row.school)?.[0]]), [['Ben Sample', 'Mini Tigers', 'Waunakee'], ['Ada Sample', 'Tigers', 'Verona']]);
  assert.deepEqual(all.rows.map((row: any) => row.locationId), ['waunakee', 'verona']);
  assert.equal(all.thisWeek, 2);
  assert.match(all.rows[0].time, /^\d{1,2}:\d{2} [AP]M$/);
  assert.deepEqual((await get('/v1/leads/first-classes?side=lvlup&locationId=verona')).rows.map((row: any) => row.name), ['Ada Sample']);
  assert.deepEqual((await get('/v1/leads/first-classes?side=goninja')).rows, []);
  assert.deepEqual((await get('/v1/leads/first-classes?side=lvlup', kit.login('front_desk', ['verona']))).rows.map((row: any) => row.name), ['Ada Sample']);
  await kit.pool.query(`delete from bookings`);
});

test('possible duplicates are grouped by email, by phone, and by student with parent, and each group says why', async () => {
  await kit.pool.query(`update leads set pipeline_status = 'lost'`);
  const e1 = await lead({ first_name: 'Mia', child_name: 'Mia Rowan', guardian_name: 'Jo Rowan', email: 'jo@example.test' });
  const e2 = await lead({ first_name: 'Mia', child_name: 'Mia Rowan', guardian_name: 'Jo Rowan', email: 'JO@example.test ', location_id: 'waunakee', source: 'gymdesk_visitor' });
  const p1 = await lead({ first_name: 'Noa', child_name: 'Noa Birch', guardian_name: 'Pat Birch', email: null, phone: '(608) 555-0133' });
  const p2 = await lead({ first_name: 'Noah', child_name: 'Noah Birch', guardian_name: 'Patricia Birch', email: 'pb@example.test', phone: '608-555-0133', location_id: 'deforest' });
  const n1 = await lead({ first_name: 'Ola', child_name: 'Ola Finch', guardian_name: 'Sam Finch', email: 'one@example.test' });
  const n2 = await lead({ first_name: 'Ola', child_name: 'Ola Finch', guardian_name: 'Sam Finch', email: 'two@example.test', location_id: 'eastmad' });
  // One name in both boxes is not a student with a parent, so two such leads are not matched by name.
  await lead({ first_name: null, last_name: null, child_name: 'Website signup', guardian_name: 'Website signup', email: 'x1@example.test' });
  await lead({ first_name: null, last_name: null, child_name: 'Website signup', guardian_name: 'Website signup', email: 'x2@example.test' });
  // The same email at Go Ninja is the other side, and is never grouped with LVLUP.
  await lead({ first_name: 'Mia', child_name: 'Mia Rowan', guardian_name: 'Jo Rowan', email: 'jo@example.test', location_id: 'goninjaW' });
  // An enrolled lead and a closed lead are not listed.
  await lead({ first_name: 'Mia', child_name: 'Mia Rowan', guardian_name: 'Jo Rowan', email: 'jo@example.test', pipeline_status: 'converted' });
  const seen = await get('/v1/leads/duplicates?side=lvlup');
  const shape = seen.groups.map((group: any) => [group.why, group.leads.map((row: any) => row.id).sort(), group.otherNames]);
  const has = (why: string[], ids: string[], otherNames: boolean) => assert.ok(shape.some((row: any) => JSON.stringify(row) === JSON.stringify([why, [...ids].sort(), otherNames])), JSON.stringify(shape));
  assert.equal(seen.total, 3);
  has(['Same student and parent', 'Same email'], [e1, e2], false);
  has(['Same phone'], [p1, p2], true);
  has(['Same student and parent'], [n1, n2], false);
  assert.equal(seen.canMerge, false, 'the switch is off');
  const one = seen.groups.find((group: any) => group.leads.some((row: any) => row.id === e2)).leads.find((row: any) => row.id === e2);
  assert.deepEqual([one.school.includes('Waunakee'), one.sourceLabel, one.stageLabel], [true, 'GymDesk sign-up', 'New lead']);
  // With a school chosen: the groups that have a lead at that school, matched across the side.
  assert.equal((await get('/v1/leads/duplicates?side=lvlup&locationId=deforest')).total, 1);
  // A one-school login is shown no lead of another school, so it has no group here.
  assert.equal((await get('/v1/leads/duplicates?side=lvlup', kit.login('front_desk', ['verona']))).total, 0);
  assert.equal((await kit.api('GET', '/v1/leads/duplicates?side=lvlup', undefined, kit.login('coach', ['verona']))).status, 403);
  assert.equal((await get('/v1/leads/duplicates?side=goninja')).total, 0);
});

test('merging is off until the switch is on, and is for a school lead or an owner and nobody else', async () => {
  const keep = await lead({ email: 'm1@example.test' });
  const other = await lead({ email: 'm1@example.test' });
  const body = { keepId: keep, mergeIds: [other] };
  const off = await kit.api('POST', '/v1/leads/merge', body, owner());
  assert.deepEqual([off.status, off.json.error.message], [409, 'Merging leads is turned off, so nothing was changed.']);
  assert.equal((await get('/v1/leads/duplicates?side=lvlup')).canMerge, false, 'no Merge button while the switch is off, also for an owner');
  await flag(true);
  // The owner's answer: owners and school leads only. The front desk, a coach and an office manager (ops) are refused
  // by the server and are not shown the button.
  for (const role of ['front_desk', 'coach', 'ops']) {
    const res = await kit.api('POST', '/v1/leads/merge', body, kit.login(role, ['verona']));
    assert.deepEqual([res.status, res.json.error.code, res.json.error.message], [403, 'lead_only', 'Only a school lead or an owner can merge leads.'], role);
  }
  assert.equal((await get('/v1/leads/duplicates?side=lvlup', kit.login('ops', ['verona']))).canMerge, false);
  assert.equal((await get('/v1/leads/duplicates?side=lvlup', kit.login('front_desk', ['verona']))).canMerge, false);
  // A login nobody gave a role reads as a school lead elsewhere. That guess is not enough to merge.
  const guessed: Actor = { role: 'staff', platformRole: 'school_lead', roleAssumed: true, email: 'guessed@example.test', locationIds: ['verona'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
  assert.equal(canMergeLeads(guessed), false);
  await assert.rejects(mergeLeads(kit.pool, guessed, body, new URLSearchParams()), (err: unknown) => err instanceof CrmError && err.status === 403 && err.code === 'lead_only');
  assert.equal(canMergeLeads({ ...guessed, roleAssumed: false }), true);
  assert.equal(canMergeLeads({ ...guessed, roleAssumed: false, platformRole: 'ops' }), false);
  // An owner login that was limited to some schools is not an owner of every school.
  assert.equal(canMergeLeads({ ...guessed, role: 'admin', platformRole: 'owner', roleAssumed: false, locationIds: [] }), true);
  assert.equal((await kit.api('POST', '/v1/leads/merge', body, kit.login('school_lead', ['waunakee']))).status, 404, 'another school\'s leads');
  assert.equal(await kit.count(`leads where merged_into_id is not null`), 0);
  assert.equal((await get('/v1/leads/duplicates?side=lvlup', kit.login('school_lead', ['verona']))).canMerge, true);
  assert.equal((await kit.api('POST', '/v1/leads/merge', body, kit.login('school_lead', ['verona']))).status, 200);
  assert.equal(await kit.count(`leads where merged_into_id is not null`), 1);
});

test('a merge keeps one lead, moves what the other had, deletes nothing, and can be read back', async () => {
  await flag(true);
  const keep = await lead({ first_name: null, last_name: null, child_name: 'Website signup', guardian_name: 'Website signup', email: 'keep@example.test', phone: null });
  const other = await lead({ first_name: 'Uma', last_name: 'Vale', child_name: 'Uma Vale', guardian_name: 'Wes Vale', email: 'other@example.test', phone: '(608) 555-0155', location_id: 'waunakee' });
  const both = await kit.klass({ hours: 50, title: 'Tigers' });
  const only = await kit.klass({ hours: 74, title: 'Tigers', school: 'waunakee' });
  await kit.pool.query(`insert into bookings (session_id, kind, lead_id, status) values ($1, 'trial', $2, 'booked'), ($1, 'trial', $3, 'booked'), ($4, 'trial', $3, 'booked')`, [both, keep, other, only]);
  await kit.pool.query(`insert into member_notes (lead_id, body, author_label) values ($1, 'Asked about the family price.', 'Robin')`, [other]);
  const tag = (await kit.one(`insert into tags (location_id, name, color) values ('verona', 'Call back', '#2255AA') returning id`)).id;
  await kit.pool.query(`insert into entity_tags (tag_id, lead_id, source) values ($1, $2, 'staff'), ($1, $3, 'staff')`, [tag, keep, other]);
  await kit.pool.query(`insert into external_ids (system, entity_type, entity_id, value) values ('gymdesk', 'lead', $1, 'reglead:waunakee:p9')`, [other]);
  // Texts and emails kept with a lead by migration 286: two we sent the other lead, one it wrote, and one of the kept lead's own.
  const sent = async (leadId: string, key: string, text: string) => String((await kit.one(
    `insert into outbound_message_log (kind, channel, location_id, status, idempotency_key, lead_id, payload)
     values ('receipt', 'sms', 'waunakee', 'sent', $2, $1, $3::jsonb) returning id`, [leadId, 'staff-message:' + key, JSON.stringify({ to: '+16085550155', text, by: 'robin@example.test' })])).id);
  const out1 = await sent(other, 'merge-1', 'See you Thursday.');
  const out2 = await sent(other, 'merge-2', 'The class moved to 5:15.');
  const mine = await sent(keep, 'merge-3', 'Welcome.');
  const in1 = String((await kit.one(`insert into inbound_messages (channel, from_address, location_id, body, lead_id, contact_name, contact_relation) values ('sms', '+16085550155', 'waunakee', 'Thank you!', $1, 'Wes Vale', 'Lead') returning id`, [other])).id);
  const messagesBefore = [await kit.count(`outbound_message_log`), await kit.count(`inbound_messages`)];
  const leadsBefore = await kit.count(`leads`);
  const bookingsBefore = await kit.count(`bookings`);

  const res = await kit.api('POST', '/v1/leads/merge?side=lvlup', { keepId: keep, mergeIds: [other] }, owner());
  assert.equal(res.status, 200, res.text);
  assert.deepEqual([res.json.moved.notes, res.json.moved.classes, res.json.moved.classesLeft, res.json.moved.tags], [1, 1, 1, 0]);
  // The messages of the lead that was merged away are on the kept lead now, none is left behind, and none is deleted or copied.
  assert.deepEqual([res.json.moved.sent, res.json.moved.received], [2, 1]);
  assert.deepEqual((await kit.pool.query(`select id from outbound_message_log where lead_id = $1 order by idempotency_key`, [keep])).rows.map(row => String(row.id)), [out1, out2, mine]);
  assert.deepEqual((await kit.pool.query(`select id from inbound_messages where lead_id = $1`, [keep])).rows.map(row => String(row.id)), [in1]);
  assert.equal(await kit.count(`outbound_message_log where lead_id = $1`, [other]), 0);
  assert.equal(await kit.count(`inbound_messages where lead_id = $1`, [other]), 0);
  assert.deepEqual([await kit.count(`outbound_message_log`), await kit.count(`inbound_messages`)], messagesBefore);
  // The reader of a lead's messages lists them under the kept lead, by the saved link and not by a guess from the address.
  await kit.pool.query(`update crm_feature_flags set enabled = true where key = 'message_leads'`);
  const read = async (leadId: string) => (await get(`/v1/messages/leads/${leadId}`)).messages.filter((row: any) => !row.byAddress).map((row: any) => row.id).sort();
  assert.deepEqual(await read(keep), ['in_' + in1, 'out_' + out1, 'out_' + out2, 'out_' + mine].sort());
  assert.deepEqual(await read(other), []);
  await kit.pool.query(`update crm_feature_flags set enabled = false where key = 'message_leads'`);
  assert.equal(await kit.count(`leads`), leadsBefore, 'no lead is deleted');
  assert.equal(await kit.count(`bookings`), bookingsBefore, 'no booking is deleted');
  const kept = await kit.one(`select first_name, child_name, guardian_name, email, secondary_email, phone, pipeline_status, merged_into_id from leads where id = $1`, [keep]);
  assert.deepEqual(kept, { first_name: 'Uma', child_name: 'Uma Vale', guardian_name: 'Wes Vale', email: 'keep@example.test', secondary_email: 'other@example.test', phone: '(608) 555-0155', pipeline_status: 'trial_booked', merged_into_id: null });
  const away = await kit.one(`select merged_into_id, merged_by, merged_at is not null as at, pipeline_status, status::text as status, email from leads where id = $1`, [other]);
  assert.deepEqual(away, { merged_into_id: keep, merged_by: 'owner@example.test', at: true, pipeline_status: 'lost', status: 'cold', email: 'other@example.test' });
  assert.equal(await kit.count(`member_notes where lead_id = $1`, [keep]), 1);
  assert.equal(await kit.count(`bookings where lead_id = $1 and status = 'booked'`, [keep]), 2);
  assert.equal(await kit.count(`bookings where lead_id = $1`, [other]), 1, 'the second place in one class stays on the merged lead');
  assert.equal((await kit.one(`select entity_id from external_ids where value = 'reglead:waunakee:p9'`)).entity_id, keep);
  // The audit log has both sides, with who and what moved.
  const log = (await kit.pool.query(`select action, actor_email, entity_id, detail from audit_log where action in ('lead_merged', 'lead_merged_away') and entity_id = any($1::uuid[]) order by action`, [[keep, other]])).rows;
  assert.deepEqual(log.map(row => [row.action, row.actor_email, String(row.entity_id)]), [['lead_merged', 'owner@example.test', keep], ['lead_merged_away', 'owner@example.test', other]]);
  assert.deepEqual([log[0].detail.merged, log[0].detail.moved.notes, log[1].detail.into], [[other], 1, keep]);
  // There is no undo button. The row of the lead that went away names each message that moved, so it can be put back by hand.
  assert.deepEqual([log[0].detail.moved.sent, log[0].detail.moved.received, [...log[1].detail.sentIds].sort(), log[1].detail.receivedIds], [2, 1, [out1, out2].sort(), [in1]]);
  // The profile of each lead says it.
  const profile = (await get(`/v1/leads/${keep}`)).lead;
  assert.deepEqual(profile.mergedFrom.map((row: any) => row.id), [other]);
  assert.equal((await get(`/v1/leads/${other}`)).lead.mergedInto.id, keep);
  assert.match(JSON.stringify((await get(`/v1/leads/${keep}`)).history), /Another lead was merged into this one/);
  // Neither is offered as a duplicate again, and the merged one is in no list.
  assert.equal((await get('/v1/leads/duplicates?side=lvlup')).groups.some((group: any) => group.leads.some((row: any) => [keep, other].includes(row.id))), false);
  const again = await kit.api('POST', '/v1/leads/merge', { keepId: keep, mergeIds: [other] }, owner());
  assert.deepEqual([again.status, again.json.error.code], [409, 'lead_merged']);
});

test('a lead that enrolled, a lead with money on it, and a lead of the other side are never merged', async () => {
  await flag(true);
  const keep = await lead({ email: 'r@example.test' });
  const enrolled = await lead({ email: 'r@example.test', pipeline_status: 'converted' });
  const ninja = await lead({ email: 'r@example.test', location_id: 'goninjaW' });
  const paid = await lead({ email: 'r@example.test' });
  await kit.pool.query(`insert into enrollment_requests (location_id, guardian_first_name, email, request_key, lead_id) values ('verona', 'Pat', 'r@example.test', gen_random_uuid()::text, $1)`, [paid]);
  const tryIt = async (ids: string[], keepId = keep) => { const res = await kit.api('POST', '/v1/leads/merge', { keepId, mergeIds: ids }, owner()); return [res.status, res.json.error?.code]; };
  assert.deepEqual(await tryIt([enrolled]), [409, 'lead_enrolled']);
  assert.deepEqual(await tryIt([keep], enrolled), [409, 'lead_enrolled']);
  assert.deepEqual(await tryIt([ninja]), [400, 'bad_side']);
  assert.deepEqual(await tryIt([paid]), [409, 'lead_has_money']);
  assert.deepEqual(await tryIt([keep]), [400, 'bad_merge']);
  assert.deepEqual(await tryIt([]), [400, 'bad_merge']);
  assert.deepEqual(await tryIt(['not-an-id']), [400, 'bad_merge']);
  assert.equal(await kit.count(`leads where merged_into_id is not null and id = any($1::uuid[])`, [[keep, enrolled, ninja, paid]]), 0);
  await flag(false);
});

test('a merge that fails part way moves no message, and a database from before migration 286 still merges', async () => {
  await flag(true);
  const keep = await lead({ email: 'roll@example.test' });
  const other = await lead({ email: 'roll@example.test' });
  const paid = await lead({ email: 'roll@example.test' });
  const out = String((await kit.one(
    `insert into outbound_message_log (kind, channel, location_id, status, idempotency_key, lead_id, payload) values ('receipt', 'email', 'verona', 'sent', 'staff-message:roll-1', $1, '{"to":"roll@example.test","text":"Hello."}'::jsonb) returning id`, [other])).id);
  await kit.pool.query(`insert into enrollment_requests (location_id, guardian_first_name, email, request_key, lead_id) values ('verona', 'Pat', 'roll@example.test', gen_random_uuid()::text, $1)`, [paid]);
  // The second lead of the two cannot be merged, so the whole merge is taken back: the first lead's message stays where it was.
  const bad = await kit.api('POST', '/v1/leads/merge', { keepId: keep, mergeIds: [other, paid] }, owner());
  assert.deepEqual([bad.status, bad.json.error.code], [409, 'lead_has_money']);
  assert.equal(String((await kit.one(`select lead_id from outbound_message_log where id = $1`, [out])).lead_id), other);
  assert.equal(await kit.count(`leads where merged_into_id is not null and id = any($1::uuid[])`, [[other, paid]]), 0);

  // Before 286 the two columns are not there. The merge does not name them, and still works.
  await kit.pool.query(`alter table outbound_message_log drop column lead_id`);
  await kit.pool.query(`alter table inbound_messages drop column lead_id`);
  try {
    const res = await kit.api('POST', '/v1/leads/merge', { keepId: keep, mergeIds: [other] }, owner());
    assert.equal(res.status, 200, res.text);
    assert.deepEqual([res.json.moved.sent, res.json.moved.received], [0, 0]);
    assert.equal(String((await kit.one(`select merged_into_id from leads where id = $1`, [other])).merged_into_id), keep);
  } finally {
    // 286 can run again: it puts the columns and their indexes back.
    await kit.pool.query(readFileSync(join(migrationsDir, '286_message_recipients.sql'), 'utf8'));
  }
  assert.equal(await kit.count(`information_schema.columns where column_name = 'lead_id' and table_name in ('outbound_message_log', 'inbound_messages')`), 2);
  await flag(false);
});
