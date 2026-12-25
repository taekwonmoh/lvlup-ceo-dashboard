/**
 * Per-school GymDesk booking windows. Pure enforcement plus source checks for
 * the member portal and Settings -> Bookings. Synthetic ids only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { CrmError } from '../src/errors.ts';
import {
  SCHOOL_BOOKING_DEFAULTS,
  assertBookingWindow,
  assertCancelWindow,
  effectiveCancelNoticeHours,
  mergeBookingSettings,
  schoolBookingDefaults,
} from '../src/booking-settings.ts';
import type { Actor } from '../src/auth.ts';

const root = dirname(fileURLToPath(import.meta.url));
const family: Actor = {
  role: 'guardian', email: 'parent@example.test', locationIds: [], familyIds: ['fam'],
  memberId: null, canFinance: false, exp: 9999999999,
};
const staff: Actor = {
  role: 'staff', email: 'lead@example.test', locationIds: ['waunakee'], familyIds: [],
  memberId: null, canFinance: false, exp: 9999999999,
};

function hoursFrom(now: Date, hours: number): Date {
  return new Date(now.getTime() + hours * 60 * 60 * 1000);
}

test('Dec 22 GymDesk parity defaults cover all six schools', () => {
  assert.equal(SCHOOL_BOOKING_DEFAULTS.waunakee.allowBookAfterStart, false);
  assert.equal(SCHOOL_BOOKING_DEFAULTS.waunakee.bookingCutoffHours, 0);
  assert.equal(SCHOOL_BOOKING_DEFAULTS.waunakee.cancelNoticeHours, 0.2);
  assert.equal(SCHOOL_BOOKING_DEFAULTS.waunakee.daysInAdvance, 14);
  assert.equal(SCHOOL_BOOKING_DEFAULTS.verona.bookingCutoffHours, null);
  assert.equal(SCHOOL_BOOKING_DEFAULTS.verona.allowBookAfterStart, true);
  assert.equal(SCHOOL_BOOKING_DEFAULTS.verona.disableOverdueBookings, true);
  assert.equal(SCHOOL_BOOKING_DEFAULTS.eastmad.membersSeeWhoBooked, false);
  assert.equal(SCHOOL_BOOKING_DEFAULTS.deforest.bookingCutoffHours, null);
  assert.equal(SCHOOL_BOOKING_DEFAULTS.goninjaW.allowMemberCancel, false);
  assert.equal(SCHOOL_BOOKING_DEFAULTS.goninjaW.cancelNoticeUnit, 'days');
  assert.equal(SCHOOL_BOOKING_DEFAULTS.goninjaW.cancelNoticeValue, 3);
  assert.equal(SCHOOL_BOOKING_DEFAULTS.goninjaW.daysInAdvance, null);
  assert.equal(SCHOOL_BOOKING_DEFAULTS.goninjaW.allowRecurringBookings, true);
  assert.equal(SCHOOL_BOOKING_DEFAULTS.goninjaV.requireCardOnFile, false);
  assert.equal(SCHOOL_BOOKING_DEFAULTS.goninjaV.showBookingCountPublic, false);
});

test('saved booking settings merge over the school defaults, including days in advance', () => {
  const merged = mergeBookingSettings('waunakee', {
    limitFutureBooking: true,
    daysInAdvance: 7,
    cancelNoticeUnit: 'hours',
    cancelNoticeValue: 0.2,
    bookingCutoffHours: 0,
  });
  assert.equal(merged.limitFutureBooking, true);
  assert.equal(merged.daysInAdvance, 7);
  assert.equal(merged.cancelNoticeHours, 0.2);
  const ninja = mergeBookingSettings('goninjaW', {
    cancelNoticeUnit: 'days',
    cancelNoticeValue: 3,
    allowMemberCancel: false,
  });
  assert.equal(ninja.cancelNoticeHours, 72);
  assert.equal(ninja.cancelNoticeUnit, 'days');
  assert.equal(ninja.cancelNoticeValue, 3);
});

test('advance limit, cutoff, and allow-after-start reject a family booking', () => {
  const now = new Date('2026-12-22T18:00:00.000Z');
  const limited = { ...schoolBookingDefaults('waunakee'), limitFutureBooking: true, daysInAdvance: 7 };
  assert.throws(
    () => assertBookingWindow(limited, { startsAt: hoursFrom(now, 10 * 24) }, now, family),
    (err: unknown) => err instanceof CrmError && err.code === 'booking_too_far',
  );
  assert.doesNotThrow(() => assertBookingWindow(limited, { startsAt: hoursFrom(now, 24) }, now, family));

  const cutoff = { ...schoolBookingDefaults('waunakee'), bookingCutoffHours: 2 };
  assert.throws(
    () => assertBookingWindow(cutoff, { startsAt: hoursFrom(now, 1) }, now, family),
    (err: unknown) => err instanceof CrmError && err.code === 'booking_cutoff',
  );

  const closed = schoolBookingDefaults('waunakee');
  assert.throws(
    () => assertBookingWindow(closed, { startsAt: hoursFrom(now, -0.1) }, now, family),
    (err: unknown) => err instanceof CrmError && err.code === 'booking_closed',
  );
  const openAfter = schoolBookingDefaults('verona');
  assert.doesNotThrow(() => assertBookingWindow(openAfter, { startsAt: hoursFrom(now, -0.1) }, now, family));
});

test('member cancel toggle and notice window, including the 120-minute template default', () => {
  const now = new Date('2026-12-22T18:00:00.000Z');
  const lvlup = schoolBookingDefaults('waunakee');
  assert.equal(effectiveCancelNoticeHours(lvlup, { startsAt: hoursFrom(now, 2), cancelCutoffMin: 120 }), 0.2);
  assert.equal(effectiveCancelNoticeHours(lvlup, { startsAt: hoursFrom(now, 2), cancelCutoffMin: 30 }), 0.5);

  assert.throws(
    () => assertCancelWindow(lvlup, { startsAt: hoursFrom(now, 0.1), cancelCutoffMin: 120 }, now, family),
    (err: unknown) => err instanceof CrmError && err.code === 'cancel_notice',
  );
  assert.doesNotThrow(() => assertCancelWindow(lvlup, { startsAt: hoursFrom(now, 1), cancelCutoffMin: 120 }, now, family));

  const ninja = schoolBookingDefaults('goninjaW');
  assert.throws(
    () => assertCancelWindow(ninja, { startsAt: hoursFrom(now, 48) }, now, family),
    (err: unknown) => err instanceof CrmError && err.code === 'member_cancel_disabled',
  );
  assert.doesNotThrow(() => assertCancelWindow(ninja, { startsAt: hoursFrom(now, 1) }, now, staff));
});

test('member portal loads live reservations and books with real session ids', () => {
  const js = readFileSync(join(root, '../ui/member.js'), 'utf8');
  assert.match(js, /\/v1\/family\/reservations/);
  assert.match(js, /\/v1\/family\/schedule/);
  assert.match(js, /\/v1\/family\/events/);
  assert.match(js, /\/v1\/class-bookings/);
  assert.match(js, /\/v1\/class-bookings\/' \+ encodeURIComponent\(mine\.bookingId\) \+ '\/cancel/);
  assert.match(js, /charges are off/);
  assert.match(js, /Nothing was saved/);
});

test('the preview studio shows days in advance; the live desk uses the Settings desk', () => {
  const staffJs = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  assert.match(staffJs, /if \(settingsDesk\(\)\) return settingsDesk\(\)\.page\(settingsCtx\(\)\);/);
  const uiSrc = readFileSync(join(root, '../ui/gymdesk-settings.js'), 'utf8');
  const sandbox: { CrmGymdeskSettings?: any } = {};
  vm.runInNewContext(uiSrc, sandbox);
  const html = sandbox.CrmGymdeskSettings.bookingsHtml({ locationId: 'waunakee', writeEnabled: true });
  assert.match(html, /Days in advance/);
  assert.match(html, /data-key="daysInAdvance"/);
  assert.match(html, /data-act="gd-save"/);
  const preview = sandbox.CrmGymdeskSettings.bookingsHtml({ locationId: 'waunakee', writeEnabled: false });
  assert.match(preview, /disabled title="Connect live data to save/);
  const ninja = sandbox.CrmGymdeskSettings.bookingSettings('goninjaW');
  assert.equal(ninja.cancelNoticeUnit, 'days');
  assert.equal(ninja.cancelNoticeValue, 3);
  const edited = sandbox.CrmGymdeskSettings.applyBooking(ninja, { type: 'number', key: 'daysInAdvance', value: '10' });
  assert.equal(edited.draft.daysInAdvance, 10);
});

test('migration 155 seeds all six schools and stays idempotent', () => {
  const sql = readFileSync(join(root, '../migrations/155_booking_settings_gymdesk_parity.sql'), 'utf8');
  for (const id of ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV']) {
    assert.match(sql, new RegExp(`'${id}'`));
  }
  assert.match(sql, /on conflict \(location_id\) do update/);
  assert.match(sql, /enable row level security/);
  assert.match(sql, /crm_owner/);
  assert.equal(sql.toLowerCase().includes('drop table'), false);
});
