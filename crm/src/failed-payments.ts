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
 * Nothing here charges a card.
 */
import { nextRun, schoolsCharging } from './billing-next-run.ts';
import { billsWaiting, tryNextRun } from './billing-waiting.ts';
import { REASON_TEXT } from './billing-words.ts';
import { canSeeLocation, type Actor } from './auth.ts';
import { retryLabel } from './card-rescue.ts';
import { LOCATION_IDS } from './automations.ts';
import type { RecurringBillingEnv } from './daily-recurring-billing.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { rethrowDb, type SqlPool } from './query.ts';
import { assertSwitch } from './staff-access.ts';

export type FailedPayment = {
  id: string;
  /** bill: tried and failed. waiting: nobody has decided what to do with it yet. old: from before the daily run. */
  kind: 'bill' | 'waiting' | 'old';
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
};

/** Cash and check families inside their few days are not a problem yet. */
const isAlert = (line: { reason: string | null }) => line.reason !== 'pays_in_person';

async function oldFailures(pool: SqlPool, locationIds: string[], familyId: string | null): Promise<FailedPayment[]> {
  return (await pool.query(
    `select d.id::text as id, d.member_id::text as member_id, m.family_id::text as family_id, d.location_id, d.amount_cents, d.attempt,
            d.first_failed_on::text as failed_on, coalesce(d.decline_reason, 'Declined.') as reason, btrim(concat_ws(' ', m.first_name, m.last_name)) as name
       from billing_dunning d left join members m on m.id = d.member_id
      where d.status = 'open' and d.location_id = any($1::text[]) and ($2::uuid is null or m.family_id = $2::uuid)
      order by d.first_failed_on, d.id`,
    [locationIds, familyId],
  )).rows.map(row => ({
    id: row.id, kind: 'old' as const, memberId: row.member_id, familyId: row.family_id, memberName: row.name || 'Member not known', locationId: row.location_id, planName: '',
    dueOn: row.failed_on, amountCents: row.amount_cents == null ? null : Number(row.amount_cents), reason: row.reason, attempt: Number(row.attempt || 0),
    nextText: 'Not tried again by itself', note: null, canRetry: false,
  }));
}

/** Students on autopay whose family has only expired cards. The next charge will fail. */
async function expiredCards(pool: SqlPool, locationIds: string[], today: string, familyId: string | null = null) {
  return (await pool.query(
    `select m.family_id::text as family_id, min(m.id::text) as member_id, min(m.location_id) as location_id,
            string_agg(btrim(concat_ws(' ', m.first_name, m.last_name)), ', ' order by m.first_name, m.id) as names
       from members m
       join (select f.family_id, bool_and(pp.exp_month is not null and pp.exp_year is not null
                      and (make_date(pp.exp_year::int, pp.exp_month::int, 1) + interval '1 month')::date <= $2::date) as all_expired
               from (select id as profile_id, family_id from payment_profiles where family_id is not null
                     union select profile_id, family_id from payment_profile_links) f
               join payment_profiles pp on pp.id = f.profile_id and pp.link_status = 'confirmed' and pp.payment_profile_id is not null
              group by 1) cards on cards.family_id = m.family_id and cards.all_expired
      where m.location_id = any($1::text[]) and m.status::text = 'active' and ($3::uuid is null or m.family_id = $3::uuid)
        and exists (select 1 from membership_members mm join memberships ms on ms.id = mm.membership_id
                     where mm.member_id = m.id and ms.status::text in ('active', 'past_due') and not ms.manual_payment)
      group by m.family_id order by 4`,
    [locationIds, today, familyId],
  )).rows.map(row => ({ familyId: String(row.family_id), memberId: String(row.member_id), memberName: String(row.names), locationId: String(row.location_id) }));
}

async function readFailures(pool: SqlPool, env: RecurringBillingEnv, locationIds: string[], now: Date, familyId: string | null = null) {
  const today = chicagoToday(now);
  const { chargingOn, items, waiting, plansToPick, canceledButListed } = await billsWaiting(pool, env, locationIds, today, familyId);
  const toPick = new Set(plansToPick.flatMap(pick => pick.plans.map(plan => plan.scheduleId)));
  const charging = await schoolsCharging(pool, env, now);
  const payments: FailedPayment[] = [
    ...items.filter(item => item.status !== 'unconfirmed').map(item => ({
      id: item.id, kind: 'bill' as const, memberId: item.memberId, familyId: item.familyId, memberName: item.memberNames || 'Member not known', locationId: item.locationId, planName: item.planName,
      dueOn: item.dueOn, amountCents: item.totalCents, reason: item.reasonText, attempt: item.attempt,
      nextText: retryLabel({ ...item, gymdeskFirst: !!item.gymdeskShows || item.gymdeskPaid.length > 0 }, charging(item.locationId), nextRun(now).on), note: item.note, canRetry: item.canQueue,
    })),
    // One row for each student, from the day of the load, and not one for each plan on the day it is due.
    ...plansToPick.map(pick => ({
      id: `pick:${pick.keepsId}`, kind: 'waiting' as const, memberId: pick.memberId, familyId: pick.familyId, memberName: pick.memberNames || 'Member not known', locationId: pick.locationId,
      planName: pick.plans.map(plan => plan.planName).join(' or '), dueOn: pick.plans.map(plan => plan.nextBillOn).filter(Boolean).sort()[0] ?? null, amountCents: pick.plans.find(plan => !plan.goneSince)?.amountCents ?? null,
      reason: REASON_TEXT.plan_replaced, attempt: 0, nextText: 'Waiting for a decision', note: null, canRetry: false,
    })),
    ...canceledButListed.map(row => ({
      id: `canceled:${row.scheduleId}`, kind: 'waiting' as const, memberId: row.memberId, familyId: row.familyId, memberName: row.memberNames || 'Member not known', locationId: row.locationId,
      planName: row.planName, dueOn: null, amountCents: row.amountCents, reason: 'Canceled in the CRM, but still active in GymDesk. Nobody is billed here.', attempt: 0,
      nextText: 'Waiting for a decision', note: null, canRetry: false,
    })),
    ...waiting.filter(line => isAlert(line) && !toPick.has(line.scheduleId)).map(line => ({
      id: `${line.scheduleId}:${line.dueOn}`, kind: 'waiting' as const, memberId: line.memberId, familyId: line.familyId, memberName: line.memberNames || 'Member not known', locationId: line.locationId,
      planName: line.planName, dueOn: line.dueOn, amountCents: line.totalCents, reason: line.reasonText || '', attempt: 0,
      nextText: 'Waiting for a decision', note: null, canRetry: false,
    })),
    ...await oldFailures(pool, locationIds, familyId),
  ];
  // Nobody should call these families about a declined card. The dispute has its own note under Payments to look at.
  const disputed = new Set(items.filter(item => item.reason === 'payment_disputed').map(item => item.id));
  const unclear = items.filter(item => item.status === 'unconfirmed');
  const listed = new Set([...payments, ...unclear].map(row => row.familyId));
  const expired = (await expiredCards(pool, locationIds, today, familyId)).filter(row => !listed.has(row.familyId));
  // Tried, and the bank or the card said no, or the bank took the money back. Anything else on the list was never tried, or says nothing about the family's card.
  // While GymDesk may have this month, or may still collect it, somebody looks there before anybody calls.
  const refused = new Set(items.filter(item => !item.gymdeskShows && !item.gymdeskPaid.length).filter(item => (item.status === 'declined' && item.reason !== 'payment_disputed') || (item.status === 'error' && item.firstFailedOn)).map(item => item.id));
  const saidNo = payments.filter(row => row.kind === 'old' || refused.has(row.id));
  const declined = new Set(saidNo.map(row => row.familyId || row.id));
  return { saidNo, page: {
    payments, expired, chargingOn, unclearCount: unclear.length, charged: false,
    /** For the Today tile. A family with two failed payments, or a failed payment and an old card, counts once. */
    families: new Set([...payments.filter(row => !disputed.has(row.id)), ...unclear].map(row => row.familyId || row.id)).size + expired.length,
    /** Of those, the ones to call: a card or bank account was really tried and said no. */
    declinedFamilies: declined.size,
    /** And the ones with only expired cards, before the next try. The rest wait for somebody to look. */
    expiredFamilies: expired.length,
  } };
}

export async function listFailedPayments(pool: SqlPool, env: RecurringBillingEnv, locationIds: string[], now: Date) {
  return (await readFailures(pool, env, locationIds, now)).page;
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
    if (parts.length === 3) return { status: 200, body: await listFailedPayments(pool, env, LOCATION_IDS.filter(id => canSeeLocation(actor, id)), now) };
    const id = parts[3];
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new CrmError(400, 'bad_id', 'Unknown failed payment.');
    const table = parts[4] === 'retry' ? 'recurring_billing_items' : 'billing_dunning';
    const row = (await pool.query(`select location_id from ${table} where id = $1`, [id])).rows[0];
    if (!row || !canSeeLocation(actor, String(row.location_id))) throw new CrmError(404, 'not_found', 'Not found.');
    if (parts[4] === 'retry') {
      return { status: 200, body: await tryNextRun(pool, env, { itemId: id, locationId: String(row.location_id), actorEmail: actor.email, now }) };
    }
    const closed = await pool.query(
      `update billing_dunning set status = 'resolved', resolved_at = $2::date, next_retry_on = null, updated_at = now() where id = $1 and status = 'open' returning id`,
      [id, chicagoToday(now)],
    );
    if (!closed.rowCount) throw new CrmError(409, 'already_closed', 'This one is already closed.');
    return { status: 200, body: { resolved: true, charged: false } };
  } catch (err) {
    rethrowDb(err);
  }
}
