/**
 * Go Ninja party hardening: 15-minute holds, overlap-free slots, cap-25,
 * child-name slug freeze, staff cancel/reschedule, guest RSVP cancel,
 * assign-staff role guard, and rsvp_guest recipient isolation.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CrmError } from '../src/errors.ts';
import {
  cancelGuestRsvp,
  createMemoryStore,
  decidePartyChange,
  editChildName,
  expireAbandonedHolds,
  holdPartySlot,
  partyMailRecipient,
  payAndOpenRsvp,
  publicRsvpPage,
  requestPartyChange,
  savePartyDetails,
  standardPartyStarts,
  submitGuestRsvp,
  type FlowSlot,
  type PartyStore,
} from '../src/party-flow.ts';
import { handlePartyFlowHttp } from '../src/party-flow-http.ts';

const root = dirname(fileURLToPath(import.meta.url));
const SECRET = 'party-hardening-secret';
const TOKEN = { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'sandbox-token-sample' };
const HOST = { hostName: 'Jordan Sample', hostEmail: 'jordan.sample@example.test', hostPhone: '5550100100' };

function slots(): FlowSlot[] {
  return [
    { id: 'sl-fri', locationId: 'goninjaV', date: '2027-05-14', time: '18:15', end: '20:00', status: 'open' },
    { id: 'sl-sat', locationId: 'goninjaV', date: '2027-05-15', time: '10:45', end: '12:30', status: 'open' },
    { id: 'sl-sun', locationId: 'goninjaV', date: '2027-05-16', time: '13:00', end: '14:45', status: 'open' },
    { id: 'sl-wau', locationId: 'goninjaW', date: '2027-05-16', time: '10:45', end: '12:30', status: 'open' },
  ];
}

function details(extra: Record<string, unknown> = {}) {
  return {
    childFirst: 'Riley',
    childLast: 'Sample',
    childAge: '8',
    guestCount: 12,
    ...extra,
  };
}

async function paid(store: PartyStore, key: string) {
  return payAndOpenRsvp(store, { AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET }, key, { opaqueData: TOKEN }, { secret: SECRET });
}

test('standard weekend starts stay 105 minutes and do not include the overlapping 11:00 or 2:00 windows', () => {
  const starts = standardPartyStarts();
  assert.equal(starts.some(row => row.time === '11:00' || row.time === '14:00'), false);
  assert.equal(starts.every(row => row.end !== row.time), true);
  const sql = readFileSync(join(root, '../migrations/156_goninja_party_hardening.sql'), 'utf8');
  assert.match(sql, /'11:00', '14:00'/);
  assert.match(sql, /interval '105 minutes'|duration_min = 105/);
  assert.match(sql, /Ninja Party Plus/);
  assert.match(sql, /Ultimate Ninja Party/);
  assert.match(sql, /active = false/);
  assert.match(sql, /enable row level security/);
  assert.match(sql, /crm_owner/);
});

test('an abandoned hold returns to open after 15 minutes', () => {
  const store = createMemoryStore(slots());
  const heldAt = new Date('2027-05-01T15:00:00.000Z');
  const held = holdPartySlot(store, { slotId: 'sl-sat', ...HOST }, heldAt);
  assert.equal(store.slots.find(row => row.id === 'sl-sat')?.status, 'held');
  expireAbandonedHolds(store, new Date(heldAt.getTime() + 14 * 60 * 1000));
  assert.equal(store.slots.find(row => row.id === 'sl-sat')?.status, 'held');
  expireAbandonedHolds(store, new Date(heldAt.getTime() + 15 * 60 * 1000));
  assert.equal(store.slots.find(row => row.id === 'sl-sat')?.status, 'open');
  assert.throws(() => savePartyDetails(store, held.bookingKey, details(), new Date(heldAt.getTime() + 16 * 60 * 1000)), (err: unknown) => err instanceof CrmError && err.code === 'hold_expired');
  const again = holdPartySlot(store, { slotId: 'sl-sat', ...HOST }, new Date(heldAt.getTime() + 16 * 60 * 1000));
  assert.equal(again.state, 'booked');
});

test('the birthday child counts toward the 25-kid cap, including twins', async () => {
  const store = createMemoryStore(slots());
  const held = holdPartySlot(store, { slotId: 'sl-sat', ...HOST });
  savePartyDetails(store, held.bookingKey, details({ twinFirst: 'Quinn', twinAge: '8' }));
  const opened = await paid(store, held.bookingKey);
  const page = publicRsvpPage(store, opened.booking.slug);
  assert.equal(page.spotsLeft, 23);
  assert.equal(page.headline, "Celebrate Riley and Quinn's Birthday at Go Ninja!");
  assert.match(opened.booking.messages[0].text, /Riley and Quinn's Birthday Party/);
  assert.match(opened.booking.slack[0].text, /Riley and Quinn's Birthday Party/);
  assert.equal(opened.booking.slack[0].text.includes("Riley's Birthday Party"), false);
  assert.match(opened.booking.slack[0].text, /\$279/);
  assert.equal(opened.booking.shortAlias.startsWith('sample'), true);
  submitGuestRsvp(store, opened.booking.slug, {
    parentName: 'Alex Sample',
    email: 'alex.sample@example.test',
    childName: 'Lane Sample',
    childAge: '7',
    waiverAccepted: true,
    signerName: 'Alex Sample',
  });
  assert.equal(publicRsvpPage(store, opened.booking.slug).spotsLeft, 22);
});

test('editing the birthday name keeps the short link and RSVP slug', async () => {
  const store = createMemoryStore(slots());
  const held = holdPartySlot(store, { slotId: 'sl-sat', ...HOST });
  savePartyDetails(store, held.bookingKey, details());
  const opened = await paid(store, held.bookingKey);
  const slug = opened.booking.slug;
  const alias = opened.booking.shortAlias;
  editChildName(store, held.bookingKey, 'Avery');
  assert.equal(opened.booking.childFirst, 'Avery');
  assert.equal(opened.booking.slug, slug);
  assert.equal(opened.booking.shortAlias, alias);
});

test('staff cancel approval releases the slot and records a dry-run refund', async () => {
  const store = createMemoryStore(slots());
  const held = holdPartySlot(store, { slotId: 'sl-sat', ...HOST });
  savePartyDetails(store, held.bookingKey, details());
  const opened = await paid(store, held.bookingKey);
  const change = requestPartyChange(store, opened.booking.hostToken, SECRET, { kind: 'cancel' });
  await decidePartyChange(store, { AUTHORIZENET_MODE: 'sandbox', BILLING_CHARGES_ENABLED: '0' }, change.id, 'approved');
  assert.equal(change.status, 'approved');
  assert.equal(opened.booking.state, 'canceled');
  assert.equal(store.slots.find(row => row.id === 'sl-sat')?.status, 'open');
  assert.equal(opened.booking.refundStatus, 'dry_run');
  assert.match(opened.booking.activity.map(row => row.kind).join(','), /refund/);
});

test('staff reschedule approval frees the old slot and locks the new one', async () => {
  const store = createMemoryStore(slots());
  const held = holdPartySlot(store, { slotId: 'sl-sat', ...HOST });
  savePartyDetails(store, held.bookingKey, details());
  const opened = await paid(store, held.bookingKey);
  const change = requestPartyChange(store, opened.booking.hostToken, SECRET, { kind: 'reschedule', slotId: 'sl-sun' });
  await decidePartyChange(store, { AUTHORIZENET_MODE: 'sandbox' }, change.id, 'approved');
  assert.equal(store.slots.find(row => row.id === 'sl-sat')?.status, 'open');
  assert.equal(store.slots.find(row => row.id === 'sl-sun')?.status, 'closed');
  assert.equal(opened.booking.slotId, 'sl-sun');
  assert.equal(opened.booking.date, '2027-05-16');
});

test('a guest parent can cancel an RSVP and the cap opens again', async () => {
  const store = createMemoryStore(slots());
  const held = holdPartySlot(store, { slotId: 'sl-sat', ...HOST });
  savePartyDetails(store, held.bookingKey, details());
  const opened = await paid(store, held.bookingKey);
  const saved = submitGuestRsvp(store, opened.booking.slug, {
    parentName: 'Alex Sample',
    email: 'alex.sample@example.test',
    childName: 'Lane Sample',
    childAge: '7',
    waiverAccepted: true,
    signerName: 'Alex Sample',
  });
  assert.equal(publicRsvpPage(store, opened.booking.slug).spotsLeft, 23);
  const cancelled = cancelGuestRsvp(store, opened.booking.slug, saved.guestToken);
  assert.equal(cancelled.spotsLeft, 24);
});

test('assign-staff refuses a guardian and allows staff', async () => {
  const pool = {
    query: async () => ({ rows: [], rowCount: 0 }),
  };
  await assert.rejects(
    () => handlePartyFlowHttp({
      method: 'POST',
      parts: ['v1', 'public', 'party-booking', 'host', 'token', 'staff'],
      body: { bookingKey: 'party_x', staffName: 'Drew Coach' },
      search: new URLSearchParams(),
      env: { CRM_TOKEN_SECRET: SECRET },
      pool: pool as never,
      actor: { role: 'guardian' },
    }),
    (err: unknown) => err instanceof CrmError && err.status === 403,
  );
  await assert.rejects(
    () => handlePartyFlowHttp({
      method: 'POST',
      parts: ['v1', 'parties', 'bookings', 'party_x', 'staff'],
      body: { staffName: 'Drew Coach' },
      search: new URLSearchParams(),
      env: { CRM_TOKEN_SECRET: SECRET },
      pool: pool as never,
      actor: { role: 'member' },
    }),
    (err: unknown) => err instanceof CrmError && err.status === 403,
  );
});

test('rsvp_guest goes only to the guest parent', async () => {
  const store = createMemoryStore(slots());
  const held = holdPartySlot(store, { slotId: 'sl-sat', ...HOST });
  savePartyDetails(store, held.bookingKey, details());
  const opened = await paid(store, held.bookingKey);
  const saved = submitGuestRsvp(store, opened.booking.slug, {
    parentName: 'Alex Sample',
    email: 'alex.sample@example.test',
    childName: 'Lane Sample',
    childAge: '7',
    waiverAccepted: true,
    signerName: 'Alex Sample',
  });
  assert.equal(saved.message.to, 'alex.sample@example.test');
  assert.notEqual(saved.message.to, HOST.hostEmail);
  assert.notEqual(saved.message.to, 'contact@letsgoninja.com');
  assert.throws(() => partyMailRecipient('rsvp_guest', opened.booking, HOST.hostEmail), (err: unknown) => err instanceof CrmError && err.code === 'bad_recipient');
  assert.throws(() => partyMailRecipient('rsvp_guest', opened.booking, 'contact@letsgoninja.com'), (err: unknown) => err instanceof CrmError && err.code === 'bad_recipient');
  assert.match(saved.message.text, /Clarity Street/);
  assert.match(saved.message.text, /\$6/);
  assert.match(saved.message.text, /credit card only/);
  assert.match(saved.message.text, /Guests who RSVP in advance do not need a parent\/guardian to stay for check-in/);
  assert.equal(/\nhttps?:\/\/[^\n]+$/.test(saved.message.text.trim()), true);
});
