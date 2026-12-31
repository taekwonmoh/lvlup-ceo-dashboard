/**
 * Send anyway: the one text an owner may send during quiet hours. It is a reply in Messages to a
 * number that texted this school in the last 24 hours. Everyone else, every other send, and every
 * other check stay as they were. Real Postgres, fake senders, invented people.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import pg from 'pg';
import { signToken, type Actor } from '../src/auth.ts';
import { handleConversations } from '../src/conversations.ts';
import { migrate } from '../src/migrate.ts';
import { suppress } from '../src/message-suppressions.ts';
import { inQuietHours } from '../src/outbound.ts';
import type { Sql } from '../src/query.ts';
import { handleTwilioInbound } from '../src/sms-inbound.ts';
import type { SmsMessage } from '../src/sms-send.ts';
import { handleStaffMessages } from '../src/staff-messages.ts';
import { dispatchCrm } from '../worker/src/routes.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

const DB = 'crm_send_anyway_test';
const SECRET = 'local-secret';
/** 10:30 PM in Chicago, and noon the day before. */
const NIGHT = new Date('2026-12-25T04:30:00Z');
const DAY = new Date('2026-12-24T18:00:00Z');
const ENV = {
  SMS_DELIVERY_ENABLED: '1', EMAIL_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live',
  TWILIO_AUTH_TOKEN: 'test-token', TWILIO_MESSAGING_SERVICE_LVLUP: 'MGlvlup', TWILIO_MESSAGING_SERVICE_GONINJA: 'MGninja',
} as Record<string, string>;
const MOM = '+16085550141';
const QUIET_ONE = '+16085550142';
const STOPPED = '+16085550143';
const QUIET = { code: 'quiet_hours', message: 'Texts do not go out from 9 PM to 8 AM. Nothing was sent.' };

let pool: pg.Pool;
let sms = 0;
const kids: Record<string, string> = {};
const ids: Record<string, string> = {};

const login = (over: Partial<Actor>): Actor => ({ role: 'staff', email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999, ...over } as Actor);
const OWNER = login({ role: 'admin', email: 'owner@example.test', locationIds: [] });
const LEAD = login({ email: 'lead@example.test', platformRole: 'school_lead' } as Partial<Actor>);
const OPS = login({ email: 'ops@example.test', platformRole: 'ops' } as Partial<Actor>);
const DESK = login({ platformRole: 'front_desk' } as Partial<Actor>);

function senders() {
  const texts: SmsMessage[] = [];
  return { texts, deps: { smsSender: async (msg: SmsMessage) => { texts.push(msg); return { providerMessageId: 'SM_' + randomUUID() }; } } };
}

/** One incoming text, as Twilio sends it, received this long before NIGHT. */
async function texted(from: string, hoursBefore: number, body = 'Is class still on tomorrow?') {
  const params: Record<string, string> = { From: from, Body: body, MessageSid: 'SM' + (sms += 1), MessagingServiceSid: 'MGlvlup' };
  const url = 'https://api.example.test/v1/webhooks/twilio-inbound';
  const signature = createHmac('sha1', ENV.TWILIO_AUTH_TOKEN).update(url + Object.keys(params).sort().map(key => key + params[key]).join('')).digest('base64');
  await handleTwilioInbound({ method: 'POST', parts: ['v1', 'webhooks', 'twilio-inbound'], rawBody: new URLSearchParams(params).toString(), requestUrl: url, signature, env: ENV, pool });
  const at = new Date(NIGHT.getTime() - hoursBefore * 3600_000).toISOString();
  const row = (await pool.query(`update inbound_messages set received_at = $2 where provider_message_id = $1 returning id`, [params.MessageSid, at])).rows[0];
  return 'in_' + row.id;
}

function reply(id: string, actor: Actor, body: Record<string, unknown>, s = senders(), now = NIGHT, env = ENV) {
  return handleConversations({
    method: 'POST', parts: ['v1', 'messages', 'conversations', id, 'reply'], search: new URLSearchParams(), actor,
    body: { body: 'Yes, see you at 5.', sendId: randomUUID(), ...body }, env, pool: pool as unknown as Sql, deps: s.deps, now,
  }).then(res => res.body as Record<string, any>);
}

const logged = async (to: string) => (await pool.query(
  `select status, reason, payload from outbound_message_log where channel = 'sms' and payload->>'to' = $1 order by created_at`, [to],
)).rows;
const audits = async (action: string) => (await pool.query(`select actor_email, entity_id from audit_log where action = $1 order by at`, [action])).rows;

async function family(last: string, phone: string, first: string) {
  const id = (await pool.query(`insert into families (display_name) values ($1) returning id`, [last + ' family'])).rows[0].id;
  const g = (await pool.query(`insert into guardians (email, first_name, last_name, phone, relationship) values ($1, 'Pat', $2, $3, 'Mom') returning id`, [last.toLowerCase() + '@example.test', last, phone])).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [id, g]);
  kids[first] = (await pool.query(`insert into members (family_id, location_id, first_name, last_name) values ($1, 'waunakee', $2, $3) returning id`, [id, first, last])).rows[0].id;
  return id as string;
}

before(async () => {
  bootstrapDatabase(DB);
  grantCrmApp();
  pool = new pg.Pool({ connectionString: 'postgres://crm:crm@127.0.0.1:5432/' + DB });
  await migrate(pool);
  await family('Alder', MOM, 'Ana');
  await family('Birch', QUIET_ONE, 'Bo');
  await family('Cedar', STOPPED, 'Cy');
  ids.mom = await texted(MOM, 2);
  ids.old = await texted(QUIET_ONE, 25);
  ids.stopped = await texted(STOPPED, 1);
});

after(async () => { if (pool) await pool.end(); });

test('an owner is refused first, with the offer, and nothing is sent or written', async () => {
  const s = senders();
  await assert.rejects(reply(ids.mom, OWNER, {}, s), (err: any) => {
    assert.deepEqual([err.status, err.code, err.message, err.details], [409, QUIET.code, QUIET.message, { sendAnyway: true }]);
    return true;
  });
  assert.equal(s.texts.length, 0);
  assert.deepEqual(await logged(MOM), []);
  assert.deepEqual(await audits('staff_message_after_hours'), []);
});

test('the second press sends that one text now, once, and keeps who did it', async () => {
  const s = senders();
  const sendId = randomUUID();
  const first = await reply(ids.mom, OWNER, { sendId, afterHours: true }, s);
  const again = await reply(ids.mom, OWNER, { sendId, afterHours: true }, s);
  assert.deepEqual([first.status, first.sent, first.to, again.status], ['sent', true, [MOM], 'already_sent']);
  assert.deepEqual(s.texts.map(row => [row.to, row.body, row.messagingServiceSid]), [[MOM, 'Yes, see you at 5.', 'MGlvlup']]);
  const rows = await logged(MOM);
  assert.deepEqual(rows.map(row => [row.status, row.reason]), [['sent', null]], 'sent now, not put off until morning');
  assert.deepEqual([rows[0].payload.by, rows[0].payload.afterHours], ['owner@example.test', 'owner@example.test']);
  const marks = await audits('staff_message_after_hours');
  assert.ok(marks.length >= 1 && marks.every(row => row.actor_email === 'owner@example.test' && 'in_' + row.entity_id === ids.mom));
});

test('nobody but an owner gets the offer or the send, whatever the page asks for', async () => {
  for (const actor of [LEAD, OPS, DESK]) {
    for (const body of [{}, { afterHours: true }]) {
      const s = senders();
      await assert.rejects(reply(ids.mom, actor, body, s), (err: any) => {
        assert.deepEqual([err.status, err.code, err.message, err.details], [409, QUIET.code, QUIET.message, undefined], actor.email);
        return true;
      });
      assert.equal(s.texts.length, 0);
    }
  }
  assert.equal((await logged(MOM)).length, 1, 'only the owner’s text is on the log');
  assert.ok((await audits('staff_message_after_hours')).every(row => row.actor_email === 'owner@example.test'));
});

test('a number that has not texted this school in the last 24 hours is refused as before', async () => {
  for (const body of [{}, { afterHours: true }]) {
    const s = senders();
    await assert.rejects(reply(ids.old, OWNER, body, s), (err: any) => { assert.deepEqual([err.code, err.details], [QUIET.code, undefined]); return true; });
    assert.equal(s.texts.length, 0);
  }
  // A text they sent to another school does not count for this one.
  await pool.query(`update inbound_messages set received_at = $2, location_id = 'verona' where id = $1`, [ids.old.slice(3), new Date(NIGHT.getTime() - 3600_000).toISOString()]);
  await pool.query(`insert into inbound_messages (channel, from_address, location_id, body, received_at) values ('sms', $1, 'waunakee', 'An older question', $2)`, [QUIET_ONE, new Date(NIGHT.getTime() - 30 * 3600_000).toISOString()]);
  const here = 'in_' + (await pool.query(`select id from inbound_messages where from_address = $1 and location_id = 'waunakee'`, [QUIET_ONE])).rows[0].id;
  await assert.rejects(reply(here, OWNER, { afterHours: true }), (err: any) => { assert.deepEqual([err.code, err.details], [QUIET.code, undefined]); return true; });
  // Our own text to them is not a text from them.
  assert.deepEqual(await logged(QUIET_ONE), []);
});

test('a number that opted out gets no offer and no text', async () => {
  await suppress(pool, 'sms', STOPPED, 'sms_stop');
  for (const body of [{}, { afterHours: true }]) {
    const s = senders();
    await assert.rejects(reply(ids.stopped, OWNER, body, s), (err: any) => { assert.deepEqual([err.code, err.details], [QUIET.code, undefined]); return true; });
    assert.equal(s.texts.length, 0);
  }
  await assert.rejects(reply(ids.stopped, OWNER, { afterHours: true }, senders(), DAY), { code: 'opted_out' });
});

test('delivery off and test mode still hold an owner’s text', async () => {
  const off = senders();
  await assert.rejects(reply(ids.mom, OWNER, { afterHours: true }, off, NIGHT, { ...ENV, SMS_DELIVERY_ENABLED: '0' }), { code: 'delivery_off' });
  // Test mode with nobody on the allowed list: the text is dropped, not sent.
  const parked = senders();
  await assert.rejects(reply(ids.mom, OWNER, { afterHours: true }, parked, NIGHT, { ...ENV, OUTBOUND_MODE: '' }), { code: 'send_failed' });
  assert.equal(off.texts.length + parked.texts.length, 0);
});

test('in the daytime the same reply is an ordinary one, with no after-hours mark', async () => {
  const before = (await audits('staff_message_after_hours')).length;
  const s = senders();
  const sent = await reply(ids.mom, OWNER, { afterHours: true, body: 'Good morning.' }, s, DAY);
  assert.equal(sent.status, 'sent');
  const row = (await logged(MOM)).at(-1)!;
  assert.deepEqual([row.payload.text, row.payload.afterHours], ['Good morning.', undefined]);
  assert.equal((await audits('staff_message_after_hours')).length, before);
});

test('a send from New Message, to one family or to a list, and a family thread reply stay refused for an owner', async () => {
  const s = senders();
  const send = (body: Record<string, unknown>) => handleStaffMessages({
    method: 'POST', parts: ['v1', 'messages', 'send'], actor: OWNER, env: ENV, pool: pool as unknown as Sql, deps: s.deps, now: NIGHT,
    body: { channel: 'sms', body: 'No class tomorrow.', sendId: randomUUID(), confirm: true, afterHours: true, ...body },
  });
  for (const memberIds of [[kids.Ana], [kids.Ana, kids.Bo]]) {
    await assert.rejects(send({ memberIds }), (err: any) => { assert.deepEqual([err.code, err.details], [QUIET.code, undefined]); return true; });
  }
  const family = (await pool.query(`select family_id from members where id = $1`, [kids.Ana])).rows[0].family_id;
  const thread = (await pool.query(`insert into message_threads (family_id, member_id, location_id, subject) values ($1, $2, 'waunakee', 'Question') returning id`, [family, kids.Ana])).rows[0].id;
  await assert.rejects(handleStaffMessages({
    method: 'POST', parts: ['v1', 'messages', 'threads', thread, 'reply'], actor: OWNER, env: ENV, pool: pool as unknown as Sql, deps: s.deps, now: NIGHT,
    body: { channel: 'sms', body: 'Yes.', sendId: randomUUID(), afterHours: true },
  }), (err: any) => { assert.deepEqual([err.code, err.details], [QUIET.code, undefined]); return true; });
  assert.equal(s.texts.length, 0);
});

test('the refusal reaches the page with the offer for an owner, and without it for anyone else', async () => {
  // The Worker reads the real clock, so the quiet hours are set to cover it.
  const always = [{ QUIET_HOURS_START: '00:00', QUIET_HOURS_END: '23:59' }, { QUIET_HOURS_START: '12:00', QUIET_HOURS_END: '11:59' }].find(row => inQuietHours(new Date(), row))!;
  await pool.query(`update inbound_messages set received_at = now() - interval '1 hour' where id = $1`, [ids.mom.slice(3)]);
  const call = async (who: Actor, body: Record<string, unknown>) => {
    const res = await dispatchCrm({
      method: 'POST', url: new URL('http://127.0.0.1/v1/messages/conversations/' + ids.mom + '/reply'), authorization: 'Bearer ' + signToken(who as never, SECRET),
      readBody: async () => JSON.stringify({ body: 'Yes.', sendId: randomUUID(), ...body }), pool,
      env: { ...ENV, ...always, OUTBOUND_MODE: '', STAFF_MESSAGES_ENABLED: '1' }, tokenSecret: SECRET, allowLocalTokens: true,
    } as never) as { status: number; body: any };
    return [res.status, res.body?.error?.code, res.body?.error?.details];
  };
  assert.deepEqual(await call(OWNER, {}), [409, 'quiet_hours', { sendAnyway: true }]);
  assert.deepEqual(await call(LEAD, {}), [409, 'quiet_hours', undefined]);
  assert.deepEqual(await call(LEAD, { afterHours: true }), [409, 'quiet_hours', undefined]);
});
