/**
 * GymDesk staging import. Parses export text. Writes only through the caller.
 * Tests pass fixture files. This module does not open a network connection.
 */
import {
  CUTOVER_ON,
  applyDraftWeekday,
  cadenceForPlan,
  importedNextBillOn,
  isGoNinjaAfterschool,
  merchantAccountFor,
  parseBillingFrequency,
  type DraftWeekdayConfig,
  type RecurringCadence,
  BillingFrequencyError,
} from './billing.ts';
import { locationIdFromName, matchCimProfiles, type CimProfile } from './gymdesk.ts';
import type { GuardianRow, EmergencyContactRow, BillingScheduleRow, AccountBalanceRow, CheckinRow, RankHistoryRow, ExportRejection } from './gymdesk-export.ts';
import { findCardPayload } from './charge-gate.ts';
import { asDay } from './dates.ts';
import { canceledStudent } from './gymdesk-canceled.ts';
import { plansToPick } from './plan-pick.ts';
import { planCimLinks, type CimLinkState, type CimUnlinkedReason, type CimProfileRejection } from './payment-link.ts';
import { resolveRank, programByCode, rankById, type RankDef } from './ranks.ts';
import type { RankLabelMap } from './gymdesk-rank-map.ts';

export type Db = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
};

export type StagingMember = {
  memberId: string;
  firstName: string;
  lastName: string;
  status: string;
  joined: string | null;
  rank: string;
  email: string;
  locationId: string;
  plan: string;
  amountCents: number;
  /** GymDesk next payment date from `next_payment_date` or `next_bill_on`. */
  nextBillOn: string | null;
  paidThroughOn: string | null;
  prepaid: boolean;
  discountBps: number;
  discountBlank: boolean;
  billingCadence: RecurringCadence | null;
  /**
   * Scheduled date of the last tuition draft.
   * This is the date that draft was supposed to run. A card charge date, a
   * settlement date, and GymDesk's any-purchase Last Payment are different
   * columns and are not read into this field.
   */
  lastPaidOn: string | null;
  manualPayment: boolean;
  /**
   * GymDesk `card_on_file`. Yes is a method on file for a card row and a bank
   * row. No or blank is not.
   */
  cardOnFile: boolean;
  /** `card` or `bank` for an auto-draft. Null for manual payers and roster rows. */
  autopayMethod: 'card' | 'bank' | null;
  /**
   * Method on file from the export. True for a card or bank row only when
   * `card_on_file` is yes and no explicit no-method flag is set. A stored
   * bank profile is not this flag; the billing gate reads that profile later.
   */
  paymentMethodOnFile: boolean;
  /** Explicit export flag. `card_on_file` of `no` also leaves the method off file. */
  noPaymentMethod: boolean;
  firebaseFamilyId: string | null;
  firebaseFamilyScheme: string;
  firebaseStudentKey: string;
  phone?: string;
  email2?: string;
  phone2?: string;
  guardianFirst?: string;
  guardianLast?: string;
  dateOfBirth?: string | null;
  checkinCode?: string;
  restrictions?: string;
  addressLine?: string;
  city?: string;
  region?: string;
  postal?: string;
  beltSize?: string;
  frozenOpen?: boolean;
  subscriptionId?: string;
  anchorDay?: number | null;
  explicitNextBillOn?: string | null;
  explicitAnchorOn?: string | null;
  rate2027Cents?: number | null;
  rateSource?: string;
  rateEffectiveOn?: string | null;
  zeroAmount?: boolean;
};

export type StagingRejection = {
  row: number;
  memberId: string;
  reason: 'blank_member_id' | 'unknown_frequency' | 'missing_frequency' | 'missing_name' | 'member_not_on_roster' | 'bad_discount' | 'missing_bill_date' | 'missing_payment_method' | 'unknown_payment_method';
  message: string;
  location: string;
  plan: string;
  email: string;
};

/**
 * GymDesk's recurring export calls this column `payment_method_type`
 * ("Payment Method Type"). A billable row with none of these headers is
 * rejected. It is not saved as a card payer.
 */
const PAYMENT_METHOD_COLUMNS = [
  'payment_method_type',
  'payment method type',
  'pay_method_type',
  'pay method type',
  'payment_method',
  'pay_method',
  'payment method',
];

const FREQUENCY_COLUMNS = ['billing_frequency', 'frequency', 'billing frequency'];

/** A membership column makes the row billable even when frequency is absent. `plan` is the roster product and is not one of these. */
const MEMBERSHIP_COLUMNS = [
  'membership',
  'membership_type',
  'membership type',
  'membership_name',
  'membership name',
  'membership_plan',
  'membership plan',
];

const CARD_PAYMENTS = new Set([
  'card',
  'credit card',
  'creditcard',
  'debit',
  'debit card',
  'debitcard',
  'cc',
  'card on file',
  'payment card',
]);

/**
 * Stored bank account / ACH via Authorize.net. GymDesk auto-drafts these.
 * `e-check` normalizes to `e check`. Plain `ach` is here, not manual.
 */
const BANK_PAYMENTS = new Set([
  'bank account',
  'bank',
  'ach',
  'echeck',
  'e check',
  'checking',
  'savings',
]);

const MANUAL_PAYMENTS = new Set([
  'manual',
  'manual payment',
  'cash',
  'check',
  'cheque',
  'ach manual',
  'manual ach',
  'invoice',
  'non card',
  'noncard',
  'comp',
  'offline',
]);

/** Normalized labels GymDesk drafts by itself (stored card or bank). Never cash or a paper check. */
export const STORED_METHOD_LABELS: string[] = [...CARD_PAYMENTS, ...BANK_PAYMENTS];

export type PaymentMethodKind = 'card' | 'bank' | 'manual' | 'blank' | 'unknown';
export type AutopayMethod = 'card' | 'bank';

const MEMBER_ID_COLUMNS = ['member_id', 'gymdesk_member_id', 'gymdesk member id', 'member id'];

/**
 * A real "no method" answer besides `card_on_file`. `card_on_file` of no or
 * blank is read on its own and stores `payment_method_on_file` false.
 */
const METHOD_ON_FILE_COLUMNS = [
  'payment_method_on_file',
  'payment method on file',
  'method_on_file',
  'method on file',
  'has_payment_method',
  'has payment method',
];
const NO_METHOD_FLAG_COLUMNS = [
  'no_payment_method',
  'no payment method',
  'no_method',
  'no method',
];

export type StagingVisitor = {
  memberId: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  joined: string | null;
  status: string;
  locationId: string;
  notes: string;
};

export type StagingHold = { memberId: string; startOn: string; endOn: string; reason: string };
export type StagingWaiver = { memberId: string; version: string; signedOn: string };

function parseCsv(text: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { cur += '"'; i++; }
        else quoted = false;
      } else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
    else if (c !== '\r') cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows.filter(r => r.some(cell => cell.trim()));
}

function headerIndex(header: string[], name: string) {
  return header.indexOf(name);
}

function cell(row: string[], header: string[], name: string) {
  const index = headerIndex(header, name);
  return index < 0 ? '' : (row[index] || '').trim();
}

/** Notes cell as one string. Internal blank lines stay. A blank cell is empty. */
function profileNoteCell(row: string[], header: string[]): string {
  for (const name of ['notes', 'note']) {
    if (!header.includes(name)) continue;
    const index = headerIndex(header, name);
    const value = index < 0 ? '' : String(row[index] || '');
    if (!value.trim()) continue;
    return value.length > 4000 ? value.slice(0, 4000) : value;
  }
  return '';
}

function pick(row: string[], header: string[], names: string[]) {
  for (const name of names) {
    if (header.includes(name)) return { present: true, value: cell(row, header, name) };
  }
  return { present: false, value: '' };
}

function parseIsoDate(raw: string): string | null {
  if (!raw) return null;
  const us = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (us) return `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  return null;
}

/**
 * `last_paid_on` is the scheduled date of the last tuition draft.
 * Do not map GymDesk's any-purchase Last Payment, a charge date, or a settlement date onto it.
 */
const LAST_PAID_COLUMNS = ['last_paid_on', 'last_paid', 'last_payment_on', 'last paid on'];

/** GymDesk's next tuition payment date. The first header with a readable date wins. */
const NEXT_PAYMENT_COLUMNS = [
  'next_payment_date',
  'next_bill_on',
  'next payment date',
  'next bill date',
  'next_bill_date',
];

function readScheduleDate(row: string[], header: string[], names: string[]): { seen: boolean; raw: string; iso: string | null } {
  let seen = false;
  let raw = '';
  for (const name of names) {
    if (!header.includes(name)) continue;
    seen = true;
    const value = cell(row, header, name);
    if (!value) continue;
    const iso = parseIsoDate(value);
    if (iso) return { seen: true, raw: value, iso };
    if (!raw) raw = value;
  }
  return { seen, raw, iso: null };
}

function missingBillDateMessage(rowNumber: number, lastPaid: { raw: string; iso: string | null }, nextPayment: { raw: string; iso: string | null }): string {
  const parts = [
    `Row ${rowNumber} has a billing frequency but no scheduled last-paid date and no next payment date.`,
    'last_paid_on must be the scheduled date of the last tuition draft (the date that draft was supposed to run).',
    'A charge date, a settlement date, and an any-purchase Last Payment are not that column.',
    'Otherwise provide next_payment_date or next_bill_on.',
    'The join date is not used as the billing anchor.',
  ];
  if (lastPaid.raw && !lastPaid.iso) parts.push(`last_paid_on "${lastPaid.raw}" is not a date.`);
  if (nextPayment.raw && !nextPayment.iso) parts.push(`The next payment date "${nextPayment.raw}" is not a date.`);
  return parts.join(' ');
}

/** Lowercase, and treat `_` and `-` as spaces, so `ACH-manual` and `Manual` compare equal to the lists. */
export function normalizePaymentMethod(raw: string): string {
  return raw.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
}

export function classifyPaymentMethod(raw: string): PaymentMethodKind {
  const key = normalizePaymentMethod(raw);
  if (!key) return 'blank';
  if (CARD_PAYMENTS.has(key)) return 'card';
  if (MANUAL_PAYMENTS.has(key)) return 'manual';
  if (BANK_PAYMENTS.has(key)) return 'bank';
  return 'unknown';
}

export function isManualPayment(raw: string): boolean {
  return classifyPaymentMethod(raw) === 'manual';
}

/** Card, bank, or manual from a GymDesk payment-method label. Blank is not a guess. */
export function payMethodFromExport(raw: string): { known: boolean; manual: boolean; autopay: AutopayMethod | null } {
  const kind = classifyPaymentMethod(raw);
  if (kind === 'manual') return { known: true, manual: true, autopay: null };
  if (kind === 'card') return { known: true, manual: false, autopay: 'card' };
  if (kind === 'bank') return { known: true, manual: false, autopay: 'bank' };
  return { known: false, manual: false, autopay: null };
}

/**
 * Memberships the billing export left without an autopay method, and that are
 * not manual, take the newest confirmed saved profile at that school's merchant.
 * An expired card is not used. A profile on another merchant is not used.
 */
export async function fillAutopayFromSavedProfiles(client: Db, locationId: string): Promise<void> {
  if (!locationId) return;
  await client.query(
    `update memberships ms
        set autopay_method = (
          select pp.method_type
            from payment_profiles pp
            left join payment_profile_links ppl
              on ppl.profile_id = pp.id
             and ppl.family_id = ms.family_id
             and ppl.location_id = ms.location_id
             and ppl.merchant_location_id = pp.location_id
           where pp.link_status = 'confirmed'
             and pp.method_type in ('card', 'bank')
             and pp.payment_profile_id ~ '^[0-9]{1,12}$'
             and pp.location_id = (
               select mr.merchant_location_id from merchant_routes mr where mr.location_id = ms.location_id
             )
             and (pp.family_id = ms.family_id or ppl.id is not null)
             and (
               pp.method_type = 'bank'
               or pp.exp_year is null
               or pp.exp_month is null
               or ms.next_bill_on is null
               or pp.exp_year > extract(year from ms.next_bill_on)
               or (
                 pp.exp_year = extract(year from ms.next_bill_on)
                 and pp.exp_month >= extract(month from ms.next_bill_on)
               )
             )
           order by pp.payment_profile_id::numeric desc
           limit 1
        )
      where ms.location_id = $1
        and ms.status = 'active'
        and ms.manual_payment = false
        and ms.autopay_method is null
        -- Two payers: whose card pays is their choice, not a load's.
        and not exists (select 1 from payment_splits sp where sp.family_id = ms.family_id and (sp.ends_on is null or sp.after_end is null))
        and exists (
          select 1
            from payment_profiles pp
            left join payment_profile_links ppl
              on ppl.profile_id = pp.id
             and ppl.family_id = ms.family_id
             and ppl.location_id = ms.location_id
             and ppl.merchant_location_id = pp.location_id
           where pp.link_status = 'confirmed'
             and pp.method_type in ('card', 'bank')
             and pp.payment_profile_id ~ '^[0-9]{1,12}$'
             and pp.location_id = (
               select mr.merchant_location_id from merchant_routes mr where mr.location_id = ms.location_id
             )
             and (pp.family_id = ms.family_id or ppl.id is not null)
        )`,
    [locationId],
  );
}

function readPaymentMethod(row: string[], header: string[]): { present: boolean; value: string } {
  let present = false;
  for (const name of PAYMENT_METHOD_COLUMNS) {
    if (!header.includes(name)) continue;
    present = true;
    const value = cell(row, header, name);
    if (value) return { present: true, value };
  }
  return { present, value: '' };
}

function missingPaymentColumnMessage(rowNumber: number): string {
  return `Row ${rowNumber} is billable (the file has a frequency or membership column) but has no payment method column. GymDesk's recurring export names that column payment_method_type. The row was not imported and was not defaulted to a card.`;
}

function blankPaymentMethodMessage(rowNumber: number): string {
  return `Row ${rowNumber} has a blank payment method. The row was not imported and was not defaulted to a card.`;
}

function unknownPaymentMethodMessage(rowNumber: number, raw: string): string {
  return `Row ${rowNumber} has an unrecognized payment method "${raw.trim()}". Expected a card value (Payment Card, card, credit card), a bank auto-draft value (Bank Account, ACH, eCheck), or a manual value (Manual, cash, check, ACH-manual). The row was not imported and was not defaulted to a card.`;
}

function readMemberId(row: string[], header: string[]): string {
  for (const name of MEMBER_ID_COLUMNS) {
    const value = cell(row, header, name);
    if (value) return value;
  }
  return '';
}

/** `member_name` is the recurring-export name. `first_name` still wins when it is set. */
function readMemberName(row: string[], header: string[]): { firstName: string; lastName: string } {
  const first = cell(row, header, 'first_name') || cell(row, header, 'first name');
  const last = cell(row, header, 'last_name') || cell(row, header, 'last name');
  if (first) return { firstName: first, lastName: last };
  const combined = cell(row, header, 'member_name') || cell(row, header, 'member name');
  if (!combined) return { firstName: '', lastName: last };
  const parts = combined.split(/\s+/).filter(Boolean);
  return { firstName: parts[0] || '', lastName: parts.slice(1).join(' ') || last };
}

function rosterStatus(raw: string): { status: string; frozenOpen: boolean } {
  const value = raw.trim().toLowerCase();
  if (value === 'frozen') return { status: 'hold', frozenOpen: true };
  if (value === 'canceled') return { status: 'former', frozenOpen: false };
  return { status: value || 'active', frozenOpen: false };
}

const CONTACT_LINK = new RegExp(['t', 'e', 'l'].join('') + ':|' + ['s', 'm', 's'].join('') + ':', 'i');

function linkLike(value: string): boolean {
  return CONTACT_LINK.test(value);
}

/**
 * Verona's Restrictions or Allergies column fills medical_notes only when
 * staff have not already written one. A non-empty medical note stays.
 */
export function mergeMedicalNotes(existing: string | null | undefined, incoming: string | null | undefined): string | null {
  const current = existing == null ? '' : String(existing);
  if (current.trim()) return current;
  const next = incoming == null ? '' : String(incoming).trim();
  if (!next || next.length > 4000 || linkLike(next)) return null;
  return next;
}

function phoneE164(raw: string): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return digits;
}

function optionalContact(row: string[], header: string[]) {
  const dob = parseIsoDate(cell(row, header, 'date of birth') || cell(row, header, 'date_of_birth') || cell(row, header, 'dob'));
  return {
    phone: phoneE164(cell(row, header, 'phone')),
    email2: (cell(row, header, '2nd email') || cell(row, header, 'email_2')).toLowerCase(),
    phone2: phoneE164(cell(row, header, '2nd phone') || cell(row, header, 'phone_2')),
    guardianFirst: cell(row, header, 'guardian first name') || cell(row, header, 'guardian_first_name'),
    guardianLast: cell(row, header, 'guardian last name') || cell(row, header, 'guardian_last_name'),
    dateOfBirth: dob,
    checkinCode: cell(row, header, 'check-in code') || cell(row, header, 'checkin_code'),
    restrictions: cell(row, header, 'restrictions or allergies') || cell(row, header, 'restrictions'),
    addressLine: cell(row, header, 'address'),
    city: cell(row, header, 'city'),
    region: cell(row, header, 'state'),
    postal: cell(row, header, 'zip code') || cell(row, header, 'postal_code') || cell(row, header, 'zip'),
    beltSize: cell(row, header, 'belt size') || cell(row, header, 'belt_size'),
  };
}

function explicitNoPaymentMethod(row: string[], header: string[]): boolean {
  const negative = new Set(['0', 'no', 'n', 'false', 'none', 'no method', 'no payment method']);
  const positive = new Set(['1', 'true', 'yes', 'y']);
  for (const name of METHOD_ON_FILE_COLUMNS) {
    if (!header.includes(name)) continue;
    const value = cell(row, header, name).toLowerCase();
    if (value && negative.has(value)) return true;
  }
  for (const name of NO_METHOD_FLAG_COLUMNS) {
    if (!header.includes(name)) continue;
    const value = cell(row, header, name).toLowerCase();
    if (positive.has(value)) return true;
  }
  return false;
}

export function parseStagingImport(text: string): { members: StagingMember[]; rejected: StagingRejection[]; visitors: StagingVisitor[] } {
  if (findCardPayload(text)) throw new Error('Import rejected a card-like value');
  const rows = parseCsv(text.replace(/^\uFEFF/, ''));
  if (!rows.length) return { members: [], rejected: [], visitors: [] };
  const header = rows[0].map((h, index) => {
    const name = h.trim().toLowerCase();
    return index === 0 ? name.replace(/^\uFEFF/, '') : name;
  });
  const members: StagingMember[] = [];
  const rejected: StagingRejection[] = [];
  const visitors: StagingVisitor[] = [];
  const frequencyHeader = FREQUENCY_COLUMNS.some(name => header.includes(name));
  const paymentHeader = PAYMENT_METHOD_COLUMNS.some(name => header.includes(name));
  rows.slice(1).forEach((row, index) => {
    const rowNumber = index + 2;
    const memberId = readMemberId(row, header);
    const name = readMemberName(row, header);
    const firstName = name.firstName;
    const email = cell(row, header, 'email').toLowerCase();
    const plan = cell(row, header, 'plan') || 'Standard';
    const locationName = cell(row, header, 'location');
    if (!memberId) {
      rejected.push({
        row: rowNumber,
        memberId: '',
        reason: 'blank_member_id',
        message: `Row ${rowNumber} has a blank GymDesk member id and was not imported.`,
        location: locationName,
        plan,
        email,
      });
      return;
    }
    if (!firstName) {
      const billableFile = frequencyHeader || header.includes('member_name') || header.includes('member name');
      if (billableFile) {
        rejected.push({
          row: rowNumber,
          memberId,
          reason: 'missing_name',
          message: `Row ${rowNumber} has GymDesk member id ${memberId} and no member name. The recurring line was not imported and no billing schedule was written.`,
          location: locationName,
          plan,
          email,
        });
      }
      return;
    }
    if (!/^\d{4,12}$/.test(memberId)) throw new Error('member_id must be the numeric GymDesk id');
    const typeRaw = cell(row, header, 'type').toLowerCase();
    if (typeRaw === 'visitor') {
      visitors.push({
        memberId,
        firstName,
        lastName: name.lastName,
        email,
        phone: phoneE164(cell(row, header, 'phone')),
        joined: parseIsoDate(cell(row, header, 'joined')),
        status: 'visitor',
        locationId: locationIdFromName(locationName),
        notes: profileNoteCell(row, header),
      });
      return;
    }
    const frequency = pick(row, header, FREQUENCY_COLUMNS);
    const membership = pick(row, header, MEMBERSHIP_COLUMNS);
    const payment = readPaymentMethod(row, header);
    const manualFlag = ['1', 'true', 'yes'].includes(cell(row, header, 'manual').toLowerCase());
    const describesMembership = frequencyHeader || (membership.present && membership.value !== '');
    if (describesMembership && !paymentHeader) {
      rejected.push({
        row: rowNumber,
        memberId,
        reason: 'missing_payment_method',
        message: missingPaymentColumnMessage(rowNumber),
        location: locationName,
        plan,
        email,
      });
      return;
    }
    const paymentKind = payment.present ? classifyPaymentMethod(payment.value) : 'blank';
    if (paymentKind === 'unknown') {
      rejected.push({
        row: rowNumber,
        memberId,
        reason: 'unknown_payment_method',
        message: unknownPaymentMethodMessage(rowNumber, payment.value),
        location: locationName,
        plan,
        email,
      });
      return;
    }
    const needsPaymentValue = frequency.value !== '' || (membership.present && membership.value !== '');
    if (paymentKind === 'blank' && needsPaymentValue && paymentHeader && !manualFlag) {
      rejected.push({
        row: rowNumber,
        memberId,
        reason: 'missing_payment_method',
        message: blankPaymentMethodMessage(rowNumber),
        location: locationName,
        plan,
        email,
      });
      return;
    }
    let billingCadence: RecurringCadence | null = null;
    if (frequency.present && !frequency.value.trim()) {
      rejected.push({
        row: rowNumber,
        memberId,
        reason: 'missing_frequency',
        message: `Row ${rowNumber} for member ${memberId} has a blank billing frequency. No billing schedule was written, and the row was not stored as every 4 weeks.`,
        location: locationName,
        plan,
        email,
      });
      return;
    }
    if (frequency.present) {
      try {
        billingCadence = parseBillingFrequency(frequency.value);
      } catch (err) {
        const message = err instanceof BillingFrequencyError
          ? `Row ${rowNumber}: ${err.message}`
          : `Row ${rowNumber}: billing frequency could not be read.`;
        rejected.push({
          row: rowNumber,
          memberId,
          reason: 'unknown_frequency',
          message,
          location: locationName,
          plan,
          email,
        });
        return;
      }
    }
    const discount = pick(row, header, ['discount_bps']);
    let discountBps = 0;
    const discountBlank = !discount.present || discount.value === '';
    if (!discountBlank) {
      const parsed = Number(discount.value);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 10000) {
        rejected.push({
          row: rowNumber,
          memberId,
          reason: 'bad_discount',
          message: `Row ${rowNumber} has a discount that is not a number from 0 to 10000.`,
          location: locationName,
          plan,
          email,
        });
        return;
      }
      discountBps = Math.round(parsed);
    }
    const card = pick(row, header, ['card_on_file', 'card']);
    const noPaymentMethod = explicitNoPaymentMethod(row, header);
    const cardOnFile = ['1', 'true', 'yes', 'y'].includes(card.value.toLowerCase());
    const manualPayment = manualFlag || paymentKind === 'manual';
    const autopayMethod: AutopayMethod | null = manualPayment
      ? null
      : paymentKind === 'card'
        ? 'card'
        : paymentKind === 'bank'
          ? 'bank'
          : null;
    // Card and bank both follow card_on_file. Yes is on file. No or blank is not.
    const paymentMethodOnFile = noPaymentMethod
      ? false
      : autopayMethod === 'bank' || autopayMethod === 'card'
        ? cardOnFile
        : false;
    const amount = Number((cell(row, header, 'amount') || '0').replace(/[$,]/g, '') || 0);
    const joined = parseIsoDate(cell(row, header, 'joined'));
    const mappedStatus = rosterStatus(cell(row, header, 'status') || 'active');
    const contact = optionalContact(row, header);
    const lastPaid = readScheduleDate(row, header, LAST_PAID_COLUMNS);
    const nextPayment = readScheduleDate(row, header, NEXT_PAYMENT_COLUMNS);
    if (billingCadence && !importedNextBillOn({
      cadence: billingCadence,
      lastPaidOn: lastPaid.iso,
      nextPaymentOn: nextPayment.iso,
    })) {
      rejected.push({
        row: rowNumber,
        memberId,
        reason: 'missing_bill_date',
        message: missingBillDateMessage(rowNumber, lastPaid, nextPayment),
        location: locationName,
        plan,
        email,
      });
      return;
    }
    members.push({
      memberId,
      firstName,
      lastName: name.lastName,
      status: mappedStatus.status,
      joined,
      rank: cell(row, header, 'rank'),
      email,
      locationId: locationIdFromName(locationName),
      plan,
      amountCents: Math.round(amount * 100),
      nextBillOn: nextPayment.iso,
      paidThroughOn: cell(row, header, 'paid_through_on') || null,
      prepaid: ['1', 'true', 'yes'].includes(cell(row, header, 'prepaid').toLowerCase()),
      discountBps,
      discountBlank,
      billingCadence,
      lastPaidOn: lastPaid.iso,
      manualPayment,
      cardOnFile,
      autopayMethod,
      paymentMethodOnFile,
      noPaymentMethod,
      firebaseFamilyId: cell(row, header, 'firebase_family_id') || null,
      firebaseFamilyScheme: cell(row, header, 'firebase_family_scheme'),
      firebaseStudentKey: cell(row, header, 'firebase_student_key') || `gymdesk_${memberId}`,
      ...contact,
      frozenOpen: mappedStatus.frozenOpen,
      zeroAmount: Math.round(amount * 100) === 0 && !!billingCadence,
    });
  });
  return { members, rejected, visitors };
}

export function parseStagingMembers(text: string): StagingMember[] {
  const parsed = parseStagingImport(text);
  if (parsed.rejected.length) {
    throw new Error(parsed.rejected[0].message);
  }
  return parsed.members;
}

export type BlankMemberIdRef = {
  row: number | null;
  memberId: '';
  locationId: string;
  location: string;
  plan: string;
  email: string;
  message: string;
};

function blankId(value: string | null | undefined): boolean {
  return !String(value || '').trim();
}

/**
 * Blank GymDesk member ids are dropped from the member list and kept here.
 * The import summary and the billing-run gate both read this report.
 */
export function blankMemberIdReport(input: {
  rejected?: StagingRejection[];
  members?: Pick<StagingMember, 'memberId' | 'locationId' | 'plan' | 'email'>[];
}): { count: number; rows: BlankMemberIdRef[] } {
  const rows: BlankMemberIdRef[] = [];
  for (const rejected of input.rejected || []) {
    if (rejected.reason !== 'blank_member_id') continue;
    rows.push({
      row: rejected.row,
      memberId: '',
      locationId: locationIdFromName(rejected.location),
      location: rejected.location,
      plan: rejected.plan,
      email: rejected.email,
      message: rejected.message,
    });
  }
  for (const member of input.members || []) {
    if (!blankId(member.memberId)) continue;
    const ref: BlankMemberIdRef = {
      row: null,
      memberId: '',
      locationId: member.locationId,
      location: member.locationId,
      plan: member.plan,
      email: member.email,
      message: 'Blank GymDesk member id. The row was passed in with no GymDesk member id.',
    };
    const already = rows.some(existing =>
      existing.email === ref.email && existing.plan === ref.plan && existing.locationId === ref.locationId && existing.email !== '',
    );
    if (!already) rows.push(ref);
  }
  return { count: rows.length, rows };
}

/**
 * Next draft for one imported membership.
 * last_paid_on wins. Otherwise the GymDesk next payment date is the anchor.
 * The join date is not read.
 */
export function scheduleImportedMember(
  member: Pick<StagingMember, 'billingCadence' | 'lastPaidOn' | 'nextBillOn' | 'explicitNextBillOn' | 'anchorDay'>,
  cutover?: string,
): string | null {
  if (member.explicitNextBillOn) return member.explicitNextBillOn;
  if (!member.billingCadence) return member.nextBillOn;
  return importedNextBillOn({
    cadence: member.billingCadence,
    lastPaidOn: member.lastPaidOn,
    nextPaymentOn: member.nextBillOn,
    cutover,
    anchorDay: member.anchorDay,
  });
}

export type ScheduleFrequencyApply = {
  members: StagingMember[];
  rejected: StagingRejection[];
  blankMemberIds: number;
  blankMemberIdRows: { row: number; message: string }[];
  frequenciesApplied: number;
  secondPlans: number;
};

/**
 * Copy GymDesk billing frequency from the recurring schedule onto each membership.
 * A second plan for the same member becomes its own membership. Unknown frequencies
 * are rejected. They are not stored as every 4 weeks. A blank member id is counted.
 */
export function applyGymdeskSchedules(input: {
  members: StagingMember[];
  schedules: BillingScheduleRow[];
  scheduleRejected?: { row: number; reason: string; message: string }[];
}): ScheduleFrequencyApply {
  const members = input.members.map(member => ({ ...member }));
  const rejected: StagingRejection[] = [];
  const blankMemberIdRows: { row: number; message: string }[] = [];
  let frequenciesApplied = 0;
  let secondPlans = 0;
  for (const missed of input.scheduleRejected || []) {
    if (missed.reason !== 'missing_id') continue;
    blankMemberIdRows.push({ row: missed.row, message: missed.message });
  }
  input.schedules.forEach((schedule, index) => {
    const rowNumber = index + 2;
    const memberId = String(schedule.memberId || '').trim();
    if (!memberId) {
      blankMemberIdRows.push({
        row: rowNumber,
        message: `Row ${rowNumber} has a blank GymDesk member id and was not imported.`,
      });
      return;
    }
    let cadence: RecurringCadence;
    try {
      cadence = parseBillingFrequency(schedule.frequency);
    } catch (err) {
      const message = err instanceof BillingFrequencyError
        ? `Row ${rowNumber}: ${err.message}`
        : `Row ${rowNumber}: billing frequency could not be read.`;
      rejected.push({
        row: rowNumber,
        memberId,
        reason: 'unknown_frequency',
        message,
        location: schedule.locationName || schedule.locationId,
        plan: schedule.planName || '',
        email: '',
      });
      return;
    }
    const planName = schedule.planName || 'Standard';
    const located = members.filter(member =>
      member.memberId === memberId && (!schedule.locationId || member.locationId === schedule.locationId));
    const samePlan = located.find(member => member.plan.toLowerCase() === planName.toLowerCase());
    if (samePlan) {
      if (!samePlan.billingCadence) {
        samePlan.billingCadence = cadence;
        frequenciesApplied += 1;
      }
      if (schedule.amountCents === 0) samePlan.zeroAmount = true;
      if (!samePlan.nextBillOn && schedule.nextBillOn) samePlan.nextBillOn = schedule.nextBillOn;
      return;
    }
    const sibling = located[0] || members.find(member => member.memberId === memberId);
    if (!sibling) {
      rejected.push({
        row: rowNumber,
        memberId,
        reason: 'member_not_on_roster',
        message: `Row ${rowNumber} is a billing schedule for member ${memberId} who is not on the member roster. No billing schedule was written.`,
        location: schedule.locationName || schedule.locationId,
        plan: planName,
        email: '',
      });
      return;
    }
    const copy: StagingMember = {
      ...sibling,
      locationId: schedule.locationId || sibling.locationId,
      plan: planName,
      amountCents: schedule.amountCents,
      billingCadence: cadence,
      nextBillOn: schedule.nextBillOn,
      lastPaidOn: null,
      discountBps: schedule.discountBps == null ? 0 : schedule.discountBps,
      discountBlank: schedule.discountBps == null,
      zeroAmount: schedule.amountCents === 0,
      prepaid: false,
    };
    members.push(copy);
    secondPlans += 1;
    frequenciesApplied += 1;
  });
  return {
    members,
    rejected,
    blankMemberIds: blankMemberIdRows.length,
    blankMemberIdRows,
    frequenciesApplied,
    secondPlans,
  };
}

export function collapseFamilies(members: StagingMember[]) {
  const byEmail = new Map<string, { familyIds: Set<string>; memberIds: string[] }>();
  for (const member of members) {
    const email = member.email || `missing:${member.memberId}`;
    let group = byEmail.get(email);
    if (!group) {
      group = { familyIds: new Set(), memberIds: [] };
      byEmail.set(email, group);
    }
    if (member.firebaseFamilyId) group.familyIds.add(member.firebaseFamilyId);
    group.memberIds.push(member.memberId);
  }
  const collapsed = [...byEmail.values()].filter(group => group.familyIds.size > 1).length;
  return {
    families: byEmail.size,
    collapsed,
    childLinks: members.reduce((sum, group) => sum + 1, 0),
    groups: byEmail,
  };
}

export function parsePayments(text: string) {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const header = rows[0].map(h => h.trim().toLowerCase());
  return rows.slice(1).map(row => ({
    memberId: cell(row, header, 'member_id'),
    on: cell(row, header, 'date'),
    amountCents: Math.round(Number(cell(row, header, 'amount') || 0) * 100),
    status: (cell(row, header, 'status') || 'approved').toLowerCase(),
    locationId: locationIdFromName(cell(row, header, 'location')),
  })).filter(row => row.memberId && row.on && row.locationId);
}

function rankProgram(plan: string) {
  if (/mini/i.test(plan)) return 'mini_tiger';
  if (/go ninja/i.test(plan)) return 'goninja';
  return 'songahm';
}

function payerName(member: StagingMember): { first: string; last: string } {
  const rawFirst = (member.guardianFirst || '').trim();
  const rawLast = (member.guardianLast || '').trim();
  if (rawFirst.includes(' ') && !rawLast) {
    const parts = rawFirst.split(/\s+/).filter(Boolean);
    return { first: parts[0] || 'Guardian', last: parts.slice(1).join(' ') || member.lastName || 'Sample' };
  }
  return {
    first: rawFirst || 'Guardian',
    last: rawLast || member.lastName || 'Sample',
  };
}

const RUN_LOG_SECRET = /email|phone|name|note|rank|plan|message|address|body|ref/i;

export function redactRunSummary(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactRunSummary);
  if (!value || typeof value !== 'object') {
    if (typeof value === 'string' && (/@/.test(value) || /\d{7,}/.test(value))) return '';
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (RUN_LOG_SECRET.test(key)) continue;
    out[key] = redactRunSummary(child);
  }
  return out;
}

/**
 * True once the CRM bills this school. GymDesk's lines are being stopped there by then, so
 * a line that is missing from an export no longer means the member left.
 */
const crmBillsSchoolSql = (locationId: string) => `exists (
  select 1 from merchant_routes mr join merchant_accounts ma on ma.location_id = mr.merchant_location_id
   where mr.location_id = ${locationId} and ma.billing_start_on <= (now() at time zone 'America/Chicago')::date)`;

/** The CRM took a payment for this schedule, so it bills this member even if the school's start date is moved later. */
const crmChargedSql = (scheduleId: string) => `exists (
  select 1 from recurring_billing_items i where i.schedule_id = ${scheduleId} and (i.status in ('charged', 'split') or i.reason = 'split_paid'))`;

/** A person stopped this membership's billing here, and nothing of it is billed. GymDesk may still list the plan. */
const stoppedHereSql = (membershipId: string) => `exists (
  select 1 from imported_billing_schedules s where s.membership_id = ${membershipId}
   having bool_or(s.schedule_status = 'cancelled' and (s.crm_date_owned or s.crm_amount_owned)) and not bool_or(s.schedule_status in ('active', 'paused')))`;

/** Reads each merchant account's draft weekdays once. */
function draftWeekdayLoader(client: Db): (locationId: string) => Promise<DraftWeekdayConfig> {
  const weekdayCache = new Map<string, DraftWeekdayConfig>();
  return async locationId => {
    const empty = { card: null, bank: null };
    let merchant = '';
    try {
      merchant = merchantAccountFor(locationId).merchantLocationId;
    } catch {
      return empty;
    }
    const cached = weekdayCache.get(merchant);
    if (cached) return cached;
    const found = await client.query(
      `select method_type, weekday from merchant_draft_weekdays where merchant_location_id = $1`,
      [merchant],
    );
    const config: DraftWeekdayConfig = { card: null, bank: null };
    for (const row of found.rows) {
      const day = Number(row.weekday);
      if (!Number.isInteger(day) || day < 0 || day > 6) continue;
      if (row.method_type === 'card') config.card = day;
      if (row.method_type === 'bank') config.bank = day;
    }
    weekdayCache.set(merchant, config);
    return config;
  };
}

export async function importStaging(client: Db, input: {
  members: StagingMember[];
  profiles: CimProfile[];
  holds: StagingHold[];
  waivers: StagingWaiver[];
  rejected?: StagingRejection[];
  cutoverOn?: string;
}) {
  const located = input.members.filter(m => m.locationId && (m.status === 'active' || m.status === 'hold'));
  const collapse = collapseFamilies(located);
  // Diagnostic only. merchantCustomerId equaling a GymDesk member id is not a payment link.
  const report = matchCimProfiles(
    located.map(m => ({ memberId: m.memberId, locationId: m.locationId })),
    input.profiles,
  );
  await client.query(`select crm_private.set_actor('import', '', '')`);
  const weekdaysFor = draftWeekdayLoader(client);
  const familyByEmail = new Map<string, string>();
  const keptByLocation: Record<string, string[]> = {};
  /** Students canceled here whom GymDesk still has as active. They stay canceled. */
  const canceledHere = new Set<string>();
  for (const member of located) {
    const emailKey = member.email.trim().toLowerCase()
      ? member.email.trim().toLowerCase()
      : `gymdesk:${member.locationId}:${member.memberId}`;
    let familyId = familyByEmail.get(emailKey);
    if (!familyId) {
      const existingMember = await client.query(
        `select family_id from members where firebase_student_key = $1 limit 1`,
        [member.firebaseStudentKey],
      );
      familyId = existingMember.rows[0]?.family_id as string | undefined;
    }
    if (!familyId && member.email.trim()) {
      const existing = await client.query(
        `select gf.family_id from guardians g
         join guardian_families gf on gf.guardian_id = g.id and gf.role = 'payer'
         where g.email = $1 limit 1`,
        [member.email],
      );
      familyId = existing.rows[0]?.family_id as string | undefined;
    }
    if (!familyId) {
      const payer = payerName(member);
      const fam = await client.query(
        `insert into families (display_name) values ($1) returning id`,
        [payer.last || member.lastName || 'Sample'],
      );
      familyId = fam.rows[0].id as string;
      if (member.email.trim()) {
        const guardian = await client.query(
          `insert into guardians (email, first_name, last_name, phone, secondary_email, email_2, phone_2)
           values ($1, $2, $3, $4, $5, $6, $7)
           on conflict (email) do update set
             first_name = excluded.first_name,
             last_name = excluded.last_name,
             phone = coalesce(excluded.phone, guardians.phone),
             -- A second contact who is a payer of their own now is never put back.
             secondary_email = case when guardians.second_contact_moved_to is null then coalesce(excluded.secondary_email, guardians.secondary_email) end,
             email_2 = case when guardians.second_contact_moved_to is null then coalesce(excluded.email_2, guardians.email_2) end,
             phone_2 = case when guardians.second_contact_moved_to is null then coalesce(excluded.phone_2, guardians.phone_2) end
           returning id`,
          [member.email, payer.first, payer.last, member.phone || null, member.email2 || null, member.email2 || null, member.phone2 || null],
        );
        await client.query(
          `insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')
           on conflict do nothing`,
          [familyId, guardian.rows[0].id],
        );
      }
      if (member.addressLine || member.city || member.region || member.postal) {
        await client.query(
          `update families set address_line = $2, city = $3, state = $4, postal_code = $5 where id = $1`,
          [familyId, member.addressLine || null, member.city || null, member.region || null, member.postal || null],
        );
      }
    }
    if (familyId) familyByEmail.set(emailKey, familyId);
    const saved = await client.query(
      `insert into members (family_id, location_id, first_name, last_name, status, firebase_student_key)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (firebase_student_key) do update set first_name = excluded.first_name
       returning id, status::text as status`,
      [familyId, member.locationId, member.firstName, member.lastName, member.status === 'hold' ? 'hold' : 'active', member.firebaseStudentKey],
    );
    const memberUuid = saved.rows[0].id as string;
    if (member.dateOfBirth || member.checkinCode || member.restrictions || member.beltSize || member.phone) {
      const postal = member.postal && /^\d{5}$/.test(member.postal) ? member.postal : null;
      await client.query(
        `update members set
           birth_date = coalesce($2::date, birth_date),
           checkin_code = coalesce($3, checkin_code),
           restrictions = coalesce($4, restrictions),
           belt_size = coalesce($5, belt_size),
           address_line1 = coalesce($6, address_line1),
           address_city = coalesce($7, address_city),
           address_region = coalesce($8, address_region),
           address_postal = coalesce($9, address_postal),
           medical_notes = case
             when coalesce(btrim(medical_notes), '') <> '' then medical_notes
             else coalesce(nullif(btrim($10), ''), medical_notes)
           end
         where id = $1`,
        [
          memberUuid,
          member.dateOfBirth || null,
          member.checkinCode || null,
          member.restrictions || null,
          member.beltSize || null,
          member.addressLine || null,
          member.city || null,
          member.region || null,
          postal,
          mergeMedicalNotes(null, member.restrictions),
        ],
      );
    }
    const keptIds = collapse.groups.get(member.email)?.familyIds || new Set<string>();
    await client.query(
      `insert into crm_private.identity_crosswalk
         (member_id, family_id, location_id, merchant_location_id, gymdesk_member_id, firebase_student_key, firebase_family_ids)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (location_id, gymdesk_member_id) do update
         set firebase_family_ids = excluded.firebase_family_ids`,
      [
        memberUuid,
        familyId,
        member.locationId,
        merchantAccountFor(member.locationId).merchantLocationId,
        member.memberId,
        member.firebaseStudentKey,
        [...keptIds],
      ],
    );
    await client.query(
      `insert into external_ids (entity_type, entity_id, system, value)
       values ('member', $1, 'gymdesk', $2)
       on conflict (system, entity_type, value) do nothing`,
      [memberUuid, member.memberId],
    );
    for (const firebaseFamilyId of keptIds) {
      await client.query(
        `insert into external_ids (entity_type, entity_id, system, value)
         values ('family', $1, 'firebase_family', $2)
         on conflict (system, entity_type, value) do nothing`,
        [familyId, firebaseFamilyId],
      );
    }
    const interval = member.billingCadence
      || cadenceForPlan({ name: member.plan, interval: null, grandfathered: /grandfather/i.test(member.plan) });
    let plan = await client.query(
      `select id from plans
       where location_id = $1 and name = $2 and amount_cents = $3 and interval = $4::plan_interval and not offered
       limit 1`,
      [member.locationId, member.plan, member.amountCents, interval],
    );
    if (!plan.rowCount) {
      const program = /mini/i.test(member.plan) ? 'mini_tigers' : 'taekwondo';
      plan = await client.query(
        `insert into plans (location_id, name, program, amount_cents, interval, grandfathered)
         values ($1, $2, $3, $4, $5::plan_interval, $6) returning id`,
        [member.locationId, member.plan, program, member.amountCents, interval, /grandfather/i.test(member.plan)],
      );
    }
    const status = member.status === 'hold' ? 'hold' : 'active';
    // Membership start only. The draft date is scheduleImportedMember, which does not read joined.
    const startedOn = member.joined || '2026-01-01';
    let nextBill = scheduleImportedMember(member, input.cutoverOn || CUTOVER_ON);
    if (nextBill && isGoNinjaAfterschool(member.locationId, member.plan)) {
      const weekdays = await weekdaysFor(member.locationId);
      nextBill = applyDraftWeekday({
        nextBill,
        locationId: member.locationId,
        plan: member.plan,
        method: member.autopayMethod,
        weekdays,
      });
    }
    if (member.billingCadence && !nextBill) {
      throw new Error(
        `Membership ${member.memberId} has a billing frequency but no scheduled last-paid date and no next payment date. The join date is not used as the billing anchor.`,
      );
    }
    const existingMs = await client.query(
      `select ms.id
         from memberships ms
         join plans p on p.id = ms.plan_id
        where ms.location_id = $1 and ms.gymdesk_member_id = $2 and lower(p.name) = lower($3)
        order by ms.started_on desc
        limit 1`,
      [member.locationId, member.memberId, member.plan],
    );
    // Changed here (transfer, plan change), or renamed in GymDesk: the same membership, not a new one.
    const crmOwned = await crmOwnership(client, member);
    let membershipId = crmOwned?.membershipId || existingMs.rows[0]?.id as string | undefined;
    if (saved.rows[0].status === 'cancelled') {
      canceledHere.add(member.memberId);
      // A plan under a new name, or an older one GymDesk went back to, would start the student again.
      const old = membershipId ? (await client.query(`select status::text as status from memberships where id = $1`, [membershipId])).rows[0] : null;
      if (!old || old.status === 'superseded') continue;
    }
    const keptPlan = member.billingCadence ? null : await planKeptHere(client, member);
    if (keptPlan) {
      // GymDesk has the student with no autopay, and the CRM keeps the plan. Nothing in the export says anything about it.
      membershipId = keptPlan;
    } else if (!membershipId) {
      const ms = await client.query(
        `insert into memberships
           (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on, paid_through_on,
            gymdesk_member_id, discount_bps, prepaid, billing_cadence, manual_payment, last_paid_on,
            autopay_method, payment_method_on_file)
         values ($1, $2, $3, $4, 'gymdesk', $5, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) returning id`,
        [
          familyId,
          member.locationId,
          plan.rows[0].id,
          status,
          startedOn,
          nextBill,
          member.paidThroughOn,
          member.memberId,
          member.discountBps,
          member.prepaid,
          member.billingCadence,
          member.manualPayment,
          member.lastPaidOn,
          member.autopayMethod,
          member.paymentMethodOnFile,
        ],
      );
      membershipId = ms.rows[0].id as string;
    } else if (crmOwned?.dateOwned || crmOwned?.planOwned) {
      // The CRM set the bill date or the plan. The export still shows GymDesk's older answer.
      await client.query(
        `update memberships
            set last_paid_on = $2,
                -- Compared with the bill date that is kept, which may be older than GymDesk's.
                paid_through_on = greatest(paid_through_on, case when $3::date > (case when $10 then next_bill_on else $11::date end) then null else $3::date end),
                manual_payment = $4, autopay_method = $5, payment_method_on_file = $6,
                plan_id = case when $7 then plan_id else $8::uuid end, discount_bps = case when $7 then discount_bps else $9 end,
                next_bill_on = case when $10 then next_bill_on else $11::date end,
                status = case when status = 'superseded' and not ${stoppedHereSql('memberships.id')} then 'active'::membership_status else status end
          where id = $1 and status <> 'cancelled'`,
        [
          membershipId, member.lastPaidOn, member.paidThroughOn,
          member.manualPayment, member.autopayMethod, member.paymentMethodOnFile,
          crmOwned.planOwned, plan.rows[0].id, member.discountBps, crmOwned.dateOwned, nextBill,
        ],
      );
    } else {
      await client.query(
        `update memberships
         set plan_id = $2, billing_cadence = $3, next_bill_on = $4, last_paid_on = $5, manual_payment = $6,
             discount_bps = $7, paid_through_on = $8, anchor_on = $9,
             autopay_method = $10, payment_method_on_file = $11,
             status = case when status = 'superseded' and not ${stoppedHereSql('memberships.id')} then 'active'::membership_status else status end
         where id = $1`,
        [
          membershipId,
          plan.rows[0].id,
          member.billingCadence,
          nextBill,
          member.lastPaidOn,
          member.manualPayment,
          member.discountBps,
          member.paidThroughOn,
          startedOn,
          member.autopayMethod,
          member.paymentMethodOnFile,
        ],
      );
    }
    await client.query(
      `insert into membership_members (membership_id, member_id) values ($1, $2) on conflict do nothing`,
      [membershipId, memberUuid],
    );
    if (member.locationId && membershipId) {
      const kept = keptByLocation[member.locationId] || [];
      kept.push(membershipId);
      keptByLocation[member.locationId] = kept;
    }
    if (member.subscriptionId || member.anchorDay || member.explicitAnchorOn) {
      await client.query(
        `update memberships
            set gymdesk_subscription_id = coalesce($2, gymdesk_subscription_id),
                -- Staff may have moved the billing day along with the date.
                anchor_day = case when $5 then coalesce(anchor_day, $3) else coalesce($3, anchor_day) end,
                anchor_on = coalesce($4::date, anchor_on)
          where id = $1`,
        [membershipId, member.subscriptionId || null, member.anchorDay ?? null, member.explicitAnchorOn || null, crmOwned?.dateOwned === true],
      );
    }
    const resolved = resolveRank(rankProgram(member.plan), member.rank);
    if (resolved?.rank) {
      const rank = await client.query(`select id from ranks where canonical_id = $1`, [resolved.rank.canonicalId]);
      if (rank.rowCount) {
        await client.query(
          `insert into member_rank_events (member_id, rank_id, awarded_on, source)
           select $1, $2, $3, 'gymdesk_import'
           where not exists (
             select 1 from member_rank_events where member_id = $1 and rank_id = $2
           )`,
          [memberUuid, rank.rows[0].id, member.joined || '2026-01-01'],
        );
      }
    }
  }
  for (const hold of input.holds) {
    const ms = await client.query(
      `select id from memberships where gymdesk_member_id = $1`,
      [hold.memberId],
    );
    for (const row of ms.rows) {
      await client.query(
        `insert into holds (membership_id, start_on, end_on, reason, status)
         select $1, $2, $3, $4, 'approved'
         where not exists (
           select 1 from holds where membership_id = $1
              -- GymDesk's copy of a hold the family placed here is that same hold. Two rows would move the bill twice.
              and (start_on = $2 or (family_hold_id is not null and status::text <> 'denied' and start_on <= coalesce($3::date, 'infinity') and coalesce(end_on, 'infinity') >= $2::date))
         )`,
        [row.id, hold.startOn, hold.endOn, hold.reason],
      );
    }
  }
  let waivers = 0;
  for (const waiver of input.waivers) {
    const member = await client.query(
      `select id, family_id, location_id from members where firebase_student_key = $1`,
      [`gymdesk_${waiver.memberId}`],
    );
    if (!member.rowCount) continue;
    await client.query(
      `insert into waivers (family_id, member_id, location_id, waiver_version, signed_on, minor)
       values ($1, $2, $3, $4, $5, true)`,
      [member.rows[0].family_id, member.rows[0].id, member.rows[0].location_id, waiver.version, waiver.signedOn],
    );
    waivers += 1;
  }
  const blanks = blankMemberIdReport({ rejected: input.rejected, members: input.members });
  const summary = {
    canceledHere: canceledHere.size,
    members: located.length,
    guardians: familyByEmail.size,
    families: familyByEmail.size,
    familiesCollapsed: collapse.collapsed,
    childLinksKept: located.length,
    matched: report.matched.filter(row => row.hasPaymentMethod).length,
    paymentProfilesLinked: 0,
    memberWithoutProfile: report.memberWithoutProfile,
    profileWithoutMember: report.profileWithoutMember,
    profileWithoutPaymentMethod: report.profileWithoutPaymentMethod,
    firebaseFamilyIdsRetained: [...new Set(located.flatMap(m => m.firebaseFamilyId ? [m.firebaseFamilyId] : []))],
    waivers,
    holds: input.holds.length,
    rejected: input.rejected || [],
    blankMemberIds: blanks.count,
    blankMemberIdRows: blanks.rows,
    unknownFrequencies: (input.rejected || []).filter(row => row.reason === 'unknown_frequency').length,
    missingBillDates: (input.rejected || []).filter(row => row.reason === 'missing_bill_date').length,
    missingPaymentMethods: (input.rejected || []).filter(row => row.reason === 'missing_payment_method').length,
    unknownPaymentMethods: (input.rejected || []).filter(row => row.reason === 'unknown_payment_method').length,
    frequencyColumn: input.members.some(row => row.billingCadence != null) || (input.rejected || []).some(row => row.reason === 'unknown_frequency'),
  };
  await client.query(
    `insert into import_runs (source, status, summary, finished_at) values ('gymdesk-staging', 'ok', $1::jsonb, now())`,
    [JSON.stringify(redactRunSummary(summary))],
  );
  return { ...summary, keptByLocation, canceledHere: [...canceledHere] };
}

/**
 * The membership this export line already is, when a plain plan-name match would miss it:
 * the CRM moved it to another plan or school, or GymDesk renamed its plan. Also says what
 * the CRM now owns, so the load does not put GymDesk's older answer back.
 */
async function crmOwnership(client: Db, member: { locationId: string; memberId: string; plan: string; subscriptionId?: string | null }): Promise<{
  membershipId: string; dateOwned: boolean; planOwned: boolean;
} | null> {
  const row = (await client.query(
    `select ms.id::text as id, coalesce(bool_or(s.crm_date_owned), false) as date_owned, coalesce(bool_or(s.crm_amount_owned), false) as plan_owned
       from memberships ms
       join plans p on p.id = ms.plan_id
       left join imported_billing_schedules s on s.membership_id = ms.id
       left join membership_transfers t on t.membership_id = ms.id and t.from_location_id = $1 and t.applied_at is not null
       left join plans was on was.id = t.from_plan_id
      where ms.gymdesk_member_id = $2 and (ms.location_id = $1 or t.id is not null)
        and (($3 <> '' and ms.gymdesk_subscription_id = $3) or (t.id is not null and lower(was.name) = lower($4))
             or (ms.location_id = $1 and lower(p.name) = lower($4)))
      group by ms.id, ms.status, ms.started_on
      order by (ms.gymdesk_subscription_id is not null and ms.gymdesk_subscription_id = $3) desc, (ms.status <> 'superseded') desc, ms.started_on desc, ms.id
      limit 1`,
    [member.locationId, member.memberId, member.subscriptionId || '', member.plan],
  )).rows[0];
  return row ? { membershipId: String(row.id), dateOwned: row.date_owned === true, planOwned: row.plan_owned === true } : null;
}

/** A plan this student has here that no load may drop: its price is kept here, or it was made here. */
async function planKeptHere(client: Db, member: { locationId: string; memberId: string }): Promise<string | null> {
  const row = (await client.query(
    `select ms.id::text as id from memberships ms join imported_billing_schedules s on s.membership_id = ms.id
      where ms.gymdesk_member_id = $2 and ms.location_id = $1 and ms.status::text in ('active', 'hold', 'past_due', 'pending_cancel')
        and s.schedule_status = 'active' and (s.crm_amount_owned or s.source = 'crm')
      order by ms.started_on desc, ms.id limit 1`,
    [member.locationId, member.memberId],
  )).rows[0];
  return row ? String(row.id) : null;
}

/**
 * A second load of one school leaves the previous GymDesk memberships in place.
 * Rows this load did not write, at that school, stop being active. The row
 * stays. Nothing is deleted. Other schools and non-GymDesk memberships stay.
 */
export async function supersedeImportedMemberships(
  client: Db,
  keptByLocation: Record<string, string[]>,
  /** Members whose row could not be read. They are still members, so their billing stays. */
  unreadMemberIds: string[] = [],
): Promise<number> {
  let count = 0;
  for (const [locationId, ids] of Object.entries(keptByLocation)) {
    if (!locationId || !ids.length) continue;
    const result = await client.query(
      `update memberships
          set status = 'superseded', next_bill_on = null
        where location_id = $1
          and biller = 'gymdesk'
          and status in ('trial', 'active', 'hold', 'pending_cancel', 'past_due')
          and not (id = any($2::uuid[]))
          and not (coalesce(gymdesk_member_id, '') = any($3::text[]))
          and not exists (select 1 from imported_billing_schedules s
                           where s.membership_id = memberships.id and s.schedule_status = 'active'
                             and (s.source = 'crm' or s.crm_amount_owned or ${crmChargedSql('s.id')}))
          and not ${crmBillsSchoolSql('memberships.location_id')}
        returning id`,
      [locationId, ids, unreadMemberIds],
    );
    count += result.rowCount || 0;
    // Its schedule would keep charging for a membership that is gone.
    if (result.rows.length) {
      await client.query(
        `update imported_billing_schedules set schedule_status = 'superseded'
          where membership_id = any($1::uuid[]) and source = 'gymdesk' and schedule_status in ('active', 'paused')`,
        [result.rows.map(row => row.id)],
      );
    }
  }
  return count;
}

export async function importVisitors(client: Db, visitors: StagingVisitor[]) {
  let inserted = 0;
  for (const visitor of visitors) {
    if (!visitor.locationId || !visitor.memberId) continue;
    const saved = await client.query(
      `insert into imported_visitors
         (location_id, gymdesk_member_id, first_name, last_name, email, phone, joined_on, status, notes)
       values ($1, $2, $3, $4, $5, $6, $7, 'visitor', $8)
       on conflict (location_id, gymdesk_member_id) do update set
         first_name = excluded.first_name,
         last_name = excluded.last_name,
         email = excluded.email,
         phone = excluded.phone,
         notes = case when excluded.notes <> '' then excluded.notes else imported_visitors.notes end
       returning (xmax = 0) as inserted`,
      [
        visitor.locationId,
        visitor.memberId,
        visitor.firstName || '',
        visitor.lastName || '',
        visitor.email || '',
        visitor.phone || '',
        visitor.joined,
        linkLike(visitor.notes || '') ? '' : (visitor.notes || ''),
      ],
    );
    if (saved.rows[0]?.inserted === true || saved.rows[0]?.inserted === 't') inserted += 1;
  }
  return { visitors: visitors.length, inserted };
}

// ---------------------------------------------------------------------------
// Households, guardians, and emergency contacts (mig-members).
//
// This layers on top of importStaging. importStaging has already created the
// families, members, and the identity crosswalk keyed by the GymDesk member id
// (members.firebase_student_key = `gymdesk_<memberId>`). This pass attaches the
// real household guardians and emergency contacts from the GymDesk export to
// those families, keyed by the member -> household relationship the export
// carries.
//
// Only members importStaging kept are in scope (active or on hold with a known
// location). A guardian or contact whose students were all skipped (inactive,
// unknown location, not imported) is reported `skipped`, not an error.
//
// It is idempotent: a second run of the same export updates in place and does
// not duplicate. Guardians de-dupe on the natural email key (a shared family
// inbox or a guardian attached to several students collapses to one row);
// emergency contacts de-dupe on a deterministic gymdesk_ref. Every row gets a
// per-row outcome so mig-validate can reconcile counts later.
// ---------------------------------------------------------------------------

export type MigrationOutcome = 'inserted' | 'updated' | 'deduped' | 'skipped';

export type GuardianLoadOutcome = {
  householdId: string;
  email: string;
  name: string;
  isPrimary: boolean;
  outcome: MigrationOutcome;
  reason?: string;
  /** Families this guardian was linked to (one guardian can span several). */
  familyCount: number;
};

export type EmergencyContactLoadOutcome = {
  memberId: string;
  name: string;
  outcome: MigrationOutcome;
  reason?: string;
};

export type HouseholdContactsSummary = {
  guardiansInserted: number;
  guardiansUpdated: number;
  guardiansDeduped: number;
  guardiansSkipped: number;
  guardianFamilyLinks: number;
  contactsInserted: number;
  contactsUpdated: number;
  contactsSkipped: number;
  guardianOutcomes: GuardianLoadOutcome[];
  contactOutcomes: EmergencyContactLoadOutcome[];
};

/** Check-in ref stored on imported_checkins. Same formula the attendance load writes. */
export function importedCheckinRef(row: {
  memberId: string;
  locationId: string;
  date: string;
  className?: string;
  program?: string;
  checkinTime?: string;
}): string {
  const classSlug = slug(row.className || row.program || 'class');
  if (row.checkinTime) return `ci:${row.locationId}:${row.memberId}:${row.date}:${row.checkinTime}:${classSlug}`;
  return `ci:${row.memberId}:${row.date}:${classSlug}`;
}

/** Lowercase, collapse every non-alphanumeric run to a single dash, trim dashes. */
function slug(value: string): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * The key a guardian de-dupes on. A real email (lowercased) is the natural key:
 * a shared family inbox collapses to one guardian row, which is the intended
 * de-dupe. A guardian with no email (phone only) gets a deterministic synthetic
 * `.invalid` address scoped to the household + name, so it still upserts
 * idempotently without colliding with a real address and without ever being a
 * deliverable email.
 */
function guardianEmailKey(g: GuardianRow): string {
  const email = (g.email || '').trim().toLowerCase();
  if (email) return email;
  return `gymdesk+hh-${slug(g.householdId)}-${slug(`${g.firstName} ${g.lastName}`)}@placeholder.invalid`;
}

function contactParts(name: string): { firstName: string; lastName: string } {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return { firstName: 'Contact', lastName: 'Contact' };
  const firstName = parts[0];
  // member_contacts requires a non-empty last name; reuse the single token when
  // only one was given.
  const lastName = parts.slice(1).join(' ') || parts[0];
  return { firstName, lastName };
}

type ResolvedMember = { id: string; familyId: string } | null;

/**
 * Load the household guardians and emergency contacts for the members
 * importStaging kept. Call it after importStaging, in the same transaction.
 * Writes only through the caller; opens no network connection.
 */
export async function importHouseholdsAndContacts(client: Db, input: {
  guardians: GuardianRow[];
  emergencyContacts: EmergencyContactRow[];
}): Promise<HouseholdContactsSummary> {
  await client.query(`select crm_private.set_actor('import', '', '')`);

  // Resolve a GymDesk member id to the member/family importStaging created.
  // A miss means the member was not imported (inactive, unknown location, out of
  // scope) — the caller row is skipped, not failed.
  const memberCache = new Map<string, ResolvedMember>();
  async function resolveMember(memberId: string): Promise<ResolvedMember> {
    const id = String(memberId || '').trim();
    if (!id) return null;
    if (memberCache.has(id)) return memberCache.get(id)!;
    const found = await client.query(
      `select id, family_id from members where firebase_student_key = $1 limit 1`,
      [`gymdesk_${id}`],
    );
    const resolved: ResolvedMember = found.rowCount
      ? { id: String(found.rows[0].id), familyId: String(found.rows[0].family_id) }
      : null;
    memberCache.set(id, resolved);
    return resolved;
  }

  const guardianOutcomes: GuardianLoadOutcome[] = [];
  const contactOutcomes: EmergencyContactLoadOutcome[] = [];
  let guardiansInserted = 0;
  let guardiansUpdated = 0;
  let guardiansDeduped = 0;
  let guardiansSkipped = 0;
  let guardianFamilyLinks = 0;
  let contactsInserted = 0;
  let contactsUpdated = 0;
  let contactsSkipped = 0;

  // Guardian uuid already created/updated in this run, keyed by the de-dupe key,
  // so a guardian that recurs (several students, a shared inbox) is one row.
  const guardianByKey = new Map<string, string>();

  // A parent whose household was joined into another one was taken off on purpose, and so were the old
  // parents of an adult who left (family-links.ts). GymDesk still lists them on the student, and loading
  // it again must not open the new household to them.
  const offTheFamily = new Set<string>();
  if ((await client.query(`select to_regclass('family_link_requests') is not null as known`)).rows[0]?.known === true) {
    for (const row of (await client.query(
      `select coalesce(r.detached->>'familyId', r.family_id::text) as family_id, p->>'guardianId' as guardian_id from family_link_requests r, jsonb_array_elements(r.detached->'parents') p where r.state = 'joined' and (r.kind = 'join' or r.detached ? 'familyId')`,
    )).rows) offTheFamily.add(`${row.family_id}:${row.guardian_id}`);
  }

  for (const g of input.guardians) {
    const name = `${g.firstName} ${g.lastName}`.trim();
    // Which families does this guardian belong to? One guardian can cover
    // several students, which may land in several families.
    const familyIds = new Set<string>();
    for (const memberId of g.memberIds) {
      const member = await resolveMember(memberId);
      if (member) familyIds.add(member.familyId);
    }
    if (!familyIds.size) {
      guardiansSkipped += 1;
      guardianOutcomes.push({
        householdId: g.householdId,
        email: g.email,
        name,
        isPrimary: g.isPrimary,
        outcome: 'skipped',
        reason: 'no_active_member',
        familyCount: 0,
      });
      continue;
    }

    const key = guardianEmailKey(g);
    const emailToStore = (g.email || '').trim().toLowerCase() || key;
    let guardianId = guardianByKey.get(key);
    let outcome: MigrationOutcome;
    if (guardianId) {
      // Seen earlier in this run: the same guardian shared across students/rows.
      outcome = 'deduped';
      guardiansDeduped += 1;
    } else {
      const saved = await client.query(
        `insert into guardians (email, first_name, last_name, phone, relationship)
         values ($1, $2, $3, $4, $5)
         on conflict (email) do update set
           first_name = coalesce(nullif(excluded.first_name, ''), guardians.first_name),
           last_name = coalesce(nullif(excluded.last_name, ''), guardians.last_name),
           phone = coalesce(nullif(excluded.phone, ''), guardians.phone),
           relationship = coalesce(nullif(excluded.relationship, ''), guardians.relationship)
         returning id, (xmax = 0) as inserted`,
        [emailToStore, g.firstName || 'Guardian', g.lastName || g.firstName || 'Sample', g.phone || null, g.relationship || null],
      );
      guardianId = String(saved.rows[0].id);
      guardianByKey.set(key, guardianId);
      if (saved.rows[0].inserted) { outcome = 'inserted'; guardiansInserted += 1; }
      else { outcome = 'updated'; guardiansUpdated += 1; }
    }

    // A primary guardian is the family payer; everyone else is a contact.
    const role = g.isPrimary ? 'payer' : 'contact';
    for (const familyId of familyIds) {
      if (offTheFamily.has(`${familyId}:${guardianId}`)) continue;
      const linked = await client.query(
        `insert into guardian_families (family_id, guardian_id, role)
         values ($1, $2, $3) on conflict do nothing returning family_id`,
        [familyId, guardianId, role],
      );
      if (linked.rowCount) guardianFamilyLinks += 1;
    }

    guardianOutcomes.push({
      householdId: g.householdId,
      email: g.email,
      name,
      isPrimary: g.isPrimary,
      outcome,
      familyCount: familyIds.size,
    });
  }

  for (const ec of input.emergencyContacts) {
    const member = await resolveMember(ec.memberId);
    if (!member) {
      contactsSkipped += 1;
      contactOutcomes.push({
        memberId: ec.memberId,
        name: ec.name,
        outcome: 'skipped',
        reason: 'member_not_imported',
      });
      continue;
    }
    const { firstName, lastName } = contactParts(ec.name);
    const ref = `ec:${ec.memberId}:${slug(ec.name)}:${ec.priority ?? ''}`;
    const saved = await client.query(
      `insert into member_contacts
         (family_id, member_id, kind, first_name, last_name, phone, email, relationship, sort_order, gymdesk_ref)
       values ($1, $2, 'emergency', $3, $4, $5, $6, $7, $8, $9)
       on conflict (gymdesk_ref) where gymdesk_ref is not null do update set
         first_name = excluded.first_name,
         last_name = excluded.last_name,
         phone = excluded.phone,
         email = excluded.email,
         relationship = excluded.relationship,
         sort_order = excluded.sort_order,
         member_id = excluded.member_id,
         family_id = excluded.family_id,
         updated_at = now()
       returning id, (xmax = 0) as inserted`,
      [
        member.familyId,
        member.id,
        firstName,
        lastName,
        ec.phone || null,
        ec.email || null,
        ec.relationship || null,
        ec.priority ?? 0,
        ref,
      ],
    );
    if (saved.rows[0].inserted) contactsInserted += 1;
    else contactsUpdated += 1;
    contactOutcomes.push({
      memberId: ec.memberId,
      name: ec.name,
      outcome: saved.rows[0].inserted ? 'inserted' : 'updated',
    });
  }

  const summary: HouseholdContactsSummary = {
    guardiansInserted,
    guardiansUpdated,
    guardiansDeduped,
    guardiansSkipped,
    guardianFamilyLinks,
    contactsInserted,
    contactsUpdated,
    contactsSkipped,
    guardianOutcomes,
    contactOutcomes,
  };
  await client.query(
    `insert into import_runs (source, status, summary, finished_at) values ('gymdesk-members-contacts', 'ok', $1::jsonb, now())`,
    [JSON.stringify(summary)],
  );
  return summary;
}

// ---------------------------------------------------------------------------
// Recurring billing schedules (mig-schedules).
//
// importStaging sets a membership's billing fields (amount via the plan,
// billing_cadence, next_bill_on, discount_bps) from the GymDesk MEMBERS export.
// The GymDesk recurring-billing SCHEDULES export is a second, authoritative
// source for the same facts. This pass records that authoritative schedule per
// active member into `imported_billing_schedules` (migration 036) WITHOUT
// touching the live `memberships` biller fields.
//
// Safety is the whole point of this item: the next-bill date must never shift in
// a way that double-bills or skips a cycle.
//   - The exact GymDesk next-bill date is stored verbatim (gymdesk_next_bill_on).
//   - The first CRM draft (crm_next_bill_on) is derived with the SAME cutover-safe
//     stepper the member load uses (billing.ts importedNextBillOn): a date already
//     on/after cutover is kept exactly; an earlier date is stepped one cadence at
//     a time to the first date on/after cutover. A stepped date is never earlier
//     than GymDesk's next payment when that date is already on or after cutover.
//     An override that ignores GymDesk's next draft may still use its own date.
//
// Reconciliation: where the authoritative schedule disagrees with the value the
// member load already stored on the membership (amount, cadence, or next-bill),
// the row is FLAGGED `conflict` and the membership is left untouched — the
// schedule is recorded, not silently applied over the live biller. A later,
// separately gated step resolves a conflict; mig-validate reconciles dollar
// totals from these rows and par-shadow compares.
//
// Idempotent: matched on (location_id, gymdesk_member_id). A second run of the
// same export reads the existing row, finds it identical, and writes nothing, so
// no schedule is duplicated and no next-bill date moves.
// ---------------------------------------------------------------------------

export type ScheduleReconciliation = 'match' | 'conflict';
/** How the `imported_billing_schedules` row itself changed on this run. */
export type ScheduleWriteDisposition = 'inserted' | 'updated' | 'unchanged' | 'none';
/** The headline per-member outcome. `conflict` outranks the write disposition. */
export type ScheduleOutcome = 'inserted' | 'updated' | 'unchanged' | 'conflict' | 'skipped';

export type BillingScheduleLoadOutcome = {
  /** GymDesk member id. */
  memberId: string;
  locationId: string;
  outcome: ScheduleOutcome;
  /** The record disposition, separate from the headline (a conflict is still recorded). */
  write: ScheduleWriteDisposition;
  reconciliation: ScheduleReconciliation;
  /** Fields the schedule disagrees with the member load on: amount, cadence, next_bill_on, discount. */
  conflictFields: string[];
  amountCents: number;
  cadence: RecurringCadence | null;
  /** The exact GymDesk next-bill date, preserved. */
  gymdeskNextBillOn: string | null;
  /** The cutover-safe first CRM draft derived from it. */
  crmNextBillOn: string | null;
  membershipId: string | null;
  reason?: string;
};

export type BillingScheduleRejection = {
  memberId: string;
  reason: 'unknown_frequency' | 'bad_amount';
  message: string;
};

export type BillingSchedulesSummary = {
  /** Older lines of a complete load's school that GymDesk no longer has. They stop billing. */
  stopped: number;
  /** Students whose plan GymDesk replaced where the CRM bills. Neither plan is billed until somebody picks one. */
  plansToPick: string[];
  inserted: number;
  updated: number;
  unchanged: number;
  conflicts: number;
  skipped: number;
  /** Rows the loader itself could not place (frequency that maps to no cadence, bad amount). */
  rejected: BillingScheduleRejection[];
  /** Rows the parser already flagged upstream (missing id/amount/frequency), passed through for visibility. */
  parserRejected: ExportRejection[];
  outcomes: BillingScheduleLoadOutcome[];
};

type ResolvedMembership = {
  id: string;
  locationId: string;
  cadence: RecurringCadence | null;
  nextBillOn: string | null;
  amountCents: number | null;
  discountBps: number | null;
  paidThroughOn: string | null;
  cancelled: boolean;
  superseded: boolean;
};

/**
 * Calendar day for a value the driver handed back. node-pg returns `date`
 * columns as Date objects; `String(date).slice(0, 10)` is a weekday name,
 * which Postgres then rejects. Date values use the same local calendar day
 * as `asDay` in dates.ts.
 */
export function isoOrNull(value: unknown): string | null {
  return asDay(value);
}

function toIntOrNull(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : null;
}

/** Prices that came from a file next to the export, not from GymDesk. See RateSource in rate-overlay.ts. */
const RATE_FILE_SOURCES = new Set<unknown>(['override', 'option_c_final', 'option_c_live']);

/** A load without the rate files would put last year's price back on these students. Nothing of it is saved. */
const ratePricesLost = (students: number) => new Error(
  `refused, ${students} student${students === 1 ? ' has a price' : 's have prices'} from a rate file that this load does not have. Load again with the rate files, or with --plain-prices to use the prices in GymDesk`,
);

/**
 * Load the authoritative recurring billing schedules for the members
 * importStaging kept. Call it after importStaging, in the same transaction.
 * Amount, cadence, and the next draft date on the membership are left as the
 * member load stored them. manual_payment and autopay_method are copied from
 * the billing export. A blank method can be filled from a linked saved profile.
 * Opens no network connection and never charges.
 */
export async function importBillingSchedules(client: Db, input: {
  schedules: BillingScheduleRow[];
  /** Parser rejections (from parseBillingSchedulesCsv) to surface in the summary. */
  parserRejected?: ExportRejection[];
  cutoverOn?: string;
  /** Match the schedule line to its membership instead of the latest start date. */
  matchLine?: boolean;
  /**
   * Schools this load has every billing line for. An older line of theirs that is not in
   * the load stops billing. Leave out when the file could be missing lines.
   */
  completeFor?: string[];
  /** Members with a line that could not be read. Theirs is never stopped. */
  unreadMemberIds?: string[];
  /** Somebody chose to go back to GymDesk's own prices. Without it, a load that would drop prices set by a rate file is refused. */
  plainPricesOk?: boolean;
}): Promise<BillingSchedulesSummary> {
  await client.query(`select crm_private.set_actor('import', '', '')`);
  const cutover = input.cutoverOn || CUTOVER_ON;

  const outcomes: BillingScheduleLoadOutcome[] = [];
  const rejected: BillingScheduleRejection[] = [];
  const paySchools = new Set<string>();
  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  let conflicts = 0;
  let skipped = 0;
  const weekdaysFor = draftWeekdayLoader(client);
  const kept: string[] = [];
  const lostRates: string[] = [];

  // Resolve a GymDesk member id to the membership importStaging created. A miss
  // means the member was not imported (inactive, unknown location, out of scope)
  // — the schedule row is skipped, not failed, and no record is written.
  const membershipCache = new Map<string, ResolvedMembership | null>();
  async function resolveMembership(memberId: string, locationId: string, line?: BillingScheduleRow): Promise<ResolvedMembership | null> {
    const id = String(memberId || '').trim();
    if (!id) return null;
    const lineKey = input.matchLine
      ? `${line?.subscriptionId || ''}|${line?.planName || ''}|${line?.amountCents || ''}`
      : '';
    const key = `${id}|${locationId}|${lineKey}`;
    if (membershipCache.has(key)) return membershipCache.get(key)!;
    const found = input.matchLine
      ? await client.query(
        `select ms.id, ms.location_id, ms.billing_cadence, ms.next_bill_on, ms.discount_bps,
                ms.paid_through_on, p.amount_cents as plan_amount_cents, p.name as plan_name, ms.status::text as status
         from memberships ms
         join plans p on p.id = ms.plan_id
         where ms.gymdesk_member_id = $1 and ($2 = '' or ms.location_id = $2)
           and ($3 = '' or ms.gymdesk_subscription_id = $3)
           and ($4 = '' or lower(p.name) = lower($4))
         order by ms.started_on desc`,
        [id, locationId, line?.subscriptionId || '', line?.planName || ''],
      )
      : await client.query(
        `select ms.id, ms.location_id, ms.billing_cadence, ms.next_bill_on, ms.discount_bps,
                ms.paid_through_on, p.amount_cents as plan_amount_cents, ms.status::text as status
         from memberships ms
         join plans p on p.id = ms.plan_id
         where ms.gymdesk_member_id = $1 and ($2 = '' or ms.location_id = $2)
         order by ms.started_on desc
         limit 1`,
        [id, locationId],
      );
    if (input.matchLine && found.rows.length === 0) {
      membershipCache.set(key, null);
      return null;
    }
    // More than one membership with the same plan still gets a schedule, on the
    // latest start date. Skipping every row left active recurring memberships
    // with no billing schedule.
    const row = found.rows[0];
    const resolved: ResolvedMembership | null = row
      ? {
          id: String(row.id),
          locationId: String(row.location_id),
          cadence: (row.billing_cadence as RecurringCadence | null) ?? null,
          nextBillOn: isoOrNull(row.next_bill_on),
          amountCents: toIntOrNull(row.plan_amount_cents),
          discountBps: toIntOrNull(row.discount_bps),
          paidThroughOn: isoOrNull(row.paid_through_on),
          cancelled: row.status === 'cancelled',
          superseded: row.status === 'superseded',
        }
      : null;
    membershipCache.set(key, resolved);
    return resolved;
  }

  const seenLines = new Set<string>();
  /** Students who got a line that was not here before. */
  const fresh: Array<{ locationId: string; memberId: string }> = [];
  /** Lines a person stopped here that GymDesk lists again, or lists at another name or price. */
  const back: Array<{ scheduleId: string; nextBillOn: string | null; locationId: string; memberId: string }> = [];
  for (const s of input.schedules) {
    const memberId = String(s.memberId || '').trim();

    // Map the GymDesk frequency to a cadence. An unmappable value is rejected
    // here (the parser only checks the column is present, it keeps the raw text).
    let cadence: RecurringCadence;
    try {
      cadence = parseBillingFrequency(s.frequency);
    } catch (err) {
      const message = err instanceof BillingFrequencyError
        ? `Schedule for member ${memberId || '(blank)'}: ${err.message}`
        : `Schedule for member ${memberId || '(blank)'}: billing frequency could not be read.`;
      rejected.push({ memberId, reason: 'unknown_frequency', message });
      continue;
    }
    if (!(s.amountCents >= 0)) {
      rejected.push({
        memberId,
        reason: 'bad_amount',
        message: `Schedule for member ${memberId || '(blank)'}: recurring amount is negative or not a number.`,
      });
      continue;
    }

    const membership = await resolveMembership(memberId, s.locationId, s);
    if ((!membership || membership.superseded) && s.locationId && memberId && await canceledStudent(client, memberId)) {
      kept.push(await keepStopped(client, memberId, s, cadence, kept));
      skipped += 1;
      outcomes.push({
        memberId, locationId: s.locationId, outcome: 'skipped', write: 'none', reconciliation: 'match', conflictFields: [],
        amountCents: s.amountCents, cadence, gymdeskNextBillOn: s.nextBillOn, crmNextBillOn: null, membershipId: null, reason: 'canceled_here',
      });
      continue;
    }
    if (!membership) {
      skipped += 1;
      outcomes.push({
        memberId,
        locationId: s.locationId,
        outcome: 'skipped',
        write: 'none',
        reconciliation: 'match',
        conflictFields: [],
        amountCents: s.amountCents,
        cadence,
        gymdeskNextBillOn: s.nextBillOn,
        crmNextBillOn: null,
        membershipId: null,
        reason: 'member_not_imported',
      });
      continue;
    }

    const line = `${membership.locationId}|${memberId}|${s.subscriptionId || ''}`;
    const sameLine = `${line}|${s.planName || 'Standard'}|${s.amountCents}`;
    if (seenLines.has(sameLine)) {
      skipped += 1;
      outcomes.push({
        memberId, locationId: membership.locationId, outcome: 'skipped', write: 'none', reconciliation: 'match', conflictFields: [],
        amountCents: s.amountCents, cadence, gymdeskNextBillOn: s.nextBillOn, crmNextBillOn: null, membershipId: membership.id, reason: 'repeated_line',
      });
      continue;
    }
    // Two lines can carry one subscription id. Only the first keeps it.
    const subscriptionId = s.subscriptionId && !seenLines.has(line) ? s.subscriptionId : null;
    seenLines.add(line).add(sameLine);

    // The merchant account follows the membership's school (authoritative), not
    // a possibly blank location on the schedule export row.
    const merchantLocationId = merchantAccountFor(membership.locationId).merchantLocationId;
    const discountBps = s.discountBps == null ? 0 : s.discountBps;
    const pay = payMethodFromExport(s.paymentMethodType);
    if (pay.known) {
      paySchools.add(membership.locationId);
      await client.query(
        `update memberships
            set manual_payment = $2,
                autopay_method = $3
          where id = $1
            and (manual_payment is distinct from $2 or autopay_method is distinct from $3)`,
        [membership.id, pay.manual, pay.autopay],
      );
    } else {
      paySchools.add(membership.locationId);
    }

    // Preserve the exact GymDesk next-bill date. The first CRM draft is an
    // override effective date when the load already chose one (including
    // "ignore GymDesk next draft"). Otherwise it is stepped from the GymDesk
    // date onto the cutover, and not past the first date on or after it.
    const gymdeskNextBillOn = s.nextBillOn;
    const prev = await findSchedule(client, membership, memberId, s, kept);
    // Kept out while the student was canceled. Somebody has reactivated the student since, so it comes in like a new line.
    const cameBack = !!prev && prev.membership_id == null && prev.schedule_status === 'cancelled' && !membership.cancelled;
    if (cameBack && prev.crm_date_owned) {
      prev.crm_date_owned = false;
      await client.query(`update imported_billing_schedules set crm_date_owned = false where id = $1`, [prev.id]);
    }
    // A price kept here has its own later price and date. The export's does not move its bill.
    const chosen = !prev?.crm_amount_owned && s.rateEffectiveOn && /^\d{4}-\d{2}-\d{2}$/.test(s.rateEffectiveOn) && s.rateEffectiveOn >= cutover
      ? s.rateEffectiveOn
      : null;
    let crmNextBillOn = chosen || importedNextBillOn({
      cadence,
      nextPaymentOn: gymdeskNextBillOn,
      cutover,
      anchorDay: s.anchorDay,
    });
    // A rate file's first charge may not pull the draft earlier than GymDesk.
    // An override that ignores GymDesk's next draft is the exception.
    if (!s.ignoreGymdeskNext && gymdeskNextBillOn && gymdeskNextBillOn >= cutover && crmNextBillOn && crmNextBillOn < gymdeskNextBillOn) {
      crmNextBillOn = gymdeskNextBillOn;
    }
    if (!chosen && crmNextBillOn && isGoNinjaAfterschool(membership.locationId, s.planName)) {
      crmNextBillOn = applyDraftWeekday({
        nextBill: crmNextBillOn, locationId: membership.locationId, plan: s.planName, method: pay.autopay, weekdays: await weekdaysFor(membership.locationId),
      });
    }

    // Stopped because another plan was picked. The answer was about what GymDesk listed then.
    if (prev && !membership.cancelled && prev.membership_status === 'superseded' && prev.schedule_status === 'cancelled' && (prev.crm_date_owned || prev.crm_amount_owned)
      && (prev.gymdesk_missing_at || (!prev.crm_amount_owned && (prev.plan_name !== (s.planName || 'Standard') || Number(prev.amount_cents) !== s.amountCents)))) {
      back.push({ scheduleId: String(prev.id), nextBillOn: crmNextBillOn, locationId: membership.locationId, memberId });
    }

    // The CRM moved this date. GymDesk's older one would bill a month twice or skip one.
    if (prev?.crm_date_owned) crmNextBillOn = isoOrNull(prev.crm_next_bill_on);

    // Reconcile against what the member load already stored on the membership.
    // The membership is authoritative-for-comparison only; we never overwrite it.
    const conflictFields: string[] = [];
    if (membership.amountCents != null && membership.amountCents !== s.amountCents) {
      conflictFields.push('amount');
    }
    if (membership.cadence != null && membership.cadence !== cadence) {
      conflictFields.push('cadence');
    }
    if (membership.nextBillOn != null && crmNextBillOn != null && membership.nextBillOn !== crmNextBillOn) {
      conflictFields.push('next_bill_on');
    }
    if (membership.discountBps != null && membership.discountBps !== 0 && membership.discountBps !== discountBps) {
      conflictFields.push('discount');
    }
    const reconciliation: ScheduleReconciliation = conflictFields.length ? 'conflict' : 'match';

    // Read-then-write so the disposition is exact (inserted / updated /
    // unchanged) and a re-run of the same export writes nothing.
    const next = {
      membership_id: membership.id,
      plan_name: s.planName || 'Standard',
      amount_cents: s.amountCents,
      billing_cadence: cadence,
      discount_bps: discountBps,
      payment_method_type: s.paymentMethodType || null,
      // Cancelled or stopped here. The export may be from before that.
      schedule_status: membership.cancelled || ((prev?.crm_date_owned || prev?.crm_amount_owned) && prev.schedule_status === 'cancelled') ? 'cancelled' : s.status || 'active',
      merchant_location_id: merchantLocationId,
      gymdesk_next_bill_on: gymdeskNextBillOn,
      paid_through_on: membership.paidThroughOn,
      crm_next_bill_on: crmNextBillOn,
      reconciliation,
      conflict_fields: conflictFields,
      membership_amount_cents: membership.amountCents,
      membership_cadence: membership.cadence,
      membership_next_bill_on: membership.nextBillOn,
    };

    if (prev?.crm_amount_owned) {
      Object.assign(next, {
        plan_name: String(prev.plan_name), amount_cents: Number(prev.amount_cents), billing_cadence: prev.billing_cadence,
        discount_bps: Number(prev.discount_bps), merchant_location_id: prev.merchant_location_id,
      });
    }

    let write: ScheduleWriteDisposition;
    let scheduleId = prev ? String(prev.id) : '';
    if (!prev) {
      const saved = await client.query(
        `insert into imported_billing_schedules
           (location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence,
            discount_bps, payment_method_type, schedule_status, merchant_location_id,
            gymdesk_next_bill_on, paid_through_on, crm_next_bill_on,
            reconciliation, conflict_fields, membership_amount_cents, membership_cadence, membership_next_bill_on)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
         returning id`,
        [
          membership.locationId, memberId, next.membership_id, next.plan_name, next.amount_cents,
          next.billing_cadence, next.discount_bps, next.payment_method_type, next.schedule_status,
          next.merchant_location_id, next.gymdesk_next_bill_on, next.paid_through_on, next.crm_next_bill_on,
          next.reconciliation, next.conflict_fields, next.membership_amount_cents, next.membership_cadence,
          next.membership_next_bill_on,
        ],
      );
      scheduleId = String(saved.rows[0]?.id || '');
      write = 'inserted';
      inserted += 1;
      fresh.push({ locationId: membership.locationId, memberId });
    } else if (!scheduleRowMatches(prev, next)) {
      await client.query(
        `update imported_billing_schedules set
           membership_id = $3, plan_name = $4, amount_cents = $5, billing_cadence = $6,
           discount_bps = $7, payment_method_type = $8, schedule_status = $9, merchant_location_id = $10,
           gymdesk_next_bill_on = $11, paid_through_on = $12, crm_next_bill_on = $13,
           reconciliation = $14, conflict_fields = $15, membership_amount_cents = $16,
           membership_cadence = $17, membership_next_bill_on = $18, imported_at = now()
         where location_id = $1 and gymdesk_member_id = $2 and id = $19`,
        [
          membership.locationId, memberId, next.membership_id, next.plan_name, next.amount_cents,
          next.billing_cadence, next.discount_bps, next.payment_method_type, next.schedule_status,
          next.merchant_location_id, next.gymdesk_next_bill_on, next.paid_through_on, next.crm_next_bill_on,
          next.reconciliation, next.conflict_fields, next.membership_amount_cents, next.membership_cadence,
          next.membership_next_bill_on,
          scheduleId,
        ],
      );
      write = 'updated';
      updated += 1;
    } else {
      write = 'unchanged';
      unchanged += 1;
    }
    // An old line that starts again is as new to the student as one that was never here.
    if ((prev?.schedule_status === 'superseded' || cameBack) && next.schedule_status === 'active') {
      await client.query(`update imported_billing_schedules set gymdesk_first_seen_at = now() where id = $1`, [scheduleId]);
      fresh.push({ locationId: membership.locationId, memberId });
    }

    if (reconciliation === 'conflict') conflicts += 1;
    if (scheduleId) kept.push(scheduleId);
    if (s.rateSource === 'gymdesk' && RATE_FILE_SOURCES.has(prev?.rate_source) && !prev?.crm_amount_owned && next.schedule_status === 'active' && prev?.plan_name === next.plan_name) {
      lostRates.push(memberId);
    }
    if (!prev?.crm_amount_owned && (s.subscriptionId || s.rateSource || s.rate2027Cents != null)) {
      await client.query(
        `update imported_billing_schedules
            set gymdesk_subscription_id = $2,
                rate_2027_cents = $3,
                rate_source = $4,
                rate_effective_on = $5
          where id = $1`,
        [scheduleId, subscriptionId, s.rate2027Cents ?? null, s.rateSource || null, s.rateEffectiveOn || null],
      );
    }

    outcomes.push({
      memberId,
      locationId: membership.locationId,
      // `write` is inserted/updated/unchanged here ('none' is only for the
      // early-returned skip); a conflict outranks the write disposition.
      outcome: reconciliation === 'conflict' ? 'conflict' : write,
      write,
      reconciliation,
      conflictFields,
      amountCents: s.amountCents,
      cadence,
      gymdeskNextBillOn,
      crmNextBillOn,
      membershipId: membership.id,
    });
  }

  if (lostRates.length && !input.plainPricesOk) throw ratePricesLost(new Set(lostRates).size);

  for (const school of paySchools) await fillAutopayFromSavedProfiles(client, school);
  if (kept.length) {
    // The price in this load already includes any sibling discount, so this is the family size it was set for.
    await client.query(
      `update imported_billing_schedules s
          set family_count = (select count(*)::int from memberships f join memberships me on me.family_id = f.family_id
                               where me.id = s.membership_id and f.status::text in ('active', 'past_due', 'hold', 'pending_cancel'))
        where s.id = any($1::uuid[]) and not s.crm_amount_owned and s.membership_id is not null`,
      [kept],
    );
  }
  const unread = [...(input.unreadMemberIds || []), ...rejected.map(row => row.memberId), ...outcomes.filter(row => row.reason === 'member_not_imported').map(row => row.memberId)];
  let stopped = 0;
  // A rejected line with no member id could be anyone's, so nothing is stopped.
  if (kept.length && input.completeFor?.length && unread.every(id => id)) {
    stopped = (await client.query(
      `update imported_billing_schedules set schedule_status = 'superseded'
        where location_id = any($1::text[]) and source = 'gymdesk' and schedule_status in ('active', 'paused') and not crm_amount_owned
          and not ${crmChargedSql('imported_billing_schedules.id')} and not ${crmBillsSchoolSql('imported_billing_schedules.location_id')}
          and not (id = any($2::uuid[])) and not (gymdesk_member_id = any($3::text[]))`,
      [input.completeFor, kept, unread],
    )).rowCount || 0;
  }
  // The daily run holds a new line for a student whose old line this load no longer has. See replacesSql in billing-plan.ts.
  if (kept.length && unread.every(id => id)) {
    // A line that was gone and is back is new again. Otherwise a plan changed twice before anybody answered would leave two plans and no question.
    await client.query(
      `update imported_billing_schedules set gymdesk_first_seen_at = case when gymdesk_missing_at is null then gymdesk_first_seen_at else now() end,
              gymdesk_seen_at = now(), gymdesk_missing_at = null where id = any($1::uuid[])`, [kept],
    );
    const loaded = outcomes.filter(row => row.membershipId);
    await client.query(
      `update imported_billing_schedules set gymdesk_missing_at = now()
        where source = 'gymdesk' and gymdesk_missing_at is null and not (id = any($1::uuid[])) and not (gymdesk_member_id = any($2::text[]))
          and (location_id = any($3::text[]) or (location_id = any($4::text[]) and gymdesk_member_id = any($5::text[])))`,
      [kept, unread, input.completeFor || [], [...new Set(loaded.map(row => row.locationId))], [...new Set(loaded.map(row => row.memberId))]],
    );
  }

  for (const line of back) {
    const again = await askAgain(client, line, kept);
    if (!again) continue;
    kept.push(again);
    fresh.push(line);
  }

  // The same when a row could not be read, for a student who got a new line: the unread row may be the old
  // line, so a person is asked. A later load that lists both answers it.
  if (fresh.length) {
    await client.query(
      `update imported_billing_schedules set gymdesk_missing_at = now()
        where source = 'gymdesk' and schedule_status = 'active' and gymdesk_missing_at is null and not (id = any($1::uuid[]))
          and (location_id, gymdesk_member_id) in (select * from unnest($2::text[], $3::text[]))`,
      [kept, fresh.map(row => row.locationId), fresh.map(row => row.memberId)],
    );
  }
  const picks = await plansToPick(client, [...new Set(outcomes.filter(row => row.membershipId).map(row => row.locationId))]);

  const summary: BillingSchedulesSummary = {
    stopped,
    plansToPick: picks.map(pick => pick.gymdeskMemberId),
    inserted,
    updated,
    unchanged,
    conflicts,
    skipped,
    rejected,
    parserRejected: input.parserRejected || [],
    outcomes,
  };
  await client.query(
    `insert into import_runs (source, status, summary, finished_at) values ('gymdesk-billing-schedules', 'ok', $1::jsonb, now())`,
    [JSON.stringify(summary)],
  );
  return summary;
}

/**
 * Somebody picked another plan and stopped this one, and GymDesk has changed the student since:
 * it lists the stopped line again, or at another price, and does not list the plan the CRM bills.
 * Nobody has answered for that, so it comes in as a new line and "Which plan is right?" is asked
 * once more. Answers the new line, or null when the billed plan is still listed. Then the stopped
 * line is marked as not answered for, so the day GymDesk drops the billed plan it is asked.
 */
async function askAgain(client: Db, line: { scheduleId: string; nextBillOn: string | null }, kept: string[]): Promise<string | null> {
  const unlisted = await client.query(
    `select 1 from imported_billing_schedules s join imported_billing_schedules o on o.location_id = s.location_id and o.gymdesk_member_id = s.gymdesk_member_id
       join memberships ms on ms.id = o.membership_id and ms.status::text in ('active', 'past_due', 'hold', 'pending_cancel')
      where s.id = $1 and o.id <> s.id and o.source = 'gymdesk' and o.schedule_status = 'active'
     having bool_and(not (o.id = any($2::uuid[])))`,
    [line.scheduleId, kept],
  );
  if (!unlisted.rows.length) {
    await client.query(`update imported_billing_schedules set gymdesk_missing_at = now() where id = $1`, [line.scheduleId]);
    return null;
  }
  // The stopped line keeps its own bills and is never matched again. One GymDesk number, or one plan and price, is one line per student.
  const was = (await client.query(
    `update imported_billing_schedules s set gymdesk_subscription_id = 'replaced:' || s.id, schedule_status = 'superseded', crm_date_owned = false, crm_amount_owned = false
       from (select id, gymdesk_subscription_id, crm_amount_owned from imported_billing_schedules where id = $1) was
      where s.id = was.id returning was.gymdesk_subscription_id as sub, was.crm_amount_owned as amount_owned`,
    [line.scheduleId],
  )).rows[0];
  const made = (await client.query(
    `insert into imported_billing_schedules
       (location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, discount_bps, payment_method_type, schedule_status, merchant_location_id,
        gymdesk_next_bill_on, paid_through_on, crm_next_bill_on, reconciliation, conflict_fields, membership_amount_cents, membership_cadence, membership_next_bill_on,
        gymdesk_subscription_id, rate_2027_cents, rate_source, rate_effective_on, family_count, crm_amount_owned)
     select location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, discount_bps, payment_method_type, 'active', merchant_location_id,
            gymdesk_next_bill_on, paid_through_on, $2::date, reconciliation, conflict_fields, membership_amount_cents, membership_cadence, membership_next_bill_on,
            $3, rate_2027_cents, rate_source, rate_effective_on, family_count, $4
       from imported_billing_schedules where id = $1
     returning id::text as id, membership_id::text as membership_id`,
    [line.scheduleId, line.nextBillOn, was.sub, was.amount_owned],
  )).rows[0];
  await client.query(`update memberships set status = 'active', next_bill_on = $2::date where id = $1 and status = 'superseded'`, [made.membership_id, line.nextBillOn]);
  return String(made.id);
}

/**
 * The stored schedule this line is. The subscription id decides when both have one, then
 * the membership, then the same plan and price. Last, the schedule of a membership this
 * load replaced (a renamed plan), so its bill date and history carry over. A schedule an
 * earlier line of this load already is (`taken`) is never this one: a member can have two
 * lines on one plan. Neither is a line a person stopped here to bill another plan: taking it
 * would leave the renamed plan stopped as well, and the student on the old one for good.
 */
async function findSchedule(client: Db, membership: { id: string | null; locationId: string }, memberId: string, line: BillingScheduleRow, taken: string[]): Promise<Record<string, any> | undefined> {
  const found = await client.query(
    `select s.id::text as id, s.amount_cents, s.billing_cadence, s.discount_bps, s.payment_method_type, s.schedule_status,
            s.merchant_location_id, s.gymdesk_next_bill_on, s.paid_through_on, s.crm_next_bill_on,
            s.reconciliation, s.conflict_fields, s.membership_id, s.plan_name, s.crm_date_owned, s.crm_amount_owned, s.rate_source,
            s.membership_amount_cents, s.membership_cadence, s.membership_next_bill_on, s.gymdesk_missing_at, ms.status::text as membership_status
       from imported_billing_schedules s left join memberships ms on ms.id = s.membership_id
      where s.location_id = $1 and s.gymdesk_member_id = $2 and s.source = 'gymdesk'
        and ($3 = '' or s.gymdesk_subscription_id is null or s.gymdesk_subscription_id = $3)
        and (s.gymdesk_subscription_id = $3 or s.membership_id = $4 or (s.plan_name = $5 and s.amount_cents = $6)
             or s.membership_id is null or (ms.status = 'superseded' and not (s.schedule_status = 'cancelled' and (s.crm_date_owned or s.crm_amount_owned)
                  and exists (select 1 from imported_billing_schedules o where o.location_id = s.location_id and o.gymdesk_member_id = s.gymdesk_member_id and o.id <> s.id
                               and o.source = 'gymdesk' and o.schedule_status in ('active', 'paused', 'superseded') and coalesce(o.gymdesk_subscription_id, '') not like 'replaced:%'))))
        and coalesce(s.gymdesk_subscription_id, '') not like 'replaced:%'
        and not (s.id = any($7::uuid[]))
      order by (s.gymdesk_subscription_id is not null and s.gymdesk_subscription_id = $3) desc, (s.membership_id is not distinct from $4::uuid) desc,
               (s.plan_name = $5 and s.amount_cents = $6) desc, s.crm_date_owned desc, (s.schedule_status = 'active') desc, s.imported_at desc, s.id
      limit 1`,
    [membership.locationId, memberId, line.subscriptionId || '', membership.id, line.planName || 'Standard', line.amountCents, taken],
  );
  return found.rows[0];
}

/**
 * GymDesk's line for a student who was canceled here, under a name the CRM does not have. It is
 * saved as stopped and without a membership, so nothing can bill it, and canceledButListed asks
 * staff. A line that was answered for, or that belongs to the canceled membership, stays as it is.
 */
async function keepStopped(client: Db, memberId: string, line: BillingScheduleRow, cadence: RecurringCadence, taken: string[]): Promise<string> {
  const prev = await findSchedule(client, { id: null, locationId: line.locationId }, memberId, line, taken);
  if (prev && (prev.membership_status === 'cancelled' || prev.crm_date_owned || prev.crm_amount_owned)) return String(prev.id);
  const values = [line.planName || 'Standard', line.amountCents, cadence, line.paymentMethodType || null, line.nextBillOn, merchantAccountFor(line.locationId).merchantLocationId];
  if (prev) {
    await client.query(
      `update imported_billing_schedules set plan_name = $2, amount_cents = $3, billing_cadence = $4, payment_method_type = $5, gymdesk_next_bill_on = $6::date, merchant_location_id = $7,
              membership_id = null, schedule_status = 'cancelled', crm_next_bill_on = null, imported_at = now() where id = $1`,
      [prev.id, ...values],
    );
    return String(prev.id);
  }
  return String((await client.query(
    `insert into imported_billing_schedules (plan_name, amount_cents, billing_cadence, payment_method_type, gymdesk_next_bill_on, merchant_location_id, location_id, gymdesk_member_id, schedule_status)
     values ($1, $2, $3, $4, $5::date, $6, $7, $8, 'cancelled') returning id::text as id`,
    [...values, line.locationId, memberId],
  )).rows[0].id);
}

/**
 * Members billed on the 29th to 31st whose next date happens to fall at the end of a short
 * month. Without the real day saved, February would move them to the 28th for good. Only an
 * earlier GymDesk draft on a later day proves it. The join date never does.
 */
export async function fillMonthEndAnchors(client: Db, locationId: string): Promise<number> {
  // GymDesk moved a bill past a hold the family placed here, so its billing day may be another one
  // now. A day saved before that would send the month after it back to the old day.
  await client.query(
    `update memberships ms set anchor_day = null
       from imported_billing_schedules s
      where s.location_id = $1 and s.membership_id = ms.id and s.source = 'gymdesk' and s.schedule_status = 'active' and not s.crm_date_owned
        and ms.anchor_day <> extract(day from s.gymdesk_next_bill_on)
        and not (ms.anchor_day > extract(day from s.gymdesk_next_bill_on) and extract(month from s.gymdesk_next_bill_on + 1) <> extract(month from s.gymdesk_next_bill_on))
        and exists (select 1 from holds h where h.membership_id = ms.id and h.bill_move = 'gymdesk' and h.status::text <> 'denied' and h.end_on < s.gymdesk_next_bill_on)`,
    [locationId],
  );
  return (await client.query(
    `update memberships ms set anchor_day = x.day
       from (select s.membership_id, max(extract(day from p.scheduled_on))::int as day
               from imported_billing_schedules s
               join imported_payments p on p.location_id = s.location_id and p.gymdesk_member_id = s.gymdesk_member_id
              where s.location_id = $1 and s.source = 'gymdesk' and s.schedule_status = 'active' and s.billing_cadence in ('monthly', 'every_6_months', 'yearly')
                and extract(month from s.gymdesk_next_bill_on + 1) <> extract(month from s.gymdesk_next_bill_on)
                and p.scheduled_on < s.gymdesk_next_bill_on and p.scheduled_on > s.gymdesk_next_bill_on - 200
                and extract(day from p.scheduled_on) > extract(day from s.gymdesk_next_bill_on)
              group by s.membership_id) x
      where ms.id = x.membership_id and ms.anchor_day is null`,
    [locationId],
  )).rowCount || 0;
}

/** True when the stored row already holds exactly the values this run would write. */
function scheduleRowMatches(prev: Record<string, unknown>, next: {
  membership_id: string;
  plan_name: string;
  amount_cents: number;
  billing_cadence: string;
  discount_bps: number;
  payment_method_type: string | null;
  schedule_status: string;
  merchant_location_id: string;
  gymdesk_next_bill_on: string | null;
  paid_through_on: string | null;
  crm_next_bill_on: string | null;
  reconciliation: string;
  conflict_fields: string[];
  membership_amount_cents: number | null;
  membership_cadence: string | null;
  membership_next_bill_on: string | null;
}): boolean {
  const sameDate = (a: unknown, b: string | null) => isoOrNull(a) === b;
  const sameInt = (a: unknown, b: number | null) => toIntOrNull(a) === b;
  const sameStr = (a: unknown, b: string | null) => (a == null ? null : String(a)) === b;
  const prevFields = Array.isArray(prev.conflict_fields)
    ? (prev.conflict_fields as unknown[]).map(String)
    : [];
  return (
    String(prev.membership_id ?? '') === next.membership_id &&
    sameStr(prev.plan_name, next.plan_name) &&
    sameInt(prev.amount_cents, next.amount_cents) &&
    sameStr(prev.billing_cadence, next.billing_cadence) &&
    sameInt(prev.discount_bps, next.discount_bps) &&
    sameStr(prev.payment_method_type, next.payment_method_type) &&
    sameStr(prev.schedule_status, next.schedule_status) &&
    sameStr(prev.merchant_location_id, next.merchant_location_id) &&
    sameDate(prev.gymdesk_next_bill_on, next.gymdesk_next_bill_on) &&
    sameDate(prev.paid_through_on, next.paid_through_on) &&
    sameDate(prev.crm_next_bill_on, next.crm_next_bill_on) &&
    sameStr(prev.reconciliation, next.reconciliation) &&
    prevFields.length === next.conflict_fields.length &&
    prevFields.every((f, i) => f === next.conflict_fields[i]) &&
    sameInt(prev.membership_amount_cents, next.membership_amount_cents) &&
    sameStr(prev.membership_cadence, next.membership_cadence) &&
    sameDate(prev.membership_next_bill_on, next.membership_next_bill_on)
  );
}

// --- account balances & prepaid credits (mig-balances) ----------------------

/** The headline per-account outcome. */
export type BalanceOutcome = 'inserted' | 'updated' | 'unchanged' | 'skipped';

export type AccountBalanceLoadOutcome = {
  /** GymDesk member id (blank when the row keyed on a household only). */
  memberId: string;
  /** GymDesk household/account id, if the row carried one. */
  householdId: string;
  locationId: string;
  outcome: BalanceOutcome;
  /** The GymDesk balance, signed verbatim: positive = owes, negative = credit. */
  balanceCents: number;
  /** balance_cents split into its non-negative debit half. */
  owedCents: number;
  /** balance_cents split into its non-negative credit half. */
  accountCreditCents: number;
  /** Prepaid credit the account holds, always >= 0. */
  prepaidCreditCents: number;
  /** account_credit + prepaid: total the member could later draw down. */
  creditableCents: number;
  /** The CRM member/family the balance was attributed to (null when unresolved). */
  memberDbId: string | null;
  familyId: string | null;
  reason?: string;
};

export type AccountBalanceRejection = {
  memberId: string;
  householdId: string;
  reason: 'no_account_id';
  message: string;
};

export type AccountBalancesSummary = {
  inserted: number;
  updated: number;
  unchanged: number;
  skipped: number;
  /** Signed sum of every RECORDED balance, for mig-validate dollar reconciliation. */
  totalBalanceCents: number;
  /** Sum of every RECORDED creditable amount (account credit + prepaid). */
  totalCreditableCents: number;
  /** Rows the loader itself could not place (no usable account id). */
  rejected: AccountBalanceRejection[];
  /** Rows the parser already flagged upstream (missing id, bad amount), passed through. */
  parserRejected: ExportRejection[];
  outcomes: AccountBalanceLoadOutcome[];
};

/** True when the stored balance row already holds exactly what this run would write. */
function balanceRowMatches(prev: Record<string, unknown>, next: {
  gymdesk_member_id: string | null;
  gymdesk_household_id: string | null;
  member_id: string | null;
  family_id: string | null;
  balance_cents: number;
  owed_cents: number;
  account_credit_cents: number;
  prepaid_credit_cents: number;
  creditable_cents: number;
  credit_reason: string | null;
  as_of: string | null;
}): boolean {
  const sameInt = (a: unknown, b: number | null) => toIntOrNull(a) === b;
  const sameStr = (a: unknown, b: string | null) => (a == null ? null : String(a)) === b;
  const sameDate = (a: unknown, b: string | null) => isoOrNull(a) === b;
  return (
    sameStr(prev.gymdesk_member_id, next.gymdesk_member_id) &&
    sameStr(prev.gymdesk_household_id, next.gymdesk_household_id) &&
    sameStr(prev.member_id, next.member_id) &&
    sameStr(prev.family_id, next.family_id) &&
    sameInt(prev.balance_cents, next.balance_cents) &&
    sameInt(prev.owed_cents, next.owed_cents) &&
    sameInt(prev.account_credit_cents, next.account_credit_cents) &&
    sameInt(prev.prepaid_credit_cents, next.prepaid_credit_cents) &&
    sameInt(prev.creditable_cents, next.creditable_cents) &&
    sameStr(prev.credit_reason, next.credit_reason) &&
    sameDate(prev.as_of, next.as_of)
  );
}

/**
 * Record each imported member's authoritative GymDesk account balance and
 * prepaid credit — the financial opening position at cutover. Call it after
 * importStaging, in the same transaction.
 *
 * It writes only `imported_account_balances` rows through the caller. It opens
 * no network connection, never writes `memberships`, never charges a card, and
 * never materializes a tuition credit: the GymDesk figures are preserved
 * verbatim (signed), and a carried credit is only flagged (`credit_reason`,
 * `creditable_cents`) for a later, separately gated apply step.
 *
 * A debit (owes) and a credit (prepaid / account credit) are distinguished: the
 * balance's statement sign is kept and split into `owed_cents` /
 * `account_credit_cents`, and prepaid credit is a separate non-negative column.
 * Idempotent via read-then-write on (location, account key): a re-run of the
 * same export writes nothing and double-counts no balance.
 */
export async function importAccountBalances(client: Db, input: {
  balances: AccountBalanceRow[];
  /** Parser rejections (from parseBalancesCsv) to surface in the summary. */
  parserRejected?: ExportRejection[];
  /**
   * Record the owed amount when the member row is not in the CRM yet.
   * member_id stays null. The default skips that row.
   */
  keepUnmatched?: boolean;
}): Promise<AccountBalancesSummary> {
  await client.query(`select crm_private.set_actor('import', '', '')`);

  const outcomes: AccountBalanceLoadOutcome[] = [];
  const rejected: AccountBalanceRejection[] = [];
  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  let skipped = 0;
  let totalBalanceCents = 0;
  let totalCreditableCents = 0;

  // Resolve a GymDesk member id to the member/family importStaging created. A
  // miss means the member was not imported (inactive, unknown location, out of
  // scope) — the balance is skipped, not failed, and no record is written. The
  // location follows the resolved member's school (authoritative), not the
  // possibly blank location on the export row.
  const memberCache = new Map<string, { id: string; familyId: string; locationId: string } | null>();
  async function resolveMember(memberId: string): Promise<{ id: string; familyId: string; locationId: string } | null> {
    const id = String(memberId || '').trim();
    if (!id) return null;
    if (memberCache.has(id)) return memberCache.get(id)!;
    const found = await client.query(
      `select id, family_id, location_id from members where firebase_student_key = $1 limit 1`,
      [`gymdesk_${id}`],
    );
    const row = found.rows[0];
    const resolved = row
      ? { id: String(row.id), familyId: String(row.family_id), locationId: String(row.location_id) }
      : null;
    memberCache.set(id, resolved);
    return resolved;
  }

  for (const b of input.balances) {
    const memberId = String(b.memberId || '').trim();
    const householdId = String(b.householdId || '').trim();
    const accountKey = memberId || (householdId ? `H:${householdId}` : '');
    if (!accountKey) {
      rejected.push({
        memberId,
        householdId,
        reason: 'no_account_id',
        message: 'Balance row has neither a member nor a household id.',
      });
      continue;
    }

    // Attribute the balance to the imported member/family. A row whose member
    // was not imported is skipped unless keepUnmatched is set, in which case the
    // owed amount is still recorded with a null member id. The figures stay on
    // the per-row outcome so mig-validate can see what was dropped.
    const member = await resolveMember(memberId);
    const keepWithoutMember = !member && input.keepUnmatched === true && !!b.locationId;
    if (!member && !keepWithoutMember) {
      skipped += 1;
      outcomes.push({
        memberId,
        householdId,
        locationId: b.locationId,
        outcome: 'skipped',
        balanceCents: b.balanceCents,
        owedCents: b.balanceCents > 0 ? b.balanceCents : 0,
        accountCreditCents: b.balanceCents < 0 ? -b.balanceCents : 0,
        prepaidCreditCents: b.prepaidCreditsCents,
        creditableCents: (b.balanceCents < 0 ? -b.balanceCents : 0) + b.prepaidCreditsCents,
        memberDbId: null,
        familyId: null,
        reason: memberId ? 'member_not_imported' : 'no_member_id',
      });
      continue;
    }

    const locationId = member?.locationId || b.locationId;
    // Preserve the GymDesk balance verbatim (signed) and split it into its two
    // non-negative halves so a debit (owes) and a credit are unambiguous.
    const balanceCents = b.balanceCents;
    const owedCents = balanceCents > 0 ? balanceCents : 0;
    const accountCreditCents = balanceCents < 0 ? -balanceCents : 0;
    const prepaidCreditCents = b.prepaidCreditsCents;
    const creditableCents = accountCreditCents + prepaidCreditCents;
    // Any carried credit maps onto the tuition-credit ledger a later gated step
    // would consume. We only record the reason, never the tuition_credits row.
    const creditReason = creditableCents > 0 ? 'adjustment' : null;

    const existing = await client.query(
      `select gymdesk_member_id, gymdesk_household_id, member_id, family_id, balance_cents,
              owed_cents, account_credit_cents, prepaid_credit_cents, creditable_cents,
              credit_reason, as_of
       from imported_account_balances
       where location_id = $1 and gymdesk_account_key = $2
       limit 1`,
      [locationId, accountKey],
    );

    const next = {
      gymdesk_member_id: memberId || null,
      gymdesk_household_id: householdId || null,
      member_id: member?.id ?? null,
      family_id: member?.familyId ?? null,
      balance_cents: balanceCents,
      owed_cents: owedCents,
      account_credit_cents: accountCreditCents,
      prepaid_credit_cents: prepaidCreditCents,
      creditable_cents: creditableCents,
      credit_reason: creditReason,
      as_of: b.asOf,
    };

    let outcome: BalanceOutcome;
    const prev = existing.rows[0];
    if (!prev) {
      await client.query(
        `insert into imported_account_balances
           (location_id, gymdesk_account_key, gymdesk_member_id, gymdesk_household_id, member_id, family_id,
            balance_cents, owed_cents, account_credit_cents, prepaid_credit_cents, creditable_cents,
            credit_reason, as_of)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          locationId, accountKey, next.gymdesk_member_id, next.gymdesk_household_id, next.member_id,
          next.family_id, next.balance_cents, next.owed_cents, next.account_credit_cents,
          next.prepaid_credit_cents, next.creditable_cents, next.credit_reason, next.as_of,
        ],
      );
      outcome = 'inserted';
      inserted += 1;
    } else if (!balanceRowMatches(prev, next)) {
      await client.query(
        `update imported_account_balances set
           gymdesk_member_id = $3, gymdesk_household_id = $4, member_id = $5, family_id = $6,
           balance_cents = $7, owed_cents = $8, account_credit_cents = $9, prepaid_credit_cents = $10,
           creditable_cents = $11, credit_reason = $12, as_of = $13, imported_at = now()
         where location_id = $1 and gymdesk_account_key = $2`,
        [
          locationId, accountKey, next.gymdesk_member_id, next.gymdesk_household_id, next.member_id,
          next.family_id, next.balance_cents, next.owed_cents, next.account_credit_cents,
          next.prepaid_credit_cents, next.creditable_cents, next.credit_reason, next.as_of,
        ],
      );
      outcome = 'updated';
      updated += 1;
    } else {
      outcome = 'unchanged';
      unchanged += 1;
    }

    totalBalanceCents += balanceCents;
    totalCreditableCents += creditableCents;

    outcomes.push({
      memberId,
      householdId,
      locationId,
      outcome,
      balanceCents,
      owedCents,
      accountCreditCents,
      prepaidCreditCents,
      creditableCents,
      memberDbId: member?.id ?? null,
      familyId: member?.familyId ?? null,
    });
  }

  const summary: AccountBalancesSummary = {
    inserted,
    updated,
    unchanged,
    skipped,
    totalBalanceCents,
    totalCreditableCents,
    rejected,
    parserRejected: input.parserRejected || [],
    outcomes,
  };
  await client.query(
    `insert into import_runs (source, status, summary, finished_at) values ('gymdesk-account-balances', 'ok', $1::jsonb, now())`,
    [JSON.stringify(summary)],
  );
  return summary;
}

// ---------------------------------------------------------------------------
// Family → CIM profile link (mig-cim-link).
//
// importStaging has already created the members and the identity crosswalk
// keyed by the GymDesk member id. This pass records, for every imported member,
// which Authorize.net CIM customer profile will draft their recurring billing at
// cutover — or that none was found. It drives off the migrated members (so an
// UNLINKED member is recorded, never fabricated), maps them to the offline CIM
// export with planCimLinks (merchantCustomerId == GymDesk id on the same school),
// and writes one imported_cim_links row per member per school: a linked row with
// the customer/payment profile ids and masked brand/last-4/exp, or an unlinked
// row with the reason (no_profile / no_payment_method).
//
// It is RECORD-ONLY. It never writes payment_profiles, never touches memberships
// or any charge path, never calls the network, and stores no card number — the
// confirmed charge link stays the hand-verified crosswalk's job (payment-link.ts
// importPaymentCrosswalk). It is idempotent on (location, GymDesk member id): a
// re-run of the same export writes nothing new and never duplicates a link.
// ---------------------------------------------------------------------------

export type CimLinkOutcome = 'linked' | 'updated' | 'unchanged' | 'unlinked' | 'rejected';

export type CimLinkLoadOutcome = {
  gymdeskMemberId: string;
  locationId: string;
  /** Write disposition of this run: a new linked/unlinked row, an update, or no change. */
  outcome: CimLinkOutcome;
  /** The stored link state regardless of write disposition. */
  linkState: CimLinkState;
  unlinkedReason: CimUnlinkedReason | null;
  customerProfileId: string | null;
  paymentProfileId: string | null;
  methodType: 'card' | 'bank' | null;
  brand: string | null;
  last4: string | null;
  expMonth: number | null;
  expYear: number | null;
  memberDbId: string;
  familyId: string;
};

export type CimLinksSummary = {
  /** Imported members mapped to a usable CIM payment method (customer + payment profile). */
  linked: number;
  /** Imported members with no usable method: no_profile or no_payment_method. */
  unlinked: number;
  /** Rows a re-run changed in place. */
  updated: number;
  /** Rows a re-run left untouched. */
  unchanged: number;
  /** CIM customer profiles that matched no imported member, for mig-validate. */
  orphanProfiles: string[];
  /** Malformed CIM export entries the normalizer rejected (passed through). */
  rejected: CimProfileRejection[];
  outcomes: CimLinkLoadOutcome[];
};

/** True when the stored CIM link row already holds exactly what this run would write. */
function cimLinkRowMatches(prev: Record<string, unknown>, next: {
  member_id: string;
  family_id: string;
  link_state: string;
  unlinked_reason: string | null;
  customer_profile_id: string | null;
  payment_profile_id: string | null;
  method_type: string | null;
  brand: string | null;
  card_last4: string | null;
  exp_month: number | null;
  exp_year: number | null;
}): boolean {
  const sameStr = (a: unknown, b: string | null) => (a == null ? null : String(a)) === b;
  const sameInt = (a: unknown, b: number | null) => (a == null ? null : Number(a)) === b;
  return (
    sameStr(prev.member_id, next.member_id) &&
    sameStr(prev.family_id, next.family_id) &&
    sameStr(prev.link_state, next.link_state) &&
    sameStr(prev.unlinked_reason, next.unlinked_reason) &&
    sameStr(prev.customer_profile_id, next.customer_profile_id) &&
    sameStr(prev.payment_profile_id, next.payment_profile_id) &&
    sameStr(prev.method_type, next.method_type) &&
    sameStr(prev.brand, next.brand) &&
    sameStr(prev.card_last4, next.card_last4) &&
    sameInt(prev.exp_month, next.exp_month) &&
    sameInt(prev.exp_year, next.exp_year)
  );
}

export async function importCimLinks(client: Db, input: {
  profiles: CimProfile[];
  /** Normalizer rejections (from normalizeCimProfiles) to surface in the summary. */
  parserRejected?: CimProfileRejection[];
}): Promise<CimLinksSummary> {
  await client.query(`select crm_private.set_actor('import', '', '')`);

  // Every imported member, with the canonical school importStaging resolved and
  // the CRM member/family it created. This is the authoritative set to map, so a
  // member with no CIM profile is still recorded (unlinked), never dropped.
  const imported = await client.query(
    `select gymdesk_member_id, member_id, family_id, location_id
     from crm_private.identity_crosswalk
     where gymdesk_member_id is not null`,
  );
  const resolved = new Map<string, { memberDbId: string; familyId: string; locationId: string }>();
  for (const row of imported.rows) {
    const gymdeskMemberId = String(row.gymdesk_member_id || '').trim();
    if (!gymdeskMemberId || resolved.has(gymdeskMemberId)) continue;
    resolved.set(gymdeskMemberId, {
      memberDbId: String(row.member_id),
      familyId: String(row.family_id),
      locationId: String(row.location_id),
    });
  }

  const members = [...resolved.entries()].map(([memberId, m]) => ({ memberId, locationId: m.locationId }));
  const plan = planCimLinks(members, input.profiles);

  const outcomes: CimLinkLoadOutcome[] = [];
  let linked = 0;
  let unlinked = 0;
  let updated = 0;
  let unchanged = 0;

  // A payment method the family took off file stays off, whatever the export still lists.
  const removals = new Set((await client.query(
    `select family_id, merchant_location_id, customer_profile_id, payment_profile_id from payment_method_removals`,
  )).rows.map(r => `${r.family_id}|${r.merchant_location_id}|${r.customer_profile_id}|${r.payment_profile_id}`));

  for (const planned of plan.rows) {
    const member = resolved.get(planned.gymdeskMemberId);
    if (!member) continue; // planCimLinks only returns members we passed in.
    const removed = planned.linkState === 'linked' && removals.has(
      `${member.familyId}|${merchantAccountFor(planned.locationId).merchantLocationId}|${planned.customerProfileId}|${planned.paymentProfileId}`);
    const row = removed
      ? { ...planned, linkState: 'unlinked' as const, unlinkedReason: 'no_payment_method' as const, paymentProfileId: null }
      : planned;

    const next = {
      member_id: member.memberDbId,
      family_id: member.familyId,
      link_state: row.linkState,
      unlinked_reason: row.unlinkedReason,
      customer_profile_id: row.customerProfileId,
      payment_profile_id: row.paymentProfileId,
      method_type: row.methodType,
      brand: row.brand,
      card_last4: row.last4,
      exp_month: row.expMonth,
      exp_year: row.expYear,
    };

    const existing = await client.query(
      `select member_id, family_id, link_state, unlinked_reason, customer_profile_id,
              payment_profile_id, method_type, brand, card_last4, exp_month, exp_year
       from imported_cim_links
       where location_id = $1 and gymdesk_member_id = $2
       limit 1`,
      [row.locationId, row.gymdeskMemberId],
    );
    const prev = existing.rows[0];

    let outcome: CimLinkOutcome;
    if (!prev) {
      await client.query(
        `insert into imported_cim_links
           (location_id, gymdesk_member_id, member_id, family_id, link_state, unlinked_reason,
            customer_profile_id, payment_profile_id, method_type, brand, card_last4, exp_month, exp_year)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          row.locationId, row.gymdeskMemberId, next.member_id, next.family_id, next.link_state,
          next.unlinked_reason, next.customer_profile_id, next.payment_profile_id, next.method_type,
          next.brand, next.card_last4, next.exp_month, next.exp_year,
        ],
      );
      outcome = row.linkState === 'linked' ? 'linked' : 'unlinked';
    } else if (!cimLinkRowMatches(prev, next)) {
      await client.query(
        `update imported_cim_links set
           member_id = $3, family_id = $4, link_state = $5, unlinked_reason = $6,
           customer_profile_id = $7, payment_profile_id = $8, method_type = $9, brand = $10,
           card_last4 = $11, exp_month = $12, exp_year = $13, imported_at = now()
         where location_id = $1 and gymdesk_member_id = $2`,
        [
          row.locationId, row.gymdeskMemberId, next.member_id, next.family_id, next.link_state,
          next.unlinked_reason, next.customer_profile_id, next.payment_profile_id, next.method_type,
          next.brand, next.card_last4, next.exp_month, next.exp_year,
        ],
      );
      outcome = 'updated';
      updated += 1;
    } else {
      outcome = 'unchanged';
      unchanged += 1;
    }

    if (row.linkState === 'linked') linked += 1;
    else unlinked += 1;

    outcomes.push({
      gymdeskMemberId: row.gymdeskMemberId,
      locationId: row.locationId,
      outcome,
      linkState: row.linkState,
      unlinkedReason: row.unlinkedReason,
      customerProfileId: row.customerProfileId,
      paymentProfileId: row.paymentProfileId,
      methodType: row.methodType,
      brand: row.brand,
      last4: row.last4,
      expMonth: row.expMonth,
      expYear: row.expYear,
      memberDbId: member.memberDbId,
      familyId: member.familyId,
    });
  }

  const summary: CimLinksSummary = {
    linked,
    unlinked,
    updated,
    unchanged,
    orphanProfiles: plan.orphanProfiles,
    rejected: input.parserRejected || [],
    outcomes,
  };
  await client.query(
    `insert into import_runs (source, status, summary, finished_at) values ('gymdesk-cim-links', 'ok', $1::jsonb, now())`,
    [JSON.stringify(summary)],
  );
  return summary;
}

// ---------------------------------------------------------------------------
// Attendance (check-in) history and belt/rank history (mig-history).
//
// importStaging has already created the members, the identity crosswalk, and one
// current-rank event per member. This pass brings over the full GymDesk PAST so
// the CRM's progress tracking and the billing anchor read a real history instead
// of a blank slate:
//   - every class check-in, attributed to the migrated member, with its GymDesk
//     date (preserved verbatim) and location, into imported_checkins;
//   - the member's derived FIRST check-in date into imported_first_checkins — the
//     authoritative value a later, separately gated ops-firstcheckin step promotes
//     onto memberships.first_checkin_at. It is RECORDED here, never applied: this
//     loader never writes memberships and never changes billing behavior;
//   - every rank award, raw GymDesk belt resolved through resolveRank to the CRM
//     rank model, into imported_rank_history, with the latest award per member
//     flagged is_current (the current rank). The shipped member_rank_events table
//     is NOT written from here — the current rank is flagged, not clobbered, for a
//     later gated step to promote.
//
// It is RECORD-ONLY. It never charges, never calls the network, and never alters a
// shipped table (attendance, member_rank_events, memberships). Idempotent on a
// deterministic GymDesk ref (member + date + class for a check-in; member + rank +
// date for an award): a re-run of the same export updates in place and never
// duplicates a check-in or an award. Attendance is high-volume, so existing rows
// are read once per member (batched) and only changed rows are written.
// ---------------------------------------------------------------------------

/** GymDesk program labels that are not already a canonical rank program code. */
const RANK_PROGRAM_ALIASES: Record<string, string> = {
  tkd: 'songahm',
  taekwondo: 'songahm',
  'tae kwon do': 'songahm',
  songahm: 'songahm',
  mini: 'mini_tiger',
  'mini tiger': 'mini_tiger',
  'mini-tiger': 'mini_tiger',
  'mini tigers': 'mini_tiger',
  'mini-tigers': 'mini_tiger',
  tiger: 'tiger',
  tigers: 'tiger',
  ninja: 'goninja',
  'go ninja': 'goninja',
  'go ninja movement academy': 'goninja',
  'movement academy': 'goninja',
  goninja: 'goninja',
  legacy: 'legacy',
  'lvlup legacy': 'legacy',
  mpk: 'mpk',
  'mpk ranks': 'mpk',
  adp: 'adp',
  'athlete development program': 'adp',
  'lvlup ranks': 'songahm',
  'ata instructor certification': 'ata_instructor',
  'tiger leadership team': 'tiger_leaders',
};

/**
 * Resolve the GymDesk `program` label on a rank row to a canonical program code
 * resolveRank understands. A value that is already a known program code is used
 * as-is; a known alias maps; anything else falls back to Songahm (the default
 * taekwondo ladder), so an odd label never silently drops the award — it is
 * recorded, resolved where possible, and flagged where not.
 */
export function rankProgramCode(raw: string): string {
  const key = String(raw || '').trim().toLowerCase();
  if (key && programByCode(key)) return key;
  if (RANK_PROGRAM_ALIASES[key]) return RANK_PROGRAM_ALIASES[key];
  return 'songahm';
}

/** One rank award resolved through ranks.ts, with the current-rank flag set. */
export type RankHistoryResolved = {
  /** GymDesk member id. */
  memberId: string;
  rawRank: string;
  /** The canonical program code resolveRank was asked for. */
  program: string;
  /** resolveRank canonical id (e.g. songahm.yellow), or null when unresolved. */
  canonicalRankId: string | null;
  /** Rank-ladder position, or null when unresolved. */
  sortOrder: number | null;
  awardedOn: string | null;
  eventType: string;
  instructor: string;
  resolved: boolean;
  /** The latest award for this member — the current rank. */
  isCurrent: boolean;
  /** Deterministic GymDesk ref: rk:<member>:<rank>:<date>. */
  ref: string;
};

/**
 * Resolve a list of rank-award rows through ranks.ts and mark each member's
 * latest award as current. Pure and DB-free. The latest award is the one with the
 * greatest awarded date; a null date never outranks a real one, ties break by the
 * higher rank-ladder position and then the later row in the export, so out-of-order
 * export rows still yield the correct current rank. Input order is preserved.
 */
export function resolveImportedRank(programRaw: string, rankRaw: string, labelMap?: RankLabelMap): {
  program: string;
  rank: RankDef | null;
} {
  const mapped = labelMap?.lookup(programRaw, rankRaw) || null;
  if (mapped) {
    const fromMap = rankById(mapped.canonicalId);
    if (fromMap) return { program: mapped.program || fromMap.program, rank: fromMap };
  }
  const program = rankProgramCode(mapped?.program || programRaw);
  const match = rankRaw ? resolveRank(program, rankRaw) : null;
  return { program, rank: match?.rank || null };
}

export function unmappedRankLabels(rows: RankHistoryRow[], labelMap?: RankLabelMap): { school: string; program: string; label: string; count: number }[] {
  const counts = new Map<string, { school: string; program: string; label: string; count: number }>();
  for (const row of rows) {
    const label = String(row.rank || '').trim();
    if (!label) continue;
    const resolved = resolveImportedRank(row.program, label, labelMap);
    if (resolved.rank) continue;
    const school = row.locationId || 'unknown';
    const key = `${school}\0${resolved.program}\0${label.toLowerCase()}`;
    const held = counts.get(key);
    if (held) held.count += 1;
    else counts.set(key, { school, program: resolved.program, label, count: 1 });
  }
  return [...counts.values()].sort((a, b) => `${a.school}\0${a.label}`.localeCompare(`${b.school}\0${b.label}`));
}

export function planRankHistory(rows: RankHistoryRow[], labelMap?: RankLabelMap): RankHistoryResolved[] {
  const resolved: RankHistoryResolved[] = rows.map((row, index) => {
    const memberId = String(row.memberId || '').trim();
    const found = resolveImportedRank(row.program, row.rank, labelMap);
    const program = found.program;
    const rank = found.rank;
    return {
      memberId,
      rawRank: row.rank,
      program,
      canonicalRankId: rank?.canonicalId ?? null,
      sortOrder: rank?.sortOrder ?? null,
      awardedOn: row.awardedOn,
      eventType: row.type || 'promotion',
      instructor: row.instructor || '',
      resolved: rank != null,
      isCurrent: false,
      ref: `rk:${memberId}:${slug(row.rank)}:${row.awardedOn || 'nodate'}`,
      _index: index,
    } as RankHistoryResolved & { _index: number };
  });

  // Pick the current award per member. A later date wins; a null date never beats
  // a real one; ties go to the higher ladder position, then the later export row.
  const currentByMember = new Map<string, RankHistoryResolved & { _index: number }>();
  for (const r of resolved as (RankHistoryResolved & { _index: number })[]) {
    if (!r.memberId) continue;
    const held = currentByMember.get(r.memberId);
    if (!held || rankIsLater(r, held)) currentByMember.set(r.memberId, r);
  }
  for (const [, r] of currentByMember) r.isCurrent = true;

  // Drop the private sort index before returning.
  return resolved.map(({ ...rest }) => {
    delete (rest as { _index?: number })._index;
    return rest;
  });
}

/** True when award `a` is a later promotion than award `b` (see planRankHistory). */
function rankIsLater(
  a: RankHistoryResolved & { _index: number },
  b: RankHistoryResolved & { _index: number },
): boolean {
  const ad = a.awardedOn;
  const bd = b.awardedOn;
  if (ad !== bd) {
    if (ad == null) return false;
    if (bd == null) return true;
    return ad > bd;
  }
  const as = a.sortOrder ?? -1;
  const bs = b.sortOrder ?? -1;
  if (as !== bs) return as > bs;
  return a._index > b._index;
}

export type CheckinOutcome = 'inserted' | 'updated' | 'unchanged' | 'skipped';
export type RankHistoryOutcome = 'inserted' | 'updated' | 'unchanged' | 'skipped';

export type CheckinLoadOutcome = {
  /** GymDesk member id. */
  memberId: string;
  locationId: string;
  checkinOn: string;
  className: string;
  outcome: CheckinOutcome;
  reason?: string;
};

export type RankHistoryLoadOutcome = {
  /** GymDesk member id. */
  memberId: string;
  locationId: string;
  rawRank: string;
  canonicalRankId: string | null;
  awardedOn: string | null;
  resolved: boolean;
  isCurrent: boolean;
  outcome: RankHistoryOutcome;
  reason?: string;
};

/** The derived first-attendance record ops-firstcheckin would anchor billing to. */
export type FirstCheckinRecord = {
  memberId: string;
  locationId: string;
  firstCheckinOn: string;
  lastCheckinOn: string;
  checkinCount: number;
};

/** The current (latest) rank per member, for mig-validate. */
export type CurrentRankRecord = {
  memberId: string;
  locationId: string;
  canonicalRankId: string | null;
  rawRank: string;
  awardedOn: string | null;
  resolved: boolean;
};

export type AttendanceRankHistorySummary = {
  checkinsInserted: number;
  checkinsUpdated: number;
  checkinsUnchanged: number;
  checkinsSkipped: number;
  ranksInserted: number;
  ranksUpdated: number;
  ranksUnchanged: number;
  ranksSkipped: number;
  /** Recorded rank rows whose belt did not resolve in its program (flagged, kept). */
  ranksUnresolved: number;
  /** Distinct migrated members that got at least one recorded check-in. */
  membersWithCheckins: number;
  /** Distinct migrated members that got at least one recorded rank award. */
  membersWithRankHistory: number;
  /** Derived first-check-in per member — the ops-firstcheckin sink mirror. */
  firstCheckins: FirstCheckinRecord[];
  /** Current (latest) rank per member. */
  currentRanks: CurrentRankRecord[];
  /** Parser rejections for the check-in export (passed through for visibility). */
  checkinRejected: ExportRejection[];
  /** Parser rejections for the rank-history export (passed through). */
  rankRejected: ExportRejection[];
  /**
   * Per-check-in outcomes. Returned for tests/mig-validate; NOT persisted into
   * import_runs (the durable per-check-in record is the imported_checkins table),
   * since attendance is high-volume.
   */
  checkinOutcomes: CheckinLoadOutcome[];
  /** Per-award outcomes. Returned for tests/mig-validate; not persisted. */
  rankOutcomes: RankHistoryLoadOutcome[];
};

type ResolvedHistMember = { id: string; familyId: string; locationId: string } | null;

/** True when the stored check-in row already holds exactly what this run would write. */
function checkinRowMatches(prev: Record<string, unknown>, next: {
  location_id: string;
  member_id: string;
  family_id: string;
  checkin_on: string;
  class_name: string | null;
  program: string | null;
  instructor: string | null;
}): boolean {
  const sameStr = (a: unknown, b: string | null) => (a == null ? null : String(a)) === b;
  const sameDate = (a: unknown, b: string | null) => isoOrNull(a) === b;
  return (
    sameStr(prev.location_id, next.location_id) &&
    String(prev.member_id ?? '') === next.member_id &&
    sameStr(prev.family_id, next.family_id) &&
    sameDate(prev.checkin_on, next.checkin_on) &&
    sameStr(prev.class_name, next.class_name) &&
    sameStr(prev.program, next.program) &&
    sameStr(prev.instructor, next.instructor)
  );
}

/** True when the stored rank-history row already holds exactly what this run would write. */
function rankHistoryRowMatches(prev: Record<string, unknown>, next: {
  location_id: string;
  member_id: string;
  family_id: string;
  raw_rank: string;
  program: string | null;
  canonical_rank_id: string | null;
  rank_id: string | null;
  sort_order: number | null;
  awarded_on: string | null;
  event_type: string | null;
  instructor: string | null;
  resolved: boolean;
  is_current: boolean;
}): boolean {
  const sameStr = (a: unknown, b: string | null) => (a == null ? null : String(a)) === b;
  const sameInt = (a: unknown, b: number | null) => toIntOrNull(a) === b;
  const sameDate = (a: unknown, b: string | null) => isoOrNull(a) === b;
  const sameBool = (a: unknown, b: boolean) => (a === true || a === 'true' || a === 't') === b;
  return (
    sameStr(prev.location_id, next.location_id) &&
    String(prev.member_id ?? '') === next.member_id &&
    sameStr(prev.family_id, next.family_id) &&
    sameStr(prev.raw_rank, next.raw_rank) &&
    sameStr(prev.program, next.program) &&
    sameStr(prev.canonical_rank_id, next.canonical_rank_id) &&
    sameStr(prev.rank_id, next.rank_id) &&
    sameInt(prev.sort_order, next.sort_order) &&
    sameDate(prev.awarded_on, next.awarded_on) &&
    sameStr(prev.event_type, next.event_type) &&
    sameStr(prev.instructor, next.instructor) &&
    sameBool(prev.resolved, next.resolved) &&
    sameBool(prev.is_current, next.is_current)
  );
}

/**
 * Load each migrated member's attendance history, derived first check-in, and
 * belt/rank history. Call it after importStaging, in the same transaction. Writes
 * only imported_checkins / imported_first_checkins / imported_rank_history rows
 * through the caller; opens no network connection, never writes memberships,
 * member_rank_events, or the attendance table, and never charges.
 */
export async function importAttendanceAndRankHistory(client: Db, input: {
  checkins: CheckinRow[];
  rankHistory: RankHistoryRow[];
  /** Parser rejections (from parseCheckinsCsv) to surface in the summary. */
  checkinRejected?: ExportRejection[];
  /** Parser rejections (from parseRankHistoryCsv) to surface in the summary. */
  rankRejected?: ExportRejection[];
  /** Approved GymDesk belt labels. Unmapped labels stay on the row with resolved false. */
  rankLabelMap?: RankLabelMap;
  /** Update a check-in whose GymDesk ref already exists, instead of skipping it. */
  refresh?: boolean;
}): Promise<AttendanceRankHistorySummary> {
  await client.query(`select crm_private.set_actor('import', '', '')`);

  // Resolve a GymDesk member id to the member/family importStaging created. A miss
  // means the member was not imported (inactive, unknown location, out of scope) —
  // their check-ins/awards are skipped, not failed, and nothing is written.
  const memberCache = new Map<string, ResolvedHistMember>();
  async function resolveMember(memberId: string): Promise<ResolvedHistMember> {
    const id = String(memberId || '').trim();
    if (!id) return null;
    if (memberCache.has(id)) return memberCache.get(id)!;
    const found = await client.query(
      `select id, family_id, location_id from members where firebase_student_key = $1 limit 1`,
      [`gymdesk_${id}`],
    );
    const row = found.rows[0];
    const resolved: ResolvedHistMember = row
      ? { id: String(row.id), familyId: String(row.family_id), locationId: String(row.location_id) }
      : null;
    memberCache.set(id, resolved);
    return resolved;
  }

  // ---- attendance / check-ins ----------------------------------------------
  const checkinOutcomes: CheckinLoadOutcome[] = [];
  const firstCheckins: FirstCheckinRecord[] = [];
  let checkinsInserted = 0;
  let checkinsUpdated = 0;
  let checkinsUnchanged = 0;
  let checkinsSkipped = 0;

  // Group the check-ins by GymDesk member id, preserving order, so existing rows
  // are read once per member (batched) rather than once per check-in.
  const checkinsByMember = new Map<string, CheckinRow[]>();
  for (const c of input.checkins) {
    const id = String(c.memberId || '').trim();
    if (!id) continue; // the parser already rejected blank-id rows.
    const list = checkinsByMember.get(id);
    if (list) list.push(c);
    else checkinsByMember.set(id, [c]);
  }

  for (const [memberId, list] of checkinsByMember) {
    const member = await resolveMember(memberId);
    if (!member) {
      for (const c of list) {
        checkinsSkipped += 1;
        checkinOutcomes.push({
          memberId,
          locationId: c.locationId || '',
          checkinOn: c.date,
          className: c.className,
          outcome: 'skipped',
          reason: 'member_not_imported',
        });
      }
      continue;
    }

    // One batched read of this member's existing check-ins, keyed by ref.
    const existing = await client.query(
      `select gymdesk_ref, location_id, member_id, family_id, checkin_on, class_name, program, instructor
       from imported_checkins where member_id = $1`,
      [member.id],
    );
    const existingByRef = new Map<string, Record<string, unknown>>();
    // Every check-in date this member has on record, keyed by ref, so the derived
    // first/last/count span the full history (existing rows plus new ones) and a
    // re-run that adds nothing leaves them unchanged.
    const datesByRef = new Map<string, string>();
    for (const row of existing.rows) {
      const ref = String(row.gymdesk_ref);
      existingByRef.set(ref, row);
      const on = isoOrNull(row.checkin_on);
      if (on) datesByRef.set(ref, on);
    }

    for (const c of list) {
      // The check-in's own school (where they trained) is authoritative; fall back
      // to the member's home school so the row always has a valid location.
      const locationId = c.locationId || member.locationId;
      const ref = importedCheckinRef({
        memberId,
        locationId,
        date: c.date,
        className: c.className,
        program: c.program,
        checkinTime: c.checkinTime,
      });
      const next = {
        location_id: locationId,
        member_id: member.id,
        family_id: member.familyId,
        checkin_on: c.date,
        class_name: c.className || null,
        program: c.program || null,
        instructor: c.instructor || null,
      };

      const prev = existingByRef.get(ref);
      let outcome: CheckinOutcome;
      if (!prev) {
        const insertedCheckin = await client.query(
          `insert into imported_checkins
             (location_id, gymdesk_member_id, member_id, family_id, gymdesk_ref,
              checkin_on, class_name, program, instructor)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           on conflict (gymdesk_ref) do nothing
           returning gymdesk_ref`,
          [
            next.location_id, memberId, next.member_id, next.family_id, ref,
            next.checkin_on, next.class_name, next.program, next.instructor,
          ],
        );
        if (!insertedCheckin.rowCount && input.refresh) {
          await client.query(
            `update imported_checkins set
               location_id = $2, gymdesk_member_id = $3, member_id = $4, family_id = $5,
               checkin_on = $6, class_name = $7, program = $8, instructor = $9, imported_at = now()
             where gymdesk_ref = $1`,
            [
              ref, next.location_id, memberId, next.member_id, next.family_id,
              next.checkin_on, next.class_name, next.program, next.instructor,
            ],
          );
        }
        outcome = 'inserted';
        checkinsInserted += 1;
      } else if (!checkinRowMatches(prev, next)) {
        await client.query(
          `update imported_checkins set
             location_id = $3, family_id = $4, checkin_on = $5, class_name = $6,
             program = $7, instructor = $8, imported_at = now()
           where gymdesk_ref = $1 and member_id = $2`,
          [ref, next.member_id, next.location_id, next.family_id, next.checkin_on,
           next.class_name, next.program, next.instructor],
        );
        outcome = 'updated';
        checkinsUpdated += 1;
      } else {
        outcome = 'unchanged';
        checkinsUnchanged += 1;
      }
      // The ref de-dupes repeats of the same check-in (existing or within this
      // run), so each distinct check-in contributes once to the derivation.
      if (!existingByRef.has(ref)) existingByRef.set(ref, { ...next, gymdesk_ref: ref });
      datesByRef.set(ref, c.date);

      checkinOutcomes.push({
        memberId,
        locationId,
        checkinOn: c.date,
        className: c.className,
        outcome,
      });
    }

    // Derive and record the member's first check-in — the ops-firstcheckin anchor
    // value — across their full attendance history. Keyed on the member's home
    // school. Read-then-write so a re-run that adds no new check-ins leaves the
    // record untouched.
    const allDates = [...datesByRef.values()].sort();
    const firstOn = allDates[0] || null;
    const lastOn = allDates[allDates.length - 1] || null;
    const count = allDates.length;
    if (firstOn && lastOn) {
      const existingFc = await client.query(
        `select first_checkin_on, last_checkin_on, checkin_count
         from imported_first_checkins where location_id = $1 and gymdesk_member_id = $2 limit 1`,
        [member.locationId, memberId],
      );
      const fcPrev = existingFc.rows[0];
      const sameFc = fcPrev
        && isoOrNull(fcPrev.first_checkin_on) === firstOn
        && isoOrNull(fcPrev.last_checkin_on) === lastOn
        && toIntOrNull(fcPrev.checkin_count) === count;
      if (!fcPrev) {
        await client.query(
          `insert into imported_first_checkins
             (location_id, gymdesk_member_id, member_id, family_id,
              first_checkin_on, last_checkin_on, checkin_count)
           values ($1, $2, $3, $4, $5, $6, $7)
           on conflict (location_id, gymdesk_member_id) do nothing`,
          [member.locationId, memberId, member.id, member.familyId, firstOn, lastOn, count],
        );
      } else if (!sameFc) {
        await client.query(
          `update imported_first_checkins set
             member_id = $3, family_id = $4, first_checkin_on = $5, last_checkin_on = $6,
             checkin_count = $7, imported_at = now()
           where location_id = $1 and gymdesk_member_id = $2`,
          [member.locationId, memberId, member.id, member.familyId, firstOn, lastOn, count],
        );
      }
      firstCheckins.push({
        memberId,
        locationId: member.locationId,
        firstCheckinOn: firstOn,
        lastCheckinOn: lastOn,
        checkinCount: count,
      });
    }
  }

  // ---- belt / rank history --------------------------------------------------
  const rankOutcomes: RankHistoryLoadOutcome[] = [];
  const currentRanks: CurrentRankRecord[] = [];
  let ranksInserted = 0;
  let ranksUpdated = 0;
  let ranksUnchanged = 0;
  let ranksSkipped = 0;
  let ranksUnresolved = 0;
  let membersWithRankHistory = 0;

  const planned = planRankHistory(input.rankHistory, input.rankLabelMap);
  const ranksByMember = new Map<string, RankHistoryResolved[]>();
  for (const r of planned) {
    if (!r.memberId) continue;
    const list = ranksByMember.get(r.memberId);
    if (list) list.push(r);
    else ranksByMember.set(r.memberId, [r]);
  }

  // Resolve a canonical rank id to the CRM ranks.id once each.
  const rankIdCache = new Map<string, string | null>();
  async function resolveRankId(canonicalId: string | null): Promise<string | null> {
    if (!canonicalId) return null;
    if (rankIdCache.has(canonicalId)) return rankIdCache.get(canonicalId)!;
    const found = await client.query(`select id from ranks where canonical_id = $1`, [canonicalId]);
    const id = found.rows[0]?.id != null ? String(found.rows[0].id) : null;
    rankIdCache.set(canonicalId, id);
    return id;
  }

  for (const [memberId, list] of ranksByMember) {
    const member = await resolveMember(memberId);
    if (!member) {
      for (const r of list) {
        ranksSkipped += 1;
        rankOutcomes.push({
          memberId,
          locationId: '',
          rawRank: r.rawRank,
          canonicalRankId: r.canonicalRankId,
          awardedOn: r.awardedOn,
          resolved: r.resolved,
          isCurrent: r.isCurrent,
          outcome: 'skipped',
          reason: 'member_not_imported',
        });
        if (r.isCurrent) {
          currentRanks.push({
            memberId,
            locationId: '',
            canonicalRankId: r.canonicalRankId,
            rawRank: r.rawRank,
            awardedOn: r.awardedOn,
            resolved: r.resolved,
          });
        }
      }
      continue;
    }
    membersWithRankHistory += 1;

    const existing = await client.query(
      `select gymdesk_ref, location_id, member_id, family_id, raw_rank, program,
              canonical_rank_id, rank_id, sort_order, awarded_on, event_type, instructor,
              resolved, is_current
       from imported_rank_history where member_id = $1`,
      [member.id],
    );
    const existingByRef = new Map<string, Record<string, unknown>>();
    for (const row of existing.rows) existingByRef.set(String(row.gymdesk_ref), row);

    for (const r of list) {
      if (!r.resolved) ranksUnresolved += 1;
      const rankId = await resolveRankId(r.canonicalRankId);
      const next = {
        location_id: member.locationId,
        member_id: member.id,
        family_id: member.familyId,
        raw_rank: r.rawRank,
        program: r.program || null,
        canonical_rank_id: r.canonicalRankId,
        rank_id: rankId,
        sort_order: r.sortOrder,
        awarded_on: r.awardedOn,
        event_type: r.eventType || null,
        instructor: r.instructor || null,
        resolved: r.resolved,
        is_current: r.isCurrent,
      };

      const prev = existingByRef.get(r.ref);
      let outcome: RankHistoryOutcome;
      if (!prev) {
        await client.query(
          `insert into imported_rank_history
             (location_id, gymdesk_member_id, member_id, family_id, gymdesk_ref, raw_rank,
              program, canonical_rank_id, rank_id, sort_order, awarded_on, event_type,
              instructor, resolved, is_current)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
           on conflict (gymdesk_ref) do nothing`,
          [
            next.location_id, memberId, next.member_id, next.family_id, r.ref, next.raw_rank,
            next.program, next.canonical_rank_id, next.rank_id, next.sort_order, next.awarded_on,
            next.event_type, next.instructor, next.resolved, next.is_current,
          ],
        );
        outcome = 'inserted';
        ranksInserted += 1;
      } else if (!rankHistoryRowMatches(prev, next)) {
        await client.query(
          `update imported_rank_history set
             location_id = $3, family_id = $4, raw_rank = $5, program = $6, canonical_rank_id = $7,
             rank_id = $8, sort_order = $9, awarded_on = $10, event_type = $11, instructor = $12,
             resolved = $13, is_current = $14, imported_at = now()
           where gymdesk_ref = $1 and member_id = $2`,
          [
            r.ref, next.member_id, next.location_id, next.family_id, next.raw_rank, next.program,
            next.canonical_rank_id, next.rank_id, next.sort_order, next.awarded_on, next.event_type,
            next.instructor, next.resolved, next.is_current,
          ],
        );
        outcome = 'updated';
        ranksUpdated += 1;
      } else {
        outcome = 'unchanged';
        ranksUnchanged += 1;
      }

      rankOutcomes.push({
        memberId,
        locationId: member.locationId,
        rawRank: r.rawRank,
        canonicalRankId: r.canonicalRankId,
        awardedOn: r.awardedOn,
        resolved: r.resolved,
        isCurrent: r.isCurrent,
        outcome,
      });
      if (r.isCurrent) {
        currentRanks.push({
          memberId,
          locationId: member.locationId,
          canonicalRankId: r.canonicalRankId,
          rawRank: r.rawRank,
          awardedOn: r.awardedOn,
          resolved: r.resolved,
        });
      }
    }
  }

  const summary: AttendanceRankHistorySummary = {
    checkinsInserted,
    checkinsUpdated,
    checkinsUnchanged,
    checkinsSkipped,
    ranksInserted,
    ranksUpdated,
    ranksUnchanged,
    ranksSkipped,
    ranksUnresolved,
    membersWithCheckins: firstCheckins.length,
    membersWithRankHistory,
    firstCheckins,
    currentRanks,
    checkinRejected: input.checkinRejected || [],
    rankRejected: input.rankRejected || [],
    checkinOutcomes,
    rankOutcomes,
  };

  // Persist counts, the first-check-in rollup, current ranks, and rejections, but
  // NOT the per-check-in / per-award outcome arrays: the durable per-row record is
  // the imported_checkins / imported_rank_history tables, and attendance is
  // high-volume. mig-validate reconciles from the tables and this rollup.
  const persisted = {
    checkinsInserted,
    checkinsUpdated,
    checkinsUnchanged,
    checkinsSkipped,
    ranksInserted,
    ranksUpdated,
    ranksUnchanged,
    ranksSkipped,
    ranksUnresolved,
    membersWithCheckins: firstCheckins.length,
    membersWithRankHistory,
    firstCheckins,
    currentRanks,
    checkinRejected: input.checkinRejected || [],
    rankRejected: input.rankRejected || [],
  };
  await client.query(
    `insert into import_runs (source, status, summary, finished_at) values ('gymdesk-attendance-rank-history', 'ok', $1::jsonb, now())`,
    [JSON.stringify(persisted)],
  );
  return summary;
}
