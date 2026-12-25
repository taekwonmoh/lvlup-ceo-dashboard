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
import { canSeeLocation, type Actor } from './auth.ts';
import { retryLabel } from './card-rescue.ts';
import { LOCATION_IDS } from './automations.ts';
import { loadBillingConfig } from './billing-plan.ts';
import type { RecurringBillingEnv } from './daily-recurring-billing.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { rethrowDb, type SqlPool } from './query.ts';
import { assertSwitch } from './staff-access.ts';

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
  /** Whose share it is. Only on kind share. */
  payerName?: string;
};

/** Cash and check families inside their few days are not a problem yet. */
const isAlert = (line: { reason: string | null }) => line.reason !== 'pays_in_person';

async function oldFailures(pool: SqlPool, locationIds: string[]): Promise<FailedPayment[]> {
  return (await pool.query(
    `select d.id::text as id, d.member_id::text as member_id, m.family_id::text as family_id, d.location_id, d.amount_cents, d.attempt,
            d.first_failed_on::text as failed_on, coalesce(d.decline_reason, 'Declined.') as reason, btrim(concat_ws(' ', m.first_name, m.last_name)) as name
       from billing_dunning d left join members m on m.id = d.member_id
      where d.status = 'open' and d.location_id = any($1::text[])
      order by d.first_failed_on, d.id`,
    [locationIds],
  )).rows.map(row => ({
    id: row.id, kind: 'old' as const, memberId: row.member_id, familyId: row.family_id, memberName: row.name || 'Member not known', locationId: row.location_id, planName: '',
    dueOn: row.failed_on, amountCents: row.amount_cents == null ? null : Number(row.amount_cents), reason: row.reason, attempt: Number(row.attempt || 0),
    nextText: 'Not tried again by itself', note: null, canRetry: false,
  }));
}

/** Students on autopay whose family has only expired cards. The next charge will fail. */
async function expiredCards(pool: SqlPool, locationIds: string[], today: string) {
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
      where m.location_id = any($1::text[]) and m.status::text = 'active'
        and not exists (select 1 from payment_splits sp where sp.family_id = m.family_id and (sp.ends_on is null or sp.after_end is null))
        and exists (select 1 from membership_members mm join memberships ms on ms.id = mm.membership_id
                     where mm.member_id = m.id and ms.status::text in ('active', 'past_due') and not ms.manual_payment)
      group by m.family_id order by 4`,
    [locationIds, today],
  )).rows.map(row => ({ familyId: String(row.family_id), memberId: String(row.member_id), memberName: String(row.names), locationId: String(row.location_id) }));
}

/** The same for one payer of a split payment, whose own cards have all expired. */
async function expiredPayerCards(pool: SqlPool, locationIds: string[], today: string) {
  return (await pool.query(
    `select o.family_id::text as family_id, o.guardian_id::text as guardian_id, btrim(concat_ws(' ', g.first_name, g.last_name)) as payer_name, s.member_id, s.location_id, s.name
       from payer_payment_methods o join payment_profiles pp on pp.id = o.payment_profile_id and pp.link_status = 'confirmed' and pp.payment_profile_id is not null
       join guardians g on g.id = o.guardian_id
       join lateral (select m.id::text as member_id, m.location_id, btrim(concat_ws(' ', m.first_name, m.last_name)) as name from members m
                      where m.family_id = o.family_id and m.location_id = any($1::text[]) and m.status::text = 'active' order by m.first_name, m.id limit 1) s on true
      where exists (select 1 from payment_splits ps join payment_split_payers p on p.split_id = ps.id
                     where ps.family_id = o.family_id and ps.ends_on is null and p.guardian_id = o.guardian_id and not p.pays_by_hand)
      group by 1, 2, 3, 4, 5, 6
     having bool_and(pp.exp_month is not null and pp.exp_year is not null and (make_date(pp.exp_year::int, pp.exp_month::int, 1) + interval '1 month')::date <= $2::date)
      order by 6, 3`,
    [locationIds, today],
  )).rows.map(row => ({ familyId: String(row.family_id), memberId: String(row.member_id), memberName: String(row.name), locationId: String(row.location_id), payerName: String(row.payer_name) }));
}

export async function listFailedPayments(pool: SqlPool, env: RecurringBillingEnv, locationIds: string[], now: Date) {
  const today = chicagoToday(now);
  const { chargingOn, items, waiting, shares = [] } = await billsWaiting(pool, env, locationIds, today);
  const charging = await schoolsCharging(pool, env, now);
  // A payer who pays by hand has the same few days as a cash family.
  const lateDays = shares.length ? (await loadBillingConfig(pool)).maxDaysLate : 0;
  const payments: FailedPayment[] = [
    ...items.filter(item => item.status !== 'unconfirmed').map(item => ({
      id: item.id, kind: 'bill' as const, memberId: item.memberId, familyId: item.familyId, memberName: item.memberNames || 'Member not known', locationId: item.locationId, planName: item.planName,
      dueOn: item.dueOn, amountCents: item.totalCents, reason: item.reasonText, attempt: item.attempt,
      nextText: retryLabel(item, charging(item.locationId), nextRun(now).on), note: item.note, canRetry: item.canQueue,
    })),
    ...shares.filter(share => share.checkKey === null && (share.needsStaff || share.retryOn || share.reason !== 'pays_by_hand' || share.daysLate > lateDays)).map(share => ({
      id: share.id, kind: 'share' as const, memberId: share.memberId, familyId: share.familyId, memberName: share.memberNames || 'Member not known', locationId: share.locationId, planName: share.planName,
      dueOn: share.dueOn, amountCents: share.leftCents, reason: share.reasonText, attempt: share.attempt, payerName: share.payerName,
      nextText: retryLabel(share, charging(share.locationId), nextRun(now).on), note: share.note, canRetry: share.canQueue,
    })),
    ...waiting.filter(isAlert).map(line => ({
      id: `${line.scheduleId}:${line.dueOn}`, kind: 'waiting' as const, memberId: line.memberId, familyId: line.familyId, memberName: line.memberNames || 'Member not known', locationId: line.locationId,
      planName: line.planName, dueOn: line.dueOn, amountCents: line.totalCents, reason: line.reasonText || '', attempt: 0,
      nextText: 'Waiting for a decision', note: null, canRetry: false,
    })),
    ...await oldFailures(pool, locationIds),
  ];
  const unclear = [...items.filter(item => item.status === 'unconfirmed'), ...shares.filter(share => share.checkKey !== null)];
  const listed = new Set([...payments, ...unclear].map(row => row.familyId));
  const expired = [...await expiredCards(pool, locationIds, today), ...await expiredPayerCards(pool, locationIds, today)].filter(row => !listed.has(row.familyId));
  return {
    payments, expired, chargingOn, unclearCount: unclear.length, charged: false,
    /** Shares of split bills nobody has paid, for the Today page. */
    splitShares: shares.length,
    /** Families here only for a share, which has its own line on that page. */
    splitFamilies: new Set([...payments, ...unclear].map(row => row.familyId || row.id)).size - new Set([...payments.filter(row => row.kind !== 'share'), ...items.filter(item => item.status === 'unconfirmed')].map(row => row.familyId || row.id)).size,
    /** For the Today tile. A family with two failed payments, or a failed payment and an old card, counts once. */
    families: new Set([...payments, ...unclear].map(row => row.familyId || row.id)).size + expired.length,
  };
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
