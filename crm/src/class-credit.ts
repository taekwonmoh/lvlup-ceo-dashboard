/**
 * Class credit for attendance, testing eligibility, and member class history.
 *
 * A non-cancelled booking on a scheduled class that has already started counts
 * as attended. Historical attendance and check-in rows still count, and a
 * session that has both a booking and a check-in counts once. Future bookings,
 * waitlist seats, cancelled classes, and cancelled bookings do not count. Neither
 * does a booking the automatic check-in refused (a hold, an ended membership, a
 * missing waiver), until a person checks the student in.
 *
 * This module reads existing tables. It does not drop tables or delete rows.
 */
import type { Sql } from './query.ts';

export type ClassCreditEvent = {
  on: string;
  sessionId?: string | null;
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function dayOf(value: string): string {
  const day = String(value || '').slice(0, 10);
  return DAY.test(day) ? day : '';
}

function sessionOf(value: string | null | undefined): string {
  return String(value || '').trim();
}

/**
 * Count distinct class credits.
 * Session ids win. A date-only historical row is skipped when that same day
 * already has a session credit, so a door punch and a booking for that class
 * do not add two credits.
 */
export function uniqueClassCredits(events: ClassCreditEvent[]): number {
  const sessions = new Set<string>();
  const sessionDays = new Set<string>();
  const dayOnly = new Set<string>();
  for (const event of events || []) {
    const on = dayOf(event.on);
    if (!on) continue;
    const sessionId = sessionOf(event.sessionId);
    if (sessionId) {
      sessions.add(sessionId);
      sessionDays.add(on);
    } else {
      dayOnly.add(on);
    }
  }
  let extraDays = 0;
  for (const on of dayOnly) {
    if (!sessionDays.has(on)) extraDays += 1;
  }
  return sessions.size + extraDays;
}

function onOrAfter(column: string, sinceExpr: string | null, nullableSince: boolean): string {
  if (!sinceExpr) return '';
  if (nullableSince) return ` and (${sinceExpr} is null or ${column} >= ${sinceExpr})`;
  return ` and ${column} >= ${sinceExpr}`;
}

/** Scalar SQL that counts class credits for one member. */
export function classCreditCountSql(opts: {
  memberExpr: string;
  sinceExpr?: string | null;
  nullableSince?: boolean;
}): string {
  const member = opts.memberExpr;
  const since = opts.sinceExpr || null;
  const nullable = opts.nullableSince === true;
  const sessionDay = `(s.starts_at at time zone 'America/Chicago')::date`;
  const sessionDay2 = `(s2.starts_at at time zone 'America/Chicago')::date`;
  return `(
    (select count(distinct sess.s)::int from (
       select a.session_id as s
         from attendance a
        where a.member_id = ${member}
          and a.status in ('present', 'late')
          and a.session_id is not null
          ${onOrAfter('a.attended_on', since, nullable)}
       union
       select c.class_session_id
         from checkins c
        where c.member_id = ${member}
          and c.class_session_id is not null
          ${onOrAfter('c.checkin_on', since, nullable)}
       union
       select b.session_id
         from bookings b
         join class_sessions s on s.id = b.session_id
        where b.member_id = ${member}
          and b.status in ('booked', 'checked_in')
          and s.status = 'scheduled'
          and s.starts_at <= now()
          and coalesce(b.counts_toward_rank, true) = true
          and b.auto_checkin_note is null
          ${onOrAfter(sessionDay, since, nullable)}
     ) sess)
    +
    (select count(distinct days.d)::int from (
       select a.attended_on as d
         from attendance a
        where a.member_id = ${member}
          and a.status in ('present', 'late')
          and a.session_id is null
          ${onOrAfter('a.attended_on', since, nullable)}
       union
       select c.checkin_on
         from checkins c
        where c.member_id = ${member}
          and c.class_session_id is null
          ${onOrAfter('c.checkin_on', since, nullable)}
       union
       select ic.checkin_on
         from imported_checkins ic
        where ic.member_id = ${member}
          ${onOrAfter('ic.checkin_on', since, nullable)}
     ) days
     where not exists (
       select 1 from attendance a2
        where a2.member_id = ${member}
          and a2.status in ('present', 'late')
          and a2.session_id is not null
          and a2.attended_on = days.d
          ${onOrAfter('a2.attended_on', since, nullable)}
     )
     and not exists (
       select 1 from checkins c2
        where c2.member_id = ${member}
          and c2.class_session_id is not null
          and c2.checkin_on = days.d
          ${onOrAfter('c2.checkin_on', since, nullable)}
     )
     and not exists (
       select 1 from bookings b2
         join class_sessions s2 on s2.id = b2.session_id
        where b2.member_id = ${member}
          and b2.status in ('booked', 'checked_in')
          and s2.status = 'scheduled'
          and s2.starts_at <= now()
          and coalesce(b2.counts_toward_rank, true) = true
          and b2.auto_checkin_note is null
          and ${sessionDay2} = days.d
          ${onOrAfter(sessionDay2, since, nullable)}
     ))
  )`;
}

export async function countClassCredits(pool: Sql, memberId: string, sinceDay?: string | null): Promise<number> {
  const since = sinceDay && DAY.test(sinceDay) ? sinceDay : null;
  const sql = `select ${classCreditCountSql({
    memberExpr: '$1',
    sinceExpr: since ? '$2::date' : null,
  })}::int as n`;
  const params = since ? [memberId, since] : [memberId];
  const row = (await pool.query(sql, params)).rows[0];
  return Number(row?.n) || 0;
}

/** Black-belt progress: classes on or after the current rank start. */
export function blackBeltClassCountSql(): string {
  return classCreditCountSql({
    memberExpr: 'p.member_id',
    sinceExpr: 'p.rank_start_on',
    nullableSince: true,
  });
}
