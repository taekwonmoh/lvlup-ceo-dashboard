/**
 * Pre-class reminder scan — the "X hours before class" automation feed. It finds classes
 * starting within a window and the members booked into them, so the `class_reminder`
 * automation can remind them. Pure evaluator + a READ-ONLY preview endpoint.
 *
 *   GET  /v1/automations/class-reminders?hoursAhead=&now=   who would be reminded
 *   POST /v1/automations/class-reminders                    send them
 *
 * Staff/admin, school-scoped. The GET writes and sends nothing. The POST refuses
 * unless message_schedule_settings.scheduled_sending is on (off by default), and
 * the send log keeps one reminder per student per class however often it runs.
 */
import { CrmError } from './errors.ts';
import { rethrowDb, type Sql } from './query.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { chicagoWhen } from './dates.ts';
import { memberNoticeContacts, noticeDepsFor, occurrenceFor, sendMemberNotice, type NoticeEnv } from './member-notices.ts';
import { isValidEmail } from './email-send.ts';
import { featureOn } from './feature-flags.ts';
import { outboundIdempotencyKey, recipientKey } from './outbound.ts';
import { toE164 } from './automation-run.ts';

export function isClassReminderScanPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'automations' && parts[2] === 'class-reminders' && parts.length === 3;
}

export function isClassReminderRunPath(method: string, parts: string[]): boolean {
  return method === 'POST' && isClassReminderScanPath('GET', parts);
}

/** The owner's switch for messages that go out on their own. Missing row or table means off. */
export async function scheduledSendingOn(pool: Sql): Promise<boolean> {
  try {
    const found = await pool.query(`select scheduled_sending from message_schedule_settings limit 1`);
    return found.rows[0]?.scheduled_sending === true;
  } catch {
    return false;
  }
}

export type ClassAttendee = { memberId: string; familyId: string | null; firstName: string | null };
export type UpcomingClass = { sessionId: string; locationId: string; startsAt: string; title: string | null; attendees: ClassAttendee[] };
export type ReminderEvent = { trigger: 'class_reminder'; locationId: string; memberId: string; familyId: string | null; sessionId: string; startsAt: string; title: string | null; firstName: string | null };

/** One class_reminder event per booked member of each upcoming class. Pure — no DB. */
export function classReminderEvents(classes: UpcomingClass[]): ReminderEvent[] {
  const out: ReminderEvent[] = [];
  for (const c of classes) {
    for (const a of c.attendees) {
      if (!a.memberId) continue;
      out.push({ trigger: 'class_reminder', locationId: c.locationId, memberId: a.memberId, familyId: a.familyId, sessionId: c.sessionId, startsAt: c.startsAt, title: c.title, firstName: a.firstName });
    }
  }
  return out;
}

function cleanHours(raw: string | null): number {
  const n = Math.round(Number(raw));
  if (!raw) return 24;
  if (!Number.isFinite(n) || n < 1 || n > 168) throw new CrmError(400, 'bad_hours', 'hoursAhead must be 1–168.');
  return n;
}

export async function handleClassReminderScan(input: {
  method?: string;
  actor: Actor | null;
  search: URLSearchParams;
  pool: Sql;
  env?: NoticeEnv;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const { pool } = input;
  const send = input.method === 'POST';
  if (send && !await scheduledSendingOn(pool)) {
    throw new CrmError(409, 'reminders_off', 'Class reminders are switched off. Nothing was sent.');
  }

  const isAdmin = input.actor.role === 'admin';
  const scope = isAdmin ? null : input.actor.locationIds.slice();
  if (!isAdmin && (!scope || scope.length === 0)) {
    return { status: 200, body: { total: 0, classes: [], charged: false as const } };
  }
  const hoursAhead = cleanHours(input.search.get('hoursAhead'));
  const nowRaw = send ? '' : String(input.search.get('now') || '').trim();
  const now = nowRaw ? new Date(nowRaw) : new Date();
  if (Number.isNaN(now.getTime())) throw new CrmError(400, 'bad_now', 'now is not a valid timestamp.');
  const until = new Date(now.getTime() + hoursAhead * 3600 * 1000);

  const where: string[] = ['s.starts_at >= $1', 's.starts_at < $2', `s.status = 'scheduled'`, `b.status = 'booked'`];
  const params: unknown[] = [now.toISOString(), until.toISOString()];
  if (scope) { params.push(scope); where.push(`s.location_id = any($${params.length})`); }

  let rows: Array<Record<string, unknown>> = [];
  try {
    rows = (await pool.query(
      `select s.id as session_id, s.location_id, s.starts_at, s.title,
              b.member_id, m.family_id, m.first_name
         from class_sessions s
         join bookings b on b.session_id = s.id and b.kind = 'member' and b.member_id is not null
         join members m on m.id = b.member_id
        where ${where.join(' and ')}
        order by s.starts_at, m.first_name`,
      params,
    )).rows;
  } catch (err) {
    rethrowDb(err);
  }

  // Group rows into classes with attendees.
  const bySession = new Map<string, UpcomingClass>();
  for (const r of rows) {
    const sid = String(r.session_id);
    let c = bySession.get(sid);
    if (!c) { c = { sessionId: sid, locationId: String(r.location_id), startsAt: new Date(r.starts_at as string).toISOString(), title: r.title == null ? null : String(r.title), attendees: [] }; bySession.set(sid, c); }
    c.attendees.push({ memberId: String(r.member_id), familyId: r.family_id == null ? null : String(r.family_id), firstName: r.first_name == null ? null : String(r.first_name) });
  }
  const classes = Array.from(bySession.values());
  const events = classReminderEvents(classes);
  const deliveredCount = send ? await sendClassReminders(pool, input.env, events) : 0;

  return {
    status: 200,
    body: {
      windowHours: hoursAhead,
      total: events.length,
      classes: classes.map(c => ({ sessionId: c.sessionId, locationId: c.locationId, startsAt: c.startsAt, title: c.title, reminders: c.attendees.length })),
      delivered: deliveredCount > 0,
      sent: deliveredCount,
      charged: false as const,
    },
  };
}

/** With each sign-in choosing for itself: this address said no, or already got its own reminder for this class. */
async function handledByChoice(pool: Sql, email: string, event: ReminderEvent): Promise<boolean> {
  if (!await featureOn(pool, 'message_choices')) return false;
  const key = outboundIdempotencyKey('class_reminder', event.memberId, `${event.sessionId}:${event.startsAt}:${recipientKey(email)}`);
  return !!(await pool.query(
    `select 1 where exists (select 1 from message_choices where email = lower(btrim($1)) and class_reminders = false)
        or exists (select 1 from outbound_message_log where kind = 'class_reminder' and channel = 'email' and status = 'sent' and idempotency_key = $2)`,
    [email, key],
  )).rows[0];
}

async function sendClassReminders(pool: Sql, env: NoticeEnv | undefined, events: ReminderEvent[]): Promise<number> {
  const deps = noticeDepsFor(pool, env);
  let sent = 0;
  for (const event of events) {
    try {
      const targets = (await memberNoticeContacts(pool, event.memberId)).filter(contact => contact.classReminders).flatMap(contact => {
        const phone = toE164(contact.phone);
        return [
          ...(isValidEmail(contact.email) ? [{ contact, channel: 'email' as const, to: contact.email }] : []),
          ...(phone ? [{ contact, channel: 'sms' as const, to: phone }] : []),
        ];
      });
      for (const { contact, ...target } of targets) {
        if (target.channel === 'email' && await handledByChoice(pool, target.to, event)) continue;
        const notice = await sendMemberNotice(env, {
          template: 'class_reminder',
          ...target,
          locationId: event.locationId,
          entityId: event.memberId,
          occurrence: occurrenceFor(`${event.sessionId}:${event.startsAt}`, contact, target.to),
          memberId: event.memberId,
          requiresAutomation: true,
          fields: {
            memberName: contact.memberName,
            guardianName: contact.guardianName,
            className: event.title || 'Class',
            whenLabel: chicagoWhen(event.startsAt),
          },
        }, deps);
        if (notice.sent) sent += 1;
      }
    } catch {
      /* One family's lookup must not stop the rest. */
    }
  }
  return sent;
}
