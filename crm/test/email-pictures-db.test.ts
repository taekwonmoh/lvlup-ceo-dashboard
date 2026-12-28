/**
 * Pictures in the emails staff write, and who said no to newsletters.
 * Real Postgres, a fake mail service, invented families. Nothing leaves this machine.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import type { Actor } from '../src/auth.ts';
import { handleComms } from '../src/comms-routes.ts';
import { handleConversations } from '../src/conversations.ts';
import { handleEmailInbound } from '../src/email-inbound.ts';
import { handleEmailPictures } from '../src/email-picture-routes.ts';
import { handleNewsletter as handleHtmlNewsletter } from '../src/html-newsletter.ts';
import { emailWithPictures, picturesFor, withoutMarks } from '../src/email-pictures.ts';
import type { EmailMessage } from '../src/email-send.ts';

import { CrmError } from '../src/errors.ts';
import { isSuppressed } from '../src/message-suppressions.ts';
import { migrate, migrationsDir } from '../src/migrate.ts';
import { marketingBlocked } from '../src/newsletter-audience.ts';
import { newslettersStopped, resumeNewsletters } from '../src/newsletter-optouts.ts';
import { handleNewsletters } from '../src/newsletter-studio.ts';
import { sampleHeic, sampleJpeg, samplePng } from '../src/photo-bytes.ts';
import type { Sql, SqlPool } from '../src/query.ts';
import { handleStaffMessages } from '../src/staff-messages.ts';
import { handleUnsubscribe, newsletterUnsubscribeUrl } from '../src/unsubscribe.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const DAY = new Date('2026-12-28T18:00:00Z');
const ENV = {
  EMAIL_DELIVERY_ENABLED: '1', SMS_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live', RESEND_FROM: 'LVLUP <hello@example.test>', RESEND_API_KEY: 'test-key',
  TWILIO_MESSAGING_SERVICE_LVLUP: 'MGlvlup', CRM_TOKEN_SECRET: 'test-only-secret',
  RESEND_WEBHOOK_SECRET: 'whsec_' + Buffer.from('test-secret').toString('base64'), INBOUND_EMAIL_DOMAIN: 'reply.example.test',
} as Record<string, string>;
let pool: pg.Pool;
let ana = '', bo = '', thread = '';

const who = (email = 'desk@example.test', locationIds = ['waunakee'], role: Actor['role'] = 'staff'): Actor => ({
  role, email, locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 });
const DESK = who(), VERONA = who('verona@example.test', ['verona']), MATE = who('mate@example.test');
const code = (want: string) => (err: unknown) => err instanceof CrmError && err.code === want;

type Got = { body: any; bytes?: Uint8Array };
const pics = (method: string, path: string, actor: Actor | null, raw?: Buffer, type = 'image/png') => {
  const url = new URL('https://x.test/v1/messages/pictures' + path);
  return handleEmailPictures({ method, parts: url.pathname.split('/').filter(Boolean), search: url.searchParams, actor, rawBody: raw && new Uint8Array(raw), contentType: type, pool: pool as unknown as Sql }) as Promise<Got>;
};
const add = async (actor = DESK, raw = samplePng({ width: 40, height: 30 }), type = 'image/png') => String((await pics('PUT', '', actor, raw, type)).body.id);
const mark = (id: string, alt = 'The new mats', width = 360) => `[picture:${id}:${width}:${alt}]`;

function mail(fail = 0) {
  const out: EmailMessage[] = [];
  let left = fail;
  return { out, deps: { emailSender: async (msg: EmailMessage) => { out.push(msg); if (left-- > 0) throw new CrmError(502, 'email_provider_unreachable', 'no answer'); return { providerMessageId: 're_' + randomUUID() }; }, smsSender: async () => ({ providerMessageId: 'SM1' }) } };
}
async function send(body: Record<string, unknown>, m = mail(), actor = DESK, parts = ['v1', 'messages', 'send']) {
  const res = await handleStaffMessages({ method: 'POST', parts, actor, body: { channel: 'email', subject: 'News', memberIds: [ana], sendId: randomUUID(), ...body }, env: ENV, pool: pool as unknown as Sql, deps: m.deps, now: DAY });
  return res.body as any;
}
const talk = async (id: string, actor: Actor) => (await handleConversations({ method: 'GET', parts: ['v1', 'messages', 'conversations', id], search: new URLSearchParams(), actor, body: {}, env: ENV, pool: pool as unknown as Sql })).body as any;
const comms = async (path: string, actor: Actor) => {
  const url = new URL('https://x.test/v1/messages/' + path);
  return (await handleComms({ method: 'GET', parts: url.pathname.split('/').filter(Boolean), search: url.searchParams, actor, body: {}, pool, env: {} as NodeJS.ProcessEnv }))!.body as any;
};
const lastLog = async () => String((await pool.query(`select 'out_' || id as id from outbound_message_log order by created_at desc, id limit 1`)).rows[0].id);
const turn = (on: boolean, key = 'email_pictures') => pool.query(`update crm_feature_flags set enabled = $1 where key = $2`, [on, key]);

async function hook(type: string, data: Record<string, unknown>, email: Record<string, unknown> = {}) {
  const rawBody = JSON.stringify({ type, data });
  const id = 'msg_' + randomUUID(), timestamp = String(Math.floor(DAY.getTime() / 1000));
  const signature = 'v1,' + createHmac('sha256', Buffer.from('test-secret')).update(`${id}.${timestamp}.${rawBody}`).digest('base64');
  return handleEmailInbound({ rawBody, headers: { id, timestamp, signature }, env: ENV, pool: pool as unknown as Sql, now: DAY.getTime(), fetch: (async () => Response.json(email)) as unknown as typeof fetch });
}

before(async () => {
  bootstrapDatabase('crm_email_pictures');
  pool = new pg.Pool({ connectionString: 'postgres://crm:crm@127.0.0.1:5432/crm_email_pictures' });
  await migrate(pool);
  const family = async (last: string, email: string, first: string, school: string) => {
    const id = (await pool.query(`insert into families (display_name) values ($1) returning id`, [last])).rows[0].id;
    const g = (await pool.query(`insert into guardians (email, first_name, last_name, phone) values ($1, 'Pat', $2, '+16085550101') returning id`, [email, last])).rows[0].id;
    await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [id, g]);
    return [id, (await pool.query(`insert into members (family_id, location_id, first_name, last_name) values ($1, $2, $3, $4) returning id`, [id, school, first, last])).rows[0].id];
  };
  const [alder, a] = await family('Alder', 'pat@example.test', 'Ana', 'waunakee');
  ana = a;
  bo = (await family('Birch', 'bo@example.test', 'Bo', 'waunakee'))[1];
  thread = (await pool.query(`insert into message_threads (family_id, location_id, subject) values ($1, 'waunakee', 'Gear') returning id`, [alder])).rows[0].id;
});
after(async () => { if (pool) await pool.end(); });

test('off by default: nothing can be added or sent, and an email with no picture is the email it always was', async () => {
  await assert.rejects(pics('PUT', '', DESK, samplePng({ width: 4, height: 4 })), code('email_pictures_off'));
  await assert.rejects(send({ body: 'See ' + mark(randomUUID()), confirm: true }), code('email_pictures_off'));
  const seen: EmailMessage[][] = [];
  for (const on of [false, true]) {
    await turn(on);
    const m = mail();
    await send({ body: 'Hi {first},\n\nNo class tonight. [picture] of <b>snow</b>', confirm: true }, m);
    seen.push(m.out);
  }
  assert.deepEqual(seen[0], seen[1]);
  assert.deepEqual(Object.keys(seen[0][0]).sort(), ['from', 'replyTo', 'subject', 'text', 'to']);
  assert.equal(seen[0][0].text, 'Hi Ana,\n\nNo class tonight. [picture] of <b>snow</b>');
});

test('a picture goes out inside the words, the plain text is whole, and the review shows it first', async () => {
  const one = await add(), two = await add(DESK, sampleJpeg({ width: 50, height: 50, withExif: true } as never), 'image/jpeg');
  const body = `Hi {first} & family,\n\n${mark(one, 'Mats "blue" & new')}\nMore at https://lvlupma.com/news?a=1&b=2.\n${mark(two, '', 900)}\nSee you {last}`;
  const review = await send({ body });
  assert.match(review.sample.text, /^Hi Ana & family/);
  assert.equal(review.sample.text.includes(mark(one, 'Mats "blue" & new')), true, 'the page draws the picture from its mark');
  const m = mail();
  assert.equal((await send({ body, confirm: true }, m)).sentCount, 1);
  const [msg] = m.out;
  assert.equal(msg.text, 'Hi Ana & family,\n\n[Picture: Mats "blue" & new]\nMore at https://lvlupma.com/news?a=1&b=2.\n[Picture]\nSee you Alder');
  const cids = msg.attachments!.map(file => file.contentId);
  assert.equal(cids.length, 2);
  for (const cid of cids) assert.equal(msg.html!.includes(`src="cid:${cid}"`), true);
  assert.match(msg.html!, /alt="Mats &quot;blue&quot; &amp; new"|alt="Mats blue &amp; new"/);
  assert.match(msg.html!, /width="600"/, 'never wider than the email');
  assert.match(msg.html!, /<a href="https:\/\/lvlupma\.com\/news\?a=1&amp;b=2" style="color:#0058f8">/);
  assert.match(msg.html!, /Hi Ana &amp; family,<br><br><img/);
  assert.doesNotMatch(msg.html!, /\/v1\/|\[picture/);
  const jpeg = Buffer.from(msg.attachments![1].content, 'base64');
  assert.equal(jpeg.includes('Exif'), false, 'where and when it was taken is gone');
});

test('only pictures this writer added, only by email, not too many, and not too large', async () => {
  const mine = await add();
  await assert.rejects(send({ body: mark(mine) }, mail(), MATE), code('picture_missing'));
  await assert.rejects(send({ body: mark(randomUUID()) }), code('picture_missing'));
  await assert.rejects(send({ body: 'See ' + mark(mine), channel: 'sms' }), code('pictures_email_only'));
  await assert.rejects(send({ body: `See [picture:${mine}:wide]` }), code('bad_picture'));
  await assert.rejects(send({ body: mark(mine).repeat(7) }), code('too_many_pictures'));
  await pool.query(`update newsletter_studio_images set byte_size = 2000000 where id = any($1::uuid[])`, [[mine]]);
  const more = [mine, await add(), await add()];
  await pool.query(`update newsletter_studio_images set byte_size = 2000000 where id = any($1::uuid[])`, [more]);
  await assert.rejects(send({ body: more.map(id => mark(id)).join(' ') }), code('pictures_too_large'));
  await assert.rejects(pics('PUT', '', DESK, sampleHeic(), 'image/heic'), code('bad_type'));
  await assert.rejects(pics('PUT', '', DESK, Buffer.alloc(2 * 1024 * 1024 + 1), 'image/jpeg'), code('too_large'));
});

test('a try that got no answer: pressing Send again sends the same pictures under the same key, and then never again', async () => {
  const body = 'Look ' + mark(await add()), sendId = randomUUID(), m = mail(1);
  assert.equal((await send({ body, sendId, confirm: true }, m)).failedCount, 1);
  assert.equal((await send({ body, sendId, confirm: true }, m)).sentCount, 1);
  assert.equal((await send({ body, sendId, confirm: true }, m)).alreadySentCount, 1);
  assert.equal(m.out.length, 2);
  assert.ok(m.out[0].idempotencyKey);
  assert.deepEqual(m.out[0], m.out[1], 'the mail service sees one email asked for twice, and sends one');
});

test('the conversation, the history, and a family thread show it to staff of that school, and to nobody else', async () => {
  const id = await add(), body = 'Look ' + mark(id);
  await send({ body, confirm: true });
  const log = await lastLog();
  const shown = (await talk(log, MATE)).messages.find((row: any) => row.id === log);
  assert.deepEqual([shown.body, shown.pictured], ['Look [Picture: The new mats]', body]);
  assert.equal((await comms('history?direction=sent', MATE)).items.find((row: any) => row.id === log.replace('_', ':')).pictured, body);
  assert.ok((await pics('GET', `/${id}?in=${log}`, MATE)).bytes!.length > 20);
  assert.ok((await pics('GET', `/${id}`, DESK)).bytes, 'whoever added it');
  const gone = async (path: string, actor: Actor | null, want = 'not_found') => assert.rejects(pics('GET', path, actor), code(want), path);
  await gone(`/${id}`, MATE);
  await gone(`/${id}?in=${log}`, VERONA);
  await gone(`/${id}?in=out_${randomUUID()}`, MATE);
  await gone(`/${await add()}?in=${log}`, MATE);
  await gone(`/${id}?in=${log}`, null, 'unauthorized');
  await assert.rejects(pics('GET', `/${id}?in=${log}`, { ...DESK, role: 'guardian' } as Actor));

  await handleStaffMessages({ method: 'POST', parts: ['v1', 'messages', 'threads', thread, 'reply'], actor: DESK, body: { channel: 'email', body, sendId: randomUUID() }, env: ENV, pool: pool as unknown as Sql, deps: mail().deps, now: DAY });
  const [row] = (await comms('threads/' + thread, MATE)).messages;
  assert.deepEqual([row.body, row.pictured], ['Look [Picture: The new mats]', body]);
  assert.ok((await pics('GET', `/${id}?in=msg_${row.id}`, MATE)).bytes);
  await gone(`/${id}?in=msg_${row.id}`, VERONA);

  const m = mail();
  const reply = () => handleConversations({ method: 'POST', parts: ['v1', 'messages', 'conversations', log, 'reply'], search: new URLSearchParams(), actor: DESK, body: { body: 'Again ' + mark(id), sendId: thread }, env: ENV, pool: pool as unknown as Sql, deps: m.deps, now: DAY });
  await reply(); await reply();
  assert.deepEqual([m.out.length, m.out[0].attachments!.length, m.out[0].text], [1, 1, 'Again [Picture: The new mats]']);

  await turn(true, 'newsletter_studio');
  const nl = { method: 'GET', parts: ['v1', 'newsletters', 'images', id], actor: DESK, body: {}, env: ENV, pool: pool as unknown as SqlPool };
  await assert.rejects(handleNewsletters(nl as never), code('not_found'), 'the newsletter address does not open it either');
  await turn(false, 'newsletter_studio');
});

test('a picture in the words of a family name does nothing', async () => {
  const pictures = (await picturesFor(pool as unknown as Sql, DESK.email, 'email', mark(await add())))!;
  const other = mark(randomUUID());
  assert.equal(emailWithPictures('Hi ' + other, pictures).attachments.length, 0);
  assert.equal(withoutMarks('a ' + other + ' b'), 'a [Picture: The new mats] b');
});

test('"spam" pressed stops newsletters only: a payment notice still goes out, and the desk hears what Resend does', async () => {
  const m = mail();
  await send({ body: 'Hello', confirm: true, memberIds: [bo] }, m);
  const log = (await pool.query(`select provider_message_id as id from outbound_message_log order by created_at desc limit 1`)).rows[0].id;
  assert.equal((await hook('email.complained', { email_id: log, to: ['Pat <Bo@example.test>'] })).status, 200);
  assert.equal(await newslettersStopped(pool as unknown as Sql, 'bo@example.test'), 'spam');
  assert.equal(await marketingBlocked(pool as unknown as Sql, 'bo@example.test'), true);
  assert.equal(await isSuppressed(pool as unknown as Sql, 'email', 'bo@example.test'), false);
  assert.equal((await send({ body: 'Your tuition is late', confirm: true, memberIds: [bo] }, m)).sentCount, 1);
  const task = (await pool.query(`select title, body, location_id from billing_staff_tasks where idempotency_key = $1`, ['mail-blocked:' + log])).rows[0];
  assert.match(task.body, /^bo@example\.test gets no more newsletters\. .*Suppressions/);
  assert.equal(task.location_id, 'waunakee');

  // Resend's own list, reported in either of its two ways, does not make a working address a dead one.
  await hook('email.suppressed', { email_id: 'x', to: ['bo@example.test'], suppressed: { type: 'OnAccountSuppressionList' } });
  await hook('email.bounced', { email_id: 'x', to: ['bo@example.test'], bounce: { type: 'Permanent', subType: 'Suppressed' } });
  assert.equal(await isSuppressed(pool as unknown as Sql, 'email', 'bo@example.test'), false);
  await hook('email.bounced', { email_id: 'y', to: ['bo@example.test'], bounce: { type: 'Permanent', subType: 'General' } });
  assert.equal(await isSuppressed(pool as unknown as Sql, 'email', 'bo@example.test'), true, 'no such mailbox: nothing is sent there again');
  await pool.query(`delete from message_suppressions`);
});

test('a tuition notice held by Resend becomes a task to call the family', async () => {
  await pool.query(`insert into transactional_messages (kind, channel, location_id, idempotency_key, status, provider_message_id, invoice_number) values ('payment_failed', 'email', 'waunakee', 'k1', 'sent', 're_held', 'INV-1')`);
  await hook('email.suppressed', { email_id: 're_held', to: ['pat@example.test'] });
  const task = (await pool.query(`select body from billing_staff_tasks where idempotency_key = 'family-not-told:INV-1'`)).rows[0];
  assert.match(task.body, /held back.*Please call them\..*Resend/);
});

test('the link in a newsletter works, stops newsletters only, and is refused when it could not work', async () => {
  const url = new URL(newsletterUnsubscribeUrl(ENV, 'Pat@example.test')!);
  assert.equal(url.origin, 'https://lvlup-crm-api-prod.mike-moh.workers.dev');
  assert.equal(newsletterUnsubscribeUrl({}, 'pat@example.test'), null);
  const press = async (method: string, page = false) => (await handleUnsubscribe({ method, parts: ['v1', 'unsubscribe'], token: url.searchParams.get('t'), page, env: ENV, pool: pool as unknown as Sql }))!;
  // Opening it changes nothing: a virus scanner opens links too. The page has one button.
  const asked = await press('GET');
  assert.deepEqual([asked.status, asked.contentType], [200, 'text/html; charset=utf-8']);
  assert.match(String(asked.text), /<form method="post" action="\?t=[^"]+&amp;page=1"><button type="submit"[^>]*>Unsubscribe<\/button><\/form>/);
  assert.equal(await newslettersStopped(pool as unknown as Sql, 'pat@example.test'), null);
  assert.match(String((await press('POST', true)).text), /will not get newsletters/);
  assert.equal(await newslettersStopped(pool as unknown as Sql, 'pat@example.test'), 'link');
  await pool.query(`delete from newsletter_optouts`);
  assert.deepEqual((await press('POST')).body, { ok: true, unsubscribed: true, scope: 'marketing' }, 'the button of the mail app');
  assert.equal(await newslettersStopped(pool as unknown as Sql, 'pat@example.test'), 'link');
  assert.equal(await isSuppressed(pool as unknown as Sql, 'email', 'pat@example.test'), false);
  await pool.query(`delete from newsletter_optouts`);
});

const html = (body: Record<string, unknown>, m = mail()) => handleHtmlNewsletter({ method: 'POST', parts: ['v1', 'messages', 'newsletter'], actor: DESK, body: { subject: 'Week', html: '<p>Hi</p>', text: 'Hi', memberIds: [ana, bo], sendId: randomUUID(), ...body }, env: ENV, pool: pool as unknown as Sql, deps: m.deps, now: DAY } as never) as Promise<Got>;

test('one parent uses the link: the other parent still gets newsletters, and the review counts the same people as the send', async () => {
  await turn(true, 'html_newsletter');
  await pool.query(`update guardians set secondary_email = 'Sam@Example.test' where email = 'pat@example.test'`);
  const token = new URL(newsletterUnsubscribeUrl(ENV, 'pat@example.test')!).searchParams.get('t');
  await handleUnsubscribe({ method: 'POST', parts: ['v1', 'unsubscribe'], token, env: ENV, pool: pool as unknown as Sql });
  assert.equal((await pool.query(`select 1 from notification_preferences where marketing_revoked_at is not null`)).rowCount, 0);
  assert.deepEqual([await marketingBlocked(pool as unknown as Sql, 'pat@example.test'), await marketingBlocked(pool as unknown as Sql, 'Sam@Example.test')], [true, false]);
  let plan = (await html({})).body, m = mail();
  assert.deepEqual(plan.recipients.find((row: any) => row.memberId === ana).to.map((to: any) => [to.address, to.on, to.optedOut]), [['pat@example.test', false, true], ['Sam@Example.test', true, false]]);
  await html({ confirm: true, memberIds: [ana] }, m);
  assert.deepEqual(m.out.map(one => one.to), ['sam@example.test']);

  // A "no" on a form is this parent's own, for every address they have, however it was typed.
  await pool.query(`update guardians set email = ' Mixed@Example.test' where email = 'bo@example.test'`);
  await pool.query(`insert into notification_preferences (guardian_id, marketing, marketing_revoked_at) select id, false, now() from guardians where email = ' Mixed@Example.test'`);
  assert.equal(await marketingBlocked(pool as unknown as Sql, 'Mixed@Example.test'), true);
  plan = (await html({})).body;
  assert.deepEqual([plan.readyIds, plan.held.map((row: any) => [row.memberId, row.reason])], [[ana], [[bo, 'opted_out']]]);
  m = mail();
  const done = (await html({ confirm: true, memberIds: [bo] }, m)).body;
  assert.deepEqual([m.out.length, done.sentCount, done.heldCount], [0, 0, 1]);
  // An ordinary email is not a newsletter.
  assert.equal((await send({ body: 'Class moved', memberIds: [bo] })).readyIds.length, 1);
  await pool.query(`delete from notification_preferences`); await pool.query(`delete from newsletter_optouts`);
  await pool.query(`update guardians set email = 'bo@example.test' where email = ' Mixed@Example.test'`);
  await pool.query(`update guardians set secondary_email = null`);
});

test('the words staff read later do not hold the family’s own unsubscribe link', async () => {
  const m = mail();
  await html({ confirm: true, memberIds: [ana] }, m);
  assert.match(m.out[0].text!, /https:\/\/\S+\/v1\/unsubscribe\?t=/);
  const row = (await pool.query(`select payload::text || coalesce(preview, '') as kept from outbound_message_log order by created_at desc limit 1`)).rows[0];
  assert.doesNotMatch(row.kept, /unsubscribe\?t=/);
  assert.match(row.kept, /Unsubscribe from newsletters: \[their own link\]/);
  await turn(false, 'html_newsletter');
});

test('staff turn newsletters off and on from the conversation, and only there where they may', async () => {
  await send({ body: 'Hello', confirm: true });
  const id = await lastLog();
  const set = async (on: unknown, actor = DESK, talkId = id) => (await handleConversations({ method: 'POST', parts: ['v1', 'messages', 'conversations', talkId, 'newsletters'], search: new URLSearchParams(), actor, body: { on }, env: ENV, pool: pool as unknown as Sql })).body as any;
  assert.deepEqual((await talk(id, DESK)).conversation.newsletters, { stopped: false, by: null });
  assert.deepEqual(await set(false), { newsletters: { stopped: true, by: 'staff' } });
  assert.equal(await marketingBlocked(pool as unknown as Sql, 'PAT@example.test '), true);
  assert.deepEqual((await talk(id, MATE)).conversation.newsletters, { stopped: true, by: 'staff' });
  await assert.rejects(set(true, VERONA), code('not_found'));
  await assert.rejects(set('yes'), code('bad_choice'));
  assert.deepEqual(await set(true), { newsletters: { stopped: false, by: null } });
  assert.deepEqual((await pool.query(`select action from audit_log where action like 'newsletters_%' order by at`)).rows.map(row => row.action), ['newsletters_off', 'newsletters_on']);
  // A "no" on a form is taken back from the parent's main email, and not from their second one.
  await pool.query(`insert into notification_preferences (guardian_id, marketing, marketing_revoked_at) select id, false, now() from guardians where email = 'pat@example.test'`);
  assert.deepEqual((await talk(id, DESK)).conversation.newsletters, { stopped: true, by: 'form' });
  await pool.query(`update guardians set email = 'main@example.test', secondary_email = 'pat@example.test' where email = 'pat@example.test'`);
  await assert.rejects(set(true), code('said_no_on_form'));
  await pool.query(`update guardians set email = 'pat@example.test', secondary_email = null where email = 'main@example.test'`);
  assert.deepEqual(await set(true), { newsletters: { stopped: false, by: null } });
  await pool.query(`delete from notification_preferences`);
  // A text has none, and an older database does not break the page.
  await pool.query(`alter table newsletter_optouts rename to newsletter_optouts_away`);
  assert.equal((await talk(id, DESK)).conversation.newsletters, null);
  await pool.query(`alter table newsletter_optouts_away rename to newsletter_optouts`);
});

test('with both switches off the conversation is what it was: no newsletter row, and nothing to press', async () => {
  await send({ body: 'Hello', confirm: true });
  const id = await lastLog();
  const press = () => handleConversations({ method: 'POST', parts: ['v1', 'messages', 'conversations', id, 'newsletters'], search: new URLSearchParams(), actor: DESK, body: { on: false }, env: ENV, pool: pool as unknown as Sql });
  await turn(false);
  // The older HTML newsletter was on before the row existed, so it does not bring it.
  await turn(true, 'html_newsletter');
  assert.equal('newsletters' in (await talk(id, DESK)).conversation, false);
  await assert.rejects(press(), code('not_found'));
  assert.equal(await newslettersStopped(pool as unknown as Sql, 'pat@example.test'), null);
  await turn(false, 'html_newsletter');
  for (const key of ['newsletter_studio', 'email_pictures']) {
    await turn(true, key);
    assert.deepEqual((await talk(id, DESK)).conversation.newsletters, { stopped: false, by: null }, key);
    assert.equal((await press()).status, 200, key);
    await pool.query(`delete from newsletter_optouts`);
    await turn(false, key);
  }
  await turn(true);
});

test('a Worker that is live before migration 261 still answers, and keeps every "no"', async () => {
  const db = pool as unknown as Sql;
  await pool.query(`update guardians set secondary_email = ' Sam@Example.test' where email = 'pat@example.test'`);
  await pool.query(`alter table newsletter_optouts rename to newsletter_optouts_away`);
  try {
    const token = new URL(newsletterUnsubscribeUrl(ENV, 'pat@example.test')!).searchParams.get('t');
    const said: [string, string, () => Promise<{ status: number } | null>][] = [
      ['the link', 'pat@example.test', () => handleUnsubscribe({ method: 'POST', parts: ['v1', 'unsubscribe'], token, env: ENV, pool: db })],
      ['spam', 'bo@example.test', () => hook('email.complained', { email_id: 'z', to: ['bo@example.test'] })],
      ['an emailed stop, from the second address', 'sam@example.test', () => hook('email.received', { email_id: 'in' + randomUUID(), to: ['waunakee@reply.example.test'] }, { from: 'sam@example.test', subject: 'Re: News', text: 'unsubscribe', message_id: randomUUID() })],
    ];
    for (const [what, address, say] of said) {
      assert.equal(await marketingBlocked(db, address), false, what);
      assert.equal((await say())!.status, 200, what);
      assert.equal(await marketingBlocked(db, address), true, what);
      assert.equal(await isSuppressed(db, 'email', address), false, what);
      await pool.query(`update notification_preferences set marketing_revoked_at = null`);
    }
    await turn(true, 'html_newsletter');
    assert.deepEqual((await html({})).body.readyIds, [ana, bo], 'the review of a newsletter');
    await turn(false, 'html_newsletter');
    await handleUnsubscribe({ method: 'POST', parts: ['v1', 'unsubscribe'], token, env: ENV, pool: db });
    assert.equal(await resumeNewsletters(db, 'pat@example.test'), true);
    assert.equal(await marketingBlocked(db, 'pat@example.test'), false);
  } finally {
    await pool.query(`alter table newsletter_optouts_away rename to newsletter_optouts`);
    await pool.query(`delete from notification_preferences`);
    await pool.query(`delete from inbound_messages`);
    await pool.query(`update guardians set secondary_email = null`);
  }
});

test('an email our mail service held back does not say Sent, and is not sent again', async () => {
  const m = mail(), sendId = randomUUID();
  await send({ body: 'See you Saturday', confirm: true, sendId }, m);
  const id = await lastLog();
  const provider = (await pool.query(`select provider_message_id as id from outbound_message_log where 'out_' || id = $1`, [id])).rows[0].id;
  assert.equal((await talk(id, DESK)).messages.at(-1).status, 'sent');
  await hook('email.suppressed', { email_id: provider, to: ['pat@example.test'] });
  assert.equal((await talk(id, DESK)).messages.at(-1).status, 'held');
  assert.equal((await comms('history?direction=sent', DESK)).items.find((row: any) => row.conversationId === id).status, 'held');
  await send({ body: 'See you Saturday', confirm: true, sendId }, m);
  assert.equal(m.out.length, 1);
  assert.match(readFileSync(new URL('../ui/message-center.js', import.meta.url), 'utf8'), /held: 'Not delivered\. Held by our mail service\.'/);
});

test('an emailed STOP takes the person off newsletters, and staff still see it', async () => {
  const from = async (address: string, subject: string, text: string) => hook('email.received',
    { email_id: 'in' + randomUUID(), to: ['waunakee@reply.example.test'] }, { from: address, subject, text, message_id: randomUUID() });
  await from('Sam <sam@example.test>', 'Re: This week', 'STOP\n\nSent from my iPhone\n\nOn Mon, Dec 28, 2026 at 9:00 AM LVLUP <hello@example.test> wrote:\n> News');
  await from('kim@example.test', 'Pickup', 'Can you stop by the front desk at 5?');
  assert.equal(await newslettersStopped(pool as unknown as Sql, 'sam@example.test'), 'reply');
  assert.equal(await newslettersStopped(pool as unknown as Sql, 'kim@example.test'), null);
  assert.equal((await pool.query(`select 1 from inbound_messages where from_address in ('sam@example.test', 'kim@example.test')`)).rowCount, 2);
});

test('the undo keeps a "no", then takes everything back, and the migration can run again', async () => {
  const read = (name: string) => readFileSync(`${migrationsDir}/${name}`, 'utf8');
  await assert.rejects(pool.query(read('undo/261_email_pictures.sql')), /must not be forgotten/);
  await pool.query('rollback');
  await pool.query(`delete from newsletter_optouts`);
  await assert.rejects(pool.query(read('undo/261_email_pictures.sql')), /already stored/);
  await pool.query('rollback');
  await pool.query(`delete from newsletter_studio_images`);
  await pool.query(read('undo/261_email_pictures.sql'));
  await pool.query(read('undo/261_email_pictures.sql')); // again, with nothing left to take
  assert.equal((await pool.query(`select 1 from crm_feature_flags where key = 'email_pictures'`)).rowCount, 0);
  assert.equal((await comms('threads/' + thread, MATE)).messages.length, 1, 'the new Worker reads threads without the new column');
  await pool.query(read('261_email_pictures.sql'));
  await pool.query(read('261_email_pictures.sql'));
  assert.equal((await pool.query(`select enabled from crm_feature_flags where key = 'email_pictures'`)).rows[0].enabled, false);
});
