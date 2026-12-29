/**
 * What a payment is booked for, so the refund window can ask what happens to it.
 *
 * GET /v1/billing/payments/:ref/bookings   every event sign-up, party, and camp place that is still ahead
 *
 * Only this family's own bookings, never a whole event. Nothing here moves money or changes a booking:
 * the page refunds first and then uses the ordinary cancel of each one, which keeps its own history,
 * versions, waitlist, and spots.
 *
 *   event  POST /v1/events/:eventId/registrations/:id/cancel
 *   party  POST /v1/parties/bookings/:id/cancel
 *   camp   POST /v1/goninja/spots/:id/remove, or /keep
 *   shop   POST /v1/pro-shop/desk/status { ids: [id], status: 'canceled', afterRefund: <this payment> }
 *
 * What is over already is left out, because there is nothing to cancel any more.
 *
 * shop: an order a family paid in the members app, for each piece that still waits on Orders. A register
 * sale is never listed: its pieces left with the buyer, or wait on Orders for a reason the desk knows.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { sidesOf } from './brand-side.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { otherDates, paidSpots } from './event-money-notes.ts';
import { eventRegistrationEnabled } from './event-registration-staff.ts';
import { isDesk } from './gn-access.ts';
import { campLines } from './gn-owed.ts';
import { findSessions } from './gn-sessions.ts';
import { whenWords } from './gn-words.ts';
import { leftOnLine, linesTotal, loadMoneyTaken, loadPaidPayment, type MoneyTaken, type PaidPayment } from './money-back.ts';
import { isCanceled, loadParty } from './party-guests.ts';
import { cancelMath, partyMay } from './party-staff.ts';
import { partySettings } from './party-times.ts';
import { partyWhen } from './party-words.ts';
import type { Queryable } from './payment-link.ts';
import { assertUuid } from './query.ts';
import { assertCanRefund } from './refund-access.ts';
import { isAppSale, saleKeyOf } from './sale-returns.ts';
import { saleOrderKey } from './shop-sales.ts';

type Booking = {
  id: string;
  /** First name when that is all there is, as staff know the child. */
  name: string;
  /** The event, or the camp. A party has no name of its own. */
  what: string;
  /** "Saturday, January 9, 2027". Empty when the event has no date. */
  when: string;
  locationId: string | null;
  /** This login may cancel it here. */
  mayCancel: boolean;
  /** Why not. */
  why: string;
};
export type RefundBooking =
  | Booking & { kind: 'event'; eventId: string; waitlisted: boolean; /** The line of the payment, when it says which one is theirs. */ lineNo?: number; /** What was paid for them. Null when the payment does not say which part is theirs. */ partCents: number | null }
  | Booking & { kind: 'party'; version: string; paidCents: number; wentBackCents: number; /** What the rule keeps when it is canceled today. */ ruleFeeCents: number }
  | Booking & { kind: 'camp'; /** The line of the payment. It stays the same when the child moves, and `id` does not. */ itemId: string; version: string; partCents: number; /** What went back for this child, for the answer that the child still comes. */ wentBackCents: number }
  /** A piece of an order paid in the members app that was not picked up yet. `id` is its line on Orders, `name` the student, `what` the item. */
  | Booking & { kind: 'shop'; /** What was paid for it. Null when the payment does not say which line it is. */ partCents: number | null; /** It is at the school now, set aside for the family. False: it still has to be ordered or to arrive. */ onShelf: boolean };

export function isRefundBookingsPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'billing' && parts[2] === 'payments' && parts[4] === 'bookings' && parts.length === 5;
}

export async function handleRefundBookings(input: { paymentRef: string; actor: Actor | null; db: Queryable; env: { EVENT_REGISTRATION_ENABLED?: string } | undefined }): Promise<{ status: number; body: { bookings: RefundBooking[] } }> {
  const { actor, db } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertCanRefund(actor);
  const paid = await loadPaidPayment(db, { paymentRef: assertUuid(input.paymentRef) });
  if (!paid || !canSeeLocation(actor, paid.locationId)) throw new CrmError(404, 'payment_not_found', 'That payment is not in the CRM.');
  const taken = (await loadMoneyTaken(db, [paid.paymentRef])).get(paid.paymentRef);
  return {
    status: 200,
    body: { bookings: paid.source === 'camp' ? await campsOn(db, actor, paid, taken) : [...await eventsOn(db, actor, paid, input.env), ...await partiesOn(db, actor, paid, taken), ...await pickupsOn(db, actor, paid)] },
  };
}

/** Pieces of an order paid in the members app that still wait on Orders, in the order of the bag. */
async function pickupsOn(db: Queryable, actor: Actor, paid: PaidPayment): Promise<RefundBooking[]> {
  const saleKey = await saleKeyOf(db, paid.paymentRef);
  if (!saleKey || !isAppSale(saleKey)) return [];
  const prefix = saleOrderKey(saleKey, 0).slice(0, -1);
  const rows = (await db.query(
    `select l.id::text as id, l.request_key, l.location_id, l.buyer_name, l.item_name, coalesce(l.variant, '') as variant, l.qty, l.status
       from pro_shop_desk_lines l
      where left(l.request_key, length($1)) = $1 and l.status not in ('picked_up', 'canceled')`, [prefix])).rows;
  const place = (row: Record<string, unknown>) => Number(String(row.request_key).slice(prefix.length));
  return rows.filter(row => Number.isInteger(place(row))).sort((a, b) => place(a) - place(b)).map((row): RefundBooking => {
    // The ledger counts the lines of the bag from 1, in the same order.
    const line = paid.lines.find(one => one.lineNo === place(row) + 1);
    const here = canSeeLocation(actor, String(row.location_id));
    return {
      kind: 'shop', id: String(row.id), name: String(row.buyer_name || ''), when: '', locationId: String(row.location_id),
      what: String(row.item_name) + (row.variant ? ' · ' + row.variant : '') + (Number(row.qty) > 1 ? ' × ' + row.qty : ''),
      partCents: line ? linesTotal([line]) : null, onShelf: row.status === 'received' || row.status === 'ready_for_pickup',
      mayCancel: here, why: here ? '' : 'This order is at a school that is not on your login. Ask that school to cancel the pickup.',
    };
  });
}

async function eventsOn(db: Queryable, actor: Actor, paid: PaidPayment, env: { EVENT_REGISTRATION_ENABLED?: string } | undefined): Promise<RefundBooking[]> {
  const today = chicagoToday(), on = eventRegistrationEnabled(env);
  const paidFor = await paidSpots(db, paid);
  const ahead = [...paidFor, ...await otherDates(db, paidFor)].filter(spot => !spot.off && (!spot.from || (spot.to || spot.from) >= today));
  // In the order of the payment, as the window lists it at the top.
  return ahead.sort((a, b) => Math.min(...a.lineNos) - Math.min(...b.lineNos)).map(spot => {
    const here = !spot.locationId || canSeeLocation(actor, spot.locationId);
    return {
      kind: 'event' as const, ...(spot.known && spot.lineNos.length === 1 ? { lineNo: spot.lineNos[0] } : {}), id: spot.registrationId, eventId: spot.eventId, name: spot.name, what: spot.eventName, when: spot.from ? whenWords({ from: spot.from, to: spot.to || spot.from }) : '',
      locationId: spot.locationId, waitlisted: spot.waitlisted, partCents: spot.known ? linesTotal(paid.lines.filter(line => spot.lineNos.includes(line.lineNo))) : null,
      mayCancel: here && on, why: !here ? 'This event is at a school that is not on your login. Ask that school to cancel the booking.' : on ? '' : 'Event sign-ups are turned off in the CRM right now, so this cannot be canceled here.',
    };
  });
}

async function partiesOn(db: Queryable, actor: Actor, paid: PaidPayment, taken: MoneyTaken | undefined): Promise<RefundBooking[]> {
  const ids = (await db.query(
    `select b.id::text as id from party_bookings b join party_orders o on o.id = b.order_id
       join manual_payments p on p.claim_key = o.claim_key and p.entry_type = 'payment' and p.payment_ref = $1 group by b.id`, [paid.paymentRef])).rows;
  const out: RefundBooking[] = [];
  for (const { id } of ids) {
    const party = await loadParty(db, 'id', String(id));
    if (!party || isCanceled(party) || party.started) continue;
    const settings = await partySettings(db, party.location_id);
    const may = canSeeLocation(actor, party.location_id) && partyMay(actor, party.location_id).cancel;
    out.push({
      kind: 'party', id: party.id, version: String(party.version), name: String(party.child_first || party.child_name || '').trim(), what: '', when: partyWhen(party.date, party.time), locationId: party.location_id,
      paidCents: paid.totalCents, wentBackCents: taken?.cents ?? 0, ruleFeeCents: cancelMath(party, settings).feeCents, mayCancel: may, why: may ? '' : 'Only an owner or a manager can cancel a party.',
    });
  }
  return out;
}

async function campsOn(db: Queryable, actor: Actor, paid: PaidPayment, taken: MoneyTaken | undefined): Promise<RefundBooking[]> {
  const lines = (await campLines(db, paid, lineNo => leftOnLine(paid.lines, taken?.lines ?? [], lineNo))).filter(line => line.state === 'on' && line.spotId);
  if (!lines.length) return [];
  const today = chicagoToday();
  const sessions = new Map((await findSessions(db, 's.id = any($1::uuid[])', [[...new Set(lines.map(line => line.sessionId))]])).map(session => [session.id, session]));
  const camps = (await sidesOf(db, actor))?.camps ?? [];
  const versions = new Map((await db.query(
    `select id::text as id, to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as version from gn_spots where id = any($1::uuid[])`, [lines.map(line => line.spotId)])).rows.map(row => [String(row.id), String(row.version)]));
  return lines.flatMap((line): RefundBooking[] => {
    const session = sessions.get(line.sessionId);
    if (!session || session.to < today) return [];
    const partCents = linesTotal(paid.lines.filter(one => one.lineNo === line.lineNo));
    const may = isDesk(actor) && camps.includes(session.locationId);
    return [{
      kind: 'camp', id: String(line.spotId), itemId: line.itemId, version: versions.get(String(line.spotId)) ?? '', name: `${line.child} ${line.last}`.trim(), what: session.name, when: whenWords(session), locationId: session.locationId,
      partCents, wentBackCents: partCents - Math.max(0, leftOnLine(paid.lines, taken?.lines ?? [], line.lineNo)), mayCancel: may, why: may ? '' : 'Camps are not on your login at this location.',
    }];
  });
}
