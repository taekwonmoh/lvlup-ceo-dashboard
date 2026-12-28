/** Jordan and Lee each pay a part of the Waunakee family of money-desk.ts, with their own card. Invented people. */
import { FAMILY, login, MEMBER, pool, TODAY } from './money-desk.ts';

export const lee = login({ role: 'guardian', email: 'lee@example.test', locationIds: [], familyIds: [FAMILY], platformRole: 'family' });
const id = async (sql: string, values: unknown[] = []) => (await pool.query(sql, values)).rows[0].id as string;

async function ownCard(guardian: string, digits: string): Promise<string> {
  const card = await id(
    `insert into payment_profiles (location_id, family_id, customer_profile_id, payment_profile_id, brand, last4, exp_month, exp_year, environment, method_type, link_status)
     values ('waunakee', null, $1, $2, 'Visa', $3, 12, 2099, 'sandbox', 'card', 'confirmed') returning id::text as id`, ['92000' + digits, '82000' + digits, digits]);
  await pool.query(`insert into payer_payment_methods (payment_profile_id, family_id, guardian_id, is_default, assigned_by) values ($1, $2, $3, true, 'payer')`, [card, FAMILY, guardian]);
  return card;
}

export async function twoPayers(): Promise<{ jordanCard: string; leeCard: string }> {
  const jordan = await id(`select id::text as id from guardians where email = 'parent@example.test'`);
  const other = await id(`insert into guardians (email, first_name, last_name) values ('lee@example.test', 'Lee', 'Sample') returning id::text as id`);
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'contact')`, [FAMILY, other]);
  const split = await id(`insert into payment_splits (family_id, member_id, location_id, share_kind, first_percent, start_on, created_by) values ($1, $2, 'waunakee', 'percent', 50, $3::date - 30, 'test') returning id`, [FAMILY, MEMBER, TODAY]);
  await pool.query(`insert into payment_split_payers (split_id, slot, guardian_id) values ($1, 1, $2), ($1, 2, $3)`, [split, jordan, other]);
  return { jordanCard: await ownCard(jordan, '4411'), leeCard: await ownCard(other, '4422') };
}

/** Back to one payer, with no cards. */
export async function onePayer(): Promise<void> {
  for (const table of ['payer_payment_methods', 'payment_profile_links', 'payment_profiles', 'payment_split_payers', 'payment_splits']) await pool.query(`delete from ${table}`);
  await pool.query('update manual_payments set payer_guardian_id = null where payer_guardian_id is not null');
  await pool.query(`delete from guardian_families where guardian_id in (select id from guardians where email = 'lee@example.test')`);
  await pool.query(`delete from guardians where email = 'lee@example.test'`);
}
