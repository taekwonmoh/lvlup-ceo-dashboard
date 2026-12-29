/**
 * GymDesk upcoming bookings and event registrations.
 *
 * Dry-run unless --commit is set. Writes class sessions, events, leads,
 * bookings, event registrations, and belt-test roster rows. Does not insert
 * charges, invoices, ledger lines, checkouts, or outbound messages, and does
 * not call a gateway.
 *
 * The connected database must be the project ref passed in. Production refs
 * are refused unless allowProduction is set.
 */
import { eventPrices, type EventPrices } from './event-open.ts';
import { readdir, readFile, stat } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { DID_NOT_COME } from './booking-again.ts';
import { findCardPayload } from './card-guard.ts';
import { CrmError } from './errors.ts';
import { syncLead } from './first-class.ts';
import { firstClassTitle, isFirstClassSchool } from './first-class-titles.ts';
import { parseTable } from './gymdesk.ts';
import { normName, parseClock, registrationRef, sha } from './gymdesk-refs.ts';
import {
  parseBookingsCsv,
  parseExportDate,
  parseMoneyCents,
  parsePaymentHistoryCsv,
  type PaymentHistoryRow,
} from './gymdesk-export.ts';
import { assertRefreshProject, projectRefFromDatabaseUrl } from './rank-refresh.ts';
import {
  adultOnKidsPlan,
  assignPartyHost,
  campPassWeekRefs,
  movementEnrollments,
  movementRosterEnrollments,
  parseTermWindow,
  partySlotRef,
  type MovementFee,
  type MovementRosterRow,
} from './goninja-cutover.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';

export { normName, parseClock, registrationRef, sha };

export const IMPORT_SOURCE = 'gymdesk_import';
export const CUTOVER_AS_OF = '2026-12-24';
export const MONEY_TABLES = [
  'charges',
  'invoices',
  'invoice_lines',
  'ledger_entries',
  'event_checkouts',
  'outbound_message_log',
] as const;

export type MoneyTable = (typeof MONEY_TABLES)[number];
export type MoneyTables = Record<MoneyTable, unknown[]>;

const BATCH_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,39}$/;
const UNSAFE_LINK = new RegExp('\\b(?:' + ['t', 'e', 'l'].join('') + '|' + ['s', 'm', 's'].join('') + '):', 'i');
const SESSION_REF_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const RECURRENCE_MIN = 4;

export type SessionKind = 'class' | 'event' | 'belt_test' | 'camp' | 'party' | 'unknown';

export type ClassifiedSession = {
  kind: SessionKind;
  eventType: string;
};

const OVERRIDE_KIND: Record<string, ClassifiedSession> = {
  class: { kind: 'class', eventType: '' },
  event: { kind: 'event', eventType: 'other' },
  belt_test: { kind: 'belt_test', eventType: 'belt_test' },
  camp: { kind: 'camp', eventType: 'camp' },
  summer_camp: { kind: 'camp', eventType: 'summer_camp' },
  party: { kind: 'party', eventType: 'party' },
  tournament: { kind: 'event', eventType: 'tournament' },
  clinic: { kind: 'event', eventType: 'clinic' },
  seminar: { kind: 'event', eventType: 'seminar' },
  parents_night_out: { kind: 'event', eventType: 'parents_night_out' },
  pno: { kind: 'event', eventType: 'pno' },
  other: { kind: 'event', eventType: 'other' },
  unknown: { kind: 'unknown', eventType: '' },
};

export function assertImportProject(connected: string, claimed: string, allowProduction: boolean): void {
  assertRefreshProject(connected, claimed, allowProduction);
}

export { projectRefFromDatabaseUrl };

export function emptyMoney(): MoneyTables {
  return {
    charges: [],
    invoices: [],
    invoice_lines: [],
    ledger_entries: [],
    event_checkouts: [],
    outbound_message_log: [],
  };
}

const SCHOOL_FOLDERS: Record<string, string> = {
  'goninja-waunakee': 'goninjaW',
  'goninja-verona': 'goninjaV',
};

export function canonicalSchoolFolder(name: string): string {
  if (isLocationId(name)) return name;
  return SCHOOL_FOLDERS[name.trim().toLowerCase()] || '';
}

/** One GymDesk session occurrence. Recurring open slots reuse session_id across dates. */
export function occurrenceKey(locationId: string, sessionRef: string, date: string, start: string): string {
  return `${locationId}|${sessionRef}|${date}|${start}`;
}

/** "Booking: <session> - <date time>" from a GymDesk payment description. */
export function parseBookingPaymentDescription(description: string): { name: string; date: string; time: string } | null {
  const text = String(description || '').trim();
  const prefixed = text.match(/^booking:\s*(.*)$/i);
  if (!prefixed) return null;
  const match = prefixed[1].trim().match(/^(.*)\s-\s(\d{1,2}\/\d{1,2}\/\d{4}|\d{4}-\d{2}-\d{2})\s+(\d{1,2}:\d{2}(?::\d{2})?\s*[ap]m|\d{1,2}:\d{2}(?::\d{2})?)$/i);
  if (!match) return null;
  const date = parseExportDate(match[2]);
  const time = parseClock(match[3]);
  const name = match[1].trim().replace(/\s+/g, ' ');
  if (!date || !time || !name) return null;
  return { name, date, time };
}

export function classifySessionName(name: string, override?: string): ClassifiedSession {
  if (override) {
    const key = override.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (OVERRIDE_KIND[key]) return OVERRIDE_KIND[key];
  }
  const text = normName(name);
  if (text.includes('night out') || text.includes('pno') || text.includes("parents night") || text.includes("parent's night")) {
    return { kind: 'event', eventType: 'parents_night_out' };
  }
  if (text.includes('drop and shop') || text.includes('drop-and-shop') || (text.includes('holiday') && text.includes('party'))) {
    return { kind: 'event', eventType: 'other' };
  }
  if (text.includes('birthday') || text.includes('available for booking')) return { kind: 'party', eventType: 'party' };
  if (text.includes('summer camp')) return { kind: 'camp', eventType: 'summer_camp' };
  if (text.includes('camp') || text.includes('no school')) return { kind: 'camp', eventType: 'camp' };
  if (text.includes('belt test') || text.includes('testing') || text.includes('midterm')) {
    return { kind: 'belt_test', eventType: 'belt_test' };
  }
  if (text.includes('tournament') || text.includes('warrior') || text.includes('invitational')) {
    return { kind: 'event', eventType: 'tournament' };
  }
  if (text.includes('clinic')) return { kind: 'event', eventType: 'clinic' };
  if (text.includes('seminar') || text.includes('workshop')) return { kind: 'event', eventType: 'seminar' };
  if (text.includes('parents night') || text.includes('pno')) return { kind: 'event', eventType: 'parents_night_out' };
  if (text.includes('rsvp') || text.includes('gala') || text.includes('private lesson')) {
    return { kind: 'event', eventType: 'other' };
  }
  return { kind: 'class', eventType: '' };
}

function feeModeOf(raw: string): 'free' | 'charge_everyone' | 'members_free' {
  const value = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (['charge_everyone', 'paid', 'charge', 'everyone', 'all', 'both', 'attendees', 'charge_all'].includes(value)) return 'charge_everyone';
  if (['members_free', 'member', 'members', 'included', 'membership', 'non_members', 'nonmembers', 'nonmember', 'visitors', 'guests'].includes(value)) return 'members_free';
  return 'free';
}

function programOf(raw: string, locationId: string, title = ''): string {
  const value = raw.trim().toLowerCase();
  if (value === 'taekwondo' || value === 'songahm') return 'taekwondo';
  if (value === 'mini_tigers' || value === 'mini tigers') return 'mini_tigers';
  if (value === 'tigers') return 'tigers';
  if (value === 'leadership') return 'leadership';
  if (value === 'goninja' || value === 'go ninja' || value === 'movement' || value === 'movement academy') return 'goninja';
  const text = title.toLowerCase();
  if (!value) {
    if (text.includes('mini tiger')) return 'mini_tigers';
    if (/\btigers?\b/.test(text)) return 'tigers';
    if (text.includes('leadership') || /\badp\b/.test(text)) return 'leadership';
    if (text.includes('ninja') || text.includes('movement')) return 'goninja';
  }
  return locationId === 'goninjaW' || locationId === 'goninjaV' ? 'goninja' : 'taekwondo';
}

const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Party sessions are often named after the child. Reports use the slot instead. */
export function maskPartySessionName(date: string, time: string): string {
  const weekday = WEEKDAY_LABELS[weekdayOf(date)] || 'Day';
  const [hourRaw, minuteRaw] = String(time || '').split(':');
  const hour24 = Number(hourRaw);
  const minute = String(minuteRaw || '00').replace(/\D/g, '').padStart(2, '0').slice(0, 2);
  const hour12 = Number.isInteger(hour24) ? (hour24 % 12 || 12) : 12;
  return `Party (${weekday} ${hour12}:${minute})`;
}

export type PricingRead = {
  priced: boolean;
  memberPriceCents: number | null;
  nonMemberPriceCents: number | null;
  feeMode: 'free' | 'charge_everyone' | 'members_free' | null;
};

function tabAudience(name: string): 'member' | 'non_member' | '' {
  const text = name.trim().toLowerCase();
  if (!text) return '';
  if (/non[-\s]?member|visitor|guest|public|drop[-\s]?in/.test(text)) return 'non_member';
  if (/member/.test(text)) return 'member';
  return '';
}

function moneyOf(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.round(value * 100));
  return parseMoneyCents(String(value ?? ''));
}

/**
 * GymDesk `pricing_settings` is a JSON array of pricing tabs.
 * School A tabs carry id/event_id/create_lead/allow_free_for_others/tab_id and no cost.
 * School B tabs carry book_cost/book_cost_apply/tab_name. Unknown keys are ignored.
 * A value that is not JSON leaves pricing to the session cost columns.
 */
export function parsePricingSettings(raw: string): PricingRead {
  const empty: PricingRead = { priced: false, memberPriceCents: null, nonMemberPriceCents: null, feeMode: null };
  const text = String(raw || '').trim();
  if (!text) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return empty;
  }
  const tabs = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : [];
  let priced = false;
  let member: number | null = null;
  let nonMember: number | null = null;
  let fallback: number | null = null;
  let apply = '';
  for (const tab of tabs) {
    if (!tab || typeof tab !== 'object' || Array.isArray(tab)) continue;
    const row = tab as Record<string, unknown>;
    if (!('book_cost' in row) && !('cost' in row)) continue;
    priced = true;
    const cost = moneyOf(row.book_cost ?? row.cost);
    if (cost == null) continue;
    const audience = tabAudience(String(row.tab_name ?? row.tab ?? row.name ?? ''));
    if (audience === 'member') member = cost;
    else if (audience === 'non_member') nonMember = cost;
    else if (fallback == null) fallback = cost;
    if (!apply && row.book_cost_apply != null && String(row.book_cost_apply).trim()) apply = String(row.book_cost_apply);
  }
  if (!priced) return empty;
  const unlabeled = member == null && nonMember == null;
  if (unlabeled && fallback != null) {
    member = fallback;
    nonMember = fallback;
  }
  let feeMode: PricingRead['feeMode'] = null;
  if (member != null && nonMember != null) {
    if (member === 0 && nonMember === 0) feeMode = 'free';
    else if (member === 0 && nonMember > 0) feeMode = 'members_free';
    else feeMode = 'charge_everyone';
  } else if (unlabeled && fallback === 0) feeMode = 'free';
  else if (unlabeled && apply) feeMode = feeModeOf(apply);
  return { priced: true, memberPriceCents: member, nonMemberPriceCents: nonMember, feeMode };
}

function weekdayOf(iso: string): number {
  const [year, month, day] = iso.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day, 12)).getUTCDay();
}

function addMinutes(clock: string, minutes: number): string {
  const [hour, minute] = clock.split(':').map(Number);
  const total = hour * 60 + minute + minutes;
  const wrapped = ((total % (24 * 60)) + 24 * 60) % (24 * 60);
  return `${String(Math.floor(wrapped / 60)).padStart(2, '0')}:${String(wrapped % 60).padStart(2, '0')}`;
}

function durationMinutes(start: string, end: string): number {
  const [sh, sm] = start.split(':').map(Number);
  const [eh, em] = end.split(':').map(Number);
  const diff = eh * 60 + em - (sh * 60 + sm);
  return diff > 0 ? diff : 60;
}

function portalColumns(locationId: string, eventType: string): { show: boolean; brands: string[] } {
  const goninja = locationId === 'goninjaW' || locationId === 'goninjaV';
  const shared = goninja && ['camp', 'summer_camp', 'pno', 'parents_night_out'].includes(eventType);
  if (!goninja) return { show: false, brands: ['lvlup'] };
  if (shared) return { show: true, brands: ['goninja', 'lvlup'] };
  return { show: false, brands: ['goninja'] };
}

function brandOf(locationId: string): string {
  return locationId === 'goninjaW' || locationId === 'goninjaV' ? 'goninja' : 'lvlup';
}

function headerTable(text: string): { header: string[]; body: string[][] } | null {
  const rows = parseTable(text);
  if (!rows.length) return null;
  return {
    header: rows[0].map((cell, index) => {
      const name = cell.trim().toLowerCase();
      return index === 0 ? name.replace(/^\uFEFF/, '') : name;
    }),
    body: rows.slice(1),
  };
}

function col(row: string[], header: string[], names: string[]): string {
  for (const name of names) {
    const index = header.indexOf(name);
    if (index >= 0 && row[index] && row[index].trim()) return row[index].trim();
  }
  return '';
}

/** Phone, id, and zip columns are not card numbers. Notes and other free text stay scanned. */
const CARD_SKIP_HEADERS = new Set([
  'phone',
  'mobile',
  'mobile phone',
  'cell',
  'cell phone',
  'home phone',
  'work phone',
  'id',
  'member id',
  'zip',
  'zip code',
  'zipcode',
]);

function headerKey(name: string): string {
  return name.trim().toLowerCase().replace(/^\uFEFF/, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
}

function assertNoCard(text: string, label: string): void {
  const rows = parseTable(text);
  if (!rows.length) return;
  const skip = rows[0].map(cell => CARD_SKIP_HEADERS.has(headerKey(cell)));
  for (let r = 0; r < rows.length; r += 1) {
    const row = rows[r];
    for (let c = 0; c < row.length; c += 1) {
      if (r > 0 && skip[c]) continue;
      if (findCardPayload(row[c])) {
        throw new CrmError(400, 'card_not_allowed', `${label} looks like a card number. The import stopped.`);
      }
    }
  }
}

function flag(value: string): boolean {
  return ['1', 'true', 'yes', 'y', 'cancelled', 'canceled'].includes(value.trim().toLowerCase());
}

export type ScheduleRow = {
  sessionRef: string;
  scheduleId: string;
  name: string;
  instructor: string;
  date: string;
  start: string;
  end: string;
  capacity: number;
  waitlistCapacity: number;
  feeMode: 'free' | 'charge_everyone' | 'members_free';
  priceCents: number;
  memberPriceCents: number;
  nonMemberPriceCents: number;
  /** What the export really says for an event. Null when it has no price, which is not free. */
  entered?: { price: number | null } & EventPrices;
  cancelled: boolean;
  program: string;
  capacityDefaulted: boolean;
  packageName?: string;
};

export function parseScheduleCsv(text: string, locationId: string): ScheduleRow[] {
  assertNoCard(text, 'Schedule file');
  const table = headerTable(text);
  if (!table) return [];
  const out: ScheduleRow[] = [];
  for (const raw of table.body) {
    if (raw.some(cell => UNSAFE_LINK.test(cell))) continue;
    const sessionRef = col(raw, table.header, ['session_id', 'session id', 'gymdesk_session_id', 'id']);
    const name = col(raw, table.header, ['name', 'session', 'class', 'title']);
    const date = parseExportDate(col(raw, table.header, ['date', 'session_date', 'session date']));
    const start = parseClock(col(raw, table.header, ['start_time', 'start', 'time']));
    if (!SESSION_REF_RE.test(sessionRef) || !name || !date || !start) continue;
    const durationRaw = Number(col(raw, table.header, ['duration_min', 'duration']));
    const endRaw = parseClock(col(raw, table.header, ['end_time', 'end']));
    const duration = Number.isFinite(durationRaw) && durationRaw > 0 ? Math.min(durationRaw, 24 * 60) : 60;
    const end = endRaw && endRaw !== start ? endRaw : addMinutes(start, duration);
    const capacityRaw = Number(col(raw, table.header, ['capacity']));
    const capacityDefaulted = !Number.isInteger(capacityRaw) || capacityRaw < 1;
    const capacity = capacityDefaulted ? 20 : Math.min(capacityRaw, 500);
    const waitRaw = Number(col(raw, table.header, ['waitlist_capacity', 'waitlist capacity']));
    const waitlistCapacity = Number.isInteger(waitRaw) && waitRaw >= 0 ? Math.min(waitRaw, 500) : 0;
    const columnPrice = parseMoneyCents(col(raw, table.header, ['price', 'price_cents', 'cost']));
    const tabs = parsePricingSettings(col(raw, table.header, ['pricing_settings', 'pricing settings']));
    const memberColumn = parseMoneyCents(col(raw, table.header, ['member_price', 'member price']));
    const nonMemberColumn = parseMoneyCents(col(raw, table.header, ['non_member_price', 'non member price', 'non-member price']));
    const price = Math.max(0, columnPrice ?? 0);
    const memberPrice = tabs.memberPriceCents != null ? tabs.memberPriceCents : memberColumn == null ? price : Math.max(0, memberColumn);
    const nonMember = tabs.nonMemberPriceCents != null ? tabs.nonMemberPriceCents : nonMemberColumn == null ? price : Math.max(0, nonMemberColumn);
    const feeRaw = col(raw, table.header, ['fee_mode', 'fee mode', 'cost_apply', 'cost apply']);
    const feeMode = tabs.priced && tabs.feeMode && !col(raw, table.header, ['fee_mode', 'fee mode']) ? tabs.feeMode : feeModeOf(feeRaw);
    const parent = col(raw, table.header, ['parent_id', 'parent id']);
    const scheduleId = col(raw, table.header, ['schedule_id', 'schedule id']) || (parent && parent !== '0' ? parent : '');
    out.push({
      sessionRef,
      scheduleId,
      name: name.replace(/\s+/g, ' '),
      instructor: col(raw, table.header, ['instructor']).slice(0, 80),
      date,
      start,
      end,
      capacity,
      waitlistCapacity,
      feeMode,
      priceCents: price,
      memberPriceCents: memberPrice,
      nonMemberPriceCents: nonMember,
      entered: {
        price: columnPrice == null ? null : price,
        ...eventPrices({ price_cents: columnPrice, member_price_cents: tabs.memberPriceCents ?? memberColumn, non_member_price_cents: tabs.nonMemberPriceCents ?? nonMemberColumn }),
      },
      cancelled: flag(col(raw, table.header, ['cancelled', 'canceled'])),
      program: programOf(col(raw, table.header, ['program']), locationId, name),
      capacityDefaulted,
      packageName: col(raw, table.header, ['package', 'package_name', 'package name']),
    });
  }
  return out;
}

export type BookingIn = {
  personId: string;
  session: string;
  date: string;
  time: string;
  status: string;
  bookedAt: string;
  csvSchool: string;
  mismatch: boolean;
  source?: string;
  bookerType?: string;
  sessionId?: string;
};

export function readBookingsCsv(text: string, folderSchool: string): { rows: BookingIn[]; rejected: number } {
  assertNoCard(text, 'Bookings file');
  const parsed = parseBookingsCsv(text);
  const rows: BookingIn[] = [];
  for (const row of parsed.rows) {
    const time = parseClock(row.classTime || '');
    rows.push({
      personId: row.memberId || row.leadId,
      session: (row.className || '').replace(/\s+/g, ' '),
      date: row.bookedOn,
      time: time || '',
      status: (row.status || 'booked').toLowerCase(),
      bookedAt: row.bookedAt || '',
      csvSchool: row.locationId || '',
      mismatch: Boolean(row.locationId && row.locationId !== folderSchool),
      source: row.source || '',
      bookerType: row.bookerType || '',
      sessionId: row.sessionId || '',
    });
  }
  return { rows, rejected: parsed.rejected.length };
}

export function readPaymentsCsv(text: string, folderSchool: string): PaymentHistoryRow[] {
  assertNoCard(text, 'Payments file');
  return parsePaymentHistoryCsv(text).rows.filter(row => !row.locationId || row.locationId === folderSchool);
}

export type RosterPerson = {
  personId: string;
  locationId: string;
  familyKey: string;
  role: 'member' | 'visitor' | 'lead';
  guardianName: string;
  childName: string;
  email: string;
  status?: string;
  seenAt?: string;
  type?: string;
  phone?: string;
  dob?: string;
  age?: string;
};

export function parseRosterCsv(text: string, locationId: string, role: RosterPerson['role']): RosterPerson[] {
  if (!text.trim()) return [];
  assertNoCard(text, 'Roster file');
  const table = headerTable(text);
  if (!table) return [];
  const out: RosterPerson[] = [];
  for (const raw of table.body) {
    if (raw.some(cell => UNSAFE_LINK.test(cell))) continue;
    const personId = col(raw, table.header, ['person_id', 'person id', 'id', 'member_id', 'member id', 'lead_id', 'lead id', 'visitor_id']);
    if (!personId) continue;
    const first = col(raw, table.header, ['first_name', 'first name']);
    const last = col(raw, table.header, ['last_name', 'last name']);
    const guardianFirst = col(raw, table.header, ['guardian first name', 'guardian_first_name', 'guardian_first']);
    const guardianLast = col(raw, table.header, ['guardian last name', 'guardian_last_name', 'guardian_last']);
    const namedGuardian = [guardianFirst, guardianLast].filter(Boolean).join(' ');
    const namedChild = [first, last].filter(Boolean).join(' ');
    const guardian = col(raw, table.header, ['guardian_name', 'guardian']) || namedGuardian || col(raw, table.header, ['name']) || namedChild;
    const child = col(raw, table.header, ['child_name', 'child', 'child name']) || ((role === 'visitor' || role === 'lead' || namedGuardian) ? namedChild : '');
    const type = col(raw, table.header, ['type', 'member_type']);
    const status = col(raw, table.header, ['status']);
    const kind = `${type} ${status}`.toLowerCase();
    let resolved = role;
    if (role === 'member' && /visitor|website/.test(kind)) resolved = 'visitor';
    else if (role === 'member' && /\blead\b/.test(kind)) resolved = 'lead';
    const seenAt = parseExportDate(col(raw, table.header, ['created', 'created_on', 'created on', 'date', 'added', 'added_on', 'updated', 'joined', 'last activity', 'last_activity'])) || '';
    const phone = col(raw, table.header, ['phone', 'mobile', 'home phone', 'work phone', 'cell']);
    const dob = parseExportDate(col(raw, table.header, ['dob', 'date of birth', 'date_of_birth', 'birth_date', 'birthdate'])) || '';
    const age = col(raw, table.header, ['age', 'child_age', 'child age']);
    out.push({
      personId,
      locationId,
      familyKey: col(raw, table.header, ['family_key', 'family', 'household', 'household_id']),
      role: resolved,
      guardianName: guardian || child || 'Guest',
      childName: child,
      email: col(raw, table.header, ['email']).toLowerCase(),
      status,
      seenAt,
      type,
      phone,
      dob,
      age,
    });
  }
  return out;
}

function leadRank(person: RosterPerson): number {
  const status = (person.status || '').trim().toLowerCase().replace(/[_-]+/g, ' ');
  if (status === 'website signup' || /^(active|new|open|booked|trial|invited|conversation|contacted)$/.test(status)) return 2;
  if (/^(converted|closed|lost|cold|canceled|cancelled|archived|inactive|dead)$/.test(status)) return 0;
  return 1;
}

/** Visitors win over leads. Among lead rows, an active status wins, then the later date. */
export function preferRosterPerson(current: RosterPerson, next: RosterPerson): RosterPerson {
  if (current.role === 'visitor' && next.role !== 'visitor') return current;
  if (next.role === 'visitor' && current.role !== 'visitor') return next;
  const currentRank = leadRank(current);
  const nextRank = leadRank(next);
  if (currentRank !== nextRank) return nextRank > currentRank ? next : current;
  const currentAt = current.seenAt || '';
  const nextAt = next.seenAt || '';
  if (currentAt !== nextAt) return nextAt > currentAt ? next : current;
  return next;
}

const MEMBER_FILE_ORDER = [
  'members.csv',
  'members-active.csv',
  'members-website-signups.csv',
  'members-frozen.csv',
  'members-canceled.csv',
];

function isMemberRosterName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === 'members.csv' || /^members-.+\.csv$/.test(lower);
}

function memberFileOrder(name: string): number {
  const index = MEMBER_FILE_ORDER.indexOf(name.toLowerCase());
  return index < 0 ? MEMBER_FILE_ORDER.length : index;
}

function rosterStatus(person: RosterPerson): string {
  return (person.status || '').trim().toLowerCase().replace(/[_-]+/g, ' ');
}

/**
 * Active members, and a combined members.csv row with no status, outrank
 * frozen, website-signup, and canceled copies of the same GymDesk id.
 */
function memberStanding(person: RosterPerson): number {
  const status = rosterStatus(person);
  if (/^(canceled|cancelled|former|inactive|archived|closed|converted|lost|cold|dead|expired)$/.test(status)) return 0;
  if (person.role === 'member' && (/^(active|new|open|current)$/.test(status) || !status)) return 4;
  if (person.role === 'member' && /^(frozen|freeze|on hold|hold|paused)$/.test(status)) return 3;
  if (status === 'website signup' || /\bwebsite\b/.test(status) || person.role === 'visitor') return 2;
  if (person.role === 'member') return 2;
  return 1;
}

function named(value: string | undefined): string {
  const text = (value || '').trim();
  return text === 'Guest' ? '' : text;
}

/** Filled identity fields. A fallback guardian of Guest does not count. */
function rosterRichness(person: RosterPerson): number {
  let score = 0;
  if (person.familyKey) score += 1;
  if (named(person.guardianName)) score += 1;
  if (person.childName) score += 1;
  if (person.email) score += 1;
  if (person.status) score += 1;
  if (person.seenAt) score += 1;
  if (person.phone) score += 1;
  if (person.dob) score += 1;
  if (person.age) score += 1;
  if (person.type) score += 1;
  return score;
}

function preferText(primary: string | undefined, fallback: string | undefined): string {
  const first = named(primary);
  if (first) return first;
  return named(fallback);
}

/** Keep the winning row's role and status. Fill only the fields it left blank. */
function mergeMemberFields(winner: RosterPerson, other: RosterPerson): RosterPerson {
  return {
    ...winner,
    familyKey: preferText(winner.familyKey, other.familyKey),
    guardianName: preferText(winner.guardianName, other.guardianName) || 'Guest',
    childName: preferText(winner.childName, other.childName),
    email: preferText(winner.email, other.email),
    status: preferText(winner.status, other.status),
    seenAt: preferText(winner.seenAt, other.seenAt),
    type: preferText(winner.type, other.type),
    phone: preferText(winner.phone, other.phone),
    dob: preferText(winner.dob, other.dob),
    age: preferText(winner.age, other.age),
  };
}

function preferMemberRow(current: RosterPerson, next: RosterPerson): RosterPerson {
  const currentStanding = memberStanding(current);
  const nextStanding = memberStanding(next);
  const nextWins = nextStanding > currentStanding
    || (nextStanding === currentStanding && rosterRichness(next) > rosterRichness(current));
  return nextWins ? mergeMemberFields(next, current) : mergeMemberFields(current, next);
}

function dedupeMemberRoster(people: RosterPerson[]): RosterPerson[] {
  const byId = new Map<string, RosterPerson>();
  for (const person of people) {
    const existing = byId.get(person.personId);
    byId.set(person.personId, existing ? preferMemberRow(existing, person) : person);
  }
  return [...byId.values()];
}

export function mergeRoster(members: RosterPerson[], visitors: RosterPerson[], leads: RosterPerson[]): RosterPerson[] {
  const dedupedLeads = new Map<string, RosterPerson>();
  for (const person of leads) {
    const existing = dedupedLeads.get(person.personId);
    dedupedLeads.set(person.personId, existing ? preferRosterPerson(existing, person) : person);
  }
  const byId = new Map<string, RosterPerson>();
  for (const person of members) byId.set(person.personId, person);
  for (const person of dedupedLeads.values()) {
    const existing = byId.get(person.personId);
    if (!existing || existing.role !== 'visitor') byId.set(person.personId, person);
  }
  for (const person of visitors) byId.set(person.personId, person);
  return [...byId.values()];
}

export type PartyHostRow = {
  personId: string;
  sessionRef: string;
  session: string;
  date: string;
  time: string;
};

export function parsePartyHostsCsv(text: string): PartyHostRow[] {
  if (!text.trim()) return [];
  assertNoCard(text, 'Party host file');
  const table = headerTable(text);
  if (!table) return [];
  const out: PartyHostRow[] = [];
  for (const raw of table.body) {
    const personId = col(raw, table.header, ['member_id', 'member id', 'person_id', 'person id', 'host_id', 'host id', 'host_member_id']);
    const date = parseExportDate(col(raw, table.header, ['date', 'session_date', 'session date']));
    const time = parseClock(col(raw, table.header, ['start', 'start_time', 'time']));
    if (!personId || !date || !time) continue;
    out.push({
      personId,
      sessionRef: col(raw, table.header, ['session_id', 'session id']),
      session: col(raw, table.header, ['session', 'name', 'title', 'party']).replace(/\s+/g, ' '),
      date,
      time,
    });
  }
  return out;
}

export type CampPassHolder = {
  personId: string;
  week: string;
  session: string;
};

export function parseCampPassHoldersCsv(text: string): CampPassHolder[] {
  if (!text.trim()) return [];
  assertNoCard(text, 'Camp pass file');
  const table = headerTable(text);
  if (!table) return [];
  const out: CampPassHolder[] = [];
  for (const raw of table.body) {
    const personId = col(raw, table.header, ['member_id', 'member id', 'person_id', 'person id', 'holder_id', 'holder id']);
    if (!personId) continue;
    out.push({
      personId,
      week: col(raw, table.header, ['week', 'date', 'week_of', 'week of', 'start', 'session_date']),
      session: col(raw, table.header, ['session', 'camp', 'name', 'title']),
    });
  }
  return out;
}

export function parseMovementRosterCsv(text: string, locationId: string): MovementRosterRow[] {
  if (!text.trim()) return [];
  assertNoCard(text, 'Movement Academy file');
  const table = headerTable(text);
  if (!table) return [];
  const out: MovementRosterRow[] = [];
  for (const raw of table.body) {
    const personId = col(raw, table.header, ['member_id', 'member id', 'person_id', 'person id']);
    const plan = col(raw, table.header, ['plan', 'class', 'label', 'description']);
    const status = col(raw, table.header, ['status']);
    if (!personId || !plan) continue;
    const term = col(raw, table.header, ['term', 'term_dates', 'dates']);
    const window = parseTermWindow(term);
    const price = parseMoneyCents(col(raw, table.header, ['price', 'plan_price', 'plan price', 'amount', 'cost', 'fee', 'tuition']));
    out.push({
      personId,
      locationId,
      plan: plan.replace(/\s+/g, ' '),
      status,
      name: col(raw, table.header, ['name', 'member', 'member_name', 'member name']),
      termStart: window?.start || '',
      termEnd: window?.end || '',
      age: col(raw, table.header, ['age', 'child_age', 'child age']),
      dob: parseExportDate(col(raw, table.header, ['dob', 'date of birth', 'date_of_birth', 'birth_date', 'birthdate'])) || '',
      priceCents: price,
    });
  }
  return out;
}

export function parseOverridesCsv(text: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!text.trim()) return out;
  assertNoCard(text, 'Override file');
  const table = headerTable(text);
  if (!table) return out;
  for (const raw of table.body) {
    const session = col(raw, table.header, ['session', 'name', 'class']);
    const kind = col(raw, table.header, ['kind', 'type']).toLowerCase();
    if (session && OVERRIDE_KIND[kind]) out.set(normName(session), kind);
  }
  return out;
}

export type TestPass = { personId: string; session: string; date: string; time: string; amountCents: number };

export function parseTestPassCsv(text: string): TestPass[] {
  if (!text.trim()) return [];
  assertNoCard(text, 'Test pass file');
  const table = headerTable(text);
  if (!table) return [];
  const out: TestPass[] = [];
  for (const raw of table.body) {
    const personId = col(raw, table.header, ['person_id', 'person id', 'member_id', 'member id']);
    const session = col(raw, table.header, ['session', 'name', 'class']);
    const date = parseExportDate(col(raw, table.header, ['date']));
    const time = parseClock(col(raw, table.header, ['time', 'start_time', 'start']));
    const amount = parseMoneyCents(col(raw, table.header, ['amount', 'price'])) ?? 0;
    if (personId && session && date && time) out.push({ personId, session, date, time, amountCents: Math.max(0, amount) });
  }
  return out;
}

export type KnownMember = { personId: string; crmId: string; familyId: string | null; locationId: string };
export type KnownLead = { personId: string; crmId: string; locationId: string };
export type KnownPayment = { id: string; gymdeskRef: string; amountCents: number | null };

export type PlaceholderEvent = {
  id: string;
  locationId: string;
  eventType: string;
  startsOn: string;
  published: boolean;
  gymdeskSessionRef: string | null;
};

export type PartyPackageRef = { id: string; locationId: string; priceCents: number; name?: string };

/** List price used when a paid amount matches no active package. Verona $279, Waunakee $299. */
export const PARTY_LIST_CENTS: Record<string, number> = {
  goninjaV: 27900,
  goninjaW: 29900,
};

const PARTY_UPSELL = /plus|ultimate|premium|deluxe/i;

export function defaultPartyPackage(packages: PartyPackageRef[], locationId: string): PartyPackageRef | null {
  const rows = packages.filter(pkg => pkg.locationId === locationId);
  if (!rows.length) return null;
  const list = PARTY_LIST_CENTS[locationId];
  const atList = list == null ? [] : rows.filter(pkg => pkg.priceCents === list);
  const pool = atList.length ? atList : rows;
  const base = pool.filter(pkg => !PARTY_UPSELL.test(pkg.name || ''));
  const ranked = (base.length ? base : pool).slice().sort((a, b) =>
    a.priceCents - b.priceCents || (a.name || '').localeCompare(b.name || '')
  );
  return ranked[0] || null;
}

export type PackageMatch = {
  packageId: string | null;
  note: '' | 'package_defaulted' | 'package_ambiguous' | 'package_unmatched';
};

/** School plus exact price. A package name narrows the set when the export has one. */
export function matchPartyPackage(
  packages: PartyPackageRef[],
  locationId: string,
  amountCents: number,
  packageName = '',
): PackageMatch {
  const school = packages.filter(pkg => pkg.locationId === locationId);
  if (!school.length) return { packageId: null, note: 'package_unmatched' };
  const named = packageName.trim()
    ? school.filter(pkg => normName(pkg.name || '') === normName(packageName))
    : [];
  const pool = named.length ? named : school;
  const priced = pool.filter(pkg => pkg.priceCents === amountCents);
  if (priced.length === 1) return { packageId: priced[0].id, note: '' };
  if (priced.length > 1) return { packageId: null, note: 'package_ambiguous' };
  if (named.length === 1) return { packageId: named[0].id, note: 'package_defaulted' };
  const fallback = defaultPartyPackage(school, locationId);
  if (!fallback) return { packageId: null, note: 'package_unmatched' };
  return { packageId: fallback.id, note: 'package_defaulted' };
}

export type ImportContext = {
  members: KnownMember[];
  leads: KnownLead[];
  payments: KnownPayment[];
  placeholders?: PlaceholderEvent[];
  packages?: PartyPackageRef[];
};

export type SchoolExport = {
  locationId: string;
  schedule: ScheduleRow[];
  bookings: BookingIn[];
  bookingRejected: number;
  payments: PaymentHistoryRow[];
  roster: RosterPerson[];
  partyHosts?: PartyHostRow[];
  campHolders?: CampPassHolder[];
  movementRoster?: MovementRosterRow[];
};

const SCHEDULE_FILES = ['schedule.csv', 'schedule-sessions.csv'];
const REQUIRED_EXPORT = 'Expected schedule.csv or schedule-sessions.csv, and bookings-upcoming.csv.';
const DATE_DIR = /^(\d{4}-\d{2}-\d{2})(?:$|[_-])/;

async function readMaybe(file: string): Promise<string> {
  try {
    await stat(file);
  } catch {
    return '';
  }
  return readFile(file, 'utf8');
}

async function readFirstNonEmpty(dir: string, names: string[]): Promise<string> {
  let headerOnly = '';
  for (const name of names) {
    const text = await readMaybe(path.join(dir, name));
    if (!text.trim()) continue;
    const lines = text.split(/\r?\n/).filter(line => line.trim());
    if (lines.length > 1) return text;
    if (!headerOnly) headerOnly = text;
  }
  return headerOnly;
}

async function dirEntryIsDirectory(parent: string, entry: Dirent): Promise<boolean> {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    const info = await stat(path.join(parent, entry.name));
    return info.isDirectory();
  } catch {
    return false;
  }
}

async function childDirs(dir: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const names: string[] = [];
  for (const entry of entries) {
    if (await dirEntryIsDirectory(dir, entry)) names.push(entry.name);
  }
  return names;
}

async function hasScheduleFile(dir: string): Promise<boolean> {
  for (const name of SCHEDULE_FILES) {
    try {
      const info = await stat(path.join(dir, name));
      if (info.isFile() && info.size > 0) return true;
    } catch {
      /* missing */
    }
  }
  return false;
}

async function folderWithSchedule(dir: string): Promise<string> {
  if (await hasScheduleFile(dir)) return dir;
  const dated = (await childDirs(dir)).filter(name => DATE_DIR.test(name)).sort();
  for (let index = dated.length - 1; index >= 0; index -= 1) {
    const child = path.join(dir, dated[index]);
    if (await hasScheduleFile(child)) return child;
  }
  return dir;
}

function considerSchool(chosen: Map<string, string>, locationId: string, folder: string): void {
  const existing = chosen.get(locationId);
  if (!existing) {
    chosen.set(locationId, folder);
    return;
  }
  const stamp = (value: string) => value.match(/\d{4}-\d{2}-\d{2}/g)?.sort().at(-1) || '';
  if (stamp(folder) > stamp(existing)) chosen.set(locationId, folder);
}

async function memberRosterFiles(dir: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const names: string[] = [];
  for (const entry of entries) {
    if (!isMemberRosterName(entry.name)) continue;
    let file = entry.isFile();
    if (!file && entry.isSymbolicLink()) {
      try {
        file = (await stat(path.join(dir, entry.name))).isFile();
      } catch {
        file = false;
      }
    }
    if (file) names.push(entry.name);
  }
  names.sort((a, b) => memberFileOrder(a) - memberFileOrder(b) || a.localeCompare(b));
  return names;
}

/** members.csv plus GymDesk's split member exports. Each file is card-scanned on its own. */
async function readMemberRoster(dir: string, locationId: string): Promise<RosterPerson[]> {
  const people: RosterPerson[] = [];
  for (const name of await memberRosterFiles(dir)) {
    people.push(...parseRosterCsv(await readMaybe(path.join(dir, name)), locationId, 'member'));
  }
  return dedupeMemberRoster(people);
}

async function readSchoolDir(dir: string, locationId: string): Promise<SchoolExport> {
  const scheduleText = await readFirstNonEmpty(dir, SCHEDULE_FILES);
  const bookingsText = await readMaybe(path.join(dir, 'bookings-upcoming.csv'));
  if (!scheduleText.trim() || !bookingsText.trim()) {
    throw new CrmError(400, 'missing_export', `Missing export for ${locationId}. ${REQUIRED_EXPORT}`);
  }
  const bookings = readBookingsCsv(bookingsText, locationId);
  const roster = mergeRoster(
    await readMemberRoster(dir, locationId),
    parseRosterCsv(await readMaybe(path.join(dir, 'visitors.csv')), locationId, 'visitor'),
    parseRosterCsv(await readMaybe(path.join(dir, 'leads.csv')), locationId, 'lead'),
  );
  return {
    locationId,
    schedule: parseScheduleCsv(scheduleText, locationId),
    bookings: bookings.rows,
    bookingRejected: bookings.rejected,
    payments: readPaymentsCsv(await readMaybe(path.join(dir, 'payments-all.csv')), locationId),
    roster,
    partyHosts: parsePartyHostsCsv(await readMaybe(path.join(dir, 'party-hosts.csv'))),
    campHolders: parseCampPassHoldersCsv(await readMaybe(path.join(dir, 'camp-pass-holders-weeks.csv'))),
    movementRoster: parseMovementRosterCsv(await readMaybe(path.join(dir, 'movement-academy-all-statuses.csv')), locationId),
  };
}

export function parseMovementAcademyCsv(text: string, locationId: string): MovementFee[] {
  if (!text.trim()) return [];
  assertNoCard(text, 'Movement Academy file');
  const table = headerTable(text);
  if (!table) return [];
  const out: MovementFee[] = [];
  for (const raw of table.body) {
    const personId = col(raw, table.header, ['person_id', 'person id', 'member_id', 'member id']);
    const paidOn = parseExportDate(col(raw, table.header, ['paid_on', 'paid on', 'date']));
    const amount = parseMoneyCents(col(raw, table.header, ['amount', 'amount_cents']));
    const description = col(raw, table.header, ['description', 'class', 'label']);
    const school = canonicalSchoolFolder(col(raw, table.header, ['school', 'location'])) || locationId;
    if (personId && paidOn && amount != null && description) {
      out.push({ personId, locationId: school, paidOn, amountCents: amount, description });
    }
  }
  return out;
}

export async function readExportDir(dir: string, school: string): Promise<{
  schools: SchoolExport[];
  overrides: Map<string, string>;
  testPasses: TestPass[];
  movementAcademy: MovementFee[];
  movementRoster: MovementRosterRow[];
}> {
  if (school && !isLocationId(school)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  const overrides = parseOverridesCsv(await readMaybe(path.join(dir, 'overrides.csv')));
  const testPasses = parseTestPassCsv(await readMaybe(path.join(dir, 'test-pass.csv')));
  const movementAcademy = parseMovementAcademyCsv(await readMaybe(path.join(dir, 'movement-academy.csv')), '');
  const movementRoster = parseMovementRosterCsv(await readMaybe(path.join(dir, 'movement-academy-all-statuses.csv')), '');
  const chosen = new Map<string, string>();
  for (const name of await childDirs(dir)) {
    const locationId = canonicalSchoolFolder(name);
    if (locationId) {
      if (school && locationId !== school) continue;
      considerSchool(chosen, locationId, await folderWithSchedule(path.join(dir, name)));
      continue;
    }
    if (!DATE_DIR.test(name)) continue;
    const dated = path.join(dir, name);
    for (const child of await childDirs(dated)) {
      const id = canonicalSchoolFolder(child);
      if (!id || (school && id !== school)) continue;
      considerSchool(chosen, id, await folderWithSchedule(path.join(dated, child)));
    }
  }
  if (school && !chosen.has(school)) {
    const flat = await folderWithSchedule(dir);
    if (await hasScheduleFile(flat)) chosen.set(school, flat);
  }
  if (school && !chosen.has(school)) {
    throw new CrmError(400, 'missing_export', `No schedule file for ${school}. ${REQUIRED_EXPORT}`);
  }
  const schools: SchoolExport[] = [];
  for (const [locationId, folder] of [...chosen.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const loaded = await readSchoolDir(folder, locationId);
    schools.push(loaded);
    movementAcademy.push(...parseMovementAcademyCsv(await readMaybe(path.join(folder, 'movement-academy.csv')), locationId));
    movementRoster.push(...(loaded.movementRoster || []));
  }
  return { schools, overrides, testPasses, movementAcademy, movementRoster };
}

type PayFact = {
  ref: string;
  personId: string;
  familyKey: string;
  amountCents: number;
  status: 'paid' | 'refunded';
  paidOn: string;
  importedPaymentId: string | null;
  amountDiffers: boolean;
};

export type PaymentAssignment = {
  paymentStatus: 'paid' | 'free' | 'refunded' | 'unknown';
  amountPaidCents: number | null;
  paidOn: string | null;
  importedPaymentId: string | null;
  notes: string[];
};

export function assignSessionPayments(
  bookings: { ref: string; personId: string; familyKey: string; expectsPayment: boolean }[],
  payments: PayFact[],
): { byRef: Map<string, PaymentAssignment>; unused: number; uneven: number; ambiguous: number } {
  const byRef = new Map<string, PaymentAssignment>();
  const used = new Set<string>();
  let uneven = 0;
  let ambiguous = 0;
  const families = new Map<string, typeof bookings>();
  for (const booking of bookings) {
    const list = families.get(booking.familyKey) || [];
    list.push(booking);
    families.set(booking.familyKey, list);
  }
  for (const [familyKey, group] of families) {
    const people = new Set(group.map(row => row.personId));
    const relevant = payments.filter(pay => pay.familyKey === familyKey || people.has(pay.personId));
    const statuses = new Set(relevant.map(pay => pay.status));
    const direct = group.length === relevant.length && statuses.size <= 1 && group.every(row => {
      return relevant.filter(pay => pay.personId === row.personId).length === 1;
    });
    if (relevant.length === 0) {
      for (const row of group) byRef.set(row.ref, blankAssignment(row.expectsPayment));
      continue;
    }
    if (statuses.size > 1) {
      ambiguous += relevant.length;
      for (const pay of relevant) used.add(pay.ref);
      for (const row of group) byRef.set(row.ref, { ...blankAssignment(true), notes: ['ambiguous_payment'] });
      continue;
    }
    if (direct) {
      for (const row of group) {
        const pay = relevant.find(item => item.personId === row.personId)!;
        used.add(pay.ref);
        byRef.set(row.ref, assignmentFrom(pay, pay.amountCents));
      }
      continue;
    }
    if (relevant.length === 1) {
      const pay = relevant[0];
      used.add(pay.ref);
      const ordered = [...group].sort((a, b) => a.ref.localeCompare(b.ref));
      const base = Math.floor(pay.amountCents / ordered.length);
      const rem = pay.amountCents % ordered.length;
      if (rem !== 0) uneven += 1;
      ordered.forEach((row, index) => {
        const amount = base + (index < rem ? 1 : 0);
        const assigned = assignmentFrom(pay, amount);
        if (rem !== 0) assigned.notes.push('uneven_split');
        byRef.set(row.ref, assigned);
      });
      continue;
    }
    ambiguous += relevant.length;
    for (const pay of relevant) used.add(pay.ref);
    for (const row of group) byRef.set(row.ref, { ...blankAssignment(true), notes: ['ambiguous_payment'] });
  }
  return { byRef, unused: payments.filter(pay => !used.has(pay.ref)).length, uneven, ambiguous };
}

function blankAssignment(expectsPayment: boolean): PaymentAssignment {
  if (expectsPayment) return { paymentStatus: 'unknown', amountPaidCents: null, paidOn: null, importedPaymentId: null, notes: ['payment_unmatched'] };
  return { paymentStatus: 'free', amountPaidCents: 0, paidOn: null, importedPaymentId: null, notes: [] };
}

function assignmentFrom(pay: PayFact, amount: number): PaymentAssignment {
  const notes = pay.amountDiffers ? ['payment_amount_differs'] : [];
  if (!pay.importedPaymentId) notes.push('payment_not_in_archive');
  return {
    paymentStatus: pay.status,
    amountPaidCents: amount,
    paidOn: pay.paidOn,
    importedPaymentId: pay.importedPaymentId,
    notes,
  };
}

export type TemplateWrite = {
  key: string;
  locationId: string;
  program: string;
  title: string;
  weekday: number;
  startLocal: string;
  durationMin: number;
  capacity: number;
  instructor: string;
  waitlistCapacity: number;
  feeMode: string;
  priceCents: number;
  startsOn: string;
  endsOn: string;
  active: boolean;
  signature: string;
};

export type SessionWrite = {
  key: string;
  templateKey: string;
  locationId: string;
  sessionRef: string;
  title: string;
  occurrenceOn: string;
  startLocal: string;
  endLocal: string;
  capacity: number;
  waitlistCapacity: number;
  status: 'scheduled' | 'cancelled';
  program: string;
  feeMode: string;
  priceCents: number;
  signature: string;
};

export type EventWrite = {
  key: string;
  locationId: string;
  sessionRef: string;
  name: string;
  eventType: string;
  startsOn: string;
  startTime: string;
  endTime: string;
  capacity: number;
  /** Null when GymDesk has no price for it. Families cannot sign up until staff set one. */
  priceCents: number | null;
  memberPriceCents: number | null;
  nonMemberPriceCents: number | null;
  brand: string;
  registered: number;
  waitlistCount: number;
  rankAdvancement: boolean;
  tournament: boolean;
  showInLvlup: boolean;
  brands: string[];
  cancelled: boolean;
  adoptedId: string | null;
  signature: string;
};

export type OfferWrite = {
  key: string;
  locationId: string;
  sessionRef: string;
  title: string;
  startsOn: string;
  startTime: string;
  endTime: string;
  priceCents: number;
  capacity: number;
  waitlistCapacity: number;
  signature: string;
};

export type LeadWrite = {
  key: string;
  locationId: string;
  guardianName: string;
  email: string | null;
  childName: string;
  source: 'gymdesk_visitor' | 'gymdesk_lead';
};

export type BookingWrite = {
  ref: string;
  locationId: string;
  sessionRef: string;
  occurrenceOn: string;
  startLocal: string;
  kind: 'member' | 'trial';
  memberId: string | null;
  /** GymDesk person id when this seat belongs to a member created in this batch. */
  memberKey?: string;
  leadId: string | null;
  status: string;
  bookedAt: string;
  recurrenceGroup: string | null;
  signature: string;
};

export type RegistrationWrite = {
  ref: string;
  locationId: string;
  sessionRef: string;
  startsOn: string;
  startTime: string;
  memberId: string | null;
  memberKey?: string;
  leadId: string | null;
  familyId: string | null;
  status: string;
  bookedAt: string;
  amountPaidCents: number | null;
  paymentStatus: string;
  paidOn: string | null;
  importedPaymentId: string | null;
  waitlistPosition: number | null;
  signature: string;
};

export type TestingEventWrite = {
  key: string;
  locationId: string;
  sessionRef: string;
  heldOn: string;
  name: string;
  priceCents: number;
  signature: string;
};

export type TestingRegWrite = {
  key: string;
  testingKey: string;
  memberId: string;
  status: string;
  paid: boolean;
  signature: string;
};

export type PlanRow = {
  ref: string;
  locationId: string;
  session: string;
  date: string;
  time: string;
  kind: string;
  loaded: boolean;
  paymentStatus: string | null;
  amountPaidCents: number | null;
  reason: string;
};

export type RegistrationPlan = {
  batch: string;
  asOf: string;
  schools: string[];
  exportRows: number;
  upcomingRows: number;
  skippedPast: number;
  loaded: number;
  rowExceptions: { reason: string; ref: string; sessionId?: string }[];
  notes: { reason: string; session: string; date: string; registered?: number; capacity?: number }[];
  templates: TemplateWrite[];
  sessions: SessionWrite[];
  events: EventWrite[];
  offers: OfferWrite[];
  leads: LeadWrite[];
  bookings: BookingWrite[];
  registrations: RegistrationWrite[];
  testingEvents: TestingEventWrite[];
  testingRegs: TestingRegWrite[];
  rows: PlanRow[];
  sessionKindTable: { name: string; kind: string; eventType: string; rows: number }[];
  paymentWithoutBooking: number;
  paymentUnparsed: number;
  unevenSplits: number;
  ambiguousPayments: number;
  recurrenceGroups: number;
  capacityDefaulted: number;
  scheduleRows: number;
  partySlots: PartySlotWrite[];
  partyBookings: PartyBookingWrite[];
  partyRsvps: PartyRsvpWrite[];
  maPlans: MaPlanWrite[];
  maMemberships: MaMembershipWrite[];
  members: MemberWrite[];
};

export type PartySlotWrite = {
  key: string;
  locationId: string;
  date: string;
  time: string;
  end: string;
  signature: string;
};

export type PartyBookingWrite = {
  key: string;
  packageId: string;
  locationId: string;
  memberId: string | null;
  memberKey?: string;
  leadKey: string | null;
  hostName: string;
  hostEmail: string;
  childName: string;
  childAge: string;
  guestCount: number;
  totalCents: number;
  importedPaymentId: string | null;
  paymentStatus: 'paid' | 'unpaid';
  signature: string;
};

export type PartyRsvpWrite = {
  key: string;
  bookingKey: string;
  childFirst: string;
  childLast: string;
  childAge: string;
  parentName: string;
  parentEmail: string;
  signature: string;
};

export type MaPlanWrite = {
  key: string;
  locationId: string;
  name: string;
  amountCents: number;
  signature: string;
};

export type MaMembershipWrite = {
  key: string;
  planKey: string;
  memberId: string;
  /** GymDesk person id. Used when memberId is not in the CRM yet. */
  memberKey: string;
  familyId: string;
  locationId: string;
  startedOn: string;
  endsOn: string;
  label: string;
  signature: string;
};

export type MemberWrite = {
  personId: string;
  locationId: string;
  firstName: string;
  lastName: string;
  birthDate: string | null;
  age: string | null;
  email: string | null;
  phone: string | null;
  guardianFirst: string;
  guardianLast: string;
  guardianEmail: string | null;
  familyName: string;
  source: 'gymdesk_website_signup';
};

function sessionSig(row: Omit<SessionWrite, 'key' | 'templateKey' | 'locationId' | 'sessionRef' | 'signature'>): string {
  return JSON.stringify([row.title, row.occurrenceOn, row.startLocal, row.endLocal, row.capacity, row.waitlistCapacity, row.status, row.program, row.feeMode, row.priceCents]);
}

function templateSig(row: Omit<TemplateWrite, 'key' | 'signature'>): string {
  return JSON.stringify([row.locationId, row.program, row.title, row.weekday, row.startLocal, row.durationMin, row.capacity, row.instructor, row.waitlistCapacity, row.feeMode, row.priceCents, row.startsOn, row.endsOn, row.active]);
}

function eventSig(row: Omit<EventWrite, 'key' | 'locationId' | 'sessionRef' | 'signature' | 'adoptedId'>): string {
  return JSON.stringify([
    row.name,
    row.eventType,
    row.startsOn,
    row.startTime,
    row.endTime,
    row.capacity,
    row.priceCents,
    row.memberPriceCents,
    row.nonMemberPriceCents,
    row.brand,
    row.registered,
    row.waitlistCount,
    row.rankAdvancement,
    row.tournament,
    row.showInLvlup,
    row.brands,
    row.cancelled,
  ]);
}

function offerSig(row: Omit<OfferWrite, 'key' | 'locationId' | 'sessionRef' | 'signature'>): string {
  return JSON.stringify([row.title, row.startsOn, row.startTime, row.endTime, row.priceCents, row.capacity, row.waitlistCapacity]);
}

function bookingStatus(raw: string): string {
  if (['waitlist', 'waitlisted', 'waiting'].includes(raw)) return 'waitlist';
  if (['cancelled', 'canceled'].includes(raw)) return 'cancelled';
  if (raw === 'no_show' || raw === 'no show') return 'no_show';
  if (raw === 'released') return 'released';
  if (raw === 'late_cancel' || raw === 'late cancel') return 'late_cancel';
  return 'booked';
}

function registrationStatus(booking: string): string {
  if (booking === 'waitlist') return 'waitlisted';
  if (booking === 'booked') return 'registered';
  return 'cancelled';
}

type LocatedSchedule = ScheduleRow & { locationId: string; classified: ClassifiedSession };

function matchScheduleOccurrence(input: {
  locationId: string;
  booking: BookingIn;
  scheduleByKey: Map<string, LocatedSchedule>;
  scheduleByOccurrence: Map<string, LocatedSchedule>;
  scheduleByIdDate: Map<string, LocatedSchedule[]>;
  scheduleById: Map<string, LocatedSchedule[]>;
}): LocatedSchedule | undefined {
  const { locationId, booking } = input;
  const byName = input.scheduleByKey.get([locationId, normName(booking.session), booking.date, booking.time].join('|'));
  const sessionId = booking.sessionId || '';
  if (!sessionId) return byName;
  const exact = input.scheduleByOccurrence.get(occurrenceKey(locationId, sessionId, booking.date, booking.time));
  if (exact) return exact;
  const sameDay = input.scheduleByIdDate.get(`${locationId}|${sessionId}|${booking.date}`) || [];
  if (sameDay.length === 1) return sameDay[0];
  const sameId = input.scheduleById.get(`${locationId}|${sessionId}`) || [];
  if (sameId.length === 1) return sameId[0];
  if (byName) return byName;
  return undefined;
}

function bookedStamp(raw: string, date: string, time: string): string {
  const direct = parseClock(raw);
  const dated = parseExportDate(raw);
  if (dated && direct) return `${dated} ${direct}`;
  const matched = raw.match(/(\d{1,2}:\d{2}\s*[ap]m|\d{1,2}:\d{2})/i);
  const clock = matched ? parseClock(matched[1]) : null;
  if (dated && clock) return `${dated} ${clock}`;
  return `${date} ${time}`;
}

function eventForRegistration(events: EventWrite[], row: RegistrationWrite): EventWrite | undefined {
  return events.find(event =>
    event.locationId === row.locationId
    && event.sessionRef === row.sessionRef
    && event.startsOn === row.startsOn
    && event.startTime === row.startTime
  );
}

function campWeeksForHolder(holder: CampPassHolder, weeks: EventWrite[]): EventWrite[] {
  const dated = parseExportDate(holder.week);
  if (dated) {
    let found = weeks.filter(week => week.startsOn === dated);
    if (holder.session) {
      const named = found.filter(week => normName(week.name) === normName(holder.session));
      if (named.length) found = named;
    }
    return found;
  }
  if (holder.session) {
    const named = weeks.filter(week => normName(week.name) === normName(holder.session));
    if (named.length) return named;
  }
  const index = holder.week.match(/(\d+)/);
  if (index && /week/i.test(holder.week)) {
    const sorted = [...weeks].sort((a, b) => a.startsOn.localeCompare(b.startsOn) || a.startTime.localeCompare(b.startTime));
    const week = sorted[Number(index[1]) - 1];
    return week ? [week] : [];
  }
  if (!holder.week && !holder.session) return weeks;
  return [];
}

function expectsPayment(row: ScheduleRow): boolean {
  return row.priceCents > 0 || row.memberPriceCents > 0 || row.nonMemberPriceCents > 0;
}

function signupRole(booking: BookingIn): 'visitor' | 'lead' | '' {
  const type = (booking.bookerType || '').toLowerCase();
  const source = (booking.source || '').toLowerCase();
  if (type.includes('visitor')) return 'visitor';
  if (type.includes('lead') || type.includes('website') || type.includes('signup') || type.includes('sign-up')) return 'lead';
  if ((source.includes('website') || source.includes('signup') || source.includes('sign-up') || source.includes('sign up')) && !type.includes('member')) {
    return 'lead';
  }
  return '';
}

export function isWebsiteSignup(person: { status?: string; type?: string }): boolean {
  const text = `${person.status || ''} ${person.type || ''}`.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  return text.includes('website signup');
}

function splitPersonName(value: string): { first: string; last: string } {
  const parts = String(value || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return { first: '', last: '' };
  return { first: parts[0].slice(0, 80), last: parts.slice(1).join(' ').slice(0, 80) };
}

function contactEmail(value: string): string | null {
  const email = String(value || '').trim().toLowerCase();
  if (email.length < 3 || email.length > 200) return null;
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return null;
  if (UNSAFE_LINK.test(email)) return null;
  return email;
}

function contactPhone(value: string): string | null {
  const phone = String(value || '').trim().slice(0, 40);
  if (!phone || UNSAFE_LINK.test(phone)) return null;
  return phone;
}

function contactAge(value: string): string | null {
  const match = String(value || '').match(/\d{1,3}/);
  if (!match) return null;
  const years = Number(match[0]);
  if (years < 0 || years > 120) return null;
  return String(years);
}

function memberFromRoster(person: RosterPerson): MemberWrite {
  const child = splitPersonName(person.childName || person.guardianName);
  const guardian = splitPersonName(person.guardianName);
  const first = child.first || 'Student';
  const last = child.last || guardian.last || 'Member';
  const email = contactEmail(person.email);
  const birth = person.dob && /^\d{4}-\d{2}-\d{2}$/.test(person.dob) && person.dob >= '1900-01-01' ? person.dob : null;
  return {
    personId: person.personId,
    locationId: person.locationId,
    firstName: first,
    lastName: last,
    birthDate: birth,
    age: birth ? null : contactAge(person.age || ''),
    email,
    phone: contactPhone(person.phone || ''),
    guardianFirst: guardian.first,
    guardianLast: guardian.last || last,
    guardianEmail: email,
    familyName: (person.guardianName || person.childName || `${first} ${last}`).slice(0, 120),
    source: 'gymdesk_website_signup',
  };
}

export function planRegistrations(input: {
  batch: string;
  asOf?: string;
  schools: SchoolExport[];
  overrides: Map<string, string>;
  testPasses: TestPass[];
  context: ImportContext;
  campPass?: 'single' | 'per-week';
  movementAcademy?: { termStart: string; termEnd: string; rows: MovementFee[]; roster?: MovementRosterRow[] };
}): RegistrationPlan {
  if (!BATCH_RE.test(input.batch)) throw new CrmError(400, 'bad_batch', 'Batch label is not a short token.');
  const asOf = input.asOf || CUTOVER_AS_OF;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw new CrmError(400, 'bad_date', 'as-of must be YYYY-MM-DD.');
  const members = new Map(input.context.members.map(row => [row.personId, row]));
  const leads = new Map(input.context.leads.map(row => [`${row.locationId}:${row.personId}`, row]));
  const paymentsByRef = new Map(input.context.payments.map(row => [row.gymdeskRef, row]));
  const roster = new Map<string, RosterPerson>();
  for (const school of input.schools) {
    for (const person of school.roster) roster.set(`${school.locationId}:${person.personId}`, person);
  }

  const templates: TemplateWrite[] = [];
  const sessions: SessionWrite[] = [];
  const events: EventWrite[] = [];
  const offers: OfferWrite[] = [];
  const testingEvents: TestingEventWrite[] = [];
  const scheduleByKey = new Map<string, ScheduleRow & { locationId: string; classified: ClassifiedSession }>();
  const scheduleByOccurrence = new Map<string, ScheduleRow & { locationId: string; classified: ClassifiedSession }>();
  const scheduleByIdDate = new Map<string, (ScheduleRow & { locationId: string; classified: ClassifiedSession })[]>();
  const scheduleById = new Map<string, (ScheduleRow & { locationId: string; classified: ClassifiedSession })[]>();
  const seenOccurrence = new Set<string>();
  const sessionRefDates = new Map<string, Set<string>>();
  let capacityDefaulted = 0;
  const kindNames = new Map<string, { name: string; kind: string; eventType: string; rows: number }>();

  for (const school of input.schools) {
    const groups = new Map<string, (ScheduleRow & { classified: ClassifiedSession })[]>();
    for (const row of school.schedule) {
      const classified = classifySessionName(row.name, input.overrides.get(normName(row.name)));
      if (row.capacityDefaulted) capacityDefaulted += 1;
      const refKey = occurrenceKey(school.locationId, row.sessionRef, row.date, row.start);
      if (seenOccurrence.has(refKey)) continue;
      seenOccurrence.add(refKey);
      const stamped = { ...row, classified };
      const idKey = `${school.locationId}|${row.sessionRef}`;
      const dates = sessionRefDates.get(idKey) || new Set<string>();
      dates.add(row.date);
      sessionRefDates.set(idKey, dates);
      if (classified.kind === 'party') {
        const label = maskPartySessionName(row.date, row.start);
        const current = kindNames.get(label) || { name: label, kind: 'party', eventType: 'party', rows: 0 };
        kindNames.set(label, current);
      } else if (classified.kind !== 'class') {
        const current = kindNames.get(normName(row.name)) || { name: row.name, kind: classified.kind, eventType: classified.eventType, rows: 0 };
        current.kind = classified.kind;
        current.eventType = classified.eventType;
        kindNames.set(normName(row.name), current);
      }
      if (classified.kind === 'unknown') continue;
      const located = { ...stamped, locationId: school.locationId };
      scheduleByKey.set([school.locationId, normName(row.name), row.date, row.start].join('|'), located);
      scheduleByOccurrence.set(refKey, located);
      const idDateKey = `${school.locationId}|${row.sessionRef}|${row.date}`;
      const sameDay = scheduleByIdDate.get(idDateKey) || [];
      sameDay.push(located);
      scheduleByIdDate.set(idDateKey, sameDay);
      const sameId = scheduleById.get(idKey) || [];
      sameId.push(located);
      scheduleById.set(idKey, sameId);
      if (classified.kind === 'class') {
        const groupKey = `${school.locationId}|${row.scheduleId || `once:${row.sessionRef}`}|${row.start}`;
        const list = groups.get(groupKey) || [];
        list.push(stamped);
        groups.set(groupKey, list);
      } else {
        const portal = portalColumns(school.locationId, classified.eventType);
        const event: EventWrite = {
          key: refKey,
          locationId: school.locationId,
          sessionRef: row.sessionRef,
          name: row.name,
          eventType: classified.eventType,
          startsOn: row.date,
          startTime: row.start,
          endTime: row.end,
          capacity: row.capacity,
          priceCents: row.entered ? row.entered.price : row.priceCents,
          memberPriceCents: row.entered ? row.entered.member : row.memberPriceCents,
          nonMemberPriceCents: row.entered ? row.entered.guest : row.nonMemberPriceCents,
          brand: brandOf(school.locationId),
          registered: 0,
          waitlistCount: 0,
          rankAdvancement: classified.kind === 'belt_test',
          tournament: classified.eventType === 'tournament',
          showInLvlup: portal.show,
          brands: portal.brands,
          cancelled: row.cancelled,
          adoptedId: null,
          signature: '',
        };
        events.push(event);
        offers.push({
          key: refKey,
          locationId: school.locationId,
          sessionRef: row.sessionRef,
          title: row.name,
          startsOn: row.date,
          startTime: row.start,
          endTime: row.end,
          priceCents: row.memberPriceCents,
          capacity: Math.max(1, row.capacity),
          waitlistCapacity: row.waitlistCapacity,
          signature: '',
        });
        if (classified.kind === 'belt_test') {
          testingEvents.push({
            key: `regtest:${school.locationId}:${row.sessionRef}`,
            locationId: school.locationId,
            sessionRef: row.sessionRef,
            heldOn: row.date,
            name: row.name,
            priceCents: row.priceCents,
            signature: JSON.stringify([row.date, row.name, row.priceCents]),
          });
        }
      }
    }
    for (const [groupKey, rows] of groups) {
      const first = rows[0];
      const dates = rows.map(row => row.date).sort();
      const key = `regschedule:${groupKey}`;
      const template: TemplateWrite = {
        key,
        locationId: school.locationId,
        program: first.program,
        title: first.name,
        weekday: weekdayOf(first.date),
        startLocal: first.start,
        durationMin: durationMinutes(first.start, first.end),
        capacity: first.capacity,
        instructor: first.instructor,
        waitlistCapacity: first.waitlistCapacity,
        feeMode: first.feeMode,
        priceCents: first.priceCents,
        startsOn: dates[0],
        endsOn: dates[dates.length - 1],
        active: rows.some(row => !row.cancelled),
        signature: '',
      };
      template.signature = templateSig(template);
      templates.push(template);
      for (const row of rows) {
        const session: SessionWrite = {
          key: occurrenceKey(school.locationId, row.sessionRef, row.date, row.start),
          templateKey: key,
          locationId: school.locationId,
          sessionRef: row.sessionRef,
          title: row.name,
          occurrenceOn: row.date,
          startLocal: row.start,
          endLocal: row.end,
          capacity: row.capacity,
          waitlistCapacity: row.waitlistCapacity,
          status: row.cancelled ? 'cancelled' : 'scheduled',
          program: row.program,
          feeMode: row.feeMode,
          priceCents: row.priceCents,
          signature: '',
        };
        session.signature = sessionSig(session);
        sessions.push(session);
      }
    }
  }

  for (const testing of testingEvents) {
    const shared = (sessionRefDates.get(`${testing.locationId}|${testing.sessionRef}`)?.size || 0) > 1;
    if (!shared) continue;
    const start = events.find(event =>
      event.locationId === testing.locationId
      && event.sessionRef === testing.sessionRef
      && event.startsOn === testing.heldOn
    )?.startTime || '';
    testing.key = `regtest:${testing.locationId}:${testing.sessionRef}:${testing.heldOn}:${start}`;
  }

  const leadWrites = new Map<string, LeadWrite>();
  const rowExceptions: RegistrationPlan['rowExceptions'] = [];
  const planRows: PlanRow[] = [];
  const loadedBookings: {
    ref: string;
    locationId: string;
    personId: string;
    familyKey: string;
    session: string;
    date: string;
    time: string;
    status: string;
    bookedAt: string;
    schedule: ScheduleRow & { locationId: string; classified: ClassifiedSession };
    member: KnownMember | null;
    leadId: string | null;
    createLead: boolean;
  }[] = [];
  let exportRows = 0;
  let skippedPast = 0;
  let upcomingRows = 0;

  function familyKey(locationId: string, personId: string): string {
    const member = members.get(personId);
    if (member?.familyId) return `crm:${member.familyId}`;
    const person = roster.get(`${locationId}:${personId}`);
    if (person?.familyKey) return `csv:${locationId}:${person.familyKey}`;
    return `solo:${locationId}:${personId}`;
  }

  for (const school of input.schools) {
    exportRows += school.bookings.length + school.bookingRejected;
    for (let index = 0; index < school.bookingRejected; index += 1) {
      upcomingRows += 1;
      const ref = sha(['bad', school.locationId, String(index)]);
      rowExceptions.push({ reason: 'unreadable', ref });
      planRows.push({ ref, locationId: school.locationId, session: '', date: '', time: '', kind: '', loaded: false, paymentStatus: null, amountPaidCents: null, reason: 'unreadable' });
    }
    for (const booking of school.bookings) {
      if (!booking.time || !booking.session || !booking.personId) {
        upcomingRows += 1;
        const ref = sha(['badrow', school.locationId, booking.personId, booking.session, booking.date]);
        rowExceptions.push({ reason: 'unreadable', ref });
        planRows.push({ ref, locationId: school.locationId, session: booking.session, date: booking.date, time: booking.time, kind: '', loaded: false, paymentStatus: null, amountPaidCents: null, reason: 'unreadable' });
        continue;
      }
      if (booking.date < asOf) {
        skippedPast += 1;
        continue;
      }
      upcomingRows += 1;
      const ref = registrationRef(school.locationId, booking.personId, booking.session, booking.date, booking.time);
      const classified = classifySessionName(booking.session, input.overrides.get(normName(booking.session)));
      const fail = (reason: string) => {
        const sessionId = reason === 'session_not_in_schedule' ? (booking.sessionId || '') : '';
        rowExceptions.push(sessionId ? { reason, ref, sessionId } : { reason, ref });
        planRows.push({ ref, locationId: school.locationId, session: booking.session, date: booking.date, time: booking.time, kind: classified.kind, loaded: false, paymentStatus: null, amountPaidCents: null, reason });
      };
      if (booking.mismatch) {
        fail('school_mismatch');
        continue;
      }
      if (classified.kind === 'unknown') {
        fail('unknown_session_kind');
        continue;
      }
      const schedule = matchScheduleOccurrence({
        locationId: school.locationId,
        booking,
        scheduleByKey,
        scheduleByOccurrence,
        scheduleByIdDate,
        scheduleById,
      });
      if (!schedule || schedule.classified.kind === 'unknown') {
        fail(schedule ? 'unknown_session_kind' : 'session_not_in_schedule');
        continue;
      }
      const member = members.get(booking.personId) || null;
      if (member && !member.familyId && schedule.classified.kind !== 'class') {
        fail('member_without_family');
        continue;
      }
      const hinted = signupRole(booking);
      let rosterPerson = roster.get(`${school.locationId}:${booking.personId}`);
      const existingLead = leads.get(`${school.locationId}:${booking.personId}`);
      if (!member && !existingLead && hinted && !rosterPerson) {
        rosterPerson = {
          personId: booking.personId,
          locationId: school.locationId,
          familyKey: '',
          role: hinted,
          guardianName: 'Website signup',
          childName: '',
          email: '',
        };
        roster.set(`${school.locationId}:${booking.personId}`, rosterPerson);
      }
      if (!member && !existingLead && rosterPerson?.role === 'member') {
        fail('person_not_found');
        continue;
      }
      if (!member && !existingLead && !rosterPerson) {
        fail('person_not_found');
        continue;
      }
      const signupMember = Boolean(rosterPerson && rosterPerson.role !== 'member' && !member && isWebsiteSignup(rosterPerson));
      loadedBookings.push({
        ref,
        locationId: school.locationId,
        personId: booking.personId,
        familyKey: familyKey(school.locationId, booking.personId),
        session: booking.session,
        date: booking.date,
        time: booking.time,
        status: bookingStatus(booking.status),
        bookedAt: bookedStamp(booking.bookedAt, booking.date, booking.time),
        schedule,
        member,
        leadId: existingLead?.crmId || null,
        createLead: !member && !existingLead && !signupMember,
      });
    }
  }

  const memberWrites = new Map<string, MemberWrite>();
  const rememberSignup = (locationId: string, personId: string, maStatus = '') => {
    if (members.has(personId) || memberWrites.has(`${locationId}:${personId}`)) return;
    const person = roster.get(`${locationId}:${personId}`);
    if (!person || person.role === 'member') return;
    const maSignup = maStatus.toLowerCase().replace(/[_-]+/g, ' ').includes('website signup');
    if (!isWebsiteSignup(person) && !maSignup) return;
    memberWrites.set(`${locationId}:${personId}`, memberFromRoster(person));
  };
  for (const row of loadedBookings) rememberSignup(row.locationId, row.personId);
  for (const school of input.schools) {
    for (const holder of school.campHolders || []) rememberSignup(school.locationId, holder.personId);
  }
  const academyRows = [
    ...(input.movementAcademy?.roster || []),
    ...input.schools.flatMap(school => school.movementRoster || []),
  ];
  for (const row of academyRows) {
    const person = roster.get(`${row.locationId}:${row.personId}`);
    const name = row.name || person?.childName || person?.guardianName || '';
    const asOf = row.termStart || input.movementAcademy?.termStart || '';
    if (adultOnKidsPlan(row.plan, name, { age: row.age || person?.age, dob: row.dob || person?.dob, asOf })) continue;
    rememberSignup(row.locationId, row.personId, row.status);
  }

  const seenRefs = new Set<string>();
  const uniqueLoaded = [];
  for (const row of loadedBookings) {
    if (seenRefs.has(row.ref)) {
      rowExceptions.push({ reason: 'duplicate', ref: row.ref });
      planRows.push({ ref: row.ref, locationId: row.locationId, session: row.session, date: row.date, time: row.time, kind: row.schedule.classified.kind, loaded: false, paymentStatus: null, amountPaidCents: null, reason: 'duplicate' });
      continue;
    }
    seenRefs.add(row.ref);
    uniqueLoaded.push(row);
    if (row.createLead) {
      const person = roster.get(`${row.locationId}:${row.personId}`);
      if (person && person.role !== 'member') {
        const key = `reglead:${row.locationId}:${row.personId}`;
        if (!leadWrites.has(key)) {
          leadWrites.set(key, {
            key,
            locationId: row.locationId,
            guardianName: person.guardianName,
            email: person.email || null,
            childName: person.childName,
            source: person.role === 'visitor' ? 'gymdesk_visitor' : 'gymdesk_lead',
          });
        }
      }
    }
  }

  const classCounts = new Map<string, number>();
  for (const row of uniqueLoaded) {
    if (row.schedule.classified.kind !== 'class') continue;
    const key = `${row.locationId}|${row.personId}|${normName(row.session)}`;
    classCounts.set(key, (classCounts.get(key) || 0) + 1);
  }
  const recurrenceKeys = new Set<string>();
  for (const [key, count] of classCounts) if (count >= RECURRENCE_MIN) recurrenceKeys.add(key);

  const paymentsBySession = new Map<string, PayFact[]>();
  const paymentsBySlot = new Map<string, PayFact[]>();
  let paymentUnparsed = 0;
  let paymentWithoutBooking = 0;
  for (const school of input.schools) {
    for (const payment of school.payments) {
      const described = payment.description ? parseBookingPaymentDescription(payment.description) : null;
      if (!described) {
        if ((payment.description || '').trim().toLowerCase().startsWith('booking:')) paymentUnparsed += 1;
        continue;
      }
      if (described.date < asOf) continue;
      if (payment.status !== 'paid' && payment.status !== 'refunded') continue;
      const known = paymentsByRef.get(payment.ref);
      const fact: PayFact = {
        ref: payment.ref,
        personId: payment.memberId,
        familyKey: familyKey(school.locationId, payment.memberId),
        amountCents: payment.amountCents,
        status: payment.status,
        paidOn: payment.paidOn,
        importedPaymentId: known?.id || null,
        amountDiffers: known?.amountCents != null && known.amountCents !== payment.amountCents,
      };
      const key = [school.locationId, normName(described.name), described.date, described.time].join('|');
      const list = paymentsBySession.get(key) || [];
      list.push(fact);
      paymentsBySession.set(key, list);
      const slot = [school.locationId, described.date, described.time].join('|');
      const slotList = paymentsBySlot.get(slot) || [];
      slotList.push(fact);
      paymentsBySlot.set(slot, slotList);
    }
  }

  const bySession = new Map<string, typeof uniqueLoaded>();
  for (const row of uniqueLoaded) {
    if (row.schedule.classified.kind === 'class') continue;
    const key = [row.locationId, normName(row.session), row.date, row.time].join('|');
    const list = bySession.get(key) || [];
    list.push(row);
    bySession.set(key, list);
  }
  const assigned = new Map<string, PaymentAssignment>();
  let unevenSplits = 0;
  let ambiguousPayments = 0;
  const consumedSessions = new Set<string>();
  const usedPartyPayments = new Set<string>();
  const partyHosts = new Map<string, { personId: string; payment: { ref: string; personId: string; amountCents: number; status: 'paid' | 'refunded'; paidOn: string; importedPaymentId: string | null } | null; guestRefs: string[] }>();
  const partyNotes: RegistrationPlan['notes'] = [];
  for (const [key, group] of bySession) {
    consumedSessions.add(key);
    if (group[0].schedule.classified.kind === 'party') {
      const slot = [group[0].locationId, group[0].date, group[0].time].join('|');
      const schoolHosts = input.schools.find(school => school.locationId === group[0].locationId)?.partyHosts || [];
      const listed = schoolHosts.filter(host => {
        if (host.sessionRef && host.sessionRef === group[0].schedule.sessionRef) {
          return host.date === group[0].date && host.time === group[0].time;
        }
        if (host.date === group[0].date && host.time === group[0].time) return true;
        return Boolean(host.session) && normName(host.session) === normName(group[0].session);
      });
      if (listed.length) {
        if (listed.length > 1) partyNotes.push({ reason: 'party_host_ambiguous', session: group[0].session, date: group[0].date });
        const host = listed[0];
        const slotPays = (paymentsBySlot.get(slot) || []).filter(pay => pay.status === 'paid' && pay.personId === host.personId);
        const payment = slotPays[0] || null;
        if (payment) usedPartyPayments.add(payment.ref);
        const sessionPays = paymentsBySession.get(key) || [];
        paymentWithoutBooking += sessionPays.filter(pay => !payment || pay.ref !== payment.ref).length;
        for (const row of group) {
          if (row.personId === host.personId && payment) {
            assigned.set(row.ref, assignmentFrom(payment, payment.amountCents));
          } else if (row.personId === host.personId) {
            assigned.set(row.ref, blankAssignment(expectsPayment(row.schedule)));
          } else {
            assigned.set(row.ref, { paymentStatus: 'free', amountPaidCents: 0, paidOn: null, importedPaymentId: null, notes: [] });
          }
        }
        partyHosts.set(slot, {
          personId: host.personId,
          payment,
          guestRefs: group.filter(row => row.personId !== host.personId).map(row => row.ref),
        });
        continue;
      }
      const party = assignPartyHost({
        bookings: group.map(row => ({ ref: row.ref, personId: row.personId })),
        payments: paymentsBySlot.get(slot) || [],
        expectsPayment: expectsPayment(group[0].schedule),
      });
      for (const ref of party.usedPaymentRefs) usedPartyPayments.add(ref);
      for (const note of party.notes) partyNotes.push({ reason: note, session: group[0].session, date: group[0].date });
      for (const [ref, value] of party.byRef) {
        assigned.set(ref, {
          paymentStatus: value.paymentStatus === 'paid' ? 'paid' : value.paymentStatus === 'unknown' ? 'unknown' : 'free',
          amountPaidCents: value.amountPaidCents,
          paidOn: value.paidOn,
          importedPaymentId: value.importedPaymentId,
          notes: value.notes,
        });
      }
      if (party.hostPersonId && party.payment) {
        partyHosts.set(slot, {
          personId: party.hostPersonId,
          payment: party.payment,
          guestRefs: group.filter(row => row.personId !== party.hostPersonId).map(row => row.ref),
        });
      }
      continue;
    }
    const result = assignSessionPayments(group.map(row => ({
      ref: row.ref,
      personId: row.personId,
      familyKey: row.familyKey,
      expectsPayment: expectsPayment(row.schedule),
    })), paymentsBySession.get(key) || []);
    unevenSplits += result.uneven;
    ambiguousPayments += result.ambiguous;
    paymentWithoutBooking += result.unused;
    for (const [ref, value] of result.byRef) assigned.set(ref, value);
  }
  for (const [key, list] of paymentsBySession) {
    if (consumedSessions.has(key)) continue;
    const fresh = list.filter(row => !usedPartyPayments.has(row.ref));
    paymentWithoutBooking += fresh.length;
  }

  const passes = new Map(input.testPasses.map(row => [[normName(row.session), row.date, parseClock(row.time) || row.time, row.personId].join('|'), row]));
  const bookings: BookingWrite[] = [];
  const registrations: RegistrationWrite[] = [];
  let derivedRegistrations = 0;
  const testingRegs: TestingRegWrite[] = [];
  const notes: RegistrationPlan['notes'] = [...partyNotes];
  const waitlists = new Map<string, { ref: string; bookedAt: string }[]>();

  for (const row of uniqueLoaded) {
    const kindKey = row.schedule.classified.kind === 'party'
      ? maskPartySessionName(row.date, row.time)
      : normName(row.session);
    const kindName = kindNames.get(kindKey);
    if (kindName) kindName.rows += 1;
    else if (row.schedule.classified.kind === 'party') {
      kindNames.set(kindKey, { name: kindKey, kind: 'party', eventType: 'party', rows: 1 });
    } else if (row.schedule.classified.kind !== 'class') {
      kindNames.set(normName(row.session), { name: row.session, kind: row.schedule.classified.kind, eventType: row.schedule.classified.eventType, rows: 1 });
    }
    if (row.schedule.cancelled) notes.push({ reason: 'cancelled_session', session: row.session, date: row.date });
    if (row.schedule.classified.kind === 'class') {
      const recurKey = `${row.locationId}|${row.personId}|${normName(row.session)}`;
      const signup = memberWrites.get(`${row.locationId}:${row.personId}`);
      const booking: BookingWrite = {
        ref: row.ref,
        locationId: row.locationId,
        sessionRef: row.schedule.sessionRef,
        occurrenceOn: row.date,
        startLocal: row.time,
        kind: row.member || signup ? 'member' : 'trial',
        memberId: row.member?.crmId || null,
        memberKey: signup ? row.personId : '',
        leadId: row.member || signup ? null : (row.leadId || `lead:${row.locationId}:${row.personId}`),
        status: row.status,
        bookedAt: row.bookedAt,
        recurrenceGroup: recurrenceKeys.has(recurKey) ? sha(['recur', row.locationId, row.personId, normName(row.session)]) : null,
        signature: '',
      };
      booking.signature = JSON.stringify([booking.status, booking.kind, booking.recurrenceGroup || '', booking.bookedAt, booking.sessionRef, booking.occurrenceOn, booking.startLocal]);
      bookings.push(booking);
      planRows.push({ ref: row.ref, locationId: row.locationId, session: row.session, date: row.date, time: row.time, kind: 'class', loaded: true, paymentStatus: null, amountPaidCents: null, reason: '' });
      continue;
    }
    let payment = assigned.get(row.ref) || blankAssignment(expectsPayment(row.schedule));
    const pass = passes.get([normName(row.session), row.date, row.time, row.personId].join('|'));
    if (pass && row.schedule.classified.kind === 'belt_test' && payment.paymentStatus !== 'paid' && payment.paymentStatus !== 'refunded') {
      payment = { paymentStatus: 'paid', amountPaidCents: pass.amountCents, paidOn: null, importedPaymentId: null, notes: [] };
    }
    for (const note of payment.notes) {
      if (note === 'uneven_split' || note === 'ambiguous_payment' || note === 'payment_unmatched' || note === 'payment_not_in_archive' || note === 'payment_amount_differs') {
        notes.push({ reason: note, session: row.session, date: row.date });
      }
    }
    const status = payment.paymentStatus === 'refunded' ? 'cancelled' : registrationStatus(row.status);
    if (status === 'waitlisted') {
      const waitKey = occurrenceKey(row.locationId, row.schedule.sessionRef, row.date, row.time);
      const list = waitlists.get(waitKey) || [];
      list.push({ ref: row.ref, bookedAt: row.bookedAt });
      waitlists.set(waitKey, list);
    }
    const signup = memberWrites.get(`${row.locationId}:${row.personId}`);
    const registration: RegistrationWrite = {
      ref: row.ref,
      locationId: row.locationId,
      sessionRef: row.schedule.sessionRef,
      startsOn: row.date,
      startTime: row.time,
      memberId: row.member?.crmId || null,
      memberKey: signup ? row.personId : '',
      leadId: row.member || signup ? null : (row.leadId || `lead:${row.locationId}:${row.personId}`),
      familyId: row.member?.familyId || null,
      status,
      bookedAt: row.bookedAt,
      amountPaidCents: payment.amountPaidCents,
      paymentStatus: payment.paymentStatus,
      paidOn: payment.paidOn,
      importedPaymentId: payment.importedPaymentId,
      waitlistPosition: null,
      signature: '',
    };
    registrations.push(registration);
    planRows.push({
      ref: row.ref,
      locationId: row.locationId,
      session: row.session,
      date: row.date,
      time: row.time,
      kind: row.schedule.classified.kind,
      loaded: true,
      paymentStatus: payment.paymentStatus,
      amountPaidCents: payment.amountPaidCents,
      reason: '',
    });
    if (row.schedule.classified.kind === 'belt_test' && row.member) {
      const shared = (sessionRefDates.get(`${row.locationId}|${row.schedule.sessionRef}`)?.size || 0) > 1;
      const testingKey = shared
        ? `regtest:${row.locationId}:${row.schedule.sessionRef}:${row.date}:${row.time}`
        : `regtest:${row.locationId}:${row.schedule.sessionRef}`;
      testingRegs.push({
        key: `${testingKey}|${row.member.crmId}`,
        testingKey,
        memberId: row.member.crmId,
        status: status === 'cancelled' ? 'withdrawn' : 'registered',
        paid: payment.paymentStatus === 'paid',
        signature: JSON.stringify([status === 'cancelled' ? 'withdrawn' : 'registered', payment.paymentStatus === 'paid']),
      });
    }
  }

  for (const list of waitlists.values()) {
    list.sort((a, b) => a.bookedAt.localeCompare(b.bookedAt) || a.ref.localeCompare(b.ref));
    list.forEach((item, index) => {
      const registration = registrations.find(row => row.ref === item.ref);
      if (registration) registration.waitlistPosition = index + 1;
    });
  }
  for (const registration of registrations) {
    registration.signature = JSON.stringify([
      registration.status,
      registration.paymentStatus,
      registration.amountPaidCents,
      registration.paidOn,
      registration.importedPaymentId,
      registration.waitlistPosition,
      registration.sessionRef,
      registration.startsOn,
      registration.startTime,
    ]);
  }

  if (input.campPass === 'per-week') {
    const weeks = events.filter(row => row.eventType === 'camp' || row.eventType === 'summer_camp').map(row => ({
      locationId: row.locationId,
      sessionRef: row.sessionRef,
      name: row.name,
      date: row.startsOn,
      time: row.startTime,
    }));
    const extra = campPassWeekRefs({
      mode: 'per-week',
      holderRefs: registrations.filter(row => /camp pass/i.test(eventForRegistration(events, row)?.name || '')).map(row => ({
        ref: row.ref,
        personId: row.memberId || row.leadId || row.ref,
        locationId: row.locationId,
        sessionName: eventForRegistration(events, row)?.name || '',
        paymentStatus: row.paymentStatus,
        importedPaymentId: row.importedPaymentId,
        paidOn: row.paidOn,
        memberId: row.memberId,
        leadId: row.leadId,
        familyId: row.familyId,
        bookedAt: row.bookedAt,
      })),
      weeks,
      refFor: registrationRef,
    });
    for (const row of extra) {
      if (registrations.some(existing => existing.ref === row.ref)) continue;
      const week = events.find(event =>
        event.locationId === row.locationId
        && event.sessionRef === row.sessionRef
        && registrationRef(event.locationId, row.personId, event.name, event.startsOn, event.startTime) === row.ref
      );
      const added: RegistrationWrite = {
        ref: row.ref,
        locationId: row.locationId,
        sessionRef: row.sessionRef,
        startsOn: week?.startsOn || '',
        startTime: week?.startTime || '',
        memberId: row.memberId,
        leadId: row.leadId,
        familyId: row.familyId,
        status: 'registered',
        bookedAt: row.bookedAt,
        amountPaidCents: 0,
        paymentStatus: 'paid',
        paidOn: row.paidOn,
        importedPaymentId: row.importedPaymentId,
        waitlistPosition: null,
        signature: '',
      };
      added.signature = JSON.stringify([
        added.status, added.paymentStatus, added.amountPaidCents, added.paidOn,
        added.importedPaymentId, added.waitlistPosition, added.sessionRef, added.startsOn, added.startTime,
      ]);
      registrations.push(added);
      derivedRegistrations += 1;
      notes.push({ reason: 'camp_pass_week', session: row.sessionRef, date: '' });
    }
  }

  for (const school of input.schools) {
    const holders = school.campHolders || [];
    if (!holders.length) continue;
    const weeks = events.filter(event =>
      event.locationId === school.locationId
      && (event.eventType === 'camp' || event.eventType === 'summer_camp')
      && !/pass/i.test(event.name)
    );
    for (const holder of holders) {
      const targets = campWeeksForHolder(holder, weeks);
      if (!targets.length) {
        notes.push({ reason: 'camp_pass_week_unmatched', session: 'Camp pass', date: holder.week });
        continue;
      }
      const member = members.get(holder.personId) || null;
      const person = roster.get(`${school.locationId}:${holder.personId}`);
      const existingLead = leads.get(`${school.locationId}:${holder.personId}`);
      const holderSignup = memberWrites.get(`${school.locationId}:${holder.personId}`);
      if (!member && !holderSignup && !existingLead && (!person || person.role === 'member')) {
        notes.push({ reason: 'person_not_found', session: 'Camp pass', date: holder.week });
        continue;
      }
      if (member && !member.familyId) {
        notes.push({ reason: 'member_without_family', session: 'Camp pass', date: holder.week });
        continue;
      }
      const passPay = school.payments.find(pay => pay.status === 'paid' && pay.memberId === holder.personId && /camp pass/i.test(pay.description || ''));
      const knownPay = passPay ? paymentsByRef.get(passPay.ref) : undefined;
      for (const week of targets) {
        const ref = registrationRef(school.locationId, holder.personId, week.name, week.startsOn, week.startTime);
        if (registrations.some(existing => existing.ref === ref)) continue;
        const added: RegistrationWrite = {
          ref,
          locationId: school.locationId,
          sessionRef: week.sessionRef,
          startsOn: week.startsOn,
          startTime: week.startTime,
          memberId: member?.crmId || null,
          memberKey: holderSignup ? holder.personId : '',
          leadId: member || holderSignup ? null : (existingLead?.crmId || `lead:${school.locationId}:${holder.personId}`),
          familyId: member?.familyId || null,
          status: 'registered',
          bookedAt: `${week.startsOn} ${week.startTime}`,
          amountPaidCents: 0,
          paymentStatus: 'paid',
          paidOn: passPay?.paidOn || null,
          importedPaymentId: knownPay?.id || null,
          waitlistPosition: null,
          signature: '',
        };
        added.signature = JSON.stringify([
          added.status, added.paymentStatus, added.amountPaidCents, added.paidOn,
          added.importedPaymentId, added.waitlistPosition, added.sessionRef, added.startsOn, added.startTime,
        ]);
        registrations.push(added);
        derivedRegistrations += 1;
        notes.push({ reason: 'camp_pass_week', session: week.name, date: week.startsOn });
        if (!member && !holderSignup && person && person.role !== 'member') {
          const key = `reglead:${school.locationId}:${holder.personId}`;
          if (!leadWrites.has(key) && !existingLead) {
            leadWrites.set(key, {
              key,
              locationId: school.locationId,
              guardianName: person.guardianName,
              email: person.email || null,
              childName: person.childName,
              source: person.role === 'visitor' ? 'gymdesk_visitor' : 'gymdesk_lead',
            });
          }
        }
      }
    }
  }

  for (const event of events) {
    const month = event.startsOn.slice(0, 7);
    const matches = (input.context.placeholders || []).filter(row =>
      row.published === false
      && !row.gymdeskSessionRef
      && row.locationId === event.locationId
      && row.eventType === event.eventType
      && row.startsOn.slice(0, 7) === month
    );
    if (matches.length === 1) {
      event.adoptedId = matches[0].id;
      notes.push({ reason: 'adopted_placeholder', session: event.name, date: event.startsOn });
    } else if (matches.length > 1) {
      notes.push({ reason: 'duplicate_risk', session: event.name, date: event.startsOn });
    }
    event.registered = registrations.filter(row => row.sessionRef === event.sessionRef && row.locationId === event.locationId && row.startsOn === event.startsOn && row.startTime === event.startTime && row.status === 'registered').length;
    event.waitlistCount = registrations.filter(row => row.sessionRef === event.sessionRef && row.locationId === event.locationId && row.startsOn === event.startsOn && row.startTime === event.startTime && row.status === 'waitlisted').length;
    if (event.registered > (event.capacity || 0)) {
      notes.push({ reason: 'over_capacity', session: event.name, date: event.startsOn, registered: event.registered, capacity: event.capacity });
    }
    event.signature = eventSig(event);
  }
  for (const offer of offers) offer.signature = offerSig(offer);

  const partySlots: PartySlotWrite[] = [];
  const partyBookings: PartyBookingWrite[] = [];
  const partyRsvps: PartyRsvpWrite[] = [];
  for (const [slot, host] of partyHosts) {
    const [locationId, date, time] = slot.split('|');
    const group = uniqueLoaded.filter(row => row.locationId === locationId && row.date === date && row.time === time && row.schedule.classified.kind === 'party');
    const slotRow = group[0];
    if (!slotRow) continue;
    const hostBooked = group.find(row => row.personId === host.personId);
    const amount = host.payment ? host.payment.amountCents : (slotRow.schedule.nonMemberPriceCents || slotRow.schedule.priceCents);
    const hostPayStatus: 'paid' | 'unpaid' = host.payment ? 'paid' : 'unpaid';
    const matched = matchPartyPackage(input.context.packages || [], locationId, amount, slotRow.schedule.packageName || '');
    if (!matched.packageId) {
      notes.push({ reason: matched.note || 'package_unmatched', session: slotRow.session, date });
      continue;
    }
    if (matched.note) notes.push({ reason: matched.note, session: slotRow.session, date });
    const person = roster.get(`${locationId}:${host.personId}`);
    const hostMember = members.get(host.personId) || hostBooked?.member || null;
    const hostSignup = memberWrites.get(`${locationId}:${host.personId}`);
    const key = partySlotRef(locationId, date, time);
    partySlots.push({
      key, locationId, date, time, end: slotRow.schedule.end,
      signature: JSON.stringify([locationId, date, time, slotRow.schedule.end]),
    });
    const guests = group.filter(row => row.personId !== host.personId);
    partyBookings.push({
      key,
      packageId: matched.packageId,
      locationId,
      memberId: hostMember?.crmId || null,
      memberKey: hostSignup ? host.personId : '',
      leadKey: hostMember || hostSignup ? null : `reglead:${locationId}:${host.personId}`,
      hostName: person?.guardianName || 'Host',
      hostEmail: person?.email || '',
      childName: person?.childName || person?.guardianName || 'Student',
      childAge: '',
      guestCount: Math.max(1, guests.length),
      totalCents: amount,
      importedPaymentId: host.payment?.importedPaymentId || null,
      paymentStatus: hostPayStatus,
      signature: JSON.stringify([matched.packageId, amount, host.payment?.importedPaymentId || null, Math.max(1, guests.length), hostPayStatus]),
    });
    for (const guest of guests) {
      const guestPerson = roster.get(`${locationId}:${guest.personId}`);
      const label = (guestPerson?.childName || guestPerson?.guardianName || '').trim();
      if (!label) {
        notes.push({ reason: 'party_guest_incomplete', session: slotRow.session, date });
        continue;
      }
      const parts = label.split(/\s+/);
      partyRsvps.push({
        key: guest.ref,
        bookingKey: key,
        childFirst: parts[0] || 'Guest',
        childLast: parts.slice(1).join(' ') || 'Guest',
        childAge: '',
        parentName: guestPerson?.guardianName || label,
        parentEmail: guestPerson?.email || '',
        signature: guest.ref,
      });
    }
  }
  const academyMembers = [
    ...input.context.members.map(row => ({ personId: row.personId, familyId: row.familyId })),
    ...[...memberWrites.values()]
      .filter(row => !input.context.members.some(member => member.personId === row.personId))
      .map(row => ({ personId: row.personId, familyId: `signup:${row.personId}` })),
  ];
  const feeAcademy = input.movementAcademy?.termStart && input.movementAcademy.termEnd
    ? movementEnrollments({
      rows: input.movementAcademy.rows,
      termStart: input.movementAcademy.termStart,
      termEnd: input.movementAcademy.termEnd,
      members: academyMembers,
    })
    : { plans: [], memberships: [], skipped: [] as { reason: string; plan?: string }[] };
  const rosterRows = (input.movementAcademy?.roster || []).map(row => {
    const person = roster.get(`${row.locationId}:${row.personId}`);
    return {
      ...row,
      age: row.age || person?.age || '',
      dob: row.dob || person?.dob || '',
      name: row.name || person?.childName || person?.guardianName || '',
    };
  });
  const rosterAcademy = rosterRows.length
    ? movementRosterEnrollments({
      rows: rosterRows,
      defaultStart: input.movementAcademy?.termStart || '',
      defaultEnd: input.movementAcademy?.termEnd || '',
      members: academyMembers,
      payments: input.schools.flatMap(school => school.payments.map(pay => ({
        personId: pay.memberId,
        paidOn: pay.paidOn,
        amountCents: pay.amountCents,
        description: pay.description || '',
        status: pay.status,
        ref: pay.ref,
      }))),
    })
    : { plans: [], memberships: [], skipped: [] as { reason: string; plan?: string }[] };
  const academy = {
    plans: [...feeAcademy.plans, ...rosterAcademy.plans.filter(plan => !feeAcademy.plans.some(existing => existing.key === plan.key))],
    memberships: [...feeAcademy.memberships, ...rosterAcademy.memberships],
    skipped: [...feeAcademy.skipped, ...rosterAcademy.skipped],
  };
  for (const skip of academy.skipped) {
    const planName = 'plan' in skip && typeof skip.plan === 'string' ? skip.plan : '';
    notes.push({
      reason: skip.reason,
      session: skip.reason === 'unpriced_plan' && planName ? planName : 'Movement Academy',
      date: '',
    });
  }
  for (const row of rosterAcademy.memberships) {
    if (row.paymentRef) notes.push({ reason: 'ma_payment_matched', session: 'Movement Academy', date: row.startedOn });
  }
  const maMemberships: MaMembershipWrite[] = academy.memberships.flatMap(row => {
    const known = input.context.members.find(member => member.personId === row.personId);
    const created = [...memberWrites.values()].some(member => member.personId === row.personId);
    if (!known && !created) return [];
    const familyId = known?.familyId && /^[0-9a-f-]{36}$/i.test(known.familyId) ? known.familyId : '';
    return [{
      key: row.key,
      planKey: row.planKey,
      memberId: known?.crmId || '',
      memberKey: row.personId,
      familyId,
      locationId: row.locationId,
      startedOn: row.startedOn,
      endsOn: row.endsOn,
      label: row.label,
      signature: row.signature,
    }];
  });

  return {
    batch: input.batch,
    asOf,
    schools: input.schools.map(school => school.locationId).sort(),
    exportRows,
    upcomingRows,
    skippedPast,
    loaded: bookings.length + registrations.length - derivedRegistrations,
    rowExceptions,
    notes,
    templates,
    sessions,
    events,
    offers,
    leads: [...leadWrites.values()],
    bookings,
    registrations,
    testingEvents,
    testingRegs,
    rows: planRows,
    sessionKindTable: [...kindNames.values()].sort((a, b) => a.name.localeCompare(b.name)),
    paymentWithoutBooking,
    paymentUnparsed,
    unevenSplits,
    ambiguousPayments,
    recurrenceGroups: recurrenceKeys.size,
    capacityDefaulted,
    scheduleRows: input.schools.reduce((sum, school) => sum + school.schedule.length, 0),
    partySlots,
    partyBookings,
    partyRsvps,
    maPlans: academy.plans,
    maMemberships,
    members: [...memberWrites.values()],
  };
}

type EventWritePrices = Pick<EventWrite, 'priceCents' | 'memberPriceCents' | 'nonMemberPriceCents'>;

/** A price staff typed here stays when GymDesk has none. */
function keepPrices(row: EventWrite, saved: EventWritePrices | undefined): EventWrite {
  if (!saved || (row.priceCents != null && row.memberPriceCents != null && row.nonMemberPriceCents != null)) return row;
  const kept = {
    ...row, priceCents: row.priceCents ?? saved.priceCents,
    memberPriceCents: row.memberPriceCents ?? saved.memberPriceCents, nonMemberPriceCents: row.nonMemberPriceCents ?? saved.nonMemberPriceCents,
  };
  return { ...kept, signature: eventSig(kept) };
}

export type ExistingSnapshot = {
  templates: Map<string, { id: string; signature: string }>;
  sessions: Map<string, { id: string; signature: string }>;
  events: Map<string, { id: string; signature: string; prices?: EventWritePrices }>;
  offers: Map<string, { id: string; signature: string }>;
  leads: Map<string, { id: string; signature: string }>;
  bookings: Map<string, { id: string; signature: string }>;
  registrations: Map<string, { id: string; signature: string }>;
  testingEvents: Map<string, { id: string; signature: string }>;
  testingRegs: Map<string, { id: string; signature: string }>;
  partySlots: Map<string, { id: string; signature: string }>;
  partyBookings: Map<string, { id: string; signature: string }>;
  partyRsvps: Map<string, { id: string; signature: string }>;
  maPlans: Map<string, { id: string; signature: string }>;
  maMemberships: Map<string, { id: string; signature: string }>;
  money: MoneyTables;
};

export function emptySnapshot(): ExistingSnapshot {
  return {
    templates: new Map(),
    sessions: new Map(),
    events: new Map(),
    offers: new Map(),
    leads: new Map(),
    bookings: new Map(),
    registrations: new Map(),
    testingEvents: new Map(),
    testingRegs: new Map(),
    partySlots: new Map(),
    partyBookings: new Map(),
    partyRsvps: new Map(),
    maPlans: new Map(),
    maMemberships: new Map(),
    money: emptyMoney(),
  };
}

type Diff<T> = { insert: T[]; update: T[]; unchanged: number };

function diffRows<T extends { signature: string }>(rows: T[], existing: Map<string, { signature: string }>, keyOf: (row: T) => string): Diff<T> {
  const insert: T[] = [];
  const update: T[] = [];
  let unchanged = 0;
  for (const row of rows) {
    const found = existing.get(keyOf(row));
    if (!found) insert.push(row);
    else if (found.signature !== row.signature) update.push(row);
    else unchanged += 1;
  }
  return { insert, update, unchanged };
}

export type RegistrationDiff = {
  templates: Diff<TemplateWrite>;
  sessions: Diff<SessionWrite>;
  events: Diff<EventWrite>;
  offers: Diff<OfferWrite>;
  leads: Diff<LeadWrite & { signature: string }>;
  bookings: Diff<BookingWrite>;
  registrations: Diff<RegistrationWrite>;
  testingEvents: Diff<TestingEventWrite>;
  testingRegs: Diff<TestingRegWrite>;
  partySlots: Diff<PartySlotWrite>;
  partyBookings: Diff<PartyBookingWrite>;
  partyRsvps: Diff<PartyRsvpWrite>;
  maPlans: Diff<MaPlanWrite>;
  maMemberships: Diff<MaMembershipWrite>;
  counts: { inserted: number; updated: number; unchanged: number };
};

export function diffAgainstExisting(plan: RegistrationPlan, existing: ExistingSnapshot): RegistrationDiff {
  const leads = diffRows(plan.leads.map(row => ({ ...row, signature: 'lead' })), existing.leads, row => row.key);
  const parts = {
    templates: diffRows(plan.templates, existing.templates, row => row.key),
    sessions: diffRows(plan.sessions, existing.sessions, row => row.key),
    events: diffRows(plan.events.map(row => keepPrices(row, existing.events.get(row.key)?.prices)), existing.events, row => row.key),
    offers: diffRows(plan.offers, existing.offers, row => row.key),
    leads,
    bookings: diffRows(plan.bookings, existing.bookings, row => row.ref),
    registrations: diffRows(plan.registrations, existing.registrations, row => row.ref),
    testingEvents: diffRows(plan.testingEvents, existing.testingEvents, row => row.key),
    testingRegs: diffRows(plan.testingRegs, existing.testingRegs, row => row.key),
    partySlots: diffRows(plan.partySlots, existing.partySlots, row => row.key),
    partyBookings: diffRows(plan.partyBookings, existing.partyBookings, row => row.key),
    partyRsvps: diffRows(plan.partyRsvps, existing.partyRsvps, row => row.key),
    maPlans: diffRows(plan.maPlans, existing.maPlans, row => row.key),
    maMemberships: diffRows(plan.maMemberships, existing.maMemberships, row => row.key),
  };
  const inserted = Object.values(parts).reduce((sum, part) => sum + part.insert.length, 0);
  const updated = Object.values(parts).reduce((sum, part) => sum + part.update.length, 0);
  const unchanged = Object.values(parts).reduce((sum, part) => sum + part.unchanged, 0);
  return { ...parts, counts: { inserted, updated, unchanged } };
}

export function commitDiff(snapshot: ExistingSnapshot, diff: RegistrationDiff): ExistingSnapshot {
  const next = emptySnapshot();
  next.money = snapshot.money;
  const copy = <T extends { signature: string }>(source: Map<string, { id: string; signature: string }>, part: Diff<T>, keyOf: (row: T) => string) => {
    const out = new Map(source);
    for (const row of part.insert) out.set(keyOf(row), { id: `mem:${keyOf(row)}`, signature: row.signature });
    for (const row of part.update) {
      const prev = out.get(keyOf(row));
      out.set(keyOf(row), { id: prev?.id || `mem:${keyOf(row)}`, signature: row.signature });
    }
    return out;
  };
  next.templates = copy(snapshot.templates, diff.templates, row => row.key);
  next.sessions = copy(snapshot.sessions, diff.sessions, row => row.key);
  next.events = copy(snapshot.events, diff.events, row => row.key);
  next.offers = copy(snapshot.offers, diff.offers, row => row.key);
  next.leads = copy(snapshot.leads, diff.leads, row => row.key);
  next.bookings = copy(snapshot.bookings, diff.bookings, row => row.ref);
  next.registrations = copy(snapshot.registrations, diff.registrations, row => row.ref);
  next.testingEvents = copy(snapshot.testingEvents, diff.testingEvents, row => row.key);
  next.testingRegs = copy(snapshot.testingRegs, diff.testingRegs, row => row.key);
  next.partySlots = copy(snapshot.partySlots, diff.partySlots, row => row.key);
  next.partyBookings = copy(snapshot.partyBookings, diff.partyBookings, row => row.key);
  next.partyRsvps = copy(snapshot.partyRsvps, diff.partyRsvps, row => row.key);
  next.maPlans = copy(snapshot.maPlans, diff.maPlans, row => row.key);
  next.maMemberships = copy(snapshot.maMemberships, diff.maMemberships, row => row.key);
  return next;
}

export type Statement = { sql: string; params: unknown[] };

function leadPlaceholder(value: string | null, leads: LeadWrite[]): string | null {
  if (!value || !value.startsWith('lead:')) return value;
  const key = `reglead:${value.slice('lead:'.length)}`;
  return leads.some(row => row.key === key) ? key : value;
}

function leadLink(leadId: string | null): { direct: string | null; key: string | null } {
  if (leadId && leadId.startsWith('lead:')) return { direct: null, key: `reglead:${leadId.slice('lead:'.length)}` };
  return { direct: leadId, key: null };
}

export function statementsFor(plan: RegistrationPlan, diff: RegistrationDiff): Statement[] {
  const out: Statement[] = [];
  const batch = plan.batch;
  for (const row of plan.members) {
    const firebaseKey = `gymdesk_${row.personId}`;
    const contactRef = `signup-contact:${row.locationId}:${row.personId}`;
    out.push({
      sql: `with existing as (
          select m.id from members m
          left join external_ids e on e.entity_id = m.id and e.system = 'gymdesk' and e.entity_type = 'member'
          where m.firebase_student_key = $1 or e.value = $2
          limit 1
        ),
        fam as (
          insert into families (display_name)
          select $3 where not exists (select 1 from existing)
          returning id
        ),
        mem as (
          insert into members (
            family_id, location_id, first_name, last_name, birth_date, email, prospect_age,
            status, firebase_student_key, brand, source, import_batch
          )
          select fam.id, $4, $5, $6, $7::date, $8, $9, 'active', $1, $10, 'gymdesk_website_signup', $11
          from fam
          returning id, family_id
        ),
        linked as (
          insert into external_ids (entity_type, entity_id, system, value)
          select 'member', mem.id, 'gymdesk', $2 from mem
          returning entity_id
        ),
        contact as (
          insert into member_contacts (
            family_id, member_id, kind, first_name, last_name, phone, email, relationship, sort_order, gymdesk_ref
          )
          select mem.family_id, mem.id, 'other', $12, $13, $14, $15, 'guardian', 0, $16
          from mem
          where $12 <> '' and $13 <> ''
            and not exists (select 1 from member_contacts existing where existing.gymdesk_ref = $16)
          returning id
        )
        select id from mem
        union all select entity_id from linked
        union all select id from contact`,
      params: [
        firebaseKey,
        row.personId,
        row.familyName,
        row.locationId,
        row.firstName,
        row.lastName,
        row.birthDate,
        row.email,
        row.age,
        row.locationId === 'goninjaW' || row.locationId === 'goninjaV' ? 'goninja' : 'lvlup',
        batch,
        row.guardianFirst,
        row.guardianLast,
        row.phone,
        row.guardianEmail,
        contactRef,
      ],
    });
  }
  for (const row of [...diff.templates.insert, ...diff.templates.update]) {
    if (diff.templates.insert.includes(row)) {
      // Only a new series is marked as a first class by its title. After that the mark is the staff's.
      const first = isFirstClassSchool(row.locationId) ? firstClassTitle(row.title) : null;
      out.push({
        sql: `with created as (
          insert into class_templates (
            location_id, program, title, weekday, start_local, duration_min, capacity, active,
            instructor, instructors, waitlist_capacity, fee_mode, price_cents, session_kind, starts_on, ends_on,
            trial_open, trial_program, age_min, age_max
          ) values (
            $1, $2::program_code, $3, $4, $5::time, $6, $7, $8,
            $9, array[$9]::text[], $10, $11, $12, 'class', $13::date, $14::date,
            $16, $17, $18, $19
          ) returning id
        )
        insert into external_ids (entity_type, entity_id, system, value)
        select 'class', id, 'gymdesk', $15 from created`,
        params: [row.locationId, row.program, row.title, row.weekday, `${row.startLocal}:00`, row.durationMin, row.capacity, row.active, row.instructor, row.waitlistCapacity, row.feeMode, row.priceCents, row.startsOn, row.endsOn, row.key, first !== null, first?.program ?? null, first?.ageMin ?? null, first?.ageMax ?? null],
      });
    } else {
      out.push({
        sql: `update class_templates t set
          title = $2, weekday = $3, start_local = $4::time, duration_min = $5, capacity = $6, active = $7,
          instructor = $8, instructors = array[$8]::text[], waitlist_capacity = $9, fee_mode = $10,
          price_cents = $11, starts_on = $12::date, ends_on = $13::date, program = $14::program_code, location_id = $15
        from external_ids e
        where e.entity_id = t.id and e.system = 'gymdesk' and e.entity_type = 'class' and e.value = $1
          and t.desk_edited_at is null`,
        params: [row.key, row.title, row.weekday, `${row.startLocal}:00`, row.durationMin, row.capacity, row.active, row.instructor, row.waitlistCapacity, row.feeMode, row.priceCents, row.startsOn, row.endsOn, row.program, row.locationId],
      });
    }
  }
  const perDay = new Map<string, number>();
  for (const row of plan.sessions) perDay.set(occurrenceKey(row.locationId, row.sessionRef, row.occurrenceOn, ''), (perDay.get(occurrenceKey(row.locationId, row.sessionRef, row.occurrenceOn, '')) || 0) + 1);
  for (const row of [...diff.sessions.insert, ...diff.sessions.update]) {
    // GymDesk moved a class to another time that day. The class here moves with its free first
    // class families, and the desk calls them. A class staff changed here stays as it is.
    if (isFirstClassSchool(row.locationId) && perDay.get(occurrenceKey(row.locationId, row.sessionRef, row.occurrenceOn, '')) === 1) {
      out.push({
        sql: `with was as (
          select cs.id, cs.starts_at from class_sessions cs
           where cs.location_id = $1 and cs.gymdesk_session_ref = $2 and cs.occurrence_on = $3::date and cs.desk_edited_at is null
             and cs.starts_at <> (($3::date + $4::time) at time zone 'America/Chicago')
             and (select count(*) from class_sessions o where o.location_id = $1 and o.gymdesk_session_ref = $2 and o.occurrence_on = $3::date) = 1
        ), moved as (
          update class_sessions cs set starts_at = (($3::date + $4::time) at time zone 'America/Chicago'), ends_at = (($3::date + $5::time) at time zone 'America/Chicago')
            from was where cs.id = was.id returning cs.id, cs.starts_at, was.starts_at as old_start
        )
        update bookings b set call_reason = 'school_moved', moved_from = moved.old_start, confirmed_at = null, confirmed_by = null
          from moved where b.session_id = moved.id and moved.starts_at > now() and b.kind = 'trial' and b.lead_id is not null and b.status = 'booked'`,
        params: [row.locationId, row.sessionRef, row.occurrenceOn, row.startLocal, row.endLocal],
      });
    }
    // A class added here first has no GymDesk key yet. Give it one, so the class is not
    // added a second time. A class staff changed here is never touched below. A class new to
    // this school's closed day comes in canceled, so opening the day puts it back.
    out.push({
      sql: `update class_sessions cs set gymdesk_session_ref = $3
        from external_ids e
        where e.system = 'gymdesk' and e.entity_type = 'class' and e.value = $1 and cs.template_id = e.entity_id
          and cs.location_id = $2 and cs.occurrence_on = $4::date and cs.gymdesk_session_ref is null
          and (cs.desk_edited_at is not null or cs.starts_at = (($4::date + $5::time) at time zone 'America/Chicago'))`,
      params: [row.templateKey, row.locationId, row.sessionRef, row.occurrenceOn, row.startLocal],
    });
    out.push({
      sql: `insert into class_sessions (
        template_id, location_id, title, starts_at, ends_at, capacity, status, program, waitlist_capacity,
        occurrence_on, fee_mode, price_cents, session_kind, trial_open, gymdesk_session_ref, import_batch,
        cancelled_at, cancel_reason, cancelled_closure_id, desk_edited_at, trial_program, age_min, age_max
      )
      select e.entity_id, $2, $3,
        (($4::date + $5::time) at time zone 'America/Chicago'),
        (($4::date + $6::time) at time zone 'America/Chicago'),
        $7, case when shut.id is null then $8 else 'cancelled' end, $9, $10, $4::date, $11, $12, 'class', $15 or ct.trial_open, $13, $14,
        shut.at, shut.note, shut.id, shut.at, ct.trial_program, case when ct.trial_open then ct.age_min end, case when ct.trial_open then ct.age_max end
      from external_ids e
      join class_templates ct on ct.id = e.entity_id
      left join lateral (
        select c.id, c.note, now() as at from class_closures c
         where $8 = 'scheduled' and c.closed_on = $4::date and c.template_id is null and (c.location_id is null or c.location_id = $2)
           and not exists (
             select 1 from class_sessions kept
              where kept.location_id = $2 and kept.gymdesk_session_ref = $13 and kept.occurrence_on = $4::date and kept.status = 'scheduled'
           )
         order by c.created_at limit 1
      ) shut on true
      where e.system = 'gymdesk' and e.entity_type = 'class' and e.value = $1
        and not exists (
          select 1 from class_sessions here
           where here.template_id = e.entity_id and here.occurrence_on = $4::date and here.desk_edited_at is not null
        )
      on conflict (location_id, gymdesk_session_ref, occurrence_on, starts_at) where gymdesk_session_ref is not null
      do update set title = excluded.title, starts_at = excluded.starts_at, ends_at = excluded.ends_at,
        capacity = excluded.capacity, status = excluded.status, program = excluded.program,
        waitlist_capacity = excluded.waitlist_capacity, occurrence_on = excluded.occurrence_on,
        fee_mode = excluded.fee_mode, price_cents = excluded.price_cents, import_batch = excluded.import_batch,
        cancelled_at = excluded.cancelled_at, cancel_reason = excluded.cancel_reason,
        cancelled_closure_id = excluded.cancelled_closure_id, desk_edited_at = excluded.desk_edited_at`,
      params: [row.templateKey, row.locationId, row.title, row.occurrenceOn, row.startLocal, row.endLocal, row.capacity, row.status, row.program, row.waitlistCapacity, row.feeMode, row.priceCents, row.sessionRef, batch, !isFirstClassSchool(row.locationId)],
    });
  }
  for (const row of [...diff.events.insert, ...diff.events.update]) {
    if (row.adoptedId) {
      out.push({
        sql: `update events set name = $2, event_type = $3, starts_on = $4::date, ends_on = $4::date,
          start_time = $5, end_time = $6, capacity = $7, price_cents = coalesce($8, price_cents), member_price_cents = coalesce($9, member_price_cents),
          non_member_price_cents = coalesce($10, non_member_price_cents), brand = $11, registered = $12, waitlist_count = $13,
          rank_advancement = $14, tournament = $15, gymdesk_session_ref = $16, import_batch = $17
          where id = $1::uuid and published = false and gymdesk_session_ref is null`,
        params: [row.adoptedId, row.name, row.eventType, row.startsOn, row.startTime, row.endTime, row.capacity, row.priceCents, row.memberPriceCents, row.nonMemberPriceCents, row.brand, row.registered, row.waitlistCount, row.rankAdvancement, row.tournament, row.sessionRef, batch],
      });
      continue;
    }
    out.push({
      sql: `insert into events (
        location_id, name, event_type, starts_on, ends_on, start_time, end_time, capacity,
        price_cents, member_price_cents, non_member_price_cents, brand, published, registered,
        waitlist_count, rank_advancement, tournament, show_in_lvlup_member_portal, visible_to_brands,
        cancelled_at, gymdesk_session_ref, import_batch
      ) values (
        $1, $2, $3, $4::date, $4::date, $5, $6, $7,
        $8, $9, $10, $11, false, $12,
        $13, $14, $15, $16, $17::text[],
        case when $18::boolean then (($4::date + $5::text::time) at time zone 'America/Chicago') else null end,
        $19, $20
      )
      on conflict (location_id, gymdesk_session_ref, starts_on, start_time) where gymdesk_session_ref is not null
      do update set name = excluded.name, event_type = excluded.event_type, starts_on = excluded.starts_on,
        ends_on = excluded.ends_on, start_time = excluded.start_time, end_time = excluded.end_time,
        capacity = excluded.capacity, price_cents = coalesce(excluded.price_cents, events.price_cents),
        member_price_cents = coalesce(excluded.member_price_cents, events.member_price_cents),
        non_member_price_cents = coalesce(excluded.non_member_price_cents, events.non_member_price_cents), brand = excluded.brand, registered = excluded.registered,
        waitlist_count = excluded.waitlist_count, rank_advancement = excluded.rank_advancement, tournament = excluded.tournament,
        show_in_lvlup_member_portal = excluded.show_in_lvlup_member_portal, visible_to_brands = excluded.visible_to_brands,
        cancelled_at = excluded.cancelled_at, import_batch = excluded.import_batch`,
      params: [row.locationId, row.name, row.eventType, row.startsOn, row.startTime, row.endTime, row.capacity, row.priceCents, row.memberPriceCents, row.nonMemberPriceCents, row.brand, row.registered, row.waitlistCount, row.rankAdvancement, row.tournament, row.showInLvlup, row.brands, row.cancelled, row.sessionRef, batch],
    });
  }
  for (const row of diff.offers.insert) {
    out.push({
      sql: `insert into event_offers (event_id, title, starts_at, ends_at, price_cents, capacity, waitlist_capacity)
        select e.id, $3,
          (($4::date + $5::text::time) at time zone 'America/Chicago'),
          (($4::date + $6::time) at time zone 'America/Chicago'),
          $7, $8, $9
        from events e
        where e.location_id = $1 and e.gymdesk_session_ref = $2
          and e.starts_on = $4::date and e.start_time = $5
          and not exists (select 1 from event_offers existing where existing.event_id = e.id)`,
      params: [row.locationId, row.sessionRef, row.title, row.startsOn, row.startTime, row.endTime, row.priceCents, row.capacity, row.waitlistCapacity],
    });
  }
  for (const row of diff.offers.update) {
    out.push({
      sql: `update event_offers o set title = $3,
        starts_at = (($4::date + $5::text::time) at time zone 'America/Chicago'),
        ends_at = (($4::date + $6::time) at time zone 'America/Chicago'),
        price_cents = $7, capacity = $8, waitlist_capacity = $9
      from events e
      where o.event_id = e.id and e.location_id = $1 and e.gymdesk_session_ref = $2
        and e.starts_on = $4::date and e.start_time = $5
        and o.id = (select pick.id from event_offers pick where pick.event_id = e.id order by pick.id limit 1)`,
      params: [row.locationId, row.sessionRef, row.title, row.startsOn, row.startTime, row.endTime, row.priceCents, row.capacity, row.waitlistCapacity],
    });
  }
  for (const row of diff.leads.insert) {
    out.push({
      sql: `with created as (
        insert into leads (location_id, guardian_name, email, child_name, source, status, pipeline_status)
        values ($1, $2, $3, $4, $5, 'new', 'new')
        returning id
      )
      insert into external_ids (entity_type, entity_id, system, value)
      select 'lead', id, 'gymdesk', $6 from created`,
      params: [row.locationId, row.guardianName, row.email, row.childName, row.source, row.key],
    });
  }
  for (const row of [...diff.bookings.insert, ...diff.bookings.update]) {
    const lead = leadLink(row.leadId);
    if (isFirstClassSchool(row.locationId) && row.kind === 'trial') {
      // The time is part of GymDesk's name for a booking. When the class moved, ours takes the new name.
      out.push({
        sql: `update bookings b set gymdesk_ref = $3 from class_sessions s
          where s.id = b.session_id and s.location_id = $1 and s.gymdesk_session_ref = $2 and s.occurrence_on = $6::date
            and b.source = 'gymdesk_import' and b.desk_edited_at is null and b.gymdesk_ref <> $3 and b.status in ('booked', 'waitlist')
            and b.lead_id = coalesce($4::uuid, (select entity_id from external_ids where system = 'gymdesk' and entity_type = 'lead' and value = $5))
            and not exists (select 1 from bookings taken where taken.gymdesk_ref = $3)`,
        params: [row.locationId, row.sessionRef, row.ref, lead.direct, lead.key, row.occurrenceOn],
      });
    }
    out.push({
      sql: `insert into bookings (
        session_id, kind, member_id, lead_id, status, source, gymdesk_ref, booked_at, recurrence_group, import_batch, cancelled_with_class
      )
      select s.id, $3::booking_kind,
        coalesce($4::uuid, (select entity_id from external_ids where system = 'gymdesk' and entity_type = 'member' and value = nullif($12, ''))),
        coalesce($5::uuid, (select entity_id from external_ids where system = 'gymdesk' and entity_type = 'lead' and value = $6)),
        case when s.status = 'cancelled' and s.desk_edited_at is not null and $7 in ('booked', 'waitlist') then 'cancelled' else $7 end,
        'gymdesk_import', $8, ($9::timestamp at time zone 'America/Chicago'), $10, $11,
        case when s.status = 'cancelled' and s.desk_edited_at is not null and $7 in ('booked', 'waitlist') then $7 end
      from class_sessions s
      where s.location_id = $1 and s.gymdesk_session_ref = $2
        and s.occurrence_on = $13::date
        and (s.desk_edited_at is not null or to_char(s.starts_at at time zone 'America/Chicago', 'HH24:MI') = $14)
        -- Already booked here, on the website or by the desk. One child, one place.
        and not exists (
          select 1 from bookings o where o.session_id = s.id and o.status in ('booked', 'waitlist') and o.gymdesk_ref is distinct from $8
            and o.lead_id = coalesce($5::uuid, (select entity_id from external_ids where system = 'gymdesk' and entity_type = 'lead' and value = $6)))
      on conflict (gymdesk_ref) where gymdesk_ref is not null
      do update set session_id = excluded.session_id,
        status = case when bookings.cancelled_with_class is not null or (bookings.auto_checkin_at is not null and ${DID_NOT_COME('bookings')} and bookings.session_id = excluded.session_id)
          then bookings.status else excluded.status end, booked_at = excluded.booked_at,
        -- A seat moved to another class is a new question: did the student come to that one?
        auto_checkin_at = case when bookings.session_id = excluded.session_id then bookings.auto_checkin_at end,
        auto_checkin_note = case when bookings.session_id = excluded.session_id then bookings.auto_checkin_note end,
        recurrence_group = excluded.recurrence_group, import_batch = excluded.import_batch
      where bookings.desk_edited_at is null`,
      params: [row.locationId, row.sessionRef, row.kind, row.memberId, lead.direct, lead.key, row.status, row.ref, row.bookedAt, row.recurrenceGroup, batch, row.memberKey || '', row.occurrenceOn, row.startLocal],
    });
  }
  for (const row of [...diff.registrations.insert, ...diff.registrations.update]) {
    const lead = leadLink(row.leadId);
    out.push({
      sql: `insert into event_registrations (
        event_id, offer_id, member_id, lead_id, family_id, status, source, gymdesk_ref, registered_at,
        amount_paid_cents, payment_status, paid_on, imported_payment_id, waitlist_position, import_batch
      )
      select e.id,
        (select o.id from event_offers o where o.event_id = e.id order by o.id limit 1),
        coalesce($3::uuid, (select entity_id from external_ids where system = 'gymdesk' and entity_type = 'member' and value = nullif($16, ''))),
        coalesce($4::uuid, (select entity_id from external_ids where system = 'gymdesk' and entity_type = 'lead' and value = $5)),
        coalesce($6::uuid, (select m.family_id from members m join external_ids em on em.entity_id = m.id and em.system = 'gymdesk' and em.entity_type = 'member' and em.value = nullif($16, ''))),
        $7, 'gymdesk_import', $8, ($9::timestamp at time zone 'America/Chicago'),
        $10, $11, $12::date, $13::uuid, $14, $15
      from events e
      where e.location_id = $1 and e.gymdesk_session_ref = $2
        and e.starts_on = $17::date and e.start_time = $18
      on conflict (gymdesk_ref) where gymdesk_ref is not null
      do update set event_id = excluded.event_id, status = excluded.status, offer_id = excluded.offer_id, amount_paid_cents = excluded.amount_paid_cents,
        payment_status = excluded.payment_status, paid_on = excluded.paid_on, imported_payment_id = excluded.imported_payment_id,
        waitlist_position = excluded.waitlist_position, import_batch = excluded.import_batch, registered_at = excluded.registered_at`,
      params: [row.locationId, row.sessionRef, row.memberId, lead.direct, lead.key, row.familyId, row.status, row.ref, row.bookedAt, row.amountPaidCents, row.paymentStatus, row.paidOn, row.importedPaymentId, row.waitlistPosition, batch, row.memberKey || '', row.startsOn, row.startTime],
    });
  }
  for (const row of diff.testingEvents.insert) {
    out.push({
      sql: `with created as (
        insert into testing_events (location_id, held_on, name, price_cents, status, created_by)
        values ($1, $2::date, $3, $4, 'planned', 'registrations-import')
        returning id
      )
      insert into external_ids (entity_type, entity_id, system, value)
      select 'testing_event', id, 'gymdesk', $5 from created`,
      params: [row.locationId, row.heldOn, row.name, row.priceCents, row.key],
    });
  }
  for (const row of diff.testingEvents.update) {
    out.push({
      sql: `update testing_events t set name = $2, price_cents = $3, held_on = $4::date
        from external_ids e
        where e.entity_id = t.id and e.system = 'gymdesk' and e.entity_type = 'testing_event' and e.value = $1`,
      params: [row.key, row.name, row.priceCents, row.heldOn],
    });
  }
  for (const row of [...diff.testingRegs.insert, ...diff.testingRegs.update]) {
    out.push({
      sql: `insert into testing_registrations (testing_event_id, member_id, status, paid)
        select e.entity_id, $2::uuid, $3, $4
        from external_ids e
        where e.system = 'gymdesk' and e.entity_type = 'testing_event' and e.value = $1
        on conflict (testing_event_id, member_id) do update set status = excluded.status, paid = excluded.paid`,
      params: [row.testingKey, row.memberId, row.status, row.paid],
    });
  }
  for (const row of [...diff.partySlots.insert, ...diff.partySlots.update]) {
    out.push({
      sql: `insert into party_slots (location_id, starts_at, ends_at, status, gymdesk_ref, import_batch)
        values ($1, (($2::date + $3::time) at time zone 'America/Chicago'), (($2::date + $4::time) at time zone 'America/Chicago'), 'closed', $5, $6)
        on conflict (location_id, gymdesk_ref) where gymdesk_ref is not null
        do update set status = 'closed', import_batch = excluded.import_batch`,
      params: [row.locationId, row.date, row.time, row.end, row.key, batch],
    });
  }
  for (const row of [...diff.partyBookings.insert, ...diff.partyBookings.update]) {
    out.push({
      sql: `insert into party_bookings (
          slot_id, package_id, location_id, lead_id, member_id, host_name, host_email, child_name, child_age,
          guest_count, status, payment_status, charged, access_key_hash, total_cents, subtotal_cents,
          source, gymdesk_ref, import_batch, imported_payment_id, brand
        )
        select s.id, $2::uuid, $1,
          case when $3 = '' then null else (select entity_id from external_ids where system = 'gymdesk' and entity_type = 'lead' and value = $3) end,
          coalesce($4::uuid, (select entity_id from external_ids where system = 'gymdesk' and entity_type = 'member' and value = nullif($15, ''))),
          $5, $6, $7, $8, $9, 'booked', $14, false, $10, $11, $11,
          'gymdesk_import', $10, $12, $13::uuid, 'goninja'
        from party_slots s
        where s.location_id = $1 and s.gymdesk_ref = $10
        on conflict (gymdesk_ref) where gymdesk_ref is not null
        do update set total_cents = excluded.total_cents, subtotal_cents = excluded.subtotal_cents,
          payment_status = excluded.payment_status, charged = false, guest_count = excluded.guest_count, import_batch = excluded.import_batch`,
      params: [row.locationId, row.packageId, row.leadKey || '', row.memberId, row.hostName, row.hostEmail, row.childName, row.childAge, row.guestCount, row.key, row.totalCents, batch, row.importedPaymentId, row.paymentStatus, row.memberKey || ''],
    });
  }
  for (const row of diff.partyRsvps.insert) {
    out.push({
      sql: `insert into party_rsvps (
          booking_id, child_first, child_last, child_age, parent_name, parent_email, allergy_note, status,
          waiver_document_code, waiver_signer_name, waiver_accepted, guest_token_hash, source, gymdesk_ref, import_batch
        )
        select b.id, $2, $3, $4, $5, $6, '', 'rsvp', '', '', false, $1, 'gymdesk_import', $1, $7
        from party_bookings b where b.gymdesk_ref = $8
        on conflict (gymdesk_ref) where gymdesk_ref is not null do nothing`,
      params: [row.key, row.childFirst, row.childLast, row.childAge, row.parentName, row.parentEmail, batch, row.bookingKey],
    });
  }
  for (const row of diff.maPlans.insert) {
    out.push({
      sql: `with created as (
          insert into plans (location_id, name, program, amount_cents, interval, pricing_type, active)
          values ($1, $2, 'goninja', $3, 'prepaid_term', 'one_time', true)
          returning id
        )
        insert into external_ids (entity_type, entity_id, system, value)
        select 'plan', id, 'gymdesk', $4 from created`,
      params: [row.locationId, row.name, row.amountCents, row.key],
    });
  }
  for (const row of [...diff.maMemberships.insert, ...diff.maMemberships.update]) {
    out.push({
      sql: `insert into memberships (
          family_id, location_id, plan_id, status, biller, started_on, anchor_on, ends_on, next_bill_on,
          prepaid, paid_through_on, rollover_enabled, manual_payment, gymdesk_ref, import_batch, class_label
        )
        select coalesce(nullif($1, '')::uuid, m.family_id), $2, e.entity_id, 'active', 'gymdesk', $3::date, $3::date, $4::date, null,
          true, $4::date, false, true, $5, $6, $7
        from external_ids e
        join members m on m.id = coalesce(
          nullif($9, '')::uuid,
          (select em.entity_id from external_ids em where em.system = 'gymdesk' and em.entity_type = 'member' and em.value = nullif($10, ''))
        )
        where e.system = 'gymdesk' and e.entity_type = 'plan' and e.value = $8
        on conflict (gymdesk_ref) where gymdesk_ref is not null
        do update set ends_on = excluded.ends_on, class_label = excluded.class_label, import_batch = excluded.import_batch`,
      params: [row.familyId, row.locationId, row.startedOn, row.endsOn, row.key, batch, row.label, row.planKey, row.memberId, row.memberKey || ''],
    });
    out.push({
      sql: `insert into membership_members (membership_id, member_id)
        select id, coalesce(
          nullif($2, '')::uuid,
          (select entity_id from external_ids where system = 'gymdesk' and entity_type = 'member' and value = nullif($3, ''))
        )
        from memberships where gymdesk_ref = $1
        on conflict do nothing`,
      params: [row.key, row.memberId, row.memberKey || ''],
    });
  }
  return out;
}

export function assertStatementsSafe(statements: Statement[]): void {
  for (const statement of statements) {
    for (const table of MONEY_TABLES) {
      if (new RegExp(`\\b${table}\\b`, 'i').test(statement.sql)) {
        throw new CrmError(500, 'money_write_blocked', 'The registrations import cannot write money or message rows.');
      }
    }
  }
}

function num(value: unknown): number {
  return value == null || value === '' ? 0 : Number(value);
}

function text(value: unknown): string {
  return value == null ? '' : String(value);
}

function clockText(value: unknown): string {
  const raw = text(value);
  return raw.length >= 5 ? raw.slice(0, 5) : raw;
}

export async function loadSnapshot(pool: Sql, plan: RegistrationPlan): Promise<ExistingSnapshot> {
  const snap = emptySnapshot();
  const templateKeys = plan.templates.map(row => row.key);
  if (templateKeys.length) {
    const found = await pool.query(
      `select e.value as key, t.id::text as id, t.location_id, t.program::text as program, t.title, t.weekday,
        to_char(t.start_local, 'HH24:MI') as start_local, t.duration_min, t.capacity,
        coalesce(t.instructor, '') as instructor, t.waitlist_capacity, t.fee_mode, t.price_cents,
        to_char(t.starts_on, 'YYYY-MM-DD') as starts_on, to_char(t.ends_on, 'YYYY-MM-DD') as ends_on, t.active
      from external_ids e
      join class_templates t on t.id = e.entity_id
      where e.system = 'gymdesk' and e.entity_type = 'class' and e.value = any($1::text[])`,
      [templateKeys],
    );
    for (const row of found.rows) {
      const shaped = {
        locationId: text(row.location_id),
        program: text(row.program),
        title: text(row.title),
        weekday: num(row.weekday),
        startLocal: clockText(row.start_local),
        durationMin: num(row.duration_min),
        capacity: num(row.capacity),
        instructor: text(row.instructor),
        waitlistCapacity: num(row.waitlist_capacity),
        feeMode: text(row.fee_mode),
        priceCents: num(row.price_cents),
        startsOn: text(row.starts_on),
        endsOn: text(row.ends_on),
        active: row.active === true,
      };
      snap.templates.set(text(row.key), { id: text(row.id), signature: templateSig(shaped) });
    }
  }
  const sessionRefs = plan.sessions.map(row => row.sessionRef);
  if (sessionRefs.length) {
    const found = await pool.query(
      `select location_id, gymdesk_session_ref, id::text as id, title,
        to_char(occurrence_on, 'YYYY-MM-DD') as occurrence_on,
        to_char(starts_at at time zone 'America/Chicago', 'HH24:MI') as start_local,
        to_char(ends_at at time zone 'America/Chicago', 'HH24:MI') as end_local,
        capacity, waitlist_capacity, status, coalesce(program, '') as program,
        coalesce(fee_mode, '') as fee_mode, coalesce(price_cents, 0) as price_cents
      from class_sessions where gymdesk_session_ref = any($1::text[])`,
      [sessionRefs],
    );
    for (const row of found.rows) {
      const shaped = {
        title: text(row.title),
        occurrenceOn: text(row.occurrence_on),
        startLocal: clockText(row.start_local),
        endLocal: clockText(row.end_local),
        capacity: num(row.capacity),
        waitlistCapacity: num(row.waitlist_capacity),
        status: text(row.status) === 'cancelled' ? 'cancelled' as const : 'scheduled' as const,
        program: text(row.program),
        feeMode: text(row.fee_mode),
        priceCents: num(row.price_cents),
      };
      snap.sessions.set(occurrenceKey(text(row.location_id), text(row.gymdesk_session_ref), text(row.occurrence_on), clockText(row.start_local)), { id: text(row.id), signature: sessionSig(shaped) });
    }
  }
  const eventRefs = plan.events.map(row => row.sessionRef);
  if (eventRefs.length) {
    const found = await pool.query(
      `select id::text as id, location_id, gymdesk_session_ref, name, event_type,
        to_char(starts_on, 'YYYY-MM-DD') as starts_on, coalesce(start_time, '') as start_time,
        coalesce(end_time, '') as end_time, coalesce(capacity, 0) as capacity,
        price_cents, member_price_cents, non_member_price_cents, coalesce(brand, '') as brand,
        registered, waitlist_count, rank_advancement, tournament, show_in_lvlup_member_portal,
        visible_to_brands, cancelled_at
      from events where gymdesk_session_ref = any($1::text[])`,
      [eventRefs],
    );
    for (const row of found.rows) {
      const shaped = {
        name: text(row.name),
        eventType: text(row.event_type),
        startsOn: text(row.starts_on),
        startTime: clockText(row.start_time),
        endTime: clockText(row.end_time),
        capacity: num(row.capacity),
        priceCents: row.price_cents == null ? null : num(row.price_cents),
        memberPriceCents: row.member_price_cents == null ? null : num(row.member_price_cents),
        nonMemberPriceCents: row.non_member_price_cents == null ? null : num(row.non_member_price_cents),
        brand: text(row.brand),
        registered: num(row.registered),
        waitlistCount: num(row.waitlist_count),
        rankAdvancement: row.rank_advancement === true,
        tournament: row.tournament === true,
        showInLvlup: row.show_in_lvlup_member_portal === true,
        brands: Array.isArray(row.visible_to_brands) ? row.visible_to_brands.map(String) : [],
        cancelled: row.cancelled_at != null,
      };
      snap.events.set(occurrenceKey(text(row.location_id), text(row.gymdesk_session_ref), text(row.starts_on), clockText(row.start_time)), { id: text(row.id), signature: eventSig(shaped), prices: shaped });
    }
    const offerRows = await pool.query(
      `select e.location_id, e.gymdesk_session_ref, o.id::text as id, o.title,
        to_char(o.starts_at at time zone 'America/Chicago', 'YYYY-MM-DD') as starts_on,
        to_char(o.starts_at at time zone 'America/Chicago', 'HH24:MI') as start_time,
        to_char(o.ends_at at time zone 'America/Chicago', 'HH24:MI') as end_time,
        o.price_cents, o.capacity, o.waitlist_capacity
      from event_offers o join events e on e.id = o.event_id
      where e.gymdesk_session_ref = any($1::text[])
      order by o.id`,
      [eventRefs],
    );
    for (const row of offerRows.rows) {
      const key = occurrenceKey(text(row.location_id), text(row.gymdesk_session_ref), text(row.starts_on), clockText(row.start_time));
      if (snap.offers.has(key)) continue;
      const shaped = {
        title: text(row.title),
        startsOn: text(row.starts_on),
        startTime: clockText(row.start_time),
        endTime: clockText(row.end_time),
        priceCents: num(row.price_cents),
        capacity: num(row.capacity),
        waitlistCapacity: num(row.waitlist_capacity),
      };
      snap.offers.set(key, { id: text(row.id), signature: offerSig(shaped) });
    }
  }
  const leadKeys = plan.leads.map(row => row.key);
  if (leadKeys.length) {
    const found = await pool.query(
      `select value as key, entity_id::text as id from external_ids
       where system = 'gymdesk' and entity_type = 'lead' and value = any($1::text[])`,
      [leadKeys],
    );
    for (const row of found.rows) snap.leads.set(text(row.key), { id: text(row.id), signature: 'lead' });
  }
  const bookingRefs = plan.bookings.map(row => row.ref);
  if (bookingRefs.length) {
    const found = await pool.query(
      `select b.gymdesk_ref as key, b.id::text as id, b.status, b.kind::text as kind,
        coalesce(b.recurrence_group, '') as recurrence_group,
        to_char(b.booked_at at time zone 'America/Chicago', 'YYYY-MM-DD HH24:MI') as booked_at,
        s.gymdesk_session_ref as session_ref,
        to_char(s.occurrence_on, 'YYYY-MM-DD') as occurrence_on,
        to_char(s.starts_at at time zone 'America/Chicago', 'HH24:MI') as start_local
      from bookings b join class_sessions s on s.id = b.session_id
      where b.gymdesk_ref = any($1::text[])`,
      [bookingRefs],
    );
    for (const row of found.rows) {
      snap.bookings.set(text(row.key), {
        id: text(row.id),
        signature: JSON.stringify([text(row.status), text(row.kind), text(row.recurrence_group), text(row.booked_at), text(row.session_ref), text(row.occurrence_on), clockText(row.start_local)]),
      });
    }
  }
  const registrationRefs = plan.registrations.map(row => row.ref);
  if (registrationRefs.length) {
    const found = await pool.query(
      `select r.gymdesk_ref as key, r.id::text as id, r.status, coalesce(r.payment_status, '') as payment_status,
        r.amount_paid_cents, to_char(r.paid_on, 'YYYY-MM-DD') as paid_on,
        coalesce(r.imported_payment_id::text, '') as imported_payment_id, r.waitlist_position,
        e.gymdesk_session_ref as session_ref,
        to_char(e.starts_on, 'YYYY-MM-DD') as starts_on,
        coalesce(e.start_time, '') as start_time
      from event_registrations r join events e on e.id = r.event_id
      where r.gymdesk_ref = any($1::text[])`,
      [registrationRefs],
    );
    for (const row of found.rows) {
      snap.registrations.set(text(row.key), {
        id: text(row.id),
        signature: JSON.stringify([
          text(row.status),
          text(row.payment_status),
          row.amount_paid_cents == null ? null : num(row.amount_paid_cents),
          row.paid_on == null ? null : text(row.paid_on),
          text(row.imported_payment_id) || null,
          row.waitlist_position == null ? null : num(row.waitlist_position),
          text(row.session_ref),
          text(row.starts_on),
          clockText(row.start_time),
        ]),
      });
    }
  }
  const testingKeys = plan.testingEvents.map(row => row.key);
  if (testingKeys.length) {
    const found = await pool.query(
      `select e.value as key, t.id::text as id, to_char(t.held_on, 'YYYY-MM-DD') as held_on, t.name, t.price_cents
      from external_ids e join testing_events t on t.id = e.entity_id
      where e.system = 'gymdesk' and e.entity_type = 'testing_event' and e.value = any($1::text[])`,
      [testingKeys],
    );
    for (const row of found.rows) {
      snap.testingEvents.set(text(row.key), { id: text(row.id), signature: JSON.stringify([text(row.held_on), text(row.name), num(row.price_cents)]) });
    }
  }
  if (plan.testingRegs.length) {
    const found = await pool.query(
      `select e.value as testing_key, tr.member_id::text as member_id, tr.id::text as id, tr.status, tr.paid
      from testing_registrations tr
      join external_ids e on e.entity_id = tr.testing_event_id and e.system = 'gymdesk' and e.entity_type = 'testing_event'
      where e.value = any($1::text[])`,
      [testingKeys],
    );
    for (const row of found.rows) {
      const key = `${text(row.testing_key)}|${text(row.member_id)}`;
      snap.testingRegs.set(key, { id: text(row.id), signature: JSON.stringify([text(row.status), row.paid === true]) });
    }
  }
  return snap;
}

export async function loadContext(pool: Sql, schools: SchoolExport[]): Promise<ImportContext> {
  const personIds = new Set<string>();
  const locations = schools.map(school => school.locationId);
  for (const school of schools) {
    for (const booking of school.bookings) if (booking.personId) personIds.add(booking.personId);
    for (const payment of school.payments) if (payment.memberId) personIds.add(payment.memberId);
    for (const host of school.partyHosts || []) if (host.personId) personIds.add(host.personId);
    for (const holder of school.campHolders || []) if (holder.personId) personIds.add(holder.personId);
    for (const row of school.movementRoster || []) if (row.personId) personIds.add(row.personId);
  }
  const ids = [...personIds];
  const firebaseKeys = ids.map(id => `gymdesk_${id}`);
  const members: KnownMember[] = [];
  const leads: KnownLead[] = [];
  if (ids.length) {
    const byKey = await pool.query(
      `select id::text as id, family_id::text as family_id, location_id, firebase_student_key
       from members where firebase_student_key = any($1::text[])`,
      [firebaseKeys],
    );
    for (const row of byKey.rows) {
      const key = text(row.firebase_student_key);
      if (!key.startsWith('gymdesk_')) continue;
      members.push({ personId: key.slice('gymdesk_'.length), crmId: text(row.id), familyId: row.family_id ? text(row.family_id) : null, locationId: text(row.location_id) });
    }
    const byExternal = await pool.query(
      `select m.id::text as id, m.family_id::text as family_id, m.location_id, e.value
       from external_ids e join members m on m.id = e.entity_id
       where e.system = 'gymdesk' and e.entity_type = 'member' and e.value = any($1::text[])`,
      [ids],
    );
    for (const row of byExternal.rows) {
      const personId = text(row.value).startsWith('gymdesk_') ? text(row.value).slice('gymdesk_'.length) : text(row.value);
      if (members.some(member => member.personId === personId)) continue;
      members.push({ personId, crmId: text(row.id), familyId: row.family_id ? text(row.family_id) : null, locationId: text(row.location_id) });
    }
    const leadRows = await pool.query(
      `select e.value, e.entity_id::text as id, l.location_id
       from external_ids e join leads l on l.id = e.entity_id
       where e.system = 'gymdesk' and e.entity_type = 'lead' and e.value = any($1::text[])`,
      [schools.flatMap(school => ids.map(id => `reglead:${school.locationId}:${id}`))],
    );
    for (const row of leadRows.rows) {
      const value = text(row.value);
      const parts = value.split(':');
      if (parts.length < 3) continue;
      leads.push({ personId: parts.slice(2).join(':'), crmId: text(row.id), locationId: text(row.location_id) });
    }
  }
  const paymentRows = locations.length
    ? await pool.query(
      `select id::text as id, gymdesk_ref, amount_cents
       from imported_payments
       where location_id = any($1::text[]) and description ilike 'Booking:%'`,
      [locations],
    )
    : { rows: [] };
  const packageRows = locations.length
    ? await pool.query(
      `select id::text as id, location_id, name, price_cents
       from party_packages
       where location_id = any($1::text[]) and active = true`,
      [locations],
    )
    : { rows: [] };
  return {
    members,
    leads,
    payments: paymentRows.rows.map(row => ({
      id: text(row.id),
      gymdeskRef: text(row.gymdesk_ref),
      amountCents: row.amount_cents == null ? null : num(row.amount_cents),
    })),
    packages: packageRows.rows.map(row => ({
      id: text(row.id),
      locationId: text(row.location_id),
      name: text(row.name),
      priceCents: num(row.price_cents),
    })),
  };
}

function tally(items: { reason: string }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) out[item.reason] = (out[item.reason] || 0) + 1;
  return out;
}

export type PublicReport = {
  dryRun: boolean;
  written: boolean;
  batch: string;
  asOf: string;
  schools: string[];
  exportRows: number;
  upcomingRows: number;
  skippedPast: number;
  loaded: number;
  parityOk: boolean;
  rowExceptions: Record<string, number>;
  notes: Record<string, number>;
  templates: number;
  sessions: number;
  events: number;
  offers: number;
  leads: number;
  bookings: number;
  registrations: number;
  paid: number;
  free: number;
  refunded: number;
  unknown: number;
  paidCents: number;
  testingEvents: number;
  testingRegistrations: number;
  paymentWithoutBooking: number;
  paymentUnparsed: number;
  unevenSplits: number;
  ambiguousPayments: number;
  recurrenceGroups: number;
  capacityDefaulted: number;
  sessionKindTable: RegistrationPlan['sessionKindTable'];
  inserted: number;
  updated: number;
  unchanged: number;
  moneyWrites: 0;
  messages: 0;
  partyBookings: number;
  maMemberships: number;
  membersCreated: number;
  unpricedPlans: string[];
  sessionExceptions: { reason: string; sessionId: string }[];
};

export function publicReport(plan: RegistrationPlan, write: { inserted: number; updated: number; unchanged: number } | null): PublicReport {
  const paidRows = plan.registrations.filter(row => row.paymentStatus === 'paid');
  return {
    dryRun: write == null,
    written: write != null,
    batch: plan.batch,
    asOf: plan.asOf,
    schools: plan.schools,
    exportRows: plan.exportRows,
    upcomingRows: plan.upcomingRows,
    skippedPast: plan.skippedPast,
    loaded: plan.loaded,
    parityOk: (plan.scheduleRows > 0 || plan.exportRows > 0) && plan.loaded + plan.rowExceptions.length === plan.upcomingRows,
    rowExceptions: tally(plan.rowExceptions),
    notes: tally(plan.notes),
    templates: plan.templates.length,
    sessions: plan.sessions.length,
    events: plan.events.length,
    offers: plan.offers.length,
    leads: plan.leads.length,
    bookings: plan.bookings.length,
    registrations: plan.registrations.length,
    paid: paidRows.length,
    free: plan.registrations.filter(row => row.paymentStatus === 'free').length,
    refunded: plan.registrations.filter(row => row.paymentStatus === 'refunded').length,
    unknown: plan.registrations.filter(row => row.paymentStatus === 'unknown').length,
    paidCents: paidRows.reduce((sum, row) => sum + (row.amountPaidCents || 0), 0),
    testingEvents: plan.testingEvents.length,
    testingRegistrations: plan.testingRegs.length,
    paymentWithoutBooking: plan.paymentWithoutBooking,
    paymentUnparsed: plan.paymentUnparsed,
    unevenSplits: plan.unevenSplits,
    ambiguousPayments: plan.ambiguousPayments,
    recurrenceGroups: plan.recurrenceGroups,
    capacityDefaulted: plan.capacityDefaulted,
    sessionKindTable: redactPartyPlan(plan).sessionKindTable,
    inserted: write?.inserted ?? 0,
    updated: write?.updated ?? 0,
    unchanged: write?.unchanged ?? 0,
    moneyWrites: 0,
    messages: 0,
    partyBookings: plan.partyBookings.length,
    maMemberships: plan.maMemberships.length,
    membersCreated: plan.members.length,
    unpricedPlans: [...new Set(plan.notes.filter(note => note.reason === 'unpriced_plan').map(note => note.session))].sort(),
    sessionExceptions: plan.rowExceptions
      .filter(row => row.reason === 'session_not_in_schedule')
      .map(row => ({ reason: row.reason, sessionId: row.sessionId || '' })),
  };
}

function redactPartyPlan(plan: RegistrationPlan): Pick<RegistrationPlan, 'sessionKindTable' | 'notes' | 'rows'> {
  const partyEvent = (session: string, date: string) => plan.events.find(event =>
    event.eventType === 'party' && event.name === session && (!date || event.startsOn === date)
  );
  return {
    sessionKindTable: plan.sessionKindTable.map(row => (
      row.kind === 'party' && !row.name.startsWith('Party (')
        ? { ...row, name: 'Party' }
        : row
    )),
    notes: plan.notes.map(note => {
      const event = partyEvent(note.session, note.date);
      return event ? { ...note, session: maskPartySessionName(event.startsOn, event.startTime) } : note;
    }),
    rows: plan.rows.map(row => (
      row.kind === 'party' ? { ...row, session: maskPartySessionName(row.date, row.time) } : row
    )),
  };
}

export function privatePlan(plan: RegistrationPlan): unknown {
  const redacted = redactPartyPlan(plan);
  return {
    batch: plan.batch,
    asOf: plan.asOf,
    schools: plan.schools,
    sessionKindTable: redacted.sessionKindTable,
    exceptions: plan.rowExceptions,
    notes: redacted.notes,
    rows: redacted.rows,
  };
}

export function formatReport(report: PublicReport): string {
  return JSON.stringify(report);
}

export async function applyRegistrationsImport(pool: SqlPool, plan: RegistrationPlan, existing?: ExistingSnapshot): Promise<RegistrationDiff['counts']> {
  const snapshot = existing ?? await loadSnapshot(pool, plan);
  const diff = diffAgainstExisting(plan, snapshot);
  const statements = statementsFor(plan, diff);
  assertStatementsSafe(statements);
  if (!statements.length) return diff.counts;
  await withTx(pool, async client => {
    for (const statement of statements) await client.query(statement.sql, statement.params);
    await followFirstClasses(client, [...diff.bookings.insert, ...diff.bookings.update].filter(row => row.kind === 'trial' && isFirstClassSchool(row.locationId)).map(row => row.ref),
      plan.sessions.filter(row => isFirstClassSchool(row.locationId)));
  });
  return diff.counts;
}

/**
 * What the four LVLUP schools' free first classes need after an import, the same as when staff
 * cancel a class or book one: families in a class that is now canceled are on the desk's call
 * list, a class that is back on has them again, and a closed lead with a class coming is open.
 */
async function followFirstClasses(db: Sql, bookingRefs: string[], sessions: Array<{ locationId: string; sessionRef: string }>): Promise<void> {
  const leads = new Set<string>();
  const add = (rows: Array<Record<string, unknown>>) => rows.forEach(row => leads.add(String(row.lead_id)));
  const mine = [[...new Set(sessions.map(row => row.locationId))], [...new Set(sessions.map(row => row.sessionRef))]];
  if (sessions.length) {
    add((await db.query(
      `update bookings b set cancelled_with_class = b.status, status = 'cancelled' from class_sessions s
        where s.id = b.session_id and s.location_id = any($1::text[]) and s.gymdesk_session_ref = any($2::text[]) and s.status = 'cancelled' and s.starts_at > now()
          and b.kind = 'trial' and b.lead_id is not null and b.status in ('booked', 'waitlist') returning b.lead_id`, mine,
    )).rows);
    add((await db.query(
      `update bookings b set status = b.cancelled_with_class, cancelled_with_class = null, call_reason = 'back_on', confirmed_at = null, confirmed_by = null from class_sessions s
        where s.id = b.session_id and s.location_id = any($1::text[]) and s.gymdesk_session_ref = any($2::text[]) and s.status = 'scheduled' and s.desk_edited_at is null and s.starts_at > now()
          and b.kind = 'trial' and b.lead_id is not null and b.status = 'cancelled' and b.cancelled_with_class is not null and b.desk_edited_at is null
          and not exists (select 1 from bookings o join class_sessions os on os.id = o.session_id
                           where o.lead_id = b.lead_id and o.id <> b.id and o.kind = 'trial' and o.status in ('booked', 'waitlist') and os.status = 'scheduled' and os.starts_at > now())
        returning b.lead_id`, mine,
    )).rows);
  }
  if (bookingRefs.length) {
    add((await db.query(
      // A class that already started counts too. Its lead was left at New, so it stayed under Leads with a first class on the books.
      `select distinct b.lead_id from bookings b where b.gymdesk_ref = any($1::text[]) and b.lead_id is not null`, [bookingRefs],
    )).rows);
    await db.query(
      `update leads l set pipeline_status = 'new', status = 'new' where l.pipeline_status = 'lost'
        and exists (select 1 from bookings b join class_sessions s on s.id = b.session_id where b.lead_id = l.id and b.gymdesk_ref = any($1::text[]) and b.status in ('booked', 'waitlist') and s.status = 'scheduled' and s.starts_at > now())`, [bookingRefs],
    );
  }
  for (const id of [...leads].sort()) await syncLead(db, id);
}

export type ImportArgs = {
  projectRef: string;
  dir: string;
  batch: string;
  school: string;
  asOf: string;
  planOut: string;
  commit: boolean;
  allowProduction: boolean;
  campPass: 'single' | 'per-week';
  maStart: string;
  maEnd: string;
};

export function parseImportArgs(argv: string[]): ImportArgs | { error: string } {
  const read = (flag: string) => {
    const index = argv.indexOf(flag);
    if (index < 0) return '';
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) return '';
    return value;
  };
  const projectRef = read('--project-ref');
  const dir = read('--dir');
  const batch = read('--batch');
  if (!projectRef || !dir || !batch) return { error: 'Required: --project-ref, --dir, --batch. Add --commit to write.' };
  return {
    projectRef,
    dir,
    batch,
    school: read('--school'),
    asOf: read('--as-of') || CUTOVER_AS_OF,
    planOut: read('--plan-out'),
    commit: argv.includes('--commit'),
    allowProduction: argv.includes('--allow-production'),
    campPass: read('--camp-pass') === 'per-week' ? 'per-week' : 'single',
    maStart: read('--ma-term-start'),
    maEnd: read('--ma-term-end'),
  };
}

export async function runImport(options: {
  argv: string[];
  env?: NodeJS.ProcessEnv;
  context?: ImportContext;
  pool?: SqlPool | null;
  writePlan?: (file: string, body: string) => Promise<void>;
}): Promise<{ code: number; report: PublicReport | null }> {
  const parsed = parseImportArgs(options.argv);
  if ('error' in parsed) throw new CrmError(400, 'bad_args', parsed.error);
  const env = options.env || process.env;
  const databaseUrl = env.CRM_TEST_DATABASE_URL || env.DATABASE_URL || '';
  if (databaseUrl || parsed.commit) {
    const connected = projectRefFromDatabaseUrl(databaseUrl) || '';
    assertImportProject(connected, parsed.projectRef, parsed.allowProduction);
  }
  const bundle = await readExportDir(parsed.dir, parsed.school);
  const rosterNeedsTerm = bundle.movementRoster.some(row => !row.termStart || !row.termEnd);
  if ((bundle.movementAcademy.length || rosterNeedsTerm) && (!parsed.maStart || !parsed.maEnd)) {
    throw new CrmError(400, 'ma_term_required', 'Movement Academy needs --ma-term-start and --ma-term-end.');
  }
  const context = options.context || (options.pool ? await loadContext(options.pool, bundle.schools) : null);
  if (!context) throw new CrmError(400, 'no_database', 'Set CRM_TEST_DATABASE_URL or DATABASE_URL.');
  const plan = planRegistrations({
    batch: parsed.batch,
    asOf: parsed.asOf,
    schools: bundle.schools,
    overrides: bundle.overrides,
    testPasses: bundle.testPasses,
    context,
    campPass: parsed.campPass,
    movementAcademy: bundle.movementAcademy.length || bundle.movementRoster.length
      ? { termStart: parsed.maStart, termEnd: parsed.maEnd, rows: bundle.movementAcademy, roster: bundle.movementRoster }
      : undefined,
  });
  if (parsed.planOut) {
    const body = JSON.stringify(privatePlan(plan));
    if (options.writePlan) await options.writePlan(parsed.planOut, body);
    else {
      const { writeFile, chmod } = await import('node:fs/promises');
      await writeFile(parsed.planOut, body, { mode: 0o600 });
      await chmod(parsed.planOut, 0o600);
    }
  }
  if (!parsed.commit) {
    const report = publicReport(plan, null);
    const empty = plan.scheduleRows === 0 && plan.exportRows === 0;
    return { code: empty ? 1 : 0, report };
  }
  if (!options.pool) throw new CrmError(400, 'no_database', 'Set CRM_TEST_DATABASE_URL or DATABASE_URL.');
  const counts = await applyRegistrationsImport(options.pool, plan);
  return { code: 0, report: publicReport(plan, counts) };
}

export const KNOWN_SCHOOLS = LOCATION_IDS;
