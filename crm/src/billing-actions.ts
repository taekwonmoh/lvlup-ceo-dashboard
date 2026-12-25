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
 *   GET   /v1/admin/billing/first-run                 what turning a school on would charge
 *
 * Reading, and changing one member's price, needs revenue access and covers the login's own
 * schools. Everything else is for the owner. A charge from here follows the same plan as the
 * morning run: somebody who has since cancelled, paid, or gone on hold is refused.
 */
import { assertFinance, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { addDays } from './billing.ts';
import { paymentsUsed, planFamily } from './billing-family.ts';
import { answerBill, closeBill } from './billing-items.ts';
import { liveGatesOpen, nextRun } from './billing-next-run.ts';
import {
  gatewayInvoiceNumber, loadBillingConfig, loadSchoolBilling, merchantAccountId, NOT_BILLED_HERE, planBillingRun, recurringInvoiceNumber,
  type PlanLine,
} from './billing-plan.ts';
import { billingPreflight } from './billing-preflight.ts';
import { changePrice } from './billing-price.ts';
import { setBillDate } from './billing-schedule.ts';
import { billingConfigView, firstRunPreview, patchBillingConfig, schoolStatus } from './billing-settings.ts';
import { CAN_APPROVE, chargeOffer, lineView, REASON_TEXT, reasonText } from './billing-words.ts';
import { closeRescueForBill } from './card-rescue.ts';
import { findCardPayload } from './card-guard.ts';
import {
  Changed, chargeLine, closeStaleClaims, finishCharged, finishRun, lockDue, saveItem, saveLedger, startRun,
  type DailyRunDeps, type RecurringBillingEnv,
} from './daily-recurring-billing.ts';
import { asDay, chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';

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
    on, locationIds, config, only: line => isFirst(line) || (line.kind === 'retry' ? line.retryOn === on : line.dueOn === on),
  });
  const charges = lines.filter(line => line.action === 'charge');
  const sum = (pick: (line: PlanLine) => number) => charges.reduce((total, line) => total + pick(line), 0);
  const through = (await pool.query(
    `select location_id, max(paid_on)::text as paid_on from imported_payments where location_id = any($1::text[]) group by 1`, [locationIds],
  )).rows;
  return {
    on,
    asOf: now.toISOString(),
    nextRun: next,
    /** Payments GymDesk took after this day are not known here yet. */
    gymdeskPaymentsThrough: Object.fromEntries(through.map(row => [String(row.location_id), String(row.paid_on)])),
    live: { enabled: config.enabled, dryRun: config.dryRun, chargingOn: liveGatesOpen(env, config), schools: await schoolStatus(pool, today, locationIds) },
    totals: {
      chargeCount: charges.length,
      tuitionCents: sum(line => line.tuitionCents),
      feeCents: sum(line => line.feeCents),
      totalCents: sum(line => line.totalCents),
      /** Of those, what the switches allow today. */
      readyCount: charges.filter(line => !line.blockedBy).length,
      readyCents: charges.filter(line => !line.blockedBy).reduce((total, line) => total + line.totalCents, 0),
      skippedCount: lines.filter(line => line.action === 'skip' || line.action === 'settle').length,
      decisionCount: lines.filter(line => line.action === 'decide' || line.action === 'no_method').length,
    },
    lines: lines.map(lineView),
  };
}

const ITEM_SQL = `
  select i.id::text as id, i.schedule_id::text as schedule_id, i.membership_id::text as membership_id, i.location_id, i.bill_date::text as bill_date,
         i.amount_cents, i.fee_cents, i.total_cents, i.status, i.reason, i.attempt_count, i.first_failed_on::text as first_failed_on,
         i.retry_on::text as retry_on, i.needs_staff, i.attempted_at, i.method_label, i.payment_profile_id::text as payment_profile_id,
         ms.family_id::text as family_id, s.plan_name,
         (select min(mm.member_id::text) from membership_members mm where mm.membership_id = i.membership_id) as member_id,
         (select string_agg(btrim(concat_ws(' ', m.first_name, m.last_name)), ', ' order by m.first_name, m.id)
            from membership_members mm join members m on m.id = mm.member_id where mm.membership_id = i.membership_id) as names
    from recurring_billing_items i
    left join memberships ms on ms.id = i.membership_id
    left join imported_billing_schedules s on s.id = i.schedule_id`;

function itemView(row: Record<string, any>) {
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
    feeCents: Number(row.fee_cents),
    totalCents: Number(row.total_cents),
    status: String(row.status),
    reason: row.reason as string | null,
    reasonText: row.status === 'unconfirmed'
      ? 'No clear answer came back. Look it up in Authorize.net before doing anything else.'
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

/** What changed since the bill was put on the list. */
function noteFor(line: PlanLine): string | null {
  const parts = [
    line.openPayments.length ? reasonText(line.reason) : '',
    line.newMethod ? 'The family has a new payment method on file.' : line.method ? '' : REASON_TEXT.no_saved_method,
  ];
  return parts.filter(Boolean).join(' ') || null;
}

/** Every bill waiting for a person at these schools: failed, unclear, and not yet decided. */
export async function billsWaiting(pool: SqlPool, env: RecurringBillingEnv, locationIds: string[], today: string) {
  const config = await loadBillingConfig(pool);
  const chargingOn = liveGatesOpen(env, config);
  const items = (await pool.query(
    `${ITEM_SQL} where i.location_id = any($1::text[]) and (i.needs_staff or i.status = 'unconfirmed' or (i.status = 'declined' and i.retry_on is not null))
      order by (i.status = 'unconfirmed') desc, i.needs_staff desc, i.bill_date, i.id limit 500`,
    [locationIds],
  )).rows.map(itemView);
  const schools = await loadSchoolBilling(pool, today);
  const started = locationIds.some(id => (schools.get(merchantAccountId(id, null))?.startOn || '9') <= today);
  // Before any school starts there is nothing to decide, and the Today page asks for this often.
  const lines = items.length || started ? (await planBillingRun(pool, { on: today, locationIds, config })).lines : [];
  const lineOf = new Map(lines.flatMap(line => (line.itemId ? [[line.itemId, line] as const] : [])));
  const waiting = lines.filter(line => line.kind === 'due' && !NOT_BILLED_HERE.has(line.blockedBy) && (line.action === 'decide' || line.action === 'no_method' || line.reason === 'pays_in_person'));
  const offer = (line: PlanLine | undefined) => (chargingOn ? chargeOffer(line) : null);
  return {
    chargingOn,
    items: items.map(item => {
      const line = item.status === 'unconfirmed' ? undefined : lineOf.get(item.id);
      return {
        ...item, note: line ? noteFor(line) : null, openPayments: line?.openPayments ?? [],
        /** The total a person says yes to. Null when it cannot be charged now. */
        chargeNow: offer(line),
        /** A declined bill the next run could try again, whoever asks. */
        canQueue: ['declined', 'error'].includes(item.status) && item.attempt < 9 && item.reason !== 'payment_returned'
          && !!line?.method && (line.action === 'charge' || CAN_APPROVE.has(line.reason || '')),
      };
    }),
    waiting: waiting.map(line => ({ ...lineView(line), chargeNow: offer(line) })),
  };
}

function assertOwner(actor: Actor): void {
  if (actor.role !== 'admin') throw new CrmError(403, 'forbidden', 'Only an owner can change billing.');
}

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

const chargeMessage: Record<string, string> = {
  charged: 'The payment went through.',
  declined: 'The payment was declined. Nothing was charged.',
  unconfirmed: 'No clear answer came back. Look it up in Authorize.net before trying again.',
  error: 'The charge could not be sent. Nothing was charged.',
  skipped: 'Somebody else is already working on this bill. Nothing was charged here.',
};

/** Charge one bill a person approved. The whole family is planned again first, so its rules still hold. */
async function chargeNow(pool: SqlPool, env: RecurringBillingEnv, deps: DailyRunDeps, actor: Actor, input: {
  scheduleId: string; locationId: string; itemId: string | null; body: Record<string, unknown>;
}) {
  if (input.body.confirm !== true) throw new CrmError(400, 'confirm_required', 'Confirm the amount before charging.');
  const config = await loadBillingConfig(pool);
  if (!config.enabled || config.dryRun || !liveGatesOpen(env, config)) throw new CrmError(403, 'runner_disabled', 'Automatic billing is off. Nothing was charged.');
  const now = deps.now || new Date();
  const on = chicagoToday(now);
  const plan = await planFamily(pool, { scheduleId: input.scheduleId, on, config });
  const line = plan.lines.find(row => (input.itemId ? row.itemId === input.itemId : row.kind === 'due' && row.scheduleId === input.scheduleId && (row.action === 'charge' || CAN_APPROVE.has(row.reason || ''))));
  if (!line) throw new CrmError(409, 'not_chargeable', 'This bill cannot be charged now. Nothing was charged.');
  if (line.blockedBy) throw new CrmError(409, line.blockedBy, `${REASON_TEXT[line.blockedBy]} Nothing was charged.`);
  if (line.action === 'settle') throw new CrmError(409, 'already_paid', 'A payment for this bill was already found. Nothing was charged.');
  if (line.action !== 'charge' && !CAN_APPROVE.has(line.reason || '')) throw new CrmError(409, 'not_chargeable', `${reasonText(line.reason)} Nothing was charged.`);
  if (!line.method) throw new CrmError(409, 'no_saved_method', 'This family has no saved payment method that works here. Nothing was charged.');
  if (Number(input.body.expectedCents) !== line.totalCents) {
    throw new CrmError(409, 'preview_changed', 'The amount changed since you looked. Nothing was charged.', { totalCents: line.totalCents });
  }
  const runId = await startRun(pool, { on, mode: 'live', triggeredBy: 'manual', actorEmail: actor.email, locationIds: [input.locationId] });
  const result = await chargeLine({ pool, env, deps, runId, on, now, config }, { ...line, action: 'charge', reason: null });
  await finishRun(pool, runId, [result], []);
  await audit(pool, actor, 'bill_charged_by_staff', { type: 'billing_schedule', id: line.scheduleId, locationId: line.locationId }, {
    dueOn: line.dueOn, totalCents: line.totalCents, why: line.reason, status: result.status,
  });
  return {
    status: result.status, transactionId: result.transactionId, retryOn: result.retryOn, totalCents: result.totalCents,
    message: chargeMessage[result.status] || 'Nothing was charged.',
  };
}

async function resolveItem(pool: SqlPool, env: RecurringBillingEnv, deps: DailyRunDeps, actor: Actor, id: string, body: Record<string, unknown>) {
  const now = deps.now || new Date();
  await closeStaleClaims(pool, now);
  const { row, item } = await loadItem(pool, actor, id);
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
        union all select 1 from recurring_billing_items where gateway_transaction_id = $1 and id <> $2 limit 1`,
      [transactionId, item.id],
    );
    if (used.rowCount) throw new CrmError(409, 'transaction_used', 'That transaction ID already belongs to another payment.');
    const card = (await pool.query(
      `select customer_profile_id, payment_profile_id, method_type, brand, last4 from payment_profiles where id = $1`, [row.payment_profile_id],
    )).rows[0];
    const line = {
      scheduleId: item.scheduleId, membershipId: item.membershipId, familyId: item.familyId, memberId: item.memberId, planName: item.planName,
      locationId: item.locationId, merchantLocationId: merchantAccountId(item.locationId, null), dueOn: item.dueOn,
      tuitionCents: item.tuitionCents, feeCents: item.feeCents, totalCents: item.totalCents, invoiceNumber: recurringInvoiceNumber(item.scheduleId, item.dueOn),
      method: {
        profileId: String(row.payment_profile_id || ''), customerProfileId: String(card?.customer_profile_id || ''), paymentProfileId: String(card?.payment_profile_id || ''),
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
    const line = action === 'waive' ? undefined
      : (await planFamily(pool, { scheduleId: item.scheduleId, on: chicagoToday(now) })).lines.find(found => found.itemId === item.id);
    const settledWith = action === 'waive' ? [] : paymentsUsed(line, body.payment);
    await withTx(pool, async client => {
      const closed = await closeBill(client, { itemId: item.id, status: action === 'waive' ? 'waived' : 'settled', by: String(actor.email || ''), note, settledWith });
      if (!closed) throw new CrmError(409, 'already_closed', 'This bill is already closed.');
      await closeRescueForBill(client, { itemId: item.id, locationId: item.locationId, invoiceNumber: recurringInvoiceNumber(item.scheduleId, item.dueOn) }, note);
    });
  } else {
    throw new CrmError(400, 'bad_action', 'Choose what happened to this bill.');
  }
  await audit(pool, actor, `bill_${action}`, entity, { dueOn: item.dueOn, totalCents: item.totalCents, note: note || undefined });
  return { item: (await loadItem(pool, actor, id)).item };
}

async function decideSchedule(pool: SqlPool, env: RecurringBillingEnv, deps: DailyRunDeps, actor: Actor, id: string, body: Record<string, unknown>) {
  const today = chicagoToday(deps.now || new Date());
  const schedule = (await pool.query(
    `select id::text as id, location_id, schedule_status, membership_id::text as membership_id from imported_billing_schedules where id = $1`, [assertUuid(id)],
  )).rows[0];
  if (!schedule || !canSeeLocation(actor, String(schedule.location_id))) throw new CrmError(404, 'not_found', 'That billing schedule was not found.');
  const locationId = String(schedule.location_id);
  const action = String(body.action || '');
  const note = cleanNote(body.note);
  if (action === 'charge_now') return chargeNow(pool, env, deps, actor, { scheduleId: schedule.id, locationId, itemId: null, body });
  if (schedule.schedule_status !== 'active') throw new CrmError(409, 'not_active', 'This billing schedule is not active.');
  const entity = { type: 'billing_schedule', id: schedule.id, locationId };
  if (action === 'move_to') {
    const to = String(body.on || '');
    if (!DAY.test(to) || to < today || to > addDays(today, 400)) throw new CrmError(400, 'bad_date', 'Pick a day from today on.');
    await withTx(pool, async client => {
      await setBillDate(client, { scheduleId: schedule.id, to });
      await audit(client, actor, 'bill_date_moved', entity, { to, note: note || undefined });
    });
    return { status: 'moved', nextBillOn: to };
  }
  if (action === 'stop_duplicate') {
    if (!note) throw new CrmError(400, 'note_required', 'Add a short note about why.');
    await withTx(pool, async client => {
      const stopped = await client.query(
        `update imported_billing_schedules s set schedule_status = 'cancelled', crm_date_owned = true
          where s.id = $1 and s.schedule_status = 'active'
            and exists (select 1 from (select o.id from imported_billing_schedules o
                                        where o.membership_id = s.membership_id and o.id <> s.id and o.schedule_status = 'active' for update) other)`,
        [schedule.id],
      );
      if (!stopped.rowCount) throw new CrmError(409, 'only_schedule', 'This is the member\'s only billing schedule. To stop it, cancel or hold the membership.');
      await audit(client, actor, 'billing_duplicate_stopped', entity, { note });
    });
    return { status: 'stopped', nextBillOn: null };
  }
  if (action !== 'paid' && action !== 'waive') throw new CrmError(400, 'bad_action', 'Choose what to do with this bill.');
  if (!note) throw new CrmError(400, 'note_required', 'Add a short note about why.');
  const plan = await planFamily(pool, { scheduleId: schedule.id, on: today });
  const line = plan.lines.find(row => row.kind === 'due' && row.scheduleId === schedule.id && row.membershipId && row.nextOn && row.reason !== 'two_schedules');
  if (!line) throw new CrmError(409, 'not_due', 'No bill is due for this member.');
  if (NOT_BILLED_HERE.has(line.blockedBy)) throw new CrmError(409, line.blockedBy!, `${REASON_TEXT[line.blockedBy!]} Nothing was changed.`);
  const status = action === 'waive' ? 'waived' : 'settled';
  const settledWith = action === 'waive' ? [] : paymentsUsed(line, body.payment);
  const runId = await startRun(pool, { on: today, mode: 'live', triggeredBy: 'manual', actorEmail: actor.email, locationIds: [locationId] });
  await withTx(pool, async client => {
    await lockDue(client, line);
    const itemId = await saveItem(client, { runId }, { ...line, settledWith }, { status, needsStaff: false });
    await client.query(`update recurring_billing_items set resolved_by = $2, resolved_at = now(), resolution_note = $3 where id = $1`, [itemId, actor.email, note]);
    await saveLedger(client, line, { status, amountCents: line.tuitionCents });
    await setBillDate(client, { scheduleId: schedule.id, to: line.nextOn!, billedThrough: line.dueOn });
    await audit(client, actor, `bill_${action}`, entity, { dueOn: line.dueOn, tuitionCents: line.tuitionCents, note });
  });
  await finishRun(pool, runId, [], []);
  return { status, nextBillOn: line.nextOn };
}

export function isBillingActionPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'admin' || parts[2] !== 'billing') return false;
  if (parts.length === 4) {
    return (method === 'GET' && ['preview', 'attention', 'preflight', 'config', 'first-run'].includes(parts[3])) || (method === 'PATCH' && parts[3] === 'config');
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
    if (parts[3] === 'first-run') return { status: 200, body: await firstRunPreview(pool, actor, ctx.search, now) };
    if (parts[3] === 'preflight') {
      return { status: 200, body: { checks: await billingPreflight(pool, { locationIds: schoolsFor(actor, ctx.search.get('location')), today }) } };
    }
    if (parts[5] === 'price') return { status: 200, body: await changePrice(pool, actor, parts[4], body) };
    assertOwner(actor);
    if (parts[3] === 'config') return { status: 200, body: await patchBillingConfig(pool, env, actor, body, now) };
    if (parts[3] === 'schedules') return { status: 200, body: await decideSchedule(pool, env, deps, actor, parts[4], body) };
    if (parts[5] === 'resolve') return { status: 200, body: await resolveItem(pool, env, deps, actor, parts[4], body) };
    const { item } = await loadItem(pool, actor, parts[4]);
    return { status: 200, body: await chargeNow(pool, env, deps, actor, { scheduleId: item.scheduleId, locationId: item.locationId, itemId: item.id, body }) };
  } catch (err) {
    if (err instanceof Changed) throw new CrmError(409, 'changed', 'This bill changed while you were looking at it. Load it again.');
    rethrowDb(err);
  }
}
