/**
 * "Messages and calendar": what each sign-in wants. Switch: crm_feature_flags.message_choices, off.
 *
 *   GET /v1/me/messages            this sign-in's choices, and what is really being sent today
 *   PUT /v1/me/messages            { classReminders?, bookingEmails?, selfBookingEmails?, newsletters? }
 *   POST /v1/me/messages/calendar  { on: true | false, reset?: true }
 *
 * The choices belong to the email somebody signs in with, so two parents choose apart, and a
 * student's own sign-in chooses only for itself.
 *
 * Never chosen means what happened before this page:
 *   - class reminders: none. They start only for a sign-in that turned them on;
 *   - the email the school sends when it books a class for a family: sent;
 *   - an email for a class the sign-in books in the app itself: none. Only a sign-in that turned it on gets one
 *     (booking-confirm-emails.ts). The choice is in a column from migration 318. Before that is there, the
 *     answer leaves it out, the page shows no switch, and nothing is sent;
 *   - newsletters: whatever that address got before.
 * Tuition receipts stay where they are, in tuition-receipts.ts. They are only shown here.
 * Payment problems, one-time receipts, a class the school cancels, and closings never look here.
 */
import type { Actor } from './auth.ts';
import { calendarLinkFor, setCalendarLink, type CalendarEnv } from './family-calendar.ts';
import { noteFirstSignIn } from './family-logins.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { scheduledSendingOn } from './class-reminders.ts';
import { newslettersBlocked, resumeNewsletters } from './newsletter-optouts.ts';
import { noticeChannelOn, type NoticeEnv } from './member-notices.ts';
import { familyHouseholdActor } from './parent-identity.ts';
import type { FollowUpEnv } from './payment-followup.ts';
import { isUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { handleMyReceipts } from './tuition-receipts.ts';

export type MessageChoiceEnv = NoticeEnv & FollowUpEnv & CalendarEnv;
type Row = Record<string, any>;
const lower = (value: unknown) => String(value ?? '').trim().toLowerCase();

export const messageChoicesOn = (db: Sql) => featureOn(db, 'message_choices');

export function isMyMessagesPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'me' || parts[2] !== 'messages') return false;
  return (parts.length === 3 && (method === 'GET' || method === 'PUT')) || (parts.length === 4 && parts[3] === 'calendar' && method === 'POST');
}

/** Day-before reminders go out only when all of these are on. The page says so when they are not. */
export async function remindersSending(db: Sql, env: NoticeEnv | undefined): Promise<boolean> {
  return noticeChannelOn(env, 'email') && env?.AUTOMATION_DELIVERY_ENABLED === '1' && await messageChoicesOn(db) && await scheduledSendingOn(db);
}

/** A database from before 253 has no choices, and then nobody said no. Safe inside a transaction. */
async function choiceOf(db: Sql, email: string, column: 'booking_emails'): Promise<boolean | null> {
  if ((await db.query(`select to_regclass('message_choices') is not null as known`)).rows[0]?.known !== true) return null;
  const row = (await db.query(`select ${column} as choice from message_choices where email = $1 and now() is not null`, [lower(email)])).rows[0];
  return typeof row?.choice === 'boolean' ? row.choice : null;
}

/** Migration 318. A database from before it has no such choice. Safe inside a transaction. */
async function selfBookingKnown(db: Sql): Promise<boolean> {
  return (await db.query(
    `select exists (select 1 from pg_attribute where attrelid = to_regclass('message_choices') and attname = 'self_booking_emails' and not attisdropped) as known`,
  )).rows[0]?.known === true;
}

/**
 * True only for a sign-in that turned on "Email me when I book a class", while the switch is on, and
 * while no school email to that address is stopped: the page shows every choice off then.
 */
export async function wantsSelfBookingEmails(db: Sql, email: string): Promise<boolean> {
  const address = lower(email);
  if (!address.includes('@') || !await messageChoicesOn(db) || !await selfBookingKnown(db)) return false;
  if ((await db.query(`select self_booking_emails as choice from message_choices where email = $1 and now() is not null`, [address])).rows[0]?.choice !== true) return false;
  return await stopOf(db, address) === 'none';
}

/** False only for a sign-in that turned these off, and only while the switch is on. */
export async function wantsBookingEmails(db: Sql, email: string): Promise<boolean> {
  return !await messageChoicesOn(db) || await choiceOf(db, email, 'booking_emails') !== false;
}

/**
 * The addresses that said no to newsletters here. It counts with the switch off too: a no is never forgotten.
 * Who gets no newsletter for any reason is asked in newsletter-optouts.ts, and this is part of that.
 */
export async function newsletterNos(db: Sql, emails: string[]): Promise<Set<string>> {
  if (!emails.length || (await db.query(`select to_regclass('message_choices') is not null as known`)).rows[0]?.known !== true) return new Set();
  return new Set((await db.query(`select email from message_choices where email = any($1::text[]) and newsletters = false`, [[...new Set(emails.map(lower))]])).rows.map(row => String(row.email)));
}

/**
 * Other adults of these families who get their own copy of a newsletter, one row for each family and
 * address: a person who was added and said yes, and any sign-in that turned newsletters on itself.
 * The caller still drops every address on the unsubscribe list and every address it already has.
 * `added` means that being on the family's list is the only reason. It is asked again right before a
 * scheduled newsletter goes out, because somebody may have been removed since.
 */
export async function moreNewsletterAdults(db: Sql, familyIds: string[]): Promise<Array<{ familyId: string; email: string; added?: true }>> {
  if (!familyIds.length) return [];
  const logins = await featureOn(db, 'family_logins');
  const choices = await messageChoicesOn(db);
  if (!logins && !choices) return [];
  const rows = (await db.query(
    `select x.family_id::text as family_id, x.email, bool_and(x.added) as added from (
       select fl.family_id, fl.email, true as added from family_logins fl left join message_choices c on c.email = fl.email
        where $2::boolean and not fl.needs_staff
          and ((fl.wants_newsletters and fl.newsletters_confirmed_at is not null and c.newsletters is distinct from false)
            or ($3::boolean and fl.can_sign_in and fl.first_sign_in_at is not null and c.newsletters))
       union
       select gf.family_id, c.email, false from message_choices c
         join guardians g on c.email in (lower(btrim(g.email)), lower(btrim(g.secondary_email)))
         join guardian_families gf on gf.guardian_id = g.id
        where $3::boolean and c.newsletters
     ) x where x.family_id = any($1::uuid[]) group by 1, 2 order by 1, 2`,
    [familyIds, logins, choices],
  )).rows as Row[];
  return rows.map(row => ({ familyId: String(row.family_id), email: String(row.email), ...(row.added === true ? { added: true as const } : {}) }));
}

/** Is this address still on the list of this student's family, with newsletters on? */
export async function stillAnAddedAdult(db: Sql, memberId: string, email: string): Promise<boolean> {
  const family = isUuid(memberId) ? (await db.query(`select family_id::text as id from members where id = $1`, [memberId])).rows[0] : null;
  return !!family && (await moreNewsletterAdults(db, [String(family.id)])).some(row => row.email === lower(email));
}

/** How this address stands on the one unsubscribe list. */
async function stopOf(db: Sql, email: string): Promise<'none' | 'unsubscribed' | 'school'> {
  const reason = (await db.query(`select reason from message_suppressions where channel = 'email' and address = $1 and now() is not null`, [email])).rows[0]?.reason;
  return !reason ? 'none' : reason === 'email_unsubscribe' ? 'unsubscribed' : 'school';
}

/** Whether newsletters come to this address today. */
async function getsNewsletters(db: Sql, email: string): Promise<boolean> {
  return !!(await db.query(
    `select 1 where exists (select 1 from message_choices where email = $1 and newsletters)
        or (not exists (select 1 from message_choices where email = $1 and newsletters = false)
          and (exists (select 1 from family_logins where email = $1 and wants_newsletters and newsletters_confirmed_at is not null and not needs_staff)
            or exists (select 1 from guardians g left join notification_preferences p on p.guardian_id = g.id
                        where $1 in (lower(btrim(g.email)), lower(btrim(g.secondary_email))) and p.marketing_revoked_at is null
                          and exists (select 1 from guardian_families gf where gf.guardian_id = g.id
                            and g.id = (select o.id from guardian_families of join guardians o on o.id = of.guardian_id where of.family_id = gf.family_id order by (of.role::text = 'payer') desc, o.created_at limit 1)))
            or exists (select 1 from members m where lower(btrim(m.email)) = $1 and not exists (select 1 from guardian_families gf where gf.family_id = m.family_id))))`,
    [email],
  )).rows[0];
}

async function answer(pool: SqlPool, env: MessageChoiceEnv | undefined, actor: Actor): Promise<Record<string, unknown>> {
  const email = lower(actor.email);
  const self = await selfBookingKnown(pool);
  const row = (await pool.query(`select class_reminders, booking_emails${self ? ', self_booking_emails' : ''} from message_choices where email = $1 and now() is not null`, [email])).rows[0] as Row | undefined;
  const stopped = await stopOf(pool, email);
  let receipts: unknown = null;
  try {
    const own = (await handleMyReceipts({ method: 'GET', actor, body: {}, pool, env })).body as { on: boolean; sending: boolean };
    receipts = { on: own.on, sending: own.sending };
  } catch (err) {
    // A student's own sign-in has no receipts to choose.
    if (!(err instanceof CrmError) || err.code !== 'guardian_only') throw err;
  }
  return {
    email,
    stopped,
    classReminders: { on: stopped === 'none' && row?.class_reminders === true, sending: await remindersSending(pool, env) },
    bookingEmails: { on: stopped === 'none' && row?.booking_emails !== false },
    ...(self ? { selfBookingEmails: { on: stopped === 'none' && row?.self_booking_emails === true } } : {}),
    newsletters: { on: stopped === 'none' && await getsNewsletters(pool, email) && !(await newslettersBlocked(pool, [email])).size },
    receipts,
    calendar: await calendarLinkFor(pool, env, actor),
  };
}

const KEYS = { classReminders: 'class_reminders', bookingEmails: 'booking_emails', selfBookingEmails: 'self_booking_emails', newsletters: 'newsletters' } as const;

async function save(pool: SqlPool, actor: Actor, body: Row): Promise<void> {
  const email = lower(actor.email);
  const change: Partial<Record<keyof typeof KEYS, boolean>> = {};
  // Before migration 318 there is nowhere to keep this one, so it is not a setting yet.
  const keys: Array<keyof typeof KEYS> = ['classReminders', 'bookingEmails', 'newsletters'];
  if (await selfBookingKnown(pool)) keys.push('selfBookingEmails');
  else if (body.selfBookingEmails !== undefined) throw new CrmError(400, 'bad_setting', 'That choice is not here yet.');
  for (const key of keys) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== 'boolean') throw new CrmError(400, 'bad_setting', 'Choose on or off.');
    change[key] = body[key];
  }
  if (!Object.keys(change).length) throw new CrmError(400, 'bad_setting', 'Choose on or off.');
  await withTx(pool, async tx => {
    await tx.query(`select pg_advisory_xact_lock(hashtextextended('message-choices:' || $1, 0))`, [email]);
    const stopped = await stopOf(tx, email);
    const turnsOn = Object.values(change).some(on => on);
    if (turnsOn && stopped === 'school') throw new CrmError(409, 'ask_school', 'Emails to this address were stopped. Ask the school to turn them on again.');
    if (turnsOn && stopped === 'unsubscribed') {
      // "Unsubscribe" stopped every school email, and the page shows them all off. Turning one back on brings back only that one.
      await tx.query(`delete from message_suppressions where channel = 'email' and address = $1 and reason = 'email_unsubscribe'`, [email]);
      for (const key of keys) change[key] = change[key] === true;
    }
    const columns = keys.map(key => KEYS[key]);
    const was = (await tx.query(`select ${columns.join(', ')} from message_choices where email = $1`, [email])).rows[0] as Row | undefined;
    const next = (key: keyof typeof KEYS) => change[key] ?? was?.[KEYS[key]] ?? null;
    await tx.query(
      `insert into message_choices (email, ${columns.join(', ')}, updated_by) values ($1, ${columns.map((_column, i) => `$${i + 2}`).join(', ')}, $1)
       on conflict (email) do update set ${columns.map(column => `${column} = excluded.${column}`).join(', ')},
         updated_by = excluded.updated_by, updated_at = now()`,
      [email, ...keys.map(next)],
    );
    if (change.newsletters === true) {
      // Every earlier "no" to newsletters from this address ends with their own yes: a link in one, a reply, the desk, or a form.
      // One on a form counts for each address of that parent, so it ends only from their main one.
      if (!await resumeNewsletters(tx, email, 'self')) throw new CrmError(409, 'ask_school', 'Newsletters were stopped for all your emails. Turn them on with your main email, or ask the school.');
      // Their own yes, from their own sign-in. It also answers the question in an invite.
      await tx.query(`update family_logins set newsletters_confirmed_at = coalesce(newsletters_confirmed_at, now()), updated_at = now() where email = $1 and wants_newsletters and can_sign_in and not needs_staff`, [email]);
    }
    for (const key of Object.keys(change) as Array<keyof typeof KEYS>) {
      const before = was?.[KEYS[key]] ?? null;
      if (before === change[key]) continue;
      await tx.query(
        `insert into profile_audit (actor_email, actor_role, actor_kind, action, entity_type, entity_id, family_id, field, old_value, new_value, changed_by_parent)
         select $1, $2, 'parent', 'messages.choose', 'family', f, f, $3, $4, $5, true from unnest($6::uuid[]) as f`,
        [email, actor.role, key, before == null ? 'not chosen' : before ? 'on' : 'off', change[key] ? 'on' : 'off', actor.familyIds],
      );
    }
  });
}

export async function handleMyMessages(input: { method: string; parts: string[]; actor: Actor | null; body: Row; pool: SqlPool; env: MessageChoiceEnv }): Promise<{ status: number; body: unknown }> {
  const { method, parts, body, pool, env } = input;
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (!await messageChoicesOn(pool)) throw new CrmError(404, 'not_found', 'Not found.');
  // Staff who are also parents choose here as the parent they are.
  const actor = familyHouseholdActor(input.actor);
  if (!actor || !lower(actor.email).includes('@')) throw new CrmError(403, 'family_only', 'Sign in to your family account.');
  if (method !== 'GET' && actor.viewAs) throw new CrmError(403, 'view_only', 'This is a read-only view.');
  if (parts.length === 4) {
    if (typeof body.on !== 'boolean') throw new CrmError(400, 'bad_setting', 'Choose on or off.');
    await setCalendarLink(pool, env, actor, body.on, body.reset === true);
  } else if (method === 'PUT') {
    await noteFirstSignIn(pool, actor);
    await save(pool, actor, body);
  }
  return { status: 200, body: await answer(pool, env, actor) };
}
