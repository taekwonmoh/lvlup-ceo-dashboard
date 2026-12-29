/**
 * The tasks in Billing about the money of people at events.
 *
 * There is one open task at a time for each person who is off an event. It closes by itself when all of
 * their part has gone back, whoever sent it and from whichever page, so nobody follows it a second time.
 *
 * Nothing here moves money. Everything is called with the payment's lock held, in the transaction that
 * saves what happened.
 */
import { SPOT_NAME, spotLines } from './event-spot-lines.ts';
import { leftOnLine, linesTotal, loadMoneyTaken, loadPaidPayment, type MoneyLine, type MoneyTaken, type PaidPayment, type RefundDetail } from './money-back.ts';
import type { Queryable } from './payment-link.ts';
import { addPaymentTask, closePaymentTasks } from './payment-tasks.ts';
import { keptFee } from './tournament-money.ts';

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** The note for a refund that was asked for and did not go through, for somebody who is off the event. */
export const refundOwedText = (cents: number, methodLabel: string) =>
  `A refund of ${dollars(cents)} to ${methodLabel} was asked for and did not go through, so nothing went back. ${DO_REFUND}`;
const DO_REFUND = 'Refund it in Billing, under Transactions, or pay the family another way, and tell them.';
export const REFUND_OWED_TITLE = 'Refund someone who was taken off an event';

/** SQL: the open tasks about the money of a sign-up that is off its event. $1 is the sign-up. */
const ABOUT_SPOT = `(idempotency_key = 'event-cancel:' || $1 or starts_with(idempotency_key, 'event-refund-failed:' || $1 || ':') or starts_with(idempotency_key, 'event-paid-cancelled:' || $1 || ':'))`;

/** Leaves the note, in place of one that is open about the same person. */
async function noteSpot(db: Queryable, registrationId: string, task: Parameters<typeof addPaymentTask>[1] | { title?: string; body: string }): Promise<void> {
  const open = await db.query(`update billing_staff_tasks set title = coalesce($2, title), body = $3 where status = 'open' and ${ABOUT_SPOT}`, [registrationId, task.title ?? null, task.body]);
  if (!open.rowCount && 'key' in task) await addPaymentTask(db, task);
}

/** Somebody has a note about this person's money already. */
export async function spotNoteOpen(db: Queryable, registrationId: string): Promise<boolean> {
  return !!(await db.query(`select 1 from billing_staff_tasks where status = 'open' and ${ABOUT_SPOT} limit 1`, [registrationId])).rowCount;
}

/** They are off the event, so the note that they were refunded and still on it is done. */
export const closeStillOnRoster = (db: Pick<Queryable, 'query'>, registrationId: string) =>
  closePaymentTasks(db, 'idempotency_key = $1', [`event-refunded-on-roster:${registrationId}`]);

/** What of a payment says whose spot it paid for. */
type SpotPayment = Pick<PaidPayment, 'paymentRef' | 'source' | 'lines'>;

export type PaidSpot = {
  registrationId: string; off: boolean; waitlisted: boolean; name: string; eventId: string; eventName: string; locationId: string | null; from: string | null; to: string | null; lineNos: number[];
  /** The payment says which part is theirs. When it does not, lineNos is every line. */
  known: boolean;
};

/** Everybody whose spot this payment paid for. */
export const paidSpots = async (db: Queryable, paid: SpotPayment): Promise<PaidSpot[]> => (mayBeEvent(paid) ? spotsOn(db, paid, paid.lines) : []);

/** The other date of a tournament package has no money of its own: this payment paid for it too. */
export async function otherDates(db: Queryable, spots: PaidSpot[]): Promise<PaidSpot[]> {
  if (!spots.length) return [];
  const rows = (await db.query(
    `select t.registration_id::text as first, r.id::text as id, r.status, e.id::text as event_id, e.name as event_name, e.location_id, to_char(e.starts_on, 'YYYY-MM-DD') as starts, to_char(e.ends_on, 'YYYY-MM-DD') as ends
       from tournament_entries t join event_registrations r on r.id = t.package_registration_id join events e on e.id = r.event_id
      where t.registration_id = any($1::uuid[]) and t.package and t.pays`, [spots.map(spot => spot.registrationId)])).rows;
  return rows.map(row => ({
    ...spots.find(spot => spot.registrationId === row.first)!, registrationId: String(row.id), off: row.status === 'cancelled', waitlisted: row.status === 'waitlisted', eventId: String(row.event_id), eventName: String(row.event_name),
    locationId: row.location_id == null ? null : String(row.location_id), from: row.starts == null ? null : String(row.starts), to: row.ends == null ? null : String(row.ends),
  }));
}

/** Everybody whose spot this payment paid for and who has something on these lines. Someone whose part is not known counts for every line. */
async function spotsOn(db: Queryable, paid: SpotPayment, lines: MoneyLine[]): Promise<PaidSpot[]> {
  const rows = (await db.query(
    `select r.id::text as id, r.status, e.id::text as event_id, e.name as event_name, e.location_id, to_char(e.starts_on, 'YYYY-MM-DD') as starts, to_char(e.ends_on, 'YYYY-MM-DD') as ends, ${SPOT_NAME} as name
       from event_registrations r join events e on e.id = r.event_id left join members m on m.id = r.member_id left join leads l on l.id = r.lead_id
      where r.id::text = any($2::text[])
         or r.order_id in (select o.id from event_orders o join manual_payments p on p.claim_key = o.claim_key and p.entry_type = 'payment' where p.payment_ref = $1)
      order by r.registered_at, r.id`, [paid.paymentRef, paid.lines.map(line => line.refId).filter(Boolean)])).rows;
  const spots: PaidSpot[] = [];
  for (const row of rows) {
    const own = await spotLines(db, paid, String(row.id));
    const lineNos = own.length ? own : paid.lines.map(line => line.lineNo);
    if (lines.some(line => lineNos.includes(line.lineNo))) {
      spots.push({
        registrationId: String(row.id), off: row.status === 'cancelled', waitlisted: row.status === 'waitlisted', name: String(row.name), eventId: String(row.event_id), eventName: String(row.event_name),
        locationId: row.location_id == null ? null : String(row.location_id), from: row.starts == null ? null : String(row.starts), to: row.ends == null ? null : String(row.ends), lineNos, known: own.length > 0,
      });
    }
  }
  return spots;
}

/** What the school has of somebody's part. A refund that is not finished has not gone back. */
function stillHere(paid: PaidPayment, taken: MoneyTaken | undefined, lineNos: number[]): { leftCents: number; partCents: number } {
  const back = (taken?.lines ?? []).filter(line => !taken!.waitingLines?.includes(line));
  const left = lineNos.reduce((sum, lineNo) => sum + Math.max(0, leftOnLine(paid.lines, back, lineNo)), 0);
  return {
    partCents: linesTotal(paid.lines.filter(line => lineNos.includes(line.lineNo))),
    leftCents: Math.max(0, Math.min(left, paid.totalCents - (taken ? taken.cents - taken.waitingCents : 0))),
  };
}

/** The payment can be for an event sign-up: taken online for one, or at the register for something with a number. */
export const mayBeEvent = (paid: Pick<PaidPayment, 'source' | 'lines'>) => paid.source === 'event' || paid.lines.some(line => line.refId);

/**
 * Money went back on a payment, whoever sent it and from whichever page. For everybody it was for:
 * off the event and all of it went back, their task closes. Part of it did, the task says how much is
 * left. Refunded from the roster (`asked`) and still on it, a task says so, because the page that would
 * take them off may be gone. The same when the refund window was told to cancel the booking (`takesOff`),
 * also after a part, and also when somebody pressed Done on the note of an earlier refund. Call it with the payment's lock held.
 */
export async function noteMoneyBack(db: Queryable, paid: PaidPayment, lines: MoneyLine[], asked?: string, takesOff: string[] = []): Promise<void> {
  const all = await spotsOn(db, paid, paid.lines);
  if (takesOff.length) all.push(...(await otherDates(db, all)).filter(spot => takesOff.includes(spot.registrationId)));
  const spots = all.filter(spot => takesOff.includes(spot.registrationId) || spot.lineNos.some(lineNo => lines.some(line => line.lineNo === lineNo)));
  if (!spots.length) return;
  const taken = (await loadMoneyTaken(db, [paid.paymentRef])).get(paid.paymentRef);
  for (const spot of spots) {
    const { leftCents, partCents } = stillHere(paid, taken, spot.lineNos);
    // A tournament fee that is not refundable is meant to stay. With only that left, all that goes back has gone back.
    const stays = leftCents && spot.known ? (await keptFee(db, spot.registrationId))?.cents ?? 0 : 0;
    const allBack = leftCents <= stays;
    if (spot.off && allBack) await closePaymentTasks(db, ABOUT_SPOT, [spot.registrationId]);
    else if (spot.off) {
      await noteSpot(db, spot.registrationId, {
        body: `${spot.name} was taken off ${spot.eventName}. ${dollars(partCents - leftCents)} of the ${dollars(partCents)} paid went back, and ${dollars(leftCents)} is still at the school. Refund the rest in Billing, under Transactions, or press Done if it stays.`,
      });
    } else if ((spot.registrationId === asked && allBack) || takesOff.includes(spot.registrationId)) {
      await addPaymentTask(db, {
        key: `event-refunded-on-roster:${spot.registrationId}`, locationId: paid.locationId, memberId: null, paymentRef: paid.paymentRef, invoiceNumber: paid.invoiceNumber,
        title: 'Refunded, and still on an event roster',
        body: `${spot.name} was refunded for ${spot.eventName} and is still on the roster. Open the event and press Cancel beside their name. If they are still coming, press Done here.`,
      }, true);
    }
  }
}

/**
 * A refund did not go through. Everybody it was for who is off the event already gets a task, because
 * no page asks about their money again. Answers who they are. Call it with the payment's lock held.
 * how: "was asked for and did not go through", in other words when more is known.
 */
export async function tellRefundFailed(db: Pick<Queryable, 'query'>, claimKey: string, how = 'was asked for and did not go through'): Promise<{ names: string[]; whole: boolean }> {
  const said = { names: [] as string[], whole: false };
  const claim = (await db.query(`select location_id, amount_cents, detail from billing_gateway_claims where idempotency_key = $1`, [claimKey])).rows[0];
  const detail = claim?.detail as RefundDetail | undefined;
  const paid = detail?.refundOf ? await loadPaidPayment(db as Queryable, { paymentRef: detail.refundOf }) : null;
  if (!detail || !paid) return said;
  const taken = (await loadMoneyTaken(db as Queryable, [paid.paymentRef])).get(paid.paymentRef);
  const cents = Number(claim.amount_cents);
  let theirs = 0;
  for (const spot of (await spotsOn(db as Queryable, paid, detail.lines)).filter(row => row.off)) {
    const part = linesTotal(detail.lines.filter(line => spot.lineNos.includes(line.lineNo)));
    const { leftCents } = stillHere(paid, taken, spot.lineNos);
    if (!leftCents) continue;
    theirs += part;
    said.names.push(spot.name);
    await noteSpot(db as Queryable, spot.registrationId, {
      key: `event-refund-failed:${spot.registrationId}:${claimKey}`, locationId: String(claim.location_id), memberId: null, paymentRef: paid.paymentRef, invoiceNumber: paid.invoiceNumber, title: REFUND_OWED_TITLE,
      body: `${spot.name} was taken off ${spot.eventName}. A refund of ${dollars(cents)} to ${detail.methodLabel} ${how}, so nothing went back.${part < cents ? ` ${dollars(part)} of it was for ${spot.name}.` : ''} ${DO_REFUND}`,
    });
  }
  said.whole = theirs >= cents;
  return said;
}

/** Authorize.net has a refund that was marked here as not sent, so nobody may follow the task about it. It opens again if the refund is declined there. */
export async function refundIsBack(db: Queryable, claim: { detail: RefundDetail }): Promise<void> {
  const paid = await loadPaidPayment(db, { paymentRef: claim.detail.refundOf });
  if (!paid) return;
  for (const spot of await spotsOn(db, paid, claim.detail.lines)) if (spot.off) await closePaymentTasks(db, ABOUT_SPOT, [spot.registrationId]);
}
