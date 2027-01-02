/**
 * Live booking & capacity enforcement (ops-booking).
 *
 * The class booking engine already exists — the shipped `bookings` and
 * `class_sessions` tables, the staff path (schedule-booking.ts
 * createStaffBookings), the family self-service preview path (platform-api.ts
 * POST /v1/sessions/:id/bookings), and promoteEarliestWaitlist. Both booking
 * paths decide a seat with a count-then-insert that is NOT atomic (two requests
 * for the last seat can both count capacity-1 and both insert), and neither
 * guards against a member booking the same session twice. This module is the
 * hardened, live-safe self-service path built ON that engine, not a rewrite of
 * it. It reuses the same `bookings` table, the same status vocabulary, and the
 * same promoteEarliestWaitlist, and adds exactly what live self-service needs:
 *
 *   * An ATOMIC last-seat guard. The booking opens a transaction and takes a row
 *     lock on the class_sessions row (`select ... for update`) before it counts
 *     seats, so two simultaneous bookings for the same session serialize: the
 *     second waits for the first to commit, then counts the updated seats. A full
 *     class rolls to the waitlist; a full waitlist is refused.
 *   * A DOUBLE-BOOK guard. Inside the same locked transaction it rejects a member
 *     who already holds an active (booked or waitlist) seat for the session, and
 *     the insert carries `on conflict ... do nothing` against the partial unique
 *     index (migration 042) as the race backstop.
 *   * SERVER-SIDE ownership. A self-serving family books only its own members
 *     (member.family_id must be on the actor, or the actor is that member), scoped
 *     exactly like the existing routes; staff/admin are school-scoped.
 *
 * Gated OFF behind BOOKING_ENABLED (default '0'). With the flag off both the book
 * and the cancel return a disabled response BEFORE any database work, so the path
 * is inert. Booking is attendance/scheduling only: it reserves (or waitlists) a
 * seat and NEVER charges. A paid drop-in or class-pack is out of scope here — if a
 * seat would imply a charge, this path stops at reserving the seat and leaves
 * payment to the separately gated charge path, which it never calls. Session
 * credits and plan booking limits remain the existing staff path's concern; this
 * path is seat capacity + waitlist + double-book + ownership only.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { bookedAgain, leaveCheckinToStaff } from './booking-again.ts';
import { platformRoleOf } from './scope.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { holdBlocksVisit, membershipFrozenOn, staffOverrideRequested } from './hold-gate.ts';
import { sessionSeatCapacity } from './eligibility.ts';
import { assertClassAccess, classAccessFor } from './class-access.ts';
import { cancelMissed, fillClasses, lockForRoom, openSeats, settleWaitlist } from './class-seats.ts';
import { familyHasLocationAccess, promoteEarliestWaitlist, returnSessionCredits } from './schedule-booking.ts';
import { assertNotFirstClass } from './home-school.ts';
import { assertFamilyMayBookClass } from './location-grant.ts';
import { waiverGate, type WaiverEnforcementEnv } from './waiver-enforcement.ts';
import { classBookingRules, enforceRegistration, type RegistrationBillingEnv } from './registration-eligibility.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import {
  assertBookingWindow,
  assertCancelWindow,
  loadSchoolBookingSettings,
  sessionWindowFromRow,
} from './booking-settings.ts';

export type BookingEnv = { BOOKING_ENABLED?: string } & RegistrationBillingEnv & WaiverEnforcementEnv;

/** The flag is on only for the exact string '1'. Any other value stays off. */
export function bookingEnabled(env: BookingEnv | undefined): boolean {
  return env?.BOOKING_ENABLED === '1';
}

/**
 * Self-service booking routes:
 *   POST /v1/class-bookings            — reserve a seat (or waitlist) for a member
 *   POST /v1/class-bookings/:id/cancel — release a seat and promote the waitlist
 * These are NEW, hardened paths. The preview platform-api booking routes are left
 * untouched; this is the one that is safe to enable live.
 */
export function isBookingPath(method: string, parts: string[]): boolean {
  if (method !== 'POST' || parts[0] !== 'v1' || parts[1] !== 'class-bookings') return false;
  if (parts.length === 2) return true;
  if (parts.length === 4 && parts[3] === 'cancel') return true;
  return false;
}

export type SeatCounts = {
  bookedCount: number;
  capacity: number;
  waitlistCount: number;
  waitlistCapacity: number;
};

/**
 * Pure capacity/waitlist decision (counts in, decision out — DB-free):
 *   'booked'   — a seat is open.
 *   'waitlist' — the class is full but the waitlist has room.
 *   'full'     — the class and the waitlist are both full.
 * A non-positive capacity means the class takes no bookings, so the first booker
 * already overflows to the waitlist (or is full when there is no waitlist).
 */
export function seatDecision(counts: SeatCounts): 'booked' | 'waitlist' | 'full' {
  const capacity = Math.max(0, Math.floor(counts.capacity));
  const waitlistCapacity = Math.max(0, Math.floor(counts.waitlistCapacity));
  if (counts.bookedCount < capacity) return 'booked';
  if (counts.waitlistCount < waitlistCapacity) return 'waitlist';
  return 'full';
}

/**
 * Server-side ownership. A family actor (guardian or member) may book only its
 * own members; a member-role actor only itself. Staff/admin are school-scoped to
 * the session's location. Mismatches are a 404 for family (do not reveal another
 * family's member) and a 404 scope miss for staff, matching the existing routes.
 */
function assertMemberOwnership(actor: Actor, memberId: string, familyId: string | null, school: string) {
  if (platformRoleOf(actor) === 'family') {
    if (actor.role === 'member') {
      if (actor.memberId !== memberId) throw new CrmError(404, 'not_found', 'Not found.');
      return;
    }
    if (!familyId || !actor.familyIds.includes(familyId)) throw new CrmError(404, 'not_found', 'Not found.');
    return;
  }
  // Staff / admin: must be able to see the session's school.
  if (!canSeeLocation(actor, school)) throw new CrmError(404, 'not_found', 'Not found.');
}

function assertBookingOwnership(actor: Actor, row: { family_id: string | null; location_id: string; member_id: string | null }) {
  if (platformRoleOf(actor) === 'family') {
    if (actor.role === 'member') {
      if (!row.member_id || actor.memberId !== String(row.member_id)) throw new CrmError(404, 'not_found', 'Not found.');
      return;
    }
    if (!row.family_id || !actor.familyIds.includes(String(row.family_id))) throw new CrmError(404, 'not_found', 'Not found.');
    return;
  }
  if (!canSeeLocation(actor, String(row.location_id))) throw new CrmError(404, 'not_found', 'Not found.');
}

/**
 * Reserve a seat for a member, enforcing capacity and the waitlist atomically.
 * Returns { result: 'booked' | 'waitlist', ... }. A full class+waitlist is 409
 * 'full'; a member already holding an active seat is 409 'already_booked'.
 */
export async function bookClassSeat(pool: SqlPool, actor: Actor | null, body: Record<string, unknown>, env: BookingEnv) {
  // Flag-off path is inert: refuse before any database work, so nothing is read
  // or written and no seat is taken.
  if (!bookingEnabled(env)) {
    return { status: 503, body: { error: { code: 'booking_disabled', message: 'Booking is not enabled.' } } };
  }
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const sessionId = assertUuid(String(body.sessionId || body.session_id || ''));
  const memberId = assertUuid(String(body.memberId || body.member_id || ''));
  try {
    const movedUp = await settleWaitlist(pool, sessionId);
    return await withTx(pool, async (client: Sql) => {
      // Atomic last-seat guard: lock the session row so concurrent bookings on
      // the same session serialize. The second waiter blocks here until the first
      // transaction commits, then counts the already-updated seats. Without this
      // lock a plain count-then-insert lets two requests both see the last seat.
      const session = await client.query(
        `select id, location_id, capacity, waitlist_capacity, status, starts_at, ends_at,
                cancel_cutoff_min, book_close_min, book_open_hours, trial_open, template_id, title
         from class_sessions where id = $1 for update`,
        [sessionId],
      );
      if (!session.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
      const school = String(session.rows[0].location_id);
      if (session.rows[0].status !== 'scheduled') {
        throw new CrmError(409, 'session_closed', 'That class is not open for booking.');
      }
      assertNotFirstClass(actor, session.rows[0]);
      const bookingSettings = await loadSchoolBookingSettings(client, school);
      assertBookingWindow(bookingSettings, sessionWindowFromRow(session.rows[0]), new Date(), actor);

      const member = await client.query(`select id, family_id, location_id from members where id = $1`, [memberId]);
      if (!member.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
      const familyId = member.rows[0].family_id ? String(member.rows[0].family_id) : null;
      assertMemberOwnership(actor, memberId, familyId, school);
      // Family actors book only at this member's own school. A sibling's school
      // does not open that class. Staff still use the location-access grant.
      await assertFamilyMayBookClass(client, actor, memberId, member.rows[0].location_id, session.rows[0]);
      if (platformRoleOf(actor) !== 'family' && !await familyHasLocationAccess(client, memberId, school)) {
        throw new CrmError(403, 'no_location_access', 'That membership is not valid at this school.');
      }
      const answer = (result: string, id: string) => ({
        status: 201,
        body: {
          result,
          id,
          sessionId,
          memberId,
          locationId: school,
          // Scheduling only: a reserved or waitlisted seat never charges.
          charged: false,
          sent: false,
        },
      });
      // They were waiting, and just got the seat that was open.
      if (movedUp.has(memberId)) return answer('booked', movedUp.get(memberId)!);
      const sessionOn = chicagoToday(new Date(session.rows[0].starts_at));
      const frozen = await membershipFrozenOn(client, memberId, sessionOn, school);
      const staffVisit = platformRoleOf(actor) !== 'family';
      if (holdBlocksVisit(frozen, staffVisit && staffOverrideRequested(body))) {
        throw new CrmError(409, 'membership_frozen', 'That membership is on hold and cannot book a class.');
      }

      // Waiver enforcement gate — the same gate the door check-in uses, applied at
      // booking time. Inert and query-free while WAIVER_ENFORCEMENT_ENABLED is off
      // (the state this build ships in); when on, a member whose required membership
      // waiver is missing or needs a re-sign cannot reserve a seat. This does NOT
      // flip the flag or relax the waiver_signatures dry_run CHECK.
      const gate = await waiverGate(client as unknown as SqlPool, env, memberId);
      if (gate.enforced && !gate.allow) {
        throw new CrmError(409, 'waiver_required', gate.reason || 'A required waiver is not signed for this member.');
      }

      await enforceRegistration(client, {
        actor,
        memberId,
        locationId: school,
        targetKind: 'class',
        targetId: sessionId,
        overrideReason: body.overrideReason ?? body.override_reason,
        ...await classBookingRules(client, env, school, bookingSettings),
      });

      // Double-book guard, inside the locked transaction: a member already holding
      // an active (booked or waitlist) seat for this session is refused.
      const access = await classAccessFor(client, sessionId, [memberId], true);
      const held = await client.query(
        `select id, status from bookings where session_id = $1 and member_id = $2 and status in ('booked', 'waitlist') limit 1`,
        [sessionId, memberId],
      );
      const again = !held.rowCount || held.rows[0].status === 'waitlist' ? await bookedAgain(client, sessionId, memberId, !staffVisit) : false;
      if (held.rowCount) {
        const heldId = String(held.rows[0].id);
        // Waiting, with a seat open: they get it, or read why their membership cannot.
        if (access && held.rows[0].status === 'waitlist' && await openSeats(client, sessionId) > 0) {
          await assertClassAccess(client, access, actor, memberId, body.accessReason);
          await client.query(`update bookings set status = 'booked' where id = $1`, [heldId]);
          if (again) await leaveCheckinToStaff(client, heldId);
          return answer('booked', heldId);
        }
        throw new CrmError(409, 'already_booked', 'That member is already on this class.');
      }
      await assertClassAccess(client, access, actor, memberId, body.accessReason);

      const booked = await client.query(
        `select count(*)::int as n from bookings where session_id = $1 and status = 'booked'`,
        [sessionId],
      );
      const waiting = await client.query(
        `select count(*)::int as n from bookings where session_id = $1 and status = 'waitlist'`,
        [sessionId],
      );
      const decision = seatDecision({
        bookedCount: Number(booked.rows[0].n),
        capacity: sessionSeatCapacity(Number(session.rows[0].capacity)),
        waitlistCount: Number(waiting.rows[0].n),
        waitlistCapacity: Number(session.rows[0].waitlist_capacity),
      });
      if (decision === 'full') throw new CrmError(409, 'full', 'That class is full.');

      // The insert carries `on conflict ... do nothing` against the partial unique
      // index (migration 042) as the race backstop: if a concurrent booker got the
      // seat between the check above and here, the database admits only one active
      // seat for this member and this returns no row.
      const row = await client.query(
        `insert into bookings (session_id, kind, member_id, status)
         values ($1, 'member', $2, $3)
         on conflict (session_id, member_id) where member_id is not null and status in ('booked', 'waitlist')
         do nothing
         returning id, status`,
        [sessionId, memberId, decision],
      );
      if (!row.rowCount) {
        throw new CrmError(409, 'already_booked', 'That member is already on this class.');
      }
      if (again) await leaveCheckinToStaff(client, String(row.rows[0].id));
      return answer(String(row.rows[0].status), String(row.rows[0].id));
    });
  } catch (err) {
    rethrowDb(err);
  }
}

/**
 * Cancel a booking. Frees the seat and promotes the head of the waitlist when the
 * cancelled booking held a confirmed seat. Idempotent: cancelling a booking that
 * is already inactive is a no-op that reports cancelled with no promotion.
 */
export async function cancelClassSeat(pool: SqlPool, actor: Actor | null, body: Record<string, unknown>, env: BookingEnv) {
  if (!bookingEnabled(env)) {
    return { status: 503, body: { error: { code: 'booking_disabled', message: 'Booking is not enabled.' } } };
  }
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const bookingId = assertUuid(String(body.bookingId || body.booking_id || ''));
  try {
    return await withTx(pool, async (client: Sql) => {
      const waits = await lockForRoom(client, { bookingIds: [bookingId] });
      // Class row first, then the booking: the order every other booking path locks in.
      await client.query(`select id from class_sessions where id = (select session_id from bookings where id = $1) for update`, [bookingId]);
      // Lock the booking row so the cancel and the waitlist promotion cannot race
      // a second cancel on the same booking.
      const booking = await client.query(
        `select b.id, b.status, b.session_id, b.member_id, b.kind, m.family_id, s.location_id,
                s.starts_at, s.cancel_cutoff_min,
                (exists (select 1 from attendance a where a.session_id = b.session_id and a.member_id = b.member_id and a.status = 'present')
                  or exists (select 1 from checkins c where c.class_session_id = b.session_id and c.member_id = b.member_id)) as attended
         from bookings b
         join class_sessions s on s.id = b.session_id
         left join members m on m.id = b.member_id
         where b.id = $1 for update of b`,
        [bookingId],
      );
      if (!booking.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
      const found = booking.rows[0];
      assertBookingOwnership(actor, { family_id: found.family_id, location_id: found.location_id, member_id: found.member_id });

      const wasActive = found.status === 'booked' || found.status === 'waitlist';
      const wasBooked = found.status === 'booked';
      if (wasActive && found.attended === true) throw new CrmError(409, 'already_attended', 'This student was checked in to the class, so it cannot be canceled.');
      if (wasActive) {
        const bookingSettings = await loadSchoolBookingSettings(client, String(found.location_id));
        assertCancelWindow(bookingSettings, sessionWindowFromRow(found), new Date(), actor);
      }
      if (wasActive) {
        await client.query(`update bookings set status = 'cancelled' where id = $1 and status in ('booked', 'waitlist')`, [bookingId]);
      }
      let promoted: string | null = null;
      if (wasBooked && !(new Date(found.starts_at) <= new Date())) {
        // A confirmed seat opened up before class: promote the first waitlisted member.
        const seat = await promoteEarliestWaitlist(client, String(found.session_id));
        promoted = seat?.id || null;
        await returnSessionCredits(client, [bookingId]);
      }
      const missed = (found.status === 'released' || found.status === 'no_show') && platformRoleOf(actor) !== 'family';
      if (wasBooked || (missed && await cancelMissed(client, bookingId, String(found.session_id)))) await fillClasses(client, waits);
      return {
        status: 200,
        body: {
          cancelled: true,
          wasActive,
          sessionId: String(found.session_id),
          promotedBookingId: promoted,
          charged: false,
        },
      };
    });
  } catch (err) {
    rethrowDb(err);
  }
}
