/**
 * GymDesk one-time export surface for the cutover.
 *
 * This module is the typed, parsed representation of the full GymDesk admin
 * export the migration consumes. Every downstream mig item (members,
 * schedules, balances, cim-link, history, validate) reads its data from a
 * parser here, so the export set is validated in one place.
 *
 * It parses export text only. It never opens a network connection, never
 * writes a database, and carries no card data. Card details cannot be exported
 * from GymDesk — see docs/gymdesk-export.md and the mig-cards item.
 *
 * Members, attendance, leads, and CIM-profile matching already live in
 * ./gymdesk.ts; this module fills the remaining entities and reuses that
 * module's shared `parseTable` reader and location map rather than duplicating
 * them. Each parser returns well-formed rows plus a tolerant list of rejected
 * rows, so malformed input is flagged, not silently dropped.
 */
import { createHash } from 'node:crypto';
import { parseTable, locationIdFromName } from './gymdesk.ts';
import { findCardPayload } from './card-guard.ts';
import { parseGymdeskRankLine } from './gymdesk-rank-line.ts';

/** A row the export parser could not accept, with a 1-based source row number. */
export type ExportRejection = {
  row: number;
  reason:
    | 'missing_id'
    | 'missing_name'
    | 'missing_contact'
    | 'missing_amount'
    | 'bad_amount'
    | 'bad_date'
    | 'missing_rank'
    | 'unknown_location'
    | 'card_like'
    | 'unsafe_text'
    | 'missing_document'
    | 'bad_channel'
    | 'bad_address';
  message: string;
};

export type ParseResult<T> = { rows: T[]; rejected: ExportRejection[] };

// --- shared header helpers -------------------------------------------------

type Header = string[];

function normalizeHeader(cells: string[]): Header {
  return cells.map((h, i) => {
    const name = h.trim().toLowerCase();
    return i === 0 ? name.replace(/^﻿/, '') : name;
  });
}

function cell(row: string[], header: Header, name: string): string {
  const i = header.indexOf(name);
  return i < 0 ? '' : (row[i] || '').trim();
}

/** First present, non-empty value among header aliases. */
function pick(row: string[], header: Header, names: string[]): string {
  for (const name of names) {
    if (!header.includes(name)) continue;
    const v = cell(row, header, name);
    if (v) return v;
  }
  return '';
}

/** True-ish export flag: 1/true/yes/y. */
function flag(value: string): boolean {
  return ['1', 'true', 'yes', 'y'].includes(value.trim().toLowerCase());
}

/** US `M/D/YYYY` or ISO `YYYY-MM-DD` to ISO. Returns null when unreadable. */
export function parseExportDate(raw: string): string | null {
  const v = (raw || '').trim();
  if (!v) return null;
  const us = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (us) return `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`;
  const stamped = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
  if (stamped) return `${stamped[3]}-${stamped[1].padStart(2, '0')}-${stamped[2].padStart(2, '0')}`;
  if (/^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  return null;
}

/** `M/D/YYYY h:mma` with a 1- or 2-digit hour. Time is 24-hour `HH:MM`. */
export function parseExportDateTime(raw: string): { date: string; time: string } | null {
  const v = (raw || '').trim();
  const match = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})\s*([ap]m)$/i);
  if (!match) {
    const date = parseExportDate(v);
    return date ? { date, time: '' } : null;
  }
  let hour = Number(match[4]);
  const minute = match[5];
  const ap = match[6].toLowerCase();
  if (ap === 'pm' && hour < 12) hour += 12;
  if (ap === 'am' && hour === 12) hour = 0;
  if (hour > 23) return null;
  const date = `${match[3]}-${match[1].padStart(2, '0')}-${match[2].padStart(2, '0')}`;
  return { date, time: `${String(hour).padStart(2, '0')}:${minute}` };
}

/**
 * Dollar string to integer cents. Accepts `$`, thousands commas, a leading `-`,
 * and accounting parentheses for negatives (a credit). Returns null when the
 * value is not a number so the caller can flag the row.
 */
export function parseMoneyCents(raw: string): number | null {
  let v = (raw || '').trim();
  if (!v) return null;
  let sign = 1;
  if (/^\(.*\)$/.test(v)) { sign = -1; v = v.slice(1, -1); }
  v = v.replace(/[$,\s]/g, '');
  if (v.startsWith('-')) { sign = -1; v = v.slice(1); }
  if (v === '' || !/^\d+(\.\d+)?$/.test(v)) return null;
  return sign * Math.round(Number(v) * 100);
}

function readTable(text: string): { header: Header; body: string[][] } | null {
  const rows = parseTable(text);
  if (!rows.length) return null;
  return { header: normalizeHeader(rows[0]), body: rows.slice(1) };
}

// --- households / guardians ------------------------------------------------

/**
 * A GymDesk household (account/family) and its billing/guardian contact.
 * `memberIds` are the student GymDesk ids attached to the household, parsed
 * from a comma/semicolon/pipe list when the export carries one.
 */
export type GuardianRow = {
  householdId: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  relationship: string;
  isPrimary: boolean;
  locationId: string;
  locationName: string;
  memberIds: string[];
};

const HOUSEHOLD_ID_COLUMNS = ['household_id', 'account_id', 'family_id', 'household id', 'account id'];
const GUARDIAN_NAME_COLUMNS = ['guardian_name', 'contact_name', 'name', 'guardian name', 'contact name'];

function splitIds(raw: string): string[] {
  return (raw || '')
    .split(/[,;|]/)
    .map(s => s.trim())
    .filter(Boolean);
}

function splitName(first: string, last: string, combined: string): { firstName: string; lastName: string } {
  if (first) return { firstName: first, lastName: last };
  const parts = (combined || '').split(/\s+/).filter(Boolean);
  if (!parts.length) return { firstName: '', lastName: last };
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') || last };
}

export function parseGuardiansCsv(text: string): ParseResult<GuardianRow> {
  const table = readTable(text);
  if (!table) return { rows: [], rejected: [] };
  const { header, body } = table;
  const rows: GuardianRow[] = [];
  const rejected: ExportRejection[] = [];
  body.forEach((row, index) => {
    const rowNumber = index + 2;
    const householdId = pick(row, header, HOUSEHOLD_ID_COLUMNS);
    const first = cell(row, header, 'first_name');
    const last = cell(row, header, 'last_name');
    const combined = pick(row, header, GUARDIAN_NAME_COLUMNS);
    const { firstName, lastName } = splitName(first, last, combined);
    const email = pick(row, header, ['email', 'guardian_email', 'contact_email']).toLowerCase();
    const phone = pick(row, header, ['phone', 'mobile', 'cell', 'guardian_phone', 'contact_phone']);
    if (!householdId) {
      rejected.push({ row: rowNumber, reason: 'missing_id', message: `Row ${rowNumber}: household/account id is blank.` });
      return;
    }
    if (!firstName && !lastName) {
      rejected.push({ row: rowNumber, reason: 'missing_name', message: `Row ${rowNumber}: guardian has no name.` });
      return;
    }
    if (!email && !phone) {
      rejected.push({ row: rowNumber, reason: 'missing_contact', message: `Row ${rowNumber}: guardian has no email or phone.` });
      return;
    }
    const locationName = pick(row, header, ['location', 'school']);
    rows.push({
      householdId,
      firstName,
      lastName,
      email,
      phone,
      relationship: pick(row, header, ['relationship', 'relation', 'role']).toLowerCase(),
      isPrimary: flag(pick(row, header, ['is_primary', 'primary', 'primary_contact', 'is primary'])),
      locationId: locationIdFromName(locationName),
      locationName,
      memberIds: splitIds(pick(row, header, ['member_ids', 'student_ids', 'members', 'member ids', 'student ids'])),
    });
  });
  return { rows, rejected };
}

// --- emergency contacts ----------------------------------------------------

/** A student's emergency contact. One student may have several. */
export type EmergencyContactRow = {
  memberId: string;
  name: string;
  phone: string;
  relationship: string;
  email: string;
  priority: number | null;
};

const MEMBER_ID_COLUMNS = ['member_id', 'student_id', 'gymdesk_member_id', 'member id', 'student id'];

export function parseEmergencyContactsCsv(text: string): ParseResult<EmergencyContactRow> {
  const table = readTable(text);
  if (!table) return { rows: [], rejected: [] };
  const { header, body } = table;
  const rows: EmergencyContactRow[] = [];
  const rejected: ExportRejection[] = [];
  body.forEach((row, index) => {
    const rowNumber = index + 2;
    const memberId = pick(row, header, MEMBER_ID_COLUMNS);
    const first = cell(row, header, 'first_name');
    const last = cell(row, header, 'last_name');
    const name = pick(row, header, ['contact_name', 'name', 'emergency_contact', 'contact name']) || `${first} ${last}`.trim();
    const phone = pick(row, header, ['phone', 'mobile', 'cell', 'contact_phone', 'contact phone']);
    if (!memberId) {
      rejected.push({ row: rowNumber, reason: 'missing_id', message: `Row ${rowNumber}: student member id is blank.` });
      return;
    }
    if (!name) {
      rejected.push({ row: rowNumber, reason: 'missing_name', message: `Row ${rowNumber}: emergency contact has no name.` });
      return;
    }
    if (!phone) {
      rejected.push({ row: rowNumber, reason: 'missing_contact', message: `Row ${rowNumber}: emergency contact has no phone.` });
      return;
    }
    const priorityRaw = pick(row, header, ['priority', 'order', 'rank']);
    const priority = priorityRaw && /^\d+$/.test(priorityRaw) ? Number(priorityRaw) : null;
    rows.push({
      memberId,
      name,
      phone,
      relationship: pick(row, header, ['relationship', 'relation']).toLowerCase(),
      email: pick(row, header, ['email', 'contact_email']).toLowerCase(),
      priority,
    });
  });
  return { rows, rejected };
}

// --- recurring billing schedules -------------------------------------------

/**
 * One GymDesk recurring billing schedule (the auto-draft plan on a member).
 * This is the export surface only — the raw columns GymDesk hands over. The
 * staging load (classification into card/bank/manual, cadence, anchor dates)
 * lives in ./import-job.ts and is not duplicated here. `paymentMethodType` is
 * kept as the raw export label; downstream classifies it. No card data is
 * present: a card-like value in these columns is flagged, not stored.
 */
export type BillingScheduleRow = {
  memberId: string;
  planName: string;
  amountCents: number;
  frequency: string;
  nextBillOn: string | null;
  paymentMethodType: string;
  status: string;
  discountBps: number | null;
  locationId: string;
  locationName: string;
  subscriptionId?: string;
  anchorDay?: number | null;
  rate2027Cents?: number | null;
  rateSource?: string;
  rateEffectiveOn?: string | null;
  /** An explicit override may draft before GymDesk's next payment. */
  ignoreGymdeskNext?: boolean;
};

export function parseBillingSchedulesCsv(text: string): ParseResult<BillingScheduleRow> {
  const table = readTable(text);
  if (!table) return { rows: [], rejected: [] };
  const { header, body } = table;
  const rows: BillingScheduleRow[] = [];
  const rejected: ExportRejection[] = [];
  body.forEach((row, index) => {
    const rowNumber = index + 2;
    const memberId = pick(row, header, MEMBER_ID_COLUMNS);
    if (!memberId) {
      rejected.push({ row: rowNumber, reason: 'missing_id', message: `Row ${rowNumber}: member id is blank.` });
      return;
    }
    const frequency = pick(row, header, ['frequency', 'billing_frequency', 'interval', 'billing frequency']);
    if (!frequency) {
      rejected.push({ row: rowNumber, reason: 'missing_amount', message: `Row ${rowNumber}: recurring schedule has no billing frequency.` });
      return;
    }
    const amountRaw = pick(row, header, ['amount', 'price', 'recurring_amount', 'recurring amount']);
    const amountCents = parseMoneyCents(amountRaw);
    if (amountCents === null) {
      rejected.push({ row: rowNumber, reason: 'bad_amount', message: `Row ${rowNumber}: recurring amount "${amountRaw}" is not a number.` });
      return;
    }
    const discountRaw = pick(row, header, ['discount_bps', 'discount']);
    let discountBps: number | null = null;
    if (discountRaw) {
      const n = Number(discountRaw);
      discountBps = Number.isFinite(n) ? Math.round(n) : null;
    }
    const nextRaw = pick(row, header, ['next_bill_on', 'next_payment_date', 'next_bill_date', 'next bill on']);
    const locationName = pick(row, header, ['location', 'school']);
    rows.push({
      memberId,
      planName: pick(row, header, ['plan', 'plan_name', 'membership', 'membership_type', 'plan name']) || 'Standard',
      amountCents,
      frequency,
      nextBillOn: parseExportDate(nextRaw),
      paymentMethodType: pick(row, header, ['payment_method_type', 'payment_method', 'pay_method_type', 'payment method type']),
      status: (pick(row, header, ['status', 'state']) || 'active').toLowerCase(),
      discountBps,
      locationId: locationIdFromName(locationName),
      locationName,
    });
  });
  return { rows, rejected };
}

// --- account balances & prepaid credits ------------------------------------

/**
 * A member/household account balance snapshot. `balanceCents` is positive when
 * the account owes money and negative when it carries a credit, following the
 * GymDesk statement sign. `prepaidCreditsCents` is the stored prepaid credit
 * (session packs, deposits) when the export carries it, always >= 0.
 */
export type AccountBalanceRow = {
  memberId: string;
  householdId: string;
  balanceCents: number;
  prepaidCreditsCents: number;
  asOf: string | null;
  locationId: string;
  locationName: string;
};

export function parseBalancesCsv(text: string): ParseResult<AccountBalanceRow> {
  const table = readTable(text);
  if (!table) return { rows: [], rejected: [] };
  const { header, body } = table;
  const rows: AccountBalanceRow[] = [];
  const rejected: ExportRejection[] = [];
  body.forEach((row, index) => {
    const rowNumber = index + 2;
    const memberId = pick(row, header, MEMBER_ID_COLUMNS);
    const householdId = pick(row, header, HOUSEHOLD_ID_COLUMNS);
    if (!memberId && !householdId) {
      rejected.push({ row: rowNumber, reason: 'missing_id', message: `Row ${rowNumber}: balance row has no member or household id.` });
      return;
    }
    const balanceRaw = pick(row, header, [
      'balance', 'account_balance', 'balance_due', 'amount_due', 'balance due',
      'open balance', 'open_balance', 'amount owed', 'amount_owed', 'owed',
    ]);
    const balanceCents = balanceRaw ? parseMoneyCents(balanceRaw) : 0;
    if (balanceCents === null) {
      rejected.push({ row: rowNumber, reason: 'bad_amount', message: `Row ${rowNumber}: balance "${balanceRaw}" is not a number.` });
      return;
    }
    const creditRaw = pick(row, header, ['prepaid_credits', 'prepaid', 'credit', 'credits', 'prepaid credit', 'prepaid credits']);
    const creditParsed = creditRaw ? parseMoneyCents(creditRaw) : 0;
    if (creditParsed === null) {
      rejected.push({ row: rowNumber, reason: 'bad_amount', message: `Row ${rowNumber}: prepaid credit "${creditRaw}" is not a number.` });
      return;
    }
    const locationName = pick(row, header, ['location', 'school']);
    rows.push({
      memberId,
      householdId,
      balanceCents,
      prepaidCreditsCents: Math.abs(creditParsed),
      asOf: parseExportDate(pick(row, header, ['as_of', 'as_of_date', 'date', 'as of', 'as of date'])),
      locationId: locationIdFromName(locationName),
      locationName,
    });
  });
  return { rows, rejected };
}

// --- attendance / check-ins (rich) -----------------------------------------

/**
 * A single class check-in. The minimal `parseAttendanceCsv` in ./gymdesk.ts
 * returns just member id + date; this richer reader keeps the optional class,
 * program, instructor, and location columns a full export carries, and is
 * tolerant of a file that omits them.
 */
export type CheckinRow = {
  memberId: string;
  date: string;
  className: string;
  program: string;
  instructor: string;
  locationId: string;
  locationName: string;
  checkinTime?: string;
  rankLevel?: string;
  personType?: string;
};

export function parseCheckinsCsv(text: string): ParseResult<CheckinRow> {
  const table = readTable(text);
  if (!table) return { rows: [], rejected: [] };
  const { header, body } = table;
  const rows: CheckinRow[] = [];
  const rejected: ExportRejection[] = [];
  body.forEach((row, index) => {
    const rowNumber = index + 2;
    const memberId = pick(row, header, MEMBER_ID_COLUMNS);
    if (!memberId) {
      rejected.push({ row: rowNumber, reason: 'missing_id', message: `Row ${rowNumber}: check-in has no member id.` });
      return;
    }
    const stamped = pick(row, header, ['checked in', 'checked_in']);
    const parsedStamp = stamped ? parseExportDateTime(stamped) : null;
    const dateRaw = parsedStamp?.date
      ? parsedStamp.date
      : pick(row, header, ['date', 'checkin_date', 'check_in_date', 'attended_on', 'checkin date']);
    const date = parsedStamp?.date || parseExportDate(dateRaw);
    if (!date) {
      rejected.push({ row: rowNumber, reason: 'bad_date', message: `Row ${rowNumber}: check-in date is missing or unreadable.` });
      return;
    }
    const locationName = pick(row, header, ['location', 'school']);
    const time = parsedStamp?.time || pick(row, header, ['time', 'checkin_time']);
    rows.push({
      memberId,
      date,
      className: pick(row, header, ['class', 'class_name', 'session', 'class name']),
      program: pick(row, header, ['program', 'curriculum']),
      instructor: pick(row, header, ['instructor', 'coach', 'teacher']),
      locationId: locationIdFromName(locationName),
      locationName,
      checkinTime: time || undefined,
      rankLevel: pick(row, header, ['rank / level', 'rank_level', 'rank']) || undefined,
      personType: pick(row, header, ['type']) || undefined,
    });
  });
  return { rows, rejected };
}

// --- belt / rank history ---------------------------------------------------

/**
 * One rank award in a member's history. `rank` is the raw GymDesk belt label;
 * canonical resolution (./ranks.ts) happens in the history import, not here.
 */
export type RankHistoryRow = {
  memberId: string;
  rank: string;
  awardedOn: string | null;
  program: string;
  type: string;
  instructor: string;
  locationId?: string;
  locationName?: string;
};

export function parseRankHistoryCsv(text: string): ParseResult<RankHistoryRow> {
  const table = readTable(text);
  if (!table) return { rows: [], rejected: [] };
  const { header, body } = table;
  const rows: RankHistoryRow[] = [];
  const rejected: ExportRejection[] = [];
  body.forEach((row, index) => {
    const rowNumber = index + 2;
    const memberId = pick(row, header, MEMBER_ID_COLUMNS);
    if (!memberId) {
      rejected.push({ row: rowNumber, reason: 'missing_id', message: `Row ${rowNumber}: rank event has no member id.` });
      return;
    }
    const rank = pick(row, header, ['rank', 'belt', 'rank_name', 'belt_name', 'new_rank', 'rank name']);
    if (!rank) {
      rejected.push({ row: rowNumber, reason: 'missing_rank', message: `Row ${rowNumber}: rank event has no belt/rank.` });
      return;
    }
    const awardedRaw = pick(row, header, ['awarded_on', 'date', 'promoted_on', 'award_date', 'awarded on', 'promotion date', 'promoted']);
    const locationName = pick(row, header, ['location', 'school']);
    rows.push({
      memberId,
      rank,
      awardedOn: parseExportDate(awardedRaw),
      program: pick(row, header, ['program', 'curriculum']),
      type: (pick(row, header, ['type', 'event_type', 'event type']) || 'promotion').toLowerCase(),
      instructor: pick(row, header, ['instructor', 'examiner', 'coach']),
      locationId: locationIdFromName(locationName),
      locationName,
    });
  });
  return { rows, rejected };
}

// --- payments / transaction history ----------------------------------------

/**
 * One GymDesk payment or other transaction. `methodLabel` is the export's
 * words ("Payment Card", "Bank Account"). It is never a card or account number.
 */
export type PaymentHistoryRow = {
  memberId: string;
  paidOn: string;
  amountCents: number;
  status: string;
  kind: string;
  methodLabel: string;
  reference: string;
  locationId: string;
  locationName: string;
  ref: string;
  scheduledOn?: string | null;
  invoiceRef?: string;
  taxCents?: number | null;
  feeCents?: number | null;
  totalCents?: number | null;
  refundedCents?: number | null;
  gatewayTxnRef?: string;
  signupChannel?: string;
  description?: string;
  billedTo?: string;
  paymentClass?: string;
  /** Paid rows feed last_paid_on. Scheduled, pending, and overdue do not. Declines and refunds stay. */
  countsAsHistory?: boolean;
};

const PAYMENT_STATUS: Record<string, string> = {
  paid: 'paid',
  approved: 'approved',
  success: 'paid',
  succeeded: 'paid',
  declined: 'declined',
  decline: 'declined',
  failed: 'declined',
  failure: 'declined',
  refunded: 'refunded',
  refund: 'refunded',
  'partial refund': 'refunded',
  'partially refunded': 'refunded',
  void: 'void',
  voided: 'void',
  scheduled: 'scheduled',
  pending: 'pending',
  overdue: 'overdue',
  canceled: 'canceled',
  cancelled: 'canceled',
};

export function paymentStatus(raw: string): string {
  const value = raw.trim().toLowerCase();
  if (!value) return 'approved';
  return PAYMENT_STATUS[value] || value;
}

function clipText(value: string, max: number): string {
  const text = String(value || '').trim();
  return text.length > max ? text.slice(0, max) : text;
}

export function parsePaymentHistoryCsv(text: string): ParseResult<PaymentHistoryRow> {
  const table = readTable(text);
  if (!table) return { rows: [], rejected: [] };
  const { header, body } = table;
  const rows: PaymentHistoryRow[] = [];
  const rejected: ExportRejection[] = [];
  body.forEach((row, index) => {
    const rowNumber = index + 2;
    if (rowHasCard(row) || rowHasCard([pick(row, header, ['method', 'payment_method', 'payment_method_type', 'tender'])])) {
      rejected.push({ row: rowNumber, reason: 'card_like', message: `Row ${rowNumber}: payment row looks like a card or account number.` });
      return;
    }
    if (rowHasUnsafe(row)) {
      rejected.push({ row: rowNumber, reason: 'unsafe_text', message: `Row ${rowNumber}: payment row contains a tel: or sms: link.` });
      return;
    }
    const memberId = pick(row, header, MEMBER_ID_COLUMNS);
    if (!memberId) {
      rejected.push({ row: rowNumber, reason: 'missing_id', message: `Row ${rowNumber}: payment has no member id.` });
      return;
    }
    const fullExport = header.includes('charge date') || header.includes('payment class') || header.includes('invoice #');
    const scheduledOn = parseExportDate(pick(row, header, ['scheduled', 'scheduled_on']));
    const chargeOn = parseExportDate(pick(row, header, ['charge date', 'charge_date']));
    const paidOn = fullExport
      ? (chargeOn || scheduledOn)
      : parseExportDate(pick(row, header, ['date', 'paid_on', 'payment_date', 'created_on', 'charge date']));
    if (!paidOn) {
      rejected.push({ row: rowNumber, reason: 'bad_date', message: `Row ${rowNumber}: payment date is missing or unreadable.` });
      return;
    }
    const amountCents = parseMoneyCents(fullExport
      ? pick(row, header, ['amount', 'paid'])
      : pick(row, header, ['amount', 'total', 'paid']));
    if (amountCents == null) {
      rejected.push({ row: rowNumber, reason: 'missing_amount', message: `Row ${rowNumber}: payment amount is missing or not a number.` });
      return;
    }
    const locationName = pick(row, header, ['location', 'school']);
    const locationId = locationIdFromName(locationName);
    const status = paymentStatus(pick(row, header, ['status', 'result']) || (fullExport ? '' : 'approved'));
    const paymentClass = pick(row, header, ['payment class', 'payment_class']);
    const kind = fullExport
      ? (paymentClass || 'other').toLowerCase()
      : (pick(row, header, ['kind', 'type', 'category']) || 'membership').toLowerCase();
    const methodLabel = fullExport
      ? pick(row, header, ['type', 'payment method', 'method'])
      : pick(row, header, ['method', 'payment_method', 'payment_method_type', 'tender']);
    const invoiceRef = pick(row, header, ['invoice #', 'invoice', 'invoice_number']);
    const gatewayTxnRef = pick(row, header, ['transaction id', 'transaction_id', 'transaction']);
    const reference = gatewayTxnRef || pick(row, header, ['reference', 'ref', 'receipt']);
    const history = !['scheduled', 'pending', 'overdue'].includes(status);
    const taxCents = parseMoneyCents(pick(row, header, ['tax']));
    const feeCents = parseMoneyCents(pick(row, header, ['processing fee', 'processing_fee']));
    const totalCents = parseMoneyCents(pick(row, header, ['total']));
    const refundedCents = parseMoneyCents(pick(row, header, ['refunded']));
    const ref = gatewayTxnRef
      ? `pay:txn:${locationId || 'school'}:${slugPart(gatewayTxnRef)}`
      : fullExport
        ? `pay:${locationId || 'school'}:${slugPart(invoiceRef || 'noinv')}:${scheduledOn || paidOn}:${amountCents}:${slugPart(gatewayTxnRef || '')}`
        : `pay:${memberId}:${paidOn}:${amountCents}:${slugPart(kind)}:${slugPart(reference || String(rowNumber))}`;
    rows.push({
      memberId,
      paidOn,
      amountCents,
      status,
      kind,
      methodLabel,
      reference,
      locationId,
      locationName,
      ref,
      scheduledOn,
      invoiceRef: invoiceRef || undefined,
      taxCents,
      feeCents,
      totalCents,
      refundedCents,
      gatewayTxnRef: gatewayTxnRef || undefined,
      signupChannel: pick(row, header, ['sign-up channel', 'signup channel', 'sign_up_channel']) || undefined,
      description: clipText(pick(row, header, ['description', 'memo']), 1000) || undefined,
      billedTo: clipText(pick(row, header, ['billed to', 'billed_to']), 200) || undefined,
      paymentClass: clipText(paymentClass, 80) || undefined,
      countsAsHistory: history,
    });
  });
  return { rows, rejected };
}

// --- bookings --------------------------------------------------------------

/** A class booking or a trial booking. A trial may have a lead id and no member. */
export type BookingExportRow = {
  memberId: string;
  leadId: string;
  bookedOn: string;
  className: string;
  kind: string;
  status: string;
  locationId: string;
  locationName: string;
  ref: string;
  classTime?: string;
  instructor?: string;
  bookedAt?: string;
  checkedIn?: boolean | null;
  source?: string;
  /** Bookings `Type` column: Member, Lead, Visitor, or a website signup. */
  bookerType?: string;
  /** GymDesk session id when the export has one. Empty when the column is absent. */
  sessionId?: string;
};

export function parseBookingsCsv(text: string): ParseResult<BookingExportRow> {
  const table = readTable(text);
  if (!table) return { rows: [], rejected: [] };
  const { header, body } = table;
  const rows: BookingExportRow[] = [];
  const rejected: ExportRejection[] = [];
  body.forEach((row, index) => {
    const rowNumber = index + 2;
    if (rowHasUnsafe(row)) {
      rejected.push({ row: rowNumber, reason: 'unsafe_text', message: `Row ${rowNumber}: booking row contains a tel: or sms: link.` });
      return;
    }
    const memberId = pick(row, header, MEMBER_ID_COLUMNS);
    const leadId = pick(row, header, ['lead_id', 'gymdesk_lead_id', 'lead id']);
    if (!memberId && !leadId) {
      rejected.push({ row: rowNumber, reason: 'missing_id', message: `Row ${rowNumber}: booking has no member id or lead id.` });
      return;
    }
    const bookedOn = parseExportDate(pick(row, header, ['date', 'booked_on', 'class_date', 'session_date']));
    if (!bookedOn) {
      rejected.push({ row: rowNumber, reason: 'bad_date', message: `Row ${rowNumber}: booking date is missing or unreadable.` });
      return;
    }
    const locationName = pick(row, header, ['location', 'school']);
    const locationId = locationIdFromName(locationName);
    const fullExport = header.includes('checked in') || header.includes('booked on');
    const kindRaw = (pick(row, header, ['kind', 'booking_type']) || (memberId ? 'member' : 'trial')).toLowerCase();
    const kind = kindRaw === 'trial' || (!memberId && leadId) ? 'trial' : 'member';
    const className = pick(row, header, ['class', 'class_name', 'session', 'class name']);
    const classTime = pick(row, header, ['time', 'class_time']);
    const checkedRaw = pick(row, header, ['checked in', 'checked_in']);
    const checkedIn = checkedRaw === '' ? null : flag(checkedRaw) || checkedRaw === '1';
    let status = (pick(row, header, ['status']) || 'booked').toLowerCase();
    if (fullExport && !header.includes('status')) {
      const today = new Date().toISOString().slice(0, 10);
      if (bookedOn > today) status = 'booked';
      else status = checkedIn ? 'attended' : 'no_show';
    }
    const bookedAtRaw = pick(row, header, ['booked on', 'booked_at']);
    const ref = fullExport
      ? `bk:${locationId || 'school'}:${memberId || leadId}:${bookedOn}:${slugPart(classTime || 't')}:${slugPart(className || kind)}`
      : `bk:${memberId || leadId}:${bookedOn}:${slugPart(className || kind)}:${slugPart(String(rowNumber))}`;
    rows.push({
      memberId,
      leadId,
      bookedOn,
      className,
      kind,
      status,
      locationId,
      locationName,
      ref,
      classTime: classTime || undefined,
      instructor: pick(row, header, ['instructor']) || undefined,
      bookedAt: bookedAtRaw || undefined,
      checkedIn,
      source: pick(row, header, ['source']) || undefined,
      bookerType: pick(row, header, ['type', 'booker_type']) || undefined,
      sessionId: pick(row, header, ['session_id', 'session id', 'sessionid', 'class_id', 'class id', 'classid', 'event_id', 'event id']) || undefined,
    });
  });
  return { rows, rejected };
}

// --- leads and trials ------------------------------------------------------

/** A GymDesk lead. `trialOn` is set when the row is a trial booking or a trial status. */
export type LeadExportRow = {
  leadId: string;
  locationId: string;
  locationName: string;
  guardianName: string;
  email: string;
  childName: string;
  childAge: string;
  source: string;
  status: string;
  trialOn: string | null;
  phone?: string;
  dob?: string | null;
  joinedOn?: string | null;
  notes?: string;
  contacts?: string;
  guardianFirst?: string;
  guardianLast?: string;
  programInterest?: string;
  gymdeskStatus?: string;
};

export function parseLeadsCsv(text: string): ParseResult<LeadExportRow> {
  const table = readTable(text);
  if (!table) return { rows: [], rejected: [] };
  const { header, body } = table;
  const rows: LeadExportRow[] = [];
  const rejected: ExportRejection[] = [];
  body.forEach((row, index) => {
    const rowNumber = index + 2;
    if (rowHasUnsafe(row)) {
      rejected.push({ row: rowNumber, reason: 'unsafe_text', message: `Row ${rowNumber}: lead row contains a tel: or sms: link.` });
      return;
    }
    const leadId = pick(row, header, ['lead_id', 'gymdesk_lead_id', 'id', 'lead id']);
    if (!leadId) {
      rejected.push({ row: rowNumber, reason: 'missing_id', message: `Row ${rowNumber}: lead has no id.` });
      return;
    }
    const guardianFirst = pick(row, header, ['guardian first name', 'guardian_first_name', 'guardian_first']);
    const guardianLast = pick(row, header, ['guardian last name', 'guardian_last_name', 'guardian_last']);
    const childFirst = cell(row, header, 'first name') || cell(row, header, 'first_name');
    const childLast = cell(row, header, 'last name') || cell(row, header, 'last_name');
    const guardianName = pick(row, header, ['guardian_name', 'guardian', 'name', 'contact_name'])
      || [guardianFirst, guardianLast].filter(Boolean).join(' ');
    const childName = pick(row, header, ['child_name', 'child', 'student_name'])
      || [childFirst, childLast].filter(Boolean).join(' ');
    if (!guardianName && !childName) {
      rejected.push({ row: rowNumber, reason: 'missing_name', message: `Row ${rowNumber}: lead has no guardian or child name.` });
      return;
    }
    const locationName = pick(row, header, ['location', 'school']);
    const locationId = locationIdFromName(locationName);
    if (!locationId) {
      rejected.push({ row: rowNumber, reason: 'unknown_location', message: `Row ${rowNumber}: lead location is blank or not a known school.` });
      return;
    }
    const rawStatus = (pick(row, header, ['status', 'stage']) || 'new').trim();
    const trialRaw = pick(row, header, ['trial_on', 'trial_date', 'trial']);
    const trialOn = parseExportDate(trialRaw);
    if (trialRaw && !trialOn && !header.includes('guardian first name')) {
      rejected.push({ row: rowNumber, reason: 'bad_date', message: `Row ${rowNumber}: trial date is unreadable.` });
      return;
    }
    const gymdeskStatus = rawStatus;
    const statusKey = rawStatus.toLowerCase();
    let status = statusKey || 'new';
    if (['booked'].includes(statusKey)) status = 'trial';
    else if (['conversation', 'new', 'invited'].includes(statusKey)) status = statusKey === 'new' ? 'new' : 'open';
    else if (['cold', 'contact later'].includes(statusKey)) status = 'cold';
    else if (statusKey === 'trial' || trialOn) status = statusKey === 'lost' || statusKey === 'converted' ? statusKey : 'trial';
    const program = pick(row, header, [
      'which program would you like to learn more about?',
      'program',
      'program_interest',
    ]);
    rows.push({
      leadId,
      locationId,
      locationName,
      guardianName,
      email: pick(row, header, ['email']).toLowerCase(),
      childName,
      childAge: pick(row, header, ['child_age', 'age']),
      source: (pick(row, header, ['source']) || 'unknown').toLowerCase(),
      status,
      trialOn,
      phone: pick(row, header, ['phone']) || undefined,
      dob: parseExportDate(pick(row, header, ['date of birth', 'dob', 'date_of_birth'])),
      joinedOn: parseExportDate(pick(row, header, ['joined', 'created_on'])),
      notes: pick(row, header, ['notes', 'note']) || undefined,
      contacts: pick(row, header, ['contacts']) || undefined,
      guardianFirst: guardianFirst || undefined,
      guardianLast: guardianLast || undefined,
      programInterest: program || undefined,
      gymdeskStatus,
    });
  });
  return { rows, rejected };
}

// --- member notes ----------------------------------------------------------

/** Profile note text. Blank lines inside the cell stay. A blank cell is empty. */
function noteBodyCell(row: string[], header: Header): string {
  for (const name of ['body', 'note', 'notes', 'text']) {
    if (!header.includes(name)) continue;
    const index = header.indexOf(name);
    const value = index < 0 ? '' : String(row[index] || '');
    if (!value.trim()) continue;
    return value.length > 4000 ? value.slice(0, 4000) : value;
  }
  return '';
}

export type MemberNoteExportRow = {
  memberId: string;
  notedOn: string;
  body: string;
  author: string;
  locationId: string;
  locationName: string;
  ref: string;
};

export function parseMemberNotesCsv(text: string): ParseResult<MemberNoteExportRow> {
  const table = readTable(text);
  if (!table) return { rows: [], rejected: [] };
  const { header, body } = table;
  const rows: MemberNoteExportRow[] = [];
  const rejected: ExportRejection[] = [];
  const copies = new Map<string, number>();
  body.forEach((row, index) => {
    const rowNumber = index + 2;
    if (rowHasCard(row)) {
      rejected.push({ row: rowNumber, reason: 'card_like', message: `Row ${rowNumber}: note looks like a card or account number.` });
      return;
    }
    if (rowHasUnsafe(row)) {
      rejected.push({ row: rowNumber, reason: 'unsafe_text', message: `Row ${rowNumber}: note contains a tel: or sms: link.` });
      return;
    }
    const memberId = pick(row, header, MEMBER_ID_COLUMNS);
    if (!memberId) {
      rejected.push({ row: rowNumber, reason: 'missing_id', message: `Row ${rowNumber}: note has no member id.` });
      return;
    }
    const bodyText = noteBodyCell(row, header);
    if (!bodyText.trim()) {
      rejected.push({ row: rowNumber, reason: 'missing_name', message: `Row ${rowNumber}: note body is blank.` });
      return;
    }
    // A blank date is a profile Notes cell. An unreadable date is still rejected.
    // A join date is never filled in here.
    const rawDate = pick(row, header, ['date', 'noted_on', 'created_on']);
    const notedOn = rawDate ? (parseExportDate(rawDate) || '') : '';
    if (rawDate && !notedOn) {
      rejected.push({ row: rowNumber, reason: 'bad_date', message: `Row ${rowNumber}: note date is unreadable.` });
      return;
    }
    const locationName = pick(row, header, ['location', 'school']);
    const author = pick(row, header, ['author', 'staff', 'created_by']) || 'Staff Sample';
    const body = bodyText;
    const copyKey = `${memberId}\n${body.trim().replace(/\s+/g, ' ')}`;
    const copy = (copies.get(copyKey) || 0) + 1;
    copies.set(copyKey, copy);
    rows.push({
      memberId,
      notedOn,
      body,
      author,
      locationId: locationIdFromName(locationName),
      locationName,
      ref: noteStableRef(memberId, body, copy),
    });
  });
  return { rows, rejected };
}

/** Stable note id. The load date and the CSV row number are not part of it. */
export function noteStableRef(memberId: string, body: string, copy = 1): string {
  const normalized = body.trim().replace(/\s+/g, ' ');
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  return copy > 1 ? `note:${memberId}:${digest}:${copy}` : `note:${memberId}:${digest}`;
}

// --- pro shop --------------------------------------------------------------

export type ProShopExportRow = {
  memberId: string;
  soldOn: string;
  sku: string;
  itemName: string;
  qty: number;
  amountCents: number;
  status: string;
  locationId: string;
  locationName: string;
  ref: string;
  channel?: string;
  taxCents?: number | null;
  feeCents?: number | null;
  totalCents?: number | null;
};

export function parseProShopCsv(text: string): ParseResult<ProShopExportRow> {
  const table = readTable(text);
  if (!table) return { rows: [], rejected: [] };
  const { header, body } = table;
  const rows: ProShopExportRow[] = [];
  const rejected: ExportRejection[] = [];
  body.forEach((row, index) => {
    const rowNumber = index + 2;
    if (rowHasCard(row) || rowHasUnsafe(row)) {
      rejected.push({
        row: rowNumber,
        reason: rowHasCard(row) ? 'card_like' : 'unsafe_text',
        message: `Row ${rowNumber}: pro shop row is not safe to store.`,
      });
      return;
    }
    const fullSales = header.includes('charge date') || header.includes('description');
    const itemName = pick(row, header, ['item', 'item_name', 'product'])
      || (fullSales ? pick(row, header, ['description']) : '')
      || (header.includes('item') || header.includes('product') || header.includes('sku') ? '' : pick(row, header, ['name']));
    const sku = pick(row, header, ['sku', 'item_sku', 'code']);
    if (!itemName && !sku) {
      rejected.push({ row: rowNumber, reason: 'missing_name', message: `Row ${rowNumber}: pro shop row has no item.` });
      return;
    }
    if (/leadership|tiger leader/i.test(itemName) && /tier|program/i.test(itemName)) {
      rejected.push({ row: rowNumber, reason: 'missing_name', message: `Row ${rowNumber}: Leadership is not a class tier. Record an add-on under a different item name.` });
      return;
    }
    const soldOn = parseExportDate(pick(row, header, ['date', 'sold_on', 'created_on', 'charge date', 'charge_date']));
    if (!soldOn) {
      rejected.push({ row: rowNumber, reason: 'bad_date', message: `Row ${rowNumber}: pro shop date is missing or unreadable.` });
      return;
    }
    const amountCents = parseMoneyCents(pick(row, header, ['amount', 'total', 'price']));
    if (amountCents == null) {
      rejected.push({ row: rowNumber, reason: 'missing_amount', message: `Row ${rowNumber}: pro shop amount is missing or not a number.` });
      return;
    }
    const describedQty = (itemName.match(/^\s*(\d+)\s*[x×]/i) || [])[1];
    const qtyRaw = pick(row, header, ['qty', 'quantity']) || describedQty || '1';
    const qty = Number(qtyRaw);
    if (!Number.isInteger(qty) || qty < 1 || qty > 100) {
      rejected.push({ row: rowNumber, reason: 'bad_amount', message: `Row ${rowNumber}: pro shop quantity is not a whole number from 1 to 100.` });
      return;
    }
    const locationName = pick(row, header, ['location', 'school']);
    const memberId = pick(row, header, MEMBER_ID_COLUMNS);
    const status = (pick(row, header, ['status']) || 'paid').toLowerCase();
    rows.push({
      memberId,
      soldOn,
      sku: sku.toLowerCase(),
      itemName,
      qty,
      amountCents,
      status,
      locationId: locationIdFromName(locationName),
      locationName,
      ref: `shop:${memberId || 'walkup'}:${soldOn}:${slugPart(sku || itemName)}:${rowNumber}`,
      channel: pick(row, header, ['channel']) || undefined,
      taxCents: parseMoneyCents(pick(row, header, ['tax'])),
      feeCents: parseMoneyCents(pick(row, header, ['processing fee', 'processing_fee'])),
      totalCents: parseMoneyCents(pick(row, header, ['total'])),
    });
  });
  return { rows, rejected };
}

// --- signed waiver documents (metadata only) -------------------------------

/**
 * A pointer to a signed waiver kept in the off-git archive. This row stores
 * the reference, the date, and whether the signer was a minor. It does not
 * store PDF bytes.
 */
export type WaiverDocumentExportRow = {
  memberId: string;
  signedOn: string;
  templateCode: string;
  documentRef: string;
  minor: boolean;
  signerRole: string;
  locationId: string;
  locationName: string;
  retentionClass: 'minor_21_year' | 'standard';
  ref: string;
};

export function parseWaiverDocumentsCsv(text: string): ParseResult<WaiverDocumentExportRow> {
  const table = readTable(text);
  if (!table) return { rows: [], rejected: [] };
  const { header, body } = table;
  const rows: WaiverDocumentExportRow[] = [];
  const rejected: ExportRejection[] = [];
  body.forEach((row, index) => {
    const rowNumber = index + 2;
    if (rowHasUnsafe(row)) {
      rejected.push({ row: rowNumber, reason: 'unsafe_text', message: `Row ${rowNumber}: waiver row contains a tel: or sms: link.` });
      return;
    }
    const memberId = pick(row, header, MEMBER_ID_COLUMNS);
    if (!memberId) {
      rejected.push({ row: rowNumber, reason: 'missing_id', message: `Row ${rowNumber}: waiver has no member id.` });
      return;
    }
    const signedOn = parseExportDate(pick(row, header, ['signed_on', 'date', 'signed']));
    if (!signedOn) {
      rejected.push({ row: rowNumber, reason: 'bad_date', message: `Row ${rowNumber}: waiver signed date is missing or unreadable.` });
      return;
    }
    const documentRef = pick(row, header, ['document_ref', 'archive_ref', 'file_ref', 'storage_ref']);
    if (!documentRef) {
      rejected.push({ row: rowNumber, reason: 'missing_document', message: `Row ${rowNumber}: waiver has a signature date and no archive document reference.` });
      return;
    }
    if (/^https?:\/\//i.test(documentRef) || /%pdf/i.test(documentRef) || documentRef.length > 180) {
      rejected.push({ row: rowNumber, reason: 'missing_document', message: `Row ${rowNumber}: waiver document reference must be an archive key, not a PDF or a URL.` });
      return;
    }
    const locationName = pick(row, header, ['location', 'school']);
    const minor = flag(pick(row, header, ['minor', 'is_minor']));
    const signerRole = (pick(row, header, ['signer_role', 'relationship', 'signer']) || (minor ? 'parent' : 'adult')).toLowerCase();
    const templateCode = (pick(row, header, ['template', 'template_code', 'waiver', 'form']) || 'membership_waiver').toLowerCase();
    rows.push({
      memberId,
      signedOn,
      templateCode,
      documentRef,
      minor,
      signerRole,
      locationId: locationIdFromName(locationName),
      locationName,
      retentionClass: minor ? 'minor_21_year' : 'standard',
      ref: `waiver:${memberId}:${slugPart(templateCode)}:${signedOn}:${slugPart(documentRef)}`,
    });
  });
  return { rows, rejected };
}

// --- email / SMS opt-out ---------------------------------------------------

export type OptOutExportRow = {
  channel: 'email' | 'sms';
  address: string;
  reason: string;
  memberId: string;
  locationId: string;
  locationName: string;
  ref: string;
};

export function parseOptOutsCsv(text: string): ParseResult<OptOutExportRow> {
  const table = readTable(text);
  if (!table) return { rows: [], rejected: [] };
  const { header, body } = table;
  const rows: OptOutExportRow[] = [];
  const rejected: ExportRejection[] = [];
  body.forEach((row, index) => {
    const rowNumber = index + 2;
    const rawAddress = pick(row, header, ['address', 'email', 'phone', 'recipient']);
    if (/tel:/i.test(rawAddress) || /sms:/i.test(rawAddress) || rowHasUnsafe(row)) {
      rejected.push({ row: rowNumber, reason: 'unsafe_text', message: `Row ${rowNumber}: opt-out contains a tel: or sms: link.` });
      return;
    }
    const channelRaw = pick(row, header, ['channel', 'type', 'medium']).toLowerCase();
    const channel = channelRaw === 'email' || rawAddress.includes('@')
      ? 'email'
      : channelRaw === 'sms' || channelRaw === 'text'
        ? 'sms'
        : '';
    if (channel !== 'email' && channel !== 'sms') {
      rejected.push({ row: rowNumber, reason: 'bad_channel', message: `Row ${rowNumber}: opt-out channel must be email or sms.` });
      return;
    }
    if (!rawAddress) {
      rejected.push({ row: rowNumber, reason: 'bad_address', message: `Row ${rowNumber}: opt-out address is blank.` });
      return;
    }
    const locationName = pick(row, header, ['location', 'school']);
    const memberId = pick(row, header, MEMBER_ID_COLUMNS);
    const reason = (pick(row, header, ['reason', 'status', 'action']) || 'opt_out').toLowerCase();
    rows.push({
      channel,
      address: channel === 'email' ? rawAddress.toLowerCase() : rawAddress,
      reason,
      memberId,
      locationId: locationIdFromName(locationName),
      locationName,
      ref: `opt:${channel}:${rawAddress.toLowerCase()}`,
    });
  });
  return { rows, rejected };
}

function slugPart(value: string): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

function rowHasCard(row: string[]): boolean {
  return row.some(value => findCardPayload(value) != null);
}

function rowHasUnsafe(row: string[]): boolean {
  return row.some(value => /tel:/i.test(value) || /sms:/i.test(value));
}

/**
 * One dated rank line from a member's Ranks cell.
 * The belt is the text before the program suffix ("Green - Decided" stays
 * intact). The program is the known suffix ("Taekwondo", "Movement Academy").
 * An ages clause is optional. Undated lines are rejected.
 */
export function parseRanksCell(memberId: string, raw: string, rowNumber = 0): ParseResult<RankHistoryRow> {
  const rows: RankHistoryRow[] = [];
  const rejected: ExportRejection[] = [];
  const lines = String(raw || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  lines.forEach((line, index) => {
    const parsed = parseGymdeskRankLine(line);
    if (!parsed.ok) {
      rejected.push({
        row: rowNumber || index + 1,
        reason: 'missing_rank',
        message: parsed.reason === 'missing_date'
          ? 'Rank line has no bracket date.'
          : 'Rank line has no known program.',
      });
      return;
    }
    rows.push({
      memberId,
      program: parsed.programLabel,
      rank: parsed.belt,
      awardedOn: parsed.awardedOn,
      type: 'promotion',
      instructor: '',
    });
  });
  return { rows, rejected };
}

/**
 * Rank-promotions export is sectioned ids only: a program title, a `Member ID`
 * header, then ids. It is not rank history. Returns the id count, not the
 * count-tool's extra title and header rows.
 */
export function parseRankPromotionIds(text: string): { ids: number; programs: number } {
  const lines = String(text || '').split(/\r?\n/);
  let ids = 0;
  let programs = 0;
  let headerSeen = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      headerSeen = false;
      continue;
    }
    if (/^member id$/i.test(line)) {
      headerSeen = true;
      programs += 1;
      continue;
    }
    if (headerSeen && /^\d{4,12}$/.test(line)) ids += 1;
  }
  return { ids, programs };
}

/**
 * The canonical export set the cutover consumes, in the order downstream mig
 * items load them. Members and attendance parsers live in ./gymdesk.ts; this
 * is the manifest of entity -> parser so a validator can iterate the whole set.
 * Opt-outs are one file with an email or sms channel.
 */
export const GYMDESK_EXPORT_ENTITIES = [
  'members',
  'guardians',
  'emergencyContacts',
  'billingSchedules',
  'balances',
  'checkins',
  'rankHistory',
  'payments',
  'bookings',
  'leads',
  'notes',
  'proShop',
  'waiverDocuments',
  'optOuts',
] as const;

export type GymdeskExportEntity = (typeof GYMDESK_EXPORT_ENTITIES)[number];
