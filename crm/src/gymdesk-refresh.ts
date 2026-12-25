/**
 * Refresh a school's GymDesk history.
 * Upsert is the existing loader write. This module plans the diff and removes
 * GymDesk rows the new export no longer has. It never deletes a CRM-native row
 * and never writes charges, attendance, bookings, or leads.
 *
 * Payments and shop sales are never removed: they are the record payments are checked
 * against after GymDesk is closed, and one export can leave out what another had. A payment
 * that had not happened yet and is gone from the new export is marked canceled.
 */
import { WAITING } from './gymdesk-history-files.ts';
import { pairPayments, pairShopRows, type PaymentIdentity } from './gymdesk-payment-pairs.ts';
import type { Db } from './import-job.ts';

export type RefreshRow = { key: string; status: string; gymdesk: boolean; /** A payment, so it can be found under another id. */ payment?: PaymentIdentity };

export type RefreshCounts = {
  inserted: number;
  updated: number;
  removed: number;
  unchanged: number;
};

export type RefreshTablePlan = RefreshCounts & {
  removeKeys: string[];
  /** Not in the new export, and left as they are. */
  kept: number;
  /** Had not happened yet and are gone from the new export. Marked canceled, not deleted. */
  cancelKeys: string[];
};


export type HistorySnapshot = {
  payments: RefreshRow[];
  bookings: RefreshRow[];
  checkins: RefreshRow[];
  formerCheckins: RefreshRow[];
  leads: RefreshRow[];
  proShop: RefreshRow[];
};

export type HistoryIncoming = {
  payments: { key: string; status: string; payment?: PaymentIdentity }[];
  bookings: { key: string; status: string }[];
  checkins: { key: string; status: string }[];
  formerCheckins: { key: string; status: string }[];
  leads: { key: string; status: string }[];
  proShop: { key: string; status: string }[];
};

export type HistoryRefreshPlan = {
  payments: RefreshTablePlan;
  bookings: RefreshTablePlan;
  checkins: RefreshTablePlan;
  formerCheckins: RefreshTablePlan;
  leads: RefreshTablePlan;
  proShop: RefreshTablePlan;
};

const EMPTY: RefreshCounts = { inserted: 0, updated: 0, removed: 0, unchanged: 0 };

export function checkinFingerprint(date: string, className: string | null | undefined): string {
  return `${date}|${className || ''}`;
}

export function emptyHistoryRefresh(): HistoryRefreshPlan {
  const blank = (): RefreshTablePlan => ({ ...EMPTY, removeKeys: [], kept: 0, cancelKeys: [] });
  return {
    payments: blank(),
    bookings: blank(),
    checkins: blank(),
    formerCheckins: blank(),
    leads: blank(),
    proShop: blank(),
  };
}

/**
 * Diff one table. `existing` rows with gymdesk false are left in place.
 * `inactive` mode marks a missing lead inactive instead of deleting it, and a
 * lead that is already inactive is unchanged. `keep` removes nothing, and
 * `history` marks what never happened canceled.
 */
export function planHistoryRefresh(
  existing: RefreshRow[],
  incoming: { key: string; status: string }[],
  mode: 'delete' | 'inactive' | 'keep' | 'history',
): RefreshTablePlan {
  const incomingByKey = new Map<string, string>();
  for (const row of incoming) {
    const key = String(row.key || '').trim();
    if (!key) continue;
    incomingByKey.set(key, row.status);
  }
  const stored = new Map<string, string>();
  for (const row of existing) {
    const key = String(row.key || '').trim();
    if (!row.gymdesk || !key) continue;
    stored.set(key, row.status);
  }
  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  for (const [key, status] of incomingByKey) {
    if (!stored.has(key)) inserted += 1;
    else if (stored.get(key) !== status) updated += 1;
    else unchanged += 1;
  }
  const removeKeys: string[] = [];
  const cancelKeys: string[] = [];
  let kept = 0;
  for (const [key, status] of stored) {
    if (incomingByKey.has(key)) continue;
    if (mode === 'keep' || mode === 'history') {
      if (mode === 'history' && WAITING.includes(status.toLowerCase())) cancelKeys.push(key);
      else kept += 1;
      continue;
    }
    if (mode === 'inactive' && status === 'inactive') {
      unchanged += 1;
      continue;
    }
    removeKeys.push(key);
  }
  return { inserted, updated, removed: removeKeys.length, unchanged, removeKeys, kept, cancelKeys };
}

/** The new export's rows under the ids they already have here. */
function underStoredIds<T extends { key: string }>(rows: T[], pairs: Map<string, string>): T[] {
  return rows.map(row => ({ ...row, key: pairs.get(row.key) || row.key }));
}

export function planSchoolRefresh(existing: HistorySnapshot, incoming: HistoryIncoming): HistoryRefreshPlan {
  const identity = (rows: { payment?: PaymentIdentity }[]) => rows.flatMap(row => row.payment ?? []);
  const payments = pairPayments(identity(existing.payments), identity(incoming.payments));
  const shop = pairShopRows(existing.proShop.map(row => row.key), incoming.proShop.map(row => row.key));
  return {
    payments: planHistoryRefresh(existing.payments, underStoredIds(incoming.payments, payments), 'history'),
    bookings: planHistoryRefresh(existing.bookings, incoming.bookings, 'delete'),
    checkins: planHistoryRefresh(existing.checkins, incoming.checkins, 'delete'),
    formerCheckins: planHistoryRefresh(existing.formerCheckins, incoming.formerCheckins, 'delete'),
    leads: planHistoryRefresh(existing.leads, incoming.leads, 'inactive'),
    proShop: planHistoryRefresh(existing.proShop, underStoredIds(incoming.proShop, shop), 'keep'),
  };
}

export function refreshCounts(plan: HistoryRefreshPlan): Record<string, number> {
  const out: Record<string, number> = {};
  for (const name of ['payments', 'bookings', 'checkins', 'formerCheckins', 'leads', 'proShop'] as const) {
    const row = plan[name];
    out[`refresh_${name}_inserted`] = row.inserted;
    out[`refresh_${name}_updated`] = row.updated;
    out[`refresh_${name}_removed`] = row.removed;
    if (name === 'payments' || name === 'proShop') {
      out[`refresh_${name}_kept`] = row.kept;
      out[`refresh_${name}_canceled`] = row.cancelKeys.length;
    }
  }
  return out;
}

export function refreshCountLines(plan: HistoryRefreshPlan): string[] {
  const lines: string[] = [];
  for (const name of ['payments', 'bookings', 'checkins', 'formerCheckins', 'leads', 'proShop'] as const) {
    const row = plan[name];
    lines.push(`refresh.${name}.inserted: ${row.inserted}`);
    lines.push(`refresh.${name}.updated: ${row.updated}`);
    lines.push(`refresh.${name}.removed: ${row.removed}`);
    lines.push(`refresh.${name}.unchanged: ${row.unchanged}`);
    if (name === 'payments' || name === 'proShop') lines.push(`refresh.${name}.kept: ${row.kept}`, `refresh.${name}.canceled: ${row.cancelKeys.length}`);
  }
  return lines;
}

function asRows(value: unknown): RefreshRow[] {
  if (!value || typeof value !== 'object' || !('rows' in value)) return [];
  const rows = (value as { rows?: Record<string, unknown>[] }).rows || [];
  return rows.map(row => ({
    key: String(row.key || '').trim(),
    status: String(row.status ?? ''),
    gymdesk: true,
  })).filter(row => row.key);
}

/** SQL: what is needed to know a stored payment again, whatever id it has. */
export const STORED_PAYMENT_COLUMNS = `gymdesk_ref as key, status, location_id, invoice_ref, gateway_txn_ref, scheduled_on::text as scheduled_on, paid_on::text as paid_on, amount_cents, total_cents, gymdesk_member_id, description`;
/** SQL: rows that are alike are paired in the order they came in. */
export const STORED_PAYMENT_ORDER = 'imported_at, id';

export function storedPayment(row: Record<string, unknown>): PaymentIdentity {
  const text = (name: string) => (row[name] == null ? '' : String(row[name]));
  return {
    key: text('key'), locationId: text('location_id'), invoiceRef: text('invoice_ref'), txnRef: text('gateway_txn_ref'),
    scheduledOn: text('scheduled_on') || null, paidOn: text('paid_on'), amountCents: Number(row.amount_cents), totalCents: row.total_cents == null ? null : Number(row.total_cents),
    memberId: text('gymdesk_member_id'), status: text('status'), description: text('description'),
  };
}

export type ExportedPayment = {
  ref: string; status: string; locationId: string; invoiceRef?: string; gatewayTxnRef?: string; scheduledOn?: string | null; paidOn: string; amountCents: number;
  memberId?: string; totalCents?: number | null; description?: string;
};

/** The same for a row from an export. */
export function exportedPayment(row: ExportedPayment): PaymentIdentity {
  return { key: row.ref, locationId: row.locationId, invoiceRef: row.invoiceRef, txnRef: row.gatewayTxnRef, scheduledOn: row.scheduledOn, paidOn: row.paidOn, amountCents: row.amountCents,
    memberId: row.memberId, status: row.status, totalCents: row.totalCents, description: row.description };
}

export async function readHistorySnapshot(client: Db, school: string): Promise<HistorySnapshot> {
  const payments = await client.query(
    `select ${STORED_PAYMENT_COLUMNS}
       from imported_payments
      where location_id = $1
        and gymdesk_ref is not null
        and btrim(gymdesk_ref) <> ''
      order by ${STORED_PAYMENT_ORDER}`,
    [school],
  );
  const bookings = await client.query(
    `select gymdesk_ref as key, status
       from imported_bookings
      where location_id = $1
        and gymdesk_ref is not null
        and btrim(gymdesk_ref) <> ''`,
    [school],
  );
  const checkins = await client.query(
    `select gymdesk_ref as key,
            to_char(checkin_on, 'YYYY-MM-DD') || '|' || coalesce(class_name, '') as status
       from imported_checkins
      where location_id = $1
        and gymdesk_ref is not null
        and btrim(gymdesk_ref) <> ''`,
    [school],
  );
  const formerCheckins = await client.query(
    `select gymdesk_ref as key,
            to_char(checkin_on, 'YYYY-MM-DD') || '|' || coalesce(class_name, '') as status
       from imported_former_checkins
      where location_id = $1
        and gymdesk_ref is not null
        and btrim(gymdesk_ref) <> ''`,
    [school],
  );
  const leads = await client.query(
    `select gymdesk_lead_id as key, status
       from imported_leads
      where location_id = $1
        and gymdesk_lead_id is not null
        and btrim(gymdesk_lead_id) <> ''`,
    [school],
  );
  const proShop = await client.query(
    `select gymdesk_ref as key, status
       from imported_pro_shop_sales
      where location_id = $1
        and gymdesk_ref is not null
        and btrim(gymdesk_ref) <> ''`,
    [school],
  );
  return {
    payments: payments.rows.map(row => ({ key: String(row.key), status: String(row.status ?? ''), gymdesk: true, payment: storedPayment(row) })),
    bookings: asRows(bookings),
    checkins: asRows(checkins),
    formerCheckins: asRows(formerCheckins),
    leads: asRows(leads),
    proShop: asRows(proShop),
  };
}

async function dropKeys(client: Db, sql: string, school: string, keys: string[]): Promise<void> {
  if (!keys.length) return;
  await client.query(sql, [school, keys]);
}

/**
 * Remove GymDesk history rows for this school that the new export does not have.
 * Leads are marked inactive. Bookings and check-ins are deleted. Payments and shop sales are
 * kept, and only one that was still waiting to be paid is marked canceled.
 * The statements name only imported_* tables and require the GymDesk key.
 */
export async function applyHistoryRemovals(client: Db, school: string, plan: HistoryRefreshPlan): Promise<void> {
  await dropKeys(
    client,
    `update imported_payments
        set status = 'canceled', imported_at = now()
      where location_id = $1
        and gymdesk_ref is not null
        and btrim(gymdesk_ref) <> ''
        and gymdesk_ref = any($2::text[])
        and lower(status) in (${WAITING.map(word => `'${word}'`).join(', ')})`,
    school,
    plan.payments.cancelKeys,
  );
  await dropKeys(
    client,
    `delete from imported_bookings
      where location_id = $1
        and gymdesk_ref is not null
        and btrim(gymdesk_ref) <> ''
        and gymdesk_ref = any($2::text[])`,
    school,
    plan.bookings.removeKeys,
  );
  await dropKeys(
    client,
    `delete from imported_checkins
      where location_id = $1
        and gymdesk_ref is not null
        and btrim(gymdesk_ref) <> ''
        and gymdesk_ref = any($2::text[])`,
    school,
    plan.checkins.removeKeys,
  );
  await dropKeys(
    client,
    `delete from imported_former_checkins
      where location_id = $1
        and gymdesk_ref is not null
        and btrim(gymdesk_ref) <> ''
        and gymdesk_ref = any($2::text[])`,
    school,
    plan.formerCheckins.removeKeys,
  );
  await dropKeys(
    client,
    `update imported_leads
        set status = 'inactive', imported_at = now()
      where location_id = $1
        and gymdesk_lead_id is not null
        and btrim(gymdesk_lead_id) <> ''
        and gymdesk_lead_id = any($2::text[])
        and status is distinct from 'inactive'`,
    school,
    plan.leads.removeKeys,
  );
}
