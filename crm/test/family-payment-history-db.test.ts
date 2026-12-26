/** What a family paid in GymDesk, beside what they paid here. Real database, invented families, no network. */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { methodWords, shortNumbers } from '../src/family-payment-history.ts';
import { memberBillingSummary, type BillingHistoryItem } from '../src/member-billing.ts';
import type { Actor } from '../src/auth.ts';
import { makeWorld, type Kid } from './billing-world.ts';

let w: Awaited<ReturnType<typeof makeWorld>>;
let n = 0;
before(async () => { w = await makeWorld('crm_family_payment_history'); });
after(async () => { await w?.pool.end(); });
beforeEach(async () => { await w.reset(); await w.pool.query('truncate imported_shop_orders, profile_audit cascade'); });

const parent = (...families: string[]): Actor => ({ role: 'guardian', email: 'parent@example.test', locationIds: [], familyIds: families, memberId: null, canFinance: false, platformRole: 'family', exp: 9999999999 });
const page = (...families: string[]) => memberBillingSummary(w.pool as any, { actor: parent(...families) });
const money = (items: BillingHistoryItem[]) => items.map(item => [item.date, item.kind, item.amountCents, item.moneyCents]);
const total = (items: BillingHistoryItem[], year: string) => items.filter(item => item.date.startsWith(year)).reduce((sum, item) => sum + item.moneyCents!, 0);

async function gymdesk(kid: Kid | null, over: Record<string, unknown> = {}) {
  const row: Record<string, unknown> = {
    location_id: 'waunakee', gymdesk_member_id: kid?.gymdesk ?? 'no-number', member_id: kid?.member ?? null, gymdesk_ref: `pay-${++n}`, paid_on: '2026-05-01',
    amount_cents: 10000, status: 'paid', kind: 'membership', method_label: 'Visa ending 1111', description: 'Taekwondo', total_cents: 10300, fee_cents: 300, tax_cents: 0, ...over,
  };
  const keys = Object.keys(row);
  return String((await w.one(`insert into imported_payments (${keys.join(', ')}) values (${keys.map((_, i) => `$${i + 1}`).join(', ')}) returning id::text as id`, Object.values(row))).id);
}
async function order(over: Record<string, unknown> = {}, item = 'Team Tee') {
  const row: Record<string, unknown> = {
    location_id: 'waunakee', gymdesk_ref: `order-${++n}`, order_number: `10${n}`, sold_on: '2026-06-02', status: 'paid', amount_cents: 2000, tax_cents: 110, fee_cents: 0, total_cents: 2110,
    method_label: 'Visa ending 1111', customer_name: 'Pat Sample', ...over,
  };
  const keys = Object.keys(row);
  const id = (await w.one(`insert into imported_shop_orders (${keys.join(', ')}) values (${keys.map((_, i) => `$${i + 1}`).join(', ')}) returning id`, Object.values(row))).id;
  await w.pool.query('insert into imported_shop_order_lines (order_id, line_no, item_name, qty) values ($1, 1, $2, 1)', [id, item]);
}

test('payments from GymDesk and from here are each listed once', async () => {
  const kid = await w.kid({ name: 'Ada' });
  await gymdesk(kid, { paid_on: '2026-05-01' });
  await w.deskPaid(kid.family, '2027-01-04', 12000);
  // The same card charge is in both. The CRM's own row is the one that counts.
  await w.deskPaid(kid.family, '2026-12-20', 8000, { method: 'card', transactionId: '60011', source: 'pos' });
  await gymdesk(kid, { paid_on: '2026-12-20', gateway_txn_ref: '60011', total_cents: 8000, fee_cents: 0 });
  // A shop order GymDesk lists as a payment too, and one it does not.
  await gymdesk(kid, { paid_on: '2026-06-02', kind: 'retail', description: 'Team Tee', gateway_txn_ref: '60012', invoice_ref: '71', total_cents: 2110, tax_cents: 110, fee_cents: 0 });
  await order({ gymdesk_member_id: kid.gymdesk, member_id: kid.member, family_id: kid.family, gateway_txn_ref: '60012', invoice_ref: '71' });
  await order({ gymdesk_member_id: kid.gymdesk, member_id: kid.member, family_id: kid.family, sold_on: '2026-07-03', gateway_txn_ref: '60013' }, 'Hair Bow');
  const { items, askSchoolAboutEarlier } = await page(kid.family);
  assert.deepEqual(money(items), [
    ['2027-01-04', 'charge', 12000, 12000], ['2026-12-20', 'charge', 8000, 8000], ['2026-07-03', 'charge', 2110, 2110], ['2026-06-02', 'charge', 2110, 2110], ['2026-05-01', 'charge', 10300, 10300],
  ]);
  assert.equal(askSchoolAboutEarlier, undefined);
  const may = items.at(-1)!;
  assert.deepEqual([may.who, may.what, may.method, may.taxCents, may.feeCents, may.label], ['Ada', 'Taekwondo', 'Visa ending 1111', 0, 300, 'Payment: Taekwondo · Visa ending 1111']);
  assert.deepEqual([items[2].what, items[2].taxCents], ['Hair Bow', 110]);
});

test('a discount shows what was paid, and nothing is listed for a free, unpaid, or skipped month', async () => {
  const kid = await w.kid();
  await gymdesk(kid, { amount_cents: 20000, total_cents: 15450, fee_cents: 450 });
  await gymdesk(kid, { amount_cents: 20000, total_cents: 0, fee_cents: 0 });
  for (const status of ['void', 'failed', 'scheduled', 'canceled', 'overdue']) await gymdesk(kid, { status });
  await gymdesk(kid, { kind: 'referral' });
  await gymdesk(kid, { kind: 'skip month' });
  assert.deepEqual(money((await page(kid.family)).items), [['2026-05-01', 'charge', 15450, 15450]]);
});

test('a refund is its own line, and the year adds up to what the family really paid', async () => {
  const kid = await w.kid();
  await gymdesk(kid, { paid_on: '2026-03-01' });
  await gymdesk(kid, { paid_on: '2026-04-01', status: 'refunded', refunded_cents: 5150 });
  await gymdesk(kid, { paid_on: '2026-02-01', status: 'refunded', refunded_cents: null });
  await gymdesk(kid, { paid_on: '2025-12-01' });
  const { items } = await page(kid.family);
  const april = items.filter(item => item.date === '2026-04-01');
  assert.deepEqual(april.map(item => [item.kind, item.status, item.amountCents, item.moneyCents, item.feeCents]).sort(), [['charge', 'paid', 10300, 10300, 300], ['refund', 'returned', 5150, -5150, -150]]);
  assert.deepEqual(items.filter(item => item.date === '2026-02-01').map(item => item.moneyCents).sort(), [-10300, 10300]);
  assert.equal(total(items, '2026'), 10300 + 5150);
  assert.equal(total(items, '2025'), 10300);
});

test('a refund made here takes the money off, and a credit does not', async () => {
  const kid = await w.kid();
  await w.deskPaid(kid.family, '2027-01-04', 12000);
  await w.pool.query(`insert into account_adjustments (occurred_on, location_id, family_id, kind, amount_cents, reason, gateway_status, original_trans_id, actor_email, idempotency_key)
    values ('2027-01-05', 'waunakee', $1, 'refund', 2000, 'Overpaid', 'submitted', '60001', 'lead@example.test', 'a'), ('2027-01-06', 'waunakee', $1, 'credit', 900, 'Goodwill', 'none', null, 'lead@example.test', 'b')`, [kid.family]);
  assert.equal(total((await page(kid.family)).items, '2027'), 10000);
});

test('another family, a payment with no student, and an order matched by name are never in the answer', async () => {
  const kid = await w.kid({ name: 'Ada' });
  const other = await w.kid({ name: 'Ada' });
  await gymdesk(other, { description: 'Theirs' });
  await gymdesk(null, { description: 'Nobody', billed_to: 'Pat Sample' });
  await order({}, 'Nobody tee');
  // The loader put a family on it from the buyer's name and the item.
  await order({ family_id: kid.family }, 'By name');
  await order({ family_id: kid.family, member_id: kid.member }, 'By name too');
  // An email two families have says nothing.
  await w.pool.query(`update guardians set secondary_email = 'both@example.test'`);
  await order({ family_id: kid.family, customer_email: 'both@example.test' }, 'Shared email');
  assert.deepEqual((await page(kid.family)).items, []);
  assert.deepEqual((await page(other.family)).items.map(item => item.what), ['Theirs']);
  // A parent of both families sees both.
  assert.equal((await page(kid.family, other.family)).items.some(item => item.what === 'Theirs'), true);
});

test('an order by this family’s own email, or on the same charge as their payment, is theirs', async () => {
  const kid = await w.kid();
  const email = (await w.one('select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1', [kid.family])).email;
  await order({ family_id: kid.family, customer_email: email }, 'By email');
  await gymdesk(kid, { gateway_txn_ref: '60020', invoice_ref: '80' });
  await order({ member_id: kid.member, family_id: kid.family, gateway_txn_ref: '60020', invoice_ref: '81' }, 'Same charge');
  assert.deepEqual((await page(kid.family)).items.map(item => item.what).sort(), ['By email', 'Same charge', 'Taekwondo']);
});

test('after a student changes households neither one sees the earlier payments, and both are told to ask', async () => {
  const kid = await w.kid();
  const stays = await w.kid({ family: kid.family, name: 'Stays' });
  const next = await w.kid();
  await gymdesk(kid, { paid_on: '2026-05-01', description: 'Before' });
  await gymdesk(kid, { paid_on: '2026-12-20', description: 'After' });
  await gymdesk(stays, { description: 'Stayed' });
  await w.pool.query('update members set family_id = $2 where id = $1', [kid.member, next.family]);
  await w.pool.query(`insert into profile_audit (at, actor_email, actor_role, actor_kind, action, entity_type, entity_id, family_id, field, old_value, new_value)
    values ('2026-12-10 18:00Z', 'lead@example.test', 'admin', 'staff', 'household.move', 'member', $1, $3::uuid, 'householdId', $2, $4)`, [kid.member, kid.family, next.family, next.family]);
  const [from, to] = [await page(kid.family), await page(next.family)];
  assert.deepEqual([from.items.map(item => item.what), from.askSchoolAboutEarlier], [['Stayed'], true]);
  assert.deepEqual([to.items.map(item => item.what), to.askSchoolAboutEarlier], [['After'], true]);
});

test('two parents who share the bill see no GymDesk payment, because it does not say who paid', async () => {
  const kid = await w.kid();
  const other = await w.kid();
  await gymdesk(kid);
  await gymdesk(other);
  await w.pool.query('create table if not exists payment_splits (family_id uuid)');
  await w.pool.query('insert into payment_splits (family_id) values ($1)', [kid.family]);
  try {
    assert.deepEqual([(await page(kid.family)).items, (await page(kid.family)).askSchoolAboutEarlier], [[], true]);
    assert.equal((await page(other.family)).items.length, 1);
  } finally { await w.pool.query('drop table payment_splits'); }
});

test('no more of a card number than its last four digits is ever sent', () => {
  assert.equal(shortNumbers('Paid with 4111 1111 1111 1111 on 2026-05-01'), 'Paid with 1111 on 2026-05-01');
  assert.equal(shortNumbers('May 2026-05-01 2026-05-31'), 'May 2026-05-01 2026-05-31');
  assert.deepEqual(['Visa ****1111', 'Visa ending in 1111', 'Payment Card', 'Cash', '4111111111111111'].map(methodWords), ['Visa ending 1111', 'Visa ending 1111', 'Card', 'Cash', '1111']);
});
