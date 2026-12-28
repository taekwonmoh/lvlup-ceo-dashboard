/**
 * Tells a private lesson instructor, by email and by text, when a lesson is booked, moved, canceled,
 * or given to somebody else, and reminds them the evening before. Off until an owner turns
 * lesson_alerts on.
 *
 * Nothing that books or cancels calls this. The 5 minute job looks at the lessons on the calendar and
 * compares them with what each instructor was last told (lesson_alert_state), so a family, the front
 * desk, the register, a move, an edit of the slot, and the undo of any of them all count the same.
 * The message and the new "last told" are saved in one transaction, so a crash can neither lose a
 * message nor write it twice. Sending comes after that, one saved message at a time.
 *
 * A change has to stay the same from one look to the next, so a booking that is undone right away
 * says nothing and a move is one message. What a GymDesk load wrote is taken as already told, once.
 * A slot "reserved for Riley" is a lesson until Riley has been on its roster. After that the name is
 * only what was left behind, until staff write another one.
 * A text waits from 9 PM to 8 AM, and then says only what is still different.
 */
import { chicagoInstant, chicagoToday } from './dates.ts';
import { isMadeUpEmail, isValidEmail } from './email-send.ts';
import { rosterPayments } from './event-orders.ts';
import { changeWords, nameWords, reminderWords, reservedName, reservedStudent, shortName, SOMEONE, type AlertKind, type AlertWords, type Attendee, type LessonAt, type Paid } from './lesson-alert-words.ts';
import { noticeDepsFor } from './member-notices.ts';
import { deliverOutbound, inQuietHours, type OutboundDeps, type OutboundEnv } from './outbound.ts';
import { hostLocationIdForSlot, isPrivateLessonRow, isReservedPrivateLesson } from './private-lessons.ts';
import { FRESH, withTx, type Sql, type SqlPool } from './query.ts';
import { schoolSender } from './school-senders.ts';

export type Channel = 'email' | 'sms';
/** How the GymDesk load marks what it wrote (registrations-import.ts, which the Worker does not carry). */
const IMPORT_SOURCE = 'gymdesk_import';
const CHANNELS: Channel[] = ['email', 'sms'];
const MINUTE = 60_000;
/** A change is told once it has looked the same this long. A little under the 5 minutes between looks. */
const SETTLED = 4 * MINUTE;
/** Somebody who keeps changing it does not hold the message back longer than this. */
const LONGEST_WAIT = 20 * MINUTE;
/** A lesson this close is told right away. */
const SOON = 60 * MINUTE;
const REMIND_FROM = 18 * 60;
const REMIND_TEXT_UNTIL = 21 * 60;
const TRIES = 5;
/** A message somebody took and never finished. A run ends long before this. */
const LEFT_BEHIND = 10 * MINUTE;
const KEEP_DAYS = 60;

type Lesson = {
  event: string; instructor: string | null; day: string; start: string | null; end: string | null;
  /** Whose name is on the message, and where the lesson is held. */
  school: string; place: string;
  student: string; person: string | null;
};
/** On a slot: the "reserved for" name that somebody on the roster has stood for, and the last move away from it that counted. */
type Used = { name: string | null; move: string | null };
type State = { key: string; channel: Channel; told: Lesson | null; seen: string; seenAt: number; since: number | null; batch: string; used: Used | null };
type Seen = {
  key: string; lesson: Lesson | null; batch: string; imported: boolean; row: Record<string, any>;
  /** A sign-up: every first name this student may be called. */
  firsts: string[];
  used: Used | null;
  /** A slot whose student was moved away since the last look: that sign-up. */
  movedTo?: string;
};
type Instructor = { id: string; name: string; patterns: string[]; schools: string[]; price: number | null; email: string | null; mobile: string | null };

export type LessonAlertRun = { on: boolean; written: number; sent: number; failed: number };

/** The hour and minute of a time as events keep it, "16:00", or "4:00 PM" from an old file. */
function hhmm(value: unknown): string | null {
  const [, hour, minute, half] = /^\s*(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap]m)?/i.exec(String(value ?? '')) || [];
  if (hour == null) return null;
  const h = half ? (Number(hour) % 12) + (/p/i.test(half) ? 12 : 0) : Number(hour);
  return h > 23 || Number(minute) > 59 ? null : `${String(h).padStart(2, '0')}:${minute}`;
}

/** When it starts. A lesson with no time counts until the end of its day. */
const startOf = (lesson: Lesson) => chicagoInstant(lesson.day, lesson.start || '23:59').getTime();
const firstWord = (name: string) => name.split(' ')[0].toLowerCase();
const firstsOf = (row: Record<string, any>) => [row.legal_first, row.preferred_name, row.child_name, row.guardian_name].flatMap(name => nameWords(name).slice(0, 1));
/** Whether a sign-up can be the one a slot is reserved for. A nickname with the same last name counts too. */
const canBe = (row: Record<string, any>, reserved: string) => !reserved
  || [row.legal_first, row.preferred_name, row.last_name, row.child_name, row.guardian_name].some(name => nameWords(name).some(word => reserved.split(' ').includes(word)));
const isSlot = (key: string) => key.startsWith('slot:');
/** Two of these the same: nothing an instructor needs to hear. A spelling fixed on a name is not a change. */
const markOf = (key: string, lesson: Lesson | null) => lesson
  ? [lesson.instructor, lesson.day, lesson.start, lesson.end, lesson.place, isSlot(key) ? firstWord(lesson.student) : ''].join('|') : '';

/** The name on the slot wins over the saved instructor when it names somebody else: staff change the instructor by renaming it. */
export function instructorOf(row: { instructor_id?: unknown; name?: unknown }, all: Array<Pick<Instructor, 'id' | 'patterns'>>): string | null {
  const saved = row.instructor_id ? String(row.instructor_id) : null;
  const name = String(row.name || '').replace(/reserved for.*$/i, '').toLowerCase();
  const hits = all.map(one => ({ id: one.id, size: Math.max(0, ...one.patterns.filter(p => p && name.includes(p)).map(p => p.length)) })).filter(one => one.size);
  if (!hits.length || hits.some(one => one.id === saved)) return saved;
  const best = Math.max(...hits.map(one => one.size));
  const top = hits.filter(one => one.size === best);
  return top.length === 1 ? top[0].id : saved;
}

export async function loadInstructors(db: Sql): Promise<Instructor[]> {
  return (await db.query(
    `select i.id::text as id, i.display_name, i.match_patterns, i.location_ids, i.default_price_cents, c.mobile, c.by_email, c.by_text,
            case when s.active then s.email end as email
       from private_lesson_instructors i
       left join instructor_alert_contacts c on c.instructor_id = i.id
       left join staff_users s on s.id = i.staff_user_id
      where true ${FRESH}`)).rows.map(row => ({
    id: String(row.id), name: String(row.display_name || ''),
    patterns: (row.match_patterns || []).map((p: unknown) => String(p).trim().toLowerCase()).filter(Boolean),
    schools: (row.location_ids || []).map(String), price: row.default_price_cents == null ? null : Number(row.default_price_cents),
    email: row.by_email && isValidEmail(row.email) && !isMadeUpEmail(row.email) ? String(row.email) : null,
    mobile: row.by_text && row.mobile ? String(row.mobile) : null,
  }));
}

type Move = { id: string; reg: string; name: string; row: Record<string, any> };
/** Who staff moved off these slots, and what each slot was called then. The oldest first. */
async function movedOff(db: Sql, events: string[]): Promise<Map<string, Move[]>> {
  const out = new Map<string, Move[]>();
  if (!events.length) return out;
  const rows = (await db.query(
    `select a.id::text as id, a.entity_id::text as reg, a.detail->>'fromEventId' as event, a.detail->>'fromEventName' as name,
            m.first_name as legal_first, m.preferred_name, m.last_name, l.child_name, l.guardian_name
       from audit_log a
       join event_registrations r on r.id = a.entity_id
       left join members m on m.id = r.member_id
       left join leads l on l.id = r.lead_id
      where a.action = 'registration_moved' and a.detail->>'fromEventId' = any($1::text[]) ${FRESH}
      order by a.at, a.id`, [events])).rows;
  for (const row of rows) out.set(row.event, [...(out.get(row.event) || []), { id: row.id, reg: row.reg, name: String(row.name || ''), row }]);
  return out;
}

/** Every sign-up on a private lesson from today on, and the ones we told somebody about before. Canceled ones too. */
async function loadLessons(db: Sql, instructors: Instructor[], today: string, states: State[]): Promise<Map<string, Seen>> {
  const known = new Map(states.map(state => [state.key, state]));
  const rows = (await db.query(
    `select r.id::text as reg, r.status, r.source, coalesce(r.import_batch, '') as reg_batch, r.payment_status, r.amount_paid_cents, r.order_id,
            r.member_id::text as member_id, r.lead_id::text as lead_id,
            coalesce(nullif(btrim(m.preferred_name), ''), m.first_name) as first_name, m.last_name, m.first_name as legal_first, m.preferred_name,
            coalesce(nullif(btrim(l.child_name), ''), l.guardian_name) as lead_name, l.child_name, l.guardian_name,
            e.id::text as event, e.name, e.location_id, coalesce(e.starts_on, e.ends_on)::text as day, e.start_time, e.end_time,
            e.instructor_id::text as instructor_id, e.cancelled_at, coalesce(e.import_batch, '') as event_batch,
            coalesce(e.member_price_cents, e.price_cents) as price
       from events e
       left join event_registrations r on r.event_id = e.id
       left join members m on m.id = r.member_id
       left join leads l on l.id = r.lead_id
      where ((coalesce(e.starts_on, e.ends_on) >= $1::date and (e.instructor_id is not null or e.name ~* 'private\\s+lesson'))
             or 'slot:' || e.id::text = any($2::text[]) or 'reg:' || r.id::text = any($2::text[])) ${FRESH}
      order by e.id, r.id`, [today, [...known.keys()]])).rows;
  const lessonOf = (row: Record<string, any>, student: string, person: string | null): Lesson | null => {
    if (row.cancelled_at || !row.day || !isPrivateLessonRow(row)) return null;
    const instructor = instructorOf(row, instructors);
    const home = instructors.find(one => one.id === instructor)?.schools[0];
    const school = [row.location_id, home, 'waunakee'].map(id => String(id || '')).find(id => schoolSender(id))!;
    const host = String(hostLocationIdForSlot(row.name, school));
    return {
      event: row.event, instructor, day: row.day, start: hhmm(row.start_time), end: hhmm(row.end_time),
      school, place: host, student: student || SOMEONE, person,
    };
  };
  const out = new Map<string, Seen>();
  const byEvent = new Map<string, Record<string, any>[]>();
  for (const row of rows) byEvent.set(row.event, [...(byEvent.get(row.event) || []), row]);
  const going = (row: Record<string, any>) => row.reg && row.status === 'registered';
  const moves = await movedOff(db, [...byEvent].filter(([, on]) => isReservedPrivateLesson(on[0].name) && !on.some(going)).map(([event]) => event));
  for (const [event, on] of byEvent) {
    for (const row of on) {
      if (!row.reg) continue;
      const [first, ...rest] = String(row.lead_name || '').trim().split(/\s+/);
      const student = row.member_id ? shortName(row.first_name, row.last_name) : shortName(first, rest[rest.length - 1]);
      out.set(`reg:${row.reg}`, {
        key: `reg:${row.reg}`, row, imported: row.source === IMPORT_SOURCE, batch: `${event}|${row.event_batch}|${row.reg_batch}`, firsts: firstsOf(row), used: null,
        lesson: going(row) ? lessonOf(row, student, row.member_id ? `member:${row.member_id}` : `lead:${row.lead_id}`) : null,
      });
    }
    // "Reserved for Riley" with nobody on the roster is a lesson too. Not when Riley was on it, and was canceled or moved, and only the name was left behind.
    const [slot] = on;
    const key = `slot:${event}`;
    const name = isReservedPrivateLesson(slot.name) ? reservedName(slot.name) : null;
    const before = known.get(key)?.used;
    const all = moves.get(event) || [];
    const moved = all.slice(all.findIndex(move => move.id === before?.move) + 1).reverse()
      .find(move => isReservedPrivateLesson(move.name) && reservedName(move.name) === name && canBe(move.row, name!));
    const used = name !== null && (before?.name === name || !!moved
      // Canceled before we ever looked at it counts too. A cancel we saw was under the name the slot had then.
      || on.some(row => row.reg && (going(row) || (row.status === 'cancelled' && !known.has(`reg:${row.reg}`))) && canBe(row, name)));
    out.set(key, {
      key, row: { ...slot, reg: null }, imported: !!slot.event_batch, batch: `${event}|${slot.event_batch}|`, firsts: [],
      used: { name: used ? name : null, move: all[all.length - 1]?.id ?? before?.move ?? null }, ...(moved ? { movedTo: `reg:${moved.reg}` } : {}),
      lesson: name !== null && !used && !on.some(going) ? lessonOf(slot, reservedStudent(slot.name), null) : null,
    });
  }
  return out;
}

/** Every lesson with a student on it from now on, for the settings screen. */
export async function bookedLessons(db: Sql, now: Date): Promise<Array<{ instructor: string | null; school: string }>> {
  const seen = await loadLessons(db, await loadInstructors(db), chicagoToday(now), await loadStates(db, now));
  return [...seen.values()].flatMap(({ lesson }) => lesson && startOf(lesson) > now.getTime() ? [{ instructor: lesson.instructor, school: lesson.school }] : []);
}

async function loadStates(db: Sql, now: Date): Promise<State[]> {
  return (await db.query(`select * from lesson_alert_state where true ${FRESH}`)).rows.map(row => ({
    key: String(row.sign_up), channel: row.channel as Channel, told: row.told as Lesson | null, seen: String(row.seen || ''),
    seenAt: row.seen_at ? new Date(row.seen_at).getTime() : now.getTime(), since: row.since ? new Date(row.since).getTime() : null,
    batch: String(row.batch), used: row.used as Used | null,
  }));
}

/** The mark of every GymDesk load so far. Each load has its own. */
async function loadMarks(db: Sql): Promise<string[]> {
  return (await db.query(
    `select import_batch as mark from events where import_batch is not null union select import_batch from event_registrations where import_batch is not null`)).rows.map(row => String(row.mark));
}

/**
 * What a GymDesk load wrote since the last look. A staff move to a slot from an older load is not that,
 * and neither is a loaded lesson we have no state for because its day had passed: staff gave it a new day.
 */
function loadedSince(state: State | undefined, seen: Seen, fresh: Set<string>): boolean {
  if (!state) return seen.imported && seen.batch.split('|').slice(1).some(mark => fresh.has(mark));
  const [event, slotBatch, regBatch] = state.batch.split('|');
  const [nowEvent, nowSlot, nowReg] = seen.batch.split('|');
  return (!!nowReg && nowReg !== regBatch) || (!!nowSlot && nowEvent === event && nowSlot !== slotBatch);
}

const paidOf = (cents: number, back: number, refunded: number): Paid => cents > back ? 'paid' : refunded > 0 ? 'refunded' : 'unpaid';

/** Whether each sign-up is paid, as the roster shows it. Never an amount. A sign-up from GymDesk may be paid there and not here, so it is never called unpaid. */
async function paidWords(db: Sql, seen: Seen[], instructors: Instructor[]): Promise<Map<string, Paid>> {
  const out = new Map<string, Paid>();
  const rosters = new Map<string, Awaited<ReturnType<typeof rosterPayments>>['paid']>();
  for (const { key, row } of seen) {
    if (isSlot(key)) { out.set(key, 'unknown'); continue; }
    if (!rosters.has(row.event)) rosters.set(row.event, await attempt(db, `payments of ${row.event}`, async () => (await rosterPayments(db, row.event)).paid) || new Map());
    const pay = rosters.get(row.event)!.get(row.reg);
    const price = row.price ?? instructors.find(one => one.id === instructorOf(row, instructors))?.price;
    out.set(key, pay && pay.amountCents > 0 ? paidOf(pay.paymentCents || pay.amountCents, pay.refundedCents + pay.returnedCents + pay.disputedCents, pay.refundedCents)
      : row.payment_status === 'paid' || row.payment_status === 'free' || row.payment_status === 'refunded' ? row.payment_status
        : Number(row.amount_paid_cents) > 0 ? 'paid' : row.payment_status === 'unknown' || price == null ? 'unknown'
          : Number(price) === 0 ? 'free' : row.source || row.order_id ? 'unknown' : 'unpaid');
  }
  return out;
}

const atOf = (lesson: Lesson): LessonAt => ({ day: lesson.day, start: lesson.start, end: lesson.end, place: lesson.place });

type Draft = { kind: AlertKind; instructor: string; channel: Channel; lesson: Lesson; was?: Lesson; keys: string[]; students: string[] };

async function writeOut(db: Sql, now: Date, row: { kind: AlertKind; instructor: string; channel: Channel; school: string; words: AlertWords; goodUntil: Date; once?: string }): Promise<number> {
  const mail = row.channel === 'email';
  return (await db.query(
    `insert into lesson_alert_outbox (instructor_id, kind, channel, location_id, subject, body, html, once_key, good_until, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) on conflict (channel, once_key) where once_key is not null do nothing`,
    [row.instructor, row.kind, row.channel, row.school, mail ? row.words.subject : '', mail ? row.words.text : row.words.phoneText, mail ? row.words.html : null,
      row.once || null, row.goodUntil.toISOString(), now.toISOString()])).rowCount || 0;
}

/** Inside a transaction. What the database refuses about one lesson is skipped and logged, and the rest goes on. Never a name in the log. */
async function attempt<T>(db: Sql, what: string | null, work: () => Promise<T>): Promise<T | null> {
  await db.query('savepoint one_lesson');
  try {
    const out = await work();
    await db.query('release savepoint one_lesson');
    return out;
  } catch (err) {
    await db.query('rollback to savepoint one_lesson');
    if (what) console.error(JSON.stringify({ event: 'lesson_alert_skipped', what, code: String((err as { code?: unknown }).code || (err as Error).name) }));
    return null;
  }
}

const stateId = (state: { key: string; channel: Channel }) => `${state.channel} ${state.key}`;

/** Gives back the ones that could not be saved. Nothing may be sent about those: it would go out again at every look. */
async function saveStates(db: Sql, rows: State[], gone: Array<{ key: string; channel: Channel }>): Promise<Set<string>> {
  const refused = new Set<string>();
  const write = async (some: State[]) => (await db.query(
    `insert into lesson_alert_state (sign_up, channel, told, seen, seen_at, since, batch, used)
     select x.key, x.channel, x.told, x.seen, to_timestamp(x.seen_ms / 1000.0), to_timestamp(x.since_ms / 1000.0), x.batch, x.used
       from jsonb_to_recordset($1::jsonb) as x(key text, channel text, told jsonb, seen text, seen_ms double precision, since_ms double precision, batch text, used jsonb)
     on conflict (sign_up, channel) do update set told = excluded.told, seen = excluded.seen, seen_at = excluded.seen_at, since = excluded.since, batch = excluded.batch, used = excluded.used`,
    [JSON.stringify(some.map(row => ({ key: row.key, channel: row.channel, told: row.told, seen: row.seen, seen_ms: row.seenAt, since_ms: row.since, batch: row.batch, used: row.used })))])).rowCount;
  if (rows.length && await attempt(db, null, () => write(rows)) === null) {
    for (const row of rows) if (await attempt(db, stateId(row), () => write([row])) === null) refused.add(stateId(row));
  }
  if (gone.length) {
    await db.query(
      `delete from lesson_alert_state s using jsonb_to_recordset($1::jsonb) as x(key text, channel text) where s.sign_up = x.key and s.channel = x.channel`,
      [JSON.stringify(gone)]);
  }
  return refused;
}

/** Everything on the calendar now counts as told. Nobody hears about it except in the reminder. */
export async function startLessonAlerts(db: Sql, now: Date): Promise<void> {
  const seen = await loadLessons(db, await loadInstructors(db), chicagoToday(now), []);
  await db.query(`delete from lesson_alert_state`);
  await saveStates(db, [...seen.values()].flatMap(one => CHANNELS.map(channel =>
    ({ key: one.key, channel, told: one.lesson, seen: markOf(one.key, one.lesson), seenAt: now.getTime(), since: null, batch: one.batch, used: one.used }))), []);
  await db.query(`update lesson_alert_settings set baseline_at = $1, loads = $2`, [now.toISOString(), await loadMarks(db)]);
}

/** Off: nothing that waits goes out later, and turning it on again starts fresh. */
export async function stopLessonAlerts(db: Sql, now: Date): Promise<void> {
  await db.query(`delete from lesson_alert_state`);
  await db.query(`update lesson_alert_outbox set status = 'off', reason = 'switched_off', done_at = $1 where status = 'waiting'`, [now.toISOString()]);
  await db.query(`update lesson_alert_settings set baseline_at = null`);
}

const minutesNow = (now: Date) => {
  const [hour, minute] = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Chicago', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now).split(':');
  return Number(hour) * 60 + Number(minute);
};
const nextDay = (day: string) => new Date(Date.parse(`${day}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** Compare, and write what has to be said. One run at a time. */
async function look(pool: SqlPool, env: OutboundEnv | undefined, now: Date): Promise<number> {
  return withTx(pool, async db => {
    const mine = (await db.query(
      `select s.baseline_at, s.loads, f.enabled from lesson_alert_settings s, crm_feature_flags f where s.id and f.key = 'lesson_alerts' for update of s skip locked`)).rows[0];
    if (!mine?.enabled) return 0;
    if (!mine.baseline_at) { await startLessonAlerts(db, now); return 0; }

    const at = now.getTime();
    const today = chicagoToday(now);
    const quiet = inQuietHours(now, env);
    const instructors = await loadInstructors(db);
    const states = new Map((await loadStates(db, now)).map(state => [stateId(state), state]));
    const seen = await loadLessons(db, instructors, today, [...states.values()]);
    const marks = await loadMarks(db);
    const fresh = new Set(marks.filter(mark => !mine.loads.includes(mark)));
    const drafts = new Map<string, Draft>();
    const save: State[] = [];
    const gone: Array<{ key: string; channel: Channel }> = [];
    const ahead = (lesson: Lesson | null | undefined) => !!lesson && startOf(lesson) > at;

    for (const channel of CHANNELS) {
      const next = new Map<string, State>();
      for (const one of seen.values()) {
        const old = states.get(`${channel} ${one.key}`);
        const mark = markOf(one.key, one.lesson);
        const state: State = { ...(old || { key: one.key, channel, told: null, seen: '', seenAt: at, since: null }), batch: one.batch, used: one.used };
        if (loadedSince(old, one, fresh) && mark !== state.seen) { state.told = one.lesson; state.since = null; }
        if (mark !== state.seen) { state.seen = mark; state.seenAt = at; }
        next.set(one.key, state);
      }
      // A sign-up that is gone from the database, and was told about, counts as canceled.
      for (const old of states.values()) if (old.channel === channel && !next.has(old.key)) next.set(old.key, { ...old, ...(old.seen ? { seen: '', seenAt: at } : {}) });

      // Canceled and booked again, or a reserved slot whose student is now on the roster, or the other way around: one lesson, not two.
      const left = [...next.values()].filter(state => state.told && !seen.get(state.key)?.lesson);
      const sameOne = (reserved: string, reg: string) => reserved === SOMEONE || !!seen.get(reg)?.firsts.includes(firstWord(reserved));
      for (const state of next.values()) {
        const lesson = seen.get(state.key)?.lesson;
        if (!lesson || state.told) continue;
        const here = (old: State) => old.told!.event === lesson.event;
        const pair = isSlot(state.key) ? left.find(old => old.told && here(old) && !isSlot(old.key) && sameOne(lesson.student, old.key))
          : left.find(old => old.told && (isSlot(old.key) ? (here(old) && sameOne(old.told.student, state.key)) || seen.get(old.key)?.movedTo === state.key : here(old) && old.told.person === lesson.person))
            || left.find(old => old.told && ahead(old.told) && old.told.person && old.told.person === lesson.person && old.told.instructor === lesson.instructor);
        if (!pair) continue;
        // A slot is known by its student's name, so it takes over the lesson under the name that is on it now.
        [state.told, state.since] = [isSlot(state.key) ? { ...pair.told!, student: lesson.student } : pair.told, pair.since];
        [pair.told, pair.since] = [null, null];
      }

      for (const state of next.values()) {
        const lesson = seen.get(state.key)?.lesson || null;
        const { told } = state;
        // A slot and a sign-up mark the student differently, so both are marked the way this row is.
        if (markOf(state.key, told) !== markOf(state.key, lesson)) {
          state.since ??= at;
          const soon = [told, lesson].some(one => ahead(one) && startOf(one!) - at <= SOON);
          const settled = at - state.seenAt >= SETTLED || at - state.since >= LONGEST_WAIT || soon;
          if (settled && !(channel === 'sms' && quiet)) {
            const say = (kind: AlertKind, instructor: string | null, about: Lesson, was?: Lesson) => {
              if (!instructor) return;
              const id = [channel, kind, instructor, about.event, atKey(about), was ? atKey(was) : ''].join(' ');
              const draft = drafts.get(id) || { kind, instructor, channel, lesson: about, was, keys: [], students: [] };
              draft.keys.push(state.key);
              draft.students.push(about.student);
              drafts.set(id, draft);
            };
            const sameStudent = !told || !lesson || !isSlot(state.key) || firstWord(told.student) === firstWord(lesson.student);
            if (told && lesson && sameStudent && told.instructor === lesson.instructor) {
              if (ahead(told) || ahead(lesson)) say('moved', lesson.instructor, lesson, told);
            } else {
              const handed = !!told && !!lesson && sameStudent;
              if (told && ahead(told)) say(handed ? 'given_away' : 'canceled', told.instructor, told);
              if (lesson && ahead(lesson)) say(handed && told!.instructor ? 'given_to' : 'booked', lesson.instructor, lesson);
            }
            state.told = lesson;
            state.since = null;
          }
        } else {
          // The same time on another slot, or a name spelled another way.
          state.told = lesson;
          state.since = null;
        }
        const old = states.get(`${channel} ${state.key}`);
        const days = [lesson?.day, state.told?.day, seen.get(state.key)?.row.day].filter(Boolean) as string[];
        if (!days.some(day => day >= today)) { if (old) gone.push({ key: state.key, channel }); }
        else if (!old || JSON.stringify(saved(old)) !== JSON.stringify(saved(state))) save.push(state);
      }
    }

    const refused = await saveStates(db, save, gone);
    if (fresh.size) await db.query(`update lesson_alert_settings set loads = $1`, [marks]);

    let written = 0;
    const person = (id: string) => instructors.find(one => one.id === id)!;
    const reaches = (id: string, channel: Channel) => !!(channel === 'email' ? person(id)?.email : person(id)?.mobile);
    const told = [...drafts.values()].filter(draft => reaches(draft.instructor, draft.channel)).flatMap(draft => {
      const kept = draft.keys.map((key, i) => ({ key, student: draft.students[i] })).filter(({ key }) => !refused.has(stateId({ key, channel: draft.channel })));
      return kept.length ? [{ ...draft, keys: kept.map(one => one.key), students: kept.map(one => one.student) }] : [];
    });
    const paid = await paidWords(db, [...new Set(told.flatMap(draft => draft.keys))].map(key => seen.get(key)!).filter(Boolean), instructors);
    for (const draft of told) {
      const people = draft.students.map((student, i): Attendee => ({ student, paid: paid.get(draft.keys[i]) || 'unknown' }));
      written += await attempt(db, `${draft.channel} ${draft.kind} ${draft.lesson.event}`, () => {
        const words = changeWords(draft.kind as 'booked', { school: draft.lesson.school, instructor: person(draft.instructor).name, people, at: atOf(draft.lesson), ...(draft.was ? { was: atOf(draft.was) } : {}) });
        const last = Math.max(startOf(draft.lesson), draft.was ? startOf(draft.was) : 0);
        return writeOut(db, now, { kind: draft.kind, instructor: draft.instructor, channel: draft.channel, school: draft.lesson.school, words, goodUntil: new Date(last) });
      }) || 0;
    }

    const minutes = minutesNow(now);
    if (minutes >= REMIND_FROM) {
      const day = nextDay(today);
      const lessons = [...seen.values()].filter(one => one.lesson?.day === day && one.lesson.instructor)
        .sort((a, b) => String(a.lesson!.start || '99').localeCompare(String(b.lesson!.start || '99')) || a.lesson!.student.localeCompare(b.lesson!.student));
      const midnight = chicagoInstant(day);
      const to = [...new Set(lessons.map(one => one.lesson!.instructor!))].flatMap(id => CHANNELS.map(channel => ({ id, channel })))
        .filter(({ id, channel }) => reaches(id, channel) && (channel === 'email' || (minutes < REMIND_TEXT_UNTIL && !quiet)));
      const done = new Set(!to.length ? [] : (await db.query(
        `select channel || ' ' || once_key as k from lesson_alert_outbox where once_key = any($1::text[])`, [to.map(({ id }) => `reminder:${id}:${day}`)])).rows.map(row => row.k));
      const open = to.filter(({ id, channel }) => !done.has(`${channel} reminder:${id}:${day}`));
      const pays = await paidWords(db, lessons.filter(one => open.some(({ id }) => id === one.lesson!.instructor)), instructors);
      for (const { id, channel } of open) {
        const own = lessons.filter(one => one.lesson!.instructor === id);
        const byEvent = [...new Set(own.map(one => one.lesson!.event))].map(event => own.filter(one => one.lesson!.event === event));
        written += await attempt(db, `${channel} reminder ${id}`, () => {
          const words = reminderWords({
            school: own[0].lesson!.school, instructor: person(id).name, day,
            lessons: byEvent.map(on => ({ at: atOf(on[0].lesson!), people: on.map(one => ({ student: one.lesson!.student, paid: pays.get(one.key) || 'unknown' })) })),
          });
          // "Tomorrow" stops being true at midnight, and a text stops at 9 PM.
          return writeOut(db, now, {
            kind: 'reminder', instructor: id, channel, school: own[0].lesson!.school, words, once: `reminder:${id}:${day}`,
            goodUntil: channel === 'email' ? midnight : new Date(at + (REMIND_TEXT_UNTIL - minutes) * MINUTE),
          });
        }) || 0;
      }
    }
    await db.query(`delete from lesson_alert_outbox where created_at < $1::timestamptz`, [new Date(at - KEEP_DAYS * 1440 * MINUTE).toISOString()]);
    return written;
  });
}

/** What makes a state worth writing again. Postgres gives the fields of a saved one back in another order. */
const saved = ({ told, seen, since, batch, used }: State) => [told && Object.entries(told).sort(), seen, since, batch, used?.name, used?.move];
const atKey = (lesson: Lesson) => [lesson.day, lesson.start, lesson.end, lesson.place].join('|');

/** Send what is written down. Each one is taken before it goes out, so two runs cannot send it twice. */
async function send(pool: SqlPool, env: OutboundEnv | undefined, deps: OutboundDeps, now: Date): Promise<{ sent: number; failed: number }> {
  const at = now.toISOString();
  const done = (id: string, status: string, reason: string | null) =>
    pool.query(`update lesson_alert_outbox set status = $2, reason = $3, done_at = $4 where id = $1`, [id, status, reason, at]);
  // The Worker stopped in the middle. The mail service knows the key of an email and sends it once. Nobody can tell about a text, so it is not sent again.
  await pool.query(
    `update lesson_alert_outbox set status = case when channel = 'email' and attempts < ${TRIES} then 'waiting' else 'unclear' end, reason = 'stopped_midway',
            done_at = case when channel = 'email' and attempts < ${TRIES} then null else $1::timestamptz end
      where status = 'sending' and claimed_at < $2::timestamptz`, [at, new Date(now.getTime() - LEFT_BEHIND).toISOString()]);
  const rows = (await pool.query(`select id, channel, good_until from lesson_alert_outbox where status = 'waiting' ${FRESH} order by created_at, id limit 40`)).rows;
  const quiet = rows.some(row => row.channel === 'sms') && inQuietHours(now, env);
  const instructors = rows.length ? await loadInstructors(pool) : [];
  let [sent, failed] = [0, 0];
  for (const waiting of rows) {
    if (new Date(waiting.good_until) <= now) { await pool.query(`update lesson_alert_outbox set status = 'late', done_at = $2 where id = $1 and status = 'waiting'`, [waiting.id, at]); continue; }
    if (waiting.channel === 'sms' && quiet) continue;
    const row = (await pool.query(
      `update lesson_alert_outbox set status = 'sending', attempts = attempts + 1, claimed_at = $2 where id = $1 and status = 'waiting' returning *`, [waiting.id, at])).rows[0];
    if (!row) continue;
    const who = instructors.find(one => one.id === String(row.instructor_id));
    const to = row.channel === 'email' ? who?.email : who?.mobile;
    if (!to) { await done(row.id, 'off', 'not_set'); continue; }
    const out = await deliverOutbound(env, {
      kind: 'lesson_alert', channel: row.channel, locationId: row.location_id, to, idempotencyKey: `lesson:${row.id}`, fields: {},
      renderedOverride: { subject: row.subject, text: row.body, textBody: row.body, ...(row.html ? { html: row.html } : {}) },
      previewNote: 'Message to a private lesson instructor.', sendOnce: true, now,
    }, deps);
    const again = Number(row.attempts) < TRIES;
    if (out.sent || (out.status === 'duplicate' && out.reason === 'sent')) { sent += 1; await done(row.id, 'sent', null); }
    else if (out.status === 'suppressed' || out.status === 'duplicate') await done(row.id, 'stopped', 'opt_out');
    else if (out.status === 'dropped' || out.status === 'disabled') await done(row.id, 'off', out.reason);
    // Busy, or stopped before the service was asked. An email that got no answer is safe to ask again too.
    else if (again && (out.problem === 'busy' || (out.problem === 'unclear' && row.channel === 'email') || out.reason === 'log_unavailable' || out.reason === 'suppression_lookup')) {
      await pool.query(`update lesson_alert_outbox set status = 'waiting', reason = $2 where id = $1`, [row.id, out.reason]);
    } else { failed += 1; await done(row.id, out.problem === 'unclear' ? 'unclear' : 'failed', out.reason); }
  }
  return { sent, failed };
}

/** The 5 minute job. One read and nothing else while the switch is off. */
export async function runLessonAlerts(pool: SqlPool, env: OutboundEnv | undefined, deps: { now?: Date; outbound?: OutboundDeps } = {}): Promise<LessonAlertRun> {
  const now = deps.now || new Date();
  const flag = (await pool.query(
    `select enabled, to_regclass('public.lesson_alert_settings') is not null as ready from crm_feature_flags where key = $1 ${FRESH}`, ['lesson_alerts'])).rows[0];
  if (!flag?.ready) return { on: false, written: 0, sent: 0, failed: 0 };
  if (!flag.enabled) {
    // Turned off straight in the database: forget what was told, so turning it on again sends nothing old.
    if ((await pool.query(`select 1 from lesson_alert_settings where baseline_at is not null`)).rowCount) {
      await withTx(pool, async db => { await db.query(`select 1 from lesson_alert_settings for update`); await stopLessonAlerts(db, now); });
    }
    return { on: false, written: 0, sent: 0, failed: 0 };
  }
  const written = await look(pool, env, now);
  return { on: true, written, ...await send(pool, env, deps.outbound || noticeDepsFor(pool, env), now) };
}
