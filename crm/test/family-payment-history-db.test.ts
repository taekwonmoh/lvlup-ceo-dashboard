/** What a family paid in GymDesk, beside what they paid here. Real database, invented families, no network. */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { methodWords, shortNumbers } from '../src/family-payment-history.ts';
import { memberBillingSummary, type BillingHistoryItem } from '../src/member-billing.ts';
import type { Actor } from '../src/auth.ts';
import { chicagoToday } from '../src/dates.ts';
import { lookupParentByEmail } from '../src/parent-identity.ts';
import { applyRealHouseholdOp } from '../src/profile-household-apply.ts';
import { startViewAs } from '../src/view-as.ts';
import { makeWorld, type Kid } from './billing-world.ts';

let w: Awaited<ReturnType<typeof makeWorld>>;
let n = 0;
before(async () => { w = await makeWorld('crm_family_payment_history'); });
after(async () => { await w?.pool.end(); });
beforeEach(async () => { await w.reset(); await w.pool.query('truncate imported_shop_orders, profile_audit cascade'); });

const parent = (...families: string[]): Actor => ({ role: 'guardian', email: 'parent@example.test', locationIds: [], familyIds: families, memberId: null, canFinance: false, platformRole: 'family', exp: 9999999999 });
/** What a parent of these families gets. */
async function page(...families: string[]) {
  const guardian = await w.one(`insert into guardians (email, first_name, last_name) values ('parent@example.test', 'Pat', 'Sample') on conflict (email) do update set first_name = excluded.first_name returning id`);
  await w.pool.query('delete from guardian_families where guardian_id = $1', [guardian.id]);
  for (const family of families) await w.pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'contact')`, [family, guardian.id]);
  return memberBillingSummary(w.pool as any, { actor: parent(...families) });
}
const emailOf = async (family: string) => String((await w.one('select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1 order by g.created_at limit 1', [family])).email);
/** The same login the family site gets, through the real door. */
async function signIn(email: string) {
  const match = await lookupParentByEmail(w.pool as any, email);
  return w.login({ role: match!.role, email, familyIds: match!.familyIds, memberId: match!.memberId, canFinance: false, platformRole: 'family' });
}
const billing = async (email: string) => w.call(await signIn(email), 'GET', '/v1/me/billing');
const household = (op: 'move' | 'merge', body: Record<string, unknown>) => applyRealHouseholdOp({
  pool: w.pool as any, env: { PROFILE_EDIT_ENABLED: '1' } as any, op, body, actor: { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9999999999 },
});
const whats = (items: BillingHistoryItem[]) => items.map(item => item.what || item.label).sort();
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

test('a payment or a shop order on the day of the move is shown to neither household, and both are told to ask', async () => {
  const today = chicagoToday();
  for (const what of ['payment', 'order']) {
    const kid = await w.kid({ name: 'Mover' });
    const next = await w.kid({ name: 'Dst' });
    if (what === 'payment') await gymdesk(kid, { paid_on: today, description: 'That day' });
    else await order({ member_id: kid.member, family_id: kid.family, gymdesk_member_id: kid.gymdesk, sold_on: today }, 'That day');
    await household('move', { memberId: kid.member, householdId: next.family });
    for (const family of [kid.family, next.family]) {
      const seen = await page(family);
      assert.deepEqual([seen.items, seen.askSchoolAboutEarlier], [[], true], what);
    }
    // The day after, it is the new household's.
    await w.pool.query(`update imported_payments set paid_on = paid_on + 1 where member_id = $1`, [kid.member]);
    await w.pool.query(`update imported_shop_orders set sold_on = sold_on + 1 where member_id = $1`, [kid.member]);
    assert.deepEqual(whats((await page(next.family)).items), ['That day'], what);
  }
});

test('two parents who share the bill see no GymDesk payment, because it does not say who paid', async () => {
  const kid = await w.kid();
  const other = await w.kid();
  await gymdesk(kid);
  await gymdesk(other);
  await w.pool.query(`insert into payment_splits (family_id, location_id, share_kind, first_percent, start_on, created_by) values ($1, 'waunakee', 'percent', 50, '2027-01-01', 'test')`, [kid.family]);
  try {
    assert.deepEqual([(await page(kid.family)).items, (await page(kid.family)).askSchoolAboutEarlier], [[], true]);
    assert.equal((await page(other.family)).items.length, 1);
  } finally { await w.pool.query('delete from payment_splits'); }
});

test('no more of a card number than its last four digits is ever sent', () => {
  const number = '4111' + '1111'.repeat(3);
  assert.equal(shortNumbers(`Paid with ${number.replace(/\d{4}(?=\d)/g, '$& ')} on 2026-05-01`), 'Paid with 1111 on 2026-05-01');
  assert.equal(shortNumbers('May 2026-05-01 2026-05-31'), 'May 2026-05-01 2026-05-31');
  assert.deepEqual(['Visa ****1111', 'Visa ending in 1111', 'Payment Card', 'Cash', number].map(methodWords), ['Visa ending 1111', 'Visa ending 1111', 'Card', 'Cash', '1111']);
});

test('a parent who is a student in another family gets only their own family, and a student login gets no payments', async () => {
  const mine = await w.kid({ name: 'Mine' });
  const other = await w.kid({ name: 'Uncle' });
  await gymdesk(mine, { description: 'Mine' });
  await gymdesk(other, { description: 'Theirs', total_cents: 99900 });
  await w.deskPaid(other.family, '2027-01-04', 7000);
  const email = await emailOf(mine.family);
  const grown = await w.kid({ name: 'Grown', family: other.family, card: false });
  await w.pool.query('update members set email = $2 where id = $1', [grown.member, email]);
  assert.equal((await lookupParentByEmail(w.pool as any, email))!.familyIds.length, 2, 'the login itself reaches both');
  const seen = (await billing(email)).body;
  assert.deepEqual([whats(seen.items), total(seen.items, '2026'), seen.cardsOnFile.length], [['Mine'], 10300, 1]);
  // Staff who look at that page get the same, cards included.
  const view = await startViewAs(w.pool as any, { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9999999999 }, { memberId: mine.member }) as any;
  const token = 'Bearer ' + view.body.url.split('viewas=')[1];
  assert.deepEqual(whats((await w.call(token, 'GET', '/v1/me/billing')).body.items), ['Mine']);
  assert.deepEqual((await w.call(token, 'GET', '/v1/me/payment-methods')).body.schools.map((school: any) => school.familyId), [mine.family]);
  // A teenager with a login of their own.
  await w.pool.query(`update members set email = 'teen@example.test' where id = $1`, [grown.member]);
  for (const [method, path] of [['GET', '/v1/me/billing'], ['POST', '/v1/me/billing/pay']]) {
    await assert.rejects(async () => {
      const answer = await w.call(await signIn('teen@example.test'), method, path, { amountCents: 100 });
      if (answer.status >= 400) throw Object.assign(new Error(answer.body.error.message), answer.body.error);
    }, (err: any) => err.code === 'guardian_only', path);
  }
});

test('staff who look at a family see only the payments of their own schools, and are told there are more', async () => {
  const kid = await w.kid({ name: 'Ada' });
  await gymdesk(kid, { location_id: 'verona', description: 'Verona tuition' });
  await gymdesk(kid, { description: 'Waunakee tuition' });
  await w.deskPaid(kid.family, '2027-01-03', 3000, { locationId: 'verona', lines: [{ category: 'tuition', description: 'Verona desk', amountCents: 3000 }] });
  await w.pool.query(`insert into account_adjustments (occurred_on, location_id, family_id, kind, amount_cents, reason, gateway_status, actor_email, idempotency_key)
    values ('2027-01-06', 'verona', $1, 'credit', 900, 'Goodwill', 'none', 'lead@example.test', 'v')`, [kid.family]);
  const lot = await w.one(`insert into tuition_credits (family_id, location_id, amount_cents, remaining_cents, reason, note) values ($1, 'verona', 4000, 4000, 'manual_staff', 'x') returning id`, [kid.family]);
  await w.pool.query(`insert into tuition_credit_events (credit_id, family_id, action, amount_cents, remaining_cents, bill_date) values ($1, $2, 'applied', 500, 4000, '2027-01-04')`, [lot.id, kid.family]);
  await w.pool.query(`insert into billing_charge_ledger (membership_id, location_id, period_on, invoice_number, amount_cents, status) values ($1, 'verona', '2027-01-02', 'r-verona-1', 2500, 'failed')`, [kid.membership]);
  await w.card(kid.family, 'verona', '81990444');
  const look = async (platformRole: string, locationIds: string[]) => {
    const role = platformRole === 'owner' ? 'admin' : 'staff';
    const view = await startViewAs(w.pool as any, { role, email: `${platformRole}@example.test`, locationIds, familyIds: [], memberId: null, canFinance: false, platformRole, exp: 9999999999 } as any, { memberId: kid.member }) as any;
    return (await w.call('Bearer ' + view.body.url.split('viewas=')[1], 'GET', '/v1/me/billing')).body;
  };
  for (const role of ['school_lead', 'front_desk', 'ops']) {
    const seen = await look(role, ['waunakee']);
    assert.deepEqual([whats(seen.items), seen.otherSchoolsLeftOut, seen.balance.pastDueCents, seen.balance.creditCents, seen.cardsOnFile.length], [['Waunakee tuition'], true, 0, 0, 1], role);
    assert.ok(!/verona/i.test(JSON.stringify(seen)), role);
  }
  const both = await look('school_lead', ['waunakee', 'verona']);
  assert.deepEqual([both.items.length, both.otherSchoolsLeftOut, both.balance.pastDueCents, both.balance.creditCents], [6, undefined, 2500, 4000]);
  assert.equal((await look('owner', [])).items.length, 6);
  const family = (await billing(await emailOf(kid.family))).body;
  assert.deepEqual([family.items.length, family.otherSchoolsLeftOut], [6, undefined]);
});

test('two households that are merged are one family, with every payment of both once', async () => {
  const from = await w.kid({ name: 'Src', dueOn: '2027-01-02' });
  const into = await w.kid({ name: 'Dst', dueOn: '2027-06-02' });
  await gymdesk(from, { description: 'Src old' });
  await gymdesk(into, { description: 'Dst old' });
  await order({ family_id: from.family, customer_email: await emailOf(from.family) }, 'Src tee');
  await w.at('2027-01-02').run();
  const charge = await w.one(`select payment_ref, total_cents from manual_payments where family_id = $1`, [from.family]);
  assert.equal(charge.total_cents, 10000, 'the morning run took it from the first household');
  await w.deskPaid(from.family, '2027-01-04', 12000);
  await w.deskPaid(into.family, '2027-01-05', 5000);
  await w.pool.query(`insert into account_adjustments (occurred_on, location_id, family_id, kind, amount_cents, reason, gateway_status, original_trans_id, actor_email, idempotency_key)
    values ('2027-01-05', 'waunakee', $1, 'refund', 2000, 'Overpaid', 'submitted', '60001', 'lead@example.test', 'm')`, [from.family]);
  const [left, right] = [await emailOf(from.family), await emailOf(into.family)];
  await household('merge', { sourceId: from.family, targetId: into.family, confirm: true });
  const seen = (await billing(right)).body;
  assert.deepEqual([total(seen.items, '2027'), total(seen.items, '2026'), seen.items.length, seen.askSchoolAboutEarlier], [10000 + 12000 + 5000 - 2000, 10300 * 2 + 2110, 7, undefined]);
  // Whoever is still on the one that was merged away keeps what was paid there, and is told to ask.
  const old = (await billing(left)).body;
  assert.deepEqual([total(old.items, '2027'), old.askSchoolAboutEarlier], [20000, true]);
  assert.ok(!whats(old.items).includes('Dst old'));
  const cards = (await w.call(await signIn(left), 'GET', '/v1/me/payment-methods')).body;
  assert.deepEqual(cards.upcoming.lines.map((line: any) => line.kind), ['unknown'], 'the bills went to the other household, so this is not "nothing"');
  // A second merge, and a parent who is on both ends of it.
  const last = await w.kid({ name: 'Last', dueOn: '2027-06-02' });
  await household('merge', { sourceId: into.family, targetId: last.family, confirm: true });
  assert.equal(total((await billing(await emailOf(last.family))).body.items, '2027'), 25000);
  const both = await page(from.family, last.family);
  assert.deepEqual([total(both.items, '2027'), both.items.length, both.askSchoolAboutEarlier], [25000, 7, undefined]);
});

test('after a move, what the first household was charged stays with it and is not in the other one’s total', async () => {
  const kid = await w.kid({ name: 'Mover', dueOn: '2027-01-02' });
  const next = await w.kid({ name: 'Dst', dueOn: '2027-06-02' });
  await w.at('2027-01-02').run();
  await household('move', { memberId: kid.member, householdId: next.family });
  assert.equal(total((await page(kid.family)).items, '2027'), 10000);
  assert.deepEqual((await page(next.family)).items, []);
});

test('a move between two families of the same parent hides nothing', async () => {
  const kid = await w.kid({ name: 'Mover' });
  const next = await w.kid({ name: 'Dst' });
  await gymdesk(kid, { description: 'Before' });
  await household('move', { memberId: kid.member, householdId: next.family });
  const both = await page(kid.family, next.family);
  assert.deepEqual([whats(both.items), both.askSchoolAboutEarlier], [['Before'], undefined]);
  assert.deepEqual((await page(next.family)).items, []);
});

test('a student who moved with only a shop order leaves a note at both households', async () => {
  const kid = await w.kid({ name: 'Mover' });
  const next = await w.kid({ name: 'Dst' });
  await order({ member_id: kid.member, family_id: kid.family, gymdesk_member_id: kid.gymdesk }, 'Only a tee');
  await household('move', { memberId: kid.member, householdId: next.family });
  for (const family of [kid.family, next.family]) {
    const seen = await page(family);
    assert.deepEqual([seen.items, seen.askSchoolAboutEarlier], [[], true]);
  }
  // Nothing was bought before, so there is nothing to ask about.
  const other = await w.kid();
  await household('move', { memberId: other.member, householdId: next.family });
  assert.equal((await page(other.family)).askSchoolAboutEarlier, undefined);
});
