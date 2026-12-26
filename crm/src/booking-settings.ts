/**
 * Per-school GymDesk booking settings and the windows they enforce.
 *
 * A school's saved Settings row (school_settings, section booking) wins. Until a
 * school saves that section, gymdesk_settings.settings.booking and then the Dec 22,
 * 2026 GymDesk parity defaults below are used, except for the three rules in
 * RULES_BEFORE_SETTINGS, which the CRM never read from there. A class
 * template's historical 120-minute cancel cutoff does not override the school's
 * GymDesk notice (12 minutes at LVLUP). An explicit per-session cutoff that is
 * not that 120-minute default still wins.
 *
 * Nothing here charges, sends, or writes a booking.
 */
import { CrmError } from './errors.ts';
import { platformRoleOf } from './scope.ts';
import type { Actor } from './auth.ts';
import type { Sql } from './query.ts';

export const BOOKING_LOCATION_IDS = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'] as const;
export type BookingLocationId = (typeof BOOKING_LOCATION_IDS)[number];

export type CancelNoticeUnit = 'hours' | 'days';

export type SchoolBookingSettings = {
  locationId: string;
  applyMembershipAccess: boolean;
  disableOverdueBookings: boolean;
  requireCardOnFile: boolean;
  allowMemberCancel: boolean;
  cancelNoticeHours: number;
  cancelNoticeUnit: CancelNoticeUnit;
  cancelNoticeValue: number;
  limitFutureBooking: boolean;
  daysInAdvance: number | null;
  bookingCutoffHours: number | null;
  allowBookAfterStart: boolean;
  membersSeeWhoBooked: boolean;
  showBookingCountPublic: boolean;
  autoCheckInAtStart: boolean;
  allowRecurringBookings: boolean;
  requireDocumentSignature: boolean;
  noShowAfterMinutes: number;
  releaseNoShowToWaitlist: boolean;
  stopWaitlistAfterMinutes: number;
  confirmationAudience: 'members_only' | 'all';
  reminderDayPrior: boolean;
};

export type SessionWindow = {
  startsAt: Date;
  endsAt?: Date | null;
  cancelCutoffMin?: number | null;
  bookCloseMin?: number | null;
  bookOpenHours?: number | null;
};

const TEMPLATE_CANCEL_DEFAULT_MIN = 120;

function notice(hours: number, unit: CancelNoticeUnit, value: number) {
  return { cancelNoticeHours: hours, cancelNoticeUnit: unit, cancelNoticeValue: value };
}

const LVLUP_NOTICE = notice(0.2, 'hours', 0.2);
const GONINJA_NOTICE = notice(72, 'days', 3);

/** Live GymDesk booking values captured Dec 22, 2026. */
export const SCHOOL_BOOKING_DEFAULTS: Record<BookingLocationId, SchoolBookingSettings> = {
  waunakee: {
    locationId: 'waunakee',
    applyMembershipAccess: true,
    disableOverdueBookings: false,
    requireCardOnFile: true,
    allowMemberCancel: true,
    ...LVLUP_NOTICE,
    limitFutureBooking: false,
    daysInAdvance: 14,
    bookingCutoffHours: 0,
    allowBookAfterStart: false,
    membersSeeWhoBooked: true,
    showBookingCountPublic: true,
    autoCheckInAtStart: true,
    allowRecurringBookings: false,
    requireDocumentSignature: false,
    noShowAfterMinutes: 10,
    releaseNoShowToWaitlist: false,
    stopWaitlistAfterMinutes: 15,
    confirmationAudience: 'members_only',
    reminderDayPrior: false,
  },
  verona: {
    locationId: 'verona',
    applyMembershipAccess: true,
    disableOverdueBookings: true,
    requireCardOnFile: true,
    allowMemberCancel: true,
    ...LVLUP_NOTICE,
    limitFutureBooking: false,
    daysInAdvance: 14,
    bookingCutoffHours: null,
    allowBookAfterStart: true,
    membersSeeWhoBooked: true,
    showBookingCountPublic: true,
    autoCheckInAtStart: true,
    allowRecurringBookings: false,
    requireDocumentSignature: false,
    noShowAfterMinutes: 10,
    releaseNoShowToWaitlist: false,
    stopWaitlistAfterMinutes: 15,
    confirmationAudience: 'members_only',
    reminderDayPrior: false,
  },
  eastmad: {
    locationId: 'eastmad',
    applyMembershipAccess: true,
    disableOverdueBookings: true,
    requireCardOnFile: true,
    allowMemberCancel: true,
    ...LVLUP_NOTICE,
    limitFutureBooking: false,
    daysInAdvance: 14,
    bookingCutoffHours: 0,
    allowBookAfterStart: true,
    membersSeeWhoBooked: false,
    showBookingCountPublic: true,
    autoCheckInAtStart: true,
    allowRecurringBookings: false,
    requireDocumentSignature: false,
    noShowAfterMinutes: 10,
    releaseNoShowToWaitlist: false,
    stopWaitlistAfterMinutes: 15,
    confirmationAudience: 'members_only',
    reminderDayPrior: false,
  },
  deforest: {
    locationId: 'deforest',
    applyMembershipAccess: true,
    disableOverdueBookings: true,
    requireCardOnFile: true,
    allowMemberCancel: true,
    ...LVLUP_NOTICE,
    limitFutureBooking: false,
    daysInAdvance: 14,
    bookingCutoffHours: null,
    allowBookAfterStart: true,
    membersSeeWhoBooked: true,
    showBookingCountPublic: true,
    autoCheckInAtStart: true,
    allowRecurringBookings: false,
    requireDocumentSignature: false,
    noShowAfterMinutes: 10,
    releaseNoShowToWaitlist: false,
    stopWaitlistAfterMinutes: 15,
    confirmationAudience: 'members_only',
    reminderDayPrior: false,
  },
  goninjaW: {
    locationId: 'goninjaW',
    applyMembershipAccess: false,
    disableOverdueBookings: false,
    requireCardOnFile: true,
    allowMemberCancel: false,
    ...GONINJA_NOTICE,
    limitFutureBooking: false,
    daysInAdvance: null,
    bookingCutoffHours: 0,
    allowBookAfterStart: true,
    membersSeeWhoBooked: false,
    showBookingCountPublic: true,
    autoCheckInAtStart: false,
    allowRecurringBookings: true,
    requireDocumentSignature: true,
    noShowAfterMinutes: 10,
    releaseNoShowToWaitlist: false,
    stopWaitlistAfterMinutes: 15,
    confirmationAudience: 'all',
    reminderDayPrior: true,
  },
  goninjaV: {
    locationId: 'goninjaV',
    applyMembershipAccess: false,
    disableOverdueBookings: false,
    requireCardOnFile: false,
    allowMemberCancel: false,
    ...GONINJA_NOTICE,
    limitFutureBooking: false,
    daysInAdvance: null,
    bookingCutoffHours: 0,
    allowBookAfterStart: true,
    membersSeeWhoBooked: true,
    showBookingCountPublic: false,
    autoCheckInAtStart: true,
    allowRecurringBookings: false,
    requireDocumentSignature: true,
    noShowAfterMinutes: 10,
    releaseNoShowToWaitlist: false,
    stopWaitlistAfterMinutes: 15,
    confirmationAudience: 'all',
    reminderDayPrior: false,
  },
};

export function isBookingLocationId(value: string): value is BookingLocationId {
  return (BOOKING_LOCATION_IDS as readonly string[]).includes(value);
}

export function schoolBookingDefaults(locationId: string): SchoolBookingSettings {
  if (isBookingLocationId(locationId)) return { ...SCHOOL_BOOKING_DEFAULTS[locationId] };
  return { ...SCHOOL_BOOKING_DEFAULTS.waunakee, locationId };
}

function asBool(value: unknown, fallback: boolean): boolean {
  if (value === true || value === false) return value;
  return fallback;
}

function asFinite(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  return Number.isFinite(n) ? n : null;
}

function audienceOf(value: unknown, fallback: 'members_only' | 'all'): 'members_only' | 'all' {
  const text = String(value ?? '').toLowerCase();
  if (text === 'all' || text.includes('everyone') || text.includes('all')) return 'all';
  if (text.includes('member')) return 'members_only';
  return fallback;
}

/** Merge a saved booking blob over the school's GymDesk parity defaults. */
export function mergeBookingSettings(locationId: string, saved: unknown): SchoolBookingSettings {
  const base = schoolBookingDefaults(locationId);
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return base;
  const row = saved as Record<string, unknown>;
  const notes = row.notifications && typeof row.notifications === 'object' && !Array.isArray(row.notifications)
    ? row.notifications as Record<string, unknown>
    : {};

  const unitRaw = String(row.cancelNoticeUnit || '').toLowerCase();
  let hours = asFinite(row.cancelNoticeHours);
  let value = asFinite(row.cancelNoticeValue);
  let unit: CancelNoticeUnit = unitRaw === 'days' ? 'days' : unitRaw === 'hours' ? 'hours' : base.cancelNoticeUnit;
  if (hours == null && value != null) hours = unit === 'days' ? value * 24 : value;
  if (hours == null) hours = base.cancelNoticeHours;
  if (row.cancelNoticeUnit == null && hours >= 24 && hours % 24 === 0) unit = 'days';
  if (row.cancelNoticeUnit == null && hours < 24) unit = 'hours';
  if (value == null) value = unit === 'days' ? hours / 24 : hours;
  if (unit === 'days') hours = value * 24;
  else hours = value;

  const days = row.daysInAdvance === undefined ? base.daysInAdvance : asFinite(row.daysInAdvance);
  const cutoff = row.bookingCutoffHours === undefined ? base.bookingCutoffHours : asFinite(row.bookingCutoffHours);

  return {
    ...base,
    applyMembershipAccess: asBool(row.applyMembershipAccess, base.applyMembershipAccess),
    disableOverdueBookings: asBool(row.disableOverdueBookings, base.disableOverdueBookings),
    requireCardOnFile: asBool(row.requireCardOnFile, base.requireCardOnFile),
    allowMemberCancel: asBool(row.allowMemberCancel, base.allowMemberCancel),
    cancelNoticeHours: hours,
    cancelNoticeUnit: unit,
    cancelNoticeValue: value,
    limitFutureBooking: asBool(row.limitFutureBooking, base.limitFutureBooking),
    daysInAdvance: days == null ? null : Math.max(0, Math.round(days)),
    bookingCutoffHours: cutoff,
    allowBookAfterStart: asBool(row.allowBookAfterStart, base.allowBookAfterStart),
    membersSeeWhoBooked: asBool(row.membersSeeWhoBooked, base.membersSeeWhoBooked),
    showBookingCountPublic: asBool(row.showBookingCountPublic, base.showBookingCountPublic),
    autoCheckInAtStart: asBool(row.autoCheckInAtStart, base.autoCheckInAtStart),
    allowRecurringBookings: asBool(row.allowRecurringBookings, base.allowRecurringBookings),
    requireDocumentSignature: asBool(row.requireDocumentSignature, base.requireDocumentSignature),
    noShowAfterMinutes: asFinite(notes.noShowAfterMinutes) ?? base.noShowAfterMinutes,
    releaseNoShowToWaitlist: asBool(notes.releaseNoShowToWaitlist, base.releaseNoShowToWaitlist),
    stopWaitlistAfterMinutes: asFinite(notes.stopWaitlistAfterMinutes) ?? base.stopWaitlistAfterMinutes,
    confirmationAudience: audienceOf(notes.confirmationAudience ?? row.confirmationAudience, base.confirmationAudience),
    reminderDayPrior: asBool(notes.reminderDayPrior, base.reminderDayPrior),
  };
}

/**
 * What the CRM did for every school before Settings existed: a saved card is asked
 * for once charging is on, a past-due balance blocks, and families see who booked.
 * The imported GymDesk copy says otherwise at some schools and was never obeyed, so
 * it stays ignored until someone saves the section.
 */
const RULES_BEFORE_SETTINGS = { requireCardOnFile: true, disableOverdueBookings: true, membersSeeWhoBooked: true };

/** The values Settings stores. Minutes, so a 12-minute notice is exact. */
export type SavedBooking = {
  limitFutureBooking: boolean;
  daysInAdvance: number;
  bookingCutoffMinutes: number;
  allowBookAfterStart: boolean;
  allowMemberCancel: boolean;
  cancelNoticeMinutes: number;
  requireCardOnFile: boolean;
  blockWhenOverdue: boolean;
  familiesSeeWhoBooked: boolean;
};

export function savedBookingOf(settings: SchoolBookingSettings): SavedBooking {
  return {
    limitFutureBooking: settings.limitFutureBooking && settings.daysInAdvance != null,
    daysInAdvance: settings.daysInAdvance ?? 14,
    bookingCutoffMinutes: Math.round((settings.bookingCutoffHours ?? 0) * 60),
    allowBookAfterStart: settings.allowBookAfterStart,
    allowMemberCancel: settings.allowMemberCancel,
    cancelNoticeMinutes: Math.round(settings.cancelNoticeHours * 60),
    requireCardOnFile: settings.requireCardOnFile,
    blockWhenOverdue: settings.disableOverdueBookings,
    familiesSeeWhoBooked: settings.membersSeeWhoBooked,
  };
}

function applySavedBooking(base: SchoolBookingSettings, saved: SavedBooking): SchoolBookingSettings {
  const hours = saved.cancelNoticeMinutes / 60;
  return {
    ...base,
    limitFutureBooking: saved.limitFutureBooking,
    daysInAdvance: saved.daysInAdvance,
    bookingCutoffHours: saved.bookingCutoffMinutes / 60,
    allowBookAfterStart: saved.allowBookAfterStart,
    allowMemberCancel: saved.allowMemberCancel,
    ...notice(hours, 'hours', hours),
    requireCardOnFile: saved.requireCardOnFile,
    disableOverdueBookings: saved.blockWhenOverdue,
    membersSeeWhoBooked: saved.familiesSeeWhoBooked,
  };
}

/** The imported copy as it was saved, including the three rules the CRM did not obey. */
export async function importedBookingSettings(db: Sql, locationId: string): Promise<SchoolBookingSettings> {
  const found = await db.query(`select settings->'booking' as booking from gymdesk_settings where location_id = $1`, [locationId]);
  return mergeBookingSettings(locationId, found.rows[0]?.booking);
}

/** The booking rules in force at a school. */
export async function loadSchoolBookingSettings(db: Sql, locationId: string): Promise<SchoolBookingSettings> {
  const found = await db.query(
    `select (select settings->'booking' from gymdesk_settings where location_id = $1) as booking,
            (select saved from school_settings where location_id = $1 and section = 'booking') as saved`,
    [locationId],
  );
  const base = { ...mergeBookingSettings(locationId, found.rows[0]?.booking), ...RULES_BEFORE_SETTINGS };
  const saved = found.rows[0]?.saved as SavedBooking | null | undefined;
  return saved ? applySavedBooking(base, saved) : base;
}

function familyActor(actor: Actor | null | undefined): boolean {
  if (!actor) return true;
  return platformRoleOf(actor) === 'family';
}

function hoursLabel(hours: number): string {
  if (hours === 0.2) return '12 minutes';
  if (hours < 1) return `${Math.round(hours * 60)} minutes`;
  if (hours % 24 === 0 && hours >= 24) {
    const days = hours / 24;
    return days === 1 ? '1 day' : `${days} days`;
  }
  return hours === 1 ? '1 hour' : `${hours} hours`;
}

/**
 * Effective cancel notice in hours. A session cutoff of 120 minutes is the old
 * template default and does not override GymDesk. Any other explicit session
 * cutoff does.
 */
export function effectiveCancelNoticeHours(settings: SchoolBookingSettings, session: SessionWindow): number {
  const sessionMin = session.cancelCutoffMin;
  if (sessionMin != null && Number.isFinite(sessionMin) && sessionMin !== TEMPLATE_CANCEL_DEFAULT_MIN) {
    return Math.max(0, sessionMin) / 60;
  }
  return Math.max(0, settings.cancelNoticeHours);
}

/** Nobody books a class that is over, staff included. */
export function assertClassNotOver(endsAt: unknown, now: Date): void {
  if (endsAt == null) return;
  if (new Date(endsAt as string | Date).getTime() <= now.getTime()) throw new CrmError(409, 'class_over', 'That class is already over, so it cannot be booked.');
}

export function assertBookingWindow(
  settings: SchoolBookingSettings,
  session: SessionWindow,
  now: Date,
  actor?: Actor | null,
): void {
  assertClassNotOver(session.endsAt, now);
  if (!familyActor(actor)) return;
  const start = session.startsAt.getTime();
  if (!Number.isFinite(start)) return;
  const t = now.getTime();

  if (settings.limitFutureBooking && settings.daysInAdvance != null) {
    const max = t + settings.daysInAdvance * 24 * 60 * 60 * 1000;
    if (start > max) {
      throw new CrmError(
        409,
        'booking_too_far',
        `This class is more than ${settings.daysInAdvance} day${settings.daysInAdvance === 1 ? '' : 's'} away. Booking opens closer to the class.`,
      );
    }
  }

  if (t >= start) {
    if (!settings.allowBookAfterStart) {
      throw new CrmError(409, 'booking_closed', 'Booking for this class closed when the class started.');
    }
    return;
  }

  if (settings.bookingCutoffHours != null) {
    const closeAt = start - settings.bookingCutoffHours * 60 * 60 * 1000;
    if (t > closeAt) {
      const label = settings.bookingCutoffHours === 0
        ? 'when the class starts'
        : `${hoursLabel(settings.bookingCutoffHours)} before the class`;
      throw new CrmError(409, 'booking_cutoff', `Booking for this class closed ${label}.`);
    }
  }
}

export function assertCancelWindow(
  settings: SchoolBookingSettings,
  session: SessionWindow,
  now: Date,
  actor?: Actor | null,
): void {
  if (!familyActor(actor)) return;
  if (!settings.allowMemberCancel) {
    throw new CrmError(409, 'member_cancel_disabled', 'This school does not let members cancel a booking. Ask the front desk.');
  }
  const start = session.startsAt.getTime();
  if (!Number.isFinite(start)) return;
  const noticeHours = effectiveCancelNoticeHours(settings, session);
  const closeAt = start - noticeHours * 60 * 60 * 1000;
  if (now.getTime() > closeAt) {
    throw new CrmError(
      409,
      'cancel_notice',
      noticeHours > 0 ? `Cancel at least ${hoursLabel(noticeHours)} before the class starts.` : 'Cancel before the class starts.',
    );
  }
}

export function sessionWindowFromRow(row: Record<string, unknown>): SessionWindow {
  const starts = row.starts_at ?? row.startsAt;
  return {
    startsAt: starts instanceof Date ? starts : new Date(String(starts || '')),
    endsAt: row.ends_at == null ? null : new Date(row.ends_at as string | Date),
    cancelCutoffMin: row.cancel_cutoff_min == null && row.cancelCutoffMin == null
      ? null
      : Number(row.cancel_cutoff_min ?? row.cancelCutoffMin),
    bookCloseMin: row.book_close_min == null ? null : Number(row.book_close_min),
    bookOpenHours: row.book_open_hours == null ? null : Number(row.book_open_hours),
  };
}
