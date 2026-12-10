/**
 * One-time GymDesk mirror load into the production CRM database.
 *
 * POST /admin/import/batch and GET /admin/import/counts. Both stay dark unless
 * CRM_IMPORT_ENABLED is exactly "1" and CRM_IMPORT_TOKEN is a non-empty secret.
 * Disabled requests are 404. The route is bearer-token gated, so the parked
 * staff allowlist does not apply; app.ts calls this before that middleware.
 *
 * Inserts are INSERT ... ON CONFLICT (natural / GymDesk key) DO NOTHING.
 * Nothing here updates or deletes. The caller sends tables in FK order.
 * Delete this module after the load. See docs/crm/prod-import.md.
 *
 * Logs are table names and counts only. Row values never enter a log line.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

export const MAX_IMPORT_ROWS = 500;
export const MAX_IMPORT_BODY = 1_000_000;

export const IMPORT_PATHS = ['/admin/import/batch', '/admin/import/counts'] as const;

/** Caller order. Parents before children. Plans are already loaded and are not in this list. */
export const IMPORT_ORDER = [
  'families',
  'members',
  'guardians',
  'guardian_families',
  'memberships',
  'membership_members',
  'external_ids',
  'identity_crosswalk',
  'imported_billing_schedules',
  'imported_leads',
  'imported_payments',
  'imported_pro_shop_sales',
  'imported_rank_history',
  'imported_visitors',
  'imported_former_members',
  'imported_former_checkins',
  'imported_former_rank_history',
  'imported_first_checkins',
  'imported_bookings',
  'imported_checkins',
] as const;

export const FORBIDDEN_TABLES = [
  'payment_profiles',
  'payment_methods',
  'imported_cim_links',
  'imported_member_notes',
] as const;

/** Payment-instrument and door-code columns. A row that carries any of these is rejected. */
export const FORBIDDEN_COLUMNS = [
  'checkin_code',
  'gateway_txn_ref',
  'method_label',
  'autopay_method',
  'payment_method_type',
  'customer_profile_id',
  'payment_profile_id',
] as const;

export const MEMBER_SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'] as const;

const COL_TYPES = ['text', 'uuid', 'int', 'smallint', 'bool', 'date', 'time', 'timestamptz', 'jsonb', 'text[]'] as const;
type ColType = (typeof COL_TYPES)[number];

type Column = { name: string; type: ColType };

type Conflict = { sql: string; columns: readonly string[] };

type TableSpec = {
  name: string;
  schema: 'public' | 'crm_private';
  table: string;
  columns: readonly Column[];
  /** Constant SQL fragment after ON CONFLICT, ending in `do nothing`. */
  conflict: Conflict;
  /** Used when the partial unique index does not cover a null natural key. */
  conflictWhenNull?: { column: string; sql: string; columns: readonly string[] };
  orderBy: readonly string[];
};

const IDENT = /^[a-z_][a-z0-9_]*$/;

function columns(spec: string): readonly Column[] {
  return spec.trim().split(/\s+/).map(part => {
    const [name, type] = part.split(':');
    if (!name || !IDENT.test(name) || !COL_TYPES.includes(type as ColType)) {
      throw new Error('bad import column spec');
    }
    return { name, type: type as ColType };
  });
}

function spec(
  name: string,
  schema: 'public' | 'crm_private',
  columnSpec: string,
  conflict: Conflict,
  orderBy: readonly string[],
  conflictWhenNull?: TableSpec['conflictWhenNull'],
): TableSpec {
  return { name, schema, table: name, columns: columns(columnSpec), conflict, orderBy, conflictWhenNull };
}

const TABLES: readonly TableSpec[] = [
  spec('families', 'public', `
    id:uuid display_name:text created_at:timestamptz geofence_checkin_opt_in:bool
    photo_consent:bool photo_consent_at:timestamptz photo_consent_by:text
    billing_member_id:uuid archived_at:timestamptz merged_into:uuid
    address_line:text city:text state:text postal_code:text
  `, { sql: '(id) do nothing', columns: ['id'] }, ['id']),

  spec('members', 'public', `
    id:uuid family_id:uuid location_id:text first_name:text last_name:text preferred_name:text
    birth_date:date status:text firebase_student_key:text created_at:timestamptz
    geofence_checkin_opt_in:bool prospect_age:text photo_storage_path:text photo_updated_at:timestamptz
    custom_status_id:uuid avatar_thumb_path:text avatar_content_type:text avatar_bytes:int
    avatar_width:int avatar_height:int avatar_exif_stripped:bool gender:text email:text
    address_line1:text address_city:text address_region:text address_postal:text brand:text
    program_label:text rank_label:text belt_size:text uniform_size:text started_on:date
    medical_notes:text email_opt_in:bool sms_opt_in:bool ata_membership_number:text
    hold_reason:text hold_resume_on:date cancel_reason:text canceled_on:date status_changed_at:timestamptz
    restrictions:text
  `, { sql: '(id) do nothing', columns: ['id'] }, ['id']),

  spec('guardians', 'public', `
    id:uuid email:text first_name:text last_name:text phone:text firebase_uid:text created_at:timestamptz
    secondary_email:text relationship:text email_2:text phone_2:text
  `, { sql: '(id) do nothing', columns: ['id'] }, ['id']),

  spec('guardian_families', 'public', `
    family_id:uuid guardian_id:uuid role:text
  `, { sql: '(family_id, guardian_id, role) do nothing', columns: ['family_id', 'guardian_id', 'role'] }, ['family_id', 'guardian_id', 'role']),

  spec('memberships', 'public', `
    id:uuid family_id:uuid location_id:text plan_id:uuid status:text biller:text started_on:date
    anchor_on:date next_bill_on:date paid_through_on:date gymdesk_member_id:text created_at:timestamptz
    discount_bps:int prepaid:bool rollover_enabled:bool rollover_cancelled:bool rollover_cadence:text
    rollover_plan_id:uuid rollover_amount_cents:int rollover_anchor_day:int rollover_anchor_on:date
    paid_through_date:date billing_starts_on_first_checkin:bool first_checkin_at:timestamptz ends_on:date
    billing_cadence:text manual_payment:bool last_paid_on:date payment_method_on_file:bool
    gymdesk_subscription_id:text anchor_day:smallint
  `, {
    sql: '(location_id, gymdesk_member_id, plan_id) where gymdesk_member_id is not null do nothing',
    columns: ['location_id', 'gymdesk_member_id', 'plan_id'],
  }, ['location_id', 'gymdesk_member_id', 'plan_id', 'id'], {
    column: 'gymdesk_member_id',
    sql: '(id) do nothing',
    columns: ['id'],
  }),

  spec('membership_members', 'public', `
    membership_id:uuid member_id:uuid
  `, { sql: '(membership_id, member_id) do nothing', columns: ['membership_id', 'member_id'] }, ['membership_id', 'member_id']),

  spec('external_ids', 'public', `
    id:uuid entity_type:text entity_id:uuid system:text value:text
  `, { sql: '(system, entity_type, value) do nothing', columns: ['system', 'entity_type', 'value'] }, ['system', 'entity_type', 'value']),

  spec('identity_crosswalk', 'crm_private', `
    id:uuid member_id:uuid family_id:uuid location_id:text merchant_location_id:text
    gymdesk_member_id:text firebase_student_key:text firebase_family_ids:text[] created_at:timestamptz
  `, { sql: '(location_id, gymdesk_member_id) do nothing', columns: ['location_id', 'gymdesk_member_id'] }, ['location_id', 'gymdesk_member_id', 'id']),

  spec('imported_billing_schedules', 'public', `
    id:uuid location_id:text gymdesk_member_id:text membership_id:uuid plan_name:text amount_cents:int
    billing_cadence:text discount_bps:int schedule_status:text merchant_location_id:text
    gymdesk_next_bill_on:date paid_through_on:date crm_next_bill_on:date reconciliation:text
    conflict_fields:text[] membership_amount_cents:int membership_cadence:text membership_next_bill_on:date
    imported_at:timestamptz gymdesk_subscription_id:text rate_2027_cents:int rate_source:text rate_effective_on:date
  `, {
    sql: "(location_id, gymdesk_member_id, (coalesce(gymdesk_subscription_id, plan_name || ':' || amount_cents::text))) do nothing",
    columns: ['location_id', 'gymdesk_member_id', 'gymdesk_subscription_id', 'plan_name', 'amount_cents'],
  }, ['location_id', 'gymdesk_member_id', 'id']),

  spec('imported_leads', 'public', `
    location_id:text gymdesk_lead_id:text guardian_name:text email:text child_name:text child_age:text
    source:text status:text trial_on:date imported_at:timestamptz phone:text dob:date joined_on:date
    notes:text contacts:text guardian_first:text guardian_last:text program_interest:text
    gymdesk_status:text attribution:jsonb
  `, { sql: '(location_id, gymdesk_lead_id) do nothing', columns: ['location_id', 'gymdesk_lead_id'] }, ['location_id', 'gymdesk_lead_id']),

  spec('imported_payments', 'public', `
    id:uuid location_id:text gymdesk_member_id:text member_id:uuid gymdesk_ref:text paid_on:date
    amount_cents:int status:text kind:text imported_at:timestamptz scheduled_on:date invoice_ref:text
    tax_cents:int fee_cents:int total_cents:int refunded_cents:int payment_class:text signup_channel:text
    person_kind:text gymdesk_lead_id:text description:text billed_to:text
  `, { sql: '(gymdesk_ref) do nothing', columns: ['gymdesk_ref'] }, ['gymdesk_ref']),

  spec('imported_pro_shop_sales', 'public', `
    id:uuid location_id:text gymdesk_member_id:text member_id:uuid gymdesk_ref:text sold_on:date
    sku:text item_name:text qty:int amount_cents:int status:text imported_at:timestamptz channel:text
    tax_cents:int fee_cents:int total_cents:int
  `, { sql: '(gymdesk_ref) do nothing', columns: ['gymdesk_ref'] }, ['gymdesk_ref']),

  spec('imported_rank_history', 'public', `
    id:uuid location_id:text gymdesk_member_id:text member_id:uuid family_id:uuid gymdesk_ref:text
    raw_rank:text program:text canonical_rank_id:text rank_id:uuid sort_order:int awarded_on:date
    event_type:text instructor:text resolved:bool is_current:bool imported_at:timestamptz
  `, { sql: '(gymdesk_ref) do nothing', columns: ['gymdesk_ref'] }, ['gymdesk_ref']),

  spec('imported_visitors', 'public', `
    location_id:text gymdesk_member_id:text first_name:text last_name:text email:text phone:text
    joined_on:date status:text notes:text imported_at:timestamptz
  `, { sql: '(location_id, gymdesk_member_id) do nothing', columns: ['location_id', 'gymdesk_member_id'] }, ['location_id', 'gymdesk_member_id']),

  spec('imported_former_members', 'public', `
    location_id:text gymdesk_member_id:text status:text first_name:text last_name:text email:text
    plan_name:text joined_on:date imported_at:timestamptz
  `, { sql: '(location_id, gymdesk_member_id) do nothing', columns: ['location_id', 'gymdesk_member_id'] }, ['location_id', 'gymdesk_member_id']),

  spec('imported_former_checkins', 'public', `
    id:uuid location_id:text gymdesk_member_id:text member_id:uuid gymdesk_ref:text checkin_on:date
    class_name:text program:text instructor:text imported_at:timestamptz checkin_time:time
    rank_level:text person_kind:text
  `, { sql: '(gymdesk_ref) do nothing', columns: ['gymdesk_ref'] }, ['gymdesk_ref']),

  spec('imported_former_rank_history', 'public', `
    id:uuid location_id:text gymdesk_member_id:text member_id:uuid gymdesk_ref:text raw_rank:text
    program:text awarded_on:date event_type:text instructor:text imported_at:timestamptz
  `, { sql: '(gymdesk_ref) do nothing', columns: ['gymdesk_ref'] }, ['gymdesk_ref']),

  spec('imported_first_checkins', 'public', `
    location_id:text gymdesk_member_id:text member_id:uuid family_id:uuid first_checkin_on:date
    last_checkin_on:date checkin_count:int imported_at:timestamptz
  `, { sql: '(location_id, gymdesk_member_id) do nothing', columns: ['location_id', 'gymdesk_member_id'] }, ['location_id', 'gymdesk_member_id']),

  spec('imported_bookings', 'public', `
    id:uuid location_id:text gymdesk_member_id:text gymdesk_lead_id:text member_id:uuid gymdesk_ref:text
    booked_on:date class_name:text kind:text status:text imported_at:timestamptz class_time:time
    instructor:text booked_at:timestamptz checked_in:bool source:text person_kind:text
  `, { sql: '(gymdesk_ref) do nothing', columns: ['gymdesk_ref'] }, ['gymdesk_ref']),

  spec('imported_checkins', 'public', `
    id:uuid location_id:text gymdesk_member_id:text member_id:uuid family_id:uuid gymdesk_ref:text
    checkin_on:date class_name:text program:text instructor:text imported_at:timestamptz
    checkin_time:time rank_level:text person_kind:text gymdesk_lead_id:text
  `, { sql: '(gymdesk_ref) do nothing', columns: ['gymdesk_ref'] }, ['gymdesk_ref']),
];

const TABLE_BY_NAME = new Map(TABLES.map(table => [table.name, table]));

const BANNED_SQL = /\b(update|delete|drop|alter|truncate|grant|revoke)\b/i;

export type ImportClient = {
  query: (sql: string, params?: readonly unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }>;
  release: () => void;
};

export type ImportPool = {
  connect: () => Promise<ImportClient>;
};

export type ImportEnv = {
  CRM_IMPORT_ENABLED?: string;
  CRM_IMPORT_TOKEN?: string;
};

type Row = Record<string, unknown>;

type Planned = { sql: string; params: unknown[]; tuples: number };

export class ImportReject extends Error {
  status: number;
  body: { error: { code: string; message: string; column?: string; table?: string } };

  constructor(status: number, code: string, message: string, extra: { column?: string; table?: string } = {}) {
    super(code);
    this.status = status;
    const error: { code: string; message: string; column?: string; table?: string } = { code, message };
    if (extra.column && IDENT.test(extra.column)) error.column = extra.column;
    if (extra.table && IDENT.test(extra.table)) error.table = extra.table;
    this.body = { error };
  }
}

export function isProdImportPath(pathname: string): boolean {
  return (IMPORT_PATHS as readonly string[]).includes(pathname);
}

export function tableSpec(name: string): {
  name: string;
  schema: string;
  table: string;
  columns: readonly { name: string; type: string }[];
  orderBy: readonly string[];
} | null {
  const found = TABLE_BY_NAME.get(name);
  if (!found) return null;
  return {
    name: found.name,
    schema: found.schema,
    table: found.table,
    columns: found.columns,
    orderBy: found.orderBy,
  };
}

/** SHA-256 then a fixed-length compare so a shorter guess is not a byte-wise prefix leak. */
export function tokenMatches(expected: string, presented: string): boolean {
  const presentedFixed = presented.length > 256 ? presented.slice(0, 256) : presented;
  const a = createHash('sha256').update(expected).digest();
  const b = createHash('sha256').update(presentedFixed).digest();
  return timingSafeEqual(a, b) && expected.length === presented.length;
}

function bearer(header: string): string {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header.trim());
  return match ? match[1] : '';
}

export function importGate(env: ImportEnv, authorization: string):
  | { ok: true }
  | { ok: false; status: 404 | 401; body: { error: { code: string; message: string } } } {
  const token = typeof env.CRM_IMPORT_TOKEN === 'string' ? env.CRM_IMPORT_TOKEN : '';
  const enabled = env.CRM_IMPORT_ENABLED === '1' && token.length > 0;
  if (!enabled) {
    return { ok: false, status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
  }
  const presented = bearer(authorization);
  if (!presented || !tokenMatches(token, presented)) {
    return { ok: false, status: 401, body: { error: { code: 'unauthorized', message: 'Unauthorized.' } } };
  }
  return { ok: true };
}

function forbiddenColumn(name: string): boolean {
  const lower = name.toLowerCase();
  if ((FORBIDDEN_COLUMNS as readonly string[]).includes(lower)) return true;
  if (lower.includes('cim')) return true;
  if (lower.includes('customer_profile') || lower.includes('payment_profile')) return true;
  return false;
}

function reject(status: number, code: string, message: string, extra?: { column?: string; table?: string }): never {
  throw new ImportReject(status, code, message, extra);
}

function qualified(table: TableSpec): string {
  if (!IDENT.test(table.schema) || !IDENT.test(table.table)) reject(500, 'import_failed', 'Import batch failed.');
  return `${table.schema}.${table.table}`;
}

function assertSafeSql(sql: string) {
  if (BANNED_SQL.test(sql) || !/do nothing/i.test(sql) && /^\s*insert\b/i.test(sql)) {
    reject(500, 'import_failed', 'Import batch failed.');
  }
  if (/^\s*insert\b/i.test(sql) && !/\bon conflict\b[\s\S]*\bdo nothing\b/i.test(sql)) {
    reject(500, 'import_failed', 'Import batch failed.');
  }
}

function placeholder(index: number, type: ColType): string {
  const token = `$${index}`;
  if (type === 'jsonb') return `${token}::jsonb`;
  if (type === 'text[]') return `${token}::text[]`;
  return token;
}

function bind(type: ColType, value: unknown, column: string): unknown {
  if (value === null) return null;
  if (type === 'bool') {
    if (typeof value !== 'boolean') reject(400, 'bad_value', 'Column value is not importable.', { column });
    return value;
  }
  if (type === 'int' || type === 'smallint') {
    if (typeof value !== 'number' || !Number.isInteger(value)) reject(400, 'bad_value', 'Column value is not importable.', { column });
    if (type === 'smallint' && (value < -32768 || value > 32767)) reject(400, 'bad_value', 'Column value is not importable.', { column });
    return value;
  }
  if (type === 'jsonb') {
    if (typeof value === 'string') {
      if (value.length > 200_000) reject(400, 'value_too_long', 'Column value is not importable.', { column });
      try { JSON.parse(value); } catch { reject(400, 'bad_value', 'Column value is not importable.', { column }); }
      return value;
    }
    if (typeof value === 'object') {
      const encoded = JSON.stringify(value);
      if (encoded.length > 200_000) reject(400, 'value_too_long', 'Column value is not importable.', { column });
      return encoded;
    }
    if (typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
    reject(400, 'bad_value', 'Column value is not importable.', { column });
  }
  if (type === 'text[]') {
    if (!Array.isArray(value) || value.length > 100) reject(400, 'bad_value', 'Column value is not importable.', { column });
    for (const item of value) {
      if (item !== null && (typeof item !== 'string' || item.length > 2000)) {
        reject(400, 'bad_value', 'Column value is not importable.', { column });
      }
    }
    return value;
  }
  if (typeof value !== 'string' || value.length > 20_000) {
    reject(400, typeof value === 'string' ? 'value_too_long' : 'bad_value', 'Column value is not importable.', { column });
  }
  return value;
}

function conflictFor(table: TableSpec, row: Row): Conflict {
  if (table.conflictWhenNull && (row[table.conflictWhenNull.column] === null || row[table.conflictWhenNull.column] === undefined)) {
    return { sql: table.conflictWhenNull.sql, columns: table.conflictWhenNull.columns };
  }
  return table.conflict;
}

function sameKeys(rows: Row[]): string[] {
  const first = Object.keys(rows[0]).sort();
  const sig = first.join('\0');
  for (const row of rows) {
    if (Object.keys(row).sort().join('\0') !== sig) reject(400, 'mixed_columns', 'Every row in the batch must use the same columns.', { table: undefined });
  }
  return first;
}

function dedupeKey(columns: readonly string[], row: Row): string {
  return columns.map(name => {
    const value = row[name];
    if (value === null || value === undefined) return '\u0000';
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
    return JSON.stringify(value);
  }).join('\u0001');
}

export function planBatch(tableName: string, rows: unknown[]): { received: number; skippedInBatch: number; inserts: Planned[] } {
  if (!IDENT.test(tableName)) reject(400, 'unknown_table', 'Table is not importable.');
  if ((FORBIDDEN_TABLES as readonly string[]).includes(tableName)) {
    reject(400, 'forbidden_table', 'Table is not importable.', { table: tableName });
  }
  const table = TABLE_BY_NAME.get(tableName);
  if (!table) reject(400, 'unknown_table', 'Table is not importable.', { table: tableName });
  if (!Array.isArray(rows)) reject(400, 'bad_body', 'rows must be an array.', { table: tableName });
  if (rows.length > MAX_IMPORT_ROWS) reject(400, 'too_many_rows', 'Batch exceeds 500 rows.', { table: tableName });
  if (rows.length === 0) return { received: 0, skippedInBatch: 0, inserts: [] };

  const allowed = new Map(table.columns.map(column => [column.name, column]));
  const normalized: Row[] = [];
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) reject(400, 'bad_row', 'Each row must be an object.', { table: tableName });
    const row = raw as Row;
    const out: Row = {};
    for (const key of Object.keys(row)) {
      if (!IDENT.test(key)) reject(400, 'unknown_column', 'Column is not importable.', { table: tableName });
      if (forbiddenColumn(key)) reject(400, 'forbidden_column', 'Column is not importable.', { column: key, table: tableName });
      const column = allowed.get(key);
      if (!column) reject(400, 'unknown_column', 'Column is not importable.', { column: key, table: tableName });
      out[key] = row[key];
    }
    if (Object.keys(out).length === 0) reject(400, 'empty_row', 'Row has no importable columns.', { table: tableName });
    if (tableName === 'external_ids' && out.system === 'authorize_cim') {
      reject(400, 'forbidden_column', 'Column is not importable.', { column: 'system', table: tableName });
    }
    normalized.push(out);
  }

  const keys = sameKeys(normalized);
  const groups = new Map<string, { conflict: Conflict; rows: Row[] }>();
  const seen = new Set<string>();
  let skippedInBatch = 0;
  for (const row of normalized) {
    const conflict = conflictFor(table, row);
    for (const name of conflict.columns) {
      if (!Object.prototype.hasOwnProperty.call(row, name)) {
        reject(400, 'missing_key', 'Row is missing its conflict key.', { column: name, table: tableName });
      }
    }
    // A null natural-key column does not conflict in Postgres, so those rows
    // are not collapsed. Idempotent re-runs need a non-null GymDesk key or id.
    const marker = conflict.columns.some(name => row[name] === null || row[name] === undefined)
      ? null
      : conflict.sql + '\u0001' + dedupeKey(conflict.columns, row);
    if (marker !== null && seen.has(marker)) {
      skippedInBatch += 1;
      continue;
    }
    if (marker !== null) seen.add(marker);
    const group = groups.get(conflict.sql) || { conflict, rows: [] };
    group.rows.push(row);
    groups.set(conflict.sql, group);
  }

  const selected = table.columns.filter(column => keys.includes(column.name));
  const inserts: Planned[] = [];
  for (const group of groups.values()) {
    if (group.rows.length === 0) continue;
    const params: unknown[] = [];
    const tuples: string[] = [];
    for (const row of group.rows) {
      const slots: string[] = [];
      for (const column of selected) {
        params.push(bind(column.type, Object.prototype.hasOwnProperty.call(row, column.name) ? row[column.name] : null, column.name));
        slots.push(placeholder(params.length, column.type));
      }
      tuples.push(`(${slots.join(', ')})`);
    }
    const sql = `insert into ${qualified(table)} (${selected.map(column => column.name).join(', ')}) values ${tuples.join(', ')} on conflict ${group.conflict.sql}`;
    assertSafeSql(sql);
    inserts.push({ sql, params, tuples: group.rows.length });
  }
  return { received: rows.length, skippedInBatch, inserts };
}

function logImport(fields: { event: string; table?: string; received?: number; inserted?: number; skipped?: number; code?: string }) {
  if (!/^prod_import_[a-z_]+$/.test(fields.event)) return;
  const out: Record<string, string | number> = { event: fields.event };
  if (fields.table && IDENT.test(fields.table)) out.table = fields.table;
  for (const key of ['received', 'inserted', 'skipped'] as const) {
    const value = fields[key];
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
  }
  if (fields.code && /^[0-9A-Za-z_]{1,40}$/.test(fields.code)) out.code = fields.code;
  console.log(JSON.stringify(out));
}

function errorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = String((err as { code?: unknown }).code || '');
    if (/^[0-9A-Za-z_]{1,40}$/.test(code)) return code;
  }
  return 'error';
}

async function assumeWriter(client: ImportClient, table: TableSpec | null) {
  const current = await client.query('select current_user as role');
  const role = String(current.rows[0]?.role || '').toLowerCase();
  if (role !== 'crm_owner') {
    const sql = 'set local role crm_owner';
    assertSafeSql(sql);
    try {
      await client.query(sql);
    } catch (err) {
      const wrapped = new Error('import_role') as Error & { code?: string; phase?: string };
      wrapped.code = errorCode(err);
      wrapped.phase = 'role';
      throw wrapped;
    }
  }
  if (!table || table.name === 'identity_crosswalk') {
    try {
      await client.query("select crm_private.set_actor('import', '', '')");
    } catch (err) {
      const wrapped = new Error('import_actor') as Error & { code?: string; phase?: string };
      wrapped.code = errorCode(err);
      wrapped.phase = 'actor';
      throw wrapped;
    }
  }
}

function failureBody(err: unknown): { status: number; body: { error: { code: string; message: string; pgCode?: string } } } {
  if (err instanceof ImportReject) return { status: err.status, body: err.body };
  const phase = err && typeof err === 'object' && 'phase' in err ? String((err as { phase?: unknown }).phase || '') : '';
  const pgCode = errorCode(err);
  if (phase === 'role') {
    return { status: 500, body: { error: { code: 'import_role', message: 'Could not assume crm_owner.', pgCode } } };
  }
  if (phase === 'actor') {
    return { status: 500, body: { error: { code: 'import_actor', message: 'Could not set the import actor.', pgCode } } };
  }
  if (pgCode === 'database_unconfigured') {
    return { status: 500, body: { error: { code: 'database_unconfigured', message: 'Database is unavailable.' } } };
  }
  const integrity = pgCode.startsWith('22') || pgCode.startsWith('23');
  return {
    status: integrity ? 400 : 500,
    body: {
      error: {
        code: integrity ? 'import_rejected' : 'import_failed',
        message: integrity ? 'Import batch was rejected.' : 'Import batch failed.',
        pgCode,
      },
    },
  };
}

async function withWriter<T>(pool: ImportPool, table: TableSpec | null, fn: (client: ImportClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    try {
      await assumeWriter(client, table);
      const result = await fn(client);
      await client.query('commit');
      return result;
    } catch (err) {
      try { await client.query('rollback'); } catch { /* the original error is the one to return */ }
      throw err;
    }
  } finally {
    client.release();
  }
}

async function writeAudit(client: ImportClient, table: string, received: number, inserted: number, skipped: number): Promise<boolean> {
  await client.query('savepoint prod_import_audit');
  try {
    const sql = 'insert into public.audit_log (actor_email, action, entity_type) values ($1, $2, $3)';
    // The audit insert is not a data load. It has no ON CONFLICT target; audit_log
    // rows are append-only and the action string is counts only.
    if (BANNED_SQL.test(sql)) return false;
    await client.query(sql, ['prod-import', `batch received=${received} inserted=${inserted} skipped=${skipped}`, table]);
    return true;
  } catch (err) {
    try { await client.query('rollback to savepoint prod_import_audit'); } catch { throw err; }
    logImport({ event: 'prod_import_audit_skipped', table, code: errorCode(err) });
    return false;
  }
}

function countSql(table: TableSpec): string {
  const sql = `select count(*)::int as n from ${qualified(table)}`;
  if (BANNED_SQL.test(sql) || !sql.startsWith('select count(*)::int as n from ')) {
    reject(500, 'import_failed', 'Import batch failed.');
  }
  return sql;
}

async function readCounts(pool: ImportPool): Promise<{ status: number; body: unknown }> {
  try {
    const body = await withWriter(pool, null, async client => {
      const tables: Record<string, number> = {};
      for (const name of IMPORT_ORDER) {
        const table = TABLE_BY_NAME.get(name);
        if (!table) continue;
        const result = await client.query(countSql(table));
        const n = result.rows[0]?.n;
        tables[name] = typeof n === 'number' ? n : Number(n || 0);
      }
      const grouped = await client.query('select location_id, count(*)::int as n from public.members group by location_id');
      const membersBySchool: Record<string, number> = {};
      for (const school of MEMBER_SCHOOLS) membersBySchool[school] = 0;
      for (const row of grouped.rows) {
        const school = String(row.location_id || '');
        if (!/^[A-Za-z0-9_]{1,40}$/.test(school)) continue;
        const n = row.n;
        membersBySchool[school] = typeof n === 'number' ? n : Number(n || 0);
      }
      return { tables, membersBySchool };
    });
    logImport({ event: 'prod_import_counts' });
    return { status: 200, body };
  } catch (err) {
    logImport({ event: 'prod_import_failed', code: errorCode(err) });
    return failureBody(err);
  }
}

async function writeBatch(pool: ImportPool, tableName: string, rows: unknown[]): Promise<{ status: number; body: unknown }> {
  let planned: { received: number; skippedInBatch: number; inserts: Planned[] };
  try {
    planned = planBatch(tableName, rows);
  } catch (err) {
    const failed = failureBody(err);
    if (IDENT.test(tableName) && TABLE_BY_NAME.has(tableName)) {
      logImport({ event: 'prod_import_rejected', table: tableName, code: failed.body.error.code });
    } else {
      logImport({ event: 'prod_import_rejected', code: failed.body.error.code });
    }
    return failed;
  }
  const table = TABLE_BY_NAME.get(tableName);
  if (!table) return { status: 400, body: { error: { code: 'unknown_table', message: 'Table is not importable.' } } };
  try {
    const outcome = await withWriter(pool, table, async client => {
      let inserted = 0;
      for (const insert of planned.inserts) {
        assertSafeSql(insert.sql);
        const result = await client.query(insert.sql, insert.params);
        const wrote = typeof result.rowCount === 'number' ? result.rowCount : 0;
        inserted += Math.max(0, Math.min(wrote, insert.tuples));
      }
      const received = planned.received;
      if (inserted > received) inserted = received;
      const skipped = received - inserted;
      const audited = await writeAudit(client, table.name, received, inserted, skipped);
      return { received, inserted, skipped, audited };
    });
    logImport({
      event: 'prod_import_batch',
      table: table.name,
      received: outcome.received,
      inserted: outcome.inserted,
      skipped: outcome.skipped,
    });
    return {
      status: 200,
      body: {
        table: table.name,
        received: outcome.received,
        inserted: outcome.inserted,
        skipped: outcome.skipped,
        audited: outcome.audited,
      },
    };
  } catch (err) {
    logImport({ event: 'prod_import_failed', table: table.name, code: errorCode(err) });
    return failureBody(err);
  }
}

export async function handleProdImport(input: {
  method: string;
  pathname: string;
  authorization: string;
  bodyText?: string;
  env: ImportEnv;
  pool: ImportPool;
}): Promise<{ status: number; body: unknown }> {
  if (!isProdImportPath(input.pathname)) {
    return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
  }
  const gate = importGate(input.env, input.authorization);
  if (!gate.ok) return { status: gate.status, body: gate.body };

  if (input.pathname === '/admin/import/counts') {
    if (input.method !== 'GET') {
      return { status: 405, body: { error: { code: 'method_not_allowed', message: 'Method not allowed.' } } };
    }
    return readCounts(input.pool);
  }
  if (input.method !== 'POST') {
    return { status: 405, body: { error: { code: 'method_not_allowed', message: 'Method not allowed.' } } };
  }
  const text = input.bodyText || '';
  if (text.length > MAX_IMPORT_BODY) {
    return { status: 413, body: { error: { code: 'body_too_large', message: 'Request body is too large.' } } };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { status: 400, body: { error: { code: 'invalid_json', message: 'Request body must be JSON.' } } };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 400, body: { error: { code: 'bad_body', message: 'Request body must be an object.' } } };
  }
  const record = parsed as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'table' && key !== 'rows') {
      return { status: 400, body: { error: { code: 'bad_body', message: 'Request body must be table and rows.' } } };
    }
  }
  if (typeof record.table !== 'string') {
    return { status: 400, body: { error: { code: 'bad_body', message: 'table must be a string.' } } };
  }
  return writeBatch(input.pool, record.table, record.rows as unknown[]);
}
