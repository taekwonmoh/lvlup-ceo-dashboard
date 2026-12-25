/**
 * The one place an enrollment starts its payments. Every enrollment path calls this in the
 * same transaction that creates the membership.
 *
 * INTEGRATION NOTE: branch claude/crm-billing owns ensureBillingSchedule(client, membershipId).
 * When it is merged, call it here and return true. The agreed price is plans.amount_cents less
 * memberships.discount_bps, and the first payment date is memberships.next_bill_on. A prepaid
 * membership has no next_bill_on and must not get a schedule.
 * Until then this returns false and the desk tells staff that payments are not set up yet.
 */
import type { Sql } from './query.ts';

export async function startBilling(_client: Sql, _membershipId: string): Promise<boolean> {
  return false;
}
