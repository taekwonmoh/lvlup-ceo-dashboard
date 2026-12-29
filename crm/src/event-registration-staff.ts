/**
 * Staff event ROSTER — add existing members or quick-add walk-in guests to an event,
 * cancel a spot, and read the roster. This is the GymDesk "Manage & roster" flow that
 * the dedicated Events area (ui/staff.js eventManageRow) opens, the staff counterpart
 * to the public, no-login camp flow (camp-registration.ts) and single-event booking
 * (events-public.ts).
 *
 * Gated / preview / never-charges:
 *   - Staff/admin only (assertStaff). A non-staff actor is refused (403); a null actor
 *     is refused (401) before any auth check.
 *   - The ROSTER READ (GET) is always available — it is read-only and lists only the
 *     event's own registrations (member or lead name, rank, home school, status,
 *     and sign-up time), never card, payment, or cross-event data.
 *   - The WRITES (register / cancel / move) are GATED by EVENT_REGISTRATION_ENABLED
 *     (default '0'). While OFF they VALIDATE and PRICE the request, return the
 *     normalized draft (with the POS charge line a paid spot WOULD create), and
 *     persist NOTHING (`persisted:false`). While ON they INSERT/UPDATE
 *     event_registrations (migrations 001/006/137) and keep events.registered in
 *     step (`persisted:true`). A move updates event_id on the same row. It does
 *     not insert a registration, an invoice, a charge, or a refund.
 *   - A walk-in guest is recorded as a lightweight LEAD (the event_registrations table
 *     already ties a registration to a member OR a lead — no new table, no new column).
 *     A member registration carries the member's family_id to satisfy the existing
 *     attribution CHECK.
 *   - Nothing here charges a card. A paid spot returns a POS charge LINE (kind:'event',
 *     the canonical `events` / `gn_events` revenue category) for the caller to hand to
 *     the gated POS charge flow (pos-charge.ts); money settlement stays behind that
 *     endpoint's own gate. Every response pins `charged:false`.
 */
import { eventPrices } from './event-open.ts';
import { CrmError } from './errors.ts';
import { assertStaff, canSeeLocation, moneyReaches, type Actor } from './auth.ts';
import { cardRequiredToBook, enforceRegistration, type RegistrationBillingEnv } from './registration-eligibility.ts';
import { assertUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { findCardPayload } from './card-guard.ts';
import {
  loadEventById,
  basePriceCents,
  tiersForBuyer,
  spotsLeft,
  isFull,
  type PublicEvent,
  type Buyer,
} from './events-public.ts';
import { chicagoToday, schoolLabel } from './event-links.ts';
import { emailSignup, noteSignup, type SignupEmail } from './event-signup-email.ts';
import { finishOrdersFor, rosterPayments, type PaymentBeingChecked, type SignupPayment } from './event-orders.ts';
import { givenUpNote, spotMoney } from './event-checkout.ts';
import { lookAtSpot, movedAway } from './event-cancel.ts';
import { closeStillOnRoster, REFUND_OWED_TITLE, refundOwedText, spotNoteOpen } from './event-money-notes.ts';
import { lockPayment } from './money-back.ts';
import type { Queryable } from './payment-link.ts';
import type { RefundEnv } from './refund-access.ts';
import { lockEventForStaff, seatsTaken } from './event-seats.ts';
import { canSeeStatements } from './family-scope.ts';
import type { FollowUpDeps } from './payment-followup.ts';
import { addPaymentTask } from './payment-tasks.ts';
import { dayLabel } from './dates.ts';
import { deliverOutbound, outboundIdempotencyKey, recipientKey, type OutboundEnv } from './outbound.ts';
import { dbOutboundLog } from './outbound-log.ts';
import { featureOn } from './feature-flags.ts';
import { stopsOwnMessage } from './message-suppressions.ts';
import { resendSender } from './email-resend.ts';
import { schoolSender } from './school-senders.ts';
import { entriesDue, pickEventsFirst } from './tournament-entries.ts';
import { tellPackageHalf, tournamentSpotGone, type SpotGone } from './tournament-money.ts';

export type EventRegistrationEnv = OutboundEnv & RegistrationBillingEnv & RefundEnv & {
  /** Gates the register / cancel / move WRITES. Default off. While off the writes draft only. */
  EVENT_REGISTRATION_ENABLED?: string;
  RESEND_API_KEY?: string;
};

export function eventRegistrationEnabled(env: EventRegistrationEnv | undefined): boolean {
  return env?.EVENT_REGISTRATION_ENABLED === '1';
}

/**
 * The canonical revenue category a paid event spot books to, per brand. These ids
 * match pos-charge.ts POS_REVENUE_CATEGORIES (and qbo-export's income accounts) — a
 * paid LVLUP spot books to `events`, a Go Ninja spot to `gn_events`.
 */
const EVENT_CATEGORY: Record<'lvlup' | 'goninja', 'events' | 'gn_events'> = {
  lvlup: 'events',
  goninja: 'gn_events',
};

// ---------------------------------------------------------------------------
// Input validation.
// ---------------------------------------------------------------------------

export type GuestInput = { name?: unknown; email?: unknown; age?: unknown };

export type RegisterInput = {
  memberId?: unknown;
  guest?: GuestInput;
  tierId?: unknown;
  /** Force a waitlist spot even when seats remain (staff override). */
  waitlist?: unknown;
  /** Required when the event is company-wide (no location of its own). */
  locationId?: unknown;
  /** Required when a school lead books a member the payment gate blocked. */
  overrideReason?: unknown;
};

export type CleanGuest = { name: string; email: string | null; age: number | null };

function cleanGuestName(value: unknown): string {
  const text = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (text.length < 2 || text.length > 60) throw new CrmError(400, 'bad_name', 'Add the guest name.');
  // Keep contact details out of the name field (same guard the other flows use).
  if (/@/.test(text) || /\d{3}[-.\s]?\d{3}[-.\s]?\d{4}/.test(text)) {
    throw new CrmError(400, 'bad_name', 'Leave phone numbers and email addresses out of the name.');
  }
  return text;
}

function cleanGuestEmail(value: unknown): string | null {
  const email = String(value ?? '').trim().toLowerCase();
  if (!email) return null;
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) {
    throw new CrmError(400, 'bad_email', 'That email address is not valid.');
  }
  return email;
}

function cleanGuestAge(value: unknown): number | null {
  if (value == null || value === '') return null;
  const age = Number(value);
  if (!Number.isInteger(age) || age < 2 || age > 99) {
    throw new CrmError(400, 'bad_age', 'An age must be a whole number between 2 and 99.');
  }
  return age;
}

export function cleanGuest(input: GuestInput | undefined): CleanGuest {
  const guest = input && typeof input === 'object' ? input : {};
  return {
    name: cleanGuestName(guest.name),
    email: cleanGuestEmail(guest.email),
    age: cleanGuestAge(guest.age),
  };
}

// ---------------------------------------------------------------------------
// The priced draft (pure). Used by both the preview (flag off) and the write path.
// ---------------------------------------------------------------------------

export type Attendee =
  | { kind: 'member'; memberId: string }
  | { kind: 'guest'; guest: CleanGuest };

/** One POS charge line for a paid spot, shaped for pos-charge.ts. Null when free. */
export type EventPosLine = {
  kind: 'event';
  category: 'events' | 'gn_events';
  description: string;
  amountCents: number;
  qty: 1;
  refId: string;
} | null;

export type RegistrationDraft = {
  eventId: string;
  eventName: string;
  attendee: Attendee;
  attendeeName: string;
  buyer: Buyer;
  tierId: string | null;
  priceCents: number;
  /** False when nobody set a price. The desk can still add them, and nothing is asked for. */
  priceSet: boolean;
  /** 'registered' when a seat is taken now; 'waitlisted' when full or forced. */
  status: 'registered' | 'waitlisted';
  /** A paid spot's POS charge line, or null for a free spot. */
  posLine: EventPosLine;
  charged: false;
};

function wantsWaitlist(input: RegisterInput): boolean {
  return input.waitlist === true || input.waitlist === 'true' || input.waitlist === 1;
}

/**
 * Validate + price one registration against a loaded event. Pure — no DB, no side
 * effects. Exactly one of `memberId` / `guest` must be given.
 */
export function buildRegistrationDraft(event: PublicEvent, input: RegisterInput): RegistrationDraft {
  if (findCardPayload(input as Record<string, unknown>)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted here. A paid spot is charged through a saved payment method.');
  }
  const memberIdRaw = String(input.memberId ?? '').trim();
  const hasGuest = !!(input.guest && typeof input.guest === 'object' && String(input.guest.name ?? '').trim());
  if (memberIdRaw && hasGuest) {
    throw new CrmError(400, 'ambiguous_attendee', 'Register either a member or a guest, not both.');
  }
  if (!memberIdRaw && !hasGuest) {
    throw new CrmError(400, 'attendee_required', 'Pick a member or add a guest name.');
  }

  const buyer: Buyer = memberIdRaw ? 'member' : 'guest';
  const attendee: Attendee = memberIdRaw
    ? { kind: 'member', memberId: assertUuid(memberIdRaw) }
    : { kind: 'guest', guest: cleanGuest(input.guest) };
  const attendeeName = attendee.kind === 'member' ? 'Member' : attendee.guest.name;

  const tierId = input.tierId == null || input.tierId === '' ? null : String(input.tierId).trim();
  const price = basePriceCents(event, buyer, tierId);
  const priceCents = price ?? 0;

  const status: 'registered' | 'waitlisted' = wantsWaitlist(input) || isFull(event) ? 'waitlisted' : 'registered';

  const brand = event.brand === 'goninja' ? 'goninja' : 'lvlup';
  const posLine: EventPosLine = priceCents > 0
    ? {
        kind: 'event',
        category: EVENT_CATEGORY[brand],
        description: (event.name + (attendee.kind === 'guest' ? ' — ' + attendee.guest.name : '')).slice(0, 200),
        amountCents: priceCents,
        qty: 1,
        refId: event.id,
      }
    : null;

  return {
    eventId: event.id,
    eventName: event.name,
    attendee,
    attendeeName,
    buyer,
    tierId,
    priceCents,
    priceSet: price != null || tiersForBuyer(event, buyer).length > 0,
    status,
    posLine,
    charged: false,
  };
}

// ---------------------------------------------------------------------------
// Roster read (always available — read-only).
// ---------------------------------------------------------------------------

export type RosterAttendeeKind = 'member' | 'lead';

export type RosterAttendee = {
  id: string;
  kind: RosterAttendeeKind;
  name: string;
  status: 'registered' | 'waitlisted' | 'cancelled';
  memberId: string | null;
  rank_label: string | null;
  home_location_id: string | null;
  registered_at: string | null;
  /** Paid online, or at the register from this roster. Null when nothing was, and for a login that cannot see money. */
  payment?: SignupPayment | null;
  /** On the roster of a paid event with no payment here. The price is null when there is more than one to pick from. */
  unpaid?: { amountCents: number | null } | null;
};

export type RosterView = {
  eventId: string;
  eventName: string;
  brand: 'lvlup' | 'goninja';
  locationId: string | null;
  capacity: number | null;
  registered: number;
  spotsLeft: number | null;
  full: boolean;
  /** Null when no price is set. */
  memberPriceCents: number | null;
  nonMemberPriceCents: number | null;
  attendees: RosterAttendee[];
  /** Registered and waitlisted rows. Cancelled spots live on `cancelled`. */
  active: RosterAttendee[];
  cancelled: RosterAttendee[];
  /** Spots held while staff find out if a payment went through. */
  checking: PaymentBeingChecked[];
  enabled: boolean;
  charged: false;
};

export type EventRosterRecord = RosterAttendee & {
  firstName: string;
  lastName: string;
  familyId: string | null;
  leadName: string;
};

type RosterRow = {
  id: string;
  status: string;
  member_id: string | null;
  lead_id: string | null;
  family_id: string | null;
  registered_at: unknown;
  m_first: string | null;
  m_last: string | null;
  m_rank: string | null;
  m_location: string | null;
  l_name: string | null;
};

const WEBSITE_SIGNUP_PLACEHOLDER = 'website signup';
export const STAFF_UNNAMED_GUEST = 'Guest (name not imported)';
export const FAMILY_UNNAMED_GUEST = 'Guest';

export function isWebsiteSignupPlaceholder(name: unknown): boolean {
  return String(name ?? '').trim().toLowerCase() === WEBSITE_SIGNUP_PLACEHOLDER;
}

export function staffLeadDisplayName(name: unknown): string {
  const text = String(name ?? '').trim();
  if (!text) return 'Guest';
  if (isWebsiteSignupPlaceholder(text)) return STAFF_UNNAMED_GUEST;
  return text;
}

function rosterStatus(raw: unknown): RosterAttendee['status'] {
  const status = String(raw || '');
  if (status === 'waitlisted' || status === 'cancelled' || status === 'registered') return status;
  return 'registered';
}

function rosterStamp(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  const text = String(value).trim();
  return text || null;
}

function attendeeName(row: RosterRow): string {
  if (row.member_id) {
    const name = `${row.m_first || ''} ${row.m_last || ''}`.trim();
    return name || 'Member';
  }
  return staffLeadDisplayName(row.l_name);
}

function toRosterAttendee(row: EventRosterRecord): RosterAttendee {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    status: row.status,
    memberId: row.memberId,
    rank_label: row.rank_label,
    home_location_id: row.home_location_id,
    registered_at: row.registered_at,
  };
}

/** Shared event registration rows for staff and family roster reads. */
export async function loadEventRosterRecords(pool: SqlPool, eventId: string): Promise<EventRosterRecord[]> {
  const found = await pool.query(
    `select er.id, er.status, er.member_id, er.lead_id, er.family_id, er.registered_at,
            m.first_name as m_first, m.last_name as m_last,
            m.rank_label as m_rank, m.location_id as m_location,
            -- In a tournament the person who competes is on the list, not the parent who signed them up.
            coalesce((select nullif(btrim(l.child_name), '') from tournament_entries t where t.registration_id = er.id), l.guardian_name) as l_name
     from event_registrations er
     left join members m on m.id = er.member_id
     left join leads l on l.id = er.lead_id
     where er.event_id = $1
     order by (er.status = 'cancelled'), er.status desc, m.last_name nulls last, m.first_name nulls last, l.guardian_name nulls last, er.id`,
    [eventId],
  );
  const attendees: EventRosterRecord[] = (found.rows as RosterRow[]).map(row => {
    const member = Boolean(row.member_id);
    const firstName = member ? String(row.m_first || '').trim() : '';
    const lastName = member ? String(row.m_last || '').trim() : '';
    const leadName = member ? '' : String(row.l_name || '').trim();
    return {
      id: String(row.id),
      kind: member ? 'member' : 'lead',
      name: attendeeName(row),
      status: rosterStatus(row.status),
      memberId: member ? String(row.member_id) : null,
      rank_label: member && row.m_rank != null && String(row.m_rank).trim() ? String(row.m_rank).trim() : null,
      home_location_id: member && row.m_location != null && String(row.m_location).trim() ? String(row.m_location).trim() : null,
      registered_at: rosterStamp(row.registered_at),
      firstName,
      lastName,
      familyId: row.family_id == null || String(row.family_id) === '' ? null : String(row.family_id),
      leadName,
    };
  });
  const camp = await pool.query(
    `select i.id::text as id, i.child_name
       from camp_registration_items i
       join camp_registrations r on r.id = i.registration_id
      where i.event_id = $1 and r.status = 'confirmed'`,
    [eventId],
  );
  const seen = new Set(attendees.map(row => row.name.trim().toLowerCase()));
  for (const row of camp.rows as { id: string; child_name: string }[]) {
    const name = String(row.child_name || '').trim();
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    const parts = name.split(/\s+/).filter(Boolean);
    attendees.push({
      id: String(row.id),
      kind: 'lead',
      name,
      status: 'registered',
      memberId: null,
      rank_label: null,
      home_location_id: null,
      registered_at: null,
      firstName: parts[0] || '',
      lastName: parts.slice(1).join(' '),
      familyId: null,
      leadName: name,
    });
  }
  return attendees;
}

/** What was paid, and who paid, is for the logins that can open billing at the school that was paid. */
function seesPayment(actor: Actor, payment: { locationId: string }): boolean {
  return canSeeStatements(actor, payment.locationId) && canSeeLocation(actor, payment.locationId);
}

const keptOf = (payment: SignupPayment) => payment.paymentCents - payment.refundedCents - payment.returnedCents - payment.disputedCents;

/** What the desk takes for one spot. Null when it is free, or when no price is set. */
function spotPrice(event: PublicEvent, buyer: Buyer): { amountCents: number | null } | null {
  const options = tiersForBuyer(event, buyer);
  const prices = [...new Set(options.length ? options.map(tier => tier.amountCents) : [basePriceCents(event, buyer) ?? 0])];
  if (prices.every(cents => cents <= 0)) return null;
  return { amountCents: prices.length === 1 ? prices[0] : null };
}

/** The desk still has to take money for this spot, so the email about it waits for the receipt. The price they picked, or what the roster asks for. */
const costsMoney = (event: PublicEvent, buyer: Buyer, tierId: string | null = null): boolean =>
  (basePriceCents(event, buyer, tierId) ?? 0) > 0 || (!tierId && spotPrice(event, buyer) !== null);

export async function loadRoster(pool: SqlPool, actor: Actor, found: PublicEvent, enabled: boolean): Promise<RosterView> {
  await finishOrdersFor(pool, found.id);
  const event = await loadEventById(pool, found.id) ?? found;
  const records = await loadEventRosterRecords(pool, event.id);
  const { paid, checking } = await rosterPayments(pool, event.id);
  // Not a sign-up from GymDesk: its payment may be there and not here.
  const noPayment = new Set((await pool.query(
    `select id::text as id from event_registrations where event_id = $1 and order_id is null and source is null
        and coalesce(amount_paid_cents, 0) = 0 and coalesce(payment_status, '') not in ('paid', 'free')`, [event.id],
  )).rows.map(row => String(row.id)));
  // Somebody who signed up for a tournament owes the price they agreed to, also after it was turned back into an ordinary event.
  const due = await entriesDue(pool, event.id);
  // Null cents: this tournament has a price for each person, and they have not picked events yet.
  const spotDue = (row: { id: string; kind: string }) => (due.has(row.id) ? due.get(row.id)! : event.tournament ? { amountCents: null } : spotPrice(event, row.kind === 'member' ? 'member' : 'guest'));
  const attendees = records.map(row => {
    const payment = paid.get(row.id) ?? null;
    return {
      ...toRosterAttendee(row), name: payment?.guestName || row.name, payment: payment && seesPayment(actor, payment) ? payment : null,
      unpaid: row.status === 'registered' && noPayment.has(row.id) && !(payment && keptOf(payment) > 0) && (!event.locationId || moneyReaches(actor, event.locationId)) ? spotDue(row) : null,
    };
  });
  return {
    eventId: event.id,
    eventName: event.name,
    brand: event.brand,
    locationId: event.locationId,
    capacity: event.capacity,
    registered: event.registered,
    spotsLeft: spotsLeft(event),
    full: isFull(event),
    memberPriceCents: event.memberPriceCents,
    nonMemberPriceCents: event.nonMemberPriceCents,
    attendees,
    active: attendees.filter(row => row.status === 'registered' || row.status === 'waitlisted'),
    cancelled: attendees.filter(row => row.status === 'cancelled'),
    checking: checking.map(order => (seesPayment(actor, order) ? order : { ...order, totalCents: null, invoiceNumber: null })),
    enabled,
    charged: false,
  };
}

// ---------------------------------------------------------------------------
// Writes (gated).
// ---------------------------------------------------------------------------

/** A member's family_id, to satisfy the event_registrations attribution CHECK. */
async function memberFamilyId(pool: SqlPool, memberId: string): Promise<{ familyId: string; locationId: string }> {
  const found = await pool.query('select family_id, location_id from members where id = $1 limit 1', [memberId]);
  const row = found.rows[0];
  if (!row) throw new CrmError(404, 'member_not_found', 'That member was not found.');
  return { familyId: String(row.family_id), locationId: String(row.location_id || '') };
}

/** Reject a second active (non-cancelled) registration for the same member on an event. */
async function assertNotAlreadyRegistered(pool: Sql, eventId: string, memberId: string): Promise<void> {
  const found = await pool.query(
    `select 1 from event_registrations where event_id = $1 and member_id = $2 and status <> 'cancelled' limit 1`,
    [eventId, memberId],
  );
  if (found.rows.length) throw new CrmError(409, 'already_registered', 'That member is already on this roster.');
}

/** The same guest again, after a lost answer or from a second device. With no email nobody can tell, so that one is added. */
async function assertGuestNotAdded(client: Sql, eventId: string, guest: CleanGuest): Promise<void> {
  if (!guest.email) return;
  const found = await client.query(
    `select 1 from event_registrations r join leads l on l.id = r.lead_id
      where r.event_id = $1 and r.status <> 'cancelled' and lower(btrim(l.email)) = $2
        and lower(btrim(coalesce(nullif(btrim(l.child_name), ''), l.guardian_name))) = lower($3) limit 1`,
    [eventId, guest.email, guest.name]);
  if (found.rows.length) throw new CrmError(409, 'already_registered', 'That guest is already on this roster.');
}

/** Record a walk-in guest as a lightweight lead; returns its id. */
async function createGuestLead(pool: Sql, guest: CleanGuest, locationId: string): Promise<string> {
  const inserted = await pool.query(
    `insert into leads (location_id, guardian_name, email, child_age, source, status)
     values ($1, $2, $3, $4, 'event_registration', 'new')
     returning id`,
    [locationId, guest.name, guest.email, guest.age == null ? null : String(guest.age)],
  );
  return String(inserted.rows[0].id);
}

/** What a tournament sign-up adds: its price, and more to lock and to save in the same transaction. All or nothing. */
export type AlsoSave = {
  priceCents: number;
  lock: (client: Sql) => Promise<void>;
  save: (client: Sql, registrationId: string, status: RegistrationDraft['status']) => Promise<void>;
};

/**
 * Persist a registration. The event is locked and counted first, so a spot held for a family
 * who is paying right now is not given away. Answers the status it was really saved with.
 */
async function persistRegistration(
  pool: SqlPool,
  env: EventRegistrationEnv | undefined,
  event: PublicEvent,
  draft: RegistrationDraft,
  resolvedLocationId: string,
  actor: Actor,
  overrideReason: unknown,
  forceWaitlist: boolean,
  followUp: FollowUpDeps | undefined,
  also?: AlsoSave,
): Promise<{ id: string; status: RegistrationDraft['status']; note: string | null }> {
  let familyId: string | null = null;
  if (draft.attendee.kind === 'member') {
    const home = await memberFamilyId(pool, draft.attendee.memberId);
    const { locationId } = home;
    familyId = home.familyId;
    const school = event.locationId || resolvedLocationId || locationId;
    await enforceRegistration(pool, {
      actor,
      memberId: draft.attendee.memberId,
      locationId: school,
      targetKind: 'event',
      targetId: event.id,
      overrideReason,
      requirePaymentMethod: draft.priceCents > 0 && await cardRequiredToBook(pool, env, school),
    });
  }
  return withTx(pool, async client => {
    await also?.lock(client);
    const left = await lockEventForStaff(client, event.id);
    const status = forceWaitlist || left < 1 ? 'waitlisted' : 'registered';
    let registrationId: string;
    if (draft.attendee.kind === 'member') {
      await assertNotAlreadyRegistered(client, event.id, draft.attendee.memberId);
      const inserted = await client.query(
        `insert into event_registrations (event_id, member_id, family_id, status)
         values ($1, $2, $3, $4) returning id`,
        [event.id, draft.attendee.memberId, familyId, status],
      );
      registrationId = String(inserted.rows[0].id);
    } else {
      await assertGuestNotAdded(client, event.id, draft.attendee.guest);
      const leadId = await createGuestLead(client, draft.attendee.guest, resolvedLocationId);
      const inserted = await client.query(
        `insert into event_registrations (event_id, lead_id, status)
         values ($1, $2, $3) returning id`,
        [event.id, leadId, status],
      );
      registrationId = String(inserted.rows[0].id);
    }
    if (status === 'registered') {
      await client.query('update events set registered = coalesce(registered, 0) + 1 where id = $1', [event.id]);
    }
    await also?.save(client, registrationId, status);
    const note = await noteSignup(client, followUp, {
      eventId: event.id, saved: [{ id: registrationId, status }], email: null,
      unpaid: status === 'registered' && (also ? also.priceCents > 0 : costsMoney(event, draft.buyer, draft.tierId)),
    });
    return { id: registrationId, status, note };
  });
}

// ---------------------------------------------------------------------------
// Move a registration to another event. Same row, same payment, no charge.
// ---------------------------------------------------------------------------

export type MoveNotice = {
  sent: boolean;
  status: 'sent' | 'dropped' | 'deferred' | 'suppressed' | 'disabled' | 'failed' | 'duplicate' | 'skipped';
  reason: string | null;
};

type MoveEventRow = {
  id: string;
  name: string;
  location_id: string | null;
  starts_on: unknown;
  ends_on: unknown;
  capacity: unknown;
  registered: unknown;
  price_cents: unknown;
  member_price_cents: unknown;
  non_member_price_cents: unknown;
  cancelled_at: unknown;
};

type MoveRegRow = {
  id: string;
  event_id: string;
  member_id: string | null;
  lead_id: string | null;
  family_id: string | null;
  status: string;
  invoice_id: string | null;
  checkout_id: string | null;
};

export type MovePlan = {
  registrationId: string;
  fromEventId: string;
  toEventId: string;
  fromEventName: string;
  toEventName: string;
  status: 'registered' | 'waitlisted';
  priceDeltaCents: number;
  priceNote: string | null;
  capacityOverride: boolean;
  memberId: string | null;
  leadId: string | null;
  familyId: string | null;
  invoiceId: string | null;
  checkoutId: string | null;
  toLocationId: string | null;
  fromLocationId: string | null;
  startsOn: string | null;
  charged: false;
};

function whole(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

function wholeOrNull(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function dayText(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  const text = String(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

function moneyLabel(cents: number): string {
  const n = Math.round(cents);
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  const dollars = Math.floor(abs / 100).toLocaleString('en-US');
  const coins = String(abs % 100).padStart(2, '0');
  return `${sign}$${dollars}.${coins}`;
}

function flagOn(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function mapMoveEvent(row: Record<string, unknown>): MoveEventRow {
  return {
    id: String(row.id),
    name: String(row.name || 'Event'),
    location_id: row.location_id == null ? null : String(row.location_id),
    starts_on: row.starts_on,
    ends_on: row.ends_on,
    capacity: row.capacity,
    registered: row.registered,
    price_cents: row.price_cents,
    member_price_cents: row.member_price_cents,
    non_member_price_cents: row.non_member_price_cents,
    cancelled_at: row.cancelled_at,
  };
}

function eventIsFull(row: MoveEventRow): boolean {
  const cap = wholeOrNull(row.capacity);
  if (cap == null) return false;
  return whole(row.registered) >= cap;
}

/** Null when no price is set. That is not $0, so no difference is worked out from it. */
function listPrice(row: MoveEventRow, buyer: 'member' | 'guest'): number | null {
  return eventPrices(row)[buyer];
}

function upcoming(row: MoveEventRow, today: string): boolean {
  const end = dayText(row.ends_on) || dayText(row.starts_on);
  return !!end && end >= today;
}

function moveNote(fromName: string, toName: string, delta: number, capacityOverride: boolean, noPrice: string[]): string | null {
  const parts: string[] = [];
  if (noPrice.length) parts.push(`No price is set for ${noPrice.join(' or ')}. Nothing was charged or refunded. Staff check what is owed.`);
  if (delta !== 0) {
    const abs = moneyLabel(Math.abs(delta));
    const direction = delta > 0 ? `${abs} higher` : `${abs} lower`;
    parts.push(`List price is ${direction} on ${toName} than on ${fromName}. Nothing was charged or refunded. Staff handle the difference.`);
  }
  if (capacityOverride) parts.push('Staff confirmed this move onto a full event.');
  if (!parts.length) return null;
  return parts.join(' ').slice(0, 500);
}

const MOVE_EVENT_SQL =
  `select id, name, location_id, starts_on, ends_on, capacity, registered,
          price_cents, member_price_cents, non_member_price_cents, cancelled_at
     from events
    where id = $1`;

async function loadMovePair(
  db: Sql,
  regId: string,
  targetEventId: string,
  lock: boolean,
  today: string,
): Promise<{ reg: MoveRegRow; source: MoveEventRow; target: MoveEventRow }> {
  const lockSql = lock ? ' for update' : '';
  const byId = new Map<string, MoveEventRow>();
  const readReg = async (sql: string) => (await db.query(
    `select id, event_id, member_id, lead_id, family_id, status, invoice_id, checkout_id
       from event_registrations
      where id = $1
      limit 1${sql}`,
    [regId],
  )).rows[0] as Record<string, unknown> | undefined;
  let raw = await readReg('');
  if (!raw) throw new CrmError(404, 'not_found', 'That registration was not found.');
  // The events first, then the sign-up: the same order every other writer takes.
  for (const id of [String(raw.event_id), targetEventId].sort()) {
    const row = (await db.query(MOVE_EVENT_SQL + lockSql, [id])).rows[0];
    if (row) byId.set(String(row.id), { ...mapMoveEvent(row), registered: await seatsTaken(db, id, row.registered) });
  }
  if (lock) {
    const from = String(raw.event_id);
    raw = await readReg(lockSql);
    if (!raw || String(raw.event_id) !== from) throw new CrmError(409, 'conflict', 'That registration changed before the move was saved.');
  }
  const reg: MoveRegRow = {
    id: String(raw.id),
    event_id: String(raw.event_id),
    member_id: raw.member_id == null ? null : String(raw.member_id),
    lead_id: raw.lead_id == null ? null : String(raw.lead_id),
    family_id: raw.family_id == null ? null : String(raw.family_id),
    status: String(raw.status || 'registered'),
    invoice_id: raw.invoice_id == null ? null : String(raw.invoice_id),
    checkout_id: raw.checkout_id == null ? null : String(raw.checkout_id),
  };
  if (reg.status === 'cancelled') throw new CrmError(409, 'cancelled', 'That registration is already cancelled.');
  if (reg.status !== 'registered' && reg.status !== 'waitlisted') {
    throw new CrmError(409, 'bad_status', 'That registration cannot be moved.');
  }
  if (reg.event_id === targetEventId) {
    throw new CrmError(400, 'same_event', 'Pick a different event. This registration is already on that one.');
  }

  const source = byId.get(reg.event_id);
  const target = byId.get(targetEventId);
  if (!source) throw new CrmError(404, 'event_not_found', 'The current event was not found.');
  if (!target) throw new CrmError(404, 'event_not_found', 'That event was not found.');
  if (target.cancelled_at != null && String(target.cancelled_at) !== '') {
    throw new CrmError(409, 'event_cancelled', 'That event is canceled.');
  }
  if (!upcoming(target, today)) {
    throw new CrmError(409, 'event_not_upcoming', 'Pick an upcoming event.');
  }
  if (reg.member_id || reg.lead_id) {
    const dup = await db.query(
      `select 1 from event_registrations
        where event_id = $1
          and id <> $2
          and status <> 'cancelled'
          and (
            ($3::uuid is not null and member_id = $3)
            or ($4::uuid is not null and lead_id = $4)
          )
        limit 1`,
      [targetEventId, reg.id, reg.member_id, reg.lead_id],
    );
    if (dup.rows.length) {
      throw new CrmError(409, 'already_registered', 'That student is already registered for the other event.');
    }
  }
  return { reg, source, target };
}

function decideMove(
  loaded: { reg: MoveRegRow; source: MoveEventRow; target: MoveEventRow },
  override: boolean,
): MovePlan {
  const buyer: 'member' | 'guest' = loaded.reg.member_id ? 'member' : 'guest';
  const [from, to] = [listPrice(loaded.source, buyer), listPrice(loaded.target, buyer)];
  const delta = from == null || to == null ? 0 : to - from;
  const noPrice = [...(from == null ? [loaded.source.name] : []), ...(to == null ? [loaded.target.name] : [])];
  const full = eventIsFull(loaded.target);
  let status: 'registered' | 'waitlisted' = loaded.reg.status === 'waitlisted' ? 'waitlisted' : 'registered';
  let capacityOverride = false;
  if (status === 'registered' && full) {
    if (!override) {
      throw new CrmError(409, 'event_full', 'That event is full. Confirm to move this registration anyway.');
    }
    capacityOverride = true;
  } else if (status === 'waitlisted' && !full) {
    status = 'registered';
  }
  return {
    registrationId: loaded.reg.id,
    fromEventId: loaded.source.id,
    toEventId: loaded.target.id,
    fromEventName: loaded.source.name,
    toEventName: loaded.target.name,
    status,
    priceDeltaCents: delta,
    priceNote: moveNote(loaded.source.name, loaded.target.name, delta, capacityOverride, noPrice),
    capacityOverride,
    memberId: loaded.reg.member_id,
    leadId: loaded.reg.lead_id,
    familyId: loaded.reg.family_id,
    invoiceId: loaded.reg.invoice_id,
    checkoutId: loaded.reg.checkout_id,
    toLocationId: loaded.target.location_id,
    fromLocationId: loaded.source.location_id,
    startsOn: dayText(loaded.target.starts_on),
    charged: false,
  };
}

async function writeMove(db: Sql, loaded: { reg: MoveRegRow; source: MoveEventRow; target: MoveEventRow }, plan: MovePlan, actor: Actor): Promise<void> {
  const updated = await db.query(
    `update event_registrations
        set event_id = $1,
            status = $2,
            price_delta_cents = $3,
            price_note = $4
      where id = $5
        and status <> 'cancelled'`,
    [plan.toEventId, plan.status, plan.priceDeltaCents === 0 ? null : plan.priceDeltaCents, plan.priceNote, plan.registrationId],
  );
  if ((updated.rowCount ?? 0) === 0) throw new CrmError(409, 'conflict', 'That registration changed before the move was saved.');
  if (loaded.reg.status === 'registered') {
    await db.query(
      'update events set registered = greatest(coalesce(registered, 0) - 1, 0) where id = $1',
      [plan.fromEventId],
    );
  }
  if (plan.status === 'registered') {
    await db.query(
      'update events set registered = coalesce(registered, 0) + 1 where id = $1',
      [plan.toEventId],
    );
  }
  const locationId = plan.toLocationId || plan.fromLocationId;
  await db.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
     values ($1, 'registration_moved', 'event_registration', $2, $3, $4::jsonb)`,
    [
      actor.email || null,
      plan.registrationId,
      locationId,
      JSON.stringify({
        fromEventId: plan.fromEventId,
        toEventId: plan.toEventId,
        fromEventName: plan.fromEventName,
        toEventName: plan.toEventName,
        priceDeltaCents: plan.priceDeltaCents,
        capacityOverride: plan.capacityOverride,
      }),
    ],
  );
}

const NOTICE_OFF: MoveNotice = { sent: false, status: 'disabled', reason: 'automation_off' };

async function recipientEmails(db: Sql, plan: MovePlan): Promise<string[]> {
  if (plan.familyId) {
    const found = await db.query(
      `select g.email
         from guardians g
         join guardian_families gf on gf.guardian_id = g.id
        where gf.family_id = $1
          and g.email is not null
          and g.email <> ''
        order by case gf.role when 'payer' then 0 else 1 end
        limit 1`,
      [plan.familyId],
    );
    const others = (await db.query(
      `select distinct true as other_payer, g.email from payment_splits s join payment_split_payers p on p.split_id = s.id
         join guardian_families gf on gf.family_id = s.family_id and gf.guardian_id = p.guardian_id join guardians g on g.id = p.guardian_id
        where s.family_id = $1 and (s.ends_on is null or s.after_end is null)`, [plan.familyId])).rows.filter(row => row.other_payer === true);
    return [...new Set([found.rows[0], ...others].map(row => String(row?.email || '').trim()).filter(Boolean))];
  }
  if (plan.leadId) {
    const found = await db.query(
      `select email from leads where id = $1 and email is not null and email <> '' limit 1`,
      [plan.leadId],
    );
    const email = found.rows[0]?.email;
    return email ? [String(email).trim()] : [];
  }
  return [];
}

async function queueMoveNotice(pool: SqlPool, env: EventRegistrationEnv | undefined, plan: MovePlan): Promise<MoveNotice> {
  if (env?.AUTOMATION_DELIVERY_ENABLED !== '1') return NOTICE_OFF;
  try {
    const [to, ...others] = await recipientEmails(pool, plan);
    if (!to) return { sent: false, status: 'skipped', reason: 'no_recipient' };
    const locationId = [plan.toLocationId, plan.fromLocationId].find(id => id && schoolSender(id)) || '';
    if (!locationId) return { sent: false, status: 'skipped', reason: 'bad_location' };
    const key = String(env.RESEND_API_KEY || '').trim();
    const send = (address: string, suffix = '') => deliverOutbound(env, {
      kind: 'registration_moved',
      channel: 'email',
      locationId,
      to: address,
      idempotencyKey: outboundIdempotencyKey('registration_moved', plan.registrationId, `${plan.fromEventId}-${plan.toEventId}${suffix}`),
      memberId: plan.memberId,
      fields: {
        schoolName: schoolLabel(locationId),
        className: plan.toEventName,
        whenLabel: dayLabel(plan.startsOn),
      },
    }, {
      ...(key ? { emailSender: resendSender({ apiKey: key }) } : {}),
      log: dbOutboundLog(pool),
      checkSuppressed: (channel, address) => stopsOwnMessage(pool, channel, address),
    });
    const delivered = await send(to);
    // The other payer, where two payers share the family.
    for (const other of others) await send(other, `-${recipientKey(other)}`);
    return { sent: delivered.sent, status: delivered.status, reason: delivered.reason };
  } catch {
    return { sent: false, status: 'failed', reason: 'notice_failed' };
  }
}

function moveBody(plan: MovePlan, persisted: boolean, notice: MoveNotice, confirmation: SignupEmail | null = null) {
  return {
    // Only when they got a spot from the waitlist.
    ...(confirmation ? { confirmation } : {}),
    enabled: persisted,
    disabled: !persisted,
    persisted,
    charged: false as const,
    registrationId: plan.registrationId,
    fromEventId: plan.fromEventId,
    toEventId: plan.toEventId,
    fromEventName: plan.fromEventName,
    toEventName: plan.toEventName,
    status: plan.status,
    priceDeltaCents: plan.priceDeltaCents,
    priceNote: plan.priceNote,
    capacityOverride: plan.capacityOverride,
    invoiceId: plan.invoiceId,
    checkoutId: plan.checkoutId,
    notice,
  };
}

/** Events, the price, and the other date of a package belong to one tournament, so a move would lose them. */
async function refuseTournamentMove(db: Sql, regId: string, targetEventId: string): Promise<void> {
  const found = await db.query(
    `select 1 from tournament_entries where registration_id = $1
     union all select 1 from tournament_rules where active and (event_id = $2 or event_id = (select event_id from event_registrations where id = $1)) limit 1`, [regId, targetEventId]);
  if (found.rowCount) throw new CrmError(409, 'tournament_move', 'A tournament sign-up cannot be moved, because the events and the price are different. Cancel this one and sign them up for the other date.');
}

async function transferRegistration(
  pool: SqlPool,
  env: EventRegistrationEnv | undefined,
  actor: Actor,
  regId: string,
  targetEventId: string,
  override: boolean,
  followUp: FollowUpDeps | undefined,
): Promise<{ status: number; body: unknown }> {
  const today = chicagoToday();
  const enabled = eventRegistrationEnabled(env);
  if (!enabled) {
    const loaded = await loadMovePair(pool, regId, targetEventId, false, today);
    for (const row of [loaded.source, loaded.target]) assertEventSchool(actor, row.location_id);
    await refuseTournamentMove(pool, regId, targetEventId);
    const plan = decideMove(loaded, override);
    return { status: 200, body: moveBody(plan, false, NOTICE_OFF) };
  }
  const { plan, note } = await withTx(pool, async client => {
    const loaded = await loadMovePair(client, regId, targetEventId, true, today);
    for (const row of [loaded.source, loaded.target]) assertEventSchool(actor, row.location_id);
    await refuseTournamentMove(client, regId, targetEventId);
    const decided = decideMove(loaded, override);
    await writeMove(client, loaded, decided, actor);
    const spot = loaded.reg.status === 'waitlisted' && decided.status === 'registered' ? await loadEventById(client, decided.toEventId) : null;
    return { plan: decided, note: spot ? await noteSignup(client, followUp, {
      eventId: decided.toEventId, saved: [{ id: decided.registrationId, status: 'registered' }], email: null, waitedFor: decided.fromEventName,
      unpaid: costsMoney(spot, loaded.reg.member_id ? 'member' : 'guest'),
    }) : null };
  });
  // Off the waitlist: that email says it all, so the notice about a move is not sent as well.
  const confirmation = note ? await emailSignup(pool, followUp, note, true) : null;
  const notice = note ? NOTICE_OFF : await queueMoveNotice(pool, env, plan);
  return { status: 200, body: moveBody(plan, true, notice, confirmation) };
}

/** An event every school shares has no school of its own. Any other belongs to the schools on the login. */
export function assertEventSchool(actor: Actor, locationId: string | null | undefined): void {
  if (locationId && !canSeeLocation(actor, locationId)) throw new CrmError(404, 'event_not_found', 'Event not found.');
}

async function listTransferTargets(pool: SqlPool, actor: Actor, regId: string): Promise<{ status: number; body: unknown }> {
  const today = chicagoToday();
  const found = await pool.query(
    `select er.event_id, e.location_id
       from event_registrations er
       join events e on e.id = er.event_id
      where er.id = $1
      limit 1`,
    [regId],
  );
  const current = found.rows[0] as { event_id?: string; location_id?: string | null } | undefined;
  if (!current?.event_id) throw new CrmError(404, 'not_found', 'That registration was not found.');
  const school = current.location_id == null ? null : String(current.location_id);
  assertEventSchool(actor, school);
  const listed = await pool.query(
    `select id, name, location_id, starts_on, ends_on, capacity, registered,
            price_cents, member_price_cents, non_member_price_cents
       from events
      where id <> $1
        and cancelled_at is null
        and coalesce(ends_on, starts_on) >= $2::date
        and not exists (select 1 from tournament_rules t where t.active and t.event_id in (events.id, $1))
        and not exists (select 1 from tournament_entries t where t.registration_id = $4)
      order by (location_id is not distinct from $3) desc, starts_on nulls last, name`,
    [String(current.event_id), today, school, regId],
  );
  const targets = (listed.rows as Record<string, unknown>[]).filter(row => row.location_id == null || canSeeLocation(actor, String(row.location_id))).map(row => {
    const capacity = wholeOrNull(row.capacity);
    const registered = whole(row.registered);
    const spots = capacity == null ? null : Math.max(0, capacity - registered);
    const prices = eventPrices(row);
    const locationId = row.location_id == null ? null : String(row.location_id);
    return {
      id: String(row.id),
      name: String(row.name || 'Event'),
      startsOn: dayText(row.starts_on),
      endsOn: dayText(row.ends_on),
      locationId,
      locationName: locationId ? schoolLabel(locationId) : 'All schools',
      capacity,
      registered,
      spotsLeft: spots,
      full: spots === 0,
      memberPriceCents: prices.member,
      nonMemberPriceCents: prices.guest,
      sameSchool: school != null && locationId === school,
    };
  });
  return {
    status: 200,
    body: { registrationId: regId, eventId: String(current.event_id), targets, charged: false },
  };
}

// ---------------------------------------------------------------------------
// Dispatcher.
// ---------------------------------------------------------------------------

/**
 * GET  /v1/events/:id/roster
 * POST /v1/events/:id/register
 * GET  /v1/events/:id/registrations/:regId/cancel   what was paid, and if it can be refunded here
 * POST /v1/events/:id/registrations/:regId/cancel
 * GET  /v1/events/registrations/:id/targets
 * POST /v1/events/registrations/:id/move
 */
export function isEventRegistrationPath(parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'events') return false;
  if (parts[2] === 'admin') return false; // events-admin owns /v1/events/admin
  if (parts.length === 4 && (parts[3] === 'roster' || parts[3] === 'register')) return true;
  if (parts.length === 6 && parts[3] === 'registrations' && parts[5] === 'cancel') return true;
  if (parts.length === 5 && parts[2] === 'registrations' && (parts[4] === 'move' || parts[4] === 'targets')) return true;
  return false;
}

export type RegistrationHandlerInput = {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: EventRegistrationEnv | undefined;
  followUp?: FollowUpDeps;
  /** Set by tournament-staff.ts. */
  also?: AlsoSave;
};

export async function handleEventRegistration(input: RegistrationHandlerInput): Promise<{ status: number; body: unknown }> {
  const { method, parts, actor, pool, env } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);

  const enabled = eventRegistrationEnabled(env);

  if (parts[2] === 'registrations' && parts.length === 5) {
    const regId = assertUuid(String(parts[3] || ''));
    if (method === 'GET' && parts[4] === 'targets') return await listTransferTargets(pool, actor, regId);
    if (method === 'POST' && parts[4] === 'move') {
      if (findCardPayload(input.body)) {
        throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted here.');
      }
      const targetEventId = assertUuid(String(input.body.targetEventId || ''));
      return await transferRegistration(pool, env, actor, regId, targetEventId, flagOn(input.body.override), input.followUp);
    }
    throw new CrmError(405, 'method_not_allowed', 'Use GET or POST.');
  }

  const eventId = assertUuid(String(parts[2] || ''));

  const event = await loadEventById(pool, eventId);
  if (!event) throw new CrmError(404, 'event_not_found', 'Event not found.');
  assertEventSchool(actor, event.locationId);

  // GET /v1/events/:id/roster — always available (read-only).
  if (method === 'GET' && parts[3] === 'roster') {
    const roster = await loadRoster(pool, actor, event, enabled);
    return { status: 200, body: await featureOn(pool, 'event_roster_messages') ? { ...roster, canMessage: true } : roster };
  }

  // POST /v1/events/:id/register — validate + price; persist only when enabled.
  if (method === 'POST' && parts[3] === 'register') {
    if (event.tournament && !input.also && !wantsWaitlist(input.body as RegisterInput)) throw pickEventsFirst({ ...event.tournament, open: true });
    const draft = buildRegistrationDraft(event, input.body as RegisterInput);
    if (input.also) {
      draft.priceCents = input.also.priceCents;
      draft.posLine = null;
    }
    if (!enabled) {
      return {
        status: 200,
        body: { enabled: false, disabled: true, persisted: false, charged: false, draft },
      };
    }
    // Resolve a location for a guest lead: the event's own, else the body's, else the
    // member's. A company-wide event with no location needs one supplied.
    let resolvedLocationId = event.locationId || String((input.body as RegisterInput).locationId ?? '').trim();
    if (draft.attendee.kind === 'guest' && !resolvedLocationId) {
      throw new CrmError(400, 'location_required', 'Pick a school for this guest — the event has no single location.');
    }
    if (draft.attendee.kind === 'member' && !resolvedLocationId) {
      resolvedLocationId = (await memberFamilyId(pool, draft.attendee.memberId)).locationId;
    }
    const { id, status, note } = await persistRegistration(
      pool,
      env,
      event,
      draft,
      resolvedLocationId,
      actor,
      (input.body as RegisterInput).overrideReason,
      wantsWaitlist(input.body as RegisterInput),
      input.followUp,
      input.also,
    );
    const confirmation = await emailSignup(pool, input.followUp, note, true);
    return {
      status: 201,
      body: {
        enabled: true,
        persisted: true,
        charged: false,
        registrationId: id,
        confirmation,
        draft: { ...draft, status },
        // The POS line a paid spot can be charged with, through the gated POS flow.
        posLine: draft.posLine,
      },
    };
  }

  // GET /v1/events/:id/registrations/:regId/cancel — read-only: what to ask before they come off.
  if (method === 'GET' && parts[3] === 'registrations' && parts[5] === 'cancel') {
    const regId = assertUuid(String(parts[4] || ''));
    const facts = await lookAtSpot(pool, actor, env ?? {}, event, regId);
    if (facts && facts.look.status !== 'cancelled') return { status: 200, body: { ...facts.look, enabled } };
    return (!facts && await movedAnswer(pool, actor, eventId, regId)) || refuseOffRoster();
  }

  // POST /v1/events/:id/registrations/:regId/cancel — gated.
  if (method === 'POST' && parts[3] === 'registrations' && parts[5] === 'cancel') {
    const regId = assertUuid(String(parts[4] || ''));
    if (!enabled) {
      return { status: 200, body: { enabled: false, disabled: true, persisted: false, charged: false, registrationId: regId } };
    }
    const cancelled = await cancelEventSpot(pool, env ?? {}, event, regId, actor, input.body.refundOwed === true);
    if (cancelled) return { status: 200, body: { enabled: true, persisted: true, charged: false, registrationId: regId, cancelled: true, ...cancelled } };
    return await movedAnswer(pool, actor, eventId, regId) || refuseOffRoster();
  }

  throw new CrmError(405, 'method_not_allowed', 'Use GET or POST.');
}

function refuseOffRoster(): never {
  throw new CrmError(404, 'not_on_roster', 'They are not on this roster any more.');
}

/** Somebody moved them to another event while this page was open. The page is told which one, unless this login may not open it. */
async function movedAnswer(pool: SqlPool, actor: Actor, eventId: string, regId: string): Promise<{ status: number; body: unknown } | null> {
  const moved = await movedAway(pool, eventId, regId);
  if (!moved) return null;
  const opens = !moved.locationId || canSeeLocation(actor, moved.locationId);
  return {
    status: 409,
    body: {
      error: { code: 'moved', message: `${moved.name} was moved to ${opens ? moved.eventName : 'an event at another school'} and is signed up there.` },
      movedTo: opens ? { eventId: moved.eventId, eventName: moved.eventName } : null,
    },
  };
}

/**
 * Cancel a spot, give back the seat it held, record who did it, and leave the task about the money:
 * all or nothing. Somebody who is off already gets the same answer again and no second seat, so a page
 * that lost the first answer can ask once more. Null when they are not on this event.
 */
async function cancelEventSpot(pool: SqlPool, env: RefundEnv, event: PublicEvent, regId: string, actor: Actor, refundOwed: boolean) {
  return withTx(pool, async client => {
    await client.query('select id from events where id = $1 for update', [event.id]);
    const row = (await client.query(`select status from event_registrations where id = $1 and event_id = $2 for update`, [regId, event.id])).rows[0];
    if (!row) return null;
    const already = row.status === 'cancelled';
    if (!already) {
      await client.query(`update event_registrations set status = 'cancelled' where id = $1`, [regId]);
      if (row.status === 'registered') {
        await client.query('update events set registered = greatest(coalesce(registered, 0) - 1, 0) where id = $1', [event.id]);
      }
      await client.query(
        `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
         values ($1, 'registration_cancelled', 'event_registration', $2, $3, $4::jsonb)`,
        [actor.email || null, regId, event.locationId || null, JSON.stringify({ eventId: event.id, was: row.status })],
      );
    }
    // One date of a tournament package: the other one, the money, and who has to know.
    const gone = already ? null : await tournamentSpotGone(client, regId, actor.email || null);
    const money = await moneyLeft(client, env, actor, event, regId, refundOwed, gone);
    // One note about one person: the note about the money says it all when there is one.
    if (!money.told) await tellPackageHalf(client, regId, event, gone);
    // After the payment's lock, which moneyLeft waits for: a refund being saved until then may have left this note.
    await closeStillOnRoster(client as unknown as Queryable, regId);
    return { already, ...money, ...(gone ? { tournament: { text: gone.text, told: gone.alone, ...(gone.held ? { held: true } : {}) } } : {}) };
  });
}

/**
 * The money of somebody who was just taken off. Whoever took them off sees it, and when they
 * cannot refund it, or a refund they asked for could not be made, a task tells the people who can.
 */
async function moneyLeft(client: Sql, env: RefundEnv, actor: Actor, event: PublicEvent, regId: string, refundOwed: boolean, tournament: SpotGone | null = null) {
  const db = client as unknown as Queryable;
  // A refund that is being sent is answered before or after this, never in between, so one of the two leaves the note.
  const paymentRef = (await rosterPayments(db, event.id)).paid.get(regId)?.paymentRef;
  if (paymentRef) await lockPayment(client, paymentRef);
  const facts = await lookAtSpot(db, actor, env, event, regId);
  const payment = facts?.paid;
  if (facts && !payment && facts.look.tells) {
    await addPaymentTask(db, {
      key: `event-cancel:${regId}`, locationId: facts.school!, memberId: null, title: 'Staff removed someone who paid for an event',
      body: `${facts.look.name} was taken off ${event.name}. GymDesk took the payment, so it has to be refunded in GymDesk. Decide about the money and tell the family.`,
    });
  }
  if (!facts || !payment) return { paid: false, refunded: false, wentBack: false, told: !!facts?.look.tells, chargeNote: facts?.chargeNote ?? '' };
  const { look, shown, waitingNote, blockedNote, partLeftCents, partBack } = facts;
  const spot = spotMoney(payment.amountCents, {
    total: payment.paymentCents, refunded: payment.refundedCents, returned: payment.returnedCents, disputed: payment.disputedCents, seats: payment.people,
  });
  // Their own part went back, and somebody else on the payment is still going.
  const ownBack = partLeftCents === 0 && !waitingNote;
  const kept = `The ${moneyLabel(partLeftCents)} for ${look.name} was not refunded.`;
  // A task is read later, when an answer that is on its way now has long come.
  const note = look.sending ? (partLeftCents ? `${kept} Decide about the money and tell the family.` : `A refund for them was being sent at that moment. If it did not go through, this note says so.`)
    : blockedNote ? `${kept} ${waitingNote ? '' : 'A refund for somebody else on this payment has to finish first. '}${blockedNote} Then decide about this money and tell the family.`
    : waitingNote ? `${waitingNote} Then tell the family.`
    : ownBack && spot.leftCents ? null
    // What went back was for somebody else on the payment.
    : partLeftCents && !partBack && spot.leftCents < spot.paymentCents ? `${kept} Decide about the money and tell the family.`
    : givenUpNote(spot, 'The payment was not refunded.');
  // The refund that was asked for never had a fee in it that is not refundable.
  const owedCents = (look.payment?.leftCents ?? 0) - facts.feeStaysCents;
  const owed = refundOwed && !waitingNote && !blockedNote && owedCents > 0 ? [refundOwedText(owedCents, look.payment!.methodLabel), facts.feeStaysCents ? facts.feeStays : ''].filter(Boolean).join(' ') : '';
  const told = !!owed || (!!note && !tournament?.held && (!shown || look.tells));
  if (told && !(await spotNoteOpen(db, regId))) {
    await addPaymentTask(db, {
      key: `event-cancel:${regId}`, locationId: payment.locationId, memberId: null, paymentRef: payment.paymentRef, invoiceNumber: payment.invoiceNumber,
      title: owed ? REFUND_OWED_TITLE : 'Staff removed someone who paid for an event',
      body: `${payment.name} was taken off ${event.name}. ${[owed || note, tournament?.text].filter(Boolean).join(' ')}`,
    });
  }
  // Nothing left to refund is not the same as refunded: the bank or the cardholder may have taken it back.
  const gone = !!spot.paidCents && ownBack;
  const refunded = gone && !(look.payment ? look.payment.returnedCents || look.payment.disputedCents : spot.returnedCents || spot.disputedCents);
  return {
    paid: !!spot.paidCents, refunded, wentBack: gone && !refunded, told,
    /** Their own refund is not finished, so nobody can say yet if the money went back. */
    waiting: !!waitingNote,
    /** They paid before and it went back, and a card was charged for the spot again with no answer yet. */
    chargeNote: facts.chargeNote,
    ...(shown ? { ...spot, waitingNote, keptCents: partLeftCents } : {}),
  };
}
