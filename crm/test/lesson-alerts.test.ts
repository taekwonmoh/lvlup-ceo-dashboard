/** Messages to private lesson instructors. The real booking routes, a real database, invented people, no network. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { chicagoInstant, chicagoToday, dayLabel } from '../src/dates.ts';
import { handleEmailInbound } from '../src/email-inbound.ts';
import { recordInbound } from '../src/inbound-match.ts';
import { instructorOf, runLessonAlerts } from '../src/lesson-alerts.ts';
import { noticeDepsFor } from '../src/member-notices.ts';
import { migrate } from '../src/migrate.ts';
import type { OutboundEnv } from '../src/outbound.ts';
import { suppress, unsuppress } from '../src/message-suppressions.ts';
import { stopNewsletters } from '../src/newsletter-optouts.ts';
import { statementsFor, type RegistrationDiff, type RegistrationPlan } from '../src/registrations-import.ts';
import { handleWorkerRequest } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const DB = 'crm_lesson_alerts_db';
const SECRET = 'lesson-alerts-secret';
const LIVE: OutboundEnv = {
  OUTBOUND_MODE: 'live', EMAIL_DELIVERY_ENABLED: '1', SMS_DELIVERY_ENABLED: '1',
  TWILIO_MESSAGING_SERVICE_LVLUP: 'MG-lvlup', TWILIO_MESSAGING_SERVICE_GONINJA: 'MG-goninja', RESEND_FROM_LVLUP: 'LVLUP <desk@lvlup.example.test>', RESEND_FROM_GONINJA: 'Go Ninja <desk@goninja.example.test>',
} as OutboundEnv;
const env = { CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1', EVENTS_WRITE_ENABLED: '1', EVENT_REGISTRATION_ENABLED: '1', EVENT_PUBLIC_BOOKING_ENABLED: '1', EVENTS_PUBLIC_LIST_ENABLED: '1', ...LIVE };
const inDays = (days: number) => new Date(Date.parse(chicagoToday() + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);
/** The lesson, and the day everything else happens. */
const DAY = inDays(20);
const at = (time: string, day = inDays(3)) => chicagoInstant(day, time);
const plus = (from: Date, minutes: number) => new Date(from.getTime() + minutes * 60000);

let pool: any;
const id: Record<string, string> = {};
type Sent = { channel: 'email' | 'sms'; to: string; from: string; subject: string; text: string; html?: string; key?: string };
let sent: Sent[] = [];
/** What the mail or text service does with the next ones: lost sends it and the answer never comes. */
let trouble: Array<'busy' | 'lost' | 'crash'> = [];

const token = (role: string, over = {}) => signToken({ sub: role, role, email: `${role}@example.test`, locationIds: [], familyIds: [], memberId: null, canFinance: false, exp: 9999999999, ...over } as any, SECRET);
const owner = () => token('admin', { platformRole: 'owner' });
const staff = (platformRole: string, locationIds = ['waunakee']) => token('staff', { platformRole, locationIds, email: `${platformRole}@example.test` });
const parent = () => token('guardian', { email: 'parent@example.test', familyIds: [id.family], platformRole: 'family' });
async function api(method: string, path: string, body: unknown = null, auth: any = owner()) {
  const res = await handleWorkerRequest(new Request('https://crm.example.test' + path, {
    method, headers: { 'content-type': 'application/json', ...(auth ? { authorization: 'Bearer ' + (await auth) } : {}) },
    body: method === 'GET' ? undefined : JSON.stringify(body || {}),
  }), env as any, undefined, { pool } as any);
  const text = await res.text();
  return { status: res.status, text, body: text ? JSON.parse(text) as any : null };
}
function fault(message: { idempotencyKey?: string }) {
  const next = trouble.shift();
  if (next === 'busy') throw Object.assign(new Error('busy'), { name: 'CrmError' });
  return { next, key: message.idempotencyKey };
}
const outbound = (db: any = pool) => ({
  ...noticeDepsFor(db, LIVE),
  emailSender: async (m: any) => {
    const { next, key } = fault(m);
    // Like the real one: the same key again sends nothing.
    if (!sent.some(one => one.key && one.key === key)) sent.push({ channel: 'email', to: m.to, from: m.from, subject: m.subject, text: m.text, html: m.html, key });
    if (next === 'lost') throw new TypeError('connection reset');
    if (next === 'crash') throw Object.assign(new Error('stopped'), { crash: true });
    return { providerMessageId: 'e' + sent.length };
  },
  smsSender: async (m: any) => {
    const { next } = fault(m);
    sent.push({ channel: 'sms', to: m.to, from: m.messagingServiceSid, subject: '', text: m.body });
    if (next === 'lost') throw new TypeError('connection reset');
    return { providerMessageId: 's' + sent.length };
  },
});
const run = (now: Date, extra: OutboundEnv = LIVE, db: any = pool) => runLessonAlerts(db, extra, { now, outbound: outbound(db) });
/** Two looks, 5 minutes apart, as the timer does. Gives back what went out. */
async function settle(now: Date): Promise<Sent[]> { sent = []; await run(now); await run(plus(now, 5)); return sent; }
const texts = (list = sent) => list.filter(one => one.channel === 'sms').map(one => one.text);
const subjects = (list = sent) => list.filter(one => one.channel === 'email').map(one => one.subject);

async function slot(over: Record<string, unknown> = {}): Promise<string> {
  const row: Record<string, unknown> = { name: 'Private Lesson with Coach Sam', event_type: 'other', location_id: 'waunakee', brand: 'lvlup', starts_on: DAY, ends_on: DAY, start_time: '16:00', end_time: '16:30', capacity: 1, member_price_cents: 0, non_member_price_cents: 0, published: false, ...over };
  const keys = Object.keys(row);
  return (await pool.query(`insert into events (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')}) returning id`, Object.values(row))).rows[0].id;
}
const ok = <T extends { status: number; body: any }>(res: T): T => { assert.ok(res.status < 300, JSON.stringify(res.body)); return res; };
const add = async (event: string, member = id.riley) => ok(await api('POST', `/v1/events/${event}/register`, { memberId: member })).body.registrationId as string;
const cancel = async (event: string, reg: string) => ok(await api('POST', `/v1/events/${event}/registrations/${reg}/cancel`));
const move = async (reg: string, to: string) => ok(await api('POST', `/v1/events/registrations/${reg}/move`, { targetEventId: to, override: true }));
const edit = async (event: string, over: Record<string, unknown>) => ok(await api('PATCH', `/v1/events/admin/${event}`, {
  name: 'Private Lesson with Coach Sam', eventType: 'Other', locationId: 'waunakee', startsOn: DAY, startTime: '16:00', endTime: '16:30', memberPriceCents: 0, nonMemberPriceCents: 0, ...over,
}));
const contact = async (who: string, over: Record<string, unknown> = {}) => ok(await api('PUT', `/v1/private-lessons/instructors/${id[who]}/alerts`, {
  staffUserId: id[who + 'Login'], mobile: who === 'sam' ? '(608) 555-0111' : '608-555-0122', byEmail: true, byText: true, ...over,
}));
async function turnOn(now = at('10:00')) {
  await pool.query(`update crm_feature_flags set enabled = true where key = 'lesson_alerts'`);
  await run(now);
}

before(async () => {
  bootstrapDatabase(DB);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${DB}` });
  await migrate(pool);
  id.family = (await pool.query(`insert into families (display_name) values ('Sample') returning id`)).rows[0].id;
  for (const [key, first] of [['riley', 'Riley'], ['casey', 'Casey']]) id[key] = (await pool.query(`insert into members (family_id, location_id, first_name, last_name, status, email) values ($1, 'waunakee', $2, 'Sample', 'active', $3) returning id`, [id.family, first, `${key}@example.test`])).rows[0].id;
  const guardian = (await pool.query(`insert into guardians (email, first_name, last_name, phone) values ('parent@example.test', 'Jordan', 'Sample', '+16085550199') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [id.family, guardian]);
  for (const [key, name] of [['sam', 'Sam Coachman'], ['toni', 'Toni Trainer']]) {
    id[key + 'Login'] = (await pool.query(`insert into staff_users (email, name) values ($1, $2) returning id`, [`${key}@staff.example.test`, name])).rows[0].id;
    await pool.query(`insert into staff_location_grants (staff_id, location_id) values ($1, 'waunakee')`, [id[key + 'Login']]);
    id[key] = (await pool.query(`insert into private_lesson_instructors (slug, display_name, location_ids, match_patterns, default_price_cents) values ($1, $2, '{waunakee}', $3, 3000) returning id`, [key, name, [`coach ${key}`]])).rows[0].id;
  }
});
after(async () => { await pool?.end(); });
beforeEach(async () => {
  sent = []; trouble = [];
  for (const table of ['lesson_alert_outbox', 'lesson_alert_state', 'instructor_alert_contacts', 'outbound_message_log', 'inbound_messages', 'message_suppressions', 'newsletter_optouts', 'event_registrations', 'events', 'audit_log']) await pool.query(`delete from ${table}`);
  await pool.query(`update crm_feature_flags set enabled = false where key = 'lesson_alerts'; update lesson_alert_settings set baseline_at = null`);
  await contact('sam'); await contact('toni');
});

test('with the switch off nothing is written, and the job only reads', async () => {
  const event = await slot();
  await add(event);
  const seen: string[] = [];
  const watched = { query: (sql: string, params?: unknown[]) => { seen.push(sql.trim().split(/\s/)[0]); return pool.query(sql, params); }, connect: () => { throw new Error('no'); } };
  assert.deepEqual(await run(at('10:00'), LIVE, watched), { on: false, written: 0, sent: 0, failed: 0 });
  assert.deepEqual([...new Set(seen)], ['select']);
  for (const table of ['lesson_alert_outbox', 'lesson_alert_state']) assert.equal((await pool.query(`select 1 from ${table}`)).rowCount, 0);
});

test('turning it on tells nobody about what is already booked, and only an owner can do it', async () => {
  const old = await slot();
  const reg = await add(old);
  assert.equal((await api('PUT', '/v1/private-lessons/alerts', { on: true }, staff('school_lead'))).status, 403);
  assert.equal((await api('PUT', '/v1/private-lessons/alerts', { on: true }, staff('front_desk'))).status, 403);
  assert.equal(ok(await api('PUT', '/v1/private-lessons/alerts', { on: true })).body.on, true);
  assert.deepEqual(await settle(at('10:00')), []);
  await cancel(old, reg);
  assert.equal(texts(await settle(at('10:10'))).length, 1, 'a change after that is told');

  await add(old, id.casey);
  await run(at('10:20'));
  ok(await api('PUT', '/v1/private-lessons/alerts', { on: false }));
  await run(at('10:25'));
  ok(await api('PUT', '/v1/private-lessons/alerts', { on: true }));
  assert.deepEqual(await settle(at('10:30')), [], 'what happened while it was off stays quiet');
});

test('an instructor presses Spam on a lesson message: the task names the instructor, not a family or tuition', async () => {
  const event = await slot();
  await turnOn();
  await add(event);
  await settle(at('10:05'));
  const mail = (await pool.query(`select id from outbound_message_log where channel = 'email' and idempotency_key like 'lesson:%'`)).rows[0];
  await pool.query(`update outbound_message_log set provider_message_id = 're_lesson' where id = $1`, [mail.id]);
  const spam = async () => {
    const rawBody = JSON.stringify({ type: 'email.complained', data: { email_id: 're_lesson', to: ['sam@staff.example.test'] } });
    const timestamp = String(Math.floor(Date.now() / 1000)), key = Buffer.from('test-secret');
    const signature = 'v1,' + createHmac('sha256', key).update(`msg_1.${timestamp}.${rawBody}`).digest('base64');
    return handleEmailInbound({ rawBody, headers: { id: 'msg_1', timestamp, signature }, env: { RESEND_WEBHOOK_SECRET: 'whsec_' + key.toString('base64') }, pool });
  };
  for (let twice = 0; twice < 2; twice += 1) assert.equal((await spam()).status, 200);
  const tasks = (await pool.query(`select title, body, member_id, location_id from billing_staff_tasks where idempotency_key = 'mail-blocked:re_lesson'`)).rows;
  assert.deepEqual(tasks.map((task: any) => [task.title, task.member_id, task.location_id]), [['An instructor pressed Spam on a lesson message', null, 'waunakee']]);
  assert.match(tasks[0].body, /^Sam Coachman \(sam@staff\.example\.test\) pressed Spam\. .*messages about private lessons no longer reach them by email\..*Suppressions/);
  assert.doesNotMatch(tasks[0].body, /family|tuition/i);
});

test('a family books on the website, and the instructor gets one email and one text', async () => {
  const event = await slot();
  await turnOn();
  ok(await api('POST', '/v1/family/event-registrations', { eventId: event, memberIds: [id.riley] }, parent()));
  await run(at('10:05'));
  assert.equal(sent.length, 0, 'it waits for the next look');
  await run(at('10:10'));
  await run(at('10:15'));
  assert.equal(sent.length, 2);
  const [mail, text] = [sent.find(one => one.channel === 'email')!, sent.find(one => one.channel === 'sms')!];
  assert.deepEqual([mail.to, mail.from, text.to, text.from], ['sam@staff.example.test', 'LVLUP <desk@lvlup.example.test>', '+16085550111', 'MG-lvlup']);
  assert.equal(text.text, `LVLUP: New private lesson with Riley S. on ${dayLabel(DAY)} at 4:00 PM, LVLUP Waunakee. Free.`);
  assert.equal(mail.subject, `New private lesson: Riley S., ${dayLabel(DAY)} at 4:00 PM`);
  assert.match(mail.text, /^Hi Sam,\n\nYou have a new private lesson\./);
  for (const one of [mail.text, mail.html!, text.text]) assert.doesNotMatch(one, /Sample|parent@|riley@|608|\$/);
});

test('staff add, move, change the time, and cancel: one message each', async () => {
  const [first, second] = [await slot(), await slot({ start_time: '17:30', end_time: '18:00', starts_on: inDays(22), ends_on: inDays(22) })];
  await turnOn();
  const reg = await add(first);
  assert.equal(texts(await settle(at('10:10'))).length, 1);

  await move(reg, second);
  await settle(at('10:20'));
  assert.deepEqual(texts(), [`LVLUP: Private lesson with Riley S. moved to ${dayLabel(inDays(22))} at 5:30 PM, LVLUP Waunakee. It was ${dayLabel(DAY)} at 4:00 PM. Free.`]);
  assert.equal(sent.length, 2);

  await edit(second, { startsOn: inDays(22), startTime: '17:30', endTime: '18:15' });
  await settle(at('10:30'));
  assert.deepEqual(texts(), [`LVLUP: Private lesson with Riley S. moved to ${dayLabel(inDays(22))}, 5:30 PM to 6:15 PM, LVLUP Waunakee. It was ${dayLabel(inDays(22))}, 5:30 PM to 6:00 PM. Free.`]);

  await cancel(second, reg);
  await settle(at('10:40'));
  assert.deepEqual(texts(), [`LVLUP: Canceled: private lesson with Riley S. on ${dayLabel(inDays(22))} at 5:30 PM, LVLUP Waunakee.`]);
  assert.deepEqual(await settle(at('10:50')), []);
});

test('the slot itself is canceled, or its instructor is changed: both instructors hear about it', async () => {
  const event = await slot();
  await turnOn();
  await add(event);
  await settle(at('10:10'));
  await edit(event, { name: 'Private Lesson with Coach Toni' });
  await settle(at('10:20'));
  assert.deepEqual(sent.map(one => [one.to, one.channel === 'sms' ? one.text : one.subject]).sort(), [
    ['+16085550111', `LVLUP: You no longer have the private lesson with Riley S. on ${dayLabel(DAY)} at 4:00 PM, LVLUP Waunakee. The instructor was changed.`],
    ['+16085550122', `LVLUP: You now have the private lesson with Riley S. on ${dayLabel(DAY)} at 4:00 PM, LVLUP Waunakee. Free.`],
    ['sam@staff.example.test', `Private lesson no longer yours: Riley S., ${dayLabel(DAY)} at 4:00 PM`],
    ['toni@staff.example.test', `Private lesson now yours: Riley S., ${dayLabel(DAY)} at 4:00 PM`],
  ]);
  // The saved instructor column does the same.
  await pool.query(`update events set instructor_id = $2, name = 'Private Lesson' where id = $1`, [event, id.sam]);
  assert.deepEqual((await settle(at('10:30'))).filter(one => one.channel === 'sms').map(one => one.to).sort(), ['+16085550111', '+16085550122']);
  await pool.query(`update events set cancelled_at = now() where id = $1`, [event]);
  await settle(at('10:40'));
  assert.deepEqual(sent.map(one => one.to).sort(), ['+16085550111', 'sam@staff.example.test']);
  assert.match(texts()[0], /^LVLUP: Canceled: /);
});

test('quick changes are one message or none', async () => {
  const [first, second] = [await slot(), await slot({ start_time: '17:00', end_time: '17:30' })];
  await turnOn();
  // Booked and undone before the second look.
  const undone = await add(first);
  await run(at('10:05'));
  await cancel(first, undone);
  assert.deepEqual(await settle(at('10:10')), []);

  // Moved and moved back.
  const reg = await add(first);
  await settle(at('10:20'));
  await move(reg, second);
  sent = [];
  await run(at('10:30'));
  await move(reg, first);
  assert.deepEqual(await settle(at('10:35')), []);

  // Canceled, then booked again at another time by hand: a move, not two messages.
  await cancel(first, reg);
  sent = [];
  await run(at('10:45'));
  await add(second);
  await run(at('10:50')); await run(at('10:55'));
  assert.equal(sent.length, 2);
  assert.match(texts()[0], /moved to .* at 5:00 PM.* It was .* at 4:00 PM/);

  // Somebody who keeps changing it does not hold it back for good.
  sent = [];
  for (let i = 0; i < 6; i += 1) {
    await edit(second, { startTime: `17:0${i + 1}`, endTime: '17:45' });
    await run(plus(at('11:00'), i * 5 + 1));
  }
  assert.equal(texts().length, 1);
});

test('two students booked into one slot are one message', async () => {
  const event = await slot({ capacity: 2, member_price_cents: 3000 });
  await turnOn();
  await add(event); await add(event, id.casey);
  await pool.query(`update event_registrations set payment_status = 'paid', amount_paid_cents = 3000 where member_id = $1`, [id.riley]);
  const [text] = texts(await settle(at('10:05')));
  assert.equal(sent.length, 2);
  assert.match(text, /Riley S\. \(paid\)/);
  assert.match(text, /Casey S\. \(not paid yet\)/);
  assert.ok(text.length <= 160, text);
});

test('no text at night: an email goes at once, and at 8 AM one text says what is still true', async () => {
  const [first, second] = [await slot(), await slot({ start_time: '17:00', end_time: '17:30' })];
  await turnOn(at('20:00'));
  const night = inDays(3), morning = inDays(4);
  const reg = await add(first);
  assert.deepEqual((await settle(at('21:01', night))).map(one => one.channel), ['email']);
  await move(reg, second);
  assert.deepEqual((await settle(at('22:00', night))).map(one => one.channel), ['email']);
  const casey = await add(first, id.casey);
  await settle(at('23:00', night));
  await cancel(first, casey);
  await settle(at('23:30', night));
  assert.deepEqual(await settle(at('07:50', morning)), []);
  sent = [];
  await run(at('08:00', morning));
  assert.deepEqual(texts(), [`LVLUP: New private lesson with Riley S. on ${dayLabel(DAY)} at 5:00 PM, LVLUP Waunakee. Free.`]);
  assert.equal(sent.length, 1);
});

test('a lesson for today booked after hours still emails, and one about to start is told right away', async () => {
  const today = inDays(3);
  const event = await slot({ starts_on: today, ends_on: today, start_time: '22:15', end_time: '22:45' });
  await turnOn(at('21:00', today));
  await add(event);
  sent = [];
  await run(at('21:30', today));
  assert.deepEqual(sent.map(one => one.channel), ['email']);
  assert.deepEqual(await settle(at('08:00', inDays(4))), [], 'the lesson is over, so no text in the morning');
});

test('a GymDesk load tells nobody, a staff change on what it loaded does', async () => {
  const [other, mine] = [await slot({ start_time: '18:00', end_time: '18:30' }), await slot({ start_time: '19:00', end_time: '19:30' })];
  await turnOn();
  const ownReg = await add(mine, id.casey);
  const load = async (batch: string, over: Record<string, unknown> = {}, reg: Record<string, unknown> = {}) => {
    const none = { insert: [], update: [], unchanged: 0 };
    const event = { adoptedId: null, locationId: 'waunakee', name: 'Private Lesson with Coach Sam', eventType: 'other', startsOn: DAY, startTime: '15:00', endTime: '15:30', capacity: 1, priceCents: 3000, memberPriceCents: 3000, nonMemberPriceCents: 3000, brand: 'lvlup', registered: 1, waitlistCount: 0, rankAdvancement: false, tournament: false, showInLvlup: true, brands: ['lvlup'], cancelled: false, sessionRef: 'pl1', ...over };
    const seat = { locationId: 'waunakee', sessionRef: 'pl1', memberId: id.riley, leadId: null, familyId: id.family, status: 'registered', ref: 'c'.repeat(64), bookedAt: '2026-12-01 10:00', amountPaidCents: 3000, paymentStatus: 'paid', paidOn: '2026-12-01', importedPaymentId: null, waitlistPosition: null, memberKey: '', startsOn: event.startsOn, startTime: event.startTime, ...reg };
    const reserved = { ...event, name: 'Private Lesson with Coach Sam, reserved for Drew Example', sessionRef: 'pl2', startTime: '14:00', endTime: '14:30' };
    const diff = new Proxy({ events: { ...none, insert: [event, reserved] }, registrations: { ...none, insert: [seat] } } as any, { get: (t, key: string) => t[key] || none }) as RegistrationDiff;
    const plan = new Proxy({ batch } as any, { get: (t, key: string) => t[key] || [] }) as RegistrationPlan;
    for (const statement of statementsFor(plan, diff)) await pool.query(statement.sql, statement.params);
  };
  await settle(at('10:05'));
  await load('load-1');
  assert.deepEqual(await settle(at('10:20')), []);
  const reg = (await pool.query(`select id from event_registrations where source = 'gymdesk_import'`)).rows[0].id;
  // Another file moves it to another time, and a third one cancels it.
  await load('load-2', { startTime: '15:30', endTime: '16:00' });
  assert.deepEqual(await settle(at('10:30')), []);
  await load('load-3', { startTime: '15:30', endTime: '16:00' }, { status: 'cancelled' });
  assert.deepEqual(await settle(at('10:40')), []);
  await load('load-4', { startTime: '15:30', endTime: '16:00' });
  assert.deepEqual(await settle(at('10:50')), []);
  // Staff move the loaded sign-up to a slot made here, and one made here to a loaded slot.
  await move(reg, other);
  const [text] = texts(await settle(at('11:00')));
  assert.match(text, /^LVLUP: Private lesson with Riley S\. moved to .* at 6:00 PM.* It was .* at 3:30 PM\. Paid\.$/);
  const loaded = (await pool.query(`select id from events where gymdesk_session_ref = 'pl1' and start_time = '15:30'`)).rows[0].id;
  await move(ownReg, loaded);
  assert.match(texts(await settle(at('11:10')))[0], /Casey S\. moved to/);
});

test('a slot that is reserved by name counts, and putting the student on the roster says nothing new', async () => {
  await turnOn();
  const event = await slot({ name: 'Private Lesson with Coach Sam (at Waunakee) reserved for Riley Sample', location_id: 'verona' });
  const [text] = texts(await settle(at('10:05')));
  assert.equal(text, `LVLUP: New private lesson with Riley S. on ${dayLabel(DAY)} at 4:00 PM, LVLUP Waunakee. Payment: see the CRM.`);
  const reg = (await pool.query(`insert into event_registrations (event_id, member_id, family_id, status) values ($1, $2, $3, 'registered') returning id`, [event, id.riley, id.family])).rows[0].id;
  assert.deepEqual(await settle(at('10:15')), []);
  await pool.query(`update event_registrations set status = 'cancelled' where id = $1`, [reg]);
  assert.match(texts(await settle(at('10:25')))[0], /^LVLUP: Canceled: private lesson with Riley S\./);
  await pool.query(`update events set name = 'Private Lesson with Coach Sam reserved for Drew Example' where id = $1`, [event]);
  assert.match(texts(await settle(at('10:35')))[0], /New private lesson with Drew E\./);
});

test('waiting for a spot is not a lesson, and other events are nobody\'s business', async () => {
  const event = await slot();
  await turnOn();
  await pool.query(`insert into event_registrations (event_id, member_id, family_id, status) values ($1, $2, $3, 'waitlisted')`, [event, id.riley, id.family]);
  await add(await slot({ name: 'Buddy Night with Coach Sam', capacity: 20 }), id.casey);
  assert.deepEqual(await settle(at('10:05')), []);
  await pool.query(`update event_registrations set status = 'registered' where event_id = $1`, [event]);
  assert.equal(texts(await settle(at('10:15'))).length, 1);
});

test('the evening before: one message with all of tomorrow, also for lessons from before the switch', async () => {
  const eve = inDays(19);
  const two = await slot({ start_time: '17:00', end_time: '17:30' });
  await add(await slot({ member_price_cents: 3000 })); await add(two, id.casey);
  await slot({ start_time: '18:00' }); // nobody on it
  await turnOn(at('12:00', eve));
  assert.deepEqual(await settle(at('17:50', eve)), []);
  sent = [];
  for (const time of ['18:00', '18:05', '18:10', '20:55', '21:05', '23:55']) await run(at(time, eve));
  assert.deepEqual(texts(), [`LVLUP: Private lessons tomorrow, ${dayLabel(DAY)}: 4:00 PM Riley S. (not paid yet), 5:00 PM Casey S. (free), LVLUP Waunakee.`]);
  assert.deepEqual(subjects(), [`Your private lessons tomorrow, ${dayLabel(DAY)}`]);
  assert.match(sent.find(one => one.channel === 'email')!.text, /4:00 PM to 4:30 PM: Riley S\. \(not paid yet\)/);
  assert.ok(sent.every(one => !/toni|0122/.test(one.to)), 'nothing for somebody with no lessons');
  assert.deepEqual(await settle(at('18:00', inDays(25))), []);
});

test('a contact that is not set hears nothing, and nothing piles up for later', async () => {
  await contact('sam', { byEmail: false, byText: false });
  const event = await slot();
  await turnOn();
  const reg = await add(event);
  assert.deepEqual(await settle(at('10:05')), []);
  assert.equal((await pool.query(`select 1 from lesson_alert_outbox`)).rowCount, 0);
  await contact('sam', { byEmail: false });
  assert.deepEqual(await settle(at('10:15')), []);
  await cancel(event, reg);
  assert.deepEqual((await settle(at('10:25'))).map(one => one.channel), ['sms']);
  // A login that was turned off gets no email.
  await contact('sam');
  await pool.query(`update staff_users set active = false where id = $1`, [id.samLogin]);
  await add(event);
  assert.deepEqual((await settle(at('10:35'))).map(one => one.channel), ['sms']);
  assert.match(JSON.stringify(ok(await api('GET', '/v1/private-lessons/alerts')).body.instructors), /The staff login is turned off/);
  await pool.query(`update staff_users set active = true`);
});

test('STOP is respected and shown, and START brings it back', async () => {
  const event = await slot();
  await turnOn();
  await suppress(pool, 'sms', '+16085550111', 'sms_stop');
  const reg = await add(event);
  assert.deepEqual((await settle(at('10:05'))).map(one => one.channel), ['email']);
  assert.equal((await pool.query(`select status from lesson_alert_outbox where channel = 'sms'`)).rows[0].status, 'stopped');
  const view = async () => ok(await api('GET', '/v1/private-lessons/alerts')).body.instructors.find((one: any) => one.id === id.sam);
  assert.deepEqual([(await view()).textsStopped, (await view()).reachedBy, (await view()).problems[0]], [true, ['email'], 'They texted STOP, so no text goes out. To get texts again, they text START to (608) 200-2480.']);
  await unsuppress(pool, 'sms', '+16085550111');
  await cancel(event, reg);
  assert.equal(texts(await settle(at('10:15'))).length, 1);
  assert.equal((await view()).textsStopped, false);
});

test('an instructor who stopped newsletters still gets these emails, a mailbox that bounced does not, and the page says the same', async () => {
  const event = await slot();
  await turnOn();
  const view = async () => ok(await api('GET', '/v1/private-lessons/alerts')).body.instructors.find((one: any) => one.id === id.sam);
  await suppress(pool, 'email', 'sam@staff.example.test', 'email_unsubscribe');
  await stopNewsletters(pool, 'sam@staff.example.test', 'link');
  const reg = await add(event);
  assert.deepEqual((await settle(at('10:05'))).map(one => one.channel).sort(), ['email', 'sms']);
  assert.deepEqual([(await view()).reachedBy, (await view()).problems], [['email', 'text'], []]);
  await suppress(pool, 'email', 'sam@staff.example.test', 'bounced');
  await cancel(event, reg);
  assert.deepEqual((await settle(at('10:15'))).map(one => one.channel), ['sms']);
  assert.deepEqual([(await view()).reachedBy, (await view()).problems], [['text'], ['The email address on the staff login does not work.']]);
});

test('two runs at once, a crash in the middle, and a lost answer never send twice', async () => {
  const event = await slot();
  await turnOn();
  let reg = await add(event);
  await run(at('10:05'));
  sent = [];
  await Promise.all([run(at('10:10')), run(at('10:10')), run(at('10:10'))]);
  await run(at('10:15'));
  assert.equal(sent.length, 2);

  // The Worker stops after the comparison and before the save: nothing is lost and nothing is double.
  await cancel(event, reg);
  await run(at('10:20'));
  const dying = { query: (...a: any[]) => pool.query(...a), connect: async () => {
    const client = await pool.connect();
    return { release: () => client.release(), query: (sql: string, params?: unknown[]) => { if (sql === 'commit') return client.query('rollback').then(() => { throw new Error('stopped'); }); return client.query(sql, params); } };
  } };
  sent = [];
  await assert.rejects(run(at('10:25'), LIVE, dying));
  assert.equal((await pool.query(`select 1 from lesson_alert_outbox where kind = 'canceled'`)).rowCount, 0);
  await run(at('10:30'));
  assert.equal(sent.length, 2);

  // It stops right after the service was asked. The email is asked again with the same key, the text is not.
  reg = await add(event);
  await run(at('10:40'));
  sent = [];
  const stops = { connect: () => pool.connect(), query: (sql: string, params?: unknown[]) => /^(insert into outbound_message_log|update lesson_alert_outbox set status = \$2)/.test(sql.trim()) ? Promise.reject(new Error('stopped')) : pool.query(sql, params) };
  await assert.rejects(run(at('10:45'), LIVE, stops));
  await run(at('11:00')).catch(() => undefined);
  await run(at('11:15')); await run(at('11:30'));
  assert.deepEqual([texts().length, subjects().length], [1, 1]);

  await cancel(event, reg);
  await run(at('12:00'));
  sent = []; trouble = ['lost', 'lost'];
  await run(at('12:05')); await run(at('12:10')); await run(at('12:20'));
  assert.deepEqual([texts().length, subjects().length], [1, 1]);
  assert.deepEqual((await pool.query(`select channel, status from lesson_alert_outbox where kind = 'canceled' order by created_at desc, channel limit 2`)).rows, [{ channel: 'email', status: 'sent' }, { channel: 'sms', status: 'unclear' }]);
});

test('the test list and a channel that is off send nothing, and nothing waits for later', async () => {
  const event = await slot();
  await turnOn();
  await add(event);
  await run(at('10:05'), {});
  sent = [];
  await run(at('10:10'), { EMAIL_DELIVERY_ENABLED: '1' } as OutboundEnv);
  assert.deepEqual((await pool.query(`select channel, status, reason from lesson_alert_outbox order by channel`)).rows,
    [{ channel: 'email', status: 'off', reason: 'allowlist' }, { channel: 'sms', status: 'off', reason: 'delivery_off' }]);
  await run(at('10:15'));
  assert.deepEqual(sent, []);
});

test('Go Ninja lessons go out under the Go Ninja name and number', async () => {
  const event = await slot({ location_id: 'goninjaW', brand: 'goninja' });
  await turnOn();
  await add(event);
  await settle(at('10:05'));
  assert.deepEqual(sent.map(one => one.from).sort(), ['Go Ninja <desk@goninja.example.test>', 'MG-goninja']);
  assert.match(texts()[0], /^Go Ninja: New private lesson with Riley S\. .*, Go Ninja Waunakee\./);
});

test('no family or public page can read how to reach an instructor', async () => {
  await slot();
  const pages: Array<[string, any]> = [
    ['/v1/family/private-lessons', parent()], ['/v1/family/events', parent()], ['/v1/family/reservations', parent()], ['/v1/family/schedule', parent()],
    ['/v1/public/events', null], ['/v1/events', parent()], ['/v1/private-lessons/instructors', staff('front_desk')], ['/v1/private-lessons/instructors', staff('coach')],
  ];
  for (const [path, who] of pages) {
    const res = await api('GET', path, null, who);
    assert.doesNotMatch(res.text, /5550111|555-0111|sam@staff|toni@staff|by_text|byText/, path);
  }
  assert.match((await api('GET', '/v1/family/private-lessons', null, parent())).text, /Coach Sam/);
  for (const who of [parent(), null, staff('front_desk'), staff('coach'), token('staff', { locationIds: ['waunakee'], roleAssumed: true })]) {
    const res = await api('GET', '/v1/private-lessons/alerts', null, who);
    assert.ok([401, 403].includes(res.status), String(res.status));
    assert.doesNotMatch(res.text, /555/);
    assert.ok([401, 403].includes((await api('PUT', `/v1/private-lessons/instructors/${id.sam}/alerts`, { mobile: '6085550133', byEmail: false, byText: true }, who)).status));
  }
  // Only these files know the table.
  const { readdirSync } = await import('node:fs');
  const dir = new URL('../src/', import.meta.url);
  assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.ts') && readFileSync(new URL(name, dir), 'utf8').includes('instructor_alert_contacts')).sort(),
    ['inbound-match.ts', 'lesson-alert-admin.ts', 'lesson-alerts.ts']);
});

test('a manager sets it for their own schools only, and wrong numbers are refused', async () => {
  const path = `/v1/private-lessons/instructors/${id.sam}/alerts`;
  const good = { staffUserId: id.samLogin, mobile: '608.555.0133', byEmail: true, byText: true };
  const res = ok(await api('PUT', path, good, staff('school_lead')));
  assert.deepEqual([res.body.canSwitch, res.body.instructors.find((one: any) => one.id === id.sam).mobile], [false, '+16085550133']);
  assert.equal((await api('PUT', path, good, staff('school_lead', ['verona']))).status, 403);
  assert.equal(ok(await api('GET', '/v1/private-lessons/alerts', null, staff('school_lead', ['verona']))).body.instructors.length, 0);
  for (const [over, words] of [
    [{ mobile: '555-0133' }, 'Enter a US mobile number with 10 digits.'], [{ mobile: '' }, 'Add a mobile number to send texts.'],
    [{ staffUserId: null }, 'Choose the staff login to send emails.'], [{ staffUserId: id.family }, 'Choose a staff login from the list.'], [{ byText: 'yes' }, 'Text must be on or off.'],
  ] as const) {
    const bad = await api('PUT', path, { ...good, ...over });
    assert.deepEqual([bad.status, bad.body.error.message], [400, words]);
  }
  const log = (await pool.query(`select detail::text as d from audit_log where action = 'instructor_alerts_changed'`)).rows.map((row: any) => row.d).join();
  assert.match(log, /saved/);
  assert.doesNotMatch(log, /5550133/);
});

test('messages to an instructor stay out of family conversations, and an answer lands at the school under their name', async () => {
  const event = await slot();
  await turnOn();
  await add(event);
  await settle(at('10:05'));
  const logged = (await pool.query(`select kind, member_id, preview, payload from outbound_message_log`)).rows;
  assert.deepEqual(logged.map((row: any) => [row.kind, row.member_id, row.preview, row.payload]), Array(2).fill(['lesson_alert', null, 'Message to a private lesson instructor.', null]));
  assert.deepEqual(ok(await api('GET', '/v1/messages/history')).body.items, []);
  const said = { channel: 'sms' as const, body: 'Thanks, see you then', providerMessageId: 'SM1', schools: ['waunakee', 'eastmad', 'verona', 'deforest'] };
  await recordInbound(pool, { ...said, from: '+16085550111' });
  await recordInbound(pool, { ...said, from: '+16085550199', providerMessageId: 'SM2' });
  const rows = (await pool.query(`select contact_name, contact_relation, location_id, member_id is not null as family from inbound_messages order by provider_message_id`)).rows;
  assert.deepEqual(rows[0], { contact_name: 'Sam Coachman', contact_relation: 'Instructor', location_id: 'waunakee', family: false });
  assert.equal(rows[1].family, true, 'a parent stays a parent');
  const talk = ok(await api('GET', '/v1/messages/conversations')).body.conversations.find((one: any) => one.name === 'Sam Coachman');
  const open = ok(await api('GET', '/v1/messages/conversations/' + talk.id)).body;
  assert.equal(open.messages.length, 1, 'our own message is not shown in it');
});

const HELD = 'Private Lesson with Coach Sam, reserved for Riley Sample';
/** What a GymDesk file leaves on a slot and on a sign-up. */
const fromGymdesk = async (event: string, reg = '', batch = 'load-1') => {
  await pool.query(`update events set import_batch = $2 where id = $1`, [event, batch]);
  if (reg) await pool.query(`update event_registrations set source = 'gymdesk_import', import_batch = $2, payment_status = 'paid' where id = $1`, [reg, batch]);
};
const rename = (event: string, name: string) => edit(event, { name });
const LATER = inDays(22);

for (const kind of ['CRM', 'GymDesk']) {
  test(`a student moved off a slot with their name on it (${kind}): one message, and the name left behind is no lesson`, async () => {
    const [first, second] = [await slot({ name: HELD }), await slot({ starts_on: LATER, ends_on: LATER, start_time: '18:00', end_time: '18:30' })];
    const reg = await add(first);
    if (kind === 'GymDesk') { await fromGymdesk(first, reg); await fromGymdesk(second); }
    await turnOn();
    await move(reg, second);
    assert.equal((await settle(at('10:10'))).length, 2);
    assert.match(texts()[0], /^LVLUP: Private lesson with Riley S\. moved to .* at 6:00 PM.* It was .* at 4:00 PM\./);
    assert.equal(texts().length, 1);
    assert.deepEqual(await settle(at('10:20')), []);
    // Another change to the slot does not bring the name back, and no reminder has it.
    await edit(first, { name: 'Private Lesson with Coach Sam , Reserved For:  riley sample', startTime: '16:15', endTime: '16:45' });
    assert.deepEqual(await settle(at('10:30')), []);
    assert.deepEqual(await settle(at('18:00', inDays(19))), []);
    // Staff write another name on it: that is a lesson.
    await rename(first, 'Private Lesson with Coach Sam, reserved for Casey Sample');
    assert.ok(texts(await settle(at('18:20', inDays(19)))).some(text => /New private lesson with Casey S\./.test(text)));
  });
}

test('a name left behind before the switch, or between two looks, is no lesson either', async () => {
  const [first, second, third] = [await slot({ name: HELD }), await slot({ start_time: '18:00', end_time: '18:30' }), await slot({ start_time: '19:00', end_time: '19:30', name: HELD.replace('Riley', 'Casey') })];
  await move(await add(first), second);
  await turnOn();
  // Put on the roster and moved away before anybody looked: the hold itself is what moved.
  await move(await add(third, id.casey), await slot({ start_time: '20:00', end_time: '20:30' }));
  assert.equal((await settle(at('10:10'))).length, 2);
  assert.match(texts()[0], /Casey S\. moved to .* at 8:00 PM.* It was .* at 7:00 PM/);
  sent = [];
  await run(at('18:00', inDays(19)));
  assert.equal(texts().length, 1);
  assert.match(texts()[0], /: 6:00 PM Riley S\. \(free\), 8:00 PM Casey S\. \(free\), LVLUP Waunakee\.$/);
});

test('somebody else put on a reserved slot by mistake does not use up the name on it', async () => {
  const event = await slot({ name: 'Private Lesson with Coach Sam, reserved for Drew Example' });
  await turnOn();
  const reg = await add(event);
  await run(at('10:05'));
  await cancel(event, reg);
  assert.deepEqual(await settle(at('10:10')), [], 'Drew still has the lesson');
  sent = [];
  await run(at('18:00', inDays(19)));
  assert.match(texts()[0], /4:00 PM Drew E\./);
});

test('a preferred name on the roster and the full name on the slot are one student', async () => {
  await pool.query(`update members set preferred_name = 'Ry' where id = $1`, [id.riley]);
  try {
    const event = await slot({ name: HELD });
    await turnOn();
    const reg = await add(event);
    assert.deepEqual(await settle(at('10:10')), [], 'the hold was told, and Ry is Riley');
    await cancel(event, reg);
    await settle(at('10:20'));
    assert.deepEqual(texts(), [`LVLUP: Canceled: private lesson with Ry S. on ${dayLabel(DAY)} at 4:00 PM, LVLUP Waunakee.`]);
    await add(event);
    await settle(at('10:30'));
    assert.deepEqual(texts(), [`LVLUP: New private lesson with Ry S. on ${dayLabel(DAY)} at 4:00 PM, LVLUP Waunakee. Free.`]);
  } finally { await pool.query(`update members set preferred_name = null where id = $1`, [id.riley]); }
  // A lead signs up with the parent's name, and the slot may have either one.
  const lead = (await pool.query(`insert into leads (location_id, guardian_name, child_name, email) values ('waunakee', 'Morgan Example', 'Drew Example', 'morgan@example.test') returning id`)).rows[0].id;
  const other = await slot({ name: 'Private Lesson with Coach Sam, reserved for Morgan Example', start_time: '17:00', end_time: '17:30' });
  await settle(at('10:40'));
  const reg = (await pool.query(`insert into event_registrations (event_id, lead_id, status) values ($1, $2, 'registered') returning id`, [other, lead])).rows[0].id;
  assert.deepEqual(await settle(at('10:50')), []);
  await pool.query(`update event_registrations set status = 'cancelled' where id = $1`, [reg]);
  assert.deepEqual(texts(await settle(at('11:00'))).map(text => text.slice(0, 48)), ['LVLUP: Canceled: private lesson with Drew E. on ']);
});

test('a slot reserved by name again after a cancel is a new lesson, and is in the reminder', async () => {
  const event = await slot();
  await turnOn();
  const reg = await add(event);
  await settle(at('10:10'));
  await cancel(event, reg);
  assert.match(texts(await settle(at('10:20')))[0], /Canceled/);
  await rename(event, HELD);
  await settle(at('10:30'));
  assert.deepEqual(texts(), [`LVLUP: New private lesson with Riley S. on ${dayLabel(DAY)} at 4:00 PM, LVLUP Waunakee. Payment: see the CRM.`]);
  sent = [];
  await run(at('18:00', inDays(19)));
  assert.match(texts()[0], /4:00 PM Riley S\. \(payment: see the CRM\)/);
  // The sign-up is traded for a name on the slot in one go: the lesson never went away.
  const two = await slot({ start_time: '17:00', end_time: '17:30' });
  const again = await add(two);
  await settle(at('18:10', inDays(19)));
  await cancel(two, again);
  await rename(two, HELD);
  await pool.query(`update events set start_time = '17:00', end_time = '17:30' where id = $1`, [two]);
  assert.deepEqual(await settle(at('18:20', inDays(19))), []);
});

test('a lesson whose day has passed is told when staff give it a new day, wherever it came from', async () => {
  const past = inDays(2);
  const [dated, moved, own, target] = [
    await slot({ starts_on: past, ends_on: past }), await slot({ starts_on: past, ends_on: past, start_time: '17:00', end_time: '17:30' }),
    await slot({ starts_on: past, ends_on: past, start_time: '18:00', end_time: '18:30' }), await slot({ start_time: '19:00', end_time: '19:30' })];
  const regs = [await add(dated), await add(moved, id.casey), await add(own)];
  await fromGymdesk(dated, regs[0]); await fromGymdesk(moved, regs[1]);
  await turnOn(at('10:00', past));
  assert.deepEqual(await settle(at('10:00')), []);
  await edit(dated, {});
  await move(regs[1], target);
  await edit(own, { startTime: '18:00', endTime: '18:30' });
  await settle(at('10:10'));
  assert.deepEqual(texts().map(text => text.replace(/^LVLUP: New private lesson with (\w+) S\. on .* at (\d+:\d+ PM), .*$/, '$1 $2')).sort(), ['Casey 7:00 PM', 'Riley 4:00 PM', 'Riley 6:00 PM']);
  // What a later file writes still counts as told, and what staff do to it after that does not.
  const loaded = await slot({ starts_on: past, ends_on: past, start_time: '20:00', end_time: '20:30' });
  const seat = await add(loaded, id.casey);
  await fromGymdesk(loaded, seat, 'load-2');
  const fresh = await slot({ start_time: '20:00', end_time: '20:30' });
  await fromGymdesk(fresh, await add(fresh), 'load-2');
  assert.deepEqual(await settle(at('10:20')), []);
  await edit(loaded, { startTime: '20:00', endTime: '20:30' });
  assert.match(texts(await settle(at('10:30')))[0], /New private lesson with Casey S\. .* at 8:00 PM/);
});

test('a GymDesk lesson with no payment here is never called not paid', async () => {
  const eve = inDays(19);
  const [open, unknown, mine] = [await slot({ member_price_cents: 3000 }), await slot({ member_price_cents: 3000, start_time: '17:00', end_time: '17:30' }), await slot({ member_price_cents: 3000, start_time: '18:00', end_time: '18:30' })];
  for (const [event, status] of [[open, null], [unknown, 'unknown']] as const) {
    const reg = await add(event);
    await fromGymdesk(event, reg);
    await pool.query(`update event_registrations set payment_status = $2 where id = $1`, [reg, status]);
  }
  await add(mine);
  await turnOn(at('12:00', eve));
  sent = [];
  await run(at('18:00', eve));
  assert.deepEqual(texts(), [`LVLUP: Private lessons tomorrow, ${dayLabel(DAY)}: 4:00 PM Riley S. (payment: see the CRM), 5:00 PM Riley S. (payment: see the CRM), 6:00 PM Riley S. (not paid yet), LVLUP Waunakee.`]);
});

test('a name in fancy letters, or a lesson the database refuses, does not stop the others', async () => {
  const guest = (await pool.query(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'waunakee', '𝓡𝓲𝓵𝓮𝔂', '𝓢𝓪𝓶𝓹𝓵𝓮', 'active') returning id`, [id.family])).rows[0].id;
  const [first, second] = [await slot(), await slot({ start_time: '17:00', end_time: '17:30' })];
  const reg = await add(first, guest);
  ok(await api('PUT', '/v1/private-lessons/alerts', { on: true }));
  await run(at('10:00'));
  await cancel(first, reg);
  await add(second, id.casey);
  assert.equal(texts(await settle(at('10:10'))).length, 2);
  assert.match(texts().join(), /Canceled: private lesson with Riley S\./);

  // Something else about one lesson that cannot be saved.
  const bad = await add(first);
  await pool.query(`create function lesson_alert_test_stop() returns trigger language plpgsql as $f$ begin raise exception 'no'; end $f$;
    create trigger lesson_alert_test_stop before insert or update on lesson_alert_state for each row when (new.sign_up = 'reg:${bad}') execute function lesson_alert_test_stop()`);
  const said: string[] = [];
  const log = console.error;
  console.error = (line: string) => { said.push(line); };
  try {
    const third = await slot({ start_time: '18:00', end_time: '18:30' });
    await add(third, id.casey);
    assert.equal(texts(await settle(at('10:30'))).length, 1);
    assert.match(texts()[0], /Casey S\. .* at 6:00 PM/);
    assert.match(said.join(), new RegExp(`lesson_alert_skipped.*reg:${bad}`));
    assert.doesNotMatch(said.join(), /Riley|Sample/);
    ok(await api('PUT', '/v1/private-lessons/alerts', { on: false }));
    assert.equal(ok(await api('PUT', '/v1/private-lessons/alerts', { on: true })).body.on, true, 'the owner can still turn it on');
  } finally {
    console.error = log;
    await pool.query('drop trigger lesson_alert_test_stop on lesson_alert_state; drop function lesson_alert_test_stop()');
  }
});

test('an instructor who answers is shown by name, and the number only to who may see it', async () => {
  const from = { channel: 'sms' as const, from: '+16085550111', schools: ['waunakee', 'eastmad', 'verona', 'deforest'] };
  await recordInbound(pool, { ...from, body: 'Thanks', providerMessageId: 'SM1' });
  await recordInbound(pool, { ...from, channel: 'email', from: 'Sam@staff.example.test', schools: ['waunakee'], body: 'Thanks', providerMessageId: 'EM1' });
  await recordInbound(pool, { ...from, from: '+16085550199', body: 'Hi', providerMessageId: 'SM2' });
  // A message from before their number was saved has no name on it.
  await pool.query(`insert into inbound_messages (channel, from_address, location_id, body, provider_message_id, received_at) values ('sms', '+16085550111', 'waunakee', 'Before', 'SM0', now() - interval '1 day')`);
  const look = async (who: any) => {
    const list = ok(await api('GET', '/v1/messages/conversations', null, who));
    const talk = list.body.conversations.find((one: any) => one.name === 'Sam Coachman' && one.channel === 'sms');
    const open = ok(await api('GET', '/v1/messages/conversations/' + talk.id, null, who));
    const log = ok(await api('GET', '/v1/messages/history', null, who));
    return { talk, open, log, all: list.text + open.text + log.text };
  };
  const PRIVATE = /5550111|555-0111|sam@staff/i;
  for (const who of [staff('front_desk'), staff('coach'), token('staff', { locationIds: ['waunakee'], roleAssumed: true, email: 'guess@example.test' })]) {
    const { talk, open, log, all } = await look(who);
    assert.doesNotMatch(all, PRIVATE);
    assert.deepEqual([talk.address, talk.relation, open.body.conversation.address, open.body.conversation.name], ['the number ending in 11', 'Instructor', 'the number ending in 11', 'Sam Coachman']);
    assert.deepEqual(log.body.items.filter((one: any) => /Thanks|Before/.test(one.body)).map((one: any) => [one.party, one.from]).sort(), [['Sam Coachman', 'the number ending in 11'], ['Sam Coachman', 'their staff email'], ['the number ending in 11', 'the number ending in 11']]);
    assert.match(all, /\+16085550199/, 'a parent is shown as before');
  }
  for (const who of [owner(), staff('school_lead')]) assert.equal((await look(who)).talk.address, '+16085550111');
  // The instructor also covers a school this manager does not have.
  await pool.query(`update private_lesson_instructors set location_ids = '{waunakee,verona}' where id = $1`, [id.sam]);
  assert.doesNotMatch((await look(staff('school_lead'))).all, PRIVATE);
  await pool.query(`update private_lesson_instructors set location_ids = '{waunakee}' where id = $1`, [id.sam]);
  // The number was taken off again: nobody knows whose it is, so only an owner sees it.
  await contact('sam', { mobile: '', byText: false, byEmail: false, staffUserId: null });
  assert.doesNotMatch((await look(staff('school_lead'))).all, PRIVATE);
  assert.equal((await look(owner())).talk.address, '+16085550111');
  await contact('sam');
  // An answer from the desk does not name it either, there or in the list of what went out.
  const { talk } = await look(staff('front_desk'));
  await pool.query(`insert into outbound_message_log (kind, channel, location_id, status, idempotency_key, payload, preview) values ('broadcast', 'sms', 'waunakee', 'sent', 'staff-message:x:1', '{"to":"+16085550111","text":"See you"}', 'See you')`);
  const { log, all } = await look(staff('front_desk'));
  assert.doesNotMatch(all, PRIVATE);
  assert.equal(log.body.items.find((one: any) => one.body === 'See you').to, 'the number ending in 11');
  const said = await api('POST', `/v1/messages/conversations/${talk.id}/reply`, { body: 'See you then', sendId: 'a0000000-0000-4000-8000-00000000000a' }, staff('front_desk'));
  assert.doesNotMatch(said.text, PRIVATE);
});

test('the name on the slot decides when it names another instructor', () => {
  const all = [{ id: 'a', patterns: ['sam'] }, { id: 'b', patterns: ['toni'] }, { id: 'c', patterns: ['coach samson'] }];
  const who = (name: string, instructor_id: string | null = null) => instructorOf({ name, instructor_id }, all);
  assert.deepEqual([who('Private Lesson Toni'), who('Private Lesson Toni', 'a'), who('Private Lesson', 'a'), who('Private Lesson'), who('Private Lesson Coach Samson'), who('Private Lesson Sam reserved for Toni S'), who('Private Lesson Sam and Toni', 'b')],
    ['b', 'b', 'a', null, 'c', 'a', 'b']);
});

test('254 runs twice and keeps what is saved, is closed to the public roles, and comes off again', async () => {
  const sql = (name: string) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
  const checks = async () => (await pool.query(`select conname, pg_get_constraintdef(oid) as def from pg_constraint where conname in ('crm_feature_flags_key_check', 'outbound_message_log_kind_check') order by 1`)).rows;
  const names = (rows: any[]) => rows.map(row => (row.def.match(/'([a-z0-9_]+)'/g) || []).sort());
  await pool.query(`update crm_feature_flags set enabled = true where key = 'lesson_alerts'`);
  const saved = await checks();
  await pool.query(sql('254_lesson_alerts.sql'));
  assert.deepEqual(await checks(), saved);
  assert.equal((await pool.query(`select 1 from instructor_alert_contacts`)).rowCount, 2);
  assert.equal((await pool.query(`select enabled from crm_feature_flags where key = 'lesson_alerts'`)).rows[0].enabled, true);
  await assert.rejects(pool.query(sql('undo/254_lesson_alerts.sql')), /lesson_alerts is on/);
  await pool.query(`update crm_feature_flags set enabled = false where key = 'lesson_alerts'`);
  await pool.query(sql('undo/254_lesson_alerts.sql'));
  assert.deepEqual(names(await checks()), names(saved).map(list => list.filter((name: string) => !/lesson_alert/.test(name))));
  assert.equal((await pool.query(`select 1 from schema_migrations where name like '254%'`)).rowCount, 0);
  assert.equal((await pool.query(`select to_regclass('audit_log_moved_off_idx') as i`)).rows[0].i, null);
  // The new Worker before the SQL: the job does nothing, and booking still works.
  assert.equal((await run(at('10:00'))).on, false);
  await recordInbound(pool, { channel: 'sms', from: '+16085550111', body: 'hi', providerMessageId: 'SM9', schools: ['waunakee'] });
  assert.equal((await pool.query(`select 1 from inbound_messages where provider_message_id = 'SM9'`)).rowCount, 1);
  // Messages still opens, and the number of an instructor who wrote before stays private.
  await pool.query(`update inbound_messages set contact_relation = 'Instructor', contact_name = 'Sam Coachman' where provider_message_id = 'SM9'`);
  assert.equal(ok(await api('GET', '/v1/messages/conversations', null, staff('school_lead'))).body.conversations[0].address, 'the number ending in 11');
  await migrate(pool);
  assert.deepEqual(names(await checks()), names(saved));
});
