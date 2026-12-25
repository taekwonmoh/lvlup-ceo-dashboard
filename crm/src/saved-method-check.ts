/**
 * Read a school's saved cards and bank accounts at Authorize.net before the CRM charges them.
 *
 *   POST /v1/admin/billing/card-check   { locationId, after? }
 *
 * GymDesk's saved methods were brought over by their ids, and nobody has read them since. This
 * asks Authorize.net for each one, the same read that shows "ending in". It never charges, never
 * tries a small authorization, and changes nothing there. Here it saves only the last four, the
 * type, the brand, and the expiry date, so running it twice does no harm.
 *
 * One request reads a few customers and says where it got to (`next`), so the page can stop and
 * go on, and the Worker never waits long.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { fetchCustomerProfile, resolveReadGateway, type CustomerProfileView, type SubmitChargeEnv } from './authorize.ts';
import { isLocationId } from './automations.ts';
import { merchantAccountId } from './billing-plan.ts';
import { REASON_TEXT } from './billing-words.ts';
import { chargeOutcome } from './daily-recurring-billing.ts';
import { CrmError } from './errors.ts';
import { chargesOnOwnLogin } from './own-login.ts';
import { cardIsExpired } from './payment-link.ts';
import { savedMethodLabel } from './pos-method.ts';
import type { SqlPool } from './query.ts';

/** Customers read in one request, and how many at a time. */
const BATCH = 12;
const AT_ONCE = 4;
const READ_MS = 8000;

export type SavedMethodProblem = {
  problem: 'not_found' | 'expired' | 'unreadable';
  familyId: string;
  memberId: string | null;
  /** The students at this school whose tuition this method pays. */
  names: string;
  /** What staff can say on the phone: Visa ending 4242. */
  method: string;
  expires: string | null;
  /** The family's next bill at this school. Null when none is set. */
  nextBillOn: string | null;
};

export type SavedMethodCheck = {
  locationId: string;
  /** Saved methods at this school, and how many of them come before this batch. */
  total: number;
  before: number;
  checked: number;
  found: number;
  /** Cards Authorize.net found but gave no expiry date for. */
  noExpiry: number;
  problems: SavedMethodProblem[];
  /** Send this back as `after` for the next batch. Null: that was the last one. */
  next: string | null;
};

type Row = {
  id: string; customer_profile_id: string; payment_profile_id: string; method_type: string | null; brand: string | null; last4: string | null;
  exp_month: number | null; exp_year: number | null; family_id: string; member_id: string | null; names: string | null; next_bill_on: string | null;
};

export async function checkSavedMethods(pool: SqlPool, env: SubmitChargeEnv, actor: Actor, body: Record<string, unknown>, deps: { today: string; fetch?: typeof fetch }): Promise<SavedMethodCheck> {
  const locationId = String(body.locationId ?? '');
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Pick one school.');
  if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  const after = body.after == null || body.after === '' ? '' : String(body.after);
  if (after && !/^[\w-]{1,40}$/.test(after)) throw new CrmError(400, 'bad_place', 'Start the check again.');
  const merchant = merchantAccountId(locationId, null);
  if (!chargesOnOwnLogin(env, merchant)) throw new CrmError(409, 'no_own_login', 'The CRM does not have this school\'s own Authorize.net login and key, so its saved cards cannot be checked.');
  const account = (await pool.query(`select environment::text as environment from merchant_accounts where location_id = $1`, [merchant])).rows[0];
  // A test connection does not know a real card, and would call every one of them missing.
  if (resolveReadGateway(env).mode !== account?.environment) throw new CrmError(409, 'school_environment_mismatch', REASON_TEXT.school_environment_mismatch);

  const totals = (await pool.query(
    `select count(*)::int as total, count(*) filter (where customer_profile_id <= $2 and $2 <> '')::int as before
       from payment_profiles where location_id = $1 and link_status = 'confirmed' and payment_profile_id is not null`, [merchant, after],
  )).rows[0];
  const rows = (await pool.query(
    `with batch as (
       select distinct customer_profile_id from payment_profiles
        where location_id = $1 and link_status = 'confirmed' and payment_profile_id is not null and customer_profile_id > $2
        order by 1 limit ${BATCH + 1})
     select pp.id::text as id, pp.customer_profile_id, pp.payment_profile_id, pp.method_type, pp.brand, pp.last4, pp.exp_month, pp.exp_year, pp.family_id::text as family_id,
            kids.member_id, kids.names, bill.next_bill_on::text as next_bill_on
       from payment_profiles pp join batch b on b.customer_profile_id = pp.customer_profile_id
       left join lateral (
         select min(m.id::text) as member_id, string_agg(btrim(concat_ws(' ', m.first_name, m.last_name)), ', ' order by m.first_name, m.id) as names
           from members m join merchant_routes r on r.location_id = m.location_id and r.merchant_location_id = $1
          where (m.family_id = pp.family_id or exists (select 1 from payment_profile_links l where l.profile_id = pp.id and l.family_id = m.family_id)) and m.status::text not in ('cancelled', 'inactive')) kids on true
       left join lateral (
         -- The first day this card would be charged here: the family's next bill, and never before the school starts.
         select greatest(min(coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)), $3::date, max(a.billing_start_on)) as next_bill_on
           from memberships ms join imported_billing_schedules s on s.membership_id = ms.id and s.schedule_status = 'active'
           join merchant_routes r on r.location_id = s.location_id and r.merchant_location_id = $1 join merchant_accounts a on a.location_id = $1
          where ms.status::text in ('active', 'past_due', 'hold', 'pending_cancel')
            and (ms.family_id = pp.family_id or exists (select 1 from payment_profile_links l where l.profile_id = pp.id and l.family_id = ms.family_id))) bill on true
      where pp.location_id = $1 and pp.link_status = 'confirmed' and pp.payment_profile_id is not null
      order by pp.customer_profile_id, pp.id`,
    [merchant, after, deps.today],
  )).rows as unknown as Row[];
  const ids = [...new Set(rows.map(row => row.customer_profile_id))];
  const batch = ids.slice(0, BATCH);

  const doFetch = deps.fetch || globalThis.fetch;
  const timed: typeof fetch = (url, init) => doFetch(url, { ...init, signal: AbortSignal.timeout(READ_MS) });
  const read = new Map<string, CustomerProfileView | 'not_found' | 'unreadable'>();
  const waiting = [...batch];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let id = waiting.shift(); id !== undefined; id = waiting.shift()) {
      try {
        read.set(id, await fetchCustomerProfile(env, { customerProfileId: id, merchantLocationId: merchant, showExpiry: true }, { fetch: timed }));
      } catch (err) {
        if (err instanceof CrmError && err.details?.gatewayCode === 'E00040') read.set(id, 'not_found');
        else if (chargeOutcome(err) === 'setup') throw new CrmError(502, 'school_login_refused', 'Authorize.net refused this school\'s login, so no card was checked. Check the login and key first.');
        else read.set(id, 'unreadable');
      }
    }
  }));

  const problems: SavedMethodProblem[] = [];
  const seen: Array<{ id: string; type: string; brand: string | null; last4: string | null; month: number | null; year: number | null }> = [];
  let noExpiry = 0;
  for (const row of rows) {
    const view = read.get(row.customer_profile_id);
    if (!view) continue;
    const there = typeof view === 'string' ? null : view.paymentMethods.find(method => method.customerPaymentProfileId === row.payment_profile_id) ?? null;
    const type = there?.type ?? (row.method_type === 'bank' ? 'bank' : 'card');
    const last4 = there?.last4 ?? row.last4;
    const month = there?.expMonth ?? row.exp_month;
    const year = there?.expYear ?? row.exp_year;
    if (there) seen.push({ id: row.id, type, brand: there.brand, last4: there.last4, month: there.expMonth, year: there.expYear });
    const problem = view === 'unreadable' || (there && !there.last4) ? 'unreadable' : !there ? 'not_found'
      : type === 'card' && cardIsExpired(month, year, row.next_bill_on || deps.today) ? 'expired' : null;
    if (there && type === 'card' && !there.expYear) noExpiry += 1;
    if (!problem) continue;
    problems.push({
      problem, familyId: row.family_id, memberId: row.member_id, names: row.names || '', method: savedMethodLabel(there?.brand ?? row.brand, last4, type),
      expires: type === 'card' && month && year ? `${String(month).padStart(2, '0')}/${year}` : null, nextBillOn: row.next_bill_on,
    });
  }
  if (seen.length) {
    await pool.query(
      `update payment_profiles pp set last4 = coalesce(v.last4, pp.last4), brand = coalesce(v.brand, pp.brand), method_type = v.type,
              exp_month = coalesce(v.month, pp.exp_month), exp_year = coalesce(v.year, pp.exp_year)
         from jsonb_to_recordset($1::jsonb) v(id uuid, type text, brand text, last4 text, month smallint, year smallint)
        where pp.id = v.id and (pp.last4, pp.brand, pp.method_type, pp.exp_month, pp.exp_year) is distinct from
              (coalesce(v.last4, pp.last4), coalesce(v.brand, pp.brand), v.type, coalesce(v.month, pp.exp_month), coalesce(v.year, pp.exp_year))`,
      [JSON.stringify(seen)],
    );
  }
  const checked = rows.filter(row => read.has(row.customer_profile_id)).length;
  if (!after) {
    await pool.query(`insert into audit_log (actor_email, action, entity_type, location_id) values ($1, 'saved_methods_checked', 'merchant_account', $2)`, [actor.email, locationId]);
  }
  return {
    locationId, total: Number(totals.total), before: Number(totals.before), checked, found: seen.length, noExpiry,
    problems: problems.sort((a, b) => (a.nextBillOn || '9').localeCompare(b.nextBillOn || '9') || a.names.localeCompare(b.names)),
    next: ids.length > BATCH ? batch[batch.length - 1] : null,
  };
}
