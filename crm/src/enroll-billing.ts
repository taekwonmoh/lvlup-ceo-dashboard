/**
 * Starts payments for a membership made by the desk's enrollment form, in the same transaction
 * that creates it. The price is the plan's, less the discount staff gave, and the first bill is
 * on the date staff picked. The older convert and family routes know their own agreed price and
 * call ensureBillingSchedule themselves. Nothing here charges a card.
 */
import { ensureBillingSchedule } from './billing-schedule.ts';
import type { Sql } from './query.ts';

/** True when the membership will be billed, or costs nothing. False when nothing was set up. */
export async function startBilling(client: Sql, membershipId: string): Promise<boolean> {
  const row = (await client.query(
    `select round(p.amount_cents * (10000 - ms.discount_bps) / 10000.0)::int as amount, p.interval::text as cadence, ms.next_bill_on::text as first
       from memberships ms join plans p on p.id = ms.plan_id
      where ms.id = $1 and not ms.prepaid`,
    [membershipId],
  )).rows[0];
  if (!row?.first) return false;
  if (Number(row.amount) === 0) return true;
  return Boolean(await ensureBillingSchedule(client, {
    membershipId, amountCents: Number(row.amount), cadence: String(row.cadence), firstBillOn: String(row.first),
  }));
}
