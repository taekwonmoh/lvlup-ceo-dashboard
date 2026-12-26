/**
 * GET /v1/schedule/will-not-check-in?locationId=   owners and school leads
 *
 * Students booked in the next 14 days whom the automatic check-in would leave out as things stand
 * today, and why, so the membership can be fixed before class. It asks the same question the
 * check-in asks (visitRefusal), for the day of each class. It only reads.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { CLASS_DAY, SYSTEM_SEATS } from './auto-checkin.ts';
import { isLocationId } from './automations.ts';
import { chicagoToday } from './dates.ts';
import { activeMembershipSql, visitRefusal, type VisitRefusalCode } from './door-checkin.ts';
import { CrmError } from './errors.ts';
import { goNinjaVisitSql } from './go-ninja.ts';
import type { SqlPool } from './query.ts';
import { platformRoleOf } from './scope.ts';
import { studentsStoppedByWaiver, type WaiverEnforcementEnv } from './waiver-enforcement.ts';

const DAYS_AHEAD = 14;
/** The soonest bookings first. The answer says so when there are more. */
const MOST_BOOKINGS = 1000;
/** The Worker's own pool holds 5 connections. */
const AT_ONCE = 4;

export type LeftOut = {
  memberId: string; name: string; locationId: string; reason: VisitRefusalCode;
  /** The last day of the hold, or of a membership that is ending, when it is known. */
  lastDay: string | null;
  classes: { title: string; startsAt: string; on: string }[];
};

export function isWillNotCheckInPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts.length === 3 && parts[1] === 'schedule' && parts[2] === 'will-not-check-in';
}

/**
 * Bookings worth a closer look: no active membership here, a hold on that day, or a waiver to sign ($4).
 * Everyone else would be let in. A Go Ninja school is asked about only when its switch is on, and a school
 * that already has a first day only from that day.
 */
const TO_CHECK = `
  select b.member_id, s.location_id, s.title, s.starts_at, ${CLASS_DAY}::text as on_day, m.first_name, m.last_name,
         (select case when bool_or(h.end_on is null) then null else max(h.end_on)::text end
            from holds h join membership_members mm on mm.membership_id = h.membership_id
           where mm.member_id = b.member_id and h.status in ('active', 'approved')
              and not (h.family_hold_id is not null and ${goNinjaVisitSql('b.member_id', 's.location_id')})) as hold_last_day,
         (m.hold_resume_on - 1)::text as resume_last_day,
         (select max(ms.ends_on)::text from memberships ms join membership_members mm on mm.membership_id = ms.id
           where mm.member_id = b.member_id and ms.location_id = s.location_id and ms.status = 'pending_cancel') as ends_on
    ${SYSTEM_SEATS}
     and s.starts_at > $1::timestamptz and ${CLASS_DAY} <= $2::date + ${DAYS_AHEAD}
     and ($3::text[] is null or s.location_id = any($3::text[]))
     and (l.auto_checkin_on or s.location_id not like 'goninja%')
     and (not l.auto_checkin_on or ${CLASS_DAY} >= l.auto_checkin_from)
     and (not ${activeMembershipSql('b.member_id', 's.location_id')}
       or b.member_id = any($4::uuid[]) or m.status <> 'active'
       or exists (select 1 from holds h join membership_members mm on mm.membership_id = h.membership_id
                   where mm.member_id = b.member_id and h.status in ('active', 'approved')
                     and h.start_on <= ${CLASS_DAY} and (h.end_on is null or h.end_on >= ${CLASS_DAY})))
   order by s.starts_at, m.first_name, m.last_name, b.id limit ${MOST_BOOKINGS + 1}`;

export async function willNotCheckIn(pool: SqlPool, actor: Actor | null, search: URLSearchParams, env: WaiverEnforcementEnv, now = new Date()) {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (!['owner', 'school_lead'].includes(platformRoleOf(actor))) throw new CrmError(403, 'forbidden', 'This list is for owners and school leads.');
  const asked = search.get('locationId') || '';
  if (asked && asked !== 'all' && (!isLocationId(asked) || !canSeeLocation(actor, asked))) throw new CrmError(404, 'not_found', 'Not found.');
  const schools = asked && asked !== 'all' ? [asked] : actor.role === 'admin' && !actor.locationIds.length ? null : actor.locationIds;

  const today = chicagoToday(now);
  const waivers = await studentsStoppedByWaiver(pool, env);
  const found = (await pool.query(TO_CHECK, [now.toISOString(), today, schools, waivers])).rows;
  const rows = found.slice(0, MOST_BOOKINGS);

  // Two classes on one day get the same answer.
  const answers = new Map<string, VisitRefusalCode | null>();
  const key = (row: Record<string, any>) => `${row.member_id}:${row.location_id}:${row.on_day}`;
  const questions = [...new Map(rows.map(row => [key(row), row])).values()];
  for (let i = 0; i < questions.length; i += AT_ONCE) {
    await Promise.all(questions.slice(i, i + AT_ONCE).map(async row => {
      const refused = await visitRefusal(pool, env, { memberId: String(row.member_id), locationId: String(row.location_id), on: String(row.on_day), staffOverride: false });
      answers.set(key(row), refused ? refused.code as VisitRefusalCode : null);
    }));
  }

  const students = new Map<string, LeftOut>();
  for (const row of rows) {
    const reason = answers.get(key(row));
    if (!reason) continue;
    const id = `${row.member_id}:${row.location_id}:${reason}`;
    const seen: LeftOut = students.get(id) || {
      memberId: String(row.member_id), name: `${row.first_name || ''} ${row.last_name || ''}`.trim() || 'Student', locationId: String(row.location_id), reason,
      lastDay: reason === 'membership_frozen' ? row.hold_last_day || row.resume_last_day || null : reason === 'inactive_membership' ? row.ends_on || null : null,
      classes: [],
    };
    seen.classes.push({ title: String(row.title || ''), startsAt: new Date(row.starts_at).toISOString(), on: String(row.on_day) });
    students.set(id, seen);
  }
  return { status: 200, body: { days: DAYS_AHEAD, more: found.length > MOST_BOOKINGS, students: [...students.values()] } };
}
