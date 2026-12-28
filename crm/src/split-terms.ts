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
export type AgreedTerm = {
  membershipId: string; cadence: string; from: string; priceCents: number; shareCents: number;
  /** The most that may be taken with the fee they were told, by card and from a bank account. Left out: no fee. */
  cardCents?: number; bankCents?: number;
  /** All of a bill that is not split, not a share of one. */
  whole?: true;
  /** Only with whole: the split starts with the bill on this day. */
  until?: string;
};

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
  /** Time to agree. A payer who agrees by this day is charged their share of a bill from before it the next morning. Null: a late share is never charged by itself. */
  chargeBy: string | null;
  endsOn: string | null;
  afterEnd: 'replaced' | 'one_family_bill' | null;
  /** When staff last said who pays after the end. Null: they have not. */
  afterEndAt: string | null;
  otherBillsGuardianId: string | null;
  /** After an end: who agreed to pay the whole price, and the method they named. */
  wholeBill: { guardianId: string; name: string; inFamily: boolean; profileId: string; since: string } | null;
  createdAt: string;
  /** Bills that were moved to an earlier day take the start or the end along, for that membership only. */
  moved: Record<string, MovedDates>;
  payers: SplitPayer[];
};

/** startLater, endLater: a bill from before that day was moved past it, so moving it back changes nothing. */
export type MovedDates = { memberIds: string[]; start?: string; end?: string; startLater?: true; endLater?: true };

export type FamilySplit = {
  /** Newest first. */
  terms: SplitTerms[];
  /** Two payers who may not see each other's money: a split is on, or ended with nobody chosen to pay. */
  separate: boolean;
  /** Whose methods may pay the family's bills that are not split. Null: nobody has said. */
  otherBillsGuardianId: string | null;
  /** The terms that say so, which also hold that payer's agreement to those bills. */
  otherBillsTermsId: string;
  /** Saved methods that belong to one payer. */
  owners: Map<string, string>;
  /** Each owner's working methods. */
  methods: Map<string, PayerMethod[]>;
  /** Schools where the family has a saved method nobody has put a name on. */
  unownedAt: Set<string>;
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
            s.start_on::text as start_on, s.charge_by::text as charge_by, s.ends_on::text as ends_on, s.after_end, s.other_bills_guardian_id::text as other_bills, s.created_at,
            s.whole_bill_guardian_id::text as whole_guardian, s.whole_bill_profile_id::text as whole_profile, s.after_end_at, btrim(concat_ws(' ', wg.first_name, wg.last_name)) as whole_name,
            exists (select 1 from guardian_families gf where gf.guardian_id = s.whole_bill_guardian_id and gf.family_id = s.family_id) as whole_in_family,
            (select jsonb_object_agg(m.key, m.value || jsonb_build_object('memberIds', coalesce((select jsonb_agg(mm.member_id::text) from membership_members mm where mm.membership_id = m.key::uuid), '[]'::jsonb)))
               from jsonb_each(s.moved) m) as moved
       from payment_splits s left join guardians wg on wg.id = s.whole_bill_guardian_id where s.family_id = any($1::uuid[]) order by s.start_on desc, s.created_at desc, s.id`,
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
  const unowned = (await db.query(
    `select distinct f.id::text as family_id, pp.location_id from unnest($1::uuid[]) as f(id) join payment_profiles pp on pp.link_status = 'confirmed' and pp.payment_profile_id is not null
        and (pp.family_id = f.id or exists (select 1 from payment_profile_links ppl where ppl.profile_id = pp.id and ppl.family_id = f.id and ppl.merchant_location_id = pp.location_id))
      where not exists (select 1 from payer_payment_methods o where o.payment_profile_id = pp.id and o.family_id = f.id)`, [theirs])).rows;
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
      terms: [], separate: false, otherBillsGuardianId: null, otherBillsTermsId: '',
      owners: new Map(owned.filter(method => method.family_id === familyId).map(method => [String(method.id), String(method.guardian_id)])),
      methods: new Map([...new Set(owned.filter(method => method.family_id === familyId).map(method => String(method.guardian_id)))].map(id => [id, methodsOf(familyId, id)])),
      unownedAt: new Set(unowned.filter(card => card.family_id === familyId).map(card => String(card.location_id))),
    };
    const terms: SplitTerms = {
      id: String(row.id), familyId, memberId: text(row.member_id), locationId: String(row.location_id),
      shareKind: row.share_kind === 'fixed' ? 'fixed' : 'percent',
      firstPercent: row.first_percent == null ? null : int(row.first_percent),
      fixedSlot: row.fixed_slot == null ? null : int(row.fixed_slot) as Slot, fixedCents: row.fixed_cents == null ? null : int(row.fixed_cents),
      startOn: String(row.start_on), chargeBy: asDay(row.charge_by), endsOn: asDay(row.ends_on), afterEnd: (row.after_end ?? null) as SplitTerms['afterEnd'],
      afterEndAt: row.after_end_at ? new Date(row.after_end_at as string).toISOString() : null,
      otherBillsGuardianId: text(row.other_bills), createdAt: new Date(row.created_at as string).toISOString(),
      wholeBill: row.whole_guardian ? {
        guardianId: String(row.whole_guardian), name: String(row.whole_name || '') || 'Payer', inFamily: row.whole_in_family === true, profileId: String(row.whole_profile),
        since: new Date((row.after_end_at || row.created_at) as string).toISOString(),
      } : null,
      moved: (row.moved || {}) as Record<string, MovedDates>,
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
    family.separate ||= !terms.endsOn || !terms.afterEnd;
    out.set(familyId, family);
  }
  for (const family of out.values()) {
    // What staff said stays true after the split has ended, until they say something else.
    const live = family.terms.filter(terms => !terms.endsOn || !terms.afterEnd);
    const from = live.length ? live : family.terms;
    const says = from.find(terms => terms.otherBillsGuardianId) || from[0];
    family.otherBillsGuardianId = says.otherBillsGuardianId;
    family.otherBillsTermsId = says.id;
  }
  return out;
}

/** Two people pay for this family now, or did, and its saved methods still belong to them one by one. */
export const hasPayers = (family: FamilySplit | undefined): boolean => !!family && (family.separate || [...family.methods.values()].some(methods => methods.length > 0));

/**
 * Each saved method here is one parent's own, and a new one needs an owner. Also when one of them
 * agreed to pay the whole price and has no method left: a card of nobody's would never be charged.
 * ownsCards() in payer-scope.ts asks the database the same.
 */
export const ownCards = (family: FamilySplit | undefined): boolean => hasPayers(family) || !!family && family.terms.some((terms, index) => terms.afterEnd === 'one_family_bill'
  && !!terms.wholeBill && !family.terms.slice(0, index).some(newer => !newer.memberId || newer.memberId === terms.memberId));

/** Is this bill paid whole by the person staff picked for the family's other bills? */
export const isOtherBill = (family: FamilySplit | undefined, bill: Whose & { dueOn: string }): boolean => !!family && hasPayers(family)
  && !splitFor(family, bill.memberIds, bill.dueOn, bill.membershipId) && !chosenAfterEnd(family, bill);

/** After an end staff said who pays all of this student's tuition. */
const chosenAfterEnd = (family: FamilySplit, bill: Whose & { dueOn: string }): SplitTerms['wholeBill'] => choiceFor(family, bill)?.wholeBill || null;

/** The ended split staff answered for this bill: one person pays all of it, or it is paid by hand. */
export const choiceFor = (family: FamilySplit, bill: Whose & { dueOn: string }): SplitTerms | undefined =>
  bill.memberIds.map(id => newestFor(family, id, bill.dueOn, bill.membershipId)).find(terms => terms?.afterEnd === 'one_family_bill');

type Whose = { memberIds: string[]; membershipId?: string | null };

/** The first bill date these terms cover for one membership, and the first one they do not. */
export function boundsFor(terms: SplitTerms, bill: Whose): { startOn: string; endsOn: string | null } {
  const moved = bill.membershipId ? terms.moved[bill.membershipId] : Object.values(terms.moved).find(row => row.memberIds.some(id => bill.memberIds.includes(id)));
  return { startOn: moved?.start || terms.startOn, endsOn: terms.endsOn && (moved?.end || terms.endsOn) };
}

/**
 * The next bill of a membership goes from one day to another. A start or an end is tied to a bill,
 * so when that bill goes to an earlier day the start or end goes with it. A bill that goes past
 * one to a later day is billed on the terms of its new day. Null: these terms do not change.
 */
export function movedDates(terms: SplitTerms, bill: { memberIds: string[]; membershipId: string }, from: string, to: string): MovedDates | null {
  const old = terms.moved[bill.membershipId] || { memberIds: bill.memberIds };
  const next: MovedDates = { memberIds: bill.memberIds };
  const tie = (saved: string, now: string, later: boolean | undefined): { on?: string; later?: true } => {
    if (from >= now) return to < saved && !later ? { on: to } : to >= saved && later ? { later: true } : {};
    return to >= saved ? { later: true } : {};
  };
  const start = tie(terms.startOn, old.start || terms.startOn, old.startLater);
  const end = terms.endsOn ? tie(terms.endsOn, old.end || terms.endsOn, old.endLater) : {};
  if (start.on) next.start = start.on;
  if (start.later) next.startLater = true;
  if (end.on) next.end = end.on;
  if (end.later) next.endLater = true;
  const same = (['start', 'end', 'startLater', 'endLater'] as const).every(key => old[key] === next[key]);
  return same ? null : next;
}

export type SplitAnswer = { state: 'on' | 'choose'; terms: SplitTerms } | { state: 'unclear'; terms: SplitTerms };

const newestFor = (family: FamilySplit, memberId: string, billDate: string, membershipId?: string | null) => family.terms.find(terms =>
  (!terms.memberId || terms.memberId === memberId) && boundsFor(terms, { memberIds: [memberId], membershipId }).startOn <= billDate);

/**
 * The terms for a bill of these students. Undefined: it is not split.
 * choose: the split ended and nobody has said who pays now. unclear: the students on one
 * membership have different terms.
 */
export function splitFor(family: FamilySplit | undefined, memberIds: string[], billDate: string, membershipId?: string | null): SplitAnswer | undefined {
  if (!family) return undefined;
  const covers = (terms: SplitTerms) => { const { endsOn } = boundsFor(terms, { memberIds, membershipId }); return !endsOn || billDate < endsOn; };
  const newest = memberIds.map(id => newestFor(family, id, billDate, membershipId));
  const open = newest.map(terms => (terms && (covers(terms) || !terms.afterEnd) ? terms : undefined));
  const found = open.find(terms => terms);
  if (!found) return undefined;
  if (open.some(terms => terms?.id !== found.id)) return { state: 'unclear', terms: found };
  return { state: covers(found) ? 'on' : 'choose', terms: found };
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
  /** A bill that is not split, paid whole by one of the two payers. */
  whole?: boolean;
  /** What is added for a card or a bank account now. Null or left out: nothing, or not known. */
  feeCents?: (cents: number, type: 'card' | 'bank') => number;
};

const agreedTerm = (agreement: SplitAgreement | null, bill: Pick<ShareBill, 'membershipId' | 'cadence' | 'dueOn' | 'whole'>) => (agreement?.terms || [])
  .filter(term => term.membershipId === bill.membershipId && term.cadence === bill.cadence && term.from <= bill.dueOn && !!term.whole === !!bill.whole && (!term.until || bill.dueOn < term.until))
  .sort((a, b) => b.from.localeCompare(a.from))[0];

/** What is missing from a payer's agreement for this bill, or null when it covers it. */
export function agreementGap(agreement: SplitAgreement | null, bill: Pick<ShareBill, 'membershipId' | 'cadence' | 'dueOn' | 'cents' | 'whole'>): ShareReason | null {
  const now = agreedTerm(agreement, bill);
  if (!agreement || !now) return 'share_not_agreed';
  if (bill.cents > now.shareCents) return 'share_over_agreed';
  return !agreement.firstChargeOn || bill.dueOn < agreement.firstChargeOn ? 'share_date_not_told' : null;
}

/** A card staff put on a payer after that payer agreed is not one the payer said yes to. */
const isTheirs = (method: PayerMethod, agreement: SplitAgreement) => method.id === agreement.profileId || method.assignedBy === 'payer';

/** The payer's own method that would be charged at this school, whether or not they have agreed. */
export function payerMethodAt(payer: Pick<SplitPayer, 'methods'>, merchantLocationId: string, on: string): PlanMethod | null {
  const here = payer.methods.filter(method => method.locationId === merchantLocationId);
  const picked = pickPaymentWithFallback(here, { merchantLocationId, autopayMethod: null, on });
  const profile = picked.profile;
  if (!profile) return null;
  const type = picked.method === 'bank' ? 'bank' : 'card';
  return {
    profileId: profile.id, customerProfileId: profile.customerProfileId, paymentProfileId: profile.paymentProfileId, type, merchantLocationId,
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
  if (!isTheirs(saved, payer.agreement!)) return no('share_not_agreed');
  // A fee that was added or raised since is not something they said yes to.
  const term = agreedTerm(payer.agreement, bill)!;
  const most = (method.type === 'bank' ? term.bankCents : term.cardCents) ?? term.shareCents;
  return bill.cents + (bill.feeCents?.(bill.cents, method.type) ?? 0) > most ? no('share_over_agreed') : { method, reason: null };
}

export type WholeReason = 'other_bills_payer' | 'other_bills_not_agreed' | 'share_date_not_told' | 'card_owner_unknown' | 'other_parent_card' | 'no_saved_method' | 'card_expired' | 'pays_by_hand';

/** Who pays a bill that is not split, in a family that has or had two payers. */
export type WholePayer = { guardianId: string; name: string; earlier?: true } & ({ method: PlanMethod; reason: null } | { method: null; reason: WholeReason })
  | { guardianId: null; name: ''; earlier?: true; method: null; reason: WholeReason };

/**
 * Undefined: an ordinary family, whose cards belong to everybody. Otherwise only the person staff
 * said pays this bill, only with a method of their own, and only when they agreed to all of it.
 * `tried` is a bill that was tried before: it never moves to another parent's card. `earlier` in
 * the answer: it was tried before anybody chose, so choosing again does not change who pays it.
 * `familyMethod` is the method the bill would be charged to without a split. Until the first bill of a
 * student's split nothing changes for that student: when staff said whose that method is, it still pays.
 */
export function wholePayer(family: FamilySplit | undefined, bill: ShareBill & { memberIds: string[]; tried?: { profileId: string | null; payerId?: string | null; openedAt: string } | null; familyMethod?: PlanMethod | null }): WholePayer | undefined {
  if (!family) return undefined;
  const nobody = (reason: WholeReason): WholePayer => ({ guardianId: null, name: '', method: null, reason });
  const chosen = chosenAfterEnd(family, bill);
  if (!chosen && !hasPayers(family)) return undefined;

  const nameOf = (id: string) => family.terms.flatMap(terms => terms.payers).find(payer => payer.guardianId === id)?.name || (chosen?.guardianId === id ? chosen.name : 'Payer');
  const own = (id: string) => family.methods.get(id) || [];
  const noCard = (id: string): WholeReason => (own(id).some(method => method.locationId === bill.merchantLocationId) ? 'card_expired'
    : family.unownedAt.has(bill.merchantLocationId) ? 'card_owner_unknown' : 'no_saved_method');
  const rule = family.terms.find(terms => terms.id === family.otherBillsTermsId)!;

  const tried = bill.tried?.profileId ? bill.tried : null;
  // A card that was removed since has no owner any more. The bill still says whose it was.
  const firstOwner = tried ? family.owners.get(tried.profileId!) ?? tried.payerId ?? undefined : undefined;
  // The person it was tried on is also the one who agreed to pay now: that agreement is for this bill too.
  if (tried && tried.openedAt < (chosen?.since || rule.createdAt) && !(chosen && chosen.guardianId === firstOwner)) {
    // It was made before there were two payers, or before this one was chosen. The parent whose card it was tried on keeps it.
    if (!firstOwner) return { ...nobody(family.unownedAt.has(bill.merchantLocationId) ? 'card_owner_unknown' : 'other_parent_card'), earlier: true };
    const who = { guardianId: firstOwner, name: nameOf(firstOwner), earlier: true as const };
    const method = payerMethodAt({ methods: own(firstOwner) }, bill.merchantLocationId, bill.on);
    const saved = own(firstOwner).find(row => row.id === method?.profileId);
    if (method && (method.profileId === tried.profileId || saved?.assignedBy === 'payer')) return { ...who, method, reason: null };
    return { ...who, method: null, reason: method ? 'other_parent_card' : noCard(firstOwner) };
  }

  if (chosen) {
    if (!chosen.inFamily) return nobody('other_bills_payer');
    const who = { guardianId: chosen.guardianId, name: chosen.name };
    if (firstOwner && firstOwner !== chosen.guardianId) return { ...who, method: null, reason: 'other_parent_card' };
    const method = payerMethodAt({ methods: own(chosen.guardianId) }, bill.merchantLocationId, bill.on);
    if (!method) return { ...who, method: null, reason: noCard(chosen.guardianId) };
    const saved = own(chosen.guardianId).find(row => row.id === method.profileId)!;
    return saved.id === chosen.profileId || saved.assignedBy === 'payer' ? { ...who, method, reason: null } : { ...who, method: null, reason: 'other_bills_not_agreed' };
  }

  const soon = family.terms.find(terms => !terms.endsOn && (!terms.memberId || bill.memberIds.includes(terms.memberId)) && bill.dueOn < boundsFor(terms, bill).startOn);
  const goesOn = soon && bill.familyMethod ? soon.payers.find(row => row.guardianId === family.owners.get(bill.familyMethod!.profileId) && row.inFamily && !row.byHand) : undefined;
  const asBefore = goesOn && [null, goesOn.guardianId].includes(family.otherBillsGuardianId) && [undefined, goesOn.guardianId].includes(firstOwner)
    ? { guardianId: goesOn.guardianId, name: goesOn.name, method: bill.familyMethod!, reason: null } : undefined;
  const payer = rule.payers.find(row => row.guardianId === family.otherBillsGuardianId);
  if (!payer?.inFamily) return (!family.otherBillsGuardianId && asBefore) || nobody('other_bills_payer');
  const who = { guardianId: payer.guardianId, name: payer.name };
  if (firstOwner && firstOwner !== payer.guardianId) return { ...who, method: null, reason: 'other_parent_card' };
  const ready = payerReady(payer, { ...bill, whole: true });
  if (ready.method) return { ...who, method: ready.method, reason: null };
  if (asBefore && ready.reason !== 'pays_by_hand' && ready.reason !== 'share_over_agreed') return asBefore;
  return { ...who, method: null, reason: ready.reason === 'pays_by_hand' || ready.reason === 'share_date_not_told' ? ready.reason : ready.reason === 'share_no_method' ? noCard(payer.guardianId) : 'other_bills_not_agreed' };
}
