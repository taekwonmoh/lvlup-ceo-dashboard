/**
 * What was paid for a tournament sign-up, and what is still here of it.
 *
 * The price somebody agreed to and the money they gave are two things. A promo code makes the second one
 * smaller, a change makes them different, and a refund takes money back while the price stays. Everything
 * that says "paid", "refunded", or "to give back" about a tournament reads it here.
 *
 * Nothing here moves money.
 */
import { chicagoToday } from './dates.ts';
import { deskEventPayments } from './desk-due.ts';
import { CrmError } from './errors.ts';
import { ORDER_MONEY_BACK } from './event-orders.ts';
import { canceledLines } from './event-spot-lines.ts';
import { linesTotal, loadMoneyTaken, type MoneyLine, type MoneyTaken } from './money-back.ts';
import type { Queryable } from './payment-link.ts';
import { addPaymentTask } from './payment-tasks.ts';
import { isUuid, type Sql } from './query.ts';
import { ENTRY_COLUMNS, entryFrom, lockEntries, saveEntry, slimEntry, type AgreedEntry } from './tournament-entries.ts';
import { loadPrepaid } from './tournament-paid.ts';
import { feeInLines, feeStaysWords, priceEntry, usd, type TournamentRules } from './tournament-rules.ts';

export type TournamentMoney = {
  /** The price on the day it was paid, before a promo code. */
  listCents: number;
  /** What was paid for this one person, without the card fee. */
  paidCents: number;
  /** What the school still has of that. */
  leftCents: number;
  gymdesk: boolean;
  /** Why nothing is left. */
  back: 'refunded' | 'returned' | 'disputed' | null;
  /** The tournament's fee inside listCents that a promo code left alone. Not there, or 0, when no code was used. */
  fixedCents?: number;
};

type Attendee = { memberId: string | null; name: string; listCents: number; feeCents: number; totalCents: number; fixedCents?: number };
const why = (row: { returned: unknown; disputed: unknown }) => (Number(row.disputed) ? 'disputed' as const : Number(row.returned) ? 'returned' as const : 'refunded' as const);

/** For each sign-up that something was paid for, or that a promo code made free. The others are not in the answer. */
export async function tournamentMoney(db: Sql, registrationIds: string[]): Promise<Map<string, TournamentMoney>> {
  const out = new Map<string, TournamentMoney>();
  if (!registrationIds.length) return out;
  const rows = (await db.query(
    `select r.id::text as id, r.member_id::text as member_id, r.order_id, r.source, r.payment_status, r.amount_paid_cents, l.child_name, o.attendees, o.total_cents, ${ORDER_MONEY_BACK},
            (select p.payment_ref::text from manual_payments p where p.claim_key = o.claim_key and p.entry_type = 'payment' limit 1) as payment_ref
       from event_registrations r left join event_orders o on o.id = r.order_id left join leads l on l.id = r.lead_id where r.id = any($1::uuid[])`, [registrationIds])).rows;
  const taken = await loadMoneyTaken(db as unknown as Queryable, [...new Set(rows.map(row => row.payment_ref).filter(Boolean).map(String))]);
  for (const row of rows.filter(one => one.order_id)) {
    const people = (row.attendees || []) as Attendee[];
    const mine = people.find(person => (row.member_id ? person.memberId === row.member_id : person.name === row.child_name)) ?? (people.length === 1 ? people[0] : undefined);
    if (!mine) continue;
    const paidCents = mine.totalCents - mine.feeCents;
    // One payment line for each person who cost something, in the order they were signed up.
    const lineNo = people.filter(person => person.totalCents > 0).indexOf(mine) + 1;
    const back = taken.get(String(row.payment_ref));
    const own = (back?.lines ?? []).filter(line => line.lineNo === lineNo).reduce((sum, line) => sum + line.amountCents + line.taxCents, 0);
    const leftCents = Math.max(0, Math.min(paidCents - own, Number(row.total_cents) - (back?.cents ?? 0)));
    if (mine.listCents > 0) {
      out.set(String(row.id), {
        listCents: mine.listCents, paidCents, leftCents, gymdesk: false, back: paidCents > 0 && !leftCents ? why({ returned: row.returned, disputed: row.disputed }) : null,
        ...(Number(mine.fixedCents) > 0 ? { fixedCents: Number(mine.fixedCents) } : {}),
      });
    }
  }
  const others = rows.filter(one => !one.order_id);
  const desk = await deskEventPayments(db as unknown as Queryable, others.map(row => String(row.id)));
  for (const row of others) {
    const pay = desk.get(String(row.id));
    const old = Number(row.amount_paid_cents) || 0;
    if (pay) {
      out.set(String(row.id), {
        listCents: pay.totalCents, paidCents: pay.totalCents, leftCents: pay.keptCents, gymdesk: false, back: pay.keptCents ? null : why({ returned: pay.returnedCents, disputed: pay.disputedCents }),
      });
    } else if (old > 0) {
      const gone = row.payment_status === 'refunded';
      out.set(String(row.id), { listCents: old, paidCents: old, leftCents: gone ? 0 : old, gymdesk: true, back: gone ? 'refunded' : null });
    }
  }
  return out;
}

/**
 * What they pay for another price. A promo code stays: 10% off is still 10% off for a smaller sign-up.
 * The tournament's fee is not part of that. No code made it smaller, so it counts in full, before and after.
 * `feeCents`: the fee inside the new price. Left out, the fee they paid is taken to be still in it.
 */
export function paidFor(money: TournamentMoney, priceCents: number, feeCents?: number): number {
  if (priceCents >= money.listCents) return money.paidCents + priceCents - money.listCents;
  const fixed = Math.min(money.fixedCents ?? 0, money.listCents, money.paidCents);
  if (!fixed) return Math.round(money.paidCents * priceCents / money.listCents);
  const fee = Math.min(feeCents ?? fixed, priceCents);
  const rest = money.listCents - fixed;
  return fee + (rest > 0 ? Math.round((money.paidCents - fixed) * (priceCents - fee) / rest) : priceCents - fee);
}

/** The price of a sign-up for the sums here: what is due at LVLUP, and the fee inside it. A bare number is a price whose fee is not known. */
export type Cost = { cents: number; feeCents?: number };
export const costOf = (entry: Pick<AgreedEntry, 'totalCents' | 'paidTo' | 'rules' | 'lines'>): Cost =>
  (entry.paidTo === 'host' ? { cents: 0, feeCents: 0 } : { cents: entry.totalCents, feeCents: feeInLines(entry.rules, entry.lines) });
const asCost = (price: number | Cost): Cost => (typeof price === 'number' ? { cents: price } : price);

/**
 * What a change makes them owe, or what can go back when it is less than zero. Never more than what the
 * school still has over the new price. `open`: earlier differences nobody took care of. `collected`: earlier
 * ones that were taken at the register, which are not part of the first payment.
 */
export function differenceAfter(money: TournamentMoney, before: number | Cost | null, after: number | Cost, earlier: { open: number; collected: number }): number {
  const now = paidFor(money, asCost(after).cents, asCost(after).feeCents);
  const difference = now - (before == null ? money.paidCents : paidFor(money, asCost(before).cents, asCost(before).feeCents));
  if (difference >= 0) return difference;
  const spare = Math.max(0, money.leftCents + earlier.collected - now);
  return Math.min(0, Math.max(difference, -spare - earlier.open));
}

/**
 * The differences of one sign-up that staff did not finish yet, and what was collected before. Each change keeps
 * how much of the payment was here at that moment, so money that Billing gave back since then is not counted again.
 */
export type Differences = {
  /** The open changes added up, and only the ones that give something back. */
  open: number; back: number;
  /** What was here of the payment when the first open give-back was saved. */
  leftThen: number | null;
  collected: number;
  /** Paid, more than the price now, and never given back: the first date of the package was over. */
  notBack: number;
  /** The fee that was paid, when an open change came after it. */
  paidFee: number | null;
};
const NO_DIFFERENCES: Differences = { open: 0, back: 0, leftThen: null, collected: 0, notBack: 0, paidFee: null };
export async function loadDifferences(db: Sql, registrationIds: string[]): Promise<(registrationId: string) => Differences> {
  const rows = registrationIds.length ? (await db.query(
    `select registration_id::text as id, coalesce(sum(owed_cents) filter (where handled_at is null), 0)::int as open, coalesce(-sum(owed_cents) filter (where handled_at is null and owed_cents < 0), 0)::int as back,
            (array_agg((after->'money'->>'leftCents')::int order by changed_at) filter (where handled_at is null and owed_cents < 0))[1] as left_then,
            coalesce(sum(greatest(coalesce((after->'money'->>'handledCents')::int, owed_cents), 0)) filter (where handled_at is not null), 0)::int as collected,
            coalesce(sum((after->'money'->>'notBackCents')::int), 0)::int as not_back,
            (array_agg((before->>'keepCents')::int order by changed_at) filter (where handled_at is null and owed_cents <> 0))[1] as paid_fee
       from tournament_entry_changes where registration_id = any($1::uuid[]) group by 1`, [registrationIds])).rows : [];
  const all = new Map(rows.map(row => [String(row.id), {
    open: Number(row.open), back: Number(row.back), leftThen: row.left_then == null ? null : Number(row.left_then), collected: Number(row.collected), notBack: Number(row.not_back), paidFee: row.paid_fee == null ? null : Number(row.paid_fee),
  }]));
  return id => all.get(id) ?? NO_DIFFERENCES;
}

/** What is open now: more than zero they owe it, less can still go back. A give-back that Billing sent is done, without anybody marking it. */
export function openNow(all: Differences, money: TournamentMoney | undefined, price: number | Cost | null): number {
  const sent = money && all.leftThen != null ? Math.min(all.back, Math.max(0, all.leftThen - money.leftCents)) : 0;
  if (!sent || price == null) return all.open;
  const due = paidFor(money!, asCost(price).cents, asCost(price).feeCents) - money!.leftCents - all.collected;
  return Math.min(all.open + sent, Math.max(all.open, due));
}

/** A fee that is not refundable and was paid stays on the sign-up, also when a change would take it off. */
export function keepPaidFee(after: AgreedEntry, paidFeeCents: number): AgreedEntry {
  if (paidFeeCents <= after.keepCents) return after;
  const name = after.rules.fee?.name || 'Fee';
  const lines = after.lines.filter(line => !line.label.startsWith(name));
  const dropped = after.lines.filter(line => line.label.startsWith(name)).reduce((sum, line) => sum + line.cents, 0);
  return {
    ...after, lines: [...lines, { label: `${name} (not refundable)`, cents: paidFeeCents }],
    totalCents: after.totalCents - dropped + paidFeeCents, keepCents: paidFeeCents,
  };
}

/**
 * The fee of a sign-up that stays at the school when the rest is refunded, in the words of its own tournament.
 * Null when nothing stays. The owner's rule of Dec 28, 2026: the ATA sign-up fee is not given back.
 * A refund from the roster leaves it. Billing, under Transactions, can still give it back by hand.
 */
export async function keptFee(db: Pick<Sql, 'query'>, registrationId: string): Promise<{ cents: number; words: string } | null> {
  const row = (await db.query(
    `select keep_cents, rules->'fee'->>'name' as name from tournament_entries where registration_id = $1 and pays and paid_to <> 'host'`, [registrationId])).rows[0];
  const cents = Number(row?.keep_cents) || 0;
  return cents > 0 ? { cents, words: feeStaysWords(cents, row.name) } : null;
}

export type FamilyEntry = {
  groupName: string; eventNames: string[]; jerseySize: string | null; payHost: boolean; package: boolean;
  /** This date has no price of its own, and the payment on the other one was made. */
  paidWithPackage: boolean;
  otherDate: { name: string; startsOn: string | null; canceled: boolean } | null;
  /** Null for a login that may not see money. */
  totalCents: number | null; keepCents: number;
  /** What the tournament calls the part that is not refundable, as saved with the sign-up. Null when nothing stays. */
  keepName: string | null;
  /** Paid with a package before the CRM. */
  alreadyPaid?: true;
  /** The sign-up of the date this one was paid with. */
  paidOn: string | null;
};

/** For a family's own list: which events each sign-up is for, and the other date of a package. */
export async function familyEntries(db: Sql, registrationIds: string[], hideMoney: boolean): Promise<Map<string, FamilyEntry>> {
  const rows = (await db.query(
    `select ${ENTRY_COLUMNS}, o.status as other_status, e.name as other_name, e.starts_on::text as other_on, f.keep_cents as first_keep, f.rules->'fee'->>'name' as first_fee,
            exists (select 1 from tournament_prepaid p where p.registration_id = t.registration_id and p.removed_at is null) as prepaid
       from tournament_entries t left join event_registrations o on o.id = t.package_registration_id left join events e on e.id = o.event_id
       left join tournament_entries f on f.registration_id = t.package_registration_id and t.pays = false
      where t.registration_id = any($1::uuid[])`, [registrationIds])).rows;
  const firsts = await tournamentMoney(db, rows.filter(row => row.pays !== true && row.other_date).map(row => String(row.other_date)));
  return new Map(rows.map(row => {
    const entry = entryFrom(row);
    const keepCents = hideMoney ? 0 : Number(row.first_keep ?? entry.keepCents);
    return [String(row.registration_id), {
      groupName: entry.groupName, eventNames: entry.eventNames, jerseySize: entry.jerseySize, payHost: entry.paidTo === 'host', package: entry.package,
      paidWithPackage: row.pays !== true && (firsts.get(String(row.other_date))?.leftCents ?? 0) > 0,
      otherDate: row.other_name == null ? null : { name: String(row.other_name), startsOn: row.other_on ?? null, canceled: row.other_status === 'cancelled' },
      paidOn: row.pays === true || !row.other_date ? null : String(row.other_date),
      totalCents: hideMoney || row.pays !== true ? null : entry.totalCents, keepCents,
      keepName: keepCents ? String((row.first_keep == null ? entry.rules.fee?.name : row.first_fee) || '') || null : null, ...(row.prepaid ? { alreadyPaid: true as const } : {}),
    }];
  }));
}

// ---------------------------------------------------------------------------
// One date of a package is given up.
// ---------------------------------------------------------------------------

export type SpotGone = {
  /** For staff. */
  text: string;
  /** What staff do about it, when no other note about the money says so already. */
  todo: string;
  /** Half of a package: worth a note even when that date had no money on it. */
  alone: boolean;
  /** Something was paid for the package, and nobody decided about it yet. */
  moneyOpen: boolean;
  /** Paid, and by the owner's rule nothing goes back. */
  held?: true;
  /** For the family: about the other date, and about the fee. */
  family: string;
  fee: string;
};

export const NO_REFUND = 'A 2-tournament package cannot be refunded after the first tournament.';

/**
 * Call it right after a sign-up is canceled, in the same transaction. Null when there is nothing to say.
 *
 * Nobody paid yet for the package: the date that is left becomes one tournament at its own price, so the
 * register can take it there. Paid: nothing about the money changes, and a person decides.
 */
export async function tournamentSpotGone(db: Sql, registrationId: string, by: string | null): Promise<SpotGone | null> {
  const load = async (id: string) => (await db.query(
    `select ${ENTRY_COLUMNS}, r.status, r.source, e.name as event_name, coalesce(e.starts_on, e.ends_on)::text < $2 as over, e.cancelled_at is not null as event_off
       from tournament_entries t join event_registrations r on r.id = t.registration_id join events e on e.id = r.event_id where t.registration_id = $1`, [id, chicagoToday()])).rows[0];
  await lockEntries(db, registrationId);
  const old = await prepaidGone(db, registrationId);
  if (old) return old;
  const row = await load(registrationId);
  if (!row) return null;
  const fee = Number(row.keep_cents) ? feeStaysWords(Number(row.keep_cents), row.rules?.fee?.name) : '';
  const other = row.package && row.other_date ? await load(String(row.other_date)) : undefined;
  if (!other) return fee ? { text: fee, todo: '', alone: false, moneyOpen: false, family: '', fee } : null;
  const paying = row.pays === true ? row : other;
  const half = 'This was one date of a 2-tournament package.';
  const name = String(other.event_name);
  const gone = other.status === 'cancelled';
  const hosted = paying.paid_to === 'host';
  const money = (await tournamentMoney(db, [String(paying.registration_id)])).get(String(paying.registration_id));
  const settled = hosted || paying.source != null || Number(paying.total_cents) === 0 || !!money;
  if (gone || other.over || other.event_off || settled) {
    const now = gone ? `The other date, ${name}, is canceled too.` : other.event_off ? `The other date, ${name}, was called off.` : other.over ? `The other date, ${name}, is over.` : `The other date, ${name}, is still on.`;
    const stays = Number(paying.keep_cents) ? feeStaysWords(Number(paying.keep_cents), paying.rules?.fee?.name) : '';
    const moneyHere = !hosted && (money ? money.leftCents > 0 : paying.source != null);
    // The owner's rule: once the first tournament was held, the package is not refunded.
    const held = moneyHere && other.over && !other.event_off && !gone;
    if (held) return { text: `${half} ${now} ${NO_REFUND}`, todo: 'Tell the family.', alone: true, moneyOpen: false, held: true, family: `This was one date of your 2-tournament package. ${NO_REFUND}`, fee: '' };
    const moneyOpen = moneyHere;
    return {
      text: [half, now, stays].filter(Boolean).join(' '), todo: 'Decide about the money and tell the family.', alone: moneyOpen, moneyOpen,
      family: ['This was one date of your 2-tournament package.', gone ? `${name} is canceled too.` : other.over || other.event_off ? '' : `${name} is still on.`].filter(Boolean).join(' '), fee: stays,
    };
  }
  const before = entryFrom(paying);
  const price = priceEntry(before.rules, before, { group: before.groupKey, events: before.events, package: false }, true);
  const single: AgreedEntry = { ...before, package: false, jerseySize: null, lines: price.lines, totalCents: price.totalCents, keepCents: price.keepCents };
  const left = String(other.registration_id);
  await saveEntry(db, left, single, { by });
  await db.query(`update tournament_entries set package_registration_id = null where registration_id = $1`, [registrationId]);
  await db.query(`update event_registrations set payment_status = null where id = $1 and payment_status = 'free'`, [left]);
  await db.query(
    `insert into tournament_entry_changes (registration_id, before, after, reason, owed_cents, changed_by) values ($1, $2::jsonb, $3::jsonb, $4, 0, $5)`,
    [left, JSON.stringify(slimEntry(before)), JSON.stringify(slimEntry(single)), 'The other date of the package was canceled before anything was paid', by || 'unknown']);
  return {
    text: `${half} Nothing was paid yet. The other date, ${name}, is still on, and now costs ${usd(single.totalCents)}, the price of one tournament.`,
    todo: 'Tell the family.', alone: true, moneyOpen: false, family: `This was one date of your 2-tournament package. ${name} is still on, and now costs ${usd(single.totalCents)}.`, fee: '',
  };
}

/** SQL: the earlier one of two dates is over, and the school called neither of them off. */
const firstDateOver = (a: string, b: string, today: string) =>
  `least(coalesce(${a}.ends_on, ${a}.starts_on), coalesce(${b}.ends_on, ${b}.starts_on)) < ${today}::date and ${a}.cancelled_at is null and ${b}.cancelled_at is null`;

/** This sign-up is part of a package whose first tournament was held, so nothing goes back on it. */
export const packageHeld = async (db: Sql, registrationId: string): Promise<boolean> => ((await db.query(
  `select 1 from tournament_entries t join event_registrations r on r.id = t.registration_id join event_registrations s on s.id = t.package_registration_id
     join events a on a.id = r.event_id join events b on b.id = s.event_id where t.registration_id = $1 and t.package and ${firstDateOver('a', 'b', '$2')}`, [registrationId, chicagoToday()])).rowCount ?? 0) > 0;

/** Somebody who paid for the package before the CRM gives up the spot. The owner's rule is the same: nothing goes back. */
async function prepaidGone(db: Sql, registrationId: string): Promise<SpotGone | null> {
  const row = (await db.query(`select event_id::text as event_id, member_id::text as member_id from tournament_prepaid where registration_id = $1 and removed_at is null`, [registrationId])).rows[0];
  const prepaid = row && (await loadPrepaid(db, String(row.event_id), [String(row.member_id)], { gone: true })).get(String(row.member_id));
  if (!prepaid) return null;
  const extra = prepaid.boughtCents ? ` ${usd(prepaid.boughtCents)} was paid here for ${prepaid.boughtExtras === 1 ? 'an extra event' : 'extra events'} and has not been refunded.` : '';
  return {
    text: `This was one date of a 2-tournament package, paid before the CRM (${usd(prepaid.amountPaidCents)}). ${NO_REFUND}${extra}`,
    todo: extra ? 'Decide about the extra payment and tell the family.' : 'Tell the family about the package.', alone: true, moneyOpen: !!extra,
    family: `This was one date of your 2-tournament package. ${NO_REFUND}`, fee: '',
  };
}

/** Staff took somebody off one date of a package: someone who handles billing is told, whoever did it. */
export async function tellPackageHalf(db: Sql, registrationId: string, event: { name: string; locationId: string | null }, gone: SpotGone | null): Promise<void> {
  if (!gone?.alone) return;
  const row = (await db.query(
    `select r.member_id::text as member_id, coalesce(m.location_id, l.location_id) as home,
            coalesce(nullif(btrim(concat_ws(' ', m.first_name, m.last_name)), ''), nullif(btrim(l.child_name), ''), nullif(btrim(l.guardian_name), ''), 'Someone') as name
       from event_registrations r left join members m on m.id = r.member_id left join leads l on l.id = r.lead_id where r.id = $1`, [registrationId])).rows[0];
  await addPaymentTask(db as unknown as Queryable, {
    key: `tournament-cancel:${registrationId}`, locationId: String(event.locationId || row.home), memberId: row.member_id ?? null,
    title: 'One date of a tournament package was canceled', body: `${row.name} was taken off ${event.name}. ${gone.text} ${gone.todo}`,
  });
}

/**
 * The payment lines nothing goes back on. The owner's rule: a 2-tournament package is not refunded once the
 * first tournament was held. The part of a payment that is for somebody without a package can still go back,
 * and it comes off that part. A date the school called off is not a rule.
 */
export async function heldPackageLines(db: Sql, paymentRef: string, lines: Array<{ lineNo: number; refId?: string | null }>): Promise<Set<number>> {
  const over = (a: string, b: string) => firstDateOver(a, b, '$2');
  const today = chicagoToday();
  const order = (await db.query(
    `select o.attendees from event_orders o join manual_payments p on p.claim_key = o.claim_key and p.entry_type = 'payment' join events a on a.id = o.event_id join events b on b.id = o.second_event_id
      where p.payment_ref = $1 and ${over('a', 'b')} limit 1`, [paymentRef, today])).rows[0];
  const packages = new Set(((order?.attendees ?? []) as Array<Attendee & { entry?: { package?: boolean } }>).filter(person => person.totalCents > 0).flatMap((person, index) => (person.entry?.package ? [index + 1] : [])));
  const refs = lines.map(line => String(line.refId ?? '')).filter(isUuid);
  if (!order && refs.length) {
    // Taken at the desk, where the payment names the sign-up.
    const desk = (await db.query(
      `select t.registration_id::text as id from tournament_entries t join event_registrations r on r.id = t.registration_id join event_registrations s on s.id = t.package_registration_id
         join events a on a.id = r.event_id join events b on b.id = s.event_id where t.registration_id = any($1::uuid[]) and t.package and ${over('a', 'b')}`, [refs, today])).rows.map(row => String(row.id));
    for (const line of lines) if (desk.includes(String(line.refId))) packages.add(line.lineNo);
  }
  return packages;
}

/** One person on a payment for an event, for the refund window. `off`: they are off the list of the event already (only said for an event that is not a tournament). */
export type RefundPerson = { lineNo: number; name: string; paidCents: number; wentBackCents: number; leftCents: number; held: boolean; off?: boolean };

/** Who a payment for a tournament was for, by payment line. Null for one person, and for any other payment. */
async function peopleOnLines(db: Sql, paymentRef: string): Promise<Array<{ lineNo: number; name: string }> | null> {
  const order = (await db.query(
    `select o.attendees from event_orders o join manual_payments p on p.claim_key = o.claim_key and p.entry_type = 'payment' where p.payment_ref = $1 limit 1`, [paymentRef])).rows[0];
  const people = ((order?.attendees ?? []) as Array<Attendee & { entry?: unknown }>).filter(person => person.totalCents > 0);
  return people.length > 1 && people.some(person => person.entry) ? people.map((person, index) => ({ lineNo: index + 1, name: person.name })) : null;
}

/** The people on each of these payments, with what is left for each. A payment that is not in the answer has nobody to choose. */
export async function refundPeople(db: Sql, payments: Array<{ paymentRef: string; lines: MoneyLine[] }>, taken: Map<string, MoneyTaken>): Promise<Map<string, RefundPerson[]>> {
  const out = new Map<string, RefundPerson[]>();
  for (const { paymentRef, lines } of payments) {
    const people = await peopleOnLines(db, paymentRef);
    if (!people) continue;
    const held = await heldPackageLines(db, paymentRef, lines);
    const back = taken.get(paymentRef)?.lines ?? [];
    out.set(paymentRef, people.map(({ lineNo, name }) => {
      const paidCents = linesTotal(lines.filter(line => line.lineNo === lineNo));
      const wentBackCents = linesTotal(back.filter(line => line.lineNo === lineNo));
      return { lineNo, name, paidCents, wentBackCents, leftCents: Math.max(0, paidCents - wentBackCents), held: held.has(lineNo) };
    }));
  }
  return out;
}

/**
 * The lines a refund of an event payment comes off. `lineNo`: the person staff said it is for. `off`: the
 * lines of who is taken off with this refund. In a tournament each person has a price and events of their own, so a part of a payment for two is never spread over both:
 * the amount is all that is left, or exactly what a canceled student paid, or a person says who it is for.
 * Null is every line that may go back, and any other event.
 */
export async function tournamentRefundLines(db: Sql, paid: { paymentRef: string; lines: MoneyLine[] }, left: (lineNo: number) => number, refundCents: number, lineNo: number | null, held: Set<number>, off: number[] = []): Promise<number[] | null> {
  const open = paid.lines.filter(line => !held.has(line.lineNo) && left(line.lineNo) > 0).map(line => line.lineNo);
  if (lineNo !== null) {
    if (!paid.lines.some(line => line.lineNo === lineNo)) throw new CrmError(409, 'pick_person', 'That person is not on this payment. Close it and start again. Nothing was sent.');
    if (held.has(lineNo)) throw new CrmError(409, 'package_held', `${NO_REFUND} Nothing was sent.`);
    if (refundCents > left(lineNo)) throw new CrmError(409, 'refund_exceeds_person', left(lineNo) > 0 ? `Only ${usd(left(lineNo))} is left for this person. Nothing was sent.` : 'All of it was already given back for this person. Nothing was sent.');
    return [lineNo];
  }
  const people = open.length < 2 ? null : await peopleOnLines(db, paid.paymentRef);
  if (!people) return null;
  if (off.length === 1 && open.includes(off[0]) && refundCents <= left(off[0])) return off;
  const canceled = await canceledLines(db as unknown as Queryable, { ...paid, lines: paid.lines.filter(line => open.includes(line.lineNo)) }, left, refundCents);
  if (canceled.length && canceled.reduce((sum, one) => sum + left(one), 0) === refundCents) return canceled;
  if (refundCents < open.reduce((sum, one) => sum + left(one), 0)) {
    throw new CrmError(409, 'pick_person', `This payment was for ${people.map(person => person.name).join(' and ')}. Choose who the money is for. Nothing was sent.`);
  }
  return null;
}

// ---------------------------------------------------------------------------
// A change after the rules changed.
// ---------------------------------------------------------------------------

/**
 * Somebody who signed up while the fee was only next to extra events, and has none, is not asked for one by a
 * later change, once the tournament has no fee or has the one for each person. A fee they already have stays as
 * they agreed to it. A tournament that still adds the fee next to extra events works as before.
 *
 * Nothing is needed for the other way round. Somebody who signed up while the tournament had no fee keeps their
 * own rules, and rulesForChange() never gives them the fee that comes with the first event.
 */
export function noLateFee(rules: TournamentRules, today: TournamentRules, before: Pick<AgreedEntry, 'lines'>): TournamentRules {
  if (rules.fee?.when !== 'extras' || today.fee?.when === 'extras') return rules;
  const { name } = rules.fee;
  return before.lines.some(line => line.cents > 0 && line.label.startsWith(name)) ? rules : { ...rules, fee: null };
}

/**
 * A sign-up that was paid for before it had events, in the old system or at the price the event had then, was
 * made before the fee. Picking its events is not a first sign-up, so the fee that is one for each person is not
 * added, and nobody who paid is shown a balance for it. Every other kind of fee works as before.
 */
export function noFeeAfterPaid(today: TournamentRules): TournamentRules {
  return today.fee?.when === 'always' && today.fee.per === 'sign_up' ? { ...today, fee: null } : today;
}

/**
 * The rules somebody signed up with, with today's additions. What they agreed to keeps its price, and an
 * event or a group that was added later comes with the price it has today.
 */
export function rulesForChange(own: TournamentRules, today: TournamentRules, choice: { group: string; events: string[] }): TournamentRules {
  const now = today.groups.find(group => group.key === choice.group);
  const had = own.groups.find(group => group.key === choice.group);
  if (!now) return own;
  const allowed = had ? [...had.included, ...had.extras] : [];
  const added = choice.events.filter(key => !allowed.includes(key));
  if (had && !added.length) return own;
  const events = [...own.events, ...today.events.filter(event => !own.events.some(one => one.key === event.key) && (!had || added.includes(event.key)))];
  // Nothing cost extra when they signed up, so there is no older price for an extra event.
  const first = !own.groups.some(group => group.extras.length);
  return {
    ...own, events,
    groups: had
      ? own.groups.map(group => (group !== had ? group : {
        ...had, included: [...had.included, ...added.filter(key => now.included.includes(key))], extras: [...had.extras, ...added.filter(key => now.extras.includes(key))],
      }))
      : [...own.groups, now],
    ...(first ? { extraPrices: today.extraPrices, fee: own.fee ?? (today.fee?.when === 'extras' ? today.fee : null) } : {}),
  };
}
