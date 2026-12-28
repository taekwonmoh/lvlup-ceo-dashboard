/**
 * Which money a signed-in parent may see, when two payers share a family.
 *
 * Each payer sees only their own share, cards, receipts, balance, and contact details. The
 * rule is on the row: something with a payer on it is shown to that payer and nobody else, and
 * in a family with two payers, something nobody put a payer on is shown to neither. A student
 * login, a third guardian, and a login nobody can place see no money there at all.
 *
 * A family that never had a split has one purse: nothing here changes what it sees.
 */
import type { Actor } from './auth.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import type { Queryable } from './payment-link.ts';
import { cardIsExpired } from './payment-link.ts';
import { loadSplits, ownCards, shareCents, splitFor, type FamilySplit, type Slot } from './split-terms.ts';

export type PayerScope = {
  familyId: string;
  /** Two payers who may not see each other's money. */
  separate: boolean;
  /** The guardian who is asking. In a separate family only when they are one of the two payers. */
  guardianId: string | null;
  /** The guardian who is asking, payer or not. Only looked up where the family has a split. For their own messages. */
  selfId: string | null;
  slot: Slot | null;
  split: FamilySplit | null;
  /** Saved methods belong to one parent each, also after the split has ended. */
  ownCards: boolean;
};

const onePurse = (familyId: string): PayerScope => ({ familyId, separate: false, guardianId: null, selfId: null, slot: null, split: null, ownCards: false });
type WhoAsks = Pick<Actor, 'role' | 'email' | 'viewAs'>;

/** Everybody's scope in these families, for one login. */
export async function payersOf(db: Queryable, actor: WhoAsks, familyIds: string[]): Promise<Map<string, PayerScope>> {
  const out = new Map(familyIds.map(id => [id, onePurse(id)]));
  const splits = await loadSplits(db, familyIds);
  if (!splits.size) return out;
  const email = String(actor.email || '').trim().toLowerCase();
  const viewing = actor.viewAs ? actor.viewAs.guardianId ?? null : undefined;
  const mine = actor.role === 'member' || (viewing === undefined && !email.includes('@')) ? [] : (await db.query(
    `select gf.family_id::text as family_id, g.id::text as id from guardian_families gf join guardians g on g.id = gf.guardian_id
      where gf.family_id = any($1::uuid[]) and case when $3 then g.id::text = $2 else lower(g.email) = $2 or lower(g.secondary_email) = $2 end`,
    [[...splits.keys()], viewing === undefined ? email : viewing ?? '', viewing !== undefined],
  )).rows;
  for (const [familyId, split] of splits) {
    const found = [...new Set(mine.filter(row => row.family_id === familyId).map(row => String(row.id)))];
    // One address on two guardians says nothing about which of them this is.
    const guardianId = found.length === 1 ? found[0] : null;
    const payer = split.terms.filter(terms => !terms.endsOn || !terms.afterEnd).flatMap(terms => terms.payers).find(row => row.guardianId === guardianId);
    out.set(familyId, { familyId, separate: split.separate, guardianId: split.separate && !payer ? null : guardianId, selfId: guardianId, slot: split.separate ? payer?.slot ?? null : null, split, ownCards: ownCards(split) });
  }
  return out;
}

export async function payerOf(db: Queryable, actor: WhoAsks, familyId: string): Promise<PayerScope> {
  return (await payersOf(db, actor, [familyId])).get(familyId)!;
}

/** The same for a page that covers every family of a login, as lists for SQL. */
export type Purse = {
  scopes: Map<string, PayerScope>;
  /** Families with one purse, where a row with no payer is everybody's. */
  shared: string[];
  separate: PayerScope[];
  /** This person, as a guardian. */
  mine: string[];
};

export async function purseOf(db: Queryable, actor: WhoAsks, familyIds: string[]): Promise<Purse> {
  const scopes = await payersOf(db, actor, familyIds);
  const all = [...scopes.values()];
  return {
    scopes, shared: all.filter(scope => !scope.separate).map(scope => scope.familyId), separate: all.filter(scope => scope.separate),
    mine: [...new Set(all.flatMap(scope => scope.guardianId || []))],
  };
}

/** SQL: this row's money may be shown. $a: every family. $b: Purse.shared. $c: Purse.mine. */
export const mayShowSql = (row: string, all: string, shared: string, mine: string, column = 'payer_guardian_id') =>
  `(${row}.family_id = any(${all}::uuid[]) and (${row}.${column} = any(${mine}::uuid[]) or (${row}.${column} is null and ${row}.family_id = any(${shared}::uuid[]))))`;

/** May this login see a row of this family that carries this payer? */
export const mayShow = (scope: PayerScope, payerGuardianId: string | null | undefined): boolean =>
  (payerGuardianId ? payerGuardianId === scope.guardianId : !scope.separate);

/** Who a payment this person makes for themselves belongs to, like an event. Null in a family that never had a split. */
export const boughtBy = (scope: PayerScope): string | null => (scope.split ? scope.selfId : null);

/**
 * May this login see something that belongs to one person: a payment made that way, or a
 * message? The same while the split is on and after it has ended: only whose it is. What
 * nobody's name is on is shown to neither while two payers share the family. A parent who is not
 * a payer still sees their own.
 */
export const mayShowBought = (scope: PayerScope, payerGuardianId: string | null | undefined): boolean =>
  !scope.split || (payerGuardianId ? payerGuardianId === scope.selfId : !scope.separate);

/** Whose saved methods this login may use here. closed: none, in a family with two payers where they are neither. */
export const walletOf = (scope: PayerScope): { payerId?: string; closed: boolean } =>
  ({ ...(scope.ownCards && scope.guardianId ? { payerId: scope.guardianId } : {}), closed: scope.separate && !scope.guardianId });

/** Does one of two parents who each pay a part pay anything of this bill? Everybody else sees every bill of the family. */
export const paysSome = (scope: PayerScope, memberIds: string[], cents: number, on: string): boolean => !scope.separate || (ownCents(scope, memberIds, cents, on) ?? 0) > 0;

/** The parents who each pay a part of this family's bills now. Empty for everybody else. */
export async function separatePayers(db: Queryable, familyId: string): Promise<PayerScope[]> {
  const split = (await loadSplits(db, [familyId])).get(familyId);
  if (!split?.separate) return [];
  const ids = new Set(split.terms.filter(terms => !terms.endsOn || !terms.afterEnd).flatMap(terms => terms.payers).map(payer => payer.guardianId));
  return [...ids].map(guardianId => ({ familyId, separate: true, guardianId, selfId: guardianId, slot: null, split, ownCards: true }));
}

/** What this person pays of a student's price, for a bill on this day. Null: it is not theirs to see. */
export function ownCents(scope: PayerScope, memberIds: string[], cents: number | null, on: string): number | null {
  if (!scope.separate || cents == null) return cents;
  if (!scope.guardianId) return null;
  const answer = splitFor(scope.split!, memberIds, on);
  if (!answer) return scope.split!.otherBillsGuardianId === scope.guardianId ? cents : null;
  const slot = answer.state === 'on' ? answer.terms.payers.find(payer => payer.guardianId === scope.guardianId)?.slot : null;
  return slot ? shareCents(answer.terms, cents)[slot - 1] : null;
}

/** Is a card of this payer past its date? Never says anything about the other payer's. */
export const ownCardExpired = (scope: PayerScope, on = chicagoToday()): boolean =>
  (scope.split?.terms.flatMap(terms => terms.payers).find(payer => payer.guardianId === scope.guardianId)?.methods || [])
    .some(method => method.methodType === 'card' && cardIsExpired(method.expMonth, method.expYear, on));

/** Two payers share this family now. Staff screens ask before they use a card or write to somebody. */
export async function isSeparate(db: Queryable, familyId: string | null): Promise<boolean> {
  return !!familyId && (await db.query(
    `select true as two_payers from payment_splits where family_id = $1 and (ends_on is null or after_end is null) limit 1`, [familyId])).rows[0]?.two_payers === true;
}

/** SQL: ownCards() in split-terms.ts, for the family with this id. */
export const ownCardsSql = (family: string) => `exists (select 1 from payment_splits s where s.family_id = ${family} and (s.ends_on is null or s.after_end is null
        or exists (select 1 from payer_payment_methods o join payment_profiles pp on pp.id = o.payment_profile_id and pp.link_status = 'confirmed' where o.family_id = s.family_id)
        or (s.after_end = 'one_family_bill' and s.whole_bill_guardian_id is not null and not exists (
              select 1 from payment_splits n where n.family_id = s.family_id and (n.start_on, n.created_at) > (s.start_on, s.created_at) and (n.member_id is null or n.member_id = s.member_id)))))`;

/** Each saved method of this family is one parent's own. True for a split, and after it for as long as one of them has a method or pays the whole price. */
export async function ownsCards(db: Queryable, familyId: string | null): Promise<boolean> {
  return !!familyId && (await db.query(`select ${ownCardsSql('$1::uuid')} as own_cards`, [familyId])).rows[0]?.own_cards === true;
}

/** Before staff make or send a link that saves one card for the whole family. A card like that is nobody's here, and the page shows one parent's bill. */
export async function refuseFamilyCardLink(db: Queryable, familyId: string | null): Promise<void> {
  if (await isSeparate(db, familyId)) throw new CrmError(409, 'split_payments', 'Two people pay for this family. Send each one their own link under Split payments.');
  if (await ownsCards(db, familyId)) throw new CrmError(409, 'own_cards', 'Each saved card here belongs to one parent, so there is no family link. The parent who pays can add a card when they sign in. Or add it on the profile, then press Change who pays under Split payments.');
}

/** The people whose cards staff can add there: the payers of the family's splits, and who was chosen to pay after one. */
export async function cardOwners(db: Queryable, familyId: string | null): Promise<Array<{ guardianId: string; name: string }>> {
  if (!await ownsCards(db, familyId)) return [];
  return (await db.query(
    `select g.id::text as id, btrim(concat_ws(' ', g.first_name, g.last_name)) as name, min(p.slot) as slot
       from payment_splits s cross join lateral (select slot, guardian_id from payment_split_payers where split_id = s.id union all select 3, s.whole_bill_guardian_id) p join guardians g on g.id = p.guardian_id
      where s.family_id = $1 and exists (select 1 from guardian_families gf where gf.guardian_id = g.id and gf.family_id = s.family_id) group by g.id, 2 order by 3, 2`, [familyId])).rows
    .map(row => ({ guardianId: String(row.id), name: String(row.name || 'Parent') }));
}

/** The two payers of a family that has them, by name, for staff to pick from. Empty for every other family. */
export async function twoPayers(db: Queryable, familyId: string | null): Promise<Array<{ guardianId: string; name: string }>> {
  if (!familyId || !await isSeparate(db, familyId)) return [];
  return (await db.query(
    `select g.id::text as id, btrim(concat_ws(' ', g.first_name, g.last_name)) as name, min(p.slot) as slot
       from payment_splits s join payment_split_payers p on p.split_id = s.id join guardians g on g.id = p.guardian_id
      where s.family_id = $1 and (s.ends_on is null or s.after_end is null)
        and exists (select 1 from guardian_families gf where gf.guardian_id = g.id and gf.family_id = s.family_id)
      group by g.id, 2 order by 3, 2`, [familyId])).rows.map(row => ({ guardianId: String(row.id), name: String(row.name || 'Parent') }));
}

/** Said to staff when a money message has no payer to go to. */
export const chooseWho = () => new CrmError(409, 'choose_payer', 'This family has two payers. Choose which one this is for.');
/** Said by an older link of a family whose saved cards are one parent's each. It names nobody. */
export const LINK_ENDED = 'This link has ended. Please ask the school for a new one.';

/** Said to a parent of a separate family who is neither payer. */
export const askTheSchool = () => new CrmError(409, 'ask_front_desk', 'Please ask the front desk about payments on this account.');

/** The first bill date of a separate family's split, for "payments before then are not listed". */
export const splitSince = (scope: PayerScope): string | null => scope.split?.terms.map(terms => terms.startOn).sort()[0] ?? null;
