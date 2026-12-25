/** Who may send money back, and whether card refunds are turned on. Every refund route asks here. */
import type { Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import type { Queryable } from './payment-link.ts';
import { platformRoleOf } from './scope.ts';
import { assertSwitch } from './staff-access.ts';

/** The server's own stop switch. Anything but "1" stops card refunds, whatever the owner's switch says. */
export function staffRefundsEnabled(env: { STAFF_REFUNDS_ENABLED?: string } | undefined): boolean {
  return env?.STAFF_REFUNDS_ENABLED === '1';
}

/** An owner, or a login that can see revenue. Front desk and instructor are refused even if both are on. */
export function assertCanRefund(actor: Actor): void {
  assertSwitch(actor, 'billing');
  const role = platformRoleOf(actor);
  if (role === 'owner') return;
  if (role !== 'front_desk' && role !== 'coach' && role !== 'family' && actor.canFinance) return;
  throw new CrmError(403, 'forbidden', 'Only an owner or a manager can refund.');
}

export function canRefund(actor: Actor): boolean {
  try {
    assertCanRefund(actor);
    return true;
  } catch {
    return false;
  }
}

export type RefundEnv = { STAFF_REFUNDS_ENABLED?: string; BILLING_CHARGES_ENABLED?: string };

export type PaymentControls = { allowCardRefunds: boolean; checkReturns: boolean; updatedBy: string | null; updatedAt: string | null };

export async function loadPaymentControls(db: Queryable): Promise<PaymentControls> {
  const row = (await db.query(`select allow_card_refunds, check_returns, updated_by, updated_at from payment_controls where id = 1`)).rows[0];
  return {
    allowCardRefunds: row?.allow_card_refunds === true,
    checkReturns: row?.check_returns === true,
    updatedBy: row?.updated_by == null ? null : String(row.updated_by),
    updatedAt: row?.updated_by == null ? null : new Date(row.updated_at as string).toISOString(),
  };
}

export async function cardRefundsOn(db: Queryable, env: RefundEnv): Promise<boolean> {
  if (!staffRefundsEnabled(env) || env.BILLING_CHARGES_ENABLED !== '1') return false;
  return (await loadPaymentControls(db)).allowCardRefunds;
}

/** Why card refunds are off. Turning on the owner's switch does nothing while the server blocks them. */
export async function cardRefundsOffText(db: Queryable): Promise<string> {
  return (await loadPaymentControls(db)).allowCardRefunds
    ? 'Card refunds are still blocked on the server.'
    : 'Card refunds are turned off. An owner can turn them on in Billing.';
}
