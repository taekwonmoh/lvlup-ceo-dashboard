/**
 * Idempotency for one-off, POS, refund, and void gateway calls.
 *
 * A claim is inserted pending before the HTTP call. A replay of an approved
 * key returns the stored transaction and does not call Authorize.net. A replay
 * of a pending key does not call it either (a crash after a possible approval
 * must not double-charge). A decline may be retried once, then the claim is
 * flagged for staff.
 *
 * No card number, bank account, or raw gateway body is stored.
 */
import type { Queryable } from './payment-link.ts';
import { FRESH } from './query.ts';

export type ClaimKind = 'charge' | 'refund' | 'void';
export type ClaimStatus = 'pending' | 'approved' | 'declined' | 'voided' | 'error';

export type ClaimRecord = {
  key: string;
  kind: ClaimKind;
  locationId: string;
  amountCents: number;
  invoiceNumber: string;
  status: ClaimStatus;
  transactionId: string | null;
  refTransId: string | null;
  attemptCount: number;
  automaticRetries: number;
  needsStaff: boolean;
  staffReason: string | null;
  retryOn: string | null;
  /** First decline date. Later retries stay anchored to it. */
  firstFailedOn?: string | null;
  /** What the charge is for, so it can still be saved if the Worker stops after approval. */
  detail?: object | null;
};

export type ClaimStore = {
  get(key: string): Promise<ClaimRecord | null>;
  insertPending(row: ClaimRecord): Promise<'inserted' | 'exists'>;
  update(key: string, patch: Partial<ClaimRecord>): Promise<void>;
};

export type ClaimDecision =
  | { action: 'submit'; record: ClaimRecord }
  | { action: 'replay'; record: ClaimRecord }
  | { action: 'in_flight'; record: ClaimRecord }
  | { action: 'stop'; record: ClaimRecord; reason: string };

const KEY_RE = /^[A-Za-z0-9:_-]{8,80}$/;

export function claimKeyOk(key: string): boolean {
  return KEY_RE.test(key);
}

export function memoryClaimStore(): ClaimStore & { rows: Map<string, ClaimRecord> } {
  const rows = new Map<string, ClaimRecord>();
  return {
    rows,
    async get(key) {
      const row = rows.get(key);
      return row ? { ...row } : null;
    },
    async insertPending(row) {
      if (rows.has(row.key)) return 'exists';
      rows.set(row.key, { ...row });
      return 'inserted';
    },
    async update(key, patch) {
      const current = rows.get(key);
      if (!current) return;
      rows.set(key, { ...current, ...patch });
    },
  };
}

function day(value: unknown): string | null {
  if (value == null || value === '') return null;
  const text = String(value);
  const match = text.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

/**
 * Decide whether this key may call the gateway.
 * `asOf` is the run date. A declined claim retries only when its one retry is
 * due and has not already been used.
 */
export async function decideClaim(
  store: ClaimStore,
  input: {
    key: string;
    kind: ClaimKind;
    locationId: string;
    amountCents: number;
    invoiceNumber: string;
    refTransId?: string | null;
    asOf?: string | null;
    /** Default 1. The dunning schedule passes how many retries are allowed. */
    maxAutomaticRetries?: number;
    detail?: object | null;
  },
): Promise<ClaimDecision> {
  const existing = await store.get(input.key);
  if (!existing) {
    const row: ClaimRecord = {
      key: input.key,
      kind: input.kind,
      locationId: input.locationId,
      amountCents: input.amountCents,
      invoiceNumber: input.invoiceNumber,
      status: 'pending',
      transactionId: null,
      refTransId: input.refTransId ?? null,
      attemptCount: 1,
      automaticRetries: 0,
      needsStaff: false,
      staffReason: null,
      retryOn: null,
      detail: input.detail ?? null,
    };
    const inserted = await store.insertPending(row);
    if (inserted === 'inserted') return { action: 'submit', record: row };
    const winner = await store.get(input.key);
    if (!winner) return { action: 'in_flight', record: row };
    return classify(winner);
  }
  if (existing.status === 'approved' || existing.status === 'voided') {
    return { action: 'replay', record: existing };
  }
  if (existing.status === 'pending') return { action: 'in_flight', record: existing };
  const cap = input.maxAutomaticRetries && input.maxAutomaticRetries > 0 ? input.maxAutomaticRetries : 1;
  if (existing.needsStaff || existing.automaticRetries >= cap) {
    return { action: 'stop', record: existing, reason: existing.staffReason || 'retry_exhausted' };
  }
  if (existing.status === 'declined' && existing.retryOn) {
    const asOf = input.asOf || '';
    if (!asOf || asOf < existing.retryOn) {
      return { action: 'stop', record: existing, reason: 'retry_not_due' };
    }
    const nextRetries = existing.automaticRetries + 1;
    const next: ClaimRecord = {
      ...existing,
      status: 'pending',
      amountCents: input.amountCents,
      attemptCount: existing.attemptCount + 1,
      automaticRetries: nextRetries,
      transactionId: null,
    };
    await store.update(existing.key, {
      status: 'pending',
      amountCents: input.amountCents,
      attemptCount: next.attemptCount,
      automaticRetries: nextRetries,
      transactionId: null,
    });
    return { action: 'submit', record: next };
  }
  return { action: 'stop', record: existing, reason: existing.staffReason || 'retry_unscheduled' };
}

function classify(row: ClaimRecord): ClaimDecision {
  if (row.status === 'approved' || row.status === 'voided') return { action: 'replay', record: row };
  if (row.status === 'pending') return { action: 'in_flight', record: row };
  return { action: 'stop', record: row, reason: row.staffReason || 'retry_exhausted' };
}

function fromSql(row: Record<string, unknown>): ClaimRecord {
  return {
    key: String(row.idempotency_key),
    kind: String(row.kind) as ClaimKind,
    locationId: String(row.location_id),
    amountCents: Number(row.amount_cents),
    invoiceNumber: String(row.invoice_number),
    status: String(row.status) as ClaimStatus,
    transactionId: row.gateway_trans_id == null ? null : String(row.gateway_trans_id),
    refTransId: row.ref_trans_id == null ? null : String(row.ref_trans_id),
    attemptCount: Number(row.attempt_count ?? 0),
    automaticRetries: Number(row.automatic_retries ?? 0),
    needsStaff: row.needs_staff === true,
    staffReason: row.staff_reason == null ? null : String(row.staff_reason),
    retryOn: day(row.retry_on),
    firstFailedOn: day(row.first_failed_on),
    detail: row.detail && typeof row.detail === 'object' ? row.detail : null,
  };
}

/** Postgres adapter. The charge run is the only writer. */
export function sqlClaimStore(client: Queryable): ClaimStore {
  return {
    async get(key) {
      const res = await client.query(
        `select idempotency_key, kind, location_id, amount_cents, invoice_number, status,
                gateway_trans_id, ref_trans_id, attempt_count, automatic_retries,
                needs_staff, staff_reason, retry_on, first_failed_on, detail
         from billing_gateway_claims where idempotency_key = $1 ${FRESH}`,
        [key],
      );
      if (!res.rowCount) return null;
      return fromSql(res.rows[0]);
    },
    async insertPending(row) {
      const res = await client.query(
        `insert into billing_gateway_claims
           (idempotency_key, kind, location_id, amount_cents, invoice_number, status,
            ref_trans_id, attempt_count, automatic_retries, needs_staff, detail)
         values ($1, $2, $3, $4, $5, 'pending', $6, $7, 0, false, $8::jsonb)
         on conflict (idempotency_key) do nothing
         returning idempotency_key`,
        [row.key, row.kind, row.locationId, row.amountCents, row.invoiceNumber, row.refTransId, row.attemptCount,
          row.detail ? JSON.stringify(row.detail) : null],
      );
      return res.rowCount ? 'inserted' : 'exists';
    },
    async update(key, patch) {
      const res = await client.query(
        `select idempotency_key, kind, location_id, amount_cents, invoice_number, status,
                gateway_trans_id, ref_trans_id, attempt_count, automatic_retries,
                needs_staff, staff_reason, retry_on, first_failed_on, detail
         from billing_gateway_claims where idempotency_key = $1 ${FRESH}`,
        [key],
      );
      if (!res.rowCount) return;
      const next = { ...fromSql(res.rows[0]), ...patch };
      await client.query(
        `update billing_gateway_claims
           set status = $2,
               gateway_trans_id = $3,
               amount_cents = $4,
               attempt_count = $5,
               automatic_retries = $6,
               needs_staff = $7,
               staff_reason = $8,
               retry_on = $9,
               first_failed_on = $10,
               updated_at = now()
         where idempotency_key = $1`,
        [
          key,
          next.status,
          next.transactionId,
          next.amountCents,
          next.attemptCount,
          next.automaticRetries,
          next.needsStaff,
          next.staffReason,
          next.retryOn,
          next.firstFailedOn ?? null,
        ],
      );
    },
  };
}
