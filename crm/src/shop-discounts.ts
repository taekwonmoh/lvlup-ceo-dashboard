/**
 * Pro Shop discounts: the math, in cents. Pure. No database, no clock, no network.
 *
 * One discount per line. A discount is a rule (percent off, dollars off, or free) or one given by
 * hand. The page never sends a price or an amount off for a rule. It says which rule goes on which
 * line, and everything here is worked out from the catalog price.
 *
 *   Free             min(price of one, cap or price of one) x count
 *   Percent          floor(line x percent / 100), then at most cap x count. Rounds down.
 *   Dollars a piece  min(price of one, amount) x count
 *   Dollars a sale   min(amount, the lines it is on), once per sale, shared so the parts add up
 *   By hand          the same, and dollars by hand come off the one line
 *
 * Sales tax is worked out once on what is left of the taxable lines, as the register does today.
 * A sale has no card fee.
 */
import { holdsCardNumber } from './card-guard.ts';
import { CrmError } from './errors.ts';
import { splitCents, spreadTaxAndFee } from './payments-ledger.ts';
import { shopTaxCents } from './tax.ts';

export type DiscountKind = 'percent' | 'amount' | 'comp';

/** What the page asks for on one line. `line` is the place in the lines as sent. */
export type DiscountAsk = {
  line: number;
  ruleId?: string;
  manual?: { kind: 'percent' | 'amount' | 'free'; percent?: number; amountCents?: number };
  reason?: string;
  /** "Give another anyway." Only for a login on the list of who may give by hand, with a reason. */
  overLimit?: boolean;
};

/** What a line shows about its discount. */
export type LineDiscount = { ruleId: string | null; name: string; code: string | null; kind: string; offCents: number; reason: string | null };

/** One row of shop_discount_uses, before it is written. */
export type UseLine = {
  stockLine: number; itemId: string | null; customOrderId: string | null; refId: string; description: string;
  itemName: string; variant: string; qty: number; listUnitCents: number; listCents: number; offCents: number; paidCents: number;
  ruleId: string | null; ruleName: string; code: string | null; kind: string; reason: string | null; overLimit?: boolean;
};

/**
 * The numbers of one discount. `key` says which lines share it: a rule id, or a key of its own for a
 * discount by hand. `per` is piece, sale (shared once over every line with this key), or line.
 */
export type Picked = {
  key: string;
  kind: DiscountKind;
  percent?: number | null;
  amountCents?: number | null;
  per?: 'piece' | 'sale' | 'line' | null;
  /** The most one piece can have taken off. */
  capCents?: number | null;
};

export const MANUAL_NAMES: Record<DiscountKind, string> = { comp: 'Free item', percent: 'Discount', amount: 'Discount' };

/** Every refusal says that no money moved. */
export const badDiscount = (message: string, code = 'bad_discount', status = 400) => new CrmError(status, code, `${message} Nothing was charged.`);

const whole = (value: unknown) => Number.isInteger(value) && (value as number) >= 0;

/** The amount off one line for a discount that works line by line. Never more than the line. */
export function lineOff(pick: Picked, unitCents: number, qty: number): number {
  if (!whole(unitCents) || !whole(qty) || !qty || !unitCents) return 0;
  const list = unitCents * qty;
  const cap = pick.capCents == null ? null : Math.max(0, Math.floor(pick.capCents));
  if (pick.kind === 'comp') return Math.min(unitCents, cap ?? unitCents) * qty;
  if (pick.kind === 'percent') {
    const percent = Math.max(0, Math.min(100, Math.floor(Number(pick.percent) || 0)));
    const off = Math.floor((list * percent) / 100);
    return Math.min(list, cap == null ? off : Math.min(off, cap * qty));
  }
  const amount = Math.max(0, Math.floor(Number(pick.amountCents) || 0));
  if (pick.per === 'piece') return Math.min(unitCents, amount) * qty;
  if (pick.per === 'line') return Math.min(list, amount);
  return 0;
}

/**
 * The amount off every line. picks[n] is the discount on line n, or null. Lines that share the key of
 * a dollars-off-the-sale discount share one amount, however many of them name it.
 */
export function offsFor(lines: Array<{ unitCents: number; qty: number }>, picks: Array<Picked | null>): number[] {
  const offs = lines.map((line, index) => {
    const pick = picks[index];
    return pick && !(pick.kind === 'amount' && pick.per === 'sale') ? lineOff(pick, line.unitCents, line.qty) : 0;
  });
  const shared = new Map<string, number[]>();
  picks.forEach((pick, index) => {
    if (pick && pick.kind === 'amount' && pick.per === 'sale') shared.set(pick.key, [...(shared.get(pick.key) || []), index]);
  });
  for (const [key, indexes] of shared) {
    const pick = picks.find(one => one?.key === key)!;
    const lists = indexes.map(index => Math.max(0, lines[index].unitCents * lines[index].qty));
    const amount = Math.min(Math.max(0, Math.floor(Number(pick.amountCents) || 0)), lists.reduce((sum, part) => sum + part, 0));
    splitCents(amount, lists).forEach((part, at) => { offs[indexes[at]] = part; });
  }
  return offs;
}

/** The numbers of a discount given by hand, or a refusal in plain words. */
export function manualPick(manual: DiscountAsk['manual'], key: string): Picked {
  const kind = String(manual?.kind || '');
  if (kind === 'free') return { key, kind: 'comp' };
  if (kind === 'percent') {
    const percent = Number(manual?.percent);
    if (!Number.isInteger(percent) || percent < 1 || percent > 99) throw badDiscount('Type a percent from 1 to 99, or choose Free.');
    return { key, kind: 'percent', percent };
  }
  if (kind === 'amount') {
    const amountCents = Number(manual?.amountCents);
    if (!Number.isInteger(amountCents) || amountCents < 1 || amountCents > 500000) throw badDiscount('Type how many dollars to take off.');
    return { key, kind: 'amount', amountCents, per: 'line' };
  }
  throw badDiscount('Choose Percent, Dollars, or Free.');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** A reason staff typed, or '' when it is too short, too long, or holds a link or a card number. */
export function cleanReason(raw: unknown): string {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
  return text.length >= 3 && text.length <= 200 && !/(tel|sms):/i.test(text) && !holdsCardNumber(text) ? text : '';
}

/** The discounts the page asked for, checked for shape. One discount per line. */
export function readAsks(raw: unknown, lineCount: number): DiscountAsk[] {
  if (raw == null) return [];
  if (!Array.isArray(raw) || raw.length > 100) throw badDiscount('The discounts on this sale could not be read. Refresh the page and try again.');
  const seen = new Set<number>();
  return raw.map((entry) => {
    const ask = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    const line = Number(ask.line);
    if (!Number.isInteger(line) || line < 0 || line >= lineCount) throw badDiscount('A discount is on an item that is not in this sale. Refresh the page and try again.');
    if (seen.has(line)) throw badDiscount('An item can have one discount. Remove one of them.');
    seen.add(line);
    const ruleId = ask.ruleId == null || ask.ruleId === '' ? '' : String(ask.ruleId);
    const manual = ask.manual && typeof ask.manual === 'object' ? ask.manual as Record<string, unknown> : null;
    if (ruleId && manual) throw badDiscount('An item can have one discount. Remove one of them.');
    if (!ruleId && !manual) throw badDiscount('Choose a discount for the item, or remove it.');
    if (ruleId && !UUID.test(ruleId)) throw badDiscount('That discount is not on the list any more. Refresh the page.');
    const out: DiscountAsk = { line, reason: String(ask.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 400) };
    if (ruleId) out.ruleId = ruleId.toLowerCase();
    if (manual) {
      out.manual = { kind: String(manual.kind || '') as 'percent' | 'amount' | 'free' };
      if (manual.percent != null) out.manual.percent = Number(manual.percent);
      if (manual.amountCents != null) out.manual.amountCents = Number(manual.amountCents);
    }
    if (ask.overLimit === true) out.overLimit = true;
    return out;
  });
}

export type DiscountedTotals<T> = {
  lines: Array<T & { lineTotalCents: number; offCents: number; taxCents: number; feeCents: number }>;
  /** Retail, before any discount. */
  subtotalCents: number;
  discountCents: number;
  /** After the discounts, before tax. */
  priceCents: number;
  taxRateMilli: number;
  taxCents: number;
  totalCents: number;
};

/**
 * The totals of a sale once every line has its amount off. `amountCents` is the price of one.
 * `taxRateMilli` is the school's rate. Tax is rounded once on the taxable total and shared over the
 * lines, and a line that became free gets none. No fee.
 */
export function discountedTotals<T extends { amountCents: number; qty: number; taxable?: boolean }>(
  lines: T[], offs: number[], taxRateMilli: number,
): DiscountedTotals<T> {
  const priced = lines.map((line, index) => {
    const list = line.amountCents * line.qty;
    const offCents = Math.max(0, Math.min(list, Math.floor(offs[index] || 0)));
    return { ...line, lineTotalCents: list - offCents, offCents };
  });
  const subtotalCents = priced.reduce((sum, line) => sum + line.amountCents * line.qty, 0);
  const discountCents = priced.reduce((sum, line) => sum + line.offCents, 0);
  const taxableCents = priced.reduce((sum, line) => sum + (line.taxable ? line.lineTotalCents : 0), 0);
  const rate = taxableCents ? Math.max(0, Math.floor(taxRateMilli || 0)) : 0;
  const taxCents = shopTaxCents(taxableCents, rate);
  const taxed = spreadTaxAndFee(priced.map(line => ({ amountCents: line.lineTotalCents, taxable: line.taxable })), taxCents);
  return {
    lines: priced.map((line, index) => ({ ...line, taxCents: taxed[index].taxCents, feeCents: 0 })),
    subtotalCents,
    discountCents,
    priceCents: subtotalCents - discountCents,
    taxRateMilli: rate,
    taxCents,
    totalCents: subtotalCents - discountCents + taxCents,
  };
}

/**
 * Which paid line each discounted use belongs to. The answer has one entry for each use: the place
 * of its line in `paid`, or -1.
 *
 * A use is never joined to a ledger line by number, because the ledger drops $0 lines and renumbers
 * the rest. It is joined by item, count and the amount that was paid for the line. The amount is what
 * tells two lines of the same item apart when only one of them took a discount. The same words win
 * when two lines fit. A use with nothing paid has no line.
 */
export function matchPaidUses(
  paid: Array<{ refId?: string | null; description?: string | null; qty: number; amountCents: number }>,
  uses: Array<{ refId: string; description: string; qty: number; paidCents: number }>,
): number[] {
  const taken = new Set<number>();
  return uses.map((use) => {
    if (!(use.paidCents > 0)) return -1;
    const fits = (line: typeof paid[number], index: number) => !taken.has(index)
      && String(line.refId || '').toLowerCase() === String(use.refId || '').toLowerCase()
      && Number(line.qty) === Number(use.qty) && Number(line.amountCents) === Number(use.paidCents);
    let at = paid.findIndex((line, index) => fits(line, index) && String(line.description || '') === String(use.description || ''));
    if (at < 0) at = paid.findIndex(fits);
    if (at >= 0) taken.add(at);
    return at;
  });
}

/** One entry of a sale's stock list: what leaves the shelf. */
export type StockName = { itemId: string; name?: string; variant?: string; qty: number };

/**
 * The entries of a sale's stock list that no priced line names. Empty means every piece that would
 * leave the shelf is on the bill.
 *
 * A line that says its place in the stock list is taken at its word when the item and the count are
 * the same. Any other entry needs a line of its own with the same item and count. An item priced
 * $0.00 in the catalog needs no line, because the register does not send one. An item with no SKU
 * is sent with its name only, so it is found by its words. The size is not compared here: the shelf
 * is counted by item, and a discounted line has its size checked by applyDiscounts.
 */
export function stockNotNamed(
  stock: StockName[],
  lines: Array<{ kind?: string; refId?: string | null; description?: string | null; qty: number; stockLine?: number | null }>,
  items: Map<string, { sku: string | null; priceCents: number }>,
): number[] {
  const used = new Set<number>();
  const named = new Set<number>();
  const refsOf = (entry: StockName) => {
    const id = String(entry.itemId || '').toLowerCase();
    const sku = String(items.get(id)?.sku || '').toLowerCase();
    return sku ? [id, sku] : [id];
  };
  const isItem = (line: typeof lines[number]) => line.kind == null || line.kind === 'item';
  const fits = (entry: StockName, line: typeof lines[number]) => isItem(line) && !!line.refId
    && refsOf(entry).includes(String(line.refId).toLowerCase()) && Number(line.qty) === Number(entry.qty);
  lines.forEach((line, index) => {
    const at = line.stockLine;
    if (at == null || !Number.isInteger(at) || named.has(at) || !stock[at] || !fits(stock[at], line)) return;
    named.add(at);
    used.add(index);
  });
  const missing: number[] = [];
  stock.forEach((entry, at) => {
    if (named.has(at)) return;
    let found = lines.findIndex((line, index) => !used.has(index) && fits(entry, line));
    const item = items.get(String(entry.itemId || '').toLowerCase());
    if (found < 0 && item && item.priceCents === 0) return;
    if (found < 0 && item && !item.sku) {
      const words = `${entry.name || ''}${entry.variant ? ` · ${entry.variant}` : ''}`;
      found = lines.findIndex((line, index) => !used.has(index) && isItem(line) && !line.refId && Number(line.qty) === Number(entry.qty) && sameText(line.description, words));
    }
    if (found < 0) { missing.push(at); return; }
    used.add(found);
  });
  return missing;
}

export const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** Sizes and codes are compared without case or extra spaces. */
export const sameText = (a: unknown, b: unknown) => plainText(a) === plainText(b);
export const plainText = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

const ROLE_WORDS: Record<string, string> = { front_desk: 'Front desk', coach: 'Instructors', school_lead: 'School leads' };
const GROUP_WORDS: Record<string, string> = {
  standard: 'Standard', adp: 'ADP', legacy: 'Legacy', tigers: 'Tiger Leaders', competition: 'Competition Team', fitboxing: 'Fitboxing', other: 'Other', fee: 'Fee',
};
export const planGroupName = (group: string) => GROUP_WORDS[group] || group;

const list = (words: string[]) => (words.length <= 1 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`);
const times = (count: number) => (count === 1 ? 'Once' : count === 2 ? 'Twice' : `${count} times`);

export type RuleInWords = {
  kind: DiscountKind; percent: number | null; amountCents: number | null; amountPer: 'piece' | 'sale' | null;
  capCents: number | null; capStyleName: string | null;
  appliesTo: 'all' | 'chosen'; covers: string[];
  audience: 'anyone' | 'members' | 'tiers' | 'one_member'; planGroups: string[]; memberName: string | null;
  perMemberLimit: number | null; totalLimit: number | null; piecesPerUse: number | null;
  startsOn: string | null; endsOn: string | null; applyRoles: string[]; reasonRequired: boolean;
};

const dayWords = (day: string) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' }).format(new Date(`${day}T12:00:00Z`));

/** The rule as staff read it before they save it. Short sentences, one fact each. */
export function ruleWords(rule: RuleInWords): string {
  const out: string[] = [];
  if (rule.kind === 'comp') {
    out.push(rule.capStyleName ? `Free up to the price of a standard ${rule.capStyleName} uniform.` : rule.capCents ? `Free up to ${dollars(rule.capCents)} a piece.` : 'Free.');
  } else if (rule.kind === 'percent') {
    out.push(`${rule.percent} percent off${rule.capCents ? `, at most ${dollars(rule.capCents)} a piece` : ''}.`);
  } else {
    out.push(`${dollars(rule.amountCents || 0)} off ${rule.amountPer === 'sale' ? 'the sale' : 'each piece'}.`);
  }
  if (rule.appliesTo === 'all') out.push('Every item but gift cards.');
  else out.push(rule.covers.length ? `Only ${list(rule.covers)}.` : 'Covers nothing now.');
  if (rule.audience === 'members') out.push('Only for members.');
  if (rule.audience === 'tiers') out.push(`Only students on ${list(rule.planGroups.map(planGroupName))}.`);
  if (rule.audience === 'one_member') out.push(`Only for ${rule.memberName || 'one student'}.`);
  if (rule.perMemberLimit) out.push(`${times(rule.perMemberLimit)} per student.`);
  if (rule.totalLimit) out.push(`${times(rule.totalLimit)} in all.`);
  if (rule.piecesPerUse && (rule.piecesPerUse > 1 || !rule.perMemberLimit)) out.push(`${rule.piecesPerUse} ${rule.piecesPerUse === 1 ? 'piece' : 'pieces'} each time.`);
  if (rule.startsOn && rule.endsOn) out.push(`From ${dayWords(rule.startsOn)} to ${dayWords(rule.endsOn)}.`);
  else if (rule.startsOn) out.push(`Starts ${dayWords(rule.startsOn)}.`);
  else if (rule.endsOn) out.push(`Ends ${dayWords(rule.endsOn)}.`);
  const roles = Object.keys(ROLE_WORDS).filter(role => rule.applyRoles.includes(role)).map((role, index) => (index ? ROLE_WORDS[role].toLowerCase() : ROLE_WORDS[role]));
  out.push(roles.length ? `${list(roles)} may use it.` : 'Only owners and discount managers may use it.');
  if (rule.reasonRequired) out.push('A reason is needed.');
  return out.join(' ');
}
