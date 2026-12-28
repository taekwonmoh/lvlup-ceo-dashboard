/**
 * The daily check for money that went back after it was paid: bank payments the bank
 * returned, card disputes, and refunds someone made in Authorize.net.
 *
 * Authorize.net sends no notice for a return or a dispute, so each school's settled batches
 * are read once a day. What went back is saved in the payments ledger as its own negative
 * entry, once, and a staff note says so. Nothing is charged again: a person decides what
 * happens next. The family hears about it only when the bank sent back automatic tuition the
 * CRM took. A dispute, or a payment GymDesk took, is never written about.
 *
 * Off until an owner turns on "Check for returned payments". Each Authorize.net account
 * also needs the Transaction Details API turned on by its administrator.
 */
import { fetchBatchTransactions, fetchSettledBatches, fetchTransactionDetails, type ReportEnv, type TransactionDetails } from './authnet-reports.ts';
import { merchantCredentials, type SubmitChargeDeps } from './authorize.ts';
import { MERCHANT_ACCOUNTS, MERCHANT_ROUTES } from './billing.ts';
import { loadBillingConfig, recurringInvoiceNumber, shareInvoiceNumber } from './billing-plan.ts';
import { asDay, chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { borrowedFrom, lookIn } from './goninja-card.ts';
import { DENIED_REFUND, loadPaidPayment, lockPayment, refundSaved, saveOutsideMoneyBack, takeFoundRefund, UNCLEAR_REFUND, type PaidPayment, type RefundClaim } from './money-back.ts';
import type { Queryable } from './payment-link.ts';
import { followUpDepsFromEnv, type FollowUpDeps, type FollowUpEnv } from './payment-followup.ts';
import { addPaymentTask } from './payment-tasks.ts';
import { withTx, type SqlPool } from './query.ts';
import { loadPaymentControls } from './refund-access.ts';
import { sendDeclineNotice } from './tuition-notices.ts';

const DAY_MS = 86_400_000;
/** The first check looks back this far. */
const FIRST_DAYS = 14;
/** Later checks read a few days again, because a batch can show up late. */
const OVERLAP_DAYS = 3;
/** Authorize.net gives at most 31 days in one request. */
const MOST_DAYS = 30;

export type SchoolReturns = {
  merchantLocationId: string;
  /** New bank returns and disputes, whether or not the CRM took the payment. */
  returned: number;
  /** New refunds that were made in Authorize.net, or whose answer had been lost. */
  refunds: number;
  problem: string | null;
};

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

type Back = { id: string; kind: 'return' | 'chargeback' | 'reversal'; originalId: string | null; amountCents: number | null; reason: string; /** The day the money went back. */ on: string };

/** The payment, when only GymDesk has it. */
async function gymdeskPayment(db: Queryable, transactionId: string) {
  const row = (await db.query(
    `select location_id, member_id, coalesce(total_cents, amount_cents) as cents from imported_payments where gateway_txn_ref = $1 limit 1`, [transactionId])).rows[0];
  return row ? { locationId: String(row.location_id), memberId: row.member_id == null ? null : String(row.member_id) } : null;
}

/** Save one return or dispute and its note together. Not new when an earlier check did. */
async function saveReturn(pool: SqlPool, account: string, back: Back): Promise<boolean> {
  // A return can be listed twice, as its own transaction and on the payment. Both are one return.
  const id = back.kind === 'return' ? back.originalId || back.id : back.id;
  return withTx(pool, async client => {
    const paid: PaidPayment | null = back.originalId ? await loadPaidPayment(client, { transactionId: back.originalId }) : null;
    const gymdesk = !paid && back.originalId ? await gymdeskPayment(client, back.originalId) : null;
    const amount = back.amountCents ?? paid?.totalCents ?? 0;
    let saved = 0;
    if (paid && back.kind !== 'reversal') {
      saved = await saveOutsideMoneyBack(client, paid, {
        claimKey: `${back.kind}:${id}`, type: back.kind, transactionId: back.id, on: back.on, amountCents: back.amountCents,
        reason: back.kind === 'chargeback' ? `Card dispute. ${back.reason}`.trim() : `Returned by the bank. ${back.reason}`.trim(),
      });
    }
    const title = back.kind === 'reversal' ? 'A card dispute was decided for the school'
      : back.kind === 'chargeback' ? 'A cardholder disputed a payment' : 'A bank payment was returned';
    const where = paid
      ? back.kind === 'reversal' ? 'The money should come back to the school. The payment history still shows the dispute.'
        : saved >= amount ? 'The payment history now shows the money going back. It has not been charged again.'
          : saved ? `Only ${dollars(saved)} of it was still counted as paid, so that is what the payment history shows. Part of this payment was already given back, so the school may have paid that part twice.`
            : 'This payment was already given back in the CRM, so the school may have paid it twice. Look it up in Authorize.net.'
      : gymdesk ? 'GymDesk took this payment, so the CRM payment history was not changed.' : 'The CRM does not have this payment. Look it up in Authorize.net.';
    // Only a returned tuition payment of the daily run emails the family (tellReturned). For any other one, somebody has to.
    const call = back.kind === 'return' && paid && paid.source !== 'recurring' && saved ? ' The family was not emailed about this, so please call them.' : '';
    return addPaymentTask(client, {
      key: `${back.kind}:${account}:${id}`,
      locationId: paid?.locationId ?? gymdesk?.locationId ?? Object.entries(MERCHANT_ROUTES).find(([, id]) => id === account)![0],
      memberId: paid?.memberId ?? gymdesk?.memberId ?? null,
      paymentRef: paid?.paymentRef ?? null,
      invoiceNumber: paid?.invoiceNumber ?? null,
      title,
      body: `${dollars(amount)}, transaction ${back.originalId || back.id}. ${back.reason ? `Reason given: ${back.reason.replace(/\.+$/, '')}. ` : ''}${where}${paid && lookIn(paid.locationId, account) ? ` ${lookIn(paid.locationId, account)}` : ''}${call}`,
    });
  });
}

/**
 * Tell the families whose automatic tuition the bank sent back. Read from the ledger, so a check that
 * stopped before it told somebody does it the next time. Staff got their own note with the return.
 */
async function tellReturned(pool: SqlPool, followUp: FollowUpDeps): Promise<void> {
  const rows = (await pool.query(
    `select r.payment_ref::text as ref, r.refund_of::text as paid_ref, min(r.paid_on) as returned_on, abs(sum(r.total_cents))::int as cents, min(p.claim_key) as claim_key, min(p.paid_on) as paid_on
       from manual_payments r join manual_payments p on p.payment_ref = r.refund_of and p.entry_type = 'payment' and p.line_no = 1
      where r.entry_type = 'return' and r.source = 'recurring' and r.receipt_status is null and r.recorded_at > now() - interval '14 days'
      group by r.payment_ref, r.refund_of order by min(r.recorded_at) limit 200`)).rows;
  if (!rows.length) return;
  const { declineNotices } = await loadBillingConfig(pool);
  for (const row of rows) {
    const paid = await loadPaidPayment(pool as unknown as Queryable, { paymentRef: String(row.paid_ref) });
    const [kind, scheduleId, billDate, slot] = String(row.claim_key || '').split(':');
    let status = 'off';
    if (declineNotices && paid && kind === 'recurring' && billDate) {
      status = await sendDeclineNotice(pool, followUp, {
        locationId: paid.locationId, familyId: paid.familyId, memberId: paid.memberId, membershipId: null,
        // One of two payers: their own share, and only they are told.
        payerGuardianId: paid.payerGuardianId, invoiceNumber: slot === '1' || slot === '2' ? shareInvoiceNumber(scheduleId, billDate, Number(slot) as 1 | 2) : recurringInvoiceNumber(scheduleId, billDate), amountCents: Number(row.cents), on: asDay(row.paid_on)!,
        method: { type: paid.method, brand: paid.brand, last4: paid.last4, savedAt: borrowedFrom(paid.locationId, paid.merchantLocationId) }, attempt: 1, retryOn: null, returnedOn: asDay(row.returned_on),
      });
    }
    if (status === 'sending') continue;
    await pool.query(`update manual_payments set receipt_status = $2 where payment_ref = $1 and entry_type = 'return'`,
      [row.ref, ({ disabled: 'off', skipped: 'not_sent', failed: 'not_sent', unclear: 'not_sent' } as Record<string, string>)[status] || status]);
  }
}

/**
 * A settled refund the ledger does not have: ours with a lost answer, ours that staff said was
 * not sent, ours that was approved but not saved, or one made in Authorize.net.
 */
async function saveRefund(pool: SqlPool, details: TransactionDetails, on: string): Promise<boolean> {
  return withTx(pool, async client => {
    const ours = (await client.query(
      `select c.idempotency_key, c.kind, c.invoice_number, c.detail,
              case when c.gateway_trans_id = $1 and not (${DENIED_REFUND}) then to_char(c.updated_at at time zone 'America/Chicago', 'YYYY-MM-DD') end as approved_on
         from billing_gateway_claims c
        where c.kind = 'refund' and c.detail ? 'refundOf'
          and (c.gateway_trans_id = $1 or (((${UNCLEAR_REFUND}) or (${DENIED_REFUND})) and c.invoice_number = $2 and c.amount_cents = $3))`,
      [details.transactionId, details.invoiceNumber, details.amountCents])).rows;
    if (ours.length === 1) {
      return takeFoundRefund(client, ours[0] as unknown as RefundClaim, { transactionId: details.transactionId, on: String(ours[0].approved_on || on) });
    }
    const paid = details.refTransId ? await loadPaidPayment(client, { transactionId: details.refTransId }) : null;
    if (!paid) return false;
    // A notice may have saved it since the check looked.
    await lockPayment(client, paid.paymentRef);
    if (await refundSaved(client, details.transactionId)) return false;
    const saved = await saveOutsideMoneyBack(client, paid, {
      claimKey: `outside-refund:${details.transactionId}`, type: 'refund', transactionId: details.transactionId, on,
      amountCents: details.amountCents, reason: 'Refunded in Authorize.net',
    });
    return saved > 0;
  });
}

async function checkAccount(pool: SqlPool, env: ReportEnv, account: string, now: Date, deps: SubmitChargeDeps): Promise<Omit<SchoolReturns, 'problem' | 'merchantLocationId'>> {
  const last = (await pool.query(`select checked_through from payment_return_checks where merchant_location_id = $1`, [account])).rows[0]?.checked_through;
  const start = last ? new Date(last as string).getTime() - OVERLAP_DAYS * DAY_MS : now.getTime() - FIRST_DAYS * DAY_MS;
  const from = new Date(Math.max(start, now.getTime() - MOST_DAYS * DAY_MS));
  const read = (transactionId: string) => fetchTransactionDetails(env, { merchantLocationId: account, transactionId }, deps);
  const today = chicagoToday(now);
  let returned = 0;
  let refunds = 0;
  for (const batch of await fetchSettledBatches(env, { merchantLocationId: account, from, to: now }, deps)) {
    const settledOn = chicagoToday(batch.settledAt ? new Date(batch.settledAt) : now);
    for (const txn of await fetchBatchTransactions(env, { merchantLocationId: account, batchId: batch.batchId }, deps)) {
      if (txn.status === 'refundSettledSuccessfully') {
        const known = await pool.query(`select 1 from manual_payments where gateway_trans_id = $1 and entry_type <> 'payment' limit 1`, [txn.transactionId]);
        if (!known.rowCount && await saveRefund(pool, await read(txn.transactionId), settledOn)) refunds += 1;
        continue;
      }
      const kind = txn.status === 'returnedItem' ? 'return' : txn.status === 'chargeback' ? 'chargeback' : txn.status === 'chargebackReversal' ? 'reversal' : null;
      if (!kind && !txn.hasReturnedItems) continue;
      const details = await read(txn.transactionId);
      const item = details.returnedItems[0];
      const found: Back[] = kind
        // Some returns are listed as the payment itself, with no other transaction named.
        ? [{
          id: txn.transactionId, kind, originalId: details.refTransId || txn.transactionId, amountCents: details.amountCents, reason: item?.reason || '',
          // Then the batch is the payment's own, and says only when the family paid.
          on: item?.on || (details.refTransId ? settledOn : today),
        }]
        : details.returnedItems.map(item => ({
          id: item.id, kind: 'return' as const, originalId: txn.transactionId, amountCents: details.amountCents, reason: item.reason, on: item.on || today,
        }));
      for (const back of found) {
        if (await saveReturn(pool, account, back)) returned += 1;
      }
    }
  }
  return { returned, refunds };
}

/** The daily job calls this. Does nothing while the switch is off. One school's problem does not stop the others. */
export async function checkReturnsForSchools(
  pool: SqlPool, env: ReportEnv & FollowUpEnv, options: { now?: Date; deps?: SubmitChargeDeps; followUp?: FollowUpDeps } = {},
): Promise<{ on: boolean; schools: SchoolReturns[] }> {
  if (!(await loadPaymentControls(pool)).checkReturns) return { on: false, schools: [] };
  const now = options.now || new Date();
  const schools: SchoolReturns[] = [];
  const logins = new Set<string>();
  for (const account of MERCHANT_ACCOUNTS) {
    const { apiLoginId } = merchantCredentials(env, account);
    // Two schools on one login share the same batches.
    if (!apiLoginId || logins.has(apiLoginId)) continue;
    logins.add(apiLoginId);
    let result = { returned: 0, refunds: 0 };
    let problem: string | null = null;
    try {
      result = await checkAccount(pool, env, account, now, options.deps || {});
    } catch (err) {
      problem = (err instanceof CrmError ? err.message : 'The check stopped before it finished.').slice(0, 300);
      console.error(JSON.stringify({ event: 'returns_check_failed', account, code: err instanceof CrmError ? err.code : 'error', message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    }
    await pool.query(
      `insert into payment_return_checks (merchant_location_id, checked_through, last_run_at, problem) values ($1, $2, now(), $3)
       on conflict (merchant_location_id) do update set checked_through = coalesce(excluded.checked_through, payment_return_checks.checked_through),
         last_run_at = excluded.last_run_at, problem = excluded.problem`,
      [account, problem ? null : now, problem],
    );
    schools.push({ merchantLocationId: account, ...result, problem });
  }
  // The returns are saved, so nothing here undoes them.
  await tellReturned(pool, { ...(options.followUp || followUpDepsFromEnv(env, pool)), ...(options.now ? { clock: () => now } : {}) }).catch(err =>
    console.error(JSON.stringify({ event: 'return_notice_failed', message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' })));
  return { on: true, schools };
}
