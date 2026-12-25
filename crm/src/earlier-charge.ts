/**
 * What happened to a charge that was already sent under this key.
 *
 * After a dropped connection staff press the button again. Prices, the promo, or the
 * card may have changed since, and none of that may answer "nothing was charged" when
 * the first try went through. So this is asked before anything else is checked.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import type { ClaimRecord, ClaimStore } from './gateway-claim.ts';
import type { Queryable } from './payment-link.ts';
import { recordGatewayPayment, type GatewayPayment } from './payments-ledger.ts';

const dollars = (cents: number) => '$' + (cents / 100).toFixed(2);

/** The payment can be saved while the claim is not. The ledger then has the answer. */
async function withLedgerAnswer(db: Queryable, store: ClaimStore, claim: ClaimRecord): Promise<ClaimRecord> {
  if (claim.status !== 'pending' && claim.staffReason !== 'unconfirmed') return claim;
  const paid = (await db.query(
    `select gateway_trans_id from manual_payments where claim_key = $1 and entry_type = 'payment' limit 1`, [claim.key],
  )).rows[0];
  if (!paid) return claim;
  const answer = {
    status: 'approved' as const, transactionId: paid.gateway_trans_id == null ? null : String(paid.gateway_trans_id),
    needsStaff: false, staffReason: null,
  };
  await store.update(claim.key, answer).catch(() => {
    console.error(JSON.stringify({ event: 'charge_claim_update_failed', claimKey: claim.key, locationId: claim.locationId }));
  });
  return { ...claim, ...answer };
}

/** The ledger key of cash or a check taken at the register. It can never hide a card charge made under the same sale number. */
export const cashKey = (saleKey: string) => `cash:${saleKey}`;

export const itemList = (lines: Array<{ description?: string | null; qty?: number }>) => lines.filter(line => line.description)
  .map(line => line.description + ((line.qty || 1) > 1 ? ` × ${line.qty}` : '')).join(', ');

/** What was recorded in cash or by check under this sale number, or null. */
export async function earlierCash(db: Queryable, saleKey: string) {
  const rows = (await db.query(
    `select payment_ref, location_id, member_id, method, method_label, description, qty, tax_cents, total_cents
       from manual_payments where claim_key = $1 and entry_type = 'payment' order by line_no`, [cashKey(saleKey)],
  )).rows;
  if (!rows.length) return null;
  const sum = (field: string) => rows.reduce((total, row) => total + Number(row[field]), 0);
  return {
    paymentRef: String(rows[0].payment_ref),
    locationId: String(rows[0].location_id),
    memberId: rows[0].member_id == null ? null : String(rows[0].member_id),
    method: String(rows[0].method),
    methodLabel: String(rows[0].method_label),
    items: itemList(rows as Array<{ description?: string; qty?: number }>),
    rows: rows.length,
    taxCents: sum('tax_cents'),
    totalCents: sum('total_cents'),
  };
}

/** A card charge under this sale number that went through, or may have. Taking cash too could make the family pay twice. */
export async function assertNoCardCharge(db: Queryable, saleKey: string): Promise<void> {
  const claim = (await db.query(
    `select status, amount_cents, invoice_number from billing_gateway_claims
      where idempotency_key = $1 and (status <> 'declined' or staff_reason = 'unconfirmed')`, [saleKey],
  )).rows[0];
  if (!claim) return;
  if (claim.status === 'approved') {
    throw new CrmError(409, 'earlier_sale_charged', `The first try went through: ${dollars(Number(claim.amount_cents))} was charged to the card. No cash or check was recorded.`);
  }
  throw new CrmError(409, 'charge_unconfirmed', `The card may have been charged for this sale. Look for ${claim.invoice_number} in Authorize.net. If it is not there, start a new sale. No cash or check was recorded.`);
}

export async function earlierCharge(input: {
  db: Queryable;
  store: ClaimStore | undefined;
  actor: Actor;
  key: string;
  locationId: string;
  memberId: string;
  expectedTotalCents: unknown;
}): Promise<{ status: number; body: Record<string, unknown> } | null> {
  const found = await input.store?.get(input.key);
  if (!found) {
    const cash = await earlierCash(input.db, input.key);
    if (cash) throw new CrmError(409, 'earlier_sale_recorded', `This sale is already paid: ${dollars(cash.totalCents)} ${cash.methodLabel.toLowerCase()}. The card was not charged.`);
    return null;
  }
  const claim = await withLedgerAnswer(input.db, input.store!, found);
  const detail = claim.detail as GatewayPayment | null | undefined;
  if (claim.kind !== 'charge' || claim.locationId !== input.locationId || !canSeeLocation(input.actor, claim.locationId)
    || (detail && detail.memberId !== input.memberId)) {
    throw new CrmError(409, 'key_in_use', 'That sale number was used for another sale. Refresh the page and start again.');
  }
  const label = detail?.methodLabel || 'the saved payment method';
  const base = {
    enabled: true, persisted: true, needsStaff: claim.needsStaff, staffReason: claim.staffReason,
    transactionId: claim.transactionId, invoiceNumber: claim.invoiceNumber, methodLabel: label,
  };
  if (claim.status === 'approved') {
    if (detail) await recordGatewayPayment(input.db, { ...detail, transactionId: claim.transactionId });
    if (Number(input.expectedTotalCents) !== claim.amountCents) {
      const items = itemList(detail?.lines || []);
      throw new CrmError(409, 'earlier_sale_charged',
        `The first try went through: ${dollars(claim.amountCents)} was charged to ${label}${items ? ` for ${items}` : ''}. This different total was not charged.`);
    }
    return {
      status: 200,
      body: {
        ...base, charged: true, unconfirmed: false, pending: false, duplicate: true, inFlight: false, outcome: 'replay',
        taxCents: (detail?.lines || []).reduce((sum, line) => sum + (line.taxCents || 0), 0),
        totalCents: claim.amountCents,
        receiptEmail: null,
      },
    };
  }
  if (claim.status === 'pending' || claim.staffReason === 'unconfirmed') {
    return {
      status: 502,
      body: {
        error: {
          code: 'charge_unconfirmed',
          message: `Authorize.net did not confirm this charge to ${label}. Look for ${claim.invoiceNumber} in Authorize.net before trying again.`,
        },
        ...base, charged: false, unconfirmed: true, pending: true, duplicate: false, inFlight: claim.status === 'pending', outcome: 'in_flight',
      },
    };
  }
  return null;
}
