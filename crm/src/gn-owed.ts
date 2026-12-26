/**
 * What is still owed on each line of a camp payment, and which line a refund comes off.
 *
 * Every child on every date is one line. Money goes back only for a child who was taken off, up to
 * what was owed when that was pressed, or for a child who was paid for and never had a spot. So a
 * week that a child still comes to never pays for another one. Only a payment nobody touched can go
 * back whole without naming a child: then the lists ask whether the children still come. When one of
 * the children is off the list already and another one comes, that has to say it is for everybody: a
 * page from before this rule fills in the whole amount and names nobody. Once a part went back, the
 * rest is the money of the children who are left, and goes only when they are off the list too.
 *
 * A child who was taken off too late is owed nothing. An owner or a manager can still give the money
 * of that child back, by choosing the child and saying so (`anyway`).
 *
 * A child who still comes can get a part back too: a cheaper week after a move, or the early price
 * given later. An owner or a manager chooses the child and says that the child keeps the spot
 * (`keepsSpot`). It is always less than what is left, so the spot stays paid for, and nobody is asked
 * afterwards whether the child still comes. `keptFor` says which of the two it is, because an early
 * price goes along to the next date and a price difference does not.
 *
 * A child with a free credit for the date gets no money for it: never both. An owner or a manager ends
 * the credit first (gn-credits.ts).
 *
 * The page sends what had gone back when its window opened (`wentBackCents`). When that is another
 * number now, somebody else gave money back meanwhile, and nothing is sent until the person looked
 * again. Two managers with the same window open would give the same money twice otherwise.
 */
import type { Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { audit, isManager } from './gn-access.ts';
import { spotPayments } from './gn-places.ts';
import { placeWords } from './gn-prices.ts';
import type { Sql } from './query.ts';

type Db = Pick<Sql, 'query'>;
export type CampLine = { lineNo: number; child: string; last: string; itemId: string; sessionId: string; state: 'on' | 'off' | 'no_place'; owedCents: number;
  /** The spot the child is on now. */ spotId: string | null;
  /** A free credit for this date instead of money. */ credit: 'open' | 'used' | null };
type Paid = { totalCents: number; lines: Array<{ lineNo: number; refId: string | null; amountCents: number; taxCents: number; feeCents: number }> };

/** The lines as they are now. `left` is what has not gone back of a line. Read it under the payment's lock. */
export async function campLines(db: Db, paid: Paid, left: (lineNo: number) => number): Promise<CampLine[]> {
  const rows = (await db.query(
    `select i.id::text as id, c.first_name, c.last_name, on_now.session_id is not null as comes, coalesce(on_now.session_id, gone.session_id, i.session_id)::text as session_id,
            gone.id is not null as was_on, coalesce(gone.refund_due_cents, 0) as due, on_now.id::text as spot_id, cr.id is not null as has_credit, cr.used_spot_id is not null as credit_used
       from gn_order_items i join gn_order_kids c on c.id = i.order_kid_id
       left join lateral (select p.id, p.session_id from gn_spots p where p.order_item_id = i.id and p.status = 'on') on_now on true
       left join lateral (select g.id, g.used_spot_id from gn_credits g where g.order_item_id = i.id and g.ended_at is null) cr on true
       left join lateral (select p.id, p.session_id, p.refund_due_cents from gn_spots p where p.order_item_id = i.id and p.status = 'off' order by p.off_at desc, p.id limit 1) gone on true
      where i.id::text = any($1::text[])`, [paid.lines.map(line => line.refId).filter(Boolean)])).rows;
  return paid.lines.flatMap(line => {
    const row = rows.find(one => one.id === line.refId);
    if (!row) return [];
    const state = row.comes ? 'on' as const : row.was_on ? 'off' as const : 'no_place' as const, rest = Math.max(0, left(line.lineNo));
    return [{ lineNo: line.lineNo, itemId: String(row.id), child: String(row.first_name), last: String(row.last_name), sessionId: String(row.session_id), spotId: row.spot_id ?? null, credit: row.has_credit ? row.credit_used ? 'used' as const : 'open' as const : null, state, owedCents: state === 'on' ? 0 : state === 'off' ? Math.min(Number(row.due), rest) : rest }];
  });
}

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const no = (code: string, message: string) => new CrmError(409, code, `${message} Nothing was sent.`);

/** Who the money is for, as the refund window says it. */
export type CampAsk = {
  itemId: string | null;
  /** The whole payment, chosen as that, also for the children who still come. */
  everybody: boolean;
  /** More than is owed for this child, who is off the list. */
  anyway: boolean;
  /** A part of what was paid for this child, who stays on the list. */
  keepsSpot: boolean;
  /** Why the child keeps the spot and gets a part back: a cheaper date after a move, or a lower price. */
  keptFor: KeptFor | null;
  /** What had gone back when the window opened: for this child, or for the whole payment when no child is chosen. */
  wentBackCents: number | null;
};
export type KeptFor = 'difference' | 'price';
export const readCampAsk = (body: Record<string, unknown>): CampAsk => ({ itemId: body.itemId == null || body.itemId === '' ? null : String(body.itemId), everybody: body.everybody === true, anyway: body.anyway === true, keepsSpot: body.keepsSpot === true,
  keptFor: body.keptFor === 'difference' || body.keptFor === 'price' ? body.keptFor : null, wentBackCents: seenBack(body) });
/** What the page read when its window opened. Null for a page from before this was sent. */
export const seenBack = (body: Record<string, unknown>): number | null => (typeof body.wentBackCents === 'number' && Number.isInteger(body.wentBackCents) ? body.wentBackCents : null);
/** Under the lock of the payment: what went back is still what the person saw. */
export function assertSeen(seen: number | null, back: number): void {
  if (seen === null || seen === back) return;
  throw no('changed', back > seen ? `${dollars(back - seen)} went back meanwhile. Look again.` : 'What went back changed meanwhile. Look again.');
}
/** Money that went back at the bank. Nobody chose anything. */
export const OUTSIDE: CampAsk = { itemId: null, everybody: true, anyway: false, keepsSpot: false, keptFor: null, wentBackCents: null };

/**
 * The lines one refund comes off, or a refusal. `itemId`: the child and date staff pressed Refund
 * on. Without it, an amount that is exactly owed on one line, or on all of them, finds its own. Null
 * is every line: the whole of a payment nobody touched, or all that is left when nobody of it comes.
 */
export async function campRefundLines(db: Db, paid: Paid, left: (lineNo: number) => number, refundCents: number, ask: CampAsk, actor: Actor | null): Promise<number[] | null> {
  const { itemId } = ask;
  const paidOn = (lineNo: number) => paid.lines.filter(line => line.lineNo === lineNo).reduce((sum, line) => sum + line.amountCents + line.taxCents + line.feeCents, 0);
  const lines = await campLines(db, paid, left), rest = paid.lines.reduce((sum, line) => sum + Math.max(0, left(line.lineNo)), 0);
  if (itemId !== null) {
    const line = lines.find(one => one.itemId === itemId);
    if (!line) throw no('not_this_payment', 'This child is not in this payment. Refresh the page and look again.');
    const still = Math.max(0, left(line.lineNo));
    assertSeen(ask.wentBackCents, paidOn(line.lineNo) - left(line.lineNo));
    if ((ask.keepsSpot || ask.anyway) && ask.wentBackCents === null) throw no('changed', 'This page is from before. Reload it and look again.');
    assertNoCredit(line);
    if (!still) throw no('already_back', 'This was already given back.');
    if (ask.keepsSpot) {
      if (line.state !== 'on') throw no('changed', `${line.child} is off the list for this date now. Reload this page and look again.`);
      if (refundCents >= still) throw no('take_off_first', `${dollars(still)} is all that is left for ${line.child} on this date. Give back less, and the child keeps the spot. To give back all of it, take the child off the list first.`);
      onlyManager(actor, 'Only an owner or a manager can give money back while the child still comes.');
      const open = await openDifference(db, line.spotId);
      if (ask.keptFor === 'difference' && refundCents > open) throw no('changed', open ? `Only ${dollars(open)} of the price difference is left to give back. Look again.` : 'The price difference was given back already. Look again.');
      return [line.lineNo];
    }
    if (line.state === 'on') throw no('still_on_list', `${line.child} is on the list for this date. ${KEEPS} To give back all of it, take the child off the list first.`);
    if (refundCents > still) throw no('refund_exceeds_original', `Only ${dollars(line.owedCents || still)} is ${line.owedCents ? 'owed' : 'left'} for ${line.child} on this date.`);
    if (refundCents <= line.owedCents) return [line.lineNo];
    if (!ask.anyway) throw line.owedCents ? no('refund_exceeds_original', `Only ${dollars(line.owedCents)} is owed for ${line.child} on this date.`) : no('nothing_owed', `By the rule nothing goes back for ${line.child} on this date. ${ANYWAY}`);
    onlyManager(actor);
    return [line.lineNo];
  }
  if (ask !== OUTSIDE) assertSeen(ask.wentBackCents, paid.totalCents - rest);
  const owed = lines.filter(line => line.owedCents > 0);
  const same = owed.find(line => line.owedCents === refundCents);
  if (same) return [same.lineNo];
  const coming = lines.filter(line => line.state === 'on' && left(line.lineNo) > 0), away = lines.filter(line => line.state !== 'on' && left(line.lineNo) > 0);
  if (refundCents === rest && coming.length && away.length && !ask.everybody) {
    throw no('which_child', `${away[0].child} is off the list for ${await dateOf(db, away[0])}, and this payment is also for ${await whoComes(db, coming)}, still on the list. Reload this page and choose the child.`);
  }
  if (refundCents === rest && (rest === paid.totalCents || !coming.length)) {
    if (ask !== OUTSIDE) for (const line of away) assertNoCredit(line);
    if (away.some(line => line.owedCents < left(line.lineNo))) onlyManager(actor);
    return null;
  }
  if (owed.length && owed.reduce((sum, line) => sum + line.owedCents, 0) === refundCents && owed.every(line => line.owedCents === left(line.lineNo))) return owed.map(line => line.lineNo);
  if (owed.length === 1 && refundCents < owed[0].owedCents) return [owed[0].lineNo];
  if (owed.length === 1) throw no('refund_exceeds_original', `Only ${dollars(owed[0].owedCents)} is owed, for ${owed[0].child}. For another child, reload this page, press Refund, and choose the child.`);
  if (owed.length) throw no('which_child', 'Which child is this for? Open the Camps page and press Refund on that child, so the money comes off the right date.');
  // Off the list already, and too late: taking the child off again is not possible, so that is not the advice.
  if (away.length && ask !== OUTSIDE) assertNoCredit(away[0]);
  if (away.length) throw no('nothing_owed', `${away[0].child} is off the list for ${await dateOf(db, away[0])} already. By the rule nothing goes back. ${ANYWAY}`);
  if (rest < paid.totalCents && coming.length) throw no('take_off_first', `${dollars(paid.totalCents - rest)} of this payment went back already. What is left is for ${await whoComes(db, coming)}, still on the list. ${KEEPS} To give back all of it, take the child off the list first.`);
  throw no('take_off_first', `This payment is for camp dates, so it has to be clear for which child a part of it is. ${KEEPS} To give back all that was paid for a child, take the child off the list first.`);
}

/** What of a cheaper date after a move nobody gave back yet. */
const openDifference = async (db: Db, spotId: string | null | undefined): Promise<number> => (spotId ? (await spotPayments(db, [spotId], new Date())).get(spotId)?.difference?.openCents ?? 0 : 0);
/** Which of the two a part is, when the page did not say: the open difference while it fits in there, and a lower price otherwise. Ask it under the lock, before the refund is saved. */
export async function keptForOf(db: Db, ask: CampAsk, refundCents: number): Promise<KeptFor> {
  if (ask.keptFor) return ask.keptFor;
  const spot = (await db.query(`select id::text as id from gn_spots where order_item_id::text = $1 and status = 'on'`, [ask.itemId])).rows[0];
  return refundCents <= await openDifference(db, spot?.id) ? 'difference' : 'price';
}
function assertNoCredit(line: CampLine): void {
  if (line.credit) throw no('has_credit', line.credit === 'used' ? `${line.child} got a free credit for this date instead of money, and it is used on another date.` : `${line.child} has a free credit for this date instead of money. An owner or a manager can give the money instead: open the Camps page, and look under Free credits.`);
}

const onlyManager = (actor: Actor | null, words = 'Only an owner or a manager can give back more than the rule says.') => { if (!actor || !isManager(actor)) throw new CrmError(403, 'forbidden', `${words} Nothing was sent.`); };
const KEEPS = 'An owner or a manager can give back a part, such as a price difference, and the child keeps the spot: reload this page, press Refund, and choose the child.';
const ANYWAY = 'An owner or a manager can still give it back: reload this page, press Refund, and choose the child.';
const dateOf = async (db: Db, line: CampLine) => (await namesOf(db, [line])).get(line.sessionId)?.words ?? 'this date';

async function namesOf(db: Db, lines: CampLine[]): Promise<Map<string, { name: string; words: string }>> {
  const rows = (await db.query(
    `select s.id::text as id, s.name, min(d.on_day)::text as first_day, max(d.on_day)::text as last_day from gn_sessions s join gn_session_days d on d.session_id = s.id where s.id = any($1::uuid[]) group by s.id`, [[...new Set(lines.map(line => line.sessionId))]])).rows;
  return new Map(rows.map(row => [String(row.id), { name: String(row.name), words: placeWords({ name: String(row.name), from: String(row.first_day), to: String(row.last_day) }) }]));
}
async function whoComes(db: Db, lines: CampLine[]): Promise<string> {
  const dates = await namesOf(db, lines), who = lines.slice(0, 3).map(line => `${line.child} on ${dates.get(line.sessionId)?.words ?? 'a date'}`);
  return `${who.join(' and ')}${lines.length > who.length ? ` and ${lines.length - who.length} more` : ''}`;
}

/** One child on one date of a payment, for the refund window of Billing. */
export type CampPart = { itemId: string; child: string; name: string; date: string; state: CampLine['state']; paidCents: number; wentBackCents: number; leftCents: number; owedCents: number;
  /** What this login may give back for the child, who is off the list. More than is owed only for an owner or a manager, and the page sends `anyway`. */
  mayGiveCents: number;
  /** The most this login may give back while the child stays on the list, less than what is left. The page sends `keepsSpot`. */
  mayKeepCents: number;
  /** A free credit instead of money: nothing can go back while it is there. */
  credit: 'open' | 'used' | null;
  /** What of a cheaper date after a move is not given back yet. The page asks whether a part is for that or for a lower price. */
  openDifferenceCents: number };
export async function campParts(db: Db, paid: Paid, cents: (lineNo: number) => { paid: number; back: number }, actor: Actor | null): Promise<CampPart[]> {
  const lines = await campLines(db, paid, lineNo => cents(lineNo).paid - cents(lineNo).back), dates = await namesOf(db, lines);
  const open = new Map<string, number>();
  for (const line of lines) if (line.spotId && actor && isManager(actor)) open.set(line.itemId, await openDifference(db, line.spotId));
  return lines.map(line => {
    const { paid: paidCents, back } = cents(line.lineNo), date = dates.get(line.sessionId), leftCents = Math.max(0, paidCents - back);
    return { itemId: line.itemId, child: `${line.child} ${line.last}`.trim(), name: date?.name ?? '', date: date?.words ?? '', state: line.state, paidCents, wentBackCents: back, leftCents, owedCents: line.owedCents, credit: line.credit, openDifferenceCents: open.get(line.itemId) ?? 0, mayGiveCents: line.state === 'on' || line.credit ? 0 : actor && isManager(actor) ? leftCents : line.owedCents,
      mayKeepCents: line.state === 'on' && actor && isManager(actor) ? Math.max(0, leftCents - 1) : 0 };
  });
}

/** In the list of changes of the date the child is on: a part went back, and why. */
export async function noteKeptSpot(client: Sql, kept: { itemId: string; cents: number; reason: string; by: string }): Promise<void> {
  const spot = (await client.query(`select p.id::text as id, s.location_id from gn_spots p join gn_sessions s on s.id = p.session_id where p.order_item_id::text = $1 order by (p.status = 'on') desc, p.off_at desc nulls last limit 1`, [kept.itemId])).rows[0];
  if (spot) await audit(client, { by: kept.by, action: 'gn_part_given_back', entity: 'gn_spot', id: String(spot.id), locationId: String(spot.location_id), text: `${dollars(kept.cents)} was given back, and the child keeps the spot: ${kept.reason}`, more: { itemId: kept.itemId, cents: kept.cents } });
}
