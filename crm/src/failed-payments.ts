/**
 * Failed payments: tuition that did not go through or that a person has to decide about.
 *
 *   GET  /v1/billing/failed-payments
 *   POST /v1/billing/failed-payments/:id/retry     try it again with the next morning run
 *   POST /v1/billing/failed-payments/:id/resolve   close an old failed payment
 *
 * The rows are the bills of the daily run, the same ones the Billing run page and Card rescue
 * show. A charge with no clear answer is on the same page under "Charges to check", so it is
 * counted here and not listed twice. Failed payments saved before the daily run existed
 * (billing_dunning) are listed too. Nothing tries those again, so they can only be closed.
 *
 * Nothing here charges a card. An owner gets what "Charge now" would take for a failed bill, and the
 * button sends it to the Billing run route (POST /v1/admin/billing/items/:id/retry), which checks it all again.
 */
import { mayChargeBills } from './billing-actions.ts';
import { nextRun, schoolsCharging } from './billing-next-run.ts';
import { billsWaiting, tryNextRun } from './billing-waiting.ts';
import { REASON_TEXT, type ChargeOffer } from './billing-words.ts';
import { canSeeLocation, type Actor } from './auth.ts';
import { retryLabel } from './card-rescue.ts';
import { LOCATION_IDS } from './automations.ts';
import { loadBillingConfig, type PlanLine } from './billing-plan.ts';
import type { RecurringBillingEnv } from './daily-recurring-billing.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { unpaidGymdeskFailures } from './gymdesk-unpaid.ts';
import { ownCardsSql } from './payer-scope.ts';
import { importedCentsSql, importedCoversSql } from './payments-ledger.ts';
import { rethrowDb, type SqlPool } from './query.ts';
import { assertMayCloseDeclined, assertSwitch, mayCloseDeclined } from './staff-access.ts';

export type FailedPayment = {
  id: string;
  /**
   * bill: tried and failed. waiting: nobody has decided what to do with it yet. old: from before the daily run.
   * share: one payer's part of a split bill. Its actions are at /v1/billing/shares/:id.
   */
  kind: 'bill' | 'waiting' | 'old' | 'share';
  memberId: string | null;
  familyId: string | null;
  memberName: string;
  locationId: string;
  planName: string;
  dueOn: string | null;
  amountCents: number | null;
  reason: string;
  attempt: number;
  /** What happens next, in plain words. */
  nextText: string;
  note: string | null;
  canRetry: boolean;
  /** What is past due of it now. 0 while it may be paid already, and for a row that only asks a question. */
  owedCents: number;
  /** Its follow-up case, for the card link, notes, and closing it. */
  rescueId: string | null;
  followupNote: string | null;
  /** The cardholder disputed it. Answered in Authorize.net, and nobody is called about it. */
  disputed: boolean;
  /** Whose share it is. Only on kind share. */
  payerName?: string;
  payerGuardianId?: string;
  /**
   * What an owner would charge by saying yes to this bill now: the same offer the Billing run page shows.
   * Only on kind bill, only for a login that may charge, and only while the bill can be charged.
   */
  chargeNow?: ChargeOffer;
  /** What GymDesk shows for it. The page sends these back with the charge, so the server knows what the person saw. */
  gymdeskShows?: PlanLine['gymdeskShows'];
  gymdeskPaid?: PlanLine['gymdeskPaid'];
};

export type PastDueSchool = { cents: number; count: number; families: number };

/** One family on the Payments to fix page. Today counts these. */
export type FixCard = {
  key: string;
  familyId: string | null;
  memberId: string | null;
  names: string;
  locationId: string;
  locationIds: string[];
  /** declined: a card or bank account was tried and said no. expired: every saved card is past its date. look: somebody has to answer something first. */
  group: 'declined' | 'expired' | 'look';
  owedCents: number;
  paymentIds: string[];
  /** Charges with no clear answer. They are answered on the same page, under Charges to check. */
  unclearCount: number;
  /** Follow-ups that belong to no bill on the list. */
  cases: OpenCase[];
  contact: PayingParent | null;
};

type OpenCase = {
  id: string; itemId: string | null; dunningId: string | null; memberId: string | null; familyId: string | null; memberName: string; locationId: string;
  amountCents: number; declinedOn: string | null; reason: string; followupNote: string | null;
};

export type PayingParent = { name: string; phone: string | null; email: string | null; /** Asked not to be texted. */ noTexts: boolean };

/** While one of these is asked about a bill, the family may have paid it, or nobody owes it. */
const MAYBE_PAID = new Set<string>([
  'gymdesk_payment', 'crm_payment', 'gymdesk_also_paid', 'gymdesk_during_hold', 'other_plan_charged', 'gymdesk_unclear', 'payment_month_unclear', 'paid_ahead', 'other_payer_paid_whole', 'other_school_payment',
  'charge_unanswered', 'two_schedules', 'plan_replaced', 'payment_refunded', 'payment_disputed',
]);

/** What a bill adds to Past due: its amount, less what came in since. Nothing while it may be paid. */
function owedOf(bill: { reason: string | null; totalCents: number; gymdeskPaid: unknown[]; paidSinceCents?: number; paidSince?: boolean }): number {
  if (bill.paidSince || bill.gymdeskPaid.length || MAYBE_PAID.has(bill.reason || '')) return 0;
  return Math.max(0, bill.totalCents - (bill.paidSinceCents || 0));
}

/** Cash and check families inside their few days are not a problem yet. */
const isAlert = (line: { reason: string | null }) => line.reason !== 'pays_in_person';

async function oldFailures(pool: SqlPool, locationIds: string[], familyId: string | null): Promise<FailedPayment[]> {
  return (await pool.query(
    `select d.id::text as id, d.member_id::text as member_id, m.family_id::text as family_id, d.location_id, d.amount_cents, d.attempt,
            d.first_failed_on::text as failed_on, coalesce(d.decline_reason, 'Declined.') as reason, btrim(concat_ws(' ', m.first_name, m.last_name)) as name,
            -- Paid since, here or in GymDesk. Nothing closes these by itself, so they stay on the list and are not counted as owed.
            (exists (select 1 from manual_payments p where p.member_id = d.member_id and p.status = 'paid' and p.entry_type = 'payment' and p.paid_on >= d.first_failed_on
                       and p.amount_cents * 10 >= d.amount_cents * 9)
             or exists (select 1 from imported_payments p where p.member_id = d.member_id and p.paid_on >= d.first_failed_on and ${importedCoversSql('p')}
                       and ${importedCentsSql('p')} * 10 >= d.amount_cents * 9)) as paid_since
       from billing_dunning d left join members m on m.id = d.member_id
      where d.status = 'open' and d.location_id = any($1::text[]) and ($2::uuid is null or m.family_id = $2::uuid)
      order by d.first_failed_on, d.id`,
    [locationIds, familyId],
  )).rows.map(row => ({
    id: row.id, kind: 'old' as const, memberId: row.member_id, familyId: row.family_id, memberName: row.name || 'Member not known', locationId: row.location_id, planName: '',
    dueOn: row.failed_on, amountCents: row.amount_cents == null ? null : Number(row.amount_cents), reason: row.reason, attempt: Number(row.attempt || 0),
    nextText: 'Not tried again by itself', note: row.paid_since ? 'A payment for about this much came in since. Look at the profile, then mark it resolved.' : null, canRetry: false,
    owedCents: row.paid_since ? 0 : Number(row.amount_cents) || 0, ...NO_CASE,
  }));
}

/** Filled in at the end, for the rows that have them. */
const NO_CASE = { rescueId: null, followupNote: null, disputed: false };

/** Open follow-ups. One whose bill is paid or closed has nothing left to follow up. */
async function openCases(pool: SqlPool, locationIds: string[], familyId: string | null): Promise<OpenCase[]> {
  return (await pool.query(
    `select r.id::text as id, r.recurring_item_id::text as item_id, r.dunning_id::text as dunning_id, r.member_id::text as member_id, coalesce(r.family_id, m.family_id)::text as family_id,
            btrim(concat_ws(' ', m.first_name, m.last_name)) as name, r.location_id, r.amount_cents, r.declined_on::text as declined_on, r.decline_reason, r.followup_note
       from declined_card_rescues r
       left join members m on m.id = r.member_id
       left join recurring_billing_items i on i.id = r.recurring_item_id
      where r.status in ('open', 'card_updated') and r.location_id = any($1::text[]) and coalesce(i.status, '') not in ('charged', 'settled', 'waived')
        and ($2::uuid is null or coalesce(r.family_id, m.family_id) = $2::uuid)
      order by r.declined_on, r.id`,
    [locationIds, familyId],
  )).rows.map(row => ({
    id: String(row.id), itemId: row.item_id, dunningId: row.dunning_id, memberId: row.member_id, familyId: row.family_id, memberName: row.name || 'Member not known', locationId: String(row.location_id),
    amountCents: Number(row.amount_cents) || 0, declinedOn: row.declined_on, reason: row.decline_reason || 'Declined.', followupNote: row.followup_note,
  }));
}

/**
 * Who to call about a family's payments: the parent who pays, or the first one with a phone. Asked
 * for only after the login passed the Billing check of this page. `owes`: the parents whose own
 * payments these are. Two parents who each pay their own part are never called for each other.
 */
export async function payingParents(pool: SqlPool, familyIds: string[], owes: string[] | null = null): Promise<Map<string, PayingParent>> {
  if (!familyIds.length) return new Map();
  return new Map((await pool.query(
    `select distinct on (gf.family_id) gf.family_id::text as family_id, btrim(concat_ws(' ', g.first_name, g.last_name)) as name, nullif(btrim(g.phone), '') as phone, nullif(btrim(g.email), '') as email,
            exists (select 1 from message_suppressions s where s.channel = 'sms' and right(regexp_replace(s.address, '\\D', '', 'g'), 10) = right(regexp_replace(g.phone, '\\D', '', 'g'), 10)) as no_texts
       from guardian_families gf join guardians g on g.id = gf.guardian_id
      where gf.family_id = any($1::uuid[]) and ($2::uuid[] is null or g.id = any($2::uuid[]) or not ${ownCardsSql('gf.family_id')})
      order by gf.family_id, (gf.role = 'payer') desc, (nullif(btrim(g.phone), '') is null), g.id`,
    [familyIds, owes],
  )).rows.map(row => [String(row.family_id), { name: String(row.name || ''), phone: row.phone, email: row.email, noTexts: row.no_texts === true }]));
}

/** Students on autopay whose family has only expired cards. The next charge will fail. */
async function expiredCards(pool: SqlPool, locationIds: string[], today: string, familyId: string | null = null) {
  return (await pool.query(
    `select m.family_id::text as family_id, min(m.id::text) as member_id, min(m.location_id) as location_id, array_agg(distinct m.location_id) as location_ids,
            string_agg(btrim(concat_ws(' ', m.first_name, m.last_name)), ', ' order by m.first_name, m.id) as names
       from members m
       join (select f.family_id, bool_and(pp.exp_month is not null and pp.exp_year is not null
                      and (make_date(pp.exp_year::int, pp.exp_month::int, 1) + interval '1 month')::date <= $2::date) as all_expired
               from (select id as profile_id, family_id from payment_profiles where family_id is not null
                     union select profile_id, family_id from payment_profile_links) f
               join payment_profiles pp on pp.id = f.profile_id and pp.link_status = 'confirmed' and pp.payment_profile_id is not null
              group by 1) cards on cards.family_id = m.family_id and cards.all_expired
      where m.location_id = any($1::text[]) and m.status::text = 'active' and ($3::uuid is null or m.family_id = $3::uuid)
        and not exists (select 1 from payment_splits sp where sp.family_id = m.family_id and (sp.ends_on is null or sp.after_end is null))
        and exists (select 1 from membership_members mm join memberships ms on ms.id = mm.membership_id
                     where mm.member_id = m.id and ms.status::text in ('active', 'past_due') and not ms.manual_payment)
      group by m.family_id order by 4`,
    [locationIds, today, familyId],
  )).rows.map(row => ({ familyId: String(row.family_id), memberId: String(row.member_id), memberName: String(row.names), locationId: String(row.location_id), locationIds: row.location_ids as string[] }));
}

/** The same for one payer of a split payment, whose own cards have all expired. */
async function expiredPayerCards(pool: SqlPool, locationIds: string[], today: string, familyId: string | null = null) {
  return (await pool.query(
    `select o.family_id::text as family_id, o.guardian_id::text as guardian_id, btrim(concat_ws(' ', g.first_name, g.last_name)) as payer_name, s.member_id, s.location_id, s.name
       from payer_payment_methods o join payment_profiles pp on pp.id = o.payment_profile_id and pp.link_status = 'confirmed' and pp.payment_profile_id is not null
       join guardians g on g.id = o.guardian_id
       join lateral (select m.id::text as member_id, m.location_id, btrim(concat_ws(' ', m.first_name, m.last_name)) as name from members m
                      where m.family_id = o.family_id and m.location_id = any($1::text[]) and m.status::text = 'active' order by m.first_name, m.id limit 1) s on true
      where ($3::uuid is null or o.family_id = $3::uuid) and exists (select 1 from payment_splits ps join payment_split_payers p on p.split_id = ps.id
                     where ps.family_id = o.family_id and ps.ends_on is null and p.guardian_id = o.guardian_id and not p.pays_by_hand)
      group by 1, 2, 3, 4, 5, 6
     having bool_and(pp.exp_month is not null and pp.exp_year is not null and (make_date(pp.exp_year::int, pp.exp_month::int, 1) + interval '1 month')::date <= $2::date)
      order by 6, 3`,
    [locationIds, today, familyId],
  )).rows.map(row => ({ familyId: String(row.family_id), memberId: String(row.member_id), memberName: String(row.name), locationId: String(row.location_id), locationIds: [String(row.location_id)], payerGuardianId: String(row.guardian_id), payerName: String(row.payer_name) }));
}

async function readFailures(pool: SqlPool, env: RecurringBillingEnv, locationIds: string[], now: Date, familyId: string | null = null, offers = false) {
  const today = chicagoToday(now);
  const { chargingOn, items, waiting, plansToPick, canceledButListed, shares = [] } = await billsWaiting(pool, env, locationIds, today, familyId);
  const toPick = new Set(plansToPick.flatMap(pick => pick.plans.map(plan => plan.scheduleId)));
  const charging = await schoolsCharging(pool, env, now);
  // A payer who pays by hand has the same few days as a cash family.
  const lateDays = shares.length ? (await loadBillingConfig(pool)).maxDaysLate : 0;
  const payments: FailedPayment[] = [
    ...items.filter(item => item.status !== 'unconfirmed').map(item => ({
      id: item.id, kind: 'bill' as const, memberId: item.memberId, familyId: item.familyId, memberName: item.memberNames || 'Member not known', locationId: item.locationId, planName: item.planName,
      dueOn: item.dueOn, amountCents: item.totalCents, reason: item.reasonText, attempt: item.attempt,
      nextText: retryLabel({ ...item, gymdeskFirst: !!item.gymdeskShows || item.gymdeskPaid.length > 0 }, charging(item.locationId), nextRun(now).on), note: item.note, canRetry: item.canQueue, ...NO_CASE,
      owedCents: owedOf(item), disputed: item.reason === 'payment_disputed',
      // A bill in two shares is charged one share at a time, from the list of unpaid shares.
      ...(offers && item.status !== 'split' && item.chargeNow && item.chargeNow.totalCents > 0 ? { chargeNow: item.chargeNow, gymdeskShows: item.gymdeskShows, gymdeskPaid: item.gymdeskPaid } : {}),
    })),
    // One row for each student, from the day of the load, and not one for each plan on the day it is due.
    ...plansToPick.map(pick => ({
      id: `pick:${pick.keepsId}`, kind: 'waiting' as const, memberId: pick.memberId, familyId: pick.familyId, memberName: pick.memberNames || 'Member not known', locationId: pick.locationId,
      planName: pick.plans.map(plan => plan.planName).join(' or '), dueOn: pick.plans.map(plan => plan.nextBillOn).filter(Boolean).sort()[0] ?? null, amountCents: pick.plans.find(plan => !plan.goneSince)?.amountCents ?? null,
      reason: REASON_TEXT.plan_replaced, attempt: 0, nextText: 'Waiting for a decision', note: null, canRetry: false, owedCents: 0, ...NO_CASE,
    })),
    ...canceledButListed.map(row => ({
      id: `canceled:${row.scheduleId}`, kind: 'waiting' as const, memberId: row.memberId, familyId: row.familyId, memberName: row.memberNames || 'Member not known', locationId: row.locationId,
      planName: row.planName, dueOn: null, amountCents: row.amountCents, reason: 'Canceled in the CRM, but still active in GymDesk. Nobody is billed here.', attempt: 0,
      nextText: 'Waiting for a decision', note: null, canRetry: false, owedCents: 0, ...NO_CASE,
    })),
    ...shares.filter(share => share.checkKey === null && (share.needsStaff || share.retryOn || share.reason !== 'pays_by_hand' || share.daysLate > lateDays)).map(share => ({
      id: share.id, kind: 'share' as const, memberId: share.memberId, familyId: share.familyId, memberName: share.memberNames || 'Member not known', locationId: share.locationId, planName: share.planName,
      dueOn: share.dueOn, amountCents: share.leftCents, reason: share.reasonText, attempt: share.attempt, payerName: share.payerName,
      nextText: retryLabel(share, charging(share.locationId), nextRun(now).on), note: share.note, canRetry: share.canQueue, payerGuardianId: share.guardianId,
      owedCents: share.dueOn <= today && !MAYBE_PAID.has(share.reason || '') ? share.leftCents : 0, ...NO_CASE,
    })),
    ...waiting.filter(line => isAlert(line) && !toPick.has(line.scheduleId)).map(line => ({
      id: `${line.scheduleId}:${line.dueOn}`, kind: 'waiting' as const, memberId: line.memberId, familyId: line.familyId, memberName: line.memberNames || 'Member not known', locationId: line.locationId,
      planName: line.planName, dueOn: line.dueOn, amountCents: line.totalCents, reason: line.reasonText || '', attempt: 0,
      nextText: line.action === 'charge' ? 'Waits for the LVLUP account' : 'Waiting for a decision', note: line.note, canRetry: false, owedCents: line.dueOn <= today ? owedOf(line) : 0, ...NO_CASE,
    })),
    ...await oldFailures(pool, locationIds, familyId),
  ];
  // Nobody should call these families about a declined card. The dispute has its own note under Payments to look at.
  const disputed = new Set(items.filter(item => item.reason === 'payment_disputed').map(item => item.id));
  const unclear = [...items.filter(item => item.status === 'unconfirmed'), ...shares.filter(share => share.checkKey !== null)];
  const listed = new Set([...payments, ...unclear].map(row => row.familyId));
  const old = [...await expiredCards(pool, locationIds, today, familyId), ...await expiredPayerCards(pool, locationIds, today, familyId)];
  const expired = old.filter(row => !listed.has(row.familyId));
  // Tried, and the bank or the card said no, or the bank took the money back. Anything else on the list was never tried, or says nothing about the family's card.
  // While GymDesk may have this month, or may still collect it, somebody looks there before anybody calls.
  const refused = new Set(items.filter(item => !item.gymdeskShows && !item.gymdeskPaid.length).filter(item => (item.status === 'declined' && item.reason !== 'payment_disputed') || (item.status === 'error' && item.firstFailedOn)).map(item => item.id)
    .concat(shares.filter(share => share.status === 'declined' && share.reason !== 'payment_disputed' && share.reason !== 'payment_refunded').map(share => share.id)));
  const saidNo = payments.filter(row => row.kind === 'old' || refused.has(row.id));
  const declined = new Set(saidNo.map(row => row.familyId || row.id));
  const found = await openCases(pool, locationIds, familyId);
  for (const row of payments) {
    const one = found.find(open => open.itemId === row.id || (row.kind === 'old' && open.dunningId === row.id));
    if (one) { row.rescueId = one.id; row.followupNote = one.followupNote; }
  }
  const taken = new Set([...payments.flatMap(row => row.rescueId || []), ...found.filter(open => unclear.some(item => item.id === open.itemId)).map(open => open.id)]);
  const cards = fixCards(payments.filter(row => !disputed.has(row.id)), unclear, old, found.filter(open => !taken.has(open.id)), declined);
  const count = (group: FixCard['group']) => cards.filter(card => card.group === group).length;
  return { saidNo, page: {
    payments, expired, chargingOn, unclearCount: unclear.length, charged: false,
    /** One card for each family, and what Today counts. A family with two failed payments, or a failed payment and an old card, is one. */
    cards, families: cards.length,
    /** Shares of split bills nobody has paid, for the Today page. */
    splitShares: shares.length,
    /** Of those, the ones to call: a card or bank account was really tried and said no. */
    declinedFamilies: count('declined'),
    /** And the ones with only expired cards, before the next try. The rest wait for somebody to look. */
    expiredFamilies: count('expired'),
    /** Owed now, once for each bill. Billing shows this number. */
    pastDue: pastDueOf(payments),
  } };
}

/** `offers`: also say what "Charge now" would take for each failed bill. Only for a login that may charge. */
export async function listFailedPayments(pool: SqlPool, env: RecurringBillingEnv, locationIds: string[], now: Date, offers = false) {
  return (await readFailures(pool, env, locationIds, now, null, offers)).page;
}

/**
 * One family's part of that same list, for a student's page: the payments the card or bank said no
 * to, and whether every saved card is expired now, or will be on the day of the next payment.
 */
export async function familyFailures(pool: SqlPool, env: RecurringBillingEnv, input: { familyId: string; locationIds: string[]; now: Date; nextOn: string | null }) {
  const { saidNo, page } = await readFailures(pool, env, input.locationIds, input.now, input.familyId);
  const later = page.expired.length || !input.nextOn ? [] : await expiredCards(pool, input.locationIds, input.nextOn, input.familyId);
  return { declined: saidNo, cardExpired: page.expired.length > 0, cardExpiresBeforeNext: later.length > 0 };
}

function fixCards(
  payments: FailedPayment[], unclear: Array<{ id: string; familyId: string | null; memberId: string | null; memberNames: string; locationId: string }>,
  expired: Array<{ familyId: string; memberId: string; memberName: string; locationId: string; locationIds: string[] }>, loose: OpenCase[], declined: Set<string>,
): FixCard[] {
  const cards = new Map<string, FixCard>();
  const add = (key: string, row: { familyId: string | null; memberId: string | null; memberName: string; locationId: string }, group: FixCard['group']): FixCard => {
    const card = cards.get(key) || { key, familyId: row.familyId, memberId: row.memberId, names: '', locationId: row.locationId, locationIds: [], group, owedCents: 0, paymentIds: [], unclearCount: 0, cases: [], contact: null };
    const names = card.names.split(', ').filter(Boolean);
    card.names = [...new Set([...names, ...row.memberName.split(', ').filter(Boolean)])].sort().join(', ');
    card.memberId ??= row.memberId;
    if (!card.locationIds.includes(row.locationId)) card.locationIds.push(row.locationId);
    cards.set(key, card);
    return card;
  };
  for (const row of payments) {
    const key = row.familyId || row.id;
    const card = add(key, row, declined.has(key) ? 'declined' : 'look');
    card.paymentIds.push(row.id);
    card.owedCents += row.owedCents;
  }
  for (const item of unclear) add(item.familyId || item.id, { ...item, memberName: item.memberNames || 'Member not known' }, 'look').unclearCount += 1;
  for (const open of loose) add(open.familyId || open.id, open, 'declined').cases.push(open);
  // A family already on the list keeps its group. Its other school still has to show it.
  for (const row of expired) {
    const card = add(row.familyId, row, 'expired');
    card.locationIds = [...new Set([...card.locationIds, ...row.locationIds])];
  }
  // Who to call first: the most money.
  return [...cards.values()].sort((a, b) => b.owedCents - a.owedCents || a.names.localeCompare(b.names));
}

function pastDueOf(payments: FailedPayment[]): PastDueSchool & { bySchool: Record<string, PastDueSchool> } {
  const owed = payments.filter(row => row.owedCents > 0);
  const sum = (rows: FailedPayment[]): PastDueSchool => ({ cents: rows.reduce((n, row) => n + row.owedCents, 0), count: rows.length, families: new Set(rows.map(row => row.familyId || row.id)).size });
  return { ...sum(owed), bySchool: Object.fromEntries([...new Set(owed.map(row => row.locationId))].map(id => [id, sum(owed.filter(row => row.locationId === id))])) };
}

export function isFailedPaymentsPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'billing' || parts[2] !== 'failed-payments') return false;
  if (parts.length === 3) return method === 'GET';
  if (parts.length === 5 && (parts[4] === 'retry' || parts[4] === 'resolve')) return method === 'POST';
  return false;
}

export async function handleFailedPayments(input: {
  method: string;
  parts: string[];
  actor: Actor | null;
  pool: SqlPool;
  env: RecurringBillingEnv;
  now?: Date;
}): Promise<{ status: number; body: unknown }> {
  const { actor, pool, env, parts } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertSwitch(actor, 'billing');
  const now = input.now || new Date();
  try {
    if (parts.length === 3) {
      const ids = LOCATION_IDS.filter(id => canSeeLocation(actor, id));
      const list = await listFailedPayments(pool, env, ids, now, mayChargeBills(actor));
      const whose = new Map(list.payments.map(row => [row.id, row.payerGuardianId]));
      const owing = (card: FixCard) => [...new Set(card.paymentIds.flatMap(id => whose.get(id) || []))];
      const parents = await payingParents(pool, list.cards.flatMap(card => card.familyId || []), list.cards.flatMap(owing));
      for (const card of list.cards) card.contact = (owing(card).length < 2 && card.familyId && parents.get(card.familyId)) || null;
      return { status: 200, body: { ...list, mayClose: mayCloseDeclined(actor), gymdesk: await unpaidGymdeskFailures(pool, ids, chicagoToday(now)) } };
    }
    if (parts[4] === 'resolve') assertMayCloseDeclined(actor);
    const id = parts[3];
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new CrmError(400, 'bad_id', 'Unknown failed payment.');
    const table = parts[4] === 'retry' ? 'recurring_billing_items' : 'billing_dunning';
    const row = (await pool.query(`select location_id from ${table} where id = $1`, [id])).rows[0];
    if (!row || !canSeeLocation(actor, String(row.location_id))) throw new CrmError(404, 'not_found', 'Not found.');
    if (parts[4] === 'retry') {
      return { status: 200, body: await tryNextRun(pool, env, { itemId: id, locationId: String(row.location_id), actorEmail: actor.email, now }) };
    }
    // Closed and written down in one step, so there is always a name with it.
    const closed = await pool.query(
      `with done as (update billing_dunning set status = 'resolved', resolved_at = $2::date, next_retry_on = null, updated_at = now() where id = $1 and status = 'open' returning id, location_id)
       insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
       select $3, 'declined_payment_closed', 'billing_dunning', id, location_id, '{}'::jsonb from done returning id`,
      [id, chicagoToday(now), actor.email],
    );
    if (!closed.rowCount) throw new CrmError(409, 'already_closed', 'This one is already closed.');
    return { status: 200, body: { resolved: true, charged: false } };
  } catch (err) {
    rethrowDb(err);
  }
}
