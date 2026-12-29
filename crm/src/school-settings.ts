/**
 * The Settings area. One read for a school, one partial save per section.
 *
 *   GET   /v1/settings/:locationId
 *   PATCH /v1/settings/:locationId/:section   { version, changes }
 *   GET   /v1/settings/:locationId/history
 *   POST  /v1/settings/:locationId/plans      a new membership
 *   PATCH /v1/settings/:locationId/plans/:id  { version, changes }
 *   POST  /v1/settings/:locationId/placements which membership a student is in (membership-placement.ts)
 *
 * Every value shown is the one the CRM obeys now. A section that was never saved
 * keeps today's behaviour, and the first save stores all of its values. The version
 * is a fingerprint of those values, checked under a lock on the school's row, so a
 * save from an old screen is refused instead of undoing somebody else's change.
 */
import { createHash } from 'node:crypto';
import { canSeeMoney, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { hasOwnMerchantLogin, merchantCredentials } from './authorize.ts';
import { merchantAccountKey } from './billing.ts';
import { CARD_FEE_MAX_BPS, processingFeeCents } from './billing-wave2.ts';
import {
  importedBookingSettings, loadSchoolBookingSettings, savedBookingOf, type SavedBooking,
} from './booking-settings.ts';
import { findCardPayload } from './card-guard.ts';
import { loadBillingConfig, loadSchoolBilling, merchantAccountId } from './billing-plan.ts';
import { schoolsCharging } from './billing-next-run.ts';
import { prepaidTwelveMonthCents } from './conversion-enroll.ts';
import { type RecurringBillingEnv } from './daily-recurring-billing.ts';
import { asDay, chicagoToday } from './dates.ts';
import { checkinEnabled, type DoorCheckinEnv } from './door-checkin.ts';
import { CrmError } from './errors.ts';
import { eventPaymentsOn, saveEventPayments } from './event-orders.ts';
import { isGoNinja } from './go-ninja.ts';
import { introMonths, introSetting } from './intro-credit.ts';
import { placementView, savePlacement } from './membership-placement.ts';
import type { Queryable } from './payment-link.ts';
import { inGroups, TUITION_INTERVALS } from './plan-offers.ts';
import { loadMerchantFee } from './pos-method.ts';
import { newCardOn, saveNewCardOn } from './pos-new-card.ts';
import { assertUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { reviewLinkInForce, saveReviewLink } from './review-link.ts';
import { noticePolicyFromEnv, type HoldCancelEnv } from './scheduled-cancel.ts';
import {
  FAMILY_HOLD_DEFAULTS, recordSettingsChange, savedSettings, settingsDiff, type SavedSection,
} from './school-settings-read.ts';
import { emailFromForSchool, emailReplyToForSchool, familyContactEmail, smsIdentityForSchool } from './school-senders.ts';
import { assertSettingsAccess, isOwnerActor } from './staff-access.ts';
import { loadAcceptPublicConfig } from './staff-payment-vault.ts';
import { readSalesTaxSettings, shopTaxMilli } from './tax.ts';
import { transactionalChannelOn } from './transactional.ts';

type Result = { status: number; body: Record<string, unknown> };
type Values = Record<string, unknown>;
type Env = RecurringBillingEnv & HoldCancelEnv;

export type SettingsSection = SavedSection | 'info' | 'payments' | 'checkin' | 'messages';
const SECTIONS: readonly SettingsSection[] = ['info', 'booking', 'payments', 'memberships', 'checkin', 'messages'];

/** Highest fee a school may pass on. */
export const FEE_LIMITS = { cardBps: CARD_FEE_MAX_BPS, cardFixedCents: 50, bankBps: 150, bankFixedCents: 100 } as const;

const PLAN_PROGRAMS: Record<string, string> = {
  taekwondo: 'Taekwondo',
  mini_tigers: 'Mini Tigers',
  tigers: 'Tigers',
  leadership: 'ADP',
  goninja: 'Go Ninja',
};
const PLAN_INTERVALS = TUITION_INTERVALS;

// ---------------------------------------------------------------------------
// Field checks. Every key a section accepts is listed here; anything else is refused.
// ---------------------------------------------------------------------------

type Check = (value: unknown) => unknown;

function bad(message: string): never {
  throw new CrmError(400, 'bad_setting', message);
}

const flag = (label: string): Check => value => typeof value === 'boolean' ? value : bad(`${label} must be on or off.`);

const whole = (label: string, min: number, max: number): Check => value =>
  Number.isInteger(value) && (value as number) >= min && (value as number) <= max
    ? value
    : bad(`${label} must be a whole number from ${min} to ${max}.`);

/** Saved in thousandths or hundredths of a percent, typed and answered as a percent. */
const percent = (label: string, most: number, perPercent: number): Check => value =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= most
    ? value
    : bad(`${label} can be 0% to ${most / perPercent}%.`);

const cents = (label: string, most: number): Check => value =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= most
    ? value
    : bad(`${label} can be $0.00 to $${(most / 100).toFixed(2)}.`);

const orNone = (check: Check): Check => value => value === null ? null : check(value);

const text = (label: string, max: number): Check => value => {
  const cleaned = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!cleaned) bad(`${label} cannot be blank.`);
  return cleaned.length <= max ? cleaned : bad(`${label} is too long.`);
};

const reviewLink: Check = value => {
  if (value === null || value === '') return null;
  let url: URL;
  try { url = new URL(String(value).trim()); } catch { return bad('That review link is not a web address.'); }
  return url.protocol === 'https:' && url.href.length <= 300 && !/(tel|sms):/i.test(url.href) ? url.href : bad('Use a review link that starts with https and is under 300 letters long.');
};

const schoolEmail: Check = value => {
  const cleaned = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!cleaned) return null;
  return cleaned.length <= 200 && /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[a-z]{2,}$/.test(cleaned) ? cleaned : bad('That email address does not look right.');
};

const CHECKS: Record<SettingsSection, Record<string, Check>> = {
  info: {
    name: text('School name', 80),
  },
  booking: {
    limitFutureBooking: flag('Limit how far ahead'),
    daysInAdvance: whole('Days ahead', 1, 365),
    bookingCutoffMinutes: whole('Booking cutoff', 0, 10_080),
    allowBookAfterStart: flag('Book after class starts'),
    allowMemberCancel: flag('Families can cancel'),
    cancelNoticeMinutes: whole('Cancel notice', 0, 43_200),
    requireCardOnFile: flag('Card on file'),
    blockWhenOverdue: flag('Block when overdue'),
    familiesSeeWhoBooked: flag('Who is booked'),
    autoCheckin: flag('Automatic check-in'),
    autoCheckinFrom: value => value === null || value === '' ? null : asDay(value) === value && new Date(value + 'T12:00:00Z').toJSON()?.slice(0, 10) === value ? value : bad('That first day does not look right.'),
  },
  payments: {
    shopTaxMilli: percent('Sales tax', 20_000, 1000),
    passFee: flag('Pass on the fee'),
    cardBps: percent('The card fee', FEE_LIMITS.cardBps, 100),
    cardFixedCents: cents('The fixed part of the card fee', FEE_LIMITS.cardFixedCents),
    bankBps: percent('The bank fee', FEE_LIMITS.bankBps, 100),
    bankFixedCents: cents('The fixed part of the bank fee', FEE_LIMITS.bankFixedCents),
    eventPayments: flag('Take payment online for events'),
    deskNewCard: flag('Take a new card at the register'),
    appShopOrders: flag('Families order Pro Shop gear in the app'),
  },
  memberships: {
    cancelNoticeDays: whole('Cancellation notice', 0, 365),
    holdMaxDays: orNone(whole('Longest hold', 1, 365)),
    holdsPerYear: orNone(whole('Holds in a year', 0, 12)),
    familyHolds: flag('Families can place their own hold'),
    familyHoldMinMonths: whole('Shortest hold for families', 1, 6),
    familyHoldMaxDays: whole('Longest hold for families', 31, 365),
    familyHoldNoticeDays: whole('Days ahead', 1, 60),
    familyHoldsPerYear: whole('Holds each calendar year', 1, 12),
    familyEmail: schoolEmail,
  },
  checkin: {
    minutesBefore: whole('Minutes before class', 0, 180),
    minutesAfter: whole('Minutes after class starts', 0, 180),
    distanceM: whole('Distance', 50, 500),
  },
  messages: { reviewLink },
};

const FEE_KEYS = ['passFee', 'cardBps', 'cardFixedCents', 'bankBps', 'bankFixedCents'];
/** Tax and fees change what every family pays, so only an owner edits them. */
const OWNER_KEYS = [...FEE_KEYS, 'shopTaxMilli', 'eventPayments', 'deskNewCard', 'appShopOrders'];
/** Kept on the school's own row, not with the booking rules, so turning it on saves no booking rule. */
const AUTO_CHECKIN_KEYS = ['autoCheckin', 'autoCheckinFrom'];

function cleanChanges(checks: Record<string, Check>, raw: unknown): Values {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new CrmError(400, 'no_changes', 'Send the settings that changed.');
  const out: Values = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.hasOwn(checks, key)) throw new CrmError(400, 'unknown_setting', `${key.slice(0, 40)} is not a setting here.`);
    out[key] = checks[key](value);
  }
  if (!Object.keys(out).length) throw new CrmError(400, 'no_changes', 'Nothing changed.');
  return out;
}

// ---------------------------------------------------------------------------
// The values in force now.
// ---------------------------------------------------------------------------

/** Go Ninja classes are sold by the session, so families there have no hold, whatever is saved. */
const FAMILIES_OFF = { familyHolds: false };

type InForce = { values: Values; saved: boolean };

async function locationRow(db: Sql, locationId: string): Promise<Record<string, any>> {
  const found = await db.query(
    `select name, checkin_minutes_before, checkin_minutes_after, geofence_radius_m, latitude, longitude from locations where id = $1`,
    [locationId],
  );
  if (!found.rows[0]) throw new CrmError(404, 'not_found', 'That school is not set up yet.');
  return found.rows[0];
}

async function hasCardAccount(db: Sql, locationId: string): Promise<boolean> {
  const found = await db.query(`select client_key from merchant_accounts where location_id = $1`, [merchantAccountKey(locationId)]);
  return !!found.rows[0]?.client_key;
}

async function inForce(db: Sql, env: Env, locationId: string, section: SettingsSection): Promise<InForce> {
  if (section === 'info') {
    return { values: { name: String((await locationRow(db, locationId)).name) }, saved: true };
  }
  if (section === 'booking') {
    const auto = (await db.query(`select auto_checkin_on, auto_checkin_from::text as auto_checkin_from from locations where id = $1`, [locationId])).rows[0];
    return {
      values: {
        ...savedBookingOf(await loadSchoolBookingSettings(db, locationId)),
        autoCheckin: auto?.auto_checkin_on === true, autoCheckinFrom: auto?.auto_checkin_from ?? null,
      },
      saved: !!await savedSettings(db, locationId, 'booking'),
    };
  }
  if (section === 'payments') {
    const fee = await loadMerchantFee(db, merchantAccountKey(locationId));
    return {
      values: {
        shopTaxMilli: await shopTaxMilli(db, locationId, chicagoToday()),
        passFee: fee.passThrough,
        cardBps: fee.cardFeeBps,
        cardFixedCents: fee.cardFeeFixedCents,
        bankBps: fee.achFeeBps,
        bankFixedCents: fee.achFeeCents,
        eventPayments: await eventPaymentsOn(db, locationId),
        deskNewCard: await newCardOn(db, locationId),
        appShopOrders: await appShopOrdersOn(db, locationId),
      },
      saved: true,
    };
  }
  if (section === 'memberships') {
    const saved = await savedSettings(db, locationId, 'memberships');
    return {
      values: { cancelNoticeDays: noticePolicyFromEnv(env).noticeDays, holdMaxDays: null, holdsPerYear: null, ...FAMILY_HOLD_DEFAULTS, ...saved, ...(isGoNinja(locationId) ? FAMILIES_OFF : {}) },
      saved: !!saved,
    };
  }
  if (section === 'checkin') {
    const row = await locationRow(db, locationId);
    return {
      values: { minutesBefore: row.checkin_minutes_before, minutesAfter: row.checkin_minutes_after, distanceM: row.geofence_radius_m },
      saved: true,
    };
  }
  return { values: { reviewLink: await reviewLinkInForce(db, locationId) }, saved: true };
}

function versionOf(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

// ---------------------------------------------------------------------------
// Saving.
// ---------------------------------------------------------------------------

async function storeSection(db: Sql, locationId: string, section: SavedSection, saved: Values, by: string): Promise<void> {
  await db.query(
    `insert into school_settings (location_id, section, saved, updated_at, updated_by)
     values ($1, $2, $3::jsonb, now(), $4)
     on conflict (location_id, section) do update
       set saved = excluded.saved, updated_at = now(), updated_by = excluded.updated_by`,
    [locationId, section, JSON.stringify(saved), by],
  );
}

async function store(db: Sql, env: Env, locationId: string, section: SettingsSection, next: Values, changes: Values, by: string): Promise<void> {
  const changed = (keys: string[]) => keys.some(key => key in changes);

  if (section === 'info') {
    await db.query(`update locations set name = $2 where id = $1`, [locationId, next.name]);
    return;
  }

  if (section === 'booking') {
    if (changed(AUTO_CHECKIN_KEYS)) await saveAutoCheckin(db, locationId, next.autoCheckin as boolean, next.autoCheckinFrom as string | null);
    if (Object.keys(changes).every(key => AUTO_CHECKIN_KEYS.includes(key))) return;
    const { autoCheckin: _on, autoCheckinFrom: _from, ...rules } = next;
    const booking = rules as SavedBooking;
    if (booking.allowBookAfterStart && booking.bookingCutoffMinutes > 0) {
      bad('Booking cannot close before class and stay open after it starts. Set the cutoff to 0 or turn off booking after class starts.');
    }
    return await storeSection(db, locationId, 'booking', booking, by);
  }

  if (section === 'payments') {
    if (changed(FEE_KEYS)) {
      const updated = await db.query(
        `update merchant_accounts
            set pass_through = $2, card_fee_bps = $3, card_fee_fixed_cents = $4, ach_fee_bps = $5, ach_fee_cents = $6
          where location_id = $1`,
        [merchantAccountKey(locationId), next.passFee, next.cardBps, next.cardFixedCents, next.bankBps, next.bankFixedCents],
      );
      if (!updated.rowCount) throw new CrmError(409, 'no_card_account', 'This school has no card account set up yet, so its fee cannot be saved.');
    }
    if (changed(['shopTaxMilli'])) await saveShopTax(db, locationId, next.shopTaxMilli as number, by);
    if (changed(['deskNewCard'])) await saveNewCardOn(db, locationId, next.deskNewCard as boolean);
    if (changed(['eventPayments'])) await saveEventPayments(db, locationId, next.eventPayments as boolean, by);
    if (changed(['appShopOrders'])) {
      // The tax is the one this same save leaves behind, so setting it and turning this on can be one save.
      if (next.appShopOrders === true) assertAppOrdersCanStart(env, locationId, next.shopTaxMilli as number);
      await saveAppShopOrders(db, locationId, next.appShopOrders as boolean);
    }
    return;
  }

  if (section === 'memberships') {
    if ((next.familyHoldMinMonths as number) * 31 > (next.familyHoldMaxDays as number)) bad('The longest hold for families has to be longer than the shortest one.');
    if (next.familyHolds && !familyContactEmail(env, locationId, next)) {
      bad('Families have to email the school to cancel or change a hold. Fill in that email address before you turn this on.');
    }
    return await storeSection(db, locationId, 'memberships', next, by);
  }

  if (section === 'checkin') {
    await db.query(
      `update locations set checkin_minutes_before = $2, checkin_minutes_after = $3, geofence_radius_m = $4 where id = $1`,
      [locationId, next.minutesBefore, next.minutesAfter, next.distanceM],
    );
    return;
  }

  await saveReviewLink(db, locationId, next.reviewLink as string | null, by);
}

/** The first day is never in the past when this is turned on or moved, so no old class is ever checked in. */
async function saveAutoCheckin(db: Sql, locationId: string, on: boolean, from: string | null): Promise<void> {
  if (on && !from) bad('Pick the first day for automatic check-in.');
  if (on && from! < chicagoToday()) bad('The first day for automatic check-in has to be today or later.');
  await db.query(`update locations set auto_checkin_on = $2, auto_checkin_from = $3::date where id = $1`, [locationId, on, from]);
}

/** The register and shop read this row. The other category switches are left as they are. */
async function saveShopTax(db: Sql, locationId: string, milli: number, by: string): Promise<void> {
  const current = await readSalesTaxSettings(db, locationId);
  await db.query(
    `insert into sales_tax_settings (location_id, rate_milli, tuition_on, proshop_on, events_on, parties_on, jurisdiction, actor_email, updated_at)
     values ($1, $2, $3, true, $4, $5, $6, $7, now())
     on conflict (location_id) do update
       set rate_milli = excluded.rate_milli, proshop_on = true, actor_email = excluded.actor_email, updated_at = now()`,
    [locationId, milli, current?.tuition_on ?? false, current?.events_on ?? false, current?.parties_on ?? false, current?.jurisdiction ?? 'Sales tax', by],
  );
}

const EXAMPLE_CENTS = 10_000;

/** The fee a $100 tuition payment would carry, from the same function that charges it. */
function exampleFee(values: Values, method: 'card' | 'ach'): number {
  const fees = values as Record<string, number> & { passFee: boolean };
  return processingFeeCents({
    amountCents: EXAMPLE_CENTS, method,
    cardFeeBps: fees.cardBps, cardFeeFixedCents: fees.cardFixedCents,
    achFeeBps: fees.bankBps, achFeeCents: fees.bankFixedCents,
    passThrough: fees.passFee,
  });
}

function assertVersion(sent: unknown, current: string): void {
  if (sent !== current) {
    throw new CrmError(409, 'settings_changed', 'Someone else changed these settings while you had them open. Your change was not saved. Review the new values and try again.');
  }
}

/** Every write takes this first, so two saves for one school run one after the other. */
async function lockSchool(db: Sql, locationId: string): Promise<void> {
  const found = await db.query(`select id from locations where id = $1 for no key update`, [locationId]);
  if (!found.rowCount) throw new CrmError(404, 'not_found', 'That school is not set up yet.');
}

/** Paying online needs this school's own Authorize.net login and the public key its card form uses. */
async function assertCardsWorkOnline(db: Sql, env: Env, locationId: string): Promise<void> {
  const account = merchantAccountKey(locationId);
  const form = env.BILLING_CHARGES_ENABLED === '1' && hasOwnMerchantLogin(env, account) ? await loadAcceptPublicConfig(db, env, locationId) : null;
  if (!form?.clientKeyConfigured || form.apiLoginId !== merchantCredentials(env, account).apiLoginId) {
    throw new CrmError(409, 'no_card_account', 'This school cannot take cards online yet, so this was not turned on. Its own Authorize.net account has to be connected first.');
  }
}

/**
 * Families of this school order Pro Shop gear in the members app. Read through the whole row, so a
 * database without the column says off.
 */
export async function appShopOrdersOn(db: Pick<Sql, 'query'>, locationId: string): Promise<boolean> {
  const row = (await db.query(`select to_jsonb(l)->>'app_shop_orders_on' as is_on from locations l where l.id = $1`, [locationId])).rows[0];
  return row?.is_on === 'true';
}

async function saveAppShopOrders(db: Sql, locationId: string, on: boolean): Promise<void> {
  try {
    await db.query(`update locations set app_shop_orders_on = $2 where id = $1`, [locationId, on]);
  } catch (err) {
    if ((err as { code?: string }).code !== '42703') throw err;
    throw new CrmError(503, 'migration_required', 'Ordering in the app is not set up in the database yet. Nothing was saved.');
  }
}

/**
 * Turning on ordering in the app. Every order there charges a saved card, adds sales tax, and emails
 * a receipt, so each of those has to work first. Refused at Go Ninja until the app has the Go Ninja look.
 * Turning it off is never refused.
 */
export function assertAppOrdersCanStart(env: Env, locationId: string, taxMilli: number): void {
  const on = (key: string) => (env as Record<string, unknown>)[key] === '1';
  const refuse = (code: string, message: string) => new CrmError(409, code, message);
  if (isGoNinja(locationId)) throw refuse('go_ninja', 'Go Ninja ordering in the app is not ready yet. This stays off.');
  if (!on('BILLING_CHARGES_ENABLED') || !hasOwnMerchantLogin(env, merchantAccountKey(locationId))) {
    throw refuse('no_card_account', 'This school cannot take cards online yet, so this was not turned on. Its own Authorize.net account has to be connected first.');
  }
  if (!on('POS_CHARGES_ENABLED')) throw refuse('register_cards_off', 'Card sales at the register are off, so this was not turned on.');
  if (!on('PAYMENT_RECEIPTS_ENABLED') || !on('EMAIL_DELIVERY_ENABLED') || !(env as Record<string, unknown>).RESEND_API_KEY) {
    throw refuse('receipts_off', 'Receipts by email are off, so this was not turned on. Every app order emails a receipt.');
  }
  if (!(Number.isInteger(taxMilli) && taxMilli > 0)) throw refuse('no_sales_tax', 'Sales tax is 0% at this school, so this was not turned on. Set the sales tax first.');
}

export async function saveSettings(
  pool: SqlPool, actor: Actor | null, env: Env, locationId: string, section: string, body: Record<string, unknown>,
): Promise<Result> {
  if (!SECTIONS.includes(section as SettingsSection)) throw new CrmError(404, 'not_found', 'That settings page does not exist.');
  const name = section as SettingsSection;
  const staff = assertSettingsAccess(actor, locationId, { money: name === 'payments' });
  const changes = cleanChanges(CHECKS[name], body.changes);
  if (OWNER_KEYS.some(key => key in changes) && !isOwnerActor(staff)) {
    throw new CrmError(403, 'owner_only', 'Only an owner can change sales tax, fees, online event payments, new cards at the register, or ordering in the app.');
  }
  if (name === 'memberships' && isGoNinja(locationId) && changes.familyHolds === true) {
    throw new CrmError(409, 'go_ninja', 'Go Ninja classes are sold by the session, so families cannot place holds there. This stays off.');
  }
  if (AUTO_CHECKIN_KEYS.some(key => key in changes) && !isOwnerActor(staff)) {
    throw new CrmError(403, 'owner_only', 'Only an owner can change automatic check-in.');
  }
  if (changes.eventPayments === true || changes.deskNewCard === true) await assertCardsWorkOnline(pool, env, locationId);
  await withTx(pool, async db => {
    await lockSchool(db, locationId);
    const current = await inForce(db, env, locationId, name);
    assertVersion(body.version, versionOf(current));
    const next = { ...current.values, ...changes };
    await store(db, env, locationId, name, next, changes, staff.email);
    await recordSettingsChange(db, { locationId, section: name, before: current.values, after: next, by: staff.email });
  });
  return { status: 200, body: { section: await sectionView(pool, staff, env, locationId, name) } };
}

// ---------------------------------------------------------------------------
// Reading.
// ---------------------------------------------------------------------------

/** The booking values staff see in the old system that the CRM is not following yet. */
async function bookingNotes(db: Sql, locationId: string, values: Values): Promise<Array<{ key: string; old: unknown }>> {
  return settingsDiff(savedBookingOf(await importedBookingSettings(db, locationId)), values)
    .filter(row => !AUTO_CHECKIN_KEYS.includes(row.key))
    .map(row => ({ key: row.key, old: row.from }));
}

async function sectionView(db: Sql, actor: Actor, env: Env, locationId: string, section: SettingsSection): Promise<Values> {
  const current = await inForce(db, env, locationId, section);
  const view: Values = { ...current, version: versionOf(current) };
  if (section === 'booking' && !current.saved) view.notes = await bookingNotes(db, locationId, current.values);
  if (section === 'booking') {
    view.ownerOnly = isOwnerActor(actor) ? [] : AUTO_CHECKIN_KEYS;
    view.checkinWorks = checkinEnabled(env as DoorCheckinEnv);
  }
  if (section === 'payments') {
    view.limits = FEE_LIMITS;
    view.ownerOnly = isOwnerActor(actor) ? [] : OWNER_KEYS;
    view.example = { tuitionCents: EXAMPLE_CENTS, cardFeeCents: exampleFee(current.values, 'card'), bankFeeCents: exampleFee(current.values, 'ach') };
  }
  if (section === 'checkin') {
    const row = await locationRow(db, locationId);
    view.distanceWorks = row.latitude != null && row.longitude != null;
  }
  if (section === 'memberships') {
    view.familyEmailNow = familyContactEmail(env, locationId, current.values);
    if (isGoNinja(locationId)) view.goNinja = true;
  }
  if (section === 'messages') {
    view.emailFrom = emailFromForSchool(env, locationId);
    view.replyTo = emailReplyToForSchool(env, locationId);
  }
  return view;
}

async function statusView(db: Sql, env: Env, locationId: string) {
  const on = (key: string) => (env as Record<string, unknown>)[key] === '1';
  const has = (key: string) => !!(env as Record<string, unknown>)[key];
  const gate = (await loadSchoolBilling(db, chicagoToday())).get(merchantAccountId(locationId, null))?.gate;
  const config = await loadBillingConfig(db);
  const sms = smsIdentityForSchool(env, locationId);
  // On only when the next morning run really charges this school, start date included.
  const monthlyBilling = !config.enabled || !gate?.liveEnabled ? 'off'
    : gate.paused ? 'paused'
      : config.dryRun ? 'test'
        : (await schoolsCharging(db, env, new Date()))(locationId) ? 'on' : 'off';
  return {
    charging: on('BILLING_CHARGES_ENABLED'),
    /** The school's emergency stop. Register and one-off charges are refused too. */
    paused: gate?.paused === true,
    monthlyBilling,
    receiptsSending: on('PAYMENT_RECEIPTS_ENABLED') && has('RESEND_API_KEY') && transactionalChannelOn(env, 'email'),
    connections: [
      { id: 'cards', name: 'Card payments', connected: await hasCardAccount(db, locationId) },
      { id: 'email', name: 'Email', connected: has('RESEND_API_KEY') },
      { id: 'text', name: 'Text messages', connected: has('TWILIO_ACCOUNT_SID') && has('TWILIO_AUTH_TOKEN') && !!sms.messagingServiceSid },
      { id: 'meta', name: 'Facebook and Instagram leads', connected: on('FB_LEADS_ENABLED') && has('FB_APP_SECRET') },
      { id: 'google', name: 'Google Ads leads', connected: has('GOOGLE_ADS_WEBHOOK_KEY') },
    ],
  };
}

export async function readSettings(pool: SqlPool, actor: Actor | null, env: Env, locationId: string): Promise<Result> {
  const staff = assertSettingsAccess(actor, locationId);
  const money = canSeeMoney(staff, locationId);
  const sections: Values = {};
  for (const section of SECTIONS) {
    if (section === 'payments' && !money) continue;
    sections[section] = await sectionView(pool, staff, env, locationId, section);
  }
  return {
    status: 200,
    body: {
      locationId,
      sections,
      status: await statusView(pool, env, locationId),
      plans: await listPlans(pool, locationId),
      can: { money, owner: isOwnerActor(staff) },
    },
  };
}

async function readHistory(pool: SqlPool, actor: Actor | null, locationId: string): Promise<Result> {
  const staff = assertSettingsAccess(actor, locationId);
  const found = await pool.query(
    `select section, subject, changes, changed_by, changed_at
       from school_settings_history
      where (location_id = $1 or ($2 and location_id is null))
        and ($3 or section not in ('payments', 'plans'))
      order by changed_at desc
      limit 200`,
    [locationId, isOwnerActor(staff), canSeeMoney(staff, locationId)],
  );
  return {
    status: 200,
    body: {
      history: found.rows.map(row => ({
        section: row.section, subject: row.subject, changes: row.changes, by: row.changed_by, at: row.changed_at,
      })),
    },
  };
}

// ---------------------------------------------------------------------------
// Memberships for sale.
// ---------------------------------------------------------------------------

const PLAN_CHECKS: Record<string, Check> = {
  name: text('Name', 120),
  priceCents: whole('Price', 0, 1_000_000),
  active: flag('For sale'),
  publicSale: flag('On the website'),
  offered: flag('On the enrollment list'),
};
const NEW_PLAN_CHECKS: Record<string, Check> = {
  ...PLAN_CHECKS,
  program: value => Object.hasOwn(PLAN_PROGRAMS, String(value)) ? value : bad('Pick a program.'),
  interval: value => PLAN_INTERVALS.includes(String(value)) ? value : bad('Pick how often it bills.'),
};

const PLAN_SELECT = `
  select p.id, p.name, p.program::text as program, p.amount_cents, p.interval::text as interval, p.active, p.public_sale, p.offered, p.grandfathered,
         p.billing_term,
         (select count(*)::int from memberships ms where ms.plan_id = p.id and ms.status::text in ('active', 'past_due', 'hold', 'pending_cancel')) as members,
         exists (select 1 from memberships ms where ms.plan_id = p.id) as used
    from plans p`;

function planValues(row: Record<string, any>): Values {
  return {
    name: row.name,
    priceCents: Number(row.amount_cents),
    active: row.active !== false,
    publicSale: row.public_sale === true,
    offered: row.offered === true,
  };
}

function planView(row: Record<string, any>) {
  return {
    ...planValues(row),
    active: row.active !== false,
    offered: row.offered === true,
    id: String(row.id),
    version: versionOf(planValues(row)),
    name: String(row.name),
    priceCents: Number(row.amount_cents),
    program: row.program,
    programName: PLAN_PROGRAMS[row.program] || row.program,
    interval: String(row.interval),
    members: Number(row.members) || 0,
  };
}

async function listPlans(db: Sql, locationId: string) {
  const found = await db.query(`${PLAN_SELECT} where p.location_id = $1 order by p.active desc, p.name, p.amount_cents`, [locationId]);
  return found.rows.map(planView);
}

/** What the Memberships page shows. Anyone who enrolls people can look. Changing needs the settings and money rights. */
export async function membershipsView(pool: SqlPool, actor: Actor, locationId: string): Promise<Result> {
  let canChange = true;
  try { assertSettingsAccess(actor, locationId, { money: true }); } catch { canChange = false; }
  const plans = inGroups((await listPlans(pool, locationId)).map(plan => ({ ...plan, amountCents: plan.priceCents })));
  const selling = plans.filter(plan => plan.offered && plan.active);
  // An old price with one member on it says what that member pays. A school with nothing for sale still enrolls from the old list.
  const shown = canSeeMoney(actor, locationId) || !selling.length ? plans : selling;
  return {
    status: 200,
    body: {
      locationId, plans: shown, can: { change: canChange, oldPrices: canSeeMoney(actor, locationId) },
      placement: await placementView(pool, actor, locationId, plans, canChange),
      // An LVLUP offer. Go Ninja has none.
      ...(isGoNinja(locationId) ? {} : { introCredit: { ...await introSetting(pool as unknown as Queryable, locationId), ...(canSeeMoney(actor, locationId) ? { months: await introMonths(pool as unknown as Queryable, locationId) } : {}) } }),
    },
  };
}

/**
 * Two memberships for sale with the same name and way to pay cannot be told apart on the list.
 * This also stops a second tap from making a second copy.
 */
async function assertNotForSaleTwice(db: Sql, locationId: string, plan: { name: unknown; interval: unknown }, exceptId: string | null): Promise<void> {
  const same = await db.query(
    `select 1 from plans where location_id = $1 and offered and active and lower(btrim(name)) = lower(btrim($2)) and interval::text = $3 and id::text is distinct from $4 limit 1`,
    [locationId, plan.name, plan.interval, exceptId],
  );
  if (same.rowCount) throw new CrmError(409, 'already_for_sale', 'A membership with this name and way to pay is already for sale. Change that one, or use another name.');
}

async function onePlan(db: Sql, locationId: string, planId: string): Promise<Record<string, any>> {
  const found = await db.query(`${PLAN_SELECT} where p.location_id = $1 and p.id = $2`, [locationId, planId]);
  if (!found.rows[0]) throw new CrmError(404, 'not_found', 'That membership is not at this school.');
  return found.rows[0];
}

const NO_FREE_ON_WEBSITE = 'A $0 membership cannot be on the website.';
const PUT_ON_SALE_FIRST = 'Put this membership up for sale before it goes on the website.';

async function createPlan(pool: SqlPool, actor: Actor | null, locationId: string, body: Record<string, unknown>): Promise<Result> {
  const staff = assertSettingsAccess(actor, locationId, { money: true });
  const plan = cleanChanges(NEW_PLAN_CHECKS, body.changes);
  if (!('name' in plan) || !('priceCents' in plan) || !('program' in plan)) bad('A membership needs a name, a program, and a price.');
  const row = await withTx(pool, async db => {
    await lockSchool(db, locationId);
    const active = plan.active ?? true;
    // Somebody typed this one in to sell it, so it goes on the enrollment list unless they say not to.
    const offered = active === true && (plan.offered ?? true) === true;
    if (plan.publicSale && !offered) bad(PUT_ON_SALE_FIRST);
    if (plan.publicSale && plan.priceCents === 0) bad(NO_FREE_ON_WEBSITE);
    if (offered) await assertNotForSaleTwice(db, locationId, { name: plan.name, interval: plan.interval ?? 'monthly' }, null);
    const made = await db.query(
      `insert into plans (location_id, name, program, amount_cents, interval, active, public_sale, offered)
       values ($1, $2, $3::program_code, $4, $5::plan_interval, $6, $7, $8) returning id`,
      [locationId, plan.name, plan.program, plan.priceCents, plan.interval ?? 'monthly', active, plan.publicSale ?? false, offered],
    );
    const saved = await onePlan(db, locationId, String(made.rows[0].id));
    await recordSettingsChange(db, { locationId, section: 'plans', subject: String(plan.name), before: {}, after: planValues(saved), by: staff.email });
    return saved;
  });
  return { status: 201, body: { plan: planView(row) } };
}

/**
 * Change one membership. The member profile, the overdue check, and the GymDesk
 * import all read a member's plan by its name and price, so a new name or price on
 * a plan somebody has goes on a copy that is sold from now on. People already on
 * the old one keep it. Putting an old price somebody pays up for sale makes a copy
 * too, so the GymDesk import never finds the row on the enrollment list.
 */
async function savePlan(
  pool: SqlPool, actor: Actor | null, locationId: string, planId: string, body: Record<string, unknown>,
): Promise<Result> {
  const staff = assertSettingsAccess(actor, locationId, { money: true });
  assertUuid(planId);
  const changes = cleanChanges(PLAN_CHECKS, body.changes);
  const done = await withTx(pool, async db => {
    await lockSchool(db, locationId);
    // Waits for an enrollment being saved at this price, and then sees the new member on it.
    await db.query(`select 1 from plans where id = $1 and location_id = $2 for update`, [planId, locationId]);
    const row = await onePlan(db, locationId, planId);
    const before = planValues(row);
    assertVersion(body.version, versionOf(before));
    const next = { ...before, ...changes } as ReturnType<typeof planValues>;
    // Off the list and no longer for sale are the same thing to the desk, whichever one was sent.
    if (changes.offered === true) next.active = true;
    else if (before.offered && changes.offered === false) next.active = changes.active ?? false;
    if (next.active === false) next.offered = false;
    if (changes.publicSale === true && !next.offered) bad(PUT_ON_SALE_FIRST);
    if (!next.offered) next.publicSale = false;
    if (next.publicSale && next.priceCents === 0) bad(NO_FREE_ON_WEBSITE);
    const forSale = next.offered === true && !before.offered;
    // The website never lists a row GymDesk called grandfathered. Sold to new people, it is not one.
    const plain = row.grandfathered === true && (forSale || (next.publicSale === true && !before.publicSale));
    if (next.offered) {
      if (!TUITION_INTERVALS.includes(String(row.interval)) && String(row.interval) !== 'yearly') bad('Only a membership that bills every 4 weeks, every month, every 6 months, or once a year can be for sale.');
      await assertNotForSaleTwice(db, locationId, { name: next.name, interval: row.interval }, planId);
    }
    const split = row.used && (forSale || plain || ['name', 'priceCents'].some(key => next[key] !== before[key]));
    let id = planId;
    if (split) {
      const copy = await db.query(
        `insert into plans
           (location_id, name, program, amount_cents, interval, active, membership_frequency, tier, billing_term,
            sessions_per_period, rollover_cap, attendance_period, session_rollover, membership_capacity, pricing_type,
            billing_interval, billing_period, max_payments, start_on_first_checkin, signup_fee_cents, late_fee_cents, late_fee_days,
            income_category_id, rate_rule)
         select location_id, name, program, amount_cents, interval, active, membership_frequency, tier, billing_term,
                sessions_per_period, rollover_cap, attendance_period, session_rollover, membership_capacity, pricing_type,
                billing_interval, billing_period, max_payments, start_on_first_checkin, signup_fee_cents, late_fee_cents, late_fee_days,
                income_category_id, rate_rule
           from plans where id = $1
         returning id`,
        [planId],
      );
      id = String(copy.rows[0].id);
      await db.query(`insert into plan_program_access (plan_id, program, all_sessions) select $2, program, all_sessions from plan_program_access where plan_id = $1`, [planId, id]);
      // An old price put up for sale stays as it is for the people who pay it.
      if (!forSale) {
        await db.query(`update form_plan_options set plan_id = $2 where plan_id = $1`, [planId, id]);
        await db.query(`update plans set active = false, public_sale = false, offered = false where id = $1`, [planId]);
      }
    }
    await db.query(
      `update plans
          set name = $2, amount_cents = $3, active = $4, public_sale = $6, offered = $7, grandfathered = grandfathered and not $8,
              prepaid_amount_cents = case when billing_term = 'prepaid_12mo' then $5::int else prepaid_amount_cents end
        where id = $1`,
      [id, next.name, next.priceCents, next.active, prepaidTwelveMonthCents(next.priceCents as number), next.publicSale, next.offered, plain],
    );
    await recordSettingsChange(db, { locationId, section: 'plans', subject: String(before.name), before, after: next, by: staff.email });
    return { plan: planView(await onePlan(db, locationId, id)), keptMembers: split ? Number(row.members) : 0 };
  });
  return { status: 200, body: done };
}

// ---------------------------------------------------------------------------
// Routes.
// ---------------------------------------------------------------------------

export function isSchoolSettingsPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'settings' || !parts[2]) return false;
  if (method === 'GET') return parts.length === 3 || (parts.length === 4 && parts[3] === 'history');
  if (method === 'POST') return parts.length === 4 && (parts[3] === 'plans' || parts[3] === 'placements');
  return method === 'PATCH' && (parts.length === 4 || (parts.length === 5 && parts[3] === 'plans'));
}

export async function handleSchoolSettings(ctx: {
  method: string; parts: string[]; actor: Actor | null; body: Record<string, unknown>; pool: SqlPool; env: Env;
}): Promise<Result> {
  const { method, parts, actor, body, pool, env } = ctx;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const locationId = parts[2];
  if (!isLocationId(locationId)) throw new CrmError(404, 'not_found', 'Unknown school.');
  // The version is our own hash and is never saved. By chance it can be all digits, which looks like a card number.
  if (method !== 'GET' && findCardPayload({ ...body, version: null })) throw new CrmError(400, 'card_not_allowed', 'Settings cannot hold card details.');
  if (method === 'GET') return parts[3] ? readHistory(pool, actor, locationId) : readSettings(pool, actor, env, locationId);
  if (method === 'POST' && parts[3] === 'placements') return savePlacement(pool, actor, locationId, () => listPlans(pool, locationId), body);
  if (method === 'POST') return createPlan(pool, actor, locationId, body);
  if (parts[3] === 'plans') return savePlan(pool, actor, locationId, String(parts[4] || ''), body);
  return saveSettings(pool, actor, env, locationId, parts[3], body);
}
