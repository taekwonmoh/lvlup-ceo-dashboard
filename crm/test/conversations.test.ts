/**
 * Two-way texts and emails: who an incoming message is filed under, who can read it,
 * and where a reply goes. Real Postgres, fake senders, invented contacts.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import pg from 'pg';
import { LOCATION_IDS } from '../src/automations.ts';
import { migrate } from '../src/migrate.ts';
import type { Actor } from '../src/auth.ts';
import { handleComms } from '../src/comms-routes.ts';
import { handleConversations, isConversationPath } from '../src/conversations.ts';
import { handleEmailInbound, newText } from '../src/email-inbound.ts';
import type { EmailMessage } from '../src/email-send.ts';
import { suppress } from '../src/message-suppressions.ts';
import type { Sql } from '../src/query.ts';
import { emailReplyTargets, SCHOOL_SENDERS } from '../src/school-senders.ts';
import { handleTwilioInbound } from '../src/sms-inbound.ts';
import type { SmsMessage } from '../src/sms-send.ts';
import { handleStaffMessages } from '../src/staff-messages.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const DAY = new Date('2026-12-24T18:00:00Z');
const NIGHT = new Date('2026-12-25T04:30:00Z');
const ENV = {
  EMAIL_DELIVERY_ENABLED: '1', SMS_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live',
  RESEND_FROM: 'LVLUP <hello@example.test>', RESEND_API_KEY: 'test-key',
  TWILIO_AUTH_TOKEN: 'test-token', TWILIO_MESSAGING_SERVICE_LVLUP: 'MGlvlup', TWILIO_MESSAGING_SERVICE_GONINJA: 'MGninja',
  RESEND_WEBHOOK_SECRET: 'whsec_' + Buffer.from('test-secret').toString('base64'), INBOUND_EMAIL_DOMAIN: 'reply.example.test',
} as Record<string, string>;
const MOM = '+16085550101';
const DAD = '+16085550102';
const STRANGER = '+16085550199';
const BOTH = '+16085550103';
const OTHER = '+16085550104';

let pool: pg.Pool;
const kids: Record<string, string> = {};
let sms = 0;

function who(role: 'admin' | 'staff' = 'staff', locationIds = ['waunakee']): Actor {
  return { role, email: role + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
const OWNER = who('admin');

async function text(from: string, body: string, extra: Record<string, string> = {}) {
  const params: Record<string, string> = { From: from, Body: body, MessageSid: 'SM' + (sms += 1), MessagingServiceSid: 'MGlvlup', ...extra };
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

async function api(method: string, path: string, opts: { actor?: Actor; body?: Record<string, unknown>; s?: ReturnType<typeof senders>; now?: Date } = {}) {
  const url = new URL('https://x.test/v1/messages/conversations' + path);
  const parts = url.pathname.split('/').filter(Boolean);
  assert.ok(isConversationPath(method, parts), path);
  const res = await handleConversations({
    method, parts, search: url.searchParams, actor: opts.actor || who(), body: opts.body || {}, env: ENV,
    pool: pool as unknown as Sql, deps: (opts.s || senders()).deps, now: opts.now || DAY,
  });
  return res.body as Record<string, any>;
}
const find = async (address: string, actor = OWNER) => ((await api('GET', '', { actor })).conversations as Record<string, any>[]).filter(row => row.address === address);

async function comms(path: string, actor: Actor) {
  const url = new URL('https://x.test/v1/messages/' + path);
  const res = await handleComms({ method: 'GET', parts: url.pathname.split('/').filter(Boolean), search: url.searchParams, actor, body: {}, pool, env: {} as NodeJS.ProcessEnv });
  return res!.body as Record<string, any>;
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
  bootstrapDatabase('crm_conversations_test');
  pool = new pg.Pool({ connectionString: 'postgres://crm:crm@127.0.0.1:5432/crm_conversations_test' });
  await migrate(pool);
  const alder = await family('Alder', { phone: MOM, email: 'mom@example.test' }, [['Ana', 'waunakee']]);
  await pool.query(
    `insert into member_contacts (family_id, kind, first_name, last_name, relationship, phone, email) values ($1, 'other', 'Sam', 'Alder', 'Dad', $2, 'dad@example.test')`,
    [alder, DAD],
  );
  await family('Elm', { phone: OTHER, email: 'elm@example.test' }, [['Eli', 'waunakee']]);
  await family('Birch', { phone: BOTH, email: 'both@example.test' }, [['Bo', 'verona'], ['Bea', 'goninjaV']]);
});

after(async () => { if (pool) await pool.end(); });

test('each parent has their own conversation, filed under the student and school', async () => {
  await text(MOM, 'Is class on tonight?');
  await text(DAD, 'Can Ana come at 5?', { NumMedia: '1' });
  const [mom] = await find(MOM);
  const [dad] = await find(DAD);
  assert.deepEqual([mom.name, mom.relation, mom.student, mom.locationId, mom.unread], ['Pat Alder', 'Mom', 'Ana Alder', 'waunakee', 1]);
  assert.deepEqual([dad.name, dad.relation, dad.student, dad.locationId], ['Sam Alder', 'Dad', 'Ana Alder', 'waunakee']);
  const read = await api('GET', '/' + dad.id);
  assert.equal(read.messages.length, 1);
  assert.match(read.messages[0].body, /Can Ana come at 5\?[\s\S]*1 photo or file/);
});

test('a repeated webhook is stored once', async () => {
  await text(MOM, 'Same text', { MessageSid: 'SMsame' });
  await text(MOM, 'Same text', { MessageSid: 'SMsame' });
  assert.equal((await pool.query(`select 1 from inbound_messages where body = 'Same text'`)).rowCount, 1);
});

test('the brand number picks the school when a parent has students at two', async () => {
  await text(BOTH, 'Hi from ninja', { MessagingServiceSid: 'MGninja' });
  assert.deepEqual((await find(BOTH)).map(row => row.locationId), ['goninjaV']);
  await text(BOTH, 'Hi from taekwondo');
  assert.deepEqual((await find(BOTH)).map(row => row.locationId).sort(), ['goninjaV', 'verona']);
});

test('a reply goes only to the person who wrote, once, and shows in full', async () => {
  const [dad] = await find(DAD);
  const s = senders();
  const body = 'Yes, 5 PM works. ' + 'See you then. '.repeat(20);
  const sendId = randomUUID();
  const first = await api('POST', `/${dad.id}/reply`, { body: { body, sendId }, s });
  const again = await api('POST', `/${dad.id}/reply`, { body: { body, sendId }, s });
  assert.deepEqual([first.status, again.status, first.to], ['sent', 'already_sent', [DAD]]);
  assert.deepEqual(s.texts.map(row => row.to), [DAD]);
  assert.equal(s.texts[0].messagingServiceSid, 'MGlvlup');
  const read = await api('GET', '/' + dad.id);
  assert.deepEqual(read.messages.map((row: any) => row.direction), ['received', 'sent']);
  assert.equal(read.messages[1].body, body.trim());
  const [after] = await find(DAD);
  assert.deepEqual([after.lastFrom, after.unread], ['us', 0]);
  // Mom's conversation does not show it.
  const [mom] = await find(MOM);
  assert.ok(!(await api('GET', '/' + mom.id)).messages.some((row: any) => row.direction === 'sent'));
});

test('a reply is refused overnight, after an opt-out, and with nothing written', async () => {
  const [mom] = await find(MOM);
  const s = senders();
  const send = (now = DAY, body = 'Hello') => api('POST', `/${mom.id}/reply`, { body: { body, sendId: randomUUID() }, s, now });
  await assert.rejects(send(NIGHT), { status: 409 });
  await assert.rejects(send(DAY, ' '), { status: 400 });
  await suppress(pool, 'sms', MOM, 'sms_stop');
  await assert.rejects(send(), { code: 'opted_out' });
  assert.equal((await api('GET', '/' + mom.id)).conversation.optedOut, true);
  await text(MOM, 'START');
  assert.equal((await api('GET', '/' + mom.id)).conversation.optedOut, false);
  assert.equal(s.texts.length, 0);
});

test('staff see only their school, and the unread count follows', async () => {
  const [mom] = await find(MOM);
  const verona = who('staff', ['verona']);
  await assert.rejects(api('GET', '/' + mom.id, { actor: verona }), { status: 404 });
  await assert.rejects(api('POST', `/${mom.id}/read`, { actor: verona }), { status: 404 });
  await assert.rejects(api('POST', `/${mom.id}/reply`, { actor: verona, body: { body: 'x', sendId: randomUUID() } }), { status: 404 });
  await assert.rejects(api('GET', '?locationId=waunakee', { actor: verona }), { status: 404 });
  assert.deepEqual((await api('GET', '', { actor: verona })).conversations.map((row: any) => row.locationId), ['verona']);
  const parent = { ...who(), role: 'member' } as unknown as Actor;
  await assert.rejects(api('GET', '', { actor: parent }), { status: 404 });
  const before = (await comms('unread', who())).count;
  assert.ok(before > 0);
  await api('POST', `/${mom.id}/read`);
  assert.equal((await comms('unread', who())).count, before - mom.unread);
});

test('an unknown sender is owner-only until an owner picks a school', async () => {
  await text(STRANGER, 'Do you have trial classes?');
  const [row] = await find(STRANGER);
  assert.deepEqual([row.locationId, row.student, row.name], [null, null, null]);
  await assert.rejects(api('GET', '/' + row.id), { status: 404 });
  await assert.rejects(api('POST', `/${row.id}/school`, { body: { locationId: 'deforest' } }), { status: 404 });
  await assert.rejects(api('POST', `/${row.id}/reply`, { actor: OWNER, body: { body: 'Yes', sendId: randomUUID() } }), { code: 'needs_school' });
  await api('POST', `/${row.id}/school`, { actor: OWNER, body: { locationId: 'deforest' } });
  await text(STRANGER, 'Thanks!');
  assert.deepEqual((await find(STRANGER)).map(item => [item.locationId, item.unread]), [['deforest', 2]]);
});

// --- a text from a phone that is not a family's -----------------------------

const NINJA = { MessagingServiceSid: 'MGninja' };
let nextPhone = 200;
const phone = () => '+16085550' + (nextPhone += 1);
/** The school and name each text from this phone was filed under, oldest first. */
const filed = async (from: string) => (await pool.query(
  `select location_id, contact_name, contact_relation, member_id from inbound_messages where from_address = $1 order by received_at`, [from],
)).rows;
const schoolOf = async (from: string) => (await filed(from)).at(-1)!.location_id;
const sentence = (name: string) => `Hi! I have a question about ${name}.`;

async function imported(school: string, number: string, name: string, on: string | null, status = 'trial') {
  await pool.query(
    `insert into imported_leads (location_id, gymdesk_lead_id, guardian_name, child_name, status, joined_on, phone) values ($1, $2, $3, 'Kid Sample', $4, $5, $6)`,
    [school, randomUUID(), name, status, on, number],
  );
}

test('the website’s ready-made text lands at the school it names, for all six', async () => {
  for (const school of SCHOOL_SENDERS) {
    const from = phone();
    await text(from, sentence(school.name), school.brand === 'goninja' ? NINJA : {});
    assert.equal(await schoolOf(from), school.id);
    await text(from, 'Thanks!', school.brand === 'goninja' ? NINJA : {});
    assert.equal(await schoolOf(from), school.id, 'the next text stays there');
  }
});

test('a school named in a new person’s own words counts only when it is the one school named', async () => {
  const cases: [string, string | null, Record<string, string>?][] = [
    ['do you have classes in verona', 'verona'],
    ['Is the East   Madison school open?', 'eastmad'],
    ['eastmadison please', 'eastmad'],
    ['De Forest trial?', 'deforest'],
    ['Hi! I have a question for LVLUP. My school is: Waunakee', 'waunakee'],
    ['Waunakee, the one by the Waunakee library', 'waunakee'],
    ['is Waunakee or Verona closer?', null],
    ['Do you have a school in Madison?', null],
    ['Veronas mom here', null],
    ['How much is it?', null],
    ['Go Ninja Waunakee birthday party?', null],
    ['is GoNinja in Verona?', null],
    [sentence('Go Ninja Waunakee'), null],
    ['Open gym in Waunakee?', 'goninjaW', NINJA],
    ['Go Ninja Verona hours?', 'goninjaV', NINJA],
    ['LVLUP Waunakee class times?', null, NINJA],
    [sentence('LVLUP Verona'), null, NINJA],
    ['East Madison?', null, NINJA],
    // A number that is not set up as either brand's: a town could be either one.
    ['do you have classes in verona', null, { MessagingServiceSid: 'MGother' }],
  ];
  for (const [body, school, extra] of cases) {
    const from = phone();
    await text(from, body, extra);
    assert.equal(await schoolOf(from), school, body);
  }
});

test('a text from a lead goes to the lead’s school, with their name and no member', async () => {
  const from = phone();
  await imported('verona', '608-555-0' + from.slice(-3), 'Lee Sample', '2026-12-01');
  await imported('deforest', from, 'Lee Older', '2026-03-01');
  await imported('waunakee', from, 'Lee Undated', null);
  await imported('goninjaW', from, 'Lee Ninja', '2026-12-20');
  await text(from, 'Hi there');
  assert.deepEqual(await filed(from), [{ location_id: 'verona', contact_name: 'Lee Sample', contact_relation: 'Lead', member_id: null }]);
  const [row] = await find(from);
  assert.deepEqual([row.name, row.relation, row.student, row.memberId], ['Lee Sample', 'Lead', null, null]);
  // The same phone on the other brand's number is that brand's lead.
  await text(from, 'Hi ninja', NINJA);
  assert.equal(await schoolOf(from), 'goninjaW');

  // A lead from the website or the desk, then a request to join.
  const web = phone();
  await pool.query(`insert into leads (location_id, guardian_name, phone, source, created_at) values ('eastmad', 'Web Sample', $1, 'website', '2026-12-10')`, [web]);
  await text(web, 'Hello');
  assert.deepEqual((await filed(web)).map(r => [r.location_id, r.contact_name]), [['eastmad', 'Web Sample']]);
  const join = phone();
  await pool.query(`insert into leads (location_id, guardian_name, phone, source, created_at) values ('eastmad', 'Web Sample', $1, 'website', '2026-12-10')`, [join]);
  await pool.query(
    `insert into enrollment_requests (location_id, guardian_first_name, guardian_last_name, email, phone, request_key, created_at) values ('deforest', 'Join', 'Sample', 'join@example.test', $1, 'web:join', '2026-12-12')`, [join],
  );
  await text(join, 'Hello');
  assert.deepEqual((await filed(join)).map(r => [r.location_id, r.contact_name]), [['deforest', 'Join Sample']]);
  // Someone who already joined is not called a lead.
  const joined = phone();
  await imported('verona', joined, 'Joined Sample', '2026-12-01', 'converted');
  await text(joined, 'Hello');
  assert.deepEqual((await filed(joined)).map(r => [r.location_id, r.contact_name, r.contact_relation]), [['verona', 'Joined Sample', null]]);
});

test('when they disagree: the website’s sentence, then the conversation, then the lead, then a school in passing', async () => {
  const from = phone();
  await imported('verona', from, 'Lee Sample', '2026-12-01');
  await text(from, 'Is Waunakee open today?');
  assert.equal(await schoolOf(from), 'verona', 'a lead beats a school in passing');
  await text(from, sentence('LVLUP Waunakee') + ' Is it closer than East Madison?');
  assert.equal(await schoolOf(from), 'waunakee', 'the sentence beats the conversation and the lead');
  await text(from, 'And how far is DeForest?');
  assert.equal(await schoolOf(from), 'waunakee', 'the newest conversation beats the lead and a school in passing');
  await text(from, 'Hi! I have a question for LVLUP. My school is: DeForest');
  assert.equal(await schoolOf(from), 'deforest', 'the website’s other sentence counts the same');
  assert.ok((await filed(from)).every(r => r.contact_name === 'Lee Sample'));
  // A family on file stays with their own school.
  await text(MOM, sentence('LVLUP Verona'));
  assert.equal(await schoolOf(MOM), 'waunakee');
});

test('a family that texts the other brand is named, and never filed at a school of the wrong brand', async () => {
  await text(DAD, 'Do you have open gym?', NINJA);
  const last = async () => (await filed(DAD)).at(-1)!;
  assert.deepEqual(await last(), { location_id: null, contact_name: 'Sam Alder', contact_relation: 'Dad', member_id: kids.Ana });
  await text(DAD, 'I mean at Verona', NINJA);
  assert.equal((await last()).location_id, 'goninjaV');
  await text(DAD, 'Thanks', NINJA);
  assert.equal((await last()).location_id, 'goninjaV', 'that brand’s conversation goes on');
  await text(DAD, 'Is Ana in class?');
  assert.equal((await last()).location_id, 'waunakee', 'their own school is unchanged');
});

test('a question sent before the school is known goes along once it is', async () => {
  const verona = who('staff', ['verona']);
  const from = phone();
  await text(from, 'What does it cost?');
  await text(from, 'Do you have open gym?', NINJA);
  await pool.query(`update inbound_messages set received_at = now() - interval '3 days' where from_address = $1`, [from]);
  await text(from, 'My son is 7 and has never tried this.');
  await text(from, 'Is Saturday open gym?', NINJA);
  assert.deepEqual((await filed(from)).map(r => r.location_id), [null, null, null, null]);
  await text(from, 'Sorry, for Verona');
  const [row] = await find(from, verona);
  assert.deepEqual((await api('GET', '/' + row.id, { actor: verona })).messages.map((m: any) => m.body.split('\n')[0]), ['My son is 7 and has never tried this.', 'Sorry, for Verona']);
  assert.equal(row.unread, 2);
  // An older question, and one for the other brand, wait for a person.
  assert.deepEqual((await pool.query(`select location_id from inbound_messages where from_address = $1 order by received_at`, [from])).rows.map(r => r.location_id), [null, null, 'verona', null, 'verona']);
  await text(from, 'At Go Ninja Waunakee', NINJA);
  assert.deepEqual((await filed(from)).map(r => r.location_id), [null, null, 'verona', 'goninjaW', 'verona', 'goninjaW']);
});

test('when one person texts both numbers, picking a school moves only that brand’s texts', async () => {
  const from = phone();
  await text(from, 'price?');
  await text(from, 'open gym?', NINJA);
  await text(from, 'which one?', { MessagingServiceSid: 'MGother' });
  const schools = async () => (await filed(from)).map(r => r.location_id);
  const pick = async (locationId: string) => {
    const row = (await find(from)).find(item => !item.locationId)!;
    return (await api('POST', `/${row.id}/school`, { actor: OWNER, body: { locationId } })).waiting;
  };
  assert.equal(await pick('waunakee'), 1);
  assert.deepEqual(await schools(), ['waunakee', null, 'waunakee'], 'one that does not say its number goes along');
  assert.equal((await api('GET', '/' + (await find(from)).find(item => !item.locationId)!.id, { actor: OWNER })).messages.length, 1);
  assert.equal(await pick('goninjaV'), 0);
  assert.deepEqual(await schools(), ['waunakee', 'goninjaV', 'waunakee']);
  await text(from, 'Thanks', NINJA);
  assert.equal((await schools()).at(-1), 'goninjaV');

  // With texts to one number only, a person can still send them to the other brand.
  const wrong = phone();
  await text(wrong, sentence('LVLUP Verona'), NINJA);
  const [row] = await find(wrong);
  assert.equal((await api('POST', `/${row.id}/school`, { actor: OWNER, body: { locationId: 'verona' } })).waiting, 0);
  assert.equal(await schoolOf(wrong), 'verona');
});

test('a text with no school says which number it was sent to', async () => {
  const saved = async (from: string) => (await pool.query(`select body from inbound_messages where from_address = $1 order by received_at desc limit 1`, [from])).rows[0].body;
  await text(OTHER, 'When is open gym?', NINJA);
  assert.equal(await saved(OTHER), 'When is open gym?\n\n[Sent to the Go Ninja number.]');
  const from = phone();
  await text(from, 'x'.repeat(5000));
  const long = await saved(from);
  assert.equal(long.length, 4000);
  assert.ok(long.endsWith('x\n\n[Sent to the LVLUP number.]'));
  // The page reads it in both places.
  assert.match((await find(OTHER))[0].preview, /Sent to the Go Ninja number/);
  assert.ok((await comms('history?direction=received&limit=200', OWNER)).items.some((item: any) => item.from === OTHER && /Go Ninja number/.test(item.body)));
  // One that has a school, or came on a number that is neither brand's, is saved as written.
  await text(OTHER, 'Is class on?');
  assert.equal(await saved(OTHER), 'Is class on?');
  const odd = phone();
  await text(odd, 'Hello', { MessagingServiceSid: 'MGother' });
  assert.equal(await saved(odd), 'Hello');
});

test('a parent with students at two schools reaches the one the website’s sentence names', async () => {
  const from = phone();
  await family('Cedar', { phone: from, email: 'cedar@example.test' }, [['Cal', 'waunakee'], ['Cam', 'verona']]);
  const last = async () => { const r = (await filed(from)).at(-1)!; return [r.location_id, r.member_id]; };
  await text(from, 'Is class on?');
  assert.deepEqual(await last(), ['waunakee', kids.Cal]);
  await text(from, 'And at Verona?');
  assert.deepEqual(await last(), ['waunakee', kids.Cal], 'a school in passing does not move the conversation');
  await text(from, sentence('LVLUP Verona'));
  assert.deepEqual(await last(), ['verona', kids.Cam]);
  await text(from, 'Thanks!');
  assert.deepEqual(await last(), ['verona', kids.Cam], 'the next text stays there');
  // They have no student in DeForest, so their own conversation goes on.
  await text(from, sentence('LVLUP DeForest'));
  assert.deepEqual(await last(), ['verona', kids.Cam]);

  // One phone on two families: the family at the named school, not just the first one.
  const shared = phone();
  await family('Shareda', { phone: shared, email: 'shareda@example.test' }, [['Sia', 'waunakee']]);
  await family('Sharedb', { phone: shared, email: 'sharedb@example.test' }, [['Sib', 'verona']]);
  await text(shared, 'Do you have a class at Verona today?');
  assert.deepEqual((await filed(shared)).map(r => [r.location_id, r.contact_name]), [['verona', 'Pat Sharedb']], 'with no conversation yet, a school in passing decides');
  await text(shared, sentence('LVLUP Waunakee'));
  assert.equal((await filed(shared)).at(-1)!.contact_name, 'Pat Shareda');
});

test('a school sees who wrote, but not a student or profile it cannot open', async () => {
  const from = phone();
  await family('Dune', { phone: from, email: 'dune@example.test' }, [['Dee', 'goninjaW']]);
  await text(from, sentence('LVLUP Verona'));
  const seen = async (actor: Actor) => {
    const [row] = await find(from, actor);
    const { conversation } = await api('GET', '/' + row.id, { actor });
    assert.deepEqual([conversation.name, conversation.student, conversation.memberId], [row.name, row.student, row.memberId]);
    return [row.name, row.student, row.memberId];
  };
  assert.deepEqual(await seen(who('staff', ['verona'])), ['Pat Dune', null, null]);
  for (const actor of [who('staff', ['verona', 'goninjaW']), who('staff', [...LOCATION_IDS]), OWNER]) {
    assert.deepEqual(await seen(actor), ['Pat Dune', 'Dee Dune', kids.Dee]);
  }
  // What we send back is still kept with the student it is about.
  const [row] = await find(from);
  await api('POST', `/${row.id}/reply`, { actor: who('staff', ['verona']), body: { body: 'Yes, come by.', sendId: randomUUID() } });
  assert.equal((await pool.query(`select member_id from outbound_message_log where payload->>'to' = $1`, [from])).rows[0].member_id, kids.Dee);
  // All messages keeps the student's name back too, and a name tag cannot fetch it.
  const party = async (actor: Actor) => (await comms('history?direction=sent&limit=200', actor)).items.filter((item: any) => item.to === from).map((item: any) => item.party);
  assert.deepEqual(await party(who('staff', ['verona'])), [null]);
  for (const actor of [who('staff', ['verona', 'goninjaW']), who('staff', [...LOCATION_IDS]), OWNER]) assert.deepEqual(await party(actor), ['Dee Dune']);
  const tagged = (actor: Actor, body: string, s = senders()) => api('POST', `/${row.id}/reply`, { actor, body: { body, sendId: randomUUID() }, s }).then(() => s.texts[0].body);
  for (const tag of ['{first}', '{last}', '{family_last}']) await assert.rejects(tagged(who('staff', ['verona']), `Is this for ${tag}?`), { code: 'missing_name' });
  assert.match(await tagged(who('staff', ['verona', 'goninjaW']), 'Is this for {first}?'), /Is this for Dee\?/);
});

test('after one child leaves, a parent’s next text goes to the child who still trains', async () => {
  for (const left of ['cancelled', 'inactive']) {
    const from = phone();
    await family('Fir' + left, { phone: from, email: left + '@example.test' }, [['Fay' + left, 'waunakee'], ['Fox' + left, 'verona']]);
    const last = async () => { const r = (await filed(from)).at(-1)!; return [r.location_id, r.member_id]; };
    const set = (kid: string, status: string) => pool.query(`update members set status = $2 where id = $1`, [kids[kid + left], status]);
    await text(from, 'Is class on?');
    await set('Fay', 'hold');
    await text(from, 'Back in March!');
    assert.deepEqual(await last(), ['waunakee', kids['Fay' + left]], 'a student on hold keeps their conversation');
    await set('Fay', left);
    await text(from, 'Running late for class at Verona');
    assert.deepEqual(await last(), ['verona', kids['Fox' + left]]);
    // With nobody left in class, the newest conversation is the one that goes on.
    await set('Fox', left);
    await text(from, 'Thanks for everything');
    assert.equal((await last())[0], 'verona');
  }
});

test('a town named in passing does not send a first text to the school of a child who left', async () => {
  for (const left of ['cancelled', 'inactive']) {
    for (const leftFirst of [true, false]) {
      const tag = left + leftFirst;
      const here: [string, string] = ['Hal' + tag, 'waunakee'];
      const gone: [string, string] = ['Gil' + tag, 'verona'];
      const from = phone();
      await family('Fam' + tag, { phone: from, email: tag.toLowerCase() + '@example.test' }, leftFirst ? [gone, here] : [here, gone]);
      await pool.query(`update members set status = $2 where id = $1`, [kids[gone[0]], left]);
      await text(from, 'Hi, we live on Verona Road and are running late');
      await text(from, 'Hello?');
      assert.deepEqual((await filed(from)).map((row: any) => [row.location_id, row.member_id]), Array(2).fill(['waunakee', kids[here[0]]]));
      // When both children still train, the town named decides.
      const other = phone();
      await family('Web' + tag, { phone: other, email: 'w' + tag.toLowerCase() + '@example.test' }, [['Wes' + tag, 'verona'], ['Wyn' + tag, 'waunakee']]);
      await text(other, 'Can Wes come to the Verona class tonight?');
      assert.equal((await filed(other))[0].location_id, 'verona', 'both still train, so the town decides');
    }
  }
});

test('a first text goes to the child on a trial or on hold, not to the one who left', async () => {
  for (const status of ['trial', 'hold']) {
    for (const left of ['cancelled', 'inactive']) {
      for (const leftFirst of [true, false]) {
        const tag = status + left + leftFirst;
        const here: [string, string] = ['Ivy' + tag, 'waunakee'];
        const gone: [string, string] = ['Ian' + tag, 'verona'];
        const from = phone();
        await family('Ivo' + tag, { phone: from, email: tag.toLowerCase() + '@example.test' }, leftFirst ? [gone, here] : [here, gone]);
        await pool.query(`update members set status = $2 where id = $1`, [kids[gone[0]], left]);
        await pool.query(`update members set status = $2 where id = $1`, [kids[here[0]], status]);
        for (const words of ['Is class on tonight?', 'We live on Verona Road and are running late']) await text(from, words);
        assert.deepEqual((await filed(from)).map((row: any) => [row.location_id, row.member_id]), Array(2).fill(['waunakee', kids[here[0]]]), tag);
      }
    }
  }
});

test('a message with no school is for an owner or staff who have every school, everywhere it is read', async () => {
  const from = phone();
  await text(from, 'How much is it?');
  const [row] = await find(from);
  const history = async (actor: Actor) => (await comms('history?direction=received&limit=200', actor)).items.some((item: any) => item.from === from);
  const unread = async (actor: Actor) => (await comms('unread', actor)).count;

  const most = who('staff', LOCATION_IDS.slice(1));
  assert.equal((await find(from, most)).length, 0);
  assert.equal(await history(most), false);
  const gone = { status: 404, code: 'not_found' };
  await assert.rejects(api('GET', '/' + row.id, { actor: most }), gone);
  await assert.rejects(api('POST', `/${row.id}/read`, { actor: most }), gone);
  await assert.rejects(api('POST', `/${row.id}/school`, { actor: most, body: { locationId: 'verona' } }), gone);
  await assert.rejects(api('POST', `/in_${randomUUID()}/school`, { actor: most, body: { locationId: 'verona' } }), gone);

  const every = who('staff', [...LOCATION_IDS]);
  assert.equal((await find(from, every)).length, 1);
  assert.equal(await history(every), true);
  assert.equal((await api('GET', '/' + row.id, { actor: every })).messages.length, 1);
  const before = [await unread(every), await unread(most)];
  assert.equal(before[0], await unread(OWNER));
  await api('POST', `/${row.id}/read`, { actor: every });
  assert.deepEqual([await unread(every), await unread(most)], [before[0] - 1, before[1]]);
  await api('POST', `/${row.id}/school`, { actor: every, body: { locationId: 'verona' } });
  assert.equal((await find(from, most))[0].locationId, 'verona');
});

test('All messages shows both directions, filters by school, and hides system text', async () => {
  const s = senders();
  await handleStaffMessages({
    method: 'POST', parts: ['v1', 'messages', 'send'], actor: who(), env: ENV, pool: pool as unknown as Sql, deps: s.deps, now: DAY,
    body: { channel: 'email', subject: 'Snow day', body: 'No class tonight.', memberIds: [kids.Ana], sendId: randomUUID(), confirm: true },
  });
  await pool.query(
    `insert into outbound_message_log (kind, channel, idempotency_key, location_id, status, preview, payload)
     values ('receipt', 'email', 'receipt:1', 'waunakee', 'sent', 'private link here', '{"to":"mom@example.test"}')`,
  );
  const page = await comms('history?locationId=waunakee', OWNER);
  assert.ok(page.items.every((row: any) => row.locationId === 'waunakee'));
  assert.deepEqual([...new Set(page.items.map((row: any) => row.direction))].sort(), ['received', 'sent']);
  const snow = page.items.find((row: any) => row.subjectOrPreview === 'Snow day' && row.to === 'mom@example.test');
  assert.equal(snow.body, 'No class tonight.');
  const receipt = page.items.find((row: any) => row.subjectOrPreview === 'Payment receipt');
  assert.equal(receipt.body, null);
  assert.ok(!JSON.stringify(page).includes('private link'));
  const open = await api('GET', '/' + receipt.conversationId);
  assert.ok(!JSON.stringify(open).includes('private link'));
  await assert.rejects(comms('history?locationId=waunakee', who('staff', ['verona'])), { status: 404 });
  assert.ok((await comms('history', who('staff', ['verona']))).items.every((row: any) => row.locationId === 'verona'));
});

// --- incoming email ---------------------------------------------------------

async function mail(opts: { to?: string; from?: string; text?: string | null; html?: string; env?: Record<string, string>; status?: number; sign?: string; id?: string; at?: number } = {}) {
  const id = opts.id || randomUUID();
  const rawBody = JSON.stringify({ type: 'email.received', data: { email_id: id, from: 'x@example.test', to: [opts.to || 'Waunakee@reply.example.test'], subject: 'Re: Snow day', message_id: '<' + id + '>' } });
  const timestamp = String(opts.at ?? Math.floor(DAY.getTime() / 1000));
  const signature = opts.sign || 'v1,' + createHmac('sha256', Buffer.from('test-secret')).update(`msg_1.${timestamp}.${rawBody}`).digest('base64');
  const asked: string[] = [];
  const res = await handleEmailInbound({
    rawBody, headers: { id: 'msg_1', timestamp, signature }, env: opts.env || ENV, pool, now: DAY.getTime(),
    fetch: (async (url: string) => {
      asked.push(url);
      return new Response(JSON.stringify({ from: opts.from || 'Pat Alder <Mom@example.test>', subject: 'Re: Snow day', text: opts.text === undefined ? 'Thanks!\n\nOn Thu, Dec 24, 2026 LVLUP wrote:\n> No class tonight.' : opts.text, html: opts.html, message_id: '<' + id + '>' }), { status: opts.status || 200 });
    }) as unknown as typeof fetch,
  });
  return { ...res, asked };
}

test('an email reply is filed, and the answer threads back by email', async () => {
  const id = randomUUID();
  assert.equal((await mail({ id })).status, 200);
  await mail({ id });
  const [row] = await find('mom@example.test');
  assert.deepEqual([row.channel, row.name, row.locationId, row.preview, row.unread], ['email', 'Pat Alder', 'waunakee', 'Thanks!', 1]);
  const s = senders();
  await api('POST', `/${row.id}/reply`, { body: { body: 'Stay warm, {first}.', sendId: randomUUID() }, s });
  assert.deepEqual([s.emails[0].to, s.emails[0].subject, s.emails[0].text], ['mom@example.test', 'Re: Snow day', 'Stay warm, Ana.']);
  assert.ok((s.emails[0].replyTo as string[]).includes('waunakee@reply.example.test'));
});

test('incoming email is off without both settings, and rejects a bad or old signature', async () => {
  assert.equal((await mail({ env: { ...ENV, RESEND_WEBHOOK_SECRET: '' } })).status, 404);
  assert.equal((await mail({ env: { ...ENV, INBOUND_EMAIL_DOMAIN: '' } })).status, 404);
  assert.equal((await mail({ sign: 'v1,AAAA' })).status, 401);
  assert.equal((await mail({ at: Math.floor(DAY.getTime() / 1000) - 3600 })).status, 401);
  // Reply-To is unchanged until both settings exist.
  assert.equal(emailReplyTargets({ ...ENV, RESEND_WEBHOOK_SECRET: '' }, 'waunakee').some(row => row.includes('reply.example.test')), false);
});

test('mail for another address is ignored, and a failed fetch asks for a retry', async () => {
  const other = await mail({ to: 'someone@reply.example.test' });
  assert.deepEqual([other.status, other.asked.length], [200, 0]);
  assert.equal((await mail({ status: 500 })).status, 502);
});

test('an email goes to the school it was sent to, whatever school it names', async () => {
  await mail({ from: 'asks@example.test', text: sentence('LVLUP Verona'), to: 'deforest@reply.example.test' });
  assert.deepEqual((await find('asks@example.test')).map(row => row.locationId), ['deforest']);
});

test('an email is filed under the same student as before, whoever the last one was about', async () => {
  await family('Gale', { phone: phone(), email: 'gale@example.test' }, [['Gia', 'waunakee'], ['Gus', 'waunakee']]);
  const from = 'Pat Gale <gale@example.test>';
  const last = async () => (await filed('gale@example.test')).at(-1)!.member_id;
  await mail({ from });
  assert.equal(await last(), kids.Gia);
  for (const status of ['hold', 'cancelled']) {
    await pool.query(`update members set status = $2 where id = $1`, [kids.Gia, status]);
    await mail({ from });
    assert.equal(await last(), kids.Gus, status);
  }
});

test('an address that bounced is said as that, and not as somebody who asked us to stop', async () => {
  await family('Hart', { phone: phone(), email: 'hart@example.test' }, [['Hal', 'waunakee']]);
  await mail({ from: 'Pat Hart <hart@example.test>' });
  const [row] = await find('hart@example.test');
  const s = senders();
  const send = () => api('POST', `/${row.id}/reply`, { body: { body: 'Hello', sendId: randomUUID() }, s });
  const seen = async () => { const who = (await api('GET', '/' + row.id)).conversation; return [who.optedOut, who.bounced]; };
  assert.deepEqual(await seen(), [false, undefined]);
  await suppress(pool, 'email', 'hart@example.test', 'email_unsubscribe');
  assert.deepEqual(await seen(), [true, undefined]);
  await assert.rejects(send(), { code: 'opted_out', message: 'This family opted out of that channel.' });
  await suppress(pool, 'email', 'hart@example.test', 'bounced');
  assert.deepEqual(await seen(), [true, true]);
  const [listed] = await find('hart@example.test');
  assert.deepEqual([listed.optedOut, listed.bounced], [true, true]);
  await assert.rejects(send(), { code: 'bounced', message: 'This email address does not work. Ask the family for a new one.' });
  assert.equal(s.emails.length, 0);
});

test('quoted history and HTML are reduced to what the person wrote', async () => {
  await mail({ from: 'new@example.test', text: null, html: '<style>p{}</style><p>Hi &amp; hello</p><p>Second line</p>', to: 'verona@reply.example.test' });
  const [row] = await find('new@example.test');
  assert.deepEqual([row.locationId, row.preview], ['verona', 'Hi & hello Second line']);
  assert.equal(newText('See you\n\nFrom: LVLUP\nSent: Thursday\nHello'), 'See you');
  assert.equal(newText('On Monday we are away.'), 'On Monday we are away.');
  // Nothing but quoted text is kept rather than shown empty.
  assert.equal(newText('> only a quote'), '> only a quote');
});
