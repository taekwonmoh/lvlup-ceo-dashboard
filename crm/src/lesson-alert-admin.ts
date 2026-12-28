/**
 * How to reach each private lesson instructor, and the switch for the messages to them.
 *
 * A mobile number is private. Only an owner, or a manager of every school the instructor covers, reads
 * or changes it, also when the instructor writes to us: Messages shows everybody else the name and
 * the last 2 digits. No family or public page reads instructor_alert_contacts. The email is the one
 * on the instructor's staff login. Only an owner turns the messages on or off.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { chicagoWhen } from './dates.ts';
import { isMadeUpEmail, isValidEmail } from './email-send.ts';
import { CrmError } from './errors.ts';
import { bookedLessons, startLessonAlerts, stopLessonAlerts } from './lesson-alerts.ts';
import { normalizeSuppressionAddress } from './message-suppressions.ts';
import { emailChannelEnabled, smsChannelEnabled, type OutboundEnv } from './outbound.ts';
import { isOwner } from './owner-rules.ts';
import { assertUuid, FRESH, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { GONINJA_TEXTS, LVLUP_TEXTS, schoolSender } from './school-senders.ts';
import { platformRoleOf } from './scope.ts';
import { isOwnerActor } from './staff-access.ts';

const US_MOBILE = /^\+1[2-9]\d{9}$/;

/** GET and PUT /v1/private-lessons/alerts, and PUT /v1/private-lessons/instructors/:id/alerts. */
export function isLessonAlertPath(parts: string[]): boolean {
  return parts[0] === 'v1' && parts[1] === 'private-lessons'
    && ((parts.length === 3 && parts[2] === 'alerts') || (parts.length === 5 && parts[2] === 'instructors' && parts[4] === 'alerts'));
}

/** A login nobody gave a role reads as a manager elsewhere. That guess is not enough to see a private number. */
function manages(actor: Actor): boolean {
  const role = platformRoleOf(actor);
  return isOwnerActor(actor) || ((role === 'owner' || role === 'school_lead' || role === 'ops') && actor.roleAssumed !== true);
}
const covers = (actor: Actor, schools: string[]) => isOwnerActor(actor) || (schools.length > 0 && schools.every(id => canSeeLocation(actor, id)));

type Address = { channel: string; address: string };
const addressKey = (one: Address) => `${one.channel} ${one.address.toLowerCase()}`;
/**
 * What this login reads in place of the phone or email of an instructor who wrote to us. Everybody
 * else's address comes back as it is, and so does that of a parent on file who also teaches.
 */
export async function shownAddresses(db: Pick<Sql, 'query'>, actor: Actor, list: Address[]): Promise<(channel: unknown, address: string) => string> {
  const hidden = new Map<string, string>();
  const asked = [...new Set(list.map(one => one.address.toLowerCase()))];
  if (!isOwnerActor(actor) && asked.length) {
    const wrote = (await db.query(
      `select distinct i.channel, lower(i.from_address) as address from inbound_messages i
        where i.channel in ('sms', 'email') and lower(i.from_address) = any($1::text[]) and i.contact_relation = 'Instructor' and i.member_id is null
          and not exists (select 1 from inbound_messages p where p.channel = i.channel and lower(p.from_address) = lower(i.from_address) and p.member_id is not null)`, [asked])).rows;
    // An address nobody has any more, or a table that is not there, keeps it hidden.
    const schools = !wrote.length || !manages(actor) ? [] : (await db.query(
      `select x.channel, x.address, i.location_ids from jsonb_to_recordset($1::jsonb) as x(channel text, address text)
         join instructor_alert_contacts c on true join private_lesson_instructors i on i.id = c.instructor_id left join staff_users s on s.id = i.staff_user_id
        where case when x.channel = 'sms' then c.mobile = x.address else lower(btrim(s.email)) = x.address end`, [JSON.stringify(wrote)]).catch(() => ({ rows: [] }))).rows;
    for (const row of wrote as Address[]) {
      const own = schools.filter(one => one.channel === row.channel && one.address === row.address);
      if (own.length && own.every(one => covers(actor, one.location_ids || []))) continue;
      hidden.set(addressKey(row), row.channel === 'sms' ? `the number ending in ${row.address.slice(-2)}` : 'their staff email');
    }
  }
  return (channel, address) => hidden.get(addressKey({ channel: String(channel), address })) ?? address;
}
const refused = () => new CrmError(403, 'forbidden', 'Only an owner or a manager can see or change this.');

const TOLD: Record<string, string> = {
  booked: 'New lesson', moved: 'Lesson moved', canceled: 'Lesson canceled', given_away: 'Instructor changed', given_to: 'Instructor changed', reminder: 'Reminder',
};
const ENDED: Record<string, string> = {
  waiting: 'waiting', sending: 'sending', sent: 'sent', stopped: 'not sent, they stopped these messages', off: 'not sent',
  late: 'not sent, it was too late', failed: 'did not go out', unclear: 'may not have arrived',
};

/** Every staff login that can be linked. A manager sees the ones at their own schools. */
async function logins(db: Sql, actor: Actor): Promise<Array<{ id: string; name: string; email: string }>> {
  return (await db.query(
    `select s.id::text as id, coalesce(nullif(btrim(s.name), ''), s.email) as name, s.email from staff_users s
      where s.active and ($1::text[] is null or exists (select 1 from staff_location_grants g where g.staff_id = s.id and g.location_id = any($1::text[])))
      order by 2`, [isOwnerActor(actor) ? null : actor.locationIds])).rows.map(row => ({ id: String(row.id), name: String(row.name), email: String(row.email) }));
}

export async function lessonAlertsView(db: Sql, actor: Actor, env: OutboundEnv | undefined, now = new Date()) {
  if (!manages(actor)) throw refused();
  const on = (await db.query(`select enabled from crm_feature_flags where key = 'lesson_alerts' ${FRESH}`)).rows[0]?.enabled === true;
  const rows = (await db.query(
    `select i.id::text as id, i.location_ids, i.staff_user_id::text as staff_user_id, s.email, s.name as login_name, s.active, c.mobile, c.by_email, c.by_text,
            exists (select 1 from message_suppressions x where x.channel = 'sms' and x.address = c.mobile) as text_stop,
            (select x.reason from message_suppressions x where x.channel = 'email' and x.address = lower(btrim(s.email))) as email_stop,
            o.kind, o.channel, o.status, coalesce(o.done_at, o.created_at) as at
       from private_lesson_instructors i
       left join instructor_alert_contacts c on c.instructor_id = i.id
       left join staff_users s on s.id = i.staff_user_id
       left join lateral (select kind, channel, status, done_at, created_at from lesson_alert_outbox where instructor_id = i.id order by created_at desc, channel limit 1) o on true
      where true ${FRESH}
      order by i.sort_order, i.display_name`)).rows;
  const booked = (await bookedLessons(db, now)).filter(lesson => isOwnerActor(actor) || canSeeLocation(actor, lesson.school));
  const instructors = rows.filter(row => covers(actor, row.location_ids || [])).map(row => {
    const brands = [...new Set((row.location_ids || []).map((id: string) => schoolSender(id)?.brand).filter(Boolean))];
    const start = brands.length ? brands.map(brand => brand === 'goninja' ? GONINJA_TEXTS : LVLUP_TEXTS).join(' or ') : LVLUP_TEXTS;
    const mail = row.by_email === true, text = row.by_text === true && !!row.mobile;
    const mailWorks = mail && row.active === true && isValidEmail(row.email) && !isMadeUpEmail(row.email) && !row.email_stop;
    const problems = [
      mail && !row.email ? 'There is no staff login, so no email goes out.' : '',
      mail && row.email && !row.active ? 'The staff login is turned off, so no email goes out.' : '',
      mail && row.active && (row.email_stop === 'bounced' || !isValidEmail(row.email) || isMadeUpEmail(row.email)) ? 'The email address on the staff login does not work.' : '',
      mail && row.active && row.email_stop && row.email_stop !== 'bounced' ? 'They unsubscribed from our emails, so no email goes out.' : '',
      text && row.text_stop ? `They texted STOP, so no text goes out. To get texts again, they text START to ${start}.` : '',
    ].filter(Boolean);
    return {
      id: row.id, staffUserId: row.staff_user_id || null, loginEmail: row.email || null, loginName: row.login_name || row.email || null, mobile: row.mobile || null,
      byEmail: mail, byText: row.by_text === true,
      reachedBy: [mailWorks ? 'email' : '', text && !row.text_stop ? 'text' : ''].filter(Boolean),
      textsStopped: !!row.mobile && row.text_stop === true, problems,
      bookedLessons: booked.filter(lesson => lesson.instructor === row.id).length,
      last: row.kind ? `${TOLD[row.kind]}, by ${row.channel === 'sms' ? 'text' : 'email'}, ${ENDED[row.status]}, ${chicagoWhen(row.at)}` : null,
    };
  });
  return {
    on, canSwitch: isOwner(actor), emailOn: emailChannelEnabled(env), textOn: smsChannelEnabled(env),
    noInstructor: booked.filter(lesson => !lesson.instructor).length, instructors, logins: await logins(db, actor),
  };
}

const yes = (value: unknown, name: string): boolean => {
  if (typeof value !== 'boolean') throw new CrmError(400, 'bad_choice', `${name} must be on or off.`);
  return value;
};

async function saveContact(pool: SqlPool, actor: Actor, idRaw: string, body: Record<string, unknown>): Promise<void> {
  if (!manages(actor)) throw refused();
  const id = assertUuid(idRaw);
  const byEmail = yes(body.byEmail, 'Email'), byText = yes(body.byText, 'Text');
  const typed = String(body.mobile ?? '').trim();
  const mobile = typed ? normalizeSuppressionAddress('sms', typed) : null;
  if (typed && !US_MOBILE.test(mobile || '')) throw new CrmError(400, 'bad_mobile', 'Enter a US mobile number with 10 digits.');
  if (byText && !mobile) throw new CrmError(400, 'no_mobile', 'Add a mobile number to send texts.');
  const login = body.staffUserId ? assertUuid(String(body.staffUserId)) : null;
  if (byEmail && !login) throw new CrmError(400, 'no_login', 'Choose the staff login to send emails.');
  await withTx(pool, async db => {
    const row = (await db.query(`select location_ids, staff_user_id::text as staff_user_id from private_lesson_instructors where id = $1 for update`, [id])).rows[0];
    if (!row) throw new CrmError(404, 'not_found', 'Instructor not found.');
    if (!covers(actor, row.location_ids || [])) throw new CrmError(403, 'forbidden', 'This instructor covers a school that is not on this login.');
    if (login !== row.staff_user_id) {
      if (login && !(await logins(db, actor)).some(one => one.id === login)) throw new CrmError(400, 'bad_login', 'Choose a staff login from the list.');
      await db.query(`update private_lesson_instructors set staff_user_id = $2, updated_at = now() where id = $1`, [id, login]);
    }
    await db.query(
      `insert into instructor_alert_contacts (instructor_id, mobile, by_email, by_text, updated_by) values ($1, $2, $3, $4, $5)
       on conflict (instructor_id) do update set mobile = excluded.mobile, by_email = excluded.by_email, by_text = excluded.by_text, updated_by = excluded.updated_by, updated_at = now()`,
      [id, mobile, byEmail, byText, actor.email || '']);
    await db.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, detail) values ($1, 'instructor_alerts_changed', 'private_lesson_instructor', $2, $3::jsonb)`,
      [actor.email, id, JSON.stringify({ byEmail, byText, mobile: mobile ? 'saved' : 'none', login })]);
  });
}

async function flip(pool: SqlPool, actor: Actor, on: boolean, now: Date): Promise<void> {
  if (!isOwner(actor)) throw new CrmError(403, 'owner_only', 'Only an owner can turn these messages on or off.');
  await withTx(pool, async db => {
    // The same lock the 5 minute job takes, so it never sees half of this.
    await db.query(`select 1 from lesson_alert_settings where id for update`);
    const was = (await db.query(`select enabled from crm_feature_flags where key = 'lesson_alerts' for update`)).rows[0];
    if (!was) throw new CrmError(409, 'not_ready', 'This switch is not in the database yet.');
    if (was.enabled === on) return;
    await db.query(`update crm_feature_flags set enabled = $1 where key = 'lesson_alerts'`, [on]);
    await db.query(`update lesson_alert_settings set changed_by = $1, changed_at = $2`, [actor.email, now.toISOString()]);
    if (on) await startLessonAlerts(db, now); else await stopLessonAlerts(db, now);
    await db.query(
      `insert into audit_log (actor_email, action, entity_type, detail) values ($1, 'lesson_alerts_switched', 'crm_feature_flag', $2::jsonb)`, [actor.email, JSON.stringify({ on })]);
  });
}

export async function handleLessonAlerts(input: {
  method: string; parts: string[]; actor: Actor | null; body: Record<string, unknown>; pool: SqlPool; env?: OutboundEnv; now?: Date;
}): Promise<{ status: number; body: unknown }> {
  const { method, parts, actor, pool } = input;
  const now = input.now || new Date();
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (actor.role !== 'admin' && actor.role !== 'staff') throw refused();
  try {
    if (method === 'PUT' && parts.length === 5) await saveContact(pool, actor, parts[3], input.body);
    else if (method === 'PUT') await flip(pool, actor, yes(input.body.on, 'The switch'), now);
    else if (method !== 'GET' || parts.length !== 3) throw new CrmError(405, 'method_not_allowed', 'Use GET or PUT.');
    return { status: 200, body: await lessonAlertsView(pool, actor, input.env, now) };
  } catch (err) {
    rethrowDb(err);
  }
}
