/**
 * Party concierge queue. Synthetic paid parties only. No TinyURL call and no email.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { giveShortCodes } from '../src/party-short.ts';
import { withTx } from '../src/query.ts';
import { partyTitle } from '../src/party-concierge.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_party_concierge';
const SECRET = 'test-only-secret';
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');

let pool: pg.Pool;
let botToken = '';

const env = () => ({
  AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1',
}) as unknown as CrmWorkerEnv;

async function api(method: string, path: string, body?: unknown, token?: string) {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body == null ? undefined : JSON.stringify(body),
  }), env(), undefined, { pool });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

const owner = () => signToken({
  role: 'admin', platformRole: 'owner', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true,
} as never, SECRET);

async function addParty(id: string, over: Record<string, unknown> = {}) {
  const n = Number(id.slice(-2));
  const slot = uuid(n + 50);
  const start = `2027-03-${String(10 + n).padStart(2, '0')}T16:00:00Z`;
  const end = `2027-03-${String(10 + n).padStart(2, '0')}T17:45:00Z`;
  await pool.query(
    `insert into party_slots (id, location_id, starts_at, ends_at, status) values ($1, $4, $2, $3, 'closed')`,
    [slot, start, end, over.location || 'goninjaW'],
  );
  await pool.query(
    `insert into party_bookings (id, slot_id, location_id, host_name, host_email, child_name, child_first, child_last, child_age, guest_count, status, payment_status, charged, access_key_hash, brand, guest_code, host_code, source, created_at)
     values ($1, $2, $14, $3, $4, $5, $6, $7, '8', 12, $8, $9, false, 'hash', $15, $10, $11, $12, $13)`,
    [id, slot, over.host || 'Alex Sample', over.email || 'alex.sample@example.test', over.child || 'Riley Sample', over.first || 'Riley', over.last || 'Sample',
      over.status || 'booked', over.paid || 'paid', over.guest || ('guest' + id.slice(-4)), over.hostCode || ('host' + id.slice(-4)), over.source || null, over.created || new Date().toISOString(),
      over.location || 'goninjaW', over.brand || (over.location === 'waunakee' ? 'lvlup' : 'goninja')],
  );
}

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  await pool.query(`update crm_feature_flags set enabled = true where key in ('bot_access', 'party_concierge')`);
  const made = await api('POST', '/v1/owner/bots', { name: 'Kiki', schools: ['goninjaW', 'waunakee'], scopes: ['party.concierge'] }, owner());
  botToken = made.json.token;
});

after(async () => { await pool.end(); });

test('party titles use the child name, or the host family when the child is unknown', () => {
  assert.equal(partyTitle({ child_first: 'Riley', child_last: 'Sample' }), "Riley Sample's Birthday Party");
  assert.equal(partyTitle({ host_last: 'Sample' }), 'Sample Family Birthday Party');
});

test('only a newly paid host booking is listed, and a short link cannot use the host page', async () => {
  const primed = await api('GET', '/v1/bot/parties/ready', undefined, botToken);
  assert.equal(primed.status, 200, JSON.stringify(primed.json));
  await addParty(uuid(1));
  await addParty(uuid(2), { paid: 'unpaid', guest: 'guest0002', hostCode: 'host0002' });
  await addParty(uuid(3), { source: 'gymdesk_import', guest: 'guest0003', hostCode: 'host0003' });
  await addParty(uuid(4), { status: 'canceled', guest: 'guest0004', hostCode: 'host0004' });
  const ready = await api('GET', '/v1/bot/parties/ready', undefined, botToken);
  assert.equal(ready.status, 200, JSON.stringify(ready.json));
  assert.deepEqual(ready.json.parties.map((row: { id: string }) => row.id), [uuid(1)]);
  assert.equal(ready.json.parties[0].guestLink.includes('host'), false);
  assert.equal(ready.json.parties[0].autoEmail, true);

  const unpaid = await api('GET', '/v1/bot/parties/' + uuid(2), undefined, botToken);
  assert.equal(unpaid.status, 404);
  const imported = await api('GET', '/v1/bot/parties/' + uuid(3), undefined, botToken);
  assert.equal(imported.status, 404);

  const claim = await api('POST', '/v1/bot/parties/' + uuid(1) + '/claim', {}, botToken);
  assert.equal(claim.status, 200, JSON.stringify(claim.json));
  assert.equal(typeof claim.json.claimToken, 'string');
  const again = await api('POST', '/v1/bot/parties/' + uuid(1) + '/claim', {}, botToken);
  assert.equal(again.status, 409);
  const token = claim.json.claimToken;

  const bad = await api('POST', '/v1/bot/parties/' + uuid(1) + '/short-link', {
    claimToken: token,
    shortUrl: 'https://goninja.live/sample0314',
    destination: 'https://goninja.net/party-host#host0001',
  }, botToken);
  assert.equal(bad.status, 400);

  const guest = ready.json.parties[0].guestLink;
  const saved = await api('POST', '/v1/bot/parties/' + uuid(1) + '/short-link', {
    claimToken: token, shortUrl: 'https://goninja.live/sample0314', destination: guest, alias: 'sample0314',
  }, botToken);
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  const renamed = await api('POST', '/v1/bot/parties/' + uuid(1) + '/rename', { claimToken: token, title: "Riley Sample's Birthday Party" }, botToken);
  assert.equal(renamed.json.party.shortUrl, 'https://goninja.live/sample0314');
  assert.equal(renamed.json.party.title, "Riley Sample's Birthday Party");
  const one = await api('GET', '/v1/bot/parties/' + uuid(1), undefined, botToken);
  assert.equal(one.json.hostLink, undefined);
  assert.equal(JSON.stringify(one.json).includes('host0001'), false);

  const mail = await api('GET', '/v1/bot/parties/' + uuid(1) + '/confirmation?claimToken=' + token, undefined, botToken);
  assert.equal(mail.status, 200, JSON.stringify(mail.json));
  assert.equal(mail.json.templateName, 'Waunakee GoNinja Party Confirmation');
  assert.equal(mail.json.shortLink, 'https://goninja.live/sample0314');
  assert.equal(String(mail.json.text).includes('party-host'), false);
  assert.equal(mail.json.needsReview, false);

  const reserved = await api('POST', '/v1/bot/parties/' + uuid(1) + '/sending', { claimToken: token }, botToken);
  assert.equal(reserved.status, 200, JSON.stringify(reserved.json));
  const sent = await api('POST', '/v1/bot/parties/' + uuid(1) + '/emailed', { claimToken: token }, botToken);
  assert.equal(sent.json.sent, true);
  const twice = await api('POST', '/v1/bot/parties/' + uuid(1) + '/emailed', { claimToken: token }, botToken);
  assert.equal(twice.json.duplicate, true);
});

test('a send that started is held for review instead of being offered again', async () => {
  await addParty(uuid(5), { guest: 'guest0005', hostCode: 'host0005' });
  const claim = await api('POST', '/v1/bot/parties/' + uuid(5) + '/claim', {}, botToken);
  const token = claim.json.claimToken;
  const guest = (await api('GET', '/v1/bot/parties/' + uuid(5), undefined, botToken)).json.party.guestLink;
  await api('POST', '/v1/bot/parties/' + uuid(5) + '/short-link', {
    claimToken: token, shortUrl: 'https://goninja.live/sample0315', destination: guest, alias: 'sample0315',
  }, botToken);
  const reserved = await api('POST', '/v1/bot/parties/' + uuid(5) + '/sending', { claimToken: token }, botToken);
  assert.equal(reserved.status, 200, JSON.stringify(reserved.json));
  const failed = await api('POST', '/v1/bot/parties/' + uuid(5) + '/fail', { claimToken: token, reason: 'gmail timeout' }, botToken);
  assert.equal(failed.json.retry, false);
  assert.equal(failed.json.needsReview, true);
  const ready = await api('GET', '/v1/bot/parties/ready', undefined, botToken);
  assert.equal(ready.json.parties.some((row: { id: string }) => row.id === uuid(5)), false);
  const reclaim = await api('POST', '/v1/bot/parties/' + uuid(5) + '/claim', {}, botToken);
  assert.equal(reclaim.status, 409);
});

test('turning the switch on records the start time before Kiki calls', async () => {
  const since = (await pool.query(`select since from crm_party_concierge_settings where id = true`)).rows[0].since;
  assert.ok(since);
});

test('the owner can resolve an uncertain send, and a bot cannot approve an LVLUP email', async () => {
  await pool.query(`update crm_feature_flags set enabled = true where key = 'party_concierge'`);
  const listed = await api('GET', '/v1/owner/party-concierge', undefined, owner());
  assert.equal(listed.status, 200, JSON.stringify(listed.json));
  assert.equal(listed.json.parties.some((row: { id: string }) => row.id === uuid(5)), true);
  const botDenied = await api('POST', '/v1/owner/party-concierge/' + uuid(5) + '/allow-retry', { confirmNotSent: true }, botToken);
  assert.equal(botDenied.status, 403);
  const retry = await api('POST', '/v1/owner/party-concierge/' + uuid(5) + '/allow-retry', { confirmNotSent: true }, owner());
  assert.equal(retry.status, 200, JSON.stringify(retry.json));
  const claimed = await api('POST', '/v1/bot/parties/' + uuid(5) + '/claim', {}, botToken);
  assert.equal(claimed.status, 200, JSON.stringify(claimed.json));
  const audit = (await pool.query(`select action from audit_log where entity_id = $1 and action = 'party_email_allow_retry'`, [uuid(5)])).rows;
  assert.equal(audit.length, 1);

  await addParty(uuid(6), { location: 'waunakee', guest: 'guest0006', hostCode: 'host0006', email: 'lvlup.host@example.test' });
  const lvlup = await api('POST', '/v1/bot/parties/' + uuid(6) + '/claim', {}, botToken);
  assert.equal(lvlup.status, 200, JSON.stringify(lvlup.json));
  const token = lvlup.json.claimToken;
  const guest = lvlup.json.party.guestLink;
  await api('POST', '/v1/bot/parties/' + uuid(6) + '/short-link', {
    claimToken: token, shortUrl: 'https://tinyurl.com/sample-party', destination: guest,
  }, botToken);
  const waiting = await api('POST', '/v1/bot/parties/' + uuid(6) + '/sending', { claimToken: token, reviewedByMike: true }, botToken);
  assert.equal(waiting.status, 409);
  assert.equal(waiting.json.error.code, 'awaiting_approval');
  const state = (await pool.query(`select email_state from crm_party_concierge where booking_id = $1`, [uuid(6)])).rows[0];
  assert.equal(state.email_state, 'unsent');
  const review = await api('GET', '/v1/owner/party-concierge', undefined, owner());
  const row = review.json.parties.find((item: { id: string }) => item.id === uuid(6));
  assert.equal(row.waitingForApproval, true);
  const approved = await api('POST', '/v1/owner/party-concierge/' + uuid(6) + '/approve', {
    to: row.to, shortLink: row.shortLink, content: row.content,
  }, owner());
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  await api('POST', '/v1/bot/parties/' + uuid(6) + '/rename', { claimToken: token, title: 'Renamed Sample Party' }, botToken);
  const stale = await api('POST', '/v1/bot/parties/' + uuid(6) + '/sending', { claimToken: token }, botToken);
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error.code, 'awaiting_approval');
});

test('a party with its own short link needs no TinyURL, and the private link never reaches Kiki', async () => {
  await addParty(uuid(7), { guest: '7'.repeat(32), hostCode: '8'.repeat(32) });
  await withTx(pool, client => giveShortCodes(client, { id: uuid(7), hostName: 'Alex Sample', date: '2027-03-17', locationId: 'goninjaW' }));
  const { host_short: hostShort } = (await pool.query(`select host_short from party_bookings where id = $1`, [uuid(7)])).rows[0];
  const link = 'https://goninja.net/p/sample0317';
  const claim = (await api('POST', '/v1/bot/parties/' + uuid(7) + '/claim', {}, botToken)).json;
  const seen = [claim.party.guestLink, claim.party.shortUrl, claim.party.shortAlias, claim.party.suggestedAlias, claim.party.linkStyle];
  assert.deepEqual(seen, [link, link, 'sample0317', 'sample0317', 'goninja.net']);
  const save = (shortUrl: string, destination?: string) => api('POST', '/v1/bot/parties/' + uuid(7) + '/short-link', { claimToken: claim.claimToken, shortUrl, destination }, botToken);
  for (const url of ['https://goninja.net/h/' + hostShort, 'https://tinyurl.com/' + hostShort, 'https://tinyurl.com/x?to=' + '8'.repeat(32), 'https://goninja.net/party-host']) {
    assert.equal((await save(url)).json.error.code, 'host_link', url);
  }
  // Only the link of this party.
  assert.equal((await save('https://goninja.net/p/other0317')).json.error.code, 'bad_link');
  assert.equal((await save(link, 'https://goninja.net/p/other0317')).json.error.code, 'bad_link');
  const mail = await api('GET', '/v1/bot/parties/' + uuid(7) + '/confirmation?claimToken=' + claim.claimToken, undefined, botToken);
  assert.deepEqual([mail.status, mail.json.shortLink, String(mail.json.text).includes(link)], [200, link, true]);
  const all = JSON.stringify([claim, mail.json, (await api('GET', '/v1/bot/parties/' + uuid(7), undefined, botToken)).json]);
  for (const secret of [hostShort, '8'.repeat(32), '/h/']) assert.ok(!all.includes(secret), secret);
  // Nothing was saved, and the email can go out. What was sent is written down.
  assert.equal((await api('POST', '/v1/bot/parties/' + uuid(7) + '/sending', { claimToken: claim.claimToken }, botToken)).status, 200);
  assert.equal((await pool.query(`select short_url from crm_party_concierge where booking_id = $1`, [uuid(7)])).rows[0].short_url, link);

  // Kiki may still save its own short link, to the long address or the short one.
  await addParty(uuid(8), { guest: '9'.repeat(32), hostCode: 'a'.repeat(32) });
  await withTx(pool, client => giveShortCodes(client, { id: uuid(8), hostName: 'Alex Sample', date: '2027-03-18', locationId: 'goninjaW' }));
  const { claimToken } = (await api('POST', '/v1/bot/parties/' + uuid(8) + '/claim', {}, botToken)).json;
  const saved = await api('POST', '/v1/bot/parties/' + uuid(8) + '/short-link', {
    claimToken, shortUrl: 'https://goninja.live/sample0318', destination: 'https://goninja.net/party-rsvp#' + '9'.repeat(32), alias: 'sample0318' }, botToken);
  assert.deepEqual([saved.status, saved.json.party.shortUrl, saved.json.party.guestLink], [200, 'https://goninja.live/sample0318', 'https://goninja.net/p/sample0318']);
  assert.equal((await pool.query(`select guest_short from party_bookings where id = $1`, [uuid(8)])).rows[0].guest_short, 'sample0318');
});

test('party concierge stays off until its switch is on', async () => {
  await pool.query(`update crm_feature_flags set enabled = false where key = 'party_concierge'`);
  const ready = await api('GET', '/v1/bot/parties/ready', undefined, botToken);
  assert.equal(ready.status, 409);
});
