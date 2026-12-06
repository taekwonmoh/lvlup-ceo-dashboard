/**
 * Calendar automation scan (preview) — GET /v1/automations/calendar-scan?date=YYYY-MM-DD.
 *
 * Shows which calendar automations (birthday, anniversary, membership_ending) WOULD fire
 * on a date, for members in the staffer's scope. This is a READ-ONLY PREVIEW: it computes
 * the matched events with the pure evaluator and returns them. It never enrolls, delivers,
 * or charges — delivery stays behind AUTOMATION_DELIVERY_ENABLED on the engine's own run
 * path. Staff/admin only, school-scoped. Response is charged:false.
 */
import { CrmError } from './errors.ts';
import { rethrowDb, type Sql } from './query.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { calendarTriggerInputs, type CalendarSubject, type CalendarInput } from './automation-calendar.ts';
import { AUTOMATION_CATALOG } from './automation-catalog.ts';
import { chicagoToday } from './dates.ts';

export function isCalendarScanPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'automations' && parts[2] === 'calendar-scan' && parts.length === 3;
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;

// The catalog workflows keyed by the calendar triggers (so the preview can name them).
function workflowsFor(trigger: string): string[] {
  return AUTOMATION_CATALOG.filter(w => w.trigger === trigger).map(w => w.name);
}

export async function handleCalendarScan(input: {
  actor: Actor | null;
  search: URLSearchParams;
  pool: Sql;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const { pool } = input;

  const dateRaw = String(input.search.get('date') || '').trim();
  if (dateRaw && !ISO.test(dateRaw)) throw new CrmError(400, 'bad_date', 'date must be yyyy-mm-dd.');
  const today = dateRaw || chicagoToday();

  const isAdmin = input.actor.role === 'admin';
  const scope = isAdmin ? null : input.actor.locationIds.slice();
  if (!isAdmin && (!scope || scope.length === 0)) {
    return { status: 200, body: emptyScan(today) };
  }
  const schoolFilter = String(input.search.get('school') || '').trim();
  if (schoolFilter && !canSeeLocation(input.actor, schoolFilter)) throw new CrmError(404, 'not_found', 'Not found.');

  const where: string[] = [];
  const params: unknown[] = [];
  if (scope) { params.push(scope); where.push(`m.location_id = any($${params.length})`); }
  if (schoolFilter) { params.push(schoolFilter); where.push(`m.location_id = $${params.length}`); }
  const whereSql = where.length ? 'where ' + where.join(' and ') : '';

  let rows: Array<Record<string, unknown>> = [];
  try {
    rows = (await pool.query(
      `select m.id as member_id, m.family_id, m.location_id, m.first_name, m.birth_date,
              min(ms.anchor_on) as started_on,
              min(ms.ends_on) filter (where ms.ends_on >= $${params.length + 1}::date) as ends_on
         from members m
         left join membership_members mm on mm.member_id = m.id
         left join memberships ms on ms.id = mm.membership_id and ms.status in ('active','trial','past_due')
         ${whereSql}
         group by m.id, m.family_id, m.location_id, m.first_name, m.birth_date`,
      [...params, today],
    )).rows;
  } catch (err) {
    rethrowDb(err);
  }

  const subjects: CalendarSubject[] = rows.map(r => ({
    memberId: String(r.member_id),
    familyId: r.family_id == null ? null : String(r.family_id),
    locationId: String(r.location_id),
    firstName: r.first_name == null ? null : String(r.first_name),
    birthDate: r.birth_date == null ? null : String(r.birth_date).slice(0, 10),
    startedOn: r.started_on == null ? null : String(r.started_on).slice(0, 10),
    endsOn: r.ends_on == null ? null : String(r.ends_on).slice(0, 10),
  }));

  const events = calendarTriggerInputs(today, subjects);
  return { status: 200, body: summarize(today, events) };
}

function summarize(date: string, events: CalendarInput[]) {
  const byTrigger: Record<string, { count: number; workflows: string[]; members: Array<{ memberId: string; firstName?: string; daysUntil?: number }> }> = {};
  for (const trig of ['birthday', 'anniversary', 'membership_ending']) {
    byTrigger[trig] = { count: 0, workflows: workflowsFor(trig), members: [] };
  }
  for (const e of events) {
    const t = byTrigger[e.trigger];
    t.count += 1;
    if (t.members.length < 50) t.members.push({ memberId: e.memberId, firstName: e.context.first_name, daysUntil: e.daysUntil });
  }
  return {
    date,
    total: events.length,
    byTrigger,
    // Explicit: this is a preview of what WOULD fire. Nothing is enrolled, sent, or charged.
    delivered: false as const,
    charged: false as const,
  };
}

function emptyScan(date: string) {
  return summarize(date, []);
}
