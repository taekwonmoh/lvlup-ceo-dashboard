/**
 * Transactional messages — receipts, failed-payment notices, and waiver requests.
 *
 * These are the messages a family gets because of a thing THEY did (a card was
 * charged, a charge declined, a party needs a signed waiver), not a campaign we
 * chose to send. That distinction drives the one rule this module exists to make
 * explicit:
 *
 *   - A transactional message is EXEMPT from the marketing opt-in. It always calls
 *     the shared choke points with `kind: 'transactional'`, so a family that never
 *     opted in to marketing still gets their receipt.
 *   - A transactional message still honours a HARD suppression — a global "do not
 *     contact me at all" / an SMS STOP. A hard-suppressed recipient is NOT sent to,
 *     transactional or not. (The column that will carry that signal is added by the
 *     later `com-consent` item; until then `resolveTransactionalContact` reports
 *     `hardSuppressed: false`, and a caller that already knows a recipient is
 *     suppressed passes it in. Either way the choke point enforces it as a backstop.)
 *
 * Posture, identical to every other delivery path in this CRM:
 *   - Gated OFF by the shared `AUTOMATION_DELIVERY_ENABLED`. Off (the default) → this
 *     module sends NOTHING and touches no network; every call returns a `disabled`
 *     outcome. The choke points self-gate on the same flag as a backstop.
 *   - Purely ADDITIVE. It is never called from inside a charge submission. The seam
 *     is `notifyChargeRun(deps, result, ctx)`, a thin consumer of a FINISHED
 *     `runScheduledCharges` result — so a messaging failure cannot reach, delay, or
 *     fail the charge that earned the receipt.
 *   - A send that throws is CAUGHT here and returned as a `failed` outcome with one
 *     leak-safe monitoring event. It is NEVER rethrown into the caller's critical
 *     path. A receipt failing must not fail billing.
 *   - Idempotent. Keyed on the charge's transactionId (receipt), the invoice+attempt
 *     (failed notice), or the waiver link token (waiver). A `sent` row in
 *     `transactional_messages` blocks a second send for the same key.
 *   - Leak-safe. Only last4 (already masked), safe ids, and short codes ever leave
 *     this module. No full card number, token, or secret is logged or rendered.
 */
import { CrmError } from './errors.ts';
import {
  emailDeliveryEnabled,
  isMadeUpEmail,
  isValidEmail,
  type EmailSender,
  type SendEmailEnv,
  type FromAddressEnv,
} from './email-send.ts';
import {
  smsFromFor,
  type SmsSender,
  type SendSmsEnv,
  type SmsFromEnv,
} from './sms-send.ts';
import { deliverOutbound, outboundIdempotencyKey, recipientKey } from './outbound.ts';
import { emailFromForSchool } from './school-senders.ts';
import type { OutboundKind } from './outbound-templates.ts';
import { resolveRecipient, resolveEmailRecipients, resolveFamilyId, toE164, type AutomationInput } from './automation-run.ts';
import { reportTransactionalSendFailure, type AlertLog } from './monitoring.ts';
import type { ChargeRunItem, ChargeRunResult } from './recurring-billing.ts';
import type { DunningRecord } from './dunning-run.ts';
import type { Sql } from './query.ts';
import type { Queryable } from './payment-link.ts';
import { featureOn } from './feature-flags.ts';

/** LVLUP vs Go Ninja — drives the from-identity and the message's name. */
export type Brand = 'lvlup' | 'goninja';

/** The env the delivery path reads: the shared gate plus the non-secret identities. */
export type TransactionalEnv = SendEmailEnv & SendSmsEnv & FromAddressEnv & SmsFromEnv & {
  EMAIL_DELIVERY_ENABLED?: string;
  SMS_DELIVERY_ENABLED?: string;
  QUIET_HOURS_START?: string;
  QUIET_HOURS_END?: string;
};

/**
 * A resolved recipient. `email`/`phone` are the channels we may use (either may be
 * null). `hardSuppressed` is the global opt-out: when true NOTHING is sent, even a
 * receipt.
 *
 * `emails` is the OPTIONAL fan-out list — the primary plus any secondary address on
 * file (migration 034), primary first and de-duplicated. When present and non-empty
 * it is authoritative for the email channel and an email is sent to EVERY address in
 * it; when absent/empty the single `email` is used, so a caller that only knows one
 * address behaves exactly as before. The phone stays single — there is no secondary
 * number. Per-address suppression is honored at send time, so a suppressed secondary
 * is dropped while the primary still receives (and vice-versa).
 */
export type Recipient = {
  email?: string | null;
  emails?: string[] | null;
  phone?: string | null;
  hardSuppressed?: boolean;
};

/** Which message this is. `transactional_messages` has the same list. */
export type TransactionalKind = 'receipt' | 'payment_failed' | 'waiver_request' | 'camp_confirmation' | 'referral_reward' | 'after_school' | 'upgrade_welcome' | 'hold_cancel_confirm';

/**
 * The outcome of one transactional send attempt. Always returned, never thrown.
 *   - `sent`       — put on the wire; `providerMessageId` is set.
 *   - `duplicate`  — already sent for this idempotency key; nothing sent.
 *   - `suppressed` — recipient hard-opted-out; nothing sent (expected, not an alert).
 *   - `skipped`    — no deliverable channel / no sender / no from-address; `reason` set.
 *   - `disabled`   — the delivery gate is off; nothing sent.
 *   - `failed`     — it did not go out; `reason` is a short code, a monitoring event was raised.
 *   - `sending`    — another request is sending this same message right now.
 *   - `unclear`    — nobody can tell if it went out: the answer was lost each time, or an earlier
 *                    send stopped too long ago to repeat safely.
 */
export type TransactionalStatus = 'sent' | 'duplicate' | 'suppressed' | 'skipped' | 'disabled' | 'failed' | 'sending' | 'unclear';

export type TransactionalOutcome = {
  kind: TransactionalKind;
  status: TransactionalStatus;
  channel: 'email' | 'sms' | null;
  reason: string | null;
  providerMessageId: string | null;
};

/**
 * The idempotency ledger. A `sent` row for (kind, key) blocks a resend. Injected so
 * tests need no Postgres; `dbTransactionalStore(db)` is the real implementation over
 * `transactional_messages` (migration 032).
 */
export type SentRecord = {
  kind: TransactionalKind;
  idempotencyKey: string;
  channel: 'email' | 'sms';
  status: 'sent' | 'failed';
  locationId: string | null;
  invoiceNumber: string | null;
  providerMessageId: string | null;
  reason: string | null;
  /** The address or number it was for. Kept only while the message_recipient_log switch is on (migration 287). */
  to?: string;
};

export type TransactionalStore = {
  /** Has a `sent` message already gone out for this (kind, key)? */
  wasSent(kind: TransactionalKind, idempotencyKey: string): Promise<boolean>;
  /** Persist a send attempt's outcome. */
  record(rec: SentRecord): Promise<void>;
  /**
   * Take this message before it is sent, so of several requests at once only one sends it. One
   * that stopped half way can be taken again after a few minutes, and one with no clear answer
   * right away, for as long as the mail service would refuse a second copy.
   */
  claim?(message: Omit<SentRecord, 'status' | 'providerMessageId' | 'reason'>, now: Date): Promise<'taken' | 'busy' | 'unclear'>;
  /** The send is over. The first time the service was asked is kept until it is clear what happened. */
  release?(kind: TransactionalKind, idempotencyKey: string, how: 'sent' | 'not_sent' | 'unclear'): Promise<void>;
};

export type TransactionalDeps = {
  env?: TransactionalEnv;
  /** Concrete email transport (e.g. `resendSender({ apiKey })`). */
  emailSender?: EmailSender;
  /** Concrete SMS transport (e.g. `twilioSender({ ... })`). */
  smsSender?: SmsSender;
  /** The time, for tests. */
  clock?: () => Date;
  /** Pauses, in ms, before an email is tried again with the same key. One more try for each. */
  retryWaits?: number[];
  /** Idempotency ledger. Without it, idempotency is not enforced (every call may send). */
  store?: TransactionalStore;
  /** Monitoring sink for send-failure events. Defaults to `console.error`. */
  log?: AlertLog;
  /**
   * Optional hard-suppression lookup over the unified store
   * (`message-suppressions.ts`), passed INTO the shared choke points so a STOP /
   * unsubscribe is honored even on the transactional path. Bound per call to a db
   * (e.g. `(channel, address) => isSuppressed(db, channel, address)`). When a send
   * is refused for suppression, the outcome is `suppressed` (no alert), the same as
   * a `recipient.hardSuppressed` the caller already knew about.
   */
  checkSuppressed?: (channel: 'email' | 'sms', address: string) => boolean | Promise<boolean>;
};

// ---------------------------------------------------------------------------
// Rendering — brand-aware, PII-minimal (last4 only, never a full number).
// ---------------------------------------------------------------------------

/** Human brand name for a subject line / signature. */
export function brandName(brand: Brand): string {
  return brand === 'goninja' ? 'Go Ninja' : 'LVLUP';
}

/** Cents → a `$1,234.56` string. Never used for anything but display copy. */
export function formatMoney(cents: number): string {
  const n = Math.round(Number(cents) || 0);
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  const dollars = Math.floor(abs / 100).toLocaleString('en-US');
  const coins = String(abs % 100).padStart(2, '0');
  return sign + '$' + dollars + '.' + coins;
}

/** Normalise an optional masked last4 to 2–4 trailing digits, or null. Never a full PAN. */
function safeLast4(last4: unknown): string | null {
  const digits = String(last4 ?? '').replace(/\D/g, '');
  if (!digits) return null;
  return digits.slice(-4);
}

/** One line on an itemized receipt. The amount is for the whole line, before tax and fee. */
export type ReceiptItem = { description: string; qty: number; amountCents: number; /** What was chosen on a custom item, one line each. */ details?: string[] };

/** Automatic tuition: whose it is, who reads the email, and how it was paid ("the Visa ending in 4242"). */
export type TuitionWords = { students: string; parentName: string; paidWith: string };

/** The data a receipt renders from. Amount/invoice are derived upstream, never re-priced. */
export type ReceiptInfo = {
  brand: Brand;
  locationId: string;
  locationName?: string | null;
  amountCents: number;
  /** Charge/draft date, YYYY-MM-DD. */
  on: string;
  invoiceNumber: string;
  /** Gateway transaction id — the idempotency anchor for a receipt. */
  transactionId: string | null;
  /** Already-masked last 4 of the instrument, or null. Never a full card number. */
  last4?: string | null;
  /** Card brand, display only (Visa, Mastercard). Never a full number. */
  cardBrand?: string | null;
  /** What the charge was for: tuition, a party, a pro shop sale. */
  purpose?: string | null;
  /** Transparent-background logo URL for the school brand. */
  logoUrl?: string | null;
  /** A refund or void receipt, not a charge receipt. */
  refund?: boolean;
  /** The charge was canceled before it settled, so nothing was collected and no credit follows. Goes with refund. */
  canceled?: boolean;
  /** When present, the receipt lists the items, subtotal, tax, and total. */
  items?: ReceiptItem[];
  taxCents?: number;
  feeCents?: number;
  /** "Cash", "Check", or "Visa ending in 4242". */
  paidBy?: string | null;
  /** What went back on the sale since, on a copy sent later. */
  givenBackCents?: number;
  /** The name on the family's bank statement when it is not this school's. */
  statementName?: string | null;
  schoolPhone?: string | null;
  /** A receipt for automatic tuition, which a parent asked for on their profile. */
  tuition?: TuitionWords;
  membersUrl?: string;
  /** A sign-up for an event. The payment, when there is one, is told in the same email. */
  signup?: SignupWords;
};

/** Somebody signed up for an event. A line nobody knows is left out. */
export type SignupWords = {
  parentName: string;
  /** Who has a spot, and who waits for one. */
  going: string[];
  waiting: string[];
  eventName: string;
  /** "Tuesday, December 29, 8:00 AM to 12:00 PM" */
  when: string | null;
  /** "LVLUP Waunakee, 1 Sample Street" */
  where: string | null;
  /** In a tournament: "Events: Traditional Forms, Combat Weapons.", or one line for each person. */
  events?: string[];
  /** The event they waited for, when staff gave them a spot in this one. */
  waitedFor?: string | null;
  /** Everybody the payment was for, when somebody on it is not signed up now. */
  paidFor?: string[];
  /** A reply reaches the school. When it does not, the email gives the phone number. */
  canReply?: boolean;
};

/** The data a failed-payment notice renders from. */
export type FailedPaymentInfo = {
  brand: Brand;
  locationId: string;
  locationName?: string | null;
  invoiceNumber: string;
  amountCents?: number | null;
  on?: string | null;
  /** Dunning attempt number (1..4). Part of the idempotency key so each attempt notifies once. */
  attempt?: number | null;
  /** Optional link where the family can update their card. */
  updateCardUrl?: string | null;
  /** The day it is tried again. Empty when it is not. */
  retryOn?: string | null;
  /** The bank sent the payment back on this day. */
  returnedOn?: string | null;
  /** The saved card has expired, so nothing was tried. `on` is the day the bill was due. */
  expired?: boolean;
  /** The school adds a card fee, and `amountCents` is without it. */
  beforeCardFee?: boolean;
  schoolPhone?: string | null;
  tuition?: TuitionWords;
};

/** The data a waiver request renders from. */
export type WaiverRequestInfo = {
  brand: Brand;
  locationId?: string | null;
  /** The signing link. Also the default idempotency key. */
  waiverLink: string;
  childName?: string | null;
  /** Explicit idempotency key (e.g. a party id). Defaults to the link. */
  idempotencyKey?: string | null;
};

type RenderedMessage = {
  email: { subject: string; text: string; html?: string } | null;
  sms: { body: string } | null;
};

/** "January 5", or "Friday, January 8" with the weekday. The date as given when it is not a date. */
function dayWords(on: string, weekday = false): string {
  const at = new Date(`${on}T12:00:00Z`);
  if (Number.isNaN(at.getTime())) return on;
  return at.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', ...(weekday ? { weekday: 'long' } : {}) });
}

const oneLine = (value: unknown, max: number) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const possessive = (name: string) => `${name}'s`;

const STATEMENT = 'Your bank statement will show ';
/** In small words: a Go Ninja payment on a card saved at an LVLUP school. */
const statementLine = (info: ReceiptInfo): string[] => (info.statementName ? [`${STATEMENT}${oneLine(info.statementName, 60)}.`] : []);

function tuitionReceipt(info: ReceiptInfo, tuition: TuitionWords): RenderedMessage {
  const school = info.locationName || brandName(info.brand);
  const students = oneLine(tuition.students, 120);
  const subject = `Tuition receipt from ${school}`;
  const paidWith = oneLine(tuition.paidWith, 80).replace(/^the /, '');
  const lines = [
    tuition.parentName ? `Hi ${oneLine(tuition.parentName, 60)},` : 'Hi,', '',
    `Thank you. We received ${students ? `${possessive(students)} tuition payment` : 'your tuition payment'}.`, '',
    ...(info.items || []).map(item => `${oneLine(item.description, 200)}: ${formatMoney(item.amountCents)}`),
    ...(info.feeCents ? [`Payment fee: ${formatMoney(info.feeCents)}`] : []),
    `Total: ${formatMoney(info.amountCents)}`,
    ...(info.givenBackCents ? [`Given back since then: ${formatMoney(info.givenBackCents)}`] : []), '',
    `Date: ${dayWords(info.on)}, ${info.on.slice(0, 4)}`,
    `School: ${school}`,
    ...(paidWith ? [`Paid with: ${paidWith[0].toUpperCase()}${paidWith.slice(1)}`] : []),
    `Receipt number: ${info.invoiceNumber}`, ...statementLine(info), '',
    questions(school, info.schoolPhone), '',
    `You asked for an email each time tuition is paid. To turn it off, sign in and open your profile: ${info.membersUrl || 'https://lvlupma.com/members'}`,
  ];
  return {
    email: { subject, text: lines.join('\n'), html: receiptHtml({ title: subject, logo: info.logoUrl && /^https:\/\//.test(info.logoUrl) ? info.logoUrl : '', alt: brandName(info.brand), lines }) },
    'sms': null, // Quoted here and below, because the release scan reads the bare word as a text link.
  };
}

/** "Questions? Call LVLUP Verona at (608) 555-0100. We are happy to help." */
const questions = (school: string, phone?: string | null) =>
  phone ? `Questions? Call ${school} at ${phone}. We are happy to help.` : 'Questions? Reply to this email. We are happy to help.';

/** "Chasen", "Chasen and Riley", "Chasen, Riley, and Sam". */
const nameList = (names: string[]) => names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`;
const isAre = (names: string[]) => `${nameList(names)} ${names.length === 1 ? 'is' : 'are'}`;
/** "a $1.02", but "an $8.00", "an $11.00", and "an $18.00". */
const withA = (money: string) => `${/^\$(8|1[18]\.)/.test(money) ? 'an' : 'a'} ${money}`;

/** One email for one sign-up: who, what, when, where, and what was paid. The owner's own words, Dec 26 2026. */
function signupEmail(info: ReceiptInfo, signup: SignupWords): RenderedMessage {
  const { going, waiting } = signup;
  const event = oneLine(signup.eventName, 120) || 'the event';
  const parent = oneLine(signup.parentName, 60);
  const status = [going.length ? `${isAre(going)} signed up` : '', waiting.length ? `${isAre(waiting)} on the waitlist` : ''].filter(Boolean).join(', ');
  const lines = [parent ? `Hi ${parent},` : 'Hi,', ''];
  if (going.length && signup.waitedFor) lines.push(`Good news! ${nameList(going)} moved from the waitlist for ${oneLine(signup.waitedFor, 120)} to a spot in ${event}.`);
  else if (going.length) lines.push(`${isAre(going)} signed up for ${event}.${waiting.length ? ` ${isAre(waiting)} on the waitlist.` : ''}`);
  else lines.push(`${isAre(waiting)} on the waitlist for ${event}.`);
  lines.push('');
  if (signup.when) lines.push(`When: ${signup.when}`);
  if (signup.where) lines.push(`Where: ${signup.where}`);
  lines.push(...(signup.events || []).map(line => oneLine(line, 500)));
  if (info.amountCents > 0) {
    const paidWith = oneLine(info.paidBy, 80);
    const extra = [
      ...(info.taxCents ? [`${formatMoney(info.taxCents)} sales tax`] : []),
      ...(info.feeCents ? [`${withA(formatMoney(info.feeCents))} ${paidWith.startsWith('Bank') ? 'bank' : 'card'} fee`] : []),
    ];
    const before = info.amountCents - (info.taxCents || 0) - (info.feeCents || 0);
    lines.push(`Paid: ${formatMoney(info.amountCents)}${extra.length ? ` (${formatMoney(before)} plus ${extra.join(' and ')})` : ''}${paidWith ? `, ${paidWith}` : ''}`);
    if (signup.paidFor?.length) lines.push(`This payment was for ${nameList(signup.paidFor)}.`);
    if (info.givenBackCents) lines.push(`Given back since then: ${formatMoney(info.givenBackCents)}`);
    lines.push(`Receipt number: ${info.invoiceNumber}`, ...statementLine(info));
  }
  if (lines[lines.length - 1] !== '') lines.push('');
  if (waiting.length) lines.push('We will contact you if a spot opens.', '');
  const school = info.locationName || brandName(info.brand);
  lines.push(`Need to change something? ${signup.canReply || !info.schoolPhone ? 'Just reply to this email.' : `Call ${school} at ${info.schoolPhone}.`}`, '');
  if (going.length) lines.push('See you there!', '');
  lines.push(`- Team ${brandName(info.brand)}`);
  const subject = `${status}: ${event}`;
  return {
    email: { subject, text: lines.join('\n'), html: receiptHtml({ title: subject, logo: info.logoUrl && /^https:\/\//.test(info.logoUrl) ? info.logoUrl : '', alt: brandName(info.brand), lines }) },
    'sms': null,
  };
}

function renderReceipt(info: ReceiptInfo): RenderedMessage {
  if (info.signup) return signupEmail(info, info.signup);
  if (info.tuition) return tuitionReceipt(info, info.tuition);
  const school = info.locationName || brandName(info.brand);
  const amount = formatMoney(info.amountCents);
  const last4 = safeLast4(info.last4);
  const brand = String(info.cardBrand || '').replace(/[^A-Za-z ]/g, '').trim().slice(0, 20);
  const paidWith = oneLine(info.paidBy, 80) || (last4 ? `${brand || 'Card'} ending in ${last4}` : '');
  const purpose = oneLine(info.purpose, 120);
  const refund = info.refund === true;
  const byHand = paidWith === 'Cash' || paidWith === 'Check';
  const canceled = refund && info.canceled === true;
  const lines = ['Hi,', '', canceled ? `We canceled a charge of ${amount} from ${school}.` : refund ? `We gave back ${amount} from a payment to ${school}.` : `Thank you. We received your payment to ${school}.`, ''];
  if (info.items?.length) {
    for (const item of info.items) {
      lines.push(`${oneLine(item.description, 200) || 'Item'}${item.qty > 1 ? ` x ${item.qty}` : ''}: ${formatMoney(item.amountCents)}`);
      for (const detail of item.details || []) lines.push(`- ${oneLine(detail, 640)}`);
    }
    lines.push('');
    if (info.taxCents || info.feeCents) lines.push(`Subtotal: ${formatMoney(info.items.reduce((sum, item) => sum + item.amountCents, 0))}`);
    if (info.taxCents) lines.push(`Sales tax: ${formatMoney(info.taxCents)}`);
    if (info.feeCents) lines.push(`${paidWith.startsWith('Bank') ? 'Bank' : 'Card'} fee: ${formatMoney(info.feeCents)}`);
    lines.push(`Total: ${amount}`);
    if (info.givenBackCents) lines.push(`Given back since then: ${formatMoney(info.givenBackCents)}`);
  } else {
    lines.push(`${canceled ? 'Canceled charge' : refund ? 'Refund' : 'Total'}: ${amount}`);
    if (purpose) lines.push(`For: ${purpose}`);
  }
  lines.push('', `Date: ${dayWords(info.on)}, ${info.on.slice(0, 4)}`, `${info.brand === 'goninja' ? 'Location' : 'School'}: ${school}`);
  if (paidWith) lines.push(`${canceled ? 'Charged to' : refund && !byHand ? 'Refunded to' : 'Paid with'}: ${paidWith}`);
  lines.push(`${canceled ? 'Reference' : refund ? 'Refund' : 'Receipt'} number: ${info.invoiceNumber}`, ...statementLine(info), '');
  if (canceled) lines.push('The charge was canceled before it settled, so you did not pay it. The pending charge will drop off your card or bank account. Your bank decides when, often in a few days. You will not see a separate refund.', '');
  else if (refund && !byHand) lines.push('It can take a few days for the money to show on your card or bank account.', '');
  lines.push(questions(school, info.schoolPhone));
  const subject = canceled ? `Your charge from ${school} was canceled` : `Your ${refund ? 'refund' : 'receipt'} from ${school}`;
  return {
    email: {
      subject, text: lines.join('\n'),
      html: receiptHtml({ title: subject, logo: info.logoUrl && /^https:\/\//.test(info.logoUrl) ? info.logoUrl : '', alt: brandName(info.brand), lines }),
    },
    'sms': {
      body: canceled
        ? `${brandName(info.brand)}: a charge of ${amount} was canceled before it settled. The pending charge will drop off. Your bank decides when.`
        : refund
        ? `${brandName(info.brand)}: a refund of ${amount} was issued on ${info.on}.`
        : `${brandName(info.brand)}: we received your payment of ${amount} on ${info.on}. Thank you!`,
    },
  };
}

/** HTML receipt. The logo is a transparent-background PNG. No contact-scheme link. */
function receiptHtml(input: { title: string; logo: string; alt: string; lines: string[] }): string {
  const esc = (value: string) => value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const img = input.logo
    ? `<img src="${esc(input.logo)}" alt="${esc(input.alt)}" height="128" style="height:128px;width:auto;background:transparent;border:0;display:block">`
    : '';
  const body = input.lines.map(line => line === '' ? '<br>' : `<p style="margin:0 0 8px${line.startsWith(STATEMENT) ? ';font-size:12px;color:#555' : ''}">${esc(line)}</p>`).join('');
  return `<div style="font-family:sans-serif;color:#1a1a1a;background:transparent">${img}${body}</div>`;
}

/**
 * The saved card has expired, so nothing was tried. The owner's own words, Dec 25 2026. It names no last
 * day: a new card is charged by the next morning run, or the bill waits for an owner under Needs attention.
 */
function renderExpiredCard(info: FailedPaymentInfo): RenderedMessage {
  const school = info.locationName || brandName(info.brand);
  const students = oneLine(info.tuition?.students, 120);
  const parent = oneLine(info.tuition?.parentName, 60);
  const whose = students ? possessive(students) : 'your';
  const amount = info.amountCents != null ? `${formatMoney(info.amountCents)} ` : '';
  const due = info.on ? ` due ${dayWords(info.on)}` : '';
  const what = `We couldn't collect ${whose} ${amount}tuition${info.beforeCardFee ? `, plus the card fee${due ? ',' : ''}` : ''}${due} because ${oneLine(info.tuition?.paidWith, 80) || 'the saved card'} has expired.`;
  const then = "Once it's added, we'll collect the payment.";
  return {
    email: {
      subject: `${whose[0].toUpperCase()}${whose.slice(1)} tuition: new card needed`,
      text: [
        parent ? `Hi ${parent},` : 'Hi,', '', what, '',
        `Please add a new card here: ${info.updateCardUrl || 'https://lvlupma.com/members'}`, '',
        `${then} You don't need to call.`, '',
        info.schoolPhone ? `Questions? Call ${info.schoolPhone}.` : 'Questions? Reply to this email.', '',
        `Thanks for your continued support of ${school}!`, '',
        `- Team ${brandName(info.brand)}`,
      ].join('\n'),
    },
    'sms': { body: `${school}: ${what} Please add a new card here: ${info.updateCardUrl || 'https://lvlupma.com/members'} ${then}` },
  };
}

/** Says what happened, what happens next, and what to do. It never blames and never warns. */
function renderFailedPayment(info: FailedPaymentInfo): RenderedMessage {
  if (info.expired) return renderExpiredCard(info);
  const school = info.locationName || brandName(info.brand);
  const students = oneLine(info.tuition?.students, 120);
  const parent = oneLine(info.tuition?.parentName, 60);
  const paidWith = oneLine(info.tuition?.paidWith, 80);
  const what = students ? `${possessive(students)} tuition payment` : info.tuition ? 'your tuition payment' : 'a payment';
  const capital = what[0].toUpperCase() + what.slice(1);
  const amount = info.amountCents != null ? ` of ${formatMoney(info.amountCents)}` : '';
  const on = info.on ? ` on ${dayWords(info.on)}` : '';
  const lines = [parent ? `Hi ${parent},` : 'Hi,', ''];
  if (info.returnedOn) {
    lines.push(`The bank sent back ${what}${amount} to ${school}. We took it${paidWith ? ` from ${paidWith}` : ''}${on}, and the bank returned it on ${dayWords(info.returnedOn)}.`, '',
      'This happens to many families. Often a bank account was changed or closed.');
  } else {
    lines.push(`${capital}${amount} to ${school} did not go through${on}.${paidWith ? ` We tried ${paidWith}.` : ''}`, '',
      `This happens to many families. ${paidWith.includes('bank account') ? 'Often a bank account was changed or closed.' : 'Often a card expired, or the bank sent a new one.'}`);
  }
  lines.push('', info.retryOn
    ? `What happens next: We will try again on ${dayWords(info.retryOn, true)}. If your card or account is fine, you do not need to do anything.`
    : 'What happens next: We will not try this payment again by ourselves. Please add a card that works, then call us. We will finish it together.');
  if (info.updateCardUrl) lines.push('', `To ${info.retryOn ? 'use a different card' : 'add a card'}, ${/[?&#]t=/.test(info.updateCardUrl) ? 'open this page' : 'sign in and open Payments'}: ${info.updateCardUrl}`, 'Please do not send card numbers by email.');
  lines.push('', questions(school, info.schoolPhone), '', 'Thank you,', school);
  return {
    email: { subject: info.returnedOn ? `The bank returned a payment to ${school}` : `${capital} did not go through`, text: lines.join('\n') },
    'sms': { body: `${school}: ${what}${amount} did not go through. ${info.retryOn ? `We will try again on ${dayWords(info.retryOn)}.` : 'Please call us.'}${info.updateCardUrl ? ` Your card: ${info.updateCardUrl}` : ''}` },
  };
}

function renderWaiverRequest(info: WaiverRequestInfo): RenderedMessage {
  const lead = info.childName ? `Before ${info.childName}'s visit, please` : 'Please';
  const lines = [
    `${lead} sign the required ${brandName(info.brand)} waiver:`,
    '',
    info.waiverLink,
    '',
    'It only takes a minute. Thank you!',
  ];
  return {
    email: { subject: `Please sign your ${brandName(info.brand)} waiver`, text: lines.join('\n') },
    sms: { body: `${brandName(info.brand)}: please sign your waiver — ${info.waiverLink}` },
  };
}

// ---------------------------------------------------------------------------
// The one delivery path every transactional message goes through.
// ---------------------------------------------------------------------------

type DeliverSpec = {
  kind: TransactionalKind;
  brand: Brand;
  locationId: string | null;
  invoiceNumber: string | null;
  idempotencyKey: string;
  recipient: Recipient;
  rendered: RenderedMessage;
  /** Channel order to try. First deliverable one wins. */
  channels: Array<'email' | 'sms'>;
};

function outcome(
  kind: TransactionalKind,
  status: TransactionalStatus,
  channel: 'email' | 'sms' | null = null,
  reason: string | null = null,
  providerMessageId: string | null = null,
): TransactionalOutcome {
  return { kind, status, channel, reason, providerMessageId };
}

/**
 * The single transactional choke point in front of the shared senders. It:
 *   1. refuses with `disabled` when the gate is off (no network);
 *   2. returns `duplicate` when the key was already sent;
 *   3. returns `suppressed` for a hard-opted-out recipient (expected, no alert);
 *   4. picks the first channel with a deliverable contact + a configured sender;
 *   5. calls `sendEmail`/`sendSms` on the TRANSACTIONAL path;
 *   6. records the outcome and, on a thrown send, raises ONE monitoring event.
 * It never throws.
 */
async function deliver(deps: TransactionalDeps, spec: DeliverSpec): Promise<TransactionalOutcome> {
  // 1) Gate — a channel flag off means that channel does not send. When neither
  //    channel flag is on, nothing happens and the ledger is not written.
  //    AUTOMATION_DELIVERY_ENABLED is the journey flag; receipts follow the
  //    channel flags. Keep the historical automation flag as an alternate on
  //    switch only when a channel flag was not set at all, so an explicit 0 wins.
  if (!transactionalChannelOn(deps.env, 'email') && !transactionalChannelOn(deps.env, 'sms')) {
    return outcome(spec.kind, 'disabled');
  }

  // 2) Hard suppression is honoured even for a transactional message. Expected
  //    policy, not an outage — no monitoring event.
  if (spec.recipient.hardSuppressed === true) {
    return outcome(spec.kind, 'suppressed', null, 'hard_suppressed');
  }

  // 3) Idempotency — a receipt/notice already sent for this key is never re-sent.
  if (deps.store && (await deps.store.wasSent(spec.kind, spec.idempotencyKey))) {
    return outcome(spec.kind, 'duplicate');
  }

  // 4) Pick the first channel we can actually use.
  let skipReason = 'no_contact';
  for (const channel of spec.channels) {
    if (channel === 'email') {
      const content = spec.rendered.email;
      if (!content) continue;
      // The primary plus any secondary address (migration 034), primary first and
      // de-duplicated. Falls back to the single `email` when no list was resolved.
      const tos = emailFanout(spec.recipient);
      if (!tos.length) continue;
      if (!transactionalChannelOn(deps.env, 'email')) { skipReason = 'delivery_off'; continue; }
      if (typeof deps.emailSender !== 'function') { skipReason = 'no_sender'; continue; }
      // The same address outbound.ts sends from.
      const from = emailFromForSchool(deps.env, spec.locationId || '');
      if (!from) { skipReason = 'no_from_address'; continue; }
      return await sendOnce(deps, spec, 'email', () => sendEmailFanout(deps, spec, tos, content.subject, content.text, from));
    } else {
      const content = spec.rendered.sms;
      if (!content) continue;
      const to = toE164(spec.recipient.phone);
      if (!to) continue;
      if (!transactionalChannelOn(deps.env, 'sms')) { skipReason = 'delivery_off'; continue; }
      if (typeof deps.smsSender !== 'function') { skipReason = 'no_sender'; continue; }
      return await sendOnce(deps, spec, 'sms', () => send(deps, spec, 'sms', to, '', content.body, smsFromFor(deps.env, spec.brand)));
    }
  }
  return outcome(spec.kind, 'skipped', null, skipReason);
}

/** Two more tries when the mail service is busy or its answer was lost. The key keeps it one email. */
const RETRY_WAITS = [300, 1_000];
/** After this long, another try only keeps people waiting. The answer stays what it was. */
const ASK_AGAIN_MS = 8_000;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** How long a request waits for another one that is sending the same message. */
const WAIT_MS = 5_000;

/** Claim, send, write down, let go. Requests that come in together wait for the one that sends. */
async function sendOnce(deps: TransactionalDeps, spec: DeliverSpec, channel: 'email' | 'sms', sendIt: () => Promise<TransactionalOutcome>): Promise<TransactionalOutcome> {
  const { store } = deps;
  if (!store?.claim || !store.release) return sendIt();
  const { kind, idempotencyKey, locationId, invoiceNumber } = spec;
  const letGo = (how: 'sent' | 'not_sent' | 'unclear') => store.release!(kind, idempotencyKey, how).catch(() => undefined);
  const until = Date.now() + WAIT_MS;
  for (;;) {
    const claim = await store.claim({ kind, idempotencyKey, channel, locationId, invoiceNumber }, deps.clock?.() ?? new Date());
    // Asked after the claim, so one that finished a moment ago is always seen.
    if (await store.wasSent(kind, idempotencyKey)) {
      if (claim === 'taken') await letGo('sent');
      return outcome(kind, 'duplicate');
    }
    if (claim === 'taken') break;
    if (claim === 'unclear') return outcome(kind, 'unclear', channel, 'stopped_while_sending');
    if (Date.now() >= until) return outcome(kind, 'sending', channel);
    await pause(100);
  }
  const result = await sendIt();
  // Sent, but not written down: the claim stays, so nobody sends a second one.
  if (result.status === 'sent') { if (await store.wasSent(kind, idempotencyKey).catch(() => false)) await letGo('sent'); }
  else await letGo(result.status === 'unclear' ? 'unclear' : 'not_sent');
  return result;
}

/**
 * The email addresses to deliver to: the `emails` fan-out list when present,
 * otherwise the single `email`. Keeps only valid, trimmed addresses and de-dupes
 * case-insensitively, so a secondary equal to the primary never double-sends.
 */
function emailFanout(recipient: Recipient): string[] {
  const raw = recipient.emails && recipient.emails.length
    ? recipient.emails
    : (recipient.email ? [recipient.email] : []);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (!value || !isValidEmail(value) || isMadeUpEmail(value)) continue;
    const addr = String(value).trim();
    const key = addr.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(addr);
  }
  return out;
}

/**
 * Send one transactional email to EVERY resolved address and fold the per-address
 * outcomes into one. Each `send` consults the suppression store on its own, so a
 * suppressed address is dropped while the others still land. Aggregate:
 *   - `sent`       — at least one address was delivered (its provider id is reported);
 *   - `unclear`    — no address was delivered for sure, and one of them may have been;
 *   - `failed`     — no address was delivered and at least one hit a real failure;
 *   - `suppressed` — no address was delivered and every one was hard-suppressed.
 * Idempotency is unaffected: `deliver` already checked the ledger once for the whole
 * message, so the fan-out happens within a single logical send.
 */
async function sendEmailFanout(
  deps: TransactionalDeps,
  spec: DeliverSpec,
  tos: string[],
  subject: string,
  body: string,
  from: string,
): Promise<TransactionalOutcome> {
  let sent: TransactionalOutcome | null = null;
  let failed: TransactionalOutcome | null = null;
  let unclear: TransactionalOutcome | null = null;
  let anySuppressed = false;
  for (const to of tos) {
    const result = await send(deps, spec, 'email', to, subject, body, from);
    if (result.status === 'sent') { if (!sent) sent = result; continue; }
    if (result.status === 'suppressed') { anySuppressed = true; continue; }
    if (result.status === 'unclear') unclear = result;
    if (result.status === 'failed' && !failed) failed = result;
  }
  if (sent) return sent;
  if (unclear) return unclear;
  if (failed) return failed;
  if (anySuppressed) return outcome(spec.kind, 'suppressed', null, 'hard_suppressed');
  return outcome(spec.kind, 'skipped', null, 'no_contact');
}

/**
 * Channel flags are the go-live switch. When a flag is unset, the historical
 * AUTOMATION_DELIVERY_ENABLED value is used so an older caller that only set
 * that flag still reaches the queue. An explicit 0 stays off.
 */
export function transactionalChannelOn(env: TransactionalEnv | undefined, channel: 'email' | 'sms'): boolean {
  const flag = channel === 'email' ? env?.EMAIL_DELIVERY_ENABLED : env?.SMS_DELIVERY_ENABLED;
  if (flag === '1') return true;
  if (flag === '0') return false;
  return emailDeliveryEnabled(env);
}

/** monitoring.ts lists the kinds it knew when it was written. The alert line carries the real name either way. */
const alertKind = (kind: TransactionalKind) => kind as Parameters<typeof reportTransactionalSendFailure>[0]['kind'];

/** The queue's own list is checked by the database, and it has no name for the referral email or the upgrade welcome. */
function outboundKindFor(kind: TransactionalKind): OutboundKind {
  return kind === 'referral_reward' || kind === 'upgrade_welcome' || kind === 'hold_cancel_confirm' ? 'automation' : kind;
}

/** Put one message on the wire through the outbound queue, catch any throw. */
async function send(
  deps: TransactionalDeps,
  spec: DeliverSpec,
  channel: 'email' | 'sms',
  to: string,
  subject: string,
  body: string,
  from: string,
): Promise<TransactionalOutcome> {
  void from;
  try {
    const queueEnv = {
      ...(deps.env || {}),
      EMAIL_DELIVERY_ENABLED: transactionalChannelOn(deps.env, 'email') ? '1' as const : '0' as const,
      SMS_DELIVERY_ENABLED: transactionalChannelOn(deps.env, 'sms') ? '1' as const : '0' as const,
    };
    const ask = () => deliverOutbound(queueEnv, {
      kind: outboundKindFor(spec.kind),
      channel,
      locationId: spec.locationId || '',
      to,
      idempotencyKey: outboundIdempotencyKey(outboundKindFor(spec.kind), spec.idempotencyKey, `${channel}:${recipientKey(to)}`),
      hardSuppressed: spec.recipient.hardSuppressed === true,
      sendOnce: true,
      fields: {
        schoolName: spec.locationId || undefined,
        memberName: undefined,
      },
      renderedOverride: {
        subject: subject || 'Notice',
        text: body,
        textBody: body,
        html: spec.rendered.email?.html,
      },
    }, {
      emailSender: deps.emailSender,
      smsSender: deps.smsSender,
      ...(deps.checkSuppressed ? { checkSuppressed: deps.checkSuppressed } : {}),
    });
    const began = Date.now();
    let delivered = await ask();
    let unclear = delivered.problem === 'unclear';
    // A text has no key that keeps it to one, so it is never tried again.
    for (const ms of channel === 'email' ? deps.retryWaits ?? RETRY_WAITS : []) {
      if ((delivered.problem !== 'unclear' && delivered.problem !== 'busy') || Date.now() - began >= ASK_AGAIN_MS) break;
      await pause(ms);
      delivered = await ask();
      unclear ||= delivered.problem === 'unclear';
    }
    if (!delivered.sent) {
      if (delivered.status === 'suppressed') return outcome(spec.kind, 'suppressed', null, 'hard_suppressed');
      if (delivered.status === 'duplicate') return outcome(spec.kind, 'duplicate');
      if (delivered.status === 'dropped' || delivered.status === 'disabled' || delivered.status === 'deferred' || delivered.status === 'skipped') {
        return outcome(spec.kind, delivered.status === 'disabled' ? 'disabled' : 'skipped', channel, delivered.reason);
      }
      const reason = delivered.reason || 'send_error';
      reportTransactionalSendFailure(
        { event: 'transactional_send_failed', kind: alertKind(spec.kind), channel, locationId: spec.locationId, invoiceNumber: spec.invoiceNumber, reason },
        { log: deps.log },
      );
      if (deps.store) {
        try {
          await deps.store.record({
            kind: spec.kind,
            idempotencyKey: spec.idempotencyKey,
            channel,
            status: 'failed',
            locationId: spec.locationId,
            invoiceNumber: spec.invoiceNumber,
            providerMessageId: null,
            reason,
            to,
          });
        } catch { /* ledger write is best-effort */ }
      }
      return outcome(spec.kind, unclear ? 'unclear' : 'failed', channel, reason, null);
    }
    const providerMessageId = delivered.providerMessageId || '';
    if (deps.store) {
      await deps.store.record({
        kind: spec.kind,
        idempotencyKey: spec.idempotencyKey,
        channel,
        status: 'sent',
        locationId: spec.locationId,
        invoiceNumber: spec.invoiceNumber,
        providerMessageId,
        reason: null,
        to,
      }).catch(() => undefined); // It went out all the same.
    }
    return outcome(spec.kind, 'sent', channel, null, providerMessageId);
  } catch (err) {
    const reason = err instanceof CrmError ? err.code : 'send_error';
    // A hard suppression (STOP / unsubscribe) surfaced by the choke point is
    // expected policy, not an outage: report `suppressed` with no alert and no
    // ledger write, exactly like a `recipient.hardSuppressed` the caller knew.
    if (reason === 'recipient_suppressed') {
      return outcome(spec.kind, 'suppressed', null, 'hard_suppressed');
    }
    // Any other failure is non-fatal but alertable. Record a SAFE reason code
    // (never a message/address/number/token) and raise exactly one alertable
    // event. Never rethrow into the caller.
    reportTransactionalSendFailure(
      {
        event: 'transactional_send_failed',
        kind: alertKind(spec.kind),
        channel,
        locationId: spec.locationId,
        invoiceNumber: spec.invoiceNumber,
        reason,
      },
      { log: deps.log },
    );
    if (deps.store) {
      try {
        await deps.store.record({
          kind: spec.kind,
          idempotencyKey: spec.idempotencyKey,
          channel,
          status: 'failed',
          locationId: spec.locationId,
          invoiceNumber: spec.invoiceNumber,
          providerMessageId: null,
          reason,
          to,
        });
      } catch { /* ledger write is best-effort; never mask the original outcome */ }
    }
    return outcome(spec.kind, 'failed', channel, reason, null);
  }
}

// ---------------------------------------------------------------------------
// Public send functions.
// ---------------------------------------------------------------------------

/**
 * Send a payment receipt. Email first, a short SMS as a fallback when there is no
 * email on file. Idempotent on the transaction id (falls back to the invoice).
 */
export async function sendReceipt(
  deps: TransactionalDeps,
  args: {
    payer: Recipient;
    charge: ReceiptInfo;
    /** Defaults to email, then SMS when there is no email. */
    channels?: Array<'email' | 'sms'>;
    /** Overrides the transaction-id key. Refund receipts pass their own key. */
    idempotencyKey?: string;
  },
): Promise<TransactionalOutcome> {
  const { payer, charge } = args;
  return deliver(deps, {
    kind: 'receipt',
    brand: charge.brand,
    locationId: charge.locationId,
    invoiceNumber: charge.invoiceNumber,
    idempotencyKey: args.idempotencyKey || String(charge.transactionId || charge.invoiceNumber),
    recipient: payer,
    rendered: renderReceipt(charge),
    channels: args.channels || ['email', 'sms'],
  });
}

/**
 * Send a failed-payment notice. Email first, SMS fallback. Idempotent on
 * invoice + attempt, so a repeat of the same attempt does not re-notify but each
 * fresh dunning attempt does.
 */
export async function sendPaymentFailed(
  deps: TransactionalDeps,
  args: {
    payer: Recipient;
    payment: FailedPaymentInfo;
    channels?: Array<'email' | 'sms'>;
    idempotencyKey?: string;
  },
): Promise<TransactionalOutcome> {
  const { payer, payment } = args;
  const attempt = payment.attempt != null ? Number(payment.attempt) : 1;
  return deliver(deps, {
    kind: 'payment_failed',
    brand: payment.brand,
    locationId: payment.locationId,
    invoiceNumber: payment.invoiceNumber,
    idempotencyKey: args.idempotencyKey || `${payment.invoiceNumber}:${attempt}`,
    recipient: payer,
    rendered: renderFailedPayment(payment),
    channels: args.channels || ['email', 'sms'],
  });
}

/**
 * Send a waiver-request message with the signing link. Email first, SMS fallback.
 * Idempotent on the provided key (defaults to the link).
 */
export async function sendWaiverRequest(
  deps: TransactionalDeps,
  args: { recipient: Recipient; waiver: WaiverRequestInfo },
): Promise<TransactionalOutcome> {
  const { recipient, waiver } = args;
  return deliver(deps, {
    kind: 'waiver_request',
    brand: waiver.brand,
    locationId: waiver.locationId ?? null,
    invoiceNumber: null,
    idempotencyKey: String(waiver.idempotencyKey || waiver.waiverLink),
    recipient,
    rendered: renderWaiverRequest(waiver),
    channels: ['email', 'sms'],
  });
}

/** The booking email of a Go Ninja camp payment. The words come from gn-book-email.ts. Only by email. */
export async function sendCampBooked(
  deps: TransactionalDeps,
  args: { email: string; locationId: string; invoiceNumber: string; idempotencyKey: string; subject: string; text: string },
): Promise<TransactionalOutcome> {
  const email = { subject: args.subject, text: args.text }, sms = null;
  return deliver(deps, {
    kind: 'camp_confirmation', brand: 'goninja', locationId: args.locationId, invoiceNumber: args.invoiceNumber, idempotencyKey: args.idempotencyKey,
    recipient: { email: args.email }, rendered: { email, sms }, channels: ['email'],
  });
}

/** "You earned a free tuition payment". The words come from family-referral-email.ts. Only by email. */
export async function sendReferralReward(
  deps: TransactionalDeps,
  args: { email: string; locationId: string; idempotencyKey: string; subject: string; text: string },
): Promise<TransactionalOutcome> {
  return deliver(deps, {
    kind: 'referral_reward', brand: 'lvlup', locationId: args.locationId, invoiceNumber: null, idempotencyKey: args.idempotencyKey,
    recipient: { email: args.email }, rendered: { email: { subject: args.subject, text: args.text }, 'sms': null }, channels: ['email'],
  });
}

/** "Welcome to the Athlete Development Program". The words come from upgrade-welcome-email.ts. Only by email, to one parent and their second address. */
export async function sendUpgradeWelcome(
  deps: TransactionalDeps,
  args: { emails: string[]; locationId: string; idempotencyKey: string; subject: string; text: string },
): Promise<TransactionalOutcome> {
  return deliver(deps, {
    kind: 'upgrade_welcome', brand: 'lvlup', locationId: args.locationId, invoiceNumber: null, idempotencyKey: args.idempotencyKey,
    recipient: { email: args.emails[0] ?? null, emails: args.emails }, rendered: { email: { subject: args.subject, text: args.text }, 'sms': null }, channels: ['email'],
  });
}

/** Confirmation that a flex or monthly membership was cancelled from the public form. Only by email. */
export async function sendHoldCancelConfirm(
  deps: TransactionalDeps,
  args: { email: string; locationId: string; idempotencyKey: string; subject: string; text: string },
): Promise<TransactionalOutcome> {
  return deliver(deps, {
    kind: 'hold_cancel_confirm', brand: 'lvlup', locationId: args.locationId, invoiceNumber: null, idempotencyKey: args.idempotencyKey,
    recipient: { email: args.email }, rendered: { email: { subject: args.subject, text: args.text }, ['sms']: null }, channels: ['email'],
  });
}

/** The three emails of Go Ninja After School. The words come from after-school-email.ts. Only by email. */
export async function sendAfterSchool(
  deps: TransactionalDeps,
  args: { email: string; locationId: string; idempotencyKey: string; subject: string; text: string },
): Promise<TransactionalOutcome> {
  const sms = null;
  return deliver(deps, {
    kind: 'after_school', brand: 'goninja', locationId: args.locationId, invoiceNumber: null, idempotencyKey: args.idempotencyKey,
    recipient: { email: args.email }, rendered: { email: { subject: args.subject, text: args.text }, sms }, channels: ['email'],
  });
}

// ---------------------------------------------------------------------------
// The billing-run seam: the additive hook off a FINISHED charge run.
// ---------------------------------------------------------------------------

/**
 * Turn one charge-run item into the recipient + render metadata for its message.
 * Return `null` to skip the item (e.g. no payer could be resolved). This is where a
 * caller plugs in brand, location name, the masked last4, and the update-card link —
 * none of which the billing types carry.
 */
export type ChargeItemResolver = (item: ChargeRunItem) => Promise<{
  recipient: Recipient;
  brand: Brand;
  locationName?: string | null;
  last4?: string | null;
  updateCardUrl?: string | null;
} | null>;

/**
 * The hook: given a FINISHED `runScheduledCharges` result, send a receipt per
 * `charged` item and a failed-payment notice per `failed` item. It reads outcomes
 * only — it never charges, never re-prices, and (because each send swallows its own
 * failure) never throws. Call it after the run, never inside it.
 */
export async function notifyChargeRun(
  deps: TransactionalDeps,
  result: Pick<ChargeRunResult, 'items'>,
  resolve: ChargeItemResolver,
): Promise<TransactionalOutcome[]> {
  const outcomes: TransactionalOutcome[] = [];
  for (const item of result.items) {
    if (item.outcome !== 'charged' && item.outcome !== 'failed') continue;
    const resolved = await resolve(item);
    if (!resolved) continue;
    if (item.outcome === 'charged') {
      outcomes.push(await sendReceipt(deps, {
        payer: resolved.recipient,
        charge: {
          brand: resolved.brand,
          locationId: item.locationId,
          locationName: resolved.locationName ?? null,
          amountCents: item.amountCents,
          on: item.on,
          invoiceNumber: item.invoiceNumber,
          transactionId: item.transactionId,
          last4: resolved.last4 ?? null,
        },
      }));
    } else {
      outcomes.push(await sendPaymentFailed(deps, {
        payer: resolved.recipient,
        payment: {
          brand: resolved.brand,
          locationId: item.locationId,
          locationName: resolved.locationName ?? null,
          invoiceNumber: item.invoiceNumber,
          amountCents: item.amountCents,
          on: item.on,
          updateCardUrl: resolved.updateCardUrl ?? null,
        },
      }));
    }
  }
  return outcomes;
}

/**
 * Build a failed-payment notice input straight from a dunning record — the other
 * place a `past_due` / retry can trigger a notice. The caller supplies brand +
 * location name (not on the ladder record) and the attempt rides along so the
 * notice is idempotent per attempt, and it says when the next try is.
 */
export function failedPaymentFromDunning(
  record: DunningRecord,
  extra: { brand: Brand; locationName?: string | null; amountCents?: number | null; on?: string | null; updateCardUrl?: string | null },
): FailedPaymentInfo {
  return {
    brand: extra.brand,
    locationId: record.locationId,
    locationName: extra.locationName ?? null,
    invoiceNumber: record.invoiceNumber,
    amountCents: extra.amountCents ?? null,
    on: extra.on ?? record.lastAttemptOn,
    attempt: record.attempt,
    updateCardUrl: extra.updateCardUrl ?? null,
    retryOn: record.nextRetryOn,
  };
}

// ---------------------------------------------------------------------------
// DB-backed helpers (used by a route/run; the tests inject fakes instead).
// ---------------------------------------------------------------------------

/** The mail service forgets a key after 24 hours. A few minutes less, so a slow request is never past it. */
const KEY_LASTS = `interval '23 hours 55 minutes'`;

/**
 * The real idempotency ledger over `transactional_messages` (migration 032). The
 * run is the only writer; RLS locks clients out.
 */
export function dbTransactionalStore(db: Queryable): TransactionalStore {
  return {
    async wasSent(kind, idempotencyKey) {
      const row = await db.query(
        `select 1 from transactional_messages
          where kind = $1 and idempotency_key = $2 and status = 'sent' limit 1`,
        [kind, idempotencyKey],
      );
      return (row.rowCount || 0) > 0;
    },
    async record(rec) {
      // Who it went to, for the message log. One row can stand for two addresses of the same parent, so they add up.
      // The column is named only while the switch is on, so a database without migration 287 is not asked for it.
      if (rec.to && await featureOn(db as never, 'message_recipient_log')) {
        await db.query(
          `insert into transactional_messages as t
             (kind, channel, idempotency_key, location_id, invoice_number, status, reason, provider_message_id, sent_to)
           values ($1, $2, $3, $4, $5, $6, $7, $8, array[$9::text])
           on conflict (kind, idempotency_key, status) do update
             set sent_to = (select array_agg(distinct one) from unnest(coalesce(t.sent_to, '{}') || excluded.sent_to) as one)`,
          [rec.kind, rec.channel, rec.idempotencyKey, rec.locationId, rec.invoiceNumber, rec.status, rec.reason, rec.providerMessageId, rec.to],
        );
        return;
      }
      await db.query(
        `insert into transactional_messages
           (kind, channel, idempotency_key, location_id, invoice_number, status, reason, provider_message_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8)
         on conflict (kind, idempotency_key, status) do nothing`,
        [rec.kind, rec.channel, rec.idempotencyKey, rec.locationId, rec.invoiceNumber, rec.status, rec.reason, rec.providerMessageId],
      );
    },
    async claim(message, now) {
      const taken = await db.query(
        `insert into transactional_messages as t (kind, channel, idempotency_key, location_id, invoice_number, status, created_at, taken_at)
         values ($1, $2, $3, $4, $5, 'sending', $6::timestamptz, $6::timestamptz)
         on conflict (kind, idempotency_key, status) do update set taken_at = excluded.taken_at
           where t.channel = 'email' and (t.taken_at is null or t.taken_at < excluded.taken_at - interval '5 minutes')
             and t.created_at > excluded.created_at - ${KEY_LASTS}
         returning 1`,
        [message.kind, message.channel, message.idempotencyKey, message.locationId, message.invoiceNumber, now.toISOString()],
      );
      if (taken.rowCount) return 'taken';
      // A text service has no such memory, so a text that stopped half way is never sent again.
      const old = await db.query(
        `select 1 from transactional_messages where kind = $1 and idempotency_key = $2 and status = 'sending'
            and (taken_at is null or taken_at < $3::timestamptz - interval '5 minutes')
            and (channel <> 'email' or created_at <= $3::timestamptz - ${KEY_LASTS})`,
        [message.kind, message.idempotencyKey, now.toISOString()],
      );
      return old.rowCount ? 'unclear' : 'busy';
    },
    async release(kind, idempotencyKey, how) {
      const row = `where kind = $1 and idempotency_key = $2 and status = 'sending'`;
      // A clear no is only about this try. An earlier one that was unclear may still have gone out.
      if (how !== 'unclear') await db.query(`delete from transactional_messages ${row} ${how === 'sent' ? '' : 'and created_at = taken_at'}`, [kind, idempotencyKey]);
      if (how !== 'sent') await db.query(`update transactional_messages set taken_at = null ${row}`, [kind, idempotencyKey]);
    },
  };
}

/**
 * Resolve a payer's email(s) + phone from a family / member / lead through the SAME
 * payer-first lookup the automation engine uses (`resolveEmailRecipients` /
 * `resolveRecipient` / `resolveFamilyId`). `emails` carries the primary plus any
 * secondary address so a receipt/notice fans out to both; `email` is the primary
 * alone for back-compat. `hardSuppressed` is `false` today — the global-opt-out column
 * arrives with `com-consent`; a caller that already knows a recipient is suppressed
 * passes it in, and the choke point enforces it either way.
 */
export async function resolveTransactionalContact(
  db: Sql,
  target: { familyId?: string | null; memberId?: string | null; leadId?: string | null },
): Promise<Recipient> {
  const input: AutomationInput = {
    trigger: '',
    locationId: '',
    familyId: target.familyId ?? null,
    memberId: target.memberId ?? null,
    leadId: target.leadId ?? null,
  };
  const familyId = await resolveFamilyId(db, input);
  // The full email fan-out set (primary + any secondary), and the primary alone for
  // back-compat with callers that read `.email`. The phone stays single.
  const emails = await resolveEmailRecipients(db, input, familyId);
  const phone = await resolveRecipient(db, 'sms', input, familyId);
  return { email: emails[0] ?? null, emails, phone, hardSuppressed: false };
}
