/**
 * The class reminder a sign-in asked for: one email the day before, for each booked student and class.
 *
 * The 5-minute timer calls it. It does nothing unless the message_choices switch is on and the owner
 * has scheduled sending on, and it reads those first. It only writes to a sign-in that turned
 * reminders on, never to a family that did not choose.
 *
 * It runs from 4 PM to 8 PM Chicago time and looks at tomorrow's classes. A class booked before 8 PM
 * still gets one. The booking is read again right before each email, so a canceled class or booking
 * is left out. The send log keeps it to one for each student, class, and address. The log is written after
 * the send, so two runs at the same moment also need the claim: only one of them can write that row. A run that died
 * gives its claim up after 15 minutes.
 */
import { SIDE_LOCATIONS } from './brand-side.ts';
import { addDays } from './billing.ts';
import { chicagoToday, chicagoWhen } from './dates.ts';
import { noticeDepsFor, sendMemberNotice, type NoticeEnv } from './member-notices.ts';
import { remindersSending } from './message-choices.ts';
import { recipientKey, outboundIdempotencyKey, type OutboundDeps } from './outbound.ts';
import { lookupParentByEmail } from './parent-identity.ts';
import { schoolName } from './payment-followup.ts';
import type { Sql } from './query.ts';

const FROM_HOUR = 16;
const TO_HOUR = 20;
/** At most this many in one run. The next one is 5 minutes later. */
const BATCH = 40;

type Row = Record<string, any>;

/** Pure, so the wording file and the tests show exactly what a family gets. */
export function reminderWords(input: { student: string; className: string; time: string; school: string; goninja: boolean }): { subject: string; text: string } {
  return {
    subject: `Tomorrow: ${input.student} has ${input.className} at ${input.time}`,
    text: [
      'Hi there,', '',
      `A quick reminder that ${input.student} has ${input.className} tomorrow at ${input.time} at ${input.school}.`, '',
      'Cannot make it? You can cancel in the app: https://lvlupma.com/members', '',
      'You asked for these reminders. To turn them off, open your profile in the app.', '',
      'Questions? Just reply to this email.', '', input.goninja ? 'Team Go Ninja' : 'Team LVLUP',
    ].join('\n'),
  };
}

const hourInChicago = (now: Date) => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hourCycle: 'h23' }).format(now));

export async function sendDayBeforeReminders(pool: Sql, env: NoticeEnv | undefined, input: { now?: Date; deps?: OutboundDeps } = {}): Promise<{ sent: number }> {
  const now = input.now ?? new Date();
  const hour = hourInChicago(now);
  if (hour < FROM_HOUR || hour >= TO_HOUR || !await remindersSending(pool, env)) return { sent: 0 };
  const tomorrow = addDays(chicagoToday(now), 1);
  const chosen = (await pool.query(`select email from message_choices where class_reminders order by email`)).rows.map(row => String(row.email));
  const deps = input.deps ?? noticeDepsFor(pool, env);
  await pool.query(`delete from class_reminder_claims where claimed_at < now() - interval '7 days'`);
  let sent = 0;
  let tried = 0;
  for (const email of chosen) {
    if (tried >= BATCH) break;
    // Who this sign-in may see is asked now, not when they chose. Somebody who was removed gets nothing.
    const match = await lookupParentByEmail(pool, email);
    if (!match) continue;
    const rows = (await pool.query(
      `select b.id::text as id, b.member_id::text as member_id, s.id::text as session_id, s.location_id, s.starts_at, s.title,
              coalesce(nullif(btrim(m.preferred_name), ''), m.first_name) as student
         from bookings b join class_sessions s on s.id = b.session_id join members m on m.id = b.member_id
        where b.kind = 'member' and b.status = 'booked' and s.status = 'scheduled' and (s.starts_at at time zone 'America/Chicago')::date = $1::date
          and ${match.role === 'guardian' ? 'm.family_id = any($2::uuid[])' : 'm.id = any($2::uuid[])'}
        order by s.starts_at, m.first_name, b.id`,
      [tomorrow, match.role === 'guardian' ? match.familyIds : match.memberId ? [match.memberId] : []],
    )).rows as Row[];
    for (const row of rows) {
      if (tried >= BATCH) break;
      const startsAt = new Date(row.starts_at).toISOString();
      const occurrence = `${row.session_id}:${startsAt}`;
      const mine = `${occurrence}:${recipientKey(email)}`;
      // The key without an address is the one staff use when they send reminders by hand to the paying parent.
      const done = (await pool.query(
        `select 1 from outbound_message_log where kind = 'class_reminder' and channel = 'email' and status in ('sent', 'suppressed', 'deferred')
            and (idempotency_key = $1 or (idempotency_key = $2 and lower(payload->>'to') = $3)) and now() is not null limit 1`,
        [outboundIdempotencyKey('class_reminder', row.member_id, mine), outboundIdempotencyKey('class_reminder', row.member_id, occurrence), email],
      )).rows[0];
      if (done) continue;
      const still = (await pool.query(
        `select 1 from bookings b join class_sessions s on s.id = b.session_id
          where b.id = $1 and b.status = 'booked' and s.status = 'scheduled' and s.starts_at = $2::timestamptz and now() is not null`, [row.id, startsAt],
      )).rows[0];
      if (!still) continue;
      tried += 1;
      if (!(await pool.query(`insert into class_reminder_claims (key) values ($1) on conflict (key) do update set claimed_at = now() where class_reminder_claims.claimed_at < now() - interval '15 minutes'`, [`${row.member_id}:${mine}`])).rowCount) continue;
      const text = reminderWords({
        student: String(row.student), className: String(row.title), time: chicagoWhen(row.starts_at).split(' at ')[1] || '', school: schoolName(String(row.location_id)),
        goninja: SIDE_LOCATIONS.goninja.includes(String(row.location_id)),
      });
      const notice = await sendMemberNotice(env, {
        template: 'class_reminder', channel: 'email', locationId: String(row.location_id), to: email, entityId: String(row.member_id), occurrence: mine,
        memberId: String(row.member_id), requiresAutomation: true, fields: {}, renderedOverride: { subject: text.subject, text: text.text, textBody: text.text }, sendOnce: true, now,
      }, deps);
      // One that did not go out may be tried again by the next run.
      if (['failed', 'dry_run', 'dropped', 'skipped'].includes(notice.status)) await pool.query(`delete from class_reminder_claims where key = $1`, [`${row.member_id}:${mine}`]);
      if (notice.sent) sent += 1;
    }
  }
  return { sent };
}
