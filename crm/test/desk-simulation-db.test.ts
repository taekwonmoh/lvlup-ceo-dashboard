/**
 * Two children paid for at the desk for months, with everything that can happen to them in one
 * random order: payments from the profile by cash and card, ordinary part payments, refunds whole
 * and in part, bank returns, credits, holds, moved days, and new prices. The numbers are the same
 * every time. After every step the books are added up without asking the code that is tested:
 *
 * - the desk is offered the same before the months are closed and after it;
 * - a month that is open is offered at its price less what is kept for it;
 * - no payment is used for more than the school got for it, and no credit is used at all;
 * - once everything offered is taken, every month is paid once, for one price, or was on hold.
 *
 * DESK_SIM_FROM and DESK_SIM_TO run other seeds: DESK_SIM_FROM=1 DESK_SIM_TO=400.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { upcomingBill } from '../src/billing-price.ts';
import { moveBillingDay } from '../src/billing-schedule.ts';
import { settleDeskBills } from '../src/desk-settle.ts';
import { freezeMembership } from '../src/membership-lifecycle.ts';
import { withTx } from '../src/query.ts';
import { ask, at, bankTakes, card, code, credit, desk, deskMonths, dice, fresh, membership, owner, ownerActor, refund, schedule } from './desk-months.ts';
import { allowRefunds, FAMILY, gateway, MEMBER, pool } from './money-desk.ts';

deskMonths('crm_desk_simulation_test');

const FROM = Number(process.env.DESK_SIM_FROM || 1);
const TO = Number(process.env.DESK_SIM_TO || 24);
const OTHER = '00000000-0000-4000-8000-0000000000c9';

type Child = { name: string; memberId: string; membershipId: string; scheduleId: string; price: number; prices: number[]; holds: Array<{ from: string; until: string; shifts: boolean }> };
let sibling = '';

const plusDays = (day: string, days: number) => new Date(Date.parse(day) + days * 86400000).toISOString().slice(0, 10);
const monthNumber = (day: string) => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7));
const num = async (sql: string, args: unknown[] = []) => Number((await pool.query(sql, args)).rows[0].n);

async function secondChild(): Promise<{ membershipId: string; scheduleId: string }> {
  if (!sibling) {
    await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status) values ($1, $2, 'waunakee', 'Sky', 'Sample', 'active')`, [OTHER, FAMILY]);
    const plan = (await pool.query(`insert into plans (location_id, name, program, amount_cents, interval, public_sale) values ('waunakee', 'Tigers', 'taekwondo', 12100, 'monthly', true) returning id`)).rows[0].id;
    sibling = (await pool.query(`insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on, autopay_method, anchor_day)
      values ($1, 'waunakee', $2, 'active', 'gymdesk', '2026-11-24', '2026-11-24', '2026-11-24', 'card', 24) returning id::text as id`, [FAMILY, plan])).rows[0].id;
    await pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [sibling, OTHER]);
  }
  await pool.query(`update memberships set status = 'active', next_bill_on = '2026-11-24', anchor_day = 24 where id = $1`, [sibling]);
  const scheduleId = (await pool.query(`insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, payment_method_type, crm_next_bill_on, source, crm_date_owned)
    values ('waunakee', 'waunakee', 'crm:2', $1, 'Tigers', 12100, 'monthly', 'active', 'card', '2026-11-24', 'crm', true) returning id::text as id`, [sibling])).rows[0].id;
  return { membershipId: sibling, scheduleId };
}

type Money = { ref: string; tiedOn: string | null; kept: number; counts: number };
/**
 * This child's payments from the ledger. `counts` is what the school got for a payment: what is
 * kept, and what staff gave back of it as a favor, unless they gave all of it back.
 */
async function moneyOf(child: Child): Promise<Money[]> {
  const rows = (await pool.query(
    `select o.payment_ref::text as ref, o.period_on::text as on, r.entry_type as type, r.amount_cents as cents
       from manual_payments o join manual_payments r on o.payment_ref in (r.payment_ref, r.refund_of)
      where o.entry_type = 'payment' and o.member_id = $1 order by r.recorded_at, r.entry_type <> 'payment'`, [child.memberId])).rows;
  const all = new Map<string, Money & { favor: number }>();
  for (const row of rows) {
    const one = all.get(row.ref) || { ref: row.ref, tiedOn: row.on, kept: 0, counts: 0, favor: 0 };
    all.set(row.ref, one);
    one.kept += Number(row.cents);
    if (row.type === 'refund') one.favor = one.kept > 0 ? one.favor - Number(row.cents) : 0;
    one.counts = one.kept + one.favor;
  }
  return [...all.values()];
}

for (let seed = FROM; seed <= TO; seed += 1) {
  test(`everything that can happen at the desk, in a random order: ${seed}`, async () => {
    await allowRefunds();
    const roll = dice(seed * 7919 + 13);
    const pick = <T>(list: T[]): T => list[Math.floor(roll() * list.length)];
    const children: Child[] = [
      { name: 'A', memberId: MEMBER, membershipId: membership, scheduleId: schedule, price: 15000, prices: [15000], holds: [] },
      { name: 'B', memberId: OTHER, ...(await secondChild()), price: 12100, prices: [12100], holds: [] },
    ];
    const log: string[] = [];
    let today = '2026-11-10';
    let credits = 0;
    /** Given back from a first part before the rest was paid. The month is not paid yet, so that is asked for with the rest. */
    const early = new Map<string, number>();
    at(today);

    const seen = async (child: Child) => {
      const now = await upcomingBill(pool as any, ownerActor, child.membershipId) as any;
      const bill = now.deskBill || now.deskAhead;
      const open = now.deskBill ? now.deskOpen : now.deskAhead;
      return { now, offer: bill ? { on: open.dueOn as string, cents: bill.amountCents as number, paid: open.paidCents as number, look: open.look as unknown[] } : null };
    };
    const take = (child: Child, on: string | null, cents: number, byCard = false) => {
      const one = { memberId: child.memberId, locationId: 'waunakee', expectedTotalCents: cents, lineItems: [{ kind: 'misc', category: 'tuition', description: 'Tuition', amountCents: cents, qty: 1 }], ...(on ? { due: { scheduleId: child.scheduleId, dueOn: on, looked: true } } : {}) };
      const key = `simulated-${fresh()}000000000`;
      return byCard ? ask(desk, '/v1/pos/charge', { ...one, paymentMethodId: card, idempotencyKey: key })
        : ask(owner, '/v1/pos/manual-payment', { ...one, method: 'cash', register: true, saleKey: key, confirmDuplicate: true });
    };
    const story = () => log.join(' | ');
    const onHold = (child: Child, day: string) => child.holds.some(hold => day >= hold.from && day <= hold.until);

    /** The offer does not change when the months are closed, and fits what is kept for that month. */
    const check = async (child: Child) => {
      const before = (await seen(child)).offer;
      await settleDeskBills(pool as any);
      const { offer, now } = await seen(child);
      assert.deepEqual(offer, before, `${child.name}: another offer after the months were closed. ${story()}`);
      if (offer) assert.ok(offer.cents > 0 && offer.cents + offer.paid <= Math.max(...child.prices), `${child.name}: ${JSON.stringify(offer)}. ${story()}`);
      // Nobody has paid for it, so it costs today's price. One whose money went back is owed what went back.
      if (offer && !offer.paid && !offer.look.length) {
        const touched = await num(
          `select (select count(*) from recurring_billing_items where schedule_id = $1 and bill_date = $3::date)
                + (select count(*) from manual_payments where membership_id = $2 and period_on = $3::date) as n`, [child.scheduleId, child.membershipId, offer.on]);
        // A month paid ahead that a hold is going to move is still saved under its old day.
        if (!touched) assert.ok(child.holds.length ? child.prices.includes(offer.cents) : offer.cents === child.price, `${child.name}: ${JSON.stringify(offer)}. ${story()}`);
      }
      const used = (await pool.query(`select x->>'ref' as ref, sum((x->>'cents')::int)::int as cents from recurring_billing_items i, jsonb_array_elements(i.settled_with) x where i.schedule_id = $1 group by 1`, [child.scheduleId])).rows;
      const money = await moneyOf(child);
      for (const { ref, cents } of used) assert.ok(cents <= (money.find(row => row.ref === ref)?.counts ?? 0), `${child.name}: ${cents} of a payment is used, and that is more than there is. ${JSON.stringify(money)} ${story()}`);
      assert.equal(await num('select coalesce(sum(remaining_cents), 0)::int as n from tuition_credits'), credits, `a credit was used at the desk. ${story()}`);
      return { offer, now };
    };

    /** Take all that is owed up to today, and then look at every month. */
    const settleUp = async (child: Child) => {
      let turns = 0;
      for (;;) {
        const { offer, now } = await check(child);
        // Only a hold that is still open leaves nothing to take.
        if (!offer) { assert.match(now.deskOpen?.why || '', /hold/i, `${child.name}: nothing is offered. ${JSON.stringify(now)} ${story()}`); return; }
        const closed = (await pool.query(`select bill_date::text as on, settled_with from recurring_billing_items where schedule_id = $1 and status = 'settled'`, [child.scheduleId])).rows;
        const money = await moneyOf(child);
        const used = new Set(closed.flatMap(bill => bill.settled_with.map((part: any) => part.ref)));
        const months = new Map<string, number>(closed.map(bill => [bill.on, 0]));
        // A favor on a payment the bank took the rest of. When the month was given back whole after that, all of it was asked for again.
        const lost = money.reduce((sum, row) => sum + (row.kept ? Math.min(row.counts, early.get(row.ref) || 0) : row.counts), 0);
        for (const one of money.filter(row => row.counts > 0 && !used.has(row.ref))) months.set(one.tiedOn || offer.on, (months.get(one.tiedOn || offer.on) || 0) + one.counts);
        for (const bill of closed) for (const part of bill.settled_with) {
          const one = money.find(row => row.ref === part.ref);
          // One that paid two months counts for each of them. A favor before or after the month was closed is the same.
          const twice = closed.filter(other => other.settled_with.some((row: any) => row.ref === part.ref)).length > 1;
          if (one) months.set(bill.on, months.get(bill.on)! + (twice ? Number(part.cents) : one.counts));
        }
        const wholly = [...months].every(([, cents]) => cents >= Math.min(...child.prices));
        if (offer.on > today && offer.paid === 0 && [...months.keys()].every(day => day < offer.on) && wholly) {
          const days = [...months.keys()].sort();
          assert.equal(new Set(days.map(monthNumber)).size, days.length, `${child.name}: a month was taken twice: ${days}. ${story()}`);
          for (const [day, cents] of months) {
            const fits = child.prices.length > 1 ? cents - lost <= Math.max(...child.prices) : cents === child.price || (cents > child.price && cents - lost <= child.price);
            assert.ok(fits, `${child.name}: ${day} has ${cents}. ${story()}`);
          }
          assert.equal([...months.values()].reduce((sum, cents) => sum + cents, 0), money.reduce((sum, row) => sum + row.counts, 0), `${child.name}: money that is on no month. ${JSON.stringify([[...months], money])} ${story()}`);
          if (!child.holds.some(hold => hold.shifts)) {
            // Months paid ahead are only put on their new days when the hold's day comes, so they are counted.
            const first = child.name === 'A' ? '2026-11-19' : '2026-11-24';
            const all = Array.from({ length: monthNumber(offer.on) - monthNumber(first) }, (_, index) => monthNumber(first) + index);
            // A month paid before its day was moved had its own day.
            const dayIn = (number: number) => days.find(day => monthNumber(day) === number)
              || `${Math.floor((number - 1) / 12)}-${String(((number - 1) % 12) + 1).padStart(2, '0')}-${offer.on.slice(8)}`;
            const free = all.filter(number => !onHold(child, dayIn(number)));
            assert.equal(days.length, free.length, `${child.name}: ${days} are paid, before ${offer.on}. ${story()}`);
          }
          return;
        }
        assert.ok(turns < 14, `${child.name}: still owes ${JSON.stringify(offer)} after ${turns} payments, months ${JSON.stringify([...months])}. ${story()}`);
        const res = await take(child, offer.on, offer.cents);
        log.push(`(${child.name} ${offer.on} ${offer.cents}${offer.look.length ? ' looked' : ''})`);
        assert.equal(res.status, 201, `${code(res)}. ${story()}`);
        turns += 1;
      }
    };

    for (let step = 0; step < 18; step += 1) {
      const child = pick(children);
      const what = pick(['pay', 'pay', 'pay', 'card', 'part', 'part', 'returned', 'returned in part', 'refunded', 'refunded', 'favor', 'later', 'later', 'credit', 'hold', 'move', 'price']);
      const { now, offer } = await seen(child);
      if (what === 'pay' || what === 'card') {
        if (!offer || offer.look.length) continue;
        const res = await take(child, offer.on, offer.cents, what === 'card');
        log.push(`${child.name} ${what} ${offer.on} ${offer.cents}`);
        assert.ok(res.status < 300, `${code(res)}. ${story()}`);
      } else if (what === 'part') {
        // Rung up as an ordinary sale. Too early, it could be for another month, and staff are asked.
        if (!offer || offer.on > today || offer.look.length) continue;
        const cents = Math.min(offer.cents, pick([2000, 5000, 15000]));
        assert.equal((await take(child, null, cents)).status, 201, story());
        log.push(`${child.name} part ${cents}`);
      } else if (what === 'later') {
        today = plusDays(today, pick([6, 14, 27, 33]));
        at(today);
        log.push(`today ${today}`);
      } else if (what === 'credit') {
        const cents = pick([5000, 15000, 20000]);
        await credit(cents);
        credits += cents;
        log.push(`credit ${cents}`);
      } else if (what === 'hold') {
        if (child.holds.length) continue;
        const from = plusDays(today, pick([1, 8, 20, 45]));
        const until = plusDays(from, pick([12, 25, 38, 64]));
        const mode = pick(['keep_day_prorate', 'keep_day_prorate', 'shift']);
        const res = await freezeMembership(pool as any, { MEMBERSHIP_LIFECYCLE_ENABLED: '1' } as any, { actor: ownerActor, membershipId: child.membershipId, startOn: from, endOn: until, reason: 'travel', billingMode: mode } as any);
        assert.equal(res.status, 201, story());
        child.holds.push({ from, until, shifts: mode === 'shift' });
        log.push(`${child.name} hold ${mode} ${from} ${until}`);
      } else if (what === 'move') {
        const due = now.nextBillOn as string;
        const to = plusDays(due, pick([-6, -3, 4, 9]));
        if (child.holds.length || to < today || to.slice(0, 7) !== due.slice(0, 7)) continue;
        await withTx(pool as any, client => moveBillingDay(client, { scheduleId: child.scheduleId, from: due, to }));
        log.push(`${child.name} move ${due} to ${to}`);
      } else if (what === 'price') {
        const cents = pick([9000, 12000, 15000, 18000]);
        if (cents === now.amountCents) continue;
        const res = await ask(owner, `/v1/admin/billing/schedules/${child.scheduleId}/price`, { amountCents: cents, expectedCents: now.amountCents, reason: 'New price', confirm: true });
        assert.equal(res.status, 200, story());
        child.price = cents;
        child.prices.push(cents);
        log.push(`${child.name} price ${cents}`);
      } else {
        const has = (await moneyOf(child)).filter(row => row.kept > 0);
        if (!has.length) continue;
        const one = pick(has);
        const cents = what === 'returned in part' || what === 'favor' ? Math.min(one.kept, pick([1000, 4000])) : one.kept;
        // The bank has settled the card payments by then, so any part of one can go back.
        for (const transaction of gateway.transactions.values()) transaction.status = 'settledSuccessfully';
        if (what === 'favor' && offer?.paid && cents < one.kept) {
          const closed = await num(`select count(*) as n from recurring_billing_items where schedule_id = $1 and status = 'settled' and settled_with @> jsonb_build_array(jsonb_build_object('ref', $2::text))`, [child.scheduleId, one.ref]);
          if (!closed) early.set(one.ref, (early.get(one.ref) || 0) + cents);
        }
        const res = what === 'refunded' || what === 'favor' ? await refund(one.ref, cents) : null;
        if (res) assert.equal(res.status, 201, `${child.name} ${what} ${cents}: ${JSON.stringify(res.body)} ${story()}`);
        else await bankTakes(one.ref, cents, 'return', today);
        log.push(`${child.name} ${what} ${cents}`);
      }
      // Sometimes the family pays right away, and sometimes more happens first.
      for (const one of children) await (roll() < 0.4 ? settleUp(one) : check(one));
    }
    for (const one of children) await settleUp(one);
  });
}
