/**
 * Remaining Go Ninja party gaps: cancel approval writes canceled, confirmation
 * and guest RSVP copy, live party.html / party-host.html wiring, and the
 * TEST-only parked public-party token.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import {
  CANCEL_POLICY_LINE,
  DROPOFF_LINE,
  GUEST_DROPOFF_LINE,
  INCLUDED_LINE,
  INVITATION_LINK,
  PERKS_LINE,
  SEATING_LINE,
  TIP_LINE,
  createMemoryStore,
  decidePartyChange,
  defaultTemplate,
  holdPartySlot,
  parkingLine,
  payAndOpenRsvp,
  requestPartyChange,
  savePartyDetails,
  submitGuestRsvp,
  type FlowSlot,
  type PartyStore,
} from '../src/party-flow.ts';
import {
  PUBLIC_PARTY_PARKED_TOKEN,
  parkedRequestOpen,
  publicPartyPath,
} from '../src/parked-access.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';

const root = dirname(fileURLToPath(import.meta.url));
const SECRET = 'party-gaps-secret';
const TOKEN = { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'sandbox-token-sample' };
const HOST = { hostName: 'Jordan Sample', hostEmail: 'jordan.sample@example.test', hostPhone: '5550100100' };

function slots(): FlowSlot[] {
  return [
    { id: 'sl-sat', locationId: 'goninjaV', date: '2027-05-15', time: '10:45', end: '12:30', status: 'open' },
    { id: 'sl-wau', locationId: 'goninjaW', date: '2027-05-16', time: '10:45', end: '12:30', status: 'open' },
  ];
}

function details() {
  return { childFirst: 'Riley', childLast: 'Sample', childAge: '8', guestCount: 12 };
}

async function paid(store: PartyStore, key: string) {
  return payAndOpenRsvp(store, { AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET }, key, { opaqueData: TOKEN }, { secret: SECRET });
}

test('approving a cancellation sets the booking state to canceled and reopens the slot', async () => {
  const store = createMemoryStore(slots());
  const held = holdPartySlot(store, { slotId: 'sl-sat', ...HOST });
  savePartyDetails(store, held.bookingKey, details());
  const opened = await paid(store, held.bookingKey);
  const change = requestPartyChange(store, opened.booking.hostToken, SECRET, { kind: 'cancel' });
  await decidePartyChange(store, { AUTHORIZENET_MODE: 'sandbox', BILLING_CHARGES_ENABLED: '0' }, change.id, 'approved');
  assert.equal(opened.booking.state, 'canceled');
  assert.notEqual(opened.booking.state, 'booked');
  assert.equal(store.slots.find(row => row.id === 'sl-sat')?.status, 'open');
  const sql = readFileSync(join(root, '../migrations/157_goninja_party_templates_and_cancel_fix.sql'), 'utf8');
  assert.match(sql, /flow_state in \('booked', 'paid', 'rsvp_open', 'canceled'\)/);
  assert.match(sql, /status in \('booked', 'cancelled', 'canceled'\)/);
  assert.match(sql, /status not in \('cancelled', 'canceled'\)/);
  const persist = readFileSync(join(root, '../src/party-flow-http.ts'), 'utf8');
  assert.match(persist, /booking\.state === 'canceled' \? 'canceled' : 'booked'/);
  assert.match(persist, /state === 'canceled'/);
});

test('Go Ninja confirmation and guest RSVP copy include the required sections', async () => {
  const store = createMemoryStore(slots());
  const held = holdPartySlot(store, { slotId: 'sl-wau', ...HOST });
  savePartyDetails(store, held.bookingKey, details());
  const opened = await paid(store, held.bookingKey);
  const mail = opened.booking.messages[0];
  assert.equal(mail.kind, 'confirmation');
  assert.equal(mail.enabled, false);
  assert.equal(mail.sent, false);
  assert.match(mail.text, /What's Included/);
  assert.match(mail.text, /20 participating ninjas/);
  assert.match(mail.text, /up to 25 total/);
  assert.match(mail.text, /\$5/);
  assert.match(mail.text, /Birthday Ninja Perks/);
  assert.match(mail.text, /headband/);
  assert.match(mail.text, /20% discount on Go Ninja merchandise/);
  assert.match(mail.text, /Invitation download/);
  assert.equal(mail.text.includes(INVITATION_LINK), true);
  assert.equal(mail.text.includes('Invitation download:\n' + INVITATION_LINK), true);
  assert.equal(mail.text.includes('Invitation download:\n' + opened.shareUrl), false);
  assert.match(mail.text, /21 or more days/);
  assert.match(mail.text, /\$100 cancellation fee/);
  assert.match(mail.text, /picnic tables and chairs along one wall/);
  assert.match(mail.text, /striped Go Ninja zone/);
  assert.match(mail.text, /back-of-lot stalls/);
  assert.match(mail.text, /Waunakee/);
  assert.match(mail.text, /cash/);
  assert.match(mail.text, /Square terminal/);
  assert.match(mail.text, /do not arrive more than 5 minutes before the party starts/);
  assert.equal(mail.text.includes('come back to this page'), false);
  assert.equal(mail.text.includes('tables for cake and gifts'), false);
  assert.equal(mail.text.includes('Park in the Waunakee lot'), false);
  assert.equal(mail.text.includes('Share the RSVP page: ' + opened.shareUrl), false);
  assert.match(mail.text, new RegExp('Share the RSVP page:\\n' + opened.shareUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const confirmation = defaultTemplate('confirmation', 'goninjaW');
  assert.equal(confirmation.enabled, false);
  assert.match(confirmation.body, /Share the RSVP page:\n\{\{shortLink\}\}/);
  assert.equal(confirmation.body.includes('Share the RSVP page: {{shortLink}}'), false);
  const guest = defaultTemplate('rsvp_guest', 'goninjaV');
  assert.match(guest.body, /\{\{guestDropoff\}\}/);
  assert.match(guest.body, /\n\{\{shortLink\}\}$/);
  assert.equal(parkingLine('goninjaV').includes('Verona'), true);
  assert.equal(parkingLine('goninjaW').includes('Waunakee'), true);
  assert.equal(TIP_LINE.includes('Square terminal'), true);
  assert.equal(SEATING_LINE.includes('two picnic tables'), true);
  assert.equal(DROPOFF_LINE.includes('do not arrive more than 5 minutes before the party starts'), true);
  assert.equal(GUEST_DROPOFF_LINE.includes('do not need a parent/guardian to stay for check-in'), true);
  assert.equal(INCLUDED_LINE.includes('$5'), true);
  assert.equal(PERKS_LINE.includes('20% discount on Go Ninja merchandise'), true);
  assert.equal(PERKS_LINE.includes('FREE pair of Go Ninja grip socks'), true);
  assert.equal(INVITATION_LINK, 'https://drive.google.com/file/d/1JPCpdfl21qi1rNHj__8EYjV3h9IHda1M/view?usp=drivesdk');
  const sql158 = readFileSync(join(root, '../migrations/158_goninja_party_perks_and_invite_link.sql'), 'utf8');
  assert.match(sql158, /enabled = false/);
  assert.match(sql158, /20% discount on Go Ninja merchandise/);
  assert.equal(sql158.includes('Do not apply this file to a live database'), true);
  assert.equal(CANCEL_POLICY_LINE.includes('$100'), true);
  const saved = submitGuestRsvp(store, opened.booking.slug, {
    parentName: 'Alex Sample',
    email: 'alex.sample@example.test',
    childName: 'Lane Sample',
    childAge: '7',
    waiverAccepted: true,
    signerName: 'Alex Sample',
  });
  assert.match(saved.message.text, /Guests who RSVP in advance do not need a parent\/guardian to stay for check-in/);
  assert.match(saved.message.text, /do not arrive more than 5 minutes before the party starts/);
  const sql = readFileSync(join(root, '../migrations/157_goninja_party_templates_and_cancel_fix.sql'), 'utf8');
  assert.match(sql, /enabled = false/);
  assert.match(sql, /Share the RSVP page:\\n\{\{shortLink\}\}/);
  assert.match(sql, /\{\{guestDropoff\}\}/);
  assert.equal(sql.includes('Add a gratuity: {{tipLink}}'), false);
  assert.equal(sql.includes('come back to this page'), false);
});

test('the party pages that were in the CRM only send families to goninja.net, in the Go Ninja look', () => {
  const read = (name: string) => readFileSync(join(root, '../preview', name), 'utf8');
  const page = read('party.html');
  assert.match(page, /href="https:\/\/goninja\.net\/birthday-parties"/);
  assert.match(page, /goninja-logo-white\.png" alt="Go Ninja"/);
  for (const name of ['party-host.html', 'party-booking.html', 'party-widget.html']) assert.match(read(name), /http-equiv="refresh" content="0; url=party\.html"/, name);
  for (const name of ['party.html', 'party-host.html', 'party-booking.html', 'party-widget.html']) {
    const html = read(name);
    assert.match(html, /rel="icon" type="image\/png" href="\.\.\/\.\.\/images\/goninja-logo\.png"/, name);
    assert.doesNotMatch(html, /lvlup|<script|fonts\.googleapis/i, name);
  }
  const css = readFileSync(join(root, '../ui/event-page.css'), 'utf8');
  assert.match(css, /SF Pro Display/);
  assert.match(css, /background: #ffffff/);
});

function parkedEnv(extra: Partial<CrmWorkerEnv> = {}): CrmWorkerEnv {
  return {
    AUTHORIZENET_MODE: 'sandbox',
    BILLING_CHARGES_ENABLED: '0',
    OUTBOUND_MODE: 'redirect',
    CRM_PARKED: '1',
    CRM_PARKED_ALLOWLIST: 'ada@example.test',
    FIREBASE_PROJECT_ID: 'lvlup-members-app',
    ...extra,
  };
}

function pool(): pg.Pool {
  const stub = {
    query: async () => ({ rows: [], rowCount: 0 }),
    connect: async () => { throw new Error('connect unused'); },
  };
  return stub as unknown as pg.Pool;
}

async function call(path: string, workerEnv: CrmWorkerEnv, method = 'GET') {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, { method }), workerEnv, undefined, { pool: pool() });
  const text = await res.text();
  let json: any = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
  return { status: res.status, json };
}

test('the parked public-party token is off by default and never opens staff routes', async () => {
  assert.equal(PUBLIC_PARTY_PARKED_TOKEN, 'public-party');
  assert.equal(publicPartyPath('/v1/public/party-booking/options'), true);
  assert.equal(publicPartyPath('/v1/parties/roster'), false);
  assert.equal(parkedRequestOpen('GET', '/v1/public/party-booking/options', parkedEnv()), false);
  assert.equal(parkedRequestOpen('GET', '/v1/public/party-booking/options', parkedEnv({ CRM_PARKED_ALLOWLIST: 'ada@example.test, public-party' })), true);
  assert.equal(parkedRequestOpen('GET', '/v1/parties/roster', parkedEnv({ CRM_PARKED_ALLOWLIST: 'ada@example.test, public-party' })), false);
  assert.equal(parkedRequestOpen('GET', '/v1/members', parkedEnv({ CRM_PARKED_ALLOWLIST: 'ada@example.test, public-party' })), false);

  const closed = await call('/v1/public/party-booking/options?locationId=goninjaV', parkedEnv());
  assert.equal(closed.status, 403);
  assert.equal(closed.json.error.code, 'parked');

  const opened = parkedEnv({ CRM_PARKED_ALLOWLIST: 'ada@example.test, public-party' });
  const party = await call('/v1/public/party-booking/options?locationId=goninjaV', opened);
  assert.notEqual(party.status, 403);
  const rsvp = await call('/v1/public/party-booking/rsvp/rileysample', opened);
  assert.notEqual(rsvp.status, 403);
  const host = await call('/v1/public/party-booking/host/sample-token', opened);
  assert.notEqual(host.status, 403);

  const staff = await call('/v1/parties/roster', opened);
  assert.equal(staff.status, 403);
  assert.equal(staff.json.error.code, 'parked');
  const members = await call('/v1/members', opened);
  assert.equal(members.status, 403);
  assert.equal(members.json.error.code, 'parked');

  const prod = await call('/v1/public/party-booking/options?locationId=goninjaV', parkedEnv({ CRM_PARKED: '1', CRM_PARKED_ALLOWLIST: 'mike@example.test' }));
  assert.equal(prod.status, 403);
  const wrangler = readFileSync(join(root, '../worker/wrangler.jsonc'), 'utf8');
  assert.equal(wrangler.includes('"public-party"'), false);
  assert.equal(/\bPUBLIC_PARTY\b/.test(wrangler), false);
});
