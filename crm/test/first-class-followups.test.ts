/** First-class follow-ups after a person reports the outcome. Synthetic data, fake senders, no live writes. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { firstClassKit, SECRET, type Kit } from './first-class-kit.ts';
import { APPROVED_WORDS, dropStaleTexts, noshowDay5Text, runFirstClassMessages } from '../src/first-class-messages.ts';
import {
  afterFirstClassBooked, afterLeadEnrolled, familyHasMembership, reportFirstClassOutcome,
  runFirstClassFollowups, stopFollowupsOnReply,
} from '../src/first-class-followups.ts';
import { applyProgramTagsForLead, programTagFor } from '../src/program-tags.ts';
import { noticeDepsFor } from '../src/member-notices.ts';
import { markFirstClass } from '../src/first-class-desk.ts';

const REAL = [...APPROVED_WORDS];
function approveAll() {
  for (const what of ['confirm', 'reminder', 'changed', 'after_class', 'missed', 'unfinished']) {
    for (const how of ['email', 'text']) {
      for (const who of ['child', 'mini_tigers', 'adult', 'fitboxing', 'several']) APPROVED_WORDS.add(`${what}_${how}:${who}`);
    }
  }
}
function approveReal() { APPROVED_WORDS.clear(); for (const line of REAL) APPROVED_WORDS.add(line); }

let kit: Kit;
let mail: any[] = [];
let texts: any[] = [];
const ENV = {
  CRM_TOKEN_SECRET: SECRET, EMAIL_DELIVERY_ENABLED: '1', SMS_DELIVERY_ENABLED: '1', AUTOMATION_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live',
  EMAIL_FROM_LVLUP: 'desk@example.test', TWILIO_MESSAGING_SERVICE_SID: 'MG' + '0'.repeat(32),
} as any;
const deps = () => ({
  ...noticeDepsFor(kit.pool as never, ENV),
  emailSender: async (msg: any) => { mail.push(msg); return { providerMessageId: 'm' + mail.length }; },
  smsSender: async (msg: any) => { texts.push(msg); return { providerMessageId: 't' + texts.length }; },
}) as never;

before(async () => { kit = await firstClassKit('crm_fc_followups'); });
beforeEach(async () => {
  approveReal();
  mail = []; texts = [];
  await kit.wipe();
  await kit.pool.query(`truncate outbound_message_log, message_suppressions, inbound_messages, first_class_followup_holds, first_class_followup_tasks, first_class_followup_steps, first_class_followup_journeys, entity_tags, membership_members, memberships, members, guardian_families, guardians, families cascade`);
  await kit.pool.query(`update crm_feature_flags set enabled = false where key = 'first_class_followups'`);
  await kit.pool.query(`update first_class_settings set messages = '{}'::jsonb where location_id = 'verona'`);
});
after(async () => { approveReal(); await kit.pool.end(); });

const noon = async (days: number, clock = '12:00') => (await kit.one(
  `select (((now() at time zone 'America/Chicago')::date + $1::int + $2::time) at time zone 'America/Chicago') as at`,
  [days, clock],
)).at as Date;

async function booked(over: Record<string, unknown> = {}, student: Record<string, unknown> = {}) {
  const classId = await kit.klass({ at: await noon(2), capacity: 9, ...over });
  const got = await kit.book([{ last: 'Example', classId, ...student }], { texts: true });
  assert.equal(got.status, 200, got.text);
  const row = await kit.one(`select b.id, b.lead_id from bookings b where b.session_id = $1`, [classId]);
  await kit.pool.query(`update class_sessions set starts_at = now() - interval '10 minutes', ends_at = now() + interval '35 minutes' where id = $1`, [classId]);
  return { id: String(row.id), leadId: String(row.lead_id), classId };
}

/**
 * Staff mark these classes at noon. `booked()` starts the class ten minutes before the real clock,
 * which is after noon whenever the tests run in the afternoon, and the desk then refuses the mark
 * ("That class has not started yet."). Start the class before the marking time as well.
 */
async function startedBefore(classId: string, at: Date) {
  await kit.pool.query(
    `update class_sessions set starts_at = least(starts_at, $2::timestamptz - interval '10 minutes'),
                               ends_at = least(ends_at, $2::timestamptz + interval '35 minutes') where id = $1`,
    [classId, at],
  );
}

async function on() {
  await kit.pool.query(`update crm_feature_flags set enabled = true where key = 'first_class_followups'`);
}

const tagsOf = async (leadId: string) => (await kit.pool.query(
  `select t.name from entity_tags e join tags t on t.id = e.tag_id where e.lead_id = $1 order by t.name`,
  [leadId],
)).rows.map(row => String(row.name));

test('program tags map Mini Tigers, Tigers, Beginners, Adult, and Fitboxing', () => {
  assert.deepEqual(programTagFor('mini_tigers', '4').tags, ['PROGRAM - MINI TIGERS']);
  assert.deepEqual(programTagFor('tigers', '6').tags, ['PROGRAM - TIGERS']);
  assert.deepEqual(programTagFor('beginners', '9').tags, ['PROGRAM - BEGINNERS']);
  assert.deepEqual(programTagFor('teens', '14').tags, ['PROGRAM - BEGINNERS']);
  assert.deepEqual(programTagFor('adults', '32').tags, ['PROGRAM - ADULT', 'VOICE - ADULT']);
  assert.deepEqual(programTagFor('fitboxing', '29').tags, ['PROGRAM - FITBOXING']);
});

test('the switch starts off, so a Here mark does not start follow-ups or tags', async () => {
  const { id, leadId } = await booked();
  const desk = kit.login('front_desk');
  assert.equal((await kit.api('POST', `/v1/first-classes/${id}/here`, {}, desk)).status, 200);
  assert.equal(await kit.count(`first_class_followup_journeys`), 0);
  assert.deepEqual(await tagsOf(leadId), []);
  assert.equal((await kit.one(`select enabled from crm_feature_flags where key = 'first_class_followups'`)).enabled, false);
  assert.equal((await kit.one(`select enabled from crm_feature_flags where key = 'waiver_easy_sign'`)).enabled, false);
});

test('booking applies the program tag and replaces another PROGRAM tag', async () => {
  await on();
  const { leadId } = await booked({ program: 'tigers' });
  await applyProgramTagsForLead(kit.pool as never, leadId);
  await kit.pool.query(
    `insert into entity_tags (tag_id, lead_id, source)
     select id, $1, 'staff' from tags where name = 'PROGRAM - BEGINNERS'`,
    [leadId],
  );
  await kit.pool.query(
    `insert into tags (name, group_name) select 'KEEP ME', 'OTHER' where not exists (select 1 from tags where name = 'KEEP ME')`,
  );
  await kit.pool.query(
    `insert into entity_tags (tag_id, lead_id, source) select id, $1, 'staff' from tags where name = 'KEEP ME'`,
    [leadId],
  );
  await afterFirstClassBooked(kit.pool as never, leadId);
  const names = await tagsOf(leadId);
  assert.equal(names.includes('PROGRAM - TIGERS'), true);
  assert.equal(names.includes('PROGRAM - BEGINNERS'), false);
  assert.equal(names.includes('KEEP ME'), true);
});

test('Here applies the tag, starts the attended journey, and sends the approved thank-you', async () => {
  await on();
  const { id, leadId } = await booked();
  const desk = kit.login('front_desk');
  assert.equal((await kit.api('POST', `/v1/first-classes/${id}/here`, {}, desk, { env: ENV })).status, 200);
  assert.deepEqual(await tagsOf(leadId), ['PROGRAM - TIGERS']);
  const journey = await kit.one(`select outcome, track, status from first_class_followup_journeys where booking_id = $1`, [id]);
  assert.equal(journey.outcome, 'attended');
  assert.equal(journey.track, 'kids');
  const step = await kit.one(`select status, skip_reason from first_class_followup_steps where step_key = 'thank_you'`);
  assert.equal(step.status, 'done');
  assert.equal(step.skip_reason, null);
});

test('approved thank-you wording sends once, and a second Here does not send again', async () => {
  await on();
  approveAll();
  const { id, classId } = await booked();
  const at = await noon(0);
  await startedBefore(classId, at);
  const staff = { role: 'staff', platformRole: 'front_desk', email: 'desk@example.test', locationIds: ['verona'], familyIds: [], memberId: null } as never;
  await markFirstClass(kit.pool as never, staff, id, 'here', {}, at, ENV, 'staff', deps());
  await runFirstClassFollowups(kit.pool as never, ENV, at, deps());
  const first = mail.length + texts.length;
  assert.ok(first >= 1);
  await markFirstClass(kit.pool as never, staff, id, 'here', {}, at, ENV, 'staff', deps());
  await runFirstClassFollowups(kit.pool as never, ENV, at, deps());
  assert.equal(mail.length + texts.length, first);
});

test('Did not come starts rebook follow-up, and approved missed text can send', async () => {
  await on();
  const { id, classId } = await booked();
  const at = await noon(0);
  await startedBefore(classId, at);
  const staff = { role: 'staff', platformRole: 'front_desk', email: 'desk@example.test', locationIds: ['verona'], familyIds: [], memberId: null } as never;
  await markFirstClass(kit.pool as never, staff, id, 'absent', {}, at, ENV, 'staff', deps());
  const journey = await kit.one(`select outcome, status from first_class_followup_journeys where booking_id = $1`, [id]);
  assert.equal(journey.outcome, 'no_show');
  await runFirstClassFollowups(kit.pool as never, ENV, at, deps());
  assert.equal(texts.length, 1, 'missed_text:child is approved');
  assert.match(String(texts[0].text || texts[0].body || ''), /missed/i);
});

test('a day later with no reply creates a staff task; a reply stops it', async () => {
  await on();
  const { id, leadId } = await booked();
  await kit.api('POST', `/v1/first-classes/${id}/here`, {}, kit.login('front_desk'));
  await runFirstClassFollowups(kit.pool as never, ENV, new Date(Date.now() + 86_400_000 + 1000), deps());
  assert.equal(await kit.count(`first_class_followup_tasks where kind = 'attended_day1' and status = 'open'`), 1);

  await kit.wipe();
  await kit.pool.query(`truncate first_class_followup_tasks, first_class_followup_steps, first_class_followup_journeys, inbound_messages`);
  const again = await booked();
  await kit.api('POST', `/v1/first-classes/${again.id}/here`, {}, kit.login('front_desk'));
  await kit.pool.query(
    `insert into inbound_messages (channel, from_address, body, keyword) values ('email', 'dana@example.test', 'Thanks, she loved it.', 'none')`,
  );
  await stopFollowupsOnReply(kit.pool as never, 'dana@example.test', 'email');
  await runFirstClassFollowups(kit.pool as never, ENV, new Date(Date.now() + 86_400_000 + 1000), deps());
  assert.equal(await kit.count(`first_class_followup_tasks where status = 'open'`), 0);
  assert.equal((await kit.one(`select stop_reason from first_class_followup_journeys where lead_id = $1`, [again.leadId])).stop_reason, 'replied');
  void leadId;
});

test('no-show day 2 creates a staff task, day 5 sends the approved text, rebook stops the journey', async () => {
  await on();
  const { id, leadId } = await booked();
  await kit.pool.query(`update leads set text_consent_at = now() where id = $1`, [leadId]);
  await kit.api('POST', `/v1/first-classes/${id}/absent`, {}, kit.login('front_desk'));
  await runFirstClassFollowups(kit.pool as never, ENV, new Date(Date.now() + 2 * 86_400_000 + 1000), deps());
  assert.equal(await kit.count(`first_class_followup_tasks where kind = 'noshow_day2'`), 1);
  // Noon after day 5 is due: a text is held from 9 PM to 8 AM, whatever time the tests run.
  await runFirstClassFollowups(kit.pool as never, ENV, await noon(6), deps());
  assert.equal((await kit.one(`select status from first_class_followup_steps where step_key = 'noshow_day5'`)).status, 'done');
  assert.equal(texts.some(row => String(row.text || row.body || '').includes('just checking in')), true);
  assert.equal((await kit.one(`select status from first_class_followup_journeys where booking_id = $1`, [id])).status, 'done');
});

test('a rebook before day 5 stops the no-show text', async () => {
  await on();
  const { id, leadId } = await booked();
  await kit.pool.query(`update leads set text_consent_at = now() where id = $1`, [leadId]);
  await kit.api('POST', `/v1/first-classes/${id}/absent`, {}, kit.login('front_desk'));
  const next = await kit.klass({ at: await noon(2), capacity: 9 });
  await kit.pool.query(
    `insert into bookings (session_id, kind, lead_id, status, booked_at) values ($1, 'trial', $2, 'booked', now())`,
    [next, leadId],
  );
  await afterFirstClassBooked(kit.pool as never, leadId);
  texts = [];
  await runFirstClassFollowups(kit.pool as never, ENV, new Date(Date.now() + 5 * 86_400_000 + 1000), deps());
  assert.equal(texts.some(row => String(row.text || row.body || '').includes('just checking in')), false);
  assert.equal((await kit.one(`select stop_reason from first_class_followup_journeys where booking_id = $1`, [id])).stop_reason, 'rebooked');
});

test('enrolled applies the program tag and sends no thank-you or no-show follow-up', async () => {
  await on();
  approveAll();
  const { id, leadId } = await booked();
  await kit.api('POST', `/v1/first-classes/${id}/here`, {}, kit.login('front_desk'));
  mail = []; texts = [];
  await kit.pool.query(`update leads set pipeline_status = 'converted', status = 'enrolled' where id = $1`, [leadId]);
  await afterLeadEnrolled(kit.pool as never, leadId);
  await runFirstClassFollowups(kit.pool as never, ENV, new Date(Date.now() + 86_400_000), deps());
  assert.equal(mail.length + texts.length, 0);
  assert.equal((await tagsOf(leadId)).includes('PROGRAM - TIGERS'), true);
  assert.equal(await kit.count(`first_class_followup_journeys where outcome = 'attended' and status = 'active'`), 0);
});

test('Mike family rule: one membership on the email stops follow-ups for every record on that email', async () => {
  await on();
  const first = await booked();
  await kit.api('POST', `/v1/first-classes/${first.id}/here`, {}, kit.login('front_desk'));
  const family = (await kit.pool.query(`insert into families (display_name) values ('Sample family') returning id`)).rows[0];
  const guardian = (await kit.pool.query(
    `insert into guardians (first_name, last_name, email) values ('Dana', 'Example', 'Dana@Example.TEST') returning id`,
  )).rows[0];
  await kit.pool.query(`insert into guardian_families (guardian_id, family_id, role) values ($1, $2, 'payer')`, [guardian.id, family.id]);
  const member = (await kit.pool.query(
    `insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'verona', 'Sam', 'Example', 'active') returning id`,
    [family.id],
  )).rows[0];
  const plan = (await kit.pool.query(
    `insert into plans (location_id, name, program, amount_cents, interval) values ('verona', 'Sample plan', 'taekwondo', 0, 'monthly') returning id`,
  )).rows[0];
  await kit.pool.query(
    `insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on)
     values ($1, 'verona', $2, 'active', 'lvlup', current_date, current_date)`,
    [family.id, plan.id],
  );
  await kit.pool.query(`insert into membership_members (membership_id, member_id) select id, $1 from memberships where family_id = $2`, [member.id, family.id]);
  assert.equal(await familyHasMembership(kit.pool as never, 'dana@example.test'), true);
  await runFirstClassFollowups(kit.pool as never, ENV, new Date(Date.now() + 86_400_000), deps());
  assert.equal((await kit.one(`select stop_reason from first_class_followup_journeys where booking_id = $1`, [first.id])).stop_reason, 'family_member');
});

test('undo cancels pending follow-ups, and a correction does not duplicate messages', async () => {
  await on();
  approveAll();
  const { id, classId } = await booked();
  const at = await noon(0);
  await startedBefore(classId, at);
  const staff = { role: 'staff', platformRole: 'front_desk', email: 'desk@example.test', locationIds: ['verona'], familyIds: [], memberId: null } as never;
  await markFirstClass(kit.pool as never, staff, id, 'here', {}, at, ENV, 'staff', deps());
  await runFirstClassFollowups(kit.pool as never, ENV, at, deps());
  const sent = mail.filter(row => String(row.subject || '').includes('Ask') || String(row.text || row.body || '').includes('favorite')).length
    + texts.filter(row => String(row.text || row.body || '').includes('Thanks for coming')).length;
  assert.ok(sent >= 1);
  await markFirstClass(kit.pool as never, staff, id, 'undo', {}, at, ENV, 'staff', deps());
  assert.equal((await kit.one(`select status, stop_reason from first_class_followup_journeys where booking_id = $1 order by started_at desc limit 1`, [id])).stop_reason, 'undo');
  await markFirstClass(kit.pool as never, staff, id, 'absent', {}, at, ENV, 'staff', deps());
  await runFirstClassFollowups(kit.pool as never, ENV, at, deps());
  await markFirstClass(kit.pool as never, staff, id, 'undo', {}, at, ENV, 'staff', deps());
  await markFirstClass(kit.pool as never, staff, id, 'here', {}, at, ENV, 'staff', deps());
  await runFirstClassFollowups(kit.pool as never, ENV, at, deps());
  const again = mail.filter(row => String(row.subject || '').includes('Ask') || String(row.text || row.body || '').includes('favorite')).length
    + texts.filter(row => String(row.text || row.body || '').includes('Thanks for coming')).length;
  assert.equal(again, sent, 'the thank-you already went out for this class');
});

test('automatic attendance alone does not start follow-ups, and turning the switch on does not backfill', async () => {
  const { id, leadId } = await booked();
  await kit.pool.query(
    `insert into attendance (session_id, lead_id, location_id, attended_on, status, source)
     values ((select session_id from bookings where id = $1), $2, 'verona', current_date, 'present', 'staff')`,
    [id, leadId],
  );
  await on();
  await runFirstClassFollowups(kit.pool as never, ENV, new Date(), deps());
  await reportFirstClassOutcome(kit.pool as never, ENV, id, 'here', new Date());
  // report is only for a person mark. A scan of old attendance is not done.
  await kit.pool.query(`delete from first_class_followup_journeys`);
  await runFirstClassFollowups(kit.pool as never, ENV, new Date(), deps());
  assert.equal(await kit.count(`first_class_followup_journeys`), 0);
});

test('when follow-ups are on, the old after-class scan does not send a second thank-you', async () => {
  await on();
  approveAll();
  await kit.pool.query(`update first_class_settings set messages = '{"after_class":true}'::jsonb where location_id = 'verona'`);
  await kit.pool.query(`update message_schedule_settings set scheduled_sending = true`);
  const { id } = await booked();
  await kit.api('POST', `/v1/first-classes/${id}/here`, {}, kit.login('front_desk'));
  await kit.pool.query(`update class_sessions set starts_at = now() - interval '90 minutes', ends_at = now() - interval '40 minutes' where id = (select session_id from bookings where id = $1)`, [id]);
  const before = mail.length + texts.length;
  await runFirstClassMessages(kit.pool as never, ENV, new Date(), deps());
  assert.equal(mail.length + texts.length, before);
});

test('while follow-ups are off, the old missed text still reaches a GymDesk lead and a family with a member', async () => {
  // The four Dec 25 messages are live. A switch that is off must not take one away from anybody.
  await kit.pool.query(`update first_class_settings set messages = '{"missed":true}'::jsonb where location_id = 'verona'`);
  await kit.pool.query(`update message_schedule_settings set scheduled_sending = true`);
  const make = async (n: number) => {
    const classId = await kit.klass({ at: await noon(3 + n), capacity: 9 });
    const got = await kit.book([{ classId, last: 'Example' }], { texts: true, parent: { email: `f${n}@example.test`, phone: `60855501${10 + n}` } });
    assert.equal(got.status, 200, got.text);
    const row = await kit.one(`select b.id, b.lead_id from bookings b where b.session_id = $1`, [classId]);
    await kit.pool.query(`update class_sessions set starts_at = $2, ends_at = $2::timestamptz + interval '45 minutes' where id = $1`, [classId, await noon(-1)]);
    await kit.pool.query(`update bookings set status = 'no_show' where id = $1`, [row.id]);
    return { id: String(row.id), leadId: String(row.lead_id) };
  };
  await make(0);
  const gymdesk = await make(1);
  await kit.pool.query(`update leads set source = 'gymdesk_lead' where id = $1`, [gymdesk.leadId]);
  await make(2);
  const family = (await kit.pool.query(`insert into families (display_name) values ('Sample family') returning id`)).rows[0];
  const guardian = (await kit.pool.query(`insert into guardians (first_name, last_name, email) values ('Dana', 'Example', 'f2@example.test') returning id`)).rows[0];
  await kit.pool.query(`insert into guardian_families (guardian_id, family_id, role) values ($1, $2, 'payer')`, [guardian.id, family.id]);
  const member = (await kit.pool.query(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'verona', 'Sam', 'Example', 'active') returning id`, [family.id])).rows[0];
  const plan = (await kit.pool.query(`insert into plans (location_id, name, program, amount_cents, interval) values ('verona', 'Sample plan', 'taekwondo', 0, 'monthly') returning id`)).rows[0];
  await kit.pool.query(`insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on) values ($1, 'verona', $2, 'active', 'lvlup', current_date, current_date)`, [family.id, plan.id]);
  await kit.pool.query(`insert into membership_members (membership_id, member_id) select id, $1 from memberships where family_id = $2`, [member.id, family.id]);
  assert.equal(await familyHasMembership(kit.pool as never, 'f2@example.test'), true);

  await runFirstClassMessages(kit.pool as never, ENV, await noon(0, '10:15'), deps());
  assert.equal(texts.length, 3, 'the plain family, the GymDesk lead and the family with a member each get the missed text, as before this release');
  for (const row of texts) assert.match(JSON.stringify(row), /We missed Ava at LVLUP Verona/);

  // Switch on: the new follow-ups own these messages, so the old scan sends none of them again.
  texts = [];
  await kit.pool.query(`truncate outbound_message_log`);
  await on();
  await runFirstClassMessages(kit.pool as never, ENV, await noon(0, '10:15'), deps());
  assert.equal(texts.length, 0);
});

test('the old scan asks only for the switch, so it sends before migration 243 is in', async () => {
  const { skipLegacyFirstClassFollowup } = await import('../src/first-class-followups.ts');
  const asked: string[] = [];
  const answer = (enabled: boolean | null) => ({
    query: async (sql: string) => {
      asked.push(sql);
      if (!/crm_feature_flags/.test(sql)) throw new Error('relation "first_class_followup_holds" does not exist');
      return { rows: enabled == null ? [] : [{ enabled }], rowCount: enabled == null ? 0 : 1 };
    },
  }) as never;
  assert.equal(await skipLegacyFirstClassFollowup(answer(null)), false, 'no switch row yet: send as before');
  assert.equal(await skipLegacyFirstClassFollowup(answer(false)), false);
  assert.equal(await skipLegacyFirstClassFollowup(answer(true)), true);
  assert.equal(asked.length, 3, 'one read each, of the switch and nothing else');
  assert.equal(asked.every(sql => /crm_feature_flags/.test(sql)), true);
});

test('opt-out and quiet hours still hold a follow-up text', async () => {
  await on();
  const { id } = await booked();
  await kit.pool.query(`insert into message_suppressions (channel, address, reason) values ('sms', '+16085550100', 'sms_stop')`);
  await kit.api('POST', `/v1/first-classes/${id}/absent`, {}, kit.login('front_desk'));
  await runFirstClassFollowups(kit.pool as never, ENV, await noon(0), deps());
  assert.equal(texts.length, 0);
});

test('an imported GymDesk booking records attendance and tags, and starts no follow-up', async () => {
  await on();
  approveAll();
  const { id, leadId, classId } = await booked();
  await kit.pool.query(`update bookings set source = 'gymdesk_import', gymdesk_ref = $2 where id = $1`, [id, 'a'.repeat(64)]);
  const at = await noon(0);
  await startedBefore(classId, at);
  const staff = { role: 'staff', platformRole: 'front_desk', email: 'desk@example.test', locationIds: ['verona'], familyIds: [], memberId: null } as never;
  await markFirstClass(kit.pool as never, staff, id, 'here', {}, at, ENV, 'staff', deps());
  assert.equal((await kit.one(
    `select a.status from attendance a join bookings b on b.session_id = a.session_id and b.lead_id = a.lead_id where b.id = $1`,
    [id],
  )).status, 'present');
  assert.equal((await tagsOf(leadId)).includes('PROGRAM - TIGERS'), true);
  assert.equal(await kit.count(`first_class_followup_journeys where booking_id = $1`, [id]), 0);
  assert.equal(mail.length + texts.length, 0);
});

test('a staff hold keeps a family on GymDesk follow-ups without reading GymDesk', async () => {
  await on();
  const { id, leadId } = await booked();
  await kit.pool.query(
    `insert into first_class_followup_holds (booking_id, family_email, reason) values ($1, 'dana@example.test', 'gymdesk')`,
    [id],
  );
  await kit.api('POST', `/v1/first-classes/${id}/here`, {}, kit.login('front_desk'));
  assert.equal((await tagsOf(leadId)).includes('PROGRAM - TIGERS'), true);
  assert.equal(await kit.count(`first_class_followup_journeys`), 0);
});

test('the day-5 no-show text is approved and stays off the live Dec 25 set', () => {
  const words = noshowDay5Text({
    school: 'verona', parent: 'Dana', first: 'Ava', adult: false, grown: false, program: 'tigers', when: '', time: '', link: '',
  });
  assert.equal(words, "Hi Dana, just checking in. If Ava still wants to try a class, reply and we'll find a time that works. - Team LVLUP");
  assert.equal(APPROVED_WORDS.has('noshow_day5_text:child'), false);
});

test('newly approved confirmations stay off while follow-ups are off', async () => {
  await kit.pool.query(`update first_class_settings set messages = '{"confirm_email":true}'::jsonb where location_id = 'verona'`);
  const classId = await kit.klass({ at: await noon(3), capacity: 9, program: 'fitboxing', ageMin: 12, ageMax: null });
  const got = await kit.book([{ classId, age: '16' }], { parent: { email: 'box@example.test' } });
  assert.equal(got.status, 200, got.text);
  const id = String((await kit.one(`select id from bookings where session_id = $1`, [classId])).id);
  const { sendConfirmation } = await import('../src/first-class-messages.ts');
  assert.equal((await sendConfirmation(kit.pool as never, ENV, [id], await noon(0), deps())).email, false);
  assert.equal(mail.length, 0);
  await on();
  assert.equal((await sendConfirmation(kit.pool as never, ENV, [id], await noon(0), deps())).email, true);
  assert.match(JSON.stringify(mail[0]), /loan you gloves/);
  assert.equal(JSON.stringify(mail[0]).includes('wraps'), false);
});

test('migration 243 can run twice and keeps newsletter_studio', async () => {
  const { readFileSync } = await import('node:fs');
  const sql = readFileSync(new URL('../migrations/243_first_class_followups.sql', import.meta.url), 'utf8');
  // The database as it was then: the switches that came later are not in it, or the older list would refuse them.
  await kit.pool.query(`delete from crm_feature_flags where key not in (
      'profile_edit', 'member_self_edit', 'public_enroll_checkout', 'waiver_easy_sign',
      'bot_access', 'html_newsletter', 'participant_email', 'session_copy', 'party_concierge',
      'first_class_followups', 'newsletter_studio'
    )`);
  await kit.pool.query(
    `alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check`,
  );
  await kit.pool.query(
    `alter table crm_feature_flags add constraint crm_feature_flags_key_check check (key in (
      'profile_edit', 'member_self_edit', 'public_enroll_checkout', 'waiver_easy_sign',
      'bot_access', 'html_newsletter', 'participant_email', 'session_copy', 'party_concierge',
      'first_class_followups', 'newsletter_studio', 'family_referrals', 'member_automations'
    ))`,
  );
  await kit.pool.query(
    `insert into crm_feature_flags (key, enabled, note) values ('newsletter_studio', false, 'off') on conflict (key) do nothing`,
  );
  const again = readFileSync(new URL('../migrations/242_bot_feature_flags.sql', import.meta.url), 'utf8');
  await kit.pool.query(sql);
  await kit.pool.query(again);
  await kit.pool.query(sql);
  const check = (await kit.one(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'crm_feature_flags_key_check'`)).def;
  assert.match(check, /newsletter_studio/);
  assert.match(check, /first_class_followups/);
  assert.match(check, /waiver_easy_sign/);
  assert.equal((await kit.one(`select enabled from crm_feature_flags where key = 'newsletter_studio'`)).enabled, false);
  assert.equal((await kit.one(`select enabled from crm_feature_flags where key = 'first_class_followups'`)).enabled, false);
});

test('a secondary email membership stops follow-ups for the family', async () => {
  await on();
  const first = await booked();
  await kit.api('POST', `/v1/first-classes/${first.id}/here`, {}, kit.login('front_desk'));
  const family = (await kit.pool.query(`insert into families (display_name) values ('Sample family') returning id`)).rows[0];
  const guardian = (await kit.pool.query(
    `insert into guardians (first_name, last_name, email, secondary_email) values ('Pat', 'Example', 'pat@example.test', 'Dana@Example.TEST') returning id`,
  )).rows[0];
  await kit.pool.query(`insert into guardian_families (guardian_id, family_id, role) values ($1, $2, 'payer')`, [guardian.id, family.id]);
  const member = (await kit.pool.query(
    `insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'verona', 'Sam', 'Example', 'active') returning id`,
    [family.id],
  )).rows[0];
  const plan = (await kit.pool.query(
    `insert into plans (location_id, name, program, amount_cents, interval) values ('verona', 'Sample plan', 'taekwondo', 0, 'monthly') returning id`,
  )).rows[0];
  await kit.pool.query(
    `insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on)
     values ($1, 'verona', $2, 'active', 'lvlup', current_date, current_date)`,
    [family.id, plan.id],
  );
  await kit.pool.query(`insert into membership_members (membership_id, member_id) select id, $1 from memberships where family_id = $2`, [member.id, family.id]);
  assert.equal(await familyHasMembership(kit.pool as never, 'dana@example.test'), true);
  await runFirstClassFollowups(kit.pool as never, ENV, new Date(Date.now() + 86_400_000), deps());
  assert.equal((await kit.one(`select stop_reason from first_class_followup_journeys where booking_id = $1`, [first.id])).stop_reason, 'family_member');
});

test('rebooking a missed GymDesk class in the CRM does not start follow-ups', async () => {
  await on();
  const { id, leadId } = await booked();
  await kit.pool.query(`update bookings set source = 'gymdesk_import', gymdesk_ref = $2 where id = $1`, [id, 'b'.repeat(64)]);
  await kit.pool.query(`update leads set source = 'gymdesk_lead' where id = $1`, [leadId]);
  await kit.api('POST', `/v1/first-classes/${id}/absent`, {}, kit.login('front_desk'));
  const next = await kit.klass({ at: await noon(2), capacity: 9 });
  const moved = await kit.api('POST', `/v1/first-classes/${id}/move`, { classId: next }, kit.login('front_desk'));
  assert.equal(moved.status, 200, moved.text);
  const again = String(moved.json.bookingId);
  await kit.pool.query(`update class_sessions set starts_at = now() - interval '10 minutes', ends_at = now() + interval '35 minutes' where id = $1`, [next]);
  await kit.api('POST', `/v1/first-classes/${again}/here`, {}, kit.login('front_desk'));
  assert.equal(await kit.count(`first_class_followup_journeys`), 0);
});

test('desk staff can place and release a family hold; a coach cannot', async () => {
  await on();
  await booked();
  const desk = kit.login('front_desk');
  assert.equal((await kit.api('POST', '/v1/first-classes/holds', { locationId: 'verona', email: 'not-an-email' }, desk)).status, 400);
  const held = await kit.api('POST', '/v1/first-classes/holds', { locationId: 'verona', email: ' Dana@Example.TEST ' }, desk);
  assert.equal(held.status, 200, held.text);
  assert.equal((await kit.one(`select family_email, location_id from first_class_followup_holds where cleared_at is null`)).family_email, 'dana@example.test');
  const listed = await kit.api('GET', '/v1/first-classes/holds?locationId=verona', undefined, desk);
  assert.equal(listed.json.holds.length, 1);
  const audit = await kit.one(`select detail::text as detail from audit_log where action = 'first_class_hold' order by at desc limit 1`);
  assert.equal(String(audit.detail).includes('dana@example.test'), false);
  const coach = kit.login('coach');
  assert.equal((await kit.api('POST', '/v1/first-classes/holds', { locationId: 'verona', email: 'dana@example.test' }, coach)).status, 403);
  const other = kit.login('front_desk', ['eastmad']);
  assert.equal((await kit.api('GET', '/v1/first-classes/holds?locationId=eastmad', undefined, other)).json.holds.length, 0);
  assert.equal((await kit.api('POST', '/v1/first-classes/holds', { locationId: 'eastmad', email: 'dana@example.test', clear: true }, other)).status, 404);
  const missing = await kit.api('POST', '/v1/first-classes/holds', { locationId: 'verona', email: 'nobody@example.test', clear: true }, desk);
  assert.equal(missing.status, 404);
  const cleared = await kit.api('POST', '/v1/first-classes/holds', { locationId: 'verona', email: 'dana@example.test', clear: true }, desk);
  assert.equal(cleared.status, 200, cleared.text);
  assert.equal(cleared.json.cleared, 1);
  const again = await kit.api('POST', '/v1/first-classes/holds', { locationId: 'verona', email: 'dana@example.test', clear: true }, desk);
  assert.equal(again.json.cleared, 0);
  assert.equal(await kit.count(`first_class_followup_holds where cleared_at is null`), 0);
});

test('hold routes stay closed while the switch is off', async () => {
  await booked();
  const desk = kit.login('front_desk');
  assert.equal((await kit.api('POST', '/v1/first-classes/holds', { locationId: 'verona', email: 'dana@example.test' }, desk)).status, 409);
  assert.equal((await kit.api('GET', '/v1/first-classes/holds?locationId=verona', undefined, desk)).status, 409);
});

test('an owner can release automatic GymDesk suppression without restarting old messages', async () => {
  await on();
  approveAll();
  const { id, leadId } = await booked();
  await kit.pool.query(`update bookings set source = 'gymdesk_import', gymdesk_ref = $2 where id = $1`, [id, 'c'.repeat(64)]);
  await kit.pool.query(`update leads set source = 'gymdesk_lead' where id = $1`, [leadId]);
  const desk = kit.login('front_desk');
  assert.equal((await kit.api('POST', '/v1/first-classes/holds', { locationId: 'verona', email: 'dana@example.test', releaseAutomatic: true }, desk)).status, 403);
  const owner = kit.login('owner');
  const released = await kit.api('POST', '/v1/first-classes/holds', { locationId: 'verona', email: 'dana@example.test', releaseAutomatic: true }, owner);
  assert.equal(released.status, 200, released.text);
  await kit.api('POST', `/v1/first-classes/${id}/here`, {}, desk);
  assert.equal(await kit.count(`first_class_followup_journeys`), 1);
  const audit = await kit.one(`select detail::text as detail from audit_log where action = 'first_class_hold_release_auto' order by at desc limit 1`);
  assert.equal(String(audit.detail).includes('@'), false);
});

test('a follow-up text held overnight is dropped if the family enrolled', async () => {
  await on();
  const { id, leadId, classId } = await booked();
  await kit.pool.query(`update leads set text_consent_at = now() where id = $1`, [leadId]);
  const night = await noon(0, '22:00');
  await startedBefore(classId, night);
  const staff = { role: 'staff', platformRole: 'front_desk', email: 'desk@example.test', locationIds: ['verona'], familyIds: [], memberId: null } as never;
  await markFirstClass(kit.pool as never, staff, id, 'absent', {}, night, ENV, 'staff', deps());
  assert.equal(texts.length, 0);
  assert.equal(await kit.count(`outbound_message_log where status = 'deferred'`), 1);
  await kit.pool.query(`update leads set pipeline_status = 'converted', status = 'enrolled' where id = $1`, [leadId]);
  await afterLeadEnrolled(kit.pool as never, leadId);
  const morning = await noon(1, '09:00');
  await dropStaleTexts(kit.pool as never, (deps() as any).log, morning);
  await runFirstClassMessages(kit.pool as never, ENV, morning, deps());
  assert.equal(texts.length, 0);
  assert.equal((await kit.one(`select reason from outbound_message_log where channel = 'sms'`)).reason, 'out_of_date');
});

test('a bot mark starts the same follow-up as a staff mark', async () => {
  await on();
  await kit.pool.query(`update crm_feature_flags set enabled = true where key = 'bot_access'`);
  const owner = kit.login('owner');
  const made = await kit.api('POST', '/v1/owner/bots', {
    name: 'Desk helper', schools: ['verona'], scopes: ['first_class.attendance'],
  }, owner);
  assert.equal(made.status, 200, made.text);
  const { id } = await booked();
  const marked = await kit.api('POST', `/v1/bot/first-classes/${id}/here`, {}, made.json.token);
  assert.equal(marked.status, 200, marked.text);
  assert.equal((await kit.one(`select reported_by, outcome from first_class_followup_journeys where booking_id = $1`, [id])).reported_by, 'bot');
});
