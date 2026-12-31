/**
 * A family's own booked private lesson: what it may do with it, cancel it, or move it.
 * Switch: crm_feature_flags.private_lessons_online. While it is off every route here answers 404.
 *
 *   GET  /v1/family/private-lessons/bookings/:registrationId          what can be done, in words, and the open times to move to
 *   POST /v1/family/private-lessons/bookings/:registrationId/cancel   { refund: 'full' | 'none' }  what the page showed
 *   POST /v1/family/private-lessons/bookings/:registrationId/move     { toSlotId }
 *
 * The rule is in private-lesson-rules.ts. No money moves here. A cancel that the rule refunds leaves a
 * note for the people who can refund, the same way a canceled paid event does; a move keeps the payment
 * on the sign-up. A lesson that was moved inside the no-refund hours cannot be refunded or moved again
 * by the family, or a late cancel could be turned into a refund by moving it first.
 */
import type { Actor } from './auth.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { cancelFamilyRegistration, type LessonCancelRule } from './event-checkout.ts';
import { refuseEventOnHold } from './hold-gate.ts';
import { assertMemberCanRegisterEvent } from './home-school.ts';
import { readScheduleNow } from './private-lesson-schedule.ts';
import { assertLessonFree, clockText, findBlocks, lessonAddDays, lessonTimeOf, type LessonTime } from './private-lesson-conflicts.ts';
import { lessonRuleWords, lessonSettings, lessonStart, lessonTimeWords, lessonsOnline, type LessonSettings } from './private-lesson-rules.ts';
import { isPrivateLessonRow, isReservedPrivateLesson } from './private-lessons.ts';
import { assertUuid, withTx, type Sql, type SqlPool } from './query.ts';

type Answer = { status: number; body: Record<string, unknown> };
const notFound = () => new CrmError(404, 'not_found', 'That lesson was not found.');
const refuse = (code: string, message: string) => new CrmError(409, code, message);
const UNCHANGED = 'Nothing was changed.';

type Booked = {
  registrationId: string; eventId: string; memberId: string; memberName: string; home: string; status: string; imported: boolean;
  title: string; instructorId: string | null; instructorName: string | null; locationId: string | null;
  canceledBySchool: boolean; priceCents: number | null; time: LessonTime | null; movedLate: boolean;
};

async function loadBooked(db: Sql, registrationId: string, memberIds: string[]): Promise<Booked | null> {
  const row = (await db.query(
    `select r.id::text as registration_id, r.event_id::text as id, r.member_id::text as member_id, r.status, r.source,
            btrim(concat_ws(' ', m.first_name, m.last_name)) as member_name, m.location_id as home,
            e.name, e.instructor_id, e.location_id, e.starts_on::text as day, e.start_time, e.end_time, e.cancelled_at,
            coalesce(e.member_price_cents, e.price_cents, i.default_price_cents) as price_cents, i.display_name, i.default_duration_min,
            exists (select 1 from private_lesson_moves v where v.registration_id = r.id and v.reason = 'late') as moved_late
       from event_registrations r
       join events e on e.id = r.event_id
       join members m on m.id = r.member_id
       left join private_lesson_instructors i on i.id = e.instructor_id
      where r.id = $1 and r.member_id = any($2::uuid[])`, [registrationId, memberIds])).rows[0];
  if (!row || !isPrivateLessonRow(row as { instructor_id: unknown; name: unknown })) return null;
  return {
    registrationId: String(row.registration_id), eventId: String(row.id), memberId: String(row.member_id), memberName: String(row.member_name || ''), home: String(row.home || ''),
    status: String(row.status), imported: row.source != null, title: String(row.name || ''),
    instructorId: row.instructor_id == null ? null : String(row.instructor_id), instructorName: row.display_name == null ? null : String(row.display_name),
    locationId: row.location_id == null ? null : String(row.location_id), canceledBySchool: row.cancelled_at != null,
    priceCents: row.price_cents == null ? null : Number(row.price_cents), time: lessonTimeOf(row), movedLate: row.moved_late === true,
  };
}

export type LessonChoices = {
  /** May the family cancel it here, and does the rule give the money back. */
  cancel: { allowed: boolean; refund: 'full' | 'none' };
  /** May the family move it here. `reason` is what the move is written down as. */
  move: { allowed: boolean; reason: 'late' | 'early' | 'school' };
  /** One or two sentences that say where the family stands right now. */
  words: string;
};

/** The whole rule for one booked lesson at one moment. Pure. */
export function lessonChoices(booked: Pick<Booked, 'status' | 'imported' | 'canceledBySchool' | 'time' | 'movedLate'>, settings: LessonSettings, now: Date): LessonChoices {
  const none = (words: string): LessonChoices => ({ cancel: { allowed: false, refund: 'none' }, move: { allowed: false, reason: 'late' }, words });
  if (booked.status !== 'registered') return none('This lesson is not booked any more.');
  if (booked.imported) return none('This lesson was booked at the school. Call the school to change it.');
  if (booked.canceledBySchool) {
    return { cancel: { allowed: true, refund: 'full' }, move: { allowed: true, reason: 'school' }, words: 'The school canceled this lesson. Choose a full refund or another time.' };
  }
  if (!booked.time) return none('Call the school to change this lesson.');
  const left = lessonStart(booked.time).getTime() - now.getTime();
  if (left <= 0) return none('This lesson time has passed. It cannot be refunded or moved here.');
  if (booked.movedLate) return none('This lesson was already moved one time. It cannot be refunded or moved again here. Call the school if something came up.');
  if (left >= settings.refundHours * 3600000) {
    return { cancel: { allowed: true, refund: 'full' }, move: { allowed: true, reason: 'early' }, words: settings.refundHours > 0
      ? `It is more than ${settings.refundHours} hours before the lesson. You can cancel for a full refund, or move it to another time.`
      : 'You can cancel for a full refund, or move it to another time.' };
  }
  return {
    cancel: { allowed: true, refund: 'none' }, move: { allowed: true, reason: 'late' },
    words: `It is less than ${settings.refundHours} hours before the lesson, so there is no refund. You can move it one time, free, to another open time with the same instructor.`,
  };
}

/** The open times a lesson may move to: same instructor, same price, not blocked, not taken, and inside the days the owner allows. */
async function openTimes(db: Sql, booked: Booked, settings: LessonSettings, now: Date): Promise<Array<Record<string, unknown> & { time: LessonTime }>> {
  if (!booked.instructorId) return [];
  const today = chicagoToday(now);
  // Counted from the lesson. One the school canceled long ago is counted from today, or nothing would be left.
  const from = booked.time && booked.time.day > today ? booked.time.day : today;
  const rows = (await db.query(
    `select e.id::text as id, e.name, e.instructor_id, e.location_id, e.all_schools, e.show_in_lvlup_member_portal, e.brand, e.starts_on::text as day, e.start_time, e.end_time,
            coalesce(e.member_price_cents, e.price_cents, i.default_price_cents) as price_cents, i.default_duration_min,
            greatest(coalesce(e.registered, 0),
              (select count(*) from event_registrations r where r.event_id = e.id and r.status = 'registered')
              + (select coalesce(sum(o.seats), 0) from event_orders o where o.event_id = e.id and o.status = 'checking')) as taken
       from events e join private_lesson_instructors i on i.id = e.instructor_id
      where e.instructor_id = $1 and i.active and e.cancelled_at is null and e.id <> $2
        and e.starts_on between $3::date and $4::date
      order by e.starts_on, e.start_time`,
    [booked.instructorId, booked.eventId, today, lessonAddDays(from, settings.moveDays)])).rows;
  const open = (rows as Array<Record<string, any>>).map(row => ({ ...row, time: lessonTimeOf(row) }) as Record<string, any> & { time: LessonTime | null })
    .filter((row): row is Record<string, any> & { time: LessonTime } => !!row.time && Number(row.taken) === 0 && !isReservedPrivateLesson(row.name)
      && lessonStart(row.time).getTime() > now.getTime()
      // A move is free, so the other time has to cost what this one did.
      && (booked.priceCents == null ? row.price_cents == null : Number(row.price_cents) === booked.priceCents));
  const blocks = await findBlocks(db, open.map(row => row.time), { today });
  return open.filter((_, index) => !blocks[index].length);
}

const timeView = (time: LessonTime) => ({ startsOn: time.day, startTime: clockText(time.start), endTime: clockText(time.end), timeWords: lessonTimeWords(time), hostLocationId: time.hostId });

async function view(pool: SqlPool, memberIds: string[], registrationId: string, now: Date): Promise<Answer> {
  const booked = await loadBooked(pool, assertUuid(registrationId), memberIds);
  if (!booked) throw notFound();
  const settings = await lessonSettings(pool);
  const choices = lessonChoices(booked, settings, now);
  const times = choices.move.allowed ? await openTimes(pool, booked, settings, now) : [];
  return {
    status: 200,
    body: {
      registrationId: booked.registrationId, eventId: booked.eventId, title: booked.title, memberId: booked.memberId, memberName: booked.memberName,
      instructorName: booked.instructorName, ...(booked.time ? timeView(booked.time) : {}),
      canceledBySchool: booked.canceledBySchool, ...choices,
      moveTo: times.map(row => ({ id: String(row.id), ...timeView(row.time) })),
      rule: lessonRuleWords(settings), ...settings, charges: false,
    },
  };
}

/** The rule, asked again with the lesson row locked. What the family saw has to be what is true now. */
function cancelRule(memberIds: string[], expected: unknown, now: Date): LessonCancelRule {
  return async (client, at) => {
    const booked = await loadBooked(client, at.registrationId, memberIds);
    if (!booked) throw notFound();
    const settings = await lessonSettings(client);
    const choices = lessonChoices(booked, settings, now);
    if (!choices.cancel.allowed) throw refuse('too_late', `${choices.words} ${UNCHANGED}`);
    if (expected !== choices.cancel.refund) {
      throw new CrmError(409, 'rule_changed', `${choices.words} ${UNCHANGED} Look at it again before you cancel.`);
    }
    const why = booked.canceledBySchool ? 'The school had canceled the lesson, and the family chose the refund.'
      : choices.cancel.refund === 'full' ? `That is ${settings.refundHours} hours or more before the lesson.`
        : `That is less than ${settings.refundHours} hours before the lesson.`;
    return { owed: choices.cancel.refund === 'full', why };
  };
}

async function move(pool: SqlPool, actor: Actor, members: Array<{ id: string; locationId: string }>, registrationId: string, toSlotId: string, now: Date): Promise<Answer> {
  const id = assertUuid(registrationId), target = assertUuid(toSlotId);
  const memberIds = members.map(member => member.id);
  // Time off approved a moment ago counts. Read before the locks are taken.
  await readScheduleNow(pool, now);
  return withTx(pool, async client => {
    const first = await loadBooked(client, id, memberIds);
    if (!first) throw notFound();
    if (first.eventId === target) throw refuse('same_time', `That is the time the lesson is at now. ${UNCHANGED}`);
    // Both lesson rows, in the same order every time, then the sign-up.
    await client.query(`select 1 from events where id = any($1::uuid[]) order by id for update`, [[first.eventId, target]]);
    await client.query(`select 1 from event_registrations where id = $1 for update`, [id]);
    const booked = (await loadBooked(client, id, memberIds))!;
    if (booked.eventId !== first.eventId) throw refuse('moved', `This lesson was just moved. Look at it again. ${UNCHANGED}`);
    const settings = await lessonSettings(client);
    const choices = lessonChoices(booked, settings, now);
    if (!choices.move.allowed) throw refuse('no_move', `${choices.words} ${UNCHANGED}`);
    const to = (await openTimes(client, booked, settings, now)).find(row => String(row.id) === target);
    if (!to) throw refuse('lesson_blocked', `That time is not open for this lesson. Choose another one. ${UNCHANGED}`);
    const member = members.find(one => one.id === booked.memberId)!;
    assertMemberCanRegisterEvent(member, to as Parameters<typeof assertMemberCanRegisterEvent>[1]);
    await refuseEventOnHold(client, { id: booked.memberId, name: booked.memberName }, { type: 'other', firstDay: to.time.day, lesson: true, locationId: to.location_id == null ? null : String(to.location_id) });
    // Locks the instructor and looks once more, so two families cannot land on one time.
    await assertLessonFree(client, target, chicagoToday(now), { moving: true });
    await client.query(`update event_registrations set event_id = $2 where id = $1 and status = 'registered'`, [id, target]);
    await client.query(`update events set registered = greatest(coalesce(registered, 0) - 1, 0) where id = $1`, [booked.eventId]);
    await client.query(`update events set registered = coalesce(registered, 0) + 1 where id = $1`, [target]);
    await client.query(
      `insert into private_lesson_moves (registration_id, from_event_id, to_event_id, reason, moved_by) values ($1, $2, $3, $4, $5)`,
      [id, booked.eventId, target, choices.move.reason, actor.email || '']);
    // The same record a move by staff leaves, so the message to the instructor says "moved".
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'registration_moved', 'event_registration', $2, $3, $4::jsonb)`,
      [actor.email || null, id, String(to.location_id || booked.locationId || booked.home), JSON.stringify({
        fromEventId: booked.eventId, toEventId: target, fromEventName: booked.title, toEventName: String(to.name || ''), priceDeltaCents: 0, capacityOverride: false, by: 'family', reason: choices.move.reason,
      })]);
    const last = choices.move.reason === 'late';
    return {
      status: 200,
      body: {
        moved: true, registrationId: id, eventId: target, ...timeView(to.time), charges: false,
        message: `Moved. The lesson is now ${dayWords(to.time.day)}, ${lessonTimeWords(to.time)}.${last ? ' It cannot be refunded or moved again here.' : ''}`,
      },
    };
  });
}

const dayWords = (day: string) => new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });

export function isFamilyLessonPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'family' || parts[2] !== 'private-lessons' || parts[3] !== 'bookings' || !parts[4]) return false;
  if (parts.length === 5) return method === 'GET';
  return parts.length === 6 && method === 'POST' && (parts[5] === 'cancel' || parts[5] === 'move');
}

export async function handleFamilyLessons(input: {
  method: string; parts: string[]; body: Record<string, unknown>; actor: Actor; members: Array<{ id: string; locationId: string }>; pool: SqlPool; now?: Date;
}): Promise<Answer> {
  const { method, parts, body, actor, members, pool } = input;
  const now = input.now || new Date();
  // Off: these addresses do not exist, the same as on a Worker that never had them.
  if (!(await lessonsOnline(pool))) throw new CrmError(404, 'not_found', 'Not found.');
  const memberIds = members.map(member => member.id);
  if (method === 'GET') return view(pool, memberIds, parts[4], now);
  if (parts[5] === 'move') return move(pool, actor, members, parts[4], String(body.toSlotId ?? ''), now);
  if (body.refund !== 'full' && body.refund !== 'none') throw new CrmError(400, 'bad_request', `Open the lesson again and choose. ${UNCHANGED}`);
  return cancelFamilyRegistration(pool, actor, memberIds, parts[4], cancelRule(memberIds, body.refund, now));
}
