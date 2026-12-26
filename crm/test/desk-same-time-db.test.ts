/**
 * One person takes a month from the profile while another saves an ordinary tuition sale for the
 * same student. Cash is not recorded, and a card is not charged, until the first person has looked again. Once
 * the card is charged the money is saved, staff get a note, and the next month says to look first.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settleDeskBills } from '../src/desk-settle.ts';
import { byCard, cash, code, deskMonths, items, next, offered, owner, paid, sale, schedule, card, shown, ask } from './desk-months.ts';
import { call, desk, FAMILY, gateway, MEMBER, pool } from './money-desk.ts';

deskMonths('crm_desk_same_time_test');

let n = 0;
const kept = async () => (await paid()).map(row => [row.on, row.cents]);
const tasks = async () => (await pool.query('select title, body, member_id::text as member_id, payment_ref::text as ref from billing_staff_tasks order by created_at')).rows;
const nextLook = async () => ((await next()).deskOpen || (await next()).deskAhead)?.look.map((row: any) => row.cents);

/** Stops at the first query that matches, after its answer is read, and lets `between` happen. */
function pausing(match: RegExp, between: () => Promise<unknown>) {
  let used = false;
  const wrap = (db: any) => async (text: any, params?: any) => {
    const answer = await db.query(text, params);
    if (!used && match.test(String(text))) { used = true; await between(); }
    return answer;
  };
  return { query: wrap(pool), connect: async () => { const client = await pool.connect(); return { query: wrap(client), release: () => client.release() }; } };
}
/** The desk has looked the month up, and has not saved or charged anything yet. */
const LOOKED = /c\.detail->'due'->>'key' = \$1/;
const take = async (how: 'cash' | 'card', db: unknown, cents = 15000) => {
  try {
    return await call(how === 'cash' ? owner() : desk, 'POST', how === 'cash' ? '/v1/pos/manual-payment' : '/v1/pos/charge', {
      ...sale(cents), due: { scheduleId: schedule, dueOn: '2026-11-19' },
      ...(how === 'cash' ? { method: 'cash', register: true, saleKey: `same-time-${++n}00000000`, confirmDuplicate: true } : { paymentMethodId: card, idempotencyKey: `same-time-${++n}00000000` }),
    }, { pool: db });
  } catch (err: any) { if (!err?.code || !err?.status) throw err; return { status: err.status, body: { error: { code: err.code, message: err.message } } }; }
};
/** Something happens while Authorize.net is charging the card. */
async function whileCharging<T>(between: () => Promise<unknown>, charge: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    if (String(init?.body).includes('createTransactionRequest')) await between();
    return real(url, init);
  }) as typeof fetch;
  try { return await charge(); } finally { globalThis.fetch = real; }
}
const waitsForLock = async () => {
  for (const start = performance.now(); performance.now() - start < 20000;) {
    if ((await pool.query(`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rowCount) return;
    await new Promise(done => { setImmediate(done); });
  }
  assert.fail('nobody waits');
};

for (const how of ['cash', 'card'] as const) {
  test(`the whole month is saved as an ordinary sale while the desk takes it (${how}): it is not taken twice`, async () => {
    const res = await take(how, pausing(LOOKED, async () => assert.equal((await cash(null, 15000)).status, 201)));
    assert.deepEqual([res.status, code(res)], [409, 'total_changed']);
    assert.match(res.body.error.message, how === 'cash' ? /Open the profile again\. Nothing was recorded\./ : /Open the profile again\. Nothing was charged\./);
    assert.deepEqual([await kept(), gateway.moneySent().length], [[[null, 15000]], 0]);
    assert.equal(await offered(), '2026-12-19 15000');
    assert.deepEqual(await tasks(), []);
  });

  test(`part of the month is saved as an ordinary sale while the desk takes it (${how}): only the rest is taken`, async () => {
    const res = await take(how, pausing(LOOKED, async () => assert.equal((await cash(null, 4000)).status, 201)));
    assert.deepEqual([res.status, code(res)], [409, 'total_changed']);
    assert.equal(await offered(), '2026-11-19 11000');
    assert.equal((await take(how, pool, 11000)).body.error, undefined);
    assert.equal(await offered(), '2026-12-19 15000');
  });
}

for (const closed of [false, true]) {
  test(`the whole month is saved as an ordinary sale while the card is being charged: staff get a note, and the next month says to look first (${closed ? 'after' : 'before'} the month is closed)`, async () => {
    const res = await whileCharging(async () => assert.equal((await cash(null, 15000)).status, 201), () => byCard('2026-11-19'));
    assert.equal(res.body.charged, true);
    if (closed) await settleDeskBills(pool as any);
    assert.deepEqual(await kept(), [['2026-11-19', 15000], [null, 15000]]);
    const [task, ...more] = await tasks();
    assert.deepEqual([more, task.member_id, task.ref], [[], MEMBER, (await paid())[0].ref]);
    assert.match(task.body, /\$150\.00 .*Nov 19, 2026.*\$150\.00 .*same time.*Nothing was refunded/s);
    assert.deepEqual([(await shown())[2], await nextLook()], ['2026-12-19 15000', [15000]]);
    // Somebody looked, and the family paid for that month too. They are not asked about the same payment again.
    assert.equal((await cash('2026-12-19', 15000)).body.error.code, 'look_first');
    assert.equal((await cash('2026-12-19', 15000, { due: { scheduleId: schedule, dueOn: '2026-12-19', looked: true } })).status, 201);
    assert.deepEqual([await offered(), await nextLook()], ['2027-01-19 15000', []]);
    if (closed) assert.deepEqual((await items()).map(row => row.slice(0, 2)), [['2026-11-19', 'settled']]);
  });
}

test('the card has no answer, the month is saved as an ordinary sale, and then the charge turns out to have gone through: staff get a note', async () => {
  gateway.answer = 'drop';
  assert.equal((await byCard('2026-11-19')).status, 502);
  gateway.answer = 'approve';
  assert.equal((await cash(null, 15000)).status, 201);
  // The sale does not close the month while the charge may have paid it.
  assert.deepEqual([await offered(), await items()], [null, []]);
  // Old enough for a person to answer.
  const [claim] = (await pool.query(`update billing_gateway_claims set created_at = '2026-11-19T17:50:00Z', updated_at = '2026-11-19T17:50:00Z' returning idempotency_key as id`)).rows;
  const answered = await ask(owner, `/v1/billing/charges-to-check/${claim.id}`, { outcome: 'charged', transactionId: '40077700001' });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.equal((await tasks()).filter(task => /same time/.test(task.body)).length, 1);
  assert.deepEqual([await offered(), await nextLook()], ['2026-12-19 15000', [15000]]);
});

test('a small ordinary sale while the card is being charged is not worth a note', async () => {
  await whileCharging(() => cash(null, 1000), () => byCard('2026-11-19'));
  assert.deepEqual([await tasks(), (await kept()).length], [[], 2]);
});

test('an ordinary sale that was there before the desk looked is not told as new', async () => {
  assert.equal((await cash(null, 5000)).status, 201);
  assert.equal((await byCard('2026-11-19', 10000)).body.charged, true);
  assert.deepEqual([await tasks(), await offered()], [[], '2026-12-19 15000']);
});

test('an ordinary sale and the month are saved in the same moment: the second waits for the first', async () => {
  const lock = await pool.connect();
  try {
    await lock.query('begin');
    await lock.query('select pg_advisory_xact_lock(hashtext($1))', [`tuition-sale:${FAMILY}`]);
    const plain = cash(null, 15000);
    await waitsForLock();
    const tied = cash('2026-11-19', 15000);
    await new Promise(done => { setTimeout(done, 300); });
    await lock.query('commit');
    assert.deepEqual([(await plain).status, code(await tied)], [201, 'total_changed']);
  } finally { lock.release(); }
  assert.deepEqual(await kept(), [[null, 15000]]);
});

test('the ordinary sale is the second one: it is saved, and the next month says to look first', async () => {
  const lock = await pool.connect();
  try {
    await lock.query('begin');
    await lock.query('select pg_advisory_xact_lock(hashtext($1))', [`tuition-sale:${FAMILY}`]);
    const tied = cash('2026-11-19', 15000);
    await waitsForLock();
    const plain = cash(null, 15000);
    await new Promise(done => { setTimeout(done, 300); });
    await lock.query('commit');
    assert.deepEqual([(await tied).status, (await plain).status], [201, 201]);
  } finally { lock.release(); }
  assert.deepEqual([await offered(), await nextLook()], ['2026-12-19 15000', [15000]]);
});
