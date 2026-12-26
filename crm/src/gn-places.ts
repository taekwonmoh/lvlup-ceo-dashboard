/**
 * A child on a camp list who was paid for by card: what was paid, what goes back when the child is
 * taken off, and what a move to another date changes. Reading only. gn-spots.ts and
 * gn-booking-staff.ts save. No money moves here: staff press the ordinary refund.
 */
import type { Actor } from './auth.ts';
import type { Db } from './gn-access.ts';
import { bookSettings, fullPrice, loadPrices, owedBack, placeWords, type OwedBack } from './gn-prices.ts';
import { findSessions, type Session } from './gn-sessions.ts';
import { dollars } from './party-words.ts';
import { type SqlPool } from './query.ts';
import { canRefund, cardRefundsOffText, cardRefundsOn } from './refund-access.ts';

/** SQL: join the ledger payment of order `o` as `pay`. */
export const CAMP_PAY = `left join lateral (select p.payment_ref from manual_payments p where p.claim_key = o.claim_key and p.entry_type = 'payment' limit 1) pay on true`;
/** SQL: what already went back for item `i`: refunded, voided, returned by the bank, or disputed. */
export const ITEM_WENT_BACK = `coalesce((select -sum(b.amount_cents + b.tax_cents + b.fee_cents) from manual_payments b
   where b.entry_type in ('refund', 'void', 'return', 'chargeback') and b.status = 'paid' and b.refund_of = pay.payment_ref and b.ref_id = i.id::text), 0)::int`;

/** The private page of a family. The code is after the #, so it is in no log. */
export const familyLink = (code: string) => `https://goninja.net/camp-spot#${code}`;

export type Payment = {
  orderId: string; itemId: string; invoiceNumber: string; paymentRef: string | null; paidOn: string; methodLabel: string; cents: number; wentBackCents: number; priceWords: string; reason: string | null;
  buyerName: string; buyerPhone: string; buyerEmail: string; familyLink: string; refund: OwedBack; difference: { cents: number; words: string } | null;
  asked: { sessionId: string | null; when: string | null; note: string; at: string } | null;
};

/** The item of a card payment with everything needed to say what goes back. */
export const PAID_ITEM = `select i.id::text as item_id, i.cents, i.fee_cents, i.list_cents, i.price_kind, i.percent_off, i.price_reason, i.needs_place_why, i.move_asked_at, i.move_asked_note, i.move_asked_session::text as asked_session, i.session_id::text as bought,
    o.id::text as order_id, o.location_id, o.invoice_number, o.method_label, o.buyer_name, o.buyer_phone, o.buyer_email, o.family_code, to_char(o.created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as paid_on,
    pay.payment_ref::text as payment_ref, ${ITEM_WENT_BACK} as went_back
  from gn_order_items i join gn_orders o on o.id = i.order_id ${CAMP_PAY}`;

const PRICE_WORDS: Record<string, string> = { full: 'Full price', early: 'Early price', after_school: 'After School price', special: 'Special price' };

/** Card payments of these places, by place. */
export async function spotPayments(db: Db, spotIds: string[], today: string): Promise<Map<string, Payment>> {
  const out = new Map<string, Payment>();
  if (!spotIds.length) return out;
  const rows = (await db.query(
    `select x.*, p.id::text as spot_id, p.session_id::text as session_now, p.used_move, p.moved_difference_cents from gn_spots p join lateral (${PAID_ITEM} where i.id = p.order_item_id) x on true where p.id = any($1::uuid[])`, [spotIds])).rows;
  if (!rows.length) return out;
  const { refundDays } = await bookSettings(db, String(rows[0].location_id));
  const sessions = new Map((await findSessions(db, 's.id = any($1::uuid[])', [[...rows.map(row => row.session_now), ...rows.map(row => row.asked_session).filter(Boolean)]])).map(session => [session.id, session]));
  for (const row of rows) {
    const cents = Number(row.cents) + Number(row.fee_cents), wentBackCents = Number(row.went_back), session = sessions.get(row.session_now)!, wanted = row.asked_session ? sessions.get(row.asked_session) : null;
    out.set(row.spot_id, {
      orderId: row.order_id, itemId: row.item_id, invoiceNumber: row.invoice_number, paymentRef: row.payment_ref ?? null, paidOn: row.paid_on, methodLabel: row.method_label || 'Card', cents, wentBackCents,
      priceWords: `${PRICE_WORDS[row.price_kind]}${row.percent_off ? `, ${row.percent_off}% off` : ''}`, reason: row.price_reason ?? null, buyerName: row.buyer_name, buyerPhone: row.buyer_phone, buyerEmail: row.buyer_email,
      familyLink: familyLink(row.family_code), refund: owedBack(session, today, refundDays, { cents, wentBackCents, usedMove: row.used_move === true }),
      difference: row.moved_difference_cents ? { cents: Number(row.moved_difference_cents), words: differenceWords(session, Number(row.moved_difference_cents)) } : null,
      asked: row.move_asked_at ? { sessionId: wanted?.id ?? null, when: wanted ? placeWords(wanted) : null, note: row.move_asked_note || '', at: new Date(row.move_asked_at).toISOString() } : null,
    });
  }
  return out;
}

export const differenceWords = (to: Session, cents: number): string => {
  const amount = `$${(Math.abs(cents) / 100).toFixed(2)}`;
  return cents > 0 ? `${placeWords(to)} costs ${amount} more than was paid. Nothing was charged.` : `${placeWords(to)} costs ${amount} less than was paid. Nothing was given back.`;
};

/** What the new date costs more (or less) than was paid, without the card fee and with the same discount the family had. */
export async function moveDifference(db: Db, item: Record<string, any>, to: Session): Promise<number> {
  const full = fullPrice(await loadPrices(db), to);
  if (!full) return 0;
  const paid = Number(item.cents), list = Number(item.list_cents);
  const next = item.price_kind === 'after_school' ? full.afterSchoolCents ?? full.cents
    : item.percent_off != null ? full.cents - Math.round((full.cents * Number(item.percent_off)) / 100) : Math.max(0, full.cents - (list - paid));
  return next - paid;
}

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

