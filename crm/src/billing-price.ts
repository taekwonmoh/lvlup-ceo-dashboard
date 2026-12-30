/**
 * The next tuition payment on a profile, and changing its price.
 *
 *   POST /v1/admin/billing/schedules/:id/price  { amountCents, expectedCents, reason, confirm, keepLater }
 *
 * This changes the billing schedule the morning run charges from, from the next bill on.
 * Bills already tried or closed keep the amount they had. A month whose payment went back whole is
 * nobody's paid month any more, so it costs the new price too. When another price is already set
 * to start on a later date, keepLater says whether that change still happens. Nothing here
 * charges a card.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { applyImportedDiscount, dueDateOf, feeCentsFor, loadSchoolBilling, merchantAccountId, scheduledCents, type CountedSale, type PlanReason } from './billing-plan.ts';
import { planFamily } from './billing-family.ts';
import { schoolsTakenOver } from './billing-next-run.ts';
import { saveOwedAgain } from './billing-items.ts';
import { FIRST_WEEK, FIRST_WEEK_WHOLE } from './billing-schedule.ts';
import { reasonText } from './billing-words.ts';
import { findCardPayload } from './card-guard.ts';
import { asDay, chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import type { Queryable } from './payment-link.ts';
import { AFTER_SCHOOL_AT } from './gn-words.ts';
import { dollars } from './party-words.ts';
import { plansToPick } from './plan-pick.ts';
import { TUITION_KINDS } from './payments-ledger.ts';
import { loadMerchantFee } from './pos-method.ts';
import { assertUuid, atOneMoment, withTx, type SqlPool } from './query.ts';
import { assertLegacyPriceOwner, isLegacyMembership, isOwnerActor } from './upgrade-only.ts';

/** $5,000 a payment. Past that somebody typed too many zeros. */
const MOST_CENTS = 500_000;

const SCHEDULE = `select s.id::text as id, s.location_id, s.merchant_location_id, s.membership_id::text as membership_id, s.plan_name, s.schedule_status, s.source,
         s.amount_cents, s.discount_bps, s.rate_2027_cents, s.rate_effective_on::text as rate_effective_on,
         s.crm_next_bill_on::text as crm_next_bill_on, s.gymdesk_next_bill_on::text as gymdesk_next_bill_on
    from imported_billing_schedules s`;

function priceOf(row: Record<string, any>) {
  const dueOn = dueDateOf({ crm_next_bill_on: asDay(row.crm_next_bill_on), gymdesk_next_bill_on: asDay(row.gymdesk_next_bill_on) });
  const { amountCents } = scheduledCents({
    amountCents: Number(row.amount_cents), discountBps: Number(row.discount_bps || 0), rate2027Cents: row.rate_2027_cents == null ? null : Number(row.rate_2027_cents),
    rateEffectiveOn: asDay(row.rate_effective_on),
  }, dueOn || chicagoToday());
  return { dueOn, cents: amountCents };
}

/** The price already set to start after the next bill. Null when there is none, or it is the same. */
function laterPrice(row: Record<string, any>, now: { dueOn: string | null; cents: number }): { on: string; cents: number } | null {
  const on = asDay(row.rate_effective_on);
  if (row.rate_2027_cents == null || !on || on <= (now.dueOn || chicagoToday())) return null;
  const cents = applyImportedDiscount(Math.max(0, Number(row.rate_2027_cents)), Number(row.discount_bps || 0));
  return cents === now.cents ? null : { on, cents };
}

const seesMoney = (actor: Actor) => (actor.access ? actor.access.revenue === true : actor.role === 'admin' || actor.canFinance === true);

/**
 * Who takes a bill due before the school's start date. GymDesk does, for a membership that
 * came from there, until that date is here. From then on GymDesk bills nobody at the school.
 * A membership made here is unknown to GymDesk, so only the desk can.
 */
async function whoCollects(db: Queryable, row: Record<string, any>, dueOn: string | null): Promise<{ gymdeskCollects: boolean; deskCollects: boolean }> {
  const school = (await loadSchoolBilling(db, chicagoToday())).get(merchantAccountId(String(row.location_id), row.merchant_location_id));
  const notHere = !school?.startOn || !school.gate.liveEnabled || (dueOn !== null && dueOn < school.startOn);
  const takenOver = notHere && (await schoolsTakenOver(db))(String(row.location_id), row.merchant_location_id);
  return { gymdeskCollects: notHere && !takenOver && row.source !== 'crm', deskCollects: notHere && row.source === 'crm' };
}

/**
 * True when GymDesk still charges tuition for this student, or for anybody in this family at one school.
 * It keeps its own date, so a hold here that moves the next payment does not count.
 */
export async function gymdeskStillCharges(db: Queryable, who: { memberId: string } | { familyId: string; schoolId: string }): Promise<boolean> {
  const byMember = 'memberId' in who;
  const { rows } = await db.query(
    `/* hold-billing */
     select distinct s.id, s.location_id, s.merchant_location_id, s.source,
            least(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text as due_on
       from imported_billing_schedules s
       join membership_members mm on mm.membership_id = s.membership_id
       join members m on m.id = mm.member_id
      where s.schedule_status = 'active' and s.source <> 'crm' and ${byMember ? 'm.id' : 'm.family_id'} = $1`,
    [byMember ? who.memberId : who.familyId],
  );
  const here = rows.filter((row: Record<string, any>) => 'memberId' in who
    || merchantAccountId(String(row.location_id), row.merchant_location_id) === merchantAccountId(who.schoolId, null));
  for (const row of here) if ((await whoCollects(db, row, asDay(row.due_on))).gymdeskCollects) return true;
  return false;
}

/** The billing run's reasons that still leave a bill somebody at the desk can take. */
const TAKEABLE = new Set<PlanReason | null>([
  null, 'before_start', 'older_period', 'late', 'unpaid_in_person', 'pays_in_person', 'second_plan', 'no_saved_method', 'card_expired', 'over_day_cap', 'account_credit',
  'payment_returned', 'payment_refunded', 'partial_payment',
]);
/** A payment came in that may be for this bill. Somebody at the desk looks at it before they take another one. */
const LOOK_FIRST = new Set<PlanReason | null>(['payment_month_unclear', 'paid_ahead', 'other_school_payment', 'gymdesk_unclear']);

/** How many bills ahead the desk can take, one after another. */
const MOST_AHEAD = 13;

type DeskBill = {
  dueOn: string;
  /** The day the payment is saved with. See paidOnDay in billing-plan.ts. */
  paidOnDay: string;
  amountCents: number; memberIds: string[];
  /** Paid for this bill already. amountCents is the rest. */
  paidCents: number;
  /** The ordinary sales in that. */
  countedSales: CountedSale[];
  /** Payments that may be for this bill. */
  look: Array<{ on: string; cents: number }>;
  takeable: boolean;
  /** See deskSeenCents in billing-plan.ts. */
  seenCents: number;
  /** Somebody has to answer for it first. */
  asks: boolean;
  reason: PlanReason | null;
};

/**
 * The bills of one schedule as the desk sees them, by the billing run's own matching, with the
 * whole family's payments: the days that are paid, and the first bill that is not. Months can be
 * paid ahead, one after another. A credit is not a payment, and it is not used at the desk, so
 * the desk takes the whole price.
 */
async function deskView(db: Queryable, row: Record<string, any>, dueOn: string): Promise<{ paid: Set<string>; bill: DeskBill | null }> {
  const today = chicagoToday();
  const paid = new Set<string>((await db.query(
    `select bill_date::text as on from recurring_billing_items where schedule_id = $1 and status in ('charged', 'settled', 'waived')`, [row.id],
  )).rows.map(item => String(item.on)));
  let on = dueOn > today ? dueOn : today;
  for (let step = 0; step < MOST_AHEAD; step += 1) {
    const lines = (await planFamily(db, { scheduleId: String(row.id), on, since: today })).lines.filter(line => line.scheduleId === String(row.id)).sort((a, b) => a.dueOn.localeCompare(b.dueOn));
    for (const line of lines) if (line.action === 'settle' && line.reason !== 'account_credit') paid.add(line.dueOn);
    const open = lines.find(line => !paid.has(line.dueOn) && !(line.action === 'skip' && line.moveTo));
    if (open) {
      // What was paid is off the price of a new bill already. An older one still has the payment beside it.
      const amountCents = open.kind === 'due' ? open.tuitionCents + open.creditCents : open.tuitionCents - open.deskPaidCents;
      return { paid, bill: {
        dueOn: open.dueOn, paidOnDay: open.paidOnDay, amountCents, memberIds: open.memberIds, paidCents: open.deskPaidCents, countedSales: open.countedSales, seenCents: open.deskSeenCents, reason: open.reason,
        look: LOOK_FIRST.has(open.reason) ? open.openPayments.map(payment => ({ on: payment.on, cents: payment.cents })) : [],
        asks: open.action === 'decide',
        takeable: amountCents > 0 && (TAKEABLE.has(open.reason) || LOOK_FIRST.has(open.reason)),
      } };
    }
    const last = lines[lines.length - 1];
    // A hold can move the bill past the day the next one would have been.
    const next = [last?.nextOn || '', last?.reason === 'on_hold' ? last.moveTo || '' : ''].sort()[1];
    if (!next || next <= on) break;
    on = next;
  }
  return { paid, bill: null };
}

export type BillToTake = {
  state: 'desk' | 'paid' | 'no'; locationId: string; membershipId: string | null; memberIds: string[]; amountCents: number;
  /** The day the payment is saved with. A hold may not have moved it to the bill's own day yet. */
  paidOnDay: string;
  /** Kept from payments for this bill that the plan behind amountCents counted. The ledger having more means somebody else took it since, or the plan missed one. */
  seenCents: number;
  /** Ordinary sales that pay the part amountCents leaves out. They become this bill's own when the rest is taken. */
  countedSales: CountedSale[];
  look: DeskBill['look'];
};

/** What was taken for one bill and is still here. `charged`: only what a billing run charged. */
export async function deskKeptCents(db: Queryable, membershipId: string, dueOn: string, only: 'all' | 'charged' = 'all'): Promise<number> {
  return Number((await db.query(
    `select coalesce(sum(p.amount_cents), 0)::int as cents from manual_payments p
          where p.kind = any($3::text[]) and p.status = 'paid'${only === 'charged' ? ` and p.source = 'recurring'` : ''}
            and coalesce(p.refund_of, p.payment_ref) in (select t.payment_ref from manual_payments t
                  where t.membership_id = $1::uuid and t.period_on = $2::date and t.entry_type = 'payment')`,
    [membershipId, dueOn, TUITION_KINDS],
  )).rows[0].cents);
}

/**
 * The bill the register was asked to take. Null when it is not the oldest one that schedule still has open.
 * What is paid and what is owed are read at one moment. Read one after the other, a payment somebody else
 * saves in between could be in the first and not in the second, and the bill would be taken twice.
 */
export const billToTake = (db: Queryable, scheduleId: string, dueOn: string): Promise<BillToTake | null> =>
  atOneMoment(db as SqlPool, client => readBillToTake(client as unknown as Queryable, scheduleId, dueOn));

async function readBillToTake(db: Queryable, scheduleId: string, dueOn: string): Promise<BillToTake | null> {
  const row = (await db.query(`${SCHEDULE} where s.id = $1 and s.schedule_status = 'active'`, [scheduleId])).rows[0];
  const stored = row && priceOf(row).dueOn;
  if (!stored) return null;
  const { paid, bill } = await deskView(db, row, stored);
  const paidOnDay = bill?.dueOn === dueOn ? bill.paidOnDay : dueOn;
  // What a billing run charged for it is on the bill itself, and never among the register's payments.
  const charged = row.membership_id ? await deskKeptCents(db, String(row.membership_id), paidOnDay, 'charged') : 0;
  const seenCents = charged + (bill?.dueOn === dueOn ? bill.seenCents : 0);
  const base = { locationId: String(row.location_id), membershipId: row.membership_id ? String(row.membership_id) : null, paidOnDay, seenCents };
  if (paid.has(dueOn)) return { ...base, state: 'paid', memberIds: await studentsOn(db, base.membershipId), amountCents: 0, countedSales: [], look: [] };
  if (!bill || bill.dueOn !== dueOn) return null;
  const { deskCollects } = await whoCollects(db, row, dueOn);
  return { ...base, state: deskCollects && bill.takeable ? 'desk' : 'no', memberIds: bill.memberIds, amountCents: bill.amountCents, countedSales: bill.countedSales, look: bill.look };
}

const studentsOn = async (db: Queryable, membershipId: string | null) =>
  (await db.query(`select member_id::text as id from membership_members where membership_id = $1::uuid`, [membershipId])).rows.map(row => String(row.id));

/** What this membership is billed next, from its billing schedule, or why that cannot be said. */
export async function upcomingBill(db: Queryable, actor: Actor, membershipId: string) {
  try {
    return await readBill(db, actor, membershipId);
  } catch {
    return { noBill: 'unavailable' as const };
  }
}

async function readBill(db: Queryable, actor: Actor, membershipId: string) {
  const rows: Array<Record<string, any>> = (await db.query(`${SCHEDULE} where s.membership_id = $1 and s.schedule_status = 'active'`, [membershipId])).rows;
  if (rows.length === 1 && (await plansToPick(db, [String(rows[0].location_id)], membershipId)).length) return { noBill: 'plan_replaced' as const };
  if (rows.length !== 1) return { noBill: rows.length ? 'two_schedules' as const : 'none' as const };
  const { dueOn, cents } = priceOf(rows[0]);
  const once = dueOn ? (await db.query(
    `select new_amount_cents, new_due_on::text as new_due_on, skip from scheduled_payment_overrides where membership_id = $1 and due_on = $2::date and undone_at is null`,
    [membershipId, dueOn],
  )).rows[0] : undefined;
  const who = await whoCollects(db, rows[0], dueOn);
  // A bill from before the school's first day stays the desk's after that day.
  const mine = !!dueOn && rows[0].source === 'crm' && (who.deskCollects || await deskKeptCents(db, membershipId, dueOn) > 0 || await owesDesk(db, String(rows[0].id)));
  const view = mine ? await deskView(db, rows[0], dueOn!) : null;
  const paidAtDesk = !!view && view.paid.has(dueOn!);
  const open = view?.bill && (await whoCollects(db, rows[0], view.bill.dueOn)).deskCollects ? view.bill : null;
  const fee = open?.takeable ? await loadMerchantFee(db, merchantAccountId(String(rows[0].location_id), rows[0].merchant_location_id)) : null;
  const register = open?.takeable && fee ? {
    amountCents: open.amountCents, locationId: String(rows[0].location_id),
    cardFeeCents: feeCentsFor(open.amountCents, 'card', fee), bankFeeCents: feeCentsFor(open.amountCents, 'bank', fee),
  } : null;
  const ahead = paidAtDesk && !!open && open.dueOn > dueOn!;
  return {
    amountCents: cents,
    nextBillOn: dueOn,
    /** Another price is already set to start after the next payment. */
    later: laterPrice(rows[0], { dueOn, cents }),
    planName: String(rows[0].plan_name || ''),
    scheduleId: String(rows[0].id),
    // The price of a Legacy membership is the owner's alone.
    canChangePrice: seesMoney(actor) && (isOwnerActor(actor) || !(await isLegacyMembership(db, membershipId))),
    ...who,
    paidAtDesk,
    /** The last day before this one that is already paid. */
    lastPaidOn: view ? [...view.paid].filter(day => day < dueOn!).sort().pop() ?? null : null,
    /** What the register takes for this payment. A card or bank payment adds the school's fee. */
    deskBill: ahead ? null : register,
    /** The day of the oldest payment the desk still has to take, with what is known about it. A later one only when somebody has to answer for it before the desk takes more. */
    deskOpen: open && (!ahead || (!open.takeable && open.asks)) ? { dueOn: open.dueOn, paidCents: open.paidCents, look: open.look, why: open.takeable ? null : reasonText(open.reason) } : null,
    /** The next payment is in. The family can pay the one after it now as well. */
    deskAhead: ahead && register ? { dueOn: open.dueOn, ...register, look: open.look, paidCents: open.paidCents } : null,
    /** Somebody changed only the next payment. */
    onlyNext: once ? { skip: once.skip === true, amountCents: once.new_amount_cents == null ? null : Number(once.new_amount_cents), dueOn: asDay(once.new_due_on) } : null,
  };
}

/** A bill from before this app charged here that nobody has paid, or whose payment went back. */
const owesDesk = async (db: Queryable, scheduleId: string): Promise<boolean> =>
  (await db.query(`select 1 from recurring_billing_items where schedule_id = $1 and needs_staff limit 1`, [scheduleId])).rows.length > 0;

export async function changePrice(pool: SqlPool, actor: Actor, rawId: string, body: Record<string, unknown>) {
  const amountCents = Number(body.amountCents);
  if (!Number.isInteger(amountCents) || amountCents <= 0 || amountCents > MOST_CENTS) {
    throw new CrmError(400, 'bad_amount', 'Enter a price from $0.01 to $5,000. To stop billing, hold or cancel the membership.');
  }
  const reason = String(body.reason ?? '').trim().replace(/\s+/g, ' ').slice(0, 300);
  if (!reason) throw new CrmError(400, 'note_required', 'Add a short note about why.');
  if (findCardPayload({ reason })) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
  if (body.confirm !== true) throw new CrmError(400, 'confirm_required', 'Confirm the new price.');
  return withTx(pool, async client => {
    const row = (await client.query(`${SCHEDULE} where s.id = $1 for update of s`, [assertUuid(rawId)])).rows[0];
    if (!row || !canSeeLocation(actor, String(row.location_id))) throw new CrmError(404, 'not_found', 'That billing schedule was not found.');
    if (row.schedule_status !== 'active' || !row.membership_id) throw new CrmError(409, 'not_active', 'This member is not being billed. Nothing was changed.');
    // The price of a Legacy membership is the owner's alone, higher or lower.
    await assertLegacyPriceOwner(client, actor, String(row.membership_id));
    const twins = await client.query(`select 1 from imported_billing_schedules where membership_id = $1 and id <> $2 and schedule_status = 'active'`, [row.membership_id, row.id]);
    if (twins.rowCount) throw new CrmError(409, 'two_schedules', 'This membership has two billing schedules. Stop one on the Billing run page first.');
    const was = priceOf(row);
    if (was.cents !== body.expectedCents) throw new CrmError(409, 'changed', 'The price changed since you looked. Nothing was changed here.', { amountCents: was.cents });
    const later = laterPrice(row, was);
    // The same price is still a change when it stops the one that was going to start later.
    if (was.cents === amountCents && !(later && body.keepLater === false)) throw new CrmError(400, 'same_price', 'That is already the price.');
    if (later && typeof body.keepLater !== 'boolean') {
      throw new CrmError(409, 'later_price', `The price is already set to change on ${later.on}. Say whether that change still happens. Nothing was changed.`, { later });
    }
    const kept = later && body.keepLater === true ? later : null;
    // The discount is cleared, and the later price unless it is kept, so what was typed is what is billed. An import leaves it alone.
    await client.query(
      `update imported_billing_schedules s
          set amount_cents = $2, discount_bps = 0, rate_2027_cents = $3::int, rate_source = case when $3::int is null then null else rate_source end,
              rate_effective_on = $4::date, crm_amount_owned = true,
              family_count = (select count(*)::int from memberships f join memberships me on me.family_id = f.family_id
                               where me.id = s.membership_id and f.status::text in ('active', 'past_due', 'hold', 'pending_cancel'))
        where s.id = $1`,
      [row.id, amountCents, kept?.cents ?? null, kept?.on ?? null],
    );
    // The first payment of an After School student is one amount with the signup fee. Its week follows the new price, as long as no bill was made from it. Only the whole sentence that Add a student writes is one of those.
    if (row.location_id === AFTER_SCHOOL_AT) await client.query(
      `update scheduled_payment_overrides o set new_amount_cents = o.new_amount_cents + $2::int - o.original_amount_cents, original_amount_cents = $2, reason = regexp_replace(o.reason, '^' || $4 || '[$][0-9,.]*[0-9]', $4 || $5)
        where o.membership_id = $1 and o.undone_at is null and not o.skip and o.new_amount_cents is not null and o.original_amount_cents = $3 and o.reason ~ $6
          and not exists (select 1 from recurring_billing_items i where i.membership_id = o.membership_id and i.bill_date in (o.due_on, coalesce(o.new_due_on, o.due_on)))`,
      [row.membership_id, amountCents, was.cents, FIRST_WEEK, dollars(amountCents), FIRST_WEEK_WHOLE]);
    await saveOwedAgain(client, [String(row.id)]);
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'billing_price_changed', 'billing_schedule', $2, $3, $4::jsonb)`,
      [actor.email, row.id, row.location_id, JSON.stringify({
        reason, membershipId: row.membership_id, nextBillOn: was.dueOn, before: {
          cents: was.cents, amountCents: Number(row.amount_cents), discountBps: Number(row.discount_bps || 0), rate2027Cents: row.rate_2027_cents, rateEffectiveOn: asDay(row.rate_effective_on),
        }, after: { cents: amountCents, later: kept },
      })],
    );
    return { amountCents, nextBillOn: was.dueOn, later: kept, gymdeskCollects: (await whoCollects(client as unknown as Queryable, row, was.dueOn)).gymdeskCollects, charged: false };
  });
}
