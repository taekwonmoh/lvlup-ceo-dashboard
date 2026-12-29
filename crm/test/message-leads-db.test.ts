/**
 * New Message finds leads and trials, and a lead's messages stay with the lead.
 * Real Postgres, fake senders, invented people. No provider is called from this file.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { migrate, migrationsDir } from '../src/migrate.ts';
import type { Actor } from '../src/auth.ts';
import { handleComms } from '../src/comms-routes.ts';
import { handleConversations } from '../src/conversations.ts';
import { CrmError } from '../src/errors.ts';
import { recordInbound, schoolsOfBrand } from '../src/inbound-match.ts';
import { handleLeadMessages, isLeadMessagesPath, leadMessages } from '../src/lead-messages.ts';
import { searchMembersForDesk } from '../src/member-search.ts';
import { suppress } from '../src/message-suppressions.ts';
import type { Sql } from '../src/query.ts';
import type { SmsMessage } from '../src/sms-send.ts';
import type { EmailMessage } from '../src/email-send.ts';
import { handleStaffMessages } from '../src/staff-messages.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const DB = 'crm_msgb_leads';
const DAY = new Date('2026-12-24T18:00:00Z'); // noon in Chicago
const LIVE = {
  EMAIL_DELIVERY_ENABLED: '1', SMS_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live',
  RESEND_FROM: 'LVLUP <hello@example.test>', TWILIO_MESSAGING_SERVICE_SID: 'MGtest',
} as Record<string, string>;

let pool: pg.Pool;
const lead: Record<string, string> = {};
let ana = '';

function who(platformRole = 'front_desk', locationIds = ['waunakee']): Actor {
  return { role: 'staff', platformRole, email: platformRole + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 } as Actor;
}
const owner = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9999999999 } as Actor;

function senders() {
  const emails: EmailMessage[] = [];
  const texts: SmsMessage[] = [];
  return {
    emails, texts,
    deps: {
      emailSender: async (msg: EmailMessage) => { emails.push(msg); return { providerMessageId: 're_' + emails.length }; },
      smsSender: async (msg: SmsMessage) => { texts.push(msg); return { providerMessageId: 'SM_' + texts.length }; },
    },
  };
}

async function send(body: Record<string, unknown>, actor: Actor = who()) {
  const s = senders();
  const res = await handleStaffMessages({
    method: 'POST', parts: ['v1', 'messages', 'send'], actor, body: { sendId: randomUUID(), ...body },
    env: LIVE, pool: pool as unknown as Sql, deps: s.deps, now: DAY,
  });
  return { body: res.body as Record<string, any>, s };
}

const find = async (q: string, actor: Actor = who(), more: Record<string, unknown> = {}) =>
  (await searchMembersForDesk(pool as unknown as Sql, actor, { q, leads: '1', limit: 25, ...more })).body.members;

const flag = (key: string, on: boolean) => pool.query(`update crm_feature_flags set enabled = $2 where key = $1`, [key, on]);

async function addLead(key: string, row: { loc: string; child: string; parent: string; phone: string; email: string; status?: string; consent?: boolean }) {
  lead[key] = (await pool.query(
    `insert into leads (location_id, guardian_name, child_name, phone, email, pipeline_status, text_consent_at)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [row.loc, row.parent, row.child, row.phone, row.email, row.status || 'new', row.consent ? new Date() : null],
  )).rows[0].id;
}

before(async () => {
  bootstrapDatabase(DB);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${DB}` });
  await migrate(pool);
  const family = (await pool.query(`insert into families (display_name) values ('Alder family') returning id`)).rows[0].id;
  const parent = (await pool.query(`insert into guardians (email, first_name, last_name, phone) values ('alder@example.test', 'Pat', 'Alder', '555-555-0101') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [family, parent]);
  ana = (await pool.query(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'waunakee', 'Skyla', 'Alder', 'trial') returning id`, [family])).rows[0].id;
  await addLead('sky', { loc: 'waunakee', child: 'Sky Lee', parent: 'Robin Lee', phone: '(608) 555-0177', email: 'robin@example.test' });
  await addLead('booked', { loc: 'waunakee', child: 'Skip Moss', parent: 'Jo Moss', phone: '608-555-0178', email: 'jo@example.test', status: 'trial_booked', consent: true });
  await addLead('verona', { loc: 'verona', child: 'Skye Pine', parent: 'Lou Pine', phone: '608-555-0179', email: 'lou@example.test' });
  await addLead('ninja', { loc: 'goninjaW', child: 'Skeet Oak', parent: 'Max Oak', phone: '608-555-0180', email: 'max@example.test' });
  await addLead('lost', { loc: 'waunakee', child: 'Skull Reed', parent: 'Al Reed', phone: '608-555-0181', email: 'al@example.test', status: 'lost' });
  await addLead('stopped', { loc: 'waunakee', child: 'Skar Vine', parent: 'Di Vine', phone: '608-555-0182', email: 'di@example.test' });
  await suppress(pool as any, 'sms', '+16085550182', 'sms_stop');
});

after(async () => { await pool?.end(); });

test('with the switch off the box finds students only, and a lead is not kept on the log', async () => {
  assert.deepEqual((await pool.query(`select key, enabled from crm_feature_flags where key like 'message_%' and key in ('message_leads', 'message_typed_recipient') order by key`)).rows,
    [{ key: 'message_leads', enabled: false }, { key: 'message_typed_recipient', enabled: false }]);
  const hits = await find('sky');
  assert.deepEqual(hits.map(hit => [hit.name, hit.kind]), [['Skyla Alder', undefined]]);
  // What the desk could already do stays as it was.
  const sent = await send({ channel: 'sms', body: 'See you at five.', memberIds: [lead.sky], confirm: true });
  assert.deepEqual(sent.s.texts.map(text => text.to), ['+16085550177']);
  assert.deepEqual((await pool.query(`select lead_id, member_id from outbound_message_log where payload->>'to' = '+16085550177'`)).rows, [{ lead_id: null, member_id: null }]);
  const read = await handleLeadMessages({ parts: ['v1', 'messages', 'leads', lead.sky], actor: who(), pool: pool as unknown as Sql });
  assert.deepEqual(read.body, { on: false, leadId: lead.sky, messages: [] });
  assert.deepEqual(await leadMessages(pool as unknown as Sql, lead.sky), []);
});

test('with the switch on, leads and trials are found and marked, inside the same schools and side', async () => {
  await flag('message_leads', true);
  const hits = await find('sk');
  assert.deepEqual(hits.map(hit => [hit.name, hit.kind, hit.status, hit.locationId]), [
    ['Skyla Alder', 'student', 'trial', 'waunakee'],
    ['Skar Vine', 'lead', 'new', 'waunakee'],
    ['Skip Moss', 'lead', 'trial_booked', 'waunakee'],
    ['Sky Lee', 'lead', 'new', 'waunakee'],
  ], 'this school only, no lost lead, students first');
  assert.deepEqual((await find('robin')).map(hit => hit.name), ['Sky Lee'], 'by the parent');
  assert.deepEqual((await find('608 555 0178')).map(hit => hit.name), ['Skip Moss'], 'by the phone');
  assert.deepEqual((await find('jo@example.test')).map(hit => hit.name), ['Skip Moss'], 'by the email');
  assert.ok((await find('robin')).every(hit => !('phone' in hit) && !('email' in hit)), 'no phone or email comes back');

  assert.deepEqual((await find('sk', owner)).map(hit => hit.name).sort(), ['Skar Vine', 'Skeet Oak', 'Skip Moss', 'Sky Lee', 'Skye Pine', 'Skyla Alder']);
  assert.deepEqual((await find('sk', owner, { side: 'goninja' })).map(hit => hit.name), ['Skeet Oak'], 'Go Ninja shows no LVLUP lead');
  assert.deepEqual((await find('sk', owner, { side: 'lvlup', locationId: 'verona' })).map(hit => hit.name), ['Skye Pine']);
  assert.deepEqual((await find('sk', who('front_desk', ['verona']), { locationId: 'waunakee' })), [], 'a school this login does not have');
  assert.deepEqual((await find('sk', who('coach'))).map(hit => [hit.name, hit.kind]), [['Skyla Alder', undefined]], 'an instructor does not work with leads');
  // Every other search box is as before.
  assert.deepEqual((await searchMembersForDesk(pool as unknown as Sql, who(), { q: 'sk' })).body.members.map(hit => [hit.name, hit.kind]), [['Skyla Alder', undefined]]);
});

test('a text to a lead goes through the usual send and is kept with the lead', async () => {
  const review = await send({ channel: 'sms', body: 'Hi, see you and {first_name} at five.', memberIds: [lead.booked] });
  assert.equal(review.s.texts.length, 0, 'a review sends nothing');
  assert.deepEqual(review.body.recipients.map((row: any) => [row.name, row.to.map((to: any) => [to.address, to.name, to.on])]), [['Skip', [['+16085550178', 'Jo Moss', true]]]]);

  const sent = await send({ channel: 'sms', body: 'See you at five.', memberIds: [lead.booked], confirm: true });
  assert.deepEqual(sent.s.texts.map(text => [text.to, text.body]), [['+16085550178', 'See you at five.']]);
  assert.deepEqual((await pool.query(`select lead_id, member_id, location_id, payload->>'text' as text from outbound_message_log where payload->>'to' = '+16085550178'`)).rows,
    [{ lead_id: lead.booked, member_id: null, location_id: 'waunakee', text: 'See you at five.' }]);

  const email = await send({ channel: 'email', subject: 'Your free class', body: 'See you soon.', memberIds: [lead.booked], confirm: true });
  assert.deepEqual(email.s.emails.map(mail => mail.to), ['jo@example.test']);

  const history = (await handleComms({
    method: 'GET', parts: ['v1', 'messages', 'history'], search: new URLSearchParams('direction=sent'), actor: who(), body: {}, pool: pool as any, env: {},
  }))!.body as { items: Record<string, any>[] };
  const mine = history.items.filter(item => item.leadId === lead.booked);
  assert.deepEqual(mine.map(item => [item.channel, item.party, item.partyKind, item.to]).sort(), [['email', 'Skip Moss', 'lead', 'jo@example.test'], ['sms', 'Skip Moss', 'lead', '+16085550178']]);
  const other = (await handleComms({
    method: 'GET', parts: ['v1', 'messages', 'history'], search: new URLSearchParams('direction=sent'), actor: who('front_desk', ['verona']), body: {}, pool: pool as any, env: {},
  }))!.body as { items: Record<string, any>[] };
  assert.equal(other.items.filter(item => item.leadId).length, 0, 'another school does not see them');
});

test('the lead answers, and both sides are listed for the lead', async () => {
  await recordInbound(pool as any, { channel: 'sms', from: '+16085550178', body: 'Great, see you then.', providerMessageId: 'SMin1', keyword: 'none', schools: schoolsOfBrand('lvlup') });
  assert.deepEqual((await pool.query(`select lead_id, member_id, location_id, contact_name, contact_relation from inbound_messages where provider_message_id = 'SMin1'`)).rows,
    [{ lead_id: lead.booked, member_id: null, location_id: 'waunakee', contact_name: 'Jo Moss', contact_relation: 'Lead' }]);

  assert.equal(isLeadMessagesPath('GET', ['v1', 'messages', 'leads', lead.booked]), true);
  assert.equal(isLeadMessagesPath('POST', ['v1', 'messages', 'leads', lead.booked]), false);
  const read = (await handleLeadMessages({ parts: ['v1', 'messages', 'leads', lead.booked], actor: who(), pool: pool as unknown as Sql })).body as Record<string, any>;
  assert.equal(read.on, true);
  assert.equal(read.name, 'Skip Moss');
  assert.deepEqual(read.messages.map((row: any) => [row.direction, row.channel, row.address, row.body, row.byAddress]), [
    ['received', 'sms', '+16085550178', 'Great, see you then.', false],
    ['sent', 'email', 'jo@example.test', 'See you soon.', false],
    ['sent', 'sms', '+16085550178', 'See you at five.', false],
  ]);
  // The text from before the switch has no lead on it. It is found by the lead's number, and says so.
  const old = (await handleLeadMessages({ parts: ['v1', 'messages', 'leads', lead.sky], actor: who(), pool: pool as unknown as Sql })).body as Record<string, any>;
  assert.deepEqual(old.messages.map((row: any) => [row.direction, row.body, row.byAddress]), [['sent', 'See you at five.', true]]);

  const refused = (error: unknown) => error instanceof CrmError && error.status === 404;
  await assert.rejects(handleLeadMessages({ parts: ['v1', 'messages', 'leads', lead.booked], actor: who('front_desk', ['verona']), pool: pool as unknown as Sql }), refused);
  await assert.rejects(handleLeadMessages({ parts: ['v1', 'messages', 'leads', lead.booked], actor: who('coach'), pool: pool as unknown as Sql }), refused);
  await assert.rejects(handleLeadMessages({ parts: ['v1', 'messages', 'leads', randomUUID()], actor: who(), pool: pool as unknown as Sql }), refused);
  await assert.rejects(handleLeadMessages({ parts: ['v1', 'messages', 'leads', lead.booked], actor: { ...who(), role: 'guardian', platformRole: 'family' } as Actor, pool: pool as unknown as Sql }), (error: unknown) => error instanceof CrmError && error.status === 403);
});

test('the conversation with a lead says Lead, and a reply stays with the lead', async () => {
  const inbound = (await pool.query(`select id from inbound_messages where provider_message_id = 'SMin1'`)).rows[0].id;
  const s = senders();
  const call = (method: string, parts: string[], body: Record<string, unknown> = {}) => handleConversations({
    method, parts, search: new URLSearchParams(), actor: who(), body, env: LIVE, pool: pool as unknown as Sql, deps: s.deps, now: DAY,
  });
  const open = (await call('GET', ['v1', 'messages', 'conversations', `in_${inbound}`])).body as Record<string, any>;
  assert.equal(open.conversation.name, 'Jo Moss');
  assert.equal(open.conversation.relation, 'Lead');
  assert.equal(open.conversation.leadId, lead.booked);
  assert.equal(open.conversation.memberId, null);
  await call('POST', ['v1', 'messages', 'conversations', `in_${inbound}`, 'reply'], { body: 'Bring water.', sendId: randomUUID() });
  assert.deepEqual(s.texts.map(text => text.to), ['+16085550178']);
  assert.equal((await pool.query(`select lead_id from outbound_message_log where payload->>'text' = 'Bring water.'`)).rows[0].lead_id, lead.booked);
});

test('opt-outs hold a lead back, and a text to a list needs the box they ticked', async () => {
  const stopped = await send({ channel: 'sms', body: 'Hello.', memberIds: [lead.stopped] });
  assert.deepEqual(stopped.body.readyIds, []);
  assert.deepEqual(stopped.body.held.map((row: any) => row.reason), ['opted_out']);
  const tried = await send({ channel: 'sms', body: 'Hello.', memberIds: [lead.stopped], confirm: true });
  assert.equal(tried.s.texts.length, 0, 'nothing goes to a number that said STOP');

  const list = await send({ channel: 'sms', body: 'Open house on Friday.', memberIds: [ana, lead.sky, lead.booked] });
  assert.deepEqual(list.body.readyIds, [ana, lead.booked]);
  assert.deepEqual(list.body.held.map((row: any) => [row.name, row.reason]), [['Sky', 'no_text_consent']]);
  const one = await send({ channel: 'sms', body: 'Are you still coming on Friday?', memberIds: [lead.sky] });
  assert.deepEqual(one.body.readyIds, [lead.sky], 'one person can still be answered');
  const mail = await send({ channel: 'email', subject: 'Open house', body: 'Friday at five.', memberIds: [ana, lead.sky] });
  assert.deepEqual(mail.body.readyIds, [ana, lead.sky], 'email is not held by the text box');
});

test('286 and its undo can each run twice', async () => {
  const up = await readFile(`${migrationsDir}/286_message_recipients.sql`, 'utf8');
  const down = await readFile(`${migrationsDir}/undo/286_message_recipients.sql`, 'utf8');
  await pool.query(up);
  assert.equal((await pool.query(`select enabled from crm_feature_flags where key = 'message_leads'`)).rows[0].enabled, true, 'a second run does not turn a switch off');
  assert.equal((await pool.query(`select count(*)::int as n from outbound_message_log where lead_id is not null`)).rows[0].n, 3);
  const before = (await pool.query(`select count(*)::int as n from outbound_message_log`)).rows[0].n;
  await pool.query(down);
  await pool.query(down);
  assert.equal((await pool.query(`select count(*)::int as n from crm_feature_flags where key in ('message_leads', 'message_typed_recipient')`)).rows[0].n, 0);
  assert.equal((await pool.query(`select count(*)::int as n from outbound_message_log`)).rows[0].n, before, 'no message is lost');
  // Without the columns the pages still work: the switch is gone, so nothing names them.
  const sent = await send({ channel: 'sms', body: 'Still here.', memberIds: [lead.sky], confirm: true });
  assert.equal(sent.s.texts.length, 1);
  await recordInbound(pool as any, { channel: 'sms', from: '+16085550177', body: 'Yes.', providerMessageId: 'SMin2', keyword: 'none', schools: schoolsOfBrand('lvlup') });
  const history = (await handleComms({ method: 'GET', parts: ['v1', 'messages', 'history'], search: new URLSearchParams(), actor: who(), body: {}, pool: pool as any, env: {} }))!.body as { items: unknown[] };
  assert.ok(history.items.length > 0);
  await pool.query(up);
  await pool.query(up);
  assert.deepEqual((await pool.query(`select key, enabled from crm_feature_flags where key in ('message_leads', 'message_typed_recipient') order by key`)).rows,
    [{ key: 'message_leads', enabled: false }, { key: 'message_typed_recipient', enabled: false }]);
});
