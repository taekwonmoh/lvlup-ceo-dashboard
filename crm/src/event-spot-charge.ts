/**
 * A card charge for one event spot whose end is not in the payment history yet: what staff are told about
 * it, and the note when it turns out to be paid for a spot that is off the event by then.
 */
import type { DeskDue } from './desk-due.ts';
import type { Queryable } from './payment-link.ts';
import { addPaymentTask } from './payment-tasks.ts';

/** SQL: how long an answer from the card network can still be on its way. A request there ends after 30 seconds. */
export const ANSWER_TIME = `interval '2 minutes'`;

/** Card money for one event spot that is not in the payment history. */
export type SpotCharge = {
  locationId: string; cents: number; invoiceNumber: string; methodLabel: string;
  /** The family pays for it in its own app, and not at the desk. */
  online: boolean;
  /** sending: the answer is on the way. saving: it went through. unclear: a person has to look it up. */
  state: 'sending' | 'saving' | 'unclear';
};

/** A charge for this spot that was sent and is not saved as paid or as declined. Null when there is none. */
export async function openSpotCharge(db: Queryable, registrationId: string): Promise<SpotCharge | null> {
  const row = (await db.query(
    `select c.location_id, c.amount_cents, c.invoice_number, coalesce(c.detail->>'methodLabel', '') as method_label, o.id is not null as online,
            case when c.status = 'approved' then 'saving' when c.status = 'pending' and c.updated_at > now() - ${ANSWER_TIME} then 'sending' else 'unclear' end as state
       from event_registrations r left join members m on m.id = r.member_id left join leads l on l.id = r.lead_id
       join billing_gateway_claims c on c.kind = 'charge' and (c.status <> 'declined' or c.staff_reason = 'unconfirmed')
       left join event_orders o on o.claim_key = c.idempotency_key and o.event_id = r.event_id and o.status = 'checking'
            -- As eventDue finds it. A guest is matched by name.
            and exists (select 1 from jsonb_array_elements(o.attendees) a where a->>'memberId' = r.member_id::text
                          or lower(btrim(a->>'name')) = lower(btrim(coalesce(l.child_name, l.guardian_name, concat_ws(' ', m.first_name, m.last_name)))))
      where r.id = $1 and ((c.detail->'due'->>'key' = 'event:' || r.id::text
              and not exists (select 1 from manual_payments p where p.claim_key = c.idempotency_key and p.entry_type = 'payment')) or o.id is not null)
      order by c.created_at desc limit 1`, [registrationId])).rows[0];
  return row ? {
    locationId: String(row.location_id), cents: Number(row.amount_cents), invoiceNumber: String(row.invoice_number || ''), methodLabel: String(row.method_label),
    online: row.online === true, state: row.state as SpotCharge['state'],
  } : null;
}

/** The card was charged for a spot that is off the event by now, however the answer came. Somebody is told. Never throws. */
export async function tellIfSpotCanceled(db: Queryable, due: DeskDue | null, paid: { locationId: string; memberId: string | null; paymentRef: string | null; invoiceNumber: string; totalCents: number; what: string }): Promise<void> {
  if (!due?.refId) return;
  try {
    // Somebody may be taking them off right now. Then this waits, so one of the two says what happened to the money.
    const spot = (await db.query('select status from event_registrations where id = $1 for share', [due.refId])).rows[0];
    if (spot?.status !== 'cancelled') return;
    await addPaymentTask(db, {
      key: `event-paid-cancelled:${due.refId}:${paid.invoiceNumber}`, locationId: paid.locationId, memberId: paid.memberId, paymentRef: paid.paymentRef, invoiceNumber: paid.invoiceNumber,
      title: 'Paid for an event spot that was canceled',
      body: `$${(paid.totalCents / 100).toFixed(2)} was taken for ${paid.what}, and the spot is canceled. Nothing was refunded. Refund it in Billing, under Transactions, or pay the family another way, and tell them.`,
    });
  } catch (err) {
    console.error(JSON.stringify({ event: 'canceled_spot_task_failed', invoice: paid.invoiceNumber, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
  }
}
