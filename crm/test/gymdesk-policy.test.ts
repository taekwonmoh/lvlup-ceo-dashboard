/**
 * GymDesk booking and membership policy on the admin settings console.
 * The sample matches the Waunakee screen from Dec 4, 2026. Reads are admin-only.
 * Writes are gated, and even a gated-on patch is not stored and never charges.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { CrmError } from '../src/errors.ts';
import {
  canonicalPolicy,
  GYM_LOCATION_IDS,
} from '../src/gymdesk-policy.ts';
import {
  handleAdminSettings,
  isAdminSettingsPath,
  listAttendanceSettings,
  listBillingSettings,
  listBookingSettings,
  listEmailSettings,
  listLeadSettings,
  listMembershipSettings,
  listShopSettings,
  updateAttendanceSettings,
  updateBillingSettings,
  updateBookingSettings,
  updateEmailSettings,
  updateLeadSettings,
  updateMembershipSettings,
  updateShopSettings,
} from '../src/admin-settings.ts';
import type { Actor } from '../src/auth.ts';

const root = dirname(fileURLToPath(import.meta.url));
const OFF = { ADMIN_SETTINGS_WRITE_ENABLED: '0' };
const ON = { ADMIN_SETTINGS_WRITE_ENABLED: '1' };
const ADMIN: Actor = {
  role: 'admin', email: 'owner@example.com', locationIds: [], familyIds: [],
  memberId: null, canFinance: true, exp: Math.floor(Date.now() / 1000) + 3600,
};
const STAFF: Actor = {
  role: 'staff', email: 'lead@example.com', locationIds: ['waunakee'], familyIds: [],
  memberId: null, canFinance: false, exp: Math.floor(Date.now() / 1000) + 3600,
};

function loadUi() {
  const sandbox: { CrmGymdeskSettings?: any; globalThis?: any } = {};
  sandbox.globalThis = sandbox;
  vm.runInNewContext(readFileSync(join(root, '../ui/gymdesk-settings.js'), 'utf8'), sandbox);
  return sandbox.CrmGymdeskSettings;
}

const ui = loadUi();

function sqlPool() {
  const seen: string[] = [];
  const query = async (sql: string) => {
    seen.push(sql);
    throw new Error('booking policy must not touch the database: ' + sql);
  };
  return { seen, pool: { query, connect: async () => ({ query, release() {} }) } };
}

function plain(value: unknown) {
  return JSON.parse(JSON.stringify(value));
}

test('the staff-desk policy matches the API document for every school', () => {
  for (const id of GYM_LOCATION_IDS) {
    // The preview script runs in a vm, so compare plain data, not object identity.
    assert.deepEqual(plain(ui.canonical(id)), plain(canonicalPolicy(id)));
  }
  assert.equal(ui.canonical('eastmadison'), null);
});

test('Waunakee booking defaults match the Dec 4 GymDesk screen', () => {
  const booking = canonicalPolicy('waunakee').booking;
  assert.equal(booking.disableOverdueBookings, false);
  assert.equal(booking.requireCardOnFile, true);
  assert.equal(booking.requireCardOnFileEnabled, false);
  assert.equal(booking.allowMemberCancel, true);
  assert.equal(booking.cancelNoticeHours, 0.2);
  assert.equal(booking.classTemplateCancelCutoffMin, 120);
  assert.equal(booking.limitFutureBooking, false);
  assert.equal(booking.bookingCutoffHours, 0);
  assert.equal(booking.allowBookAfterStart, false);
  assert.equal(booking.chargeLateCancelFee, false);
  assert.equal(booking.chargeLateCancelFeeEnabled, false);
  assert.equal(booking.applyMembershipAccess, true);
  assert.equal(booking.rosterOnlyNeedsActiveMembership, false);
  assert.equal(booking.refundFeesOnCancel, false);
  assert.equal(booking.refundFeesOnCancelEnabled, false);
  assert.equal(booking.membersSeeWhoBooked, true);
  assert.equal(booking.showBookingCountPublic, true);
  assert.equal(booking.instructorDashboard, 'Show all bookings');
  assert.equal(booking.autoCheckInAtStart, true);
  assert.equal(booking.allowRecurringBookings, false);
  assert.equal(booking.collectLeadDetailsFirst, true);
  assert.equal(booking.requireDocumentSignature, false);
  assert.equal(booking.deductSessionOnNoShow, false);
  assert.equal(booking.leadStatusBooked, true);
  assert.equal(booking.notifications.channel, 'email');
  assert.equal(booking.notifications.deliveryEnabled, false);
  assert.equal(booking.notifications.confirmationAudience, 'To members only');
  assert.equal(booking.notifications.cancellationCopy, false);
  assert.equal(booking.notifications.reminderDayPrior, false);
  assert.equal(booking.notifications.reminderHoursPrior, false);
  assert.equal(booking.notifications.emailNoShows, false);
  assert.equal(booking.notifications.noShowAfterMinutes, 10);
  assert.equal(booking.notifications.releaseNoShowToWaitlist, false);
  assert.equal(booking.notifications.chargeNoShowFee, false);
  assert.equal(booking.notifications.chargeNoShowFeeEnabled, false);
  assert.equal(booking.notifications.stopWaitlistAfterMinutes, 15);
  assert.equal(booking.notifications.recurringCreateFailedEmail, false);
  assert.equal(booking.notifications.whoReceives, 'Notify instructor');
  assert.equal(booking.notifications.dashboardNewBookings, true);
  assert.equal((booking as { unconfirmedRow?: unknown }).unconfirmedRow, undefined);
  assert.equal(booking.charged, false);
  assert.equal(booking.sent, false);
  assert.equal(booking.persisted, false);
  assert.equal(booking.live, false);
  assert.equal((booking as any).applyNoticeToPaidOnly, undefined);
});

test('membership defaults, reasons, and the active-member counting rule', () => {
  const membership = canonicalPolicy('waunakee').membership;
  assert.equal(membership.autoAdjustFamilyPricing, true);
  assert.equal(membership.autoAdjustFamilyPricingEnabled, false);
  assert.equal(membership.expirationReportEmail, false);
  assert.equal(membership.staffNotifications, false);
  assert.equal(membership.deductBookingsFromSessions, true);
  assert.equal(membership.rechargeAtCheckin, false);
  assert.equal(membership.rechargeAtCheckinEnabled, false);
  assert.equal(membership.countMembershipsAsActive, true);
  assert.equal(membership.requireCancelReason, false);
  assert.deepEqual(membership.cancelReasons.map(row => row.label), [
    'Moving/Relocation',
    'Financial',
    'Schedule Conflict',
    'Injury/Health',
    'Lost Interest',
    'Switched Gyms',
    'Dissatisfied with Service',
    'Switching to another membership',
    'Entered in error',
    'Other',
  ]);
  assert.equal(membership.cancelReasons[9].noteRequired, true);
  assert.equal(membership.cancelReasons.slice(0, 9).some(row => row.noteRequired), false);
  assert.deepEqual(membership.expiringThisWeek.map(row => row.plan), ['Standard', 'ADP', 'Legacy']);
  assert.equal(JSON.stringify(membership).includes('Leadership'), false);
  assert.equal(canonicalPolicy('goninjaW').membership.expiringThisWeek.every(row => row.plan === 'Movement'), true);
  assert.equal(membership.portal.enabled, true);
  assert.equal(membership.portal.editProfile, true);
  assert.equal(membership.portal.visitors, true);
  assert.equal(membership.portal.showPayments, true);
  assert.equal(membership.portal.showCards, true);
  assert.equal(membership.portal.removePayment, false);
  assert.equal(membership.portal.removePaymentEnabled, false);
  assert.equal(membership.portal.updateRank, false);
  assert.equal(membership.portal.promotionCriteria, false);
  assert.equal(membership.portal.renew, true);
  assert.equal(membership.portal.addMembership, true);
  assert.equal(membership.portal.requestCancel, false);
  assert.equal(membership.portal.cancelMembership, false);
  assert.equal(membership.portal.manualPayments, false);
  assert.equal(membership.portal.assignOverduePayment, true);
  assert.equal(membership.portal.assignOverduePaymentEnabled, false);
  assert.equal(membership.portal.payBeforeScheduled, true);
  assert.equal(membership.portal.payBeforeScheduledEnabled, false);
  assert.equal(membership.portal.customizeInvoiceName, false);
  assert.equal(membership.portal.signupFamily, true);
  assert.equal(membership.portal.bookClassButton, true);
  assert.equal(membership.portal.hideOtherGender, false);
  assert.equal(membership.notices.welcomeEmail, true);
  assert.equal(membership.notices.birthdayNotices, true);
  assert.equal(membership.notices.birthdayAudience, 'Active members');
  assert.equal(membership.notices.expiryWeekPrior, true);
  assert.equal(membership.notices.expirationNotification, true);
  assert.equal(membership.notices.dashboardBirthdays, true);
  assert.equal(membership.notices.absenceDashboard, '2 Weeks absence');
  assert.equal(membership.notices.deliveryEnabled, false);
  assert.equal(membership.documents.guardianForMinors, true);
  assert.equal(membership.documents.minorAge, 18);
  assert.equal(membership.documents.bothSignatures, false);
  assert.equal(membership.documents.emailContracts, true);
});

function linkScheme(parts: string[]): string {
  return parts.join('') + ':';
}

test('sample policy has no phone, text-link, or live identifiers', () => {
  const raw = JSON.stringify(GYM_LOCATION_IDS.map(id => canonicalPolicy(id))).toLowerCase();
  assert.equal(raw.includes(linkScheme(['t', 'e', 'l'])), false);
  assert.equal(raw.includes(linkScheme(['s', 'm', 's'])), false);
  assert.equal(raw.includes('mailto:'), false);
  assert.equal(raw.includes('@'), false);
  assert.equal(/\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/.test(raw), false);
  assert.equal(raw.includes('leadership'), false);
});

test('booking and membership reads are admin-only and issue no SQL', async () => {
  const db = sqlPool();
  assert.throws(() => listBookingSettings(STAFF, 'waunakee', OFF), (err: any) => err instanceof CrmError && err.status === 403);
  assert.throws(() => listMembershipSettings(null, 'waunakee', OFF), (err: any) => err instanceof CrmError && err.status === 401);
  const booking = listBookingSettings(ADMIN, 'waunakee', OFF);
  const membership = listMembershipSettings(ADMIN, 'eastmad', ON);
  assert.equal(booking.status, 200);
  assert.equal((booking.body as any).settings.cancelNoticeHours, 0.2);
  assert.equal((booking.body as any).writeEnabled, false);
  assert.equal((booking.body as any).persisted, false);
  assert.equal((booking.body as any).charged, false);
  assert.equal((membership.body as any).settings.schoolName, 'East Madison');
  assert.equal((membership.body as any).writeEnabled, true);
  assert.equal((membership.body as any).persisted, false);
  await assert.rejects(
    () => handleAdminSettings({ method: 'GET', parts: ['v1', 'admin', 'bookings', 'eastmadison'], actor: ADMIN, body: {}, pool: db.pool as any, env: OFF }),
    (err: any) => err instanceof CrmError && err.status === 404,
  );
  assert.deepEqual(db.seen, []);
});

test('a gated-off patch persists nothing, including a bad body', async () => {
  const db = sqlPool();
  const before = canonicalPolicy('waunakee');
  const res = await handleAdminSettings({
    method: 'PATCH',
    parts: ['v1', 'admin', 'bookings', 'waunakee'],
    actor: ADMIN,
    body: (() => {
      const bad: Record<string, unknown> = { cancelNoticeHours: 9, charged: true };
      bad[['s', 'm', 's'].join('')] = true;
      return bad;
    })(),
    pool: db.pool as any,
    env: OFF,
  });
  assert.equal(res.status, 503);
  assert.equal((res.body as any).error.code, 'admin_settings_disabled');
  const again = listBookingSettings(ADMIN, 'waunakee', OFF);
  assert.deepEqual((again.body as any).settings, before.booking);
  assert.deepEqual(db.seen, []);
  assert.throws(
    () => updateMembershipSettings(STAFF, 'waunakee', { requireCancelReason: true }, ON),
    (err: any) => err instanceof CrmError && err.status === 403,
  );
});

test('a gated-on patch is echoed and the next read is still the sample', () => {
  const echoed = updateBookingSettings(ADMIN, 'verona', {
    allowMemberCancel: false,
    cancelNoticeHours: 1.5,
    bookingCutoffHours: 2,
    limitFutureBooking: true,
    reminderDayPrior: true,
    noShowAfterMinutes: 12,
  }, ON);
  assert.equal(echoed.status, 200);
  const settings = (echoed.body as any).settings;
  assert.equal(settings.allowMemberCancel, false);
  assert.equal(settings.cancelNoticeHours, 1.5);
  assert.equal(settings.bookingCutoffHours, 2);
  assert.equal(settings.limitFutureBooking, true);
  assert.equal(settings.notifications.reminderDayPrior, true);
  assert.equal(settings.notifications.noShowAfterMinutes, 12);
  assert.equal(settings.notifications.channel, 'email');
  assert.equal(settings.notifications.deliveryEnabled, false);
  assert.equal(settings.classTemplateCancelCutoffMin, 120);
  assert.equal((echoed.body as any).persisted, false);
  assert.equal((echoed.body as any).charged, false);
  assert.equal((echoed.body as any).sent, false);
  const stored = listBookingSettings(ADMIN, 'verona', ON);
  assert.equal((stored.body as any).settings.cancelNoticeHours, 0.2);
  assert.equal((stored.body as any).settings.allowMemberCancel, true);
  assert.equal((stored.body as any).settings.bookingCutoffHours, null);
});

test('billing-phase rows, template cutoffs, and messaging cannot be turned on', () => {
  assert.throws(
    () => updateBookingSettings(ADMIN, 'waunakee', { requireCardOnFile: false }, ON),
    (err: any) => err instanceof CrmError && err.code === 'billing_phase',
  );
  assert.throws(
    () => updateBookingSettings(ADMIN, 'waunakee', { chargeLateCancelFee: true }, ON),
    (err: any) => err instanceof CrmError && err.code === 'billing_phase',
  );
  assert.throws(
    () => updateMembershipSettings(ADMIN, 'waunakee', { autoAdjustFamilyPricing: false }, ON),
    (err: any) => err instanceof CrmError && err.code === 'billing_phase',
  );
  assert.throws(
    () => updateMembershipSettings(ADMIN, 'waunakee', { rechargeAtCheckin: true }, ON),
    (err: any) => err instanceof CrmError && err.code === 'billing_phase',
  );
  assert.throws(
    () => updateBookingSettings(ADMIN, 'waunakee', { classTemplateCancelCutoffMin: 12 }, ON),
    (err: any) => err instanceof CrmError && err.status === 400,
  );
  assert.throws(
    () => updateBookingSettings(ADMIN, 'waunakee', { refundFeesOnCancel: true }, ON),
    (err: any) => err instanceof CrmError && err.code === 'billing_phase',
  );
  assert.throws(
    () => updateBookingSettings(ADMIN, 'waunakee', { chargeNoShowFee: true }, ON),
    (err: any) => err instanceof CrmError && err.code === 'billing_phase',
  );
  assert.throws(
    () => updateMembershipSettings(ADMIN, 'waunakee', { removePayment: true }, ON),
    (err: any) => err instanceof CrmError && err.code === 'billing_phase',
  );
  assert.throws(
    () => updateMembershipSettings(ADMIN, 'waunakee', { payBeforeScheduled: false }, ON),
    (err: any) => err instanceof CrmError && err.code === 'billing_phase',
  );
  assert.throws(
    () => updateBookingSettings(ADMIN, 'waunakee', { applyNoticeToPaidOnly: true }, ON),
    (err: any) => err instanceof CrmError && err.code === 'not_in_phase',
  );
  assert.throws(
    () => updateBookingSettings(ADMIN, 'waunakee', { [['s', 'm', 's'].join('')]: true }, ON),
    (err: any) => err instanceof CrmError && err.code === 'bad_field',
  );
  assert.throws(
    () => updateBookingSettings(ADMIN, 'waunakee', { note: linkScheme(['t', 'e', 'l']) + 'example' }, ON),
    (err: any) => err instanceof CrmError && err.code === 'bad_field',
  );
  assert.throws(
    () => updateMembershipSettings(ADMIN, 'waunakee', { cancelReasons: [] }, ON),
    (err: any) => err instanceof CrmError && err.code === 'not_in_phase',
  );
  assert.throws(
    () => updateBookingSettings(ADMIN, 'waunakee', { deliveryEnabled: true }, ON),
    (err: any) => err instanceof CrmError && err.code === 'not_in_phase',
  );
  const kept = listMembershipSettings(ADMIN, 'waunakee', OFF);
  assert.equal((kept.body as any).settings.requireCancelReason, false);
  assert.equal((kept.body as any).settings.autoAdjustFamilyPricing, true);
});

test('the bookings and membership pages show the GymDesk rows and leave saves off', () => {
  const schools = GYM_LOCATION_IDS.map(id => ({ id, name: canonicalPolicy(id).booking.schoolName }));
  const bookings = ui.bookingsHtml({ locationId: 'waunakee', schools, writeEnabled: false });
  const membership = ui.membershipHtml({ locationId: 'waunakee', schools, writeEnabled: false });
  assert.match(bookings, /data-panel="bookings"/);
  assert.match(bookings, /data-school="waunakee"/);
  assert.match(bookings, /Apply membership access restrictions to bookings/);
  assert.match(bookings, /Require an active membership for roster-only members/);
  assert.match(bookings, /directly assigned roster \(with no active membership\) can no longer self-book/);
  assert.match(bookings, /value="0\.2"/);
  assert.match(bookings, /120 minutes/);
  assert.match(bookings, /Disable member bookings for overdue payments/);
  assert.match(bookings, /Require card-on-file for member bookings/);
  assert.match(bookings, /Allow members to cancel bookings/);
  assert.match(bookings, /Limit future booking period/);
  assert.match(bookings, /Booking cutoff/);
  assert.match(bookings, /Allow bookings after session start time/);
  assert.match(bookings, /Charge a late-cancel fee/);
  assert.match(bookings, /Refund bookings fees on cancellation/);
  assert.match(bookings, /Members can see who already booked/);
  assert.match(bookings, /Show number of bookings on public schedule sessions/);
  assert.match(bookings, /Show all bookings/);
  assert.match(bookings, /Automatically check-in bookings when class starts/);
  assert.match(bookings, /Allow recurring bookings/);
  assert.match(bookings, /Collect lead details first/);
  assert.match(bookings, /Require document signature/);
  assert.match(bookings, /Deduct a session on booking no-show/);
  assert.match(bookings, /Change lead status to Booked/);
  assert.match(bookings, /To members only/);
  assert.match(bookings, /Receive copy of cancellation Emails/);
  assert.match(bookings, /Send Email reminder 1 day prior/);
  assert.match(bookings, /Send Email reminder hours prior/);
  assert.match(bookings, /Send Email to booking no-shows/);
  assert.match(bookings, /value="10"/);
  assert.match(bookings, /Release no-show seat to waitlist/);
  assert.match(bookings, /Charge a no-show fee/);
  assert.match(bookings, /value="15"/);
  assert.match(bookings, /Notify instructor/);
  assert.match(bookings, /Dashboard notifications for new bookings/);
  assert.match(bookings, /Email and the staff dashboard only/);
  assert.match(bookings, /not in this phase/);
  assert.match(bookings, /disabled title="Connect live data to save/);
  assert.equal(bookings.includes('Apply notice period'), false);
  assert.equal(bookings.includes('Label still being confirmed'), false);
  assert.equal(bookings.toLowerCase().includes(linkScheme(['t', 'e', 'l'])), false);
  assert.equal(bookings.toLowerCase().includes(linkScheme(['s', 'm', 's'])), false);
  assert.equal(bookings.includes('Leadership'), false);
  const locked = bookings.match(/<button[^>]*disabled[^>]*>/g) || [];
  assert.ok(locked.length >= 2);

  assert.match(membership, /data-panel="membership"/);
  assert.match(membership, /Auto-adjust family pricing and discounts/);
  assert.match(membership, /Membership expiration report/);
  assert.match(membership, /Rowan Sample/);
  assert.match(membership, /Standard/);
  assert.match(membership, /ADP/);
  assert.match(membership, /Legacy/);
  assert.match(membership, /Membership staff notifications/);
  assert.match(membership, /Deduct bookings from remaining sessions/);
  assert.match(membership, /recharge memberships during check-in/);
  assert.match(membership, /Count members with memberships as Active Members/);
  assert.match(membership, /counting rule/);
  assert.match(membership, /Require a cancellation reason/);
  assert.match(membership, /Note required/);
  assert.match(membership, /aria-label="Reorder Other"/);
  for (const label of canonicalPolicy('waunakee').membership.cancelReasons.map(row => row.label)) {
    assert.ok(membership.indexOf(label) > membership.indexOf('Cancellation reasons'), label);
  }
  const moving = membership.indexOf('Moving/Relocation');
  const other = membership.indexOf('>Other<');
  assert.ok(moving > 0 && other > moving);
  assert.match(membership, /Enable Member Portal/);
  assert.match(membership, /Allow members \/ visitors to edit their profile/);
  assert.match(membership, /Visitors can access the member portal/);
  assert.match(membership, /Show payments in member accounts/);
  assert.match(membership, /Show membership cards in member accounts/);
  assert.match(membership, /Allow members to remove their payment method/);
  assert.match(membership, /Allow members to update their rank \/ level/);
  assert.match(membership, /Show promotion criteria in member accounts/);
  assert.match(membership, /Allow members to renew their memberships/);
  assert.match(membership, /Allow members to add memberships to their profile/);
  assert.match(membership, /Allow members to request membership cancellation/);
  assert.match(membership, /Allow members to cancel their membership/);
  assert.match(membership, /manual payments/);
  assert.match(membership, /process payments before the scheduled date/);
  assert.match(membership, /Customize name on invoices/);
  assert.match(membership, /sign-up family members/);
  assert.match(membership, /Show Book a Class quick action button/);
  assert.match(membership, /Hide Other gender option/);
  assert.match(membership, /Send Welcome Email to new signups/);
  assert.match(membership, /Send Happy Birthday Notices/);
  assert.match(membership, /Active members/);
  assert.match(membership, /Remind of membership expiry 1 week prior/);
  assert.match(membership, /Membership expiration notification/);
  assert.match(membership, /Show upcoming birthdays on the dashboard/);
  assert.match(membership, /2 Weeks absence/);
  assert.match(membership, /Require Guardian Signature for minors/);
  assert.match(membership, /value="18"/);
  assert.match(membership, /Require both minor and guardian signatures/);
  assert.match(membership, /Email membership contracts for signature/);
  assert.equal(membership.includes('Leadership'), false);
  assert.equal(membership.toLowerCase().includes(linkScheme(['t', 'e', 'l'])), false);
  assert.equal(membership.toLowerCase().includes(linkScheme(['s', 'm', 's'])), false);
  const east = ui.membershipHtml({ locationId: 'eastmad', schools });
  assert.match(east, /Remy Sample/);
  assert.equal(east.includes('Rowan Sample'), false);
});

test('preview toggles flip local policy and leave billing rows locked', () => {
  const start = ui.canonical('waunakee');
  const cancel = ui.applyBooking(start.booking, { type: 'toggle', key: 'allowMemberCancel' });
  assert.equal(cancel.locked, false);
  assert.equal(cancel.draft.allowMemberCancel, false);
  assert.equal(cancel.persisted, false);
  assert.equal(cancel.charged, false);
  assert.equal(start.booking.allowMemberCancel, true);
  const card = ui.applyBooking(start.booking, { type: 'toggle', key: 'requireCardOnFile' });
  assert.equal(card.locked, true);
  assert.equal(card.draft.requireCardOnFile, true);
  const fee = ui.applyBooking(start.booking, { type: 'toggle', key: 'chargeLateCancelFee' });
  assert.equal(fee.locked, true);
  const hours = ui.applyBooking(start.booking, { type: 'number', key: 'cancelNoticeHours', value: '1.5' });
  assert.equal(hours.draft.cancelNoticeHours, 1.5);
  const bad = ui.applyBooking(start.booking, { type: 'number', key: 'cancelNoticeHours', value: '-1' });
  assert.equal(bad.draft.cancelNoticeHours, 0.2);
  const cutoff = ui.applyBooking(start.booking, { type: 'number', key: 'bookingCutoffHours', value: '1.5' });
  assert.equal(cutoff.draft.bookingCutoffHours, 0);
  const email = ui.applyBooking(start.booking, { type: 'toggle', key: 'reminderDayPrior' });
  assert.equal(email.draft.notifications.reminderDayPrior, true);
  assert.equal(email.draft.notifications.deliveryEnabled, false);
  assert.equal(email.draft.notifications.channel, 'email');
  const refund = ui.applyBooking(start.booking, { type: 'toggle', key: 'refundFeesOnCancel' });
  assert.equal(refund.locked, true);
  const portal = ui.applyMembership(start.membership, { type: 'toggle', key: 'removePayment', scope: 'portal' });
  assert.equal(portal.locked, true);
  assert.equal(portal.draft.portal.removePayment, false);
  const family = ui.applyMembership(start.membership, { type: 'toggle', key: 'signupFamily', scope: 'portal' });
  assert.equal(family.draft.portal.signupFamily, false);
  const age = ui.applyMembership(start.membership, { type: 'number', key: 'minorAge', value: '16' });
  assert.equal(age.draft.documents.minorAge, 16);
  const price = ui.applyMembership(start.membership, { type: 'toggle', key: 'autoAdjustFamilyPricing' });
  assert.equal(price.locked, true);
  assert.equal(price.draft.autoAdjustFamilyPricing, true);
  const deduct = ui.applyMembership(start.membership, { type: 'toggle', key: 'deductBookingsFromSessions' });
  assert.equal(deduct.draft.deductBookingsFromSessions, false);
  assert.equal(deduct.persisted, false);
  const reasons = ui.applyMembership(start.membership, { type: 'toggle', key: 'cancelReasons' });
  assert.equal(reasons.locked, true);
  assert.equal(reasons.draft.cancelReasons.length, 10);
});

test('class-template cancel cutoff and the write flags stay as they were', () => {
  const sql = readFileSync(join(root, '../migrations/025_class_scheduler.sql'), 'utf8');
  assert.match(sql, /cancel_cutoff_min integer not null default 120/);
  const scheduler = readFileSync(join(root, '../ui/class-scheduler.js'), 'utf8');
  assert.match(scheduler, /cancelCutoffMin == null \? 120/);
  const wrangler = readFileSync(join(root, '../worker/wrangler.jsonc'), 'utf8');
  for (const flag of [
    'ADMIN_SETTINGS_WRITE_ENABLED',
    'BOOKING_ENABLED',
    'BILLING_CHARGES_ENABLED',
    'CHECKIN_ENABLED',
    'DISCOUNTS_ENABLED',
    'MEMBERSHIP_LIFECYCLE_ENABLED',
    'AUTOMATION_DELIVERY_ENABLED',
  ]) {
    assert.match(wrangler, new RegExp('"' + flag + '": "0"'));
  }
  assert.equal(isAdminSettingsPath('GET', ['v1', 'admin', 'bookings', 'waunakee']), true);
  for (const kind of ['attendance', 'billing', 'leads', 'shop', 'email']) {
    assert.equal(isAdminSettingsPath('GET', ['v1', 'admin', kind, 'waunakee']), true);
    assert.equal(isAdminSettingsPath('PATCH', ['v1', 'admin', kind, 'waunakee']), true);
    assert.equal(isAdminSettingsPath('POST', ['v1', 'admin', kind, 'waunakee']), false);
  }
  const staff = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  const roster = readFileSync(join(root, '../ui/sample-roster.js'), 'utf8');
  assert.match(staff, /rosterPageSize/);
  assert.match(staff, /roster-lines-select/);
  assert.match(roster, /Lines per page/);
  for (const hash of ['settings-attendance', 'settings-billing', 'settings-leads', 'settings-absence', 'settings-shop', 'settings-email']) {
    assert.match(staff, new RegExp(hash));
  }
});

test('Waunakee attendance, billing, leads, shop, and email match the Dec 4 screen', () => {
  const policy = canonicalPolicy('waunakee');
  const attendance = policy.attendance;
  assert.equal(attendance.enableTracking, true);
  assert.equal(attendance.showRecentCheckins, true);
  assert.equal(attendance.nameSearch, true);
  assert.equal(attendance.checkoutDuration, false);
  assert.equal(attendance.logoutFrontDesk, false);
  assert.equal(attendance.managersUnscheduled, true);
  assert.equal(attendance.membersEditCode, true);
  assert.equal(attendance.codeDigits, 4);
  assert.equal(attendance.checkinSound, false);
  assert.equal(attendance.trackingWithoutSchedule, false);
  assert.equal(attendance.promotionOnCheckin, false);
  assert.equal(attendance.requireActiveMembership, true);
  assert.equal(attendance.rosterOnlyNeedsMembership, false);
  assert.equal(attendance.onlineCheckin, false);
  assert.equal(attendance.requireCardOnFile, false);
  assert.equal(attendance.requireCardOnFileEnabled, false);
  assert.equal(attendance.requireDocumentSignature, false);
  assert.equal(attendance.disableOverdue, 'No');
  assert.equal(attendance.requireBooking, false);
  assert.equal(attendance.otherGyms, false);
  assert.equal(attendance.failedCheckinEmail, true);
  assert.equal(attendance.showLeadsInSearch, true);
  assert.equal(attendance.frozenCheckin, false);
  assert.equal(attendance.onlyBeforeStart, false);
  assert.equal(attendance.firstPaymentRequired, false);
  assert.equal(attendance.multipleSessions, true);
  assert.equal(attendance.autoFirstSession, false);
  assert.equal(attendance.checkinWindow, 'Unlimited');
  assert.equal(attendance.checkinAfterStart, 'Always');
  assert.equal(attendance.unconfirmedSignups, false);
  assert.equal(attendance.showWaiver, false);
  assert.equal(attendance.checkinMethod, 'Barcode');
  assert.equal(attendance.showMembershipOnCard, false);
  assert.equal(attendance.deliveryEnabled, false);
  assert.equal(attendance.sent, false);

  const billing = policy.billing;
  assert.equal(billing.controlsEnabled, false);
  assert.equal(billing.retryFailedPayments, true);
  assert.deepEqual(billing.retrySchedule.map(row => row.afterDays), [1, 4, 7]);
  assert.deepEqual(billing.retrySchedule.map(row => row.type), ['Auto Payments', 'Auto Payments', 'Auto Payments']);
  assert.equal(billing.lateFeeGraceDays, 5);
  assert.equal(billing.showInvoiceNumber, false);
  assert.equal(billing.cardFeePercent, 2.9);
  assert.equal(billing.bankDebitFeePercent, 0.8);
  assert.equal(billing.emailInvoicesByDefault, false);
  assert.equal(billing.receiptEmails, true);
  assert.equal(billing.failedOverdueEmails, true);
  assert.equal(billing.scheduledPaymentReminders, false);
  assert.equal(billing.autopayTime, '6:00am');
  assert.equal(billing.manualInvoiceTime, '6:00am');
  assert.equal(billing.markManualPaidOnDue, false);
  assert.equal(billing.defaultPaymentDay, false);
  assert.equal(billing.discountsOnProrated, true);
  assert.equal(billing.dailyPaymentReport, true);
  assert.equal((billing as { taxRate?: unknown }).taxRate, undefined);
  assert.equal(billing.charged, false);

  const leads = policy.leads;
  assert.deepEqual(leads.sources.map(row => row.label), [
    'Search engine (Google, Bing, etc)',
    'Google Maps search',
    'Referral',
    'Social Media',
    'Online communities / forums',
    'Online advertisement',
    'Offline advertisement',
    'Noticed the physical location',
    'Website',
    'Event',
    'School',
    'Other',
    'Milo Chat',
    'Ad - Meta',
    'Ad - Google',
    'Mailer QR',
    'Walk-in / Phone',
    'Birthday Party Guest',
  ]);
  assert.equal(leads.requireSource, false);
  assert.deepEqual(leads.statuses, ['Contact Later', 'Cold']);
  assert.equal(leads.customField.label, 'Which program would you like to learn more about?');
  assert.equal(leads.customField.fieldType, 'Dropdown');
  assert.equal(leads.customField.optionCount, 5);
  assert.equal(leads.customField.optionsCaptured, false);
  assert.equal(leads.customField.useFor, 'Leads');
  assert.equal((leads.customField as { options?: unknown }).options, undefined);
  assert.equal((leads as { referralReward?: unknown }).referralReward, undefined);

  const shop = policy.shop;
  assert.equal(shop.lowInventoryEmail, true);
  assert.equal(shop.lowInventoryThreshold, 2);
  assert.equal(shop.showProductImages, true);
  assert.equal(shop.openCartPopup, true);
  assert.equal(shop.onlineShopActive, true);
  assert.equal(shop.pickup, true);
  assert.equal(shop.shipping, false);
  assert.equal(shop.internationalOrders, false);
  assert.equal(shop.saleEmail, true);
  assert.equal(shop.deliveryEnabled, false);
  assert.equal((shop as { phone?: unknown }).phone, undefined);

  const email = policy.email;
  assert.equal(email.sendingActive, true);
  assert.equal(email.deliveryEnabled, false);
  assert.equal(email.directReplies, true);
  assert.equal(email.trackOpens, false);
  assert.equal(email.bccAddress, '');
  assert.equal(email.automationCopies, false);
  assert.equal(email.memberNotificationTime, '9:00am');
  assert.equal(email.bookingNotificationTime, '8:00am');
  assert.equal(email.billingNotificationTime, '8:00am');
  assert.equal(email.welcomeEmail, true);
  assert.equal(email.birthdayNotices, true);
  assert.equal(email.birthdayAudience, 'Active members');
  assert.equal(email.expiryWeekPrior, true);
  assert.equal(email.expirationNotification, true);
  assert.equal(email.design.header, 'Dark Header');
  assert.equal(email.design.nameAndLogo, 'Show both');
  assert.equal(email.design.alignment, 'Center aligned');
  assert.equal((email as { bookingConfirmation?: unknown }).bookingConfirmation, undefined);
  assert.equal((email as { confirmationAudience?: unknown }).confirmationAudience, undefined);
});

test('the new settings pages show Waunakee values and leave billing and documents unduplicated', () => {
  const schools = GYM_LOCATION_IDS.map(id => ({ id, name: canonicalPolicy(id).booking.schoolName }));
  const attendance = ui.attendanceHtml({ locationId: 'waunakee', schools, writeEnabled: false });
  const billing = ui.billingHtml({ locationId: 'waunakee', schools, writeEnabled: false });
  const leads = ui.leadsHtml({ locationId: 'waunakee', schools, writeEnabled: false });
  const absence = ui.absenceHtml({ locationId: 'waunakee', schools, writeEnabled: false });
  const shop = ui.shopHtml({ locationId: 'waunakee', schools, writeEnabled: false });
  const email = ui.emailHtml({ locationId: 'waunakee', schools, writeEnabled: false });

  assert.match(attendance, /data-panel="attendance"/);
  assert.match(attendance, /Enable Attendance Tracking/);
  assert.match(attendance, /Show recent check-ins/);
  assert.match(attendance, /Allow check-in with name search/);
  assert.match(attendance, /exact visit duration/);
  assert.match(attendance, /log-out from front-desk mode/);
  assert.match(attendance, /unscheduled sessions/);
  const codeAt = attendance.indexOf('Allow members to edit their check-in code');
  assert.match(attendance.slice(codeAt, codeAt + 500), />ON</);
  assert.match(attendance, /value="4"/);
  const soundAt = attendance.indexOf('Check-in notification sound');
  assert.match(attendance.slice(soundAt, soundAt + 400), />OFF</);
  assert.match(attendance, /no schedule\/classes/);
  assert.match(attendance, /promotion progress/);
  assert.match(attendance, /Require Active Membership/);
  assert.match(attendance, /can no longer check in/);
  assert.match(attendance, /online account/);
  assert.match(attendance, /Require Card-on-file/);
  assert.match(attendance, /Billing phase/);
  assert.match(attendance, /Require Document Signature/);
  assert.match(attendance, /Disable check-in for overdue payments/);
  assert.match(attendance, />No</);
  assert.match(attendance, /bookable sessions/);
  assert.match(attendance, /other account gyms/);
  assert.match(attendance, /failed check-ins/);
  assert.match(attendance, /Nothing is sent/);
  assert.match(attendance, /Show leads in check-in name search/);
  assert.match(attendance, /frozen members/);
  assert.match(attendance, /before session starts/);
  assert.match(attendance, /First membership payment required/);
  assert.match(attendance, /multiple sessions at once/);
  assert.match(attendance, /first available session/);
  assert.match(attendance, /Unlimited/);
  assert.match(attendance, /Always/);
  assert.match(attendance, /unconfirmed website sign-ups/);
  assert.match(attendance, /Show check-in waiver/);
  assert.match(attendance, /Barcode/);
  assert.match(attendance, /Show current membership on card/);
  assert.equal(attendance.toLowerCase().includes(linkScheme(['t', 'e', 'l'])), false);
  assert.equal(attendance.toLowerCase().includes(linkScheme(['s', 'm', 's'])), false);

  assert.match(billing, /data-panel="billing"/);
  assert.match(billing, /Billing phase/);
  assert.match(billing, /Retry failed payments/);
  assert.match(billing, /Auto Payments/);
  assert.match(billing, /after 1 day/);
  assert.match(billing, /after 4 days/);
  assert.match(billing, /after 7 days/);
  assert.match(billing, /value="5"/);
  assert.match(billing, /value="2\.90"/);
  assert.match(billing, /value="0\.80"/);
  assert.match(billing, /Show Invoice number/);
  assert.match(billing, /Send Email invoices by default/);
  assert.match(billing, /Receipt Emails/);
  assert.match(billing, /Failed\/overdue payments Emails/);
  assert.match(billing, /Scheduled Payment Reminders/);
  assert.match(billing, /6:00am/);
  assert.match(billing, /mark manual payments as paid/);
  assert.match(billing, /default Payment Day/);
  assert.match(billing, /prorated payments/);
  assert.match(billing, /daily payment report/);
  assert.match(billing, /day 0, \+3, \+7, and \+14/);
  assert.match(billing, /Retail sales are taxable/);
  assert.match(billing, /tuition is not/);
  assert.equal(billing.includes('5.5'), false);
  assert.equal(billing.includes('5.500'), false);
  assert.equal(/processor/i.test(billing), false);
  const billingSwitches = billing.match(/class="gd-switch[^"]*"/g) || [];
  assert.ok(billingSwitches.length >= 8);
  assert.equal(billing.includes('data-act="gd-toggle"'), false);
  assert.equal(billing.toLowerCase().includes(linkScheme(['s', 'm', 's'])), false);

  assert.match(leads, /data-panel="leads"/);
  for (const label of canonicalPolicy('waunakee').leads.sources.map(row => row.label)) {
    assert.ok(leads.includes(label), label);
  }
  const searchAt = leads.indexOf('Search engine (Google, Bing, etc)');
  const partyAt = leads.indexOf('Birthday Party Guest');
  assert.ok(searchAt > 0 && partyAt > searchAt);
  assert.match(leads, /Require a source on leads/);
  const sourceAt = leads.indexOf('Require a source on leads');
  assert.match(leads.slice(sourceAt, sourceAt + 400), />OFF</);
  assert.match(leads, /Contact Later/);
  assert.match(leads, /Cold/);
  assert.match(leads, /Which program would you like to learn more about\?/);
  assert.match(leads, /Dropdown/);
  assert.match(leads, /5 options/);
  assert.match(leads, /does not list them/);
  assert.match(leads, /own referral reward/);
  assert.equal(leads.includes('150'), false);
  assert.equal(leads.includes('Option 1'), false);

  assert.match(absence, /data-panel="absence"/);
  assert.match(absence, /2 Weeks absence/);
  assert.match(absence, /lives on the Membership tab/);
  assert.match(absence, /Require Guardian Signature for minors \(YES\)/);
  assert.match(absence, /Minor age 18/);
  assert.match(absence, /both minor and guardian signatures \(NO\)/);
  assert.match(absence, /Email membership contracts for signature \(YES, not sent\)/);
  assert.equal(absence.includes('data-key="guardianForMinors"'), false);
  assert.equal(absence.includes('data-key="minorAge"'), false);
  assert.equal(absence.includes('data-act="gd-toggle"'), false);
  assert.match(absence, /data-tab="membership"/);

  assert.match(shop, /data-panel="shop"/);
  assert.match(shop, /inventory falls below/);
  const lowAt = shop.indexOf('inventory falls below');
  assert.match(shop.slice(lowAt, lowAt + 900), />ON</);
  assert.match(shop, /value="2"/);
  assert.match(shop, /Show product images/);
  assert.match(shop, /Open cart popup/);
  assert.match(shop, /Online Shop Active/);
  assert.match(shop, /In-person pickup/);
  assert.match(shop, /aria-pressed="true"/);
  assert.match(shop, /Shipping/);
  assert.match(shop, /aria-pressed="false"/);
  assert.match(shop, /Accept international orders/);
  const intlAt = shop.indexOf('Accept international orders');
  assert.match(shop.slice(intlAt, intlAt + 400), />OFF</);
  assert.match(shop, /sale is completed/);
  assert.equal(/phone/i.test(shop), false);
  assert.equal(shop.toLowerCase().includes(linkScheme(['t', 'e', 'l'])), false);

  assert.match(email, /data-panel="email"/);
  assert.match(email, /Email Sending Active/);
  assert.match(email, /Delivery stays off/);
  assert.match(email, /Direct replies to member \/ lead profile/);
  assert.match(email, /Track Email Opens/);
  assert.match(email, /aria-label="BCC address"/);
  assert.match(email, /placeholder="None"/);
  assert.match(email, /emails sent via automations/);
  assert.match(email, /9:00am/);
  assert.match(email, /8:00am/);
  assert.match(email, /Send Welcome Email to new signups/);
  assert.match(email, /On Membership/);
  assert.match(email, /Active members/);
  assert.match(email, /1 week prior/);
  assert.match(email, /Membership expiration notification/);
  assert.match(email, /To members only/);
  assert.equal(email.includes('Send a booking confirmation'), false);
  assert.equal(email.includes('data-key="bookingConfirmation"'), false);
  assert.match(email, /Dark Header/);
  assert.match(email, /Show both/);
  assert.match(email, /Center aligned/);
  assert.match(email, /LVLUP Martial Arts - Waunakee/);
  assert.match(email, /Email content would be here/);
  assert.equal(email.toLowerCase().includes(linkScheme(['s', 'm', 's'])), false);
  assert.equal(email.includes('Leadership'), false);
});

test('preview edits on the new tabs stay local, and billing cannot change', () => {
  const start = ui.canonical('waunakee');
  const sound = ui.applyAttendance(start.attendance, { type: 'toggle', key: 'checkinSound' });
  assert.equal(sound.locked, false);
  assert.equal(sound.draft.checkinSound, true);
  assert.equal(sound.draft.deliveryEnabled, false);
  assert.equal(sound.sent, false);
  assert.equal(start.attendance.checkinSound, false);
  const card = ui.applyAttendance(start.attendance, { type: 'toggle', key: 'requireCardOnFile' });
  assert.equal(card.locked, true);
  assert.equal(card.draft.requireCardOnFile, false);
  const digits = ui.applyAttendance(start.attendance, { type: 'number', key: 'codeDigits', value: '6' });
  assert.equal(digits.draft.codeDigits, 6);
  const badDigits = ui.applyAttendance(start.attendance, { type: 'number', key: 'codeDigits', value: '0' });
  assert.equal(badDigits.draft.codeDigits, 4);

  const bill = ui.applyBilling(start.billing, { type: 'toggle', key: 'retryFailedPayments' });
  assert.equal(bill.locked, true);
  assert.equal(bill.draft.retryFailedPayments, true);
  assert.equal(bill.draft.controlsEnabled, false);

  const source = ui.applyLeads(start.leads, { type: 'toggle', key: 'requireSource' });
  assert.equal(source.draft.requireSource, true);
  assert.equal(source.persisted, false);
  const list = ui.applyLeads(start.leads, { type: 'toggle', key: 'sources' });
  assert.equal(list.locked, true);
  assert.equal(list.draft.sources.length, 18);

  const stock = ui.applyShop(start.shop, { type: 'number', key: 'lowInventoryThreshold', value: '5' });
  assert.equal(stock.draft.lowInventoryThreshold, 5);
  assert.equal(stock.draft.deliveryEnabled, false);
  const ship = ui.applyShop(start.shop, { type: 'toggle', key: 'shipping' });
  assert.equal(ship.draft.shipping, true);
  assert.equal(start.shop.shipping, false);

  const track = ui.applyEmail(start.email, { type: 'toggle', key: 'trackOpens' });
  assert.equal(track.draft.trackOpens, true);
  assert.equal(track.draft.deliveryEnabled, false);
  assert.equal(track.draft.sent, false);
  const welcome = ui.applyEmail(start.email, { type: 'toggle', key: 'welcomeEmail' });
  assert.equal(welcome.locked, true);
  assert.equal(welcome.draft.welcomeEmail, true);
  const confirm = ui.applyEmail(start.email, { type: 'toggle', key: 'bookingConfirmation' });
  assert.equal(confirm.locked, true);
});

test('gated policy reads and patches for the new tabs never touch the database', async () => {
  const db = sqlPool();
  assert.throws(() => listAttendanceSettings(STAFF, 'waunakee', OFF), (err: any) => err instanceof CrmError && err.status === 403);
  const attendance = listAttendanceSettings(ADMIN, 'waunakee', OFF);
  assert.equal((attendance.body as any).settings.codeDigits, 4);
  assert.equal((attendance.body as any).persisted, false);
  assert.equal((attendance.body as any).charged, false);
  const billing = listBillingSettings(ADMIN, 'eastmad', ON);
  assert.equal((billing.body as any).settings.schoolName, 'East Madison');
  assert.equal((billing.body as any).settings.controlsEnabled, false);
  assert.equal((billing.body as any).writeEnabled, true);
  assert.equal((billing.body as any).persisted, false);

  const off = await handleAdminSettings({
    method: 'PATCH',
    parts: ['v1', 'admin', 'billing', 'waunakee'],
    actor: ADMIN,
    body: { retryFailedPayments: false, taxRate: 5.5 },
    pool: db.pool as any,
    env: OFF,
  });
  assert.equal(off.status, 503);
  assert.equal((listBillingSettings(ADMIN, 'waunakee', OFF).body as any).settings.retryFailedPayments, true);

  const echoed = updateAttendanceSettings(ADMIN, 'verona', { nameSearch: false, codeDigits: 6 }, ON);
  assert.equal((echoed.body as any).settings.nameSearch, false);
  assert.equal((echoed.body as any).settings.codeDigits, 6);
  assert.equal((echoed.body as any).settings.deliveryEnabled, false);
  assert.equal((echoed.body as any).persisted, false);
  assert.equal((echoed.body as any).sent, false);
  assert.equal((listAttendanceSettings(ADMIN, 'verona', ON).body as any).settings.nameSearch, true);
  assert.equal((listAttendanceSettings(ADMIN, 'verona', ON).body as any).settings.codeDigits, 4);

  assert.throws(
    () => updateBillingSettings(ADMIN, 'waunakee', { retryFailedPayments: false }, ON),
    (err: any) => err instanceof CrmError && err.code === 'billing_phase',
  );
  assert.throws(
    () => updateBillingSettings(ADMIN, 'waunakee', { taxRate: 5.5 }, ON),
    (err: any) => err instanceof CrmError && err.code === 'billing_phase',
  );
  assert.throws(
    () => updateAttendanceSettings(ADMIN, 'waunakee', { requireCardOnFile: true }, ON),
    (err: any) => err instanceof CrmError && err.code === 'billing_phase',
  );
  assert.throws(
    () => updateLeadSettings(ADMIN, 'waunakee', { sources: [] }, ON),
    (err: any) => err instanceof CrmError && err.code === 'not_in_phase',
  );
  assert.throws(
    () => updateLeadSettings(ADMIN, 'waunakee', { referralReward: 150 }, ON),
    (err: any) => err instanceof CrmError && err.code === 'not_in_phase',
  );
  const lead = updateLeadSettings(ADMIN, 'deforest', { requireSource: true }, ON);
  assert.equal((lead.body as any).settings.requireSource, true);
  assert.equal((lead.body as any).persisted, false);
  assert.equal((listLeadSettings(ADMIN, 'deforest', ON).body as any).settings.requireSource, false);

  assert.throws(
    () => updateShopSettings(ADMIN, 'waunakee', { phone: '555' }, ON),
    (err: any) => err instanceof CrmError && err.code === 'bad_field',
  );
  const shop = updateShopSettings(ADMIN, 'waunakee', { shipping: true, lowInventoryThreshold: 3 }, ON);
  assert.equal((shop.body as any).settings.shipping, true);
  assert.equal((shop.body as any).settings.lowInventoryThreshold, 3);
  assert.equal((shop.body as any).settings.deliveryEnabled, false);
  assert.equal((listShopSettings(ADMIN, 'waunakee', ON).body as any).settings.shipping, false);

  assert.throws(
    () => updateEmailSettings(ADMIN, 'waunakee', { bookingConfirmation: false }, ON),
    (err: any) => err instanceof CrmError && err.code === 'not_in_phase',
  );
  assert.throws(
    () => updateEmailSettings(ADMIN, 'waunakee', { welcomeEmail: false }, ON),
    (err: any) => err instanceof CrmError && err.code === 'not_in_phase',
  );
  const email = updateEmailSettings(ADMIN, 'waunakee', { trackOpens: true, sendingActive: false }, ON);
  assert.equal((email.body as any).settings.trackOpens, true);
  assert.equal((email.body as any).settings.sendingActive, false);
  assert.equal((email.body as any).settings.deliveryEnabled, false);
  assert.equal((email.body as any).sent, false);
  assert.equal((listEmailSettings(ADMIN, 'waunakee', ON).body as any).settings.trackOpens, false);
  assert.equal((listEmailSettings(ADMIN, 'waunakee', ON).body as any).settings.sendingActive, true);
  assert.deepEqual(db.seen, []);
});
