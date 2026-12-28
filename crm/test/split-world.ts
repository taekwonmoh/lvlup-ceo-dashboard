/** Invented families with a split payment, for the tests. Nothing leaves this machine. */
import type { AgreedTerm } from '../src/split-terms.ts';
import type { Kid, World } from './billing-world.ts';

export type Payer = { id: string; email: string; profile: string };
export type SplitKid = Kid & { split: string; pat: Payer; lee: Payer };

/** The switch is off in every new database. */
export const splitsOn = (w: World, on = true) => w.pool.query(`update crm_feature_flags set enabled = $1 where key = 'split_payments'`, [on]);

export async function addGuardian(w: World, family: string, first: string, over: { role?: string; phone?: string; email?: string } = {}): Promise<Payer> {
  const email = over.email || `${first.toLowerCase()}.${family.slice(0, 8)}@example.test`;
  const id = (await w.one(`insert into guardians (email, first_name, last_name, phone) values ($1, $2, 'Sample', $3) returning id::text as id`, [email, first, over.phone ?? null])).id;
  await w.pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, $3::guardian_role)`, [family, id, over.role || 'contact']);
  return { id, email, profile: '' };
}

/** A payer's own card: an owner, and no family. */
export async function payerCard(w: World, family: string, payer: Payer, over: { profile?: string; location?: string; bank?: boolean; expYear?: number; assignedBy?: string; isDefault?: boolean } = {}): Promise<string> {
  const profile = over.profile || String(83000000 + Math.floor(Math.random() * 9_000_000));
  const id = (await w.one(
    `insert into payment_profiles (location_id, family_id, customer_profile_id, payment_profile_id, brand, last4, exp_month, exp_year, environment, method_type, link_status)
     values ($1, null, $2, $3, $4, $5, $6, $7, 'live', $8, 'confirmed') returning id::text as id`,
    [over.location || 'waunakee', '92' + profile.slice(2), profile, over.bank ? null : 'Visa', profile.slice(-4), over.bank ? null : 12, over.bank ? null : over.expYear ?? 2099, over.bank ? 'bank' : 'card'],
  )).id;
  await w.pool.query(`insert into payer_payment_methods (payment_profile_id, family_id, guardian_id, is_default, assigned_by) values ($1, $2, $3, $4, $5)`,
    [id, family, payer.id, over.isDefault ?? false, over.assignedBy || 'payer']);
  payer.profile = profile;
  return id;
}

export async function agree(w: World, split: string, slot: 1 | 2, payer: Payer, terms: AgreedTerm[], over: { firstChargeOn?: string | null; profileId?: string | null; how?: string } = {}): Promise<void> {
  await w.pool.query(
    `insert into split_agreements (split_id, slot, guardian_id, terms, wording_version, wording, payment_profile_id, how, recorded_by, agreed_on, first_charge_on)
     values ($1, $2, $3, $4::jsonb, 'test', 'I agree.', $5, $6, 'test', '2026-12-20', $7::date)`,
    [split, slot, payer.id, JSON.stringify(terms), over.profileId ?? null, over.how || 'portal', over.firstChargeOn === undefined ? '2027-01-01' : over.firstChargeOn]);
}

/** This payer also said yes to all of a bill that is not split. */
export async function agreeWhole(w: World, kid: SplitKid, payer: Payer, other: Kid, cents = 20900): Promise<void> {
  await w.pool.query(
    `update split_agreements set terms = terms || $3::jsonb where split_id = $1 and guardian_id = $2 and revoked_at is null`,
    [kid.split, payer.id, JSON.stringify([{ membershipId: other.membership, cadence: 'monthly', from: '2026-01-01', priceCents: cents, shareCents: cents, whole: true }])]);
}

export type SplitInput = Parameters<World['kid']>[0] & {
  percent?: number; fixed?: { slot: 1 | 2; cents: number }; startOn?: string; allStudents?: boolean;
  hand?: Array<1 | 2>; noCard?: Array<1 | 2>; notAgreed?: Array<1 | 2>; otherBills?: 1 | 2;
};

/** One student whose tuition Pat and Lee share. Both are ready to be charged unless the input says otherwise. */
export async function splitKid(w: World, input: SplitInput = {}): Promise<SplitKid> {
  const cents = input.cents ?? 20900;
  await splitsOn(w);
  const kid = await w.kid({ card: false, ...input, cents });
  const pat = await w.one(`select g.id::text as id, g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1 and gf.role = 'payer'`, [kid.family]) as Payer;
  const lee = await addGuardian(w, kid.family, 'Lee');
  const other = input.otherBills === 1 ? pat.id : input.otherBills === 2 ? lee.id : null;
  const split = (await w.one(
    `insert into payment_splits (family_id, member_id, location_id, share_kind, first_percent, fixed_slot, fixed_cents, start_on, other_bills_guardian_id, created_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8::date, $9, 'test') returning id::text as id`,
    [kid.family, input.allStudents ? null : kid.member, input.location || 'waunakee', input.fixed ? 'fixed' : 'percent', input.fixed ? null : input.percent ?? 50,
      input.fixed?.slot ?? null, input.fixed?.cents ?? null, input.startOn || '2027-01-01', other],
  )).id;
  for (const [slot, payer] of [[1, pat], [2, lee]] as const) {
    await w.pool.query(`insert into payment_split_payers (split_id, slot, guardian_id, pays_by_hand) values ($1, $2, $3, $4)`, [split, slot, payer.id, input.hand?.includes(slot) ?? false]);
    if (!input.noCard?.includes(slot)) await payerCard(w, kid.family, payer, { location: input.location });
    if (!input.notAgreed?.includes(slot)) {
      await agree(w, split, slot, payer, [{ membershipId: kid.membership, cadence: input.cadence || 'monthly', from: '2026-01-01', priceCents: cents, shareCents: cents }]);
    }
  }
  return { ...kid, split, pat, lee };
}

export const sharesOf = (w: World, kid: Kid, dueOn: string) => w.rows(
  `select x.*, x.id::text as id from recurring_billing_shares x join recurring_billing_items i on i.id = x.item_id where i.schedule_id = $1 and i.bill_date = $2::date order by x.slot`, [kid.schedule, dueOn]);

export const paymentsOf = (w: World, kid: Kid) => w.rows(
  `select p.*, p.payment_ref::text as ref, p.paid_on::text as paid_on from manual_payments p where p.membership_id = $1 order by p.recorded_at, p.line_no`, [kid.membership]);
