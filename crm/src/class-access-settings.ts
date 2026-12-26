/**
 * Settings, Memberships: "Limit classes by membership". LVLUP schools only.
 *
 *   GET   /v1/settings/:locationId/class-access           both lists and the switch
 *   PATCH /v1/settings/:locationId/class-access           { version, plans, classes }
 *   GET   /v1/settings/:locationId/class-access/preview   who it touches in the next 14 days
 *   POST  /v1/settings/:locationId/class-access/switch    { on, seen }
 *
 * The two lists are one for all four LVLUP schools, so a change is for all of them. The switch is
 * for each school. Turning it on needs `seen`, the mark of the preview the owner just read: when
 * the names on it changed since then, nothing is turned on and the owner reads it again.
 *
 * Turning it on cancels nothing. The students on the preview keep the classes they have.
 */
import { createHash } from 'node:crypto';
import type { Actor } from './auth.ts';
import {
  addDays, CLASS_KINDS, isExtra, isLvlupSchool, LIVE_MEMBERSHIP_SQL, loadClasses, loadStudents, LVLUP_SQL, PLAN_GROUPS, PLAN_NAMES_SQL,
  placeInWeek, plansOn, staffWords, type ClassKind, type PlanGroup,
} from './class-access.ts';
import { chicagoToday, chicagoWhen } from './dates.ts';
import { CrmError } from './errors.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { recordSettingsChange } from './school-settings-read.ts';
import { assertSettingsAccess, isOwnerActor } from './staff-access.ts';

type Result = { status: number; body: Record<string, unknown> };
/** checked: an owner said so. guess: the first guess, please check. new: not set yet, so it limits nobody. */
type State = 'checked' | 'guess' | 'new';
export type PlanRow = { key: string; name: string; group: PlanGroup | null; perWeek: number | null; state: State; students: number };
export type ClassRow = { key: string; title: string; kind: ClassKind | null; counts: boolean; state: State; upcoming: number };

const PREVIEW_DAYS = 14;
const GROUP_NAMES: Record<PlanGroup, string> = {
  standard: 'Standard', adp: 'ADP', legacy: 'Legacy', tigers: 'Tiger Leaders', competition: 'Competition Team add-on', fitboxing: 'Fitboxing only', other: 'Other', fee: 'Fee, not a membership',
};
const KIND_NAMES: Record<ClassKind, string> = {
  regular: 'Regular', adp: 'ADP and Legacy', legacy: 'LEGACY', competition: 'Competition Team', tigers: 'Tiger Leaders', fitboxing: 'Fitboxing', everybody: 'Everybody',
};

export function isClassAccessSettingsPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'settings' || parts[3] !== 'class-access') return false;
  if (parts.length === 4) return method === 'GET' || method === 'PATCH';
  return parts.length === 5 && ((method === 'GET' && parts[4] === 'preview') || (method === 'POST' && parts[4] === 'switch'));
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
const stateOf = (row: Record<string, any>): State => !row.saved ? 'new' : row.checked ? 'checked' : 'guess';

/** Every plan name a student has now or can still buy, at any LVLUP school. Not set yet first, then the ones to check. */
async function planRows(db: Sql): Promise<PlanRow[]> {
  const found = await db.query(
    `with used as (
       select public.class_name_key(n.name) as key, min(n.name) as name, count(distinct mm.member_id)::int as students
         from memberships ms join membership_members mm on mm.membership_id = ms.id
         cross join lateral ${PLAN_NAMES_SQL} has
         cross join lateral unnest(has.names) as n(name)
        where ${LIVE_MEMBERSHIP_SQL} and (ms.ends_on is null or ms.ends_on >= $1::date)
        group by 1
     ), sold as (
       select public.class_name_key(p.name) as key, min(p.name) as name from plans p
        where p.location_id in ${LVLUP_SQL} and p.offered and p.active group by 1
     )
     select coalesce(u.key, s.key) as key, coalesce(c.name, u.name, s.name) as name, coalesce(u.students, 0) as students,
            c.plan_group, c.per_week, c.name_key is not null as saved, c.checked_at is not null as checked
       from used u full join sold s on s.key = u.key
       left join class_access_plans c on c.name_key = coalesce(u.key, s.key)
      order by c.name_key is not null, c.checked_at is not null, coalesce(u.students, 0) desc, 2`,
    [chicagoToday()],
  );
  return found.rows.map(row => ({
    key: String(row.key), name: String(row.name), group: row.plan_group || null, perWeek: row.per_week == null ? null : Number(row.per_week),
    state: stateOf(row), students: Number(row.students),
  }));
}

/** Every class title on the calendar of an LVLUP school, from two weeks ago on. */
async function classRows(db: Sql): Promise<ClassRow[]> {
  const found = await db.query(
    `with used as (
       select public.class_name_key(title) as key, min(title) as title, sum(n)::int as upcoming from (
         select s.title, count(*) filter (where s.starts_at > now() and s.starts_at < now() + interval '14 days') as n
           from class_sessions s left join class_templates w on w.id = s.template_id
          where s.location_id in ${LVLUP_SQL} and s.status = 'scheduled' and s.starts_at > now() - interval '14 days'
            and coalesce(s.session_kind, w.session_kind, 'class') not in ('belt_test', 'private')
          group by s.title
         union all
         select w.title, 0 from class_templates w
          where w.location_id in ${LVLUP_SQL} and w.active and (w.ends_on is null or w.ends_on >= (now() at time zone 'America/Chicago')::date) and w.session_kind not in ('belt_test', 'private')) t
        group by 1
     )
     select u.key, coalesce(c.title, u.title) as title, u.upcoming, c.kind, coalesce(c.counts, true) as counts,
            c.title_key is not null as saved, c.checked_at is not null as checked
       from used u left join class_access_titles c on c.title_key = u.key
      order by c.title_key is not null, c.checked_at is not null, 2`,
  );
  return found.rows.map(row => ({
    key: String(row.key), title: String(row.title), kind: row.kind || null, counts: row.counts === true, state: stateOf(row), upcoming: Number(row.upcoming),
  }));
}

/** Changes when either list is saved, and not when a student joins or a class is added. */
async function listVersion(db: Sql): Promise<string> {
  const saved = await db.query(
    `select name_key as key, plan_group as a, per_week::text as b, checked_at::text as c from class_access_plans
     union all select title_key, kind, counts::text, checked_at::text from class_access_titles order by 1, 2, 3`,
  );
  return hash(saved.rows);
}

async function switchOn(db: Sql, locationId: string): Promise<boolean> {
  return (await db.query(`select class_limits_on from locations where id = $1`, [locationId])).rows[0]?.class_limits_on === true;
}

async function view(db: Sql, staff: Actor, locationId: string): Promise<Result> {
  return {
    status: 200,
    body: {
      locationId, on: await switchOn(db, locationId), version: await listVersion(db),
      plans: await planRows(db), classes: await classRows(db), can: { change: isOwnerActor(staff) },
    },
  };
}

export type PreviewStudent = { memberId: string; name: string; seats: { sessionId: string; title: string; when: string; why: string }[] };

/** The students who would have been stopped, from the classes they are booked in now. */
async function preview(db: Sql, locationId: string, now: Date) {
  const today = chicagoToday(now);
  const through = addDays(today, PREVIEW_DAYS - 1);
  const seats = (await db.query(
    `select b.member_id::text as member_id, b.session_id::text as session_id, s.title, s.starts_at
       from bookings b join class_sessions s on s.id = b.session_id
      where s.location_id = $1 and s.status = 'scheduled' and b.status = 'booked' and b.member_id is not null
        and s.starts_at > $2::timestamptz and (s.starts_at at time zone 'America/Chicago')::date <= $3::date
      order by s.starts_at, s.id, b.created_at`,
    [locationId, now.toISOString(), through],
  )).rows;
  const classes = await loadClasses(db, [...new Set(seats.map(row => String(row.session_id)))], true);
  const students = await loadStudents(db, [...new Set(seats.map(row => String(row.member_id)))], today, through);
  const hit = new Map<string, PreviewStudent>();
  const past = new Set<string>();
  const closed = new Set<string>();
  const unlimited = new Set<string>();
  const unclear = [...students.values()].filter(student => student.memberships.some(row => row.unclear));
  for (const row of seats) {
    const cls = classes.get(String(row.session_id));
    const student = students.get(String(row.member_id));
    if (!cls || !student) continue;
    if (!plansOn(student, cls.day)) unlimited.add(student.id);
    if (student.visits.some(visit => visit.sessionId === cls.id && visit.allowed)) continue;
    const place = placeInWeek(student, cls);
    if (!place.rule) continue;
    (place.rule === 'week_limit' ? past : closed).add(student.id);
    const mine = hit.get(student.id) || { memberId: student.id, name: student.name || 'Student', seats: [] };
    mine.seats.push({ sessionId: cls.id, title: cls.title, when: chicagoWhen(new Date(cls.at)), why: staffWords(place, place.nth) });
    hit.set(student.id, mine);
  }
  const names = [...hit.values()].sort((a, b) => a.name.localeCompare(b.name) || a.memberId.localeCompare(b.memberId));
  const plans = await planRows(db);
  const titles = await classRows(db);
  const count = (rows: { state: State }[], state: State) => rows.filter(row => row.state === state).length;
  return {
    from: today, to: through, students: names,
    counts: { students: names.length, pastLimit: past.size, closedClass: closed.size, booked: students.size, noPlanSet: unlimited.size },
    // They share a membership, and the billing lines do not say whose add-on it is. They get both.
    shared: unclear.map(student => student.name || 'Student').sort(),
    toCheck: { plans: count(plans, 'guess'), classes: count(titles, 'guess') },
    notSet: { plans: count(plans, 'new'), classes: count(titles, 'new') },
    seen: hash(names.map(row => [row.memberId, row.seats.map(seat => [seat.sessionId, seat.why])])),
  };
}

const planWords = (group: PlanGroup | null, perWeek: number | null, checked: boolean) =>
  group ? `${GROUP_NAMES[group]}${isExtra(group) ? '' : perWeek === null ? ', no limit' : `, ${perWeek} a week`}${checked ? '' : ' (first guess)'}` : 'Not set yet';
const kindWords = (kind: ClassKind | null, counts: boolean, checked: boolean) =>
  kind ? `${KIND_NAMES[kind]}${counts ? '' : ', does not use up a class'}${checked ? '' : ' (first guess)'}` : 'Not set yet';

function rowsOf(value: unknown): Record<string, unknown>[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 300 || value.some(row => !row || typeof row !== 'object')) throw new CrmError(400, 'bad_setting', 'That list could not be read.');
  return value;
}

/** Saving a row also says it is right, so it is no longer marked "please check". */
async function saveLists(pool: SqlPool, staff: Actor, locationId: string, body: Record<string, unknown>): Promise<Result> {
  const askedPlans = rowsOf(body.plans);
  const askedClasses = rowsOf(body.classes);
  if (!askedPlans.length && !askedClasses.length) throw new CrmError(400, 'no_changes', 'Nothing changed.');
  await withTx(pool, async db => {
    await db.query(`select pg_advisory_xact_lock(hashtext('class-access-lists'))`);
    if (String(body.version || '') !== await listVersion(db)) {
      throw new CrmError(409, 'stale', 'Someone else changed these lists. Here is what is saved now. Check it and save again.');
    }
    const plans = new Map((await planRows(db)).map(row => [row.key, row]));
    const classes = new Map((await classRows(db)).map(row => [row.key, row]));
    for (const row of askedPlans) {
      const was = plans.get(String(row.key));
      if (!was) throw new CrmError(404, 'not_found', 'That membership is no longer in use.');
      const group = String(row.group) as PlanGroup;
      if (!PLAN_GROUPS.includes(group)) throw new CrmError(400, 'bad_setting', `Pick what ${was.name} is.`);
      const perWeek = row.perWeek === null || isExtra(group) ? null : Number(row.perWeek);
      if (perWeek !== null && (typeof row.perWeek !== 'number' || !Number.isInteger(perWeek) || perWeek < 1 || perWeek > 14)) {
        throw new CrmError(400, 'bad_setting', `${was.name}: classes a week must be a whole number from 1 to 14, or blank for no limit.`);
      }
      await db.query(
        `insert into class_access_plans (name_key, name, plan_group, per_week, checked_at, checked_by) values ($1, $2, $3, $4, now(), $5)
         on conflict (name_key) do update set plan_group = excluded.plan_group, per_week = excluded.per_week, checked_at = now(), checked_by = excluded.checked_by, updated_at = now()`,
        [was.key, was.name, group, perWeek, staff.email],
      );
      await recordSettingsChange(db, {
        locationId: null, section: 'memberships', subject: was.name, by: staff.email,
        before: { 'Classes it gives': planWords(was.group, was.perWeek, was.state === 'checked') }, after: { 'Classes it gives': planWords(group, perWeek, true) },
      });
    }
    for (const row of askedClasses) {
      const was = classes.get(String(row.key));
      if (!was) throw new CrmError(404, 'not_found', 'That class is no longer on the calendar.');
      const kind = String(row.kind) as ClassKind;
      if (!CLASS_KINDS.includes(kind)) throw new CrmError(400, 'bad_setting', `Pick what kind of class ${was.title} is.`);
      if (typeof row.counts !== 'boolean') throw new CrmError(400, 'bad_setting', `Say if ${was.title} uses up a class.`);
      // The Competition Team add-on pays for its own classes.
      const counts = row.counts && kind !== 'competition';
      await db.query(
        `insert into class_access_titles (title_key, title, kind, counts, checked_at, checked_by) values ($1, $2, $3, $4, now(), $5)
         on conflict (title_key) do update set kind = excluded.kind, counts = excluded.counts, checked_at = now(), checked_by = excluded.checked_by, updated_at = now()`,
        [was.key, was.title, kind, counts, staff.email],
      );
      await recordSettingsChange(db, {
        locationId: null, section: 'memberships', subject: was.title, by: staff.email,
        before: { 'Kind of class': kindWords(was.kind, was.counts, was.state === 'checked') }, after: { 'Kind of class': kindWords(kind, counts, true) },
      });
    }
  });
  return view(pool, staff, locationId);
}

async function saveSwitch(pool: SqlPool, staff: Actor, locationId: string, body: Record<string, unknown>, now: Date): Promise<Result> {
  if (typeof body.on !== 'boolean') throw new CrmError(400, 'bad_setting', 'Say on or off.');
  const on = body.on;
  await withTx(pool, async db => {
    const was = (await db.query(`select class_limits_on from locations where id = $1 for no key update`, [locationId])).rows[0];
    if (!was) throw new CrmError(404, 'not_found', 'That school is not set up yet.');
    if (on && !was.class_limits_on && String(body.seen || '') !== (await preview(db, locationId, now)).seen) {
      throw new CrmError(409, 'look_again', 'The list of students changed. Read it again before you turn this on.');
    }
    await db.query(`update locations set class_limits_on = $2 where id = $1`, [locationId, on]);
    await recordSettingsChange(db, {
      locationId, section: 'memberships', by: staff.email,
      before: { 'Limit classes by membership': was.class_limits_on === true }, after: { 'Limit classes by membership': on },
    });
  });
  return view(pool, staff, locationId);
}

export async function handleClassAccessSettings(
  pool: SqlPool, actor: Actor | null, method: string, parts: string[], body: Record<string, unknown>, now = new Date(),
): Promise<Result> {
  const locationId = parts[2];
  const staff = assertSettingsAccess(actor, locationId);
  if (!isLvlupSchool(locationId)) throw new CrmError(409, 'go_ninja', 'Go Ninja classes are sold by the session, so there is no limit to set here.');
  if (method === 'GET') return parts[4] === 'preview' ? { status: 200, body: await preview(pool, locationId, now) } : view(pool, staff, locationId);
  if (!isOwnerActor(staff)) throw new CrmError(403, 'owner_only', 'Only an owner can change which classes a membership gives.');
  return parts[4] === 'switch' ? saveSwitch(pool, staff, locationId, body, now) : saveLists(pool, staff, locationId, body);
}
