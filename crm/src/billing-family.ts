/**
 * One bill, looked at together with everything else its family owes.
 *
 * One check can be for several children, so a person who charges or closes one bill has to
 * see the same plan the morning run would make for the whole family. Reads only.
 */
import type { SubmitChargeEnv } from './authorize.ts';
import { LOCATION_IDS } from './automations.ts';
import { planBillingRun, type BillingPlan, type PlanLine, type RecurringConfig, type SettledPart } from './billing-plan.ts';
import { CrmError } from './errors.ts';
import type { Queryable } from './payment-link.ts';

export async function planFamily(db: Queryable, input: { scheduleId: string; on: string; since?: string; config?: RecurringConfig; env?: SubmitChargeEnv; shareId?: string }): Promise<BillingPlan> {
  const scheduleIds = (await db.query(
    `select o.id::text as id
       from imported_billing_schedules s left join memberships ms on ms.id = s.membership_id
       join imported_billing_schedules o on o.id = s.id or o.membership_id in (select f.id from memberships f where f.family_id = ms.family_id)
      where s.id = $1`,
    [input.scheduleId],
  )).rows.map(row => String(row.id));
  return planBillingRun(db, { on: input.on, since: input.since, locationIds: [...LOCATION_IDS], scheduleIds, config: input.config, env: input.env, shareId: input.shareId });
}

/**
 * The payments used up by a bill somebody marks paid, so none of them pays a second bill.
 * `pick` is one of the bill's open payments, as "source:ref". Null means none of them, and
 * leaving it out uses the open ones in date order, up to the price of the bill before any credit.
 */
export function paymentsUsed(line: PlanLine | undefined, pick?: unknown): SettledPart[] {
  if (pick === null || (!line && pick === undefined)) return [];
  if (line?.action === 'settle' && pick === undefined) return line.settledWith;
  const open = pick === undefined ? line!.openPayments : (line?.openPayments || []).filter(payment => `${payment.source}:${payment.ref}` === pick);
  if (pick !== undefined && !open.length) throw new CrmError(400, 'bad_payment', 'That payment is not one this family has left to use for this bill.');
  let need = line!.tuitionCents + line!.creditCents;
  const parts: SettledPart[] = [];
  for (const { source, ref, cents, status } of open) {
    const take = Math.min(need, cents);
    if (take > 0) parts.push({ source, ref, cents: take, ...(status === undefined ? {} : { status }) });
    need -= take;
  }
  return parts;
}

/** What the register already has for a bill that is open. It stays with the bill, whatever a person says about the rest. */
export function partKept(line: PlanLine | undefined): SettledPart[] {
  if (!line || line.action === 'settle') return [];
  if (line.kind === 'due') return line.settledWith;
  // An older bill has them first among the register's open payments. See keepPart in billing-plan.ts.
  let left = line.deskPaidCents;
  return line.openPayments.filter(payment => payment.source === 'ledger').flatMap(({ source, ref, cents }) => {
    const here = left > 0;
    left -= cents;
    return here ? [{ source, ref, cents }] : [];
  });
}

export const paidCents = (parts: SettledPart[]): number => parts.reduce((sum, part) => sum + part.cents, 0);

/** The same bill using only this much of its credit. */
export function withCredit(line: PlanLine, creditCents: number): PlanLine {
  let left = creditCents;
  const creditUses = line.creditUses.flatMap(use => {
    const cents = Math.min(left, use.cents);
    left -= cents;
    return cents > 0 ? [{ ...use, cents }] : [];
  });
  const tuitionCents = line.tuitionCents + line.creditCents - creditCents;
  return { ...line, creditCents, creditUses, tuitionCents, feeCents: 0, totalCents: tuitionCents };
}
