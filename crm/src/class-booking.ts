/**
 * Books people into one class: every seat is saved, or none is. The class row is locked
 * first, so two desks cannot both take the last seat. A class credit is used in the same
 * transaction as the seat, so a refused booking never costs one. Nothing is charged.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { bookedAgain, leaveCheckinToStaff } from './booking-again.ts';
import { seatDecision } from './booking-capacity.ts';
import { assertClassAccess, classAccessFor } from './class-access.ts';
import { cancelMissed, fillClasses, lockForRoom, openSeats, settleWaitlist } from './class-seats.ts';
import { assertBookingWindow, assertCancelWindow, loadSchoolBookingSettings, sessionWindowFromRow } from './booking-settings.ts';
import { chicagoToday } from './dates.ts';
import { sessionSeatCapacity } from './eligibility.ts';
import { CrmError } from './errors.ts';
import { holdBlocksVisit, membershipFrozenOn, staffOverrideRequested } from './hold-gate.ts';
import { assertNotFirstClass } from './home-school.ts';
import { assertFamilyMayBookClass } from './location-grant.ts';
import { assertUuid, rethrowDb, withTx, type SqlPool } from './query.ts';
import { classBookingRules, enforceRegistration, type RegistrationBillingEnv } from './registration-eligibility.ts';
import { consumeSessionCredit, familyHasLocationAccess, promoteEarliestWaitlist, returnSessionCredits } from './schedule-booking.ts';
import { platformRoleOf } from './scope.ts';
import { waiverGate, type WaiverEnforcementEnv } from './waiver-enforcement.ts';

export async function bookMembersIntoClass(
  pool: SqlPool,
  actor: Actor,
  sessionId: string,
  body: Record<string, any>,
  env: WaiverEnforcementEnv & RegistrationBillingEnv,
  now: Date,
) {
  assertUuid(sessionId);
  const asked: unknown[] = Array.isArray(body.memberIds) && body.memberIds.length ? body.memberIds : body.memberId ? [body.memberId] : [];
  const memberIds = [...new Set(asked.map(id => assertUuid(String(id))))];
  if (!memberIds.length) throw new CrmError(400, 'bad_booking', 'Choose who to book.');
  const family = platformRoleOf(actor) === 'family';
  try {
    const movedUp = await settleWaitlist(pool, sessionId);
    return await withTx(pool, async client => {
      const found = await client.query(`select * from class_sessions where id = $1 for update`, [sessionId]);
      const session = found.rows[0];
      if (!session) throw new CrmError(404, 'not_found', 'Not found.');
      const school = String(session.location_id);
      if (!family && !canSeeLocation(actor, school)) throw new CrmError(404, 'not_found', 'Not found.');
      if (session.status !== 'scheduled') throw new CrmError(409, 'session_closed', 'That class is not open for booking.');
      assertNotFirstClass(actor, session);
      const settings = await loadSchoolBookingSettings(client, school);
      assertBookingWindow(settings, sessionWindowFromRow(session), now, actor);
      // Every person is checked before any seat is written, so a household with children at
      // two schools is refused as a whole.
      for (const memberId of memberIds) {
        const member = (await client.query(`select family_id, location_id from members where id = $1`, [memberId])).rows[0];
        if (!member) throw new CrmError(404, 'not_found', 'Not found.');
        if (family && !actor.familyIds.includes(member.family_id)) throw new CrmError(404, 'not_found', 'Not found.');
        if (actor.role === 'member' && actor.memberId !== memberId) throw new CrmError(404, 'not_found', 'Not found.');
        await assertFamilyMayBookClass(client, actor, memberId, member.location_id, session);
        if (!family && !await familyHasLocationAccess(client, memberId, school)) {
          throw new CrmError(403, 'no_location_access', 'That membership is not valid at this school.');
        }
      }
      const rules = await classBookingRules(client, env, school, settings);
      const on = chicagoToday(new Date(session.starts_at));
      const access = await classAccessFor(client, sessionId, memberIds, true);
      const results: Array<{ id: string; status: string }> = [];
      for (const memberId of memberIds) {
        const held = await client.query(
          `select id, status from bookings where session_id = $1 and member_id = $2 and status in ('booked', 'waitlist') limit 1`,
          [sessionId, memberId],
        );
        // They were waiting, and just got the seat that was open.
        if (movedUp.has(memberId)) { results.push({ id: movedUp.get(memberId)!, status: 'booked' }); continue; }
        const heldId = held.rowCount ? String(held.rows[0].id) : '';
        // Waiting, with a seat open: they get it, or read why their membership cannot.
        const takesSeat = access !== null && held.rows[0]?.status === 'waitlist' && await openSeats(client, sessionId) > 0;
        if (heldId && !takesSeat) {
          throw new CrmError(409, 'already_booked', held.rows[0].status === 'waitlist' ? 'Already on the waitlist for this class.' : 'Already booked in this class.');
        }
        const again = await bookedAgain(client, sessionId, memberId, family);
        if (holdBlocksVisit(await membershipFrozenOn(client, memberId, on, school), !family && staffOverrideRequested(body))) {
          throw new CrmError(409, 'membership_frozen', 'That membership is on hold and cannot book a class.');
        }
        const waiver = await waiverGate(client as SqlPool, env, memberId);
        if (waiver.enforced && !waiver.allow) {
          throw new CrmError(409, 'waiver_required', waiver.reason || 'A required waiver is not signed for this member.');
        }
        await enforceRegistration(client, {
          actor,
          memberId,
          locationId: school,
          targetKind: 'class',
          targetId: sessionId,
          overrideReason: body.overrideReason ?? body.override_reason,
          asOf: chicagoToday(now),
          ...rules,
        });
        await assertClassAccess(client, access, actor, memberId, body.accessReason, now);
        if (takesSeat) {
          await client.query(`update bookings set status = 'booked' where id = $1`, [heldId]);
          await consumeSessionCredit(client, memberId, on, heldId);
          if (again) await leaveCheckinToStaff(client, heldId);
          results.push({ id: heldId, status: 'booked' });
          continue;
        }
        const seats = (await client.query(
          `select count(*) filter (where status = 'booked')::int as booked, count(*) filter (where status = 'waitlist')::int as waiting
             from bookings where session_id = $1`,
          [sessionId],
        )).rows[0];
        const status = seatDecision({
          bookedCount: Number(seats.booked),
          capacity: sessionSeatCapacity(Number(session.capacity)),
          waitlistCount: Number(seats.waiting),
          waitlistCapacity: Number(session.waitlist_capacity),
        });
        if (status === 'full') throw new CrmError(409, 'full', 'That class is full.');
        const saved = await client.query(
          `insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, $3) returning id, status`,
          [sessionId, memberId, status],
        );
        if (status === 'booked') await consumeSessionCredit(client, memberId, on, String(saved.rows[0].id));
        if (again) await leaveCheckinToStaff(client, String(saved.rows[0].id));
        results.push({ id: String(saved.rows[0].id), status: String(saved.rows[0].status) });
      }
      return { status: 201, body: { bookings: results } };
    });
  } catch (err) {
    rethrowDb(err);
  }
}

/**
 * Cancels one seat. A family can cancel its own child, staff only at their school, and
 * nobody can cancel a seat the student already used. Before class starts the class credit
 * goes back and the next person on the waitlist gets the seat.
 *
 * Where classes are limited by membership, staff can also cancel a missed class, so that it no
 * longer uses up one of the week's classes. And a student who gets room in the week this way may
 * move up in another class where they wait.
 */
export async function cancelMemberBooking(pool: SqlPool, actor: Actor, bookingId: string, now: Date) {
  assertUuid(bookingId);
  const family = platformRoleOf(actor) === 'family';
  try {
    return await withTx(pool, async client => {
      const waits = await lockForRoom(client, { bookingIds: [bookingId] });
      // Class row first, then the booking: the order every other booking path locks in.
      const session = (await client.query(
        `select s.* from class_sessions s join bookings b on b.session_id = s.id where b.id = $1 for update of s`,
        [bookingId],
      )).rows[0];
      const booking = (await client.query(
        `select b.status, b.member_id, m.family_id,
                (exists (select 1 from attendance a where a.session_id = b.session_id and a.member_id = b.member_id and a.status = 'present')
                  or exists (select 1 from checkins c where c.class_session_id = b.session_id and c.member_id = b.member_id)) as attended
           from bookings b left join members m on m.id = b.member_id
          where b.id = $1 for update of b`,
        [bookingId],
      )).rows[0];
      if (!session || !booking) throw new CrmError(404, 'not_found', 'Not found.');
      const mine = family
        ? actor.familyIds.includes(booking.family_id) && (actor.role !== 'member' || actor.memberId === booking.member_id)
        : canSeeLocation(actor, String(session.location_id));
      if (!mine) throw new CrmError(404, 'not_found', 'Not found.');
      if (booking.attended) throw new CrmError(409, 'already_attended', 'This student was checked in to the class, so it cannot be canceled.');
      if (!family && (booking.status === 'released' || booking.status === 'no_show') && await cancelMissed(client, bookingId, String(session.id))) {
        await fillClasses(client, waits);
        return { status: 200, body: { cancelled: true, promotedBookingId: null } };
      }
      if (booking.status !== 'booked' && booking.status !== 'waitlist') {
        return { status: 200, body: { cancelled: true, promotedBookingId: null } };
      }
      assertCancelWindow(await loadSchoolBookingSettings(client, String(session.location_id)), sessionWindowFromRow(session), now, actor);
      await client.query(`update bookings set status = 'cancelled' where id = $1`, [bookingId]);
      let promoted = null;
      if (booking.status === 'booked' && new Date(session.starts_at) > now) {
        await returnSessionCredits(client, [bookingId]);
        if (session.status === 'scheduled') promoted = (await promoteEarliestWaitlist(client, String(session.id)))?.id || null;
      }
      if (booking.status === 'booked') await fillClasses(client, waits);
      return { status: 200, body: { cancelled: true, promotedBookingId: promoted } };
    });
  } catch (err) {
    rethrowDb(err);
  }
}
