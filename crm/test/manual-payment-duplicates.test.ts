/**
 * The duplicate warning against a real database: what matches a payment already
 * imported from GymDesk or recorded here, and what must not (another family, card
 * autopay, unpaid rows, a far date, a school the actor cannot see).
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { migrate } from '../src/migrate.ts';
import type { Actor } from '../src/auth.ts';
import { chicagoToday } from '../src/dates.ts';
import { handleManualPayment, type ManualPaymentBody } from '../src/manual-payment.ts';
import { findPossibleDuplicates, type PossibleDuplicate } from '../src/manual-payment-duplicates.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

const URL = 'postgres://crm:crm@127.0.0.1:5432/crm_manual_payment_test';
const TODAY = chicagoToday();
const day = (back: number) => new Date(Date.parse(TODAY + 'T00:00:00Z') - back * 86_400_000).toISOString().slice(0, 10);

let pool: pg.Pool;
let kid = '';
let sibling = '';
let stranger = '';
let veronaSibling = '';

function actor(locationIds = ['waunakee', 'verona']): Actor {
  return { role: 'staff', email: 'staff@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

/** Only an owner records a check, so the route is called as one. */
function boss(): Actor {
  return { ...actor([]), role: 'admin', email: 'owner@example.test', canFinance: true };
}

async function send(over: Partial<ManualPaymentBody>, who = boss()) {
  const res = await handleManualPayment({
    method: 'POST', parts: ['v1', 'pos', 'manual-payment'], search: new URLSearchParams(), actor: who,
    body: { method: 'check', memberId: kid, lineItems: [{ category: 'tuition', amountCents: 15000 }], ...over } as Record<string, unknown>,
    pool, env: { MANUAL_PAYMENTS_ENABLED: '1' },
  });
  return { status: res.status, duplicates: ((res.body as { duplicates?: PossibleDuplicate[] }).duplicates || []) };
}

let ref = 0;
async function imported(row: { member?: string | null; location?: string; paidOn?: string; cents?: number; total?: number; status?: string; method?: string }) {
  await pool.query(
    `insert into imported_payments (location_id, gymdesk_member_id, member_id, gymdesk_ref, paid_on, amount_cents, total_cents, status, kind, method_label)
     values ($1, 'gd', $2, $3, $4, $5, $6, $7, 'membership', $8)`,
    [row.location || 'waunakee', row.member === undefined ? kid : row.member, 'ref-' + (ref += 1), row.paidOn || day(3),
      row.cents ?? 15000, row.total ?? null, row.status || 'Paid', row.method ?? 'Check'],
  );
}

before(async () => {
  bootstrapDatabase('crm_manual_payment_test');
  grantCrmApp();
  pool = new pg.Pool({ connectionString: URL });
  await migrate(pool);
  const family = async (name: string) =>
    (await pool.query(`insert into families (display_name) values ($1) returning id`, [name])).rows[0].id as string;
  const member = async (familyId: string, first: string, location = 'waunakee') =>
    (await pool.query(
      `insert into members (family_id, location_id, first_name, last_name, status) values ($1, $2, $3, 'Sample', 'active') returning id`,
      [familyId, location, first],
    )).rows[0].id as string;
  const home = await family('Sample home');
  kid = await member(home, 'Riley');
  sibling = await member(home, 'Jordan');
  veronaSibling = await member(home, 'Casey', 'verona');
  stranger = await member(await family('Other home'), 'Avery');
});

after(async () => { await pool?.end(); });

beforeEach(async () => {
  await pool.query('delete from imported_payments');
  await pool.query('delete from imported_pro_shop_sales');
  await pool.query('delete from manual_payments');
});

test('a check already imported from GymDesk warns, and confirming records it', async () => {
  await imported({});
  const warned = await send({ checkNumber: '1042' });
  assert.equal(warned.status, 409);
  assert.deepEqual(warned.duplicates, [{ source: 'gymdesk', paidOn: day(3), amountCents: 15000, name: 'Riley Sample', method: 'Check', detail: '' }]);
  assert.equal((await pool.query('select 1 from manual_payments')).rowCount, 0);
  assert.equal((await send({ checkNumber: '1042', confirmDuplicate: true })).status, 201);
  assert.equal((await pool.query('select 1 from manual_payments')).rowCount, 1);
});

test('matches a sibling, a row GymDesk never linked, a blank method, and a total with tax', async () => {
  for (const row of [{ member: sibling }, { member: null }, { method: '' }, { cents: 14200, total: 15000 }]) {
    await pool.query('delete from imported_payments');
    await imported(row);
    assert.equal((await send({})).status, 409, JSON.stringify(row));
  }
});

test('does not warn for another family, autopay, unpaid rows, another amount, or a far date', async () => {
  await imported({ member: stranger });
  await imported({ method: 'Payment Card' });
  await imported({ method: 'Bank_Account' });
  await imported({ status: 'Declined' });
  await imported({ cents: 15001 });
  await imported({ paidOn: day(8) });
  assert.equal((await send({})).status, 201);
});

test('never reveals a payment at a school the actor cannot see', async () => {
  await imported({ member: veronaSibling, location: 'verona' });
  const familyId = (await pool.query(`select family_id from members where id = $1`, [kid])).rows[0].family_id;
  const look = (who: Actor) => findPossibleDuplicates(pool, who, {
    memberId: kid, familyId, locationId: 'waunakee', method: 'check', checkNumber: '', note: '', paidOn: TODAY,
    lines: [{ category: 'tuition', lineTotalCents: 15000 }], priceCents: 15000, totalCents: 15000,
  } as any);
  assert.equal((await look(actor(['waunakee']))).length, 0);
  assert.equal((await look(actor())).length, 1);
});

test('a line of a split payment matches the GymDesk row for that line', async () => {
  await imported({ cents: 5000 });
  const res = await send({ lineItems: [{ category: 'tuition', amountCents: 5000 }, { category: 'events', amountCents: 2000 }] });
  assert.equal(res.status, 409);
});

test('retail also checks the pro shop import; tuition does not', async () => {
  await pool.query(
    `insert into imported_pro_shop_sales (location_id, member_id, gymdesk_ref, sold_on, item_name, qty, amount_cents, status)
     values ('waunakee', null, 'shop-1', $1, 'Sparring gloves', 1, 4500, 'paid')`, [day(1)],
  );
  const walkin = { memberId: '', locationId: 'waunakee', method: 'cash' };
  const res = await send({ ...walkin, lineItems: [{ category: 'retail', amountCents: 4500 }] });
  assert.equal(res.status, 409);
  assert.deepEqual(res.duplicates.map(d => [d.source, d.detail]), [['gymdesk_shop', 'Sparring gloves']]);
  assert.equal((await send({ ...walkin, lineItems: [{ category: 'events', amountCents: 4500 }] })).status, 201);
  assert.equal((await send({ ...walkin, locationId: 'verona', lineItems: [{ category: 'retail', amountCents: 4500 }] })).status, 201);
});

test('recording the same member payment twice warns; a different check number does not', async () => {
  assert.equal((await send({ checkNumber: '1042' })).status, 201);
  const again = await send({ checkNumber: '1042', paidOn: day(20) });
  assert.equal(again.status, 409); // the same check, entered under another date
  assert.equal(again.duplicates[0].source, 'crm');
  assert.equal(again.duplicates[0].method, 'Check #1042');
  assert.equal((await send({ checkNumber: '1043' })).status, 201);
  assert.equal((await send({ method: 'cash' })).status, 201);
  assert.equal((await send({ method: 'cash' })).status, 409);
});

test('the same payment recorded twice at the same moment is saved once', async () => {
  for (let i = 0; i < 5; i += 1) {
    await pool.query('delete from manual_payments');
    const both = await Promise.all([send({ method: 'cash' }), send({ method: 'cash' })]);
    assert.deepEqual(both.map(res => res.status).sort(), [201, 409]);
    assert.equal((await pool.query('select 1 from manual_payments')).rowCount, 1);
  }
  // Staff who say it is a second payment still record it.
  assert.equal((await send({ method: 'cash', confirmDuplicate: true })).status, 201);
});

test('walk-ins paying the same cash price on one day are normal; the same note is not', async () => {
  const dropIn = { memberId: '', locationId: 'verona', method: 'cash', lineItems: [{ category: 'gn_events', amountCents: 2000 }] };
  assert.equal((await send(dropIn)).status, 201);
  assert.equal((await send(dropIn)).status, 201);
  assert.equal((await send({ ...dropIn, note: 'Lee family' })).status, 201);
  assert.equal((await send({ ...dropIn, note: 'lee family' })).status, 409);
});
