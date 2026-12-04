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
  listBookingSettings,
  listMembershipSettings,
  updateBookingSettings,
  updateMembershipSettings,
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
  assert.equal((stored.body as any).settings.bookingCutoffHours, 0);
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
  assert.match(bookings, /disabled title="Enable writes to save/);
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
  const staff = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  const roster = readFileSync(join(root, '../ui/sample-roster.js'), 'utf8');
  assert.match(staff, /rosterPageSize/);
  assert.match(staff, /roster-lines-select/);
  assert.match(roster, /Lines per page/);
});
