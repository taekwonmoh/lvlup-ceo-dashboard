/**
 * What was paid for one event sign-up, and whether this login can give it back here.
 *
 * GET  /v1/events/:id/registrations/:regId/cancel   what the "take off" window shows
 * POST /v1/events/:id/registrations/:regId/cancel   takes them off (event-registration-staff.ts)
 *
 * Nothing here moves money. A refund is POST /v1/billing/payments/:ref/refund with the
 * sign-up's id, and that route decides everything again.
 */
import { canSeeLocation, forMoney, type Actor } from './auth.ts';
import { rosterPayments, spotLines, type SignupPayment } from './event-orders.ts';
import { canSeeStatements } from './family-scope.ts';
import { loadMoneyTaken, loadPaidPayment, waitingText } from './money-back.ts';
import { canTakeCash, isCashMethod } from './owner-rules.ts';
import type { Queryable } from './payment-link.ts';
import { canRefund, cardRefundsOffText, cardRefundsOn, type RefundEnv } from './refund-access.ts';

export type SpotLook = {
  registrationId: string;
  eventId: string;
  eventName: string;
  name: string;
  status: 'registered' | 'waitlisted' | 'cancelled';
  /** Something was paid, or GymDesk may have taken it. When false, nobody has to be asked about money. */
  ask: boolean;
  /** Null when nothing was paid here, or this login may not see it. */
  payment: null | {
    paymentRef: string | null;
    methodLabel: string;
    /** Cash or a check: a refund is only written down, and the money is handed over by a person. */
    byHand: boolean;
    paidOn: string | null;
    /** This person's own part, card fee and sales tax included, and what went back on it. */
    amountCents: number;
    refundedCents: number;
    returnedCents: number;
    disputedCents: number;
    leftCents: number;
    /** The whole payment, and how many people it is for. */
    paymentCents: number;
    people: number;
  };
  /** Set when this login can give the money back here, now. */
  refund: { amountCents: number } | null;
  /** Why there is no refund to choose. */
  why: string;
  /** Taking them off leaves a note for the people who can refund. */
  tells: boolean;
};

export type SpotFacts = {
  look: SpotLook;
  shown: boolean;
  /** The school that has the money. */
  school: string | null;
  waitingNote: string;
  paid: SignupPayment | null;
  /** What the school still has of their own part. */
  partLeftCents: number;
};

const TOLD = 'The people who can refund get a note about it.';

/** This person's own part of a payment, and what went back on it. Null when the lines do not say which part is theirs. */
async function ownPart(db: Queryable, paymentRef: string, registrationId: string) {
  const paid = await loadPaidPayment(db, { paymentRef });
  if (!paid) return null;
  const taken = (await loadMoneyTaken(db, [paymentRef])).get(paymentRef);
  const lineNos = await spotLines(db, paid, registrationId);
  const sum = (lines: typeof paid.lines) => lines.filter(line => lineNos.includes(line.lineNo)).reduce((n, line) => n + line.amountCents + line.taxCents + line.feeCents, 0);
  const back = (await db.query(
    `select entry_type, -sum(total_cents)::int as cents from manual_payments
      where refund_of = $1 and entry_type <> 'payment' and status = 'paid' and line_no = any($2::int[]) group by entry_type`, [paymentRef, lineNos])).rows;
  const of = (...types: string[]) => back.filter(row => types.includes(String(row.entry_type))).reduce((n, row) => n + Number(row.cents), 0);
  return {
    paid, taken, known: lineNos.length > 0, amountCents: sum(paid.lines),
    refundedCents: of('refund', 'void'), returnedCents: of('return'), disputedCents: of('chargeback'),
    leftCents: Math.max(0, Math.min(sum(paid.lines) - sum(taken?.lines ?? []), paid.totalCents - (taken?.cents ?? 0))),
  };
}

/** One sign-up, its money, and what this login may do about it. Null when it is not on this event. */
export async function lookAtSpot(db: Queryable, actor: Actor, env: RefundEnv, event: { id: string; name: string; locationId: string | null }, registrationId: string): Promise<SpotFacts | null> {
  const row = (await db.query(
    `select r.status, r.source, r.payment_status, r.amount_paid_cents, m.location_id as home,
            coalesce(nullif(btrim(concat_ws(' ', m.first_name, m.last_name)), ''), nullif(btrim(l.child_name), ''), nullif(btrim(l.guardian_name), ''), 'This guest') as name
       from event_registrations r left join members m on m.id = r.member_id left join leads l on l.id = r.lead_id
      where r.id = $1 and r.event_id = $2`, [registrationId, event.id])).rows[0];
  if (!row) return null;
  const look: SpotLook = {
    registrationId, eventId: event.id, eventName: event.name, name: String(row.name), status: row.status as SpotLook['status'], ask: false, payment: null, refund: null, why: '', tells: false,
  };
  const found = (await rosterPayments(db, event.id)).paid.get(registrationId);
  if (!found || !found.amountCents) {
    const school = event.locationId || (row.home == null ? null : String(row.home));
    const sees = canSeeStatements(actor, school);
    if (row.source === 'gymdesk_import' && row.payment_status !== 'refunded' && (Number(row.amount_paid_cents) > 0 || row.payment_status === 'paid' || row.payment_status === 'unknown')) {
      const cents = Number(row.amount_paid_cents) || 0;
      look.ask = true;
      look.why = row.payment_status === 'unknown' && !cents
        ? 'This sign-up came from GymDesk, and the CRM does not know if it was paid. If it was, it has to be refunded in GymDesk.'
        : `GymDesk took this payment${sees && cents ? ` of $${(cents / 100).toFixed(2)}` : ''}, so it has to be refunded in GymDesk.`;
      look.tells = !!school && row.payment_status !== 'unknown' && !(sees && canRefund(actor));
      if (look.tells) look.why += ` ${TOLD}`;
    }
    return { look, shown: sees, school, waitingNote: '', paid: null, partLeftCents: 0 };
  }
  const shown = canSeeStatements(actor, found.locationId) && canSeeLocation(actor, found.locationId);
  const part = found.paymentRef ? await ownPart(db, found.paymentRef, registrationId) : null;
  const waitingNote = waitingText(part?.taken);
  const known = !!part?.known;
  const leftCents = known ? part!.leftCents : Math.max(0, found.paymentCents - found.refundedCents - found.returnedCents - found.disputedCents);
  const byHand = !!part && isCashMethod(part.paid.method);
  look.ask = true;
  if (!shown) {
    look.why = `They paid for this. ${leftCents ? `Refunds are not on your login. ${TOLD}` : 'Their payment already went back.'}`;
    look.tells = leftCents > 0;
    return { look, shown, school: found.locationId, waitingNote, paid: found, partLeftCents: leftCents };
  }
  look.payment = {
    paymentRef: found.paymentRef, methodLabel: found.methodLabel, byHand, paidOn: found.paidOn, amountCents: found.amountCents,
    refundedCents: known ? part!.refundedCents : found.refundedCents, returnedCents: known ? part!.returnedCents : found.returnedCents,
    disputedCents: known ? part!.disputedCents : found.disputedCents, leftCents, paymentCents: found.paymentCents, people: found.people,
  };
  const { returnedCents, disputedCents } = look.payment;
  const no = (why: string, tells = false) => { look.why = why; look.tells = tells; };
  if (waitingNote) no(waitingNote);
  else if (!leftCents) {
    no(disputedCents ? 'The cardholder disputed this payment, so there is nothing to refund. The dispute still has to be answered in Authorize.net.'
      : returnedCents ? 'The bank took this payment back, so there is nothing to refund.' : 'There is nothing left to give back.');
  } else if (!canRefund(actor) || !canSeeLocation(forMoney(actor), found.locationId)) no(`Only an owner or a manager can refund. ${TOLD}`, true);
  else if (byHand && !canTakeCash(actor)) no(`Only an owner can give back cash or a check. ${TOLD}`, true);
  else if (!byHand && !(await cardRefundsOn(db, env))) no(`${await cardRefundsOffText(db)} A note about the money goes to Billing.`, true);
  else if (!part) no('This payment is not in the payment history yet. Look for it in Billing, under Transactions.', true);
  else if (!known) no('The CRM cannot tell which part of this payment is theirs. Refund it in Billing, under Transactions.', true);
  else if (!byHand && !part.paid.transactionId) no('This payment has no Authorize.net number, so it has to be refunded there.', true);
  else look.refund = { amountCents: leftCents };
  return { look, shown, school: found.locationId, waitingNote, paid: found, partLeftCents: leftCents };
}
