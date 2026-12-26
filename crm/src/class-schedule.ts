/**
 * Class schedule BUILDER — the missing write side of scheduling.
 *
 * Classes are defined as recurring `class_templates` (weekday(s), local start, length,
 * capacity, credits, booking windows, …). Publishing a template MATERIALIZES concrete
 * dated `class_sessions` over a date window — and `class_sessions` is exactly what the
 * booking path (booking-capacity.ts) and the check-in path (door-checkin.ts) already
 * read, so the schedule you build is the one people book into and get checked in against.
 *
 * Gated by SCHEDULE_BUILDER_ENABLED (default off). While off, create/update/publish are
 * PREVIEW: they validate and report what WOULD be written, persist nothing, and never
 * charge or send. Reads (list templates/sessions) are always live.
 */
import type { Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { assertStaff, canSeeLocation } from './auth.ts';
import { isLocationId } from './automations.ts';
import { fillClasses, lockForRoom } from './class-seats.ts';
import { cancelLockedSession, restoreLockedSession, waitingFor } from './class-sessions.ts';
import { chicagoToday } from './dates.ts';
import { assertCanCancelClass, canCancelClass } from './owner-rules.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';

export type ScheduleBuilderEnv = { SCHEDULE_BUILDER_ENABLED?: string };

/** On only for the exact string '1'. Any other value keeps the builder preview-only. */
export function scheduleBuilderEnabled(env: ScheduleBuilderEnv | undefined): boolean {
  return env?.SCHEDULE_BUILDER_ENABLED === '1';
}

/** `class_templates.program` is the program_code enum. */
const PROGRAMS = ['taekwondo', 'mini_tigers', 'tigers', 'leadership', 'goninja'] as const;
// Must match the class_templates CHECK constraints (migration-defined).
const FEE_MODES = ['free', 'charge_everyone', 'members_free'];
const SESSION_KINDS = ['class', 'private', 'belt_test', 'seminar', 'open_mat', 'clinic'];

function requireStaff(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  return actor;
}
function requireSchool(actor: Actor, locationId: string) {
  if (!canSeeLocation(actor, locationId)) {
    throw new CrmError(403, 'forbidden', 'That school is outside your access.');
  }
}

function str(v: unknown): string { return String(v ?? '').trim(); }
function intOrNull(v: unknown): number | null {
  if (v == null || v === '') return null;
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? n : null;
}
function reqInt(v: unknown, field: string, min: number, max: number): number {
  const n = intOrNull(v);
  if (n == null || n < min || n > max) throw new CrmError(400, 'bad_field', `${field} must be a number from ${min} to ${max}.`);
  return n;
}
/** Local start time as HH:MM (24h). */
function cleanTime(v: unknown): string {
  const s = str(v);
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new CrmError(400, 'bad_time', 'start time must be HH:MM (24-hour).');
  return `${m[1].padStart(2, '0')}:${m[2]}`;
}
/** Weekdays: JS convention 0=Sun … 6=Sat (matches the builder engine's getUTCDay). */
function cleanWeekdays(v: unknown): number[] {
  const arr = Array.isArray(v) ? v : [];
  const out: number[] = [];
  for (const d of arr) {
    const n = Math.round(Number(d));
    if (Number.isInteger(n) && n >= 0 && n <= 6 && out.indexOf(n) < 0) out.push(n);
  }
  if (!out.length) throw new CrmError(400, 'no_weekdays', 'Pick at least one day of the week.');
  return out.sort((a, b) => a - b);
}
function cleanDate(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s + 'T12:00:00Z'))) {
    throw new CrmError(400, 'bad_date', 'Dates must be YYYY-MM-DD.');
  }
  return s;
}
function cleanProgram(v: unknown): string {
  const s = str(v);
  if ((PROGRAMS as readonly string[]).indexOf(s) < 0) throw new CrmError(400, 'bad_program', `program must be one of: ${PROGRAMS.join(', ')}.`);
  return s;
}

export type TemplateFields = {
  locationId: string; program: string; title: string;
  weekdays: number[]; startLocal: string; durationMin: number;
  capacity: number; waitlistCapacity: number;
  instructors: string[]; room: string | null; rankRange: string | null;
  ageMin: number | null; ageMax: number | null;
  creditWeight: number; creditProgram: string | null;
  feeMode: string; priceCents: number | null; dropInCents: number | null;
  bookOpenHours: number | null; bookCloseMin: number | null; cancelCutoffMin: number | null;
  sessionKind: string; planCodes: string[]; weekOfMonth: number | null;
  startsOn: string | null; endsOn: string | null; active: boolean;
};

/** Validate + normalize a template from the builder's body. Throws CrmError on bad input. */
export function cleanTemplate(body: Record<string, unknown>): TemplateFields {
  const locationId = str(body.locationId || body.location_id);
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'A valid school is required.');
  const title = str(body.title);
  if (!title || title.length > 120) throw new CrmError(400, 'bad_title', 'A title (1–120 chars) is required.');
  const feeMode = FEE_MODES.indexOf(str(body.feeMode || body.fee_mode)) >= 0 ? str(body.feeMode || body.fee_mode) : 'free';
  const sessionKind = SESSION_KINDS.indexOf(str(body.sessionKind || body.session_kind)) >= 0 ? str(body.sessionKind || body.session_kind) : 'class';
  const instructors = (Array.isArray(body.instructors) ? body.instructors : []).map(str).filter(Boolean).slice(0, 8);
  const planCodes = (Array.isArray(body.planCodes || body.plan_codes) ? (body.planCodes || body.plan_codes) as unknown[] : []).map(str).filter(Boolean).slice(0, 24);
  const creditWeightRaw = body.creditWeight ?? body.credit_weight;
  const creditWeight = creditWeightRaw == null || creditWeightRaw === '' ? 1 : Math.max(0, Math.min(10, Number(creditWeightRaw)));
  if (!Number.isFinite(creditWeight)) throw new CrmError(400, 'bad_credit', 'credit weight must be a number.');
  const ageMin = intOrNull(body.ageMin ?? body.age_min);
  const ageMax = intOrNull(body.ageMax ?? body.age_max);
  if (ageMin != null && ageMax != null && ageMin > ageMax) throw new CrmError(400, 'bad_age', 'min age cannot exceed max age.');
  const weekOfMonth = intOrNull(body.weekOfMonth ?? body.week_of_month);
  if (weekOfMonth != null && (weekOfMonth < 1 || weekOfMonth > 5)) throw new CrmError(400, 'bad_wom', 'week of month must be 1–5.');
  const startsOn = cleanDate(body.startsOn ?? body.starts_on);
  const endsOn = cleanDate(body.endsOn ?? body.ends_on);
  if (startsOn && endsOn && endsOn < startsOn) throw new CrmError(400, 'bad_range', 'ends-on cannot be before starts-on.');
  return {
    locationId,
    program: cleanProgram(body.program),
    title,
    weekdays: cleanWeekdays(body.weekdays),
    startLocal: cleanTime(body.startLocal ?? body.start_local ?? body.start),
    durationMin: reqInt(body.durationMin ?? body.duration_min ?? body.dur, 'duration', 5, 480),
    capacity: reqInt(body.capacity, 'capacity', 1, 500),
    waitlistCapacity: intOrNull(body.waitlistCapacity ?? body.waitlist_capacity) ?? 0,
    instructors,
    room: str(body.room) || null,
    rankRange: str(body.rankRange ?? body.rank_range) || null,
    ageMin, ageMax,
    creditWeight,
    creditProgram: str(body.creditProgram ?? body.credit_program) || null,
    feeMode,
    // These columns are NOT NULL in class_templates; default to the schema's own
    // defaults so an omitted field never violates the constraint.
    priceCents: intOrNull(body.priceCents ?? body.price_cents) ?? 0,
    dropInCents: intOrNull(body.dropInCents ?? body.drop_in_cents),
    bookOpenHours: intOrNull(body.bookOpenHours ?? body.book_open_hours) ?? 168,
    bookCloseMin: intOrNull(body.bookCloseMin ?? body.book_close_min) ?? 0,
    cancelCutoffMin: intOrNull(body.cancelCutoffMin ?? body.cancel_cutoff_min) ?? 120,
    sessionKind,
    planCodes,
    weekOfMonth,
    startsOn, endsOn,
    active: body.active === false ? false : true,
  };
}

/**
 * The concrete dates a template occurs on within [from, through], inclusive. Pure, so the
 * recurrence is unit-tested without a database. Weekday is JS 0=Sun…6=Sat, matching the
 * builder engine; week-of-month is ceil(day/7). Guarded at 5000 dates.
 */
export function occurrenceDates(
  tpl: { weekdays: number[]; weekOfMonth?: number | null; startsOn?: string | null; endsOn?: string | null },
  from: string,
  through: string,
): string[] {
  const start = Date.parse(from + 'T12:00:00Z');
  const end = Date.parse(through + 'T12:00:00Z');
  const out: string[] = [];
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return out;
  const wk = new Set((tpl.weekdays || []).map(Number));
  const lo = tpl.startsOn || null;
  const hi = tpl.endsOn || null;
  const wom = tpl.weekOfMonth ? Number(tpl.weekOfMonth) : null;
  const d = new Date(start);
  while (d.getTime() <= end && out.length <= 5000) {
    const iso = d.toISOString().slice(0, 10);
    const dow = d.getUTCDay();
    if (wk.has(dow) && (!lo || iso >= lo) && (!hi || iso <= hi)) {
      if (wom == null || Math.floor((d.getUTCDate() - 1) / 7) + 1 === wom) out.push(iso);
    }
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

const SELECT_TEMPLATE = `select id, location_id, program, title, weekdays, weekday,
  to_char(start_local, 'HH24:MI') as start_local, duration_min, capacity, waitlist_capacity,
  instructors, room, rank_range, age_min, age_max, trial_open, trial_program, credit_weight, credit_program, fee_mode,
  price_cents, drop_in_cents, book_open_hours, book_close_min, cancel_cutoff_min, session_kind,
  plan_codes, week_of_month, starts_on::text as starts_on, ends_on::text as ends_on, active, instructor,
  (select max(cs.occurrence_on)::text from class_sessions cs where cs.template_id = class_templates.id) as scheduled_through`;

export async function listTemplates(pool: Sql, actor: Actor | null, locationId?: string) {
  const staff = requireStaff(actor);
  const loc = str(locationId);
  if (loc) requireSchool(staff, loc);
  try {
    const rows = await pool.query(
      `${SELECT_TEMPLATE} from class_templates
       where ($1 = '' or location_id = $1) order by location_id, start_local`,
      [loc],
    );
    const scoped = rows.rows.filter(r => canSeeLocation(staff, String(r.location_id)));
    return { status: 200, body: { templates: scoped } };
  } catch (err) { throw rethrowDb(err); }
}

/** Insert a template. Gated: off ⇒ preview (nothing written). */
export async function createTemplate(env: ScheduleBuilderEnv, pool: SqlPool, actor: Actor | null, body: Record<string, unknown>) {
  const staff = requireStaff(actor);
  const t = cleanTemplate(body);
  requireSchool(staff, t.locationId);
  if (!scheduleBuilderEnabled(env)) {
    return { status: 200, body: { enabled: false, persisted: false, mode: 'preview' as const, template: t } };
  }
  const from = cleanDate(body.from);
  const through = cleanDate(body.through);
  if (from && through && through < from) throw new CrmError(400, 'bad_range', 'through cannot be before from.');
  try {
    return await withTx(pool, async db => {
      const id = await insertTemplate(db, t);
      const created = from && through ? (await addSessions(db, id, templateDates(t, from, through))) : 0;
      return { status: 201, body: { enabled: true, persisted: true, id, template: t, created } };
    });
  } catch (err) { throw rethrowDb(err); }
}

async function insertTemplate(db: Sql, t: TemplateFields): Promise<string> {
  const res = await db.query(
    `insert into class_templates
      (location_id, program, title, weekdays, weekday, start_local, duration_min, capacity,
       waitlist_capacity, instructors, room, rank_range, age_min, age_max, credit_weight,
       credit_program, fee_mode, price_cents, drop_in_cents, book_open_hours, book_close_min,
       cancel_cutoff_min, session_kind, plan_codes, week_of_month, starts_on, ends_on, active, instructor, desk_edited_at)
     values ($1,$2,$3,$4::int[],$5,$6::time,$7,$8,$9,$10::text[],$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24::text[],$25,$26,$27,$28,$29,now())
     returning id`,
    [t.locationId, t.program, t.title, t.weekdays, t.weekdays[0], t.startLocal, t.durationMin, t.capacity,
     t.waitlistCapacity, t.instructors, t.room, t.rankRange, t.ageMin, t.ageMax, t.creditWeight,
     t.creditProgram, t.feeMode, t.priceCents, t.dropInCents, t.bookOpenHours, t.bookCloseMin,
     t.cancelCutoffMin, t.sessionKind, t.planCodes, t.weekOfMonth, t.startsOn, t.endsOn, t.active, t.instructors[0] || null],
  );
  return String(res.rows[0].id);
}

/** The days a class runs in a window. A class that is switched off runs on none. */
export function templateDates(t: { weekdays: number[]; weekOfMonth?: number | null; startsOn?: string | null; endsOn?: string | null; active?: boolean }, from: string, through: string): string[] {
  return t.active === false ? [] : occurrenceDates(t, from, through);
}

/**
 * Adds the dated classes that are missing. A day the school is closed gets a canceled
 * class, so opening the day again brings it back.
 */
export async function addSessions(db: Sql, templateId: string, dates: string[]): Promise<number> {
  if (!dates.length) return 0;
  const res = await db.query(
    `insert into class_sessions
       (template_id, location_id, title, starts_at, ends_at, capacity, status, program,
        waitlist_capacity, age_min, age_max, occurrence_on, credit_weight, credit_program,
        fee_mode, price_cents, drop_in_cents, session_kind, book_open_hours, book_close_min, cancel_cutoff_min,
        cancelled_at, cancel_reason, cancelled_closure_id, desk_edited_at, trial_open, trial_program)
     select t.id, t.location_id, t.title,
            (day.on_day + t.start_local) at time zone 'America/Chicago',
            ((day.on_day + t.start_local) at time zone 'America/Chicago') + make_interval(mins => t.duration_min),
            t.capacity, case when shut.id is null then 'scheduled' else 'cancelled' end, t.program, t.waitlist_capacity, t.age_min, t.age_max, day.on_day,
            t.credit_weight, t.credit_program, t.fee_mode, t.price_cents, t.drop_in_cents, t.session_kind,
            t.book_open_hours, t.book_close_min, t.cancel_cutoff_min,
            case when shut.id is null then null else now() end, shut.note, shut.id,
            case when shut.id is null then null else now() end, t.trial_open, t.trial_program
       from class_templates t
       cross join unnest($2::date[]) as day(on_day)
       left join lateral (
         select c.id, c.note from class_closures c
          where c.closed_on = day.on_day and c.template_id is null and (c.location_id is null or c.location_id = t.location_id)
          order by c.created_at limit 1
       ) shut on true
      where t.id = $1
     on conflict (template_id, occurrence_on) where template_id is not null do nothing
     returning id`,
    [templateId, dates],
  );
  return res.rowCount || 0;
}

/** Why a class was canceled when its weekly class moved to other days. */
export const NOT_ON_SCHEDULE = 'No longer on the schedule';

const PUTS_BACK = 'This change puts back classes that were taken off the calendar. Only a manager or an owner can do that.';
const TAKES_OFF = 'This change takes classes off the calendar. Only a manager or an owner can do that.';

type SavedDays = { location_id: string; days: number[]; week_of_month: number | null; starts_on: string | null; ends_on: string | null; active: boolean };

/** True when a day the saved class still has ahead of it is gone from the edited one. */
function dropsDays(was: SavedDays, t: TemplateFields, today: string): boolean {
  if (!was.active || (was.ends_on && was.ends_on < today)) return false;
  const firstDay = was.starts_on && was.starts_on > today ? was.starts_on : today;
  return !t.active || t.locationId !== was.location_id
    || was.days.some(day => !t.weekdays.includes(day))
    || (t.weekOfMonth != null && t.weekOfMonth !== was.week_of_month)
    || (t.startsOn != null && t.startsOn > firstDay)
    || (t.endsOn != null && (!was.ends_on || t.endsOn < was.ends_on));
}

/**
 * Ending a weekly class cancels it as surely as canceling each day, and turning it back on
 * undoes that. Checked on the class itself, whether or not the edit also changes the calendar.
 */
async function assertMayEndOrBringBack(db: Sql, actor: Actor, templateId: string, was: SavedDays, t: TemplateFields) {
  if (canCancelClass(actor)) return;
  const today = chicagoToday();
  if (dropsDays(was, t, today)) assertCanCancelClass(actor, TAKES_OFF);
  if (!was.active && t.active) assertCanCancelClass(actor, PUTS_BACK);
  const gone = (await db.query(
    `select occurrence_on::text as on_day from class_sessions
      where template_id = $1 and status = 'cancelled' and cancel_reason = $2 and starts_at > now() order by 1`,
    [templateId, NOT_ON_SCHEDULE],
  )).rows.map(row => String(row.on_day));
  if (!gone.length) return;
  const last = gone[gone.length - 1];
  const before = new Set(templateDates({ weekdays: was.days, weekOfMonth: was.week_of_month, startsOn: was.starts_on, endsOn: was.ends_on, active: was.active }, gone[0], last));
  const after = new Set(templateDates(t, gone[0], last));
  if (gone.some(day => after.has(day) && !before.has(day))) assertCanCancelClass(actor, PUTS_BACK);
}

/**
 * Brings the classes already on the calendar, from one day on, in line with the edited
 * class. A day given its own time or name keeps it and is reported back. A day the class no
 * longer runs is canceled and its bookings freed. Spots never drop below the people booked.
 */
async function applyToFuture(db: Sql, actor: Actor, templateId: string, t: TemplateFields, from: string) {
  // Locked in id order, as a family booking two classes does. The list below is by day.
  const waits = await lockForRoom(db, { sessionIds: (await db.query(
    `select id from class_sessions where template_id = $1 and occurrence_on >= $2::date and starts_at > now()`, [templateId, from],
  )).rows.map(row => String(row.id)) });
  await db.query(`select id from class_sessions where template_id = $1 and occurrence_on >= $2::date and starts_at > now() order by id for update`, [templateId, from]);
  const rows = (await db.query(
    `select id, occurrence_on::text as on_day, status, detached, cancel_reason, location_id,
            starts_at <> (occurrence_on + $3::time) at time zone 'America/Chicago' as moves
       from class_sessions
      where template_id = $1 and occurrence_on >= $2::date and starts_at > now()
      order by occurrence_on, id for update`,
    [templateId, from, t.startLocal],
  )).rows;
  const through = rows.reduce((last: string, row) => (String(row.on_day) > last ? String(row.on_day) : last), from);
  const dates = templateDates(t, from, through);
  const runs = new Set(dates);
  let canceled = 0;
  let people = 0;
  const update: string[] = [];
  const moved: string[] = [];
  const leftAlone: string[] = [];
  for (const row of rows) {
    const id = String(row.id);
    if (!runs.has(String(row.on_day))) {
      if (row.status !== 'scheduled') continue;
      // Dropping a weekday or ending a class early cancels classes too.
      assertCanCancelClass(actor, TAKES_OFF);
      people += await cancelLockedSession(db, actor, id, String(row.location_id), NOT_ON_SCHEDULE);
      canceled += 1;
      continue;
    }
    if (row.status === 'cancelled' && row.cancel_reason === NOT_ON_SCHEDULE) {
      assertCanCancelClass(actor, PUTS_BACK);
      await restoreLockedSession(db, actor, id, String(row.location_id));
    }
    if (row.detached) {
      if (row.status === 'scheduled') leftAlone.push(String(row.on_day));
      continue;
    }
    update.push(id);
    if (row.moves) moved.push(id);
  }
  const changed = await db.query(
    `update class_sessions cs
        set title = t.title, program = t.program,
            starts_at = (cs.occurrence_on + t.start_local) at time zone 'America/Chicago',
            ends_at = ((cs.occurrence_on + t.start_local) at time zone 'America/Chicago') + make_interval(mins => t.duration_min),
            capacity = case when cs.own_capacity then cs.capacity
              else greatest(t.capacity, (select count(*)::int from bookings b where b.session_id = cs.id and b.status = 'booked')) end,
            trial_open = case when cs.location_id like 'goninja%' then cs.trial_open else t.trial_open end, trial_program = t.trial_program,
            waitlist_capacity = t.waitlist_capacity, age_min = t.age_min, age_max = t.age_max,
            credit_weight = t.credit_weight, credit_program = t.credit_program, fee_mode = t.fee_mode,
            price_cents = t.price_cents, drop_in_cents = t.drop_in_cents, session_kind = t.session_kind,
            book_open_hours = t.book_open_hours, book_close_min = t.book_close_min,
            cancel_cutoff_min = t.cancel_cutoff_min, desk_edited_at = now()
       from class_templates t
      where t.id = cs.template_id and cs.id = any($1::uuid[])
      returning cs.capacity > t.capacity and not cs.own_capacity as kept_larger`,
    [update],
  );
  const added = await addSessions(db, templateId, dates);
  await fillClasses(db, waits);
  return {
    changed: changed.rowCount || 0, added, canceled, people,
    keptLarger: changed.rows.filter(row => row.kept_larger === true).length,
    leftAlone,
    oldTime: await waitingFor(db, moved),
  };
}

export async function updateTemplate(env: ScheduleBuilderEnv, pool: SqlPool, actor: Actor | null, id: string, body: Record<string, unknown>) {
  const staff = requireStaff(actor);
  const templateId = assertUuid(id);
  const t = cleanTemplate(body);
  requireSchool(staff, t.locationId);
  if (!scheduleBuilderEnabled(env)) {
    return { status: 200, body: { enabled: false, persisted: false, mode: 'preview' as const, id: templateId, template: t } };
  }
  const future = body.applyTo === 'future';
  const from = cleanDate(body.from) || chicagoToday();
  try {
    return await withTx(pool, async db => {
      const owner = await db.query(
        `select location_id, coalesce(nullif(weekdays, '{}'), array[weekday])::int[] as days, week_of_month,
                starts_on::text as starts_on, ends_on::text as ends_on, active is not false as active
           from class_templates where id = $1 for update`, [templateId]);
      if (!owner.rowCount) throw new CrmError(404, 'not_found', 'That class is not on file.');
      requireSchool(staff, String(owner.rows[0].location_id));
      if (future && String(owner.rows[0].location_id) !== t.locationId) {
        throw new CrmError(400, 'school_change', 'A class stays at its school. Copy it to the other school instead.');
      }
      await assertMayEndOrBringBack(db, staff, templateId, owner.rows[0] as SavedDays, t);
      await db.query(
        `update class_templates set location_id=$2, program=$3, title=$4, weekdays=$5::int[], weekday=$6,
           start_local=$7::time, duration_min=$8, capacity=$9, waitlist_capacity=$10, instructors=$11::text[],
           room=$12, rank_range=$13, age_min=$14, age_max=$15, credit_weight=$16, credit_program=$17,
           fee_mode=$18, price_cents=$19, drop_in_cents=$20, book_open_hours=$21, book_close_min=$22,
           cancel_cutoff_min=$23, session_kind=$24, plan_codes=$25::text[], week_of_month=$26,
           starts_on=$27, ends_on=$28, active=$29, instructor=$30, desk_edited_at=now()
         where id = $1`,
        [templateId, t.locationId, t.program, t.title, t.weekdays, t.weekdays[0], t.startLocal, t.durationMin,
         t.capacity, t.waitlistCapacity, t.instructors, t.room, t.rankRange, t.ageMin, t.ageMax, t.creditWeight,
         t.creditProgram, t.feeMode, t.priceCents, t.dropInCents, t.bookOpenHours, t.bookCloseMin,
         t.cancelCutoffMin, t.sessionKind, t.planCodes, t.weekOfMonth, t.startsOn, t.endsOn, t.active, t.instructors[0] || null],
      );
      const sessions = future ? await applyToFuture(db, staff, templateId, t, from) : undefined;
      return { status: 200, body: { enabled: true, persisted: true, id: templateId, template: t, ...(sessions ? { sessions } : {}) } };
    });
  } catch (err) { throw rethrowDb(err); }
}

/**
 * Publish a template: materialize class_sessions for each occurrence in [from, through].
 * Idempotent on (template_id, occurrence_on). starts_at is built from the occurrence date +
 * the template's local time in America/Chicago. Gated: off ⇒ preview the dates, write nothing.
 */
export async function publishTemplate(env: ScheduleBuilderEnv, pool: SqlPool, actor: Actor | null, id: string, body: Record<string, unknown>) {
  const staff = requireStaff(actor);
  const templateId = assertUuid(id);
  const from = cleanDate(body.from) || '';
  const through = cleanDate(body.through) || '';
  if (!from || !through) throw new CrmError(400, 'bad_range', 'from and through dates are required.');
  if (through < from) throw new CrmError(400, 'bad_range', 'through cannot be before from.');
  try {
    const tpl = await pool.query(`${SELECT_TEMPLATE} from class_templates where id = $1`, [templateId]);
    if (!tpl.rowCount) throw new CrmError(404, 'not_found', 'That class is not on file.');
    const row = tpl.rows[0];
    requireSchool(staff, String(row.location_id));
    const weekdays = Array.isArray(row.weekdays) && row.weekdays.length ? (row.weekdays as number[]) : [Number(row.weekday)];
    const dates = templateDates({ weekdays, weekOfMonth: row.week_of_month, startsOn: row.starts_on, endsOn: row.ends_on, active: row.active !== false }, from, through);
    if (!scheduleBuilderEnabled(env)) {
      return { status: 200, body: { enabled: false, persisted: false, mode: 'preview' as const, id: templateId, wouldCreate: dates.length, dates: dates.slice(0, 60) } };
    }
    const created = await addSessions(pool, templateId, dates);
    return { status: 200, body: { enabled: true, persisted: true, id: templateId, matched: dates.length, created, skipped: dates.length - created } };
  } catch (err) { throw rethrowDb(err); }
}

/**
 * Copies a school's recurring classes to another school of the same brand and puts them on
 * its calendar. A class already there at the same time, by the same name, is skipped, so a
 * second press adds nothing. The teacher is left blank, because staff differ by school.
 */
export async function copyTemplates(env: ScheduleBuilderEnv, pool: SqlPool, actor: Actor | null, body: Record<string, unknown>) {
  const staff = requireStaff(actor);
  const fromSchool = str(body.fromLocationId);
  const toSchool = str(body.toLocationId);
  if (!isLocationId(fromSchool) || !isLocationId(toSchool) || fromSchool === toSchool) throw new CrmError(400, 'bad_location', 'Pick two different schools.');
  requireSchool(staff, fromSchool);
  requireSchool(staff, toSchool);
  if (fromSchool.startsWith('goninja') !== toSchool.startsWith('goninja')) {
    throw new CrmError(400, 'other_brand', 'Classes can only be copied between LVLUP schools, or between Go Ninja schools.');
  }
  const from = cleanDate(body.from) || chicagoToday();
  const through = cleanDate(body.through);
  if (!through || through < from) throw new CrmError(400, 'bad_range', 'Pick the last day to add classes for.');
  if (!scheduleBuilderEnabled(env)) return { status: 200, body: { enabled: false, persisted: false } };
  try {
    return await withTx(pool, async db => {
      await db.query(`select id from locations where id = $1 for no key update`, [toSchool]);
      const source = (await db.query(`${SELECT_TEMPLATE} from class_templates where location_id = $1 and active order by start_local, title`, [fromSchool])).rows;
      let copied = 0;
      let sessions = 0;
      for (const row of source) {
        const weekdays = Array.isArray(row.weekdays) && row.weekdays.length ? row.weekdays : [row.weekday];
        const t = cleanTemplate({ ...row, weekdays, location_id: toSchool, starts_on: null, instructors: [] });
        if (t.endsOn && t.endsOn < from) continue;
        const there = await db.query(
          `select 1 from class_templates where location_id = $1 and active and lower(title) = lower($2) and start_local = $3::time
              and coalesce(weekdays, array[weekday]) && $4::smallint[] limit 1`,
          [toSchool, t.title, t.startLocal, t.weekdays],
        );
        if (there.rowCount) continue;
        const id = await insertTemplate(db, t);
        await db.query(`update class_templates set trial_open = $2, trial_program = $3 where id = $1`, [id, row.trial_open === true, row.trial_program]);
        sessions += await addSessions(db, id, templateDates(t, from, through));
        copied += 1;
      }
      return { status: 200, body: { enabled: true, persisted: true, copied, skipped: source.length - copied, sessions } };
    });
  } catch (err) { throw rethrowDb(err); }
}

export function isClassSchedulePath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'schedule') return false;
  return parts[2] === 'templates' || (method === 'POST' && parts[2] === 'copy' && parts.length === 3);
}

export function isClassSessionListPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'schedule' && parts[2] === 'sessions';
}

/**
 * GET    /v1/schedule/templates           list (optionally ?locationId=)
 * POST   /v1/schedule/templates           create
 * PATCH  /v1/schedule/templates/:id       update; applyTo 'future' + from also changes the classes on the calendar
 * POST   /v1/schedule/templates/:id/publish   materialize sessions over {from, through}
 * POST   /v1/schedule/copy                { fromLocationId, toLocationId, from, through }
 */
export async function handleClassSchedule(ctx: {
  method: string; parts: string[]; actor: Actor | null; pool: SqlPool;
  env: ScheduleBuilderEnv; search: URLSearchParams; body: Record<string, unknown>;
}): Promise<{ status: number; body: unknown }> {
  const { method, parts, body } = ctx;
  const id = parts[3];
  if (parts[2] === 'copy') return copyTemplates(ctx.env, ctx.pool, ctx.actor, body);
  if (!id) {
    if (method === 'GET') return listTemplates(ctx.pool, ctx.actor, ctx.search.get('locationId') || '');
    if (method === 'POST') return createTemplate(ctx.env, ctx.pool, ctx.actor, body);
    return { status: 405, body: { error: { code: 'method', message: 'Method not allowed.' } } };
  }
  if (parts[4] === 'publish' && method === 'POST') return publishTemplate(ctx.env, ctx.pool, ctx.actor, id, body);
  if (!parts[4] && method === 'PATCH') return updateTemplate(ctx.env, ctx.pool, ctx.actor, id, body);
  return { status: 405, body: { error: { code: 'method', message: 'Method not allowed.' } } };
}
