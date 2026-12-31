/**
 * Paying online for an event.
 *
 * Signed in, for a family's own students:
 *   GET  /v1/family/event-checkout/config?school=      public keys for the secure card form
 *   POST /v1/family/event-checkout/quote               what it costs, and the saved ways to pay
 *   POST /v1/family/event-checkout/pay                 charge once and sign up
 *   GET  /v1/family/event-checkout/:key                what happened to that payment
 *   POST /v1/family/event-registrations/:id/cancel     give the spot back; never refunds
 *
 * On the event link, with no login, for one person at the non-member price:
 *   GET  /v1/public/events/:slug/pay-config
 *   POST /v1/public/events/:slug/pay-quote
 *   POST /v1/public/events/:slug/pay
 *   GET  /v1/public/events/:slug/orders/:key
 *
 * Only for a school whose owner turned it on. Everywhere else a paid event still says to call.
 *
 * The browser names people, a price option, a code, and a way to pay. Every price, the card
 * fee, the school, and its Authorize.net account are read here. The total the family saw is
 * sent back, and a different one is shown again instead of charged. `key` is one press of Pay:
 * the same key never charges twice, and an answer nobody knows is "being checked", never paid
 * and never tried again.
 */
import type { Actor } from './auth.ts';
import { merchantAccountFor } from './billing.ts';
import { chargeStoredProfile, type CollectEnv, type CollectResult } from './billing-collect.ts';
import { priceCharge, type PayMethod } from './billing-rules.ts';
import { findCardPayload } from './card-guard.ts';
import { borrowedMethod, savedAtLabel } from './goninja-card.ts';
import { chicagoToday } from './dates.ts';
import { deskEventPayments } from './desk-due.ts';
import type { Queryable } from './payment-link.ts';
import { applyDiscounts, loadDiscounts, normalizeCode } from './discounts.ts';
import { CrmError } from './errors.ts';
import { emailSignup, noteSignup, onlyTyped, orderSignupEmail, type SignupEmail } from './event-signup-email.ts';
import { closeStillOnRoster } from './event-money-notes.ts';
import { validateEventFormData } from './event-custom-fields.ts';
import { eventBookingEnabled } from './event-links.ts';
import {
  beingChecked, holdEventSeats, loadEventOrder, ORDER_MONEY_BACK, promoUses, readEventOrder, schoolsTakingEventPayments, settleEventOrder, studentsBeingPaid,
  type EventOrder, type EventOrderDraft, type OrderAttendee, type OrderQuote,
} from './event-orders.ts';
import { lockEventForSignup } from './event-seats.ts';
import { hasOwnMerchantLogin, merchantCredentials } from './authorize.ts';
import { priceNotSet, refuseSoldOnGoNinja } from './event-open.ts';
import { MAX_CHILDREN, basePriceCents, cleanEmail, cleanName, closedOnThisPage, guestChildren, membersOnlyEvent, openPrice, priceOptions, tiersForBuyer, type Buyer, type PublicEvent } from './events-public.ts';
import { sqlClaimStore, type ClaimStore } from './gateway-claim.ts';
import { refuseEventOnHold } from './hold-gate.ts';
import { assertMemberCanRegisterEvent } from './home-school.ts';
import { addedPersonName } from './family-logins.ts';
import { assertFamilyRate, guardianFamilies, parentFamilies } from './member-payment-methods.ts';
import { schoolName, type FollowUpDeps } from './payment-followup.ts';
import { boughtBy, mayShowBought, payerOf, walletOf } from './payer-scope.ts';
import { methodsFor } from './payment-method-service.ts';
import { addPaymentTask } from './payment-tasks.ts';
import { recordGatewayPayment, splitCents, type GatewayPayment } from './payments-ledger.ts';
import { lockPayment } from './money-back.ts';
import { assertCanCharge, loadMerchantFee, savedMethodLabel } from './pos-method.ts';
import { isPrivateLessonRow, timeOf } from './private-lessons.ts';
import { readScheduleNow } from './private-lesson-schedule.ts';
import { lessonForCheckout, type LessonQuote } from './private-lesson-rules.ts';
import { assertCaptcha, assertRateLimit, type PublicGuardEnv } from './public-guard.ts';
import { assertUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { getRegistrationEligibility, registrationBlockMessage } from './registration-eligibility.ts';
import { emailSaleReceipt } from './sale-receipt.ts';
import { textTheSchool } from './school-senders.ts';
import { agree, ataSite, choiceOf, dueHere, entryView, personView, studentFacts, visitorFacts, type AgreedEntry, type Facts, type Partner, type Tournament } from './tournament-entries.ts';
import { familyOthers, familyPricesHold, familyTurns } from './tournament-family.ts';
import { tournamentSpotGone } from './tournament-money.ts';
import { feeInLines, withFamilyPrice } from './tournament-rules.ts';
import { agreePaid, alreadyPaidGuest, chooseBy, loadPrepaid, paidListOn, paidView, picksClosed, picksOpen, lastDay, savePicks, type Prepaid } from './tournament-paid.ts';
import { loadAcceptPublicConfig, readOpaqueData, type VaultEnv } from './staff-payment-vault.ts';

export type CheckoutEnv = CollectEnv & VaultEnv & PublicGuardEnv & {
  EVENT_PUBLIC_BOOKING_ENABLED?: string;
  EVENT_REGISTRATION_ENABLED?: string;
};
export type CheckoutDeps = { fetch?: typeof fetch; followUp?: FollowUpDeps };
type Answer = { status: number; body: Record<string, unknown> };

const PAYS_PER_HOUR = 10;
const NOTHING = 'Nothing was charged.';
const refuse = (status: number, code: string, message: string) => new CrmError(status, code, message);
const money = (cents: number) => '$' + (cents / 100).toFixed(2);

// ---------------------------------------------------------------------------
// Which school takes the money, and whether it does so online.
// ---------------------------------------------------------------------------

/** What a payment needs to know about an event and the public view does not carry. */
async function eventRules(db: Sql, eventId: string): Promise<Record<string, unknown>> {
  return (await db.query(
    `select location_id, all_schools, show_in_lvlup_member_portal, brand, name, instructor_id, starts_on::text as day, start_time::text as time
       from events where id = $1`, [eventId])).rows[0] || {};
}

/** The school that is paid: the one that hosts it, or for an event at every school, the students' own. */
function payingSchool(event: PublicEvent, homes: string[]): string | null {
  if (event.locationId) return event.locationId;
  const own = [...new Set(homes)];
  if (own.length !== 1 || own[0].startsWith('goninja') !== (event.brand === 'goninja')) return null;
  return own[0];
}

const callSchool = (message = 'Call the school to sign up and pay for this event.') =>
  refuse(409, 'call_school', `${message} Nothing was booked.`);

/** Families can pay for this event here and now, at this school's own Authorize.net account. */
export async function takesPayment(db: Sql, env: CheckoutEnv | undefined | null, school: string | null): Promise<boolean> {
  return !!school && (await schoolsTakingPayment(db, env)).has(school);
}

/** Switched on by the owner, and with a card account of its own. */
export async function schoolsTakingPayment(db: Sql, env: CheckoutEnv | undefined | null): Promise<Set<string>> {
  if (env?.BILLING_CHARGES_ENABLED !== '1') return new Set();
  return new Set([...await schoolsTakingEventPayments(db)].filter(school => hasOwnMerchantLogin(env, merchantAccountFor(school).merchantLocationId)));
}

/** The school a guest pays. A tournament for every school names one. */
const publicSchool = (event: PublicEvent): string | null => event.locationId || event.tournament?.rules.visitorSchool || null;

/** On the public link: someone who is not signed in would pay, and this school takes it online. */
export async function publicPaymentOn(db: Sql, env: CheckoutEnv | undefined, event: PublicEvent): Promise<boolean> {
  const rules = event.tournament?.rules;
  if (rules && !(event.tournament!.open && rules.visitors && rules.paidTo === 'lvlup' && rules.groups.some(group => group.who.includes('visiting')))) return false;
  // Moved to a Go Ninja school after it was set up. Tournaments are only for LVLUP.
  if (rules && (event.brand === 'goninja' || publicSchool(event)?.startsWith('goninja'))) return false;
  const options = tiersForBuyer(event, 'guest');
  const prices = options.length ? options.map(tier => tier.amountCents) : [event.nonMemberPriceCents];
  if (event.membersOnly || closedOnThisPage(event) || !prices.some(price => price != null && price > 0) || !eventBookingEnabled(env)) return false;
  return takesPayment(db, env, publicSchool(event));
}

async function payConfig(pool: SqlPool, env: CheckoutEnv, school: string | null, deps: CheckoutDeps, instead = 'Please call the school.'): Promise<Answer> {
  const config = await takesPayment(pool, env, school) ? await loadAcceptPublicConfig(pool, env, school!, { fetch: deps.fetch }) : null;
  // The card form has to belong to the account the charge goes to.
  const ready = !!config?.clientKeyConfigured && config.apiLoginId === merchantCredentials(env, merchantAccountFor(school!).merchantLocationId).apiLoginId;
  return {
    status: 200,
    body: {
      environment: config?.environment ?? null,
      apiLoginId: ready ? config!.apiLoginId : '',
      clientKey: ready ? config!.clientKey : '',
      ready,
      message: ready ? null : `Cards cannot be taken online for this school right now. ${instead}`,
    },
  };
}

// ---------------------------------------------------------------------------
// The price.
// ---------------------------------------------------------------------------

type Person = { memberId: string | null; name: string; age: string | null; entry?: AgreedEntry | null };
type Order = {
  event: PublicEvent;
  school: string;
  merchant: string;
  buyer: Buyer;
  people: Person[];
  tierId: string | null;
  familyId: string | null;
  email: string | null;
  code: unknown;
  /** The other date of a tournament package, when somebody took it. */
  second?: Partner | null;
  /** A student's own login, which may choose events that are paid and never sees a card of the family. */
  noCards?: true;
  /** A private lesson: one student, its own rule about cancelling, and it is booked while it is not published. */
  lesson?: LessonQuote;
};
type Quote = OrderQuote & { people: OrderAttendee[]; discountId: string | null; promoError: string | null };

function pickTier(event: PublicEvent, buyer: Buyer, value: unknown): string | null {
  const id = value == null || value === '' ? null : String(value);
  if (id && !event.tiers.some(tier => tier.id === id)) {
    throw refuse(400, 'bad_tier', `The price options for this event changed. ${NOTHING} ${tiersForBuyer(event, buyer).length ? 'Choose one again.' : 'Look at the new price.'}`);
  }
  if (id) basePriceCents(event, buyer, id);
  else if (tiersForBuyer(event, buyer).length) throw refuse(400, 'choose_tier', 'Choose a price option.');
  return id;
}

/** A page opened before staff changed the options gets today's with the refusal, so it can show them. */
async function withOptions(event: PublicEvent, buyer: Buyer, run: () => Promise<Answer>): Promise<Answer> {
  try {
    return await run();
  } catch (err) {
    if (!(err instanceof CrmError) || (err.code !== 'bad_tier' && err.code !== 'choose_tier')) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message }, tiers: priceOptions(event, buyer) } };
  }
}

/** Everyone's price, any code they typed, and the fee this school passes on for that way of paying. */
async function quoteFor(db: Sql, order: Order, method: PayMethod): Promise<Quote> {
  const { event, school, people } = order;
  // A tournament has a price for each person, from the events they picked. Everything else has one for all.
  const prices = people.map(person => {
    const cents = person.entry ? dueHere(person.entry) : basePriceCents(event, order.buyer, order.tierId);
    if (cents == null) throw priceNotSet(NOTHING);
    return cents;
  });
  const subtotalCents = prices.reduce((sum, cents) => sum + cents, 0);
  // The owner's rule: a promo code never makes a tournament's fee smaller. The fee is taken out of what a code
  // can reduce, so a code in percent, in dollars, or bigger than the events still leaves the whole fee to pay.
  const fixed = people.map((person, index) => (person.entry ? Math.min(prices[index], feeInLines(person.entry.rules, person.entry.lines)) : 0));
  const canGoOff = prices.map((cents, index) => cents - fixed[index]);
  const code = normalizeCode(order.code);
  let off = people.map(() => 0);
  let discountId: string | null = null;
  let promoLabel: string | null = null;
  let promoError: string | null = null;
  if (code && subtotalCents > 0 && !canGoOff.some(cents => cents > 0)) {
    promoError = 'A promo code cannot be used on the fee. It is all there is to pay here.';
  } else if (code && subtotalCents > 0) {
    // Only the code they typed. Automatic discounts are for memberships and are never guessed here.
    const catalog = (await loadDiscounts(db, { locationId: school, brand: event.brand, code }))
      .filter(discount => discount.trigger === 'code' && !discount.deferred);
    const uses = catalog[0] ? await promoUses(db, catalog[0].id, order) : { total: 0, mine: 0 };
    const result = applyDiscounts(
      { lines: people.map((_, index) => ({ lineId: String(index), kind: 'event', amountCents: canGoOff[index] })), locationId: school, brand: event.brand, code },
      {
        on: chicagoToday(), customerStatus: order.buyer === 'member' ? 'existing' : 'new',
        totalRedemptions: catalog[0] ? { [catalog[0].id]: uses.total } : {}, customerRedemptions: catalog[0] ? { [catalog[0].id]: uses.mine } : {},
      },
      catalog.slice(0, 1),
    );
    const applied = result.applied[0];
    if (applied) {
      off = result.lines.map((line, index) => Math.min(line.discountCents, canGoOff[index]));
      discountId = applied.discountId;
      promoLabel = applied.label || code;
    } else {
      promoError = 'That promo code does not work for this event.';
    }
  }
  const due = off.map((cents, index) => prices[index] - cents);
  const dueCents = due.reduce((sum, cents) => sum + cents, 0);
  const feeCents = dueCents > 0
    ? (await priceCharge({ listCents: dueCents, method, locationId: school, fee: await loadMerchantFee(db, order.merchant) })).feeCents
    : 0;
  const fees = splitCents(feeCents, due);
  const when = await eventRules(db, event.id);
  return {
    eventName: event.name,
    startsOn: when.day == null ? null : String(when.day),
    startTime: timeOf(when.time),
    tierName: event.tiers.find(tier => tier.id === order.tierId)?.name ?? null,
    people: people.map((person, index) => ({
      ...person, listCents: prices[index], discountCents: off[index], feeCents: fees[index], totalCents: due[index] + fees[index],
      ...(discountId && fixed[index] ? { fixedCents: fixed[index] } : {}),
    })),
    subtotalCents, discountCents: subtotalCents - dueCents, feeCents, totalCents: dueCents + feeCents, discountId, promoLabel, promoError,
    ...(order.second ? { secondDate: { name: order.second.name, startsOn: order.second.startsOn } } : {}),
  };
}

const quoteView = ({ discountId: _, ...quote }: Quote) => ({
  ...quote, people: quote.people.map(({ entry, ...person }) => (entry ? { ...person, entry: entryView(entry) } : person)),
});

// ---------------------------------------------------------------------------
// Charging.
// ---------------------------------------------------------------------------

type PayWith = {
  method: PayMethod;
  label: string | null;
  brand: string | null;
  last4: string | null;
  /** Set when it is saved at an LVLUP school and pays Go Ninja. Without it the school's own account is charged. */
  account?: string;
  customerProfileId?: string;
  paymentProfileId?: string;
  opaqueData?: { dataDescriptor: string; dataValue: string };
};

/** The claim is saved together with the seats, so a card is only charged for a spot that is held. */
function seatClaimStore(pool: SqlPool, draft: EventOrderDraft): ClaimStore {
  return {
    ...sqlClaimStore(pool),
    insertPending: async row => {
      // A lesson: the staff schedule is read before the locks are taken, so none of them waits on it.
      if (draft.lesson) await readScheduleNow(pool);
      return withTx(pool, async client => {
      if (await holdEventSeats(client, draft) === 'exists') return 'exists';
      // The event is locked now. The family price each person was shown still has to be theirs.
      await familyPricesHold(client, draft);
      return sqlClaimStore(client).insertPending(row);
      });
    },
  };
}

/** Authorize.net's reason in plain words. Its own text is for merchants. */
export function declineReason(result: Pick<CollectResult, 'failureCode'>): string {
  const reason: Record<string, string> = {
    2: 'The bank said no to this payment.', 3: 'The bank said no to this payment.', 4: 'The bank said no to this payment.',
    6: 'The card number is not right.', 7: 'The expiration date is not right.', 8: 'The card has expired.',
    27: 'The billing ZIP code does not match the card.', 44: 'The security code is not right.', 45: 'The security code or ZIP code is not right.',
    65: 'The security code is not right.', 78: 'The security code is not right.',
    E00114: 'The card form timed out. Enter the card again.', E00040: 'That saved card is no longer available. Use another one.',
  };
  return reason[String(result.failureCode || '')] || 'The payment did not go through.';
}

function whyDeclined(result: Pick<CollectResult, 'failureCode'>, label: string, askSchool: string): string {
  return `${label} was not charged. ${declineReason(result)} Nothing was booked. Try another card, or ${askSchool}.`;
}

/** A signed-in family is told to call. The public page has no numbers to call, so a guest is told to text. */
const askSchool = (order: Pick<EventOrder, 'familyId' | 'locationId'>) => (order.familyId ? 'call the school' : textTheSchool(order.locationId));

const CHECKING = 'Your payment is being checked. Do not pay again. Your spot is held while the school finds out if it went through.';

/** What the buyer sees, the same on the first answer, a second press, or a reload. */
function orderAnswer(order: EventOrder, declined?: string): Answer {
  const { quote } = order;
  const label = order.methodLabel || 'Your card';
  const body: Record<string, unknown> = {
    status: order.status,
    charged: order.status === 'paid' && quote.totalCents > 0,
    receipt: {
      eventId: order.eventId, eventName: quote.eventName, startsOn: quote.startsOn, startTime: quote.startTime, schoolName: schoolName(order.locationId),
      tierName: quote.tierName, people: order.attendees.map(person => ({ name: person.name, amountCents: person.listCents, ...(person.entry ? { entry: entryView(person.entry) } : {}) })),
      ...(quote.secondDate ? { secondDate: quote.secondDate } : {}),
      subtotalCents: quote.subtotalCents, discountCents: quote.discountCents, promoLabel: quote.promoLabel, feeCents: quote.feeCents, totalCents: quote.totalCents,
      methodLabel: quote.totalCents > 0 ? order.methodLabel : null, invoiceNumber: order.invoiceNumber, paidOn: order.createdOn,
    },
  };
  if (order.status === 'paid') return { status: 200, body };
  if (order.status === 'checking') return { status: 202, body: { ...body, message: CHECKING } };
  return { status: 402, body: { ...body, error: { code: 'charge_declined', message: declined || `${label} was not charged. Nothing was booked. Try another card, or ${askSchool(order)}.` } } };
}

/** The same, with what happened to the email about it. That part is only words: a problem reading it changes nothing. */
async function orderAnswered(pool: SqlPool, deps: CheckoutDeps, order: EventOrder, now: SignupEmail | null = null): Promise<Answer> {
  const answer = orderAnswer(order);
  const confirmation = now || await orderSignupEmail(pool, deps.followUp, order).catch(() => null);
  if (!confirmation) return answer;
  return { ...answer, body: { ...answer.body, confirmation: order.familyId ? confirmation : onlyTyped(confirmation, order.buyerEmail) } };
}

function claimKeyFor(value: unknown): string {
  const key = String(value ?? '').trim();
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(key)) throw refuse(400, 'idempotency_required', `Refresh the page and try again. ${NOTHING}`);
  return `event:${key}`;
}

/** A family's payment, for one of its logins. With two payers it is only for the parent who paid. */
async function isTheirs(db: Queryable, actor: Actor, order: EventOrder): Promise<boolean> {
  if (!order.familyId || !actor.familyIds.includes(order.familyId)) return false;
  if (mayShowBought(await payerOf(db, actor, order.familyId), order.payerGuardianId)) return true;
  // Paid by a login the CRM could not match to one parent.
  return !order.payerGuardianId && !!actor.email && order.buyerEmail.toLowerCase() === actor.email.toLowerCase();
}

/** Someone else's payment under this key is never shown. */
function assertSameOrder(order: EventOrder, eventId: string, mine: boolean): void {
  if (order.eventId !== eventId || !mine) throw refuse(409, 'key_in_use', `Refresh the page and start again. ${NOTHING}`);
}

async function chargeOrder(pool: SqlPool, env: CheckoutEnv, deps: CheckoutDeps, order: Order, pay: PayWith | null, input: {
  claimKey: string; expectedTotalCents: unknown; expectedHostCents: unknown; formData: Record<string, string>;
  buyerName: string | null; buyerPhone: string | null; recordedBy: string; payerGuardianId: string | null;
}): Promise<Answer> {
  const { event, school } = order;
  const merchant = pay?.account || order.merchant;
  const method = pay?.method ?? 'card';
  const quote = await quoteFor(pool, order, method);
  if (quote.promoError) return { status: 409, body: { error: { code: 'promo_invalid', message: `${quote.promoError} ${NOTHING} Take it out and try again.` }, quote: quoteView(quote) } };
  if (Number(input.expectedTotalCents) !== quote.totalCents || input.expectedTotalCents == null) {
    return { status: 409, body: { error: { code: 'total_changed', message: `The price changed. The total is now ${money(quote.totalCents)}. ${NOTHING} Look it over and press Pay again.` }, quote: quoteView(quote) } };
  }
  // Money for the host is not charged here, so the total above is $0 whatever the price is. They still have to have seen the price.
  const host = quote.people.filter(person => person.entry?.paidTo === 'host');
  const hostCents = host.reduce((sum, person) => sum + person.entry!.totalCents, 0);
  if (host.length && Number(input.expectedHostCents ?? NaN) !== hostCents) {
    return { status: 409, body: { error: { code: 'total_changed', message: `The price changed. It is now ${money(hostCents)}, and you pay it to the host. Nothing was booked. Look it over and sign up again.` }, quote: quoteView(quote) } };
  }
  const invoiceNumber = `evt${input.claimKey.slice(6).replace(/[^A-Za-z0-9]/g, '').slice(-17)}`;
  const { people, discountId, promoError: _, ...agreed } = quote;
  const draft: EventOrderDraft = {
    claimKey: input.claimKey, eventId: event.id, locationId: school, merchantLocationId: merchant, familyId: order.familyId, payerGuardianId: input.payerGuardianId,
    buyerName: input.buyerName, buyerEmail: order.email || '', buyerPhone: input.buyerPhone, attendees: people, tierId: order.tierId, discountId, secondEventId: order.second?.id ?? null,
    formData: input.formData, quote: agreed, invoiceNumber, methodLabel: pay?.label ?? null, last4: pay?.last4 ?? null,
    ...(order.lesson ? { lesson: true as const } : {}),
  };
  if (quote.totalCents === 0) {
    if (draft.lesson) await readScheduleNow(pool);
    const { saved, note } = await withTx(pool, async client => {
      const held = await holdEventSeats(client, draft) === 'held';
      if (held) await familyPricesHold(client, draft);
      const saved = (await settleEventOrder(client, draft.claimKey, { charged: true, transactionId: null }))!;
      const seats = held ? (await client.query(`select id::text as id, status from event_registrations where order_id = $1`, [saved.id])).rows : [];
      return { saved, note: await noteSignup(client, deps.followUp, { eventId: event.id, saved: seats as Array<{ id: string; status: string }>, email: draft.buyerEmail, ordered: true }) };
    });
    return orderAnswered(pool, deps, saved, note ? await emailSignup(pool, deps.followUp, note) : null);
  }
  if (!pay) throw refuse(400, 'method_required', `Choose how to pay. ${NOTHING}`);
  await assertCanCharge(pool, env, { merchantLocationId: merchant, schoolAccount: order.merchant });
  const on = chicagoToday();
  const label = pay.label || 'Your card';
  const payment: GatewayPayment = {
    claimKey: draft.claimKey, locationId: school, merchantLocationId: merchant, memberId: people[0].memberId, familyId: order.familyId, payerGuardianId: input.payerGuardianId, paidOn: on,
    method, methodLabel: pay.label, invoiceNumber, customerProfileId: pay.customerProfileId, paymentProfileId: pay.paymentProfileId,
    brand: pay.brand, last4: pay.last4, source: 'event', recordedBy: input.recordedBy,
    note: order.familyId ? null : `Paid online by ${input.buyerName} (${order.email})`,
    lines: people.map(person => ({
      category: order.lesson ? 'private_lessons' : school.startsWith('goninja') ? 'gn_events' : 'events', description: `${event.name}, ${person.name}`,
      amountCents: person.listCents - person.discountCents, feeCents: person.feeCents, refId: event.id,
    })),
  };
  let result: CollectResult;
  try {
    // The buyer sees the answer, so a decline is final and is never retried later.
    result = await chargeStoredProfile({ ...env, PAYMENT_DUNNING_ENABLED: '0', BILLING_DECLINE_RETRY_DELAY: '' }, {
      idempotencyKey: draft.claimKey, customerProfileId: pay.customerProfileId, paymentProfileId: pay.paymentProfileId, opaqueData: pay.opaqueData,
      listCents: quote.subtotalCents - quote.discountCents, invoiceNumber, locationId: school, merchantLocationId: merchant, method,
      fee: await loadMerchantFee(pool, order.merchant), runOn: on, detail: payment,
    }, { store: seatClaimStore(pool, draft), fetch: deps.fetch });
  } catch (err) {
    // A database problem after the card was sent. The order says it is being checked.
    const saved = await loadEventOrder(pool, draft.claimKey).catch(() => null);
    if (saved) return orderAnswer(saved);
    throw err;
  }
  if (result.charged) {
    const last4 = result.last4 || pay.last4;
    const brand = result.brand && pay.opaqueData ? result.brand : pay.brand;
    const methodLabel = pay.opaqueData ? savedMethodLabel(brand, last4, 'card') : pay.label;
    const { paymentRef } = await recordGatewayPayment(pool, { ...payment, methodLabel, brand, last4, transactionId: result.transactionId });
    const saved = await withTx(pool, client => settleEventOrder(client, draft.claimKey, { charged: true, transactionId: result.transactionId, methodLabel, last4 }))
      .catch(err => {
        // The claim is approved, so the next look at this order, or the daily job, finishes it.
        console.error(JSON.stringify({ event: 'event_order_settle_failed', claimKey: draft.claimKey, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
        return null;
      });
    // To the email whoever paid gave, or signed in with.
    if (saved) await emailSaleReceipt(pool, deps.followUp, paymentRef, undefined, true);
    if (saved) return orderAnswered(pool, deps, saved);
  }
  const unknown = result.charged || result.unconfirmed === true || result.inFlight || result.staffReason === 'unconfirmed';
  if (!unknown) await withTx(pool, client => settleEventOrder(client, draft.claimKey, { charged: false }));
  return orderAnswer((await readEventOrder(pool, draft.claimKey))!, whyDeclined(result, label, askSchool(draft)));
}

// ---------------------------------------------------------------------------
// Signed-in families.
// ---------------------------------------------------------------------------

type FamilyPeople = Array<{ id: string; familyId: string | null; firstName: string; lastName: string; locationId: string }>;

/** Read again on every call: who they are, that they may go, and which school is paid. */
async function familyOrder(pool: SqlPool, env: CheckoutEnv, actor: Actor, shown: PublicEvent, members: FamilyPeople, body: Record<string, unknown>): Promise<Order & { choices?: TournamentChoices }> {
  let event = shown;
  const rules = await eventRules(pool, event.id);
  const lesson = isPrivateLessonRow(rules as { instructor_id: unknown; name: unknown });
  if (event.tournament?.rules.paidTo === 'ata') throw ataSite();
  const paid = event.tournament && await paidListOn(pool) ? await loadPrepaid(pool, event.id, members.map(member => member.id)) : new Map<string, Prepaid>();
  // They paid long ago and have a spot. Sign-up that has not opened, or is closed, is not about them.
  const allPaid = paid.size === members.length;
  if (!lesson) {
    await refuseSoldOnGoNinja(pool, { location_id: event.locationId, event_type: event.eventType, name: event.name });
    if (!allPaid) openPrice(event, 'member', null, `${NOTHING} Nothing was booked.`);
  }
  const { tournament } = event;
  const named = members.map(member => ({ memberId: member.id, name: `${member.firstName} ${member.lastName}`.trim(), age: null }));
  // Everybody already paid, and nothing costs more: no money moves, so no card, no bill, and no paying school stands in the way.
  const oneFamily = members.every(member => member.familyId && member.familyId === members[0].familyId) ? members[0].familyId : null;
  const early = tournament && allPaid ? await familyChoices(pool, tournament, named, body.entries, event.id, paid, oneFamily) : null;
  const free = !!early && early.every(one => !one.entry?.totalCents);
  const homes = members.map(member => member.locationId);
  let school = payingSchool(event, homes);
  if (early && !school && event.brand !== 'goninja' && !homes.some(home => home.startsWith('goninja'))) {
    if (!free) throw refuse(409, 'one_school', `These students are at different schools. Choose for one student at a time. ${NOTHING}`);
    school = homes[0];
  }
  if (tournament && ((!tournament.open && !allPaid) || !school || school.startsWith('goninja'))) throw callSchool('Call the school to sign up for this tournament.');
  // A host that takes the money itself: nothing is charged here, so the school needs no card account.
  const payHost = tournament?.rules.paidTo === 'host';
  // A private lesson is paid here only while its switch is on. Off, this throws the same "call the school" as before.
  const booked = lesson ? await lessonForCheckout(pool, event, members.length) : null;
  if (lesson && !booked) throw callSchool();
  if (booked) event = booked.event;
  if (env.EVENT_REGISTRATION_ENABLED !== '1' || !(payHost || allPaid || await takesPayment(pool, env, school))) throw callSchool();
  // A student with a login of their own chooses what was paid for them. Paying stays with a parent or guardian.
  const self = !!early && members.every(member => member.id === actor.memberId);
  const families = await guardianFamilies(pool, actor).catch(err => {
    if ((err as CrmError).code !== 'guardian_only') throw err;
    if (self) return [] as string[];
    if (early) throw refuse(403, 'guardian_only', `This login cannot choose for ${named.map(person => person.name).join(' and ')}. A parent or guardian on the account can sign in and choose. Nothing was changed.`);
    throw refuse(403, 'guardian_only', 'This login cannot pay online. A parent or guardian on the account can sign in and pay, or call the school to sign up and pay.');
  });
  const own = [...new Set(members.map(member => member.familyId))];
  if (own.length !== 1 || !own[0]) throw refuse(409, 'one_family', 'These students are on different family accounts. Sign them up one family at a time.');
  const guardian = families.includes(own[0]);
  if (!guardian && !self) throw refuse(404, 'not_found', 'Not found.');
  if (!guardian && !free) throw refuse(403, 'guardian_only', `This login cannot pay online. A parent or guardian on the account can sign in and pay. Or take the extra event off and save the rest. ${NOTHING}`);
  for (const member of members) {
    assertMemberCanRegisterEvent(member, rules);
    // They pay on this screen, so no card has to be saved first. Most families from another school have none at the school that hosts it.
    // A bill that is late has nothing to do with events that were paid long ago.
    const gate = free ? null : await getRegistrationEligibility(pool, member.id, { locationId: school!, requirePaymentMethod: false });
    if (gate && !gate.allowed) throw refuse(409, registrationBlockMessage(gate.reasons).code, registrationBlockMessage(gate.reasons).message);
    await refuseEventOnHold(pool, { id: member.id, name: `${member.firstName} ${member.lastName}`.trim() }, { type: event.eventType, firstDay: rules.day, lesson, locationId: event.locationId });
  }
  const base = {
    event, school: school!, merchant: merchantAccountFor(school!).merchantLocationId, buyer: 'member' as const, familyId: own[0], email: actor.email, code: booked ? null : body.promoCode, ...(guardian ? {} : { noCards: true as const }),
    // No promo code on a private lesson: the price is the instructor's rate.
    ...(booked ? { lesson: booked.lesson } : {}),
  };
  if (!tournament) return { ...base, people: named, tierId: pickTier(event, 'member', body.tierId) };
  const choices = early ?? await familyChoices(pool, tournament, named, body.entries, event.id, paid, oneFamily);
  // Only events that are not covered are paid for here, so only then the school has to take cards.
  if (allPaid && choices.some(one => one.entry && one.entry.totalCents > 0) && !(await takesPayment(pool, env, school))) {
    throw refuse(409, 'call_school', `Your package does not cover all of these events, and this school does not take payment online. ${NOTHING} Take the extra event off, or send the school a message.`);
  }
  const both = choices.filter(one => one.entry?.package);
  if (both.length) {
    // The other date has rules of its own about who may come.
    const other = await eventRules(pool, tournament.partner!.id);
    for (const member of members.filter(row => both.some(one => one.memberId === row.id))) assertMemberCanRegisterEvent(member, other);
  }
  return { ...base, choices, people: named.map((person, index) => ({ ...person, entry: choices[index].entry })), tierId: null, second: both.length ? tournament.partner : null };
}

type TournamentChoices = Array<{ memberId: string; name: string; view: ReturnType<typeof personView>; entry: AgreedEntry | null; prepaid?: Prepaid }>;

/** For each student: what they may enter, read from the CRM, and what they picked. `entries` has one choice for each student id. */
async function familyChoices(db: Sql, tournament: Tournament, people: Array<{ memberId: string; name: string }>, entries: unknown, eventId: string, paid: Map<string, Prepaid>, familyId: string | null): Promise<TournamentChoices> {
  const picked = entries && typeof entries === 'object' ? entries as Record<string, unknown> : {};
  const facts = await studentFacts(db, tournament.rules, people.map(person => person.memberId));
  const days = paid.size ? await chooseBy(db, eventId) : null;
  // The third person of the family, and later ones, in the order they are named. Somebody who paid for a package
  // before the CRM is on the roster already, so they are counted there and have no family price here.
  const signing = people.filter(person => !paid.has(person.memberId)).map(person => person.memberId);
  const others = tournament.rules.family && signing.length ? await familyOthers(db, eventId, familyId, signing) : 0;
  const third = familyTurns(tournament.rules, others, signing.map(id => (facts.get(id) as Facts).who));
  return people.map(({ memberId, name }) => {
    const own = facts.get(memberId) as Facts;
    const prepaid = paid.get(memberId);
    if (prepaid) {
      const picks = choiceOf(picked[memberId]).events;
      if (picks.length && !picksOpen(days!.chooseBy, days!.startsOn)) throw picksClosed(lastDay(days!.chooseBy, days!.startsOn));
      return { memberId, name, view: paidView(tournament, own, prepaid, days!), entry: picks.length ? agreePaid(tournament.rules, own, prepaid, picks) : null, prepaid };
    }
    const family = third[signing.indexOf(memberId)] === true;
    const view = personView({ ...tournament, rules: withFamilyPrice(tournament.rules, family) }, own);
    if (own.goNinja || !view.groups.length) throw refuse(409, 'no_group', `There is no group for ${name} in this tournament. ${NOTHING} Call the school.`);
    const choice = choiceOf(picked[memberId]);
    return { memberId, name, view, entry: choice.events.length ? agree(tournament.rules, own, choice, { partner: tournament.partner, family }) : null };
  });
}

/** Everybody has to pick before there is a price. */
const nobodyPicked = (order: Order) => !!order.event.tournament && order.people.some(person => !person.entry);
const pickEvents = () => refuse(409, 'pick_events', `Check at least one event for each person. ${NOTHING}`);

type FamilyCheckout = {
  action: 'quote' | 'pay'; actor: Actor; event: PublicEvent; members: FamilyPeople; body: Record<string, unknown>;
  pool: SqlPool; env: CheckoutEnv; deps: CheckoutDeps;
};
export const handleFamilyCheckout = (input: FamilyCheckout): Promise<Answer> => withOptions(input.event, 'member', () => familyCheckout(input));

async function familyCheckout(input: FamilyCheckout): Promise<Answer> {
  const { actor, event, body, pool, env, deps } = input;
  if (findCardPayload({ ...body, formData: null })) throw refuse(400, 'card_not_allowed', 'Card numbers are not accepted here.');
  const claimKey = input.action === 'pay' ? claimKeyFor(body.key) : '';
  if (claimKey) {
    // Asked before anything else: the event may have filled up or changed since the first press.
    const earlier = await readEventOrder(pool, claimKey);
    if (earlier) {
      assertSameOrder(earlier, event.id, await isTheirs(pool, actor, earlier));
      return orderAnswered(pool, deps, earlier);
    }
  }
  const order = await familyOrder(pool, env, actor, event, input.members, body);
  const left = await withTx(pool, client => lockEventForSignup(client, event.id, !!order.lesson));
  // With two payers, one parent's card is never offered to the other. A card nobody was named for is offered to neither.
  const scope = await payerOf(pool, actor, order.familyId!);
  const { payerId, closed } = walletOf(scope);
  const methods = (closed || order.noCards ? [] : await methodsFor(pool, { familyId: order.familyId!, schoolId: order.school, payerId })).filter(method => /^\d+$/.test(method.paymentProfileId));
  // Null where each parent has their own cards: another school's card is one of them too.
  const other = closed || order.noCards ? null : await borrowedMethod(pool, order.familyId, order.merchant, chicagoToday());
  const lvlup = other && other !== 'choose' && other.profile ? { ...other, profile: other.profile, label: savedAtLabel(savedMethodLabel(other.profile.brand, other.profile.last4, other.type), other.account) } : null;

  if (input.action === 'quote') {
    // A tournament has no price until everybody has an event.
    const [card, bank] = nobodyPicked(order) ? [null, null] : [await quoteFor(pool, order, 'card'), await quoteFor(pool, order, 'bank')];
    // Somebody who already paid has a spot and is here to choose events, so they are not "already signed up".
    const ids = order.people.filter(person => !order.choices?.some(one => one.memberId === person.memberId && one.prepaid)).map(person => person.memberId);
    const have = (await pool.query(
      `select member_id::text as id, status from event_registrations where event_id = $1 and member_id = any($2::uuid[]) and status <> 'cancelled'`, [event.id, ids])).rows;
    // A payment nobody has an answer to yet holds up everybody on it, also somebody who only added an event.
    for (const id of await studentsBeingPaid(pool as unknown as Queryable, event.id, order.people.map(person => String(person.memberId)))) have.push({ id, status: 'checking' });
    return {
      status: 200,
      body: {
        quote: card && quoteView(card), bankQuote: bank && quoteView(bank),
        ...(order.choices ? { tournament: { people: order.choices.map(({ memberId, name, view }) => ({ memberId, name, ...view })) } } : {}),
        schoolId: order.school, schoolName: schoolName(order.school), familyId: order.familyId,
        // A card can be saved for later only at a school the family goes to, and only by a parent.
        canSaveCard: !closed && !order.noCards && input.members.some(member => member.locationId === order.school) && (await parentFamilies(pool, actor)).includes(order.familyId!),
        methods: [
          ...methods.map(({ id, label, methodType, isDefault, expired }) => ({ id, label, methodType, isDefault, expired })),
          ...(lvlup ? [{ id: lvlup.profile.id, label: lvlup.label, methodType: lvlup.type, isDefault: !methods.some(method => method.isDefault), expired: false }] : []),
        ],
        fields: order.event.customFields,
        tiers: priceOptions(order.event, 'member'),
        // A lesson is one student: taken is taken, and there is no waitlist to join.
        ...(order.lesson ? { lesson: order.lesson } : {}),
        spotsLeft: Number.isFinite(left) ? left : null, full: !order.lesson && left < 1 && ids.length > 0,
        already: have.map(row => ({ memberId: String(row.id), status: String(row.status) })),
        charged: false,
      },
    };
  }

  if (nobodyPicked(order)) throw pickEvents();
  if (order.choices?.every(one => one.prepaid) && order.people.every(person => !person.entry!.totalCents)) return choosePaid(pool, order, body.expectedTotalCents, actor);
  const formData = validateEventFormData(order.event.customFields, body.formData);
  let pay: PayWith | null = null;
  if (lvlup && body.methodId === lvlup.profile.id) {
    pay = {
      method: lvlup.type, label: lvlup.label, brand: lvlup.profile.brand, last4: lvlup.profile.last4, account: lvlup.account,
      customerProfileId: lvlup.profile.customerProfileId, paymentProfileId: lvlup.profile.paymentProfileId,
    };
  } else if (body.methodId) {
    const saved = methods.find(method => method.id === String(body.methodId));
    if (!saved) throw refuse(404, 'method_not_found', `That way to pay is not saved for ${schoolName(order.school)}. ${NOTHING} Choose another one.`);
    if (saved.expired) throw refuse(409, 'card_expired', `${saved.label} has expired. ${NOTHING} Choose another card.`);
    pay = {
      method: saved.methodType, label: saved.label, brand: saved.brand, last4: saved.last4,
      customerProfileId: saved.customerProfileId, paymentProfileId: saved.paymentProfileId,
    };
  } else if (body.opaqueData) {
    pay = { method: 'card', label: null, brand: null, last4: null, opaqueData: readOpaqueData(body) };
  }
  await assertFamilyRate(pool, order.familyId!, 'pay', PAYS_PER_HOUR);
  const named = (await pool.query(
    `select btrim(concat_ws(' ', first_name, last_name)) as name from guardians where lower(email) = lower($1) limit 1`, [actor.email])).rows[0];
  return chargeOrder(pool, env, deps, order, pay, {
    claimKey, expectedTotalCents: body.expectedTotalCents, expectedHostCents: body.expectedHostCents, formData, buyerName: String(named?.name || '') || await addedPersonName(pool, order.familyId, actor.email) || null, buyerPhone: null, recordedBy: actor.email, payerGuardianId: boughtBy(scope),
  });
}

/** Everything they picked is covered: the events are saved. No order, no payment, and nothing to pay. */
async function choosePaid(pool: SqlPool, order: Order, expected: unknown, actor: Actor): Promise<Answer> {
  const quote = await quoteFor(pool, order, 'card');
  if (Number(expected) !== 0 || expected == null) {
    return { status: 409, body: { error: { code: 'total_changed', message: 'The price changed. There is nothing to pay now. Nothing was saved. Look it over and save again.' }, quote: quoteView(quote) } };
  }
  await withTx(pool, async client => {
    // An extra event that is still being paid would write over what is saved now, once the answer is here.
    await lockEventForSignup(client, order.event.id);
    const paying = await studentsBeingPaid(client as unknown as Queryable, order.event.id, order.people.map(person => String(person.memberId)));
    const held = order.people.find(person => paying.has(String(person.memberId)));
    if (held) throw beingChecked(held.name);
    const now = await loadPrepaid(client, order.event.id, order.people.map(person => String(person.memberId)), { lock: true });
    for (const person of order.people) {
      const have = now.get(String(person.memberId));
      const part = person.entry!.prepaid!;
      if (!have || have.id !== part.id || have.coversExtras + have.boughtExtras < part.covered) throw refuse(409, 'total_changed', `What is paid for ${person.name} changed. Nothing was saved. Reload the page and look at it again.`);
      await savePicks(client, have, person.entry!, actor.email);
    }
  });
  return {
    status: 200,
    body: { status: 'saved', charged: false, receipt: { eventId: order.event.id, eventName: quote.eventName, startsOn: quote.startsOn, people: order.people.map(person => ({ name: person.name, amountCents: 0, entry: entryView(person.entry!) })), totalCents: 0 } },
  };
}

export async function readFamilyOrder(pool: SqlPool, actor: Actor, key: string, deps: CheckoutDeps): Promise<Answer> {
  const order = await readEventOrder(pool, claimKeyFor(key));
  if (!order || !(await isTheirs(pool, actor, order))) throw refuse(404, 'not_found', 'No such payment.');
  return orderAnswered(pool, deps, order);
}

export const familyPayConfig = (pool: SqlPool, env: CheckoutEnv, school: string, deps: CheckoutDeps) => payConfig(pool, env, school, deps);

/** What was paid for a spot that is being given up, and what already went back: refunded, returned by the bank, or disputed. */
export type SpotMoney = {
  paidCents: number; paymentCents: number; refundedCents: number; returnedCents: number; disputedCents: number;
  /** What the school still has. */
  leftCents: number;
  people: number;
};

export function spotMoney(paidCents: number, order: { total: unknown; refunded: unknown; returned: unknown; disputed: unknown; seats: unknown }): SpotMoney {
  const paymentCents = Number(order.total) || paidCents;
  const back = (cents: unknown) => (paidCents ? Math.min(paymentCents, Number(cents) || 0) : 0);
  const [refundedCents, returnedCents, disputedCents] = [back(order.refunded), back(order.returned), back(order.disputed)];
  return {
    paidCents, paymentCents, refundedCents, returnedCents, disputedCents, people: Number(order.seats) || 1,
    leftCents: paidCents ? Math.max(0, paymentCents - refundedCents - returnedCents - disputedCents) : 0,
  };
}

/** Money goes back on the whole payment, so with two students it is never pinned on one of them. */
function moneyStory(spot: SpotMoney): string {
  const shared = spot.people > 1;
  if (!spot.paidCents) return '';
  const back = ([[spot.refundedCents, 'refunded'], [spot.returnedCents, 'returned by the bank'], [spot.disputedCents, 'taken back in a card dispute']] as const)
    .filter(([cents]) => cents > 0);
  if (!back.length) return `${money(spot.paidCents)} was paid and has not been refunded.`;
  if (!spot.leftCents && back.length === 1) return `The ${money(spot.paymentCents)} payment${shared ? ` for ${spot.people} people` : ''} was ${back[0][1]}.`;
  const parts = back.map(([cents, how]) => `${money(cents)} of it was ${how}`).join(' and ');
  return shared ? `The payment was ${money(spot.paymentCents)} for ${spot.people} people, and ${parts}.` : `${money(spot.paidCents)} was paid and ${parts}.`;
}

/** The note for staff when a paid spot is given up. Null when the school refunded all of it, because then nothing is left to decide. */
export function givenUpNote(spot: SpotMoney, untouched: string): string | null {
  const story = spot.refundedCents || spot.returnedCents || spot.disputedCents ? `${moneyStory(spot)} That was before the spot was given up.` : untouched;
  const dispute = spot.disputedCents ? ' The dispute still has to be answered in Authorize.net.' : '';
  if (spot.leftCents) return `${story} Decide about the money and tell the family.${dispute}`;
  return spot.returnedCents || spot.disputedCents ? `${story} There is nothing to refund. Decide if they still owe anything.${dispute}` : null;
}

/**
 * What the private lesson rule says about one cancel, asked inside the cancel's own transaction with the
 * lesson row locked. It throws when the family may not cancel. `owed`: the rule gives the money back.
 */
export type LessonCancelRule = (client: Sql, at: { registrationId: string; eventId: string }) => Promise<{ owed: boolean; why: string }>;

/**
 * A family gives a spot back. Money is never moved: the school is told, and so is the family.
 * A private lesson is canceled here only with its rule (private-lesson-family.ts). Without one it is "call the school", as before.
 */
export async function cancelFamilyRegistration(pool: SqlPool, actor: Actor, memberIds: string[], registrationId: string, lessonRule?: LessonCancelRule): Promise<Answer> {
  const id = assertUuid(registrationId);
  return withTx(pool, async client => {
    const found = (await client.query(`select event_id from event_registrations where id = $1 and member_id = any($2::uuid[])`, [id, memberIds])).rows[0];
    if (!found) throw refuse(404, 'not_found', 'That sign-up was not found.');
    // The event first, then the sign-up: the same order every other writer takes.
    const event = (await client.query(
      `select name, location_id, coalesce(starts_on, ends_on)::text as day, instructor_id from events where id = $1 for update`, [found.event_id])).rows[0];
    // A refund that staff are sending is saved before or after this, never in between, so their note is never wrong.
    for (const paid of (await client.query(
      `select distinct p.payment_ref from manual_payments p
        where p.entry_type = 'payment' and (p.ref_id = $1::text or p.claim_key = (select o.claim_key from event_orders o join event_registrations r on r.order_id = o.id where r.id = $1::uuid))
        order by 1`, [id])).rows) await lockPayment(client, String(paid.payment_ref));
    const row = (await client.query(
      `select r.status, r.event_id::text as event_id, r.source, r.member_id, m.family_id::text as family_id, r.order_id, o.payer_guardian_id::text as payer_id, r.payment_status, r.amount_paid_cents, m.location_id as home, btrim(concat_ws(' ', m.first_name, m.last_name)) as name,
              o.method_label, o.invoice_number, o.total_cents, o.seats, ${ORDER_MONEY_BACK}, (select p.payment_ref from manual_payments p where p.claim_key = o.claim_key and p.entry_type = 'payment' limit 1) as payment_ref
         from event_registrations r join members m on m.id = r.member_id left join event_orders o on o.id = r.order_id
        where r.id = $1 for update of r`, [id])).rows[0];
    // It was moved to another time between the first look and the lock: the row locked above is not its event any more.
    if (String(row.event_id) !== String(found.event_id)) throw refuse(409, 'moved', 'This sign-up was just moved to another time. Look at it again. Nothing was changed.');
    if (row.status === 'cancelled') return { status: 200, body: { cancelled: true, already: true, message: 'This sign-up is already canceled.' } };
    const isLesson = isPrivateLessonRow(event as { instructor_id: unknown; name: unknown });
    if (row.source != null || (isLesson && !lessonRule)) throw refuse(409, 'call_school', 'Call the school to cancel this one. Nothing was changed.');
    // A lesson goes by the hour, and by its own rule.
    const lesson = isLesson ? await lessonRule!(client, { registrationId: id, eventId: String(found.event_id) }) : null;
    if (!lesson && event.day && String(event.day) <= chicagoToday()) throw refuse(409, 'too_late', 'It is too late to cancel this online. Call the school. Nothing was changed.');
    await client.query(`update event_registrations set status = 'cancelled' where id = $1`, [id]);
    if (row.status === 'registered') await client.query(`update events set registered = greatest(coalesce(registered, 0) - 1, 0) where id = $1`, [found.event_id]);
    await closeStillOnRoster(client as unknown as Queryable, id);
    // Taken at the register from the roster, when it was not paid online.
    const desk = row.order_id ? undefined : (await deskEventPayments(client as unknown as Queryable, [id])).get(id);
    const spot = desk ? spotMoney(desk.totalCents, { total: desk.totalCents, refunded: desk.refundedCents, returned: desk.returnedCents, disputed: desk.disputedCents, seats: 1 })
      : spotMoney(row.order_id && row.payment_status === 'paid' ? Number(row.amount_paid_cents) || 0 : 0, {
        total: row.total_cents, refunded: row.refunded, returned: row.returned, disputed: row.disputed, seats: row.seats,
      });
    const how = String(desk?.methodLabel || row.method_label || '');
    const paymentRef = desk?.paymentRef || row.payment_ref;
    const { paidCents } = spot;
    const scope = row.family_id ? await payerOf(client as unknown as Queryable, actor, String(row.family_id)) : null;
    const shown = !scope || mayShowBought(scope, desk ? desk.payerGuardianId : row.payer_id == null ? null : String(row.payer_id));
    const extra = await tournamentSpotGone(client, id, actor.email);
    // A lesson canceled too late for a refund leaves nothing for the school to do.
    const plain = lesson && !lesson.owed ? null : givenUpNote(spot, lesson
      ? `${lesson.why} ${money(paidCents)} was paid${how ? ` with ${how}` : ''}, and the rule gives it back in full. Nothing was refunded yet: refund it from the payment.`
      : `${money(paidCents)} was paid${how ? ` with ${how}` : ''}. Nothing was refunded.`);
    const story = plain && extra ? `${plain} ${extra.text}` : plain || (extra?.alone ? `${extra.text} ${extra.todo}` : null);
    const note = story && !shown && (plain || extra?.moneyOpen) ? `${story} Two people pay for this family, and the parent who canceled may not be the one who paid. Talk about the money only with the one who paid.` : story;
    if (note) {
      await addPaymentTask(client, {
        key: `event-cancel:${id}`, locationId: String(event.location_id || row.home), memberId: String(row.member_id),
        paymentRef: paymentRef == null ? null : String(paymentRef), invoiceNumber: desk?.invoiceNumber || (row.invoice_number == null ? null : String(row.invoice_number)),
        title: lesson ? 'Refund a private lesson' : 'A family canceled a paid event',
        body: `${row.name} canceled ${event.name}${event.day ? ` on ${event.day}` : ''}. ${note}`,
      });
    }
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'event_canceled_by_family', 'event_registration', $2, $3, $4::jsonb)`,
      [actor.email, id, String(event.location_id || row.home), JSON.stringify({ eventId: found.event_id, paidCents, refundedCents: spot.refundedCents, returnedCents: spot.returnedCents, disputedCents: spot.disputedCents, ...(lesson ? { lesson: true, refundOwed: lesson.owed } : {}) })]);
    if (lesson) {
      const back = lesson.owed && spot.leftCents > 0;
      return {
        status: 200,
        body: {
          cancelled: true, already: false, ...(shown ? spot : spotMoney(0, { total: 0, refunded: 0, returned: 0, disputed: 0, seats: spot.people })),
          lesson: { refund: lesson.owed ? 'full' : 'none', refundCents: shown && back ? spot.leftCents : 0 },
          message: ['Canceled.', lesson.why,
            !lesson.owed ? 'There is no refund.'
              : !back ? ''
                : shown ? `Your refund is ${money(spot.leftCents)}. The school sends it back ${how ? `to ${how}` : 'the way you paid'}.`
                  : 'The school sends the refund to the parent who paid.',
          ].filter(Boolean).join(' '),
        },
      };
    }
    return {
      status: 200,
      body: {
        cancelled: true, already: false, ...(shown ? spot : spotMoney(0, { total: 0, refunded: 0, returned: 0, disputed: 0, seats: spot.people })),
        message: ['Canceled.', extra?.family, ...(shown ? [moneyStory(spot), ...(spot.leftCents || extra?.moneyOpen ? [extra?.fee, 'The school will be in touch about the money.'] : [])] : [])].filter(Boolean).join(' '),
      },
    };
  });
}

/** A full event: a place in line, and nothing is charged. Answers what each student has now. */
export async function joinEventWaitlist(pool: SqlPool, eventId: string, members: Array<{ id: string; familyId: string | null }>, costs: boolean, by: { email: string; followUp?: FollowUpDeps }): Promise<{ now: Map<string, 'registered' | 'waitlisted'>; note: string | null }> {
  return withTx(pool, async client => {
    const left = await lockEventForSignup(client, eventId);
    const now = new Map<string, 'registered' | 'waitlisted'>();
    for (const member of members) {
      const have = (await client.query(
        `select status from event_registrations where event_id = $1 and member_id = $2 and status <> 'cancelled' order by status limit 1`, [eventId, member.id])).rows[0];
      if (have) now.set(member.id, have.status === 'registered' ? 'registered' : 'waitlisted');
    }
    const joining = members.filter(member => !now.has(member.id));
    if (joining.length && left >= joining.length) {
      throw refuse(409, 'spots_open', `There is room now. ${costs ? 'Pay to sign up.' : 'You can sign up.'} Nothing was booked.`);
    }
    const saved = [];
    for (const member of joining) {
      const added = await client.query(
        `insert into event_registrations (event_id, member_id, family_id, status, registered_at) values ($1, $2, $3, 'waitlisted', now()) returning id`,
        [eventId, member.id, member.familyId]);
      saved.push({ id: String(added.rows[0]?.id), status: 'waitlisted' });
      now.set(member.id, 'waitlisted');
    }
    return { now, note: await noteSignup(client, by.followUp, { eventId, saved, email: by.email }) };
  });
}

// ---------------------------------------------------------------------------
// The public event link.
// ---------------------------------------------------------------------------

const GUEST_DECLINES_PER_HOUR = 10;

/** Someone trying stolen cards shows up as declines. One school stops for a while, not all of them. */
async function assertGuestsMayPay(pool: SqlPool, env: CheckoutEnv, input: { email: string; ip: string; eventId: string; school: string; captcha: string; fetch?: typeof fetch }): Promise<void> {
  await assertCaptcha(env, input.captcha, input.ip, input.fetch as Parameters<typeof assertCaptcha>[3]);
  await assertRateLimit(pool, env, { ip: input.email, endpoint: 'event-pay:email', limit: 5 });
  await assertRateLimit(pool, env, { ip: input.ip, endpoint: 'event-pay:ip', limit: 8 });
  await assertRateLimit(pool, env, { ip: input.eventId, endpoint: 'event-pay:event', limit: 40 });
  const declined = (await pool.query(
    `select count(*)::int as n from event_orders where location_id = $1 and family_id is null and status = 'declined' and created_at > now() - interval '1 hour'`, [input.school])).rows[0];
  if (Number(declined?.n) >= GUEST_DECLINES_PER_HOUR) throw refuse(429, 'rate_limited', `Paying online is paused for a little while. ${NOTHING} To sign up, ${textTheSchool(input.school)}.`);
}

/** A visitor says their own belt and school. Their price is the visiting one, whatever the page sends. */
function visitorChoice(tournament: Tournament, body: Record<string, unknown>, guest: ReturnType<typeof guestOf> | null) {
  const facts = visitorFacts(tournament.rules, body.rank);
  if (!facts) {
    if (guest) throw refuse(400, 'pick_rank', `Pick the belt of the person who is competing. ${NOTHING}`);
    return { view: null, entry: null };
  }
  const choice = choiceOf(body.entry);
  const entry = choice.events.length ? agree(tournament.rules, facts, choice, { partner: tournament.partner, visitingSchool: guest?.school, birthDate: guest?.birthDate }) : null;
  return { view: personView(tournament, facts), entry };
}

/** A real day, for somebody from 2 to 99. */
function birthDateOf(value: unknown): { birthDate: string; age: string } {
  const day = String(value ?? '');
  const today = chicagoToday();
  const real = /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(`${day}T12:00:00Z`)) && new Date(`${day}T12:00:00Z`).toISOString().slice(0, 10) === day;
  const age = real ? Number(today.slice(0, 4)) - Number(day.slice(0, 4)) - (today.slice(5) < day.slice(5) ? 1 : 0) : -1;
  if (age < 2 || age > 99) throw refuse(400, 'bad_birth_date', `Enter the birth date of the person who is competing. ${NOTHING}`);
  return { birthDate: day, age: String(age) };
}

function guestOf(body: Record<string, unknown>, competing = false) {
  const name = cleanName(body.name, 'Your name');
  const digits = String(body.phone ?? '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (digits && digits.length !== 10) throw refuse(400, 'bad_phone', 'Enter a 10-digit phone number.');
  const born = competing ? birthDateOf(body.birthDate) : null;
  // One person at a time in a tournament: each has a belt, a school, and events of their own.
  const people: Person[] = born ? [{ memberId: null, name: guestChildren({ child: body.child })[0].name || name, age: born.age, entry: null }]
    : guestChildren(body).map(child => ({ memberId: null, name: child.name || name, age: child.age }));
  return {
    name, email: cleanEmail(body.email), phone: digits || null, people, birthDate: born?.birthDate ?? null, school: competing ? cleanName(body.school, 'The school you train at') : null,
  };
}

/** Before they press Pay the page only says how many are coming. */
function peopleCounted(value: unknown): Person[] {
  const count = value == null ? 1 : Number(value);
  if (!Number.isInteger(count) || count < 1 || count > MAX_CHILDREN) throw refuse(400, 'too_many_children', `One sign-up can bring ${MAX_CHILDREN} children. Sign up the others after this one.`);
  return Array.from({ length: count }, () => ({ memberId: null, name: 'You', age: null }));
}

export function isPublicCheckoutPath(method: string, parts: string[]): boolean {
  if (parts.length === 5) return method === 'GET' ? parts[4] === 'pay-config' : method === 'POST' && (parts[4] === 'pay' || parts[4] === 'pay-quote');
  return parts.length === 6 && method === 'GET' && parts[4] === 'orders';
}

type PublicCheckout = {
  parts: string[]; body: Record<string, unknown>; event: PublicEvent; pool: SqlPool; env: CheckoutEnv; clientIp?: string; deps: CheckoutDeps;
};
export const handlePublicCheckout = (input: PublicCheckout): Promise<Answer> => withOptions(input.event, 'guest', () => publicCheckout(input));

async function publicCheckout(input: PublicCheckout): Promise<Answer> {
  const { parts, body, event, pool, env, deps } = input;
  const action = parts[4];
  if (action === 'orders') {
    const order = await readEventOrder(pool, claimKeyFor(parts[5]));
    if (!order || order.eventId !== event.id || order.familyId) throw refuse(404, 'not_found', 'No such payment.');
    return orderAnswered(pool, deps, order);
  }
  if (action === 'pay-config') return payConfig(pool, env, await publicPaymentOn(pool, env, event) ? publicSchool(event) : null, deps, `To sign up, ${textTheSchool(publicSchool(event))}.`);
  if (findCardPayload({ ...body, formData: null, phone: null })) throw refuse(400, 'card_not_accepted', 'Card numbers are not accepted here.');
  const claimKey = action === 'pay' ? claimKeyFor(body.key) : '';
  const guest = action === 'pay' ? guestOf(body, !!event.tournament) : null;
  if (claimKey) {
    const earlier = await readEventOrder(pool, claimKey);
    if (earlier) {
      assertSameOrder(earlier, event.id, !earlier.familyId && earlier.buyerEmail === guest!.email);
      return orderAnswered(pool, deps, earlier);
    }
  }
  const closed = closedOnThisPage(event);
  if (closed) throw closed;
  if (event.membersOnly) throw membersOnlyEvent();
  openPrice(event, 'guest', null, `${NOTHING} Nothing was booked.`);
  if (!(await publicPaymentOn(pool, env, event))) {
    if (event.tournament?.open && !event.tournament.rules.visitors) throw refuse(409, 'sign_in', `This tournament is for LVLUP students. Sign in to the member app to sign up. ${NOTHING}`);
    throw callSchool(`To sign up and pay for this event, ${textTheSchool(publicSchool(event))}.`);
  }
  const school = publicSchool(event)!;
  const order: Order = {
    event, school, merchant: merchantAccountFor(school).merchantLocationId, buyer: 'guest', people: guest?.people || peopleCounted(event.tournament ? 1 : body.people),
    tierId: event.tournament ? null : pickTier(event, 'guest', body.tierId), familyId: null, email: guest?.email ?? null, code: body.promoCode,
  };
  const visitor = event.tournament ? visitorChoice(event.tournament, body, guest) : null;
  if (visitor) {
    order.people[0].entry = visitor.entry;
    order.second = visitor.entry?.package ? event.tournament!.partner : null;
  }
  const left = await withTx(pool, client => lockEventForSignup(client, event.id));
  if (!guest) {
    return {
      status: 200,
      body: {
        quote: nobodyPicked(order) ? null : quoteView(await quoteFor(pool, order, 'card')), tiers: priceOptions(event, 'guest'), full: left < 1,
        // Some spots, but not one for each child they picked.
        short: left > 0 && left < order.people.length ? left : null, charged: false,
        ...(visitor ? { tournament: visitor.view } : {}),
      },
    };
  }
  if (nobodyPicked(order)) throw pickEvents();
  const formData = validateEventFormData(event.customFields, body.formData);
  const pay: PayWith | null = body.opaqueData ? { method: 'card', label: null, brand: null, last4: null, opaqueData: readOpaqueData(body) } : null;
  await assertGuestsMayPay(pool, env, {
    email: guest.email, ip: String(input.clientIp || ''), eventId: event.id, school, captcha: String(body.captchaToken || ''), fetch: deps.fetch,
  });
  const twice = event.tournament && await alreadyPaidGuest(pool, [event.id, ...(order.second ? [order.second.id] : [])], guest.email, guest.people.map(person => person.name));
  if (twice) throw refuse(409, 'already_paid', `${twice} already paid for this tournament with a package. ${NOTHING} Sign in at lvlupma.com/members and press Choose events.`);
  return chargeOrder(pool, env, deps, order, pay, {
    claimKey, expectedTotalCents: body.expectedTotalCents, expectedHostCents: null, formData, buyerName: guest.name, buyerPhone: guest.phone, recordedBy: 'Online', payerGuardianId: null,
  });
}
