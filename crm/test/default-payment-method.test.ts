/**
 * One default payment method per family, against a real database. Synthetic ids only. No gateway.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { migrate } from '../src/migrate.ts';
import { handlePaymentMethods } from '../src/flexible-payments.ts';
import { importPaymentCrosswalk, storeVaultedProfile } from '../src/payment-link.ts';
import { resolveSavedMethod } from '../src/pos-method.ts';
import type { Actor } from '../src/auth.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_default_method';
const OWNER = '00000000-0000-4000-8000-0000000000a1';
const SIBLING = '00000000-0000-4000-8000-0000000000b2';
const MEMBER = '00000000-0000-4000-8000-0000000000c1';
const COUSIN = '00000000-0000-4000-8000-0000000000c2';
const PLAN = '00000000-0000-4000-8000-000000000201';
const admin: Actor = { role: 'admin', email: 'admin@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
let pool: pg.Pool;

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  await pool.query(`insert into families (id) values ($1), ($2)`, [OWNER, SIBLING]);
  await pool.query(
    `insert into members (id, family_id, location_id, first_name, last_name, status) values
       ($1, $2, 'waunakee', 'Ana', 'Alder', 'active'), ($3, $4, 'waunakee', 'Abe', 'Alder', 'active')`,
    [MEMBER, OWNER, COUSIN, SIBLING],
  );
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, 'waunakee', 'Standard', 'taekwondo', 10000, 'monthly')`, [PLAN]);
  await pool.query(
    `insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on, gymdesk_member_id)
     values ($1, 'waunakee', $2, 'active', 'gymdesk', '2026-01-01', '2026-01-01', '2027-01-01', '90001001'),
            ($3, 'waunakee', $2, 'active', 'gymdesk', '2026-01-01', '2026-01-01', '2027-01-01', '90001002')`,
    [OWNER, PLAN, SIBLING],
  );
});
after(async () => { await pool?.end(); });

const save = (familyId: string, paymentProfileId: string, isDefault?: boolean) => storeVaultedProfile(pool, {
  merchantLocationId: 'waunakee', familyId, customerProfileId: '91000001', paymentProfileId, methodType: 'card', isDefault,
});
const marked = async (familyId: string) => (await pool.query(
  `select payment_profile_id from payment_profiles where family_id = $1 and is_default order by 1`, [familyId],
)).rows.map(row => row.payment_profile_id);
const shown = async (memberId: string) => ((await handlePaymentMethods({
  method: 'GET', parts: ['v1', 'payment-methods'], search: new URLSearchParams({ memberId }), actor: admin, body: {}, pool, env: {},
})).body as { methods: { isDefault: boolean }[] }).methods.map(row => row.isDefault);
const load = (id: string) => importPaymentCrosswalk(
  pool, `location,gymdesk_member_id,customer_profile_id,payment_profile_id,method_type\nwaunakee,90001001,91000001,${id},card\n`,
);

test('saving a default replaces the old one, and a later import leaves it alone', async () => {
  await save(OWNER, '81000001');
  await save(OWNER, '81000002');
  assert.deepEqual(await marked(OWNER), ['81000002']);
  await save(OWNER, '81000003', false);
  assert.deepEqual(await marked(OWNER), ['81000002']);
  assert.equal((await load('81000099')).linked.length, 1);
  assert.deepEqual(await marked(OWNER), ['81000002']);
});

test('a shared card shows as default only until the family has its own', async () => {
  await pool.query(
    `insert into payment_profile_links (profile_id, family_id, location_id, merchant_location_id)
     select id, $1, 'waunakee', 'waunakee' from payment_profiles where payment_profile_id = '81000002'`, [SIBLING]);
  assert.deepEqual(await shown(COUSIN), [true]);
  await save(SIBLING, '81000004');
  assert.deepEqual(await shown(COUSIN), [true, false]);
  assert.deepEqual(await marked(OWNER), ['81000002'], 'the other family keeps its default');
});

test('a sale can only charge a method that family has at that school', async () => {
  const family = async (id: string) => String((await pool.query(`select id from payment_profiles where payment_profile_id = $1`, [id])).rows[0].id);
  const pick = (memberId: string, paymentMethodId: string, locationId = 'waunakee') => resolveSavedMethod(pool, admin, { memberId, locationId, paymentMethodId, on: '2026-12-24' });
  assert.equal((await pick(MEMBER, 'default')).paymentProfileId, '81000002');
  assert.equal((await pick(COUSIN, await family('81000002'))).paymentProfileId, '81000002', 'a shared card can be used');
  await assert.rejects(async () => pick(MEMBER, await family('81000004')), /not saved for this member/);
  await assert.rejects(() => pick(MEMBER, 'default', 'verona'), /no saved payment method/);
  const listed = (await handlePaymentMethods({
    method: 'GET', parts: ['v1', 'payment-methods'], search: new URLSearchParams({ memberId: MEMBER, locationId: 'verona' }), actor: admin, body: {}, pool, env: {},
  })).body as { methods: unknown[]; fee?: unknown };
  assert.equal(listed.methods.length, 0);
  assert.equal(listed.fee, undefined, 'a sale carries no processing fee');
});

test('an imported card with no last four is looked up once and kept', async () => {
  const NEW = '00000000-0000-4000-8000-0000000000a9', KID = '00000000-0000-4000-8000-0000000000c9';
  await pool.query(`insert into families (id) values ($1)`, [NEW]);
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status) values ($1, $2, 'waunakee', 'Bo', 'Birch', 'active')`, [KID, NEW]);
  for (const id of ['81000021', '81000022']) {
    await storeVaultedProfile(pool, { merchantLocationId: 'waunakee', familyId: NEW, customerProfileId: '91000009', paymentProfileId: id, methodType: id.endsWith('2') ? 'bank' : 'card' });
  }
  let reads = 0;
  const list = async (fetchProfile: unknown) => ((await handlePaymentMethods({
    method: 'GET', parts: ['v1', 'payment-methods'], search: new URLSearchParams({ memberId: KID, locationId: 'waunakee' }), actor: admin, body: {}, pool, env: {}, fetchProfile: fetchProfile as never,
  })).body as { methods: { label: string }[] }).methods.map(row => row.label).sort();
  assert.deepEqual(await list(async () => { throw new Error('gateway down'); }), ['Bank account', 'Card'], 'a failed lookup still lists the methods');
  const gateway = async (_env: unknown, input: { customerProfileId: string; merchantLocationId: string }) => {
    reads++;
    assert.deepEqual(input, { customerProfileId: '91000009', merchantLocationId: 'waunakee' });
    return { paymentMethods: [
      { customerPaymentProfileId: '81000021', type: 'card', brand: 'AmericanExpress', last4: '0005', expMonth: null, expYear: null },
      { customerPaymentProfileId: '81000022', type: 'bank', brand: 'checking', last4: '6789', expMonth: null, expYear: null },
      { customerPaymentProfileId: '81009999', type: 'card', brand: 'Visa', last4: '9999', expMonth: null, expYear: null },
    ] };
  };
  assert.deepEqual(await list(gateway), ['American Express ending 0005', 'Checking ending 6789']);
  assert.deepEqual(await list(gateway), ['American Express ending 0005', 'Checking ending 6789']);
  assert.equal(reads, 1, 'one lookup for the family, then it is stored');
});
