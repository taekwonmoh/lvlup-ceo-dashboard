/**
 * The task in Billing for a party that was refunded, and that somebody meant to cancel with the refund.
 *
 * The refund window sends the money back first and cancels the party after it. When its page is closed in
 * between, or the refund gets its answer hours later, nobody would know that the party has to come off the
 * calendar. Canceling the party closes the task. Nothing here moves money or changes a party.
 *
 * The payment code (money-back.ts) uses this, so it reads the words of a party and never one of its pages.
 */
import type { PaidPayment } from './money-back.ts';
import { LIVE, partyWhen } from './party-words.ts';
import type { Queryable } from './payment-link.ts';
import { addPaymentTask } from './payment-tasks.ts';

export const partyTaskKey = (bookingId: string) => `party-refunded-on-calendar:${bookingId}`;

/** Opens again when somebody pressed Done after an earlier refund. Call it with the payment's lock held, in the transaction that saves the refund. */
export async function notePartyRefunded(db: Queryable, paid: PaidPayment, bookingId: string): Promise<void> {
  const party = (await db.query(
    `select b.id::text as id, coalesce(nullif(btrim(b.child_first), ''), nullif(btrim(b.child_name), '')) as child,
            to_char(s.starts_at at time zone 'America/Chicago', 'YYYY-MM-DD') as date, to_char(s.starts_at at time zone 'America/Chicago', 'HH24:MI') as time
       from party_bookings b join party_slots s on s.id = b.slot_id join party_orders o on o.id = b.order_id
       join manual_payments p on p.claim_key = o.claim_key and p.entry_type = 'payment'
      where b.id = $1 and p.payment_ref = $2 and b.${LIVE} and s.starts_at > now() limit 1`, [bookingId, paid.paymentRef])).rows[0];
  if (!party) return;
  await addPaymentTask(db, {
    key: partyTaskKey(bookingId), locationId: paid.locationId, memberId: null, paymentRef: paid.paymentRef, invoiceNumber: paid.invoiceNumber,
    title: 'Refunded, and the party is still on the calendar',
    body: `${party.child ? `The party for ${party.child}` : 'The party'} on ${partyWhen(String(party.date), String(party.time))} was refunded and is still on the calendar. Open Parties and press Cancel the party. If it still happens, press Done here.`,
  }, true);
}
