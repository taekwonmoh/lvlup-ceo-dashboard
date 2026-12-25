/**
 * The one place that changes what the daily billing run will charge a member.
 *
 * Signing up, holding, resuming, cancelling, coming back, and changing plan or school all
 * call here, inside their own transaction, so the membership and its billing schedule
 * (imported_billing_schedules) never disagree. The run reads the schedule, not the membership.
 *
 * Nothing here charges a card or calls the network.
 */
import { addDays, type Cadence } from './billing.ts';
import { advanceBillDate, cadenceOf, dateAfterHold, dueDateOf, holdOn, loadHolds, merchantAccountId } from './billing-plan.ts';
import { asDay } from './dates.ts';
import { CrmError } from './errors.ts';
import { inclusiveDays } from './hold-proration.ts';
import type { Sql } from './query.ts';
import { loadSplits, movedDates } from './split-terms.ts';
import { moveChosenCredit } from './tuition-credits.ts';

/** Move a schedule to a new bill date, and mark the date as the CRM's so an import leaves it alone. */
export async function setBillDate(client: Sql, input: {
  scheduleId: string;
  to: string;
  /** The bill date that is now dealt with. */
  billedThrough?: string | null;
}): Promise<void> {
  if (!input.billedThrough) await moveSplitDates(client, input.scheduleId, input.to);
  const row = (await client.query(
    `update imported_billing_schedules
        set crm_next_bill_on = $2::date, crm_date_owned = true,
            crm_billed_through_on = greatest(crm_billed_through_on, $3::date)
      where id = $1 returning membership_id`,
    [input.scheduleId, input.to, input.billedThrough ?? null],
  )).rows[0];
  if (!row?.membership_id) return;
  await client.query(
    `update memberships set next_bill_on = $2::date
      where id = $1 and (paid_through_on is null or paid_through_on <= $2::date)`,
    [row.membership_id, input.to],
  );
}

/**
 * The next bill goes to another day without being dealt with. A split that starts or ends with
 * that bill starts or ends with it on the new day too, so moving a bill never turns two shares
 * into one full charge, or one bill back into two shares.
 */
async function moveSplitDates(client: Sql, scheduleId: string, to: string): Promise<void> {
  const row = (await client.query(
    `select s.membership_id::text as membership_id, ms.family_id::text as family_id, coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text as due_on,
            (select array_agg(mm.member_id::text) from membership_members mm where mm.membership_id = ms.id) as member_ids
       from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
      where s.id = $1 and exists (select 1 from payment_splits p where p.family_id = ms.family_id)`, [scheduleId])).rows[0];
  if (!row?.due_on || row.due_on === to) return;
  const memberIds = ((row.member_ids || []) as unknown[]).map(String);
  for (const terms of (await loadSplits(client, [String(row.family_id)])).get(String(row.family_id))?.terms || []) {
    if (terms.memberId && !memberIds.includes(terms.memberId)) continue;
    const next = movedDates(terms, { membershipId: String(row.membership_id), memberIds }, String(row.due_on), to);
    if (!next) continue;
    const { memberIds: _, ...dates } = next;
    await client.query(
      `update payment_splits set moved = case when $3::jsonb = '{}'::jsonb then moved - $2::text else moved || jsonb_build_object($2::text, $3::jsonb) end where id = $1`,
      [terms.id, row.membership_id, JSON.stringify(dates)]);
  }
}

/**
 * Move a member's billing to another day for good: this bill, and every one after it counted
 * from there. Returns the bill date after that one.
 */
export async function moveBillingDay(client: Sql, input: { scheduleId: string; to: string }): Promise<string | null> {
  const was = (await client.query(`select coalesce(crm_next_bill_on, gymdesk_next_bill_on)::text as due_on from imported_billing_schedules where id = $1 for update`, [input.scheduleId])).rows[0];
  if (was?.due_on && was.due_on !== input.to) await moveChosenCredit(client, { scheduleId: input.scheduleId, from: String(was.due_on), to: input.to });
  await setBillDate(client, input);
  const row = (await client.query(`select membership_id, billing_cadence from imported_billing_schedules where id = $1`, [input.scheduleId])).rows[0];
  if (row?.membership_id) await setAnchorDay(client, String(row.membership_id), dayOf(input.to));
  const cadence = cadenceOf(row?.billing_cadence);
  return cadence && advanceBillDate(input.to, cadence, dayOf(input.to));
}

/** Remember which bill date a hold moved, so the move can be undone if the hold changes. */
export async function markHoldMove(client: Sql, membershipId: string, from: string, to: string): Promise<void> {
  const hold = holdOn((await loadHolds(client, [membershipId])).get(membershipId), from);
  if (hold?.id) await client.query(`update holds set skipped_from = $2::date where id = $1 and skipped_from is null`, [hold.id, from]);
  // This kind of hold moves the billing day for good. Going back to the old day would charge the next month early.
  if (hold?.shift && !hold.skippedFrom) await setAnchorDay(client, membershipId, dayOf(to));
}

const dayOf = (date: string) => Number(date.slice(8, 10));

async function setAnchorDay(client: Sql, membershipId: string, day: number): Promise<void> {
  await client.query(`update memberships set anchor_day = $2 where id = $1`, [membershipId, day]);
}

/**
 * A hold a family placed also moves the paid-through and end dates of the membership by the
 * length of the hold. Works out the difference each time, so a hold that ends early gives the
 * unused days back, and nothing moves twice. Other holds do not have these columns filled in.
 */
async function moveFamilyHoldDates(client: Sql, membershipId: string): Promise<void> {
  const rows = (await client.query(
    `/* hold-billing */
     select id::text as id, status::text as status, start_on::text as start_on, end_on::text as end_on, paid_days_moved, term_days_moved
       from holds where membership_id = $1 and family_hold_id is not null for update`,
    [membershipId],
  )).rows;
  for (const row of rows) {
    const counts = ['approved', 'active', 'ended'].includes(String(row.status));
    // Staff left the return date open. The dates wait until there is one.
    if (counts && !row.end_on) continue;
    const days = counts ? inclusiveDays(String(row.start_on), String(row.end_on)) : 0;
    const paid = row.paid_days_moved == null ? 0 : days - Number(row.paid_days_moved);
    const term = row.term_days_moved == null ? 0 : days - Number(row.term_days_moved);
    if (!paid && !term) continue;
    await client.query(`/* hold-billing */ update memberships
          set paid_through_on = paid_through_on + $2::int, ends_on = ends_on + $3::int, next_bill_on = greatest(next_bill_on, case when next_bill_on is not null then paid_through_on + $2::int end)
        where id = $1`, [membershipId, paid, term]);
    await client.query(`/* hold-billing */ update holds set paid_days_moved = paid_days_moved + $2::int, term_days_moved = term_days_moved + $3::int where id = $1`, [row.id, paid, term]);
  }
}

/**
 * Work the bill date out again after a hold was added, changed, ended, or cancelled.
 * Goes back to the date the hold moved, unless something was billed since, and moves it
 * again if a hold still covers it. A hold with no end date leaves the bill where it is.
 */
export async function refreshHoldDate(client: Sql, membershipId: string): Promise<void> {
  await moveFamilyHoldDates(client, membershipId);
  const schedules = (await client.query(
    `select s.id::text as id, s.crm_next_bill_on::text as crm_next_bill_on, s.gymdesk_next_bill_on::text as gymdesk_next_bill_on,
            s.crm_billed_through_on::text as billed_through_on, s.billing_cadence, ms.anchor_day
       from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
      where s.membership_id = $1 and s.schedule_status = 'active' for update of s`,
    [membershipId],
  )).rows;
  if (!schedules.length) return;
  const moved = (await client.query(
    `select min(skipped_from)::text as skipped_from,
            bool_or(exists (select 1 from membership_freezes f where f.hold_id = h.id and f.billing_mode = 'shift')) as shifted
       from holds h
      where membership_id = $1 and skipped_from >= start_on
        and not exists (select 1 from imported_billing_schedules s
                         where s.membership_id = h.membership_id and s.crm_billed_through_on >= h.skipped_from)`,
    [membershipId],
  )).rows[0];
  const back = asDay(moved?.skipped_from);
  if (back) await client.query(`update holds set skipped_from = null where membership_id = $1 and skipped_from >= start_on and skipped_from >= $2::date`, [membershipId, back]);
  for (const row of schedules) {
    const now = dueDateOf({ crm_next_bill_on: asDay(row.crm_next_bill_on), gymdesk_next_bill_on: asDay(row.gymdesk_next_bill_on) });
    if (!now) continue;
    const due = back && back < now ? back : now;
    const cadence = cadenceOf(row.billing_cadence);
    const imported = dayOf(asDay(row.gymdesk_next_bill_on) || due);
    let anchor = Number(row.anchor_day ?? imported);
    if (back && moved?.shifted) {
      // The billing day goes back too. A bill on Feb 28 may really be on the 31st.
      anchor = dayOf(addDays(back, 1)) === 1 ? Math.max(dayOf(back), imported) : dayOf(back);
      await setAnchorDay(client, membershipId, anchor);
    }
    let to = due;
    for (let step = 0; cadence && step < 24; step += 1) {
      const hold = holdOn((await loadHolds(client, [membershipId])).get(membershipId), to);
      if (!hold?.endOn) break;
      const next = dateAfterHold(to, { ...hold, endOn: hold.endOn }, cadence, anchor);
      await markHoldMove(client, membershipId, to, next);
      if (hold.shift) anchor = dayOf(next);
      to = next;
    }
    if (to !== now) await setBillDate(client, { scheduleId: row.id, to });
  }
}

/** Two holds on one membership take turns, whoever places them. Held until the transaction ends. */
export async function lockHolds(client: Sql, membershipId: string): Promise<void> {
  await client.query(`/* hold-billing */ select pg_advisory_xact_lock(hashtext($1))`, ['membership-hold:' + membershipId]);
}

/** Stops a second hold on top of one the family placed online. Both would move the next payment. */
export async function refuseOverFamilyHold(client: Sql, membershipId: string, startOn: string, endOn: string | null): Promise<void> {
  await lockHolds(client, membershipId);
  const taken = await client.query(
    `/* hold-billing */
     select true as taken from holds
      where membership_id = $1 and family_hold_id is not null and status::text in ('approved', 'active')
        and ($3::date is null or start_on <= $3::date) and (end_on is null or end_on >= $2::date) limit 1`,
    [membershipId, startOn, endOn],
  );
  if (taken.rows[0]?.taken) throw new CrmError(409, 'hold_overlap', 'The family already placed a hold online for these days. Change that one on the student’s profile.');
}

/** The first regular bill date on or after `day`. */
export function regularDateFrom(date: string, cadence: Cadence, anchorDay: number | null, day: string): string {
  let next = date;
  while (next < day) next = advanceBillDate(next, cadence, anchorDay);
  return next;
}

/**
 * A member GymDesk put on hold has no hold dates here, so nothing says which months they
 * were away. Coming back (or getting a dated hold), they start again at the first regular
 * bill date from `today` on. Does nothing when a hold with dates is open: that hold
 * already moves the bill.
 */
export async function skipUndatedHold(client: Sql, membershipId: string, today: string): Promise<void> {
  const rows = (await client.query(
    `select s.id::text as id, s.crm_next_bill_on::text as crm_next_bill_on, s.gymdesk_next_bill_on::text as gymdesk_next_bill_on, s.billing_cadence, ms.anchor_day
       from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
      where s.membership_id = $1 and s.schedule_status = 'active'
        and not exists (select 1 from holds h where h.membership_id = ms.id and h.status::text in ('approved', 'active'))
        and not exists (select 1 from membership_freezes f where f.membership_id = ms.id and f.status = 'active')
        for update of s`,
    [membershipId],
  )).rows;
  for (const row of rows) {
    const due = dueDateOf({ crm_next_bill_on: asDay(row.crm_next_bill_on), gymdesk_next_bill_on: asDay(row.gymdesk_next_bill_on) });
    const cadence = cadenceOf(row.billing_cadence);
    if (!due || !cadence || due >= today) continue;
    const anchor = Number(row.anchor_day ?? dayOf(asDay(row.gymdesk_next_bill_on) || due));
    await setBillDate(client, { scheduleId: row.id, to: regularDateFrom(due, cadence, anchor, today) });
  }
}

/**
 * Start daily billing for a membership made in the CRM. `amountCents` is the price the
 * family agreed to, after any sibling discount, never the plan's list price. A prepaid
 * term is paid once, so it gets no schedule.
 */
export async function ensureBillingSchedule(client: Sql, input: {
  membershipId: string;
  amountCents: number;
  cadence: string;
  firstBillOn: string;
}): Promise<string | null> {
  const cadence = cadenceOf(input.cadence);
  if (!cadence || !(input.amountCents > 0)) return null;
  const row = (await client.query(
    `select ms.location_id, p.name as plan_name,
            (select id::text from imported_billing_schedules s where s.membership_id = ms.id and s.schedule_status = 'active' limit 1) as existing,
            (select count(*)::int from memberships f where f.family_id = ms.family_id and f.status::text in ('active', 'past_due', 'hold', 'pending_cancel')) as family_count
       from memberships ms join plans p on p.id = ms.plan_id where ms.id = $1`,
    [input.membershipId],
  )).rows[0];
  if (!row) return null;
  if (row.existing) return String(row.existing);
  await client.query(
    `update memberships set anchor_day = coalesce(anchor_day, extract(day from $2::date)::int), billing_cadence = coalesce(billing_cadence, $3) where id = $1`,
    [input.membershipId, input.firstBillOn, cadence],
  );
  const values = [row.location_id, merchantAccountId(row.location_id, null), input.membershipId, row.plan_name, input.amountCents, cadence, input.firstBillOn, row.family_count];
  // Back from a prepaid plan: the schedule this membership had before starts again.
  const again = (await client.query(
    `update imported_billing_schedules
        set location_id = $1, merchant_location_id = $2, membership_id = $3::uuid, plan_name = $4, amount_cents = $5, billing_cadence = $6, schedule_status = 'active',
            crm_next_bill_on = $7::date, crm_date_owned = true, crm_amount_owned = true, family_count = $8,
            discount_bps = 0, rate_2027_cents = null, rate_source = null, rate_effective_on = null
      where gymdesk_member_id = 'crm:' || $3::text and source = 'crm' returning id::text as id`,
    values,
  )).rows[0];
  // The id columns are required. A crm: id is never a GymDesk id, and imports skip source = 'crm'.
  const id = again ? String(again.id) : String((await client.query(
    `insert into imported_billing_schedules
       (location_id, merchant_location_id, gymdesk_member_id, gymdesk_subscription_id, membership_id, plan_name, amount_cents,
        billing_cadence, schedule_status, crm_next_bill_on, source, crm_date_owned, crm_amount_owned, family_count)
     values ($1, $2, 'crm:' || $3::text, 'crm:' || $3::text, $3::uuid, $4, $5, $6, 'active', $7::date, 'crm', true, true, $8)
     returning id::text as id`,
    values,
  )).rows[0].id);
  // A new sibling gets the discount. The others keep their agreed price, so for them this size is right too.
  await client.query(
    `update imported_billing_schedules s set family_count = $2
       from memberships me join memberships f on f.family_id = me.family_id
      where me.id = $1 and s.membership_id = f.id and s.source = 'crm' and s.schedule_status = 'active'`,
    [input.membershipId, row.family_count],
  );
  return id;
}

/** Bill the new price at the new school from the next bill on. The bill date does not change. */
export async function changeBillingPlan(client: Sql, input: {
  membershipId: string;
  locationId: string;
  planName: string;
  amountCents: number;
  /** Only when the new plan bills on a different rhythm. A prepaid plan stops the schedule. */
  cadence?: string | null;
}): Promise<number> {
  return (await client.query(
    `update imported_billing_schedules s
        set location_id = $2, merchant_location_id = $3, plan_name = $4, amount_cents = $5,
            billing_cadence = coalesce($6, billing_cadence), schedule_status = case when $7 then 'cancelled' else schedule_status end,
            discount_bps = 0, rate_2027_cents = null, rate_source = null, rate_effective_on = null, crm_amount_owned = true,
            family_count = (select count(*)::int from memberships f join memberships me on me.family_id = f.family_id
                             where me.id = s.membership_id and f.status::text in ('active', 'past_due', 'hold', 'pending_cancel'))
      where s.membership_id = $1 and s.schedule_status in ('active', 'paused')`,
    [input.membershipId, input.locationId, merchantAccountId(input.locationId, null), input.planName, input.amountCents,
      input.cadence ? cadenceOf(input.cadence) : null, !!input.cadence && !cadenceOf(input.cadence)],
  )).rowCount || 0;
}

/**
 * End a membership today: stop its billing, close its holds and any scheduled cancellation.
 * A declined or unclear bill from before stays on the staff list, but is not tried again.
 */
export async function endMembership(client: Sql, input: { membershipId: string; endsOn: string; today: string }): Promise<void> {
  await client.query(
    `update memberships set status = 'cancelled', next_bill_on = null, ends_on = least(ends_on, $2::date) where id = $1`,
    [input.membershipId, input.endsOn],
  );
  await client.query(`update imported_billing_schedules set schedule_status = 'cancelled' where membership_id = $1 and schedule_status in ('active', 'paused')`, [input.membershipId]);
  await client.query(
    `update holds set status = 'ended', end_on = greatest(start_on, least(coalesce(end_on, $2::date), $2::date))
      where membership_id = $1 and status in ('active', 'approved')`,
    [input.membershipId, input.today],
  );
  await client.query(
    `update membership_freezes set status = 'ended', indefinite = false, end_on = greatest(start_on, least(coalesce(end_on, $2::date), $2::date)), updated_at = now()
      where membership_id = $1 and status = 'active'`,
    [input.membershipId, input.today],
  );
  await client.query(
    `update scheduled_cancellations set status = 'executed', executed_at = now(), updated_at = now() where membership_id = $1 and status = 'scheduled'`,
    [input.membershipId],
  );
  await client.query(
    `update recurring_billing_items set needs_staff = true, retry_on = null, updated_at = now()
      where membership_id = $1 and status = 'declined' and not needs_staff`,
    [input.membershipId],
  );
  await client.query(
    `update recurring_billing_shares x set needs_staff = true, retry_on = null, updated_at = now()
       from recurring_billing_items i where i.id = x.item_id and i.membership_id = $1 and i.status = 'split' and x.mode = 'auto' and x.status in ('due', 'declined', 'error') and not x.needs_staff`,
    [input.membershipId],
  );
}

/**
 * Bring back a membership that was cancelled. The next bill is the first regular date
 * after today, so nobody is charged for the time away or on the day they return.
 */
export async function restartMembership(client: Sql, input: { membershipId: string; today: string }): Promise<string | null> {
  const row = (await client.query(
    `update memberships set status = 'active', ends_on = null where id = $1 and status = 'cancelled'
     returning anchor_day, extract(day from anchor_on)::int as start_day`,
    [input.membershipId],
  )).rows[0];
  if (!row) return null;
  const schedule = (await client.query(
    `select id::text as id, billing_cadence, crm_next_bill_on::text as crm_next_bill_on, gymdesk_next_bill_on::text as gymdesk_next_bill_on
       from imported_billing_schedules where membership_id = $1 and schedule_status = 'cancelled'
      order by crm_billed_through_on desc nulls last, coalesce(crm_next_bill_on, gymdesk_next_bill_on) desc nulls last, id limit 1 for update`,
    [input.membershipId],
  )).rows[0];
  if (!schedule) return null;
  const cadence = cadenceOf(schedule.billing_cadence);
  if (!cadence) return null;
  const last = dueDateOf({ crm_next_bill_on: asDay(schedule.crm_next_bill_on), gymdesk_next_bill_on: asDay(schedule.gymdesk_next_bill_on) }) || input.today;
  const anchor = row.anchor_day ?? (asDay(schedule.gymdesk_next_bill_on) ? Number(String(schedule.gymdesk_next_bill_on).slice(8, 10)) : row.start_day);
  const next = regularDateFrom(last, cadence, anchor, addDays(input.today, 1));
  await client.query(`update imported_billing_schedules set schedule_status = 'active' where id = $1`, [schedule.id]);
  await setBillDate(client, { scheduleId: schedule.id, to: next });
  return next;
}

/** The memberships only this student is on. A membership shared with another current student goes on. */
export async function ownMemberships(client: Sql, memberId: string, statuses: string[]): Promise<string[]> {
  return (await client.query(
    `select ms.id::text as id from memberships ms join membership_members mm on mm.membership_id = ms.id
      where mm.member_id = $1 and ms.status::text = any($2::text[])
        and not exists (select 1 from membership_members o join members m on m.id = o.member_id
                         where o.membership_id = ms.id and o.member_id <> $1 and m.status::text not in ('cancelled', 'inactive'))
      order by ms.id for update of ms`,
    [memberId, statuses],
  )).rows.map(row => String(row.id));
}
