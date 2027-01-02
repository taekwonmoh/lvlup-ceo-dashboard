/**
 * Go Ninja birthday parties in words: where, how to reach us, what to know, and the rules.
 * Also the shapes the party API answers with. No price is here: it is in party_packages.
 */
import { CrmError } from './errors.ts';

export const PARTY_LOCATIONS = ['goninjaW', 'goninjaV'] as const;
export type PartyLocation = (typeof PARTY_LOCATIONS)[number];
export const isPartyLocation = (id: unknown): id is PartyLocation => (PARTY_LOCATIONS as readonly unknown[]).includes(id);

export const PARTY_MINUTES = 105;
export const SET_UP_MINUTES = 15;
export const MAX_CHILDREN = 25;
export const INCLUDED_CHILDREN = 20;
export const EXTRA_CHILD_CENTS = 500;
/** The one price that is sold. The other rows in party_packages are not. */
export const PARTY_PACKAGE = 'Ninja Party';
/** A child younger than this is on the list and does not take a spot. */
export const COUNTS_FROM_AGE = 4;

/** SQL: a booking that was not canceled. It is here so the payment code can read it without a page of the parties. */
export const LIVE = `status not in ('cancelled', 'canceled')`;

export const PARTY_PHONE = '(608) 602-4300';
export const PARTY_TEXT = '(608) 200-5253';
export const PARTY_EMAIL = 'contact@letsgoninja.com';
const SITE = 'https://goninja.net';

type Place = { school: string; placeName: string; address: string };
const PLACES: Record<PartyLocation, Place> = {
  goninjaW: { school: 'Waunakee', placeName: 'Go Ninja Waunakee', address: '1100 Frank H Street, Suite 10, Waunakee, WI 53597' },
  goninjaV: { school: 'Verona', placeName: 'Go Ninja Verona', address: '1155 Clarity Street, Suite 203, Verona, WI 53593' },
};

export function partyPlace(locationId: string): Place & { mapUrl: string } {
  if (!isPartyLocation(locationId)) throw new CrmError(400, 'bad_location', 'Choose Go Ninja Waunakee or Go Ninja Verona.');
  const place = PLACES[locationId];
  return { ...place, mapUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${place.placeName}, ${place.address}`)}` };
}

type LinkCodes = Record<string, any>;
/** The links from before the short ones. They work forever. */
export const longGuestLink = (party: LinkCodes) => `${SITE}/party-rsvp#${party.guest_code}`;
/** The short link of the row of a party, or its long one when it has no short one. */
export const guestLink = (party: LinkCodes) => (party.guest_short ? `${SITE}/p/${party.guest_short}` : longGuestLink(party));
export const hostLink = (party: LinkCodes) => (party.host_short ? `${SITE}/h/${party.host_short}` : `${SITE}/party-host#${party.host_code}`);

export const dollars = (cents: number) => '$' + (cents % 100 ? (cents / 100).toFixed(2) : String(cents / 100));

/** "10:45 AM" */
export function clock(time: string): string {
  const [hour, minute] = time.split(':').map(Number);
  return `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
}
/** "Sat Mar 13, 2027" */
export function dayWords(date: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
    .format(new Date(date + 'T12:00:00Z')).replace(',', '');
}
export const partyWhen = (date: string, time: string) => `${dayWords(date)} at ${clock(time)}`;

const PLACEHOLDER_FIRST = /^(rsvp|family|birthday|party|guest|host|ninja|available|booking)$/i;

/** A child's first name that can stand in a party title. Empty when it is a surname, a placeholder, or a whole party title. */
export function usablePartyFirstName(raw: unknown, hostLast = ''): string {
  let name = String(raw || '').trim().replace(/['’]s$/i, '').trim();
  if (!name || /birthday\s+party/i.test(name)) return '';
  name = name.split(/\s+/)[0] || '';
  if (!name || PLACEHOLDER_FIRST.test(name)) return '';
  if (hostLast && name.toLowerCase() === hostLast.toLowerCase()) return '';
  return name;
}

/**
 * The name families see for a party: the child's first name, or "Birthday Party".
 * A surname, "RSVP", or a saved title is never used.
 */
export function partyPublicName(party: Record<string, any>): string {
  const hostLast = String(party.host_name || '').trim().split(/\s+/).slice(-1)[0] || '';
  const storedFirst = String(party.child_first || '').trim();
  const storedLast = String(party.child_last || '').trim();
  let first = usablePartyFirstName(storedFirst, storedLast ? '' : hostLast);
  if (!first) {
    const fromChild = String(party.child_name || '').trim().replace(/['’]s\s+birthday\s+party.*$/i, '').trim();
    first = usablePartyFirstName(fromChild, hostLast);
  }
  const second = usablePartyFirstName(party.second_child?.first, '');
  if (first && second && second.toLowerCase() !== first.toLowerCase()) return `${first} and ${second}'s Birthday Party`;
  if (first) return `${first}'s Birthday Party`;
  return 'Birthday Party';
}

/** First name for the guest page. Empty when the stored name is a placeholder or a surname-only title. */
export function partyChildFirstName(party: Record<string, any>): string {
  const title = partyPublicName(party);
  if (title === 'Birthday Party') return '';
  return title.replace(/'s Birthday Party$/, '').split(' and ')[0] || '';
}

const SOCKS = 'Grip socks are required on the course. They are $6 on-site, credit card only. Bare feet and shoes are not allowed on the course.';
const ARRIVE = 'Please do not arrive more than 5 minutes before the party starts. Check in at the front desk.';
const parking = (school: string) => `Park in the striped Go Ninja zone at the back of the ${school} lot. Use those back-of-lot stalls, then come in the front door.`;
const AT_DESK = 'A parent signs the waiver for each child at the front desk.';

/** For the family that booked. */
export function hostGoodToKnow(locationId: string): string[] {
  const { school } = partyPlace(locationId);
  return [
    'The party is 1 hour 45 minutes. You can come 15 minutes before it starts to set up.',
    `Up to ${MAX_CHILDREN} children, ages 4 and up, with the birthday child. Adults do not count.`,
    `${INCLUDED_CHILDREN} children are included, with the birthday child. Each child above ${INCLUDED_CHILDREN}, up to ${MAX_CHILDREN}, is ${dollars(EXTRA_CHILD_CENTS)}, paid at the party.`,
    'A younger brother or sister who stays with a parent and does not use the course does not count.',
    SOCKS,
    'The party room has two picnic tables and chairs along one wall for cake and gifts. Guests take turns on the course.',
    parking(school),
  ];
}

/** For the guests. */
export function guestGoodToKnow(locationId: string, waiverHere: boolean): string[] {
  const { school } = partyPlace(locationId);
  return ['The course is for children ages 4 and up.', SOCKS, ARRIVE, ...(waiverHere ? [] : [AT_DESK]), parking(school)];
}

export type CancelRule = { fullRefundDays: number; cancelFeeCents: number };
export const cancelRuleWords = (rule: CancelRule) =>
  `Cancel ${rule.fullRefundDays} or more days before the party and you get everything back. Cancel later than that and there is a ${dollars(rule.cancelFeeCents)} fee.`;

// ---------------------------------------------------------------------------
// What the API answers with. A page ignores anything it does not know.
// ---------------------------------------------------------------------------

export type Child = { first: string; last: string; age: number | string };
export type PartyDetails = {
  child: Child;
  secondChild: Child | null;
  allergies: string;
  notes: string;
  childrenExpected: number | null;
  agreedAt: string | null;
};
export type PartyQuote = {
  slotId: string; locationId: string; date: string; time: string; end: string;
  partyCents: number; lateFeeCents: number; taxCents: number; cardFeeCents: number; totalCents: number;
};
export type PaidHow = 'card' | 'gymdesk' | 'outside';
export type Confirmation = {
  invoiceNumber: string; paidOn: string; school: string; date: string | null; time: string | null; end: string | null; setUpFrom: string | null;
  placeName: string; address: string; mapUrl: string; childFirst: string; secondChildFirst: string | null; hostName: string; childrenExpected: number | null;
  lines: Array<{ label: string; amountCents: number }>; totalCents: number; methodLabel: string;
  guestLink: string | null; hostLink: string | null; goodToKnow: string[]; cancelRule: string;
  phone: string; text: string; email: string; receiptEmail: string | null; needsCall?: true; canceled?: true; message?: string;
};
export type BoardParty = {
  id: string; childName: string; childAge: string; hostName: string; hostPhone?: string; hostEmail?: string;
  children: number; maxChildren: number; paid?: PaidHow; needsCheck: boolean; needsCheckReason: string | null; waiversSigned: number; waiversMissing: number;
};
export type BoardTime = {
  slotId: string; date: string; time: string; end: string; state: 'open' | 'booked' | 'checking' | 'closed';
  reason: 'staff' | 'gymdesk' | null; note: string | null; party: BoardParty | null;
};
export type PartyMay = { times: boolean; book: boolean; takeCard: boolean; outside: boolean; move: boolean; cancel: boolean; settings: boolean };
export type PartyGuest = {
  id: string; first: string; last: string; age: string; toddler: boolean; isBirthdayChild: boolean;
  parentName: string; parentEmail?: string; parentPhone?: string | null;
  /** What the family typed. */
  allergyNote: string;
  /** What staff wrote. The family never sees it. */
  deskNote: string;
  /** The child it was written for, and whether that is another name than the one on this line. */
  deskNoteFor: string | null; deskNoteForAnother: boolean;
  /** GymDesk's name for this line, when the family gave another one. */
  gymdeskName: string | null;
  /** Nobody answered for this line yet, and these children were answered for with the same email. */
  askAbout: string | null;
  /** Nobody answered for this line yet, and somebody with another email answered for a child of this name. */
  sameNameAnswered: boolean;
  /** The other children of the same answer on the guest page. */
  answeredWith: string[];
  waiver: 'signed' | 'at_desk'; waiverSigner: string | null; waiverSignedAt: string | null; status: 'rsvp' | 'cancelled';
};
