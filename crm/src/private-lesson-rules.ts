/**
 * The rules of a private lesson a family books and pays for in the app.
 * Switch: crm_feature_flags.private_lessons_online, off. While it is off a paid lesson says "Call the school".
 *
 * The owner's rule for a family, with both numbers in private_lesson_settings:
 *   Cancel 12 hours or more before the lesson: a full refund.
 *   Cancel later, before it starts: no refund. The lesson can move one time, free, to another open
 *     time with the same instructor, at most 60 days after the lesson.
 *   The student does not come: no refund and no move.
 *   The instructor or the school cancels: the family chooses a full refund or another time.
 *   Staff can always refund or move, with the tools they already have on the sign-up.
 *
 * Nothing here charges or refunds. The payment is the event payment in event-checkout.ts.
 */
import { chicagoInstant, chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { isSetupOnlyTime } from './private-lesson-setup.ts';
import type { PublicEvent } from './events-public.ts';
import { featureOn } from './feature-flags.ts';
import { blockWords, clockText, findBlocks, lessonTimeOf, shortClock, type LessonTime } from './private-lesson-conflicts.ts';
import { isPrivateLessonRow, isReservedPrivateLesson } from './private-lessons.ts';
import type { Sql } from './query.ts';

export type LessonSettings = { refundHours: number; moveDays: number };
export const LESSON_DEFAULTS: LessonSettings = { refundHours: 12, moveDays: 60 };

export const lessonsOnline = (db: Sql): Promise<boolean> => featureOn(db, 'private_lessons_online');

/** The owner's two numbers. A database without the table has the defaults. */
export async function lessonSettings(db: Sql): Promise<LessonSettings> {
  try {
    const row = (await db.query(`select refund_hours, move_days from private_lesson_settings where id`)).rows[0];
    if (!row) return LESSON_DEFAULTS;
    return { refundHours: Number(row.refund_hours), moveDays: Number(row.move_days) };
  } catch {
    return LESSON_DEFAULTS;
  }
}

const hoursWords = (hours: number) => (hours === 1 ? '1 hour' : `${hours} hours`);

/** The rule a family reads before it pays, and again before it cancels. Short sentences, in order. */
export function lessonRuleWords(settings: LessonSettings): string[] {
  const { refundHours, moveDays } = settings;
  return [
    refundHours > 0
      ? `Cancel ${hoursWords(refundHours)} or more before the lesson and you get a full refund.`
      : 'Cancel any time before the lesson starts and you get a full refund.',
    ...(refundHours > 0 ? [
      `Cancel later than that and there is no refund. You can move the lesson one time, free, to another open time with the same instructor in the ${moveDays} days after it.`,
    ] : []),
    'If the student does not come, there is no refund and the lesson cannot be moved.',
    'If the instructor or the school cancels, you choose: a full refund or another time.',
  ];
}

export type LessonQuote = {
  instructorName: string | null;
  startsOn: string;
  startTime: string;
  endTime: string;
  /** "4:00 PM to 4:30 PM". */
  timeWords: string;
  hostLocationId: string | null;
  refundHours: number;
  moveDays: number;
  rule: string[];
};

const refuse = (code: string, message: string) => new CrmError(409, code, message);
const NOTHING = 'Nothing was charged.';

/** When the lesson starts, as a moment. */
export function lessonStart(time: Pick<LessonTime, 'day' | 'start'>): Date {
  return chicagoInstant(time.day, clockText(time.start));
}

export const lessonTimeWords = (time: Pick<LessonTime, 'start' | 'end'>) => `${shortClock(clockText(time.start))} to ${shortClock(clockText(time.end))}`;

/**
 * Asked before a price is shown and again before a card is charged. Null when the event is not a
 * private lesson. Throws "call the school" while the switch is off, the same answer as before.
 * The event that comes back has the lesson's price as its member price, so the event payment prices it.
 */
export async function lessonForCheckout(db: Sql, event: PublicEvent, students: number, now = new Date()): Promise<{ event: PublicEvent; lesson: LessonQuote } | null> {
  const row = (await db.query(
    `select e.id, e.name, e.instructor_id, e.location_id, e.starts_on::text as day, e.start_time, e.end_time, e.cancelled_at, e.registered,
            coalesce(e.member_price_cents, e.price_cents, i.default_price_cents) as lesson_price_cents,
            i.display_name, i.default_duration_min, i.active,
            greatest(coalesce(e.registered, 0),
              (select count(*) from event_registrations r where r.event_id = e.id and r.status = 'registered')
              + (select coalesce(sum(o.seats), 0) from event_orders o where o.event_id = e.id and o.status = 'checking')) as taken
       from events e left join private_lesson_instructors i on i.id = e.instructor_id
      where e.id = $1`, [event.id])).rows[0];
  if (!row || !isPrivateLessonRow(row as { instructor_id: unknown; name: unknown })) return null;
  // A time an instructor added while setting up is not there for families until booking in the app is on.
  if (await isSetupOnlyTime(db, String(row.id))) throw new CrmError(404, 'not_found', 'Event not found.');
  if (!(await lessonsOnline(db))) throw refuse('call_school', 'Call the school to sign up and pay for this event. Nothing was booked.');
  if (row.cancelled_at) throw refuse('cancelled', `That private lesson was canceled. ${NOTHING}`);
  if (isReservedPrivateLesson(row.name)) throw refuse('reserved', `That private lesson is reserved. ${NOTHING}`);
  if (row.instructor_id && row.active === false) throw refuse('lesson_blocked', `This time is not open any more. Choose another one. ${NOTHING}`);
  if (students !== 1) throw refuse('one_student', `A private lesson is for one student. Choose one student. ${NOTHING}`);
  const price = row.lesson_price_cents == null ? null : Number(row.lesson_price_cents);
  if (price == null || !Number.isFinite(price) || price < 0) throw refuse('price_not_set', 'The price of this lesson is not set. Call the school to book it. Nothing was booked.');
  const time = lessonTimeOf(row);
  if (!time) throw refuse('lesson_blocked', `This time cannot be booked online. Call the school to book it. ${NOTHING}`);
  if (lessonStart(time).getTime() <= now.getTime()) throw refuse('event_over', `This lesson time has passed. Choose another one. ${NOTHING}`);
  if (Number(row.taken) > 0) throw refuse('lesson_taken', `Someone already booked this time. Choose another one. ${NOTHING}`);
  const blocks = (await findBlocks(db, [time], { today: chicagoToday(now) }))[0];
  if (blocks.length) throw refuse('lesson_blocked', `This time is not open any more. Choose another one. ${NOTHING}`);
  const settings = await lessonSettings(db);
  return {
    // One student, one price, no price options, and never the waitlist.
    event: { ...event, memberPriceCents: price, tiers: [], capacity: 1, customFields: [] },
    lesson: {
      instructorName: row.display_name == null ? null : String(row.display_name),
      startsOn: time.day, startTime: clockText(time.start), endTime: clockText(time.end), timeWords: lessonTimeWords(time),
      hostLocationId: time.hostId, ...settings, rule: lessonRuleWords(settings),
    },
  };
}

export { blockWords };
