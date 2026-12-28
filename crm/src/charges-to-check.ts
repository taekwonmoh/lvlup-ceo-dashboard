/**
 * Card charges and refunds with no clear answer, for staff to look up in Authorize.net.
 *
 * GET  /v1/billing/charges-to-check
 * POST /v1/billing/charges-to-check/:key  { outcome: 'charged', transactionId } or { outcome: 'not_charged' },
 *      and for an old approved charge { outcome: 'add' } or { outcome: 'leave_out' }
 *
 * The connection dropped, or the Worker stopped, after the card was sent. The money may
 * have moved, so the CRM neither tries again nor calls it paid until a person has looked.
 *
 * Also lists approved charges from before the ledger. The CRM never saved what they were
 * for, and some were tests or were later voided or refunded in Authorize.net, so a person
 * decides which ones belong in the payment history.
 *
 * This only records what they found, and who said so. Nothing here charges or refunds a card.
 * For a refund or a canceled charge, Authorize.net is asked first, and an answer it disagrees
 * with, or cannot check, is not saved. "It did not" for a refund with no transaction id is
 * checked by searching for its invoice number. A refund held for review stays on the list
 * until it is approved or declined there.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { fetchTransactionDetails, findByInvoice, refundStage, type ReportEnv } from './authnet-reports.ts';
import { merchantAccountFor } from './billing.ts';
import { answerBill } from './billing-items.ts';
import { advanceBillDate, cadenceOf, gatewayInvoiceNumber, recurringInvoiceNumber, shareInvoiceNumber } from './billing-plan.ts';
import { setBillDate } from './billing-schedule.ts';
import { closeRescueForBill } from './card-rescue.ts';
import { chicagoToday } from './dates.ts';
import { isAppSale } from './earlier-charge.ts';
import { CrmError } from './errors.ts';
import { settleEventOrder } from './event-orders.ts';
import { settleCampOrder } from './gn-orders.ts';
import { settlePartyOrder } from './party-orders.ts';
import { claimKeyOk } from './gateway-claim.ts';
import { lookIn } from './goninja-card.ts';
import { finishRefund, loadPaidPayment, lockPayment, UNCLEAR_REFUND, type RefundClaim } from './money-back.ts';
import type { Queryable } from './payment-link.ts';
import { walkInFromNote } from './walk-in.ts';
import { CLAIM_COLUMNS, DAILY_BILL_SELECT, paymentFromClaim, paymentFromDailyBill, paymentFromShare, recordGatewayPayment, SHARE_BILL_SELECT } from './payments-ledger.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { tellRefundFailed } from './event-money-notes.ts';
import { canRefund } from './refund-access.ts';
import { platformRoleOf } from './scope.ts';
import { lockShare, markSharePaid, shareNotCharged } from './split-shares.ts';
import { assertSwitch } from './staff-access.ts';

/** A charge takes seconds. After this long nobody is still waiting for the answer. */
const WAIT = `interval '5 minutes'`;

const UNCLEAR = `c.kind = 'charge' and c.updated_at < now() - ${WAIT}
  and (c.status = 'pending' or c.staff_reason = 'unconfirmed')
  and not exists (select 1 from manual_payments p where p.claim_key = c.idempotency_key and p.entry_type = 'payment')`;

/** Approved before the ledger, with no details saved. The daily sweep leaves these alone. */
const OLD_APPROVED = `c.kind = 'charge' and c.status = 'approved' and c.detail is null
  and coalesce(c.staff_reason, '') <> 'left_out'
  and not exists (select 1 from manual_payments p where p.entry_type = 'payment'
                    and (p.claim_key = c.idempotency_key or p.gateway_trans_id = c.gateway_trans_id))`;

/**
 * A daily tuition charge that was sent and has no clear answer. Rows from before the run
 * tracked attempts saved a dropped connection as 'error'. An error raised before anything
 * was sent moved no money.
 */
const UNCLEAR_TUITION = `i.live_claim and i.updated_at < now() - ${WAIT}
  and (i.status in ('planned', 'unconfirmed') or (i.status = 'error' and i.attempted_at is null))
  and coalesce(i.reason, '') !~ '^(An apiLoginId|An existing CIM|amountCents|No fetch|Live Authorize|AUTHORIZENET_|This backbone|Card numbers)'
  and not exists (select 1 from manual_payments p where p.entry_type = 'payment'
                    and p.claim_key = 'recurring:' || i.schedule_id || ':' || to_char(i.bill_date, 'YYYY-MM-DD'))`;

/** The same for one payer's share of a split bill. An 'error' there never reached the card. */
const UNCLEAR_SHARE = `i.status = 'split' and x.status in ('planned', 'unconfirmed') and x.updated_at < now() - ${WAIT}
  and not exists (select 1 from manual_payments p where p.entry_type = 'payment' and p.claim_key = x.claim_key)`;

/** A refund held for review is listed at once: its transaction id is known. One the ledger has is finished. */
const UNCLEAR_BACK = `${UNCLEAR_REFUND} and (c.updated_at < now() - ${WAIT} or (c.gateway_trans_id is not null and c.staff_reason = 'unconfirmed'))
  and not exists (select 1 from manual_payments p where p.claim_key = c.idempotency_key and p.entry_type <> 'payment')`;

export function isChargesToCheckPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'billing' || parts[2] !== 'charges-to-check') return false;
  return (parts.length === 3 && method === 'GET') || (parts.length === 4 && method === 'POST');
}

export type ChargeToCheck = {
  key: string;
  locationId: string;
  memberId: string | null;
  /** The student, or the name a walk-in gave at the register. */
  memberName: string;
  /** Set for a walk-in, who has no profile to open. The email is there when one was typed. */
  walkIn: { email: string | null } | null;
  amountCents: number;
  chargedAt: string;
  /** Look for this invoice number in Authorize.net. */
  invoiceNumber: string;
  methodLabel: string;
  description: string;
  /** Why there is no clear answer, when the CRM knows. */
  reason: string;
  /** unclear: nobody knows if it went through. not_saved: approved, but missing from the payment history. */
  kind: 'unclear' | 'tuition' | 'not_saved' | 'refund' | 'void';
  transactionId: string | null;
  /** The refund's own transaction id, when Authorize.net is holding it for review. */
  heldId: string | null;
  /** This login may save the answer here. */
  canSettle: boolean;
};

const NAME = `coalesce(btrim(concat_ws(' ', m.first_name, m.last_name)), '')`;

function tuitionReason(status: string, reason: string): string {
  if (status === 'planned') return 'The daily billing run stopped before an answer came back.';
  if (!reason || /^Could not reach|returned HTTP|unparseable/.test(reason)) return 'Authorize.net did not give an answer.';
  return reason;
}

export function maySettle(actor: Actor): boolean {
  const role = platformRoleOf(actor);
  return role === 'owner' || role === 'school_lead';
}

export async function listChargesToCheck(db: Queryable, actor: Actor): Promise<ChargeToCheck[]> {
  const claims = await db.query(
    `select ${CLAIM_COLUMNS}, c.kind, c.ref_trans_id, c.status, c.created_at, m.id as member_id, ${NAME} as member_name,
            case when c.kind <> 'charge' then (select p.note from manual_payments p
              where p.payment_ref::text = c.detail->>'refundOf' and p.entry_type = 'payment' limit 1) end as paid_note
       from billing_gateway_claims c
       left join members m on m.id::text = c.detail->>'memberId'
      where (${UNCLEAR}) or (${OLD_APPROVED}) or (${UNCLEAR_BACK})
      order by c.created_at desc limit 200`,
  );
  const recurring = await db.query(
    `select i.schedule_id, to_char(i.bill_date, 'YYYY-MM-DD') as bill_date, i.location_id, i.total_cents, i.updated_at,
            i.status, i.reason, i.attempt_count, coalesce((select pp.location_id from payment_profiles pp where pp.id = i.payment_profile_id), i.merchant_location_id) as account, coalesce(i.method_label, '') as method_label,
            m.id as member_id, ${NAME} as member_name
       from recurring_billing_items i
       left join members m on m.id = (select mm.member_id from membership_members mm
                                       where mm.membership_id = i.membership_id order by mm.member_id limit 1)
      where ${UNCLEAR_TUITION}
      order by i.updated_at desc limit 200`,
  );
  const shares = await db.query(
    `select q.*, ${NAME} as member_name, btrim(concat_ws(' ', g.first_name, g.last_name)) as payer_name
       from (${SHARE_BILL_SELECT} where ${UNCLEAR_SHARE}) q left join members m on m.id = q.member_id join guardians g on g.id = q.guardian_id
      order by q.updated_at desc limit 200`,
  );
  const at = (value: unknown) => new Date(value as string).toISOString();
  return [
    ...claims.rows.map((row): ChargeToCheck => {
      const walkIn = row.member_id == null ? walkInFromNote(row.paid_note ?? (row.detail as Record<string, unknown> | null)?.note) : null;
      return {
        key: String(row.idempotency_key),
        locationId: String(row.location_id),
        memberId: row.member_id == null ? null : String(row.member_id),
        memberName: walkIn ? walkIn.name : String(row.member_name || ''),
        walkIn: walkIn && { email: walkIn.email },
        amountCents: Number(row.amount_cents) || 0,
        chargedAt: at(row.created_at),
        invoiceNumber: String(row.invoice_number || ''),
        methodLabel: String((row.detail as Record<string, unknown> | null)?.methodLabel || ''),
        description: ((row.detail as { lines?: Array<{ description?: string }> } | null)?.lines || [])
          .map(line => line.description).filter(Boolean).join(', '),
        reason: lookIn(String(row.location_id), (row.detail as { merchantLocationId?: string } | null)?.merchantLocationId),
        kind: row.kind === 'refund' || row.kind === 'void' ? row.kind : row.status === 'approved' ? 'not_saved' : 'unclear',
        // For a refund, the payment it is on.
        transactionId: row.kind === 'charge' ? (row.gateway_trans_id == null ? null : String(row.gateway_trans_id)) : String(row.ref_trans_id || ''),
        heldId: row.kind === 'refund' && row.gateway_trans_id != null ? String(row.gateway_trans_id) : null,
        canSettle: row.kind === 'charge' ? maySettle(actor) : canRefund(actor),
      };
    }),
    ...recurring.rows.map((row): ChargeToCheck => ({
      key: `recurring:${row.schedule_id}:${row.bill_date}`,
      locationId: String(row.location_id),
      memberId: row.member_id == null ? null : String(row.member_id),
      memberName: String(row.member_name || ''),
      walkIn: null,
      amountCents: Number(row.total_cents) || 0,
      chargedAt: at(row.updated_at),
      invoiceNumber: gatewayInvoiceNumber(recurringInvoiceNumber(String(row.schedule_id), String(row.bill_date)), Number(row.attempt_count) || 1),
      methodLabel: String(row.method_label),
      description: `Tuition due ${row.bill_date}`,
      reason: [tuitionReason(String(row.status), String(row.reason || '')), lookIn(String(row.location_id), row.account as string | null)].filter(Boolean).join(' '),
      kind: 'tuition',
      transactionId: null,
      heldId: null,
      canSettle: maySettle(actor),
    })),
    ...shares.rows.map((row): ChargeToCheck => ({
      key: `recurring:${row.schedule_id}:${row.bill_date}:${row.slot}`,
      locationId: String(row.location_id),
      memberId: row.member_id == null ? null : String(row.member_id),
      memberName: String(row.member_name || ''),
      walkIn: null,
      amountCents: Number(row.total_cents) || 0,
      chargedAt: at(row.updated_at),
      invoiceNumber: gatewayInvoiceNumber(shareInvoiceNumber(String(row.schedule_id), String(row.bill_date), Number(row.slot) as 1 | 2), Number(row.attempt_count) || 1),
      methodLabel: String(row.method_label || ''),
      description: `Tuition due ${row.bill_date}, ${row.payer_name || 'one payer'}'s share`,
      reason: tuitionReason(String(row.status), String(row.reason || '')),
      kind: 'tuition',
      transactionId: null,
      heldId: null,
      canSettle: maySettle(actor),
    })),
  ].filter(row => canSeeLocation(actor, row.locationId));
}

const refuse = (status: number, code: string, message: string) => new CrmError(status, code, message);
const notListed = () => refuse(404, 'not_found', 'That charge is not on the list.');

function wentThrough(body: Record<string, unknown>): boolean {
  if (body.outcome !== 'charged' && body.outcome !== 'not_charged') throw refuse(400, 'bad_outcome', 'Choose whether it went through.');
  return body.outcome === 'charged';
}

function typedTransaction(body: Record<string, unknown>): string {
  const transactionId = String(body.transactionId || '').trim();
  if (!/^[1-9]\d{5,19}$/.test(transactionId)) throw refuse(400, 'transaction_required', 'Enter the transaction ID from Authorize.net.');
  return transactionId;
}

/**
 * Ask Authorize.net about a refund or a canceled charge before a person's answer is saved. Runs
 * before the claim is locked. Answers the transaction id the CRM had when it asked, so settleClaim
 * can tell that nothing changed since, or undefined when nothing was asked. settleClaim refuses who
 * and what may not be settled.
 */
async function checkWithGateway(db: Queryable, actor: Actor, key: string, body: Record<string, unknown>, env: ReportEnv): Promise<string | null | undefined> {
  const claim = !claimKeyOk(key) || !canRefund(actor) ? undefined : (await db.query(
    `select c.kind, c.location_id, c.amount_cents, c.ref_trans_id, c.gateway_trans_id, c.invoice_number, c.created_at, c.detail->>'refundOf' as refund_of, c.detail->>'merchantLocationId' as account
       from billing_gateway_claims c where c.idempotency_key = $1 and ${UNCLEAR_BACK}`, [key])).rows[0];
  if (!claim || !canSeeLocation(actor, String(claim.location_id))) return undefined;
  const charged = wentThrough(body);
  const isVoid = claim.kind === 'void';
  const known = isVoid ? String(claim.ref_trans_id) : claim.gateway_trans_id == null ? null : String(claim.gateway_trans_id);
  const no = (message: string) => refuse(409, 'answer_differs', `${message} Nothing was saved.`);
  const paid = await loadPaidPayment(db, { paymentRef: String(claim.refund_of) });
  const merchantLocationId = paid?.merchantLocationId || (claim.account as string | null) || merchantAccountFor(String(claim.location_id)).merchantLocationId;
  if (known == null && !charged && !body.transactionId) {
    const rows = await findByInvoice(env, { merchantLocationId, invoiceNumber: String(claim.invoice_number), sentAt: new Date(claim.created_at as string) }).catch(err => {
      throw refuse(409, 'status_unknown', `The CRM could not search Authorize.net for this refund, so nothing was saved. ${err instanceof CrmError ? err.message : ''} Try again in a few minutes. Until this is answered, the CRM sends no other refund on this payment. Do not send one in Authorize.net either.`.replace(/ +/g, ' '));
    });
    // One that was declined or canceled there is no reason to say no.
    const row = rows.find(item => refundStage(item.status) !== 'stopped');
    if (!row) return known;
    const stage = refundStage(row.status);
    const has = `Authorize.net has this refund, transaction ${row.transactionId}`;
    if (stage === 'reviewed') throw no(`${has}, and is holding it for review. Wait until it is approved or declined there, then answer it here.`);
    if (stage === 'sent') throw no(`${has}, so it was sent. Enter that number and press It went through.`);
    throw no(`${has}, with ${statusWord(row.status)}. That does not say if the money went back. Ask Authorize.net. If they say it did not, enter that number and press It did not.`);
  }
  const transactionId = known ?? typedTransaction(body);
  if (known == null && charged) {
    const used = (await db.query(`select 1 from manual_payments where gateway_trans_id = $1 limit 1`, [transactionId])).rowCount;
    if (used) throw transactionUsed();
  }
  const found = await fetchTransactionDetails(env, { merchantLocationId, transactionId }).catch(err => {
    throw refuse(409, 'status_unknown', `Authorize.net could not look this up, so nothing was saved. ${err instanceof CrmError ? err.message : ''}`.trim());
  });
  if (isVoid) {
    if (charged && found.status !== 'voided') throw no('Authorize.net does not show this charge as canceled.');
    if (!charged && found.status === 'voided') throw no('Authorize.net shows that this charge was canceled, so it did go through.');
    return known;
  }
  // A number typed for "It did not" has to be this refund's own.
  if (known == null && !charged && found.invoiceNumber !== String(claim.invoice_number)) throw no('That transaction is not this refund. Check the number, or leave it empty.');
  const stage = refundStage(found.status);
  if (stage === 'reviewed') throw no('Authorize.net is still holding this refund for review. Wait until it is approved or declined there, then answer it here.');
  if (!charged) {
    if (stage === 'sent') throw no('Authorize.net shows that this refund went through.');
    return known;
  }
  const another = found.amountCents !== Number(claim.amount_cents) || (found.refTransId != null && found.refTransId !== String(claim.ref_trans_id))
    || /^(settledSuccessfully|capturedPendingSettlement|authorizedPendingCapture)$/.test(found.status);
  if (another) throw no('That transaction is not this refund. Check the number.');
  if (stage === 'stopped') throw no('Authorize.net shows that this refund was declined or canceled, so no money went back.');
  if (stage !== 'sent') throw no(`Authorize.net shows ${statusWord(found.status)} for this refund, which does not say that the money went back. Ask Authorize.net about it.`);
  return known;
}

const statusWord = (status: string) => (status ? `the status "${status}"` : 'no status');

const transactionUsed = () => refuse(409, 'transaction_used', 'That transaction ID already belongs to another payment.');

/** The transaction ID a person found in Authorize.net, once. */
async function foundTransaction(db: Queryable, body: Record<string, unknown>): Promise<string> {
  const transactionId = typedTransaction(body);
  const used = await db.query(
    `select 1 from manual_payments where gateway_trans_id = $1
      union all select 1 from billing_gateway_claims where gateway_trans_id = $1
      union all select 1 from recurring_billing_items where gateway_transaction_id = $1
      union all select 1 from recurring_billing_shares where gateway_transaction_id = $1 limit 1`,
    [transactionId],
  );
  if (used.rowCount) throw transactionUsed();
  return transactionId;
}

function audit(db: Queryable, actor: Actor, action: string, locationId: string, detail: Record<string, unknown>) {
  return db.query(
    `insert into audit_log (actor_email, action, entity_type, location_id, detail) values ($1, $2, 'gateway_claim', $3, $4::jsonb)`,
    [actor.email, action, locationId, JSON.stringify(detail)],
  );
}

type Settled = {
  settled: true; charged: boolean; recorded: boolean;
  /** Who the refund was for and is off the event already. A task says to refund them. */
  offEvent?: string[];
};

/**
 * A tuition charge of the daily run went through: save it, close the bill and its card
 * rescue case, and move the next bill date if the run has not. `bill` is a DAILY_BILL_SELECT row the caller has locked.
 */
export async function saveTuitionCharged(db: Sql, bill: Record<string, any>, transactionId: string, recordedBy: string, on = chicagoToday()): Promise<void> {
  const scheduleId = String(bill.schedule_id);
  const billDate = String(bill.bill_date);
  const bareNumber = recurringInvoiceNumber(scheduleId, billDate);
  const invoiceNumber = gatewayInvoiceNumber(bareNumber, Number(bill.attempt_count) || 1);
  if (!(await recordGatewayPayment(db, { ...paymentFromDailyBill(bill), transactionId, invoiceNumber, recordedBy })).recorded) {
    throw refuse(500, 'not_recorded', 'The payment could not be saved. Try again.');
  }
  await answerBill(db, { itemId: String(bill.id), transactionId, on });
  await closeRescueForBill(db, { itemId: String(bill.id), locationId: String(bill.location_id), invoiceNumber: bareNumber }, 'The card went through.');
  const plan = (await db.query(
    `select s.billing_cadence, ms.anchor_day, to_char(s.gymdesk_next_bill_on, 'YYYY-MM-DD') as gymdesk_on,
            to_char(coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on), 'YYYY-MM-DD') as due_on
       from imported_billing_schedules s left join memberships ms on ms.id = s.membership_id where s.id = $1`, [scheduleId])).rows[0];
  const cadence = cadenceOf(plan?.billing_cadence as string | null);
  // The run moves the date before it charges. A bill from before it did that moves now.
  if (cadence && plan.due_on === billDate) {
    const day = Number(plan.anchor_day);
    const anchor = day >= 1 && day <= 31 ? day : Number(String(plan.gymdesk_on || billDate).slice(8, 10));
    await setBillDate(db, { scheduleId, to: advanceBillDate(billDate, cadence, anchor), billedThrough: billDate });
  }
}

/** Staff looked up a tuition charge of the daily run. */
async function settleTuition(db: Sql, actor: Actor, scheduleId: string, billDate: string, body: Record<string, unknown>): Promise<Settled> {
  const bill = (await db.query(
    `${DAILY_BILL_SELECT} where i.schedule_id = $1::uuid and i.bill_date = $2::date and ${UNCLEAR_TUITION} for update of i`, [scheduleId, billDate])).rows[0];
  if (!bill || !canSeeLocation(actor, String(bill.location_id))) throw notListed();
  if (!maySettle(actor)) throw refuse(403, 'forbidden', 'Only an owner or a school lead can settle this.');
  const detail = { claimKey: `recurring:${scheduleId}:${billDate}`, amountCents: Number(bill.amount_cents) + Number(bill.fee_cents) };
  if (!wentThrough(body)) {
    // The bill stays claimed, so the daily run does not send it again by itself.
    await answerBill(db, { itemId: String(bill.id), transactionId: null, on: chicagoToday() });
    await audit(db, actor, 'charge_checked_not_charged', String(bill.location_id), detail);
    return { settled: true, charged: false, recorded: false };
  }
  const transactionId = await foundTransaction(db, body);
  await saveTuitionCharged(db, bill, transactionId, String(actor.email || ''));
  await audit(db, actor, 'charge_checked_charged', String(bill.location_id), { ...detail, transactionId });
  return { settled: true, charged: true, recorded: true };
}

/**
 * One payer's share went through: save the payment and close the share, and the bill if it was
 * the last one. False when the share already has an answer.
 */
export async function saveShareCharged(db: Sql, shareId: string, transactionId: string, recordedBy: string): Promise<boolean> {
  // The bill is locked first, like everywhere else.
  const share = await lockShare(db, shareId);
  if (!share || !['planned', 'unconfirmed', 'error'].includes(share.status)) return false;
  const row = (await db.query(`${SHARE_BILL_SELECT} where x.id = $1`, [shareId])).rows[0];
  const invoiceNumber = gatewayInvoiceNumber(shareInvoiceNumber(share.scheduleId, share.dueOn, share.slot), Math.max(1, share.attempts));
  const saved = await recordGatewayPayment(db, { ...paymentFromShare(row), transactionId, invoiceNumber, recordedBy });
  if (!saved.recorded) throw refuse(500, 'not_recorded', 'The payment could not be saved. Try again.');
  await markSharePaid(db, shareId, { transactionId, paymentRef: saved.paymentRef, cents: Number(row.amount_cents) });
  return true;
}

/** Staff looked up a charge of one payer's share. */
async function settleShare(db: Sql, actor: Actor, claimKey: string, body: Record<string, unknown>): Promise<Settled> {
  const found = (await db.query(
    `select x.id::text as id, i.location_id, x.total_cents from recurring_billing_shares x join recurring_billing_items i on i.id = x.item_id where x.claim_key = $1 and ${UNCLEAR_SHARE}`, [claimKey])).rows[0];
  if (!found || !canSeeLocation(actor, String(found.location_id))) throw notListed();
  if (!maySettle(actor)) throw refuse(403, 'forbidden', 'Only an owner or a school lead can settle this.');
  const detail = { claimKey, amountCents: Number(found.total_cents) };
  if (!wentThrough(body)) {
    if (!(await shareNotCharged(db, String(found.id), chicagoToday()))) throw notListed();
    await audit(db, actor, 'charge_checked_not_charged', String(found.location_id), detail);
    return { settled: true, charged: false, recorded: false };
  }
  const transactionId = await foundTransaction(db, body);
  if (!(await saveShareCharged(db, String(found.id), transactionId, String(actor.email || '')))) throw notListed();
  await audit(db, actor, 'charge_checked_charged', String(found.location_id), { ...detail, transactionId });
  return { settled: true, charged: true, recorded: true };
}

/** The history notes on an Orders line that was there before anybody knew if the card was charged. */
export const APP_UNPAID_NOTES = { off: 'Not charged. Nothing to hand over.', back: 'Charged after all.' };

/**
 * The charge of an order a family placed in the members app has an answer: staff looked it up, or
 * the bank said so. The answer is written on the order's shop sale. No card is touched.
 *
 * It did not go through: the sale is removed, so the pieces it held are free again and the family can
 * order them. A piece that was on Orders already is canceled there with a note, so nothing reads
 * "Paid in the app" and nothing holds the shelf. It did: a sale somebody had removed from Sales to
 * finish is open again, so its pieces go on Orders, and the morning job emails the receipt. A piece
 * that was canceled as not charged is put back where it was. False for any other charge.
 */
export async function settleAppOrder(db: Sql, key: string, answer: { charged: boolean }): Promise<boolean> {
  if (!isAppSale(key)) return false;
  // A database from before the app orders has no such order, whatever the number looks like.
  if ((await db.query(`select to_regclass('public.shop_app_orders') is not null as ready`)).rows[0]?.ready !== true) return false;
  if (!(await db.query(`select 1 from shop_app_orders where sale_key = $1`, [key])).rowCount) return false;
  const lines = `l.request_key like 'sale:' || $1 || ':%'`;
  if (answer.charged) {
    const changed = await db.query(`update pro_shop_sale_stock set status = 'open', closed_at = null where sale_key = $1 and status = 'dropped'`, [key]);
    // Only a piece whose last step was that cancel. One a person canceled afterwards for another reason stays canceled.
    await db.query(
      `with back as (
         select l.id, last.from_status as was
           from pro_shop_desk_lines l
           join lateral (select e.from_status, e.to_status, e.note from pro_shop_desk_events e where e.line_id = l.id order by e.created_at desc limit 1) last on true
          where ${lines} and l.status = 'canceled' and last.to_status = 'canceled' and last.note = $2
          for update of l
       ), moved as (
         update pro_shop_desk_lines l set status = back.was, status_at = now() from back where l.id = back.id returning l.id, back.was
       )
       insert into pro_shop_desk_events (line_id, from_status, to_status, note, actor_email, created_at) select id, 'canceled', was, $3, null, clock_timestamp() from moved`,
      [key, APP_UNPAID_NOTES.off, APP_UNPAID_NOTES.back]);
    return (changed.rowCount ?? 0) > 0;
  }
  // A sale whose stock step already ran stays as it is. Only its pieces come off Orders, below.
  const changed = await db.query(`update pro_shop_sale_stock set status = 'dropped', closed_at = now() where sale_key = $1 and status = 'open'`, [key]);
  await db.query(
    `with mine as (
       select l.id, l.status from pro_shop_desk_lines l where ${lines} and l.status not in ('picked_up', 'canceled') for update
     ), moved as (
       update pro_shop_desk_lines l set status = 'canceled', status_at = now() from mine where l.id = mine.id
     )
     insert into pro_shop_desk_events (line_id, from_status, to_status, note, actor_email, created_at) select id, status, 'canceled', $2, null, clock_timestamp() from mine`,
    [key, APP_UNPAID_NOTES.off]);
  return (changed.rowCount ?? 0) > 0;
}

/** `looked` is what checkWithGateway answered. */
async function settleClaim(db: Sql, actor: Actor, key: string, body: Record<string, unknown>, looked: string | null | undefined): Promise<Settled> {
  if (!claimKeyOk(key)) throw notListed();
  // The payment's turn first, then the claim, as everything else that saves a refund does.
  const refundOf = (await db.query(`select detail->>'refundOf' as ref from billing_gateway_claims where idempotency_key = $1`, [key])).rows[0]?.ref;
  if (refundOf) await lockPayment(db, String(refundOf));
  const row = (await db.query(
    `select ${CLAIM_COLUMNS}, c.kind, c.status, c.ref_trans_id from billing_gateway_claims c
      where c.idempotency_key = $1 and ((${UNCLEAR}) or (${OLD_APPROVED}) or (${UNCLEAR_BACK})) for update`, [key])).rows[0];
  if (!row || !canSeeLocation(actor, String(row.location_id))) throw notListed();
  const back = row.kind !== 'charge';
  if (!(back ? canRefund(actor) : maySettle(actor))) {
    throw refuse(403, 'forbidden', back ? 'Only someone who can refund can settle this.' : 'Only an owner or a school lead can settle this.');
  }
  // A notice can bring news while Authorize.net is being asked. That answer is then too old to save.
  const known = row.kind === 'void' ? row.ref_trans_id : row.gateway_trans_id;
  if (back && looked !== (known == null ? null : String(known))) {
    throw refuse(409, 'answer_differs', 'This refund changed while it was being checked. Nothing was saved. Reload the page and try again.');
  }
  const detail = { claimKey: key, invoiceNumber: row.invoice_number, amountCents: Number(row.amount_cents) };
  const log = (action: string, more = {}) => audit(db, actor, action, String(row.location_id), { ...detail, ...more });
  const save = async (transactionId: string | null) => {
    const saved = await recordGatewayPayment(db, { ...paymentFromClaim(row), transactionId });
    if (!saved.recorded) throw refuse(500, 'not_recorded', 'The payment could not be saved. Try again.');
  };
  if (!back && row.status === 'approved') {
    if (body.outcome === 'add') {
      await save(row.gateway_trans_id == null ? null : String(row.gateway_trans_id));
      await log('old_charge_added');
      return { settled: true, charged: true, recorded: true };
    }
    if (body.outcome !== 'leave_out') throw refuse(400, 'bad_outcome', 'Choose whether to add this payment.');
    await db.query(`update billing_gateway_claims set staff_reason = 'left_out', updated_at = now() where idempotency_key = $1`, [key]);
    await log('old_charge_left_out');
    return { settled: true, charged: true, recorded: false };
  }
  if (!wentThrough(body)) {
    await db.query(
      `update billing_gateway_claims set status = 'declined', needs_staff = $2, staff_reason = 'staff_not_charged', updated_at = now()
        where idempotency_key = $1`,
      [key, !back],
    );
    await settleEventOrder(db, key, { charged: false });
    await settlePartyOrder(db, key, { charged: false });
    await settleCampOrder(db, key, { charged: false });
    await settleAppOrder(db, key, { charged: false });
    const told = back ? await tellRefundFailed(db, key) : null;
    await log(back ? 'refund_checked_not_sent' : 'charge_checked_not_charged');
    return { settled: true, charged: false, recorded: false, ...(told?.names.length ? { offEvent: told.names } : {}) };
  }
  if (back) {
    // A void has no transaction of its own. It ends the payment's.
    const transactionId = row.kind === 'void' ? String(row.ref_trans_id) : row.gateway_trans_id == null ? await foundTransaction(db, body) : String(row.gateway_trans_id);
    await finishRefund(db, row as unknown as RefundClaim, { transactionId, on: String(row.paid_on) });
    await log('refund_checked_sent', { transactionId });
    return { settled: true, charged: true, recorded: true };
  }
  const transactionId = await foundTransaction(db, body);
  await save(transactionId);
  await db.query(
    `update billing_gateway_claims set status = 'approved', gateway_trans_id = $2, needs_staff = false, staff_reason = null, updated_at = now()
      where idempotency_key = $1`,
    [key, transactionId],
  );
  await settleEventOrder(db, key, { charged: true, transactionId });
  await settlePartyOrder(db, key, { charged: true, transactionId });
  await settleCampOrder(db, key, { charged: true, transactionId });
  await settleAppOrder(db, key, { charged: true });
  await log('charge_checked_charged', { transactionId });
  return { settled: true, charged: true, recorded: true };
}

export async function handleChargesToCheck(input: {
  method: string; parts: string[]; actor: Actor | null; body: Record<string, unknown>; pool: SqlPool; env: ReportEnv;
}): Promise<{ status: number; body: unknown }> {
  const { actor, pool } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const role = platformRoleOf(actor);
  // The front desk takes the payments, so it sees this list with or without login switches.
  if (actor.access) assertSwitch(actor, 'billing');
  else if (role === 'coach') throw new CrmError(403, 'forbidden', 'An instructor login cannot open billing.');
  if (input.method === 'GET') return { status: 200, body: { charges: await listChargesToCheck(pool, actor) } };
  const key = decodeURIComponent(input.parts[3]);
  const share = /^recurring:[0-9a-f-]{36}:\d{4}-\d{2}-\d{2}:[12]$/.test(key);
  const tuition = key.match(/^recurring:([0-9a-f-]{36}):(\d{4}-\d{2}-\d{2})$/);
  const looked = tuition ? undefined : await checkWithGateway(pool, actor, key, input.body, input.env);
  return {
    status: 200,
    body: await withTx(pool, client => share ? settleShare(client, actor, key, input.body) : tuition
      ? settleTuition(client, actor, tuition[1], tuition[2], input.body)
      : settleClaim(client, actor, key, input.body, looked)),
  };
}
