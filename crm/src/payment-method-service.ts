/**
 * Saved payment methods: list, default, edit, remove. Staff and families use the same rules.
 *
 * - Removing keeps the row as link_status 'removed'. No charge path reads it, and an import
 *   cannot bring it back. Only saving the card again does.
 * - A card can be shared by several families. Only the family that owns it can change or
 *   remove it for everyone. Any other family only stops using it.
 * - One default per family and school, read everywhere through chosenDefault.
 * - The stored card is deleted at Authorize.net only when the school's delete_removed_cards
 *   switch is on, because GymDesk drafts the same stored cards until billing moves over.
 *
 * Nothing here charges.
 */
import { deletePaymentProfile, updateCardProfile, type BillTo } from './authorize-profiles.ts';
import type { SubmitChargeDeps } from './authorize.ts';
import { savedMethodLabel } from './pos-method.ts';
import { MERCHANT_ROUTES, merchantAccountFor } from './billing.ts';
import { nextRun, schoolsCharging, schoolsTakenOver } from './billing-next-run.ts';
import { planBillingRun, type PlanLine, type PlanReason } from './billing-plan.ts';
import { chicagoToday } from './dates.ts';
import { stillInTimeSql } from './split-time.ts';
import { resendSender } from './email-resend.ts';
import { CrmError } from './errors.ts';
import { inPlainWords } from './gateway-words.ts';
import { isSuppressed } from './message-suppressions.ts';
import { dbOutboundLog } from './outbound-log.ts';
import { deliverOutbound, recipientKey, type OutboundDeps, type OutboundEnv } from './outbound.ts';
import { schoolName } from './payment-followup.ts';
import { isGoNinjaAccount, loadCardRule, loadProfiles, LVLUP_ACCOUNTS, pickFamilyMethod, ruleIsOn, savedAtLabel } from './goninja-card.ts';
import { cardIsExpired, chosenDefault, clearFamilyDefault, linkDefaultSql, type Queryable } from './payment-link.ts';
import { ownsCards } from './payer-scope.ts';
import { rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import type { VaultEnv } from './staff-payment-vault.ts';

export type WalletEnv = VaultEnv & OutboundEnv & { RESEND_API_KEY?: string };
export type WalletDeps = { gateway?: SubmitChargeDeps; outbound?: OutboundDeps };

/** Who is acting, and for which family at which school. */
export type WalletActor = {
  familyId: string; schoolId: string; email: string; by: 'staff' | 'family';
  /** One of two payers: their own methods only, for their own share. */
  payerId?: string;
};

export type FamilyMethod = {
  id: string;
  customerProfileId: string;
  paymentProfileId: string;
  methodType: 'card' | 'bank';
  brand: string | null;
  last4: string | null;
  label: string;
  expMonth: number | null;
  expYear: number | null;
  expired: boolean;
  /** Chosen, or one of several marks when nobody has chosen (see chosenDefault). */
  isDefault: boolean;
  /** Owned by another family. */
  shared: boolean;
  /** How many other families can use this method. */
  otherFamilies: number;
  createdAt: unknown;
};

export function merchantOf(schoolId: string): string {
  try { return merchantAccountFor(schoolId).merchantLocationId; }
  catch { throw new CrmError(400, 'bad_location', 'No merchant account for that school.'); }
}

/** The usable methods of one family at one school. The default comes first. A method that belongs to one parent is not the family's: see payerMethods. */
export async function familyMethods(db: Queryable, familyId: string, schoolId: string, on = chicagoToday()): Promise<FamilyMethod[]> {
  const rows = (await db.query(
    `select pp.id, pp.customer_profile_id, pp.payment_profile_id, pp.method_type, pp.brand, pp.last4,
            pp.exp_month, pp.exp_year, pp.is_default, pp.created_at,
            pp.family_id is distinct from $1::uuid as shared,
            ${linkDefaultSql('$1::uuid')} as link_default,
            (select count(distinct f.family_id)::int
               from (select pp.family_id union select ppl.family_id from payment_profile_links ppl where ppl.profile_id = pp.id) f
              where f.family_id is distinct from $1::uuid) as other_families
       from payment_profiles pp
      where pp.location_id = $2
        and pp.link_status = 'confirmed'
        and (pp.family_id = $1::uuid
          or exists (select 1 from payment_profile_links ppl
                      where ppl.profile_id = pp.id and ppl.family_id = $1::uuid
                        and ppl.merchant_location_id = pp.location_id))
        and not exists (select 1 from payer_payment_methods o where o.payment_profile_id = pp.id and o.family_id = $1::uuid
                          and exists (select 1 from payment_splits s where s.family_id = o.family_id))
      order by pp.created_at desc, pp.id`,
    [familyId, merchantOf(schoolId)],
  )).rows;
  const marks = rows.map(row => ({
    row,
    isDefault: row.is_default === true,
    shared: row.shared === true,
    linkDefault: row.link_default === true,
  }));
  const chosen = chosenDefault(marks);
  const ownMark = marks.some(mark => mark.isDefault && !mark.shared);
  const methods = marks.map((mark): FamilyMethod => {
    const row = mark.row;
    const methodType = row.method_type === 'bank' ? 'bank' : 'card';
    const last4 = /^\d{4}$/.test(String(row.last4 ?? '')) ? String(row.last4) : null;
    const brand = row.brand ? String(row.brand) : null;
    const expMonth = row.exp_month == null ? null : Number(row.exp_month);
    const expYear = row.exp_year == null ? null : Number(row.exp_year);
    return {
      id: String(row.id),
      customerProfileId: String(row.customer_profile_id),
      paymentProfileId: String(row.payment_profile_id),
      methodType, brand, last4,
      label: savedMethodLabel(brand, last4, methodType),
      expMonth, expYear,
      expired: methodType === 'card' && cardIsExpired(expMonth, expYear, on),
      isDefault: chosen ? chosen === mark : mark.isDefault && !(mark.shared && ownMark),
      shared: mark.shared,
      otherFamilies: Number(row.other_families) || 0,
      createdAt: row.created_at,
    };
  });
  return [...methods.filter(m => m.isDefault), ...methods.filter(m => !m.isDefault)];
}

/** One payer's own methods at one school, where two payers share a family. Their default is the mark on their own row. */
export async function payerMethods(db: Queryable, familyId: string, guardianId: string, schoolId: string, on = chicagoToday()): Promise<FamilyMethod[]> {
  const rows = (await db.query(
    `select pp.id, pp.customer_profile_id, pp.payment_profile_id, pp.method_type, pp.brand, pp.last4, pp.exp_month, pp.exp_year, o.is_default, pp.created_at,
            (select count(distinct f.family_id)::int
               from (select pp.family_id union select ppl.family_id from payment_profile_links ppl where ppl.profile_id = pp.id) f
              where f.family_id <> $1::uuid) as other_families
       from payer_payment_methods o join payment_profiles pp on pp.id = o.payment_profile_id
      where o.family_id = $1 and o.guardian_id = $2 and pp.location_id = $3 and pp.link_status = 'confirmed'
      order by o.is_default desc, pp.created_at desc, pp.id`,
    [familyId, guardianId, merchantOf(schoolId)],
  )).rows;
  return rows.map((row): FamilyMethod => {
    const methodType = row.method_type === 'bank' ? 'bank' : 'card';
    const last4 = /^\d{4}$/.test(String(row.last4 ?? '')) ? String(row.last4) : null;
    const brand = row.brand ? String(row.brand) : null;
    const expMonth = row.exp_month == null ? null : Number(row.exp_month);
    const expYear = row.exp_year == null ? null : Number(row.exp_year);
    return {
      id: String(row.id), customerProfileId: String(row.customer_profile_id), paymentProfileId: String(row.payment_profile_id), methodType, brand, last4,
      label: savedMethodLabel(brand, last4, methodType), expMonth, expYear, expired: methodType === 'card' && cardIsExpired(expMonth, expYear, on),
      isDefault: row.is_default === true, shared: false, otherFamilies: Number(row.other_families) || 0, createdAt: row.created_at,
    };
  });
}

/** Every method of the family's payers, with whose it is. For staff only. */
export async function ownedMethods(db: Queryable, familyId: string, schoolId: string): Promise<Array<FamilyMethod & { owner: { guardianId: string; name: string } }>> {
  const owners = (await db.query(
    `select distinct o.guardian_id::text as owner_id, btrim(concat_ws(' ', g.first_name, g.last_name)) as owner_name
       from payer_payment_methods o join guardians g on g.id = o.guardian_id where o.family_id = $1 order by 2, 1`, [familyId])).rows.filter(row => row.owner_id);
  const out = [];
  for (const row of owners) {
    const owner = { guardianId: String(row.owner_id), name: String(row.owner_name || '') };
    out.push(...(await payerMethods(db, familyId, owner.guardianId, schoolId)).map(method => ({ ...method, owner })));
  }
  return out;
}

/** The methods this person may use: a payer's own, or the family's. */
export const methodsFor = (db: Queryable, who: Pick<WalletActor, 'familyId' | 'schoolId' | 'payerId'>): Promise<FamilyMethod[]> =>
  who.payerId ? payerMethods(db, who.familyId, who.payerId, who.schoolId) : familyMethods(db, who.familyId, who.schoolId);

/** Is this payer charged for their share by itself, so that they need a method? */
async function payerNeedsMethod(db: Queryable, familyId: string, payerId: string): Promise<boolean> {
  return !!(await db.query(
    `select 1 from payment_splits s join payment_split_payers p on p.split_id = s.id where s.family_id = $1 and p.guardian_id = $2
        and ((s.ends_on is null and not p.pays_by_hand) or (s.after_end = 'one_family_bill' and s.whole_bill_guardian_id = $2)) limit 1`,
    [familyId, payerId],
  )).rowCount;
}

/** Does this family have tuition at this school that is paid from a saved method? */
export async function hasAutopay(db: Queryable, familyId: string, schoolId: string): Promise<boolean> {
  return !!(await db.query(
    `select 1 from memberships ms
      where ms.family_id = $1 and ms.location_id = $2
        and not ms.manual_payment
        and ms.status::text in ('trial', 'active', 'hold', 'pending_cancel', 'past_due')
        and (ms.ends_on is null or ms.ends_on >= $3::date)
        and (ms.next_bill_on is not null or ms.autopay_method is not null
          or exists (select 1 from imported_billing_schedules s
                      where s.schedule_status in ('active', 'paused')
                        and (s.membership_id = ms.id
                          or (s.membership_id is null and s.location_id = ms.location_id and s.gymdesk_member_id = ms.gymdesk_member_id))))
      limit 1`,
    [familyId, schoolId, chicagoToday()],
  )).rowCount;
}

/**
 * The Go Ninja schools that charge this LVLUP method for this family now, and what each would charge
 * without it. Empty while the owner's rule is off (goninja-card.ts).
 */
export async function usedAtNinja(db: Queryable, familyId: string, profileId: string, on = chicagoToday()): Promise<Array<{ schoolId: string; name: string; next: string | null }>> {
  if (!(await ruleIsOn(db))) return [];
  const profiles = (await loadProfiles(db, [familyId])).get(familyId) || [];
  if (!profiles.some(profile => profile.id === profileId && LVLUP_ACCOUNTS.includes(profile.locationId))) return [];
  const rule = await loadCardRule(db, [familyId], true);
  const out = [];
  for (const [schoolId, account] of Object.entries(MERCHANT_ROUTES)) {
    if (!isGoNinjaAccount(account) || !(await hasAutopay(db, familyId, schoolId))) continue;
    const pick = (from: typeof profiles) => pickFamilyMethod(from, { familyId, account, on, autopay: null, rule });
    if (pick(profiles).profile?.id !== profileId) continue;
    const next = pick(profiles.filter(profile => profile.id !== profileId));
    out.push({ schoolId, name: schoolName(schoolId), next: next.profile && savedAtLabel(savedMethodLabel(next.profile.brand, next.profile.last4, next.type), next.account) });
  }
  return out;
}

/** True once the CRM itself drafts this school's tuition. Until then GymDesk does. */
export async function crmDraftsTuition(db: Queryable, env: VaultEnv, schoolId: string): Promise<boolean> {
  return (await schoolsCharging(db, env, new Date()))(schoolId);
}

/**
 * The next tuition payment the morning run will take from this family at this school, and
 * the method it will use. It asks the run's own plan, so holds, skipped or moved payments,
 * one-time prices, credits, and payments already made count. Null when nothing is sure to be charged.
 * With `payerId`, only what that payer is charged for their share.
 */
export async function nextDraft(db: Queryable, familyId: string, schoolId: string, payerId?: string): Promise<{
  profileId: string; nextOn: string; amountCents: number;
  /** Credit already taken off amountCents. */
  creditCents?: number;
  /** A payment before that one which a credit covers whole, so nothing is charged for it. */
  coveredOn?: string;
} | null> {
  let coveredOn: string | undefined;
  return lookAhead(db, familyId, schoolId, (lines, on) => {
    const charged = lines.filter(line => (line.action === 'charge' || (!!payerId && line.action === 'share')) && !line.blockedBy && line.method && (!payerId || (line.share || line.payer)?.guardianId === payerId));
    // A payer pays their shares, and the whole bills that are theirs.
    const mine = !payerId ? [] : lines.flatMap(line => (line.kind === 'due' && line.action === 'split' && !line.blockedBy ? line.split!.shares : [])).filter(share => share.guardianId === payerId && share.method);
    if (charged.length || mine.length) {
      const creditCents = charged.reduce((sum, line) => sum + line.creditCents, 0);
      return {
        profileId: (charged[0] || mine[0]).method!.profileId, nextOn: on, amountCents: [...charged, ...mine].reduce((sum, line) => sum + line.totalCents, 0),
        ...(creditCents ? { creditCents } : {}), ...(coveredOn ? { coveredOn } : {}),
      };
    }
    if (lines.some(line => line.reason === 'account_credit')) coveredOn ??= on;
    return null;
  });
}

/** A payment may be for this bill already, theirs or the other payer's. Staff look at it before anything is charged. */
export const PAID_ALREADY = new Set<PlanReason>(['partial_payment', 'payment_month_unclear', 'paid_ahead', 'other_payer_paid_whole', 'gymdesk_unclear', 'other_school_payment']);

/**
 * The next day this payer is charged for one bill, by the same plan as nextDraft. `checking`: a
 * payment of theirs has to be looked at by staff first, so no day can be promised.
 * `openOn`: the day of a bill that is open already and still waits for this payer's share.
 */
export async function nextForPayer(db: Queryable, familyId: string, schoolId: string, scheduleId: string, payerId: string, openOn?: string): Promise<{ on: string | null; checking: boolean }> {
  return await lookAhead(db, familyId, schoolId, (lines, on) => {
    if (openOn) {
      const share = lines.find(row => row.kind === 'share' && row.scheduleId === scheduleId && row.dueOn === openOn && row.share?.guardianId === payerId);
      if (share?.reason && PAID_ALREADY.has(share.reason)) return { on: null, checking: true };
      return share?.action === 'share' && !share.blockedBy && share.method ? { on, checking: false } : null;
    }
    const line = lines.find(row => row.kind === 'due' && row.scheduleId === scheduleId);
    if (!line || line.blockedBy) return null;
    const share = line.split?.shares.find(row => row.guardianId === payerId);
    if (line.split && !share) return null;
    const reason = line.reason || share?.reason;
    if (reason && PAID_ALREADY.has(reason)) return { on: null, checking: true };
    const goes = line.split ? line.action === 'split' && !!share!.method : line.action === 'charge' && !!line.method && line.payer?.guardianId === payerId;
    return goes ? { on, checking: false } : null;
  }) || { on: null, checking: false };
}

/** Asks the plan about one day after another, until `answer` has one. */
async function lookAhead<T>(db: Queryable, familyId: string, schoolId: string, answer: (lines: PlanLine[], on: string) => T | null): Promise<T | null> {
  const schedules = (await db.query(
    `select s.id::text as id, coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text as due_on
       from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
      where ms.family_id = $1 and s.location_id = $2 and s.schedule_status = 'active' and coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on) is not null
      order by 2`,
    [familyId, schoolId],
  )).rows;
  if (!schedules.length) return null;
  // A declined payment is tried again on its own day, often before the next regular one.
  const retries = (await db.query(
    `select distinct retry_on::text as retry_on from recurring_billing_items
      where schedule_id = any($1::uuid[]) and status in ('declined', 'error') and not needs_staff and retry_on is not null
      union select x.retry_on::text from recurring_billing_shares x join recurring_billing_items i on i.id = x.item_id
      where i.schedule_id = any($1::uuid[]) and x.status in ('declined', 'error') and not x.needs_staff and x.retry_on is not null
      -- A payer who agreed after the bill date, in the time staff gave: the next run takes it.
      union select i.bill_date::text from recurring_billing_shares x join recurring_billing_items i on i.id = x.item_id
      where i.schedule_id = any($1::uuid[]) and i.status = 'split' and ${stillInTimeSql('$2::date')} order by 1`,
    [schedules.map(row => row.id), chicagoToday()],
  )).rows.map(row => String(row.retry_on));
  const days = [...retries, ...schedules.map(row => String(row.due_on))].sort();
  const run = nextRun(new Date()).on;
  let on = [run, days[0]].sort()[1];
  // One look per day on which something could be charged. A skipped payment leads to the one after it.
  for (let look = 0; look < 12; look += 1) {
    const { lines } = await planBillingRun(db, { on, locationIds: [schoolId], scheduleIds: schedules.map(row => String(row.id)) });
    const found = answer(lines, on);
    if (found) return found;
    const later = [...lines.flatMap(line => [line.until, line.moveTo]), ...days].filter((day): day is string => !!day && day > on).sort()[0];
    if (!later) return null;
    on = later;
  }
  return null;
}

/**
 * One change at a time per family, so two taps cannot each remove "not the last" card.
 * Every family using the card is locked, in one order, because removing it changes them all.
 */
async function lockForChange(tx: Sql, familyId: string, profileId: string): Promise<void> {
  await tx.query(
    `select 1 from families
      where id = $1
         or id in (select family_id from payment_profiles where id = $2
                   union select family_id from payment_profile_links where profile_id = $2)
      order by id for no key update`,
    [familyId, profileId],
  );
  await tx.query(`select 1 from payment_profiles where id = $1 for update`, [profileId]);
}

const notFound = () => new CrmError(404, 'not_found', 'No such payment method.');

async function audit(db: Queryable, who: WalletActor, action: string, method: Pick<FamilyMethod, 'id' | 'label'>, detail: Record<string, unknown> = {}): Promise<string> {
  const row = (await db.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
     values ($1, $2, 'payment_profile', $3, $4, $5::jsonb) returning id`,
    [who.email, action, method.id, who.schoolId, JSON.stringify({ by: who.by, familyId: who.familyId, method: method.label, ...detail })],
  )).rows[0];
  return String(row.id);
}

async function markDefault(tx: Sql, who: WalletActor, method: FamilyMethod): Promise<void> {
  const merchantLocationId = merchantOf(who.schoolId);
  if (who.payerId) {
    // Only for this payer's share. The other bills of the family keep the card they use.
    const mine = await tx.query(
      `update payer_payment_methods o set is_default = o.payment_profile_id = $3 from payment_profiles pp
        where pp.id = o.payment_profile_id and pp.location_id = $4 and o.family_id = $1 and o.guardian_id = $2 returning o.payment_profile_id = $3 as chosen`,
      [who.familyId, who.payerId, method.id, merchantLocationId],
    );
    if (!mine.rows.some(row => row.chosen === true)) throw notFound();
    return;
  }
  await clearFamilyDefault(tx, who.familyId, merchantLocationId);
  const marked = method.shared
    ? await tx.query(
      `update payment_profile_links set is_default = true where profile_id = $1 and family_id = $2 and merchant_location_id = $3`,
      [method.id, who.familyId, merchantLocationId],
    )
    : await tx.query(`update payment_profiles set is_default = true where id = $1 and link_status = 'confirmed'`, [method.id]);
  if (!marked.rowCount) throw notFound();
}

/**
 * Whether a method being added becomes the default. `wanted` is null when nobody said.
 * An expired default blocks every other method, so adding a card has to fix that or say so.
 */
export function defaultForNew(methods: FamilyMethod[], wanted: boolean | null): { setAsDefault: boolean; message: string | null } {
  if (wanted || !methods.length) return { setAsDefault: true, message: null };
  const marked = methods.filter(m => m.isDefault);
  const defaultExpired = marked.length === 1 && marked[0].expired;
  if (methods.every(m => m.expired) || (defaultExpired && wanted == null)) {
    return { setAsDefault: true, message: 'The card on file had expired, so this one is the default now.' };
  }
  return { setAsDefault: false, message: defaultExpired ? 'The default card has expired, so it cannot be charged. Make another one the default.' : null };
}

export async function setDefaultMethod(pool: SqlPool, who: WalletActor, profileId: string): Promise<FamilyMethod> {
  return withTx(pool, async tx => {
    await lockForChange(tx, who.familyId, profileId);
    const method = (await methodsFor(tx, who)).find(m => m.id === profileId);
    if (!method) throw notFound();
    if (method.expired) throw new CrmError(409, 'card_expired', 'That card has expired. Change its expiry date first, or choose another one.');
    await markDefault(tx, who, method);
    await audit(tx, who, 'payment_method_default', method);
    return method;
  }).catch(rethrowDb);
}

export type RemovalChoice = { id: string; label: string };
export type RemovalResult =
  | { removed: true; method: FamilyMethod; next: FamilyMethod | null; stillWith: number }
  | {
    removed: false;
    code: 'autopay_needs_method' | 'choose_replacement' | 'shared_with_others' | 'used_by_your_family' | 'confirm';
    message: string;
    /** Plain sentences for staff to read before confirming. */
    warnings: string[];
    choices: RemovalChoice[];
  };

type OtherFamily = {
  familyId: string;
  /** Student names, for staff only. */
  name: string;
  /** What removing the card does to their tuition, or null when nothing. */
  warning: string | null;
  /** Go Ninja charges it for them too. */
  ninja: string[];
  /** Their new default, when the card was theirs and one usable method is left. */
  next: FamilyMethod | null;
};

const ninjaWarning = (use: { name: string; next: string | null }, who: string) => `${use.name} also charges it for ${who}. ${use.next
  ? `It will use ${use.next} instead.` : 'Payments there cannot be charged until another payment method is added or chosen.'}`;

/** Every other family that loses this card when its owner's is removed. */
async function otherFamilies(db: Queryable, profileId: string, familyId: string, schoolId: string): Promise<OtherFamily[]> {
  const rows = (await db.query(
    `select f.family_id::text as family_id,
            coalesce((select string_agg(m.first_name || ' ' || m.last_name, ', ' order by m.first_name) from members m where m.family_id = f.family_id), 'another family') as name
       from (select pp.family_id from payment_profiles pp where pp.id = $1
             union select ppl.family_id from payment_profile_links ppl where ppl.profile_id = $1) f
      where f.family_id <> $2::uuid
      order by 2`,
    [profileId, familyId],
  )).rows;
  const out: OtherFamily[] = [];
  for (const row of rows) {
    const theirs = String(row.family_id), name = String(row.name);
    const methods = await familyMethods(db, theirs, schoolId);
    const marked = methods.filter(m => m.isDefault);
    const chosen = marked.length === 1 ? marked[0] : null;
    const left = methods.filter(m => m.id !== profileId && !m.expired);
    const affected = !chosen || chosen.id === profileId;
    const next = affected && left.length === 1 ? left[0] : null;
    let warning: string | null = null;
    if (await hasAutopay(db, theirs, schoolId)) {
      if (!left.length) warning = `That leaves no payment method for tuition for ${name}. Add another one on their profile.`;
      else if (next) warning = `Tuition for ${name} will use ${next.label} instead.`;
      else if (affected) warning = `Tuition for ${name} ${chosen ? 'uses' : 'may use'} it. Choose another default on their profile.`;
    }
    out.push({ familyId: theirs, name, warning, ninja: (await usedAtNinja(db, theirs, profileId)).map(use => ninjaWarning(use, name)), next });
  }
  return out;
}

/**
 * Take a method off file for this family. `confirm` is the staff person's answer to the
 * warnings; without it nothing changes. A family never gets past a refusal, and never
 * learns which other family uses the card.
 */
export async function removeMethod(pool: SqlPool, env: WalletEnv, who: WalletActor, input: {
  profileId: string;
  replacementId?: string | null;
  confirm?: boolean;
  /** The guardian's other families. They are named instead of refused as strangers. */
  ownFamilyIds?: string[];
  /** Only say what would happen. */
  dryRun?: boolean;
}, deps: WalletDeps = {}): Promise<RemovalResult> {
  const result = await withTx(pool, async (tx): Promise<RemovalResult & { auditId?: string }> => {
    await lockForChange(tx, who.familyId, input.profileId);
    const methods = await methodsFor(tx, who);
    const method = methods.find(m => m.id === input.profileId);
    if (!method) throw notFound();
    const usable = methods.filter(m => m !== method && !m.expired);
    let next: FamilyMethod | null = null;
    if (input.replacementId) {
      next = usable.find(m => m.id === input.replacementId) || null;
      if (!next) throw new CrmError(400, 'bad_replacement', 'Choose another saved payment method that has not expired.');
    } else {
      const kept = method.isDefault ? [] : usable.filter(m => m.isDefault);
      next = kept.length === 1 ? kept[0] : usable.length === 1 ? usable[0] : null;
    }

    const refuse = (code: Exclude<RemovalResult, { removed: true }>['code'], message: string, warnings: string[] = []): RemovalResult =>
      ({ removed: false, code, message, warnings, choices: usable.map(m => ({ id: m.id, label: m.label })) });
    const autopay = who.payerId ? await payerNeedsMethod(tx, who.familyId, who.payerId) : await hasAutopay(tx, who.familyId, who.schoolId);
    const others = method.shared ? [] : await otherFamilies(tx, method.id, who.familyId, who.schoolId);
    const school = schoolName(who.schoolId);
    const ninja = await usedAtNinja(tx, who.familyId, method.id);

    if (who.by === 'family') {
      const strangers = others.filter(o => !(input.ownFamilyIds || []).includes(o.familyId));
      if (strangers.length) return refuse('shared_with_others', 'Another family also uses this payment method. Please call the front desk to remove it.');
      if (others.length) return refuse('used_by_your_family', 'This payment method is also used for your other children. Remove it there first.');
      const stuck = ninja.find(use => !use.next);
      if (stuck && !usable.length) return refuse('autopay_needs_method', `${stuck.name} also charges this. Add another payment method first, at ${stuck.name} or at ${school}.`);
      if (autopay && !usable.length) {
        return refuse('autopay_needs_method', await crmDraftsTuition(tx, env, who.schoolId)
          ? `Tuition at ${school} is paid from this. Add another payment method first.`
          : `This is your only saved payment method for ${school}. Add another one first, or call the front desk.`);
      }
    }
    const mustChoose = autopay && usable.length > 0 && !next;
    if (who.by === 'staff' && !input.confirm) {
      const warnings: string[] = [];
      if (method.shared) warnings.push('This belongs to another family. It is only taken off this family. The other family keeps it.');
      if (others.length) warnings.push(`It is also used by ${others.map(o => o.name).join('; ')}. They lose it too.`);
      for (const other of others) warnings.push(...[other.warning, ...other.ninja].filter((line): line is string => !!line));
      warnings.push(...ninja.map(use => ninjaWarning(use, 'this family')));
      if (autopay && !usable.length) warnings.push('It is the only payment method for this family’s tuition. Tuition cannot be charged until another one is added.');
      if (autopay && next && !next.isDefault) warnings.push(`Tuition will use ${next.label} instead.`);
      if (!await crmDraftsTuition(tx, env, who.schoolId) && !(await schoolsTakenOver(tx))(who.schoolId)) warnings.push('GymDesk still drafts tuition and may still charge it. Remove it in GymDesk too.');
      return refuse(mustChoose ? 'choose_replacement' : 'confirm', `Remove ${method.label}?`, warnings);
    }
    if (mustChoose) return refuse('choose_replacement', 'Choose which payment method to use for tuition instead.');
    if (input.dryRun) return { removed: true, method, next, stillWith: 0 };

    const merchantLocationId = merchantOf(who.schoolId);
    const families = [who.familyId, ...others.map(o => o.familyId)];
    if (next && (input.replacementId || method.isDefault || usable.length === 1)) await markDefault(tx, who, next);
    for (const other of others) {
      if (!other.next) continue;
      const them = { ...who, familyId: other.familyId };
      await markDefault(tx, them, other.next);
      await audit(tx, them, 'payment_method_default', other.next, { sharedCardRemoved: method.label });
    }
    if (method.shared) {
      await tx.query(
        `delete from payment_profile_links where profile_id = $1 and family_id = $2 and merchant_location_id = $3`,
        [method.id, who.familyId, merchantLocationId],
      );
    } else {
      await tx.query(
        `update payment_profiles
            set link_status = 'removed', is_default = false, removed_at = now(), removed_by = $2, gateway_removed_at = null
          where id = $1`,
        [method.id, who.email],
      );
      await tx.query(`delete from payment_profile_links where profile_id = $1`, [method.id]);
      await tx.query(`delete from payer_payment_methods where payment_profile_id = $1`, [method.id]);
    }
    for (const affected of [{ familyId: who.familyId, next }, ...others]) {
      await tx.query(
        `update memberships set payment_profile_id = $3 where payment_profile_id = $1 and family_id = $2`,
        // A payer's own card never becomes the card of a whole bill.
        [method.id, affected.familyId, who.payerId ? null : affected.next?.id ?? null],
      );
    }
    await tx.query(
      `insert into payment_method_removals (family_id, merchant_location_id, customer_profile_id, payment_profile_id, removed_by)
       select unnest($1::uuid[]), $2, $3, $4, $5
       on conflict (family_id, merchant_location_id, customer_profile_id, payment_profile_id)
       do update set removed_at = now(), removed_by = excluded.removed_by`,
      [families, merchantLocationId, method.customerProfileId, method.paymentProfileId, who.email],
    );
    // An older Worker charges from the GymDesk import rows, one per student, so they are cleared too.
    await tx.query(
      `update imported_cim_links cim
          set link_state = 'unlinked', unlinked_reason = 'no_payment_method', payment_profile_id = null
         from merchant_routes mr
        where mr.location_id = cim.location_id and mr.merchant_location_id = $1
          and cim.link_state = 'linked'
          and cim.customer_profile_id = $2 and cim.payment_profile_id = $3
          and (not $4::boolean or cim.family_id = $5::uuid
            or exists (select 1 from memberships ms
                        where ms.family_id = $5::uuid and ms.location_id = cim.location_id
                          and ms.gymdesk_member_id = cim.gymdesk_member_id))`,
      [merchantLocationId, method.customerProfileId, method.paymentProfileId, method.shared, who.familyId],
    );
    const auditId = await audit(tx, who, method.shared ? 'payment_method_unshared' : 'payment_method_removed', method, {
      next: next?.label ?? null, otherFamilies: others.length,
    });
    return { removed: true, method, next, stillWith: method.shared ? method.otherFamilies : 0, auditId };
  }).catch(rethrowDb);

  if (result.removed && result.auditId) {
    if (!result.method.shared) await deleteAtGateway(pool, env, result.method.id, deps);
    await emailPayer(pool, env, who, 'removed', result.method.label, result.auditId, deps);
  }
  return result;
}

/** A card that was just saved and then not used for anything. It is taken off again, and the daily job deletes it at the gateway. */
export async function dropUnusedMethod(tx: Sql, profileId: string, by: string): Promise<void> {
  await tx.query(`update payment_profiles set link_status = 'removed', is_default = false, removed_at = now(), removed_by = $2, gateway_removed_at = null where id = $1`, [profileId, by]);
  await tx.query(`delete from payer_payment_methods where payment_profile_id = $1`, [profileId]);
}

/**
 * Delete one removed card at Authorize.net when its school allows it. The card is already
 * unusable here, so a failure only means trying again later.
 */
async function deleteAtGateway(pool: SqlPool, env: WalletEnv, profileId: string, deps: WalletDeps): Promise<boolean> {
  try {
    return await withTx(pool, async tx => {
      const row = (await tx.query(
        `select pp.location_id, pp.customer_profile_id, pp.payment_profile_id
           from payment_profiles pp
           join merchant_accounts ma on ma.location_id = pp.location_id and ma.delete_removed_cards
          where pp.id = $1 and pp.link_status = 'removed' and pp.gateway_removed_at is null
          for update of pp skip locked`,
        [profileId],
      )).rows[0];
      if (!row) return false;
      await deletePaymentProfile(env, {
        merchantLocationId: String(row.location_id),
        customerProfileId: String(row.customer_profile_id),
        paymentProfileId: String(row.payment_profile_id),
      }, deps.gateway);
      await tx.query(`update payment_profiles set gateway_removed_at = now() where id = $1`, [profileId]);
      return true;
    });
  } catch (err) {
    console.warn('stored card not deleted yet', profileId, err instanceof CrmError ? err.code : 'error');
    return false;
  }
}

/** Daily: finish deletions Authorize.net did not confirm. Schools with the switch off are skipped. */
export async function retryGatewayDeletes(pool: SqlPool, env: WalletEnv, deps: WalletDeps = {}): Promise<{ tried: number; deleted: number }> {
  const rows = (await pool.query(
    `select pp.id from payment_profiles pp
       join merchant_accounts ma on ma.location_id = pp.location_id and ma.delete_removed_cards
      where pp.link_status = 'removed' and pp.gateway_removed_at is null
      order by pp.removed_at limit 25`,
  )).rows;
  let deleted = 0;
  for (const row of rows) if (await deleteAtGateway(pool, env, String(row.id), deps)) deleted += 1;
  return { tried: rows.length, deleted };
}

const BILLING_MAX: Record<string, number> = { firstName: 50, lastName: 50, address: 60, city: 40, state: 40, zip: 20 };

/** Only what was filled in. A blank box leaves the stored value alone. */
export function readCardEdit(body: Record<string, unknown>, today = chicagoToday()): { expMonth: number | null; expYear: number | null; billing: BillTo } {
  const billing: BillTo = {};
  const given = body.billing && typeof body.billing === 'object' ? body.billing as Record<string, unknown> : {};
  for (const [key, max] of Object.entries(BILLING_MAX)) {
    const value = String(given[key] ?? '').trim();
    if (value.length > max || /[<>\u0000-\u001f]/.test(value)) throw new CrmError(400, 'bad_billing', 'Check the billing name and address.');
    if (value) billing[key as keyof BillTo] = value;
  }
  const blank = (value: unknown) => value == null || String(value).trim() === '';
  if (blank(body.expMonth) && blank(body.expYear)) {
    if (!Object.keys(billing).length) throw new CrmError(400, 'nothing_to_change', 'Enter a new expiry date or billing address.');
    return { expMonth: null, expYear: null, billing };
  }
  const expMonth = Number(body.expMonth);
  const expYear = Number(body.expYear);
  const thisYear = Number(today.slice(0, 4));
  if (!Number.isInteger(expMonth) || expMonth < 1 || expMonth > 12 || !Number.isInteger(expYear) || expYear > thisYear + 20
    || cardIsExpired(expMonth, expYear, today)) {
    throw new CrmError(400, 'bad_expiry', 'Enter the month and four-digit year printed on the card. It cannot be in the past.');
  }
  return { expMonth, expYear, billing };
}

/** Change a card's expiry date or billing details at Authorize.net, then here. */
export async function editMethod(pool: SqlPool, env: WalletEnv, who: WalletActor, profileId: string, body: Record<string, unknown>, deps: WalletDeps = {}): Promise<FamilyMethod> {
  const edit = readCardEdit(body);
  const method = (await methodsFor(pool, who)).find(m => m.id === profileId);
  if (!method) throw notFound();
  if (method.shared) {
    throw new CrmError(409, 'shared_card', who.by === 'staff'
      ? 'This card belongs to another family. Open that family to change it.'
      : 'This card is saved under another family, so it cannot be changed here. Please call the front desk.');
  }
  if (method.methodType === 'bank') throw new CrmError(409, 'not_a_card', 'A bank account cannot be edited. Add it again instead.');
  const { last4 } = await inPlainWords(updateCardProfile(env, {
    merchantLocationId: merchantOf(who.schoolId),
    customerProfileId: method.customerProfileId,
    paymentProfileId: method.paymentProfileId,
  }, { ...edit, expectLast4: method.last4 }, deps.gateway));
  const auditId = await withTx(pool, async tx => {
    await tx.query(
      `update payment_profiles set exp_month = coalesce($2, exp_month), exp_year = coalesce($3, exp_year), last4 = coalesce(last4, $4) where id = $1`,
      [profileId, edit.expMonth, edit.expYear, last4],
    );
    return audit(tx, who, 'payment_method_edited', method, { expiry: edit.expMonth != null, billing: Object.keys(edit.billing) });
  }).catch(rethrowDb);
  await emailPayer(pool, env, who, 'changed', method.label, auditId, deps);
  return method;
}

/** After a method was saved through Accept.js. The card is saved, so a log failure is not an error. */
export async function recordAdded(pool: SqlPool, env: WalletEnv, who: WalletActor, method: Pick<FamilyMethod, 'id' | 'label'>, deps: WalletDeps = {}, newDate = false): Promise<void> {
  try {
    const auditId = await audit(pool, who, 'payment_method_added', method, newDate ? { expiry: true } : {});
    await emailPayer(pool, env, who, newDate ? 'changed' : 'added', method.label, auditId, deps);
  } catch (err) {
    console.error('payment method saved but not logged', method.id, err instanceof Error ? err.message : 'error');
  }
}

/**
 * Tell the paying parent. Off until the school's email_card_changes switch is on, and it
 * still goes through the normal sender with its own switches. Never fails the change.
 */
async function emailPayer(pool: SqlPool, env: WalletEnv, who: WalletActor, what: 'added' | 'changed' | 'removed', label: string, auditId: string, deps: WalletDeps): Promise<void> {
  try {
    const on = (await pool.query(`select email_card_changes from merchant_accounts where location_id = $1`, [merchantOf(who.schoolId)])).rows[0];
    if (on?.email_card_changes !== true) return;
    // GymDesk households with no email were imported with a made-up placeholder address.
    const payers = (await pool.query(
      `select distinct lower(g.email) as email, gf.role::text as role from guardian_families gf join guardians g on g.id = gf.guardian_id
        where gf.family_id = $1 and g.email like '%@%' and g.email not like '%@placeholder.invalid' and ($2::uuid is null or g.id = $2::uuid)`,
      [who.familyId, who.payerId ?? null],
    )).rows;
    // Each parent has their own cards: nobody is told about one that is not theirs.
    if (!who.payerId && await ownsCards(pool, who.familyId)) return;
    const paying = payers.filter(row => row.role === 'payer');
    const school = schoolName(who.schoolId);
    const line = `A payment method was ${what} on your account at ${school}: ${label}.`;
    const words = `${line}\n\nIf you did not expect this, please contact the school. Nothing was charged.`;
    const outbound = deps.outbound || {
      ...(env.RESEND_API_KEY ? { emailSender: resendSender({ apiKey: env.RESEND_API_KEY }) } : {}),
      log: dbOutboundLog(pool),
      checkSuppressed: (channel: 'email' | 'sms', address: string) => isSuppressed(pool, channel, address),
    };
    for (const email of new Set((paying.length ? paying : payers).map(row => String(row.email)))) {
      await deliverOutbound(env, {
        kind: 'broadcast',
        channel: 'email',
        locationId: who.schoolId,
        to: email,
        idempotencyKey: `card-change:${auditId}:${recipientKey(email)}`,
        fields: { schoolName: school, detail: words },
        renderedOverride: { subject: `Payment method ${what} at ${school}`, text: words, textBody: line },
      }, outbound);
    }
  } catch (err) {
    console.warn('payment method email not sent', err instanceof Error ? err.message : 'error');
  }
}
