/**
 * Which saved payment method a one-off sale charges.
 *
 * The browser names a member, a school, and a saved method. The CIM profile ids are read
 * here, never taken from the request, so staff can only charge a method that belongs to
 * that member's family on the merchant account of the school making the sale.
 *
 * This file does not charge anything and does not call the network.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { merchantAccountFor } from './billing.ts';
import { DEFAULT_PROCESSING_FEE, type FeeConfig, type PayMethod } from './billing-rules.ts';
import { CrmError } from './errors.ts';
import { assertCanCarry, borrowedMethod, savedAtLabel } from './goninja-card.ts';
import { cardIsExpired, chosenDefault, linkDefaultSql, type Queryable } from './payment-link.ts';
import { assertSchoolNotPaused } from './charge-ledger.ts';
import type { SubmitChargeEnv } from './authorize.ts';
import { isSeparate } from './payer-scope.ts';
import { isUuid } from './query.ts';

export type SavedMethod = {
  id: string;
  customerProfileId: string;
  paymentProfileId: string;
  method: PayMethod;
  brand: string | null;
  last4: string | null;
  /** "Visa ending 1111" */
  label: string;
  /** The account to charge. */
  merchantLocationId: string;
  /** The account of the school making the sale. It decides the card fee and whether payments are paused. */
  schoolAccount: string;
  familyId: string | null;
  /** One of two payers, when the method is their own. */
  payerId: string | null;
  payerName: string | null;
};

/** The school's processing fee. A school with no row uses the standard schedule. */
export async function loadMerchantFee(db: Queryable, merchantLocationId: string): Promise<FeeConfig> {
  const row = (await db.query(
    `select pass_through, card_fee_bps, card_fee_fixed_cents, ach_fee_bps, ach_fee_cents
       from merchant_accounts where location_id = $1`,
    [merchantLocationId],
  )).rows[0];
  if (!row) return { ...DEFAULT_PROCESSING_FEE };
  const int = (value: unknown, fallback: number) => (value == null ? fallback : Math.round(Number(value)) || 0);
  return {
    passThrough: row.pass_through !== false,
    cardFeeBps: int(row.card_fee_bps, DEFAULT_PROCESSING_FEE.cardFeeBps),
    cardFeeFixedCents: int(row.card_fee_fixed_cents, 0),
    achFeeBps: int(row.ach_fee_bps, DEFAULT_PROCESSING_FEE.achFeeBps),
    achFeeCents: int(row.ach_fee_cents, 0),
  };
}

/** "Visa ending 1111", "American Express ending 0005", "Checking ending 6789". */
export function savedMethodLabel(brand: string | null, last4: string | null, method: PayMethod): string {
  const spaced = (brand || '').replace(/^AmericanExpress$/i, 'American Express');
  const known = spaced && spaced.toLowerCase() !== 'bank';
  const name = known ? spaced[0].toUpperCase() + spaced.slice(1) : method === 'bank' ? 'Bank account' : 'Card';
  return last4 ? `${name} ending ${last4}` : name;
}

/**
 * The method to charge for a sale. `paymentMethodId` is a saved method's id, or 'default'
 * for the family's default (or only) method. Any other value is refused, never guessed.
 */
export async function resolveSavedMethod(db: Queryable, actor: Actor, input: {
  memberId: string;
  locationId: string;
  paymentMethodId: string;
  on: string;
}): Promise<SavedMethod> {
  if (!isLocationId(input.locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (!canSeeLocation(actor, input.locationId)) throw new CrmError(403, 'forbidden', 'That school is outside your schools.');
  if (!isUuid(input.memberId)) throw new CrmError(404, 'member_not_found', 'That member is not in this CRM.');
  const member = (await db.query(`select location_id, family_id from members where id = $1`, [input.memberId])).rows[0];
  if (!member || !canSeeLocation(actor, String(member.location_id || ''))) {
    throw new CrmError(404, 'member_not_found', 'That member is not in this CRM.');
  }
  const merchantLocationId = merchantAccountFor(input.locationId).merchantLocationId;
  const rows = (await db.query(
    `select pp.id, pp.customer_profile_id, pp.payment_profile_id, pp.method_type, pp.brand, pp.last4,
            pp.exp_month, pp.exp_year, pp.is_default, pp.family_id is distinct from $1::uuid as shared,
            o.guardian_id as payer_id, btrim(concat_ws(' ', g.first_name, g.last_name)) as payer_name,
            ${linkDefaultSql('$1::uuid')} as link_default
       from payment_profiles pp
       left join payer_payment_methods o on o.payment_profile_id = pp.id and o.family_id = $1::uuid
       left join guardians g on g.id = o.guardian_id
      where pp.location_id = $2
        and pp.link_status = 'confirmed'
        and pp.payment_profile_id is not null
        and (pp.family_id = $1::uuid or o.guardian_id is not null
          or exists (select 1 from payment_profile_links ppl
                      where ppl.profile_id = pp.id and ppl.family_id = $1::uuid
                        and ppl.merchant_location_id = pp.location_id))
      order by pp.created_at desc`,
    [member.family_id, merchantLocationId],
  )).rows;
  if (!rows.some(candidate => String(candidate.id) === input.paymentMethodId)) {
    // None of their own here can be charged, and the family has one at LVLUP that Go Ninja may use.
    const familyId = member.family_id == null ? null : String(member.family_id);
    const other = await borrowedMethod(db, familyId, merchantLocationId, input.on);
    if (other && other !== 'choose' && other.profile) {
      const profile = other.profile;
      const label = savedAtLabel(savedMethodLabel(profile.brand, profile.last4, other.type), other.account);
      // Nobody presses a button for another school's account without reading its name.
      if (input.paymentMethodId === 'default') throw new CrmError(409, 'choose_method', `This family can pay with ${label}. Choose it to charge it. Nothing was charged.`);
      if (input.paymentMethodId === profile.id) {
        return {
          id: profile.id, customerProfileId: profile.customerProfileId, paymentProfileId: profile.paymentProfileId, method: other.type,
          brand: profile.brand, last4: profile.last4, label, merchantLocationId: other.account, schoolAccount: merchantLocationId, familyId,
          // Never in a family with two payers: see loadCardRule.
          payerId: null, payerName: null,
        };
      }
    }
  }
  if (!rows.length) {
    throw new CrmError(409, 'no_saved_method', 'There is no saved payment method for this member at the school making the sale. Nothing was charged.');
  }
  let row: Record<string, unknown> | undefined;
  if (input.paymentMethodId !== 'default') {
    row = rows.find(candidate => String(candidate.id) === input.paymentMethodId);
    if (!row) throw new CrmError(404, 'method_not_found', 'That payment method is not saved for this member at the school making the sale. Nothing was charged.');
  } else {
    // Where two payers share the family, staff always say whose card it is.
    if (rows.some(candidate => candidate.payer_id) || (member.family_id && await isSeparate(db, String(member.family_id)))) {
      throw new CrmError(409, 'choose_method', 'Two people pay for this family. Choose whose payment method to charge. Nothing was charged.');
    }
    const candidates = rows.map(candidate => ({ row: candidate, isDefault: candidate.is_default === true, shared: candidate.shared === true, linkDefault: candidate.link_default === true }));
    row = rows.length === 1 ? rows[0] : chosenDefault(candidates)?.row;
    if (!row) throw new CrmError(409, 'choose_method', 'This family has more than one payment method. Choose which one to charge. Nothing was charged.');
  }
  const method: PayMethod = row.method_type === 'bank' ? 'bank' : 'card';
  const brand = row.brand ? String(row.brand) : null;
  const last4 = /^\d{4}$/.test(String(row.last4 ?? '')) ? String(row.last4) : null;
  const label = savedMethodLabel(brand, last4, method);
  const payerId = row.payer_id ? String(row.payer_id) : null;
  const month = row.exp_month == null ? null : Number(row.exp_month);
  const year = row.exp_year == null ? null : Number(row.exp_year);
  if (method === 'card' && cardIsExpired(month, year, input.on)) {
    throw new CrmError(409, 'card_expired', `${label} has expired. Nothing was charged. Add a new card, or pick another one on file.`);
  }
  return {
    id: String(row.id),
    customerProfileId: String(row.customer_profile_id),
    paymentProfileId: String(row.payment_profile_id),
    method, brand, last4, label, merchantLocationId, schoolAccount: merchantLocationId,
    familyId: member.family_id == null ? null : String(member.family_id),
    payerId, payerName: payerId ? String(row.payer_name || '') : null,
  };
}

/** Refuses while payments are paused at the school making the sale, or at the school whose account is charged. */
export async function assertCanCharge(db: Queryable, env: SubmitChargeEnv, saved: Pick<SavedMethod, 'merchantLocationId' | 'schoolAccount'>): Promise<void> {
  await assertSchoolNotPaused(db, saved.schoolAccount);
  if (saved.merchantLocationId !== saved.schoolAccount) await assertCanCarry(db, env, saved.merchantLocationId);
}
