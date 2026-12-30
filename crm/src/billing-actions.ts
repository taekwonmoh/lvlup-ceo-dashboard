/**
 * What staff see and do about daily billing.
 *
 *   GET   /v1/admin/billing/preview?on=&location=     who would be charged, and who would not, and why
 *   GET   /v1/admin/billing/attention?location=       bills waiting for a person
 *   GET   /v1/admin/billing/preflight?location=       records to clean up before turning billing on
 *   POST  /v1/admin/billing/items/:id/retry           charge a declined or late bill now
 *   POST  /v1/admin/billing/items/:id/resolve         say what happened to a bill, without charging
 *   POST  /v1/admin/billing/schedules/:id/decide      answer for a bill that has not been tried yet
 *   POST  /v1/admin/billing/schedules/:id/price       the member's tuition from the next bill on (billing-price.ts)
 *   GET, PATCH /v1/admin/billing/config               the on switch, start dates, and limits (billing-settings.ts)
 *   GET   /v1/admin/billing/goninja-card              the Go Ninja card rule and who it touches (goninja-card-desk.ts)
 *   GET, POST /v1/admin/billing/goninja-card/choice   which LVLUP method a Go Ninja family uses
 *   GET   /v1/admin/billing/first-run                 what turning a school on would charge
 *
 * Reading, and changing one member's price, needs revenue access and covers the login's own
 * schools. Everything else is for the owner. A charge from here follows the same plan as the
 * morning run: somebody who has since cancelled, paid, or gone on hold is refused.
 */
import { assertFinance, canSeeLocation, canSeeMoney, type Actor } from './auth.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { addDays } from './billing.ts';
import { paidCents, partKept, paymentsUsed, planFamily, withCredit } from './billing-family.ts';
import { CHARGED_BY_STAFF, markPaidTwiceSeen, NOT_TUITION, paidTwice, saidNotTuitionSql, TUITION_AFTER_ALL } from './billing-gymdesk-check.ts';
import { answerBill, closeBill, reopenGivenUp } from './billing-items.ts';
import { liveGatesOpen, nextRun } from './billing-next-run.ts';
import {
  BILL_MOVED, daysMovedFrom, dueDateOf, gymdeskNear, loadBillingConfig, loadSchoolBilling, merchantAccountId, NOT_BILLED_HERE, OTHER_PLANS_SQL, planBillingRun, recurringInvoiceNumber, replacesSql, TAKES_MONEY,
  type OtherPlan, type PlanLine,
} from './billing-plan.ts';
import { billingPreflight } from './billing-preflight.ts';
import { changePrice } from './billing-price.ts';
import { lockHolds, moveBillingDay, setBillDate } from './billing-schedule.ts';
import { billingConfigView, firstRunPreview, patchBillingConfig, schoolStatus } from './billing-settings.ts';
import { billsWaiting, ITEM_SQL, itemView } from './billing-waiting.ts';
import { CAN_APPROVE, chargeOffer, lineReason, lineView, partPaidSince, REASON_TEXT, reasonText, runText } from './billing-words.ts';
import { closeRescueForBill } from './card-rescue.ts';
import { findCardPayload } from './card-guard.ts';
import {
  Changed, chargeLine, closeStaleClaims, finishCharged, finishRun, lockDue, saveItem, saveLedger, startRun, stillPaid, useCredit,
  type DailyRunDeps, type RecurringBillingEnv,
} from './daily-recurring-billing.ts';
import { asDay, chicagoToday } from './dates.ts';
import { settleAfterPriceChange } from './desk-settle.ts';
import { creditLabels, referralsAfterChange } from './family-referrals.ts';
import { CrmError } from './errors.ts';
import { cardChoices, cardRulePreview, chooseCard } from './goninja-card-desk.ts';
import { leaveCanceled } from './gymdesk-canceled.ts';
import { newestTriedSql } from './gymdesk-loaded.ts';
import { dueMembershipChanges } from './membership-finish.ts';
import type { Queryable } from './payment-link.ts';
import { closeBillTasks } from './payment-tasks.ts';
import { pickPlan, refuseLostChanges } from './plan-pick.ts';
import { checkSavedMethods } from './saved-method-check.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { openAndCharge } from './split-shares.ts';
import { returnCredits } from './tuition-credits.ts';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function schoolsFor(actor: Actor, asked: string | null): string[] {
  const mine = LOCATION_IDS.filter(id => canSeeLocation(actor, id));
  if (!asked) return mine;
  if (!isLocationId(asked)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (!canSeeLocation(actor, asked)) throw new CrmError(404, 'not_found', 'Not found.');
  return [asked];
}

async function preview(pool: SqlPool, env: RecurringBillingEnv, actor: Actor, search: URLSearchParams, now: Date) {
  const today = chicagoToday(now);
  const on = search.get('on') || today;
  if (!DAY.test(on) || on < today || on > addDays(today, 60)) throw new CrmError(400, 'bad_date', 'Pick a day from today to 60 days ahead.');
  const locationIds = schoolsFor(actor, search.get('location'));
  const config = await loadBillingConfig(pool);
  const next = nextRun(now);
  const starts = await loadSchoolBilling(pool, on);
  // A school's first run takes everything still open. After that, the runs before a day deal with what is due before it.
  const isFirst = (line: PlanLine) => on <= next.on || starts.get(line.merchantLocationId)?.startOn === on;
  const { lines } = await planBillingRun(pool, {
    on, locationIds, config, env, only: line => isFirst(line) || (line.kind === 'retry' || line.kind === 'share' ? (line.retryOn ?? next.on) === on : line.billOn === on),
  });
  const labels = await creditLabels(pool, lines);
  const charges = lines.filter(line => TAKES_MONEY.has(line.action) && line.totalCents > 0);
  const sum = (pick: (line: PlanLine) => number) => charges.reduce((total, line) => total + pick(line), 0);
  const newest = (await pool.query(
    `select l.id as location_id, ${newestTriedSql('l.id', '$2::date')}::text as paid_on from unnest($1::text[]) l(id)`, [locationIds, today],
  )).rows;
  return {
    on,
    asOf: now.toISOString(),
    nextRun: next,
    /** The day of the newest payment GymDesk really tried that is loaded here. What GymDesk took later is not known here. */
    gymdeskPaymentsThrough: Object.fromEntries(newest.filter(row => row.paid_on).map(row => [String(row.location_id), String(row.paid_on)])),
    /** Schools with no such payment at all. */
    gymdeskPaymentsNone: newest.filter(row => !row.paid_on).map(row => String(row.location_id)),
    live: { enabled: config.enabled, dryRun: config.dryRun, chargingOn: liveGatesOpen(env, config), schools: await schoolStatus(pool, today, locationIds) },
    totals: {
      chargeCount: charges.length,
      tuitionCents: sum(line => line.totalCents - line.feeCents),
      /** Taken off by credits, on these charges and on bills a credit covers whole. */
      creditCents: sum(line => (line.kind === 'share' ? 0 : line.creditCents)) + lines.filter(line => line.reason === 'account_credit').reduce((total, line) => total + line.creditCents, 0),
      coveredCount: lines.filter(line => line.reason === 'account_credit').length,
      feeCents: sum(line => line.feeCents),
      totalCents: sum(line => line.totalCents),
      /** Of those, what the switches allow today. */
      readyCount: charges.filter(line => !line.blockedBy).length,
      readyCents: charges.filter(line => !line.blockedBy).reduce((total, line) => total + line.totalCents, 0),
      skippedCount: lines.filter(line => line.action === 'skip' || line.action === 'settle').length,
      decisionCount: lines.filter(line => line.action === 'decide' || line.action === 'no_method').length,
    },
    lines: lines.map((line, i) => ({ ...lineView(line), ...(labels[i] ? { creditLabel: labels[i] } : {}) })),
  };
}

function assertOwner(actor: Actor): void {
  if (actor.role !== 'admin') throw new CrmError(403, 'forbidden', 'Only an owner of every school can change billing.');
}

/**
 * May this login charge a bill now? The same two checks the charge routes below make, so another
 * page only offers the button to somebody the route will not refuse.
 */
export const mayChargeBills = (actor: Actor): boolean => actor.role === 'admin' && canSeeMoney(actor);

async function audit(db: Sql, actor: Actor, action: string, entity: { type: string; id: string | null; locationId: string }, detail: Record<string, unknown>) {
  await db.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, $2, $3, $4, $5, $6::jsonb)`,
    [actor.email, action, entity.type, entity.id, entity.locationId, JSON.stringify(detail)],
  );
}

async function loadItem(pool: SqlPool, actor: Actor, rawId: string) {
  const row = (await pool.query(`${ITEM_SQL} where i.id = $1`, [assertUuid(rawId)])).rows[0];
  if (!row || !canSeeLocation(actor, String(row.location_id))) throw new CrmError(404, 'not_found', 'That bill was not found.');
  return { row, item: itemView(row) };
}

function cleanNote(value: unknown): string {
  const note = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (findCardPayload({ note })) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
  return note.slice(0, 300);
}

/** The bill was held because GymDesk also took a payment for an earlier month, or during a hold. The person has answered it, so that payment stops holding the next one. */
async function sawPaidTwice(db: Sql, line: PlanLine | undefined, on: string): Promise<void> {
  if (!line || ![line.reason, line.besides].some(why => why === 'gymdesk_also_paid' || why === 'gymdesk_during_hold')) return;
  const refs = new Set(line.openPayments.map(payment => payment.ref));
  const found = await paidTwice(db as unknown as SqlPool, { locationIds: [line.locationId], on });
  await markPaidTwiceSeen(db, found.filter(row => refs.has(row.gymdeskRef)), line);
}

const chargeMessage: Record<string, string> = {
  charged: 'The payment went through.',
  declined: 'The payment was declined. Nothing was charged.',
  unconfirmed: 'No clear answer came back. Look it up in Authorize.net before trying again.',
  error: 'The charge could not be sent. Nothing was charged.',
  skipped: 'Somebody else is already working on this bill. Nothing was charged here.',
  leftover: 'The price or a credit changed since you looked. Nothing was charged.',
};

/** Did the page show every GymDesk payment that may be for this bill, open or paid, with the word GymDesk has on it now? It sends back the ones it showed. */
function sawGymdesk(line: PlanLine, seen: unknown): boolean {
  const shown = Array.isArray(seen) ? seen as Array<{ ref?: unknown; status?: unknown } | null> : [];
  return [...(line.gymdeskShows?.rows || []), ...line.gymdeskPaid.map(({ ref }) => ({ ref, status: 'paid' }))].every(row => shown.some(one => one?.ref === row.ref && one.status === row.status));
}
const chooseShare = () => new CrmError(409, 'bill_is_split', 'Two payers share this bill. Choose one payer\'s share.');

/** Charge one bill a person approved. The whole family is planned again first, so its rules still hold. */
async function chargeNow(pool: SqlPool, env: RecurringBillingEnv, deps: DailyRunDeps, actor: Actor, input: {
  scheduleId: string; locationId: string; itemId: string | null; dueOn: string | null; body: Record<string, unknown>;
}) {
  if (input.body.confirm !== true) throw new CrmError(400, 'confirm_required', 'Confirm the amount before charging.');
  const config = await loadBillingConfig(pool);
  if (!config.enabled || config.dryRun || !liveGatesOpen(env, config)) throw new CrmError(403, 'runner_disabled', 'Automatic billing is off. Nothing was charged.');
  const now = deps.now || new Date();
  const on = chicagoToday(now);
  const plan = await planFamily(pool, { scheduleId: input.scheduleId, on, config, env });
  const line = plan.lines.find(row => (input.itemId ? row.kind !== 'share' && row.itemId === input.itemId : row.kind === 'due' && row.scheduleId === input.scheduleId && row.dueOn === input.dueOn && (row.action === 'charge' || row.action === 'split' || row.action === 'no_method' || CAN_APPROVE.has(row.reason || ''))));
  if (!line) throw new CrmError(409, 'not_chargeable', 'This bill cannot be charged now. Nothing was charged.');
  if (line.blockedBy) throw new CrmError(409, line.blockedBy, `${REASON_TEXT[line.blockedBy]} Nothing was charged.`);
  if ((line.noMethod === 'no_default_method' || line.noMethod === 'choose_lvlup_card') && line.reason !== 'account_credit' && line.action !== 'settle') throw new CrmError(409, line.noMethod, `${REASON_TEXT[line.noMethod]} Nothing was charged.`);
  if (line.noMethod === 'split_off' && line.reason !== 'account_credit' && line.action !== 'settle') throw new CrmError(409, 'split_off', `${REASON_TEXT.split_off} Nothing was charged.`);
  if (line.reason === 'account_credit') throw new CrmError(409, 'covered_by_credit', 'A credit covers this whole bill, so there is nothing to charge. The next morning run closes it.');
  if (line.action === 'settle') throw new CrmError(409, 'already_paid', 'A payment for this bill was already found. Nothing was charged.');
  if (line.beforeStart) throw new CrmError(409, 'not_chargeable', `${REASON_TEXT.before_start} Nothing was charged.`);
  if (line.action !== 'charge' && line.action !== 'split' && !CAN_APPROVE.has(line.reason || '')) throw new CrmError(409, 'not_chargeable', `${lineReason(line)} Nothing was charged.`);
  // The page may have been loaded before GymDesk's payment was. Whatever else the bill waits for, nobody charges past a payment they were not shown.
  if (!sawGymdesk(line, input.body.gymdeskSeen)) throw new CrmError(409, 'gymdesk_pending', `${lineReason(line)} Nothing was charged.`);
  if (partPaidSince(line)) {
    throw new CrmError(409, 'part_paid', 'The family paid part of this already. Take the rest at the register as tuition. The next morning run then closes this bill. Nothing was charged.');
  }
  if (!line.method && !line.split) throw new CrmError(409, 'no_saved_method', 'This family has no saved payment method that works here. Nothing was charged.');
  const totalCents = line.split ? chargeOffer(line)!.totalCents : line.totalCents;
  if (Number(input.body.expectedCents) !== totalCents) {
    throw new CrmError(409, 'preview_changed', 'The amount changed since you looked. Nothing was charged.', { totalCents });
  }
  // The person said yes to one card. A page from before this does not send it, which is fine for the school's own.
  const seen = input.body.expectedMethod;
  const label = line.split ? chargeOffer(line)!.methodLabel : line.method!.label;
  if (seen == null ? !line.split && line.method!.merchantLocationId !== line.merchantLocationId : seen !== label) {
    throw new CrmError(409, 'method_changed', `This would now be charged to ${label || 'nobody'}. Load the page again and check it. Nothing was charged.`);
  }
  const runId = await startRun(pool, { on, mode: 'live', triggeredBy: 'manual', actorEmail: actor.email, locationIds: [input.locationId] });
  const ctx = { pool, env, deps, runId, on, now, config };
  const result = line.split ? await openAndCharge(ctx, { ...line, action: 'split', reason: null, totalCents }, undefined, String(actor.email || ''), { pastLimit: true })
    : await chargeLine(ctx, { ...line, action: 'charge', reason: null }, { pastLimit: true });
  await finishRun(pool, runId, [result], []);
  if (result.status === 'charged' || result.status === 'unconfirmed') await sawPaidTwice(pool, line, on);
  await audit(pool, actor, CHARGED_BY_STAFF, { type: 'billing_schedule', id: line.scheduleId, locationId: line.locationId }, {
    // What GymDesk showed when the person said to charge it here, so another try of a declined card does not ask again.
    gymdesk: line.gymdeskShows?.rows.map(({ ref, status }) => ({ ref, status, cents: line.tuitionCents + line.creditCents })),
    // The paid ones they charged past. One GymDesk does not call tuition does not hold the next bill then.
    gymdeskSeen: line.gymdeskPaid.length ? line.gymdeskPaid.map(({ ref }) => ref) : undefined,
    dueOn: line.dueOn, totalCents, creditCents: line.creditCents || undefined, why: line.reason, status: result.status,
    shares: result.shares?.map(share => ({ slot: share.slot, totalCents: share.totalCents, status: share.status })),
  });
  if (result.shares) {
    return {
      status: result.status, transactionId: null, retryOn: null, totalCents: result.shares.filter(share => share.status === 'charged').reduce((sum, share) => sum + share.totalCents, 0),
      shares: result.shares.map(share => ({ name: share.payerName, status: share.status, totalCents: share.totalCents, reasonText: runText(share.reason) })),
      message: 'The bill is now two shares. Look at each payer to see what was charged.',
    };
  }
  return {
    status: result.status, transactionId: result.transactionId, retryOn: result.retryOn, totalCents: result.totalCents,
    message: result.reason === 'method_changed' ? 'The family changed their payment method since you looked. Nothing was charged.' : chargeMessage[result.status] || 'Nothing was charged.',
  };
}

async function resolveItem(pool: SqlPool, env: RecurringBillingEnv, deps: DailyRunDeps, actor: Actor, id: string, body: Record<string, unknown>) {
  const now = deps.now || new Date();
  await closeStaleClaims(pool, now);
  const { row, item } = await loadItem(pool, actor, id);
  if (item.status === 'split') throw chooseShare();
  const action = String(body.action || '');
  const note = cleanNote(body.note);
  const entity = { type: 'billing_item', id: item.id, locationId: item.locationId };
  if (action === 'went_through' || action === 'did_not') {
    if (item.status !== 'unconfirmed') throw new CrmError(409, 'not_unclear', 'This bill already has an answer.');
  }
  if (action === 'went_through') {
    const transactionId = String(body.transactionId || '').trim();
    if (!/^[1-9]\d{5,19}$/.test(transactionId)) throw new CrmError(400, 'transaction_required', 'Enter the transaction ID from Authorize.net.');
    const used = await pool.query(
      `select 1 from manual_payments where gateway_trans_id = $1
        union all select 1 from billing_gateway_claims where gateway_trans_id = $1
        union all select 1 from recurring_billing_items where gateway_transaction_id = $1 and id <> $2
        union all select 1 from recurring_billing_shares where gateway_transaction_id = $1 limit 1`,
      [transactionId, item.id],
    );
    if (used.rowCount) throw new CrmError(409, 'transaction_used', 'That transaction ID already belongs to another payment.');
    const card = (await pool.query(
      `select customer_profile_id, payment_profile_id, method_type, brand, last4 from payment_profiles where id = $1`, [row.payment_profile_id],
    )).rows[0];
    const line = {
      scheduleId: item.scheduleId, membershipId: item.membershipId, familyId: item.familyId, memberId: item.memberId, planName: item.planName,
      locationId: item.locationId, merchantLocationId: merchantAccountId(item.locationId, null), dueOn: item.dueOn,
      tuitionCents: item.tuitionCents, creditCents: item.creditCents, feeCents: item.feeCents, totalCents: item.totalCents, invoiceNumber: recurringInvoiceNumber(item.scheduleId, item.dueOn),
      method: {
        profileId: String(row.payment_profile_id || ''), customerProfileId: String(card?.customer_profile_id || ''), paymentProfileId: String(card?.payment_profile_id || ''),
        // The account it was sent to, never guessed from the school.
        merchantLocationId: String(row.account || merchantAccountId(item.locationId, null)),
        type: card?.method_type === 'bank' ? 'bank' : 'card', label: item.methodLabel, brand: card?.brand ?? null, last4: card?.last4 ?? null, expires: null, isDefault: false,
      },
    } as PlanLine;
    // Counted on the day the card was charged, not the day somebody looked.
    const on = row.attempted_at ? chicagoToday(new Date(row.attempted_at)) : item.dueOn;
    const runId = String((await pool.query(`select run_id from recurring_billing_items where id = $1`, [item.id])).rows[0].run_id);
    await finishCharged({ pool, env, deps, runId, on, now, config: await loadBillingConfig(pool) }, line, { itemId: item.id, attempt: Math.max(1, item.attempt) }, transactionId);
  } else if (action === 'did_not') {
    if (!(await withTx(pool, client => answerBill(client, { itemId: item.id, transactionId: null, on: chicagoToday(now) })))) {
      throw new CrmError(409, 'not_unclear', 'This bill already has an answer.');
    }
  } else if (action === 'paid_elsewhere' || action === 'waive') {
    if (item.status === 'unconfirmed') throw new CrmError(409, 'answer_first', 'First say whether the charge went through in Authorize.net.');
    if (!note) throw new CrmError(400, 'note_required', 'Add a short note about why.');
    const on = chicagoToday(now);
    const line = (await planFamily(pool, { scheduleId: item.scheduleId, on })).lines.find(found => found.itemId === item.id);
    const settledWith = action === 'waive' ? partKept(line) : paymentsUsed(line, body.payment);
    await withTx(pool, async client => {
      if (action === 'waive' && line) await stillPaid(client, { ...line, settledWith });
      const closed = await closeBill(client, { itemId: item.id, status: action === 'waive' ? 'waived' : 'settled', by: String(actor.email || ''), note, settledWith });
      if (!closed) throw new CrmError(409, 'already_closed', 'This bill is already closed.');
      // Nobody owes it, so nobody's credit pays for it. A payment for the whole price does not need the credit either.
      const back = action === 'waive' ? item.creditCents : Math.min(item.creditCents, Math.max(0, paidCents(settledWith) - item.tuitionCents));
      if (back) await returnCredits(client, item, { cents: back, by: String(actor.email || ''), note });
      await sawPaidTwice(client, line, on);
      await closeRescueForBill(client, { itemId: item.id, locationId: item.locationId, invoiceNumber: recurringInvoiceNumber(item.scheduleId, item.dueOn) }, note);
    });
  } else {
    throw new CrmError(400, 'bad_action', 'Choose what happened to this bill.');
  }
  await audit(pool, actor, `bill_${action}`, entity, { dueOn: item.dueOn, totalCents: item.totalCents, note: note || undefined });
  return { item: (await loadItem(pool, actor, id)).item };
}

/** This plan belongs next to the student's other ones, so none of those pairs is asked about again. */
async function approveSecondPlans(client: Sql, scheduleId: string, actor: Actor, note: string): Promise<OtherPlan[]> {
  const row = (await client.query(`select ${OTHER_PLANS_SQL} as others from imported_billing_schedules s where s.id = $1 for update of s`, [scheduleId])).rows[0];
  const found = (row?.others || []) as OtherPlan[];
  for (const other of found) {
    await client.query(
      `insert into billing_second_plans_ok (schedule_id, other_schedule_id, approved_by, note)
       values (least($1::uuid, $2::uuid), greatest($1::uuid, $2::uuid), $3, $4) on conflict do nothing`,
      [scheduleId, other.scheduleId, actor.email, note || null],
    );
  }
  return found;
}

/**
 * A person says a GymDesk payment was for something else than tuition: a down payment, a booking, a
 * uniform. It never counts for any bill again. A bill that is not closed yet is like any other from
 * now on. Every one it closed already is open again and waits for a person, and the answer names the
 * others. Nothing is charged here.
 * `payment` is only needed when a bill shows more than one.
 */
async function notForTuition(pool: SqlPool, actor: Actor, input: { scheduleId: string; dueOn: string; payment: unknown; note: string; today: string }) {
  const line = (await planFamily(pool, { scheduleId: input.scheduleId, on: input.today > input.dueOn ? input.today : input.dueOn })).lines.find(row => row.scheduleId === input.scheduleId && row.dueOn === input.dueOn);
  const closed = (await pool.query(
    `select x->>'ref' as ref from recurring_billing_items i, jsonb_array_elements(i.settled_with) x where i.schedule_id = $1 and i.bill_date = $2::date and i.status = 'settled' and x->>'source' = 'gymdesk'`,
    [input.scheduleId, input.dueOn],
  )).rows.map(row => String(row.ref));
  const refs = [...new Set([...closed, ...(line?.settledWith || []).filter(part => part.source === 'gymdesk').map(part => part.ref), ...(line?.gymdeskPaid || []).map(paid => paid.ref)])]
    .filter(ref => input.payment === undefined || input.payment === `gymdesk:${ref}`);
  if (!refs.length) throw new CrmError(409, 'no_gymdesk_payment', 'No GymDesk payment is used for this bill any more. Nothing was changed. Load it again.');
  if (refs.length > 1) throw new CrmError(400, 'pick_payment', 'Pick which GymDesk payment was for something else.');
  return withTx(pool, async client => {
    const paid = (await client.query(`select id::text as id, location_id from imported_payments where gymdesk_ref = $1 for update`, [refs[0]])).rows[0];
    if (!paid) throw new CrmError(409, 'no_gymdesk_payment', 'That GymDesk payment is not here any more. Nothing was changed. Load it again.');
    await audit(client, actor, NOT_TUITION, { type: 'gymdesk_payment', id: String(paid.id), locationId: String(paid.location_id) }, { ref: refs[0], scheduleId: input.scheduleId, dueOn: input.dueOn, note: input.note || undefined });
    const opened = await reopenGivenUp(client, input.today, refs[0]);
    const stuck = (await client.query(
      `select 1 from recurring_billing_items where schedule_id = $1 and bill_date = $2::date and status = 'settled' and settled_with @> $3::jsonb`, [input.scheduleId, input.dueOn, JSON.stringify([{ source: 'gymdesk', ref: refs[0] }])],
    )).rowCount;
    if (stuck) throw new CrmError(409, 'paid_too', 'Another payment covers this bill too, so it is still paid. Nothing was changed.');
    // An older bill that waited only because of this payment is a plain older bill now. If another payment is in doubt, the page still says so.
    await client.query(
      `update recurring_billing_items i set reason = 'older_period', updated_at = now() from memberships ms, memberships mine, imported_billing_schedules s
        where s.id = $1 and mine.id = s.membership_id and ms.family_id = mine.family_id and i.membership_id = ms.id and i.status = 'skipped' and i.needs_staff and i.reason = 'gymdesk_unclear'`, [input.scheduleId],
    );
    const isThis = (bill: { scheduleId: string; dueOn: string }) => bill.scheduleId === input.scheduleId && bill.dueOn === input.dueOn;
    return { status: 'not_tuition', reopened: opened.some(isThis), others: opened.filter(bill => !isThis(bill)).map(({ memberNames, dueOn }) => ({ memberNames, dueOn })), charged: false };
  });
}

/** The answer above was a mistake. The payment counts for tuition again, like one nobody said anything about. */
async function forTuitionAfterAll(pool: SqlPool, actor: Actor, input: { scheduleId: string; dueOn: string; payment: unknown; note: string }) {
  const ref = String(input.payment || '').replace(/^gymdesk:/, '');
  return withTx(pool, async client => {
    // Only a payment that was answered on this very bill, so nobody reaches another school's payment.
    const paid = (await client.query(
      `select p.id::text as id, p.location_id from imported_payments p where p.gymdesk_ref = $1 and ${saidNotTuitionSql('p')}
          and exists (select 1 from audit_log a where a.entity_type = 'gymdesk_payment' and a.entity_id = p.id and a.action = '${NOT_TUITION}' and a.detail->>'scheduleId' = $2 and a.detail->>'dueOn' = $3) for update`,
      [ref, input.scheduleId, input.dueOn],
    )).rows[0];
    if (!paid) throw new CrmError(409, 'nothing_to_answer', 'Nobody says this payment was for something else any more. Nothing was changed. Load it again.');
    await audit(client, actor, TUITION_AFTER_ALL, { type: 'gymdesk_payment', id: String(paid.id), locationId: String(paid.location_id) }, { ref, scheduleId: input.scheduleId, dueOn: input.dueOn, note: input.note || undefined });
    return { status: 'tuition_after_all', charged: false };
  });
}

async function decideSchedule(pool: SqlPool, env: RecurringBillingEnv, deps: DailyRunDeps, actor: Actor, id: string, body: Record<string, unknown>) {
  const today = chicagoToday(deps.now || new Date());
  const schedule = (await pool.query(
    `select id::text as id, location_id, schedule_status, membership_id::text as membership_id, billing_cadence, crm_next_bill_on::text as crm_next_bill_on, gymdesk_next_bill_on::text as gymdesk_next_bill_on
       from imported_billing_schedules where id = $1`, [assertUuid(id)],
  )).rows[0];
  if (!schedule || !canSeeLocation(actor, String(schedule.location_id))) throw new CrmError(404, 'not_found', 'That billing schedule was not found.');
  const locationId = String(schedule.location_id);
  const action = String(body.action || '');
  const note = cleanNote(body.note);
  if (action === 'not_tuition') {
    if (!DAY.test(String(body.dueOn || ''))) throw new CrmError(400, 'bad_date', 'Say which bill.');
    return notForTuition(pool, actor, { scheduleId: schedule.id, dueOn: String(body.dueOn), payment: body.payment, note, today });
  }
  if (action === 'tuition_after_all') return forTuitionAfterAll(pool, actor, { scheduleId: schedule.id, dueOn: String(body.dueOn || ''), payment: body.payment, note });
  // Only the oldest open bill of a schedule can be answered. The page says which one it showed.
  const dueOn = dueDateOf(schedule);
  if (body.dueOn !== undefined && body.dueOn !== dueOn) throw new CrmError(409, 'other_bill', 'That is not this member\'s oldest open bill any more. Nothing was changed. Load it again.');
  if (action === 'charge_now') return chargeNow(pool, env, deps, actor, { scheduleId: schedule.id, locationId, itemId: null, dueOn, body });
  const entity = { type: 'billing_schedule', id: schedule.id, locationId };
  if (action === 'leave_canceled') {
    await withTx(pool, async client => {
      if (!await leaveCanceled(client, schedule.id)) throw new CrmError(409, 'nothing_to_answer', 'This student is not waiting for an answer any more. Nothing was changed. Load it again.');
      await audit(client, actor, 'billing_left_canceled', entity, { note: note || undefined });
    });
    return { status: 'left_canceled', charged: false };
  }
  if (schedule.schedule_status !== 'active') throw new CrmError(409, 'not_active', 'This billing schedule is not active.');
  if (action === 'move_to') {
    const to = String(body.on || '');
    if (!DAY.test(to) || to < today || to > addDays(today, 400)) throw new CrmError(400, 'bad_date', 'Pick a day from today on.');
    // On the new day GymDesk's payment would be too far away to stop the charge, so who collects this month is said first.
    const now = (await planFamily(pool, { scheduleId: schedule.id, on: today })).lines.find(row => row.kind === 'due' && row.scheduleId === schedule.id && row.dueOn === dueOn);
    if (now?.action === 'settle' && now.reason === 'gymdesk_payment') throw new CrmError(409, 'already_paid', 'GymDesk already took a payment for this bill. The next morning run closes it. Nothing was moved.');
    if (now && gymdeskNear(now).length) throw new CrmError(409, 'gymdesk_pending', `${lineReason(now)} Say first who collects this month. Nothing was moved.`);
    const thenOn = await withTx(pool, async client => {
      const fromDays = dueOn && dueOn !== to ? await daysMovedFrom(client as unknown as Queryable, { scheduleId: schedule.id, from: dueOn, to, cadence: schedule.billing_cadence }) : [];
      const after = await moveBillingDay(client, { scheduleId: schedule.id, from: dueOn, to });
      await audit(client, actor, BILL_MOVED, entity, { from: dueOn, to, fromDays, thenOn: after, note: note || undefined });
      return after;
    });
    return { status: 'moved', nextBillOn: to, thenOn };
  }
  if (action === 'use_plan') {
    return withTx(pool, async client => {
      const kept = await pickPlan(client, schedule.id, today);
      await audit(client, actor, 'billing_plan_picked', { ...entity, id: kept.scheduleId }, { planName: kept.planName, amountCents: kept.amountCents, stopped: kept.stopped, note: note || undefined });
      return { status: 'picked', planName: kept.planName, amountCents: kept.amountCents, nextBillOn: kept.nextBillOn, charged: false };
    });
  }
  if (action === 'stop_duplicate') {
    if (!note) throw new CrmError(400, 'note_required', 'Add a short note about why.');
    await withTx(pool, async client => {
      const replaced = (await client.query(
        `select array_agg(distinct o.membership_id::text) as kept from imported_billing_schedules s join imported_billing_schedules o on ${replacesSql('s', 'o')} and o.schedule_status = 'active'
          where s.id = $1 and s.schedule_status = 'active' and o.membership_id <> s.membership_id
            and not exists (select 1 from imported_billing_schedules t where t.membership_id = s.membership_id and t.id <> s.id and t.schedule_status in ('active', 'paused'))`,
        [schedule.id],
      )).rows[0]?.kept as string[] | null;
      if (replaced?.length) await refuseLostChanges(client, { stopped: [String(schedule.membership_id)], kept: replaced, today });
      const stopped = await client.query(
        `update imported_billing_schedules s set schedule_status = 'cancelled', crm_date_owned = true
          where s.id = $1 and s.schedule_status = 'active'
            and exists (select 1 from (select o.id from imported_billing_schedules o
                                        where ((o.membership_id = s.membership_id and o.id <> s.id) or ${replacesSql('s', 'o')}) and o.schedule_status = 'active' for update) other)
          returning s.membership_id`,
        [schedule.id],
      );
      if (!stopped.rowCount) throw new CrmError(409, 'only_schedule', 'This is the member\'s only billing schedule. To stop it, cancel or hold the membership.');
      // The plan the other one replaced. A membership with nothing left to bill would be listed as one nobody bills.
      await client.query(
        `update memberships ms set status = 'superseded', next_bill_on = null
          where ms.id = $1 and ms.biller = 'gymdesk' and ms.status in ('active', 'past_due', 'pending_cancel', 'hold')
            and not exists (select 1 from imported_billing_schedules o where o.membership_id = ms.id and o.schedule_status in ('active', 'paused'))`,
        [stopped.rows[0].membership_id],
      );
      await audit(client, actor, 'billing_duplicate_stopped', entity, { note });
    });
    return { status: 'stopped', nextBillOn: null };
  }
  if (action === 'both_right') {
    const others = await withTx(pool, async client => {
      const found = await approveSecondPlans(client, schedule.id, actor, note);
      if (!found.length) throw new CrmError(409, 'no_second_plan', 'This student has no second plan waiting for an answer. Load it again.');
      await audit(client, actor, 'billing_second_plan_ok', entity, { others: found, note: note || undefined });
      return found;
    });
    return { status: 'both_right', others, nextBillOn: dueOn };
  }
  if (action === 'keep_both') {
    if (!note) throw new CrmError(400, 'note_required', 'Add a short note about why.');
    await withTx(pool, async client => {
      // As if GymDesk had listed the two side by side today.
      const kept = await client.query(
        `update imported_billing_schedules x set gymdesk_seen_at = now()
           from imported_billing_schedules s, imported_billing_schedules o
          where s.id = $1 and s.schedule_status = 'active' and o.schedule_status = 'active' and ${replacesSql('s', 'o')} and x.id in (s.id, o.id)
          returning x.id`,
        [schedule.id],
      );
      if (!kept.rowCount) throw new CrmError(409, 'only_schedule', 'This student has no other plan that this one could have replaced.');
      // The same answer as "both plans are right", so it is not asked a second time.
      await approveSecondPlans(client, schedule.id, actor, note);
      await audit(client, actor, 'billing_both_plans_kept', entity, { note });
    });
    return { status: 'kept', nextBillOn: dueOn };
  }
  if (action !== 'paid' && action !== 'waive') throw new CrmError(400, 'bad_action', 'Choose what to do with this bill.');
  if (!note) throw new CrmError(400, 'note_required', 'Add a short note about why.');
  const plan = await planFamily(pool, { scheduleId: schedule.id, on: today });
  const line = plan.lines.find(row => row.kind === 'due' && row.scheduleId === schedule.id && row.membershipId && row.nextOn && row.reason !== 'two_schedules' && row.reason !== 'plan_replaced');
  if (!line) throw new CrmError(409, 'not_due', 'No bill is due for this member.');
  // GymDesk bills it, so there is nothing to answer here. A student who joined here is only paid for at the desk.
  if (NOT_BILLED_HERE.has(line.blockedBy) && !line.deskOnly) throw new CrmError(409, line.blockedBy!, `${REASON_TEXT[line.blockedBy!]} Nothing was changed.`);
  const status = action === 'waive' ? 'waived' : 'settled';
  const settledWith = action === 'waive' ? [] : paymentsUsed(line, body.payment);
  const runId = await startRun(pool, { on: today, mode: 'live', triggeredBy: 'manual', actorEmail: actor.email, locationIds: [locationId] });
  // Not owed: no credit is used. Paid: the credit covers only what the payment did not.
  const creditCents = action === 'waive' ? 0 : line.creditCents - Math.min(line.creditCents, Math.max(0, paidCents(settledWith) - line.tuitionCents));
  const closing = withCredit(line, creditCents);
  await withTx(pool, async client => {
    // What the register already has for it stays with the bill, whoever pays the rest.
    const kept = partKept(line);
    if (line.membershipId) await lockHolds(client, line.membershipId);
    await stillPaid(client, { ...line, settledWith: kept });
    await lockDue(client, line);
    const itemId = await saveItem(client, { runId }, { ...closing, settledWith: [...kept, ...settledWith] }, { status, needsStaff: false });
    await useCredit(client, closing, { on: today, by: actor.email });
    await client.query(`update recurring_billing_items set resolved_by = $2, resolved_at = now(), resolution_note = $3 where id = $1`, [itemId, actor.email, note]);
    await saveLedger(client, line, { status, amountCents: closing.tuitionCents });
    await closeBillTasks(client, line.invoiceNumber);
    await setBillDate(client, { scheduleId: schedule.id, to: line.nextOn!, billedThrough: line.dueOn });
    await sawPaidTwice(client, line, today);
    await audit(client, actor, `bill_${action}`, entity, { dueOn: line.dueOn, tuitionCents: closing.tuitionCents, creditCents: creditCents || undefined, note });
  });
  await finishRun(pool, runId, [], []);
  return { status, nextBillOn: line.nextOn };
}

export function isBillingActionPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'admin' || parts[2] !== 'billing') return false;
  if (parts[3] === 'goninja-card') return (parts.length === 4 && method === 'GET') || (parts.length === 5 && parts[4] === 'choice' && (method === 'GET' || method === 'POST'));
  if (parts.length === 4) {
    return (method === 'GET' && ['preview', 'attention', 'preflight', 'config', 'first-run', 'membership-changes'].includes(parts[3])) || (method === 'PATCH' && parts[3] === 'config') || (method === 'POST' && parts[3] === 'card-check');
  }
  return parts.length === 6 && method === 'POST'
    && ((parts[3] === 'items' && (parts[5] === 'retry' || parts[5] === 'resolve')) || (parts[3] === 'schedules' && (parts[5] === 'decide' || parts[5] === 'price')));
}

export async function handleBillingActions(ctx: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: RecurringBillingEnv;
  deps?: DailyRunDeps;
}): Promise<{ status: number; body: unknown }> {
  const { actor, pool, env, parts, body } = ctx;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertFinance(actor);
  const deps = ctx.deps || {};
  const now = deps.now || new Date();
  const today = chicagoToday(now);
  try {
    if (parts[3] === 'preview') return { status: 200, body: await preview(pool, env, actor, ctx.search, now) };
    if (parts[3] === 'attention') return { status: 200, body: await billsWaiting(pool, env, schoolsFor(actor, ctx.search.get('location')), today) };
    if (parts[3] === 'config' && ctx.method === 'GET') return { status: 200, body: await billingConfigView(pool, env, actor, now) };
    if (parts[3] === 'membership-changes') return { status: 200, body: { changes: (await dueMembershipChanges(pool, today)).filter(row => canSeeLocation(actor, row.locationId)) } };
    if (parts[3] === 'first-run') return { status: 200, body: await firstRunPreview(pool, env, actor, ctx.search, now) };
    if (parts[3] === 'goninja-card' && parts.length === 4) {
      // It names families and money of every school.
      if (!LOCATION_IDS.every(id => canSeeLocation(actor, id))) throw new CrmError(403, 'forbidden', 'Only an owner of every school can look at this.');
      return { status: 200, body: await cardRulePreview(pool, env, now) };
    }
    if (parts[3] === 'goninja-card' && ctx.method === 'GET') return { status: 200, body: await cardChoices(pool, actor, ctx.search.get('scheduleId'), now) };
    if (parts[3] === 'preflight') {
      return { status: 200, body: { checks: await billingPreflight(pool, { locationIds: schoolsFor(actor, ctx.search.get('location')), today }) } };
    }
    if (parts[5] === 'price') {
      const changed = await changePrice(pool, actor, parts[4], body);
      // What is kept for a month whose money partly went back can cover the new price.
      await settleAfterPriceChange(pool, parts[4]);
      await referralsAfterChange(pool, { scheduleId: parts[4] });
      return { status: 200, body: changed };
    }
    assertOwner(actor);
    if (parts[3] === 'goninja-card') return { status: 200, body: await chooseCard(pool, actor, body, now) };
    if (parts[3] === 'config') return { status: 200, body: await patchBillingConfig(pool, env, actor, body, now) };
    if (parts[3] === 'card-check') return { status: 200, body: await checkSavedMethods(pool, env, actor, body, { today, fetch: deps.fetch }) };
    if (parts[3] === 'schedules') return { status: 200, body: await decideSchedule(pool, env, deps, actor, parts[4], body) };
    if (parts[5] === 'resolve') {
      const closed = await resolveItem(pool, env, deps, actor, parts[4], body);
      // A waived bill gives its credit back. A free payment goes to the next bill, or away when the reward is over.
      await referralsAfterChange(pool, { itemId: parts[4] });
      return { status: 200, body: closed };
    }
    const { item } = await loadItem(pool, actor, parts[4]);
    if (item.status === 'split') throw chooseShare();
    return { status: 200, body: await chargeNow(pool, env, deps, actor, { scheduleId: item.scheduleId, locationId: item.locationId, itemId: item.id, dueOn: null, body }) };
  } catch (err) {
    if (err instanceof Changed) throw new CrmError(409, 'changed', 'This bill changed while you were looking at it. Load it again.');
    rethrowDb(err);
  }
}
