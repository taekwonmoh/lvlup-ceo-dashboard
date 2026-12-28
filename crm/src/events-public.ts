/**
 * Public, no-login event booking for PERSISTED CRM events (events-admin).
 *
 * The staff "Copy link" URL (`publicEventUrl(brand, slug)`) resolves here. A
 * visitor opens the page in any browser and books WITHOUT a login as a GUEST, or
 * signs in as a MEMBER and books tied to their account. Either way this is
 * preview / no-charge:
 *   - It reads a persisted event by its public slug and that event's price tiers.
 *   - It prices a booking with the one unified discount engine (`applyDiscounts`,
 *     reused — not re-implemented) when a promo code is entered.
 *   - It enforces capacity (full → waitlist) and shows spots-left.
 *   - It NEVER charges a card. Booking is a PREVIEW until EVENT_PUBLIC_BOOKING_ENABLED
 *     is on: while off (the default) `POST .../book` validates + prices and writes
 *     nothing (persisted:false). While on it records a registration — a guest becomes a
 *     lightweight lead (source 'event_page') + an event_registrations row; a signed-in
 *     member books under their own family_id — and keeps events.registered in step. The
 *     payment is always a preview intent; no card is taken and no money settles here.
 *
 * Member vs guest pricing:
 *   - Member path → `events.member_price_cents` (or a non-member-only tier).
 *   - Guest path  → `events.non_member_price_cents` (member-only tiers are hidden).
 *   - A missing price is not free. It refuses sign-up until staff set one (`event-open.ts`).
 *
 * It does not fork the event model or the discount engine: it reuses
 * `event-links.ts` (slug/url/priceLabel) and `discounts.ts`
 * (`loadDiscounts` + `applyDiscounts`).
 */
import { CrmError } from './errors.ts';
import { withTx, type SqlPool, type Sql } from './query.ts';
import { lockEventForSignup } from './event-seats.ts';
import { earlierSignupEmail, emailSignup, noteSignup, onlyTyped } from './event-signup-email.ts';
import { guestSignups } from './event-orders.ts';
import type { FollowUpDeps } from './payment-followup.ts';
import { assertPublicWriteLimits, type PublicGuardEnv } from './public-guard.ts';
import { priceLabel, publicEventUrl, chicagoToday, eventBookingEnabled } from './event-links.ts';
import { loadDiscounts, applyDiscounts, type Cart, type DiscountContext } from './discounts.ts';
import { readCustomFields, type CustomField } from './event-custom-fields.ts';
import { findCardPayload } from './card-guard.ts';
import { bookOnGoNinja, eventPrices, OFFER_CENTS_SQL, OPENS_SOON, priceNotSet, windowClosed } from './event-open.ts';
import { goNinjaSelling, isPrivateBooking, membersOnlyRow, soldOnGoNinja } from './event-share.ts';
import { textTheSchool } from './school-senders.ts';
import { handlePublicCheckout, isPublicCheckoutPath, publicPaymentOn, type CheckoutDeps, type CheckoutEnv } from './event-checkout.ts';
import { refuseEventOnHold } from './hold-gate.ts';
import { isPrivateLessonRow } from './private-lessons.ts';
import { cardRequiredToBook, enforceRegistration, type RegistrationBillingEnv } from './registration-eligibility.ts';
import { BELT_CHOICES, pickEventsFirst, tournamentOf, TOURNAMENT_SQL, withTournament, type Tournament } from './tournament-entries.ts';

export type PublicBookingEnv = RegistrationBillingEnv & CheckoutEnv;

export type PublicTier = {
  id: string;
  name: string;
  amountCents: number;
  memberOnly: boolean;
  capacity: number | null;
  sort: number;
};

export type PublicEvent = {
  id: string;
  slug: string;
  name: string;
  brand: 'lvlup' | 'goninja';
  locationId: string | null;
  eventType: string;
  startsOn: string | null;
  endsOn: string | null;
  startTime: string | null;
  endTime: string | null;
  description: string | null;
  capacity: number | null;
  registered: number;
  /** Null when no price is set. That is not free: families cannot sign up yet. See event-open.ts. */
  memberPriceCents: number | null;
  nonMemberPriceCents: number | null;
  published: boolean;
  tiers: PublicTier[];
  /** Cosmetic availability DISPLAY mode. Never affects enforcement. */
  spotsDisplay: SpotsDisplay;
  /** SmartPages registration form field schema (display/validation only). */
  customFields: CustomField[];
  /** Only families signed in to the member app may sign up: marked members only, or a belt test. */
  membersOnly?: boolean;
  canceled?: boolean;
  /** Booked on goninja.net, which counts the seats. Never here. */
  onGoNinja?: boolean;
  /** The first and last day families can sign up. Blank is no limit. */
  opensOn?: string | null;
  closesOn?: string | null;
  /** A private lesson or a birthday party. Its name is a family's, so this page never shows it. */
  privateBooking?: boolean;
  /** The event's own picture, the one the members' homepage shows. */
  photoUrl?: string | null;
  /** Set for an active tournament: people pick events, and the price comes from these rules. */
  tournament?: Tournament | null;
};

export type Buyer = 'member' | 'guest';
export type SpotsDisplay = 'precise' | 'half' | 'limited' | 'none';

function rowBrand(value: unknown): 'lvlup' | 'goninja' {
  return value === 'goninja' ? 'goninja' : 'lvlup';
}

function intOr(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

function nullableInt(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function mapTier(row: Record<string, unknown>): PublicTier {
  return {
    id: String(row.id),
    name: String(row.name ?? ''),
    amountCents: intOr(row.amount_cents, 0),
    memberOnly: row.member_only === true,
    capacity: nullableInt(row.capacity),
    sort: intOr(row.sort, 0),
  };
}

function mapEvent(row: Record<string, unknown>, tiers: PublicTier[], onGoNinja: boolean): PublicEvent {
  const prices = eventPrices(row);
  return withTournament<PublicEvent>({
    id: String(row.id),
    slug: String(row.slug ?? ''),
    name: String(row.name ?? ''),
    brand: rowBrand(row.brand),
    locationId: row.location_id == null ? null : String(row.location_id),
    eventType: String(row.event_type ?? 'other'),
    startsOn: row.starts_on == null ? null : String(row.starts_on),
    endsOn: row.ends_on == null ? null : String(row.ends_on),
    startTime: row.start_time == null ? null : String(row.start_time).slice(0, 5),
    endTime: row.end_time == null ? null : String(row.end_time).slice(0, 5),
    description: row.description == null ? null : String(row.description),
    capacity: nullableInt(row.capacity),
    registered: intOr(row.registered, 0),
    memberPriceCents: prices.member,
    nonMemberPriceCents: prices.guest,
    published: row.published === true,
    tiers: tiers.slice().sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name)),
    spotsDisplay: (['precise', 'half', 'limited', 'none'].includes(String(row.spots_display))
      ? String(row.spots_display) : 'precise') as SpotsDisplay,
    customFields: readCustomFields(row.custom_fields),
    membersOnly: membersOnlyRow(row),
    canceled: row.cancelled_at != null,
    onGoNinja,
    opensOn: row.registration_opens_on == null ? null : String(row.registration_opens_on),
    closesOn: row.registration_closes_on == null ? null : String(row.registration_closes_on),
    privateBooking: isPrivateBooking(row),
    photoUrl: String(row.photo_url ?? '').trim() || null,
  }, tournamentOf(row));
}

// Dates as text: a date column otherwise arrives as a Date, which no page can print.
const EVENT_SELECT =
  `select id, slug, name, brand, location_id, event_type, starts_on::text as starts_on, ends_on::text as ends_on,
          start_time, end_time, description, capacity, registered,
          price_cents, member_price_cents, non_member_price_cents, published, spots_display, custom_fields, audience,
          rank_advancement, cancelled_at, instructor_id, photo_url,
          registration_opens_on::text as registration_opens_on, registration_closes_on::text as registration_closes_on, ${OFFER_CENTS_SQL},
          ${TOURNAMENT_SQL}
   from events`;

/** Shared loader: one event row by a unique column, plus its active price tiers. */
async function loadEventWhere(db: Sql, column: 'slug' | 'id', value: string): Promise<PublicEvent | null> {
  const found = await db.query(`${EVENT_SELECT} where ${column} = $1 limit 1`, [value]);
  const row = found.rows[0];
  if (!row) return null;
  const tierRows = await db.query(
    `select id, name, amount_cents, member_only, capacity, sort
     from event_price_tiers where event_id = $1 and active = true
     order by sort, name`,
    [row.id],
  );
  return mapEvent(row, tierRows.rows.map(mapTier), soldOnGoNinja(await goNinjaSelling(db, [row]), row));
}

/** Load a persisted event by its public slug, with its price tiers. Null when none. */
export async function loadPublicEvent(db: Sql, slug: string): Promise<PublicEvent | null> {
  const key = String(slug || '').trim().toLowerCase();
  if (!key) return null;
  return loadEventWhere(db, 'slug', key);
}

/**
 * Load a persisted event by its id, with its price tiers. Null when none. Unlike
 * loadPublicEvent this does not lower-case or require `published` — staff register
 * for an event by id, including an unpublished one.
 */
export async function loadEventById(db: Sql, id: string): Promise<PublicEvent | null> {
  const key = String(id || '').trim();
  if (!key) return null;
  return loadEventWhere(db, 'id', key);
}

/** Tiers a given buyer may pick (member-only tiers are hidden from a guest). */
export function tiersForBuyer(event: PublicEvent, buyer: Buyer): PublicTier[] {
  return event.tiers.filter(t => buyer === 'member' || !t.memberOnly);
}

/** The base (pre-discount) price in cents for a buyer and an optional tier id. Null when no price is set. */
export function basePriceCents(event: PublicEvent, buyer: Buyer, tierId?: string | null): number | null {
  if (tierId) {
    const tier = event.tiers.find(t => t.id === tierId);
    if (!tier) throw new CrmError(400, 'bad_tier', 'That price tier is not on this event.');
    if (tier.memberOnly && buyer !== 'member') {
      throw new CrmError(403, 'member_tier', 'That tier is for members. Sign in to pick it.');
    }
    return tier.amountCents;
  }
  return buyer === 'member' ? event.memberPriceCents : event.nonMemberPriceCents;
}

/**
 * What it costs one person to come. When options exist and none was named, the highest one,
 * so an event priced only in its options is never joined for free. Null when no price is set:
 * an option only members see is no price for a guest, unless it costs something.
 */
export function priceToJoin(event: PublicEvent, buyer: Buyer, tierId?: string | null): number | null {
  if (tierId) return basePriceCents(event, buyer, tierId);
  const base = basePriceCents(event, buyer);
  const highest = (tiers: PublicTier[]) => Math.max(...tiers.map(tier => tier.amountCents));
  const mine = tiersForBuyer(event, buyer);
  if (mine.length) return highest(mine);
  if (base) return base;
  return event.tiers.length && highest(event.tiers) > 0 ? highest(event.tiers) : base;
}

/** The price to sign up, or a refusal when the event has none yet or is outside its sign-up days. */
export function openPrice(event: PublicEvent, buyer: Buyer, tierId?: string | null, nothing?: string): number {
  const cents = priceToJoin(event, buyer, tierId);
  if (cents == null) throw priceNotSet(nothing);
  const closed = windowClosed(event);
  if (closed) throw closed;
  return cents;
}

/** What a page or a list says for a price. A missing one is never "Free" or "Included". */
export const priceWords = (cents: number | null): string => (cents == null ? OPENS_SOON : priceLabel(cents));

/** The price options this buyer can pick now, for a page that may be showing old ones. */
export function priceOptions(event: PublicEvent, buyer: Buyer): Array<{ id: string; name: string; amountCents: number }> {
  return tiersForBuyer(event, buyer).map(({ id, name, amountCents }) => ({ id, name, amountCents }));
}

export function spotsLeft(event: PublicEvent): number | null {
  if (event.capacity == null) return null;
  return Math.max(0, event.capacity - Math.max(0, event.registered));
}

export function isFull(event: PublicEvent): boolean {
  const left = spotsLeft(event);
  return left != null && left === 0;
}

/**
 * The PUBLIC-facing availability (MyStudio-style). Display only: enforcement always
 * uses the true spots-left (`isFull`/`spotsLeft`). Returns the number to show (or
 * null) and the label to show (or null). Never shows MORE than reality.
 *   - precise: the real number ("7 spots left").
 *   - half:    floor(real/2) to look busier; 1-2 left → "Limited space available".
 *   - limited: "Limited space available" whenever any remain.
 *   - none:    nothing.
 * "Sold out" at 0 for every mode except none (which shows nothing). An event with
 * no capacity has no availability to show.
 */
export function availabilityDisplay(event: PublicEvent): { spotsLeftDisplay: number | null; label: string | null } {
  const left = spotsLeft(event);
  const mode = event.spotsDisplay;
  if (left == null) return { spotsLeftDisplay: null, label: null }; // no capacity set
  if (mode === 'none') return { spotsLeftDisplay: null, label: null };
  if (left === 0) return { spotsLeftDisplay: 0, label: 'Sold out' };
  if (mode === 'limited') return { spotsLeftDisplay: null, label: 'Limited space available' };
  if (mode === 'half') {
    if (left <= 2) return { spotsLeftDisplay: null, label: 'Limited space available' };
    const shown = Math.floor(left / 2); // always <= reality
    return { spotsLeftDisplay: shown, label: shown === 1 ? '1 spot left' : shown + ' spots left' };
  }
  // precise
  return { spotsLeftDisplay: left, label: left === 1 ? '1 spot left' : left + ' spots left' };
}

/** The public page payload: the event, the buyer-visible tiers, and spots-left. */
export function publicEventView(event: PublicEvent) {
  const availability = availabilityDisplay(event);
  return {
    slug: event.slug,
    publicUrl: publicEventUrl(event.brand, event.slug),
    id: event.id,
    name: event.name,
    brand: event.brand,
    locationId: event.locationId,
    eventType: event.eventType,
    startsOn: event.startsOn,
    endsOn: event.endsOn,
    startTime: event.startTime,
    endTime: event.endTime,
    description: event.description,
    photoUrl: event.photoUrl ?? null,
    capacity: event.capacity,
    registered: event.registered,
    // DISPLAY-only: the number/label honor spots_display; `full` is real capacity.
    spotsDisplay: event.spotsDisplay,
    spotsLeft: availability.spotsLeftDisplay,
    availabilityLabel: availability.label,
    full: isFull(event),
    memberPriceCents: event.memberPriceCents,
    nonMemberPriceCents: event.nonMemberPriceCents,
    memberPriceLabel: priceWords(event.memberPriceCents ?? priceToJoin(event, 'member')),
    nonMemberPriceLabel: priceWords(event.nonMemberPriceCents ?? priceToJoin(event, 'guest')),
    /** False while no price is set, so the page says "Sign-up opens soon" and has no way to sign up. */
    priceSet: priceToJoin(event, event.membersOnly ? 'member' : 'guest') != null,
    registrationOpensOn: event.opensOn ?? null,
    registrationClosesOn: event.closesOn ?? null,
    tiers: event.tiers.map(t => ({
      id: t.id,
      name: t.name,
      amountCents: t.amountCents,
      priceLabel: priceLabel(t.amountCents),
      memberOnly: t.memberOnly,
    })),
    customFields: event.customFields,
    published: event.published,
    audience: event.membersOnly ? 'members' : 'public',
    /** One sign-up can bring this many children. In a tournament each person has events of their own, so it is one at a time. */
    maxChildren: event.tournament ? 1 : MAX_CHILDREN,
    // The prices above are then "from" prices. What one person pays comes from the quote.
    ...(event.tournament ? { tournament: { open: event.tournament.open, visitors: event.tournament.rules.visitors, payHost: event.tournament.rules.paidTo === 'host', belts: BELT_CHOICES, ...(event.tournament.rules.paidTo === 'ata' ? { ataSite: true } : {}) } } : {}),
  };
}

export type QuoteResult = {
  buyer: Buyer;
  tierId: string | null;
  subtotalCents: number;
  discountCents: number;
  totalCents: number;
  priceLabel: string;
  code: string | null;
  applied: Array<{ code: string | null; label: string; amountCents: number }>;
  charges: false;
};

/**
 * Price a booking. The base price (tier or member/non-member) runs through the one
 * unified discount engine when a promo code is supplied. Preview / no-charge.
 */
export async function quotePublicBooking(
  db: Sql,
  event: PublicEvent,
  input: { buyer: Buyer; tierId?: string | null; code?: unknown; on?: string },
): Promise<QuoteResult> {
  const buyer = input.buyer === 'member' ? 'member' : 'guest';
  // Named no option yet: the highest one, the same as when they sign up.
  const subtotal = basePriceCents(event, buyer, input.tierId) ?? priceToJoin(event, buyer);
  if (subtotal == null) throw priceNotSet();
  const code = String(input.code || '').trim() || null;
  const on = /^\d{4}-\d{2}-\d{2}$/.test(String(input.on || '')) ? String(input.on) : chicagoToday();

  let discountCents = 0;
  const applied: QuoteResult['applied'] = [];
  if (code && subtotal > 0) {
    const catalog = await loadDiscounts(db, {
      locationId: event.locationId || '',
      brand: event.brand,
      code,
    });
    const cart: Cart = {
      lines: [{ lineId: 'event', kind: 'event', amountCents: subtotal }],
      locationId: event.locationId || '',
      brand: event.brand,
      code,
    };
    const ctx: DiscountContext = { on, customerStatus: buyer === 'member' ? 'existing' : 'new' };
    const result = applyDiscounts(cart, ctx, catalog);
    discountCents = result.discountCents;
    for (const a of result.applied) applied.push({ code: a.code, label: a.label, amountCents: a.amountCents });
  }

  const total = Math.max(0, subtotal - discountCents);
  return {
    buyer,
    tierId: input.tierId || null,
    subtotalCents: subtotal,
    discountCents,
    totalCents: total,
    priceLabel: priceLabel(total),
    code,
    applied,
    charges: false,
  };
}

export function cleanName(value: unknown, label: string): string {
  const text = String(value || '').trim().replace(/\s+/g, ' ');
  if (text.length < 2 || text.length > 60) throw new CrmError(400, 'bad_name', label + ' is required.');
  if (/@/.test(text) || /\d{3}[-.\s]?\d{3}[-.\s]?\d{4}/.test(text)) {
    throw new CrmError(400, 'bad_name', 'Leave email and phone numbers out of the name.');
  }
  return text;
}

export function cleanEmail(value: unknown): string {
  const email = String(value || '').trim().toLowerCase();
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) {
    throw new CrmError(400, 'bad_email', 'Add an email address.');
  }
  return email;
}

export type BookingPreview = {
  status: 'registered' | 'waitlisted';
  buyer: Buyer;
  memberId: string | null;
  guestName: string | null;
  guestEmail: string | null;
  tierId: string | null;
  quote: QuoteResult;
  persisted: false;
  charges: false;
};

/**
 * Preview a booking as a MEMBER (memberId present) or a GUEST (name + email).
 * Enforces capacity (full → waitlisted). Persists nothing and charges nothing.
 */
export async function previewPublicBooking(
  db: Sql,
  event: PublicEvent,
  body: Record<string, unknown>,
  opts: { memberId?: string | null; on?: string },
): Promise<BookingPreview> {
  const memberId = opts.memberId ? String(opts.memberId) : (body.memberId ? String(body.memberId) : null);
  const buyer: Buyer = memberId ? 'member' : 'guest';
  let guestName: string | null = null;
  let guestEmail: string | null = null;
  if (buyer === 'guest') {
    guestName = cleanName(body.guestName ?? body.name, 'Your name');
    guestEmail = cleanEmail(body.email ?? body.guestEmail);
  }
  const tierId = body.tierId ? String(body.tierId) : null;
  const quote = await quotePublicBooking(db, event, { buyer, tierId, code: body.code ?? body.promoCode, on: opts.on });
  const status: BookingPreview['status'] = isFull(event) ? 'waitlisted' : 'registered';
  return { status, buyer, memberId, guestName, guestEmail, tierId, quote, persisted: false, charges: false };
}

export type PublicRegistration = {
  status: 'registered' | 'waitlisted';
  buyer: Buyer;
  memberId: string | null;
  guestName: string | null;
  guestEmail: string | null;
  tierId: string | null;
  quote: QuoteResult;
  registrationId: string;
  persisted: true;
  charges: false;
  /** They were on the list already. Nothing was added. */
  already?: true;
  /** Each child a guest named, with their own answer. */
  children?: GuestSeat[];
};
type GuestSeat = { registrationId: string; name: string | null; status: 'registered' | 'waitlisted'; already: boolean };

/** Optional single-word child name / age for a guest lead. Blank → null. */
export function optionalChild(value: unknown): string | null {
  const text = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (!text) return null;
  if (text.length > 60 || /@/.test(text) || /\d{3}[-.\s]?\d{3}[-.\s]?\d{4}/.test(text)) return null;
  return text;
}
export function optionalAge(value: unknown): string | null {
  if (value == null || value === '') return null;
  const age = Number(value);
  if (!Number.isInteger(age) || age < 2 || age > 99) return null;
  return String(age);
}

export const MAX_CHILDREN = 6;
export type GuestChild = { name: string | null; age: string | null };

/** Who a guest is bringing. One person can leave the name and age out, as before. Several need both, and each is listed once. */
export function guestChildren(body: Record<string, unknown>): GuestChild[] {
  if (body.children == null) return [{ name: optionalChild(body.child ?? body.childName), age: optionalAge(body.age ?? body.childAge) }];
  const list = body.children;
  if (!Array.isArray(list) || !list.length) throw new CrmError(400, 'bad_children', 'Add a name and an age for each child.');
  if (list.length > MAX_CHILDREN) throw new CrmError(400, 'too_many_children', `One sign-up can bring ${MAX_CHILDREN} children. Sign up the others after this one.`);
  const children = list.map(row => {
    const child = (row && typeof row === 'object' ? row : {}) as Record<string, unknown>;
    const name = optionalChild(child.name);
    const age = optionalAge(child.age);
    if (!name || name.length < 2 || !age) throw new CrmError(400, 'bad_children', 'Add a name and an age for each child.');
    return { name, age };
  });
  const names = children.map(child => child.name.toLowerCase());
  const twice = names.findIndex((name, index) => names.indexOf(name) !== index);
  if (twice >= 0) throw new CrmError(400, 'same_child', `${children[twice].name} is listed twice. Add a last name if they are two children.`);
  return children;
}

/** A booking link never answers for an event that was called off. */
export function canceledEvent(): CrmError {
  return new CrmError(409, 'cancelled', 'This event was canceled.');
}

/** An event this page never opens or books, however it got its link. Null when it can. */
export function closedOnThisPage(event: PublicEvent): CrmError | null {
  if (event.privateBooking) return new CrmError(404, 'not_found', 'Event not found.');
  if (event.canceled) return canceledEvent();
  return event.onGoNinja ? bookOnGoNinja() : null;
}

export function membersOnlyEvent(): CrmError {
  return new CrmError(403, 'members_only', 'This event is for members. Sign in to the member app to sign up. Nothing was booked.');
}

/**
 * GATED persist of a public booking (EVENT_PUBLIC_BOOKING_ENABLED on). A guest becomes
 * a lightweight lead (source 'event_page') tied to an event_registrations row, one for each
 * child; a member books under their own family_id. A seated spot bumps events.registered.
 * Several children all get a spot or none do. Never charges.
 */
async function persistPublicBooking(
  pool: SqlPool,
  event: PublicEvent,
  preview: BookingPreview,
  body: Record<string, unknown>,
  children: GuestChild[],
  /** Set when they asked for the waitlist: what to say if there is room after all. */
  waitlistOnly: string | null = null,
  by: { email: string; familyIds: string[]; followUp?: FollowUpDeps } = { email: '', familyIds: [] },
): Promise<{ registration: PublicRegistration; note: string | null; mine: boolean }> {
  return withTx(pool, async client => {
    let family: string | null = null;
    const answer = async (seats: GuestSeat[]) => {
      const already = seats.every(seat => seat.already);
      // Somebody who is not signed in can name a student. The email then goes to the family, and the page does not say where.
      const mine = preview.buyer === 'guest' || (!!family && by.familyIds.includes(family));
      const registration: PublicRegistration = {
        status: seats.some(seat => seat.status === 'waitlisted') ? 'waitlisted' : 'registered', buyer: preview.buyer, memberId: preview.memberId, guestName: preview.guestName, guestEmail: preview.guestEmail, tierId: preview.tierId,
        quote: preview.quote, registrationId: seats[0].registrationId, persisted: true, charges: false, ...(already ? { already } : {}),
        ...(preview.buyer === 'guest' ? { children: seats } : {}),
      };
      return { registration, mine, note: already ? null : await noteSignup(client, by.followUp, {
        eventId: event.id, saved: seats.filter(seat => !seat.already).map(seat => ({ id: seat.registrationId, status: seat.status })), email: preview.buyer === 'guest' ? preview.guestEmail : mine ? by.email : null,
      }) };
    };
    const left = await lockEventForSignup(client, event.id);
    const room = (needed: number): PublicRegistration['status'] => {
      if (waitlistOnly && left >= Math.max(1, needed)) throw new CrmError(409, 'spots_open', `There is room now. ${waitlistOnly} Nothing was booked.`);
      if (left > 0 && left < needed && !waitlistOnly) {
        throw new CrmError(409, 'event_full', `Only ${left === 1 ? '1 spot is' : `${left} spots are`} left, and you picked ${needed} children. Nothing was booked.`);
      }
      return left > 0 && left >= needed ? 'registered' : 'waitlisted';
    };
    const seated = (count: number) => client.query('update events set registered = coalesce(registered, 0) + $2 where id = $1', [event.id, count]);
    if (preview.buyer === 'member' && preview.memberId) {
      const found = await client.query('select family_id from members where id = $1 limit 1', [preview.memberId]);
      const row = found.rows[0];
      if (!row) throw new CrmError(404, 'member_not_found', 'That member was not found.');
      family = row.family_id == null ? null : String(row.family_id);
      const have = await client.query(
        `select 1 from event_registrations where event_id = $1 and member_id = $2 and status <> 'cancelled'`,
        [event.id, preview.memberId],
      );
      if (have.rowCount) throw new CrmError(409, 'already_registered', 'Already signed up for this event.');
      const status = room(1);
      const inserted = await client.query(
        `insert into event_registrations (event_id, member_id, family_id, status)
         values ($1, $2, $3, $4) returning id`,
        [event.id, preview.memberId, String(row.family_id), status],
      );
      if (status === 'registered') await seated(1);
      return answer([{ registrationId: String(inserted.rows[0].id), name: null, status, already: false }]);
    }
    const locationId = event.locationId || String(body.locationId ?? '').trim();
    if (!locationId) throw new CrmError(400, 'location_required', 'This event has no single location to register under.');
    // Pressed twice, tried again, typed their own name another way, or staff added the child first: one spot, and one email.
    const have: Array<{ id: string; status: PublicRegistration['status'] } | undefined> = [];
    for (const child of children) {
      have.push((await guestSignups(client, event.id, preview.guestEmail || '', child.name || preview.guestName || ''))[0] as { id: string; status: PublicRegistration['status'] } | undefined);
    }
    const status = room(have.filter(row => row?.status !== 'registered').length);
    const seats: GuestSeat[] = [];
    for (const [index, child] of children.entries()) {
      const mine = have[index];
      if (mine && (mine.status === 'registered' || status === 'waitlisted')) {
        seats.push({ registrationId: String(mine.id), name: child.name, status: mine.status, already: true });
        continue;
      }
      if (mine) {
        await client.query(`update event_registrations set status = 'registered' where id = $1`, [mine.id]);
        seats.push({ registrationId: String(mine.id), name: child.name, status, already: false });
        continue;
      }
      const lead = await client.query(
        `insert into leads (location_id, guardian_name, email, child_name, child_age, source, status)
         values ($1, $2, $3, $4, $5, 'event_page', 'new') returning id`,
        [locationId, preview.guestName, preview.guestEmail, child.name, child.age],
      );
      const inserted = await client.query(
        `insert into event_registrations (event_id, lead_id, status)
         values ($1, $2, $3) returning id`,
        [event.id, String(lead.rows[0].id), status],
      );
      seats.push({ registrationId: String(inserted.rows[0].id), name: child.name, status, already: false });
    }
    const taken = seats.filter(seat => !seat.already && seat.status === 'registered').length;
    if (taken) await seated(taken);
    return answer(seats);
  });
}

/** Anybody can type a student's id. For a members event it has to be their own login, or their child's. */
async function signedInFor(db: Sql, actor: { memberId?: string | null; familyIds?: string[] } | null, memberId: string | null): Promise<boolean> {
  if (!actor || !memberId) return false;
  if (actor.memberId === memberId) return true;
  const family = (await db.query('select family_id from members where id = $1 limit 1', [memberId])).rows[0]?.family_id;
  return family != null && (actor.familyIds || []).includes(String(family));
}

/** GET /v1/public/events/:slug (+ /quote, /book) for PERSISTED events. */
export async function handleEventsPublic(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  body: Record<string, unknown>;
  actor: { role?: string; memberId?: string | null; email?: string; familyIds?: string[] } | null;
  pool: SqlPool;
  env?: PublicBookingEnv;
  clientIp?: string;
  deps?: CheckoutDeps;
}): Promise<{ status: number; body: unknown } | null> {
  const { method, parts, search, body, actor, pool, env } = input;
  if (parts[0] !== 'v1' || parts[1] !== 'public' || parts[2] !== 'events' || parts.length < 4) return null;
  const event = await loadPublicEvent(pool, parts[3] || '');
  if (!event) return null; // Not a persisted event — the caller falls back to the sample path.
  // Someone who paid before it was closed here can still look up their payment. A new payment is refused in the checkout.
  const lookingBack = parts[4] === 'orders' || parts[4] === 'pay';
  if (!event.published && !event.canceled) throw new CrmError(404, 'not_found', 'Event not found.');
  const closed = closedOnThisPage(event);
  if (closed && !lookingBack) throw closed;

  const on = String(body.on || search.get('on') || '') || undefined;
  const memberId = actor && actor.role === 'member' ? (actor.memberId || null) : null;

  if (method === 'GET' && parts.length === 4) {
    const payment = { online: await publicPaymentOn(pool, env, event) };
    return { status: 200, body: { event: { ...publicEventView(event), payment }, persisted: false, charges: false } };
  }
  if (env && isPublicCheckoutPath(method, parts)) {
    return await handlePublicCheckout({ parts, body, event, pool, env, clientIp: input.clientIp, deps: input.deps || {} });
  }
  if (method === 'POST' && parts.length === 5 && parts[4] === 'quote') {
    const buyer: Buyer = memberId || body.buyer === 'member' ? 'member' : 'guest';
    const quote = await quotePublicBooking(pool, event, {
      buyer,
      tierId: body.tierId ? String(body.tierId) : null,
      code: body.code ?? body.promoCode,
      on,
    });
    return { status: 200, body: { quote, persisted: false, charges: false } };
  }
  if (method === 'POST' && parts.length === 5 && parts[4] === 'book') {
    // A card number must never reach a public booking — payment is a preview intent.
    if (findCardPayload(body)) {
      throw new CrmError(400, 'card_not_accepted', 'Card numbers are not accepted here. Payment is a preview and never charges.');
    }
    if (event.membersOnly && !await signedInFor(pool, actor, memberId || (body.memberId ? String(body.memberId) : null))) throw membersOnlyEvent();
    const preview = await previewPublicBooking(pool, event, body, { memberId, on });
    if (preview.buyer === 'member' && preview.memberId) {
      const home = await pool.query(`select location_id, btrim(concat_ws(' ', first_name, last_name)) as name from members where id = $1`, [preview.memberId]);
      const school = event.locationId || String(home.rows[0]?.location_id || '');
      await enforceRegistration(pool, {
        actor: null,
        memberId: preview.memberId,
        locationId: school,
        targetKind: 'event',
        targetId: event.id,
        asOf: on,
        requirePaymentMethod: preview.quote.totalCents > 0 && await cardRequiredToBook(pool, env, school),
      });
      const row = (await pool.query(`select name, instructor_id, starts_on::text as day from events where id = $1`, [event.id])).rows[0] || {};
      await refuseEventOnHold(pool, { id: preview.memberId, name: String(home.rows[0]?.name || 'This member') }, { type: event.eventType, firstDay: row.day, lesson: isPrivateLessonRow(row), locationId: event.locationId });
    }
    const children = preview.buyer === 'guest' ? guestChildren(body) : [];
    // The list price decides, not a promo code: a code's limit is only counted when paying online.
    const listCents = openPrice(event, preview.buyer, preview.tierId);
    if (!eventBookingEnabled(env)) {
      return { status: 200, body: { booking: preview, persisted: false, charges: false } };
    }
    if (event.tournament && body.waitlist !== true) throw pickEventsFirst(event.tournament);
    const takesPayment = await publicPaymentOn(pool, env, event);
    const limited = event.tiers.find(tier => tier.id === preview.tierId)?.capacity != null;
    // A full event: a place in line, and nothing is charged.
    const waitlist = body.waitlist === true;
    if (takesPayment && !waitlist && (listCents > 0 || limited)) {
      throw new CrmError(409, 'pay_online', `${listCents > 0 ? `This event is ${priceLabel(listCents)}. Pay for it to sign up.` : 'Choose your price option on the sign-up page.'} Nothing was booked. Refresh the page if you do not see a way to pay.`);
    }
    if (listCents > 0 && !takesPayment) {
      throw new CrmError(409, 'call_school', `This event is ${priceLabel(listCents)}. To sign up and pay, ${textTheSchool(event.locationId)}. Nothing was booked.`);
    }
    await assertPublicWriteLimits(pool, (env || {}) as PublicGuardEnv, { endpoint: 'event', ip: input.clientIp, email: preview.guestEmail, target: event.id, perTarget: 60 });
    const followUp = input.deps?.followUp;
    const { registration, note, mine } = await persistPublicBooking(pool, event, preview, body, children, waitlist ? (listCents > 0 ? 'Pay to sign up.' : 'You can sign up.') : null,
      { email: actor?.email || '', familyIds: actor?.familyIds || [], followUp });
    const email = registration.already ? await earlierSignupEmail(pool, followUp, registration.children?.map(child => child.registrationId) || [registration.registrationId]).catch(() => ({ status: 'none' as const, to: [] })) : await emailSignup(pool, followUp, note);
    return { status: 201, body: { booking: registration, confirmation: mine && registration.buyer === 'member' ? email : onlyTyped(email, registration.guestEmail), persisted: true, charges: false } };
  }
  throw new CrmError(405, 'method_not_allowed', 'Use GET or POST.');
}

export type PublicListEnv = { EVENTS_PUBLIC_LIST_ENABLED?: string };

export function publicEventListEnabled(env: PublicListEnv | undefined): boolean {
  return env?.EVENTS_PUBLIC_LIST_ENABLED === '1';
}

function listedLink(selling: Set<string>, row: Record<string, unknown>): { slug: string | null; publicUrl: string | null } {
  const slug = row.slug && !soldOnGoNinja(selling, row) ? String(row.slug) : null;
  return { slug, publicUrl: slug && publicEventUrl(rowBrand(row.brand), slug) };
}

/**
 * GET /v1/public/events — the list the members site should read.
 * While the flag is off this returns no rows, so the old Firebase calendar
 * stays the one parents see. The CRM events table is the writer once the
 * dashboard stops calling the old project. See docs/crm/events-read-path.md.
 */
export async function listMemberSiteEvents(pool: SqlPool, env: PublicListEnv | undefined): Promise<{ status: number; body: unknown }> {
  if (!publicEventListEnabled(env)) {
    return { status: 200, body: { enabled: false, source: 'crm', events: [], charges: false } };
  }
  const r = await pool.query(
    `select id, slug, name, brand, location_id, event_type, starts_on::text as starts_on, ends_on::text as ends_on, published, instructor_id
       from events
      where published = true and cancelled_at is null and hidden_from_students is not true
      order by starts_on nulls last, name`,
  );
  // A date that goninja.net sells stays on the calendar without a link. A family's private booking is not on it at all.
  const selling = await goNinjaSelling(pool, r.rows);
  const events = r.rows.filter(row => !isPrivateBooking(row)).map(row => ({
    id: String(row.id),
    ...listedLink(selling, row),
    name: String(row.name ?? ''),
    brand: rowBrand(row.brand),
    locationId: row.location_id ? String(row.location_id) : null,
    eventType: String(row.event_type ?? ''),
    startsOn: row.starts_on ? String(row.starts_on).slice(0, 10) : null,
    endsOn: row.ends_on ? String(row.ends_on).slice(0, 10) : null,
  }));
  return { status: 200, body: { enabled: true, source: 'crm', events, charges: false } };
}
