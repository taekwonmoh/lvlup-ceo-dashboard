/**
 * The two shares of a split bill: opening the bill, charging each share, and closing it.
 *
 * recurring_billing_items keeps one row for the bill, with the status 'split' while a share is
 * open. Each share is claimed, charged, and finished by itself, with its own payment, invoice
 * number, and card fee, so one payer's trouble never touches the other payer's share.
 *
 * What keeps a share from being charged twice is the same as for a whole bill: it is claimed in
 * one transaction, charged outside it, and a try with no clear answer waits for a person.
 * Everybody locks the bill first and the share after it.
 */
import { addDays, isGoNinjaAfterschool } from './billing.ts';
import { cadenceOf, gatewayInvoiceNumber, shareInvoiceNumber, takeRoom, type PlanLine, type PlanShare, type SettledPart } from './billing-plan.ts';
import { setBillDate } from './billing-schedule.ts';
import { attemptCharge } from './charge-gate.ts';
import { asDay } from './dates.ts';
import {
  Changed, changedLine, chargeOutcome, followUpOf, lockDue, runLine, saveLedger, useCredit, type LineStatus, type RunContext, type RunLine,
} from './daily-recurring-billing.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { recordGatewayPayment, shareClaimKey, TUITION_KINDS } from './payments-ledger.ts';
import type { Queryable } from './payment-link.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { loadSplits, payerReady, type Slot } from './split-terms.ts';
import { creditedDescription, newCredit, returnCredits } from './tuition-credits.ts';
import { billOf, sendDeclineNotice } from './tuition-notices.ts';

/** A payment on a share, as it is kept on the bill. The other readers of settled_with use only source, ref, and cents. */
export type SharePart = SettledPart & { share: string };

export type ShareRow = {
  id: string; itemId: string; slot: Slot; guardianId: string; mode: 'auto' | 'hand'; amountCents: number; paidCents: number;
  status: 'due' | 'planned' | 'paid' | 'declined' | 'error' | 'unconfirmed' | 'waived'; reason: string | null; attempts: number; claimKey: string;
  scheduleId: string; membershipId: string | null; locationId: string; dueOn: string; itemStatus: string;
};

const shareRow = (row: Record<string, any>): ShareRow => ({
  id: String(row.id), itemId: String(row.item_id), slot: Number(row.slot) as Slot, guardianId: String(row.guardian_id), mode: row.mode,
  amountCents: Number(row.amount_cents), paidCents: Number(row.paid_cents), status: row.status, reason: row.reason ?? null, attempts: Number(row.attempt_count),
  claimKey: String(row.claim_key), scheduleId: String(row.schedule_id), membershipId: row.membership_id == null ? null : String(row.membership_id),
  locationId: String(row.location_id), dueOn: String(row.bill_date), itemStatus: String(row.item_status),
});

const SHARE_SQL = `
  select x.id::text as id, x.item_id::text as item_id, x.slot, x.guardian_id::text as guardian_id, x.mode, x.amount_cents, x.paid_cents, x.status, x.reason, x.attempt_count, x.claim_key,
         i.schedule_id::text as schedule_id, i.membership_id::text as membership_id, i.location_id, i.bill_date::text as bill_date, i.status as item_status
    from recurring_billing_shares x join recurring_billing_items i on i.id = x.item_id`;

/** Lock the bill, then its share. Null when there is no such share. */
export async function lockShare(client: Sql, shareId: string): Promise<ShareRow | null> {
  const item = (await client.query(`select item_id from recurring_billing_shares where id = $1`, [shareId])).rows[0];
  if (!item) return null;
  await client.query(`select 1 from recurring_billing_items where id = $1 for update`, [item.item_id]);
  const row = (await client.query(`${SHARE_SQL} where x.id = $1 for update of x`, [shareId])).rows[0];
  return row ? shareRow(row) : null;
}

/** Keep the payment on the bill, so it cannot pay another one. Safe to repeat. */
async function keepPart(client: Sql, itemId: string, part: SharePart): Promise<void> {
  await client.query(
    `update recurring_billing_items set settled_with = settled_with || $2::jsonb, updated_at = now()
      where id = $1 and not settled_with @> $3::jsonb`,
    [itemId, JSON.stringify([part]), JSON.stringify([{ source: part.source, ref: part.ref, share: part.share }])],
  );
}

/**
 * Close the bill when no share is open any more, and keep the member's account in step. The
 * bill is never 'charged': there is no one payment for the whole of it. Lock the bill first.
 */
export async function settleParent(client: Sql, itemId: string): Promise<void> {
  const sum = (await client.query(
    `select i.status, i.membership_id, i.bill_date::text as bill_date,
            count(*) filter (where x.status not in ('paid', 'waived'))::int as open,
            count(*) filter (where x.status = 'paid' or x.paid_cents > 0)::int as paid,
            i.schedule_id::text as schedule_id, i.location_id, i.credit_cents, max(x.resolved_by) as resolved_by,
            bool_or(x.status in ('planned', 'unconfirmed')) as unclear, coalesce(bool_or(x.needs_staff and x.status not in ('paid', 'waived')), false) as needs_staff,
            coalesce(sum(x.amount_cents - x.paid_cents) filter (where x.status not in ('paid', 'waived')), 0)::int as owed
       from recurring_billing_items i join recurring_billing_shares x on x.item_id = i.id where i.id = $1
      group by i.id`,
    [itemId],
  )).rows[0];
  if (!sum || (sum.status !== 'split' && sum.open > 0)) return;
  const done = sum.open === 0;
  const status = sum.paid > 0 ? 'settled' : 'waived';
  if (done) {
    await client.query(
      `update recurring_billing_items set status = $2, live_claim = false, needs_staff = false, retry_on = null, reason = 'split_paid', updated_at = now() where id = $1 and status = 'split'`,
      [itemId, status],
    );
    // Nobody owes any of it, so nobody's credit pays for it. Once one share is paid, the credit was used on this bill.
    if (status === 'waived' && Number(sum.credit_cents) > 0) {
      await returnCredits(client, { scheduleId: String(sum.schedule_id), dueOn: String(sum.bill_date), locationId: String(sum.location_id) }, { by: String(sum.resolved_by || 'billing'), note: 'Both shares are not owed.' });
    }
  }
  await client.query(
    `update billing_charge_ledger set status = $3, amount_cents = case when $4 > 0 then $4 else amount_cents end, fee_cents = 0, needs_staff = $5, retry_on = null,
            failure_reason = $6, updated_at = now()
      where membership_id = $1 and period_on = $2::date and status <> 'charged'`,
    [sum.membership_id, sum.bill_date, done ? status : sum.unclear ? 'pending' : 'failed', sum.owed, !done && sum.needs_staff, done ? null : 'split_open'],
  );
}

type Opened = { itemId: string; shares: Array<PlanShare & { id: string; status: ShareRow['status'] }> };

/**
 * Open a bill as its two shares, in one transaction: the bill, both shares, the credit, and the
 * move to the next bill date. Nothing is charged here. Changed when anything the plan saw moved.
 */
export async function openSplit(ctx: Pick<RunContext, 'pool' | 'runId' | 'on'>, line: PlanLine, by?: string): Promise<Opened | Changed> {
  try {
    return await withTx(ctx.pool, client => openSplitIn(client, ctx, line, by));
  } catch (err) {
    if (err instanceof Changed) return err;
    // Another schedule for the same membership and date got there first.
    if ((err as { code?: string }).code === '23505') return new Changed();
    throw err;
  }
}

/** openSplit inside the caller's transaction. Throws Changed. */
export async function openSplitIn(client: Sql, ctx: Pick<RunContext, 'runId' | 'on'>, line: PlanLine, by?: string): Promise<Opened> {
  const split = line.split!;
  if (!(await featureOn(client as unknown as Queryable, 'split_payments'))) throw new Changed('split_off');
  if (line.kind === 'due') await lockDue(client, line);
  const terms = (await client.query(
    `select 1 from payment_splits where id = $1 and coalesce((moved->$3::text->>'start')::date, start_on) <= $2::date
        and (ends_on is null or $2::date < coalesce((moved->$3::text->>'end')::date, ends_on)) for update`, [split.id, line.dueOn, line.membershipId],
  )).rows[0];
  if (!terms) throw new Changed('split_changed');
  if (await newCredit(client, line, ctx.on)) throw new Changed('credit_changed');
  const values = [ctx.runId, line.tuitionCents, line.creditCents];
  const item = (line.itemId
    ? await client.query(
      `update recurring_billing_items
          set run_id = $1, amount_cents = $2, fee_cents = 0, total_cents = $2, credit_cents = $3, payment_profile_id = null, method_label = null,
              status = 'split', live_claim = true, needs_staff = false, retry_on = null, reason = null, updated_at = now()
        where id = $4 and status in ('declined', 'error', 'skipped') and attempt_count = $5 and coalesce(reason, '') not in ('payment_returned', 'payment_disputed')
        returning id::text as id`,
      [...values, line.itemId, line.attempt - 1],
    )
    : await client.query(
      `insert into recurring_billing_items
         (run_id, amount_cents, fee_cents, total_cents, credit_cents, schedule_id, bill_date, location_id, membership_id, rate_source, status, live_claim, attempt_count)
       values ($1, $2, 0, $2, $3, $4, $5::date, $6, $7, $8, 'split', true, 0)
       on conflict (schedule_id, bill_date) do update
          set run_id = excluded.run_id, amount_cents = excluded.amount_cents, fee_cents = 0, total_cents = excluded.total_cents, credit_cents = excluded.credit_cents,
              payment_profile_id = null, method_label = null, rate_source = excluded.rate_source, status = 'split', live_claim = true, attempt_count = 0, reason = null, updated_at = now()
        where not recurring_billing_items.live_claim and not recurring_billing_items.needs_staff
          and recurring_billing_items.status in ('planned', 'skipped', 'missing_profile', 'error')
       returning id::text as id`,
      [...values, line.scheduleId, line.dueOn, line.locationId, line.membershipId, line.rateSource],
    )).rows[0];
  if (!item) throw new Changed();
  await useCredit(client, line, { on: ctx.on, by });
  const itemId = String(item.id);
  const shares: Opened['shares'] = [];
  for (const share of split.shares) {
    const paid = share.parts.reduce((sum, part) => sum + part.cents, 0);
    const status = paid === share.amountCents ? 'paid' : 'due';
    const id = String((await client.query(
      `insert into recurring_billing_shares (item_id, split_id, slot, guardian_id, mode, amount_cents, paid_cents, status, reason, needs_staff, claim_key)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id::text as id`,
      [itemId, split.id, share.slot, share.guardianId, share.mode, share.amountCents, paid, status, share.reason,
        status === 'due' && !!share.reason && share.reason !== 'pays_by_hand' && !share.agreeBy, shareClaimKey(line.scheduleId, line.dueOn, share.slot)],
    )).rows[0].id);
    for (const part of share.parts) {
      await keepPart(client, itemId, { ...part, share: id });
      await client.query(`update manual_payments set billing_share_id = $2 where payment_ref = $1 and entry_type = 'payment' and billing_share_id is null`, [part.ref, id]);
    }
    shares.push({ ...share, id, status });
  }
  // Not 'pending': that is for a charge nobody has an answer for. One retry keeps the older due-billing job away.
  await saveLedger(client, line, { status: 'failed', amountCents: line.tuitionCents, reason: 'split_open', firstFailedOn: line.dueOn, retries: 1 });
  if (line.kind === 'due') await setBillDate(client, { scheduleId: line.scheduleId, to: line.moveTo || line.nextOn!, billedThrough: line.dueOn });
  await settleParent(client, itemId);
  return { itemId, shares };
}

/** One share of a bill that was just opened, as a line that can be charged. */
function shareLine(line: PlanLine, itemId: string, splitId: string, share: Opened['shares'][number]): PlanLine {
  const { split: _split, ...rest } = line;
  return {
    ...rest, kind: 'share', itemId, attempt: 1, retryOn: null, creditCents: line.creditCents, creditUses: [], tuitionCents: share.totalCents - share.feeCents,
    feeCents: share.feeCents, totalCents: share.totalCents, method: share.method, action: 'share', reason: null, moveTo: null, settledWith: [], openPayments: [],
    invoiceNumber: shareInvoiceNumber(line.scheduleId, line.dueOn, share.slot),
    share: { id: share.id, splitId, slot: share.slot, guardianId: share.guardianId, name: share.name },
  };
}

/**
 * Open the bill and charge the shares that can be charged. `guard` decides again before each
 * charge whether it may still go ahead, because the switches can be turned off in between.
 * `pastLimit`: a person said yes to this very bill, so the daily limit does not stop it.
 */
export async function openAndCharge(
  ctx: RunContext, line: PlanLine, guard: (share: PlanLine, charge: () => Promise<RunLine>) => Promise<RunLine> = (_share, charge) => charge(), by?: string, limits: { pastLimit?: boolean } = {},
): Promise<RunLine> {
  const opened = await openSplit(ctx, line, by);
  if (opened instanceof Changed) return changedLine(line, opened);
  const shares: RunLine[] = [];
  for (const share of opened.shares) {
    const one = shareLine(line, opened.itemId, line.split!.id, share);
    if (share.method && share.status === 'due' && share.totalCents > 0) shares.push(await guard(one, () => chargeShare(ctx, one, limits)));
    else if (share.agreeBy) shares.push(runLine(one, 'skipped', { reason: 'share_waits_to_agree', tuitionCents: share.amountCents }));
    else shares.push(runLine(one, share.status === 'paid' ? 'settled' : 'decision', { reason: share.status === 'paid' ? 'crm_payment' : share.reason, tuitionCents: share.amountCents }));
  }
  const has = (status: LineStatus) => shares.some(share => share.status === status);
  const status = (['error', 'unconfirmed', 'declined', 'leftover', 'charged'] as const).find(has) || 'opened';
  return runLine(line, status, { itemId: opened.itemId, reason: null, shares });
}

/** The bank took the money back, or the cardholder disputed it. No card is asked for that share again. */
const BACK_AT_THE_DESK = new Set(['payment_returned', 'payment_disputed']);

/** Take one share before the card is charged. Changed when it is not what the plan saw, or this payer is not ready any more. */
async function claimShare(ctx: RunContext, line: PlanLine, pastLimit: boolean): Promise<{ attempt: number; firstFailedOn: string | null } | Changed> {
  const method = line.method!;
  if (line.dueOn > ctx.on) return new Changed();
  try {
    return await withTx(ctx.pool, async client => {
      if (!(await featureOn(client as unknown as Queryable, 'split_payments'))) throw new Changed('split_off');
      const share = await lockShare(client, line.share!.id);
      if (share?.itemStatus !== 'split' || !['due', 'declined', 'error'].includes(share.status) || share.attempts !== line.attempt - 1 || share.attempts >= 9
        || BACK_AT_THE_DESK.has(share.reason || '') || share.amountCents - share.paidCents !== line.tuitionCents) throw new Changed();
      // One share keeps one card payment. What is owed after that is taken at the desk.
      if ((await client.query(`select 1 from manual_payments where claim_key = $1 limit 1`, [share.claimKey])).rowCount) throw new Changed();
      const cadence = (await client.query(`select billing_cadence from imported_billing_schedules where id = $1`, [line.scheduleId])).rows[0]?.billing_cadence;
      const family = (await loadSplits(client as unknown as Queryable, [line.familyId!])).get(line.familyId!);
      const payer = family?.terms.find(terms => terms.id === line.share!.splitId)?.payers.find(found => found.slot === share.slot);
      const ready = payer?.inFamily ? payerReady(payer, {
        membershipId: line.membershipId, cadence: cadenceOf(cadence), merchantLocationId: line.merchantLocationId, dueOn: line.dueOn, cents: share.amountCents, on: ctx.on,
        // What is about to be taken with it.
        feeCents: () => line.feeCents,
      }) : null;
      if (ready?.method?.profileId !== method.profileId) throw new Changed(ready?.method ? 'method_changed' : 'split_changed');
      // The same daily limit as a whole bill, read while nobody else can take one on this account.
      if (!(await takeRoom(client as unknown as Queryable, line, ctx.on)) && !pastLimit) throw new Changed('over_day_cap');
      const row = (await client.query(
        `update recurring_billing_shares
            set status = 'planned', attempt_count = attempt_count + 1, attempted_at = $2, payment_profile_id = $3, method_label = $4, fee_cents = $5, total_cents = $6,
                needs_staff = false, retry_on = null, reason = null, updated_at = now()
          where id = $1 returning attempt_count, first_failed_on::text as first_failed_on`,
        [share.id, ctx.now.toISOString(), method.profileId, method.label, line.feeCents, line.totalCents],
      )).rows[0];
      await settleParent(client, share.itemId);
      return { attempt: Number(row.attempt_count), firstFailedOn: asDay(row.first_failed_on) };
    });
  } catch (err) {
    if (err instanceof Changed) return err;
    throw err;
  }
}

/** Charge one payer's share. The caller has checked every rule. */
export async function chargeShare(ctx: RunContext, line: PlanLine, { pastLimit = false }: { pastLimit?: boolean } = {}): Promise<RunLine> {
  const method = line.method;
  if (!method || !line.share || !(line.totalCents > 0)) return runLine(line, 'skipped');
  const claim = await claimShare(ctx, line, pastLimit);
  if (claim instanceof Changed) return changedLine(line, claim);
  const done = { attempt: claim.attempt, reason: null };
  let approved: { transactionId?: string | null } | null = null;
  let failure: unknown = null;
  try {
    approved = await (ctx.deps.attemptCharge || attemptCharge)(ctx.env, {
      customerProfileId: method.customerProfileId,
      paymentProfileId: method.paymentProfileId,
      amountCents: line.totalCents,
      invoiceNumber: gatewayInvoiceNumber(line.invoiceNumber, claim.attempt),
      locationId: line.locationId,
      merchantLocationId: line.merchantLocationId,
      paymentProfileType: method.type,
    }, { fetch: ctx.deps.fetch });
  } catch (err) {
    failure = err;
  }
  const finish = async (transactionId: string | null): Promise<RunLine> => {
    await finishSharePaid(ctx, line, claim.attempt, transactionId);
    return runLine(line, 'charged', { ...done, transactionId });
  };
  if (approved) return finish(approved.transactionId && approved.transactionId !== '0' ? String(approved.transactionId) : null);

  const outcome = chargeOutcome(failure);
  // No card was asked: the login or the saved record is wrong. That was not a try, and nobody is late because of it.
  const notAsked = outcome === 'setup' || outcome === 'record';
  const code = failure instanceof CrmError ? String(failure.details?.gatewayCode ?? failure.code) : null;
  const reason = notAsked && code === 'E00040' ? 'record_not_found' : (failure instanceof Error ? failure.message : 'No answer').replace(/\d{13,19}/g, '[redacted]').slice(0, 500);
  const firstFailedOn = claim.firstFailedOn || ctx.on;
  const retryOn = outcome === 'declined' && claim.attempt < 9 ? ctx.config.retryDays.map(days => addDays(firstFailedOn, days)).find(day => day > ctx.on) ?? null : null;
  const status = notAsked ? 'error' as const : outcome;
  // A notice from Authorize.net can confirm the charge while this run still waits for the answer.
  const confirmed = await withTx(ctx.pool, async client => {
    const share = await lockShare(client, line.share!.id);
    if (share?.status === 'paid') return true;
    if (share?.status !== 'planned') return false;
    await client.query(
      `update recurring_billing_shares set status = $2, needs_staff = $3, retry_on = $4::date, reason = $5,
              attempt_count = greatest(0, attempt_count - $7),
              first_failed_on = case when $2 = 'unconfirmed' or $7 = 1 then first_failed_on else coalesce(first_failed_on, $6::date) end, updated_at = now() where id = $1`,
      [share.id, status, !retryOn, retryOn, reason, firstFailedOn, notAsked ? 1 : 0],
    );
    await settleParent(client, share.itemId);
    return false;
  });
  if (confirmed) {
    const transactionId = (await ctx.pool.query(`select gateway_transaction_id from recurring_billing_shares where id = $1`, [line.share.id])).rows[0]?.gateway_transaction_id ?? null;
    return runLine(line, 'charged', { ...done, transactionId });
  }
  // No card rescue case: staff have the list of unpaid shares. The payer whose card said no is told, like any family is, and nobody else.
  if (status === 'declined' && ctx.config.declineNotices) {
    await sendDeclineNotice(ctx.pool, followUpOf(ctx), { ...billOf(line, ctx.on), attempt: claim.attempt, retryOn }).catch(() => undefined);
  }
  return runLine(line, status, { ...done, reason, retryOn, ...(notAsked ? { stops: outcome } : {}) });
}

/** The category and words tuition is saved under. */
const tuitionLine = (locationId: string, planName: string, creditCents: number) => ({
  category: isGoNinjaAfterschool(locationId, planName) ? 'gn_after_school' : locationId.startsWith('goninja') ? 'gn_classes' : 'tuition',
  description: `${creditedDescription(planName || 'Tuition', creditCents)} (split payment)`,
});

/** Money moved. Save the payment first, then the share, then the bill. */
export async function finishSharePaid(ctx: Pick<RunContext, 'pool' | 'on'>, line: PlanLine, attempt: number, transactionId: string | null): Promise<void> {
  const share = line.share!;
  const saved = await recordGatewayPayment(ctx.pool, {
    claimKey: shareClaimKey(line.scheduleId, line.dueOn, share.slot),
    locationId: line.locationId, merchantLocationId: line.merchantLocationId, memberId: line.memberId, familyId: line.familyId, membershipId: line.membershipId,
    paidOn: ctx.on, periodOn: line.dueOn, method: line.method?.type || 'card', methodLabel: line.method?.label || null, transactionId,
    invoiceNumber: gatewayInvoiceNumber(line.invoiceNumber, attempt), customerProfileId: line.method?.customerProfileId || null,
    paymentProfileId: line.method?.paymentProfileId || null, brand: line.method?.brand || null, last4: line.method?.last4 || null,
    source: 'recurring', payerGuardianId: share.guardianId, billingShareId: share.id,
    lines: [{ ...tuitionLine(line.locationId, line.planName, line.creditCents), amountCents: line.tuitionCents, feeCents: line.feeCents }],
  });
  try {
    await withTx(ctx.pool, client => markSharePaid(client, share.id, { transactionId, paymentRef: saved.paymentRef, cents: line.tuitionCents }));
  } catch (err) {
    console.error(JSON.stringify({ event: 'split_share_not_marked', shareId: share.id, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
  }
}

/** The card went through for this share. Safe to repeat. */
export async function markSharePaid(client: Sql, shareId: string, paid: { transactionId: string | null; paymentRef: string | null; cents: number }): Promise<boolean> {
  const share = await lockShare(client, shareId);
  if (!share || share.status === 'waived') return false;
  const cents = Math.min(paid.cents, share.amountCents);
  const counted = !!paid.paymentRef && !!(await client.query(
    `select 1 from recurring_billing_items where id = $1 and settled_with @> $2::jsonb`,
    [share.itemId, JSON.stringify([{ source: 'ledger', ref: paid.paymentRef, share: share.id }])])).rowCount;
  if (share.status !== 'paid') {
    if (counted) return false;
    // A payment by hand can go back while the card has no answer yet. Then the card paid only the rest.
    const now = paid.paymentRef ? Math.min(share.amountCents, share.paidCents + cents) : share.amountCents;
    await client.query(
      `update recurring_billing_shares set status = case when $3 = amount_cents then 'paid' else 'declined' end, paid_cents = $3, gateway_transaction_id = coalesce($2, gateway_transaction_id),
              needs_staff = $3 < amount_cents, retry_on = null, reason = case when $3 < amount_cents then 'partial_payment' end, updated_at = now() where id = $1`,
      [share.id, paid.transactionId, now],
    );
  }
  if (paid.paymentRef) {
    // Never more on a share than the share is.
    const others = (await client.query(
      `select coalesce(sum((x->>'cents')::int), 0)::int as cents from recurring_billing_items i, jsonb_array_elements(i.settled_with) x where i.id = $1 and x->>'share' = $2 and x->>'ref' <> $3`,
      [share.itemId, share.id, paid.paymentRef])).rows[0];
    const room = Math.min(cents, share.amountCents - Number(others?.cents || 0));
    if (room > 0) await keepPart(client, share.itemId, { source: 'ledger', ref: paid.paymentRef, cents: room, share: share.id });
  }
  await settleParent(client, share.itemId);
  return share.status !== 'paid';
}

/**
 * Shares whose run stopped before an answer was saved: paid if the payment is there, otherwise
 * unclear. Then bills whose shares are all closed. Charges nobody.
 */
export async function closeStaleShares(pool: SqlPool, before: Date): Promise<number> {
  const rows = (await pool.query(
    `select x.id::text as id, p.payment_ref::text as payment_ref, p.gateway_trans_id, p.cents
       from recurring_billing_shares x
       left join lateral (select payment_ref, max(gateway_trans_id) as gateway_trans_id, sum(amount_cents)::int as cents from manual_payments
                           where claim_key = x.claim_key and entry_type = 'payment' and payment_ref is distinct from x.stopped_payment_ref
                             and not exists (select 1 from manual_payments r where r.refund_of = manual_payments.payment_ref and r.entry_type in ('return', 'chargeback'))
                           group by payment_ref limit 1) p on true
      where x.status in ('planned', 'unconfirmed') and (p.payment_ref is not null or (x.status = 'planned' and coalesce(x.attempted_at, x.updated_at) < $1))
     union all
     select x.id::text, p.payment_ref::text, null, sum(p.amount_cents)::int
       from recurring_billing_shares x join recurring_billing_items i on i.id = x.item_id
       join manual_payments p on p.claim_key = x.claim_key and p.entry_type = 'payment'
      where x.status = 'paid' and p.payment_ref is distinct from x.stopped_payment_ref
        and not i.settled_with @> jsonb_build_array(jsonb_build_object('ref', p.payment_ref::text, 'share', x.id::text))
        and not exists (select 1 from manual_payments r where r.refund_of = p.payment_ref and r.entry_type in ('return', 'chargeback'))
      group by x.id, p.payment_ref`,
    [before.toISOString()],
  )).rows;
  for (const row of rows) {
    await withTx(pool, async client => {
      if (row.payment_ref) {
        await markSharePaid(client, String(row.id), { transactionId: row.gateway_trans_id ?? null, paymentRef: String(row.payment_ref), cents: Number(row.cents) });
        return;
      }
      const share = await lockShare(client, String(row.id));
      if (share?.status !== 'planned') return;
      await client.query(
        `update recurring_billing_shares set status = 'unconfirmed', needs_staff = true, reason = 'The run stopped before an answer came back.', updated_at = now() where id = $1`, [share.id]);
      await settleParent(client, share.itemId);
    });
  }
  const closed = (await pool.query(
    `select i.id::text as id from recurring_billing_items i
      where i.status = 'split' and not exists (select 1 from recurring_billing_shares x where x.item_id = i.id and x.status not in ('paid', 'waived'))`,
  )).rows;
  for (const row of closed) {
    await withTx(pool, async client => {
      await client.query(`select 1 from recurring_billing_items where id = $1 for update`, [row.id]);
      await settleParent(client, String(row.id));
    });
  }
  return rows.length;
}

/** A payment that was approved and then stopped had paid this share, so it is owed again. The payment itself is left for a person. */
export async function reopenStoppedShare(client: Sql, transactionId: string): Promise<boolean> {
  const row = (await client.query(
    `select x.item_id::text as item_id, x.id::text as id, (select payment_ref::text from manual_payments p where p.claim_key = x.claim_key and p.entry_type = 'payment' limit 1) as ref
       from recurring_billing_shares x where x.gateway_transaction_id = $1 and x.status = 'paid'`, [transactionId])).rows[0];
  if (!row?.ref) return false;
  const opened = (await reopenShares(client, String(row.item_id), String(row.ref), Infinity)) > 0;
  // The payment is still in the ledger. Marked, it is not put back on the share.
  await client.query(`update recurring_billing_shares set stopped_payment_ref = $2::uuid where id = $1`, [row.id, row.ref]);
  return opened;
}

/** Why a share cannot be answered by hand now. Throws the words staff see. */
function assertOpen(share: ShareRow | null): asserts share is ShareRow {
  if (!share) throw new CrmError(404, 'not_found', 'That share was not found.');
  if (share.status === 'planned' || share.status === 'unconfirmed') {
    throw new CrmError(409, 'answer_first', 'First say whether the charge went through in Authorize.net.');
  }
  if (share.status === 'paid' || share.status === 'waived') throw new CrmError(409, 'already_closed', 'This share is already closed.');
}

async function putOnShare(client: Sql, share: ShareRow, part: { ref: string; cents: number }, by: string, note: string): Promise<void> {
  const paid = share.paidCents + part.cents;
  await client.query(
    `update recurring_billing_shares
        set paid_cents = $2, status = case when $2 = amount_cents then 'paid' else status end, needs_staff = needs_staff and $2 < amount_cents,
            retry_on = case when $2 = amount_cents then null else retry_on end, reason = case when $2 = amount_cents then null else reason end,
            resolved_by = $3, resolved_at = now(), resolution_note = $4, updated_at = now()
      where id = $1`,
    [share.id, paid, by.slice(0, 120), note.slice(0, 300) || null],
  );
  await keepPart(client, share.itemId, { source: 'ledger', ref: part.ref, cents: part.cents, share: share.id });
  await settleParent(client, share.itemId);
}

export type HandPayment = { method: 'cash' | 'check'; methodLabel: string; cents: number; paidOn: string; checkNumber: string | null; note: string; by: string; requestKey: string };

/** A payer paid their share, or some of it, by hand. The same request is saved once. */
export async function recordShareByHand(client: Sql, shareId: string, pay: HandPayment): Promise<{ paymentRef: string; leftCents: number; duplicate: boolean }> {
  const share = await lockShare(client, shareId);
  if (!share) throw new CrmError(404, 'not_found', 'That share was not found.');
  const claimKey = `split-hand:${share.id}:${pay.requestKey}`;
  const earlier = (await client.query(`select payment_ref::text as ref, amount_cents from manual_payments where claim_key = $1 and entry_type = 'payment'`, [claimKey])).rows[0];
  if (earlier) {
    if (Number(earlier.amount_cents) !== pay.cents) throw new CrmError(409, 'key_in_use', 'This payment was already recorded with a different amount. Load the page again.');
    return { paymentRef: String(earlier.ref), leftCents: share.amountCents - share.paidCents, duplicate: true };
  }
  assertOpen(share);
  const left = share.amountCents - share.paidCents;
  if (pay.cents > left) throw new CrmError(409, 'more_than_due', 'That is more than this payer owes on this bill.', { leftCents: left });
  const bill = (await client.query(
    `select s.plan_name, i.credit_cents, ms.family_id, (select mm.member_id from membership_members mm where mm.membership_id = i.membership_id order by mm.member_id limit 1) as member_id
       from recurring_billing_items i join imported_billing_schedules s on s.id = i.schedule_id left join memberships ms on ms.id = i.membership_id where i.id = $1`,
    [share.itemId],
  )).rows[0];
  const words = tuitionLine(share.locationId, String(bill.plan_name || ''), Number(bill.credit_cents) || 0);
  const paymentRef = crypto.randomUUID();
  await client.query(
    `insert into manual_payments (payment_ref, location_id, member_id, family_id, membership_id, paid_on, period_on, amount_cents, status, kind, description, method, method_label,
       check_number, note, source, recorded_by, claim_key, payer_guardian_id, billing_share_id)
     values ($1, $2, $3, $4, $5, $6::date, $7::date, $8, 'paid', $9, $10, $11, $12, $13, $14, 'split_hand', $15, $16, $17, $18)`,
    [paymentRef, share.locationId, bill.member_id, bill.family_id, share.membershipId, pay.paidOn, share.dueOn, pay.cents, words.category, words.description.slice(0, 200),
      pay.method, pay.methodLabel.slice(0, 80), pay.checkNumber, pay.note.slice(0, 300) || null, pay.by.slice(0, 120), claimKey, share.guardianId, share.id],
  );
  await putOnShare(client, share, { ref: paymentRef, cents: pay.cents }, pay.by, pay.note);
  return { paymentRef, leftCents: left - pay.cents, duplicate: false };
}

/** Put a tuition payment that is already saved on one payer's share. Answers how much of it was used. */
export async function placePayment(client: Sql, shareId: string, input: { paymentRef: string; by: string; /** Staff said the other payer paid this share too. */ forBoth?: boolean }): Promise<number> {
  const share = await lockShare(client, shareId);
  assertOpen(share);
  await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`refund:${input.paymentRef}`]);
  const row = (await client.query(
    `select max(p.payer_guardian_id::text) as payer, bool_and(p.family_id is not distinct from ms.family_id) as same_family,
            (sum(p.amount_cents) + coalesce((select sum(r.amount_cents) from manual_payments r where r.refund_of = $1::uuid and r.kind = any($3::text[])), 0))::int as cents,
            coalesce((select sum((x->>'cents')::int) from recurring_billing_items i, jsonb_array_elements(i.settled_with) x
                       where i.settled_with @> jsonb_build_array(jsonb_build_object('source', 'ledger', 'ref', $1::text)) and x->>'source' = 'ledger' and x->>'ref' = $1::text), 0)::int as used
       from manual_payments p left join memberships ms on ms.id = $2
      where p.payment_ref = $1::uuid and p.entry_type = 'payment' and p.status = 'paid' and p.kind = any($3::text[]) and p.source is distinct from 'recurring'`,
    [input.paymentRef, share.membershipId, TUITION_KINDS],
  )).rows[0];
  if (row?.cents == null || !row.same_family) throw new CrmError(404, 'payment_not_found', 'That payment was not found for this family.');
  const otherPaid = !!row.payer && row.payer !== share.guardianId;
  if (otherPaid && !input.forBoth) throw new CrmError(409, 'other_payer', 'That payment was made by the other payer.');
  const cents = Math.min(Number(row.cents) - Number(row.used), share.amountCents - share.paidCents);
  if (cents <= 0) throw new CrmError(409, 'payment_used', 'That payment was already used for other bills.');
  // It stays the payment of whoever made it: only that parent sees it.
  if (!otherPaid) await client.query(
    `update manual_payments set payer_guardian_id = $2, billing_share_id = coalesce(billing_share_id, $3) where payment_ref = $1 and entry_type = 'payment'`,
    [input.paymentRef, share.guardianId, share.id],
  );
  await putOnShare(client, share, { ref: input.paymentRef, cents }, input.by, '');
  return cents;
}

/** Shares of this student's open bills that the other payer still owes, where this payer's own share is paid. Oldest first. */
export async function otherOpenShares(db: Queryable, input: { familyId: string; memberId: string; guardianId: string }): Promise<Array<{ id: string; dueOn: string; leftCents: number }>> {
  return (await db.query(
    `select x.id::text as id, i.bill_date::text as due_on, x.amount_cents - x.paid_cents as left_cents
       from recurring_billing_shares x join recurring_billing_items i on i.id = x.item_id join memberships ms on ms.id = i.membership_id
       join recurring_billing_shares own on own.item_id = x.item_id and own.guardian_id = $3 and own.status = 'paid'
      where ms.family_id = $1 and i.status = 'split' and x.guardian_id <> $3 and x.status in ('due', 'declined', 'error') and x.amount_cents > x.paid_cents
        and exists (select 1 from membership_members mm where mm.membership_id = i.membership_id and mm.member_id = $2)
      order by i.bill_date, i.id`, [input.familyId, input.memberId, input.guardianId])).rows
    .map(row => ({ id: String(row.id), dueOn: String(row.due_on), leftCents: Number(row.left_cents) }));
}

/** Nobody owes the rest of this share. */
export async function waiveShare(client: Sql, shareId: string, input: { by: string; note: string }): Promise<void> {
  const share = await lockShare(client, shareId);
  assertOpen(share);
  await client.query(
    `update recurring_billing_shares set status = 'waived', needs_staff = false, retry_on = null, resolved_by = $2, resolved_at = now(), resolution_note = $3, updated_at = now() where id = $1`,
    [share.id, input.by.slice(0, 120), input.note.slice(0, 300)],
  );
  await settleParent(client, share.itemId);
}

/** Stop trying this share by itself. It is still owed. */
export async function stopShare(client: Sql, shareId: string): Promise<void> {
  const share = await lockShare(client, shareId);
  assertOpen(share);
  await client.query(`update recurring_billing_shares set mode = 'hand', needs_staff = true, retry_on = null, updated_at = now() where id = $1`, [share.id]);
  await settleParent(client, share.itemId);
}

/** Let the next run try a failed share again. False for one that cannot be: never tried, out of tries, or the bank took it back. */
export async function queueShare(client: Sql, shareId: string, on: string): Promise<boolean> {
  const share = await lockShare(client, shareId);
  assertOpen(share);
  if (share.status === 'due' || share.attempts >= 9 || BACK_AT_THE_DESK.has(share.reason || '')) return false;
  await client.query(
    `update recurring_billing_shares set mode = 'auto', needs_staff = false, retry_on = $2::date, updated_at = now() where id = $1`,
    [share.id, on],
  );
  await settleParent(client, share.itemId);
  return true;
}

/** Somebody looked an unclear share up and it did not go through. */
export async function shareNotCharged(client: Sql, shareId: string, on: string): Promise<boolean> {
  const share = await lockShare(client, shareId);
  if (!share || !['unconfirmed', 'planned', 'error'].includes(share.status)) return false;
  await client.query(
    `update recurring_billing_shares set status = 'declined', needs_staff = true, retry_on = null, reason = 'answered_not_charged', first_failed_on = coalesce(first_failed_on, $2::date),
            updated_at = now() where id = $1`,
    [share.id, on],
  );
  await settleParent(client, share.itemId);
  return true;
}

/**
 * Money went back that had paid shares of this bill. Only those shares are owed again, and a
 * person collects them. The other payer's share is not touched. A share whose card has no answer
 * yet keeps waiting for that answer. Answers what is owed again.
 */
export async function reopenShares(client: Sql, itemId: string, ref: string, cents: number, why: 'payment_returned' | 'payment_disputed' | 'payment_refunded' = 'payment_returned'): Promise<number> {
  const item = (await client.query(`select settled_with from recurring_billing_items where id = $1 for update`, [itemId])).rows[0];
  let left = cents;
  let owedAgain = 0;
  const parts: SharePart[] = [];
  const back = new Map<string, number>();
  for (const part of item.settled_with as SharePart[]) {
    const take = part.source === 'ledger' && part.ref === ref ? Math.min(left, Number(part.cents)) : 0;
    left -= take;
    owedAgain += take;
    if (take) back.set(part.share, (back.get(part.share) || 0) + take);
    if (part.cents > take) parts.push({ ...part, cents: Number(part.cents) - take });
  }
  if (!back.size) return 0;
  await client.query(
    `update recurring_billing_items i
        set status = 'split', settled_with = $2::jsonb, reason = null, resolved_by = null, resolved_at = null, updated_at = now(),
            live_claim = not exists (select 1 from recurring_billing_items o where o.membership_id = i.membership_id and o.bill_date = i.bill_date and o.live_claim and o.id <> i.id)
      where i.id = $1`,
    [itemId, JSON.stringify(parts)],
  );
  for (const [shareId, owed] of back) {
    await client.query(
      `update recurring_billing_shares set status = case when status in ('planned', 'unconfirmed') then status else 'declined' end, paid_cents = greatest(0, paid_cents - $2),
              needs_staff = needs_staff or status <> 'planned', retry_on = null, updated_at = now(),
              reason = case when status in ('planned', 'unconfirmed') then reason
                            when reason = 'payment_disputed' then reason
                            -- A card already paid this share once, and one share keeps one card payment.
                            when $3 = 'payment_refunded' and gateway_transaction_id is not null then 'payment_returned' else $3 end
        where id = $1 and status <> 'waived'`,
      [shareId, owed, why],
    );
  }
  await settleParent(client, itemId);
  return owedAgain;
}
