/**
 * POS fulfillment lines. A line is one item still to order, receive, or hand over.
 * Received asks the caller to add school stock. Picked up and canceled close the line.
 * Does not charge. Buyer is a name only.
 */
import { CrmError } from './errors.ts';
import { isLocationId } from './automations.ts';
import { findCardPayload } from './charge-gate.ts';
import type { Actor } from './auth.ts';
import { assertUuid, withTx, type SqlPool } from './query.ts';
import { applyStockMove, type StockBook } from './pos-stock.ts';

export const DESK_STATUSES = [
  'needs_ordering',
  'ordered',
  'received',
  'ready_for_pickup',
  'picked_up',
  'canceled',
] as const;

export type DeskStatus = (typeof DESK_STATUSES)[number];

export const DESK_KINDS = ['sold_short', 'special', 'size', 'event', 'uniform'] as const;
export type DeskKind = (typeof DESK_KINDS)[number];

const CLOSED: DeskStatus[] = ['picked_up', 'canceled'];

export function deskStatusOk(value: string): value is DeskStatus {
  return (DESK_STATUSES as readonly string[]).includes(value);
}

export function deskKindOk(value: string): value is DeskKind {
  return (DESK_KINDS as readonly string[]).includes(value);
}

export function deskStatusLabel(status: string): string {
  if (status === 'needs_ordering') return 'Needs ordering';
  if (status === 'ordered') return 'Ordered';
  if (status === 'received') return 'Received';
  if (status === 'ready_for_pickup') return 'Ready for pickup';
  if (status === 'picked_up') return 'Picked up';
  if (status === 'canceled') return 'Canceled';
  return status;
}

export function isDeskOpen(status: string): boolean {
  return !CLOSED.includes(status as DeskStatus);
}

export type DeskLine = {
  id: string;
  locationId: string;
  itemId: string | null;
  buyerName: string;
  itemName: string;
  variant: string;
  kind: DeskKind;
  status: DeskStatus;
  note: string;
  soldOn: string;
  qty: number;
  actor: string;
  statusAt: string;
};

export type DeskUpdate = {
  lines: DeskLine[];
  /** Stock to add because a line just became Received. Once per line. */
  received: Array<{ itemId: string; locationId: string; qty: number }>;
  events: Array<{ lineId: string; fromStatus: string; toStatus: string; actor: string; at: string }>;
};

/**
 * Move the selected lines to a status. A line already picked up or canceled stays put.
 * Becoming Received (from any other open status) is the stock add. Nothing is charged.
 */
export function applyDeskStatuses(lines: DeskLine[], ids: string[], status: DeskStatus, actor: string, at: string): DeskUpdate {
  const want = new Set(ids);
  const received: DeskUpdate['received'] = [];
  const events: DeskUpdate['events'] = [];
  const next = lines.map(line => {
    if (!want.has(line.id)) return line;
    if (!isDeskOpen(line.status) || line.status === status) return line;
    if (status === 'received' && line.itemId) {
      received.push({ itemId: line.itemId, locationId: line.locationId, qty: line.qty });
    }
    events.push({ lineId: line.id, fromStatus: line.status, toStatus: status, actor, at });
    return { ...line, status, actor, statusAt: at };
  });
  return { lines: next, received, events };
}

export function deskCounts(lines: DeskLine[]): Record<string, number> {
  const counts: Record<string, number> = { open: 0 };
  for (const status of DESK_STATUSES) counts[status] = 0;
  for (const line of lines) {
    counts[line.status] = (counts[line.status] || 0) + 1;
    if (isDeskOpen(line.status)) counts.open += 1;
  }
  return counts;
}

const LINK = /(tel|sms):/i;

function cleanText(raw: unknown, field: string, max: number, required: boolean): string {
  const text = String(raw ?? '').trim();
  if (!text && !required) return '';
  if (!text || text.length > max || LINK.test(text)) {
    throw new CrmError(400, 'bad_' + field, 'Check that field. It is missing, too long, or has a bad link.');
  }
  return text;
}

function rejectUnsafe(body: Record<string, unknown>) {
  if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
  const banned = findPhoneKey(body);
  if (banned) throw new CrmError(400, 'contact_not_allowed', 'This form does not take a phone number.');
}

function findPhoneKey(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const child of value) {
      const hit = findPhoneKey(child);
      if (hit) return hit;
    }
    return null;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (/phone|sms|^tel$/i.test(key)) return key;
    const hit = findPhoneKey(child);
    if (hit) return hit;
  }
  return null;
}

function assertStaff(actor: Actor | null) {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (actor.role !== 'admin' && actor.role !== 'staff') throw new CrmError(403, 'forbidden', 'Staff only.');
  return actor;
}

function missingTable(err: unknown): boolean {
  const pg = err as { code?: string; message?: string };
  return pg.code === '42P01' && /pro_shop_desk_/.test(pg.message || '');
}

type DbLine = {
  id: string;
  location_id: string;
  item_id: string | null;
  buyer_name: string;
  item_name: string;
  variant: string | null;
  kind: string;
  status: string;
  note: string | null;
  sold_on: string;
  qty: number;
  actor_email: string | null;
  status_at: string;
};

function present(row: DbLine): DeskLine {
  return {
    id: row.id,
    locationId: row.location_id,
    itemId: row.item_id,
    buyerName: row.buyer_name,
    itemName: row.item_name,
    variant: row.variant || '',
    kind: row.kind as DeskKind,
    status: row.status as DeskStatus,
    note: row.note || '',
    soldOn: String(row.sold_on).slice(0, 10),
    qty: Number(row.qty),
    actor: row.actor_email || '',
    statusAt: row.status_at,
  };
}

const LINE_SQL = `select id, location_id, item_id, buyer_name, item_name, variant, kind, status, note, sold_on, qty, actor_email, status_at
  from pro_shop_desk_lines order by sold_on desc, item_name`;

async function readLines(pool: SqlPool): Promise<DeskLine[]> {
  const rows = await pool.query(LINE_SQL);
  return (rows.rows as DbLine[]).map(present);
}

async function addReceivedStock(client: { query: SqlPool['query'] }, adds: DeskUpdate['received']) {
  for (const add of adds) {
    if (!add.itemId) continue;
    const item = (await client.query(`select id, stock_qty from pro_shop_items where id = $1`, [add.itemId])).rows[0] as
      | { id: string; stock_qty: number | null }
      | undefined;
    if (!item) continue;
    let locRows: Array<{ location_id: string; qty: number }> = [];
    try {
      locRows = (await client.query(
        `select location_id, qty from pro_shop_location_stock where item_id = $1`,
        [add.itemId],
      )).rows as Array<{ location_id: string; qty: number }>;
    } catch (err) {
      const pg = err as { code?: string };
      if (pg.code === '42P01') continue;
      throw err;
    }
    const book: StockBook = {
      stockQty: item.stock_qty == null ? null : Number(item.stock_qty),
      locations: locRows.map(row => ({ locationId: row.location_id, qty: Number(row.qty) })),
    };
    const applied = applyStockMove(book, { reason: 'received', locationId: add.locationId, qty: add.qty });
    if (applied.skipped) continue;
    await client.query(`update pro_shop_items set stock_qty = $2 where id = $1`, [add.itemId, applied.stockQty]);
    for (const loc of applied.locations) {
      await client.query(
        `insert into pro_shop_location_stock (item_id, location_id, qty) values ($1, $2, $3)
         on conflict (item_id, location_id) do update set qty = excluded.qty`,
        [add.itemId, loc.locationId, loc.qty],
      );
    }
  }
}

export function isDeskPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'pro-shop' || parts[2] !== 'desk') return false;
  if (parts.length === 3) return method === 'GET' || method === 'POST';
  if (parts.length === 4 && parts[3] === 'status') return method === 'POST';
  return false;
}

export async function handleDesk(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
}): Promise<{ status: number; body: unknown }> {
  const actor = assertStaff(input.actor);
  rejectUnsafe(input.body || {});
  const { method, parts, pool, body, search } = input;

  if (method === 'GET' && parts.length === 3) {
    try {
      let lines = await readLines(pool);
      const school = search.get('locationId') || '';
      if (school && school !== 'all') {
        if (!isLocationId(school)) throw new CrmError(400, 'bad_location', 'Unknown school.');
        lines = lines.filter(line => line.locationId === school);
      }
      const status = search.get('status') || '';
      const counts = deskCounts(lines);
      if (status === 'open') lines = lines.filter(line => isDeskOpen(line.status));
      else if (status && deskStatusOk(status)) lines = lines.filter(line => line.status === status);
      return { status: 200, body: { lines, counts, charges: false, migrationRequired: false } };
    } catch (err) {
      if (missingTable(err)) {
        return { status: 200, body: { lines: [], counts: deskCounts([]), charges: false, migrationRequired: true } };
      }
      throw err;
    }
  }

  if (method === 'POST' && parts.length === 3) {
    const locationId = String(body.locationId || '');
    if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
    const kind = String(body.kind || 'special');
    if (!deskKindOk(kind)) throw new CrmError(400, 'bad_kind', 'Unknown line kind.');
    const buyerName = cleanText(body.buyerName, 'name', 80, true);
    const itemName = cleanText(body.itemName, 'item', 80, true);
    const variant = cleanText(body.variant, 'variant', 80, false);
    const note = cleanText(body.note, 'note', 200, false);
    const qty = Number(body.qty == null ? 1 : body.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw new CrmError(400, 'bad_qty', 'Quantity must be 1 to 99.');
    const soldOn = String(body.soldOn || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(soldOn)) throw new CrmError(400, 'bad_date', 'Sale date must be YYYY-MM-DD.');
    const itemId = body.itemId ? String(body.itemId) : null;
    if (itemId) assertUuid(itemId);
    try {
      const inserted = await pool.query(
        `insert into pro_shop_desk_lines
           (location_id, item_id, buyer_name, item_name, variant, kind, status, note, sold_on, qty, actor_email)
         values ($1,$2,$3,$4,$5,$6,'needs_ordering',$7,$8,$9,$10)
         returning id, location_id, item_id, buyer_name, item_name, variant, kind, status, note, sold_on, qty, actor_email, status_at`,
        [locationId, itemId, buyerName, itemName, variant || null, kind, note || null, soldOn, qty, actor.email || null],
      );
      return { status: 201, body: { line: present(inserted.rows[0] as DbLine), charges: false } };
    } catch (err) {
      if (missingTable(err)) {
        throw new CrmError(503, 'migration_required', 'Fulfillment lines need migration 139. Nothing was saved and nothing was charged.');
      }
      throw err;
    }
  }

  if (method === 'POST' && parts[3] === 'status') {
    const status = String(body.status || '');
    if (!deskStatusOk(status)) throw new CrmError(400, 'bad_status', 'Unknown fulfillment status.');
    const ids = Array.isArray(body.ids) ? body.ids.map(id => String(id)) : [];
    if (!ids.length || ids.length > 100) throw new CrmError(400, 'bad_ids', 'Choose one or more lines.');
    ids.forEach(id => assertUuid(id));
    const note = cleanText(body.note, 'note', 200, false);
    const at = new Date().toISOString();
    try {
      return await withTx(pool, async (client) => {
        const current = await readLines(client as unknown as SqlPool);
        const chosen = current.filter(line => ids.includes(line.id));
        if (chosen.length !== ids.length) throw new CrmError(404, 'not_found', 'A line was not found.');
        const updated = applyDeskStatuses(current, ids, status, actor.email || '', at);
        for (const line of updated.lines) {
          if (!ids.includes(line.id) || line.status !== status) continue;
          const before = current.find(row => row.id === line.id);
          if (!before || before.status === line.status && before.statusAt === line.statusAt) continue;
          await client.query(
            `update pro_shop_desk_lines set status = $2, actor_email = $3, status_at = $4 where id = $1`,
            [line.id, status, actor.email || null, at],
          );
        }
        for (const event of updated.events) {
          await client.query(
            `insert into pro_shop_desk_events (line_id, from_status, to_status, note, actor_email, created_at)
             values ($1,$2,$3,$4,$5,$6)`,
            [event.lineId, event.fromStatus, event.toStatus, note || null, actor.email || null, at],
          );
        }
        if (updated.received.length) await addReceivedStock(client, updated.received);
        const lines = updated.lines.filter(line => ids.includes(line.id));
        return { status: 200, body: { lines, received: updated.received, charges: false } };
      });
    } catch (err) {
      if (err instanceof CrmError) throw err;
      if (missingTable(err)) {
        throw new CrmError(503, 'migration_required', 'Fulfillment lines need migration 139. Nothing was saved and nothing was charged.');
      }
      throw err;
    }
  }

  return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
}
