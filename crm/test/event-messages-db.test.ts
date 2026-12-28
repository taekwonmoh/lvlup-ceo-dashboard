/**
 * Email and text from an event roster. Real Postgres, fake senders, invented people.
 * No provider is ever called from this file.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { Actor } from '../src/auth.ts';
import { handleConversations } from '../src/conversations.ts';
import { handleEmailPictures } from '../src/email-picture-routes.ts';
import type { EmailMessage } from '../src/email-send.ts';
import { CrmError } from '../src/errors.ts';
import { handleEventMessages, isEventMessagesPath, smsParts } from '../src/event-messages.ts';
import { handleEventRegistration } from '../src/event-registration-staff.ts';
import { matchSender, recordInbound, schoolsOfBrand } from '../src/inbound-match.ts';
import { suppress } from '../src/message-suppressions.ts';
import { migrate } from '../src/migrate.ts';
import { samplePng } from '../src/photo-bytes.ts';
import type { Sql, SqlPool } from '../src/query.ts';
import type { SmsMessage } from '../src/sms-send.ts';
import { capabilityForRoute } from '../src/staff-access.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const DAY = new Date('2026-12-28T18:00:00Z'); // noon in Chicago
const NIGHT = new Date('2026-12-29T04:30:00Z'); // 10:30 PM in Chicago
const LIVE = {
  EMAIL_DELIVERY_ENABLED: '1', SMS_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live',
  RESEND_FROM_WAUNAKEE: 'LVLUP Waunakee <waunakee@example.test>', RESEND_REPLY_TO_WAUNAKEE: 'reply-waunakee@example.test',
  RESEND_FROM: 'LVLUP <hello@example.test>',
  TWILIO_MESSAGING_SERVICE_LVLUP: 'MGlvlup', TWILIO_MESSAGING_SERVICE_GONINJA: 'MGninja',
} as Record<string, string>;
const MOM = '+16085550101', DAD = '+16085550102', ELM = '+16085550103', BIRCH = '+16085550104', JO = '+16085550111', ABE = '+16085550112';

let pool: pg.Pool;
let camp = '', belt = '';
const reg: Record<string, string> = {};
const kid: Record<string, string> = {};

const who = (role: 'admin' | 'staff' = 'staff', locationIds = ['waunakee']): Actor =>
  ({ role, email: role + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 });

function senders(fail: { to?: string; error?: Error } = {}) {
  const emails: EmailMessage[] = [];
  const texts: SmsMessage[] = [];
  const guard = async (to: string) => { await new Promise(done => setTimeout(done, 15)); if (to === fail.to) throw fail.error; };
  return {
    emails, texts,
    deps: {
      emailSender: async (msg: EmailMessage) => { await guard(String(msg.to)); emails.push(msg); return { providerMessageId: 're_' + randomUUID() }; },
      smsSender: async (msg: SmsMessage) => { await guard(msg.to); texts.push(msg); return { providerMessageId: 'SM_' + randomUUID() }; },
    },
  };
}
type Opts = { actor?: Actor; env?: Record<string, string>; s?: ReturnType<typeof senders>; now?: Date; path?: string; method?: string };
async function call(body: Record<string, unknown> | null, opts: Opts = {}): Promise<Record<string, any>> {
  const method = body ? 'POST' : 'GET';
  const parts = (opts.path || `v1/events/${camp}/messages`).split('/');
  assert.ok(isEventMessagesPath(method, parts), parts.join('/'));
  const res = await handleEventMessages({
    method, parts, actor: opts.actor || who(), body: body ? { sendId: randomUUID(), ...body } : {}, env: opts.env || LIVE,
    pool: pool as unknown as SqlPool, deps: (opts.s || senders()).deps, now: opts.now || DAY,
  });
  return res.body as Record<string, any>;
}
const all = () => Object.values(reg);
const refused = (code: string) => (err: unknown) => err instanceof CrmError && err.code === code;

async function family(last: string, parent: { phone: string | null; email: string; second?: string }, students: [string, string][]) {
  const id = (await pool.query(`insert into families (display_name) values ($1) returning id`, [last + ' family'])).rows[0].id;
  const g = (await pool.query(
    `insert into guardians (email, first_name, last_name, phone, relationship, secondary_email) values ($1, 'Pat', $2, $3, 'Parent', $4) returning id`,
    [parent.email, last, parent.phone, parent.second ?? null])).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [id, g]);
  for (const [first, school] of students) {
    kid[first] = (await pool.query(`insert into members (family_id, location_id, first_name, last_name) values ($1, $2, $3, $4) returning id`, [id, school, first, last])).rows[0].id;
  }
  return id as string;
}
const signUp = async (event: string, first: string, status = 'registered') => {
  reg[first] = (await pool.query(
    `insert into event_registrations (event_id, member_id, family_id, status) select $1, id, family_id, $3 from members where id = $2 returning id`,
    [event, kid[first], status])).rows[0].id;
};
const newEvent = async (name: string, school: string | null, brand: string | null = 'lvlup') => (await pool.query(
  `insert into events (slug, name, brand, location_id, event_type, starts_on, start_time, end_time, capacity, registered, member_price_cents, non_member_price_cents, published, all_schools)
   values ($1, $2, $3, $4, 'camp', '2026-12-30', '08:00', '12:00', 20, 0, 6000, 9000, true, $5) returning id`,
  [name.toLowerCase().replace(/\W+/g, '-'), name, brand, school, school == null])).rows[0].id as string;

before(async () => {
  bootstrapDatabase('crm_event_messages_test');
  pool = new pg.Pool({ connectionString: 'postgres://crm:crm@127.0.0.1:5432/crm_event_messages_test' });
  await migrate(pool);
  const alder = await family('Alder', { phone: MOM, email: 'mom@example.test', second: 'work@example.test' }, [['Ava', 'waunakee'], ['Ben', 'waunakee']]);
  await pool.query(
    `insert into member_contacts (family_id, member_id, kind, first_name, last_name, relationship, phone, email, gets_texts, gets_emails)
     values ($1, $2, 'other', 'Sam', 'Alder', 'Dad', $3, 'dad@example.test', true, true)`, [alder, kid.Ben, DAD]);
  await family('Elm', { phone: ELM, email: 'elm@example.test' }, [['Eli', 'waunakee']]);
  await family('Birch', { phone: BIRCH, email: 'birch@example.test' }, [['Bo', 'verona']]);
  await family('Fir', { phone: null, email: 'person@placeholder.invalid' }, [['Finn', 'waunakee']]);
  camp = await newEvent('Winter Camp', 'waunakee');
  for (const first of ['Ava', 'Ben', 'Eli', 'Bo', 'Finn']) await signUp(camp, first, first === 'Eli' ? 'waitlisted' : 'registered');
  const guest = (await pool.query(
    `insert into leads (location_id, guardian_name, child_name, email, phone, source, status, text_consent_at) values ('waunakee', 'Rae Sample', 'Kit', 'guest@example.test', '(608) 555-0105', 'event_page', 'new', now()) returning id`)).rows[0].id;
  reg.Kit = (await pool.query(`insert into event_registrations (event_id, lead_id, status) values ($1, $2, 'registered') returning id`, [camp, guest])).rows[0].id;
  belt = (await pool.query(`insert into testing_events (name, held_on, location_id, price_cents) values ('Winter Belt Test', '2026-12-30', 'waunakee', 5000) returning id`)).rows[0].id;
  await pool.query(`insert into testing_registrations (testing_event_id, member_id, status, paid) values ($1, $2, 'registered', true), ($1, $3, 'registered', false)`, [belt, kid.Ava, kid.Ben]);
});
after(async () => { if (pool) await pool.end(); });
beforeEach(async () => {
  await pool.query(`delete from event_messages`);
  await pool.query(`delete from outbound_message_log`);
  await pool.query(`delete from message_suppressions`);
  await pool.query(`update crm_feature_flags set enabled = true where key = 'event_roster_messages'`);
});

test('while the switch is off nothing opens and the roster is what it was', async () => {
  const roster = async () => (await handleEventRegistration({ method: 'GET', parts: ['v1', 'events', camp, 'roster'], actor: who(), body: {}, env: {}, pool: pool as unknown as SqlPool })).body as Record<string, unknown>;
  assert.equal((await roster()).canMessage, true);
  await pool.query(`update crm_feature_flags set enabled = false where key = 'event_roster_messages'`);
  assert.equal('canMessage' in await roster(), false);
  await assert.rejects(call(null), refused('not_found'));
  await assert.rejects(call({ channel: 'sms', body: 'Hi', registrationIds: all(), confirm: true }), refused('not_found'));
});

test('the page knows who is going, waiting, not paid, and has no waiver', async () => {
  const page = await call(null, { actor: who('admin', []) });
  assert.deepEqual([page.event.name, page.event.when], ['Winter Camp', 'Wednesday, December 30, 8:00 AM to 12:00 PM']);
  const row = (id: string) => page.people.find((one: { id: string }) => one.id === id);
  assert.equal(page.people.length, 6);
  assert.deepEqual([row(reg.Eli).status, row(reg.Ava).status], ['waitlisted', 'registered']);
  assert.deepEqual([row(reg.Ava).unpaid, row(reg.Eli).unpaid], [true, false]);
  assert.deepEqual([row(reg.Kit).guest, row(reg.Kit).noWaiver], [true, true]);
  await pool.query(`insert into lead_waivers (lead_id, waiver_version, signer_name, signature_data) select lead_id, '1', 'Rae Sample', 'signed' from event_registrations where id = $1`, [reg.Kit]);
  assert.equal((await call(null)).people.find((one: { id: string }) => one.id === reg.Kit).noWaiver, false);
});

test('one text for each family, with the names of its children', async () => {
  const s = senders();
  const draft = { channel: 'sms', body: 'Hi! {first} can bring a snack to camp.', registrationIds: all(), sendId: randomUUID() };
  const plan = await call(draft, { s });
  assert.equal(s.texts.length, 0, 'a preview sends nothing');
  assert.equal((await pool.query(`select 1 from event_messages`)).rowCount, 0, 'and stores nothing');
  assert.deepEqual(plan.recipients.map((row: any) => row.name).sort(), ['Ava Alder and Ben Alder', 'Bo Birch', 'Eli Elm', 'Kit (Rae Sample)']);
  assert.deepEqual(plan.held, [{ id: reg.Finn, name: 'Finn Fir', reason: 'no_contact' }]);
  assert.deepEqual(plan.samples.map((row: any) => row.text), ['Hi! Ava and Ben can bring a snack to camp.', 'Hi! Bo can bring a snack to camp.'], 'one with several children, and one with one child');
  assert.deepEqual(plan.size, { characters: 42, parts: 1 });
  const dad = plan.recipients.find((row: any) => row.name.startsWith('Ava')).to.find((row: any) => row.address === DAD);
  assert.equal(dad.people, 'Ben Alder', 'a contact for one child hears about that child');

  const done = await call({ ...draft, confirm: true }, { s });
  assert.equal(done.results.filter((row: any) => row.status === 'sent').length, 4);
  assert.deepEqual(Object.fromEntries(s.texts.map(row => [row.to, row.body])), {
    [MOM]: 'Hi! Ava and Ben can bring a snack to camp.', [DAD]: 'Hi! Ben can bring a snack to camp.', [ELM]: 'Hi! Eli can bring a snack to camp.',
    [BIRCH]: 'Hi! Bo can bring a snack to camp.', '+16085550105': 'Hi! Kit can bring a snack to camp.',
  });
  assert.ok(s.texts.every(row => row.messagingServiceSid === 'MGlvlup'));

  const page = await call(null);
  assert.deepEqual([page.messages.length, page.messages[0].families, page.messages[0].sends.length], [1, 4, 5]);
  assert.equal(page.messages[0].text, draft.body);
});

test('email reaches the second address and comes from the school of the event', async () => {
  const s = senders();
  await call({ channel: 'email', subject: 'Camp for {first}', body: 'See you soon.', registrationIds: [reg.Ava, reg.Ben, reg.Bo, reg.Finn, reg.Kit], confirm: true }, { s });
  assert.deepEqual(s.emails.map(row => row.to).sort(), ['birch@example.test', 'dad@example.test', 'guest@example.test', 'mom@example.test', 'work@example.test']);
  assert.ok(s.emails.every(row => row.from.includes('waunakee@example.test') && row.replyTo === 'reply-waunakee@example.test'));
  assert.equal(s.emails.find(row => row.to === 'mom@example.test')?.subject, 'Camp for Ava and Ben');
  assert.ok(s.emails.every(row => row.idempotencyKey), 'the mail service can refuse a copy too');
});

test('only the ones staff tick, and only the addresses they leave on', async () => {
  const s = senders();
  const draft = { channel: 'sms', body: 'Doors open at 8.', registrationIds: [reg.Ava, reg.Ben], sendId: randomUUID() };
  const plan = await call(draft);
  const mom = plan.recipients[0].to.find((row: any) => row.address === MOM);
  await call({ ...draft, to: [{ ids: [reg.Ava, reg.Ben], keys: [mom.key] }], confirm: true }, { s });
  assert.deepEqual(s.texts.map(row => row.to), [MOM]);
  // An address that is on file for nobody here is never used.
  const none = await call({ ...draft, body: 'Another one.', to: [{ ids: [reg.Ava], keys: ['+16085550999'] }], confirm: true }, { s });
  assert.deepEqual([none.sent, s.texts.length], [false, 1]);
  await assert.rejects(call({ ...draft, registrationIds: [] }), refused('empty_audience'));
  await assert.rejects(call({ ...draft, to: [mom.key] }), refused('bad_to'), 'a list for everybody at once says nothing about whose tick it is');
  const gone = await call({ ...draft, registrationIds: [reg.Eli, randomUUID()] });
  assert.deepEqual([gone.recipients.length, gone.removed], [1, 1]);
});

test('a stopped number is never texted', async () => {
  await suppress(pool as unknown as Sql, 'sms', ELM, 'sms_stop');
  const s = senders();
  const draft = { channel: 'sms', body: 'Doors open at 8.', registrationIds: [reg.Eli, reg.Bo], sendId: randomUUID() };
  const plan = await call(draft);
  assert.deepEqual(plan.held, [{ id: reg.Eli, name: 'Eli Elm', reason: 'opted_out' }]);
  await call({ ...draft, confirm: true }, { s });
  assert.deepEqual(s.texts.map(row => row.to), [BIRCH]);
});

test('an address that bounced is held and said as that, and somebody who asked for no email at all is said as that', async () => {
  const draft = { channel: 'email', subject: 'Camp', body: 'Doors open at 8.', registrationIds: [reg.Eli, reg.Ava], sendId: randomUUID() };
  await suppress(pool as unknown as Sql, 'email', 'elm@example.test', 'bounced');
  await suppress(pool as unknown as Sql, 'email', 'work@example.test', 'bounced');
  const plan = await call(draft);
  assert.deepEqual(plan.held, [{ id: reg.Eli, name: 'Eli Elm', reason: 'bounced' }]);
  assert.deepEqual(plan.recipients[0].to.filter((row: any) => row.optedOut).map((row: any) => [row.address, row.bounced, row.on]), [['work@example.test', true, false]]);
  await pool.query(`delete from message_suppressions where channel = 'email'`);
  await suppress(pool as unknown as Sql, 'email', 'elm@example.test', 'email_unsubscribe');
  assert.deepEqual((await call(draft)).held, [{ id: reg.Eli, name: 'Eli Elm', reason: 'opted_out' }]);
  await pool.query(`delete from message_suppressions where channel = 'email'`);
});

test('two presses at once, a retry, and the same words from another device send once', async () => {
  const s = senders();
  const draft = { channel: 'sms', body: 'Doors open at 8.', registrationIds: [reg.Ava, reg.Ben, reg.Eli], confirm: true };
  const id = randomUUID();
  await Promise.all([call({ ...draft, sendId: id }, { s }), call({ ...draft, sendId: id }, { s }), call({ ...draft }, { s }), call({ ...draft }, { s, actor: who('admin', []) })]);
  assert.deepEqual(s.texts.map(row => row.to).sort(), [MOM, DAD, ELM].sort());
  assert.equal((await pool.query(`select 1 from event_messages`)).rowCount, 1);
  const again = await call({ ...draft, sendId: id }, { s });
  assert.deepEqual([again.sent, again.results.map((row: any) => row.status)], [false, ['already_sent', 'already_sent']]);
  const plan = await call({ ...draft, confirm: false, registrationIds: all() });
  assert.deepEqual(plan.held.filter((row: any) => row.reason === 'already_got').length, 2);
  assert.deepEqual(plan.recipients.map((row: any) => row.name).sort(), ['Bo Birch', 'Kit (Rae Sample)'], 'only the rest are left');
  assert.equal(s.texts.length, 3);
});

test('one that failed can be tried again, and one nobody can tell about is not sent twice', async () => {
  const draft = { channel: 'sms', body: 'Doors open at 8.', registrationIds: [reg.Eli, reg.Bo], confirm: true };
  const eli = (body: any) => body.results.find((row: any) => row.id === reg.Eli).status;
  const down = await call(draft, { s: senders({ to: ELM, error: new CrmError(502, 'sms_provider_error', 'No.', { providerStatus: 400 }) }) });
  assert.deepEqual(down.results.map((row: any) => row.status).sort(), ['failed', 'sent']);
  const s = senders();
  assert.equal(eli(await call(draft, { s })), 'sent');
  assert.deepEqual(s.texts.map(row => row.to), [ELM], 'only the one that failed');

  // The text service did not answer, so the text may be on its way.
  const other = { ...draft, body: 'Lunch is at 12.' };
  assert.equal(eli(await call(other, { s: senders({ to: ELM, error: new Error('timeout') }) })), 'unclear');
  assert.equal(eli(await call(other, { s })), 'unclear');
  // The same when the Worker stopped in the middle.
  await pool.query(`update event_message_sends set status = 'sending' where names = 'Eli Elm'`);
  assert.equal(eli(await call(other, { s })), 'unclear');
  assert.equal(s.texts.length, 1);
  assert.equal((await call(null)).messages[0].sends.find((row: any) => row.names === 'Eli Elm').status, 'unclear');
});

test('a reply lands where staff look, at the school the family goes to', async () => {
  const s = senders();
  const draft = { channel: 'sms', body: 'Doors open at 8.', registrationIds: [reg.Bo, reg.Eli], sendId: randomUUID() };
  assert.deepEqual((await call(draft)).replyElsewhere, ['LVLUP Verona']);
  await call({ ...draft, confirm: true }, { s });
  const logs = (await pool.query(`select id, location_id, member_id, payload->>'to' as to from outbound_message_log where status = 'sent'`)).rows;
  assert.equal(logs.find(row => row.to === BIRCH).location_id, 'verona');
  assert.equal((await matchSender(pool as never, 'sms', BIRCH, ['waunakee', 'eastmad', 'verona', 'deforest'])).locationId, 'verona');
  const page = await call(null);
  const open = page.messages[0].sends.map((row: any) => [row.names, Boolean(row.conversationId)]);
  assert.deepEqual(open, [['Bo Birch', false], ['Eli Elm', true]], 'the Verona conversation does not open for a Waunakee login');
  const id = page.messages[0].sends[1].conversationId;
  const read = await handleConversations({
    method: 'GET', parts: ['v1', 'messages', 'conversations', id], search: new URLSearchParams(), actor: who(), body: {}, env: LIVE, pool: pool as unknown as Sql, deps: s.deps, now: DAY,
  });
  assert.equal((read.body as any).messages[0].body, 'Doors open at 8.');
  // An email goes back to the inbox of the event.
  await call({ channel: 'email', subject: 'Camp', body: 'See you.', registrationIds: [reg.Bo], confirm: true }, { s });
  assert.equal((await pool.query(`select location_id from outbound_message_log where channel = 'email'`)).rows[0].location_id, 'waunakee');
});

test('each login stays inside its schools', async () => {
  await assert.rejects(call(null, { actor: who('staff', ['verona']) }));
  await assert.rejects(call({ channel: 'sms', body: 'Hi', registrationIds: all() }, { actor: who('staff', ['verona']) }));
  await assert.rejects(call(null, { actor: { ...who(), role: 'parent' as never } }));
  const plan = await call({ channel: 'sms', body: 'Hi there', registrationIds: [reg.Bo, reg.Eli] });
  const shown = (name: string) => plan.recipients.find((row: any) => row.name === name).to[0].address;
  assert.deepEqual([shown('Bo Birch'), shown('Eli Elm')], ['Number ending in 0104', ELM]);
  assert.equal(capabilityForRoute('POST', ['v1', 'events', camp, 'messages']), 'messaging');
  assert.equal(capabilityForRoute('POST', ['v1', 'testing-events', belt, 'messages']), 'messaging');
  assert.equal(capabilityForRoute('GET', ['v1', 'events', camp, 'messages']), null);
});

test('an event for every school writes to each family from its own school', async () => {
  const party = await newEvent('Team Dinner', null, null);
  const own = { ...reg };
  await signUp(party, 'Eli'); await signUp(party, 'Bo');
  const ids = [reg.Eli, reg.Bo];
  Object.assign(reg, own);
  const s = senders();
  const draft = { channel: 'sms', body: 'Dinner is at 6.', registrationIds: ids, sendId: randomUUID() };
  const path = `v1/events/${party}/messages`;
  const plan = await call(draft, { path });
  assert.deepEqual([plan.recipients.map((row: any) => row.name), plan.held.map((row: any) => [row.name, row.reason])], [['Eli Elm'], [['Bo Birch', 'other_school']]]);
  await call({ ...draft, confirm: true }, { path, s, actor: who('admin', []) });
  assert.deepEqual((await pool.query(`select location_id from outbound_message_log order by 1`)).rows.map(row => row.location_id), ['verona', 'waunakee']);
});

test('a Go Ninja event texts from the Go Ninja number', async () => {
  const gn = await newEvent('Ninja Night', 'goninjaW', 'goninja');
  const own = { ...reg };
  await signUp(gn, 'Eli');
  const id = reg.Eli;
  Object.assign(reg, own);
  const s = senders();
  await call({ channel: 'sms', body: 'Bring socks.', registrationIds: [id], confirm: true }, { path: `v1/events/${gn}/messages`, s, actor: who('staff', ['goninjaW']) });
  assert.deepEqual(s.texts.map(row => [row.to, row.messagingServiceSid]), [[ELM, 'MGninja']]);
  assert.equal((await pool.query(`select location_id from outbound_message_log`)).rows[0].location_id, 'goninjaW');
});

/** Its own event, so the sign-ups of the camp stay as they are. */
async function ownEvent(name: string, rows: [string, string?][], school = 'waunakee', brand = 'lvlup') {
  const before = { ...reg };
  const id = await newEvent(name, school, brand);
  for (const [first, status] of rows) await signUp(id, first, status);
  const ids = Object.fromEntries(rows.map(([first]) => [first, reg[first]]));
  Object.assign(reg, before);
  return { id, ids, path: `v1/events/${id}/messages` };
}

test('a phone that is off for one family and on for another hears only about its own child', async () => {
  // Jo Zelk is Zoe's parent, and Abe's aunt with messages turned off.
  const aspen = await family('Aspen', { phone: ABE, email: 'aspen@example.test' }, [['Abe', 'waunakee']]);
  await pool.query(
    `insert into member_contacts (family_id, kind, first_name, last_name, relationship, phone, email, gets_texts, gets_emails)
     values ($1, 'other', 'Jo', 'Zelk', 'Aunt', $2, 'zelk@example.test', false, false)`, [aspen, JO]);
  await family('Zelk', { phone: JO, email: 'zelk@example.test' }, [['Zoe', 'waunakee']]);
  const { ids, path } = await ownEvent('Aunt Clinic', [['Abe'], ['Zoe']]);
  const pressSend = async (words: Record<string, unknown>, tick: string[] = []) => {
    const s = senders();
    const draft = { ...words, registrationIds: Object.values(ids), sendId: randomUUID() };
    const plan = await call(draft, { path });
    // What the page sends back: each family with its own ticks.
    const to = plan.recipients.map((row: any) => ({ ids: row.ids, keys: row.to.filter((d: any) => d.on || tick.includes(row.name)).map((d: any) => d.key) }));
    return { s, plan, done: await call({ ...draft, to, confirm: true }, { path, s }) };
  };
  const text = await pressSend({ channel: 'sms', body: '{first} is on the list.' });
  assert.deepEqual(text.plan.recipients.map((row: any) => [row.name, row.to.map((d: any) => [d.address, d.on])]), [['Abe Aspen', [[ABE, true], [JO, false]]], ['Zoe Zelk', [[JO, true]]]]);
  assert.deepEqual(text.s.texts.map(row => [row.to, row.body]), [[ABE, 'Abe is on the list.'], [JO, 'Zoe is on the list.']]);
  assert.deepEqual(text.done.results.map((row: any) => row.status), ['sent', 'sent']);
  const mail = await pressSend({ channel: 'email', subject: 'Clinic', body: '{first} still owes money for this clinic.' });
  assert.deepEqual(mail.s.emails.map(row => [row.to, String(row.text).split(' ')[0]]), [['aspen@example.test', 'Abe'], ['zelk@example.test', 'Zoe']]);
  const [, first] = (await call(null, { path })).messages;
  assert.deepEqual([first.families, first.sends.map((row: any) => [row.names, row.contact])], [2, [['Abe Aspen', 'Pat Aspen'], ['Zoe Zelk', 'Pat Zelk']]]);

  // Staff tick Jo for Abe too: one message, and it says both names.
  const both = await pressSend({ channel: 'sms', body: '{first} can come at 9.' }, ['Abe Aspen']);
  assert.deepEqual(both.s.texts.map(row => [row.to, row.body]), [[ABE, 'Abe can come at 9.'], [JO, 'Abe and Zoe can come at 9.']]);
  assert.deepEqual(both.done.results.map((row: any) => row.status), ['sent', 'sent']);
  assert.equal((await call(null, { path })).messages[0].families, 2);
  // Sent one family at a time, the second one is still told about its own child.
  const s = senders();
  const draft = { channel: 'sms', body: '{first} can leave at 11.', sendId: randomUUID(), confirm: true };
  const jo = both.plan.recipients[1].to[0].key;
  await call({ ...draft, registrationIds: [ids.Abe], to: [{ ids: [ids.Abe], keys: [jo] }] }, { path, s });
  const zoe = await call({ ...draft, registrationIds: [ids.Zoe], to: [{ ids: [ids.Zoe], keys: [jo] }] }, { path, s });
  assert.equal(zoe.results[0].status, 'sent');
  assert.deepEqual(s.texts.map(row => row.body), ['Abe can leave at 11.', 'Zoe can leave at 11.']);
});

test('off for one child and on for the other of the same family: only the one it is on for', async () => {
  const oak = await family('Oak', { phone: '+16085550121', email: 'oak@example.test' }, [['Ona', 'waunakee'], ['Ori', 'waunakee']]);
  for (const [first, on] of [['Ona', false], ['Ori', true]] as const) {
    await pool.query(
      `insert into member_contacts (family_id, member_id, kind, first_name, last_name, relationship, phone, gets_texts, gets_emails)
       values ($1, $2, 'other', 'Lou', 'Oak', 'Grandparent', '+16085550122', $3, false)`, [oak, kid[first], on]);
  }
  const { ids, path } = await ownEvent('Oak Clinic', [['Ona'], ['Ori']]);
  const s = senders();
  await call({ channel: 'sms', body: '{first} is on the list.', registrationIds: Object.values(ids), confirm: true }, { path, s });
  assert.deepEqual(s.texts.map(row => row.body), ['Ona and Ori is on the list.', 'Ori is on the list.']);
});

test('somebody who paid, signed, or got a spot since the review does not get that message', async () => {
  const { id, ids, path } = await ownEvent('Late Camp', [['Ava'], ['Eli', 'waitlisted'], ['Bo']]);
  const s = senders();
  const press = async (audience: string, first: string, change: string) => {
    const draft = { channel: 'sms', body: `About ${audience}.`, registrationIds: [ids[first], ids.Bo], audience, sendId: randomUUID() };
    const plan = await call(draft, { path });
    await pool.query(change, [ids[first]]);
    const done = await call({ ...draft, confirm: true }, { path, s });
    return [plan.recipients.some((row: any) => row.ids.includes(ids[first])), done.results.some((row: any) => row.ids.includes(ids[first])), plan.moved, done.moved];
  };
  assert.deepEqual(await press('unpaid', 'Ava', `update event_registrations set payment_status = 'paid', amount_paid_cents = 6000 where id = $1`), [true, false, 0, 1]);
  assert.deepEqual(await press('waitlist', 'Eli', `update event_registrations set status = 'registered' where id = $1`), [true, false, 1, 2]);
  assert.deepEqual(await press('going', 'Eli', `update event_registrations set status = 'waitlisted' where id = $1`), [true, false, 0, 1]);
  assert.deepEqual(s.texts.map(row => [row.to, row.body]), [[BIRCH, 'About unpaid.'], [BIRCH, 'About going.']]);

  const kit = (await pool.query(`insert into event_registrations (event_id, lead_id, status) select $1, lead_id, 'registered' from event_registrations where id = $2 returning id, lead_id`, [id, reg.Kit])).rows[0];
  await pool.query(`delete from lead_waivers where lead_id = $1`, [kit.lead_id]);
  const waiver = { channel: 'sms', body: 'Please sign.', registrationIds: [kit.id], audience: 'no_waiver', sendId: randomUUID() };
  assert.equal((await call(waiver, { path })).recipients.length, 1);
  await pool.query(`insert into lead_waivers (lead_id, waiver_version, signer_name, signature_data) values ($1, '1', 'Rae Sample', 'signed')`, [kit.lead_id]);
  assert.deepEqual([(await call({ ...waiver, confirm: true }, { path, s })).moved, s.texts.length], [1, 2]);
  // Names picked by hand are left alone.
  const byHand = await call({ channel: 'sms', body: 'See you.', registrationIds: [ids.Ava, ids.Eli], audience: 'picked', confirm: true }, { path, s });
  assert.deepEqual([byHand.moved, byHand.results.length], [0, 2]);
});

test('a child who signs up later: the same words reach the parent about that child, once', async () => {
  const { id, ids, path } = await ownEvent('Second Child', [['Ava']]);
  const s = senders();
  const words = { channel: 'email', subject: 'Camp', body: '{first} has a spot. Please arrive at 8.', confirm: true };
  await call({ ...words, registrationIds: [ids.Ava] }, { path, s });
  assert.deepEqual(s.emails.splice(0).map(row => row.to).sort(), ['mom@example.test', 'work@example.test']);
  const own = { ...reg };
  await signUp(id, 'Ben');
  const ben = reg.Ben;
  Object.assign(reg, own);
  const plan = await call({ ...words, confirm: false, registrationIds: [ids.Ava, ben] }, { path });
  assert.deepEqual(plan.recipients[0].to.map((row: any) => [row.address, row.on, row.got, row.people, row.before]), [
    ['mom@example.test', true, null, 'Ben Alder', 'Ava Alder'], ['work@example.test', true, null, 'Ben Alder', 'Ava Alder'], ['dad@example.test', true, null, 'Ben Alder', null]]);
  // Two devices press at once, one for Ben alone and one for both.
  await Promise.all([[ben], [ids.Ava, ben]].map(registrationIds => call({ ...words, registrationIds }, { path, s })));
  assert.deepEqual(s.emails.map(row => [row.to, String(row.text).split('.')[0]]).sort(), [['dad@example.test', 'Ben has a spot'], ['mom@example.test', 'Ben has a spot'], ['work@example.test', 'Ben has a spot']]);
  const again = await call({ ...words, registrationIds: [ids.Ava, ben] }, { path, s });
  assert.deepEqual([again.results.map((row: any) => row.status), s.emails.length], [['already_sent'], 3]);
  const [message] = (await call(null, { path })).messages;
  assert.deepEqual([message.families, message.sends.length], [1, 5]);
  assert.ok(message.sends.every((row: any) => row.conversationId));
});

test('one that failed is tried again as the same message, and is listed once', async () => {
  const { ids, path } = await ownEvent('Second Try', [['Eli']]);
  const draft = { channel: 'sms', body: '{first} has a spot.', registrationIds: [ids.Eli], confirm: true };
  const keys: string[] = [];
  const no = senders({ to: ELM, error: new CrmError(502, 'sms_provider_error', 'No.', { providerStatus: 400 }) });
  await call(draft, { path, s: no });
  const s = senders();
  await call(draft, { path, s });
  for (const row of (await pool.query(`select idempotency_key as key from outbound_message_log`)).rows) keys.push(row.key);
  assert.deepEqual([keys.length, new Set(keys).size, s.texts.length], [2, 1, 1], 'the second try is the same message to the text service');
  assert.deepEqual((await call(null, { path })).messages[0].sends.map((row: any) => row.status), ['sent']);
});

test('the answer to a text from the other brand goes to the school of the event', async () => {
  const chats = async (actor: Actor) => ((await handleConversations({
    method: 'GET', parts: ['v1', 'messages', 'conversations'], search: new URLSearchParams(), actor, body: {}, env: LIVE, pool: pool as unknown as Sql, deps: senders().deps, now: DAY,
  })).body as any).conversations.map((row: any) => row.preview);
  const answer = (from: string, brand: 'lvlup' | 'goninja', body: string) => recordInbound(pool as never, { channel: 'sms', from, body, providerMessageId: 'SM' + randomUUID(), schools: schoolsOfBrand(brand) });
  await pool.query(`delete from inbound_messages`);
  // A LVLUP family on a Go Ninja event.
  const night = await ownEvent('Ninja Late', [['Eli']], 'goninjaW', 'goninja');
  const ninja = who('staff', ['goninjaW']);
  const draft = { channel: 'sms', body: 'Can Eli stay until 9?', registrationIds: [night.ids.Eli], sendId: randomUUID() };
  assert.deepEqual((await call(draft, { path: night.path, actor: ninja })).replyElsewhere, []);
  await call({ ...draft, confirm: true }, { path: night.path, actor: ninja });
  await answer(ELM, 'goninja', 'Yes, until 9.');
  assert.deepEqual([await chats(ninja), await chats(who('staff', ['waunakee'])), await chats(who('staff', ['goninjaV']))], [['Yes, until 9.'], [], []]);
  const open = (await call(null, { path: night.path, actor: ninja })).messages[0].sends[0].conversationId;
  const read = await handleConversations({
    method: 'GET', parts: ['v1', 'messages', 'conversations', open], search: new URLSearchParams(), actor: ninja, body: {}, env: LIVE, pool: pool as unknown as Sql, deps: senders().deps, now: DAY,
  });
  assert.deepEqual((read.body as any).messages.map((row: any) => row.body), ['Can Eli stay until 9?', 'Yes, until 9.']);
  // The same parent, to the LVLUP number: their own school, as always.
  await answer(ELM, 'lvlup', 'Is class on today?');
  assert.deepEqual(await chats(who('staff', ['waunakee'])), ['Is class on today?']);

  // A Go Ninja family on a LVLUP event.
  await family('Gum', { phone: '+16085550131', email: 'gum@example.test' }, [['Gia', 'goninjaV']]);
  const clinic = await ownEvent('Verona Clinic', [['Gia']], 'verona');
  await call({ channel: 'sms', body: 'Bring a mouthguard.', registrationIds: [clinic.ids.Gia], confirm: true }, { path: clinic.path, actor: who('staff', ['verona']) });
  await answer('+16085550131', 'lvlup', 'Will do.');
  assert.deepEqual(await chats(who('staff', ['verona'])), ['Will do.']);

  // One child at each brand, and the text was about the LVLUP one.
  await family('Yew', { phone: '+16085550132', email: 'yew@example.test' }, [['Yan', 'waunakee'], ['Yul', 'goninjaV']]);
  const party = await ownEvent('Ninja Mix', [['Yan']], 'goninjaW', 'goninja');
  await call({ channel: 'sms', body: 'Can Yan stay?', registrationIds: [party.ids.Yan], confirm: true }, { path: party.path, actor: ninja });
  await answer('+16085550132', 'goninja', 'Sure.');
  assert.equal((await matchSender(pool as never, 'sms', '+16085550132', schoolsOfBrand('goninja'))).memberId, kid.Yan);
  assert.ok((await chats(ninja)).includes('Sure.'));
  // Weeks later the parent writes about the child who trains there.
  await pool.query(`update outbound_message_log set created_at = now() - interval '20 days' where payload->>'to' = '+16085550132'`);
  assert.equal((await matchSender(pool as never, 'sms', '+16085550132', schoolsOfBrand('goninja'))).locationId, 'goninjaV');
});

test('a belt test has the same, from its own roster', async () => {
  const path = `v1/testing-events/${belt}/messages`;
  const page = await call(null, { path });
  assert.deepEqual([page.event.when, page.people.map((row: any) => [row.name, row.unpaid]).sort()], ['Wednesday, December 30', [['Ava Alder', false], ['Ben Alder', true]]]);
  const s = senders();
  await call({ channel: 'sms', body: '{first}: test at 10.', registrationIds: page.people.map((row: any) => row.id), audience: 'going', confirm: true }, { path, s });
  assert.deepEqual(s.texts.map(row => row.body).sort(), ['Ava and Ben: test at 10.', 'Ben: test at 10.']);
  const [message] = (await call(null, { path })).messages;
  assert.deepEqual([message.audience, message.families, message.by], ['going', 1, 'staff@example.test']);
  assert.equal((await call(null)).messages.length, 0, 'the camp has its own list');
});

test('a belt test: who did not come, and who never signed up, are not Going and not Not paid', async () => {
  await family('Cedar', { phone: '+16085550141', email: 'cedar@example.test' }, [['Cam', 'waunakee'], ['Dee', 'waunakee'], ['Fay', 'waunakee']]);
  const test = (await pool.query(`insert into testing_events (name, held_on, location_id, price_cents) values ('Spring Belt Test', '2026-12-30', 'waunakee', 5000) returning id`)).rows[0].id;
  for (const [first, status] of [['Ava', 'registered'], ['Ben', 'eligible'], ['Cam', 'no_show'], ['Dee', 'withdrawn'], ['Fay', 'passed']]) {
    await pool.query(`insert into testing_registrations (testing_event_id, member_id, status, paid) values ($1, $2, $3, false)`, [test, kid[first], status]);
  }
  const path = `v1/testing-events/${test}/messages`;
  const { people } = await call(null, { path });
  assert.deepEqual(people.map((row: any) => [row.name, row.status, row.unpaid]), [['Ava Alder', 'registered', true], ['Fay Cedar', 'registered', true], ['Cam Cedar', 'no_show', false]]);
  for (const audience of ['going', 'unpaid']) {
    const plan = await call({ channel: 'email', subject: 'Test', body: `Hi {first}. ${audience}`, registrationIds: people.map((row: any) => row.id), audience }, { path });
    assert.deepEqual([plan.recipients.map((row: any) => row.name), plan.moved], [['Ava Alder', 'Fay Cedar'], 1], audience);
  }
  // Staff can still write to them by name.
  const picked = await call({ channel: 'email', subject: 'Test', body: 'We missed {first}.', registrationIds: [people[2].id] }, { path });
  assert.deepEqual(picked.recipients.map((row: any) => row.name), ['Cam Cedar']);
});

test('a guest who did not agree to texts gets none, also when the phone is ticked, and staff read why', async () => {
  const { id, path } = await ownEvent('Guest Clinic', [['Eli']]);
  const guest = async (child: string, phone: string, agreed: boolean) => {
    const lead = (await pool.query(`insert into leads (location_id, guardian_name, child_name, email, phone, source, status, text_consent_at) values ('waunakee', 'Lee Sample', $1, $2, $3, 'event_page', 'new', case when $4 then now() end) returning id`,
      [child, child.toLowerCase() + '@example.test', phone, agreed])).rows[0].id;
    return (await pool.query(`insert into event_registrations (event_id, lead_id, status) values ($1, $2, 'registered') returning id`, [id, lead])).rows[0].id as string;
  };
  const nia = await guest('Nia', '6085550151', false), oz = await guest('Oz', '6085550152', true);
  const s = senders();
  const draft = { channel: 'sms', body: 'Doors at 8.', registrationIds: [nia, oz], sendId: randomUUID() };
  assert.deepEqual((await call(draft, { path })).held, [{ id: nia, name: 'Nia (Lee Sample)', reason: 'no_consent' }]);
  const { recipientKey } = await import('../src/outbound.ts');
  const done = await call({ ...draft, to: [{ ids: [nia], keys: [recipientKey('+16085550151')] }, { ids: [oz], keys: [recipientKey('+16085550152')] }], confirm: true }, { path, s });
  assert.deepEqual(s.texts.map(row => row.to), ['+16085550152']);
  assert.deepEqual(done.results.map((row: any) => [row.id, row.status]).sort(), [[nia, 'held'], [oz, 'sent']].sort());
  // The same phone on file for a student is the student's, and it speaks for the student only.
  const eli = await guest('Uma', ELM, false);
  const both = await call({ ...draft, body: 'Hi {first}.', registrationIds: [eli, ...(await call(null, { path })).people.filter((row: any) => row.name === 'Eli Elm').map((row: any) => row.id)], confirm: true }, { path, s });
  assert.deepEqual([s.texts.at(-1)!.to, s.texts.at(-1)!.body, both.results.length], [ELM, 'Hi Eli.', 2]);
  // An email needs no such yes.
  assert.equal((await call({ channel: 'email', subject: 'Clinic', body: 'Doors at 8.', registrationIds: [nia] }, { path })).recipients.length, 1);
  await suppress(pool as unknown as Sql, 'sms', '+16085550151', 'sms_stop');
  assert.equal((await call({ ...draft, body: 'Bring water.', registrationIds: [nia] }, { path })).held[0].reason, 'opted_out');
});

test('somebody who cancels and signs up again does not get the same message twice, student or guest', async () => {
  const { id, ids, path } = await ownEvent('Back Again', [['Bo']]);
  const guest = async (child: string) => {
    const lead = (await pool.query(`insert into leads (location_id, guardian_name, child_name, email, source, status) values ('waunakee', 'Lee Sample', $1, 'lee@example.test', 'event_page', 'new') returning id`, [child])).rows[0].id;
    return (await pool.query(`insert into event_registrations (event_id, lead_id, status) values ($1, $2, 'registered') returning id`, [id, lead])).rows[0].id as string;
  };
  const s = senders();
  const words = { channel: 'email', subject: 'Camp', body: 'Hi {first}', confirm: true };
  await call({ ...words, registrationIds: [ids.Bo, await guest('Nia')] }, { path, s });
  assert.equal(s.emails.splice(0).length, 2);
  await pool.query(`update event_registrations set status = 'cancelled' where event_id = $1`, [id]);
  const own = { ...reg };
  await signUp(id, 'Bo');
  const bo = reg.Bo;
  Object.assign(reg, own);
  const again = await call({ ...words, registrationIds: [bo, await guest('nia')] }, { path, s });
  assert.deepEqual([again.results.map((row: any) => row.status), s.emails.length], [['already_sent', 'already_sent'], 0]);
  // The guest's brother is somebody else.
  const more = await call({ ...words, registrationIds: [await guest('Oz')] }, { path, s });
  assert.deepEqual([more.results[0].status, s.emails.map(row => row.text)], ['sent', ['Hi Oz']]);
});

test('quiet hours, delivery off, and bad words are refused before anything is stored', async () => {
  const s = senders();
  const draft = { channel: 'sms', body: 'Doors open at 8.', registrationIds: all(), confirm: true };
  await assert.rejects(call(draft, { s, now: NIGHT }), refused('quiet_hours'));
  await assert.rejects(call(draft, { s, env: { ...LIVE, SMS_DELIVERY_ENABLED: '0' } }), refused('delivery_off'));
  await assert.rejects(call({ ...draft, body: 'Call 608-555-0100' }, { s }), refused('phone_not_accepted'));
  await assert.rejects(call({ ...draft, channel: 'email', body: 'Hi' }, { s }), refused('bad_subject'));
  assert.equal((await call({ ...draft, confirm: false }, { now: NIGHT })).quietHours, true);
  assert.equal(s.texts.length + (await pool.query(`select 1 from event_messages`)).rowCount!, 0);
});

test('the number of texts a message takes', () => {
  assert.deepEqual([smsParts('a'.repeat(160)), smsParts('a'.repeat(161)), smsParts('a'.repeat(306)), smsParts('a'.repeat(307))], [1, 2, 2, 3]);
  assert.deepEqual([smsParts('’' + 'a'.repeat(69)), smsParts('’' + 'a'.repeat(70)), smsParts('{'.repeat(81))], [1, 2, 2]);
});

test('migration 259 runs twice, comes off, and goes on again', async () => {
  const read = (name: string) => readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8');
  const up = read('259_event_roster_messages.sql'), down = read('undo/259_event_roster_messages.sql');
  const keys = async () => (await pool.query(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'crm_feature_flags_key_check'`)).rows[0].def as string;
  await pool.query(up);
  assert.equal((await pool.query(`select enabled from crm_feature_flags where key = 'event_roster_messages'`)).rows[0].enabled, true, 'a switch that is on stays on');
  await assert.rejects(pool.query(down), /Turn it off first/);
  await pool.query(`update crm_feature_flags set enabled = false where key = 'event_roster_messages'`);
  await pool.query(down);
  await pool.query(down); // again, with nothing left to take
  assert.doesNotMatch(await keys(), /event_roster_messages/);
  assert.match(await keys(), /first_class_followups/);
  assert.equal((await pool.query(`select to_regclass('event_messages') as t`)).rows[0].t, null);
  await pool.query(up);
  assert.equal((await pool.query(`select enabled from crm_feature_flags where key = 'event_roster_messages'`)).rows[0].enabled, false);
});

const picture = async (method: string, path: string, actor: Actor) => {
  const url = new URL('https://x.test/v1/messages/pictures' + path);
  return handleEmailPictures({ method, parts: url.pathname.split('/').filter(Boolean), search: url.searchParams, actor, pool: pool as unknown as Sql,
    ...(method === 'PUT' ? { rawBody: new Uint8Array(samplePng({ width: 40, height: 30 })), contentType: 'image/png' } : {}) }) as Promise<{ body: any; bytes?: Uint8Array }>;
};

test('an email to the roster has its pictures in it, and what was sent shows them', async () => {
  await pool.query(`update crm_feature_flags set enabled = true where key = 'email_pictures'`);
  const id = String((await picture('PUT', '', who())).body.id);
  const body = `Hi {first},\n[picture:${id}:360:{first} on the mat]\nSee you there.`;
  const draft = { channel: 'email', subject: 'Camp', body, registrationIds: [reg.Eli, reg.Bo], sendId: randomUUID() };
  const s = senders();
  const plan = await call(draft, { s });
  assert.equal(plan.samples[0].text, `Hi Bo,\n[picture:${id}:360:Bo on the mat]\nSee you there.`, 'the review shows the picture');
  const done = await call({ ...draft, confirm: true }, { s });
  assert.deepEqual([done.results.map((row: any) => row.status), s.emails.length], [['sent', 'sent'], 2]);
  for (const [to, name] of [['elm@example.test', 'Eli'], ['birch@example.test', 'Bo']]) {
    const mail = s.emails.find(row => row.to === to)!;
    assert.match(String(mail.html), new RegExp(`Hi ${name},[^]*<img src="cid:[^"]+"[^>]*alt="${name} on the mat"[^]*See you there\\.`));
    assert.deepEqual([mail.attachments?.length, /\[picture:|\{first\}/.test(`${mail.html}${mail.text}`)], [1, false]);
  }
  const [message] = (await call(null)).messages;
  assert.equal(message.text.includes('[picture:'), false);
  assert.equal(message.pictured, body);
  // Somebody else at this school sees the picture too, as part of the email they may open. Another school does not.
  assert.ok((await picture('GET', `/${id}?in=${message.picturesIn}`, who('staff', ['waunakee', 'eastmad']))).bytes?.length);
  await assert.rejects(picture('GET', `/${id}?in=${message.picturesIn}`, { ...who('staff', ['verona']), email: 'verona@example.test' }), refused('not_found'));
  assert.equal((await call({ ...draft, confirm: true }, { s })).sent, false, 'a second press sends nothing');
  assert.equal(s.emails.length, 2);
});

test('a picture that cannot go out stops the message before the first family', async () => {
  const id = String((await picture('PUT', '', who())).body.id);
  const words = (one = id) => `Hi\n[picture:${one}:360:Mats]`;
  const s = senders();
  const go = (more: object, actor = who()) => call({ channel: 'email', subject: 'Camp', body: words(), registrationIds: all(), confirm: true, ...more }, { s, actor });
  await assert.rejects(go({ channel: 'sms' }), refused('pictures_email_only'));
  await assert.rejects(go({ body: words(randomUUID()) }), refused('picture_missing'));
  await assert.rejects(go({}, { ...who(), email: 'mate@example.test' }), refused('picture_missing'), 'a picture somebody else added');
  await assert.rejects(go({ confirm: false, channel: 'sms' }), refused('pictures_email_only'), 'the review says so already');
  await pool.query(`update crm_feature_flags set enabled = false where key = 'email_pictures'`);
  await assert.rejects(go({}), refused('email_pictures_off'));
  assert.deepEqual([s.emails.length, s.texts.length, (await pool.query(`select 1 from event_messages`)).rowCount], [0, 0, 0]);
});

test('an email our mail service held says so under what was sent', async () => {
  await call({ channel: 'email', subject: 'Camp', body: 'See you.', registrationIds: [reg.Eli], confirm: true });
  await pool.query(`update outbound_message_log set reason = 'held_by_mail_service'`);
  assert.equal((await call(null)).messages[0].sends[0].status, 'held');
});
