/**
 * Refresh a school's GymDesk history.
 * Upsert is the existing loader write. This module plans the diff and removes
 * GymDesk rows the new export no longer has. It never deletes a CRM-native row
 * and never writes charges, attendance, bookings, or leads.
 */
import type { Db } from './import-job.ts';

export type RefreshRow = { key: string; status: string; gymdesk: boolean };

export type RefreshCounts = {
  inserted: number;
  updated: number;
  removed: number;
  unchanged: number;
};

export type RefreshTablePlan = RefreshCounts & {
  removeKeys: string[];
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
  payments: { key: string; status: string }[];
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
  const blank = (): RefreshTablePlan => ({ ...EMPTY, removeKeys: [] });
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
 * lead that is already inactive is unchanged.
 */
export function planHistoryRefresh(
  existing: RefreshRow[],
  incoming: { key: string; status: string }[],
  mode: 'delete' | 'inactive',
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
  for (const [key, status] of stored) {
    if (incomingByKey.has(key)) continue;
    if (mode === 'inactive' && status === 'inactive') {
      unchanged += 1;
      continue;
    }
    removeKeys.push(key);
  }
  return { inserted, updated, removed: removeKeys.length, unchanged, removeKeys };
}

export function planSchoolRefresh(existing: HistorySnapshot, incoming: HistoryIncoming): HistoryRefreshPlan {
  return {
    payments: planHistoryRefresh(existing.payments, incoming.payments, 'delete'),
    bookings: planHistoryRefresh(existing.bookings, incoming.bookings, 'delete'),
    checkins: planHistoryRefresh(existing.checkins, incoming.checkins, 'delete'),
    formerCheckins: planHistoryRefresh(existing.formerCheckins, incoming.formerCheckins, 'delete'),
    leads: planHistoryRefresh(existing.leads, incoming.leads, 'inactive'),
    proShop: planHistoryRefresh(existing.proShop, incoming.proShop, 'delete'),
  };
}

export function refreshCounts(plan: HistoryRefreshPlan): Record<string, number> {
  const out: Record<string, number> = {};
  for (const name of ['payments', 'bookings', 'checkins', 'formerCheckins', 'leads', 'proShop'] as const) {
    const row = plan[name];
    out[`refresh_${name}_inserted`] = row.inserted;
    out[`refresh_${name}_updated`] = row.updated;
    out[`refresh_${name}_removed`] = row.removed;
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

export async function readHistorySnapshot(client: Db, school: string): Promise<HistorySnapshot> {
  const payments = await client.query(
    `select gymdesk_ref as key, status
       from imported_payments
      where location_id = $1
        and gymdesk_ref is not null
        and btrim(gymdesk_ref) <> ''`,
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
    payments: asRows(payments),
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
 * Leads are marked inactive. The other history tables are deleted.
 * The statements name only imported_* tables and require the GymDesk key.
 */
export async function applyHistoryRemovals(client: Db, school: string, plan: HistoryRefreshPlan): Promise<void> {
  await dropKeys(
    client,
    `delete from imported_payments
      where location_id = $1
        and gymdesk_ref is not null
        and btrim(gymdesk_ref) <> ''
        and gymdesk_ref = any($2::text[])`,
    school,
    plan.payments.removeKeys,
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
  await dropKeys(
    client,
    `delete from imported_pro_shop_sales
      where location_id = $1
        and gymdesk_ref is not null
        and btrim(gymdesk_ref) <> ''
        and gymdesk_ref = any($2::text[])`,
    school,
    plan.proShop.removeKeys,
  );
}
