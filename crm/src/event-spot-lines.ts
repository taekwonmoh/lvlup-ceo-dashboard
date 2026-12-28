/**
 * Which lines of a payment are for which event sign-up. One payment can be for several people, and money
 * that goes back for one of them must never come off somebody who is still going.
 */
import type { OrderAttendee } from './event-orders.ts';
import type { Queryable } from './payment-link.ts';

/** SQL: who a sign-up is for, over event_registrations r with members m and leads l. */
export const SPOT_NAME = `coalesce(nullif(btrim(concat_ws(' ', m.first_name, m.last_name)), ''), nullif(btrim(l.child_name), ''), nullif(btrim(l.guardian_name), ''), 'This guest')`;

/** SQL: the name of a guest as the order has it: the child, or the parent when no child was named. */
const GUEST = `coalesce(nullif(btrim(l.child_name), ''), nullif(btrim(l.guardian_name), ''))`;

/**
 * The payment lines of the students who canceled, when a refund fits in what is left of them:
 * the one it is exactly right for, or all of them. The money then comes off their part and not
 * the brother's or sister's who is still going. Null when it is more than that.
 */
export async function canceledLines(db: Queryable, paid: { paymentRef: string; lines: Array<{ lineNo: number; description: string | null }> }, left: (lineNo: number) => number, refundCents: number): Promise<number[] | null> {
  const gone = (await db.query(
    `select coalesce(a.person->>'name', ${GUEST}) as name
       from event_orders o join manual_payments p on p.claim_key = o.claim_key and p.entry_type = 'payment' and p.line_no = 1
       join event_registrations r on r.order_id = o.id and r.status = 'cancelled'
       left join leads l on l.id = r.lead_id
       left join lateral (select person from jsonb_array_elements(o.attendees) person where person->>'memberId' = r.member_id::text limit 1) a on true
      where p.payment_ref = $1`, [paid.paymentRef])).rows.map(row => String(row.name || ''));
  const lines = paid.lines.filter(line => left(line.lineNo) > 0 && gone.some(name => name && String(line.description || '').endsWith(`, ${name}`))).map(line => line.lineNo);
  if (!lines.length) return null;
  const one = lines.find(lineNo => left(lineNo) === refundCents);
  if (one) return [one];
  return lines.reduce((sum, lineNo) => sum + left(lineNo), 0) >= refundCents ? lines : null;
}

/**
 * The payment lines that paid for one sign-up, taken at the register or online. An online payment
 * has one line for each person who cost something, in the order they were signed up. Empty when the
 * sign-up is not on this payment, or when the lines do not say which part is theirs.
 */
export async function spotLines(db: Queryable, paid: { paymentRef: string; lines: Array<{ lineNo: number; refId: string | null; amountCents: number; taxCents: number; feeCents: number }> }, registrationId: string): Promise<number[]> {
  const desk = paid.lines.filter(line => line.refId === registrationId).map(line => line.lineNo);
  if (desk.length) return desk;
  const row = (await db.query(
    `select r.member_id::text as member_id, ${GUEST} as guest_name, o.attendees
       from event_registrations r join event_orders o on o.id = r.order_id join manual_payments p on p.claim_key = o.claim_key and p.entry_type = 'payment'
       left join leads l on l.id = r.lead_id
      where r.id = $1 and p.payment_ref = $2 limit 1`, [registrationId, paid.paymentRef])).rows[0];
  if (!row) return [];
  const payers = (row.attendees as OrderAttendee[]).filter(person => person.totalCents > 0);
  const at = payers.findIndex(person => (row.member_id ? person.memberId === row.member_id : person.name === row.guest_name));
  const line = payers.length === paid.lines.length ? paid.lines[at] : undefined;
  return line && line.amountCents + line.taxCents + line.feeCents === payers[at].totalCents ? [line.lineNo] : [];
}
