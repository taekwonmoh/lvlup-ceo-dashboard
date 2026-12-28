/**
 * Online payment for an event: the per-school switch, and the record of each payment.
 *
 * One press of Pay is one row in event_orders, with the same key as its gateway claim:
 *
 *   holdEventSeats    before the card is charged, in the claim's own transaction. Takes the
 *                     seats, so the last spot is never sold twice.
 *   settleEventOrder  after a clear answer. Paid puts everyone on the roster. Declined gives
 *                     the seats back. An answer nobody knows leaves the seats held.
 *   finishEventOrders the daily job, for an answer that was saved while the order was not.
 *
 * Staff settle an unclear one under Billing, Charges to check, which calls settleEventOrder.
 * Nothing here charges a card or calls the network.
 */
import { REASON_TEXT } from './billing-words.ts';
import { chicagoToday } from './dates.ts';
import { deskEventPayments } from './desk-due.ts';
import { recordRedemption } from './discounts.ts';
import { CrmError } from './errors.ts';
import { lockEventForSignup } from './event-seats.ts';
import { addPaymentTask } from './payment-tasks.ts';
import type { Queryable } from './payment-link.ts';
import { FRESH, withTx, type Sql, type SqlPool } from './query.ts';
import { saveEntry, seatSecondDate, type AgreedEntry } from './tournament-entries.ts';
import { loadPrepaid, savePicks } from './tournament-paid.ts';
import { usd } from './tournament-rules.ts';

// ---------------------------------------------------------------------------
// The switch. No row means off.
// ---------------------------------------------------------------------------

/** The schools that take payment online for events. */
export async function schoolsTakingEventPayments(db: Queryable): Promise<Set<string>> {
  const rows = (await db.query(`select location_id from event_payment_settings where take_payment_online`)).rows;
  return new Set(rows.map(row => String(row.location_id)));
}

export async function eventPaymentsOn(db: Queryable, locationId: string): Promise<boolean> {
  return (await schoolsTakingEventPayments(db)).has(locationId);
}

export async function saveEventPayments(db: Queryable, locationId: string, on: boolean, by: string): Promise<void> {
  await db.query(
    `insert into event_payment_settings (location_id, take_payment_online, updated_by) values ($1, $2, $3)
     on conflict (location_id) do update
       set take_payment_online = excluded.take_payment_online, updated_by = excluded.updated_by, updated_at = now()`,
    [locationId, on, by.slice(0, 120)],
  );
}

// ---------------------------------------------------------------------------
// Orders.
// ---------------------------------------------------------------------------

export type OrderAttendee = {
  /** A student in the CRM, or null for a guest. */
  memberId: string | null;
  name: string;
  age?: string | null;
  /** The price before any promo code. */
  listCents: number;
  discountCents: number;
  /** This person's share of the card fee. */
  feeCents: number;
  totalCents: number;
  /** Set for a tournament: the events, and how the price was made. */
  entry?: AgreedEntry | null;
};

/** What the family agreed to, kept so a receipt never changes with the event. */
export type OrderQuote = {
  eventName: string;
  startsOn: string | null;
  startTime: string | null;
  tierName: string | null;
  promoLabel: string | null;
  subtotalCents: number;
  discountCents: number;
  feeCents: number;
  totalCents: number;
  /** The other date of a tournament package. */
  secondDate?: { name: string; startsOn: string | null } | null;
};

export type EventOrderDraft = {
  claimKey: string;
  eventId: string;
  locationId: string;
  merchantLocationId: string;
  familyId: string | null;
  buyerName: string | null;
  buyerEmail: string;
  buyerPhone: string | null;
  attendees: OrderAttendee[];
  tierId: string | null;
  discountId: string | null;
  formData: Record<string, string>;
  quote: OrderQuote;
  invoiceNumber: string;
  methodLabel: string | null;
  last4: string | null;
  /** The other date of a tournament package, for the people who took it. */
  secondEventId?: string | null;
};

export type EventOrder = EventOrderDraft & {
  id: string;
  seats: number;
  status: 'checking' | 'paid' | 'declined';
  transactionId: string | null;
  createdOn: string;
};

const COLUMNS = `id, claim_key, event_id, location_id, merchant_location_id, family_id, buyer_name, buyer_email, buyer_phone, attendees,
  seats, tier_id, discount_id, form_data, quote, invoice_number, method_label, last4, transaction_id, status, second_event_id,
  to_char(created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as created_on`;

const maybe = (value: unknown) => (value == null ? null : String(value));

function fromRow(row: Record<string, any>): EventOrder {
  return {
    id: String(row.id), claimKey: String(row.claim_key), eventId: String(row.event_id), locationId: String(row.location_id),
    merchantLocationId: String(row.merchant_location_id), familyId: maybe(row.family_id),
    buyerName: maybe(row.buyer_name), buyerEmail: String(row.buyer_email), buyerPhone: maybe(row.buyer_phone),
    attendees: row.attendees as OrderAttendee[], seats: Number(row.seats), tierId: maybe(row.tier_id), discountId: maybe(row.discount_id),
    formData: row.form_data as Record<string, string>, quote: row.quote as OrderQuote, invoiceNumber: String(row.invoice_number),
    methodLabel: maybe(row.method_label), last4: maybe(row.last4), transactionId: maybe(row.transaction_id),
    status: row.status as EventOrder['status'], createdOn: String(row.created_on), secondEventId: maybe(row.second_event_id),
  };
}

export async function loadEventOrder(db: Queryable, claimKey: string): Promise<EventOrder | null> {
  const row = (await db.query(`select ${COLUMNS} from event_orders where claim_key = $1`, [claimKey])).rows[0];
  return row ? fromRow(row) : null;
}

const refuse = (code: string, message: string) => new CrmError(409, code, message);
const NOTHING = 'Nothing was charged.';

/** The rows a guest already has at this event, by email and the name of who is coming: signed up here, waiting for a spot, or added by staff. */
export async function guestSignups(client: Sql, eventId: string, email: string, name: string): Promise<Array<Record<string, unknown>>> {
  return (await client.query(
    `select r.id::text as id, r.status, (r.order_id is not null or coalesce(r.amount_paid_cents, 0) > 0 or coalesce(r.payment_status, '') in ('paid', 'free')) as paid
       from event_registrations r join leads l on l.id = r.lead_id
      where r.event_id = $1 and r.status in ('registered', 'waitlisted') and lower(btrim(l.email)) = lower(btrim($2))
        and lower(btrim(coalesce(nullif(btrim(l.child_name), ''), l.guardian_name))) = lower(btrim($3)) order by r.status, r.id`, [eventId, email, name])).rows;
}

/** The same rows. `paid`: nothing is left to pay for that row, online or at the desk. */
async function guestRows(client: Sql, eventId: string, email: string, name: string): Promise<Array<{ id: string; status: string; paid: boolean }>> {
  const rows = await guestSignups(client, eventId, email, name);
  const desk = await deskEventPayments(client as unknown as Queryable, rows.map(row => String(row.id)));
  return rows.map(row => ({ id: String(row.id), status: String(row.status), paid: row.paid === true || (desk.get(String(row.id))?.keptCents ?? 0) > 0 }));
}

/** The people in an order who also have a spot on the other date. */
const onSecondDate = (order: { secondEventId?: string | null; attendees: OrderAttendee[] }) => (order.secondEventId ? order.attendees.filter(person => person.entry?.package) : []);

/**
 * A student who already paid for the package has their spot. This order is only for events on top, so it
 * takes no other seat and never writes over the spot.
 */
const hasSpot = (person: OrderAttendee) => !!person.entry?.prepaid;
const seatsToTake = (order: { attendees: OrderAttendee[] }) => order.attendees.filter(person => !hasSpot(person)).length;

/** Another parent may have paid for an event a moment ago, and then this price is not right any more. */
async function assertStillOwed(client: Sql, draft: EventOrderDraft): Promise<void> {
  const people = draft.attendees.filter(hasSpot);
  if (!people.length) return;
  const now = await loadPrepaid(client, draft.eventId, people.map(person => String(person.memberId)), { lock: true });
  for (const person of people) {
    const have = now.get(String(person.memberId));
    const part = person.entry!.prepaid!;
    if (!have || have.id !== part.id) throw refuse('not_on_roster', `${person.name} has no spot in this tournament any more. ${NOTHING} Send the school a message.`);
    if (have.coversExtras + have.boughtExtras !== part.covered || (part.fee && have.feePaid)) throw refuse('total_changed', `The price for ${person.name} changed. ${NOTHING} Reload the page and look at it again.`);
  }
}

/** What they picked goes on the spot they have, and the extra events count as paid from now on. */
async function settlePrepaid(client: Sql, order: EventOrder, person: OrderAttendee): Promise<void> {
  const part = person.entry!.prepaid!;
  if (part.extras) {
    await client.query(`insert into tournament_prepaid_extras (prepaid_id, order_id, extras, fee) values ($1, $2, $3, $4) on conflict do nothing`, [part.id, order.id, part.extras, part.fee]);
  }
  const have = (await loadPrepaid(client, order.eventId, [String(person.memberId)])).get(String(person.memberId));
  if (have?.id === part.id && have.registrationId) return savePicks(client, have, person.entry!, order.buyerEmail);
  // Taken off the roster while the card was being charged.
  await addPaymentTask(client, {
    key: `tournament-prepaid-gone:${order.id}:${person.memberId}`, locationId: order.locationId, memberId: person.memberId, invoiceNumber: order.invoiceNumber,
    title: 'Paid for a tournament event without a spot',
    body: `${person.name} paid for an extra event at ${order.quote.eventName} while the spot was being canceled. Nothing was refunded. Decide about the money and tell the family.`,
  });
}

/** A payment that settles on the spot of somebody who already paid before the CRM. Both are kept, and the owner decides. */
async function tellPaidTwice(client: Sql, order: EventOrder, person: OrderAttendee, registrationIds: string[]): Promise<void> {
  const rows = (await client.query(
    `select e.name from tournament_prepaid p join events e on e.id = p.event_id where p.registration_id = any($1::uuid[]) and p.removed_at is null order by e.starts_on`, [registrationIds])).rows;
  if (!rows.length) return;
  await addPaymentTask(client, {
    key: `tournament-paid-twice:${order.id}:${person.memberId}`, locationId: order.locationId, memberId: person.memberId, invoiceNumber: order.invoiceNumber,
    title: 'Paid for a tournament that was already paid',
    body: `${person.name} is on the already paid list for ${rows.map(row => row.name).join(' and ')}, and ${usd(person.totalCents)} was paid here for ${order.quote.eventName} too. Nothing was refunded. Decide about the money and tell the family.`,
  });
}

/** Both dates in one order everywhere, so two payments never wait for each other. */
async function lockDates(client: Sql, order: { eventId: string; secondEventId?: string | null }): Promise<void> {
  if (!order.secondEventId) return;
  for (const id of [order.eventId, order.secondEventId].sort()) await client.query('select 1 from events where id = $1 for update', [id]);
}

/** Which of these students have a payment for this event that nobody has an answer to yet, also as the second date of a package. */
export async function studentsBeingPaid(db: Queryable, eventId: string, memberIds: string[]): Promise<Set<string>> {
  if (!memberIds.length) return new Set();
  const rows = (await db.query(
    `select distinct a->>'memberId' as id from event_orders o, jsonb_array_elements(o.attendees) a
      where o.status = 'checking' and a->>'memberId' = any($2::text[]) and (o.event_id = $1 or (o.second_event_id = $1 and a->'entry'->>'package' = 'true'))`, [eventId, memberIds])).rows;
  return new Set(rows.map(row => String(row.id)));
}
export const beingChecked = (name: string) => refuse('payment_being_checked', `A payment for ${name} is still being checked. Do not pay again. The school can tell you if it went through.`);

/** Nobody pays twice for the same spot, from two tabs, two parents, or a second try after a lost answer. */
async function assertNotSignedUp(client: Sql, draft: EventOrderDraft, other?: string): Promise<void> {
  for (const person of draft.attendees) {
    const have = person.memberId
      ? await client.query(
        `select 1 from event_registrations where event_id = $1 and member_id = $2 and status = 'registered' limit 1`, [draft.eventId, person.memberId])
      : await client.query(
        `select 1 from event_registrations r join leads l on l.id = r.lead_id
          where r.event_id = $1 and r.status = 'registered' and lower(l.email) = lower($2) and lower(btrim(l.child_name)) = lower($3) limit 1`,
        [draft.eventId, draft.buyerEmail, person.name]);
    // A guest staff added, who paid at the desk. One who has not paid yet may pay here, and keeps that spot.
    const paid = !person.memberId && (await guestRows(client, draft.eventId, draft.buyerEmail, person.name)).some(row => row.status === 'registered' && row.paid);
    if ((have.rowCount && !hasSpot(person)) || paid) throw refuse('already_registered', `${person.name} is already signed up for ${other || 'this event'}. ${NOTHING}`);
    const paying = person.memberId
      ? (await studentsBeingPaid(client, draft.eventId, [person.memberId])).size > 0
      : (await client.query(
        `select 1 from event_orders o, jsonb_array_elements(o.attendees) a
          where (o.event_id = $1 or (o.second_event_id = $1 and a->'entry'->>'package' = 'true')) and o.status = 'checking' and lower(o.buyer_email) = lower($2) and lower(a->>'name') = lower($3) limit 1`,
        [draft.eventId, draft.buyerEmail, person.name])).rowCount;
    if (paying) throw beingChecked(person.name);
  }
}

/** A promo code with a limit. The code's row is locked, so the last use goes to one buyer. */
async function assertPromoLeft(client: Sql, draft: EventOrderDraft): Promise<void> {
  if (!draft.discountId) return;
  const code = (await client.query(
    `select active, usage_limit_total, usage_limit_per_customer from discount_definitions where id = $1 for update`, [draft.discountId])).rows[0];
  const used = await promoUses(client, draft.discountId, { familyId: draft.familyId, email: draft.buyerEmail });
  const over = (limit: unknown, count: number) => limit != null && count >= Number(limit);
  if (!code || code.active === false || over(code.usage_limit_total, used.total) || over(code.usage_limit_per_customer, used.mine)) {
    throw refuse('promo_used', `That promo code cannot be used again. ${NOTHING} Take it out and try again.`);
  }
}

export async function promoUses(db: Queryable, discountId: string, who: { familyId: string | null; email: string | null }): Promise<{ total: number; mine: number }> {
  const row = (await db.query(
    `select count(*)::int as total, count(*) filter (where mine)::int as mine from (
       select coalesce(family_id = $2::uuid, false) as mine from discount_redemptions
        where discount_id = $1 and status = 'applied' and coalesce(cart_ref, '') not like 'event:%'
       union all
       select coalesce(family_id = $2::uuid, false) or ($3::text is not null and lower(buyer_email) = lower($3)) from event_orders
        where discount_id = $1 and status in ('checking', 'paid')
     ) uses`,
    [discountId, who.familyId, who.email],
  )).rows[0];
  return { total: Number(row?.total) || 0, mine: Number(row?.mine) || 0 };
}

/**
 * Take the seats and save the order, or refuse with nothing written. The caller's transaction
 * also saves the gateway claim, so there is never a hold without a claim to settle it.
 * 'exists' is the same press of Pay arriving twice.
 */
export async function holdEventSeats(client: Sql, draft: EventOrderDraft): Promise<'held' | 'exists'> {
  const both = onSecondDate(draft);
  if (both.length) await lockDates(client, draft);
  const left = await lockEventForSignup(client, draft.eventId);
  if (await loadEventOrder(client, draft.claimKey)) return 'exists';
  await assertNotSignedUp(client, draft);
  await assertStillOwed(client, draft);
  const seats = draft.attendees.length;
  const takes = seatsToTake(draft);
  if (both.length) {
    const name = draft.quote.secondDate?.name || 'the other tournament';
    const room = await lockEventForSignup(client, draft.secondEventId!);
    await assertNotSignedUp(client, { ...draft, eventId: draft.secondEventId!, attendees: both }, name);
    if (room < both.length) throw refuse('event_full', `The package needs a spot at both tournaments, and ${name} ${room < 1 ? 'is full' : `has only ${room} left`}. ${NOTHING} You can still sign up for one.`);
  }
  if (left < takes) {
    throw refuse('event_full', left < 1
      ? `This event is full now. ${NOTHING}`
      : `Only ${left === 1 ? '1 spot is' : `${left} spots are`} left, and you picked ${takes} people. ${NOTHING}`);
  }
  if (draft.tierId) {
    const tier = (await client.query(
      `select t.capacity, (select count(*)::int from event_registrations r join event_orders o on o.id = r.order_id
                            where o.tier_id = t.id and r.status = 'registered')
                        + (select coalesce(sum(o.seats), 0)::int from event_orders o where o.tier_id = t.id and o.status = 'checking') as taken
         from event_price_tiers t where t.id = $1`, [draft.tierId])).rows[0];
    const open = tier?.capacity == null ? Infinity : Number(tier.capacity) - Number(tier.taken);
    if (open < seats) {
      throw refuse('tier_full', open < 1 ? `That price option is sold out. ${NOTHING} Choose another one.`
        : `Only ${open === 1 ? '1 spot is' : `${open} spots are`} left at that price, and you picked ${seats} people. ${NOTHING}`);
    }
  }
  await assertPromoLeft(client, draft);
  await client.query(
    `insert into event_orders (claim_key, event_id, location_id, merchant_location_id, family_id, buyer_name, buyer_email, buyer_phone, attendees,
                               seats, tier_id, discount_id, form_data, quote, total_cents, invoice_number, method_label, last4, second_event_id, second_seats)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13::jsonb, $14::jsonb, $15, $16, $17, $18, $19, $20)`,
    [draft.claimKey, draft.eventId, draft.locationId, draft.merchantLocationId, draft.familyId, draft.buyerName, draft.buyerEmail, draft.buyerPhone,
      JSON.stringify(draft.attendees), seats, draft.tierId, draft.discountId, JSON.stringify(draft.formData), JSON.stringify(draft.quote),
      draft.quote.totalCents, draft.invoiceNumber, draft.methodLabel, draft.last4, both.length ? draft.secondEventId : null, both.length],
  );
  if (takes) await client.query(`update events set registered = coalesce(registered, 0) + $2 where id = $1`, [draft.eventId, takes]);
  if (both.length) await client.query(`update events set registered = coalesce(registered, 0) + $2 where id = $1`, [draft.secondEventId, both.length]);
  return 'held';
}

export type OrderAnswer =
  | { charged: false }
  | { charged: true; transactionId: string | null; methodLabel?: string | null; last4?: string | null };

type Seat = { id: string; freed: number };

/** Put one paid person on the roster. Somebody on the waitlist moves up, and one staff already added keeps that row, student or guest. */
async function seatPerson(client: Sql, order: EventOrder, person: OrderAttendee, paidOn: string): Promise<Seat> {
  const paid = [order.id, person.totalCents, person.totalCents > 0 ? 'paid' : 'free', paidOn];
  if (person.memberId) {
    const have = (await client.query(
      `select id, status from event_registrations where event_id = $1 and member_id = $2 and status <> 'cancelled' order by status limit 1`,
      [order.eventId, person.memberId])).rows[0];
    if (have) {
      await client.query(
        `update event_registrations set status = 'registered', order_id = $2, amount_paid_cents = $3, payment_status = $4, paid_on = $5::date where id = $1`,
        [have.id, ...paid]);
      return { id: String(have.id), freed: have.status === 'registered' ? 1 : 0 };
    }
    const added = await client.query(
      `insert into event_registrations (event_id, member_id, family_id, status, order_id, amount_paid_cents, payment_status, paid_on, registered_at)
       select $1, m.id, m.family_id, 'registered', $3, $4, $5, $6::date, now() from members m where m.id = $2 returning id`,
      [order.eventId, person.memberId, ...paid]);
    if (added.rowCount) return { id: String(added.rows[0].id), freed: 0 };
  }
  const lead = (await client.query(
    `insert into leads (location_id, guardian_name, email, phone, child_name, child_age, source, status)
     values ($1, $2, $3, $4, $5, $6, 'event_page', 'new') returning id`,
    [order.locationId, order.buyerName || person.name, order.buyerEmail, order.buyerPhone, person.name, person.age || null])).rows[0];
  const own = person.memberId ? undefined : (await guestRows(client, order.eventId, order.buyerEmail, person.name)).find(row => !row.paid);
  if (own) {
    await client.query(
      `update event_registrations set status = 'registered', order_id = $2, amount_paid_cents = $3, payment_status = $4, paid_on = $5::date, lead_id = $6 where id = $1`,
      [own.id, ...paid, lead.id]);
    return { id: String(own.id), freed: own.status === 'registered' ? 1 : 0 };
  }
  const guest = await client.query(
    `insert into event_registrations (event_id, lead_id, status, order_id, amount_paid_cents, payment_status, paid_on, registered_at)
     values ($1, $2, 'registered', $3, $4, $5, $6::date, now()) returning id`,
    [order.eventId, lead.id, ...paid]);
  return { id: String(guest.rows[0].id), freed: 0 };
}

/** Save a clear answer, once, however many times it is reported. Runs in the caller's transaction. */
export async function settleEventOrder(client: Sql, claimKey: string, answer: OrderAnswer): Promise<EventOrder | null> {
  const row = (await client.query(`select ${COLUMNS} from event_orders where claim_key = $1 for update`, [claimKey])).rows[0];
  if (!row) return null;
  const order = fromRow(row);
  if (!answer.charged) {
    if (order.status !== 'checking') return order;
    await lockDates(client, order);
    await client.query(`update events set registered = greatest(coalesce(registered, 0) - $2, 0) where id = $1`, [order.eventId, seatsToTake(order)]);
    if (order.secondEventId) await client.query(`update events set registered = greatest(coalesce(registered, 0) - $2, 0) where id = $1`, [order.secondEventId, onSecondDate(order).length]);
    await client.query(`update event_orders set status = 'declined', updated_at = now() where id = $1`, [order.id]);
    return { ...order, status: 'declined' };
  }
  const card = { methodLabel: answer.methodLabel || order.methodLabel, last4: answer.last4 || order.last4, transactionId: answer.transactionId || order.transactionId };
  if (order.status !== 'paid') {
    await lockDates(client, order);
    const event = (await client.query(`select cancelled_at from events where id = $1 for update`, [order.eventId])).rows[0];
    const both = onSecondDate(order);
    let freed = 0;
    let secondFreed = 0;
    for (const person of order.attendees) {
      if (hasSpot(person)) { await settlePrepaid(client, order, person); continue; }
      const seat = await seatPerson(client, order, person, chicagoToday());
      freed += seat.freed;
      const spots = [seat.id];
      if (both.includes(person)) {
        const there = await seatSecondDate(client, { registrationId: seat.id, eventName: order.quote.eventName }, order.secondEventId!, person.entry!, order.buyerEmail);
        secondFreed += there.freed;
        spots.push(there.id);
      } else if (person.entry) await saveEntry(client, seat.id, person.entry, { by: order.buyerEmail });
      if (person.entry && person.memberId && person.totalCents) await tellPaidTwice(client, order, person, spots);
    }
    const second = (order.status === 'checking' ? 0 : both.length) - secondFreed;
    if (second) await client.query(`update events set registered = greatest(coalesce(registered, 0) + $2, 0) where id = $1`, [order.secondEventId, second]);
    // A declined order had given its seats back.
    const change = (order.status === 'checking' ? 0 : seatsToTake(order)) - freed;
    if (change) await client.query(`update events set registered = greatest(coalesce(registered, 0) + $2, 0) where id = $1`, [order.eventId, change]);
    if (order.discountId) {
      await recordRedemption(client, {
        discountId: order.discountId, familyId: order.familyId, memberId: order.attendees[0]?.memberId, locationId: order.locationId,
        cartRef: claimKey, appliedCents: order.quote.discountCents, status: 'applied',
      });
    }
    const off = event?.cancelled_at || (both.length && (await client.query(`select cancelled_at from events where id = $1`, [order.secondEventId])).rows[0]?.cancelled_at);
    if (off) {
      await addPaymentTask(client, {
        key: `event-paid-cancelled:${order.id}`, locationId: order.locationId, memberId: order.attendees[0]?.memberId ?? null, invoiceNumber: order.invoiceNumber,
        title: 'Paid for an event that was canceled',
        body: `${order.attendees.map(person => person.name).join(', ')} paid for ${order.quote.eventName} as it was being canceled. Nothing was refunded.`,
      });
    }
  }
  await client.query(
    `update event_orders set status = 'paid', method_label = $2, last4 = $3, transaction_id = $4, updated_at = now() where id = $1`,
    [order.id, card.methodLabel, card.last4, card.transactionId]);
  return { ...order, ...card, status: 'paid' };
}

/** SQL: what the saved claim says about its order. Null while nobody knows. */
const CLAIM_ANSWER = `case when c.status = 'approved' then true
  when c.status = 'declined' and c.staff_reason is distinct from 'unconfirmed' then false end`;

/** The order now. If the answer was saved but the order was not finished, it is finished here. */
export async function readEventOrder(pool: SqlPool, claimKey: string): Promise<EventOrder | null> {
  const order = await loadEventOrder(pool, claimKey);
  if (order?.status !== 'checking') return order;
  const claim = (await pool.query(
    `select ${CLAIM_ANSWER} as charged, c.gateway_trans_id from billing_gateway_claims c where c.idempotency_key = $1 ${FRESH}`, [claimKey])).rows[0];
  if (claim?.charged == null) return order;
  return withTx(pool, client => settleEventOrder(client, claimKey, claim.charged ? { charged: true, transactionId: maybe(claim.gateway_trans_id) } : { charged: false }));
}

const wentBack = (types: string) => `coalesce((select -sum(b.amount_cents + b.tax_cents + b.fee_cents) from manual_payments b
   where b.entry_type in (${types}) and b.status = 'paid'
     and b.refund_of = (select p.payment_ref from manual_payments p where p.claim_key = o.claim_key and p.entry_type = 'payment' limit 1)), 0)::int`;
/**
 * SQL columns: what went back so far on order `o`. The school refunded it, the bank returned
 * it, or the cardholder disputed it. It comes off the whole payment, not off one person.
 */
export const ORDER_MONEY_BACK = `${wentBack("'refund', 'void'")} as refunded, ${wentBack("'return'")} as returned, ${wentBack("'chargeback'")} as disputed`;

/**
 * The payment lines of the students who canceled, when a refund is exactly what is left of one
 * of them, or of all of them. The money then comes off their part and not the brother's or
 * sister's who is still going. Null when it is any other amount.
 */
export async function canceledLines(db: Queryable, paid: { paymentRef: string; lines: Array<{ lineNo: number; description: string | null }> }, left: (lineNo: number) => number, refundCents: number): Promise<number[] | null> {
  const gone = (await db.query(
    `select coalesce(a.person->>'name', l.child_name) as name
       from event_orders o join manual_payments p on p.claim_key = o.claim_key and p.entry_type = 'payment' and p.line_no = 1
       join event_registrations r on r.order_id = o.id and r.status = 'cancelled'
       left join leads l on l.id = r.lead_id
       left join lateral (select person from jsonb_array_elements(o.attendees) person where person->>'memberId' = r.member_id::text limit 1) a on true
      where p.payment_ref = $1`, [paid.paymentRef])).rows.map(row => String(row.name || ''));
  const lines = paid.lines.filter(line => left(line.lineNo) > 0 && gone.some(name => name && String(line.description || '').endsWith(`, ${name}`))).map(line => line.lineNo);
  if (!lines.length) return null;
  if (lines.reduce((sum, lineNo) => sum + left(lineNo), 0) === refundCents) return lines;
  const one = lines.find(lineNo => left(lineNo) === refundCents);
  return one ? [one] : null;
}

export type SignupPayment = {
  /** The school that was paid. An event for every school has none of its own. */
  locationId: string;
  paymentRef: string | null;
  name: string;
  amountCents: number;
  /** The whole payment, how many people it covers, and what went back on it: refunded, returned by the bank, or disputed. */
  paymentCents: number;
  people: number;
  refundedCents: number;
  returnedCents: number;
  disputedCents: number;
  /** What staff do about a return or a dispute, in the words tuition uses. Null when there is none, or the spot was given up. */
  problem: string | null;
  methodLabel: string;
  invoiceNumber: string;
  paidOn: string | null;
  /** Who is coming, when someone with no login paid. */
  guestName: string;
  /** "Kim Sample, kim@example.test, 608 555 0100" for someone who paid with no login. */
  paidBy: string;
  answers: Array<{ label: string; value: string }>;
};
export type PaymentBeingChecked = { locationId: string; names: string[]; totalCents: number | null; invoiceNumber: string | null };

/** Orders for one event whose answer came in after the page that sent them was closed. */
export async function finishOrdersFor(pool: SqlPool, eventId: string): Promise<void> {
  const rows = (await pool.query(
    `select o.claim_key from event_orders o join billing_gateway_claims c on c.idempotency_key = o.claim_key
      where (o.event_id = $1 or o.second_event_id = $1) and o.status = 'checking' and ${CLAIM_ANSWER} is not null order by o.created_at limit 50`, [eventId])).rows;
  for (const row of rows) await readEventOrder(pool, String(row.claim_key));
}

/** For the staff roster: what each sign-up paid, online or at the register, and the spots held while a payment is looked up. */
export async function rosterPayments(db: Queryable, eventId: string): Promise<{ paid: Map<string, SignupPayment>; checking: PaymentBeingChecked[] }> {
  const rows = (await db.query(
    `select r.id, r.status, r.amount_paid_cents, to_char(r.paid_on, 'YYYY-MM-DD') as paid_on, o.location_id, o.method_label,
            (select p.payment_ref from manual_payments p where p.claim_key = o.claim_key and p.entry_type = 'payment' limit 1) as payment_ref,
            coalesce(btrim(concat_ws(' ', m.first_name, m.last_name)), '') as member_name, o.invoice_number, o.form_data, o.family_id,
            o.buyer_name, o.buyer_email, o.buyer_phone, o.total_cents, o.seats, e.custom_fields, l.child_name, ${ORDER_MONEY_BACK}
       from event_registrations r join event_orders o on o.id = r.order_id join events e on e.id = r.event_id
       left join leads l on l.id = r.lead_id left join members m on m.id = r.member_id
      where r.event_id = $1`, [eventId])).rows;
  const checking = (await db.query(
    `select location_id, attendees, total_cents, invoice_number, event_id <> $1 as second from event_orders
      where (event_id = $1 or second_event_id = $1) and status = 'checking' order by created_at`, [eventId])).rows;
  const paid = new Map<string, SignupPayment>(rows.map(row => {
    const fields = Array.isArray(row.custom_fields) ? row.custom_fields as Array<{ key: string; label: string }> : [];
    return [String(row.id), {
      locationId: String(row.location_id), paymentRef: maybe(row.payment_ref), name: String(row.member_name || row.child_name || 'Someone'),
      amountCents: Number(row.amount_paid_cents) || 0, paymentCents: Number(row.total_cents) || 0, people: Number(row.seats) || 1,
      refundedCents: Number(row.refunded) || 0, returnedCents: Number(row.returned) || 0, disputedCents: Number(row.disputed) || 0,
      problem: row.status === 'cancelled' ? null : row.disputed ? REASON_TEXT.payment_disputed : row.returned ? REASON_TEXT.payment_returned : null,
      methodLabel: String(row.method_label || ''),
      invoiceNumber: String(row.invoice_number), paidOn: maybe(row.paid_on), guestName: String(row.child_name || ''),
      paidBy: row.family_id ? '' : [row.buyer_name, row.buyer_email, row.buyer_phone].filter(Boolean).join(', '),
      answers: Object.entries(row.form_data as Record<string, string> || {})
        .map(([key, value]) => ({ label: fields.find(field => field.key === key)?.label || key, value: String(value) })),
    }];
  }));
  const others = (await db.query(
    `select r.id::text as id, r.status, coalesce(nullif(btrim(concat_ws(' ', m.first_name, m.last_name)), ''), l.guardian_name, 'Someone') as name
       from event_registrations r left join members m on m.id = r.member_id left join leads l on l.id = r.lead_id
      where r.event_id = $1 and r.order_id is null`, [eventId])).rows;
  const desk = await deskEventPayments(db, others.map(row => String(row.id)));
  for (const row of others) {
    const pay = desk.get(String(row.id));
    if (!pay) continue;
    paid.set(String(row.id), {
      locationId: pay.locationId, paymentRef: pay.paymentRef, name: String(row.name), amountCents: pay.totalCents, paymentCents: pay.totalCents, people: 1,
      refundedCents: pay.refundedCents, returnedCents: pay.returnedCents, disputedCents: pay.disputedCents,
      problem: row.status === 'cancelled' ? null : pay.disputedCents ? REASON_TEXT.payment_disputed : pay.returnedCents ? REASON_TEXT.payment_returned : null,
      methodLabel: pay.methodLabel, invoiceNumber: pay.invoiceNumber, paidOn: pay.paidOn, guestName: '', paidBy: '', answers: [],
    });
  }
  return {
    paid,
    checking: checking.map(row => ({
      locationId: String(row.location_id),
      names: (row.attendees as OrderAttendee[]).filter(person => !row.second || person.entry?.package).map(person => person.name), totalCents: Number(row.total_cents), invoiceNumber: String(row.invoice_number),
    })),
  };
}

/** The daily job. A payment that went through while the Worker stopped still puts the family on the roster. */
export async function finishEventOrders(pool: SqlPool): Promise<{ found: number; finished: number }> {
  const rows = (await pool.query(
    `select o.claim_key from event_orders o join billing_gateway_claims c on c.idempotency_key = o.claim_key
      where o.status = 'checking' and c.updated_at < now() - interval '2 minutes' and ${CLAIM_ANSWER} is not null
      order by o.created_at limit 500`)).rows;
  let finished = 0;
  for (const row of rows) {
    try {
      if ((await readEventOrder(pool, String(row.claim_key)))?.status !== 'checking') finished += 1;
    } catch (err) {
      console.error(JSON.stringify({ event: 'event_order_finish_failed', claimKey: row.claim_key, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    }
  }
  return { found: rows.length, finished };
}
