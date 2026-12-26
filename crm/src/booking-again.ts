/**
 * Staff said this student did not come to this class. That answer stands: a family cannot undo it by
 * booking the class again, and when staff book the student again a person does the check-in.
 */
import { CrmError } from './errors.ts';
import type { Sql } from './query.ts';

/** bookings.auto_checkin_note on a seat like that. The class does not count until a person checks the student in. */
export const BOOKED_AGAIN = 'booked_again';

export const MARKED_ABSENT = 'The school marked this student as not at this class, so it cannot be booked again. If that is a mistake, ask the front desk.';

export async function markedAbsent(db: Sql, sessionId: string, memberId: string): Promise<boolean> {
  return Boolean((await db.query(
    `select 1 from bookings where session_id = $1 and member_id = $2 and status = 'no_show' limit 1`, [sessionId, memberId],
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
