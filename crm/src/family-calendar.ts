/**
 * A private calendar link for one sign-in. Apple, Google, and Outlook read it by themselves, so a
 * booked class shows up and a canceled one goes away.
 *
 *   GET /v1/public/family-calendar/<token>.ics     no sign-in: the link is the secret
 *
 * The link is 256 bits. The database keeps only its hash, and a random part that makes the link
 * again together with the Worker's own secret, so a parent can add a second phone later. A copy of
 * the database alone opens nobody's calendar.
 *
 * Every read looks up again whose email it is. When that sign-in loses the family, or makes a new
 * link, or the switch is off, the old link answers "not found". It says first names, the class or
 * event, and the school. Never a last name, a note, a payment, or a phone number.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { Actor } from './auth.ts';
import { websiteBase } from './family-account-mail.ts';
import { featureOn } from './feature-flags.ts';
import { lookupParentByEmail } from './parent-identity.ts';
import { schoolName } from './payment-followup.ts';
import { photoSecret } from './photo-sign.ts';
import { assertRateLimit, WEBSITE_PROXY_IP } from './public-guard.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';

export type CalendarEnv = { CRM_TOKEN_SECRET?: string; CRM_PUBLIC_BASE_URL?: string };
type Row = Record<string, any>;
export type Entry = { uid: string; title: string; names: string[]; school: string; start: string; end: string; allDay: boolean };

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
/** Programs ask every few hours. More than this in an hour is not a calendar. */
const READS_AN_HOUR = 40;
const lower = (value: unknown) => String(value ?? '').trim().toLowerCase();
const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');
const tokenOf = (env: CalendarEnv | undefined, email: string, nonce: string) =>
  createHmac('sha256', photoSecret(env || {})).update(['family-calendar', email, nonce].join('\n')).digest('base64url');

export function isFamilyCalendarPath(method: string, parts: string[]): boolean {
  return (method === 'GET' || method === 'HEAD') && parts.length === 4 && parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'family-calendar';
}

/** What the page shows. `link` is empty when the Worker's secret changed since: then the parent makes a new one. */
export async function calendarLinkFor(db: Sql, env: CalendarEnv | undefined, actor: Actor): Promise<{ on: boolean; link: string; webcal: string; google: string }> {
  const email = lower(actor.email);
  const row = (await db.query(`select nonce, token_hash from family_calendar_links where email = $1 and now() is not null`, [email])).rows[0];
  const token = row ? tokenOf(env, email, String(row.nonce)) : '';
  // Staff who look at a family's page see that a link exists, and never the link.
  if (!row || actor.viewAs || hashOf(token) !== row.token_hash) return { on: !!row, link: '', webcal: '', google: '' };
  const link = `${websiteBase(env)}/api/family-calendar/${token}.ics`;
  const webcal = link.replace(/^https:/, 'webcal:');
  return { on: true, link, webcal, google: `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(webcal)}` };
}

/** Turns the link on or off, or makes a new one. The old link stops at once. */
export async function setCalendarLink(pool: SqlPool, env: CalendarEnv | undefined, actor: Actor, on: boolean, reset: boolean): Promise<void> {
  const email = lower(actor.email);
  await withTx(pool, async tx => {
    await tx.query(`select pg_advisory_xact_lock(hashtextextended('family-calendar:' || $1, 0))`, [email]);
    const has = !!(await tx.query(`select 1 from family_calendar_links where email = $1`, [email])).rows[0];
    if (on ? has && !reset : !has) return;
    if (on) {
      const nonce = randomBytes(32).toString('base64url');
      await tx.query(
        `insert into family_calendar_links (email, nonce, token_hash) values ($1, $2, $3)
         on conflict (email) do update set nonce = excluded.nonce, token_hash = excluded.token_hash, created_at = now(), last_read_on = null`,
        [email, nonce, hashOf(tokenOf(env, email, nonce))],
      );
    } else {
      await tx.query(`delete from family_calendar_links where email = $1`, [email]);
    }
    await tx.query(
      `insert into profile_audit (actor_email, actor_role, actor_kind, action, entity_type, entity_id, family_id, field, new_value, changed_by_parent)
       select $1, $2, 'parent', 'calendar.link', 'family', f, f, 'calendarLink', $3, true from unnest($4::uuid[]) as f`,
      [email, actor.role, on ? (has ? 'new link' : 'on') : 'off', actor.familyIds],
    );
  });
}

const two = (n: number) => String(n).padStart(2, '0');
const utc = (at: Date) => `${at.getUTCFullYear()}${two(at.getUTCMonth() + 1)}${two(at.getUTCDate())}T${two(at.getUTCHours())}${two(at.getUTCMinutes())}${two(at.getUTCSeconds())}Z`;
const dayOnly = (day: string) => day.replace(/-/g, '');
const words = (value: string) => value.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, ' ');

/** No line may be longer than 75 bytes. The next one starts with a space. */
function fold(line: string): string {
  let out = '';
  let row = '';
  for (const letter of line) {
    if (Buffer.byteLength(row + letter) > 74) { out += row + '\r\n '; row = ''; }
    row += letter;
  }
  return out + row;
}

const listed = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0] || '');

/** The file itself. Pure. `feed` false is a file sent once with an email: it has no name of its own and is never asked for again. */
export function calendarText(entries: Entry[], now = new Date(), feed = true): string {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//LVLUP Martial Arts//Family calendar//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    ...(feed ? ['X-WR-CALNAME:Family classes', 'X-WR-TIMEZONE:America/Chicago', 'REFRESH-INTERVAL;VALUE=DURATION:PT4H', 'X-PUBLISHED-TTL:PT4H'] : []),
    ...entries.flatMap(row => ['BEGIN:VEVENT', `UID:${words(row.uid)}@lvlupma.com`, `DTSTAMP:${utc(now)}`,
      ...(row.allDay ? [`DTSTART;VALUE=DATE:${dayOnly(row.start)}`, `DTEND;VALUE=DATE:${dayOnly(row.end)}`] : [`DTSTART:${utc(new Date(row.start))}`, `DTEND:${utc(new Date(row.end))}`]),
      `SUMMARY:${words(`${listed(row.names)}: ${row.title}`)}`, ...(row.school ? [`LOCATION:${words(row.school)}`] : []), 'END:VEVENT']),
    'END:VCALENDAR', ''].map(fold).join('\r\n');
}

/** SQL: a clock time such as 17:30. Anything else, and the event is put in as a whole day. */
const CLOCK = `'^([01]?[0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$'`;
const iso = (value: unknown) => new Date(value as string).toISOString();

/** Two months back, so last week does not vanish from somebody's calendar, and a year ahead. */
async function entriesFor(db: Sql, students: string[]): Promise<Entry[]> {
  const name = `coalesce(nullif(btrim(m.preferred_name), ''), m.first_name)`;
  const classes = (await db.query(
    `select s.id::text as id, s.title, s.location_id, s.starts_at, s.ends_at, array_agg(distinct ${name} order by ${name}) as names
       from bookings b join class_sessions s on s.id = b.session_id join members m on m.id = b.member_id
      where b.member_id = any($1::uuid[]) and b.kind = 'member' and b.status = 'booked' and s.status = 'scheduled'
        and s.starts_at > now() - interval '60 days' and s.starts_at < now() + interval '366 days'
      group by s.id order by s.starts_at, s.id limit 2000`,
    [students],
  )).rows as Row[];
  const events = (await db.query(
    `select e.id::text as id, e.name, coalesce(e.location_id, min(m.location_id)) as location_id, e.starts_on::text as starts_on, (coalesce(e.ends_on, e.starts_on) + 1)::text as day_after,
            case when coalesce(e.ends_on, e.starts_on) = e.starts_on and e.start_time ~ ${CLOCK} then (e.starts_on + e.start_time::time) at time zone 'America/Chicago' end as starts_at,
            case when e.end_time ~ ${CLOCK} then (e.starts_on + e.end_time::time) at time zone 'America/Chicago' end as ends_at,
            array_agg(distinct ${name} order by ${name}) as names
       from event_registrations r join events e on e.id = r.event_id join members m on m.id = r.member_id
      where r.member_id = any($1::uuid[]) and r.status = 'registered' and e.cancelled_at is null and e.starts_on is not null
        and e.starts_on > current_date - 60 and e.starts_on < current_date + 366
      group by e.id order by e.starts_on, e.id limit 500`,
    [students],
  )).rows as Row[];
  return [
    ...classes.map((row): Entry => ({
      uid: `class-${row.id}`, title: String(row.title), names: (row.names as string[]).map(String), school: schoolName(String(row.location_id)),
      start: iso(row.starts_at), end: iso(row.ends_at), allDay: false,
    })),
    ...events.map((row): Entry => {
      const start = row.starts_at ? iso(row.starts_at) : '';
      const end = start && row.ends_at && iso(row.ends_at) > start ? iso(row.ends_at) : start && new Date(Date.parse(start) + 3600000).toISOString();
      return {
        uid: `event-${row.id}`, title: String(row.name), names: (row.names as string[]).map(String), school: schoolName(String(row.location_id)),
        start: start || String(row.starts_on), end: end || String(row.day_after), allDay: !start,
      };
    }),
  ];
}

const HEADERS = { 'x-robots-tag': 'noindex, nofollow', 'referrer-policy': 'no-referrer' };

export async function handleFamilyCalendar(input: { parts: string[]; ip?: string; pool: SqlPool }): Promise<{ status: number; body: unknown; text: string; contentType: string; headers: Record<string, string> }> {
  const { pool } = input;
  const gone = { status: 404, body: undefined, text: 'Not found', contentType: 'text/plain; charset=utf-8', headers: HEADERS };
  const token = String(input.parts[3] || '').replace(/\.ics$/, '');
  if (!TOKEN_RE.test(token) || !await featureOn(pool, 'message_choices')) return gone;
  const hash = hashOf(token);
  const row = (await pool.query(`select email from family_calendar_links where token_hash = $1 and now() is not null`, [hash])).rows[0];
  // A known link is counted by itself. A wrong one is counted by who asks, except through the website, where everybody has one address.
  const ip = String(input.ip || '').trim();
  if (row) await assertRateLimit(pool, {}, { ip: hash.slice(0, 32), endpoint: 'family-calendar', limit: READS_AN_HOUR, windowSec: 3600 });
  else if (ip !== WEBSITE_PROXY_IP) await assertRateLimit(pool, {}, { ip, endpoint: 'family-calendar-miss', limit: 30, windowSec: 3600 });
  const match = row ? await lookupParentByEmail(pool, String(row.email)) : null;
  if (!row || !match) return gone;
  const students = match.role === 'guardian'
    ? (await pool.query(`select id::text as id from members where family_id = any($1::uuid[])`, [match.familyIds])).rows.map(one => String(one.id))
    : match.memberId ? [match.memberId] : [];
  if (!students.length) return gone;
  await pool.query(`update family_calendar_links set last_read_on = current_date where token_hash = $1 and last_read_on is distinct from current_date`, [hash]);
  return { status: 200, body: undefined, text: calendarText(await entriesFor(pool, students)), contentType: 'text/calendar; charset=utf-8', headers: HEADERS };
}

