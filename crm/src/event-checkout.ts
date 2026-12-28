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
  holdEventSeats, loadEventOrder, ORDER_MONEY_BACK, promoUses, readEventOrder, schoolsTakingEventPayments, settleEventOrder,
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
import { assertCaptcha, assertRateLimit, type PublicGuardEnv } from './public-guard.ts';
import { assertUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { getRegistrationEligibility, registrationBlockMessage } from './registration-eligibility.ts';
import { emailSaleReceipt } from './sale-receipt.ts';
import { textTheSchool } from './school-senders.ts';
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

/** On the public link: someone who is not signed in would pay, and this school takes it online. */
export async function publicPaymentOn(db: Sql, env: CheckoutEnv | undefined, event: PublicEvent): Promise<boolean> {
  const options = tiersForBuyer(event, 'guest');
  const prices = options.length ? options.map(tier => tier.amountCents) : [event.nonMemberPriceCents];
  if (event.membersOnly || closedOnThisPage(event) || !prices.some(price => price != null && price > 0) || !eventBookingEnabled(env)) return false;
  return takesPayment(db, env, event.locationId);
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

type Person = { memberId: string | null; name: string; age: string | null };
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
  const each = basePriceCents(event, order.buyer, order.tierId);
  if (each == null) throw priceNotSet(NOTHING);
  const subtotalCents = each * people.length;
  const code = normalizeCode(order.code);
  let off = people.map(() => 0);
  let discountId: string | null = null;
  let promoLabel: string | null = null;
  let promoError: string | null = null;
  if (code && subtotalCents > 0) {
    // Only the code they typed. Automatic discounts are for memberships and are never guessed here.
    const catalog = (await loadDiscounts(db, { locationId: school, brand: event.brand, code }))
      .filter(discount => discount.trigger === 'code' && !discount.deferred);
    const uses = catalog[0] ? await promoUses(db, catalog[0].id, order) : { total: 0, mine: 0 };
    const result = applyDiscounts(
      { lines: people.map((_, index) => ({ lineId: String(index), kind: 'event', amountCents: each })), locationId: school, brand: event.brand, code },
      {
        on: chicagoToday(), customerStatus: order.buyer === 'member' ? 'existing' : 'new',
        totalRedemptions: catalog[0] ? { [catalog[0].id]: uses.total } : {}, customerRedemptions: catalog[0] ? { [catalog[0].id]: uses.mine } : {},
      },
      catalog.slice(0, 1),
    );
    const applied = result.applied[0];
    if (applied) {
      off = result.lines.map(line => line.discountCents);
      discountId = applied.discountId;
      promoLabel = applied.label || code;
    } else {
      promoError = 'That promo code does not work for this event.';
    }
  }
  const due = off.map(cents => each - cents);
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
      ...person, listCents: each, discountCents: off[index], feeCents: fees[index], totalCents: due[index] + fees[index],
    })),
    subtotalCents, discountCents: subtotalCents - dueCents, feeCents, totalCents: dueCents + feeCents, discountId, promoLabel, promoError,
  };
}

const quoteView = ({ discountId: _, ...quote }: Quote) => quote;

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
    insertPending: row => withTx(pool, async client => {
      if (await holdEventSeats(client, draft) === 'exists') return 'exists';
      return sqlClaimStore(client).insertPending(row);
    }),
  };
}

/** Authorize.net's reason in plain words. Its own text is for merchants. */
function whyDeclined(result: Pick<CollectResult, 'failureCode'>, label: string, askSchool: string): string {
  const reason: Record<string, string> = {
    2: 'The bank said no to this payment.', 3: 'The bank said no to this payment.', 4: 'The bank said no to this payment.',
    6: 'The card number is not right.', 7: 'The expiration date is not right.', 8: 'The card has expired.',
    27: 'The billing ZIP code does not match the card.', 44: 'The security code is not right.', 45: 'The security code or ZIP code is not right.',
    65: 'The security code is not right.', 78: 'The security code is not right.',
    E00114: 'The card form timed out. Enter the card again.', E00040: 'That saved card is no longer available. Use another one.',
  };
  return `${label} was not charged. ${reason[String(result.failureCode || '')] || 'The payment did not go through.'} Nothing was booked. Try another card, or ${askSchool}.`;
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
      tierName: quote.tierName, people: order.attendees.map(person => ({ name: person.name, amountCents: person.listCents })),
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
  claimKey: string; expectedTotalCents: unknown; formData: Record<string, string>;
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
  const invoiceNumber = `evt${input.claimKey.slice(6).replace(/[^A-Za-z0-9]/g, '').slice(-17)}`;
  const { people, discountId, promoError: _, ...agreed } = quote;
  const draft: EventOrderDraft = {
    claimKey: input.claimKey, eventId: event.id, locationId: school, merchantLocationId: merchant, familyId: order.familyId, payerGuardianId: input.payerGuardianId,
    buyerName: input.buyerName, buyerEmail: order.email || '', buyerPhone: input.buyerPhone, attendees: people, tierId: order.tierId, discountId,
    formData: input.formData, quote: agreed, invoiceNumber, methodLabel: pay?.label ?? null, last4: pay?.last4 ?? null,
  };
  if (quote.totalCents === 0) {
    const { saved, note } = await withTx(pool, async client => {
      const held = await holdEventSeats(client, draft) === 'held';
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
      category: school.startsWith('goninja') ? 'gn_events' : 'events', description: `${event.name}, ${person.name}`,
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
async function familyOrder(pool: SqlPool, env: CheckoutEnv, actor: Actor, event: PublicEvent, members: FamilyPeople, body: Record<string, unknown>): Promise<Order> {
  const rules = await eventRules(pool, event.id);
  const lesson = isPrivateLessonRow(rules as { instructor_id: unknown; name: unknown });
  if (!lesson) {
    await refuseSoldOnGoNinja(pool, { location_id: event.locationId, event_type: event.eventType, name: event.name });
    openPrice(event, 'member', null, `${NOTHING} Nothing was booked.`);
  }
  const school = payingSchool(event, members.map(member => member.locationId));
  if (lesson || env.EVENT_REGISTRATION_ENABLED !== '1' || !(await takesPayment(pool, env, school))) throw callSchool();
  const families = await guardianFamilies(pool, actor).catch(err => {
    if ((err as CrmError).code !== 'guardian_only') throw err;
    throw refuse(403, 'guardian_only', 'This login cannot pay online. A parent or guardian on the account can sign in and pay, or call the school to sign up and pay.');
  });
  const own = [...new Set(members.map(member => member.familyId))];
  if (own.length !== 1 || !own[0]) throw refuse(409, 'one_family', 'These students are on different family accounts. Sign them up one family at a time.');
  if (!families.includes(own[0])) throw refuse(404, 'not_found', 'Not found.');
  for (const member of members) {
    assertMemberCanRegisterEvent(member, rules);
    // They pay on this screen, so no card has to be saved first. Most families from another school have none at the school that hosts it.
    const gate = await getRegistrationEligibility(pool, member.id, { locationId: school!, requirePaymentMethod: false });
    if (!gate.allowed) throw refuse(409, registrationBlockMessage(gate.reasons).code, registrationBlockMessage(gate.reasons).message);
    await refuseEventOnHold(pool, { id: member.id, name: `${member.firstName} ${member.lastName}`.trim() }, { type: event.eventType, firstDay: rules.day, lesson, locationId: event.locationId });
  }
  return {
    event, school: school!, merchant: merchantAccountFor(school!).merchantLocationId, buyer: 'member',
    people: members.map(member => ({ memberId: member.id, name: `${member.firstName} ${member.lastName}`.trim(), age: null })),
    tierId: pickTier(event, 'member', body.tierId), familyId: own[0], email: actor.email, code: body.promoCode,
  };
}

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
  const left = await withTx(pool, client => lockEventForSignup(client, event.id));
  // With two payers, one parent's card is never offered to the other. A card nobody was named for is offered to neither.
  const scope = await payerOf(pool, actor, order.familyId!);
  const { payerId, closed } = walletOf(scope);
  const methods = (closed ? [] : await methodsFor(pool, { familyId: order.familyId!, schoolId: order.school, payerId })).filter(method => /^\d+$/.test(method.paymentProfileId));
  // Null where each parent has their own cards: another school's card is one of them too.
  const other = closed ? null : await borrowedMethod(pool, order.familyId, order.merchant, chicagoToday());
  const lvlup = other && other !== 'choose' && other.profile ? { ...other, profile: other.profile, label: savedAtLabel(savedMethodLabel(other.profile.brand, other.profile.last4, other.type), other.account) } : null;

  if (input.action === 'quote') {
    const [card, bank] = [await quoteFor(pool, order, 'card'), await quoteFor(pool, order, 'bank')];
    const ids = order.people.map(person => person.memberId);
    const have = (await pool.query(
      `select member_id::text as id, status from event_registrations where event_id = $1 and member_id = any($2::uuid[]) and status <> 'cancelled'
       union all
       select a->>'memberId', 'checking' from event_orders o, jsonb_array_elements(o.attendees) a
        where o.event_id = $1 and o.status = 'checking' and a->>'memberId' = any($2::text[])`, [event.id, ids])).rows;
    return {
      status: 200,
      body: {
        quote: quoteView(card), bankQuote: quoteView(bank),
        schoolId: order.school, schoolName: schoolName(order.school), familyId: order.familyId,
        // A card can be saved for later only at a school the family goes to, and only by a parent.
        canSaveCard: !closed && input.members.some(member => member.locationId === order.school) && (await parentFamilies(pool, actor)).includes(order.familyId!),
        methods: [
          ...methods.map(({ id, label, methodType, isDefault, expired }) => ({ id, label, methodType, isDefault, expired })),
          ...(lvlup ? [{ id: lvlup.profile.id, label: lvlup.label, methodType: lvlup.type, isDefault: !methods.some(method => method.isDefault), expired: false }] : []),
        ],
        fields: event.customFields,
        tiers: priceOptions(event, 'member'),
        spotsLeft: Number.isFinite(left) ? left : null, full: left < 1,
        already: have.map(row => ({ memberId: String(row.id), status: String(row.status) })),
        charged: false,
      },
    };
  }

  const formData = validateEventFormData(event.customFields, body.formData);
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
    claimKey, expectedTotalCents: body.expectedTotalCents, formData, buyerName: String(named?.name || '') || await addedPersonName(pool, order.familyId, actor.email) || null, buyerPhone: null, recordedBy: actor.email, payerGuardianId: boughtBy(scope),
  });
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

/** A family gives a spot back. Money is never moved: the school is told, and so is the family. */
export async function cancelFamilyRegistration(pool: SqlPool, actor: Actor, memberIds: string[], registrationId: string): Promise<Answer> {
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
      `select r.status, r.source, r.member_id, m.family_id::text as family_id, r.order_id, o.payer_guardian_id::text as payer_id, r.payment_status, r.amount_paid_cents, m.location_id as home, btrim(concat_ws(' ', m.first_name, m.last_name)) as name,
              o.method_label, o.invoice_number, o.total_cents, o.seats, ${ORDER_MONEY_BACK}, (select p.payment_ref from manual_payments p where p.claim_key = o.claim_key and p.entry_type = 'payment' limit 1) as payment_ref
         from event_registrations r join members m on m.id = r.member_id left join event_orders o on o.id = r.order_id
        where r.id = $1 for update of r`, [id])).rows[0];
    if (row.status === 'cancelled') return { status: 200, body: { cancelled: true, already: true, message: 'This sign-up is already canceled.' } };
    if (row.source != null || isPrivateLessonRow(event as { instructor_id: unknown; name: unknown })) throw refuse(409, 'call_school', 'Call the school to cancel this one. Nothing was changed.');
    if (event.day && String(event.day) <= chicagoToday()) throw refuse(409, 'too_late', 'It is too late to cancel this online. Call the school. Nothing was changed.');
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
    const story = givenUpNote(spot, `${money(paidCents)} was paid${how ? ` with ${how}` : ''}. Nothing was refunded.`);
    const note = story && !shown ? `${story} Two people pay for this family, and the parent who canceled may not be the one who paid. Talk about the money only with the one who paid.` : story;
    if (note) {
      await addPaymentTask(client, {
        key: `event-cancel:${id}`, locationId: String(event.location_id || row.home), memberId: String(row.member_id),
        paymentRef: paymentRef == null ? null : String(paymentRef), invoiceNumber: desk?.invoiceNumber || (row.invoice_number == null ? null : String(row.invoice_number)),
        title: 'A family canceled a paid event',
        body: `${row.name} canceled ${event.name}${event.day ? ` on ${event.day}` : ''}. ${note}`,
      });
    }
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'event_canceled_by_family', 'event_registration', $2, $3, $4::jsonb)`,
      [actor.email, id, String(event.location_id || row.home), JSON.stringify({ eventId: found.event_id, paidCents, refundedCents: spot.refundedCents, returnedCents: spot.returnedCents, disputedCents: spot.disputedCents })]);
    return {
      status: 200,
      body: {
        cancelled: true, already: false, ...(shown ? spot : spotMoney(0, { total: 0, refunded: 0, returned: 0, disputed: 0, seats: spot.people })),
        message: ['Canceled.', ...(shown ? [moneyStory(spot), spot.leftCents ? 'The school will be in touch about the money.' : ''] : [])].filter(Boolean).join(' '),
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

function guestOf(body: Record<string, unknown>) {
  const name = cleanName(body.name, 'Your name');
  const digits = String(body.phone ?? '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (digits && digits.length !== 10) throw refuse(400, 'bad_phone', 'Enter a 10-digit phone number.');
  const people: Person[] = guestChildren(body).map(child => ({ memberId: null, name: child.name || name, age: child.age }));
  return { name, email: cleanEmail(body.email), phone: digits || null, people };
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
  if (action === 'pay-config') return payConfig(pool, env, await publicPaymentOn(pool, env, event) ? event.locationId : null, deps, `To sign up, ${textTheSchool(event.locationId)}.`);
  if (findCardPayload({ ...body, formData: null, phone: null })) throw refuse(400, 'card_not_accepted', 'Card numbers are not accepted here.');
  const claimKey = action === 'pay' ? claimKeyFor(body.key) : '';
  const guest = action === 'pay' ? guestOf(body) : null;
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
  if (!(await publicPaymentOn(pool, env, event))) throw callSchool(`To sign up and pay for this event, ${textTheSchool(event.locationId)}.`);
  const school = event.locationId!;
  const order: Order = {
    event, school, merchant: merchantAccountFor(school).merchantLocationId, buyer: 'guest', people: guest?.people || peopleCounted(body.people),
    tierId: pickTier(event, 'guest', body.tierId), familyId: null, email: guest?.email ?? null, code: body.promoCode,
  };
  const left = await withTx(pool, client => lockEventForSignup(client, event.id));
  if (!guest) return { status: 200, body: { quote: quoteView(await quoteFor(pool, order, 'card')), tiers: priceOptions(event, 'guest'), full: left < 1,
    // Some spots, but not one for each child they picked.
    short: left > 0 && left < order.people.length ? left : null, charged: false } };
  const formData = validateEventFormData(event.customFields, body.formData);
  const pay: PayWith | null = body.opaqueData ? { method: 'card', label: null, brand: null, last4: null, opaqueData: readOpaqueData(body) } : null;
  await assertGuestsMayPay(pool, env, {
    email: guest.email, ip: String(input.clientIp || ''), eventId: event.id, school, captcha: String(body.captchaToken || ''), fetch: deps.fetch,
  });
  return chargeOrder(pool, env, deps, order, pay, {
    claimKey, expectedTotalCents: body.expectedTotalCents, formData, buyerName: guest.name, buyerPhone: guest.phone, recordedBy: 'Online', payerGuardianId: null,
  });
}
