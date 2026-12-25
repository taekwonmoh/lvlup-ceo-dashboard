/**
 * Reading transactions back from Authorize.net: one transaction's status, and the settled
 * batches. Read only. Nothing here charges, refunds, or voids.
 *
 * Each of the six accounts must have the Transaction Details API turned on by an
 * Authorize.net administrator, or these reads are refused.
 */
import {
  merchantCredentials, postAuthNet, resolveReadGateway,
  type OriginalPayment, type ProfileReadEnv, type SubmitChargeDeps, type SubmitChargeEnv,
} from './authorize.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';

export type ReportEnv = ProfileReadEnv & SubmitChargeEnv;

export const REPORTS_OFF_MESSAGE =
  'Authorize.net does not let the CRM look up payments for this school yet. An Authorize.net administrator can turn it on under Account, Settings, Security Settings, General Security Settings, Transaction Details API.';

async function report(
  env: ReportEnv, merchantLocationId: string, name: string, fields: Record<string, unknown>, deps: SubmitChargeDeps,
): Promise<Record<string, any>> {
  const target = resolveReadGateway(env);
  const creds = merchantCredentials(env, merchantLocationId);
  if (!creds.apiLoginId || !creds.transactionKey) {
    throw new CrmError(500, 'gateway_credentials_missing', 'This school is not connected to Authorize.net.');
  }
  const doFetch = deps.fetch || globalThis.fetch;
  const answer = await postAuthNet(doFetch, target, {
    [name]: { merchantAuthentication: { name: creds.apiLoginId, transactionKey: creds.transactionKey }, ...fields },
  }, 'report') as Record<string, any>;
  if (answer?.messages?.resultCode === 'Ok') return answer;
  const first = answer?.messages?.message?.[0] || {};
  const code = String(first.code || 'unknown');
  if (code === 'E00011') throw new CrmError(409, 'reports_not_allowed', REPORTS_OFF_MESSAGE);
  throw new CrmError(502, 'report_failed', String(first.text || 'Authorize.net did not answer.'), { gatewayCode: code });
}

/** A JSON list with one entry may arrive as the entry itself, or under its element name. */
function listOf(value: any, name: string): any[] {
  const inner = value && !Array.isArray(value) && name in value ? value[name] : value;
  if (inner == null) return [];
  return Array.isArray(inner) ? inner : [inner];
}

export type TransactionDetails = {
  transactionId: string;
  /** The transaction this one refunds, voids, or returns. */
  refTransId: string | null;
  /** Authorize.net's own word, such as settledSuccessfully. */
  status: string;
  amountCents: number | null;
  invoiceNumber: string | null;
  payment: OriginalPayment | null;
  /** Bank returns that Authorize.net has attached to this payment. */
  returnedItems: Array<{ id: string; reason: string; /** The day the bank took it back, America/Chicago. */ on: string | null }>;
};

function centsOf(value: unknown): number | null {
  const amount = Number(value);
  return value == null || !Number.isFinite(amount) ? null : Math.round(Math.abs(amount) * 100);
}

function returnedOn(item: any): string | null {
  const utc = String(item.dateUTC || '');
  const at = new Date(/Z$|[+-]\d\d:?\d\d$/.test(utc) ? utc : utc + 'Z');
  if (utc && !Number.isNaN(at.getTime())) return chicagoToday(at);
  return String(item.dateLocal || '').match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? null;
}

function paymentOf(payment: any): OriginalPayment | null {
  const digits = String(payment?.creditCard?.cardNumber || '').match(/(\d{4})$/);
  if (digits) return { kind: 'card', last4: digits[1] };
  const bank = payment?.bankAccount;
  if (!bank?.accountNumber) return null;
  return {
    kind: 'bank',
    accountType: bank.accountType ? String(bank.accountType) : null,
    maskedRouting: String(bank.routingNumber || ''),
    maskedAccount: String(bank.accountNumber),
    holder: String(bank.nameOnAccount || ''),
  };
}

export async function fetchTransactionDetails(
  env: ReportEnv, input: { merchantLocationId: string; transactionId: string }, deps: SubmitChargeDeps = {},
): Promise<TransactionDetails> {
  const answer = await report(env, input.merchantLocationId, 'getTransactionDetailsRequest', { transId: input.transactionId }, deps);
  const txn = answer.transaction || {};
  return {
    transactionId: String(txn.transId || input.transactionId),
    refTransId: txn.refTransId && String(txn.refTransId) !== '0' ? String(txn.refTransId) : null,
    status: String(txn.transactionStatus || ''),
    amountCents: centsOf(txn.settleAmount ?? txn.authAmount),
    invoiceNumber: txn.order?.invoiceNumber ? String(txn.order.invoiceNumber) : null,
    payment: paymentOf(txn.payment),
    returnedItems: listOf(txn.returnedItems, 'returnedItem')
      .filter(item => item?.id)
      .map(item => ({ id: String(item.id), reason: String(item.description || item.code || ''), on: returnedOn(item) })),
  };
}

/**
 * Where a refund stands, from its own transaction status. Under Review and Failed Review are
 * for bank refunds. "other" is a word that does not say whether the money went.
 */
export function refundStage(status: string): 'sent' | 'reviewed' | 'stopped' | 'other' {
  if (['refundPendingSettlement', 'refundSettledSuccessfully', 'approvedReview'].includes(status)) return 'sent';
  if (['FDSPendingReview', 'FDSAuthorizedPendingReview', 'underReview'].includes(status)) return 'reviewed';
  return ['declined', 'voided', 'expired', 'failedReview'].includes(status) ? 'stopped' : 'other';
}

export type SettledBatch = { batchId: string; settledAt: string | null };

/** Batches settled in a window. Authorize.net allows at most 31 days in one request. */
export async function fetchSettledBatches(
  env: ReportEnv, input: { merchantLocationId: string; from: Date; to: Date }, deps: SubmitChargeDeps = {},
): Promise<SettledBatch[]> {
  const stamp = (date: Date) => date.toISOString().slice(0, 19) + 'Z';
  const answer = await report(env, input.merchantLocationId, 'getSettledBatchListRequest', {
    includeStatistics: false, firstSettlementDate: stamp(input.from), lastSettlementDate: stamp(input.to),
  }, deps);
  return listOf(answer.batchList, 'batch').filter(batch => batch?.batchId).map(batch => ({
    batchId: String(batch.batchId), settledAt: batch.settlementTimeUTC ? String(batch.settlementTimeUTC) : null,
  }));
}

export type ListedTransaction = { transactionId: string; status: string; invoiceNumber: string | null; hasReturnedItems: boolean };

const PAGE = 1000;

/** Every page of a transaction list. `total` is how many Authorize.net says there are, when it says. */
async function readList(
  env: ReportEnv, merchantLocationId: string, name: string, which: Record<string, unknown>, deps: SubmitChargeDeps,
): Promise<{ rows: ListedTransaction[]; total: number }> {
  const rows: ListedTransaction[] = [];
  for (let page = 1; ; page += 1) {
    const answer = await report(env, merchantLocationId, name, {
      ...which,
      sorting: { orderBy: 'id', orderDescending: false },
      paging: { limit: PAGE, offset: page },
    }, deps);
    const found = listOf(answer.transactions, 'transaction');
    rows.push(...found.map(txn => ({
      transactionId: String(txn.transId || ''),
      status: String(txn.transactionStatus || ''),
      invoiceNumber: txn.invoiceNumber ? String(txn.invoiceNumber) : null,
      hasReturnedItems: txn.hasReturnedItems === true || txn.hasReturnedItems === 'true',
    })));
    if (found.length < PAGE) return { rows, total: Number(answer.totalNumInResultSet) || 0 };
  }
}

export async function fetchBatchTransactions(
  env: ReportEnv, input: { merchantLocationId: string; batchId: string }, deps: SubmitChargeDeps = {},
): Promise<ListedTransaction[]> {
  return (await readList(env, input.merchantLocationId, 'getTransactionListRequest', { batchId: input.batchId }, deps)).rows;
}

const DAY_MS = 86_400_000;

/**
 * Everything Authorize.net has under one of our invoice numbers, for a refund whose answer was
 * lost. A refund moves from held to unsettled to a settled batch, so the lists are read in that
 * order and it cannot slip between them. A list that is not whole is an error, never "not there".
 */
export async function findByInvoice(
  env: ReportEnv, input: { merchantLocationId: string; invoiceNumber: string; sentAt: Date }, deps: SubmitChargeDeps = {},
): Promise<ListedTransaction[]> {
  const { merchantLocationId } = input;
  const found: ListedTransaction[] = [];
  const look = async (name: string, which: Record<string, unknown>) => {
    const { rows, total } = await readList(env, merchantLocationId, name, which, deps);
    if (total > rows.length) throw new CrmError(502, 'report_incomplete', 'Authorize.net did not send its whole list.');
    found.push(...rows.filter(row => row.invoiceNumber === input.invoiceNumber));
  };
  // The reference calls the first one Get Held Transaction List. It is the same request with a status.
  await look('getUnsettledTransactionListRequest', { status: 'pendingApproval' });
  await look('getUnsettledTransactionListRequest', {});
  // A held refund is approved within days or never, so it has settled well inside one 30-day request.
  const from = input.sentAt.getTime() - DAY_MS;
  const to = new Date(Math.min(Date.now(), from + 30 * DAY_MS));
  for (const batch of await fetchSettledBatches(env, { merchantLocationId, from: new Date(from), to }, deps)) {
    await look('getTransactionListRequest', { batchId: batch.batchId });
  }
  return found;
}
