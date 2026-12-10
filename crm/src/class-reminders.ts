/**
 * Pre-class reminder scan — the "X hours before class" automation feed. It finds classes
 * starting within a window and the members booked into them, so the `class_reminder`
 * automation can remind them. Pure evaluator + a READ-ONLY preview endpoint.
 *
 *   GET /v1/automations/class-reminders?hoursAhead=&now=
 *
 * Staff/admin, school-scoped. It writes nothing, delivers nothing, and charges nothing —
 * it previews who WOULD get a reminder (the engine's run path, gated by
 * AUTOMATION_DELIVERY_ENABLED, is what actually sends). Response is charged:false.
 */
import { CrmError } from './errors.ts';
import { rethrowDb, type Sql } from './query.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { noticeDeps, sendMemberNotice, type NoticeEnv } from './member-notices.ts';
import { isValidEmail } from './email-send.ts';
import { toE164 } from './automation-run.ts';

export function isClassReminderScanPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'automations' && parts[2] === 'class-reminders' && parts.length === 3;
}

export type ClassAttendee = { memberId: string; familyId: string | null; firstName: string | null };
export type UpcomingClass = { sessionId: string; locationId: string; startsAt: string; title: string | null; attendees: ClassAttendee[] };
export type ReminderEvent = { trigger: 'class_reminder'; locationId: string; memberId: string; familyId: string | null; sessionId: string; startsAt: string; firstName: string | null };

/** One class_reminder event per booked member of each upcoming class. Pure — no DB. */
export function classReminderEvents(classes: UpcomingClass[]): ReminderEvent[] {
  const out: ReminderEvent[] = [];
  for (const c of classes) {
    for (const a of c.attendees) {
      if (!a.memberId) continue;
      out.push({ trigger: 'class_reminder', locationId: c.locationId, memberId: a.memberId, familyId: a.familyId, sessionId: c.sessionId, startsAt: c.startsAt, firstName: a.firstName });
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
  actor: Actor | null;
  search: URLSearchParams;
  pool: Sql;
  env?: NoticeEnv;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const { pool } = input;

  const isAdmin = input.actor.role === 'admin';
  const scope = isAdmin ? null : input.actor.locationIds.slice();
  if (!isAdmin && (!scope || scope.length === 0)) {
    return { status: 200, body: { total: 0, classes: [], charged: false as const } };
  }
  const hoursAhead = cleanHours(input.search.get('hoursAhead'));
  const nowRaw = String(input.search.get('now') || '').trim();
  const now = nowRaw ? new Date(nowRaw) : new Date();
  if (Number.isNaN(now.getTime())) throw new CrmError(400, 'bad_now', 'now is not a valid timestamp.');
  const until = new Date(now.getTime() + hoursAhead * 3600 * 1000);

  const where: string[] = ['s.starts_at >= $1', 's.starts_at < $2'];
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
    if (!c) { c = { sessionId: sid, locationId: String(r.location_id), startsAt: String(r.starts_at), title: r.title == null ? null : String(r.title), attendees: [] }; bySession.set(sid, c); }
    c.attendees.push({ memberId: String(r.member_id), familyId: r.family_id == null ? null : String(r.family_id), firstName: r.first_name == null ? null : String(r.first_name) });
  }
  const classes = Array.from(bySession.values());
  const events = classReminderEvents(classes);
  const deliveredCount = await queueClassReminders(pool, input.env, events);

  return {
    status: 200,
    body: {
      windowHours: hoursAhead,
      total: events.length,
      classes: classes.map(c => ({ sessionId: c.sessionId, locationId: c.locationId, startsAt: c.startsAt, title: c.title, reminders: c.attendees.length })),
      delivered: deliveredCount > 0,
      charged: false as const,
    },
  };
}

async function queueClassReminders(pool: Sql, env: NoticeEnv | undefined, events: ReminderEvent[]): Promise<number> {
  const mail = env?.EMAIL_DELIVERY_ENABLED === '1';
  const sms = env?.SMS_DELIVERY_ENABLED === '1';
  if ((!mail && !sms) || env?.AUTOMATION_DELIVERY_ENABLED !== '1' || !events.length) return 0;
  const deps = noticeDeps(env);
  let sent = 0;
  for (const event of events) {
    try {
      const contact = await pool.query(
        `select m.first_name, g.email, g.phone
           from members m
           left join guardian_families gf on gf.family_id = m.family_id
           left join guardians g on g.id = gf.guardian_id
          where m.id = $1
          limit 1`,
        [event.memberId],
      );
      const row = contact.rows[0] as { first_name?: string; email?: string; phone?: string } | undefined;
      const fields = {
        memberName: event.firstName || row?.first_name || '',
        className: 'Class',
        whenLabel: event.startsAt,
      };
      const occurrence = `${event.sessionId}:${event.startsAt}`;
      if (mail && row?.email && isValidEmail(row.email)) {
        const notice = await sendMemberNotice(env, {
          template: 'class_reminder',
          channel: 'email',
          locationId: event.locationId,
          to: row.email,
          entityId: event.memberId,
          occurrence,
          memberId: event.memberId,
          requiresAutomation: true,
          fields,
        }, deps);
        if (notice.sent) sent += 1;
      }
      const phone = toE164(row?.phone);
      if (sms && phone) {
        const notice = await sendMemberNotice(env, {
          template: 'class_reminder',
          channel: 'sms',
          locationId: event.locationId,
          to: phone,
          entityId: event.memberId,
          occurrence,
          memberId: event.memberId,
          requiresAutomation: true,
          fields,
        }, deps);
        if (notice.sent) sent += 1;
      }
    } catch {
      /* A contact lookup must not fail the preview. */
    }
  }
  return sent;
}
