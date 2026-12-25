/** Who may send money back, and whether refunds are turned on. Every refund route asks here. */
import type { Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { assertSwitch } from './staff-access.ts';

export function staffRefundsEnabled(env: { STAFF_REFUNDS_ENABLED?: string } | undefined): boolean {
  return env?.STAFF_REFUNDS_ENABLED === '1';
}

/** Owner and manager. Front desk and instructor are refused even if billing is on. */
export function assertCanRefund(actor: Actor): void {
  assertSwitch(actor, 'billing');
  const role = actor.platformRole;
  if (role === 'front_desk' || role === 'coach' || role === 'family') {
    throw new CrmError(403, 'forbidden', 'Only an owner or a manager can refund.');
  }
  if (role === 'owner' || role === 'school_lead') return;
  if (!role && (actor.role === 'admin' || actor.canFinance)) return;
  throw new CrmError(403, 'forbidden', 'Only an owner or a manager can refund.');
}

/** For the routes that post one directly. The staff refund screen answers "off" on its own. */
export function assertRefundsOpen(actor: Actor, env: { STAFF_REFUNDS_ENABLED?: string } | undefined): void {
  assertCanRefund(actor);
  if (!staffRefundsEnabled(env)) throw new CrmError(403, 'refunds_off', 'Refunds are turned off. Nothing was refunded.');
}
