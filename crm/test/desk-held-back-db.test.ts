/**
 * A month paid at the desk whose money went back, and a hold over the day it was due.
 *
 * - Nothing is kept for it: nobody paid it, so the hold does what it does to a month nobody ever
 *   paid. Whichever came first, the desk is offered the same, and so is the month after it.
 * - Part of it is kept: the month was paid, and only what went back is owed. The hold does not take
 *   that away. It is taken after the hold, and then the next month.
 * - A month whose day is before the hold can be taken while the hold runs (desk-rules-db.test.ts).
 */
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { chicagoToday } from '../src/dates.ts';
import { settleDeskBills } from '../src/desk-settle.ts';
import { resumeMembership } from '../src/membership-lifecycle.ts';
import { at, bankTakes, byCard, cash, deskMonths, hold, items, lists, membership, next, offered, owner, ownerActor, paid, refOf, refund, schedule, shown, takeOffered } from './desk-months.ts';
import { allowRefunds, call, gateway, MEMBER, pool } from './money-desk.ts';

deskMonths('crm_desk_held_back_test');
beforeEach(async () => { await pool.query(`update members set status = 'active', hold_reason = null, hold_resume_on = null where id = $1`, [MEMBER]); });

const close = () => settleDeskBills(pool as any);
const kept = async () => (await pool.query('select coalesce(sum(amount_cents), 0)::int as cents from manual_payments')).rows[0].cents;
const pipeline = async (what: 'hold' | 'resume', body: Record<string, unknown> = {}) => {
  const res = await call(owner(), 'POST', `/v1/members/pipeline/${what}`, { memberId: MEMBER, ...body }, { env: { MEMBERS_PIPELINE_WRITE_ENABLED: '1' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
};
const resume = async (body: Record<string, unknown> = {}) => {
  const res = await resumeMembership(pool as any, { MEMBERSHIP_LIFECYCLE_ENABLED: '1' } as any, { actor: ownerActor, membershipId: membership, ...body } as any);
  assert.equal(res.status, 200, JSON.stringify(res.body));
};
/** The bill date, and what the desk is offered. The same before the bills are closed and after it. */
const look = async (): Promise<unknown[]> => {
  const before = await shown();
  await close();
  assert.deepEqual(await shown(), before);
  return before;
};

type Way = 'refunded' | 'returned' | 'two parts returned';
/** The month is paid and closed on its day, and all of it goes back. */
async function pay(way: Way, how: 'cash' | 'card' = 'cash'): Promise<string[]> {
  if (way === 'two parts returned') assert.equal((await cash(null, 5000)).status, 201);
  assert.ok((await (how === 'cash' ? cash : byCard)('2026-11-19', way === 'two parts returned' ? 10000 : 15000)).status < 300);
  assert.deepEqual((await items()).map(row => row.slice(0, 2)), [['2026-11-19', 'settled']]);
  for (const transaction of gateway.transactions.values()) transaction.status = 'settledSuccessfully';
  return (await paid()).map(row => row.ref);
}
async function giveBack(refs: string[], way: Way, on: string): Promise<void> {
  const cents = (await paid()).map(row => [row.ref, row.cents] as const);
  for (const [ref, all] of cents.filter(([one]) => refs.includes(one))) {
    if (way === 'refunded') assert.equal((await refund(ref, all)).status, 201);
    else assert.equal(await bankTakes(ref, all, 'return', on), all);
  }
}

type Hold = { start: () => Promise<unknown>; end?: { on: string; how: () => Promise<unknown> }; looks: string[] };
const HOLDS: Record<string, Hold> = {
  'a Pipeline hold to a day': { start: () => pipeline('hold', { reason: 'travel', resumeOn: '2026-12-31' }), looks: ['2026-11-25', '2026-12-31', '2027-01-20'] },
  'a Pipeline hold, resumed on its day': { start: () => pipeline('hold', { reason: 'travel', resumeOn: '2026-12-31' }), end: { on: '2026-12-31', how: () => pipeline('resume') }, looks: ['2026-11-25', '2026-12-31', '2027-01-20'] },
  'a Pipeline hold, resumed early': { start: () => pipeline('hold', { reason: 'travel', resumeOn: '2026-12-31' }), end: { on: '2026-12-05', how: () => pipeline('resume') }, looks: ['2026-11-25', '2026-12-05', '2026-12-20'] },
  'a Pipeline hold with no last day, resumed': { start: () => pipeline('hold', { reason: 'injury' }), end: { on: '2027-01-02', how: () => pipeline('resume') }, looks: ['2027-01-02', '2027-01-20'] },
  'a Pipeline hold placed by mistake, resumed the same day': { start: () => pipeline('hold', { reason: 'travel', resumeOn: '2026-12-31' }), end: { on: '2026-11-19', how: () => pipeline('resume') }, looks: ['2026-11-19', '2026-11-25'] },
};
for (const mode of ['shift', 'skip', 'keep_day_prorate']) {
  HOLDS[`a hold (${mode})`] = { start: () => hold('2026-11-19', '2026-12-30', mode), looks: ['2026-11-25', '2026-12-31', '2027-01-20'] };
  HOLDS[`a short hold (${mode})`] = { start: () => hold('2026-11-19', '2026-12-03', mode), looks: ['2026-11-25', '2026-12-04', '2026-12-21'] };
  HOLDS[`a hold ended early (${mode})`] = { start: () => hold('2026-11-19', '2026-12-30', mode), end: { on: '2026-12-05', how: () => resume() }, looks: ['2026-11-25', '2026-12-05', '2026-12-20'] };
}

/** What the desk is told on each day once the money is back, and the days and amounts of the next three payments. */
async function tell({ start, end, looks }: Hold, giveItBack: null | (() => Promise<void>), order: 'first the money' | 'first the hold' | 'after the hold' = 'first the money', months = 3): Promise<{ told: unknown[]; taken: string[] }> {
  const told: unknown[] = [];
  if (order === 'first the money') await giveItBack?.();
  await start();
  if (order === 'first the hold') await giveItBack?.();
  for (const day of looks) {
    at(day);
    if (end?.on === day) await end.how();
    if (order === 'after the hold') {
      if (day === looks.at(-2)) await giveItBack!();
      if (day < looks.at(-2)!) continue;
    }
    told.push([day, ...await look()]);
  }
  const taken: string[] = [];
  for (let month = 0; month < months; month += 1) { taken.push(await takeOffered()); await close(); }
  return { told, taken };
}

let later: null | (() => Promise<void>) = null;
/** Back to the first day, with nothing paid. */
async function startAgain(): Promise<void> {
  for (const table of ['membership_freezes', 'holds', 'manual_payments', 'billing_gateway_claims', 'recurring_billing_items', 'billing_charge_ledger', 'recurring_billing_runs', 'audit_log']) await pool.query(`delete from ${table}`);
  await pool.query(`update members set status = 'active', hold_reason = null, hold_resume_on = null where id = $1`, [MEMBER]);
  await pool.query(`update memberships set status = 'active', next_bill_on = '2026-11-19', anchor_day = 19 where id = $1`, [membership]);
  await pool.query(`update imported_billing_schedules set crm_next_bill_on = '2026-11-19', crm_billed_through_on = null where id = $1`, [schedule]);
  at('2026-11-19');
}

for (const [name, one] of Object.entries(HOLDS)) {
  // Every way for the usual holds, and one for the odd ones.
  const usual = /resumed early|shift|on its day/.test(name) && !name.includes('short');
  for (const order of ['first the money', 'first the hold', 'after the hold'] as const) {
    for (const way of (usual ? ['refunded', 'returned', 'two parts returned'] : ['returned']) as Way[]) {
      test(`${name}; the month is ${way}, ${order}: the same as a month nobody ever paid`, async () => {
        await allowRefunds();
        const refs = await pay(way, way === 'refunded' ? 'card' : 'cash');
        const got = await tell(one, () => giveBack(refs, way, chicagoToday()), order);
        assert.equal(await kept(), 45000);
        // Nothing is left on the Billing run page or on the family page.
        const { attention, family } = await lists();
        assert.deepEqual([attention, family], [[], 0]);
        await startAgain();
        const want = await tell(one, null);
        // With no hold left, the month is on the list of open bills and the bill date is the one after it. The desk is offered the same.
        const about = (told: unknown[]) => (name.includes('by mistake') ? (told as unknown[][]).map(row => row[3]) : told).slice(-got.told.length);
        assert.deepEqual(about(got.told), about(want.told));
        assert.deepEqual(got.taken, want.taken);
      });
    }

    for (const way of (usual ? ['the bank takes part of it', 'it was paid in two parts and one is refunded'] : ['it was paid in two parts and one is returned'])) {
      test(`${name}; ${way}, ${order}: that much is taken after the hold, and nothing else changes`, async () => {
        await allowRefunds();
        const refs = await pay(way === 'the bank takes part of it' ? 'returned' : 'two parts returned');
        const part = way === 'the bank takes part of it' ? refs[0] : (await paid()).find(row => row.cents === 5000)!.ref;
        await tell({ ...one, start: async () => {
          const back = async () => { if (way.endsWith('refunded')) assert.equal((await refund(part, 5000)).status, 201); else assert.equal(await bankTakes(part, 5000, 'return', chicagoToday()), 5000); };
          if (order === 'first the money') await back();
          await one.start();
          if (order === 'first the hold') await back();
          else if (order === 'after the hold') later = back;
        }, looks: one.looks.slice(0, -1) }, null, 'first the money', 0);
        await later?.();
        later = null;
        const [nextOn, , offer] = await look();
        assert.equal(offer, '2026-11-19 5000');
        assert.equal(await takeOffered(), '2026-11-19 5000');
        await close();
        const after = [nextOn, await shown()];
        at(one.looks.at(-1)!);
        const taken = [await takeOffered(), await takeOffered()];
        assert.equal(await kept(), 45000);

        await startAgain();
        await pay('returned');
        await tell({ ...one, looks: one.looks.slice(0, -1) }, null, 'first the money', 0);
        const now = await shown();
        assert.deepEqual(after, [now[0], now]);
        at(one.looks.at(-1)!);
        assert.deepEqual(taken, [await takeOffered(), await takeOffered()]);
      });
    }
  }
}
const DAYS = ['2026-11-19', '2026-12-30'] as const;
for (const mode of ['shift', 'keep_day_prorate']) {
  const after = mode === 'shift' ? '2026-12-31' : '2027-01-19';
  const second = mode === 'shift' ? '2027-01-31' : '2027-02-19';

  test(`part of the month is left, and nothing is taken during the hold (${mode})`, async () => {
    const [ref] = await pay('returned');
    await hold(...DAYS, mode);
    await bankTakes(ref, 5000, 'return', '2026-11-19');
    at('2026-11-25');
    assert.deepEqual([await offered(), (await next()).deskOpen.why, (await cash('2026-11-19', 5000)).status], [null, 'On hold.', 409]);
    // Then the rest goes back as well: nobody paid the month.
    await bankTakes(ref, 10000, 'return', '2026-11-25');
    assert.deepEqual(await look(), [after, 'due', `${after} 15000`]);
    assert.equal(await takeOffered(), `${after} 15000`);
  });

  test(`the price changed since: the month after the hold costs today's price (${mode})`, async () => {
    const [ref] = await pay('returned');
    await pool.query('update imported_billing_schedules set amount_cents = 17000');
    await hold(...DAYS, mode);
    await bankTakes(ref, 15000, 'return', '2026-11-19');
    at('2027-01-20');
    assert.equal((await look())[2], `${after} 17000`);
  });

  test(`the next month was paid ahead: it stays the month after, and the refunded one is asked for only if the hold moved it (${mode})`, async () => {
    const [ref] = await pay('returned');
    assert.equal(await takeOffered(), '2026-12-19 15000');
    await hold(...DAYS, mode);
    await bankTakes(ref, 15000, 'return', '2026-11-19');
    // A hold that skips months passed the refunded one, so nothing is asked before the month after the paid one.
    if (mode === 'shift') {
      assert.deepEqual(await look(), [after, 'due', `${after} 15000`]);
      assert.equal(await takeOffered(), `${after} 15000`);
    } else {
      assert.deepEqual(await look(), [after, 'paid', `${second} 15000`]);
      assert.equal(await takeOffered(), `${second} 15000`);
    }
    const third = mode === 'shift' ? '2027-02-28' : '2027-03-19';
    assert.equal(await offered(), `${third} 15000`);
    at('2027-01-31');
    await close();
    assert.deepEqual([await offered(), await kept()], [`${third} 15000`, 30000]);
    assert.ok((await paid()).some(row => row.on === second));
  });

  test(`the months after the hold are paid, and then the first one goes back (${mode})`, async () => {
    const [ref] = await pay('returned');
    await hold(...DAYS, mode);
    // A hold that counts days moved the month after the paid one.
    const paidOn = mode === 'shift' ? '2027-01-30' : '2027-01-19';
    at(paidOn);
    assert.equal(await takeOffered(), `${paidOn} 15000`);
    await close();
    await bankTakes(ref, 15000, 'return', paidOn);
    const day = mode === 'shift' ? '2027-02-28' : '2027-02-19';
    // The hold passed that month. The other kind moved it, so one more payment is owed.
    if (mode === 'shift') assert.equal(await takeOffered(), '2026-11-19 15000');
    assert.deepEqual(await look(), [day, 'due', `${day} 15000`]);
    const { attention, family } = await lists();
    assert.deepEqual([attention, family], [[], 0]);
  });

  test(`staff picked another day after the hold, and the money goes back: that day stays (${mode})`, async () => {
    const [ref] = await pay('returned');
    await hold(...DAYS, mode);
    const was = (await next()).nextBillOn;
    const moved = await call(owner(), 'POST', `/v1/admin/billing/schedules/${schedule}/decide`, { action: 'move_to', dueOn: was, on: '2027-02-05' });
    assert.equal(moved.status, 200);
    await bankTakes(ref, 15000, 'return', '2026-11-19');
    at('2027-01-10');
    await close();
    if (mode === 'shift') assert.equal(await takeOffered(), '2026-11-19 15000');
    assert.deepEqual(await look(), ['2027-02-05', 'due', '2027-02-05 15000']);
  });

  test(`two months inside a hold saved late, both given back (${mode})`, async () => {
    const [first] = await pay('returned');
    at('2026-12-19');
    assert.equal(await takeOffered(), '2026-12-19 15000');
    await close();
    const other = await refOf('2026-12-19');
    await hold('2026-11-15', '2026-12-30', mode);
    await bankTakes(first, 15000, 'return', '2026-12-19');
    await close();
    await bankTakes(other, 15000, 'return', '2026-12-19');
    at('2027-01-20');
    const day = mode === 'shift' ? '2027-01-04' : '2027-01-19';
    assert.deepEqual(await look(), [day, 'due', `${day} 15000`]);
  });

  test(`somebody is saving a hold while the bank takes the month back: neither waits for the other (${mode})`, async () => {
    const [ref] = await pay('returned');
    await hold(...DAYS, mode);
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`membership-hold:${membership}`]);
      await client.query('select 1 from imported_billing_schedules where id = $1 for update', [schedule]);
      assert.equal(await bankTakes(ref, 15000, 'return', '2026-11-19'), 15000);
      await client.query('commit');
    } finally { client.release(); }
    // The next look at the desk's bills does it.
    await close();
    assert.deepEqual(await shown(), [after, 'due', `${after} 15000`]);
  });
}

/**
 * The month after the hold is paid as well, and then the first one goes back. That payment stays with
 * the month it was taken for, however the first one was paid, and nothing is taken twice.
 */
type First = 'as an ordinary sale' | 'from the profile' | 'half and half';
async function payFirst(first: First): Promise<string[]> {
  if (first !== 'from the profile') assert.equal((await cash(null, first === 'half and half' ? 5000 : 15000)).status, 201);
  if (first !== 'as an ordinary sale') assert.equal((await cash('2026-11-19', first === 'half and half' ? 10000 : 15000)).status, 201);
  await close();
  assert.deepEqual((await items()).map(row => row.slice(0, 2)), [['2026-11-19', 'settled']]);
  return (await paid()).map(row => row.ref);
}
const LENGTHS = {
  'one bill day': { last: '2026-12-03', resume: '2026-12-04', months: { shift: ['2026-12-04', '2027-01-04', '2027-02-04'], skip: ['2026-12-19', '2027-01-19'] } },
  'two bill days': { last: '2027-01-10', resume: '2027-01-11', months: { shift: ['2027-01-11', '2027-02-11', '2027-03-11'], skip: ['2027-01-19', '2027-02-19'] } },
};
for (const [length, { last, resume: back, months }] of Object.entries(LENGTHS)) {
  for (const kind of ['Pipeline', 'skip', 'keep_day_prorate', 'shift'] as const) {
    for (const order of ['hold, ahead, back', 'ahead, back, hold', 'ahead, hold, back'] as const) {
      for (const first of ['as an ordinary sale', 'from the profile', 'half and half'] as First[]) {
        for (const way of (first === 'half and half' ? ['returned'] : ['refunded', 'returned']) as Way[]) {
          test(`a ${kind} hold over ${length}; the first month paid ${first} is ${way} (${order}): the payment for the next month stays with it`, async () => {
            await allowRefunds();
            const refs = await payFirst(first);
            const steps: Record<string, () => Promise<unknown>> = {
              hold: () => (kind === 'Pipeline' ? pipeline('hold', { reason: 'travel', resumeOn: back }) : hold('2026-11-19', last, kind)),
              ahead: async () => { if (order.startsWith('hold')) at(back); await takeOffered(); await close(); },
              back: () => giveBack(refs, way, chicagoToday()),
            };
            for (const step of order.split(', ')) await steps[step]();
            at(back);
            await close();
            assert.equal(await kept(), 15000);
            const [one, two, three] = kind === 'shift' ? months.shift : months.skip;
            // A hold that counts days moved the first month, so that one is still owed. The others passed it.
            if (kind === 'shift') {
              assert.deepEqual(await look(), [one, 'due', `${one} 15000`]);
              assert.equal(await takeOffered(), `${one} 15000`);
              assert.equal(await offered(), `${three} 15000`);
            } else assert.deepEqual(await look(), [one, 'paid', `${two} 15000`]);
            assert.equal((await cash(kind === 'shift' ? two : one)).status, 409);
            // Then a payment for every month that comes, up to the middle of March.
            at('2027-03-15');
            await close();
            for (let offer = await offered(); offer && offer.slice(0, 10) <= '2027-03-15'; offer = await offered()) { await takeOffered(); await close(); }
            const owed = kind === 'shift' ? (length === 'one bill day' ? 4 : 3) : (length === 'one bill day' ? 3 : 2);
            assert.equal(await kept(), owed * 15000);
            const { attention, family } = await lists();
            assert.deepEqual([attention, family], [[], 0]);
          });
        }
      }
    }
  }
}

for (const first of ['as an ordinary sale', 'from the profile'] as First[]) {
  for (const kind of ['shift', 'skip'] as const) {
    test(`the first month paid ${first} goes back, and then the ${kind} hold ends early: the month paid ahead follows`, async () => {
      const refs = await payFirst(first);
      await takeOffered();
      await hold('2026-11-19', '2027-01-10', kind);
      await giveBack(refs, 'returned', '2026-11-19');
      at('2026-12-05');
      await resume();
      const days = kind === 'shift' ? ['2026-12-05', '2027-02-05'] : ['2026-12-19', '2027-01-19'];
      if (kind === 'shift') assert.equal(await takeOffered(), `${days[0]} 15000`);
      assert.equal(await offered(), `${days[1]} 15000`);
      at('2027-02-10');
      await close();
      for (let offer = await offered(); offer && offer.slice(0, 10) <= '2027-02-10'; offer = await offered()) { await takeOffered(); await close(); }
      assert.equal(await kept(), kind === 'shift' ? 45000 : 30000);
    });
  }
}

for (const last of ['2026-12-03', '2027-01-10']) {
  test(`a price set for the refunded month and one for the month after it both go along when the hold moves them (to ${last})`, async () => {
    const set = (day: string, cents: number) => pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_amount_cents, created_by) values ($1, $2::date, 15000, $3, 'owner@example.test')`, [membership, day, cents]);
    await set('2026-11-19', 5000);
    await set('2026-12-19', 7000);
    assert.equal(await takeOffered(), '2026-11-19 5000');
    await close();
    await bankTakes((await paid())[0].ref, 5000, 'return', '2026-11-19');
    await hold('2026-11-19', last, 'shift');
    const [one, two, three] = last === '2026-12-03' ? LENGTHS['one bill day'].months.shift : LENGTHS['two bill days'].months.shift;
    at(two);
    assert.deepEqual([await takeOffered(), await takeOffered(), await takeOffered()], [`${one} 5000`, `${two} 7000`, `${three} 15000`]);
  });
}

test('a hold that skips the refunded month and then one that moves the next: the payment for the next month goes along once', async () => {
  const refs = await payFirst('as an ordinary sale');
  await takeOffered();
  await hold('2026-11-19', '2026-12-03', 'skip');
  await giveBack(refs, 'returned', '2026-11-19');
  assert.deepEqual(await look(), ['2026-12-19', 'paid', '2027-01-19 15000']);
  at('2026-12-10');
  await hold('2026-12-10', '2026-12-31', 'shift');
  assert.deepEqual(await look(), ['2027-01-10', 'paid', '2027-02-10 15000']);
});

test('both holds are there when the money goes back: the payment for the next month goes along once', async () => {
  const refs = await payFirst('as an ordinary sale');
  await takeOffered();
  await hold('2026-11-19', '2026-12-03', 'skip');
  at('2026-12-10');
  await hold('2026-12-10', '2026-12-31', 'shift');
  await giveBack(refs, 'returned', '2026-12-10');
  assert.deepEqual(await look(), ['2027-01-10', 'paid', '2027-02-10 15000']);
});
