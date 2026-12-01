import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signToken } from '../src/auth.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { acceptPartyWaiver, requiredPartyWaivers } from '../src/party-waiver.ts';
import {
  bookParty,
  cancelRsvp,
  changeRsvp,
  guestCapacityFor,
  hostPartyView,
  hostWindow,
  partyCopy,
  partyLeadPreview,
  partySlug,
  publicPartyPage,
  reminderMessage,
  sampleParties,
  spotsLeft,
  staffPartyDetail,
  submitRsvp,
  type PartyBooking,
} from '../src/parties.ts';

const root = dirname(fileURLToPath(import.meta.url));
const SECRET = 'party-rsvp-test-secret';
const NOW = new Date('2026-12-01T18:00:00.000Z');

function flags(extra: Partial<CrmWorkerEnv> = {}): CrmWorkerEnv {
  return {
    AUTHORIZENET_MODE: 'sandbox',
    BILLING_CHARGES_ENABLED: '0',
    EVENT_PUBLIC_BOOKING_ENABLED: '0',
    PARTY_RSVP_ENABLED: '0',
    PARTY_HOST_VIEW_DAYS: '7',
    CRM_ALLOW_LOCAL_TOKENS: '1',
    CRM_TOKEN_SECRET: SECRET,
    ...extra,
  };
}

function staffToken() {
  return signToken({
    role: 'staff',
    email: 'desk.sample@example.test',
    locationIds: ['goninjaW', 'waunakee', 'eastmad', 'verona', 'deforest', 'goninjaV'],
    familyIds: [],
    memberId: null,
    canFinance: false,
  }, SECRET);
}

async function call(path: string, init: { method?: string; token?: string; body?: unknown } = {}) {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method: init.method || 'GET',
    headers: {
      ...(init.token ? { authorization: 'Bearer ' + init.token } : {}),
      'content-type': 'application/json',
    },
    body: init.body == null ? undefined : JSON.stringify(init.body),
  }), flags(), undefined, { pool: null });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : {}, text };
}

function bySlug(slug: string, now = NOW): PartyBooking {
  const row = sampleParties(now).find(item => item.slug === slug);
  assert.ok(row);
  return row;
}

test('a booking opens a free RSVP page on the event slug', () => {
  assert.equal(partySlug('Avery', 'Sample'), 'averysample');
  assert.equal(guestCapacityFor('ninja-plus'), 25);
  assert.equal(guestCapacityFor('ninja'), 12);
  assert.equal(guestCapacityFor('lvlup'), 16);
  const taken = new Map<string, string>([['averysample', 'party-avery']]);
  const booked = bookParty({
    locationId: 'goninjaW',
    date: '2027-03-06',
    time: '11:00',
    packageId: 'ninja',
    hostName: 'Jordan Sample',
    hostEmail: 'jordan.sample@example.test',
    childName: 'Avery Sample',
    childAge: '8',
    hostMemberId: 'avery',
  }, taken, NOW);
  assert.equal(booked.slug, 'averysample-2');
  assert.equal(booked.publicUrl, 'https://goninja.net/events/averysample-2');
  assert.equal(booked.guestCapacity, 12);
  assert.equal(booked.brand, 'goninja');
  assert.ok(booked.hostToken.length >= 20);
  assert.equal(booked.hostToken.includes(booked.slug), false);
  assert.equal(booked.hostUrl, 'https://goninja.net/party-host/' + booked.hostToken);
  assert.equal(booked.guests.length, 0);
  const copy = partyCopy(booked);
  assert.equal(copy.title, 'RSVP for Avery Sample Birthday Party');
  assert.equal(copy.headline, "Celebrate Avery's Birthday at Go Ninja!");
  assert.match(copy.ask, /each child taking part/);
  assert.match(copy.bring, /Grip socks are sold on-site/);
  const lvlup = partyCopy({ brand: 'lvlup', childFirst: 'Riley', childLast: 'Sample' });
  assert.equal(lvlup.headline, "Celebrate Riley's Birthday at LVLUP!");
  assert.match(lvlup.ask, /each attendee participating in the party/);
  assert.match(lvlup.bring, /comfortable clothing/);
});

test('guest RSVP shows spots left, takes no payment, and can change or cancel', () => {
  const avery = bySlug('averysample');
  const page = publicPartyPage(avery, NOW);
  assert.equal(page.priceLabel, 'Included');
  assert.equal(page.spotsLeft, 9);
  assert.equal(page.capacity, 12);
  assert.equal(page.window, 'open');
  assert.equal(page.waiver.mode, 'sign');
  assert.equal(page.waiver.source, 'requiredWaivers');
  assert.equal(page.waiver.documentCode, 'birthday_waiver_guest');
  assert.equal(page.waiver.templateCode, 'party_guest');
  assert.equal(page.waiver.versionId, 'party_guest-v1');
  const saved = submitRsvp(avery, {
    childName: 'Noah Sample',
    childAge: '8',
    parentName: 'Alex Sample',
    email: 'alex.sample@example.test',
    allergyNote: 'peanuts',
    waiverAccepted: true,
    signerName: 'Alex Sample',
  }, NOW);
  assert.equal(saved.status, 'rsvp');
  assert.equal(saved.guest.waiverAccepted, true);
  assert.equal(spotsLeft({ guestCapacity: avery.guestCapacity, guests: saved.guests }), 8);
  const changed = changeRsvp({ ...avery, guests: saved.guests }, saved.guest.token, {
    childName: 'Noah Sample',
    childAge: '9',
    allergyNote: '',
  }, NOW);
  assert.equal(changed.guest.age, '9');
  assert.equal(changed.guest.allergyNote, '');
  const cancelled = cancelRsvp({ ...avery, guests: changed.guests }, saved.guest.token, NOW);
  assert.equal(cancelled.guest.status, 'cancelled');
  assert.equal(cancelled.sent, false);
  assert.throws(() => changeRsvp(avery, 'missing-token', { childAge: '8' }, NOW), (err: { code?: string }) => err.code === 'not_found');
});

test('a full party waitlists or asks the guest to contact the host', () => {
  const morgan = bySlug('morgansample');
  assert.equal(spotsLeft(morgan), 0);
  const waiting = submitRsvp(morgan, {
    childName: 'Noah Sample',
    childAge: '7',
    parentName: 'Alex Sample',
    email: 'alex.sample@example.test',
    waiverAccepted: true,
    signerName: 'Alex Sample',
  }, NOW);
  assert.equal(waiting.status, 'waitlist');
  const eden = bySlug('edensample');
  assert.equal(publicPartyPage(eden, NOW).fullMessage, 'This party is full. Contact the host to ask about a spot.');
  assert.throws(() => submitRsvp(eden, {
    childName: 'Noah Sample',
    childAge: '9',
    parentName: 'Alex Sample',
    email: 'alex.sample@example.test',
    waiverAccepted: true,
    signerName: 'Alex Sample',
  }, NOW), (err: { code?: string }) => err.code === 'party_full');
  const promoted = cancelRsvp(morgan, morgan.guests[0].token, NOW);
  assert.equal(promoted.promotedId, '');
  const withWait = cancelRsvp({ ...morgan, guests: waiting.guests }, morgan.guests[0].token, NOW);
  assert.equal(withWait.promotedId, waiting.guest.id);
});

test('the host list hides parent contacts and expires after the configured window', () => {
  const avery = bySlug('averysample');
  const host = hostPartyView(avery, NOW);
  assert.equal(host.window, 'open');
  assert.equal(host.readOnly, false);
  assert.equal(host.totals.rsvped, 3);
  assert.equal(host.totals.capacity, 12);
  assert.equal(host.totals.waiversMissing, 1);
  assert.equal(host.shareUrl, 'https://goninja.net/events/averysample');
  assert.equal(host.qrText, host.shareUrl);
  assert.equal(host.shareUrl.includes(avery.hostToken), false);
  const quinn = host.guests.find(row => row.childLabel === 'Quinn S.');
  assert.ok(quinn);
  assert.equal(quinn.waiver, 'missing');
  assert.equal(quinn.allergy, true);
  assert.equal(JSON.stringify(host).includes('example.test'), false);
  assert.equal(JSON.stringify(host).includes('peanuts'), false);
  assert.equal(JSON.stringify(host).includes('Casey Sample'), false);
  assert.equal(/sms:|tel:/.test(host.reminder), false);
  assert.match(host.reminder, /averysample/);
  const parker = bySlug('parkersample');
  assert.equal(hostWindow(parker, NOW), 'open');
  assert.equal(hostWindow(parker, new Date('2026-12-01T21:30:00.000Z')), 'readonly');
  assert.equal(hostWindow(parker, new Date('2026-12-08T21:29:00.000Z')), 'readonly');
  assert.equal(hostWindow(parker, new Date('2026-12-08T21:30:00.000Z')), 'expired');
  assert.equal(hostWindow(parker, new Date('2026-12-02T21:30:00.000Z'), 1), 'expired');
  const cameron = bySlug('cameronsample');
  assert.equal(hostPartyView(cameron, NOW).readOnly, true);
  assert.throws(() => hostPartyView(bySlug('drewsample'), NOW), (err: { code?: string }) => err.code === 'host_link_expired');
  assert.throws(() => submitRsvp(cameron, {
    childName: 'Noah Sample', childAge: '8', parentName: 'Alex Sample', email: 'alex.sample@example.test', waiverAccepted: true, signerName: 'Alex Sample',
  }, NOW), (err: { code?: string }) => err.code === 'rsvp_closed');
});

test('staff see contacts and a lead preview that does not send', () => {
  const avery = bySlug('averysample');
  const detail = staffPartyDetail(avery, NOW);
  const quinn = detail.guests.find(row => row.childFirst === 'Quinn');
  assert.ok(quinn);
  assert.equal(quinn.parentEmail, 'casey.sample@example.test');
  assert.equal(quinn.allergyNote, 'peanuts');
  assert.equal(detail.sheets.checkIn.some(row => row.childName === 'Quinn Sample'), true);
  assert.equal(detail.sheets.sent, false);
  const leads = partyLeadPreview(avery);
  assert.equal(leads.workflow, 'lead_party_guest');
  assert.equal(leads.tag, 'party_guest');
  assert.equal(leads.sent, false);
  assert.equal(leads.persisted, false);
  assert.equal(leads.delivery, 'not_sent');
  assert.equal(leads.guests.length, 3);
});

test('party host and guest waivers come from the shared signer', () => {
  const guest = requiredPartyWaivers({ audience: 'guest', brand: 'goninja', locationId: 'goninjaW', partyId: 'party-avery' });
  assert.equal(guest.length, 1);
  assert.equal(guest[0].documentCode, 'birthday_waiver_guest');
  assert.equal(guest[0].templateCode, 'party_guest');
  assert.equal(guest[0].mode, 'sign');
  assert.equal(guest[0].source, 'requiredWaivers');
  const host = requiredPartyWaivers({ audience: 'host', brand: 'goninja', locationId: 'goninjaV', partyId: 'party-avery' });
  assert.equal(host[0].documentCode, 'birthday_waiver_host');
  assert.equal(host[0].templateCode, 'goninja_membership');
  const lvlupHost = requiredPartyWaivers({ audience: 'host', brand: 'lvlup', locationId: 'waunakee', partyId: 'party-riley' });
  assert.equal(lvlupHost[0].templateCode, 'lvlup_membership');
  const signed = acceptPartyWaiver({ audience: 'guest', brand: 'goninja', locationId: 'goninjaW', partyId: 'party-avery' }, {
    signerName: 'Alex Sample',
    accepted: true,
    childName: 'Noah Sample',
    childAge: '8',
  });
  assert.equal(signed.accepted, true);
  assert.equal(signed.versionId, 'party_guest-v1');
  assert.equal(signed.documentHash.length, 64);
  assert.equal(signed.source, 'requiredWaivers');
  assert.throws(() => acceptPartyWaiver({ audience: 'guest', brand: 'goninja', locationId: 'goninjaW', partyId: 'party-avery' }, {
    signerName: 'Alex Sample',
    accepted: true,
    childName: 'Noah Sample',
    childAge: '8',
    method: 'drawn',
    points: [[1, 1], [2, 2]],
  }), (err: { code?: string }) => err.code === 'waiver_required');
  const drawn = acceptPartyWaiver({ audience: 'guest', brand: 'goninja', locationId: 'goninjaW', partyId: 'party-avery' }, {
    signerName: 'Alex Sample',
    accepted: true,
    childName: 'Noah Sample',
    childAge: '8',
    method: 'drawn',
    points: [[8, 20], [12, 24], [18, 30], [24, 28], [30, 22], [36, 18], [40, 26], [46, 34]],
  });
  assert.match(drawn.signatureImage, /^<svg/);
  assert.throws(() => acceptPartyWaiver({ audience: 'guest', brand: 'lvlup', locationId: 'waunakee' }, { signerName: 'Alex Sample', accepted: false }), (err: { code?: string }) => err.code === 'waiver_required');
});

test('public and staff routes stay dry-run without a database', async () => {
  const page = await call('/v1/public/parties/averysample');
  assert.equal(page.status, 200);
  assert.equal(page.json.party.headline, "Celebrate Avery's Birthday at Go Ninja!");
  assert.equal(page.json.party.publicUrl, 'https://goninja.net/events/averysample');
  assert.equal(page.json.enabled, false);
  assert.equal(page.json.persisted, false);
  assert.equal(page.json.charged, false);
  assert.equal(page.json.sent, false);
  assert.equal(JSON.stringify(page.json).includes('example.test'), false);

  const phone = await call('/v1/public/parties/averysample/rsvp', {
    method: 'POST',
    body: { phone: '555-0100', childName: 'Noah Sample', childAge: '8', parentName: 'Alex Sample', email: 'alex.sample@example.test', waiverAccepted: true, signerName: 'Alex Sample' },
  });
  assert.equal(phone.status, 400);
  assert.equal(phone.json.error.code, 'phone_not_accepted');

  const card = await call('/v1/public/parties/averysample/rsvp', {
    method: 'POST',
    body: { childName: 'Noah Sample', childAge: '8', parentName: 'Alex Sample', email: 'alex.sample@example.test', waiverAccepted: true, signerName: 'Alex Sample', opaqueData: { dataValue: 'sandbox' } },
  });
  assert.equal(card.status, 400);
  assert.equal(card.json.error.code, 'payment_not_accepted');

  const booked = await call('/v1/public/parties', {
    method: 'POST',
    body: {
      locationId: 'waunakee',
      date: '2027-03-13',
      time: '13:30',
      packageId: 'lvlup-plus',
      hostName: 'Jordan Sample',
      hostEmail: 'jordan.sample@example.test',
      childName: 'Riley Sample',
      childAge: '10',
    },
  });
  assert.equal(booked.status, 200);
  assert.equal(booked.json.persisted, false);
  assert.equal(booked.json.charged, false);
  assert.equal(booked.json.booking.guestCapacity, 25);
  assert.equal(booked.json.booking.publicUrl, 'https://lvlupma.com/events/rileysample-2');
  const missing = await call('/v1/public/parties/' + booked.json.booking.slug);
  assert.equal(missing.status, 404);

  const host = await call('/v1/public/party-host/samplehostavery8c2f19ab6d704e31aa');
  assert.equal(host.status, 200);
  assert.equal(host.json.host.totals.waiversMissing, 1);
  assert.equal(JSON.stringify(host.json).includes('example.test'), false);
  assert.equal(JSON.stringify(host.json).includes('peanuts'), false);

  const expired = await call('/v1/public/party-host/samplehostdrew9c15f70d44a2861be');
  assert.equal(expired.status, 410);
  assert.equal(expired.json.error.code, 'host_link_expired');

  const token = staffToken();
  const list = await call('/v1/parties/rsvp', { token });
  assert.equal(list.status, 200);
  assert.equal(list.json.persisted, false);
  assert.equal(list.json.today.some((row: { slug: string }) => row.slug === 'parkersample'), true);
  assert.equal(list.json.upcoming.some((row: { slug: string }) => row.slug === 'averysample'), true);
  assert.equal(list.json.recent.some((row: { slug: string }) => row.slug === 'cameronsample'), true);
  assert.equal(list.json.today.concat(list.json.upcoming, list.json.recent).some((row: { slug: string }) => row.slug === 'drewsample'), false);

  const detail = await call('/v1/parties/rsvp/party-avery', { token });
  assert.equal(detail.json.party.guests.some((row: { parentEmail: string }) => row.parentEmail === 'casey.sample@example.test'), true);
  const leads = await call('/v1/parties/rsvp/party-avery/leads', { method: 'POST', token, body: {} });
  assert.equal(leads.json.sent, false);
  assert.equal(leads.json.delivery, 'not_sent');

  const guest = await call('/v1/parties/rsvp', { token: signToken({
    role: 'guardian', email: 'jordan.sample@example.test', locationIds: [], familyIds: ['fam'], memberId: null, canFinance: false,
  }, SECRET) });
  assert.equal(guest.status, 403);

  const health = await call('/v1/health');
  assert.equal(health.json.partyRsvpFlag, '0');
  assert.equal(health.json.charges, false);
});

test('the preview host list matches the catalog and hides parent contacts', async () => {
  await import(new URL('../ui/parties.js', import.meta.url).href);
  const ui = (globalThis as unknown as {
    CrmParties: {
      sampleParties: (now: Date) => Array<{ id: string; slug: string; guestCapacity: number; guests: unknown[] }>;
      findSlug: (slug: string, now: Date) => { slug: string; publicUrl: string };
      hostHtml: (party: unknown, opts: { now: Date }) => string;
      staffDetailHtml: (party: unknown, opts: { leadsOpen: boolean }) => string;
      partyCopy: (party: { brand: string; childFirst: string; childLast: string }) => { headline: string; title: string };
      waiverStep: (audience: string) => { source: string; mode: string };
    };
  }).CrmParties;
  const ts = sampleParties(NOW).map(row => row.id + ':' + row.slug + ':' + row.guestCapacity + ':' + row.guests.length);
  const js = ui.sampleParties(NOW).map(row => row.id + ':' + row.slug + ':' + row.guestCapacity + ':' + row.guests.length);
  assert.deepEqual(js, ts);
  const avery = ui.findSlug('averysample', NOW);
  assert.equal(ui.partyCopy(avery as never).title, 'RSVP for Avery Sample Birthday Party');
  assert.equal(ui.partyCopy(avery as never).headline, "Celebrate Avery's Birthday at Go Ninja!");
  assert.equal(ui.waiverStep('guest').source, 'requiredWaivers');
  assert.equal(ui.waiverStep('guest').mode, 'sign');
  const host = ui.hostHtml(avery, { now: NOW });
  assert.match(host, /Quinn S\./);
  assert.match(host, /Allergy noted/);
  assert.match(host, /https:\/\/goninja\.net\/events\/averysample/);
  assert.equal(host.includes('example.test'), false);
  assert.equal(host.includes('peanuts'), false);
  assert.equal(host.includes('Casey Sample'), false);
  assert.equal(/sms:|tel:/.test(host), false);
  const staff = ui.staffDetailHtml(avery, { leadsOpen: true });
  assert.match(staff, /casey\.sample@example\.test/);
  assert.match(staff, /not sent/);
  assert.equal(/sms:|tel:/.test(staff), false);
});

test('the migration is present and is not a live write', () => {
  const sql = readFileSync(join(root, '../migrations/026_party_rsvp.sql'), 'utf8');
  const copy = readFileSync(join(root, '../supabase/migrations/20261201000026_party_rsvp.sql'), 'utf8');
  for (const text of [sql, copy]) {
    assert.match(text, /Do not apply this file/);
    assert.match(text, /PARTY_RSVP_ENABLED stays 0/);
    assert.match(text, /guest_capacity integer not null default 25/);
    assert.match(text, /host_view_days integer not null default 7/);
    assert.match(text, /default_guest_capacity integer not null default 25/);
    assert.match(text, /enable row level security/);
    assert.equal(/create policy/i.test(text), false);
    assert.equal(/phone/i.test(text), true);
    assert.equal(/tel:/i.test(text), false);
    assert.equal(/anon/i.test(text), true);
  }
  assert.match(reminderMessage(bySlug('rileysample')), /comfortable clothing/);
  assert.match(reminderMessage(bySlug('averysample')), /each child taking part/);
});
