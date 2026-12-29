/**
 * Record a CASH or CHECK payment: money received in person, not a card charge.
 *
 * This is a RECORD-ONLY ledger write: no processor, no card number, no gateway
 * call. It never touches BILLING_CHARGES_ENABLED and `charged` is always false.
 * A recorded payment lands in `manual_payments` (a sibling of imported_payments,
 * kept out of the imported_* tables so a GymDesk refresh never touches it) and
 * from there flows into the revenue views that already read paid payments
 * (Financials, Vital Stats, the member ledger).
 *
 *   - POST /v1/pos/manual-payment   → validate + (gated) record a cash/check payment
 *   - GET  /v1/pos/manual-payments  → list recorded manual payments (member or school)
 *
 * Default (MANUAL_PAYMENTS_ENABLED !== '1') returns the priced draft and writes
 * nothing. On, it inserts one row per line (payment_ref groups them). Staff/admin
 * only. No card number is ever accepted. Supports a member payment, a walk-in
 * (no member; locationId required), and a backfill (an explicit past paidOn) of
 * income already received.
 *
 * Before recording, manual-payment-duplicates.ts looks for the same money in the
 * GymDesk import or already recorded here. A match answers 409 possible_duplicate
 * with the matches and writes nothing; sending confirmDuplicate: true records it.
 *
 * A register sale (register: true) sends its items, promo code, and the total on the
 * screen. The server works out shop prices, the discount, and sales tax, and keeps the
 * tax apart from the price. With its sale number (saleKey) it is recorded once, however
 * many times it is sent. Any other payment is recorded as the amount received.
 */
import { CrmError } from './errors.ts';
import { assertCanTakeCash } from './owner-rules.ts';
import { assertFinance, assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { findCardPayload, holdsCardNumber } from './card-guard.ts';
import { assertNoCardCharge, cashKey, earlierCash, itemList, lockSaleNumber } from './earlier-charge.ts';
import { claimKeyOk } from './gateway-claim.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { twoPayers } from './payer-scope.ts';
import { nextShareOf } from './payment-splits.ts';
import { chicagoToday } from './dates.ts';
import { lockDue, lockTuition, resolveDue, type DeskDue } from './desk-due.ts';
import { settleAfterDeskPayment } from './desk-settle.ts';
import type { FollowUpDeps } from './payment-followup.ts';
import type { Queryable } from './payment-link.ts';
import { MEMBERSHIP_FEE, MEMBERSHIP_FEE_LABEL, saveCountedSql, TUITION_KINDS } from './payments-ledger.ts';
import { isUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { assertAgreedTotal, assertStockOnBill, asksForDiscount, discountRecord, priceSale, recordSaleDiscounts, saleDiscountsOn, savedSale, type PricedSale } from './sale-pricing.ts';
import { emailSaleReceipt, savedReceipt } from './sale-receipt.ts';
import { otherOpenShares, placePayment } from './split-shares.ts';
import { findPossibleDuplicates, type PossibleDuplicate } from './manual-payment-duplicates.ts';
import { posCategoryOk, posCategoryLabel, type PosCategoryId } from './pos-charge.ts';

export type ManualPaymentEnv = {
  /** Gates persistence of a recorded cash/check payment. Default off → draft-only. */
  MANUAL_PAYMENTS_ENABLED?: string;
};

export function manualPaymentsEnabled(env: ManualPaymentEnv | undefined): boolean {
  return env?.MANUAL_PAYMENTS_ENABLED === '1';
}

export type ManualMethod = 'cash' | 'check';
const METHOD_LABEL: Record<ManualMethod, string> = { cash: 'Cash', check: 'Check' };

export type ManualLineInput = {
  category?: string;
  description?: string;
  amountCents?: number;
  qty?: number;
  /** Register sales only. Same meaning as a card sale's line in pos-charge.ts. */
  kind?: string;
  refId?: string;
  taxable?: boolean;
};

export type ManualPaymentBody = {
  method?: string;
  memberId?: string;
  locationId?: string;
  paidOn?: string;
  checkNumber?: string;
  note?: string;
  /** True once staff have seen the possible duplicates and still want to record. */
  confirmDuplicate?: boolean;
  /** The payment form on a profile: this tuition is not for one month, such as a year paid at once. */
  tuitionPaidOnce?: boolean;
  /** A sale rung up at the register just now. */
  register?: boolean;
  /** The register's number for this sale. The same number is never recorded twice. */
  saleKey?: string;
  /** Which of two payers paid, where the family has split payments. 'unknown' when staff cannot say. */
  payerGuardianId?: string;
  /** The payment form on a profile, when one of two payers paid more than their share: 'own' or 'both'. */
  splitCovers?: string;
  promoCode?: string;
  /** Register sales, while shop_discounts is on: which discount is on which line. Never an amount for a rule. */
  discounts?: unknown;
  /** Register sales: the total on the screen, sales tax included. */
  expectedTotalCents?: number;
  lineItems?: ManualLineInput[];
};

/** What a recorded payment can go to: the register's categories, and a membership fee, which is never tuition. */
export type ManualCategoryId = PosCategoryId | typeof MEMBERSHIP_FEE;
const categoryLabel = (id: string) => (id === MEMBERSHIP_FEE ? MEMBERSHIP_FEE_LABEL : posCategoryLabel(id));

export type NormalizedManualLine = {
  category: ManualCategoryId;
  categoryLabel: string;
  description: string;
  amountCents: number;
  qty: number;
  lineTotalCents: number;
  kind: 'misc' | 'event' | 'item';
  refId: string;
  taxable: boolean;
};

const MAX_LINES = 50;
const MAX_CENTS = 5_000_00; // a single line over $5,000 is almost surely a typo
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Older than this is almost surely a mistyped year. */
const MAX_BACKFILL_YEARS = 5;

function isRealDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const at = new Date(value + 'T00:00:00Z');
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === value;
}

function normalizeLine(raw: ManualLineInput, index: number): NormalizedManualLine {
  const where = `Line ${index + 1}`;
  const fee = raw.category === MEMBERSHIP_FEE;
  if (!fee && !posCategoryOk(raw.category)) {
    throw new CrmError(400, 'bad_category', `${where}: an unknown revenue category.`);
  }
  const amountCents = Number(raw.amountCents);
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new CrmError(400, 'bad_amount', `${where}: amount must be a positive whole number of cents.`);
  }
  if (amountCents > MAX_CENTS) {
    throw new CrmError(400, 'amount_too_large', `${where}: amount over $5,000 — check the figure.`);
  }
  const qty = raw.qty == null ? 1 : Number(raw.qty);
  if (!Number.isInteger(qty) || qty <= 0 || qty > 999) {
    throw new CrmError(400, 'bad_qty', `${where}: quantity must be a whole number from 1 to 999.`);
  }
  // A fee with no note still says what it was, on the receipt and in every list.
  const description = String(raw.description || '').slice(0, 200) || (fee ? MEMBERSHIP_FEE_LABEL : '');
  // A register page from before the server worked out tax sent it as a line of its own.
  if (/^sales tax$/i.test(description.trim())) {
    throw new CrmError(409, 'page_out_of_date', 'This page is out of date. Refresh it and ring up the sale again. Nothing was recorded.');
  }
  const kind = raw.kind === 'item' || raw.kind === 'event' ? raw.kind : 'misc';
  return {
    category: raw.category as ManualCategoryId,
    categoryLabel: categoryLabel(raw.category as string),
    description,
    amountCents,
    qty,
    lineTotalCents: amountCents * qty,
    kind,
    refId: String(raw.refId || '').slice(0, 64),
    taxable: kind === 'item' || (kind === 'misc' && raw.taxable === true),
  };
}

export type ManualPaymentDraft = {
  method: ManualMethod;
  methodLabel: string;
  memberId: string | null;
  locationId: string;
  paidOn: string;
  checkNumber: string;
  note: string;
  source: 'pos' | 'backfill';
  tuitionPaidOnce: boolean;
  lines: NormalizedManualLine[];
  totalCents: number;
  byCategory: Array<{ category: ManualCategoryId; label: string; amountCents: number }>;
  charged: false;
};

/**
 * Validate and price a cash/check payment. Pure; no side effects, no DB.
 * `today` lets the caller pin "now" (defaults to the America/Chicago date).
 */
export function buildManualPaymentDraft(body: ManualPaymentBody, today: string = chicagoToday()): ManualPaymentDraft {
  // A card number must never reach this endpoint — cash/check carries no card.
  const words = [body.note, ...(Array.isArray(body.lineItems) ? body.lineItems : []).map(line => line?.description)];
  if (findCardPayload(body as Record<string, unknown>) || words.some(holdsCardNumber)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted here. This records cash or a check.');
  }
  const method = String(body.method || '').trim().toLowerCase();
  if (method !== 'cash' && method !== 'check') {
    throw new CrmError(400, 'bad_method', 'method must be cash or check.');
  }

  const memberId = String(body.memberId || '').trim();
  if (memberId && !isUuid(memberId)) throw new CrmError(400, 'bad_member', 'memberId must be a uuid.');
  const locationId = String(body.locationId || '').trim();
  // Walk-in (no member) must name a school so the money lands somewhere.
  if (!memberId && !locationId) {
    throw new CrmError(400, 'location_required', 'A walk-in payment needs a school (locationId).');
  }
  if (locationId && !isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');

  const paidOnRaw = String(body.paidOn || '').trim();
  const paidOn = paidOnRaw || today;
  if (!isRealDate(paidOn)) throw new CrmError(400, 'bad_date', 'Enter a real date (YYYY-MM-DD).');
  if (paidOn > today) throw new CrmError(400, 'future_date', 'The date received cannot be in the future.');
  if (paidOn < String(Number(today.slice(0, 4)) - MAX_BACKFILL_YEARS) + today.slice(4)) {
    throw new CrmError(400, 'date_too_old', `That date is more than ${MAX_BACKFILL_YEARS} years ago. Check the year.`);
  }
  const source: 'pos' | 'backfill' = paidOn < today ? 'backfill' : 'pos';

  const checkNumber = method === 'check' ? String(body.checkNumber || '').trim() : '';
  if (checkNumber && !/^[A-Za-z0-9 -]{1,40}$/.test(checkNumber)) {
    throw new CrmError(400, 'bad_check_number', 'A check number is up to 40 letters, digits, spaces, or dashes.');
  }
  const note = String(body.note || '').trim().slice(0, 300);

  const rawLines = Array.isArray(body.lineItems) ? body.lineItems : [];
  if (rawLines.length === 0) throw new CrmError(400, 'no_lines', 'Add at least one payment line.');
  if (rawLines.length > MAX_LINES) throw new CrmError(400, 'too_many_lines', `A payment holds at most ${MAX_LINES} lines.`);
  const lines = rawLines.map((line, index) => normalizeLine(line, index));
  const totalCents = lines.reduce((sum, line) => sum + line.lineTotalCents, 0);

  const byCategoryMap = new Map<string, number>();
  for (const line of lines) {
    byCategoryMap.set(line.category, (byCategoryMap.get(line.category) || 0) + line.lineTotalCents);
  }
  const byCategory = [...byCategoryMap.entries()].map(([category, amountCents]) => ({
    category: category as ManualCategoryId,
    label: categoryLabel(category),
    amountCents,
  }));

  return {
    method: method as ManualMethod,
    methodLabel: METHOD_LABEL[method as ManualMethod],
    memberId: memberId || null,
    locationId,
    paidOn,
    checkNumber,
    note,
    source,
    tuitionPaidOnce: body.tuitionPaidOnce === true,
    lines,
    totalCents,
    byCategory,
    charged: false,
  };
}

export type PaymentTarget = { locationId: string; familyId: string | null; payerGuardianId?: string | null; splitCovers?: 'own' | 'both' | null };

/**
 * The school the money is credited to, and the member's household. The actor must
 * be able to see both the member's school and the school being credited.
 */
/** The payer staff picked. Without a split there is one purse, so there is nothing to pick. */
async function payerNamed(pool: SqlPool, familyId: string | null, asked: unknown): Promise<string | null> {
  const id = String(asked || '').trim();
  if (!familyId || id === 'unknown') return null;
  if (!id) {
    const choices = await twoPayers(pool, familyId);
    if (choices.length) throw new CrmError(409, 'choose_payer', 'Two people pay for this family. Choose who paid. Nothing was recorded.', { choices });
    return null;
  }
  if (!isUuid(id)) throw new CrmError(400, 'bad_payer', 'Choose who paid.');
  const found = (await pool.query(
    `select p.guardian_id::text as payer_id from payment_split_payers p join payment_splits s on s.id = p.split_id where s.family_id = $1 and p.guardian_id = $2 limit 1`, [familyId, id])).rows[0]?.payer_id;
  if (!found) throw new CrmError(400, 'bad_payer', 'That person is not one of the two payers.');
  return String(found);
}

/**
 * One of two payers paid more than their share of a month. Only staff know if that was the whole
 * month for both parents, or this parent's own next months, so they say it before it is saved.
 * The same when their own share of a bill is paid and the other parent's is not: then any amount asks.
 */
async function sharePaidFor(pool: SqlPool, draft: ManualPaymentDraft, target: PaymentTarget, asked: unknown): Promise<'own' | 'both' | null> {
  const cents = draft.lines.filter(line => TUITION_KINDS.includes(line.category)).reduce((sum, line) => sum + line.lineTotalCents, 0);
  if (!target.payerGuardianId || !target.familyId || !draft.memberId || !cents) return null;
  if (asked === 'own' || asked === 'both') return asked;
  const [open] = await otherOpenShares(pool as unknown as Queryable, { familyId: target.familyId, memberId: draft.memberId, guardianId: target.payerGuardianId });
  if (open) throw new CrmError(409, 'whole_or_share', 'This parent already paid their share, and the other parent’s share is still open. Is this for the other parent’s share? Nothing was recorded.', { otherShare: { dueOn: open.dueOn, leftCents: open.leftCents } });
  const next = await nextShareOf(pool as unknown as Queryable, { familyId: target.familyId, memberId: draft.memberId, guardianId: target.payerGuardianId, today: chicagoToday() });
  if (!next || cents <= next.shareCents || (cents === next.ownCents && cents !== next.billCents)) return null;
  throw new CrmError(409, 'whole_or_share', 'This is more than this parent’s share of one bill. Say what it pays for. Nothing was recorded.', next);
}

/** Staff said it is for the other parent too, so it goes on the share that is still open, and nobody asks a second time. What fails here waits under Shares not paid yet. */
async function putOnOtherShare(pool: SqlPool, target: PaymentTarget, memberId: string, paymentRef: string, by: string): Promise<void> {
  try {
    for (const share of await otherOpenShares(pool as unknown as Queryable, { familyId: target.familyId!, memberId, guardianId: target.payerGuardianId! })) {
      await withTx(pool, client => placePayment(client, share.id, { paymentRef, by, forBoth: true }));
    }
  } catch (err) {
    if (!(err instanceof CrmError && err.code === 'payment_used')) console.error(JSON.stringify({ event: 'other_share_not_placed', paymentRef, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
  }
}

export async function resolvePaymentTarget(pool: SqlPool, draft: ManualPaymentDraft, actor: Actor): Promise<PaymentTarget> {
  let locationId = draft.locationId;
  let familyId: string | null = null;
  if (draft.memberId) {
    const member = await pool.query(
      `select location_id, family_id from members where id = $1`,
      [draft.memberId],
    );
    const row = member.rows[0] as Record<string, unknown> | undefined;
    if (!row || !canSeeLocation(actor, String(row.location_id || ''))) {
      throw new CrmError(404, 'member_not_found', 'That member is not in this CRM.');
    }
    locationId = locationId || String(row.location_id || '');
    familyId = row.family_id ? String(row.family_id) : null;
  }
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (!canSeeLocation(actor, locationId)) throw new CrmError(403, 'forbidden', 'That school is outside your schools.');
  return { locationId, familyId };
}

/**
 * Insert one manual_payments row per line, sharing a payment_ref, all or nothing. Null
 * means the same sale number was saved a moment ago by another request.
 */
export async function persistManualPayment(
  pool: SqlPool,
  draft: ManualPaymentDraft,
  target: PaymentTarget,
  actor: Actor,
  sale: PricedSale<NormalizedManualLine>,
  saleKey: string | null = null,
  due: DeskDue | null = null,
  /** Runs first, inside the same transaction. Throw to record nothing. */
  first: ((client: Sql) => Promise<void>) | null = null,
): Promise<{ paymentRef: string; rows: number } | null> {
  const paymentRef = crypto.randomUUID();
  // A promo can bring a small line down to nothing.
  const lines = sale.lines.filter(line => line.lineTotalCents > 0);
  if (!lines.length) throw new CrmError(400, 'nothing_due', 'There is nothing to pay on this sale.');
  const claimKey = saleKey ? cashKey(saleKey) : null;
  const saved = await withTx(pool, async client => {
    if (first) await first(client);
    if (saleKey) {
      await lockSaleNumber(client, saleKey);
      // A card charge may have started since the first look.
      await assertNoCardCharge(client, saleKey);
      if (due) await lockDue(client as unknown as Queryable, due, 'Nothing was recorded.', saleKey);
    }
    // Saved with the time its turn came, not the time it began to wait, so the order of two payments is right.
    if (!due && target.familyId && lines.some(line => TUITION_KINDS.includes(line.category))) await lockTuition(client as unknown as Queryable, target.familyId);
    for (const [index, line] of lines.entries()) {
      const row = await client.query(
        `insert into manual_payments
           (payment_ref, location_id, member_id, family_id, paid_on, amount_cents, status, kind,
            method, method_label, check_number, note, source, recorded_by,
            tax_cents, description, ref_id, qty, line_no, claim_key, membership_id, period_on, tuition_paid_once, payer_guardian_id, split_covers, recorded_at)
         values ($1, $2, $3, $4, $5::date, $6, 'paid', $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20::uuid, $21::date, $22, $23::uuid, $24, clock_timestamp())
         on conflict (claim_key, entry_type, line_no) where claim_key is not null do nothing`,
        [
          paymentRef,
          target.locationId,
          draft.memberId,
          target.familyId,
          draft.paidOn,
          line.lineTotalCents,
          line.category,
          draft.method,
          draft.methodLabel,
          draft.checkNumber || null,
          draft.note || null,
          draft.source,
          String(actor.email || '').slice(0, 120),
          line.taxCents,
          line.description || null,
          due?.refId || line.refId || null,
          line.qty,
          index + 1,
          claimKey,
          due?.membershipId ?? null,
          due?.periodOn ?? null,
          draft.tuitionPaidOnce,
          target.payerGuardianId || null,
          target.splitCovers || null,
        ],
      );
      if (claimKey && !row.rowCount) return false;
    }
    if (due?.countedSales?.length) {
      await client.query(
        `with ${saveCountedSql({ sales: '$1', paymentRef: '$2', membershipId: '$3', periodOn: '$4', kinds: '$5', actor: '$6', locationId: '$7' })} select 1`,
        [JSON.stringify(due.countedSales), paymentRef, due.membershipId, due.periodOn, TUITION_KINDS, String(actor.email || '').slice(0, 120), target.locationId],
      );
    }
    return true;
  });
  return saved ? { paymentRef, rows: lines.length } : null;
}

export type ManualPaymentRow = {
  paymentRef: string;
  locationId: string;
  memberId: string | null;
  paidOn: string;
  /** payment, or refund, void, return, or chargeback. Those have negative amounts. */
  type: string;
  /** Before sales tax and card fee. */
  amountCents: number;
  taxCents: number;
  feeCents: number;
  /** What the family paid. */
  totalCents: number;
  description: string;
  kind: string;
  method: string;
  methodLabel: string;
  checkNumber: string;
  note: string;
  source: string;
  recordedBy: string;
  recordedAt: string;
};

/** List recorded cash and check payments for a member or a set of schools. */
export async function loadManualPayments(
  pool: SqlPool,
  filter: { memberId?: string; locationIds?: string[] | null; from?: string; through?: string; limit?: number },
): Promise<ManualPaymentRow[]> {
  const wheres: string[] = [`method in ('cash', 'check')`];
  const params: unknown[] = [];
  if (filter.memberId) {
    params.push(filter.memberId);
    wheres.push(`member_id = $${params.length}`);
  }
  if (filter.locationIds) {
    params.push(filter.locationIds);
    wheres.push(`location_id = any ($${params.length}::text[])`);
  }
  if (filter.from && DATE_RE.test(filter.from)) {
    params.push(filter.from);
    wheres.push(`paid_on >= $${params.length}::date`);
  }
  if (filter.through && DATE_RE.test(filter.through)) {
    params.push(filter.through);
    wheres.push(`paid_on <= $${params.length}::date`);
  }
  const limit = Number.isInteger(filter.limit) && filter.limit! > 0 ? Math.min(filter.limit!, 500) : 100;
  const where = `where ${wheres.join(' and ')}`;
  let res;
  try {
    res = await pool.query(
      `select payment_ref, location_id, member_id, to_char(paid_on, 'YYYY-MM-DD') as paid_on,
              entry_type, amount_cents, tax_cents, fee_cents, total_cents, coalesce(description, '') as description,
              kind, method, method_label, coalesce(check_number, '') as check_number,
              coalesce(note, '') as note, source, recorded_by,
              to_char(recorded_at, 'YYYY-MM-DD"T"HH24:MI:SSOF') as recorded_at
         from manual_payments
         ${where}
        order by paid_on desc, recorded_at desc, line_no
        limit ${limit}`,
      params,
    );
  } catch (err) {
    const pg = err as { code?: string };
    if (pg.code === '42P01' || pg.code === '42703') return []; // table not migrated yet
    throw err;
  }
  return res.rows.map(r => {
    const row = r as Record<string, unknown>;
    return {
      paymentRef: String(row.payment_ref),
      locationId: String(row.location_id),
      memberId: row.member_id ? String(row.member_id) : null,
      paidOn: String(row.paid_on),
      type: String(row.entry_type || 'payment'),
      amountCents: Number(row.amount_cents) || 0,
      taxCents: Number(row.tax_cents) || 0,
      feeCents: Number(row.fee_cents) || 0,
      totalCents: Number(row.total_cents) || 0,
      description: String(row.description || ''),
      kind: String(row.kind || ''),
      method: String(row.method || ''),
      methodLabel: String(row.method_label || ''),
      checkNumber: String(row.check_number || ''),
      note: String(row.note || ''),
      source: String(row.source || ''),
      recordedBy: String(row.recorded_by || ''),
      recordedAt: String(row.recorded_at || ''),
    };
  });
}

export function isManualPaymentPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'pos') return false;
  if (method === 'POST' && parts[2] === 'manual-payment' && parts.length === 3) return true;
  if (method === 'GET' && parts[2] === 'manual-payments' && parts.length === 3) return true;
  return false;
}

/** The same sale again after a dropped connection. It is answered from what was saved. */
async function answerEarlierCash(
  pool: SqlPool, saleKey: string, draft: ManualPaymentDraft, target: PaymentTarget, expectedTotalCents: unknown,
): Promise<{ status: number; body: unknown } | null> {
  const saved = await earlierCash(pool, saleKey);
  if (!saved) return null;
  if (saved.locationId !== target.locationId || saved.memberId !== draft.memberId) {
    throw new CrmError(409, 'key_in_use', 'That sale number was used for another sale. Refresh the page and start again.');
  }
  if (Number(expectedTotalCents) !== saved.totalCents || saved.method !== draft.method || saved.items !== itemList(draft.lines)) {
    throw new CrmError(409, 'earlier_sale_recorded',
      `The first try was recorded: $${(saved.totalCents / 100).toFixed(2)} ${saved.methodLabel.toLowerCase()}${saved.items ? ` for ${saved.items}` : ''}. What is on the register now is different, so it was not recorded.`);
  }
  return {
    status: 200,
    body: {
      enabled: true as const, persisted: true as const, charged: false as const, duplicate: true as const,
      paymentRef: saved.paymentRef, rows: saved.rows, taxCents: saved.taxCents, totalCents: saved.totalCents, receiptEmail: await savedReceipt(pool, saved.paymentRef), draft,
    },
  };
}

export async function handleManualPayment(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: ManualPaymentEnv;
  followUp?: FollowUpDeps;
}): Promise<{ status: number; body: unknown }> {
  const { method, parts, search, actor, body, pool, env } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);

  if (method === 'GET' && parts[2] === 'manual-payments') {
    const memberId = String(search.get('memberId') || '').trim();
    if (memberId && !isUuid(memberId)) throw new CrmError(400, 'bad_member', 'memberId must be a uuid.');
    const locParam = String(search.get('locationId') || '').trim();
    // One member's payments match the profile read. A school-wide list is revenue.
    if (!memberId) assertFinance(actor);
    const asked = locParam ? locParam.split(',').map(s => s.trim()) : [...LOCATION_IDS];
    const locationIds = asked.filter(id => isLocationId(id) && canSeeLocation(actor, id));
    const rows = await loadManualPayments(pool, {
      memberId: memberId || undefined,
      locationIds,
      from: String(search.get('from') || '') || undefined,
      through: String(search.get('through') || '') || undefined,
      limit: Number(search.get('limit')) || undefined,
    });
    return { status: 200, body: { payments: rows } };
  }

  // POST /v1/pos/manual-payment — validate + price, then (gated) record. Every payment here is cash or a check.
  assertCanTakeCash(actor);
  const draft = buildManualPaymentDraft(body as ManualPaymentBody);
  if (!manualPaymentsEnabled(env)) {
    return {
      status: 200,
      body: { enabled: false as const, disabled: true as const, persisted: false as const, charged: false as const, draft },
    };
  }
  const target = await resolvePaymentTarget(pool, draft, actor);
  target.payerGuardianId = await payerNamed(pool, target.familyId, (body as ManualPaymentBody).payerGuardianId);
  const register = (body as ManualPaymentBody).register === true;
  // At the register nobody is asked. The other parent's card waits, and the question is under Shares not paid yet.
  if (!register && !draft.tuitionPaidOnce) target.splitCovers = await sharePaidFor(pool, draft, target, (body as ManualPaymentBody).splitCovers);
  const saleKey = register ? String((body as ManualPaymentBody).saleKey ?? '') : '';
  if (saleKey) {
    if (!claimKeyOk(saleKey)) throw new CrmError(400, 'bad_key', 'This sale has no sale number. Refresh the page and try again. Nothing was recorded.');
    const earlier = await answerEarlierCash(pool, saleKey, draft, target, (body as ManualPaymentBody).expectedTotalCents);
    if (earlier) return earlier;
    await assertNoCardCharge(pool, saleKey);
  }
  // Discount rules, only while their switch is on. A payment with no sale number and no discount never asks.
  const wantsDiscount = asksForDiscount(body as ManualPaymentBody);
  const discounting = (saleKey || wantsDiscount) ? await saleDiscountsOn(pool) : false;
  // What is discounted is what leaves the shelf, so a discount needs the items the register saved for this sale.
  const stock = discounting && wantsDiscount && saleKey ? await savedSale(pool, saleKey) : null;
  if (discounting && wantsDiscount && (!stock || stock.locationId !== target.locationId)) {
    throw new CrmError(409, 'discount_needs_sale', 'A discount needs a sale at the register. Nothing was recorded.');
  }
  const sale = await priceSale(pool, {
    lines: draft.lines, locationId: target.locationId, promoCode: (body as ManualPaymentBody).promoCode, on: draft.paidOn,
    ...(discounting ? { discounts: { actor, memberId: draft.memberId, asks: (body as ManualPaymentBody).discounts, saleKey, stock: stock?.lines ?? null, rawLines: (body as ManualPaymentBody).lineItems } } : {}),
  });
  // A sale the discounts made free takes no money. The register finishes it as a free sale.
  if (discounting && sale.totalCents === 0) throw new CrmError(409, 'nothing_to_pay', 'Nothing to pay. Press Finish. Nothing was recorded.');
  // Only a sale with its own number can be tied to a bill, because the number is what stops a second one.
  const due = saleKey ? await resolveDue(pool as unknown as Queryable, actor, body.due, {
    memberId: draft.memberId, locationId: target.locationId, lines: draft.lines, nothing: 'Nothing was recorded.',
  }) : null;
  if (register) assertAgreedTotal((body as ManualPaymentBody).expectedTotalCents, sale.totalCents, 'Nothing was recorded.');
  // The sale number already answers whether this sale was recorded.
  let duplicates: PossibleDuplicate[] = [];
  const lookForTwin = saleKey || (body as ManualPaymentBody).confirmDuplicate === true ? null : async (client: Sql) => {
    // The same payment sent twice at once takes turns, so the second one sees the first.
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [`manual:${target.familyId || draft.memberId || target.locationId}`]);
    duplicates = await findPossibleDuplicates(client, actor, {
      ...draft, ...target, payerGuardianId: target.payerGuardianId || null, lines: sale.lines, priceCents: sale.priceCents, totalCents: sale.totalCents,
    });
    if (duplicates.length) throw new CrmError(409, 'possible_duplicate', 'Nothing was recorded.');
  };
  // The discounts are written with the money, in one transaction, so they exist only if the payment does.
  // A sale with no discount lets go of what a declined card under this number held.
  const withDiscounts = discounting && saleKey ? async (client: Sql) => {
    // With a discount, every piece that will leave the shelf has to be on this bill. The stock list is
    // locked here, so it cannot change before the payment row is saved, and not after.
    if (wantsDiscount) await assertStockOnBill(client, saleKey, sale.lines, (body as ManualPaymentBody).lineItems, 'Nothing was recorded.', true);
    await recordSaleDiscounts(client, discountRecord(sale, {
      saleKey, locationId: target.locationId, memberId: draft.memberId, familyId: target.familyId, buyerName: stock?.buyerName || '', source: 'desk', actorEmail: actor.email || null,
    }));
  } : null;
  let result: Awaited<ReturnType<typeof persistManualPayment>>;
  try {
    result = await persistManualPayment(pool, draft, target, actor, sale, saleKey || null, due, withDiscounts || lookForTwin);
  } catch (err) {
    if (duplicates.length) {
      return {
        status: 409,
        body: {
          error: { code: 'possible_duplicate', message: 'This looks like a payment that is already in the CRM. Nothing was recorded.' },
          enabled: true as const,
          persisted: false as const,
          charged: false as const,
          duplicates,
          draft,
        },
      };
    }
    throw err;
  }
  if (!result) {
    const earlier = await answerEarlierCash(pool, saleKey, draft, target, (body as ManualPaymentBody).expectedTotalCents);
    if (earlier) return earlier;
    throw new CrmError(409, 'key_in_use', 'That sale number was used for another sale. Refresh the page and start again.');
  }
  if (target.splitCovers === 'both' && target.payerGuardianId && draft.memberId) await putOnOtherShare(pool, target, draft.memberId, result.paymentRef, actor.email);
  await settleAfterDeskPayment(pool, { familyId: target.familyId, memberId: draft.memberId, kinds: sale.lines.map(line => line.category) });
  const receiptEmail = await emailSaleReceipt(pool, input.followUp, result.paymentRef);
  return {
    status: 201,
    body: {
      enabled: true as const,
      persisted: true as const,
      charged: false as const,
      paymentRef: result.paymentRef,
      rows: result.rows,
      subtotalCents: sale.subtotalCents,
      discountCents: sale.discountCents,
      taxCents: sale.taxCents,
      totalCents: sale.totalCents,
      receiptEmail,
      draft,
    },
  };
}
