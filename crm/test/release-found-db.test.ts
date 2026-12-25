/**
 * Problems found while walking the merged release, one test each. Invented families, a real
 * local database, and a fake card network.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { billingPreflight } from '../src/billing-preflight.ts';
import type { BillingScheduleRow } from '../src/gymdesk-export.ts';
import { importBillingSchedules } from '../src/import-job.ts';
import { withTx } from '../src/query.ts';
import { makeWorld, type Kid, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_release_found_test'); });
after(async () => { await w.pool.end(); });
beforeEach(() => w.reset());

const listed = async (id: string, on = '2026-12-26') => (await billingPreflight(w.pool as any, { locationIds: ['waunakee', 'eastmad'], today: on })).find(check => check.id === id)!.rows;
const names = async (id: string, on?: string) => (await listed(id, on)).map(row => row.membershipId).sort();

// ---------------------------------------------------------------------------
// Before monthly billing is turned on
// ---------------------------------------------------------------------------

test('a student GymDesk stopped listing is on the list, unless they are prepaid, added here, or the school already bills here', async () => {
  const quit = await w.kid({ dueOn: '2027-01-12', cents: 9450 });
  const stays = await w.kid({ dueOn: '2027-01-12' });
  const prepaid = await w.kid({ dueOn: '2028-01-01' });
  const addedHere = await w.kid({ dueOn: '2027-01-12' });
  const gone = (kid: Kid, at = '2026-12-20') => w.pool.query('update imported_billing_schedules set gymdesk_missing_at = $2::timestamp at time zone 'America/Chicago', crm_amount_owned = true where id = $1', [kid.schedule, at]);
  for (const kid of [quit, prepaid, addedHere]) await gone(kid);
  await w.pool.query(`update imported_billing_schedules set source = 'crm' where id = $1`, [addedHere.schedule]);
  assert.deepEqual(await names('gymdesk_gone'), [quit.membership]);
  assert.equal((await listed('gymdesk_gone'))[0].detail, 'GymDesk has not listed Standard since 2026-12-20. The next bill here is $94.50 on 2027-01-12. If they left, cancel the membership.');
  // The school started here on January 1, and its GymDesk plans are stopped after that.
  await gone(stays, '2027-01-05');
  assert.deepEqual(await names('gymdesk_gone', '2027-01-06'), [quit.membership]);
});

test('a student who trains for free in GymDesk is on the list before the list price is charged', async () => {
  const paid = async (kid: Kid, on: string, total: number, plan = 'Standard') => {
    await w.gymdeskPaid(kid, on, 18900, { total, fee: 0, tax: 0 });
    await w.pool.query(`update imported_payments set payment_class = 'Recurring', description = $3 where gymdesk_member_id = $1 and paid_on = $2::date`, [kid.gymdesk, on, plan]);
  };
  const free = await w.kid({ cents: 18900 });
  await paid(free, '2026-11-01', 18900);
  await paid(free, '2026-12-01', 0);
  const discounted = await w.kid({ cents: 18900 });
  await paid(discounted, '2026-12-01', 9450);
  const usual = await w.kid({ cents: 18900 });
  await paid(usual, '2026-12-01', 18900);
  await w.pool.query(`update imported_billing_schedules set rate_2027_cents = 19900, rate_effective_on = '2027-01-01' where id = $1`, [usual.schedule]);
  const cash = await w.kid({ cents: 18900, cash: true });
  await paid(cash, '2026-12-01', 0);
  // Moved to a plan with another name. The free payment still has the old one.
  const moved = await w.kid({ cents: 18900, planName: '2027 Tigers' });
  await paid(moved, '2026-12-01', 0, 'Tigers');
  assert.deepEqual(await names('far_above_gymdesk'), [free, discounted, moved].map(kid => kid.membership).sort());
  const row = (await listed('far_above_gymdesk')).find(item => item.membershipId === free.membership)!;
  assert.equal(row.detail, 'Standard. GymDesk took $0.00 on 2026-12-01. The first bill here is $189.00 on 2027-01-01.');
  await w.pool.query('update imported_billing_schedules set amount_cents = 0 where id = $1', [free.schedule]);
  assert.ok(!(await names('far_above_gymdesk')).includes(free.membership));
});

test('a GymDesk load without the rate files does not put the old price back', async () => {
  const kid = await w.kid({ cents: 18900 });
  const other = await w.kid({ cents: 18900 });
  const load = (over: Partial<BillingScheduleRow>, plainPricesOk?: boolean) => withTx(w.pool as any, client => importBillingSchedules(client as any, {
    schedules: [kid, other].map(one => ({
      memberId: one.gymdesk, planName: 'Standard', amountCents: 18900, frequency: 'monthly', nextBillOn: '2027-01-05', paymentMethodType: 'card', status: 'active', discountBps: 0,
      locationId: 'waunakee', locationName: 'LVLUP Waunakee', anchorDay: null, rateEffectiveOn: '2027-01-05', ...over,
    })) as BillingScheduleRow[],
    matchLine: true, completeFor: ['waunakee'], unreadMemberIds: [], plainPricesOk,
  }));
  const price = async () => await w.one('select rate_2027_cents, rate_source, crm_next_bill_on::text as next from imported_billing_schedules where id = $1', [kid.schedule]);
  await load({ rate2027Cents: 19900, rateSource: 'option_c_final' });
  assert.deepEqual([(await price()).rate_2027_cents, (await price()).rate_source], [19900, 'option_c_final']);
  const plain = { rate2027Cents: 18900, rateSource: 'gymdesk' };
  await assert.rejects(load({ ...plain, nextBillOn: '2027-01-09' }), /2 students have prices from a rate file that this load does not have\. Load again with the rate files, or with --plain-prices/);
  assert.deepEqual(await price(), { rate_2027_cents: 19900, rate_source: 'option_c_final', next: '2027-01-05' });
  // The same files again are fine, and so is a price kept here.
  await load({ rate2027Cents: 19900, rateSource: 'option_c_final' });
  await w.pool.query('update imported_billing_schedules set crm_amount_owned = true');
  await load(plain);
  assert.equal((await price()).rate_2027_cents, 19900);
  await w.pool.query('update imported_billing_schedules set crm_amount_owned = false');
  await load(plain, true);
  assert.deepEqual([(await price()).rate_2027_cents, (await price()).rate_source], [18900, 'gymdesk']);
});
