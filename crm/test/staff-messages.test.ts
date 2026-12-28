/**
 * Staff-written email and SMS. Real Postgres, fake senders, invented contacts.
 * No provider is ever called from this file.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { migrate } from '../src/migrate.ts';
import type { Actor } from '../src/auth.ts';
import type { EmailMessage } from '../src/email-send.ts';
import type { SmsMessage } from '../src/sms-send.ts';
import type { Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import { handleComms } from '../src/comms-routes.ts';
import { suppress } from '../src/message-suppressions.ts';
import { capabilityForRoute } from '../src/staff-access.ts';
import { handleStaffMessages, isStaffMessagePath, SEND_BATCH } from '../src/staff-messages.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const DAY = new Date('2026-12-24T18:00:00Z'); // noon in Chicago
const NIGHT = new Date('2026-12-25T04:30:00Z'); // 10:30 PM in Chicago
const LIVE = {
  EMAIL_DELIVERY_ENABLED: '1', SMS_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live',
  RESEND_FROM: 'LVLUP <hello@example.test>',
  TWILIO_MESSAGING_SERVICE_SID: 'MGtest',
} as Record<string, string>;

let pool: pg.Pool;
const ids: Record<string, string> = {};
const fam: Record<string, string> = {};

function who(role: 'admin' | 'staff' = 'staff', locationIds = ['waunakee']): Actor {
  return { role, email: role + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

function senders(failTo = '') {
  const emails: EmailMessage[] = [];
  const texts: SmsMessage[] = [];
  return {
    emails, texts,
    deps: {
      emailSender: async (msg: EmailMessage) => {
        if (msg.to === failTo) throw new CrmError(502, 'provider_down', 'Provider down.');
        emails.push(msg); return { providerMessageId: 're_' + emails.length };
      },
      smsSender: async (msg: SmsMessage) => { texts.push(msg); return { providerMessageId: 'SM_' + texts.length }; },
    },
  };
}

async function call(body: Record<string, unknown>, opts: {
  actor?: Actor; env?: Record<string, string>; s?: ReturnType<typeof senders>; now?: Date; parts?: string[];
} = {}) {
  const s = opts.s || senders();
  const res = await handleStaffMessages({
    method: 'POST',
    parts: opts.parts || ['v1', 'messages', 'send'],
    actor: opts.actor || who(),
    body: { sendId: randomUUID(), ...body },
    env: opts.env || LIVE,
    pool: pool as unknown as Sql,
    deps: s.deps,
    now: opts.now || DAY,
  });
  return { status: res.status, body: res.body as Record<string, any>, s };
}

async function family(key: string, guardian: { email: string; phone?: string | null; secondary?: string } | null, kids: [string, string, string][], loc = 'waunakee') {
  const f = (await pool.query(`insert into families (display_name) values ($1) returning id`, [key + ' family'])).rows[0].id;
  fam[key] = f;
  if (guardian) {
    const g = (await pool.query(
      `insert into guardians (email, first_name, last_name, phone, secondary_email) values ($1, 'Pat', $2, $3, $4) returning id`,
      [guardian.email, key, guardian.phone ?? null, guardian.secondary ?? null],
    )).rows[0].id;
    await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [f, g]);
  }
  for (const [id, first, last] of kids) {
    ids[id] = (await pool.query(
      `insert into members (family_id, location_id, first_name, last_name) values ($1, $2, $3, $4) returning id`,
      [f, loc, first, last],
    )).rows[0].id;
  }
}

before(async () => {
  bootstrapDatabase('crm_staff_messages_test');
  pool = new pg.Pool({ connectionString: 'postgres://crm:crm@127.0.0.1:5432/crm_staff_messages_test' });
  await migrate(pool);
  await family('Alder', { email: 'alder@example.test', phone: '(555) 555-0101', secondary: 'alder2@example.test' }, [['ana', 'Ana', 'Alder'], ['abe', 'Abe', 'Alder']]);
  await family('Birch', { email: 'birch@example.test', phone: '555-555-0102' }, [['bo', 'Bo', 'Birch']]);
  await family('Cedar', { email: 'cedar@example.test', phone: null }, [['cy', 'Cy', 'Cedar']]);
  await family('Dogwood', { email: 'dogwood@example.test', phone: '555-555-0104' }, [['di', 'Di', 'Dogwood']], 'verona');
  await family('Elm', { email: 'elm@example.test', phone: '555-555-0105' }, [['ed', 'Ed', 'Elm']]);
  await suppress(pool as any, 'sms', '+15555550105', 'sms_stop');
});

after(async () => { await pool?.end(); });

const refuses = (code: string, status: number) => (err: unknown) => err instanceof CrmError && err.code === code && err.status === status;

test('paths match, and the messaging switch covers both', () => {
  const reply = ['v1', 'messages', 'threads', randomUUID(), 'reply'];
  assert.equal(isStaffMessagePath('POST', ['v1', 'messages', 'send']), true);
  assert.equal(isStaffMessagePath('POST', reply), true);
  assert.equal(isStaffMessagePath('GET', ['v1', 'messages', 'send']), false);
  assert.equal(isStaffMessagePath('POST', ['v1', 'messages', 'threads']), false);
  assert.equal(capabilityForRoute('POST', ['v1', 'messages', 'send']), 'messaging');
  assert.equal(capabilityForRoute('POST', reply), 'messaging');
});

test('a preview sends nothing, names who is held, and shows the number it would use', async () => {
  const r = await call({ channel: 'sms', body: 'Hi {first}', memberIds: [ids.ana, ids.abe, ids.bo, ids.cy, ids.ed] });
  assert.deepEqual(r.body.readyIds, [ids.ana, ids.bo]);
  assert.deepEqual(r.body.held.map((h: any) => [h.name, h.reason]), [
    ['Abe Alder', 'same_contact'], ['Cy Cedar', 'no_contact'], ['Ed Elm', 'opted_out'],
  ]);
  assert.equal(r.body.sample.text, 'Hi Ana');
  assert.equal(r.body.sent, false);
  assert.equal(r.s.texts.length, 0);
  assert.deepEqual(r.body.recipients.map((row: any) => [row.name, row.to]), [
    ['Ana Alder', [{ address: '+15555550101', name: 'Pat Alder', relation: 'Paying parent', on: true, optedOut: false }]],
    ['Bo Birch', [{ address: '+15555550102', name: 'Pat Birch', relation: 'Paying parent', on: true, optedOut: false }]],
  ]);
  assert.equal((await pool.query(`select 1 from outbound_message_log`)).rowCount, 0);
});

test('a confirmed text goes once per family with its own name; the same sendId never repeats', async () => {
  const s = senders();
  const sendId = randomUUID();
  const body = { channel: 'sms', body: 'Hi {first}, see you Monday.', memberIds: [ids.ana, ids.abe, ids.bo, ids.cy, ids.ed], sendId, confirm: true };
  const r = await call(body, { s });
  assert.deepEqual(s.texts.map(t => [t.to, t.body]), [
    ['+15555550101', 'Hi Ana, see you Monday.'], ['+15555550102', 'Hi Bo, see you Monday.'],
  ]);
  assert.deepEqual([r.body.sentCount, r.body.heldCount, r.body.failedCount], [2, 3, 0]);
  assert.deepEqual(r.body.results.filter((row: any) => row.status === 'sent').map((row: any) => row.to), [['+15555550101'], ['+15555550102']]);
  const again = await call(body, { s });
  assert.equal(s.texts.length, 2);
  assert.deepEqual([again.body.sentCount, again.body.alreadySentCount], [0, 2]);
  const audit = await pool.query(`select actor_email from audit_log where action = 'staff_message_send' and entity_id = $1`, [sendId]);
  assert.equal(audit.rows[0].actor_email, 'staff@example.test');
  // A sibling sent in a later batch of the same message shares the family phone.
  const sibling = await call({ ...body, memberIds: [ids.abe] }, { s });
  assert.equal(sibling.body.alreadySentCount, 1);
  assert.equal(s.texts.length, 2);
});

test('email needs a subject and reaches the primary and secondary address', async () => {
  await assert.rejects(call({ channel: 'email', body: 'Hello', memberIds: [ids.ana], confirm: true }), refuses('bad_subject', 400));
  const r = await call({ channel: 'email', subject: 'For {first}', body: 'Hello {first}', memberIds: [ids.ana], confirm: true });
  assert.deepEqual(r.s.emails.map(m => [m.to, m.subject, m.text]), [
    ['alder@example.test', 'For Ana', 'Hello Ana'], ['alder2@example.test', 'For Ana', 'Hello Ana'],
  ]);
});

test('a provider failure is reported and the same sendId can retry it', async () => {
  const sendId = randomUUID();
  const body = { channel: 'email', subject: 'Hi', body: 'Hello', memberIds: [ids.bo, ids.cy], sendId, confirm: true };
  const down = await call(body, { s: senders('birch@example.test') });
  assert.deepEqual([down.body.sentCount, down.body.failedCount], [1, 1]);
  const up = await call(body);
  assert.deepEqual(up.s.emails.map(m => m.to), ['birch@example.test']);
  assert.deepEqual([up.body.sentCount, up.body.alreadySentCount], [1, 1]);
});

test('delivery off and quiet hours refuse the send and queue nothing', async () => {
  const before = (await pool.query(`select count(*)::int as n from outbound_message_log`)).rows[0].n;
  const msg = { channel: 'sms', body: 'Hello', memberIds: [ids.bo], confirm: true };
  const s = senders();
  await assert.rejects(call(msg, { s, env: { ...LIVE, SMS_DELIVERY_ENABLED: '0' } }), refuses('delivery_off', 409));
  await assert.rejects(call(msg, { s, now: NIGHT }), (err: unknown) =>
    err instanceof CrmError && err.code === 'quiet_hours' && /9 PM to 8 AM/.test(err.message));
  assert.equal(s.texts.length, 0);
  assert.equal((await pool.query(`select count(*)::int as n from outbound_message_log`)).rows[0].n, before);
  const email = await call({ channel: 'email', subject: 'Hi', body: 'Night note', memberIds: [ids.bo], confirm: true }, { now: NIGHT });
  assert.equal(email.body.sentCount, 1);
});

test('test mode keeps an unlisted family from being contacted', async () => {
  const r = await call({ channel: 'sms', body: 'Hello', memberIds: [ids.bo], confirm: true }, { env: { ...LIVE, OUTBOUND_MODE: 'test' } });
  assert.equal(r.s.texts.length, 0);
  assert.deepEqual([r.body.sentCount, r.body.failedCount, r.body.results[0].reason], [0, 1, 'allowlist']);
});

test('school scope, family logins, bad input, and oversized batches are refused', async () => {
  const msg = { channel: 'sms', body: 'Hello', memberIds: [ids.bo] };
  await assert.rejects(call({ ...msg, memberIds: [ids.bo, ids.di], confirm: true }), refuses('not_found', 404));
  await assert.rejects(call(msg, { actor: { ...who(), role: 'guardian' } as Actor }), refuses('forbidden', 403));
  await assert.rejects(call({ ...msg, body: 'Call 608-555-0100' }), refuses('phone_not_accepted', 400));
  await assert.rejects(call({ ...msg, body: 'x'.repeat(481) }), refuses('bad_message', 400));
  await assert.rejects(call({ ...msg, sendId: 'nope' }), refuses('bad_send_id', 400));
  await assert.rejects(call({ ...msg, memberIds: [] }), refuses('empty_audience', 400));
  await assert.rejects(
    call({ ...msg, memberIds: Array.from({ length: SEND_BATCH + 1 }, () => randomUUID()), confirm: true }),
    refuses('too_many_recipients', 400),
  );
});

async function thread(key: string, memberId: string | null, loc = 'waunakee') {
  return (await pool.query(
    `insert into message_threads (family_id, member_id, location_id, subject) values ($1, $2, $3, 'Schedule {first}') returning id`,
    [fam[key], memberId, loc],
  )).rows[0].id as string;
}
const threadBodies = async (id: string) => (await pool.query(`select sender_type, body from messages where thread_id = $1`, [id])).rows;

test('a reply uses the real family, is stored once, and a failed reply is not stored', async () => {
  const id = await thread('Birch', ids.bo);
  const parts = ['v1', 'messages', 'threads', id, 'reply'];
  const sendId = randomUUID();
  const s = senders();
  const first = await call({ channel: 'sms', body: 'Yes {first}, 5 PM works.', sendId }, { parts, s });
  assert.equal(first.body.sent, true);
  assert.deepEqual(s.texts.map(t => [t.to, t.body]), [['+15555550102', 'Yes Bo, 5 PM works.']]);
  const again = await call({ channel: 'sms', body: 'Yes {first}, 5 PM works.', sendId }, { parts, s });
  assert.equal(again.body.status, 'already_sent');
  assert.equal(s.texts.length, 1);
  assert.deepEqual(await threadBodies(id), [{ sender_type: 'staff', body: 'Yes Bo, 5 PM works.' }]);

  const mail = await call({ channel: 'email', body: 'Hello' }, { parts });
  assert.equal(mail.s.emails[0].subject, 'Re: Schedule {first}');
  await assert.rejects(call({ channel: 'email', body: 'Lost' }, { parts, s: senders('birch@example.test') }), refuses('send_failed', 502));
  assert.equal((await threadBodies(id)).length, 2);
});

test('a reply respects opt-out, missing contact, and school scope', async () => {
  const reply = (id: string) => ['v1', 'messages', 'threads', id, 'reply'];
  const msg = { channel: 'sms', body: 'Hello' };
  await assert.rejects(call(msg, { parts: reply(await thread('Elm', null)) }), refuses('opted_out', 409));
  await assert.rejects(call(msg, { parts: reply(await thread('Cedar', null)) }), refuses('no_contact', 409));
  await assert.rejects(call(msg, { parts: reply(await thread('Dogwood', null, 'verona')) }), refuses('not_found', 404));
});

test('history lists staff messages by student and leaves other outbound rows out', async () => {
  await pool.query(
    `insert into outbound_message_log (kind, channel, location_id, status, idempotency_key, preview)
     values ('broadcast', 'sms', 'waunakee', 'sent', 'card-update:tok:sms', 'private link')`,
  );
  const read = async (actor: Actor) => (await handleComms({
    method: 'GET', parts: ['v1', 'messages', 'history'], search: new URLSearchParams('limit=200'), actor, body: {}, pool: pool as any, env: {},
  }))!.body as { items: any[] };
  const mine = (await read(who())).items;
  assert.ok(mine.some(row => row.party === 'Bo Birch' && row.body === 'Hi Bo, see you Monday.' && row.status === 'sent' && row.to === '+15555550102'));
  assert.doesNotMatch(JSON.stringify(mine), /private link/);
  assert.equal((await read(who('staff', ['verona']))).items.length, 0);
});

test('a parent in another home gets the message only when ticked on, for the right child', async () => {
  await family('Fir', { email: 'fir@example.test', phone: '555-555-0106' }, [['fay', 'Fay', 'Fir'], ['gus', 'Gus', 'Fir']]);
  const add = (memberId: string | null, first: string, phone: string, email: string, on: boolean) => pool.query(
    `insert into member_contacts (family_id, member_id, kind, first_name, last_name, relationship, phone, email, gets_texts, gets_emails, added_by)
     values ($1, $2, 'other', $3, 'Fir', 'Dad', $4, $5, $6, $6, 'staff')`, [fam.Fir, memberId, first, phone, email, on]);
  await add(ids.fay, 'Dana', '+15555550107', 'dana@example.test', true);
  await add(null, 'Quiet', '+15555550108', 'quiet@example.test', false);

  const plan = (await call({ channel: 'sms', body: 'Hi', memberIds: [ids.fay] })).body.recipients[0].to;
  assert.deepEqual(plan.map((d: any) => [d.address, d.name, d.on]), [
    ['+15555550106', 'Pat Fir', true], ['+15555550107', 'Dana Fir', true], ['+15555550108', 'Quiet Fir', false],
  ]);
  const both = await call({ channel: 'sms', body: 'Hi', memberIds: [ids.fay], confirm: true });
  assert.deepEqual(both.s.texts.map(t => t.to), ['+15555550106', '+15555550107']);
  // Dana is on file for Fay only.
  const gus = await call({ channel: 'email', subject: 'Hi', body: 'Hi', memberIds: [ids.gus], confirm: true });
  assert.deepEqual(gus.s.emails.map(m => m.to), ['fir@example.test']);
});

test('ticked destinations narrow a send and can never add an address that is not on file', async () => {
  const only = await call({ channel: 'sms', body: 'Hi', memberIds: [ids.fay], to: ['+15555550107', '+15555559999'], confirm: true });
  assert.deepEqual(only.s.texts.map(t => t.to), ['+15555550107']);
  // A number that is normally off still works when staff pick it.
  const picked = await call({ channel: 'sms', body: 'Hi', memberIds: [ids.fay], to: ['+15555550108'], confirm: true });
  assert.deepEqual(picked.s.texts.map(t => t.to), ['+15555550108']);
  const stranger = await call({ channel: 'sms', body: 'Hi', memberIds: [ids.fay], to: ['+15555559999'], confirm: true });
  assert.equal(stranger.s.texts.length, 0);
  assert.equal(stranger.body.heldCount, 1);
  await assert.rejects(call({ channel: 'sms', body: 'Hi', memberIds: [ids.fay], to: 'x' }), refuses('bad_to', 400));
  const optedOut = await call({ channel: 'sms', body: 'Hi', memberIds: [ids.ed], to: ['+15555550105'], confirm: true });
  assert.equal(optedOut.s.texts.length, 0);
});

test('staff see where a thread reply goes; the family copy of the thread does not include it', async () => {
  const id = await thread('Fir', ids.fay);
  const read = async (actor: Actor) => (await handleComms({
    method: 'GET', parts: ['v1', 'messages', 'threads', id], search: new URLSearchParams(), actor, body: {}, pool: pool as any, env: {},
  }))!.body as Record<string, any>;
  assert.deepEqual((await read(who())).destinations.sms.map((d: any) => d.address), ['+15555550106', '+15555550107']);
  const { email } = (await pool.query(`select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1`, [fam.Fir])).rows[0];
  const parent = { ...who(), email, role: 'guardian', platformRole: 'family', locationIds: [], familyIds: [fam.Fir] } as Actor;
  assert.equal('destinations' in await read(parent), false);
  const sent = await call({ channel: 'sms', body: 'Yes' }, { parts: ['v1', 'messages', 'threads', id, 'reply'] });
  assert.deepEqual(sent.body.to, ['+15555550106', '+15555550107']);
});

test('a family from a free class can be written to like any other, at the school of the lead', async () => {
  const lead = (await pool.query(`insert into leads (location_id, guardian_name, child_name, phone, email) values ('waunakee', 'Robin Lee', 'Sky Lee', '6085550177', 'robin@example.test') returning id`)).rows[0].id;
  const desk = { ...who(), platformRole: 'front_desk' } as Actor;
  const review = await call({ channel: 'sms', body: 'Hi, see you and {first_name} at five.', memberIds: [lead] }, { actor: desk });
  assert.equal(review.body.sent, false);
  assert.equal(review.s.texts.length, 0, 'a review sends nothing');
  assert.deepEqual(review.body.recipients.map((row: any) => [row.name, row.to.map((to: any) => [to.address, to.name, to.relation, to.on])]), [['Sky', [['+16085550177', 'Robin Lee', 'Parent', true]]]]);
  const sent = await call({ channel: 'sms', body: 'See you at five.', memberIds: [lead], confirm: true }, { actor: desk });
  assert.deepEqual(sent.s.texts.map(text => text.to), ['+16085550177']);
  const row = (await pool.query(`select member_id, location_id, payload->>'text' as text from outbound_message_log where payload->>'to' = '+16085550177'`)).rows;
  assert.deepEqual(row, [{ member_id: null, location_id: 'waunakee', text: 'See you at five.' }]);
  for (const actor of [{ ...desk, locationIds: ['verona'] }, { ...who(), platformRole: 'coach' }] as Actor[]) {
    await assert.rejects(call({ channel: 'sms', body: 'Hi.', memberIds: [lead] }, { actor }), (error: CrmError) => error.status === 404);
  }
});
