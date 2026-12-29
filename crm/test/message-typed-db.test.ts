/**
 * "Send to a number or address": one typed recipient, behind its own switch, for a school lead or an owner.
 * Real Postgres, fake senders, invented people. No provider is called from this file.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { migrate } from '../src/migrate.ts';
import type { Actor } from '../src/auth.ts';
import { handleComms } from '../src/comms-routes.ts';
import { CrmError } from '../src/errors.ts';
import { leadMessages } from '../src/lead-messages.ts';
import { suppress } from '../src/message-suppressions.ts';
import type { Sql } from '../src/query.ts';
import type { SmsMessage } from '../src/sms-send.ts';
import type { EmailMessage } from '../src/email-send.ts';
import { handleStaffMessages } from '../src/staff-messages.ts';
import { readTyped } from '../src/typed-recipient.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const DB = 'crm_msgb_typed';
const DAY = new Date('2026-12-24T18:00:00Z'); // noon in Chicago
const LIVE = {
  EMAIL_DELIVERY_ENABLED: '1', SMS_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live',
  RESEND_FROM: 'LVLUP <hello@example.test>', TWILIO_MESSAGING_SERVICE_SID: 'MGtest',
} as Record<string, string>;

let pool: pg.Pool;
let nia = '';
let lead = '';
let far = '';

function who(platformRole: string, locationIds = ['waunakee'], more: Record<string, unknown> = {}): Actor {
  return { role: 'staff', platformRole, email: platformRole + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999, ...more } as Actor;
}
const manager = who('school_lead');
const owner = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9999999999 } as Actor;

async function send(body: Record<string, unknown>, actor: Actor = manager, env = LIVE) {
  const emails: EmailMessage[] = [];
  const texts: SmsMessage[] = [];
  const res = await handleStaffMessages({
    method: 'POST', parts: ['v1', 'messages', 'send'], actor, body: { sendId: randomUUID(), channel: 'sms', body: 'Your uniform is in.', locationId: 'waunakee', ...body },
    env, pool: pool as unknown as Sql, now: DAY,
    deps: {
      emailSender: async (msg: EmailMessage) => { emails.push(msg); return { providerMessageId: 're_' + emails.length }; },
      smsSender: async (msg: SmsMessage) => { texts.push(msg); return { providerMessageId: 'SM_' + texts.length }; },
    },
  });
  return { body: res.body as Record<string, any>, emails, texts };
}

const refused = (work: Promise<unknown>, status: number, code: string) =>
  assert.rejects(work, (error: unknown) => error instanceof CrmError && error.status === status && error.code === code);
const flag = (key: string, on: boolean) => pool.query(`update crm_feature_flags set enabled = $2 where key = $1`, [key, on]);
const logged = async () => (await pool.query(`select channel, location_id, status, member_id, lead_id, payload from outbound_message_log order by created_at desc, id desc limit 1`)).rows[0];
const count = async () => Number((await pool.query(`select count(*)::int as n from outbound_message_log`)).rows[0].n);

before(async () => {
  bootstrapDatabase(DB);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${DB}` });
  await migrate(pool);
  const family = (await pool.query(`insert into families (display_name) values ('Stone family') returning id`)).rows[0].id;
  const parent = (await pool.query(`insert into guardians (email, first_name, last_name, phone, relationship) values ('lee.stone@example.test', 'Lee', 'Stone', '(608) 555-0141', 'Mother') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [family, parent]);
  nia = (await pool.query(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'waunakee', 'Nia', 'Stone', 'active') returning id`, [family])).rows[0].id;
  await pool.query(`insert into member_contacts (family_id, member_id, kind, first_name, last_name, phone, email, relationship) values ($1, $2, 'pickup', 'Gran', 'Stone', '608.555.0142', 'gran@example.test', 'Grandmother')`, [family, nia]);
  lead = (await pool.query(
    `insert into leads (location_id, guardian_name, child_name, phone, email, pipeline_status) values ('waunakee', 'Robin Lee', 'Sky Lee', '608-555-0143', 'robin@example.test', 'new') returning id`,
  )).rows[0].id;
  const other = (await pool.query(`insert into families (display_name) values ('Pine family') returning id`)).rows[0].id;
  const lou = (await pool.query(`insert into guardians (email, first_name, last_name, phone) values ('lou@example.test', 'Lou', 'Pine', '608-555-0144') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [other, lou]);
  far = (await pool.query(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'verona', 'Skye', 'Pine', 'active') returning id`, [other])).rows[0].id;
  await suppress(pool as any, 'sms', '+16085550149', 'sms_stop');
  await suppress(pool as any, 'email', 'stopped@example.test', 'email_unsubscribe');
});

after(async () => { await pool?.end(); });

test('what is typed must look like one mobile number or one email address', () => {
  assert.deepEqual(readTyped(' (608) 555-0141 ', 'sms'), { raw: '(608) 555-0141', address: '+16085550141' });
  assert.deepEqual(readTyped('1-608-555-0141', 'sms').address, '+16085550141');
  assert.deepEqual(readTyped('Lee.Stone@Example.test', 'email'), { raw: 'Lee.Stone@Example.test', address: 'lee.stone@example.test' });
  const says = (value: unknown, channel: 'sms' | 'email') => { try { readTyped(value, channel); return ''; } catch (error) { return (error as CrmError).message; } };
  assert.equal(says('', 'sms'), 'Type a mobile number first.');
  assert.equal(says('', 'email'), 'Type an email address first.');
  assert.equal(says('555-0141', 'sms'), 'That does not look like a mobile number. Type all ten digits.');
  assert.equal(says('608 155 0141', 'sms'), 'That does not look like a mobile number. Type all ten digits.');
  assert.equal(says('call me maybe', 'sms'), 'That does not look like a mobile number. Type all ten digits.');
  assert.equal(says('lee@example.test', 'sms'), 'That is an email address. Choose Email, or type a mobile number.');
  assert.equal(says('608 555 0141', 'email'), 'That is a phone number. Choose Text, or type an email address.');
  assert.equal(says('lee at example', 'email'), 'That does not look like an email address. Check it and try again.');
  assert.equal(says('6085550141, 6085550142', 'sms'), 'Type one number or address at a time.');
  assert.equal(says('a@example.test; b@example.test', 'email'), 'Type one number or address at a time.');
});

test('with the switch off nobody can send to a typed number, and nothing is saved', async () => {
  assert.equal((await pool.query(`select enabled from crm_feature_flags where key = 'message_typed_recipient'`)).rows[0].enabled, false, 'the switch starts off');
  await refused(send({ typed: '608-555-0190' }, owner), 409, 'typed_off');
  await refused(send({ typed: '608-555-0190', confirm: true }, manager), 409, 'typed_off');
  assert.equal(await count(), 0);
});

test('only a school lead or an owner may, and only from a school they have', async () => {
  await flag('message_typed_recipient', true);
  for (const role of ['front_desk', 'coach', 'ops']) await refused(send({ typed: '608-555-0190' }, who(role)), 403, 'lead_only');
  // A login nobody gave a role reads as a lead elsewhere. That guess is not enough for this.
  await refused(send({ typed: '608-555-0190' }, who('school_lead', ['waunakee'], { roleAssumed: true })), 403, 'lead_only');
  await refused(send({ typed: '608-555-0190', locationId: 'verona' }, manager), 404, 'not_found');
  await refused(send({ typed: '608-555-0190', locationId: '' }, owner), 400, 'bad_location');
  await refused(send({ typed: '608-555-0190', locationId: 'eastmadison' }, owner), 400, 'bad_location');
  await refused(send({ typed: '608-555-0190', memberIds: [nia] }, manager), 400, 'typed_alone');
  await refused(send({ typed: '608-555', confirm: true }, manager), 400, 'bad_typed');
  assert.equal(await count(), 0);
  assert.equal((await send({ typed: '608-555-0190' }, owner)).body.readyIds.length, 1);
});

test('the review shows it exactly as typed and sends nothing; the send keeps what was typed and who sent it', async () => {
  const sendId = randomUUID();
  const typed = '(608) 555-0190';
  const review = await send({ typed, sendId });
  assert.deepEqual(review.body.readyIds, ['typed']);
  assert.equal(review.body.recipients[0].typed, typed);
  assert.equal(review.body.recipients[0].name, typed);
  assert.equal(review.body.recipients[0].note, 'This number is not on file for anyone. Check it before you send.');
  assert.deepEqual(review.body.recipients[0].to.map((row: any) => [row.address, row.on, row.optedOut]), [['+16085550190', true, false]]);
  assert.equal(review.body.sample.text, 'Your uniform is in.');
  assert.equal(review.texts.length, 0);
  assert.equal(await count(), 0, 'a review writes nothing');

  const sent = await send({ typed, sendId, confirm: true });
  assert.deepEqual(sent.texts.map(text => [text.to, text.body]), [['+16085550190', 'Your uniform is in.']]);
  assert.deepEqual(sent.body.results.map((row: any) => [row.memberId, row.status, row.to]), [['typed', 'sent', ['+16085550190']]]);
  const row = await logged();
  assert.deepEqual([row.channel, row.location_id, row.status, row.member_id, row.lead_id], ['sms', 'waunakee', 'sent', null, null]);
  assert.deepEqual([row.payload.to, row.payload.typed, row.payload.by, row.payload.text], ['+16085550190', typed, 'school_lead@example.test', 'Your uniform is in.']);
  assert.equal((await pool.query(`select count(*)::int as n from audit_log where action = 'staff_message_typed' and actor_email = 'school_lead@example.test'`)).rows[0].n, 1);

  // The same send asked twice reaches nobody twice.
  const again = await send({ typed, sendId, confirm: true });
  assert.equal(again.texts.length, 0);
  assert.equal(again.body.results[0].status, 'already_sent');

  const history = (await handleComms({ method: 'GET', parts: ['v1', 'messages', 'history'], search: new URLSearchParams(), body: {}, actor: manager, env: LIVE, pool: pool as any }))!.body as any;
  const item = history.items.find((one: any) => one.typed === typed);
  assert.deepEqual([item.direction, item.to, item.sentBy, item.body], ['sent', '+16085550190', 'school_lead@example.test', 'Your uniform is in.']);
});

test('a number or address on the opt-out list is held back, in the review and in the send', async () => {
  const review = await send({ typed: '608 555 0149' });
  assert.deepEqual(review.body.readyIds, []);
  assert.deepEqual(review.body.held, [{ memberId: 'typed', name: '608 555 0149', reason: 'opted_out' }]);
  const before = await count();
  const sent = await send({ typed: '608 555 0149', confirm: true });
  assert.equal(sent.texts.length, 0);
  assert.deepEqual(sent.body.results.map((row: any) => [row.status, row.reason]), [['held', 'opted_out']]);
  assert.equal(await count(), before);
  const email = await send({ typed: 'Stopped@example.test', channel: 'email', subject: 'Uniform', confirm: true });
  assert.equal(email.emails.length, 0);
  assert.equal(email.body.results[0].reason, 'opted_out');
});

test('a number on a family record is kept with that student, and a name tag fills in', async () => {
  const review = await send({ typed: '608.555.0141', body: 'Hi {first}, your uniform is in.' });
  assert.equal(review.body.recipients[0].note, 'This number is on file for Lee Stone, mother of Nia Stone.');
  assert.equal(review.body.recipients[0].name, '608.555.0141', 'still shown as typed');
  assert.equal(review.body.sample.text, 'Hi Nia, your uniform is in.');
  const sent = await send({ typed: '608.555.0141', body: 'Hi {first}, your uniform is in.', confirm: true });
  assert.equal(sent.texts[0].body, 'Hi Nia, your uniform is in.');
  const row = await logged();
  assert.deepEqual([row.member_id, row.lead_id, row.payload.typed], [nia, null, '608.555.0141']);

  // A second contact of the family, by email.
  const gran = await send({ typed: 'GRAN@example.test', channel: 'email', subject: 'Pickup', body: 'See you at five.', confirm: true });
  assert.deepEqual(gran.emails.map(mail => mail.to), ['gran@example.test']);
  assert.equal((await logged()).member_id, nia);
  assert.equal((await send({ typed: 'gran@example.test', channel: 'email', subject: 'Pickup' })).body.recipients[0].note, 'This address is on file for Gran Stone, grandmother of Nia Stone.');
});

test('a lead\'s number is kept with the lead, so the lead\'s own list shows it', async () => {
  await flag('message_leads', true);
  const review = await send({ typed: '6085550143' });
  assert.equal(review.body.recipients[0].note, 'This number is on file for the lead Sky Lee (Robin Lee).');
  await send({ typed: '6085550143', confirm: true });
  const row = await logged();
  assert.deepEqual([row.member_id, row.lead_id, row.payload.typed, row.payload.by], [null, lead, '6085550143', 'school_lead@example.test']);
  const list = await leadMessages(pool as unknown as Sql, lead);
  assert.deepEqual(list.map(one => [one.direction, one.address, one.sentBy, one.byAddress]), [['sent', '+16085550143', 'school_lead@example.test', false]]);
  await flag('message_leads', false);
});

test('a name tag with nobody on file is held back, and a person at another school is linked but not named', async () => {
  const held = await send({ typed: '608-555-0191', body: 'Hi {first}.' });
  assert.deepEqual(held.body.held, [{ memberId: 'typed', name: '608-555-0191', reason: 'missing_name' }]);
  const review = await send({ typed: '608-555-0144' });
  assert.equal(review.body.recipients[0].note, 'This number is on file at a school your login does not have.');
  assert.doesNotMatch(JSON.stringify(review.body), /Pine|Skye|Lou/);
  const tagged = await send({ typed: '608-555-0144', body: 'Hi {first}.' });
  assert.equal(tagged.body.held[0].reason, 'missing_name', 'a name the login may not see is not filled in');
  await send({ typed: '608-555-0144', confirm: true });
  const row = await logged();
  assert.deepEqual([row.member_id, row.location_id], [far, 'waunakee'], 'kept with the student, sent from the school that was picked');
  assert.equal((await send({ typed: '608-555-0144' }, owner)).body.recipients[0].note, 'This number is on file for Lou Pine, parent of Skye Pine.');
});

test('delivery switched off, or quiet hours, stops a typed message like any other', async () => {
  const before = await count();
  await refused(send({ typed: '608-555-0192', confirm: true }, manager, { ...LIVE, SMS_DELIVERY_ENABLED: '0' }), 409, 'delivery_off');
  const night = new Date('2026-12-25T05:30:00Z');
  await assert.rejects(handleStaffMessages({
    method: 'POST', parts: ['v1', 'messages', 'send'], actor: manager, body: { sendId: randomUUID(), channel: 'sms', body: 'Hello.', locationId: 'waunakee', typed: '608-555-0192', confirm: true },
    env: LIVE, pool: pool as unknown as Sql, now: night, deps: { smsSender: async () => { throw new Error('must not send'); } },
  }), (error: unknown) => error instanceof CrmError && error.code === 'quiet_hours');
  assert.equal(await count(), before);
});
