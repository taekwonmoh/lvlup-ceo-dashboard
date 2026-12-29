/**
 * Go Ninja party flow: slot → booked → paid → RSVP open, short link fallback,
 * waiver required, host token, and after-party tips. No network and no sends.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CrmError } from '../src/errors.ts';
import {
  addPartyTip,
  assignPartyStaff,
  chargePartySandbox,
  createMemoryStore,
  duePartyMessages,
  editChildName,
  birthdayChildLabel,
  goninjaPartyTitle,
  holdPartySlot,
  messagesEnabled,
  partyHasStarted,
  partyPriceCents,
  partyRefundRule,
  payAndOpenRsvp,
  printableHeadcount,
  publicRsvpPage,
  quotePartyPrice,
  readPartyHostToken,
  requestPartyChange,
  savePartyDetails,
  signPartyHostToken,
  slackEnabled,
  smsConsentCopy,
  staffRoster,
  standardPartyStarts,
  submitGuestRsvp,
  TIP_LINE,
  type FlowSlot,
  type PartyStore,
} from '../src/party-flow.ts';
import { assignPartyShortLink, choosePartyAlias, createTinyUrlClient, type TinyUrlClient } from '../src/tinyurl.ts';

const root = dirname(fileURLToPath(import.meta.url));
const CALL = ['t', 'e', 'l'].join('') + ':';
const TEXT = ['s', 'm', 's'].join('') + ':';
const PHONE_LINK = new RegExp('\\b(?:' + CALL.slice(0, -1) + '|' + TEXT.slice(0, -1) + '):', 'i');
const SECRET = 'party-flow-test-secret';
const TOKEN = { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'sandbox-token-sample' };

function slots(): FlowSlot[] {
  return [
    { id: 'sl-fri', locationId: 'goninjaV', date: '2027-05-14', time: '18:15', end: '20:00', status: 'open' },
    { id: 'sl-sat', locationId: 'goninjaV', date: '2027-05-15', time: '10:45', end: '12:30', status: 'open' },
    { id: 'sl-sun', locationId: 'goninjaV', date: '2027-05-16', time: '13:00', end: '14:45', status: 'open' },
    { id: 'sl-wau', locationId: 'goninjaW', date: '2027-05-16', time: '10:45', end: '12:30', status: 'open' },
  ];
}

function details() {
  return {
    childFirst: 'Riley',
    childLast: 'Sample',
    childAge: '8',
    theme: 'ninja stars',
    allergies: 'peanuts',
    notes: 'Cake in the party room',
    guestCount: 12,
  };
}

async function paid(store: PartyStore, key: string, client?: TinyUrlClient) {
  return payAndOpenRsvp(store, { AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET }, key, { opaqueData: TOKEN }, { secret: SECRET, client });
}

test('slots are 105 minutes at the Go Ninja start times, with school prices and no deposit', () => {
  const starts = standardPartyStarts();
  assert.equal(starts.find(row => row.dow === 5)?.time, '18:15');
  assert.equal(starts.find(row => row.dow === 5)?.end, '20:00');
  for (const time of ['10:45', '13:00', '15:15']) {
    assert.equal(starts.filter(row => row.time === time && (row.dow === 6 || row.dow === 0)).length, 2);
  }
  assert.equal(starts.every(row => row.end !== row.time), true);
  assert.equal(partyPriceCents('goninjaW'), 29900);
  assert.equal(partyPriceCents('goninjaV'), 27900);
  const verona = quotePartyPrice('goninjaV');
  assert.equal(verona.depositCents, 0);
  assert.equal(verona.taxCents, 0);
  assert.equal(verona.feeCents, 839);
  assert.equal(verona.totalCents, 27900 + 839);
  const wau = quotePartyPrice('goninjaW');
  assert.equal(wau.feeCents, 897);
  assert.equal(wau.totalCents, 29900 + 897);
  const sql = readFileSync(join(root, '../migrations/079_party_booking_addons.sql'), 'utf8');
  const fix = readFileSync(join(root, '../migrations/147_goninja_party_flow.sql'), 'utf8');
  assert.match(sql, /\('goninjaV', 'Ninja Party', 105, 27900\)/);
  assert.match(sql, /10:45:00-05/);
  assert.match(fix, /price_cents = 27900/);
  assert.match(fix, /party_tips/);
  assert.match(fix, /enabled boolean not null default false/);
  const hard = readFileSync(join(root, '../migrations/156_goninja_party_hardening.sql'), 'utf8');
  assert.match(hard, /Ninja Party Plus/);
  assert.match(hard, /inactive/);
  assert.match(hard, /11:00/);
});

test('slot hold, details, sandbox pay, then one RSVP page for that start', async () => {
  const store = createMemoryStore(slots());
  const held = holdPartySlot(store, { slotId: 'sl-sat', hostName: 'Jordan Sample', hostEmail: 'jordan.sample@example.test', hostPhone: '5550100100' });
  assert.equal(held.state, 'booked');
  assert.equal(store.slots.find(row => row.id === 'sl-sat')?.status, 'held');
  assert.equal(store.slots.find(row => row.id === 'sl-sun')?.status, 'open');
  assert.equal(held.messages.length, 0);
  savePartyDetails(store, held.bookingKey, details());
  await assert.rejects(() => payAndOpenRsvp(store, { AUTHORIZENET_LIVE: '1' }, held.bookingKey, { opaqueData: TOKEN }, { secret: SECRET }), (err: unknown) => err instanceof CrmError && err.code === 'live_disabled');
  const opened = await paid(store, held.bookingKey);
  assert.deepEqual(opened.states, ['open', 'booked', 'paid', 'rsvp_open']);
  assert.equal(opened.booking.state, 'rsvp_open');
  assert.equal(opened.booking.paymentStatus, 'paid');
  assert.equal(opened.booking.charged, false);
  assert.equal(store.slots.find(row => row.id === 'sl-sat')?.status, 'closed');
  assert.equal(store.slots.find(row => row.id === 'sl-fri')?.status, 'open');
  assert.match(opened.booking.sandboxTxnId, /^sbx_/);
  const page = publicRsvpPage(store, opened.booking.slug);
  assert.equal(page.title, "Riley's Birthday Party");
  assert.equal(page.headline, "Celebrate Riley's Birthday at Go Ninja!");
  assert.equal(page.priceLabel, 'Free');
  assert.equal(page.capacity, 25);
  assert.equal(page.age, '8');
  assert.match(page.when, /10:45 AM/);
  assert.equal(page.schoolName.includes('Verona'), true);
  assert.equal(JSON.stringify(page).includes(CALL), false);
  assert.equal(JSON.stringify(page).includes(TEXT), false);
});

test('details require email, first name, and age, and do not send a name-chase note', () => {
  const store = createMemoryStore(slots());
  const held = holdPartySlot(store, { slotId: 'sl-fri', hostName: 'Jordan Sample', hostEmail: 'jordan.sample@example.test', hostPhone: '5550100100' });
  assert.throws(() => savePartyDetails(store, held.bookingKey, { childAge: '8' }), (err: unknown) => err instanceof CrmError && err.code === 'bad_name');
  savePartyDetails(store, held.bookingKey, { childFirst: 'Riley', childAge: '8', guestCount: 10 });
  assert.equal(held.childLast, 'Sample');
  assert.equal(held.messages.some(row => /what.s the child/i.test(row.text)), false);
  assert.throws(() => readHostless(), (err: unknown) => err instanceof CrmError);
  function readHostless() {
    holdPartySlot(store, { slotId: 'sl-sun', hostName: 'Jordan', hostEmail: 'jordan.sample@example.test', hostPhone: '5550100100' });
  }
});

test('TinyURL falls back with no token, dedupes the alias, and does not follow a child rename', async () => {
  let calls = 0;
  const client: TinyUrlClient = {
    async create() { calls += 1; return { ok: false, reason: 'failed' }; },
    async resolve() { calls += 1; return { ok: false, reason: 'failed' }; },
  };
  const off = await assignPartyShortLink({
    publicUrl: 'https://goninja.net/events/rileysample',
    hostLast: 'Sample',
    partyDate: '2027-05-15',
    locationId: 'goninjaV',
    taken: new Set(),
  });
  assert.equal(off.fetched, false);
  assert.equal(off.status, 'fallback');
  assert.equal(off.shareUrl, 'https://goninja.net/events/rileysample');
  assert.equal(off.alias, 'sample0515');
  assert.equal(calls, 0);

  const disabledClient = createTinyUrlClient({}, (async () => { calls += 1; return { ok: false, status: 0, json: async () => ({}) }; }) as never);
  const disabled = await disabledClient.create({ url: 'https://goninja.net/events/x', domain: 'goninja.live', alias: 'x' });
  assert.equal(disabled.ok, false);
  if (!disabled.ok) assert.equal(disabled.reason, 'disabled');
  assert.equal(calls, 0);

  const taken = new Set(['sample0515']);
  assert.equal(choosePartyAlias('Sample', '2027-05-15', 'goninjaW', taken), 'sample0515w');
  taken.add('sample0515w');
  assert.equal(choosePartyAlias('Sample', '2027-05-15', 'goninjaW', taken), 'sample0515w2');
  assert.equal(choosePartyAlias('Sample', '2027-05-15', 'goninjaV', new Set(['sample0515'])), 'sample0515v');

  const store = createMemoryStore(slots());
  const held = holdPartySlot(store, { slotId: 'sl-sat', hostName: 'Jordan Sample', hostEmail: 'jordan.sample@example.test', hostPhone: '5550100100' });
  savePartyDetails(store, held.bookingKey, details());
  const opened = await paid(store, held.bookingKey, client);
  assert.equal(opened.booking.shortStatus, 'fallback');
  assert.equal(opened.shareUrl.startsWith('https://goninja.net/events/'), true);
  assert.equal(opened.shareUrl.includes('/v1/'), false);
  const frozen = opened.booking.shortAlias;
  editChildName(store, held.bookingKey, 'Quinn');
  assert.equal(opened.booking.shortAlias, frozen);
  assert.equal(opened.booking.childFirst, 'Quinn');

  const ok: TinyUrlClient = {
    async create(input) {
      return { ok: true, tinyUrl: 'https://goninja.live/' + input.alias, alias: input.alias };
    },
    async resolve(input) {
      return { ok: true, url: 'https://goninja.net/events/rileysample' };
    },
  };
  const store2 = createMemoryStore(slots());
  const held2 = holdPartySlot(store2, { slotId: 'sl-wau', hostName: 'Jordan Sample', hostEmail: 'jordan.sample@example.test', hostPhone: '5550100100' });
  savePartyDetails(store2, held2.bookingKey, details());
  const verified = await paid(store2, held2.bookingKey, {
    async create(input) { return { ok: true, tinyUrl: 'https://goninja.live/' + input.alias, alias: input.alias }; },
    async resolve() { return { ok: true, url: 'https://goninja.net/events/' + held2.childFirst.toLowerCase() + held2.childLast.toLowerCase() }; },
  });
  assert.equal(verified.booking.shortStatus, 'verified');
  assert.match(verified.shareUrl, /^https:\/\/goninja\.live\/sample0516$/);
  assert.equal(ok.create.length, 1);
});

test('confirmation, reminders, and thank-you are templates and stay unsent', async () => {
  const store = createMemoryStore(slots());
  const held = holdPartySlot(store, { slotId: 'sl-sat', hostName: 'Jordan Sample', hostEmail: 'jordan.sample@example.test', hostPhone: '5550100100' });
  savePartyDetails(store, held.bookingKey, details());
  const opened = await paid(store, held.bookingKey);
  const mail = opened.booking.messages[0];
  assert.equal(mail.kind, 'confirmation');
  assert.equal(mail.sent, false);
  assert.equal(mail.enabled, false);
  assert.equal(mail.text.includes(opened.shareUrl), true);
  assert.equal(mail.text.includes('/party-host/'), true);
  assert.match(mail.text, /Frank H Street|Clarity Street/);
  assert.match(mail.text, /Riley's Birthday Party/);
  assert.match(mail.text, /10:45 AM/);
  assert.match(mail.text, new RegExp(TIP_LINE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(mail.text, /25 spots/);
  assert.match(mail.text, /picnic tables/);
  assert.match(mail.text, /striped Go Ninja zone/);
  assert.match(mail.text, /What's Included/);
  assert.match(mail.text, /Birthday Ninja Perks/);
  assert.match(mail.text, /20% discount on Go Ninja merchandise/);
  assert.equal(mail.text.includes('https://drive.google.com/file/d/1JPCpdfl21qi1rNHj__8EYjV3h9IHda1M/view?usp=drivesdk'), true);
  assert.match(mail.text, /do not arrive more than 5 minutes before the party starts/);
  assert.equal(mail.text.includes('come back to this page'), false);
  assert.match(mail.text, /\nhttps?:\/\/[^\n]+\n/);
  assert.equal(mail.text.includes('/v1/'), false);
  assert.equal(PHONE_LINK.test(mail.text), false);
  assert.equal(messagesEnabled({}), false);
  assert.equal(messagesEnabled({ PARTY_MESSAGES: '1', EMAIL_DELIVERY_ENABLED: '1' }), true);
  assert.equal(slackEnabled({}), false);
  assert.equal(opened.booking.slack[0].sent, false);
  assert.equal(opened.booking.slack[0].text.includes('@'), false);
  assert.match(opened.booking.slack[0].text, /New paid party/);
  assert.match(opened.booking.slack[0].text, /\$279/);
  assert.match(opened.booking.slack[0].text, /\$287\.39 with card fee/);
  assert.match(opened.booking.slack[0].text, /Riley's Birthday Party/);
  assert.equal(opened.booking.slack[0].text.includes('$279.00'), false);
  assert.equal(duePartyMessages('2027-05-16', '10:45', [], new Date('2027-05-09T16:00:00.000Z')).includes('reminder_7d'), true);
  assert.equal(duePartyMessages('2027-05-16', '10:45', [], new Date('2027-05-15T16:00:00.000Z')).includes('reminder_1d'), true);
  assert.equal(duePartyMessages('2027-05-16', '10:45', [], new Date('2027-05-16T16:00:00.000Z')).includes('thank_you'), true);
});

test('Slack closeout names both twins and the base package price', async () => {
  assert.equal(birthdayChildLabel('Riley', 'Quinn'), 'Riley and Quinn');
  assert.equal(goninjaPartyTitle(birthdayChildLabel('Riley', 'Quinn'), 'Sample'), "Riley and Quinn's Birthday Party");
  const store = createMemoryStore(slots());
  const held = holdPartySlot(store, { slotId: 'sl-wau', hostName: 'Jordan Sample', hostEmail: 'jordan.sample@example.test', hostPhone: ['555', '010', '0100'].join('') });
  savePartyDetails(store, held.bookingKey, { ...details(), twinFirst: 'Quinn', twinAge: '8' });
  const opened = await paid(store, held.bookingKey);
  const slack = opened.booking.slack[0].text;
  assert.match(slack, /Riley and Quinn's Birthday Party/);
  assert.match(slack, /\$299/);
  assert.match(slack, /\$307\.97 with card fee/);
  assert.equal(slack.includes("Riley's Birthday Party"), false);
  assert.equal(opened.booking.messages[0].text.includes("Riley and Quinn's Birthday Party"), true);
});

test('RSVP requires a waiver per child, toddlers do not count, and guests stay leads', async () => {
  const store = createMemoryStore(slots());
  const held = holdPartySlot(store, { slotId: 'sl-sat', hostName: 'Jordan Sample', hostEmail: 'jordan.sample@example.test', hostPhone: '5550100100' });
  savePartyDetails(store, held.bookingKey, details());
  const opened = await paid(store, held.bookingKey);
  assert.throws(() => submitGuestRsvp(store, opened.booking.slug, {
    parentName: 'Alex Sample',
    email: 'alex.sample@example.test',
    children: [{ name: 'Quinn Sample', age: '7', waiverAccepted: false, signerName: 'Alex Sample' }],
  }), (err: unknown) => err instanceof CrmError && err.code === 'waiver_required');
  const saved = submitGuestRsvp(store, opened.booking.slug, {
    parentName: 'Alex Sample',
    email: 'alex.sample@example.test',
    children: [
      { name: 'Quinn Sample', age: '7', waiverAccepted: true, signerName: 'Alex Sample' },
      { name: 'Lane Sample', age: '2', role: 'toddler' },
    ],
  });
  assert.equal(saved.guests[0].waiverSigned, true);
  assert.equal(saved.guests[0].countsTowardCap, true);
  assert.equal(saved.guests[1].countsTowardCap, false);
  assert.equal(saved.guests[1].waiverSigned, false);
  assert.equal(saved.message.kind, 'rsvp_guest');
  assert.equal(saved.message.sent, false);
  assert.equal(saved.message.subject, "You are on the list for Riley's Birthday Party");
  assert.equal(saved.message.to, 'alex.sample@example.test');
  const lead = store.leads.find(row => row.id === saved.leadId);
  assert.equal(lead?.source, 'party_guest');
  assert.equal(lead?.member, false);
  assert.throws(() => submitGuestRsvp(store, opened.booking.slug, {
    parentName: 'Alex Sample',
    email: 'alex.sample@example.test',
    children: [{ name: 'Adult Sample', age: '30', role: 'adult' as 'participant' }],
  }), (err: unknown) => err instanceof CrmError && err.code === 'adults_skip');
  const page = publicRsvpPage(store, opened.booking.slug);
  assert.equal(page.spotsLeft, 23);
  assert.equal(page.smsConsent.includes('Go Ninja Verona'), true);
  assert.equal(page.smsConsent.includes('LVLUP Martial Arts'), false);
  assert.equal(smsConsentCopy('goninjaW').includes('Go Ninja Waunakee'), true);
  assert.throws(() => smsConsentCopy('verona'), (err: unknown) => err instanceof CrmError);
});

test('host token is separate from the RSVP link and shows waiver headcount', async () => {
  const store = createMemoryStore(slots());
  const held = holdPartySlot(store, { slotId: 'sl-sat', hostName: 'Jordan Sample', hostEmail: 'jordan.sample@example.test', hostPhone: '5550100100' });
  savePartyDetails(store, held.bookingKey, details());
  const opened = await paid(store, held.bookingKey);
  submitGuestRsvp(store, opened.booking.slug, {
    parentName: 'Alex Sample',
    email: 'alex.sample@example.test',
    childName: 'Quinn Sample',
    childAge: '7',
    waiverAccepted: true,
    signerName: 'Alex Sample',
  });
  assert.notEqual(opened.booking.hostToken, opened.booking.slug);
  assert.equal(opened.booking.hostToken.includes(opened.booking.slug), false);
  assert.throws(() => readPartyHostToken(opened.booking.slug, SECRET), (err: unknown) => err instanceof CrmError && err.status === 401);
  const { hostPartySnapshot } = await import('../src/party-flow.ts');
  const host = hostPartySnapshot(store, opened.booking.hostToken, SECRET, new Date('2027-05-15T14:00:00.000Z'));
  assert.equal(host.headcount, 2);
  assert.equal(host.capacity, 25);
  assert.equal(host.guests.some(row => row.childFirst === 'Quinn' && row.waiver === 'signed'), true);
  assert.equal(JSON.stringify(host).includes('example.test'), false);
  assert.equal(JSON.stringify(host).includes(CALL), false);
  const forged = signPartyHostToken('pb_other', SECRET);
  assert.throws(() => hostPartySnapshot(store, forged, SECRET), (err: unknown) => err instanceof CrmError && err.status === 404);
});

test('tips stay hidden until the party starts, then post as their own staff row', async () => {
  const store = createMemoryStore(slots());
  const held = holdPartySlot(store, { slotId: 'sl-sat', hostName: 'Jordan Sample', hostEmail: 'jordan.sample@example.test', hostPhone: '5550100100' });
  savePartyDetails(store, held.bookingKey, details());
  const opened = await paid(store, held.bookingKey);
  assignPartyStaff(store, held.bookingKey, 'Drew Coach', 'staff_drew');
  const before = new Date('2027-05-15T15:00:00.000Z');
  assert.equal(partyHasStarted('2027-05-15', '10:45', before), false);
  const { hostPartySnapshot } = await import('../src/party-flow.ts');
  assert.equal(hostPartySnapshot(store, opened.booking.hostToken, SECRET, before).tip.available, false);
  assert.throws(() => addPartyTip(store, opened.booking.hostToken, SECRET, { percent: 15, opaqueData: TOKEN }, before), (err: unknown) => err instanceof CrmError && err.code === 'tip_too_early');
  const after = new Date('2027-05-15T16:00:00.000Z');
  const tip = addPartyTip(store, opened.booking.hostToken, SECRET, { percent: 15, opaqueData: TOKEN }, after);
  assert.equal(tip.amountCents, Math.round(27900 * 0.15));
  assert.equal(tip.staffName, 'Drew Coach');
  assert.equal(tip.staffId, 'staff_drew');
  assert.equal(tip.charged, false);
  assert.notEqual(tip.sandboxTxnId, opened.booking.sandboxTxnId);
  const custom = addPartyTip(store, opened.booking.hostToken, SECRET, { amountCents: 2000, opaqueData: TOKEN }, after);
  assert.equal(custom.percent, null);
  assert.equal(opened.booking.quote?.packageCents, 27900);
  assert.equal(hostPartySnapshot(store, opened.booking.hostToken, SECRET, after).tip.thanked, true);
  const sheet = staffRoster(store, 'goninjaV', '2027-05-15');
  assert.equal(sheet.parties[0].assignedStaffName, 'Drew Coach');
  assert.equal(sheet.parties[0].rsvpCount, 1);
  assert.equal(sheet.parties[0].paidCents, opened.booking.quote?.totalCents);
  assert.equal(printableHeadcount(sheet).includes('Drew Coach'), true);
  assert.equal(PHONE_LINK.test(printableHeadcount(sheet)), false);
});

test('reschedule and cancel wait for staff and do not refund', async () => {
  const store = createMemoryStore(slots());
  const held = holdPartySlot(store, { slotId: 'sl-sat', hostName: 'Jordan Sample', hostEmail: 'jordan.sample@example.test', hostPhone: '5550100100' });
  savePartyDetails(store, held.bookingKey, details());
  const opened = await paid(store, held.bookingKey);
  const rule = partyRefundRule();
  assert.equal(rule.mode, 'staff_approval');
  assert.equal(rule.automaticRefund, false);
  const change = requestPartyChange(store, opened.booking.hostToken, SECRET, { kind: 'reschedule', slotId: 'sl-sun' });
  assert.equal(change.status, 'pending');
  assert.equal(change.automaticRefund, false);
  assert.equal(store.slots.find(row => row.id === 'sl-sun')?.status, 'open');
  assert.equal(store.slots.find(row => row.id === 'sl-sat')?.status, 'closed');
  const cancel = requestPartyChange(store, opened.booking.hostToken, SECRET, { kind: 'cancel' });
  assert.equal(cancel.kind, 'cancel');
  assert.equal(opened.booking.paymentStatus, 'paid');
  assert.equal(goninjaPartyTitle('', 'Sample'), 'Sample Family Birthday Party');
  assert.throws(() => chargePartySandbox({ AUTHORIZENET_MODE: 'live', AUTHORIZENET_LIVE: '1' }, 100, 'x', 'sandbox-token-sample'), (err: unknown) => err instanceof CrmError);
});
