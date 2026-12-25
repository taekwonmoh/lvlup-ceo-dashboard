/**
 * Which stored row an export row already is. Pure.
 *
 * A payment's id has its transaction number in it when the export had one, and otherwise its
 * invoice, date, and amount. Once a file fills in the number, the same payment comes back
 * under another id. Without pairing, a refresh would add it a second time.
 */
export type PaymentIdentity = {
  /** gymdesk_ref. */
  key: string;
  locationId: string;
  invoiceRef?: string | null;
  txnRef?: string | null;
  scheduledOn?: string | null;
  paidOn: string;
  amountCents: number;
};

const plain = (value: string | null | undefined) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const txnKey = (row: PaymentIdentity) => (plain(row.txnRef) ? `${row.locationId}|${plain(row.txnRef)}` : '');
const billKey = (row: PaymentIdentity) => (plain(row.invoiceRef) ? `${row.locationId}|${plain(row.invoiceRef)}|${row.scheduledOn || row.paidOn}|${row.amountCents}` : '');

/** Incoming id to stored id, one to one. An incoming row that is new is not in the answer. */
export function pairPayments(stored: PaymentIdentity[], incoming: PaymentIdentity[]): Map<string, string> {
  const pairs = new Map<string, string>();
  const free = new Set(stored.map(row => row.key));
  for (const row of incoming) if (free.delete(row.key)) pairs.set(row.key, row.key);
  const list = (keyOf: (row: PaymentIdentity) => string) => {
    const found = new Map<string, PaymentIdentity[]>();
    for (const row of stored) if (keyOf(row) && free.has(row.key)) found.set(keyOf(row), [...(found.get(keyOf(row)) || []), row]);
    return found;
  };
  const byTxn = list(txnKey);
  const byBill = list(billKey);
  const take = (rows: PaymentIdentity[] | undefined, fits: (row: PaymentIdentity) => boolean) => rows?.find(row => free.has(row.key) && fits(row));
  for (const row of incoming) {
    if (pairs.has(row.key)) continue;
    // One card charge can pay several invoices, so the same invoice is looked for first.
    const same = take(byTxn.get(txnKey(row)), other => billKey(other) === billKey(row)) || take(byTxn.get(txnKey(row)), other => !billKey(other) || !billKey(row) || other.amountCents === row.amountCents)
      // Two different transaction numbers are two payments, whatever the invoice says.
      || take(byBill.get(billKey(row)), other => !txnKey(other) || !txnKey(row));
    if (!same) continue;
    free.delete(same.key);
    pairs.set(row.key, same.key);
  }
  return pairs;
}

/** A shop row's id without the row number it had in its file, which is different in every export. */
const shopBase = (ref: string) => ref.replace(/:\d+$/, '');

/** Incoming shop row id to stored id: the same person, day, and item, in the order they are listed. */
export function pairShopRows(stored: string[], incoming: string[]): Map<string, string> {
  const pairs = new Map<string, string>();
  const free = new Set(stored);
  for (const ref of incoming) if (free.delete(ref)) pairs.set(ref, ref);
  const byBase = new Map<string, string[]>();
  for (const ref of stored) if (free.has(ref)) byBase.set(shopBase(ref), [...(byBase.get(shopBase(ref)) || []), ref]);
  for (const ref of incoming) {
    if (pairs.has(ref)) continue;
    const same = byBase.get(shopBase(ref))?.shift();
    if (same) pairs.set(ref, same);
  }
  return pairs;
}
