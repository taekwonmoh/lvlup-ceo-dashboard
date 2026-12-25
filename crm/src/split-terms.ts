/**
 * Split payments: the terms two payers share a bill on, and whether each payer can be charged.
 *
 * Only reads. The billing plan, the run, and every screen use this one answer. Saving terms is
 * in payment-splits.ts, and carrying out a bill's shares is in split-shares.ts.
 *
 * A payer is charged only with a method of their own that is saved and working, and only what
 * they agreed to. Anything else leaves their share due by hand. The other payer is never
 * charged for it.
 */
import type { PlanMethod } from './billing-plan.ts';
import { asDay } from './dates.ts';
import { pickPaymentWithFallback, type Queryable } from './payment-link.ts';
import { savedMethodLabel } from './pos-method.ts';

export type Slot = 1 | 2;

/** One price a payer agreed to. `from` is the first bill date it is for. */
export type AgreedTerm = { membershipId: string; cadence: string; from: string; priceCents: number; shareCents: number };

export type SplitAgreement = {
  id: string;
  terms: AgreedTerm[];
  profileId: string | null;
  how: 'portal' | 'setup_link' | 'staff_in_person';
  agreedOn: string;
  createdAt: string;
  /** The first charge date they were told. Null: not told yet, so nothing is charged. */
  firstChargeOn: string | null;
};

export type PayerMethod = {
  id: string; locationId: string; customerProfileId: string; paymentProfileId: string; methodType: 'card' | 'bank' | null;
  brand: string | null; last4: string | null; expMonth: number | null; expYear: number | null; isDefault: boolean; assignedBy: string;
};

export type SplitPayer = {
  slot: Slot;
  guardianId: string;
  name: string;
  firstName: string;
  /** Null: no email on file. */
  email: string | null;
  /** Still a guardian of the family. */
  inFamily: boolean;
  byHand: boolean;
  methods: PayerMethod[];
  agreement: SplitAgreement | null;
};

export type SplitTerms = {
  id: string;
  familyId: string;
  /** Null: every student of the family. */
  memberId: string | null;
  locationId: string;
  shareKind: 'percent' | 'fixed';
  firstPercent: number | null;
  fixedSlot: Slot | null;
  fixedCents: number | null;
  startOn: string;
  endsOn: string | null;
  afterEnd: 'replaced' | 'one_family_bill' | null;
  otherBillsGuardianId: string | null;
  createdAt: string;
  payers: SplitPayer[];
};

export type FamilySplit = {
  /** Newest first. */
  terms: SplitTerms[];
  /** Two payers who may not see each other's money: a split is on, or ended with nobody chosen to pay. */
  separate: boolean;
  /** Whose methods may pay the family's bills that are not split. Null: nobody has said. */
  otherBillsGuardianId: string | null;
  /** Saved methods that belong to one payer. */
  owners: Map<string, string>;
};

const int = (value: unknown) => Math.round(Number(value) || 0);
const text = (value: unknown): string | null => (value == null ? null : String(value));

/** A made-up address from an import is not one to write to. */
export const realEmail = (value: unknown): string | null => {
  const email = String(value ?? '').trim();
  return email.includes('@') && !email.toLowerCase().endsWith('@placeholder.invalid') ? email : null;
};

/** The splits of these families. A family that never had one is not in the answer. */
export async function loadSplits(db: Queryable, families: string[]): Promise<Map<string, FamilySplit>> {
  const out = new Map<string, FamilySplit>();
  if (!families.length) return out;
  const rows = (await db.query(
    `select s.id::text as id, s.family_id::text as family_id, s.member_id::text as member_id, s.location_id, s.share_kind, s.first_percent, s.fixed_slot, s.fixed_cents,
            s.start_on::text as start_on, s.ends_on::text as ends_on, s.after_end, s.other_bills_guardian_id::text as other_bills, s.created_at
       from payment_splits s where s.family_id = any($1::uuid[]) order by s.start_on desc, s.created_at desc, s.id`,
    [families],
  )).rows;
  if (!rows.length) return out;
  const ids = rows.map(row => row.id);
  const theirs = [...new Set(rows.map(row => row.family_id))];
  const payers = (await db.query(
    `select p.split_id::text as split_id, p.slot, p.guardian_id::text as guardian_id, p.pays_by_hand, g.first_name, g.last_name, g.email,
            exists (select 1 from guardian_families gf where gf.guardian_id = p.guardian_id and gf.family_id = s.family_id) as in_family,
            a.id::text as agreement_id, a.terms, a.payment_profile_id::text as agreed_profile, a.how, a.agreed_on::text as agreed_on,
            a.first_charge_on::text as first_charge_on, a.created_at as agreed_at
       from payment_split_payers p
       join payment_splits s on s.id = p.split_id
       join guardians g on g.id = p.guardian_id
       left join lateral (select * from split_agreements a where a.split_id = p.split_id and a.slot = p.slot and a.revoked_at is null
                           order by a.created_at desc, a.id limit 1) a on true
      where p.split_id = any($1::uuid[]) order by p.slot`,
    [ids],
  )).rows;
  const owned = (await db.query(
    `select o.family_id::text as family_id, o.guardian_id::text as guardian_id, o.is_default, o.assigned_by,
            pp.id::text as id, pp.location_id, pp.customer_profile_id, pp.payment_profile_id, pp.method_type, pp.brand, pp.last4, pp.exp_month, pp.exp_year, pp.link_status
       from payer_payment_methods o join payment_profiles pp on pp.id = o.payment_profile_id
      where o.family_id = any($1::uuid[]) order by pp.created_at desc, pp.id`,
    [theirs],
  )).rows;
  const methodsOf = (familyId: string, guardianId: string) => owned
    .filter(row => row.family_id === familyId && row.guardian_id === guardianId && row.link_status === 'confirmed' && row.payment_profile_id && row.customer_profile_id)
    .map((row): PayerMethod => ({
      id: String(row.id), locationId: String(row.location_id), customerProfileId: String(row.customer_profile_id), paymentProfileId: String(row.payment_profile_id),
      methodType: row.method_type === 'bank' || row.method_type === 'card' ? row.method_type : null, brand: text(row.brand),
      last4: /^\d{4}$/.test(String(row.last4 ?? '')) ? String(row.last4) : null,
      expMonth: row.exp_month == null ? null : int(row.exp_month), expYear: row.exp_year == null ? null : int(row.exp_year),
      isDefault: row.is_default === true, assignedBy: String(row.assigned_by),
    }));
  for (const row of rows) {
    const familyId = String(row.family_id);
    const family = out.get(familyId) || {
      terms: [], separate: false, otherBillsGuardianId: null,
      owners: new Map(owned.filter(method => method.family_id === familyId).map(method => [String(method.id), String(method.guardian_id)])),
    };
    const terms: SplitTerms = {
      id: String(row.id), familyId, memberId: text(row.member_id), locationId: String(row.location_id),
      shareKind: row.share_kind === 'fixed' ? 'fixed' : 'percent',
      firstPercent: row.first_percent == null ? null : int(row.first_percent),
      fixedSlot: row.fixed_slot == null ? null : int(row.fixed_slot) as Slot, fixedCents: row.fixed_cents == null ? null : int(row.fixed_cents),
      startOn: String(row.start_on), endsOn: asDay(row.ends_on), afterEnd: (row.after_end ?? null) as SplitTerms['afterEnd'],
      otherBillsGuardianId: text(row.other_bills), createdAt: new Date(row.created_at as string).toISOString(),
      payers: payers.filter(payer => payer.split_id === row.id).map((payer): SplitPayer => ({
        slot: int(payer.slot) as Slot, guardianId: String(payer.guardian_id),
        name: [payer.first_name, payer.last_name].map(part => String(part || '').trim()).filter(Boolean).join(' ') || 'Payer',
        firstName: String(payer.first_name || '').trim(),
        email: realEmail(payer.email), inFamily: payer.in_family === true, byHand: payer.pays_by_hand === true,
        methods: methodsOf(familyId, String(payer.guardian_id)),
        agreement: payer.agreement_id ? {
          id: String(payer.agreement_id), terms: Array.isArray(payer.terms) ? payer.terms : [], profileId: text(payer.agreed_profile), how: payer.how as SplitAgreement['how'],
          agreedOn: String(payer.agreed_on), createdAt: new Date(payer.agreed_at as string).toISOString(), firstChargeOn: asDay(payer.first_charge_on),
        } : null,
      })),
    };
    family.terms.push(terms);
    const live = !terms.endsOn || !terms.afterEnd;
    family.separate ||= live;
    if (live) family.otherBillsGuardianId ??= terms.otherBillsGuardianId;
    out.set(familyId, family);
  }
  return out;
}

export type SplitAnswer = { state: 'on' | 'choose'; terms: SplitTerms } | { state: 'unclear'; terms: SplitTerms };

/**
 * The terms for a bill of these students. Undefined: it is not split, so it is billed like any other.
 * choose: the split ended and nobody has said who pays now. unclear: the students on one
 * membership have different terms.
 */
export function splitFor(family: FamilySplit | undefined, memberIds: string[], billDate: string): SplitAnswer | undefined {
  if (!family) return undefined;
  const newest = memberIds.map(id => family.terms.find(terms => (!terms.memberId || terms.memberId === id) && terms.startOn <= billDate));
  const open = newest.map(terms => (terms && (!terms.endsOn || billDate < terms.endsOn || !terms.afterEnd) ? terms : undefined));
  const found = open.find(terms => terms);
  if (!found) return undefined;
  if (open.some(terms => terms?.id !== found.id)) return { state: 'unclear', terms: found };
  return { state: !found.endsOn || billDate < found.endsOn ? 'on' : 'choose', terms: found };
}

/** Both shares of a bill. They always add up to it, and payer 1 has the odd cent. */
export function shareCents(terms: Pick<SplitTerms, 'shareKind' | 'firstPercent' | 'fixedSlot' | 'fixedCents'>, cents: number): [number, number] {
  if (terms.shareKind === 'fixed') {
    const fixed = Math.min(terms.fixedCents || 0, cents);
    return terms.fixedSlot === 2 ? [cents - fixed, fixed] : [fixed, cents - fixed];
  }
  const second = Math.floor((cents * (100 - (terms.firstPercent ?? 50))) / 100);
  return [cents - second, second];
}

export type ShareReason = 'pays_by_hand' | 'share_no_method' | 'share_not_agreed' | 'share_date_not_told' | 'share_over_agreed';

export type ShareBill = {
  membershipId: string | null;
  cadence: string | null;
  /** The school's Authorize.net account. */
  merchantLocationId: string;
  dueOn: string;
  /** This payer's whole share, before the card fee. */
  cents: number;
  /** The day it would be charged. */
  on: string;
};

/** What is missing from a payer's agreement for this bill, or null when it covers it. */
export function agreementGap(agreement: SplitAgreement | null, bill: Pick<ShareBill, 'membershipId' | 'cadence' | 'dueOn' | 'cents'>): ShareReason | null {
  const mine = (agreement?.terms || []).filter(term => term.membershipId === bill.membershipId && term.cadence === bill.cadence && term.from <= bill.dueOn);
  if (!agreement || !mine.length) return 'share_not_agreed';
  const now = mine.sort((a, b) => b.from.localeCompare(a.from))[0];
  if (bill.cents > now.shareCents) return 'share_over_agreed';
  return !agreement.firstChargeOn || bill.dueOn < agreement.firstChargeOn ? 'share_date_not_told' : null;
}

/** A card staff put on a payer after that payer agreed is not one the payer said yes to. */
const isTheirs = (method: PayerMethod, agreement: SplitAgreement) => method.id === agreement.profileId || method.assignedBy === 'payer';

/** The payer's own method that would be charged at this school, whether or not they have agreed. */
export function payerMethodAt(payer: SplitPayer, merchantLocationId: string, on: string): PlanMethod | null {
  const here = payer.methods.filter(method => method.locationId === merchantLocationId);
  const picked = pickPaymentWithFallback(here, { merchantLocationId, autopayMethod: null, on });
  const profile = picked.profile;
  if (!profile) return null;
  const type = picked.method === 'bank' ? 'bank' : 'card';
  return {
    profileId: profile.id, customerProfileId: profile.customerProfileId, paymentProfileId: profile.paymentProfileId, type,
    label: savedMethodLabel(profile.brand, profile.last4, type), brand: profile.brand, last4: profile.last4,
    expires: profile.expMonth && profile.expYear ? `${String(profile.expMonth).padStart(2, '0')}/${profile.expYear}` : null,
    isDefault: profile.isDefault,
  };
}

/**
 * Can this payer be charged for this bill? When not, `auto` is true only if they agreed to be
 * charged and just the card is missing or expired: a new one of theirs is then enough.
 */
export function payerReady(payer: SplitPayer, bill: ShareBill): { method: PlanMethod; reason: null } | { method: null; reason: ShareReason; auto: boolean } {
  const no = (reason: ShareReason, auto = false) => ({ method: null, reason, auto });
  if (payer.byHand) return no('pays_by_hand');
  const method = payerMethodAt(payer, bill.merchantLocationId, bill.on);
  const gap = agreementGap(payer.agreement, bill);
  if (gap) return no(!method && gap === 'share_not_agreed' ? 'share_no_method' : gap);
  if (!method) return no('share_no_method', true);
  const saved = payer.methods.find(row => row.id === method.profileId)!;
  return isTheirs(saved, payer.agreement!) ? { method, reason: null } : no('share_not_agreed');
}
