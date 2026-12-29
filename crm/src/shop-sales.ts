/**
 * The stock side of a register sale, done once per sale number.
 *
 *   POST /v1/pro-shop/sales/stock { action: 'start' | 'finish' | 'drop', saleKey, ... }
 *   GET  /v1/pro-shop/sales/unfinished
 *
 * The register sends 'start' before it takes the money and 'finish' after. Finish takes
 * what is on the shelf and puts the rest on Orders in one transaction, so a retry never
 * takes stock twice. A sale left open shows on Orders until staff finish it or say it
 * did not happen, and the daily job finishes the ones that were paid. Nothing here
 * charges, records money, or stores an amount.
 *
 * A sale a family paid in the members app (its number starts `app:`) is finished the other way
 * round: nothing leaves the shelf at payment. Every item goes on Orders, held for the family when
 * the school has it, and the count goes down when staff press Picked up. While nobody knows if its
 * card was charged it cannot be finished, so nothing reads "paid" before it is, and only somebody
 * who may settle a charge can remove it, because removing it tells the family "not charged".
 *
 * While crm_feature_flags.shop_discounts is on, four things are stricter. A sale with a discount
 * record keeps its items. Stock moves only for a sale with a payment, a card charge that may have
 * gone through, or a free sale on record. A free sale on record is not removed from the list here.
 * And a sale with no charge has to say it is a free sale. With the switch off this file sends the
 * same SQL as before and never reads a discount table.
 */
import { isAppSale } from './app-sale.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { readSide, sideSchools } from './brand-side.ts';
import { isLocationId } from './automations.ts';
import { findCardPayload, holdsCardNumber } from './card-guard.ts';
import { chicagoToday } from './dates.ts';
import { maySettle } from './charges-to-check.ts';
import { CARD_MAY_HAVE_PAID, cashKey } from './earlier-charge.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { assertCanTakeCash, isCashMethod } from './owner-rules.ts';
import { loadMoneyTaken } from './money-back.ts';
import { actorSchools, appOrderMoney, freeAt, insertDeskLine, type DeskLine } from './pos-fulfillment.ts';
import { applyStockMove, sellableQty, type StockLocation } from './pos-stock.ts';
import { assertUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { loadCustoms } from './shop-custom.ts';
import { lockStock, missingSchema, saveStock } from './shop-stock.ts';

const METHODS = ['card', 'cash', 'check', 'none'];
// The switch, asked the way shop-discount-store.ts asks it. That file imports pro-shop.ts, which imports this one, so it is not imported here.
const discountsOn = (db: Pick<Sql, 'query'>) => featureOn(db as Sql, 'shop_discounts');
const LINK = /(tel|sms):/i;

export type SaleLine = { itemId: string; name: string; variant: string; qty: number };

export type SaleRow = {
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

/** The Orders line for pieces a sale still owes, by the item's place in the sale. */
export const saleOrderKey = (saleKey: string, index: number) => `sale:${saleKey}:${index}`;

/** What staff read on the Orders line of an app order. */
export const APP_NOTES = {
  here: 'Paid in the app. Set it aside for pickup.',
  order: 'Paid in the app. Not at this school.',
  gone: 'Paid in the app. Not enough left at this school.',
};

/**
 * What the family read for each item of an app order, by its place in the sale. Null for a register
 * sale, and for a sale number that only looks like the app's.
 */
async function appOrderSaid(client: Sql, saleKey: string): Promise<Map<number, string> | null> {
  if (!isAppSale(saleKey)) return null;
  if ((await client.query(`select to_regclass('public.shop_app_orders') is not null as ready`)).rows[0]?.ready !== true) return null;
  if (!(await client.query(`select 1 from shop_app_orders where sale_key = $1`, [saleKey])).rowCount) return null;
  const rows = (await client.query(`select line_no, said from shop_app_order_lines where sale_key = $1`, [saleKey])).rows;
  return new Map(rows.map(row => [Number(row.line_no), String(row.said)]));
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

/** SQL: this sale has a discount record that is held for a card or finished. Its items are what the record says. */
const HAS_RECORD = `exists (select 1 from shop_discount_sales d where d.sale_key = excluded.sale_key and d.status in ('held', 'done'))`;
/**
 * SQL: a free sale on record under this sale number. `s` is the sale.
 * Never the record of an automatic ADP order (adp-orders.ts). That one has no stock list of its own:
 * its piece leaves the shelf on the Free ADP items card or on Orders. So it proves nothing about a
 * stock list somebody saved under its sale number.
 */
const FREE_ON_RECORD = `exists (select 1 from shop_discount_sales d where d.sale_key = s.sale_key and d.status = 'done' and d.total_cents = 0 and d.source <> 'adp_application')`;
/** The sale number of an automatic ADP order: `adp:<form id>:<item>` (saleKeyOf in adp-orders.ts). The register never makes one. */
const isAdpSale = (saleKey: string): boolean => saleKey.startsWith('adp:');

/**
 * Save the sale while it is open. A closed sale is left as it is. So is one that was paid, or
 * may have been: its items are what the family paid for, whatever the cart holds now. After a
 * clear decline nothing was paid, so the cart is what the next payment is for.
 * `discounting`: a sale with a discount record is left as it is too.
 */
async function openSale(db: Sql, actor: Actor, saleKey: string, body: Record<string, unknown>, discounting = false): Promise<void> {
  const locationId = String(body.locationId || '');
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Choose the school making the sale.');
  if (!canSeeLocation(actor, locationId)) throw new CrmError(403, 'forbidden', 'That school is outside your access.');
  const method = String(body.method || '');
  if (!METHODS.includes(method)) throw new CrmError(400, 'bad_method', 'Choose how this sale is paid.');
  if (isCashMethod(method)) assertCanTakeCash(actor);
  // Only the family's own payment in the app saves a sale under one of its numbers. The register never makes one.
  if (isAppSale(saleKey)) throw new CrmError(400, 'bad_key', 'This sale has no sale number. Refresh the page and try again.');
  // Nor under the number of an automatic ADP order. Its free sale on record would read as the proof for whatever was listed here.
  if (discounting && isAdpSale(saleKey)) throw new CrmError(400, 'bad_key', 'This sale has no sale number. Refresh the page and try again.');
  await db.query(
    `insert into pro_shop_sale_stock (sale_key, location_id, buyer_name, method, lines, actor_email)
     values ($1,$2,$3,$4,$5::jsonb,$6)
     on conflict (sale_key) do update
       set location_id = excluded.location_id, buyer_name = excluded.buyer_name, method = excluded.method, lines = excluded.lines
       where pro_shop_sale_stock.status = 'open'
         and not exists (select 1 from billing_gateway_claims c where c.idempotency_key = excluded.sale_key and ${CARD_MAY_HAVE_PAID})
         and not exists (select 1 from manual_payments p where p.claim_key = $7)${discounting ? `
         and not ${HAS_RECORD}` : ''}`,
    [saleKey, locationId, clip(body.buyerName, 80) || 'Guest', method, JSON.stringify(readLines(body.lines)), actor.email || null, cashKey(saleKey)],
  );
}

async function lockSale(client: Sql, actor: Actor, saleKey: string): Promise<SaleRow> {
  const sale = (await client.query(
    `select ${SALE_COLS} from pro_shop_sale_stock where sale_key = $1 for update`,
    [saleKey],
  )).rows[0] as SaleRow | undefined;
  if (!sale || !canSeeLocation(actor, sale.location_id)) throw new CrmError(404, 'not_found', 'That sale was not found.');
  return sale;
}

async function finishSale(client: Sql, actorEmail: string | null, sale: SaleRow) {
  const books = await lockStock(client, sale.lines.map(line => line.itemId));
  const uniforms = new Set((await client.query(
    `select id from pro_shop_items where id = any($1::uuid[]) and category = 'Uniforms'`,
    [[...books.keys()]],
  )).rows.map(row => String(row.id)));
  const customs = await loadCustoms(client, sale.lines.map(line => line.itemId).filter(id => !books.has(id)));
  const queued: DeskLine[] = [];
  const soldOn = chicagoToday(new Date(sale.created_at));
  const said = await appOrderSaid(client, sale.sale_key);
  for (const [index, line] of sale.lines.entries()) {
    if (said) {
      // Paid in the app. The piece stays on the shelf and in the count until it is handed over, so
      // the line holds it: Picked up takes it off once, and Cancel leaves it to sell.
      const free = await freeAt(client, line.itemId, sale.location_id, sale.sale_key);
      const here = free != null && free >= line.qty;
      const order = await insertDeskLine(client, {
        locationId: sale.location_id,
        itemId: line.itemId,
        buyerName: sale.buyer_name,
        itemName: line.name,
        variant: line.variant,
        kind: uniforms.has(line.itemId) ? 'uniform' : 'sold_short',
        note: here ? APP_NOTES.here : said.get(index) === 'order' ? APP_NOTES.order : APP_NOTES.gone,
        soldOn,
        qty: line.qty,
        requestKey: saleOrderKey(sale.sale_key, index),
        ...(here ? { status: 'received' as const, stockAddedQty: line.qty } : {}),
      }, actorEmail);
      if (here) {
        await client.query(
          `insert into pro_shop_desk_events (line_id, from_status, to_status, note, actor_email)
           select $1::uuid, null, 'received', $2::text, $3::text where not exists (select 1 from pro_shop_desk_events e where e.line_id = $1::uuid)`,
          [order.id, APP_NOTES.here, actorEmail],
        );
      }
      queued.push(order);
      continue;
    }
    const custom = customs.get(line.itemId);
    if (custom) {
      // Made to order, so nothing leaves the shelf and all of it goes on Orders.
      const order = await insertDeskLine(client, {
        locationId: sale.location_id, itemId: null, buyerName: sale.buyer_name, itemName: custom.name, variant: custom.variant, kind: 'uniform',
        note: 'Made to order', soldOn, qty: line.qty, requestKey: saleOrderKey(sale.sale_key, index),
      }, actorEmail);
      await client.query(`update shop_custom_orders set desk_line_id = $2 where id = $1`, [custom.id, order.id]);
      queued.push({ ...order, details: custom.details });
      continue;
    }
    const book = books.get(line.itemId);
    const have = book ? sellableQty(book, sale.location_id) : null;
    if (!book || have == null) continue;
    const take = Math.min(have, line.qty);
    if (take > 0) {
      const applied = applyStockMove(book, { reason: 'sold', locationId: sale.location_id, qty: take });
      await saveStock(client, line.itemId, book, applied, { actorEmail, note: 'POS register', variant: line.variant });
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
        requestKey: saleOrderKey(sale.sale_key, index),
      }, actorEmail));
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

const SALE_COLS = 'sale_key, location_id, buyer_name, method, lines, status, created_at';

/** The items saved for a sale, or null when it had none. */
export async function loadSale(db: Sql, saleKey: string): Promise<SaleRow | null> {
  return ((await db.query(`select ${SALE_COLS} from pro_shop_sale_stock where sale_key = $1`, [saleKey])).rows[0] as SaleRow) || null;
}

/** The same inside the caller's transaction. The sale row is locked first. Null: no stock was saved for this sale number. */
export async function finishSaleIn(client: Sql, saleKey: string, actorEmail: string | null): Promise<SaleRow | null> {
  const sale = (await client.query(`select ${SALE_COLS} from pro_shop_sale_stock where sale_key = $1 for update`, [saleKey])).rows[0] as SaleRow | undefined;
  if (!sale) return null;
  if (sale.status !== 'open') return sale;
  await finishSale(client, actorEmail, sale);
  return { ...sale, status: 'done' };
}

/** Do the stock step of a paid sale if it never ran, inside the caller's transaction. True when this call did it. */
export async function finishPaidSaleIn(client: Sql, saleKey: string, actorEmail: string | null): Promise<boolean> {
  const sale = (await client.query(`select ${SALE_COLS} from pro_shop_sale_stock where sale_key = $1 for update`, [saleKey])).rows[0] as SaleRow | undefined;
  if (!sale || sale.status !== 'open') return false;
  await finishSale(client, actorEmail, sale);
  return true;
}

/** Do the stock step of a paid sale if it never ran. True when this call did it. */
export async function finishPaidSale(pool: SqlPool, saleKey: string, actorEmail: string | null): Promise<boolean> {
  return withTx(pool, client => finishPaidSaleIn(client, saleKey, actorEmail));
}

/**
 * An order a family paid in the app whose sale somebody took off the list, while the payment is in the
 * ledger with money still on it. However that came about, the pieces are owed: the sale is open again
 * so the daily job puts them on Orders. Nothing before SQL 272.
 */
async function reopenPaidAppSales(pool: SqlPool): Promise<void> {
  if ((await pool.query(`select to_regclass('public.shop_app_orders') is not null as ready`)).rows[0]?.ready !== true) return;
  const removed = (await pool.query(
    `select s.sale_key from pro_shop_sale_stock s
       join shop_app_orders o on o.sale_key = s.sale_key
       join billing_gateway_claims c on c.idempotency_key = s.sale_key and c.status = 'approved'
      where s.status = 'dropped' and exists (select 1 from manual_payments p where p.entry_type = 'payment' and p.claim_key = s.sale_key)
      order by s.created_at limit 200`)).rows.map(row => String(row.sale_key));
  const money = await appOrderMoney(pool, removed);
  const owed = removed.filter(key => { const paid = money.get(key); return !!paid?.paymentRef && paid.leftCents > 0; });
  if (owed.length) await pool.query(`update pro_shop_sale_stock set status = 'open', closed_at = null where sale_key = any($1::text[]) and status = 'dropped'`, [owed]);
}

/** Sales whose money all went back, or may have. One that was never paid, or still has money on it, is not in the answer. */
async function moneyGone(db: Sql, saleKeys: string[]): Promise<Map<string, 'returned' | 'unclear'>> {
  const gone = new Map<string, 'returned' | 'unclear'>();
  if (!saleKeys.length) return gone;
  const paid = (await db.query(
    `select k.sale_key, p.payment_ref::text as payment_ref, sum(p.total_cents)::int as cents
       from unnest($1::text[]) k(sale_key)
       join manual_payments p on p.claim_key in (k.sale_key, '${cashKey('')}' || k.sale_key) and p.entry_type = 'payment'
      group by k.sale_key, p.payment_ref`, [saleKeys])).rows;
  const taken = await loadMoneyTaken(db, paid.map(row => String(row.payment_ref)));
  for (const row of paid) {
    const back = taken.get(String(row.payment_ref));
    if (back && back.cents >= Number(row.cents)) gone.set(String(row.sale_key), back.waitingCents ? 'unclear' : 'returned');
  }
  return gone;
}

/**
 * The daily job: paid sales nobody finished. The payment has to be in the ledger, with money
 * left on it. After a full refund the items may never have left, so a person decides.
 */
export async function finishPaidSales(pool: SqlPool): Promise<{ found: number; finished: number }> {
  await reopenPaidAppSales(pool).catch(err => {
    console.error(JSON.stringify({ event: 'app_sale_not_reopened', message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
  });
  // A free sale on record has no payment to find, so it is looked for on its own. Only while discounts are on.
  const free = await discountsOn(pool) ? (await pool.query(
    `select s.sale_key, s.actor_email from pro_shop_sale_stock s
      where s.status = 'open' and s.created_at < now() - interval '1 hour' and ${FREE_ON_RECORD}
        and not exists (select 1 from manual_payments p where p.entry_type = 'payment' and p.claim_key in (s.sale_key, '${cashKey('')}' || s.sale_key))
      order by s.created_at limit 200`,
  )).rows : [];
  const waiting = (await pool.query(
    `select s.sale_key, s.actor_email from pro_shop_sale_stock s
      where s.status = 'open' and s.created_at < now() - interval '1 hour'
        and exists (select 1 from manual_payments p where p.entry_type = 'payment' and p.claim_key in (s.sale_key, '${cashKey('')}' || s.sale_key))
      order by s.created_at limit 200`,
  )).rows;
  const gone = await moneyGone(pool, waiting.map(row => String(row.sale_key)));
  const open = [...waiting.filter(row => !gone.has(String(row.sale_key))), ...free];
  let finished = 0;
  for (const row of open) {
    try {
      if (await finishPaidSale(pool, String(row.sale_key), row.actor_email == null ? null : String(row.actor_email))) finished += 1;
    } catch (err) {
      console.error(JSON.stringify({ event: 'sale_stock_failed', saleKey: row.sale_key, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    }
  }
  return { found: open.length, finished };
}

/**
 * Open sales staff should settle. A card sale counts once the charge went through, or when
 * nobody knows if it did: no clear answer came back, or the claim was never closed.
 */
async function listUnfinished(pool: SqlPool, actor: Actor, search?: URLSearchParams, discounting = false) {
  // One side of the CRM lists the sales of its own locations. No side is every school of this login, as before.
  const side = search ? readSide(search) : null;
  const rows = (await pool.query(
    `select s.sale_key, s.location_id, s.buyer_name, s.method, s.lines, s.created_at, c.status as claim_status, c.invoice_number,
            c.amount_cents, exists (select 1 from manual_payments p where p.claim_key = '${cashKey('')}' || s.sale_key and p.entry_type = 'payment') as recorded${discounting ? `,
            ${FREE_ON_RECORD} as free_on_record` : ''}
       from pro_shop_sale_stock s
       left join billing_gateway_claims c on c.idempotency_key = s.sale_key and s.method = 'card'
      where s.status = 'open' and s.location_id = any($1::text[])
        -- Not one a desk is still finishing. That takes a moment after the card was charged.
        and (s.created_at < now() - interval '1 minute' or (c.status = 'approved' and c.updated_at < now() - interval '5 seconds'))
        and (s.method <> 'card' or c.status in ('approved', 'pending')
          or (c.status = 'declined' and c.staff_reason = 'unconfirmed'))
      order by s.created_at desc limit 100`,
    [side ? sideSchools(actor, side) : actorSchools(actor)],
  )).rows;
  const gone = await moneyGone(pool, rows.map(row => String(row.sale_key)));
  const apps = await appOrderMoney(pool, rows.map(row => String(row.sale_key)));
  return {
    sales: rows.map(row => ({
      saleKey: String(row.sale_key),
      locationId: String(row.location_id),
      buyerName: String(row.buyer_name),
      method: String(row.method),
      lines: row.lines as SaleLine[],
      startedAt: new Date(row.created_at).toISOString(),
      /** What was sent to the card. Null for a sale without one. */
      totalCents: row.amount_cents == null ? null : Number(row.amount_cents),
      /** False: the cash or check was never recorded, so this may not be a sale at all. */
      paid: row.method === 'cash' || row.method === 'check' ? row.recorded === true
        : row.method === 'none' ? !discounting || row.free_on_record === true : row.claim_status === 'approved',
      // A sale with no charge and no free sale on record never finished. Nothing left the shelf for it.
      ...(discounting && row.method === 'none' && row.free_on_record !== true ? { note: NOT_FINISHED } : {}),
      /** 'returned' or 'unclear' when all the money went back, or may have. */
      moneyBack: gone.get(String(row.sale_key)) ?? null,
      /** Set when the card may or may not have been charged: what to look for in Authorize.net. */
      checkInvoice: row.claim_status && row.claim_status !== 'approved' ? String(row.invoice_number) : null,
      /** A family ordered and paid this in the members app. Only set when true. */
      ...(apps.has(String(row.sale_key)) ? { fromApp: true } : {}),
      /** An app order nobody has an answer for, and this login may say "not charged" by removing it. Only set when true. */
      ...(apps.has(String(row.sale_key)) && row.claim_status !== 'approved' && maySettle(actor) ? { canSettle: true } : {}),
    })),
  };
}

const NOT_FINISHED = 'This free sale was not finished. Remove it from the list. Nothing was taken off the shelf.';

/**
 * What lets the stock of this sale move while discounts are on: a payment in the ledger, a card
 * charge that went through or may have, or a free sale on record. Without one of them a register
 * login could take stock with no payment and no record.
 */
async function assertSaleProof(client: Sql, sale: SaleRow): Promise<void> {
  const proof = (await client.query(
    `select ${FREE_ON_RECORD} as free,
            exists (select 1 from manual_payments p where p.entry_type = 'payment' and p.claim_key in (s.sale_key, '${cashKey('')}' || s.sale_key)) as paid,
            exists (select 1 from billing_gateway_claims c where c.idempotency_key = s.sale_key and ${CARD_MAY_HAVE_PAID}) as card
       from pro_shop_sale_stock s where s.sale_key = $1`, [sale.sale_key])).rows[0];
  if (proof?.free === true || proof?.paid === true || proof?.card === true) return;
  throw new CrmError(409, 'no_payment', 'This sale has no payment and no free sale on record. Nothing was taken off the shelf.');
}

export async function handleSaleStock(input: {
  method: string;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  search?: URLSearchParams;
  /** Where card charges are off, a sale with no charge is a try-out and is let through as before. */
  env?: { BILLING_CHARGES_ENABLED?: string };
}): Promise<{ status: number; body: unknown }> {
  const { method, actor, body, pool } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  try {
    // Off: nothing below this line differs from before, and no discount table is read.
    const discounting = await discountsOn(pool);
    const strict = discounting && (!input.env || input.env.BILLING_CHARGES_ENABLED === '1');
    if (method === 'GET') return { status: 200, body: await listUnfinished(pool, actor, input.search, discounting) };
    const words = [body.buyerName, ...(Array.isArray(body.lines) ? body.lines : []).flatMap(line => [line?.name, line?.variant])];
    if (findCardPayload(body) || words.some(holdsCardNumber)) {
      throw new CrmError(400, 'card_not_allowed', 'A card number was typed where it does not belong. Type it only in the Card number box.');
    }
    const saleKey = String(body.saleKey || '');
    if (!/^[A-Za-z0-9:_-]{8,80}$/.test(saleKey)) throw new CrmError(400, 'bad_key', 'This sale has no sale number. Refresh the page and try again.');
    const action = String(body.action || '');
    if (action === 'start') {
      // A page that was open before the switch still offers the plain No charge.
      if (strict && String(body.method || '') === 'none' && body.free !== true) {
        throw new CrmError(409, 'page_out_of_date', 'Refresh the page. A free sale now needs a discount and a reason. Nothing was taken off the shelf.');
      }
      await openSale(pool, actor, saleKey, body, discounting);
      return { status: 200, body: { saved: true } };
    }
    if (action !== 'finish' && action !== 'drop') throw new CrmError(400, 'bad_action', 'Choose finish or remove.');
    return await withTx(pool, async (client) => {
      if (action === 'finish' && Array.isArray(body.lines)) await openSale(client, actor, saleKey, body, discounting);
      const sale = await lockSale(client, actor, saleKey);
      if (sale.status === 'done') return { status: 200, body: { done: true, already: true, items: [], queued: [] } };
      const app = (await appOrderMoney(client, [saleKey])).get(saleKey);
      if (action === 'drop') {
        // Taking it off the list would leave a paid order nobody hands over. One with no clear answer can go: that is "not charged".
        if (app?.paid && app.leftCents > 0) throw new CrmError(409, 'paid_in_app', 'This was paid in the app. Press Update stock, or refund it on Sales.');
        // The family then reads "not charged" and can pay again, so it is said by whoever may settle a charge.
        if (app && !app.paid && !maySettle(actor)) {
          throw new CrmError(403, 'forbidden', 'Ask an owner or a manager to look this payment up under Billing, Charges to check. Nothing was changed.');
        }
        // A free sale on record is a register sale. An order from the app has no discount record, so none is looked for.
        if (discounting && !app && sale.status === 'open' && (await client.query(`select ${FREE_ON_RECORD} as free from pro_shop_sale_stock s where s.sale_key = $1`, [saleKey])).rows[0]?.free) {
          throw new CrmError(409, 'free_sale_on_record', 'This free sale is on record. Use Take back on the Sales tab. Nothing was changed.');
        }
        await client.query(`update pro_shop_sale_stock set status = 'dropped', closed_at = now() where sale_key = $1`, [saleKey]);
        return { status: 200, body: { dropped: true } };
      }
      if (sale.status === 'dropped') throw new CrmError(409, 'sale_removed', 'This sale was removed from the list. Change the count in Inventory instead.');
      // On Orders it would read "Paid in the app" and hold a piece, and the family could be told it is ready, for a charge nobody has seen.
      if (app && !app.paid) {
        throw new CrmError(409, 'charge_unclear', 'Nobody knows yet if this card was charged. Look it up under Billing, Charges to check first. Nothing was changed.');
      }
      // An app order that got this far has its payment, so the check below is for register sales only.
      if (strict && !app) await assertSaleProof(client, sale);
      return { status: 200, body: { done: true, already: false, ...(await finishSale(client, actor.email || null, sale)) } };
    });
  } catch (err) {
    if (missingSchema(err, 'pro_shop_sale_stock')) {
      throw new CrmError(503, 'migration_required', 'Saving sales to finish later is not set up yet.');
    }
    throw err;
  }
}
