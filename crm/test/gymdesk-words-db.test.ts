/**
 * Who takes tuition, in words. Where the CRM bills a school, no page may say that GymDesk or the old
 * way still does. Where it does not bill yet, the same pages still say it. Real database, invented people.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '../src/auth.ts';
import { addDays } from '../src/billing.ts';
import { canceledButListed } from '../src/gymdesk-canceled.ts';
import { chicagoToday } from '../src/dates.ts';
import { handlePaymentMethods } from '../src/flexible-payments.ts';
import { handleMemberPaymentMethods } from '../src/member-payment-methods.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_gymdesk_words'); });
after(async () => { await w?.pool.end(); });
beforeEach(() => w.reset());

const TODAY = chicagoToday();
const owner: Actor = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9999999999 };
const ON = { ...ENV, CARD_ON_FILE_ENABLED: '1' };

/** What each page is told about who takes this student's tuition. */
async function told(kid: Kid) {
  const email = (await w.one('select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1', [kid.family])).email;
  const parent: Actor = { role: 'guardian', email, locationIds: [], familyIds: [kid.family], memberId: null, canFinance: false, platformRole: 'family', exp: 9999999999 };
  const family = (await handleMemberPaymentMethods({ method: 'GET', parts: ['v1', 'me', 'payment-methods'], search: new URLSearchParams(), actor: parent, body: {}, pool: w.pool as any, env: ON as any })).body as any;
  const staff = async (method: string, tail: string[] = []) => (await handlePaymentMethods({
    method, parts: ['v1', 'payment-methods', ...tail], search: new URLSearchParams({ memberId: kid.member }), actor: owner, body: { memberId: kid.member }, pool: w.pool as any, env: ON as any,
  })).body as any;
  const cards = await staff('GET');
  const removal = await staff('GET', [cards.methods[0].id, 'removal']);
  const profile = (await w.call(w.login(), 'GET', '/v1/desk/members/' + kid.member)).body.upcoming;
  const credits = (await w.call(w.login(), 'GET', '/v1/tuition-credits?memberId=' + kid.member)).body;
  const settings = (await w.call(w.login(), 'GET', '/v1/settings/waunakee')).body;
  return {
    familyNotice: family.notice, cardList: cards.gymdeskDrafts, removal: /GymDesk/.test(removal.warnings.join(' ')), profile: profile.gymdeskCollects, credits: credits.gymdeskCollects,
    settings: settings.status.monthlyBilling,
  };
}
const cancel = async (kid: Kid) => (await w.call(w.login(), 'POST', '/v1/members/pipeline/cancel', { memberId: kid.member, reason: 'Moved away', canceledOn: TODAY })).body.gymdeskCharges;
const NOTHING = { familyNotice: null, cardList: false, removal: false, profile: false, credits: [] };

test('where the CRM bills, nobody is told that GymDesk still does, whatever dates GymDesk left behind', async () => {
  await w.startOn('waunakee', addDays(TODAY, -3));
  const next = await w.kid({ dueOn: addDays(TODAY, 6) });
  assert.deepEqual(await told(next), { ...NOTHING, settings: 'on' });
  assert.equal(await cancel(next), false);
  // GymDesk's own date stays where the last load left it, before the CRM's first day.
  const moved = await w.kid({ dueOn: addDays(TODAY, 6) });
  await w.pool.query(`update imported_billing_schedules set gymdesk_next_bill_on = $2 where id = $1`, [moved.schedule, addDays(TODAY, -9)]);
  assert.deepEqual(await told(moved), { ...NOTHING, settings: 'on' });
  assert.equal(await cancel(moved), false);
  // A bill from before the first day that nobody took. GymDesk does not take it any more either.
  const old = await w.kid({ dueOn: addDays(TODAY, -9) });
  assert.deepEqual(await told(old), { ...NOTHING, settings: 'on' });
  const refused = await w.call(w.login(), 'POST', '/v1/tuition-credits', { memberId: old.member, appliesTo: 'payment', scheduleId: old.schedule, dueOn: addDays(TODAY, -9), locationId: 'waunakee', amountCents: 1000, reason: 'Helped at camp' });
  assert.equal(refused.status, 409);
  assert.doesNotMatch(JSON.stringify(refused.body), /GymDesk still/);
  // An owner pauses the school for an hour. That does not give the families back to GymDesk.
  await w.pool.query(`update merchant_accounts set billing_paused = true where location_id = 'waunakee'`);
  const paused = await w.kid({ dueOn: addDays(TODAY, 6) });
  assert.deepEqual(await told(paused), { ...NOTHING, settings: 'paused' });
  // Before automatic billing is turned on at all, nothing here has taken over.
  await w.pool.query(`update recurring_billing_config set enabled = false`);
  const off = await told(paused);
  assert.deepEqual([/front desk before/.test(off.familyNotice), off.removal, off.settings], [true, true, 'off']);
});

test('where the CRM does not bill yet, the same pages still say it', async () => {
  for (const start of [null, addDays(TODAY, 30)]) {
    await w.reset();
    await w.pool.query(`update merchant_accounts set billing_start_on = $1 where location_id = 'waunakee'`, [start]);
    const kid = await w.kid({ dueOn: addDays(TODAY, 6) });
    const seen = await told(kid);
    assert.match(seen.familyNotice, /may still be drafted from the payment method you gave the front desk before/);
    assert.deepEqual({ ...seen, familyNotice: '' }, { familyNotice: '', cardList: true, removal: true, profile: true, credits: ['waunakee'], settings: 'off' }, String(start));
    assert.equal(await cancel(kid), true);
  }
});

test('a canceled student GymDesk still lists: only at a school GymDesk bills is the family still charged there', async () => {
  await w.startOn('waunakee', addDays(TODAY, -3));
  await w.pool.query(`update merchant_accounts set billing_start_on = null where location_id = 'eastmad'`);
  for (const location of ['waunakee', 'eastmad']) {
    const kid = await w.kid({ location, memberStatus: 'cancelled' });
    await w.pool.query(`update members set firebase_student_key = 'gymdesk_' || $2 where id = $1`, [kid.member, kid.gymdesk]);
    await w.pool.query(`update imported_billing_schedules set membership_id = null, schedule_status = 'cancelled', source = 'gymdesk', crm_date_owned = false where id = $1`, [kid.schedule]);
  }
  const listed = await canceledButListed(w.pool as any, ['waunakee', 'eastmad']);
  assert.deepEqual(listed.map(row => [row.locationId, row.gymdeskCharges]).sort(), [['eastmad', true], ['waunakee', false]]);
});
