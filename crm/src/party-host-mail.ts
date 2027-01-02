/**
 * Go Ninja birthday-party confirmation and reminder emails to the host.
 *
 * Off until crm_feature_flags.party_host_emails is on, party_message_settings.cutoff_at
 * is set, and the matching party_message_templates row is enabled. A missing table,
 * a missing cutoff, or a disabled template sends nothing. No Worker binding is added.
 *
 * Confirmation goes to the host after a paid online booking, in the same flow as the
 * receipt, and never throws into that flow. Reminders run from the existing 5-minute
 * timer, once per booking and kind, after the morning time in America/Chicago
 * (default 9:00). Chicago calendar dates decide which reminder is due.
 *
 * Each send is claimed in party_message_sends (unique on booking_id + kind) before
 * the mail service is asked, so a retry or a second run cannot send twice.
 * GymDesk imports, bookings created before the cutoff, and canceled bookings are skipped.
 * A required placeholder that resolves empty skips the send and is logged.
 */
import { isMadeUpEmail, isValidEmail } from './email-send.ts';
import { featureOn } from './feature-flags.ts';
import { containsPhoneText } from './names.ts';
import { dbOutboundLog } from './outbound-log.ts';
import { deliverOutbound, outboundIdempotencyKey, type OutboundDeps, type OutboundEnv } from './outbound.ts';
import { stopsOwnMessage } from './message-suppressions.ts';
import { followUpDepsFromEnv, type FollowUpDeps } from './payment-followup.ts';
import { whenSql } from './party-times.ts';
import {
  cancelRuleWords, guestLink, hostLink, INCLUDED_CHILDREN, MAX_CHILDREN, EXTRA_CHILD_CENTS, dollars,
  partyPlace, partyPublicName, partyWhen,
} from './party-words.ts';
import type { Sql, SqlPool } from './query.ts';

type Db = Pick<Sql, 'query'>;

export const PARTY_HOST_KINDS = ['confirmation', 'reminder_7d', 'reminder_1d'] as const;
export type PartyHostKind = (typeof PARTY_HOST_KINDS)[number];

export const WAUNAKEE_INVITATION_LINK = 'https://drive.google.com/file/d/1JPCpdfl21qi1rNHj__8EYjV3h9IHda1M/view?usp=drivesdk';
export const VERONA_INVITATION_LINK = 'https://drive.google.com/file/d/1_i2CJNmIvNDGVWpAWCypOWxHUyTn2sVp/view?usp=drivesdk';
export const SOCKS_LINE = 'Grip socks are required on the course. They are $6 on-site, credit card only. Bare feet and shoes are not allowed on the course.';
export const DROPOFF_LINE = 'Guests: please do not arrive more than 5 minutes before the party starts. Check in at the front desk.';
export const TIP_LINE = 'Tips are appreciated but never expected. You can tip party staff in cash, or by credit card on the on-site Square terminal.';
export const HEADCOUNT_FAQ = 'Every child using the course counts toward the 25 spots. A toddler sibling who stays with a parent and does not use the course does not count. Adults who are only watching do not RSVP and do not sign a waiver.';
export const SEATING_LINE = 'The party room has two picnic tables and chairs along one wall for cake and gifts. Guests take turns on the course.';
export const INCLUDED_LINE = `What's Included: ${INCLUDED_CHILDREN} participating ninjas, up to ${MAX_CHILDREN} total including the birthday child. Each additional guest over ${INCLUDED_CHILDREN} is ${dollars(EXTRA_CHILD_CENTS)}. Private ninja course, a dedicated party host, the party room, setup, and cleanup.`;
export const PERKS_LINE = "We'll give the birthday ninja a FREE pair of Go Ninja grip socks and a Go Ninja headband. You'll also receive a 20% discount on Go Ninja merchandise on the day of the party — just let us know when you arrive if you'd like to shop!";

const PHONE_LINK = /\b(?:tel|sms):/i;
const PLACEHOLDER = /\{\{([a-zA-Z]+)\}\}/g;
const CLAIM_STALE = `interval '15 minutes'`;
const BATCH = 40;

export type PartyMailFields = Record<string, string>;
export type RenderedPartyMail = { subject: string; text: string };
export type PartyMailSkip = { skipped: true; reason: string; missing?: string[] };
export type PartyMailSend = { skipped: false; subject: string; text: string };

type Settings = { cutoffAt: Date | null; reminderHour: number; reminderMinute: number };

export function parkingLine(locationId: string): string {
  const { school } = partyPlace(locationId);
  return `Park in the striped Go Ninja zone at the back of the ${school} lot. Use those back-of-lot stalls, then come in the front door.`;
}

export function chicagoClock(now: Date): { date: string; hour: number; minute: number } {
  const bag: Record<string, string> = {};
  for (const part of new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(now)) bag[part.type] = part.value;
  let hour = Number(bag.hour);
  if (hour === 24) hour = 0;
  return { date: `${bag.year}-${bag.month}-${bag.day}`, hour, minute: Number(bag.minute) };
}

export function addChicagoDays(day: string, days: number): string {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, date + days)).toISOString().slice(0, 10);
}

export function reminderDue(kind: 'reminder_7d' | 'reminder_1d', partyDate: string, now: Date, hour = 9, minute = 0): boolean {
  const clock = chicagoClock(now);
  if (clock.hour < hour || (clock.hour === hour && clock.minute < minute)) return false;
  const ahead = kind === 'reminder_7d' ? 7 : 1;
  return partyDate === addChicagoDays(clock.date, ahead);
}

export function invitationLinkFor(locationId: string, stored: unknown): string {
  const saved = String(stored || '').trim();
  if (saved) return saved;
  if (locationId === 'goninjaW') return WAUNAKEE_INVITATION_LINK;
  if (locationId === 'goninjaV') return VERONA_INVITATION_LINK;
  return '';
}

export function partyMailFields(party: Record<string, any>, settings: { invitationUrl?: unknown; fullRefundDays: number; cancelFeeCents: number }): PartyMailFields {
  const place = partyPlace(String(party.location_id));
  return {
    school: place.placeName,
    partyName: partyPublicName(party),
    when: partyWhen(String(party.date), String(party.time)),
    address: place.address,
    shortLink: guestLink(party),
    hostLink: hostLink(party),
    included: INCLUDED_LINE,
    perks: PERKS_LINE,
    invitationLink: invitationLinkFor(String(party.location_id), settings.invitationUrl),
    headcountFaq: HEADCOUNT_FAQ,
    socks: SOCKS_LINE,
    dropoff: DROPOFF_LINE,
    tipLine: TIP_LINE,
    seating: SEATING_LINE,
    parking: parkingLine(String(party.location_id)),
    cancelPolicy: `Cancellation policy: ${cancelRuleWords({ fullRefundDays: settings.fullRefundDays, cancelFeeCents: settings.cancelFeeCents })}`,
  };
}

/** Fill every {{placeholder}}. Fail closed when any one of them is empty. */
export function renderPartyMail(subject: string, body: string, fields: PartyMailFields): RenderedPartyMail | PartyMailSkip {
  const missing: string[] = [];
  const fill = (text: string) => text.replace(PLACEHOLDER, (_all, key: string) => {
    const value = String(fields[key] ?? '').trim();
    if (!value) missing.push(key);
    return value;
  });
  const rendered = { subject: fill(subject), text: fill(body) };
  if (missing.length) return { skipped: true, reason: 'empty_placeholder', missing: [...new Set(missing)] };
  if (PHONE_LINK.test(rendered.subject) || PHONE_LINK.test(rendered.text) || containsPhoneText(rendered.subject) || containsPhoneText(rendered.text)) {
    return { skipped: true, reason: 'phone_in_email' };
  }
  if (/\{\{[a-zA-Z]+\}\}/.test(rendered.subject) || /\{\{[a-zA-Z]+\}\}/.test(rendered.text)) {
    return { skipped: true, reason: 'empty_placeholder', missing: ['unresolved'] };
  }
  return rendered;
}

async function loadSettings(db: Db): Promise<Settings | null> {
  try {
    const row = (await db.query(`select cutoff_at, reminder_hour, reminder_minute from party_message_settings where id = 1`)).rows[0];
    if (!row) return { cutoffAt: null, reminderHour: 9, reminderMinute: 0 };
    return {
      cutoffAt: row.cutoff_at ? new Date(row.cutoff_at) : null,
      reminderHour: Number.isInteger(Number(row.reminder_hour)) ? Number(row.reminder_hour) : 9,
      reminderMinute: Number.isInteger(Number(row.reminder_minute)) ? Number(row.reminder_minute) : 0,
    };
  } catch {
    return null;
  }
}

const imported = (party: Record<string, any>) =>
  String(party.source || '') === 'gymdesk_import' || String(party.payment_source || '') === 'gymdesk';

const canceled = (party: Record<string, any>) => party.status !== 'booked';

async function loadParty(db: Db, bookingId: string): Promise<Record<string, any> | null> {
  return (await db.query(
    `select b.*, ${whenSql('s')}, o.channel as order_channel
       from party_bookings b
       join party_slots s on s.id = b.slot_id
       left join party_orders o on o.id = b.order_id
      where b.id = $1`,
    [bookingId],
  )).rows[0] ?? null;
}

async function locationMailSettings(db: Db, locationId: string): Promise<{ invitationUrl: unknown; fullRefundDays: number; cancelFeeCents: number }> {
  const row = (await db.query(`select invitation_url, full_refund_days, cancel_fee_cents from party_settings where location_id = $1`, [locationId])).rows[0];
  return {
    invitationUrl: row?.invitation_url ?? null,
    fullRefundDays: row?.full_refund_days == null ? 21 : Number(row.full_refund_days),
    cancelFeeCents: row?.cancel_fee_cents == null ? 10000 : Number(row.cancel_fee_cents),
  };
}

async function claimSend(db: Db, bookingId: string, kind: PartyHostKind): Promise<boolean> {
  const taken = await db.query(
    `insert into party_message_sends (booking_id, kind, status, claimed_at)
     values ($1, $2, 'claimed', now())
     on conflict (booking_id, kind) do update
       set status = 'claimed', claimed_at = now(), reason = null, finished_at = null
     where party_message_sends.status = 'failed'
        or (party_message_sends.status = 'claimed' and party_message_sends.claimed_at < now() - ${CLAIM_STALE})
     returning id`,
    [bookingId, kind],
  );
  return (taken.rowCount ?? 0) > 0;
}

async function finishSend(db: Db, bookingId: string, kind: PartyHostKind, status: 'sent' | 'failed' | 'skipped', reason: string | null): Promise<void> {
  await db.query(
    `update party_message_sends set status = $3, reason = $4, finished_at = now() where booking_id = $1 and kind = $2`,
    [bookingId, kind, status, reason],
  );
}

function outboundFor(pool: SqlPool, env: OutboundEnv | undefined, followUp?: FollowUpDeps): { env: OutboundEnv; deps: OutboundDeps } {
  const wired = followUp ?? followUpDepsFromEnv((env || {}) as never, pool as never);
  return {
    env: { ...(wired.env || env || {}), EMAIL_DELIVERY_ENABLED: (wired.env || env)?.EMAIL_DELIVERY_ENABLED },
    deps: {
      emailSender: wired.emailSender,
      log: dbOutboundLog(pool as never),
      checkSuppressed: (channel, address) => stopsOwnMessage(pool as never, channel, address),
    },
  };
}

async function eligible(db: Db, party: Record<string, any>, kind: PartyHostKind, settings: Settings, now: Date): Promise<string | null> {
  if (!(await featureOn(db as Sql, 'party_host_emails'))) return 'flag_off';
  if (!settings.cutoffAt) return 'cutoff_unset';
  if (canceled(party)) return 'canceled';
  if (imported(party)) return 'imported';
  if (new Date(party.created_at).getTime() < settings.cutoffAt.getTime()) return 'before_cutoff';
  if (!['goninjaW', 'goninjaV'].includes(String(party.location_id))) return 'not_goninja';
  if (kind === 'confirmation' && party.order_channel && party.order_channel !== 'online') return 'not_online';
  if (kind === 'reminder_7d' || kind === 'reminder_1d') {
    if (!reminderDue(kind, String(party.date), now, settings.reminderHour, settings.reminderMinute)) return 'not_due';
  }
  const template = (await db.query(
    `select enabled from party_message_templates where location_id = $1 and kind = $2`,
    [party.location_id, kind],
  )).rows[0];
  if (!template || template.enabled !== true) return 'template_off';
  const email = String(party.host_email || '').trim();
  if (!isValidEmail(email) || isMadeUpEmail(email)) return 'no_email';
  return null;
}

export async function sendPartyHostMail(
  pool: SqlPool,
  bookingId: string,
  kind: PartyHostKind,
  input: { now?: Date; env?: OutboundEnv; followUp?: FollowUpDeps } = {},
): Promise<{ sent: boolean; reason: string | null }> {
  const now = input.now ?? new Date();
  try {
    const settings = await loadSettings(pool);
    if (!settings) return { sent: false, reason: 'not_ready' };
    const party = await loadParty(pool, bookingId);
    if (!party) return { sent: false, reason: 'missing' };
    const blocked = await eligible(pool, party, kind, settings, now);
    if (blocked) return { sent: false, reason: blocked };
    if ((input.followUp?.env || input.env)?.EMAIL_DELIVERY_ENABLED !== '1') return { sent: false, reason: 'delivery_off' };

    const template = (await pool.query(
      `select subject, body from party_message_templates where location_id = $1 and kind = $2`,
      [party.location_id, kind],
    )).rows[0];
    const fields = partyMailFields(party, await locationMailSettings(pool, String(party.location_id)));
    const rendered = renderPartyMail(String(template.subject), String(template.body), fields);
    if ('skipped' in rendered) {
      console.error(JSON.stringify({ event: 'party_host_mail_skipped', bookingId, kind, reason: rendered.reason, missing: rendered.missing ?? null }));
      return { sent: false, reason: rendered.reason };
    }

    if (!(await claimSend(pool, bookingId, kind))) return { sent: false, reason: 'already_claimed' };

    const again = await loadParty(pool, bookingId);
    if (!again || canceled(again) || imported(again)) {
      await finishSend(pool, bookingId, kind, 'skipped', canceled(again || {}) ? 'canceled' : 'imported');
      return { sent: false, reason: 'canceled' };
    }

    const wired = outboundFor(pool, input.env, input.followUp);
    const to = String(again.host_email).trim();
    const delivered = await deliverOutbound(wired.env, {
      kind: 'party_confirmation',
      channel: 'email',
      locationId: String(again.location_id),
      to,
      idempotencyKey: outboundIdempotencyKey('party_confirmation', bookingId, kind),
      fields: {},
      renderedOverride: { subject: rendered.subject, text: rendered.text, textBody: rendered.text },
      previewNote: 'Go Ninja party email to the host.',
      sendOnce: true,
      now,
    }, wired.deps);

    if (delivered.sent || (delivered.status === 'duplicate' && delivered.reason === 'sent')) {
      await finishSend(pool, bookingId, kind, 'sent', null);
      return { sent: true, reason: null };
    }
    await finishSend(pool, bookingId, kind, delivered.status === 'disabled' ? 'failed' : 'failed', delivered.reason);
    return { sent: false, reason: delivered.reason || delivered.status };
  } catch (err) {
    console.error(JSON.stringify({ event: 'party_host_mail_failed', bookingId, kind, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    try { await finishSend(pool, bookingId, kind, 'failed', 'error'); } catch { /* the claim can be taken again after it goes stale */ }
    return { sent: false, reason: 'error' };
  }
}

/** After a paid online booking. Never throws. */
export async function sendPaidPartyConfirmation(
  pool: SqlPool,
  bookingId: string,
  input: { followUp?: FollowUpDeps; now?: Date } = {},
): Promise<void> {
  try {
    await sendPartyHostMail(pool, bookingId, 'confirmation', { followUp: input.followUp, env: input.followUp?.env, now: input.now });
  } catch (err) {
    console.error(JSON.stringify({ event: 'party_host_confirmation_failed', bookingId, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
  }
}

async function dueBookings(pool: SqlPool, kind: PartyHostKind, settings: Settings, now: Date): Promise<string[]> {
  if (!settings.cutoffAt) return [];
  if (kind === 'confirmation') {
    return (await pool.query(
      `select b.id::text as id
         from party_bookings b
         join party_orders o on o.id = b.order_id
        where b.status = 'booked'
          and o.channel = 'online'
          and o.status = 'paid'
          and b.created_at >= $1
          and coalesce(b.source, '') <> 'gymdesk_import'
          and coalesce(b.payment_source, '') <> 'gymdesk'
          and b.location_id in ('goninjaW', 'goninjaV')
          and not exists (select 1 from party_message_sends s where s.booking_id = b.id and s.kind = 'confirmation' and s.status = 'sent')
        order by b.created_at
        limit $2`,
      [settings.cutoffAt.toISOString(), BATCH],
    )).rows.map(row => String(row.id));
  }
  const clock = chicagoClock(now);
  if (clock.hour < settings.reminderHour || (clock.hour === settings.reminderHour && clock.minute < settings.reminderMinute)) return [];
  const partyDate = addChicagoDays(clock.date, kind === 'reminder_7d' ? 7 : 1);
  return (await pool.query(
    `select b.id::text as id
       from party_bookings b
       join party_slots s on s.id = b.slot_id
      where b.status = 'booked'
        and b.created_at >= $1
        and coalesce(b.source, '') <> 'gymdesk_import'
        and coalesce(b.payment_source, '') <> 'gymdesk'
        and b.location_id in ('goninjaW', 'goninjaV')
        and (s.starts_at at time zone 'America/Chicago')::date = $2::date
        and not exists (select 1 from party_message_sends x where x.booking_id = b.id and x.kind = $3 and x.status = 'sent')
      order by s.starts_at, b.id
      limit $4`,
    [settings.cutoffAt.toISOString(), partyDate, kind, BATCH],
  )).rows.map(row => String(row.id));
}

/** The 5-minute timer. One flag read while the switch is off. */
export async function runPartyHostMail(
  pool: SqlPool,
  env: OutboundEnv | undefined,
  input: { now?: Date; followUp?: FollowUpDeps } = {},
): Promise<{ sent: number; failed: number; skipped: number }> {
  const now = input.now ?? new Date();
  const out = { sent: 0, failed: 0, skipped: 0 };
  try {
    if (!(await featureOn(pool, 'party_host_emails'))) return out;
    const settings = await loadSettings(pool);
    if (!settings?.cutoffAt) return out;
    const followUp = input.followUp ?? followUpDepsFromEnv((env || {}) as never, pool as never);
    for (const kind of PARTY_HOST_KINDS) {
      for (const id of await dueBookings(pool, kind, settings, now)) {
        const result = await sendPartyHostMail(pool, id, kind, { now, env, followUp });
        if (result.sent) out.sent += 1;
        else if (result.reason === 'error' || result.reason === 'empty_placeholder' || result.reason === 'phone_in_email') out.failed += 1;
        else out.skipped += 1;
      }
    }
  } catch (err) {
    console.error(JSON.stringify({ event: 'party_host_mail_run_failed', message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    out.failed += 1;
  }
  return out;
}
