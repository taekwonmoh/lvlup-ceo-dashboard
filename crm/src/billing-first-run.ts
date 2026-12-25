/**
 * What the first morning run would charge at a school that is about to be turned on. The
 * owner sees that total and types it before anything turns on. Reads only.
 */
import { addDays } from './billing.ts';
import { merchantAccountId, planBillingRun, TAKES_MONEY, type AssumeOn, type PlanLine, type RecurringConfig, type SchoolBlock } from './billing-plan.ts';
import { REASON_TEXT } from './billing-words.ts';
import type { Queryable } from './payment-link.ts';

export type SchoolToStart = { locationId: string; startOn: string; dayCapCents: number | null };

export type FirstRun = {
  chargeCount: number;
  tuitionCents: number;
  feeCents: number;
  totalCents: number;
  schools: Array<{ locationId: string; on: string; chargeCount: number; totalCents: number; gymdeskOld: boolean; problem: SchoolBlock | null; problemText: string | null }>;
  lines: PlanLine[];
};

/** Old GymDesk payments are loaded later, so they do not hide what the run would charge. */
export const wouldCharge = (line: PlanLine): boolean => TAKES_MONEY.has(line.action) && line.totalCents > 0 && (!line.blockedBy || line.blockedBy === 'gymdesk_payments_old');

export async function firstRun(db: Queryable, input: { schools: SchoolToStart[]; nextOn: string; config: RecurringConfig }): Promise<FirstRun> {
  const assume: AssumeOn = new Map(input.schools.map(school => [merchantAccountId(school.locationId, null), school]));
  const days = new Map<string, string[]>();
  for (const { locationId, startOn } of input.schools) {
    const on = startOn > input.nextOn ? startOn : input.nextOn;
    days.set(on, [...(days.get(on) || []), locationId]);
  }
  const lines: PlanLine[] = [];
  const schools: FirstRun['schools'] = [];
  for (const [on, locationIds] of [...days].sort((a, b) => a[0].localeCompare(b[0]))) {
    const plan = await planBillingRun(db, { on, locationIds, config: input.config, assume });
    lines.push(...plan.lines);
    for (const locationId of locationIds) {
      const merchant = merchantAccountId(locationId, null);
      const school = plan.schools.get(merchant);
      const mine = plan.lines.filter(line => line.locationId === locationId);
      const charges = mine.filter(wouldCharge);
      const problem = !school || school.gate.environment !== 'live' ? 'school_environment_mismatch'
        : school.gate.paused ? 'school_paused'
        : mine.some(line => line.blockedBy === 'fee_unavailable') ? 'fee_unavailable' : null;
      schools.push({
        locationId, on, chargeCount: charges.length, totalCents: charges.reduce((sum, line) => sum + line.totalCents, 0),
        gymdeskOld: !!school && !school.gymdeskLoaded && on <= addDays(school.startOn!, 31), problem, problemText: problem && REASON_TEXT[problem],
      });
    }
  }
  const charges = lines.filter(wouldCharge);
  const sum = (pick: (line: PlanLine) => number) => charges.reduce((total, line) => total + pick(line), 0);
  return {
    chargeCount: charges.length, tuitionCents: sum(line => line.totalCents - line.feeCents), feeCents: sum(line => line.feeCents), totalCents: sum(line => line.totalCents), schools, lines,
  };
}
