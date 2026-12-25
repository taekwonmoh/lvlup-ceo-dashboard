/**
 * Database side of a Pro Shop stock change. Every path that moves pieces locks the
 * catalog row first, so two registers cannot write over each other's count.
 * Lock order is always order lines, then items by id. Never charges.
 */
import { CrmError } from './errors.ts';
import type { Sql } from './query.ts';
import { sumLocationQty, type AppliedStockMove, type StockBook, type StockLedgerLine } from './pos-stock.ts';

/** The table or column a query needed is not in the database yet. */
export function missingSchema(err: unknown, token: string): boolean {
  const pg = err as { code?: string; message?: string };
  if (pg.code !== '42P01' && pg.code !== '42703') return false;
  return (pg.message || '').includes(token);
}

/**
 * Lock the items and read what is on hand. Unknown ids are left out of the map.
 * Earlier code could leave a total below the sum of the schools. The schools are what
 * staff count, so the total is raised to match before anything is taken off it.
 */
export async function lockStock(client: Sql, itemIds: string[]): Promise<Map<string, StockBook>> {
  const books = new Map<string, StockBook>();
  const ids = [...new Set(itemIds)];
  if (!ids.length) return books;
  const items = await client.query(
    `select id, stock_qty from pro_shop_items where id = any($1::uuid[]) order by id for update`,
    [ids],
  );
  for (const row of items.rows) {
    books.set(String(row.id), { stockQty: row.stock_qty == null ? null : Number(row.stock_qty), locations: [] });
  }
  try {
    const rows = await client.query(
      `select item_id, location_id, qty from pro_shop_location_stock where item_id = any($1::uuid[]) order by location_id`,
      [ids],
    );
    for (const row of rows.rows) {
      books.get(String(row.item_id))?.locations.push({ locationId: String(row.location_id), qty: Number(row.qty) });
    }
  } catch (err) {
    if (missingSchema(err, 'pro_shop_location_stock')) {
      throw new CrmError(503, 'migration_required', 'Stock at each school is not set up yet. Nothing was changed.');
    }
    throw err;
  }
  for (const [id, book] of books) {
    const placed = sumLocationQty(book.locations);
    if (book.stockQty == null || book.stockQty >= placed) continue;
    book.stockQty = placed;
    await client.query(`update pro_shop_items set stock_qty = $2 where id = $1`, [id, placed]);
  }
  return books;
}

/** Save a move made on a book from lockStock, with a ledger row for each change. */
export async function saveStock(
  client: Sql,
  itemId: string,
  before: StockBook,
  applied: Pick<AppliedStockMove, 'stockQty' | 'locations' | 'ledger'>,
  meta: { actorEmail?: string | null; note?: string | null; variant?: string | null },
): Promise<void> {
  if (applied.stockQty !== before.stockQty) {
    await client.query(`update pro_shop_items set stock_qty = $2 where id = $1`, [itemId, applied.stockQty]);
  }
  for (const loc of applied.locations) {
    if (before.locations.some(row => row.locationId === loc.locationId && row.qty === loc.qty)) continue;
    await client.query(
      `insert into pro_shop_location_stock (item_id, location_id, qty) values ($1, $2, $3)
       on conflict (item_id, location_id) do update set qty = excluded.qty`,
      [itemId, loc.locationId, loc.qty],
    );
  }
  for (const move of applied.ledger as StockLedgerLine[]) {
    await client.query(
      `insert into pro_shop_stock_moves
         (item_id, location_id, to_location_id, delta, reason, note, variant, actor_email)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [itemId, move.locationId, move.toLocationId, move.delta, move.reason, meta.note || null, meta.variant || null, meta.actorEmail || null],
    );
  }
}
