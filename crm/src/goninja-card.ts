/**
 * Which saved method pays something owed to a school, and on which card account.
 *
 * The owner's rule, Dec 26 2026: anyone at Go Ninja who also pays at LVLUP can be charged on the LVLUP
 * account. The family's own method at the Go Ninja account comes first. Only when none there can be used
 * is one saved at an LVLUP account looked at, and only of the same family. LVLUP never uses Go Ninja's.
 *
 * - Two LVLUP accounts: the one a person chose, then the school in the same town, then the one school
 *   where the family has an active student. Still not clear: nothing is charged and staff choose.
 * - Once a person chose a school, only that school is charged. When nothing saved there works any more, a person
 *   is asked again. The same town and the one school they go to are for families nobody chose for.
 * - At that account the family's default is charged, also when they changed it after a person chose. With no
 *   default that works there, and another method that does: the very one a person chose, or staff choose.
 * - A bill that was tried stays on the account it was tried on. A decline never moves it to another one.
 *   Only a card the family saves at Go Ninja, or a choice a person makes after the try, does that.
 * - A family with two payers is left out: each of its cards is one parent's own (loadCardRule).
 * - One switch, recurring_billing_config.goninja_uses_lvlup_card. Off: every school uses its own account only.
 *
 * Whether the bill is charged at all stays with the Go Ninja school: its switch, first day, pause, and
 * limit. The LVLUP account that carries it must also not be paused, be ready, have its own login, and have
 * room under its own daily limit. The charge counts in both limits. That is the stricter reading.
 *
 * Everything that charges or shows a method asks here. This file only reads.
 */
import { resolveReadGateway, type SubmitChargeEnv } from './authorize.ts';
import { MERCHANT_ROUTES } from './billing.ts';
import { CrmError } from './errors.ts';
import { chargesOnOwnLogin } from './own-login.ts';
import { ownCardsSql } from './payer-scope.ts';
import { schoolSender } from './school-senders.ts';
import { cardIsExpired, chosenDefault, linkDefaultSql, pickPaymentWithFallback, type Queryable } from './payment-link.ts';

export type MethodKind = 'card' | 'bank';

export type SavedProfile = {
  id: string; locationId: string; customerProfileId: string; paymentProfileId: string; methodType: MethodKind | null;
  brand: string | null; last4: string | null; expMonth: number | null; expYear: number | null; isDefault: boolean; shared: boolean; linkDefault: boolean;
};

/** Each Go Ninja account and the LVLUP account in the same town. */
const SAME_TOWN: Record<string, string> = { goninja_waunakee: 'waunakee', goninja_verona: 'verona' };
export const LVLUP_ACCOUNTS = ['waunakee', 'eastmad', 'verona', 'deforest'];

export const isGoNinjaAccount = (account: string): boolean => account in SAME_TOWN;

/** "LVLUP Waunakee", for an account id. */
export function accountName(account: string): string {
  const school = Object.keys(MERCHANT_ROUTES).find(id => MERCHANT_ROUTES[id] === account) || account;
  return schoolSender(school)?.name || account;
}

/** What staff and the family read: "Visa ending 1234, saved at LVLUP Waunakee". */
export const savedAtLabel = (label: string, account: string): string => `${label}, saved at ${accountName(account)}`;

/** "LVLUP Waunakee" when a payment of this school was charged there. Null for the school's own account. */
export function borrowedFrom(locationId: string, account: string | null | undefined): string | null {
  return account && MERCHANT_ROUTES[locationId] && account !== MERCHANT_ROUTES[locationId] && LVLUP_ACCOUNTS.includes(account) ? accountName(account) : null;
}

/** For staff who have to find a charge. Empty when it is in the school's own account. */
export function lookIn(locationId: string, account: string | null | undefined): string {
  const name = borrowedFrom(locationId, account);
  return name ? `It is in the Authorize.net account of ${name}.` : '';
}

/**
 * Only what the family's own payment methods list shows, at every account. A card known only from the
 * GymDesk import is never charged: nobody could see it or remove it here.
 */
export async function loadProfiles(db: Queryable, families: string[]): Promise<Map<string, SavedProfile[]>> {
  const rows = (await db.query(
    `select f.id::text as for_family, pp.id::text as id, pp.location_id, pp.customer_profile_id, pp.payment_profile_id, pp.method_type,
            pp.brand, pp.last4, pp.exp_month, pp.exp_year, pp.is_default, pp.family_id is distinct from f.id as shared,
            ${linkDefaultSql('f.id')} as link_default
       from unnest($1::uuid[]) as f(id)
       join payment_profiles pp on pp.link_status = 'confirmed' and pp.payment_profile_id is not null
        and (pp.family_id = f.id or exists (select 1 from payment_profile_links ppl
              where ppl.profile_id = pp.id and ppl.family_id = f.id and ppl.merchant_location_id = pp.location_id))
      order by pp.created_at desc, pp.id`,
    [families],
  )).rows;
  const text = (value: unknown) => (value == null ? null : String(value));
  const whole = (value: unknown) => (value == null ? null : Math.round(Number(value)) || 0);
  const out = new Map<string, SavedProfile[]>();
  for (const row of rows) {
    const family = String(row.for_family);
    out.set(family, [...(out.get(family) || []), {
      id: String(row.id),
      locationId: String(row.location_id),
      customerProfileId: String(row.customer_profile_id || ''),
      paymentProfileId: String(row.payment_profile_id || ''),
      methodType: row.method_type === 'bank' || row.method_type === 'card' ? row.method_type : null,
      brand: text(row.brand),
      last4: /^\d{4}$/.test(String(row.last4 ?? '')) ? String(row.last4) : null,
      expMonth: whole(row.exp_month),
      expYear: whole(row.exp_year),
      isDefault: row.is_default === true,
      shared: row.shared === true,
      linkDefault: row.link_default === true,
    }]);
  }
  return out;
}

const canCharge = (profile: SavedProfile, on: string): boolean =>
  !!profile.customerProfileId && !!profile.paymentProfileId && (profile.methodType === 'bank' || !cardIsExpired(profile.expMonth, profile.expYear, on));

/** The family's methods at LVLUP accounts that could be charged. */
export const usableAtLvlup = (profiles: SavedProfile[], on: string): SavedProfile[] => profiles.filter(profile => LVLUP_ACCOUNTS.includes(profile.locationId) && canCharge(profile, on));

/** Several methods could be charged and none of them is the one default. The owner's rule is to charge the default, so nothing is guessed. */
export function needsDefault(here: SavedProfile[], on: string): boolean {
  if (chosenDefault(here)) return false;
  return new Set(here.filter(profile => canCharge(profile, on)).map(profile => profile.paymentProfileId)).size > 1;
}

/** What the rule needs to know about these families. */
export type CardRule = {
  on: boolean;
  /** Keyed `family:account` of Go Ninja. `account` is the LVLUP one a person chose. */
  choices: Map<string, { profileId: string; account: string; at: string }>;
  /** LVLUP accounts where the family has an active student. */
  active: Map<string, Set<string>>;
  /** Families where each saved method belongs to one parent. The rule is never used for them: see loadCardRule. */
  own: Set<string>;
};

export const RULE_OFF: CardRule = { on: false, choices: new Map(), active: new Map(), own: new Set() };

export async function ruleIsOn(db: Queryable): Promise<boolean> {
  return (await db.query(`select goninja_uses_lvlup_card as on from recurring_billing_config where id = 1`)).rows[0]?.on === true;
}

/**
 * Where two parents pay, or paid, separately, each saved method belongs to one of them. A card at LVLUP is
 * then one parent's own, so Go Ninja never takes it by this rule, and no list names it to the other parent.
 * What each of them pays, and with which method, is said by split-terms.ts.
 */
export async function loadCardRule(db: Queryable, families: string[], on: boolean): Promise<CardRule> {
  if (!on || !families.length) return RULE_OFF;
  const choices = (await db.query(
    `select c.family_id::text as family_id, c.location_id, c.profile_id::text as profile_id, pp.location_id as account, c.chosen_at
       from goninja_card_choices c join payment_profiles pp on pp.id = c.profile_id where c.family_id = any($1::uuid[])`, [families],
  )).rows;
  const students = (await db.query(
    `select distinct family_id::text as family_id, location_id from members where family_id = any($1::uuid[]) and status::text = 'active' and location_id = any($2::text[])`,
    [families, LVLUP_ACCOUNTS],
  )).rows;
  const active = new Map<string, Set<string>>();
  for (const row of students) active.set(String(row.family_id), (active.get(String(row.family_id)) || new Set()).add(String(row.location_id)));
  return {
    on,
    choices: new Map(choices.map(row => [`${row.family_id}:${MERCHANT_ROUTES[String(row.location_id)]}`, { profileId: String(row.profile_id), account: String(row.account), at: new Date(row.chosen_at as string).toISOString() }])),
    active,
    own: new Set((await db.query(`select f.id::text as id from unnest($1::uuid[]) as f(id) where ${ownCardsSql('f.id')}`, [families])).rows.map(row => String(row.id))),
  };
}

/**
 * For a sale or a one-time charge of Go Ninja on an LVLUP account. The pause of Go Ninja itself is asked by
 * the caller, as for every other sale. Without that school's own login the money would go somewhere else.
 */
export async function assertCanCarry(db: Queryable, env: SubmitChargeEnv, account: string): Promise<void> {
  const row = (await db.query(`select billing_paused, environment::text as environment from merchant_accounts where location_id = $1`, [account])).rows[0];
  if (row?.billing_paused === true) throw new CrmError(409, 'lvlup_account_paused', `Payments are paused at ${accountName(account)}, where this payment method is saved. Nothing was charged.`);
  if (!row || row.environment !== resolveReadGateway(env).mode || !chargesOnOwnLogin(env, account)) {
    throw new CrmError(409, 'lvlup_account_not_ready', `The payment account of ${accountName(account)}, where this payment method is saved, is not ready. Nothing was charged.`);
  }
}

/** An earlier try of the same bill. */
export type Tried = { account: string; at: string | null };

export type PickedMethod = {
  profile: SavedProfile | null;
  type: MethodKind;
  /** The account to charge. */
  account: string;
  /** It is another school's account, so everybody has to be told. */
  borrowed: boolean;
  isDefault: boolean;
  /** Why there is none. */
  reason: 'no_saved_method' | 'card_expired' | 'no_default_method' | 'choose_lvlup_card';
  expired?: SavedProfile;
};

/** The method charged at one account, by the family's own default there. */
function pickAt(profiles: SavedProfile[], account: string, autopay: MethodKind | null, on: string): PickedMethod {
  const none = { profile: null, type: 'card' as const, account, borrowed: false, isDefault: false };
  const here = profiles.filter(profile => profile.locationId === account);
  if (needsDefault(here, on)) return { ...none, reason: 'no_default_method' };
  const picked = pickPaymentWithFallback(here, { merchantLocationId: account, autopayMethod: autopay, on });
  const profile = picked.profile;
  if (!profile || !profile.customerProfileId) {
    // The one that would have been charged, or the newest.
    const old = here.filter(row => row.methodType !== 'bank' && cardIsExpired(row.expMonth, row.expYear, on));
    return { ...none, reason: here.length ? 'card_expired' : 'no_saved_method', expired: old.find(row => row === chosenDefault(here)) || old[0] };
  }
  return { profile, type: picked.method === 'bank' ? 'bank' : 'card', account, borrowed: false, isDefault: chosenDefault(here) === profile, reason: 'no_saved_method' };
}

/**
 * The method that pays a bill of `account` for this family on `on`, or why there is none.
 * `profiles` are all of the family's own, at every account.
 */
export function pickFamilyMethod(profiles: SavedProfile[], ask: {
  familyId: string | null; account: string; on: string; autopay: MethodKind | null; rule: CardRule; tried?: Tried | null;
}): PickedMethod {
  const { account, autopay, on, rule, tried } = ask;
  const own = pickAt(profiles, account, autopay, on);
  if (own.profile || !rule.on || !ask.familyId || rule.own.has(ask.familyId) || !isGoNinjaAccount(account)) return own;
  // One of their own could be charged, once somebody says which or makes it the default.
  if (profiles.some(profile => profile.locationId === account && canCharge(profile, on))) return own;
  const usable = usableAtLvlup(profiles, on);
  const at = (carrier: string, wanted?: string): PickedMethod => {
    const picked = pickAt(profiles, carrier, autopay || 'card', on);
    if (picked.profile) return { ...picked, borrowed: true };
    const said = usable.find(profile => profile.id === wanted && profile.locationId === carrier);
    if (said) return { profile: said, type: said.methodType === 'bank' ? 'bank' : 'card', account: carrier, borrowed: true, isDefault: false, reason: 'no_saved_method' };
    return { ...own, reason: 'choose_lvlup_card' };
  };
  // Every school with a method that works. Where the default has expired a person has to say which other one: no other school is charged in its place.
  const accounts = [...new Set(usable.map(profile => profile.locationId))];
  const choice = rule.choices.get(`${ask.familyId}:${account}`);
  if (!accounts.length) return own;
  if (choice && (!tried || tried.account === choice.account || (!!tried.at && choice.at > tried.at))) {
    // The one they chose expired or was removed. Nobody said another school may be charged.
    return accounts.includes(choice.account) ? at(choice.account, choice.profileId) : { ...own, reason: 'choose_lvlup_card' };
  }
  if (tried) return accounts.includes(tried.account) ? at(tried.account) : { ...own, reason: 'choose_lvlup_card' };
  if (accounts.length === 1) return at(accounts[0]);
  if (accounts.includes(SAME_TOWN[account])) return at(SAME_TOWN[account]);
  const attends = accounts.filter(carrier => rule.active.get(ask.familyId!)?.has(carrier));
  return attends.length === 1 ? at(attends[0]) : { ...own, reason: 'choose_lvlup_card' };
}

/**
 * For a sale, a list, or the family's page: the LVLUP method Go Ninja would use now. `choose` means there
 * are some and a person has to say which. Null for every school and family the rule does not touch.
 */
export async function borrowedMethod(db: Queryable, familyId: string | null, account: string, on: string): Promise<PickedMethod | 'choose' | null> {
  if (!familyId || !isGoNinjaAccount(account) || !(await ruleIsOn(db))) return null;
  const profiles = (await loadProfiles(db, [familyId])).get(familyId) || [];
  const picked = pickFamilyMethod(profiles, { familyId, account, on, autopay: null, rule: await loadCardRule(db, [familyId], true) });
  return picked.borrowed ? picked : picked.reason === 'choose_lvlup_card' ? 'choose' : null;
}

/** What a person can choose from: at each LVLUP school the family's default, or every method that works where there is none. */
export function lvlupChoices(profiles: SavedProfile[], on: string): SavedProfile[] {
  const usable = usableAtLvlup(profiles, on);
  return [...new Set(usable.map(profile => profile.locationId))].flatMap(account => {
    const { profile } = pickAt(profiles, account, 'card', on);
    return profile ? [profile] : usable.filter(row => row.locationId === account);
  });
}

/** `family:school` of Go Ninja. covered: an LVLUP method pays there. choose: there are some, and a person has to say which. */
export type LvlupCover = { covered: string[]; choose: string[] };

/** For lists about cards: the same answer the billing run gives, for every family. Empty while the rule is off. */
export async function lvlupCover(db: Queryable, on: string): Promise<LvlupCover> {
  const out: LvlupCover = { covered: [], choose: [] };
  if (!(await ruleIsOn(db))) return out;
  const families = (await db.query(
    `select f.id::text as id from families f
      where (exists (select 1 from members m where m.family_id = f.id and m.location_id like 'goninja%') or exists (select 1 from memberships ms where ms.family_id = f.id and ms.location_id like 'goninja%'))
        and exists (select 1 from payment_profiles pp where pp.location_id = any($1::text[]) and pp.link_status = 'confirmed'
                     and (pp.family_id = f.id or exists (select 1 from payment_profile_links l where l.profile_id = pp.id and l.family_id = f.id)))`,
    [LVLUP_ACCOUNTS],
  )).rows.map(row => String(row.id));
  if (!families.length) return out;
  const profiles = await loadProfiles(db, families);
  const rule = await loadCardRule(db, families, true);
  for (const familyId of families) {
    for (const [school, account] of Object.entries(MERCHANT_ROUTES)) {
      if (!isGoNinjaAccount(account)) continue;
      const picked = pickFamilyMethod(profiles.get(familyId) || [], { familyId, account, on, autopay: null, rule });
      if (picked.borrowed) out.covered.push(`${familyId}:${school}`);
      else if (picked.reason === 'choose_lvlup_card') out.choose.push(`${familyId}:${school}`);
    }
  }
  return out;
}

/** SQL: this family at this school is one of `keys`. The keys are ids from our own tables. */
export const coverSql = (school: string, family: string, keys: string[]): string =>
  (keys.length ? `coalesce(${family}::text || ':' || ${school} in (${keys.map(key => `'${key.replace(/[^\w:-]/g, '')}'`).join(', ')}), false)` : 'false');
