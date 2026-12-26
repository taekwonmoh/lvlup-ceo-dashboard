/**
 * Tuition still to come this month: the unpaid bills due from a day to the end of its month.
 *
 * The daily run's own plan says which bills there are and what each costs, so holds, skipped and
 * moved payments, credits, end dates, and price changes count here the way they do on the day.
 * Before card fees, like Collected. Reads only.
 */
import { addDays, addMonths } from './billing.ts';
import { planBillingRun, type PlanLine, type PlanReason } from './billing-plan.ts';
import type { Queryable } from './payment-link.ts';

export type ComingSchool = { cents: number; count: number; unsureCount: number };
export type StillToCome = ComingSchool & {
  /** The days the bills are due, both included. */
  from: string;
  through: string;
  bySchool: Record<string, ComingSchool>;
  bills: ComingBill[];
};
export type ComingBill = { memberId: string | null; name: string; locationId: string; on: string; plan: string; cents: number };

/** Owed on its day, and only collected another way or later than usual. */
const STILL_OWED = new Set<PlanReason | null>(['over_day_cap', 'pays_in_person', 'older_period', 'late', 'unpaid_in_person', 'before_start']);

/** yes: it is billed on its day. unsure: somebody has to say first, and it may already be paid. no: it is paid, on hold, skipped, or canceled. */
export function comesIn(line: Pick<PlanLine, 'action' | 'reason'>): 'yes' | 'unsure' | 'no' {
  if (line.action === 'charge' || line.action === 'no_method' || STILL_OWED.has(line.reason)) return 'yes';
  return line.action === 'decide' ? 'unsure' : 'no';
}

export const lastOfMonth = (day: string): string => addDays(addMonths(day.slice(0, 7) + '-01', 1), -1);

export async function stillToCome(db: Queryable, locationIds: string[], today: string): Promise<StillToCome> {
  const through = lastOfMonth(today);
  const { lines } = await planBillingRun(db, { on: through, since: today, locationIds });
  const bySchool: Record<string, ComingSchool> = Object.fromEntries(locationIds.map(id => [id, { cents: 0, count: 0, unsureCount: 0 }]));
  const bills: ComingBill[] = [];
  for (const line of lines) {
    // A failed bill that will be tried again is past due, not still to come.
    if (line.kind !== 'due' || line.billOn < today || line.billOn > through || !bySchool[line.locationId]) continue;
    const answer = comesIn(line);
    if (answer === 'unsure') bySchool[line.locationId].unsureCount += 1;
    if (answer !== 'yes' || !(line.tuitionCents > 0)) continue;
    bySchool[line.locationId].cents += line.tuitionCents;
    bySchool[line.locationId].count += 1;
    bills.push({ memberId: line.memberId, name: line.memberNames || 'Member not known', locationId: line.locationId, on: line.billOn, plan: line.planName || '', cents: line.tuitionCents });
  }
  const sum = (field: keyof ComingSchool) => Object.values(bySchool).reduce((n, row) => n + row[field], 0);
  bills.sort((a, b) => a.on.localeCompare(b.on) || a.name.localeCompare(b.name));
  return { from: today, through, bySchool, bills, cents: sum('cents'), count: sum('count'), unsureCount: sum('unsureCount') };
}
