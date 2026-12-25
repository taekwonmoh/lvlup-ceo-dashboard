/** Billing faults found in the last review. Real database, invented families, fake cards. */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { nextDraft } from '../src/payment-method-service.ts';
import { upcomingBill } from '../src/billing-price.ts';
import { billingHistory } from '../src/member-billing.ts';
import { reviewLinkInForce, saveReviewLink } from '../src/review-link.ts';
import { chicagoToday } from '../src/dates.ts';
import { addDays } from '../src/billing.ts';
import { makeWorld } from './billing-world.ts';

let w: Awaited<ReturnType<typeof makeWorld>>;
before(async () => { w = await makeWorld('crm_release_fixes'); });
after(async () => { await w?.pool.end(); });
beforeEach(async () => { await w.reset(); });

const history = async (family: string) => (await billingHistory(w.pool as any, {
  actor: { role: 'member', email: 'parent@example.test', locationIds: [], familyIds: [family], memberId: null, canFinance: false, exp: 9999999999 },
} as any)).items;

test('a payment that was declined and then went through shows once, as paid', async () => {
  const kid = await w.kid();
  w.answers.set(kid.profile, ['decline']);
  await w.through('2027-01-01', '2027-01-04');
  assert.equal((await w.item(kid, '2027-01-01')).status, 'charged', 'the second try went through');
  const items = await history(kid.family);
  assert.equal(items.length, 1, JSON.stringify(items));
  assert.equal(items[0].amountCents, 10000);
});

test('after a decline the family sees the day the card is tried again, not the next month', async () => {
  const today = chicagoToday();
  await w.pool.query(`update merchant_accounts set billing_start_on = $1::date - 5`, [today]);
  await w.startOn('waunakee', addDays(today, -5));
  const kid = await w.kid({ dueOn: today });
  w.answers.set(kid.profile, ['decline']);
  await w.at(today).run();
  const retry = String((await w.one(`select retry_on::text as on from recurring_billing_items where schedule_id = $1`, [kid.schedule])).on);
  assert.equal(retry, addDays(today, 3));
  const next = await nextDraft(w.pool as any, kid.family, 'waunakee');
  assert.deepEqual([next?.nextOn, next?.amountCents], [retry, 10000]);
});

test('a school has one review link, and clearing it clears it everywhere', async () => {
  const older = async () => (await w.one(`select review_url from location_automation_settings where location_id = 'waunakee'`)).review_url;
  assert.equal(await reviewLinkInForce(w.pool as any, 'waunakee'), null, 'the made-up address in the migration is not a link');
  await saveReviewLink(w.pool as any, 'waunakee', 'https://g.page/r/first', 'lead@example.test');
  assert.deepEqual([await reviewLinkInForce(w.pool as any, 'waunakee'), await older()], ['https://g.page/r/first', 'https://g.page/r/first']);
  await saveReviewLink(w.pool as any, 'waunakee', null, 'lead@example.test');
  assert.deepEqual([await reviewLinkInForce(w.pool as any, 'waunakee'), await older()], [null, '']);
});

test('GymDesk is named only for a membership GymDesk has', async () => {
  const owner = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9999999999 } as any;
  await w.pool.query(`update merchant_accounts set tuition_billing_on = false, billing_start_on = null`);
  const old = await w.kid({ dueOn: '2027-01-05' });
  const fresh = await w.kid({ dueOn: '2027-01-05' });
  await w.pool.query(`update imported_billing_schedules set source = 'crm' where id = $1`, [fresh.schedule]);
  const from = async (membership: string) => {
    const bill = await upcomingBill(w.pool as any, owner, membership) as any;
    return [bill.gymdeskCollects, bill.deskCollects];
  };
  assert.deepEqual(await from(old.membership), [true, false]);
  assert.deepEqual(await from(fresh.membership), [false, true]);
});
