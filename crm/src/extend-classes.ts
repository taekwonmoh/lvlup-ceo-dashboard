/**
 * Weekly classes that do not run out. Every morning, at a school that turned this on, each
 * weekly class with no last day is put on the calendar 8 weeks ahead.
 *
 * Each day of the week is looked at by itself. It only ever adds days after the last one that day of
 * the week already has, so a day somebody canceled, moved, or took off stays the way they left it. A
 * day of the week that was off and is put back gets the weeks it missed. A class is left alone when it
 *   has a last day, is switched off, or is a belt test,
 *   has had no class on the calendar for two weeks: it stopped, and nobody asked for it back,
 *   had its last two classes canceled by a person: somebody ended it that way,
 *   or had its very last one canceled by a person with none left after today. While the calendar is
 *   short, that is how a class ends. A class on more than one day is looked at day by day, so taking
 *   off its Mondays keeps its Wednesdays going. A day the class moved away from is not one of its days
 *   any more, so nothing is said about it.
 * A day the school is closed gets the same canceled class the calendar uses for closed days,
 * so opening the day brings it back. Nothing is sent, and nobody is booked.
 *
 * GET  /v1/schedule/extend                       each school's switch, and the classes left alone
 * POST /v1/schedule/extend { locationId, on }    owner, school lead, or operations
 */
import { assertStaff, canSeeLocation, platformRoleOf, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { addSessions, NOT_ON_SCHEDULE, scheduleBuilderEnabled, templateDates, type ScheduleBuilderEnv } from './class-schedule.ts';
import { addDays } from './class-access.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';

export const DAYS_AHEAD = 56;
const QUIET_DAYS = 14;

const PERSON = `s.status = 'cancelled' and s.cancelled_closure_id is null and s.cancel_reason is distinct from '${NOT_ON_SCHEDULE}'`;

/** Open weekly classes with no last day, how far each and each of its weekdays is on the calendar, and which of its weekdays people took off its end. $1 is today. */
const OPEN = `select t.id::text as id, t.location_id, t.title, coalesce(t.weekdays, array[t.weekday])::int[] as weekdays,
    t.week_of_month, t.starts_on::text as starts_on, c.last::text as last,
    (select json_object_agg(d.day, d.last) from (
        select extract(dow from s.occurrence_on)::int as day, max(s.occurrence_on)::text as last from class_sessions s where s.template_id = t.id group by 1) d) as lasts,
    array(select day from (
        select extract(dow from s.occurrence_on)::int as day, ${PERSON} as off, s.status = 'scheduled' and s.occurrence_on > $1::date as comes,
               row_number() over (partition by extract(dow from s.occurrence_on) order by s.occurrence_on desc) as nth
          from class_sessions s where s.template_id = t.id and s.cancelled_closure_id is null) recent
      where day = any(coalesce(t.weekdays, array[t.weekday])::int[])
      group by day having bool_and(off) filter (where nth = 1) and (not bool_or(comes) or (count(*) > 1 and bool_and(off) filter (where nth = 2)))) as off_days
  from class_templates t
  join lateral (select max(s.occurrence_on) as last from class_sessions s where s.template_id = t.id) c on c.last is not null
 where t.active and t.ends_on is null and t.session_kind <> 'belt_test'`;

function keeps(row: Record<string, unknown>): number[] {
  return (row.weekdays as number[]).filter(day => !(row.off_days as number[]).includes(day));
}

function stopped(row: Record<string, unknown>, today: string): boolean { return String(row.last) < addDays(today, -QUIET_DAYS); }
/** The days up to 8 weeks ahead that are not on the calendar yet. A weekday that never was on it starts after the last class. */
function missing(row: Record<string, unknown>, today: string): string[] {
  if (stopped(row, today)) return [];
  return keeps(row).flatMap(day => {
    const last = (row.lasts as Record<string, string>)[day] || String(row.last);
    return templateDates(
      { weekdays: [day], weekOfMonth: row.week_of_month as number | null, startsOn: row.starts_on as string | null },
      addDays(last < today ? today : last, 1), addDays(today, DAYS_AHEAD),
    );
  }).sort();
}

type Added = { schools: Record<string, number>; classes: number; failed: string[] };

async function schoolsOn(db: Sql): Promise<string[]> {
  // Read this way so the Worker also runs before the column is there.
  return (await db.query(`select l.id from locations l where to_jsonb(l)->>'extend_classes_on' = 'true' order by l.id`)).rows.map(row => String(row.id));
}

/** Puts the missing weeks on the calendar. One class that fails does not stop the others. */
export async function extendClasses(pool: SqlPool, env: ScheduleBuilderEnv, opts: { today?: string; school?: string } = {}): Promise<Added> {
  const today = opts.today || chicagoToday();
  const out: Added = { schools: {}, classes: 0, failed: [] };
  if (!scheduleBuilderEnabled(env)) return out;
  const schools = (await schoolsOn(pool)).filter(id => !opts.school || id === opts.school);
  if (!schools.length) return out;
  const due = (await pool.query(`${OPEN} and t.location_id = any($2::text[]) order by t.location_id, t.id`, [today, schools])).rows.filter(row => missing(row, today).length);
  for (const { id } of due) {
    try {
      const added = await withTx(pool, async db => {
        // Someone may be ending or moving this class right now. Theirs is saved first, then this looks again.
        await db.query(`select 1 from class_templates where id = $1 for update`, [id]);
        const row = (await db.query(`${OPEN} and t.id = $2`, [today, id])).rows[0];
        const dates = row ? missing(row, today) : [];
        if (!dates.length) return null;
        // A class can also be closed on one day by itself. Those days stay empty.
        const shut = new Set((await db.query(`select closed_on::text as on_day from class_closures where template_id = $1 and closed_on = any($2::date[])`, [id, dates])).rows.map(day => String(day.on_day)));
        return { school: String(row.location_id), n: await addSessions(db, String(id), dates.filter(day => !shut.has(day))) };
      });
      if (!added || !added.n) continue;
      out.schools[added.school] = (out.schools[added.school] || 0) + added.n;
      out.classes += added.n;
    } catch (err) {
      out.failed.push(String(id));
      console.error('weekly_classes: a class was not extended', id, err instanceof Error ? err.message : 'unknown');
    }
  }
  return out;
}

export function isExtendClassesPath(method: string, parts: string[]): boolean {
  return (method === 'GET' || method === 'POST') && parts.length === 3 && parts[0] === 'v1' && parts[1] === 'schedule' && parts[2] === 'extend';
}

async function status(pool: SqlPool, env: ScheduleBuilderEnv, actor: Actor) {
  const today = chicagoToday();
  const on = await schoolsOn(pool);
  const schools = (await pool.query(`select id from locations order by id`)).rows.map(row => String(row.id)).filter(id => canSeeLocation(actor, id));
  const open = (await pool.query(`${OPEN} and t.location_id = any($2::text[]) order by t.start_local, t.title`, [today, schools])).rows;
  return {
    available: scheduleBuilderEnabled(env),
    mayChange: mayChange(actor),
    schools: schools.map(id => ({ locationId: id, on: on.includes(id) })),
    /** Not extended, and why: 'stopped' has had no class for two weeks, 'canceled' had its last classes canceled, on every day it runs or on `days`. */
    leftAlone: open.filter(row => (row.off_days as number[]).length || stopped(row, today))
      .map(row => (stopped(row, today) ? { id: String(row.id), why: 'stopped' }
        : { id: String(row.id), why: 'canceled', days: keeps(row).length ? row.off_days as number[] : [] })),
  };
}
function mayChange(actor: Actor) { return ['owner', 'school_lead', 'ops'].includes(platformRoleOf(actor)); }

export async function handleExtendClasses(ctx: { method: string; actor: Actor | null; pool: SqlPool; env: ScheduleBuilderEnv; body: Record<string, unknown> }) {
  const { actor, pool, env, body } = ctx;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  try {
    if (ctx.method === 'GET') return { status: 200, body: await status(pool, env, actor) };
    const school = String(body.locationId || '');
    if (!isLocationId(school) || typeof body.on !== 'boolean') throw new CrmError(400, 'bad_field', 'Pick a school, and on or off.');
    if (!canSeeLocation(actor, school)) throw new CrmError(403, 'forbidden', 'That school is outside your access.');
    if (!mayChange(actor)) throw new CrmError(403, 'forbidden', 'A school lead or an owner changes this.');
    if (!scheduleBuilderEnabled(env)) return { status: 200, body: { ...await status(pool, env, actor), persisted: false } };
    await withTx(pool, async db => {
      const changed = await db.query(`update locations set extend_classes_on = $2 where id = $1 and extend_classes_on is distinct from $2`, [school, body.on]);
      if (changed.rowCount) {
        await db.query(`insert into audit_log (actor_email, action, entity_type, entity_id, location_id) values ($1, $2, 'location', null, $3)`,
          [actor.email, body.on ? 'weekly_classes_on' : 'weekly_classes_off', school]);
      }
    });
    // Turning it on does the first morning's work now, so staff see what it does.
    const added = body.on ? await extendClasses(pool, env, { school }) : { classes: 0, failed: [] };
    return { status: 200, body: { ...await status(pool, env, actor), persisted: true, added: added.classes, failed: added.failed.length } };
  } catch (err) { throw rethrowDb(err); }
}
