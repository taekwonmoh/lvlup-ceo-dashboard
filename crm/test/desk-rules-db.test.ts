/**
 * The rules for a month only the desk takes, each with the cases that once broke it:
 *
 * 1. The desk asks for the price of the month less the money still kept for it, never below zero.
 * 2. Money kept for one month is never counted for another one.
 * 3. A month is asked for once. When it is paid, it does not come back.
 * 4. A credit is only used by recurring billing. No bill the desk takes gets one, new or old.
 * 5. The answer is the same before a month is closed and after it.
 * 6. When a payment may be for the month and that is not certain, staff are asked.
 *
 * One thing is not rule 1, on purpose: part of a payment that staff give back is not asked for
 * again. All of it given back is, and so is every cent the bank takes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settleDeskBills } from '../src/desk-settle.ts';
import { at, bankTakes, byCard, cash, code, credit, deskMonths, hold, items, membership, next, offered, paid, refOf, refund, sale, shown, takeOffered } from './desk-months.ts';
import { allowRefunds, FAMILY, pool } from './money-desk.ts';

deskMonths('crm_desk_rules_test');

const creditLeft = async () => (await pool.query('select coalesce(sum(remaining_cents), 0)::int as cents from tuition_credits')).rows[0].cents;
const kept = async () => (await pool.query('select coalesce(sum(amount_cents), 0)::int as cents from manual_payments')).rows[0].cents;
const close = () => settleDeskBills(pool as any);
/** Tuition rung up as an ordinary sale, not from the profile. */
async function plainSale(cents: number): Promise<string> {
  const res = await cash(null, cents);
  assert.equal(res.status, 201);
  return res.body.paymentRef;
}

for (const cents of [5000, 15000, 20000]) {
  for (const back of ['refunded', 'returned', 'returned in part'] as const) {
    for (const when of ['before the payment', 'after the payment', 'after the money went back'] as const) {
      test(`a ${cents / 100} credit from ${when}, and a paid month ${back}: all that is owed is asked for, and the credit waits`, async () => {
        await allowRefunds();
        const owed = back === 'returned in part' ? 1000 : 15000;
        if (when === 'before the payment') await credit(cents);
        assert.equal(await takeOffered(), '2026-11-19 15000');
        if (when === 'after the payment') await credit(cents);
        const ref = await refOf('2026-11-19');
        if (back === 'refunded') assert.equal((await refund(ref, 15000)).status, 201);
        else await bankTakes(ref, owed, 'return', '2026-11-19');
        if (when === 'after the money went back') await credit(cents);
        await close();
        assert.equal(await takeOffered(), `2026-11-19 ${owed}`);
        assert.deepEqual(await shown(), ['2026-12-19', 'due', '2026-12-19 15000']);
        at('2026-12-19');
        await close();
        assert.equal(await takeOffered(), '2026-12-19 15000');
        assert.deepEqual([await creditLeft(), await kept(), (await items()).map(row => row.slice(0, 2))], [cents, 30000, [['2026-11-19', 'settled'], ['2026-12-19', 'settled']]]);
      });
    }
  }
}

for (const back of ['refunded', 'returned', 'returned in part'] as const) {
  for (const how of ['cash', 'card'] as const) {
    for (const later of ['the same day', 'a week later']) {
      test(`a paid month ${back}, then paid in two parts, the first as an ordinary sale: ${how}, ${later}`, async () => {
        await allowRefunds();
        const owed = back === 'returned in part' ? 6000 : 15000;
        await (how === 'cash' ? cash : byCard)('2026-11-19');
        const ref = await refOf('2026-11-19');
        if (back === 'refunded') assert.equal((await refund(ref, 15000)).status, 201);
        else await bankTakes(ref, owed, 'return', '2026-11-19');
        if (later === 'a week later') at('2026-11-26');
        await plainSale(5000);
        assert.deepEqual([await offered(), (await next()).deskOpen.paidCents], [`2026-11-19 ${owed - 5000}`, 5000]);
        assert.equal((await (how === 'cash' ? cash : byCard)('2026-11-19', owed - 5000)).status < 300, true);
        assert.deepEqual(await shown(), ['2026-12-19', 'due', '2026-12-19 15000']);
        assert.equal(await kept(), 15000);
        at('2026-12-19');
        assert.deepEqual([(await next()).deskOpen.look, await takeOffered()], [[], '2026-12-19 15000']);
      });
    }
  }
}

test('a returned month paid again as one ordinary sale is closed, and not asked for a second time', async () => {
  await cash('2026-11-19');
  await bankTakes(await refOf('2026-11-19'), 4000, 'return', '2026-11-24');
  at('2026-11-25');
  await plainSale(4000);
  assert.deepEqual([await shown(), (await items()).map(row => row.slice(0, 2))], [['2026-12-19', 'due', '2026-12-19 15000'], [['2026-11-19', 'settled']]]);
});

test('money the bank took from a month paid ahead, paid again well before its day as an ordinary sale: staff are asked before it is taken again', async () => {
  await cash('2026-11-19');
  await cash('2026-12-19');
  await bankTakes(await refOf('2026-12-19'), 15000, 'return', '2026-11-25');
  at('2026-12-01');
  await plainSale(15000);
  assert.deepEqual([(await next()).deskOpen.look, code(await cash('2026-12-19'))], [[{ on: '2026-12-01', cents: 15000 }], 'look_first']);
});

for (const when of ['before it is closed', 'after it is closed'] as const) {
  const start = async () => { await allowRefunds(); if (when === 'before it is closed') at('2026-11-10'); };
  test(`an ordinary part payment given back whole is owed again, ${when}`, async () => {
    await start();
    const part = await plainSale(5000);
    assert.equal(await takeOffered(), '2026-11-19 10000');
    assert.equal((await refund(part, 5000)).status, 201);
    assert.equal(await takeOffered(), '2026-11-19 5000');
    assert.equal(await offered(), '2026-12-19 15000');
    at('2026-11-20');
    await close();
    assert.deepEqual([await shown(), await kept()], [['2026-12-19', 'due', '2026-12-19 15000'], 15000]);
  });

  test(`a month paid with two ordinary sales, and one of them given back whole, ${when}`, async () => {
    await start();
    const part = await plainSale(5000);
    await plainSale(10000);
    assert.equal(await offered(), '2026-12-19 15000');
    assert.equal((await refund(part, 5000)).status, 201);
    assert.equal(await takeOffered(), '2026-11-19 5000');
    assert.equal(await offered(), '2026-12-19 15000');
  });

  test(`a month paid with one ordinary sale: part of it given back is not asked for, all of it is, ${when}`, async () => {
    await start();
    const all = await plainSale(15000);
    assert.equal((await refund(all, 5000)).status, 201);
    assert.equal(await offered(), '2026-12-19 15000');
    assert.equal((await refund(all, 10000)).status, 201);
    assert.equal(await takeOffered(), '2026-11-19 15000');
    assert.equal(await offered(), '2026-12-19 15000');
  });

  test(`part of a payment is given back as a favor, the bank takes some, and then the rest is given back: ${when}`, async () => {
    await start();
    await cash('2026-11-19');
    const ref = await refOf('2026-11-19');
    assert.equal((await refund(ref, 4000)).status, 201);
    at('2026-11-20');
    if (when === 'after it is closed') await close();
    await bankTakes(ref, 1000, 'return', '2026-11-20');
    assert.equal(await takeOffered(), '2026-11-19 1000');
    assert.equal((await refund(ref, 10000)).status, 201);
    // Only the 10.00 is still here.
    assert.equal(await takeOffered(), '2026-11-19 14000');
    assert.deepEqual([await offered(), await kept()], ['2026-12-19 15000', 15000]);
  });

  for (const which of ['part', 'rest'] as const) {
    test(`a part payment with a favor on it, then the rest, and then the ${which} is given back whole: ${when}`, async () => {
      await start();
      const part = await plainSale(5000);
      assert.equal((await refund(part, 2000)).status, 201);
      assert.equal(await takeOffered(), '2026-11-19 12000');
      const rest = (await paid()).find(row => row.cents === 12000)!.ref;
      assert.equal((await refund(which === 'part' ? part : rest, which === 'part' ? 3000 : 12000)).status, 201);
      assert.equal(await takeOffered(), which === 'part' ? '2026-11-19 3000' : '2026-11-19 12000');
      assert.deepEqual([await offered(), await kept()], ['2026-12-19 15000', 15000]);
    });
  }

  test(`the price goes up after a month was paid in two parts, and one part is given back: the rest at today's price, ${when}`, async () => {
    await start();
    await plainSale(5000);
    assert.equal(await takeOffered(), '2026-11-19 10000');
    if (when === 'before it is closed') {
      await pool.query('update imported_billing_schedules set amount_cents = 17000');
      at('2026-11-19');
      await close();
      at('2026-11-10');
    } else await pool.query('update imported_billing_schedules set amount_cents = 17000');
    const rest = (await paid()).find(row => row.cents === 10000)!.ref;
    assert.equal((await refund(rest, 10000)).status, 201);
    // Closed at the new price or at the old one: what is not paid of that.
    assert.equal(await offered(), when === 'before it is closed' ? '2026-11-19 12000' : '2026-11-19 10000');
  });
}

test('the rest of a month is taken: the ordinary part belongs to that month from then on, also when a hold moves it', async () => {
  await cash('2026-11-19');
  at('2026-12-10');
  await plainSale(5000);
  assert.equal(await takeOffered(), '2026-12-19 10000');
  assert.deepEqual((await paid()).map(row => [row.on, row.cents]).sort((a, b) => a[1] - b[1]), [['2026-12-19', 5000], ['2026-12-19', 10000], ['2026-11-19', 15000]]);
  await hold('2026-12-15', '2026-12-31');
  assert.deepEqual(await shown(), ['2027-01-19', 'paid', '2027-02-19 15000']);
  at('2027-01-19');
  await close();
  assert.deepEqual([await shown(), await kept()], [['2027-02-19', 'due', '2027-02-19 15000'], 30000]);
});

test('the ordinary part is given back while the rest is being taken: nothing is recorded, and the new amount is asked for', async () => {
  await allowRefunds();
  const part = await plainSale(5000);
  assert.equal(await offered(), '2026-11-19 10000');
  assert.equal((await refund(part, 2000)).status, 201);
  assert.equal(code(await cash('2026-11-19', 10000)), 'total_changed');
  assert.equal(await takeOffered(), '2026-11-19 12000');
  assert.equal(await offered(), '2026-12-19 15000');
});

test('an older month given back is paid before a newer one the bank took, by one ordinary sale', async () => {
  await allowRefunds();
  await cash('2026-11-19');
  at('2026-12-19');
  await cash('2026-12-19');
  assert.equal((await refund(await refOf('2026-11-19'), 15000)).status, 201);
  await bankTakes(await refOf('2026-12-19'), 6000, 'return', '2026-12-19');
  await plainSale(5000);
  assert.equal(await takeOffered(), '2026-11-19 10000');
  assert.equal(await takeOffered(), '2026-12-19 6000');
  assert.deepEqual([await offered(), await kept()], ['2027-01-19 15000', 30000]);
});

test('a brother or sister has a month taken back: the other one\'s ordinary part payment is not used for it', async () => {
  // Both on one family, billed the same day, and nobody mixes their payments up.
  const other = (await pool.query(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'waunakee', 'Sky', 'Sample', 'active') returning id::text as id`, [FAMILY])).rows[0].id;
  const plan = (await pool.query(`select plan_id from memberships where id = $1`, [membership])).rows[0].plan_id;
  const second = (await pool.query(`insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on, autopay_method, anchor_day)
    values ($1, 'waunakee', $2, 'active', 'gymdesk', '2026-11-19', '2026-11-19', '2026-11-19', 'card', 19) returning id::text as id`, [FAMILY, plan])).rows[0].id;
  await pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [second, other]);
  await pool.query(`insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, payment_method_type, crm_next_bill_on, source, crm_date_owned)
    values ('waunakee', 'waunakee', 'crm:2', $1, 'Second', 12100, 'monthly', 'active', 'card', '2026-11-19', 'crm', true)`, [second]);
  try {
    assert.equal((await cash(null, 5000, { memberId: other })).status, 201);
    assert.equal(await takeOffered(), '2026-11-19 15000');
    await bankTakes(await refOf('2026-11-19'), 15000, 'return', '2026-11-19');
    assert.equal(await takeOffered(), '2026-11-19 15000');
    assert.equal(await offered(), '2026-12-19 15000');
  } finally {
    for (const sql of [`delete from recurring_billing_items where membership_id = $1`, `delete from imported_billing_schedules where membership_id = $1`, `delete from membership_members where membership_id = $1`, `delete from memberships where id = $1`]) await pool.query(sql, [second]);
  }
});
