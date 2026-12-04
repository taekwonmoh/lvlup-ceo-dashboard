/**
 * Sample GymDesk booking and membership policy for the six schools.
 *
 * The numbers are the Waunakee GymDesk screen from Dec 4, 2026, used as the
 * starting sample for every school. Nothing here reads or writes Firebase,
 * GymDesk, or a database. A PATCH may echo a preview change, and the next GET
 * is still this document.
 *
 * crm/ui/gymdesk-settings.js mirrors this document for the staff desk. The
 * gymdesk-policy test compares the two.
 */
import { CrmError } from './errors.ts';

export const GYM_LOCATION_IDS = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'] as const;

const SCHOOL_NAMES: Record<string, string> = {
  waunakee: 'Waunakee',
  eastmad: 'East Madison',
  verona: 'Verona',
  deforest: 'DeForest',
  goninjaW: 'Go Ninja Waunakee',
  goninjaV: 'Go Ninja Verona',
};

export const CANCEL_REASONS = [
  { id: 'moving', label: 'Moving/Relocation', noteRequired: false },
  { id: 'financial', label: 'Financial', noteRequired: false },
  { id: 'schedule', label: 'Schedule Conflict', noteRequired: false },
  { id: 'injury', label: 'Injury/Health', noteRequired: false },
  { id: 'interest', label: 'Lost Interest', noteRequired: false },
  { id: 'switched', label: 'Switched Gyms', noteRequired: false },
  { id: 'service', label: 'Dissatisfied with Service', noteRequired: false },
  { id: 'membership', label: 'Switching to another membership', noteRequired: false },
  { id: 'error', label: 'Entered in error', noteRequired: false },
  { id: 'other', label: 'Other', noteRequired: true },
] as const;

const EXPIRING_WEEK = 'Nov 30–Dec 6, 2026';

const EXPIRING: Record<string, Array<{ name: string; plan: string; through: string }>> = {
  waunakee: [
    { name: 'Rowan Sample', plan: 'Standard', through: '2026-12-06' },
    { name: 'Jules Sample', plan: 'ADP', through: '2026-12-05' },
    { name: 'Noah Sample', plan: 'Legacy', through: '2026-12-04' },
  ],
  eastmad: [
    { name: 'Remy Sample', plan: 'Standard', through: '2026-12-06' },
    { name: 'Sloane Sample', plan: 'ADP', through: '2026-12-05' },
    { name: 'Eden Sample', plan: 'Legacy', through: '2026-12-04' },
  ],
  verona: [
    { name: 'Micah Sample', plan: 'Standard', through: '2026-12-05' },
    { name: 'Logan Sample', plan: 'ADP', through: '2026-12-06' },
    { name: 'Ari Sample', plan: 'Legacy', through: '2026-12-04' },
  ],
  deforest: [
    { name: 'Wynn Sample', plan: 'Standard', through: '2026-12-06' },
    { name: 'Sage Sample', plan: 'ADP', through: '2026-12-05' },
    { name: 'Reese Sample', plan: 'Legacy', through: '2026-12-04' },
  ],
  goninjaW: [
    { name: 'Indy Sample', plan: 'Movement', through: '2026-12-06' },
    { name: 'Noor Sample', plan: 'Movement', through: '2026-12-05' },
    { name: 'Shay Sample', plan: 'Movement', through: '2026-12-04' },
  ],
  goninjaV: [
    { name: 'Tatum Sample', plan: 'Movement', through: '2026-12-06' },
    { name: 'Lennox Sample', plan: 'Movement', through: '2026-12-05' },
    { name: 'Emery Sample', plan: 'Movement', through: '2026-12-04' },
  ],
};

export function isGymLocationId(value: string): boolean {
  return (GYM_LOCATION_IDS as readonly string[]).includes(value);
}

function stamp(locationId: string) {
  return {
    locationId,
    schoolName: SCHOOL_NAMES[locationId],
    sample: true,
    source: 'gymdesk-waunakee-2026-12-04',
    charged: false,
    sent: false,
    persisted: false,
    live: false,
  };
}

export type BookingSettings = ReturnType<typeof bookingSettings>;
export type MembershipSettings = ReturnType<typeof membershipSettings>;

/** Waunakee GymDesk booking values, as the sample for one school. */
export function bookingSettings(locationId: string) {
  if (!isGymLocationId(locationId)) throw new CrmError(404, 'not_found', 'Unknown school.');
  return {
    ...stamp(locationId),
    unconfirmedRow: {
      confirmed: false,
      fragment: 'active membership) can no longer self-book.',
    },
    disableOverdueBookings: false,
    requireCardOnFile: true,
    requireCardOnFileEnabled: false,
    allowMemberCancel: true,
    cancelNoticeHours: 0.2,
    classTemplateCancelCutoffMin: 120,
    limitFutureBooking: false,
    bookingCutoffHours: 0,
    allowBookAfterStart: false,
    chargeLateCancelFee: false,
    chargeLateCancelFeeEnabled: false,
    notifications: {
      channel: 'email' as const,
      bookingConfirmation: true,
      classReminder: true,
      deliveryEnabled: false,
    },
  };
}

/** Waunakee GymDesk membership values, plus a sample expiring list for one school. */
export function membershipSettings(locationId: string) {
  if (!isGymLocationId(locationId)) throw new CrmError(404, 'not_found', 'Unknown school.');
  return {
    ...stamp(locationId),
    autoAdjustFamilyPricing: true,
    autoAdjustFamilyPricingEnabled: false,
    expirationReportEmail: false,
    staffNotifications: false,
    deductBookingsFromSessions: true,
    rechargeAtCheckin: false,
    rechargeAtCheckinEnabled: false,
    countMembershipsAsActive: true,
    requireCancelReason: false,
    cancelReasons: CANCEL_REASONS.map(row => ({ ...row })),
    expiringWeekLabel: EXPIRING_WEEK,
    expiringThisWeek: EXPIRING[locationId].map(row => ({ ...row })),
  };
}

export function canonicalPolicy(locationId: string) {
  return {
    booking: bookingSettings(locationId),
    membership: membershipSettings(locationId),
  };
}

function assertNoMessaging(body: Record<string, unknown>): void {
  const raw = JSON.stringify(body);
  if (/tel:|sms:|mailto:/i.test(raw)) {
    throw new CrmError(400, 'bad_field', 'Settings are email only.');
  }
  for (const key of Object.keys(body)) {
    const name = key.toLowerCase();
    if (name === 'sms' || name === 'phone' || name === 'text' || name === 'tel' || name.includes('sms')) {
      throw new CrmError(400, 'bad_field', 'Settings are email only.');
    }
  }
  if (body.deliveryEnabled === true || body.sent === true || body.charged === true || body.live === true) {
    throw new CrmError(400, 'not_in_phase', 'Delivery and charges stay off.');
  }
}

function assertLocked(body: Record<string, unknown>, key: string, expected: boolean): void {
  if (body[key] !== undefined && body[key] !== expected) {
    throw new CrmError(400, 'billing_phase', 'That row stays off while charges are off.');
  }
}

function cleanHours(value: unknown, integer: boolean): number {
  const n = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isFinite(n) || n < 0 || n > 168) {
    throw new CrmError(400, 'bad_field', 'Enter a number of hours from 0 to 168.');
  }
  if (integer && Math.round(n) !== n) {
    throw new CrmError(400, 'bad_field', 'Booking cutoff is a whole number of hours.');
  }
  return integer ? n : Math.round(n * 10) / 10;
}

/** Echo a preview booking patch. Does not store it. */
export function applyBookingPatch(locationId: string, body: Record<string, unknown>) {
  assertNoMessaging(body || {});
  const input = body || {};
  if (Object.prototype.hasOwnProperty.call(input, 'applyNoticeToPaidOnly')) {
    throw new CrmError(400, 'not_in_phase', 'That setting is not in this phase.');
  }
  if (input.classTemplateCancelCutoffMin !== undefined && input.classTemplateCancelCutoffMin !== 120) {
    throw new CrmError(400, 'bad_field', 'Class template cutoffs stay at 120 minutes.');
  }
  assertLocked(input, 'requireCardOnFile', true);
  assertLocked(input, 'chargeLateCancelFee', false);
  const next = bookingSettings(locationId);
  if (input.disableOverdueBookings !== undefined) next.disableOverdueBookings = input.disableOverdueBookings === true;
  if (input.allowMemberCancel !== undefined) next.allowMemberCancel = input.allowMemberCancel === true;
  if (input.limitFutureBooking !== undefined) next.limitFutureBooking = input.limitFutureBooking === true;
  if (input.allowBookAfterStart !== undefined) next.allowBookAfterStart = input.allowBookAfterStart === true;
  if (input.cancelNoticeHours !== undefined) next.cancelNoticeHours = cleanHours(input.cancelNoticeHours, false);
  if (input.bookingCutoffHours !== undefined) next.bookingCutoffHours = cleanHours(input.bookingCutoffHours, true);
  if (input.bookingConfirmation !== undefined) next.notifications.bookingConfirmation = input.bookingConfirmation === true;
  if (input.classReminder !== undefined) next.notifications.classReminder = input.classReminder === true;
  next.notifications.channel = 'email';
  next.notifications.deliveryEnabled = false;
  next.classTemplateCancelCutoffMin = 120;
  next.charged = false;
  next.sent = false;
  next.persisted = false;
  next.live = false;
  return next;
}

/** Echo a preview membership patch. The reason list is not editable here. */
export function applyMembershipPatch(locationId: string, body: Record<string, unknown>) {
  assertNoMessaging(body || {});
  const input = body || {};
  if (Object.prototype.hasOwnProperty.call(input, 'cancelReasons')) {
    throw new CrmError(400, 'not_in_phase', 'Cancellation reasons are not stored in this preview.');
  }
  assertLocked(input, 'autoAdjustFamilyPricing', true);
  assertLocked(input, 'rechargeAtCheckin', false);
  const next = membershipSettings(locationId);
  if (input.expirationReportEmail !== undefined) next.expirationReportEmail = input.expirationReportEmail === true;
  if (input.staffNotifications !== undefined) next.staffNotifications = input.staffNotifications === true;
  if (input.deductBookingsFromSessions !== undefined) next.deductBookingsFromSessions = input.deductBookingsFromSessions === true;
  if (input.countMembershipsAsActive !== undefined) next.countMembershipsAsActive = input.countMembershipsAsActive === true;
  if (input.requireCancelReason !== undefined) next.requireCancelReason = input.requireCancelReason === true;
  next.charged = false;
  next.sent = false;
  next.persisted = false;
  next.live = false;
  return next;
}
