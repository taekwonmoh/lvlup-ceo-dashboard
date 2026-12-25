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
import { schoolName } from './payment-followup.ts';
import type { Queryable } from './payment-link.ts';
import { loadMerchantFee, savedMethodLabel } from './pos-method.ts';
import { assertUuid, isUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import {
  loadSplits, payerMethodAt, payerReady, realEmail, shareCents, type AgreedTerm, type FamilySplit, type Slot, type SplitPayer, type SplitTerms,
} from './split-terms.ts';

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
  priceOn: (day: string) => number;
  priceChangesOn: string | null;
};

const TUITION_SQL = `
  select s.id::text as id, ms.id::text as membership_id, s.location_id, s.merchant_location_id, s.plan_name, s.billing_cadence, s.amount_cents, s.discount_bps,
         s.rate_2027_cents, s.rate_effective_on::text as rate_effective_on, s.crm_next_bill_on::text as crm_next_bill_on, s.gymdesk_next_bill_on::text as gymdesk_next_bill_on,
         ms.anchor_day, ms.status::text as status, kid.ids, kid.names,
         exists (select 1 from holds h where h.membership_id = ms.id and h.status::text in ('approved', 'active') and h.start_on <= $2::date and (h.end_on is null or h.end_on >= $2::date)) as held,
         (select max(i.bill_date)::text from recurring_billing_items i
           where i.schedule_id = s.id and i.status not in ('settled', 'waived') and (i.live_claim or i.needs_staff)) as open_to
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
  /** The next price the CRM already knows. */
  changes: Array<{ on: string; priceCents: number; shareCents: number }>;
};

export function payerBills(terms: SplitTerms, slot: Slot, tuition: Tuition[]): PayerBill[] {
  return tuition.filter(row => covers(terms, row)).flatMap(row => {
    const on = firstBillOn(row, terms.startOn);
    if (!on || (terms.endsOn && on >= terms.endsOn)) return [];
    const shares = (day: string) => { const cents = row.priceOn(day); return { priceCents: cents, shareCents: shareCents(terms, cents)[slot - 1] }; };
    const now = shares(on);
    const later = row.priceChangesOn && row.priceChangesOn > on ? firstBillOn(row, row.priceChangesOn) : null;
    const then = later ? { on: later, ...shares(later) } : null;
    return [{ tuition: row, on, ...now, otherCents: now.priceCents - now.shareCents, changes: then && then.priceCents !== now.priceCents ? [then] : [] }];
  });
}

export type PayerState = 'by_hand' | 'nothing_to_pay' | 'needs_method' | 'needs_agreement' | 'needs_date' | 'ready';

/** What is still missing before this payer is charged by itself, over everything they pay. */
export function payerState(payer: SplitPayer, bills: PayerBill[], today: string): PayerState {
  if (payer.byHand) return 'by_hand';
  const missing = bills.filter(bill => bill.shareCents > 0).map(bill => payerReady(payer, {
    membershipId: bill.tuition.membershipId, cadence: bill.tuition.cadence, merchantLocationId: bill.tuition.merchantLocationId,
    dueOn: bill.on, cents: bill.shareCents, on: [today, bill.on].sort()[1],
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
    return `${money(bill.shareCents)} ${everyWords(bill.tuition.cadence)}, my ${percent == null || input.short ? '' : `${percent}% `}share of ${who}${later}${known ? `, starting ${longDay(bill.on)}` : ''}`;
  });
  const feeText = feeWords(bills, input.fees);
  const text = [
    `I agree that ${listed([...new Set(bills.map(bill => schoolName(bill.tuition.locationId)))])} may charge the card or bank account I choose ${says.join('; and ')}.`,
    'The amount can change only if the price changes, and the school will tell me first.',
    known ? '' : 'The school will tell me the first charge date before anything is charged.',
    feeText,
  ].filter(Boolean).join(' ');
  const terms = bills.flatMap(bill => [{ on: bill.on, priceCents: bill.priceCents, shareCents: bill.shareCents }, ...bill.changes].map((price): AgreedTerm => ({
    membershipId: bill.tuition.membershipId, cadence: bill.tuition.cadence || '', from: price.on, priceCents: price.priceCents, shareCents: price.shareCents,
  })));
  const firstChargeOn = known ? bills.map(bill => bill.on).sort()[0] : null;
  return { text, feeText, terms, firstChargeOn, key: await sha256(JSON.stringify([input.terms.id, input.slot, text, terms])) };
}

/** Save that a payer agreed. What they agreed to for another plan of the same split stays. */
export async function saveAgreement(tx: Sql, input: {
  terms: SplitTerms; payer: SplitPayer; agreement: Agreement; profileId: string | null; methodLabel: string; how: 'portal' | 'setup_link' | 'staff_in_person'; by: string; on: string;
}): Promise<void> {
  const open = (await tx.query(`select 1 from payment_splits where id = $1 and ends_on is null for share`, [input.terms.id])).rowCount;
  if (!open) throw new CrmError(409, 'terms_changed', 'These payments changed. Load the page again.');
  const mine = new Set(input.agreement.terms.map(term => term.membershipId));
  const before = input.payer.agreement;
  const kept = (before?.terms || []).filter(term => !mine.has(term.membershipId));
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
  const owners = (Array.isArray(body.owners) ? body.owners as Array<Record<string, unknown>> : []).slice(0, 40).filter(row => row?.guardianId)
    .map(row => ({ profileId: assertUuid(String(row.profileId || '')), guardianId: String(row.guardianId) }));
  if (owners.some(row => !ids.includes(row.guardianId))) throw bad('A card can only belong to one of the two payers.');
  const other = body.otherBillsGuardianId ? String(body.otherBillsGuardianId) : null;
  if (other && !ids.includes(other)) throw bad('Only one of the two payers can pay the other bills.');
  return {
    memberId: assertUuid(String(body.memberId || '')), allStudents: body.allStudents === true,
    payers: [{ guardianId: ids[0], byHand: payers[0].byHand === true }, { guardianId: ids[1], byHand: payers[1].byHand === true }],
    share, startOn, otherBillsGuardianId: other, owners, replacesId: body.replacesId ? assertUuid(String(body.replacesId)) : null,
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

const overlaps = (a: { memberId: string | null }, b: { memberId: string | null }) => !a.memberId || !b.memberId || a.memberId === b.memberId;
const isLive = (terms: SplitTerms) => !terms.endsOn || !terms.afterEnd;

/** The first bill new terms can cover. Bills already open keep the terms they were made with. */
function earliestStart(tuition: Tuition[], older: SplitTerms[], today: string): string {
  const floor = tuition.flatMap(row => row.openTo || []).sort().at(-1) || null;
  const next = tuition.flatMap(row => firstBillOn(row, floor && addDays(floor, 1)) || []).sort()[0];
  return [next || (floor ? addDays(floor, 1) : today), ...older.map(terms => terms.endsOn || terms.startOn)].sort().at(-1)!;
}

type Saved = { splitId: string; startOn: string; familyId: string; locationId: string; tuition: Tuition[]; family: FamilySplit };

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
  if (addresses(one).some(email => addresses(two).includes(email))) {
    throw new CrmError(409, 'same_address', `${one.first_name} and ${two.first_name} have the same email on file. Remove it from one of them first, so each gets only their own mail.`);
  }

  const earliest = earliestStart(tuition, older, today);
  // Nothing may be left between terms that ended and the new ones: such a bill would go whole to somebody.
  const waiting = older.filter(terms => terms.endsOn && !terms.afterEnd).map(terms => terms.endsOn!).sort()[0];
  const startOn = waiting || draft.startOn || earliest;
  if (!waiting && startOn < earliest) throw new CrmError(409, 'too_early', `Bills before ${longDay(earliest)} are already made. Start on that day or later.`, { earliest });
  if (waiting && draft.startOn && draft.startOn !== waiting) throw new CrmError(409, 'too_late', `The last split ended on ${longDay(waiting)}, so the new one starts there.`, { earliest: waiting });

  if (older.some(terms => terms.startOn > startOn)) throw new CrmError(409, 'too_early', 'Newer split payments start after that day. End those first.');

  if (old) {
    await tx.query(`update payment_splits set ends_on = $2::date, after_end = 'replaced', after_end_by = $3, after_end_at = now(), ended_by = $3, ended_at = now() where id = $1`, [old.id, startOn, actor.email]);
    await endLinks(tx, old.id);
  }
  const splitId = String((await tx.query(
    `insert into payment_splits (family_id, member_id, location_id, share_kind, first_percent, fixed_slot, fixed_cents, start_on, replaces_id, other_bills_guardian_id, created_by, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8::date, $9, $10, $11, clock_timestamp()) returning id::text as id`,
    [kid.familyId, wanted.memberId, kid.locationId, draft.share.kind, draft.share.kind === 'percent' ? draft.share.firstPercent : null,
      draft.share.kind === 'fixed' ? draft.share.slot : null, draft.share.kind === 'fixed' ? draft.share.cents : null, startOn, old?.id ?? null, draft.otherBillsGuardianId, actor.email],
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

type Ahead = { bills: BillAhead[]; stayWhole: Array<{ students: string[]; dueOn: string; priceCents: number }>; otherBills: Array<{ students: string[]; dueOn: string; priceCents: number; methodLabel: string | null; reasonText: string | null }> };

async function lookAhead(db: Queryable, input: { terms: SplitTerms; tuition: Tuition[]; charging: (locationId: string) => boolean; today: string }): Promise<Ahead> {
  const { terms, tuition, today } = input;
  const days = tuition.flatMap(row => { const mine = covers(terms, row); const on = firstBillOn(row, mine ? terms.startOn : null); return on ? [{ row, mine, on }] : []; });
  const lines = new Map<string, PlanLine>();
  for (const on of new Set(days.map(day => day.on))) {
    const plan = await planBillingRun(db, { on: [today, on].sort()[1], since: today, locationIds: [...LOCATION_IDS], scheduleIds: tuition.map(row => row.scheduleId) });
    for (const line of plan.lines) if (line.kind === 'due' && line.dueOn === on && days.some(day => day.on === on && day.row.scheduleId === line.scheduleId)) lines.set(line.scheduleId, line);
  }
  const out: Ahead = { bills: [], stayWhole: [], otherBills: [] };
  for (const { row, mine, on } of days) {
    const line = lines.get(row.scheduleId);
    const priceCents = line?.priceCents ?? row.priceOn(on);
    const collector = input.charging(row.locationId) ? 'crm' as const : 'gymdesk' as const;
    if (!mine) {
      out.otherBills.push({ students: row.firstNames, dueOn: on, priceCents, methodLabel: line?.method?.label ?? null, reasonText: line && line.action !== 'charge' ? reasonText(line.reason) || null : null });
      continue;
    }
    const before = firstBillOn(row, null);
    if (before && before < on) out.stayWhole.push({ students: row.firstNames, dueOn: before, priceCents: row.priceOn(before) });
    out.bills.push({
      scheduleId: row.scheduleId, students: row.firstNames, planName: row.planName, schoolId: row.locationId, every: everyWords(row.cadence), dueOn: on, collector,
      priceCents, creditCents: line?.creditCents ?? 0, tuitionCents: line?.tuitionCents ?? priceCents,
      reasonText: line && line.action !== 'split' && line.reason ? reasonText(line.reason) : null,
      shares: (line?.split?.shares || []).map(share => {
        const payer = terms.payers.find(found => found.slot === share.slot)!;
        const charged = collector === 'crm' && !!share.method && line!.action === 'split';
        const who = payer.firstName || payer.name;
        const text = share.reason === 'pays_by_hand' ? `${who} pays ${money(share.amountCents)} by hand. Record it when it comes in.`
          : charged ? `${who}'s ${money(share.amountCents)} will be charged to ${share.method!.label}.`
            : collector === 'gymdesk' ? `${who} pays ${money(share.amountCents)}. The CRM does not charge it yet.`
              : `${who}'s ${money(share.amountCents)} will NOT be charged. ${reasonText(share.reason)} It will be on the unpaid list.`.replace('  ', ' ');
        return { slot: share.slot, name: payer.name, amountCents: share.amountCents, feeCents: share.feeCents, totalCents: share.totalCents, charged, methodLabel: share.method?.label ?? null, reason: share.reason, text };
      }),
    });
  }
  return out;
}

const TAKE_BACK = Symbol('take back');

const seenKey = (draft: SplitDraft, saved: Saved, ahead: Ahead) => sha256(JSON.stringify([
  { ...draft, startOn: null }, saved.startOn, ahead.bills.map(bill => [bill.scheduleId, bill.dueOn, bill.tuitionCents, bill.collector, bill.reasonText, bill.shares.map(share => [share.slot, share.amountCents, share.totalCents, share.charged, share.methodLabel])]),
]));

/** Everything saving these terms would do, with nothing saved. */
export async function previewSplit(pool: SqlPool, env: ChargeEnv, actor: Actor, draft: SplitDraft, now: Date) {
  const today = chicagoToday(now);
  const charging = await schoolsCharging(pool, env, now);
  let out: Record<string, unknown> | undefined;
  try {
    await withTx(pool, async tx => {
      const saved = await saveIn(tx, actor, draft, today);
      const terms = saved.family.terms.find(row => row.id === saved.splitId)!;
      const ahead = await lookAhead(tx, { terms, tuition: saved.tuition, charging, today });
      const gymdesk = [...new Set(ahead.bills.filter(bill => bill.collector === 'gymdesk').map(bill => bill.schoolId))];
      out = {
        previewKey: await seenKey(draft, saved, ahead), startOn: saved.startOn, ...ahead,
        notes: [
          ...ahead.stayWhole.map(bill => `The ${longDay(bill.dueOn)} bill for ${listed(bill.students)} comes before the split and stays whole.`),
          ...gymdesk.map(id => `GymDesk still collects for ${schoolName(id)}. The CRM charges nothing until the school switches. Until then, record what each payer pays by hand in GymDesk.`),
          ...ahead.otherBills.filter(bill => bill.reasonText).map(bill => `${listed(bill.students)}'s bill on ${longDay(bill.dueOn)} is not split. ${bill.reasonText}`),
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
  const charging = await schoolsCharging(pool, env, now);
  return withTx(pool, async tx => {
    const saved = await saveIn(tx, actor, draft, today);
    const ahead = await lookAhead(tx, { terms: saved.family.terms.find(row => row.id === saved.splitId)!, tuition: saved.tuition, charging, today });
    if (await seenKey(draft, saved, ahead) !== previewKey) throw new CrmError(409, 'preview_changed', 'Something changed since you looked. Look at it again. Nothing was saved.');
    await audit(tx, actor.email, draft.replacesId ? 'split_changed' : 'split_created', saved.splitId, saved.locationId, {
      allStudents: draft.allStudents, memberId: draft.memberId, share: draft.share, startOn: saved.startOn, payers: draft.payers, replacesId: draft.replacesId, otherBillsGuardianId: draft.otherBillsGuardianId, owners: draft.owners,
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
    await tx.query(`update payment_splits set ends_on = $2::date, ended_by = $3, ended_at = now() where id = $1`, [splitId, endsOn, actor.email]);
    await endLinks(tx, splitId);
    await audit(tx, actor.email, 'split_ended', splitId, terms.locationId, { endsOn });
    return endsOn;
  }).catch(rethrowDb);
}

/**
 * After a split ended: one bill for the family again. Somebody agreed to pay the whole price with
 * a method of their own, or it is paid by hand. The other payer's cards never pay it.
 */
export async function backToOneBill(pool: SqlPool, actor: Actor, splitId: string, body: Record<string, unknown>, now: Date): Promise<void> {
  const today = chicagoToday(now);
  const { terms: { familyId } } = await splitInScope(pool, actor, splitId);
  const byHand = body.byHand === true;
  await withTx(pool, async tx => {
    await lockFamily(tx, familyId);
    const { terms, family, kids } = await splitInScope(tx, actor, splitId);
    seesAll(actor, terms, kids);
    if (!terms.endsOn) throw new CrmError(409, 'not_ended', 'End the split first.');
    if (terms.afterEnd) throw new CrmError(409, 'already_chosen', 'Somebody already chose who pays. Load the page again.');
    // Students who already have newer terms keep them.
    const newer = family.terms.slice(0, family.terms.findIndex(row => row.id === splitId));
    const tuition = (await loadTuition(tx, familyId, today)).filter(row => covers(terms, row) && !newer.some(next => covers(next, row)));
    const memberships = tuition.map(row => row.membershipId);
    let guardianId: string | null = null;
    let profileId: string | null = null;
    if (byHand) {
      await tx.query(`update memberships set manual_payment = true, autopay_method = null where id = any($1::uuid[])`, [memberships]);
    } else {
      guardianId = assertUuid(String(body.guardianId || ''));
      profileId = assertUuid(String(body.profileId || ''));
      const agreedOn = String(body.agreedOn || '');
      if (body.agreed !== true || !/^\d{4}-\d{2}-\d{2}$/.test(agreedOn) || agreedOn > today) throw bad('Say when this parent agreed to pay the full price.', 'agreement_needed');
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
      await assignMethodOnce(tx, familyId, profileId, guardianId, actor.email);
      // The other payer's methods stay theirs and leave the family's bills.
      const others = cards.filter(card => card.family_card && card.owner_id && card.owner_id !== guardianId).map(card => card.id);
      if (others.length) await tx.query(`update payment_profiles set family_id = null, is_default = false where id = any($1::uuid[])`, [others]);
      await tx.query(`update payment_profiles set is_default = false where family_id = $1 and location_id = $2 and id <> $3`, [familyId, chosen.location_id, profileId]);
      await tx.query(`update payment_profiles set family_id = $2, is_default = true where id = $1`, [profileId, familyId]);
      await tx.query(`update memberships set payment_profile_id = $2, manual_payment = false, autopay_method = $3 where id = any($1::uuid[])`, [memberships, profileId, chosen.method_type === 'bank' ? 'bank' : 'card']);
      await tx.query(`update payment_splits set other_bills_guardian_id = $2 where family_id = $1 and id <> $3 and (ends_on is null or after_end is null)`, [familyId, guardianId, splitId]);
    }
    await tx.query(
      `update payment_splits set after_end = 'one_family_bill', after_end_by = $2, after_end_at = now(), whole_bill_guardian_id = $3, whole_bill_profile_id = $4,
              whole_bill_agreed_on = $5::date, whole_bill_recorded_by = $6 where id = $1`,
      [splitId, actor.email, guardianId, profileId, guardianId ? String(body.agreedOn) : null, guardianId ? actor.email : null]);
    await audit(tx, actor.email, 'split_back_to_one_bill', splitId, terms.locationId, { byHand, guardianId, profileId });
  }).catch(rethrowDb);
}

const assignMethodOnce = (tx: Sql, familyId: string, profileId: string, guardianId: string, by: string) => tx.query(
  `insert into payer_payment_methods (payment_profile_id, family_id, guardian_id, is_default, assigned_by) values ($1, $2, $3, false, $4) on conflict (payment_profile_id, family_id) do nothing`,
  [profileId, familyId, guardianId, by]);

export { audit as auditSplit, covers, isLive, payerMethodAt };
