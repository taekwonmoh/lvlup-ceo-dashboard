/**
 * Unified per-channel message suppression store — the HARD opt-out.
 *
 * A row in `message_suppressions` (migration 033) means "never message this
 * address on this channel again", transactional included. It is produced by an
 * inbound SMS STOP (`sms-inbound.ts`) or an email one-click unsubscribe
 * (`unsubscribe.ts`), and it is consulted by the outbound choke points
 * (`email-send.ts` / `sms-send.ts`) so a STOP / unsubscribe is honored on EVERY
 * path. One exception: emails about a family's own payments, bookings, and classes
 * are held back only for an address that bounced (`stopsOwnMessage`).
 *
 * How it relates to the softer marketing opt-out (`notification_preferences`):
 *
 *   hard suppression  ⊇  marketing opt-out
 *
 *   - `notification_preferences.marketing = false` (migration 010): SOFT,
 *     marketing-only. Receipts/notices still flow; only promotional sends are
 *     withheld. Keyed by guardian, enforced by `marketingSuppressed` inside the
 *     choke points for `kind: 'marketing'`.
 *   - a `message_suppressions` row: HARD. Blocks every kind on that channel to
 *     that address. Keyed by the concrete address/number, so it works even before
 *     a guardian record exists.
 *
 * This module is DB-free testable: every function takes a minimal `Queryable`, so
 * an in-memory query mock stands in for Postgres. Addresses are stored and matched
 * NORMALIZED (email lower-cased/trimmed; SMS E.164), so a lookup is a plain
 * equality match and "Parent@X.com" and "parent@x.com " are the same suppression.
 */

/** The minimal query surface — same shape the rest of the CRM passes around. */
export type Queryable = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
};

export type SuppressionChannel = 'email' | 'sms';
/** `bounced` is not an opt-out: the address does not work. It holds back every email, the declined payment notice included. */
export type SuppressionReason = 'sms_stop' | 'email_unsubscribe' | 'manual' | 'bounced';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** A plausible E.164 number — same shape check `sms-send.ts` uses. */
const E164_RE = /^\+[1-9]\d{6,14}$/;

/**
 * Normalize a recipient for a channel into the stored/match form, or `null` when
 * it is not a usable address for that channel.
 *
 *   - `email`: trim + lower-case (addresses are case-insensitive in practice for
 *     the parts we match on; a bad shape returns null).
 *   - `sms`: coerce to E.164 — keep an already-`+…` number, add `+1` to a bare
 *     10-digit US number, `+` to an 11-digit `1…` number. Junk returns null. This
 *     mirrors `toE164` in `automation-run.ts` so the store and the senders agree
 *     on what a number is.
 */
export function normalizeSuppressionAddress(channel: SuppressionChannel, raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (channel === 'email') {
    const lowered = trimmed.toLowerCase();
    return EMAIL_RE.test(lowered) ? lowered : null;
  }
  // sms
  if (E164_RE.test(trimmed)) return trimmed;
  const digits = trimmed.replace(/[^\d]/g, '');
  let candidate: string | null = null;
  if (digits.length === 10) candidate = '+1' + digits;
  else if (digits.length === 11 && digits.startsWith('1')) candidate = '+' + digits;
  return candidate && E164_RE.test(candidate) ? candidate : null;
}

/**
 * True when this address is hard-suppressed on this channel. A non-normalizable
 * address is treated as NOT suppressed (there is nothing to match, and the caller
 * will reject it on its own shape check) — it never throws.
 */
export async function isSuppressed(
  db: Queryable,
  channel: SuppressionChannel,
  address: unknown,
): Promise<boolean> {
  const normalized = normalizeSuppressionAddress(channel, address);
  if (!normalized) return false;
  const { rowCount } = await db.query(
    `select 1 from message_suppressions where channel = $1 and address = $2 limit 1`,
    [channel, normalized],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * `isSuppressed` for many addresses in one query: the ones that are hard-suppressed on this
 * channel, in the stored form (`normalizeSuppressionAddress`). An address that cannot be
 * normalized is never in the answer, as `isSuppressed` says false for it.
 */
export async function suppressedAmong(
  db: Queryable,
  channel: SuppressionChannel,
  addresses: unknown[],
): Promise<Set<string>> {
  const wanted = [...new Set(addresses.map(one => normalizeSuppressionAddress(channel, one)).filter((one): one is string => !!one))];
  if (!wanted.length) return new Set();
  const { rows } = await db.query(
    `select address from message_suppressions where channel = $1 and address = any($2::text[])`,
    [channel, wanted],
  );
  return new Set(rows.map(row => String(row.address)));
}

/**
 * For a message about a family's own payment, booking, or class. An unsubscribe is about
 * marketing and does not stop these. An address that bounced does, and so does a STOP for a text.
 */
export async function stopsOwnMessage(db: Queryable, channel: SuppressionChannel, address: string): Promise<boolean> {
  const normalized = normalizeSuppressionAddress(channel, address);
  if (!normalized) return false;
  const row = (await db.query(`select reason from message_suppressions where channel = $1 and address = $2`, [channel, normalized])).rows[0];
  return !!row && (channel === 'sms' || row.reason === 'bounced');
}

/**
 * Suppress an address on a channel (idempotent). A repeat STOP/unsubscribe just
 * refreshes `reason` + `updated_at` on the existing row. Returns the normalized
 * address that was stored, or `null` when the address could not be normalized (no
 * write happened).
 */
export async function suppress(
  db: Queryable,
  channel: SuppressionChannel,
  address: unknown,
  reason: SuppressionReason,
): Promise<string | null> {
  const normalized = normalizeSuppressionAddress(channel, address);
  if (!normalized) return null;
  await db.query(
    `insert into message_suppressions (channel, address, reason)
     values ($1, $2, $3)
     on conflict (channel, address) do update
       set reason = case when message_suppressions.reason = 'bounced' then 'bounced' else excluded.reason end, updated_at = now()`,
    [channel, normalized, reason],
  );
  return normalized;
}

/**
 * Lift a suppression (an SMS START / UNSTOP, or a resubscribe). Deletes the row
 * when present. Returns true when a row was removed, false when there was nothing
 * to lift. Never throws on a non-normalizable address (nothing to remove).
 */
export async function unsuppress(
  db: Queryable,
  channel: SuppressionChannel,
  address: unknown,
): Promise<boolean> {
  const normalized = normalizeSuppressionAddress(channel, address);
  if (!normalized) return false;
  const { rowCount } = await db.query(
    `delete from message_suppressions where channel = $1 and address = $2`,
    [channel, normalized],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * The per-channel suppression lookup the outbound choke points take in their deps.
 * Binds a db so `sendEmail`/`sendSms` can consult the store without importing it,
 * keeping them DB-free in tests (where a stub is injected instead).
 *
 * `suppressionCheckFor(db, 'email')` → `(address) => isSuppressed(db, 'email', address)`.
 */
export function suppressionCheckFor(
  db: Queryable,
  channel: SuppressionChannel,
): (address: string) => Promise<boolean> {
  return (address: string) => isSuppressed(db, channel, address);
}
