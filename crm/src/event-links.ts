/**
 * Public event links and the dry-run booking contract.
 * Sample rows only. EVENT_PUBLIC_BOOKING_ENABLED stays off.
 * Nothing here writes a registration or charges a card.
 */
import { CrmError } from './errors.ts';
import { quoteBooking, type PromoCode, type BuyerKind } from './pricing.ts';

export type EventBrand = 'lvlup' | 'goninja';
export type EventAudience = 'public' | 'members';

export const EVENT_PROGRAMS = ['taekwondo', 'tigers', 'leadership', 'legacy', 'go-ninja', 'trials'] as const;

export const EVENT_PROMO_CATALOG: PromoCode[] = [
  {
    code: 'CAMP10',
    discountType: 'percent',
    percentOff: 10,
    audience: 'all',
    stacks: false,
    active: true,
    scopes: [{ scopeType: 'event_type', eventType: 'summer_camp' }],
  },
];

const SCHOOLS: Record<string, string> = {
  waunakee: 'Waunakee',
  eastmad: 'East Madison',
  verona: 'Verona',
  deforest: 'DeForest',
  goninjaW: 'Go Ninja Waunakee',
  goninjaV: 'Go Ninja Verona',
};

const NAME_A = ['ba', 'be', 'ca', 'de', 'el', 'fi', 'ka', 'le', 'ma', 'no', 'pa', 'ri', 'sa', 'te'];
const NAME_B = ['len', 'vin', 'wick', 'ner', 'low', 'cott', 'rel', 'tan', 'lin', 'mos', 'sol', 'pen'];

export type LinkedEvent = {
  id: string;
  title: string;
  type: string;
  eventType: string;
  date: string;
  endDate: string;
  time: string;
  locationId: string;
  brand: EventBrand;
  blurb: string;
  capacity: number;
  registered: number;
  waitlist: number;
  published: boolean;
  memberPriceCents: number;
  nonMemberPriceCents: number;
  slug: string;
  publicUrl: string;
  audience: EventAudience;
  eligiblePrograms: string[];
  waiverRequired: boolean;
  registrationOpensOn: string;
  registrationClosesOn: string;
  promoCode: string;
};

const SAMPLE_MEMBERS: Record<string, { program: string; guardianName: string; childName: string; childAge: string; email: string }> = {
  riley: { program: 'taekwondo', guardianName: 'Jordan Sample', childName: 'Riley Sample', childAge: '8', email: 'jordan.sample@example.test' },
  avery: { program: 'go-ninja', guardianName: 'Jordan Sample', childName: 'Avery Sample', childAge: '7', email: 'jordan.sample@example.test' },
};

export function eventBookingEnabled(env?: { EVENT_PUBLIC_BOOKING_ENABLED?: string } | null): boolean {
  return env?.EVENT_PUBLIC_BOOKING_ENABLED === '1';
}

export function slugifyEvent(title: string, date: string): string {
  const words = String(title || '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  const base = words || 'event';
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? String(date) : '';
  return (day ? base + '-' + day : base).replace(/-+/g, '-').replace(/-+$/g, '').slice(0, 80);
}

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function assertEventSlug(value: string): string {
  const slug = String(value || '').trim().toLowerCase();
  if (!SLUG_RE.test(slug) || slug.length < 3 || slug.length > 80) {
    throw new CrmError(400, 'bad_slug', 'Use a short link of lowercase letters, numbers, and hyphens.');
  }
  if (/phone|sms|^tel$/.test(slug) || /\d{3}-\d{3}-\d{4}/.test(slug)) {
    throw new CrmError(400, 'bad_slug', 'Leave phone numbers off the link.');
  }
  return slug;
}

export function uniqueEventSlug(wanted: string, taken: Map<string, string>, selfId: string): string {
  const base = assertEventSlug(wanted);
  const owner = taken.get(base);
  if (!owner || owner === selfId) return base;
  for (let n = 2; n < 50; n += 1) {
    const cut = (base + '-' + n).slice(0, 80).replace(/-+$/g, '');
    const next = assertEventSlug(cut);
    const who = taken.get(next);
    if (!who || who === selfId) return next;
  }
  throw new CrmError(409, 'slug_taken', 'That link is already used.');
}

/** Both brands use the lvlupma.com page. goninja.net has no event pages, so a link there would not open. */
export function publicEventUrl(_brand: string, slug: string): string {
  return 'https://lvlupma.com/events/' + slug;
}

/** A birthday party's RSVP link, on its brand's own site. */
export function partyPageUrl(brand: string, slug: string): string {
  return (brand === 'goninja' ? 'https://goninja.net' : 'https://lvlupma.com') + '/events/' + slug;
}

export function assignPublicLinks<T extends { id: string; title: string; date: string; brand: string; slug?: string }>(
  events: T[],
): Array<T & { slug: string; publicUrl: string }> {
  const taken = new Map<string, string>();
  return events.map(event => {
    const proposed = event.slug && SLUG_RE.test(event.slug) ? event.slug : slugifyEvent(event.title, event.date);
    const slug = uniqueEventSlug(proposed, taken, event.id);
    taken.set(slug, event.id);
    return { ...event, slug, publicUrl: publicEventUrl(event.brand, slug) };
  });
}

export function priceLabel(cents: number): string {
  const n = Math.max(0, Math.round(Number(cents) || 0));
  if (n === 0) return 'Included';
  const dollars = Math.floor(n / 100).toLocaleString('en-US');
  const coins = String(n % 100).padStart(2, '0');
  return '$' + dollars + '.' + coins;
}

export function schoolLabel(locationId: string): string {
  return SCHOOLS[locationId] || locationId;
}

export function samplePersonName(index: number): string {
  const n = Math.abs(Number(index) || 0);
  const cap = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
  const first = cap(NAME_A[n % NAME_A.length] + NAME_B[Math.floor(n / NAME_A.length) % NAME_B.length]);
  const last = cap(NAME_A[(n * 3 + 1) % NAME_A.length] + NAME_B[(n * 5 + 2) % NAME_B.length]);
  return first + ' ' + last;
}

function nameSeed(id: string): number {
  let seed = 0;
  for (let i = 0; i < id.length; i += 1) seed = (seed + id.charCodeAt(i) * (i + 1)) % 997;
  return seed;
}

export function sampleRegistrations(event: { id: string; registered: number; waitlist?: number }) {
  const seed = nameSeed(event.id);
  const rows = [];
  const registered = Math.max(0, Number(event.registered) || 0);
  const wait = Math.max(0, Number(event.waitlist) || 0);
  for (let i = 0; i < registered; i += 1) {
    rows.push({ name: samplePersonName(seed + i), status: 'registered' as const });
  }
  for (let i = 0; i < wait; i += 1) {
    rows.push({ name: samplePersonName(seed + 100 + i), status: 'waitlisted' as const });
  }
  return {
    registered,
    waitlisted: wait,
    spotsLeft: null as number | null,
    sample: true as const,
    registrations: rows,
  };
}

export function bookingDefaults(input: {
  eventType: string;
  endDate: string;
  audience?: string;
  eligiblePrograms?: string[];
  waiverRequired?: boolean;
  registrationOpensOn?: string;
  registrationClosesOn?: string;
  promoCode?: string;
  waitlist?: number;
}) {
  const kind = input.eventType;
  const waiverDefault = kind === 'summer_camp' || kind === 'pno' || kind === 'tournament';
  return {
    audience: (input.audience === 'members' ? 'members' : 'public') as EventAudience,
    eligiblePrograms: (input.eligiblePrograms || []).filter(id => (EVENT_PROGRAMS as readonly string[]).includes(id)),
    waiverRequired: input.waiverRequired == null ? waiverDefault : input.waiverRequired === true,
    registrationOpensOn: input.registrationOpensOn || '2026-11-01',
    registrationClosesOn: input.registrationClosesOn || input.endDate,
    promoCode: input.promoCode != null ? String(input.promoCode || '').toUpperCase() : (kind === 'summer_camp' ? 'CAMP10' : ''),
    waitlist: Math.max(0, Number(input.waitlist) || 0),
  };
}

export function assertPrograms(values: unknown): string[] {
  if (values == null || values === '') return [];
  const list = Array.isArray(values) ? values : String(values).split(',');
  const out: string[] = [];
  for (const item of list) {
    const id = String(item || '').trim().toLowerCase();
    if (!id) continue;
    if (!(EVENT_PROGRAMS as readonly string[]).includes(id)) {
      throw new CrmError(400, 'bad_program', 'Pick a program from the list, or leave it open to every program.');
    }
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

export function chicagoToday(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function rejectPrivate(body: Record<string, unknown>) {
  const walk = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (/phone|mobile|sms|^tel$/i.test(key)) {
        throw new CrmError(400, 'phone_not_accepted', 'This form does not collect phone numbers.');
      }
      if (/card|cvv|pan|accountnumber/i.test(key)) {
        throw new CrmError(400, 'card_not_accepted', 'Send a sandbox token, not a card number.');
      }
      walk(child);
    }
  };
  walk(body);
}

function cleanName(value: unknown, label: string): string {
  const text = String(value || '').trim().replace(/\s+/g, ' ');
  if (text.length < 2 || text.length > 60) throw new CrmError(400, 'bad_name', label + ' is required.');
  if (/@/.test(text) || /\d{3}[-.\s]?\d{3}/.test(text)) {
    throw new CrmError(400, 'bad_name', 'Leave email and phone numbers out of the name.');
  }
  return text;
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

function assertSandboxToken(body: Record<string, unknown>) {
  const opaque = body.opaqueData as { dataDescriptor?: string; dataValue?: string } | undefined;
  const value = String(opaque?.dataValue || '');
  const descriptor = String(opaque?.dataDescriptor || '');
  if (!descriptor || value.length < 8) {
    throw new CrmError(400, 'payment_required', 'A paid event needs a sandbox payment token.');
  }
  if (/^\d{13,19}$/.test(value)) {
    throw new CrmError(400, 'card_not_accepted', 'Send a sandbox token, not a card number.');
  }
}

export function eventQuote(event: LinkedEvent, buyer: BuyerKind, code: string, on: string) {
  const list = buyer === 'member' ? event.memberPriceCents : event.nonMemberPriceCents;
  const codes = String(code || '').trim() ? [String(code).trim()] : [];
  try {
    return quoteBooking({
      listPriceCents: list,
      on,
      locationId: event.locationId,
      brand: event.brand,
      eventType: event.eventType,
      eventId: event.id,
      buyer,
      codes,
      catalog: EVENT_PROMO_CATALOG,
      redemptions: [],
    });
  } catch (err) {
    throw new CrmError(422, 'bad_code', err instanceof Error ? err.message : 'That code does not apply.');
  }
}

/**
 * The lines of ONE VEVENT, America/Chicago, from a day + start time. Reused by the
 * single-event `calendarIcs` and by any caller that needs several VEVENTs in one
 * VCALENDAR (e.g. a camp registration with a VEVENT per booked week). Commas,
 * semicolons, and backslashes are flattened to spaces so a title or a school name
 * can never break the line structure. `durationMinutes` defaults to 90.
 */
export function icsVevent(input: {
  uid: string;
  startDay: string;
  time: string;
  endDay?: string;
  summary: string;
  location: string;
  description: string;
  durationMinutes?: number;
}): string[] {
  const stamp = String(input.startDay).replace(/-/g, '');
  const hm = (input.time || '09:00').replace(':', '');
  const dur = Number.isFinite(input.durationMinutes as number) ? Number(input.durationMinutes) : 90;
  const endMin = Number(hm.slice(0, 2)) * 60 + Number(hm.slice(2)) + dur;
  const endH = String(Math.floor(endMin / 60)).padStart(2, '0');
  const endM = String(endMin % 60).padStart(2, '0');
  const endDay = String(input.endDay || input.startDay).replace(/-/g, '');
  const clean = (text: string) => String(text).replace(/[,;\\]/g, ' ');
  return [
    'BEGIN:VEVENT',
    'UID:' + input.uid,
    'DTSTART;TZID=America/Chicago:' + stamp + 'T' + hm + '00',
    'DTEND;TZID=America/Chicago:' + endDay + 'T' + endH + endM + '00',
    'SUMMARY:' + clean(input.summary),
    'LOCATION:' + clean(input.location),
    'DESCRIPTION:' + clean(input.description),
    'END:VEVENT',
  ];
}

export function calendarIcs(event: LinkedEvent): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//LVLUP//Event preview//EN',
    ...icsVevent({
      uid: event.slug + '@lvlupma.com',
      startDay: event.date,
      time: event.time,
      endDay: event.endDate || event.date,
      summary: event.title,
      location: schoolLabel(event.locationId),
      description: 'Preview booking. Nothing was charged.',
    }),
    'END:VCALENDAR',
  ].join('\r\n');
}

export function publicEventPage(event: LinkedEvent) {
  const spotsLeft = Math.max(0, event.capacity - event.registered);
  return {
    slug: event.slug,
    publicUrl: event.publicUrl,
    brand: event.brand,
    title: event.title,
    type: event.type,
    eventType: event.eventType,
    date: event.date,
    endDate: event.endDate,
    time: event.time,
    locationId: event.locationId,
    schoolName: schoolLabel(event.locationId),
    description: event.blurb,
    capacity: event.capacity,
    registered: event.registered,
    waitlist: event.waitlist,
    spotsLeft,
    full: spotsLeft === 0,
    audience: event.audience,
    eligiblePrograms: event.eligiblePrograms,
    waiverRequired: event.waiverRequired,
    registrationOpensOn: event.registrationOpensOn,
    registrationClosesOn: event.registrationClosesOn,
    promoCode: event.promoCode || null,
    priceLabel: priceLabel(event.nonMemberPriceCents),
    memberPriceLabel: priceLabel(event.memberPriceCents),
    memberPriceCents: event.memberPriceCents,
    nonMemberPriceCents: event.nonMemberPriceCents,
    included: event.memberPriceCents === 0 && event.nonMemberPriceCents === 0,
    published: event.published,
  };
}

export function bookPublicEvent(event: LinkedEvent, body: Record<string, unknown>, on: string) {
  rejectPrivate(body);
  if (on < event.registrationOpensOn) throw new CrmError(409, 'registration_not_open', 'Registration is not open yet.');
  if (on > event.registrationClosesOn) throw new CrmError(409, 'registration_closed', 'Registration is closed.');
  const memberId = String(body.memberId || '').trim();
  let buyer: BuyerKind = 'new_customer';
  let guardian = '';
  let child = '';
  let age = '';
  let email = '';
  let program = '';
  if (memberId) {
    const known = SAMPLE_MEMBERS[memberId];
    if (!known) throw new CrmError(404, 'not_found', 'That member is not in this preview.');
    buyer = 'member';
    guardian = known.guardianName;
    child = known.childName;
    age = known.childAge;
    email = known.email;
    program = known.program;
  } else {
    if (event.audience === 'members') {
      throw new CrmError(403, 'members_only', 'This event is for members. Sign in to book.');
    }
    guardian = cleanName(body.guardianName, 'Parent name');
    child = cleanName(body.childName, 'Child name');
    age = cleanAge(body.childAge);
    email = cleanEmail(body.email);
  }
  if (event.eligiblePrograms.length) {
    if (buyer !== 'member' || !event.eligiblePrograms.includes(program)) {
      throw new CrmError(403, 'not_eligible', 'This event is for selected programs.');
    }
  }
  if (event.waiverRequired && body.waiverAccepted !== true) {
    throw new CrmError(400, 'waiver_required', 'Check the waiver to continue.');
  }
  const quote = eventQuote(event, buyer, String(body.promoCode || ''), on);
  if (quote.dueCents > 0) assertSandboxToken(body);
  const spotsLeft = Math.max(0, event.capacity - event.registered);
  const status = spotsLeft === 0 ? 'waitlisted' : 'registered';
  return {
    status,
    buyer,
    guardianName: guardian,
    childName: child,
    childAge: age,
    email,
    listPriceCents: quote.listPriceCents,
    discountCents: quote.discountCents,
    dueCents: quote.dueCents,
    priceLabel: priceLabel(quote.dueCents),
    calendar: calendarIcs(event),
    publicUrl: event.publicUrl,
  };
}

function findBySlug(events: LinkedEvent[], slug: string): LinkedEvent {
  const key = String(slug || '').trim().toLowerCase();
  const found = events.find(row => row.slug === key);
  if (!found) throw new CrmError(404, 'not_found', 'Event not found.');
  return found;
}

function dryRun(env?: { EVENT_PUBLIC_BOOKING_ENABLED?: string } | null) {
  return {
    enabled: eventBookingEnabled(env),
    charges: false as const,
    charged: false as const,
    persisted: false as const,
    submitted: false as const,
    mode: 'sandbox' as const,
  };
}

export function handlePublicEvents(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  body: Record<string, unknown>;
  env?: { EVENT_PUBLIC_BOOKING_ENABLED?: string } | null;
  events: LinkedEvent[];
}): { status: number; body: unknown } {
  const { method, parts, search, body, env, events } = input;
  if (parts[0] !== 'v1' || parts[1] !== 'public' || parts[2] !== 'events') {
    throw new CrmError(404, 'not_found', 'Event not found.');
  }
  const event = findBySlug(events, parts[3] || '');
  const on = /^\d{4}-\d{2}-\d{2}$/.test(String(body.on || search.get('on') || ''))
    ? String(body.on || search.get('on'))
    : chicagoToday();
  if (method === 'GET' && parts.length === 4) {
    return { status: 200, body: { event: publicEventPage(event), ...dryRun(env) } };
  }
  if (method === 'POST' && parts.length === 5 && parts[4] === 'quote') {
    const buyer: BuyerKind = body.buyer === 'member' ? 'member' : 'new_customer';
    const quote = eventQuote(event, buyer, String(body.promoCode || body.code || ''), on);
    return { status: 200, body: { quote, priceLabel: priceLabel(quote.dueCents), ...dryRun(env) } };
  }
  if (method === 'POST' && parts.length === 5 && parts[4] === 'book') {
    const booking = bookPublicEvent(event, body, on);
    return { status: 200, body: { booking, ...dryRun(env) } };
  }
  throw new CrmError(405, 'method_not_allowed', 'Use GET or POST.');
}
