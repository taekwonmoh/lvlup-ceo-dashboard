/**
 * Rules about who a person is, not which switches they have.
 *
 * Cash and paper checks: an owner records them, and nobody else, at every school and on
 * every route. Cards and bank payments are not touched by this.
 *
 * Canceling a class or closing a day: an owner, or a lead. The CRM's lead is the Manager
 * preset, `school_lead`. An instructor (`coach`), the front desk, and an `ops` login are
 * not leads.
 */
import { platformRoleOf, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { isOwnerActor } from './staff-access.ts';

export const CASH_REFUSED = 'Only an owner can record cash or a paper check. Nothing was recorded.';
export const CLASS_CANCEL_REFUSED = 'Only a manager or an owner can cancel a class or close a day.';

/** An owner of every school. An owner login limited to some schools is a manager. */
export function isOwner(actor: Actor): boolean {
  return isOwnerActor(actor) && platformRoleOf(actor) === 'owner';
}

export function isCashMethod(method: unknown): boolean {
  const kind = String(method ?? '').trim().toLowerCase();
  return kind === 'cash' || kind === 'check';
}

export function canTakeCash(actor: Actor): boolean {
  return isOwner(actor);
}

export function assertCanTakeCash(actor: Actor, message = CASH_REFUSED): void {
  if (!canTakeCash(actor)) throw new CrmError(403, 'owner_only_cash', message);
}

/** A login nobody gave a role reads as a lead elsewhere. That guess is not enough here. */
export function canCancelClass(actor: Actor): boolean {
  if (isOwner(actor)) return true;
  return (actor.role === 'staff' || actor.role === 'admin') && actor.platformRole === 'school_lead' && actor.roleAssumed !== true;
}

export function assertCanCancelClass(actor: Actor, message = CLASS_CANCEL_REFUSED): void {
  if (!canCancelClass(actor)) throw new CrmError(403, 'lead_only', message);
}
