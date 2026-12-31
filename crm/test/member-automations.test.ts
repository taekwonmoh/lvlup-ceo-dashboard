/** Automatic member messages. Invented people, fake senders, a local database. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { firstClassKit, SECRET, type Kit } from './first-class-kit.ts';
import { addDays } from '../src/class-access.ts';
import { chicagoToday } from '../src/dates.ts';
import { recordInbound } from '../src/inbound-match.ts';
import { noticeDepsFor } from '../src/member-notices.ts';
import { answerLink, handleMemberAnswer } from '../src/member-answers.ts';
import { canShare, GROUPS, MESSAGES, messageOf, plainText, samplesOf, TRACKS, wordsMark } from '../src/member-automation-words.ts';
import { applyRealProfileEdit } from '../src/profile-edit-apply.ts';
import { promoteMember, undoPromotion } from '../src/promote.ts';
import { withTx } from '../src/query.ts';
import { inSendingHours, loadPrices, loadStudents, planFamily, runMemberAutomations, STOP_WORDS, trackOf } from '../src/member-automations.ts';
import { replyNeedsPerson } from '../src/member-reply-kind.ts';
import { schoolForInboundEmail } from '../src/school-senders.ts';

let kit: Kit;
let mail: any[] = [];
let texts: any[] = [];
let broken = false;
/** Runs once, while an email is on its way out. */
let during: null | (() => Promise<unknown>) = null;
const ENV: Record<string, string> = {
  CRM_TOKEN_SECRET: SECRET, EMAIL_DELIVERY_ENABLED: '1', SMS_DELIVERY_ENABLED: '1', AUTOMATION_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live',
  RESEND_FROM_LVLUP: 'LVLUP <desk@send.example.test>', INBOUND_EMAIL_DOMAIN: 'reply.example.test', TWILIO_MESSAGING_SERVICE_SID: 'MG' + '0'.repeat(32), CRM_PUBLIC_BASE_URL: 'https://crm.example.test',
};
const deps = () => ({
  ...noticeDepsFor(kit.pool as never, ENV as never),
  emailSender: async (msg: any) => { if (broken) throw new Error('no'); const also = during; during = null; await also?.(); mail.push(msg); return { providerMessageId: 'm' + mail.length }; },
  smsSender: async (msg: any) => { texts.push(msg); return { providerMessageId: 't' + texts.length }; },
}) as never;

const TODAY = chicagoToday();
const noon = (day: string) => new Date(`${day}T18:30:00Z`);
/** One run at noon of that day. The log is written with the real clock, so it is moved to that day too. */
async function run(day = TODAY, env: Record<string, string> = ENV) {
  const out = await runMemberAutomations(kit.pool as never, env as never, noon(day), deps());
  await kit.pool.query(`update outbound_message_log set created_at = $1 where created_at <> date_trunc('minute', created_at)`, [noon(day).toISOString()]);
  return out;
}
const subjects = () => mail.map(row => row.subject);

before(async () => { kit = await firstClassKit('crm_member_automations'); });
after(async () => { await kit.pool.end(); });
beforeEach(async () => {
  mail = []; texts = []; broken = false; during = null;
  await kit.wipe();
  await kit.pool.query(`truncate newsletter_optouts, message_choices, notification_preferences, outbound_message_log, message_suppressions, inbound_messages, member_automation_sends, member_automation_tasks, member_automation_marks, checkins, member_rank_events, membership_members, memberships, members, guardian_families, guardians, families, plans cascade`);
  await kit.pool.query(`update crm_feature_flags set enabled = false where key = 'member_automations'`);
  await kit.pool.query(`update member_automation_settings set master_at = null, on_at = null, groups = '{}', gymdesk_off_at = null, version = 0`);
});

/** Everything on at one school since a number of days ago, and the school sells every kind of membership. */
async function on(ago = 200, groups: readonly string[] = GROUPS, school = 'verona') {
  await sells(school, 'Tiger Leaders', 'LVLUP Athlete Development Program', 'Legacy Training Team');
  const at = noon(addDays(TODAY, -ago)).toISOString();
  await kit.pool.query(`update crm_feature_flags set enabled = true where key = 'member_automations'`);
  await kit.pool.query(`update member_automation_settings set master_at = $1`, [at]);
  await kit.pool.query(`update member_automation_settings set on_at = $1, gymdesk_off_at = $1, groups = $2 where location_id = $3`,
    [at, JSON.stringify(Object.fromEntries(groups.map(key => [key, { on: true, at, words: wordsMark(key as never) }]))), school]);
}
async function sells(school: string, ...names: string[]) {
  for (const name of names) await kit.pool.query(`insert into plans (location_id, name, program, amount_cents, interval, offered) select $1, $2, 'taekwondo', 25000, 'every_4_weeks', true where not exists (select 1 from plans where location_id = $1 and name = $2)`, [school, name]);
}
type Who = { first?: string; age?: number; ago?: number; plan?: string; interval?: string; school?: string; family?: string; status?: string; email?: string; own?: string; texts?: boolean; program?: string; parent?: string };
let seq = 0;
async function family(over: { email?: string; parent?: string } = {}) {
  seq += 1;
  const id = (await kit.one(`insert into families default values returning id`)).id as string;
  const guardian = (await kit.one(`insert into guardians (email, first_name, last_name, phone) values ($1, $2, 'Example', $3) returning id`, [over.email || `dana${seq}@example.test`, over.parent || 'Dana', `+1608555${String(1000 + seq)}`])).id;
  await kit.pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [id, guardian]);
  return id;
}
async function student(who: Who = {}) {
  const school = who.school || 'verona';
  const familyId = who.family || await family({ email: who.email, parent: who.parent });
  const start = addDays(TODAY, -(who.ago ?? 0));
  const member = (await kit.one(
    `insert into members (family_id, location_id, first_name, last_name, birth_date, email, sms_opt_in, status, started_on) values ($1, $2, $3, 'Example', $4::date, $5, $6, 'active', $7::date) returning id`,
    [familyId, school, who.first || 'Mia', addDays(TODAY, -Math.round((who.age ?? 6) * 365.25) - 5), who.own || null, who.texts === true, start])).id as string;
  const name = who.plan || 'Standard (Black Belt Journey)';
  const interval = who.interval || 'every_4_weeks';
  const plan = (await kit.one(`select id from plans where location_id = $1 and name = $2 and interval::text = $3`, [school, name, interval]))?.id
    || (await kit.one(`insert into plans (location_id, name, program, amount_cents, interval, offered) values ($1, $2, $3, 20000, $4, true) returning id`, [school, name, who.program || 'taekwondo', interval])).id;
  const membership = (await kit.one(`insert into memberships (family_id, location_id, plan_id, started_on, anchor_on, status) values ($1, $2, $3, $4::date, $4::date, $5) returning id`, [familyId, school, plan, start, who.status || 'active'])).id;
  await kit.pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, member]);
  return { id: member, familyId, membership: String(membership), start };
}
async function came(member: string, days: number[], school = 'verona') {
  for (const ago of days) {
    const day = addDays(TODAY, -ago);
    const session = await kit.klass({ at: noon(day), school, open: false, title: 'Tigers' });
    await kit.pool.query(`insert into checkins (member_id, location_id, checked_in_at, checkin_on, source, class_session_id, dedupe_key) values ($1, $2, $3, $4::date, 'staff', $5, $6)`, [member, school, noon(day).toISOString(), day, session, `${member}${session}`]);
  }
}
async function belt(member: string, id: string, ago: number, source = 'staff') {
  await kit.pool.query(`insert into member_rank_events (member_id, rank_id, awarded_on, source) select $1, id, $3::date, $4 from ranks where canonical_id = $2`, [member, id, addDays(TODAY, -ago), source]);
}
const tasks = async (member: string) => (await kit.pool.query(`select kind from member_automation_tasks where member_id = $1 and status = 'open' order by kind`, [member])).rows.map(row => row.kind);

test('nothing goes while any switch is off, and nothing is written', async () => {
  await student();
  assert.deepEqual(await run(), { ran: false, why: 'off', sent: 0 });
  await on();
  for (const off of [`master_at = null`, `on_at = null`, `gymdesk_off_at = null`, `groups = '{}'`]) {
    await on();
    await kit.pool.query(`update member_automation_settings set ${off}`);
    assert.equal((await run()).sent, 0, off);
  }
  // Words nobody read do not go.
  await on();
  await kit.pool.query(`update member_automation_settings set groups = jsonb_set(groups, '{welcome,words}', '"old"')`);
  assert.equal((await run()).sent, 0);
  assert.equal(await kit.count('member_automation_sends'), 0);
  await on();
  assert.equal((await run(TODAY, { ...ENV, AUTOMATION_DELIVERY_ENABLED: '0' })).why, 'sending');
  assert.equal((await run(TODAY, { ...ENV, OUTBOUND_MODE: '' })).why, 'sending');
  assert.equal((await run(TODAY, { ...ENV, RESEND_FROM_LVLUP: '' })).sent, 0, 'no address to send from');
  assert.equal((await run()).sent, 1);
  assert.deepEqual(subjects(), ['Mia is officially part of the LVLUP family']);
  assert.match(mail[0].text, /^Hey Dana,/);
  assert.match(mail[0].text, /Stop these emails: https:\/\/crm\.example\.test\/v1\/unsubscribe/);
  assert.match(mail[0].html, /lvlupma\.com\/watch\?v=welcome"[^>]*>Watch our welcome video/);
});

test('the welcome goes once, even with two timers at the same time', async () => {
  await on();
  await student();
  await Promise.all([run(), run(), run()]);
  await run();
  assert.equal(mail.length, 1);
});

test('only from 10 in the morning to 7 at night, summer and winter', () => {
  assert.equal(inSendingHours(new Date('2027-01-05T15:59:00Z')), false);
  assert.equal(inSendingHours(new Date('2027-01-05T16:00:00Z')), true);
  assert.equal(inSendingHours(new Date('2027-01-06T01:00:00Z')), false);
  assert.equal(inSendingHours(new Date('2027-07-05T15:00:00Z')), true);
  assert.equal(inSendingHours(new Date('2027-07-06T00:00:00Z')), false);
});

test('somebody who joined before the switch gets nothing, and neither does somebody who came back', async () => {
  await on(5);
  await student({ ago: 7 });
  const back = await student({ first: 'Leo', ago: 1 });
  await kit.pool.query(`update members set started_on = current_date - 400 where id = $1`, [back.id]);
  assert.equal((await run()).sent, 0);
  await student({ first: 'Ava', ago: 2 });
  assert.equal((await run()).sent, 1);
});

test('the whole path of a Tiger who comes twice a week, one message a day and one check-in a week', async () => {
  await on();
  const mia = await student({ ago: 90 });
  await kit.pool.query(`insert into plans (location_id, name, program, amount_cents, interval, offered) values ('verona', 'Standard (Black Belt Journey) 6 months', 'taekwondo', 117000, 'every_6_months', true), ('verona', 'Standard (Black Belt Journey) a year', 'taekwondo', 221000, 'yearly', true)`);
  await came(mia.id, [89, 86, 82, 79, 75, 72, 68, 65, 61, 58, 54, 51, 47, 44, 40, 37, 33, 30, 26, 23, 19, 16]);
  const got: Array<[number, string]> = [];
  for (let day = 0; day <= 90; day += 1) { const had = mail.length; await run(addDays(mia.start, day)); if (mail.length > had) got.push([day, mail.at(-1).subject]); assert.ok(mail.length - had <= 1); }
  assert.deepEqual(got.map(row => row[0]).slice(0, 4), [0, 2, 4, 7]);
  const names = (await kit.pool.query(`select message_key, created_at from member_automation_sends order by created_at`)).rows;
  assert.deepEqual(names.map(row => row.message_key), ['welcome', 'guide', 'belts', 'week1', 'week2', 'week3', 'ask1', 'month1', 'tiger_leaders', 'classes10', 'month2', 'plan', 'ask2', 'month3'], JSON.stringify(got));
  const asks = names.filter(row => MESSAGES.find(def => def.key === row.message_key)?.checkin).map(row => +new Date(row.created_at));
  asks.slice(1).forEach((at, i) => assert.ok(at - asks[i] >= 7 * 86_400_000 - 4_000_000, 'a week between check-ins'));
  const plan = mail.find(row => /paying ahead/.test(row.subject));
  assert.match(plan.text, /Every 4 weeks: \$200\. No long plan\.\n- 6 months, paid once: \$1,170\. That is 10% less\.\n- 1 year, paid once: \$2,210\. That is 15% less\./);
  assert.ok((await tasks(mia.id)).includes('note'));
});

test('a price that is missing, doubled, or not lower makes a task and no message', async () => {
  await on(200, ['upgrades']);
  const mia = await student({ ago: 71, age: 9, first: 'Leo' });
  await came(mia.id, Array.from({ length: 17 }, (_, i) => 70 - i * 4));
  await run();
  assert.equal(mail.length, 0);
  assert.deepEqual(await tasks(mia.id), ['price']);
  await kit.pool.query(`insert into plans (location_id, name, program, amount_cents, interval, offered) values ('verona', 'Standard (Black Belt Journey) 6 months', 'taekwondo', 117000, 'every_6_months', true), ('verona', 'Standard (Black Belt Journey) a year', 'taekwondo', 260000, 'yearly', true)`);
  await run();
  assert.equal(mail.length, 0, 'a year costs the same');
  await kit.pool.query(`update plans set amount_cents = 221000 where interval::text = 'yearly'`);
  await run();
  assert.deepEqual(subjects(), ['Save by paying ahead for your membership']);
});

test('nothing on hold, canceled, past due, paused, unsubscribed, stopped, without an email, a guest, or at Go Ninja', async () => {
  await on();
  const make = async () => student({ ago: 0 });
  const cases: Array<[string, (row: Awaited<ReturnType<typeof student>>) => Promise<unknown>]> = [
    ['member hold', row => kit.pool.query(`update members set status = 'hold' where id = $1`, [row.id])],
    ['membership hold', row => kit.pool.query(`update memberships set status = 'hold' where id = $1`, [row.membership])],
    ['leaving', row => kit.pool.query(`update memberships set status = 'pending_cancel' where id = $1`, [row.membership])],
    ['canceled', row => kit.pool.query(`update memberships set status = 'cancelled' where id = $1`, [row.membership])],
    ['past due', row => kit.pool.query(`update memberships set status = 'past_due' where id = $1`, [row.membership])],
    ['trial', row => kit.pool.query(`update memberships set status = 'trial' where id = $1`, [row.membership])],
    ['paused', row => kit.pool.query(`insert into member_automation_marks (kind, family_id) values ('pause', $1)`, [row.familyId])],
    ['unsubscribed', row => kit.pool.query(`insert into message_suppressions (channel, address, reason) select 'email', g.email, 'email_unsubscribe' from guardians g join guardian_families f on f.guardian_id = g.id where f.family_id = $1`, [row.familyId])],
    ['STOP', row => kit.pool.query(`insert into message_suppressions (channel, address, reason) select 'sms', g.phone, 'sms_stop' from guardians g join guardian_families f on f.guardian_id = g.id where f.family_id = $1`, [row.familyId])],
    ['no email', row => kit.pool.query(`update guardians set email = '' where id in (select guardian_id from guardian_families where family_id = $1)`, [row.familyId])],
    ['guest', row => kit.pool.query(`delete from membership_members where member_id = $1`, [row.id])],
    ['no program', row => kit.pool.query(`update members set birth_date = null where id = $1`, [row.id])],
  ];
  for (const [name, change] of cases) {
    const row = await make();
    await change(row);
    await run();
    assert.equal(mail.length, 0, name);
  }
  await student({ school: 'goninjaW', plan: 'After School', program: 'goninja' });
  await student({ school: 'waunakee' }); // its own switch is off
  await run();
  assert.equal(mail.length, 0);
});

test('no to newsletters is a no to these too, however it was said. An address that bounced is not a no', async () => {
  await on();
  const address = `(select lower(g.email) from guardians g join guardian_families f on f.guardian_id = g.id where f.family_id = $1)`;
  const noes: Array<[string, string]> = [
    ['the link in an email', `insert into newsletter_optouts (email, reason) values (${address}, 'link')`],
    ['spam', `insert into newsletter_optouts (email, reason) values (${address}, 'spam')`],
    ['an emailed stop', `insert into newsletter_optouts (email, reason) values (${address}, 'reply')`],
    ['their own sign-in', `insert into message_choices (email, newsletters, updated_by) values (${address}, false, 'test')`],
    ['a form', `insert into notification_preferences (guardian_id, marketing, marketing_revoked_at) select guardian_id, false, now() from guardian_families where family_id = $1`],
  ];
  const seen = async (id: string) => (await loadStudents(kit.pool as never, ['verona'], TODAY, noon(TODAY), [id]))[0].stop;
  for (const [name, sql] of noes) {
    const row = await student({ ago: 0 });
    await kit.pool.query(sql, [row.familyId]);
    assert.equal(await seen(row.id), 'unsubscribed', name);
    await run();
    assert.equal(mail.length, 0, name);
  }
  assert.equal(await kit.count('member_automation_sends'), 0);

  // Their main email comes back: nothing to that address, and nobody is told that they asked to stop.
  const gone = await student({ ago: 0 });
  await kit.pool.query(`insert into message_suppressions (channel, address, reason) values ('email', ${address}, 'bounced')`, [gone.familyId]);
  assert.equal(await seen(gone.id), 'bounced');
  assert.match(STOP_WORDS.bounced, /come back/);
  // An old second address that bounced holds nothing back.
  const old = await student({ ago: 0, first: 'Noor' });
  await kit.pool.query(`update guardians set secondary_email = 'old.address@example.test' where id = (select guardian_id from guardian_families where family_id = $1)`, [old.familyId]);
  await kit.pool.query(`insert into message_suppressions (channel, address, reason) values ('email', 'old.address@example.test', 'bounced')`);
  await run();
  assert.deepEqual(subjects(), ['Noor is officially part of the LVLUP family']);
});

test('one family, one message a day: also after a first-class follow-up, and two children share one email', async () => {
  await on();
  const mia = await student({ first: 'Mia' });
  await student({ first: 'Leo', family: mia.familyId, age: 6.5 });
  await kit.pool.query(`insert into outbound_message_log (kind, channel, location_id, status, idempotency_key, payload, preview, created_at) select 'automation', 'email', 'verona', 'sent', 'x', jsonb_build_object('to', g.email), '', $2 from guardians g join guardian_families f on f.guardian_id = g.id where f.family_id = $1`, [mia.familyId, noon(TODAY).toISOString()]);
  await run();
  assert.equal(mail.length, 0);
  await kit.pool.query(`delete from outbound_message_log`);
  await run(); await run();
  assert.equal(mail.length, 1);
  assert.match(mail[0].subject, /^(Mia and Leo|Leo and Mia) are officially part of the LVLUP family$/);
  assert.equal(await kit.count('member_automation_sends'), 2);
  // Not the same program: each their own, on different days, and the guide only once.
  const ava = await student({ first: 'Ava', age: 3.8, plan: 'Mini Tigers' });
  await student({ first: 'Noah', age: 9, family: ava.familyId });
  await run();
  assert.equal(mail.length, 2);
  await run(addDays(TODAY, 1));
  assert.equal(mail.filter(row => /officially/.test(row.subject)).length, 3);
});

test('a reply stops the family and tells the lead. Keep going starts it again', async () => {
  await on();
  const mia = await student({ ago: 2, email: 'dana@example.test' });
  await run();
  assert.equal(mail.length, 1);
  await recordInbound(kit.pool as never, { channel: 'email', from: 'Dana@example.test', body: 'Can we move class?', providerMessageId: 'p1', keyword: null });
  await run(addDays(TODAY, 2)); await run(addDays(TODAY, 3));
  assert.equal(mail.length, 1);
  const lead = kit.login('school_lead', ['verona']);
  const list = await kit.api('GET', '/v1/member-automations/tasks', undefined, lead);
  const task = list.json.tasks.find((row: any) => row.kind === 'replied');
  assert.ok(task, list.text);
  assert.equal(task.urgent, true);
  assert.equal((await kit.api('POST', `/v1/member-automations/tasks/${task.id}`, { action: 'keep_going' }, lead)).status, 200);
  await kit.pool.query(`update member_automation_marks set cleared_at = cleared_at + interval '1 minute'`);
  await run(addDays(TODAY, 3));
  assert.equal(mail.length, 2);
  assert.equal((await tasks(mia.id)).includes('replied'), false);
});

test('a quiet first week: other words, a text only with a yes on record, and a call for staff', async () => {
  await on(200, ['checkins']);
  const mia = await student({ ago: 7, texts: true });
  await student({ first: 'Leo', ago: 7 });
  await run();
  assert.equal(texts.length, 1);
  assert.match(texts[0].body || texts[0].text, /^Hi Dana, this is LVLUP Verona\. We wanted to check in on Mia's first week\./);
  assert.deepEqual(subjects(), ['How did the first week go?']);
  await run(addDays(TODAY, 1));
  assert.deepEqual(await tasks(mia.id), ['week1']);
});

test('sparring gear: after Yellow Belt, only for a belt after the switch, and it stops when they have it', async () => {
  await on(200, ['gear']);
  const leo = await student({ first: 'Leo', age: 9, ago: 150 });
  await belt(leo.id, 'songahm.yellow', 1, 'gymdesk_import');
  await run();
  assert.equal(mail.length, 0, 'an import is not a promotion');
  await belt(leo.id, 'songahm.orange', 60);
  await kit.pool.query(`delete from member_rank_events where source = 'gymdesk_import'`);
  await belt(leo.id, 'songahm.yellow', 0, 'gymdesk_refresh');
  await kit.pool.query(`insert into pro_shop_items (name, active) values ('LVLUP Sparring Gear Package', true)`).catch(() => undefined);
  await run();
  assert.equal(mail.length, 0, 'the first gear email waits 28 days');
  assert.deepEqual(await tasks(leo.id), ['gear']);
  await run(addDays(TODAY, 28));
  assert.deepEqual(subjects(), ['Yellow Belt! Time to order sparring gear']);
  await run(addDays(TODAY, 38));
  assert.equal(mail.at(-1).subject, 'Has Leo been sized for sparring gear?');
  const lead = kit.login('school_lead', ['verona']);
  assert.equal((await kit.api('POST', '/v1/member-automations/gear', { memberId: leo.id, on: true }, lead)).status, 200);
  await run(addDays(TODAY, 48));
  assert.equal(mail.length, 2);
  await kit.pool.query(`truncate member_automation_marks`);
  await kit.pool.query(`insert into retail_purchases (member_id, family_id, location_id, description, sold_on, amount_cents) values ($1, $2, 'verona', 'Sparring Gear Set', current_date, 100)`, [leo.id, leo.familyId]);
  await run(addDays(TODAY, 48));
  assert.equal(mail.length, 2, 'they bought it');
});

test('upgrades: never to a student who has it, never after “Not yet”, and Legacy never sends', async () => {
  await on(200, ['upgrades']);
  const tiger = await student({ ago: 33 });
  const team = await student({ first: 'Ava', ago: 33, plan: 'Tiger Leaders Team' });
  const wait = await student({ first: 'Noah', ago: 30 });
  for (const one of [tiger, team, wait]) await came(one.id, [28, 25, 21, 18]);
  await run();
  assert.deepEqual(subjects(), ['An invitation for Mia: Tiger Leaders']);
  assert.deepEqual(await tasks(team.id), []);
  const lead = kit.login('school_lead', ['verona']);
  const list = (await kit.api('GET', '/v1/member-automations/tasks?locationId=verona', undefined, lead)).json.tasks;
  const ask = list.find((row: any) => row.memberId === wait.id);
  assert.equal((await kit.api('POST', `/v1/member-automations/tasks/${ask.id}`, { action: 'skip' }, lead)).status, 200);
  await run(addDays(TODAY, 4));
  assert.equal(mail.length, 1);
  const leo = await student({ first: 'Leo', age: 10, ago: 190 });
  await belt(leo.id, 'songahm.yellow', 5);
  const adult = await student({ first: 'Sam', parent: 'Sam', age: 30, ago: 190, own: 'sam@example.test' });
  await belt(adult.id, 'songahm.yellow', 5);
  const adp = await student({ first: 'Max', age: 12, ago: 190, plan: 'LVLUP Athlete Development Program' });
  await belt(adp.id, 'songahm.yellow', 5);
  await belt(adp.id, 'songahm.green_recommended', 2);
  mail = [];
  await run();
  assert.deepEqual(subjects().sort(), ['An invitation for Leo: Athlete Development Program', 'An invitation: Athlete Development Program']);
  assert.deepEqual(await tasks(adp.id), []);
  assert.equal(MESSAGES.some(def => def.key === 'legacy'), false);
  await kit.pool.query(`insert into member_automation_tasks (member_id, location_id, kind, occurrence, title, detail) values ($1, 'verona', 'legacy', $2::date, 'Should Max hear about Legacy?', 'leftover')`, [adp.id, addDays(TODAY, -2)]);
  await kit.pool.query(`insert into member_automation_marks (kind, member_id, message_key) values ('yes', $1, 'legacy')`, [adp.id]);
  await run();
  assert.equal(mail.some(row => /Legacy/.test(row.subject)), false);
  assert.equal((await kit.api('GET', '/v1/member-automations/tasks', undefined, lead)).json.tasks.some((row: any) => row.kind === 'legacy'), false);
});

test('“Not so good” is on Today at once, and opening the link alone answers nothing', async () => {
  await on(200, ['question']);
  const mia = await student({ ago: 23 });
  await run();
  assert.equal(mail[0].subject, 'How is LVLUP going for Mia?');
  const send = await kit.one(`select id from member_automation_sends`);
  const link = new URL(answerLink(ENV, send.id, 'not_great'));
  assert.ok(mail[0].text.includes(link.href));
  const { handleWorkerRequest } = await import('../worker/src/app.ts');
  const ask = (init?: RequestInit, search = link.search) => handleWorkerRequest(new Request(`https://crm.test${link.pathname}${search}`, init), kit.env({ CRM_PUBLIC_BASE_URL: ENV.CRM_PUBLIC_BASE_URL }), undefined, { pool: kit.pool });
  const page = await ask();
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') || '', /text\/html/);
  assert.match(await page.text(), /value="not_great" required checked/);
  assert.equal((await kit.one(`select answer from member_automation_sends`)).answer, null);
  const said = await ask({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'answer=not_great&words=Too+loud+%3Cb%3E' });
  assert.equal(said.status, 200);
  assert.deepEqual(await tasks(mia.id), ['answer_ask1']);
  assert.match((await kit.one(`select detail from member_automation_tasks`)).detail, /Too loud <b>/);
  assert.equal((await ask(undefined, link.search.replace(send.id, '00000000-0000-4000-8000-000000000000'))).status, 404);
});

test('a message the email company refused is not sent twice, and the lead hears about it', async () => {
  await on();
  const mia = await student({ ago: 0 });
  broken = true;
  await run();
  broken = false;
  await run();
  assert.equal(mail.length, 0);
  assert.ok((await tasks(mia.id)).includes('failed_welcome'));
});

test('the settings: only the owner, words read first, GymDesk off first, and each change is in the history', async () => {
  const owner = kit.login('owner');
  const lead = kit.login('school_lead', ['verona']);
  const path = '/v1/member-automations/settings/verona';
  const patch = (body: any, who = owner) => kit.api('PATCH', path, body, who, { env: ENV });
  const got = await kit.api('GET', path, undefined, lead, { env: ENV });
  assert.equal(got.status, 200, got.text);
  assert.equal(got.json.canChange, false);
  assert.equal(got.json.master.on, false);
  assert.equal((await patch({ version: 0, master: true }, lead)).status, 403);
  assert.equal((await kit.api('GET', path, undefined, kit.login('front_desk'))).status, 403);
  assert.equal((await kit.api('GET', path, undefined, kit.login('school_lead', ['waunakee']))).status, 404);
  assert.equal((await kit.api('GET', '/v1/member-automations/settings/goninjaW', undefined, owner)).status, 404);
  assert.equal((await patch({ version: 0, on: true })).json.error.code, 'gymdesk_on');
  assert.equal((await patch({ version: 0, groups: { gear: true } })).json.error.code, 'not_read');
  let row = (await patch({ version: 0, master: true })).json;
  assert.equal(row.master.on, true);
  assert.equal((await patch({ version: 0, master: false })).json.error.code, 'changed');
  row = (await patch({ version: row.version, gymdeskOff: true })).json;
  assert.equal((await kit.api('PATCH', path, { version: row.version, on: true }, owner)).json.error.code, 'no_sender');
  row = (await patch({ version: row.version, on: true })).json;
  row = (await patch({ version: row.version, groups: { gear: true }, read: true })).json;
  assert.equal(row.groups.find((one: any) => one.key === 'gear').on, true);
  const at = row.groups.find((one: any) => one.key === 'gear').at;
  await kit.pool.query(`update member_automation_settings set groups = jsonb_set(groups, '{gear,words}', '"old"') where location_id = 'verona'`);
  assert.equal((await kit.api('GET', path, undefined, owner)).json.groups.find((one: any) => one.key === 'gear').changed, true);
  row = (await patch({ version: row.version, groups: { gear: true }, read: true })).json;
  assert.deepEqual([row.groups.find((one: any) => one.key === 'gear').changed, row.groups.find((one: any) => one.key === 'gear').at], [false, at]);
  assert.ok(await kit.count(`school_settings_history where section = 'automations'`) >= 4);
});

test('the list of the next 14 days is what the sender then does', async () => {
  await on();
  const mia = await student({ ago: 5 });
  await came(mia.id, [4, 2]);
  await student({ first: 'Leo', age: 9, ago: 0 });
  const held = await student({ first: 'Ava', ago: 1 });
  await kit.pool.query(`update members set status = 'hold' where id = $1`, [held.id]);
  const lead = kit.login('school_lead', ['verona']);
  const { handleMemberAutomations } = await import('../src/member-automations-desk.ts');
  const actor = { role: 'staff', platformRole: 'school_lead', email: 'lead@example.test', locationIds: ['verona'], familyIds: [], memberId: null } as never;
  const list: any = (await handleMemberAutomations({ method: 'GET', parts: ['v1', 'member-automations', 'preview', 'verona'], search: new URLSearchParams(), actor, body: {}, pool: kit.pool as never, env: ENV as never, now: noon(TODAY) })).body;
  assert.equal(await kit.count('member_automation_sends'), 0, 'a list sends nothing');
  assert.deepEqual(list.stopped.map((row: any) => [row.name, row.why]), [['Ava Example', 'On hold']]);
  for (let day = 0; day < 14; day += 1) await run(addDays(TODAY, day));
  const sent = (await kit.pool.query(`select (s.created_at at time zone 'America/Chicago')::date::text as day, m.first_name, s.message_key from member_automation_sends s join members m on m.id = s.member_id order by 1, 2`)).rows.map(row => [row.day, `${row.first_name} Example`, row.message_key]);
  assert.deepEqual(list.rows.filter((row: any) => !row.maybe).map((row: any) => [row.day, row.name, row.key]), sent.filter(row => row[2] !== 'book'));
  // Off: the owner can still see how it would have been.
  await kit.pool.query(`update crm_feature_flags set enabled = false where key = 'member_automations'`);
  await kit.pool.query(`truncate member_automation_sends`);
  assert.equal((await kit.api('GET', '/v1/member-automations/preview/verona', undefined, lead)).json.on, false);
  const pretend = (await kit.api('GET', '/v1/member-automations/preview/verona?since=90', undefined, lead)).json;
  assert.ok(pretend.pretend && pretend.rows.length >= 4, JSON.stringify(pretend.rows));
  assert.equal((await kit.api('POST', '/v1/member-automations/pause', { memberId: mia.id, on: true }, lead)).status, 200);
  assert.equal((await kit.api('GET', '/v1/member-automations/preview/verona?since=90', undefined, lead)).json.rows.some((row: any) => row.name === 'Mia Example'), false);
  assert.equal((await kit.api('POST', '/v1/member-automations/pause', { memberId: mia.id, on: false }, kit.login('school_lead', ['waunakee']))).status, 404);
});

// --- found in the check of Dec 28 ------------------------------------------------------------

const LEAD = { role: 'staff', platformRole: 'school_lead', email: 'lead@example.test', locationIds: ['verona', 'waunakee', 'deforest'], familyIds: [], memberId: null } as never;
async function list(school = 'verona', now = noon(TODAY), since = 0): Promise<any> {
  const { handleMemberAutomations } = await import('../src/member-automations-desk.ts');
  return (await handleMemberAutomations({ method: 'GET', parts: ['v1', 'member-automations', 'preview', school], search: new URLSearchParams(since ? { since: String(since) } : {}), actor: LEAD, body: {}, pool: kit.pool as never, env: ENV as never, now })).body;
}
const runs = async (from: number, to: number) => { for (let day = from; day <= to; day += 1) await run(addDays(TODAY, day)); };
const oneOfEach = () => assert.deepEqual(subjects().filter((row, at, all) => all.indexOf(row) !== at), [], 'nothing twice');

test('a corrected first day, or a membership made again, starts nothing over', async () => {
  await on();
  const mia = await student({ ago: 2 });
  await runs(-2, 0);
  assert.equal(mail.length, 3);
  await kit.pool.query(`update memberships set started_on = started_on + 1 where id = $1`, [mia.membership]);
  await runs(1, 3);
  oneOfEach();
  await kit.pool.query(`update memberships set status = 'cancelled' where id = $1`, [mia.membership]);
  const again = (await kit.one(`insert into memberships (family_id, location_id, plan_id, started_on, anchor_on, status) select family_id, location_id, plan_id, $2::date, $2::date, 'active' from memberships where id = $1 returning id`, [mia.membership, addDays(TODAY, -3)])).id;
  await kit.pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [again, mia.id]);
  await runs(4, 6);
  oneOfEach();
  assert.equal(await kit.count(`member_automation_tasks where kind = 'start'`), 1);
});

test('one Yellow Belt written down twice sends the gear and ADP messages once', async () => {
  await on(200, ['gear', 'upgrades']);
  const leo = await student({ first: 'Leo', age: 9, ago: 150 });
  await belt(leo.id, 'songahm.orange', 60);
  await belt(leo.id, 'songahm.yellow', 4, 'testing');
  await runs(-3, -3);
  await belt(leo.id, 'songahm.yellow', 2, 'gymdesk_refresh');
  await runs(-2, 24);
  assert.deepEqual(subjects(), ['An invitation for Leo: Athlete Development Program', 'Yellow Belt! Time to order sparring gear']);
  // Taken back and given again on another day.
  mail = [];
  const owner = { role: 'admin', platformRole: 'owner', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null } as never;
  const max = await student({ first: 'Max', age: 10, ago: 150 });
  const give = (ago: number, sourceRef: string) => withTx(kit.pool as never, db => promoteMember(db, owner, { memberId: max.id, canonicalId: 'songahm.yellow', awardedOn: addDays(TODAY, -ago), source: 'staff', sourceRef }));
  await give(5, 'one');
  await runs(-4, 23);
  assert.equal(mail.filter(row => /Max|Yellow/.test(row.subject)).length, 2);
  await withTx(kit.pool as never, db => undoPromotion(db, owner, max.id, 'one'));
  await give(0, 'two');
  await runs(1, 28);
  assert.equal(mail.filter(row => /^Yellow Belt!/.test(row.subject)).length, 1);
  assert.equal(mail.filter(row => /invitation for Max/.test(row.subject)).length, 1);
  assert.deepEqual((await kit.pool.query(`select kind, count(*)::int as n from member_automation_tasks where member_id = $1 group by 1 order by 1`, [max.id])).rows, [{ kind: 'adp', n: 1 }, { kind: 'gear', n: 1 }]);
});

test('a belt GymDesk writes with an earlier day does not hide the one the school gave', async () => {
  await on(200, ['gear']);
  const leo = await student({ first: 'Leo', age: 9, ago: 150 });
  await belt(leo.id, 'songahm.yellow', 28, 'testing');
  await belt(leo.id, 'songahm.yellow', 30, 'gymdesk_refresh');
  await run();
  assert.deepEqual(subjects(), ['Yellow Belt! Time to order sparring gear']);
});

test('a belt moved down, or typed for an old member, is no promotion', async () => {
  await on(200, ['gear', 'upgrades']);
  const type = (memberId: string, rank: string) => applyRealProfileEdit({ pool: kit.pool as never, actor: LEAD, env: { PROFILE_EDIT_ENABLED: '1' }, body: { memberId, patch: { rank } } });
  const max = await student({ first: 'Max', age: 12, ago: 500 });
  await belt(max.id, 'songahm.camo_recommended', 100);
  const noah = await student({ first: 'Noah', age: 12, ago: 700 });
  await kit.pool.query(`update members set program_label = 'Taekwondo'`);
  for (const one of [max, noah]) await type(one.id, 'Yellow');
  assert.equal(await kit.count(`member_rank_events where source_ref like 'profile:%'`), 2, 'both are typed');
  await runs(1, 5);
  assert.deepEqual(subjects(), []);
  assert.deepEqual([...await tasks(max.id), ...await tasks(noah.id)], []);
  // With a lower belt on record it is a real step up.
  const ava = await student({ first: 'Ava', age: 12, ago: 150 });
  await belt(ava.id, 'songahm.orange', 60);
  await type(ava.id, 'Yellow');
  await run(addDays(TODAY, 28));
  assert.deepEqual(subjects(), ['Yellow Belt! Time to order sparring gear']);
});

test('Legacy never sends, even after a Green Belt and a leftover yes', async () => {
  await on(200, ['upgrades']);
  const max = await student({ first: 'Max', age: 12, ago: 190, plan: 'LVLUP Athlete Development Program' });
  await belt(max.id, 'songahm.green_recommended', 2);
  await kit.pool.query(`insert into member_automation_marks (kind, member_id, message_key) values ('yes', $1, 'legacy')`, [max.id]);
  await run();
  await belt(max.id, 'songahm.purple_recommended', 0);
  await run();
  assert.equal(mail.length, 0);
  assert.equal(await kit.count(`member_automation_sends where message_key = 'legacy'`), 0);
  assert.equal(await kit.count(`member_automation_tasks where kind = 'legacy' and status = 'open'`), 0);
});

test('“Not so good” pauses the family until staff tap “Keep going”', async () => {
  await on(200, ['question', 'checkins']);
  const mia = await student({ ago: 23 });
  await came(mia.id, [22, 20, 18, 15, 13, 11, 8, 5]);
  await runs(0, 1);
  const send = await kit.one(`select id, created_at from member_automation_sends where message_key = 'ask1'`);
  const search = new URL(answerLink(ENV, send.id, 'not_great')).searchParams;
  await handleMemberAnswer({ method: 'POST', search, rawBody: async () => 'answer=not_great&words=We+want+to+quit', clientIp: '', pool: kit.pool as never, env: ENV });
  const before = mail.length;
  await runs(7, 9);
  assert.equal(mail.length, before);
  assert.equal((await list()).stopped[0].why, 'Said “Not so good”. A person calls now');
  const lead = kit.login('school_lead', ['verona']);
  const task = (await kit.api('GET', '/v1/member-automations/tasks', undefined, lead)).json.tasks.find((row: any) => row.kind === 'answer_ask1');
  assert.deepEqual(task.buttons, [['keep_going', 'Keep going']]);
  assert.equal((await kit.api('POST', `/v1/member-automations/tasks/${task.id}`, { action: 'keep_going' }, lead)).status, 200);
  await run(addDays(TODAY, 10));
  assert.equal(mail.length, before + 1);
  assert.match(mail.at(-1).subject, /first month at LVLUP/);
});

test('a hold or a cancellation that waits for an answer stops the family', async () => {
  await on();
  const mia = await student();
  const ask = (await kit.one(`insert into hold_cancel_requests (kind, membership_id, location_id, received_on, earliest_completion_on) values ('cancel', $1, 'verona', $2::date, $3::date) returning id`, [mia.membership, TODAY, addDays(TODAY, 30)])).id;
  await run();
  assert.equal(mail.length, 0);
  assert.deepEqual((await list()).stopped.map((row: any) => row.why), ['Asked for a hold or to cancel. Answer that first']);
  await kit.pool.query(`update hold_cancel_requests set status = 'denied' where id = $1`, [ask]);
  await kit.pool.query(`insert into holds (membership_id, start_on, end_on, reason, status) values ($1, $2::date, $3::date, 'travel', 'requested')`, [mia.membership, addDays(TODAY, 9), addDays(TODAY, 50)]);
  await run();
  assert.equal(mail.length, 0);
  await kit.pool.query(`update holds set status = 'denied'`);
  await run();
  assert.equal(mail.length, 1);
});

test('a plan with the word Trial in its name is not a membership yet', async () => {
  await on();
  const mia = await student({ plan: '30-Day Trial', ago: 3 });
  await run();
  assert.equal(mail.length, 0);
  // The path starts on the day of the real one.
  const plan = (await kit.one(`insert into plans (location_id, name, program, amount_cents, interval, offered) values ('verona', 'Standard (Black Belt Journey)', 'taekwondo', 20000, 'every_4_weeks', true) returning id`)).id;
  const real = (await kit.one(`insert into memberships (family_id, location_id, plan_id, started_on, anchor_on, status) values ($1, 'verona', $2, $3::date, $3::date, 'active') returning id`, [mia.familyId, plan, TODAY])).id;
  await kit.pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [real, mia.id]);
  await run();
  assert.deepEqual(subjects(), ['Mia is officially part of the LVLUP family']);
});

test('one email on two family records gets one message a day, also with a second timer or a crash', async () => {
  await on();
  const mia = await student({ email: 'shared@example.test' });
  const other = (await kit.one(`insert into families default values returning id`)).id;
  await kit.pool.query(`insert into guardian_families (family_id, guardian_id, role) select $1, guardian_id, 'payer' from guardian_families where family_id = $2`, [other, mia.familyId]);
  await student({ first: 'Leo', age: 9, family: other });
  during = () => run();
  await run();
  assert.equal(mail.length, 1);
  // It stopped in the middle: the row is there, the log is not.
  mail = [];
  await kit.pool.query(`truncate member_automation_sends, outbound_message_log`);
  await kit.pool.query(`insert into member_automation_sends (member_id, family_id, location_id, message_key, occurrence, channel, sent_to, created_at) values ($1, $2, 'verona', 'welcome', $3::date, 'email', 'Shared@example.test', $4)`, [mia.id, mia.familyId, TODAY, noon(TODAY).toISOString()]);
  await run();
  assert.equal(mail.length, 0);
  await run(addDays(TODAY, 1));
  assert.deepEqual(subjects(), ['Leo is officially part of the LVLUP family']);
});

test('a message that stopped in the middle is closed after 15 minutes, and the lead hears about it', async () => {
  await on();
  const mia = await student();
  const claim = async (minutes: number) => {
    const to = (await kit.one(`select g.email from guardians g join guardian_families f on f.guardian_id = g.id where f.family_id = $1`, [mia.familyId])).email;
    return kit.pool.query(`insert into member_automation_sends (member_id, family_id, location_id, message_key, occurrence, channel, sent_to, created_at) values ($1, $2, 'verona', 'welcome', $3::date, 'email', $5, $4) on conflict do nothing`, [mia.id, mia.familyId, TODAY, new Date(noon(TODAY).getTime() - minutes * 60_000).toISOString(), to]);
  };
  await claim(14);
  await run();
  assert.equal((await kit.one(`select status from member_automation_sends`)).status, 'sending');
  await kit.pool.query(`truncate member_automation_sends`);
  await claim(16);
  await run();
  assert.deepEqual(await kit.one(`select status, reason from member_automation_sends`), { status: 'failed', reason: 'unknown' });
  assert.match((await kit.one(`select title from member_automation_tasks where kind = 'failed_welcome'`)).title, /^We do not know if a message to Mia Example’s family went$/);
  assert.equal((await list()).sent[0].status, 'unknown');
  await runs(1, 3);
  assert.equal(subjects().some(row => /officially/.test(row)), false);
});

test('a sign-up link a person texted does not hold back the welcome', async () => {
  await on();
  const mia = await student();
  await kit.pool.query(`insert into outbound_message_log (kind, channel, location_id, status, idempotency_key, payload, preview, member_id, created_at) values ('automation', 'sms', 'verona', 'sent', 'enroll-link:abc123:1', '{"to": "+16085550199"}', '', $1, $2)`, [mia.id, noon(TODAY).toISOString()]);
  await run();
  assert.equal(mail.length, 1);
});

test('a brother at another school does not wait for days, and gets the guides of his own program', async () => {
  await on();
  await on(200, GROUPS, 'waunakee');
  const mia = await student();
  const leo = await student({ first: 'Leo', age: 9, family: mia.familyId, school: 'waunakee' });
  const promised = [...(await list()).rows, ...(await list('waunakee')).rows].filter((row: any) => !row.maybe).map((row: any) => `${row.day} ${row.name} ${row.key}`).sort();
  await runs(0, 13);
  const got = (await kit.pool.query(`select member_id::text as id, message_key, (created_at at time zone 'America/Chicago')::date::text as day from member_automation_sends order by created_at`)).rows;
  const day = (id: string, key: string) => got.find(row => row.id === id && row.message_key === key)?.day;
  assert.deepEqual([day(mia.id, 'welcome'), day(leo.id, 'welcome')].sort(), [TODAY, addDays(TODAY, 1)]);
  for (const one of [mia, leo]) for (const key of ['guide', 'belts']) assert.ok(day(one.id, key), key);
  assert.equal(new Set(got.map(row => row.day)).size, got.length, 'one a day');
  assert.match(mail.find(row => /^Leo is officially/.test(row.subject)).text, /LVLUP Waunakee/);
  const sent = got.map(row => `${row.day} ${row.id === mia.id ? 'Mia' : 'Leo'} Example ${row.message_key}`);
  assert.deepEqual(promised.filter(row => !sent.includes(row)), [], 'the two lists keep their word');
});

test('no text sender at the school: the email goes', async () => {
  await on(200, ['checkins']);
  await student({ ago: 7, texts: true });
  await run(TODAY, { ...ENV, TWILIO_MESSAGING_SERVICE_SID: '' });
  assert.equal(texts.length, 0);
  assert.deepEqual(subjects(), ['How did the first week go?']);
});

test('an invitation goes only where the school sells it, and Tiger Leaders never at DeForest', async () => {
  await on(200, ['upgrades'], 'deforest');
  const kai = await student({ first: 'Kai', ago: 27, school: 'deforest', plan: '2027 Standard (Black Belt Journey)' });
  await runs(0, 8);
  assert.deepEqual([subjects(), await tasks(kai.id)], [[], []]);
  await on(200, ['upgrades']);
  await kit.pool.query(`update plans set offered = false where location_id = 'verona'`);
  const mia = await student({ ago: 27 });
  await came(kai.id, [25, 22, 18, 15], 'deforest');
  await came(mia.id, [25, 22, 18, 15]);
  const leo = await student({ first: 'Leo', age: 9, ago: 150 });
  await belt(leo.id, 'songahm.yellow', 1);
  await runs(0, 8);
  assert.deepEqual([subjects(), await tasks(mia.id), await tasks(leo.id)], [[], [], []]);
  const owner = kit.login('owner');
  const off = (await kit.api('GET', '/v1/member-automations/settings/deforest', undefined, owner)).json.groups.flatMap((group: any) => group.messages).filter((row: any) => row.off).map((row: any) => row.key);
  assert.deepEqual(off, ['tiger_leaders']);
  assert.match((await kit.api('GET', '/v1/member-automations/words/deforest/tiger_leaders', undefined, owner)).json.missing, /not offered at this school/);
});

test('the owner reads only the programs of that school', async () => {
  await on(200, GROUPS, 'deforest');
  await student({ school: 'deforest' });
  await student({ school: 'waunakee', plan: 'LVLUP Fitboxing : Unlimited', age: 35 });
  await student({ school: 'waunakee', plan: '2027 Mini-Tigers', age: 4 });
  const about = async (school: string) => (await kit.api('GET', `/v1/member-automations/words/${school}/guide`, undefined, kit.login('owner'))).json.samples.map((row: any) => row.about).join('|');
  assert.doesNotMatch(await about('deforest'), /Mini Tigers|Fitboxing/);
  assert.match(await about('deforest'), /Beginners.*Tigers.*Adult/);
  assert.match(await about('waunakee'), /Mini Tigers.*Fitboxing/);
});

test('a grown-up is never written to as somebody’s child', async () => {
  await on();
  const rob = await student({ first: 'Robert', parent: 'Robert', age: 41 });
  await kit.pool.query(`update members set preferred_name = 'Rob' where id = $1`, [rob.id]);
  await run();
  assert.match(mail[0].text, /^Hey Rob,\n\nIt's official: you're part of LVLUP Verona/);
  // No birth date, and the student is the one who pays.
  const sam = await student({ first: 'Sam', parent: 'Sam', own: 'sam@example.test' });
  await kit.pool.query(`update members set birth_date = null where id = $1`, [sam.id]);
  await belt(sam.id, 'songahm.white', 0);
  await run();
  assert.equal(mail.length, 1);
  assert.deepEqual((await list()).stopped.map((row: any) => row.why), ['Add the birth date']);
  // The email on the student is the parent's.
  await student({ first: 'Eli', age: 19, email: 'parent@example.test', own: 'Parent@example.test' });
  await run();
  assert.equal(mail.at(-1).subject, 'Eli is officially part of the LVLUP family');
  assert.match(mail.at(-1).text, /^Hey Dana,/);
});

test('Fitboxing has no belt words for a partner who pays, and a teenager’s parent reads it', async () => {
  await on();
  await student({ first: 'Kim', age: 35, ago: 84, plan: 'LVLUP Fitboxing : Unlimited' });
  await student({ first: 'Eli', age: 15, plan: 'LVLUP Fitboxing : Unlimited', own: 'eli@example.test' });
  await run();
  const [kim, eli] = [mail.find(row => /Kim/.test(row.subject)), mail.find(row => /Eli/.test(row.subject))];
  assert.doesNotMatch(kim.text, /belt|stripe|bow/i);
  assert.match(eli.text, /^Hey Dana,/);
  for (const def of MESSAGES.filter(row => !row.tracks && !['belts', 'plan'].includes(row.key))) for (const adult of [true, false]) {
    const said = plainText(def.mail({ school: 'waunakee', parent: 'Dana', name: 'Kim', adult, track: 'fitboxing', week: null, classes: def.classes || 9 }), 'waunakee');
    assert.doesNotMatch(said, /\bbelts?\b|stripe|\bbow|\bmat\b|undefined/i, def.key);
  }
});

test('Mini Tigers on one class a week are not behind, and no number is written for a plan nobody knows', async () => {
  await on(200, ['checkins']);
  const ava = await student({ first: 'Ava', age: 4, ago: 7, plan: '2027 Mini-Tigers' });
  await came(ava.id, [5]);
  await runs(0, 1);
  assert.deepEqual(subjects(), ['Week 1 done!']);
  assert.deepEqual(await tasks(ava.id), []);
  mail = [];
  const bea = await student({ first: 'Bea', age: 4, ago: 30, plan: '2027 Mini-Tigers' });
  await came(bea.id, [25, 18, 11]);
  await student({ first: 'Leo', age: 9, ago: 30, plan: 'A new plan' });
  await run();
  assert.match(mail.find(row => /Bea/.test(row.subject)).text, /and 3 classes for Bea\. That's real work/);
  assert.match(mail.find(row => /Leo/.test(row.subject)).text, /Regular classes from here get Leo back into a routine/);
});

test('two children who both came get the good words, and share an email only in the same case', async () => {
  await on(200, ['checkins']);
  const max = await student({ first: 'Max', ago: 30 });
  const zoe = await student({ first: 'Zoe', ago: 30, family: max.familyId });
  for (const one of [max, zoe]) await came(one.id, [28, 25, 21, 18, 14, 11, 7, 4]);
  const lia = await student({ first: 'Lia', ago: 30 });
  await student({ first: 'Noah', ago: 30, family: lia.familyId });
  await came(lia.id, [28, 25, 21, 18, 14, 11, 7, 4]);
  await run();
  assert.equal(mail.length, 2);
  const both = mail.find(row => /Max and Zoe|Zoe and Max/.test(row.text));
  assert.match(both.text, /(Max and Zoe|Zoe and Max) keep coming to class\. That's real work\./);
  assert.match(both.text, /How are (Max and Zoe|Zoe and Max) doing\?/);
  assert.doesNotMatch(both.text, /Life gets busy/);
  assert.equal(mail.filter(row => /Lia and Noah|Noah and Lia/.test(row.subject)).length, 0);
  for (const def of MESSAGES.filter(canShare)) {
    assert.ok(samplesOf(def, 'waunakee').some(row => /^Two children/.test(row.about)), def.key);
    for (const track of TRACKS) for (const classes of [0, 9]) {
      const made = def.mail({ school: 'waunakee', parent: 'Dana', name: 'Max and Zoe', many: true, adult: false, track, week: 2, classes });
      assert.doesNotMatch(made.subject + plainText(made, 'waunakee'), /(Is|is|Has|has) Max and Zoe|Max and Zoe (is|has|was|keeps|earns)\b/, def.key);
    }
  }
});

test('two children in different programs: the list is what the sender does, day by day', async () => {
  await on();
  const sib = await student({ first: 'Sib', age: 9, ago: 19 });
  const tig = await student({ first: 'Tig', ago: 19, family: sib.familyId });
  const sam = await student({ first: 'Sam', parent: 'Sam', age: 30, ago: 19 });
  for (const one of [sib, tig, sam]) await came(one.id, [18, 16, 14, 11, 8, 5]);
  const said = (await list()).rows.map((row: any) => [row.day, row.name, row.key, row.maybe]);
  const pretend = (await list('verona', noon(TODAY), 90)).rows.map((row: any) => [row.day, row.name, row.key, row.maybe]);
  await runs(0, 13);
  const did = (await kit.pool.query(`select (s.created_at at time zone 'America/Chicago')::date::text as day, m.first_name || ' Example' as name, s.message_key as key from member_automation_sends s join members m on m.id = s.member_id order by 1, 2`)).rows.map(row => [row.day, row.name, row.key, '']);
  assert.ok(did.length >= 8, JSON.stringify(did));
  assert.deepEqual(said, did);
  // As if it were on: each family has one line a day at most, and no guide twice.
  const days = pretend.filter((row: any) => !/^Sam/.test(row[1])).map((row: any) => row[0]);
  assert.equal(new Set(days).size, days.length);
});

test('after 7 at night the list starts tomorrow', async () => {
  await on();
  await student();
  const night = new Date(noon(TODAY).getTime() + 8 * 3_600_000);
  const rows = (await list('verona', night)).rows;
  assert.deepEqual([rows[0].day, rows[0].key], [addDays(TODAY, 1), 'welcome']);
});

test('the voice of each student', () => {
  assert.equal(trackOf('standard', 6, null, null), 'tigers');
  assert.equal(trackOf('standard', 9, 'tiger', null), 'tigers');
  assert.equal(trackOf('standard', 9, null, null), 'beginners');
  assert.equal(trackOf('mini_tigers', 5, null, null), 'mini_tigers');
  assert.equal(trackOf('fitboxing', 40, null, null), 'fitboxing');
  assert.equal(trackOf('adp', 40, 'songahm', null), 'adult');
  assert.equal(trackOf('standard', null, null, null), null);
  // Mini Tigers only by membership or belt, and never at DeForest.
  assert.equal(trackOf('standard', 4, null, null, 'deforest'), 'tigers');
  assert.equal(trackOf('standard', 4, null, null, 'waunakee'), 'tigers');
  assert.equal(trackOf('mini_tigers', 4, 'mini_tiger', 'Mini Tigers', 'deforest'), 'tigers');
  assert.equal(trackOf('standard', 4, 'mini_tiger', null, 'verona'), 'mini_tigers');
});

test('no hole, no price, no old link, and no name in any words', () => {
  for (const def of MESSAGES) for (const sample of samplesOf(def, 'eastmad', { prices: { four: 20_000, six: 117_000, year: 221_000 }, gear: 'Sparring Gear Set' })) {
    assert.doesNotMatch(sample.text + (sample.subject || ''), /undefined|null|NaN|\{|\}|gymdesk|—|  /i, `${def.key} ${sample.about}`);
    if (def.key !== 'plan') assert.doesNotMatch(sample.text, /\$\d/, def.key);
    assert.doesNotMatch(sample.text, /what it costs: http/, 'the page has old prices');
    if (sample.mail) assert.ok(plainText(sample.mail, 'eastmad').includes('LVLUP East Madison'));
  }
});

test('sparring starts at Camo Belt in every wording, and Yellow Belt is the time to get sized and order', () => {
  const facts = { prices: { four: 20_000, six: 117_000, year: 221_000 }, gear: 'Sparring Gear Set' };
  const all = MESSAGES.flatMap(def => samplesOf(def, 'waunakee', facts).map(sample => ({ key: def.key, about: sample.about, words: `${sample.subject || ''}\n${sample.text}` })));
  for (const one of all) {
    // No sentence puts the start of sparring at Yellow Belt, or says it is here now.
    for (const sentence of one.words.split(/(?<=[.!?])\s+|\n+/)) {
      if (/sparring (starts|begins) (at|with|on|when)\b/i.test(sentence)) assert.match(sentence, /Camo Belt/, `${one.key} ${one.about}: ${sentence}`);
      assert.doesNotMatch(sentence, /sparring (starts|begins)[^.]*yellow|yellow[^.]*sparring (starts|begins)|where sparring begins|next up: sparring/i, `${one.key} ${one.about}`);
    }
  }
  const of = (key: string) => all.filter(one => one.key === key);
  assert.equal(of('gear1').length, 3, 'a child, an adult, and two children');
  for (const one of of('gear1')) {
    assert.match(one.words, /^Yellow Belt! Time to order sparring gear\n/);
    assert.match(one.words, /Sparring starts at the next belt, Camo Belt\. Now is the time to get the gear, so it is ready\./);
    assert.match(one.words, /Sparring requires a full set of ATA-approved safety gear\. Once sparring starts, please bring the gear to every class, because/);
    assert.doesNotMatch(one.words, /From Camo Belt on/, 'no new fact about which classes need the gear');
    assert.match(one.words, /Next step: get sized\./);
  }
  for (const one of of('gear2')) assert.match(one.words, /If sparring starts before the gear is here, that's fine\./);
  for (const one of of('gear3')) assert.match(one.words, /Sparring starts at Camo Belt\. With the gear ready, (you|Leo|Leo and Noah) can join every drill\./);
  // The one-month message tells Beginners and Adult families early. They are on the ladder where Camo Belt comes after Yellow Belt.
  const month = of('month1');
  const about = (start: RegExp) => month.filter(row => start.test(row.about));
  assert.ok(about(/^Beginners/).length >= 1 && about(/^Adult/).length >= 2 && about(/^Tigers/).length >= 2 && about(/^Tiger Leaders/).length === 1, 'every version is read');
  for (const one of about(/^Beginners/)) assert.match(one.words, /Sparring starts at Camo Belt, and students need ATA-approved safety gear for it\. Yellow Belt is the time to get sized and order\. The front desk helps with sizes\./, one.about);
  for (const one of about(/^Adult/)) assert.match(one.words, /Sparring starts at Camo Belt, and you need ATA-approved safety gear for it\. Yellow Belt is the time to get sized and order\. The front desk helps with sizes\./, one.about);
  // Tigers do not spar. Their one-month message says nothing about sparring or its gear, and still tells them about weapons.
  for (const one of about(/^Tigers/)) {
    assert.match(one.words, /A heads-up for later: each cycle includes weapons work, and you can get weapons from our Pro Shop\.\n/, one.about);
    assert.doesNotMatch(one.words, /sparring|safety gear|sizes|Camo Belt|Yellow Belt/i, one.about);
  }
  // Tiger Leaders do spar. They read what they read before: gear is needed, and no belt is named.
  for (const one of about(/^Tiger Leaders/)) {
    assert.match(one.words, /you can get weapons from our Pro Shop\. When sparring starts, students need ATA-approved safety gear\. The front desk helps with sizes\./, one.about);
    assert.doesNotMatch(one.words, /Camo Belt|Yellow Belt/, one.about);
  }
  // Mini Tigers and Fitboxing hear nothing of it.
  for (const one of month.filter(row => /Mini Tigers|Fitboxing/.test(row.about))) assert.doesNotMatch(one.words, /sparring/i, one.about);
  // Outside the one-month message and the gear group, no message names sparring.
  for (const one of all.filter(row => !['month1', 'gear1', 'gear2', 'gear3'].includes(row.key))) assert.doesNotMatch(one.words, /sparring (starts|begins)|Camo Belt/i, `${one.key} ${one.about}`);
  // The messages still count from Yellow Belt. The first email is 28 days after that belt.
  assert.deepEqual(MESSAGES.filter(def => def.group === 'gear').map(def => [def.key, def.name, def.counts, def.day]), [['gear1', 'Order sparring gear', 'yellow', 28], ['gear2', 'Get sized', 'yellow', 38], ['gear3', 'Last gear reminder', 'yellow', 48]]);
  assert.equal(wordsMark('gear'), '440bcb2b0e75e111');
});

// --- found in the second check of Dec 28 ------------------------------------------------------

const wrote = (body = 'What time is the test on Saturday?') => recordInbound(kit.pool as never, { channel: 'email', from: 'dana@example.test', body, providerMessageId: `p${seq += 1}`, keyword: null });
const gotBefore = async (one: { id: string; familyId: string; start: string }, ago: number) => {
  const to = (await kit.one(`select g.email from guardians g join guardian_families f on f.guardian_id = g.id where f.family_id = $1`, [one.familyId])).email;
  return kit.pool.query(
    `insert into member_automation_sends (member_id, family_id, location_id, message_key, occurrence, channel, sent_to, status, created_at) values ($1, $2, 'verona', 'month3', $3::date, 'email', $5, 'sent', now() - make_interval(days => $4))`, [one.id, one.familyId, one.start, ago, to]);
};

test('what a family writes 125 days after the last message is no answer to it, and stops nothing', async () => {
  await on(300, ['gear', 'upgrades']);
  const leo = await student({ first: 'Leo', age: 9, ago: 210, email: 'dana@example.test' });
  await gotBefore(leo, 125);
  await wrote();
  await belt(leo.id, 'songahm.yellow', 0);
  assert.deepEqual((await list()).stopped, []);
  await runs(1, 4);
  assert.deepEqual(subjects(), ['An invitation for Leo: Athlete Development Program']);
  assert.equal(await kit.count('member_automation_marks'), 0);
  assert.deepEqual(await tasks(leo.id), ['adp', 'gear']);
  await runs(28, 28);
  assert.deepEqual(subjects(), ['An invitation for Leo: Athlete Development Program', 'Yellow Belt! Time to order sparring gear']);
});

test('a family that wrote while the main switch was off is paused, the lead gets the task, and Keep going works', async () => {
  await on(300, ['gear']);
  const leo = await student({ first: 'Leo', age: 9, ago: 210, email: 'dana@example.test' });
  await gotBefore(leo, 100);
  await kit.pool.query(`update crm_feature_flags set enabled = false where key = 'member_automations'`);
  await wrote();
  await on(300, ['gear']);
  await belt(leo.id, 'songahm.yellow', 28);
  const lead = kit.login('school_lead', ['verona']);
  // Keep going on the page, before the timer wrote any pause.
  assert.deepEqual((await list()).stopped.map((row: any) => row.paused), [true]);
  assert.equal((await kit.api('POST', '/v1/member-automations/pause', { memberId: leo.id, on: false }, lead)).status, 200);
  assert.deepEqual((await list()).stopped, []);
  // And with the timer first.
  await kit.pool.query(`truncate member_automation_marks`);
  await run();
  assert.equal(mail.length, 0);
  const task = (await kit.api('GET', '/v1/member-automations/tasks', undefined, lead)).json.tasks.find((row: any) => row.kind === 'replied');
  assert.equal(task.title, 'Leo Example’s family wrote back');
  await run();
  assert.equal(await kit.count(`member_automation_tasks where kind = 'replied'`), 1);
  assert.equal((await kit.api('POST', `/v1/member-automations/tasks/${task.id}`, { action: 'keep_going' }, lead)).status, 200);
  await run();
  assert.deepEqual(subjects(), ['Yellow Belt! Time to order sparring gear']);
});

test('months 2 and 3 thank nobody for coming who did not come lately', async () => {
  await on(200, ['checkins']);
  await student({ first: 'Nico', ago: 62 });
  await student({ first: 'Nora', parent: 'Nora', age: 35, ago: 84, own: 'nora@example.test' });
  // Came a lot, and stopped.
  const kai = await student({ first: 'Kai', ago: 84 });
  await came(kai.id, [82, 79, 75, 72, 68, 65, 61, 58, 54]);
  const mia = await student({ first: 'Mia', ago: 62 });
  await came(mia.id, [20, 15, 10, 5]);
  await run();
  assert.deepEqual(subjects().sort(), ['Celebrating two months at LVLUP with Mia', "We'd love to see Kai in class", "We'd love to see Nico in class", "We'd love to see you in class"]);
  for (const one of mail.filter(row => /love to see/.test(row.subject))) assert.doesNotMatch(one.text, /Thank you|habit|counts|confidence|how far/);
});

test('one month in: a Tiger reads nothing about sparring gear, a Tiger Leader still does, and the two do not share the message', async () => {
  await on(200, ['checkins']);
  // One family: a Tiger, and a sibling on the Tiger Leaders team. One family more with only a Tiger.
  const home = await family();
  const mia = await student({ first: 'Mia', ago: 30, family: home });
  const leo = await student({ first: 'Leo', ago: 30, family: home, plan: 'Tiger Leaders' });
  const fay = await student({ first: 'Fay', ago: 30 });
  for (const one of [mia, leo, fay]) await came(one.id, [28, 24, 21, 17, 14, 10, 7, 3]);
  await runs(0, 3);
  const month = mail.filter(row => /first month at LVLUP/.test(row.subject));
  assert.deepEqual(month.map(row => row.subject).sort(), ["Fay's first month at LVLUP", "Leo's first month at LVLUP", "Mia's first month at LVLUP"], JSON.stringify(subjects()));
  const words = (name: string) => month.find(row => row.subject.startsWith(`${name}'s`)).text as string;
  for (const name of ['Mia', 'Fay']) {
    assert.match(words(name), /each cycle includes weapons work, and you can get weapons from our Pro Shop\.\n/, name);
    assert.doesNotMatch(words(name), /sparring|safety gear|sizes/i, name);
  }
  assert.match(words('Leo'), /you can get weapons from our Pro Shop\. When sparring starts, students need ATA-approved safety gear\. The front desk helps with sizes\./);
});

test('Tiger Leaders waits for four classes, and staff always have days to say “Not yet”', async () => {
  await on(200, ['upgrades']);
  const fay = await student({ first: 'Fay', ago: 33 });
  const mia = await student({ first: 'Mia', ago: 33 });
  await came(mia.id, [30, 20, 10, 0]);
  await runs(0, 2);
  assert.deepEqual([subjects(), await tasks(fay.id), await tasks(mia.id)], [[], [], ['tiger_leaders']]);
  await runs(3, 8);
  assert.deepEqual(subjects(), ['An invitation for Mia: Tiger Leaders']);
  assert.deepEqual(await tasks(fay.id), []);
});

test('a Yellow Belt given by mistake sends nothing after it is put right, and the real one later does', async () => {
  await on(200, ['gear', 'upgrades']);
  const dov = await student({ first: 'Dov', age: 9, ago: 150 });
  await kit.pool.query(`update members set program_label = 'Taekwondo'`);
  await belt(dov.id, 'songahm.orange', 60);
  await belt(dov.id, 'songahm.yellow', 1);
  await runs(-1, -1);
  assert.deepEqual(await tasks(dov.id), ['adp', 'gear']);
  await applyRealProfileEdit({ pool: kit.pool as never, actor: LEAD, env: { PROFILE_EDIT_ENABLED: '1' }, body: { memberId: dov.id, patch: { rank: 'Orange' } } });
  assert.equal(await kit.count(`member_rank_events where source_ref like 'profile:%'`), 1);
  await runs(0, 21);
  assert.deepEqual([subjects(), await tasks(dov.id)], [[], []]);
  await belt(dov.id, 'songahm.yellow', -30);
  await runs(30, 31);
  assert.deepEqual([subjects(), await tasks(dov.id)], [[], ['adp', 'gear']]);
  await runs(58, 58);
  assert.deepEqual(subjects(), ['Yellow Belt! Time to order sparring gear']);
});

test('a Green Belt makes no Legacy message and no Legacy task', async () => {
  await on(200, ['upgrades']);
  const max = await student({ first: 'Max', age: 12, ago: 190, plan: 'LVLUP Athlete Development Program' });
  await belt(max.id, 'songahm.camo_recommended', 60);
  await belt(max.id, 'songahm.green_recommended', 2);
  await runs(-1, -1);
  assert.deepEqual(await tasks(max.id), []);
  assert.equal(mail.length, 0);
});

test('the 14-day list leaves out the days of a hold that is approved and starts later', async () => {
  await on();
  const mia = await student({ ago: 2 });
  await gotBefore(mia, 2);
  await kit.pool.query(`update member_automation_sends set message_key = 'welcome'`);
  const [from, to] = [addDays(TODAY, 4), addDays(TODAY, 40)];
  await kit.pool.query(`insert into holds (membership_id, start_on, end_on, reason, status) values ($1, $2::date, $3::date, 'travel', 'approved')`, [mia.membership, from, to]);
  const said = await list();
  assert.ok(said.rows.length && said.rows.every((row: any) => row.day < from), JSON.stringify(said.rows));
  assert.deepEqual(said.stopped.map((row: any) => row.name), ['Mia Example']);
  assert.match(said.stopped[0].why, /^On hold from [A-Z][a-z]+ \d+ to [A-Z][a-z]+ \d+\. Nothing goes on those days$/);
  await runs(0, 13);
  const sent = (await kit.pool.query(`select message_key, (created_at at time zone 'America/Chicago')::date::text as day from member_automation_sends where message_key <> 'welcome' order by created_at`)).rows;
  assert.deepEqual(said.rows.filter((row: any) => !row.maybe).map((row: any) => [row.key, row.day]), sent.map(row => [row.message_key, row.day]));
});

test('two family records with one email: the list and the sender say the same', async () => {
  await on(200, ['checkins', 'milestones', 'gear']);
  const una = await student({ first: 'Una', ago: 7, email: 'shared@example.test' });
  const uri = await student({ first: 'Uri', ago: 7, email: ' Shared@example.test' });
  for (const one of [una, uri]) await came(one.id, [5, 2]);
  const said = await list();
  assert.equal(new Set(said.rows.map((row: any) => row.day)).size, said.rows.length, JSON.stringify(said.rows));
  await run();
  assert.equal((await list()).rows.some((row: any) => row.day === TODAY), false, 'the other one waits for tomorrow');
  await runs(1, 13);
  const sent = (await kit.pool.query(`select m.first_name || ' Example' as name, message_key, (s.created_at at time zone 'America/Chicago')::date::text as day from member_automation_sends s join members m on m.id = s.member_id order by s.created_at`)).rows;
  assert.deepEqual(said.rows.filter((row: any) => !row.maybe).map((row: any) => [row.name, row.key, row.day]), sent.filter(row => row.message_key !== 'week2').map(row => [row.name, row.message_key, row.day]));
});

test('“Not so good” from a family that is paused already has a Keep going button', async () => {
  await on(200, ['question']);
  await student({ ago: 23, email: 'dana@example.test' });
  await run();
  await kit.pool.query(`update member_automation_sends set created_at = now() - interval '1 minute'`);
  await wrote();
  const lead = kit.login('school_lead', ['verona']);
  const all = async () => (await kit.api('GET', '/v1/member-automations/tasks', undefined, lead)).json.tasks;
  const first = (await all()).find((row: any) => row.kind === 'replied');
  assert.equal((await kit.api('POST', `/v1/member-automations/tasks/${first.id}`, { action: 'done' }, lead)).status, 200);
  const send = await kit.one(`select id from member_automation_sends`);
  await handleMemberAnswer({ method: 'POST', search: new URL(answerLink(ENV, send.id, 'not_great')).searchParams, rawBody: async () => 'answer=not_great', clientIp: '', pool: kit.pool as never, env: ENV });
  const task = (await all()).find((row: any) => row.kind === 'answer_ask1');
  assert.match(task.detail, /Tap “Keep going”/);
  assert.deepEqual(task.buttons, [['keep_going', 'Keep going']]);
  assert.equal((await kit.api('POST', `/v1/member-automations/tasks/${task.id}`, { action: 'keep_going' }, lead)).status, 200);
  assert.equal(await kit.count(`member_automation_marks where cleared_at is null`), 0);
});

const SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest'] as const;
async function catalog(school: string) {
  const rows: Array<[string, number, string]> = [
    ['2027 Standard Membership', 20000, 'every_4_weeks'],
    ['2027 Standard Membership - 6 months prepaid', 117000, 'every_6_months'],
    ['2027 Standard Yearly All-In', 221000, 'yearly'],
    ['2027 Standard 3x Membership', 25000, 'every_4_weeks'],
    ['2027 Standard 3x Membership - 6 months prepaid', 146250, 'every_6_months'],
    ['2027 Standard 3x Yearly All-In', 276250, 'yearly'],
  ];
  for (const [name, cents, interval] of rows) {
    await kit.pool.query(`insert into plans (location_id, name, program, amount_cents, interval, offered) values ($1, $2, 'taekwondo', $3, $4, true)`, [school, name, cents, interval]);
  }
}

test('day 70 uses each student plan, including Standard 3x and prepaid prices, at all four schools', async () => {
  assert.equal(planFamily('2027 Standard Membership'), 'standard:2x');
  assert.equal(planFamily('2027 Standard 3x Membership'), 'standard:3x');
  assert.equal(planFamily('2027 Standard Membership - 6 months prepaid'), 'standard:2x');
  assert.equal(planFamily('2027 Standard Yearly All-In'), 'standard:2x');
  for (const school of SCHOOLS) {
    await kit.pool.query(`truncate member_automation_sends, member_automation_tasks, membership_members, memberships, members, guardian_families, guardians, families, plans cascade`);
    await on(200, ['upgrades'], school);
    await catalog(school);
    const two = await student({ first: 'Mia', age: 9, ago: 71, school, plan: '2027 Standard Membership' });
    const three = await student({ first: 'Leo', age: 10, ago: 71, school, plan: '2027 Standard 3x Membership' });
    await came(two.id, Array.from({ length: 17 }, (_, i) => 70 - i * 4), school);
    await came(three.id, Array.from({ length: 17 }, (_, i) => 70 - i * 4), school);
    const prices = await loadPrices(kit.pool as never, school);
    assert.deepEqual(prices(two.id ? { category: 'standard', family: 'standard:2x' } : null), { four: 20000, six: 117000, year: 221000 }, school);
    assert.deepEqual(prices({ category: 'standard', family: 'standard:3x' }), { four: 25000, six: 146250, year: 276250 }, school);
    await run();
    await run(addDays(TODAY, 1));
    const texts = mail.map(row => row.text as string);
    assert.equal(texts.some(text => /Every 4 weeks: \$200/.test(text) && /\$1,170/.test(text) && /\$2,210/.test(text)), true, school);
    assert.equal(texts.some(text => /Every 4 weeks: \$250/.test(text) && /\$1,462\.50/.test(text)), true, school);
    const before = mail.length;
    await run(addDays(TODAY, 2));
    assert.equal(mail.length, before, school);
    // A real duplicate still holds the email back.
    await kit.pool.query(`insert into plans (location_id, name, program, amount_cents, interval, offered) values ($1, '2027 Standard Membership again', 'taekwondo', 20000, 'every_4_weeks', true)`, [school]);
    const other = await student({ first: 'Ava', age: 9, ago: 71, school, plan: '2027 Standard Membership' });
    await came(other.id, Array.from({ length: 17 }, (_, i) => 70 - i * 4), school);
    mail = [];
    await run();
    assert.equal(mail.length, 0, school);
    assert.equal((await tasks(other.id)).includes('price'), true, school);
  }
});

test('the second guardian gets their own copy, and the same address is not written twice', async () => {
  await on();
  const mia = await student({ email: 'dana@example.test' });
  await kit.pool.query(`update guardians set secondary_email = 'lee@example.test', first_name = 'Dana' where id = (select guardian_id from guardian_families where family_id = $1)`, [mia.familyId]);
  await run();
  assert.deepEqual(mail.map(row => row.to).sort(), ['dana@example.test', 'lee@example.test']);
  assert.match(mail.find(row => row.to === 'lee@example.test').text, /^Hey /);
  await kit.pool.query(`update guardians set email_2 = 'dana@example.test' where id = (select guardian_id from guardian_families where family_id = $1)`, [mia.familyId]);
  mail = [];
  await student({ first: 'Leo' });
  await run();
  assert.equal(mail.length, 1);
  assert.equal(new Set(mail.map(row => row.to)).size, mail.length);
});

test('a plain thank-you does not pause the family, and a question does', async () => {
  assert.equal(replyNeedsPerson('Thanks!'), false);
  assert.equal(replyNeedsPerson('Thank you so much'), false);
  assert.equal(replyNeedsPerson('Thanks! What should she wear?'), true);
  assert.equal(replyNeedsPerson('Can we move class?'), true);
  await on();
  const mia = await student({ ago: 2, email: 'dana@example.test' });
  await run();
  assert.equal(mail.length, 1);
  await recordInbound(kit.pool as never, { channel: 'email', from: 'dana@example.test', body: 'Thanks!', providerMessageId: 'thanks1', keyword: null });
  await run(addDays(TODAY, 2));
  assert.equal(mail.length, 2);
  await recordInbound(kit.pool as never, { channel: 'email', from: 'dana@example.test', body: 'Thanks! What should she wear?', providerMessageId: 'ask1', keyword: null });
  await run(addDays(TODAY, 4));
  assert.equal(mail.length, 2);
  assert.equal((await loadStudents(kit.pool as never, ['verona'], TODAY, noon(TODAY), [mia.id]))[0].stop, 'replied');
});

test('a Yellow Belt in the last 28 days with no gear mail waits, and the three emails do not go out together', async () => {
  await on(200, ['gear']);
  const leo = await student({ first: 'Leo', age: 9, ago: 150 });
  await belt(leo.id, 'songahm.yellow', 10);
  await run();
  assert.equal(mail.length, 0, 'day 10 is before the first gear email');
  assert.deepEqual(await tasks(leo.id), ['gear']);
  await run(addDays(TODAY, 18));
  assert.deepEqual(subjects(), ['Yellow Belt! Time to order sparring gear']);
  await run(addDays(TODAY, 19));
  assert.equal(mail.length, 1, 'the later reminders wait for their own days');
  const ava = await student({ first: 'Ava', age: 9, ago: 150 });
  await belt(ava.id, 'songahm.yellow', 12);
  const to = (await kit.one(`select g.email from guardians g join guardian_families f on f.guardian_id = g.id where f.family_id = $1`, [ava.familyId])).email;
  await kit.pool.query(
    `insert into member_automation_sends (member_id, family_id, location_id, message_key, occurrence, channel, sent_to, status, created_at) values ($1, $2, 'verona', 'gear1', $3::date, 'email', $4, 'sent', $5)`,
    [ava.id, ava.familyId, addDays(TODAY, -11), to, noon(addDays(TODAY, -11)).toISOString()],
  );
  mail = [];
  await run();
  assert.equal(mail.length, 0, 'gear2 waits until day 38 even if gear1 already went');
  await run(addDays(TODAY, 26));
  assert.deepEqual(subjects(), ['Has Ava been sized for sparring gear?']);
});

test('the four school inboxes are recognized, including East Madison', () => {
  const env = { INBOUND_EMAIL_DOMAIN: 'reply.example.test', RESEND_WEBHOOK_SECRET: 'whsec_test' };
  assert.equal(schoolForInboundEmail(env, 'waunakee@lvlupma.com'), 'waunakee');
  assert.equal(schoolForInboundEmail(env, 'eastmadison@lvlupma.com'), 'eastmad');
  assert.equal(schoolForInboundEmail(env, 'verona@lvlupma.com'), 'verona');
  assert.equal(schoolForInboundEmail(env, 'deforest@lvlupma.com'), 'deforest');
  assert.equal(schoolForInboundEmail(env, 'eastmadison@reply.example.test'), 'eastmad');
});

test('the final welcome words are the ones families read, and Legacy is gone', () => {
  const mail = messageOf('welcome')!.mail({ school: 'waunakee', parent: 'Dana', name: 'Mia', adult: false, track: 'tigers', week: 2, classes: 0 });
  const text = plainText(mail, 'waunakee');
  assert.match(text, /If you haven't already, book two classes for this week, any two you choose/);
  assert.match(text, /each student can request one membership hold per calendar year/);
  assert.match(text, /Team LVLUP\n\nLVLUP Waunakee/);
  assert.equal(MESSAGES.some(def => def.key === 'legacy'), false);
  assert.equal(MESSAGES.length, 21);
});
