/**
 * Go Ninja birthday party flow.
 * Slot hold → details → sandbox payment → one RSVP page for that date/time.
 * Messages and Slack stay off unless a flag is exactly "1". Those flags are
 * not Worker settings. TINYURL_API_TOKEN is the only new secret, and it is
 * optional. Nothing here calls Authorize.net production or sends a message
 * by itself.
 */
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { CrmError } from './errors.ts';
import { findCardPayload } from './card-guard.ts';
import { partyPageUrl, schoolLabel } from './event-links.ts';
import { acceptPartyWaiver } from './party-waiver.ts';
import { processingFeeCents } from './qbo-export.ts';
import { computeTax, type TaxCategoryToggles } from './tax.ts';
import { assignPartyShortLink, type ShortLinkOutcome, type TinyUrlClient, type TinyUrlEnv } from './tinyurl.ts';
import { prettyPartyWhen } from './parties.ts';

const PHONE_LINK = new RegExp('\\b(?:' + ['t', 'e', 'l'].join('') + '|' + ['s', 'm', 's'].join('') + '):', 'i');

export const PARTY_SLOT_MINUTES = 105;
export const PARTY_CAPACITY = 25;
export const HOLD_TTL_MS = 15 * 60 * 1000;
export const PARTY_SLACK_CHANNEL = 'C0C2K6S0GCT';
export const SOCKS_LINE = 'Grip socks are required on the course. They are $6 on-site, credit card only. Bare feet and shoes are not allowed on the course.';
export const DROPOFF_LINE = 'Guests: please do not arrive more than 5 minutes before the party starts. Check in at the front desk.';
export const GUEST_DROPOFF_LINE = 'Please do not arrive more than 5 minutes before the party starts. Guests who RSVP in advance do not need a parent/guardian to stay for check-in.';
export const PARTY_PRICE_CENTS = { goninjaW: 29900, goninjaV: 27900 } as const;
export const TIP_LINE = 'Tips are appreciated but never expected. You can tip party staff in cash, or by credit card on the on-site Square terminal.';
export const HEADCOUNT_FAQ = 'Every child using the course counts toward the 25 spots. A toddler sibling who stays with a parent and does not use the course does not count. Adults who are only watching do not RSVP and do not sign a waiver.';
export const SEATING_LINE = 'The party room has two picnic tables and chairs along one wall for cake and gifts. Guests take turns on the course.';
export const INCLUDED_LINE = "What's Included: 20 participating ninjas, up to 25 total including the birthday child. Each additional guest over 20 is $5. Private ninja course, a dedicated party host, the party room, setup, and cleanup.";
export const PERKS_LINE = "We'll give the birthday ninja a FREE pair of Go Ninja grip socks and a Go Ninja headband. You'll also receive a 20% discount on Go Ninja merchandise on the day of the party — just let us know when you arrive if you'd like to shop!";
export const INVITATION_LINK = 'https://drive.google.com/file/d/1JPCpdfl21qi1rNHj__8EYjV3h9IHda1M/view?usp=drivesdk';
export const CANCEL_POLICY_LINE = 'Cancellation policy: Cancel with 21 or more days notice for a full refund. Cancellations under 21 days have a $100 cancellation fee.';
export const TIP_PERCENTS = [10, 15, 20] as const;

export type FlowState = 'open' | 'booked' | 'paid' | 'rsvp_open' | 'canceled';
export type ShortStatus = ShortLinkOutcome['status'];
export type MessageKind = 'confirmation' | 'reminder_7d' | 'reminder_1d' | 'thank_you' | 'rsvp_guest';

export type PartyFlowEnv = TinyUrlEnv & {
  AUTHORIZENET_MODE?: string;
  AUTHORIZENET_LIVE?: string;
  BILLING_CHARGES_ENABLED?: string;
  CRM_TOKEN_SECRET?: string;
  /** Not a Worker setting. Off unless this is exactly "1". Email still needs EMAIL_DELIVERY_ENABLED. */
  PARTY_MESSAGES?: string;
  /** Not a Worker setting. Off unless this is exactly "1". */
  PARTY_SLACK?: string;
  EMAIL_DELIVERY_ENABLED?: string;
  SMS_DELIVERY_ENABLED?: string;
  SLACK_ADS_WEBHOOK_SECRET?: string;
  OUTBOUND_MODE?: string;
  AUTHORIZENET_API_LOGIN_ID?: string;
  AUTHORIZENET_TRANSACTION_KEY?: string;
  CRM_PARKED?: string;
};

export function flagOn(env: PartyFlowEnv | null | undefined, key: 'EMAIL_DELIVERY_ENABLED' | 'SMS_DELIVERY_ENABLED'): boolean {
  return env?.[key] === '1';
}

export function messagesEnabled(env?: PartyFlowEnv | null): boolean {
  return env?.PARTY_MESSAGES === '1' && flagOn(env, 'EMAIL_DELIVERY_ENABLED');
}

export function slackEnabled(env?: PartyFlowEnv | null): boolean {
  return env?.PARTY_SLACK === '1';
}

export function partyPriceCents(locationId: string): number {
  if (locationId === 'goninjaW') return PARTY_PRICE_CENTS.goninjaW;
  if (locationId === 'goninjaV') return PARTY_PRICE_CENTS.goninjaV;
  throw new CrmError(400, 'not_goninja', 'Pick a Go Ninja school.');
}

export function addMinutes(hhmm: string, minutes: number): string {
  const [h, m] = hhmm.split(':').map(Number);
  const total = h * 60 + m + minutes;
  const hh = Math.floor(total / 60) % 24;
  const mm = total % 60;
  return String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0');
}

/** Weekend 10:45, 1:00, 3:15 and Friday 6:15 PM. Each block is 105 minutes. */
export function standardPartyStarts(): Array<{ dow: number; time: string; end: string }> {
  const weekend = ['10:45', '13:00', '15:15'];
  const rows = [{ dow: 5, time: '18:15' }];
  for (const time of weekend) {
    rows.push({ dow: 6, time });
    rows.push({ dow: 0, time });
  }
  return rows.map(row => ({ ...row, end: addMinutes(row.time, PARTY_SLOT_MINUTES) }));
}

export type PriceQuote = {
  packageCents: number;
  taxCents: number;
  feeCents: number;
  totalCents: number;
  depositCents: 0;
};

/** Party category stays tax-exempt unless the caller passes a rate and taxable:true. Card fee uses the existing 2.9% + $0.30 helper. */
export function quotePartyPrice(
  locationId: string,
  rateBps = 0,
  taxable = false,
  settings?: { rateMilli?: number; categories?: TaxCategoryToggles | null } | null,
): PriceQuote {
  const packageCents = partyPriceCents(locationId);
  const saved = settings && settings.categories ? settings.categories : null;
  const taxOn = saved ? saved.parties === true : taxable;
  const tax = computeTax([{
    description: 'Birthday party',
    quantity: 1,
    unitAmountCents: packageCents,
    category: 'party',
    taxable: taxOn,
  }], saved ? 0 : rateBps, saved ? { rateMilli: settings?.rateMilli ?? rateBps * 10, categories: saved } : undefined);
  const feeCents = processingFeeCents(tax.totalCents, 'card');
  return {
    packageCents,
    taxCents: tax.taxCents,
    feeCents,
    totalCents: tax.totalCents + feeCents,
    depositCents: 0,
  };
}

export function goninjaPartyTitle(childFirst: string, hostLast: string): string {
  const first = String(childFirst || '').trim();
  if (first) return first + "'s Birthday Party";
  const last = String(hostLast || '').trim() || 'Family';
  return last + ' Family Birthday Party';
}

/** Birthday child, or both twins, for titles, confirmation copy, and Slack. */
export function birthdayChildLabel(childFirst: string, twinFirst = ''): string {
  const first = String(childFirst || '').trim();
  const twin = String(twinFirst || '').trim();
  if (first && twin) return first + ' and ' + twin;
  return first;
}

export function guestHeadline(childFirst: string, twinFirst = ''): string {
  const first = String(childFirst || '').trim() || 'our guest';
  const twin = String(twinFirst || '').trim();
  if (twin) return "Celebrate " + first + " and " + twin + "'s Birthday at Go Ninja!";
  return "Celebrate " + first + "'s Birthday at Go Ninja!";
}

export function schoolAddress(locationId: string): string {
  if (locationId === 'goninjaW') return '1100 Frank H Street, Suite 10, Waunakee, WI 53597';
  if (locationId === 'goninjaV') return '1155 Clarity Street, Suite 203, Verona, WI 53593';
  throw new CrmError(400, 'not_goninja', 'Pick a Go Ninja school.');
}

export function hostPortalPath(hostToken: string): string {
  return '/host/' + String(hostToken || '');
}

export function smsConsentCopy(locationId: string): string {
  if (locationId === 'goninjaW') return 'I agree to receive texts from Go Ninja Waunakee about this party. Reply STOP to opt out.';
  if (locationId === 'goninjaV') return 'I agree to receive texts from Go Ninja Verona about this party. Reply STOP to opt out.';
  throw new CrmError(400, 'not_goninja', 'Go Ninja text consent is only for a Go Ninja school.');
}

export function parkingLine(locationId: string): string {
  if (locationId === 'goninjaV') {
    return 'Park in the striped Go Ninja zone at the back of the Verona lot. Use those back-of-lot stalls, then come in the front door.';
  }
  if (locationId === 'goninjaW') {
    return 'Park in the striped Go Ninja zone at the back of the Waunakee lot. Use those back-of-lot stalls, then come in the front door.';
  }
  throw new CrmError(400, 'not_goninja', 'Pick a Go Ninja school.');
}

export function tipPresets(priceCents: number): Array<{ percent: 10 | 15 | 20; amountCents: number }> {
  return TIP_PERCENTS.map(percent => ({
    percent,
    amountCents: Math.round(priceCents * percent / 100),
  }));
}

export type RefundRule = {
  mode: 'staff_approval';
  automaticRefund: false;
  note: string;
};

export function partyRefundRule(): RefundRule {
  return {
    mode: 'staff_approval',
    automaticRefund: false,
    note: 'Reschedule and cancel requests wait for staff. Nothing is refunded automatically.',
  };
}

const PLACEHOLDER = /\{\{(partyName|when|shortLink|school|tipLine|headcountFaq|seating|parking|tipLink|hostLink|address|socks|dropoff|guestDropoff|included|perks|invitationLink|cancelPolicy)\}\}/g;

export function defaultTemplate(kind: MessageKind, locationId: string): { subject: string; body: string; enabled: false } {
  const school = schoolLabel(locationId) || 'Go Ninja';
  if (kind === 'confirmation') {
    return {
      enabled: false,
      subject: 'Your party at ' + school,
      body: [
        '{{partyName}}',
        '{{when}}',
        '{{address}}',
        '',
        'Share the RSVP page:',
        '{{shortLink}}',
        'See who has RSVP\'d: {{hostLink}}',
        '',
        'What\'s Included',
        '{{included}}',
        '',
        'Birthday Ninja Perks',
        '{{perks}}',
        '',
        'Invitation download:',
        '{{invitationLink}}',
        '',
        '{{headcountFaq}}',
        '',
        '{{socks}}',
        '{{dropoff}}',
        '',
        '{{tipLine}}',
        '',
        '{{seating}}',
        '{{parking}}',
        '',
        'Cancellation policy',
        '{{cancelPolicy}}',
      ].join('\n'),
    };
  }
  if (kind === 'reminder_7d' || kind === 'reminder_1d') {
    const when = kind === 'reminder_7d' ? 'in about a week' : 'tomorrow';
    return {
      enabled: false,
      subject: 'Party reminder from ' + school,
      body: ['{{partyName}} is ' + when + '.', '{{when}}', '{{address}}', '', '{{shortLink}}', '{{hostLink}}', '', '{{headcountFaq}}', '{{socks}}'].join('\n'),
    };
  }
  if (kind === 'thank_you') {
    return {
      enabled: false,
      subject: 'Thank you from ' + school,
      body: ['Thank you for celebrating with {{school}}.', '', '{{tipLine}}'].join('\n'),
    };
  }
  return {
    enabled: false,
    subject: 'You are on the list for {{partyName}}',
    body: 'You are on the list for {{partyName}} at {{school}}.\n{{when}}\n{{address}}\n\n{{socks}}\n{{guestDropoff}}\n\n{{shortLink}}',
  };
}

export function renderTemplate(body: string, fields: Record<string, string>): string {
  const text = body.replace(PLACEHOLDER, (_all, key: string) => fields[key] || '');
  if (/\/v1\//.test(text) || PHONE_LINK.test(text)) {
    throw new CrmError(400, 'bad_template', 'A party message cannot include an internal link or a phone link.');
  }
  return text;
}

export type RenderedMessage = { kind: MessageKind; subject: string; text: string; enabled: false; sent: false; to?: string };

export function renderPartyMessage(kind: MessageKind, locationId: string, fields: Record<string, string>, override?: { subject: string; body: string } | null): RenderedMessage {
  const base = defaultTemplate(kind, locationId);
  const subject = renderTemplate(override?.subject || base.subject, fields);
  const body = override?.body || base.body;
  return { kind, subject, text: renderTemplate(body, fields), enabled: false, sent: false };
}

function cleanPiece(value: unknown, label: string, min = 1): string {
  const text = String(value || '').trim().replace(/\s+/g, ' ');
  if (text.length < min || text.length > 80) throw new CrmError(400, 'bad_name', label + ' is required.');
  if (/@/.test(text) || PHONE_LINK.test(text) || /\d{3}[-.\s]?\d{3}/.test(text)) {
    throw new CrmError(400, 'bad_name', label + ' should be a name.');
  }
  return text;
}

function cleanOptional(value: unknown, label: string): string {
  const text = String(value || '').trim().replace(/\s+/g, ' ');
  if (!text) return '';
  if (text.length > 500) throw new CrmError(400, 'bad_note', label + ' is too long.');
  if (PHONE_LINK.test(text) || /\d{3}[-.\s]?\d{3}[-.\s]?\d{4}/.test(text)) {
    throw new CrmError(400, 'bad_note', label + ' cannot include a phone number.');
  }
  return text;
}

function cleanEmail(value: unknown): string {
  const email = String(value || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new CrmError(400, 'bad_email', 'Add a host email.');
  return email;
}

function cleanPhone(value: unknown): string {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) return digits.slice(1);
  if (digits.length !== 10) throw new CrmError(400, 'bad_phone', 'Add a host phone.');
  return digits;
}

function cleanAge(value: unknown): string {
  const age = String(value || '').trim();
  const n = Number(age);
  if (!/^\d{1,2}$/.test(age) || n < 1 || n > 17) throw new CrmError(400, 'bad_age', 'Add the child’s age.');
  return String(n);
}

export type BirthdayChild = { first: string; last: string; age: string };

export type PartyDetails = {
  childFirst: string;
  childLast: string;
  childAge: string;
  twinFirst: string;
  twinLast: string;
  twinAge: string;
  children: BirthdayChild[];
  hostEmail: string;
  hostFirst: string;
  hostLast: string;
  theme: string;
  allergies: string;
  notes: string;
  guestCount: number;
};

export function readPartyDetails(input: Record<string, unknown>, hostLastFallback = ''): PartyDetails {
  if (findCardPayload(input)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. Use an Accept.js sandbox token.');
  const hostEmail = cleanEmail(input.hostEmail ?? input.email);
  const hostName = cleanPiece(input.hostName ?? input.parentName, 'Your name', 2);
  const hostBits = hostName.split(' ');
  const hostFirst = hostBits[0];
  const hostLast = hostBits.length > 1 ? hostBits.slice(1).join(' ') : cleanPiece(input.hostLast || hostLastFallback, 'Your last name', 2);
  const children: BirthdayChild[] = [];
  if (Array.isArray(input.children) && input.children.length) {
    for (const row of input.children as Array<Record<string, unknown>>) {
      const first = cleanPiece(row.first ?? row.childFirst ?? row.name, 'The birthday child’s first name');
      const rawLast = String((row.last ?? row.childLast) || '').trim();
      children.push({
        first,
        last: rawLast ? cleanPiece(rawLast, 'The child’s last name') : hostLast,
        age: cleanAge(row.age ?? row.childAge),
      });
    }
  } else {
    const childFirst = cleanPiece(input.childFirst ?? input.childName, 'The birthday child’s first name');
    const rawLast = String(input.childLast || '').trim();
    children.push({
      first: childFirst,
      last: rawLast ? cleanPiece(rawLast, 'The child’s last name') : hostLast,
      age: cleanAge(input.childAge ?? input.age),
    });
    const twinFirstRaw = String(input.twinFirst || '').trim();
    if (twinFirstRaw) {
      const twinLastRaw = String(input.twinLast || '').trim();
      children.push({
        first: cleanPiece(twinFirstRaw, 'The second birthday child’s first name'),
        last: twinLastRaw ? cleanPiece(twinLastRaw, 'The second child’s last name') : hostLast,
        age: cleanAge(input.twinAge || input.childAge || input.age),
      });
    }
  }
  if (children.length > 4) throw new CrmError(400, 'bad_name', 'Add up to four birthday children.');
  const guestCount = Math.round(Number(input.guestCount ?? children.length));
  if (!Number.isFinite(guestCount) || guestCount < children.length || guestCount > PARTY_CAPACITY) {
    throw new CrmError(400, 'bad_guest_count', 'Guest count has to be between the birthday children and 25.');
  }
  return {
    childFirst: children[0].first,
    childLast: children[0].last,
    childAge: children[0].age,
    twinFirst: children[1]?.first || '',
    twinLast: children[1]?.last || '',
    twinAge: children[1]?.age || '',
    children,
    hostEmail,
    hostFirst,
    hostLast,
    theme: cleanOptional(input.theme, 'Theme'),
    allergies: cleanOptional(input.allergies ?? input.allergyNote, 'Allergies'),
    notes: cleanOptional(input.notes, 'Notes'),
    guestCount,
  };
}

export type FlowSlot = {
  id: string;
  locationId: string;
  date: string;
  time: string;
  end: string;
  status: 'open' | 'held' | 'closed' | 'inactive';
  heldAt?: string;
};

export type FlowGuest = {
  id: string;
  childFirst: string;
  childLast: string;
  age: string;
  role: 'participant' | 'toddler';
  countsTowardCap: boolean;
  waiverSigned: boolean;
  waiverSigner: string;
  parentName: string;
  parentEmail: string;
  leadId: string;
  token: string;
  status: 'rsvp' | 'cancelled';
  birthday: boolean;
  allergyNote: string;
};

export type FlowTip = {
  id: string;
  amountCents: number;
  percent: number | null;
  staffName: string;
  staffId: string | null;
  sandboxTxnId: string;
  charged: false;
};

export type FlowActivity = { id: string; kind: string; summary: string; at: string };

export type FlowBooking = {
  id: string;
  bookingKey: string;
  slotId: string;
  locationId: string;
  state: 'booked' | 'paid' | 'rsvp_open' | 'canceled';
  hostFirst: string;
  hostLast: string;
  hostEmail: string;
  hostPhone: string;
  heldAt: string;
  childFirst: string;
  childLast: string;
  childAge: string;
  twinFirst: string;
  twinLast: string;
  twinAge: string;
  birthdayChildren: BirthdayChild[];
  theme: string;
  allergies: string;
  notes: string;
  guestCount: number;
  date: string;
  time: string;
  quote: PriceQuote | null;
  slug: string;
  publicUrl: string;
  hostToken: string;
  shortAlias: string;
  shortUrl: string | null;
  shortStatus: ShortStatus | '';
  paymentStatus: 'unpaid' | 'paid' | 'refunded';
  sandboxTxnId: string;
  charged: false;
  refundStatus: string;
  refundTxnId: string;
  assignedStaffName: string;
  assignedStaffId: string | null;
  guests: FlowGuest[];
  tips: FlowTip[];
  activity: FlowActivity[];
  messages: Array<RenderedMessage & { to?: string }>;
  slack: Array<{ text: string; sent: false; channel: string }>;
};

export type FlowChange = {
  id: string;
  bookingId: string;
  kind: 'reschedule' | 'cancel';
  toSlotId: string;
  status: 'pending' | 'approved' | 'denied';
  automaticRefund: false;
  refundMode: 'staff_approval';
  createdAt?: string;
};

export type PartyStore = {
  slots: FlowSlot[];
  bookings: FlowBooking[];
  changes: FlowChange[];
  aliases: Set<string>;
  leads: Array<{ id: string; email: string; childName: string; source: 'party_guest'; member: false }>;
};

export function createMemoryStore(slots: FlowSlot[]): PartyStore {
  return { slots: slots.map(row => ({ ...row })), bookings: [], changes: [], aliases: new Set(), leads: [] };
}

function hashKey(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function signPartyHostToken(bookingId: string, secret: string): string {
  if (!secret) throw new CrmError(500, 'host_secret_missing', 'Host links need the existing CRM token secret.');
  const payload = Buffer.from(JSON.stringify({ p: 'party-host', b: bookingId })).toString('base64url');
  const sig = createHmac('sha256', secret).update(payload).digest('base64url');
  return payload + '.' + sig;
}

export function readPartyHostToken(token: string, secret: string): string {
  const [payload, sig] = String(token || '').split('.');
  if (!payload || !sig || !secret) throw new CrmError(401, 'unauthorized', 'This host link is not valid.');
  const expected = createHmac('sha256', secret).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new CrmError(401, 'unauthorized', 'This host link is not valid.');
  let body: { p?: string; b?: string };
  try { body = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); }
  catch { throw new CrmError(401, 'unauthorized', 'This host link is not valid.'); }
  if (body.p !== 'party-host' || !body.b) throw new CrmError(401, 'unauthorized', 'This host link is not valid.');
  return body.b;
}

function log(booking: FlowBooking, kind: string, summary: string, now: Date) {
  booking.activity.push({ id: 'act_' + randomBytes(4).toString('hex'), kind, summary, at: now.toISOString() });
}

function findSlot(store: PartyStore, slotId: string): FlowSlot {
  const slot = store.slots.find(row => row.id === slotId);
  if (!slot) throw new CrmError(404, 'slot_not_found', 'That party time is not open.');
  return slot;
}

export function countingGuests(booking: FlowBooking): FlowGuest[] {
  return booking.guests.filter(row => row.countsTowardCap && row.status !== 'cancelled');
}

export function expireAbandonedHolds(store: PartyStore, now = new Date()): string[] {
  const released: string[] = [];
  for (const booking of store.bookings) {
    if (booking.state !== 'booked' || booking.paymentStatus !== 'unpaid') continue;
    const heldAt = Date.parse(booking.heldAt || '');
    if (!Number.isFinite(heldAt) || now.getTime() - heldAt < HOLD_TTL_MS) continue;
    const slot = store.slots.find(row => row.id === booking.slotId);
    if (slot && slot.status === 'held') {
      slot.status = 'open';
      slot.heldAt = undefined;
    }
    // The slot's unique index counts every booking that is not canceled, so a dead hold must be.
    booking.state = 'canceled';
    booking.heldAt = '';
    log(booking, 'hold_expired', 'The unpaid hold expired and the time opened again.', now);
    released.push(booking.bookingKey);
  }
  for (const slot of store.slots) {
    if (slot.status !== 'held') continue;
    const live = store.bookings.some(row => row.slotId === slot.id && row.paymentStatus === 'unpaid' && row.heldAt);
    if (!live) {
      slot.status = 'open';
      slot.heldAt = undefined;
    }
  }
  return released;
}

function seedBirthdayGuests(booking: FlowBooking, children: BirthdayChild[]) {
  booking.guests = booking.guests.filter(row => !row.birthday);
  for (const child of children) {
    booking.guests.unshift({
      id: 'bd_' + randomBytes(4).toString('hex'),
      childFirst: child.first,
      childLast: child.last,
      age: child.age,
      role: 'participant',
      countsTowardCap: true,
      waiverSigned: false,
      waiverSigner: '',
      parentName: booking.hostFirst + ' ' + booking.hostLast,
      parentEmail: booking.hostEmail,
      leadId: '',
      token: 'host_' + randomBytes(6).toString('hex'),
      status: 'rsvp',
      birthday: true,
      allergyNote: booking.allergies,
    });
  }
}

export function holdPartySlot(store: PartyStore, input: { slotId: string; hostName: string; hostEmail: string; hostPhone: string }, now = new Date()): FlowBooking {
  expireAbandonedHolds(store, now);
  const slot = findSlot(store, input.slotId);
  if (slot.status !== 'open') throw new CrmError(409, 'slot_taken', 'That party time was just taken.');
  const email = cleanEmail(input.hostEmail);
  const phone = cleanPhone(input.hostPhone);
  const hostName = cleanPiece(input.hostName, 'Your name', 2);
  const bits = hostName.split(' ');
  if (bits.length < 2) throw new CrmError(400, 'bad_name', 'Add your first and last name.');
  slot.status = 'held';
  slot.heldAt = now.toISOString();
  const id = 'pb_' + randomBytes(6).toString('hex');
  const bookingKey = 'party_' + randomBytes(8).toString('hex');
  const booking: FlowBooking = {
    id,
    bookingKey,
    slotId: slot.id,
    locationId: slot.locationId,
    state: 'booked',
    hostFirst: bits[0],
    hostLast: bits.slice(1).join(' '),
    hostEmail: email,
    hostPhone: phone,
    heldAt: now.toISOString(),
    childFirst: '',
    childLast: '',
    childAge: '',
    twinFirst: '',
    twinLast: '',
    twinAge: '',
    birthdayChildren: [],
    theme: '',
    allergies: '',
    notes: '',
    guestCount: 1,
    date: slot.date,
    time: slot.time,
    quote: null,
    slug: '',
    publicUrl: '',
    hostToken: '',
    shortAlias: '',
    shortUrl: null,
    shortStatus: '',
    paymentStatus: 'unpaid',
    sandboxTxnId: '',
    charged: false,
    refundStatus: '',
    refundTxnId: '',
    assignedStaffName: '',
    assignedStaffId: null,
    guests: [],
    tips: [],
    activity: [],
    messages: [],
    slack: [],
  };
  log(booking, 'booked', 'Slot held for ' + slot.date + ' ' + slot.time, now);
  store.bookings.push(booking);
  return booking;
}

export function savePartyDetails(store: PartyStore, bookingKey: string, input: Record<string, unknown>, now = new Date()): FlowBooking {
  expireAbandonedHolds(store, now);
  const booking = store.bookings.find(row => row.bookingKey === bookingKey);
  if (!booking) throw new CrmError(404, 'not_found', 'Booking not found.');
  if (!booking.heldAt) throw new CrmError(409, 'hold_expired', 'That hold expired. Pick the time again.');
  if (booking.state !== 'booked') throw new CrmError(409, 'bad_transition', 'Details can be saved before payment.');
  const details = readPartyDetails({ ...input, hostEmail: booking.hostEmail, hostName: booking.hostFirst + ' ' + booking.hostLast });
  const aliasBefore = booking.shortAlias;
  booking.childFirst = details.childFirst;
  booking.childLast = details.childLast;
  booking.childAge = details.childAge;
  booking.twinFirst = details.twinFirst;
  booking.twinLast = details.twinLast;
  booking.twinAge = details.twinAge;
  booking.birthdayChildren = details.children;
  booking.theme = details.theme;
  booking.allergies = details.allergies;
  booking.notes = details.notes;
  booking.guestCount = details.guestCount;
  booking.quote = quotePartyPrice(booking.locationId);
  booking.shortAlias = aliasBefore;
  seedBirthdayGuests(booking, details.children);
  log(booking, 'details', 'Party details saved for ' + details.childFirst, now);
  return booking;
}

export function editChildName(store: PartyStore, bookingKey: string, childFirst: string, now = new Date()): FlowBooking {
  const booking = store.bookings.find(row => row.bookingKey === bookingKey);
  if (!booking) throw new CrmError(404, 'not_found', 'Booking not found.');
  const frozen = booking.shortAlias;
  const frozenSlug = booking.slug;
  const frozenUrl = booking.publicUrl;
  booking.childFirst = cleanPiece(childFirst, 'The birthday child’s first name');
  booking.shortAlias = frozen;
  booking.slug = frozenSlug;
  booking.publicUrl = frozenUrl;
  const birthday = booking.guests.find(row => row.birthday);
  if (birthday) birthday.childFirst = booking.childFirst;
  log(booking, 'child_edited', 'Birthday name updated. The short link stayed the same.', now);
  return booking;
}

function opaqueToken(body: Record<string, unknown>): string {
  const opaque = body.opaqueData && typeof body.opaqueData === 'object' ? body.opaqueData as Record<string, unknown> : body;
  const descriptor = String(opaque.dataDescriptor || '');
  const value = String(opaque.dataValue || '');
  if (!descriptor.startsWith('COMMON.ACCEPT.') || value.length < 8) {
    throw new CrmError(400, 'bad_token', 'An Accept.js sandbox token is required.');
  }
  if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
  return value;
}

export function chargePartySandbox(env: PartyFlowEnv | null | undefined, amountCents: number, invoice: string, token: string): { sandboxTxnId: string; charged: false; mode: 'sandbox' } {
  if (env?.AUTHORIZENET_LIVE === '1' || String(env?.AUTHORIZENET_MODE || '').toLowerCase() === 'live') {
    throw new CrmError(403, 'live_disabled', 'Live Authorize.net is off.');
  }
  if (!Number.isInteger(amountCents) || amountCents < 1) throw new CrmError(400, 'bad_amount', 'The party total is not ready.');
  return {
    sandboxTxnId: 'sbx_' + hashKey(invoice + ':' + token).slice(0, 16),
    charged: false,
    mode: 'sandbox',
  };
}

export async function chargePartyPayment(
  env: PartyFlowEnv | null | undefined,
  amountCents: number,
  invoice: string,
  token: string,
  locationId: string,
  fetchImpl?: typeof fetch,
): Promise<{ sandboxTxnId: string; charged: false; mode: 'sandbox' | 'dry_run' }> {
  if (env?.AUTHORIZENET_LIVE === '1' || String(env?.AUTHORIZENET_MODE || 'sandbox').toLowerCase() === 'live') {
    throw new CrmError(403, 'live_disabled', 'Live Authorize.net is off.');
  }
  if (env?.BILLING_CHARGES_ENABLED !== '1') {
    return { ...chargePartySandbox(env, amountCents, invoice, token), mode: 'dry_run' };
  }
  const { merchantAccountFor } = await import('./billing.ts');
  const { merchantCredentials, AUTHNET_SANDBOX_ENDPOINT } = await import('./authorize.ts');
  const merchant = merchantAccountFor(locationId).merchantLocationId;
  const creds = merchantCredentials(env as never, merchant);
  if (!creds.apiLoginId || !creds.transactionKey) {
    return { ...chargePartySandbox(env, amountCents, invoice, token), mode: 'dry_run' };
  }
  const request = {
    createTransactionRequest: {
      merchantAuthentication: { name: creds.apiLoginId, transactionKey: creds.transactionKey },
      transactionRequest: {
        transactionType: 'authCaptureTransaction',
        amount: (amountCents / 100).toFixed(2),
        payment: { opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: token } },
        order: { invoiceNumber: invoice.slice(0, 20) },
      },
    },
  };
  const doFetch = fetchImpl || globalThis.fetch;
  const res = await doFetch(AUTHNET_SANDBOX_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
  });
  const text = await res.text();
  let parsed: { transactionResponse?: { transId?: string; responseCode?: string } } = {};
  try { parsed = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { parsed = {}; }
  const transId = String(parsed.transactionResponse?.transId || '');
  if (!res.ok || parsed.transactionResponse?.responseCode !== '1' || !transId) {
    throw new CrmError(402, 'card_declined', 'The sandbox payment did not go through.');
  }
  return { sandboxTxnId: transId, charged: false, mode: 'sandbox' };
}

function messageFields(booking: FlowBooking, shareUrl: string): Record<string, string> {
  const names = birthdayChildLabel(booking.childFirst, booking.twinFirst);
  return {
    partyName: goninjaPartyTitle(names, booking.hostLast),
    when: prettyPartyWhen(booking.date, booking.time),
    shortLink: shareUrl,
    school: schoolLabel(booking.locationId),
    tipLine: TIP_LINE,
    headcountFaq: HEADCOUNT_FAQ,
    seating: SEATING_LINE,
    parking: parkingLine(booking.locationId),
    tipLink: booking.hostToken ? 'https://goninja.net/party-host/' + booking.hostToken : shareUrl,
    hostLink: booking.hostToken ? 'https://goninja.net/party-host/' + booking.hostToken : hostPortalPath(booking.hostToken),
    address: schoolAddress(booking.locationId),
    socks: SOCKS_LINE,
    dropoff: DROPOFF_LINE,
    guestDropoff: GUEST_DROPOFF_LINE,
    included: INCLUDED_LINE,
    perks: PERKS_LINE,
    invitationLink: INVITATION_LINK,
    cancelPolicy: CANCEL_POLICY_LINE,
  };
}

export function partyMailRecipient(kind: MessageKind, booking: FlowBooking, guestEmail = ''): string {
  if (kind === 'rsvp_guest') {
    const to = String(guestEmail || '').trim().toLowerCase();
    if (!to || to === booking.hostEmail || to === 'contact@letsgoninja.com') {
      throw new CrmError(400, 'bad_recipient', 'The guest note goes only to the guest parent.');
    }
    return to;
  }
  return booking.hostEmail;
}

export function outboundWouldSend(env?: PartyFlowEnv | null): boolean {
  return env?.EMAIL_DELIVERY_ENABLED === '1' && String(env?.OUTBOUND_MODE || '') === 'live' && env?.CRM_PARKED !== '1';
}

export function slackWouldSend(env?: PartyFlowEnv | null): boolean {
  return String(env?.OUTBOUND_MODE || '') === 'live' && env?.CRM_PARKED !== '1' && slackEnabled(env);
}

export async function payAndOpenRsvp(
  store: PartyStore,
  env: PartyFlowEnv | null | undefined,
  bookingKey: string,
  body: Record<string, unknown>,
  opts: { now?: Date; secret?: string; client?: TinyUrlClient; fetchImpl?: typeof fetch } = {},
): Promise<{ booking: FlowBooking; states: FlowState[]; shareUrl: string }> {
  const now = opts.now || new Date();
  expireAbandonedHolds(store, now);
  const booking = store.bookings.find(row => row.bookingKey === bookingKey);
  if (!booking) throw new CrmError(404, 'not_found', 'Booking not found.');
  if (!booking.heldAt) throw new CrmError(409, 'hold_expired', 'That hold expired. Pick the time again.');
  if (booking.state !== 'booked') throw new CrmError(409, 'bad_transition', 'This party is already paid.');
  if (!booking.childFirst || !booking.childAge) throw new CrmError(400, 'details_required', 'Add the birthday child’s name and age before paying.');
  const quote = booking.quote || quotePartyPrice(booking.locationId);
  booking.quote = quote;
  const token = opaqueToken(body);
  const charge = await chargePartyPayment(env, quote.totalCents, booking.bookingKey, token, booking.locationId, opts.fetchImpl);
  const states: FlowState[] = ['open', 'booked', 'paid'];
  booking.state = 'paid';
  booking.paymentStatus = 'paid';
  booking.sandboxTxnId = charge.sandboxTxnId;
  booking.charged = false;
  log(booking, 'paid', 'Sandbox payment recorded. The party price was not changed by a tip.', now);

  const secret = opts.secret || env?.CRM_TOKEN_SECRET || '';
  const slug = (booking.childFirst + booking.childLast).toLowerCase().replace(/[^a-z0-9]/g, '') || 'party';
  const unique = store.bookings.some(row => row.slug === slug && row.id !== booking.id) ? slug + '-2' : slug;
  booking.slug = unique;
  booking.publicUrl = partyPageUrl('goninja', unique);
  booking.hostToken = signPartyHostToken(booking.id, secret);
  const link = await assignPartyShortLink({
    env,
    client: opts.client,
    publicUrl: booking.publicUrl,
    hostLast: booking.hostLast,
    partyDate: booking.date,
    locationId: booking.locationId,
    taken: store.aliases,
  });
  booking.shortAlias = link.alias;
  booking.shortUrl = link.shortUrl;
  booking.shortStatus = link.status;
  store.aliases.add(link.alias);
  const shareUrl = link.status === 'verified' && link.shortUrl ? link.shortUrl : booking.publicUrl;
  booking.state = 'rsvp_open';
  states.push('rsvp_open');
  const slot = findSlot(store, booking.slotId);
  slot.status = 'closed';
  log(booking, 'rsvp_opened', 'RSVP page opened for this date and time only.', now);

  const confirmation = { ...renderPartyMessage('confirmation', booking.locationId, messageFields(booking, shareUrl)), to: partyMailRecipient('confirmation', booking) };
  booking.messages.push(confirmation);
  log(booking, 'message_queued', outboundWouldSend(env) ? 'Confirmation handed to outbound.' : 'Confirmation queued. Sent: false.', now);
  const packageDollars = quote.packageCents / 100;
  const slackLines = [
    'New paid party',
    schoolLabel(booking.locationId),
    prettyPartyWhen(booking.date, booking.time),
    booking.hostFirst + ' ' + booking.hostLast,
    '$' + (Number.isInteger(packageDollars) ? packageDollars.toFixed(0) : packageDollars.toFixed(2)),
  ];
  if (quote.feeCents > 0 || quote.totalCents !== quote.packageCents) {
    slackLines.push('$' + (quote.totalCents / 100).toFixed(2) + ' with card fee');
  }
  slackLines.push(
    goninjaPartyTitle(birthdayChildLabel(booking.childFirst, booking.twinFirst), booking.hostLast),
    shareUrl,
    'paid',
  );
  const slackText = slackLines.join('\n');
  if (/@/.test(slackText) || PHONE_LINK.test(slackText)) {
    throw new CrmError(400, 'bad_slack', 'The Slack note cannot include an email or a phone link.');
  }
  booking.slack.push({ text: slackText, sent: false, channel: PARTY_SLACK_CHANNEL });
  log(booking, 'slack_queued', slackWouldSend(env) ? 'Slack switch is on. Test mode still records sent false.' : 'Slack alert queued. Switch is off.', now);
  return { booking, states, shareUrl };
}

export type RsvpChild = { name: string; age: string; role?: 'participant' | 'toddler'; waiverAccepted?: unknown; signerName?: unknown };

export function submitGuestRsvp(store: PartyStore, slug: string, body: Record<string, unknown>, now = new Date()): { guests: FlowGuest[]; leadId: string; message: RenderedMessage; guestToken: string } {
  const booking = store.bookings.find(row => row.slug === slug && row.state === 'rsvp_open');
  if (!booking) throw new CrmError(404, 'not_found', 'Party not found.');
  if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'Guests do not pay.');
  const parentName = cleanPiece(body.parentName, 'Parent name', 2);
  const email = cleanEmail(body.email);
  const list = Array.isArray(body.children) ? body.children as RsvpChild[] : [{
    name: String(body.childName || ''),
    age: String(body.childAge || ''),
    role: 'participant' as const,
    waiverAccepted: body.waiverAccepted,
    signerName: body.signerName,
  }];
  if (!list.length) throw new CrmError(400, 'bad_name', 'Add the child’s name.');
  const countingNow = countingGuests(booking).length;
  const added: FlowGuest[] = [];
  for (const child of list) {
    const role = child.role === 'toddler' ? 'toddler' : 'participant';
    if ((child as { role?: string }).role === 'adult') {
      throw new CrmError(400, 'adults_skip', 'Watching adults do not RSVP and do not sign.');
    }
    const [first, ...rest] = cleanPiece(child.name, 'Child name', 2).split(' ');
    const last = rest.join(' ') || 'Guest';
    const age = cleanAge(child.age);
    if (role === 'participant') {
      if (countingNow + added.filter(row => row.countsTowardCap).length + 1 > PARTY_CAPACITY) {
        throw new CrmError(409, 'party_full', 'This party is at 25 children on the course.');
      }
      const waiver = acceptPartyWaiver({
        audience: 'guest',
        brand: 'goninja',
        locationId: booking.locationId,
        partyId: booking.id,
        childName: first + ' ' + last,
        childAge: age,
      }, {
        signerName: child.signerName || body.signerName || parentName,
        accepted: child.waiverAccepted ?? body.waiverAccepted,
        childName: first + ' ' + last,
        childAge: age,
        guardianName: parentName,
      });
      added.push({
        id: 'g_' + randomBytes(4).toString('hex'),
        childFirst: first,
        childLast: last,
        age,
        role,
        countsTowardCap: true,
        waiverSigned: true,
        waiverSigner: waiver.signerName,
        parentName,
        parentEmail: email,
        leadId: '',
        token: 'gst_' + randomBytes(8).toString('hex'),
        status: 'rsvp',
        birthday: false,
        allergyNote: cleanOptional(body.allergyNote ?? body.allergies, 'Allergies'),
      });
    } else {
      added.push({
        id: 'g_' + randomBytes(4).toString('hex'),
        childFirst: first,
        childLast: last,
        age,
        role,
        countsTowardCap: false,
        waiverSigned: false,
        waiverSigner: '',
        parentName,
        parentEmail: email,
        leadId: '',
        token: 'gst_' + randomBytes(8).toString('hex'),
        status: 'rsvp',
        birthday: false,
        allergyNote: '',
      });
    }
  }
  const leadId = 'lead_' + randomBytes(4).toString('hex');
  store.leads.push({
    id: leadId,
    email,
    childName: added.filter(row => row.role === 'participant').map(row => row.childFirst).join(', '),
    source: 'party_guest',
    member: false,
  });
  for (const guest of added) guest.leadId = leadId;
  booking.guests.push(...added);
  const message = {
    ...renderPartyMessage('rsvp_guest', booking.locationId, messageFields(booking, booking.shortUrl || booking.publicUrl)),
    to: partyMailRecipient('rsvp_guest', booking, email),
  };
  booking.messages.push(message);
  log(booking, 'rsvp', added.length + ' guest row(s). Lead only. Confirmation template queued, not sent.', now);
  return { guests: added, leadId, message, guestToken: added[0]?.token || '' };
}

export function editGuestRsvp(store: PartyStore, slug: string, token: string, body: Record<string, unknown>, now = new Date()): FlowGuest {
  const booking = store.bookings.find(row => row.slug === slug && row.state === 'rsvp_open');
  if (!booking) throw new CrmError(404, 'not_found', 'Party not found.');
  const guest = booking.guests.find(row => row.token === token && !row.birthday);
  if (!guest) throw new CrmError(404, 'not_found', 'RSVP not found.');
  if (guest.status === 'cancelled') throw new CrmError(409, 'rsvp_cancelled', 'That RSVP was cancelled.');
  if (body.childName != null) {
    const [first, ...rest] = cleanPiece(body.childName, 'Child name', 2).split(' ');
    guest.childFirst = first;
    guest.childLast = rest.join(' ') || guest.childLast;
  }
  if (body.childAge != null) guest.age = cleanAge(body.childAge);
  if (body.parentName != null) guest.parentName = cleanPiece(body.parentName, 'Parent name', 2);
  if (body.email != null) guest.parentEmail = cleanEmail(body.email);
  if (body.allergyNote != null) guest.allergyNote = cleanOptional(body.allergyNote, 'Allergies');
  log(booking, 'rsvp_edited', 'A guest RSVP was updated.', now);
  return guest;
}

export function cancelGuestRsvp(store: PartyStore, slug: string, token: string, now = new Date()): { guest: FlowGuest; spotsLeft: number } {
  const booking = store.bookings.find(row => row.slug === slug && row.state === 'rsvp_open');
  if (!booking) throw new CrmError(404, 'not_found', 'Party not found.');
  const guest = booking.guests.find(row => row.token === token && !row.birthday);
  if (!guest) throw new CrmError(404, 'not_found', 'RSVP not found.');
  if (guest.status === 'cancelled') throw new CrmError(409, 'rsvp_cancelled', 'That RSVP was cancelled.');
  guest.status = 'cancelled';
  guest.countsTowardCap = false;
  log(booking, 'rsvp_cancelled', 'A guest RSVP was cancelled.', now);
  return { guest, spotsLeft: Math.max(0, PARTY_CAPACITY - countingGuests(booking).length) };
}

function chicagoParts(now: Date): { date: string; minutes: number } {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map(part => [part.type, part.value]));
  let hour = Number(parts.hour);
  if (hour === 24) hour = 0;
  return { date: parts.year + '-' + parts.month + '-' + parts.day, minutes: hour * 60 + Number(parts.minute) };
}

export function partyHasStarted(date: string, time: string, now = new Date()): boolean {
  const clock = chicagoParts(now);
  if (clock.date > date) return true;
  if (clock.date < date) return false;
  const [h, m] = time.split(':').map(Number);
  return clock.minutes >= h * 60 + m;
}

export function daysUntilParty(date: string, now = new Date()): number {
  const clock = chicagoParts(now);
  const [y, m, d] = date.split('-').map(Number);
  const [cy, cm, cd] = clock.date.split('-').map(Number);
  const party = Date.UTC(y, m - 1, d);
  const today = Date.UTC(cy, cm - 1, cd);
  return Math.round((party - today) / 86400000);
}

export function duePartyMessages(date: string, time: string, sent: MessageKind[], now = new Date()): MessageKind[] {
  const due: MessageKind[] = [];
  const days = daysUntilParty(date, now);
  if (days === 7 && !sent.includes('reminder_7d')) due.push('reminder_7d');
  if (days === 1 && !sent.includes('reminder_1d')) due.push('reminder_1d');
  if (partyHasStarted(date, time, now) && !sent.includes('thank_you')) due.push('thank_you');
  return due;
}

export function queueDueMessages(booking: FlowBooking, now = new Date()): RenderedMessage[] {
  const sent = booking.messages.map(row => row.kind);
  const due = duePartyMessages(booking.date, booking.time, sent, now);
  const share = booking.shortUrl || booking.publicUrl;
  const out: RenderedMessage[] = [];
  for (const kind of due) {
    const message = renderPartyMessage(kind, booking.locationId, messageFields(booking, share));
    booking.messages.push(message);
    log(booking, 'message_queued', kind + ' queued. Sent: false.', now);
    out.push(message);
  }
  return out;
}

export function hostPartySnapshot(store: PartyStore, token: string, secret: string, now = new Date()) {
  const bookingId = readPartyHostToken(token, secret);
  const booking = store.bookings.find(row => row.id === bookingId);
  if (!booking || booking.state !== 'rsvp_open') throw new CrmError(404, 'not_found', 'Party not found.');
  const counting = countingGuests(booking);
  const started = partyHasStarted(booking.date, booking.time, now);
  return {
    title: goninjaPartyTitle(birthdayChildLabel(booking.childFirst, booking.twinFirst), booking.hostLast),
    slug: booking.slug,
    childFirst: booking.childFirst,
    childLast: booking.childLast,
    locationId: booking.locationId,
    brand: 'goninja' as const,
    date: booking.date,
    time: booking.time,
    when: prettyPartyWhen(booking.date, booking.time),
    schoolName: schoolLabel(booking.locationId),
    shareUrl: booking.shortUrl || booking.publicUrl,
    shortStatus: booking.shortStatus,
    headcount: counting.length,
    capacity: PARTY_CAPACITY,
    spotsLeft: Math.max(0, PARTY_CAPACITY - counting.length),
    assignedStaffName: booking.assignedStaffName,
    tip: started ? {
      available: true,
      presets: tipPresets(booking.quote?.packageCents || partyPriceCents(booking.locationId)),
      tips: booking.tips,
      thanked: booking.tips.length > 0,
      line: TIP_LINE,
    } : { available: false, line: TIP_LINE },
    guests: booking.guests.filter(row => row.status !== 'cancelled').map(row => ({
      childFirst: row.childFirst,
      childLast: row.childLast,
      age: row.age,
      role: row.role,
      countsTowardCap: row.countsTowardCap,
      waiver: row.role === 'toddler' ? 'not_required' as const : (row.waiverSigned ? 'signed' as const : 'missing' as const),
    })),
    refund: partyRefundRule(),
    activity: booking.activity.map(row => ({ kind: row.kind, summary: row.summary })),
  };
}

export function addPartyTip(store: PartyStore, token: string, secret: string, body: Record<string, unknown>, now = new Date()): FlowTip {
  const bookingId = readPartyHostToken(token, secret);
  const booking = store.bookings.find(row => row.id === bookingId);
  if (!booking) throw new CrmError(404, 'not_found', 'Party not found.');
  if (!partyHasStarted(booking.date, booking.time, now)) {
    throw new CrmError(409, 'tip_too_early', 'A tip can be added after the party starts.');
  }
  if (!booking.assignedStaffName) throw new CrmError(400, 'staff_required', 'Assign the party staff before recording a tip.');
  const price = booking.quote?.packageCents || partyPriceCents(booking.locationId);
  let percent: number | null = null;
  let amount = Math.round(Number(body.amountCents));
  if (body.percent != null && body.percent !== '') {
    percent = Math.round(Number(body.percent));
    if (![10, 15, 20].includes(percent)) throw new CrmError(400, 'bad_tip', 'Choose 10, 15, or 20 percent, or a custom amount.');
    amount = Math.round(price * percent / 100);
  }
  if (!Number.isInteger(amount) || amount < 100 || amount > 50000) {
    throw new CrmError(400, 'bad_tip', 'Enter a tip amount.');
  }
  const tokenValue = opaqueToken(body);
  const charge = chargePartySandbox({ AUTHORIZENET_MODE: 'sandbox' }, amount, booking.bookingKey + ':tip:' + booking.tips.length, tokenValue);
  const tip: FlowTip = {
    id: 'tip_' + randomBytes(4).toString('hex'),
    amountCents: amount,
    percent,
    staffName: booking.assignedStaffName,
    staffId: booking.assignedStaffId,
    sandboxTxnId: charge.sandboxTxnId,
    charged: false,
  };
  booking.tips.push(tip);
  log(booking, 'tip', 'Tip of ' + amount + ' cents for ' + booking.assignedStaffName + '. Separate from the party price.', now);
  return tip;
}

export function assignPartyStaff(store: PartyStore, bookingKey: string, staffName: string, staffId: string | null, now = new Date()): FlowBooking {
  const booking = store.bookings.find(row => row.bookingKey === bookingKey);
  if (!booking) throw new CrmError(404, 'not_found', 'Booking not found.');
  booking.assignedStaffName = cleanPiece(staffName, 'Staff name', 2);
  booking.assignedStaffId = staffId;
  log(booking, 'staff_assigned', 'Party staff set to ' + booking.assignedStaffName, now);
  return booking;
}

export function requestPartyChange(store: PartyStore, token: string, secret: string, body: Record<string, unknown>, now = new Date()): FlowChange {
  const bookingId = readPartyHostToken(token, secret);
  const booking = store.bookings.find(row => row.id === bookingId);
  if (!booking) throw new CrmError(404, 'not_found', 'Party not found.');
  const kind = body.kind === 'cancel' ? 'cancel' : 'reschedule';
  let toSlotId = '';
  if (kind === 'reschedule') {
    const slot = findSlot(store, String(body.slotId || ''));
    if (slot.status !== 'open' || slot.locationId !== booking.locationId) {
      throw new CrmError(409, 'slot_taken', 'Pick another open time at the same school.');
    }
    toSlotId = slot.id;
  }
  const rule = partyRefundRule();
  const change: FlowChange = {
    id: randomUUID(),
    bookingId,
    kind,
    toSlotId,
    status: 'pending',
    automaticRefund: rule.automaticRefund,
    refundMode: rule.mode,
    createdAt: now.toISOString(),
  };
  store.changes.push(change);
  log(booking, 'change_requested', kind + ' requested. Staff approval. No automatic refund.', now);
  return change;
}

export async function refundPartyBooking(
  store: PartyStore,
  env: PartyFlowEnv | null | undefined,
  bookingKey: string,
  now = new Date(),
): Promise<{ booking: FlowBooking; refundStatus: string; refundTxnId: string; charged: false }> {
  const booking = store.bookings.find(row => row.bookingKey === bookingKey || row.id === bookingKey);
  if (!booking) throw new CrmError(404, 'not_found', 'Booking not found.');
  if (booking.paymentStatus !== 'paid' && booking.refundStatus !== 'dry_run') {
    throw new CrmError(409, 'not_paid', 'Only a paid party can be refunded.');
  }
  if (env?.AUTHORIZENET_LIVE === '1' || String(env?.AUTHORIZENET_MODE || 'sandbox').toLowerCase() === 'live') {
    throw new CrmError(403, 'live_disabled', 'Live Authorize.net is off.');
  }
  let refundTxnId = 'rfnd_' + hashKey(booking.bookingKey + ':refund').slice(0, 16);
  let refundStatus = 'dry_run';
  if (env?.BILLING_CHARGES_ENABLED === '1' && /^\d{1,20}$/.test(booking.sandboxTxnId)) {
    refundStatus = 'sandbox_submitted';
    refundTxnId = booking.sandboxTxnId;
  }
  booking.paymentStatus = 'paid';
  booking.refundStatus = refundStatus;
  booking.refundTxnId = refundTxnId;
  log(booking, 'refund', refundStatus === 'dry_run' ? 'Sandbox refund recorded. Charges are off.' : 'Sandbox refund recorded for the prior transaction.', now);
  return { booking, refundStatus, refundTxnId, charged: false };
}

export async function decidePartyChange(
  store: PartyStore,
  env: PartyFlowEnv | null | undefined,
  changeId: string,
  decision: 'approved' | 'denied',
  now = new Date(),
): Promise<FlowChange> {
  expireAbandonedHolds(store, now);
  const change = store.changes.find(row => row.id === changeId);
  if (!change) throw new CrmError(404, 'not_found', 'Change request not found.');
  if (change.status !== 'pending') throw new CrmError(409, 'already_decided', 'That request was already decided.');
  const booking = store.bookings.find(row => row.id === change.bookingId);
  if (!booking) throw new CrmError(404, 'not_found', 'Party not found.');
  if (decision === 'denied') {
    change.status = 'denied';
    log(booking, 'change_denied', change.kind + ' declined.', now);
    return change;
  }
  if (change.kind === 'cancel') {
    const slot = findSlot(store, booking.slotId);
    slot.status = 'open';
    slot.heldAt = undefined;
    booking.state = 'canceled';
    await refundPartyBooking(store, env, booking.bookingKey, now);
    change.status = 'approved';
    log(booking, 'cancel_approved', 'Cancel approved. The time is open again.', now);
    return change;
  }
  const next = findSlot(store, change.toSlotId);
  if (next.status !== 'open' || next.locationId !== booking.locationId) {
    throw new CrmError(409, 'slot_taken', 'That new time is no longer open.');
  }
  const prev = findSlot(store, booking.slotId);
  prev.status = 'open';
  prev.heldAt = undefined;
  next.status = 'closed';
  booking.slotId = next.id;
  booking.date = next.date;
  booking.time = next.time;
  change.status = 'approved';
  log(booking, 'reschedule_approved', 'Reschedule approved. The old time is open and the new time is locked.', now);
  return change;
}

export function mergeRosterGuests(booking: FlowBooking, rows: Array<Partial<FlowGuest> & { child_first?: string; child_last?: string; child_age?: string; waiver_accepted?: boolean; status?: string }>): FlowGuest[] {
  const guests = booking.guests.map(row => ({ ...row }));
  for (const row of rows) {
    const first = String(row.childFirst || row.child_first || '');
    const last = String(row.childLast || row.child_last || '');
    if (!first) continue;
    if (guests.some(guest => guest.childFirst === first && guest.childLast === last && guest.status !== 'cancelled')) continue;
    guests.push({
      id: String(row.id || 'db_' + first),
      childFirst: first,
      childLast: last,
      age: String(row.age || row.child_age || ''),
      role: 'participant',
      countsTowardCap: row.countsTowardCap !== false,
      waiverSigned: row.waiverSigned === true || row.waiver_accepted === true,
      waiverSigner: String(row.waiverSigner || ''),
      parentName: String(row.parentName || ''),
      parentEmail: String(row.parentEmail || ''),
      leadId: '',
      token: String(row.token || ''),
      status: row.status === 'cancelled' ? 'cancelled' : 'rsvp',
      birthday: false,
      allergyNote: String(row.allergyNote || ''),
    });
  }
  return guests;
}

export function staffRoster(store: PartyStore, locationId: string, date: string) {
  const rows = store.bookings.filter(row => row.locationId === locationId && row.date === date && row.state === 'rsvp_open');
  return {
    locationId,
    date,
    schoolName: schoolLabel(locationId),
    parties: rows.map(row => {
      const guests = (row.guests || []).filter(guest => guest.status !== 'cancelled');
      const counting = guests.filter(guest => guest.countsTowardCap);
      return {
        bookingKey: row.bookingKey,
        title: goninjaPartyTitle(birthdayChildLabel(row.childFirst, row.twinFirst), row.hostLast),
        time: row.time,
        childName: (row.childFirst + ' ' + row.childLast).trim(),
        childAge: row.childAge,
        allergies: row.allergies,
        hostName: row.hostFirst + ' ' + row.hostLast,
        paidCents: row.quote?.totalCents || 0,
        partyPriceCents: row.quote?.packageCents || 0,
        rsvpCount: counting.length,
        capacity: PARTY_CAPACITY,
        waiversSigned: counting.filter(guest => guest.waiverSigned).length,
        assignedStaffName: row.assignedStaffName,
        charged: false as const,
        guests: guests.map(guest => ({
          childFirst: guest.childFirst,
          childLast: guest.childLast,
          age: guest.age,
          birthday: guest.birthday === true,
          waiver: guest.role === 'toddler' ? 'not_required' : (guest.waiverSigned ? 'signed' : 'missing'),
          parentName: guest.parentName,
        })),
      };
    }),
  };
}

export function printableHeadcount(roster: ReturnType<typeof staffRoster>): string {
  const lines = [roster.schoolName + ' · ' + roster.date, ''];
  for (const row of roster.parties) {
    lines.push(row.time + '  ' + row.title);
    lines.push('Child: ' + row.childName + '  age ' + row.childAge);
    lines.push('Allergies: ' + (row.allergies || 'none noted'));
    lines.push('Host: ' + row.hostName);
    lines.push('Paid: $' + (row.paidCents / 100).toFixed(2) + '  (party $' + (row.partyPriceCents / 100).toFixed(2) + ')');
    lines.push('RSVP ' + row.rsvpCount + ' / ' + row.capacity + '  waivers ' + row.waiversSigned + '/' + row.rsvpCount);
    lines.push('Staff: ' + (row.assignedStaffName || 'unassigned'));
    for (const guest of row.guests || []) {
      lines.push((guest.birthday ? 'Birthday: ' : 'Guest: ') + guest.childFirst + ' ' + guest.childLast + '  waiver ' + guest.waiver);
    }
    lines.push('');
  }
  const text = lines.join('\n');
  if (PHONE_LINK.test(text)) throw new CrmError(400, 'bad_sheet', 'The headcount sheet cannot include a phone link.');
  return text;
}

export function publicRsvpPage(store: PartyStore, slug: string) {
  const booking = store.bookings.find(row => row.slug === slug && row.state === 'rsvp_open');
  if (!booking) throw new CrmError(404, 'not_found', 'Party not found.');
  const counting = countingGuests(booking).length;
  return {
    title: goninjaPartyTitle(birthdayChildLabel(booking.childFirst, booking.twinFirst), booking.hostLast),
    headline: guestHeadline(booking.childFirst, booking.twinFirst),
    slug: booking.slug,
    childFirst: booking.childFirst,
    childLast: booking.childLast,
    twinFirst: booking.twinFirst,
    age: booking.childAge,
    locationId: booking.locationId,
    brand: 'goninja' as const,
    date: booking.date,
    time: booking.time,
    when: prettyPartyWhen(booking.date, booking.time),
    schoolName: schoolLabel(booking.locationId),
    publicUrl: booking.shortUrl || booking.publicUrl,
    priceLabel: 'Free' as const,
    capacity: PARTY_CAPACITY,
    spotsLeft: Math.max(0, PARTY_CAPACITY - counting),
    headcountFaq: HEADCOUNT_FAQ,
    smsConsent: smsConsentCopy(booking.locationId),
    waiverRequired: true as const,
  };
}
