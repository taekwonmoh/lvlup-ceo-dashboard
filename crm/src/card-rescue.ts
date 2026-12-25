/**
 * Declined Card Rescue.
 *
 * When a scheduled tuition draft declines, open a rescue case, mint a
 * time-limited HMAC link scoped to that billing account, and let staff work
 * the queue. The parent page shows school, brand, amount, date, and last4
 * only. Card entry is Accept.js; this module never sees a card number.
 *
 * Reuses:
 *   - billing_dunning for the open failed draft
 *   - CRM_TOKEN_SECRET for the HMAC (same secret as sessions / photos)
 *   - Accept.js CIM vault (attemptCreateProfile), gated by
 *     BILLING_CHARGES_ENABLED and AUTHORIZENET_MODE
 *   - one automatic retry at 3 days (BILLING_DECLINE_RETRY_DELAY)
 *   - EMAIL_DELIVERY_ENABLED / SMS_DELIVERY_ENABLED / OUTBOUND_MODE /
 *     CRM_PARKED / PAYMENT_DECLINE_NOTICES_ENABLED for outreach
 *
 * No new Worker flag. Automated send stays off until those existing flags
 * are on. Nothing here charges a card.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { paymentsUsed, planFamily } from './billing-family.ts';
import { closeBill, queueRetry, stopRetry } from './billing-items.ts';
import { loadBillingConfig } from './billing-plan.ts';
import { CrmError } from './errors.ts';
import { rethrowDb, type Sql } from './query.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { assertSwitch } from './staff-access.ts';
import { findCardPayload } from './card-guard.ts';
import { chicagoToday } from './dates.ts';
import { addDays } from './holds.ts';
import { photoSecret } from './photo-sign.ts';
import { SCHOOL_LIST, isSchoolId } from './school-scope.ts';
import {
  brandForLocation,
  schoolName,
  receiptLogoUrl,
  paymentDeclineNoticesEnabled,
  paymentDeclineSmsEnabled,
  type FollowUpEnv,
} from './payment-followup.ts';
import { sendPaymentFailed, type TransactionalDeps } from './transactional.ts';
import { attemptCreateProfile, type ChargeEnv } from './charge-gate.ts';
import { merchantAccountFor } from './billing.ts';
import { storeVaultedProfile } from './payment-link.ts';
import { parseRetryDelay } from './billing-rules.ts';
import type { Queryable } from './payment-link.ts';

export const RESCUE_PURPOSE = 'card-rescue';
export const RESCUE_TTL_SEC = 14 * 24 * 60 * 60;
const NONCE_RE = /^[A-Za-z0-9_-]{24,64}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const LAST4_RE = /^[0-9]{4}$/;
const CONTACT_LINK = new RegExp(['t', 'e', 'l'].join('') + ':|' + ['s', 'm', 's'].join('') + ':', 'i');

export type CardRescueEnv = FollowUpEnv & ChargeEnv & {
  CRM_TOKEN_SECRET?: string;
  CRM_PUBLIC_BASE_URL?: string;
  BILLING_DECLINE_RETRY_DELAY?: string;
  PAYMENT_DECLINE_NOTICES_ENABLED?: string;
  PAYMENT_DECLINE_SMS_ENABLED?: string;
  EMAIL_DELIVERY_ENABLED?: string;
  SMS_DELIVERY_ENABLED?: string;
  OUTBOUND_MODE?: string;
  CRM_PARKED?: string;
  AUTHORIZENET_LIVE?: string;
};

export type RescueStatus = 'open' | 'card_updated' | 'resolved' | 'paid';
export type RetryStatus = 'scheduled' | 'retried' | 'needs_followup' | 'queued';

export type RescueCase = {
  id: string;
  locationId: string;
  memberId: string | null;
  familyId: string | null;
  membershipId: string | null;
  dunningId: string | null;
  invoiceNumber: string;
  memberName: string;
  amountCents: number;
  declinedOn: string;
  declineReason: string | null;
  cardLast4: string | null;
  status: RescueStatus;
  retryStatus: RetryStatus;
  nextRetryOn: string | null;
  attempt: number;
  linkSentAt: string | null;
  linkOpenedAt: string | null;
  cardUpdatedAt: string | null;
  followupNote: string | null;
  createdAt: string;
};

type RescueRow = Record<string, unknown>;

function dateOf(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = String(value);
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : null;
}

function stampOf(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  const text = String(value);
  return text || null;
}

function newNonce(): string {
  return randomBytes(24).toString('base64url');
}

export function rescueSecret(env: { CRM_TOKEN_SECRET?: string } | undefined): string {
  return photoSecret(env || {});
}

export function signRescueToken(secret: string, nonce: string, exp: number): string {
  if (!secret) throw new CrmError(500, 'rescue_secret_missing', 'Rescue links need the existing CRM token secret.');
  if (!NONCE_RE.test(nonce)) throw new CrmError(400, 'bad_nonce', 'A rescue nonce is required.');
  const payload = Buffer.from(`${RESCUE_PURPOSE}.${nonce}.${exp}`, 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function readRescueToken(token: string, secret: string, nowSec = Math.floor(Date.now() / 1000)): { nonce: string; exp: number } {
  const raw = String(token || '').trim();
  if (!TOKEN_RE.test(raw) || !secret) throw new CrmError(404, 'not_found', 'This link is not valid.');
  const dot = raw.lastIndexOf('.');
  const payload = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expected = createHmac('sha256', secret).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new CrmError(404, 'not_found', 'This link is not valid.');
  let decoded = '';
  try { decoded = Buffer.from(payload, 'base64url').toString('utf8'); }
  catch { throw new CrmError(404, 'not_found', 'This link is not valid.'); }
  const parts = decoded.split('.');
  if (parts.length !== 3 || parts[0] !== RESCUE_PURPOSE) throw new CrmError(404, 'not_found', 'This link is not valid.');
  const nonce = parts[1];
  const exp = Number(parts[2]);
  if (!NONCE_RE.test(nonce) || !Number.isFinite(exp)) throw new CrmError(404, 'not_found', 'This link is not valid.');
  if (exp < nowSec) throw new CrmError(410, 'expired', 'This link has expired.');
  return { nonce, exp };
}

export function rescuePublicPath(token: string): string {
  return '/pay/rescue?t=' + encodeURIComponent(token);
}

export function rescuePublicUrl(env: CardRescueEnv | undefined, token: string): string {
  const base = String(env?.CRM_PUBLIC_BASE_URL || 'https://lvlupma.com').replace(/\/$/, '');
  return `${base}${rescuePublicPath(token)}`;
}

function retryDelayDays(env: CardRescueEnv | undefined): number {
  const parsed = parseRetryDelay(env?.BILLING_DECLINE_RETRY_DELAY || '3d');
  return parsed.days == null ? 3 : parsed.days;
}

export function retryStatusOf(input: {
  attempt: number;
  nextRetryOn: string | null;
  cardUpdated: boolean;
  today: string;
}): RetryStatus {
  if (input.cardUpdated) return 'queued';
  if (input.attempt >= 2 && !input.nextRetryOn) return 'needs_followup';
  if (input.attempt >= 2) return 'retried';
  if (input.nextRetryOn && input.nextRetryOn <= input.today) return 'retried';
  return 'scheduled';
}

export function retryLabel(status: RetryStatus, nextRetryOn: string | null): string {
  if (status === 'queued') return 'Card updated · retry queued';
  if (status === 'needs_followup') return 'Needs follow-up';
  if (status === 'retried') return 'Retried';
  if (nextRetryOn) return `3-day retry scheduled · ${nextRetryOn}`;
  return '3-day retry scheduled';
}

function rowToCase(row: RescueRow): RescueCase {
  const first = String(row.first_name || '').trim();
  const last = String(row.last_name || '').trim();
  const name = `${first} ${last}`.trim();
  return {
    id: String(row.id),
    locationId: String(row.location_id),
    memberId: row.member_id == null ? null : String(row.member_id),
    familyId: row.family_id == null ? null : String(row.family_id),
    membershipId: row.membership_id == null ? null : String(row.membership_id),
    dunningId: row.dunning_id == null ? null : String(row.dunning_id),
    invoiceNumber: String(row.invoice_number),
    memberName: name || String(row.member_name || 'Family'),
    amountCents: Number(row.amount_cents || 0),
    declinedOn: dateOf(row.declined_on) || chicagoToday(),
    declineReason: row.decline_reason == null ? null : String(row.decline_reason),
    cardLast4: row.card_last4 && LAST4_RE.test(String(row.card_last4)) ? String(row.card_last4) : null,
    status: String(row.status || 'open') as RescueStatus,
    retryStatus: String(row.retry_status || 'scheduled') as RetryStatus,
    nextRetryOn: dateOf(row.next_retry_on),
    attempt: Number(row.attempt || 1),
    linkSentAt: stampOf(row.link_sent_at),
    linkOpenedAt: stampOf(row.link_opened_at),
    cardUpdatedAt: stampOf(row.card_updated_at),
    followupNote: row.followup_note == null ? null : String(row.followup_note),
    createdAt: stampOf(row.created_at) || new Date().toISOString(),
  };
}

const CASE_SELECT = `select r.*, m.first_name, m.last_name
  from declined_card_rescues r
  left join members m on m.id = r.member_id`;

async function loadCase(pool: Sql, id: string): Promise<RescueCase | null> {
  try {
    const row = (await pool.query(`${CASE_SELECT} where r.id = $1`, [id])).rows[0] as RescueRow | undefined;
    return row ? rowToCase(row) : null;
  } catch (err) {
    rethrowDb(err);
    return null;
  }
}

async function loadByNonce(pool: Sql, nonce: string): Promise<(RescueCase & { linkNonce: string; linkExpiresAt: string; linkUsedAt: string | null }) | null> {
  try {
    const row = (await pool.query(`${CASE_SELECT} where r.link_nonce = $1`, [nonce])).rows[0] as RescueRow | undefined;
    if (!row) return null;
    return {
      ...rowToCase(row),
      linkNonce: String(row.link_nonce),
      linkExpiresAt: stampOf(row.link_expires_at) || '',
      linkUsedAt: stampOf(row.link_used_at),
    };
  } catch (err) {
    rethrowDb(err);
    return null;
  }
}

async function appendEvent(pool: Sql, rescueId: string, kind: string, summary: string, actorEmail?: string | null) {
  try {
    await pool.query(
      `insert into declined_card_rescue_events (rescue_id, kind, summary, actor_email)
       values ($1, $2, $3, $4)`,
      [rescueId, kind, summary.slice(0, 240), actorEmail || null],
    );
  } catch (err) {
    rethrowDb(err);
  }
}

function cleanLast4(raw: unknown): string | null {
  const text = String(raw == null ? '' : raw).trim();
  return LAST4_RE.test(text) ? text : null;
}

function cleanNote(raw: unknown): string {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) throw new CrmError(400, 'bad_note', 'A follow-up note is required.');
  if (text.length > 1000) throw new CrmError(400, 'bad_note', 'A follow-up note is at most 1000 characters.');
  if (CONTACT_LINK.test(text)) throw new CrmError(400, 'bad_note', 'The note cannot contain a call or text link.');
  if (findCardPayload(text)) throw new CrmError(400, 'card_not_allowed', 'A note cannot include a card number.');
  return text;
}

export async function openRescueFromDecline(
  pool: Sql,
  env: CardRescueEnv | undefined,
  input: {
    locationId: string;
    memberId?: string | null;
    familyId?: string | null;
    membershipId?: string | null;
    dunningId?: string | null;
    invoiceNumber: string;
    amountCents: number;
    declinedOn: string;
    declineReason?: string | null;
    cardLast4?: string | null;
    attempt?: number;
    nextRetryOn?: string | null;
    /** A bill of the daily run. Its own retry date is used as is, and null means no more tries. */
    recurringItemId?: string | null;
  },
): Promise<RescueCase | null> {
  if (!isSchoolId(input.locationId)) return null;
  const invoice = String(input.invoiceNumber || '').trim();
  if (!invoice) return null;
  const today = chicagoToday();
  const delay = retryDelayDays(env);
  const nextRetry = input.nextRetryOn || (input.recurringItemId ? null : addDays(input.declinedOn, delay));
  const attempt = Math.max(1, Math.floor(Number(input.attempt) || 1));
  const retryStatus = retryStatusOf({
    attempt,
    nextRetryOn: nextRetry,
    cardUpdated: false,
    today,
  });
  const nonce = newNonce();
  const expires = new Date(Date.now() + RESCUE_TTL_SEC * 1000).toISOString();
  try {
    const existing = (await pool.query(
      `select id, status from declined_card_rescues where location_id = $1 and invoice_number = $2`,
      [input.locationId, invoice],
    )).rows[0] as { id: string; status: string } | undefined;
    if (existing && input.recurringItemId) {
      // The new card was declined too, so the family needs a working link again.
      await pool.query(
        `update declined_card_rescues
            set decline_reason = coalesce($2, decline_reason), card_last4 = coalesce($3, card_last4), attempt = $4, next_retry_on = $5::date, retry_status = $6,
                amount_cents = $7, recurring_item_id = $8, status = 'open', card_updated_at = null,
                link_nonce = case when link_used_at is null then link_nonce else $9 end,
                link_expires_at = case when link_used_at is null then link_expires_at else $10 end,
                link_used_at = null, updated_at = now()
          where id = $1`,
        [existing.id, input.declineReason || null, cleanLast4(input.cardLast4), attempt, nextRetry, retryStatus, input.amountCents, input.recurringItemId, nonce, expires],
      );
      return loadCase(pool, existing.id);
    }
    if (existing) {
      if (existing.status === 'resolved' || existing.status === 'paid') return loadCase(pool, existing.id);
      await pool.query(
        `update declined_card_rescues
            set decline_reason = coalesce($2, decline_reason),
                card_last4 = coalesce($3, card_last4),
                attempt = $4,
                next_retry_on = $5::date,
                retry_status = $6,
                amount_cents = $7,
                updated_at = now()
          where id = $1 and status in ('open', 'card_updated')`,
        [existing.id, input.declineReason || null, cleanLast4(input.cardLast4), attempt, nextRetry, retryStatus, input.amountCents],
      );
      return loadCase(pool, existing.id);
    }
    const inserted = (await pool.query(
      `insert into declined_card_rescues (
         location_id, member_id, family_id, membership_id, dunning_id, invoice_number,
         amount_cents, declined_on, decline_reason, card_last4, status, retry_status,
         next_retry_on, attempt, link_nonce, link_expires_at, recurring_item_id
       ) values ($1,$2,$3,$4,$5,$6,$7,$8::date,$9,$10,'open',$11,$12::date,$13,$14,$15,$16)
       returning id`,
      [
        input.locationId,
        input.memberId || null,
        input.familyId || null,
        input.membershipId || null,
        input.dunningId || null,
        invoice,
        Math.max(0, Math.round(Number(input.amountCents) || 0)),
        input.declinedOn,
        input.declineReason || null,
        cleanLast4(input.cardLast4),
        retryStatus,
        nextRetry,
        attempt,
        nonce,
        expires,
        input.recurringItemId || null,
      ],
    )).rows[0] as { id: string };
    await appendEvent(pool, inserted.id, 'opened', `Declined draft opened for rescue at ${schoolName(input.locationId)}.`);
    return loadCase(pool, inserted.id);
  } catch (err) {
    rethrowDb(err);
    return null;
  }
}

/** The bill behind a case was paid or closed, so the family is not asked again. */
export async function closeRescueForBill(db: Sql, bill: { itemId: string; locationId: string; invoiceNumber: string }, summary: string): Promise<void> {
  const rows = (await db.query(
    `update declined_card_rescues set status = 'paid', next_retry_on = null, updated_at = now()
      where status in ('open', 'card_updated', 'resolved') and (recurring_item_id = $1 or (location_id = $2 and invoice_number = $3)) returning id`,
    [bill.itemId, bill.locationId, bill.invoiceNumber],
  )).rows;
  for (const row of rows) await appendEvent(db, String(row.id), 'paid', summary);
}

/** The daily-run bill behind a case, if there is one. */
async function billOf(db: Sql, rescueId: string): Promise<string | null> {
  const id = (await db.query(`select recurring_item_id from declined_card_rescues where id = $1`, [rescueId])).rows[0]?.recurring_item_id;
  return id == null ? null : String(id);
}

async function syncFromDunning(pool: Sql, env: CardRescueEnv | undefined) {
  try {
    const rows = (await pool.query(
      `select d.id, d.membership_id, d.location_id, d.invoice_number, d.amount_cents,
              d.decline_reason, d.last_gateway_code, d.attempt, d.next_retry_on,
              d.first_failed_on, d.card_last4, d.member_id, m.family_id
         from billing_dunning d
         left join members m on m.id = d.member_id
        where d.status = 'open'`,
    )).rows as RescueRow[];
    for (const row of rows) {
      await openRescueFromDecline(pool, env, {
        locationId: String(row.location_id),
        memberId: row.member_id == null ? null : String(row.member_id),
        familyId: row.family_id == null ? null : String(row.family_id),
        membershipId: row.membership_id == null ? null : String(row.membership_id),
        dunningId: String(row.id),
        invoiceNumber: String(row.invoice_number),
        amountCents: Number(row.amount_cents || 0),
        declinedOn: dateOf(row.first_failed_on) || chicagoToday(),
        declineReason: row.decline_reason == null ? (row.last_gateway_code == null ? null : String(row.last_gateway_code)) : String(row.decline_reason),
        cardLast4: row.card_last4 == null ? null : String(row.card_last4),
        attempt: Number(row.attempt || 1),
        nextRetryOn: dateOf(row.next_retry_on),
      });
    }
  } catch {
    // The queue still lists stored rescue rows if dunning cannot be read.
  }
}

function visibleSchools(actor: Actor, school: string): string[] | null {
  if (school && school !== 'all') {
    if (!isSchoolId(school) || !canSeeLocation(actor, school)) throw new CrmError(404, 'not_found', 'Not found.');
    return [school];
  }
  if (actor.role === 'admin' || !actor.locationIds.length) return null;
  return actor.locationIds.slice();
}

async function mintLink(pool: Sql, env: CardRescueEnv, row: RescueCase, actorEmail?: string | null) {
  const nonceRow = (await pool.query(
    `select link_nonce, link_expires_at, link_used_at, status from declined_card_rescues where id = $1`,
    [row.id],
  )).rows[0] as { link_nonce: string; link_expires_at: string | Date; link_used_at: string | Date | null; status: string } | undefined;
  if (!nonceRow) throw new CrmError(404, 'not_found', 'Not found.');
  if (nonceRow.status === 'resolved' || nonceRow.status === 'paid' || nonceRow.link_used_at) {
    throw new CrmError(409, 'already_closed', 'This rescue case is already closed.');
  }
  let nonce = nonceRow.link_nonce;
  let expMs = new Date(nonceRow.link_expires_at).getTime();
  if (!Number.isFinite(expMs) || expMs < Date.now()) {
    nonce = newNonce();
    expMs = Date.now() + RESCUE_TTL_SEC * 1000;
    await pool.query(
      `update declined_card_rescues set link_nonce = $2, link_expires_at = $3, updated_at = now() where id = $1`,
      [row.id, nonce, new Date(expMs).toISOString()],
    );
  }
  const exp = Math.floor(expMs / 1000);
  const token = signRescueToken(rescueSecret(env), nonce, exp);
  await appendEvent(pool, row.id, 'link_minted', 'Update payment method link prepared.', actorEmail);
  return {
    token,
    path: rescuePublicPath(token),
    url: rescuePublicUrl(env, token),
    expiresAt: new Date(expMs).toISOString(),
  };
}

async function familyContact(pool: Sql, familyId: string | null, memberId: string | null): Promise<{ email: string | null; phone: string | null; familyId: string | null }> {
  try {
    let fam = familyId;
    if (!fam && memberId) {
      const m = (await pool.query(`select family_id from members where id = $1`, [memberId])).rows[0] as { family_id: string } | undefined;
      fam = m?.family_id || null;
    }
    if (!fam) return { email: null, phone: null, familyId: null };
    const g = (await pool.query(
      `select g.email, g.phone
         from guardian_families gf
         join guardians g on g.id = gf.guardian_id
        where gf.family_id = $1
        order by case when gf.role = 'payer' then 0 else 1 end
        limit 1`,
      [fam],
    )).rows[0] as { email: string | null; phone: string | null } | undefined;
    return { email: g?.email || null, phone: g?.phone || null, familyId: fam };
  } catch {
    return { email: null, phone: null, familyId };
  }
}

async function loadTemplate(pool: Sql, locationId: string) {
  try {
    const row = (await pool.query(
      `select email_subject, email_body, sms_body from declined_card_rescue_templates where location_id = $1`,
      [locationId],
    )).rows[0] as { email_subject: string; email_body: string; sms_body: string } | undefined;
    if (row) return row;
  } catch { /* default copy below */ }
  const name = schoolName(locationId);
  return {
    email_subject: `${name} payment did not go through`,
    email_body: `A membership payment at ${name} did not go through. Update the card on file with the secure link.`,
    sms_body: `${name}: a membership payment did not go through. Update the card with the secure link.`,
  };
}

function outreachOffReason(env: CardRescueEnv | undefined, channel: 'email' | 'sms'): string | null {
  if (env?.CRM_PARKED === '1' && env?.OUTBOUND_MODE !== 'redirect' && env?.OUTBOUND_MODE !== 'live') {
    // Parked copies still go through deliveryAllowed inside the send path.
  }
  if (channel === 'email') {
    if (!paymentDeclineNoticesEnabled(env)) return 'notices_off';
    if (env?.EMAIL_DELIVERY_ENABLED !== '1') return 'email_off';
  } else {
    if (!paymentDeclineSmsEnabled(env)) return 'sms_notices_off';
    if (env?.SMS_DELIVERY_ENABLED !== '1') return 'sms_off';
  }
  return null;
}

async function sendRescue(
  pool: Sql,
  env: CardRescueEnv,
  row: RescueCase,
  deps: TransactionalDeps | undefined,
  actorEmail?: string | null,
) {
  const emailOff = outreachOffReason(env, 'email');
  const smsOff = outreachOffReason(env, 'sms');
  if (emailOff && smsOff) {
    return {
      sent: false as const,
      disabled: true as const,
      charged: false as const,
      reason: emailOff,
      email: { status: 'disabled', reason: emailOff },
      text: { status: 'disabled', reason: smsOff },
    };
  }
  const link = await mintLink(pool, env, row, actorEmail);
  const contact = await familyContact(pool, row.familyId, row.memberId);
  const template = await loadTemplate(pool, row.locationId);
  const brand = brandForLocation(row.locationId);
  const follow: TransactionalDeps = deps || { env };
  let emailOutcome = { status: 'disabled', reason: emailOff };
  let smsOutcome = { status: 'disabled', reason: smsOff };
  if (!emailOff && contact.email) {
    const sent = await sendPaymentFailed(follow, {
      payer: { email: contact.email },
      channels: ['email'],
      idempotencyKey: `rescue:${row.id}:email:${row.linkSentAt || 'first'}`,
      payment: {
        brand,
        locationId: row.locationId,
        locationName: schoolName(row.locationId),
        invoiceNumber: row.invoiceNumber,
        amountCents: row.amountCents,
        on: row.declinedOn,
        attempt: row.attempt,
        updateCardUrl: link.url,
        final: row.retryStatus === 'needs_followup',
      },
    });
    emailOutcome = { status: sent.status, reason: sent.reason };
  } else if (!emailOff) {
    emailOutcome = { status: 'skipped', reason: 'no_contact' };
  }
  if (!smsOff && contact.phone) {
    const sent = await sendPaymentFailed(follow, {
      payer: { phone: contact.phone },
      channels: ['sms'],
      idempotencyKey: `rescue:${row.id}:text:${row.linkSentAt || 'first'}`,
      payment: {
        brand,
        locationId: row.locationId,
        locationName: schoolName(row.locationId),
        invoiceNumber: row.invoiceNumber,
        amountCents: row.amountCents,
        on: row.declinedOn,
        attempt: row.attempt,
        updateCardUrl: link.url,
        final: row.retryStatus === 'needs_followup',
      },
    });
    smsOutcome = { status: sent.status, reason: sent.reason };
  } else if (!smsOff) {
    smsOutcome = { status: 'skipped', reason: 'no_contact' };
  }
  const anySent = emailOutcome.status === 'sent' || smsOutcome.status === 'sent' || emailOutcome.status === 'duplicate' || smsOutcome.status === 'duplicate';
  if (anySent) {
    await pool.query(`update declined_card_rescues set link_sent_at = now(), updated_at = now() where id = $1`, [row.id]);
    await appendEvent(pool, row.id, 'link_sent', 'Rescue link queued or sent.', actorEmail);
  }
  return {
    sent: anySent,
    disabled: false as const,
    charged: false as const,
    template: { subject: template.email_subject },
    email: emailOutcome,
    text: smsOutcome,
    link: { path: link.path, expiresAt: link.expiresAt },
  };
}

export async function maybeSendRescueOutreach(
  pool: Sql,
  env: CardRescueEnv | undefined,
  rescue: RescueCase | null,
  deps?: TransactionalDeps,
) {
  if (!rescue || !env) return null;
  if (outreachOffReason(env, 'email') && outreachOffReason(env, 'sms')) return null;
  try {
    return await sendRescue(pool, env, rescue, deps);
  } catch {
    return null;
  }
}

function publicSafe(row: RescueCase) {
  const brand = brandForLocation(row.locationId);
  return {
    valid: true as const,
    school: row.locationId,
    schoolName: schoolName(row.locationId),
    brand,
    logoUrl: receiptLogoUrl(brand),
    amountCents: row.amountCents,
    declinedOn: row.declinedOn,
    last4: row.cardLast4,
    charged: false as const,
  };
}

async function vaultIfEnabled(
  pool: Sql,
  env: CardRescueEnv,
  row: RescueCase,
  body: Record<string, unknown>,
  vault: typeof attemptCreateProfile,
) {
  if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. Use Accept.js.');
  const opaque = body.opaqueData && typeof body.opaqueData === 'object'
    ? body.opaqueData as { dataDescriptor?: string; dataValue?: string }
    : { dataDescriptor: String(body.dataDescriptor || ''), dataValue: String(body.dataValue || '') };
  const dataDescriptor = String(opaque.dataDescriptor || '');
  const dataValue = String(opaque.dataValue || '');
  if (!dataDescriptor || dataValue.length < 8) throw new CrmError(400, 'bad_token', 'An Accept.js token is required.');

  if (env.BILLING_CHARGES_ENABLED !== '1') {
    return { stored: false as const, charged: false as const, reason: 'charges_disabled' as const };
  }
  if ((env.AUTHORIZENET_MODE || 'sandbox') === 'live' && env.AUTHORIZENET_LIVE !== '1') {
    throw new CrmError(403, 'live_disabled', 'Live Authorize.net is off.');
  }
  let merchantLocationId: string;
  try {
    merchantLocationId = merchantAccountFor(row.locationId).merchantLocationId;
  } catch {
    throw new CrmError(400, 'bad_location', 'No merchant account for that school.');
  }
  let familyId = row.familyId;
  if (!familyId && row.memberId) {
    const m = (await pool.query(`select family_id from members where id = $1`, [row.memberId])).rows[0] as { family_id: string } | undefined;
    familyId = m?.family_id || null;
  }
  if (!familyId) throw new CrmError(409, 'no_family', 'This billing account cannot store a card yet.');
  const existing = (await pool.query(
    `select customer_profile_id from payment_profiles
      where family_id = $1 and location_id = $2
      order by is_default desc nulls last limit 1`,
    [familyId, merchantLocationId],
  )).rows[0] as { customer_profile_id: string } | undefined;
  const result = await vault(env, {
    opaqueData: { dataDescriptor, dataValue },
    customerProfileId: existing?.customer_profile_id,
    locationId: row.locationId,
    merchantLocationId,
    description: 'card-rescue',
  });
  if (result.customerPaymentProfileId) {
    await storeVaultedProfile(pool as unknown as Queryable, {
      merchantLocationId,
      familyId,
      customerProfileId: result.customerProfileId,
      paymentProfileId: result.customerPaymentProfileId,
      methodType: 'card',
    });
    return { stored: true as const, charged: false as const, reason: null };
  }
  return { stored: false as const, charged: false as const, reason: 'no_profile' as const };
}

async function markCardUpdated(pool: Sql, env: CardRescueEnv, row: RescueCase) {
  const today = chicagoToday();
  const delay = retryDelayDays(env);
  const scheduled = row.nextRetryOn || addDays(row.declinedOn, delay);
  const retryOn = scheduled <= today ? today : scheduled;
  const bill = await billOf(pool, row.id);
  if (bill) {
    // The case stays open until the new card is actually charged.
    const queued = await queueRetry(pool, bill, today);
    await pool.query(
      `update declined_card_rescues
          set status = 'card_updated', retry_status = 'queued', card_updated_at = now(), link_used_at = now(), next_retry_on = $2::date, updated_at = now()
        where id = $1 and status in ('open', 'card_updated')`,
      [row.id, queued ? today : null],
    );
    await appendEvent(pool, row.id, 'card_updated', 'Payment method updated from the rescue link.');
    if (queued) await appendEvent(pool, row.id, 'retry_queued', 'The new card will be tried with the next billing run.');
    return;
  }
  await pool.query(
    `update declined_card_rescues
        set status = 'resolved',
            retry_status = 'queued',
            card_updated_at = now(),
            link_used_at = now(),
            next_retry_on = $2::date,
            updated_at = now()
      where id = $1 and status in ('open', 'card_updated')`,
    [row.id, retryOn],
  );
  if (row.dunningId) {
    try {
      await pool.query(
        `update billing_dunning
            set next_retry_on = $2::date, updated_at = now()
          where id = $1 and status = 'open'`,
        [row.dunningId, retryOn],
      );
    } catch { /* dunning row may already be closed */ }
  }
  await appendEvent(pool, row.id, 'card_updated', 'Payment method updated from the rescue link.');
  await appendEvent(pool, row.id, 'retry_queued', env.BILLING_CHARGES_ENABLED === '1'
    ? `Retry queued for ${retryOn}.`
    : `Retry queued for ${retryOn}. Billing charges are off, so nothing was charged.`);
  await appendEvent(pool, row.id, 'resolved', 'Rescue case resolved after the card update.');
}

export function isPublicCardRescuePath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'public' || parts[2] !== 'card-rescue') return false;
  if (parts.length === 4) return method === 'GET';
  if (parts.length === 5 && (parts[4] === 'open' || parts[4] === 'complete')) return method === 'POST';
  return false;
}

export function isCardRescuePath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'billing' || parts[2] !== 'card-rescue') return false;
  if (parts.length === 3) return method === 'GET';
  if (parts.length === 4 && parts[3] === 'templates') return method === 'GET' || method === 'PUT';
  if (parts.length === 5 && ['link', 'send', 'note', 'resolve', 'retry'].includes(parts[4])) return method === 'POST';
  return false;
}

export async function handlePublicCardRescue(input: {
  method: string;
  parts: string[];
  body: Record<string, unknown>;
  pool: Sql;
  env: CardRescueEnv;
  vault?: typeof attemptCreateProfile;
}): Promise<{ status: number; body: unknown }> {
  const token = String(input.parts[3] || '').trim();
  let parsed: { nonce: string; exp: number };
  try {
    parsed = readRescueToken(token, rescueSecret(input.env));
  } catch (err) {
    if (err instanceof CrmError && err.status === 410) {
      return { status: 200, body: { valid: false as const, expired: true as const, charged: false as const } };
    }
    return { status: 200, body: { valid: false as const, charged: false as const } };
  }
  const row = await loadByNonce(input.pool, parsed.nonce);
  const usable = !!row && !row.linkUsedAt && (row.status === 'open' || row.status === 'card_updated');

  if (input.method === 'GET' && input.parts.length === 4) {
    if (!usable || !row) return { status: 200, body: { valid: false as const, charged: false as const } };
    return {
      status: 200,
      body: {
        ...publicSafe(row),
        vaultEnabled: input.env.BILLING_CHARGES_ENABLED === '1' && (input.env.AUTHORIZENET_MODE || 'sandbox') === 'sandbox',
      },
    };
  }

  if (input.method === 'POST' && input.parts[4] === 'open') {
    if (!usable || !row) throw new CrmError(409, 'link_unusable', 'This link has expired or was already used.');
    if (!row.linkOpenedAt) {
      await input.pool.query(
        `update declined_card_rescues set link_opened_at = now(), updated_at = now() where id = $1 and link_opened_at is null`,
        [row.id],
      );
      await appendEvent(input.pool, row.id, 'link_opened', 'Parent opened the update payment method link.');
    }
    return { status: 200, body: { opened: true as const, charged: false as const } };
  }

  if (input.method === 'POST' && input.parts[4] === 'complete') {
    if (findCardPayload(input.body)) throw new CrmError(400, 'card_not_allowed', 'Card details go to the processor, never to this endpoint.');
    if (!usable || !row) throw new CrmError(409, 'link_unusable', 'This link has expired or was already used.');
    const vaulted = await vaultIfEnabled(input.pool, input.env, row, input.body, input.vault || attemptCreateProfile);
    await markCardUpdated(input.pool, input.env, row);
    return {
      status: 200,
      body: {
        completed: true as const,
        stored: vaulted.stored,
        charged: false as const,
        retryQueued: true as const,
        billingEnabled: input.env.BILLING_CHARGES_ENABLED === '1',
      },
    };
  }

  throw new CrmError(404, 'not_found', 'Unknown card-rescue route.');
}

export async function handleCardRescue(input: {
  method: string;
  parts: string[];
  search?: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: Sql;
  env: CardRescueEnv;
  followUp?: TransactionalDeps;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  assertSwitch(input.actor, 'billing');
  const { method, parts, pool, env, actor } = input;

  if (method === 'GET' && parts.length === 3) {
    await syncFromDunning(pool, env);
    const school = String(input.search?.get('school') || 'all').trim() || 'all';
    const locations = visibleSchools(actor, school);
    const params: unknown[] = [];
    const where = [`r.status in ('open', 'card_updated')`];
    if (locations) {
      params.push(locations);
      where.push(`r.location_id = any($${params.length})`);
    }
    let rows: RescueCase[] = [];
    try {
      rows = ((await pool.query(
        `${CASE_SELECT} where ${where.join(' and ')}
          order by r.declined_on asc, r.created_at asc`,
        params,
      )).rows as RescueRow[]).map(rowToCase);
    } catch (err) {
      rethrowDb(err);
    }
    return {
      status: 200,
      body: {
        school,
        schools: SCHOOL_LIST.map(s => ({ id: s.id, name: s.name, brand: s.brand })),
        cases: rows.map(row => ({
          ...row,
          schoolName: schoolName(row.locationId),
          retryLabel: retryLabel(row.retryStatus, row.nextRetryOn),
          linkSent: !!row.linkSentAt,
          linkOpened: !!row.linkOpenedAt,
        })),
        outreach: {
          notices: paymentDeclineNoticesEnabled(env),
          textNotices: paymentDeclineSmsEnabled(env),
          emailDelivery: env.EMAIL_DELIVERY_ENABLED === '1',
          smsDelivery: env.SMS_DELIVERY_ENABLED === '1',
          parked: env.CRM_PARKED === '1',
        },
        billingEnabled: env.BILLING_CHARGES_ENABLED === '1',
        charged: false as const,
      },
    };
  }

  if (parts[3] === 'templates') {
    const school = String(input.search?.get('school') || input.body.school || '').trim();
    if (method === 'GET') {
      const locations = school && school !== 'all' ? visibleSchools(actor, school) : visibleSchools(actor, 'all');
      const ids = locations || SCHOOL_LIST.map(s => s.id);
      const templates = [];
      for (const id of ids) templates.push({ locationId: id, schoolName: schoolName(id), ...(await loadTemplate(pool, id)) });
      return { status: 200, body: { templates, charged: false as const } };
    }
    if (!school || !isSchoolId(school) || !canSeeLocation(actor, school)) throw new CrmError(404, 'not_found', 'Not found.');
    const subject = String(input.body.emailSubject || input.body.email_subject || '').trim();
    const emailBody = String(input.body.emailBody || input.body.email_body || '').trim();
    const smsBody = String(input.body.smsBody || input.body.sms_body || '').trim();
    if (!subject || !emailBody || !smsBody) throw new CrmError(400, 'bad_template', 'Email subject, email body, and SMS body are required.');
    if (subject.length > 160 || emailBody.length > 2000 || smsBody.length > 320) throw new CrmError(400, 'bad_template', 'A template is too long.');
    if (CONTACT_LINK.test(subject + emailBody + smsBody)) throw new CrmError(400, 'bad_template', 'A template cannot contain a call or text link.');
    try {
      await pool.query(
        `insert into declined_card_rescue_templates (location_id, email_subject, email_body, sms_body, updated_at)
         values ($1, $2, $3, $4, now())
         on conflict (location_id) do update set
           email_subject = excluded.email_subject,
           email_body = excluded.email_body,
           sms_body = excluded.sms_body,
           updated_at = now()`,
        [school, subject, emailBody, smsBody],
      );
    } catch (err) {
      rethrowDb(err);
    }
    return { status: 200, body: { saved: true as const, locationId: school, charged: false as const } };
  }

  const id = parts[3] || '';
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new CrmError(400, 'bad_id', 'Unknown rescue case.');
  const current = await loadCase(pool, id);
  if (!current || !canSeeLocation(actor, current.locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  const action = parts[4];

  if (action === 'link') {
    const link = await mintLink(pool, env, current, actor.email);
    return { status: 200, body: { link, charged: false as const } };
  }

  if (action === 'send') {
    const result = await sendRescue(pool, env, current, input.followUp, actor.email);
    return { status: 200, body: result };
  }

  if (action === 'note') {
    const note = cleanNote(input.body.note);
    await pool.query(
      `update declined_card_rescues set followup_note = $2, updated_at = now() where id = $1`,
      [id, note],
    );
    await appendEvent(pool, id, 'note', note.slice(0, 240), actor.email);
    return { status: 200, body: { saved: true as const, charged: false as const } };
  }

  if (action === 'resolve') {
    const paid = input.body.paid === true;
    const bill = await billOf(pool, id);
    // Paid by hand means the daily run must not collect it too.
    if (bill && paid) {
      const { schedule_id: scheduleId } = (await pool.query(`select schedule_id::text as schedule_id from recurring_billing_items where id = $1`, [bill])).rows[0];
      const line = (await planFamily(pool, { scheduleId, on: chicagoToday() })).lines.find(row => row.itemId === bill);
      await closeBill(pool, { itemId: bill, status: 'settled', by: String(actor.email || ''), note: 'Marked paid in Card rescue.', settledWith: paymentsUsed(line) });
    }
    if (bill && !paid) await stopRetry(pool, bill);
    const status = paid ? 'paid' : 'resolved';
    await pool.query(
      `update declined_card_rescues
          set status = $2, next_retry_on = null, updated_at = now()
        where id = $1 and status in ('open', 'card_updated')`,
      [id, status],
    );
    if (current.dunningId) {
      try {
        await pool.query(
          `update billing_dunning
              set status = 'resolved', resolved_at = $2::date, next_retry_on = null, updated_at = now()
            where id = $1 and status = 'open'`,
          [current.dunningId, chicagoToday()],
        );
      } catch { /* ignore */ }
    }
    await appendEvent(pool, id, paid ? 'paid' : 'resolved', paid ? 'Marked paid.' : 'Marked resolved.', actor.email);
    return { status: 200, body: { resolved: true as const, paid, charged: false as const } };
  }

  if (action === 'retry') {
    const bill = await billOf(pool, id);
    if (bill) {
      if (!(await queueRetry(pool, bill, chicagoToday()))) throw new CrmError(409, 'not_retryable', 'This bill cannot be tried again. Check whether it was already paid or closed.');
      await pool.query(`update declined_card_rescues set next_retry_on = $2::date, retry_status = 'queued', updated_at = now() where id = $1`, [id, chicagoToday()]);
      await appendEvent(pool, id, 'retry_queued', 'Set to try again with the next billing run.', actor.email);
      const config = await loadBillingConfig(pool);
      const billingEnabled = config.enabled && !config.dryRun && env.BILLING_CHARGES_ENABLED === '1';
      return {
        status: 200,
        body: {
          queued: true as const,
          charged: false as const,
          billingEnabled,
          message: billingEnabled
            ? 'This will be tried again with the next billing run. Nothing was charged now.'
            : 'Automatic billing is off, so this will not be tried until it is turned on. Nothing was charged.',
        },
      };
    }
    if (!current.cardUpdatedAt && current.status !== 'card_updated') {
      throw new CrmError(409, 'card_not_updated', 'Retry the draft after the card is updated.');
    }
    const today = chicagoToday();
    await pool.query(
      `update declined_card_rescues set next_retry_on = $2::date, retry_status = 'queued', updated_at = now() where id = $1`,
      [id, today],
    );
    if (current.dunningId) {
      try {
        await pool.query(
          `update billing_dunning set next_retry_on = $2::date, updated_at = now() where id = $1 and status = 'open'`,
          [current.dunningId, today],
        );
      } catch { /* ignore */ }
    }
    await appendEvent(
      pool,
      id,
      'retry_queued',
      env.BILLING_CHARGES_ENABLED === '1'
        ? 'Retry set for today. The billing run charges; this screen does not.'
        : 'Retry set for today. Billing charges are off, so nothing was charged.',
      actor.email,
    );
    return {
      status: 200,
      body: {
        queued: true as const,
        charged: false as const,
        billingEnabled: env.BILLING_CHARGES_ENABLED === '1',
        message: env.BILLING_CHARGES_ENABLED === '1'
          ? 'Retry is set for today. Nothing was charged from this screen.'
          : 'Retry is set for today. Billing charges are off, so nothing was charged.',
      },
    };
  }

  throw new CrmError(404, 'not_found', 'Not found.');
}

export async function openRescuesFromChargeRun(
  pool: Sql,
  env: CardRescueEnv | undefined,
  items: Array<{
    outcome: string;
    memberId?: string | null;
    locationId: string;
    on: string;
    invoiceNumber: string;
    amountCents: number;
    reason?: string | null;
    retryOn?: string | null;
    needsStaff?: boolean;
  }>,
) {
  const opened: RescueCase[] = [];
  for (const item of items) {
    if (item.outcome !== 'failed') continue;
    let familyId: string | null = null;
    if (item.memberId) {
      try {
        const m = (await pool.query(`select family_id from members where id = $1`, [item.memberId])).rows[0] as { family_id: string } | undefined;
        familyId = m?.family_id || null;
      } catch { familyId = null; }
    }
    const row = await openRescueFromDecline(pool, env, {
      locationId: item.locationId,
      memberId: item.memberId || null,
      familyId,
      invoiceNumber: item.invoiceNumber,
      amountCents: item.amountCents,
      declinedOn: item.on,
      declineReason: item.reason || null,
      attempt: item.needsStaff ? 2 : 1,
      nextRetryOn: item.retryOn || null,
    });
    if (row) {
      opened.push(row);
      await maybeSendRescueOutreach(pool, env, row);
    }
  }
  return opened;
}
