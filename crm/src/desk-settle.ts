/**
 * Closes the bills the desk has already been paid for, so the next bill date goes on.
 *
 * A student who joined in the CRM before it charges tuition by itself is paid for at the
 * register, and no billing run ever closes those bills. This does the closing half of that run,
 * by the same plan: a bill of today or earlier that a payment covers is saved as settled, and
 * the schedule moves to the next month. A bill nobody paid stays, and so does one paid before
 * its day, so a hold can still move it. Nothing here charges a card.
 */
import { LOCATION_IDS } from './automations.ts';
import { planFamily } from './billing-family.ts';
import type { PlanLine } from './billing-plan.ts';
import { moveEmptyMonths } from './billing-schedule.ts';
import { Changed, finishRun, settleLine, skipLine, startRun, stillPaid, type RunContext, type RunLine } from './daily-recurring-billing.ts';
import { chicagoToday } from './dates.ts';
import { TUITION_KINDS } from './payments-ledger.ts';
import { withTx, type SqlPool } from './query.ts';

/** Who closed them, on the run these are saved with. The list of billing runs leaves it out. */
export const DESK_RUN_ACTOR = 'system:desk-payments';

/** Passed without a payment, for a reason that will not change by waiting. */
const PASSED = new Set(['skipped_by_staff', 'already_handled', 'already_paid', 'no_charge']);

/** A hold moved this bill. That is saved once its day came, or the payments taken for the days after it stay on the old days. */
const moves = (line: PlanLine, today: string) => line.deskOnly && line.dueOn <= today && line.kind === 'due' && line.reason === 'on_hold' && !!line.moveTo;

const closes = (line: PlanLine, today: string) => line.deskOnly && line.dueOn <= today && !line.creditCents
  && ((line.action === 'settle' && line.reason === 'crm_payment') || (line.kind === 'due' && line.action === 'skip' && PASSED.has(line.reason || '') && !!line.moveTo));

export async function settleDeskBills(pool: SqlPool, input: { familyId?: string | null; memberId?: string | null; now?: Date } = {}): Promise<{ families: number; closed: number; failed: number }> {
  const now = input.now || new Date();
  const today = chicagoToday(now);
  const out = { families: 0, closed: 0, failed: 0 };
  const found = (await pool.query(
    `select (array_agg(s.id::text order by s.id))[1] as schedule_id, array_agg(distinct s.location_id) as schools,
            array_agg(s.id::text) filter (where exists (select 1 from recurring_billing_items i where i.schedule_id = s.id and i.needs_staff)) as open
       from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
      where s.source = 'crm' and ms.family_id is not null and (($1::uuid is null and $3::uuid is null) or ms.family_id = $1::uuid
              -- The membership can still be billed to the household the student was in before.
              or ms.family_id in (select o.family_id from memberships o join membership_members mm on mm.membership_id = o.id where mm.member_id = $3::uuid))
        and ((s.schedule_status = 'active' and s.crm_next_bill_on <= $2::date)
             or exists (select 1 from recurring_billing_items i where i.schedule_id = s.id and i.needs_staff))
      group by ms.family_id order by 1`,
    [input.familyId ?? null, today, input.memberId ?? null],
  )).rows;
  for (const family of found) {
    out.families += 1;
    try {
      if (family.open) await withTx(pool, client => moveEmptyMonths(client, family.open, true));
      const { lines, config } = await planFamily(pool, { scheduleId: String(family.schedule_id), on: today });
      const ready = lines.filter(line => closes(line, today) || moves(line, today));
      if (!ready.length) continue;
      const runId = await startRun(pool, { on: today, mode: 'live', triggeredBy: 'manual', actorEmail: DESK_RUN_ACTOR, locationIds: family.schools.length ? family.schools : [...LOCATION_IDS] });
      const ctx: RunContext = { pool, env: {}, deps: {}, runId, on: today, now, config };
      const saved: RunLine[] = [];
      for (const line of ready) {
        try {
          saved.push(await (line.action === 'settle' ? settleLine(ctx, line, client => stillPaid(client, line)) : skipLine(ctx, line)));
          out.closed += 1;
        } catch (err) {
          // Dealt with a moment ago, or an older bill is still open and holds the date where it is.
          if (!(err instanceof Changed)) throw err;
        }
      }
      await finishRun(pool, runId, saved, []);
    } catch (err) {
      out.failed += 1;
      console.error(JSON.stringify({ event: 'desk_bills_failed', scheduleId: String(family.schedule_id), message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    }
  }
  return out;
}

/** Right after the register took tuition. The payment is saved already, so this never fails it: the morning job closes the bill then. */
export async function settleAfterDeskPayment(pool: SqlPool, sale: { familyId: string | null; memberId?: string | null; kinds: string[] }): Promise<void> {
  if ((!sale.familyId && !sale.memberId) || !sale.kinds.some(kind => TUITION_KINDS.includes(kind))) return;
  try {
    await settleDeskBills(pool, { familyId: sale.familyId, memberId: sale.memberId });
  } catch (err) {
    console.error(JSON.stringify({ event: 'desk_bills_failed', familyId: sale.familyId, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
  }
}

/** The price of a schedule changed. Nothing here can undo that, so this never fails it. */
export async function settleAfterPriceChange(pool: SqlPool, scheduleId: string): Promise<void> {
  try {
    const familyId = (await pool.query(`select ms.family_id::text as id from imported_billing_schedules s join memberships ms on ms.id = s.membership_id where s.id = $1 and s.source = 'crm'`, [scheduleId])).rows[0]?.id;
    if (familyId) await settleDeskBills(pool, { familyId: String(familyId) });
  } catch (err) {
    console.error(JSON.stringify({ event: 'desk_bills_failed', scheduleId, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
  }
}
