/**
 * Unified discount engine.
 *
 * ONE discount primitive and ONE applyDiscounts(cart, context) layer that every
 * checkout calls — membership conversion, camp/event registration, pro shop.
 * Discount logic is never baked per-feature.
 *
 * A discount is a value (percent | fixed | free_item | free_period) that
 * applies_to membership | event | retail | any, fired by a code or an automatic
 * rule, inside an active window, with usage limits, a minimum purchase, an
 * eligibility band (any | new | existing), a location/brand scope, and a
 * stackable flag. Stacking is NON-stacking by default: one entered code per
 * order, multiple automatic rules resolve best-wins; `stackable` opts in.
 *
 * A DEFERRED discount does not reduce the order total. It is scheduled to a
 * future billing cycle (deferredCycle) and applied by the gated billing run at
 * that cycle. This is how the referral free 2nd installment works.
 *
 * NOTHING here charges, credits live, or submits anything. Tax applies AFTER the
 * discount: feed the discounted line subtotals to the tax engine (computeTax).
 * Gift cards / account credit are TENDER and the prepaid 15% is a PLAN TERM —
 * neither is a discount, and neither is handled here.
 */
import { CrmError } from './errors.ts';
import { assertStaff, type Actor } from './auth.ts';
import { platformRoleOf } from './scope.ts';

export type Queryable = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
};

export type DispatchResult = { status: number; body: unknown };

export type DiscountValue =
  | { kind: 'percent'; percent: number }
  | { kind: 'fixed'; amountCents: number }
  | { kind: 'free_item'; itemRef: string }
  | { kind: 'free_period'; periods: number };

export type AppliesTo = 'membership' | 'event' | 'retail' | 'any';
export type MembershipScope = 'all' | 'program' | 'tier' | 'plan';
export type Eligibility = 'any' | 'new' | 'existing';

export type Discount = {
  id: string;
  code: string | null;
  label: string;
  value: DiscountValue;
  appliesTo: AppliesTo;
  scope: MembershipScope;
  scopeRef: string | null;
  trigger: 'code' | 'automatic_rule';
  ruleKey: string | null;
  stackable: boolean;
  deferred: boolean;
  deferredCycle: number | null;
  active: boolean;
  startsOn: string | null;
  endsOn: string | null;
  usageLimitTotal: number | null;
  usageLimitPerCustomer: number | null;
  minPurchaseCents: number | null;
  eligibility: Eligibility;
  locationId: string | null;
  brand: string | null;
};

export type CartLine = {
  lineId: string;
  /** The line's category. 'any' is treated as a catch-all match. */
  kind: AppliesTo;
  program?: string | null;
  tier?: string | null;
  planId?: string | null;
  /** Line total in integer cents (unit * quantity already folded). */
  amountCents: number;
  quantity?: number;
};

export type Cart = {
  lines: CartLine[];
  locationId: string;
  brand?: string | null;
  /** The single code the customer entered, if any. */
  code?: string | null;
};

export type DiscountContext = {
  on: string; // YYYY-MM-DD
  /** New vs existing customer, for the eligibility band. */
  customerStatus?: Eligibility;
  /** discountId -> how many times it has ever been redeemed. */
  totalRedemptions?: Record<string, number>;
  /** discountId -> how many times THIS customer has redeemed it. */
  customerRedemptions?: Record<string, number>;
  /**
   * Which billing cycle this resolution targets. 1 (the default) is order time:
   * deferred discounts never reduce an order-time cart. A resolution at the
   * deferred cycle applies the matching deferred discount.
   */
  cycleIndex?: number;
};

export type AppliedDiscount = {
  discountId: string;
  code: string | null;
  label: string;
  valueKind: DiscountValue['kind'];
  amountCents: number;
  stackable: boolean;
  trigger: Discount['trigger'];
  ruleKey: string | null;
};

export type DeferredAward = {
  discountId: string;
  label: string;
  valueKind: DiscountValue['kind'];
  cycleIndex: number;
  /** Best estimate of the cents this would waive at the target cycle, on today's prices. */
  estimatedCents: number;
};

export type DiscountResult = {
  charged: false;
  preview: true;
  cycleIndex: number;
  subtotalCents: number;
  discountCents: number;
  /** subtotal - discount, pre-tax. Feed the per-line dueCents to the tax engine. */
  totalCents: number;
  lines: Array<{ lineId: string; subtotalCents: number; discountCents: number; dueCents: number }>;
  applied: AppliedDiscount[];
  deferred: DeferredAward[];
  skipped: Array<{ discountId: string; code: string | null; reason: string }>;
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function assertCents(name: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new CrmError(400, 'bad_amount', `${name} must be a whole number of cents >= 0.`);
  }
  return value;
}

export function normalizeCode(raw: unknown): string {
  return String(raw || '').trim().toUpperCase();
}

/** A line is in scope for a discount by category and, for membership, by program/tier/plan. */
export function lineMatches(discount: Discount, line: CartLine): boolean {
  if (discount.appliesTo !== 'any' && line.kind !== 'any' && line.kind !== discount.appliesTo) return false;
  if (discount.appliesTo === 'membership' && discount.scope !== 'all') {
    const ref = String(discount.scopeRef || '');
    if (!ref) return false;
    if (discount.scope === 'program') return String(line.program || '') === ref;
    if (discount.scope === 'tier') return String(line.tier || '') === ref;
    if (discount.scope === 'plan') return String(line.planId || '') === ref;
  }
  return true;
}

/** Cents a discount would take off a set of applicable line amounts (already reduced by prior discounts). */
export function discountAmountFor(value: DiscountValue, lineAmounts: number[]): number {
  const total = lineAmounts.reduce((sum, cents) => sum + Math.max(0, cents), 0);
  if (total <= 0) return 0;
  switch (value.kind) {
    case 'percent':
      return Math.min(total, Math.round(total * value.percent / 100));
    case 'fixed':
      return Math.min(total, value.amountCents);
    case 'free_item': {
      // "Free item" waives the cheapest applicable line (a buy-one-get-one style gift).
      const positive = lineAmounts.filter(cents => cents > 0);
      if (!positive.length) return 0;
      return Math.min(...positive);
    }
    case 'free_period':
      // One (or more) whole installments free: the full applicable total, capped to
      // the periods available in this cart. At order time a cart is one period.
      return total;
    default:
      return 0;
  }
}

type Reason =
  | 'inactive' | 'window' | 'location' | 'brand' | 'eligibility'
  | 'min_purchase' | 'usage_total' | 'usage_customer' | 'no_match' | 'code_mismatch';

function eligibilityReason(discount: Discount, cart: Cart, ctx: DiscountContext, subtotal: number): Reason | null {
  if (!discount.active) return 'inactive';
  const on = DAY.test(ctx.on) ? ctx.on : '';
  if (discount.startsOn && on && on < discount.startsOn) return 'window';
  if (discount.endsOn && on && on > discount.endsOn) return 'window';
  if (discount.locationId && discount.locationId !== cart.locationId) return 'location';
  if (discount.brand && cart.brand && discount.brand !== cart.brand) return 'brand';
  if (discount.eligibility !== 'any' && ctx.customerStatus && ctx.customerStatus !== discount.eligibility) {
    return 'eligibility';
  }
  if (discount.minPurchaseCents != null && subtotal < discount.minPurchaseCents) return 'min_purchase';
  if (discount.usageLimitTotal != null) {
    const used = ctx.totalRedemptions?.[discount.id] || 0;
    if (used >= discount.usageLimitTotal) return 'usage_total';
  }
  if (discount.usageLimitPerCustomer != null) {
    const used = ctx.customerRedemptions?.[discount.id] || 0;
    if (used >= discount.usageLimitPerCustomer) return 'usage_customer';
  }
  return null;
}

/**
 * The one layer every checkout calls. Finds the eligible automatic rules and the
 * entered code, applies them per the non-stacking / best-wins / stackable policy,
 * and returns adjusted lines plus the applied and the deferred discounts.
 *
 * Never charges. Tax applies after: pass the returned per-line dueCents (or
 * totalCents) to the tax engine.
 */
export function applyDiscounts(cart: Cart, ctx: DiscountContext, catalog: Discount[]): DiscountResult {
  const lines = cart.lines.map(line => ({ ...line, amountCents: assertCents('amountCents', line.amountCents) }));
  const subtotalCents = lines.reduce((sum, line) => sum + line.amountCents, 0);
  const cycleIndex = ctx.cycleIndex && ctx.cycleIndex >= 1 ? ctx.cycleIndex : 1;
  const enteredCode = normalizeCode(cart.code);

  const applied: AppliedDiscount[] = [];
  const deferred: DeferredAward[] = [];
  const skipped: DiscountResult['skipped'] = [];

  // Running per-line remaining amount; stackables and the chosen exclusive chip away at it.
  const remaining = new Map<string, number>(lines.map(line => [line.lineId, line.amountCents]));
  const lineDiscount = new Map<string, number>(lines.map(line => [line.lineId, 0]));

  // A discount's applicable lines (in scope) with their current remaining amounts.
  const applicableLines = (discount: Discount) => lines.filter(line => lineMatches(discount, line));

  const stackables: Discount[] = [];
  const exclusives: Discount[] = [];

  for (const discount of catalog) {
    // A code discount is eligible only when its code is the one the customer entered.
    if (discount.trigger === 'code') {
      if (!enteredCode || !discount.code || normalizeCode(discount.code) !== enteredCode) {
        continue; // not the entered code; silent (do not leak other codes)
      }
    }
    const reason = eligibilityReason(discount, cart, ctx, subtotalCents);
    if (reason) {
      skipped.push({ discountId: discount.id, code: discount.code, reason });
      continue;
    }
    const matched = applicableLines(discount);
    if (!matched.length) {
      skipped.push({ discountId: discount.id, code: discount.code, reason: 'no_match' as Reason });
      continue;
    }
    // Deferred: never reduces this cart unless this resolution targets its cycle.
    if (discount.deferred) {
      const target = discount.deferredCycle || 2;
      if (cycleIndex !== target) {
        deferred.push({
          discountId: discount.id,
          label: discount.label,
          valueKind: discount.value.kind,
          cycleIndex: target,
          estimatedCents: discountAmountFor(discount.value, matched.map(line => line.amountCents)),
        });
        continue;
      }
      // We ARE at the target cycle: fall through and apply like a normal discount.
    }
    (discount.stackable ? stackables : exclusives).push(discount);
  }

  const applyTo = (discount: Discount): number => {
    const matched = applicableLines(discount);
    const amounts = matched.map(line => remaining.get(line.lineId) || 0);
    const total = discountAmountFor(discount.value, amounts);
    if (total <= 0) return 0;
    // Spread the discount across the matched lines proportionally to remaining amount.
    const pool = amounts.reduce((sum, cents) => sum + cents, 0);
    let left = total;
    matched.forEach((line, index) => {
      const rem = remaining.get(line.lineId) || 0;
      const isLast = index === matched.length - 1;
      const share = isLast ? Math.min(rem, left) : Math.min(rem, Math.round(total * (rem / pool)));
      const take = Math.max(0, Math.min(rem, share, left));
      remaining.set(line.lineId, rem - take);
      lineDiscount.set(line.lineId, (lineDiscount.get(line.lineId) || 0) + take);
      left -= take;
    });
    return total - left;
  };

  // Stackables apply first, in catalog order, each on the remaining amounts.
  for (const discount of stackables) {
    const taken = applyTo(discount);
    if (taken > 0) {
      applied.push({
        discountId: discount.id, code: discount.code, label: discount.label,
        valueKind: discount.value.kind, amountCents: taken, stackable: true,
        trigger: discount.trigger, ruleKey: discount.ruleKey,
      });
    } else {
      skipped.push({ discountId: discount.id, code: discount.code, reason: 'no_match' });
    }
  }

  // Among exclusives (non-stackable): best-wins — the single one that takes the most.
  if (exclusives.length) {
    let best: { discount: Discount; cents: number } | null = null;
    for (const discount of exclusives) {
      const amounts = applicableLines(discount).map(line => remaining.get(line.lineId) || 0);
      const cents = discountAmountFor(discount.value, amounts);
      if (!best || cents > best.cents) best = { discount, cents };
    }
    if (best && best.cents > 0) {
      const taken = applyTo(best.discount);
      applied.push({
        discountId: best.discount.id, code: best.discount.code, label: best.discount.label,
        valueKind: best.discount.value.kind, amountCents: taken, stackable: false,
        trigger: best.discount.trigger, ruleKey: best.discount.ruleKey,
      });
      for (const discount of exclusives) {
        if (discount.id !== best.discount.id) {
          skipped.push({ discountId: discount.id, code: discount.code, reason: 'best_wins' as Reason });
        }
      }
    }
  }

  const outLines = lines.map(line => {
    const d = lineDiscount.get(line.lineId) || 0;
    return { lineId: line.lineId, subtotalCents: line.amountCents, discountCents: d, dueCents: line.amountCents - d };
  });
  const discountCents = outLines.reduce((sum, line) => sum + line.discountCents, 0);

  return {
    charged: false,
    preview: true,
    cycleIndex,
    subtotalCents,
    discountCents,
    totalCents: subtotalCents - discountCents,
    lines: outLines,
    applied,
    deferred,
    skipped,
  };
}

// ===========================================================================
// Row mapping + DB-backed helpers (thin). Everything here previews/records only.
// ===========================================================================

export function discountFromRow(row: Record<string, any>): Discount {
  const kind = String(row.value_kind) as DiscountValue['kind'];
  let value: DiscountValue;
  if (kind === 'percent') value = { kind, percent: Number(row.value_percent) };
  else if (kind === 'fixed') value = { kind, amountCents: Number(row.value_amount_cents) };
  else if (kind === 'free_item') value = { kind, itemRef: String(row.value_item_ref || '') };
  else value = { kind: 'free_period', periods: Number(row.value_free_periods || 1) };
  return {
    id: String(row.id),
    code: row.code == null ? null : String(row.code),
    label: String(row.label || ''),
    value,
    appliesTo: String(row.applies_to || 'any') as AppliesTo,
    scope: String(row.applies_scope || 'all') as MembershipScope,
    scopeRef: row.applies_ref == null ? null : String(row.applies_ref),
    trigger: String(row.trigger) as Discount['trigger'],
    ruleKey: row.rule_key == null ? null : String(row.rule_key),
    stackable: row.stackable === true,
    deferred: row.deferred === true,
    deferredCycle: row.deferred_cycle == null ? null : Number(row.deferred_cycle),
    active: row.active !== false,
    startsOn: row.starts_on == null ? null : String(row.starts_on).slice(0, 10),
    endsOn: row.ends_on == null ? null : String(row.ends_on).slice(0, 10),
    usageLimitTotal: row.usage_limit_total == null ? null : Number(row.usage_limit_total),
    usageLimitPerCustomer: row.usage_limit_per_customer == null ? null : Number(row.usage_limit_per_customer),
    minPurchaseCents: row.min_purchase_cents == null ? null : Number(row.min_purchase_cents),
    eligibility: String(row.eligibility || 'any') as Eligibility,
    locationId: row.location_id == null ? null : String(row.location_id),
    brand: row.brand == null ? null : String(row.brand),
  };
}

/** Load the automatic rules in scope plus, when supplied, the one entered code. */
export async function loadDiscounts(
  client: Queryable,
  input: { locationId: string; brand?: string | null; code?: string | null },
): Promise<Discount[]> {
  const code = normalizeCode(input.code);
  const rows = await client.query(
    `select * from discount_definitions
     where active = true
       and (location_id is null or location_id = $1)
       and (brand is null or $2::text is null or brand = $2::brand_code)
       and (
         trigger = 'automatic_rule'
         or ($3 <> '' and trigger = 'code' and code = $3)
       )
     order by stackable desc, created_at`,
    [input.locationId, input.brand || null, code],
  );
  return rows.rows.map(discountFromRow);
}

/**
 * Schedule a deferred (installment-targeted) discount. This is the free 2nd
 * installment mechanism. It writes an inert deferred_discounts row — it NEVER
 * charges and NEVER credits a live ledger. The gated billing run applies it at
 * the target cycle.
 */
export async function scheduleDeferredDiscount(client: Queryable, input: {
  discountId?: string | null;
  familyId: string;
  memberId?: string | null;
  membershipId?: string | null;
  locationId: string;
  cycleIndex: number;
  value: DiscountValue;
  source?: 'manual' | 'referral' | 'promo' | 'rule';
  sourceRef?: string | null;
  scheduledOn?: string | null;
}): Promise<{ id: string; status: 'scheduled' }> {
  const v = input.value;
  const rows = await client.query(
    `insert into deferred_discounts
       (discount_id, family_id, member_id, membership_id, location_id, cycle_index,
        value_kind, value_percent, value_amount_cents, value_free_periods,
        status, source, source_ref, scheduled_on)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'scheduled', $11, $12, $13)
     returning id`,
    [
      input.discountId || null, input.familyId, input.memberId || null, input.membershipId || null,
      input.locationId, input.cycleIndex,
      v.kind,
      v.kind === 'percent' ? v.percent : null,
      v.kind === 'fixed' ? v.amountCents : null,
      v.kind === 'free_period' ? v.periods : null,
      input.source || 'manual', input.sourceRef || null, input.scheduledOn || null,
    ],
  );
  return { id: String(rows.rows[0].id), status: 'scheduled' };
}

/** Record a discount resolution against a cart. Inert (previewed). Not a charge. */
export async function recordRedemption(client: Queryable, input: {
  discountId: string;
  familyId?: string | null;
  memberId?: string | null;
  locationId?: string | null;
  cartRef?: string | null;
  appliedCents: number;
  deferred?: boolean;
  cycleIndex?: number | null;
  status?: 'previewed' | 'scheduled' | 'applied' | 'reversed';
}): Promise<{ id: string }> {
  const rows = await client.query(
    `insert into discount_redemptions
       (discount_id, family_id, member_id, location_id, cart_ref, applied_cents, deferred, cycle_index, status)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     returning id`,
    [
      input.discountId, input.familyId || null, input.memberId || null, input.locationId || null,
      input.cartRef || null, assertCents('appliedCents', input.appliedCents),
      input.deferred === true, input.cycleIndex || null, input.status || 'previewed',
    ],
  );
  return { id: String(rows.rows[0].id) };
}

export function discountsEnabled(env: { DISCOUNTS_ENABLED?: string } | undefined): boolean {
  return env?.DISCOUNTS_ENABLED === '1';
}

// ===========================================================================
// Routes.
//   GET  /v1/discounts                  — list the catalog (staff, scoped)
//   POST /v1/discounts                  — create a definition (staff/admin)
//   POST /v1/discounts/apply-preview    — resolve a cart (any signed-in actor)
// Management writes config only — they never charge. apply-preview is pure math.
// ===========================================================================

export function isDiscountPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'discounts') return false;
  if (parts.length === 2) return method === 'GET' || method === 'POST';
  if (parts.length === 3 && parts[2] === 'apply-preview') return method === 'POST';
  return false;
}

function parseValue(body: Record<string, unknown>): DiscountValue {
  const kind = String(body.valueKind ?? body.value_kind ?? '');
  if (kind === 'percent') return { kind, percent: Number(body.percent ?? body.value_percent) };
  if (kind === 'fixed') return { kind, amountCents: assertCents('amountCents', Number(body.amountCents ?? body.value_amount_cents)) };
  if (kind === 'free_item') return { kind, itemRef: String(body.itemRef ?? body.value_item_ref ?? '') };
  if (kind === 'free_period') return { kind, periods: Number(body.periods ?? body.value_free_periods ?? 1) };
  throw new CrmError(400, 'bad_value', 'valueKind must be percent, fixed, free_item, or free_period.');
}

function parseCartLine(raw: unknown, index: number): CartLine {
  const row = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const kind = String(row.kind || 'any');
  if (!['membership', 'event', 'retail', 'any'].includes(kind)) {
    throw new CrmError(400, 'bad_line', `Line ${index} has an unknown kind.`);
  }
  return {
    lineId: String(row.lineId ?? row.line_id ?? `line-${index}`),
    kind: kind as AppliesTo,
    program: row.program == null ? null : String(row.program),
    tier: row.tier == null ? null : String(row.tier),
    planId: row.planId == null ? null : String(row.planId ?? row.plan_id),
    amountCents: assertCents('amountCents', Number(row.amountCents ?? row.amount_cents)),
    quantity: row.quantity == null ? undefined : Number(row.quantity),
  };
}

export async function handleDiscounts(ctx: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: Queryable;
  env: { DISCOUNTS_ENABLED?: string };
}): Promise<DispatchResult> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');

  // apply-preview: resolve a cart. Any signed-in actor may preview a price.
  if (ctx.parts[2] === 'apply-preview') {
    const body = ctx.body || {};
    const linesRaw = Array.isArray(body.lines) ? body.lines : [];
    if (!linesRaw.length) throw new CrmError(400, 'no_lines', 'A cart needs at least one line.');
    const cart: Cart = {
      lines: linesRaw.map((row, i) => parseCartLine(row, i)),
      locationId: String(body.locationId ?? body.location_id ?? ''),
      brand: body.brand == null ? null : String(body.brand),
      code: body.code == null ? null : String(body.code),
    };
    if (!cart.locationId) throw new CrmError(400, 'bad_location', 'A locationId is required.');
    const catalog = await loadDiscounts(ctx.pool, { locationId: cart.locationId, brand: cart.brand, code: cart.code });
    const result = applyDiscounts(cart, {
      on: String(body.on || new Date().toISOString().slice(0, 10)),
      customerStatus: body.customerStatus == null ? undefined : (String(body.customerStatus) as Eligibility),
      cycleIndex: body.cycleIndex == null ? undefined : Number(body.cycleIndex),
    }, catalog);
    return { status: 200, body: { ...result, discountsEnabled: discountsEnabled(ctx.env) } };
  }

  // Everything below is staff management.
  assertStaff(ctx.actor);

  if (ctx.method === 'GET') {
    const loc = ctx.search.get('locationId') || ctx.search.get('location');
    const rows = await ctx.pool.query(
      `select * from discount_definitions
       where ($1::text is null or location_id is null or location_id = $1)
       order by stackable desc, created_at`,
      [loc],
    );
    return { status: 200, body: { discounts: rows.rows.map(discountFromRow), discountsEnabled: discountsEnabled(ctx.env) } };
  }

  // POST /v1/discounts — create a definition. Config only; never charges.
  const body = ctx.body || {};
  const value = parseValue(body);
  const trigger = String(body.trigger || '');
  if (trigger !== 'code' && trigger !== 'automatic_rule') {
    throw new CrmError(400, 'bad_trigger', 'trigger must be code or automatic_rule.');
  }
  const code = body.code == null ? null : normalizeCode(body.code);
  const locationId = body.locationId == null ? null : String(body.locationId ?? body.location_id);
  if (!locationId && platformRoleOf(ctx.actor) !== 'owner') {
    throw new CrmError(403, 'forbidden', 'Choose a school. Only an owner can create a discount for every school.');
  }
  if (ctx.actor.role === 'staff' && locationId && !ctx.actor.locationIds.includes(locationId)) {
    throw new CrmError(403, 'forbidden', 'That school is not in your scope.');
  }
  const deferred = body.deferred === true || body.deferred === '1';
  const rows = await ctx.pool.query(
    `insert into discount_definitions
       (code, label, value_kind, value_percent, value_amount_cents, value_item_ref, value_free_periods,
        applies_to, applies_scope, applies_ref, trigger, rule_key, stackable, deferred, deferred_cycle,
        active, starts_on, ends_on, usage_limit_total, usage_limit_per_customer, min_purchase_cents,
        eligibility, location_id, brand)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24)
     returning *`,
    [
      code,
      String(body.label || ''),
      value.kind,
      value.kind === 'percent' ? value.percent : null,
      value.kind === 'fixed' ? value.amountCents : null,
      value.kind === 'free_item' ? value.itemRef : null,
      value.kind === 'free_period' ? value.periods : null,
      String(body.appliesTo ?? body.applies_to ?? 'any'),
      String(body.scope ?? body.applies_scope ?? 'all'),
      body.scopeRef == null ? null : String(body.scopeRef ?? body.applies_ref),
      trigger,
      body.ruleKey == null ? null : String(body.ruleKey ?? body.rule_key),
      body.stackable === true || body.stackable === '1',
      deferred,
      deferred ? Number(body.deferredCycle ?? body.deferred_cycle ?? 2) : null,
      body.active === false ? false : true,
      body.startsOn == null ? null : String(body.startsOn ?? body.starts_on),
      body.endsOn == null ? null : String(body.endsOn ?? body.ends_on),
      body.usageLimitTotal == null ? null : Number(body.usageLimitTotal),
      body.usageLimitPerCustomer == null ? null : Number(body.usageLimitPerCustomer),
      body.minPurchaseCents == null ? null : Number(body.minPurchaseCents),
      String(body.eligibility || 'any'),
      locationId,
      body.brand == null ? null : String(body.brand),
    ],
  );
  return { status: 201, body: { discount: discountFromRow(rows.rows[0]), discountsEnabled: discountsEnabled(ctx.env) } };
}
