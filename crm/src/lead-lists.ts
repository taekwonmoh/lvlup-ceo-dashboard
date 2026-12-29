/**
 * Read-only lists for the lead pages: the events a school's list can be narrowed to, and every
 * first class that is coming up on one side. Each one checks the school and the side of the login.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { SIDE_LOCATIONS, sideOf, type Side } from './brand-side.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { sourceLabel } from './lead-source.ts';
import { leadNames } from './lead-stage.ts';
import { notMerged } from './lead-switch.ts';
import type { SqlPool } from './query.ts';

type Result = { status: number; body: Record<string, unknown> };
type Row = Record<string, any>;

export function staffOf(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  return actor;
}

const sideOfSchool = (id: string): Side => (SIDE_LOCATIONS.goninja.includes(id) ? 'goninja' : 'lvlup');

/**
 * The schools a lead list covers. `locationId` names one school, which the login must be able to
 * see and which must be on the side the page says. With no school it is every school of the side
 * that the login can see. `all` is the whole side for this login, whatever school is chosen.
 */
export function leadScope(actor: Actor, search: URLSearchParams): { schools: string[]; all: string[]; side: Side | null } {
  const side = sideOf(search.get('side'));
  const asked = String(search.get('locationId') || '').trim();
  const mine = (LOCATION_IDS as readonly string[]).filter(id => canSeeLocation(actor, id));
  if (asked && asked !== 'all') {
    if (!isLocationId(asked)) throw new CrmError(400, 'bad_location', 'Unknown location.');
    if (!canSeeLocation(actor, asked)) throw new CrmError(403, 'no_location_access', 'Your login cannot open that school.');
    if (side && sideOfSchool(asked) !== side) throw new CrmError(400, 'bad_side', 'That location is not on this side.');
    const its = sideOfSchool(asked);
    return { schools: [asked], all: mine.filter(id => sideOfSchool(id) === its), side: its };
  }
  const all = side ? mine.filter(id => sideOfSchool(id) === side) : mine;
  return { schools: all, all, side };
}

/**
 * GET /v1/leads/events: the events the list of a school can be narrowed to, the ones still to
 * come first. Only the chosen school's own events, and one marked for every school of its side.
 * Never a private lesson, a party or a canceled event. `for=leads` also leaves out what a lead
 * cannot sign up for: belt tests and events for members only.
 */
export async function leadEvents(pool: SqlPool, actorIn: Actor | null, search: URLSearchParams): Promise<Result> {
  const actor = staffOf(actorIn);
  const scope = leadScope(actor, search);
  const forLeads = search.get('for') !== 'members';
  const today = chicagoToday();
  const rows = (await pool.query(
    `select e.id, e.name, e.location_id, loc.name as school, e.starts_on::text as starts_on, e.event_type,
            coalesce(e.ends_on, e.starts_on) >= $3::date as ahead
       from events e join locations loc on loc.id = e.location_id
      where (e.location_id = any($1::text[]) or (e.all_schools and e.location_id = any($2::text[])))
        and e.cancelled_at is null and e.instructor_id is null and e.name !~* 'private\\s*lesson'
        and e.event_type <> 'party'
        ${forLeads ? `and coalesce(e.audience, 'public') <> 'members' and e.event_type <> 'belt_test'` : ''}
        and coalesce(e.ends_on, e.starts_on) >= $3::date - 90
      order by (coalesce(e.ends_on, e.starts_on) >= $3::date) desc,
               case when coalesce(e.ends_on, e.starts_on) >= $3::date then e.starts_on end asc,
               e.starts_on desc, e.name, e.id
      limit 200`,
    [scope.schools, scope.all, today],
  )).rows as Row[];
  return { status: 200, body: {
    events: rows.map(row => ({
      id: String(row.id), name: String(row.name || 'Event'), startsOn: row.starts_on ? String(row.starts_on) : null,
      locationId: String(row.location_id), school: String(row.school || ''), type: String(row.event_type || ''), upcoming: row.ahead === true,
    })),
  } };
}

/**
 * GET /v1/leads/first-classes: every first class from today on, the soonest first, at every
 * school of the side that the login can see, or at the one school that is asked for.
 */
export async function upcomingFirstClasses(pool: SqlPool, actorIn: Actor | null, search: URLSearchParams): Promise<Result> {
  const actor = staffOf(actorIn);
  const scope = leadScope(actor, search);
  const today = chicagoToday();
  const rows = (await pool.query(
    `select b.id as booking_id, b.status, b.confirmed_at is not null as confirmed, s.id as session_id, s.title, s.starts_at, s.location_id, loc.name as school,
            (s.starts_at at time zone 'America/Chicago')::date::text as day,
            to_char(s.starts_at at time zone 'America/Chicago', 'FMHH12:MI AM') as clock,
            l.id as lead_id, l.first_name, l.last_name, l.child_name, l.guardian_name, l.guardian_first_name, l.guardian_last_name, l.child_age, l.source
       from bookings b
       join class_sessions s on s.id = b.session_id
       join leads l on l.id = b.lead_id
       join locations loc on loc.id = s.location_id
      where b.kind = 'trial' and b.status in ('booked', 'waitlist') and s.status = 'scheduled'
        and s.location_id = any($1::text[])
        and (s.starts_at at time zone 'America/Chicago')::date >= $2::date${await notMerged(pool, 'l')}
      order by s.starts_at, loc.name, b.created_at, b.id
      limit 400`,
    [scope.schools, today],
  )).rows as Row[];
  const week = new Date(`${today}T12:00:00Z`);
  week.setUTCDate(week.getUTCDate() + 6);
  const weekEnd = week.toISOString().slice(0, 10);
  return { status: 200, body: {
    today,
    side: scope.side,
    schools: scope.schools,
    thisWeek: rows.filter(row => String(row.day) <= weekEnd).length,
    rows: rows.map(row => {
      const names = leadNames(row);
      return {
        bookingId: String(row.booking_id), leadId: String(row.lead_id), sessionId: String(row.session_id),
        name: names.student || names.parent || 'No name yet', parent: names.student ? names.parent : '',
        age: /^\d{1,2}$/.test(String(row.child_age ?? '').trim()) ? Number(row.child_age) : null,
        locationId: String(row.location_id), school: String(row.school || ''),
        className: String(row.title || 'First class'), startsAt: new Date(row.starts_at).toISOString(), day: String(row.day), time: String(row.clock || ''),
        waitlist: row.status === 'waitlist', confirmed: row.confirmed === true, sourceLabel: sourceLabel(row.source),
      };
    }),
  } };
}
