/**
 * What a month costs when its money went back, and money saved under another household.
 *
 * - Nothing is kept for a month: it costs today's price, whether it was closed before or not.
 * - Some of it is kept: what went back is asked for, never more than today's price less what is here.
 * - A part staff gave back on purpose is not asked for again, also when the bank takes the rest.
 * - A bill is only taken when the plan saw every payment the desk saved for it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settleDeskBills } from '../src/desk-settle.ts';
import { lockPayment } from '../src/money-back.ts';
import { ask, at, bankTakes, byCard, cash, code, credit, deskMonths, items, lists, membership, next, offered, owner, paid, refOf, refund, run, schedule, shown, takeOffered, turnOn } from './desk-months.ts';
import { allowRefunds, call, FAMILY, gateway, MEMBER, pool } from './money-desk.ts';

deskMonths('crm_desk_price_back_test');

const close = () => settleDeskBills(pool as any);
const kept = async () => (await pool.query('select coalesce(sum(amount_cents), 0)::int as cents from manual_payments')).rows[0].cents;
const price = async (amountCents: number) => {
  const res = await ask(owner, `/v1/admin/billing/schedules/${schedule}/price`, { amountCents, expectedCents: (await next()).amountCents, reason: 'Agreed', confirm: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
};
/** Until somebody else in this database waits for a lock. By the real clock, because a busy computer takes many looks. */
const waitsForLock = async () => {
  for (const start = performance.now(); performance.now() - start < 20000;) {
    if ((await pool.query(`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rowCount) return;
    await new Promise(done => { setImmediate(done); });
  }
  assert.fail('nobody waits');
};
/** What the family page calls past due. */
const pastDue = async () => (await lists()).family;

for (const back of ['refunded', 'returned'] as const) {
  for (const cents of [12000, 18000]) {
    for (const first of ['the money goes back', 'the price changes'] as const) {
      for (const when of ['before the month is closed', 'after it'] as const) {
        for (const how of ['cash', 'card'] as const) {
          test(`a ${how} month is ${back} whole and the price becomes ${cents / 100}, ${first} first, ${when}: the new price is asked for, once`, async () => {
            await allowRefunds();
            if (when === 'before the month is closed') at('2026-11-10');
            await (how === 'cash' ? cash : byCard)('2026-11-19');
            for (const transaction of gateway.transactions.values()) transaction.status = 'settledSuccessfully';
            const ref = await refOf('2026-11-19');
            const goesBack = async () => (back === 'refunded' ? assert.equal((await refund(ref, 15000)).status, 201) : assert.equal(await bankTakes(ref, 15000, 'return', '2026-11-19'), 15000));
            if (first === 'the price changes') await price(cents);
            await goesBack();
            if (first !== 'the price changes') await price(cents);
            assert.equal(await offered(), `2026-11-19 ${cents}`);
            // The family is never told another amount than the desk asks.
            assert.ok([0, cents].includes(await pastDue()), String(await pastDue()));
            at('2026-11-20');
            await close();
            assert.equal(await takeOffered(), `2026-11-19 ${cents}`);
            assert.deepEqual([await shown(), await pastDue(), await kept()], [['2026-12-19', 'due', `2026-12-19 ${cents}`], 0, cents]);
            // Given back a second time, at the price it was taken for or at a newer one.
            await price(16000);
            assert.equal(await offered(), '2026-12-19 16000');
            assert.equal((await refund((await paid()).find(row => row.cents === cents)!.ref, cents)).status, 201);
            assert.equal(await takeOffered(), '2026-11-19 16000');
            assert.equal(await offered(), '2026-12-19 16000');
          });
        }
      }
    }
  }
}

test('a price for one payment only is what its month costs after a refund, not the new price of the others', async () => {
  await allowRefunds();
  await pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_amount_cents, skip, created_by) values ($1, '2026-11-19', 15000, 8000, false, 'owner@example.test')`, [membership]);
  assert.equal(await takeOffered(), '2026-11-19 8000');
  assert.equal((await refund(await refOf('2026-11-19'), 8000)).status, 201);
  await price(18000);
  assert.equal(await takeOffered(), '2026-11-19 8000');
});

for (const when of ['before the month is closed', 'after it'] as const) {
  test(`the price goes down after the bank took part of a month: only what is missing of the new price, ${when}`, async () => {
    if (when === 'before the month is closed') at('2026-11-10');
    await cash('2026-11-19');
    await bankTakes(await refOf('2026-11-19'), 4000, 'return', '2026-11-19');
    assert.equal(await offered(), '2026-11-19 4000');
    await price(12000);
    assert.equal(await offered(), '2026-11-19 1000');
    await price(11000);
    // 110.00 is here and 110.00 is the price.
    assert.equal(await offered(), '2026-12-19 11000');
    at('2026-11-20');
    await close();
    assert.deepEqual([await shown(), await pastDue()], [['2026-12-19', 'due', '2026-12-19 11000'], 0]);
  });

  test(`part given back on purpose and the rest taken by the bank, then a new price: that part stays given, ${when}`, async () => {
    await allowRefunds();
    if (when === 'before the month is closed') at('2026-11-10');
    await cash('2026-11-19');
    const ref = await refOf('2026-11-19');
    assert.equal((await refund(ref, 4000)).status, 201);
    await price(11000);
    await bankTakes(ref, 11000, 'return', '2026-11-19');
    assert.equal(await offered(), '2026-11-19 11000');
    await price(18000);
    assert.equal(await offered(), '2026-11-19 14000');
    await price(9000);
    assert.equal(await takeOffered(), '2026-11-19 9000');
    assert.equal(await offered(), '2026-12-19 9000');
  });
}

for (const when of ['before the month is closed', 'after it'] as const) {
  test(`part given back on purpose, the rest taken by the bank and paid again, and that given back whole: nobody paid the month, ${when}`, async () => {
    await allowRefunds();
    if (when === 'before the month is closed') at('2026-11-10');
    await cash('2026-11-19');
    const ref = await refOf('2026-11-19');
    assert.equal((await refund(ref, 5000)).status, 201);
    await bankTakes(ref, 10000, 'return', '2026-11-19');
    assert.equal(await takeOffered(), '2026-11-19 10000');
    if (when === 'after it') await close();
    assert.equal((await refund((await paid()).find(row => row.cents === 10000)!.ref, 10000)).status, 201);
    assert.deepEqual([await offered(), await kept()], ['2026-11-19 15000', 0]);
    await price(17000);
    assert.equal(await takeOffered(), '2026-11-19 17000');
    assert.equal(await offered(), '2026-12-19 17000');
  });
}

test('a wrong price corrected with a refund of only the difference leaves the month paid', async () => {
  await allowRefunds();
  await cash('2026-11-19');
  assert.equal((await refund(await refOf('2026-11-19'), 3000)).status, 201);
  await price(12000);
  assert.deepEqual(await shown(), ['2026-12-19', 'due', '2026-12-19 12000']);
});

test('a credit is not taken off a month that is asked for again at a new price', async () => {
  await allowRefunds();
  await credit(5000);
  await cash('2026-11-19');
  assert.equal((await refund(await refOf('2026-11-19'), 15000)).status, 201);
  await price(12000);
  assert.equal(await takeOffered(), '2026-11-19 12000');
  assert.equal(await offered(), '2026-12-19 12000');
});

test('what somebody let go of stays let go when the payment beside it goes back and the price changes', async () => {
  await cash('2026-11-19');
  at('2026-12-19');
  await cash(null, 8000);
  assert.equal((await ask(owner, `/v1/admin/billing/schedules/${schedule}/decide`, { action: 'waive', dueOn: '2026-12-19', note: 'Let it go' })).status, 200);
  const { ref } = (await paid()).find(row => row.cents === 8000)!;
  await bankTakes(ref, 8000, 'return', '2026-12-20');
  await price(18000);
  assert.equal(await offered(), '2026-12-19 8000');
});

// ---------------------------------------------------------------- the student is in another household now

const OTHER_HOME = '00000000-0000-4000-8000-0000000000ee';
const home = async () => {
  await pool.query('update families set archived_at = null, merged_into = null');
  await pool.query('update members set family_id = $1 where id = $2', [FAMILY, MEMBER]);
  await pool.query('update memberships set family_id = $1 where id = $2', [FAMILY, membership]);
  await pool.query('insert into families (id) values ($1) on conflict do nothing', [OTHER_HOME]);
};
const toOtherHome = async (op: 'move' | 'merge') => {
  const res: any = await call(owner(), 'POST', '/v1/profile/household', op === 'move'
    ? { op, memberId: MEMBER, householdId: OTHER_HOME } : { op, sourceId: FAMILY, targetId: OTHER_HOME, confirm: true }, { env: { PROFILE_EDIT_ENABLED: '1' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
};
const billedTo = async () => (await pool.query('select family_id::text as id from memberships where id = $1', [membership])).rows[0].id;

/** `split`: the student moved before the membership went along, so the two still differ. */
for (const how of ['move', 'merge', 'split'] as const) {
  test(`a student in another household (${how}) pays each month once, and what was paid before the move still counts`, async () => {
    await home();
    try {
      await allowRefunds();
      await cash('2026-11-19');
      await cash('2026-12-19');
      if (how === 'split') await pool.query('update members set family_id = $1 where id = $2', [OTHER_HOME, MEMBER]);
      else await toOtherHome(how);
      assert.equal(await billedTo(), how === 'split' ? FAMILY : OTHER_HOME);
      assert.deepEqual(await shown(), ['2026-12-19', 'paid', '2027-01-19 15000']);
      assert.equal(code(await cash('2026-12-19')), 'already_paid');
      assert.equal(await takeOffered(), '2027-01-19 15000');
      assert.equal(code(await cash('2027-01-19')), 'already_paid');
      at('2027-02-19');
      await close();
      // An ordinary part payment, and the rest from the profile. The month closes right away.
      assert.equal((await cash(null, 5000)).status, 201);
      assert.equal(await takeOffered(), '2027-02-19 10000');
      assert.deepEqual([await shown(), (await items()).map(row => row.slice(0, 2))],
        [['2027-03-19', 'due', '2027-03-19 15000'], [['2026-11-19', 'settled'], ['2026-12-19', 'settled'], ['2027-01-19', 'settled'], ['2027-02-19', 'settled']]]);
      const { ref } = (await paid()).find(row => row.on === '2026-12-19')!;
      assert.equal((await refund(ref, 15000)).status, 201);
      assert.equal(await takeOffered(), '2026-12-19 15000');
      assert.deepEqual([await offered(), await kept()], ['2027-03-19 15000', 60000]);
    } finally { await home(); }
  });
}

test('a plan shared with a brother who stays is still billed to his household when one of the two moves', async () => {
  await home();
  const other = (await pool.query(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'waunakee', 'Sky', 'Sample', 'active') returning id::text as id`, [FAMILY])).rows[0].id;
  await pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [membership, other]);
  try {
    await toOtherHome('move');
    assert.equal(await billedTo(), FAMILY);
    assert.equal(await takeOffered(), '2026-11-19 15000');
    assert.equal(code(await cash('2026-11-19')), 'already_paid');
    assert.equal(await offered(), '2026-12-19 15000');
  } finally {
    await pool.query('delete from membership_members where member_id = $1', [other]);
    await home();
  }
});

test('a payment the plan did not see stops the desk from taking that month again', async () => {
  await cash('2026-11-19');
  // Nothing in the app does this. Whatever hides a payment from the plan, the ledger still has it.
  await pool.query(`delete from recurring_billing_items`);
  await pool.query(`delete from billing_charge_ledger`);
  await pool.query(`update imported_billing_schedules set crm_next_bill_on = '2026-11-19', crm_billed_through_on = null`);
  await pool.query(`update manual_payments set source = 'recurring', paid_on = '2026-11-19'`);
  await pool.query(`update manual_payments set source = 'manual', paid_on = '2027-06-01'`);
  assert.equal(await offered(), '2026-11-19 15000');
  assert.equal(code(await cash('2026-11-19')), 'already_paid');
  assert.equal(code(await byCard('2026-11-19')), 'already_paid');
});

// ---------------------------------------------------------------- a month paid in part when recurring billing starts

test('part of a month is paid as an ordinary sale and nobody answers after recurring billing starts: the rest is owed, and the next month is charged whole', async () => {
  await cash('2026-11-19');
  at('2026-12-19');
  await cash(null, 5000);
  assert.equal(await offered(), '2026-12-19 10000');
  at('2026-12-20');
  await turnOn('2026-12-10');
  for (const day of ['2026-12-20', '2026-12-21', '2026-12-29', '2027-01-19']) { at(day, '13:00:00'); await run(); }
  const now = await lists();
  assert.deepEqual([now.attention, now.preview, now.family], [[['2026-12-19', 'partial_payment', 10000, 5000]], [['2026-12-19', 'partial_payment', 10000]], 10000]);
  assert.equal((await paid()).filter(row => row.on === '2027-01-19').length, 1);
});

test('an early part payment that may be for the coming month stays a question for that month only, and is listed before a school starts', async () => {
  await cash('2026-11-19');
  await cash(null, 5000);
  at('2026-12-01');
  const checks = async () => ((await ask(owner, '/v1/admin/billing/preflight?location=waunakee', undefined, 'GET')).body.checks.find((check: any) => check.id === 'months_part_paid').rows as any[]).map(row => row.detail);
  // Weeks before the month is due.
  assert.equal((await checks()).length, 1);
  assert.match((await checks())[0], /2026-12-19/);
  await turnOn('2026-12-01');
  for (const day of ['2026-12-19', '2026-12-20', '2027-01-19']) { at(day, '13:00:00'); await run(); }
  assert.deepEqual((await lists()).attention.map(row => row.slice(0, 2)), [['2026-12-19', 'payment_month_unclear']]);
  assert.deepEqual((await paid()).filter(row => row.on === '2027-01-19').map(row => row.cents), [15000]);
});

// ---------------------------------------------------------------- staff say an open month is not collected

for (const back of ['refunded', 'returned'] as const) {
  for (const day of ['its own day', 'a month later'] as const) {
    test(`a month is ${back}, $100 of it is paid as an ordinary sale ${day}, and the rest is not collected: the next month costs all of it`, async () => {
      await allowRefunds();
      await cash('2026-11-19');
      const ref = await refOf('2026-11-19');
      if (day === 'a month later') at('2026-12-10');
      if (back === 'refunded') assert.equal((await refund(ref, 15000)).status, 201);
      else await bankTakes(ref, 15000, 'return', '2026-12-10');
      assert.equal((await cash(null, 10000)).status, 201);
      await close();
      assert.equal(await offered(), '2026-11-19 5000');
      const [bill] = (await ask(owner, '/v1/admin/billing/attention?location=waunakee', undefined, 'GET')).body.items;
      // What the confirm box says: 50.00 is given up, and 100.00 stays.
      assert.deepEqual([bill.dueOn, bill.totalCents - bill.paidSinceCents, bill.paidSinceCents], ['2026-11-19', 5000, 10000]);
      const answered = await ask(owner, `/v1/admin/billing/items/${bill.id}/resolve`, { action: 'waive', note: 'Agreed' });
      assert.equal(answered.status, 200, JSON.stringify(answered.body));
      for (const on of ['2026-12-10', '2026-12-19']) {
        at(on);
        await close();
        assert.deepEqual([await shown(), (await next()).deskOpen.look, (await next()).deskOpen.paidCents], [['2026-12-19', 'due', '2026-12-19 15000'], [], 0]);
      }
      assert.equal(await takeOffered(), '2026-12-19 15000');
      assert.deepEqual([await offered(), await kept(), await pastDue()], ['2027-01-19 15000', 25000, 0]);
    });
  }
}

test('the part that stayed with a month that is not collected goes back later: that much is owed again, and nothing of the next month', async () => {
  await cash('2026-11-19');
  await bankTakes(await refOf('2026-11-19'), 15000, 'return', '2026-11-19');
  await cash(null, 10000);
  const part = (await paid()).find(row => row.cents === 10000)!.ref;
  const [bill] = (await ask(owner, '/v1/admin/billing/attention?location=waunakee', undefined, 'GET')).body.items;
  assert.equal((await ask(owner, `/v1/admin/billing/items/${bill.id}/resolve`, { action: 'waive', note: 'Agreed' })).status, 200);
  await bankTakes(part, 10000, 'return', '2026-11-25');
  assert.equal(await takeOffered(), '2026-11-19 10000');
  assert.equal(await offered(), '2026-12-19 15000');
});

test('the part of an open month is given back while staff say it is not collected: nothing is closed, and it is asked again', async () => {
  await allowRefunds();
  await cash('2026-11-19');
  await bankTakes(await refOf('2026-11-19'), 15000, 'return', '2026-11-19');
  await cash(null, 10000);
  const part = (await paid()).find(row => row.cents === 10000)!.ref;
  const [bill] = (await ask(owner, '/v1/admin/billing/attention?location=waunakee', undefined, 'GET')).body.items;
  const client = await pool.connect();
  try {
    await client.query('begin');
    await lockPayment(client, part);
    const answer = ask(owner, `/v1/admin/billing/items/${bill.id}/resolve`, { action: 'waive', note: 'Agreed' });
    await waitsForLock();
    await client.query(`insert into manual_payments (payment_ref, refund_of, entry_type, location_id, member_id, family_id, paid_on, amount_cents, status, kind, method, method_label, source, claim_key)
      select gen_random_uuid(), payment_ref, 'return', location_id, member_id, family_id, paid_on, -amount_cents, 'paid', kind, method, method_label, source, 'late-return-1' from manual_payments where payment_ref = $1`, [part]);
    await client.query('commit');
    assert.equal((await answer).status, 409);
  } finally { client.release(); }
  assert.equal(await offered(), '2026-11-19 15000');
});
