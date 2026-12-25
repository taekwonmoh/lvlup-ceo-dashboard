/**
 * The next tuition payment on a profile, and changing its price.
 *
 *   POST /v1/admin/billing/schedules/:id/price  { amountCents, expectedCents, reason, confirm, keepLater }
 *
 * This changes the billing schedule the morning run charges from, from the next bill on.
 * Bills already tried or closed keep the amount they had. When another price is already set
 * to start on a later date, keepLater says whether that change still happens. Nothing here
 * charges a card.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { applyImportedDiscount, dueDateOf, feeCentsFor, loadSchoolBilling, merchantAccountId, planBillingRun, scheduledCents, type PlanReason } from './billing-plan.ts';
import { findCardPayload } from './card-guard.ts';
import { asDay, chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import type { Queryable } from './payment-link.ts';
import { loadMerchantFee } from './pos-method.ts';
import { assertUuid, withTx, type SqlPool } from './query.ts';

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
 * came from there. A membership made here is unknown to GymDesk, so only the desk can.
 */
async function whoCollects(db: Queryable, row: Record<string, any>, dueOn: string | null): Promise<{ gymdeskCollects: boolean; deskCollects: boolean }> {
  const school = (await loadSchoolBilling(db, chicagoToday())).get(merchantAccountId(String(row.location_id), row.merchant_location_id));
  const notHere = !school?.startOn || !school.gate.liveEnabled || (dueOn !== null && dueOn < school.startOn);
  return { gymdeskCollects: notHere && row.source !== 'crm', deskCollects: notHere && row.source === 'crm' };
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

/** The billing run's reasons that still leave a bill somebody at the desk can take. Any other needs a look first. */
const TAKEABLE = new Set<PlanReason | null>([
  null, 'before_start', 'older_period', 'late', 'unpaid_in_person', 'pays_in_person', 'second_plan', 'no_saved_method', 'card_expired', 'over_day_cap', 'account_credit',
]);

/**
 * One bill as the desk sees it, by the billing run's own matching. A credit is not a payment,
 * and it is not used at the desk, so the desk takes the whole price.
 */
async function deskView(db: Queryable, row: Record<string, any>, dueOn: string) {
  const today = chicagoToday();
  const { lines } = await planBillingRun(db, { on: dueOn > today ? dueOn : today, locationIds: [String(row.location_id)], scheduleIds: [String(row.id)] });
  const line = lines.find(item => item.dueOn === dueOn);
  if (!line) return null;
  const amountCents = line.tuitionCents + line.creditCents;
  const paid = line.action === 'settle' && line.reason !== 'account_credit';
  return { paid, takeable: !paid && amountCents > 0 && TAKEABLE.has(line.reason), amountCents, memberIds: line.memberIds };
}

export type BillToTake = {
  state: 'desk' | 'paid' | 'no'; locationId: string; membershipId: string | null; memberIds: string[]; amountCents: number;
};

/** The bill the register was asked to take. Null when that schedule has no such bill next. */
export async function billToTake(db: Queryable, scheduleId: string, dueOn: string): Promise<BillToTake | null> {
  const row = (await db.query(`${SCHEDULE} where s.id = $1 and s.schedule_status = 'active'`, [scheduleId])).rows[0];
  if (!row || priceOf(row).dueOn !== dueOn) return null;
  const view = await deskView(db, row, dueOn);
  if (!view) return null;
  const { deskCollects } = await whoCollects(db, row, dueOn);
  return {
    state: view.paid ? 'paid' : deskCollects && view.takeable ? 'desk' : 'no', locationId: String(row.location_id),
    membershipId: row.membership_id ? String(row.membership_id) : null, memberIds: view.memberIds, amountCents: view.amountCents,
  };
}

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
  if (rows.length !== 1) return { noBill: rows.length ? 'two_schedules' as const : 'none' as const };
  const { dueOn, cents } = priceOf(rows[0]);
  const once = dueOn ? (await db.query(
    `select new_amount_cents, new_due_on::text as new_due_on, skip from scheduled_payment_overrides where membership_id = $1 and due_on = $2::date and undone_at is null`,
    [membershipId, dueOn],
  )).rows[0] : undefined;
  const who = await whoCollects(db, rows[0], dueOn);
  const view = who.deskCollects && dueOn ? await deskView(db, rows[0], dueOn) : null;
  const fee = view?.takeable ? await loadMerchantFee(db, merchantAccountId(String(rows[0].location_id), rows[0].merchant_location_id)) : null;
  return {
    amountCents: cents,
    nextBillOn: dueOn,
    /** Another price is already set to start after the next payment. */
    later: laterPrice(rows[0], { dueOn, cents }),
    planName: String(rows[0].plan_name || ''),
    scheduleId: String(rows[0].id),
    canChangePrice: seesMoney(actor),
    ...who,
    paidAtDesk: view?.paid === true,
    /** What the register takes for this payment. A card or bank payment adds the school's fee. */
    deskBill: view?.takeable && fee ? {
      amountCents: view.amountCents, locationId: String(rows[0].location_id),
      cardFeeCents: feeCentsFor(view.amountCents, 'card', fee), bankFeeCents: feeCentsFor(view.amountCents, 'bank', fee),
    } : null,
    /** Somebody changed only the next payment. */
    onlyNext: once ? { skip: once.skip === true, amountCents: once.new_amount_cents == null ? null : Number(once.new_amount_cents), dueOn: asDay(once.new_due_on) } : null,
  };
}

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
