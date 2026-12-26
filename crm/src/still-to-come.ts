/**
 * Tuition still to come this month: every bill that is not paid yet and is due up to the end of
 * the month, once each.
 *
 * The daily run's own plan says which bills there are and what each costs, so holds, skipped and
 * moved payments, credits, end dates, and price changes count here the way they do on the day. A
 * plan or school change set for later counts at its new price and school from its day on.
 *
 * A bill that Past due counts (failed-payments.ts) is not here too. One from before today that
 * Past due does not count yet is here: a cash family inside its few days, and a card bill the last
 * run did not get to. So every unpaid bill is in one of the two numbers. Before card fees, like
 * Collected. Reads only.
 */
import { addDays, addMonths } from './billing.ts';
import { cadenceOf, loadBillingConfig, NOT_BILLED_HERE, planBillingRun, type PlanLine, type PlannedChange, type PlanReason } from './billing-plan.ts';
import { LOCATION_IDS } from './automations.ts';
import { listFailedPayments, type FailedPayment } from './failed-payments.ts';
import type { SqlPool } from './query.ts';

export type ComingSchool = {
  cents: number; count: number;
  /** More bills that wait for an answer first. They may be paid already, so they are only counted. */
  unsureCount: number;
  /** Of the bills in count, the ones that were due before today. */
  beforeCount: number; beforeCents: number;
};
export type StillToCome = ComingSchool & {
  /** The days the bills are due, both included. beforeCount of them were due earlier. */
  from: string;
  through: string;
  bySchool: Record<string, ComingSchool>;
  bills: ComingBill[];
};
export type ComingBill = { memberId: string | null; name: string; locationId: string; on: string; plan: string; cents: number; /** It was due before today. */ before: boolean };

/** Owed on its day, and only collected another way or later than usual. */
const STILL_OWED = new Set<PlanReason | null>(['over_day_cap', 'pays_in_person', 'older_period', 'late', 'unpaid_in_person', 'before_start']);

/** yes: it is billed on its day. unsure: somebody has to say first, and it may already be paid. no: it is paid, on hold, skipped, or canceled. */
export function comesIn(line: Pick<PlanLine, 'action' | 'reason'> & Partial<Pick<PlanLine, 'gymdeskPaid' | 'openPayments'>>): 'yes' | 'unsure' | 'no' {
  if (line.action === 'charge' || line.action === 'no_method') return 'yes';
  // An older month says only that it is older. A payment that may be for it is a question all the same.
  if (STILL_OWED.has(line.reason)) return line.gymdeskPaid?.length || line.openPayments?.length ? 'unsure' : 'yes';
  // A change that is still waiting here had its day already and could not be made, so nobody knows the price.
  return line.action === 'decide' || line.reason === 'change_waiting' ? 'unsure' : 'no';
}

export const lastOfMonth = (day: string): string => addDays(addMonths(day.slice(0, 7) + '-01', 1), -1);

/** Plan and school changes set for today or later in the month, to or from these schools. */
async function comingChanges(db: SqlPool, locationIds: string[], today: string, through: string) {
  const changes = new Map<string, PlannedChange>();
  const schedules: string[] = [];
  const noBill: string[] = [];
  for (const row of (await db.query(
    `select distinct on (t.membership_id) t.membership_id::text as membership_id, t.effective_on::text as on_day, t.to_location_id, t.amount_cents, p.name, p.interval::text as interval,
            -- An imported plan can name the wrong rhythm. The change keeps the schedule's own when both plans say the same, like applyTransfer.
            p.interval = old.interval and not (p.offered and p.id <> ms.plan_id) as keeps_rhythm,
            (select array_agg(s.id::text) from imported_billing_schedules s where s.membership_id = t.membership_id and s.schedule_status in ('active', 'paused')) as schedules
       from membership_transfers t join memberships ms on ms.id = t.membership_id join plans p on p.id = t.to_plan_id left join plans old on old.id = ms.plan_id
      where t.applied_at is null and t.effective_on between $2::date and $3::date and t.amount_cents is not null
        and ms.status::text not in ('cancelled', 'superseded', 'trial') and (t.to_location_id = any($1::text[]) or ms.location_id = any($1::text[]))
      order by t.membership_id, t.effective_on, t.id`,
    [locationIds, today, through],
  )).rows) {
    const cadence = cadenceOf(row.interval);
    const mine = (row.schedules || []) as string[];
    // Paid ahead from here on, or no bill of its own yet: the change makes one, and only then is its day known.
    if (!mine.length) { if (cadence && Number(row.amount_cents) > 0) noBill.push(String(row.to_location_id)); continue; }
    schedules.push(...mine);
    changes.set(String(row.membership_id), { on: String(row.on_day), locationId: String(row.to_location_id), planName: String(row.name), amountCents: cadence ? Number(row.amount_cents) : 0, cadence: row.keeps_rhythm ? null : cadence });
  }
  return { changes, schedules, noBill };
}

/** `failed`: the payments of Payments to fix on that day, when the page has them already. */
export async function stillToCome(db: SqlPool, locationIds: string[], today: string, failed?: FailedPayment[]): Promise<StillToCome> {
  const through = lastOfMonth(today);
  const pastDue = new Set((failed || (await listFailedPayments(db, {}, locationIds, new Date(today + 'T18:00:00Z'))).payments).filter(row => row.owedCents > 0).map(row => row.id));
  // Looking ahead to the last day would call the first bills of the month late, and hide what else they wait for.
  const config = { ...await loadBillingConfig(db), maxDaysLate: 10000 };
  const { lines } = await planBillingRun(db, { on: through, since: today, locationIds, config });
  const { changes, schedules, noBill } = await comingChanges(db, locationIds, today, through);
  // The bills of a student who changes are asked for again with the change made, at every school, because one may move here.
  const changed = schedules.length ? (await planBillingRun(db, { on: through, since: today, locationIds: [...LOCATION_IDS], scheduleIds: schedules, config, changes })).lines : [];
  const bySchool: Record<string, ComingSchool> = Object.fromEntries(locationIds.map(id => [id, { cents: 0, count: 0, unsureCount: 0, beforeCount: 0, beforeCents: 0 }]));
  const bills: ComingBill[] = [];
  for (const id of noBill) if (bySchool[id]) bySchool[id].unsureCount += 1;
  for (const line of [...lines.filter(one => !changes.has(one.membershipId || '')), ...changed]) {
    const school = bySchool[line.locationId];
    // A failed bill is under Past due, tried again or not.
    if (!school || line.kind !== 'due' || line.billOn > through || pastDue.has(`${line.scheduleId}:${line.dueOn}`)) continue;
    const before = line.billOn < today;
    // GymDesk billed the days before a school started here. Only what the desk was to take for a student who joined in the CRM is still open.
    if (before && !line.deskOnly && (NOT_BILLED_HERE.has(line.blockedBy) || line.reason === 'before_start')) continue;
    const answer = comesIn(line);
    if (answer === 'unsure') school.unsureCount += 1;
    if (answer !== 'yes' || !(line.tuitionCents > 0)) continue;
    school.cents += line.tuitionCents;
    school.count += 1;
    if (before) { school.beforeCount += 1; school.beforeCents += line.tuitionCents; }
    bills.push({ memberId: line.memberId, name: line.memberNames || 'Member not known', locationId: line.locationId, on: line.billOn, plan: line.planName || '', cents: line.tuitionCents, before });
  }
  const sum = (field: keyof ComingSchool) => Object.values(bySchool).reduce((n, row) => n + row[field], 0);
  bills.sort((a, b) => a.on.localeCompare(b.on) || a.name.localeCompare(b.name));
  return { from: today, through, bySchool, bills, cents: sum('cents'), count: sum('count'), unsureCount: sum('unsureCount'), beforeCount: sum('beforeCount'), beforeCents: sum('beforeCents') };
}
