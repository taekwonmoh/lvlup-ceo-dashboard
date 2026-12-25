/**
 * The rules for a month only the desk takes, each with the cases that once broke it:
 *
 * 1. The desk asks for the price of the month less the money still kept for it, never below zero.
 * 2. Money kept for one month is never counted for another one.
 * 3. A month is asked for once. When it is paid, it does not come back.
 * 4. A credit is only used by recurring billing. No bill the desk takes gets one, new or old.
 * 5. The answer is the same before a month is closed and after it.
 * 6. When a payment may be for the month and that is not certain, staff are asked.
 * 7. A month nothing is kept for costs today's price, however often it was paid and closed before.
 * 8. A payment counts for the membership it was taken for, whatever household the student is in now. The
 *    desk takes a bill only when the plan saw every payment the ledger has for it.
 *
 * The last two are in desk-price-back-db.test.ts, and all of them, mixed, in desk-books-db.test.ts.
 *
 * One thing is not rule 1, on purpose: part of a payment that staff give back is not asked for
 * again. All of it given back is, and so is every cent the bank takes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settleDeskBills } from '../src/desk-settle.ts';
import { transferMembership } from '../src/membership-lifecycle.ts';
import { ask, at, bankTakes, byCard, cash, charged, code, credit, deskMonths, hold, items, lists, membership, next, offered, owner, ownerActor, paid, refOf, refund, run, sale, schedule, shown, takeOffered, turnOn } from './desk-months.ts';
import { allowRefunds, FAMILY, gateway, MEMBER, pool } from './money-desk.ts';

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

// ---------------------------------------------------------------- a hold that is running now

for (const mode of ['keep_day_prorate', 'shift']) {
  for (const back of ['bounced', 'refunded', 'bounced in part'] as const) {
    for (const how of ['cash', 'card'] as const) {
      test(`a month from before a hold ${back} while the student is on hold (${mode}): the desk takes it by ${how}`, async () => {
        await allowRefunds();
        await cash('2026-11-19');
        await close();
        at('2026-12-01');
        await hold('2026-12-02', '2027-01-10', mode);
        at('2026-12-03');
        const owed = back === 'bounced in part' ? 6000 : 15000;
        if (back === 'refunded') assert.equal((await refund(await refOf('2026-11-19'), 15000)).status, 201);
        else await bankTakes(await refOf('2026-11-19'), owed, 'return', '2026-12-03');
        at('2026-12-04');
        assert.equal(await offered(), `2026-11-19 ${owed}`);
        assert.equal((await next()).deskOpen.why, null);
        assert.equal((await (how === 'cash' ? cash : byCard)('2026-11-19', owed)).status < 300, true);
        await close();
        assert.deepEqual([(await items()).map(row => row.slice(0, 2)), await kept()], [[['2026-11-19', 'settled']], 15000]);
        // The first month after the hold, and never one inside it.
        assert.equal(await offered(), mode === 'shift' ? '2027-01-28 15000' : '2027-01-19 15000');
      });
    }
  }
}

test('a month inside a hold is not taken at the desk, given back or not', async () => {
  await cash('2026-11-19');
  await hold('2026-12-02', '2027-01-10');
  at('2026-12-20');
  assert.equal((await cash('2026-12-19')).status, 409);
});

// ---------------------------------------------------------------- one ordinary sale that paid an older month too

for (const [sold, first] of [[20000, 5000], [17000, 2000]]) {
  for (const back of ['refunded', 'returned', 'returned in part'] as const) {
    for (const when of ['before the month is closed', 'after it'] as const) {
      for (const how of ['cash', 'card'] as const) {
        test(`one ordinary sale of ${sold / 100} paid an older month and part of the next, the rest was taken by ${how}, and it is ${back} ${when}: every cent that went is asked for`, async () => {
          await allowRefunds();
          at('2026-12-12');
          const big = await plainSale(sold);
          assert.equal(await offered(), `2026-12-19 ${15000 - first}`);
          assert.equal((await (how === 'cash' ? cash : byCard)('2026-12-19', 15000 - first)).status < 300, true);
          await close();
          if (when === 'after it') { at('2026-12-19'); await close(); }
          const went = back === 'returned in part' ? 1000 : sold;
          if (back === 'refunded') assert.equal((await refund(big, sold)).status, 201);
          else await bankTakes(big, went, 'return', '2026-12-12');
          at('2026-12-19');
          for (let round = 0; round < 2; round += 1) {
            const before = await offered();
            await close();
            assert.equal(await offered(), before);
            await takeOffered();
            if ((await kept()) === 30000) break;
          }
          await close();
          assert.deepEqual([await kept(), await offered()], [30000, '2027-01-19 15000']);
        });
      }
    }
  }
}

test('the rest is given back and taken again, and then the bank takes the ordinary first part: that much is asked for', async () => {
  await allowRefunds();
  const first = await plainSale(5000);
  assert.equal(await takeOffered(), '2026-11-19 10000');
  assert.equal((await refund((await paid()).find(row => row.cents === 10000)!.ref, 10000)).status, 201);
  assert.equal(await takeOffered(), '2026-11-19 10000');
  await bankTakes(first, 5000, 'return', '2026-11-19');
  assert.equal(await offered(), '2026-11-19 5000');
  await close();
  assert.equal(await takeOffered(), '2026-11-19 5000');
  assert.deepEqual([await kept(), await offered()], [15000, '2026-12-19 15000']);
});

test('a long hold puts the month more than half a year behind the ordinary sale that paid its first part, and the bank takes that sale back: every cent is asked for', async () => {
  at('2026-12-12');
  const big = await plainSale(20000);
  assert.equal(await takeOffered(), '2026-12-19 10000');
  await close();
  await hold('2026-12-15', '2027-07-31', 'shift');
  assert.deepEqual(await shown(), ['2027-08-05', 'paid', '2027-09-05 15000']);
  at('2027-08-02');
  await bankTakes(big, 20000, 'return', '2027-08-02');
  assert.equal(await takeOffered(), '2026-11-19 15000');
  assert.equal(await takeOffered(), '2027-08-05 5000');
  at('2027-08-15');
  await close();
  assert.deepEqual([await offered(), await kept()], ['2027-09-05 15000', 30000]);
});

test('part of such a sale is given back on purpose: nothing more is asked for', async () => {
  await allowRefunds();
  at('2026-12-12');
  const big = await plainSale(20000);
  assert.equal(await takeOffered(), '2026-12-19 10000');
  assert.equal((await refund(big, 3000)).status, 201);
  assert.equal(await offered(), '2027-01-19 15000');
  at('2026-12-19');
  await close();
  assert.deepEqual([await offered(), (await items()).map(row => row.slice(0, 2))], ['2027-01-19 15000', [['2026-11-19', 'settled'], ['2026-12-19', 'settled']]]);
});

test('part of a month paid ahead is given back on purpose: the month still closes on its day', async () => {
  await allowRefunds();
  at('2026-11-10');
  await cash('2026-11-19');
  assert.equal((await refund(await refOf('2026-11-19'), 4000)).status, 201);
  at('2026-11-19');
  await close();
  assert.deepEqual([(await items()).map(row => row.slice(0, 2)), await offered()], [[['2026-11-19', 'settled']], '2026-12-19 15000']);
});

// ---------------------------------------------------------------- the first part goes back while a card is being charged

for (const back of ['refunded', 'returned'] as const) {
  test(`a card has no answer, the ordinary first part is ${back}, and the answer is that the card was charged: the first part is asked for again`, async () => {
    await allowRefunds();
    const part = await plainSale(5000);
    gateway.answer = 'drop';
    assert.equal(code(await byCard('2026-11-19', 10000)), 'charge_unconfirmed');
    gateway.answer = 'approve';
    // Old enough for a person to answer.
    await pool.query(`update billing_gateway_claims set created_at = '2026-11-12T18:00:00Z', updated_at = '2026-11-12T18:00:00Z'`);
    if (back === 'refunded') assert.equal((await refund(part, 5000)).status, 201);
    else await bankTakes(part, 5000, 'return', '2026-11-19');
    const claim = (await pool.query(`select idempotency_key as key from billing_gateway_claims where kind = 'charge'`)).rows[0].key;
    const answered = await ask(owner, `/v1/billing/charges-to-check/${claim}`, { outcome: 'charged', transactionId: '61000000001' });
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    for (let round = 0; round < 2; round += 1) {
      assert.deepEqual([await offered(), (await next()).deskOpen.paidCents], ['2026-11-19 5000', 10000]);
      await close();
    }
    assert.equal(await takeOffered(), '2026-11-19 5000');
    assert.deepEqual([await kept(), await offered()], [15000, '2026-12-19 15000']);
  });
}

// ---------------------------------------------------------------- an ordinary payment made early, and then the day moves

const looks = async () => ((await next()).deskOpen || (await next()).deskAhead).look.map((row: any) => [row.on, row.cents]);

for (const cents of [15000, 5000]) {
  for (const what of ['a hold that keeps the day', 'a hold that moves it', 'a moved payment day'] as const) {
    test(`${cents / 100} rung up as an ordinary sale before ${what}: staff are told before they take the next month`, async () => {
      await cash('2026-11-19');
      at('2026-12-12');
      await plainSale(cents);
      if (what === 'a moved payment day') {
        const res = await ask(owner, `/v1/admin/billing/schedules/${schedule}/decide`, { action: 'move_to', dueOn: '2026-12-19', on: '2027-01-05' });
        assert.equal(res.status, 200, JSON.stringify(res.body));
      } else await hold('2026-12-15', '2026-12-31', what === 'a hold that keeps the day' ? 'keep_day_prorate' : 'shift');
      const day = what === 'a hold that keeps the day' ? '2027-01-19' : '2027-01-05';
      for (const on of ['2026-12-20', '2027-01-05', day]) {
        at(on);
        assert.deepEqual([await offered(), await looks()], [`${day} 15000`, [['2026-12-12', cents]]], on);
        await close();
      }
      // They looked. They are not asked about the same payment again the month after.
      assert.equal(code(await cash(day)), 'look_first');
      assert.equal((await cash(day, 15000, { due: { scheduleId: schedule, dueOn: day, looked: true } })).status, 201);
      await close();
      assert.deepEqual(await looks(), []);
    });
  }
}

test('the first month is paid early by an ordinary sale, and a hold follows: staff are told', async () => {
  at('2026-11-12');
  await plainSale(15000);
  await hold('2026-11-15', '2026-11-30');
  at('2026-12-19');
  assert.deepEqual([await offered(), await looks()], ['2026-12-19 15000', [['2026-11-12', 15000]]]);
});

test('part of a month is rung up as an ordinary sale, and the student moves to another school: staff there are told', async () => {
  // What the move changes, put back after it for the other tests.
  const was = (await pool.query(`select ms.plan_id, ms.location_id, m.location_id as home from memberships ms, members m where ms.id = $1 and m.id = $2`, [membership, MEMBER])).rows[0];
  const plan = (await pool.query(`insert into plans (location_id, name, program, amount_cents, interval, public_sale) values ('verona', 'Standard', 'taekwondo', 15000, 'monthly', true) returning id::text as id`)).rows[0].id;
  await cash('2026-11-19');
  at('2026-12-15');
  await plainSale(5000);
  assert.equal(await offered(), '2026-12-19 10000');
  try {
    const moved: any = await transferMembership(pool as any, { MEMBERSHIP_LIFECYCLE_ENABLED: '1' } as any, { actor: ownerActor, membershipId: membership, toPlanId: plan, toLocationId: 'verona' } as any);
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.deepEqual([await offered(), await looks()], ['2026-12-19 15000', [['2026-12-15', 5000]]]);
  } finally {
    await pool.query('update memberships set plan_id = $2, location_id = $3 where id = $1', [membership, was.plan_id, was.location_id]);
    await pool.query('update members set location_id = $2 where id = $1', [MEMBER, was.home]);
  }
});

test('two months paid ahead bounce and one ordinary sale pays both: the second one is not asked for without a word', async () => {
  await cash('2026-11-19');
  await cash('2026-12-19');
  await cash('2027-01-19');
  at('2026-12-19');
  await close();
  await bankTakes(await refOf('2026-12-19'), 15000, 'return', '2026-12-19');
  await bankTakes(await refOf('2027-01-19'), 15000, 'return', '2026-12-19');
  await plainSale(30000);
  await close();
  assert.deepEqual([await offered(), await looks()], ['2027-01-19 15000', [['2026-12-19', 15000]]]);
});

test('recurring billing is on, and an early ordinary payment is unused after a hold: no card is charged, staff decide', async () => {
  await cash('2026-11-19');
  at('2026-12-12');
  await plainSale(15000);
  await hold('2026-12-15', '2026-12-31');
  await turnOn('2026-12-20');
  at('2027-01-19');
  await run();
  assert.deepEqual([charged, (await lists()).attention.map(row => row.slice(0, 2))], [[], [['2027-01-19', 'paid_ahead']]]);
});

for (const back of ['refunded', 'returned'] as const) {
  test(`the ordinary first part is ${back} at the very moment a card is charged for the rest: what is missing is asked for`, async () => {
    await allowRefunds();
    const part = await plainSale(5000);
    // The money goes back after the desk checked it and before Authorize.net answers.
    const pretend = globalThis.fetch;
    let went = 0;
    globalThis.fetch = (async (url: any, init: any) => {
      if (String(init?.body).includes('createTransactionRequest') && !went) {
        went += 1;
        if (back === 'refunded') assert.equal((await refund(part, 5000)).status, 201);
        else await bankTakes(part, 5000, 'return', '2026-11-19');
      }
      return pretend(url, init);
    }) as typeof fetch;
    try { assert.equal((await byCard('2026-11-19', 10000)).status, 200); } finally { globalThis.fetch = pretend; }
    assert.deepEqual([went, await kept()], [1, 10000]);
    for (let round = 0; round < 2; round += 1) {
      assert.equal(await offered(), '2026-11-19 5000');
      await close();
    }
    assert.equal(await takeOffered(), '2026-11-19 5000');
    assert.deepEqual([await kept(), await offered()], [15000, '2026-12-19 15000']);
  });
}

test('a card for the rest and a refund of the first part start together: whichever is first, the month is owed what is not here', async () => {
  await allowRefunds();
  for (let round = 0; round < 8; round += 1) {
    const day = (await offered()).split(' ')[0];
    at(day);
    const part = await plainSale(5000);
    await Promise.all([byCard(day, 10000), new Promise(done => { setTimeout(done, round * 3); }).then(() => refund(part, 5000))]);
    const owed = 15000 - (await kept() - round * 15000);
    assert.equal(await offered(), `${day} ${owed}`, `round ${round}`);
    await close();
    assert.equal(await takeOffered(), `${day} ${owed}`);
    await close();
  }
});
