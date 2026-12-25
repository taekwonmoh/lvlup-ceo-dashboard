/**
 * The stock side of a register sale, done once per sale number.
 *
 *   POST /v1/pro-shop/sales/stock { action: 'start' | 'finish' | 'drop', saleKey, ... }
 *   GET  /v1/pro-shop/sales/unfinished
 *
 * The register sends 'start' before it takes the money and 'finish' after. Finish takes
 * what is on the shelf and puts the rest on Orders in one transaction, so a retry never
 * takes stock twice. A sale left open shows on Orders until staff finish it or say it
 * did not happen. Nothing here charges, records money, or stores an amount.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { findCardPayload } from './charge-gate.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { actorSchools, insertDeskLine, type DeskLine } from './pos-fulfillment.ts';
import { applyStockMove, sellableQty, type StockLocation } from './pos-stock.ts';
import { assertUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { lockStock, missingSchema, saveStock } from './shop-stock.ts';

const METHODS = ['card', 'cash', 'check', 'none'];
const LINK = /(tel|sms):/i;

export type SaleLine = { itemId: string; name: string; variant: string; qty: number };

type SaleRow = {
  sale_key: string;
  location_id: string;
  buyer_name: string;
  method: string;
  lines: SaleLine[];
  status: string;
  created_at: string | Date;
};

export function isSaleStockPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'pro-shop' || parts[2] !== 'sales' || parts.length !== 4) return false;
  return (method === 'POST' && parts[3] === 'stock') || (method === 'GET' && parts[3] === 'unfinished');
}

function clip(raw: unknown, max: number): string {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  return LINK.test(text) ? '' : text;
}

function readLines(raw: unknown): SaleLine[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 100) throw new CrmError(400, 'bad_lines', 'Add an item first.');
  return raw.map((entry) => {
    const line = (entry || {}) as Record<string, unknown>;
    const itemId = String(line.itemId || '');
    assertUuid(itemId);
    const qty = Number(line.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw new CrmError(400, 'bad_qty', 'Sell 1 to 99 of an item at a time.');
    return { itemId, name: clip(line.name, 80) || 'Item', variant: clip(line.variant, 80), qty };
  });
}

/** Save the sale while it is open. A closed sale is left as it is. */
async function openSale(db: Sql, actor: Actor, saleKey: string, body: Record<string, unknown>): Promise<void> {
  const locationId = String(body.locationId || '');
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Choose the school making the sale.');
  if (!canSeeLocation(actor, locationId)) throw new CrmError(403, 'forbidden', 'That school is outside your access.');
  const method = String(body.method || '');
  if (!METHODS.includes(method)) throw new CrmError(400, 'bad_method', 'Choose how this sale is paid.');
  await db.query(
    `insert into pro_shop_sale_stock (sale_key, location_id, buyer_name, method, lines, actor_email)
     values ($1,$2,$3,$4,$5::jsonb,$6)
     on conflict (sale_key) do update
       set location_id = excluded.location_id, buyer_name = excluded.buyer_name, method = excluded.method, lines = excluded.lines
       where pro_shop_sale_stock.status = 'open'`,
    [saleKey, locationId, clip(body.buyerName, 80) || 'Guest', method, JSON.stringify(readLines(body.lines)), actor.email || null],
  );
}

async function lockSale(client: Sql, actor: Actor, saleKey: string): Promise<SaleRow> {
  const sale = (await client.query(
    `select sale_key, location_id, buyer_name, method, lines, status, created_at
       from pro_shop_sale_stock where sale_key = $1 for update`,
    [saleKey],
  )).rows[0] as SaleRow | undefined;
  if (!sale || !canSeeLocation(actor, sale.location_id)) throw new CrmError(404, 'not_found', 'That sale was not found.');
  return sale;
}

async function finishSale(client: Sql, actor: Actor, sale: SaleRow) {
  const books = await lockStock(client, sale.lines.map(line => line.itemId));
  const uniforms = new Set((await client.query(
    `select id from pro_shop_items where id = any($1::uuid[]) and category = 'Uniforms'`,
    [[...books.keys()]],
  )).rows.map(row => String(row.id)));
  const queued: DeskLine[] = [];
  const soldOn = chicagoToday(new Date(sale.created_at));
  for (const [index, line] of sale.lines.entries()) {
    const book = books.get(line.itemId);
    const have = book ? sellableQty(book, sale.location_id) : null;
    if (!book || have == null) continue;
    const take = Math.min(have, line.qty);
    if (take > 0) {
      const applied = applyStockMove(book, { reason: 'sold', locationId: sale.location_id, qty: take });
      await saveStock(client, line.itemId, book, applied, { actorEmail: actor.email, note: 'POS register', variant: line.variant });
      books.set(line.itemId, applied);
    }
    if (line.qty > take) {
      queued.push(await insertDeskLine(client, {
        locationId: sale.location_id,
        itemId: line.itemId,
        buyerName: sale.buyer_name,
        itemName: line.name,
        variant: line.variant,
        kind: uniforms.has(line.itemId) ? 'uniform' : 'sold_short',
        note: 'Sold with none left at this school.',
        soldOn,
        qty: line.qty - take,
        requestKey: `sale:${sale.sale_key}:${index}`,
      }, actor.email || null));
    }
  }
  await client.query(
    `update pro_shop_sale_stock set status = 'done', closed_at = now() where sale_key = $1`,
    [sale.sale_key],
  );
  const items: Array<{ itemId: string; stockQty: number | null; locations: StockLocation[] }> = [];
  for (const [itemId, book] of books) items.push({ itemId, stockQty: book.stockQty, locations: book.locations });
  return { items, queued };
}

/**
 * Open sales staff should settle. A card sale counts once the charge went through, or when
 * nobody knows if it did: no clear answer came back, or the claim was never closed.
 */
async function listUnfinished(pool: SqlPool, actor: Actor) {
  const rows = (await pool.query(
    `select s.sale_key, s.location_id, s.buyer_name, s.method, s.lines, s.created_at, c.status as claim_status, c.invoice_number
       from pro_shop_sale_stock s
       left join billing_gateway_claims c on c.idempotency_key = s.sale_key and s.method = 'card'
      where s.status = 'open' and s.location_id = any($1::text[])
        and s.created_at < now() - interval '1 minute'
        and (s.method <> 'card' or c.status in ('approved', 'pending')
          or (c.status = 'declined' and c.staff_reason = 'unconfirmed'))
      order by s.created_at desc limit 100`,
    [actorSchools(actor)],
  )).rows;
  return {
    sales: rows.map(row => ({
      saleKey: String(row.sale_key),
      locationId: String(row.location_id),
      buyerName: String(row.buyer_name),
      method: String(row.method),
      lines: row.lines as SaleLine[],
      startedAt: new Date(row.created_at).toISOString(),
      /** Set when the card may or may not have been charged: what to look for in Authorize.net. */
      checkInvoice: row.claim_status && row.claim_status !== 'approved' ? String(row.invoice_number) : null,
    })),
  };
}

export async function handleSaleStock(input: {
  method: string;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
}): Promise<{ status: number; body: unknown }> {
  const { method, actor, body, pool } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  try {
    if (method === 'GET') return { status: 200, body: await listUnfinished(pool, actor) };
    if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
    const saleKey = String(body.saleKey || '');
    if (!/^[A-Za-z0-9:_-]{8,80}$/.test(saleKey)) throw new CrmError(400, 'bad_key', 'This sale has no sale number. Refresh the page and try again.');
    const action = String(body.action || '');
    if (action === 'start') {
      await openSale(pool, actor, saleKey, body);
      return { status: 200, body: { saved: true } };
    }
    if (action !== 'finish' && action !== 'drop') throw new CrmError(400, 'bad_action', 'Choose finish or remove.');
    return await withTx(pool, async (client) => {
      if (action === 'finish' && Array.isArray(body.lines)) await openSale(client, actor, saleKey, body);
      const sale = await lockSale(client, actor, saleKey);
      if (sale.status === 'done') return { status: 200, body: { done: true, already: true, items: [], queued: [] } };
      if (action === 'drop') {
        await client.query(`update pro_shop_sale_stock set status = 'dropped', closed_at = now() where sale_key = $1`, [saleKey]);
        return { status: 200, body: { dropped: true } };
      }
      if (sale.status === 'dropped') throw new CrmError(409, 'sale_removed', 'This sale was removed from the list. Change the count in Inventory instead.');
      return { status: 200, body: { done: true, already: false, ...(await finishSale(client, actor, sale)) } };
    });
  } catch (err) {
    if (missingSchema(err, 'pro_shop_sale_stock')) {
      throw new CrmError(503, 'migration_required', 'Saving sales to finish later is not set up yet.');
    }
    throw err;
  }
}
