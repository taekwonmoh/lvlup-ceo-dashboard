/**
 * Account credits and corrections: a note on a member's or family's account that staff owe
 * them, or were owed, some money.
 *
 * POST /v1/account-adjustments { kind: 'credit' | 'adjustment', amountCents, reason, ... }
 *
 * Nothing here touches a card. The same request saved twice is one row. A real refund is
 * payment-refund.ts. The two older refund addresses still answer, but only to say so: they
 * used to save a refund whether or not any money went back.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { assertStaffFamilyScope } from './family-scope.ts';
import { assertSwitch } from './staff-access.ts';
import { isLocationId } from './automations.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { findCardPayload } from './card-guard.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { assertCanRefund } from './refund-access.ts';

const KINDS = new Set(['credit', 'adjustment']);
const CATEGORIES = new Set(['refund', 'goodwill', 'correction', 'overpayment', 'promo', 'other']);

export function isAccountAdjustmentPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'account-adjustments' && parts.length === 2;
}

/** The older void and refund addresses. */
export function isOldRefundPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'billing'
    && (parts[2] === 'voids' || parts[2] === 'staff-refunds') && parts.length === 3;
}

export function refuseOldRefund(actor: Actor | null): never {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertCanRefund(actor);
  throw new CrmError(410, 'refund_moved', 'Refund this payment from Billing, Transactions. Nothing was refunded.');
}

export type NormalizedAdjustment = {
  kind: 'credit' | 'adjustment';
  amountCents: number;
  reason: string;
  category: string | null;
  occurredOn: string;
  idempotencyKey: string | null;
};

function slug(reason: string): string {
  return reason.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'x';
}

export function normalizeAdjustment(body: Record<string, unknown>): NormalizedAdjustment {
  if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
  const kind = String(body.kind || '').trim();
  if (!KINDS.has(kind)) throw new CrmError(400, 'bad_kind', 'kind must be credit or adjustment.');
  const amountCents = Number(body.amountCents ?? body.amount_cents);
  if (!Number.isInteger(amountCents) || amountCents === 0) {
    throw new CrmError(400, 'bad_amount', 'amountCents must be a non-zero integer.');
  }
  // A credit is in the member's favor. Only an adjustment may be a negative debit.
  if (kind === 'credit' && amountCents < 0) throw new CrmError(400, 'bad_amount', 'A credit must be more than zero.');
  const reason = String(body.reason ?? '').trim();
  if (!reason) throw new CrmError(400, 'reason_required', 'A reason is required.');
  if (reason.length > 1000) throw new CrmError(400, 'reason_too_long', 'reason must be at most 1000 characters.');
  const category = body.category == null ? '' : String(body.category).trim();
  if (category && !CATEGORIES.has(category)) throw new CrmError(400, 'bad_category', 'Unknown category.');
  const occurredOn = body.occurredOn ? String(body.occurredOn).trim() : chicagoToday();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(occurredOn)) throw new CrmError(400, 'bad_date', 'occurredOn must be YYYY-MM-DD.');
  const key = String(body.idempotencyKey ?? body.idempotency_key ?? '').trim();
  return { kind: kind as NormalizedAdjustment['kind'], amountCents, reason, category: category || null, occurredOn, idempotencyKey: key || null };
}

/** The caller's key, or one built from who, how much, when, and why. */
export function adjustmentDedupeKey(input: { norm: NormalizedAdjustment; familyId: string | null; memberId: string | null }): string {
  const { norm } = input;
  if (norm.idempotencyKey) return `k:${norm.idempotencyKey}`;
  return `${norm.kind}:${input.familyId || '-'}:${input.memberId || '-'}:${norm.amountCents}:${norm.occurredOn}:${slug(norm.reason)}`;
}

type Resolved = { familyId: string | null; memberId: string | null };

/** Resolve the subject member/family server-side. A member supplies its family. */
async function resolveSubject(pool: SqlPool, actor: Actor, body: Record<string, unknown>): Promise<Resolved> {
  const rawMember = body.memberId == null ? '' : String(body.memberId).trim();
  const rawFamily = body.familyId == null ? '' : String(body.familyId).trim();
  if (rawMember) {
    const id = assertUuid(rawMember);
    const row = await pool.query(`select id, family_id, location_id from members where id = $1`, [id]);
    if (!row.rowCount || !canSeeLocation(actor, String(row.rows[0].location_id || ''))) throw new CrmError(404, 'unknown_member', 'That member is not recognized.');
    return { memberId: id, familyId: row.rows[0].family_id ? String(row.rows[0].family_id) : (rawFamily ? assertUuid(rawFamily) : null) };
  }
  if (rawFamily) {
    const id = assertUuid(rawFamily);
    const row = await pool.query(`select id from families where id = $1`, [id]);
    if (!row.rowCount) throw new CrmError(404, 'unknown_family', 'That family is not recognized.');
    await assertStaffFamilyScope(pool, actor, id);
    return { memberId: null, familyId: id };
  }
  throw new CrmError(400, 'no_subject', 'A memberId or familyId is required.');
}

type AdjustmentRow = {
  id: string;
  kind: string;
  amount_cents: number;
  location_id: string;
  family_id: string | null;
  member_id: string | null;
  occurred_on: string;
};

const ROW = `id, kind, amount_cents, location_id, family_id, member_id, occurred_on`;

export async function postAccountAdjustment(pool: SqlPool, actor: Actor | null, body: Record<string, unknown>) {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (body.kind === 'refund' || body.kind === 'void') refuseOldRefund(actor);
  assertSwitch(actor, 'billing');
  const locationId = body.locationId == null ? '' : String(body.locationId).trim();
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  const norm = normalizeAdjustment(body);
  const subject = await resolveSubject(pool, actor, body);
  const dedupeKey = adjustmentDedupeKey({ norm, ...subject });
  try {
    const { row, created } = await withTx(pool, async (client: Sql) => {
      const inserted = await client.query(
        `insert into account_adjustments
           (occurred_on, location_id, family_id, member_id, kind, amount_cents, reason, category, gateway_status, actor_email, idempotency_key)
         values ($1::date, $2, $3, $4, $5, $6, $7, $8, 'none', $9, $10)
         on conflict (idempotency_key) do nothing
         returning ${ROW}`,
        [norm.occurredOn, locationId, subject.familyId, subject.memberId, norm.kind, norm.amountCents, norm.reason, norm.category, actor.email, dedupeKey],
      );
      if (inserted.rowCount) return { row: inserted.rows[0] as AdjustmentRow, created: true };
      const earlier = await client.query(`select ${ROW} from account_adjustments where idempotency_key = $1`, [dedupeKey]);
      return { row: earlier.rows[0] as AdjustmentRow, created: false };
    });
    return {
      status: created ? 201 : 200,
      body: {
        id: String(row.id),
        kind: String(row.kind),
        amountCents: Number(row.amount_cents),
        locationId: String(row.location_id),
        familyId: row.family_id ? String(row.family_id) : null,
        memberId: row.member_id ? String(row.member_id) : null,
        occurredOn: String(row.occurred_on),
        ledger: 'posted' as const,
        idempotent: !created,
      },
    };
  } catch (err) {
    rethrowDb(err);
  }
}
