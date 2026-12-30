/**
 * Who is "the third person of a family" in a tournament. The price itself is in tournament-rules.ts.
 *
 * The rule, in one sentence: somebody gets the family price when at least two other people of the same family
 * account hold a live sign-up for the same tournament at a price that is not the family price. (Two, for a
 * family price that starts with the third person: `family.from` minus one.)
 *
 *   same family      members.family_id, read here. A guest from another school has no family account.
 *   same tournament  the event they sign up for. For the second date of a package, that date's own list.
 *   live             on the roster (not canceled, not waiting), or held by an online payment nobody has an
 *                    answer to yet. A sign-up whose money all went back (refunded, returned, disputed) is not.
 *   not the family   somebody who has the family price is not counted again, so a family always has two
 *   price            sign-ups at the usual price for every one at the family price it gets.
 *
 * Several people in one payment are taken in the order they are named: the first two fill up the usual
 * prices, the third and later ones get the family price.
 *
 * It is decided once, when somebody signs up, and kept with that sign-up (`family.applied` in the rules saved
 * with it). Nothing here ever changes a sign-up that exists: when a brother or sister cancels or is refunded
 * later, nobody is billed again and nobody is credited. Only the next new sign-up is counted again.
 *
 * Every writer of a tournament's roster holds the lock on the event row, so two sign-ups at the same moment
 * are counted one after the other. The price a family was shown is checked again under that lock, right before
 * the card is charged: familyPricesHold().
 */
import { CrmError } from './errors.ts';
import type { Sql } from './query.ts';
import { tournamentMoney } from './tournament-money.ts';
import { familyPriced, type TournamentRules, type Who } from './tournament-rules.ts';

/** The family account of a student. Null for none. */
export async function familyOf(db: Sql, memberId: string): Promise<string | null> {
  const row = (await db.query(`select family_id::text as id from members where id = $1`, [memberId])).rows[0];
  return row?.id ? String(row.id) : null;
}

/**
 * How many other people of this family hold a live sign-up for this tournament at a price that is not the
 * family price. `not`: the students who are being signed up or changed right now, who are never counted.
 */
export async function familyOthers(db: Sql, eventId: string, familyId: string | null, not: string[]): Promise<number> {
  if (!familyId) return 0;
  const onRoster = (await db.query(
    `select r.member_id::text as member_id, coalesce(t.rules->'family'->>'applied', 'false') = 'true' as family,
            (case when t.pays = false and t.package_registration_id is not null then t.package_registration_id else r.id end)::text as money_row
       from event_registrations r join members m on m.id = r.member_id left join tournament_entries t on t.registration_id = r.id
      where r.event_id = $1 and r.status = 'registered' and m.family_id = $2 and not (r.member_id = any($3::uuid[]))`, [eventId, familyId, not])).rows;
  const money = await tournamentMoney(db, [...new Set(onRoster.map(row => String(row.money_row)))]);
  const people = new Map<string, boolean>();
  for (const row of onRoster) {
    // Paid, and all of it went back: not a live sign-up any more, also while the name is still on the list.
    if (money.get(String(row.money_row))?.back) continue;
    people.set(String(row.member_id), row.family === true);
  }
  const beingPaid = (await db.query(
    `select a->>'memberId' as member_id, coalesce(a->'entry'->'rules'->'family'->>'applied', 'false') = 'true' as family
       from event_orders o cross join lateral jsonb_array_elements(o.attendees) a join members m on m.id::text = a->>'memberId'
      where o.status = 'checking' and (o.event_id = $1 or (o.second_event_id = $1 and a->'entry'->>'package' = 'true'))
        and m.family_id = $2 and not (a->>'memberId' = any($3::text[]))`, [eventId, familyId, not])).rows;
  for (const row of beingPaid) if (!people.has(String(row.member_id))) people.set(String(row.member_id), row.family === true);
  return [...people.values()].filter(family => !family).length;
}

/**
 * Who of these people gets the family price, in the order they are named. `others`: familyOthers() for
 * everybody but them. Each one who pays the usual price counts for the next one.
 */
export function familyTurns(rules: Pick<TournamentRules, 'family'>, others: number, people: Who[]): boolean[] {
  if (!rules.family) return people.map(() => false);
  const needed = rules.family.from - 1;
  let usual = others;
  return people.map(who => {
    const family = who !== 'visiting' && usual >= needed;
    if (!family) usual += 1;
    return family;
  });
}

/** One student, asked alone. */
export async function hasFamilyPrice(db: Sql, rules: Pick<TournamentRules, 'family'>, eventId: string, memberId: string | null, who: Who): Promise<boolean> {
  if (!rules.family || !memberId || who === 'visiting') return false;
  return familyTurns(rules, await familyOthers(db, eventId, await familyOf(db, memberId), [memberId]), [who])[0];
}

type Held = { memberId: string | null; entry?: { who: Who; rules: TournamentRules; prepaid?: unknown } | null };

/**
 * Under the lock on the event, before a card is charged or a seat is saved: each person still gets the price
 * they were shown. A brother or sister who signed up, canceled, or was refunded a moment ago changes it. Then
 * nothing is charged and the family is shown the new price.
 */
export async function familyPricesHold(db: Sql, order: { eventId: string; familyId: string | null; attendees: Held[] }): Promise<void> {
  // Somebody who paid for a package before the CRM is on the roster already, and has no family price here.
  const people = order.attendees.filter(person => person.memberId && person.entry && !person.entry.prepaid);
  const rules = people.find(person => person.entry!.rules.family)?.entry!.rules;
  if (!rules) return;
  const others = await familyOthers(db, order.eventId, order.familyId, people.map(person => String(person.memberId)));
  const now = familyTurns(rules, others, people.map(person => person.entry!.who));
  if (people.some((person, index) => familyPriced(person.entry!.rules) !== now[index])) throw familyPriceMoved('Nothing was charged. Look at the new price and press Pay again.');
}

export const familyPriceMoved = (then: string) => new CrmError(409, 'total_changed',
  `Somebody else in this family was signed up or taken off a moment ago, so the price changed. ${then}`);
