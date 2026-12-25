/**
 * A plan renamed or changed in GymDesk after the CRM started billing the school.
 *
 * The load cannot tell a new name from a second plan, so it keeps the old billing line and adds
 * the new one. The billing run charges neither of them until a person answers. This lists those
 * students right after the load, not only on the day a bill is due, and takes the answer in one
 * step: one plan is billed from then on, on the billing day the student already had.
 */
import { assertUuid, type Sql } from './query.ts';
import { matchDays } from './billing-gymdesk-check.ts';
import { dueDateOf, replacesSql, scheduledCents } from './billing-plan.ts';
import { asDay } from './dates.ts';
import { CrmError } from './errors.ts';
import type { Queryable } from './payment-link.ts';
import { TUITION_KINDS } from './payments-ledger.ts';

export type PlanChoice = {
  scheduleId: string; planName: string;
  /** The first bill if this plan is picked. */
  amountCents: number; nextBillOn: string | null;
  /** The day GymDesk stopped listing it. Null when GymDesk still lists it. */
  goneSince: string | null;
  /** The day it first came in. */
  since: string;
};

export type PlanPick = {
  gymdeskMemberId: string; memberId: string | null; memberNames: string; familyId: string | null; locationId: string;
  /** The line the student had first. Its bill date, holds, and payments go on, whichever plan is picked. */
  keepsId: string;
  /** False when more than one has bills or payments here, or GymDesk lists more than one now. Then somebody stops the wrong one by hand. */
  simple: boolean;
  plans: PlanChoice[];
};

const LIVE = `('active', 'past_due', 'hold', 'pending_cancel')`;
const BILLED = (alias: string) => `exists (select 1 from imported_billing_schedules o join memberships oms on oms.id = o.membership_id
  where o.schedule_status = 'active' and oms.status::text in ${LIVE} and ${replacesSql(alias, 'o')})`;

const LINES = () => `
  select s.id::text as id, s.gymdesk_first_seen_at::text as first_at, s.location_id, s.gymdesk_member_id, s.membership_id::text as membership_id, s.plan_name, s.amount_cents, s.discount_bps, s.billing_cadence,
         s.rate_2027_cents, s.rate_effective_on::text as rate_effective_on, s.crm_date_owned, s.crm_next_bill_on::text as crm_next_bill_on, s.gymdesk_next_bill_on::text as gymdesk_next_bill_on,
         (s.gymdesk_missing_at at time zone 'America/Chicago')::date::text as gone_since, (s.gymdesk_first_seen_at at time zone 'America/Chicago')::date::text as since,
         ms.family_id::text as family_id, ms.prepaid,
         (select min(mm.member_id::text) from membership_members mm where mm.membership_id = ms.id) as member_id,
         (select string_agg(btrim(concat_ws(' ', m.first_name, m.last_name)), ', ' order by m.first_name, m.id) from membership_members mm join members m on m.id = mm.member_id where mm.membership_id = ms.id) as names,
         (select jsonb_agg(jsonb_build_object('on', i.bill_date::text, 'status', i.status)) from recurring_billing_items i where i.schedule_id = s.id and i.status not in ('missing_profile')) as items,
         exists (select 1 from manual_payments p where p.membership_id = ms.id and p.period_on is not null and p.entry_type = 'payment' and p.kind = any($1::text[])) as desk_paid
    from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
   where s.schedule_status = 'active' and s.source = 'gymdesk' and ms.status::text in ${LIVE} and ${BILLED('s')}`;

/** Paid, closed, or not answered yet: more than a question about it. */
const MOVED = new Set(['charged', 'settled', 'waived', 'planned', 'unconfirmed', 'declined', 'error']);
type Item = { on: string; status: string };
const itemsOf = (row: Record<string, any>): Item[] => (row.items || []) as Item[];
const moneyOn = (row: Record<string, any>) => row.desk_paid === true || itemsOf(row).some(item => MOVED.has(item.status));

/** The line the student had first keeps its bill date once the CRM has billed it or moved it. */
const keepsDate = (first: Record<string, any>) => first.crm_date_owned === true || itemsOf(first).length > 0 || first.desk_paid === true;

function choiceOf(row: Record<string, any>, dates: Record<string, any>): PlanChoice {
  const nextBillOn = dueDateOf({ crm_next_bill_on: asDay(dates.crm_next_bill_on), gymdesk_next_bill_on: asDay(dates.gymdesk_next_bill_on) });
  const { amountCents } = scheduledCents({
    amountCents: Number(row.amount_cents), discountBps: Number(row.discount_bps || 0), rate2027Cents: row.rate_2027_cents == null ? null : Number(row.rate_2027_cents), rateEffectiveOn: asDay(row.rate_effective_on),
  }, nextBillOn || '');
  return { scheduleId: String(row.id), planName: String(row.plan_name), amountCents, nextBillOn, goneSince: asDay(row.gone_since), since: String(asDay(row.since)) };
}

/** Lines of one student that replaced each other. The first one is the line the student had first. */
function groups(rows: Array<Record<string, any>>): Array<{ rows: Array<Record<string, any>>; pick: PlanPick }> {
  const byStudent = new Map<string, Array<Record<string, any>>>();
  for (const row of rows) byStudent.set(String(row.gymdesk_member_id), [...(byStudent.get(String(row.gymdesk_member_id)) || []), row]);
  return [...byStudent.values()].filter(lines => lines.length > 1).map(lines => {
    const sorted = [...lines].sort((a, b) => Number(moneyOn(b)) - Number(moneyOn(a)) || String(a.first_at).localeCompare(String(b.first_at)));
    const [first, ...others] = sorted;
    const paidOn = itemsOf(first).filter(item => ['charged', 'settled', 'waived'].includes(item.status)).map(item => item.on);
    const covered = (row: Record<string, any>) => itemsOf(row).every(item => paidOn.some(on => Math.abs(Date.parse(on) - Date.parse(item.on)) <= matchDays(first.billing_cadence) * 86400000));
    // Two plans that both came in new may both be right, so only a plain "this one became that one" is a single answer.
    const simple = others.every(row => !moneyOn(row) && covered(row)) && lines.filter(row => !row.gone_since).length === 1 && new Set(sorted.map(row => `${row.location_id}|${row.prepaid}`)).size === 1
      && new Set(sorted.map(row => row.membership_id)).size === sorted.length;
    return { rows: sorted, pick: {
      gymdeskMemberId: String(first.gymdesk_member_id), memberId: first.member_id ? String(first.member_id) : null, memberNames: String(first.names || ''), familyId: first.family_id ? String(first.family_id) : null, locationId: String(first.location_id),
      keepsId: String(first.id), simple, plans: sorted.map(row => choiceOf(row, simple && keepsDate(first) ? first : row)),
    } };
  });
}

/** Students with a plan GymDesk replaced, at schools the CRM bills. Neither plan is billed until somebody picks. */
export async function plansToPick(db: Queryable, locationIds: string[], membershipId: string | null = null): Promise<PlanPick[]> {
  const rows = (await db.query(
    `select * from (${LINES()}
       and s.gymdesk_member_id in (select x.gymdesk_member_id from imported_billing_schedules x
            join merchant_routes mr on mr.location_id = x.location_id join merchant_accounts ma on ma.location_id = mr.merchant_location_id
           where ma.billing_start_on is not null and x.gymdesk_missing_at is not null and x.location_id = any($2::text[]) and ($3::uuid is null or exists (
             select 1 from imported_billing_schedules y where y.gymdesk_member_id = x.gymdesk_member_id and y.membership_id = $3::uuid)))) q order by names, first_at, id`,
    [TUITION_KINDS, locationIds, membershipId],
  )).rows;
  return groups(rows).map(group => group.pick);
}

/**
 * Bill this plan, and only this one. The line the student had first goes on with its own bill
 * date, history, holds, and last day, so no month is billed twice or missed. When the new plan
 * is picked, that line takes over its name and price, and the next GymDesk load finds it there.
 * Runs in the caller's transaction and charges nothing.
 */
export async function pickPlan(client: Sql, scheduleId: string): Promise<{ scheduleId: string; planName: string; amountCents: number; nextBillOn: string | null; stopped: string[]; memberId: string | null }> {
  const picked = (await client.query(`select gymdesk_member_id from imported_billing_schedules where id = $1`, [assertUuid(scheduleId)])).rows[0];
  await client.query(`select 1 from imported_billing_schedules where gymdesk_member_id = $1 and source = 'gymdesk' order by id for update`, [picked?.gymdesk_member_id ?? '']);
  const rows = (await client.query(
    `${LINES()} and s.gymdesk_member_id = $2`, [TUITION_KINDS, picked?.gymdesk_member_id ?? ''],
  )).rows;
  const group = groups(rows)[0];
  const choice = group?.pick.plans.find(plan => plan.scheduleId === scheduleId);
  if (!group || !choice) throw new CrmError(409, 'nothing_to_pick', 'This student has no plan waiting for an answer any more. Nothing was changed. Load it again.');
  if (!group.pick.simple) throw new CrmError(409, 'not_simple', 'These plans need a closer look. Stop the wrong one instead. Nothing was changed.');
  const [first, ...others] = group.rows;
  if (first.id !== scheduleId) await takeOver(client, first, others.find(row => row.id === scheduleId)!);
  const stopped = others.map(row => String(row.id));
  await client.query(`update imported_billing_schedules set schedule_status = 'cancelled', crm_date_owned = true where id = any($1::uuid[])`, [stopped]);
  await client.query(`update memberships set status = 'superseded', next_bill_on = null where id = any($1::uuid[])`, [others.map(row => row.membership_id)]);
  // Asked about before, and paid on the line that goes on.
  await client.query(
    `update recurring_billing_items set status = 'waived', live_claim = false, needs_staff = false, retry_on = null, resolved_at = now(), resolution_note = 'The student''s other plan already paid this month.', updated_at = now()
      where schedule_id = any($1::uuid[]) and status = 'skipped' and needs_staff`, [stopped]);
  await client.query(
    `update billing_charge_ledger set status = 'waived', needs_staff = false, retry_on = null, updated_at = now() where membership_id = any($1::uuid[]) and status in ('failed', 'pending')`,
    [others.map(row => row.membership_id)]);
  return { scheduleId: String(first.id), planName: choice.planName, amountCents: choice.amountCents, nextBillOn: choice.nextBillOn, stopped, memberId: group.pick.memberId };
}

/** The two lines trade plan, price, and GymDesk number. The first keeps its date once the CRM has billed or moved it. */
async function takeOver(client: Sql, first: Record<string, any>, next: Record<string, any>): Promise<void> {
  const keeps = keepsDate(first);
  const line = (await client.query(`select to_jsonb(s) as row from imported_billing_schedules s where s.id = any($1::uuid[]) order by s.id = $2::uuid desc`, [[first.id, next.id], first.id])).rows.map(row => row.row as Record<string, any>);
  // One GymDesk number, or one plan and price, is one line per student, so the second steps aside first.
  await client.query(`update imported_billing_schedules set gymdesk_subscription_id = 'replaced:' || id where id = $1`, [next.id]);
  const plan = (id: string, from: Record<string, any>) => client.query(
    `update imported_billing_schedules set plan_name = $2, amount_cents = $3, billing_cadence = $4, discount_bps = $5, rate_2027_cents = $6, rate_effective_on = $7::date, rate_source = $8,
            family_count = $9, crm_amount_owned = $10, gymdesk_subscription_id = $11, gymdesk_first_seen_at = least(gymdesk_first_seen_at, $12::timestamptz), gymdesk_seen_at = $13::timestamptz, gymdesk_missing_at = $14::timestamptz
      where id = $1`,
    [id, from.plan_name, from.amount_cents, from.billing_cadence, from.discount_bps, from.rate_2027_cents, from.rate_effective_on, from.rate_source, from.family_count, from.crm_amount_owned,
      from.gymdesk_subscription_id, from.gymdesk_first_seen_at, from.gymdesk_seen_at, from.gymdesk_missing_at]);
  await plan(String(first.id), line[1]);
  await plan(String(next.id), line[0]);
  await client.query(
    `update imported_billing_schedules set crm_date_owned = $2 or crm_date_owned,
            crm_next_bill_on = case when $2 then crm_next_bill_on else $3::date end, gymdesk_next_bill_on = case when $2 then gymdesk_next_bill_on else $4::date end,
            paid_through_on = case when $2 then paid_through_on else $5::date end
      where id = $1`,
    [first.id, keeps, line[1].crm_next_bill_on, line[1].gymdesk_next_bill_on, line[1].paid_through_on]);
  const membership = (await client.query(`select to_jsonb(m) as row from memberships m where m.id = any($1::uuid[]) order by m.id = $2::uuid desc for update`, [[first.membership_id, next.membership_id], first.membership_id])).rows.map(row => row.row as Record<string, any>);
  // The same for the memberships: a student has one membership for each plan.
  await client.query(`update memberships set gymdesk_member_id = null, gymdesk_subscription_id = null where id = $1`, [next.membership_id]);
  const terms = (id: string, from: Record<string, any>, dates: boolean) => client.query(
    `update memberships set plan_id = $2, billing_cadence = $3, discount_bps = $4, gymdesk_subscription_id = $5, gymdesk_member_id = $6,
            next_bill_on = case when $7 then $8::date else next_bill_on end, anchor_day = case when $7 then $9::smallint else anchor_day end, paid_through_on = case when $7 then $10::date else paid_through_on end
      where id = $1`,
    [id, from.plan_id, from.billing_cadence, from.discount_bps, from.gymdesk_subscription_id, from.gymdesk_member_id, dates, from.next_bill_on, from.anchor_day, from.paid_through_on]);
  await terms(first.membership_id, membership[1], !keeps);
  await terms(next.membership_id, membership[0], false);
  await client.query(
    `insert into membership_members (membership_id, member_id) select $1::uuid, mm.member_id from membership_members mm where mm.membership_id = $2::uuid on conflict do nothing`,
    [first.membership_id, next.membership_id]);
}
