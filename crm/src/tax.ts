/**
 * Sales tax & compliant receipts (ops-tax).
 *
 * Applies sales tax where it applies and issues compliant, itemized receipts. Two
 * pure, DB-free cores plus a finance-scoped route — and NOTHING here moves money:
 *
 *   * computeTax(lineItems, rateBps) — the tax calculation. Each line carries an
 *     EXPLICIT taxable flag (set from an item-category map, never guessed from the
 *     description). Only taxable lines are taxed; a 0 rate (or no rate) taxes
 *     nothing. Deterministic integer-cents rounding, documented and tested.
 *
 *   * assembleReceipt(...) — the compliant record. Seller identity (location +
 *     brand), a stable receipt number, the date, the itemization with each line's
 *     amount, the tax SEPARATELY STATED as its own line, the reconciled total, and
 *     the optional payment reference. Compliant = itemized, tax separately stated,
 *     totals reconcile.
 *
 *   * the route (GET/PUT /v1/tax-rates, POST /v1/receipts) — read or set a
 *     location's rate and issue a receipt. It writes ONLY its own tables
 *     (tax_rates, receipts, receipt_line_items, migration 044). It never charges a
 *     card, never calls the Authorize.net gateway, never writes a membership, and
 *     never reconciles billing. A receipt is an accounting record of a payment the
 *     (gated-off) charge path would have produced, or of a ledger/cash record.
 *
 * "Gated off by DATA": with NO row in tax_rates for a location, its effective rate
 * is 0 and nothing is taxed — a receipt still issues, with tax 0. A location only
 * begins charging tax once finance staff seed its rate. So this ships with NO new
 * feature flag: the tax is inert until the data turns it on, the same dormant-live
 * posture the charge gate gives the payment path.
 *
 * Taxability rule for THIS business (the defaults below; the operator's/accountant's
 * determination is final):
 *   - Martial-arts INSTRUCTION / MEMBERSHIP TUITION is generally NOT taxable in
 *     Wisconsin → exempt.
 *   - Tangible RETAIL — pro-shop / merchandise, uniforms / gis, gear → taxable.
 *   - Party / event admissions and drop-in / open-gym are a gray area → default
 *     exempt and configurable per line (an explicit per-line `taxable` wins).
 *   - An UNKNOWN category defaults to exempt (never taxed on a guess).
 */
import { createHash } from 'node:crypto';
import { assertFinance, assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { assertSettingsAccess, isOwnerActor } from './staff-access.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';

/**
 * Runtime env surface. No flag is read — tax/receipts are inert by data (an absent
 * tax_rates row ⇒ 0 tax), so the env is accepted for symmetry with the sibling
 * routes but never consulted. Typed `unknown` so any runtime env is assignable.
 */
export type TaxEnv = unknown;

// ===========================================================================
// Taxability — an EXPLICIT per-line flag driven by a category map, never text.
// ===========================================================================

/**
 * Default taxability by item category for this business. membership/tuition ⇒
 * exempt; tangible retail (merch/proshop/uniform/gear) ⇒ taxable; everything else
 * (and an unknown category) ⇒ exempt and configurable per line. An explicit
 * per-line `taxable` always overrides this default.
 */
const TAXABLE_CATEGORY_DEFAULTS: Record<string, boolean> = {
  // Exempt — instruction / membership.
  membership: false,
  tuition: false,
  dues: false,
  enrollment: false,
  registration: false,
  lesson: false,
  'private-lesson': false,
  // Taxable — tangible retail.
  merch: true,
  merchandise: true,
  retail: true,
  proshop: true,
  'pro-shop': true,
  uniform: true,
  gi: true,
  gear: true,
  equipment: true,
  apparel: true,
  // Gray area — default exempt, configurable per line.
  party: false,
  event: false,
  dropin: false,
  'drop-in': false,
  opengym: false,
  'open-gym': false,
  admission: false,
  clinic: false,
  seminar: false,
  camp: false,
  tournament: false,
  testing: false,
  belttest: false,
  'belt-test': false,
  other: false,
};

/**
 * The default taxability for a category. Unknown / missing ⇒ exempt (false). Never
 * taxes on a guess — a line is taxed only when its category defaults taxable or the
 * caller sets `taxable: true` explicitly.
 */
export function categoryTaxableDefault(category: string | null | undefined): boolean {
  if (!category) return false;
  const key = String(category).trim().toLowerCase();
  return TAXABLE_CATEGORY_DEFAULTS[key] ?? false;
}

/** Billing settings category switches. Matches the Processing fee pass-through rows. */
export type TaxCategoryToggles = {
  tuition: boolean;
  proshop: boolean;
  events: boolean;
  parties: boolean;
};

/** Defaults that match the receipt engine when Billing settings have not been saved. */
export const DEFAULT_TAX_CATEGORIES: TaxCategoryToggles = {
  tuition: false,
  proshop: true,
  events: false,
  parties: false,
};

export type ComputeTaxOptions = {
  /** Thousandths of a percent. 5.625% = 5625. When omitted, rateBps × 10 is used. */
  rateMilli?: number;
  /** When set, category taxability follows these switches instead of the engine defaults. */
  categories?: TaxCategoryToggles | null;
};

const TUITION_CATEGORIES = new Set([
  'membership', 'tuition', 'dues', 'enrollment', 'registration', 'lesson',
  'private-lesson', 'private_lessons', 'gn_classes', 'gn_after_school',
]);
const PROSHOP_CATEGORIES = new Set([
  'merch', 'merchandise', 'retail', 'proshop', 'pro-shop', 'uniform', 'gi',
  'gear', 'equipment', 'apparel', 'gn_retail',
]);
const EVENT_CATEGORIES = new Set([
  'event', 'events', 'dropin', 'drop-in', 'opengym', 'open-gym', 'admission',
  'clinic', 'seminar', 'camp', 'tournament', 'gn_events', 'gn_summer_camp',
]);
const PARTY_CATEGORIES = new Set(['party', 'parties', 'lvlup_parties', 'gn_parties']);

/** Map a receipt / ledger category onto a Billing settings tax row. */
export function taxGroup(category: string | null | undefined): 'tuition' | 'proshop' | 'events' | 'parties' | 'other' {
  if (!category) return 'other';
  const key = String(category).trim().toLowerCase();
  if (TUITION_CATEGORIES.has(key)) return 'tuition';
  if (PROSHOP_CATEGORIES.has(key)) return 'proshop';
  if (EVENT_CATEGORIES.has(key)) return 'events';
  if (PARTY_CATEGORIES.has(key)) return 'parties';
  return 'other';
}

/**
 * Taxability for a category. With no saved Billing settings, the receipt-engine
 * defaults stay in force. With saved switches, those four rows decide; anything
 * else (belt testing, unknown) stays exempt.
 */
export function categoryTaxable(
  category: string | null | undefined,
  categories?: TaxCategoryToggles | null,
): boolean {
  if (!categories) return categoryTaxableDefault(category);
  const group = taxGroup(category);
  if (group === 'tuition') return categories.tuition === true;
  if (group === 'proshop') return categories.proshop === true;
  if (group === 'events') return categories.events === true;
  if (group === 'parties') return categories.parties === true;
  return false;
}

/** Parse a Billing settings percent: 0–20, up to 3 decimal places. Returns rate_milli. */
export function parseRatePercent(value: unknown, maxPercent = 20): number {
  const raw = String(value ?? '').trim();
  if (!/^(?:\d+)(?:\.\d{1,3})?$/.test(raw)) {
    throw new CrmError(400, 'bad_rate', 'Tax rate must be a percent from 0 to 20, with up to 3 decimal places.');
  }
  const pct = Number(raw);
  if (!Number.isFinite(pct) || pct < 0 || pct > maxPercent) {
    throw new CrmError(400, 'bad_rate', 'Tax rate must be a percent from 0 to 20, with up to 3 decimal places.');
  }
  return Math.round(pct * 1000);
}

export function normalizeRateMilli(value: unknown): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 20000) {
    throw new CrmError(400, 'bad_rate', 'rate_milli must be an integer from 0 to 20000 (0–20%).');
  }
  return n;
}

export function milliToPercent(rateMilli: number): number {
  return Math.round(rateMilli) / 1000;
}

export function milliToBps(rateMilli: number): number {
  return Math.round(rateMilli / 10);
}

export function cleanTaxCategories(input: unknown): TaxCategoryToggles {
  const raw = input && typeof input === 'object' ? input as Record<string, unknown> : {};
  return {
    tuition: raw.tuition === true,
    proshop: raw.proshop !== false,
    events: raw.events === true,
    parties: raw.parties === true,
  };
}

// ===========================================================================
// computeTax — the pure tax calculation (integer cents, deterministic rounding).
// ===========================================================================

export type ReceiptLineInput = {
  description: string;
  quantity: number;
  unitAmountCents: number;
  category?: string | null;
  /** Explicit override; when omitted, the category default decides. */
  taxable?: boolean;
};

export type ComputedLine = {
  lineNo: number;
  description: string;
  quantity: number;
  unitAmountCents: number;
  lineSubtotalCents: number;
  taxable: boolean;
  category: string | null;
  taxCents: number;
};

export type ComputedTax = {
  lines: ComputedLine[];
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
  rateBps: number;
};

/**
 * Per-line tax, rounded independently: round(line_subtotal * rate_milli / 100000),
 * HALF AWAY FROM ZERO. Whole basis points stay exact because rate_milli = rate_bps × 10.
 */
function roundLineTaxMilli(lineSubtotalCents: number, rateMilli: number): number {
  if (rateMilli <= 0 || lineSubtotalCents <= 0) return 0;
  return Math.round((lineSubtotalCents * rateMilli) / 100000);
}

/** Validate and normalize the tax rate (basis points). */
export function normalizeRateBps(value: unknown): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 10000) {
    throw new CrmError(400, 'bad_rate', 'rate_bps must be an integer from 0 to 10000 (0–100%).');
  }
  return n;
}

/**
 * Compute per-line and receipt-level tax. Pure and DB-free. Only lines flagged
 * taxable are taxed; a 0 rate taxes nothing. Throws CrmError on a malformed line.
 * subtotal/tax/total are integer cents and always reconcile (total = subtotal + tax).
 */
export function computeTax(lineItems: ReceiptLineInput[], rateBps: number, opts?: ComputeTaxOptions): ComputedTax {
  if (!Array.isArray(lineItems) || lineItems.length === 0) {
    throw new CrmError(400, 'no_line_items', 'A receipt needs at least one line item.');
  }
  if (lineItems.length > 200) {
    throw new CrmError(400, 'too_many_lines', 'A receipt can have at most 200 line items.');
  }
  const rateMilli = opts?.rateMilli != null
    ? normalizeRateMilli(opts.rateMilli)
    : normalizeRateBps(rateBps) * 10;
  const rate = milliToBps(rateMilli);
  const categories = opts?.categories ?? null;

  const lines: ComputedLine[] = [];
  let subtotalCents = 0;
  let taxCents = 0;

  lineItems.forEach((raw, i) => {
    const description = String(raw?.description ?? '').trim();
    if (!description) throw new CrmError(400, 'bad_line', `Line ${i + 1} needs a description.`);
    if (description.length > 300) throw new CrmError(400, 'bad_line', `Line ${i + 1} description is too long.`);

    const quantity = Number(raw?.quantity);
    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw new CrmError(400, 'bad_line', `Line ${i + 1} quantity must be a positive integer.`);
    }
    const unitAmountCents = Number(raw?.unitAmountCents);
    if (!Number.isInteger(unitAmountCents) || unitAmountCents < 0) {
      throw new CrmError(400, 'bad_line', `Line ${i + 1} unit amount must be a non-negative integer (cents).`);
    }
    // Guard against an overflow of the integer-cents domain.
    const lineSubtotalCents = quantity * unitAmountCents;
    if (!Number.isSafeInteger(lineSubtotalCents)) {
      throw new CrmError(400, 'bad_line', `Line ${i + 1} amount is out of range.`);
    }

    const category = raw?.category == null || String(raw.category).trim() === ''
      ? null
      : String(raw.category).trim();
    // Explicit flag wins; otherwise saved Billing settings or the category default.
    const taxable = typeof raw?.taxable === 'boolean' ? raw.taxable : categoryTaxable(category, categories);
    const lineTax = taxable ? roundLineTaxMilli(lineSubtotalCents, rateMilli) : 0;

    subtotalCents += lineSubtotalCents;
    taxCents += lineTax;
    lines.push({
      lineNo: i + 1,
      description,
      quantity,
      unitAmountCents,
      lineSubtotalCents,
      taxable,
      category,
      taxCents: lineTax,
    });
  });

  return { lines, subtotalCents, taxCents, totalCents: subtotalCents + taxCents, rateBps: rate };
}

// ===========================================================================
// assembleReceipt — the compliant, itemized record with tax separately stated.
// ===========================================================================

export type ReceiptSeller = { locationId: string; locationName: string; brand: string };
export type ReceiptPaymentRef = {
  transId?: string | null;
  invoiceNumber?: string | null;
  method?: string | null;
};

export type CompliantReceipt = {
  receiptNumber: string;
  occurredOn: string;
  seller: ReceiptSeller;
  subject: { familyId: string | null; memberId: string | null };
  lineItems: ComputedLine[];
  /** Tax shown as its own line (the separately-stated tax). */
  taxLine: { description: string; rateBps: number; jurisdiction: string | null; taxCents: number };
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
  payment: ReceiptPaymentRef;
};

/** Brand for a location id. Go Ninja for the two goninja ids, LVLUP otherwise. */
export function brandForLocation(locationId: string): string {
  return locationId === 'goninjaW' || locationId === 'goninjaV' ? 'GO NINJA' : 'LVLUP';
}

const LOCATION_LABELS: Record<string, string> = {
  waunakee: 'LVLUP Waunakee',
  eastmad: 'LVLUP East Madison',
  verona: 'LVLUP Verona',
  deforest: 'LVLUP DeForest',
  goninjaW: 'Go Ninja Waunakee',
  goninjaV: 'Go Ninja Verona',
};

export function locationLabel(locationId: string): string {
  return LOCATION_LABELS[locationId] ?? locationId;
}

function rateLabel(rateBps: number): string {
  // e.g. 550 bps → "5.5%". Trim trailing zeros.
  const pct = (rateBps / 100).toFixed(2).replace(/\.?0+$/, '');
  return `${pct}%`;
}

/**
 * Assemble a compliant receipt record from a computed tax breakdown. Tax is shown
 * as its own line, totals reconcile, and the record carries the seller identity and
 * the payment reference. Throws if the totals do not reconcile (a defensive check —
 * computeTax always reconciles).
 */
export function assembleReceipt(input: {
  seller: ReceiptSeller;
  receiptNumber: string;
  occurredOn: string;
  computed: ComputedTax;
  jurisdiction: string | null;
  payment: ReceiptPaymentRef;
  subject: { familyId: string | null; memberId: string | null };
}): CompliantReceipt {
  const { computed } = input;
  if (computed.totalCents !== computed.subtotalCents + computed.taxCents) {
    throw new CrmError(500, 'receipt_unreconciled', 'Receipt totals do not reconcile.');
  }
  const taxDescription = computed.taxCents > 0
    ? `Sales tax${input.jurisdiction ? ` (${input.jurisdiction})` : ''} ${rateLabel(computed.rateBps)}`
    : 'Sales tax (none)';
  return {
    receiptNumber: input.receiptNumber,
    occurredOn: input.occurredOn,
    seller: input.seller,
    subject: input.subject,
    lineItems: computed.lines,
    taxLine: {
      description: taxDescription,
      rateBps: computed.rateBps,
      jurisdiction: input.jurisdiction,
      taxCents: computed.taxCents,
    },
    subtotalCents: computed.subtotalCents,
    taxCents: computed.taxCents,
    totalCents: computed.totalCents,
    payment: input.payment,
  };
}

// ===========================================================================
// Deterministic receipt number & idempotency key (pure, DB-free).
// ===========================================================================

const LOC_PREFIX: Record<string, string> = {
  waunakee: 'WAU',
  eastmad: 'EMAD',
  verona: 'VER',
  deforest: 'DEF',
  goninjaW: 'GNW',
  goninjaV: 'GNV',
};

function sha(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

/**
 * A stable, human-readable receipt number, deterministic from the idempotency key,
 * so a retried issue reproduces the SAME number (and the unique (location, number)
 * index also protects against a duplicate). Shape: `WAU-20261202-A1B2C3`.
 */
export function receiptNumber(locationId: string, occurredOn: string, dedupeKey: string): string {
  const prefix = LOC_PREFIX[locationId] ?? locationId.slice(0, 4).toUpperCase();
  const compactDate = occurredOn.replace(/-/g, '');
  const suffix = sha(dedupeKey).slice(0, 6).toUpperCase();
  return `${prefix}-${compactDate}-${suffix}`;
}

/**
 * Deterministic idempotency key for a receipt. A caller-supplied key always wins.
 * The default dedupes an exact re-issue: subject + date + reconciled total + a hash
 * of the itemization and the payment reference. A DIFFERENT sale (different lines,
 * amount, or payment) yields a new key and a new receipt.
 */
export function receiptDedupeKey(input: {
  idempotencyKey: string | null;
  locationId: string;
  familyId: string | null;
  memberId: string | null;
  occurredOn: string;
  computed: ComputedTax;
  payment: ReceiptPaymentRef;
}): string {
  if (input.idempotencyKey) return `k:${input.idempotencyKey}`;
  const linesSig = input.computed.lines
    .map(l => `${l.description}|${l.quantity}|${l.unitAmountCents}|${l.taxable ? 1 : 0}|${l.taxCents}`)
    .join(';');
  const paySig = `${input.payment.transId ?? ''}|${input.payment.invoiceNumber ?? ''}`;
  const digest = sha(`${linesSig}#${paySig}`).slice(0, 16);
  return `receipt:${input.locationId}:${input.familyId || '-'}:${input.memberId || '-'}:${input.occurredOn}:${input.computed.totalCents}:${digest}`;
}

// ===========================================================================
// Route — GET/PUT /v1/tax-rates, POST /v1/receipts.
// ===========================================================================

/**
 * Matches the ops-tax routes:
 *   GET  /v1/tax-rates   — read a location's active rate (staff + canSeeLocation)
 *   PUT  /v1/tax-rates   — set a location's rate            (owner + finance)
 *   POST /v1/receipts    — issue a receipt                  (finance + canSeeLocation)
 */
export function isTaxReceiptPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts.length !== 2) return false;
  if (parts[1] === 'tax-rates') return method === 'GET' || method === 'PUT' || method === 'POST';
  if (parts[1] === 'receipts') return method === 'POST';
  return false;
}

type DispatchResult = { status: number; body: unknown };

type TaxRateRow = {
  location_id: string;
  rate_bps: number;
  jurisdiction: string;
  effective_on: string;
  active: boolean;
};

type SalesTaxSettingsRow = {
  location_id: string;
  rate_milli: number;
  tuition_on: boolean;
  proshop_on: boolean;
  events_on: boolean;
  parties_on: boolean;
  jurisdiction: string | null;
};

export type ResolvedTax = {
  locationId: string;
  rateBps: number;
  rateMilli: number;
  ratePercent: number;
  jurisdiction: string | null;
  effectiveOn: string | null;
  active: boolean;
  configured: boolean;
  categories: TaxCategoryToggles;
};

function dbMissing(err: unknown): boolean {
  const code = err && typeof err === 'object' ? String((err as { code?: string }).code || '') : '';
  return code === '42P01' || code === '42703' || code === 'database_unconfigured' || code === 'ECONNREFUSED' || code === '3D000';
}

function settingsView(locationId: string, settings: SalesTaxSettingsRow | null, rateRow: TaxRateRow | null): ResolvedTax {
  if (settings) {
    const rateMilli = Number(settings.rate_milli) || 0;
    return {
      locationId,
      rateBps: milliToBps(rateMilli),
      rateMilli,
      ratePercent: milliToPercent(rateMilli),
      jurisdiction: settings.jurisdiction ? String(settings.jurisdiction) : (rateRow ? String(rateRow.jurisdiction) : null),
      effectiveOn: rateRow ? String(rateRow.effective_on) : null,
      active: rateMilli > 0,
      configured: true,
      categories: {
        tuition: settings.tuition_on === true,
        proshop: settings.proshop_on !== false,
        events: settings.events_on === true,
        parties: settings.parties_on === true,
      },
    };
  }
  const rateBps = rateRow ? Number(rateRow.rate_bps) || 0 : 0;
  return {
    locationId,
    rateBps,
    rateMilli: rateBps * 10,
    ratePercent: rateBps / 100,
    jurisdiction: rateRow ? String(rateRow.jurisdiction) : null,
    effectiveOn: rateRow ? String(rateRow.effective_on) : null,
    active: !!rateRow,
    configured: false,
    categories: { ...DEFAULT_TAX_CATEGORIES },
  };
}

/** Read the active rate for a location on or before `onDate`. Null ⇒ no rate ⇒ 0 tax. */
async function readActiveRate(pool: Sql, locationId: string, onDate: string): Promise<TaxRateRow | null> {
  const r = await pool.query(
    `select location_id, rate_bps, jurisdiction, effective_on, active
     from tax_rates
     where location_id = $1 and active = true and effective_on <= $2::date
     order by effective_on desc
     limit 1`,
    [locationId, onDate],
  );
  return r.rowCount ? (r.rows[0] as TaxRateRow) : null;
}

/** Saved Billing settings for a school. Null when the table is missing or no row exists. */
export async function readSalesTaxSettings(pool: Sql, locationId: string): Promise<SalesTaxSettingsRow | null> {
  try {
    const r = await pool.query(
      `select location_id, rate_milli, tuition_on, proshop_on, events_on, parties_on, jurisdiction
       from sales_tax_settings
       where location_id = $1`,
      [locationId],
    );
    return r.rowCount ? (r.rows[0] as SalesTaxSettingsRow) : null;
  } catch (err) {
    if (dbMissing(err)) return null;
    throw err;
  }
}

export async function resolveLocationTax(pool: Sql, locationId: string, onDate: string): Promise<ResolvedTax> {
  const [settings, rateRow] = await Promise.all([
    readSalesTaxSettings(pool, locationId),
    readActiveRate(pool, locationId, onDate).catch(err => {
      if (dbMissing(err)) return null;
      throw err;
    }),
  ]);
  return settingsView(locationId, settings, rateRow);
}

/** Wisconsin plus county sales tax, used at the register until a school saves its own rate. */
export const DEFAULT_SHOP_TAX_MILLI = 5500;

/**
 * The sales tax the register adds to shop items, in thousandths of a percent (5500 = 5.5%).
 * A rate saved in settings wins, including a saved 0 or a switched-off Pro Shop category.
 */
export async function shopTaxMilli(pool: Sql, locationId: string, onDate: string): Promise<number> {
  const tax = await resolveLocationTax(pool, locationId, onDate);
  if (!tax.configured && !tax.active) return DEFAULT_SHOP_TAX_MILLI;
  return tax.categories.proshop ? tax.rateMilli : 0;
}

/** Same rounding as the register screen: the taxable total, rounded once to the cent. */
export function shopTaxCents(taxableCents: number, rateMilli: number): number {
  return Math.round(taxableCents * rateMilli / 100_000);
}

function taxRateBody(resolved: ResolvedTax) {
  return {
    locationId: resolved.locationId,
    rateBps: resolved.rateBps,
    rateMilli: resolved.rateMilli,
    ratePercent: resolved.ratePercent,
    jurisdiction: resolved.jurisdiction,
    effectiveOn: resolved.effectiveOn,
    active: resolved.active,
    configured: resolved.configured,
    categories: resolved.categories,
  };
}

/** GET /v1/tax-rates — one school, or every school the actor can see when locationId is omitted. */
async function getTaxRate(pool: SqlPool, actor: Actor, search: URLSearchParams): Promise<DispatchResult> {
  assertStaff(actor);
  const onDate = (search.get('onDate') || '').trim() || chicagoToday();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(onDate)) throw new CrmError(400, 'bad_date', 'onDate must be YYYY-MM-DD.');
  const locationId = (search.get('locationId') || '').trim();
  if (!locationId) {
    const rates = [];
    for (const id of LOCATION_IDS) {
      if (!canSeeLocation(actor, id)) continue;
      rates.push(taxRateBody(await resolveLocationTax(pool, id, onDate)));
    }
    return {
      status: 200,
      body: {
        rates,
        defaultCategories: { ...DEFAULT_TAX_CATEGORIES },
        charged: false,
      },
    };
  }
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');

  const resolved = await resolveLocationTax(pool, locationId, onDate);
  if (!resolved.configured && !resolved.active) {
    return {
      status: 200,
      body: { locationId, rateBps: 0, jurisdiction: null, effectiveOn: null, active: false },
    };
  }
  return { status: 200, body: taxRateBody(resolved) };
}

function rateMilliFromBody(body: Record<string, unknown>): number {
  if (body.ratePercent != null || body.rate_percent != null) {
    return parseRatePercent(body.ratePercent ?? body.rate_percent);
  }
  if (body.rateMilli != null || body.rate_milli != null) {
    return normalizeRateMilli(body.rateMilli ?? body.rate_milli);
  }
  return normalizeRateBps(body.rateBps ?? body.rate_bps) * 10;
}

/** PUT /v1/tax-rates — set (upsert) a location's rate. Owners with the revenue right only. */
async function setTaxRate(pool: SqlPool, actor: Actor, body: Record<string, unknown>): Promise<DispatchResult> {
  const locationId = String(body.locationId ?? '').trim();
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  assertSettingsAccess(actor, locationId, { money: true });
  if (!isOwnerActor(actor)) throw new CrmError(403, 'owner_only', 'Only an owner can change sales tax.');

  const billingSave = body.categories != null || body.ratePercent != null || body.rate_percent != null;
  const rateMilli = rateMilliFromBody(body);
  if (billingSave && rateMilli > 20000) {
    throw new CrmError(400, 'bad_rate', 'Tax rate must be a percent from 0 to 20, with up to 3 decimal places.');
  }
  const rateBps = milliToBps(rateMilli);
  const jurisdictionRaw = String(body.jurisdiction ?? '').trim();
  const jurisdiction = jurisdictionRaw || (billingSave ? 'Sales tax' : '');
  if (!jurisdiction) throw new CrmError(400, 'jurisdiction_required', 'A jurisdiction label is required.');
  if (jurisdiction.length > 200) throw new CrmError(400, 'jurisdiction_too_long', 'jurisdiction is too long.');

  const effectiveOn = body.effectiveOn ? String(body.effectiveOn).trim() : chicagoToday();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveOn)) throw new CrmError(400, 'bad_date', 'effectiveOn must be YYYY-MM-DD.');
  const active = body.active === false ? false : true;
  const categories = billingSave ? cleanTaxCategories(body.categories) : null;

  let row: TaxRateRow | null = null;
  try {
    const r = await pool.query(
      `insert into tax_rates (location_id, rate_bps, jurisdiction, effective_on, active, actor_email)
       values ($1, $2, $3, $4::date, $5, $6)
       on conflict (location_id, effective_on)
         do update set rate_bps = excluded.rate_bps,
                       jurisdiction = excluded.jurisdiction,
                       active = excluded.active,
                       actor_email = excluded.actor_email
       returning location_id, rate_bps, jurisdiction, effective_on, active`,
      [locationId, rateBps, jurisdiction, effectiveOn, active, actor.email],
    );
    row = r.rows[0] as TaxRateRow;
  } catch (err) {
    rethrowDb(err);
  }

  let settingsSaved = false;
  if (categories) {
    try {
      await pool.query(
        `insert into sales_tax_settings
           (location_id, rate_milli, tuition_on, proshop_on, events_on, parties_on, jurisdiction, actor_email, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, now())
         on conflict (location_id)
           do update set rate_milli = excluded.rate_milli,
                         tuition_on = excluded.tuition_on,
                         proshop_on = excluded.proshop_on,
                         events_on = excluded.events_on,
                         parties_on = excluded.parties_on,
                         jurisdiction = excluded.jurisdiction,
                         actor_email = excluded.actor_email,
                         updated_at = now()`,
        [locationId, rateMilli, categories.tuition, categories.proshop, categories.events, categories.parties, jurisdiction, actor.email],
      );
      settingsSaved = true;
    } catch (err) {
      if (!dbMissing(err)) rethrowDb(err);
    }
  }

  const resolved = settingsSaved
    ? settingsView(locationId, {
        location_id: locationId,
        rate_milli: rateMilli,
        tuition_on: categories!.tuition,
        proshop_on: categories!.proshop,
        events_on: categories!.events,
        parties_on: categories!.parties,
        jurisdiction,
      }, row)
    : settingsView(locationId, null, row);

  return {
    status: 200,
    body: {
      ...taxRateBody(resolved),
      persisted: true,
      settingsPersisted: settingsSaved,
      charged: false,
    },
  };
}

type Resolved = { familyId: string | null; memberId: string | null };

/** Resolve the receipt subject server-side. A member supplies its family. */
async function resolveSubject(pool: SqlPool, body: Record<string, unknown>): Promise<Resolved> {
  const rawMember = body.memberId == null ? '' : String(body.memberId).trim();
  const rawFamily = body.familyId == null ? '' : String(body.familyId).trim();
  if (rawMember) {
    const id = assertUuid(rawMember);
    const row = await pool.query(`select id, family_id from members where id = $1`, [id]);
    if (!row.rowCount) throw new CrmError(404, 'unknown_member', 'That member is not recognized.');
    return {
      memberId: id,
      familyId: row.rows[0].family_id ? String(row.rows[0].family_id) : (rawFamily ? assertUuid(rawFamily) : null),
    };
  }
  if (rawFamily) {
    const id = assertUuid(rawFamily);
    const row = await pool.query(`select id from families where id = $1`, [id]);
    if (!row.rowCount) throw new CrmError(404, 'unknown_family', 'That family is not recognized.');
    return { memberId: null, familyId: id };
  }
  throw new CrmError(400, 'no_subject', 'A memberId or familyId is required.');
}

type ReceiptRow = {
  id: string;
  receipt_number: string;
  location_id: string;
  family_id: string | null;
  member_id: string | null;
  occurred_on: string;
  subtotal_cents: number;
  tax_cents: number;
  total_cents: number;
  applied_rate_bps: number;
  jurisdiction: string | null;
  original_trans_id: string | null;
  original_invoice_number: string | null;
};

function receiptResponse(row: ReceiptRow, compliant: CompliantReceipt, extra: Record<string, unknown>) {
  return {
    id: String(row.id),
    receiptNumber: String(row.receipt_number),
    locationId: String(row.location_id),
    familyId: row.family_id ? String(row.family_id) : null,
    memberId: row.member_id ? String(row.member_id) : null,
    occurredOn: String(row.occurred_on),
    subtotalCents: Number(row.subtotal_cents),
    taxCents: Number(row.tax_cents),
    totalCents: Number(row.total_cents),
    appliedRateBps: Number(row.applied_rate_bps),
    jurisdiction: row.jurisdiction ? String(row.jurisdiction) : null,
    receipt: compliant,
    ...extra,
  };
}

/**
 * POST /v1/receipts — issue a compliant receipt. Finance-scoped. Computes tax
 * SERVER-SIDE from the location's active rate (a client never dictates the tax),
 * assembles the compliant record, and writes the receipt + its line items in one
 * transaction. Idempotent on a deterministic key — a retried issue is a no-op. It
 * never charges a card or calls the gateway.
 */
async function issueReceipt(pool: SqlPool, actor: Actor, body: Record<string, unknown>): Promise<DispatchResult> {
  assertFinance(actor);
  const locationId = String(body.locationId ?? '').trim();
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');

  const occurredOn = body.occurredOn ? String(body.occurredOn).trim() : chicagoToday();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(occurredOn)) throw new CrmError(400, 'bad_date', 'occurredOn must be YYYY-MM-DD.');

  const lineItems = Array.isArray(body.lineItems) ? body.lineItems : body.lines;
  if (!Array.isArray(lineItems)) throw new CrmError(400, 'no_line_items', 'A receipt needs line items.');

  const subject = await resolveSubject(pool, body);

  // Server computes the tax from saved Billing settings when present, otherwise
  // the location's active tax_rates row. An unconfigured school stays at 0 tax
  // with the receipt-engine category defaults.
  const resolved = await resolveLocationTax(pool, locationId, occurredOn);
  const rateBps = resolved.rateBps;
  const jurisdiction = resolved.jurisdiction;
  const computed = computeTax(lineItems as ReceiptLineInput[], rateBps, {
    rateMilli: resolved.rateMilli,
    categories: resolved.configured ? resolved.categories : null,
  });

  // Optional payment reference (null for a ledger/cash receipt).
  const paymentRaw = (body.payment && typeof body.payment === 'object' ? body.payment : {}) as Record<string, unknown>;
  const transId = paymentRaw.transId == null ? null : String(paymentRaw.transId).trim() || null;
  if (transId !== null && !/^\d{1,20}$/.test(transId)) {
    throw new CrmError(400, 'bad_ref_trans', 'A payment transId must be a transaction id.');
  }
  const invoiceNumber = paymentRaw.invoiceNumber == null ? null : String(paymentRaw.invoiceNumber).trim() || null;
  const method = paymentRaw.method == null ? null : String(paymentRaw.method).trim() || null;
  const payment: ReceiptPaymentRef = { transId, invoiceNumber, method };

  const idempRaw = body.idempotencyKey ?? body.idempotency_key;
  const idempotencyKey = idempRaw == null || String(idempRaw).trim() === '' ? null : String(idempRaw).trim();

  const dedupeKey = receiptDedupeKey({
    idempotencyKey,
    locationId,
    familyId: subject.familyId,
    memberId: subject.memberId,
    occurredOn,
    computed,
    payment,
  });
  const number = receiptNumber(locationId, occurredOn, dedupeKey);

  const seller: ReceiptSeller = {
    locationId,
    locationName: locationLabel(locationId),
    brand: brandForLocation(locationId),
  };
  const compliant = assembleReceipt({
    seller,
    receiptNumber: number,
    occurredOn,
    computed,
    jurisdiction,
    payment,
    subject,
  });

  let row: ReceiptRow | null = null;
  let idempotent = false;
  try {
    const result = await withTx(pool, async (client: Sql) => {
      // Idempotency first — an identical prior issue short-circuits to a no-op.
      const existing = await client.query(
        `select id, receipt_number, location_id, family_id, member_id, occurred_on,
                subtotal_cents, tax_cents, total_cents, applied_rate_bps, jurisdiction,
                original_trans_id, original_invoice_number
         from receipts where idempotency_key = $1`,
        [dedupeKey],
      );
      if (existing.rowCount) return { row: existing.rows[0] as ReceiptRow, created: false };

      const ins = await client.query(
        `insert into receipts
           (receipt_number, location_id, family_id, member_id, occurred_on,
            subtotal_cents, tax_cents, total_cents, applied_rate_bps, jurisdiction,
            original_trans_id, original_invoice_number, actor_staff_id, actor_email, idempotency_key)
         values ($1, $2, $3, $4, $5::date, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         on conflict (idempotency_key) do nothing
         returning id, receipt_number, location_id, family_id, member_id, occurred_on,
                   subtotal_cents, tax_cents, total_cents, applied_rate_bps, jurisdiction,
                   original_trans_id, original_invoice_number`,
        [
          number, locationId, subject.familyId, subject.memberId, occurredOn,
          computed.subtotalCents, computed.taxCents, computed.totalCents, computed.rateBps, jurisdiction,
          transId, invoiceNumber,
          // The signed-token Actor carries no staff_users id, only an email.
          null, actor.email, dedupeKey,
        ],
      );
      if (!ins.rowCount) {
        // Lost a concurrent race on the same key: the winner is already written.
        const winner = await client.query(
          `select id, receipt_number, location_id, family_id, member_id, occurred_on,
                  subtotal_cents, tax_cents, total_cents, applied_rate_bps, jurisdiction,
                  original_trans_id, original_invoice_number
           from receipts where idempotency_key = $1`,
          [dedupeKey],
        );
        return { row: winner.rows[0] as ReceiptRow, created: false };
      }
      const created = ins.rows[0] as ReceiptRow;
      // Write the itemization in the same transaction.
      for (const line of computed.lines) {
        await client.query(
          `insert into receipt_line_items
             (receipt_id, line_no, description, quantity, unit_amount_cents, line_subtotal_cents, taxable, category, tax_cents)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [created.id, line.lineNo, line.description, line.quantity, line.unitAmountCents,
            line.lineSubtotalCents, line.taxable, line.category, line.taxCents],
        );
      }
      return { row: created, created: true };
    });
    row = result.row;
    idempotent = !result.created;
  } catch (err) {
    rethrowDb(err);
  }

  return {
    status: idempotent ? 200 : 201,
    body: receiptResponse(row!, compliant, { idempotent }),
  };
}

/** Dispatch the ops-tax routes. Returns a `{ status, body }` DispatchResult. */
export async function handleTaxReceipts(ctx: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: TaxEnv;
}): Promise<DispatchResult> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (ctx.parts[1] === 'tax-rates') {
    if (ctx.method === 'GET') return getTaxRate(ctx.pool, ctx.actor, ctx.search);
    return setTaxRate(ctx.pool, ctx.actor, ctx.body); // PUT / POST
  }
  // /v1/receipts
  return issueReceipt(ctx.pool, ctx.actor, ctx.body);
}

// Re-export so the route module and tests share the canonical location list.
export { LOCATION_IDS };
