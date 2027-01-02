/**
 * Family multi-member booking & event registration.
 *
 * Today a parent books ONE family member at a time: they tap a child in the member
 * app's family switcher, then book a class or register for an event for just that
 * child. The Go Ninja CAMP flow already lets a parent add several children in one
 * checkout; this module brings that same "pick several of my kids and do it once"
 * convenience to the two everyday flows — a class seat and a persisted CRM event —
 * WITHOUT forking either backend.
 *
 * It is a thin orchestrator over the shipped per-member paths:
 *   - CLASS: it reuses `bookClassSeat` (booking-capacity.ts) once per selected member.
 *     That path already locks the session row, enforces capacity (full → waitlist),
 *     refuses a double-book, scopes the member to the signed-in family, and NEVER
 *     charges. Booking each member through it in turn gives capacity → waitlist PER
 *     MEMBER for free (the second booker counts the seats the first one just took).
 *   - EVENT: it reuses the pure pricing / capacity helpers from events-public.ts
 *     (`basePriceCents`, `spotsLeft`, `isFull`, `tiersForBuyer`). Event registration
 *     there is PREVIEW-only — it persists nothing and charges nothing — so the family
 *     path is preview too: one member-priced quote per child, with the overflow past
 *     capacity marked waitlisted.
 *
 * Household scope is the hard rule: a parent may book / register ONLY their own
 * family members. Any member id outside the signed-in actor's household is rejected
 * with the same 404 the per-member routes use, so the endpoint never reveals another
 * family's member.
 *
 * Gating mirrors the existing flows. The class path is gated by BOOKING_ENABLED: OFF
 * (the default) it returns a PREVIEW of what each member's seat WOULD be and writes
 * nothing; ON it books each member live through `bookClassSeat`. The event path is
 * always preview (events-public persists nothing). Neither path charges — every
 * result carries `charged: false`.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { confirmOwnBookingQuietly } from './booking-confirm-emails.ts';
import type { OutboundDeps } from './outbound.ts';
import { chicagoToday, dayLabel } from './dates.ts';
import { mayShowBought, payersOf } from './payer-scope.ts';
import { deskEventPayments } from './desk-due.ts';
import type { Queryable } from './payment-link.ts';
import {
  addDays, classAccessFor, decide, familyWords, isLvlupSchool, loadClasses, loadStudents, mondayOf, studentWeek, type StudentWeek,
} from './class-access.ts';
import { CrmError } from './errors.ts';
import { membersNeedingEasyWaiver } from './waiver-easy.ts';
import { FIRST_CLASS_SCHOOLS } from './first-class-titles.ts';
import { holdBlocksVisit, membershipFrozenOn, refuseEventOnHold } from './hold-gate.ts';
import { classBookingRules, getRegistrationEligibility, registrationBlockMessage } from './registration-eligibility.ts';
import { lockEventForSignup } from './event-seats.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { sessionSeatCapacity } from './eligibility.ts';
import { familyHasLocationAccess } from './schedule-booking.ts';
import { DID_NOT_COME, MARKED_ABSENT } from './booking-again.ts';
import {
  assertMemberCanRegisterEvent,
  assertNotFirstClass,
  eventIsAllSchools,
  memberAtHomeSchool,
  memberCanSeeEvent,
} from './home-school.ts';
import {
  assertFamilyMayBookClass,
  grantSchools,
  loadMemberGrants,
  memberMaySeeGrantedClass,
  type GrantSession,
} from './location-grant.ts';
import { usualClasses } from './usual-classes.ts';
import {
  bookClassSeat,
  bookingEnabled,
  seatDecision,
  type BookingEnv,
} from './booking-capacity.ts';
import {
  FAMILY_UNNAMED_GUEST,
  isWebsiteSignupPlaceholder,
  loadEventRosterRecords,
  staffLeadDisplayName,
  type EventRosterRecord,
} from './event-registration-staff.ts';
import {
  basePriceCents,
  openPrice,
  priceToJoin,
  spotsLeft,
  isFull,
  tiersForBuyer,
  type PublicEvent,
  type PublicTier,
} from './events-public.ts';
import { priceLabel, publicEventUrl } from './event-links.ts';
import { eventPrices, OFFER_CENTS_SQL, OPENS_SOON, refuseSoldOnGoNinja, windowClosed } from './event-open.ts';
import { goNinjaSelling, soldOnGoNinja } from './event-share.ts';
import { validateEventFormData, readCustomFields } from './event-custom-fields.ts';
import {
  cancelFamilyRegistration, familyPayConfig, handleFamilyCheckout, joinEventWaitlist, readFamilyOrder, schoolsTakingPayment, takesPayment,
  type CheckoutDeps, type CheckoutEnv,
} from './event-checkout.ts';
import { ORDER_MONEY_BACK, readEventOrder } from './event-orders.ts';
import { receiptEmailsSending } from './payment-followup.ts';
import { earlierSignupEmail, emailSignup, noteSignup, type SignupEmail } from './event-signup-email.ts';
import { pickEventsFirst, tournamentOf, TOURNAMENT_SQL, withTournament } from './tournament-entries.ts';
import { familyPrepaid } from './tournament-paid.ts';
import { guardianFamilies } from './member-payment-methods.ts';
import { familyEntries } from './tournament-money.ts';
import {
  assertBookingWindow,
  loadSchoolBookingSettings,
  sessionWindowFromRow,
} from './booking-settings.ts';
import {
  dayOf as privateLessonDay,
  hostLocationIdForSlot,
  intOrNull,
  isPrivateLessonRow,
  isReservedPrivateLesson,
  minutesBetween,
  timeOf,
} from './private-lessons.ts';
import { readScheduleNow } from './private-lesson-schedule.ts';
import { assertLessonFree, clockText, findBlocks, lessonTimeOf } from './private-lesson-conflicts.ts';
import { handleFamilyLessons, isFamilyLessonPath } from './private-lesson-family.ts';
import { familyViews, isSetupOnlyTime, setupOnlyTimes } from './private-lesson-setup.ts';
import { lessonForCheckout, lessonRuleWords, lessonSettings, lessonStart, lessonsOnline } from './private-lesson-rules.ts';

export type FamilyBookingEnv = BookingEnv & {
  EVENT_PUBLIC_BOOKING_ENABLED?: string;
  EVENT_REGISTRATION_ENABLED?: string;
} & CheckoutEnv;

/** The live-event flag, read the same way as every other gate: on only for '1'. */
export function eventRegistrationEnabled(env: FamilyBookingEnv | null | undefined): boolean {
  return env?.EVENT_PUBLIC_BOOKING_ENABLED === '1' || env?.EVENT_REGISTRATION_ENABLED === '1';
}

export function familyEventWriteEnabled(env: FamilyBookingEnv | null | undefined): boolean {
  return env?.EVENT_REGISTRATION_ENABLED === '1';
}

// ---------------------------------------------------------------------------
// Household resolution — a parent's OWN members only.
// ---------------------------------------------------------------------------

export type FamilyMember = {
  id: string;
  familyId: string | null;
  firstName: string;
  lastName: string;
  locationId: string;
  status: string;
};

type MemberRow = {
  id: string;
  family_id: string | null;
  first_name: string | null;
  last_name: string | null;
  location_id: string | null;
  status?: string | null;
};

function toFamilyMember(row: MemberRow): FamilyMember {
  return {
    id: String(row.id),
    familyId: row.family_id == null ? null : String(row.family_id),
    firstName: String(row.first_name || ''),
    lastName: String(row.last_name || ''),
    locationId: String(row.location_id || ''),
    status: String(row.status || 'active'),
  };
}

/** Trial, active, and hold members still belong to the school. Cancelled/inactive do not. */
export function memberIsLinked(status: unknown): boolean {
  const value = String(status || 'active').toLowerCase();
  return value === 'trial' || value === 'active' || value === 'hold' || value === '';
}

/** Only a signed-in parent (guardian) or member may use the family flows. */
function requireFamilyActor(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (actor.role !== 'guardian' && actor.role !== 'member') {
    throw new CrmError(403, 'forbidden', 'A family account books for its own members.');
  }
  return actor;
}

/**
 * Every member the signed-in actor is allowed to act for. A guardian gets the whole
 * household (every member whose family_id is on the actor); a member-role actor gets
 * only themselves. Read-only.
 */
export async function loadHouseholdMembers(db: Sql, actor: Actor): Promise<FamilyMember[]> {
  if (actor.role === 'member') {
    if (!actor.memberId) return [];
    const row = await db.query(
      `select id, family_id, first_name, last_name, location_id, status from members where id = $1`,
      [actor.memberId],
    );
    // A member actor may act only for its own record, and only when that record is
    // in a family the token carries.
    return (row.rows as MemberRow[])
      .filter(r => r.family_id == null || actor.familyIds.includes(String(r.family_id)))
      .map(toFamilyMember);
  }
  const families = actor.familyIds.filter(Boolean);
  if (!families.length) return [];
  const rows = await db.query(
    `select id, family_id, first_name, last_name, location_id, status
     from members where family_id = any($1::uuid[])
     order by first_name, last_name, id`,
    [families],
  );
  return (rows.rows as MemberRow[]).map(toFamilyMember);
}

/**
 * Resolve the requested member ids against the actor's household, preserving the
 * requested order with duplicates removed. Any id that is not a member of the
 * actor's own household is a 404 — the same answer the per-member routes give, so
 * the endpoint never confirms another family's member even exists.
 */
export async function resolveFamilySelection(
  db: Sql,
  actor: Actor,
  requested: unknown,
): Promise<FamilyMember[]> {
  const ids: string[] = [];
  const raw = Array.isArray(requested) ? requested : [];
  for (const item of raw) {
    const id = assertUuid(String(item == null ? '' : item));
    if (!ids.includes(id)) ids.push(id);
  }
  if (!ids.length) throw new CrmError(400, 'no_members', 'Pick at least one family member.');
  if (ids.length > 12) throw new CrmError(400, 'too_many_members', 'That is too many members for one booking.');

  const household = await loadHouseholdMembers(db, actor);
  const byId = new Map(household.map(m => [m.id, m]));
  const selected: FamilyMember[] = [];
  for (const id of ids) {
    const member = byId.get(id);
    if (!member) throw new CrmError(404, 'not_found', 'Not found.');
    selected.push(member);
  }
  return selected;
}

// ---------------------------------------------------------------------------
// CLASS booking — reuse bookClassSeat per member.
// ---------------------------------------------------------------------------

export type ClassMemberOutcome = {
  memberId: string;
  memberName: string;
  /** booked | waitlisted | already (already on the class) | unavailable | failed */
  result: 'booked' | 'waitlisted' | 'already' | 'unavailable' | 'failed';
  bookingId: string | null;
  message: string;
  charged: false;
  /** Why not, when the membership is the reason: see Rule in class-access.ts. */
  reason?: string;
  /** Classes in the week of this class after this answer. Only where classes are limited by membership. */
  week?: StudentWeek;
};

export type FamilyClassResult = {
  mode: 'live' | 'preview';
  enabled: boolean;
  sessionId: string;
  locationId: string;
  persisted: boolean;
  charged: false;
  booked: number;
  waitlisted: number;
  results: ClassMemberOutcome[];
};

type SessionRow = {
  id: string;
  location_id: string;
  capacity: number;
  waitlist_capacity: number;
  status: string;
  starts_at?: string;
  ends_at?: string;
  trial_open?: boolean;
  template_id?: string | null;
  title?: string | null;
};

async function loadSession(db: Sql, sessionId: string): Promise<SessionRow> {
  const found = await db.query(
    `select id, location_id, capacity, waitlist_capacity, status, starts_at, ends_at, trial_open, template_id, title from class_sessions where id = $1`,
    [sessionId],
  );
  if (!found.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  return found.rows[0] as SessionRow;
}

/**
 * A read-only PREVIEW of what each selected member's seat would be, used when the
 * live gate is off. It never writes. It reuses the shared pure `seatDecision`, and
 * it walks the members in order so the running seat count rolls the overflow to the
 * waitlist exactly as the live per-member path would. A member already holding an
 * active seat shows `already`; a member whose membership does not reach the school
 * shows `unavailable`.
 */
async function previewClassSeats(
  db: Sql,
  session: SessionRow,
  members: FamilyMember[],
  env?: FamilyBookingEnv | null,
  you: string | null = null,
  actor?: Actor,
): Promise<ClassMemberOutcome[]> {
  const school = String(session.location_id);
  const ids = members.map(m => m.id);
  const held = await db.query(
    `select member_id, status from bookings
     where session_id = $1 and member_id = any($2::uuid[]) and (status in ('booked', 'waitlist') or ${DID_NOT_COME('bookings')})`,
    [session.id, ids],
  );
  const heldRows = held.rows as Array<{ member_id: string; status: string }>;
  const alreadyIds = new Set(heldRows.filter(r => r.status === 'booked' || r.status === 'waitlist').map(r => String(r.member_id)));
  const absentIds = new Set(heldRows.filter(r => r.status !== 'booked' && r.status !== 'waitlist').map(r => String(r.member_id)));

  const bookedRow = await db.query(
    `select count(*)::int as n from bookings where session_id = $1 and status = 'booked'`,
    [session.id],
  );
  const waitRow = await db.query(
    `select count(*)::int as n from bookings where session_id = $1 and status = 'waitlist'`,
    [session.id],
  );
  let bookedCount = Number(bookedRow.rows[0]?.n || 0);
  let waitlistCount = Number(waitRow.rows[0]?.n || 0);
  const capacity = sessionSeatCapacity(Number(session.capacity));
  const waitlistCapacity = Number(session.waitlist_capacity);
  const rules = await classBookingRules(db, env, school);
  const access = await classAccessFor(db, String(session.id), ids);

  const outcomes: ClassMemberOutcome[] = [];
  for (const member of members) {
    const name = memberName(member);
    if (alreadyIds.has(member.id)) {
      outcomes.push({ memberId: member.id, memberName: name, result: 'already', bookingId: null, message: `${name} is already on this class.`, charged: false });
      continue;
    }
    if (absentIds.has(member.id)) {
      outcomes.push({ memberId: member.id, memberName: name, result: 'unavailable', bookingId: null, message: MARKED_ABSENT, charged: false });
      continue;
    }
    if (session.status !== 'scheduled') {
      outcomes.push({ memberId: member.id, memberName: name, result: 'unavailable', bookingId: null, message: 'That class is not open for booking.', charged: false });
      continue;
    }
    if (actor) await assertFamilyMayBookClass(db, actor, member.id, member.locationId, session);
    else if (!memberAtHomeSchool(member.locationId, school)) {
      throw new CrmError(403, 'wrong_school', 'This class is at another school. Members can only book classes at their own school.');
    }
    const reaches = await familyHasLocationAccess(db, member.id, school);
    if (!reaches) {
      outcomes.push({ memberId: member.id, memberName: name, result: 'unavailable', bookingId: null, message: `${name}'s membership is not valid at this school.`, charged: false });
      continue;
    }
    const sessionOn = chicagoToday(session.starts_at ? new Date(session.starts_at) : new Date());
    const frozen = await membershipFrozenOn(db, member.id, sessionOn, school);
    if (holdBlocksVisit(frozen, false)) {
      outcomes.push({ memberId: member.id, memberName: name, result: 'unavailable', bookingId: null, message: `${name} is on hold and cannot book.`, charged: false });
      continue;
    }
    const gate = await getRegistrationEligibility(db, member.id, {
      actor,
      locationId: school,
      ...rules,
    });
    if (!gate.allowed) {
      outcomes.push({ memberId: member.id, memberName: name, result: 'unavailable', bookingId: null, message: registrationBlockMessage(gate.reasons).message, charged: false });
      continue;
    }
    const student = access?.students.get(member.id);
    const verdict = access && student ? decide(student, access.cls) : null;
    if (access && student && verdict?.rule) {
      outcomes.push({ memberId: member.id, memberName: name, result: 'unavailable', bookingId: null, message: familyWords(student, access.cls, verdict, you === member.id), charged: false });
      continue;
    }
    const decision = seatDecision({ bookedCount, capacity, waitlistCount, waitlistCapacity });
    if (decision === 'booked') {
      bookedCount += 1;
      outcomes.push({ memberId: member.id, memberName: name, result: 'booked', bookingId: null, message: `${name} would be booked.`, charged: false });
    } else if (decision === 'waitlist') {
      waitlistCount += 1;
      outcomes.push({ memberId: member.id, memberName: name, result: 'waitlisted', bookingId: null, message: `${name} would join the waitlist.`, charged: false });
    } else {
      outcomes.push({ memberId: member.id, memberName: name, result: 'unavailable', bookingId: null, message: 'That class is full.', charged: false });
    }
  }
  return outcomes;
}

function memberName(member: FamilyMember): string {
  const full = `${member.firstName} ${member.lastName}`.trim();
  return full || 'That member';
}

/**
 * Map one `bookClassSeat` outcome (its happy body, or the CrmError it throws) to a
 * per-member result. A full class or an already-booked member is a normal per-member
 * outcome here, NOT a hard failure — one member's full seat must not abort the rest.
 */
function classOutcomeFromError(member: FamilyMember, err: unknown): ClassMemberOutcome {
  const name = memberName(member);
  if (err instanceof CrmError) {
    if (err.code === 'already_booked') return { memberId: member.id, memberName: name, result: 'already', bookingId: null, message: `${name} is already on this class.`, charged: false };
    if (err.code === 'full') return { memberId: member.id, memberName: name, result: 'unavailable', bookingId: null, message: 'That class is full.', charged: false };
    if (err.code === 'no_location_access') return { memberId: member.id, memberName: name, result: 'unavailable', bookingId: null, message: `${name}'s membership is not valid at this school.`, charged: false };
    if (err.code === 'wrong_school' || err.code === 'grant_scope' || err.code === 'grant_week') {
      return { memberId: member.id, memberName: name, result: 'unavailable', bookingId: null, message: err.message, charged: false };
    }
    if (err.code === 'membership_frozen') return { memberId: member.id, memberName: name, result: 'unavailable', bookingId: null, message: `${name} is on hold and cannot book.`, charged: false };
    if (err.code === 'session_closed') return { memberId: member.id, memberName: name, result: 'unavailable', bookingId: null, message: 'That class is not open for booking.', charged: false };
    if (err.code === 'class_access' || err.code === 'past_due' || err.code === 'no_payment_method' || err.code === 'override_reason_required') {
      return { memberId: member.id, memberName: name, result: 'unavailable', bookingId: null, message: err.message, charged: false };
    }
    if (err.code === 'booking_too_far' || err.code === 'booking_cutoff' || err.code === 'booking_closed' || err.code === 'class_over' || err.code === 'marked_absent') {
      return { memberId: member.id, memberName: name, result: 'unavailable', bookingId: null, message: err.message, charged: false };
    }
    return { memberId: member.id, memberName: name, result: 'failed', bookingId: null, message: err.message, charged: false };
  }
  throw err; // a non-CrmError (e.g. a real DB fault) is not a per-member outcome.
}

/**
 * Book a class for several of the signed-in parent's own family members at once.
 * Household-scoped. Gated by BOOKING_ENABLED: off ⇒ a read-only PREVIEW of each
 * member's seat; on ⇒ each member is booked live through the shipped `bookClassSeat`
 * path (capacity → waitlist, double-book guard, ownership, no charge). Returns a
 * per-member result either way; nothing here ever charges.
 */
export async function bookFamilyForClass(
  pool: SqlPool,
  env: FamilyBookingEnv | null | undefined,
  input: { actor: Actor | null; sessionId: unknown; memberIds: unknown },
): Promise<FamilyClassResult> {
  const actor = requireFamilyActor(input.actor);
  const sessionId = assertUuid(String(input.sessionId == null ? '' : input.sessionId));
  const members = await resolveFamilySelection(pool, actor, input.memberIds);
  const session = await loadSession(pool, sessionId);
  const grantBlocks: ClassMemberOutcome[] = [];
  const allowed: FamilyMember[] = [];
  for (const member of members) {
    try {
      await assertFamilyMayBookClass(pool, actor, member.id, member.locationId, session);
      allowed.push(member);
    } catch (err) {
      if (err instanceof CrmError && (err.code === 'grant_scope' || err.code === 'grant_week')) {
        grantBlocks.push({ memberId: member.id, memberName: memberName(member), result: 'unavailable', bookingId: null, message: err.message, charged: false });
      } else throw err;
    }
  }
  if (!allowed.length) {
    return summariseClass(session, grantBlocks, { enabled: bookingEnabled(env ?? undefined), mode: bookingEnabled(env ?? undefined) ? 'live' : 'preview', persisted: false });
  }
  assertNotFirstClass(actor, session);
  const bookingSettings = await loadSchoolBookingSettings(pool, String(session.location_id));
  if (session.starts_at) {
    assertBookingWindow(bookingSettings, sessionWindowFromRow(session as unknown as Record<string, unknown>), new Date(), actor);
  }

  // Gate OFF — a read-only preview, no writes, no charge.
  if (!bookingEnabled(env ?? undefined)) {
    const results = [...grantBlocks, ...await previewClassSeats(pool, session, allowed, env, selfOf(actor), actor)];
    await addWeeks(pool, sessionId, results);
    return summariseClass(session, results, { enabled: false, mode: 'preview', persisted: false });
  }

  const unsigned = await membersNeedingEasyWaiver(pool, allowed.map(member => member.id));
  if (unsigned.length) {
    throw new CrmError(409, 'waiver_required', 'Sign the waiver, then this booking continues. Nothing you picked was lost.');
  }

  // Gate ON — book each member live through the existing per-member path, in order,
  // so capacity rolls to the waitlist per member. A per-member capacity/double-book
  // result is caught and recorded; a real fault still throws.
  const results: ClassMemberOutcome[] = [...grantBlocks];
  for (const member of allowed) {
    try {
      const res = await bookClassSeat(pool, actor, { sessionId, memberId: member.id }, env ?? {});
      if (res.status === 201 && res.body && typeof res.body === 'object') {
        const body = res.body as { result?: string; id?: string };
        const booked = body.result === 'booked';
        results.push({
          memberId: member.id,
          memberName: memberName(member),
          result: booked ? 'booked' : 'waitlisted',
          bookingId: body.id ? String(body.id) : null,
          message: booked ? `${memberName(member)} is booked.` : `${memberName(member)} is on the waitlist.`,
          charged: false,
        });
      } else {
        // A disabled/other non-201 (should not happen with the gate on) → failed.
        results.push({ memberId: member.id, memberName: memberName(member), result: 'failed', bookingId: null, message: 'Booking was not accepted.', charged: false });
      }
    } catch (err) {
      results.push(classOutcomeFromError(member, err));
    }
  }
  await addWeeks(pool, sessionId, results);
  return summariseClass(session, results, { enabled: true, mode: 'live', persisted: results.some(r => r.bookingId) });
}

/** The student who is signed in as themselves, or null for a parent. */
const selfOf = (actor: Actor): string | null => actor.role === 'member' ? actor.memberId || null : null;

/** How many classes each student has left in that week. Changes nothing where classes are not limited. */
async function addWeeks(db: Sql, sessionId: string, results: ClassMemberOutcome[]): Promise<void> {
  const access = await classAccessFor(db, sessionId, results.map(row => row.memberId));
  if (!access) return;
  for (const row of results) {
    const student = access.students.get(row.memberId);
    if (!student) continue;
    row.week = studentWeek(student, mondayOf(access.cls.day), chicagoToday());
    const rule = row.result === 'unavailable' ? decide(student, access.cls).rule : '';
    if (rule) row.reason = rule;
  }
}

function summariseClass(
  session: SessionRow,
  results: ClassMemberOutcome[],
  flags: { enabled: boolean; mode: 'live' | 'preview'; persisted: boolean },
): FamilyClassResult {
  return {
    mode: flags.mode,
    enabled: flags.enabled,
    sessionId: String(session.id),
    locationId: String(session.location_id),
    persisted: flags.persisted,
    charged: false,
    booked: results.filter(r => r.result === 'booked').length,
    waitlisted: results.filter(r => r.result === 'waitlisted').length,
    results,
  };
}

// ---------------------------------------------------------------------------
// EVENT registration — reuse the events-public pricing / capacity helpers.
// Preview only (events-public persists nothing, charges nothing).
// ---------------------------------------------------------------------------

export type EventMemberOutcome = {
  memberId: string;
  memberName: string;
  result: 'registered' | 'waitlisted';
  tierId: string | null;
  priceCents: number;
  priceLabel: string;
  charged: false;
};

export type FamilyEventResult = {
  mode: 'live' | 'preview';
  enabled: boolean;
  eventId: string;
  name: string;
  tierId: string | null;
  persisted: boolean;
  charged: false;
  registered: number;
  waitlisted: number;
  subtotalCents: number;
  subtotalLabel: string;
  results: EventMemberOutcome[];
  /** Validated SmartPages custom-field answers (echoed; not persisted). */
  formData: Record<string, string>;
  /** What happened to the email about it. Only when something was saved. */
  confirmation?: SignupEmail;
};

type EventRow = {
  id: string;
  slug: string | null;
  name: string | null;
  brand: string | null;
  location_id: string | null;
  event_type: string | null;
  starts_on: string | null;
  ends_on: string | null;
  start_time: string | null;
  end_time: string | null;
  description: string | null;
  capacity: number | null;
  registered: number | null;
  price_cents?: number | null;
  member_price_cents: number | null;
  non_member_price_cents: number | null;
  registration_opens_on?: string | null;
  registration_closes_on?: string | null;
  published: boolean | null;
  spots_display: string | null;
  all_schools?: boolean | null;
  show_in_lvlup_member_portal?: boolean | null;
  photo_url?: string | null;
  hidden_from_students?: boolean | null;
  cancelled_at?: string | Date | null;
};

type TierRow = {
  id: string;
  name: string | null;
  amount_cents: number | null;
  member_only: boolean | null;
  capacity: number | null;
  sort: number | null;
};

function intOr(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

function nullableInt(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : null;
}

/**
 * Load a persisted event by id, as a `PublicEvent`, so the exported events-public
 * pricing / capacity helpers can be reused verbatim. Read-only. Returns null when no
 * such event exists (the dispatcher turns that into a 404).
 */
export async function loadPublicEventById(db: Sql, eventId: string): Promise<PublicEvent | null> {
  const id = assertUuid(String(eventId || ''));
  const found = await db.query(
    `select id, slug, name, brand, location_id, event_type, starts_on::text as starts_on, ends_on::text as ends_on,
            start_time, end_time, description, capacity, registered,
            price_cents, member_price_cents, non_member_price_cents, published, spots_display, custom_fields,
            all_schools, show_in_lvlup_member_portal,
            registration_opens_on::text as registration_opens_on, registration_closes_on::text as registration_closes_on, ${OFFER_CENTS_SQL}, ${TOURNAMENT_SQL}
     from events where id = $1 limit 1`,
    [id],
  );
  const row = found.rows[0] as EventRow | undefined;
  if (!row) return null;
  const tierRows = await db.query(
    `select id, name, amount_cents, member_only, capacity, sort
     from event_price_tiers where event_id = $1 and active = true
     order by sort, name`,
    [row.id],
  );
  const tiers: PublicTier[] = (tierRows.rows as TierRow[]).map(t => ({
    id: String(t.id),
    name: String(t.name ?? ''),
    amountCents: intOr(t.amount_cents, 0),
    memberOnly: t.member_only === true,
    capacity: nullableInt(t.capacity),
    sort: intOr(t.sort, 0),
  }));
  const prices = eventPrices(row as Record<string, unknown>);
  return withTournament<PublicEvent>({
    id: String(row.id),
    slug: String(row.slug ?? ''),
    name: String(row.name ?? ''),
    brand: row.brand === 'goninja' ? 'goninja' : 'lvlup',
    locationId: row.location_id == null ? null : String(row.location_id),
    eventType: String(row.event_type ?? 'other'),
    startsOn: row.starts_on == null ? null : String(row.starts_on),
    endsOn: row.ends_on == null ? null : String(row.ends_on),
    startTime: row.start_time == null ? null : String(row.start_time),
    endTime: row.end_time == null ? null : String(row.end_time),
    description: row.description == null ? null : String(row.description),
    capacity: nullableInt(row.capacity),
    registered: intOr(row.registered, 0),
    memberPriceCents: prices.member,
    nonMemberPriceCents: prices.guest,
    opensOn: row.registration_opens_on ?? null,
    closesOn: row.registration_closes_on ?? null,
    published: row.published === true,
    tiers: tiers.slice().sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name)),
    spotsDisplay: (['precise', 'half', 'limited', 'none'].includes(String(row.spots_display))
      ? String(row.spots_display) : 'precise') as PublicEvent['spotsDisplay'],
    customFields: readCustomFields((row as Record<string, unknown>).custom_fields),
  }, tournamentOf(row as Record<string, unknown>));
}

/**
 * Register several of the signed-in parent's own family members for one persisted
 * event. Household-scoped. MEMBER pricing per child (the member price, or a chosen
 * price tier), reusing the events-public `basePriceCents`. Capacity → the overflow
 * members are waitlisted, walked in order against the event's real spots-left. This
 * mirrors events-public: it is PREVIEW only — it persists nothing and charges
 * nothing — so the family path does too. Guests are not part of this flow (a guest
 * registers one at a time on the public page).
 */
export async function registerFamilyForEvent(
  pool: SqlPool,
  env: FamilyBookingEnv | null | undefined,
  input: { actor: Actor | null; eventId: unknown; memberIds: unknown; tier?: unknown; formData?: unknown; waitlist?: unknown; followUp?: CheckoutDeps['followUp'] },
): Promise<FamilyEventResult> {
  const by = { email: input.actor?.email || '', followUp: input.followUp };
  const actor = requireFamilyActor(input.actor);
  const members = await resolveFamilySelection(pool, actor, input.memberIds);
  const event = await loadPublicEventById(pool, String(input.eventId == null ? '' : input.eventId));
  if (!event) throw new CrmError(404, 'not_found', 'Event not found.');
  if (event.tournament && input.waitlist !== true && familyEventWriteEnabled(env)) throw pickEventsFirst(event.tournament);
  const visibility = await pool.query(
    `select location_id, all_schools, show_in_lvlup_member_portal, brand, name, cancelled_at, instructor_id, published, starts_on::text as first_day,
            coalesce(member_price_cents, price_cents, (select default_price_cents from private_lesson_instructors where id = events.instructor_id)) as lesson_price_cents,
            coalesce(member_price_cents, price_cents) as own_price_cents
       from events where id = $1 limit 1`,
    [event.id],
  );
  const vis = (visibility.rows[0] || {}) as Record<string, unknown>;
  const slotName = String(vis.name || event.name || '');
  const privateLesson = isPrivateLessonRow({ instructor_id: vis.instructor_id, name: slotName });
  if (privateLesson) {
    if (vis.cancelled_at != null && String(vis.cancelled_at) !== '') {
      throw new CrmError(409, 'cancelled', 'That private lesson is cancelled.');
    }
    if (isReservedPrivateLesson(slotName)) {
      throw new CrmError(409, 'reserved', 'That private lesson is reserved.');
    }
    // Unpublished imported private-lesson slots stay bookable. They are not Events.
    // A time an instructor added while setting up is not there for families until booking in the app is on.
    if (await isSetupOnlyTime(pool, event.id)) throw new CrmError(404, 'not_found', 'Event not found.');
    // And the rate is the one families saw before the instructor began setting up.
    const kept = vis.instructor_id ? (await familyViews(pool)).get(String(vis.instructor_id)) : undefined;
    if (kept && vis.own_price_cents == null) vis.lesson_price_cents = kept.default_price_cents;
  }
  for (const member of members) {
    assertMemberCanRegisterEvent(member, vis);
  }

  // Validate any SmartPages custom-field answers against the event's schema. The cleaned
  // answers are echoed back in the preview result; nothing is persisted.
  const formData = validateEventFormData(event.customFields, input.formData);

  const tierId = input.tier == null || input.tier === '' ? null : String(input.tier);
  // Validate the tier up front against the member buyer (a member may pick any tier,
  // member-only included). basePriceCents throws on an unknown or guest-blocked tier.
  if (tierId) {
    const allowed = tiersForBuyer(event, 'member').some(t => t.id === tierId);
    if (!allowed) throw new CrmError(400, 'bad_tier', 'That price tier is not on this event.');
  }
  const lessonPrice = privateLesson && !tierId ? intOrNull(vis.lesson_price_cents) : null;
  if (!privateLesson) {
    await refuseSoldOnGoNinja(pool, { location_id: vis.location_id, event_type: event.eventType, name: slotName });
    openPrice(event, 'member', tierId);
  } else if (lessonPrice == null && priceToJoin(event, 'member', tierId) == null) {
    throw new CrmError(409, 'price_not_set', 'The price of this lesson is not set. Call the school to book it. Nothing was booked.');
  }
  // A page that named no price option is held to the highest one. An option with its own limit is
  // only counted when it goes through the payment path, even when it is free.
  const listPrice = familyEventWriteEnabled(env) ? priceToJoin(event, 'member', tierId) : basePriceCents(event, 'member', tierId) ?? priceToJoin(event, 'member', tierId);
  const priceCents = lessonPrice ?? listPrice ?? 0;
  const label = priceLabel(priceCents);
  const limited = event.tiers.find(tier => tier.id === tierId)?.capacity != null;
  // No payment is taken here, so a fee means nothing can be saved. Say so before anything else.
  // A private lesson is paid for in the app only while its switch is on. Off, it is "call the school" as before.
  const lessonOnline = privateLesson && familyEventWriteEnabled(env) && await lessonsOnline(pool);
  // One student, nobody else on it, and no class, event, or other lesson in its way: the same questions the payment asks.
  if (lessonOnline) await lessonForCheckout(pool, event, members.length);
  const online = (priceCents > 0 || limited) && (!privateLesson || lessonOnline) && familyEventWriteEnabled(env)
    && await takesPayment(pool, env, event.locationId || members[0].locationId);
  const waitlist = input.waitlist === true && !privateLesson && familyEventWriteEnabled(env);
  if (online && !waitlist) {
    throw new CrmError(409, 'pay_online', `${privateLesson ? `This lesson is ${label}. Pay for it to book it.` : priceCents > 0 ? `This event is ${label}. Pay for it to sign up.` : 'Choose your price option on the sign-up page.'} Nothing was booked. Refresh the page if you do not see a way to pay.`);
  }
  if (familyEventWriteEnabled(env) && priceCents > 0 && !online) {
    throw new CrmError(409, 'call_school', privateLesson
      ? `This lesson is ${label}. Call the school to book and pay for it. Nothing was booked.`
      : `This event is ${label}. Call the school to sign up and pay. Nothing was booked.`);
  }
  const school = event.locationId || '';
  for (const member of members) {
    // Nothing is paid on this path: the event is free, or this is the waitlist. So no saved card is needed.
    // Most families from another school have none at the school that hosts the event.
    const gate = await getRegistrationEligibility(pool, member.id, { actor, locationId: school || undefined, requirePaymentMethod: false });
    if (!gate.allowed) {
      throw new CrmError(409, registrationBlockMessage(gate.reasons).code, registrationBlockMessage(gate.reasons).message);
    }
    await refuseEventOnHold(pool, { id: member.id, name: memberName(member) }, { type: event.eventType, firstDay: vis.first_day, lesson: privateLesson, locationId: event.locationId });
  }

  // Asked for the waitlist: a place in line only, never a spot, and nothing is charged.
  if (waitlist) {
    const { now: saved, note } = await joinEventWaitlist(pool, event.id, members, priceCents > 0, by);
    const results = members.map(member => ({
      memberId: member.id, memberName: memberName(member), result: saved.get(member.id) || 'waitlisted' as const, tierId, priceCents, priceLabel: label, charged: false as const,
    }));
    const registered = results.filter(row => row.result === 'registered').length;
    return {
      mode: 'live', enabled: true, eventId: event.id, name: event.name, tierId, persisted: true, charged: false,
      registered, waitlisted: results.length - registered, subtotalCents: 0, subtotalLabel: priceLabel(0), formData, results,
      confirmation: await signupEmailOf(pool, input.followUp, note, event.id, members),
    };
  }

  // Capacity → waitlist, walked in order: the first `remaining` members register,
  // the rest are waitlisted. A null capacity (open event) registers everyone.
  let remaining = spotsLeft(event);
  const full = isFull(event);
  const results: EventMemberOutcome[] = members.map(member => {
    let status: EventMemberOutcome['result'];
    if (full) {
      status = 'waitlisted';
    } else if (remaining == null) {
      status = 'registered';
    } else if (remaining > 0) {
      status = 'registered';
      remaining -= 1;
    } else {
      status = 'waitlisted';
    }
    return {
      memberId: member.id,
      memberName: memberName(member),
      result: status,
      tierId,
      priceCents,
      priceLabel: label,
      charged: false,
    };
  });

  const persisted = familyEventWriteEnabled(env);
  let confirmation: SignupEmail | undefined;
  if (persisted) {
    const { out: saved, note } = await saveEventSeats(pool, event.id, members, privateLesson, by, lessonOnline);
    for (const row of results) row.result = saved.get(row.memberId) || row.result;
    confirmation = await signupEmailOf(pool, input.followUp, note, event.id, members);
  }
  const registered = results.filter(r => r.result === 'registered').length;
  const subtotalCents = results.reduce((sum, r) => sum + r.priceCents, 0);

  return {
    mode: persisted ? 'live' : 'preview',
    enabled: eventRegistrationEnabled(env),
    eventId: event.id,
    name: event.name,
    tierId,
    persisted,
    charged: false,
    registered,
    waitlisted: results.length - registered,
    subtotalCents,
    subtotalLabel: priceLabel(subtotalCents),
    results,
    formData,
    ...(confirmation ? { confirmation } : {}),
  };
}

/** Send it now, or say what happened the first time when they pressed again and nobody new signed up. */
async function signupEmailOf(pool: SqlPool, followUp: CheckoutDeps['followUp'], note: string | null, eventId: string, members: FamilyMember[]): Promise<SignupEmail> {
  if (note || !receiptEmailsSending(followUp)) return emailSignup(pool, followUp, note);
  const rows = await pool.query(`select id::text as id from event_registrations where event_id = $1 and member_id = any($2::uuid[]) and status <> 'cancelled'`, [eventId, members.map(member => member.id)])
    .catch(() => ({ rows: [] }));
  return earlierSignupEmail(pool, followUp, rows.rows.map(row => String(row.id))).catch(() => ({ status: 'none' as const, to: [] }));
}

/** Writes free seats under a lock on the event, so the last spot goes to one family. */
async function saveEventSeats(pool: SqlPool, eventId: string, members: FamilyMember[], privateLesson: boolean, by: { email: string; followUp?: CheckoutDeps['followUp'] }, lessonOnline = false): Promise<{ out: Map<string, 'registered' | 'waitlisted'>; note: string | null }> {
  if (lessonOnline) await readScheduleNow(pool);
  return withTx(pool, async client => {
    let left = await lockEventForSignup(client, eventId, privateLesson);
    // A free lesson while the switch is on: still one student, and still nothing in its way.
    if (lessonOnline) {
      const mine = (await client.query(`select 1 from event_registrations where event_id = $1 and member_id = $2 and status = 'registered'`, [eventId, members[0].id])).rowCount;
      if (!mine) await assertLessonFree(client, eventId, chicagoToday());
      left = Math.min(left, 1);
    }
    const out = new Map<string, 'registered' | 'waitlisted'>();
    const added = [];
    for (const member of members) {
      const have = (await client.query(
        `select status from event_registrations where event_id = $1 and member_id = $2 and status <> 'cancelled' limit 1`,
        [eventId, member.id],
      )).rows[0];
      if (have) { out.set(member.id, have.status === 'waitlisted' ? 'waitlisted' : 'registered'); continue; }
      const status = left > 0 ? 'registered' : 'waitlisted';
      const row = await client.query(
        `insert into event_registrations (event_id, member_id, family_id, status) values ($1, $2, $3, $4) returning id`,
        [eventId, member.id, member.familyId, status],
      );
      added.push({ id: String(row.rows[0]?.id), status });
      if (status === 'registered') {
        left -= 1;
        await client.query(`update events set registered = coalesce(registered, 0) + 1 where id = $1`, [eventId]);
      }
      out.set(member.id, status);
    }
    return { out, note: await noteSignup(client, by.followUp, { eventId, saved: added, email: by.email }) };
  });
}

function iso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  const text = String(value);
  return text || null;
}

function dayOf(value: unknown): string | null {
  const text = iso(value);
  return text ? text.slice(0, 10) : null;
}

function isUpcoming(when: string | null, today: string): boolean {
  if (!when) return true;
  return when.slice(0, 10) >= today;
}

const FAMILY_EVENT_PARTY_TYPES = new Set(['party', 'birthday', 'birthday_party']);
const FAMILY_EVENT_PRIVATE_TYPES = new Set(['private', 'private_lesson', 'private-lesson', 'semi_private', 'semi-private']);

function familyEventTypeKey(value: unknown): string {
  return String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
}

/** Birthday parties and private lessons stay off the member Events tab. */
export function isFamilyPortalExcludedEvent(row: { event_type?: unknown; name?: unknown }): boolean {
  const type = familyEventTypeKey(row.event_type);
  if (FAMILY_EVENT_PARTY_TYPES.has(type) || FAMILY_EVENT_PRIVATE_TYPES.has(type)) return true;
  const name = String(row.name || '').toLowerCase();
  if (name.includes('private lesson')) return true;
  if (name.includes('birthday')) return true;
  return false;
}

function familyEventStillOpen(row: { starts_on?: unknown; ends_on?: unknown }, today: string): boolean {
  const lastDay = dayOf(row.ends_on) || dayOf(row.starts_on);
  return isUpcoming(lastDay, today);
}

function familyPortalEventRow(row: Record<string, unknown>, today: string): boolean {
  if (row.published !== true) return false;
  if (row.hidden_from_students === true) return false;
  if (row.cancelled_at != null && String(row.cancelled_at) !== '') return false;
  if (isFamilyPortalExcludedEvent(row)) return false;
  return familyEventStillOpen(row, today);
}

/** Spots held while someone finds out if this family's payment went through. */
async function paymentsBeingChecked(pool: SqlPool, familyIds: string[], members: FamilyMember[], today: string) {
  const keys = (await pool.query(
    `select claim_key from event_orders where family_id = any($1::uuid[]) and status = 'checking' order by created_at limit 20`, [familyIds])).rows;
  const out = [];
  for (const { claim_key } of keys) {
    const order = await readEventOrder(pool, String(claim_key));
    if (order?.status !== 'checking' || !isUpcoming(order.quote.startsOn, today)) continue;
    for (const person of order.attendees) {
      const member = members.find(row => row.id === person.memberId);
      if (!member) continue;
      out.push({
        kind: 'event' as const, id: `${order.id}:${member.id}`, eventId: order.eventId, memberId: member.id, memberName: memberName(member),
        title: order.quote.eventName, startsOn: order.quote.startsOn, startTime: order.quote.startTime, locationId: order.locationId,
        status: 'checking' as const, canCancel: false as const, paid: null,
      });
    }
  }
  return out;
}

export async function listFamilyReservations(
  pool: SqlPool,
  actor: Actor | null,
  now = new Date(),
): Promise<Record<string, unknown>> {
  const family = requireFamilyActor(actor);
  const members = await loadHouseholdMembers(pool, family);
  const ids = members.map(m => m.id);
  const today = chicagoToday(now);
  const empty = {
    upcoming: { bookings: [] as unknown[], events: [] as unknown[] },
    past: { bookings: [] as unknown[], events: [] as unknown[] },
    charges: false as const,
  };
  if (!ids.length) return empty;

  const bookingRows = await pool.query(
    `select b.id, b.session_id, b.member_id, b.status, b.source,
            s.title, s.starts_at, s.ends_at, s.location_id,
            b.cancelled_with_class is not null as class_canceled, s.cancel_reason,
            m.first_name, m.last_name, b.auto_checkin_note is not null as refused,
            (exists (select 1 from checkins c where c.member_id = b.member_id and c.class_session_id = b.session_id)
              or exists (select 1 from attendance a where a.member_id = b.member_id and a.session_id = b.session_id and a.status in ('present', 'late'))) as checked_in
       from bookings b
       join class_sessions s on s.id = b.session_id
       join members m on m.id = b.member_id
      where b.member_id = any($1::uuid[])
        and b.status in ('booked', 'waitlist', 'cancelled', 'late_cancel', 'no_show')
      order by s.starts_at, b.id`,
    [ids],
  );
  const checking = await paymentsBeingChecked(pool, family.familyIds, members, today);
  const eventRows = await pool.query(
    `select r.id, r.event_id, r.member_id, r.status, r.source, r.order_id, r.payment_status, r.amount_paid_cents,
            o.total_cents as order_total, o.seats, o.payer_guardian_id::text as payer_id, m.family_id::text as family_id, ${ORDER_MONEY_BACK},
            o.method_label, o.invoice_number, coalesce(e.starts_on, e.ends_on)::text > $2 as before_day, e.instructor_id, e.cancelled_at is not null as event_canceled,
            e.name, e.starts_on, e.ends_on, e.start_time, e.end_time, e.location_id,
            m.first_name, m.last_name
       from event_registrations r
       join events e on e.id = r.event_id
       join members m on m.id = r.member_id
       left join event_orders o on o.id = r.order_id
      where r.member_id = any($1::uuid[])
        and r.status in ('registered', 'waitlisted', 'cancelled')
      order by e.starts_on nulls last, r.id`,
    [ids, today],
  );

  const lessonsOn = await lessonsOnline(pool);
  // Staff looking at this family without payments at one of its schools see the sign-ups, not what was paid.
  const hideMoney = family.viewAs?.hideMoney === true;
  const desk = await deskEventPayments(pool as unknown as Queryable, eventRows.rows.filter(row => row.order_id == null).map(row => String(row.id)));
  const scopes = await payersOf(pool as unknown as Queryable, family, [...new Set(eventRows.rows.flatMap(row => (row.family_id == null ? [] : [String(row.family_id)])))]);
  // With two payers, the parent who did not pay sees that the student is signed up, and nothing about the payment.
  const theirs = (row: Record<string, unknown>, payerId: string | null) => {
    const scope = scopes.get(String(row.family_id));
    return !scope || mayShowBought(scope, payerId);
  };
  const deskPaid = (row: Record<string, unknown>) => {
    const pay = desk.get(String(row.id));
    return !pay || !theirs(row, pay.payerGuardianId) ? null : {
      amountCents: pay.totalCents, methodLabel: pay.methodLabel, invoiceNumber: pay.invoiceNumber,
      payment: { totalCents: pay.totalCents, refundedCents: pay.refundedCents, returnedCents: pay.returnedCents, disputedCents: pay.disputedCents, people: 1 },
    };
  };
  const entries = await familyEntries(pool, eventRows.rows.map(row => String(row.id)), hideMoney);
  const tournamentOf = (row: Record<string, unknown>) => {
    const found = entries.get(String(row.id));
    if (!found) return {};
    const { paidOn, ...entry } = found;
    // The second date of a package has no payment of its own. Whose it is stands on the first one.
    const paid = (paidOn && eventRows.rows.find(one => String(one.id) === paidOn)) || row;
    const pay = desk.get(String(paid.id));
    const other = (paid.order_id != null || pay) && !theirs(paid, pay ? pay.payerGuardianId : paid.payer_id == null ? null : String(paid.payer_id));
    return { tournament: other ? { ...entry, totalCents: null, keepCents: 0, keepName: null, paidWithPackage: false } : entry };
  };
  const bookings = bookingRows.rows.map(row => {
    const startsAt = iso(row.starts_at);
    const status = String(row.status || '');
    return {
      kind: 'class' as const,
      id: String(row.id),
      sessionId: String(row.session_id),
      memberId: String(row.member_id),
      memberName: `${row.first_name || ''} ${row.last_name || ''}`.trim(),
      title: String(row.title || ''),
      startsAt,
      endsAt: iso(row.ends_at),
      locationId: String(row.location_id || ''),
      status,
      waitlisted: status === 'waitlist',
      confirmed: status === 'booked',
      checkedIn: row.checked_in === true && status === 'booked',
      // Class started and the school could not check the student in. Staff see why.
      notCheckedIn: row.refused === true && row.checked_in !== true && status === 'booked',
      source: row.source == null ? null : String(row.source),
      classCanceled: row.class_canceled === true,
      cancelReason: row.class_canceled === true ? String(row.cancel_reason || '') : '',
      when: isUpcoming(startsAt, today) ? 'upcoming' : 'past',
    };
  });
  const events = eventRows.rows.map(row => {
    const startsOn = dayOf(row.starts_on);
    const status = String(row.status || '');
    return {
      kind: 'event' as const,
      id: String(row.id),
      eventId: String(row.event_id),
      memberId: String(row.member_id),
      memberName: `${row.first_name || ''} ${row.last_name || ''}`.trim(),
      title: String(row.name || ''),
      startsOn,
      endsOn: dayOf(row.ends_on),
      startTime: row.start_time == null ? null : String(row.start_time),
      endTime: row.end_time == null ? null : String(row.end_time),
      locationId: row.location_id == null ? null : String(row.location_id),
      status,
      waitlisted: status === 'waitlisted',
      confirmed: status === 'registered',
      source: row.source == null ? null : String(row.source),
      // Only what was paid here. An amount copied from the old system is not shown to a family.
      paid: hideMoney ? null : row.order_id != null && row.payment_status === 'paid'
        ? !theirs(row, row.payer_id == null ? null : String(row.payer_id)) ? null : {
          amountCents: Number(row.amount_paid_cents) || 0, methodLabel: String(row.method_label || ''), invoiceNumber: String(row.invoice_number || ''),
          // The whole payment, which can cover more than one student. What went back comes off all of it.
          payment: {
            totalCents: Number(row.order_total) || 0, refundedCents: Number(row.refunded) || 0, returnedCents: Number(row.returned) || 0,
            disputedCents: Number(row.disputed) || 0, people: Number(row.seats) || 1,
          },
        }
        : deskPaid(row),
      /** In a tournament: the events this student competes in, and the other date of a package. */
      ...tournamentOf(row),
      /** The school called the whole event off. */
      eventCanceled: row.event_canceled === true,
      // The same rule cancelFamilyRegistration enforces.
      canCancel: row.source == null && row.event_canceled !== true && status !== 'cancelled' && row.before_day !== false && !isPrivateLessonRow({ instructor_id: row.instructor_id, name: row.name }),
      // A private lesson the family can cancel or move in the app. The page asks what the rule allows when it is opened.
      ...(lessonsOn && row.source == null && status === 'registered' && isPrivateLessonRow({ instructor_id: row.instructor_id, name: row.name }) ? { lessonOnline: true } : {}),
      when: isUpcoming(startsOn, today) ? 'upcoming' : 'past',
    };
  });

  return {
    upcoming: {
      bookings: bookings.filter(row => row.when === 'upcoming' && row.status !== 'cancelled'),
      events: events.filter(row => row.when === 'upcoming' && row.status !== 'cancelled' && !row.eventCanceled),
      // Not on the roster yet, so these are never mixed in with the sign-ups.
      checking,
      // Private lessons the school canceled while the family still has to choose a refund or another time.
      ...(lessonsOn ? { lessonChoices: events.filter(row => 'lessonOnline' in row && row.eventCanceled) } : {}),
    },
    past: {
      bookings: bookings.filter(row => row.when === 'past' || row.status === 'cancelled'),
      events: events.filter(row => row.when === 'past' || row.status === 'cancelled' || row.eventCanceled),
    },
    charges: false as const,
  };
}

/** Whether one student can book one class. `left` is null when there is no limit on it. Classes with the same `pool` share one limit. */
export type FamilyClassAccess = { memberId: string; allowed: boolean; reason: string; message: string; left: number | null; pool: string | null };

/** For each class at a school that limits classes: which students can book it, and why not. */
async function familyClassLimits(
  db: Sql, sessions: { id: string; locationId: string; templateId?: string | null; title?: string | null }[], members: FamilyMember[], now: Date, you: string | null,
): Promise<{ weeks: StudentWeek[]; access: Map<string, FamilyClassAccess[]> } | null> {
  const classes = await loadClasses(db, sessions.filter(row => isLvlupSchool(row.locationId)).map(row => row.id));
  if (!classes.size) return null;
  const schools = new Set([...classes.values()].map(cls => cls.locationId));
  const grants = await loadMemberGrants(db, members.map(member => member.id));
  const mine = members.filter(member => schools.has(String(member.locationId)) || grants.some(grant => grant.memberId === member.id && schools.has(grant.locationId)));
  const days = [...classes.values()].map(cls => cls.day).sort();
  const [from, to] = [days[0], days[days.length - 1]];
  const students = await loadStudents(db, mine.map(member => member.id), from, to);
  const sessionById = new Map(sessions.map(row => [row.id, row]));
  const access = new Map([...classes.values()].map(cls => [cls.id, mine.filter(member => students.has(member.id) && memberMaySeeGrantedClass(member, { location_id: cls.locationId, title: cls.title, template_id: sessionById.get(cls.id)?.templateId, id: cls.id }, grants)).map(member => {
    const student = students.get(member.id)!;
    const verdict = decide(student, cls);
    return {
      memberId: member.id, allowed: !verdict.rule, reason: verdict.rule, message: familyWords(student, cls, verdict, you === member.id, now),
      left: verdict.limit === null ? null : Math.max(0, verdict.limit - verdict.used), pool: verdict.pool,
    };
  })]));
  const weeks: StudentWeek[] = [];
  for (let monday = mondayOf(from); monday <= to; monday = addDays(monday, 7)) {
    for (const student of students.values()) weeks.push(studentWeek(student, monday, chicagoToday(now)));
  }
  return { weeks, access };
}

export async function listFamilySchedule(
  pool: SqlPool,
  actor: Actor | null,
  search: URLSearchParams,
  now = new Date(),
): Promise<Record<string, unknown>> {
  const family = requireFamilyActor(actor);
  const household = await loadHouseholdMembers(pool, family);
  const members = scopeHouseholdMembers(household, search.get('memberId'));
  const grants = await loadMemberGrants(pool, members.map(m => m.id));
  const schools = [...new Set([...members.map(m => m.locationId).filter(Boolean), ...grantSchools(grants)])];
  const today = chicagoToday(now);
  const from = search.get('from') || today;
  const to = search.get('to') || today;
  if (!schools.length) return { from, to, sessions: [], canceled: [], charges: false };
  const rows = await pool.query(
    `select s.id, s.location_id, s.template_id, s.title, s.starts_at, s.ends_at, s.capacity, s.waitlist_capacity, s.status, s.program,
            s.cancel_reason, coalesce(s.substitute_instructor, t.instructor) as instructor,
            (select count(*)::int from bookings b where b.session_id = s.id and b.status = 'booked') as booked_count,
            (select count(*)::int from bookings b where b.session_id = s.id and b.status = 'waitlist') as waitlist_count
       from class_sessions s
       left join class_templates t on t.id = s.template_id
      where s.location_id = any($1::text[])
        and (s.status = 'scheduled' or (s.cancelled_at is not null and s.cancel_reason is distinct from 'No longer on the schedule'))
        and (s.starts_at at time zone 'America/Chicago')::date between $2::date and $3::date
        -- A free first class is for a new student, so a member does not see one.
        and not (s.trial_open and s.location_id = any($4::text[]))
      order by s.starts_at, s.title`,
    [schools, from, to, FIRST_CLASS_SCHOOLS],
  );
  const limits = await familyClassLimits(pool, rows.rows.filter(row => row.status !== 'cancelled').map(row => ({ id: String(row.id), locationId: String(row.location_id), templateId: row.template_id == null ? null : String(row.template_id), title: String(row.title || '') })), members, now, selfOf(family));
  // Only a suggestion, so a problem with it never keeps the classes from loading.
  const usual = await usualClasses(pool, family, members.filter(member => memberIsLinked(member.status)), rows.rows,
    (memberId, sessionId) => limits?.access.get(sessionId)?.find(row => row.memberId === memberId)?.allowed !== false, now)
    .catch(error => { console.error(JSON.stringify({ event: 'usual_classes_failed', message: String(error?.message || error).slice(0, 200) })); return null; });
  return {
    from,
    to,
    // The classes each student usually comes to and has not booked yet. Nothing is booked until the family asks.
    ...(usual ? { usual } : {}),
    // How many classes each student has left, one row for each student and week. Only at schools that limit classes.
    ...(limits ? { classWeeks: limits.weeks } : {}),
    // Classes the school canceled, apart from the ones a family can book.
    canceled: rows.rows.filter(row => row.status === 'cancelled' && members.some(m => memberMaySeeGrantedClass(m, row, grants))).map(row => ({
      id: String(row.id), locationId: String(row.location_id), title: String(row.title || ''),
      startsAt: iso(row.starts_at), endsAt: iso(row.ends_at), reason: String(row.cancel_reason || ''),
    })),
    sessions: rows.rows.filter(row => row.status !== 'cancelled').flatMap(row => {
      const locationId = String(row.location_id);
      const eligibleMemberIds = members.filter(m => memberMaySeeGrantedClass(m, row, grants)).map(m => m.id);
      if (!eligibleMemberIds.length) return [];
      return [{
        id: String(row.id),
        locationId,
        title: String(row.title || ''),
        startsAt: iso(row.starts_at),
        endsAt: iso(row.ends_at),
        capacity: Number(row.capacity || 0),
        waitlistCapacity: Number(row.waitlist_capacity || 0),
        bookedCount: Number(row.booked_count || 0),
        waitlistCount: Number(row.waitlist_count || 0),
        status: String(row.status || ''),
        program: row.program == null ? null : String(row.program),
        instructor: row.instructor == null ? '' : String(row.instructor),
        eligibleMemberIds,
        ...(limits?.access.has(String(row.id)) ? { access: limits.access.get(String(row.id)) } : {}),
      }];
    }),
    charges: false as const,
  };
}

const ROSTER_HOME_SCHOOL_MESSAGE =
  'This class is at another school. Families can only see class rosters at their own school.';

const EVENT_ROSTER_HOME_SCHOOL_MESSAGE =
  'This event is only for members at that school.';

export type FamilyRosterStatus = 'booked' | 'checked_in' | 'waitlisted';

export type FamilyRosterAttendee = {
  displayName: string;
  status: FamilyRosterStatus;
  isOwnFamily: boolean;
};

/** Family sessions see "First L."; a missing last name stays the first name alone. */
export function familyRosterDisplayName(firstName: unknown, lastName: unknown): string {
  const first = String(firstName || '').trim();
  const last = String(lastName || '').trim();
  if (!first && !last) return 'Member';
  if (!last) return first;
  const initial = last.charAt(0).toUpperCase() + '.';
  return first ? first + ' ' + initial : initial;
}

export function staffRosterDisplayName(firstName: unknown, lastName: unknown): string {
  const first = String(firstName || '').trim();
  const last = String(lastName || '').trim();
  return [first, last].filter(Boolean).join(' ') || 'Member';
}

function rosterActor(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (actor.role === 'guardian' || actor.role === 'member' || actor.role === 'admin' || actor.role === 'staff') {
    return actor;
  }
  throw new CrmError(403, 'forbidden', 'Sign in required.');
}

function isStaffRosterActor(actor: Actor): boolean {
  return actor.role === 'admin' || actor.role === 'staff';
}

function publicRosterStatus(raw: unknown, checkedIn: boolean): FamilyRosterStatus | null {
  const status = String(raw || '');
  if (status === 'waitlist' || status === 'waitlisted') return 'waitlisted';
  if (status === 'checked_in' || (status === 'booked' && checkedIn)) return 'checked_in';
  if (status === 'booked') return 'booked';
  return null;
}

/**
 * Privacy-safe class roster for a signed-in family at the session's home school.
 * Staff see full names at their own schools, and 404 at another. Other families get 403.
 */
export async function getFamilySessionRoster(
  pool: SqlPool,
  actor: Actor | null,
  sessionIdRaw: string,
): Promise<Record<string, unknown>> {
  const caller = rosterActor(actor);
  const sessionId = assertUuid(sessionIdRaw);
  const session = await pool.query(
    `select id, location_id, title, starts_at, ends_at, capacity
       from class_sessions where id = $1`,
    [sessionId],
  );
  if (!session.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const row = session.rows[0];
  const locationId = String(row.location_id || '');
  const staff = isStaffRosterActor(caller);
  if (staff && !canSeeLocation(caller, locationId)) throw new CrmError(404, 'not_found', 'Not found.');

  let ownIds = new Set<string>();
  if (!staff) {
    const household = await loadHouseholdMembers(pool, caller);
    ownIds = new Set(household.map(member => member.id));
    const linked = household.filter(member => memberIsLinked(member.status));
    const homeSchools = new Set(linked.map(member => member.locationId).filter(Boolean));
    if (!homeSchools.has(locationId)) {
      const grants = await loadMemberGrants(pool, linked.map(member => member.id));
      const sessionFacts = await pool.query(
        `select id, location_id, template_id, title from class_sessions where id = $1`,
        [sessionId],
      );
      const facts = (sessionFacts.rows[0] || { location_id: locationId }) as GrantSession;
      if (!linked.some(member => memberMaySeeGrantedClass(member, facts, grants))) {
        throw new CrmError(403, 'wrong_school', ROSTER_HOME_SCHOOL_MESSAGE);
      }
    }
  }

  const bookings = await pool.query(
    `select b.member_id, b.status, b.created_at,
            m.first_name, m.last_name,
            (
              exists (
                select 1 from attendance a
                 where a.session_id = b.session_id
                   and a.member_id = b.member_id
                   and a.status in ('present', 'late')
              )
              or (
                b.status in ('booked', 'checked_in')
                and b.auto_checkin_note is null
                and exists (
                  select 1 from class_sessions s
                   where s.id = b.session_id
                     and s.status = 'scheduled'
                     and s.starts_at <= now()
                )
              )
            ) as checked_in
       from bookings b
       join members m on m.id = b.member_id
      where b.session_id = $1
        and b.member_id is not null
        and b.status in ('booked', 'checked_in', 'waitlist', 'waitlisted')
      order by b.created_at, b.id`,
    [sessionId],
  );

  const seated: Array<FamilyRosterAttendee & { sortName: string }> = [];
  const waiting: Array<FamilyRosterAttendee & { createdAt: string }> = [];
  for (const booking of bookings.rows) {
    const status = publicRosterStatus(booking.status, booking.checked_in === true);
    if (!status) continue;
    const displayName = staff
      ? staffRosterDisplayName(booking.first_name, booking.last_name)
      : familyRosterDisplayName(booking.first_name, booking.last_name);
    const attendee: FamilyRosterAttendee = {
      displayName,
      status,
      isOwnFamily: ownIds.has(String(booking.member_id)),
    };
    if (status === 'waitlisted') {
      waiting.push({ ...attendee, createdAt: iso(booking.created_at) || '' });
    } else {
      seated.push({ ...attendee, sortName: displayName.toLowerCase() });
    }
  }
  seated.sort((a, b) => a.sortName.localeCompare(b.sortName) || a.displayName.localeCompare(b.displayName));
  waiting.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  const attendees: FamilyRosterAttendee[] = [
    ...seated.map(({ displayName, status, isOwnFamily }) => ({ displayName, status, isOwnFamily })),
    ...waiting.map(({ displayName, status, isOwnFamily }) => ({ displayName, status, isOwnFamily })),
  ];
  const bookedCount = attendees.filter(item => item.status === 'booked' || item.status === 'checked_in').length;
  const waitlistCount = attendees.filter(item => item.status === 'waitlisted').length;
  const capacity = Number(row.capacity || 0);
  // Counts stay. A school that hides who booked shows a family only its own children.
  const namesHidden = !staff && !(await loadSchoolBookingSettings(pool, locationId)).membersSeeWhoBooked;
  return {
    sessionId: String(row.id),
    title: String(row.title || ''),
    startsAt: iso(row.starts_at),
    endsAt: iso(row.ends_at),
    locationId,
    capacity,
    bookedCount,
    spotsLeft: Math.max(0, capacity - bookedCount),
    waitlistCount,
    namesHidden,
    attendees: namesHidden ? attendees.filter(item => item.isOwnFamily) : attendees,
  };
}

export type FamilyEventRosterStatus = 'registered' | 'waitlisted' | 'cancelled';

export type FamilyEventRosterAttendee = {
  displayName: string;
  status: FamilyEventRosterStatus;
  own_family: boolean;
  rank_label: string | null;
};

export type StaffFamilyEventRosterAttendee = FamilyEventRosterAttendee & {
  kind: 'member' | 'lead';
  home_location_id: string | null;
};

function familyLeadDisplayName(record: EventRosterRecord): string {
  if (isWebsiteSignupPlaceholder(record.leadName) || isWebsiteSignupPlaceholder(record.name)) {
    return FAMILY_UNNAMED_GUEST;
  }
  const first = record.firstName || String(record.leadName || record.name || '').trim().split(/\s+/)[0] || '';
  const last = record.lastName || String(record.leadName || record.name || '').trim().split(/\s+/).slice(1).join(' ');
  if (!first && !last) return FAMILY_UNNAMED_GUEST;
  return familyRosterDisplayName(first, last);
}

function familyEventVisibleToHousehold(
  row: Record<string, unknown>,
  members: FamilyMember[],
  today: string,
): boolean {
  if (!familyPortalEventRow(row, today)) return false;
  return members.some(member => memberCanSeeEvent(member, row));
}

/**
 * Privacy-safe event roster for a signed-in family. Families see published events
 * their household can already open on GET /v1/family/events, with First L. names
 * and no ids. A school that hides who booked hides its events' names and its own
 * students' names. An event with no school follows the viewing family's school.
 * Staff see full names for an event at their own schools or one open to every school,
 * and 404 for another school's event.
 */
export async function getFamilyEventRoster(
  pool: SqlPool,
  actor: Actor | null,
  eventIdRaw: string,
  now = new Date(),
): Promise<Record<string, unknown>> {
  const caller = rosterActor(actor);
  const eventId = assertUuid(eventIdRaw);
  const found = await pool.query(
    `select id, name, brand, location_id, event_type, starts_on, ends_on,
            capacity, registered, published, all_schools, show_in_lvlup_member_portal,
            hidden_from_students, cancelled_at
       from events where id = $1 limit 1`,
    [eventId],
  );
  if (!found.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const row = found.rows[0] as Record<string, unknown>;
  const staff = isStaffRosterActor(caller);
  const today = chicagoToday(now);
  if (staff && row.location_id && !eventIsAllSchools(row) && !canSeeLocation(caller, String(row.location_id))) {
    throw new CrmError(404, 'not_found', 'Not found.');
  }

  let household: FamilyMember[] = [];
  let ownIds = new Set<string>();
  let ownFamilies = new Set<string>();
  if (!staff) {
    household = await loadHouseholdMembers(pool, caller);
    ownIds = new Set(household.map(member => member.id));
    ownFamilies = new Set(household.map(member => member.familyId).filter((id): id is string => Boolean(id)));
    if (!familyPortalEventRow(row, today)) {
      throw new CrmError(404, 'not_found', 'Not found.');
    }
    if (!familyEventVisibleToHousehold(row, household, today)) {
      throw new CrmError(403, 'wrong_school', EVENT_ROSTER_HOME_SCHOOL_MESSAGE);
    }
  }

  const records = await loadEventRosterRecords(pool, eventId);
  const eventSchools = row.location_id ? [String(row.location_id)] : household.map(member => member.locationId);
  const hiding = new Set<string>();
  if (!staff) {
    for (const school of new Set([...eventSchools, ...records.map(record => record.home_location_id || '')])) {
      if (school && !(await loadSchoolBookingSettings(pool, school)).membersSeeWhoBooked) hiding.add(school);
    }
  }
  const namesHidden = eventSchools.some(school => hiding.has(school));
  const attendees: Array<FamilyEventRosterAttendee | StaffFamilyEventRosterAttendee> = [];
  for (const record of records) {
    if (!staff && record.status === 'cancelled') continue;
    const own = Boolean(
      (record.memberId && ownIds.has(record.memberId))
      || (record.familyId && ownFamilies.has(record.familyId)),
    );
    if (staff) {
      attendees.push({
        displayName: record.kind === 'lead' ? staffLeadDisplayName(record.leadName || record.name) : record.name,
        status: record.status,
        own_family: own,
        rank_label: record.rank_label,
        kind: record.kind,
        home_location_id: record.home_location_id,
      });
    } else {
      if (!own && (namesHidden || hiding.has(record.home_location_id || ''))) continue;
      const displayName = record.kind === 'member'
        ? familyRosterDisplayName(record.firstName, record.lastName)
        : familyLeadDisplayName(record);
      attendees.push({
        displayName,
        status: record.status === 'waitlisted' ? 'waitlisted' : 'registered',
        own_family: own,
        rank_label: record.rank_label,
      });
    }
  }

  const registered = Number(row.registered || 0);
  const capacity = row.capacity == null || row.capacity === '' ? null : Number(row.capacity);
  const locationId = row.location_id == null || row.location_id === '' ? null : String(row.location_id);
  const spotsLeft = capacity == null || !Number.isFinite(capacity) ? null : Math.max(0, capacity - registered);
  return {
    eventId: String(row.id),
    title: String(row.name || ''),
    capacity: capacity != null && Number.isFinite(capacity) ? capacity : null,
    registered,
    spots_left: spotsLeft,
    spotsLeft,
    location_id: locationId,
    locationId,
    all_schools: eventIsAllSchools(row),
    allSchools: eventIsAllSchools(row),
    namesHidden,
    attendees,
  };
}

export async function listFamilyEvents(
  pool: SqlPool,
  actor: Actor | null,
  search: URLSearchParams = new URLSearchParams(),
  now = new Date(),
  env?: FamilyBookingEnv | null,
): Promise<Record<string, unknown>> {
  const family = requireFamilyActor(actor);
  const household = await loadHouseholdMembers(pool, family);
  const members = scopeHouseholdMembers(household, search.get('memberId'));
  const today = chicagoToday(now);
  const rows = await pool.query(
    `select id, slug, name, brand, location_id, event_type, starts_on, ends_on,
            start_time, end_time, description, capacity, registered,
            price_cents, member_price_cents, non_member_price_cents, published,
            all_schools, show_in_lvlup_member_portal, photo_url,
            hidden_from_students, cancelled_at, featured,
            registration_opens_on::text as registration_opens_on, registration_closes_on::text as registration_closes_on, ${OFFER_CENTS_SQL}, ${TOURNAMENT_SQL}
       from events
      where published = true
        and hidden_from_students is not true
        and cancelled_at is null
        and (coalesce(ends_on, starts_on) is null or coalesce(ends_on, starts_on) >= $1::date)
        and lower(coalesce(event_type, '')) not in ('party', 'birthday', 'birthday_party', 'private', 'private_lesson', 'private-lesson', 'semi_private', 'semi-private')
        and lower(coalesce(name, '')) not like '%private lesson%'
        and lower(coalesce(name, '')) not like '%birthday%'
      order by coalesce(featured, false) desc, starts_on nulls last, name`,
    [today],
  );
  const online = familyEventWriteEnabled(env) ? await schoolsTakingPayment(pool, env) : new Set<string>();
  const visible = rows.rows.filter(row =>
    familyPortalEventRow(row, today) && members.some(member => memberCanSeeEvent(member, row)),
  );
  const tiers = visible.length
    ? (await pool.query(
      `select event_id, id, name, amount_cents from event_price_tiers where active = true and event_id = any($1::uuid[]) order by sort, name`,
      [visible.map(row => row.id)])).rows
    : [];
  const selling = await goNinjaSelling(pool, visible);
  const paid = await familyPrepaid(pool, visible.filter(row => tournamentOf(row)).map(row => String(row.id)), members.map(member => member.id));
  if (paid.size) {
    // The same rule as saving them: a parent or guardian, or the student with this login.
    const guardians = await guardianFamilies(pool, family).catch(() => [] as string[]);
    const mayChoose = (id: string) => id === family.memberId || guardians.includes(String(members.find(member => member.id === id)?.familyId));
    for (const [id, rows] of paid) paid.set(id, rows.map(row => (mayChoose(row.memberId) ? row : { ...row, open: false, guardianOnly: true as const })));
  }
  return {
    events: visible.map(row => {
      const tournament = tournamentOf(row);
      const options = tournament ? [] : tiers.filter(tier => tier.event_id === row.id).map(tier => ({ id: String(tier.id), name: String(tier.name || ''), amountCents: Number(tier.amount_cents) || 0 }));
      const own = eventPrices(row);
      const from = withTournament({ memberPriceCents: own.member, nonMemberPriceCents: own.guest, tiers: [] }, tournament);
      const prices = { member: from.memberPriceCents, guest: from.nonMemberPriceCents };
      const costs = options.length ? options.some(option => option.amountCents > 0) : (prices.member ?? 0) > 0;
      const priceSet = options.length > 0 || prices.member != null;
      const closed = priceSet ? windowClosed({ opensOn: row.registration_opens_on, closesOn: row.registration_closes_on }, today) : null;
      const brand = row.brand === 'goninja' ? 'goninja' as const : 'lvlup' as const;
      const slug = row.slug == null ? null : String(row.slug);
      const description = row.description == null ? '' : String(row.description);
      const endsOn = dayOf(row.ends_on);
      return {
        id: String(row.id),
        slug,
        title: String(row.name || ''),
        name: String(row.name || ''),
        brand,
        locationId: row.location_id == null ? null : String(row.location_id),
        allSchools: eventIsAllSchools(row),
        eventType: String(row.event_type || 'other'),
        date: dayOf(row.starts_on),
        endDate: endsOn,
        endsOn,
        time: row.start_time == null ? null : String(row.start_time),
        endTime: row.end_time == null ? null : String(row.end_time),
        blurb: description,
        description,
        photoUrl: row.photo_url == null || String(row.photo_url) === '' ? null : String(row.photo_url),
        publicUrl: slug && !soldOnGoNinja(selling, row) ? publicEventUrl(brand, slug) : null,
        capacity: row.capacity == null ? null : Number(row.capacity),
        registered: Number(row.registered || 0),
        // Null when no price is set. That is not free: signing up is refused until staff set one.
        memberPriceCents: prices.member,
        nonMemberPriceCents: prices.guest,
        /** Null when families can sign up. Otherwise what to show in place of the button. */
        signupNote: soldOnGoNinja(selling, row) ? 'Book this one on goninja.net' : tournament?.rules.paidTo === 'ata' ? 'Register on the ATA site' : !priceSet ? OPENS_SOON
          : closed?.code === 'registration_not_open' ? `Registration opens ${dayLabel(row.registration_opens_on)}` : closed ? 'Registration is closed' : null,
        featured: row.featured === true,
        // Set for a tournament: the prices above are "from" prices, and the quote asks which events.
        ...(tournament ? { tournament: { open: tournament.open, payHost: tournament.rules.paidTo === 'host', ...(tournament.rules.paidTo === 'ata' ? { ataSite: true } : {}), ...(paid.has(String(row.id)) ? { prepaid: paid.get(String(row.id)) } : {}) } } : {}),
        // It costs money and the school takes payment here. The price is read again before anything
        // is charged. A free event is signed up for the usual way.
        payOnline: !soldOnGoNinja(selling, row) && (tournament
          ? tournament.open && tournament.rules.paidTo !== 'ata' && familyEventWriteEnabled(env) && (tournament.rules.paidTo === 'host' || online.has(row.location_id == null ? members[0]?.locationId ?? '' : String(row.location_id)))
          : costs && online.has(row.location_id == null ? members[0]?.locationId ?? '' : String(row.location_id))),
        tiers: options,
      };
    }),
    charges: false as const,
  };
}

export async function listFamilyPrivateLessons(
  pool: SqlPool,
  actor: Actor | null,
  now = new Date(),
  env?: FamilyBookingEnv | null,
): Promise<Record<string, unknown>> {
  const family = requireFamilyActor(actor);
  const members = await loadHouseholdMembers(pool, family);
  const memberIds = members.map(member => member.id);
  const today = chicagoToday(now);

  const instructorRows = await pool.query(
    `select id, slug, display_name, title, bio, photo_url, banner_accent,
            location_ids, default_price_cents, default_duration_min, sort_order
       from private_lesson_instructors
      where active = true
      order by sort_order, display_name`,
  );
  const slotRows = await pool.query(
    `select e.id, e.instructor_id, e.name, e.location_id, e.starts_on, e.start_time, e.end_time,
            e.capacity, e.registered, e.member_price_cents, e.price_cents, e.cancelled_at,
            i.default_duration_min, i.default_price_cents
       from events e
       left join private_lesson_instructors i on i.id = e.instructor_id
      where e.starts_on >= $1::date
        and e.cancelled_at is null
        and (e.instructor_id is not null or e.name ilike '%private lesson%')
        and e.name not ilike '%reserved for%'
      order by e.starts_on, e.start_time, e.name`,
    [today],
  );

  const registeredByEvent = new Map<string, Set<string>>();
  if (memberIds.length) {
    const regs = await pool.query(
      `select event_id, member_id
         from event_registrations
        where member_id = any($1::uuid[])
          and status <> 'cancelled'`,
      [memberIds],
    );
    for (const row of regs.rows) {
      const eventId = String(row.event_id);
      const set = registeredByEvent.get(eventId) || new Set<string>();
      set.add(String(row.member_id));
      registeredByEvent.set(eventId, set);
    }
  }

  // While the switch is on: a time that a class, an event, or another booked lesson is in the way of is not shown,
  // and neither is one that has started. A family's own booked lesson always is.
  const online = await lessonsOnline(pool);
  // Booking off: a time an instructor added while setting up is not shown yet, and each instructor is
  // shown as families saw them before the first change on My lessons. Both are empty once booking is on.
  const [setupOnly, kept] = online ? [new Set<string>(), new Map()] as const : [await setupOnlyTimes(pool), await familyViews(pool)] as const;
  for (const row of [...instructorRows.rows, ...slotRows.rows] as Array<Record<string, unknown>>) {
    const was = kept.get(String(row.instructor_id ?? row.id));
    if (was) Object.assign(row, 'display_name' in row ? was : { default_price_cents: was.default_price_cents, default_duration_min: was.default_duration_min });
  }
  const visibleRows = slotRows.rows.filter(row => !setupOnly.has(String(row.id)));
  const shownRows = online ? await openLessonRows(pool, slotRows.rows, registeredByEvent, now) : visibleRows;
  const paySchools = online && familyEventWriteEnabled(env) ? await schoolsTakingPayment(pool, env) : new Set<string>();
  const upcomingByInstructor = new Map<string, number>();
  const slots = shownRows.map(row => {
    const name = String(row.name || '');
    const locationId = row.location_id == null || row.location_id === '' ? null : String(row.location_id);
    const instructorId = row.instructor_id == null || row.instructor_id === '' ? null : String(row.instructor_id);
    if (instructorId) upcomingByInstructor.set(instructorId, (upcomingByInstructor.get(instructorId) || 0) + 1);
    const capacity = intOrNull(row.capacity);
    const registered = intOrNull(row.registered) ?? 0;
    const startTime = timeOf(row.start_time);
    const at = online ? lessonTimeOf(row) : null;
    const endTime = at ? clockText(at.end) : timeOf(row.end_time);
    const already = registeredByEvent.get(String(row.id));
    const price = intOrNull(row.member_price_cents) ?? intOrNull(row.price_cents) ?? intOrNull(row.default_price_cents);
    if (online) {
      // One student for each lesson, whatever the row's capacity says.
      const open = registered > 0 ? 0 : 1;
      return {
        id: String(row.id), instructorId, name, locationId, hostLocationId: hostLocationIdForSlot(name, locationId),
        startsOn: privateLessonDay(row.starts_on), startTime, endTime,
        durationMin: at ? at.end - at.start : minutesBetween(startTime, endTime) ?? intOrNull(row.default_duration_min) ?? 30,
        priceCents: price, capacity: 1, registered: Math.min(registered, 1), spotsLeft: open,
        alreadyRegistered: Boolean(already && already.size),
        // The app opens the pay page for these. Without it, a paid lesson is still "call the school".
        payOnline: open > 0 && price != null && price > 0 && paySchools.has(locationId || ''),
      };
    }
    return {
      id: String(row.id),
      instructorId,
      name,
      locationId,
      hostLocationId: hostLocationIdForSlot(name, locationId),
      startsOn: privateLessonDay(row.starts_on),
      startTime,
      endTime,
      durationMin: minutesBetween(startTime, endTime) ?? intOrNull(row.default_duration_min) ?? 30,
      priceCents: intOrNull(row.member_price_cents) ?? intOrNull(row.price_cents) ?? intOrNull(row.default_price_cents),
      capacity,
      registered,
      spotsLeft: capacity == null ? null : Math.max(0, capacity - registered),
      alreadyRegistered: Boolean(already && already.size),
    };
  });

  const instructors = instructorRows.rows.map(row => {
    const locationIds = Array.isArray(row.location_ids) ? row.location_ids.map(id => String(id)) : [];
    return {
      id: String(row.id),
      slug: String(row.slug || ''),
      displayName: String(row.display_name || ''),
      title: row.title == null || String(row.title) === '' ? null : String(row.title),
      bio: row.bio == null || String(row.bio) === '' ? null : String(row.bio),
      photoUrl: row.photo_url == null || String(row.photo_url) === '' ? null : String(row.photo_url),
      bannerAccent: row.banner_accent == null || String(row.banner_accent) === '' ? null : String(row.banner_accent),
      locationIds,
      defaultPriceCents: intOrNull(row.default_price_cents),
      defaultDurationMin: intOrNull(row.default_duration_min) ?? 30,
      upcomingSlotCount: upcomingByInstructor.get(String(row.id)) || 0,
    };
  // Somebody with no rate and no time coming up has nothing for a family to look at.
  }).filter(one => one.defaultPriceCents != null || one.upcomingSlotCount > 0);

  if (!online) return { instructors, slots, charges: false as const };
  const settings = await lessonSettings(pool);
  return { instructors, slots, online: true, rule: lessonRuleWords(settings), ...settings, charges: false as const };
}

/** The lesson rows a family may see while lessons are booked in the app. */
async function openLessonRows(pool: SqlPool, rows: Array<Record<string, any>>, mine: Map<string, Set<string>>, now: Date): Promise<Array<Record<string, any>>> {
  const times = rows.map(row => lessonTimeOf(row));
  const known = times.flatMap((time, index) => (time ? [{ time, index }] : []));
  const blocks = await findBlocks(pool, known.map(one => one.time), { today: chicagoToday(now) });
  const blocked = new Set(known.filter((_, at) => blocks[at].length).map(one => one.index));
  return rows.filter((row, index) => {
    if (mine.get(String(row.id))?.size) return true;
    const time = times[index];
    // No clock time: it cannot be checked, so it is not offered. Neither is a time another family has.
    return !!time && !blocked.has(index) && !(Number(row.registered) > 0) && lessonStart(time).getTime() > now.getTime();
  });
}

/** Optional ?memberId= must belong to the signed-in household. */
function scopeHouseholdMembers(household: FamilyMember[], memberId: string | null): FamilyMember[] {
  if (!memberId) return household;
  const id = assertUuid(memberId);
  const member = household.find(row => row.id === id);
  if (!member) throw new CrmError(404, 'not_found', 'Not found.');
  return [member];
}

// ---------------------------------------------------------------------------
// Dispatcher — authenticated family routes. Additive.
//   GET  /v1/family/reservations
//   GET  /v1/family/schedule
//   GET  /v1/family/schedule/:sessionId/roster
//   GET  /v1/family/events
//   GET  /v1/family/events/:eventId/roster
//   GET  /v1/family/private-lessons
//   POST /v1/family/class-bookings      { sessionId, memberIds }
//   POST /v1/family/event-registrations { eventId, memberIds, tier? }
// ---------------------------------------------------------------------------

export function isFamilyBookingPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'family') return false;
  if (method === 'GET' && parts.length === 5 && parts[2] === 'schedule' && parts[4] === 'roster') return true;
  if (method === 'GET' && parts.length === 5 && parts[2] === 'events' && parts[4] === 'roster') return true;
  if (parts.length === 4 && parts[2] === 'event-checkout') return method === 'GET' || (method === 'POST' && (parts[3] === 'quote' || parts[3] === 'pay'));
  if (parts.length === 5 && parts[2] === 'event-registrations' && parts[4] === 'cancel') return method === 'POST';
  if (isFamilyLessonPath(method, parts)) return true;
  if (parts.length !== 3) return false;
  if (method === 'GET') return parts[2] === 'reservations' || parts[2] === 'schedule' || parts[2] === 'events' || parts[2] === 'private-lessons';
  if (method !== 'POST') return false;
  return parts[2] === 'class-bookings' || parts[2] === 'event-registrations';
}

export async function handleFamilyBooking(input: {
  method: string;
  parts: string[];
  search?: URLSearchParams;
  body: Record<string, unknown>;
  actor: Actor | null;
  pool: SqlPool;
  env: FamilyBookingEnv;
  /** `notices` is set in tests, so no email leaves. */
  deps?: CheckoutDeps & { notices?: OutboundDeps };
}): Promise<{ status: number; body: unknown }> {
  const { method, parts, body, actor, pool, env, deps = {} } = input;
  const search = input.search || new URLSearchParams();
  try {
    if (parts[2] === 'event-checkout') {
      const family = requireFamilyActor(actor);
      if (method === 'GET') {
        return parts[3] === 'config' ? await familyPayConfig(pool, env, search.get('school') || '', deps) : await readFamilyOrder(pool, family, parts[3], deps);
      }
      const members = await resolveFamilySelection(pool, family, body.memberIds);
      const event = await loadPublicEventById(pool, String(body.eventId ?? ''));
      if (!event) throw new CrmError(404, 'not_found', 'Event not found.');
      return await handleFamilyCheckout({ action: parts[3] === 'pay' ? 'pay' : 'quote', actor: family, event, members, body, pool, env, deps });
    }
    if (parts[2] === 'event-registrations' && parts[4] === 'cancel') {
      const family = requireFamilyActor(actor);
      return await cancelFamilyRegistration(pool, family, (await loadHouseholdMembers(pool, family)).map(member => member.id), parts[3]);
    }
    if (isFamilyLessonPath(method, parts)) {
      const family = requireFamilyActor(actor);
      return await handleFamilyLessons({ method, parts, body, actor: family, members: await loadHouseholdMembers(pool, family), pool });
    }
    if (method === 'GET' && parts[2] === 'reservations') {
      return { status: 200, body: await listFamilyReservations(pool, actor) };
    }
    if (method === 'GET' && parts[2] === 'schedule' && parts[4] === 'roster') {
      return { status: 200, body: await getFamilySessionRoster(pool, actor, parts[3] || '') };
    }
    if (method === 'GET' && parts[2] === 'schedule') {
      return { status: 200, body: await listFamilySchedule(pool, actor, search) };
    }
    if (method === 'GET' && parts[2] === 'events' && parts[4] === 'roster') {
      return { status: 200, body: await getFamilyEventRoster(pool, actor, parts[3] || '') };
    }
    if (method === 'GET' && parts[2] === 'events') {
      return { status: 200, body: await listFamilyEvents(pool, actor, search, new Date(), env) };
    }
    if (method === 'GET' && parts[2] === 'private-lessons') {
      return { status: 200, body: await listFamilyPrivateLessons(pool, actor, new Date(), env) };
    }
    if (parts[2] === 'class-bookings') {
      const result = await bookFamilyForClass(pool, env, {
        actor,
        sessionId: body.sessionId ?? body.session_id,
        memberIds: body.memberIds ?? body.member_ids,
      });
      // "Email me when I book a class", for a sign-in that turned it on. The seats are saved by now.
      if (result.mode === 'live' && result.persisted) {
        await confirmOwnBookingQuietly(pool, env, { actor, sessionId: result.sessionId, results: result.results, ...(deps.notices ? { deps: deps.notices } : {}) });
      }
      return { status: 200, body: { booking: result, charges: false } };
    }
    const result = await registerFamilyForEvent(pool, env, {
      actor,
      eventId: body.eventId ?? body.event_id,
      memberIds: body.memberIds ?? body.member_ids ?? (body.memberId ? [body.memberId] : undefined),
      tier: body.tier ?? body.tierId ?? body.tier_id,
      formData: body.formData ?? body.form_data,
      waitlist: body.waitlist,
      followUp: deps.followUp,
    });
    return { status: 200, body: { registration: result, charges: false } };
  } catch (err) {
    rethrowDb(err);
  }
}
