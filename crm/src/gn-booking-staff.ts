/**
 * The staff side of booking Go Ninja camps and nights.
 *
 *   GET, PUT /v1/goninja/booking            the switches, the prices, the waiver, and what needs somebody
 *   PUT  /v1/goninja/prices                 the usual price of a program, and its early steps
 *   POST /v1/goninja/sessions/:id/booking   one date on the website, or off
 *   POST /v1/goninja/sessions/:id/price     its own price
 *   GET  /v1/goninja/pay-config             the card form of a location
 *   POST /v1/goninja/orders/quote, /orders  book for a caller and charge the card
 *   GET  /v1/goninja/orders/:key
 *   POST /v1/goninja/orders/:id/place       a spot for a child who was paid for and has none
 *   POST /v1/goninja/moves/:itemId/done     a family's question about moving is answered
 *   POST /v1/goninja/spots/:id/keep         the money went back, and the child still comes
 *   POST /v1/goninja/book-stops/:id         somebody tried to book a child online who is on the date already
 * Free credits are in gn-credits.ts.
 *
 * Payments can be on a login at one location and not at another (money-schools.ts). Everything here
 * that shows or moves money asks for them at the location it is about (needPaid). Without them GET
 * booking answers the switches and what families typed about pickup, and nothing about money.
 *
 * Only an owner turns booking on or saves a waiver. A manager sets prices and opens dates. Nothing
 * here gives money back: it says what is owed, and staff press the ordinary refund.
 */
import { randomBytes } from 'node:crypto';
import { canSeeLocation, type Actor } from './auth.ts';
import {
  audit, GnRefusal, isDesk, isManager, myLocation, needCamps, needDesk, needManager, needOwner, needPaid, notFound, readText, refuse, refuseCards, seesPaid, versionSql, type Answer, type Ctx,
} from './gn-access.ts';
import { readCare } from './gn-answers.ts';
import { campAnswers, readBuyer, readChildren } from './gn-book.ts';
import { sampleBooked } from './gn-book-email.ts';
import { lockLiveKid, mayUseKid, mayUseStudent } from './gn-kids.ts';
import {
  campAnswer, campClaimKey, chargeCamp, dropRefundedPlaces, findStops, giveSpot, isSamePress, loadCampOrder, quoteCamp, readCampOrder, samePress, stillThere, type CampOrder, type OrderChild,
} from './gn-orders.ts';
import { assertNothingWaiting, assertStillPaid, mayRefund, moveDifference, refundAnswer, spotPayments, withGiveBack } from './gn-places.ts';
import { PAID_ITEM } from './gn-paid.ts';
import {
  ANY_DAY, bookSettings, type BookSettings, CampRefusal, fullPrice, HIGHEST_CENTS, loadPrices, LOWEST_CENTS, openDates, owedBack, MIN_AGE, priceVersion, refundRules, refundText, refundWords, stillBooks, switchColumn, whyClosed, type Special,
} from './gn-prices.ts';
import { assertLive, findSessions, LEFT_WITH_NOTHING, lockSessions, mySession, sessionView, withSession, type Session } from './gn-sessions.ts';
import { lockSpot, whereIsSpot } from './gn-spots.ts';
import { toldRows } from './gn-told.ts';
import { isDay, isKind, isWeekly, KIND_NAMES, KINDS, placeWords, signUpWords, tidy, type GnLocation, type Kind } from './gn-words.ts';
import { loadMoneyTaken, waitingText } from './money-back.ts';
import { closePaymentTask } from './payment-tasks.ts';
import { merchantAccountFor } from './billing.ts';
import { NOTHING, partyCardForm } from './party-times.ts';
import { loadMerchantFee } from './pos-method.ts';
import { isUuid, withTx, type Sql } from './query.ts';
import { assertSwitch, isOwnerActor } from './staff-access.ts';
import { readOpaqueData } from './staff-payment-vault.ts';

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
/** A login at the desk that may take a card at the register. */
const takesPayment = (actor: Actor) => { try { assertSwitch(actor, 'pos'); return isDesk(actor); } catch { return false; } };

function place(ctx: Ctx, value: unknown): GnLocation {
  const id = myLocation(ctx.actor, value);
  needCamps(ctx, id);
  return id;
}

// ---------------------------------------------------------------------------
// The switches, the prices, and what needs somebody.
// ---------------------------------------------------------------------------


export async function booking(ctx: Ctx): Promise<Answer> {
  needDesk(ctx.actor, 'see this');
  return bookingAnswer(ctx, place(ctx, ctx.search.get('locationId')));
}

async function bookingAnswer(ctx: Ctx, locationId: GnLocation): Promise<Answer> {
  const { pool, actor, env, today } = ctx, money = seesPaid(actor, locationId);
  const settings = await bookSettings(pool, locationId), book = await loadPrices(pool), closed = await whyClosed(pool, env, settings), dates = await openDates(pool, locationId, today, ctx.now);
  const fee = await loadMerchantFee(pool, merchantAccountFor(locationId).merchantLocationId);
  return {
    status: 200,
    body: {
      locationId,
      programs: KINDS.map(kind => {
        const why = closed?.message ?? (dates[kind] ? null : NO_DATES);
        return {
          kind, name: KIND_NAMES[kind], on: settings.on[kind], live: settings.on[kind] && !why, canTurnOn: !why, whyNot: why, openDates: dates[kind],
          ...(money ? { version: priceVersion(book, locationId, kind), prices: book.usual(locationId, kind), early: book.steps(locationId, kind) } : { version: null, prices: [], early: [] }), minAge: MIN_AGE[kind], ownPrices: isWeekly(kind), refundWords: refundWords(kind, settings.refundDays),
        };
      }),
      refundDays: settings.refundDays, refundWords: refundText([...KINDS], settings.refundDays), refundRules: refundRules([...KINDS], settings.refundDays), waiverVersion: settings.waiver?.version ?? null, waiverText: settings.waiver?.text ?? null,
      ...(money && isOwnerActor(actor) ? { bookEmail: { on: settings.bookEmail === true, whyNot: noBookEmail(ctx, settings), sample: sampleBooked(settings) } } : {}),
      cardFee: money ? { percentBps: fee.cardFeeBps, fixedCents: fee.cardFeeFixedCents, passThrough: fee.passThrough } : null,
      may: { paid: money, switches: money && isOwnerActor(actor), prices: money && isManager(actor), dates: isManager(actor), book: money && takesPayment(actor), special: money && isManager(actor) },
      attention: await attention(ctx, locationId),
    },
  };
}
/** Why the booking email cannot be turned on, or null. */
const noBookEmail = (ctx: Ctx, settings: BookSettings): string | null => (settings.bookEmail === null ? 'The database is not ready for this email yet.' : (ctx.env as Record<string, unknown>).EMAIL_DELIVERY_ENABLED !== '1' ? 'The CRM does not send emails right now.' : null);
const NO_DATES = 'No date is open for this program. Open one first.';

async function attention(ctx: Ctx, locationId: GnLocation): Promise<Record<string, unknown>> {
  const { pool, actor, env, today } = ctx;
  // Who may pick up a child is for the whole desk. Every other list is about a payment.
  if (!seesPaid(actor, locationId)) return { beingChecked: [], withoutPlace: [], movesAsked: [], refundsOwed: [], moneyBack: [], canceled: [], told: await toldRows(ctx, locationId), bookStops: await bookStops(ctx, locationId) };
  await dropRefundedPlaces(pool, locationId);
  const checking = (await pool.query(
    `select o.id::text as id, o.buyer_name, o.buyer_phone, o.invoice_number, o.total_cents, o.created_at, o.quote from gn_orders o where o.location_id = $1 and o.status = 'checking' order by o.created_at limit 200`, [locationId])).rows;
  const without = (await pool.query(`${PAID_ITEM} where o.location_id = $1 and o.status = 'paid' and i.needs_place order by o.created_at, i.n limit 200`, [locationId])).rows;
  const asked = (await pool.query(
    `select x.*, p.id::text as spot_id, p.session_id::text as session_now, ${versionSql('p.updated_at')} as version from gn_spots p join lateral (${PAID_ITEM} where i.id = p.order_item_id) x on true
      where p.status = 'on' and x.location_id = $1 and x.move_asked_at is not null order by x.move_asked_at limit 200`, [locationId])).rows;
  const owed = (await pool.query(
    `select x.*, p.id::text as spot_id, p.session_id::text as session_now, p.off_at, least(p.refund_due_cents, x.cents + x.fee_cents - x.went_back)::int as owed from gn_spots p join lateral (${PAID_ITEM} where i.id = p.order_item_id) x on true
      where p.status = 'off' and x.location_id = $1 and p.refund_due_cents > 0 and x.went_back < x.cents + x.fee_cents order by p.off_at, p.id limit 200`, [locationId])).rows;
  // Given back, canceled, or taken back by the bank, and the child is still on the list: with that payment, or with a free credit from it.
  const back = (await pool.query(
    `select x.*, p.id::text as spot_id, p.session_id::text as session_now, p.credit_id is not null as by_credit, ${versionSql('p.updated_at')} as version,
            (select b.entry_type from manual_payments b where b.refund_of = x.payment_ref::uuid and b.ref_id = x.item_id and b.entry_type <> 'payment' and b.status = 'paid' order by b.recorded_at desc limit 1) as how
       from gn_spots p left join gn_credits c on c.id = p.credit_id join lateral (${PAID_ITEM} where i.id = coalesce(p.order_item_id, c.order_item_id)) x on true
      where p.status = 'on' and x.location_id = $1 and x.went_back - x.given_back > coalesce(p.kept_back_cents, 0) and exists (select 1 from gn_session_days d where d.session_id = p.session_id and d.on_day >= $2::date) order by p.id limit 200`, [locationId, today])).rows;
  // Taken off by the usual rule without money and without a credit, and then we canceled the date.
  const canceled = (await pool.query(
    `select p.id::text as spot_id, p.session_id::text as session_now, p.paid_how, p.off_at, p.order_item_id::text as item_id, ${versionSql('p.updated_at')} as version, x.cents, x.fee_cents, x.went_back, x.buyer_name, x.buyer_phone, x.invoice_number,
            coalesce(m.first_name, k.first_name) || ' ' || coalesce(m.last_name, k.last_name) as child, k.parent_name, k.parent_phone
       from gn_spots p join gn_sessions s on s.id = p.session_id join gn_kids k on k.id = p.kid_id left join members m on m.id = k.member_id left join lateral (${PAID_ITEM} where i.id = p.order_item_id) x on true
      where s.location_id = $1 and ${LEFT_WITH_NOTHING} order by p.off_at, p.id limit 200`, [locationId])).rows;
  const ids = [...canceled.map(row => row.session_now), ...without.map(row => row.bought), ...asked.flatMap(row => [row.session_now, row.asked_session]), ...owed.map(row => row.session_now), ...back.map(row => row.session_now)].filter(Boolean);
  const sessions = new Map((ids.length ? await findSessions(pool, 's.id = any($1::uuid[])', [[...new Set(ids)]]) : []).map(session => [session.id, session]));
  const names = new Map((await pool.query(`select i.id::text as id, c.first_name || ' ' || c.last_name as name from gn_order_items i join gn_order_kids c on c.id = i.order_kid_id where i.id = any($1::uuid[])`,
    [[...without, ...asked, ...owed, ...back].map(row => row.item_id)])).rows.map(row => [String(row.id), String(row.name)]));
  const refund = owed.length || without.length ? await mayRefund(pool, env as Record<string, unknown>, actor) : { can: false, note: null };
  // While one refund of a payment is on its way, nothing else of it moves. The row says why.
  const taken = await loadMoneyTaken(pool, [...new Set([...without, ...owed].map(row => row.payment_ref).filter(Boolean).map(String))]);
  const paidBy = (row: Record<string, any>) => { const waitingNote = waitingText(taken.get(String(row.payment_ref))); return { canRefund: refund.can && !!row.payment_ref && !waitingNote, refundNote: refund.note, waitingNote: waitingNote || null }; };
  const words = (id: string) => placeWords(sessions.get(id)!);
  // What a window says about the money before anybody presses. The answer is checked against it.
  const pays = await spotPayments(pool, [...asked, ...back].map(row => String(row.spot_id)), ctx.now);
  const byCredit = new Map(back.filter(row => row.by_credit).map(row => [row.spot_id, owedBack(sessions.get(row.session_now)!, ctx.now, 0, { how: 'credit', cents: 0, wentBackCents: 0, usedMove: false })]));
  const iso = (value: unknown) => new Date(value as string).toISOString();
  return {
    beingChecked: checking.map(row => ({
      orderId: row.id, buyerName: row.buyer_name, buyerPhone: row.buyer_phone, invoiceNumber: row.invoice_number, totalCents: Number(row.total_cents), since: iso(row.created_at),
      places: row.quote.lines.map((line: { child: string; name: string }) => `${line.child}, ${line.name}`),
    })),
    withoutPlace: without.map(row => ({
      orderId: row.order_id, itemId: row.item_id, child: names.get(row.item_id), kind: sessions.get(row.bought)!.kind, buyerName: row.buyer_name, buyerPhone: row.buyer_phone, wanted: words(row.bought), why: row.needs_place_why || '',
      paidCents: Number(row.cents) + Number(row.fee_cents), paymentRef: row.payment_ref ?? null, invoiceNumber: row.invoice_number, ...paidBy(row), canGive: !taken.get(String(row.payment_ref))?.waitingCents,
    })),
    movesAsked: asked.map(row => {
      const to = row.asked_session ? sessions.get(row.asked_session)! : null;
      return {
        itemId: row.item_id, spotId: row.spot_id, sessionId: row.session_now, version: row.version, child: names.get(row.item_id), buyerName: row.buyer_name, buyerPhone: row.buyer_phone, from: words(row.session_now),
        kind: sessions.get(row.session_now)!.kind, wentBackCents: Number(row.went_back), late: pays.get(row.spot_id)?.late === true,
        to: to ? { sessionId: to.id, when: placeWords(to), words: signUpWords(to.taken, to.spots, { canceled: to.status === 'canceled', over: to.to < today }).words } : null, note: row.move_asked_note || '', at: iso(row.move_asked_at),
      };
    }),
    refundsOwed: owed.map(row => ({
      spotId: row.spot_id, itemId: row.item_id, child: names.get(row.item_id), date: words(row.session_now), buyerName: row.buyer_name, paymentRef: row.payment_ref ?? null, invoiceNumber: row.invoice_number, refundCents: Number(row.owed), ...paidBy(row),
    })),
    moneyBack: back.map(row => ({
      spotId: row.spot_id, itemId: row.item_id, sessionId: row.session_now, kind: sessions.get(row.session_now)!.kind, version: row.version, child: names.get(row.item_id), date: words(row.session_now), buyerName: row.buyer_name, buyerPhone: row.buyer_phone,
      invoiceNumber: row.invoice_number, paidCents: Number(row.cents) + Number(row.fee_cents), wentBackCents: Number(row.went_back), how: row.by_credit ? 'credit' : 'card', refund: byCredit.get(row.spot_id) ?? pays.get(row.spot_id)?.refund ?? null, words: `${WENT_BACK[row.how] ?? 'The money went back.'} Is this child still coming?`,
    })),
    canceled: canceled.map(row => {
      const card = row.item_id !== null, leftCents = card ? Math.max(0, Number(row.cents) + Number(row.fee_cents) - Number(row.went_back)) : 0;
      return {
        spotId: row.spot_id, itemId: row.item_id, sessionId: row.session_now, kind: sessions.get(row.session_now)!.kind, version: row.version, child: String(row.child).trim(), date: words(row.session_now), paidHow: row.paid_how, leftCents, wentBackCents: Number(row.went_back ?? 0),
        buyerName: row.buyer_name ?? row.parent_name ?? '', buyerPhone: row.buyer_phone ?? row.parent_phone ?? '', invoiceNumber: row.invoice_number ?? null, canGive: isManager(actor),
        words: card ? `Taken off earlier without a refund, and then we canceled the date. ${dollars(leftCents)} of the payment is still here.` : `Taken off earlier, and then we canceled the date. This was paid ${row.paid_how === 'gymdesk' ? 'in GymDesk' : 'another way'}, so money goes back there.`,
      };
    }),
    told: await toldRows(ctx, locationId),
    bookStops: await bookStops(ctx, locationId),
  };
}

/**
 * Somebody paid online, or tried to, for a child who is on that date already. The page of that
 * person says only that it did not work. Where the child is now is looked up again here, so the
 * words are true on the day somebody reads them.
 */
async function bookStops({ pool }: Ctx, locationId: GnLocation): Promise<Record<string, unknown>[]> {
  const rows = await findStops(pool, `b.location_id = $1 and b.seen_at is null and b.created_at > now() - interval '30 days' order by b.created_at limit 200`, [locationId]);
  const sessions = rows.length ? new Map((await findSessions(pool, 's.id = any($1::uuid[])', [[...new Set(rows.flatMap(row => row.session_ids))]])).map(session => [session.id, session])) : new Map<string, Session>();
  return Promise.all(rows.map(async row => {
    const there = await stillThere(pool, row), first = row.first_name, on = there.some(one => !one.checking), closed = row.closed === true && there.length > 0;
    const why = on ? `${first} is on ${there.length > 1 ? 'these dates' : 'this date'} already.`
      : there.length ? `A payment for ${first} is still being checked, so nobody knows yet whether ${first} is on this date.`
      : `${first} is on no list for this. The earlier payment did not go through, or ${first} was taken off.`;
    return {
      id: row.id, child: `${first} ${row.last_name}`.trim(), buyerName: row.buyer_name, buyerPhone: row.buyer_phone, buyerEmail: row.buyer_email, tries: Number(row.tries), at: new Date(row.created_at).toISOString(),
      until: new Date(row.until).toISOString(), closed, state: on ? 'on' : there.length ? 'checking' : 'off', asked: row.session_ids.map((id: string) => placeWords(sessions.get(id)!)),
      words: `${why} Nothing was charged for this try, and the website only said that it did not work. ${closed ? 'It books nothing for this child until it opens again.' : 'The website books for this child again.'}`,
    };
  }));
}

/** Staff looked at it. `open`: it was the family, and the website books for this child again. */
export async function answerBookStop(ctx: Ctx, id: string): Promise<Answer> {
  const { pool, actor, body } = ctx;
  const stop = isUuid(id) ? (await pool.query(`select location_id from gn_book_stops where id = $1`, [id])).rows[0] : null;
  if (!stop) throw notFound();
  needCamps(ctx, stop.location_id);
  needDesk(actor, 'answer this');
  if (typeof body.open !== 'boolean') throw refuse(400, 'bad_answer', 'Choose an answer. Nothing was saved.');
  await withTx(pool, async client => {
    const done = await client.query(
      `update gn_book_stops set seen_at = clock_timestamp(), seen_by = $2, until = case when $3 then least(until, now()) else until end where id = $1 and seen_at is null`, [id, actor.email, body.open]);
    if (!done.rowCount) return;
    await audit(client, { by: actor.email, action: 'gn_book_stop_answered', entity: 'gn_book_stop', id, locationId: stop.location_id, text: body.open ? 'Opened booking on the website for this child again.' : 'Looked at who tried to book this child. The website stays closed for the child until the 24 hours are over.' });
  });
  return { status: 200, body: { attention: await attention(ctx, stop.location_id) } };
}
const WENT_BACK: Record<string, string> = { refund: 'The money went back.', void: 'The payment was canceled, so no money was taken.', return: 'The bank took the money back.', chargeback: 'The cardholder disputed the payment, and the bank took the money back.' };

/** The money went back, and staff asked: the child still comes. Asked again when more goes back. */
export async function keepSpot(ctx: Ctx, spotId: string): Promise<Answer> {
  const { pool, actor, body, today, now } = ctx, sessionId = await whereIsSpot(ctx, spotId);
  needDesk(actor, 'answer this');
  needPaid(actor, (await mySession(ctx, sessionId)).locationId);
  const place = await withTx(pool, async client => {
    const { session, spot } = await lockSpot(ctx, client, sessionId, spotId);
    const itemId = spot.order_item_id ?? (spot.credit_id ? (await client.query(`select order_item_id from gn_credits where id = $1`, [spot.credit_id])).rows[0]?.order_item_id : null);
    const item = itemId ? (await client.query(`${PAID_ITEM} where i.id = $1`, [itemId])).rows[0] : null, back = Number(item?.went_back ?? 0) - Number(item?.given_back ?? 0);
    // The page says how much went back when it was opened. More may have gone back since.
    if (typeof body.wentBackCents === 'number' && item && body.wentBackCents !== Number(item.went_back)) throw refuse(409, 'changed', 'What went back changed meanwhile. Nothing was changed. Look again.');
    if (!back) throw refuse(409, 'changed', 'No money went back for this child. Nothing was changed.');
    if (Number(spot.kept_back_cents ?? 0) === back) return session.locationId;
    // It evens out a cheaper date as far as that is open. The rest made the price lower, and goes along to the next date.
    const more = back - Number(spot.kept_back_cents ?? 0), open = (await spotPayments(client, [spotId], now)).get(spotId)?.difference?.openCents ?? 0, price = Math.max(0, Number(spot.kept_price_cents ?? 0) + more - Math.min(open, Math.max(0, more)));
    await client.query(`update gn_spots set kept_back_cents = $2, kept_price_cents = $4, updated_by = $3, updated_at = clock_timestamp() where id = $1`, [spotId, back, actor.email, price]);
    await audit(client, { by: actor.email, action: 'gn_spot_kept', entity: 'gn_spot', id: spotId, locationId: session.locationId, text: `$${(back / 100).toFixed(2)} went back for ${placeWords(session)}, and the child still comes.`, more: { itemId: item!.item_id, wentBackCents: back } });
    return session.locationId;
  });
  return { status: 200, body: { session: await sessionView(pool, actor, sessionId, today), attention: await attention(ctx, place) } };
}

/**
 * We canceled a date after this child was taken off without money and without a credit. `giveBack`:
 * all that is left of the card payment goes back. It is written down as owed, and staff press the
 * ordinary refund. False: the family was asked, or got its money another way, and nothing goes back here.
 */
export async function answerCanceled(ctx: Ctx, spotId: string): Promise<Answer> {
  const { pool, actor, body, env, today } = ctx, sessionId = await whereIsSpot(ctx, spotId);
  needManager(actor, 'say what goes back');
  needPaid(actor, (await mySession(ctx, sessionId)).locationId);
  refuseCards(body);
  const give = body.giveBack;
  if (typeof give !== 'boolean') throw refuse(400, 'bad_answer', 'Choose whether the money goes back. Nothing was saved.');
  const place = await withTx(pool, async client => {
    const { session, spot, first } = await lockSpot(ctx, client, sessionId, spotId, null, 'off');
    if (!(await client.query(`select 1 from gn_spots p join gn_sessions s on s.id = p.session_id where p.id = $1 and ${LEFT_WITH_NOTHING}`, [spotId])).rowCount) throw refuse(409, 'changed', 'This was answered already, or it changed. Nothing was saved. Look again.');
    if (give && !spot.order_item_id) throw refuse(409, 'not_paid', 'This was not paid by card here. Give the money back where it was paid, then press Done. Nothing was saved.');
    let cents: number | null = null;
    if (spot.order_item_id) {
      await assertNothingWaiting(client, String(spot.order_item_id));
      const now = (await client.query(`${PAID_ITEM} where i.id = $1`, [spot.order_item_id])).rows[0];
      if (typeof body.wentBackCents === 'number' && body.wentBackCents !== Number(now.went_back)) throw refuse(409, 'changed', 'What went back changed meanwhile. Nothing was saved. Look again.');
      if (give) cents = Number(now.cents) + Number(now.fee_cents) - Number(now.went_back);
    }
    await client.query(`update gn_spots set refund_due_cents = coalesce($2, refund_due_cents), after_cancel_at = clock_timestamp(), after_cancel_by = $3, updated_by = $3, updated_at = clock_timestamp() where id = $1`, [spotId, cents, actor.email]);
    await audit(client, {
      by: actor.email, action: 'gn_spot_after_cancel', entity: 'gn_spot', id: spotId, locationId: session.locationId,
      text: `We canceled ${placeWords(session)} after ${first} was taken off. ${cents ? `${dollars(cents)} is to be refunded.` : 'Nothing goes back here.'}`, more: { sessionId, kidId: String(spot.kid_id), itemId: spot.order_item_id ?? null, refundDueCents: cents },
    });
    return session.locationId;
  });
  return { status: 200, body: { session: await sessionView(pool, actor, sessionId, today), refund: give ? await refundAnswer(pool, env, actor, spotId) : null, attention: await attention(ctx, place) } };
}

export async function saveBooking(ctx: Ctx): Promise<Answer> {
  const { pool, actor, body, env, today } = ctx;
  const locationId = place(ctx, body.locationId);
  needOwner(actor, 'turn booking on or off, or change the waiver');
  needPaid(actor, locationId);
  refuseCards(body);
  const on = isObject(body.on) ? body.on : {};
  const kinds = Object.keys(on);
  if (!kinds.every(isKind) || !kinds.every(kind => typeof on[kind] === 'boolean')) throw refuse(400, 'bad_switch', 'Choose on or off for a program. Nothing was saved.');
  const waiver = body.waiverText === undefined ? undefined : readText(body.waiverText, 40_000, 'The waiver');
  if (waiver && waiver.length < 200) throw refuse(400, 'bad_waiver', 'The waiver is too short. Paste all of it. Nothing was saved.');
  const { emailOn } = body;
  if (emailOn !== undefined && typeof emailOn !== 'boolean') throw refuse(400, 'bad_switch', 'Choose on or off for the booking email. Nothing was saved.');
  if (!kinds.length && waiver === undefined && emailOn === undefined) throw refuse(400, 'bad_switch', 'Choose what to change. Nothing was saved.');
  await withTx(pool, async client => {
    await client.query(`insert into gn_settings (location_id) values ($1) on conflict (location_id) do nothing`, [locationId]);
    await client.query(`select 1 from gn_settings where location_id = $1 for update`, [locationId]);
    const now = await bookSettings(client, locationId);
    const turnOn = kinds.filter(kind => on[kind] === true && !now.on[kind as Kind]) as Kind[];
    if (turnOn.length) {
      const closed = await whyClosed(client, env, now), dates = await openDates(client, locationId, today, ctx.now);
      if (closed) throw refuse(409, closed.code, `${closed.message} Nothing was saved.`);
      const none = turnOn.find(kind => !dates[kind]);
      if (none) throw refuse(409, 'no_dates', `No ${KIND_NAMES[none]} date is open. Open one first. Nothing was saved.`);
    }
    for (const kind of kinds as Kind[]) {
      if (now.on[kind] === on[kind]) continue;
      await client.query(`update gn_settings set ${switchColumn(kind)} = $2, updated_by = $3, updated_at = clock_timestamp() where location_id = $1`, [locationId, on[kind], actor.email]);
      await audit(client, { by: actor.email, action: 'gn_booking_switch', entity: 'gn_settings', id: null, locationId, text: `Turned booking on goninja.net ${on[kind] ? 'on' : 'off'} for ${KIND_NAMES[kind]}.`, more: { kind, on: on[kind] } });
    }
    if (emailOn !== undefined && emailOn !== (now.bookEmail === true)) {
      const why = emailOn ? noBookEmail(ctx, now) : null;
      if (why) throw refuse(409, 'email_not_ready', `${why} Nothing was saved.`);
      await client.query(`update gn_settings set book_email_on = $2, updated_by = $3, updated_at = clock_timestamp() where location_id = $1`, [locationId, emailOn, actor.email]);
      await audit(client, { by: actor.email, action: 'gn_book_email_switch', entity: 'gn_settings', id: null, locationId, text: `Turned the camp booking email ${emailOn ? 'on' : 'off'}.`, more: { on: emailOn } });
    }
    if (waiver !== undefined && waiver !== (now.waiver?.text ?? null)) {
      // The letter keeps the day and the random part from ever reading as one long card number.
      const version = waiver ? `${today}-v${randomBytes(3).toString('hex')}` : null;
      await client.query(`update gn_settings set waiver_text = $2, waiver_version = $3, updated_by = $4, updated_at = clock_timestamp() where location_id = $1`, [locationId, waiver, version, actor.email]);
      await audit(client, { by: actor.email, action: 'gn_waiver_saved', entity: 'gn_settings', id: null, locationId, text: waiver ? `Saved the waiver families sign online, ${version}.` : 'Took the online waiver away. Families sign at the front desk.', more: { version, before: now.waiver?.version ?? null } });
    }
  });
  return bookingAnswer(ctx, locationId);
}

// ---------------------------------------------------------------------------
// Prices.
// ---------------------------------------------------------------------------

function readCents(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < LOWEST_CENTS || value > HIGHEST_CENTS) throw refuse(400, 'bad_price', `${label} has to be from $1 to $5,000. Nothing was saved.`);
  return value;
}
const maybeCents = (value: unknown, label: string) => (value == null || value === '' ? null : readCents(value, label));
function rows(value: unknown, most: number): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length > most || !value.every(isObject)) throw refuse(400, 'bad_price', 'The prices cannot be read. Nothing was saved.');
  return value;
}
const assertStudentPrice = (cents: number | null, student: number | null) => { if (student != null && cents != null && student > cents) throw refuse(400, 'bad_price', 'The After School price is higher than the full price. Nothing was saved.'); };

export async function savePrices(ctx: Ctx): Promise<Answer> {
  const { pool, actor, body } = ctx;
  const locationId = place(ctx, body.locationId);
  needManager(actor, 'change a price');
  needPaid(actor, locationId);
  // `was` is the code of the prices the page showed. By chance it can hold a long run of digits.
  refuseCards({ ...body, was: null });
  if (!isKind(body.kind)) throw refuse(400, 'bad_kind', 'Choose a program. Nothing was saved.');
  const kind = body.kind;
  if (isWeekly(kind)) throw refuse(400, 'bad_kind', `Each ${KIND_NAMES[kind]} class has its own price, and there is no early price. Change the price on the class. Nothing was saved.`);
  const prices = rows(body.prices, 12).map(row => {
    const from = row.from == null || row.from === '' ? ANY_DAY : row.from;
    if (from !== ANY_DAY && !isDay(from)) throw refuse(400, 'bad_date', 'Choose the first day a price is for. Nothing was saved.');
    const cents = readCents(row.cents, 'A price'), student = maybeCents(row.afterSchoolCents, 'The After School price');
    assertStudentPrice(cents, student);
    return { from: String(from), cents, student };
  });
  if (!prices.some(row => row.from === ANY_DAY)) throw refuse(400, 'bad_price', 'One price has to be for every date. Nothing was saved.');
  const early = rows(body.early ?? [], 12).map(row => {
    if (!isDay(row.until)) throw refuse(400, 'bad_date', 'Choose the last day of an early price. Nothing was saved.');
    if (typeof row.percentOff !== 'number' || !Number.isInteger(row.percentOff) || row.percentOff < 1 || row.percentOff > 90) throw refuse(400, 'bad_percent', 'An early price is from 1% to 90% off. Nothing was saved.');
    return { until: row.until, percentOff: row.percentOff };
  });
  if (new Set(prices.map(row => row.from)).size !== prices.length || new Set(early.map(row => row.until)).size !== early.length) throw refuse(400, 'same_twice', 'One day is there twice. Nothing was saved.');
  await withTx(pool, async client => {
    await client.query(`insert into gn_settings (location_id) values ($1) on conflict (location_id) do nothing`, [locationId]);
    await client.query(`select 1 from gn_settings where location_id = $1 for update`, [locationId]);
    const book = await loadPrices(client);
    if (body.was !== priceVersion(book, locationId, kind)) throw new GnRefusal(409, 'changed', 'Somebody else changed these prices just now. Nothing was saved. Look again.', async () => ({ prices: book.usual(locationId, kind), early: book.steps(locationId, kind), version: priceVersion(book, locationId, kind) }));
    const before = { prices: book.usual(locationId, kind), early: book.steps(locationId, kind) };
    await client.query(`delete from gn_prices where location_id = $1 and kind = $2`, [locationId, kind]);
    await client.query(`delete from gn_price_steps where location_id = $1 and kind = $2`, [locationId, kind]);
    for (const row of prices) await client.query(`insert into gn_prices (location_id, kind, from_day, cents, after_school_cents, updated_by) values ($1, $2, $3, $4, $5, $6)`, [locationId, kind, row.from, row.cents, row.student, actor.email]);
    for (const row of early) await client.query(`insert into gn_price_steps (location_id, kind, until_day, percent_off, updated_by) values ($1, $2, $3, $4, $5)`, [locationId, kind, row.until, row.percentOff, actor.email]);
    await audit(client, { by: actor.email, action: 'gn_prices_changed', entity: 'gn_settings', id: null, locationId, text: `Changed the prices of ${KIND_NAMES[kind]}.`, more: { kind, before, prices, early } });
  });
  return bookingAnswer(ctx, locationId);
}

/** One date on the website, or off. Nobody who paid is touched. */
export async function openSession(ctx: Ctx, id: string): Promise<Answer> {
  const { pool, actor, body, today } = ctx;
  await mySession(ctx, id);
  needManager(actor, 'open or close a date on the website');
  if (typeof body.open !== 'boolean') throw refuse(400, 'bad_switch', 'Choose open or closed. Nothing was saved.');
  await withTx(pool, async client => {
    const session = (await lockSessions(client, [id])).get(id)!;
    if (session.bookOpen === body.open) return;
    if (body.open) {
      assertLive(session, today);
      if (!stillBooks(session, today, ctx.now)) throw refuse(409, 'over', 'This date has begun, so families cannot book it on the website. Nothing was saved.');
      if (!fullPrice(await loadPrices(client), session)) throw refuse(409, 'no_price', 'This date has no price. Set one first. Nothing was saved.');
    }
    await client.query(`update gn_sessions set book_open = $2, updated_by = $3, updated_at = clock_timestamp() where id = $1`, [id, body.open, actor.email]);
    await audit(client, { by: actor.email, action: 'gn_session_booking', entity: 'gn_session', id, locationId: session.locationId, text: body.open ? 'Opened this date for booking on the website.' : 'Closed this date for booking on the website.' });
  });
  return { status: 200, body: { session: await sessionView(pool, actor, id, today) } };
}

export async function priceSession(ctx: Ctx, id: string): Promise<Answer> {
  const { pool, actor, body, today } = ctx;
  const at = (await mySession(ctx, id)).locationId;
  needManager(actor, 'change a price');
  needPaid(actor, at);
  refuseCards(body);
  const cents = maybeCents(body.cents, 'The price'), student = maybeCents(body.afterSchoolCents, 'The After School price');
  const was = isObject(body.was) ? body.was : {};
  await withTx(pool, async client => {
    const session = (await lockSessions(client, [id])).get(id)!;
    assertLive(session, today);
    if (isWeekly(session.kind) && student != null) throw refuse(400, 'bad_price', 'A class has one price for everybody. Nothing was saved.');
    if (session.ownPriceCents === cents && session.ownAfterSchoolCents === student) return;
    if ((was.cents ?? null) !== session.ownPriceCents || (was.afterSchoolCents ?? null) !== session.ownAfterSchoolCents) throw new GnRefusal(409, 'changed', 'Somebody else changed this price just now. Nothing was saved. Look again.', withSession(actor, id, today));
    const next = fullPrice(await loadPrices(client), { ...session, ownPriceCents: cents, ownAfterSchoolCents: student });
    if (!next) throw refuse(409, 'no_price', 'This program has no usual price, so this date needs its own. Nothing was saved.');
    assertStudentPrice(next.cents, student);
    await client.query(`update gn_sessions set price_cents = $2, after_school_cents = $3, updated_by = $4, updated_at = clock_timestamp() where id = $1`, [id, cents, student, actor.email]);
    await audit(client, { by: actor.email, action: 'gn_session_price', entity: 'gn_session', id, locationId: session.locationId, text: cents == null && student == null ? 'This date has the usual price again.' : 'Changed the price of this date.', more: { from: { cents: session.ownPriceCents, afterSchoolCents: session.ownAfterSchoolCents }, to: { cents, afterSchoolCents: student } } });
  });
  return { status: 200, body: { session: await sessionView(pool, actor, id, today) } };
}

// ---------------------------------------------------------------------------
// Book for a caller.
// ---------------------------------------------------------------------------

/** Also a date that is closed on the website, until it is over. */
const deskMay = (today: string) => (session: Session) => session.status === 'on' && session.to >= today;

/** A child who is on file has the name that is there, whatever the page sent. */
async function onFile(ctx: Ctx, value: unknown): Promise<unknown> {
  if (!Array.isArray(value)) return value;
  return Promise.all(value.slice(0, 20).map(async row => {
    if (!isObject(row)) return row;
    const kidId = row.kidId ? String(row.kidId) : null, memberId = kidId || !row.memberId ? null : String(row.memberId);
    if (kidId) await mayUseKid(ctx, kidId);
    else if (memberId) await mayUseStudent(ctx, memberId);
    else return row;
    const found = (await ctx.pool.query(
      kidId ? `select k.id::text as kid_id, k.member_id::text as member_id, coalesce(m.first_name, k.first_name) as first, coalesce(m.last_name, k.last_name) as last from gn_kids x join gn_kids k on k.id = coalesce(x.joined_to, x.id) left join members m on m.id = k.member_id where x.id = $1`
        : `select k.id::text as kid_id, m.id::text as member_id, m.first_name as first, m.last_name as last from members m left join gn_kids k on k.member_id = m.id where m.id = $1`, [kidId ?? memberId])).rows[0];
    return { ...row, first: found.first, last: found.last || row.last || '-', kidId: found.kid_id ?? null, memberId: found.member_id ?? null };
  }));
}

function readSpecial(value: unknown, child: OrderChild): Special | null {
  if (value == null) return null;
  if (!isObject(value)) throw new CampRefusal(400, 'bad_price', 'Check the special price.', { ref: child.ref });
  const reason = readText(value.reason, 200, 'The reason') ?? '', percentOff = value.percentOff ?? null, cents = value.cents ?? null;
  if ((percentOff == null) === (cents == null)) throw new CampRefusal(400, 'bad_price', 'Choose a percent or an amount for the special price.', { ref: child.ref });
  if (percentOff != null && (typeof percentOff !== 'number' || !Number.isInteger(percentOff) || percentOff < 1 || percentOff > 90)) throw new CampRefusal(400, 'bad_percent', 'A special price is from 1% to 90% off.', { ref: child.ref });
  if (cents != null && (typeof cents !== 'number' || !Number.isInteger(cents) || cents < LOWEST_CENTS || cents > HIGHEST_CENTS)) throw new CampRefusal(400, 'bad_price', 'A special price is from $1 to $5,000 for each date.', { ref: child.ref });
  if (reason.length < 3) throw new CampRefusal(400, 'reason_required', `Write why ${child.first || 'this child'} has a special price.`, { ref: child.ref });
  return { percentOff: percentOff as number | null, cents: cents as number | null, reason };
}

/** The desk may honor an early price, also one that has ended. Anything else is for a manager. */
async function assertMaySpecial(ctx: Ctx, locationId: GnLocation, children: OrderChild[]): Promise<void> {
  if (isManager(ctx.actor) || !children.some(child => child.special)) return;
  const book = await loadPrices(ctx.pool), kinds = new Map((await findSessions(ctx.pool, 's.id = any($1::uuid[])', [children.flatMap(child => child.sessionIds)])).map(session => [session.id, session.kind]));
  for (const child of children.filter(one => one.special)) {
    const percent = child.special!.percentOff;
    const honored = percent != null && child.sessionIds.every(id => !kinds.has(id) || book.steps(locationId, kinds.get(id)!).some(step => step.percentOff === percent));
    if (!honored) throw new CampRefusal(403, 'forbidden', 'Only an owner or a manager can give this price. The desk can give an early price that a family asked for in time.', { ref: child.ref });
  }
}

async function readCart(ctx: Ctx, complete: boolean): Promise<{ locationId: GnLocation; children: OrderChild[] }> {
  const { body, today } = ctx, locationId = place(ctx, body.locationId);
  needPaid(ctx.actor, locationId);
  refuseCards({ ...body, opaqueData: undefined });
  const typed = await onFile(ctx, body.children), children = readChildren(typed, today, { complete, desk: true });
  for (const [index, child] of children.entries()) {
    const row = (typed as Record<string, unknown>[])[index];
    child.kidId = row.kidId ? String(row.kidId) : null;
    child.memberId = row.memberId ? String(row.memberId) : null;
    child.special = readSpecial(row.special, child);
    if (complete) child.care = readCare(row.care, child, { mustAnswer: false });
  }
  await assertMaySpecial(ctx, locationId, children);
  return { locationId, children };
}

export function deskQuote(ctx: Ctx): Promise<Answer> {
  needDesk(ctx.actor, 'book for a family');
  return campAnswers(async () => {
    const { pool, body, today } = ctx, { locationId, children } = await readCart(ctx, false), buyer = isObject(body.buyer) ? body.buyer : null;
    return { status: 200, body: { ...await quoteCamp(pool, { locationId, children, today, channel: 'desk', may: deskMay(today), buyer: buyer ? { email: tidy(buyer.email).toLowerCase(), phone: tidy(buyer.phone) } : null }) } };
  });
}

/** What the page needs after it: the payment, and the child on the list. */
async function deskAnswer(ctx: Ctx, order: CampOrder): Promise<Answer> {
  const answer = await campAnswer(ctx.pool, order, ctx.deps);
  return { status: answer.status, body: { ...answer.body, orderId: order.id } };
}

export function deskBook(ctx: Ctx): Promise<Answer> {
  const { pool, actor, body, env, deps, today } = ctx;
  needDesk(actor, 'book for a family');
  assertSwitch(actor, 'pos');
  return campAnswers(async () => {
    const claimKey = campClaimKey(body.key), { locationId, children } = await readCart(ctx, true), buyer = readBuyer(body.buyer);
    const known = async (order: CampOrder): Promise<Answer> => {
      if (!(await isSamePress(pool, order, { channel: 'desk', locationId, email: buyer.email, children }))) throw new CampRefusal(409, 'key_in_use', 'Refresh the page and start again.');
      return deskAnswer(ctx, order);
    };
    const earlier = await readCampOrder(pool, claimKey);
    if (earlier) return known(earlier);
    if (body.agreed !== true) throw new CampRefusal(400, 'must_agree', 'Tell the family when they get money back, and check the box.');
    return samePress(pool, claimKey, known, async () => {
      const opaqueData = readOpaqueData({ opaqueData: body.opaqueData });
      if (!(await partyCardForm(pool, env, locationId, deps.fetch)).ready) throw new CampRefusal(409, 'no_card_account', 'Cards cannot be taken for this location right now.');
      const answer = await chargeCamp(pool, env, deps, { claimKey, locationId, channel: 'desk', buyer, children, waiver: null, today, expectedTotalCents: body.expectedTotalCents, opaqueData, recordedBy: actor.email, may: deskMay(today) });
      return { status: answer.status, body: { ...answer.body, orderId: (await loadCampOrder(pool, 'claim_key', claimKey))?.id ?? null } };
    });
  });
}

export async function deskCard(ctx: Ctx): Promise<Answer> {
  const locationId = place(ctx, ctx.search.get('locationId'));
  needDesk(ctx.actor, 'take a card');
  needPaid(ctx.actor, locationId);
  assertSwitch(ctx.actor, 'pos');
  return { status: 200, body: { ...await partyCardForm(ctx.pool, ctx.env, locationId, ctx.deps.fetch) } };
}

export function deskOrder(ctx: Ctx, key: string): Promise<Answer> {
  needDesk(ctx.actor, 'see a payment');
  return campAnswers(async () => {
    const order = await readCampOrder(ctx.pool, campClaimKey(key));
    if (!order || !canSeeLocation(ctx.actor, order.locationId)) throw new CampRefusal(404, 'not_found', `There is no such payment. ${NOTHING}`);
    needPaid(ctx.actor, order.locationId);
    return deskAnswer(ctx, order);
  });
}

// ---------------------------------------------------------------------------
// A child without a spot, and a family that asked to move.
// ---------------------------------------------------------------------------

export async function giveDate(ctx: Ctx, orderId: string): Promise<Answer> {
  const { pool, actor, body, today } = ctx;
  const order = isUuid(orderId) ? await loadCampOrder(pool, 'id', orderId) : null;
  if (!order) throw notFound();
  needCamps(ctx, order.locationId);
  needDesk(actor, 'give a child a spot');
  needPaid(actor, order.locationId);
  const target = await mySession(ctx, String(body.sessionId ?? '')), itemId = String(body.itemId ?? '');
  if (target.locationId !== order.locationId) throw refuse(409, 'other_location', 'Choose a date at the same location. Each location has its own bank account. Nothing was changed.');
  const made = await withTx(pool, async client => {
    await loadCampOrder(client, 'id', orderId, true);
    const item = isUuid(itemId) ? (await client.query(`select i.*, i.session_id::text as session_id, c.kid_id::text as kid_id, c.first_name from gn_order_items i join gn_order_kids c on c.id = i.order_kid_id where i.id = $1 and i.order_id = $2`, [itemId, orderId])).rows[0] : null;
    if (!item) throw notFound();
    const sessions = await lockSessions(client, [target.id, item.session_id]), to = sessions.get(target.id)!, bought = sessions.get(item.session_id)!;
    if (!item.needs_place) throw refuse(409, 'has_place', 'This child does not need a spot any more. Nothing was changed.');
    if (to.kind !== bought.kind) throw refuse(409, 'other_program', 'Choose a date of the same program. Nothing was changed.');
    assertLive(to, today);
    const kid = (await lockLiveKid(client, item.kid_id))!;
    await assertStillPaid(client, itemId);
    if ((await client.query(`select 1 from gn_spots where session_id = $1 and kid_id = $2 and status = 'on'`, [to.id, kid.id])).rowCount) throw refuse(409, 'already_on', `${item.first_name} is already on that date. Nothing was changed.`);
    if (to.taken >= to.spots) throw new GnRefusal(409, 'full', `All ${to.spots} spots are taken. Nothing was changed.`, withSession(actor, to.id, today));
    const difference = to.id === bought.id ? null : await moveDifference(client, item, to);
    const spotId = await giveSpot(client, { session: to, kid, item, by: actor.email, more: { difference: difference?.cents ?? null } });
    await client.query(`update gn_order_items set needs_place = false, needs_place_why = null where id = $1`, [itemId]);
    await closePaymentTask(client as never, `camp-paid-no-place:${itemId}`);
    await audit(client, { by: actor.email, action: 'gn_spot_given', entity: 'gn_spot', id: spotId, locationId: order.locationId, text: `Gave a child who was paid for a spot on ${placeWords(to)}.${difference ? ` ${difference.words}` : ''}`, more: { orderId, itemId, sessionId: to.id, differenceCents: difference?.cents ?? 0 } });
    return { spotId, difference };
  });
  return { status: 200, body: { ...made, difference: await withGiveBack(pool, ctx.env, actor, made.difference), session: await sessionView(pool, actor, target.id, today), attention: await attention(ctx, order.locationId) } };
}

/** The family was called, and nobody moves. A move that is made closes the question by itself. */
export async function moveAnswered(ctx: Ctx, itemId: string): Promise<Answer> {
  const { pool, actor, body } = ctx;
  const item = isUuid(itemId) ? (await pool.query(`select o.id::text as order_id, o.location_id from gn_order_items i join gn_orders o on o.id = i.order_id where i.id = $1`, [itemId])).rows[0] : null;
  if (!item) throw notFound();
  needCamps(ctx, item.location_id);
  needDesk(actor, 'answer a family');
  needPaid(actor, item.location_id);
  refuseCards(body);
  const note = readText(body.note, 200, 'The note');
  await withTx(pool, async (client: Sql) => {
    // The family may have asked for something else since this window was opened. Nobody read that yet.
    const now = (await client.query(`select move_asked_at from gn_order_items where id = $1 for update`, [itemId])).rows[0]?.move_asked_at;
    if (typeof body.askedAt === 'string' && now && new Date(now).toISOString() !== body.askedAt) throw refuse(409, 'changed', 'The family wrote something else about moving meanwhile. Nothing was changed. Look again.');
    const done = await client.query(`update gn_order_items set move_asked_at = null, move_asked_session = null, move_asked_note = null where id = $1 and move_asked_at is not null`, [itemId]);
    if (!done.rowCount) return;
    const spot = (await client.query(`select id::text as id from gn_spots where order_item_id = $1 and status = 'on'`, [itemId])).rows[0];
    await audit(client, { by: actor.email, action: 'gn_move_answered', entity: 'gn_spot', id: spot?.id ?? null, locationId: item.location_id, text: `Answered the family about moving.${note ? ` ${note}` : ''}`, more: { itemId } });
  });
  return { status: 200, body: { attention: await attention(ctx, item.location_id) } };
}
