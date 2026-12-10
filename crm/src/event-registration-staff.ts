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
 *     event's own registrations (member name or guest name + status), never card,
 *     payment, or cross-event data.
 *   - The WRITES (register / cancel) are GATED by EVENT_REGISTRATION_ENABLED (default
 *     '0'). While OFF they VALIDATE and PRICE the request, return the normalized draft
 *     (with the POS charge line a paid spot WOULD create), and persist NOTHING
 *     (`persisted:false`). While ON they INSERT/UPDATE event_registrations (migrations
 *     001/006) and keep events.registered in step (`persisted:true`).
 *   - A walk-in guest is recorded as a lightweight LEAD (the event_registrations table
 *     already ties a registration to a member OR a lead — no new table, no new column).
 *     A member registration carries the member's family_id to satisfy the existing
 *     attribution CHECK.
 *   - Nothing here charges a card. A paid spot returns a POS charge LINE (kind:'event',
 *     the canonical `events` / `gn_events` revenue category) for the caller to hand to
 *     the gated POS charge flow (pos-charge.ts); money settlement stays behind that
 *     endpoint's own gate. Every response pins `charged:false`.
 */
import { CrmError } from './errors.ts';
import { assertStaff, type Actor } from './auth.ts';
import { enforceRegistration } from './registration-eligibility.ts';
import { assertUuid } from './query.ts';
import type { SqlPool } from './query.ts';
import { findCardPayload } from './card-guard.ts';
import {
  loadEventById,
  basePriceCents,
  spotsLeft,
  isFull,
  type PublicEvent,
  type Buyer,
} from './events-public.ts';

export type EventRegistrationEnv = {
  /** Gates the register / cancel WRITES. Default off. While off the writes draft only. */
  EVENT_REGISTRATION_ENABLED?: string;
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
  /** 'registered' when a seat is taken now; 'waitlisted' when full or forced. */
  status: 'registered' | 'waitlisted';
  /** A paid spot's POS charge line, or null for a free spot. */
  posLine: EventPosLine;
  charged: false;
};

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
  const priceCents = basePriceCents(event, buyer, tierId);

  const forceWaitlist = input.waitlist === true || input.waitlist === 'true' || input.waitlist === 1;
  const status: 'registered' | 'waitlisted' = forceWaitlist || isFull(event) ? 'waitlisted' : 'registered';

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
    status,
    posLine,
    charged: false,
  };
}

// ---------------------------------------------------------------------------
// Roster read (always available — read-only).
// ---------------------------------------------------------------------------

export type RosterAttendee = {
  id: string;
  kind: 'member' | 'guest';
  name: string;
  status: 'registered' | 'waitlisted' | 'cancelled';
  memberId: string | null;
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
  memberPriceCents: number;
  nonMemberPriceCents: number;
  attendees: RosterAttendee[];
  enabled: boolean;
  charged: false;
};

type RosterRow = {
  id: string;
  status: string;
  member_id: string | null;
  lead_id: string | null;
  m_first: string | null;
  m_last: string | null;
  l_name: string | null;
};

function attendeeName(row: RosterRow): string {
  if (row.member_id) {
    const name = `${row.m_first || ''} ${row.m_last || ''}`.trim();
    return name || 'Member';
  }
  return (row.l_name || '').trim() || 'Guest';
}

async function loadRoster(pool: SqlPool, event: PublicEvent, enabled: boolean): Promise<RosterView> {
  const found = await pool.query(
    `select er.id, er.status, er.member_id, er.lead_id,
            m.first_name as m_first, m.last_name as m_last,
            l.guardian_name as l_name
     from event_registrations er
     left join members m on m.id = er.member_id
     left join leads l on l.id = er.lead_id
     where er.event_id = $1
     order by (er.status = 'cancelled'), er.status desc, m.last_name nulls last, l.guardian_name nulls last`,
    [event.id],
  );
  const attendees: RosterAttendee[] = (found.rows as RosterRow[]).map(row => ({
    id: String(row.id),
    kind: row.member_id ? 'member' : 'guest',
    name: attendeeName(row),
    status: (['registered', 'waitlisted', 'cancelled'].includes(String(row.status)) ? row.status : 'registered') as RosterAttendee['status'],
    memberId: row.member_id ? String(row.member_id) : null,
  }));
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
async function assertNotAlreadyRegistered(pool: SqlPool, eventId: string, memberId: string): Promise<void> {
  const found = await pool.query(
    `select 1 from event_registrations where event_id = $1 and member_id = $2 and status <> 'cancelled' limit 1`,
    [eventId, memberId],
  );
  if (found.rows.length) throw new CrmError(409, 'already_registered', 'That member is already on this roster.');
}

/** Record a walk-in guest as a lightweight lead; returns its id. */
async function createGuestLead(pool: SqlPool, guest: CleanGuest, locationId: string): Promise<string> {
  const inserted = await pool.query(
    `insert into leads (location_id, guardian_name, email, child_age, source, status)
     values ($1, $2, $3, $4, 'event_registration', 'new')
     returning id`,
    [locationId, guest.name, guest.email, guest.age == null ? null : String(guest.age)],
  );
  return String(inserted.rows[0].id);
}

/** Persist a registration. Keeps events.registered in step for a seated (non-waitlist) spot. */
async function persistRegistration(
  pool: SqlPool,
  event: PublicEvent,
  draft: RegistrationDraft,
  resolvedLocationId: string,
  actor: Actor,
  overrideReason: unknown,
): Promise<{ id: string }> {
  let registrationId: string;
  if (draft.attendee.kind === 'member') {
    const { familyId, locationId } = await memberFamilyId(pool, draft.attendee.memberId);
    const school = event.locationId || resolvedLocationId || locationId;
    await enforceRegistration(pool, {
      actor,
      memberId: draft.attendee.memberId,
      locationId: school,
      targetKind: 'event',
      targetId: event.id,
      overrideReason,
    });
    await assertNotAlreadyRegistered(pool, event.id, draft.attendee.memberId);
    const inserted = await pool.query(
      `insert into event_registrations (event_id, member_id, family_id, status)
       values ($1, $2, $3, $4) returning id`,
      [event.id, draft.attendee.memberId, familyId, draft.status],
    );
    registrationId = String(inserted.rows[0].id);
  } else {
    const leadId = await createGuestLead(pool, draft.attendee.guest, resolvedLocationId);
    const inserted = await pool.query(
      `insert into event_registrations (event_id, lead_id, status)
       values ($1, $2, $3) returning id`,
      [event.id, leadId, draft.status],
    );
    registrationId = String(inserted.rows[0].id);
  }
  if (draft.status === 'registered') {
    await pool.query('update events set registered = coalesce(registered, 0) + 1 where id = $1', [event.id]);
  }
  return { id: registrationId };
}

// ---------------------------------------------------------------------------
// Dispatcher.
// ---------------------------------------------------------------------------

/**
 * GET  /v1/events/:id/roster
 * POST /v1/events/:id/register
 * POST /v1/events/:id/registrations/:regId/cancel
 */
export function isEventRegistrationPath(parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'events') return false;
  if (parts[2] === 'admin') return false; // events-admin owns /v1/events/admin
  if (parts.length === 4 && (parts[3] === 'roster' || parts[3] === 'register')) return true;
  if (parts.length === 6 && parts[3] === 'registrations' && parts[5] === 'cancel') return true;
  return false;
}

export type RegistrationHandlerInput = {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: EventRegistrationEnv | undefined;
};

export async function handleEventRegistration(input: RegistrationHandlerInput): Promise<{ status: number; body: unknown }> {
  const { method, parts, actor, pool, env } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);

  const eventId = assertUuid(String(parts[2] || ''));
  const enabled = eventRegistrationEnabled(env);

  const event = await loadEventById(pool, eventId);
  if (!event) throw new CrmError(404, 'event_not_found', 'Event not found.');

  // GET /v1/events/:id/roster — always available (read-only).
  if (method === 'GET' && parts[3] === 'roster') {
    return { status: 200, body: await loadRoster(pool, event, enabled) };
  }

  // POST /v1/events/:id/register — validate + price; persist only when enabled.
  if (method === 'POST' && parts[3] === 'register') {
    const draft = buildRegistrationDraft(event, input.body as RegisterInput);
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
    const { id } = await persistRegistration(
      pool,
      event,
      draft,
      resolvedLocationId,
      actor,
      (input.body as RegisterInput).overrideReason,
    );
    return {
      status: 201,
      body: {
        enabled: true,
        persisted: true,
        charged: false,
        registrationId: id,
        draft,
        // The POS line a paid spot can be charged with, through the gated POS flow.
        posLine: draft.posLine,
      },
    };
  }

  // POST /v1/events/:id/registrations/:regId/cancel — gated.
  if (method === 'POST' && parts[3] === 'registrations' && parts[5] === 'cancel') {
    const regId = assertUuid(String(parts[4] || ''));
    if (!enabled) {
      return { status: 200, body: { enabled: false, disabled: true, persisted: false, charged: false, registrationId: regId } };
    }
    const cancelled = await cancelEventSpot(pool, eventId, regId);
    if (!cancelled) throw new CrmError(404, 'not_found', 'That registration was not found or is already cancelled.');
    return { status: 200, body: { enabled: true, persisted: true, charged: false, registrationId: regId, cancelled: true } };
  }

  throw new CrmError(405, 'method_not_allowed', 'Use GET or POST.');
}

/**
 * Cancel a spot and release a held seat atomically-enough: read the prior status,
 * flip to cancelled, and decrement events.registered only when the spot was seated.
 */
async function cancelEventSpot(pool: SqlPool, eventId: string, regId: string): Promise<boolean> {
  const prior = await pool.query(
    `select status from event_registrations where id = $1 and event_id = $2 limit 1`,
    [regId, eventId],
  );
  const row = prior.rows[0] as { status?: string } | undefined;
  if (!row || row.status === 'cancelled') return false;
  const updated = await pool.query(
    `update event_registrations set status = 'cancelled'
     where id = $1 and event_id = $2 and status <> 'cancelled'`,
    [regId, eventId],
  );
  if ((updated.rowCount ?? 0) === 0) return false;
  if (row.status === 'registered') {
    await pool.query(
      'update events set registered = greatest(coalesce(registered, 0) - 1, 0) where id = $1',
      [eventId],
    );
  }
  return true;
}
