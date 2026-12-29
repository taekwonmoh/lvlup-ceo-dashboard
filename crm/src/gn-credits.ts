/**
 * Free credits: one no-school day or Parent Night Out for a child who was taken off less than 24
 * hours before the start.
 *
 *   GET  /v1/goninja/credits            the credits nobody used yet, and the dates they are good for
 *   POST /v1/goninja/credits            an owner or a manager gives one for a child who was taken off
 *   POST /v1/goninja/credits/:id/use    put the child on another date with it
 *   POST /v1/goninja/credits/:id/end    an owner or a manager takes it back, or gives the money instead
 *
 * owedBack in gn-prices.ts says when a family gets one. A credit is good for the same child and the
 * same program, at either location, and has no last day. It pays for one spot, once. No card is
 * charged for that spot and there is no card fee. It is free again when the child is taken off in
 * time, or when we cancel. While a credit is there the card payment it came from is not refunded, and
 * after a refund there is no credit: both ask under the lock of the payment.
 * A credit is money. It is there only for a login with payments at the location it came from, and
 * is used only on a date where the login has them too.
 * Locks are always in this order: the date, the child, the credit, the spot, the payment.
 */
import {
  audit, GnRefusal, isManager, needDesk, needManager, needPaid, notFound, readText, refuse, refuseCards, seesPaid, type Answer, type Ctx, type Db,
} from './gn-access.ts';
import { lockLiveKid } from './gn-kids.ts';
import { assertStillPaid, refundAnswer } from './gn-places.ts';
import { PAID_ITEM } from './gn-paid.ts';
import { hasCredits } from './gn-prices.ts';
import { assertLive, findSessions, lockSessions, mySession, sessionView, withSession, type Session } from './gn-sessions.ts';
import { lockSpot, row, whereIsSpot } from './gn-spots.ts';
import { KIND_NAMES, ONE_CHILD_TWICE, placeWords, signUpWords, whenWords, type GnLocation, type Kind } from './gn-words.ts';
import { dollars, partyPlace } from './party-words.ts';
import { isUuid, withTx, type Sql } from './query.ts';

export type Credit = {
  id: string; kidId: string; memberId: string | null; child: string; kind: Kind; program: string; locationId: GnLocation; state: 'open' | 'used';
  /** The date it came from. */
  fromSpotId: string; fromSessionId: string; from: string; itemId: string | null; why: string; at: string; buyerName: string; buyerPhone: string;
  /** Money for the first date went back at the bank or in Authorize.net, so the credit cannot be used. */
  moneyBack: boolean;
  usedSpotId: string | null; words: string;
};

/** `where` is SQL from this folder about `c`, never something typed. Credits that ended are left out. */
export async function findCredits(db: Db, where: string, values: unknown[]): Promise<Credit[]> {
  const rows = (await db.query(
    `select c.id::text as id, c.kid_id::text as kid_id, k.member_id::text as member_id, c.kind, c.location_id, c.from_spot_id::text as from_spot_id, c.order_item_id::text as item_id, c.why, c.made_at, c.used_spot_id::text as used_spot_id,
            f.session_id::text as from_session, coalesce(m.first_name, k.first_name) || ' ' || coalesce(m.last_name, k.last_name) as child, coalesce(x.buyer_name, k.parent_name, '') as buyer_name, coalesce(x.buyer_phone, k.parent_phone, '') as buyer_phone,
            x.item_id is not null and (x.went_back - x.given_back > coalesce(f.kept_back_cents, 0) or x.went_back >= x.cents + x.fee_cents) as money_back
       from gn_credits c join gn_kids k on k.id = c.kid_id left join members m on m.id = k.member_id join gn_spots f on f.id = c.from_spot_id
       left join lateral (${PAID_ITEM} where i.id = c.order_item_id) x on true
      where c.ended_at is null and ${where} order by c.made_at, c.id limit 500`, values)).rows;
  const sessions = new Map((rows.length ? await findSessions(db, 's.id = any($1::uuid[])', [[...new Set(rows.map(row => row.from_session))]]) : []).map(session => [session.id, session]));
  return rows.map(one => {
    const kind = one.kind as Kind, was = sessions.get(one.from_session)!, from = placeWords(was);
    return {
      id: one.id, kidId: one.kid_id, memberId: one.member_id ?? null, child: String(one.child).trim(), kind, program: KIND_NAMES[kind], locationId: one.location_id, state: one.used_spot_id ? 'used' as const : 'open' as const,
      fromSpotId: one.from_spot_id, fromSessionId: String(one.from_session), from, itemId: one.item_id ?? null, why: one.why, at: new Date(one.made_at).toISOString(), buyerName: one.buyer_name, buyerPhone: one.buyer_phone, moneyBack: one.money_back === true,
      usedSpotId: one.used_spot_id ?? null, words: one.money_back ? `The money for ${from} went back, so this credit cannot be used.` : `One free ${KIND_NAMES[kind]} date, from ${whenWords(was)}.`,
    };
  });
}

/** A date a credit can pay for, as both pages show it. */
export const creditDate = (session: Session) => ({
  sessionId: session.id, locationId: session.locationId, school: partyPlace(session.locationId).school, kind: session.kind, name: session.name, date: placeWords(session), from: session.from, start: session.days[0]?.start ?? null, end: session.days[0]?.end ?? null,
  left: Math.max(0, session.spots - session.taken), words: signUpWords(session.taken, session.spots).words,
});

// ---------------------------------------------------------------------------
// Saving. Each of these runs in the caller's transaction, after the caller's locks.
// ---------------------------------------------------------------------------

/** One credit for a spot that was just taken off. For a card payment its lock is held, and nothing is on its way back. */
export async function makeCredit(client: Sql, made: { spotId: string; kidId: string; session: Session; itemId: string | null; why: string; by: string }): Promise<string> {
  const id = String((await client.query(
    `insert into gn_credits (kid_id, kind, location_id, from_spot_id, order_item_id, why, made_by) values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [made.kidId, made.session.kind, made.session.locationId, made.spotId, made.itemId, made.why, made.by])).rows[0].id);
  await audit(client, { by: made.by, action: 'gn_credit_made', entity: 'gn_credit', id, locationId: made.session.locationId, text: `A free credit for another ${KIND_NAMES[made.session.kind]} date, from ${placeWords(made.session)}: ${made.why}`, more: { spotId: made.spotId, kidId: made.kidId, itemId: made.itemId } });
  return id;
}

/** The child was taken off the date in time, or we canceled: the credit pays for another date again. */
export async function freeCredit(client: Sql, spot: { creditId: string; spotId: string; session: Session; by: string; why?: string }): Promise<void> {
  await client.query(`update gn_credits set used_spot_id = null, used_by = null, used_at = null where id = $1 and used_spot_id = $2`, [spot.creditId, spot.spotId]);
  await audit(client, { by: spot.by, action: 'gn_credit_back', entity: 'gn_credit', id: spot.creditId, locationId: spot.session.locationId, text: `The free credit is there again, after ${placeWords(spot.session)}${spot.why ? `: ${spot.why}` : '.'}`, more: { spotId: spot.spotId } });
}

export async function closeCredit(client: Sql, end: { creditId: string; locationId: string; why: string; by: string }): Promise<void> {
  await client.query(`update gn_credits set ended_at = clock_timestamp(), ended_by = $2, ended_why = $3 where id = $1 and ended_at is null`, [end.creditId, end.by, end.why]);
  await audit(client, { by: end.by, action: 'gn_credit_ended', entity: 'gn_credit', id: end.creditId, locationId: end.locationId, text: `The free credit ended: ${end.why}` });
}

const gone = () => refuse(409, 'changed', 'This free credit is not there any more. Nothing was changed. Look again.');
/**
 * Puts the child on `to` with the credit, once. The same press again answers with the same spot.
 * `refuseDate` says why this date cannot be booked, for the desk or for the website.
 */
export async function putOnWithCredit(client: Sql, use: { creditId: string; sessionId: string; by: string; how: string; refuseDate: (to: Session) => void }): Promise<{ spotId: string; to: Session; isNew: boolean }> {
  const seen = isUuid(use.creditId) ? (await client.query(`select kid_id from gn_credits where id = $1`, [use.creditId])).rows[0] : null;
  if (!seen) throw notFound();
  const to = (await lockSessions(client, [use.sessionId])).get(use.sessionId);
  if (!to) throw notFound();
  const kid = (await lockLiveKid(client, String(seen.kid_id)))!;
  const credit = (await client.query(`select *, id::text as id from gn_credits where id = $1 for update`, [use.creditId])).rows[0];
  if (credit.ended_at) throw gone();
  if (credit.used_spot_id) {
    const there = (await client.query(`select 1 from gn_spots where id = $1 and session_id = $2 and status = 'on'`, [credit.used_spot_id, to.id])).rowCount;
    if (there) return { spotId: String(credit.used_spot_id), to, isNew: false };
    throw refuse(409, 'used', 'This free credit was used already. Nothing was changed.');
  }
  if (to.kind !== credit.kind) throw refuse(409, 'other_program', `This credit is for ${KIND_NAMES[credit.kind as Kind]}. Nothing was changed.`);
  if (String((await client.query(`select session_id from gn_spots where id = $1`, [credit.from_spot_id])).rows[0].session_id) === to.id) throw refuse(409, 'same_date', 'This credit is from that same date. Put the child back on it instead, under Taken off the list. Nothing was changed.');
  use.refuseDate(to);
  if (credit.order_item_id) await assertStillPaid(client, String(credit.order_item_id), Number((await client.query(`select kept_back_cents from gn_spots where id = $1`, [credit.from_spot_id])).rows[0]?.kept_back_cents ?? 0));
  if ((await client.query(`select 1 from gn_spots where session_id = $1 and kid_id = $2 and status = 'on'`, [to.id, kid.id])).rowCount) throw refuse(409, 'already_on', `This child is on that date already. Nothing was changed.`);
  if (to.taken >= to.spots) throw refuse(409, 'full', `All ${to.spots} spots are taken. Nothing was changed.`);
  const spotId = String((await client.query(
    `insert into gn_spots (session_id, kid_id, arrives, paid_how, credit_id, created_by, updated_by, staff_changed_at)
     select $1, $2, f.arrives, 'credit', $3, $4, $4, clock_timestamp() from gn_spots f where f.id = $5 returning id`, [to.id, kid.id, credit.id, use.by, credit.from_spot_id])).rows[0].id);
  await client.query(`update gn_credits set used_spot_id = $2, used_by = $3, used_at = clock_timestamp() where id = $1`, [credit.id, spotId, use.by]);
  await audit(client, { by: use.by, action: 'gn_spot_credit', entity: 'gn_spot', id: spotId, locationId: to.locationId, text: `Booked ${placeWords(to)} with a free credit${use.how}. Nothing was charged.`, more: { creditId: credit.id, sessionId: to.id, kidId: String(kid.id) } });
  return { spotId, to, isNew: true };
}

// ---------------------------------------------------------------------------
// The staff pages.
// ---------------------------------------------------------------------------

async function creditList(ctx: Ctx): Promise<Record<string, unknown>> {
  const { pool, actor, sides, today } = ctx, places = sides.camps.filter(id => seesPaid(actor, id));
  const credits = await findCredits(pool, 'c.used_spot_id is null and c.location_id = any($1::text[])', [places]), kinds = [...new Set(credits.map(credit => credit.kind))];
  const dates = kinds.length ? (await findSessions(pool, `s.location_id = any($1::text[]) and s.kind = any($2::text[]) and s.status = 'on' and d.last_day::date >= $3::date`, [places, kinds, today])).filter(session => session.taken < session.spots) : [];
  return { today, credits, dates: dates.map(creditDate), may: { end: isManager(actor) } };
}
export async function credits(ctx: Ctx): Promise<Answer> {
  needDesk(ctx.actor, 'see this');
  return { status: 200, body: await creditList(ctx) };
}

/** A credit of a location of this login. */
async function myCredit(ctx: Ctx, id: string): Promise<{ locationId: string; fromSpotId: string }> {
  const found = isUuid(id) ? (await ctx.pool.query(`select location_id, from_spot_id::text as from_spot_id from gn_credits where id = $1`, [id])).rows[0] : null;
  if (!found || !ctx.sides.camps.includes(found.location_id)) throw notFound();
  return { locationId: String(found.location_id), fromSpotId: String(found.from_spot_id) };
}

export async function useCredit(ctx: Ctx, id: string): Promise<Answer> {
  const { pool, actor, body, today } = ctx, mine = await myCredit(ctx, id);
  needDesk(actor, 'use a free credit');
  needPaid(actor, mine.locationId);
  const target = await mySession(ctx, String(body.sessionId ?? ''));
  needPaid(actor, target.locationId);
  try {
    const made = await withTx(pool, client => putOnWithCredit(client, { creditId: id, sessionId: target.id, by: actor.email, how: '', refuseDate: to => assertLive(to, today) }));
    return { status: made.isNew ? 201 : 200, body: { row: await row(pool, actor, ctx, target.id, made.spotId), session: await sessionView(pool, actor, target.id, today), ...await creditList(ctx) } };
  } catch (err) {
    if (err instanceof Error && (err as { code?: string }).code === 'full') throw new GnRefusal(409, 'full', err.message, withSession(actor, target.id, today));
    throw err;
  }
}

/** For a child who did not come, or was taken off after the start: only an owner or a manager gives a credit then. */
export async function giveCredit(ctx: Ctx): Promise<Answer> {
  const { pool, actor, body } = ctx, spotId = String(body.spotId ?? '');
  const sessionId = await whereIsSpot(ctx, spotId);
  needManager(actor, 'give a free credit');
  needPaid(actor, (await mySession(ctx, sessionId)).locationId);
  refuseCards(body);
  const reason = readText(body.reason, 200, 'The reason');
  if (!reason || reason.length < 3) throw refuse(400, 'reason_required', 'Write why. Nothing was saved.');
  await withTx(pool, async client => {
    const { session, spot, kid } = await lockSpot(ctx, client, sessionId, spotId, null, 'off');
    if (!hasCredits(session.kind)) throw refuse(409, 'other_program', session.kind === 'summer_week' ? 'Summer Camp has no credits. Move the child to another week. Nothing was changed.' : `${KIND_NAMES[session.kind]} has no credits. Nothing was changed.`);
    // One child stood on the list twice, and this line was closed. The child still has the spot, so nothing was lost.
    if (spot.off_reason === ONE_CHILD_TWICE) throw refuse(409, 'same_child_twice', 'This line was closed because the child was on the list twice. The child still has the spot, so there is no credit. Nothing was changed.');
    if (spot.credit_id) {
      // Booked with a free credit and taken off too late: that credit was used up. The same one is open again, never a second one.
      const credit = (await client.query(`select id::text as id, used_spot_id::text as used_spot_id, ended_at from gn_credits where id = $1 for update`, [spot.credit_id])).rows[0];
      if (credit.ended_at || credit.used_spot_id !== spotId) throw refuse(409, 'changed', 'This free credit is there again already, it is used on another date, or it ended. Nothing was changed.');
      await freeCredit(client, { creditId: credit.id, spotId, session, by: actor.email, why: reason });
      await client.query(`update gn_spots set updated_by = $2, updated_at = clock_timestamp() where id = $1`, [spotId, actor.email]);
      return;
    }
    if (!['card', 'gymdesk', 'other'].includes(spot.paid_how)) throw refuse(409, 'not_paid', 'Nobody paid for this date, so there is nothing to give a credit for. Nothing was changed.');
    if ((await client.query(`select 1 from gn_credits where from_spot_id = $1 and ended_at is null union all select 1 from gn_spots where moved_from = $1 or (order_item_id = $2 and status = 'on')`, [spotId, spot.order_item_id])).rowCount) throw refuse(409, 'changed', 'This child has a credit or a spot for it already. Nothing was changed.');
    if (spot.order_item_id) await assertStillPaid(client, String(spot.order_item_id), Number(spot.kept_back_cents ?? 0));
    if (Number(spot.refund_due_cents)) throw refuse(409, 'refund_owed', `${dollars(Number(spot.refund_due_cents))} is to be refunded for this date, so there is no credit too. Nothing was changed.`);
    await makeCredit(client, { spotId, kidId: String(kid.id), session, itemId: spot.order_item_id ?? null, why: reason, by: actor.email });
    await client.query(`update gn_spots set updated_by = $2, updated_at = clock_timestamp() where id = $1`, [spotId, actor.email]);
  });
  return { status: 201, body: await creditList(ctx) };
}

/** `money`: give what was paid back instead. It is written down as owed, and staff press the ordinary refund. */
export async function endCredit(ctx: Ctx, id: string): Promise<Answer> {
  const { pool, actor, body, env } = ctx, mine = await myCredit(ctx, id);
  needManager(actor, 'end a free credit');
  needPaid(actor, mine.locationId);
  refuseCards(body);
  const reason = readText(body.reason, 200, 'The reason'), money = body.money === true;
  if (!reason || reason.length < 3) throw refuse(400, 'reason_required', 'Write why. Nothing was saved.');
  await withTx(pool, async client => {
    const sessionId = String((await client.query(`select session_id from gn_spots where id = $1`, [mine.fromSpotId])).rows[0].session_id);
    await lockSessions(client, [sessionId]);
    await lockLiveKid(client, String((await client.query(`select kid_id from gn_credits where id = $1`, [id])).rows[0].kid_id));
    const credit = (await client.query(`select * from gn_credits where id = $1 for update`, [id])).rows[0];
    if (credit.ended_at) throw gone();
    // Used up on a date the child was taken off too late. Whoever comes with it is taken off first.
    const usedOn = credit.used_spot_id ? (await client.query(`select id::text as id, status, session_id::text as session_id from gn_spots where id = $1`, [credit.used_spot_id])).rows[0] : null;
    if (usedOn?.status === 'on') throw refuse(409, 'used', 'This free credit is used on another date. Take the child off that date first. Nothing was changed.');
    if (money && !credit.order_item_id) throw refuse(409, 'not_paid', 'This was not paid by card here, so give the money back where it was paid, and end the credit without that. Nothing was changed.');
    if (usedOn) await freeCredit(client, { creditId: id, spotId: usedOn.id, session: (await findSessions(client, 's.id = $1', [usedOn.session_id]))[0], by: actor.email, why: reason });
    if (money) {
      const from = (await client.query(`select * from gn_spots where id = $1 for update`, [mine.fromSpotId])).rows[0];
      await assertStillPaid(client, String(credit.order_item_id), Number(from.kept_back_cents ?? 0));
      await client.query(`update gn_spots set refund_due_cents = gn_item_left(order_item_id), updated_by = $2, updated_at = clock_timestamp() where id = $1`, [mine.fromSpotId, actor.email]);
    }
    await closeCredit(client, { creditId: id, locationId: mine.locationId, why: `${reason}${money ? ' The money is given back instead.' : ''}`, by: actor.email });
  });
  return { status: 200, body: { ...await creditList(ctx), refund: money ? await refundAnswer(pool, env, actor, mine.fromSpotId) : null } };
}
