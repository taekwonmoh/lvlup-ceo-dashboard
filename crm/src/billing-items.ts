/**
 * What a person can do to one bill of the daily run: queue another try, or close it.
 * Saves only. Nothing here charges a card.
 */
import type { SettledPart } from './billing-plan.ts';
import type { Sql } from './query.ts';

/**
 * Let the next run try a declined bill again. False when the bill is not one that can be
 * tried. A returned bank draft is not: it was recorded as a payment, so it is collected at
 * the register instead.
 */
export async function queueRetry(db: Sql, itemId: string, on: string): Promise<boolean> {
  const row = (await db.query(
    `update recurring_billing_items set needs_staff = false, retry_on = $2::date, updated_at = now()
      where id = $1 and status in ('declined', 'error') and attempt_count < 9 and coalesce(reason, '') not in ('payment_returned', 'payment_disputed')
      returning membership_id, bill_date::text as bill_date`,
    [itemId, on],
  )).rows[0];
  if (!row) return false;
  await db.query(
    `update billing_charge_ledger set needs_staff = false, retry_on = $3::date, updated_at = now() where membership_id = $1 and period_on = $2::date and status = 'failed'`,
    [row.membership_id, row.bill_date, on],
  );
  return true;
}

/** Stop trying a bill by itself. It is still owed. */
export async function stopRetry(db: Sql, itemId: string): Promise<void> {
  await db.query(`update recurring_billing_items set needs_staff = true, retry_on = null, updated_at = now() where id = $1 and status in ('declined', 'error')`, [itemId]);
}

/**
 * Close a bill nobody will charge: paid another way, or not owed. False when it is
 * already charged or closed, or nobody has checked yet whether an unclear charge went through.
 * `settledWith` is the payment that covered it, so the same payment is not used again.
 */
export async function closeBill(db: Sql, input: { itemId: string; status: 'settled' | 'waived'; by: string; note: string; settledWith?: SettledPart[] }): Promise<boolean> {
  const row = (await db.query(
    `update recurring_billing_items
        set status = $2, live_claim = false, needs_staff = false, retry_on = null, resolved_by = $3, resolved_at = now(), resolution_note = $4,
            settled_with = settled_with || $5::jsonb, updated_at = now()
      where id = $1 and (status in ('declined', 'error') or (status = 'skipped' and needs_staff))
      returning membership_id, location_id, bill_date::text as bill_date, total_cents`,
    [input.itemId, input.status, input.by, input.note.slice(0, 300), JSON.stringify(input.settledWith || [])],
  )).rows[0];
  if (!row) return false;
  await db.query(
    `update billing_charge_ledger set status = $3, needs_staff = false, retry_on = null, updated_at = now()
      where membership_id = $1 and period_on = $2::date and status in ('failed', 'pending')`,
    [row.membership_id, row.bill_date, input.status],
  );
  return true;
}

/** Somebody looked an unclear charge up, or Authorize.net said later. The payment itself is saved separately. */
export async function answerBill(db: Sql, input: { itemId: string; transactionId: string | null; on: string }): Promise<boolean> {
  const went = input.transactionId != null;
  const row = (await db.query(
    `update recurring_billing_items
        set status = $2, needs_staff = $3, retry_on = null, reason = $4, gateway_transaction_id = coalesce($5, gateway_transaction_id),
            first_failed_on = case when $3 then coalesce(first_failed_on, $6::date) else first_failed_on end, updated_at = now()
      where id = $1 and status in ('unconfirmed', 'planned', 'error')
      returning membership_id, bill_date::text as bill_date`,
    [input.itemId, went ? 'charged' : 'declined', !went, went ? null : 'answered_not_charged', input.transactionId, input.on],
  )).rows[0];
  if (!row) return false;
  await db.query(
    `update billing_charge_ledger set status = $3, needs_staff = $4, retry_on = null, failure_reason = $5, gateway_trans_id = coalesce($6, gateway_trans_id), updated_at = now()
      where membership_id = $1 and period_on = $2::date and status in ('pending', 'failed')`,
    [row.membership_id, row.bill_date, went ? 'charged' : 'failed', !went, went ? null : 'answered_not_charged', input.transactionId],
  );
  return true;
}

/**
 * The bank took the money back for a bill the daily run charged, so the month is still
 * owed. A person collects it: another try by itself could cost the family another bank fee.
 * A disputed card payment says so, because collecting it again before the bank decides can
 * take the money twice. `backCents` is the tuition that went back. When that is less than
 * the bill, only that much is owed again.
 */
export type BackReason = 'payment_returned' | 'payment_disputed';
export async function reopenReturnedBill(db: Sql, transactionId: string, why: BackReason = 'payment_returned', backCents: number | null = null): Promise<boolean> {
  if (backCents !== null && backCents <= 0) return false;
  const row = (await db.query(
    `update recurring_billing_items set status = 'declined', needs_staff = true, retry_on = null, reason = $2, updated_at = now(),
            amount_cents = least(amount_cents, coalesce($3::int, amount_cents)),
            fee_cents = case when $3::int < amount_cents then 0 else fee_cents end,
            total_cents = case when $3::int < amount_cents then $3::int else total_cents end
      where gateway_transaction_id = $1 and status = 'charged' returning membership_id, bill_date::text as bill_date`,
    [transactionId, why, backCents],
  )).rows[0];
  if (!row) return false;
  await db.query(
    `update billing_charge_ledger set status = 'failed', needs_staff = true, retry_on = null, failure_reason = $3, updated_at = now(),
            amount_cents = least(amount_cents, coalesce($4::int, amount_cents)), fee_cents = case when $4::int < amount_cents then 0 else fee_cents end
      where membership_id = $1 and period_on = $2::date and status = 'charged'`,
    [row.membership_id, row.bill_date, why, backCents],
  );
  return true;
}

/**
 * A register payment for one bill was given back whole, or voided because it was rung up by
 * mistake, so that month is owed again and the desk can take it. Part of a refund, or a payment
 * that was not taken for one bill, leaves it closed. Call it after the refund is saved.
 */
export async function reopenRefundedBill(db: Sql, input: { paymentRef: string; membershipId: string; periodOn: string; kinds: string[] }): Promise<boolean> {
  const row = (await db.query(
    `update recurring_billing_items i
        set status = 'skipped', live_claim = false, needs_staff = true, retry_on = null, reason = 'payment_refunded', settled_with = k.parts,
            amount_cents = greatest(0, i.amount_cents - k.cents), fee_cents = 0, total_cents = greatest(0, i.amount_cents - k.cents), updated_at = now()
       from (select b.id, coalesce(jsonb_agg(x) filter (where x->>'ref' <> $1::text), '[]'::jsonb) as parts, coalesce(sum((x->>'cents')::int) filter (where x->>'ref' <> $1::text), 0)::int as cents
               from recurring_billing_items b, jsonb_array_elements(b.settled_with) x group by b.id) k
      where k.id = i.id and i.membership_id = $2::uuid and i.bill_date = $3::date and i.status = 'settled'
        and i.settled_with @> jsonb_build_array(jsonb_build_object('source', 'ledger', 'ref', $1::text))
        and (select coalesce(sum(p.amount_cents), 0) from manual_payments p
              where (p.payment_ref = $1::uuid or p.refund_of = $1::uuid) and p.status = 'paid' and p.kind = any($4::text[])) <= 0
      returning i.amount_cents`,
    [input.paymentRef, input.membershipId, input.periodOn, input.kinds],
  )).rows[0];
  if (!row) return false;
  await db.query(
    `update billing_charge_ledger set status = 'failed', needs_staff = true, retry_on = null, failure_reason = 'payment_refunded', amount_cents = $3, fee_cents = 0, updated_at = now()
      where membership_id = $1 and period_on = $2::date and status = 'settled'`,
    [input.membershipId, input.periodOn, row.amount_cents],
  );
  return true;
}

/**
 * The same for bills a register, one-off, or plan payment had settled. Only what the payment
 * no longer covers is owed again: `backCents` is the tuition that went back, and a payment
 * can have paid several bills. Call it after the money back is saved. Answers how many
 * bills are open again.
 */
export async function reopenSettledBills(db: Sql, input: { paymentRef: string; kinds: string[]; backCents: number; why?: BackReason }): Promise<number> {
  const why = input.why || 'payment_returned';
  const part = JSON.stringify([{ source: 'ledger', ref: input.paymentRef }]);
  const bills = (await db.query(
    `select id::text as id, membership_id, bill_date::text as bill_date, settled_with from recurring_billing_items
      where settled_with @> $1::jsonb and status = 'settled' order by bill_date desc, id for update`,
    [part],
  )).rows;
  if (!bills.length) return 0;
  const left = Number((await db.query(
    `select coalesce(sum(amount_cents), 0)::int as cents from manual_payments
      where (payment_ref = $1::uuid or refund_of = $1::uuid) and status = 'paid' and kind = any($2::text[])`,
    [input.paymentRef, input.kinds],
  )).rows[0].cents);
  type Part = { source: string; ref: string; cents: number };
  const mine = (row: Part) => row.source === 'ledger' && row.ref === input.paymentRef;
  const used = bills.reduce((sum, bill) => sum + (bill.settled_with as Part[]).filter(mine).reduce((n, row) => n + Number(row.cents), 0), 0);
  let short = Math.min(used - Math.max(0, left), input.backCents);
  let opened = 0;
  // The newest month first: the payment paid the older ones before it.
  for (const bill of bills) {
    if (short <= 0) break;
    let owed = 0;
    const parts = (bill.settled_with as Part[]).map(row => {
      const take = mine(row) ? Math.min(Number(row.cents), short) : 0;
      short -= take;
      owed += take;
      return { ...row, cents: Number(row.cents) - take };
    }).filter(row => row.cents > 0);
    if (!owed) continue;
    // What another payment covered stays on the bill, so it is not used twice.
    await db.query(
      `update recurring_billing_items
          set status = 'declined', live_claim = false, needs_staff = true, retry_on = null, reason = $4, settled_with = $2::jsonb,
              amount_cents = $3, fee_cents = 0, total_cents = $3, updated_at = now()
        where id = $1`,
      [bill.id, JSON.stringify(parts), owed, why],
    );
    await db.query(
      `update billing_charge_ledger set status = 'failed', needs_staff = true, retry_on = null, failure_reason = $4,
              amount_cents = $3, fee_cents = 0, updated_at = now()
        where membership_id = $1 and period_on = $2::date and status = 'settled'`,
      [bill.membership_id, bill.bill_date, owed, why],
    );
    opened += 1;
  }
  return opened;
}
