/**
 * Whose card needs a new one, for the class list and the members table: the families the Payments to fix
 * page lists under Declined and Expired. Read from that page, so no two pages say something else about a
 * family. A family that only waits for somebody to look something up has no card problem.
 *
 * The caller checks first that the login may see payments. Read only: nothing is charged.
 */
import type { RecurringBillingEnv } from './daily-recurring-billing.ts';
import { listFailedPayments } from './failed-payments.ts';
import type { SqlPool } from './query.ts';

export type CardProblem = 'Card declined' | 'Card expired';

/** Family id to what is wrong. */
export async function cardProblems(pool: SqlPool, env: RecurringBillingEnv, locationIds: string[], now = new Date()): Promise<Map<string, CardProblem>> {
  const found = new Map<string, CardProblem>();
  if (!locationIds.length) return found;
  for (const card of (await listFailedPayments(pool, env, locationIds, now)).cards) {
    if (card.familyId && card.group !== 'look') found.set(card.familyId, card.group === 'declined' ? 'Card declined' : 'Card expired');
  }
  return found;
}
