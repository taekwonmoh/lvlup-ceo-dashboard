/**
 * What happened to a charge that was already sent under this key.
 *
 * After a dropped connection staff press the button again. Prices, the promo, or the
 * card may have changed since, and none of that may answer "nothing was charged" when
 * the first try went through. So this is asked before anything else is checked.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import type { ClaimStore } from './gateway-claim.ts';
import type { Queryable } from './payment-link.ts';
import { recordGatewayPayment, type GatewayPayment } from './payments-ledger.ts';

const dollars = (cents: number) => '$' + (cents / 100).toFixed(2);

export async function earlierCharge(input: {
  db: Queryable;
  store: ClaimStore | undefined;
  actor: Actor;
  key: string;
  locationId: string;
  memberId: string;
  expectedTotalCents: unknown;
}): Promise<{ status: number; body: Record<string, unknown> } | null> {
  const claim = await input.store?.get(input.key);
  if (!claim) return null;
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
      throw new CrmError(409, 'earlier_sale_charged',
        `The first try went through: ${dollars(claim.amountCents)} was charged to ${label}. This different total was not charged.`);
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
