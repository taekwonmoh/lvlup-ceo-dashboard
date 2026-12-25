/**
 * Per-school Pro Shop stock moves. Pure: no database and no card charge.
 *
 * pro_shop_items.stock_qty stays the company total. pro_shop_location_stock
 * (migration 138) holds the split. A null stock_qty and no school rows means
 * the item is not tracked (gift cards, print-on-demand) and a sale skips it.
 */
import { CrmError } from './errors.ts';
import { isLocationId } from './automations.ts';

export const STOCK_MOVE_REASONS = ['received', 'sold', 'damaged', 'transfer', 'adjust', 'assigned', 'returned'] as const;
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
  /** Positive count for received, returned, sold, damaged, transfer, and assigned. */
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
  throw new CrmError(400, 'bad_reason', 'Reason must be received, returned, sold, damaged, transfer, adjust, or assigned.');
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
      throw new CrmError(409, 'stock_unsplit', 'No school has a count for this item yet. Assign the pieces to a school first.');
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
    // With no count at this school, pieces come off the ones not at a school yet.
    // Added pieces always land at the school staff chose.
    if (delta < 0 && !locations.some(row => row.locationId === locationId)) {
      if (stockQty - sumLocationQty(locations) + delta < 0) throw new CrmError(409, 'stock_short', 'That would take stock below zero.');
      return {
        stockQty: stockQty + delta,
        locations,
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

  if (reason === 'assigned') {
    const qty = positiveQty(spec.qty);
    const free = unassignedQty({ stockQty, locations }) || 0;
    if (qty > free) {
      throw new CrmError(409, 'stock_short', free > 0 ? `Only ${free} not yet at a school.` : 'Every piece is already at a school. Use Received to add more.');
    }
    return {
      stockQty,
      locations: writeQty(locations, locationId, readQty(locations, locationId) + qty),
      skipped: false,
      ledger: [{ locationId, toLocationId: null, delta: qty, reason }],
    };
  }

  const qty = positiveQty(spec.qty);
  if (stockQty == null) stockQty = sumLocationQty(locations);

  if (reason === 'received' || reason === 'returned') {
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

/** Pieces a register at this school can sell: its own count, or what is not at a school yet. */
export function sellableQty(book: StockBook, locationId: string): number | null {
  if (book.stockQty == null && !book.locations.length) return null;
  const row = book.locations.find(item => item.locationId === locationId);
  if (row) return row.qty;
  return Math.max(0, unassignedQty(book) ?? 0);
}

/**
 * Set a school's shelf to the number just counted. Extra pieces come from the ones not
 * at a school yet before the company total goes up. A lower count lowers the total.
 */
export function applyStockCount(book: StockBook, locationId: string, counted: number): AppliedStockMove {
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (!Number.isInteger(counted) || counted < 0 || counted > 9999) {
    throw new CrmError(400, 'bad_qty', 'The count must be a whole number from 0 to 9999.');
  }
  const locations = cloneLocs(book.locations);
  const total = book.stockQty == null ? sumLocationQty(locations) : book.stockQty;
  const have = readQty(locations, locationId);
  const change = counted - have;
  const placed = Math.max(0, Math.min(change, total - sumLocationQty(locations)));
  const rest = change - placed;
  const ledger: StockLedgerLine[] = [];
  if (placed) ledger.push({ locationId, toLocationId: null, delta: placed, reason: 'assigned' });
  if (rest) ledger.push({ locationId, toLocationId: null, delta: rest, reason: 'adjust' });
  return { stockQty: total + rest, locations: writeQty(locations, locationId, counted), skipped: false, ledger };
}
