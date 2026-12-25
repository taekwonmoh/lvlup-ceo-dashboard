/**
 * Which stored row an export row already is. Pure.
 *
 * GymDesk gives a payment no number of its own. Its invoice can be shared by a family, its
 * transaction can pay several invoices, and either can be blank. So rows are paired one to one,
 * surest first, and never across two different member numbers or two different transactions.
 *
 * PAYMENT_PASSES is the one list of rules. pairPayments uses it for a school refresh and
 * gymdesk-history-sql.ts writes it as SQL for the history files, so the two cannot disagree
 * about which payment is which.
 */
import { WAITING } from './gymdesk-history-files.ts';

/** GymDesk took a payment from somebody it has no member number for. Kept apart from every real number. */
export const NO_MEMBER = 'no-number';

/** GymDesk's words for a payment whose money moved, given back or not. */
export const MONEY_WORDS = ['paid', 'settled', 'approved', 'captured', 'success', 'succeeded', 'charged', 'refunded'];

/** Two payments on one invoice number further apart than this are two payments: GymDesk uses numbers again. */
export const NEAR_DAYS = 45;

export type PaymentIdentity = {
  /** gymdesk_ref. */
  key: string;
  locationId: string;
  memberId?: string | null;
  status?: string | null;
  invoiceRef?: string | null;
  txnRef?: string | null;
  scheduledOn?: string | null;
  paidOn: string;
  amountCents: number;
  totalCents?: number | null;
  description?: string | null;
};

/** What a side must have to be looked at in a pass. */
export type Need = 'ord' | 'noOrd' | 'txn' | 'noTxn' | 'inv' | 'noInv' | 'who' | 'money' | 'waiting';

/**
 * Rows with the same `on` values are paired in order. With `sure`, only when the rows on each
 * side are all alike (person, status, transaction, amount), so there is nothing to guess.
 */
export type Pass<Field extends string = string> = { on: Field[]; sure?: boolean; stored?: Need[]; incoming?: Need[] };

export type PaymentField = 'txn' | 'inv' | 'who' | 'status' | 'amount' | 'total' | 'due' | 'paid' | 'note';

type Sides = { stored?: Need[]; incoming?: Need[] };

/** One pass for each of the sides given. */
export const passes = <F extends string>(on: F[], sides: Sides[], sure = false): Pass<F>[] =>
  sides.map(side => ({ on, sure, stored: side.stored || [], incoming: side.incoming || [] }));

const adding = (sides: Sides[], stored: Need[], incoming: Need[]) =>
  sides.map(side => ({ stored: [...(side.stored || []), ...stored], incoming: [...(side.incoming || []), ...incoming] }));

/** The same sides for money on both, then for a bill that was waiting and is now paid. */
export const paidNow = (sides: Sides[]): Sides[] => [...adding(sides, ['money'], ['money']), ...adding(sides, ['waiting'], ['money'])];

/** Those first, then whatever the two statuses are. */
export const byKind = (sides: Sides[]): Sides[] => [...paidNow(sides), ...sides];

/** Paired by invoice only where a transaction number is missing on one side. Two numbers are two payments. */
export const BY_INVOICE: Sides[] = [{ stored: ['inv', 'noTxn'] }, { stored: ['inv', 'txn'], incoming: ['noTxn'] }];

const TXN: Sides[] = [{ stored: ['txn'] }];
const BARE: Sides[] = [{ stored: ['noInv', 'noTxn'], incoming: ['noInv', 'noTxn'] }];

export const PAYMENT_PASSES: Pass<PaymentField>[] = [
  // The very same row.
  ...passes<PaymentField>(['txn', 'inv', 'who', 'status', 'amount', 'total', 'due', 'paid', 'note'], [{}]),
  // The same charge, invoice, and person. A status that changed comes after every one that did not.
  ...passes<PaymentField>(['txn', 'inv', 'who', 'status', 'amount', 'note'], TXN),
  ...passes<PaymentField>(['txn', 'inv', 'who', 'status', 'amount', 'total'], TXN),
  ...passes<PaymentField>(['txn', 'inv', 'who', 'status', 'amount'], TXN),
  ...passes<PaymentField>(['txn', 'inv', 'who', 'amount', 'note'], TXN),
  ...passes<PaymentField>(['txn', 'inv', 'who', 'amount'], TXN),
  ...passes<PaymentField>(['txn', 'inv', 'who'], [{ stored: ['txn', 'inv'] }], true),
  // The same bill, where one side has no transaction number yet.
  ...passes<PaymentField>(['inv', 'who', 'due', 'amount', 'status', 'note'], BY_INVOICE),
  ...passes<PaymentField>(['inv', 'who', 'due', 'amount', 'status', 'total'], BY_INVOICE),
  ...passes<PaymentField>(['inv', 'who', 'due', 'amount', 'status'], BY_INVOICE),
  ...passes<PaymentField>(['inv', 'who', 'paid', 'amount', 'status'], BY_INVOICE),
  ...passes<PaymentField>(['inv', 'who', 'due', 'amount', 'note'], paidNow(BY_INVOICE), true),
  ...passes<PaymentField>(['inv', 'who', 'due', 'amount'], paidNow(BY_INVOICE), true),
  ...passes<PaymentField>(['inv', 'who', 'paid', 'amount'], paidNow(BY_INVOICE), true),
  // Moved to another day, or its amount changed.
  ...passes<PaymentField>(['inv', 'who', 'amount'], paidNow(BY_INVOICE), true),
  ...passes<PaymentField>(['inv', 'who', 'due'], paidNow(BY_INVOICE), true),
  ...passes<PaymentField>(['inv', 'who', 'due', 'amount'], BY_INVOICE, true),
  ...passes<PaymentField>(['inv', 'who', 'paid', 'amount'], BY_INVOICE, true),
  ...passes<PaymentField>(['inv', 'who', 'amount'], [{ stored: ['inv', 'noTxn', 'waiting'] }], true),
  // One side does not say who. Never when both do and they differ.
  ...passes<PaymentField>(['txn', 'inv', 'amount'], [{ stored: ['txn', 'inv'] }], true),
  ...passes<PaymentField>(['txn', 'who', 'amount'], [{ stored: ['txn', 'noInv'] }, { stored: ['txn'], incoming: ['noInv'] }], true),
  ...passes<PaymentField>(['txn', 'amount'], [{ stored: ['txn', 'noInv'] }, { stored: ['txn'], incoming: ['noInv'] }], true),
  ...passes<PaymentField>(['inv', 'due', 'amount', 'status'], BY_INVOICE, true),
  ...passes<PaymentField>(['inv', 'due', 'amount'], byKind(BY_INVOICE), true),
  // Neither number at all, so the person, the day, and the amount are everything there is.
  ...passes<PaymentField>(['who', 'due', 'amount', 'status', 'note'], BARE),
  ...passes<PaymentField>(['who', 'due', 'amount', 'status'], BARE),
  ...passes<PaymentField>(['who', 'due', 'amount'], byKind([{ stored: ['noInv', 'noTxn', 'who'], incoming: ['noInv', 'noTxn'] }]), true),
  // Stored with neither number, and the export has them now.
  ...passes<PaymentField>(['who', 'due', 'amount'], byKind([{ stored: ['noInv', 'noTxn', 'who'] }, { stored: ['noInv', 'txn', 'who'], incoming: ['noTxn'] }]), true),
];

type Facts = Record<PaymentField, string> & { money: boolean; waiting: boolean; key: string; day: number };

const plain = (value: string | null | undefined) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

function factsOf(row: PaymentIdentity): Facts {
  const status = String(row.status || '').toLowerCase();
  const who = String(row.memberId || '').trim();
  return {
    key: row.key, txn: plain(row.txnRef), inv: plain(row.invoiceRef), who: who === NO_MEMBER ? '' : who, status, amount: String(row.amountCents), total: row.totalCents == null ? '' : String(row.totalCents),
    due: row.scheduledOn || row.paidOn, paid: row.paidOn, note: String(row.description || '').trim().replace(/\s+/g, ' ').toLowerCase(),
    money: MONEY_WORDS.includes(status), waiting: WAITING.includes(status), day: Date.parse(`${row.paidOn}T00:00:00Z`) / 86_400_000,
  };
}

/** paymentFitsSql in gymdesk-history-sql.ts says the same in SQL. */
function fits(stored: Facts, row: Facts): boolean {
  if (stored.who && row.who && stored.who !== row.who) return false;
  if (stored.txn && row.txn) return stored.txn === row.txn;
  // A try that failed does not undo a payment that went through under another number.
  if (stored.money && row.status && !row.money && stored.txn !== row.txn) return false;
  return !(stored.money && row.money && Math.abs(stored.day - row.day) > NEAR_DAYS);
}

function has(row: Facts, needs: Need[]): boolean {
  return needs.every(need => (need === 'txn' ? row.txn : need === 'noTxn' ? !row.txn : need === 'inv' ? row.inv : need === 'noInv' ? !row.inv : need === 'who' ? row.who : need === 'money' ? row.money : need === 'waiting' ? row.waiting : true));
}

const alike = (rows: Facts[]) => new Set(rows.map(row => [row.who, row.status, row.txn, row.amount].join('|'))).size === 1;

/**
 * Incoming id to stored id, one to one. An incoming row that is new is not in the answer,
 * unless a different payment already has its id. Then it is given one nobody has.
 */
export function pairPayments(stored: PaymentIdentity[], incoming: PaymentIdentity[]): Map<string, string> {
  const pairs = new Map<string, string>();
  for (const school of new Set(incoming.map(row => row.locationId))) {
    let held = stored.filter(row => row.locationId === school).map(factsOf);
    let coming = incoming.filter(row => row.locationId === school).map(factsOf);
    for (const pass of PAYMENT_PASSES) {
      if (!held.length || !coming.length) break;
      const group = (rows: Facts[], needs: Need[] = []) => {
        const found = new Map<string, Facts[]>();
        for (const row of rows) {
          if (!has(row, needs)) continue;
          const key = pass.on.map(field => row[field]).join('\u0001');
          const same = found.get(key);
          if (same) same.push(row); else found.set(key, [row]);
        }
        return found;
      };
      const here = group(held, pass.stored);
      const used = new Set<Facts>();
      for (const [key, rows] of group(coming, pass.incoming)) {
        const others = here.get(key);
        if (!others || (pass.sure && !(alike(rows) && alike(others)))) continue;
        for (let n = 0; n < Math.min(rows.length, others.length); n++) {
          if (!fits(others[n], rows[n])) continue;
          pairs.set(rows[n].key, others[n].key);
          used.add(rows[n]).add(others[n]);
        }
      }
      if (used.size) { held = held.filter(row => !used.has(row)); coming = coming.filter(row => !used.has(row)); }
    }
  }
  const taken = new Set([...stored.map(row => row.key), ...incoming.map(row => row.key)]);
  const inUse = new Set(stored.map(row => row.key));
  for (const row of incoming) {
    if (pairs.has(row.key) || !inUse.has(row.key)) continue;
    let copy = 2;
    while (taken.has(`${row.key}~${copy}`)) copy += 1;
    taken.add(`${row.key}~${copy}`);
    pairs.set(row.key, `${row.key}~${copy}`);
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
