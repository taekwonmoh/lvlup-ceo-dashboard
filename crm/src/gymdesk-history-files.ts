/**
 * Reads GymDesk's own payments and Sales files for the payment history. Pure: text in, rows
 * out. Nothing here opens a file or a database.
 *
 * A column this does not know stops the read and is listed, because a guessed column would
 * put wrong money in the history. The person running it can then say what the column is
 * (`map`), leave it out (`ignore`), or say the file does not have one (`without`).
 */
import { createHash } from 'node:crypto';
import { parseTable } from './gymdesk.ts';
import { parseMoneyCents, paymentStatus } from './gymdesk-export.ts';

export type HistorySource = 'payments' | 'sales' | 'sales_direct' | 'sales_online';

export type SaleItem = { name: string; sku: string; qty: number; amountCents: number | null };

export type HistoryRow = {
  rowNo: number;
  /** This file and row. Which payment or order here it is gets worked out when it is loaded. */
  ref: string;
  memberId: string;
  personName: string;
  paidOn: string;
  scheduledOn: string | null;
  invoiceRef: string;
  txnRef: string;
  status: string;
  amountCents: number;
  taxCents: number | null;
  feeCents: number | null;
  totalCents: number;
  refundedCents: number | null;
  methodLabel: string;
  billedTo: string;
  description: string;
  category: string;
  sale: null | {
    orderNumber: string;
    /** Chicago wall clock, "2026-12-01 16:05". Null when the file only has a day. */
    soldAt: string | null;
    soldBy: string;
    channel: string;
    discountCode: string;
    discountCents: number | null;
    email: string;
    items: SaleItem[];
  };
};

export type NotLoaded = { row: number; reason: string };

export type HistoryFile = {
  id: string;
  locationId: string;
  source: HistorySource;
  exportedOn: string;
  completeThrough: string;
  firstOn: string | null;
  totalCents: number;
  rows: HistoryRow[];
  notLoaded: NotLoaded[];
  /** Bills that were not due yet. They are not history, and billing reads a payment dated after a school's start as proof its payments are here. */
  notDue: number;
  /** Which column was read as what, for the person to look over. */
  columns: Array<{ header: string; field: string }>;
};

/** GymDesk's words for a bill nobody has paid yet. */
export const WAITING = ['scheduled', 'pending', 'overdue', 'upcoming'];

export type HeaderChoices = { map?: Record<string, string>; ignore?: string[]; without?: string[] };

/** The columns are not what was expected. The message lists every one, so it can be fixed in one go. */
export class HeaderProblem extends Error {}

type FieldSpec = { names: string[]; need: boolean };

const PAYMENT_FIELDS: Record<string, FieldSpec> = {
  scheduled: { names: ['scheduled', 'scheduled on', 'scheduled date'], need: true },
  charged: { names: ['charge date', 'charged on', 'paid on', 'payment date'], need: true },
  member_id: { names: ['member id', 'student id', 'gymdesk member id'], need: true },
  customer: { names: ['name', 'member', 'member name'], need: true },
  description: { names: ['description'], need: true },
  invoice: { names: ['invoice', 'invoice number', 'invoice no'], need: true },
  status: { names: ['status', 'payment status'], need: true },
  method: { names: ['type', 'method', 'payment method', 'payment type'], need: true },
  amount: { names: ['amount'], need: true },
  tax: { names: ['tax', 'sales tax'], need: true },
  fee: { names: ['processing fee', 'card fee', 'fee'], need: true },
  total: { names: ['total', 'total paid'], need: true },
  refunded: { names: ['refunded', 'refund', 'refunded amount', 'amount refunded'], need: true },
  billed_to: { names: ['billed to'], need: true },
  transaction: { names: ['transaction id', 'transaction number', 'transaction'], need: true },
  category: { names: ['income category', 'payment class'], need: false },
};

const SALE_FIELDS: Record<string, FieldSpec> = {
  order: { names: ['order', 'order id', 'order number', 'order no', 'sale id', 'sale number', 'receipt', 'receipt number'], need: false },
  invoice: { names: ['invoice', 'invoice number', 'invoice no'], need: false },
  customer: { names: ['customer', 'customer name', 'name', 'member', 'member name', 'buyer', 'purchased by'], need: true },
  billed_to: { names: ['billed to'], need: false },
  member_id: { names: ['member id', 'customer id', 'student id', 'gymdesk member id'], need: false },
  email: { names: ['email', 'customer email', 'email address'], need: false },
  date: { names: ['date', 'date time', 'sale date', 'order date', 'sold on', 'purchase date', 'purchased on', 'charge date', 'created', 'created on'], need: true },
  time: { names: ['time', 'sale time', 'order time'], need: false },
  // The day of an order nobody has paid yet.
  scheduled: { names: ['scheduled', 'scheduled on', 'scheduled date'], need: false },
  // GymDesk shows who sold it on its screen and leaves it out of the export.
  staff: { names: ['staff', 'staff member', 'sold by', 'employee', 'cashier', 'processed by'], need: false },
  channel: { names: ['channel', 'sales channel', 'order type', 'sale type', 'source'], need: false },
  discount_code: { names: ['discount code', 'coupon', 'coupon code', 'promo code'], need: true },
  discount: { names: ['discount', 'discount amount'], need: false },
  method: { names: ['method', 'payment method', 'payment type', 'type', 'paid with', 'tender'], need: true },
  transaction: { names: ['transaction', 'transaction id', 'transaction number', 'transaction no'], need: true },
  items: { names: ['items', 'item', 'item name', 'products', 'product', 'product name', 'line items', 'items purchased', 'description'], need: true },
  sku: { names: ['sku', 'item sku', 'product sku'], need: false },
  qty: { names: ['qty', 'quantity', 'item quantity'], need: false },
  unit_price: { names: ['unit price', 'item price', 'price each'], need: false },
  line_total: { names: ['line total', 'item total', 'item amount'], need: false },
  amount: { names: ['subtotal', 'sub total', 'amount'], need: false },
  tax: { names: ['tax', 'sales tax'], need: false },
  fee: { names: ['processing fee', 'card fee', 'fee'], need: false },
  total: { names: ['total', 'order total', 'total paid', 'grand total'], need: true },
  refunded: { names: ['refunded', 'refund', 'refunded amount', 'amount refunded'], need: false },
  status: { names: ['status', 'payment status', 'order status', 'paid refunded'], need: true },
};

/** Columns GymDesk is known to have that the history does not need. */
const NOT_NEEDED = ['gl code', 'department code', 'venue code', 'location', 'school', 'phone', 'customer phone', 'sign up channel'];

/** "Invoice #" and "invoice_number" read the same. */
export function headerKey(value: string): string {
  return String(value || '').replace(/^\uFEFF/, '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export const fieldNames = (source: HistorySource) => Object.keys(source === 'payments' ? PAYMENT_FIELDS : SALE_FIELDS);

function readHeader(cells: string[], source: HistorySource, choices: HeaderChoices): Map<string, number> {
  const fields = source === 'payments' ? PAYMENT_FIELDS : SALE_FIELDS;
  const chosen = new Map(Object.entries(choices.map || {}).map(([header, field]) => [headerKey(header), field]));
  const ignored = new Set([...(choices.ignore || []).map(headerKey), ...(source === 'payments' ? NOT_NEEDED : [...NOT_NEEDED, 'income category'])]);
  const without = new Set(choices.without || []);
  const problems: string[] = [];
  const at = new Map<string, number>();
  const unknown: string[] = [];
  for (const field of [...chosen.values(), ...without]) if (!fields[field]) problems.push(`"${field}" is not a field. The fields are: ${Object.keys(fields).join(', ')}.`);
  for (const header of chosen.keys()) if (!cells.some(cell => headerKey(cell) === header)) problems.push(`The file has no column "${header}" to map.`);
  cells.forEach((cell, index) => {
    const key = headerKey(cell);
    // A map wins over ignoring, and ignoring wins over the names known here.
    if (!chosen.has(key) && ignored.has(key)) return;
    const field = chosen.get(key) || Object.keys(fields).find(name => fields[name].names.includes(key));
    if (!field) { unknown.push(cell.trim() || `(column ${index + 1} has no name)`); return; }
    if (at.has(field)) problems.push(`Two columns look like ${field}: "${cells[at.get(field)!].trim()}" and "${cell.trim()}". Map or ignore one of them.`);
    else at.set(field, index);
  });
  const missing = Object.keys(fields).filter(name => fields[name].need && !at.has(name) && !without.has(name));
  if (unknown.length) problems.push(`Columns this does not know: ${unknown.map(name => `"${name}"`).join(', ')}.`);
  if (missing.length) problems.push(`Columns that are missing: ${missing.map(name => `${name} (looked for ${fields[name].names.map(n => `"${n}"`).join(', ')})`).join('; ')}.`);
  if (problems.length) throw new HeaderProblem(problems.join('\n'));
  return at;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** A day, and the time if there is one, as GymDesk writes them. Null when it is not a date. */
export function readWhen(raw: string): { day: string; time: string | null } | null {
  const text = String(raw || '').trim().replace(/[\u00a0\u202f]/g, ' ').replace(/\s+/g, ' ');
  let year = 0, month = 0, date = 0, rest = '';
  let match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(.*)$/);
  if (match) [year, month, date, rest] = [Number(match[1]), Number(match[2]), Number(match[3]), match[4]];
  else if ((match = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})(?!\d)(.*)$/))) {
    [month, date, year, rest] = [Number(match[1]), Number(match[2]), Number(match[3]), match[4]];
    if (year < 100) year += 2000;
  } else if ((match = text.match(/^(?:[a-z]{3,9},? )?([a-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})(.*)$/i))) {
    month = MONTHS.indexOf(match[1].slice(0, 3).toLowerCase()) + 1;
    [date, year, rest] = [Number(match[2]), Number(match[3]), match[4]];
  } else return null;
  const check = new Date(Date.UTC(year, month - 1, date));
  if (year < 2000 || month < 1 || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== date) return null;
  const day = check.toISOString().slice(0, 10);
  rest = rest.replace(/^(?:t|,| at| @|\s|-)+/i, '').trim();
  if (!rest) return { day, time: null };
  const clock = rest.match(/^(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?\s*(?:([ap])\.?m\.?)?$/i);
  if (!clock) return null;
  let hour = Number(clock[1]);
  if (clock[3]) {
    if (hour < 1 || hour > 12) return null;
    hour = hour % 12 + (clock[3].toLowerCase() === 'p' ? 12 : 0);
  }
  if (hour > 23 || Number(clock[2]) > 59) return null;
  return { day, time: `${String(hour).padStart(2, '0')}:${clock[2]}` };
}

/** One line of text that every table accepts. The database refuses a phone or text link, even inside a word. */
function clean(value: string | undefined, max: number): string {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/(te)(l):|(sm)(s):/gi, '$1$2$3$4 :').replace(/\s+/g, ' ').trim();
  return Array.from(text).slice(0, max).join('').replace(/\p{Surrogate}/gu, '');
}

/** A real card number: the right length, the right first digit, and a check digit that adds up. */
export function looksLikeCard(value: string): boolean {
  for (const run of String(value || '').match(/\d(?:[ -]?\d){12,18}/g) || []) {
    const digits = run.replace(/\D/g, '');
    if (!/^[2-6]/.test(digits)) continue;
    let sum = 0;
    for (let i = 0; i < digits.length; i++) {
      let n = Number(digits[digits.length - 1 - i]);
      if (i % 2) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
      sum += n;
    }
    if (sum % 10 === 0) return true;
  }
  return false;
}

/** "2 x Belt" and "Belt x 2". Anything else is one of the item, under the name GymDesk gave it. */
function readItem(text: string): SaleItem | null {
  let name = clean(text, 400);
  let qty = 1;
  let amountCents: number | null = null;
  const price = name.match(/^(.*\S)\s*(?:[-–—:@]|\s)\s*\(?(\$\s?[\d,]+\.\d{2})\)?$/);
  if (price) { name = price[1].replace(/\s*[-–—:@]$/, ''); amountCents = parseMoneyCents(price[2]); }
  const before = name.match(/^(\d{1,3})\s*[x×]\s+(.+)$/i);
  const after = name.match(/^(.+?)\s+[x×]\s*(\d{1,3})$/i);
  if (before && Number(before[1]) > 0) { qty = Number(before[1]); name = before[2]; }
  else if (after && Number(after[2]) > 0) { qty = Number(after[2]); name = after[1]; }
  name = name.trim();
  return name ? { name, sku: '', qty, amountCents } : null;
}

/** Items share a cell on separate lines, or with a ; or |, or with a comma before the next "2 x". */
export function readItems(cell: string): SaleItem[] {
  const text = String(cell || '');
  const parts = /[\n;|]/.test(text) ? text.split(/[\n;|]+/) : text.split(/,\s*(?=\d{1,3}\s*[x×]\s)/i);
  return parts.map(readItem).filter((item): item is SaleItem => !!item);
}

const REASONS = {
  card: 'a cell looks like a card number',
  date: 'the date is missing or cannot be read',
  scheduled: 'the scheduled date cannot be read',
  total: 'the total is missing or is not a number',
  money: 'an amount is not a number',
  status: 'the status is blank',
  items: 'no item',
  qty: 'the quantity is not a whole number from 1 to 999',
  future: 'it is dated after the day the file was downloaded',
  group: 'the rows of this order do not agree on its total',
};

class BadRow extends Error {}

function moneyCell(raw: string): number | null {
  const text = raw.trim();
  if (!text || /^(-|–|—|n\/a)$/i.test(text)) return null;
  const cents = parseMoneyCents(text.replace(/^-\s*\$/, '-').replace(/^\$\s*-/, '-'));
  if (cents == null || Math.abs(cents) > 2_000_000_000) throw new BadRow(REASONS.money);
  return cents;
}

type Reader = { row: number; get: (field: string) => string };

function readPayments(rows: Reader[], bad: NotLoaded[]): HistoryRow[] {
  const out: HistoryRow[] = [];
  for (const { row, get } of rows) {
    try {
      const scheduled = get('scheduled') ? readWhen(get('scheduled')) : null;
      if (get('scheduled') && !scheduled) throw new BadRow(REASONS.scheduled);
      const charged = get('charged') ? readWhen(get('charged')) : null;
      const day = charged || scheduled;
      if (!day || (get('charged') && !charged)) throw new BadRow(REASONS.date);
      if (!get('status')) throw new BadRow(REASONS.status);
      const [amount, tax, fee, total, refunded] = ['amount', 'tax', 'fee', 'total', 'refunded'].map(field => moneyCell(get(field)));
      if (total == null && amount == null) throw new BadRow(REASONS.total);
      const totalCents = total ?? amount! + (tax || 0) + (fee || 0);
      out.push({
        rowNo: row, ref: '', memberId: clean(get('member_id'), 60), personName: clean(get('customer'), 200), paidOn: day.day, scheduledOn: scheduled?.day ?? null,
        invoiceRef: clean(get('invoice'), 80), txnRef: clean(get('transaction'), 120), status: paymentStatus(clean(get('status'), 40)),
        // GymDesk's amount is the list price. With none given, what was paid is the best there is.
        amountCents: amount ?? totalCents - (tax || 0) - (fee || 0), taxCents: tax, feeCents: fee, totalCents, refundedCents: refunded,
        methodLabel: clean(get('method'), 80), billedTo: clean(get('billed_to'), 200), description: clean(get('description'), 1000), category: clean(get('category'), 80), sale: null,
      });
    } catch (err) {
      if (!(err instanceof BadRow)) throw err;
      bad.push({ row, reason: err.message });
    }
  }
  return out;
}

type SaleRow = {
  row: number; order: string; txn: string; invoice: string; memberId: string; customer: string; billedTo: string; when: { day: string; time: string | null }; scheduledOn: string | null;
  items: SaleItem[]; amount: number | null; tax: number | null; fee: number | null; total: number; refunded: number | null; status: string;
  method: string; staff: string; channel: string; code: string; discount: number | null; email: string;
};

/** Rows of one order are all paid, or all the same kind of not paid. A try that failed is not part of the order that went through. */
const settled = (status: string) => (['paid', 'approved', 'refunded'].includes(status.toLowerCase()) ? '' : status.toLowerCase());

/** `itemized`: the file has a column that only a row for one item can have. */
function readSales(rows: Reader[], itemized: boolean, source: HistorySource, bad: NotLoaded[]): HistoryRow[] {
  const read: SaleRow[] = [];
  for (const { row, get } of rows) {
    try {
      const scheduled = get('scheduled') ? readWhen(get('scheduled')) : null;
      if (get('scheduled') && !scheduled) throw new BadRow(REASONS.scheduled);
      const when = get('date') ? readWhen([get('date'), get('time')].filter(Boolean).join(' ')) : scheduled;
      if (!when) throw new BadRow(REASONS.date);
      if (!get('status')) throw new BadRow(REASONS.status);
      const items = readItems(get('items'));
      if (!items.length) throw new BadRow(REASONS.items);
      const lineTotal = moneyCell(get('line_total'));
      const unit = moneyCell(get('unit_price'));
      if (items.length === 1) {
        if (get('qty')) {
          const qty = Number(get('qty'));
          if (!Number.isInteger(qty) || qty < 1 || qty > 999) throw new BadRow(REASONS.qty);
          items[0].qty = qty;
        }
        items[0].sku = clean(get('sku'), 80);
        items[0].amountCents = lineTotal ?? (unit == null ? items[0].amountCents : unit * items[0].qty);
      }
      const [amount, tax, fee, refunded, discount] = ['amount', 'tax', 'fee', 'refunded', 'discount'].map(field => moneyCell(get(field)));
      const total = moneyCell(get('total'));
      if (total == null) throw new BadRow(REASONS.total);
      read.push({
        row, order: clean(get('order'), 80), txn: clean(get('transaction'), 120), invoice: clean(get('invoice'), 80), memberId: clean(get('member_id'), 60),
        customer: clean(get('customer'), 200), billedTo: clean(get('billed_to'), 200), when, scheduledOn: scheduled?.day ?? null, items, amount, tax, fee, total, refunded, status: paymentStatus(clean(get('status'), 40)),
        method: clean(get('method'), 80), staff: clean(get('staff'), 120), code: clean(get('discount_code'), 80), discount, email: clean(get('email'), 200).toLowerCase(),
        channel: clean(get('channel'), 40) || (source === 'sales_direct' ? 'Direct' : source === 'sales_online' ? 'Online' : ''),
      });
    } catch (err) {
      if (!(err instanceof BadRow)) throw err;
      bad.push({ row, reason: err.message });
    }
  }
  // A file with a row for each item repeats the order's number, or its invoice and transaction for one person.
  // In GymDesk's own export a row is a whole order with every item in its description, so rows are never joined.
  const orders = new Map<string, SaleRow[]>();
  for (const row of read) {
    const person = `${row.memberId}|${row.customer.toLowerCase()}|${settled(row.status)}`;
    const key = row.order ? `o:${row.order}|${settled(row.status)}` : itemized && (row.invoice || row.txn) ? `i:${row.invoice}|${row.txn}|${person}` : `r:${row.row}`;
    orders.set(key, [...(orders.get(key) || []), row]);
  }
  const out: HistoryRow[] = [];
  for (const group of orders.values()) {
    const first = group[0];
    const sum = (field: 'amount' | 'tax' | 'fee' | 'refunded' | 'discount', whole: boolean) => {
      const values = group.map(row => row[field]).filter((value): value is number => value != null);
      return values.length ? (whole ? values[0] : values.reduce((n, value) => n + value, 0)) : null;
    };
    let whole = true;
    if (group.length > 1) {
      // Either every row repeats the order's total, or every row has its own part of it. Nothing else is safe to add up.
      const prices = group.flatMap(row => row.items).map(item => item.amountCents);
      const priced = prices.every(cents => cents != null);
      const same = group.every(row => row.total === first.total);
      const extras = (row: SaleRow) => (row.tax || 0) + (row.fee || 0) - Math.abs(row.discount || 0);
      const own = (row: SaleRow) => row.items.reduce((n, item) => n + item.amountCents!, 0) + extras(row);
      whole = same && priced && prices.reduce((n: number, cents) => n + cents!, 0) + extras(first) === first.total;
      if (!whole && !(priced ? group.every(row => row.total === own(row)) : !same)) {
        for (const row of group) bad.push({ row: row.row, reason: REASONS.group });
        continue;
      }
    }
    const items = group.flatMap(row => row.items);
    const tax = sum('tax', whole);
    const fee = sum('fee', whole);
    const total = whole ? first.total : group.reduce((n, row) => n + row.total, 0);
    const back = whole ? sum('refunded', true) : group.reduce((n, row) => n + (row.refunded ?? (row.status === 'refunded' ? row.total : 0)), 0);
    out.push({
      rowNo: first.row, ref: '', memberId: first.memberId, personName: first.customer, paidOn: first.when.day, scheduledOn: first.scheduledOn,
      invoiceRef: first.invoice, txnRef: first.txn, status: group.find(row => row.status === 'refunded')?.status ?? first.status, amountCents: sum('amount', whole) ?? total - (tax || 0) - (fee || 0), taxCents: tax, feeCents: fee,
      totalCents: total, refundedCents: back, methodLabel: first.method, billedTo: first.billedTo, category: '',
      description: clean(items.map(item => item.name + (item.qty > 1 ? ` × ${item.qty}` : '')).join(', '), 1000),
      sale: {
        orderNumber: first.order, soldAt: first.when.time ? `${first.when.day} ${first.when.time}` : null, soldBy: first.staff, channel: first.channel,
        discountCode: first.code, discountCents: sum('discount', whole), email: first.email, items,
      },
    });
  }
  return out;
}

const dayBefore = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/**
 * Read one export. `exportedOn` is the day the file was downloaded: more could be paid later
 * that day, so the history is complete through the day before.
 */
export function readHistoryFile(input: { text: string; locationId: string; source: HistorySource; exportedOn: string } & HeaderChoices): HistoryFile {
  const { text, locationId, source, exportedOn } = input;
  const table = parseTable(text);
  if (!table.length) throw new HeaderProblem('The file is empty.');
  const at = readHeader(table[0], source, input);
  const notLoaded: NotLoaded[] = [];
  const readers: Reader[] = [];
  table.slice(1).forEach((cells, index) => {
    const row = index + 2;
    if (cells.some(looksLikeCard)) notLoaded.push({ row, reason: REASONS.card });
    else readers.push({ row, get: field => (at.has(field) ? (cells[at.get(field)!] || '').trim() : '') });
  });
  const read = source === 'payments' ? readPayments(readers, notLoaded) : readSales(readers, ['sku', 'qty', 'unit_price', 'line_total'].some(field => at.has(field)), source, notLoaded);
  const later = read.filter(row => row.paidOn > exportedOn);
  const rows = read.filter(row => row.paidOn <= exportedOn);
  const notDue = later.filter(row => WAITING.includes(row.status.toLowerCase())).length;
  for (const row of later) if (!WAITING.includes(row.status.toLowerCase())) notLoaded.push({ row: row.rowNo, reason: REASONS.future });
  const id = `${locationId}:${source}:${createHash('sha256').update(JSON.stringify([locationId, source, exportedOn, rows, notLoaded])).digest('hex').slice(0, 12)}`;
  for (const row of rows) row.ref = `${source === 'payments' ? 'pay' : 'sale'}:file:${id.split(':')[2]}:${locationId}:${row.rowNo}`;
  notLoaded.sort((a, b) => a.row - b.row);
  return {
    id, locationId, source, exportedOn, completeThrough: dayBefore(exportedOn), rows, notLoaded, notDue,
    firstOn: rows.reduce<string | null>((low, row) => (!low || row.paidOn < low ? row.paidOn : low), null),
    totalCents: rows.reduce((sum, row) => sum + row.totalCents, 0),
    columns: [...at].map(([field, index]) => ({ header: table[0][index].replace(/^\uFEFF/, '').trim(), field })),
  };
}
