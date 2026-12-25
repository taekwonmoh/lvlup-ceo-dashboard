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
import { matchDays } from './billing-gymdesk-check.ts';
import { applyImportedDiscount, billsTogether, dueDateOf, loadPayments, loadSchoolBilling, merchantAccountId, planBillingRun, scheduledCents } from './billing-plan.ts';
import { addDays } from './billing.ts';
import { findCardPayload } from './card-guard.ts';
import { asDay, chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { introByHand, introSince, loadIntroBills } from './intro-bills.ts';
import { followIntroCredit } from './intro-credit.ts';
import type { Queryable } from './payment-link.ts';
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
async function whoCollects(db: Queryable, row: Record<string, any>, dueOn: string | null): Promise<{ gymdeskCollects: boolean; deskCollects: boolean; startOn: string | null }> {
  const school = (await loadSchoolBilling(db, chicagoToday())).get(merchantAccountId(String(row.location_id), row.merchant_location_id));
  const notHere = !school?.startOn || !school.gate.liveEnabled || (dueOn !== null && dueOn < school.startOn);
  return { gymdeskCollects: notHere && row.source !== 'crm', deskCollects: notHere && row.source === 'crm', startOn: school?.startOn || null };
}

/** True when a payment taken at the desk already covers this bill, by the billing run's own matching. A credit is not a payment. */
async function paidAtDesk(db: Queryable, row: Record<string, any>, dueOn: string | null): Promise<boolean> {
  if (!dueOn) return false;
  const today = chicagoToday();
  const { lines } = await planBillingRun(db, { on: dueOn > today ? dueOn : today, locationIds: [String(row.location_id)], scheduleIds: [String(row.id)] });
  return lines.some(line => line.dueOn === dueOn && line.action === 'settle' && line.reason !== 'account_credit');
}

/**
 * The same-day intro credit staff take off this payment themselves, and whether the desk already
 * took what is left. Brothers and sisters can be paid in one sale under one name, so a child with
 * no credit of their own is looked at too when one of the others has it. Null when nobody does.
 */
async function byHand(db: Queryable, row: Record<string, any>, input: { dueOn: string | null; cents: number; startOn: string | null }): Promise<{ creditCents: number; dueCents: number; paid: boolean } | null> {
  const { dueOn } = input;
  if (!dueOn) return null;
  // The bills of this family due on that day, the one being looked at first.
  const bills = (await db.query(
    `${SCHEDULE.replace('select ', `select f.family_id::text as family_id, array(select mm.member_id::text from membership_members mm where mm.membership_id = f.id) as member_ids, s.billing_cadence, `)}
       join memberships f on f.id = s.membership_id
      where f.family_id = (select family_id from memberships where id = $1) and s.schedule_status = 'active' and s.location_id = $2
      order by s.membership_id = $1 desc, s.id`,
    [row.membership_id, row.location_id],
  )).rows.map(bill => ({ ...priceOf(bill), familyId: String(bill.family_id), membershipId: String(bill.membership_id), members: bill.member_ids as string[], cadence: bill.billing_cadence as string | null }))
    .filter(bill => bill.dueOn === dueOn)
    .map(bill => (bill.membershipId === String(row.membership_id) ? { ...bill, cents: input.cents } : bill));
  const intros = await loadIntroBills(db, bills.flatMap(bill => bill.members));
  const creditOf = (bill: typeof bills[number]) => Math.min(bill.cents, introByHand(intros, { membershipId: bill.membershipId, dueOn, startOn: input.startOn }));
  const need = (bill: typeof bills[number]) => bill.cents - creditOf(bill);
  const [mine, ...others] = bills;
  if (!mine || !bills.some(bill => creditOf(bill) > 0)) return null;
  const creditCents = creditOf(mine);
  // Brothers and sisters who enrolled together are paid for from the day they did.
  const since = [mine, ...others].map(bill => introSince(intros, { membershipId: bill.membershipId, dueOn })).find(Boolean) || addDays(dueOn, -matchDays(mine.cadence));
  const { ledger } = await loadPayments(db, { families: [mine.familyId], gymdeskIds: [], from: since, on: [dueOn, chicagoToday()].sort()[1] });
  const taken = ledger.filter(payment => payment.locationId === row.location_id && (payment.periodOn ? payment.periodOn === dueOn : payment.on >= since));
  const isFor = (payment: typeof taken[number], bill: typeof mine) => (payment.membershipId ? payment.membershipId === bill.membershipId : !payment.memberId || bill.members.includes(payment.memberId));
  const paid = need(mine) > 0 && (taken.filter(payment => isFor(payment, mine)).reduce((sum, payment) => sum + payment.left, 0) >= need(mine)
    || taken.some(payment => !payment.named && payment.left === payment.cents && billsTogether(payment.cents, [mine], others, need).some(set => set.some(bill => isFor(payment, bill)))));
  return { creditCents, dueCents: need(mine), paid };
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
  const { startOn, ...who } = await whoCollects(db, rows[0], dueOn);
  const priced = once?.skip === true ? 0 : once?.new_amount_cents == null ? cents : Number(once.new_amount_cents);
  const intro = who.deskCollects ? await byHand(db, rows[0], { dueOn, cents: priced, startOn }) : null;
  return {
    amountCents: cents,
    nextBillOn: dueOn,
    /** Another price is already set to start after the next payment. */
    later: laterPrice(rows[0], { dueOn, cents }),
    planName: String(rows[0].plan_name || ''),
    scheduleId: String(rows[0].id),
    canChangePrice: seesMoney(actor),
    ...who,
    /** The same-day intro credit staff take off this payment themselves. It is not in the ledger. */
    introCredit: intro?.creditCents ? { creditCents: intro.creditCents, dueCents: intro.dueCents } : null,
    paidAtDesk: who.deskCollects && (intro?.paid || await paidAtDesk(db, rows[0], dueOn)),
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
    await followIntroCredit(client, { membershipId: String(row.membership_id), by: actor.email });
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
