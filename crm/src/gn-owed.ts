/**
 * What is still owed on each line of a camp payment, and which line a refund comes off.
 *
 * Every child on every date is one line. Money goes back only for a child who was taken off, up to
 * what was owed when that was pressed, or for a child who was paid for and never had a spot. So a
 * week that a child still comes to never pays for another one. Only a payment nobody touched can go
 * back whole without naming a child: then the lists ask whether the children still come. Once a part
 * went back, the rest is the money of the children who are left, and goes only when they are off the
 * list too.
 */
import { CrmError } from './errors.ts';
import { placeWords } from './gn-prices.ts';
import type { Sql } from './query.ts';

type Db = Pick<Sql, 'query'>;
export type CampLine = { lineNo: number; child: string; last: string; itemId: string; sessionId: string; state: 'on' | 'off' | 'no_place'; owedCents: number };
type Paid = { totalCents: number; lines: Array<{ lineNo: number; refId: string | null }> };

/** The lines as they are now. `left` is what has not gone back of a line. Read it under the payment's lock. */
export async function campLines(db: Db, paid: Paid, left: (lineNo: number) => number): Promise<CampLine[]> {
  const rows = (await db.query(
    `select i.id::text as id, c.first_name, c.last_name, on_now.session_id is not null as comes, coalesce(on_now.session_id, gone.session_id, i.session_id)::text as session_id,
            gone.id is not null as was_on, coalesce(gone.refund_due_cents, 0) as due
       from gn_order_items i join gn_order_kids c on c.id = i.order_kid_id
       left join lateral (select p.session_id from gn_spots p where p.order_item_id = i.id and p.status = 'on') on_now on true
       left join lateral (select p.id, p.session_id, p.refund_due_cents from gn_spots p where p.order_item_id = i.id and p.status = 'off' order by p.off_at desc, p.id limit 1) gone on true
      where i.id::text = any($1::text[])`, [paid.lines.map(line => line.refId).filter(Boolean)])).rows;
  return paid.lines.flatMap(line => {
    const row = rows.find(one => one.id === line.refId);
    if (!row) return [];
    const state = row.comes ? 'on' as const : row.was_on ? 'off' as const : 'no_place' as const, rest = Math.max(0, left(line.lineNo));
    return [{ lineNo: line.lineNo, itemId: String(row.id), child: String(row.first_name), last: String(row.last_name), sessionId: String(row.session_id), state, owedCents: state === 'on' ? 0 : state === 'off' ? Math.min(Number(row.due), rest) : rest }];
  });
}

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const no = (code: string, message: string) => new CrmError(409, code, `${message} Nothing was sent.`);

/**
 * The lines one refund comes off, or a refusal. `itemId`: the child and date staff pressed Refund
 * on. Without it, an amount that is exactly owed on one line, or on all of them, finds its own. Null
 * is every line: the whole of a payment nobody touched, or all that is left when nobody of it comes.
 */
export async function campRefundLines(db: Db, paid: Paid, left: (lineNo: number) => number, refundCents: number, itemId: string | null): Promise<number[] | null> {
  const lines = await campLines(db, paid, left), rest = paid.lines.reduce((sum, line) => sum + Math.max(0, left(line.lineNo)), 0);
  if (itemId !== null) {
    const line = lines.find(one => one.itemId === itemId);
    if (!line) throw no('not_this_payment', 'This child is not in this payment. Refresh the page and look again.');
    if (line.state === 'on') throw no('still_on_list', `${line.child} is on the list for this date. Take the child off the list first.`);
    if (!line.owedCents) throw no('already_back', left(line.lineNo) > 0 ? `Nothing is owed for ${line.child} on this date.` : 'This was already given back.');
    if (refundCents > line.owedCents) throw no('refund_exceeds_original', `Only ${dollars(line.owedCents)} is owed for ${line.child} on this date.`);
    return [line.lineNo];
  }
  const owed = lines.filter(line => line.owedCents > 0);
  const same = owed.find(line => line.owedCents === refundCents);
  if (same) return [same.lineNo];
  const coming = lines.filter(line => line.state === 'on' && left(line.lineNo) > 0);
  if (refundCents === rest && (rest === paid.totalCents || !coming.length)) return null;
  if (owed.length && owed.reduce((sum, line) => sum + line.owedCents, 0) === refundCents && owed.every(line => line.owedCents === left(line.lineNo))) return owed.map(line => line.lineNo);
  if (owed.length === 1 && refundCents < owed[0].owedCents) return [owed[0].lineNo];
  if (owed.length === 1) throw no('refund_exceeds_original', `Only ${dollars(owed[0].owedCents)} is owed, for ${owed[0].child}. To give back more, take another child off the list first.`);
  if (owed.length) throw no('which_child', 'Which child is this for? Open the Camps page and press Refund on that child, so the money comes off the right date.');
  if (rest < paid.totalCents && coming.length) throw no('take_off_first', `${dollars(paid.totalCents - rest)} of this payment went back already. What is left is for ${await whoComes(db, coming)}, still on the list. Take the child off the list first, then press Refund on the Camps page.`);
  throw no('take_off_first', 'This payment is for camp dates. Part of it can go back only for a child who is off the list. Take the child off the list first, then press Refund on the Camps page.');
}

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
export type CampPart = { itemId: string; child: string; name: string; date: string; state: CampLine['state']; paidCents: number; wentBackCents: number; leftCents: number; owedCents: number };
export async function campParts(db: Db, paid: Paid, cents: (lineNo: number) => { paid: number; back: number }): Promise<CampPart[]> {
  const lines = await campLines(db, paid, lineNo => cents(lineNo).paid - cents(lineNo).back), dates = await namesOf(db, lines);
  return lines.map(line => {
    const { paid: paidCents, back } = cents(line.lineNo), date = dates.get(line.sessionId);
    return { itemId: line.itemId, child: `${line.child} ${line.last}`.trim(), name: date?.name ?? '', date: date?.words ?? '', state: line.state, paidCents, wentBackCents: back, leftCents: Math.max(0, paidCents - back), owedCents: line.owedCents };
  });
}
