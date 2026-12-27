/**
 * Follow-ups after a person reports a first-class outcome.
 *
 * Staff in the CRM, or a scoped bot recording a staff reply, start them.
 * Automatic check-in alone does not. The database switch
 * crm_feature_flags.first_class_followups defaults off. Existing automation
 * workflows stay disabled.
 *
 * Only owner-approved first-class wording is sent. Unapproved steps are stored
 * and skipped. Quiet hours, opt-outs, and the send log stay on the shared door.
 */
import { featureOn } from './feature-flags.ts';
import { isValidEmail } from './email-send.ts';
import { CrmError } from './errors.ts';
import { phone10 } from './ads-leads.ts';
import { toE164 } from './automation-run.ts';
import {
  afterClassEmail, afterClassText, firstClassEmailFooter, introCreditCents, missedEmail, missedText, noshowDay5Text,
  wordingApproved, type FirstClassMessageEnv, type Person,
} from './first-class-messages.ts';
import { isSuppressed } from './message-suppressions.ts';
import { isFirstClassSchool, type FirstClassSchool } from './first-class-titles.ts';
import { linkToken, ageNumber } from './first-class.ts';
import { noticeDepsFor, sendMemberNotice } from './member-notices.ts';
import { splitName } from './names.ts';
import { emailChannelEnabled, smsChannelEnabled, type OutboundDeps } from './outbound.ts';
import { applyProgramTagsForLead, programTagFor, type ProgramTrack } from './program-tags.ts';
import type { Sql, SqlPool } from './query.ts';

type Row = Record<string, any>;
export type FollowupEnv = FirstClassMessageEnv;

const DAY = 86_400_000;
const LIVE_MEMBERSHIP = `('trial', 'active', 'hold', 'pending_cancel', 'past_due')`;

export function normalizeEmail(value: unknown): string {
  return String(value ?? '').trim().toLowerCase();
}

const EMAIL_MATCH = (alias: string, fields: string[]) =>
  fields.map(field => `lower(btrim(coalesce(${alias}.${field}, ''))) = $1`).join(' or ');

/** True when any lead or member sharing this email already has a live membership. */
export async function familyHasMembership(db: Sql, email: unknown): Promise<boolean> {
  const key = normalizeEmail(email);
  if (!key) return false;
  const row = (await db.query(
    `select 1 where exists (
        select 1 from leads l
         where (${EMAIL_MATCH('l', ['email', 'secondary_email'])})
           and (l.converted_member_id is not null or l.pipeline_status = 'converted')
      ) or exists (
        select 1 from guardians g
          join guardian_families gf on gf.guardian_id = g.id
          join memberships ms on ms.family_id = gf.family_id
         where (${EMAIL_MATCH('g', ['email', 'secondary_email', 'email_2'])})
           and ms.status::text in ${LIVE_MEMBERSHIP}
      ) or exists (
        select 1 from members m
          join memberships ms on ms.family_id = m.family_id
         where lower(btrim(coalesce(m.email, ''))) = $1 and ms.status::text in ${LIVE_MEMBERSHIP}
      )`,
    [key],
  )).rows[0];
  return !!row;
}

/** Emails that belong with this address: the lead, its second email, and the guardians on that family. */
export async function familyEmails(db: Sql, email: unknown): Promise<string[]> {
  const key = normalizeEmail(email);
  if (!key) return [];
  try {
    const rows = (await db.query(
      `select distinct lower(btrim(v)) as email from (
          select l.email as v from leads l
           where lower(btrim(coalesce(l.email, ''))) = $1 or lower(btrim(coalesce(l.secondary_email, ''))) = $1
          union all
          select l.secondary_email from leads l
           where lower(btrim(coalesce(l.email, ''))) = $1 or lower(btrim(coalesce(l.secondary_email, ''))) = $1
          union all
          select g.email from guardians g
           where $1 in (lower(btrim(coalesce(g.email, ''))), lower(btrim(coalesce(g.secondary_email, ''))), lower(btrim(coalesce(g.email_2, ''))))
          union all
          select g.secondary_email from guardians g
           where $1 in (lower(btrim(coalesce(g.email, ''))), lower(btrim(coalesce(g.secondary_email, ''))), lower(btrim(coalesce(g.email_2, ''))))
          union all
          select g.email_2 from guardians g
           where $1 in (lower(btrim(coalesce(g.email, ''))), lower(btrim(coalesce(g.secondary_email, ''))), lower(btrim(coalesce(g.email_2, ''))))
        ) x where coalesce(btrim(v), '') <> ''`,
      [key],
    )).rows;
    return [...new Set([key, ...rows.map(row => String(row.email))])];
  } catch (err) {
    throw err;
  }
}

async function familyHasMembershipOnAny(db: Sql, email: unknown): Promise<boolean> {
  for (const one of await familyEmails(db, email)) {
    if (await familyHasMembership(db, one)) return true;
  }
  return false;
}

async function switchedOn(db: Sql): Promise<boolean> {
  return featureOn(db, 'first_class_followups');
}

/**
 * Imported GymDesk first classes, and families still on a GymDesk automation,
 * stay with GymDesk. Attendance and program tags still record.
 * A lookup error holds the family: a failed check must not send.
 * GymDesk is not read.
 */
export async function heldForGymdesk(db: Sql, bookingId: string, email: unknown): Promise<boolean> {
  const key = normalizeEmail(email);
  try {
    const row = (await db.query(
      `with mine as (
          select b.id, b.lead_id, l.email, l.secondary_email, l.source
            from bookings b join leads l on l.id = b.lead_id
           where b.id = $1::uuid
        ), emails as (
          select lower(btrim(v)) as email from mine,
            lateral (values (mine.email), (mine.secondary_email), ($2)) as x(v)
           where coalesce(btrim(v), '') <> ''
        )
        select 1 where exists (
          select 1 from first_class_followup_holds h
           where h.cleared_at is null
             and (h.booking_id = $1::uuid or ($2 <> '' and lower(btrim(h.family_email)) = $2)
                  or lower(btrim(h.family_email)) in (select email from emails))
        ) or (
          not exists (
            select 1 from first_class_followup_releases r
             where lower(btrim(r.family_email)) in (select email from emails)
          ) and (
            exists (
              select 1 from bookings b
               where (b.id = $1::uuid or b.lead_id in (select lead_id from mine)
                      or b.lead_id in (
                        select l.id from leads l
                         where lower(btrim(coalesce(l.email, ''))) in (select email from emails)
                            or lower(btrim(coalesce(l.secondary_email, ''))) in (select email from emails)
                      ))
                 and (b.source = 'gymdesk_import' or b.gymdesk_ref is not null)
            ) or exists (
              select 1 from leads l
               where (l.id in (select lead_id from mine)
                      or lower(btrim(coalesce(l.email, ''))) in (select email from emails)
                      or lower(btrim(coalesce(l.secondary_email, ''))) in (select email from emails))
                 and l.source = 'gymdesk_lead'
            ) or exists (
              select 1 from external_ids e
               where e.system = 'gymdesk'
                 and (
                   (e.entity_type = 'booking' and e.entity_id = $1::uuid)
                   or (e.entity_type = 'lead' and e.entity_id in (select lead_id from mine))
                 )
            )
          )
        )`,
      [bookingId, key],
    )).rows[0];
    return !!row;
  } catch {
    return true;
  }
}

async function loadBooking(db: Sql, bookingId: string): Promise<Row | null> {
  return (await db.query(
    `select b.id, b.lead_id, b.status, b.session_id, b.source, b.gymdesk_ref, s.location_id, s.starts_at, s.ends_at, s.trial_program,
            l.email, l.phone, l.child_age, l.child_name, l.first_name, l.guardian_name, l.guardian_first_name,
            l.text_consent_at, l.converted_member_id, l.pipeline_status, l.source as lead_source,
            exists (select 1 from attendance a where a.session_id = b.session_id and a.lead_id = b.lead_id and a.status in ('present', 'late')) as attended
       from bookings b join class_sessions s on s.id = b.session_id join leads l on l.id = b.lead_id
      where b.id = $1 and b.kind = 'trial'`,
    [bookingId],
  )).rows[0] || null;
}

function personOf(env: FollowupEnv, row: Row): Person | null {
  if (!isFirstClassSchool(row.location_id)) return null;
  const years = ageNumber(row.child_age) ?? 0;
  const first = String(row.first_name || splitName(row.child_name).firstName || 'Your child');
  const parent = String(row.guardian_first_name || splitName(row.guardian_name).firstName || 'there');
  const at = new Date(row.starts_at);
  return {
    school: row.location_id as FirstClassSchool,
    parent, first, adult: years >= 18, grown: years >= 18,
    program: row.trial_program ? String(row.trial_program) : null,
    when: at.toISOString(), time: '', link: linkToken(env, String(row.id)),
  };
}

async function familyReplied(db: Sql, row: Row, since: Date): Promise<boolean> {
  const email = normalizeEmail(row.email);
  const phone = phone10(row.phone);
  const found = (await db.query(
    `select 1 from inbound_messages
      where received_at >= $1::timestamptz
        and coalesce(keyword, 'none') not in ('stop', 'start', 'help')
        and (
          ($2 <> '' and lower(btrim(from_address)) = $2)
          or ($3 <> '' and right(regexp_replace(from_address, '[^0-9]', '', 'g'), 10) = $3)
        )
      limit 1`,
    [since.toISOString(), email, phone],
  )).rows[0];
  return !!found;
}

async function rebooked(db: Sql, row: Row): Promise<boolean> {
  const found = (await db.query(
    `select 1 from bookings b join class_sessions s on s.id = b.session_id
      where b.lead_id = $1 and b.id <> $2 and b.kind = 'trial' and b.status = 'booked' and s.status = 'scheduled'
        and s.starts_at > $3::timestamptz
      limit 1`,
    [row.lead_id, row.id, row.starts_at],
  )).rows[0];
  return !!found;
}

async function stopJourney(db: Sql, journeyId: string, reason: string): Promise<void> {
  await db.query(
    `update first_class_followup_journeys set status = 'stopped', stop_reason = $2, stopped_at = now()
      where id = $1 and status = 'active'`,
    [journeyId, reason],
  );
  await db.query(
    `update first_class_followup_steps set status = 'canceled', skip_reason = $2, done_at = now()
      where journey_id = $1 and status = 'pending'`,
    [journeyId, reason],
  );
  await db.query(
    `update first_class_followup_tasks set status = 'canceled', closed_at = now()
      where journey_id = $1 and status = 'open'`,
    [journeyId],
  );
}

export async function stopFollowupsForLead(db: Sql, leadId: string, reason: string): Promise<void> {
  if (!await switchedOn(db)) return;
  const rows = (await db.query(
    `select id from first_class_followup_journeys where lead_id = $1 and status = 'active'`,
    [leadId],
  )).rows;
  for (const row of rows) await stopJourney(db, String(row.id), reason);
}

export async function stopFollowupsForEmail(db: Sql, email: unknown, reason: string): Promise<void> {
  if (!await switchedOn(db)) return;
  const key = normalizeEmail(email);
  if (!key) return;
  const rows = (await db.query(
    `select id from first_class_followup_journeys where family_email = $1 and status = 'active'`,
    [key],
  )).rows;
  for (const row of rows) await stopJourney(db, String(row.id), reason);
  const leads = (await db.query(`select id from leads where lower(btrim(email)) = $1`, [key])).rows;
  for (const lead of leads) await stopFollowupsForLead(db, String(lead.id), reason);
}

/** A family reply, including STOP, ends sales and trial follow-ups for that email or phone. */
export async function stopFollowupsOnReply(db: Sql, from: string, channel: 'email' | 'sms'): Promise<void> {
  if (!await switchedOn(db)) return;
  if (channel === 'email') {
    await stopFollowupsForEmail(db, from, 'replied');
    return;
  }
  const phone = phone10(from);
  if (!phone) return;
  const leads = (await db.query(
    `select id, email from leads where right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = $1`,
    [phone],
  )).rows;
  for (const lead of leads) {
    await stopFollowupsForLead(db, String(lead.id), 'replied');
    if (lead.email) await stopFollowupsForEmail(db, lead.email, 'replied');
  }
}

async function cancelActive(db: Sql, bookingId: string, reason: string): Promise<void> {
  const rows = (await db.query(
    `select id from first_class_followup_journeys where booking_id = $1 and status = 'active'`,
    [bookingId],
  )).rows;
  for (const row of rows) await stopJourney(db, String(row.id), reason);
}

async function insertJourney(db: Sql, row: Row, outcome: 'attended' | 'no_show' | 'enrolled', track: ProgramTrack | null, reportedBy: string): Promise<string | null> {
  const existing = (await db.query(
    `select id, outcome from first_class_followup_journeys where booking_id = $1 and status = 'active'`,
    [row.id],
  )).rows[0];
  if (existing && existing.outcome === outcome) return String(existing.id);
  if (existing) await stopJourney(db, String(existing.id), 'corrected');
  const id = String((await db.query(
    `insert into first_class_followup_journeys
       (booking_id, lead_id, location_id, outcome, track, family_email, reported_by)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [row.id, row.lead_id, row.location_id, outcome, track, normalizeEmail(row.email), reportedBy],
  )).rows[0].id);
  return id;
}

async function addStep(db: Sql, journeyId: string, step: string, due: Date): Promise<void> {
  await db.query(
    `insert into first_class_followup_steps (journey_id, step_key, due_at)
     values ($1, $2, $3::timestamptz)
     on conflict (journey_id, step_key) do nothing`,
    [journeyId, step, due.toISOString()],
  );
}

/**
 * A person reported Here, Did not come, or Undo. Automatic check-in never calls this.
 * `source` is staff or bot. Past classes marked while the switch was off are not scanned later.
 */
export async function reportFirstClassOutcome(
  pool: SqlPool,
  env: FollowupEnv,
  bookingId: string,
  mark: 'here' | 'absent' | 'undo',
  now: Date,
  reportedBy: 'staff' | 'bot' = 'staff',
  deps = noticeDepsFor(pool, env),
): Promise<void> {
  try {
    if (!await switchedOn(pool)) return;
    const row = await loadBooking(pool, bookingId);
    if (!row) return;
    if (mark === 'undo') {
      await cancelActive(pool, bookingId, 'undo');
      return;
    }
    await applyProgramTagsForLead(pool, String(row.lead_id));
    if (await heldForGymdesk(pool, bookingId, row.email)) return;
    if (row.converted_member_id || row.pipeline_status === 'converted' || await familyHasMembershipOnAny(pool, row.email)) {
      await stopFollowupsForEmail(pool, row.email, 'enrolled');
      return;
    }
    const mapped = programTagFor(row.trial_program, row.child_age);
    if (mark === 'here') {
      const journeyId = await insertJourney(pool, row, 'attended', mapped.track, reportedBy);
      if (!journeyId) return;
      await addStep(pool, journeyId, 'thank_you', now);
      await addStep(pool, journeyId, 'trial_followup', now);
      await addStep(pool, journeyId, 'attended_day1', new Date(now.getTime() + DAY));
    } else {
      const journeyId = await insertJourney(pool, row, 'no_show', mapped.track, reportedBy);
      if (!journeyId) return;
      await addStep(pool, journeyId, 'rebook', now);
      await addStep(pool, journeyId, 'noshow_day2', new Date(now.getTime() + 2 * DAY));
      await addStep(pool, journeyId, 'noshow_day5', new Date(now.getTime() + 5 * DAY));
    }
    await runFirstClassFollowups(pool, env, now, deps);
  } catch {
    /* attendance is already saved. A follow-up miss must not undo the mark. */
  }
}

/** Booking or moving a first class applies the program tag and stops a no-show journey. */
export async function afterFirstClassBooked(pool: SqlPool, leadId: string): Promise<void> {
  try {
    if (!await switchedOn(pool)) return;
    await applyProgramTagsForLead(pool, leadId);
    const lead = (await pool.query(`select email from leads where id = $1`, [leadId])).rows[0];
    const open = (await pool.query(
      `select j.id from first_class_followup_journeys j
        where j.lead_id = $1 and j.status = 'active' and j.outcome = 'no_show'`,
      [leadId],
    )).rows;
    const booked = (await pool.query(
      `select 1 from bookings b join class_sessions s on s.id = b.session_id
        where b.lead_id = $1 and b.kind = 'trial' and b.status = 'booked' and s.status = 'scheduled' and s.starts_at > now()
        limit 1`,
      [leadId],
    )).rows[0];
    if (booked) for (const row of open) await stopJourney(pool, String(row.id), 'rebooked');
    if (lead?.email && await familyHasMembershipOnAny(pool, lead.email)) await stopFollowupsForEmail(pool, lead.email, 'enrolled');
  } catch {
    /* booking stays saved */
  }
}

/** Enrolled: program tag only. No thank-you, trial, or no-show follow-up. */
export async function afterLeadEnrolled(pool: SqlPool, leadId: string): Promise<void> {
  try {
    if (!await switchedOn(pool)) return;
    const lead = (await pool.query(
      `select id, email, location_id, converted_member_id from leads where id = $1`,
      [leadId],
    )).rows[0];
    if (!lead) return;
    await applyProgramTagsForLead(pool, leadId);
    const booking = (await pool.query(
      `select b.id from bookings b join class_sessions s on s.id = b.session_id
        where b.lead_id = $1 and b.kind = 'trial' order by s.starts_at desc limit 1`,
      [leadId],
    )).rows[0];
    if (booking) {
      await cancelActive(pool, String(booking.id), 'enrolled');
      await pool.query(
        `insert into first_class_followup_journeys
           (booking_id, lead_id, location_id, outcome, family_email, status, stop_reason, reported_by, stopped_at)
         values ($1, $2, $3, 'enrolled', $4, 'done', 'enrolled', 'staff', now())`,
        [booking.id, leadId, lead.location_id, normalizeEmail(lead.email)],
      );
    }
    await stopFollowupsForLead(pool, leadId, 'enrolled');
    if (lead.email) await stopFollowupsForEmail(pool, lead.email, 'enrolled');
  } catch {
    /* enrollment stays saved */
  }
}

async function stillOpen(db: Sql, journey: Row, booking: Row, now: Date): Promise<string | null> {
  if (journey.status !== 'active') return 'stopped';
  if (booking.converted_member_id || booking.pipeline_status === 'converted') return 'enrolled';
  if (await familyHasMembershipOnAny(db, booking.email || journey.family_email)) return 'family_member';
  if (await heldForGymdesk(db, String(booking.id), booking.email || journey.family_email)) return 'gymdesk';
  if (await familyReplied(db, booking, new Date(journey.started_at))) return 'replied';
  if (journey.outcome === 'no_show' && await rebooked(db, booking)) return 'rebooked';
  if (journey.outcome === 'attended' && booking.status === 'no_show') return 'corrected';
  if (journey.outcome === 'no_show' && booking.attended) return 'corrected';
  if (journey.outcome === 'attended' && !booking.attended) return 'undo';
  if (journey.outcome === 'no_show' && booking.status !== 'no_show') return 'undo';
  void now;
  return null;
}

async function sendApproved(
  db: Sql, env: FollowupEnv, deps: OutboundDeps, booking: Row, person: Person,
  wordingEmail: string, wordingText: string, emailWords: { subject: string; text: string } | null, textWords: string | null,
  occurrence: string, now: Date,
): Promise<void> {
  const school = booking.location_id as FirstClassSchool;
  const toEmail = String(booking.email || '').trim();
  const phone = booking.text_consent_at ? toE164(booking.phone) : null;
  if (emailWords && wordingApproved(wordingEmail, [person]) && isValidEmail(toEmail) && emailChannelEnabled(env)) {
    await sendMemberNotice(env, {
      template: 'automation', channel: 'email', locationId: school, to: toEmail, entityId: String(booking.id),
      occurrence: `${occurrence} ${toEmail}`, fields: {}, previewNote: `Free class follow-up. ${String(booking.journey_id || '')}`,
      renderedOverride: {
        subject: emailWords.subject,
        text: emailWords.text + firstClassEmailFooter(env, toEmail),
        textBody: emailWords.text + firstClassEmailFooter(env, toEmail),
      },
      marketing: true, marketingOptIn: true, requiresAutomation: true, now,
    }, deps);
  }
  if (textWords && wordingApproved(wordingText, [person]) && phone && smsChannelEnabled(env)) {
    await sendMemberNotice(env, {
      template: 'automation', channel: 'sms', locationId: school, to: phone, entityId: String(booking.id),
      occurrence: `${occurrence} ${phone}`, fields: {}, previewNote: `Free class follow-up. ${String(booking.journey_id || '')}`,
      renderedOverride: { subject: '', text: textWords, textBody: textWords },
      requiresAutomation: true, now,
    }, deps);
  }
}

async function openTask(db: Sql, journey: Row, kind: 'attended_day1' | 'noshow_day2', title: string): Promise<void> {
  await db.query(
    `insert into first_class_followup_tasks (journey_id, booking_id, lead_id, location_id, kind, title)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (journey_id, kind) do nothing`,
    [journey.id, journey.booking_id, journey.lead_id, journey.location_id, kind, title],
  );
}

async function runStep(db: Sql, env: FollowupEnv, deps: OutboundDeps, step: Row, now: Date): Promise<void> {
  const journey = (await db.query(`select * from first_class_followup_journeys where id = $1`, [step.journey_id])).rows[0];
  if (!journey) return;
  const booking = await loadBooking(db, String(journey.booking_id));
  if (!booking) {
    await db.query(`update first_class_followup_steps set status = 'skipped', skip_reason = 'missing', done_at = now() where id = $1`, [step.id]);
    return;
  }
  const stop = await stillOpen(db, journey, booking, now);
  if (stop) {
    await stopJourney(db, String(journey.id), stop);
    return;
  }
  const person = personOf(env, booking);
  const key = String(step.step_key);
  if (key === 'thank_you' && person) {
    const credit = await introCreditCents(db, String(booking.location_id));
    const mail = afterClassEmail(person, credit);
    const text = afterClassText(person);
    if (!wordingApproved('after_class_email', [person]) && !wordingApproved('after_class_text', [person])) {
      await db.query(`update first_class_followup_steps set status = 'skipped', skip_reason = 'unapproved', done_at = now() where id = $1`, [step.id]);
      return;
    }
    if (!emailChannelEnabled(env) && !smsChannelEnabled(env)) return;
    await sendApproved(db, env, deps, { ...booking, journey_id: journey.id }, person, 'after_class_email', 'after_class_text', mail, text, `thankyou ${new Date(booking.starts_at).toISOString().slice(0, 16)}`, now);
  } else if (key === 'trial_followup') {
    // Catalog trial copy is not owner-approved first-class wording, so nothing is sent.
    await db.query(`update first_class_followup_steps set status = 'skipped', skip_reason = 'unapproved', done_at = now() where id = $1`, [step.id]);
    return;
  } else if (key === 'rebook' && person) {
    const mail = missedEmail(person);
    const text = missedText(person);
    if (!wordingApproved('missed_email', [person]) && !wordingApproved('missed_text', [person])) {
      await db.query(`update first_class_followup_steps set status = 'skipped', skip_reason = 'unapproved', done_at = now() where id = $1`, [step.id]);
      return;
    }
    if (!emailChannelEnabled(env) && !smsChannelEnabled(env)) return;
    await sendApproved(db, env, deps, { ...booking, journey_id: journey.id }, person, 'missed_email', 'missed_text', mail, text, `rebook ${new Date(booking.starts_at).toISOString().slice(0, 16)}`, now);
  } else if (key === 'attended_day1') {
    if (await familyReplied(db, booking, new Date(journey.started_at))) {
      await stopJourney(db, String(journey.id), 'replied');
      return;
    }
    await openTask(db, journey, 'attended_day1', 'Follow up after the first class');
  } else if (key === 'noshow_day2') {
    await openTask(db, journey, 'noshow_day2', 'Call to rebook the first class');
  } else if (key === 'noshow_day5' && person) {
    const text = noshowDay5Text(person);
    if (!wordingApproved('noshow_day5_text', [person])) {
      await db.query(`update first_class_followup_steps set status = 'skipped', skip_reason = 'unapproved', done_at = now() where id = $1`, [step.id]);
      return;
    }
    if (!smsChannelEnabled(env)) return;
    await sendApproved(db, env, deps, { ...booking, journey_id: journey.id }, person, 'noshow_day5_text', 'noshow_day5_text', null, text, `day5 ${new Date(booking.starts_at).toISOString().slice(0, 16)}`, now);
  }
  await db.query(`update first_class_followup_steps set status = 'done', done_at = now() where id = $1 and status = 'pending'`, [step.id]);
  const left = (await db.query(
    `select 1 from first_class_followup_steps where journey_id = $1 and status = 'pending' limit 1`,
    [journey.id],
  )).rows[0];
  if (!left) {
    await db.query(
      `update first_class_followup_journeys set status = 'done', stopped_at = now() where id = $1 and status = 'active'`,
      [journey.id],
    );
  }
}

/** Due follow-up steps. Stops when the switch is off. Does not backfill past marks. */
export async function runFirstClassFollowups(
  pool: SqlPool,
  env: FollowupEnv,
  now = new Date(),
  deps = noticeDepsFor(pool, env),
): Promise<{ ran: boolean; steps: number }> {
  try {
    if (!await switchedOn(pool)) return { ran: false, steps: 0 };
  } catch {
    return { ran: false, steps: 0 };
  }
  const due = (await pool.query(
    `select id, journey_id, step_key from first_class_followup_steps
      where status = 'pending' and due_at <= $1::timestamptz
      order by due_at, id limit 200`,
    [now.toISOString()],
  )).rows;
  let steps = 0;
  for (const step of due) {
    try {
      await runStep(pool, env, deps, step, now);
      steps += 1;
    } catch {
      /* one step must not stop the rest */
    }
  }
  return { ran: true, steps };
}

/**
 * Asked by the existing after-class and missed scan before it sends.
 *
 * While the follow-up switch is off the answer is always no: the old scan sends to exactly the
 * families it sent to before this file existed, whatever their lead source or membership, and it
 * reads none of the follow-up tables (they may not be in the database yet).
 * While the switch is on the answer is always yes: the new follow-ups own thank-you and rebook
 * for everybody, hold GymDesk families and members themselves, and the old scan must not send a
 * second message or backfill a class that was marked before the switch went on.
 */
export async function skipLegacyFirstClassFollowup(db: Sql): Promise<boolean> {
  return switchedOn(db);
}

/** A text held overnight is sent only if the journey that queued it is still true in the morning. */
export async function stillWantedFollowup(db: Sql, bookingId: string, to: string, now: Date, journeyId = ''): Promise<boolean> {
  try {
    if (!await switchedOn(db)) return false;
    const booking = await loadBooking(db, bookingId);
    if (!booking) return false;
    if (!booking.text_consent_at) return false;
    if (toE164(booking.phone) !== to) return false;
    if (await heldForGymdesk(db, bookingId, booking.email)) return false;
    if (booking.converted_member_id || booking.pipeline_status === 'converted') return false;
    if (await familyHasMembershipOnAny(db, booking.email)) return false;
    if (await isSuppressed(db, 'sms', to)) return false;
    const journey = journeyId
      ? (await db.query(`select * from first_class_followup_journeys where id = $1::uuid and booking_id = $2`, [journeyId, bookingId])).rows[0]
      : null;
    if (!journey || journey.status !== 'active') return false;
    if (await familyReplied(db, booking, new Date(journey.started_at))) return false;
    if (journey.outcome === 'no_show' && await rebooked(db, booking)) return false;
    if (journey.outcome === 'attended' && (!booking.attended || booking.status === 'no_show')) return false;
    if (journey.outcome === 'no_show' && booking.status !== 'no_show') return false;
    const person = personOf({} as FollowupEnv, booking);
    if (!person) return false;
    if (journey.outcome === 'attended') return wordingApproved('after_class_text', [person]);
    if (journey.outcome === 'no_show') return wordingApproved('missed_text', [person]) || wordingApproved('noshow_day5_text', [person]);
    void now;
    return false;
  } catch {
    return false;
  }
}

async function holdsReady(db: Sql): Promise<boolean> {
  try {
    return await switchedOn(db);
  } catch {
    return false;
  }
}

async function emailAtSchool(db: Sql, email: string, school: string): Promise<boolean> {
  const row = (await db.query(
    `select 1 from leads l
      where l.location_id = $2
        and ($1 in (lower(btrim(coalesce(l.email, ''))), lower(btrim(coalesce(l.secondary_email, '')))))
      limit 1`,
    [email, school],
  )).rows[0];
  return !!row;
}

async function bookingAtSchool(db: Sql, bookingId: string, school: string): Promise<boolean> {
  const row = (await db.query(
    `select 1 from bookings b join class_sessions s on s.id = b.session_id
      where b.id = $1::uuid and s.location_id = $2`,
    [bookingId, school],
  )).rows[0];
  return !!row;
}

async function auditHold(db: Sql, actorEmail: string, action: string, holdId: string | null, school: string): Promise<void> {
  await db.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
     values ($1, $2, 'followup_hold', $3::uuid, $4, $5::jsonb)`,
    [actorEmail || null, action, holdId, school, JSON.stringify({ school })],
  );
}

export async function placeFollowupHold(db: Sql, email: unknown, bookingId: string | null, school: string, actorEmail: string): Promise<void> {
  if (!await holdsReady(db)) throw new CrmError(409, 'followups_off', 'First-class follow-ups are off.');
  const key = normalizeEmail(email);
  if (!isValidEmail(key)) throw new CrmError(400, 'bad_email', 'Type a family email.');
  if (bookingId && !await bookingAtSchool(db, bookingId, school)) throw new CrmError(404, 'not_found', 'Not found.');
  if (!await emailAtSchool(db, key, school)) throw new CrmError(404, 'not_found', 'Not found.');
  const id = String((await db.query(
    `insert into first_class_followup_holds (booking_id, location_id, family_email, reason)
     values ($1::uuid, $2, $3, 'gymdesk') returning id`,
    [bookingId, school, key],
  )).rows[0].id);
  await auditHold(db, actorEmail, 'first_class_hold', id, school);
}

export async function clearFollowupHold(db: Sql, email: unknown, school: string, actorEmail: string): Promise<number> {
  if (!await holdsReady(db)) throw new CrmError(409, 'followups_off', 'First-class follow-ups are off.');
  const key = normalizeEmail(email);
  if (!isValidEmail(key)) throw new CrmError(400, 'bad_email', 'Type a family email.');
  if (!await emailAtSchool(db, key, school)) throw new CrmError(404, 'not_found', 'Not found.');
  const done = await db.query(
    `update first_class_followup_holds set cleared_at = now()
      where cleared_at is null and lower(btrim(family_email)) = $1 and location_id = $2
      returning id`,
    [key, school],
  );
  for (const row of done.rows) await auditHold(db, actorEmail, 'first_class_hold_clear', String(row.id), school);
  return done.rowCount || 0;
}

export async function listFollowupHolds(db: Sql, schools: string[] | null): Promise<Row[]> {
  if (!await holdsReady(db)) throw new CrmError(409, 'followups_off', 'First-class follow-ups are off.');
  return (await db.query(
    `select h.id, h.family_email, h.booking_id, h.location_id, h.created_at
       from first_class_followup_holds h
      where h.cleared_at is null
        and ($1::text[] is null or h.location_id = any($1::text[]))
      order by h.created_at desc
      limit 50`,
    [schools],
  )).rows;
}

export async function releaseAutomaticHold(db: Sql, email: unknown, school: string, actorEmail: string): Promise<void> {
  if (!await holdsReady(db)) throw new CrmError(409, 'followups_off', 'First-class follow-ups are off.');
  const key = normalizeEmail(email);
  if (!isValidEmail(key)) throw new CrmError(400, 'bad_email', 'Type a family email.');
  if (!await emailAtSchool(db, key, school)) throw new CrmError(404, 'not_found', 'Not found.');
  const id = String((await db.query(
    `insert into first_class_followup_releases (family_email, location_id, released_by)
     values ($1, $2, $3)
     on conflict (family_email) do update set released_at = now(), released_by = excluded.released_by, location_id = excluded.location_id
     returning id`,
    [key, school, actorEmail],
  )).rows[0].id);
  await auditHold(db, actorEmail, 'first_class_hold_release_auto', id, school);
}

export async function followupsAreOn(db: Sql): Promise<boolean> {
  return holdsReady(db);
}
