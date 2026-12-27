/**
 * Birthday party RSVP. Sample rows only.
 * PARTY_RSVP_ENABLED stays off. Nothing here writes a booking, charges a card, or sends a message.
 * The public page reuses the event slug host from event-links.ts.
 * The host list is a separate unguessable token.
 */
import { createHash, randomBytes } from 'node:crypto';
import { moneyReaches, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { assertEventSlug, chicagoToday, icsVevent, priceLabel, partyPageUrl, schoolLabel, uniqueEventSlug } from './event-links.ts';
import { acceptPartyWaiver, requiredPartyWaivers, type PartyWaiverContext } from './party-waiver.ts';
import { assertPublicWriteLimits, type PublicGuardEnv } from './public-guard.ts';
import type { Sql, SqlPool } from './query.ts';
import { findCardPayload } from './card-guard.ts';
import { isGoNinjaLocation } from './cross-brand-events.ts';
import {
  brandName,
  formatMoney,
  sendReceipt,
  type Brand,
  type ReceiptInfo,
  type Recipient,
  type TransactionalDeps,
  type TransactionalOutcome,
} from './transactional.ts';
import { noticeDepsFor, sendMemberNotice } from './member-notices.ts';

export type PartyBrand = 'lvlup' | 'goninja';
export type FullPolicy = 'waitlist' | 'contact_host';
export type HostWindow = 'open' | 'readonly' | 'expired';
export type RsvpStatus = 'rsvp' | 'waitlist' | 'cancelled';

export const DEFAULT_GUEST_CAPACITY = 25;
export const DEFAULT_HOST_VIEW_DAYS = 7;

const LOCATIONS = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'] as const;

export type PartyPackage = {
  id: string;
  brand: PartyBrand;
  name: string;
  guestCapacity: number | null;
};

export const PARTY_PACKAGES: PartyPackage[] = [
  { id: 'ninja', brand: 'goninja', name: 'Ninja party', guestCapacity: 12 },
  { id: 'ninja-plus', brand: 'goninja', name: 'Ninja party plus cake table', guestCapacity: null },
  { id: 'lvlup', brand: 'lvlup', name: 'Martial arts party', guestCapacity: 16 },
  { id: 'lvlup-plus', brand: 'lvlup', name: 'Martial arts party plus cake table', guestCapacity: null },
];

export type PartyGuest = {
  id: string;
  token: string;
  childFirst: string;
  childLast: string;
  age: string;
  parentName: string;
  parentEmail: string;
  allergyNote: string;
  status: RsvpStatus;
  waiverAccepted: boolean;
  waiverSigner: string;
  rsvpedAt: string;
};

export type PartyBooking = {
  id: string;
  brand: PartyBrand;
  locationId: string;
  date: string;
  time: string;
  packageId: string;
  packageName: string;
  guestCapacity: number;
  hostName: string;
  hostEmail: string;
  hostMemberId: string | null;
  childFirst: string;
  childLast: string;
  childAge: string;
  slug: string;
  publicUrl: string;
  hostToken: string;
  hostUrl: string;
  fullPolicy: FullPolicy;
  hostViewDays: number;
  sample: true;
  guests: PartyGuest[];
};

type PartyEnv = {
  PARTY_RSVP_ENABLED?: string;
  PARTY_HOST_VIEW_DAYS?: string;
} | null | undefined;

export function partyRsvpEnabled(env?: PartyEnv): boolean {
  return env?.PARTY_RSVP_ENABLED === '1';
}

export function brandForLocation(locationId: string): PartyBrand {
  return locationId === 'goninjaW' || locationId === 'goninjaV' ? 'goninja' : 'lvlup';
}

export function partySlug(first: string, last: string): string {
  const raw = (String(first || '') + String(last || '')).toLowerCase().replace(/[^a-z0-9]/g, '');
  return assertEventSlug(raw);
}

export function hostPartyUrl(brand: string, token: string): string {
  const host = brand === 'goninja' ? 'https://goninja.net' : 'https://lvlupma.com';
  return host + '/party-host/' + token;
}

export function newPartyToken(): string {
  return randomBytes(18).toString('base64url');
}

export function guestCapacityFor(packageId: string, override?: number | null): number {
  if (override != null && override !== ('' as unknown)) {
    const n = Math.round(Number(override));
    if (!Number.isFinite(n) || n < 1 || n > 200) {
      throw new CrmError(400, 'bad_capacity', 'Guest capacity has to be between 1 and 200.');
    }
    return n;
  }
  const pack = PARTY_PACKAGES.find(row => row.id === packageId);
  if (!pack) throw new CrmError(400, 'bad_package', 'Pick a party package.');
  return pack.guestCapacity ?? DEFAULT_GUEST_CAPACITY;
}

export function packageById(packageId: string): PartyPackage {
  const pack = PARTY_PACKAGES.find(row => row.id === packageId);
  if (!pack) throw new CrmError(400, 'bad_package', 'Pick a party package.');
  return pack;
}

function addIsoDays(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function onOrAfter(today: string, iso: string): string {
  let cursor = iso;
  while (cursor < today) cursor = addIsoDays(cursor, 7);
  return cursor;
}

export function chicagoClock(now = new Date()): { date: string; minutes: number } {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map(part => [part.type, part.value]));
  let hour = Number(parts.hour);
  if (hour === 24) hour = 0;
  return { date: parts.year + '-' + parts.month + '-' + parts.day, minutes: hour * 60 + Number(parts.minute) };
}

function minutesOf(hhmm: string): number {
  const bits = String(hhmm || '0:00').split(':');
  return Number(bits[0]) * 60 + Number(bits[1] || 0);
}

/** Negative before the start minute, zero at that minute, positive after. */
export function compareStart(now: Date, date: string, time: string): number {
  const clock = chicagoClock(now);
  if (clock.date < date) return -1;
  if (clock.date > date) return 1;
  const start = minutesOf(time);
  if (clock.minutes < start) return -1;
  if (clock.minutes > start) return 1;
  return 0;
}

export function hostViewDays(env: PartyEnv, partyDays?: number): number {
  if (partyDays != null && Number.isFinite(Number(partyDays))) {
    return Math.max(0, Math.min(60, Math.round(Number(partyDays))));
  }
  const raw = env?.PARTY_HOST_VIEW_DAYS;
  if (raw == null || raw === '') return DEFAULT_HOST_VIEW_DAYS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 60) return DEFAULT_HOST_VIEW_DAYS;
  return Math.round(n);
}

export function hostWindow(party: { date: string; time: string; hostViewDays?: number }, now = new Date(), days?: number): HostWindow {
  const span = days == null ? hostViewDays(null, party.hostViewDays) : days;
  if (compareStart(now, party.date, party.time) < 0) return 'open';
  const expire = addIsoDays(party.date, span);
  if (compareStart(now, expire, party.time) < 0) return 'readonly';
  return 'expired';
}

export function partyCopy(party: { brand: PartyBrand; childFirst: string; childLast: string }) {
  const place = party.brand === 'goninja' ? 'Go Ninja' : 'LVLUP';
  const full = party.childFirst + ' ' + party.childLast;
  const goninjaTitle = party.childFirst
    ? party.childFirst + "'s Birthday Party"
    : (party.childLast || 'Family') + ' Family Birthday Party';
  return {
    title: party.brand === 'goninja' ? goninjaTitle : 'RSVP for ' + full + ' Birthday Party',
    headline: "Celebrate " + party.childFirst + "'s Birthday at " + place + '!',
    ask: party.brand === 'goninja'
      ? 'Please send an RSVP for each child taking part.'
      : 'Please send an RSVP for each attendee participating in the party.',
    bring: party.brand === 'goninja'
      ? 'Socks are required. Grip socks are sold on-site.'
      : 'Wear comfortable clothing.',
    priceLabel: 'Included' as const,
  };
}

export function prettyPartyWhen(date: string, time: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(dt);
  const bits = String(time || '00:00').split(':');
  const h = Number(bits[0]);
  const min = bits[1] || '00';
  const hour = h % 12 || 12;
  return day + ' · ' + hour + ':' + min + ' ' + (h >= 12 ? 'PM' : 'AM');
}

export function prettyRsvpTime(iso: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(iso));
}

export function childLabel(guest: { childFirst: string; childLast: string }): string {
  const last = String(guest.childLast || '').trim();
  const initial = last ? last.charAt(0).toUpperCase() + '.' : '';
  return (guest.childFirst + (initial ? ' ' + initial : '')).trim();
}

export function reminderMessage(party: PartyBooking): string {
  const copy = partyCopy(party);
  const lines = [
    "You're invited to " + party.childFirst + "'s birthday at " + schoolLabel(party.locationId) + ' on ' + prettyPartyWhen(party.date, party.time) + '.',
    copy.ask,
    party.publicUrl,
    copy.bring,
  ];
  const text = lines.join('\n');
  if (/sms:|tel:/i.test(text) || /\d{3}[-.\s]\d{3}[-.\s]\d{4}/.test(text)) {
    throw new CrmError(500, 'bad_reminder', 'The reminder cannot include a phone link.');
  }
  return text;
}

function guest(row: PartyGuest): PartyGuest {
  return { ...row };
}

function party(row: Omit<PartyBooking, 'publicUrl' | 'hostUrl' | 'sample'> & { publicUrl?: string; hostUrl?: string }): PartyBooking {
  return {
    ...row,
    publicUrl: partyPageUrl(row.brand, row.slug),
    hostUrl: hostPartyUrl(row.brand, row.hostToken),
    sample: true,
    guests: row.guests.map(guest),
  };
}

export function sampleParties(now = new Date()): PartyBooking[] {
  const today = chicagoToday(now);
  const soon = (iso: string) => onOrAfter(today, iso);
  return [
    party({
      id: 'party-parker',
      brand: 'lvlup',
      locationId: 'eastmad',
      date: today,
      time: '15:30',
      packageId: 'lvlup-plus',
      packageName: 'Martial arts party plus cake table',
      guestCapacity: 25,
      hostName: 'Jordan Sample',
      hostEmail: 'jordan.sample@example.test',
      hostMemberId: 'parker',
      childFirst: 'Parker',
      childLast: 'Sample',
      childAge: '4',
      slug: 'parkersample',
      hostToken: 'samplehostparker5d3a62e8c17b9044',
      fullPolicy: 'waitlist',
      hostViewDays: 7,
      guests: [
        guest({
          id: 'g-lane', token: 'sampleguestlane7h2k9p4m1', childFirst: 'Lane', childLast: 'Sample', age: '5',
          parentName: 'Alex Sample', parentEmail: 'alex.sample@example.test', allergyNote: '',
          status: 'rsvp', waiverAccepted: true, waiverSigner: 'Alex Sample', rsvpedAt: '2026-11-18T20:10:00.000Z',
        }),
        guest({
          id: 'g-remy', token: 'sampleguestremy3c8n6q1w5', childFirst: 'Remy', childLast: 'Sample', age: '4',
          parentName: 'Sam Preview', parentEmail: 'sam.preview@example.test', allergyNote: '',
          status: 'rsvp', waiverAccepted: false, waiverSigner: '', rsvpedAt: '2026-11-19T18:45:00.000Z',
        }),
      ],
    }),
    party({
      id: 'party-avery',
      brand: 'goninja',
      locationId: 'goninjaW',
      date: soon('2027-01-16'),
      time: '11:00',
      packageId: 'ninja',
      packageName: 'Ninja party',
      guestCapacity: 12,
      hostName: 'Jordan Sample',
      hostEmail: 'jordan.sample@example.test',
      hostMemberId: 'avery',
      childFirst: 'Avery',
      childLast: 'Sample',
      childAge: '8',
      slug: 'averysample',
      hostToken: 'samplehostavery8c2f19ab6d704e31aa',
      fullPolicy: 'waitlist',
      hostViewDays: 7,
      guests: [
        guest({
          id: 'g-reese', token: 'sampleguestreese4k9m2p7qw8', childFirst: 'Reese', childLast: 'Sample', age: '7',
          parentName: 'Morgan Sample', parentEmail: 'morgan.sample@example.test', allergyNote: '',
          status: 'rsvp', waiverAccepted: true, waiverSigner: 'Morgan Sample', rsvpedAt: '2026-11-20T21:04:00.000Z',
        }),
        guest({
          id: 'g-quinn', token: 'sampleguestquinn6n3v8c1hd5', childFirst: 'Quinn', childLast: 'Sample', age: '6',
          parentName: 'Casey Sample', parentEmail: 'casey.sample@example.test', allergyNote: 'peanuts',
          status: 'rsvp', waiverAccepted: false, waiverSigner: '', rsvpedAt: '2026-11-21T22:30:00.000Z',
        }),
        guest({
          id: 'g-blake', token: 'sampleguestblake2m8q4t7yr1', childFirst: 'Blake', childLast: 'Sample', age: '8',
          parentName: 'Skyler Sample', parentEmail: 'skyler.sample@example.test', allergyNote: '',
          status: 'rsvp', waiverAccepted: true, waiverSigner: 'Skyler Sample', rsvpedAt: '2026-11-22T19:15:00.000Z',
        }),
      ],
    }),
    party({
      id: 'party-riley',
      brand: 'lvlup',
      locationId: 'waunakee',
      date: soon('2027-01-23'),
      time: '13:30',
      packageId: 'lvlup',
      packageName: 'Martial arts party',
      guestCapacity: 16,
      hostName: 'Jordan Sample',
      hostEmail: 'jordan.sample@example.test',
      hostMemberId: 'riley',
      childFirst: 'Riley',
      childLast: 'Sample',
      childAge: '10',
      slug: 'rileysample',
      hostToken: 'samplehostriley1b7e44cd90aa2188ff',
      fullPolicy: 'contact_host',
      hostViewDays: 7,
      guests: [
        guest({
          id: 'g-riley-lane', token: 'sampleguestrileylane8p2', childFirst: 'Lane', childLast: 'Sample', age: '9',
          parentName: 'Alex Sample', parentEmail: 'alex.sample@example.test', allergyNote: '',
          status: 'rsvp', waiverAccepted: true, waiverSigner: 'Alex Sample', rsvpedAt: '2026-11-25T16:00:00.000Z',
        }),
      ],
    }),
    party({
      id: 'party-morgan',
      brand: 'goninja',
      locationId: 'goninjaV',
      date: soon('2027-02-06'),
      time: '11:00',
      packageId: 'ninja',
      packageName: 'Ninja party',
      guestCapacity: 2,
      hostName: 'Alex Sample',
      hostEmail: 'alex.sample@example.test',
      hostMemberId: null,
      childFirst: 'Morgan',
      childLast: 'Sample',
      childAge: '7',
      slug: 'morgansample',
      hostToken: 'samplehostmorgan0f6c28ab55e19377',
      fullPolicy: 'waitlist',
      hostViewDays: 7,
      guests: [
        guest({
          id: 'g-morgan-a', token: 'sampleguestmorgana1', childFirst: 'Lane', childLast: 'Sample', age: '7',
          parentName: 'Alex Sample', parentEmail: 'alex.sample@example.test', allergyNote: '',
          status: 'rsvp', waiverAccepted: true, waiverSigner: 'Alex Sample', rsvpedAt: '2026-11-12T15:00:00.000Z',
        }),
        guest({
          id: 'g-morgan-b', token: 'sampleguestmorganb2', childFirst: 'Remy', childLast: 'Sample', age: '6',
          parentName: 'Sam Preview', parentEmail: 'sam.preview@example.test', allergyNote: '',
          status: 'rsvp', waiverAccepted: true, waiverSigner: 'Sam Preview', rsvpedAt: '2026-11-12T16:00:00.000Z',
        }),
      ],
    }),
    party({
      id: 'party-eden',
      brand: 'lvlup',
      locationId: 'verona',
      date: soon('2027-02-20'),
      time: '13:30',
      packageId: 'lvlup',
      packageName: 'Martial arts party',
      guestCapacity: 1,
      hostName: 'Alex Sample',
      hostEmail: 'alex.sample@example.test',
      hostMemberId: null,
      childFirst: 'Eden',
      childLast: 'Sample',
      childAge: '9',
      slug: 'edensample',
      hostToken: 'samplehosteden3a91d4c77b2e60815',
      fullPolicy: 'contact_host',
      hostViewDays: 7,
      guests: [
        guest({
          id: 'g-eden-a', token: 'sampleguestedena1', childFirst: 'Noah', childLast: 'Sample', age: '9',
          parentName: 'Alex Sample', parentEmail: 'alex.sample@example.test', allergyNote: '',
          status: 'rsvp', waiverAccepted: true, waiverSigner: 'Alex Sample', rsvpedAt: '2026-11-02T17:00:00.000Z',
        }),
      ],
    }),
    party({
      id: 'party-cameron',
      brand: 'goninja',
      locationId: 'goninjaW',
      date: addIsoDays(today, -3),
      time: '11:00',
      packageId: 'ninja-plus',
      packageName: 'Ninja party plus cake table',
      guestCapacity: 25,
      hostName: 'Alex Sample',
      hostEmail: 'alex.sample@example.test',
      hostMemberId: null,
      childFirst: 'Cameron',
      childLast: 'Sample',
      childAge: '8',
      slug: 'cameronsample',
      hostToken: 'samplehostcameron6e44b19a02d7538c',
      fullPolicy: 'waitlist',
      hostViewDays: 7,
      guests: [
        guest({
          id: 'g-cameron-a', token: 'sampleguestcamerona1', childFirst: 'Reese', childLast: 'Sample', age: '8',
          parentName: 'Morgan Sample', parentEmail: 'morgan.sample@example.test', allergyNote: '',
          status: 'rsvp', waiverAccepted: true, waiverSigner: 'Morgan Sample', rsvpedAt: '2026-11-01T18:00:00.000Z',
        }),
      ],
    }),
    party({
      id: 'party-drew',
      brand: 'lvlup',
      locationId: 'deforest',
      date: addIsoDays(today, -40),
      time: '11:00',
      packageId: 'lvlup',
      packageName: 'Martial arts party',
      guestCapacity: 16,
      hostName: 'Alex Sample',
      hostEmail: 'alex.sample@example.test',
      hostMemberId: null,
      childFirst: 'Drew',
      childLast: 'Sample',
      childAge: '6',
      slug: 'drewsample',
      hostToken: 'samplehostdrew9c15f70d44a2861be',
      fullPolicy: 'waitlist',
      hostViewDays: 7,
      guests: [
        guest({
          id: 'g-drew-a', token: 'sampleguestdrewa1', childFirst: 'Lane', childLast: 'Sample', age: '6',
          parentName: 'Alex Sample', parentEmail: 'alex.sample@example.test', allergyNote: '',
          status: 'rsvp', waiverAccepted: true, waiverSigner: 'Alex Sample', rsvpedAt: '2026-10-01T18:00:00.000Z',
        }),
      ],
    }),
  ];
}

export function rsvpCounts(guests: PartyGuest[]) {
  const coming = guests.filter(row => row.status === 'rsvp');
  const waiting = guests.filter(row => row.status === 'waitlist');
  return {
    rsvped: coming.length,
    waitlist: waiting.length,
    waiversMissing: coming.filter(row => !row.waiverAccepted).length,
  };
}

export function spotsLeft(party: { guestCapacity: number; guests: PartyGuest[] }): number {
  return Math.max(0, party.guestCapacity - rsvpCounts(party.guests).rsvped);
}

function rejectPrivate(body: Record<string, unknown>) {
  const walk = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (/phone|mobile|sms|^tel$/i.test(key)) {
        throw new CrmError(400, 'phone_not_accepted', 'This form does not collect phone numbers.');
      }
      if (/card|cvv|pan|accountnumber|opaque/i.test(key)) {
        throw new CrmError(400, 'payment_not_accepted', 'Guest RSVP is free. Do not send a card.');
      }
      walk(child);
    }
  };
  walk(body);
}

function cleanName(value: unknown, label: string): string {
  const text = String(value || '').trim().replace(/\s+/g, ' ');
  if (text.length < 2 || text.length > 40) throw new CrmError(400, 'bad_name', label + ' is required.');
  if (/@/.test(text) || /\d{3}[-.\s]?\d{3}/.test(text)) {
    throw new CrmError(400, 'bad_name', 'Leave email and phone numbers out of the name.');
  }
  return text;
}

function splitChild(value: unknown): { childFirst: string; childLast: string } {
  const text = cleanName(value, 'Child name');
  const bits = text.split(' ');
  if (bits.length < 2) throw new CrmError(400, 'bad_name', 'Add the child’s first and last name.');
  return { childFirst: bits.slice(0, -1).join(' '), childLast: bits[bits.length - 1] };
}

function cleanEmail(value: unknown): string {
  const email = String(value || '').trim().toLowerCase();
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) {
    throw new CrmError(400, 'bad_email', 'Add an email address.');
  }
  return email;
}

function cleanAge(value: unknown): string {
  const age = String(value || '').trim();
  if (!/^\d{1,2}$/.test(age) || Number(age) < 3 || Number(age) > 17) {
    throw new CrmError(400, 'bad_age', 'Add the child’s age.');
  }
  return age;
}

function cleanAllergy(value: unknown): string {
  const note = String(value || '').trim().replace(/\s+/g, ' ');
  if (!note) return '';
  if (note.length > 200) throw new CrmError(400, 'bad_note', 'Keep the allergy note short.');
  if (/\d{3}[-.\s]?\d{3}/.test(note) || /@/.test(note)) {
    throw new CrmError(400, 'bad_note', 'Leave email and phone numbers out of the allergy note.');
  }
  return note;
}

function cleanTime(value: unknown): string {
  const time = String(value || '').trim();
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new CrmError(400, 'bad_time', 'Add a start time.');
  return time;
}

function cleanDate(value: unknown): string {
  const date = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new CrmError(400, 'bad_date', 'Add the party date.');
  return date;
}

function waiverContext(party: PartyBooking, audience: 'guest' | 'host'): PartyWaiverContext {
  return { audience, brand: party.brand, locationId: party.locationId, partyId: party.id };
}

export function publicPartyPage(party: PartyBooking, now = new Date()) {
  const copy = partyCopy(party);
  const counts = rsvpCounts(party.guests);
  const left = Math.max(0, party.guestCapacity - counts.rsvped);
  const window = hostWindow(party, now);
  return {
    id: party.id,
    slug: party.slug,
    publicUrl: party.publicUrl,
    brand: party.brand,
    title: copy.title,
    headline: copy.headline,
    ask: copy.ask,
    bring: copy.bring,
    priceLabel: copy.priceLabel,
    date: party.date,
    time: party.time,
    when: prettyPartyWhen(party.date, party.time),
    locationId: party.locationId,
    schoolName: schoolLabel(party.locationId),
    packageName: party.packageName,
    capacity: party.guestCapacity,
    rsvped: counts.rsvped,
    waitlist: counts.waitlist,
    spotsLeft: left,
    full: left === 0,
    fullPolicy: party.fullPolicy,
    fullMessage: left === 0 && party.fullPolicy === 'contact_host'
      ? 'This party is full. Contact the host to ask about a spot.'
      : '',
    window: window === 'open' ? 'open' : 'closed',
    waiver: requiredPartyWaivers(waiverContext(party, 'guest'))[0],
    sample: true as const,
  };
}

export function hostGuestRow(guest: PartyGuest) {
  return {
    id: guest.id,
    childLabel: childLabel(guest),
    age: guest.age,
    waiver: guest.waiverAccepted ? 'signed' as const : 'missing' as const,
    allergy: guest.allergyNote.trim().length > 0,
    rsvpedAt: guest.rsvpedAt,
    rsvpTime: prettyRsvpTime(guest.rsvpedAt),
    status: guest.status,
  };
}

export function hostPartyView(party: PartyBooking, now = new Date()) {
  const window = hostWindow(party, now);
  if (window === 'expired') {
    throw new CrmError(410, 'host_link_expired', 'This host link has expired.');
  }
  const counts = rsvpCounts(party.guests);
  const visible = party.guests.filter(row => row.status === 'rsvp' || row.status === 'waitlist');
  const copy = partyCopy(party);
  return {
    id: party.id,
    window,
    readOnly: window === 'readonly',
    title: copy.title,
    headline: copy.headline,
    childName: party.childFirst + ' ' + party.childLast,
    when: prettyPartyWhen(party.date, party.time),
    date: party.date,
    time: party.time,
    schoolName: schoolLabel(party.locationId),
    locationId: party.locationId,
    brand: party.brand,
    shareUrl: party.publicUrl,
    qrText: party.publicUrl,
    reminder: reminderMessage(party),
    totals: {
      rsvped: counts.rsvped,
      capacity: party.guestCapacity,
      spotsLeft: Math.max(0, party.guestCapacity - counts.rsvped),
      waiversMissing: counts.waiversMissing,
      waitlist: counts.waitlist,
    },
    guests: visible.map(hostGuestRow),
    sample: true as const,
  };
}

function assertOpen(party: PartyBooking, now: Date) {
  if (hostWindow(party, now) !== 'open') {
    throw new CrmError(409, 'rsvp_closed', 'RSVPs close when the party starts.');
  }
}

function cloneGuests(guests: PartyGuest[]): PartyGuest[] {
  return guests.map(row => ({ ...row }));
}

export function submitRsvp(party: PartyBooking, body: Record<string, unknown>, now = new Date()) {
  rejectPrivate(body);
  assertOpen(party, now);
  const child = splitChild(body.childName);
  const age = cleanAge(body.childAge);
  const parentName = cleanName(body.parentName, 'Parent name');
  const email = cleanEmail(body.email);
  const allergyNote = cleanAllergy(body.allergyNote);
  const waiver = acceptPartyWaiver(waiverContext(party, 'guest'), {
    signerName: body.signerName || parentName,
    accepted: body.waiverAccepted,
    childName: child.childFirst + ' ' + child.childLast,
    childAge: age,
    guardianName: parentName,
  });
  const guests = cloneGuests(party.guests);
  const left = Math.max(0, party.guestCapacity - rsvpCounts(guests).rsvped);
  if (left === 0 && party.fullPolicy === 'contact_host') {
    throw new CrmError(409, 'party_full', 'This party is full. Contact the host to ask about a spot.');
  }
  const status: RsvpStatus = left === 0 ? 'waitlist' : 'rsvp';
  const row: PartyGuest = {
    id: 'g-' + newPartyToken().slice(0, 8),
    token: newPartyToken(),
    childFirst: child.childFirst,
    childLast: child.childLast,
    age,
    parentName,
    parentEmail: email,
    allergyNote,
    status,
    waiverAccepted: true,
    waiverSigner: waiver.signerName,
    rsvpedAt: now.toISOString(),
  };
  guests.push(row);
  return { status, guest: row, guests, waiver };
}

export function changeRsvp(party: PartyBooking, token: string, body: Record<string, unknown>, now = new Date()) {
  rejectPrivate(body);
  assertOpen(party, now);
  const guests = cloneGuests(party.guests);
  const row = guests.find(item => item.token === token);
  if (!row) throw new CrmError(404, 'not_found', 'RSVP not found.');
  if (row.status === 'cancelled') throw new CrmError(409, 'rsvp_cancelled', 'That RSVP was cancelled.');
  if (body.childName != null) {
    const child = splitChild(body.childName);
    row.childFirst = child.childFirst;
    row.childLast = child.childLast;
  }
  if (body.childAge != null) row.age = cleanAge(body.childAge);
  if (body.parentName != null) row.parentName = cleanName(body.parentName, 'Parent name');
  if (body.email != null) row.parentEmail = cleanEmail(body.email);
  if (body.allergyNote != null) row.allergyNote = cleanAllergy(body.allergyNote);
  if (body.waiverAccepted != null || body.signerName != null) {
    const waiver = acceptPartyWaiver(waiverContext(party, 'guest'), {
      signerName: body.signerName || row.waiverSigner || row.parentName,
      accepted: body.waiverAccepted,
      childName: row.childFirst + ' ' + row.childLast,
      childAge: row.age,
      guardianName: row.parentName,
    });
    row.waiverAccepted = true;
    row.waiverSigner = waiver.signerName;
  }
  return { guest: row, guests };
}

export function cancelRsvp(party: PartyBooking, token: string, now = new Date()) {
  assertOpen(party, now);
  const guests = cloneGuests(party.guests);
  const row = guests.find(item => item.token === token);
  if (!row) throw new CrmError(404, 'not_found', 'RSVP not found.');
  if (row.status === 'cancelled') throw new CrmError(409, 'rsvp_cancelled', 'That RSVP was cancelled.');
  const wasComing = row.status === 'rsvp';
  row.status = 'cancelled';
  let promotedId = '';
  if (wasComing) {
    const next = guests
      .filter(item => item.status === 'waitlist')
      .sort((a, b) => a.rsvpedAt.localeCompare(b.rsvpedAt) || a.id.localeCompare(b.id))[0];
    if (next && hostWindow(party, now) === 'open') {
      next.status = 'rsvp';
      promotedId = next.id;
    }
  }
  return { guest: row, guests, promotedId, sent: false as const };
}

export type BookPartyInput = {
  locationId?: unknown;
  date?: unknown;
  time?: unknown;
  packageId?: unknown;
  hostName?: unknown;
  hostEmail?: unknown;
  childName?: unknown;
  childAge?: unknown;
  hostMemberId?: unknown;
  guestCapacity?: unknown;
  fullPolicy?: unknown;
  hostViewDays?: unknown;
};

export function bookParty(input: BookPartyInput, taken: Map<string, string>, now = new Date()): PartyBooking {
  const body = input as Record<string, unknown>;
  rejectPrivate(body);
  const locationId = String(input.locationId || '');
  if (!(LOCATIONS as readonly string[]).includes(locationId)) {
    throw new CrmError(400, 'bad_school', 'Pick a school.');
  }
  const pack = packageById(String(input.packageId || ''));
  const brand = brandForLocation(locationId);
  if (pack.brand !== brand) throw new CrmError(400, 'bad_package', 'That package is for the other brand.');
  const child = splitChild(input.childName);
  const date = cleanDate(input.date);
  const time = cleanTime(input.time);
  const slug = uniqueEventSlug(partySlug(child.childFirst, child.childLast), taken, 'new-party');
  const token = newPartyToken();
  const capacity = guestCapacityFor(pack.id, input.guestCapacity == null || input.guestCapacity === '' ? null : Number(input.guestCapacity));
  const policy: FullPolicy = input.fullPolicy === 'contact_host' ? 'contact_host' : 'waitlist';
  const days = input.hostViewDays == null || input.hostViewDays === ''
    ? DEFAULT_HOST_VIEW_DAYS
    : hostViewDays(null, Number(input.hostViewDays));
  const memberId = String(input.hostMemberId || '').trim();
  return party({
    id: 'party-' + token.slice(0, 8),
    brand,
    locationId,
    date,
    time,
    packageId: pack.id,
    packageName: pack.name,
    guestCapacity: capacity,
    hostName: cleanName(input.hostName, 'Host name'),
    hostEmail: cleanEmail(input.hostEmail),
    hostMemberId: memberId || null,
    childFirst: child.childFirst,
    childLast: child.childLast,
    childAge: cleanAge(input.childAge),
    slug,
    hostToken: token,
    fullPolicy: policy,
    hostViewDays: days,
    guests: [],
  });
}

export function staffGuestRow(row: PartyGuest) {
  return {
    id: row.id,
    childFirst: row.childFirst,
    childLast: row.childLast,
    childName: row.childFirst + ' ' + row.childLast,
    age: row.age,
    parentName: row.parentName,
    parentEmail: row.parentEmail,
    allergyNote: row.allergyNote,
    allergy: row.allergyNote.trim().length > 0,
    waiver: row.waiverAccepted ? 'signed' as const : 'missing' as const,
    waiverSigner: row.waiverSigner,
    status: row.status,
    rsvpedAt: row.rsvpedAt,
    rsvpTime: prettyRsvpTime(row.rsvpedAt),
  };
}

export function staffPartyCard(row: PartyBooking, now = new Date()) {
  const counts = rsvpCounts(row.guests);
  return {
    id: row.id,
    slug: row.slug,
    childName: row.childFirst + ' ' + row.childLast,
    schoolName: schoolLabel(row.locationId),
    locationId: row.locationId,
    brand: row.brand,
    date: row.date,
    time: row.time,
    when: prettyPartyWhen(row.date, row.time),
    rsvped: counts.rsvped,
    capacity: row.guestCapacity,
    spotsLeft: Math.max(0, row.guestCapacity - counts.rsvped),
    waiversMissing: counts.waiversMissing,
    waitlist: counts.waitlist,
    window: hostWindow(row, now),
    sample: true as const,
  };
}

export function staffPartyDetail(row: PartyBooking, now = new Date()) {
  return {
    ...staffPartyCard(row, now),
    publicUrl: row.publicUrl,
    packageName: row.packageName,
    hostName: row.hostName,
    hostEmail: row.hostEmail,
    guests: row.guests.filter(item => item.status !== 'cancelled').map(staffGuestRow),
    sheets: partySheets(row),
  };
}

export function partySheets(row: PartyBooking) {
  const coming = row.guests.filter(item => item.status !== 'cancelled');
  return {
    title: partyCopy(row).title,
    when: prettyPartyWhen(row.date, row.time),
    schoolName: schoolLabel(row.locationId),
    checkIn: coming.map(item => ({
      childName: item.childFirst + ' ' + item.childLast,
      age: item.age,
      allergyNote: item.allergyNote,
      waiver: item.waiverAccepted ? 'signed' : 'missing',
      status: item.status,
    })),
    waivers: coming.map(item => ({
      childName: item.childFirst + ' ' + item.childLast,
      signer: item.waiverSigner,
      documentCode: 'birthday_waiver_guest',
      status: item.waiverAccepted ? 'signed' : 'missing',
    })),
    sample: true as const,
    sent: false as const,
  };
}

export function partyLeadPreview(row: PartyBooking) {
  const coming = row.guests.filter(item => item.status === 'rsvp');
  return {
    workflow: 'lead_party_guest',
    tag: 'party_guest',
    subject: 'Thanks for celebrating with us',
    preview: true as const,
    sent: false as const,
    persisted: false as const,
    delivery: 'not_sent' as const,
    guests: coming.map(item => ({
      childLabel: childLabel(item),
      parentName: item.parentName,
      email: item.parentEmail,
      locationId: row.locationId,
    })),
  };
}

export function staffGroups(rows: PartyBooking[], now = new Date(), allow?: (locationId: string) => boolean) {
  const today = chicagoToday(now);
  const visible = rows.filter(row => !allow || allow(row.locationId));
  const card = (row: PartyBooking) => staffPartyCard(row, now);
  const byWhen = (a: PartyBooking, b: PartyBooking) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.childFirst.localeCompare(b.childFirst);
  return {
    on: today,
    today: visible.filter(row => row.date === today).sort(byWhen).map(card),
    upcoming: visible.filter(row => row.date > today && hostWindow(row, now) === 'open').sort(byWhen).map(card),
    recent: visible.filter(row => row.date < today && hostWindow(row, now) === 'readonly').sort(byWhen).map(card),
  };
}

function dryRun(env?: PartyEnv) {
  return {
    enabled: partyRsvpEnabled(env),
    persisted: false as const,
    charged: false as const,
    submitted: false as const,
    sent: false as const,
    mode: 'sandbox' as const,
  };
}

function findSlug(rows: PartyBooking[], slug: string): PartyBooking {
  const found = rows.find(row => row.slug === String(slug || '').toLowerCase());
  if (!found) throw new CrmError(404, 'not_found', 'Party not found.');
  return found;
}

function findToken(rows: PartyBooking[], token: string): PartyBooking {
  const found = rows.find(row => row.hostToken === token);
  if (!found) throw new CrmError(404, 'not_found', 'Party not found.');
  return found;
}

function findId(rows: PartyBooking[], id: string): PartyBooking {
  const found = rows.find(row => row.id === id);
  if (!found) throw new CrmError(404, 'not_found', 'Party not found.');
  return found;
}

type ActorLike = {
  role: string;
  locationIds?: string[];
} | null;

function assertStaff(actor: ActorLike) {
  if (!actor || (actor.role !== 'admin' && actor.role !== 'staff')) {
    throw new CrmError(403, 'forbidden', 'Staff only.');
  }
}

function canSee(actor: ActorLike, locationId: string) {
  if (!actor) return false;
  if (actor.role === 'admin') return true;
  return (actor.locationIds || []).includes(locationId);
}

export function handlePartyRsvp(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  body: Record<string, unknown>;
  env?: PartyEnv;
  actor: ActorLike;
  now?: Date;
}): { status: number; body: unknown } {
  const now = input.now || new Date();
  const { method, parts, search, body, env, actor } = input;
  const catalog = () => sampleParties(now);
  if (parts[0] !== 'v1') throw new CrmError(404, 'not_found', 'Party not found.');

  if (parts[1] === 'public' && parts[2] === 'party-host' && parts.length === 4) {
    if (method !== 'GET') throw new CrmError(405, 'method_not_allowed', 'Use GET.');
    const row = findToken(catalog(), parts[3]);
    return { status: 200, body: { host: hostPartyView(row, now), ...dryRun(env) } };
  }

  if (parts[1] === 'public' && parts[2] === 'parties') {
    if (method === 'POST' && parts.length === 3) {
      const taken = new Map(catalog().map(row => [row.slug, row.id]));
      const booked = bookParty(body, taken, now);
      const page = publicPartyPage(booked, now);
      return {
        status: 200,
        body: {
          booking: {
            id: booked.id,
            slug: booked.slug,
            publicUrl: booked.publicUrl,
            hostToken: booked.hostToken,
            hostUrl: booked.hostUrl,
            guestCapacity: booked.guestCapacity,
            brand: booked.brand,
            title: page.title,
            headline: page.headline,
          },
          party: page,
          ...dryRun(env),
        },
      };
    }
    const row = findSlug(catalog(), parts[3] || '');
    if (method === 'GET' && parts.length === 4) {
      return { status: 200, body: { party: publicPartyPage(row, now), ...dryRun(env) } };
    }
    if (method === 'POST' && parts.length === 5 && parts[4] === 'rsvp') {
      const saved = submitRsvp(row, body, now);
      return {
        status: 200,
        body: {
          rsvp: {
            status: saved.status,
            token: saved.guest.token,
            childLabel: childLabel(saved.guest),
            age: saved.guest.age,
            waiver: 'signed',
          },
          spotsLeft: Math.max(0, row.guestCapacity - rsvpCounts(saved.guests).rsvped),
          ...dryRun(env),
        },
      };
    }
    if (method === 'POST' && parts[4] === 'rsvp' && parts.length === 6) {
      const saved = changeRsvp(row, parts[5], body, now);
      return { status: 200, body: { rsvp: { token: saved.guest.token, childLabel: childLabel(saved.guest), status: saved.guest.status }, ...dryRun(env) } };
    }
    if (method === 'POST' && parts[4] === 'rsvp' && parts[6] === 'cancel' && parts.length === 7) {
      const saved = cancelRsvp(row, parts[5], now);
      return { status: 200, body: { rsvp: { status: 'cancelled', promotedId: saved.promotedId }, ...dryRun(env) } };
    }
    throw new CrmError(405, 'method_not_allowed', 'Use GET or POST.');
  }

  if (parts[1] === 'parties' && parts[2] === 'rsvp') {
    assertStaff(actor);
    const locationId = search.get('locationId') || '';
    if (locationId && !canSee(actor, locationId)) throw new CrmError(404, 'not_found', 'Party not found.');
    const allow = (id: string) => {
      if (locationId && id !== locationId) return false;
      return canSee(actor, id);
    };
    if (method === 'GET' && parts.length === 3) {
      return { status: 200, body: { ...staffGroups(catalog(), now, allow), ...dryRun(env) } };
    }
    const row = findId(catalog(), parts[3] || '');
    if (!canSee(actor, row.locationId)) throw new CrmError(404, 'not_found', 'Party not found.');
    if (locationId && row.locationId !== locationId) throw new CrmError(404, 'not_found', 'Party not found.');
    if (method === 'GET' && parts.length === 4) {
      return { status: 200, body: { party: staffPartyDetail(row, now), ...dryRun(env) } };
    }
    if (method === 'GET' && parts.length === 5 && parts[4] === 'sheets') {
      return { status: 200, body: { sheets: partySheets(row), ...dryRun(env) } };
    }
    if (method === 'POST' && parts.length === 5 && parts[4] === 'leads') {
      return { status: 200, body: partyLeadPreview(row) };
    }
    throw new CrmError(405, 'method_not_allowed', 'Use GET or POST.');
  }

  throw new CrmError(404, 'not_found', 'Party not found.');
}

// ===========================================================================
// Public birthday-party booking with add-ons (DB-backed, gated preview).
//
// The owner's words, in effect: on goninja.net / letsgoninja.com a website
// visitor should be able to reserve a birthday party in a few taps and bolt on
// extras — laser tag, gaga ball, headbands for the whole guest list, and the
// like — then sign a waiver and see a no-charge preview checkout.
//
// This is NOT a fork of the party model. It reuses the SAME tables shipped in
// migration 006 (party_slots, party_packages, party_addons, party_bookings,
// party_booking_addons, party_waivers), the SAME waiver engine the RSVP flow
// uses (acceptPartyWaiver → crm/ui/waivers.js + migration 026 tables), and the
// SAME public-booking shape the Go Ninja camp registration proved
// (camp-registration.ts): read catalog → record a PENDING booking by an opaque
// key → a GATED, preview / no-charge completion → a built ICS + receipt.
//
// Nothing here charges. The party_bookings.charged column is pinned false by a
// DB CHECK (migration 006), the completion only records a payment INTENT
// (payment_status 'full_intent', charged still false), and this module imports
// no gateway submitter, so a live charge is unreachable no matter what any flag
// says. A per-guest add-on (headbands) priced per head scales with the guest
// count. The add-on catalog is DATA in party_addons (seeded in migration 079),
// never a new table.
// ===========================================================================

/** The env the gated booking completion reads. Off (`!== '1'`) by default. */
export type PartyBookingEnv = {
  PARTY_BOOKING_ENABLED?: string;
  AUTOMATION_DELIVERY_ENABLED?: string;
} | null | undefined;

/** True only when the booking completion step is explicitly enabled. */
export function partyBookingEnabled(env?: PartyBookingEnv): boolean {
  return env?.PARTY_BOOKING_ENABLED === '1';
}

// --- Catalog types (read from the party_* tables) --------------------------

export type PartyPackageOption = {
  packageId: string;
  name: string;
  durationMin: number;
  priceCents: number;
  priceLabel: string;
  depositCents: number;
  guestCapacity: number | null;
};

export type PartySlotOption = {
  slotId: string;
  locationId: string;
  startsAt: string;
  endsAt: string;
  date: string;
  time: string;
  when: string;
};

export type PartyAddonOption = {
  addonId: string;
  code: string;
  name: string;
  description: string;
  priceCents: number;
  priceLabel: string;
  perGuest: boolean;
};

export type PartyBookingCatalog = {
  locationId: string;
  schoolName: string;
  brand: 'goninja';
  packages: PartyPackageOption[];
  slots: PartySlotOption[];
  addons: PartyAddonOption[];
};

// --- Quote types (pure pricing) --------------------------------------------

export type PricedAddon = {
  addonId: string;
  code: string;
  name: string;
  perGuest: boolean;
  unitPriceCents: number;
  quantity: number;
  lineCents: number;
  lineLabel: string;
};

export type PartyQuote = {
  packageId: string;
  packageName: string;
  packageCents: number;
  guestCount: number;
  addons: PricedAddon[];
  addonsCents: number;
  subtotalCents: number;
  totalCents: number;
  totalLabel: string;
  /** Always false — this build never discounts and never charges. */
  discountCents: number;
};

const GONINJA_LOCATIONS = ['goninjaW', 'goninjaV'] as const;
const DEFAULT_PARTY_DURATION_MIN = 120;
const MAX_PARTY_GUESTS = 60;

function assertGoNinja(locationId: string): string {
  const id = String(locationId || '').trim();
  if (!(GONINJA_LOCATIONS as readonly string[]).includes(id) || !isGoNinjaLocation(id)) {
    throw new CrmError(400, 'not_goninja', 'Pick a Go Ninja location.');
  }
  return id;
}

function cleanGuestCount(value: unknown): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n < 1 || n > MAX_PARTY_GUESTS) {
    throw new CrmError(400, 'bad_guest_count', `Guest count has to be between 1 and ${MAX_PARTY_GUESTS}.`);
  }
  return n;
}

/** Refuse a card payload or a phone field anywhere in a public booking body. */
function assertNoSensitivePayload(body: Record<string, unknown>) {
  if (findCardPayload(body)) {
    throw new CrmError(400, 'card_not_accepted', 'Card numbers are not accepted here. Checkout is a preview and never charges.');
  }
  // rejectPrivate already walks for phone/card-shaped KEYS and throws.
  rejectPrivate(body);
}

// --- Catalog reads ----------------------------------------------------------

type PackageRow = { id: string; name: string | null; duration_min: number | null; price_cents: number | null; deposit_cents: number | null; guest_capacity: number | null };
type SlotRow = { id: string; location_id: string | null; starts_at: string | null; ends_at: string | null };
type AddonRow = { id: string; code: string | null; name: string | null; description: string | null; price_cents: number | null; per_guest: boolean | null };

function isoDay(value: string): string {
  return String(value || '').slice(0, 10);
}

function isoTime(value: string): string {
  // "2027-05-15T15:30:00.000Z" / "2027-05-15 15:30:00+00" → "HH:MM" (as stored).
  const m = /[T ](\d{2}):(\d{2})/.exec(String(value || ''));
  return m ? m[1] + ':' + m[2] : '00:00';
}

// A timestamptz column can arrive as a Date (node-pg) or an ISO string. These
// normalize either: the stored instant as a UTC ISO string, and the wall-clock
// date/time in America/Chicago (the brand's timezone) for display.
function instantIso(value: unknown): string {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}
function chicagoParts(value: unknown): { day: string; time: string } | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(d.getTime())) return null;
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const m: Record<string, string> = {};
  for (const part of fmt.formatToParts(d)) m[part.type] = part.value;
  const hour = m.hour === '24' ? '00' : m.hour;
  return { day: `${m.year}-${m.month}-${m.day}`, time: `${hour}:${m.minute}` };
}
function chicagoDay(value: unknown): string {
  const p = chicagoParts(value);
  return p ? p.day : isoDay(String(value ?? ''));
}
function chicagoTime(value: unknown): string {
  const p = chicagoParts(value);
  return p ? p.time : isoTime(String(value ?? ''));
}

function packageFromRow(row: PackageRow): PartyPackageOption {
  const priceCents = Math.max(0, Number(row.price_cents ?? 0));
  return {
    packageId: String(row.id),
    name: String(row.name || 'Birthday party'),
    durationMin: Math.max(1, Number(row.duration_min ?? DEFAULT_PARTY_DURATION_MIN)),
    priceCents,
    priceLabel: priceLabel(priceCents),
    depositCents: Math.max(0, Number(row.deposit_cents ?? 0)),
    guestCapacity: row.guest_capacity == null ? null : Number(row.guest_capacity),
  };
}

function slotFromRow(row: SlotRow): PartySlotOption {
  const startsAt = instantIso(row.starts_at);
  const endsAt = instantIso(row.ends_at);
  const date = chicagoDay(row.starts_at);
  const time = chicagoTime(row.starts_at);
  return {
    slotId: String(row.id),
    locationId: String(row.location_id || ''),
    startsAt,
    endsAt,
    date,
    time,
    when: prettyPartyWhen(date, time),
  };
}

function addonFromRow(row: AddonRow): PartyAddonOption {
  const priceCents = Math.max(0, Number(row.price_cents ?? 0));
  const perGuest = row.per_guest === true;
  return {
    addonId: String(row.id),
    code: String(row.code || row.id),
    name: String(row.name || 'Add-on'),
    description: String(row.description || ''),
    priceCents,
    priceLabel: priceLabel(priceCents) + (perGuest ? ' / guest' : ''),
    perGuest,
  };
}

/**
 * The bookable catalog for a Go Ninja location: active packages, open FUTURE
 * party slots, and the active add-on menu. Read-only; stays available even when
 * the completion gate is off (listing never charges and never writes).
 */
export async function listPartyBookingCatalog(
  pool: Sql,
  opts: { locationId: string; asOf?: string },
): Promise<PartyBookingCatalog> {
  const locationId = assertGoNinja(opts.locationId);
  const asOf = /^\d{4}-\d{2}-\d{2}$/.test(String(opts.asOf || '')) ? String(opts.asOf) : chicagoToday();

  const packages = await pool.query(
    `select id, name, duration_min, price_cents, deposit_cents, guest_capacity
     from party_packages
     where location_id = $1 and active = true
     order by price_cents, name`,
    [locationId],
  );
  await pool.query(
    `update party_slots
        set status = 'open', held_at = null
      where location_id = $1 and status = 'held'
        and (held_at is null or held_at < now() - interval '15 minutes')`,
    [locationId],
  ).catch(() => undefined);
  const slots = await pool.query(
    `select id, location_id, starts_at, ends_at
     from party_slots
     where location_id = $1 and status = 'open' and starts_at >= $2
       and ends_at - starts_at = interval '105 minutes'
     order by starts_at`,
    [locationId, asOf],
  );
  const addons = await pool.query(
    `select id, code, name, description, price_cents, per_guest
     from party_addons
     where location_id = $1 and active = true
     order by per_guest, price_cents, name`,
    [locationId],
  );
  return {
    locationId,
    schoolName: schoolLabel(locationId),
    brand: 'goninja',
    packages: (packages.rows as PackageRow[]).map(packageFromRow),
    slots: (slots.rows as SlotRow[]).map(slotFromRow),
    addons: (addons.rows as AddonRow[]).map(addonFromRow),
  };
}

// --- Pure pricing -----------------------------------------------------------

/**
 * Price one party: the package, plus each chosen add-on. A per-guest add-on
 * (headbands for the guest list) is quantity = guest count and scales with it;
 * every other add-on is quantity 1. Pure, no DB. Total = subtotal — this build
 * invents no discount and charges nothing.
 */
export function priceParty(input: {
  pkg: PartyPackageOption;
  guestCount: number;
  addons: PartyAddonOption[];
}): PartyQuote {
  const guestCount = cleanGuestCount(input.guestCount);
  const packageCents = Math.max(0, Number(input.pkg.priceCents));
  const priced: PricedAddon[] = (input.addons || []).map(addon => {
    const unit = Math.max(0, Number(addon.priceCents));
    const quantity = addon.perGuest ? guestCount : 1;
    const lineCents = unit * quantity;
    return {
      addonId: addon.addonId,
      code: addon.code,
      name: addon.name,
      perGuest: addon.perGuest,
      unitPriceCents: unit,
      quantity,
      lineCents,
      lineLabel: addon.perGuest
        ? `${priceLabel(unit)} × ${quantity} guests = ${priceLabel(lineCents)}`
        : priceLabel(lineCents),
    };
  });
  const addonsCents = priced.reduce((sum, row) => sum + row.lineCents, 0);
  const subtotalCents = packageCents + addonsCents;
  return {
    packageId: input.pkg.packageId,
    packageName: input.pkg.name,
    packageCents,
    guestCount,
    addons: priced,
    addonsCents,
    subtotalCents,
    totalCents: subtotalCents,
    totalLabel: priceLabel(subtotalCents),
    discountCents: 0,
  };
}

// --- Booking persistence ----------------------------------------------------

/** A fresh opaque public handle. Hex only, so it carries no card-shaped run. */
export function newBookingKey(): string {
  return 'party_' + randomBytes(16).toString('hex');
}

function accessKeyHash(bookingKey: string): string {
  return createHash('sha256').update(String(bookingKey)).digest('hex');
}

type BookingRow = {
  id: string;
  booking_key: string;
  client_key: string | null;
  location_id: string | null;
  slot_id: string;
  package_id: string;
  package_name: string | null;
  host_name: string;
  host_email: string;
  child_name: string;
  child_age: string;
  guest_count: number;
  party_starts_at: string | null;
  party_ends_at: string | null;
  subtotal_cents: number;
  total_cents: number;
  status: 'booked' | 'cancelled' | 'canceled';
  payment_status: 'unpaid' | 'deposit_intent' | 'full_intent';
  charged: boolean;
  created_at: string | null;
};

type BookingAddonRow = {
  addon_id: string;
  addon_name: string | null;
  quantity: number;
  unit_price_cents: number;
  per_guest: boolean | null;
};

type BookingWaiverRow = { role: string; signer_name: string; waiver_version: string | null };

export type LoadedPartyBooking = {
  booking: BookingRow;
  addons: BookingAddonRow[];
  waivers: BookingWaiverRow[];
};

const BOOKING_COLUMNS =
  'id, booking_key, client_key, location_id, slot_id, package_id, package_name, host_name, host_email, ' +
  'child_name, child_age, guest_count, party_starts_at, party_ends_at, subtotal_cents, total_cents, ' +
  'status, payment_status, charged, created_at';

async function loadBookingByColumn(db: Sql, column: 'booking_key' | 'client_key', value: string): Promise<BookingRow | null> {
  const found = await db.query(
    `select ${BOOKING_COLUMNS} from party_bookings where ${column} = $1 limit 1`,
    [value],
  );
  return (found.rows[0] as BookingRow | undefined) ?? null;
}

async function loadBookingParts(db: Sql, bookingId: string): Promise<{ addons: BookingAddonRow[]; waivers: BookingWaiverRow[] }> {
  const addons = await db.query(
    `select addon_id, addon_name, quantity, unit_price_cents, per_guest
     from party_booking_addons where booking_id = $1 order by per_guest, addon_name`,
    [bookingId],
  );
  const waivers = await db.query(
    `select role, signer_name, waiver_version
     from party_waivers where booking_id = $1 order by role`,
    [bookingId],
  );
  return { addons: addons.rows as BookingAddonRow[], waivers: waivers.rows as BookingWaiverRow[] };
}

/** Load a booking (with its add-ons + waivers) by its opaque public key, or null. */
export async function loadPartyBooking(db: Sql, bookingKey: string): Promise<LoadedPartyBooking | null> {
  const booking = await loadBookingByColumn(db, 'booking_key', bookingKey);
  if (!booking) return null;
  const { addons, waivers } = await loadBookingParts(db, booking.id);
  return { booking, addons, waivers };
}

export type StartBookingInput = {
  locationId: unknown;
  slotId: unknown;
  packageId: unknown;
  guestCount: unknown;
  childName: unknown;
  childAge: unknown;
  hostName: unknown;
  hostEmail: unknown;
  addons?: unknown;
  waiver?: Record<string, unknown>;
  clientKey?: unknown;
};

export type StartBookingResult = {
  bookingKey: string;
  status: 'booked';
  brand: 'goninja';
  locationId: string;
  schoolName: string;
  slotId: string;
  when: string;
  date: string;
  time: string;
  childName: string;
  childAge: string;
  guestCount: number;
  quote: PartyQuote;
  waiverSigned: boolean;
  reused: boolean;
  persisted: boolean;
  charged: false;
};

/** Resolve the client's chosen add-on ids/codes against the authoritative catalog. */
function resolveAddonSelection(catalog: PartyBookingCatalog, raw: unknown): PartyAddonOption[] {
  const list = Array.isArray(raw) ? raw : [];
  const wanted = new Set<string>();
  for (const item of list) {
    const id = typeof item === 'string'
      ? item
      : (item && typeof item === 'object'
          ? String((item as Record<string, unknown>).addonId ?? (item as Record<string, unknown>).id ?? (item as Record<string, unknown>).code ?? '')
          : '');
    const trimmed = id.trim();
    if (trimmed) wanted.add(trimmed);
  }
  if (!wanted.size) return [];
  const byId = new Map(catalog.addons.map(a => [a.addonId, a]));
  const byCode = new Map(catalog.addons.map(a => [a.code, a]));
  const chosen: PartyAddonOption[] = [];
  for (const key of wanted) {
    const addon = byId.get(key) || byCode.get(key);
    if (!addon) throw new CrmError(404, 'addon_not_found', 'That add-on is not available at this location.');
    if (!chosen.some(a => a.addonId === addon.addonId)) chosen.push(addon);
  }
  return chosen;
}

/**
 * Record a PENDING party booking from a public (no-login) request. Prices from
 * the authoritative catalog (never the client's numbers), requires a signed host
 * waiver, and is idempotent on `clientKey`. It writes the booking, one
 * party_booking_addons row per chosen add-on (with the per-guest quantity), and
 * the host waiver — and NEVER charges (charged is pinned false by the schema).
 */
export async function startPartyBooking(
  pool: Sql,
  input: StartBookingInput,
  opts: { asOf?: string } = {},
): Promise<StartBookingResult> {
  const body = input as unknown as Record<string, unknown>;
  assertNoSensitivePayload(body);

  const locationId = assertGoNinja(input.locationId as string);
  const catalog = await listPartyBookingCatalog(pool, { locationId, asOf: opts.asOf });

  const slot = catalog.slots.find(s => s.slotId === String(input.slotId || ''));
  if (!slot) throw new CrmError(404, 'slot_not_found', 'That party time is not open for booking.');
  const pkg = catalog.packages.find(p => p.packageId === String(input.packageId || ''));
  if (!pkg) throw new CrmError(400, 'bad_package', 'Pick a party package.');

  const child = splitChild(input.childName);
  const childAge = cleanAge(input.childAge);
  const hostName = cleanName(input.hostName, 'Your name');
  const hostEmail = cleanEmail(input.hostEmail);
  const guestCount = cleanGuestCount(input.guestCount);
  if (pkg.guestCapacity != null && guestCount > pkg.guestCapacity) {
    throw new CrmError(400, 'over_capacity', `${pkg.name} holds up to ${pkg.guestCapacity} guests.`);
  }

  const addons = resolveAddonSelection(catalog, input.addons);
  const quote = priceParty({ pkg, guestCount, addons });

  // A signed host waiver is required before a booking is recorded.
  const context = waiverContext(
    { id: 'party', brand: 'goninja', locationId, childFirst: child.childFirst, childLast: child.childLast } as unknown as PartyBooking,
    'host',
  );
  const waiver = acceptPartyWaiver(context, {
    signerName: (input.waiver && (input.waiver.signerName as unknown)) || hostName,
    accepted: input.waiver ? input.waiver.accepted ?? input.waiver.waiverAccepted : undefined,
    childName: child.childFirst + ' ' + child.childLast,
    childAge,
    guardianName: hostName,
  });

  const clientKey = input.clientKey ? String(input.clientKey).trim().slice(0, 120) : '';
  if (clientKey) {
    const existing = await loadBookingByColumn(pool, 'client_key', clientKey);
    if (existing) {
      return startResultFrom(catalog, existing, quote, slot, true);
    }
  }

  const bookingKey = newBookingKey();
  const inserted = await pool.query(
    `insert into party_bookings
       (slot_id, package_id, location_id, host_name, host_email, child_name, child_age,
        guest_count, status, payment_status, access_key_hash, booking_key, client_key,
        package_name, party_starts_at, party_ends_at, subtotal_cents, total_cents)
     values ($1, $2, $3, $4, $5, $6, $7, $8, 'booked', 'unpaid', $9, $10, $11, $12, $13, $14, $15, $16)
     returning id`,
    [
      slot.slotId, pkg.packageId, locationId, hostName, hostEmail,
      child.childFirst + ' ' + child.childLast, childAge, guestCount,
      accessKeyHash(bookingKey), bookingKey, clientKey || null,
      pkg.name, slot.startsAt || null, slot.endsAt || null, quote.subtotalCents, quote.totalCents,
    ],
  );
  const bookingId = String(inserted.rows[0].id);

  for (const addon of quote.addons) {
    await pool.query(
      `insert into party_booking_addons
         (booking_id, addon_id, quantity, unit_price_cents, addon_name, per_guest)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (booking_id, addon_id) do nothing`,
      [bookingId, addon.addonId, addon.quantity, addon.unitPriceCents, addon.name, addon.perGuest],
    );
  }

  await pool.query(
    `insert into party_waivers (booking_id, role, signer_name, waiver_version, signed_on)
     values ($1, 'host', $2, $3, $4)`,
    [bookingId, waiver.signerName, waiver.versionId, /^\d{4}-\d{2}-\d{2}$/.test(String(opts.asOf || '')) ? String(opts.asOf) : chicagoToday()],
  );

  const row: BookingRow = {
    id: bookingId,
    booking_key: bookingKey,
    client_key: clientKey || null,
    location_id: locationId,
    slot_id: slot.slotId,
    package_id: pkg.packageId,
    package_name: pkg.name,
    host_name: hostName,
    host_email: hostEmail,
    child_name: child.childFirst + ' ' + child.childLast,
    child_age: childAge,
    guest_count: guestCount,
    party_starts_at: slot.startsAt || null,
    party_ends_at: slot.endsAt || null,
    subtotal_cents: quote.subtotalCents,
    total_cents: quote.totalCents,
    status: 'booked',
    payment_status: 'unpaid',
    charged: false,
    created_at: null,
  };
  return startResultFrom(catalog, row, quote, slot, false);
}

function quoteFromLoaded(loaded: LoadedPartyBooking): PartyQuote {
  const packageCents = Math.max(0, Number(loaded.booking.subtotal_cents) - loaded.addons.reduce((s, a) => s + Number(a.quantity) * Number(a.unit_price_cents), 0));
  const priced: PricedAddon[] = loaded.addons.map(a => {
    const unit = Math.max(0, Number(a.unit_price_cents));
    const quantity = Math.max(1, Number(a.quantity));
    const lineCents = unit * quantity;
    const perGuest = a.per_guest === true;
    return {
      addonId: a.addon_id,
      code: a.addon_id,
      name: String(a.addon_name || 'Add-on'),
      perGuest,
      unitPriceCents: unit,
      quantity,
      lineCents,
      lineLabel: perGuest ? `${priceLabel(unit)} × ${quantity} guests = ${priceLabel(lineCents)}` : priceLabel(lineCents),
    };
  });
  const addonsCents = priced.reduce((s, a) => s + a.lineCents, 0);
  return {
    packageId: loaded.booking.package_id,
    packageName: String(loaded.booking.package_name || 'Birthday party'),
    packageCents: Math.max(0, packageCents),
    guestCount: Number(loaded.booking.guest_count),
    addons: priced,
    addonsCents,
    subtotalCents: Number(loaded.booking.subtotal_cents),
    totalCents: Number(loaded.booking.total_cents),
    totalLabel: priceLabel(Number(loaded.booking.total_cents)),
    discountCents: 0,
  };
}

function startResultFrom(
  catalog: PartyBookingCatalog,
  row: BookingRow,
  quote: PartyQuote,
  slot: PartySlotOption | undefined,
  reused: boolean,
): StartBookingResult {
  const date = slot ? slot.date : chicagoDay(row.party_starts_at);
  const time = slot ? slot.time : chicagoTime(row.party_starts_at);
  return {
    bookingKey: row.booking_key,
    status: 'booked',
    brand: 'goninja',
    locationId: String(row.location_id || catalog.locationId),
    schoolName: catalog.schoolName,
    slotId: row.slot_id,
    when: prettyPartyWhen(date, time),
    date,
    time,
    childName: row.child_name,
    childAge: row.child_age,
    guestCount: Number(row.guest_count),
    quote,
    waiverSigned: true,
    reused,
    persisted: true,
    charged: false,
  };
}

// --- Calendar + receipt (built; completion may deliver when enabled) --------

/** One VEVENT for the party, reusing the shared icsVevent builder. */
export function partyBookingCalendar(loaded: LoadedPartyBooking): string {
  const date = chicagoDay(loaded.booking.party_starts_at);
  const time = chicagoTime(loaded.booking.party_starts_at);
  const endDate = loaded.booking.party_ends_at ? chicagoDay(loaded.booking.party_ends_at) : date;
  const school = schoolLabel(String(loaded.booking.location_id || ''));
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Go Ninja//Birthday party booking preview//EN',
    ...icsVevent({
      uid: loaded.booking.booking_key + '@goninja.net',
      startDay: date,
      time,
      endDay: endDate,
      summary: (loaded.booking.child_name || 'Birthday party') + ' birthday party',
      location: school,
      description: 'Preview booking. Nothing was charged.',
      durationMinutes: DEFAULT_PARTY_DURATION_MIN,
    }),
    'END:VCALENDAR',
  ].join('\r\n');
}

export type PartyReceiptPayload = {
  invoiceNumber: string;
  brand: Brand;
  locationName: string;
  contactName: string;
  on: string;
  amountCents: number;
  amountLabel: string;
  lines: Array<{ label: string; amountCents: number; amountLabel: string }>;
  charged: false;
};

/** Build the receipt payload (package + each add-on line). Does NOT send. */
export function partyBookingReceipt(loaded: LoadedPartyBooking, on: string): PartyReceiptPayload {
  const quote = quoteFromLoaded(loaded);
  const lines: Array<{ label: string; amountCents: number; amountLabel: string }> = [];
  lines.push({
    label: `${loaded.booking.package_name || 'Birthday party'} — ${loaded.booking.child_name}`,
    amountCents: quote.packageCents,
    amountLabel: formatMoney(quote.packageCents),
  });
  for (const addon of quote.addons) {
    lines.push({
      label: addon.perGuest ? `${addon.name} (×${addon.quantity} guests)` : addon.name,
      amountCents: addon.lineCents,
      amountLabel: formatMoney(addon.lineCents),
    });
  }
  const amountCents = Number(loaded.booking.total_cents);
  return {
    invoiceNumber: loaded.booking.booking_key,
    brand: 'goninja',
    locationName: schoolLabel(String(loaded.booking.location_id || '')) || brandName('goninja'),
    contactName: loaded.booking.host_name,
    on,
    amountCents,
    amountLabel: formatMoney(amountCents),
    lines,
    charged: false,
  };
}

/** Gated DELIVERY seam — self-gates on AUTOMATION_DELIVERY_ENABLED via sendReceipt. */
export async function deliverPartyBookingReceipt(
  deps: TransactionalDeps,
  loaded: LoadedPartyBooking,
  on: string,
): Promise<TransactionalOutcome> {
  if ((deps.env as { PAYMENT_RECEIPTS_ENABLED?: string } | undefined)?.PAYMENT_RECEIPTS_ENABLED !== '1') {
    return { kind: 'receipt', status: 'disabled', channel: null, reason: 'flag_off', providerMessageId: null };
  }
  const payload = partyBookingReceipt(loaded, on);
  const payer: Recipient = { email: loaded.booking.host_email, emails: [loaded.booking.host_email] };
  const charge: ReceiptInfo = {
    brand: payload.brand,
    locationId: String(loaded.booking.location_id || ''),
    locationName: payload.locationName,
    amountCents: payload.amountCents,
    on,
    invoiceNumber: payload.invoiceNumber,
    transactionId: null, // a PREVIEW intent has no gateway transaction id
    purpose: 'Birthday party',
    logoUrl: undefined,
  };
  return sendReceipt(deps, { payer, charge, channels: ['email'] });
}

// --- Gated preview completion ----------------------------------------------

export type CompletePartyBookingResult =
  | { disabled: true; charged: false; persisted: false; mode: 'preview' }
  | {
      disabled: false;
      status: 'booked';
      bookingKey: string;
      mode: 'preview';
      charged: false;
      persisted: true;
      paymentIntent: { status: 'full_intent'; amountCents: number; charged: false; settled: false };
      receipt: PartyReceiptPayload;
      calendar: string;
      delivery: { enabled: boolean; sent: boolean; note: string };
    };

/**
 * Complete a party booking. GATED by PARTY_BOOKING_ENABLED:
 *   - OFF (default) ⇒ `{disabled:true}`, writes nothing, cannot charge.
 *   - ON ⇒ records a PREVIEW / no-charge payment INTENT (payment_status
 *     'full_intent'; the `charged` column stays false by a DB CHECK), then builds
 *     (does not necessarily send) the receipt + ICS.
 * There is no live-charge path here: this module imports no gateway submitter.
 * Idempotent — re-completing a booking returns the same confirmation.
 */
export async function completePartyBooking(
  pool: Sql,
  env: PartyBookingEnv,
  bookingKey: string,
  opts: { on?: string } = {},
): Promise<CompletePartyBookingResult> {
  if (!partyBookingEnabled(env)) {
    return { disabled: true, charged: false, persisted: false, mode: 'preview' };
  }
  const loaded = await loadPartyBooking(pool, bookingKey);
  if (!loaded) throw new CrmError(404, 'not_found', 'Booking not found.');
  if (loaded.booking.status === 'cancelled') throw new CrmError(409, 'cancelled', 'This booking was cancelled.');

  if (loaded.booking.payment_status === 'unpaid') {
    await pool.query(
      `update party_bookings set payment_status = 'full_intent'
       where id = $1 and payment_status = 'unpaid' and charged = false`,
      [loaded.booking.id],
    );
    loaded.booking.payment_status = 'full_intent';
  }

  const on = /^\d{4}-\d{2}-\d{2}$/.test(String(opts.on || '')) ? String(opts.on) : chicagoToday();
  const deliveryEnabled = env?.AUTOMATION_DELIVERY_ENABLED === '1';
  let confirmationSent = false;
  const mailOn = (env as { EMAIL_DELIVERY_ENABLED?: string } | null | undefined)?.EMAIL_DELIVERY_ENABLED === '1';
  if (mailOn && loaded.booking.host_email && loaded.booking.location_id) {
    try {
      const notice = await sendMemberNotice(env as never, {
        template: 'party_confirmation',
        channel: 'email',
        locationId: String(loaded.booking.location_id),
        to: loaded.booking.host_email,
        entityId: String(loaded.booking.booking_key),
        occurrence: 'booked',
        fields: {
          guardianName: String(loaded.booking.host_name || ''),
          memberName: String(loaded.booking.child_name || loaded.booking.host_name || ''),
          className: String(loaded.booking.package_name || 'Party'),
          whenLabel: loaded.booking.party_starts_at
            ? prettyPartyWhen(chicagoDay(loaded.booking.party_starts_at), chicagoTime(loaded.booking.party_starts_at))
            : '',
        },
      }, noticeDepsFor(pool, env as never));
      confirmationSent = notice.sent;
    } catch {
      confirmationSent = false;
    }
  }
  return {
    disabled: false,
    status: 'booked',
    bookingKey: loaded.booking.booking_key,
    mode: 'preview',
    charged: false,
    persisted: true,
    paymentIntent: { status: 'full_intent', amountCents: Number(loaded.booking.total_cents), charged: false, settled: false },
    receipt: partyBookingReceipt(loaded, on),
    calendar: partyBookingCalendar(loaded),
    delivery: {
      enabled: deliveryEnabled,
      sent: confirmationSent,
      note: confirmationSent
        ? 'Party confirmation was handed to the outbound queue.'
        : deliveryEnabled
        ? 'Delivery is enabled; call deliverPartyBookingReceipt to send. Completion itself never sends.'
        : 'Delivery is gated off (AUTOMATION_DELIVERY_ENABLED). The receipt is built but not sent.',
    },
  };
}

// --- Public dispatcher (no auth) --------------------------------------------

/** True for any /v1/public/party-booking/* path. */
/** GET /v1/parties/bookings — staff list of real party bookings. */
export function isStaffPartyListPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'parties' && parts[2] === 'bookings' && parts.length === 3;
}

/**
 * List real party_bookings for staff, scoped to the actor's Go Ninja schools.
 * Read-only; never charges. locationId '' lists every school the actor can see.
 */
export async function listStaffPartyBookings(
  pool: SqlPool,
  actor: ActorLike,
  locationId: string,
): Promise<{ status: number; body: unknown }> {
  assertStaff(actor);
  const loc = String(locationId || '');
  if (loc) assertGoNinja(loc);
  const rows = await pool.query(
    // A time that is only held has no start of its own yet, so the slot's is used.
    `select * from (
       select ${BOOKING_COLUMNS}, coalesce(party_starts_at, (select s.starts_at from party_slots s where s.id = party_bookings.slot_id)) as at
         from party_bookings where ($1 = '' or location_id = $1)) b
     order by at desc nulls last limit 200`,
    [loc],
  );
  const bookings = (rows.rows as Array<BookingRow & { at: unknown }>)
    .filter(r => canSee(actor, String(r.location_id)))
    .map(r => ({
      bookingKey: String(r.booking_key),
      locationId: String(r.location_id),
      school: schoolLabel(String(r.location_id)),
      packageName: String(r.package_name || ''),
      childName: String(r.child_name || ''),
      guestCount: Number(r.guest_count || 0),
      when: r.at ? prettyPartyWhen(chicagoDay(r.at), chicagoTime(r.at)) : '',
      status: String(r.status || ''),
      // Older pages show "Unpaid" when `charged` is false. It is only said here: the column stays false.
      ...(moneyReaches(actor as Actor, String(r.location_id))
        ? { paymentStatus: String(r.payment_status || ''), charged: String(r.payment_status) === 'paid' }
        : { paymentStatus: '', charged: null }),
    }));
  return { status: 200, body: { bookings, charges: false } };
}

export function isPartyBookingPath(parts: string[]): boolean {
  return parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'party-booking';
}

export type PartyBookingDispatchResult = { status: number; body: unknown; text?: string; contentType?: string };

function partyBookingContact(body: Record<string, unknown>): Record<string, unknown> {
  return (body.contact && typeof body.contact === 'object' ? body.contact : body) as Record<string, unknown>;
}

export async function handlePartyBooking(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  body: Record<string, unknown>;
  env: PartyBookingEnv;
  pool: SqlPool;
  asOf?: string;
  clientIp?: string;
}): Promise<PartyBookingDispatchResult> {
  const { method, parts, search, body, env, pool } = input;
  const db = pool as unknown as Sql;
  const asOf = /^\d{4}-\d{2}-\d{2}$/.test(String(input.asOf || search.get('asOf') || ''))
    ? String(input.asOf || search.get('asOf'))
    : chicagoToday();

  // GET /v1/public/party-booking/options?locationId=goninjaW — bookable catalog.
  if (method === 'GET' && parts.length === 4 && parts[3] === 'options') {
    const catalog = await listPartyBookingCatalog(db, { locationId: search.get('locationId') || '', asOf });
    return { status: 200, body: { catalog, enabled: partyBookingEnabled(env), charges: false, persisted: false } };
  }

  // POST /v1/public/party-booking/book — record a PENDING booking.
  if (method === 'POST' && parts.length === 4 && parts[3] === 'book') {
    const contact = partyBookingContact(body);
    await assertPublicWriteLimits(db, env as PublicGuardEnv, {
      endpoint: 'party_book', ip: input.clientIp, email: contact.email ?? contact.hostEmail ?? body.hostEmail, target: 'all', perTarget: 60,
    });
    const result = await startPartyBooking(db, {
      locationId: body.locationId,
      slotId: body.slotId,
      packageId: body.packageId,
      guestCount: body.guestCount,
      childName: body.childName,
      childAge: body.childAge,
      hostName: contact.name ?? contact.hostName ?? body.hostName,
      hostEmail: contact.email ?? contact.hostEmail ?? body.hostEmail,
      addons: body.addons,
      waiver: (body.waiver && typeof body.waiver === 'object' ? body.waiver : body) as Record<string, unknown>,
      clientKey: body.clientKey ?? contact.clientKey,
    }, { asOf });
    return { status: result.reused ? 200 : 201, body: { booking: result, charges: false } };
  }

  const bookingKey = String(parts[4] || '');

  // POST /v1/public/party-booking/book/:key/complete — GATED preview completion.
  if (method === 'POST' && parts.length === 6 && parts[3] === 'book' && parts[5] === 'complete') {
    assertNoSensitivePayload(body);
    const result = await completePartyBooking(db, env, bookingKey, { on: asOf });
    return { status: 200, body: result };
  }

  // GET /v1/public/party-booking/book/:key/calendar.ics — one VEVENT.
  if (method === 'GET' && parts.length === 6 && parts[3] === 'book' && parts[5] === 'calendar.ics') {
    const loaded = await loadPartyBooking(db, bookingKey);
    if (!loaded) throw new CrmError(404, 'not_found', 'Booking not found.');
    return { status: 200, body: null, text: partyBookingCalendar(loaded), contentType: 'text/calendar; charset=utf-8' };
  }

  // GET /v1/public/party-booking/book/:key/receipt — the built receipt (not sent).
  if (method === 'GET' && parts.length === 6 && parts[3] === 'book' && parts[5] === 'receipt') {
    const loaded = await loadPartyBooking(db, bookingKey);
    if (!loaded) throw new CrmError(404, 'not_found', 'Booking not found.');
    return { status: 200, body: { receipt: partyBookingReceipt(loaded, asOf), status: loaded.booking.status, charges: false } };
  }

  throw new CrmError(404, 'not_found', 'Unknown party booking route.');
}
