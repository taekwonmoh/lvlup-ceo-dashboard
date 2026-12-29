/**
 * Who a payment for an event was for, for "Who is this for?" in the refund window.
 *
 * A tournament payment for two or more people has always asked: tournament-money.ts. Any other event payment for
 * two or more people asks too, when the payment says which line is whose. Then staff choose the person, the
 * window fills in what is left of that person's part, and the refund comes off that person's line alone.
 * Somebody who is off the list already is still shown, because that is who the money usually goes back for.
 *
 * Nothing here moves money. The refund itself checks the line again: tournamentRefundLines.
 */
import { paidSpots } from './event-money-notes.ts';
import { linesTotal, type MoneyLine, type MoneyTaken } from './money-back.ts';
import type { Queryable } from './payment-link.ts';
import type { Sql } from './query.ts';
import { refundPeople, type RefundPerson } from './tournament-money.ts';

type Payment = { paymentRef: string; lines: MoneyLine[] };

/** The people on each of these event payments, with what is left for each. A payment that is not in the answer has nobody to choose. */
export async function eventRefundPeople(db: Queryable, payments: Payment[], taken: Map<string, MoneyTaken>): Promise<Map<string, RefundPerson[]>> {
  const out = await refundPeople(db as unknown as Sql, payments, taken);
  for (const payment of payments) {
    if (out.has(payment.paymentRef) || payment.lines.length < 2) continue;
    const people = await byLine(db, payment);
    if (!people) continue;
    const back = taken.get(payment.paymentRef)?.lines ?? [];
    out.set(payment.paymentRef, people.map(({ lineNo, name, off }) => {
      const paidCents = linesTotal(payment.lines.filter(line => line.lineNo === lineNo));
      const wentBackCents = linesTotal(back.filter(line => line.lineNo === lineNo));
      return { lineNo, name, paidCents, wentBackCents, leftCents: Math.max(0, paidCents - wentBackCents), held: false, off };
    }));
  }
  return out;
}

/** One person for each line of the payment, in the order of the payment. Null when the payment does not say that plainly. */
async function byLine(db: Queryable, payment: Payment): Promise<Array<{ lineNo: number; name: string; off: boolean }> | null> {
  const spots = await paidSpots(db, { ...payment, source: 'event' });
  if (spots.length !== payment.lines.length || spots.some(spot => !spot.known || spot.lineNos.length !== 1)) return null;
  const lineNos = spots.map(spot => spot.lineNos[0]);
  if (new Set(lineNos).size !== lineNos.length || new Set(spots.map(spot => spot.eventId)).size !== 1) return null;
  return spots.map(spot => ({ lineNo: spot.lineNos[0], name: spot.name, off: spot.off })).sort((a, b) => a.lineNo - b.lineNo);
}
