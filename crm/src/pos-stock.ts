/**
 * Per-school Pro Shop stock moves. Pure: no database and no card charge.
 *
 * pro_shop_items.stock_qty stays the company total. pro_shop_location_stock
 * (migration 138) holds the split. A null stock_qty and no school rows means
 * the item is not tracked (gift cards, print-on-demand) and a sale skips it.
 */
import { CrmError } from './errors.ts';
import { isLocationId } from './automations.ts';

export const STOCK_MOVE_REASONS = ['received', 'sold', 'damaged', 'transfer', 'adjust'] as const;
export type StockReason = (typeof STOCK_MOVE_REASONS)[number];

export type StockLocation = { locationId: string; qty: number };

export type StockBook = {
  /** Null means not stock-tracked, until a school row or a receive starts a count. */
  stockQty: number | null;
  locations: StockLocation[];
};

export type StockMoveSpec = {
  reason: string;
  locationId: string;
  toLocationId?: string;
  /** Positive count for received, sold, damaged, and transfer. */
  qty?: number;
  /** Signed change for adjust. */
  delta?: number;
};

export type StockLedgerLine = {
  locationId: string;
  toLocationId: string | null;
  delta: number;
  reason: StockReason;
};

export type AppliedStockMove = {
  stockQty: number | null;
  locations: StockLocation[];
  /** True when the item is not tracked and the move changes nothing. */
  skipped: boolean;
  ledger: StockLedgerLine[];
};

export function sumLocationQty(locations: StockLocation[]): number {
  return locations.reduce((sum, row) => sum + row.qty, 0);
}

/** Company total minus the school rows. Null when the item is not tracked. */
export function unassignedQty(book: StockBook): number | null {
  if (book.stockQty == null) return null;
  return book.stockQty - sumLocationQty(book.locations);
}

function cloneLocs(rows: StockLocation[]): StockLocation[] {
  return rows.map(row => ({ locationId: row.locationId, qty: row.qty }));
}

function readQty(rows: StockLocation[], id: string): number {
  const row = rows.find(item => item.locationId === id);
  return row ? row.qty : 0;
}

function writeQty(rows: StockLocation[], id: string, qty: number): StockLocation[] {
  if (qty < 0) throw new CrmError(409, 'stock_short', 'That school does not have enough on hand.');
  const next = rows.filter(row => row.locationId !== id);
  next.push({ locationId: id, qty });
  return next;
}

function positiveQty(raw: number | undefined): number {
  const qty = Number(raw);
  if (!Number.isInteger(qty) || qty <= 0 || qty > 9999) {
    throw new CrmError(400, 'bad_qty', 'Quantity must be a whole number from 1 to 9999.');
  }
  return qty;
}

function asReason(raw: string): StockReason {
  if ((STOCK_MOVE_REASONS as readonly string[]).includes(raw)) return raw as StockReason;
  throw new CrmError(400, 'bad_reason', 'Reason must be received, sold, damaged, transfer, or adjust.');
}

/**
 * Apply one stock move. Throws CrmError when the school would go negative,
 * the reason is unknown, or a transfer is asked before the item is split
 * onto schools. Does not charge.
 */
export function applyStockMove(book: StockBook, spec: StockMoveSpec): AppliedStockMove {
  const reason = asReason(String(spec.reason || ''));
  const locationId = String(spec.locationId || '');
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');

  const locations = cloneLocs(book.locations || []);
  const untracked = book.stockQty == null && locations.length === 0;
  if (untracked && (reason === 'sold' || reason === 'damaged' || reason === 'transfer')) {
    return { stockQty: null, locations: [], skipped: true, ledger: [] };
  }

  let stockQty = book.stockQty;

  if (reason === 'transfer') {
    const toLocationId = String(spec.toLocationId || '');
    if (!isLocationId(toLocationId)) throw new CrmError(400, 'bad_location', 'Pick a school to transfer to.');
    if (toLocationId === locationId) throw new CrmError(400, 'bad_location', 'Pick a different school.');
    const qty = positiveQty(spec.qty);
    if (locations.length === 0) {
      throw new CrmError(409, 'stock_unsplit', 'Split this item onto schools before transferring.');
    }
    const fromQty = readQty(locations, locationId);
    if (fromQty < qty) throw new CrmError(409, 'stock_short', 'That school does not have enough on hand.');
    let next = writeQty(locations, locationId, fromQty - qty);
    next = writeQty(next, toLocationId, readQty(next, toLocationId) + qty);
    return {
      stockQty,
      locations: next,
      skipped: false,
      ledger: [
        { locationId, toLocationId, delta: -qty, reason },
        { locationId: toLocationId, toLocationId: locationId, delta: qty, reason },
      ],
    };
  }

  if (reason === 'adjust') {
    const delta = Number(spec.delta);
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 9999) {
      throw new CrmError(400, 'bad_qty', 'Enter a stock change other than zero.');
    }
    if (stockQty == null) stockQty = sumLocationQty(locations);
    if (locations.length === 0) {
      const nextQty = stockQty + delta;
      if (nextQty < 0) throw new CrmError(409, 'stock_short', 'That would take stock below zero.');
      return {
        stockQty: nextQty,
        locations: [],
        skipped: false,
        ledger: [{ locationId, toLocationId: null, delta, reason }],
      };
    }
    const have = readQty(locations, locationId);
    if (have + delta < 0) throw new CrmError(409, 'stock_short', 'That school does not have enough on hand.');
    return {
      stockQty: stockQty + delta,
      locations: writeQty(locations, locationId, have + delta),
      skipped: false,
      ledger: [{ locationId, toLocationId: null, delta, reason }],
    };
  }

  const qty = positiveQty(spec.qty);
  if (stockQty == null) stockQty = sumLocationQty(locations);

  if (reason === 'received') {
    return {
      stockQty: stockQty + qty,
      locations: writeQty(locations, locationId, readQty(locations, locationId) + qty),
      skipped: false,
      ledger: [{ locationId, toLocationId: null, delta: qty, reason }],
    };
  }

  // sold and damaged take stock off the selected school, then the unsplit pool.
  if (locations.length === 0) {
    if (stockQty < qty) throw new CrmError(409, 'stock_short', 'Not enough on hand.');
    return {
      stockQty: stockQty - qty,
      locations: [],
      skipped: false,
      ledger: [{ locationId, toLocationId: null, delta: -qty, reason }],
    };
  }
  const have = readQty(locations, locationId);
  const pool = stockQty - sumLocationQty(locations);
  if (have >= qty) {
    return {
      stockQty: stockQty - qty,
      locations: writeQty(locations, locationId, have - qty),
      skipped: false,
      ledger: [{ locationId, toLocationId: null, delta: -qty, reason }],
    };
  }
  if (have === 0 && pool >= qty) {
    return {
      stockQty: stockQty - qty,
      locations,
      skipped: false,
      ledger: [{ locationId, toLocationId: null, delta: -qty, reason }],
    };
  }
  throw new CrmError(409, 'stock_short', 'That school does not have enough on hand.');
}
