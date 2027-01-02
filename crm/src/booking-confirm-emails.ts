/**
 * "Email me when I book a class": one email to the sign-in that just booked in the app, with a calendar file.
 *
 * Only for a sign-in that turned it on (message_choices.self_booking_emails, migration 318), and only while the
 * message_choices switch is on and EMAIL_DELIVERY_ENABLED is '1'. One press of "Book" is one email, also when it
 * books several children. A seat on the waitlist is said as that, and gets no calendar file. Nothing here emails
 * when a waitlist spot later becomes a seat.
 *
 * The email the school sends when the desk books for a family (schedule-booking.ts, booking_emails) is apart
 * from this and does not change.
 *
 * Staff who look at a family's page get none: the address must be a sign-in of that family, asked now.
 * The booking is saved before this runs. Nothing here can undo it, fail it, or hold its answer for long.
 */
import type { Actor } from './auth.ts';
import { SIDE_LOCATIONS } from './brand-side.ts';
import { calendarText } from './family-calendar.ts';
import { noticeDepsFor, sendMemberNotice, type NoticeEnv } from './member-notices.ts';
import { wantsSelfBookingEmails } from './message-choices.ts';
import { recipientKey, type OutboundDeps } from './outbound.ts';
import { lookupParentByEmail } from './parent-identity.ts';
import { fullSchoolName, schoolName } from './payment-followup.ts';
import type { Sql } from './query.ts';

type Row = Record<string, any>;
const lower = (value: unknown) => String(value ?? '').trim().toLowerCase();
const listed = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0] || '');
const chicago = (at: Date, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', ...options }).format(at).replace(/\u202f/g, ' ');

/** The booking's answer waits this long for the email at most. After that it goes back without it. */
export const CONFIRM_WAIT_MS = 4000;

export type ConfirmWords = {
  /** First names with a seat, and first names on the waitlist. */
  booked: string[];
  waiting: string[];
  className: string;
  startsAt: string;
  endsAt: string;
  school: string;
  goninja: boolean;
};

/** Pure, so the tests and the pictures show exactly what a family gets. */
export function confirmationWords(input: ConfirmWords): { subject: string; text: string } {
  const start = new Date(input.startsAt);
  const end = new Date(input.endsAt);
  const day = chicago(start, { weekday: 'long', month: 'long', day: 'numeric' });
  const shortDay = chicago(start, { weekday: 'short', month: 'short', day: 'numeric' });
  const clock = (at: Date) => chicago(at, { hour: 'numeric', minute: '2-digit' });
  const time = end > start ? `${clock(start)} to ${clock(end)}` : clock(start);
  const { booked, waiting, className } = input;
  const are = (names: string[]) => (names.length > 1 ? 'are' : 'is');
  const when = `${className}, ${shortDay} at ${clock(start)}`;
  const subject = booked.length && waiting.length ? `Booked: ${listed(booked)}. Waitlist: ${listed(waiting)}. ${when}`
    : booked.length ? `Booked: ${listed(booked)} in ${when}`
      : `On the waitlist: ${listed(waiting)} for ${when}`;
  return {
    subject,
    text: [
      'Hi there,', '',
      ...(booked.length ? [`${listed(booked)} ${are(booked)} booked for ${className}.`] : []),
      ...(waiting.length ? [`${listed(waiting)} ${are(waiting)} on the waitlist for ${booked.length ? 'the same class' : className}. That is not a seat yet.`] : []),
      '',
      `Class: ${className}`, `Day: ${day}`, `Time: ${time}`, `School: ${input.school}`, '',
      ...(booked.length ? ['The calendar file with this email puts the class in your calendar.', ''] : []),
      ...(waiting.length ? ['If a seat opens, the next student on the waitlist gets it and the app shows the class as booked. We do not send an email about that.', ''] : []),
      'Cannot make it? You can cancel in the app: https://lvlupma.com/members', '',
      'You asked for an email each time you book. To turn it off, open your profile in the app.', '',
      'Questions? Just reply to this email.', '', input.goninja ? 'Team Go Ninja' : 'Team LVLUP',
    ].join('\n'),
  };
}

export type OwnBooking = { memberId: string; result: string; bookingId: string | null };
export type ConfirmInput = { actor: Actor | null; sessionId: string; results: OwnBooking[]; deps?: OutboundDeps; now?: Date };

/** Sends the one email, or says why not. It can throw: callers use `confirmOwnBookingQuietly`. */
export async function confirmOwnBooking(pool: Sql, env: NoticeEnv | undefined, input: ConfirmInput): Promise<{ sent: boolean; reason: string }> {
  const no = (reason: string) => ({ sent: false, reason });
  if (env?.EMAIL_DELIVERY_ENABLED !== '1') return no('delivery_off');
  const { actor } = input;
  const ids = input.results.filter(row => (row.result === 'booked' || row.result === 'waitlisted') && row.bookingId).map(row => String(row.bookingId));
  if (!actor || !ids.length) return no('nothing_booked');
  if (actor.viewAs) return no('staff_view');
  const email = lower(actor.email);
  if (!await wantsSelfBookingEmails(pool, email)) return no('not_chosen');
  // Who this address may see is asked now. Staff who opened a family's page are not a sign-in of that family.
  const match = await lookupParentByEmail(pool, email);
  if (!match) return no('not_their_family');
  // Read again, so a seat that was canceled in the same moment is left out.
  const rows = ((await pool.query(
    `select b.id::text as id, b.status, m.id::text as member_id, m.family_id::text as family_id,
            coalesce(nullif(btrim(m.preferred_name), ''), m.first_name) as student,
            s.location_id, s.title, s.starts_at, s.ends_at
       from bookings b join class_sessions s on s.id = b.session_id join members m on m.id = b.member_id
      where b.id = any($1::uuid[]) and b.session_id = $2 and b.kind = 'member' and b.status in ('booked', 'waitlist') and s.status = 'scheduled'
      order by m.first_name, b.id`,
    [ids, input.sessionId],
  )).rows as Row[]).filter(row => (match.role === 'guardian' ? match.familyIds.includes(String(row.family_id)) : match.memberId === String(row.member_id)));
  if (!rows.length) return no(ids.length ? 'not_their_family' : 'nothing_booked');
  const names = (status: string) => rows.filter(row => row.status === status).map(row => String(row.student));
  const school = String(rows[0].location_id);
  const startsAt = new Date(rows[0].starts_at).toISOString();
  const endsAt = new Date(rows[0].ends_at).toISOString();
  const title = String(rows[0].title || 'Class');
  const booked = names('booked');
  const words = confirmationWords({
    booked, waiting: names('waitlist'), className: title, startsAt, endsAt, school: fullSchoolName(school), goninja: SIDE_LOCATIONS.goninja.includes(school),
  });
  const file = booked.length ? calendarText([{
    uid: `class-${input.sessionId}`, title, names: booked, school: schoolName(school), start: startsAt, end: endsAt > startsAt ? endsAt : new Date(Date.parse(startsAt) + 45 * 60000).toISOString(), allDay: false,
  }], input.now ?? new Date(), false) : '';
  const notice = await sendMemberNotice(env, {
    template: 'booking_confirmation', channel: 'email', locationId: school, to: email, entityId: String(rows[0].id),
    // One for each press of "Book". A waitlist spot that this sign-in books into a seat later is a new one.
    occurrence: `self:${recipientKey(email)}:${rows.map(row => `${String(row.id).slice(0, 8)}${row.status === 'booked' ? 'b' : 'w'}`).join('.')}`,
    memberId: String(rows[0].member_id), fields: {}, sendOnce: true, ...(input.now ? { now: input.now } : {}),
    renderedOverride: {
      subject: words.subject, text: words.text, textBody: words.text,
      ...(file ? { attachments: [{ filename: 'class.ics', contentType: 'text/calendar', contentBase64: Buffer.from(file, 'utf8').toString('base64') }] } : {}),
    },
  }, input.deps ?? noticeDepsFor(pool, env));
  return { sent: notice.sent, reason: notice.sent ? 'sent' : notice.reason || notice.status };
}

/** The same, for the booking path: it never throws, and it gives up waiting after `waitMs`. */
export async function confirmOwnBookingQuietly(pool: Sql, env: NoticeEnv | undefined, input: ConfirmInput, waitMs = CONFIRM_WAIT_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      confirmOwnBooking(pool, env, input).catch(() => undefined),
      new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); }),
    ]);
  } catch { /* the booking is already saved */ } finally {
    clearTimeout(timer);
  }
}
