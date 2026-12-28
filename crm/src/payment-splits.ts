/**
 * Setting up, changing, and ending split payments: who the two payers are, how much each pays,
 * from which bill, and what each of them agreed to.
 *
 * Nothing here charges or emails anybody. The preview saves the terms, asks the same plan the
 * morning run uses what it would do, and takes the terms back, so what staff read is what happens.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { LOCATION_IDS } from './automations.ts';
import type { FeeConfig } from './billing-rules.ts';
import { schoolsCharging } from './billing-next-run.ts';
import { advanceBillDate, cadenceOf, dueDateOf, feeCentsFor, merchantAccountId, planBillingRun, scheduledCents, type PlanLine } from './billing-plan.ts';
import { reasonText } from './billing-words.ts';
import type { ChargeEnv } from './charge-gate.ts';
import { asDay, chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { addDays } from './hold-proration.ts';
import { fullSchoolName, schoolName } from './payment-followup.ts';
import type { Queryable } from './payment-link.ts';
import { loadMerchantFee, savedMethodLabel } from './pos-method.ts';
import { assertUuid, isUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import {
  boundsFor, choiceFor, isOtherBill, loadSplits, payerMethodAt, payerReady, realEmail, shareCents, splitFor, type AgreedTerm, type FamilySplit, type Slot, type SplitPayer, type SplitTerms,
} from './split-terms.ts';
import { agreeByFor, stillInTimeSql } from './split-time.ts';

export const money = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
export const longDay = (day: string) => new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' });
export const listed = (names: string[]) => (names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')}, and ${names.at(-1)}`);

const EVERY: Record<string, string> = {
  weekly: 'each week', every_2_weeks: 'every 2 weeks', every_4_weeks: 'every 4 weeks', monthly: 'each month', every_6_months: 'every 6 months', yearly: 'each year',
};
export const everyWords = (cadence: string | null) => EVERY[cadence || ''] || 'each payment';

export async function sha256(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------------------
// The tuition a split is about.
// ---------------------------------------------------------------------------

/** One tuition schedule of the family. Its price is before credits, because a credit changes from bill to bill. */
export type Tuition = {
  scheduleId: string; membershipId: string; memberIds: string[]; firstNames: string[]; planName: string; locationId: string; merchantLocationId: string;
  cadence: ReturnType<typeof cadenceOf>; anchorDay: number; dueOn: string | null;
  /** The newest bill that is open, tried, or waiting for a person. It keeps the terms it was made with. */
  openTo: string | null;
  onHold: boolean;
  /** Shares of open bills whose payers can still agree. */
  waiting: Array<{ splitId: string; slot: Slot; dueOn: string }>;
  /** The family pays this one at the desk. */
  inPerson: boolean;
  priceOn: (day: string) => number;
  priceChangesOn: string | null;
};

const TUITION_SQL = `
  select s.id::text as id, ms.id::text as membership_id, s.location_id, s.merchant_location_id, s.plan_name, s.billing_cadence, s.amount_cents, s.discount_bps,
         s.rate_2027_cents, s.rate_effective_on::text as rate_effective_on, s.crm_next_bill_on::text as crm_next_bill_on, s.gymdesk_next_bill_on::text as gymdesk_next_bill_on,
         ms.anchor_day, ms.manual_payment, ms.status::text as status, kid.ids, kid.names,
         exists (select 1 from holds h where h.membership_id = ms.id and h.status::text in ('approved', 'active') and h.start_on <= $2::date and (h.end_on is null or h.end_on >= $2::date)) as held,
         (select max(i.bill_date)::text from recurring_billing_items i
           where i.schedule_id = s.id and i.status not in ('settled', 'waived') and (i.live_claim or i.needs_staff)) as open_to,
         (select jsonb_agg(jsonb_build_object('splitId', x.split_id, 'slot', x.slot, 'dueOn', i.bill_date) order by i.bill_date)
            from recurring_billing_shares x join recurring_billing_items i on i.id = x.item_id join payment_splits t on t.id = x.split_id
           where i.schedule_id = s.id and i.status = 'split' and x.paid_cents = 0 and t.charge_by >= $2::date and ${stillInTimeSql('$2::date')}) as waiting
    from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
    join lateral (select array_agg(m.id::text order by m.first_name, m.id) as ids, array_agg(btrim(m.first_name) order by m.first_name, m.id) as names
                    from membership_members mm join members m on m.id = mm.member_id where mm.membership_id = ms.id) kid on true
   where ms.family_id = $1 and s.schedule_status in ('active', 'paused') and ms.status::text in ('active', 'past_due', 'hold', 'pending_cancel') and kid.ids is not null
   order by kid.names, s.id`;

export async function loadTuition(db: Queryable, familyId: string, today: string): Promise<Tuition[]> {
  return (await db.query(TUITION_SQL, [familyId, today])).rows.map((row): Tuition => {
    const dueOn = dueDateOf({ crm_next_bill_on: asDay(row.crm_next_bill_on), gymdesk_next_bill_on: asDay(row.gymdesk_next_bill_on) });
    const seen = asDay(row.gymdesk_next_bill_on) || dueOn;
    const saved = Number(row.anchor_day) || 0;
    const price = {
      amountCents: Number(row.amount_cents) || 0, discountBps: Number(row.discount_bps) || 0,
      rate2027Cents: row.rate_2027_cents == null ? null : Number(row.rate_2027_cents), rateEffectiveOn: asDay(row.rate_effective_on),
    };
    return {
      scheduleId: String(row.id), membershipId: String(row.membership_id), memberIds: (row.ids as string[]).map(String), firstNames: (row.names as string[]).map(String),
      planName: String(row.plan_name || ''), locationId: String(row.location_id),
      merchantLocationId: merchantAccountId(String(row.location_id), row.merchant_location_id == null ? null : String(row.merchant_location_id)),
      cadence: cadenceOf(row.billing_cadence == null ? null : String(row.billing_cadence)), anchorDay: saved >= 1 && saved <= 31 ? saved : seen ? Number(seen.slice(8, 10)) : 0,
      dueOn, openTo: asDay(row.open_to), onHold: row.status === 'hold' || row.held === true,
      waiting: ((row.waiting || []) as Array<Record<string, unknown>>).map(share => ({ splitId: String(share.splitId), slot: Number(share.slot) as Slot, dueOn: String(share.dueOn) })), inPerson: row.manual_payment === true,
      priceOn: day => scheduledCents(price, day).amountCents, priceChangesOn: price.rate2027Cents == null ? null : price.rateEffectiveOn,
    };
  });
}

/** The first bill on or after a day that has not been made yet. */
export function firstBillOn(tuition: Tuition, from: string | null): string | null {
  let day = tuition.dueOn;
  for (let step = 0; day && step < 600; step += 1) {
    if ((!tuition.openTo || day > tuition.openTo) && (!from || day >= from)) return day;
    day = tuition.cadence ? advanceBillDate(day, tuition.cadence, tuition.anchorDay) : null;
  }
  return null;
}

const covers = (terms: { memberId: string | null }, tuition: Tuition) => !terms.memberId || tuition.memberIds.includes(terms.memberId);

/** What one payer pays of one student's tuition, from the first split bill on. */
export type PayerBill = {
  tuition: Tuition; on: string; priceCents: number; shareCents: number; otherCents: number;
  /** All of a bill that is not split. This payer was picked for those. */
  whole?: boolean;
  /** Only with whole: this student's split starts with the bill on this day. */
  until?: string;
  /** Staff gave time to agree to this bill. By this day, and it is charged the morning after. */
  agreeBy?: string;
  /** That bill is open already, and only waits for this payer. */
  waiting?: true;
  /** The next price the CRM already knows. */
  changes: Array<{ on: string; priceCents: number; shareCents: number }>;
};

const bounds = (terms: SplitTerms, row: Tuition) => boundsFor(terms, { memberIds: row.memberIds, membershipId: row.membershipId });
const nextPrice = (row: Tuition, on: string) => { const day = row.priceChangesOn && row.priceChangesOn > on ? firstBillOn(row, row.priceChangesOn) : null; return day && row.priceOn(day) !== row.priceOn(on) ? day : null; };

/** Their share of each split bill, then the bills that are not split, when they are the one who pays those. */
export function payerBills(terms: SplitTerms, slot: Slot, tuition: Tuition[], family: FamilySplit): PayerBill[] {
  const shares = tuition.filter(row => covers(terms, row)).flatMap((row): PayerBill[] => {
    const { startOn, endsOn } = bounds(terms, row);
    const waiting = row.waiting.find(share => share.splitId === terms.id && share.slot === slot)?.dueOn;
    const on = waiting || firstBillOn(row, startOn);
    if (!on || (endsOn && on >= endsOn)) return [];
    const at = (day: string) => { const cents = row.priceOn(day); return { priceCents: cents, shareCents: shareCents(terms, cents)[slot - 1] }; };
    const now = at(on);
    const later = nextPrice(row, on);
    const agreeBy = agreeByFor(terms, on);
    return [{ tuition: row, on, ...now, otherCents: now.priceCents - now.shareCents, ...(agreeBy ? { agreeBy } : {}), ...(waiting ? { waiting: true as const } : {}), changes: later ? [{ on: later, ...at(later) }] : [] }];
  });
  return [...shares, ...otherBillsOf(terms, slot, tuition, family)];
}

/**
 * What one payer pays of this student's next split bills, and what those bills cost. Null when none
 * of them is split. ownCents: everything this payer owes next in the family.
 */
export async function nextShareOf(db: Queryable, input: { familyId: string; memberId: string; guardianId: string; today: string }): Promise<{ shareCents: number; billCents: number; ownCents: number } | null> {
  const family = (await loadSplits(db, [input.familyId])).get(input.familyId);
  const tuition = family ? await loadTuition(db, input.familyId, input.today) : [];
  const own = (family?.terms || []).filter(terms => !terms.endsOn).flatMap(terms => {
    const slot = terms.payers.find(payer => payer.guardianId === input.guardianId)?.slot;
    return slot ? payerBills(terms, slot, tuition, family!) : [];
  });
  const bills = own.filter(bill => !bill.whole && bill.tuition.memberIds.includes(input.memberId));
  return bills.length ? { shareCents: bills.reduce((sum, bill) => sum + bill.shareCents, 0), billCents: bills.reduce((sum, bill) => sum + bill.priceCents, 0), ownCents: own.reduce((sum, bill) => sum + bill.shareCents, 0) } : null;
}

/** The bills that are not split, when these terms say this payer pays them. */
export function otherBillsOf(terms: SplitTerms, slot: Slot, tuition: Tuition[], family: FamilySplit): PayerBill[] {
  const guardianId = terms.payers.find(payer => payer.slot === slot)?.guardianId;
  if (family.otherBillsTermsId !== terms.id || !guardianId || family.otherBillsGuardianId !== guardianId) return [];
  return tuition.flatMap((row): PayerBill[] => {
    const on = firstBillOn(row, null);
    if (!on || row.inPerson || !(row.priceOn(on) > 0) || !isOtherBill(family, { memberIds: row.memberIds, membershipId: row.membershipId, dueOn: on })) return [];
    const until = family.terms.filter(next => covers(next, row)).map(next => bounds(next, row).startOn).filter(day => day > on).sort()[0];
    const at = (day: string) => ({ priceCents: row.priceOn(day), shareCents: row.priceOn(day) });
    const later = nextPrice(row, on);
    return [{ tuition: row, on, ...at(on), otherCents: 0, whole: true, ...(until ? { until } : {}), changes: later && (!until || later < until) ? [{ on: later, ...at(later) }] : [] }];
  });
}

export type PayerState = 'by_hand' | 'nothing_to_pay' | 'needs_method' | 'needs_agreement' | 'needs_date' | 'ready';

/** What is still missing before this payer is charged by itself, over everything they pay. */
export function payerState(payer: SplitPayer, bills: PayerBill[], today: string, fees?: Map<string, FeeConfig | null>): PayerState {
  if (payer.byHand) return 'by_hand';
  const missing = bills.filter(bill => bill.shareCents > 0).map(bill => payerReady(payer, {
    membershipId: bill.tuition.membershipId, cadence: bill.tuition.cadence, merchantLocationId: bill.tuition.merchantLocationId,
    dueOn: bill.on, cents: bill.shareCents, on: [today, bill.on].sort()[1], whole: bill.whole, feeCents: feeCentsWith(fees?.get(bill.tuition.merchantLocationId)),
  }).reason);
  if (!missing.length) return 'nothing_to_pay';
  if (missing.includes('share_no_method')) return 'needs_method';
  if (missing.some(reason => reason === 'share_not_agreed' || reason === 'share_over_agreed')) return 'needs_agreement';
  return missing.includes('share_date_not_told') ? 'needs_date' : 'ready';
}

// ---------------------------------------------------------------------------
// What a payer agrees to.
// ---------------------------------------------------------------------------

export type Agreement = { text: string; feeText: string; key: string; terms: AgreedTerm[]; firstChargeOn: string | null };

export const feesFor = async (db: Queryable, bills: PayerBill[]): Promise<Map<string, FeeConfig | null>> => new Map(await Promise.all(
  [...new Set(bills.map(bill => bill.tuition.merchantLocationId))].map(async id => [id, await loadMerchantFee(db, id).catch(() => null)] as const)));

const feeCentsWith = (fee: FeeConfig | null | undefined) => (cents: number, type: 'card' | 'bank') => (fee ? feeCentsFor(cents, type, fee) : 0);

function feeWords(bills: PayerBill[], fees: Map<string, FeeConfig | null>): string {
  const say = (method: 'card' | 'bank') => bills.flatMap(bill => {
    const fee = fees.get(bill.tuition.merchantLocationId);
    const cents = fee ? feeCentsFor(bill.shareCents, method, fee) : 0;
    return cents > 0 ? [bills.length > 1 ? `${money(cents)} on ${money(bill.shareCents)}` : money(cents)] : [];
  });
  const card = say('card');
  const bank = say('bank');
  return [card.length ? `Paying by card adds a fee of ${listed(card)}.` : '', bank.length ? `Paying from a bank account adds ${listed(bank)}.` : ''].filter(Boolean).join(' ');
}

/**
 * The sentence next to the tick, and the amounts behind it. `short` leaves out the percent, for
 * the emailed page: the share and the percent together give away the full price.
 */
export async function agreementFor(input: {
  terms: SplitTerms; slot: Slot; bills: PayerBill[]; fees: Map<string, FeeConfig | null>; charging: (locationId: string) => boolean; short?: boolean;
}): Promise<Agreement> {
  const bills = input.bills.filter(bill => bill.shareCents > 0);
  const known = bills.length > 0 && bills.every(bill => input.charging(bill.tuition.locationId));
  const percent = input.terms.shareKind === 'percent' ? (input.slot === 1 ? input.terms.firstPercent! : 100 - input.terms.firstPercent!) : null;
  const says = bills.map(bill => {
    const who = `${listed(bill.tuition.firstNames)}'s tuition`;
    const later = bill.changes.map(change => ` (from ${longDay(change.on)}, ${money(change.shareCents)})`).join('');
    if (bill.whole) return `${money(bill.shareCents)} ${everyWords(bill.tuition.cadence)}, all of ${who}${later}${bill.until ? `, only for bills before ${longDay(bill.until)}` : ''}${known ? `, starting ${longDay(bill.on)}` : ''}`;
    return `${money(bill.shareCents)} ${everyWords(bill.tuition.cadence)}, my ${percent == null || input.short ? '' : `${percent}% `}share of ${who}${later}${known ? `, starting ${bill.agreeBy ? 'with the bill of ' : ''}${longDay(bill.on)}` : ''}`;
  });
  // The same words on every day of that time, so what they read stays what they agree to.
  const soon = [...new Set(bills.flatMap(bill => (known && bill.agreeBy ? [bill.on] : [])))].map(on => `The payment for the bill of ${longDay(on)} is taken the morning after I agree, but not before that day.`);
  const feeText = feeWords(bills, input.fees);
  const text = [
    `I agree that ${listed([...new Set(bills.map(bill => fullSchoolName(bill.tuition.locationId)))])} may charge the card or bank account I choose ${says.join('; and ')}.`,
    ...soon,
    'The amount can change only if the price changes, and the school will tell me first.',
    known ? '' : 'The school will tell me the first charge date before anything is charged.',
    feeText,
  ].filter(Boolean).join(' ');
  // The fee they are told belongs to what they agree to, so a fee added later is not taken from them.
  const most = (bill: PayerBill, cents: number) => {
    const fee = input.fees.get(bill.tuition.merchantLocationId);
    return fee ? { cardCents: cents + feeCentsFor(cents, 'card', fee), bankCents: cents + feeCentsFor(cents, 'bank', fee) } : {};
  };
  const terms = bills.flatMap(bill => [{ on: bill.on, priceCents: bill.priceCents, shareCents: bill.shareCents }, ...bill.changes].map((price): AgreedTerm => ({
    membershipId: bill.tuition.membershipId, cadence: bill.tuition.cadence || '', from: price.on, priceCents: price.priceCents, shareCents: price.shareCents,
    ...most(bill, price.shareCents), ...(bill.whole ? { whole: true as const } : {}), ...(bill.until ? { until: bill.until } : {}),
  })));
  const firstChargeOn = known ? bills.map(bill => bill.on).sort()[0] : null;
  return { text, feeText, terms, firstChargeOn, key: await sha256(JSON.stringify([input.terms.id, input.slot, text, terms])) };
}

/** Save that a payer agreed. What they agreed to for another plan of the same split stays. */
export async function saveAgreement(tx: Sql, input: {
  terms: SplitTerms; payer: SplitPayer; agreement: Agreement; profileId: string | null; methodLabel: string; how: 'portal' | 'setup_link' | 'staff_in_person'; by: string; on: string;
}): Promise<void> {
  // Terms that ended can still say who pays the family's other bills, and nothing else.
  const onlyWhole = input.agreement.terms.every(term => term.whole);
  const open = (await tx.query(`select 1 from payment_splits where id = $1 and (ends_on is null or $2) for share`, [input.terms.id, onlyWhole])).rowCount;
  if (!open) throw new CrmError(409, 'terms_changed', 'These payments changed. Load the page again.');
  const keyOf = (term: AgreedTerm) => `${term.membershipId}:${term.whole ? 'whole' : 'share'}`;
  const mine = new Set(input.agreement.terms.map(keyOf));
  const before = input.payer.agreement;
  const kept = (before?.terms || []).filter(term => !mine.has(keyOf(term)));
  const firstChargeOn = !input.agreement.firstChargeOn || !kept.length ? input.agreement.firstChargeOn
    : before!.firstChargeOn && [before!.firstChargeOn, input.agreement.firstChargeOn].sort()[0];
  await tx.query(
    `insert into split_agreements (split_id, slot, guardian_id, terms, wording_version, wording, payment_profile_id, method_label, how, recorded_by, agreed_on, first_charge_on, date_told_at, date_told_by)
     values ($1, $2, $3, $4::jsonb, '1', $5, $6, $7, $8, $9, $10::date, $11::date, case when $11::date is not null then now() end, case when $11::date is not null then $9 end)`,
    [input.terms.id, input.payer.slot, input.payer.guardianId, JSON.stringify([...kept, ...input.agreement.terms]), input.agreement.text, input.profileId, input.methodLabel,
      input.how, input.by.slice(0, 200), input.on, firstChargeOn],
  );
}

// ---------------------------------------------------------------------------
// Saving.
// ---------------------------------------------------------------------------

export type SplitDraft = {
  memberId: string; allStudents: boolean;
  payers: [{ guardianId: string; byHand: boolean }, { guardianId: string; byHand: boolean }];
  share: { kind: 'percent'; firstPercent: number } | { kind: 'fixed'; slot: Slot; cents: number };
  startOn: string | null;
  /** Time to agree to the first bill. Null: none is given. */
  chargeBy: string | null;
  otherBillsGuardianId: string | null;
  /** Whose each saved card of the family is. */
  owners: Array<{ profileId: string; guardianId: string }>;
  replacesId: string | null;
};

const bad = (message: string, code = 'bad_split') => new CrmError(400, code, message);

export function readDraft(body: Record<string, unknown>): SplitDraft {
  const payers = Array.isArray(body.payers) ? body.payers as Array<Record<string, unknown>> : [];
  const ids = payers.map(payer => String(payer?.guardianId || ''));
  if (ids.length !== 2 || !ids.every(isUuid)) throw bad('Choose both payers.');
  if (ids[0] === ids[1]) throw bad('Choose two different people.');
  const raw = (body.share || { kind: 'percent', firstPercent: 50 }) as Record<string, unknown>;
  const share: SplitDraft['share'] = raw.kind === 'fixed' ? { kind: 'fixed', slot: Number(raw.slot) as Slot, cents: Number(raw.cents) } : { kind: 'percent', firstPercent: Number(raw.firstPercent) };
  if (share.kind === 'percent' && (!Number.isInteger(share.firstPercent) || share.firstPercent < 0 || share.firstPercent > 100)) throw bad('Enter whole percents that add up to 100.');
  if (share.kind === 'fixed' && (![1, 2].includes(share.slot) || !Number.isInteger(share.cents) || share.cents <= 0 || share.cents > 1_000_000)) throw bad('Enter the dollar amount one payer pays.');
  const startOn = body.startOn ? String(body.startOn) : null;
  if (startOn && (!/^\d{4}-\d{2}-\d{2}$/.test(startOn) || Number.isNaN(Date.parse(startOn)))) throw bad('Choose a start date.');
  const chargeBy = body.chargeBy ? String(body.chargeBy) : null;
  if (chargeBy && (!/^\d{4}-\d{2}-\d{2}$/.test(chargeBy) || Number.isNaN(Date.parse(chargeBy)))) throw bad('Choose the last day to agree, or leave it empty.');
  const owners = (Array.isArray(body.owners) ? body.owners as Array<Record<string, unknown>> : []).slice(0, 40).filter(row => row?.guardianId)
    .map(row => ({ profileId: assertUuid(String(row.profileId || '')), guardianId: String(row.guardianId) }));
  if (owners.some(row => !ids.includes(row.guardianId))) throw bad('A card can only belong to one of the two payers.');
  const other = body.otherBillsGuardianId ? String(body.otherBillsGuardianId) : null;
  if (other && !ids.includes(other)) throw bad('Only one of the two payers can pay the other bills.');
  return {
    memberId: assertUuid(String(body.memberId || '')), allStudents: body.allStudents === true,
    payers: [{ guardianId: ids[0], byHand: payers[0].byHand === true }, { guardianId: ids[1], byHand: payers[1].byHand === true }],
    share, startOn, chargeBy, otherBillsGuardianId: other, owners, replacesId: body.replacesId ? assertUuid(String(body.replacesId)) : null,
  };
}

const audit = (db: Queryable, by: string, action: string, splitId: string, locationId: string, detail: unknown) => db.query(
  `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, $2, 'payment_split', $3, $4, $5::jsonb)`, [by, action, splitId, locationId, JSON.stringify(detail)]);

type Kid = { id: string; familyId: string; locationId: string; name: string; live: boolean };

export async function familyKids(db: Queryable, familyId: string): Promise<Kid[]> {
  return (await db.query(
    `select id::text as id, location_id, btrim(concat_ws(' ', first_name, last_name)) as name, status::text not in ('cancelled', 'inactive') as live from members where family_id = $1 order by first_name, id`, [familyId],
  )).rows.map(row => ({ id: String(row.id), familyId, locationId: String(row.location_id), name: String(row.name), live: row.live === true }));
}

/** The student staff opened, inside their schools. */
export async function kidInScope(db: Queryable, actor: Actor, memberId: string): Promise<Kid> {
  const row = (await db.query(`select family_id::text as family_id from members where id = $1`, [memberId])).rows[0];
  const kid = row?.family_id ? (await familyKids(db, String(row.family_id))).find(found => found.id === memberId) : undefined;
  if (!kid || !canSeeLocation(actor, kid.locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  return kid;
}

/** The family first, then its tuition, then its splits: the order everything here uses. */
async function lockFamily(tx: Sql, familyId: string): Promise<void> {
  await tx.query(`select 1 from families where id = $1 for update`, [familyId]);
  await tx.query(
    `select s.id from imported_billing_schedules s join memberships ms on ms.id = s.membership_id where ms.family_id = $1 order by s.id for update of s`, [familyId]);
  await tx.query(`select id from payment_splits where family_id = $1 order by id for update`, [familyId]);
}

/**
 * The first day a split does not cover. When its first bill was moved to a day before the split
 * starts, that day comes first, and the start goes with it. The order of the terms goes by the
 * start, so the terms that take over must never start before the ones they replace.
 */
const ENDS_SQL = `start_on = least(start_on, $2::date), ends_on = $2::date`;

const overlaps = (a: { memberId: string | null }, b: { memberId: string | null }) => !a.memberId || !b.memberId || a.memberId === b.memberId;
const isLive = (terms: SplitTerms) => !terms.endsOn || !terms.afterEnd;

// A bill that was moved to an earlier day took the start or the end along.
const startOf = (terms: SplitTerms, tuition: Tuition[]) => tuition.filter(row => covers(terms, row)).map(row => bounds(terms, row).startOn).sort()[0] || terms.startOn;
const endOf = (terms: SplitTerms, tuition: Tuition[]) => tuition.filter(row => covers(terms, row)).map(row => bounds(terms, row).endsOn!).sort()[0] || terms.endsOn!;

/** The first bill new terms can cover. Bills already open keep the terms they were made with. */
function earliestStart(tuition: Tuition[], older: SplitTerms[], today: string): string {
  const floor = tuition.flatMap(row => row.openTo || []).sort().at(-1) || null;
  const next = tuition.flatMap(row => firstBillOn(row, floor && addDays(floor, 1)) || []).sort()[0];
  return [next || (floor ? addDays(floor, 1) : today), ...older.map(terms => (terms.endsOn ? endOf(terms, tuition) : startOf(terms, tuition)))].sort().at(-1)!;
}

type Saved = { splitId: string; startOn: string; familyId: string; locationId: string; tuition: Tuition[]; family: FamilySplit };

/** The longest time to agree after the split starts. A setup link works this long too. */
export const AGREE_DAYS = 14;

/** Time to agree is for the first split bill of each student only, so nobody ever owes two at once because of it. */
function timeToAgree(chargeBy: string, startOn: string, tuition: Tuition[], today: string): void {
  const firsts = tuition.flatMap(row => { const on = firstBillOn(row, startOn); return on ? [{ row, on }] : []; });
  const from = [startOn, today, ...firsts.map(first => first.on).sort().slice(0, 1)].sort().at(-1)!;
  const seconds = firsts.flatMap(({ row, on }) => (row.cadence ? [addDays(advanceBillDate(on, row.cadence, row.anchorDay), -1)] : []));
  const to = [addDays(from, AGREE_DAYS), ...seconds].sort()[0];
  if (chargeBy < from || chargeBy > to) throw new CrmError(409, 'bad_charge_by', `The last day to agree has to be from ${longDay(from)} to ${longDay(to)}, or empty.`, { from, to });
}

/** Runs inside the caller's transaction. The preview runs all of it and takes it back. */
async function saveIn(tx: Sql, actor: Actor, draft: SplitDraft, today: string): Promise<Saved> {
  const kid = await kidInScope(tx, actor, draft.memberId);
  await lockFamily(tx, kid.familyId);
  const kids = await familyKids(tx, kid.familyId);
  if (draft.allStudents && kids.some(row => row.live && !canSeeLocation(actor, row.locationId))) {
    throw new CrmError(403, 'other_school', 'This family has a student at a school you do not have. Ask an owner to split every student.');
  }
  const wanted = { memberId: draft.allStudents ? null : kid.id };
  const all = await loadTuition(tx, kid.familyId, today);
  const tuition = all.filter(row => covers(wanted, row));
  if (!tuition.length) throw new CrmError(409, 'no_tuition', 'There is no tuition to split yet. Add the membership first.');
  const shared = tuition.find(row => wanted.memberId && row.memberIds.length > 1);
  if (shared) throw new CrmError(409, 'shared_plan', `${listed(shared.firstNames)} are on one membership. Split the payments for all students.`);

  const before = (await loadSplits(tx, [kid.familyId])).get(kid.familyId)?.terms || [];
  const older = before.filter(terms => overlaps(terms, wanted));
  const old = draft.replacesId ? before.find(terms => terms.id === draft.replacesId) : undefined;
  if (draft.replacesId && (!old || old.endsOn)) throw new CrmError(409, 'changed', 'These split payments changed. Load the page again.');
  if (old && wanted.memberId && old.memberId !== wanted.memberId) throw new CrmError(409, 'covers_less', 'This split is for more students. End it, then choose who pays for each student.');
  if (older.some(terms => !terms.endsOn && terms.id !== old?.id)) throw new CrmError(409, 'already_split', 'These payments are already split. Change that split instead.');

  const people = (await tx.query(
    `select g.id::text as id, g.first_name, g.email, g.secondary_email, g.email_2 from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1 and g.id = any($2::uuid[]) for share of g`,
    [kid.familyId, draft.payers.map(payer => payer.guardianId)])).rows;
  const [one, two] = draft.payers.map(payer => people.find(row => row.id === payer.guardianId));
  if (!one || !two) throw bad('Both payers have to be on this family.');
  const addresses = (row: Record<string, unknown>) => [row.email, row.secondary_email, row.email_2].flatMap(value => realEmail(value)?.toLowerCase() || []);
  const both = addresses(one).find(email => addresses(two).includes(email));
  if (both) {
    // One parent's own address, kept as a second contact of the other. It can simply go.
    const own = [one, two].filter(row => String(row.email || '').toLowerCase() === both);
    const owner = own.length === 1 ? own[0] : null;
    const other = owner === one ? two : one;
    throw new CrmError(409, 'same_address', `${one.first_name} and ${two.first_name} have the same email on file, ${both}. ${owner ? `Take it off ${other.first_name}'s record first` : 'Remove it from one of them first'}, so each gets only their own mail.`,
      owner ? { move: { fromGuardianId: other.id, toGuardianId: owner.id, fromName: other.first_name, toName: owner.first_name, email: both } } : undefined);
  }

  const earliest = earliestStart(tuition, older, today);
  // Nothing may be left between terms that ended and the new ones: such a bill would go whole to somebody.
  const waiting = older.filter(terms => terms.endsOn && !terms.afterEnd).map(terms => endOf(terms, tuition)).sort()[0];
  const startOn = waiting || draft.startOn || earliest;
  if (!waiting && startOn < earliest) throw new CrmError(409, 'too_early', `Bills before ${longDay(earliest)} are already made. Start on that day or later.`, { earliest });
  if (waiting && draft.startOn && draft.startOn !== waiting) throw new CrmError(409, 'too_late', `The last split ended on ${longDay(waiting)}, so the new one starts there.`, { earliest: waiting });

  if (older.some(terms => startOf(terms, tuition) > startOn)) throw new CrmError(409, 'too_early', 'Newer split payments start after that day. End those first.');

  if (draft.chargeBy) timeToAgree(draft.chargeBy, startOn, tuition, today);

  if (old) {
    await tx.query(`update payment_splits set ${ENDS_SQL}, after_end = 'replaced', after_end_by = $3, after_end_at = now(), ended_by = $3, ended_at = now() where id = $1`, [old.id, startOn, actor.email]);
    await endLinks(tx, old.id);
  }
  const splitId = String((await tx.query(
    `insert into payment_splits (family_id, member_id, location_id, share_kind, first_percent, fixed_slot, fixed_cents, start_on, replaces_id, other_bills_guardian_id, created_by, created_at, charge_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8::date, $9, $10, $11, clock_timestamp(), $12::date) returning id::text as id`,
    [kid.familyId, wanted.memberId, kid.locationId, draft.share.kind, draft.share.kind === 'percent' ? draft.share.firstPercent : null,
      draft.share.kind === 'fixed' ? draft.share.slot : null, draft.share.kind === 'fixed' ? draft.share.cents : null, startOn, old?.id ?? null, draft.otherBillsGuardianId, actor.email, draft.chargeBy],
  )).rows[0].id);
  for (const [index, payer] of draft.payers.entries()) {
    await tx.query(`insert into payment_split_payers (split_id, slot, guardian_id, pays_by_hand) values ($1, $2, $3, $4)`, [splitId, index + 1, payer.guardianId, payer.byHand]);
  }
  for (const row of draft.owners) await assignMethod(tx, { familyId: kid.familyId, ...row, by: actor.email });
  await closeReplaced(tx, kid.familyId, kids);
  return { splitId, startOn, familyId: kid.familyId, locationId: kid.locationId, tuition: all, family: (await loadSplits(tx, [kid.familyId])).get(kid.familyId)! };
}

/** Terms that ended are done with once every student they were for has newer ones. */
async function closeReplaced(tx: Sql, familyId: string, kids: Kid[]): Promise<void> {
  const terms = (await loadSplits(tx, [familyId])).get(familyId)?.terms || [];
  const live = kids.filter(kid => kid.live).map(kid => kid.id);
  for (const [index, row] of terms.entries()) {
    if (!row.endsOn || row.afterEnd) continue;
    // Newest first, so the ones before it are newer.
    const done = (row.memberId ? [row.memberId] : live).every(id => terms.slice(0, index).some(newer => (!newer.memberId || newer.memberId === id) && newer.startOn >= row.startOn));
    if (done) await tx.query(`update payment_splits set after_end = 'replaced', after_end_at = now() where id = $1 and after_end is null`, [row.id]);
  }
}

const endLinks = (tx: Sql, splitId: string) => tx.query(`update split_setup_links set revoked_at = now() where split_id = $1 and used_at is null and revoked_at is null`, [splitId]);

/** Say whose a saved card of the family is. A card a payer added for themselves cannot be given to the other one. */
export async function assignMethod(tx: Sql, input: { familyId: string; profileId: string; guardianId: string | null; by: string }): Promise<void> {
  const card = (await tx.query(
    `select pp.id::text as id, pp.location_id, pp.family_id is null as private, o.guardian_id::text as owner_id
       from payment_profiles pp left join payer_payment_methods o on o.payment_profile_id = pp.id and o.family_id = $2
      where pp.id = $1 and pp.link_status = 'confirmed' and (pp.family_id = $2 or o.guardian_id is not null
        or exists (select 1 from payment_profile_links l where l.profile_id = pp.id and l.family_id = $2)) for update of pp`, [input.profileId, input.familyId])).rows[0];
  if (!card) throw new CrmError(404, 'method_not_found', 'That payment method is not saved for this family.');
  if (card.owner_id === input.guardianId) return;
  if (card.private) throw new CrmError(409, 'private_method', 'That payer added this payment method for themselves. It cannot be given to somebody else.');
  if (!input.guardianId) { await tx.query(`delete from payer_payment_methods where payment_profile_id = $1 and family_id = $2`, [input.profileId, input.familyId]); return; }
  await tx.query(
    `insert into payer_payment_methods (payment_profile_id, family_id, guardian_id, is_default, assigned_by)
     values ($1, $2, $3, not exists (select 1 from payer_payment_methods o join payment_profiles pp on pp.id = o.payment_profile_id
                                      where o.family_id = $2 and o.guardian_id = $3 and o.is_default and pp.location_id = $5 and pp.link_status = 'confirmed'), $4)
     on conflict (payment_profile_id, family_id) do update set guardian_id = excluded.guardian_id, is_default = excluded.is_default, assigned_by = excluded.assigned_by, assigned_at = now()`,
    [input.profileId, input.familyId, input.guardianId, input.by, card.location_id]);
}

// ---------------------------------------------------------------------------
// What will happen to the next bill.
// ---------------------------------------------------------------------------

export type BillAhead = {
  scheduleId: string; students: string[]; planName: string; schoolId: string; every: string; dueOn: string; collector: 'crm' | 'gymdesk';
  priceCents: number; creditCents: number; tuitionCents: number;
  shares: Array<{ slot: Slot; name: string; amountCents: number; feeCents: number; totalCents: number; charged: boolean; methodLabel: string | null; reason: string | null; text: string }>;
  /** Set when a person has to decide about the whole bill first. */
  reasonText: string | null;
};

/** A bill one person pays whole: another student's, one from before the split, or one that is still unpaid. */
export type WholeAhead = {
  scheduleId: string; students: string[]; dueOn: string; priceCents: number; totalCents: number; payerId: string | null; payerName: string | null; methodLabel: string | null;
  /** The day it is charged. Null: it is not. */
  chargeOn: string | null; unpaid: boolean; text: string;
  /**
   * What says who pays it. choice: staff answered it when a split ended, on the split `splitId`.
   * other_bills: the person picked for the bills nobody splits. earlier: it was tried before that,
   * so it stays with whose card it was. none: the desk collects it, or the family shares its cards.
   */
  decidedBy: 'choice' | 'other_bills' | 'earlier' | 'none'; splitId: string | null;
};
type Ahead = { bills: BillAhead[]; stayWhole: Array<{ students: string[]; dueOn: string; priceCents: number }>; otherBills: WholeAhead[] };

/** The next bill of every student in the family, by the plan the morning run follows. `terms`: the split being looked at. */
async function lookAhead(db: Queryable, input: { terms: SplitTerms | null; family: FamilySplit; tuition: Tuition[]; charging: (locationId: string) => boolean; today: string }): Promise<Ahead> {
  const { terms, family, tuition, today } = input;
  const days = tuition.flatMap(row => {
    const next = firstBillOn(row, null);
    const mine = terms && covers(terms, row) ? firstBillOn(row, bounds(terms, row).startOn) : null;
    return [...(next && next !== mine ? [{ row, mine: false, on: next }] : []), ...(mine ? [{ row, mine: true, on: mine }] : [])];
  });
  const lines = new Map<string, PlanLine>();
  const planOn = async (on: string) => (await planBillingRun(db, { on, since: today, locationIds: [...LOCATION_IDS], scheduleIds: tuition.map(row => row.scheduleId) })).lines;
  for (const on of new Set(days.map(day => day.on))) {
    for (const line of await planOn([today, on].sort()[1])) if (line.kind === 'due' && line.dueOn === on) lines.set(`${line.scheduleId}:${on}`, line);
  }
  const out: Ahead = { bills: [], stayWhole: [], otherBills: [] };
  const whole = (row: Tuition, dueOn: string, line: PlanLine | undefined, unpaid: boolean): void => {
    const priceCents = line?.priceCents ?? row.priceOn(dueOn);
    if (!(priceCents > 0)) return;
    const collector = input.charging(row.locationId);
    const names = listed(row.firstNames);
    const who = line?.payer?.name || null;
    const goes = !!line?.method && (line.action === 'charge' || (unpaid && line.reason === 'retry_later'));
    const chargeOn = collector && goes ? [today, line!.retryOn || line!.billOn].sort()[1] : null;
    const start = unpaid ? `${names}'s ${longDay(dueOn)} bill is not paid yet.` : `${names}'s ${longDay(dueOn)} bill is not split.`;
    const amount = money(line?.tuitionCents ?? priceCents);
    const text = !collector ? `${start} The CRM does not charge it yet.`
      : chargeOn ? `${start} ${who || 'The family'} pays all ${amount}. It will be charged to ${line!.method!.label} on ${longDay(chargeOn)}.`
        : line?.reason === 'pays_in_person' ? `${start} ${who ? `${who} pays` : 'It is paid'} all ${amount} by hand.`
          : `${start} The ${amount} will NOT be charged. ${who ? `${who} is set to pay it. ` : ''}${line?.reason ? reasonText(line.reason) : ''}`.trim();
    const bill = { memberIds: row.memberIds, membershipId: row.membershipId, dueOn };
    const choice = choiceFor(family, bill);
    const decidedBy = line?.payer?.earlier ? 'earlier' : choice && (choice.wholeBill || row.inPerson) ? 'choice' : !row.inPerson && isOtherBill(family, bill) ? 'other_bills' : 'none';
    out.otherBills.push({
      decidedBy, splitId: decidedBy === 'choice' ? choice!.id : null, scheduleId: row.scheduleId, students: row.firstNames, dueOn, priceCents, totalCents: line?.totalCents ?? priceCents, payerId: line?.payer?.guardianId ?? null, payerName: who,
      methodLabel: chargeOn ? line!.method!.label : null, chargeOn, unpaid, text,
    });
  };
  for (const line of await planOn(today)) {
    const row = tuition.find(found => found.scheduleId === line.scheduleId);
    if (row && line.kind === 'retry' && !line.split) whole(row, line.dueOn, line, true);
  }
  for (const { row, mine, on } of days) {
    const line = lines.get(`${row.scheduleId}:${on}`);
    if (!mine) {
      if (terms && covers(terms, row)) out.stayWhole.push({ students: row.firstNames, dueOn: on, priceCents: row.priceOn(on) });
      if (!splitFor(family, row.memberIds, on, row.membershipId)) whole(row, on, line, false);
      continue;
    }
    const priceCents = line?.priceCents ?? row.priceOn(on);
    const collector = input.charging(row.locationId) ? 'crm' as const : 'gymdesk' as const;
    out.bills.push({
      scheduleId: row.scheduleId, students: row.firstNames, planName: row.planName, schoolId: row.locationId, every: everyWords(row.cadence), dueOn: on, collector,
      priceCents, creditCents: line?.creditCents ?? 0, tuitionCents: line?.tuitionCents ?? priceCents,
      reasonText: line && line.action !== 'split' && line.reason ? reasonText(line.reason) : null,
      shares: (line?.split?.shares || []).map(share => {
        const payer = terms!.payers.find(found => found.slot === share.slot)!;
        const charged = collector === 'crm' && !!share.method && line!.action === 'split';
        const who = payer.firstName || payer.name;
        const text = share.reason === 'pays_by_hand' ? `${who} pays ${money(share.amountCents)} by hand. Record it when it comes in.`
          : charged ? `${who}'s ${money(share.amountCents)} will be charged to ${share.method!.label}.`
            : collector === 'crm' && share.agreeBy && line!.action === 'split' ? `${who} has until ${longDay(share.agreeBy)} to add a card or bank account and agree. ${who}'s ${money(share.amountCents)} is then charged the next morning, but not before ${longDay(on)}. Nobody else is charged for it.`
            : collector === 'gymdesk' ? `${who} pays ${money(share.amountCents)}. The CRM does not charge it yet.`
              : `${who}'s ${money(share.amountCents)} will NOT be charged. ${reasonText(share.reason)} It will be on the unpaid list.`.replace('  ', ' ');
        return { slot: share.slot, name: payer.name, amountCents: share.amountCents, feeCents: share.feeCents, totalCents: share.totalCents, charged, methodLabel: share.method?.label ?? null, reason: share.reason, text };
      }),
    });
  }
  return out;
}

/** The family's bills that nobody splits, with who pays each one. Staff only. */
export async function billsNotSplit(db: Queryable, env: ChargeEnv, family: FamilySplit, tuition: Tuition[], now: Date): Promise<WholeAhead[]> {
  return (await lookAhead(db, { terms: null, family, tuition, charging: await schoolsCharging(db, env, now), today: chicagoToday(now) })).otherBills;
}

const TAKE_BACK = Symbol('take back');

const otherKey = (ahead: Ahead) => ahead.otherBills.map(bill => [bill.scheduleId, bill.dueOn, bill.totalCents, bill.payerId, bill.chargeOn, bill.methodLabel]);

const seenKey = (draft: SplitDraft, saved: Saved, ahead: Ahead) => sha256(JSON.stringify([
  { ...draft, startOn: null }, saved.startOn, ahead.bills.map(bill => [bill.scheduleId, bill.dueOn, bill.tuitionCents, bill.collector, bill.reasonText, bill.shares.map(share => [share.slot, share.amountCents, share.totalCents, share.charged, share.methodLabel])]),
  otherKey(ahead),
]));

/** Time to agree to a bill comes with its day, so a school that starts by then charges it. Without that time: undefined, the next run. */
export const chargeDay = (bills: PayerBill[]): string | undefined => bills.flatMap(bill => (bill.agreeBy ? [bill.on] : [])).sort()[0];
const chargingFor = (tx: Sql, env: ChargeEnv, now: Date, saved: Saved) => schoolsCharging(tx as unknown as Queryable, env, now, chargeDay(payerBills(saved.family.terms.find(row => row.id === saved.splitId)!, 1, saved.tuition, saved.family)));

/** Everything saving these terms would do, with nothing saved. */
export async function previewSplit(pool: SqlPool, env: ChargeEnv, actor: Actor, draft: SplitDraft, now: Date) {
  const today = chicagoToday(now);
  let out: Record<string, unknown> | undefined;
  try {
    await withTx(pool, async tx => {
      const saved = await saveIn(tx, actor, draft, today);
      const terms = saved.family.terms.find(row => row.id === saved.splitId)!;
      const charging = await chargingFor(tx, env, now, saved);
      const ahead = await lookAhead(tx, { terms, family: saved.family, tuition: saved.tuition, charging, today });
      const gymdesk = [...new Set(ahead.bills.filter(bill => bill.collector === 'gymdesk').map(bill => bill.schoolId))];
      out = {
        previewKey: await seenKey(draft, saved, ahead), startOn: saved.startOn, ...ahead,
        notes: [
          ...ahead.stayWhole.map(bill => `The ${longDay(bill.dueOn)} bill for ${listed(bill.students)} comes before the split and stays whole.`),
          ...gymdesk.map(id => `GymDesk still collects for ${schoolName(id)}. The CRM charges nothing until the school switches. Until then, record what each payer pays by hand in GymDesk.`),
        ],
      };
      throw TAKE_BACK;
    });
  } catch (err) {
    if (err !== TAKE_BACK) { if (err instanceof CrmError) throw err; rethrowDb(err); }
  }
  return out!;
}

/** Save the terms staff looked at. Different from what they saw, and nothing is saved. */
export async function saveSplit(pool: SqlPool, env: ChargeEnv, actor: Actor, draft: SplitDraft, previewKey: string, now: Date): Promise<{ splitId: string; familyId: string }> {
  const today = chicagoToday(now);
  return withTx(pool, async tx => {
    const saved = await saveIn(tx, actor, draft, today);
    const charging = await chargingFor(tx, env, now, saved);
    const ahead = await lookAhead(tx, { terms: saved.family.terms.find(row => row.id === saved.splitId)!, family: saved.family, tuition: saved.tuition, charging, today });
    if (await seenKey(draft, saved, ahead) !== previewKey) throw new CrmError(409, 'preview_changed', 'Something changed since you looked. Look at it again. Nothing was saved.');
    await audit(tx, actor.email, draft.replacesId ? 'split_changed' : 'split_created', saved.splitId, saved.locationId, {
      allStudents: draft.allStudents, memberId: draft.memberId, share: draft.share, startOn: saved.startOn, ...(draft.chargeBy ? { chargeBy: draft.chargeBy } : {}), payers: draft.payers, replacesId: draft.replacesId, otherBillsGuardianId: draft.otherBillsGuardianId, owners: draft.owners,
    });
    return { splitId: saved.splitId, familyId: saved.familyId };
  }).catch(rethrowDb);
}

/** One split, when staff may see every student it is for. */
export async function splitInScope(db: Queryable, actor: Actor, splitId: string): Promise<{ terms: SplitTerms; family: FamilySplit; kids: Kid[] }> {
  const familyId = isUuid(splitId) ? (await db.query(`select family_id::text as family_id from payment_splits where id = $1`, [splitId])).rows[0]?.family_id : null;
  const family = familyId ? (await loadSplits(db, [String(familyId)])).get(String(familyId)) : undefined;
  const terms = family?.terms.find(row => row.id === splitId);
  const kids = terms ? await familyKids(db, terms.familyId) : [];
  const theirs = kids.filter(kid => !terms!.memberId || kid.id === terms!.memberId);
  if (!terms || !theirs.some(kid => canSeeLocation(actor, kid.locationId))) throw new CrmError(404, 'not_found', 'Not found.');
  return { terms, family: family!, kids };
}

const seesAll = (actor: Actor, terms: SplitTerms, kids: Kid[]) => {
  if (kids.some(kid => kid.live && (!terms.memberId || kid.id === terms.memberId) && !canSeeLocation(actor, kid.locationId))) {
    throw new CrmError(403, 'other_school', 'This split is also for a student at a school you do not have. Ask an owner to change it.');
  }
};

/** Stop splitting from the next bill. Nothing is billed after that until staff say who pays. */
export async function endSplit(pool: SqlPool, actor: Actor, splitId: string, now: Date): Promise<string> {
  const today = chicagoToday(now);
  const { terms: { familyId } } = await splitInScope(pool, actor, splitId);
  return withTx(pool, async tx => {
    await lockFamily(tx, familyId);
    const { terms, kids } = await splitInScope(tx, actor, splitId);
    seesAll(actor, terms, kids);
    if (terms.endsOn) throw new CrmError(409, 'already_ended', 'These split payments already ended.');
    const tuition = (await loadTuition(tx, familyId, today)).filter(row => covers(terms, row));
    const endsOn = earliestStart(tuition, [terms], today);
    await tx.query(`update payment_splits set ${ENDS_SQL}, ended_by = $3, ended_at = now() where id = $1`, [splitId, endsOn, actor.email]);
    await endLinks(tx, splitId);
    await audit(tx, actor.email, 'split_ended', splitId, terms.locationId, { endsOn });
    return endsOn;
  }).catch(rethrowDb);
}

/**
 * After a split ended, inside the caller's transaction: who pays all of these students' tuition
 * from now on. `change`: staff answered that before, and this takes its place for the bills that
 * have not been tried yet.
 */
async function backIn(tx: Sql, actor: Actor, splitId: string, body: Record<string, unknown>, today: string): Promise<{ family: FamilySplit; tuition: Tuition[]; terms: SplitTerms; guardianId: string | null; profileId: string | null; was: unknown }> {
  const byHand = body.byHand === true;
  const { terms: { familyId } } = await splitInScope(tx, actor, splitId);
  await lockFamily(tx, familyId);
  const { terms, family, kids } = await splitInScope(tx, actor, splitId);
  seesAll(actor, terms, kids);
  if (!terms.endsOn) throw new CrmError(409, 'not_ended', 'End the split first.');
  const again = terms.afterEnd === 'one_family_bill' && body.change === true;
  if (terms.afterEnd && !again) throw new CrmError(409, 'already_chosen', 'Somebody already chose who pays. Load the page again.');
  const was = again ? { guardianId: terms.wholeBill?.guardianId ?? null, profileId: terms.wholeBill?.profileId ?? null, at: terms.afterEndAt } : null;
  // Students who already have newer terms keep them. Terms that start later leave the bills before them here.
  const newer = family.terms.slice(0, family.terms.findIndex(row => row.id === splitId));
  const all = await loadTuition(tx, familyId, today);
  const tuition = all.filter(row => {
    const next = covers(terms, row) ? firstBillOn(row, bounds(terms, row).endsOn) : null;
    return covers(terms, row) && !newer.some(other => covers(other, row) && (!next || bounds(other, row).startOn <= next));
  });
  if (again && !tuition.length) throw new CrmError(409, 'nothing_to_change', 'There is no bill left that this would change. Load the page again.');
  const memberships = tuition.map(row => row.membershipId);
  let guardianId: string | null = null;
  let profileId: string | null = null;
  if (byHand) {
    await tx.query(`update memberships set manual_payment = true, autopay_method = null where id = any($1::uuid[])`, [memberships]);
  } else {
    guardianId = assertUuid(String(body.guardianId || ''));
    profileId = assertUuid(String(body.profileId || ''));
    if (!(await tx.query(`select 1 from guardian_families where family_id = $1 and guardian_id = $2`, [familyId, guardianId])).rowCount) throw bad('That person is not on this family.');
    const cards = (await tx.query(
      `select pp.id::text as id, pp.location_id, pp.method_type, pp.brand, pp.last4, pp.family_id is not distinct from $1::uuid as family_card, o.guardian_id::text as owner_id
         from payment_profiles pp left join payer_payment_methods o on o.payment_profile_id = pp.id and o.family_id = $1
        where pp.link_status = 'confirmed' and (pp.family_id = $1 or o.guardian_id is not null) for update of pp`, [familyId])).rows;
    const chosen = cards.find(card => card.id === profileId);
    if (!chosen || (chosen.owner_id && chosen.owner_id !== guardianId)) throw new CrmError(404, 'method_not_found', 'That payment method does not belong to this parent.');
    if (tuition.some(row => row.merchantLocationId !== chosen.location_id)) throw new CrmError(409, 'other_school', 'That payment method is saved at another school. Choose paid by hand, or save one for this school first.');
    const unknown = cards.filter(card => card.family_card && !card.owner_id && card.id !== profileId && card.location_id === chosen.location_id);
    if (unknown.length) {
      throw new CrmError(409, 'whose_card', 'Say whose the other saved payment methods are first, so the bill never goes to the wrong parent.', {
        methods: unknown.map(card => ({ id: card.id, label: savedMethodLabel(card.brand == null ? null : String(card.brand), card.last4 == null ? null : String(card.last4), card.method_type === 'bank' ? 'bank' : 'card') })),
      });
    }
    // Each method stays its owner's, and only its owner sees it. The bill is told who pays, never which card is the family's.
    await assignMethodOnce(tx, familyId, profileId, guardianId, actor.email);
    await tx.query(
      `update payer_payment_methods o set is_default = o.payment_profile_id = $3 from payment_profiles pp where pp.id = o.payment_profile_id and o.family_id = $1 and o.guardian_id = $2 and pp.location_id = $4`,
      [familyId, guardianId, profileId, chosen.location_id]);
    await tx.query(`update memberships set payment_profile_id = $2, manual_payment = false, autopay_method = $3 where id = any($1::uuid[])`, [memberships, profileId, chosen.method_type === 'bank' ? 'bank' : 'card']);
  }
  await tx.query(
    `update payment_splits set after_end = 'one_family_bill', after_end_by = $2, after_end_at = now(), whole_bill_guardian_id = $3, whole_bill_profile_id = $4,
            whole_bill_agreed_on = $5::date, whole_bill_recorded_by = $6 where id = $1`,
    [splitId, actor.email, guardianId, profileId, guardianId ? String(body.agreedOn || today) : null, guardianId ? actor.email : null]);
  return { family: (await loadSplits(tx, [familyId])).get(familyId)!, tuition: all, terms, guardianId, profileId, was };
}

/** `was` is the answer it takes the place of, so two people changing it at once do not undo each other unseen. */
const choiceKey = (body: Record<string, unknown>, ahead: Ahead, was: unknown) => sha256(JSON.stringify([body.byHand === true, body.byHand === true ? null : [body.guardianId, body.profileId], otherKey(ahead), was]));

/** The next bill of every student after this choice, with nothing saved. */
export async function previewChoice(pool: SqlPool, env: ChargeEnv, actor: Actor, splitId: string, body: Record<string, unknown>, now: Date) {
  const today = chicagoToday(now);
  const charging = await schoolsCharging(pool, env, now);
  let out: { previewKey: string; otherBills: WholeAhead[] } | undefined;
  try {
    await withTx(pool, async tx => {
      const { family, tuition, was } = await backIn(tx, actor, splitId, body, today);
      const ahead = await lookAhead(tx, { terms: null, family, tuition, charging, today });
      out = { previewKey: await choiceKey(body, ahead, was), otherBills: ahead.otherBills };
      throw TAKE_BACK;
    });
  } catch (err) {
    if (err !== TAKE_BACK) { if (err instanceof CrmError) throw err; rethrowDb(err); }
  }
  return out!;
}

/**
 * After a split ended: one bill for the family again. Somebody agreed to pay the whole price with
 * a method of their own, or it is paid by hand. The other payer's cards never pay it, and the
 * bills of students who were not in this split stay with whoever pays them now.
 */
export async function backToOneBill(pool: SqlPool, env: ChargeEnv, actor: Actor, splitId: string, body: Record<string, unknown>, now: Date): Promise<void> {
  const today = chicagoToday(now);
  const charging = await schoolsCharging(pool, env, now);
  if (body.byHand !== true) {
    const agreedOn = String(body.agreedOn || '');
    if (body.agreed !== true || !/^\d{4}-\d{2}-\d{2}$/.test(agreedOn) || agreedOn > today) throw bad('Say when this parent agreed to pay the full price.', 'agreement_needed');
  }
  await withTx(pool, async tx => {
    const { family, tuition, terms, guardianId, profileId, was } = await backIn(tx, actor, splitId, body, today);
    const ahead = await lookAhead(tx, { terms: null, family, tuition, charging, today });
    if (body.previewKey !== await choiceKey(body, ahead, was)) throw new CrmError(409, 'preview_changed', 'Look at the next charges first, then save. Nothing was saved.');
    await audit(tx, actor.email, was ? 'split_whole_payer_changed' : 'split_back_to_one_bill', splitId, terms.locationId, { byHand: body.byHand === true, guardianId, profileId, ...(was ? { was } : {}), nextCharges: ahead.otherBills.map(({ scheduleId, dueOn, totalCents, payerId, chargeOn }) => ({ scheduleId, dueOn, totalCents, payerId, chargeOn })) });
  }).catch(rethrowDb);
}

/**
 * Who pays the family's bills that are not split. They are charged only after that person agrees.
 * A bill staff answered when a split ended is not one of these: backToOneBill() changes who pays it.
 */
export async function setOtherBills(pool: SqlPool, actor: Actor, splitId: string, guardianId: string | null, now: Date): Promise<void> {
  const today = chicagoToday(now);
  await withTx(pool, async tx => {
    const { terms: { familyId } } = await splitInScope(tx, actor, splitId);
    await lockFamily(tx, familyId);
    const { terms, family, kids } = await splitInScope(tx, actor, splitId);
    if (kids.some(kid => kid.live && !canSeeLocation(actor, kid.locationId))) throw new CrmError(403, 'other_school', 'This family has a student at a school you do not have. Ask an owner to change this.');
    if (guardianId && !terms.payers.some(payer => payer.guardianId === guardianId && payer.inFamily)) throw bad('Only one of the two payers can pay the other bills.');
    if (family.otherBillsTermsId !== splitId) throw new CrmError(409, 'changed', 'These split payments changed. Load the page again.');
    const { otherBills } = await lookAhead(tx, { terms: null, family, tuition: await loadTuition(tx, familyId, today), charging: () => true, today });
    if (!otherBills.some(bill => bill.decidedBy === 'other_bills')) {
      const chosen = otherBills.some(bill => bill.decidedBy === 'choice');
      throw new CrmError(409, 'nothing_to_change', `This would not change who pays any bill, so nothing was saved.${chosen ? ' Press Change who pays.' : ''}`);
    }
    // One answer for the family, whichever terms are asked first.
    await tx.query(`update payment_splits set other_bills_guardian_id = case when id = $2 then $3::uuid end where family_id = $1 and (id = $2 or other_bills_guardian_id is not null)`, [familyId, splitId, guardianId]);
    await endLinks(tx, splitId);
    await audit(tx, actor.email, 'split_other_bills', splitId, terms.locationId, { guardianId, was: family.otherBillsGuardianId });
  }).catch(rethrowDb);
}

const assignMethodOnce = (tx: Sql, familyId: string, profileId: string, guardianId: string, by: string) => tx.query(
  `insert into payer_payment_methods (payment_profile_id, family_id, guardian_id, is_default, assigned_by) values ($1, $2, $3, false, $4) on conflict (payment_profile_id, family_id) do nothing`,
  [profileId, familyId, guardianId, by]);

export { audit as auditSplit, covers, isLive, payerMethodAt };
