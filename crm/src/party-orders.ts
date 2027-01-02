/**
 * Paying for a birthday party by card, on the website or at the desk.
 *
 * One press of Pay is one row in party_orders, with the same key as its gateway claim:
 *
 *   chargeParty        takes the time and saves the claim in one transaction, then charges once.
 *   settlePartyOrder   after a clear answer. Paid writes the party. Declined opens the time
 *                      again. An answer nobody knows keeps the time.
 *   readPartyOrder     what happened to a payment. Finishes it when its answer was saved.
 *   finishPartyOrders  the daily job, for an answer that was saved while the order was not.
 *
 * Staff settle an unclear one under Billing, Charges to check, and Authorize.net's own notice
 * can too. Both call settlePartyOrder. There is no party without its payment, and when money
 * arrives for a time that is gone, the order says needs_time and staff give it one.
 */
import { createHash, randomBytes } from 'node:crypto';
import { merchantAccountFor } from './billing.ts';
import { chargeStoredProfile, type CollectResult } from './billing-collect.ts';
import { priceCharge } from './billing-rules.ts';
import { assertSchoolNotPaused } from './charge-ledger.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { sqlClaimStore, type ClaimStore } from './gateway-claim.ts';
import { receiptEmailsSending, type FollowUpDeps } from './payment-followup.ts';
import { addPaymentTask, closePaymentTask } from './payment-tasks.ts';
import { recordGatewayPayment, type GatewayPayment } from './payments-ledger.ts';
import { loadMerchantFee, savedMethodLabel } from './pos-method.ts';
import { FRESH, withTx, type Sql, type SqlPool } from './query.ts';
import { emailSaleReceipt } from './sale-receipt.ts';
import { giveBack, isFree, lockSlots, NOTHING, setSlot, takeTime, whenSql, type PartyEnv, type PartyPrice, type PartySettings, type Slot } from './party-times.ts';
import { giveShortCodes } from './party-short.ts';
import { sendPaidPartyConfirmation } from './party-host-mail.ts';
import {
  cancelRuleWords, dollars, guestLink, hostGoodToKnow, hostLink, INCLUDED_CHILDREN, MAX_CHILDREN, PARTY_EMAIL, PARTY_PACKAGE, PARTY_PHONE, PARTY_TEXT,
  partyPlace, partyWhen, SET_UP_MINUTES, type Child, type Confirmation, type PaidHow, type PartyDetails, type PartyQuote,
} from './party-words.ts';

type Db = Pick<Sql, 'query'>;
export type PartyDeps = { fetch?: typeof fetch; followUp?: FollowUpDeps };
export type Answer = { status: number; body: Record<string, unknown> };
export type PartyHost = { name: string; email: string; phone: string };

export type PartyOrder = {
  id: string; claimKey: string; slotId: string; locationId: string; channel: 'online' | 'desk';
  buyerName: string; buyerEmail: string; buyerPhone: string; details: PartyDetails; quote: PartyQuote; totalCents: number;
  invoiceNumber: string; methodLabel: string | null; last4: string | null; transactionId: string | null;
  status: 'checking' | 'paid' | 'declined'; bookingId: string | null; needsTime: boolean; recordedBy: string; createdOn: string; createdAt: string;
};

const ORDER = `select o.*, to_char(o.created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as created_on from party_orders o`;
const maybe = (value: unknown) => (value == null ? null : String(value));

export function orderOf(row: Record<string, any>): PartyOrder {
  return {
    id: String(row.id), claimKey: String(row.claim_key), slotId: String(row.slot_id), locationId: String(row.location_id), channel: row.channel,
    buyerName: String(row.buyer_name), buyerEmail: String(row.buyer_email), buyerPhone: String(row.buyer_phone), details: row.details, quote: row.quote,
    totalCents: Number(row.total_cents), invoiceNumber: String(row.invoice_number), methodLabel: maybe(row.method_label), last4: maybe(row.last4),
    transactionId: maybe(row.transaction_id), status: row.status, bookingId: maybe(row.booking_id), needsTime: row.needs_time === true,
    recordedBy: String(row.recorded_by), createdOn: String(row.created_on), createdAt: new Date(row.created_at).toISOString(),
  };
}

export async function loadPartyOrder(db: Db, claimKey: string, lock = false): Promise<PartyOrder | null> {
  const row = (await db.query(`${ORDER} where o.claim_key = $1${lock ? ' for update of o' : ''}`, [claimKey])).rows[0];
  return row ? orderOf(row) : null;
}

export function partyClaimKey(value: unknown): string {
  const key = String(value ?? '').trim();
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(key)) throw new CrmError(400, 'bad_key', `Refresh the page and try again. ${NOTHING}`);
  return `party:${key}`;
}

// ---------------------------------------------------------------------------
// The price.
// ---------------------------------------------------------------------------

/** The party, $50 more when it is sooner than two weeks, and the card fee this location passes on. */
export async function quoteParty(db: Db, slot: Slot, settings: PartySettings, price: PartyPrice, waiveLateFee = false): Promise<PartyQuote> {
  const lateFeeCents = slot.daysAhead < settings.lateDays && !waiveLateFee ? settings.lateFeeCents : 0;
  const listCents = price.cents + lateFeeCents;
  const fee = await loadMerchantFee(db, merchantAccountFor(slot.locationId).merchantLocationId);
  const { feeCents } = await priceCharge({ listCents, method: 'card', locationId: slot.locationId, fee });
  return {
    slotId: slot.id, locationId: slot.locationId, date: slot.date, time: slot.time, end: slot.end,
    partyCents: price.cents, lateFeeCents, taxCents: 0, cardFeeCents: feeCents, totalCents: listCents + feeCents,
  };
}

// ---------------------------------------------------------------------------
// Writing the party.
// ---------------------------------------------------------------------------

const fullName = (child: Child) => `${child.first} ${child.last}`.trim();

export type NewParty = {
  slot: Slot; host: PartyHost; details: PartyDetails; paid: PaidHow; order?: PartyOrder; outsideNote?: string; clientKey?: string; by: string;
};

/** One party on a time this transaction has locked. Creates no lead, so no automatic message can start. */
export async function writeParty(client: Sql, party: NewParty): Promise<string> {
  const { slot, host, details, order } = party;
  const quote = order?.quote;
  const pack = (await client.query(`select id from party_packages where location_id = $1 and active and name = $2 limit 1`, [slot.locationId, PARTY_PACKAGE])).rows[0];
  const made = await client.query(
    `insert into party_bookings
       (slot_id, package_id, location_id, brand, host_name, host_email, host_phone, child_name, child_first, child_last, child_age, second_child, guest_count, children_expected,
        guest_capacity, allergies, notes, status, flow_state, details_complete, payment_status, payment_source, order_id, outside_note, client_key, created_by,
        booking_key, access_key_hash, package_name, party_starts_at, party_ends_at, party_price_cents, fee_cents, tax_cents, subtotal_cents, total_cents)
     select s.id, $2, s.location_id, case when s.location_id in ('goninjaW', 'goninjaV') then 'goninja' else 'lvlup' end, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, ${MAX_CHILDREN}, $13, $14, 'booked', 'paid', true, 'paid', $15, $16, $17, $18, $19,
            $20, $21, $22, s.starts_at, s.ends_at, $23, $24, 0, $25, $26
       from party_slots s where s.id = $1 returning id`,
    [
      slot.id, pack?.id ?? null, host.name, host.email, host.phone, fullName(details.child), details.child.first, details.child.last, String(details.child.age),
      details.secondChild ? JSON.stringify(details.secondChild) : null, details.childrenExpected || INCLUDED_CHILDREN, details.childrenExpected, details.allergies, details.notes,
      party.paid, order?.id ?? null, party.outsideNote ?? null, party.clientKey ?? null, party.by,
      `pty_${randomBytes(16).toString('hex')}`, createHash('sha256').update(randomBytes(32)).digest('hex'), PARTY_PACKAGE,
      quote?.partyCents ?? 0, quote?.cardFeeCents ?? 0, quote ? quote.partyCents + quote.lateFeeCents : 0, quote?.totalCents ?? 0,
    ]);
  const id = String(made.rows[0].id);
  await giveShortCodes(client, { id, hostName: host.name, date: slot.date, locationId: slot.locationId });
  await setSlot(client, slot.id, { status: 'closed', reason: 'booked', by: party.by });
  return id;
}

export type CardAnswer = { charged: false } | { charged: true; transactionId: string | null; methodLabel?: string | null; last4?: string | null };

/** Save a clear answer, once, however many times it is reported. Runs in the caller's transaction. */
export async function settlePartyOrder(client: Sql, claimKey: string, answer: CardAnswer): Promise<PartyOrder | null> {
  if (!claimKey.startsWith('party:')) return null;
  const order = await loadPartyOrder(client, claimKey, true);
  if (!order) return null;
  if (!answer.charged) {
    if (order.status !== 'checking') return order;
    await client.query(`update party_orders set status = 'declined', updated_at = now() where id = $1`, [order.id]);
    await giveBack(client, order.slotId);
    return { ...order, status: 'declined' };
  }
  const card = { methodLabel: answer.methodLabel || order.methodLabel, last4: answer.last4 || order.last4, transactionId: answer.transactionId || order.transactionId };
  let { bookingId, needsTime } = order;
  if (order.status !== 'paid') {
    const slot = (await lockSlots(client, [order.slotId])).get(order.slotId);
    // While this one is checking, 'paying' is its own mark: only one payment can be checking for a time.
    const kept = order.status === 'checking' && slot?.status === 'closed' && slot.reason === 'paying' && !slot.hasParty;
    if (slot && (kept || isFree(slot))) {
      bookingId = await writeParty(client, { slot, host: hostOf(order), details: order.details, paid: 'card', order, by: order.recordedBy });
      await auditParty(client, bookingId, order.locationId, order.recordedBy, 'party_booked', `Booked and paid ${dollars(order.totalCents)} by card${order.channel === 'online' ? ' on the website' : ''}.`, { orderId: order.id, slotId: order.slotId });
    } else {
      needsTime = true;
      await addPaymentTask(client, {
        key: `party-paid-no-time:${order.id}`, locationId: order.locationId, memberId: null, invoiceNumber: order.invoiceNumber,
        title: 'A birthday party is paid and has no time',
        body: `${order.buyerName} paid ${dollars(order.totalCents)} for a party on ${partyWhen(order.quote.date, order.quote.time)}, and that time is taken. Call ${order.buyerPhone}, then give the party a time on the party board.`,
      });
    }
  }
  await client.query(
    `update party_orders set status = 'paid', booking_id = $2, needs_time = $3, method_label = $4, last4 = $5, transaction_id = $6, updated_at = now() where id = $1`,
    [order.id, bookingId, needsTime, card.methodLabel, card.last4, card.transactionId]);
  return { ...order, ...card, status: 'paid', bookingId, needsTime };
}

export const hostOf = (order: PartyOrder): PartyHost => ({ name: order.buyerName, email: order.buyerEmail, phone: order.buyerPhone });

/** SQL: join the ledger payment of order `o` as `pay`. */
export const LEDGER = `left join lateral (select p.payment_ref from manual_payments p where p.claim_key = o.claim_key and p.entry_type = 'payment' limit 1) pay on true`;
/** SQL: what already went back on that payment: refunded, voided, returned by the bank, or disputed. */
export const WENT_BACK = `coalesce((select -sum(b.amount_cents + b.tax_cents + b.fee_cents) from manual_payments b
   where b.entry_type in ('refund', 'void', 'return', 'chargeback') and b.status = 'paid' and b.refund_of = pay.payment_ref), 0)::int`;

export const orderWentBack = async (db: Db, orderId: string): Promise<number> =>
  Number((await db.query(`select ${WENT_BACK} as cents from party_orders o ${LEDGER} where o.id = $1`, [orderId])).rows[0]?.cents ?? 0);

/** A payment without a time that was given back whole needs no time any more. The board and the daily job both look. */
export async function dropRefundedOrders(pool: SqlPool, locationId: string | null = null): Promise<number> {
  const rows = (await pool.query(
    `select o.id from party_orders o ${LEDGER} where o.needs_time and ($1::text is null or o.location_id = $1) and ${WENT_BACK} >= o.total_cents limit 200`, [locationId])).rows;
  for (const row of rows) {
    await withTx(pool, async client => {
      const done = await client.query(`update party_orders set needs_time = false, updated_at = now() where id = $1 and needs_time and booking_id is null`, [row.id]);
      if (done.rowCount) await closePaymentTask(client as never, `party-paid-no-time:${row.id}`);
    });
  }
  return rows.length;
}

/** What staff see in the party's history. `text` is the line; the rest says what changed. */
export async function auditParty(client: Db, bookingId: string | null, locationId: string, by: string, action: string, text: string, more: Record<string, unknown> = {}, entity = 'party_booking'): Promise<void> {
  await client.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, $2, $3, $4, $5, $6::jsonb)`,
    [by, action, entity, bookingId, locationId, JSON.stringify({ text, ...more })]);
}

/** SQL: what the saved claim says about its order. Null while nobody knows. */
export const CLAIM_ANSWER = `case when c.status = 'approved' then true
  when c.status = 'declined' and c.staff_reason is distinct from 'unconfirmed' then false end`;

export async function readPartyOrder(pool: SqlPool, claimKey: string): Promise<PartyOrder | null> {
  const order = await loadPartyOrder(pool, claimKey);
  if (order?.status !== 'checking') return order;
  const claim = (await pool.query(`select ${CLAIM_ANSWER} as charged, c.gateway_trans_id from billing_gateway_claims c where c.idempotency_key = $1 ${FRESH}`, [claimKey])).rows[0];
  if (claim?.charged == null) return order;
  return withTx(pool, client => settlePartyOrder(client, claimKey, claim.charged ? { charged: true, transactionId: maybe(claim.gateway_trans_id) } : { charged: false }));
}

/** The daily job. A payment that went through while the Worker stopped still becomes a party. */
export async function finishPartyOrders(pool: SqlPool): Promise<{ found: number; finished: number; refunded: number }> {
  const rows = (await pool.query(
    `select o.claim_key from party_orders o join billing_gateway_claims c on c.idempotency_key = o.claim_key
      where o.status = 'checking' and c.updated_at < now() - interval '2 minutes' and ${CLAIM_ANSWER} is not null order by o.created_at limit 500`)).rows;
  let finished = 0;
  for (const row of rows) {
    try {
      if ((await readPartyOrder(pool, String(row.claim_key)))?.status !== 'checking') finished += 1;
    } catch (err) {
      console.error(JSON.stringify({ event: 'party_order_finish_failed', claimKey: row.claim_key, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    }
  }
  return { found: rows.length, finished, refunded: await dropRefundedOrders(pool) };
}

// ---------------------------------------------------------------------------
// What the family sees.
// ---------------------------------------------------------------------------

export function minutesBefore(time: string, minutes: number): string {
  const [hour, minute] = time.split(':').map(Number);
  const at = hour * 60 + minute - minutes;
  return `${String(Math.floor(at / 60)).padStart(2, '0')}:${String(at % 60).padStart(2, '0')}`;
}

async function confirmation(db: Db, order: PartyOrder, settings: PartySettings, followUp?: FollowUpDeps): Promise<Confirmation> {
  const booking = order.bookingId ? (await db.query(
    `select b.*, ${whenSql('s')}
       from party_bookings b join party_slots s on s.id = b.slot_id where b.id = $1`, [order.bookingId])).rows[0] : null;
  // Paid, no party, and no time to wait for: it was all given back.
  const refunded = !booking && !order.needsTime;
  const canceled = refunded || (booking && (booking.status === 'canceled' || booking.status === 'cancelled'));
  const when = booking && !canceled ? { date: String(booking.date), time: String(booking.time), end: String(booking.end) } : null;
  const place = partyPlace(order.locationId);
  const { quote, details } = order;
  return {
    invoiceNumber: order.invoiceNumber, paidOn: order.createdOn, school: place.school,
    date: when?.date ?? null, time: when?.time ?? null, end: when?.end ?? null, setUpFrom: when ? minutesBefore(when.time, SET_UP_MINUTES) : null,
    placeName: place.placeName, address: place.address, mapUrl: place.mapUrl,
    childFirst: booking?.child_first || details.child.first, secondChildFirst: (booking ? booking.second_child : details.secondChild)?.first || null,
    hostName: booking?.host_name || order.buyerName, childrenExpected: (booking ? booking.children_expected : details.childrenExpected) ?? null,
    lines: [
      { label: 'Birthday party', amountCents: quote.partyCents },
      ...(quote.lateFeeCents ? [{ label: `Booked less than ${settings.lateDays} days ahead`, amountCents: quote.lateFeeCents }] : []),
      ...(quote.cardFeeCents ? [{ label: 'Card fee', amountCents: quote.cardFeeCents }] : []),
    ],
    totalCents: quote.totalCents, methodLabel: order.methodLabel || 'Card',
    guestLink: when ? guestLink(booking!) : null, hostLink: when ? hostLink(booking!) : null,
    goodToKnow: hostGoodToKnow(order.locationId), cancelRule: cancelRuleWords(settings), phone: PARTY_PHONE, text: PARTY_TEXT, email: PARTY_EMAIL,
    receiptEmail: !canceled && receiptEmailsSending(followUp) && order.buyerEmail !== PARTY_EMAIL ? order.buyerEmail : null,
    ...(when ? {} : {
      needsCall: true as const, ...(canceled ? { canceled: true as const } : {}),
      message: refunded ? 'Your payment was given back. Call us with any questions.' : canceled ? 'This party was canceled. Call us with any questions.' : 'Your payment went through, but this party time is no longer free. We will call you to set your time.',
    }),
  };
}

const CHECKING = 'Your payment is being checked. Do not pay again. Your party time is held while we find out if it went through.';

/** The same on the first answer, a second press, or a reload. */
export async function partyAnswer(db: Db, order: PartyOrder, settings: PartySettings, deps: PartyDeps, declined?: string): Promise<Answer> {
  if (order.status === 'paid') return { status: 200, body: { status: 'paid', confirmation: await confirmation(db, order, settings, deps.followUp) } };
  const { date, time, end } = order.quote;
  if (order.status === 'checking') {
    return { status: 202, body: { status: 'checking', message: CHECKING, invoiceNumber: order.invoiceNumber, date, time, end, school: partyPlace(order.locationId).school } };
  }
  return { status: 402, body: { status: 'declined', error: { code: 'charge_declined', message: declined || `${order.methodLabel || 'Your card'} was not charged. Nothing was booked. Try another card, or call us at ${PARTY_PHONE}.` } } };
}

/** Authorize.net's reason in plain words. Its own text is for merchants. */
export function whyDeclined(result: Pick<CollectResult, 'failureCode'>): string {
  const no = 'The bank said no to this payment.';
  const code = 'The security code is not right.';
  const reason: Record<string, string> = {
    2: no, 3: no, 4: no, 6: 'The card number is not right.', 7: 'The expiration date is not right.', 8: 'The card has expired.',
    27: 'The billing ZIP code does not match the card.', 44: code, 45: 'The security code or ZIP code is not right.', 65: code, 78: code,
    E00114: 'The card form timed out. Enter the card again.',
  };
  return `Your card was not charged. ${reason[String(result.failureCode || '')] || 'The payment did not go through.'} Nothing was booked. Try another card, or call us at ${PARTY_PHONE}.`;
}

// ---------------------------------------------------------------------------
// Charging.
// ---------------------------------------------------------------------------

type OrderDraft = Pick<PartyOrder, 'claimKey' | 'slotId' | 'locationId' | 'channel' | 'details' | 'quote' | 'invoiceNumber' | 'recordedBy'> & { merchant: string; host: PartyHost; minDays: number };

/** The claim is saved together with the time, so a card is only charged for a time that is kept. */
function timeClaimStore(pool: SqlPool, draft: OrderDraft): ClaimStore {
  return {
    ...sqlClaimStore(pool),
    insertPending: row => withTx(pool, async client => {
      const taken = await takeTime(client, draft.slotId, { claimKey: draft.claimKey, email: draft.host.email, minDays: draft.minDays }, async () => {
        await client.query(
          `insert into party_orders (claim_key, slot_id, location_id, merchant_location_id, channel, buyer_name, buyer_email, buyer_phone, details, quote, total_cents, invoice_number, recorded_by)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13)`,
          [draft.claimKey, draft.slotId, draft.locationId, draft.merchant, draft.channel, draft.host.name, draft.host.email, draft.host.phone,
            JSON.stringify(draft.details), JSON.stringify(draft.quote), draft.quote.totalCents, draft.invoiceNumber, draft.recordedBy]);
      });
      return taken === 'exists' ? 'exists' : sqlClaimStore(client).insertPending(row);
    }),
  };
}

/**
 * The same press can arrive twice at once. The second one then finds its own time taken, by itself,
 * so any refusal is checked against the order first.
 */
export async function samePress(pool: SqlPool, claimKey: string, answer: (order: PartyOrder) => Promise<Answer>, run: () => Promise<Answer>): Promise<Answer> {
  try {
    return await run();
  } catch (err) {
    const order = await readPartyOrder(pool, claimKey).catch(() => null);
    if (order) return answer(order);
    throw err;
  }
}

export type ChargeInput = {
  claimKey: string; slot: Slot; settings: PartySettings; price: PartyPrice; channel: 'online' | 'desk'; host: PartyHost; details: PartyDetails;
  expectedTotalCents: unknown; opaqueData: { dataDescriptor: string; dataValue: string }; waiveLateFee?: boolean; minDays: number; recordedBy: string;
};

export async function chargeParty(pool: SqlPool, env: PartyEnv, deps: PartyDeps, input: ChargeInput): Promise<Answer> {
  const { slot, settings, host } = input;
  const quote = await quoteParty(pool, slot, settings, input.price, input.waiveLateFee);
  if (typeof input.expectedTotalCents !== 'number' || input.expectedTotalCents !== quote.totalCents) {
    return { status: 409, body: { error: { code: 'total_changed', message: `The total is $${(quote.totalCents / 100).toFixed(2)} now. ${NOTHING} Look it over and press Pay again.` }, quote } };
  }
  const merchant = merchantAccountFor(slot.locationId).merchantLocationId;
  await assertSchoolNotPaused(pool, merchant);
  const { claimKey } = input;
  const invoiceNumber = `pty${claimKey.slice(6).replace(/[^A-Za-z0-9]/g, '').slice(-17)}`;
  const on = chicagoToday();
  const place = partyPlace(slot.locationId);
  const payment: GatewayPayment = {
    claimKey, locationId: slot.locationId, merchantLocationId: merchant, memberId: null, familyId: null, paidOn: on, method: 'card', invoiceNumber, source: 'party',
    recordedBy: input.recordedBy, note: `Paid ${input.channel === 'online' ? 'online ' : ''}by ${host.name} (${host.email})`,
    lines: [
      { category: 'gn_parties', description: `Birthday party, ${partyWhen(slot.date, slot.time)}, ${place.placeName}`, amountCents: quote.partyCents, feeCents: quote.cardFeeCents, refId: slot.id },
      ...(quote.lateFeeCents ? [{ category: 'gn_parties', description: `Booked less than ${settings.lateDays} days ahead`, amountCents: quote.lateFeeCents, refId: slot.id }] : []),
    ],
  };
  const now = async () => partyAnswer(pool, (await readPartyOrder(pool, claimKey))!, settings, deps);
  let result: CollectResult;
  try {
    // The buyer sees the answer, so a decline is final and is never retried later.
    result = await chargeStoredProfile({ ...env, PAYMENT_DUNNING_ENABLED: '0', BILLING_DECLINE_RETRY_DELAY: '' }, {
      idempotencyKey: claimKey, opaqueData: input.opaqueData, listCents: quote.partyCents + quote.lateFeeCents, invoiceNumber, locationId: slot.locationId,
      merchantLocationId: merchant, method: 'card', fee: await loadMerchantFee(pool, merchant), runOn: on, detail: payment,
    }, {
      store: timeClaimStore(pool, { claimKey, slotId: slot.id, locationId: slot.locationId, channel: input.channel, details: input.details, quote, invoiceNumber, recordedBy: input.recordedBy, merchant, host, minDays: input.minDays }),
      fetch: deps.fetch,
    });
  } catch (err) {
    // A database problem after the card was sent. The order says it is being checked.
    const saved = await loadPartyOrder(pool, claimKey).catch(() => null);
    if (saved) return partyAnswer(pool, saved, settings, deps);
    throw err;
  }
  if (result.charged) {
    // A second press that finds the first one approved does not know the card. It changes nothing.
    const methodLabel = result.last4 ? savedMethodLabel(result.brand ?? null, result.last4, 'card') : null;
    try {
      const { paymentRef } = await recordGatewayPayment(pool, { ...payment, methodLabel, brand: result.brand, last4: result.last4, transactionId: result.transactionId });
      const saved = await withTx(pool, client => settlePartyOrder(client, claimKey, { charged: true, transactionId: result.transactionId, methodLabel, last4: result.last4 }));
      if (host.email !== PARTY_EMAIL) await emailSaleReceipt(pool, deps.followUp, paymentRef, undefined, true);
      // Confirmation is a separate email. A failure here never changes the payment or the receipt.
      if (input.channel === 'online' && saved?.bookingId) {
        try {
          await sendPaidPartyConfirmation(pool, saved.bookingId, { followUp: deps.followUp });
        } catch (mailErr) {
          console.error(JSON.stringify({ event: 'party_host_confirmation_failed', bookingId: saved.bookingId, message: mailErr instanceof Error ? mailErr.message.slice(0, 200) : 'unknown' }));
        }
      }
      return await partyAnswer(pool, saved!, settings, deps);
    } catch (err) {
      // The claim is approved, so the next look at this order, or the daily jobs, finish it.
      console.error(JSON.stringify({ event: 'party_order_settle_failed', claimKey, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    }
  }
  const unknown = result.charged || result.unconfirmed === true || result.inFlight || result.staffReason === 'unconfirmed';
  if (unknown) return now().catch(async () => partyAnswer(pool, (await loadPartyOrder(pool, claimKey))!, settings, deps));
  const saved = await withTx(pool, client => settlePartyOrder(client, claimKey, { charged: false }));
  return partyAnswer(pool, saved!, settings, deps, whyDeclined(result));
}
