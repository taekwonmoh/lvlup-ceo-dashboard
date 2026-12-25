/**
 * Saved payment methods, for staff and for families, against a real database.
 * Invented people and ids. Authorize.net is a fake that records what it was sent.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { migrate } from '../src/migrate.ts';
import { handlePaymentMethods } from '../src/flexible-payments.ts';
import { handleMemberPaymentMethods, isMemberPaymentMethodsPath } from '../src/member-payment-methods.ts';
import { importPaymentCrosswalk, storeVaultedProfile } from '../src/payment-link.ts';
import { retryGatewayDeletes } from '../src/payment-method-service.ts';
import { resolveSavedMethod } from '../src/pos-method.ts';
import { runDailyRecurringBilling } from '../src/daily-recurring-billing.ts';
import { assertFamilyProfile } from '../src/conversion-enroll.ts';
import { handlePublicCardRescue, openRescueFromDecline, rescuePublicUrl, signRescueToken } from '../src/card-rescue.ts';
import { cardsOnFile } from '../src/member-billing.ts';
import { importCimLinks } from '../src/import-job.ts';
import { lookupParentByEmail } from '../src/parent-identity.ts';
import { withTx } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_wallet';
const ON = {
  CARD_ON_FILE_ENABLED: '1', BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'sandbox',
  AUTHORIZENET_API_LOGIN_ID: 'sandbox-login', AUTHORIZENET_TRANSACTION_KEY: 'sandbox-key',
  AUTHORIZENET_API_LOGIN_ID__WAUNAKEE: 'sandbox-login', AUTHORIZENET_TRANSACTION_KEY__WAUNAKEE: 'sandbox-key',
};
const OPAQUE = { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'opaque-token-value-1' };
const staff: Actor = { role: 'staff', email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
let pool: pg.Pool;
let plan = '';
let seq = 81000;

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  await migrate(pool);
  await pool.query(`update merchant_accounts set environment = 'live', tuition_billing_on = true, billing_paused = false, billing_start_on = '2026-11-01' where location_id = 'waunakee'`);
});
after(async () => { await pool?.end(); });

type Family = { id: string; member: string; membership: string; gymdeskId: string; email: string };

async function family(first: string, school = 'waunakee', email = `${first.toLowerCase()}.parent@example.test`): Promise<Family> {
  const id = randomUUID(), member = randomUUID(), gymdeskId = String(90000000 + ++seq);
  plan = String((await pool.query(
    `insert into plans (location_id, name, program, amount_cents, interval) values ($1, 'Standard', 'taekwondo', 10000, 'monthly') returning id`, [school])).rows[0].id);
  await pool.query(`insert into families (id) values ($1)`, [id]);
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status) values ($1, $2, $3, $4, 'Alder', 'active')`, [member, id, school, first]);
  const guardian = (await pool.query(
    `insert into guardians (email, first_name, last_name) values ($1, $2, 'Alder') on conflict (email) do update set email = excluded.email returning id`, [email, `${first}'s parent`])).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [id, guardian]);
  const membership = String((await pool.query(
    `insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on, gymdesk_member_id)
     values ($1, $2, $3, 'active', 'gymdesk', '2026-01-01', '2026-01-01', '2027-01-01', $4) returning id`, [id, school, plan, gymdeskId])).rows[0].id);
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, member]);
  return { id, member, membership, gymdeskId, email };
}

const save = async (f: Family, extra: Partial<Parameters<typeof storeVaultedProfile>[1]> = {}) => (await withTx(pool, tx => storeVaultedProfile(tx, {
  merchantLocationId: 'waunakee', familyId: f.id, customerProfileId: String(91000000 + ++seq), paymentProfileId: String(81000000 + seq),
  methodType: 'card', brand: 'Visa', last4: '1111', expMonth: 12, expYear: 2030, isDefault: false, ...extra,
}))).id;
const share = (id: string, f: Family) => pool.query(
  `insert into payment_profile_links (profile_id, family_id, location_id, merchant_location_id)
   select $1, $2, mr.location_id, mr.merchant_location_id from merchant_routes mr where mr.location_id = 'waunakee'`, [id, f.id]);
const row = async (id: string) => (await pool.query(`select * from payment_profiles where id = $1`, [id])).rows[0];

/** What a trial run would do with this family's bill. */
const plannedOn = async (billDate: string, f: Family) =>
  (await runDailyRecurringBilling(pool as never, ON, { billDate, triggeredBy: 'manual', dryRun: true, locationIds: ['waunakee'] }))
    .lines.filter(line => line.membershipId === f.membership).map(line => line.status);

/** Fake Authorize.net. Answers by request name; anything unexpected fails the test. */
function gateway(replies: Record<string, unknown> = {}) {
  const sent: { name: string; body: any }[] = [];
  const fetch = (async (_url: string, init: { body: string }) => {
    const parsed = JSON.parse(init.body);
    const name = Object.keys(parsed)[0];
    sent.push({ name, body: parsed[name] });
    const reply = replies[name] as any;
    if (!reply) throw new Error('unexpected ' + name);
    if (reply instanceof Error) throw reply;
    return new Response('\uFEFF' + JSON.stringify(reply));
  }) as unknown as typeof globalThis.fetch;
  return { sent, deps: { fetch } };
}
const OK = { messages: { resultCode: 'Ok', message: [{ code: 'I00001', text: 'Successful.' }] } };

const desk = async (method: string, path: string, f: Family, more: { body?: object; query?: Record<string, string>; env?: object; gatewayDeps?: any; actor?: Actor; outbound?: any } = {}) =>
  (await handlePaymentMethods({
    method, parts: ['v1', 'payment-methods', ...path.split('/').filter(Boolean)],
    search: new URLSearchParams({ memberId: f.member, ...more.query }), actor: more.actor || staff,
    body: { memberId: f.member, ...more.body }, pool, env: { ...ON, ...more.env }, gatewayDeps: more.gatewayDeps, outbound: more.outbound,
  })).body as any;

/** The parent signed in for real: the same lookup the live login uses. */
async function parent(email: string): Promise<Actor> {
  const match = await lookupParentByEmail(pool, email);
  assert.ok(match);
  return { role: match.role, email, locationIds: [], familyIds: match.familyIds, memberId: match.memberId, canFinance: false, platformRole: 'family', exp: 9999999999 };
}
const mine = async (actor: Actor, method: string, path = '', body: object = {}, more: { env?: object; gatewayDeps?: any; vault?: any; fetchProfile?: any; search?: string; outbound?: any } = {}) => {
  const parts = ['v1', 'me', 'payment-methods', ...path.split('/').filter(Boolean)];
  assert.equal(isMemberPaymentMethodsPath(method, parts), true);
  const res = await handleMemberPaymentMethods({
    method, parts, search: new URLSearchParams(more.search), actor, body: body as Record<string, unknown>, pool, env: { ...ON, ...more.env },
    gatewayDeps: more.gatewayDeps, vault: more.vault, fetchProfile: more.fetchProfile, outbound: more.outbound,
  });
  return { status: res.status, body: res.body as any };
};
const code = (expected: string) => (err: unknown) => err instanceof CrmError && err.code === expected;
const vaulting = (paymentProfileId: string, duplicate = false) => ({
  vault: async () => ({ created: true, mode: 'sandbox', customerProfileId: '92000001', customerPaymentProfileId: paymentProfileId, duplicate, messages: [], raw: {} }),
  fetchProfile: async () => ({ mode: 'sandbox', source: 'gateway', customerProfileId: '92000001', merchantCustomerId: null,
    paymentMethods: [{ customerPaymentProfileId: paymentProfileId, type: 'card', brand: 'Visa', last4: '4242', expMonth: 5, expYear: 2031, isDefault: false }] }),
});

test('a removed card is kept as a record, and nothing can charge it or bring it back', async () => {
  const f = await family('Ana');
  const id = await save(f, { isDefault: true });
  const saved = await row(id);
  await pool.query(`update memberships set payment_profile_id = $1 where id = $2`, [id, f.membership]);
  await pool.query(
    `insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, amount_cents, billing_cadence, payment_method_type, crm_next_bill_on, gymdesk_next_bill_on)
     values ('waunakee', $1, $2, 10000, 'monthly', 'card', '2027-01-04', '2027-01-04')`, [f.gymdeskId, f.membership]);
  await pool.query(
    `insert into imported_cim_links (location_id, gymdesk_member_id, member_id, family_id, link_state, customer_profile_id, payment_profile_id, method_type)
     values ('waunakee', $1, $2, $3, 'linked', $4, $5, 'card')`, [f.gymdeskId, f.member, f.id, saved.customer_profile_id, saved.payment_profile_id]);
  await withTx(pool, async tx => {
    await tx.query(`select crm_private.set_actor('import', '', '')`);
    await tx.query(
      `insert into crm_private.identity_crosswalk (member_id, family_id, location_id, merchant_location_id, gymdesk_member_id) values ($1, $2, 'waunakee', 'waunakee', $3)`, [f.member, f.id, f.gymdeskId]);
  });
  const planned = async () => plannedOn('2027-01-04', f);
  assert.deepEqual(await planned(), ['planned']);

  const asked = await desk('GET', `${id}/removal`, f);
  assert.equal(asked.removed, false, 'nothing happens before staff confirm');
  assert.match(asked.warnings.join(' '), /only payment method for this family’s tuition/);
  assert.match(asked.warnings.join(' '), /GymDesk still drafts tuition/);
  assert.equal((await row(id)).link_status, 'confirmed');

  assert.equal((await desk('POST', `${id}/remove`, f)).removed, true);
  const gone = await row(id);
  assert.equal(gone.link_status, 'removed');
  assert.equal(gone.removed_by, 'desk@example.test');
  assert.equal(gone.is_default, false);
  assert.equal((await pool.query(`select payment_profile_id from memberships where id = $1`, [f.membership])).rows[0].payment_profile_id, null);
  assert.deepEqual((await desk('GET', '', f)).methods, []);
  await assert.rejects(() => resolveSavedMethod(pool, staff, { memberId: f.member, locationId: 'waunakee', paymentMethodId: 'default', on: '2026-12-24' }));
  await assert.rejects(() => resolveSavedMethod(pool, staff, { memberId: f.member, locationId: 'waunakee', paymentMethodId: id, on: '2026-12-24' }));
  assert.deepEqual(await cardsOnFile(pool as never, { actor: await parent(f.email) }), []);
  assert.deepEqual(await planned(), ['missing_profile'], 'the imported row is not charged either');

  // Both imports list the card again. It stays off.
  const csv = `location,gymdesk_member_id,customer_profile_id,payment_profile_id,method_type\nwaunakee,${f.gymdeskId},${saved.customer_profile_id},${saved.payment_profile_id},card\n`;
  const again = await importPaymentCrosswalk(pool, csv);
  assert.equal(again.linked.length, 0);
  assert.equal(again.rejected.length, 1);
  await withTx(pool, tx => importCimLinks(tx as never, { profiles: [{
    locationId: 'waunakee', memberId: f.gymdeskId, customerProfileId: saved.customer_profile_id, paymentProfileId: saved.payment_profile_id, methodType: 'card', brand: 'Visa', last4: '1111', expMonth: 12, expYear: 2030, isDefault: true,
  }] as never }));
  assert.equal((await pool.query(`select link_state from imported_cim_links where gymdesk_member_id = $1`, [f.gymdeskId])).rows[0].link_state, 'unlinked');
  assert.equal((await row(id)).link_status, 'removed');
  assert.deepEqual(await planned(), ['missing_profile']);

  // Saving the card again is the one way back.
  await save(f, { customerProfileId: saved.customer_profile_id, paymentProfileId: saved.payment_profile_id, isDefault: true });
  assert.equal((await row(id)).link_status, 'confirmed');
  assert.deepEqual(await planned(), ['planned']);
});

test('the daily run charges only what the family’s own list shows', async () => {
  const f = await family('Abe');
  await pool.query(
    `insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, amount_cents, billing_cadence, payment_method_type, crm_next_bill_on, gymdesk_next_bill_on)
     values ('waunakee', $1, $2, 10000, 'monthly', 'card', '2027-01-05', '2027-01-05')`, [f.gymdeskId, f.membership]);
  // A card known only from the import, as it is after staff removed one before migration 173.
  await pool.query(
    `insert into imported_cim_links (location_id, gymdesk_member_id, member_id, family_id, link_state, customer_profile_id, payment_profile_id, method_type)
     values ('waunakee', $1, $2, $3, 'linked', '91000001', '81000001', 'card')`, [f.gymdeskId, f.member, f.id]);
  const run = async () => plannedOn('2027-01-05', f);
  assert.deepEqual([await run(), (await mine(await parent(f.email), 'GET')).body.methods], [['missing_profile'], []]);
  await save(f);
  assert.deepEqual([await run(), (await mine(await parent(f.email), 'GET')).body.methods.length], [['planned'], 1]);
});

test('an older page or Worker can never erase a card: DELETE is refused, and removal has its own paths', async () => {
  const f = await family('Ben');
  const id = await save(f);
  await assert.rejects(() => desk('DELETE', id, f, { query: { confirm: '1' } }), code('refresh_needed'));
  const asked = await desk('GET', `${id}/removal`, f);
  assert.deepEqual([asked.removed, asked.code, asked.message], [false, 'confirm', 'Remove Visa ending 1111?']);
  assert.equal((await row(id)).link_status, 'confirmed');
});

test('taking a shared card off one family never touches the family that owns it', async () => {
  const owner = await family('Bea'), cousin = await family('Cal');
  const id = await save(owner, { isDefault: true });
  await share(id, cousin);
  await pool.query(`update memberships set payment_profile_id = $1 where id = any($2::uuid[])`, [id, [owner.membership, cousin.membership]]);
  const shown = await desk('GET', '', cousin);
  assert.deepEqual([shown.methods[0].shared, shown.methods[0].editable], [true, false]);
  assert.deepEqual([(await desk('GET', '', owner)).methods[0].shared, (await desk('GET', '', owner)).methods[0].otherFamilies], [false, 1]);
  assert.match((await desk('GET', `${id}/removal`, cousin)).warnings[0], /belongs to another family/);
  assert.equal((await desk('POST', `${id}/remove`, cousin)).removed, true);

  assert.equal((await row(id)).link_status, 'confirmed');
  assert.equal((await row(id)).is_default, true);
  assert.equal((await desk('GET', '', owner)).methods.length, 1);
  assert.equal((await desk('GET', '', cousin)).methods.length, 0);
  const pointers = (await pool.query(`select family_id, payment_profile_id from memberships where id = any($1::uuid[])`, [[owner.membership, cousin.membership]])).rows;
  assert.equal(pointers.find(p => p.family_id === owner.id).payment_profile_id, id);
  assert.equal(pointers.find(p => p.family_id === cousin.id).payment_profile_id, null);
  const saved = await row(id);
  const again = await importPaymentCrosswalk(pool,
    `location,gymdesk_member_id,customer_profile_id,payment_profile_id,method_type\nwaunakee,${cousin.gymdeskId},${saved.customer_profile_id},${saved.payment_profile_id},card\n`);
  assert.equal(again.linked.length, 0, 'an import does not share it again');
});

test('removing a card other families use warns staff by name and takes it off all of them', async () => {
  const owner = await family('Dee'), cousin = await family('Eli');
  const id = await save(owner, { isDefault: true });
  await share(id, cousin);
  assert.match((await desk('GET', `${id}/removal`, owner)).warnings.join(' '), /also used by Eli Alder/);
  await desk('POST', `${id}/remove`, owner);
  assert.equal((await desk('GET', '', cousin)).methods.length, 0);
  assert.equal((await pool.query(`select 1 from payment_method_removals where payment_profile_id = $1`, [(await row(id)).payment_profile_id])).rowCount, 2);
});

test('staff are told what another family’s tuition is left with, and it moves to their one other method', async () => {
  const owner = await family('Cam');
  const one = await family('Dot'), two = await family('Eve'), none = await family('Flo'), own = await family('Gia');
  const id = await save(owner, { isDefault: true });
  for (const f of [one, two, none, own]) await share(id, f);
  const spare = await save(one, { last4: '2222', isDefault: true });
  await save(one, { last4: '3333', expMonth: 1, expYear: 2024 });
  const pair = [await save(two, { last4: '4444', isDefault: true }), await save(two, { last4: '5555' })];
  const kept = await save(own, { last4: '6666', isDefault: true });
  for (const f of [one, two, none]) await desk('POST', `${id}/default`, f);
  await pool.query(`update memberships set payment_profile_id = $1 where id = $2`, [id, one.membership]);

  const warnings = (await desk('GET', `${id}/removal`, owner)).warnings.join('\n');
  assert.match(warnings, /Tuition for Dot Alder will use Visa ending 2222 instead\./);
  assert.match(warnings, /Tuition for Eve Alder uses it\. Choose another default on their profile\./);
  assert.match(warnings, /no payment method for tuition for Flo Alder/);
  assert.doesNotMatch(warnings, /[Tt]uition for Gia/, 'their tuition is paid from another card');
  assert.equal((await desk('POST', `${id}/remove`, owner)).removed, true);

  assert.equal((await row(spare)).is_default, true);
  assert.equal((await pool.query(`select payment_profile_id from memberships where id = $1`, [one.membership])).rows[0].payment_profile_id, spare);
  assert.deepEqual([(await row(pair[0])).is_default, (await row(pair[1])).is_default], [false, false], 'nobody picks between two for them');
  assert.equal((await row(kept)).is_default, true);
  assert.equal((await pool.query(`select 1 from audit_log where action = 'payment_method_default' and detail ->> 'familyId' = $1 and entity_id = $2`, [one.id, spare])).rowCount, 1);
});

test('choosing a shared card while its owner’s is being removed never costs a family its own default', async () => {
  for (let i = 0; i < 6; i += 1) {
    const owner = await family(`Ora${i}`), cousin = await family(`Pip${i}`);
    const id = await save(owner);
    const his = await save(cousin, { isDefault: true });
    await share(id, cousin);
    const remove = () => desk('POST', `${id}/remove`, owner), choose = () => desk('POST', `${id}/default`, cousin);
    const done = await Promise.allSettled(i % 2 ? [remove(), choose()] : [choose(), remove()]);
    const [removed, chose] = i % 2 ? done : done.reverse();
    assert.equal(removed.status, 'fulfilled');
    if (chose.status === 'rejected') assert.equal(chose.reason.code, 'not_found');
    assert.equal((await row(his)).is_default, true);
  }
  // The removal gets there first and is still open: the choice waits, then finds nothing to choose.
  const owner = await family('Rae'), cousin = await family('Sid');
  const id = await save(owner), his = await save(cousin, { isDefault: true });
  await share(id, cousin);
  const client = await pool.connect();
  await client.query('begin');
  await client.query(`select 1 from payment_profiles where id = $1 for update`, [id]);
  const waiting = desk('POST', `${id}/default`, cousin).then(() => 'chosen', err => err.code);
  await new Promise(resolve => setTimeout(resolve, 100));
  await client.query(`update payment_profiles set link_status = 'removed' where id = $1`, [id]);
  await client.query(`delete from payment_profile_links where profile_id = $1`, [id]);
  await client.query('commit');
  client.release();
  assert.equal(await waiting, 'not_found');
  assert.equal((await row(his)).is_default, true);
});

test('one default for every reader; choosing a shared card leaves the owner alone', async () => {
  const owner = await family('Fay'), cousin = await family('Gus');
  const hers = await save(owner, { isDefault: true });
  const his = await save(cousin, { isDefault: true });
  await share(hers, cousin);
  await desk('POST', `${hers}/default`, cousin);
  const list = (await desk('GET', '', cousin)).methods;
  assert.deepEqual(list.map((m: any) => [m.id, m.isDefault]), [[hers, true], [his, false]]);
  assert.equal((await resolveSavedMethod(pool, staff, { memberId: cousin.member, locationId: 'waunakee', paymentMethodId: 'default', on: '2026-12-24' })).paymentProfileId, (await row(hers)).payment_profile_id);
  assert.equal((await row(hers)).is_default, true, 'still the owner’s default');
  // The family's own page marks one card, the shared one, with the card details to tell them apart.
  await pool.query(`update payment_profiles set brand = 'Amex' where id = $1`, [hers]);
  assert.deepEqual((await cardsOnFile(pool as never, { actor: await parent(cousin.email) })).map(card => [card.brand, card.isDefault]), [['Amex', true], ['Visa', false]]);
  // A card taken off can not be put on a new membership either.
  const old = await save(cousin);
  await assertFamilyProfile(pool as never, old, cousin.id, 'waunakee');
  await desk('POST', `${old}/remove`, cousin);
  await assert.rejects(() => assertFamilyProfile(pool as never, old, cousin.id, 'waunakee'), code('bad_payment_profile'));
  await desk('POST', `${his}/default`, cousin);
  assert.deepEqual((await desk('GET', '', cousin)).methods.map((m: any) => [m.id, m.isDefault]), [[his, true], [hers, false]]);
  assert.equal((await row(hers)).is_default, true);
});

test('removing the default with several left asks which one tuition uses', async () => {
  const f = await family('Hal');
  const a = await save(f, { isDefault: true }), b = await save(f), c = await save(f, { expMonth: 1, expYear: 2024 }), d = await save(f);
  const first = await desk('GET', `${a}/removal`, f);
  assert.equal(first.code, 'choose_replacement');
  assert.match(first.warnings.join(' '), /GymDesk still drafts tuition/, 'the warnings come with the choice');
  const asked = await desk('POST', `${a}/remove`, f);
  assert.equal(asked.code, 'choose_replacement');
  assert.deepEqual(asked.choices.map((x: any) => x.id).sort(), [b, d].sort(), 'an expired card is not offered');
  assert.equal((await row(a)).link_status, 'confirmed');
  await assert.rejects(() => desk('POST', `${a}/remove`, f, { body: { replacementId: c } }), code('bad_replacement'));
  assert.equal((await desk('POST', `${a}/remove`, f, { body: { replacementId: d } })).removed, true);
  assert.deepEqual((await desk('GET', '', f)).methods.filter((m: any) => m.isDefault).map((m: any) => m.id), [d]);
  await assert.rejects(() => desk('POST', `${c}/default`, f), code('card_expired'));
});

test('Authorize.net keeps the stored card unless the school switch is on; a failed delete is tried again', async () => {
  const f = await family('Ivy');
  const kept = await save(f);
  const none = gateway();
  await desk('POST', `${kept}/remove`, f, { gatewayDeps: none.deps });
  assert.equal(none.sent.length, 0);
  assert.deepEqual(await retryGatewayDeletes(pool as never, ON, { gateway: none.deps }), { tried: 0, deleted: 0 });

  await pool.query(`update merchant_accounts set delete_removed_cards = true where location_id = 'waunakee'`);
  try {
    const id = await save(f);
    const down = gateway({ deleteCustomerPaymentProfileRequest: new Error('down') });
    assert.equal((await desk('POST', `${id}/remove`, f, { gatewayDeps: down.deps })).removed, true);
    assert.equal(down.sent.length, 1);
    assert.equal((await row(id)).gateway_removed_at, null);
    assert.equal((await row(id)).link_status, 'removed');
    // Someone saves the first one again, so the sweep must leave it alone.
    const first = await row(kept);
    await save(f, { customerProfileId: first.customer_profile_id, paymentProfileId: first.payment_profile_id });
    const already = gateway({ deleteCustomerPaymentProfileRequest: { messages: { resultCode: 'Error', message: [{ code: 'E00040', text: 'not found' }] } } });
    await retryGatewayDeletes(pool as never, ON, { gateway: already.deps });
    const deleted = already.sent.map(call => call.body.customerPaymentProfileId);
    assert.ok(deleted.includes((await row(id)).payment_profile_id));
    assert.ok(!deleted.includes(first.payment_profile_id));
    assert.ok((await row(id)).gateway_removed_at);
    assert.deepEqual(await retryGatewayDeletes(pool as never, ON, { gateway: gateway().deps }), { tried: 0, deleted: 0 });
  } finally {
    await pool.query(`update merchant_accounts set delete_removed_cards = false`);
  }
});

test('changing the expiry date sends back everything Authorize.net had', async () => {
  const f = await family('Jon');
  const id = await save(f);
  const stored = {
    customerType: 'individual',
    billTo: { firstName: 'Jo', lastName: 'Alder', address: '1 Main St', city: 'Waunakee', state: 'WI', zip: '53597', country: 'US', email: 'jon.parent@example.test' },
    payment: { creditCard: { cardNumber: 'XXXX1111', expirationDate: '2030-12', cardType: 'Visa' } },
    defaultPaymentProfile: true, originalNetworkTransId: 'NET123', originalAuthAmount: 100, excludeFromAccountUpdater: false,
  };
  const fake = gateway({ getCustomerPaymentProfileRequest: { ...OK, paymentProfile: stored }, updateCustomerPaymentProfileRequest: OK });
  await desk('PATCH', id, f, { body: { expMonth: 3, expYear: 2032, billing: { zip: '53590', address: '' } }, gatewayDeps: fake.deps });
  const sent = fake.sent[1].body;
  const saved = await row(id);
  assert.deepEqual(Object.keys(sent), ['merchantAuthentication', 'customerProfileId', 'paymentProfile', 'validationMode']);
  assert.deepEqual(sent.paymentProfile, {
    customerType: 'individual',
    billTo: { ...stored.billTo, zip: '53590' },
    payment: { creditCard: { cardNumber: 'XXXX1111', expirationDate: '2032-03' } },
    defaultPaymentProfile: true,
    subsequentAuthInformation: { originalNetworkTransId: 'NET123', originalAuthAmount: '100' },
    excludeFromAccountUpdater: false,
    customerPaymentProfileId: saved.payment_profile_id,
  });
  assert.deepEqual([saved.exp_month, saved.exp_year], [3, 2032]);

  // Address only: the date goes back as it was.
  const address = gateway({ getCustomerPaymentProfileRequest: { ...OK, paymentProfile: stored }, updateCustomerPaymentProfileRequest: OK });
  await desk('PATCH', id, f, { body: { billing: { city: 'Madison' } }, gatewayDeps: address.deps });
  assert.equal(address.sent[1].body.paymentProfile.payment.creditCard.expirationDate, '2030-12');
  assert.deepEqual([(await row(id)).exp_month, (await row(id)).exp_year], [3, 2032]);

  // Refused at the gateway, wrong card there, bad dates: nothing changes here.
  const refused = gateway({ getCustomerPaymentProfileRequest: { ...OK, paymentProfile: stored }, updateCustomerPaymentProfileRequest: { messages: { resultCode: 'Error', message: [{ code: 'E00027', text: 'Declined.' }] } } });
  await assert.rejects(() => desk('PATCH', id, f, { body: { expMonth: 4, expYear: 2033 }, gatewayDeps: refused.deps }), code('profile_update_error'));
  const other = gateway({ getCustomerPaymentProfileRequest: { ...OK, paymentProfile: { ...stored, payment: { creditCard: { cardNumber: 'XXXX9999', expirationDate: '2030-12' } } } } });
  await assert.rejects(() => desk('PATCH', id, f, { body: { expMonth: 4, expYear: 2033 }, gatewayDeps: other.deps }), code('card_mismatch'));
  for (const body of [{ expMonth: 13, expYear: 2032 }, { expMonth: 1, expYear: 2025 }, { expMonth: 1, expYear: 32 }, { expMonth: 1, expYear: 2090 }]) {
    await assert.rejects(() => desk('PATCH', id, f, { body, gatewayDeps: gateway().deps }), code('bad_expiry'));
  }
  await assert.rejects(() => desk('PATCH', id, f, { body: {}, gatewayDeps: gateway().deps }), code('nothing_to_change'));
  assert.deepEqual([(await row(id)).exp_month, (await row(id)).exp_year], [3, 2032]);
});

test('staff can only change a card through a member they may see', async () => {
  const f = await family('Kit'), other = await family('Lea', 'verona'), stranger = await family('Moe');
  const id = await save(f);
  const notFound = (err: unknown) => err instanceof CrmError && err.status === 404;
  await assert.rejects(() => desk('POST', `${id}/remove`, other), notFound);
  await assert.rejects(() => desk('POST', `${id}/remove`, stranger), notFound);
  await assert.rejects(() => desk('POST', `${id}/default`, stranger), notFound);
  await assert.rejects(() => desk('PATCH', id, stranger, { body: { expMonth: 1, expYear: 2031 }, gatewayDeps: gateway().deps }), notFound);
  assert.equal((await row(id)).link_status, 'confirmed');
});

test('a parent sees their own methods by school and cannot reach another family’s', async () => {
  const f = await family('Nia'), other = await family('Oli');
  const id = await save(f, { isDefault: true }), theirs = await save(other);
  const me = await parent(f.email);
  const list = (await mine(me, 'GET')).body;
  assert.deepEqual(list.methods.map((m: any) => [m.id, m.schoolId, m.label, m.isDefault, m.autopay]), [[id, 'waunakee', 'Visa ending 1111', true, null]]);
  assert.deepEqual(list.schools, [{ id: 'waunakee', name: 'Waunakee', familyId: f.id, students: ['Nia'] }]);
  assert.match(list.notice, /front desk/, 'GymDesk still drafts');
  assert.doesNotMatch(JSON.stringify(list), /customer|GymDesk|expir(y|ation)"/i);
  for (const [method, path, body] of [['POST', `${theirs}/default`, {}], ['POST', `${theirs}/remove`, {}], ['PATCH', theirs, { expMonth: 1, expYear: 2031 }]] as const) {
    await assert.rejects(() => mine(me, method, path, body, { gatewayDeps: gateway().deps }), code('not_found'));
  }
  await assert.rejects(() => mine(me, 'POST', '', { schoolId: 'waunakee', familyId: other.id, opaqueData: OPAQUE }, vaulting('82000001')), code('not_found'));
  await assert.rejects(() => mine(me, 'POST', '', { schoolId: 'verona', opaqueData: OPAQUE }, vaulting('82000001')), code('bad_school'));
  await assert.rejects(() => mine(me, 'POST', '', { schoolId: 'waunakee', cardNumber: '4' + '1'.repeat(15) }), code('card_not_allowed'));
  assert.equal((await row(theirs)).link_status, 'confirmed');
});

test('only a guardian gets in: not a student login, not staff, not a forged family', async () => {
  const f = await family('Pia'), other = await family('Quy');
  await pool.query(`update members set email = 'pia.student@example.test' where id = $1`, [f.member]);
  const student = await parent('pia.student@example.test');
  assert.equal(student.role, 'member');
  for (const actor of [student, staff, { ...staff, role: 'admin' as const }, { ...(await parent(f.email)), familyIds: [other.id] }, { ...staff, familyIds: [f.id] }]) {
    await assert.rejects(() => mine(actor, 'GET'), code('guardian_only'));
  }
  // A staff person who is a guardian of the family does.
  await pool.query(`insert into guardians (email, first_name) values ('desk@example.test', 'Desk')`);
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) select $1, id, 'contact' from guardians where email = 'desk@example.test'`, [f.id]);
  assert.equal((await mine({ ...staff, familyIds: [f.id] }, 'GET')).status, 200);
});

test('a parent cannot leave tuition with nothing to pay from', async () => {
  const f = await family('Ron');
  const id = await save(f, { isDefault: true });
  const me = await parent(f.email);
  const refused = await mine(me, 'POST', `${id}/remove`);
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'autopay_needs_method']);
  assert.equal((await row(id)).link_status, 'confirmed');
  const second = await save(f);
  const removed = await mine(me, 'POST', `${id}/remove`);
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body.methods.map((m: any) => [m.id, m.isDefault]), [[second, true]]);
  // Two taps at once cannot take off the last two.
  const third = await save(f);
  const both = await Promise.all([mine(me, 'POST', `${second}/remove`), mine(me, 'POST', `${third}/remove`)]);
  assert.deepEqual(both.map(r => r.status).sort(), [200, 409]);
  // With tuition ended, the last one can go.
  await pool.query(`update memberships set status = 'cancelled' where id = $1`, [f.membership]);
  const left = (await mine(me, 'GET')).body.methods[0].id;
  assert.deepEqual((await mine(me, 'POST', `${left}/remove`)).body.methods, []);
});

test('a parent is never told which other family shares a card', async () => {
  const f = await family('Sol'), cousin = await family('Tam');
  const id = await save(f, { isDefault: true });
  await save(f);
  await share(id, cousin);
  const me = await parent(f.email);
  const refused = await mine(me, 'POST', `${id}/remove`);
  assert.equal(refused.body.error.code, 'shared_with_others');
  assert.doesNotMatch(JSON.stringify(refused.body), /Tam/);
  let vaulted = 0;
  const swap = await mine(me, 'POST', '', { schoolId: 'waunakee', replaceId: id, opaqueData: OPAQUE }, { vault: async () => { vaulted += 1; } });
  assert.deepEqual([swap.status, vaulted], [409, 0], 'refused before the new card is stored');
  // The cousin can stop using it, but not change it.
  const cousinLogin = await parent(cousin.email);
  await assert.rejects(() => mine(cousinLogin, 'PATCH', id, { expMonth: 1, expYear: 2031 }, { gatewayDeps: gateway().deps }), code('shared_card'));
  await save(cousin);
  assert.equal((await mine(cousinLogin, 'POST', `${id}/remove`)).status, 200);
  assert.equal((await row(id)).link_status, 'confirmed');
  // The same parent's own two families: said plainly.
  const second = await family('Uma', 'waunakee', f.email);
  await share(id, second);
  const own = await mine(await parent(f.email), 'POST', `${id}/remove`, { familyId: f.id });
  assert.equal(own.body.error.code, 'used_by_your_family');
});

test('adding and replacing a card', async () => {
  const f = await family('Val');
  const me = await parent(f.email);
  const added = await mine(me, 'POST', '', { schoolId: 'waunakee', opaqueData: OPAQUE }, vaulting('82000011'));
  assert.equal(added.status, 201);
  assert.deepEqual([added.body.method.label, added.body.method.isDefault, added.body.charged], ['Visa ending 4242', true, false], 'the first one is the default');
  const old = added.body.method.id;
  const swapped = await mine(me, 'POST', '', { schoolId: 'waunakee', replaceId: old, opaqueData: OPAQUE }, vaulting('82000012'));
  assert.equal(swapped.body.replaced, true);
  assert.equal(swapped.body.method.isDefault, true, 'it takes over as the default');
  assert.equal(swapped.body.methods.length, 1);
  assert.equal((await row(old)).link_status, 'removed');
  // Authorize.net says it already has this card: keep it, and do not claim the date changed.
  const same = await mine(me, 'POST', '', { schoolId: 'waunakee', replaceId: swapped.body.method.id, opaqueData: OPAQUE }, vaulting('82000012', true));
  assert.equal(same.body.replaced, false);
  assert.equal(same.body.methods.length, 1);
  assert.match(same.body.message, /old expiry date was kept/);
  const log = (await pool.query(`select action, actor_email from audit_log where entity_type = 'payment_profile' and detail ->> 'familyId' = $1 order by at, id`, [f.id])).rows;
  assert.deepEqual([...new Set(log.map(r => r.actor_email))], [f.email]);
  assert.deepEqual([...new Set(log.map(r => r.action))].sort(), ['payment_method_added', 'payment_method_removed']);
});

test('adding a card when the default has expired makes the new one the default, and says so', async () => {
  const f = await family('Tia');
  await pool.query(
    `insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, amount_cents, billing_cadence, payment_method_type, crm_next_bill_on, gymdesk_next_bill_on)
     values ('waunakee', $1, $2, 10000, 'monthly', 'card', '2027-01-06', '2027-01-06')`, [f.gymdeskId, f.membership]);
  const run = async () => plannedOn('2027-01-06', f);
  const old = await save(f, { isDefault: true, expMonth: 1, expYear: 2024 });
  const me = await parent(f.email);
  assert.deepEqual(await run(), ['missing_profile']);
  const added = (await mine(me, 'POST', '', { schoolId: 'waunakee', opaqueData: OPAQUE }, vaulting('82000031'))).body;
  assert.match(added.message, /had expired, so this one is the default now/);
  assert.deepEqual(added.methods.map((m: any) => [m.id, m.isDefault]), [[added.method.id, true], [old, false]]);
  assert.deepEqual(await run(), ['planned']);

  // Another usable card is there: said no, so it stays, with a warning. Said nothing, so it is fixed.
  await pool.query(`update payment_profiles set is_default = (id = $1) where family_id = $2`, [old, f.id]);
  const no = (await mine(me, 'POST', '', { schoolId: 'waunakee', setAsDefault: false, opaqueData: OPAQUE }, vaulting('82000032'))).body;
  assert.equal(no.method.isDefault, false);
  assert.match(no.message, /default card has expired.*Make another one the default/);
  assert.equal((await mine(me, 'POST', '', { schoolId: 'waunakee', opaqueData: OPAQUE }, vaulting('82000033'))).body.method.isDefault, true);
  const plain = (await mine(me, 'POST', '', { schoolId: 'waunakee', opaqueData: OPAQUE }, vaulting('82000034'))).body;
  assert.deepEqual([plain.method.isDefault, plain.message], [false, null], 'a working default is left alone');

  // Staff who untick "Set as default".
  const g = await family('Uli');
  await save(g, { isDefault: true, expMonth: 1, expYear: 2024 });
  const byStaff = (await handlePaymentMethods({ method: 'POST', parts: ['v1', 'payment-methods'], actor: staff, body: { memberId: g.member, opaqueData: OPAQUE, setAsDefault: false }, pool, env: ON, ...vaulting('82000035') } as never)).body as any;
  assert.equal(byStaff.method.isDefault, true);
  assert.match(byStaff.message, /is the default now/);
});

test('a card Authorize.net already had, with its old expired date, replaces nothing', async () => {
  const f = await family('Vic');
  const old = await save(f, { isDefault: true });
  const stale = vaulting('82000041', true);
  const fetchProfile = async () => { const view = await stale.fetchProfile(); view.paymentMethods[0].expYear = 2024; return view; };
  const res = await mine(await parent(f.email), 'POST', '', { schoolId: 'waunakee', replaceId: old, opaqueData: OPAQUE }, { ...stale, fetchProfile });
  assert.deepEqual([res.status, res.body.replaced], [201, false]);
  assert.match(res.body.message, /Tap Edit/);
  assert.equal((await row(old)).link_status, 'confirmed');
});

test('Authorize.net’s own wording never reaches the screen', async () => {
  const f = await family('Wyn');
  const id = await save(f, { isDefault: true });
  const me = await parent(f.email);
  const raw = "The 'AnetApi/xml/v1/schema/AnetApiSchema.xsd:state' element is invalid";
  const refusal = (gatewayCode: string) => ({ messages: { resultCode: 'Error', message: [{ code: gatewayCode, text: raw }] } });
  const message = (work: Promise<unknown>) => work.then(() => assert.fail('should be refused'), err => { assert.ok(err instanceof CrmError); return err.message; });
  const stored = { ...OK, paymentProfile: { payment: { creditCard: { cardNumber: 'XXXX1111', expirationDate: '2030-12' } } } };
  const edit = gateway({ getCustomerPaymentProfileRequest: stored, updateCustomerPaymentProfileRequest: refusal('E00003') });
  const said = [
    await message(mine(me, 'PATCH', id, { billing: { state: 'WI' } }, { gatewayDeps: edit.deps })),
    await message(desk('PATCH', id, f, { body: { billing: { state: 'WI' } }, gatewayDeps: edit.deps })),
  ];
  for (const gatewayCode of ['E00003', 'E00027', 'E00042', 'E00114']) {
    const add = gateway({ createCustomerPaymentProfileRequest: refusal(gatewayCode) });
    said.push(await message(mine(me, 'POST', '', { schoolId: 'waunakee', opaqueData: OPAQUE }, { gatewayDeps: add.deps })));
  }
  said.push(await message(desk('POST', '', f, { body: { opaqueData: OPAQUE }, gatewayDeps: gateway({ createCustomerPaymentProfileRequest: new Error('socket') }).deps })));
  assert.equal(said[0], 'The bank did not accept that change. Check the date and address, or add the card again.');
  for (const text of said) assert.doesNotMatch(text, /Anet|xsd|element|E000|sandbox|live|HTTP|Authorize/, text);
  assert.equal(new Set(said).size, 5);
});

test('adds are limited per family, counting tries that failed', async () => {
  const f = await family('Wes');
  const me = await parent(f.email);
  const failing = { vault: async () => { throw new CrmError(402, 'profile_create_error', 'Refused.'); } };
  for (let i = 0; i < 5; i += 1) await assert.rejects(() => mine(me, 'POST', '', { schoolId: 'waunakee', opaqueData: OPAQUE }, failing), code('profile_create_error'));
  await assert.rejects(() => mine(me, 'POST', '', { schoolId: 'waunakee', opaqueData: OPAQUE }, vaulting('82000021')), code('rate_limited'));
  const other = await family('Xia');
  assert.equal((await mine(await parent(other.email), 'POST', '', { schoolId: 'waunakee', opaqueData: OPAQUE }, vaulting('82000022'))).status, 201);
});

test('with saving cards switched off a parent can look and not touch', async () => {
  const f = await family('Yan');
  const id = await save(f);
  await save(f);
  const me = await parent(f.email);
  for (const env of [{ CARD_ON_FILE_ENABLED: '0' }, { BILLING_CHARGES_ENABLED: '0' }]) {
    const list = (await mine(me, 'GET', '', {}, { env })).body;
    assert.deepEqual([list.canEdit, list.methods.length, list.methods[0].editable], [false, 2, false]);
    await assert.rejects(() => mine(me, 'POST', `${id}/remove`, {}, { env }), code('not_available'));
    const config = (await mine(me, 'GET', 'accept-config', {}, { env, search: 'school=waunakee' })).body;
    assert.deepEqual([config.ready, config.clientKey], [false, '']);
  }
  await assert.rejects(() => mine(me, 'GET', 'accept-config', {}, { search: 'school=verona' }), code('bad_school'));
});

test('the paying parent is emailed only when the school switch is on, and a failed email changes nothing', async () => {
  const f = await family('Zed');
  const extra = (await pool.query(`insert into guardians (email) values ('zed.other@example.test') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'contact')`, [f.id, extra]);
  const made = (await pool.query(`insert into guardians (email) values ('gymdesk+hh-1-zed@placeholder.invalid') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [f.id, made]);
  const ids = [await save(f), await save(f), await save(f)];
  const sent: any[] = [];
  const outbound = (fail = false) => ({ emailSender: async (message: any) => { if (fail) throw new Error('down'); sent.push(message); return { status: 'sent', id: 'x' }; } });
  const env = { EMAIL_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live', RESEND_API_KEY: 'test' };
  await desk('POST', `${ids[0]}/remove`, f, { outbound: outbound(), env });
  assert.equal(sent.length, 0);
  await pool.query(`update merchant_accounts set email_card_changes = true where location_id = 'waunakee'`);
  try {
    await desk('POST', `${ids[2]}/default`, f);
    assert.equal((await desk('POST', `${ids[1]}/remove`, f, { outbound: outbound(true), env })).removed, true);
    await pool.query(`update memberships set status = 'cancelled' where id = $1`, [f.membership]);
    await desk('POST', `${ids[2]}/remove`, f, { outbound: outbound(), env });
    assert.deepEqual(sent.map(message => message.to), [f.email]);
    assert.match(JSON.stringify(sent[0]), /Payment method removed at/);
  } finally {
    await pool.query(`update merchant_accounts set email_card_changes = false`);
  }
});

test('a parent saves a card from the link for a failed payment, once, and a failed save leaves the link working', async () => {
  const f = await family('Ozzy');
  const live = { ...ON, AUTHORIZENET_MODE: 'live', AUTHORIZENET_LIVE: '1', CRM_TOKEN_SECRET: 'test-only-rescue-secret' };
  await pool.query(`update merchant_accounts set api_login_id = 'login-1', client_key = 'public-key-1' where location_id = 'waunakee'`);
  const rescue = await openRescueFromDecline(pool as never, live, { locationId: 'waunakee', memberId: f.member, familyId: f.id, invoiceNumber: 'INV-OZZY', amountCents: 10000, declinedOn: '2027-01-04' });
  const nonce = String((await pool.query(`select link_nonce from declined_card_rescues where id = $1`, [rescue!.id])).rows[0].link_nonce);
  const token = signRescueToken('test-only-rescue-secret', nonce, Math.floor(Date.now() / 1000) + 3600);
  const page = async (method: string, tail: string[] = [], body: object = {}, more: object = {}) => (await handlePublicCardRescue({
    method, parts: ['v1', 'public', 'card-rescue', token, ...tail], body: body as Record<string, unknown>, pool: pool as never, env: live, ...more,
  } as never)).body as any;
  const opened = await page('GET');
  assert.deepEqual([opened.valid, opened.vaultEnabled, opened.environment, opened.apiLoginId, opened.clientKey], [true, true, 'live', 'login-1', 'public-key-1']);
  assert.equal(rescuePublicUrl(token), 'https://staff.lvlupma.com/crm/preview/card-rescue.html?t=' + token);

  const status = async () => (await pool.query(`select status, link_used_at is not null as used from declined_card_rescues where id = $1`, [rescue!.id])).rows[0];
  await assert.rejects(() => page('POST', ['complete'], { opaqueData: OPAQUE }, { vault: async () => { throw new CrmError(402, 'card_refused', 'That card was not accepted.'); } }));
  assert.deepEqual(await status(), { status: 'open', used: false });
  const done = await page('POST', ['complete'], { opaqueData: OPAQUE }, vaulting('81999901'));
  assert.deepEqual([done.completed, done.stored, done.charged], [true, true, false]);
  assert.equal((await status()).used, true);
  const [card] = await cardsOnFile(pool as never, { actor: await parent(f.email) });
  assert.deepEqual([card.brand, card.isDefault, card.linkStatus], ['Visa', true, 'confirmed']);
  await assert.rejects(() => page('POST', ['complete'], { opaqueData: OPAQUE }, vaulting('81999902')), code('link_unusable'));
  assert.equal((await page('GET')).valid, false);
});
