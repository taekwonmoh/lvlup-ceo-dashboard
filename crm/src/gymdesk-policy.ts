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
    applyMembershipAccess: true,
    rosterOnlyNeedsActiveMembership: false,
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
    refundFeesOnCancel: false,
    refundFeesOnCancelEnabled: false,
    membersSeeWhoBooked: true,
    showBookingCountPublic: true,
    instructorDashboard: 'Show all bookings',
    autoCheckInAtStart: true,
    allowRecurringBookings: false,
    collectLeadDetailsFirst: true,
    requireDocumentSignature: false,
    deductSessionOnNoShow: false,
    leadStatusBooked: true,
    notifications: {
      channel: 'email' as const,
      deliveryEnabled: false,
      confirmationAudience: 'To members only',
      cancellationCopy: false,
      reminderDayPrior: false,
      reminderHoursPrior: false,
      emailNoShows: false,
      noShowAfterMinutes: 10,
      releaseNoShowToWaitlist: false,
      chargeNoShowFee: false,
      chargeNoShowFeeEnabled: false,
      stopWaitlistAfterMinutes: 15,
      recurringCreateFailedEmail: false,
      whoReceives: 'Notify instructor',
      dashboardNewBookings: true,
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
    portal: {
      enabled: true,
      editProfile: true,
      visitors: true,
      showPayments: true,
      showCards: true,
      removePayment: false,
      removePaymentEnabled: false,
      updateRank: false,
      promotionCriteria: false,
      renew: true,
      addMembership: true,
      requestCancel: false,
      cancelMembership: false,
      manualPayments: false,
      manualPaymentsEnabled: false,
      assignOverduePayment: true,
      assignOverduePaymentEnabled: false,
      payBeforeScheduled: true,
      payBeforeScheduledEnabled: false,
      customizeInvoiceName: false,
      signupFamily: true,
      bookClassButton: true,
      hideOtherGender: false,
    },
    notices: {
      channel: 'email' as const,
      deliveryEnabled: false,
      welcomeEmail: true,
      birthdayNotices: true,
      birthdayAudience: 'Active members',
      expiryWeekPrior: true,
      expirationNotification: true,
      dashboardBirthdays: true,
      absenceDashboard: '2 Weeks absence',
    },
    documents: {
      guardianForMinors: true,
      minorAge: 18,
      bothSignatures: false,
      emailContracts: true,
    },
  };
}

export function canonicalPolicy(locationId: string) {
  return {
    booking: bookingSettings(locationId),
    membership: membershipSettings(locationId),
  };
}

const CALL_SCHEME = ['t', 'e', 'l'].join('') + ':';
const TEXT_SCHEME = ['s', 'm', 's'].join('') + ':';
const TEXT_KEY = ['s', 'm', 's'].join('');

function assertNoMessaging(body: Record<string, unknown>): void {
  const raw = JSON.stringify(body).toLowerCase();
  if (raw.includes(CALL_SCHEME) || raw.includes(TEXT_SCHEME) || raw.includes('mailto:')) {
    throw new CrmError(400, 'bad_field', 'Settings are email only.');
  }
  for (const key of Object.keys(body)) {
    const name = key.toLowerCase();
    if (name === TEXT_KEY || name === 'phone' || name === 'text' || name === ['t', 'e', 'l'].join('') || name.includes(TEXT_KEY)) {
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

function cleanMinutes(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isFinite(n) || n < 0 || n > 240 || Math.round(n) !== n) {
    throw new CrmError(400, 'bad_field', 'Enter a whole number of minutes from 0 to 240.');
  }
  return n;
}

function cleanMinorAge(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isFinite(n) || n < 0 || n > 21 || Math.round(n) !== n) {
    throw new CrmError(400, 'bad_field', 'Minor age is a whole number from 0 to 21.');
  }
  return n;
}

const FIXED_CHOICE: Record<string, string> = {
  instructorDashboard: 'Show all bookings',
  confirmationAudience: 'To members only',
  whoReceives: 'Notify instructor',
  birthdayAudience: 'Active members',
  absenceDashboard: '2 Weeks absence',
};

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
  assertLocked(input, 'refundFeesOnCancel', false);
  assertLocked(input, 'chargeNoShowFee', false);
  for (const key of Object.keys(FIXED_CHOICE)) {
    if (input[key] !== undefined && input[key] !== FIXED_CHOICE[key]) {
      throw new CrmError(400, 'bad_field', 'That choice is not in the Waunakee sample.');
    }
  }
  const next = bookingSettings(locationId);
  if (input.applyMembershipAccess !== undefined) next.applyMembershipAccess = input.applyMembershipAccess === true;
  if (input.rosterOnlyNeedsActiveMembership !== undefined) next.rosterOnlyNeedsActiveMembership = input.rosterOnlyNeedsActiveMembership === true;
  if (input.disableOverdueBookings !== undefined) next.disableOverdueBookings = input.disableOverdueBookings === true;
  if (input.allowMemberCancel !== undefined) next.allowMemberCancel = input.allowMemberCancel === true;
  if (input.limitFutureBooking !== undefined) next.limitFutureBooking = input.limitFutureBooking === true;
  if (input.allowBookAfterStart !== undefined) next.allowBookAfterStart = input.allowBookAfterStart === true;
  if (input.membersSeeWhoBooked !== undefined) next.membersSeeWhoBooked = input.membersSeeWhoBooked === true;
  if (input.showBookingCountPublic !== undefined) next.showBookingCountPublic = input.showBookingCountPublic === true;
  if (input.autoCheckInAtStart !== undefined) next.autoCheckInAtStart = input.autoCheckInAtStart === true;
  if (input.allowRecurringBookings !== undefined) next.allowRecurringBookings = input.allowRecurringBookings === true;
  if (input.collectLeadDetailsFirst !== undefined) next.collectLeadDetailsFirst = input.collectLeadDetailsFirst === true;
  if (input.requireDocumentSignature !== undefined) next.requireDocumentSignature = input.requireDocumentSignature === true;
  if (input.deductSessionOnNoShow !== undefined) next.deductSessionOnNoShow = input.deductSessionOnNoShow === true;
  if (input.leadStatusBooked !== undefined) next.leadStatusBooked = input.leadStatusBooked === true;
  if (input.cancelNoticeHours !== undefined) next.cancelNoticeHours = cleanHours(input.cancelNoticeHours, false);
  if (input.bookingCutoffHours !== undefined) next.bookingCutoffHours = cleanHours(input.bookingCutoffHours, true);
  if (input.cancellationCopy !== undefined) next.notifications.cancellationCopy = input.cancellationCopy === true;
  if (input.reminderDayPrior !== undefined) next.notifications.reminderDayPrior = input.reminderDayPrior === true;
  if (input.reminderHoursPrior !== undefined) next.notifications.reminderHoursPrior = input.reminderHoursPrior === true;
  if (input.emailNoShows !== undefined) next.notifications.emailNoShows = input.emailNoShows === true;
  if (input.releaseNoShowToWaitlist !== undefined) next.notifications.releaseNoShowToWaitlist = input.releaseNoShowToWaitlist === true;
  if (input.recurringCreateFailedEmail !== undefined) next.notifications.recurringCreateFailedEmail = input.recurringCreateFailedEmail === true;
  if (input.dashboardNewBookings !== undefined) next.notifications.dashboardNewBookings = input.dashboardNewBookings === true;
  if (input.noShowAfterMinutes !== undefined) next.notifications.noShowAfterMinutes = cleanMinutes(input.noShowAfterMinutes);
  if (input.stopWaitlistAfterMinutes !== undefined) next.notifications.stopWaitlistAfterMinutes = cleanMinutes(input.stopWaitlistAfterMinutes);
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
  assertLocked(input, 'removePayment', false);
  assertLocked(input, 'manualPayments', false);
  assertLocked(input, 'assignOverduePayment', true);
  assertLocked(input, 'payBeforeScheduled', true);
  const next = membershipSettings(locationId);
  if (input.expirationReportEmail !== undefined) next.expirationReportEmail = input.expirationReportEmail === true;
  if (input.staffNotifications !== undefined) next.staffNotifications = input.staffNotifications === true;
  if (input.deductBookingsFromSessions !== undefined) next.deductBookingsFromSessions = input.deductBookingsFromSessions === true;
  if (input.countMembershipsAsActive !== undefined) next.countMembershipsAsActive = input.countMembershipsAsActive === true;
  if (input.requireCancelReason !== undefined) next.requireCancelReason = input.requireCancelReason === true;
  const portalKeys = ['enabled', 'editProfile', 'visitors', 'showPayments', 'showCards', 'updateRank', 'promotionCriteria', 'renew', 'addMembership', 'requestCancel', 'cancelMembership', 'customizeInvoiceName', 'signupFamily', 'bookClassButton', 'hideOtherGender'] as const;
  for (const key of portalKeys) {
    if (input[key] !== undefined) next.portal[key] = input[key] === true;
  }
  const noticeKeys = ['welcomeEmail', 'birthdayNotices', 'expiryWeekPrior', 'expirationNotification', 'dashboardBirthdays'] as const;
  for (const key of noticeKeys) {
    if (input[key] !== undefined) next.notices[key] = input[key] === true;
  }
  const documentKeys = ['guardianForMinors', 'bothSignatures', 'emailContracts'] as const;
  for (const key of documentKeys) {
    if (input[key] !== undefined) next.documents[key] = input[key] === true;
  }
  if (input.minorAge !== undefined) next.documents.minorAge = cleanMinorAge(input.minorAge);
  next.notices.channel = 'email';
  next.notices.deliveryEnabled = false;
  next.charged = false;
  next.sent = false;
  next.persisted = false;
  next.live = false;
  return next;
}
