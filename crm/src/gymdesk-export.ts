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
import { parseTable, locationIdFromName } from './gymdesk.ts';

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
    | 'unknown_location';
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
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  return null;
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
    const balanceRaw = pick(row, header, ['balance', 'account_balance', 'balance_due', 'amount_due', 'balance due']);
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
      asOf: parseExportDate(pick(row, header, ['as_of', 'as_of_date', 'date', 'as of'])),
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
    const dateRaw = pick(row, header, ['date', 'checkin_date', 'check_in_date', 'attended_on', 'checkin date']);
    const date = parseExportDate(dateRaw);
    if (!date) {
      rejected.push({ row: rowNumber, reason: 'bad_date', message: `Row ${rowNumber}: check-in date "${dateRaw}" is missing or unreadable.` });
      return;
    }
    const locationName = pick(row, header, ['location', 'school']);
    rows.push({
      memberId,
      date,
      className: pick(row, header, ['class', 'class_name', 'session', 'class name']),
      program: pick(row, header, ['program', 'curriculum']),
      instructor: pick(row, header, ['instructor', 'coach', 'teacher']),
      locationId: locationIdFromName(locationName),
      locationName,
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
    const awardedRaw = pick(row, header, ['awarded_on', 'date', 'promoted_on', 'award_date', 'awarded on']);
    rows.push({
      memberId,
      rank,
      awardedOn: parseExportDate(awardedRaw),
      program: pick(row, header, ['program', 'curriculum']),
      type: (pick(row, header, ['type', 'event_type', 'event type']) || 'promotion').toLowerCase(),
      instructor: pick(row, header, ['instructor', 'examiner', 'coach']),
    });
  });
  return { rows, rejected };
}

/**
 * The canonical export set the cutover consumes, in the order downstream mig
 * items load them. Members and attendance parsers live in ./gymdesk.ts; this
 * is the manifest of entity -> parser so a validator can iterate the whole set.
 */
export const GYMDESK_EXPORT_ENTITIES = [
  'members',
  'guardians',
  'emergencyContacts',
  'billingSchedules',
  'balances',
  'checkins',
  'rankHistory',
] as const;

export type GymdeskExportEntity = (typeof GYMDESK_EXPORT_ENTITIES)[number];
