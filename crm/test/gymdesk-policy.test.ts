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
  assert.equal(booking.notifications.channel, 'email');
  assert.equal(booking.notifications.bookingConfirmation, true);
  assert.equal(booking.notifications.classReminder, true);
  assert.equal(booking.notifications.deliveryEnabled, false);
  assert.equal(booking.unconfirmedRow.confirmed, false);
  assert.equal(booking.unconfirmedRow.fragment, 'active membership) can no longer self-book.');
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
});

test('sample policy has no phone, sms, or live identifiers', () => {
  const raw = JSON.stringify(GYM_LOCATION_IDS.map(id => canonicalPolicy(id)));
  assert.equal(/tel:|sms:|mailto:/i.test(raw), false);
  assert.equal(raw.includes('@'), false);
  assert.equal(/\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/.test(raw), false);
  assert.equal(raw.includes('Leadership'), false);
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
    body: { cancelNoticeHours: 9, sms: true, charged: true },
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
    classReminder: false,
  }, ON);
  assert.equal(echoed.status, 200);
  const settings = (echoed.body as any).settings;
  assert.equal(settings.allowMemberCancel, false);
  assert.equal(settings.cancelNoticeHours, 1.5);
  assert.equal(settings.bookingCutoffHours, 2);
  assert.equal(settings.limitFutureBooking, true);
  assert.equal(settings.notifications.classReminder, false);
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
    () => updateBookingSettings(ADMIN, 'waunakee', { applyNoticeToPaidOnly: true }, ON),
    (err: any) => err instanceof CrmError && err.code === 'not_in_phase',
  );
  assert.throws(
    () => updateBookingSettings(ADMIN, 'waunakee', { sms: true }, ON),
    (err: any) => err instanceof CrmError && err.code === 'bad_field',
  );
  assert.throws(
    () => updateBookingSettings(ADMIN, 'waunakee', { note: 'call tel:+15555550123' }, ON),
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
  assert.match(bookings, /Label still being confirmed/);
  assert.match(bookings, /active membership\) can no longer self-book\./);
  assert.match(bookings, /value="0\.2"/);
  assert.match(bookings, /120 minutes/);
  assert.match(bookings, /Disable member bookings for overdue payments/);
  assert.match(bookings, /Require card-on-file for member bookings/);
  assert.match(bookings, /Allow members to cancel bookings/);
  assert.match(bookings, /Limit future booking period/);
  assert.match(bookings, /Booking cutoff/);
  assert.match(bookings, /Allow bookings after session start time/);
  assert.match(bookings, /Charge a late-cancel fee/);
  assert.match(bookings, /Booking confirmation/);
  assert.match(bookings, /Class reminder/);
  assert.match(bookings, /Email only/);
  assert.match(bookings, /not in this phase/);
  assert.match(bookings, /disabled title="Enable writes to save/);
  assert.equal(bookings.includes('Apply notice period'), false);
  assert.equal(/tel:|sms:/i.test(bookings), false);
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
  assert.equal(membership.includes('Leadership'), false);
  assert.equal(/tel:|sms:/i.test(membership), false);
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
  const email = ui.applyBooking(start.booking, { type: 'email', key: 'classReminder' });
  assert.equal(email.draft.notifications.classReminder, false);
  assert.equal(email.draft.notifications.deliveryEnabled, false);
  assert.equal(email.draft.notifications.channel, 'email');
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
