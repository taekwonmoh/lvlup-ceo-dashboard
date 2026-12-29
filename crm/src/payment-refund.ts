/**
 * Give money back on a payment in the ledger.
 *
 * POST /v1/billing/payments/:paymentRef/refund
 *   { amountCents, reason, idempotencyKey, confirm: true, wentBackCents?, itemId?, lineNo?, registrationId?, eventId? }
 * itemId is only for a camp payment: the child and date the money is for. See gn-owed.ts.
 * lineNo is only for an event payment for more than one person: the line of the person it is for. See tournament-money.ts and event-refund-people.ts.
 * takesOff (event sign-ups) and cancelsParty (a party) are what the refund window said is canceled after the
 * refund. This route cancels nothing. It keeps the choice, so a task says so until the booking is canceled.
 *
 * The browser says which payment and how much. The original amount, the school, the
 * Authorize.net account, the transaction, and the card's last four all come from the ledger
 * and from Authorize.net.
 *
 * registrationId is one event sign-up on the payment. The money then comes off that person's
 * part only, and never more than is left of it, so a brother's or sister's part stays paid.
 * eventId is the event the staff member was looking at. Somebody moved off it since is not refunded.
 * wentBackCents is what the page said had gone back already. When that changed since, nothing is sent.
 *
 * Cash and checks: recorded only. Staff hand the money back.
 * Card and bank: Authorize.net is asked for the payment's status first. A payment that has
 * not settled is voided, and only as a whole. A settled one is refunded, in full or in part.
 *
 * Each refund is its own claim, saved before anything is sent, so its amount is held while
 * the answer is not known. A clear refusal releases it. An unclear answer keeps it held and
 * is never sent again: it waits in charges-to-check.ts for a person. So does a refund that
 * Authorize.net holds for review, with its transaction id. Until that is answered nothing
 * more goes back on the payment. The ledger, balances, and receipt change only after approval.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { fetchTransactionDetails, refundStage, type ReportEnv, type TransactionDetails } from './authnet-reports.ts';
import { submitRefund, submitVoid, type SubmitChargeDeps } from './authorize.ts';
import { merchantAccountFor } from './billing.ts';
import { chargeUnconfirmed } from './billing-collect.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { assertCanTakeCash, isCashMethod } from './owner-rules.ts';
import { heldPackageLines, keptFee, NO_REFUND, tournamentRefundLines } from './tournament-money.ts';
import { assertSeen, campRefundLines, keptForOf, readCampAsk, seenBack } from './gn-owed.ts';
import { movedAway } from './event-cancel.ts';
import { tellRefundFailed } from './event-money-notes.ts';
import { canceledLines, spotLines } from './event-spot-lines.ts';
import {
  finishRefund, leftOnLine, linesTotal, loadMoneyTaken, loadPaidPayment, lockPayment, saveMoneyBack, saveVoidedPayment, splitItemRefund, splitRefundInTurn,
  sweepUnrecordedRefunds, waitingText,
  type AfterRefund, type PaidPayment, type RefundDetail,
} from './money-back.ts';
import type { FollowUpDeps } from './payment-followup.ts';
import { assertUuid, FRESH, withTx, type Sql, type SqlPool } from './query.ts';
import { assertCanRefund, cardRefundsOffText, cardRefundsOn, type RefundEnv } from './refund-access.ts';
import { emailRefundReceipt, receiptNumber, savedRefundReceipt, type ReceiptStatus } from './sale-receipt.ts';

export function isPaymentRefundPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'billing' && parts[2] === 'payments'
    && parts[4] === 'refund' && parts.length === 5;
}

export type RefundAnswer = {
  refunded: true;
  /** recorded: cash or a check, nothing was sent. */
  type: 'refund' | 'void' | 'recorded';
  amountCents: number;
  remainingCents: number;
  transactionId: string | null;
  /** False when Authorize.net approved it and the history will catch up later. */
  recorded: boolean;
  duplicate: boolean;
  receipt: ReceiptStatus;
};

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** The card or bank could not be sent a refund, and nothing was held. */
function refusedByStatus(details: TransactionDetails): CrmError {
  const said: Record<string, string> = {
    voided: 'This payment was already voided in Authorize.net, so the money was never taken. Nothing was sent.',
    returnedItem: 'The bank already took this payment back. Nothing was sent.',
    chargeback: 'The cardholder disputed this payment and the bank already took it back. Nothing was sent.',
  };
  return new CrmError(409, 'not_refundable', said[details.status]
    || 'Authorize.net cannot refund this payment right now. Look the payment up there. Nothing was sent.', { status: details.status });
}

/** Void or refund, from what Authorize.net says about the payment. */
function chooseAction(paid: PaidPayment, details: TransactionDetails, amountCents: number): 'refund' | 'void' {
  if (details.status === 'settledSuccessfully') {
    if (details.returnedItems.length) throw refusedByStatus({ ...details, status: 'returnedItem' });
  } else if (details.status !== 'capturedPendingSettlement' && details.status !== 'authorizedPendingCapture') {
    throw refusedByStatus(details);
  }
  if (details.amountCents !== paid.totalCents) {
    throw new CrmError(409, 'amount_differs', 'Authorize.net has a different amount for this payment. Look it up there. Nothing was sent.');
  }
  if (details.status === 'settledSuccessfully') return 'refund';
  if (amountCents !== paid.totalCents) {
    // The whole amount would also take back the dates the children still come to.
    if (paid.source === 'camp') throw new CrmError(409, 'not_settled', 'This payment has not settled yet, which usually happens overnight. Press Refund again tomorrow. Nothing was sent.');
    throw new CrmError(409, 'not_settled',
      'This payment has not settled yet, which usually happens overnight. You can give back the whole amount now, or part of it tomorrow. Nothing was sent.');
  }
  return 'void';
}

const LOOK_AGAIN_MS = 1_500;
/** How long looking may take in all. A second look only gets the time that is left. */
const LOOK_MS = 30_000;

/** Authorize.net did not answer, answered with a fault of its own, or does not have the payment in its reports yet. */
function mayPass(err: unknown): boolean {
  if (!(err instanceof CrmError)) return false;
  return ['gateway_unreachable', 'gateway_http_error', 'gateway_bad_response'].includes(err.code)
    || ['E00001', 'E00040', 'E00053', 'E00104'].includes(String(err.details?.gatewayCode ?? ''));
}

/**
 * Ask Authorize.net about the payment. Nothing is saved or sent yet, so a failure here is a clear no.
 * This only reads, so a fault that may pass is asked about once more. The refund itself never is.
 */
async function readStatus(env: ReportEnv, input: { merchantLocationId: string; transactionId: string }, deps: SubmitChargeDeps): Promise<TransactionDetails> {
  const asked = Date.now();
  try {
    return await fetchTransactionDetails(env, input, deps).catch(async err => {
      if (!mayPass(err) || Date.now() - asked > LOOK_MS / 3) throw err;
      await new Promise(resolve => setTimeout(resolve, LOOK_AGAIN_MS));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const tooLate = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(err), LOOK_MS - (Date.now() - asked)); });
      return await Promise.race([fetchTransactionDetails(env, input, deps), tooLate]).finally(() => clearTimeout(timer));
    });
  } catch (err) {
    if (err instanceof CrmError && err.code === 'reports_not_allowed') throw new CrmError(409, err.code, `${err.message} Nothing was sent and no money moved.`);
    const reason = err instanceof CrmError ? err.message : '';
    throw new CrmError(409, 'status_unknown', `Authorize.net could not look this payment up, so nothing was sent. ${reason}`.trim(),
      { gatewayCode: err instanceof CrmError ? err.details?.gatewayCode ?? err.code : 'unknown' });
  }
}

function readRequest(body: Record<string, unknown>) {
  if (body.confirm !== true) throw new CrmError(400, 'confirm_required', 'Confirm the refund first.');
  const amountCents = body.amountCents;
  if (typeof amountCents !== 'number' || !Number.isInteger(amountCents) || amountCents <= 0) {
    throw new CrmError(400, 'bad_amount', 'Enter an amount to give back.');
  }
  const reason = String(body.reason ?? '').trim();
  if (!reason) throw new CrmError(400, 'reason_required', 'Choose a reason.');
  if (reason.length > 300) throw new CrmError(400, 'reason_too_long', 'The reason must be 300 letters or fewer.');
  if (/\d(?:[ -]?\d){12,18}/.test(reason)) throw new CrmError(400, 'card_not_allowed', 'Leave card numbers out of the reason.');
  const key = String(body.idempotencyKey ?? '');
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(key)) throw new CrmError(400, 'idempotency_required', 'This refund needs a new request number. Close it and start again.');
  return { amountCents, reason, claimKey: `refund:${key}`, camp: readCampAsk(body), after: readAfter(body), lineNo: typeof body.lineNo === 'number' && Number.isInteger(body.lineNo) ? body.lineNo : null };
}

/** The bookings that are canceled after the refund. One that is not on this payment changes nothing. */
function readAfter(body: Record<string, unknown>): AfterRefund {
  const off = Array.isArray(body.takesOff) ? body.takesOff.slice(0, 40).map(id => assertUuid(String(id))) : [];
  return { ...(off.length ? { takesOff: off } : {}), ...(body.cancelsParty == null ? {} : { cancelsParty: assertUuid(String(body.cancelsParty)) }) };
}

const UNCLEAR_TEXT = 'Authorize.net did not give a clear answer. The money may have gone back. Do not try again. In about 5 minutes it is listed under Billing, Charges to check, for someone to look up.';

/** Authorize.net has the refund and has not sent the money. Its own staff review bank refunds. */
const heldText = (paid: PaidPayment) => 'Authorize.net is holding this refund for review, so no money has gone back yet. Do not send it again. '
  + (paid.method === 'bank' ? 'It checks bank account refunds before it sends them.' : 'Approve or decline it in Authorize.net within 5 days.')
  + ' Then answer it under Billing, Charges to check.';

/** The same request again. It is answered from what was saved and nothing is sent. */
async function replay(pool: Sql, paid: PaidPayment, claimKey: string, amountCents: number): Promise<RefundAnswer | null> {
  const claim = (await pool.query(
    `select status, kind, amount_cents, staff_reason, gateway_trans_id, detail from billing_gateway_claims where idempotency_key = $1 ${FRESH}`, [claimKey])).rows[0];
  const saved = (await pool.query(
    `select refund_of, max(gateway_trans_id) as gateway_trans_id, -sum(total_cents)::int as cents
       from manual_payments where claim_key = $1 and entry_type <> 'payment' ${FRESH} group by refund_of`, [claimKey])).rows[0];
  if (!claim && !saved) return null;
  const same = claim
    ? (claim.detail as RefundDetail | null)?.refundOf === paid.paymentRef && Number(claim.amount_cents) === amountCents
    : String(saved.refund_of) === paid.paymentRef && Number(saved.cents) === amountCents;
  if (!same) throw new CrmError(409, 'request_reused', 'That request was already used for a different refund. Close it and start again.');
  if (claim && claim.status !== 'approved') {
    if (claim.status === 'pending' || claim.staff_reason === 'unconfirmed') throw new CrmError(502, 'refund_unconfirmed', claim.gateway_trans_id == null ? UNCLEAR_TEXT : heldText(paid));
    throw new CrmError(409, 'refund_refused', 'That refund did not go through. Close it and start again.');
  }
  const taken = (await loadMoneyTaken(pool, [paid.paymentRef])).get(paid.paymentRef);
  return {
    refunded: true, type: claim ? claim.kind as 'refund' | 'void' : 'recorded', amountCents,
    remainingCents: Math.max(0, paid.totalCents - (taken?.cents ?? 0)),
    transactionId: claim?.gateway_trans_id == null ? null : String(claim.gateway_trans_id),
    recorded: !!saved, duplicate: true, receipt: await savedRefundReceipt(pool, claimKey),
  };
}

type RefundRequest = {
  paymentRef: string;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: RefundEnv & ReportEnv;
  /** Returned shop items: the lines the money comes off. Set by the server, never by the request. */
  lineNos?: number[];
  followUp?: FollowUpDeps;
  deps?: SubmitChargeDeps;
};

export async function handlePaymentRefund(input: RefundRequest): Promise<{ status: number; body: RefundAnswer }> {
  const seen: { school: string | null } = { school: null };
  try {
    return await giveBack(input, seen);
  } catch (err) {
    // A refusal saves nothing, so this line is the only trace of it. Codes and the school, never a person or the words.
    const no = err instanceof CrmError ? err : null;
    console.error(JSON.stringify({
      event: no && no.status < 500 ? 'refund_refused' : 'refund_not_confirmed', code: no?.code ?? 'error', status: no?.status ?? 500,
      gateway: no?.details?.gatewayCode ?? no?.details?.status ?? null, school: seen.school,
    }));
    throw err;
  }
}

/** Whose part of a payment for several people goes back first: whoever is taken off now, then whoever is off already. Who still comes is last. */
async function linesTakenOff(client: Sql, paid: PaidPayment, leftOn: (lineNo: number) => number, amountCents: number, after: AfterRefund): Promise<number[][]> {
  if (paid.lines.length < 2) return [];
  const now: number[] = [];
  for (const id of after.takesOff ?? []) now.push(...await spotLines(client, paid, id));
  const over = amountCents - [...new Set(now)].reduce((sum, lineNo) => sum + Math.max(0, leftOn(lineNo)), 0);
  if (over <= 0 || paid.source !== 'event') return [now];
  return [now, await canceledLines(client, paid, lineNo => (now.includes(lineNo) ? 0 : leftOn(lineNo)), over)];
}

async function giveBack(input: RefundRequest, seen: { school: string | null }): Promise<{ status: number; body: RefundAnswer }> {
  const { actor, pool, env, deps = {} } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertCanRefund(actor);
  const { amountCents, reason, claimKey, camp, after, lineNo } = readRequest(input.body);
  const spotId = input.body.registrationId == null ? null : assertUuid(String(input.body.registrationId));
  const paid = await loadPaidPayment(pool, { paymentRef: assertUuid(input.paymentRef) });
  if (!paid || !canSeeLocation(actor, paid.locationId)) throw new CrmError(404, 'payment_not_found', 'That payment is not in the CRM.');
  seen.school = paid.locationId;

  const before = await replay(pool, paid, claimKey, amountCents);
  if (before) return { status: 200, body: before };

  const on = chicagoToday();
  const actorEmail = String(actor.email || '');
  const byHand = isCashMethod(paid.method);
  // Money given back out of the drawer is cash handled at the desk.
  if (byHand) assertCanTakeCash(actor, 'Only an owner can give back cash or a check. Nothing was given back.');

  /** Under the payment's lock: what is left, and how this refund splits across the lines. */
  const reserve = async (client: Sql) => {
    await lockPayment(client, paid.paymentRef);
    const taken = (await loadMoneyTaken(client, [paid.paymentRef])).get(paid.paymentRef) || { cents: 0, waitingCents: 0, lines: [] };
    // Even a smaller one: it could be the same money asked for twice.
    if (taken.waitingCents) throw new CrmError(409, 'refund_waiting', `${waitingText(taken)} Nothing was sent.`);
    const left = Math.max(0, paid.totalCents - taken.cents);
    if (amountCents > left) {
      throw new CrmError(409, 'refund_exceeds_original', left
        ? `Only ${dollars(left)} of this payment is left to give back.` : 'This whole payment was already given back.');
    }
    // The person looked at another number. For a camp payment it can be about one child, so gn-owed.ts asks.
    if (paid.source !== 'camp' && !input.lineNos) assertSeen(seenBack(input.body), taken.cents);
    const leftOn = (lineNo: number) => leftOnLine(paid.lines, taken.lines, lineNo);
    const moved = spotId && input.body.eventId != null ? await movedAway(client, assertUuid(String(input.body.eventId)), spotId) : null;
    if (moved) throw new CrmError(409, 'moved', `${moved.name} was moved to ${moved.eventName} while this was open. Nothing was refunded.`);
    // Not one cent of a refund comes off a package that is held, also when it is for somebody else on the payment.
    const held = await heldPackageLines(client, paid.paymentRef, paid.lines);
    const free = held.size ? paid.lines.filter(line => !held.has(line.lineNo)) : paid.lines;
    const own = spotId ? await spotLines(client, paid, spotId) : null;
    if (held.size && (own?.some(line => held.has(line)) || amountCents > free.reduce((sum, line) => sum + Math.max(0, leftOn(line.lineNo)), 0))) {
      throw new CrmError(409, 'package_held', `${NO_REFUND} Nothing was sent.`);
    }
    if (own) {
      if (!own.length) throw new CrmError(409, 'not_this_payment', 'This payment does not say which part is theirs. Refund it in Billing, under Transactions. Nothing was sent.');
      const theirs = own.reduce((sum, lineNo) => sum + Math.max(0, leftOn(lineNo)), 0);
      if (amountCents > theirs) {
        throw new CrmError(409, 'refund_exceeds_original', theirs
          ? `Only ${dollars(theirs)} of their part is left to give back. Nothing was sent.` : 'Their part of this payment was already given back. Nothing was sent.');
      }
      // A refund from the roster leaves a tournament fee that is not refundable. Billing can still give it back by hand.
      const kept = await keptFee(client, spotId!);
      const most = theirs - Math.min(kept?.cents ?? 0, theirs);
      if (kept && amountCents > most) {
        throw new CrmError(409, 'fee_stays', `${kept.words} ${most ? `Only ${dollars(most)} can go back here.` : 'Nothing else is left to give back.'} Nothing was sent.`);
      }
    }
    const offFirst = own || input.lineNos || paid.source === 'camp' ? [] : await linesTakenOff(client, paid, leftOn, amountCents, after);
    const lineNos = own || input.lineNos || (paid.source === 'camp' ? await campRefundLines(client, paid, leftOn, amountCents, camp, actor)
      : paid.source === 'event' && paid.lines.length > 1 ? await tournamentRefundLines(client, paid, leftOn, amountCents, lineNo, held, offFirst[0] ?? []) : null);
    const lines = lineNos ? splitItemRefund(free, taken.lines, amountCents, lineNos) : splitRefundInTurn(free, taken.lines, amountCents, offFirst);
    return { left, lines };
  };

  if (byHand) {
    const left = await withTx(pool, async client => {
      // The same request may have been saved since the first look. Other items on the sale must not pay for it again.
      await lockPayment(client, paid.paymentRef);
      const twin = await replay(client, paid, claimKey, amountCents);
      if (twin) return twin;
      const held = await reserve(client);
      const saved = await saveMoneyBack(client, {
        claimKey, type: 'refund', paid, lines: held.lines, on, transactionId: null, invoiceNumber: null, reason, actorEmail, ...(spotId ? { registrationId: spotId } : {}), ...after,
      });
      if (!saved) throw new CrmError(409, 'request_reused', 'That refund was already saved.');
      return held.left - amountCents;
    });
    if (typeof left !== 'number') return { status: 200, body: left };
    const receipt = await emailRefundReceipt(pool, input.followUp, paid, {
      // The number on the family's cash receipt.
      kind: 'refund', amountCents, on, invoiceNumber: receiptNumber(paid), claimKey,
    });
    return {
      status: 201,
      body: { refunded: true, type: 'recorded', amountCents, remainingCents: left, transactionId: null, recorded: true, duplicate: false, receipt },
    };
  }

  if (!(await cardRefundsOn(pool, env))) throw new CrmError(403, 'refunds_off', `${await cardRefundsOffText(pool)} Nothing was sent.`);
  if (!paid.transactionId) throw new CrmError(409, 'no_transaction', 'This payment has no Authorize.net transaction ID, so it must be refunded there. Nothing was sent.');
  const merchantLocationId = paid.merchantLocationId || merchantAccountFor(paid.locationId).merchantLocationId;
  // Looking the payment up can take a while. What was back before it started is compared under the lock.
  const backAtFirst = (await loadMoneyTaken(pool, [paid.paymentRef])).get(paid.paymentRef)?.cents ?? 0;
  // One that went through and was not saved yet is not in the way.
  await sweepUnrecordedRefunds(pool, paid.paymentRef);
  const details = await readStatus(env, { merchantLocationId, transactionId: paid.transactionId }, deps);
  if (details.status === 'voided' && await withTx(pool, client => saveVoidedPayment(client, paid, on))) {
    throw new CrmError(409, 'already_voided', 'This payment was already voided in Authorize.net, so the money was never taken. Nothing was sent. The payment history now shows it as canceled.');
  }
  const kind = chooseAction(paid, details, amountCents);
  const payment = details.payment || (paid.method === 'card' && paid.last4 ? { kind: 'card' as const, last4: paid.last4 } : null);
  if (kind === 'refund' && !payment) {
    throw new CrmError(409, 'no_payment_method', 'Authorize.net did not say which card or bank account paid. Refund this one there. Nothing was sent.');
  }

  const invoiceNumber = `ref${claimKey.replace(/[^A-Za-z0-9]/g, '').slice(-17)}`;
  const held = await withTx(pool, async client => {
    // The same request may have arrived twice. Its twin's refund is the answer, not a reason to say no.
    await lockPayment(client, paid.paymentRef);
    const twin = await replay(client, paid, claimKey, amountCents);
    if (twin) return twin;
    const { left, lines } = await reserve(client);
    const since = paid.totalCents - left - backAtFirst;
    // It may be the same money, asked for twice by somebody who got no answer.
    if (since > 0) throw new CrmError(409, 'payment_changed', `${dollars(since)} of this payment was given back a moment ago, so nothing was sent this time. Look at the payment history before you refund more.`);
    // The status was read before the lock. A void takes everything, so nothing may be back already.
    if (kind === 'void' && left !== paid.totalCents) throw new CrmError(409, 'not_settled', 'Part of this payment was already given back. Nothing was sent.');
    const detail: RefundDetail = { refundOf: paid.paymentRef, lines, reason, actorEmail, memberId: paid.memberId, methodLabel: paid.methodLabel, merchantLocationId, ...(paid.source === 'camp' && camp.keepsSpot ? { keepsSpot: true as const, keptFor: await keptForOf(client, camp, amountCents) } : {}), ...(spotId ? { registrationId: spotId } : {}), ...after };
    const inserted = await client.query(
      `insert into billing_gateway_claims
         (idempotency_key, kind, location_id, amount_cents, invoice_number, status, ref_trans_id, attempt_count, automatic_retries, needs_staff, detail)
       values ($1, $2, $3, $4, $5, 'pending', $6, 1, 0, false, $7::jsonb)
       on conflict (idempotency_key) do nothing returning idempotency_key`,
      [claimKey, kind, paid.locationId, amountCents, invoiceNumber, paid.transactionId, JSON.stringify(detail)],
    );
    return inserted.rowCount ? { left, detail } : null;
  });
  // The same request won the race. It is still running, so its answer is not known here.
  if (!held) throw new CrmError(502, 'refund_unconfirmed', 'This refund is already being sent. Wait a minute, then reload the page.');
  if ('refunded' in held) return { status: 200, body: held };

  /** It was answered some other way while this request waited, such as by a notice. */
  const answeredAlready = async () => {
    const done = await replay(pool, paid, claimKey, amountCents);
    return done && { status: 200, body: done };
  };
  /** Authorize.net has this refund and is holding it. Its number is kept, so it can be looked up. */
  const holdForReview = async (heldId: string) => {
    const marked = await pool.query(
      `update billing_gateway_claims set status = 'error', gateway_trans_id = $2, needs_staff = true, staff_reason = 'unconfirmed', updated_at = now()
        where idempotency_key = $1 and status = 'pending'`, [claimKey, heldId]);
    const done = marked.rowCount ? null : await answeredAlready();
    if (done) return done;
    throw new CrmError(502, 'refund_unconfirmed', heldText(paid));
  };

  let transactionId: string;
  try {
    const sent = kind === 'void'
      ? await submitVoid(env, { refTransId: paid.transactionId, invoiceNumber, merchantLocationId }, deps)
      : await submitRefund(env, { payment: payment!, amountCents, refTransId: paid.transactionId, invoiceNumber, merchantLocationId }, deps);
    transactionId = sent.transactionId;
  } catch (err) {
    const answered = err instanceof CrmError ? err.details : undefined;
    const heldId = String(answered?.transactionId ?? '');
    if (kind === 'refund' && String(answered?.responseCode) === '4' && /^[1-9]\d*$/.test(heldId)) return holdForReview(heldId);
    const unclear = chargeUnconfirmed(err);
    const marked = await withTx(pool, async client => {
      await lockPayment(client, paid.paymentRef);
      const saved = await client.query(
        `update billing_gateway_claims set status = $2, needs_staff = $3, staff_reason = $4, updated_at = now() where idempotency_key = $1 and status = 'pending'`,
        [claimKey, unclear ? 'error' : 'declined', unclear, unclear ? 'unconfirmed' : 'refused'],
      );
      // Whoever it was for may be off the event by now, and then no page asks about their money again.
      if (saved.rowCount && !unclear) await tellRefundFailed(client, claimKey);
      return saved;
    });
    const done = marked.rowCount ? null : await answeredAlready();
    if (done) return done;
    if (unclear) throw new CrmError(502, 'refund_unconfirmed', UNCLEAR_TEXT);
    if (String(answered?.gatewayCode) === '54') {
      throw new CrmError(402, 'refund_refused', 'Authorize.net cannot refund this payment. It may be more than 180 days old, which is as far back as it goes. No money went back. Ask an owner about paying the family another way.', { gatewayCode: '54' });
    }
    const said = err instanceof CrmError ? err.message : '';
    throw new CrmError(402, 'refund_refused', `Authorize.net did not accept the refund. No money went back. ${said}`.trim(), { gatewayCode: answered?.gatewayCode });
  }

  // Bank refunds are approved, and then reviewed before they are sent. A failed look changes nothing.
  if (kind === 'refund' && payment!.kind === 'bank') {
    const now = await fetchTransactionDetails(env, { merchantLocationId, transactionId }, deps).catch(() => null);
    if (now && refundStage(now.status) === 'reviewed') return holdForReview(transactionId);
  }

  // The money has moved. Nothing below may turn that into an error.
  let recorded = false;
  try {
    const claim = { idempotency_key: claimKey, kind, invoice_number: invoiceNumber, detail: held.detail };
    await pool.query(
      `update billing_gateway_claims set status = 'approved', gateway_trans_id = $2, updated_at = now() where idempotency_key = $1`,
      [claimKey, transactionId],
    );
    await withTx(pool, client => finishRefund(client, claim, { transactionId, on }));
    recorded = true;
  } catch (err) {
    console.error(JSON.stringify({ event: 'refund_ledger_write_failed', claimKey, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
  }
  const receipt = await emailRefundReceipt(pool, input.followUp, paid, { kind, amountCents, on, invoiceNumber, claimKey });
  return {
    status: 201,
    body: {
      refunded: true, type: kind, amountCents, remainingCents: held.left - linesTotal(held.detail.lines),
      transactionId, recorded, duplicate: false, receipt,
    },
  };
}
