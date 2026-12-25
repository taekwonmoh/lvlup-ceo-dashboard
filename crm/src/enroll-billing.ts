/**
 * The one place an enrollment starts its payments. Every enrollment path calls this in the
 * same transaction that creates the membership.
 *
 * INTEGRATION NOTE: branch claude/crm-billing owns ensureBillingSchedule in billing-schedule.ts.
 * When it is merged, replace the body below with:
 *
 *   const row = (await client.query(
 *     `select round(p.amount_cents * (10000 - ms.discount_bps) / 10000.0)::int as amount, p.interval::text as cadence,
 *             ms.next_bill_on::text as first from memberships ms join plans p on p.id = ms.plan_id
 *       where ms.id = $1 and not ms.prepaid`, [membershipId])).rows[0];
 *   if (!row?.first) return false;
 *   return Boolean(await ensureBillingSchedule(client, { membershipId, amountCents: row.amount, cadence: row.cadence, firstBillOn: row.first }));
 *
 * and change test/enroll-household-db.test.ts to expect billingReady true.
 * If that branch also calls it from convertWithPlan or enrollFamily, keep one of the two calls.
 * Until then this returns false and the desk tells staff that payments are not set up yet.
 */
import type { Sql } from './query.ts';

export async function startBilling(_client: Sql, _membershipId: string): Promise<boolean> {
  return false;
}
