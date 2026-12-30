/**
 * Registration gate, pure cases. Synthetic facts only. No database and no gateway.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addCalendarDays,
  canOverrideRegistrationBlock,
  cardFreeUntil,
  cardRequiredToBook,
  cleanOverrideReason,
  evaluateRegistrationEligibility,
  obligationPastDue,
  registrationBlockMessage,
  type Obligation,
} from '../src/registration-eligibility.ts';
import { savedBookingOf, schoolBookingDefaults } from '../src/booking-settings.ts';

const AS_OF = '2026-12-10';

function obligation(partial: Partial<Obligation>): Obligation {
  return {
    key: 'row',
    dueOn: '2026-12-01',
    amountCents: 6400,
    declinedOn: '2026-12-01',
    retryOn: null,
    needsStaff: false,
    automaticRetries: 0,
    paid: false,
    ...partial,
  };
}

const active = {
  status: 'active',
  manualPayment: false,
  locationId: 'waunakee',
  linked: true,
};

const card = {
  merchantLocationId: 'waunakee',
  methodType: 'card',
  expMonth: 12,
  expYear: 2030,
  linkStatus: 'confirmed',
  owned: true,
  linkSchoolId: null,
  linkMerchantId: null,
};

test('a decline still inside the 3-day retry is not past due', () => {
  const due = addCalendarDays(AS_OF, -2);
  assert.equal(obligationPastDue(obligation({ dueOn: due, declinedOn: due, amountCents: 1000 }), AS_OF), false);
  const open = evaluateRegistrationEligibility({
    memberStatus: 'active',
    locationId: 'waunakee',
    memberships: [active],
    profiles: [card],
    obligations: [obligation({ dueOn: due, declinedOn: due })],
    asOf: AS_OF,
  });
  assert.equal(open.allowed, true);
  assert.deepEqual(open.reasons, []);
});

test('past due after the retry window, with the amount and no card number in the message', () => {
  const due = '2026-11-01';
  const result = evaluateRegistrationEligibility({
    memberStatus: 'active',
    locationId: 'waunakee',
    memberships: [active],
    profiles: [card],
    obligations: [obligation({ dueOn: due, declinedOn: due, amountCents: 6400, retryOn: '2026-11-04' })],
    asOf: AS_OF,
  });
  assert.equal(result.allowed, false);
  assert.deepEqual(result.reasons, ['past_due']);
  assert.equal(result.amountDue, 6400);
  const message = registrationBlockMessage(result.reasons);
  assert.equal(message.code, 'past_due');
  assert.equal(message.message, 'Your account has a past-due balance');
  assert.equal(message.message.includes('6400'), false);
  assert.equal(message.message.includes('$'), false);
});

test('a needs-staff decline is past due even without a retry date', () => {
  assert.equal(obligationPastDue(obligation({ needsStaff: true, declinedOn: AS_OF, dueOn: '2026-12-01' }), AS_OF), true);
});

const LIVE_ENV = { BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'live', AUTHORIZENET_LIVE: '1' };

test('booking needs a card only once this CRM bills tuition at that school, and only if the school asks for one', async () => {
  const db = (config: Record<string, unknown> | null, booking: Record<string, unknown> | null, account: Record<string, unknown> = {}) => ({
    query: async (sql: string) => {
      if (sql.includes('recurring_billing_config')) return { rows: config ? [config] : [], rowCount: config ? 1 : 0 };
      if (sql.includes('merchant_accounts')) {
        return { rows: [{ location_id: 'waunakee', environment: 'live', tuition_billing_on: true, billing_paused: false, start_on: '2026-01-01', ...account }], rowCount: 1 };
      }
      return { rows: [{ booking: null, saved: booking && { ...savedBookingOf(schoolBookingDefaults('waunakee')), ...booking } }], rowCount: 1 };
    },
  });
  const live = { enabled: true, dry_run: false };
  assert.equal(await cardRequiredToBook(db(live, null), LIVE_ENV, 'waunakee'), true);
  assert.equal(await cardRequiredToBook(db(live, { requireCardOnFile: false }), LIVE_ENV, 'waunakee'), false);
  assert.equal(await cardRequiredToBook(db({ enabled: true, dry_run: true }, null), LIVE_ENV, 'waunakee'), false);
  assert.equal(await cardRequiredToBook(db({ enabled: false, dry_run: true }, null), LIVE_ENV, 'waunakee'), false);
  assert.equal(await cardRequiredToBook(db(null, null), LIVE_ENV, 'waunakee'), false);
  // Daily billing is on, but GymDesk still charges this school.
  assert.equal(await cardRequiredToBook(db(live, null, { start_on: null }), LIVE_ENV, 'waunakee'), false);
  assert.equal(await cardRequiredToBook(db(live, null, { start_on: '2099-01-01' }), LIVE_ENV, 'waunakee'), false);
  assert.equal(await cardRequiredToBook(db(live, null, { tuition_billing_on: false }), LIVE_ENV, 'waunakee'), false);
  assert.equal(await cardRequiredToBook(db(live, null), LIVE_ENV, 'verona'), false);
  assert.equal(await cardRequiredToBook(db(live, null), {}, 'waunakee'), false);
});

test('a missing card is skipped when class booking is told not to require one', () => {
  const skipped = evaluateRegistrationEligibility({
    memberStatus: 'active',
    locationId: 'waunakee',
    memberships: [active],
    profiles: [],
    obligations: [],
    asOf: AS_OF,
    requirePaymentMethod: false,
  });
  assert.equal(skipped.allowed, true);
  assert.deepEqual(skipped.reasons, []);

  const stillDue = evaluateRegistrationEligibility({
    memberStatus: 'active',
    locationId: 'waunakee',
    memberships: [active],
    profiles: [],
    obligations: [obligation({ dueOn: '2026-11-01', declinedOn: '2026-11-01', retryOn: '2026-11-04' })],
    asOf: AS_OF,
    requirePaymentMethod: false,
  });
  assert.deepEqual(stillDue.reasons, ['past_due']);
});

test('no saved method blocks, and an expired card does not count', () => {
  const none = evaluateRegistrationEligibility({
    memberStatus: 'active',
    locationId: 'waunakee',
    memberships: [active],
    profiles: [],
    obligations: [],
    asOf: AS_OF,
  });
  assert.deepEqual(none.reasons, ['no_payment_method']);
  assert.equal(registrationBlockMessage(none.reasons).message, 'Please update your payment method');

  const expired = evaluateRegistrationEligibility({
    memberStatus: 'active',
    locationId: 'waunakee',
    memberships: [active],
    profiles: [{ ...card, expMonth: 1, expYear: 2020 }],
    obligations: [],
    asOf: AS_OF,
  });
  assert.deepEqual(expired.reasons, ['no_payment_method']);
  assert.equal(expired.amountDue, 0);
});

test('a sibling-linked card at the same merchant counts, and a bank profile does not expire', () => {
  const linked = evaluateRegistrationEligibility({
    memberStatus: 'active',
    locationId: 'waunakee',
    memberships: [active],
    profiles: [{
      ...card,
      owned: false,
      linkSchoolId: 'waunakee',
      linkMerchantId: 'waunakee',
      expMonth: 1,
      expYear: 2020,
      methodType: 'bank',
    }],
    obligations: [],
    asOf: AS_OF,
  });
  assert.equal(linked.allowed, true);

  const otherMerchant = evaluateRegistrationEligibility({
    memberStatus: 'active',
    locationId: 'waunakee',
    memberships: [active],
    profiles: [{ ...card, merchantLocationId: 'verona', owned: false, linkSchoolId: 'verona', linkMerchantId: 'verona' }],
    obligations: [],
    asOf: AS_OF,
  });
  assert.deepEqual(otherMerchant.reasons, ['no_payment_method']);
});

test('manual pay skips the card rule and is still blocked when past due', () => {
  const manual = evaluateRegistrationEligibility({
    memberStatus: 'active',
    locationId: 'waunakee',
    memberships: [{ ...active, manualPayment: true }],
    profiles: [],
    obligations: [],
    asOf: AS_OF,
  });
  assert.equal(manual.allowed, true);
  assert.equal(manual.manualPayment, true);

  const late = evaluateRegistrationEligibility({
    memberStatus: 'active',
    locationId: 'waunakee',
    memberships: [{ ...active, manualPayment: true }],
    profiles: [],
    obligations: [obligation({ dueOn: '2026-11-01', declinedOn: '2026-11-01', retryOn: '2026-11-04' })],
    asOf: AS_OF,
  });
  assert.deepEqual(late.reasons, ['past_due']);
});

test('a free period lets a missing card through until its last day, for that student at that school only', () => {
  const free = { ...active, cardNotRequiredUntil: '2026-12-10' };
  const ask = (memberships: Array<typeof active & { cardNotRequiredUntil?: string | null }>, asOf = AS_OF, locationId = 'waunakee', obligations: Obligation[] = []) =>
    evaluateRegistrationEligibility({ memberStatus: 'active', locationId, memberships, profiles: [], obligations, asOf });

  assert.equal(ask([free], '2026-12-09').allowed, true);
  const last = ask([free]);
  assert.equal(last.allowed, true);
  assert.equal(last.cardNotRequiredUntil, '2026-12-10');
  assert.equal(last.manualPayment, false);
  assert.deepEqual(ask([free], '2026-12-11').reasons, ['no_payment_method']);
  assert.equal(ask([free], '2026-12-11').cardNotRequiredUntil, undefined);

  // Not this student's membership, another school, an ended membership, or a second paying one.
  assert.deepEqual(ask([{ ...free, linked: false }]).reasons, ['no_payment_method']);
  assert.deepEqual(ask([active, { ...free, linked: false }]).reasons, ['no_payment_method']);
  assert.deepEqual(ask([free], AS_OF, 'verona').reasons, ['no_payment_method']);
  assert.deepEqual(ask([{ ...free, locationId: 'verona' }, active]).reasons, ['no_payment_method']);
  assert.deepEqual(ask([free, active]).reasons, ['no_payment_method']);
  assert.equal(ask([free, { ...active, locationId: 'verona' }]).allowed, true);
  assert.equal(ask([free, { ...active, status: 'cancelled' }]).allowed, true);
  assert.deepEqual(ask([{ ...free, status: 'cancelled' }, active]).reasons, ['no_payment_method']);

  // Past due is untouched, and a date that is not a date is no date.
  const debt = [obligation({ dueOn: '2026-11-01', declinedOn: '2026-11-01', retryOn: '2026-11-04' })];
  assert.deepEqual(ask([free], AS_OF, 'waunakee', debt).reasons, ['past_due']);
  assert.deepEqual(ask([free], '2026-12-11', 'waunakee', debt).reasons, ['past_due', 'no_payment_method']);
  for (const bad of ['', 'forever', '2026-12-1', 'infinity', null]) assert.equal(cardFreeUntil([{ ...active, cardNotRequiredUntil: bad }], 'waunakee', AS_OF), null);
  assert.equal(cardFreeUntil([free], '', AS_OF), null);
  assert.equal(cardFreeUntil([free], 'waunakee', 'today'), null);
});

test('a visitor and a free trial are not blocked', () => {
  const visitor = evaluateRegistrationEligibility({
    memberStatus: 'active',
    locationId: 'waunakee',
    memberships: [],
    profiles: [],
    obligations: [obligation({ dueOn: '2026-01-01' })],
    asOf: AS_OF,
  });
  assert.equal(visitor.allowed, true);
  assert.equal(visitor.exempt, 'visitor');

  const trial = evaluateRegistrationEligibility({
    memberStatus: 'trial',
    locationId: 'waunakee',
    memberships: [{ ...active, status: 'trial' }],
    profiles: [],
    obligations: [obligation({ dueOn: '2026-01-01' })],
    asOf: AS_OF,
  });
  assert.equal(trial.allowed, true);
  assert.equal(trial.exempt, 'trial');
});

test('only owner, school lead, and ops can override, and the reason is required text', () => {
  assert.equal(canOverrideRegistrationBlock({ role: 'admin' }), true);
  assert.equal(canOverrideRegistrationBlock({ role: 'staff', platformRole: 'school_lead' }), true);
  assert.equal(canOverrideRegistrationBlock({ role: 'staff', platformRole: 'ops' }), true);
  assert.equal(canOverrideRegistrationBlock({ role: 'staff', platformRole: 'front_desk' }), false);
  assert.equal(canOverrideRegistrationBlock({ role: 'staff', platformRole: 'coach' }), false);
  assert.equal(canOverrideRegistrationBlock({ role: 'guardian', platformRole: 'family' }), false);
  assert.equal(cleanOverrideReason('Desk ok'), null);
  assert.equal(cleanOverrideReason('Parent called the school and asked to train today'), 'Parent called the school and asked to train today');
});
