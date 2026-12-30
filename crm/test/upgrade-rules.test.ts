/**
 * The upgrade money rules, every worked example of the contract, in whole cents. No database.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { priceCharge } from '../src/billing-rules.ts';
import { advanceBillDate } from '../src/billing-plan.ts';
import { prepaidTwelveMonthCents } from '../src/conversion-enroll.ts';
import { addDays } from '../src/hold-proration.ts';
import {
  BACKGROUND_CHECK_CENTS, feeDiscountAllowed, LEGACY_FOUR_WEEK_CENTS, lessFifteenCents, prepaidPeriodsLeft, STAFF_FEE_DISCOUNT_MAX_CENTS, staffMayDiscountFee,
  LEGACY_CENTS, LEGACY_MONTHLY_CENTS, UPGRADE_ADD_CENTS, UPGRADE_FEE_CENTS, upgradeAddCents, upgradeKind, upgradeTuitionCents, yearLumpCents, yearPayments,
} from '../src/upgrade-rules.ts';

test('the set amounts are the ones the owner gave', () => {
  assert.deepEqual(UPGRADE_FEE_CENTS, { adp: 34900, tiger_leaders: 34900, legacy: 20000 });
  assert.deepEqual(UPGRADE_ADD_CENTS, {
    adp: { monthly: 6000, every_4_weeks: 5500 },
    tiger_leaders: { monthly: 3000, every_4_weeks: 2500 },
    tl_to_adp: { monthly: 3000, every_4_weeks: 3000 },
  });
  // Legacy: $289 every 4 weeks, $299 a month (owner, Dec 30 2026).
  assert.deepEqual([LEGACY_FOUR_WEEK_CENTS, LEGACY_MONTHLY_CENTS, STAFF_FEE_DISCOUNT_MAX_CENTS, BACKGROUND_CHECK_CENTS], [28900, 29900, 10000, 5000]);
  assert.deepEqual(LEGACY_CENTS, { every_4_weeks: 28900, monthly: 29900 });
});

test('which change is an upgrade', () => {
  assert.equal(upgradeKind('standard', 'adp'), 'adp');
  assert.equal(upgradeKind('standard', 'tigers'), 'tiger_leaders');
  assert.equal(upgradeKind('tigers', 'adp'), 'tl_to_adp');
  for (const from of ['standard', 'adp', 'tigers']) assert.equal(upgradeKind(from, 'legacy'), 'legacy', from);
  // A step down, a move out of Legacy, a move sideways and the same group are not upgrades.
  for (const [from, to] of [['adp', 'standard'], ['legacy', 'adp'], ['legacy', 'legacy'], ['adp', 'tigers'], ['adp', 'adp'], ['standard', 'standard'],
    ['tigers', 'standard'], ['competition', 'adp'], ['', 'adp'], ['standard', ''], ['other', 'legacy'], ['fee', 'adp']]) {
    assert.equal(upgradeKind(from, to), null, `${from} to ${to}`);
  }
});

test('tuition after the upgrade is the standard price plus the set amount, and any other rhythm is typed by a manager', () => {
  // ADP: $60 more a month, $55 more every 4 weeks.
  assert.equal(upgradeTuitionCents('adp', 'monthly', 19900), 25900);
  assert.equal(upgradeTuitionCents('adp', 'every_4_weeks', 19900), 25400);
  // Tiger Leaders: $30 more a month, $25 more every 4 weeks.
  assert.equal(upgradeTuitionCents('tiger_leaders', 'monthly', 18900), 21900);
  assert.equal(upgradeTuitionCents('tiger_leaders', 'every_4_weeks', 18900), 21400);
  // That Tiger Leader moves to ADP later: $30 more either way, which is the standard price plus the ADP amount.
  assert.equal(upgradeTuitionCents('tl_to_adp', 'every_4_weeks', 21400), 24400);
  assert.equal(24400, 18900 + 5500);
  assert.equal(upgradeTuitionCents('tl_to_adp', 'monthly', 21900), 24900);
  assert.equal(24900, 18900 + 6000);
  // Legacy is $289 every 4 weeks and $299 a month, whatever they paid before, also when that was more.
  assert.equal(upgradeTuitionCents('legacy', 'every_4_weeks', 25400), 28900);
  assert.equal(upgradeTuitionCents('legacy', 'every_4_weeks', 30500), 28900);
  assert.equal(upgradeTuitionCents('legacy', 'monthly', 25900), 29900);
  assert.equal(upgradeTuitionCents('legacy', 'Every 4 Weeks', 25400), 28900);
  assert.equal(upgradeTuitionCents('legacy', 'Monthly', 25900), 29900);
  // Every 2 weeks, weekly, 6 months, a year, or no rhythm on file: no set Legacy price. Somebody types the agreed one.
  for (const rhythm of ['every_2_weeks', 'weekly', 'every_6_months', 'yearly', '']) assert.equal(upgradeTuitionCents('legacy', rhythm, 25400), null, rhythm);
  // The bill stores the rhythm in more than one spelling.
  assert.equal(upgradeTuitionCents('adp', 'Every 4 weeks', 19900), 25400);
  assert.equal(upgradeTuitionCents('adp', 'Monthly', 19900), 25900);
  // No guess for any other rhythm, and 2 week billing is not offered.
  for (const cadence of ['every_2_weeks', 'weekly', 'every_6_months', 'yearly', 'prepaid_term', '', 'something else']) {
    for (const kind of ['adp', 'tiger_leaders', 'tl_to_adp', 'legacy']) assert.equal(upgradeTuitionCents(kind, cadence, 19900), null, `${kind} ${cadence}`);
    assert.equal(upgradeAddCents('adp', cadence), null);
  }
  // No bill, a kind with no rule.
  assert.equal(upgradeTuitionCents('adp', 'monthly', 0), null);
  assert.equal(upgradeTuitionCents('merge', 'monthly', 19900), null);
  assert.equal(upgradeTuitionCents('year_only', 'monthly', 19900), null);
});

test('a year is 12 payments by the month and 13 every 4 weeks, and paid in full is the year less 15 percent', () => {
  assert.equal(yearPayments('monthly'), 12);
  assert.equal(yearPayments('every_4_weeks'), 13);
  for (const cadence of ['every_2_weeks', 'weekly', 'every_6_months', 'yearly', 'prepaid_term', '']) {
    assert.equal(yearPayments(cadence), null, cadence);
    assert.equal(yearLumpCents(25900, cadence), null, cadence);
  }
  // Price, rhythm, payments, the year, times 85 plus 50, the lump, what the family saves.
  for (const [price, cadence, payments, year, sum, lump, saves] of [
    [25900, 'monthly', 12, 310800, 26418050, 264180, 46620],
    [25400, 'every_4_weeks', 13, 330200, 28067050, 280670, 49530],
    [25410, 'every_4_weeks', 13, 330330, 28078100, 280781, 49549],
    [29900, 'every_4_weeks', 13, 388700, 33039550, 330395, 58305],
  ] as Array<[number, string, number, number, number, number, number]>) {
    assert.equal(yearPayments(cadence), payments);
    assert.equal(price * payments, year);
    assert.equal(year * 85 + 50, sum);
    assert.equal(yearLumpCents(price, cadence), lump, `${price} ${cadence}`);
    assert.equal(year - lump, saves);
  }
  assert.equal(lessFifteenCents(36000), 30600);
  assert.equal(lessFifteenCents(33000), 28050);
  assert.equal(lessFifteenCents(15000), 12750);
  assert.equal(lessFifteenCents(38500), 32725);
});

test('for every monthly price from $100.00 to $400.00 the year in full is what a new prepaid enrollment pays', () => {
  const differ: number[] = [];
  for (let price = 10000; price <= 40000; price += 1) {
    if (lessFifteenCents(price * 12) !== prepaidTwelveMonthCents(price)) differ.push(price);
  }
  assert.deepEqual(differ, []);
});

test('the dates a year in full covers', () => {
  const step = (from: string, cadence: 'monthly' | 'every_4_weeks', times: number) => {
    let day = from;
    for (let i = 0; i < times; i += 1) day = advanceBillDate(day, cadence, Number(from.slice(8, 10)));
    return day;
  };
  // Every 4 weeks from Feb 9 2027: thirteen steps of 28 days are 364 days.
  const fourWeeks = step('2027-02-09', 'every_4_weeks', 13);
  assert.equal(fourWeeks, '2028-02-08');
  assert.equal(addDays(fourWeeks, -1), '2028-02-07');
  // Monthly on the 15th from Feb 15 2027.
  const monthly = step('2027-02-15', 'monthly', 12);
  assert.equal(monthly, '2028-02-15');
  assert.equal(addDays(monthly, -1), '2028-02-14');
});

test('pay periods left in a prepaid year are whole ones only, out of 12 by the month and 13 every 4 weeks', () => {
  // Start Mar 1 2027, prepaid through Aug 31 2027.
  assert.equal(prepaidPeriodsLeft('2027-03-01', '2027-08-31', 'monthly'), 6);
  assert.equal(prepaidPeriodsLeft('2027-03-01', '2027-08-31', 'every_4_weeks'), 6);
  assert.equal(6 * 6000, 36000);
  assert.equal(lessFifteenCents(36000), 30600);
  assert.equal(6 * 5500, 33000);
  assert.equal(lessFifteenCents(33000), 28050);
  // Tiger Leaders, by the month, 5 left. And seven periods of $55.00.
  assert.equal(lessFifteenCents(5 * 3000), 12750);
  assert.equal(7 * 5500, 38500);
  assert.equal(lessFifteenCents(38500), 32725);
  // A part of a period is not counted.
  assert.equal(prepaidPeriodsLeft('2027-03-01', '2027-08-30', 'monthly'), 5);
  assert.equal(prepaidPeriodsLeft('2027-03-01', '2027-03-27', 'every_4_weeks'), 0);
  assert.equal(prepaidPeriodsLeft('2027-03-01', '2027-03-28', 'every_4_weeks'), 1);
  assert.equal(prepaidPeriodsLeft('2027-03-01', '2027-03-30', 'monthly'), 0);
  assert.equal(prepaidPeriodsLeft('2027-03-01', '2027-03-31', 'monthly'), 1);
  // Paid through a day before the start: nothing left.
  assert.equal(prepaidPeriodsLeft('2027-03-01', '2027-02-28', 'monthly'), 0);
  assert.equal(prepaidPeriodsLeft('2027-03-01', '', 'monthly'), 0);
  // Never more than one year.
  assert.equal(prepaidPeriodsLeft('2027-03-01', '2030-03-01', 'monthly'), 12);
  assert.equal(prepaidPeriodsLeft('2027-03-01', '2030-03-01', 'every_4_weeks'), 13);
  // A month end start keeps to the month end.
  assert.equal(prepaidPeriodsLeft('2027-01-31', '2027-02-27', 'monthly'), 1);
});

test('money off the fee: anybody up to $100.00 on ADP and Tiger Leaders, an owner for more, and an owner only on the Legacy fee', () => {
  assert.equal(feeDiscountAllowed('adp', 0, 34900, false), true);
  assert.equal(feeDiscountAllowed('adp', 5000, 34900, false), true);
  assert.equal(feeDiscountAllowed('adp', 10000, 34900, false), true);
  assert.equal(feeDiscountAllowed('adp', 10001, 34900, false), false);
  assert.equal(feeDiscountAllowed('adp', 10001, 34900, true), true);
  assert.equal(feeDiscountAllowed('adp', 34900, 34900, true), true);
  assert.equal(feeDiscountAllowed('adp', 34901, 34900, true), false);
  // Tiger Leaders is the same as ADP.
  assert.deepEqual([0, 5000, 10000, 10001].map(cents => feeDiscountAllowed('tiger_leaders', cents, 34900, false)), [true, true, true, false]);
  assert.deepEqual([10001, 34900, 34901].map(cents => feeDiscountAllowed('tiger_leaders', cents, 34900, true)), [true, true, false]);
  assert.deepEqual([staffMayDiscountFee('adp'), staffMayDiscountFee('tiger_leaders'), staffMayDiscountFee('legacy'), staffMayDiscountFee('tl_to_adp')], [true, true, false, false]);
  // Legacy: nobody but an owner takes a cent off the $200.00 fee.
  assert.equal(feeDiscountAllowed('legacy', 0, 20000, false), true);
  assert.equal(feeDiscountAllowed('legacy', 1, 20000, false), false);
  assert.equal(feeDiscountAllowed('legacy', 5000, 20000, true), true);
  assert.equal(feeDiscountAllowed('legacy', 20001, 20000, true), false);
  for (const bad of [-1, 0.5, Number.NaN]) assert.equal(feeDiscountAllowed('adp', bad, 34900, true), false, String(bad));
});

test('the upgrade fee with the card or bank fee the school adds to tuition, at 2.90 percent and 0.80 percent', async () => {
  const fee = { passThrough: true, cardFeeBps: 290, cardFeeFixedCents: 0, achFeeBps: 80, achFeeCents: 0 };
  // Fee due, card fee, card total, bank fee, bank total.
  for (const [due, cardFee, cardTotal, bankFee, bankTotal] of [
    [34900, 1012, 35912, 279, 35179],
    [29900, 867, 30767, 239, 30139],
    [24900, 722, 25622, 199, 25099],
    [20000, 580, 20580, 160, 20160],
  ]) {
    const card = await priceCharge({ listCents: due, method: 'card', locationId: 'waunakee', fee });
    const bank = await priceCharge({ listCents: due, method: 'bank', locationId: 'waunakee', fee });
    assert.deepEqual([card.feeCents, card.totalCents, bank.feeCents, bank.totalCents], [cardFee, cardTotal, bankFee, bankTotal], String(due));
  }
});
