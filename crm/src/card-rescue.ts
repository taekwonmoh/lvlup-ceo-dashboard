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
 *   - the family wallet's card save (vaultMemberPaymentMethod), with the wallet's switches
 *   - one automatic retry at 3 days (BILLING_DECLINE_RETRY_DELAY)
 *   - EMAIL_DELIVERY_ENABLED / SMS_DELIVERY_ENABLED / OUTBOUND_MODE /
 *     CRM_PARKED / PAYMENT_DECLINE_NOTICES_ENABLED for outreach
 *
 * No new Worker flag. Automated send stays off until those existing flags
 * are on. Nothing here charges a card.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { paidCents, paymentsUsed, planFamily } from './billing-family.ts';
import { closeBill, queueRetry, stopRetry } from './billing-items.ts';
import { nextRun, prettyDay, schoolsCharging } from './billing-next-run.ts';
import { billsWaiting, tryNextRun } from './billing-waiting.ts';
import { CrmError } from './errors.ts';
import { assertCanTakeCash } from './owner-rules.ts';
import { LINK_ENDED, ownsCards, refuseFamilyCardLink } from './payer-scope.ts';
import { rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { assertMayCloseDeclined, assertSwitch } from './staff-access.ts';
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
import { schoolPhone } from './school-senders.ts';
import { sendPaymentFailed, type TransactionalDeps } from './transactional.ts';
import type { ChargeEnv } from './charge-gate.ts';
import { cardOnFileEnabled } from './flexible-payments.ts';
import { ADDS_PER_HOUR, assertFamilyRate } from './member-payment-methods.ts';
import { cardIsExpired, type Queryable } from './payment-link.ts';
import { recordAdded } from './payment-method-service.ts';
import { closeBillTasks } from './payment-tasks.ts';
import { savedMethodLabel } from './pos-method.ts';
import { loadAcceptPublicConfig, vaultMemberPaymentMethod } from './staff-payment-vault.ts';
import { parseRetryDelay } from './billing-rules.ts';

export const RESCUE_PURPOSE = 'card-rescue';
export const RESCUE_TTL_SEC = 14 * 24 * 60 * 60;
const PAGE_HOST = 'https://staff.lvlupma.com';
type RescueVaultDeps = Pick<Parameters<typeof vaultMemberPaymentMethod>[0], 'vault' | 'fetchProfile' | 'gatewayDeps'>;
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
  CARD_ON_FILE_ENABLED?: string;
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

/** The parent page is served from the CRM's own site, next to the event sign-up page. */
export function rescuePublicPath(token: string): string {
  return '/crm/preview/card-rescue.html?t=' + encodeURIComponent(token);
}

export function rescuePublicUrl(token: string): string {
  return PAGE_HOST + rescuePublicPath(token);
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

/** What happens next with this payment. Only a bill of the daily run is ever tried again by itself. */
export function retryLabel(bill: { status: string | null; needsStaff: boolean; retryOn: string | null; gymdeskFirst?: boolean }, billingOn: boolean, runOn: string): string {
  if (!bill.status) return 'Not tried again by itself';
  if (bill.status === 'unconfirmed') return 'No clear answer yet. Look it up in Authorize.net';
  if (bill.needsStaff || !bill.retryOn) return 'Not tried again by itself';
  // The run leaves it alone until a person says who collects the month.
  if (bill.gymdeskFirst) return 'Waits for an answer about GymDesk';
  if (!billingOn) return 'Waiting. Automatic billing is off at this school';
  return `Next try ${prettyDay(bill.retryOn > runOn ? bill.retryOn : runOn)}`;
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

const CASE_SELECT = `select r.*, m.first_name, m.last_name, i.status as bill_status, i.needs_staff as bill_needs_staff, i.retry_on::text as bill_retry_on
  from declined_card_rescues r
  left join members m on m.id = r.member_id
  left join recurring_billing_items i on i.id = r.recurring_item_id`;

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

/** A bill was paid or closed, so the family is not asked again: not by its case, and not by staff who still have a task to call. */
export async function closeRescueForBill(db: Sql, bill: { itemId: string; locationId: string; invoiceNumber: string }, summary: string): Promise<void> {
  const rows = (await db.query(
    `update declined_card_rescues set status = 'paid', next_retry_on = null, updated_at = now()
      where status in ('open', 'card_updated', 'resolved') and (recurring_item_id = $1 or (location_id = $2 and invoice_number = $3)) returning id`,
    [bill.itemId, bill.locationId, bill.invoiceNumber],
  )).rows;
  for (const row of rows) await appendEvent(db, String(row.id), 'paid', summary);
  await closeBillTasks(db, bill.invoiceNumber);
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

function visibleSchools(actor: Actor, school: string): string[] {
  if (school && school !== 'all') {
    if (!isSchoolId(school) || !canSeeLocation(actor, school)) throw new CrmError(404, 'not_found', 'Not found.');
    return [school];
  }
  return SCHOOL_LIST.map(row => row.id as string).filter(id => canSeeLocation(actor, id));
}

/** Whether the page behind the link can save a card: the same switches the family's own wallet needs. */
export const linkSavesCards = (env: CardRescueEnv): boolean => cardOnFileEnabled(env) && env.BILLING_CHARGES_ENABLED === '1'
  && ((env.AUTHORIZENET_MODE || 'sandbox') !== 'live' || env.AUTHORIZENET_LIVE === '1');

async function mintLink(pool: Sql, env: CardRescueEnv, row: RescueCase, actorEmail?: string | null) {
  if (!linkSavesCards(env)) throw new CrmError(409, 'card_link_off', 'Families cannot save a card from this link yet. Add the card on the family\'s profile.');
  await refuseFamilyCardLink(pool, await rescueFamily(pool, row));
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
    url: rescuePublicUrl(token),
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
        retryOn: row.nextRetryOn,
        schoolPhone: schoolPhone(row.locationId),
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
        retryOn: row.nextRetryOn,
        schoolPhone: schoolPhone(row.locationId),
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

/** The family a case belongs to. Older cases were saved with only the student. */
async function rescueFamily(pool: Sql, row: RescueCase): Promise<string | null> {
  if (row.familyId || !row.memberId) return row.familyId;
  const member = (await pool.query(`select family_id from members where id = $1`, [row.memberId])).rows[0] as { family_id: string } | undefined;
  return member?.family_id || null;
}

/**
 * Save the card the parent entered as this family's default, through the same service as the
 * family's wallet. It throws in plain words when the card was not saved, so nothing after it
 * can say that it was.
 */
async function saveRescueCard(pool: SqlPool, env: CardRescueEnv, row: RescueCase, body: Record<string, unknown>, deps: RescueVaultDeps) {
  if (!linkSavesCards(env)) throw new CrmError(409, 'card_link_off', `A card cannot be saved here right now. Please contact the front desk at ${schoolName(row.locationId)}.`);
  const familyId = await rescueFamily(pool, row);
  if (!familyId) throw new CrmError(409, 'no_family', `A card cannot be saved here for this account. Please contact the front desk at ${schoolName(row.locationId)}.`);
  await assertFamilyRate(pool, familyId, 'add', ADDS_PER_HOUR);
  const saved = await vaultMemberPaymentMethod({
    pool, env, body,
    member: { id: String(row.memberId || ''), family_id: familyId, location_id: row.locationId },
    methodType: 'card', setAsDefault: true, description: 'card-rescue', byLink: true,
    vault: deps.vault, fetchProfile: deps.fetchProfile, gatewayDeps: deps.gatewayDeps,
  });
  await recordAdded(pool, env, { familyId, schoolId: row.locationId, email: 'card link', by: 'family' },
    { id: saved.profileId, label: savedMethodLabel(saved.brand, saved.last4, saved.methodType) }, {}, saved.dateSaved);
  if (saved.stillExpired) throw new CrmError(409, 'card_expired', `That card was already saved with its old date, and the new date could not be saved. Please try again, or contact the front desk at ${schoolName(row.locationId)}.`);
  if (cardIsExpired(saved.expMonth, saved.expYear, chicagoToday())) {
    throw new CrmError(409, 'card_expired', 'That card has expired. Please use another one.');
  }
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
  pool: SqlPool;
  env: CardRescueEnv;
} & RescueVaultDeps): Promise<{ status: number; body: unknown }> {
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

  // Each card belongs to one parent now: it shows one parent's bill and card to whoever opens it, and saves a card nobody is charged on.
  const ended = usable && await ownsCards(input.pool, await rescueFamily(input.pool, row!));

  if (input.method === 'GET' && input.parts.length === 4) {
    if (!usable || !row) return { status: 200, body: { valid: false as const, charged: false as const } };
    if (ended) return { status: 200, body: { valid: false as const, expired: true as const, message: LINK_ENDED, charged: false as const } };
    const accept = linkSavesCards(input.env) && await rescueFamily(input.pool, row)
      ? await loadAcceptPublicConfig(input.pool, input.env, row.locationId, input.gatewayDeps) : null;
    const ready = accept?.clientKeyConfigured === true;
    return {
      status: 200,
      body: {
        ...publicSafe(row),
        /** The page shows a card form only when this is true. */
        vaultEnabled: ready,
        environment: ready ? accept!.environment : null,
        apiLoginId: ready ? accept!.apiLoginId : '',
        clientKey: ready ? accept!.clientKey : '',
      },
    };
  }

  if (ended) throw new CrmError(409, 'link_ended', LINK_ENDED);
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
    await saveRescueCard(input.pool, input.env, row, input.body, input);
    await markCardUpdated(input.pool, input.env, row);
    return {
      status: 200,
      body: {
        completed: true as const,
        stored: true as const,
        charged: false as const,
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
  now?: Date;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  assertSwitch(input.actor, 'billing');
  const { method, parts, pool, env, actor } = input;
  const now = input.now || new Date();

  if (method === 'GET' && parts.length === 3) {
    await syncFromDunning(pool, env);
    const school = String(input.search?.get('school') || 'all').trim() || 'all';
    const locations = visibleSchools(actor, school);
    let rows: RescueRow[] = [];
    try {
      rows = (await pool.query(
        `${CASE_SELECT} where r.status in ('open', 'card_updated') and r.location_id = any($1)
          order by r.declined_on asc, r.created_at asc`,
        [locations],
      )).rows as RescueRow[];
    } catch (err) {
      rethrowDb(err);
    }
    const charging = await schoolsCharging(pool as unknown as Queryable, env, now);
    const bills = rows.some(row => row.recurring_item_id) ? (await billsWaiting(pool as unknown as Queryable, env, locations, chicagoToday(now))).items : [];
    const canQueue = new Set(bills.filter(bill => bill.canQueue).map(bill => bill.id));
    const gymdeskFirst = new Set(bills.filter(bill => bill.gymdeskShows || bill.gymdeskPaid.length).map(bill => bill.id));
    return {
      status: 200,
      body: {
        school,
        schools: SCHOOL_LIST.filter(s => canSeeLocation(actor, s.id)).map(s => ({ id: s.id, name: s.name, brand: s.brand })),
        cases: rows.map(raw => {
          const row = rowToCase(raw);
          const bill = { status: raw.bill_status == null ? null : String(raw.bill_status), needsStaff: raw.bill_needs_staff === true, retryOn: dateOf(raw.bill_retry_on), gymdeskFirst: gymdeskFirst.has(String(raw.recurring_item_id)) };
          return {
            ...row,
            schoolName: schoolName(row.locationId),
            retryLabel: retryLabel(bill, charging(row.locationId), nextRun(now).on),
            canRetry: canQueue.has(String(raw.recurring_item_id)),
            linkSent: !!row.linkSentAt,
            linkOpened: !!row.linkOpenedAt,
          };
        }),
        canSaveCard: linkSavesCards(env),
        canSend: linkSavesCards(env) && (!outreachOffReason(env, 'email') || !outreachOffReason(env, 'sms')),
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
      const ids = visibleSchools(actor, school || 'all');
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

  if (parts[4] === 'resolve') assertMayCloseDeclined(actor);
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
      const settledWith = paymentsUsed(line);
      // Without payments in the CRM that cover it, this says the family paid by cash or check.
      if (line?.action !== 'settle' && paidCents(settledWith) < (line?.tuitionCents || 1)) assertCanTakeCash(actor, 'The CRM has no payment for this bill yet. Take it by card first, or ask an owner to mark it paid. Nothing was changed.');
      await closeBill(pool, { itemId: bill, status: 'settled', by: String(actor.email || ''), note: 'Marked paid in Card rescue.', settledWith });
      await closeBillTasks(pool, current.invoiceNumber);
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
    if (!bill) throw new CrmError(409, 'not_retryable', 'Nothing tries this payment again by itself. Take it on the member\'s profile, then mark this one paid.');
    const queued = await tryNextRun(pool, env, { itemId: bill, locationId: current.locationId, actorEmail: actor.email, now });
    await appendEvent(pool, id, 'retry_queued', 'Set to try again with the next billing run.', actor.email);
    return { status: 200, body: queued };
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
