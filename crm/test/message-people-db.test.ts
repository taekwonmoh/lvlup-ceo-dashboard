/**
 * Messages as threads: one row per person or family, both directions, with system messages apart.
 * Real Postgres, fake senders, invented people.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import pg from 'pg';
import { migrate } from '../src/migrate.ts';
import type { Actor } from '../src/auth.ts';
import { handleConversations } from '../src/conversations.ts';
import type { EmailMessage } from '../src/email-send.ts';
import { handleMessagePeople, isMessagePeoplePath } from '../src/message-people.ts';
import { isMoneyPath } from '../src/money-schools.ts';
import type { Sql } from '../src/query.ts';
import { handleTwilioInbound } from '../src/sms-inbound.ts';
import type { SmsMessage } from '../src/sms-send.ts';
import { handleStaffMessages } from '../src/staff-messages.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const DAY = new Date('2026-12-24T18:00:00Z');
const ENV = {
  EMAIL_DELIVERY_ENABLED: '1', SMS_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live',
  RESEND_FROM: 'LVLUP <hello@example.test>', RESEND_API_KEY: 'test-key',
  TWILIO_AUTH_TOKEN: 'test-token', TWILIO_MESSAGING_SERVICE_LVLUP: 'MGlvlup', TWILIO_MESSAGING_SERVICE_GONINJA: 'MGninja',
} as Record<string, string>;
const MOM = '+16085550121';
const DAD = '+16085550122';
const MOM_EMAIL = 'pat.alder@example.test';
const ELM = '+16085550123';
const OAK = '+16085550124';
const STRANGER = '+16085550198';
const STOPPER = '+16085550197';

let pool: pg.Pool;
const kids: Record<string, string> = {};
let sms = 0;

function who(role: 'admin' | 'staff' = 'staff', locationIds = ['waunakee'], email = role + '@example.test'): Actor {
  return { role, email, locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
const OWNER = who('admin');
const DESK = who('staff', ['waunakee'], 'kim@example.test');
const VERONA = who('staff', ['verona']);

async function text(from: string, body: string, extra: Record<string, string> = {}) {
  const params: Record<string, string> = { From: from, Body: body, MessageSid: 'SMp' + (sms += 1), MessagingServiceSid: 'MGlvlup', ...extra };
  const url = 'https://api.example.test/v1/webhooks/twilio-inbound';
  const signature = createHmac('sha1', ENV.TWILIO_AUTH_TOKEN).update(url + Object.keys(params).sort().map(key => key + params[key]).join('')).digest('base64');
  return handleTwilioInbound({
    method: 'POST', parts: ['v1', 'webhooks', 'twilio-inbound'], rawBody: new URLSearchParams(params).toString(), requestUrl: url, signature, env: ENV, pool,
  });
}

function senders() {
  const emails: EmailMessage[] = [];
  const texts: SmsMessage[] = [];
  return {
    emails, texts,
    deps: {
      emailSender: async (msg: EmailMessage) => { emails.push(msg); return { providerMessageId: 're_' + randomUUID() }; },
      smsSender: async (msg: SmsMessage) => { texts.push(msg); return { providerMessageId: 'SM_' + randomUUID() }; },
    },
  };
}

async function people(method: string, path: string, actor: Actor = OWNER, body: Record<string, unknown> = {}) {
  const url = new URL('https://x.test/v1/messages/people' + path);
  const parts = url.pathname.split('/').filter(Boolean);
  assert.ok(isMessagePeoplePath(method, parts), path);
  const res = await handleMessagePeople({ method, parts, search: url.searchParams, actor, body, env: ENV, pool: pool as unknown as Sql });
  return res.body as Record<string, any>;
}
const list = async (query = '', actor: Actor = OWNER) => (await people('GET', query, actor)).threads as Record<string, any>[];
const named = async (name: string, query = '', actor: Actor = OWNER) => (await list(query, actor)).filter(row => row.name === name);
const open = async (id: string, actor: Actor = OWNER) => people('GET', '/' + id, actor);

/** A reply through the reply box that already exists. */
async function reply(id: string, body: string, actor: Actor = DESK) {
  const res = await handleConversations({
    method: 'POST', parts: ['v1', 'messages', 'conversations', id, 'reply'], search: new URLSearchParams(), actor,
    body: { body, sendId: randomUUID() }, env: ENV, pool: pool as unknown as Sql, deps: senders().deps, now: DAY,
  });
  return res.body as Record<string, any>;
}

/** Quick Compose, or a direct email: the same send route, to the students named. */
async function compose(channel: 'sms' | 'email', memberIds: string[], body: string, actor: Actor = DESK) {
  const res = await handleStaffMessages({
    method: 'POST', parts: ['v1', 'messages', 'send'], actor, env: ENV, pool: pool as unknown as Sql, deps: senders().deps, now: DAY,
    body: { channel, body, memberIds, sendId: randomUUID(), confirm: true, ...(channel === 'email' ? { subject: 'From the school' } : {}) },
  });
  return res.body as Record<string, any>;
}

/** A message the system sent by itself, as the log keeps it. */
async function notice(kind: string, channel: 'sms' | 'email', to: string, locationId: string, memberId: string | null = null) {
  await pool.query(
    `insert into outbound_message_log (kind, channel, location_id, status, idempotency_key, member_id, preview, payload)
     values ($1, $2, $3, 'sent', $4, $5, 'Private link inside', jsonb_build_object('to', $6::text))`,
    [kind, channel, locationId, `${kind}:${randomUUID()}`, memberId, to],
  );
}

async function email(from: string, subject: string, body: string, locationId: string | null, person: { memberId?: string; name?: string } = {}) {
  await pool.query(
    `insert into inbound_messages (channel, from_address, location_id, body, subject, member_id, contact_name, contact_relation, keyword)
     values ('email', $1, $2, $3, $4, $5, $6, $7, 'none')`,
    [from, locationId, body, subject, person.memberId || null, person.name || null, person.name ? 'Mom' : null],
  );
}

async function family(last: string, parent: { phone: string; email: string }, students: [string, string][]) {
  const id = (await pool.query(`insert into families (display_name) values ($1) returning id`, [last + ' family'])).rows[0].id;
  const g = (await pool.query(`insert into guardians (email, first_name, last_name, phone, relationship) values ($1, 'Pat', $2, $3, 'Mom') returning id`, [parent.email, last, parent.phone])).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [id, g]);
  for (const [first, school] of students) {
    kids[first] = (await pool.query(`insert into members (family_id, location_id, first_name, last_name) values ($1, $2, $3, $4) returning id`, [id, school, first, last])).rows[0].id;
  }
  return id as string;
}

before(async () => {
  bootstrapDatabase('crm_message_people_wt_test');
  pool = new pg.Pool({ connectionString: 'postgres://crm:crm@127.0.0.1:5432/crm_message_people_wt_test' });
  await migrate(pool);
  const alder = await family('Alder', { phone: MOM, email: MOM_EMAIL }, [['Ana', 'waunakee']]);
  await pool.query(
    `insert into member_contacts (family_id, kind, first_name, last_name, relationship, phone, email) values ($1, 'other', 'Sam', 'Alder', 'Dad', $2, 'sam.alder@example.test')`,
    [alder, DAD],
  );
  await family('Elm', { phone: ELM, email: 'pat.elm@example.test' }, [['Eli', 'waunakee']]);
  await family('Oak', { phone: OAK, email: 'pat.oak@example.test' }, [['Ola', 'verona']]);
  await pool.query(`insert into staff_users (email, name) values ('kim@example.test', 'Kim Vale')`);
});

after(async () => { if (pool) await pool.end(); });

test('the new route is ordinary desk work, not a money page', () => {
  assert.equal(isMoneyPath('GET', ['v1', 'messages', 'people']), false);
  assert.ok(isMessagePeoplePath('GET', ['v1', 'messages', 'people', 'in_x']));
  assert.ok(isMessagePeoplePath('POST', ['v1', 'messages', 'people', 'in_x', 'read']));
  assert.ok(!isMessagePeoplePath('POST', ['v1', 'messages', 'people', 'in_x', 'reply']));
  assert.ok(!isMessagePeoplePath('DELETE', ['v1', 'messages', 'people', 'in_x']));
});

test('one row for a family: both parents, texts and emails, oldest first, and who on staff answered', async () => {
  await text(MOM, 'Is class on tonight?');
  await text(DAD, 'Can Ana come at 5?');
  await email(MOM_EMAIL, 'Belt test', 'Which day is the belt test?', 'waunakee', { memberId: kids.Ana, name: 'Pat Alder' });
  const rows = await list();
  assert.equal(rows.filter(row => row.student === 'Ana Alder').length, 1, 'mom and dad are one row');
  const [row] = rows.filter(row => row.student === 'Ana Alder');
  assert.deepEqual([row.locationId, row.addresses, row.channels.sort(), row.unread, row.unanswered], ['waunakee', 3, ['email', 'sms'], 3, true]);
  assert.deepEqual([row.last.from, row.last.channel, row.last.preview], ['them', 'email', 'Which day is the belt test?']);

  const dadId = (await open(row.id)).thread.addresses.find((one: any) => one.address === DAD).id;
  assert.equal((await reply(dadId, 'Yes, 5 PM works.')).status, 'sent');
  const read = await open(row.id);
  assert.deepEqual(read.messages.map((one: any) => [one.direction, one.channel, one.body]), [
    ['received', 'sms', 'Is class on tonight?'],
    ['received', 'sms', 'Can Ana come at 5?'],
    ['received', 'email', 'Which day is the belt test?'],
    ['sent', 'sms', 'Yes, 5 PM works.'],
  ]);
  assert.deepEqual([read.messages[3].sort, read.messages[3].by, read.messages[3].address], ['personal', 'Kim Vale', DAD]);
  assert.equal(read.messages[0].from, 'Pat Alder');
  // The reply box goes to whoever wrote last, and each address can be chosen.
  assert.equal(read.thread.addresses.length, 3);
  assert.equal(read.thread.addresses.find((one: any) => one.id === read.thread.replyTo).address, MOM_EMAIL);
  assert.equal(read.thread.unanswered, false);
  const [after] = await named('Pat Alder');
  assert.deepEqual([after.last.from, after.last.preview, after.unanswered], ['us', 'Yes, 5 PM works.', false]);
});

test('Quick Compose and a direct email to one student are in the thread and answer a question', async () => {
  await text(ELM, 'Do you have a size 2 uniform?');
  const [asked] = await named('Pat Elm');
  assert.equal(asked.unanswered, true);
  assert.equal((await compose('sms', [kids.Eli], 'Yes, we have one at the desk.')).sentCount, 1);
  assert.equal((await compose('email', [kids.Eli], 'It is set aside for you.')).sentCount, 1);
  const [row] = await named('Pat Elm');
  assert.deepEqual([row.unanswered, row.last.from, row.last.channel], [false, 'us', 'email']);
  const read = await open(row.id);
  assert.deepEqual(read.messages.map((one: any) => [one.sort, one.channel, one.by]), [
    ['received', 'sms', undefined], ['personal', 'sms', 'Kim Vale'], ['personal', 'email', 'Kim Vale'],
  ]);
  assert.equal(read.messages[2].subject, 'From the school');
});

test('a receipt, a reminder and a group message never answer a question, and stay out of the way', async () => {
  await text(ELM, 'Can Eli test on Saturday instead?');
  await notice('receipt', 'email', 'pat.elm@example.test', 'waunakee', kids.Eli);
  await notice('class_reminder', 'sms', ELM, 'waunakee', kids.Eli);
  // One send to two families: a group message.
  assert.equal((await compose('sms', [kids.Eli, kids.Ana], 'No class on Friday.')).sentCount, 2);
  const [row] = await named('Pat Elm');
  assert.equal(row.unanswered, true, 'none of the three is an answer');
  assert.deepEqual([row.last.from, row.last.preview], ['them', 'Can Eli test on Saturday instead?']);
  const read = await open(row.id);
  const tail = read.messages.slice(-3);
  assert.deepEqual(tail.map((one: any) => [one.sort, one.system, one.notice || null, one.people || null]), [
    ['notice', true, 'Payment receipt', null], ['notice', true, 'Class reminder', null], ['group', true, null, 2],
  ]);
  assert.equal(tail[0].body, null, 'the words of a system message can carry a private link');
  assert.equal(tail[2].body, 'No class on Friday.');
  assert.deepEqual([read.thread.unanswered, read.thread.system], [true, 3]);
  // The group message did not answer the Alder family either, and did not become their newest message.
  const [alder] = await named('Pat Alder');
  assert.equal(alder.last.preview, 'Yes, 5 PM works.');

  // A reply that did not go out is not an answer. One that did is.
  await pool.query(
    `insert into outbound_message_log (kind, channel, location_id, status, reason, idempotency_key, member_id, payload)
     values ('broadcast', 'sms', 'waunakee', 'failed', 'provider_error', $1, $2, jsonb_build_object('to', $3::text, 'text', 'Saturday is fine.'))`,
    [`staff-message:abc:${randomUUID()}`, kids.Eli, ELM],
  );
  const [failed] = await named('Pat Elm');
  assert.deepEqual([failed.unanswered, failed.last.status], [true, 'failed']);
  await reply(failed.id, 'Saturday is fine.');
  assert.equal((await named('Pat Elm'))[0].unanswered, false);
});

test('system messages are hidden until asked for, in both directions', async () => {
  // A family that only ever got a receipt, and a phone that only ever sent STOP.
  await notice('receipt', 'email', 'pat.oak@example.test', 'verona', kids.Ola);
  await text(STOPPER, 'STOP');
  await email('mailer-daemon@mail.example.test', 'Undeliverable: Belt test', 'The address was not found.', 'waunakee');
  await email('away@example.test', 'Automatic reply: Belt test', 'I am out until Monday.', 'waunakee');
  const hidden = await list();
  assert.ok(!hidden.some(row => row.student === 'Ola Oak'), 'a thread of only a receipt');
  assert.ok(!hidden.some(row => [STOPPER, 'mailer-daemon@mail.example.test', 'away@example.test'].includes(row.last.address)));
  assert.ok(!hidden.some(row => row.unanswered && row.last.address === STOPPER));

  const all = await list('?system=1');
  for (const address of [STOPPER, 'mailer-daemon@mail.example.test', 'away@example.test', 'pat.oak@example.test']) {
    assert.ok(all.some(row => row.last.address === address), address);
  }
  const stop = all.find(row => row.last.address === STOPPER)!;
  assert.equal(stop.unanswered, false, 'STOP asks nothing');
  const [said] = (await open(stop.id)).messages;
  assert.deepEqual([said.sort, said.system, said.notice], ['auto', true, 'STOP keyword']);
  assert.match(said.body, /^STOP/);
  // With system messages on, the Elm thread's newest message is the group text.
  assert.equal(all.find(row => row.name === 'Pat Elm')!.last.preview, 'Saturday is fine.');
});

test('what a person wrote is never hidden as a system message', async () => {
  await text(STRANGER, 'stop by tomorrow at 4?');
  await email('new.parent@example.test', 'Re: Out of office hours visit', 'Could we come see a class?', 'waunakee');
  await email('noreply.fan@example.test', '', 'Is there a sibling discount?', 'waunakee');
  await email('jo.reply@example.test', 'Question about the automatic reply I got', 'Did my form go through?', 'waunakee');
  const rows = await list();
  for (const address of [STRANGER, 'new.parent@example.test', 'noreply.fan@example.test', 'jo.reply@example.test']) {
    const row = rows.find(one => one.last.address === address);
    assert.ok(row, address + ' shows without the system switch');
    assert.equal(row!.unanswered, true, address);
  }
  const read = await open(rows.find(one => one.last.address === STRANGER)!.id);
  assert.deepEqual(read.messages.map((one: any) => [one.sort, one.system]), [['received', undefined]]);
});

test('an unmatched number or address is its own thread, and Not matched lists only those', async () => {
  const rows = await list('?view=unmatched');
  const addresses = rows.map(row => row.last.address);
  assert.ok(addresses.includes(STRANGER) && addresses.includes('new.parent@example.test'));
  assert.ok(rows.every(row => row.unmatched && !row.student));
  assert.ok(!rows.some(row => row.name === 'Pat Alder'));
  const stranger = rows.find(row => row.last.address === STRANGER)!;
  assert.deepEqual([stranger.locationId, stranger.name, stranger.addresses], [null, null, 1]);
  const read = await open(stranger.id);
  assert.deepEqual([read.thread.addresses.length, read.thread.locationId, read.messages.length], [1, null, 1]);
});

test('the filters: school, texts or emails, and no answer yet', async () => {
  await text(OAK, 'Is Verona open on Monday?');
  assert.deepEqual([...new Set((await list('?locationId=verona')).map(row => row.locationId))], ['verona']);
  assert.ok(!(await list('?locationId=waunakee')).some(row => row.locationId !== 'waunakee'));
  const emails = await list('?channel=email');
  assert.ok(emails.length > 0 && emails.every(row => row.last.channel === 'email'));
  // With Emails chosen the Alder row shows their newest email, not the newer text.
  assert.equal(emails.find(row => row.name === 'Pat Alder')!.last.preview, 'Which day is the belt test?');
  const waiting = await list('?view=unanswered');
  assert.ok(waiting.length > 0 && waiting.every(row => row.unanswered));
  assert.ok(waiting.some(row => row.name === 'Pat Oak') && !waiting.some(row => row.name === 'Pat Elm'));
  await assert.rejects(people('GET', '?channel=fax'), { status: 400 });
  await assert.rejects(people('GET', '?view=sideways'), { status: 400 });
  // Newest activity first, and the next page starts where this one stopped.
  const first = await people('GET', '?limit=2');
  assert.equal(first.threads.length, 2);
  assert.ok(new Date(first.threads[0].last.at) >= new Date(first.threads[1].last.at));
  const next = await people('GET', '?limit=2&before=' + encodeURIComponent(new Date(first.nextBefore).toISOString()));
  assert.ok(next.threads.every((row: any) => new Date(row.last.at) < new Date(first.nextBefore)));
});

test('staff see only the schools and messages they could see before', async () => {
  const desk = await list('', DESK);
  assert.ok(desk.length > 0 && desk.every(row => row.locationId === 'waunakee'), 'no other school, and nothing without a school');
  assert.ok(!desk.some(row => row.last.address === STRANGER));
  const verona = await list('', VERONA);
  assert.deepEqual(verona.map(row => row.name), ['Pat Oak']);
  assert.deepEqual((await list('?system=1', VERONA)).map(row => row.locationId), ['verona']);

  const [alder] = await named('Pat Alder');
  await assert.rejects(open(alder.id, VERONA), { status: 404 });
  await assert.rejects(people('POST', `/${alder.id}/read`, VERONA), { status: 404 });
  await assert.rejects(people('GET', '?locationId=waunakee', VERONA), { status: 404 });
  const stranger = (await list()).find(row => row.last.address === STRANGER)!;
  await assert.rejects(open(stranger.id, DESK), { status: 404 }, 'no school yet: owners, and staff with every school');
  await assert.rejects(people('GET', '/in_' + randomUUID()), { status: 404 });
  await assert.rejects(people('GET', '/nonsense'), { status: 404 });
  await assert.rejects(people('GET', '', { ...DESK, role: 'member' } as unknown as Actor), { status: 404 });
  await assert.rejects(handleMessagePeople({ method: 'GET', parts: ['v1', 'messages', 'people'], search: new URLSearchParams(), actor: null, body: {}, env: ENV, pool: pool as unknown as Sql }), { status: 401 });

  // A Verona student's parent also wrote to Waunakee. The Waunakee desk reads that message, without the student.
  await pool.query(
    `insert into inbound_messages (channel, from_address, location_id, body, member_id, contact_name, contact_relation, keyword)
     values ('sms', $1, 'waunakee', 'Can Ola visit a Waunakee class?', $2, 'Pat Oak', 'Mom', 'none')`, [OAK, kids.Ola]);
  const seen = (await list('', DESK)).find(row => row.name === 'Pat Oak')!;
  assert.deepEqual([seen.student, seen.memberId, seen.locationId], [null, null, 'waunakee']);
  const read = await open(seen.id, DESK);
  assert.deepEqual(read.messages.map((one: any) => one.body), ['Can Ola visit a Waunakee class?']);
  assert.equal(read.thread.memberId, null);
  // The owner sees one thread at each school, not one mixed thread.
  assert.deepEqual((await named('Pat Oak')).map(row => row.locationId).sort(), ['verona', 'waunakee']);
});

test('one side shows only its own schools', async () => {
  const lvlup = await list('?side=lvlup');
  assert.ok(lvlup.length > 0 && lvlup.every(row => row.locationId === null || !String(row.locationId).startsWith('goninja')));
  await assert.rejects(list('?side=goninja', DESK), { status: 404 }, 'a login with no Go Ninja school has no Go Ninja side');
  assert.ok((await list('?side=lvlup', DESK)).every(row => row.locationId === 'waunakee'));
});

test('opening a thread marks every message in it read, and nothing else', async () => {
  const [alder] = await named('Pat Alder');
  const [oak] = await named('Pat Oak', '?locationId=verona');
  assert.ok(alder.unread >= 2 && oak.unread >= 1);
  assert.deepEqual(await people('POST', `/${alder.id}/read`, DESK), { read: true });
  assert.equal((await named('Pat Alder'))[0].unread, 0);
  assert.equal((await named('Pat Oak', '?locationId=verona'))[0].unread, oak.unread);
});

test('an older reply with no sender on it is named from the audit log, and only when it is sure', async () => {
  const [oak] = await named('Pat Oak', '?locationId=verona');
  const anchor = oak.id.replace(/^in_/, '');
  const add = (body: string, at: string) => pool.query(
    `insert into outbound_message_log (kind, channel, location_id, status, idempotency_key, member_id, payload, created_at)
     values ('broadcast', 'sms', 'verona', 'sent', $1, $2, jsonb_build_object('to', $3::text, 'text', $4::text), now() + $5::interval)`,
    [`staff-message:abc:${randomUUID()}`, kids.Ola, OAK, body, at]);
  await pool.query(`insert into audit_log (actor_email, action, entity_type, entity_id, at) values ('kim@example.test', 'staff_message_reply', 'conversation', $1, now() + interval '1 hour')`, [anchor]);
  await add('Yes, open Monday.', '1 hour 2 seconds');
  await add('See you then.', '3 hours');
  const sent = (await open(oak.id)).messages.filter((one: any) => one.sort === 'personal');
  assert.deepEqual(sent.map((one: any) => [one.body, one.by]), [['Yes, open Monday.', 'Kim Vale'], ['See you then.', undefined]]);
});
