/**
 * Point-of-sale charge DRAFT (staff "Create a charge" on a member profile, like
 * GymDesk). A charge is assembled from line items — each one a MISC charge, an
 * EVENT registration, or a CATALOG/pro-shop ITEM — and every line carries one of
 * the canonical revenue categories so the money lands in the right financial
 * bucket (the same category ids QBO export maps to income accounts).
 *
 *   - GET  /v1/pos/categories  → the revenue categories a line can use (ungated read)
 *   - POST /v1/pos/charge      → validate the cart, return the priced draft + the
 *                                per-category breakdown. GATED by POS_CHARGES_ENABLED.
 *
 * This endpoint NEVER charges a card. Default (POS_CHARGES_ENABLED !== '1') it
 * returns { disabled: true, persisted: false, charged: false } with the validated
 * draft so staff can preview the cart. Even with the flag on it returns
 * charged: false — the processor call + ledger write (via charge-gate / charge-ledger,
 * which stay gated by BILLING_CHARGES_ENABLED and sandbox-only) is a separate,
 * out-of-scope step. Staff/admin only.
 */
import { CrmError } from './errors.ts';
import { assertStaff, type Actor } from './auth.ts';
import { findCardPayload } from './card-guard.ts';

export type PosChargeEnv = {
  /** Gates persistence of a POS charge. Default off. While off, draft-only. */
  POS_CHARGES_ENABLED?: string;
  /** The processor gate. A real charge additionally requires this (and sandbox). */
  BILLING_CHARGES_ENABLED?: string;
  AUTHORIZENET_LIVE?: string;
};

export function posChargesEnabled(env: PosChargeEnv | undefined): boolean {
  return env?.POS_CHARGES_ENABLED === '1';
}

/**
 * The canonical revenue categories. Ids match qbo-export's SEED category rows, so a
 * POS line booked to `retail` posts to the same income account the QBO export uses.
 * Do not invent new ids here without adding the matching QBO account there.
 */
export const POS_REVENUE_CATEGORIES = [
  { id: 'tuition', label: 'Tuition', brand: 'LVLUP' },
  { id: 'events', label: 'Events', brand: 'LVLUP' },
  { id: 'tournaments', label: 'Tournaments', brand: 'LVLUP' },
  { id: 'retail', label: 'Retail / Pro Shop', brand: 'LVLUP' },
  { id: 'private_lessons', label: 'Private Lessons', brand: 'LVLUP' },
  { id: 'lvlup_parties', label: 'Birthday Parties', brand: 'LVLUP' },
  { id: 'gn_classes', label: 'Classes', brand: 'GO NINJA' },
  { id: 'gn_after_school', label: 'After School', brand: 'GO NINJA' },
  { id: 'gn_summer_camp', label: 'Summer Camp', brand: 'GO NINJA' },
  { id: 'gn_events', label: 'Events', brand: 'GO NINJA' },
  { id: 'gn_parties', label: 'Birthday Parties', brand: 'GO NINJA' },
  { id: 'gn_retail', label: 'Retail', brand: 'GO NINJA' },
] as const;

export type PosCategoryId = (typeof POS_REVENUE_CATEGORIES)[number]['id'];

const CATEGORY_IDS = new Set<string>(POS_REVENUE_CATEGORIES.map(c => c.id));

export function posCategoryOk(id: unknown): id is PosCategoryId {
  return typeof id === 'string' && CATEGORY_IDS.has(id);
}

export function posCategoryLabel(id: string): string {
  const row = POS_REVENUE_CATEGORIES.find(c => c.id === id);
  return row ? row.label : id;
}

export type PosLineKind = 'misc' | 'event' | 'item';
const LINE_KINDS = new Set<PosLineKind>(['misc', 'event', 'item']);

export type PosLineItem = {
  kind?: string;
  category?: string;
  description?: string;
  amountCents?: number;
  qty?: number;
  /** Event id or catalog item id, for event/item lines. */
  refId?: string;
};

export type NormalizedLine = {
  kind: PosLineKind;
  category: PosCategoryId;
  categoryLabel: string;
  description: string;
  amountCents: number;
  qty: number;
  lineTotalCents: number;
  refId: string;
};

export type PosChargeBody = {
  memberId?: string;
  locationId?: string;
  paymentMethodId?: string;
  lineItems?: PosLineItem[];
};

const MAX_LINES = 50;
const MAX_CENTS = 5_000_00; // a single line over $5,000 is almost surely a typo

function normalizeLine(raw: PosLineItem, index: number): NormalizedLine {
  const where = `Line ${index + 1}`;
  const kind = (raw.kind || 'misc') as PosLineKind;
  if (!LINE_KINDS.has(kind)) {
    throw new CrmError(400, 'bad_line_kind', `${where}: kind must be misc, event, or item.`);
  }
  if (!posCategoryOk(raw.category)) {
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
  const description = String(raw.description || '').slice(0, 200);
  return {
    kind,
    category: raw.category as PosCategoryId,
    categoryLabel: posCategoryLabel(raw.category as string),
    description,
    amountCents,
    qty,
    lineTotalCents: amountCents * qty,
    refId: String(raw.refId || '').slice(0, 64),
  };
}

export type PosChargeDraft = {
  memberId: string;
  locationId: string;
  paymentMethodId: string;
  lines: NormalizedLine[];
  totalCents: number;
  byCategory: Array<{ category: PosCategoryId; label: string; amountCents: number }>;
};

/** Validate and price a cart. Throws CrmError on any bad input. No side effects. */
export function buildPosChargeDraft(body: PosChargeBody): PosChargeDraft {
  // A card number must never reach this endpoint — saved methods are opaque ids.
  if (findCardPayload(body as Record<string, unknown>)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. Charge a saved payment method.');
  }
  const memberId = String(body.memberId || '').trim();
  if (!memberId) throw new CrmError(400, 'member_required', 'A member is required.');
  const paymentMethodId = String(body.paymentMethodId || '').trim();
  if (!paymentMethodId) throw new CrmError(400, 'method_required', 'Choose a payment method.');
  const rawLines = Array.isArray(body.lineItems) ? body.lineItems : [];
  if (rawLines.length === 0) throw new CrmError(400, 'no_lines', 'Add at least one charge line.');
  if (rawLines.length > MAX_LINES) throw new CrmError(400, 'too_many_lines', `A charge holds at most ${MAX_LINES} lines.`);
  const lines = rawLines.map((line, index) => normalizeLine(line, index));
  const totalCents = lines.reduce((sum, line) => sum + line.lineTotalCents, 0);

  const byCategoryMap = new Map<string, number>();
  for (const line of lines) {
    byCategoryMap.set(line.category, (byCategoryMap.get(line.category) || 0) + line.lineTotalCents);
  }
  const byCategory = [...byCategoryMap.entries()].map(([category, amountCents]) => ({
    category: category as PosCategoryId,
    label: posCategoryLabel(category),
    amountCents,
  }));

  return {
    memberId,
    locationId: String(body.locationId || '').trim(),
    paymentMethodId,
    lines,
    totalCents,
    byCategory,
  };
}

export function isPosChargePath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'pos') return false;
  if (method === 'GET' && parts[2] === 'categories' && parts.length === 3) return true;
  if (method === 'POST' && parts[2] === 'charge' && parts.length === 3) return true;
  return false;
}

export function handlePosCharge(input: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  env: PosChargeEnv;
}): { status: number; body: unknown } {
  const { method, parts, actor, body, env } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);

  if (method === 'GET' && parts[2] === 'categories') {
    return { status: 200, body: { categories: POS_REVENUE_CATEGORIES } };
  }

  // POST /v1/pos/charge — validate + price the cart. Throws CrmError on bad input
  // (surfaced as the gateway's standard error envelope by the dispatcher).
  const draft = buildPosChargeDraft(body as PosChargeBody);
  const enabled = posChargesEnabled(env);
  if (!enabled) {
    return {
      status: 200,
      body: {
        enabled: false as const,
        disabled: true as const,
        persisted: false as const,
        charged: false as const,
        draft,
      },
    };
  }
  // Flag on: the cart is accepted, but this endpoint still does not charge or
  // persist. The processor call + ledger write stay behind BILLING_CHARGES_ENABLED
  // (sandbox only) and are a separate step — so we report the priced draft and that
  // nothing has been charged yet.
  return {
    status: 200,
    body: {
      enabled: true as const,
      persisted: false as const,
      charged: false as const,
      pending: true as const,
      draft,
    },
  };
}
