/**
 * Staff said this student did not come to this class. That answer stands: a family cannot undo it by
 * booking the class again, and when staff book the student again a person does the check-in.
 */
import { CrmError } from './errors.ts';
import type { Sql } from './query.ts';

/** bookings.auto_checkin_note on a seat like that. The class does not count until a person checks the student in. */
export const BOOKED_AGAIN = 'booked_again';

export const MARKED_ABSENT = 'The school marked this student as not at this class, so it cannot be booked again. If that is a mistake, ask the front desk.';

/**
 * SQL: staff marked this booking "Did not come". It stays so when they then cancel the booking, so that the
 * missed class no longer uses up one of the week's classes (class-seats.ts, cancelMissed).
 */
export const DID_NOT_COME = (b: string) => `(${b}.status = 'no_show' or (${b}.status = 'cancelled' and ${b}.auto_checkin_at is not null and ${b}.auto_checkin_note is null))`;

export async function markedAbsent(db: Sql, sessionId: string, memberId: string): Promise<boolean> {
  return Boolean((await db.query(
    `select 1 from bookings b where b.session_id = $1 and b.member_id = $2 and ${DID_NOT_COME('b')} limit 1`, [sessionId, memberId],
  )).rowCount);
}

/** Ask with the class row locked, before the seat is saved. True means the check-in of this seat is left to staff. */
export async function bookedAgain(db: Sql, sessionId: string, memberId: string, family: boolean): Promise<boolean> {
  if (!await markedAbsent(db, sessionId, memberId)) return false;
  if (family) {
    throw new CrmError(409, 'marked_absent', MARKED_ABSENT);
  }
  return true;
}

export async function leaveCheckinToStaff(db: Sql, bookingId: string): Promise<void> {
  await db.query(`update bookings set auto_checkin_at = now(), auto_checkin_note = $2 where id = $1`, [bookingId, BOOKED_AGAIN]);
}
