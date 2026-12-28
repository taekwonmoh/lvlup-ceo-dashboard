/** The release itself: SQL 253 and its undo, the public pages through the Worker, the timer, and the staff page. Invented people. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { FEATURE_KEYS } from '../src/feature-flags.ts';
import { reminderWords } from '../src/class-reminder-emails.ts';
import { familyMailWords, type FamilyMailKind } from '../src/family-account-mail.ts';
import { AUTO_CHECKIN_CRON, runTimer } from '../worker/src/timers.ts';
import { handleWorkerRequest } from '../worker/src/app.ts';
import { ENV, familyKit, type FamilyKit } from './family-accounts-kit.ts';

let kit: FamilyKit;
const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const SQL = read('migrations/253_family_accounts.sql');
const UNDO = read('migrations/undo/253_family_accounts.sql');
before(async () => { kit = await familyKit('crm_family_release_test'); });
after(async () => { await kit?.pool.end(); });
const check = async () => String((await kit.one(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'crm_feature_flags_key_check'`)).def);
const get = (path: string, init: RequestInit = {}) => handleWorkerRequest(new Request('https://crm.example.test' + path, init), { ...ENV, CRM_ALLOW_LOCAL_TOKENS: '1' } as never, undefined, { pool: kit.pool as never });

test('SQL 253 runs twice, keeps every flag name, and starts with all three switches off', async () => {
  const rows = (await kit.pool.query(`select key, enabled from crm_feature_flags where key in ('family_logins', 'message_choices', 'family_links') order by key`)).rows;
  assert.deepEqual(rows.map(row => [row.key, row.enabled]), [['family_links', false], ['family_logins', false], ['message_choices', false]]);
  await kit.flag('family_links', true);
  await kit.pool.query(SQL);
  assert.equal((await kit.one(`select enabled from crm_feature_flags where key = 'family_links'`)).enabled, true, 'a second run does not turn a switch off');
  const names = await check();
  for (const key of FEATURE_KEYS) assert.ok(names.includes(`'${key}'`), key);
});

test('running the older switch files again after 253 loses no name and turns nothing on or off', async () => {
  const flags = async () => (await kit.pool.query(`select key, enabled from crm_feature_flags order by key`)).rows;
  const before = await flags();
  for (const file of ['242_bot_feature_flags', '243_first_class_followups', '250_newsletter_studio']) await kit.pool.query(read(`migrations/${file}.sql`));
  const names = await check();
  for (const key of FEATURE_KEYS) assert.ok(names.includes(`'${key}'`), key);
  assert.deepEqual(await flags(), before);
});

test('the undo stops while a switch is on, then takes away only its own', async () => {
  await assert.rejects(kit.pool.query(UNDO));
  await kit.pool.query('rollback');
  await kit.flag('family_links', false);
  const before = await check();
  await kit.pool.query(UNDO);
  const now = await check();
  assert.equal(now.includes('family_logins'), false);
  for (const key of FEATURE_KEYS.filter(key => !['family_logins', 'message_choices', 'family_links'].includes(key))) assert.equal(now.includes(`'${key}'`), true, key);

  // The new Worker on a database without 253: everything reads as off.
  assert.equal((await get('/v1/public/family-calendar/' + 'a'.repeat(43) + '.ics')).status, 404);
  assert.equal((await get('/v1/public/family-email?t=x')).status, 404);
  const { saidNoToNewsletters } = await import('../src/message-choices.ts');
  assert.equal(await saidNoToNewsletters(kit.pool as never, 'nobody@example.test'), false);
  await kit.pool.query(SQL);
  assert.equal(await check(), before);
});

test('the calendar and the newsletter question answer through the Worker, are not kept, and are not listed', async () => {
  const fam = await kit.family('Alder', { parents: [['Pat', 'pat@example.test']], students: [['Ana', '2016-04-01']] });
  await kit.booked(fam.students[0], new Date(Date.now() + 86400000).toISOString());
  await kit.flag('message_choices', true);
  await kit.flag('family_logins', true);
  const pat = await kit.signIn('pat@example.test');
  const { calendar } = await kit.call(pat, 'POST', '/v1/me/messages/calendar', { on: true });
  const file = await get('/v1/public/family-calendar/' + calendar.link.split('/').pop());
  assert.deepEqual([file.status, file.headers.get('content-type'), file.headers.get('cache-control'), file.headers.get('x-robots-tag')], [200, 'text/calendar; charset=utf-8', 'no-store', 'noindex, nofollow']);
  assert.match(await file.text(), /BEGIN:VCALENDAR\r\n[\s\S]*SUMMARY:Ana: Karate/);
  await kit.call(pat, 'POST', '/v1/family/contacts', { firstName: '<Gran>', lastName: 'Alder', email: 'gran@example.test', access: { newsletters: true } }).catch(() => {});
  assert.equal((await get('/v1/public/family-email?t=nothing')).headers.get('cache-control'), 'no-store');
  await kit.flag('message_choices', false);
  await kit.flag('family_logins', false);
});

test('the 5-minute timer sends nothing while the switches are off', async () => {
  await kit.pool.query(`insert into family_account_mail (kind, to_email, family_id, location_id, words) select 'login_removed', 'pat@example.test', id, 'waunakee', '{}'::jsonb from families limit 1`);
  await runTimer({ cron: AUTO_CHECKIN_CRON } as never, kit.pool as never, { ...ENV } as never);
  assert.equal((await kit.one(`select count(*)::int as n from outbound_message_log`)).n, 0);
  assert.equal((await kit.one(`select tries from family_account_mail`)).tries, 0);
});

test('every email is short, signed, and plain', () => {
  const kinds: FamilyMailKind[] = ['login_invite', 'newsletter_invite', 'login_added', 'login_removed', 'link_approve', 'link_joined'];
  const words = { to: 'Gran', who: 'Gran Alder', by: 'Pat Alder', student: 'Bea', newsletters: true, signIn: true };
  for (const mail of [...kinds.map(kind => familyMailWords(kind, words, 'https://lvlupma.com/api/family-email?t=x')), reminderWords({ student: 'Ana', className: 'Karate', time: '5:00 PM', school: 'Waunakee', goninja: false })]) {
    assert.match(mail.text, /Questions\? Just reply to this email\.\n\nTeam LVLUP$/);
    assert.doesNotMatch(mail.subject + mail.text, /[\u2013\u2014]|undefined|\btel\b|\bsms\b/);
    assert.ok(mail.text.length < 800);
  }
});

test('the staff page is hidden while the switches are off, and never prints raw text', () => {
  const root: any = {};
  vm.runInNewContext(read('ui/family-requests.js'), { window: root });
  const page = root.CrmFamilyRequests;
  const esc = (value: unknown) => String(value).replace(/[&<>"]/g, ch => `&#${ch.charCodeAt(0)};`);
  assert.equal(page.on(), false);
  assert.equal(page.joinHtml(esc, { memberId: 'm' }), '');
  const who = { id: 's', name: '<img src=x>', locationId: 'waunakee', adult: false };
  page.state.data = { on: true, canDecide: true, emails: [], unsent: [{ id: 'u', kind: 'login_added', to: '<q>@example.test', family: ['<var>'], memberId: 'm', on: '2027-01-05', why: 'gave_up' }], requests: [{ id: 'r', kind: 'join', student: who, family: { name: '<b>', students: [who] }, alsoMoving: [], startedBy: 'family', askedOn: '2027-01-05', askedBy: { name: '<u>', email: 'pat@example.test' }, saidYes: [{ name: '', email: '<s>@example.test' }], contactsThatStay: ['<em>'], inTheWay: [{ code: 'bill', words: '<i>', blocks: true }], canJoin: false }] };
  const html = page.page({ esc });
  assert.equal(page.count(), 1, 'an email that did not go out is not a request');
  assert.doesNotMatch(html, /<img|<b>|<i>|<u>|<s>|<em>|<q>|<var>/);
  assert.match(html, /data-act="fr-join"[^>]*disabled/);
  assert.match(html, /Asked by<\/dt>[\s\S]*pat@example\.test[\s\S]*Said yes<\/dt>[\s\S]*Contacts that stay behind/);
  assert.match(html, /Emails that did not go out[\s\S]*Jan 5/);
});
