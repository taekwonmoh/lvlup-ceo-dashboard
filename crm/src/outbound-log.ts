/**
 * Outbound message log. Service role only (RLS on, no client policy).
 * Rows record the outcome of a send. They do not store a staff sign-in code.
 */
import type { Queryable } from './message-suppressions.ts';
import type { OutboundKind } from './outbound-templates.ts';

export const LOG_STATUSES = ['sent', 'dropped', 'deferred', 'suppressed', 'disabled', 'failed'] as const;
export type LogStatus = (typeof LOG_STATUSES)[number];

/**
 * `reason` on a row that is `sent`: we handed it over, and the mail service then kept it. The row stays
 * `sent`, so the same message is not sent twice. Staff see "Not delivered".
 */
export const HELD_BY_MAIL_SERVICE = 'held_by_mail_service';

export type LogEntry = {
  id?: string;
  kind: OutboundKind;
  channel: 'email' | 'sms';
  locationId: string | null;
  status: LogStatus;
  reason: string | null;
  providerMessageId: string | null;
  idempotencyKey: string;
  memberId: string | null;
  /** The lead a message was for. Set only while the `message_leads` switch is on (migration 286 has the column). */
  leadId?: string | null;
  /** Who it was for, on a row that has no payload. Kept only while the `message_recipient_log` switch is on. */
  recipient?: string;
  notBefore: string | null;
  preview: string | null;
  /** A waiting quiet-hours SMS, or `{ to }` plus the text of a staff-written message. Service role only. */
  payload: Record<string, unknown> | null;
  /**
   * Masked original recipient when OUTBOUND_MODE is redirect (j***@g***.com or ***-1234).
   * A dropped or failed row does not block a later send of the same key. sent,
   * suppressed, and deferred do. See outboundIdempotencyKey.
   */
  originalMasked?: string | null;
  createdAt?: string;
};

/** sent, suppressed, and deferred consume the key. dropped and failed do not. */
const BLOCKING = new Set(['sent', 'suppressed', 'deferred']);

export type OutboundLog = {
  findBlocking(kind: string, channel: string, idempotencyKey: string): Promise<LogEntry | null>;
  insert(entry: LogEntry): Promise<void>;
  due(nowIso: string): Promise<LogEntry[]>;
  markSent(id: string, providerMessageId: string): Promise<void>;
  markFailed(id: string, reason: string): Promise<void>;
  /** `reason` says why when it was not the test list. */
  markDropped(id: string, reason?: string): Promise<void>;
  markSuppressed(id: string): Promise<void>;
  /** Take one waiting row before sending it, so two runs cannot both send it. */
  claim(id: string): Promise<boolean>;
  /** Drop waiting rows that were due before this time. Returns how many. */
  expire(beforeIso: string): Promise<number>;
};

/** Reason on a waiting row that a run has taken. It is not picked up again. */
const CLAIMED = 'sending';

export function memoryOutboundLog(): OutboundLog & { rows: LogEntry[] } {
  const rows: LogEntry[] = [];
  return {
    rows,
    async findBlocking(kind, channel, idempotencyKey) {
      return rows.find(row =>
        row.kind === kind
        && row.channel === channel
        && row.idempotencyKey === idempotencyKey
        && BLOCKING.has(row.status)) || null;
    },
    async insert(entry) {
      rows.push({ ...entry, id: entry.id || `mem-${rows.length + 1}`, createdAt: new Date().toISOString() });
    },
    async due(nowIso) {
      const now = Date.parse(nowIso);
      return rows.filter(row =>
        row.status === 'deferred'
        && row.reason !== CLAIMED
        && row.id
        && row.notBefore
        && Date.parse(row.notBefore) <= now);
    },
    async markSent(id, providerMessageId) {
      const row = rows.find(item => item.id === id);
      if (!row) return;
      row.status = 'sent';
      row.providerMessageId = providerMessageId;
      row.reason = null;
      row.payload = null;
    },
    async markFailed(id, reason) {
      const row = rows.find(item => item.id === id);
      if (!row) return;
      row.status = 'failed';
      row.reason = reason;
      row.payload = null;
    },
    async markDropped(id, reason = 'allowlist') {
      const row = rows.find(item => item.id === id);
      if (!row) return;
      row.status = 'dropped';
      row.reason = reason;
      row.payload = null;
    },
    async markSuppressed(id) {
      const row = rows.find(item => item.id === id);
      if (!row) return;
      row.status = 'suppressed';
      row.reason = 'opt_out';
      row.payload = null;
    },
    async claim(id) {
      const row = rows.find(item => item.id === id && item.status === 'deferred' && item.reason !== CLAIMED);
      if (row) row.reason = CLAIMED;
      return Boolean(row);
    },
    async expire(beforeIso) {
      const old = rows.filter(row => row.status === 'deferred' && row.notBefore && Date.parse(row.notBefore) < Date.parse(beforeIso));
      for (const row of old) { row.status = 'dropped'; row.reason = 'expired'; row.payload = null; }
      return old.length;
    },
  };
}

function view(row: Record<string, unknown>): LogEntry {
  return {
    id: row.id == null ? undefined : String(row.id),
    kind: String(row.kind) as OutboundKind,
    channel: row.channel === 'sms' ? 'sms' : 'email',
    locationId: row.location_id == null ? null : String(row.location_id),
    status: String(row.status) as LogStatus,
    reason: row.reason == null ? null : String(row.reason),
    providerMessageId: row.provider_message_id == null ? null : String(row.provider_message_id),
    idempotencyKey: String(row.idempotency_key),
    memberId: row.member_id == null ? null : String(row.member_id),
    notBefore: row.not_before == null ? null : new Date(String(row.not_before)).toISOString(),
    preview: row.preview == null ? null : String(row.preview),
    payload: row.payload && typeof row.payload === 'object' ? row.payload as Record<string, unknown> : null,
    originalMasked: row.original_masked == null ? null : String(row.original_masked),
    createdAt: row.created_at == null ? undefined : String(row.created_at),
  };
}

/** True in SQL while the message_recipient_log switch is on (migration 287). A missing row reads as off. */
const RECIPIENT_LOG_ON = `exists (select 1 from crm_feature_flags where key = 'message_recipient_log' and enabled)`;
/**
 * What is left of a waiting text once it has gone, failed, or met an opt-out: only where it was for, and only
 * while the switch is on. Never for a sign-in code, a message to an instructor, or a redirected test. Otherwise nothing, as before.
 */
const KEEP_TO = `case when payload ? 'to' and original_masked is null and kind not in ('staff_2fa', 'lesson_alert') and ${RECIPIENT_LOG_ON}
                      then jsonb_build_object('to', payload->>'to') end`;

/** Postgres log. The table is migration 122. A missing table surfaces as a query error. */
export function dbOutboundLog(db: Queryable): OutboundLog {
  return {
    async findBlocking(kind, channel, idempotencyKey) {
      const res = await db.query(
        `select id, kind, channel, location_id, status, reason, provider_message_id,
                idempotency_key, member_id, not_before, preview, payload, original_masked, created_at
           from outbound_message_log
          where kind = $1 and channel = $2 and idempotency_key = $3
            and status in ('sent', 'suppressed', 'deferred')
          order by created_at desc
          limit 1`,
        [kind, channel, idempotencyKey],
      );
      return res.rows[0] ? view(res.rows[0]) : null;
    },
    async insert(entry) {
      // The lead column is named only for a row that has a lead, so a database without 286 keeps every other row.
      // A row with no payload keeps who it was for, while the message_recipient_log switch is on.
      await db.query(
        `insert into outbound_message_log
           (kind, channel, location_id, status, reason, provider_message_id,
            idempotency_key, member_id, not_before, preview, payload, original_masked${entry.leadId ? ', lead_id' : ''})
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
                 coalesce($11::jsonb, case when $13::text is not null and ${RECIPIENT_LOG_ON} then jsonb_build_object('to', $13::text) end),
                 $12${entry.leadId ? ', $14' : ''})`,
        [
          entry.kind,
          entry.channel,
          entry.locationId,
          entry.status,
          entry.reason,
          entry.providerMessageId,
          entry.idempotencyKey,
          entry.memberId,
          entry.notBefore,
          entry.preview,
          entry.payload ? JSON.stringify(entry.payload) : null,
          entry.originalMasked || null,
          entry.payload ? null : entry.recipient || null,
          ...(entry.leadId ? [entry.leadId] : []),
        ],
      );
    },
    async due(nowIso) {
      const res = await db.query(
        `select id, kind, channel, location_id, status, reason, provider_message_id,
                idempotency_key, member_id, not_before, preview, payload, original_masked, created_at
           from outbound_message_log
          where status = 'deferred' and reason is distinct from '${CLAIMED}' and not_before <= $1::timestamptz
          order by not_before
          limit 50`,
        [nowIso],
      );
      return res.rows.map(view);
    },
    async markSent(id, providerMessageId) {
      await db.query(
        `update outbound_message_log
            set status = 'sent', provider_message_id = $2, reason = null, payload = ${KEEP_TO}
          where id = $1 and status = 'deferred'`,
        [id, providerMessageId],
      );
    },
    async markFailed(id, reason) {
      await db.query(
        `update outbound_message_log
            set status = 'failed', reason = $2, payload = ${KEEP_TO}
          where id = $1 and status = 'deferred'`,
        [id, reason],
      );
    },
    async markDropped(id, reason = 'allowlist') {
      await db.query(
        `update outbound_message_log
            set status = 'dropped', reason = $2, payload = null
          where id = $1 and status = 'deferred'`,
        [id, reason],
      );
    },
    async markSuppressed(id) {
      await db.query(
        `update outbound_message_log
            set status = 'suppressed', reason = 'opt_out', payload = ${KEEP_TO}
          where id = $1 and status = 'deferred'`,
        [id],
      );
    },
    async claim(id) {
      const res = await db.query(
        `update outbound_message_log set reason = '${CLAIMED}'
          where id = $1 and status = 'deferred' and reason is distinct from '${CLAIMED}'`,
        [id],
      );
      return (res.rowCount ?? 0) > 0;
    },
    async expire(beforeIso) {
      const res = await db.query(
        `update outbound_message_log
            set status = 'dropped', reason = 'expired', payload = null
          where status = 'deferred' and not_before < $1::timestamptz`,
        [beforeIso],
      );
      return res.rowCount ?? 0;
    },
  };
}
