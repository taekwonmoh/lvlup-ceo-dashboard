/**
 * Card charges with no clear answer, for staff to look up in Authorize.net.
 *
 * GET  /v1/billing/charges-to-check
 * POST /v1/billing/charges-to-check/:key  { outcome: 'charged', transactionId } or { outcome: 'not_charged' }
 *
 * The connection dropped, or the Worker stopped, after the card was sent. The money may
 * have moved, so the CRM neither tries again nor calls it paid until a person has looked.
 * This only records what they found. Nothing here charges a card or calls the network.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { claimKeyOk } from './gateway-claim.ts';
import type { Queryable } from './payment-link.ts';
import { CLAIM_COLUMNS, paymentFromClaim, recordGatewayPayment } from './payments-ledger.ts';
import { platformRoleOf } from './scope.ts';
import { assertSwitch } from './staff-access.ts';

/** A charge takes seconds. After this long nobody is still waiting for the answer. */
const WAIT = `interval '5 minutes'`;

const UNCLEAR = `c.kind = 'charge' and c.updated_at < now() - ${WAIT}
  and (c.status = 'pending' or c.staff_reason = 'unconfirmed')
  and not exists (select 1 from manual_payments p where p.claim_key = c.idempotency_key and p.entry_type = 'payment')`;

export function isChargesToCheckPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'billing' || parts[2] !== 'charges-to-check') return false;
  return (parts.length === 3 && method === 'GET') || (parts.length === 4 && method === 'POST');
}

export type ChargeToCheck = {
  key: string;
  locationId: string;
  memberId: string | null;
  memberName: string;
  amountCents: number;
  chargedAt: string;
  /** Look for this invoice number in Authorize.net. */
  invoiceNumber: string;
  methodLabel: string;
  description: string;
  /** False for a tuition charge from the daily run, which is settled on its own screen. */
  canSettle: boolean;
};

const NAME = `coalesce(btrim(concat_ws(' ', m.first_name, m.last_name)), '')`;

export async function listChargesToCheck(db: Queryable, actor: Actor): Promise<ChargeToCheck[]> {
  const claims = await db.query(
    `select ${CLAIM_COLUMNS}, c.created_at, m.id as member_id, ${NAME} as member_name
       from billing_gateway_claims c
       left join members m on m.id::text = c.detail->>'memberId'
      where ${UNCLEAR}
      order by c.created_at desc limit 200`,
  );
  const recurring = await db.query(
    `select i.schedule_id, to_char(i.bill_date, 'YYYY-MM-DD') as bill_date, i.location_id, i.total_cents, i.updated_at,
            m.id as member_id, ${NAME} as member_name
       from recurring_billing_items i
       left join members m on m.id = (select mm.member_id from membership_members mm
                                       where mm.membership_id = i.membership_id order by mm.member_id limit 1)
      where i.live_claim and i.status = 'planned' and i.updated_at < now() - ${WAIT}
      order by i.updated_at desc limit 200`,
  );
  const at = (value: unknown) => new Date(value as string).toISOString();
  return [
    ...claims.rows.map((row): ChargeToCheck => ({
      key: String(row.idempotency_key),
      locationId: String(row.location_id),
      memberId: row.member_id == null ? null : String(row.member_id),
      memberName: String(row.member_name || ''),
      amountCents: Number(row.amount_cents) || 0,
      chargedAt: at(row.created_at),
      invoiceNumber: String(row.invoice_number || ''),
      methodLabel: String((row.detail as Record<string, unknown> | null)?.methodLabel || ''),
      description: ((row.detail as { lines?: Array<{ description?: string }> } | null)?.lines || [])
        .map(line => line.description).filter(Boolean).join(', '),
      canSettle: true,
    })),
    ...recurring.rows.map((row): ChargeToCheck => ({
      key: `recurring:${row.schedule_id}:${row.bill_date}`,
      locationId: String(row.location_id),
      memberId: row.member_id == null ? null : String(row.member_id),
      memberName: String(row.member_name || ''),
      amountCents: Number(row.total_cents) || 0,
      chargedAt: at(row.updated_at),
      invoiceNumber: '',
      methodLabel: '',
      description: `Tuition due ${row.bill_date}`,
      canSettle: false,
    })),
  ].filter(row => canSeeLocation(actor, row.locationId));
}

async function settleCharge(db: Queryable, actor: Actor, key: string, body: Record<string, unknown>) {
  if (!claimKeyOk(key)) throw new CrmError(404, 'not_found', 'That charge is not on the list.');
  const row = (await db.query(`select ${CLAIM_COLUMNS} from billing_gateway_claims c where c.idempotency_key = $1 and ${UNCLEAR}`, [key])).rows[0];
  if (!row || !canSeeLocation(actor, String(row.location_id))) throw new CrmError(404, 'not_found', 'That charge is not on the list.');
  const audit = (action: string) => db.query(
    `insert into audit_log (actor_email, action, entity_type, location_id, detail) values ($1, $2, 'gateway_claim', $3, $4::jsonb)`,
    [actor.email, action, row.location_id, JSON.stringify({ claimKey: key, invoiceNumber: row.invoice_number, amountCents: Number(row.amount_cents) })],
  );
  if (body.outcome === 'not_charged') {
    await db.query(
      `update billing_gateway_claims c set status = 'declined', needs_staff = true, staff_reason = 'staff_not_charged', updated_at = now()
        where c.idempotency_key = $1 and ${UNCLEAR}`,
      [key],
    );
    await audit('charge_checked_not_charged');
    return { settled: true, charged: false, recorded: false };
  }
  if (body.outcome !== 'charged') throw new CrmError(400, 'bad_outcome', 'Choose whether the charge went through.');
  const transactionId = String(body.transactionId || '').trim();
  if (!/^[1-9]\d{5,19}$/.test(transactionId)) {
    throw new CrmError(400, 'transaction_required', 'Enter the transaction ID from Authorize.net.');
  }
  const used = await db.query(
    `select 1 from manual_payments where gateway_trans_id = $1
      union all select 1 from billing_gateway_claims where gateway_trans_id = $1 limit 1`,
    [transactionId],
  );
  if (used.rowCount) throw new CrmError(409, 'transaction_used', 'That transaction ID already belongs to another payment.');
  const saved = await recordGatewayPayment(db, { ...paymentFromClaim(row), transactionId });
  if (!saved.recorded) throw new CrmError(500, 'not_recorded', 'The payment could not be saved. Try again.');
  await db.query(
    `update billing_gateway_claims set status = 'approved', gateway_trans_id = $2, needs_staff = false, staff_reason = null, updated_at = now()
      where idempotency_key = $1`,
    [key, transactionId],
  );
  await audit('charge_checked_charged');
  return { settled: true, charged: true, recorded: true };
}

export async function handleChargesToCheck(input: {
  method: string; parts: string[]; actor: Actor | null; body: Record<string, unknown>; db: Queryable;
}): Promise<{ status: number; body: unknown }> {
  const { actor, db } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const role = platformRoleOf(actor);
  // The front desk takes the payments, so it sees this list with or without login switches.
  if (actor.access) assertSwitch(actor, 'billing');
  else if (role === 'coach') throw new CrmError(403, 'forbidden', 'An instructor login cannot open billing.');
  if (input.method === 'GET') return { status: 200, body: { charges: await listChargesToCheck(db, actor) } };
  if (role !== 'owner' && role !== 'school_lead') throw new CrmError(403, 'forbidden', 'Only an owner or a school lead can settle this.');
  return { status: 200, body: await settleCharge(db, actor, decodeURIComponent(input.parts[3]), input.body) };
}
