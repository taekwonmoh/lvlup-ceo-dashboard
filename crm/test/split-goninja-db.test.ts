/**
 * Two parents who pay separately, next to the other rules of the same run: a Go Ninja bill on a card
 * saved at LVLUP, the daily limit, and one GymDesk payment for several children. A real database, a
 * fake card network, and invented families.
 */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';
import { borrowedMethod, lvlupCover } from '../src/goninja-card.ts';
import { cardChoices } from '../src/goninja-card-desk.ts';
import { startRun } from '../src/daily-recurring-billing.ts';
import { planFamily } from '../src/billing-family.ts';
import { chargeShare, openAndCharge } from '../src/split-shares.ts';
import { loadBillingConfig } from '../src/billing-plan.ts';
import { ENV, gymdeskFile, makeWorld, type World } from './billing-world.ts';
import { agreeWhole, payerCard, sharesOf, splitKid } from './split-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_split_goninja_test'); });
after(async () => { await w.pool.end(); });

const DUE = '2027-01-05';
beforeEach(async () => {
  await w.reset();
  await w.pool.query(`update merchant_accounts set tuition_billing_on = true, billing_start_on = '2027-01-01' where location_id = 'goninja_waunakee'`);
  await w.pool.query(`insert into imported_payments (location_id, gymdesk_member_id, gymdesk_ref, paid_on, amount_cents, status, kind, imported_at)
    values ('goninjaW', 'gd-other', 'other-goninjaW', '2027-01-01', 4200, 'void', 'tuition', '2027-01-01 18:00')`);
  await gymdeskFile(w.pool, 'goninjaW', '2027-01-01 18:00');
  await w.pool.query('update recurring_billing_config set goninja_uses_lvlup_card = true');
});

const ninja = (over: Parameters<World['kid']>[0] = {}) => w.kid({ location: 'goninjaW', card: false, dueOn: DUE, cents: 11900, planName: 'After School', ...over });
const sent = () => w.charges.map(charge => [charge.merchant, charge.profile, charge.cents]);
const lineAt = async (schedule: string, day = DUE) => (await planFamily(w.pool as never, { scheduleId: schedule, on: day })).lines.find(line => line.scheduleId === schedule)!;
const brief = async (kid: Parameters<typeof sharesOf>[1]) => (await sharesOf(w, kid, '2027-01-01')).map(share => [share.status, share.reason, share.attempt_count]);

test('a Go Ninja bill never takes one parent\'s LVLUP card, and no page names that card', async () => {
  const kid = await splitKid(w);
  const small = await ninja({ family: kid.family });
  await w.through('2027-01-01', DUE);
  assert.deepEqual(sent(), [['waunakee', kid.pat.profile, 10450], ['waunakee', kid.lee.profile, 10450]]);
  const line = await lineAt(small.schedule);
  assert.deepEqual([line.action, line.reason, line.method], ['decide', 'other_bills_payer', null]);
  assert.equal(await borrowedMethod(w.pool as never, kid.family, 'goninja_waunakee', DUE), null);
  const cover = await lvlupCover(w.pool as never, DUE);
  assert.ok(![...cover.covered, ...cover.choose].some(key => key.startsWith(kid.family)));
  await assert.rejects(cardChoices(w.pool as never, { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [] } as never, small.schedule, new Date(DUE + 'T12:00:00Z')), { code: 'own_cards' });
});

test('the parent who agreed to pay the Go Ninja bill pays it with their own card there, not with the one at LVLUP', async () => {
  const kid = await splitKid(w, { otherBills: 1 });
  const small = await ninja({ family: kid.family });
  await agreeWhole(w, kid, kid.pat, small, 11900);
  await w.through('2027-01-01', DUE);
  assert.equal(w.charges.some(charge => charge.cents === 11900), false);
  assert.deepEqual([(await lineAt(small.schedule)).noMethod], ['no_saved_method']);
  const lvlup = kid.pat.profile;
  await payerCard(w, kid.family, kid.pat, { location: 'goninja_waunakee' });
  await w.at('2027-01-06').run();
  assert.notEqual(kid.pat.profile, lvlup);
  assert.deepEqual(sent().filter(([, , cents]) => cents === 11900), [['goninja_waunakee', kid.pat.profile, 11900]]);
});

test('until the first split bill nothing changes: the Go Ninja bill still goes to the LVLUP card of the parent who pays now', async () => {
  const kid = await splitKid(w, { startOn: '2027-03-01', allStudents: true, dueOn: '2027-03-01', noCard: [1, 2] });
  const small = await ninja({ family: kid.family });
  await w.card(kid.family, 'waunakee', '85100001');
  const give = (guardian: string) => w.pool.query(
    `insert into payer_payment_methods (payment_profile_id, family_id, guardian_id, is_default, assigned_by) select id, $1, $2, true, 'staff' from payment_profiles where payment_profile_id = '85100001'
     on conflict (payment_profile_id, family_id) do update set guardian_id = excluded.guardian_id`, [kid.family, guardian]);
  await give(kid.pat.id);
  await w.at(DUE).run();
  assert.deepEqual(sent(), [['waunakee', '85100001', 11900]]);
  const item = await w.item(small, DUE);
  assert.deepEqual([item.status, item.merchant_location_id, item.payer_guardian_id], ['charged', 'waunakee', kid.pat.id]);
});

test('the daily limit holds for each share, and what a share took counts for the bills after it', async () => {
  const kid = await splitKid(w);
  const config = await loadBillingConfig(w.pool as never);
  const line = (await planFamily(w.pool as never, { scheduleId: kid.schedule, on: '2027-01-01', config })).lines[0];
  assert.equal(line.action, 'split');
  // Room for one share only: something else was charged since the plan was made.
  await w.pool.query(`update merchant_accounts set billing_day_cap_cents = 15000 where location_id = 'waunakee'`);
  const runId = await startRun(w.pool as never, { on: '2027-01-01', mode: 'live', triggeredBy: 'cron', actorEmail: null, locationIds: ['waunakee'] } as never);
  const ctx = { pool: w.pool, env: ENV, deps: w.deps(), runId, on: '2027-01-01', now: new Date('2027-01-01T12:00:00Z'), config } as never;
  await openAndCharge(ctx, line);
  assert.deepEqual(sent(), [['waunakee', kid.pat.profile, 10450]]);
  assert.deepEqual(await brief(kid), [['paid', null, 1], ['due', null, 0]]);
  const other = await w.kid({ cents: 5000 });
  assert.equal((await lineAt(other.schedule, '2027-01-01')).reason, 'over_day_cap');
  // A person may go past it. The next morning would have taken it too.
  const share = (await planFamily(w.pool as never, { scheduleId: kid.schedule, on: '2027-01-01', config })).lines.find(row => row.share)!;
  assert.deepEqual([share.action, share.reason], ['skip', 'over_day_cap']);
  await chargeShare(ctx, { ...share, action: 'share', reason: null }, { pastLimit: true });
  assert.deepEqual(await brief(kid), [['paid', null, 1], ['paid', null, 1]]);
});

test('a share the limit left is charged the next morning, once', async () => {
  const kid = await splitKid(w);
  await w.pool.query(`update merchant_accounts set billing_day_cap_cents = 20900 where location_id = 'waunakee'`);
  w.answers.set(kid.lee.profile, ['decline']);
  await w.run();
  await w.pool.query(`update merchant_accounts set billing_day_cap_cents = 10000 where location_id = 'waunakee'`);
  await w.at('2027-01-04').run();
  assert.equal(w.charges.length, 2);
  await w.pool.query(`update merchant_accounts set billing_day_cap_cents = null where location_id = 'waunakee'`);
  await w.at('2027-01-05').run();
  await w.at('2027-01-06').run();
  assert.deepEqual(sent().slice(2), [['waunakee', kid.lee.profile, 10450]]);
});

test('one GymDesk payment for two children, some days before this bill, holds the share that is still open', async () => {
  const kid = await splitKid(w);
  const sister = await w.kid({ family: kid.family, card: false, dueOn: '2027-01-20' });
  w.answers.set(kid.lee.profile, ['decline']);
  await w.run();
  assert.equal(w.charges.length, 2);
  await w.gymdeskPaid(sister, '2026-12-20', 30900);
  const share = (await planFamily(w.pool as never, { scheduleId: kid.schedule, on: '2027-01-04' })).lines.find(row => row.share)!;
  assert.deepEqual([share.action, share.reason, share.gymdeskPaid.length], ['decide', 'gymdesk_unclear', 1]);
  await w.at('2027-01-04').run();
  assert.equal(w.charges.length, 2);
});
