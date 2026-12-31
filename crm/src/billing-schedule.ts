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
import { advanceBillDate, cadenceOf, dateAfterHold, dueDateOf, holdOn, loadHolds, longPriceSql, merchantAccountId, owedAgainNow, paidDaysAfterMove } from './billing-plan.ts';
import { asDay } from './dates.ts';
import { CrmError } from './errors.ts';
import { inclusiveDays } from './hold-proration.ts';
import type { Sql } from './query.ts';
import { loadSplits, movedDates } from './split-terms.ts';
import { moveChosenCredit } from './tuition-credits.ts';
import { applyCurrentRateOnRejoin } from './cancel-policy.ts';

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
 * A price or a skip for one payment belongs to that payment, so it goes where the payment goes.
 * The new day replaces a one-time day. Refuses when the new day already has a change of its own.
 */
async function moveOneTimeChange(client: Sql, input: { scheduleId: string; from: string; to: string }): Promise<void> {
  const open = `membership_id = (select membership_id from imported_billing_schedules where id = $1) and undone_at is null`;
  const found = (await client.query(
    `select id, due_on::text as due_on, skip, new_amount_cents from scheduled_payment_overrides
      where ${open} and due_on in ($2::date, $3::date) for update`, [input.scheduleId, input.from, input.to],
  )).rows;
  const mine = found.find(row => row.due_on === input.from);
  if (!mine) return;
  if (!mine.skip && mine.new_amount_cents == null) {
    await client.query(`update scheduled_payment_overrides set undone_at = now(), undone_by = 'moved' where id = $1`, [mine.id]);
    return;
  }
  if (found.length > 1) {
    throw new CrmError(409, 'one_time_change', 'Both this payment and one already on that day have a one-time price or skip. Undo one of them first. Nothing was changed.');
  }
  await client.query(`update scheduled_payment_overrides set due_on = $2::date, new_due_on = null where id = $1`, [mine.id, input.to]);
}

/**
 * The desk may have taken this bill already, before its day. The payment is kept by the bill's day, so it
 * goes along, or the family would be asked for the same month twice. A card charge with no answer yet, too.
 */
async function moveDeskPayment(client: Sql, input: { scheduleId: string; from: string; to: string; anchorDay?: number; sameBill: boolean }): Promise<void> {
  const row = (await client.query(
    `/* hold-billing */
     select s.billing_cadence, ms.anchor_day,
            (select array_agg(distinct p.period_on::text) from manual_payments p
              where p.membership_id = s.membership_id and p.period_on >= $2::date and p.source is distinct from 'recurring' and p.entry_type = 'payment' and p.status = 'paid') as paid,
            (select array_agg(c.detail->'due'->>'periodOn') from billing_gateway_claims c
              where c.kind = 'charge' and c.detail->'due'->>'key' like 'bill:' || s.id || ':%') as asked
       from imported_billing_schedules s left join memberships ms on ms.id = s.membership_id where s.id = $1`,
    [input.scheduleId, input.from],
  )).rows[0];
  const anchor = input.anchorDay ?? (row?.anchor_day == null ? dayOf(input.to) : Number(row.anchor_day));
  // Months paid ahead go along, so two payments never end up on one bill.
  const moves = [...paidDaysAfterMove([...new Set<string>([...(row?.paid || []), ...(row?.asked || [])])].sort(), input.from, input.to, cadenceOf(row?.billing_cadence), anchor, input.sameBill)];
  const days = [input.scheduleId, moves.map(([from]) => from), moves.map(([, to]) => to)];
  await client.query(
    `/* hold-billing */ update manual_payments p set period_on = m.to_day from imported_billing_schedules s, unnest($2::date[], $3::date[]) as m(from_day, to_day)
      where s.id = $1 and p.membership_id = s.membership_id and p.period_on = m.from_day and p.source is distinct from 'recurring'`,
    days,
  );
  await client.query(
    `/* hold-billing */ update billing_gateway_claims
        set detail = jsonb_set(jsonb_set(jsonb_set(detail, '{periodOn}', to_jsonb(m.to_day)), '{due,periodOn}', to_jsonb(m.to_day)), '{due,key}', to_jsonb('bill:' || $1::text || ':' || m.to_day))
       from unnest($2::text[], $3::text[]) as m(from_day, to_day)
      where kind = 'charge' and detail->'due'->>'key' = 'bill:' || $1::text || ':' || m.from_day`,
    days,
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
 * from there. Returns the bill date after that one. `from` is the bill the person looked at: a
 * payment saved a moment ago may have closed it, and then the next one stays where it is.
 */
export async function moveBillingDay(client: Sql, input: { scheduleId: string; from?: string | null; to: string }): Promise<string | null> {
  // A hold being placed locks the membership first and this locks the schedule first. Taking turns, neither is refused.
  const whose = (await client.query(`/* hold-billing */ select membership_id::text as id from imported_billing_schedules where id = $1`, [input.scheduleId])).rows[0];
  if (whose?.id) await lockHolds(client, String(whose.id));
  const was = (await client.query(`select coalesce(crm_next_bill_on, gymdesk_next_bill_on)::text as due_on from imported_billing_schedules where id = $1 for update`, [input.scheduleId])).rows[0];
  if (input.from !== undefined && (was?.due_on ?? null) !== input.from) throw new CrmError(409, 'other_bill', 'That is not this member\'s oldest open bill any more. Nothing was changed. Load it again.');
  if (was?.due_on && was.due_on !== input.to) {
    const move = { scheduleId: input.scheduleId, from: String(was.due_on), to: input.to };
    await moveChosenCredit(client, move);
    await moveOneTimeChange(client, move);
    await moveDeskPayment(client, { ...move, anchorDay: dayOf(input.to), sameBill: true });
  }
  await setBillDate(client, { scheduleId: input.scheduleId, to: input.to });
  // A person picked a day after the hold. The hold does not move the bill again from there.
  await client.query(
    `update holds h set bill_move = 'done' from imported_billing_schedules s
      where s.id = $1 and h.membership_id = s.membership_id and h.skipped_from is null and h.end_on < $2::date`,
    [input.scheduleId, input.to],
  );
  const row = (await client.query(`select membership_id, billing_cadence from imported_billing_schedules where id = $1`, [input.scheduleId])).rows[0];
  if (row?.membership_id) await setAnchorDay(client, String(row.membership_id), dayOf(input.to));
  const cadence = cadenceOf(row?.billing_cadence);
  return cadence && advanceBillDate(input.to, cadence, dayOf(input.to));
}

/**
 * Remember which bill date a hold moved, so the move can be undone if the hold changes. True when
 * the hold moves the same payment by days, and false when it skips that payment: see moveWithHold.
 */
export async function markHoldMove(client: Sql, membershipId: string, from: string, to: string): Promise<boolean> {
  const hold = holdOn((await loadHolds(client, [membershipId])).get(membershipId), from);
  // GymDesk kept the dates until now. The paid days that are left move along with the bill.
  const taken = hold?.id ? (await client.query(
    `update holds h set paid_days_moved = 0 from memberships ms
      where h.id = $1 and h.bill_move = 'gymdesk' and h.skipped_from is null and h.paid_days_moved is null and ms.id = h.membership_id and ms.paid_through_on >= h.start_on returning h.id`, [hold.id],
  )).rows?.length : 0;
  if (hold?.id) await client.query(`update holds set skipped_from = $2::date, moved_to = $3::date, bill_move = 'crm' where id = $1 and skipped_from is null`, [hold.id, from, to]);
  // This kind of hold moves the billing day for good. Going back to the old day would charge the next month early.
  if (hold?.shift && !hold.skippedFrom) await setAnchorDay(client, membershipId, dayOf(to));
  if (taken) await moveFamilyHoldDates(client, membershipId);
  return hold?.shift === true;
}

/**
 * A hold moved the next bill to another day. Money the desk already took for it always goes along.
 * A credit, a skip, or a one-time price goes along only when it is the same payment on a later day
 * (sameBill). It stays behind when the hold skips that payment and the next one is billed. The new
 * day replaces a one-time day. A day that has its own change keeps that one: unlike
 * moveOneTimeChange this never refuses, because the morning run cannot stop to ask.
 */
export async function moveWithHold(client: Sql, input: { scheduleId: string; membershipId: string; from: string; to: string; sameBill: boolean }): Promise<void> {
  await moveDeskPayment(client, input);
  if (input.sameBill) await moveChoices(client, input);
}

/** A credit, a skip, or a one-time price goes along with its payment. */
async function moveChoices(client: Sql, input: { scheduleId: string; membershipId: string; from: string; to: string }): Promise<void> {
  await moveChosenCredit(client, input);
  await client.query(
    `/* hold-billing */ update scheduled_payment_overrides o set due_on = $3::date, new_due_on = null,
            undone_at = case when not o.skip and o.new_amount_cents is null then now() end,
            undone_by = case when not o.skip and o.new_amount_cents is null then 'moved' end
      where o.membership_id = $1 and o.due_on = $2::date and o.undone_at is null
        and not exists (select 1 from scheduled_payment_overrides x where x.membership_id = $1 and x.due_on = $3::date and x.undone_at is null)`,
    [input.membershipId, input.from, input.to],
  );
}

const dayOf = (date: string) => Number(date.slice(8, 10));
export const longDay = (day: string): string => new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' });

async function setAnchorDay(client: Sql, membershipId: string, day: number): Promise<void> {
  await client.query(`update memberships set anchor_day = $2 where id = $1`, [membershipId, day]);
}

/**
 * A hold a family placed also moves the paid-through and end dates of the membership by the
 * length of the hold. Works out the difference each time, so a hold that ends early gives the
 * unused days back, and nothing moves twice. Other holds do not have these columns filled in.
 * While a cancellation is planned the end date is the agreed last day, so that one stays, and
 * the end date to go back to moves instead.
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
    const ending = term ? (await client.query(
      `/* hold-billing */ update scheduled_cancellations set prior_ends_on = prior_ends_on + $2::int, updated_at = now() where membership_id = $1 and status = 'scheduled' returning id`, [membershipId, term],
    )).rows.length > 0 : false;
    await client.query(`/* hold-billing */ update memberships
          set paid_through_on = paid_through_on + $2::int, ends_on = ends_on + $3::int, next_bill_on = greatest(next_bill_on, case when next_bill_on is not null then paid_through_on + $2::int end)
        where id = $1`, [membershipId, paid, ending ? 0 : term]);
    await client.query(`/* hold-billing */ update holds set paid_days_moved = paid_days_moved + $2::int, term_days_moved = term_days_moved + $3::int where id = $1`, [row.id, paid, term]);
  }
}

type HoldMove = { from: string; to: string | null; shift: boolean };

/** The bill dates holds moved, with nothing billed since. Oldest first. */
async function holdMoves(client: Sql, membershipId: string): Promise<HoldMove[]> {
  return (await client.query(
    `/* hold-billing */
     select h.skipped_from::text as skipped_from, h.moved_to::text as moved_to,
            (exists (select 1 from membership_freezes f where f.hold_id = h.id and f.billing_mode = 'shift') or ${longPriceSql('h.membership_id')}) as shift
       from holds h
      where h.membership_id = $1 and h.skipped_from >= h.start_on
        and not exists (select 1 from imported_billing_schedules s
                         where s.membership_id = h.membership_id and s.crm_billed_through_on >= h.skipped_from)
      order by h.skipped_from`,
    [membershipId],
  )).rows.map(row => ({ from: String(row.skipped_from), to: asDay(row.moved_to), shift: row.shift === true }));
}

/** No hold put the bill on this day, so a person did. A move from before moved_to was kept does not say. */
const pickedByHand = (moves: HoldMove[], now: string | null) => moves.length > 0 && moves.every(move => move.to) && !moves.some(move => move.to === now);

/** The day staff moved the next payment to after a hold had moved it, or null. */
export async function dayPickedByStaff(client: Sql, membershipId: string): Promise<string | null> {
  const rows = (await client.query(
    `/* hold-billing */ select (case when crm_date_owned and crm_next_bill_on is null then null else coalesce(crm_next_bill_on, gymdesk_next_bill_on) end)::text as due from imported_billing_schedules where membership_id = $1 and schedule_status = 'active'`, [membershipId],
  )).rows;
  const now = rows.length === 1 ? asDay(rows[0].due) : null;
  return now && pickedByHand(await holdMoves(client, membershipId), now) ? now : null;
}

/** A coming payment staff skipped or changed by hand. It is kept by its date, so it would be lost if the hold moved that date. */
export async function paymentChangedByStaff(client: Sql, membershipId: string, holdStart: string): Promise<string | null> {
  const row = (await client.query(
    `/* hold-billing */
     select o.due_on::text as due_on from scheduled_payment_overrides o
      where o.membership_id = $1 and o.undone_at is null and o.due_on >= $2::date
        and o.due_on >= all (select coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on) from imported_billing_schedules s
                              where s.membership_id = o.membership_id and s.schedule_status = 'active' and coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on) is not null)
      order by o.due_on limit 1`,
    [membershipId, holdStart],
  )).rows[0];
  return asDay(row?.due_on);
}

/**
 * Before a family's hold gets another last day, or is voided. Other holds are left as they were.
 * GymDesk then has the wrong dates as well, so its reminder opens again.
 */
export async function beforeFamilyHoldChange(client: Sql, holdId: string | null | undefined, change: { endOn: string | null } | 'void'): Promise<void> {
  if (!holdId) return;
  const hold = (await client.query(
    `/* hold-billing */ select membership_id::text as membership_id, family_hold_id::text as family_hold_id, start_on::text as start_on, end_on::text as end_on, bill_move
       from holds where id = $1 and family_hold_id is not null`, [holdId],
  )).rows[0];
  if (!hold?.family_hold_id || (change !== 'void' && asDay(hold.end_on) === change.endOn)) return;
  const day = hold.bill_move === 'gymdesk' ? null : await paymentChangedByStaff(client, String(hold.membership_id), String(hold.start_on));
  if (day) throw new CrmError(409, 'payment_changed', `Staff already changed the payment due on ${longDay(day)}, and this would move it. Undo that payment change first, then change the hold.`);
  await client.query(
    `/* hold-billing */ update family_holds set gymdesk_done_at = null, gymdesk_done_by = null, gymdesk_task = case when $2 then 'unfreeze' else gymdesk_task end where id = $1 and gymdesk_task = 'freeze'`,
    [hold.family_hold_id, change === 'void'],
  );
}

/** SQL: bill `i` is open because its money went back, and only the desk takes it. A disputed one waits for the answer. */
const HELD_BACK = `i.reason in ('payment_refunded', 'payment_returned') and i.needs_staff and i.gateway_transaction_id is null
  and not exists (select 1 from merchant_accounts a where a.tuition_billing_on and a.billing_start_on <= i.bill_date
    and a.location_id = coalesce((select r.merchant_location_id from merchant_routes r where r.location_id = i.location_id), i.location_id))`;

/**
 * The months of one schedule that the desk was paid for, whose money all went back, and whose day is
 * inside a hold with dates. The newest first. Nobody paid them, so the hold covers them like any other month.
 */
async function emptyMonths(client: Sql, membershipId: string, scheduleId: string): Promise<Array<{ itemId: string; on: string; shift: boolean }>> {
  const open = (await client.query(
    `/* hold-billing */ select i.id::text as id from recurring_billing_items i join imported_billing_schedules s on s.id = i.schedule_id and s.source = 'crm' where i.schedule_id = $1 and ${HELD_BACK}`, [scheduleId],
  )).rows.map(row => String(row.id));
  if (!open.length) return [];
  const holds = (await loadHolds(client, [membershipId])).get(membershipId) || [];
  return (await owedAgainNow(client, [scheduleId])).filter(bill => open.includes(bill.itemId) && bill.nothingKept && !bill.creditCents).flatMap(bill => {
    const over = holds.filter(hold => hold.startOn <= bill.dueOn && (!hold.endOn || hold.endOn >= bill.dueOn));
    return over.length && over.every(hold => hold.endOn) ? [{ itemId: bill.itemId, on: bill.dueOn, shift: over.some(hold => hold.shift) }] : [];
  }).sort((a, b) => b.on.localeCompare(a.on));
}

/** This month is not owed on its old day any more: the hold passed it, or moved it. */
async function dropMonth(client: Sql, itemId: string): Promise<void> {
  const row = (await client.query(
    `/* hold-billing */ update recurring_billing_items set status = 'skipped', reason = 'on_hold', needs_staff = false, live_claim = false, retry_on = null, settled_with = '[]'::jsonb, updated_at = now()
      where id = $1 returning membership_id, bill_date::text as bill_date`, [itemId],
  )).rows[0];
  await client.query(`/* hold-billing */ delete from billing_charge_ledger where membership_id = $1 and period_on = $2::date and status = 'failed'`, [row.membership_id, row.bill_date]);
}

/**
 * Go back over the empty months right before `due`, as if they had never been closed. Answers the first
 * day the bill date starts from again, and how many months come before `due` now. One with a paid month
 * after it, or a day staff picked after it, cannot be gone back to. A hold that skips months has passed
 * it all the same. When the hold moves the bill by days, that month stays on the list, and the desk
 * takes it after the hold.
 */
async function reopenEmptyMonths(client: Sql, input: { membershipId: string; scheduleId: string; due: string; cadence: Cadence | null; canGoBack: boolean }): Promise<{ first: string; months: number }> {
  let first = input.due;
  let months = 0;
  for (const month of await emptyMonths(client, input.membershipId, input.scheduleId)) {
    const last = input.canGoBack && input.cadence && advanceBillDate(month.on, input.cadence, dayOf(first)) === first && !(await client.query(
      `/* hold-billing */ select 1 from recurring_billing_items where schedule_id = $1 and bill_date > $2::date and (status in ('charged', 'settled', 'waived') or needs_staff or live_claim)
        union all select 1 from imported_billing_schedules where id = $1 and crm_billed_through_on >= $3::date`, [input.scheduleId, month.on, first],
    )).rows.length;
    if (!last && month.shift) continue;
    await dropMonth(client, month.itemId);
    if (!last) continue;
    await client.query(`/* hold-billing */ update imported_billing_schedules set crm_billed_through_on = $2::date - 1 where id = $1`, [input.scheduleId, month.on]);
    first = month.on;
    months += 1;
  }
  return { first, months };
}

/**
 * All the money of a month went back, or a hold was saved, and the hold covers the day of that month:
 * work the bill date out again. `wait` false is for a refund in progress. It never waits for
 * somebody who has the schedule or is placing a hold, and then the next look at the desk's bills does this.
 */
export async function moveEmptyMonths(client: Sql, scheduleIds: string[], wait: boolean): Promise<void> {
  const rows = (await client.query(
    `/* hold-billing */ select distinct s.id::text as id, i.membership_id::text as membership_id from recurring_billing_items i
       join imported_billing_schedules s on s.id = i.schedule_id and s.membership_id = i.membership_id and s.source = 'crm' and s.schedule_status = 'active'
      where i.schedule_id = any($1::uuid[]) and ${HELD_BACK}
        and exists (select 1 from holds h where h.membership_id = i.membership_id and h.start_on <= i.bill_date and h.end_on >= i.bill_date)`,
    [scheduleIds],
  )).rows;
  for (const { id, membership_id: membershipId } of rows) {
    if (wait) await lockHolds(client, membershipId);
    else {
      const free = (await client.query(`/* hold-billing */ select pg_try_advisory_xact_lock(hashtext($1)) as free`, ['membership-hold:' + membershipId])).rows[0].free === true
        && (await client.query(`/* hold-billing */ select 1 from imported_billing_schedules where id = $1 for update skip locked`, [id])).rows.length > 0;
      if (!free) continue;
    }
    if ((await emptyMonths(client, membershipId, id)).length) await refreshHoldDate(client, membershipId);
  }
}

/**
 * Work the bill date out again after a hold was added, changed, ended, or cancelled.
 * Goes back to the date the hold moved, unless something was billed since, and moves it
 * again if a hold still covers it. A hold with no end date leaves the bill where it is.
 * A bill a person has moved since stays where they put it, and a date GymDesk still keeps is
 * left to GymDesk.
 */
export async function refreshHoldDate(client: Sql, membershipId: string): Promise<void> {
  await moveFamilyHoldDates(client, membershipId);
  const schedules = (await client.query(
    `select s.id::text as id, s.crm_next_bill_on::text as crm_next_bill_on, s.gymdesk_next_bill_on::text as gymdesk_next_bill_on,
            s.crm_date_owned, s.crm_billed_through_on::text as billed_through_on, s.billing_cadence, ms.anchor_day
       from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
      where s.membership_id = $1 and s.schedule_status = 'active' for update of s`,
    [membershipId],
  )).rows;
  if (!schedules.length) return;
  const moved = await holdMoves(client, membershipId);
  const dateOf = (row: Record<string, any>) => dueDateOf({ crm_next_bill_on: asDay(row.crm_next_bill_on), gymdesk_next_bill_on: asDay(row.gymdesk_next_bill_on), crm_date_owned: row.crm_date_owned === true });
  const back = schedules.length === 1 && pickedByHand(moved, dateOf(schedules[0])) ? null : moved[0]?.from ?? null;
  const shifted = moved.some(row => row.shift);
  if (back) await client.query(`update holds set skipped_from = null, moved_to = null where membership_id = $1 and skipped_from >= start_on and skipped_from >= $2::date`, [membershipId, back]);
  for (const row of schedules) {
    const now = dateOf(row);
    if (!now) continue;
    const due = back && back < now ? back : now;
    const cadence = cadenceOf(row.billing_cadence);
    const imported = dayOf(asDay(row.gymdesk_next_bill_on) || due);
    let anchor = Number(row.anchor_day ?? imported);
    if (back && shifted) {
      // The billing day goes back too. A bill on Feb 28 may really be on the 31st.
      anchor = dayOf(addDays(back, 1)) === 1 ? Math.max(dayOf(back), imported) : dayOf(back);
      await setAnchorDay(client, membershipId, anchor);
    }
    const { first, months } = await reopenEmptyMonths(client, { membershipId, scheduleId: String(row.id), due, cadence, canGoBack: schedules.length === 1 && !pickedByHand(moved, now) });
    // What was chosen or paid for the month after them goes back to that month's own day first.
    if (first !== due && due !== now) await moveWithHold(client, { scheduleId: String(row.id), membershipId, from: now, to: due, sameBill: shifted });
    let to = first;
    // A hold that moves the bill by days moves the same payment, so what was chosen for it goes along.
    let sameBill = first === due && !!back && shifted;
    // The empty months that still come before the month of `due`. A hold that skips months passes them first.
    let before = months;
    for (let step = 0; cadence && step < 24; step += 1) {
      const hold = holdOn((await loadHolds(client, [membershipId])).get(membershipId)?.filter(item => !item.gymdesk), to);
      if (!hold?.endOn) break;
      const next = dateAfterHold(to, { ...hold, endOn: hold.endOn }, cadence, anchor);
      await markHoldMove(client, membershipId, to, next);
      for (let day = to; !hold.shift && before && day < next; day = advanceBillDate(day, cadence, anchor)) before -= 1;
      if (hold.shift) anchor = dayOf(next);
      sameBill ||= hold.shift;
      to = next;
    }
    if (first === due && to === now) continue;
    if (first !== due) {
      // What was paid for the months after the empty ones stays with those months. An ordinary sale has no day,
      // so an empty month cannot say where they are: count them from `due`.
      let ahead = to;
      for (let month = 0; cadence && month < before; month += 1) ahead = advanceBillDate(ahead, cadence, anchor);
      if (ahead !== due) await moveWithHold(client, { scheduleId: String(row.id), membershipId, from: due, to: ahead, sameBill });
      // The first empty month is still owed, on another day. A price set for it goes along.
      if (before === months && to !== first) await moveChoices(client, { scheduleId: String(row.id), membershipId, from: first, to });
    } else await moveWithHold(client, { scheduleId: String(row.id), membershipId, from: now, to, sameBill });
    await setBillDate(client, { scheduleId: row.id, to });
  }
}

/** Two holds on one membership take turns, whoever places them. Held until the transaction ends. */
export async function lockHolds(client: Sql, membershipId: string): Promise<void> {
  await client.query(`/* hold-billing */ select pg_advisory_xact_lock(hashtext($1))`, ['membership-hold:' + membershipId]);
}

/** Stops a second hold on top of one the family placed online. Both would move the next payment. */
export async function refuseOverFamilyHold(client: Sql, membershipId: string, startOn: string, endOn: string | null, exceptHoldId: string | null = null): Promise<void> {
  await lockHolds(client, membershipId);
  const taken = await client.query(
    `/* hold-billing */
     select true as taken from holds
      where membership_id = $1 and family_hold_id is not null and status::text in ('approved', 'active')
        and ($3::date is null or start_on <= $3::date) and (end_on is null or end_on >= $2::date) and id is distinct from $4::uuid limit 1`,
    [membershipId, startOn, endOn, exceptHoldId],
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

/** How the reason of the first After School payment begins: the week, and what is added to it. A new price before it goes through finds it with this (billing-price.ts). */
export const FIRST_WEEK = 'First week ';
/** The whole reason, for the database: "First week $129 and 2 weeks before it (Jan 19, 2027, Jan 26, 2027) and the one-time $100 signup fee". */
export const FIRST_WEEK_WHOLE = '^First week [$][0-9,.]*[0-9]( and (the week|[0-9]+ weeks) before it [(][^)]*[)])?( and the one-time [$][0-9,.]*[0-9] signup fee)?$';
/** The note on two After School bills of one child, the ended one and the new one (after-school-spots.ts). */
export const BACK_IN = 'Back in After School after a last day';
/**
 * That note is a yes to two bills because one ends before the other begins. Once the ended one goes on into
 * the time of the other, the yes is taken away, and billing asks which one is right instead of charging both.
 */
export async function askAboutBothAgain(client: Sql, membershipId: string, locationId: string): Promise<void> {
  if (locationId !== 'goninjaW') return;
  await client.query(
    `delete from billing_second_plans_ok k using imported_billing_schedules s, memberships ms, imported_billing_schedules o, memberships om
      where s.membership_id = $1 and ms.id = s.membership_id and om.id = o.membership_id and k.note = $2 and o.id <> s.id
        and s.id in (k.schedule_id, k.other_schedule_id) and o.id in (k.schedule_id, k.other_schedule_id)
        and coalesce(ms.ends_on >= om.started_on, true) and coalesce(om.ends_on >= ms.started_on, true)`, [membershipId, BACK_IN]);
}
/** The child of this membership has a last day on it, and a newer After School membership that begins after that day. */
export async function isBackAfter(client: Sql, membershipId: string, locationId: string): Promise<boolean> {
  return locationId === 'goninjaW' && !!(await client.query(
    `select 1 from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
       join billing_second_plans_ok k on s.id in (k.schedule_id, k.other_schedule_id) and k.note = $2
       join imported_billing_schedules o on o.id in (k.schedule_id, k.other_schedule_id) and o.id <> s.id join memberships om on om.id = o.membership_id
      where ms.id = $1 and om.started_on > ms.ends_on and om.status::text in ('active', 'past_due', 'hold', 'pending_cancel') limit 1`, [membershipId, BACK_IN])).rows[0];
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
  // A membership that has not begun ends on its first day: a last day before it is not allowed.
  await client.query(
    `update memberships set status = 'cancelled', next_bill_on = null, ends_on = greatest(least(ends_on, $2::date), started_on) where id = $1`,
    [input.membershipId, input.endsOn],
  );
  await client.query(`update imported_billing_schedules set schedule_status = 'cancelled' where membership_id = $1 and schedule_status in ('active', 'paused')`, [input.membershipId]);
  // A hold that has not begun never happens. If GymDesk was told about it, that has to be undone there.
  await client.query(
    `/* hold-billing */
     update family_holds set gymdesk_task = 'unfreeze', gymdesk_done_at = null, gymdesk_done_by = null
      where gymdesk_task = 'freeze' and id in (select family_hold_id from holds where membership_id = $1 and status in ('active', 'approved') and start_on > $2::date)`,
    [input.membershipId, input.today],
  );
  await client.query(
    `update holds set status = (case when start_on > $2::date then 'denied' else 'ended' end)::hold_status,
            end_on = case when start_on > $2::date then end_on else greatest(start_on, least(coalesce(end_on, $2::date), $2::date)) end
      where membership_id = $1 and status in ('active', 'approved')`,
    [input.membershipId, input.today],
  );
  await client.query(
    `update membership_freezes set status = case when start_on > $2::date then 'cancelled' else 'ended' end, indefinite = false,
            end_on = greatest(start_on, least(coalesce(end_on, $2::date), $2::date)), updated_at = now()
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
     returning extract(day from anchor_on)::int as start_day, location_id`,
    [input.membershipId],
  )).rows[0];
  if (!row) return null;
  await applyCurrentRateOnRejoin(client, input.membershipId);
  await askAboutBothAgain(client, input.membershipId, String(row.location_id));
  const schedule = (await client.query(
    `select id::text as id, billing_cadence, gymdesk_next_bill_on::text as gymdesk_next_bill_on
       from imported_billing_schedules where membership_id = $1 and schedule_status = 'cancelled'
      order by crm_billed_through_on desc nulls last, coalesce(crm_next_bill_on, gymdesk_next_bill_on) desc nulls last, id limit 1 for update`,
    [input.membershipId],
  )).rows[0];
  const cadence = cadenceOf(schedule?.billing_cadence);
  if (cadence) await client.query(`update imported_billing_schedules set schedule_status = 'active' where id = $1`, [schedule.id]);
  // Cancelling cut a hold short. The bill it moved goes back by the days that were not used, and so do the paid days.
  await refreshHoldDate(client, input.membershipId);
  if (!cadence) return null;
  const now = (await client.query(
    `select coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text as due, ms.anchor_day
       from imported_billing_schedules s join memberships ms on ms.id = s.membership_id where s.id = $1`,
    [schedule.id],
  )).rows[0];
  const last = asDay(now?.due) || input.today;
  const anchor = now?.anchor_day ?? (asDay(schedule.gymdesk_next_bill_on) ? Number(String(schedule.gymdesk_next_bill_on).slice(8, 10)) : row.start_day);
  const next = regularDateFrom(last, cadence, anchor, addDays(input.today, 1));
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
