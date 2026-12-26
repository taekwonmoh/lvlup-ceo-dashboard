/**
 * The books of two children who are paid for at the desk, checked by a model that shares nothing
 * with the code: it works out the due days by itself and reads the money from the ledger. The
 * other random test (desk-simulation-db) asks what each single month is offered at. This one asks
 * what a family would ask: did every dollar we kept pay for something, and did we pay for anything
 * twice? Payments from the profile by cash and card, ordinary sales smaller and larger than a
 * month, sales with a uniform in them, refunds whole and in part, bank returns and disputes,
 * credits, holds of both kinds, moved, skipped and changed payments, new prices, a student who goes to
 * another household and back, and two people doing things at the same moment. The same seed always
 * does the same.
 *
 * - LOST: a month counts as paid, and the money for it is not here.
 * - TWICE: more was taken than the months cost, and staff are not told of a payment to look at.
 * - A payment the cardholder disputes is not taken again until somebody answers the dispute.
 * - The desk is offered the same before the months are closed and after it. No credit is used.
 * - PRICE: a month nothing is kept for costs today's price, also when it was paid and closed once. One
 *   that has money on it is never asked for more than today's price less that money.
 *
 * Other seeds, longer stories, or only some kinds of events:
 * DESK_BOOKS_FROM=1 DESK_BOOKS_TO=300 DESK_BOOKS_STEPS=20 DESK_BOOKS_OPS=pay,plain,back,later
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { upcomingBill } from '../src/billing-price.ts';
import { settleDeskBills } from '../src/desk-settle.ts';
import { freezeMembership } from '../src/membership-lifecycle.ts';
import { ask, at, bankTakes, card, code, credit, desk, deskMonths, fresh, membership, owner, ownerActor, refund, schedule } from './desk-months.ts';
import { allowRefunds, call, FAMILY, gateway, MEMBER, pool } from './money-desk.ts';

deskMonths(process.env.DESK_BOOKS_DB || 'crm_desk_books_test');

const FROM = Number(process.env.DESK_BOOKS_FROM || 1);
const TO = Number(process.env.DESK_BOOKS_TO || 24);
const STEPS = Number(process.env.DESK_BOOKS_STEPS || 14);
const OPS = (process.env.DESK_BOOKS_OPS || 'pay,pay,pay,card,plain,plain,big,mixed,whole,favor,back,backpart,dispute,later,later,later,credit,hold,shift,move,skip,once,price,price,home,race').split(',');
const OTHER = '00000000-0000-4000-8000-0000000000c9';
const OTHER_HOME = '00000000-0000-4000-8000-0000000000ee';
const HOLDS = { MEMBERSHIP_LIFECYCLE_ENABLED: '1' } as any;

type Child = {
  name: string; memberId: string; membershipId: string; scheduleId: string;
  first: string; dayOfMonth: number; price: number; prices: number[];
  hold: null | { from: string; to: string; shifts: boolean };
  moved: null | { from: string; to: string };
  skipped: Set<string>; once: Map<string, number>;
  /** Which month a payment was taken for: 0 is the first one owed. A hold or a move changes the day of a month, never its place. */
  monthOf: Map<string, number>;
  /** Staff were shown a payment that may be for the month and took the month anyway, or two payments came in at one moment. Only they know. */
  looked: boolean;
  /** Not in the household they started in. The saved card is that one's. */
  away: boolean;
  disputed: boolean;
};
type Offer = { on: string; cents: number; paid: number; look: Array<{ on: string; cents: number }> };
type Money = { ref: string; tiedOn: string | null; kept: number; favor: number; left: number };

// ---------------------------------------------------------------- the model

const plus = (day: string, days: number) => new Date(Date.parse(day) + days * 86400000).toISOString().slice(0, 10);
function monthAfter(day: string, dayOfMonth: number): string {
  const month = Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7));
  const [year, number] = [Math.floor(month / 12), (month % 12) + 1];
  const last = new Date(Date.UTC(year, number, 0)).getUTCDate();
  return `${year}-${String(number).padStart(2, '0')}-${String(Math.min(dayOfMonth, last)).padStart(2, '0')}`;
}

/** Every due day before `until`, and the price somebody set for that one day. */
function dueDays(child: Child, until: string): Array<{ on: string; price: number | null }> {
  const out: Array<{ on: string; price: number | null }> = [];
  let { first: day, dayOfMonth, hold } = child;
  let shifted = false;
  while (day < until) {
    if (child.moved?.from === day) { day = child.moved.to; dayOfMonth = Number(day.slice(8)); if (day >= until) break; }
    if (hold?.shifts && !shifted && day >= hold.from) {
      shifted = true;
      day = plus(day, (Date.parse(hold.to) - Date.parse(hold.from)) / 86400000 + 1);
      dayOfMonth = Number(day.slice(8));
      if (day >= until) break;
    }
    const held = hold && !hold.shifts && day >= hold.from && day <= hold.to;
    if (!held && !child.skipped.has(day)) out.push({ on: day, price: child.once.get(day) ?? null });
    day = monthAfter(day, dayOfMonth);
  }
  return out;
}

/** What the months before this offer cost, with every price there was, and what the offer says is already paid of its own month. */
function cost(child: Child, offer: Offer): { least: number; most: number } {
  const days = dueDays(child, offer.on);
  const set = days.reduce((sum, day) => sum + (day.price ?? 0), 0) + offer.paid;
  const free = days.filter(day => day.price == null).length;
  return { least: set + free * Math.min(...child.prices), most: set + free * Math.max(...child.prices) };
}

const paidAhead = (child: Child, payment: Money, offer: Offer) => (child.monthOf.get(payment.ref) ?? 0) > dueDays(child, offer.on).length;

/** The child's tuition in the ledger. Part of a payment staff gave back on purpose is not asked for again. */
async function moneyOf(child: Child): Promise<Money[]> {
  return (await pool.query(
    `select o.payment_ref::text as ref, max(o.period_on)::text as tied, sum(o.amount_cents)::int as paid,
            coalesce((select -sum(r.amount_cents) from manual_payments r where r.refund_of = o.payment_ref and r.kind = 'tuition' and r.entry_type in ('refund', 'void')), 0)::int as refunded,
            coalesce((select -sum(r.amount_cents) from manual_payments r where r.refund_of = o.payment_ref and r.kind = 'tuition' and r.entry_type in ('return', 'chargeback')), 0)::int as returned,
            (select sum(x.total_cents) from manual_payments x where o.payment_ref in (x.payment_ref, x.refund_of))::int as left
       from manual_payments o where o.entry_type = 'payment' and o.kind = 'tuition' and o.member_id = $1 group by o.payment_ref order by min(o.recorded_at), 1`, [child.memberId],
  )).rows.map(row => ({ ref: row.ref, tiedOn: row.tied, kept: row.paid - row.refunded - row.returned, favor: row.refunded < row.paid ? row.refunded : 0, left: row.left }));
}

/** Numbers that look random. Seeds next to each other have nothing in common. */
function numbers(seed: number): () => number {
  let state = (seed * 2654435761) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------- the desk

let sibling = '';
/** Billed on the last day of the month, so short months are in it too. */
async function secondChild(): Promise<{ membershipId: string; scheduleId: string }> {
  if (!sibling) {
    await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status) values ($1, $2, 'waunakee', 'Sky', 'Sample', 'active')`, [OTHER, FAMILY]);
    const plan = (await pool.query(`insert into plans (location_id, name, program, amount_cents, interval, public_sale) values ('waunakee', 'Tigers', 'taekwondo', 12100, 'monthly', true) returning id`)).rows[0].id;
    sibling = (await pool.query(`insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on, autopay_method, anchor_day)
      values ($1, 'waunakee', $2, 'active', 'gymdesk', '2026-11-30', '2026-11-30', '2026-11-30', 'card', 31) returning id::text as id`, [FAMILY, plan])).rows[0].id;
    await pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [sibling, OTHER]);
  }
  await pool.query(`update memberships set status = 'active', next_bill_on = '2026-11-30', anchor_day = 31 where id = $1`, [sibling]);
  const scheduleId = (await pool.query(`insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, payment_method_type, crm_next_bill_on, source, crm_date_owned)
    values ('waunakee', 'waunakee', 'crm:2', $1, 'Tigers', 12100, 'monthly', 'active', 'card', '2026-11-30', 'crm', true) returning id::text as id`, [sibling])).rows[0].id;
  return { membershipId: sibling, scheduleId };
}

const line = (cents: number, category = 'tuition') => ({ kind: 'misc', category, description: category, amountCents: cents, qty: 1 });
function sell(child: Child, lines: Array<ReturnType<typeof line>>, dueOn: string | null, how: 'cash' | 'check' | 'card') {
  const sale = {
    memberId: child.memberId, locationId: 'waunakee', lineItems: lines, expectedTotalCents: lines.reduce((sum, row) => sum + row.amountCents, 0),
    ...(dueOn ? { due: { scheduleId: child.scheduleId, dueOn, looked: true } } : {}),
  };
  const key = `books-${fresh()}0000000000`;
  return how === 'card'
    ? ask(desk, '/v1/pos/charge', { ...sale, paymentMethodId: card, idempotencyKey: key })
    : ask(owner, '/v1/pos/manual-payment', { ...sale, method: how, register: true, saleKey: key, confirmDuplicate: true });
}
async function take(child: Child, offer: Offer, how: 'cash' | 'check' | 'card' = 'cash') {
  const month = dueDays(child, offer.on).length;
  const taken = await sell(child, [line(offer.cents)], offer.on, how);
  // Also an ordinary sale that paid the first part: it belongs to this month now.
  for (const row of await moneyOf(child)) if (row.tiedOn && !child.monthOf.has(row.ref)) child.monthOf.set(row.ref, month);
  return taken;
}

async function see(child: Child): Promise<{ now: any; offer: Offer | null }> {
  const now: any = await upcomingBill(pool as any, ownerActor, child.membershipId);
  const bill = now.deskBill || now.deskAhead;
  const about = now.deskBill ? now.deskOpen : now.deskAhead;
  return { now, offer: bill ? { on: about.dueOn, cents: bill.amountCents, paid: about.paidCents || 0, look: about.look || [] } : null };
}

for (let seed = FROM; seed <= TO; seed += 1) {
  test(`every dollar pays for one month, whatever happens (${seed})`, async () => {
    await allowRefunds();
    const random = numbers(seed);
    const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)];
    const child = (name: string, memberId: string, ids: { membershipId: string; scheduleId: string }, first: string, dayOfMonth: number, price: number): Child =>
      ({ name, memberId, ...ids, first, dayOfMonth, price, prices: [price], hold: null, moved: null, skipped: new Set(), once: new Map(), monthOf: new Map(), looked: false, away: false, disputed: false });
    const children = [
      child('A', MEMBER, { membershipId: membership, scheduleId: schedule }, '2026-11-19', 19, 15000),
      child('B', OTHER, await secondChild(), '2026-11-30', 31, 12100),
    ];
    await pool.query('insert into families (id) values ($1) on conflict do nothing', [OTHER_HOME]);
    await pool.query('update members set family_id = $1 where id = any($2::uuid[])', [FAMILY, [MEMBER, OTHER]]);
    await pool.query('update memberships set family_id = $1 where id = any($2::uuid[])', [FAMILY, children.map(one => one.membershipId)]);
    let today = '2026-11-12';
    at(today);
    let credits = 0;
    const story: string[] = [];
    const told = (about: string) => `${about}\n${story.join(' | ')}`;

    const books = async (who: Child, offer: Offer) => {
      const money = await moneyOf(who);
      const { least, most } = cost(who, offer);
      // Paid ahead for a later month than the one that is open.
      const here = money.filter(row => !paidAhead(who, row, offer));
      const kept = here.reduce((sum, row) => sum + row.kept, 0);
      const favors = here.reduce((sum, row) => sum + row.favor, 0);
      assert.ok(kept + favors >= least, told(`${who.name} LOST: ${kept} kept and ${favors} given back on purpose, for months that cost ${least}. ${JSON.stringify({ offer, money })}`));
      const extra = kept - most;
      const shown = offer.look.reduce((sum, row) => sum + row.cents, 0);
      // A small rest, under a tenth of a month, is not asked about.
      if (!who.looked && extra * 10 >= offer.cents) assert.ok(extra <= shown, told(`${who.name} TWICE: ${kept} kept for months that cost ${most}, and staff see ${shown}. ${JSON.stringify({ offer, money })}`));
      return { kept, most };
    };
    /** By the ledger and the price list only. Ordinary sales have no month of their own, so nothing exact is said while the child has one. */
    const priced = async (who: Child, offer: Offer) => {
      const money = (await moneyOf(who)).filter(row => row.kept > 0 || row.favor > 0);
      const month = dueDays(who, offer.on).length;
      const price = who.once.get(offer.on) ?? who.price;
      const here = money.filter(row => who.monthOf.get(row.ref) === month);
      const kept = here.reduce((sum, row) => sum + row.kept, 0);
      const about = () => told(`${who.name} PRICE: ${JSON.stringify({ offer, price, here })}`);
      assert.ok(offer.cents + Math.max(kept, offer.paid) <= price, about());
      if (!offer.paid && !here.length && money.every(row => who.monthOf.has(row.ref))) assert.equal(offer.cents, price, about());
    };
    const check = async (who: Child, after: string) => {
      const before = await see(who);
      await settleDeskBills(pool as any);
      const now = await see(who);
      assert.deepEqual(now.offer, before.offer, told(`${who.name}: another answer after closing, after ${after}`));
      if (now.offer) await priced(who, now.offer);
      assert.equal(Number((await pool.query('select coalesce(sum(remaining_cents), 0)::int as cents from tuition_credits')).rows[0].cents), credits, told('a credit was used'));
      return now;
    };
    const waits = (who: Child, now: any) => who.disputed && /disputed this payment/.test(now.deskOpen?.why || '');
    /** Take everything that is due, as the desk is asked to, and add it up. */
    const catchUp = async (who: Child) => {
      for (let i = 0; i < 16; i += 1) {
        const { offer, now } = await check(who, 'taking what is due');
        if (waits(who, now)) return;
        assert.ok(offer, told(`${who.name}: nothing is offered. ${JSON.stringify(now)}`));
        if (offer.on > today) { await books(who, offer); return; }
        if (offer.look.length) who.looked = true;
        const taken = await take(who, offer);
        story.push(`(${who.name} ${offer.on} ${offer.cents}${offer.look.length ? ' looked' : ''})`);
        assert.equal(taken.status, 201, told(`${who.name} refused: ${code(taken)} ${JSON.stringify(offer)}`));
      }
      assert.fail(told(`${who.name}: it never ends`));
    };

    for (let step = 0; step < STEPS; step += 1) {
      const who = pick(children);
      const what = pick(OPS);
      const { now, offer } = await see(who);
      const money = (await moneyOf(who)).filter(row => row.kept > 0);
      const clear = offer && !offer.look.length ? offer : null;
      const untouched = !who.hold && !who.moved && !who.skipped.size && !who.once.size;
      const did = (words: string) => story.push(`${who.name} ${what} ${words}`);
      if (what === 'pay' || what === 'card') {
        if (!clear || (what === 'card' && who.away)) continue;
        const taken = await take(who, clear, what === 'card' ? 'card' : pick(['cash', 'check']));
        did(`${clear.on} ${clear.cents}`);
        assert.ok(taken.status < 300, told(String(code(taken))));
      } else if (what === 'plain') {
        if (!clear || clear.on > plus(today, random() < 0.5 ? 0 : 9)) continue;
        const cents = Math.min(clear.cents, pick([700, 2000, 5000, 9999]));
        did(String(cents));
        assert.ok((await sell(who, [line(cents)], null, who.away ? 'cash' : pick(['cash', 'card']))).status < 300, told(''));
      } else if (what === 'big') {
        if (!clear || clear.on > today) continue;
        const cents = clear.cents + pick([2000, 5000, who.price, who.price + 3000]);
        did(String(cents));
        assert.equal((await sell(who, [line(cents)], null, 'check')).status, 201, told(''));
      } else if (what === 'mixed') {
        if (!clear || clear.on > today) continue;
        const cents = Math.min(clear.cents, pick([3000, 6000, 15000]));
        const lines = [line(cents), line(pick([1500, 4000]), 'retail')];
        if (random() < 0.5) lines.reverse();
        did(String(cents));
        assert.equal((await sell(who, lines, null, 'cash')).status, 201, told(''));
      } else if (what === 'whole' || what === 'favor') {
        if (!money.length) continue;
        const payment = pick(money);
        for (const transaction of gateway.transactions.values()) transaction.status = 'settledSuccessfully';
        const cents = what === 'favor' ? Math.min(payment.left, pick([1000, 3000])) : payment.left;
        did(`${cents} of ${payment.kept}`);
        assert.equal((await refund(payment.ref, cents)).status, 201, told(''));
      } else if (what === 'back' || what === 'backpart' || what === 'dispute') {
        if (!money.length) continue;
        const payment = pick(money);
        const cents = what === 'backpart' ? Math.min(payment.left, pick([1000, 2500, 6000])) : payment.left;
        did(`${cents} of ${payment.kept}`);
        await bankTakes(payment.ref, cents, what === 'dispute' ? 'chargeback' : 'return', today);
        if (what === 'dispute') who.disputed = true;
      } else if (what === 'later') {
        today = plus(today, pick([5, 11, 20, 32]));
        at(today);
        story.push(`today ${today}`);
        if (random() < 0.7) await settleDeskBills(pool as any);
      } else if (what === 'credit') {
        const cents = pick([4000, 12100, 15000, 30000]);
        await credit(cents);
        credits += cents;
        story.push(`credit ${cents}`);
      } else if (what === 'hold' || what === 'shift') {
        if (!untouched) continue;
        const from = plus(today, pick([1, 8, 20, 45]));
        const to = plus(from, pick([12, 25, 38, 64]));
        const saved = await freezeMembership(pool as any, HOLDS, { actor: ownerActor, membershipId: who.membershipId, startOn: from, endOn: to, reason: 'travel', billingMode: what === 'shift' ? 'shift' : 'keep_day_prorate' } as any);
        assert.equal(saved.status, 201, told(''));
        who.hold = { from, to, shifts: what === 'shift' };
        did(`${from} to ${to}`);
      } else if (what === 'move') {
        // The first open payment, to a day in the next weeks. The months after it follow.
        if (!untouched || !clear || clear.on !== now.nextBillOn || clear.on < today) continue;
        const to = plus(clear.on, pick([4, 13, 21]));
        const saved = await ask(owner, `/v1/admin/billing/schedules/${who.scheduleId}/decide`, { action: 'move_to', dueOn: clear.on, on: to });
        did(`${clear.on} to ${to}: ${saved.status}`);
        assert.equal(saved.status, 200, told(JSON.stringify(saved.body)));
        who.moved = { from: clear.on, to };
      } else if (what === 'skip' || what === 'once') {
        if (who.hold || who.moved || now.onlyNext || !clear || clear.on !== now.nextBillOn || clear.paid) continue;
        const cents = what === 'skip' ? null : pick([5000, 8000]);
        await pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_amount_cents, skip, created_by) values ($1, $2::date, $3, $4, $5, 'owner@example.test')`,
          [who.membershipId, clear.on, who.price, cents, what === 'skip']);
        if (cents == null) {
          // The months after it move up one place, also those that are paid.
          const place = dueDays(who, clear.on).length;
          for (const [ref, month] of who.monthOf) if (month > place) who.monthOf.set(ref, month - 1);
          who.skipped.add(clear.on);
        }
        else who.once.set(clear.on, cents);
        did(`${clear.on} ${cents}`);
      } else if (what === 'price') {
        const cents = pick([9000, 12000, 15000, 18000]);
        if (cents === now.amountCents) continue;
        const saved = await ask(owner, `/v1/admin/billing/schedules/${who.scheduleId}/price`, { amountCents: cents, expectedCents: now.amountCents, reason: 'Agreed', confirm: true });
        assert.equal(saved.status, 200, told(''));
        who.price = cents;
        who.prices.push(cents);
        did(String(cents));
      } else if (what === 'home') {
        // With the button, or as a load from elsewhere would leave it: the membership still at the first household.
        const to = who.away ? FAMILY : OTHER_HOME;
        const button = random() < 0.6;
        if (button) assert.equal((await call(owner(), 'POST', '/v1/profile/household', { op: 'move', memberId: who.memberId, householdId: to }, { env: { PROFILE_EDIT_ENABLED: '1' } })).status, 200, told(''));
        else await pool.query('update members set family_id = $2 where id = $1', [who.memberId, to]);
        who.away = !who.away;
        did(`${who.away ? 'away' : 'back'}${button ? '' : ', the membership stays'}`);
      } else if (what === 'race') {
        for (const transaction of gateway.transactions.values()) transaction.status = 'settledSuccessfully';
        const can: Array<[string, () => Promise<any>]> = [['close', () => settleDeskBills(pool as any)]];
        if (clear) can.push(['pay', () => take(who, clear)], ['pay', () => take(who, clear, 'check')], [who.away ? 'pay' : 'card', () => take(who, clear, who.away ? 'cash' : 'card')]);
        if (clear && clear.on <= today) can.push(['plain', () => sell(who, [line(Math.min(clear.cents, 5000))], null, 'cash')]);
        if (money.length) {
          const payment = pick(money);
          can.push(['refund', () => refund(payment.ref, payment.left)], ['return', () => bankTakes(payment.ref, payment.left, 'return', today)]);
        }
        const both = [pick(can), pick(can)];
        if (both[0] === both[1] && both[0][0] !== 'pay') continue;
        const done = await Promise.allSettled(both.map(([, act]) => act()));
        // Both can be real payments, and then nobody but staff can say what the second was for.
        if (both.some(([name]) => name === 'plain')) who.looked = true;
        did(both.map(([name], i) => { const out = done[i]; return `${name}:${out.status === 'fulfilled' ? out.value?.status ?? 'done' : `failed ${out.reason?.message}`}`; }).join('+'));
        for (const out of done) assert.ok(out.status === 'fulfilled' && !(out.value?.status >= 500), told(''));
      }
      for (const one of children) await (random() < 0.45 ? catchUp(one) : check(one, what));
    }
    for (const one of children) await catchUp(one);
    // Pay on until every payment made ahead has had its month. Then it adds up to the cent.
    for (const one of children) {
      for (let month = 0; ; month += 1) {
        const { offer, now } = await see(one);
        if (waits(one, now)) break;
        assert.ok(offer, told(`${one.name}: nothing is offered. ${JSON.stringify(now)}`));
        const { kept, most } = await books(one, offer);
        const ahead = (await moneyOf(one)).some(row => row.kept > 0 && paidAhead(one, row, offer));
        if (offer.look.length) one.looked = true;
        // A small rest is not asked about, as above.
        if (!ahead && ((kept - most) * 10 < offer.cents || one.looked)) break;
        assert.ok(month < 12, told(`${one.name}: ${kept} kept for ${most}, and nobody can say why`));
        assert.equal((await take(one, offer)).status, 201, told(''));
      }
    }
  });
}
