/**
 * Birthday party RSVP. Sample rows only.
 * PARTY_RSVP_ENABLED stays off. Nothing here writes a booking, charges a card, or sends a message.
 * The public page reuses the event slug host from event-links.ts.
 * The host list is a separate unguessable token.
 */
import { randomBytes } from 'node:crypto';
import { CrmError } from './errors.ts';
import { assertEventSlug, chicagoToday, publicEventUrl, schoolLabel, uniqueEventSlug } from './event-links.ts';
import { acceptPartyWaiver, requiredPartyWaivers, type PartyWaiverContext } from './party-waiver.ts';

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
  return {
    title: 'RSVP for ' + full + ' Birthday Party',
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
    publicUrl: publicEventUrl(row.brand, row.slug),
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
