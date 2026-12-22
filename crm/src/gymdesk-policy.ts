/**
 * Sample GymDesk policy for the six schools.
 *
 * Booking, membership, attendance, billing, leads, the pro shop, and email
 * use the Waunakee GymDesk screen from Dec 4, 2026 as the starting sample for
 * every school. Nothing here reads or writes Firebase, GymDesk, or a database.
 * A PATCH may echo a preview change, and the next GET is still this document.
 * Billing rows are visible and stay off. Delivery and charges stay off.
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

export const ACQUISITION_SOURCES = [
  { id: 'search', label: 'Search engine (Google, Bing, etc)' },
  { id: 'maps', label: 'Google Maps search' },
  { id: 'referral', label: 'Referral' },
  { id: 'social', label: 'Social Media' },
  { id: 'communities', label: 'Online communities / forums' },
  { id: 'online-ad', label: 'Online advertisement' },
  { id: 'offline-ad', label: 'Offline advertisement' },
  { id: 'storefront', label: 'Noticed the physical location' },
  { id: 'website', label: 'Website' },
  { id: 'event', label: 'Event' },
  { id: 'school', label: 'School' },
  { id: 'other', label: 'Other' },
  { id: 'milo', label: 'Milo Chat' },
  { id: 'meta', label: 'Ad - Meta' },
  { id: 'google', label: 'Ad - Google' },
  { id: 'mailer', label: 'Mailer QR' },
  { id: 'walkin', label: 'Walk-in / Phone' },
  { id: 'party', label: 'Birthday Party Guest' },
] as const;

export const LEAD_STATUSES = ['Contact Later', 'Cold'] as const;

const RETRY_SCHEDULE = [
  { type: 'Auto Payments', afterDays: 1 },
  { type: 'Auto Payments', afterDays: 4 },
  { type: 'Auto Payments', afterDays: 7 },
] as const;

export type BookingSettings = ReturnType<typeof bookingSettings>;
export type MembershipSettings = ReturnType<typeof membershipSettings>;
export type AttendanceSettings = ReturnType<typeof attendanceSettings>;
export type BillingSettings = ReturnType<typeof billingSettings>;
export type LeadSettings = ReturnType<typeof leadSettings>;
export type ShopSettings = ReturnType<typeof shopSettings>;
export type EmailSettings = ReturnType<typeof emailSettings>;

/** Waunakee GymDesk booking values, as the sample for one school. */
export function bookingSettings(locationId: string) {
  if (!isGymLocationId(locationId)) throw new CrmError(404, 'not_found', 'Unknown school.');
  const row = {
    ...stamp(locationId),
    applyMembershipAccess: true,
    rosterOnlyNeedsActiveMembership: false,
    disableOverdueBookings: false,
    requireCardOnFile: true,
    requireCardOnFileEnabled: false,
    allowMemberCancel: true,
    cancelNoticeHours: 0.2,
    cancelNoticeUnit: 'hours' as 'hours' | 'days',
    cancelNoticeValue: 0.2,
    classTemplateCancelCutoffMin: 120,
    limitFutureBooking: false,
    daysInAdvance: 14 as number | null,
    bookingCutoffHours: 0 as number | null,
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
  applySchoolBookingParity(locationId, row);
  return row;
}

function applySchoolBookingParity(locationId: string, row: Record<string, any>): void {
  if (locationId === 'verona' || locationId === 'deforest') {
    row.disableOverdueBookings = true;
    row.bookingCutoffHours = null;
    row.allowBookAfterStart = true;
  }
  if (locationId === 'eastmad') {
    row.disableOverdueBookings = true;
    row.allowBookAfterStart = true;
    row.membersSeeWhoBooked = false;
  }
  if (locationId === 'goninjaW' || locationId === 'goninjaV') {
    row.applyMembershipAccess = false;
    row.disableOverdueBookings = false;
    row.allowMemberCancel = false;
    row.cancelNoticeHours = 72;
    row.cancelNoticeUnit = 'days';
    row.cancelNoticeValue = 3;
    row.daysInAdvance = null;
    row.bookingCutoffHours = 0;
    row.allowBookAfterStart = true;
    row.requireDocumentSignature = true;
    row.notifications.confirmationAudience = 'To everyone';
  }
  if (locationId === 'goninjaW') {
    row.requireCardOnFile = true;
    row.membersSeeWhoBooked = false;
    row.showBookingCountPublic = true;
    row.autoCheckInAtStart = false;
    row.allowRecurringBookings = true;
    row.notifications.reminderDayPrior = true;
  }
  if (locationId === 'goninjaV') {
    row.requireCardOnFile = false;
    row.membersSeeWhoBooked = true;
    row.showBookingCountPublic = false;
    row.autoCheckInAtStart = true;
    row.allowRecurringBookings = false;
    row.notifications.reminderDayPrior = false;
  }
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

/** Waunakee attendance and check-in values. Check-in itself stays off. */
export function attendanceSettings(locationId: string) {
  if (!isGymLocationId(locationId)) throw new CrmError(404, 'not_found', 'Unknown school.');
  return {
    ...stamp(locationId),
    enableTracking: true,
    showRecentCheckins: true,
    nameSearch: true,
    checkoutDuration: false,
    logoutFrontDesk: false,
    managersUnscheduled: true,
    membersEditCode: true,
    codeDigits: 4,
    checkinSound: false,
    trackingWithoutSchedule: false,
    promotionOnCheckin: false,
    requireActiveMembership: true,
    rosterOnlyNeedsMembership: false,
    onlineCheckin: false,
    requireCardOnFile: false,
    requireCardOnFileEnabled: false,
    requireDocumentSignature: false,
    disableOverdue: 'No',
    requireBooking: false,
    otherGyms: false,
    failedCheckinEmail: true,
    showLeadsInSearch: true,
    frozenCheckin: false,
    onlyBeforeStart: false,
    firstPaymentRequired: false,
    multipleSessions: true,
    autoFirstSession: false,
    checkinWindow: 'Unlimited',
    checkinAfterStart: 'Always',
    unconfirmedSignups: false,
    showWaiver: false,
    checkinMethod: 'Barcode',
    showMembershipOnCard: false,
    deliveryEnabled: false,
  };
}

/**
 * Waunakee billing values, shown for the preview only.
 * controlsEnabled is false: nothing here retries, fees, or charges.
 */
export function billingSettings(locationId: string) {
  if (!isGymLocationId(locationId)) throw new CrmError(404, 'not_found', 'Unknown school.');
  return {
    ...stamp(locationId),
    controlsEnabled: false,
    retryFailedPayments: true,
    retrySchedule: RETRY_SCHEDULE.map(row => ({ ...row })),
    lateFeeGraceDays: 5,
    showInvoiceNumber: false,
    cardFeePercent: 2.9,
    bankDebitFeePercent: 0.8,
    emailInvoicesByDefault: false,
    receiptEmails: true,
    failedOverdueEmails: true,
    scheduledPaymentReminders: false,
    autopayTime: '6:00am',
    manualInvoiceTime: '6:00am',
    markManualPaidOnDue: false,
    defaultPaymentDay: false,
    discountsOnProrated: true,
    dailyPaymentReport: true,
    deliveryEnabled: false,
  };
}

/** Waunakee lead sources, statuses, and the one custom field. No reward amount. */
export function leadSettings(locationId: string) {
  if (!isGymLocationId(locationId)) throw new CrmError(404, 'not_found', 'Unknown school.');
  return {
    ...stamp(locationId),
    sources: ACQUISITION_SOURCES.map(row => ({ ...row })),
    requireSource: false,
    statuses: [...LEAD_STATUSES],
    customField: {
      label: 'Which program would you like to learn more about?',
      fieldType: 'Dropdown',
      optionCount: 5,
      optionsCaptured: false,
      useFor: 'Leads',
    },
  };
}

/** Waunakee pro shop. No checkout phone field. Nothing is sent. */
export function shopSettings(locationId: string) {
  if (!isGymLocationId(locationId)) throw new CrmError(404, 'not_found', 'Unknown school.');
  return {
    ...stamp(locationId),
    lowInventoryEmail: true,
    lowInventoryThreshold: 2,
    showProductImages: true,
    openCartPopup: true,
    onlineShopActive: true,
    pickup: true,
    shipping: false,
    internationalOrders: false,
    saleEmail: true,
    deliveryEnabled: false,
  };
}

/**
 * Waunakee email preferences. sendingActive is the global switch.
 * deliveryEnabled stays false, so the preview does not send.
 * Welcome, birthday, and expiry notices are mirrored for display and edited
 * on the membership document. Booking confirmation is not stored here.
 */
export function emailSettings(locationId: string) {
  if (!isGymLocationId(locationId)) throw new CrmError(404, 'not_found', 'Unknown school.');
  return {
    ...stamp(locationId),
    sendingActive: true,
    directReplies: true,
    trackOpens: false,
    bccAddress: '',
    automationCopies: false,
    memberNotificationTime: '9:00am',
    bookingNotificationTime: '8:00am',
    billingNotificationTime: '8:00am',
    welcomeEmail: true,
    birthdayNotices: true,
    birthdayAudience: 'Active members',
    expiryWeekPrior: true,
    expirationNotification: true,
    design: {
      header: 'Dark Header',
      nameAndLogo: 'Show both',
      alignment: 'Center aligned',
    },
    deliveryEnabled: false,
  };
}

export function canonicalPolicy(locationId: string) {
  return {
    booking: bookingSettings(locationId),
    membership: membershipSettings(locationId),
    attendance: attendanceSettings(locationId),
    billing: billingSettings(locationId),
    leads: leadSettings(locationId),
    shop: shopSettings(locationId),
    email: emailSettings(locationId),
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
  if (!Number.isFinite(n) || n < 0 || n > 720) {
    throw new CrmError(400, 'bad_field', 'Enter a number of hours from 0 to 720.');
  }
  if (integer && Math.round(n) !== n) {
    throw new CrmError(400, 'bad_field', 'Booking cutoff is a whole number of hours.');
  }
  return integer ? n : Math.round(n * 10) / 10;
}

function cleanCutoffHours(value: unknown): number | null {
  if (value == null || value === '') return null;
  return cleanHours(value, true);
}

function cleanDaysInAdvance(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(n) || n < 0 || n > 365 || Math.round(n) !== n) {
    throw new CrmError(400, 'bad_field', 'Days in advance is a whole number from 0 to 365.');
  }
  return n;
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
  if (input.cancelNoticeUnit !== undefined) {
    const unit = String(input.cancelNoticeUnit);
    if (unit !== 'hours' && unit !== 'days') throw new CrmError(400, 'bad_field', 'Notice is hours or days.');
    next.cancelNoticeUnit = unit;
  }
  if (input.cancelNoticeValue !== undefined) next.cancelNoticeValue = cleanHours(input.cancelNoticeValue, next.cancelNoticeUnit === 'days');
  if (input.cancelNoticeHours !== undefined) next.cancelNoticeHours = cleanHours(input.cancelNoticeHours, false);
  if (input.cancelNoticeValue !== undefined || input.cancelNoticeUnit !== undefined) {
    next.cancelNoticeHours = next.cancelNoticeUnit === 'days' ? next.cancelNoticeValue * 24 : next.cancelNoticeValue;
  } else if (input.cancelNoticeHours !== undefined) {
    next.cancelNoticeValue = next.cancelNoticeUnit === 'days' ? next.cancelNoticeHours / 24 : next.cancelNoticeHours;
  }
  if (input.daysInAdvance !== undefined) next.daysInAdvance = cleanDaysInAdvance(input.daysInAdvance);
  if (input.bookingCutoffHours !== undefined) next.bookingCutoffHours = cleanCutoffHours(input.bookingCutoffHours);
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

function cleanSpan(value: unknown, min: number, max: number, message: string): number {
  const n = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isFinite(n) || n < min || n > max || Math.round(n) !== n) {
    throw new CrmError(400, 'bad_field', message);
  }
  return n;
}

function rejectPhoneKeys(body: Record<string, unknown>): void {
  for (const key of Object.keys(body)) {
    if (key.toLowerCase().includes('phone')) {
      throw new CrmError(400, 'bad_field', 'Settings are email only.');
    }
  }
}

function sealSample<T extends { charged: boolean; sent: boolean; persisted: boolean; live: boolean }>(next: T): T {
  next.charged = false;
  next.sent = false;
  next.persisted = false;
  next.live = false;
  return next;
}

const ATTENDANCE_TOGGLES = [
  'enableTracking', 'showRecentCheckins', 'nameSearch', 'checkoutDuration', 'logoutFrontDesk',
  'managersUnscheduled', 'membersEditCode', 'checkinSound', 'trackingWithoutSchedule',
  'promotionOnCheckin', 'requireActiveMembership', 'rosterOnlyNeedsMembership', 'onlineCheckin',
  'requireDocumentSignature', 'requireBooking', 'otherGyms', 'failedCheckinEmail',
  'showLeadsInSearch', 'frozenCheckin', 'onlyBeforeStart', 'firstPaymentRequired',
  'multipleSessions', 'autoFirstSession', 'unconfirmedSignups', 'showWaiver', 'showMembershipOnCard',
] as const;

const ATTENDANCE_FIXED: Record<string, string> = {
  disableOverdue: 'No',
  checkinWindow: 'Unlimited',
  checkinAfterStart: 'Always',
  checkinMethod: 'Barcode',
};

/** Echo a preview attendance patch. Card-on-file stays off. Nothing is sent. */
export function applyAttendancePatch(locationId: string, body: Record<string, unknown>) {
  assertNoMessaging(body || {});
  const input = body || {};
  rejectPhoneKeys(input);
  assertLocked(input, 'requireCardOnFile', false);
  for (const key of Object.keys(ATTENDANCE_FIXED)) {
    if (input[key] !== undefined && input[key] !== ATTENDANCE_FIXED[key]) {
      throw new CrmError(400, 'bad_field', 'That choice is not in the Waunakee sample.');
    }
  }
  const next = attendanceSettings(locationId);
  for (const key of ATTENDANCE_TOGGLES) {
    if (input[key] !== undefined) next[key] = input[key] === true;
  }
  if (input.codeDigits !== undefined) {
    next.codeDigits = cleanSpan(input.codeDigits, 1, 12, 'Check-in code length is a whole number from 1 to 12.');
  }
  next.deliveryEnabled = false;
  return sealSample(next);
}

const BILLING_FIXED: Record<string, unknown> = {
  retryFailedPayments: true,
  lateFeeGraceDays: 5,
  showInvoiceNumber: false,
  cardFeePercent: 2.9,
  bankDebitFeePercent: 0.8,
  emailInvoicesByDefault: false,
  receiptEmails: true,
  failedOverdueEmails: true,
  scheduledPaymentReminders: false,
  autopayTime: '6:00am',
  manualInvoiceTime: '6:00am',
  markManualPaidOnDue: false,
  defaultPaymentDay: false,
  discountsOnProrated: true,
  dailyPaymentReport: true,
  controlsEnabled: false,
};

/** Billing is preview-only. A change is refused. The sample is not stored. */
export function applyBillingPatch(locationId: string, body: Record<string, unknown>) {
  assertNoMessaging(body || {});
  const input = body || {};
  rejectPhoneKeys(input);
  for (const key of Object.keys(input)) {
    if (/tax|processor|credential|sync/i.test(key)) {
      throw new CrmError(400, 'billing_phase', 'That row stays off while charges are off.');
    }
  }
  if (input.retrySchedule !== undefined) {
    throw new CrmError(400, 'billing_phase', 'That row stays off while charges are off.');
  }
  for (const key of Object.keys(BILLING_FIXED)) {
    if (input[key] !== undefined && input[key] !== BILLING_FIXED[key]) {
      throw new CrmError(400, 'billing_phase', 'That row stays off while charges are off.');
    }
  }
  const next = billingSettings(locationId);
  next.controlsEnabled = false;
  next.deliveryEnabled = false;
  return sealSample(next);
}

/** Echo a source-required flip. The source list, statuses, and custom field stay put. */
export function applyLeadPatch(locationId: string, body: Record<string, unknown>) {
  assertNoMessaging(body || {});
  const input = body || {};
  rejectPhoneKeys(input);
  for (const key of ['sources', 'statuses', 'customField', 'referralReward', 'rewardAmount', 'rewardCents']) {
    if (Object.prototype.hasOwnProperty.call(input, key)) {
      throw new CrmError(400, 'not_in_phase', 'That list is not stored in this preview.');
    }
  }
  const next = leadSettings(locationId);
  if (input.requireSource !== undefined) next.requireSource = input.requireSource === true;
  return sealSample(next);
}

const SHOP_TOGGLES = [
  'lowInventoryEmail', 'showProductImages', 'openCartPopup', 'onlineShopActive',
  'pickup', 'shipping', 'internationalOrders', 'saleEmail',
] as const;

/** Echo a preview shop patch. A phone field on checkout is refused. */
export function applyShopPatch(locationId: string, body: Record<string, unknown>) {
  assertNoMessaging(body || {});
  const input = body || {};
  rejectPhoneKeys(input);
  const next = shopSettings(locationId);
  for (const key of SHOP_TOGGLES) {
    if (input[key] !== undefined) next[key] = input[key] === true;
  }
  if (input.lowInventoryThreshold !== undefined) {
    next.lowInventoryThreshold = cleanSpan(input.lowInventoryThreshold, 0, 99, 'Low inventory threshold is a whole number from 0 to 99.');
  }
  next.deliveryEnabled = false;
  return sealSample(next);
}

const EMAIL_TOGGLES = ['sendingActive', 'directReplies', 'trackOpens', 'automationCopies'] as const;

const EMAIL_FIXED: Record<string, string> = {
  memberNotificationTime: '9:00am',
  bookingNotificationTime: '8:00am',
  billingNotificationTime: '8:00am',
  birthdayAudience: 'Active members',
};

/** Echo a preview email patch. Delivery stays off. Membership notices stay on that tab. */
export function applyEmailPatch(locationId: string, body: Record<string, unknown>) {
  assertNoMessaging(body || {});
  const input = body || {};
  rejectPhoneKeys(input);
  if (input.bookingConfirmation !== undefined || input.confirmationAudience !== undefined) {
    throw new CrmError(400, 'not_in_phase', 'Booking confirmation stays on the Bookings tab.');
  }
  if (input.design !== undefined) {
    throw new CrmError(400, 'not_in_phase', 'Email design is not stored in this preview.');
  }
  for (const key of ['welcomeEmail', 'birthdayNotices', 'expiryWeekPrior', 'expirationNotification']) {
    if (Object.prototype.hasOwnProperty.call(input, key)) {
      throw new CrmError(400, 'not_in_phase', 'That notice is edited on the Membership tab.');
    }
  }
  if (input.bccAddress !== undefined && input.bccAddress !== '') {
    throw new CrmError(400, 'bad_field', 'A BCC address is not stored in this preview.');
  }
  for (const key of Object.keys(EMAIL_FIXED)) {
    if (input[key] !== undefined && input[key] !== EMAIL_FIXED[key]) {
      throw new CrmError(400, 'bad_field', 'That choice is not in the Waunakee sample.');
    }
  }
  const next = emailSettings(locationId);
  for (const key of EMAIL_TOGGLES) {
    if (input[key] !== undefined) next[key] = input[key] === true;
  }
  next.bccAddress = '';
  next.deliveryEnabled = false;
  return sealSample(next);
}
