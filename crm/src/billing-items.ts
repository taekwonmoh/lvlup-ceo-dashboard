/**
 * What a person can do to one bill of the daily run: queue another try, or close it.
 * Saves only. Nothing here charges a card.
 */
import { owedAgainNow, type SettledPart } from './billing-plan.ts';
import { moveEmptyMonths } from './billing-schedule.ts';
import { saidNotTuitionSql } from './billing-gymdesk-check.ts';
import type { Queryable } from './payment-link.ts';
import { importedPaidSql, TUITION_KINDS, WENT_THROUGH } from './payments-ledger.ts';
import type { Sql } from './query.ts';
import { reopenShares } from './split-shares.ts';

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
 * the bill, only that much is owed again, and a later part is added to it.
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
  if (!row) return askForMore(db, transactionId, why, backCents);
  await db.query(
    `update billing_charge_ledger set status = 'failed', needs_staff = true, retry_on = null, failure_reason = $3, updated_at = now(),
            amount_cents = least(amount_cents, coalesce($4::int, amount_cents)), fee_cents = case when $4::int < amount_cents then 0 else fee_cents end
      where membership_id = $1 and period_on = $2::date and status = 'charged'`,
    [row.membership_id, row.bill_date, why, backCents],
  );
  return true;
}

/**
 * Money went back once more on a payment whose bill is already open again, or was closed since.
 * The new part is owed on top of what is still open. What the family paid at the desk after the
 * first part stays paid, and the bill is never more than the payment was. False when nothing
 * went back before this: then the whole bill was already asked for when the charge was stopped.
 * Unless the bill is open for the desk's part of it only. Then the card's part is added to that.
 */
async function askForMore(db: Sql, transactionId: string, why: BackReason, wentBack: number | null): Promise<boolean> {
  const bill = (await db.query(
    `select id::text as id, status, needs_staff, reason, amount_cents, settled_with from recurring_billing_items
      where gateway_transaction_id = $1 and status in ('declined', 'error', 'skipped', 'settled', 'waived') order by bill_date desc limit 1 for update`,
    [transactionId],
  )).rows[0];
  if (!bill) return false;
  const refs = (bill.settled_with as SettledPart[]).filter(part => part.source === 'ledger').map(part => part.ref);
  const paid = (await db.query(
    `select sum(p.amount_cents)::int as cents,
            (select coalesce(-sum(r.amount_cents), 0)::int from manual_payments r
              where r.refund_of = p.payment_ref and r.entry_type in ('return', 'chargeback') and r.status = 'paid' and r.kind = any($2::text[])) as back,
            array(select distinct o.payment_ref::text from manual_payments o where o.payment_ref::text = any($3::text[]) and o.recorded_at > min(p.recorded_at)) as later
       from manual_payments p
      where p.gateway_trans_id = $1 and p.entry_type = 'payment' and p.kind = any($2::text[]) group by p.payment_ref limit 1`,
    [transactionId, TUITION_KINDS, refs],
  )).rows[0];
  if (!paid) return false;
  const deskBack = (bill.settled_with as SettledPart[]).reduce((sum, part) => sum + Number(part.backCents || 0), 0);
  // Null is a charge that was stopped: all of it.
  const backCents = wentBack ?? Number(paid.cents);
  if (!deskBack && (wentBack === null || Number(paid.back) <= backCents)) return false;
  const since = (bill.settled_with as SettledPart[]).filter(part => part.source === 'ledger' && (paid.later as string[]).includes(part.ref)).reduce((sum, part) => sum + Number(part.cents), 0);
  const open = isOpen(bill) ? Number(bill.amount_cents) : 0;
  const owed = Math.min(open + backCents, Number(paid.cents) + deskBack - since);
  if (owed <= open) return false;
  await reopenAt(db, String(bill.id), owed, bill.reason === 'payment_disputed' ? 'payment_disputed' : why);
  return true;
}

/**
 * Money went back for a month, or its price changed since: save what it costs now, by the rule of the
 * billing plan (owedAgain there), so the lists and the family page say what the desk asks for.
 * A bill keeps the amount that went back while part of its money is here, because the price can
 * change once more.
 */
export async function saveOwedAgain(db: Sql, scheduleIds: string[]): Promise<void> {
  if (!scheduleIds.length) return;
  for (const bill of await owedAgainNow(db as unknown as Queryable, scheduleIds)) {
    // Nothing left to pay is closed by the next look at the desk's bills (desk-settle.ts).
    if (!(bill.owedCents > 0)) continue;
    if (bill.nothingHere) {
      await db.query(`update recurring_billing_items set amount_cents = $2, fee_cents = 0, total_cents = $2, credit_cents = $3, updated_at = now() where id = $1 and (amount_cents, credit_cents) <> ($2, $3)`,
        [bill.itemId, bill.owedCents, bill.creditCents]);
    }
    await db.query(`update billing_charge_ledger set amount_cents = $3, fee_cents = 0, updated_at = now() where membership_id = $1 and period_on = $2::date and status = 'failed' and amount_cents <> $3`,
      [bill.membershipId, bill.dueOn, bill.owedCents]);
  }
}

/** Still owed, whoever has to answer it. */
const isOpen = (bill: Record<string, any>) => bill.status === 'declined' || bill.status === 'error' || (bill.status === 'skipped' && bill.needs_staff === true);

/** This much of the bill is owed, and a person collects it. */
async function reopenAt(db: Sql, itemId: string, owedCents: number, why: BackReason, settledWith?: SettledPart[]): Promise<void> {
  const bill = (await db.query(
    `update recurring_billing_items
        set status = 'declined', needs_staff = true, retry_on = null, reason = $3, settled_with = coalesce($4::jsonb, settled_with),
            amount_cents = $2, fee_cents = 0, total_cents = $2, updated_at = now()
      where id = $1 returning membership_id, bill_date::text as bill_date`,
    [itemId, owedCents, why, settledWith ? JSON.stringify(settledWith) : null],
  )).rows[0];
  await db.query(
    `update billing_charge_ledger set status = 'failed', needs_staff = true, retry_on = null, failure_reason = $4,
            amount_cents = $3, fee_cents = 0, updated_at = now()
      where membership_id = $1 and period_on = $2::date and status in ('charged', 'settled', 'failed', 'waived')`,
    [bill.membership_id, bill.bill_date, owedCents, why],
  );
}

/**
 * A payment that settled bills was given back whole, or voided because it was rung up by mistake,
 * so what it paid is owed again and the desk can take it. It does not matter whether it was taken
 * from the profile or as an ordinary sale: before a month is closed both are the same too. Part of
 * a refund leaves the bill closed. Call it after the refund is saved. Answers how many are open again.
 */
export async function reopenRefundedBills(db: Sql, input: { paymentRef: string; kinds: string[] }): Promise<number> {
  const shared = await reopenRefundedShares(db, input);
  const rows = (await db.query(
    `update recurring_billing_items i
        set status = case when i.status in ('settled', 'charged') then 'skipped' else i.status end, needs_staff = true, retry_on = null, settled_with = k.parts,
            -- A card already paid this bill once, and one bill keeps one card payment. The register takes it.
            reason = case when i.reason in ('payment_disputed', 'payment_returned') then i.reason when i.gateway_transaction_id is not null then 'payment_returned' else 'payment_refunded' end,
            amount_cents = k.owed, fee_cents = 0, total_cents = k.owed, updated_at = now()
       from (select b.id, coalesce(jsonb_agg(case when x->>'ref' = $1::text
                                            then x || jsonb_build_object('cents', 0, 'backCents', coalesce((x->>'backCents')::int, 0) + (x->>'cents')::int) else x end)
                             filter (where x->>'ref' <> $1::text or b.status = 'charged' or x ? 'backCents'), '[]'::jsonb) as parts,
                    -- A card paid the rest of a charged bill, so only this part of it is owed.
                    -- The rest of a bill that is still open stays owed too.
                    case when b.status = 'charged' then sum((x->>'cents')::int) filter (where x->>'ref' = $1::text)
                         when b.status = 'settled'
                         then greatest(sum((x->>'cents')::int) filter (where x->>'ref' = $1::text), b.amount_cents - coalesce(sum((x->>'cents')::int) filter (where x->>'ref' <> $1::text), 0))
                         else b.amount_cents + sum((x->>'cents')::int) filter (where x->>'ref' = $1::text) end::int as owed,
                    sum((x->>'cents')::int) filter (where x->>'ref' = $1::text) as used
               from recurring_billing_items b, jsonb_array_elements(b.settled_with) x group by b.id) k
      where k.id = i.id and k.used > 0 and not exists (select 1 from recurring_billing_shares x where x.item_id = i.id) and (i.status in ('charged', 'settled', 'declined', 'error') or (i.status = 'skipped' and i.needs_staff))
        and i.settled_with @> jsonb_build_array(jsonb_build_object('source', 'ledger', 'ref', $1::text))
        and (select coalesce(sum(p.amount_cents), 0) from manual_payments p
              where (p.payment_ref = $1::uuid or p.refund_of = $1::uuid) and p.status = 'paid' and p.kind = any($2::text[])) <= 0
      returning i.id::text as id, i.membership_id, i.schedule_id::text as schedule_id, i.bill_date::text as bill_date, i.amount_cents, i.reason`,
    [input.paymentRef, input.kinds],
  )).rows;
  for (const row of rows) await db.query(
    `update billing_charge_ledger set status = 'failed', needs_staff = true, retry_on = null, failure_reason = $4, amount_cents = $3, fee_cents = 0, updated_at = now()
      where membership_id = $1 and period_on = $2::date and status in ('charged', 'settled', 'failed')`,
    [row.membership_id, row.bill_date, row.amount_cents, row.reason],
  );
  // Staff gave back the last of a month: nobody paid it, and no part of it was a favor (tiedOwed in the plan says the same).
  const whole = rows.map(row => String(row.id));
  const schedules = rows.map(row => String(row.schedule_id));
  const favors = whole.length ? (await owedAgainNow(db as unknown as Queryable, schedules)).filter(bill => bill.onlyFavor && whole.includes(bill.itemId)) : [];
  for (const bill of favors) await db.query(
    `update recurring_billing_items i set updated_at = now(),
            settled_with = (select jsonb_agg(x || jsonb_build_object('cents', 0, 'backCents', coalesce((x->>'backCents')::int, 0) + (x->>'cents')::int)) from jsonb_array_elements(i.settled_with) x)
      where i.id = $1`, [bill.itemId]);
  await saveOwedAgain(db, schedules);
  if (rows.length) await moveEmptyMonths(db, schedules, false);
  return rows.length + shared;
}

/** A bill two people share: only the share this payment was on is owed again, by the one who paid it. */
async function reopenRefundedShares(db: Sql, input: { paymentRef: string; kinds: string[] }): Promise<number> {
  const bills = (await db.query(
    `select i.id::text as id from recurring_billing_items i
      where i.settled_with @> jsonb_build_array(jsonb_build_object('source', 'ledger', 'ref', $1::text)) and i.status in ('split', 'settled', 'waived')
        and exists (select 1 from recurring_billing_shares x where x.item_id = i.id)
        and (select coalesce(sum(p.amount_cents), 0) from manual_payments p
              where (p.payment_ref = $1::uuid or p.refund_of = $1::uuid) and p.status = 'paid' and p.kind = any($2::text[])) <= 0
      order by i.id for update`,
    [input.paymentRef, input.kinds],
  )).rows;
  let opened = 0;
  for (const bill of bills) if (await reopenShares(db, String(bill.id), input.paymentRef, Infinity, 'payment_refunded') > 0) opened += 1;
  return opened;
}

/**
 * The same for bills a register, one-off, or plan payment had settled. Only what the payment
 * no longer covers is owed again: `backCents` is the tuition that went back, and a payment
 * can have paid several bills. A bill a card paid the rest of is one of them. Call it after the
 * money back is saved. Answers how many bills are open again.
 */
export async function reopenSettledBills(db: Sql, input: { paymentRef: string; kinds: string[]; backCents: number; why?: BackReason }): Promise<number> {
  const why = input.why || 'payment_returned';
  const part = JSON.stringify([{ source: 'ledger', ref: input.paymentRef }]);
  const bills = (await db.query(
    `select id::text as id, schedule_id::text as schedule_id, status, needs_staff, reason, amount_cents, settled_with,
            exists (select 1 from recurring_billing_shares x where x.item_id = recurring_billing_items.id) as shared from recurring_billing_items
      where settled_with @> $1::jsonb and status in ('charged', 'settled', 'waived', 'declined', 'error', 'skipped', 'split') order by bill_date desc, id for update`,
    [part],
  )).rows;
  if (!bills.length) return 0;
  const left = Number((await db.query(
    `select coalesce(sum(amount_cents), 0)::int as cents from manual_payments
      where (payment_ref = $1::uuid or refund_of = $1::uuid) and status = 'paid' and kind = any($2::text[])`,
    [input.paymentRef, input.kinds],
  )).rows[0].cents);
  const mine = (row: SettledPart) => row.source === 'ledger' && row.ref === input.paymentRef;
  const used = bills.reduce((sum, bill) => sum + (bill.settled_with as SettledPart[]).filter(mine).reduce((n, row) => n + Number(row.cents), 0), 0);
  let short = Math.min(used - Math.max(0, left), input.backCents);
  let opened = 0;
  // The newest month first: the payment paid the older ones before it.
  for (const bill of bills) {
    if (short <= 0) break;
    if (bill.shared) {
      const owedAgain = await reopenShares(db, String(bill.id), input.paymentRef, short, why);
      short -= owedAgain;
      if (owedAgain) opened += 1;
      continue;
    }
    let owed = 0;
    // Kept on the bill, so a later return of the card payment knows this part was owed already.
    const byCard = bill.status === 'charged' || (bill.settled_with as SettledPart[]).some(row => row.backCents);
    const parts = (bill.settled_with as SettledPart[]).map(row => {
      const take = mine(row) ? Math.min(Number(row.cents), short) : 0;
      short -= take;
      owed += take;
      return { ...row, cents: Number(row.cents) - take, ...(byCard && take ? { backCents: Number(row.backCents || 0) + take } : {}) };
    }).filter(row => row.cents > 0 || row.backCents);
    if (!owed) continue;
    // What another payment covered stays on the bill, so it is not used twice. What an earlier part left open is still owed too.
    await reopenAt(db, bill.id, owed + (isOpen(bill) ? Number(bill.amount_cents) : 0), bill.reason === 'payment_disputed' ? 'payment_disputed' : why, parts);
    opened += 1;
  }
  if (opened) {
    const schedules = bills.map(bill => String(bill.schedule_id));
    await saveOwedAgain(db, schedules);
    await moveEmptyMonths(db, schedules, false);
  }
  return opened;
}

/** What GymDesk calls a payment it has not finished with. */
const STILL_WAITS = `('pending', 'scheduled', 'upcoming', 'processing', 'held', 'on hold')`;
/** SQL: GymDesk's word for this payment is not one for paid, and not one for waiting. That is every other word, also one nobody here knows, like returned or charged back. */
const notCollected = (p: string) => `(not coalesce(${importedPaidSql(p)}, false) and lower(btrim(coalesce(${p}.status, ''))) not in ${WENT_THROUGH} and lower(btrim(coalesce(${p}.status, ''))) not in ${STILL_WAITS})`;

/**
 * Bills closed because GymDesk collected them, or because a person said so, whose payment GymDesk does
 * not call paid any more, or never did: it was declined, returned, given back, or has a word nobody here
 * knows. The month is owed again, and a person decides: nothing is charged by itself.
 * A word the person already saw on that payment opens nothing. So is one whose payment a person said was
 * for something else: nobody paid that month. `ref`: only the bills of that payment, right after a person
 * said so. Then it is every one of them, however old, also from before billing started here. Nobody calls
 * those owed until a person has looked. Answers which are open again.
 */
export async function reopenGivenUp(db: Sql, on: string, ref: string | null = null): Promise<Array<{ scheduleId: string; dueOn: string; memberNames: string }>> {
  // One statement, so the bill and its ledger row change together.
  return (await db.query(
    `with opened as (
     update recurring_billing_items i
        set status = 'skipped', needs_staff = true, live_claim = false, retry_on = null, reason = k.why, settled_with = k.parts,
            amount_cents = k.owed, fee_cents = 0, total_cents = k.owed, updated_at = now()
       from (select b.id, coalesce(jsonb_agg(y.x) filter (where not y.gone), '[]'::jsonb) as parts,
                    case when count(*) filter (where not y.gone) = 0 then b.amount_cents else least(b.amount_cents, sum((y.x->>'cents')::int) filter (where y.gone)) end::int as owed,
                    case when not bool_or(y.other) then 'gymdesk_gave_up' when b.bill_date < min(a.billing_start_on) then 'before_start' else 'older_period' end as why
               from recurring_billing_items b
               join merchant_routes mr on mr.location_id = b.location_id join merchant_accounts a on a.location_id = mr.merchant_location_id
               cross join lateral (
                 select x, o.other, o.other or (x->>'source' = 'gymdesk' and exists (select 1 from imported_payments p where p.gymdesk_ref = x->>'ref'
                                                                  and ${notCollected('p')} and lower(btrim(coalesce(p.status, ''))) is distinct from x->>'status')) as gone
                   from jsonb_array_elements(b.settled_with) x
                   cross join lateral (select x->>'source' = 'gymdesk' and exists (select 1 from imported_payments p where p.gymdesk_ref = x->>'ref' and ${saidNotTuitionSql('p')}) as other) o) y
              where b.status = 'settled' and b.settled_with @> $2::jsonb and ($3::boolean or (b.bill_date >= a.billing_start_on and b.bill_date >= $1::date - 90))
                -- Two payers paid their own shares of it here. GymDesk's payment is not what closed it.
                and not exists (select 1 from recurring_billing_shares s where s.item_id = b.id)
              group by b.id
             -- A payment that only doubled one the bill already had is not missed.
             having bool_or(y.gone) and coalesce(sum((y.x->>'cents')::int) filter (where not y.gone), 0) < b.amount_cents) k
      where k.id = i.id and i.status = 'settled'
      returning i.schedule_id, i.membership_id, i.bill_date, i.amount_cents, i.reason),
     ledger as (
     update billing_charge_ledger l set status = 'failed', needs_staff = true, retry_on = null, failure_reason = o.reason, amount_cents = o.amount_cents, fee_cents = 0, updated_at = now()
       from opened o where l.membership_id = o.membership_id and l.period_on = o.bill_date and l.status = 'settled' and o.reason <> 'before_start'),
     gone as (
     delete from billing_charge_ledger l using opened o where l.membership_id = o.membership_id and l.period_on = o.bill_date and l.status = 'settled' and o.reason = 'before_start')
     select o.schedule_id::text as schedule_id, o.bill_date::text as due_on,
            (select string_agg(btrim(concat_ws(' ', m.first_name, m.last_name)), ', ' order by m.first_name, m.id)
               from membership_members mm join members m on m.id = mm.member_id where mm.membership_id = o.membership_id) as names
       from opened o order by o.bill_date, names`,
    [on, JSON.stringify([{ source: 'gymdesk', ...(ref ? { ref } : {}) }]), ref !== null],
  )).rows.map(row => ({ scheduleId: String(row.schedule_id), dueOn: String(row.due_on), memberNames: String(row.names || '') }));
}
