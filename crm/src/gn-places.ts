/**
 * A child on a camp list who was paid for by card: what was paid, what goes back when the child is
 * taken off, and what a move to another date changes. Reading only. gn-spots.ts and
 * gn-booking-staff.ts save. No money moves here: staff press the ordinary refund.
 */
import type { Actor } from './auth.ts';
import { isManager, refuse, type Db } from './gn-access.ts';
import { evenedOf, evenedParts, openCents, PAID_ITEM, SPOT_ITEMS, type Kept } from './gn-paid.ts';
import { bookSettings, fullPrice, hasCredits, inTime, loadPrices, owedBack, type OwedBack } from './gn-prices.ts';
import { placeWords } from './gn-words.ts';
import { findSessions, type Session } from './gn-sessions.ts';
import { loadMoneyTaken, lockPayment } from './money-back.ts';
import { dollars } from './party-words.ts';
import { type Sql, type SqlPool } from './query.ts';
import { canRefund, cardRefundsOffText, cardRefundsOn } from './refund-access.ts';

/** The private page of a family. The code is after the #, so it is in no log. */
export const familyLink = (code: string) => `https://goninja.net/camp-spot#${code}`;

export type Payment = {
  orderId: string; itemId: string; invoiceNumber: string; paymentRef: string | null; paidOn: string; methodLabel: string; cents: number; wentBackCents: number; /** Of that, given back while the child kept the spot. */ keptSpotCents: number; priceWords: string; reason: string | null;
  /** Of keptSpotCents, what evened out a cheaper date. */ evenedCents: number; /** Summer Camp: too late for a refund, so there is none after a move either. */ late: boolean; buyerName: string; buyerPhone: string; buyerEmail: string; familyLink: string; refund: OwedBack; /** See PaidFor in gn-prices.ts. */ ended: boolean; difference: Difference | null;
  asked: { sessionId: string | null; when: string | null; note: string; at: string } | null;
};

const PRICE_WORDS: Record<string, string> = { full: 'Full price', early: 'Early price', after_school: 'After School price', special: 'Special price' };

/** Card payments of these places, by place. */
export async function spotPayments(db: Db, spotIds: string[], now: Date): Promise<Map<string, Payment>> {
  const out = new Map<string, Payment>();
  if (!spotIds.length) return out;
  const rows = (await db.query(
    SPOT_ITEMS, [spotIds])).rows;
  if (!rows.length) return out;
  const { refundDays } = await bookSettings(db, String(rows[0].location_id));
  const sessions = new Map((await findSessions(db, 's.id = any($1::uuid[])', [[...rows.map(row => row.session_now), ...rows.map(row => row.asked_session).filter(Boolean)]])).map(session => [session.id, session]));
  for (const row of rows) {
    const { before, since } = evenedParts(row);
    const cents = Number(row.cents) + Number(row.fee_cents), wentBackCents = Number(row.went_back), session = sessions.get(row.session_now)!, ended = !stillPays({ cents, wentBackCents, keptSpotCents: Number(row.given_back) }, Number(row.kept_back_cents ?? 0)), wanted = row.asked_session ? sessions.get(row.asked_session) : null;
    out.set(row.spot_id, {
      orderId: row.order_id, itemId: row.item_id, invoiceNumber: row.invoice_number, paymentRef: row.payment_ref ?? null, paidOn: row.paid_on, methodLabel: row.method_label || 'Card', cents, wentBackCents, keptSpotCents: Number(row.given_back), evenedCents: Number(row.evened),
      priceWords: `${PRICE_WORDS[row.price_kind]}${row.percent_off ? `, ${row.percent_off}% off` : ''}`, reason: row.price_reason ?? null, buyerName: row.buyer_name, buyerPhone: row.buyer_phone, buyerEmail: row.buyer_email,
      familyLink: familyLink(row.family_code), late: !hasCredits(session.kind) && !inTime(session, now, refundDays, row.used_move === true), refund: owedBack(session, now, refundDays, { how: 'card', cents, wentBackCents, usedMove: row.used_move === true, ended }), ended,
      difference: row.moved_difference_cents ? differenceOf(session, Number(row.moved_difference_cents), before, since) : null,
      asked: row.move_asked_at ? { sessionId: wanted?.id ?? null, when: wanted ? placeWords(wanted) : null, note: row.move_asked_note || '', at: new Date(row.move_asked_at).toISOString() } : null,
    });
  }
  return out;
}

/** Whether what is left of a payment still pays for the place. Money that went back for a child who was off the list, or at the bank, ends it, unless staff said the child comes (`keptCents`). */
export const stillPays = (paid: Pick<Payment, 'cents' | 'wentBackCents' | 'keptSpotCents'>, keptCents: number): boolean => paid.wentBackCents - paid.keptSpotCents <= keptCents && paid.wentBackCents < paid.cents;

/** `openCents`: what of a lower price nobody gave back yet. */
export type Difference = { cents: number; openCents: number; words: string };
/** `before`: a part that went back before the move, so the new date is compared with what was left. `since`: after it. */
function differenceOf(to: Session, cents: number, before = 0, since = 0): Difference {
  const full = (amount: number) => `$${(amount / 100).toFixed(2)}`;
  const paid = `than was paid${before ? `, after the ${full(before)} that went back earlier` : ''}`, gave = since ? `${full(since)} was given back, and the child kept the spot.` : '';
  return cents > 0 ? { cents, openCents: 0, words: `${placeWords(to)} costs ${full(cents)} more ${paid}. Nothing was charged.${gave && ` ${gave}`}` }
    : { cents, openCents: openCents(cents, since), words: `${placeWords(to)} costs ${full(-cents)} less ${paid}. ${gave || 'Nothing was given back.'}` };
}

/**
 * What the new date costs more (or less) than was paid, without the card fee and with the same discount
 * the family had. A part that was given back as a lower price, such as an early price given later, is a
 * discount too: the family's price is lower, on every date it moves to. Only what evened out a cheaper
 * date is counted as money that is not there any more. Null when the price is the same, and when
 * nothing is left of the payment.
 */
export async function moveDifference(db: Db, item: Record<string, any>, to: Session, spot: Kept = {}): Promise<Difference | null> {
  const full = fullPrice(await loadPrices(db), to);
  if (!full) return null;
  const paid = Number(item.cents), list = Number(item.list_cents);
  const next = item.price_kind === 'after_school' ? full.afterSchoolCents ?? full.cents
    : item.percent_off != null ? full.cents - Math.round((full.cents * Number(item.percent_off)) / 100) : Math.max(0, full.cents - (list - paid));
  const now = (await db.query(`${PAID_ITEM} where i.id = $1`, [item.id])).rows[0], before = evenedOf(now, spot), gone = Number(now.given_back) + Number(spot.kept_back_cents ?? 0);
  // The same amount off on both sides, so it is left out of the sum.
  const cents = next - Math.max(0, paid - before);
  return cents && gone < paid ? differenceOf(to, cents, before) : null;
}

/** For the answer after a move. `giveBackCents`: what this login can give back now with one press, while the child keeps the spot. */
export async function withGiveBack(pool: SqlPool, env: Record<string, unknown>, actor: Actor, difference: Difference | null): Promise<{ cents: number; words: string; giveBackCents: number } | null> {
  return difference && { cents: difference.cents, words: difference.words, giveBackCents: difference.openCents && await mayGivePart(pool, env, actor) ? difference.openCents : 0 };
}
/** An owner or a manager, while card refunds are on. */
export const mayGivePart = async (pool: SqlPool, env: Record<string, unknown>, actor: Actor): Promise<boolean> => isManager(actor) && (await mayRefund(pool, env, actor)).can;

/** Whether this login can refund a card now. Somebody who may, while card refunds are off, is told that. */
export async function mayRefund(pool: SqlPool, env: Record<string, unknown>, actor: Actor): Promise<{ can: boolean; note: string | null }> {
  if (!canRefund(actor)) return { can: false, note: null };
  return await cardRefundsOn(pool, env as never) ? { can: true, note: null } : { can: false, note: await cardRefundsOffText(pool) };
}

/** After a child was taken off: what is owed, and whether this login can press the refund. */
export async function refundAnswer(pool: SqlPool, env: Record<string, unknown>, actor: Actor, spotId: string): Promise<Record<string, unknown> | null> {
  const row = (await pool.query(`select p.refund_due_cents, x.item_id, x.payment_ref, x.invoice_number, x.went_back, x.cents, x.fee_cents from gn_spots p join lateral (${PAID_ITEM} where i.id = p.order_item_id) x on true where p.id = $1`, [spotId])).rows[0];
  if (!row) return null;
  const cents = Number(row.refund_due_cents ?? 0);
  const refund = cents && row.payment_ref ? await mayRefund(pool, env, actor) : { can: false, note: null };
  return {
    cents, itemId: row.item_id, paymentRef: row.payment_ref ?? null, invoiceNumber: row.invoice_number, canRefund: refund.can, refundNote: refund.note,
    words: cents ? `${dollars(cents)} still has to be refunded. No money has moved yet.` : Number(row.went_back) ? 'Nothing more goes back.' : 'No money goes back.',
  };
}

/**
 * Before a payment buys a place again: nothing of it went back for this child, and no refund is on
 * its way. Under the lock of a refund, so a refund and this never both go through. A part an owner
 * or a manager gave back while the child kept the spot does not count, and neither does what staff
 * answered with Keep on the list (`keptCents`), as long as some of the payment is left.
 */
export async function assertStillPaid(client: Sql, itemId: string, keptCents = 0): Promise<void> {
  const item = async () => (await client.query(`${PAID_ITEM} where i.id = $1`, [itemId])).rows[0], ref = (await item()).payment_ref;
  if (!ref) return;
  await lockPayment(client, ref);
  const now = await item(), sent = (await loadMoneyTaken(client, [ref])).get(ref);
  if (!stillPays({ cents: Number(now.cents) + Number(now.fee_cents), wentBackCents: Number(now.went_back), keptSpotCents: Number(now.given_back) }, keptCents)) throw refuse(409, 'refunded', 'Money for this was already given back. The family can book again. Nothing was changed.');
  if (sent?.waitingCents) throw refundWaiting();
}
/** The lock of the payment of one child on one date. Nothing of it goes back until this is saved. */
export async function lockItem(client: Sql, itemId: string): Promise<string | null> {
  const ref = (await client.query(`${PAID_ITEM} where i.id = $1`, [itemId])).rows[0]?.payment_ref ?? null;
  if (ref) await lockPayment(client, ref);
  return ref;
}
const refundWaiting = () => refuse(409, 'refund_waiting', 'A refund on this payment is being sent or checked. Look again when it is done. Nothing was changed.');
/**
 * Before a child who is on a list moves: no refund of the payment is on its way. One that is confirmed
 * after the move would be compared with the wrong date. The lock is held until the move is saved.
 */
export async function assertNothingWaiting(client: Sql, itemId: string): Promise<void> {
  const ref = await lockItem(client, itemId);
  if (ref && (await loadMoneyTaken(client, [ref])).get(ref)?.waitingCents) throw refundWaiting();
}
