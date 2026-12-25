/**
 * What a person can do to one bill of the daily run: queue another try, or close it.
 * Saves only. Nothing here charges a card.
 */
import type { Sql } from './query.ts';

/**
 * Let the next run try a declined bill again. False when the bill is not one that can be
 * tried. A returned bank draft is not: it was recorded as a payment, so it is collected at
 * the register instead.
 */
export async function queueRetry(db: Sql, itemId: string, on: string): Promise<boolean> {
  const row = (await db.query(
    `update recurring_billing_items set needs_staff = false, retry_on = $2::date, updated_at = now()
      where id = $1 and status in ('declined', 'error') and attempt_count < 9 and reason is distinct from 'payment_returned'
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
 */
export async function closeBill(db: Sql, input: { itemId: string; status: 'settled' | 'waived'; by: string; note: string }): Promise<boolean> {
  const row = (await db.query(
    `update recurring_billing_items
        set status = $2, live_claim = false, needs_staff = false, retry_on = null, resolved_by = $3, resolved_at = now(), resolution_note = $4, updated_at = now()
      where id = $1 and (status in ('declined', 'error') or (status = 'skipped' and needs_staff))
      returning membership_id, location_id, bill_date::text as bill_date, total_cents`,
    [input.itemId, input.status, input.by, input.note.slice(0, 300)],
  )).rows[0];
  if (!row) return false;
  await db.query(
    `update billing_charge_ledger set status = $3, needs_staff = false, retry_on = null, updated_at = now()
      where membership_id = $1 and period_on = $2::date and status in ('failed', 'pending')`,
    [row.membership_id, row.bill_date, input.status],
  );
  return true;
}
