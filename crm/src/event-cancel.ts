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
import { rosterPayments, type SignupPayment } from './event-orders.ts';
import { openSpotCharge, type SpotCharge } from './event-spot-charge.ts';
import { SPOT_NAME, spotLines } from './event-spot-lines.ts';
import { canSeeStatements } from './family-scope.ts';
import { loadMoneyTaken, loadPaidPayment, waitingText } from './money-back.ts';
import { canTakeCash, isCashMethod } from './owner-rules.ts';
import type { Queryable } from './payment-link.ts';
import type { Sql } from './query.ts';
import { keptFee, NO_REFUND, packageHeld } from './tournament-money.ts';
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
  /** Set when this login can give the money back here, now. A tournament fee that is not refundable is not in it. */
  refund: { amountCents: number } | null;
  /** Only when a fee stays: the sentence that says so, in the words of the tournament. */
  feeStays?: string;
  /** Why there is no refund to choose. */
  why: string;
  /** Money is on its way right now, so a look in a moment says more. */
  sending: boolean;
  /** Taking them off leaves a note for the people who can refund. */
  tells: boolean;
};

export type SpotFacts = {
  look: SpotLook;
  shown: boolean;
  /** The school that has the money. */
  school: string | null;
  /** A refund for this person that is not finished. */
  waitingNote: string;
  /** A refund on this payment that is not finished while money of theirs is left. Nothing more can go back until it is. */
  blockedNote: string;
  /** Card money for this spot that nobody knows the end of yet. */
  chargeNote: string;
  paid: SignupPayment | null;
  /** What the school still has of their own part. */
  partLeftCents: number;
  /** Something of their own part went back already. */
  partBack: boolean;
  /** The part of what is left that is a tournament fee and is not refundable, and the sentence about it. */
  feeStaysCents: number;
  feeStays: string;
};

const TOLD = 'The people who can refund get a note about it.';

/** This person's own part of a payment, and what went back on it. Null when the lines do not say which part is theirs. */
async function ownPart(db: Queryable, paymentRef: string, registrationId: string) {
  const paid = await loadPaidPayment(db, { paymentRef });
  if (!paid) return null;
  const taken = (await loadMoneyTaken(db, [paymentRef])).get(paymentRef);
  const lineNos = await spotLines(db, paid, registrationId);
  const known = lineNos.length > 0;
  const sum = (lines: typeof paid.lines) => lines.filter(line => lineNos.includes(line.lineNo)).reduce((n, line) => n + line.amountCents + line.taxCents + line.feeCents, 0);
  const back = (await db.query(
    `select entry_type, -sum(total_cents)::int as cents from manual_payments
      where refund_of = $1 and entry_type <> 'payment' and status = 'paid' and line_no = any($2::int[]) group by entry_type`, [paymentRef, lineNos])).rows;
  const of = (...types: string[]) => back.filter(row => types.includes(String(row.entry_type))).reduce((n, row) => n + Number(row.cents), 0);
  return {
    paid, taken, known, amountCents: sum(paid.lines),
    // A refund for a brother or sister on the same payment is not theirs.
    waitingCents: known ? sum(taken?.waitingLines ?? []) : taken?.waitingCents ?? 0,
    refundedCents: of('refund', 'void'), returnedCents: of('return'), disputedCents: of('chargeback'),
    leftCents: Math.max(0, Math.min(sum(paid.lines) - sum(taken?.lines ?? []), paid.totalCents - (taken?.cents ?? 0))),
  };
}

/** One sign-up, its money, and what this login may do about it. Null when it is not on this event. */
export async function lookAtSpot(db: Queryable, actor: Actor, env: RefundEnv, event: { id: string; name: string; locationId: string | null }, registrationId: string): Promise<SpotFacts | null> {
  const row = (await db.query(
    `select r.status, r.source, r.payment_status, r.amount_paid_cents, m.location_id as home,
            ${SPOT_NAME} as name
       from event_registrations r left join members m on m.id = r.member_id left join leads l on l.id = r.lead_id
      where r.id = $1 and r.event_id = $2`, [registrationId, event.id])).rows[0];
  if (!row) return null;
  const look: SpotLook = {
    registrationId, eventId: event.id, eventName: event.name, name: String(row.name), status: row.status as SpotLook['status'], ask: false, payment: null, refund: null, why: '', sending: false, tells: false,
  };
  const charge = await openSpotCharge(db, registrationId);
  const chargeNote = charge ? chargeText(charge, canSeeStatements(actor, charge.locationId) && canSeeLocation(actor, charge.locationId)) : '';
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
    } else if (charge) Object.assign(look, { ask: true, why: chargeNote, sending: charge.state === 'sending' });
    return { look, shown: sees, school, waitingNote: '', blockedNote: '', chargeNote, paid: null, partLeftCents: 0, partBack: false, feeStaysCents: 0, feeStays: '' };
  }
  const shown = canSeeStatements(actor, found.locationId) && canSeeLocation(actor, found.locationId);
  const part = found.paymentRef ? await ownPart(db, found.paymentRef, registrationId) : null;
  const known = !!part?.known;
  const leftCents = known ? part!.leftCents : Math.max(0, found.paymentCents - found.refundedCents - found.returnedCents - found.disputedCents - (part?.waitingCents ?? 0));
  const waiting = waitingText(part?.taken);
  const waitingNote = part?.waitingCents ? waiting : '';
  const blockedNote = leftCents ? waiting : '';
  const partBack = known ? part!.refundedCents + part!.returnedCents + part!.disputedCents > 0 : found.refundedCents + found.returnedCents + found.disputedCents > 0;
  look.sending = part?.taken?.waiting === 'sending' && (!!waitingNote || !!blockedNote);
  // A tournament fee that is not refundable stays at the school. Only the rest can go back from here.
  const kept = leftCents ? await keptFee(db as unknown as Sql, registrationId) : null;
  const feeStaysCents = kept ? Math.min(kept.cents, leftCents) : 0;
  const facts = { look, shown, school: found.locationId, waitingNote, blockedNote, chargeNote, paid: found, partLeftCents: leftCents, partBack, feeStaysCents, feeStays: kept?.words ?? '' };
  const byHand = !!part && isCashMethod(part.paid.method);
  look.ask = true;
  if (!shown) {
    look.why = `They paid for this. ${leftCents ? `Refunds are not on your login. ${TOLD}` : waitingNote ? `A refund for them is not finished yet. ${TOLD}` : ['Their payment already went back.', chargeNote].filter(Boolean).join(' ')}`;
    look.tells = leftCents > 0 || !!waitingNote;
    return facts;
  }
  look.payment = {
    paymentRef: found.paymentRef, methodLabel: found.methodLabel, byHand, paidOn: found.paidOn, amountCents: found.amountCents,
    refundedCents: known ? part!.refundedCents : found.refundedCents, returnedCents: known ? part!.returnedCents : found.returnedCents,
    disputedCents: known ? part!.disputedCents : found.disputedCents, leftCents, paymentCents: found.paymentCents, people: found.people,
  };
  const { returnedCents, disputedCents } = look.payment;
  const no = (why: string, tells = false) => { look.why = why; look.tells = tells; };
  const mayRefund = canRefund(actor) && canSeeLocation(forMoney(actor), found.locationId);
  if (blockedNote && look.sending) {
    no(`A refund for ${waitingNote ? 'them' : 'somebody else on this payment'} is being sent right now. Wait a minute, then look again. Then the $${(leftCents / 100).toFixed(2)} for ${look.name} can be refunded too.`, true);
  } else if (blockedNote) {
    const theirs = `$${(leftCents / 100).toFixed(2)}`;
    no(`${waitingNote ? `${waitingNote} Nothing more on this payment can go back until then.`
      : `A refund for somebody else on this payment is not finished, so the ${theirs} for ${look.name} cannot go back yet. ${waiting}`} ${mayRefund ? 'A note about the money goes to Payments to fix.' : TOLD}`, true);
  } else if (waitingNote) no(waitingNote);
  else if (!leftCents) {
    no(disputedCents ? 'The cardholder disputed this payment, so there is nothing to refund. The dispute still has to be answered in Authorize.net.'
      : returnedCents ? 'The bank took this payment back, so there is nothing to refund.' : 'There is nothing left to give back.');
    if (charge) Object.assign(look, { why: `${look.why} ${chargeNote}`, sending: charge.state === 'sending' });
  } else if (await packageHeld(db as unknown as Sql, registrationId)) no(NO_REFUND);
  else if (kept && feeStaysCents >= leftCents) no(`${kept.words} Nothing else is left to give back.`);
  else if (!mayRefund) no(`Only an owner or a manager can refund. ${TOLD}`, true);
  else if (byHand && !canTakeCash(actor)) no(`Only an owner can give back cash or a check. ${TOLD}`, true);
  else if (!byHand && !(await cardRefundsOn(db, env))) no(`${await cardRefundsOffText(db)} A note about the money goes to Payments to fix.`, true);
  else if (!part) no('This payment is not in the payment history yet. Look for it in Billing, under Transactions.', true);
  else if (!known) no('The CRM cannot tell which part of this payment is theirs. Refund it in Billing, under Transactions.', true);
  else if (!byHand && !part.paid.transactionId) no('This payment has no Authorize.net number, so it has to be refunded there.', true);
  else {
    look.refund = { amountCents: leftCents - feeStaysCents };
    if (kept) look.feeStays = kept.words;
  }
  return facts;
}

/** The event somebody is signed up for now, when it is not the one a page still shows. Null when they were not moved. */
export async function movedAway(db: Pick<Queryable, 'query'>, eventId: string, registrationId: string): Promise<{ eventId: string; eventName: string; locationId: string | null; name: string } | null> {
  const row = (await db.query(
    `select r.event_id, e.name as event_name, e.location_id, ${SPOT_NAME} as name
       from event_registrations r join events e on e.id = r.event_id left join members m on m.id = r.member_id left join leads l on l.id = r.lead_id
      where r.id = $1 and r.event_id <> $2 and r.status <> 'cancelled'`, [registrationId, eventId])).rows[0];
  return row ? { eventId: String(row.event_id), eventName: String(row.event_name), locationId: row.location_id == null ? null : String(row.location_id), name: String(row.name) } : null;
}

/** What staff read when a card was sent for a spot and nobody knows yet if it was charged. */
function chargeText(charge: SpotCharge, sees: boolean): string {
  const after = charge.online ? 'If it went through, they go back on the roster.' : 'If it went through and they are off, a note about it goes to Payments to fix.';
  if (!sees) return `A card may have been charged for this spot, and the answer is not known yet. ${after}`;
  const what = charge.online ? `An online payment of ${dollars(charge.cents)} that this spot is part of` : `A card charge of ${dollars(charge.cents)}${charge.methodLabel ? ` to ${charge.methodLabel}` : ''} for this spot`;
  if (charge.state === 'sending') return `${what} is being sent right now. Wait a minute, then look again.`;
  return `${what} ${charge.state === 'saving' ? 'went through and is still being saved.'
    : `has no clear answer yet. Look for ${charge.invoiceNumber || 'it'} in Authorize.net, then answer it under Billing, Charges to check.`} ${after}`;
}

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
