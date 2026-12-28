/**
 * Receipts and decline notices after a charge or a refund.
 *
 * Flags (each default off; anything other than "1" is off):
 *   PAYMENT_RECEIPTS_ENABLED        receipt email after a successful charge or a refund
 *   PAYMENT_DECLINE_NOTICES_ENABLED email when a payment is declined. Automatic tuition: every try
 *                                   (tuition-notices.ts). Anything else: the first and the final one
 *   PAYMENT_DECLINE_SMS_ENABLED     the same notices by text, only when this flag is also on
 *   PAYMENT_DUNNING_ENABLED         staff task for the member's school
 *
 * A receipt or a decline notice still needs EMAIL_DELIVERY_ENABLED (or
 * SMS_DELIVERY_ENABLED for the text) before a provider is called. Both gates
 * stay off until they are set.
 *
 * Opt-out. These are transactional account messages. A marketing opt-out
 * (email opt-in unchecked, SMS marketing opt-in unchecked) does not block a
 * receipt or a decline notice. accountEmailDeps() below holds an email back only for
 * an address that bounced, and a text for an SMS STOP.
 *
 * Idempotent on the gateway transaction id (receipts and refund receipts) or
 * on invoice + attempt (decline notices). A retry of the same charge does not
 * send a second email. The send is also written to member_activity so it shows
 * on the member's history. The activity line has no email address and no phone.
 *
 * Nothing here charges a card. A send that throws is swallowed by the caller
 * of applyPaymentFollowUp; this function returns a failed outcome instead.
 */
import { SCHOOL_LIST } from './school-scope.ts';
import { resendSender } from './email-resend.ts';
import { twilioSender } from './sms-twilio.ts';
import type { Queryable } from './payment-link.ts';
import {
  dbTransactionalStore,
  sendReceipt,
  sendPaymentFailed,
  type TransactionalDeps,
  type TransactionalOutcome,
  type Recipient,
  type Brand,
  type ReceiptItem,
  type SignupWords,
  type TuitionWords,
} from './transactional.ts';
import { replyReachesSchool, schoolPhone, schoolSender } from './school-senders.ts';
import { retryScheduleFromEnv, type RetrySchedule } from './dunning-config.ts';

export type FollowUpEnv = {
  PAYMENT_RECEIPTS_ENABLED?: string;
  PAYMENT_DECLINE_NOTICES_ENABLED?: string;
  PAYMENT_DECLINE_SMS_ENABLED?: string;
  PAYMENT_DUNNING_ENABLED?: string;
  EMAIL_DELIVERY_ENABLED?: string;
  SMS_DELIVERY_ENABLED?: string;
  CRM_PUBLIC_BASE_URL?: string;
  RECEIPT_LOGO_URL_LVLUP?: string;
  RECEIPT_LOGO_URL_GONINJA?: string;
  BILLING_RETRY_DAYS?: string;
  BILLING_NOTICE_ON?: string;
};

export function paymentReceiptsEnabled(env: FollowUpEnv | undefined): boolean {
  return env?.PAYMENT_RECEIPTS_ENABLED === '1';
}

export function paymentDeclineNoticesEnabled(env: FollowUpEnv | undefined): boolean {
  return env?.PAYMENT_DECLINE_NOTICES_ENABLED === '1';
}

export function paymentDeclineSmsEnabled(env: FollowUpEnv | undefined): boolean {
  return env?.PAYMENT_DECLINE_SMS_ENABLED === '1';
}

export function staffDunningTasksEnabled(env: FollowUpEnv | undefined): boolean {
  return env?.PAYMENT_DUNNING_ENABLED === '1';
}

/** Colored logo on a transparent background. White-on-transparent marks are not used here. */
export function receiptLogoUrl(brand: Brand, env?: FollowUpEnv): string {
  if (brand === 'goninja') {
    return env?.RECEIPT_LOGO_URL_GONINJA || 'https://staff.lvlupma.com/images/goninja-logo.png';
  }
  return env?.RECEIPT_LOGO_URL_LVLUP || 'https://staff.lvlupma.com/images/lvlup-logo.png';
}

export function brandForLocation(locationId: string): Brand {
  return locationId === 'goninjaW' || locationId === 'goninjaV' ? 'goninja' : 'lvlup';
}

export function schoolName(locationId: string): string {
  const row = SCHOOL_LIST.find(school => school.id === locationId);
  return row ? row.name : locationId;
}

/** The name a parent knows: "LVLUP Martial Arts Waunakee", "Go Ninja Verona". */
export const fullSchoolName = (locationId: string): string => {
  const name = schoolName(locationId);
  return brandForLocation(locationId) === 'goninja' || /lvlup/i.test(name) ? name : `LVLUP Martial Arts ${name}`;
};

export const cardUpdatePath = (token: string): string => `/crm/preview/card-update.html?t=${token}`;

/**
 * Card-update link. With a token it opens the card page on the CRM's own site.
 * Without a token, the link is the member portal home.
 */
export function memberCardUpdateUrl(env: FollowUpEnv | undefined, token?: string | null): string {
  const base = String(env?.CRM_PUBLIC_BASE_URL || 'https://lvlupma.com').replace(/\/$/, '');
  if (token && /^[A-Za-z0-9_-]{8,80}$/.test(token)) return `https://staff.lvlupma.com${cardUpdatePath(token)}`;
  return `${base}/members`;
}

export type PaymentEvent = {
  outcome: 'charged' | 'failed' | 'refunded' | 'voided';
  source: 'recurring' | 'one_off' | 'pos' | 'event' | 'party' | 'camp' | 'refund' | 'void';
  locationId: string;
  amountCents: number;
  on: string;
  invoiceNumber: string;
  /** Tells two receipts for one payment apart: two refunds, or one staff asked to send again. */
  receiptKey?: string;
  transactionId: string | null;
  purpose: string;
  cardBrand?: string | null;
  last4?: string | null;
  memberId?: string | null;
  familyId?: string | null;
  email?: string | null;
  /** Marketing opt-out. Recorded and ignored for these messages. */
  marketingOptOut?: boolean;
  hardSuppressed?: boolean;
  /** Decline attempt, 1 on the first failure. */
  attempt?: number | null;
  /** True on the decline that ends the schedule. */
  final?: boolean;
  /** 'first' or 'final' from the schedule, 'always' for automatic tuition. Other values do not email. */
  notice?: 'first' | 'final' | 'always' | 'none' | null;
  /** What makes this notice different from every other one. Invoice and attempt when empty. */
  noticeKey?: string;
  /** The day the next try is planned, when there is one. */
  retryOn?: string | null;
  /** The bank sent a payment made on `on` back on this day. */
  returnedOn?: string | null;
  /** Nothing was tried: the saved card has expired. `on` is the day the bill was due. */
  expired?: boolean;
  /** The school adds a card fee, and `amountCents` is without it. */
  beforeCardFee?: boolean;
  /** Automatic tuition: whose it is, who reads the email, and "the Visa ending in 4242". */
  tuition?: TuitionWords;
  updateCardToken?: string | null;
  phone?: string | null;
  /** An itemized receipt. Item amounts are before tax and fee. */
  items?: ReceiptItem[];
  taxCents?: number;
  feeCents?: number;
  /** "Cash", "Check", or "Visa ending in 4242". */
  paidBy?: string | null;
  /** What went back on the sale since, on a copy sent later. */
  givenBackCents?: number;
  /** A sign-up for an event. `amountCents` is 0 when nothing was paid. */
  signup?: SignupWords;
};

export type ActivityEntry = {
  memberId: string | null;
  familyId: string | null;
  locationId: string;
  kind: 'receipt' | 'refund_receipt' | 'payment_failed';
  summary: string;
  idempotencyKey: string;
};

export type StaffTaskEntry = {
  locationId: string;
  memberId: string | null;
  invoiceNumber: string;
  title: string;
  body: string;
  idempotencyKey: string;
};

export type FollowUpDeps = TransactionalDeps & {
  env?: FollowUpEnv;
  recordActivity?: (entry: ActivityEntry) => Promise<void>;
  createStaffTask?: (entry: StaffTaskEntry) => Promise<void>;
};

export type FollowUpResult = {
  receipt: TransactionalOutcome | null;
  declineEmail: TransactionalOutcome | null;
  declineSms: TransactionalOutcome | null;
  activity: boolean;
  task: boolean;
};

/** Receipt emails can go out: the Worker's receipt switch and its email switch are both on. */
export const receiptEmailsSending = (deps: FollowUpDeps | undefined): boolean =>
  paymentReceiptsEnabled(deps?.env) && deps?.env?.EMAIL_DELIVERY_ENABLED === '1';

/**
 * For the emails about a family's own payments. Each one is written down, so asking twice sends
 * once. An unsubscribe is about marketing and does not stop them. An address that bounced
 * does, and so does a STOP for a text.
 */
export function accountEmailDeps(deps: FollowUpDeps, db: Queryable): FollowUpDeps {
  return {
    ...deps,
    store: deps.store || dbTransactionalStore(db),
    checkSuppressed: async (channel, address) => {
      const row = (await db.query(`select reason from message_suppressions where channel = $1 and address = $2`,
        [channel, channel === 'email' ? address.trim().toLowerCase() : address])).rows[0];
      return !!row && (channel === 'sms' || row.reason === 'bounced');
    },
  };
}

function disabled(kind: 'receipt' | 'payment_failed'): TransactionalOutcome {
  return { kind, status: 'disabled', channel: null, reason: 'flag_off', providerMessageId: null };
}

function money(cents: number): string {
  const n = Math.round(Number(cents) || 0);
  const abs = Math.abs(n);
  const dollars = Math.floor(abs / 100).toLocaleString('en-US');
  const coins = String(abs % 100).padStart(2, '0');
  return (n < 0 ? '-' : '') + '$' + dollars + '.' + coins;
}

function activitySummary(event: PaymentEvent, kind: ActivityEntry['kind']): string {
  const school = schoolName(event.locationId);
  const amount = money(event.amountCents);
  const what = String(event.purpose || 'Payment').slice(0, 80);
  if (event.outcome === 'voided') return `Email that a ${amount} charge (${what}) at ${school} was canceled before it settled.`;
  if (kind === 'refund_receipt') return `Refund receipt for ${amount} (${what}) at ${school}.`;
  if (event.signup) return `Sign-up email${event.amountCents ? ` and receipt for ${amount}` : ''} (${String(event.signup.eventName || 'Event').slice(0, 80)}) at ${school}.`;
  if (kind === 'payment_failed') return `Payment notice for ${amount} (${what}) at ${school}.`;
  return `Receipt for ${amount} (${what}) at ${school}.`;
}

async function logActivity(deps: FollowUpDeps, event: PaymentEvent, kind: ActivityEntry['kind'], key: string) {
  if (!deps.recordActivity) return false;
  await deps.recordActivity({
    memberId: event.memberId || null,
    familyId: event.familyId || null,
    locationId: event.locationId,
    kind,
    summary: activitySummary(event, kind),
    idempotencyKey: key,
  });
  return true;
}

function payerOf(event: PaymentEvent, channel: 'email' | 'sms'): Recipient {
  return {
    email: channel === 'email' ? (event.email || null) : null,
    phone: channel === 'sms' ? (event.phone || null) : null,
    hardSuppressed: event.hardSuppressed === true,
  };
}

function shouldEmailDecline(event: PaymentEvent, schedule: RetrySchedule): boolean {
  if (event.notice === 'first') return schedule.noticeFirst;
  if (event.notice === 'final') return schedule.noticeFinal;
  if (event.notice === 'always') return true;
  if (event.notice === 'none') return false;
  const attempt = event.attempt == null ? 1 : Number(event.attempt);
  if (attempt <= 1) return schedule.noticeFirst;
  if (event.final) return schedule.noticeFinal;
  return false;
}

/**
 * Apply receipt / decline follow-up for one finished payment event.
 * Does not throw. Does not call a provider when the matching flag is off.
 */
export async function applyPaymentFollowUp(deps: FollowUpDeps, event: PaymentEvent): Promise<FollowUpResult> {
  const out: FollowUpResult = {
    receipt: null,
    declineEmail: null,
    declineSms: null,
    activity: false,
    task: false,
  };
  const env = deps.env;
  const brand = brandForLocation(event.locationId);
  const locationName = schoolName(event.locationId);
  const fullName = schoolSender(event.locationId)?.name || locationName;

  try {
    if (event.outcome === 'charged' || event.outcome === 'refunded' || event.outcome === 'voided') {
      if (!paymentReceiptsEnabled(env)) {
        out.receipt = disabled('receipt');
        return out;
      }
      const refund = event.outcome !== 'charged';
      const key = refund
        ? `refund:${event.receiptKey || event.transactionId || event.invoiceNumber}:${event.amountCents}`
        : String(event.receiptKey || event.transactionId || event.invoiceNumber);
      out.receipt = await sendReceipt(deps, {
        payer: payerOf(event, 'email'),
        channels: ['email'],
        idempotencyKey: key,
        charge: {
          brand,
          locationId: event.locationId,
          locationName: fullName,
          schoolPhone: schoolPhone(event.locationId),
          amountCents: event.amountCents,
          on: event.on,
          invoiceNumber: event.invoiceNumber,
          transactionId: event.transactionId,
          last4: event.last4 || null,
          cardBrand: event.cardBrand || null,
          purpose: event.purpose,
          logoUrl: receiptLogoUrl(brand, env),
          refund,
          canceled: event.outcome === 'voided',
          items: event.items,
          taxCents: event.taxCents,
          feeCents: event.feeCents,
          paidBy: event.paidBy,
          givenBackCents: event.givenBackCents,
          ...(event.tuition ? { tuition: event.tuition, membersUrl: memberCardUpdateUrl(env) } : {}),
          ...(event.signup ? { signup: { ...event.signup, canReply: replyReachesSchool(env, event.locationId) } } : {}),
        },
      });
      if (out.receipt.status === 'sent' || out.receipt.status === 'duplicate') {
        out.activity = await logActivity(deps, event, refund ? 'refund_receipt' : 'receipt', key);
      }
      return out;
    }

    if (event.outcome !== 'failed') return out;

    if (staffDunningTasksEnabled(env) && deps.createStaffTask && !event.expired) {
      const who = locationName;
      await deps.createStaffTask({
        locationId: event.locationId,
        memberId: event.memberId || null,
        invoiceNumber: event.invoiceNumber,
        title: 'Failed payment',
        body: `A ${money(event.amountCents)} charge for ${String(event.purpose || 'tuition').slice(0, 80)} at ${who} did not go through.`,
        idempotencyKey: `failed:${event.locationId}:${event.invoiceNumber}`,
      });
      out.task = true;
    }

    const schedule = retryScheduleFromEnv(env);
    if (!paymentDeclineNoticesEnabled(env) || !shouldEmailDecline(event, schedule)) {
      out.declineEmail = disabled('payment_failed');
    } else {
      const attempt = event.attempt == null ? 1 : Number(event.attempt);
      const noticeKey = event.noticeKey || `${event.invoiceNumber}:${attempt}`;
      const payment = {
        brand,
        locationId: event.locationId,
        locationName: fullName,
        schoolPhone: schoolPhone(event.locationId),
        invoiceNumber: event.invoiceNumber,
        amountCents: event.amountCents,
        on: event.on,
        attempt,
        updateCardUrl: memberCardUpdateUrl(env, event.updateCardToken),
        retryOn: event.retryOn,
        returnedOn: event.returnedOn,
        expired: event.expired,
        beforeCardFee: event.beforeCardFee,
        tuition: event.tuition,
      };
      out.declineEmail = await sendPaymentFailed(deps, { payer: payerOf(event, 'email'), channels: ['email'], idempotencyKey: noticeKey, payment });
      if (out.declineEmail.status === 'sent' || out.declineEmail.status === 'duplicate') {
        out.activity = await logActivity(
          deps,
          event,
          'payment_failed',
          noticeKey,
        );
      }
      if (paymentDeclineSmsEnabled(env) && event.phone) {
        out.declineSms = await sendPaymentFailed(deps, { payer: payerOf(event, 'sms'), channels: ['sms'], idempotencyKey: `${noticeKey}:sms`, payment });
      }
    }
  } catch {
    if (!out.receipt && (event.outcome === 'charged' || event.outcome === 'refunded' || event.outcome === 'voided')) {
      out.receipt = { kind: 'receipt', status: 'failed', channel: null, reason: 'follow_up_error', providerMessageId: null };
    }
  }
  return out;
}

export type ChargeRunLike = {
  items: Array<{
    outcome: string;
    memberId?: string | null;
    locationId: string;
    on: string;
    invoiceNumber: string;
    amountCents: number;
    transactionId?: string | null;
    reason?: string | null;
    needsStaff?: boolean;
    retryOn?: string | null;
  }>;
};

/**
 * Map a finished charge run into follow-up events. Receipts on charged rows.
 * A decline notice only when the item says so via needsStaff (final) or a
 * first failure (attempt 1, not yet needsStaff). Callers pass attempt/notice
 * when they know them; this helper treats needsStaff as the final notice and
 * a failed row that is still awaiting nothing as the first notice.
 */
/** After a one-off or POS charge. Swallows errors so the charge response still returns. */
export async function followUpCollectResult(
  deps: FollowUpDeps,
  result: { outcome: string; needsStaff?: boolean; transactionId?: string | null; priced?: { totalCents: number }; retryOn?: string | null },
  event: Omit<PaymentEvent, 'outcome' | 'amountCents' | 'transactionId' | 'notice' | 'final' | 'attempt'> & { amountCents?: number },
): Promise<FollowUpResult | null> {
  if (result.outcome !== 'charged' && result.outcome !== 'failed' && result.outcome !== 'awaiting_retry') return null;
  const failed = result.outcome !== 'charged';
  try {
    return await applyPaymentFollowUp(deps, {
      ...event,
      outcome: failed ? 'failed' : 'charged',
      amountCents: event.amountCents ?? result.priced?.totalCents ?? 0,
      transactionId: result.transactionId ?? null,
      notice: !failed ? null : result.needsStaff ? 'final' : 'first',
      retryOn: result.retryOn,
      final: result.needsStaff === true,
      attempt: result.needsStaff ? 99 : 1,
    });
  } catch {
    return null;
  }
}

/** Worker wiring. Keys stay in the sender. Activity and tasks are short rows with no address. */
export function followUpDepsFromEnv(
  env: FollowUpEnv & { RESEND_API_KEY?: string; TWILIO_ACCOUNT_SID?: string; TWILIO_AUTH_TOKEN?: string },
  client?: Queryable,
): FollowUpDeps {
  const emailKey = env.RESEND_API_KEY;
  const sid = env.TWILIO_ACCOUNT_SID;
  const token = env.TWILIO_AUTH_TOKEN;
  return {
    env,
    ...(emailKey ? { emailSender: resendSender({ apiKey: emailKey }) } : {}),
    ...(sid && token ? { smsSender: twilioSender({ accountSid: sid, authToken: token }) } : {}),
    recordActivity: client
      ? async (entry) => {
        await client.query(
          `insert into member_activity (member_id, family_id, location_id, kind, summary, idempotency_key)
           values ($1, $2, $3, $4, $5, $6)
           on conflict (idempotency_key) do nothing`,
          [entry.memberId, entry.familyId, entry.locationId, entry.kind, entry.summary, entry.idempotencyKey],
        );
      }
      : undefined,
    createStaffTask: client
      ? async (entry) => {
        await client.query(
          `insert into billing_staff_tasks (location_id, member_id, invoice_number, title, body, idempotency_key)
           values ($1, $2, $3, $4, $5, $6)
           on conflict (idempotency_key) do nothing`,
          [entry.locationId, entry.memberId, entry.invoiceNumber, entry.title, entry.body, entry.idempotencyKey],
        );
      }
      : undefined,
  };
}

export async function applyChargeRunFollowUp(
  deps: FollowUpDeps,
  result: ChargeRunLike,
  extras?: (item: ChargeRunLike['items'][number]) => Partial<PaymentEvent> | Promise<Partial<PaymentEvent>>,
): Promise<FollowUpResult[]> {
  const env = deps.env;
  if (!paymentReceiptsEnabled(env) && !paymentDeclineNoticesEnabled(env) && !staffDunningTasksEnabled(env)) {
    return [];
  }
  const results: FollowUpResult[] = [];
  for (const item of result.items) {
    if (item.outcome !== 'charged' && item.outcome !== 'failed') continue;
    const extra = extras ? await extras(item) : {};
    const failedFinal = item.outcome === 'failed' && item.needsStaff === true;
    const event: PaymentEvent = {
      outcome: item.outcome === 'charged' ? 'charged' : 'failed',
      source: 'recurring',
      locationId: item.locationId,
      amountCents: item.amountCents,
      on: item.on,
      invoiceNumber: item.invoiceNumber,
      transactionId: item.transactionId || null,
      purpose: 'Tuition',
      memberId: item.memberId || null,
      attempt: failedFinal ? 99 : 1,
      final: failedFinal,
      notice: item.outcome === 'failed' ? (failedFinal ? 'final' : 'first') : null,
      ...extra,
    };
    results.push(await applyPaymentFollowUp(deps, event));
  }
  return results;
}
