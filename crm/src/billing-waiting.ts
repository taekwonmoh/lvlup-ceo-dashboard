/**
 * The bills waiting for a person, and putting a failed one back for the next morning run.
 *
 * The Billing run page, Failed payments, and Card rescue all use this, so they show the same
 * bills and offer another try only when the next run would really make one. Nothing here
 * charges a card.
 */
import { addDays } from './billing.ts';
import { planFamily } from './billing-family.ts';
import { paidTwice, saidNotTuition } from './billing-gymdesk-check.ts';
import { queueRetry } from './billing-items.ts';
import { accountName, lookIn } from './goninja-card.ts';
import { liveGatesOpen, nextRun, prettyDay, schoolsCharging } from './billing-next-run.ts';
import {
  gatewayInvoiceNumber, loadBillingConfig, loadSchoolBilling, merchantAccountId, NOT_BILLED_HERE, planBillingRun, recurringInvoiceNumber,
  type PlanLine,
} from './billing-plan.ts';
import { carrierWaits, chargeOffer, lineReason, lineView, REASON_TEXT, reasonText } from './billing-words.ts';
import type { ChargeEnv } from './charge-gate.ts';
import { asDay, chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import type { Queryable } from './payment-link.ts';
import { canceledButListed } from './gymdesk-canceled.ts';
import { plansToPick } from './plan-pick.ts';
import type { Sql } from './query.ts';
import { unpaidShares } from './split-unpaid.ts';

export const ITEM_SQL = `
  select i.id::text as id, i.schedule_id::text as schedule_id, i.membership_id::text as membership_id, i.location_id, i.bill_date::text as bill_date,
         i.amount_cents, i.credit_cents, i.fee_cents, i.total_cents, i.status, i.reason, i.attempt_count, i.first_failed_on::text as first_failed_on,
         i.retry_on::text as retry_on, i.needs_staff, i.attempted_at, i.method_label, (select coalesce(sum((x->>'cents')::int), 0)::int from jsonb_array_elements(i.settled_with) x) as paid_cents, i.payment_profile_id::text as payment_profile_id,
         coalesce((select pp.location_id from payment_profiles pp where pp.id = i.payment_profile_id), i.merchant_location_id) as account,
         ms.family_id::text as family_id, s.plan_name,
         (select min(mm.member_id::text) from membership_members mm where mm.membership_id = i.membership_id) as member_id,
         (select string_agg(btrim(concat_ws(' ', m.first_name, m.last_name)), ', ' order by m.first_name, m.id)
            from membership_members mm join members m on m.id = mm.member_id where mm.membership_id = i.membership_id) as names
    from recurring_billing_items i
    left join memberships ms on ms.id = i.membership_id
    left join imported_billing_schedules s on s.id = i.schedule_id`;

export function itemView(row: Record<string, any>) {
  const invoice = recurringInvoiceNumber(row.schedule_id, row.bill_date);
  return {
    id: row.id as string,
    scheduleId: row.schedule_id as string,
    membershipId: row.membership_id as string | null,
    familyId: row.family_id as string | null,
    memberId: row.member_id as string | null,
    memberNames: String(row.names || ''),
    planName: String(row.plan_name || ''),
    locationId: String(row.location_id),
    dueOn: row.bill_date as string,
    tuitionCents: Number(row.amount_cents),
    /** Already used on this bill. tuitionCents is what is left. */
    creditCents: Number(row.credit_cents) || 0,
    /** Kept from payments for this bill. tuitionCents is the rest while it is open. */
    paidCents: Number(row.paid_cents) || 0,
    feeCents: Number(row.fee_cents),
    totalCents: Number(row.total_cents),
    status: String(row.status),
    reason: row.reason as string | null,
    reasonText: row.status === 'unconfirmed'
      ? ['No clear answer came back. Look it up in Authorize.net before doing anything else.', lookIn(String(row.location_id), row.account)].filter(Boolean).join(' ')
      : reasonText(row.reason) || (row.status === 'error' ? REASON_TEXT.charge_error : 'Declined.'),
    attempt: Number(row.attempt_count),
    firstFailedOn: asDay(row.first_failed_on),
    retryOn: asDay(row.retry_on),
    needsStaff: row.needs_staff === true,
    attemptedAt: row.attempted_at == null ? null : new Date(row.attempted_at).toISOString(),
    methodLabel: String(row.method_label || ''),
    /** What to look for in Authorize.net. */
    invoiceNumber: gatewayInvoiceNumber(invoice, Math.max(1, Number(row.attempt_count))),
  };
}

/**
 * Why the bill is on the list, and what changed since it was put there. What GymDesk shows can change
 * every day, so for a bill that waits because of GymDesk the plan's words take the place of the saved
 * ones. Two texts about one payment could disagree.
 */
function wordsFor(item: { reason: string | null; status: string; dueOn: string }, line: PlanLine | undefined, today: string): { reasonText?: string; note: string | null } {
  if (!line) return { note: item.status !== 'unconfirmed' && item.dueOn < addDays(today, -90) ? 'It is more than 90 days old, so it cannot be charged here. Take the payment at the register.' : null };
  // It says paid again since. No person is needed, and the old words would be wrong.
  if (line.action === 'settle' && line.reason === 'gymdesk_payment') return { reasonText: 'GymDesk shows a payment for this bill as paid. The next morning run closes it.', note: null };
  const now = (item.reason === 'gymdesk_pending' && !!line.reason) || (!!item.reason && line.besides === item.reason) || (!!item.reason && line.reason === item.reason && (item.reason === 'gymdesk_gave_up' || line.gymdeskPaid.length > 0));
  const parts = [
    !now && line.openPayments.length ? lineReason(line) : '',
    line.newMethod ? 'The family has a new payment method on file.' : line.noMethod ? REASON_TEXT[line.noMethod]
      // It waited for a card and got late. The family was told a new card is all it takes, so this must not look like nothing changed.
      : line.method && item.status === 'skipped' && (item.reason === 'late' || item.reason === 'older_period') ? 'The family has a saved payment method that works now.' : '',
  ];
  return { ...(now ? { reasonText: lineReason(line) } : {}), note: parts.filter(Boolean).join(' ') || null };
}

/** What a month costs now that its payment went back, when that is not what was saved with it. */
const owedNow = (item: { tuitionCents: number }, line: PlanLine | undefined) => (line?.costsAgain && line.tuitionCents !== item.tuitionCents
  ? { tuitionCents: line.tuitionCents, feeCents: 0, totalCents: line.tuitionCents } : {});

/** What another try clears. Any other reason would send the bill straight back to a person. */
const QUEUE_CLEARS = new Set<string>(['declined', 'charge_error', 'record_not_found', 'answered_not_charged', 'late']);

/** Why the next run would not try this failed bill again if it were asked to. Null when it would. */
function whyNotQueued(item: { status: string; attempt: number; reason: string | null }, line: PlanLine | undefined): string | null {
  if (item.reason === 'payment_returned' || item.reason === 'payment_disputed') return REASON_TEXT[item.reason];
  if (!['declined', 'error'].includes(item.status) || item.attempt >= 9 || !line) return 'Check whether it was already paid or closed.';
  if (line.action === 'charge' || line.reason === 'retry_later') return 'It is already set to be tried again.';
  if (!QUEUE_CLEARS.has(line.reason || '')) return reasonText(line.reason);
  return line.method ? null : line.noMethod === 'no_default_method' || line.noMethod === 'choose_lvlup_card' || line.noMethod === 'split_off' ? REASON_TEXT[line.noMethod] : 'This family has no saved payment method that works here.';
}

/** Of the bills only the desk takes, the ones somebody has to answer for. The rest are taken on the profile. */
const ASKED_AT_DESK = new Set<string>(['payment_month_unclear', 'paid_ahead', 'other_school_payment', 'gymdesk_unclear', 'payment_disputed', 'charge_unanswered']);

/**
 * Every bill waiting for a person at these schools: failed, unclear, and not yet decided.
 * `familyId` reads one family only, for a student's own page.
 */
export async function billsWaiting(pool: Queryable, env: ChargeEnv, locationIds: string[], today: string, familyId: string | null = null) {
  const config = await loadBillingConfig(pool);
  const chargingOn = liveGatesOpen(env, config);
  const items = (await pool.query(
    `${ITEM_SQL} where i.location_id = any($1::text[]) and ($2::uuid is null or ms.family_id = $2::uuid) and (i.needs_staff or i.status = 'unconfirmed' or (i.status = 'declined' and i.retry_on is not null))
      order by (i.status = 'unconfirmed') desc, i.needs_staff desc, i.bill_date, i.id limit 500`,
    [locationIds, familyId],
  )).rows.map(itemView);
  const schools = await loadSchoolBilling(pool, today);
  // Students who joined here before billing starts are paid for at the desk. A payment that may be for more than one month is asked about.
  const desk = (await pool.query(
    `select 1 from imported_billing_schedules where source = 'crm' and schedule_status = 'active' and crm_next_bill_on <= $1::date and location_id = any($2::text[]) limit 1`, [today, locationIds],
  )).rows.length > 0;
  const started = desk || locationIds.some(id => (schools.get(merchantAccountId(id, null))?.startOn || '9') <= today);
  // Before any school starts there is nothing to decide, and the Today page asks for this often.
  const scheduleIds = familyId ? (await pool.query(
    `select s.id::text as id from imported_billing_schedules s join memberships ms on ms.id = s.membership_id where ms.family_id = $1::uuid`, [familyId])).rows.map(row => String(row.id)) : undefined;
  const lines = items.length || started ? (await planBillingRun(pool, { on: today, locationIds, scheduleIds, config, env })).lines : [];
  // Tomorrow's run takes a bill today's limit left. One that is more than the whole limit is never taken, so a person has to.
  const overCap = (line: PlanLine) => line.reason === 'over_day_cap' && line.totalCents > (schools.get(line.overAt || line.merchantLocationId)?.dayCapCents ?? Infinity);
  const lineOf = new Map(lines.flatMap(line => (line.itemId && line.kind !== 'share' ? [[line.itemId, line] as const] : [])));
  // The morning run passes over a bill whose LVLUP account is paused or not ready, without a word. A person is told the day it is due.
  const onHold = (line: PlanLine | undefined) => carrierWaits(line, config.maxDaysLate);
  const waiting = lines.filter(line => line.kind === 'due' && (!NOT_BILLED_HERE.has(line.blockedBy) || (line.deskOnly && ASKED_AT_DESK.has(line.reason || ''))) && (line.action === 'decide' || line.action === 'no_method' || line.reason === 'pays_in_person' || overCap(line) || (chargingOn && line.action === 'charge' && !!onHold(line))));
  const offer = (line: PlanLine | undefined) => (chargingOn ? chargeOffer(line) : null);
  const shares = await unpaidShares(pool, env, { locationIds, today, lines });
  return {
    chargingOn,
    /** Split bills with a share nobody has paid, one row for each share. */
    ...(shares.length ? { shares } : {}),
    items: items.map(item => {
      const line = item.status === 'unconfirmed' ? undefined : lineOf.get(item.id);
      const words = wordsFor(item, line, today);
      return {
        ...item, ...owedNow(item, line),
        ...words, note: [words.note, line?.action === 'settle' ? null : onHold(line)].filter(Boolean).join(' ') || null, openPayments: line?.openPayments ?? [], noMethod: line?.noMethod ?? null,
        /** Set when GymDesk may still collect this one, so a person has to say who does. The page sends it back with a charge. */
        gymdeskShows: line?.gymdeskShows ?? null,
        /** What GymDesk took that may be for this one. It goes back with a charge too. */
        gymdeskPaid: line?.gymdeskPaid ?? [],
        /** Paid at the register since the bill was opened again. totalCents is still without it. */
        paidSinceCents: line?.deskPaidCents ?? 0,
        /** Paid since. Nobody has to do anything: the next morning run closes it. */
        paidSince: line?.action === 'settle',
        /** The total a person says yes to. Null when it cannot be charged now. */
        chargeNow: offer(line),
        /** A failed bill the next run would really try again if somebody asks. */
        canQueue: !whyNotQueued(item, lineOf.get(item.id)),
      };
    }),
    waiting: waiting.map(line => ({
      ...lineView(line), chargeNow: offer(line),
      note: line.action === 'charge' || line.reason === 'pays_in_person' ? null : onHold(line),
      ...(line.action === 'charge' ? { reasonText: onHold(line) } : {}),
      ...(overCap(line) ? { reasonText: `This bill is more than ${line.overAt ? `the daily limit of ${accountName(line.overAt)}` : "the school's daily limit"}, so the morning run cannot charge it. Charge it here, or raise the limit on this page, under Turn billing on or off.` } : {}),
    })),
    /** Students whose plan GymDesk replaced, from the day of the load. Neither plan is billed until somebody picks one. */
    plansToPick: (await plansToPick(pool, locationIds)).filter(pick => !familyId || pick.familyId === familyId),
    /** Students canceled here whom GymDesk lists on a plan the CRM does not know. Nobody is billed. */
    canceledButListed: (await canceledButListed(pool, locationIds, today)).filter(row => !familyId || row.familyId === familyId),
    /** Months both GymDesk and the CRM collected, and payments GymDesk took during a hold. The student's next bill waits for a person. */
    paidTwice: familyId ? [] : await paidTwice(pool, { locationIds, on: today }),
    /** GymDesk payments somebody said were for something else than tuition, and who. The answer can be taken back. */
    notTuition: familyId ? [] : await saidNotTuition(pool, { locationIds, on: today }),
  };
}

/** Let the next morning run try a failed bill again. Says truthfully whether that run charges anybody. */
export async function tryNextRun(db: Sql, env: ChargeEnv, input: { itemId: string; locationId: string; actorEmail: string | null; now: Date }) {
  const today = chicagoToday(input.now);
  const next = nextRun(input.now).on;
  const refuse = (why: string) => new CrmError(409, 'not_retryable', `This bill cannot be tried again. ${why}`);
  const row = (await db.query(`${ITEM_SQL} where i.id = $1`, [input.itemId])).rows[0];
  if (!row) throw refuse('Check whether it was already paid or closed.');
  const item = itemView(row);
  // The same plan that run will make, so a cancelled, held, or cardless family is not promised a try.
  const { lines } = await planFamily(db as unknown as Queryable, { scheduleId: item.scheduleId, on: next, env });
  const why = whyNotQueued(item, lines.find(line => line.itemId === item.id));
  if (why) throw refuse(why);
  if (!(await queueRetry(db, input.itemId, today))) throw refuse('Check whether it was already paid or closed.');
  await db.query(
    `update declined_card_rescues set next_retry_on = $2::date, retry_status = 'queued', updated_at = now() where recurring_item_id = $1 and status in ('open', 'card_updated')`,
    [input.itemId, today],
  );
  await db.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id) values ($1, 'bill_retry_queued', 'billing_item', $2, $3)`,
    [input.actorEmail, input.itemId, input.locationId],
  );
  const billingEnabled = (await schoolsCharging(db as unknown as Queryable, env, input.now))(input.locationId);
  return {
    queued: true as const,
    charged: false as const,
    billingEnabled,
    message: billingEnabled
      ? `This will be tried again with the morning billing run on ${prettyDay(next)}. Nothing was charged now.`
      : 'Automatic billing is off at this school, so this will not be tried until it is turned on. Nothing was charged.',
  };
}
