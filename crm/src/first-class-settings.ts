/**
 * Settings, Free classes: one switch per school for "families book here", one per message, and
 * the list of what is left to do before turning it on. Only the owner changes anything. School
 * leads and ops can read it and bring in GymDesk bookings.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { chicagoWhen } from './dates.ts';
import { sessionSeatCapacity } from './eligibility.ts';
import { CrmError } from './errors.ts';
import { worksTheDesk } from './first-class-desk.ts';
import { linksReady, notMigrated, openClasses } from './first-class.ts';
import { approvedKeys, FOLLOW_UP_KEYS, introCreditCents, MESSAGE_KEYS, messageSamples, TIMED_KEYS, type FirstClassMessageEnv, type MessageKey } from './first-class-messages.ts';
import { firstClassLabel, isFirstClassSchool, type FirstClassSchool } from './first-class-titles.ts';
import { scheduledSendingOn } from './class-reminders.ts';
import { emailChannelEnabled, smsChannelEnabled } from './outbound.ts';
import { deliveryRestricted } from './parked-access.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { recordSettingsChange } from './school-settings-read.ts';
import { isOwnerActor } from './staff-access.ts';
import { isExampleText, loadWaiverText } from './waiver-text.ts';

type Row = Record<string, any>;

function assertReader(actor: Actor | null, locationId: string): FirstClassSchool {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (!isFirstClassSchool(locationId) || !canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  if (!worksTheDesk(actor)) throw new CrmError(403, 'forbidden', 'A school lead or the owner sees these settings.');
  return locationId;
}

/** Coming classes that sound like a first class but have no mark, so families would never see them. */
async function unreadTitles(db: Sql, locationId: string): Promise<Array<{ title: string; classes: number }>> {
  return (await db.query(
    `select btrim(title) as title, count(*)::int as n from class_sessions
      where location_id = $1 and status = 'scheduled' and starts_at > now() and not trial_open and title ~* '\\m(1st|first|trial|intro)\\M'
      group by 1 order by 2 desc, 1 limit 20`, [locationId],
  )).rows.map(row => ({ title: String(row.title), classes: Number(row.n) }));
}

export async function readFirstClassSettings(pool: Sql, actor: Actor | null, env: FirstClassMessageEnv, locationId: string, now: Date): Promise<Row> {
  const school = assertReader(actor, locationId);
  let row: Row | undefined;
  try {
    row = (await pool.query(`select * from first_class_settings where location_id = $1`, [school])).rows[0];
  } catch (err) {
    if (notMigrated(err)) throw new CrmError(503, 'not_ready', 'Free class booking is not set up in the database yet.');
    throw err;
  }
  const open = await openClasses(pool, school, now);
  const waiver = (await loadWaiverText(pool, school)).find(item => item.code === 'trial_class');
  const booked = (await pool.query(
    `select l.child_name, l.guardian_name, s.starts_at from bookings b join class_sessions s on s.id = b.session_id join leads l on l.id = b.lead_id
      where s.location_id = $1 and b.kind = 'trial' and b.status = 'booked' and b.gymdesk_ref is null and s.starts_at > $2::timestamptz order by s.starts_at limit 200`, [school, now.toISOString()],
  )).rows;
  const messages = (row?.messages || {}) as Record<string, boolean>;
  const ready = approvedKeys();
  return {
    locationId: school, on: row?.booking_on === true, onAt: row?.booking_on_at || null, onBy: row?.booking_on_by || '', version: Number(row?.version || 0), canChange: isOwnerActor(actor!),
    messages: messageSamples(school, await introCreditCents(pool, school)).map(item => ({ ...item, approved: ready.includes(item.key), on: messages[item.key] === true, timed: TIMED_KEYS.includes(item.key), followUp: FOLLOW_UP_KEYS.includes(item.key) })),
    sending: {
      email: emailChannelEnabled(env), text: smsChannelEnabled(env), scheduled: await scheduledSendingOn(pool), followUps: env.AUTOMATION_DELIVERY_ENABLED === '1', test: deliveryRestricted(env),
    },
    checks: {
      kinds: [...new Set(open.map(item => firstClassLabel(item.program, item.ageMin, item.ageMax)))].sort(),
      spots: open.reduce((sum, item) => sum + sessionSeatCapacity(item.capacity) - item.taken, 0), classes: open.length,
      unread: await unreadTitles(pool, school), waiver: !!waiver && !isExampleText(waiver), links: linksReady(env),
      gymdeskChecked: row?.gymdesk_checked_at ? { at: row.gymdesk_checked_at, by: row.gymdesk_checked_by || '' } : null,
      gymdeskClosed: row?.gymdesk_closed_at ? { at: row.gymdesk_closed_at, by: row.gymdesk_closed_by || '' } : null,
    },
    bookedHere: booked.map(item => ({ name: String(item.child_name || ''), parent: String(item.guardian_name || ''), when: chicagoWhen(item.starts_at) })),
  };
}

/**
 * PATCH body: { version, booking?, anyway?, noConfirmation?, messages?, gymdeskClosed? }. Turning booking on
 * never turns a message on by itself: what the owner picked comes in `messages`. Without a confirmation
 * email that really goes out, booking turns on only when the owner said so in `noConfirmation`.
 */
export async function saveFirstClassSettings(pool: SqlPool, actor: Actor | null, env: FirstClassMessageEnv, locationId: string, body: Row, now: Date): Promise<Row> {
  const school = assertReader(actor, locationId);
  if (!isOwnerActor(actor!)) throw new CrmError(403, 'forbidden', 'Only the owner changes this.');
  const before = await readFirstClassSettings(pool, actor, env, school, now);
  if (body.booking === true && !before.on) {
    if (!before.checks.links) throw new CrmError(409, 'no_links', 'Private links are not set up, so families could not change their class. Ask whoever runs the CRM to set CRM_TOKEN_SECRET.');
    if (!before.checks.spots) throw new CrmError(409, 'no_classes', 'No first class has an open spot in the next 4 weeks. Add the first classes in Schedule first.');
    if (body.anyway !== true && (before.checks.unread.length || !before.checks.waiver || !before.checks.gymdeskChecked || !before.checks.gymdeskClosed)) {
      throw new CrmError(409, 'not_done', 'Some steps are not done yet. Turn it on anyway?');
    }
  }
  const picked: Partial<Record<MessageKey, boolean>> = {};
  if (body.messages && typeof body.messages === 'object') {
    for (const [key, value] of Object.entries(body.messages)) {
      if (!(MESSAGE_KEYS as readonly string[]).includes(key) || typeof value !== 'boolean') throw new CrmError(400, 'bad_message', 'That message is not on the list.');
      picked[key as MessageKey] = value;
    }
    const notRead = messageSamples(school, 0).find(item => picked[item.key] === true && !approvedKeys().includes(item.key));
    if (notRead) throw new CrmError(409, 'not_approved', `The words of “${notRead.name}” are not approved yet, so it cannot be turned on.`);
  }
  if (body.booking === true && !before.on && body.noConfirmation !== true) {
    const mail = before.messages.find((item: Row) => item.key === 'confirm_email');
    if (!(picked.confirm_email ?? mail.on)) throw new CrmError(409, 'no_confirmation', 'The confirmation email is off, so families would get nothing in writing. Turn it on, or say you want to go on without it.');
    if (!before.sending.email || before.sending.test) throw new CrmError(409, 'no_confirmation', 'The CRM is not sending emails right now, so families would get nothing in writing. Say you want to go on without it, or wait.');
  }
  const by = actor!.email || 'owner';
  await withTx(pool, async db => {
    const row = (await db.query(`select * from first_class_settings where location_id = $1 for update`, [school])).rows[0];
    if (Number(body.version) !== Number(row.version)) throw new CrmError(409, 'changed', 'Somebody else changed this. Check it and try again.');
    const on = typeof body.booking === 'boolean' ? body.booking : row.booking_on === true;
    const messages = { ...(row.messages || {}), ...picked };
    const closed = typeof body.gymdeskClosed === 'boolean' ? body.gymdeskClosed : !!row.gymdesk_closed_at;
    await db.query(
      `update first_class_settings set booking_on = $2, messages = $3::jsonb,
              booking_on_at = case when $2 and not booking_on then now() when $2 then booking_on_at end, booking_on_by = case when $2 and not booking_on then $5 when $2 then booking_on_by end,
              gymdesk_closed_at = case when $4 then coalesce(gymdesk_closed_at, now()) end, gymdesk_closed_by = case when $4 then coalesce(gymdesk_closed_by, $5) end,
              version = version + 1, updated_by = $5, updated_at = now() where location_id = $1`,
      [school, on, JSON.stringify(messages), closed, by],
    );
    const values = (booking: boolean, list: Record<string, boolean>, shut: boolean) =>
      ({ 'Families book free classes here': booking, ...Object.fromEntries(messageSamples(school, 0).map(item => [item.name, list[item.key] === true])), 'Closed in GymDesk': shut });
    await recordSettingsChange(db, { locationId: school, section: 'free_classes', before: values(row.booking_on === true, row.messages || {}, !!row.gymdesk_closed_at), after: values(on, messages, closed), by });
  });
  return readFirstClassSettings(pool, actor, env, school, now);
}
